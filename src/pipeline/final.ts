import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { assetNames, drawnFloor, frameName, isRoom, isTileArt, splitRef, type IsoWallTarget, type LayerTarget, type PuppetTarget, type SplitTarget, type Target, type TilesetTarget } from '../manifest.js';
import { readMeta, stagePath, targetDir, writeMeta, type Box } from '../meta.js';
import { alphaBounds, fitTo, trimAndAlign, unionBox } from '../ops/crop.js';
import { extractLayer, register, tintRaster } from '../ops/register.js';
import { neutralize } from '../ops/tint.js';
import { setStroke, supersample, supersampleFactor } from '../ops/stroke.js';
import { declaredAspect, matchesAspect, padToAspect } from '../ops/aspect.js';
import { readRaster, toSharp, writePng } from '../ops/raster.js';
import { bodyCore, bodyDrift } from '../ops/body.js';
import { EDGE_ANGLE, edgeAngles, groundCentre } from '../ops/iso.js';
import { cellPx, footprintUnits, isoOf } from '../view.js';
import { motionGifPath, writeMotionGif } from '../motion/gif.js';
import { isMultipart } from '../motion/scene.js';
import { approvedPath, fileSha, markSplitsStale, protectApproved } from '../approved.js';
import { runGates } from '../gates.js';
import { layerFloors, sizeReport } from '../size.js';
import type { Core } from './core.js';
import type { LightsSteps } from './lights.js';
import type { SplitSteps } from './split.js';
import type { PuppetSteps } from './puppet.js';
import { filesSha, type TileSteps } from './tiles.js';
import type { WallSteps } from './walls.js';

export type FinalSteps = ReturnType<typeof createFinalSteps>;

/** `ukiyo final` and `ukiyo motion`. */
export function createFinalSteps(core: Core, lights: LightsSteps, split: SplitSteps, puppet: PuppetSteps, tiles: TileSteps, walls: WallSteps) {
  const { config, manifest, emit, options, scaleFor, byName, anchorFor, basePivot, baseOf, madeKey, settle, pick } = core;
  const { ownLights, effectLights, ownWater } = lights;
  const { finalizeSplit, assembleRig } = split;
  const { finalizePuppet } = puppet;

  /** `stroke` is set in atlas px at the base scale; keep it the same width on screen. */
  const strokeFor = (target: Target): number => (target.stroke ?? 0) * (scaleFor(target) / config.atlas.scale);
  const pxFor = (target: Target): { height?: number; width?: number } => {
    const kind = config.kinds[target.kind];
    if (!kind) throw new Error(`Target "${target.target}" uses unknown kind "${target.kind}". Add it to ukiyo.json kinds.`);
    const px = config.atlas.unit * scaleFor(target);
    const height = target.height ?? kind.height;
    const width = target.width ?? kind.width;
    const ground = footprintUnits(config, target);
    if (ground !== undefined) return { width: ground * px };
    if (target.compose === 'backdrop' && !(isRoom(target) && target.height !== undefined)) return { width: (width ?? 8) * px };
    // A target that sets its own `width` and no `height` fits each asset to that width: long thin art of different thickness.
    if (target.width !== undefined && target.height === undefined) return { width: target.width * px };
    return { height: (height ?? 1) * px };
  };

  /**
   * The px the longest side of each output needs: the target's `drawn` x 3,
   * and for a base of `layer` targets with `drawn`, what each layer needs. A
   * layer is exported at its base's scale, so its need moves to the base by
   * the ratio of the two current finals (base longest side over layer longest
   * side). Before the layer has a final, the ratio is not known: `final` of
   * the layer then reports it, and the next `final` of the base uses it.
   */
  const floorsFor = async (target: Target, outputs: string[]): Promise<(number | undefined)[]> => {
    const own = target.compose === 'parts' ? undefined : drawnFloor(target);
    const layers = layerFloors(manifest, target.target);
    const longest = async (file: string) => {
      const m = await sharp(file).metadata();
      return Math.max(m.width ?? 0, m.height ?? 0);
    };
    return Promise.all(
      outputs.map(async (name) => {
        let floor = own;
        for (const layer of layers) {
          if (layer.asset !== name) continue;
          const baseFile = stagePath(config, target.target, 'final', name);
          const layerFile = stagePath(config, layer.layer, 'final', layer.id);
          if (!fs.existsSync(baseFile) || !fs.existsSync(layerFile)) continue;
          // One px less on the layer: its size was rounded, and the floor must not fall short by that px.
          const ratio = (await longest(baseFile)) / Math.max(1, (await longest(layerFile)) - 1);
          floor = Math.max(floor ?? 0, Math.ceil(layer.floor * ratio));
        }
        return floor;
      }),
    );
  };

  /**
   * Raises the export size `px` so that the longest side of every file reaches
   * its floor (`floorsFor`) after `fitTo`. One factor for all files, so the
   * assets of a sheet or strip keep their relative sizes. Emits one line when
   * a floor sets a larger export than `height` or `width`.
   */
  const raiseToDrawn = async (target: Target, px: { height?: number; width?: number }, files: string[], floors: (number | undefined)[]): Promise<{ height?: number; width?: number }> => {
    let k = 1;
    let floor = 0;
    for (let i = 0; i < files.length; i += 1) {
      const need = floors[i];
      if (need === undefined) continue;
      const m = await sharp(files[i]!).metadata();
      const w = m.width ?? 1;
      const h = m.height ?? 1;
      const longest = px.width ? px.width * Math.max(1, h / w) : (px.height ?? h) * Math.max(1, w / h);
      if (need / longest > k) [k, floor] = [need / longest, need];
    }
    if (k <= 1) return px;
    const raised = px.width ? { width: Math.ceil(px.width * k) } : { height: Math.ceil((px.height ?? 1) * k) };
    const side = px.width ? 'wide' : 'tall';
    const why = target.drawn !== undefined && floor === drawnFloor(target) ? `drawn ${target.drawn} CSS px` : 'the drawn size of a layer on it';
    emit({ type: 'warn', step: 'final', target: target.target, message: `${why} needs ${floor} px on the longest side: export raised from ${Math.round(px.width ?? px.height ?? 0)} to ${raised.width ?? raised.height} px ${side}.` });
    return raised;
  };

  /**
   * One error line for each final whose real detail (longest side x `detail`)
   * is under its floor. For a `parts` target the floor of `drawn` is on its
   * reference part only (it was added to `floors` there).
   */
  const shortOfFloor = async (target: Target, outputs: string[], floors: (number | undefined)[], meta: ReturnType<typeof readMeta>): Promise<string[]> => {
    const lines: string[] = [];
    for (let i = 0; i < outputs.length; i += 1) {
      const floor = floors[i];
      const file = stagePath(config, target.target, 'final', outputs[i]!);
      if (floor === undefined || !fs.existsSync(file)) continue;
      const m = await sharp(file).metadata();
      const detail = meta.assets[outputs[i]!]?.detail ?? 1;
      const have = Math.round(Math.max(m.width ?? 0, m.height ?? 0) * Math.min(1, detail));
      if (have >= floor) continue;
      const frame = frameName(target, outputs[i]!);
      const head = `${frame} has ${have} px of real detail, needs ${floor} px`;
      if (target.compose === 'layer') {
        const base = splitRef(target.layers.find((l) => l.id === outputs[i])?.base ?? target.base)[0];
        lines.push(
          detail < 1
            ? `${head} (drawn ${target.drawn} CSS px x 3). The layer takes the scale of ${base}, and the source of ${base} is too small. Generate ${base} larger: run \`ukiyo size ${base}\`.`
            : `${head} (drawn ${target.drawn} CSS px x 3). Run \`ukiyo final --force ${base}\` (it raises the base export for this layer), then \`ukiyo final --force ${target.target}\`.`,
        );
        continue;
      }
      const report = sizeReport(config, target);
      const fix = report && !report.ok ? report.fix : `Generate it again with \`ukiyo gen --force ${target.target}\`: one image should give about ${report?.framePx ?? '?'} px per frame. Run \`ukiyo size ${target.target}\`.`;
      lines.push(`${head}. The source is too small, so final cannot fix it. ${fix}`);
    }
    return lines;
  };

  /**
   * Compares the body of each strip frame with the approved character (shape)
   * and with the first frame (shape and size). Limbs and large hands are not
   * part of the body, so they do not count. Warns; it never blocks.
   */
  const checkStripBody = async (target: Target, meta: ReturnType<typeof readMeta>, outputs: string[]): Promise<void> => {
    if (target.compose !== 'strip' || !target.character) return;
    const [name, asset] = splitRef(target.character);
    const file = (['final', 'cut'] as const).map((stage) => stagePath(config, name, stage, asset)).find((f) => fs.existsSync(f));
    const character = file ? bodyCore(await readRaster(file)) : null;
    const percent = (v: number) => `${v > 0 ? '+' : ''}${Math.round(v * 100)}%`;
    const warnings: string[] = [];
    // The width of a body changes with its direction: compare only frames of one direction.
    const facingOf = (frame: string) => target.facings?.[target.frames.indexOf(frame)];
    const firsts = new Map<string | undefined, { name: string; core: NonNullable<ReturnType<typeof bodyCore>> }>();
    for (const frame of outputs) {
      const core = bodyCore(await readRaster(stagePath(config, target.target, 'final', frame)));
      if (!core) continue;
      const facing = facingOf(frame);
      const first = firsts.get(facing);
      const shape = character && (!facing || facing === byName.get(name)!.facing) ? bodyDrift(character, core).shape : 0;
      const size = first ? bodyDrift(first.core, core).size : 0;
      if (!first) firsts.set(facing, { name: frame, core });
      if (Math.abs(shape) > 0.2) warnings.push(`${frame}: the body is ${percent(shape)} wider for its height than ${target.character}`);
      if (Math.abs(size) > 0.1) warnings.push(`${frame}: the body is ${percent(size)} larger than in ${first!.name}`);
    }
    meta.warnings = [...meta.warnings.filter((w) => !w.startsWith('body ')), ...warnings.map((w) => `body ${w}`)];
    for (const warning of warnings) emit({ type: 'warn', step: 'final', target: target.target, message: warning });
  };

  // ---- final (crop + align + fit) --------------------------------------------------

  /**
   * One overlay: register the edit to its base, keep the new pixels, and
   * write it at the base's scale with a pivot on the base's anchor point, so
   * drawing base and overlay at the same position lines them up.
   */
  const finalizeLayer = async (target: LayerTarget, name: string, input: string, output: string, meta: ReturnType<typeof readMeta>): Promise<{ message: string; failed: boolean } | null> => {
    const ref = baseOf(target, name)!;
    const [baseName, baseAsset] = splitRef(ref);
    const baseTarget = byName.get(baseName)!;
    const baseCutFile = stagePath(config, baseName, 'cut', baseAsset);
    const baseFinalFile = stagePath(config, baseName, 'final', baseAsset);
    if (!fs.existsSync(baseCutFile) || !fs.existsSync(baseFinalFile)) {
      return { failed: true, message: `layer ${name}: base ${ref} has no final yet; run \`ukiyo final ${baseName}\` first.` };
    }
    const baseCut = await readRaster(baseCutFile);
    const tinted = tintRaster(baseCut, target.baseTint);
    const edit = await readRaster(input);
    const transform = register(tinted, edit);
    const bb = alphaBounds(baseCut)!;
    const minArea = Math.max(24, Math.round(bb.width * bb.height * 0.0015));
    const extracted = extractLayer(tinted, edit, transform, target.diffThreshold, minArea);
    const ob = alphaBounds(extracted.raster, 24);
    if (!ob) {
      meta.assets[name] = { ...meta.assets[name]!, registration: { iou: transform.iou, scale: transform.scale, coverage: 0 } };
      return { failed: true, message: `layer ${name}: no new pixels found; the edit may not have added the item.` };
    }
    // Scale: the same px-per-source-px the base got in its final.
    const baseFinal = await readRaster(baseFinalFile);
    const fb = alphaBounds(baseFinal)!;
    const factor = fb.height / bb.height;
    // Pivot: the base's anchor point, in base-cut pixels.
    const a = basePivot(baseTarget, baseAsset, fb) ?? anchorFor(baseTarget);
    const pivotX = bb.x + bb.width * a.x;
    const pivotY = bb.y + bb.height * a.y;
    const pad = 2;
    const left = Math.max(0, ob.x - pad);
    const top = Math.max(0, ob.y - pad);
    const width = Math.min(extracted.raster.width - left, ob.width + pad * 2);
    const height = Math.min(extracted.raster.height - top, ob.height + pad * 2);
    const outWidth = Math.max(1, Math.round(width * factor));
    const outHeight = Math.max(1, Math.round(height * factor));
    fs.mkdirSync(path.dirname(output), { recursive: true });
    let crop = await readRaster(await toSharp(extracted.raster).extract({ left, top, width, height }).png().toBuffer());
    if (target.stroke) {
      const ss = supersampleFactor(crop.width, crop.height);
      const stroked = setStroke(await supersample(crop, ss), strokeFor(target) / factor, target.strokeColor, ss);
      if (stroked) {
        crop = stroked.raster;
        emit({ type: 'log', message: `${target.target}/${name}: outline ${(stroked.before * factor).toFixed(1)} -> ${strokeFor(target)} px` });
      }
    }
    await toSharp(crop).resize(outWidth, outHeight, { kernel: 'lanczos3', fit: 'fill' }).png().toFile(output);
    const originX = left - extracted.margin;
    const originY = top - extracted.margin;
    const anchor = { x: (pivotX - originX) / width, y: (pivotY - originY) / height };
    meta.assets[name] = {
      ...meta.assets[name]!,
      width: outWidth,
      height: outHeight,
      anchor,
      iso: readMeta(config, baseTarget).assets[baseAsset]?.iso,
      isoKey: madeKey(target, name),
      // The layer has the px density of the base cut: a base final larger than its cut enlarges the layer too.
      builtOn: fileSha(baseFinalFile) ?? undefined,
      detail: factor > 1.01 ? Math.round((1 / factor) * 1000) / 1000 : 1,
      sourceScale: Math.round((1 / factor) * 1000) / 1000,
      registration: { iou: Number(transform.iou.toFixed(3)), scale: Number(transform.scale.toFixed(4)), coverage: Number(extracted.coverage.toFixed(3)) },
    };
    if (transform.iou < 0.8) return { failed: false, message: `layer ${name}: weak registration (overlap ${transform.iou.toFixed(2)}); the edit may have moved or reshaped the base.` };
    return null;
  };

  /**
   * Set the outline of a source image so it is `target.stroke` atlas px wide
   * after it is resized to `outHeight`. No-op without `stroke`.
   */
  const applyStroke = async (target: Target, file: string, outHeight: number) => {
    if (!target.stroke) return;
    const raster = await readRaster(file);
    const factor = outHeight / raster.height;
    // Work supersampled and keep the big copy: `fitTo` then does the one downscale.
    const ss = supersampleFactor(raster.width, raster.height);
    const stroked = setStroke(await supersample(raster, ss), strokeFor(target) / factor, target.strokeColor, ss);
    if (!stroked) return;
    await writePng(stroked.raster, file);
    emit({ type: 'log', message: `${target.target}/${path.basename(file, '.png')}: outline ${(stroked.before * factor).toFixed(1)} -> ${strokeFor(target)} px` });
  };

  /**
   * Pad every final PNG of a target to its declared aspect ratio, anchored on
   * the kind's anchor, and move its pivot and `content` box with the art.
   * Returns how many files were padded. A seamless backdrop is not padded
   * (transparent edges would break the tiling); it is reported instead.
   */
  const enforceAspect = async (target: Target, meta: ReturnType<typeof readMeta>, outputs: string[]): Promise<number> => {
    const declared = declaredAspect(config, target);
    let padded = 0;
    for (const name of outputs) {
      const file = stagePath(config, target.target, 'final', name);
      if (!fs.existsSync(file)) continue;
      const m = await sharp(file).metadata();
      const width = m.width ?? 1;
      const height = m.height ?? 1;
      const asset = meta.assets[name]!;
      asset.content ??= { x: 0, y: 0, width, height };
      if (!declared || matchesAspect(width, height, declared.ratio)) continue;
      if (target.compose === 'backdrop' && target.seamless) {
        emit({ type: 'warn', step: 'final', target: target.target, message: `${name} is ${width}x${height}, not ${declared.label}; a seamless backdrop is not padded. Regenerate it at ${declared.label}.` });
        continue;
      }
      const pad = await padToAspect(file, declared.ratio, config.kinds[target.kind]?.anchor ?? 'bottom-center');
      if (!pad) continue;
      const anchor = asset.anchor ?? anchorFor(target);
      asset.anchor = { x: (anchor.x * width + pad.dx) / pad.width, y: (anchor.y * height + pad.dy) / pad.height };
      asset.content = { ...asset.content, x: asset.content.x + pad.dx, y: asset.content.y + pad.dy };
      asset.width = pad.width;
      asset.height = pad.height;
      padded += 1;
    }
    return padded;
  };

  /**
   * The pivot, footprint and direction of an isometric final. `source` is the
   * art before the resize, where its edges are the sharpest. `grow`: how much
   * `drawn` made the export larger than the grid. `shared`: the box of all
   * frames of a strip, for its `origin`.
   */
  const placeOnGrid = async (target: Target, name: string, source: string, meta: ReturnType<typeof readMeta>, grow: number, shared?: Box): Promise<void> => {
    const asset = meta.assets[name]!;
    asset.iso = isoOf(config, target, name);
    if (asset.iso && grow > 1) asset.iso.tile = Math.round(cellPx(config, scaleFor(target)) * grow * 1000) / 1000;
    if (!target.footprint && !target.origin) return;
    const final = await readRaster(stagePath(config, target.target, 'final', name));
    const box = shared ?? alphaBounds(final, 127);
    if (!box) return;
    const at = target.origin
      ? { x: box.x + box.width * target.origin[0], y: box.y + box.height * target.origin[1] }
      : groundCentre(final, box, target.footprint!, cellPx(config, scaleFor(target)) * grow);
    asset.anchor = { x: at.x / final.width, y: at.y / final.height };
    if (!target.footprint) return;
    const drawn = await readRaster(source);
    const bounds = alphaBounds(drawn, 127);
    if (!bounds) return;
    const angles = Object.entries(edgeAngles(drawn, bounds)).filter((entry): entry is [string, number] => entry[1] !== null && Math.abs(entry[1] - EDGE_ANGLE) > 4);
    if (angles.length === 0) return;
    const message = `angle ${name}: ${angles.map(([side, angle]) => `the lower ${side} edge is at ${angle.toFixed(0)}°`).join(' and ')}, not ${EDGE_ANGLE.toFixed(0)}°. It does not line up with the grid.`;
    meta.warnings.push(message);
    emit({ type: 'warn', step: 'final', target: target.target, message });
  };

  /** Writes `lights` of each output that is not a split output. Returns how many lights. */
  const storeLights = async (target: Target, meta: ReturnType<typeof readMeta>, outputs: string[]): Promise<number> => {
    if (isTileArt(target)) return 0;
    let count = 0;
    const ofEffect = target.compose === 'effect' ? await effectLights(target, outputs) : undefined;
    for (const name of outputs) {
      const asset = meta.assets[name];
      if (!asset) continue;
      const water = await ownWater(target, name);
      if (water) asset.water = water;
      else delete asset.water;
      const found = ofEffect ? ofEffect.get(name) : await ownLights(target, name);
      if (found) {
        const before = JSON.stringify(asset.lights ?? null);
        asset.lights = found;
        // New points need a new look.
        if (before !== JSON.stringify(found) && asset.lightReview) asset.lightReview = { status: 'pending' };
        count += found.length;
      } else {
        delete asset.lights;
        delete asset.lightReview;
      }
    }
    return count;
  };

  /** Runs the project's post-final gates on a target and records the result. */
  const gateTarget = async (target: Target): Promise<void> => {
    if (options.noGates || config.gates.length === 0) return;
    // A split's pixels are cut from its base, which passed its own gates.
    if (target.compose === 'split') return;
    const record = await runGates(config, target);
    if (!record) return;
    // A gate may have written review fields: read meta.json again before adding the record.
    const m = readMeta(config, target);
    m.gate = record;
    writeMeta(config, m);
    const failed = record.results.filter((r) => r.code !== 0).map((r) => r.name);
    emit({ type: failed.length ? 'warn' : 'done', step: 'final', target: target.target, message: failed.length ? `gate failed: ${failed.join(', ')}` : `gate passed (${record.results.length})` });
    settle(target, 'final');
  };

  /**
   * An approval is for the pixels that were reviewed: an output whose final
   * changed goes back to `pending`. An export of the approved cut at another
   * scale keeps its approval.
   */
  const resetChanged = (target: Target, meta: ReturnType<typeof readMeta>, outputs: string[], before: Map<string, string | null>, oldScale: number | undefined): void => {
    for (const n of outputs) {
      const asset = meta.assets[n]!;
      if (asset.status === 'pending') continue;
      const now = fileSha(stagePath(config, target.target, 'final', n));
      const old = before.get(n) ?? asset.approved?.sha256;
      if (!now || !old || now === old) continue;
      const approvedCut = fileSha(approvedPath(config, target.target, 'cut', n));
      const rescaled = (asset.approved?.scale ?? oldScale) !== scaleFor(target);
      if (asset.status === 'approved' && rescaled && approvedCut && approvedCut === fileSha(stagePath(config, target.target, 'cut', n))) continue;
      meta.assets[n] = { ...asset, status: 'pending', reviewedAt: undefined };
    }
  };

  /** The confirmation GIF of multipart art. The finals stay valid when it fails. */
  const previewMotion = async (target: Target): Promise<void> => {
    try {
      const made = await writeMotionGif(config, manifest, target);
      if (made === 'written') emit({ type: 'done', step: 'final', target: target.target, message: `motion preview: ${path.relative(config.root, motionGifPath(config, target.target))}` });
    } catch (error) {
      emit({ type: 'warn', step: 'final', target: target.target, message: `no motion preview: ${error instanceof Error ? error.message : String(error)}` });
    }
  };

  /** Writes the confirmation GIFs again and returns their paths. */
  const motion = async (names?: string[]): Promise<string[]> => {
    const files: string[] = [];
    for (const target of pick(names).filter(isMultipart)) {
      emit({ type: 'start', step: 'motion', target: target.target });
      try {
        const file = motionGifPath(config, target.target);
        if ((await writeMotionGif(config, manifest, target, true)) === 'none') {
          emit({ type: 'skip', step: 'motion', target: target.target, message: 'no motion, or final/ is not complete' });
          continue;
        }
        files.push(file);
        emit({ type: 'done', step: 'motion', target: target.target, message: path.relative(config.root, file) });
      } catch (error) {
        emit({ type: 'error', step: 'motion', target: target.target, message: error instanceof Error ? error.message : String(error) });
      }
    }
    return files;
  };

  /** The tiles of a tileset fit each other, so a change of one tile sends all of them back to review. */
  const finalizeTiles = async (target: TilesetTarget): Promise<void> => {
    protectApproved(config, target);
    const meta = readMeta(config, target);
    const outputs = assetNames(target);
    const finalOf = (name: string) => stagePath(config, target.target, 'final', name);
    const dir = path.join(targetDir(config, target.target), '.tmp');
    const madeOf = (name: string) => path.join(dir, `${name}.png`);
    emit({ type: 'start', step: 'final', target: target.target });
    try {
      const builtOn = filesSha(tiles.sourceFiles(target));
      const summary = await tiles.finalizeTileset(target, meta, dir);
      const changed = outputs.some((n) => fileSha(madeOf(n)) !== fileSha(finalOf(n)));
      for (const n of outputs) meta.assets[n] = { ...meta.assets[n]!, builtOn, ...(changed ? { status: 'pending' as const, reviewedAt: undefined } : {}) };
      meta.finalScale = scaleFor(target);
      // The status changes before the files: an interrupted run must not leave new tiles with an old approval.
      writeMeta(config, meta);
      if (changed) {
        fs.mkdirSync(path.dirname(finalOf(outputs[0]!)), { recursive: true });
        for (const n of outputs) fs.renameSync(madeOf(n), finalOf(n));
      }
      emit({ type: 'done', step: 'final', target: target.target, message: `${summary}${changed ? '' : ', unchanged'}` });
      await gateTarget(target);
    } catch (error) {
      emit({ type: 'error', step: 'final', target: target.target, message: error instanceof Error ? error.message : String(error) });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  const finalize = async (names?: string[], force = false) => {
    // Splits, puppets and walls are built on their base's final: finalize every base first.
    const picked = pick(names);
    const onBase = (t: Target): t is SplitTarget | PuppetTarget | IsoWallTarget => t.compose === 'split' || t.compose === 'puppet' || t.compose === 'iso-wall';
    const isTileset = (t: Target): t is TilesetTarget => t.compose === 'tileset';
    for (const target of [...picked.filter((t) => !onBase(t) && !isTileset(t)), ...manifest.filter((t) => isTileset(t) && picked.includes(t)), ...picked.filter(onBase)]) {
      if (isTileset(target)) {
        await finalizeTiles(target);
        continue;
      }
      if (onBase(target)) {
        // Deterministic and quick: always rebuilt from the base and the manifest. An output whose pixels change goes back to pending.
        protectApproved(config, target);
        const meta = readMeta(config, target);
        const before = new Map(assetNames(target).map((n) => {
          const file = stagePath(config, target.target, 'final', n);
          return [n, fs.existsSync(file) ? fs.readFileSync(file) : null] as const;
        }));
        try {
          const wall = target.compose === 'iso-wall' ? await walls.finalizeWall(target, meta) : undefined;
          if (target.compose === 'puppet') await finalizePuppet(target, meta);
          else if (target.compose === 'split') await finalizeSplit(target, meta);
          const builtOn = fileSha(stagePath(config, splitRef(target.base)[0], 'final', splitRef(target.base)[1])) ?? undefined;
          const builtBody = target.compose === 'puppet' ? (fileSha(stagePath(config, target.target, 'final', 'body')) ?? undefined) : undefined;
          let changed = 0;
          for (const n of assetNames(target)) {
            const file = stagePath(config, target.target, 'final', n);
            const old = before.get(n);
            if (fs.existsSync(file)) meta.assets[n] = { ...meta.assets[n]!, builtOn, isoKey: madeKey(target, n), ...(builtBody && n !== 'body' ? { builtBody } : {}) };
            if (!fs.existsSync(file) || (old && old.equals(fs.readFileSync(file)))) continue;
            changed += 1;
            meta.assets[n] = { ...meta.assets[n]!, status: 'pending', reviewedAt: undefined };
          }
          // A split shares its base's pixels, so it was exported at the base's scale. A wall has the scale of its own group.
          const baseMeta = target.compose === 'iso-wall' ? undefined : manifest.find((t) => t.target === splitRef(target.base)[0]);
          meta.finalScale = (baseMeta ? readMeta(config, baseMeta).finalScale : undefined) ?? scaleFor(target);
          writeMeta(config, meta);
          const lit = meta.lights?.length ?? 0;
          emit({ type: 'done', step: 'final', target: target.target, message: `${wall ?? `${assetNames(target).length} outputs on the base canvas`}${changed ? `, ${changed} changed` : ''}${lit ? `, ${lit} light${lit === 1 ? '' : 's'}` : ''}` });
          if (meta.stale) emit({ type: 'warn', step: 'final', target: target.target, message: `stale: ${meta.stale.base} changed; redo ${meta.stale.redo.join(', ')} before pack ships these outputs` });
          await gateTarget(target);
          await previewMotion(target);
        } catch (error) {
          emit({ type: 'error', step: 'final', target: target.target, message: error instanceof Error ? error.message : String(error) });
        }
        continue;
      }
      const finalizeOne = async (): Promise<void> => {
        const metaBefore = readMeta(config, target);
        const outputs = assetNames(target).filter((n) => !metaBefore.assets[n]?.missing);
        const inputs = outputs.map((n) => stagePath(config, target.target, 'cut', n));
        const finals = outputs.map((n) => stagePath(config, target.target, 'final', n));
        // A newer cut (a re-cut sheet, a regenerated asset) is finalised again.
        // So is a layer whose base has a new final: its size and place come from that final.
        const newBase = (n: string): boolean => {
          if (target.compose !== 'layer' || !inputs.every((f) => fs.existsSync(f))) return false;
          const [baseName, baseAsset] = splitRef(baseOf(target, n)!);
          const baseFinal = stagePath(config, baseName, 'final', baseAsset);
          if (!fs.existsSync(baseFinal)) return false;
          const from = metaBefore.assets[n]?.builtOn;
          return from ? from !== fileSha(baseFinal) : fs.statSync(baseFinal).mtimeMs > fs.statSync(stagePath(config, target.target, 'final', n)).mtimeMs;
        };
        const newRepair = (f: string): boolean => {
          const repair = path.join(targetDir(config, target.target), 'frames', 'repair.png');
          return target.compose === 'texture' && target.repair && fs.existsSync(repair) && fs.statSync(repair).mtimeMs > fs.statSync(f).mtimeMs;
        };
        const stale = finals.some((f, i) => fs.existsSync(f) && (metaBefore.assets[outputs[i]!]?.isoKey !== madeKey(target, outputs[i]!) || (fs.existsSync(inputs[i]!) && fs.statSync(inputs[i]!).mtimeMs > fs.statSync(f).mtimeMs) || newBase(outputs[i]!) || newRepair(f)));
        if (finals.every((f) => fs.existsSync(f)) && !force && !stale) {
          // Finals exist: only bring them to the declared aspect ratio.
          const declared = declaredAspect(config, target);
          const padded = await enforceAspect(target, metaBefore, outputs);
          const lit = await storeLights(target, metaBefore, outputs);
          writeMeta(config, metaBefore);
          const lights = lit ? `${lit} light${lit === 1 ? '' : 's'}` : '';
          if (padded > 0) emit({ type: 'done', step: 'final', target: target.target, message: `padded ${padded} to ${declared?.label}${lights ? `, ${lights}` : ''}` });
          else emit({ type: 'skip', step: 'final', target: target.target, message: `final/ complete${lights ? `; ${lights}` : ''}` });
          return;
        }
        if (outputs.length === 0 || !inputs.every((f) => fs.existsSync(f))) {
          emit({ type: 'skip', step: 'final', target: target.target, message: 'cut/ incomplete' });
          return;
        }
        emit({ type: 'start', step: 'final', target: target.target });
        try {
          const meta = readMeta(config, target);
          meta.warnings = meta.warnings.filter((w) => !w.startsWith('layer ') && !w.startsWith('angle '));
          // New finals: the old content boxes no longer apply.
          for (const n of outputs) {
            delete meta.assets[n]!.content;
            if (target.compose === 'layer') continue;
            delete meta.assets[n]!.iso;
            meta.assets[n]!.isoKey = madeKey(target, n);
          }
          const anchor = anchorFor(target);
          fs.mkdirSync(path.dirname(finals[0]!), { recursive: true });
          let px = pxFor(target);
          // Measured before the new finals replace the old ones: a layer floor uses the ratio of the current finals.
          const floors = await floorsFor(target, outputs);
          const failedLayers: string[] = [];
          if (target.compose === 'layer') {
            for (let i = 0; i < outputs.length; i += 1) {
              const warning = await finalizeLayer(target, outputs[i]!, inputs[i]!, finals[i]!, meta);
              if (!warning) continue;
              meta.warnings.push(warning.message);
              if (warning.failed) failedLayers.push(warning.message);
              else emit({ type: 'warn', step: 'final', target: target.target, message: warning.message });
            }
          } else if (target.compose === 'texture') {
            px = { width: await tiles.finalizeTexture(target, meta) };
          } else if (target.compose === 'effect') {
            // `cut` put every frame on one canvas with the anchor point on its bottom centre, or on its centre.
            px = await raiseToDrawn(target, px, inputs, floors);
            const at = target.anchor === 'bottom' ? { x: 0.5, y: 1 } : { x: 0.5, y: 0.5 };
            for (let i = 0; i < outputs.length; i += 1) {
              const size = await fitTo(inputs[i]!, finals[i]!, px);
              meta.assets[outputs[i]!] = { ...meta.assets[outputs[i]!]!, ...size, anchor: at };
            }
          } else if (target.compose === 'backdrop' && !isRoom(target)) {
            px = await raiseToDrawn(target, px, [inputs[0]!], floors);
            const size = await fitTo(inputs[0]!, finals[0]!, px);
            meta.assets[outputs[0]!] = { ...meta.assets[outputs[0]!]!, ...size, anchor };
          } else {
            const tmpDir = path.join(targetDir(config, target.target), '.tmp');
            fs.mkdirSync(tmpDir, { recursive: true });
            const aligned = outputs.map((n) => path.join(tmpDir, `${n}.png`));
            if (target.compose === 'strip') {
              await trimAndAlign(inputs, aligned, config.kinds[target.kind]?.anchor ?? 'bottom-center', 2);
            } else {
              for (let i = 0; i < inputs.length; i += 1) {
                await trimAndAlign([inputs[i]!], [aligned[i]!], config.kinds[target.kind]?.anchor ?? 'bottom-center', 2);
              }
            }
            if (target.compose === 'parts') {
              const dims = await Promise.all(aligned.map(async (file) => {
                const m = await sharp(file).metadata();
                return { w: m.width ?? 1, h: m.height ?? 1 };
              }));
              const tallest = Math.max(1, ...dims.map((d) => d.h));
              const proportions = target.proportions;
              const anchorIndex = target.uniformFrom ? outputs.indexOf(target.uniformFrom) : -1;
              if (proportions && target.uniformFrom && anchorIndex < 0) meta.warnings.push(`uniformFrom part "${target.uniformFrom}" not found; parts left unscaled.`);
              if (proportions && !target.uniformFrom) {
                for (const name of outputs) if (proportions[name] === undefined) meta.warnings.push(`No proportion for part "${name}"; scaled by the tallest part instead.`);
              }
              /** Output height of each part for a base height (the kind height, or the tallest part). */
              const heightsFor = (base: number): number[] => {
                if (proportions && target.uniformFrom) {
                  // One factor for every part: the named part reaches its proportion,
                  // the rest keep the relative size the model drew. Strokes stay even.
                  const fraction = proportions[target.uniformFrom] ?? 1;
                  const factor = anchorIndex >= 0 ? (base * fraction) / dims[anchorIndex]!.h : 1;
                  return outputs.map((name, i) => {
                    const own = name !== target.uniformFrom ? proportions[name] : undefined;
                    return own !== undefined ? Math.max(1, Math.round(base * own)) : Math.max(1, Math.round(dims[i]!.h * factor));
                  });
                }
                if (proportions) {
                  // Fixed proportions: each part is a set fraction of the kind height,
                  // so every skin of a rig has identical part sizes.
                  return outputs.map((name, i) => (proportions[name] !== undefined ? Math.max(1, Math.round(base * proportions[name]!)) : Math.max(1, dims[i]!.h)));
                }
                // Parts of one character scale together: the tallest part gets the
                // kind height and every other part keeps its relative size.
                return dims.map((d) => Math.max(1, Math.round((d.h * base) / tallest)));
              };
              let base = proportions ? (px.height ?? config.atlas.unit * scaleFor(target)) : (px.height ?? tallest);
              let heights = heightsFor(base);
              // `drawn` is the size of the reference part: `uniformFrom`, else the part with the longest side. A layer on a part adds its own floor.
              const aspect = (i: number) => Math.max(1, dims[i]!.w / dims[i]!.h);
              const floor = drawnFloor(target);
              if (floor !== undefined) {
                let ref = anchorIndex;
                if (ref < 0) for (let i = 0; i < outputs.length; i += 1) if (ref < 0 || heights[i]! * aspect(i) > heights[ref]! * aspect(ref)) ref = i;
                floors[ref] = Math.max(floors[ref] ?? 0, floor);
              }
              let raise = 1;
              let at = -1;
              for (let i = 0; i < outputs.length; i += 1) {
                const need = floors[i];
                if (need !== undefined && need / (heights[i]! * aspect(i)) > raise) [raise, at] = [need / (heights[i]! * aspect(i)), i];
              }
              if (at >= 0) {
                const before = heights[at]!;
                base *= raise;
                heights = heightsFor(base);
                for (let i = 0; i < outputs.length; i += 1) if (floors[i] !== undefined) heights[i] = Math.max(heights[i]!, Math.ceil(floors[i]! / aspect(i)));
                const why = floor !== undefined && floors[at] === floor ? `drawn ${target.drawn} CSS px` : 'the drawn size of a layer on it';
                emit({ type: 'warn', step: 'final', target: target.target, message: `${why} needs ${floors[at]} px on the longest side of ${outputs[at]}: export raised from ${before} to ${heights[at]} px tall, and the other parts by the same factor.` });
              }
              for (let i = 0; i < outputs.length; i += 1) {
                await applyStroke(target, aligned[i]!, heights[i]!);
                const size = await fitTo(aligned[i]!, finals[i]!, { height: heights[i]! }, dims[i]!.w);
                meta.assets[outputs[i]!] = { ...meta.assets[outputs[i]!]!, ...size, anchor };
              }
            } else {
              const grid = px;
              px = await raiseToDrawn(target, px, aligned, floors);
              const grow = (px.width ?? px.height ?? 1) / (grid.width ?? grid.height ?? 1);
              for (let i = 0; i < outputs.length; i += 1) {
                // The width before the outline pass: its supersampled copy has more px but no more detail.
                const real = (await sharp(aligned[i]!).metadata()).width;
                if (target.stroke) {
                  const m = await sharp(aligned[i]!).metadata();
                  const h = m.height ?? 1;
                  const outHeight = px.height ?? Math.round(h * (px.width ?? 1) / (m.width ?? 1));
                  await applyStroke(target, aligned[i]!, outHeight);
                }
                // The art itself is as wide as its footprint, without the 2 px that the trim leaves on each side.
                const fit = footprintUnits(config, target) !== undefined && px.width && real ? { width: (px.width * real) / Math.max(1, real - 4) } : px;
                const size = await fitTo(aligned[i]!, finals[i]!, fit, real);
                meta.assets[outputs[i]!] = { ...meta.assets[outputs[i]!]!, ...size, anchor };
              }
              // The frames of a strip are aligned, so they have one pivot.
              const shared = target.compose === 'strip' && target.origin ? unionBox(await Promise.all(finals.map(async (f) => alphaBounds(await readRaster(f), 127)))) : undefined;
              for (let i = 0; i < outputs.length; i += 1) await placeOnGrid(target, outputs[i]!, aligned[i]!, meta, grow, shared);
            }
            fs.rmSync(tmpDir, { recursive: true, force: true });
          }
          if (target.tint) {
            for (let i = 0; i < outputs.length; i += 1) {
              if (!fs.existsSync(finals[i]!)) continue;
              await neutralize(finals[i]!);
              meta.assets[outputs[i]!] = { ...meta.assets[outputs[i]!]!, tint: target.tint };
            }
          }
          // Enlarged art has the size of its export but not the detail: it looks soft on a 3x phone.
          for (const name of outputs) {
            const detail = meta.assets[name]?.detail;
            if (detail !== undefined && detail < 0.95) emit({ type: 'warn', step: 'final', target: target.target, message: `${name}: the source fills ${Math.round(detail * 100)}% of the export size, so it is enlarged and soft. Generate it at a larger size, or lower the target's height.` });
          }
          const padded = await enforceAspect(target, meta, outputs);
          // After padding: bone joints are in px of the padded finals.
          if (target.compose === 'parts' && target.rig) await assembleRig(target, meta, outputs);
          await checkStripBody(target, meta, outputs);
          await storeLights(target, meta, outputs);
          resetChanged(target, meta, outputs, beforeSha, metaBefore.finalScale);
          meta.finalScale = scaleFor(target);
          writeMeta(config, meta);
          if (failedLayers.length > 0) {
            emit({ type: 'error', step: 'final', target: target.target, message: `${failedLayers.join(' ')} ${outputs.length - failedLayers.length} of ${outputs.length} layers are written.` });
            return;
          }
          // A floor needs real detail: a frame the source cannot fill fails here, not at pack.
          const short = await shortOfFloor(target, outputs, floors, meta);
          if (short.length > 0) {
            for (const line of short) emit({ type: 'error', step: 'final', target: target.target, message: line });
            return;
          }
          const declared = declaredAspect(config, target);
          const summary = target.compose === 'layer' ? `${outputs.length} layer${outputs.length === 1 ? '' : 's'} at base scale` : `${outputs.length} at ${px.height ? `${px.height}px tall` : `${px.width}px wide`}`;
          emit({ type: 'done', step: 'final', target: target.target, message: padded > 0 ? `${summary}, ${padded} padded to ${declared?.label}` : summary });
          await gateTarget(target);
        } catch (error) {
          emit({ type: 'error', step: 'final', target: target.target, message: error instanceof Error ? error.message : String(error) });
        }
      };
      // Splits cut from a final that changed must redo their masks, lights and plate.
      const beforeSha = new Map(assetNames(target).map((n) => [n, fileSha(stagePath(config, target.target, 'final', n))] as const));
      protectApproved(config, target);
      await finalizeOne();
      await previewMotion(target);
      for (const [n, old] of beforeSha) {
        const now = fileSha(stagePath(config, target.target, 'final', n));
        if (now && now !== old) for (const line of markSplitsStale(config, manifest, `${target.target}/${n}`, now, old)) emit({ type: 'warn', step: 'final', target: target.target, message: line });
      }
    }
  };

  return { finalize, motion };
}
