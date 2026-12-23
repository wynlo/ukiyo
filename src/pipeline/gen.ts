import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { assetNames, effectTakes, isDerived, splitRef, tileSources, type EffectTarget, type LayerTarget, type PuppetTarget, type SplitTarget, type Target, type TextureTarget, type TilesetTarget } from '../manifest.js';
import { rawPath, readMeta, resetReview, stagePath, targetDir, writeMeta, type AssetMeta, type ReferenceRecord, type TargetMeta } from '../meta.js';
import { alphaBounds } from '../ops/crop.js';
import { tintRaster } from '../ops/register.js';
import { readRaster, toSharp, type Raster } from '../ops/raster.js';
import { composeEditPrompt, composeLayerPrompt, composePrompt, composeFacePrompt, composePuppetPrompt, composeSplitPrompt, composeEdgePrompt, composeRepairPrompt, composeTakePrompt, composeTexturePrompt, defaultSize, framePoseInstruction } from '../prompt/compose.js';
import { markBody } from '../ops/puppet.js';
import { RateLimitError } from '../providers/index.js';
import { clearStale, fileSha, protectApproved } from '../approved.js';
import { sizeReport } from '../size.js';
import type { Core } from './core.js';
import type { CutSteps } from './cut.js';
import type { PuppetSteps } from './puppet.js';
import { filesSha, type TileSteps } from './tiles.js';

/**
 * The part of a layer target's prompt for one asset. A layer prompt holds one `## <asset>` section
 * per layer, and the whole prompt can exceed the image API's 32000-character limit. Other prompts
 * are returned unchanged.
 */
function assetSection(prompt: string, asset: string): string {
  const sections = prompt.split(/^## /m);
  if (sections.length < 3) return prompt;
  const own = sections.find((s) => s.startsWith(`${asset}\n`));
  return own ? `## ${own.trimEnd()}` : prompt;
}

export type GenSteps = ReturnType<typeof createGenSteps>;

/** `ukiyo gen`, `import`, `animate` and `edit`. */
export function createGenSteps(core: Core, cut: CutSteps, puppet: PuppetSteps, tiles: TileSteps) {
  const { config, emit, options, backgroundFor, withReferences, withRetry, provider, copyIn, failure, pause, byName, pick, kept } = core;
  const { cutEdits } = cut;
  const { puppetCanvas, writeOnBackground, puppetMarker, puppetBody } = puppet;

  /**
   * The base as the model sees it for a layer edit: the cut base in the
   * target's marker colour on the background, with room above for hats.
   */
  const layerRef = async (target: LayerTarget, ref: string): Promise<string> => {
    const [baseTarget, baseAsset] = splitRef(ref);
    const cut = stagePath(config, baseTarget, 'cut', baseAsset);
    if (!fs.existsSync(cut)) throw new Error(`base ${ref} is not cut yet; run \`ukiyo cut ${baseTarget}\``);
    const out = path.join(targetDir(config, target.target), `base-${baseTarget}-${baseAsset}.png`);
    const raster = await readRaster(cut);
    const box = alphaBounds(raster);
    if (!box) throw new Error(`base ${ref} is empty`);
    const tinted = await toSharp(tintRaster(raster, target.baseTint))
      .extract({ left: box.x, top: box.y, width: box.width, height: box.height })
      .png()
      .toBuffer();
    const size = 1024;
    const height = Math.round(size * 0.58);
    const width = Math.max(1, Math.round((box.width / box.height) * height));
    // One resize call: sharp keeps only the last of two chained calls, and a wide base then came out wider than the canvas.
    const scaled = await sharp(tinted).resize(Math.min(width, Math.round(size * 0.8)), height, { fit: 'inside' }).png().toBuffer();
    const sm = await sharp(scaled).metadata();
    fs.mkdirSync(path.dirname(out), { recursive: true });
    await sharp({ create: { width: size, height: size, channels: 4, background: backgroundFor(target) } })
      .composite([{ input: scaled, left: Math.round((size - (sm.width ?? width)) / 2), top: Math.round(size * 0.84 - (sm.height ?? height)) }])
      .flatten({ background: backgroundFor(target) })
      .png()
      .toFile(out);
    return out;
  };

  type DrawJob = {
    /** The image is saved as `frames/<id>.png`. */
    id: string;
    /** What the progress line calls it. */
    label: string;
    prompt: () => string;
    /** The image to edit. */
    input: () => string | Promise<string>;
    /** The `<target>/<asset>` the input image was made from. None for an image of the target itself. */
    inputId?: string;
    character?: string;
    /** Changes the returned image before it is saved. */
    finish?: (file: string) => Promise<Buffer>;
    /** Changes the meta for the new image, before it is written. */
    record: (meta: TargetMeta, references: ReferenceRecord[]) => void;
  };

  /** One edit call of `gen`. `limited`: a rate limit stopped it, and the run must stop. */
  const drawEdit = async (target: Target, job: DrawJob): Promise<'done' | 'failed' | 'limited'> => {
    emit({ type: 'start', step: 'gen', target: target.target, message: job.label });
    try {
      const input = await job.input();
      const call = await withReferences(target, job.prompt(), { input: { file: input, id: job.inputId }, exclude: job.inputId ? [job.inputId] : [], character: job.character });
      const result = await withRetry('gen', target.target, () => provider.edit(call.prompt, input, { size: defaultSize(target), refs: call.refs, log: (line) => emit({ type: 'log', message: line }) }));
      if (!result.file) throw new Error('provider returned no file');
      const image = job.finish ? await job.finish(result.file) : result.file;
      // The meta is written before the image: a run that stops between the two leaves old art that is pending, not new art with an old review.
      const meta = readMeta(config, target);
      job.record(meta, call.records);
      meta.references = call.records;
      meta.generatedAt = new Date().toISOString();
      meta.provider = provider.name;
      writeMeta(config, meta);
      await copyIn(image, path.join(targetDir(config, target.target), 'frames', `${job.id}.png`));
      emit({ type: 'done', step: 'gen', target: target.target, message: `frames/${job.id}.png` });
      return 'done';
    } catch (error) {
      emit({ type: 'error', step: 'gen', target: target.target, message: failure(error) });
      return error instanceof RateLimitError ? 'limited' : 'failed';
    }
  };

  /** The meta of an asset with new art: pending, with its approved record kept. */
  const redrawn = (meta: TargetMeta, name: string, references: ReferenceRecord[]): AssetMeta => {
    const approved = meta.assets[name]?.approved;
    return { name, status: 'pending', references, ...(approved ? { approved } : {}) };
  };

  /** Returns true when a rate limit stopped it. So do `genSplit` and `genPuppet`. */
  const genLayers = async (target: LayerTarget, force: boolean): Promise<boolean> => {
    const meta = readMeta(config, target);
    meta.prompt = composePrompt(config, target);
    meta.promptVersion = config.prompts.version;
    writeMeta(config, meta);
    if (provider.name === 'manual') {
      emit({ type: 'skip', step: 'gen', target: target.target, message: 'manual provider: import each layer with `ukiyo import <file> --target <target> --asset <id>`' });
      return false;
    }
    try {
      await copyIn(await layerRef(target, target.base), rawPath(config, target.target));
    } catch (error) {
      emit({ type: 'error', step: 'gen', target: target.target, message: error instanceof Error ? error.message : String(error) });
      return false;
    }
    for (const layer of target.layers) {
      const out = path.join(targetDir(config, target.target), 'frames', `${layer.id}.png`);
      if (kept(out, force)) {
        emit({ type: 'skip', step: 'gen', target: target.target, message: `frames/${layer.id}.png exists` });
        continue;
      }
      const baseId = layer.base ?? target.base;
      const drawn = await drawEdit(target, {
        id: layer.id,
        label: `layer ${layer.id}`,
        prompt: () => composeLayerPrompt(config, target, layer),
        input: () => layerRef(target, baseId),
        inputId: baseId,
        record: (m, references) => {
          m.assets[layer.id] = redrawn(m, layer.id, references);
        },
      });
      if (drawn === 'limited') return true;
      await pause();
    }
    return false;
  };

  /**
   * The base as the model sees it for a split edit: the cut base on the
   * background, in its own colours for a plate and in the marker colour for
   * an add, filling about 80% of the canvas.
   */
  const splitRefImage = async (target: SplitTarget, tinted: boolean): Promise<string> => {
    const [baseTarget, baseAsset] = splitRef(target.base);
    const cutFile = stagePath(config, baseTarget, 'cut', baseAsset);
    if (!fs.existsSync(cutFile)) throw new Error(`base ${target.base} is not cut yet; run \`ukiyo cut ${baseTarget}\``);
    const out = path.join(targetDir(config, target.target), `base-${tinted ? 'marker' : 'plain'}.png`);
    const raster = await readRaster(cutFile);
    const box = alphaBounds(raster);
    if (!box) throw new Error(`base ${target.base} is empty`);
    const source = tinted ? tintRaster(raster, target.baseTint) : raster;
    const crop = await toSharp(source).extract({ left: box.x, top: box.y, width: box.width, height: box.height }).png().toBuffer();
    const size = 1024;
    const scaled = await sharp(crop).resize(Math.round(size * 0.8), Math.round(size * 0.72), { fit: 'inside' }).png().toBuffer();
    const sm = await sharp(scaled).metadata();
    fs.mkdirSync(path.dirname(out), { recursive: true });
    await sharp({ create: { width: size, height: size, channels: 4, background: backgroundFor(target) } })
      .composite([{ input: scaled, left: Math.round((size - (sm.width ?? size)) / 2), top: Math.round((size - (sm.height ?? size)) / 2) }])
      .flatten({ background: backgroundFor(target) })
      .png()
      .toFile(out);
    return out;
  };

  /** The generated sources of a split target: `plate` (if set) and each `add`. Written to frames/. */
  const genSplit = async (target: SplitTarget, force: boolean): Promise<boolean> => {
    const meta = readMeta(config, target);
    meta.prompt = composePrompt(config, target);
    meta.promptVersion = config.prompts.version;
    writeMeta(config, meta);
    const jobs: { id: string; kind: 'plate' | 'add'; label: string }[] = [
      ...(target.plate ? [{ id: 'plate', kind: 'plate' as const, label: target.plate }] : []),
      ...target.add.map((entry) => ({ id: entry.id, kind: 'add' as const, label: entry.label })),
    ];
    if (jobs.length === 0) {
      emit({ type: 'skip', step: 'gen', target: target.target, message: 'nothing to generate: every piece is cut from the base' });
      return false;
    }
    if (provider.name === 'manual') {
      emit({ type: 'skip', step: 'gen', target: target.target, message: 'manual provider: import each edit with `ukiyo import <file> --target <target> --asset <id>`' });
      return false;
    }
    for (const job of jobs) {
      const out = path.join(targetDir(config, target.target), 'frames', `${job.id}.png`);
      if (kept(out, force)) {
        emit({ type: 'skip', step: 'gen', target: target.target, message: `frames/${job.id}.png exists` });
        continue;
      }
      const drawn = await drawEdit(target, {
        id: job.id,
        label: `${job.kind} ${job.id}`,
        prompt: () => composeSplitPrompt(config, target, job.kind, job.label),
        input: () => splitRefImage(target, job.kind === 'add'),
        inputId: target.base,
        record: (m, references) => {
          if (m.assets[job.id]) m.assets[job.id] = { ...m.assets[job.id]!, references };
          // A plate drawn from the changed base is redone.
          if (job.kind === 'plate' && m.stale && fileSha(stagePath(config, splitRef(target.base)[0], 'final', splitRef(target.base)[1])) === m.stale.sha256) clearStale(m, ['plate']);
        },
      });
      if (drawn === 'limited') return true;
      await pause();
    }
    return false;
  };

  /**
   * Generates a puppet: the body (the approved character without its limbs),
   * then each limb with `draw` on that body. Written to frames/. `final` cuts
   * the other limbs from the approved art.
   */
  const genPuppet = async (target: PuppetTarget, force: boolean): Promise<boolean> => {
    const dir = targetDir(config, target.target);
    const frameOf = (id: string) => path.join(dir, 'frames', `${id}.png`);
    const characterFile = path.join(dir, 'base-character.png');
    const markerFile = path.join(dir, 'base-marker.png');
    const manual = provider.name === 'manual';
    const [baseName, baseAsset] = splitRef(target.base);
    const bodyCut = stagePath(config, target.target, 'cut', 'body');
    let character: Raster;
    try {
      const status = byName.has(baseName) ? readMeta(config, byName.get(baseName)!).assets[baseAsset]?.status : undefined;
      if (status === 'rejected') throw new Error(`base ${target.base} is rejected; the limbs need an approved character`);
      if (status !== 'approved') emit({ type: 'warn', step: 'gen', target: target.target, message: `base ${target.base} is not approved yet. The puppet must be drawn again if the base changes.` });
      character = await puppetCanvas(target);
      await writeOnBackground(target, character, characterFile);
      await copyIn(characterFile, rawPath(config, target.target));
    } catch (error) {
      emit({ type: 'error', step: 'gen', target: target.target, message: error instanceof Error ? error.message : String(error) });
      return false;
    }
    const baseSha = fileSha(stagePath(config, baseName, 'cut', baseAsset)) ?? undefined;
    const start = readMeta(config, target);
    if (force && !manual) delete start.marker;
    // Only a limb that is drawn needs the body in the marker colour.
    const drawn = target.limbs.filter((limb) => limb.draw);
    const marker = drawn.length > 0 ? puppetMarker(target, start, character) : undefined;
    if (marker) start.marker = marker;
    start.prompt = composePrompt(config, marker ? { ...target, marker } : target);
    start.promptVersion = config.prompts.version;
    writeMeta(config, start);
    if (!force && start.drawnFrom && baseSha && start.drawnFrom !== baseSha) {
      emit({ type: 'warn', step: 'gen', target: target.target, message: `${target.base} changed after the body was drawn. Run \`ukiyo gen --force ${target.target}\` to draw the body and the limbs again.` });
    }

    let limited = false;
    /** One edit. Returns false when the run must stop. */
    const draw = async (id: string, prompt: string, input: string, character?: string): Promise<boolean> => {
      const drawn = await drawEdit(target, {
        id,
        label: id === 'body' ? 'body' : `limb ${id}`,
        prompt: () => prompt,
        input: () => input,
        inputId: target.base,
        character,
        record: (m, references) => {
          m.assets[id] = { ...redrawn(m, id, references), ...(id === 'body' ? {} : { drawnOn: fileSha(bodyCut) ?? undefined }) };
          if (id === 'body') m.drawnFrom = baseSha;
          m.gate = undefined;
        },
      });
      limited = drawn === 'limited';
      if (drawn !== 'done') return false;
      await pause();
      return true;
    };

    const bodyFrame = frameOf('body');
    if (kept(bodyFrame, force)) emit({ type: 'skip', step: 'gen', target: target.target, message: 'frames/body.png exists' });
    else if (manual) {
      if (!fs.existsSync(bodyFrame)) {
        emit({ type: 'skip', step: 'gen', target: target.target, message: `manual provider: edit ${path.relative(config.root, characterFile)} with the "body" prompt, then \`ukiyo import <file> --target ${target.target} --asset body\`, then run gen again for the limbs` });
        return false;
      }
    } else if (!(await draw('body', composePuppetPrompt(config, target), characterFile))) return limited;

    // The limbs are drawn on the cut body, so the body is cut here and not in `cut`.
    try {
      await cutEdits(target, ['body'], false);
      const { locked } = await puppetBody(target, character);
      if (marker) await writeOnBackground(target, markBody(locked.raster, marker), markerFile);
    } catch (error) {
      emit({ type: 'error', step: 'gen', target: target.target, message: `body: ${error instanceof Error ? error.message : String(error)}` });
      return false;
    }
    const drawFaces = async (): Promise<boolean> => {
      for (const face of target.faces) {
        if (kept(frameOf(face.id), force)) emit({ type: 'skip', step: 'gen', target: target.target, message: `frames/${face.id}.png exists` });
        else if (manual) emit({ type: 'skip', step: 'gen', target: target.target, message: `manual provider: edit ${path.relative(config.root, characterFile)} with the "${face.id}" prompt, then \`ukiyo import <file> --target ${target.target} --asset ${face.id}\`` });
        else if (!(await draw(face.id, composeFacePrompt(config, target, face.label), characterFile))) return limited;
      }
      return false;
    };
    if (!marker) return drawFaces();
    if (manual) {
      emit({ type: 'skip', step: 'gen', target: target.target, message: `manual provider: for each limb with "draw", edit ${path.relative(config.root, markerFile)} with the limb's prompt and attach ${path.relative(config.root, characterFile)} as the character, then \`ukiyo import <file> --target ${target.target} --asset <limb>\`` });
      return drawFaces();
    }
    const bodySha = fileSha(bodyCut);
    for (const limb of drawn) {
      if (kept(frameOf(limb.id), force)) {
        const drawnOn = readMeta(config, target).assets[limb.id]?.drawnOn;
        if (drawnOn && drawnOn !== bodySha) emit({ type: 'warn', step: 'gen', target: target.target, message: `${limb.id} was drawn on an older body. Run \`ukiyo redo ${target.target} ${limb.id}\` and gen again.` });
        else emit({ type: 'skip', step: 'gen', target: target.target, message: `frames/${limb.id}.png exists` });
        continue;
      }
      if (!(await draw(limb.id, composePuppetPrompt(config, target, limb, marker), markerFile, path.relative(config.root, characterFile)))) return limited;
    }
    return drawFaces();
  };

  /** The repair edit of a texture: its joins, drawn again. Written to `frames/repair.png`. Returns true when a rate limit stopped it. */
  const genRepair = async (target: TextureTarget, force: boolean): Promise<boolean> => {
    if (!target.repair || !fs.existsSync(tiles.textureSource(target))) return false;
    const input = await tiles.writeRepairInput(target);
    // A repair from this run of a queue entry is kept (`forceSince`).
    if (input.drawn && (!force || kept(path.join(targetDir(config, target.target), 'frames', 'repair.png'), true))) {
      emit({ type: 'skip', step: 'gen', target: target.target, message: 'frames/repair.png exists' });
      return false;
    }
    if (provider.name === 'manual') {
      emit({ type: 'skip', step: 'gen', target: target.target, message: `manual provider: edit ${path.relative(config.root, input.file)} with the "repair" prompt, then \`ukiyo import <file> --target ${target.target} --asset repair\`` });
      return false;
    }
    const drawn = await drawEdit(target, {
      id: 'repair',
      label: 'repair of the joins',
      prompt: () => composeRepairPrompt(config, target),
      input: () => input.file,
      record: (m, references) => {
        m.repairOf = input.sha;
        m.assets[target.target] = redrawn(m, target.target, references);
        m.gate = undefined;
      },
    });
    return drawn === 'limited';
  };

  /** The edge of a tileset: one edit of the whole map. Written to `frames/edge.png`. Returns true when a rate limit stopped it. */
  const genTileset = async (target: TilesetTarget, force: boolean): Promise<boolean> => {
    if (!target.edge) {
      emit({ type: 'skip', step: 'gen', target: target.target, message: 'nothing to generate: the tiles are made from the textures' });
      return false;
    }
    if (kept(path.join(targetDir(config, target.target), 'frames', 'edge.png'), force)) {
      emit({ type: 'skip', step: 'gen', target: target.target, message: 'frames/edge.png exists' });
      return false;
    }
    // Hashed before the call: a texture can change while it runs.
    const sources = filesSha(tiles.sourceFiles(target));
    try {
      for (const name of tileSources(target)) {
        const status = readMeta(config, byName.get(name)!).assets[name]?.status;
        if (status === 'rejected') throw new Error(`texture ${name} is rejected`);
        if (status !== 'approved') emit({ type: 'warn', step: 'gen', target: target.target, message: `texture ${name} is not approved yet. The edge must be drawn again if it changes.` });
      }
      const input = await tiles.writeEdgeInput(target);
      const meta = readMeta(config, target);
      meta.prompt = composeEdgePrompt(config, target);
      meta.promptVersion = config.prompts.version;
      writeMeta(config, meta);
      if (provider.name === 'manual') {
        emit({ type: 'skip', step: 'gen', target: target.target, message: `manual provider: edit ${path.relative(config.root, input)} with the prompt, then \`ukiyo import <file> --target ${target.target}\`` });
        return false;
      }
    } catch (error) {
      emit({ type: 'error', step: 'gen', target: target.target, message: error instanceof Error ? error.message : String(error) });
      return false;
    }
    const drawn = await drawEdit(target, {
      id: 'edge',
      label: 'edge',
      prompt: () => composeEdgePrompt(config, target),
      input: () => rawPath(config, target.target),
      finish: (file) => tiles.cropEdge(target, file),
      record: (m, references) => {
        m.drawnFrom = sources;
        for (const name of assetNames(target)) m.assets[name] = redrawn(m, name, []);
        m.references = references;
        m.gate = undefined;
      },
    });
    return drawn === 'limited';
  };

  // ---- gen -------------------------------------------------------------------------

  /** A strip with a `character` is not drawn without it: the frames would show another body. */
  const requireCharacter = (target: Extract<Target, { compose: 'strip' }>): void => {
    if (!target.character || options.refs?.none) return;
    const [name, asset] = splitRef(target.character);
    if (readMeta(config, byName.get(name)!).assets[asset]?.status === 'rejected') throw new Error(`character ${target.character} is rejected`);
    if (!(['final', 'cut'] as const).some((stage) => fs.existsSync(stagePath(config, name, stage, asset)))) throw new Error(`character ${target.character} is not cut yet; run \`ukiyo cut ${name}\``);
  };

  /** A new `raw.png` replaces the edits of the old one, or `cut` would take those. The approved ones are in the approved slot. */
  const dropFrames = (target: Target): void => {
    for (const name of assetNames(target)) fs.rmSync(path.join(targetDir(config, target.target), 'frames', `${name}.png`), { force: true });
    // The other images of an effect go on from the old `raw.png`.
    if (target.compose === 'effect') for (let n = 2; n <= 3; n += 1) fs.rmSync(takeFile(target, n), { force: true });
  };

  /** Image `n` of an effect: `raw.png`, then `frames/take-2.png`. */
  const takeFile = (target: EffectTarget, n: number): string => (n === 1 ? rawPath(config, target.target) : path.join(targetDir(config, target.target), 'frames', `take-${n}.png`));

  /**
   * The images of an effect after the first. Each is an edit of the one
   * before it and holds the frames that follow. Returns true when a rate
   * limit stopped it.
   */
  const genTakes = async (target: EffectTarget, force: boolean): Promise<boolean> => {
    for (let n = 2; n <= effectTakes(target); n += 1) {
      const out = takeFile(target, n);
      if (kept(out, force)) {
        emit({ type: 'skip', step: 'gen', target: target.target, message: `frames/take-${n}.png exists` });
        continue;
      }
      const input = takeFile(target, n - 1);
      if (!fs.existsSync(input)) return false;
      if (provider.name === 'manual') {
        emit({ type: 'skip', step: 'gen', target: target.target, message: `manual provider: edit ${path.relative(config.root, input)} with the "take" prompt, then \`ukiyo import <file> --target ${target.target} --asset take-${n}\`` });
        return false;
      }
      await pause();
      const drawn = await drawEdit(target, {
        id: `take-${n}`,
        label: `frames ${target.frames * (n - 1) + 1} to ${target.frames * n}`,
        prompt: () => composeTakePrompt(config, target),
        input: () => input,
        record: (m, references) => {
          for (const name of assetNames(target)) m.assets[name] = redrawn(m, name, references);
          m.gate = undefined;
        },
      });
      if (drawn === 'limited') return true;
      if (drawn === 'failed') return false;
    }
    return false;
  };

  const gen = async (names?: string[], force = false) => {
    const targets = pick(names);
    for (let i = 0; i < targets.length; i += 1) {
      const target = targets[i]!;
      // Approved art goes to the approved slot before a candidate replaces it.
      protectApproved(config, target);
      if (target.compose === 'layer') {
        if (await genLayers(target, force)) break;
        continue;
      }
      if (target.compose === 'split') {
        if (await genSplit(target, force)) break;
        continue;
      }
      if (target.compose === 'puppet') {
        if (await genPuppet(target, force)) break;
        continue;
      }
      if (target.compose === 'iso-wall') {
        emit({ type: 'skip', step: 'gen', target: target.target, message: `nothing to generate: the walls are made from ${target.base}` });
        continue;
      }
      if (target.compose === 'tileset') {
        if (await genTileset(target, force)) break;
        if (i < targets.length - 1 && target.edge) await pause();
        continue;
      }
      const raw = rawPath(config, target.target);
      if (kept(raw, force)) {
        emit({ type: 'skip', step: 'gen', target: target.target, message: 'raw.png exists' });
        if (target.compose === 'texture' && (await genRepair(target, force))) break;
        if (target.compose === 'effect' && (await genTakes(target, false))) break;
        continue;
      }
      // An image holds about `provider.limits.maxPixels` px: frames that cannot reach `drawn` x 3 are not generated.
      const size = sizeReport(config, target);
      if (size && !size.ok && !options.allowSmall) {
        emit({ type: 'error', step: 'gen', target: target.target, message: `not generated: ${size.fix} Run \`ukiyo size ${target.target}\` for the numbers.` });
        continue;
      }
      const prompt = target.compose === 'texture' ? composeTexturePrompt(config, target) : composePrompt(config, target);
      /** Read just before each write: a review made during the provider call is kept. */
      const prompted = () => ({ ...readMeta(config, target), prompt, promptVersion: config.prompts.version });
      if (provider.name === 'manual') {
        const meta = prompted();
        writeMeta(config, meta);
        emit({ type: 'skip', step: 'gen', target: target.target, message: 'manual provider: run `ukiyo prompt` then `ukiyo import`' });
        continue;
      }
      emit({ type: 'start', step: 'gen', target: target.target, message: `${target.compose}, ${defaultSize(target)}` });
      try {
        // A parts sheet with a reference is an edit of the assembled character.
        const referenceFile =
          target.compose === 'parts' && target.reference
            ? stagePath(config, splitRef(target.reference)[0], 'cut', splitRef(target.reference)[1])
            : null;
        if (referenceFile && !fs.existsSync(referenceFile)) {
          throw new Error(`reference is missing; generate and cut it first (${path.relative(config.root, referenceFile)})`);
        }
        const log = (line: string) => emit({ type: 'log', message: line });
        if (target.compose === 'strip') requireCharacter(target);
        const partsRef = target.compose === 'parts' ? target.reference : undefined;
        const call = await withReferences(target, prompt, referenceFile && partsRef ? { input: { file: referenceFile, id: partsRef }, exclude: [partsRef] } : {});
        const result = await withRetry('gen', target.target, () =>
          referenceFile
            ? provider.edit(call.prompt, referenceFile, { size: defaultSize(target), refs: call.refs, log })
            : provider.generate(call.prompt, { refs: call.refs, size: defaultSize(target), log }),
        );
        if (!result.file) throw new Error('provider returned no file');
        protectApproved(config, target);
        const meta = prompted();
        // New art goes back to the review gate: an old approval must not carry over to it.
        // The meta is written before the image, so a run that stops between the two cannot leave new art with an old review.
        resetReview(meta);
        meta.references = call.records;
        for (const name of assetNames(target)) meta.assets[name] = { ...meta.assets[name]!, references: call.records };
        meta.generatedAt = new Date().toISOString();
        meta.provider = provider.name;
        writeMeta(config, meta);
        await copyIn(result.file, raw);
        dropFrames(target);
        emit({ type: 'done', step: 'gen', target: target.target, message: path.relative(config.root, raw) });
        if (target.compose === 'texture' && target.repair) {
          await pause();
          if (await genRepair(target, true)) break;
        }
        if (target.compose === 'effect' && (await genTakes(target, true))) break;
      } catch (error) {
        emit({ type: 'error', step: 'gen', target: target.target, message: failure(error) });
        if (error instanceof RateLimitError) break;
      }
      if (i < targets.length - 1) await pause();
    }
  };

  // ---- import ----------------------------------------------------------------------

  const importFile = async (name: string, file: string, asset?: string) => {
    const target = byName.get(name);
    if (!target) throw new Error(`Unknown target "${name}"`);
    protectApproved(config, target);
    if (isDerived(target)) {
      const sources = target.compose === 'split' ? [...(target.plate ? ['plate'] : []), ...target.add.map((entry) => entry.id)] : assetNames(target);
      if (!asset || !sources.includes(asset)) throw new Error(`${target.compose === 'split' ? 'Split' : target.compose === 'puppet' ? 'Puppet' : 'Layer'} target "${name}" needs --asset <${sources.join('|')}>`);
      await copyIn(path.resolve(file), path.join(targetDir(config, target.target), 'frames', `${asset}.png`));
      const meta = readMeta(config, target);
      meta.prompt ??= composePrompt(config, target);
      const drawnOn = target.compose === 'puppet' && asset !== 'body' ? fileSha(stagePath(config, target.target, 'cut', 'body')) : null;
      if (target.compose === 'puppet' && asset === 'body') meta.drawnFrom = fileSha(stagePath(config, splitRef(target.base)[0], 'cut', splitRef(target.base)[1])) ?? undefined;
      meta.assets[asset] = { name: asset, status: 'pending', ...(meta.assets[asset]?.approved ? { approved: meta.assets[asset]!.approved } : {}), ...(drawnOn ? { drawnOn } : {}) };
      writeMeta(config, meta);
      emit({ type: 'done', step: 'import', target: target.target, message: `frames/${asset}.png` });
      return;
    }
    if (target.compose === 'iso-wall') throw new Error(`"${name}" is an iso-wall, so it takes no image. Import its base ${target.base}.`);
    if (target.compose === 'tileset' && !target.edge) throw new Error(`Tileset target "${name}" has no "edge", so it takes no image`);
    const take = target.compose === 'effect' && asset ? /^take-(\d)$/.exec(asset) : null;
    if (target.compose === 'effect' && asset && (!take || Number(take[1]) < 2 || Number(take[1]) > effectTakes(target))) throw new Error(`Effect target "${name}" takes --asset ${Array.from({ length: effectTakes(target) - 1 }, (_, i) => `take-${i + 2}`).join('|') || '(none: it is one image)'}, or no --asset for its first image`);
    const extra = target.compose === 'tileset' ? 'edge' : target.compose === 'texture' && asset === 'repair' ? 'repair' : take ? asset : undefined;
    if (extra) {
      if (take && !fs.existsSync(rawPath(config, target.target))) throw new Error(`"${name}" has no first image yet; import it with no --asset first`);
      if (target.compose === 'texture' && !fs.existsSync(tiles.textureSource(target))) throw new Error(`"${name}" has no image to repair; import the texture first`);
      await copyIn(target.compose === 'tileset' ? await tiles.cropEdge(target, path.resolve(file)) : path.resolve(file), path.join(targetDir(config, target.target), 'frames', `${extra}.png`));
      const meta = readMeta(config, target);
      meta.prompt ??= composePrompt(config, target);
      if (target.compose === 'tileset') meta.drawnFrom = filesSha(tiles.sourceFiles(target));
      else if (target.compose === 'texture') meta.repairOf = (await tiles.writeRepairInput(target)).sha;
      resetReview(meta);
      meta.generatedAt = new Date().toISOString();
      meta.provider = 'import';
      writeMeta(config, meta);
      emit({ type: 'done', step: 'import', target: target.target, message: `frames/${extra}.png` });
      return;
    }
    const raw = rawPath(config, target.target);
    await copyIn(path.resolve(file), raw);
    dropFrames(target);
    const meta = readMeta(config, target);
    meta.prompt ??= composePrompt(config, target);
    resetReview(meta);
    meta.generatedAt = new Date().toISOString();
    meta.provider = 'import';
    writeMeta(config, meta);
    emit({ type: 'done', step: 'import', target: target.target, message: path.relative(config.root, raw) });
  };

  // ---- animate (per-frame edits for strips) ----------------------------------------

  const animate = async (names?: string[], force = false) => {
    for (const target of pick(names)) {
      if (target.compose !== 'strip') continue;
      protectApproved(config, target);
      const base = stagePath(config, target.target, 'cut', target.frames[0]!);
      if (!fs.existsSync(base)) {
        emit({ type: 'skip', step: 'animate', target: target.target, message: `cut/${target.frames[0]}.png missing; run cut first` });
        continue;
      }
      for (const frame of target.frames.slice(1)) {
        const out = path.join(targetDir(config, target.target), 'frames', `${frame}.png`);
        if (kept(out, force)) {
          emit({ type: 'skip', step: 'animate', target: target.target, message: `frames/${frame}.png exists` });
          continue;
        }
        emit({ type: 'start', step: 'animate', target: target.target, message: frame });
        try {
          requireCharacter(target);
          const instruction = framePoseInstruction(config, target, frame);
          const meta = readMeta(config, target);
          const call = await withReferences(target, composeEditPrompt(config, meta.prompt ?? composePrompt(config, target), instruction, target.background), { input: { file: base, id: `${target.target}/${target.frames[0]}` }, editing: frame });
          const result = await withRetry('animate', target.target, () => provider.edit(call.prompt, base, { size: '1024x1024', refs: call.refs, log: (line) => emit({ type: 'log', message: line }) }));
          if (!result.file) throw new Error('provider returned no file');
          protectApproved(config, target);
          // The meta first, then the image (see `gen`).
          const m = readMeta(config, target);
          m.assets[frame] = { ...m.assets[frame]!, references: call.records, status: 'pending', reviewedAt: undefined, note: undefined };
          m.gate = undefined;
          writeMeta(config, m);
          await copyIn(result.file, out);
          emit({ type: 'done', step: 'animate', target: target.target, message: `frames/${frame}.png` });
        } catch (error) {
          emit({ type: 'error', step: 'animate', target: target.target, message: failure(error) });
          if (error instanceof RateLimitError) return;
        }
        await pause();
      }
    }
  };

  // ---- edit (iterate one asset) ----------------------------------------------------

  const edit = async (name: string, asset: string, instruction: string) => {
    const target = byName.get(name);
    if (!target) throw new Error(`Unknown target "${name}"`);
    if (target.compose === 'iso-wall') throw new Error(`"${name}" is an iso-wall. Edit its base ${target.base}, then run \`ukiyo final\`.`);
    if (target.compose === 'effect') throw new Error(`"${name}" is an effect: its frames are made from the whole images. Change "subject" or "notes" in the manifest and run \`ukiyo gen --force ${name}\`.`);
    if (target.compose === 'tileset') throw new Error(`"${name}" is a tileset: its tiles are drawn together. Change "edge" or "notes" in the manifest and run \`ukiyo gen --force ${name}\`.`);
    protectApproved(config, target);
    const source = stagePath(config, target.target, 'cut', asset);
    if (!fs.existsSync(source)) throw new Error(`cut/${asset}.png missing for ${name}; run cut first`);
    emit({ type: 'start', step: 'edit', target: target.target, message: asset });
    const prompt = readMeta(config, target).prompt;
    const call = await withReferences(target, composeEditPrompt(config, assetSection(prompt ?? composePrompt(config, target), asset), instruction, target.background), { input: { file: source, id: `${target.target}/${asset}` }, editing: asset });
    const result = await withRetry('edit', target.target, () => provider.edit(call.prompt, source, { size: '1024x1024', refs: call.refs, log: (line) => emit({ type: 'log', message: line }) }));
    if (!result.file) throw new Error('provider returned no file');
    const out = path.join(targetDir(config, target.target), 'frames', `${asset}.png`);
    // The art can have been approved during the call. Read again, so the review is kept.
    protectApproved(config, target);
    // The meta first, then the image (see `gen`).
    const meta = readMeta(config, target);
    meta.assets[asset] = { name: asset, status: 'pending', references: call.records, ...(meta.assets[asset]?.approved ? { approved: meta.assets[asset]!.approved } : {}), ...(meta.assets[asset]?.drawnOn ? { drawnOn: meta.assets[asset]!.drawnOn } : {}) };
    writeMeta(config, meta);
    await copyIn(result.file, out);
    for (const stage of ['final'] as const) {
      const file = stagePath(config, target.target, stage, asset);
      if (fs.existsSync(file)) fs.rmSync(file);
    }
    emit({ type: 'done', step: 'edit', target: target.target, message: `frames/${asset}.png; run cut` });
  };

  return { gen, importFile, animate, edit };
}
