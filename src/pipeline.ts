import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import type { ResolvedConfig } from './config.js';
import { assetNames, drawnFloor, type Manifest, type Target } from './manifest.js';
import { blockingGate, rawPath, readMeta, removeOutputs, resetReview, stagePath, targetDir, targetStatus, writeMeta, type AssetMeta, type Complexity, type EffectsReview, type PartMeta, type PartRig, type TargetStatus } from './meta.js';
import { coerceCount, detectComponents, dropEdgeRegions, type Component } from './ops/autocrop.js';
import { cutout, type UnmixOptions } from './ops/cutout.js';
import { alphaBounds, anchorFraction, fitTo, trimAndAlign } from './ops/crop.js';
import { extractLayer, register, tintRaster } from './ops/register.js';
import { neutralize } from './ops/tint.js';
import { setStroke, supersample, supersampleFactor } from './ops/stroke.js';
import { packAtlas, packedFrameNames, resampleInputs, shippedFrames, shipScaleOf, type PackInput } from './ops/pack.js';
import { aspectPad, declaredAspect, matchesAspect, padToAspect, pngSize } from './ops/aspect.js';
import { colorDistance, estimateBackground, parseHex, readRaster, toSharp, writePng, type Raster } from './ops/raster.js';
import { contactSheet, framePlayer, type SheetEntry } from './ops/sheet.js';
import { composeEditPrompt, composeLayerPrompt, composePrompt, composeFacePrompt, composePuppetPrompt, composeSplitPrompt, defaultSize, framePoseInstruction } from './prompt/compose.js';
import { assignSoftEdges, band, jointCap, moveIslands, moveThinStrips, blendFill, clear, cutToFinal, dilate, emptyRaster, masked, newPixels, opaqueOutside, rebuildError, resampleEdit, selectPiece } from './ops/split.js';
import { bodyCore, bodyDrift } from './ops/body.js';
import { limbTraits, matchLimbs } from './ops/limbs.js';
import { bendRaster } from './ops/bend.js';
import type { BendLine } from './motion/pose.js';
import { motionGifPath, writeMotionGif } from './motion/gif.js';
import { isMultipart } from './motion/scene.js';
import { headOf, presetClip, turnClips } from './ops/motion.js';
import { coveredBy, contactWith, cutLimb, estimateJoint, faceOn, flipRaster, limbPixels, lockBody, markBody, pickMarker, posePuppet, registerBody, removedArt, shareOverBody, type LimbRegion, type RemovedArt, type PuppetPart } from './ops/puppet.js';
import { measureComplexity } from './ops/complexity.js';
import { planPieces, type KeptPiece, type Label } from './ops/plan.js';
import { DEFAULT_LIGHT_RULES, detectLights, findLitCopies, type LightPoint, type LightRules } from './ops/lights.js';
import { templatesFor } from './prompt/compose.js';
import { createProvider, RateLimitError, type ImageProvider, type LimitScope } from './providers/index.js';
import { createReferenceResolver, referenceRecords, type ReferenceInput, type ReferenceRequest } from './references.js';
import { approvedOf, approvedPath, clearStale, fileSha, markSplitsStale, protectApproved, settleRejected, snapshotApproved } from './approved.js';
import { backupTarget, restoreTarget } from './backup.js';
import { runGates } from './gates.js';
import { layerFloors, sizeReport } from './size.js';
import { createLimiter } from './limiter.js';

export type StepName = 'gen' | 'animate' | 'edit' | 'cut' | 'final' | 'sheet' | 'pack' | 'redo' | 'restore' | 'review' | 'import' | 'plan' | 'motion';

export type PipelineEvent =
  | { type: 'start'; step: StepName; target: string; message?: string }
  | { type: 'done'; step: StepName; target: string; message?: string }
  | { type: 'skip'; step: StepName; target: string; message?: string }
  | { type: 'warn'; step: StepName; target: string; message: string }
  | { type: 'error'; step: StepName; target: string; message: string }
  | { type: 'wait'; step: StepName; target: string; ms: number; message: string }
  | { type: 'log'; message: string };

export type Emit = (event: PipelineEvent) => void;

export type Pipeline = ReturnType<typeof createPipeline>;

/** One asset `ukiyo plan` looked at. */
export type PlanRow = { target: string; asset: string; score: number; threshold: number; action: string; trigger?: string; pieces?: string[]; dropped?: string[]; plan?: { pieces: unknown[]; existing: unknown[] }; effects?: string };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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

export type PipelineOptions = {
  /** Per-request reference overrides (`--ref`, `--no-refs`, `--refs-only`, `--max-refs`, `--pending-refs`). */
  refs?: ReferenceRequest;
  /** Skip the post-final gates (`final --no-gates`). */
  noGates?: boolean;
  /** `gen --allow-small`: generate a target whose frames cannot reach its `drawn` size (`ukiyo size`). */
  allowSmall?: boolean;
};

export function createPipeline(config: ResolvedConfig, manifest: Manifest, emit: Emit, providerOverride?: ImageProvider, options: PipelineOptions = {}) {
  const provider = providerOverride ?? createProvider(config);
  const references = createReferenceResolver(config, manifest);
  // One rate limit across every ukiyo process on the machine (see src/limiter.ts).
  const limiter = createLimiter({ concurrency: config.provider.concurrency, gapMs: config.provider.gapMs });
  const byName = new Map(manifest.map((t) => [t.target, t]));

  const pick = (names: string[] | undefined): Target[] => {
    if (!names || names.length === 0) return manifest;
    return names.map((name) => {
      const target = byName.get(name);
      if (!target) throw new Error(`Unknown target "${name}"`);
      return target;
    });
  };

  const groupOf = (target: Target): string => ((target as unknown as Record<string, unknown>)[config.atlas.groupBy] as string | undefined) ?? 'atlas';
  /** Atlas px per CSS px for the target's group. */
  const scaleFor = (target: Target): number => config.atlas.groupScale[groupOf(target)] ?? config.atlas.scale;
  /** `stroke` is set in atlas px at the base scale; keep it the same width on screen. */
  const strokeFor = (target: Target): number => (target.stroke ?? 0) * (scaleFor(target) / config.atlas.scale);
  const pxFor = (target: Target): { height?: number; width?: number } => {
    const kind = config.kinds[target.kind];
    if (!kind) throw new Error(`Target "${target.target}" uses unknown kind "${target.kind}". Add it to ukiyo.json kinds.`);
    const px = config.atlas.unit * scaleFor(target);
    const height = target.height ?? kind.height;
    const width = target.width ?? kind.width;
    if (target.compose === 'backdrop') return { width: (width ?? 8) * px };
    // A target that sets its own `width` and no `height` fits each asset to that width: long thin art of different thickness.
    if (target.width !== undefined && target.height === undefined) return { width: target.width * px };
    return { height: (height ?? 1) * px };
  };

  const anchorFor = (target: Target) => anchorFraction(config.kinds[target.kind]?.anchor ?? 'bottom-center');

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
      const frame = target.compose === 'single' || target.compose === 'backdrop' ? target.target : `${target.target}/${outputs[i]}`;
      const head = `${frame} has ${have} px of real detail, needs ${floor} px`;
      if (target.compose === 'layer') {
        const base = (target.layers.find((l) => l.id === outputs[i])?.base ?? target.base).split('/')[0]!;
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
   * The reference images for one call (see `references.ts`): the prompt with
   * its REFERENCE IMAGES block, the files for the provider, and the records
   * for meta.json.
   */
  const withReferences = async (target: Target, prompt: string, extra: { input?: ReferenceInput; editing?: string; exclude?: string[]; character?: string } = {}) => {
    const plan = references.resolve(target, { request: options.refs, ...extra });
    for (const d of plan.dropped) emit({ type: 'log', message: `${target.target}: reference ${d.ref} not used (${d.reason})` });
    if (plan.refs.length) emit({ type: 'log', message: `${target.target}: references ${plan.refs.map((r) => r.id ?? r.path).join(', ')}` });
    const block = references.promptBlock(target, plan);
    return { prompt: block ? `${prompt}\n\n${block}` : prompt, refs: await references.providerFiles(plan, backgroundFor(target)), records: referenceRecords(plan) };
  };

  /*
   * Limits that are still in force, by scope. Later calls fail at once with the
   * same error instead of starting a provider run that cannot succeed. An
   * `image` limit blocks image calls only; `describe` still runs.
   */
  const limits = new Map<LimitScope, RateLimitError>();

  /** The longest reported reset `withRetry` waits for. A longer limit stops the run. */
  const maxLimitWaitMs = 3 * 60 * 1000;

  /** Quota warning levels already shown in this run. */
  const quotaWarned = new Set<number>();

  /** Warns once at 80% and once at 95% of the estimated image quota. */
  const warnQuota = (step: StepName, target: string) => {
    const quota = provider.imageQuota?.();
    if (!quota) return;
    const level = [0.95, 0.8].find((l) => quota.used >= quota.cap * l);
    if (level === undefined || quotaWarned.has(level)) return;
    quotaWarned.add(level);
    if (level === 0.95) quotaWarned.add(0.8);
    emit({
      type: 'warn',
      step,
      target,
      message: `${provider.name} image quota is almost used: about ${quota.used} of ${quota.cap} images in this window. The cap is an estimate from the last limit hit.`,
    });
  };

  const pauseName = (scope: LimitScope) => `${provider.name}-${scope}`;

  const withRetry = async <T>(step: StepName, target: string, fn: () => Promise<T>, uses: 'image' | 'text' = 'image'): Promise<T> => {
    let attempt = 0;
    const scopes: LimitScope[] = uses === 'image' ? ['account', 'image'] : ['account'];
    for (;;) {
      for (const scope of scopes) {
        const limit = limits.get(scope);
        if (limit && (limit.resetsAt ?? 0) > Date.now()) throw limit;
        limits.delete(scope);
      }
      try {
        // One rate limit across every ukiyo process on the machine (src/limiter.ts).
        const result = await limiter.run(fn, (message) => emit({ type: 'log', message: `${target}: ${message}` }), scopes.map(pauseName));
        if (uses === 'image') warnQuota(step, target);
        return result;
      } catch (error) {
        if (!(error instanceof RateLimitError)) throw error;
        // A quota limit with a reset time pauses the same kind of call in every ukiyo process until then.
        if (error.resetsAt !== undefined) limiter.pauseUntil(error.resetsAt, pauseName(error.scope));
        const ms = error.retryAfterMs !== undefined ? error.retryAfterMs + 5000 : Math.max(30000, config.provider.gapMs * 10) * (attempt + 1);
        if (attempt < 3 && ms <= maxLimitWaitMs) {
          attempt += 1;
          emit({ type: 'wait', step, target, ms, message: `${error.message} Waiting ${Math.round(ms / 1000)}s (attempt ${attempt}/3).` });
          await sleep(ms);
          continue;
        }
        if (error.resetsAt !== undefined) limits.set(error.scope, error);
        throw error;
      }
    }
  };

  /** The error text for a failed provider call. A rate limit also stops the rest of the step. */
  const failure = (error: unknown): string => {
    const message = error instanceof Error ? error.message : String(error);
    return error instanceof RateLimitError ? `${message} Stopped this step; run it again after the reset.` : message;
  };

  const copyIn = async (from: string, to: string) => {
    fs.mkdirSync(path.dirname(to), { recursive: true });
    await sharp(from).png().toFile(to);
  };

  type LayerTarget = Extract<Target, { compose: 'layer' }>;

  const splitRef = (ref: string): [string, string] => ref.split('/') as [string, string];

  /** The background a target is generated on and cut from. */
  const backgroundFor = (target: Target): string =>
    target.background ?? (config.cutout.mode === 'chroma' ? config.cutout.chroma : config.styleGuide.canvas.backgroundColor);

  const layerBase = (target: LayerTarget, id: string): string => target.layers.find((l) => l.id === id)?.base ?? target.base;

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
      if (fs.existsSync(out) && !force) {
        emit({ type: 'skip', step: 'gen', target: target.target, message: `frames/${layer.id}.png exists` });
        continue;
      }
      emit({ type: 'start', step: 'gen', target: target.target, message: `layer ${layer.id}` });
      try {
        const baseId = layer.base ?? target.base;
        const ref = await layerRef(target, baseId);
        const call = await withReferences(target, composeLayerPrompt(config, target, layer), { input: { file: ref, id: baseId }, exclude: [baseId] });
        const result = await withRetry('gen', target.target, () => provider.edit(call.prompt, ref, { size: defaultSize(target), refs: call.refs, log: (line) => emit({ type: 'log', message: line }) }));
        if (!result.file) throw new Error('provider returned no file');
        await copyIn(result.file, out);
        const m = readMeta(config, target);
        const approved = m.assets[layer.id]?.approved;
        m.assets[layer.id] = { name: layer.id, status: 'pending', references: call.records, ...(approved ? { approved } : {}) };
        m.references = call.records;
        m.generatedAt = new Date().toISOString();
        m.provider = provider.name;
        writeMeta(config, m);
        emit({ type: 'done', step: 'gen', target: target.target, message: `frames/${layer.id}.png` });
      } catch (error) {
        emit({ type: 'error', step: 'gen', target: target.target, message: failure(error) });
        if (error instanceof RateLimitError) return true;
      }
      if (config.provider.gapMs > 0) await sleep(config.provider.gapMs);
    }
    return false;
  };

  // ---- split -----------------------------------------------------------------------

  type SplitTarget = Extract<Target, { compose: 'split' }>;

  // ---- lights ----------------------------------------------------------------------

  /** `rig.lights` over the defaults. */
  const lightRules = (): LightRules => {
    const own = config.rig?.lights;
    const d = DEFAULT_LIGHT_RULES;
    return {
      lit: { ...d.lit, ...(own?.lit ?? {}), core: own?.lit?.core ?? d.lit.core, hue: own?.lit?.hue ?? d.lit.hue },
      body: own?.body ?? d.body,
      open: own?.open ?? d.open,
      minArea: own?.minArea ?? d.minArea,
      minThick: own?.minThick ?? d.minThick,
      minShare: own?.minShare ?? d.minShare,
    };
  };
  /** How a split piece gives off light: its material's `emits`. */
  const emitsOf = (material: string | undefined) => (material ? config.rig?.materials[material]?.emits : undefined);
  /** Splits cut from `<target>/<asset>` that have a piece that emits light. */
  const emittingSplits = (ref: string): SplitTarget[] =>
    manifest.filter((t): t is SplitTarget => t.compose === 'split' && t.base === ref && t.pieces.some((piece) => Boolean(emitsOf(piece.material))));
  /** Whether an asset is a light source by name (`rig.lights.match`), in the atlas groups the rig rules cover. */
  const isLightSource = (target: Target, asset: string): boolean => {
    const match = config.rig?.lights?.match;
    if (!match || (config.rig?.groups && !config.rig.groups.includes(groupOf(target)))) return false;
    const subject = target.compose === 'sheet' ? (target.assets[assetNames(target).indexOf(asset)] ?? '') : 'subject' in target ? String(target.subject ?? '') : '';
    return new RegExp(match, 'i').test(`${target.target}/${asset} ${subject}`);
  };
  /**
   * The wind and light pass: what moves in the wind and what gives light,
   * for one sprite. The wind comes from its split's pieces (their materials
   * in `rig.wind.materials`), else from a trigger of a wind material. The
   * light comes from the light rules (`rig.lights.match`) or an emitting
   * piece, with the points `final` found. `lit` counts regions that look lit
   * whatever the name, so the reviewer sees a lamp the rules missed. A
   * review set by hand, or approved, is kept while the art is the same.
   */
  const proposeEffects = (target: Target, asset: string, file: string, base: Raster, own: AssetMeta | undefined, words: string, relabel = false): EffectsReview => {
    const hash = createHash('sha1').update(fs.readFileSync(file)).digest('hex').slice(0, 12);
    const kept = own?.effects;
    if (kept && kept.hash === hash && !relabel && (kept.source === 'hand' || kept.status !== 'pending')) return kept;
    const ref = `${target.target}/${asset}`;
    const windMaterials = new Set(config.rig?.wind?.materials ?? []);
    const splits = manifest.filter((t): t is SplitTarget => t.compose === 'split' && t.base === ref);
    const fromPieces = [...new Set(splits.flatMap((split) => split.pieces.map((piece) => piece.material ?? '')).filter((m) => windMaterials.has(m)))];
    const trigger = (config.rig?.triggers ?? []).find((t) => t.material && windMaterials.has(t.material) && new RegExp(t.match, 'i').test(words));
    // A split decides by its pieces; only a sprite with no split falls back to the name triggers.
    const wind: EffectsReview['wind'] = fromPieces.length ? fromPieces.sort() : !splits.length && trigger?.material ? [trigger.material] : 'none';
    const pieceLights = splits.reduce((sum, split) => sum + Object.values(readMeta(config, split).assets).reduce((n, a) => n + (a.part?.role === 'piece' || a.part?.role === 'plate' ? (a.lights?.length ?? 0) : 0), 0), 0);
    const lights = pieceLights + (own?.lights?.length ?? 0);
    const source = isLightSource(target, asset) || splits.some((split) => split.pieces.some((piece) => Boolean(emitsOf(piece.material))));
    const lit = detectLights(base, 'lit', lightRules()).length;
    const why = [
      fromPieces.length ? `split pieces of ${fromPieces.join(', ')}` : splits.length ? 'its split has no wind piece' : trigger ? `name matches "${trigger.match}" (${trigger.material}): check` : 'no wind material',
      source ? `light source by the rules, ${lights} point${lights === 1 ? '' : 's'}` : lit ? `${lit} region${lit === 1 ? '' : 's'} look lit, not a light source by the rules: check` : 'no lit regions',
    ].join('; ');
    return { wind, light: source ? 'art' : 'none', lights, lit, why, hash, source: 'plan', status: 'pending', ...(kept?.note ? { note: kept.note } : {}) };
  };
  /**
   * The lights of an asset that is not a split output, in px of its final
   * PNG: a locked hand list, or nothing when a split owns them (its pieces
   * carry them), or the `lit` regions of the whole picture for a light
   * source. `undefined` when it gives no light.
   */
  const ownLights = async (target: Target, asset: string): Promise<LightPoint[] | undefined> => {
    const hand = target.lights?.[asset];
    // Hand points are px of the final at `lightScale`: bring them to the current export scale.
    const k = scaleFor(target) / (target.lightScale ?? 2);
    if (hand?.locked) return hand.points.map((p) => ({ color: '#ffffff', intensity: 1, ...p, x: p.x * k, y: p.y * k, radius: p.radius * k }));
    if (!isLightSource(target, asset) || emittingSplits(`${target.target}/${asset}`).length > 0) return undefined;
    const file = stagePath(config, target.target, 'final', asset);
    if (!fs.existsSync(file)) return undefined;
    return detectLights(await readRaster(file), 'lit', lightRules());
  };
  /**
   * The lights of an atlas frame, in px of its final PNG. A split output
   * carries its own. A base carries its splits' lights that were cut from its
   * pixels (not those of an `add`), each tagged with its piece.
   */
  const frameLights = (target: Target, asset: string, meta: ReturnType<typeof readMeta>): LightPoint[] | undefined => {
    const own = meta.assets[asset];
    if (target.compose === 'split') return own?.lights;
    if (target.lights?.[asset]?.locked) return own?.lights;
    if (own?.lightReview?.status === 'rejected') return undefined;
    const splits = emittingSplits(`${target.target}/${asset}`);
    if (splits.length > 0) {
      const points = splits.flatMap((split) => (readMeta(config, split).lights ?? []).filter((l) => (l.from ?? 'base') === 'base'));
      return points.length ? points : undefined;
    }
    return own?.lights;
  };

  /** The atlas frame name of an asset: single and backdrop targets are named by target only. */
  const frameNameOf = (ref: string): string => {
    const [name, asset] = splitRef(ref);
    const owner = byName.get(name);
    return owner && (owner.compose === 'single' || owner.compose === 'backdrop') ? name : `${name}/${asset}`;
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
      if (fs.existsSync(out) && !force) {
        emit({ type: 'skip', step: 'gen', target: target.target, message: `frames/${job.id}.png exists` });
        continue;
      }
      emit({ type: 'start', step: 'gen', target: target.target, message: `${job.kind} ${job.id}` });
      try {
        const ref = await splitRefImage(target, job.kind === 'add');
        const call = await withReferences(target, composeSplitPrompt(config, target, job.kind, job.label), { input: { file: ref, id: target.base }, exclude: [target.base] });
        const result = await withRetry('gen', target.target, () => provider.edit(call.prompt, ref, { size: defaultSize(target), refs: call.refs, log: (line) => emit({ type: 'log', message: line }) }));
        if (!result.file) throw new Error('provider returned no file');
        await copyIn(result.file, out);
        const m = readMeta(config, target);
        if (m.assets[job.id]) m.assets[job.id] = { ...m.assets[job.id]!, references: call.records };
        // A plate drawn from the changed base is redone.
        if (job.kind === 'plate' && m.stale && fileSha(stagePath(config, splitRef(target.base)[0], 'final', splitRef(target.base)[1])) === m.stale.sha256) clearStale(m, ['plate']);
        m.references = call.records;
        m.generatedAt = new Date().toISOString();
        m.provider = provider.name;
        writeMeta(config, m);
        emit({ type: 'done', step: 'gen', target: target.target, message: `frames/${job.id}.png` });
      } catch (error) {
        emit({ type: 'error', step: 'gen', target: target.target, message: failure(error) });
        if (error instanceof RateLimitError) return true;
      }
      if (config.provider.gapMs > 0) await sleep(config.provider.gapMs);
    }
    return false;
  };

  /**
   * Cut the base into its outputs (see `ops/split.ts`). Every output is
   * cropped to its art, padded to the declared aspect ratio about its
   * centre, and records where it sits on the base (`part`).
   */
  /**
   * Places each part of a rigged parts target: the root at (0, 0), every other
   * part so its joint lands on `at` in its parent's px. Writes `part` like a split.
   */
  const assembleRig = async (target: Extract<Target, { compose: 'parts' }>, meta: ReturnType<typeof readMeta>, outputs: string[]): Promise<void> => {
    const rig = target.rig!;
    const placed = new Map<string, { x: number; y: number }>([[rig.root, { x: 0, y: 0 }]]);
    const place = (name: string, seen: string[] = []): { x: number; y: number } | null => {
      const done = placed.get(name);
      if (done) return done;
      const bone = rig.bones[name];
      if (!bone || seen.includes(name)) return null;
      const parent = place(bone.parent ?? rig.root, [...seen, name]);
      if (!parent) return null;
      const joint = jointOf(name);
      const at = { x: parent.x + bone.at[0] - joint[0], y: parent.y + bone.at[1] - joint[1] };
      placed.set(name, at);
      return at;
    };
    /** A bone's joint in its written final: a mirrored part has its joint mirrored too. */
    const jointOf = (name: string): [number, number] => {
      const bone = rig.bones[name]!;
      const width = meta.assets[name]?.width ?? 0;
      return bone.mirror ? [width - bone.joint[0], bone.joint[1]] : bone.joint;
    };
    const root = meta.assets[rig.root];
    if (!root?.width || !root.height) {
      meta.warnings.push(`rig root "${rig.root}" has no final; the parts were not assembled.`);
      return;
    }
    for (const name of outputs) {
      const asset = meta.assets[name];
      if (!asset?.width || !asset.height) continue;
      if (name === rig.root) {
        const content = root.content ?? { x: 0, y: 0, width: root.width, height: root.height };
        const pivot = rig.pivot ?? [content.x + content.width / 2, content.y + content.height];
        asset.part = { base: frameNameOf(`${target.target}/${rig.root}`), baseWidth: root.width, baseHeight: root.height, x: 0, y: 0, joint: { x: pivot[0], y: pivot[1] }, z: 0, role: 'plate', ...(rig.animations ? { animations: rig.animations } : {}) };
        continue;
      }
      const bone = rig.bones[name];
      const at = place(name);
      if (!bone || !at) {
        meta.warnings.push(`part "${name}" has no bone in rig.bones, or its parent chain does not reach "${rig.root}"; it is not placed.`);
        continue;
      }
      if (bone.material && !config.rig?.materials[bone.material]) meta.warnings.push(`part ${name}: material "${bone.material}" is not in rig.materials`);
      if (bone.mirror) {
        await mirrorPng(stagePath(config, target.target, 'final', name));
        if (asset.content) asset.content = { ...asset.content, x: asset.width - asset.content.x - asset.content.width };
      }
      const joint = jointOf(name);
      const motion = partRig(bone.material, bone.motion);
      // Every bone hangs from the root unless it is planted, so it moves with the body.
      const parent = bone.planted ? {} : { parent: bone.parent ?? rig.root };
      asset.part = { base: frameNameOf(`${target.target}/${rig.root}`), baseWidth: root.width, baseHeight: root.height, x: at.x, y: at.y, joint: { x: joint[0], y: joint[1] }, z: bone.z, role: 'piece', ...parent, ...(motion ? { rig: motion } : {}) };
    }
  };

  /** Mirrors a PNG left to right in place. */
  const mirrorPng = async (file: string): Promise<void> => {
    const flipped = await sharp(file).flop().png().toBuffer();
    fs.writeFileSync(file, flipped);
  };

  /** A part's motion: its material's bands, with the part's own overrides. */
  const partRig = (name: string | undefined, motion?: { rest?: PartRig['rest']; use?: PartRig['use']; gust?: PartRig['gust'] }): PartRig | undefined => {
    const material = name ? config.rig?.materials[name] : undefined;
    if (!material) return undefined;
    return {
      material: name!,
      ...((motion?.rest ?? material.rest) ? { rest: motion?.rest ?? material.rest } : {}),
      ...((motion?.use ?? material.use) ? { use: motion?.use ?? material.use } : {}),
      ...((motion?.gust ?? material.gust) ? { gust: motion?.gust ?? material.gust } : {}),
      lag: material.lag,
      stagger: config.rig?.stagger ?? 0,
      ...(material.phases ? { phases: material.phases } : {}),
    };
  };

  const finalizeSplit = async (authored: SplitTarget, meta: ReturnType<typeof readMeta>): Promise<void> => {
    const [baseName, baseAsset] = splitRef(authored.base);
    // Piece coordinates are base-final px at `pieceScale`: bring them to the base's current scale.
    const baseTargetDef = manifest.find((t) => t.target === baseName);
    const baseScale = (baseTargetDef ? readMeta(config, baseTargetDef).finalScale : undefined) ?? (baseTargetDef ? scaleFor(baseTargetDef) : config.atlas.scale);
    const k = baseScale / (authored.pieceScale ?? 2);
    const at = (v: number) => v * k;
    const target: SplitTarget =
      k === 1
        ? authored
        : {
            ...authored,
            pieces: authored.pieces.map((piece) => ({
              ...piece,
              ...(piece.box ? { box: piece.box.map(at) as [number, number, number, number] } : {}),
              ...(piece.poly ? { poly: piece.poly.map(([x, y]) => [at(x), at(y)] as [number, number]) } : {}),
              ...(piece.seeds ? { seeds: piece.seeds.map(([x, y]) => [at(x), at(y)] as [number, number]) } : {}),
              joint: [at(piece.joint[0]), at(piece.joint[1])] as [number, number],
              ...(piece.cap !== undefined ? { cap: at(piece.cap) } : {}),
            })),
            // Hand light points are base px at `lightScale` (else `pieceScale`).
            ...(authored.lights
              ? {
                  lights: Object.fromEntries(
                    Object.entries(authored.lights).map(([id, hand]) => {
                      const kl = baseScale / (authored.lightScale ?? authored.pieceScale ?? 2);
                      return [id, { ...hand, points: hand.points.map((p) => ({ ...p, x: p.x * kl, y: p.y * kl, radius: p.radius * kl })) }];
                    }),
                  ),
                }
              : {}),
          };
    const baseFinalFile = stagePath(config, baseName, 'final', baseAsset);
    const baseCutFile = stagePath(config, baseName, 'cut', baseAsset);
    if (!fs.existsSync(baseFinalFile) || !fs.existsSync(baseCutFile)) throw new Error(`base ${target.base} has no final yet; run \`ukiyo final ${baseName}\` first`);
    const base = await readRaster(baseFinalFile);
    const { width, height } = base;
    const map = cutToFinal(await readRaster(baseCutFile), base);
    const baseCut = await readRaster(baseCutFile);
    const warnings: string[] = [];
    /** Generated edits with no cut file: their pieces cannot be rebuilt. */
    const missingCuts: string[] = [];

    /** A generated edit (cut) resampled onto the base's final canvas. */
    const registered = async (id: string, tinted: boolean): Promise<Raster | null> => {
      const file = stagePath(config, target.target, 'cut', id);
      if (!fs.existsSync(file)) {
        missingCuts.push(id);
        warnings.push(`${id}: no cut edit; run \`ukiyo gen ${target.target}\` and \`ukiyo cut ${target.target}\``);
        return null;
      }
      const edit = await readRaster(file);
      const transform = register(tinted ? tintRaster(baseCut, target.baseTint) : baseCut, edit);
      meta.assets[id] = { ...(meta.assets[id] ?? { name: id, status: 'pending' }), registration: { iou: Number(transform.iou.toFixed(3)), scale: Number(transform.scale.toFixed(4)), coverage: 0 } };
      if (transform.iou < 0.8) warnings.push(`${id}: weak registration (overlap ${transform.iou.toFixed(2)}); the edit may have moved or reshaped the base.`);
      const out = resampleEdit(edit, transform, map, width, height);
      // Kept for the author: the edit on the base canvas, to pick piece boxes and check the fit.
      const preview = path.join(targetDir(config, target.target), 'registered', `${id}.png`);
      fs.mkdirSync(path.dirname(preview), { recursive: true });
      await writePng(out, preview);
      return out;
    };

    // Sources: the base, and each add's new pixels.
    const sources = new Map<string, Raster>([['base', base]]);
    const tintedBase = tintRaster(base, target.baseTint);
    for (const entry of target.add) {
      const edit = await registered(entry.id, true);
      if (!edit) continue;
      const bb = alphaBounds(base)!;
      sources.set(entry.id, newPixels(tintedBase, edit, target.diffThreshold, Math.max(12, Math.round(bb.width * bb.height * 0.0008))));
    }

    // Masks, in list order: a pixel belongs to the first piece that selects it.
    const taken = new Map<string, Uint8Array>();
    const masks = new Map<string, Uint8Array>();
    for (const piece of target.pieces) {
      const from = piece.from ?? 'base';
      const source = sources.get(from);
      if (!source) continue;
      const used = taken.get(from) ?? new Uint8Array(width * height);
      const mask = selectPiece(source, piece, used);
      let count = 0;
      for (let p = 0; p < mask.length; p += 1) {
        if (mask[p]) {
          used[p] = 1;
          count += 1;
        }
      }
      taken.set(from, used);
      masks.set(piece.id, mask);
      if (count === 0) warnings.push(`piece ${piece.id}: the mask selects no pixels`);
    }
    // A piece that selects nothing would delete its final. Keep every existing final instead.
    const empty = target.pieces.filter((piece) => masks.has(piece.id) && !masks.get(piece.id)!.some(Boolean) && fs.existsSync(stagePath(config, target.target, 'final', piece.id)));
    if (empty.length > 0) throw new Error(`cannot rebuild: the mask of ${empty.map((piece) => piece.id).join(', ')} selects no pixels on the base. The existing finals are kept. Check the piece boxes and \`pieceScale\`.`);

    // Thin strips and soft edge pixels go to the art they border; halo with no solid art near it is dropped.
    const halos = new Map<string, Uint8Array>();
    for (const [from, source] of sources) {
      const ownPieces = target.pieces.filter((piece) => (piece.from ?? 'base') === from && masks.has(piece.id));
      const own = ownPieces.map((piece) => masks.get(piece.id)!);
      if (!own.length) continue;
      moveThinStrips(source, own);
      moveIslands(source, own, ownPieces.map((piece) => piece.seeds));
      halos.set(from, assignSoftEdges(source, own, 2));
    }

    // The plate and each add's rest: the source minus its moving pieces, with a seam band kept along each cut.
    const rests = new Map<string, Raster>();
    for (const [from, source] of sources) {
      const out = masked(source, new Uint8Array(width * height).fill(1));
      const halo = halos.get(from);
      if (halo) clear(out, halo);
      const removed = new Uint8Array(width * height);
      for (const piece of target.pieces) {
        if ((piece.from ?? 'base') !== from || piece.mode === 'cover') continue;
        const mask = masks.get(piece.id)!;
        for (let p = 0; p < mask.length; p += 1) if (mask[p]) removed[p] = 1;
      }
      const stays = opaqueOutside(source, removed);
      const seam = band(removed, stays, width, height, target.seam);
      // Only solid pixels stay in the band: a soft edge pixel drawn twice (plate and piece) would darken.
      for (let p = 0; p < removed.length; p += 1) if (seam[p] && (source.data[p * 4 + 3] ?? 0) >= 250) removed[p] = 0;
      // Joint caps of root pieces stay on the plate.
      for (const piece of target.pieces) {
        if ((piece.from ?? 'base') !== from || piece.mode === 'cover' || piece.parent || !piece.cap) continue;
        const cap = jointCap(masks.get(piece.id)!, piece.joint, piece.cap, width);
        for (let p = 0; p < cap.length; p += 1) if (cap[p] && (source.data[p * 4 + 3] ?? 0) >= 250) removed[p] = 0;
      }
      clear(out, removed);
      rests.set(from, out);
    }
    const plate = rests.get('base')!;
    if (target.plate) {
      const fill = await registered('plate', false);
      const region = new Uint8Array(width * height);
      for (const piece of target.pieces) {
        if ((piece.from ?? 'base') !== 'base' || piece.mode !== 'fill') continue;
        const mask = masks.get(piece.id)!;
        for (let p = 0; p < mask.length; p += 1) if (mask[p]) region[p] = 1;
      }
      if (fill) blendFill(plate, fill, dilate(region, width, height, 4), 3);
    }

    // Pieces, each with a seam band and the joint caps of its children, so a joint between two moving pieces stays closed too.
    const pieceRasters = new Map<string, Raster>();
    for (const piece of target.pieces) {
      const mask = masks.get(piece.id);
      const source = sources.get(piece.from ?? 'base');
      if (!mask || !source) continue;
      const withChildren = new Uint8Array(mask);
      for (const child of target.pieces.filter((c) => c.parent === piece.id)) {
        const childMask = masks.get(child.id);
        if (!childMask) continue;
        const seam = band(childMask, mask, width, height, target.seam);
        for (let p = 0; p < seam.length; p += 1) if (seam[p] && (source.data[p * 4 + 3] ?? 0) >= 250) withChildren[p] = 1;
        if (child.cap) {
          const cap = jointCap(childMask, child.joint, child.cap, width);
          for (let p = 0; p < cap.length; p += 1) if (cap[p] && (source.data[p * 4 + 3] ?? 0) >= 250) withChildren[p] = 1;
        }
      }
      pieceRasters.set(piece.id, masked(source, withChildren));
    }

    // The rebuild check: plate, adds and pieces over each other give the base back.
    const ignore = new Uint8Array(width * height);
    for (const piece of target.pieces) {
      if (piece.mode !== 'fill') continue;
      const mask = masks.get(piece.id);
      if (mask) for (let p = 0; p < mask.length; p += 1) if (mask[p]) ignore[p] = 1;
    }
    for (const entry of target.add) {
      const source = sources.get(entry.id);
      if (source) for (let p = 0; p < width * height; p += 1) if ((source.data[p * 4 + 3] ?? 0) > 0) ignore[p] = 1;
    }
    const baseHalo = halos.get('base');
    if (baseHalo) for (let p = 0; p < baseHalo.length; p += 1) if (baseHalo[p]) ignore[p] = 1;
    // Cover pieces lie on a plate that still has them; only the pieces cut out of it must fill their holes.
    const layered = [plate, ...target.pieces.filter((piece) => (piece.from ?? 'base') === 'base' && piece.mode !== 'cover').map((piece) => pieceRasters.get(piece.id)).filter((r): r is Raster => Boolean(r))];
    const error = rebuildError(layered, base, ignore);
    if (error.share > 0.002) warnings.push(`rebuild: ${(error.share * 100).toFixed(2)}% of the base differs by more than 24 (max ${Math.round(error.max)}); a piece may overlap another.`);

    // Lights: one per lit region of each piece that emits (its material's `emits`), in base px.
    // A locked hand list for a piece replaces what is found on it.
    const rules = lightRules();
    const lights: LightPoint[] = [];
    for (const piece of target.pieces) {
      const from = piece.from ?? 'base';
      const hand = target.lights?.[piece.id];
      if (hand?.locked) {
        lights.push(...hand.points.map((p) => ({ color: '#ffffff', intensity: 1, ...p, piece: piece.id, from })));
        continue;
      }
      const mode = emitsOf(piece.material);
      const raster = pieceRasters.get(piece.id);
      if (!mode || !raster) continue;
      const found = detectLights(raster, mode, rules, masks.get(piece.id));
      if (found.length === 0) warnings.push(`piece ${piece.id}: material "${piece.material}" emits light, but no lit region was found`);
      lights.push(...found.map((l) => ({ ...l, piece: piece.id, from })));
    }
    // Lit copies left on the plate: a plan may cut only some lanterns of a row, or some candles of a
    // rack. Each copy of an emitting piece that stays on the plate gives the piece's lights there, with
    // no piece: the plate carries them. A locked `plate` entry replaces what is found.
    const plateHand = target.lights?.plate;
    if (plateHand?.locked) lights.push(...plateHand.points.map((p) => ({ color: '#ffffff', intensity: 1, ...p, from: 'base' })));
    else {
      const templates = target.pieces
        .filter((piece) => (piece.from ?? 'base') === 'base' && masks.has(piece.id))
        .map((piece) => ({ id: piece.id, mask: masks.get(piece.id)!, lights: lights.filter((l) => l.piece === piece.id) }))
        .filter((template) => template.lights.length > 0);
      if (templates.length > 0) {
        const exclude = new Uint8Array(width * height);
        for (const piece of target.pieces) {
          const mask = masks.get(piece.id);
          if ((piece.from ?? 'base') === 'base' && mask) for (let p = 0; p < mask.length; p += 1) if (mask[p]) exclude[p] = 1;
        }
        const copies = findLitCopies(base, templates, dilate(exclude, width, height, 3));
        for (const copy of copies) {
          // The copy is not the piece: its lights belong to no piece.
          lights.push(...copy.lights.map(({ x, y, radius, color, intensity }) => ({ x, y, radius, color, intensity, from: 'base' })));
          warnings.push(`lights: a copy of lit piece ${copy.of} stays on the plate at (${copy.x}, ${copy.y}) and gives light there; cut it as a piece if it should move`);
        }
      }
    }
    // A light source with no emitting piece: the lit regions of the whole base stay with the plate.
    const [bn, ba] = splitRef(target.base);
    const baseTarget = byName.get(bn);
    if (lights.length === 0 && baseTarget && isLightSource(baseTarget, ba)) lights.push(...detectLights(base, 'lit', rules).map((l) => ({ ...l, from: 'base' })));
    if (lights.length) meta.lights = lights;
    else delete meta.lights;

    // A piece whose edit is gone cannot be rebuilt. Keep every existing final, so the split is never half new and half old.
    if (missingCuts.length > 0) throw new Error(`cannot rebuild: no cut edit for ${missingCuts.join(', ')}. The existing finals are kept. Run \`ukiyo gen ${target.target}\` and \`ukiyo cut ${target.target}\` first.`);

    // Write every output: cropped to its art, padded to the declared aspect about its centre.
    const declared = declaredAspect(config, target);
    const baseFrame = frameNameOf(target.base);
    const baseAnchor = anchorFraction(config.kinds[byName.get(baseName)!.kind]?.anchor ?? 'bottom-center');
    const write = async (name: string, raster: Raster, role: PartMeta['role'], joint: [number, number] | null, z: number, extra: Partial<PartMeta> = {}) => {
      const bounds = alphaBounds(raster, 0);
      const file = stagePath(config, target.target, 'final', name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      if (!bounds) {
        warnings.push(`${name}: empty; nothing written`);
        if (fs.existsSync(file)) fs.rmSync(file);
        return;
      }
      const padBy = 2;
      const left = Math.max(0, bounds.x - padBy);
      const top = Math.max(0, bounds.y - padBy);
      const w = Math.min(width, bounds.x + bounds.width + padBy) - left;
      const h = Math.min(height, bounds.y + bounds.height + padBy) - top;
      const pad = declared ? aspectPad(w, h, declared.ratio, 'center') : { width: w, height: h, dx: 0, dy: 0 };
      const crop = await toSharp(raster).extract({ left, top, width: w, height: h }).png().toBuffer();
      await sharp({ create: { width: pad.width, height: pad.height, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
        .composite([{ input: crop, left: pad.dx, top: pad.dy }])
        .png()
        .toFile(file);
      const x = left - pad.dx;
      const y = top - pad.dy;
      const jx = joint ? joint[0] : x + pad.width / 2;
      const jy = joint ? joint[1] : y + pad.height / 2;
      meta.assets[name] = {
        ...(meta.assets[name] ?? { name, status: 'pending' }),
        name,
        width: pad.width,
        height: pad.height,
        content: { x: pad.dx, y: pad.dy, width: w, height: h },
        // The atlas pivot is the base's anchor point, like a layer, so tools that stack frames by pivot line them up.
        anchor: { x: (baseAnchor.x * width - x) / pad.width, y: (baseAnchor.y * height - y) / pad.height },
        part: { base: baseFrame, baseWidth: width, baseHeight: height, x, y, joint: { x: jx - x, y: jy - y }, z, role, ...extra },
      };
    };
    const outputs = assetNames(target);
    if (outputs.includes('plate')) await write('plate', plate, 'plate', null, 0);
    for (const [i, entry] of target.add.entries()) {
      const rest = rests.get(entry.id);
      if (rest && entry.rest) await write(entry.id, rest, 'add', null, 0.5 + i * 0.01);
    }
    for (const [i, piece] of target.pieces.entries()) {
      const raster = pieceRasters.get(piece.id);
      if (piece.material && !config.rig?.materials[piece.material]) warnings.push(`piece ${piece.id}: material "${piece.material}" is not in rig.materials`);
      const rig = partRig(piece.material, piece.motion);
      if (raster) await write(piece.id, raster, 'piece', [piece.joint[0], piece.joint[1]], piece.z ?? i + 1, { mode: piece.mode, ...(piece.parent ? { parent: piece.parent } : {}), ...(rig ? { rig } : {}) });
    }
    // Each output carries its lights in its own px: a piece its own, the plate those of no piece.
    for (const name of assetNames(target)) {
      const asset = meta.assets[name];
      if (!asset?.part) continue;
      const own = lights.filter((l) => (l.piece ? l.piece === name : name === 'plate'));
      if (own.length) asset.lights = own.map((l) => ({ ...l, x: Math.round((l.x - asset.part!.x) * 100) / 100, y: Math.round((l.y - asset.part!.y) * 100) / 100 }));
      else delete asset.lights;
    }
    meta.warnings = [...meta.warnings.filter((w) => !w.startsWith('split ')), ...warnings.map((w) => `split ${w}`)];
    for (const warning of warnings) emit({ type: 'warn', step: 'final', target: target.target, message: warning });
  };

  // ---- puppet ----------------------------------------------------------------------

  type PuppetTarget = Extract<Target, { compose: 'puppet' }>;

  const PUPPET_CANVAS = 1024;
  const IDENTITY = { factor: 1, cutX: 0, cutY: 0, finalX: 0, finalY: 0 };

  /** A raster on the target's background, for the model. */
  const writeOnBackground = async (target: Target, raster: Raster, file: string): Promise<void> => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    await toSharp(raster).flatten({ background: backgroundFor(target) }).png().toFile(file);
  };

  /**
   * The approved character on the canvas every edit of a puppet uses. The body
   * and the limbs are drawn on this one canvas, so each limb edit shows the
   * body and the finished character in the same place and at the same size.
   */
  const puppetCanvas = async (target: PuppetTarget): Promise<Raster> => {
    const [name, asset] = splitRef(target.base);
    const cutFile = stagePath(config, name, 'cut', asset);
    if (!fs.existsSync(cutFile)) throw new Error(`base ${target.base} is not cut yet; run \`ukiyo cut ${name}\``);
    const raster = await readRaster(cutFile);
    const box = alphaBounds(raster);
    if (!box) throw new Error(`base ${target.base} is empty`);
    const crop = await toSharp(raster).extract({ left: box.x, top: box.y, width: box.width, height: box.height }).png().toBuffer();
    const size = PUPPET_CANVAS;
    const scaled = await sharp(crop).resize(Math.round(size * 0.8), Math.round(size * 0.72), { fit: 'inside' }).png().toBuffer();
    const m = await sharp(scaled).metadata();
    const canvas = await sharp({ create: { width: size, height: size, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
      .composite([{ input: scaled, left: Math.round((size - (m.width ?? size)) / 2), top: Math.round((size - (m.height ?? size)) / 2) }])
      .png()
      .toBuffer();
    return readRaster(canvas);
  };

  /** The body edit registered to the character on the puppet canvas, and the body there. */
  const puppetBody = async (target: PuppetTarget, character: Raster) => {
    const file = stagePath(config, target.target, 'cut', 'body');
    if (!fs.existsSync(file)) throw new Error(`no cut body; run \`ukiyo gen ${target.target}\` and \`ukiyo cut ${target.target}\` first`);
    const edit = await readRaster(file);
    const transform = registerBody(character, edit);
    const locked = lockBody(character, resampleEdit(edit, transform, IDENTITY, character.width, character.height));
    return { edit, transform, locked };
  };

  /** The marker colour of a puppet. Once limbs are drawn on one, `meta` keeps it. */
  const puppetMarker = (target: PuppetTarget, meta: ReturnType<typeof readMeta>, character: Raster): string => {
    const marker = target.marker ?? meta.marker;
    if (marker) return marker;
    const picked = pickMarker(character, backgroundFor(target));
    if (picked.distance < target.diffThreshold) {
      emit({ type: 'warn', step: 'gen', target: target.target, message: `the character has colours close to every marker colour (closest: ${Math.round(picked.distance)}, needs ${target.diffThreshold}). Limb pixels of that colour can be lost. Check registered/joints.png, or set "marker".` });
    }
    return picked.hex;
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
      emit({ type: 'start', step: 'gen', target: target.target, message: id === 'body' ? 'body' : `limb ${id}` });
      try {
        const call = await withReferences(target, prompt, { input: { file: input, id: target.base }, exclude: [target.base], character });
        const result = await withRetry('gen', target.target, () => provider.edit(call.prompt, input, { size: defaultSize(target), refs: call.refs, log: (line) => emit({ type: 'log', message: line }) }));
        if (!result.file) throw new Error('provider returned no file');
        await copyIn(result.file, frameOf(id));
        const m = readMeta(config, target);
        const approved = m.assets[id]?.approved;
        m.assets[id] = { name: id, status: 'pending', references: call.records, ...(approved ? { approved } : {}), ...(id === 'body' ? {} : { drawnOn: fileSha(bodyCut) ?? undefined }) };
        if (id === 'body') m.drawnFrom = baseSha;
        m.gate = undefined;
        m.references = call.records;
        m.generatedAt = new Date().toISOString();
        m.provider = provider.name;
        writeMeta(config, m);
        emit({ type: 'done', step: 'gen', target: target.target, message: `frames/${id}.png` });
      } catch (error) {
        emit({ type: 'error', step: 'gen', target: target.target, message: failure(error) });
        limited = error instanceof RateLimitError;
        return false;
      }
      if (config.provider.gapMs > 0) await sleep(config.provider.gapMs);
      return true;
    };

    const bodyFrame = frameOf('body');
    if (fs.existsSync(bodyFrame) && !force) emit({ type: 'skip', step: 'gen', target: target.target, message: 'frames/body.png exists' });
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
        if (fs.existsSync(frameOf(face.id)) && !force) emit({ type: 'skip', step: 'gen', target: target.target, message: `frames/${face.id}.png exists` });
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
      if (fs.existsSync(frameOf(limb.id)) && !force) {
        const drawnOn = readMeta(config, target).assets[limb.id]?.drawnOn;
        if (drawnOn && drawnOn !== bodySha) emit({ type: 'warn', step: 'gen', target: target.target, message: `${limb.id} was drawn on an older body. Run \`ukiyo redo ${target.target} ${limb.id}\` and gen again.` });
        else emit({ type: 'skip', step: 'gen', target: target.target, message: `frames/${limb.id}.png exists` });
        continue;
      }
      if (!(await draw(limb.id, composePuppetPrompt(config, target, limb, marker), markerFile, path.relative(config.root, characterFile)))) return limited;
    }
    return drawFaces();
  };

  /** Writes `turn` on the body of a front view. Returns the meta of its side view. */
  const turnOf = (target: PuppetTarget, meta: ReturnType<typeof readMeta>) => {
    const turn = target.turn!;
    const side = byName.get(turn.side) as PuppetTarget;
    const sideMeta = readMeta(config, side);
    const missing = assetNames(side).filter((id) => !sideMeta.assets[id]?.part || !fs.existsSync(stagePath(config, side.target, 'final', id)));
    if (missing.length > 0) throw new Error(`turn: ${side.target} has no final for ${missing.join(', ')}. Run \`ukiyo final ${side.target}\` first.`);
    const view = (of: PuppetTarget, from: ReturnType<typeof readMeta>) => {
      const limbs = of.limbs.map((limb) => limb.id);
      const body = from.assets.body!.part!;
      const head = from.assets[headOf(limbs)!]!;
      const part = head.part!;
      const content = head.content ?? { x: 0, y: 0, width: head.width!, height: head.height! };
      const [x, y] = [part.x - body.joint.x, part.y - body.joint.y];
      return { limbs, bend: of.bend?.id, face: turn.face, joint: { x: x + part.joint.x, y: y + part.joint.y }, centre: { x: x + content.x + content.width / 2, y: y + content.y + content.height / 2 } };
    };
    meta.assets.body!.part!.turn = { side: frameNameOf(`${side.target}/body`), durationMs: turn.durationMs, ...turnClips(view(side, sideMeta), view(target, meta), turn.durationMs) };
    return sideMeta;
  };

  /**
   * Builds a puppet on the base's final canvas: the body, and each limb at its
   * place with its joint. Writes `part` like a rigged `parts` target, so
   * `pack` and the game read both the same way.
   */
  const finalizePuppet = async (target: PuppetTarget, meta: ReturnType<typeof readMeta>): Promise<void> => {
    const [baseName, baseAsset] = splitRef(target.base);
    const baseFinalFile = stagePath(config, baseName, 'final', baseAsset);
    if (!fs.existsSync(baseFinalFile)) throw new Error(`base ${target.base} has no final yet; run \`ukiyo final ${baseName}\` first`);
    const cutFromArt = new Set(target.limbs.filter((limb) => !limb.draw && !limb.mirror).map((limb) => limb.id));
    const mirrored = new Set(target.limbs.filter((limb) => limb.mirror).map((limb) => limb.id));
    const missing = assetNames(target).filter((id) => !cutFromArt.has(id) && !mirrored.has(id) && !fs.existsSync(stagePath(config, target.target, 'cut', id)));
    if (missing.length > 0) throw new Error(`no cut edit for ${missing.join(', ')}. The existing finals are kept. Run \`ukiyo gen ${target.target}\` and \`ukiyo cut ${target.target}\` first.`);
    const warnings: string[] = [];
    const base = await readRaster(baseFinalFile);
    const character = await puppetCanvas(target);
    const marker = cutFromArt.size < target.limbs.length ? puppetMarker(target, meta, character) : undefined;
    const { edit: bodyEdit, transform, locked: canvasBody } = await puppetBody(target, character);

    // The final canvas, with room on every side for a limb that reaches past the approved art.
    const margin = Math.round(Math.max(base.width, base.height) * 0.25);
    const width = base.width + margin * 2;
    const height = base.height + margin * 2;
    const approved = await readRaster(await toSharp(base).extend({ top: margin, bottom: margin, left: margin, right: margin, background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer());
    const map = cutToFinal(character, approved);

    // The choice between the approved pixels and the whole edit was made on the canvas the limbs were drawn on.
    const { changed, outside, redrawn } = canvasBody;
    const bodyOnFinal = resampleEdit(bodyEdit, transform, map, width, height);
    const body = lockBody(approved, bodyOnFinal, { redrawn }).raster;
    meta.assets.body = { ...meta.assets.body!, registration: { iou: Number(transform.iou.toFixed(3)), scale: Number(transform.scale.toFixed(4)), coverage: Number(changed.toFixed(3)) } };
    // The limbs are the difference to the body, so a new drawing of the body gives wrong limbs.
    if (redrawn && cutFromArt.size > 0) throw new Error(`body: the edit drew the body again (${Math.round(changed * 100)}% of the character changed, ${Math.round(outside * 100)}% is outside it), so the limbs cannot be cut from the approved art. The existing finals are kept. Run \`ukiyo gen --force ${target.target}\`.`);
    if (redrawn) warnings.push(`body: the edit drew the body again (${Math.round(changed * 100)}% of the character changed, ${Math.round(outside * 100)}% is outside it), so the body is the edit and not the approved pixels. Compare them in registered/joints.png, and redo the body if its shape is wrong.`);
    else if (changed < 0.002) warnings.push('body: the edit removed nothing. The limbs are still on the body: redo it.');

    const rasters = new Map<string, Raster>([['body', body]]);
    const marked = marker ? markBody(canvasBody.raster, marker) : null;
    const cutJoints = new Map<string, [number, number]>();
    const order = new Map<string, number>();
    const floats = new Set(target.limbs.filter((limb) => limb.floating).map((limb) => limb.id));

    // The limbs are the art the body edit removed. A `cut` box gives the place of a limb; the id gives it otherwise.
    const limbArt = new Map<string, { art: RemovedArt; regions: LimbRegion[] }>();
    const inBox = (cut: readonly number[], x: number, y: number) => {
      const u = (x - margin) / base.width;
      const v = (y - margin) / base.height;
      return u >= cut[0]! && v >= cut[1]! && u < cut[0]! + cut[2]! && v < cut[1]! + cut[3]!;
    };
    const boxes = target.limbs.flatMap((limb) => (limb.cut ? [limb.cut] : []));
    for (const limb of target.limbs) {
      if (!limb.cut) continue;
      const art = removedArt(approved, body, (x, y) => inBox(limb.cut!, x, y));
      if (art.regions.length === 0) throw new Error(`${limb.id}: the body edit removed nothing inside its "cut" box. The existing finals are kept. Check the box, or redo the body.`);
      limbArt.set(limb.id, { art, regions: art.regions });
    }
    const named = target.limbs.filter((limb) => !limb.draw && !limb.cut && !limb.mirror).map((limb) => limb.id);
    if (named.length > 0) {
      const art = removedArt(approved, body, (x, y) => !boxes.some((box) => inBox(box, x, y)));
      const match = matchLimbs(approved, body, art, named);
      if (match.missing.length > 0) throw new Error(`${match.missing.join(', ')}: not found. The body edit removed ${art.regions.length} separate ${art.regions.length === 1 ? 'area' : 'areas'} for ${named.length} limbs. The existing finals are kept. If two limbs touch in the approved art, set "cut" boxes. If another part hides the limb, set "draw": true. If the limb is still on the body, redo the body.`);
      if (match.spare > 0) warnings.push(`the body edit removed ${match.spare} ${match.spare === 1 ? 'area that fits' : 'areas that fit'} no limb, so that art is in no part. Add the limb, or redo the body.`);
      for (const [a, b] of match.unsure) warnings.push(`${a}, ${b}: the names do not show which limb is which, so they may be swapped. Check them, or set "cut".`);
      for (const [id, regions] of match.regions) limbArt.set(id, { art, regions });
    }
    // A limb that hangs from another limb is cut after it, and its joint and root are on that limb.
    const limbOf = new Map(target.limbs.map((limb) => [limb.id, limb]));
    // A mirrored limb comes after the limb it copies.
    const depth = (id: string): number => Math.max(0, ...[limbOf.get(id)!.parent, limbOf.get(id)!.mirror].flatMap((next) => (next ? [1 + depth(next)] : [])));
    for (const limb of [...target.limbs].sort((a, b) => depth(a.id) - depth(b.id))) {
      const own = limbArt.get(limb.id);
      if (own) {
        const hub = rasters.get(limb.parent ?? 'body')!;
        const hubZ = limb.parent ? order.get(limb.parent)! : 0;
        const regions = limb.parent ? own.regions.map(({ pixels }) => ({ pixels, contact: contactWith(pixels, own.art.mask, hub) })) : own.regions;
        if (regions.every((region) => region.contact.length === 0)) floats.add(limb.id);
        const z = limb.z ?? (limb.parent ? hubZ + (floats.has(limb.id) ? 0.5 : -0.5) : floats.has(limb.id) || shareOverBody(regions, body) > 0.5 ? 1 : limbTraits(limb.id).kind === 'tail' ? -2 : -1);
        order.set(limb.id, z);
        const piece = cutLimb(approved, hub, own.art.mask, regions, z < hubZ);
        rasters.set(limb.id, piece.raster);
        if (piece.joint) cutJoints.set(limb.id, piece.joint);
        const { registration: _registration, drawnOn: _drawnOn, ...kept } = meta.assets[limb.id] ?? { name: limb.id, status: 'pending' as const };
        meta.assets[limb.id] = kept;
        continue;
      }
      if (limb.mirror) {
        const source = limbOf.get(limb.mirror)!;
        order.set(limb.id, limb.z ?? order.get(source.id)!);
        // The mirror line runs between the two joints, so the flipped joint lies on this limb's joint.
        const line = limb.joint && source.joint ? [(limb.joint[0] + source.joint[0]) / 2, limb.joint[1] - source.joint[1]] : [0.5, 0];
        rasters.set(limb.id, flipRaster(rasters.get(source.id)!, line[0]! * base.width + margin, Math.round(line[1]! * base.height)));
        const { registration: _registration, drawnOn: _drawnOn, ...kept } = meta.assets[limb.id] ?? { name: limb.id, status: 'pending' as const };
        meta.assets[limb.id] = kept;
        continue;
      }
      order.set(limb.id, limb.z ?? 1);
      const edit = await readRaster(stagePath(config, target.target, 'cut', limb.id));
      let fit: ReturnType<typeof register>;
      try {
        fit = register(marked!, edit);
      } catch {
        throw new Error(`${limb.id}: the edit does not show the body in the marker colour. The existing finals are kept. Redo it, or remove "draw" to take the limb from the approved art.`);
      }
      if (fit.iou < 0.8) warnings.push(`${limb.id}: the body in this edit does not match the approved body (overlap ${fit.iou.toFixed(2)}). The limb may have the wrong size or place: redo it.`);
      const raster = limbPixels(resampleEdit(edit, fit, map, width, height), marker!, body, target.diffThreshold, order.get(limb.id)! < 0);
      rasters.set(limb.id, raster);
      meta.assets[limb.id] = { ...meta.assets[limb.id]!, registration: { iou: Number(fit.iou.toFixed(3)), scale: Number(fit.scale.toFixed(4)), coverage: 0 } };
      if (meta.assets[limb.id]!.drawnOn && meta.assets[limb.id]!.drawnOn !== fileSha(stagePath(config, target.target, 'cut', 'body'))) warnings.push(`${limb.id}: drawn on an older body; redo it.`);
    }
    // A drawn limb shows where it covered the body, so no shade of it stays there.
    const drawnLimbs = target.limbs.filter((limb) => limb.draw || limb.mirror).map((limb) => rasters.get(limb.id)!);
    if (drawnLimbs.length > 0 && !redrawn) rasters.set('body', lockBody(approved, bodyOnFinal, { redrawn, covered: coveredBy(drawnLimbs) }).raster);
    const blank = target.limbs.filter((limb) => !alphaBounds(rasters.get(limb.id)!, 0));
    if (blank.length > 0) throw new Error(`the edit of ${blank.map((limb) => limb.id).join(', ')} shows no new part. The existing finals are kept. Run \`ukiyo redo ${target.target} ${blank[0]!.id}\` and gen again.`);
    const baseSha = fileSha(stagePath(config, baseName, 'cut', baseAsset));
    if (meta.drawnFrom && baseSha && meta.drawnFrom !== baseSha) warnings.push(`${target.base} changed after the body was drawn; run \`ukiyo gen --force ${target.target}\`.`);

    // Joints, on the final canvas.
    const finalBody = rasters.get('body')!;
    const bodyBox = alphaBounds(finalBody)!;
    const onCanvas = ([x, y]: readonly [number, number]): [number, number] => [x * base.width + margin, y * base.height + margin];
    const bend: BendLine | null = target.bend ? { from: onCanvas(target.bend.from), to: onCanvas(target.bend.to) } : null;
    const parts: PuppetPart[] = [{ id: 'body', raster: finalBody, z: 0, joint: target.pivot ? onCanvas(target.pivot) : [bodyBox.x + bodyBox.width / 2, bodyBox.y + bodyBox.height] }];
    for (const limb of target.limbs) {
      const raster = rasters.get(limb.id)!;
      const found = estimateJoint(raster, rasters.get(limb.parent ?? 'body')!)!;
      // A limb in front of its parent has no root. When it lies over the parent, it turns about the middle of that overlap.
      const front = order.get(limb.id)! >= (limb.parent ? order.get(limb.parent)! : 0);
      const contactJoint = front && found.overlap >= 0.05 ? undefined : cutJoints.get(limb.id);
      const joint: [number, number] = limb.joint ? [limb.joint[0] * base.width + margin, limb.joint[1] * base.height + margin] : (contactJoint ?? found.joint);
      const on = limb.parent ?? 'the body';
      if (!floats.has(limb.id) && found.overlap < 0.05) warnings.push(`${limb.id}: ${found.overlap === 0 ? 'does not touch' : 'hardly overlaps'} ${on}, so a gap can show at the joint. Redo it, or set "floating": true.`);
      if (!floats.has(limb.id) && !limb.joint && limb.draw && found.overlap > 0.85) warnings.push(`${limb.id}: lies almost fully over ${on}, so its joint is a guess. Set "joint".`);
      parts.push({ id: limb.id, raster, z: order.get(limb.id)!, joint, ...(limb.parent ? { parent: limb.parent } : {}) });
    }

    const registeredDir = path.join(targetDir(config, target.target), 'registered');
    fs.mkdirSync(registeredDir, { recursive: true });
    // Approved, rest pose, and every limb turned 25 degrees each way, with the bending end at 60.
    const bent = (degrees: number) => (bend ? parts.map((part) => (part.id === 'body' ? { ...part, raster: bendRaster(part.raster, bend, degrees) } : part)) : parts);
    const panels = [approved, posePuppet(parts, 0), posePuppet(bent(-60), -25), posePuppet(bent(60), 25)];
    await sharp({ create: { width: width * panels.length, height, channels: 4, background: '#8a8f98' } })
      .composite(await Promise.all(panels.map(async (panel, i) => ({ input: await toSharp(panel).png().toBuffer(), left: i * width, top: 0 }))))
      .png()
      .toFile(path.join(registeredDir, 'joints.png'));

    // A face is its limb with the px that the face edit changed on it.
    const faceOf = new Map(target.faces.map((face) => [face.id, face.limb]));
    for (const face of target.faces) {
      const limb = parts.find((part) => part.id === face.limb)!;
      const edit = await readRaster(stagePath(config, target.target, 'cut', face.id));
      const fit = registerBody(character, edit);
      if (fit.iou < 0.9) warnings.push(`${face.id}: the character in this edit does not match the approved one (overlap ${fit.iou.toFixed(2)}). Redo it.`);
      const { raster, changed: share } = faceOn(limb.raster, resampleEdit(edit, fit, map, width, height));
      if (share < 0.001) warnings.push(`${face.id}: the edit changed nothing on ${face.limb}. Redo it.`);
      if (share > 0.35) warnings.push(`${face.id}: the edit changed ${Math.round(share * 100)}% of ${face.limb}, so it is a new drawing. Redo it.`);
      parts.push({ ...limb, id: face.id, raster });
      meta.assets[face.id] = { ...meta.assets[face.id]!, registration: { iou: Number(fit.iou.toFixed(3)), scale: Number(fit.scale.toFixed(4)), coverage: Number(share.toFixed(3)) } };
    }

    // Every output is cropped to its art and padded to the declared aspect.
    const declared = declaredAspect(config, target);
    const bodyFrame = frameNameOf(`${target.target}/body`);
    const kindAnchor = config.kinds[target.kind]?.anchor ?? 'bottom-center';
    const anchorPoint = anchorFraction(kindAnchor);
    const placed = { x: 0, y: 0, width: 0, height: 0 };
    const limbIds = target.limbs.map((limb) => limb.id);
    const animations = Object.fromEntries(Object.entries(target.animations).map(([name, clip]) => [name, typeof clip === 'string' ? presetClip(clip, limbIds, bodyBox.height, target.bend?.id) : clip]));
    for (const part of parts) {
      const isBody = part.id === 'body';
      const bounds = alphaBounds(part.raster, 0)!;
      const left = Math.max(0, bounds.x - 2);
      const top = Math.max(0, bounds.y - 2);
      const w = Math.min(width, bounds.x + bounds.width + 2) - left;
      const h = Math.min(height, bounds.y + bounds.height + 2) - top;
      const pad = declared ? aspectPad(w, h, declared.ratio, isBody ? kindAnchor : 'center') : { width: w, height: h, dx: 0, dy: 0 };
      const file = stagePath(config, target.target, 'final', part.id);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      await sharp({ create: { width: pad.width, height: pad.height, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
        .composite([{ input: await toSharp(part.raster).extract({ left, top, width: w, height: h }).png().toBuffer(), left: pad.dx, top: pad.dy }])
        .png()
        .toFile(file);
      const x = left - pad.dx;
      const y = top - pad.dy;
      if (isBody) Object.assign(placed, { x, y, width: pad.width, height: pad.height });
      const limb = target.limbs.find((l) => l.id === (faceOf.get(part.id) ?? part.id));
      if (limb?.material && !config.rig?.materials[limb.material]) warnings.push(`${limb.id}: material "${limb.material}" is not in rig.materials`);
      const motion = partRig(limb?.material, limb?.motion);
      meta.assets[part.id] = {
        ...meta.assets[part.id]!,
        width: pad.width,
        height: pad.height,
        content: { x: pad.dx, y: pad.dy, width: w, height: h },
        // Every pivot is the body's anchor point, so tools that stack frames by pivot line them up.
        anchor: { x: (placed.x + anchorPoint.x * placed.width - x) / pad.width, y: (placed.y + anchorPoint.y * placed.height - y) / pad.height },
        part: {
          base: bodyFrame,
          baseWidth: placed.width,
          baseHeight: placed.height,
          x: x - placed.x,
          y: y - placed.y,
          joint: { x: part.joint[0] - x, y: part.joint[1] - y },
          z: part.z,
          role: isBody ? 'plate' : 'piece',
          ...(isBody && target.bend && bend ? { bend: { id: target.bend.id, from: { x: bend.from[0] - x, y: bend.from[1] - y }, to: { x: bend.to[0] - x, y: bend.to[1] - y }, lagMs: target.bend.lagMs } } : {}),
          ...(isBody ? { animations } : limb?.planted ? {} : { parent: limb?.parent ?? 'body' }),
          ...(faceOf.has(part.id) ? { face: faceOf.get(part.id)! } : {}),
          ...(motion ? { rig: motion } : {}),
        },
      };
    }
    if (target.turn) turnOf(target, meta);
    if (marker) meta.marker = marker;
    meta.warnings = [...meta.warnings.filter((w) => !w.startsWith('puppet ')), ...warnings.map((w) => `puppet ${w}`)];
    for (const warning of warnings) emit({ type: 'warn', step: 'final', target: target.target, message: warning });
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
    let first: ReturnType<typeof bodyCore> = null;
    for (const frame of outputs) {
      const core = bodyCore(await readRaster(stagePath(config, target.target, 'final', frame)));
      if (!core) continue;
      const shape = character ? bodyDrift(character, core).shape : 0;
      const size = first ? bodyDrift(first, core).size : 0;
      first ??= core;
      if (Math.abs(shape) > 0.2) warnings.push(`${frame}: the body is ${percent(shape)} wider for its height than ${target.character}`);
      if (Math.abs(size) > 0.1) warnings.push(`${frame}: the body is ${percent(size)} larger than in ${outputs[0]}`);
    }
    meta.warnings = [...meta.warnings.filter((w) => !w.startsWith('body ')), ...warnings.map((w) => `body ${w}`)];
    for (const warning of warnings) emit({ type: 'warn', step: 'final', target: target.target, message: warning });
  };

  // ---- plan ------------------------------------------------------------------------

  /**
   * The base on a plain ground with a grid over it, for the model. Lines every
   * tenth of the width and height, labelled 0.1 … 0.9: the model answers in
   * those fractions, which it reads far more reliably than pixels.
   */
  const gridImage = async (file: string, out: string): Promise<void> => {
    const m = await sharp(file).metadata();
    const w = m.width ?? 1;
    const h = m.height ?? 1;
    const k = 1024 / Math.max(w, h);
    const W = Math.round(w * k);
    const H = Math.round(h * k);
    let svg = `<svg width="${W}" height="${H}" xmlns="http://www.w3.org/2000/svg">`;
    for (let i = 1; i < 10; i += 1) {
      const x = (W * i) / 10;
      const y = (H * i) / 10;
      svg += `<line x1="${x}" y1="0" x2="${x}" y2="${H}" stroke="#0004" stroke-width="1"/><text x="${x + 2}" y="14" font-size="13" font-family="Helvetica" fill="#000">${(i / 10).toFixed(1)}</text>`;
      svg += `<line x1="0" y1="${y}" x2="${W}" y2="${y}" stroke="#0004" stroke-width="1"/><text x="2" y="${y - 3}" font-size="13" font-family="Helvetica" fill="#000">${(i / 10).toFixed(1)}</text>`;
    }
    svg += '</svg>';
    const art = await sharp(file).resize(W, H).png().toBuffer();
    fs.mkdirSync(path.dirname(out), { recursive: true });
    await sharp({ create: { width: W, height: H, channels: 4, background: '#b8d4c6' } }).composite([{ input: art }, { input: Buffer.from(svg) }]).png().toFile(out);
  };

  /** Labels in fractions of the image, to base px. */
  const toPixels = (labels: Label[], w: number, h: number): Label[] =>
    labels.map((l) => ({
      ...l,
      box: [l.box[0] * w, l.box[1] * h, l.box[2] * w, l.box[3] * h],
      seed: [l.seed[0] * w, l.seed[1] * h],
    }));

  /** Pull the first JSON object out of a model's answer. */
  const parseLabels = (text: string): Label[] => {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start < 0 || end < start) throw new Error(`no JSON in the answer: ${text.slice(0, 200)}`);
    const parsed = JSON.parse(text.slice(start, end + 1)) as { parts?: Label[] };
    return (parsed.parts ?? []).filter((p) => p && typeof p.label === 'string' && Array.isArray(p.box) && p.box.length === 4 && Array.isArray(p.seed) && p.seed.length === 2);
  };

  /**
   * Score every sheet and single asset whose kind has a rule in `rig.kinds`,
   * and write a `split` plan into the manifest for each one at or above its
   * threshold. The model labels the moving pieces by material once; the
   * labels are cached in `<split>/plan-labels.json`, so a re-run gives the
   * same plan. A target with `plan.locked` is kept as it is, and so is every
   * piece with `locked: true`.
   */
  /**
   * The name of a new split of `<target>/<asset>`: `<prefix><asset>`, or
   * `<prefix><target>-<asset>` when that name is taken by another target
   * (the same asset name on another sheet).
   */
  const newSplitName = (raw: Record<string, unknown>[], updates: { entry: Record<string, unknown> }[], target: string, asset: string): string => {
    const taken = (name: string) => raw.some((t) => t.target === name) || updates.some((u) => u.entry.target === name);
    const prefix = config.rig!.prefix;
    for (const name of [`${prefix}${asset}`, `${prefix}${target}-${asset}`]) if (!taken(name)) return name;
    let n = 2;
    while (taken(`${prefix}${target}-${asset}-${n}`)) n += 1;
    return `${prefix}${target}-${asset}-${n}`;
  };

  const plan = async (names?: string[], opts: { relabel?: boolean; dry?: boolean; scoreOnly?: boolean; ignoreLocks?: boolean; labelAll?: boolean } = {}): Promise<PlanRow[]> => {
    const rig = config.rig;
    if (!rig) throw new Error('ukiyo.json has no `rig` section; add materials, kinds and score weights first (see the manifest reference, "Multipart rules")');
    const rows: PlanRow[] = [];
    const raw = JSON.parse(fs.readFileSync(config.manifestPath, 'utf8')) as Record<string, unknown>[];
    const updates: { entry: Record<string, unknown>; after: string }[] = [];
    const candidates = pick(names).filter((t) => (t.compose === 'sheet' || t.compose === 'single') && rig.kinds[t.kind] && (!rig.groups || rig.groups.includes(groupOf(t))));
    // Score everything first; plan in order of priority: triggered or above threshold, then by score.
    const queue: { target: Target; asset: string; file: string; base: Raster; complexity: Complexity; trigger: string | null; effects: EffectsReview }[] = [];
    for (const target of candidates) {
      const meta = readMeta(config, target);
      for (const asset of assetNames(target)) {
        const file = stagePath(config, target.target, 'final', asset);
        if (!fs.existsSync(file) || rig.exclude.some((e) => new RegExp(e, 'i').test(`${target.target}/${asset}`))) continue;
        const base = await readRaster(file);
        const complexity = await measureComplexity(base, rig);
        meta.assets[asset] = { ...(meta.assets[asset] ?? { name: asset, status: 'pending' }), complexity };
        const words = [target.target, asset, target.compose === 'sheet' ? (target.assets[assetNames(target).indexOf(asset)] ?? '') : target.subject].join(' ');
        const hit = rig.triggers.find((t) => new RegExp(t.match, 'i').test(words));
        // The wind and light pass runs on every sprite the rules cover, planned or not.
        const effects = proposeEffects(target, asset, file, base, meta.assets[asset], words, opts.relabel);
        if (!opts.dry) meta.assets[asset] = { ...meta.assets[asset]!, effects };
        queue.push({ target, asset, file, base, complexity, trigger: hit ? hit.match : null, effects });
      }
      writeMeta(config, meta);
    }
    const due = (q: (typeof queue)[number]) => Boolean(q.trigger) || q.complexity.score >= rig.kinds[q.target.kind]!.threshold || Boolean(opts.labelAll);
    queue.sort((a, b) => Number(due(b)) - Number(due(a)) || b.complexity.score - a.complexity.score);
    for (const { target, asset, file, base, complexity, trigger, effects } of queue) {
      let still: boolean | undefined;
      const rule = rig.kinds[target.kind]!;
      try {
        const ref = `${target.target}/${asset}`;
        const summary = `wind ${effects.wind === 'none' ? 'none' : effects.wind.join('+')}, light ${effects.light}${effects.lit && effects.light === 'none' ? ` (${effects.lit} lit-looking)` : ''} [${effects.status}]`;
        const row: PlanRow = { target: target.target, asset, score: complexity.score, threshold: rule.threshold, action: '', effects: summary, ...(trigger ? { trigger } : {}) };
        rows.push(row);
        if (!trigger && complexity.score < rule.threshold && !opts.labelAll) {
          row.action = 'below threshold';
          continue;
        }
        const existingIndex = raw.findIndex((t) => t.compose === 'split' && t.base === ref);
        const existing = existingIndex >= 0 ? (raw[existingIndex] as Record<string, any>) : null;
        if (opts.scoreOnly) {
          row.action = existingIndex >= 0 ? `has ${String(raw[existingIndex]!.target)}` : 'needs a plan';
          continue;
        }
        if (existing?.plan?.locked && !opts.ignoreLocks) {
          row.action = `locked (${existing.target})`;
          row.pieces = (existing.pieces as { id: string }[]).map((p) => p.id);
          continue;
        }
        const splitName = (existing?.target as string | undefined) ?? newSplitName(raw, updates, target.target, asset);
        const dir = targetDir(config, splitName);
        const cacheFile = path.join(dir, 'plan-labels.json');
        const hash = createHash('sha1').update(fs.readFileSync(file)).update(JSON.stringify(rig.materials)).update('fractions-v1').digest('hex').slice(0, 12);
        let labels: Label[] | null = null;
        if (!opts.relabel && fs.existsSync(cacheFile)) {
          const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8')) as { hash: string; labels: Label[] };
          if (cached.hash === hash) labels = cached.labels;
        }
        if (!labels) {
          if (!provider.describe) {
            row.action = `needs labels: provider "${provider.name}" cannot describe images; write ${path.relative(config.root, cacheFile)} by hand`;
            continue;
          }
          const grid = path.join(dir, 'plan-grid.png');
          await gridImage(file, grid);
          const subject = (existing?.subject as string | undefined) ?? (target.compose === 'sheet' ? (target.assets[target.names?.indexOf(asset) ?? assetNames(target).indexOf(asset)] ?? asset) : target.subject);
          const prompt = templatesFor(config).render('plan-label', {
            subject,
            maxParts: rule.maxParts,
            materials: Object.entries(rig.materials).map(([name, m]) => ({ name, describe: m.describe })),
          });
          emit({ type: 'start', step: 'plan', target: ref, message: 'labelling pieces' });
          try {
            const answer = await withRetry('plan', ref, () => provider.describe!(prompt, grid, { log: (line) => emit({ type: 'log', message: line }) }), 'text');
            labels = parseLabels(answer);
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(cacheFile, `${JSON.stringify({ hash, labels, answer }, null, 2)}\n`);
          } catch (error) {
            row.action = `labelling failed: ${failure(error)}`;
            emit({ type: 'error', step: 'plan', target: ref, message: row.action });
            if (error instanceof RateLimitError) break;
            continue;
          }
          if (config.provider.gapMs > 0) await sleep(config.provider.gapMs);
        }
        // Locked pieces stay first in the list, so they take their pixels first: the plan cuts round them.
        const locked = opts.ignoreLocks ? [] : ((existing?.pieces as Record<string, any>[] | undefined) ?? []).filter((p) => p.locked);
        const { pieces, dropped } = planPieces(base, toPixels(labels, base.width, base.height), rig, rule.maxParts, locked as KeptPiece[]);
        row.dropped = dropped;
        if (opts.ignoreLocks) row.plan = { pieces, existing: (existing?.pieces as Record<string, unknown>[] | undefined) ?? [] };
        const merged = [...locked, ...pieces.filter((p) => !locked.some((l) => l.id === p.id))];
        row.pieces = merged.map((p) => `${p.id} (${p.material ?? '?'}, ${p.mode ?? 'detach'})`);
        if (merged.length === 0) {
          row.action = 'nothing moves';
          if (!opts.dry) still = true;
          continue;
        }
        if (!opts.dry) still = false;
        row.action = existing ? `replanned ${splitName}` : `planned ${splitName}`;
        if (opts.dry) continue;
        const fills = merged.filter((p) => p.mode === 'fill');
        const baseTarget = raw.find((t) => t.target === target.target) as Record<string, any>;
        const entry: Record<string, unknown> = {
          target: splitName,
          compose: 'split',
          kind: target.kind,
          // A split shares its base's pixels and scale: `rig.group` only when it packs at the base's scale.
          game: existing?.game ?? (rig.group && (config.atlas.groupScale[rig.group] ?? config.atlas.scale) === scaleFor(target) ? rig.group : baseTarget?.game),
          ...((existing?.aspect ?? rig.aspect) ? { aspect: existing?.aspect ?? rig.aspect } : {}),
          base: ref,
          subject: existing?.subject ?? (target.compose === 'sheet' ? asset.replace(/-/g, ' ') : target.subject),
          ...((existing?.notes ?? rig.notes) ? { notes: existing?.notes ?? rig.notes } : {}),
          ...((existing?.background ?? baseTarget?.background) && (fills.length || existing?.add) ? { background: existing?.background ?? baseTarget?.background } : {}),
          ...(fills.length ? { plate: existing?.plate ?? `the ${fills.map((p) => p.id.replace(/-/g, ' ')).join(', ')}. Paint what is behind them` } : existing?.plate ? { plate: existing.plate } : {}),
          ...(existing?.add ? { add: existing.add } : {}),
          pieces: merged,
          // The pieces are measured on the base's current final.
          pieceScale: readMeta(config, target).finalScale ?? scaleFor(target),
          plan: { source: 'auto', score: complexity.score },
        };
        updates.push({ entry, after: target.target });
        // A new plan needs a new review. Its masks and lights are new, measured on the current base final.
        const known = byName.get(splitName);
        if (known) {
          const splitMeta = readMeta(config, known);
          splitMeta.plan = { status: 'pending' };
          if (splitMeta.stale && fileSha(file) === splitMeta.stale.sha256) clearStale(splitMeta, ['masks', 'lights']);
          writeMeta(config, splitMeta);
        }
      } finally {
        // Labelling takes minutes: read the file again, so a review made meanwhile is kept.
        if (still !== undefined) {
          const meta = readMeta(config, target);
          if (still) meta.assets[asset] = { ...meta.assets[asset]!, still: true };
          else delete meta.assets[asset]!.still;
          writeMeta(config, meta);
        }
      }
    }
    if (updates.length > 0 && !opts.dry) {
      // Re-read the manifest and change only the plans, so an edit made meanwhile is kept.
      const fresh = JSON.parse(fs.readFileSync(config.manifestPath, 'utf8')) as Record<string, unknown>[];
      for (const { entry, after } of updates) {
        const at = fresh.findIndex((t) => t.target === entry.target);
        // Never replace another base's split, or a target that is not a split.
        if (at >= 0 && (fresh[at]!.compose !== 'split' || fresh[at]!.base !== entry.base)) {
          emit({ type: 'error', step: 'plan', target: String(entry.base), message: `not written: ${String(entry.target)} is in the manifest already for ${String(fresh[at]!.base ?? fresh[at]!.compose)}` });
          continue;
        }
        if (at >= 0) fresh.splice(at, 1);
        // A split comes after its base target: every command reads the manifest in that order.
        const base = fresh.findIndex((t) => t.target === after);
        fresh.splice(at >= 0 && at > base ? at : base + 1, 0, entry);
      }
      fs.writeFileSync(config.manifestPath, `${JSON.stringify(fresh, null, 2)}\n`);
    }
    return rows;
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
      const raw = rawPath(config, target.target);
      if (fs.existsSync(raw) && !force) {
        emit({ type: 'skip', step: 'gen', target: target.target, message: 'raw.png exists' });
        continue;
      }
      // An image holds about `provider.limits.maxPixels` px: frames that cannot reach `drawn` x 3 are not generated.
      const size = sizeReport(config, target);
      if (size && !size.ok && !options.allowSmall) {
        emit({ type: 'error', step: 'gen', target: target.target, message: `not generated: ${size.fix} Run \`ukiyo size ${target.target}\` for the numbers.` });
        continue;
      }
      const prompt = composePrompt(config, target);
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
            ? stagePath(config, target.reference.split('/')[0]!, 'cut', target.reference.split('/')[1]!)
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
        await copyIn(result.file, raw);
        dropFrames(target);
        const meta = prompted();
        // New art goes back to the review gate: an old approval must not carry over to it.
        resetReview(meta);
        meta.references = call.records;
        for (const name of assetNames(target)) meta.assets[name] = { ...meta.assets[name]!, references: call.records };
        meta.generatedAt = new Date().toISOString();
        meta.provider = provider.name;
        writeMeta(config, meta);
        emit({ type: 'done', step: 'gen', target: target.target, message: path.relative(config.root, raw) });
      } catch (error) {
        emit({ type: 'error', step: 'gen', target: target.target, message: failure(error) });
        if (error instanceof RateLimitError) break;
      }
      if (i < targets.length - 1 && config.provider.gapMs > 0) await sleep(config.provider.gapMs);
    }
  };

  // ---- import ----------------------------------------------------------------------

  const importFile = async (name: string, file: string, asset?: string) => {
    const target = byName.get(name);
    if (!target) throw new Error(`Unknown target "${name}"`);
    protectApproved(config, target);
    if (target.compose === 'layer' || target.compose === 'split' || target.compose === 'puppet') {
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
        if (fs.existsSync(out) && !force) {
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
          await copyIn(result.file, out);
          const m = readMeta(config, target);
          m.assets[frame] = { ...m.assets[frame]!, references: call.records, status: 'pending', reviewedAt: undefined, note: undefined };
          m.gate = undefined;
          writeMeta(config, m);
          emit({ type: 'done', step: 'animate', target: target.target, message: `frames/${frame}.png` });
        } catch (error) {
          emit({ type: 'error', step: 'animate', target: target.target, message: failure(error) });
          if (error instanceof RateLimitError) return;
        }
        if (config.provider.gapMs > 0) await sleep(config.provider.gapMs);
      }
    }
  };

  // ---- edit (iterate one asset) ----------------------------------------------------

  const edit = async (name: string, asset: string, instruction: string) => {
    const target = byName.get(name);
    if (!target) throw new Error(`Unknown target "${name}"`);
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
    await copyIn(result.file, out);
    const meta = readMeta(config, target);
    meta.assets[asset] = { name: asset, status: 'pending', references: call.records, ...(meta.assets[asset]?.approved ? { approved: meta.assets[asset]!.approved } : {}), ...(meta.assets[asset]?.drawnOn ? { drawnOn: meta.assets[asset]!.drawnOn } : {}) };
    writeMeta(config, meta);
    for (const stage of ['final'] as const) {
      const file = stagePath(config, target.target, stage, asset);
      if (fs.existsSync(file)) fs.rmSync(file);
    }
    emit({ type: 'done', step: 'edit', target: target.target, message: `frames/${asset}.png; run cut` });
  };

  // ---- cut -------------------------------------------------------------------------

  const cutOne = async (source: string, out: string, box?: { x: number; y: number; width: number; height: number }, threshold = config.cutout.threshold, chroma?: string, unmix: UnmixOptions | undefined = config.cutout.unmix) => {
    let raster = await readRaster(source);
    if (box) {
      const pad = 6;
      const left = Math.max(0, box.x - pad);
      const top = Math.max(0, box.y - pad);
      const width = Math.min(raster.width - left, box.width + pad * 2);
      const height = Math.min(raster.height - top, box.height + pad * 2);
      const buffer = await sharp(raster.data, { raw: { width: raster.width, height: raster.height, channels: 4 } })
        .extract({ left, top, width, height })
        .png()
        .toBuffer();
      raster = await readRaster(buffer);
    }
    const mode = chroma ? 'chroma' : config.cutout.mode;
    const background = chroma ? parseHex(chroma) : config.cutout.mode === 'chroma' ? parseHex(config.cutout.chroma) : parseHex(config.styleGuide.canvas.backgroundColor);
    const outline = config.styleGuide.linework.outlineColor;
    const ink = /^#[0-9a-f]{6}$/i.test(outline) ? parseHex(outline) : undefined;
    const result = cutout(raster, { mode, background, ink, threshold, feather: config.cutout.feather, despill: config.cutout.despill, unmix });
    // The box is padded, so the sprite never reaches the crop edge. Art that does is a neighbour reaching into the box.
    if (box) dropEdgeRegions(result.raster);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    await writePng(result.raster, out);
  };

  /** Cuts generated edits from frames/. An edit newer than its cut is cut again. Returns the number of cuts written. */
  const cutEdits = async (target: Target, ids: string[], force: boolean): Promise<number> => {
    let count = 0;
    for (const id of ids) {
      const frameFile = path.join(targetDir(config, target.target), 'frames', `${id}.png`);
      const out = stagePath(config, target.target, 'cut', id);
      const stale = fs.existsSync(out) && fs.existsSync(frameFile) && fs.statSync(frameFile).mtimeMs > fs.statSync(out).mtimeMs;
      if (!fs.existsSync(frameFile) || (fs.existsSync(out) && !force && !stale)) continue;
      await cutOne(frameFile, out, undefined, target.cutout?.threshold, target.background, target.cutout?.unmix ?? config.cutout.unmix);
      count += 1;
    }
    return count;
  };

  /**
   * The background of an edit. It may come back on the style background
   * instead of the target's chroma colour: `chroma` is set when it has that colour.
   */
  const editBackground = async (target: Target, frame: Raster) => {
    const seen = estimateBackground(frame);
    const own = target.background ? parseHex(target.background) : undefined;
    const onChroma = own && colorDistance(seen.r, seen.g, seen.b, own.r, own.g, own.b) < 60;
    return { seen, chroma: onChroma ? target.background : undefined };
  };

  const cut = async (names?: string[], force = false) => {
    for (const target of pick(names)) {
      protectApproved(config, target);
      const raw = rawPath(config, target.target);
      if (target.compose === 'split' || target.compose === 'puppet') {
        // Only the generated edits are cut; `final` cuts the pieces from the base by mask, and the limbs from their edits.
        const count = await cutEdits(target, target.compose === 'puppet' ? assetNames(target) : [...(target.plate ? ['plate'] : []), ...target.add.map((entry) => entry.id)], force);
        emit({ type: count > 0 ? 'done' : 'skip', step: 'cut', target: target.target, message: count > 0 ? `${count} edit${count === 1 ? '' : 's'}` : 'nothing to cut' });
        continue;
      }
      const outputs = assetNames(target);
      if (target.compose === 'layer') {
        const count = await cutEdits(target, outputs, force);
        emit({ type: count > 0 ? 'done' : 'skip', step: 'cut', target: target.target, message: count > 0 ? `${count} layer${count === 1 ? '' : 's'}` : 'nothing to cut' });
        continue;
      }
      /** The image an asset is cut from: its own edit, else the target's raw image. */
      const frameOf = (name: string) => path.join(targetDir(config, target.target), 'frames', `${name}.png`);
      const sourceOf = (name: string) => (fs.existsSync(frameOf(name)) ? frameOf(name) : raw);
      const known = readMeta(config, target).assets;
      // Only these are cut: the cut is missing, or its source is another image than the one it was cut from.
      const due = new Set(outputs.filter((name) => {
        const out = stagePath(config, target.target, 'cut', name);
        if (force || !fs.existsSync(out)) return true;
        const source = sourceOf(name);
        if (!fs.existsSync(source)) return false;
        const from = known[name]?.cutFrom;
        return from ? from !== fileSha(source) : fs.statSync(source).mtimeMs > fs.statSync(out).mtimeMs;
      }));
      if (due.size === 0) {
        emit({ type: 'skip', step: 'cut', target: target.target, message: 'cut/ complete' });
        continue;
      }
      if (!fs.existsSync(raw)) {
        emit({ type: 'skip', step: 'cut', target: target.target, message: 'raw.png missing' });
        continue;
      }
      emit({ type: 'start', step: 'cut', target: target.target });
      const meta = readMeta(config, target);
      meta.warnings = [];
      try {
        const source = sourceOf(target.target);
        if (target.compose === 'backdrop' && config.cutout.mode === 'ink') {
          // Line art on paper: the paper goes, the drawing stays at full size.
          await cutOne(source, stagePath(config, target.target, 'cut', target.target));
        } else if (target.compose === 'backdrop') {
          const out = stagePath(config, target.target, 'cut', target.target);
          fs.mkdirSync(path.dirname(out), { recursive: true });
          await sharp(source).png().toFile(out);
        } else if (target.compose === 'single') {
          const background = source === raw ? target.background : (await editBackground(target, await readRaster(source))).chroma;
          await cutOne(source, stagePath(config, target.target, 'cut', target.target), undefined, target.cutout?.threshold, background, target.cutout?.unmix ?? config.cutout.unmix);
        } else {
          const raster = await readRaster(raw);
          const background = target.background ? parseHex(target.background) : config.cutout.mode === 'chroma' ? parseHex(config.cutout.chroma) : undefined;
          const detected = detectComponents(raster, {
            threshold: config.cutout.detectThreshold,
            minArea: target.cutout?.minArea ?? config.cutout.minArea,
            mergeGap: target.cutout?.mergeGap ?? config.cutout.mergeGap,
            background,
          });
          let expected = outputs.length;
          // A parts sheet may leave out trailing optional parts (a tail). Then
          // the detected pieces are the leading names, and nothing is split.
          let present = outputs;
          if (target.compose === 'parts' && detected.boxes.length < outputs.length) {
            let optionalTail = 0;
            for (let i = target.parts.length - 1; i >= 0 && target.parts[i]!.required === false; i -= 1) optionalTail += 1;
            const missing = outputs.length - detected.boxes.length;
            if (missing <= optionalTail) {
              present = outputs.slice(0, detected.boxes.length);
              expected = present.length;
              const note = `Optional part${missing === 1 ? '' : 's'} not drawn: ${outputs.slice(present.length).join(', ')}.`;
              meta.warnings.push(note);
              emit({ type: 'warn', step: 'cut', target: target.target, message: note });
            }
          }
          const { boxes, warning } = coerceCount(detected.boxes, expected, detected.mask, raster.width);
          meta.detected = detected.boxes.length;
          meta.expected = expected;
          if (warning) {
            meta.warnings.push(warning);
            emit({ type: 'warn', step: 'cut', target: target.target, message: warning });
          }
          for (const name of outputs) {
            if (!present.includes(name)) {
              meta.assets[name] = { ...meta.assets[name]!, sourceBox: undefined, missing: true };
              // Drop anything an earlier cut left behind for this part.
              for (const stage of ['cut', 'final'] as const) {
                const stale = stagePath(config, target.target, stage, name);
                if (fs.existsSync(stale)) fs.rmSync(stale);
              }
            }
          }
          for (let i = 0; i < present.length; i += 1) {
            const name = present[i]!;
            if (!due.has(name)) continue;
            const frameFile = frameOf(name);
            const box = boxes[i]!;
            if (fs.existsSync(frameFile)) {
              // A per-frame edit replaces the slice from the sheet.
              const frame = await readRaster(frameFile);
              const { seen, chroma } = await editBackground(target, frame);
              // An edit of one sheet asset often comes back as the whole sheet. Cut only this asset's slot.
              const found = detectComponents(frame, { threshold: config.cutout.detectThreshold, minArea: target.cutout?.minArea ?? config.cutout.minArea, mergeGap: target.cutout?.mergeGap ?? config.cutout.mergeGap, background: chroma ? parseHex(chroma) : seen }).boxes;
              const largest = Math.max(0, ...found.map((b) => b.area));
              const sprites = found.filter((b) => b.area >= largest * 0.3);
              let slot: Component | undefined;
              if (sprites.length === present.length && present.length > 1) {
                slot = sprites[i]!;
                const note = `${name}: the edit came back as a sheet of ${present.length}; cut slot ${i + 1}.`;
                meta.warnings.push(note);
                emit({ type: 'warn', step: 'cut', target: target.target, message: note });
              } else if (sprites.length > 1) {
                throw new Error(`frames/${name}.png holds ${sprites.length} sprites, not 1 or the sheet's ${present.length}. Redo the edit; cut/${name}.png is unchanged.`);
              }
              await cutOne(frameFile, stagePath(config, target.target, 'cut', name), slot, target.cutout?.threshold, chroma, target.cutout?.unmix ?? config.cutout.unmix);
              meta.assets[name] = { ...meta.assets[name]!, sourceBox: undefined };
            } else {
              await cutOne(raw, stagePath(config, target.target, 'cut', name), box, target.cutout?.threshold, target.background, target.cutout?.unmix ?? config.cutout.unmix);
              meta.assets[name] = { ...meta.assets[name]!, sourceBox: box };
            }
          }
        }
        for (const name of due) if (!meta.assets[name]?.missing) meta.assets[name] = { ...meta.assets[name]!, cutFrom: fileSha(sourceOf(name)) ?? undefined };
        writeMeta(config, meta);
        emit({ type: 'done', step: 'cut', target: target.target, message: due.size === outputs.length ? `${outputs.length} asset${outputs.length === 1 ? '' : 's'}` : `${due.size} of ${outputs.length} assets` });
      } catch (error) {
        emit({ type: 'error', step: 'cut', target: target.target, message: error instanceof Error ? error.message : String(error) });
      }
    }
  };

  // ---- final (crop + align + fit) --------------------------------------------------

  /**
   * One overlay: register the edit to its base, keep the new pixels, and
   * write it at the base's scale with a pivot on the base's anchor point, so
   * drawing base and overlay at the same position lines them up.
   */
  const finalizeLayer = async (target: LayerTarget, name: string, input: string, output: string, meta: ReturnType<typeof readMeta>): Promise<{ message: string; failed: boolean } | null> => {
    const ref = layerBase(target, name);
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
    const a = anchorFor(baseTarget);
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

  /** Writes `lights` of each output that is not a split output. Returns how many lights. */
  const storeLights = async (target: Target, meta: ReturnType<typeof readMeta>, outputs: string[]): Promise<number> => {
    let count = 0;
    for (const name of outputs) {
      const asset = meta.assets[name];
      if (!asset) continue;
      const found = await ownLights(target, name);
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
   * A rejected candidate never stays in `cut/` and `final/` over approved
   * art: the approved art goes back, and the candidate moves to `rejected/`.
   */
  const settle = (target: Target, step: StepName): string[] => {
    const restored = settleRejected(config, target);
    for (const n of restored) {
      emit({ type: 'warn', step, target: target.target, message: `${n}: candidate rejected; the approved art is back in final/ (the candidate is in rejected/)` });
      const sha = fileSha(stagePath(config, target.target, 'final', n));
      if (sha) for (const line of markSplitsStale(config, manifest, `${target.target}/${n}`, sha)) emit({ type: 'warn', step, target: target.target, message: line });
    }
    return restored;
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

  const finalize = async (names?: string[], force = false) => {
    // Splits and puppets are built on their base's final: finalize every base first.
    const picked = pick(names);
    const onBase = (t: Target): t is SplitTarget | PuppetTarget => t.compose === 'split' || t.compose === 'puppet';
    for (const target of [...picked.filter((t) => !onBase(t)), ...picked.filter(onBase)]) {
      if (onBase(target)) {
        // Deterministic and quick: always rebuilt from the base and the manifest. An output whose pixels change goes back to pending.
        protectApproved(config, target);
        const meta = readMeta(config, target);
        const before = new Map(assetNames(target).map((n) => {
          const file = stagePath(config, target.target, 'final', n);
          return [n, fs.existsSync(file) ? fs.readFileSync(file) : null] as const;
        }));
        try {
          if (target.compose === 'puppet') await finalizePuppet(target, meta);
          else await finalizeSplit(target, meta);
          const builtOn = fileSha(stagePath(config, splitRef(target.base)[0], 'final', splitRef(target.base)[1])) ?? undefined;
          const builtBody = target.compose === 'puppet' ? (fileSha(stagePath(config, target.target, 'final', 'body')) ?? undefined) : undefined;
          let changed = 0;
          for (const n of assetNames(target)) {
            const file = stagePath(config, target.target, 'final', n);
            const old = before.get(n);
            if (fs.existsSync(file)) meta.assets[n] = { ...meta.assets[n]!, builtOn, ...(builtBody && n !== 'body' ? { builtBody } : {}) };
            if (!fs.existsSync(file) || (old && old.equals(fs.readFileSync(file)))) continue;
            changed += 1;
            meta.assets[n] = { ...meta.assets[n]!, status: 'pending', reviewedAt: undefined };
          }
          // A split shares its base's pixels, so it was exported at the base's scale.
          const baseMeta = manifest.find((t) => t.target === splitRef(target.base)[0]);
          meta.finalScale = (baseMeta ? readMeta(config, baseMeta).finalScale : undefined) ?? scaleFor(target);
          writeMeta(config, meta);
          const lit = meta.lights?.length ?? 0;
          emit({ type: 'done', step: 'final', target: target.target, message: `${assetNames(target).length} outputs on the base canvas${changed ? `, ${changed} changed` : ''}${lit ? `, ${lit} light${lit === 1 ? '' : 's'}` : ''}` });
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
          const [baseName, baseAsset] = splitRef(layerBase(target, n));
          const baseFinal = stagePath(config, baseName, 'final', baseAsset);
          if (!fs.existsSync(baseFinal)) return false;
          const from = metaBefore.assets[n]?.builtOn;
          return from ? from !== fileSha(baseFinal) : fs.statSync(baseFinal).mtimeMs > fs.statSync(stagePath(config, target.target, 'final', n)).mtimeMs;
        };
        const stale = finals.some((f, i) => fs.existsSync(f) && ((fs.existsSync(inputs[i]!) && fs.statSync(inputs[i]!).mtimeMs > fs.statSync(f).mtimeMs) || newBase(outputs[i]!)));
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
          meta.warnings = meta.warnings.filter((w) => !w.startsWith('layer '));
          // New finals: the old content boxes no longer apply.
          for (const n of outputs) delete meta.assets[n]!.content;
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
          } else if (target.compose === 'backdrop') {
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
              px = await raiseToDrawn(target, px, aligned, floors);
              for (let i = 0; i < outputs.length; i += 1) {
                // The width before the outline pass: its supersampled copy has more px but no more detail.
                const real = (await sharp(aligned[i]!).metadata()).width;
                if (target.stroke) {
                  const m = await sharp(aligned[i]!).metadata();
                  const h = m.height ?? 1;
                  const outHeight = px.height ?? Math.round(h * (px.width ?? 1) / (m.width ?? 1));
                  await applyStroke(target, aligned[i]!, outHeight);
                }
                const size = await fitTo(aligned[i]!, finals[i]!, px, real);
                meta.assets[outputs[i]!] = { ...meta.assets[outputs[i]!]!, ...size, anchor };
              }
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

  // ---- sheet -----------------------------------------------------------------------

  const sheet = async (names?: string[]) => {
    const written: string[] = [];
    for (const target of pick(names)) {
      const outputs = assetNames(target);
      const stage = outputs.every((n) => fs.existsSync(stagePath(config, target.target, 'final', n))) ? 'final' : 'cut';
      const files = outputs.map((n) => stagePath(config, target.target, stage, n)).filter((f) => fs.existsSync(f));
      if (files.length === 0) {
        emit({ type: 'skip', step: 'sheet', target: target.target, message: 'nothing cut yet' });
        continue;
      }
      const entries: SheetEntry[] = [];
      for (let i = 0; i < files.length; i += 1) {
        const m = await sharp(files[i]!).metadata();
        entries.push({ name: outputs[i]!, file: files[i]!, width: m.width ?? 0, height: m.height ?? 0 });
      }
      const dir = targetDir(config, target.target);
      await contactSheet(entries, path.join(dir, 'sheet.png'), config.styleGuide.canvas.backgroundColor);
      framePlayer(entries, path.join(dir, 'sheet.html'), config.styleGuide.canvas.backgroundColor);
      written.push(path.join(dir, 'sheet.html'));
      emit({ type: 'done', step: 'sheet', target: target.target, message: `sheet.html (${stage})` });
    }
    return written;
  };

  // ---- pack ------------------------------------------------------------------------

  const otherAtlasFrames = (group: string) => {
    const names = new Set<string>();
    if (!fs.existsSync(config.atlasDir)) return names;
    for (const file of fs.readdirSync(config.atlasDir)) {
      if (file.endsWith('.json') && file !== `${group}.json`) for (const name of shippedFrames(path.join(config.atlasDir, file))) names.add(name);
    }
    return names;
  };

  type ShipSource = { file: string; from: 'final' | 'approved'; fields: Omit<AssetMeta, 'name' | 'status'>; builtOn?: string };

  /**
   * The file an asset ships from: its final when it is approved (or pending
   * with --allow-pending), else the last approved art in the approved slot.
   * Rejected art never ships. `held` says why nothing can ship.
   */
  const shipSource = (target: Target, meta: ReturnType<typeof readMeta>, name: string, allowPending: boolean): ShipSource | { held: string } => {
    const asset = meta.assets[name]!;
    const file = stagePath(config, target.target, 'final', name);
    const exists = fs.existsSync(file);
    const gate = blockingGate(meta);
    if (exists && !gate && (asset.status === 'approved' || (allowPending && asset.status === 'pending'))) return { file, from: 'final', fields: asset, builtOn: asset.builtOn };
    const record = approvedOf(config, target.target, asset);
    // The approved slot ships unless the current final is that same art: then its own review and gate decide.
    if (record && (!exists || fileSha(file) !== record.sha256)) return { file: approvedPath(config, target.target, 'final', name), from: 'approved', fields: record, builtOn: record.builtOn };
    return { held: !exists ? 'no final' : gate ? `gate ${gate.name} failed` : `${asset.status}, no approved art` };
  };

  /** Why a split frame must not ship with the base frame that ships, or null when they match. */
  const splitMismatch = (target: Extract<Target, { compose: 'split' }>, meta: ReturnType<typeof readMeta>, source: ShipSource, allowPending: boolean, shaCache: Map<string, string | null>): string | null => {
    const [baseName, baseAsset] = splitRef(target.base);
    const baseTarget = byName.get(baseName);
    if (!baseTarget) return null;
    const base = shipSource(baseTarget, readMeta(config, baseTarget), baseAsset, allowPending);
    if ('held' in base) return null;
    if (!shaCache.has(base.file)) shaCache.set(base.file, fileSha(base.file));
    const baseSha = shaCache.get(base.file);
    // The masks, lights and plate were made for another base than the one that ships.
    if (meta.stale && meta.stale.sha256 === baseSha && source.from === 'final') return `${meta.stale.base} changed after its ${meta.stale.redo.join(', ')} were made`;
    if (source.builtOn) return source.builtOn === baseSha ? null : `cut from another ${target.base} than the one that ships`;
    // No hash recorded (older outputs): the base size must still match.
    const part = source.fields.part;
    const size = pngSize(base.file);
    if (part && size && (part.baseWidth !== size.width || part.baseHeight !== size.height)) return `cut from a ${part.baseWidth}x${part.baseHeight} ${target.base}, but it ships at ${size.width}x${size.height}`;
    return null;
  };

  /** Why a puppet frame must not ship with the base and the body that ship, or null when they match. */
  const puppetMismatch = (target: PuppetTarget, meta: ReturnType<typeof readMeta>, name: string, source: ShipSource, allowPending: boolean): string | null => {
    const [baseName, baseAsset] = splitRef(target.base);
    const baseTarget = byName.get(baseName)!;
    const base = shipSource(baseTarget, readMeta(config, baseTarget), baseAsset, allowPending);
    if (source.builtOn && !('held' in base) && fileSha(base.file) !== source.builtOn) return `made from another ${target.base} than the one that ships`;
    if (name === 'body' || !source.fields.builtBody) return null;
    const body = shipSource(target, meta, 'body', allowPending);
    return !('held' in body) && fileSha(body.file) !== source.fields.builtBody ? 'placed on another body than the one that ships' : null;
  };

  /** The master file a frame ships from (`shipSource`), by frame name: `target` or `target/asset`. Null when it does not ship. */
  const masterFile = (frame: string, allowPending: boolean): string | null => {
    const [name, asset] = frame.includes('/') ? frame.split('/', 2) : [frame, undefined];
    const target = manifest.find((t) => t.target === name);
    if (!target) return null;
    const meta = readMeta(config, target);
    const assetName = asset ?? assetNames(target)[0];
    if (!assetName || !meta.assets[assetName]) return null;
    const source = shipSource(target, meta, assetName, allowPending);
    return 'held' in source ? null : source.file;
  };

  const pack = async (groups?: string[], allowPending = false, allowPendingPlans = false, allowDrop = false) => {
    const grouped = new Map<string, Target[]>();
    for (const target of manifest) {
      const group = groupOf(target);
      if (groups && groups.length > 0 && !groups.includes(group)) continue;
      grouped.set(group, [...(grouped.get(group) ?? []), target]);
    }
    const results: { group: string; png: string; frames: number; skipped: string[] }[] = [];
    for (const [group, targets] of grouped) {
      emit({ type: 'start', step: 'pack', target: group });
      const inputs: PackInput[] = [];
      const skipped: string[] = [];
      const { groupScale, shipScale } = shipScaleOf(config.atlas, group);
      const stale: string[] = [];
      // Frames under their target's `drawn` x 3: the group does not pack.
      const small: string[] = [];
      // The frames the current atlas ships. A repack keeps each of them while its final exists, whatever its review status or gate, so a pack never removes art a game already draws.
      const shipped = shippedFrames(path.join(config.atlasDir, `${group}.json`));
      // A frame that ships in any atlas keeps packing, also after its target moves to this group.
      const shippedAnywhere = new Set([...shipped, ...otherAtlasFrames(group)]);
      const kept: string[] = [];
      // Frames the atlas ships that cannot ship now, with the reason.
      const held = new Map<string, string>();
      const staleSplits: string[] = [];
      const stalePuppets: string[] = [];
      const oldScale: string[] = [];
      const shaCache = new Map<string, string | null>();
      for (const target of targets) {
        // Approved art is copied to its slot, and a rejected candidate gives way to it, before anything is chosen.
        protectApproved(config, target);
        settle(target, 'pack');
        const meta = readMeta(config, target);
        // Finals exported at another scale would ship under a false scale label: soft art marked sharp.
        const made = meta.finalScale;
        if (made !== undefined && Math.abs(made - groupScale) / groupScale > 0.15 && assetNames(target).some((n) => fs.existsSync(stagePath(config, target.target, 'final', n)))) {
          stale.push(`${target.target} (${made.toFixed(2)}x)`);
          continue;
        }
        // A target whose last post-final gate failed never packs, not even with --allow-pending.
        const failedGate = blockingGate(meta);
        const shipsHere = (name: string) => shippedAnywhere.has(target.compose === 'single' || target.compose === 'backdrop' ? target.target : `${target.target}/${name}`);
        const hasApproved = assetNames(target).some((n) => approvedOf(config, target.target, meta.assets[n]));
        if (failedGate && !assetNames(target).some(shipsHere) && !hasApproved) {
          skipped.push(`${target.target} (gate ${failedGate.name} failed)`);
          continue;
        }
        // A split's part plan is reviewed as a whole: rejected never packs, pending packs only with --allow-pending.
        // An auto plan nobody has looked at never ships, not even in a preview pack, unless asked for.
        const unseenAuto = target.compose === 'split' && target.plan?.source === 'auto' && meta.plan?.status !== 'approved' && !allowPendingPlans;
        if (target.compose === 'split' && (unseenAuto || meta.plan?.status === 'rejected' || (!allowPending && meta.plan?.status !== 'approved')) && !assetNames(target).some(shipsHere)) {
          skipped.push(`${target.target} (plan ${meta.plan?.status ?? 'pending'})`);
          continue;
        }
        // `drawn` is checked on every frame, but on a parts target only on the reference part: the other parts share its scale.
        const floor = drawnFloor(target);
        let drawnRef: string | undefined;
        if (floor !== undefined && target.compose === 'parts') {
          drawnRef = target.uniformFrom && assetNames(target).includes(target.uniformFrom) ? target.uniformFrom : undefined;
          if (!drawnRef) {
            let best = -1;
            for (const name of assetNames(target)) {
              const file = stagePath(config, target.target, 'final', name);
              if (!fs.existsSync(file)) continue;
              const m = await sharp(file).metadata();
              const longest = Math.max(m.width ?? 0, m.height ?? 0);
              if (longest > best) [best, drawnRef] = [longest, name];
            }
          }
        }
        for (const name of assetNames(target)) {
          const frameName = target.compose === 'single' || target.compose === 'backdrop' ? target.target : `${target.target}/${name}`;
          if (meta.assets[name]?.missing) continue;
          const source = shipSource(target, meta, name, allowPending);
          if ('held' in source) {
            if (shippedAnywhere.has(frameName)) held.set(frameName, source.held);
            skipped.push(`${frameName} (${source.held})`);
            continue;
          }
          // The approved slot keeps the px size of its export. `finalScale` is the scale of the candidate.
          const record = approvedOf(config, target.target, meta.assets[name]);
          const exported = record?.scale !== undefined && (source.from === 'approved' || fileSha(source.file) === record.sha256) ? record.scale : undefined;
          if (exported !== undefined && Math.abs(exported - groupScale) / groupScale > 0.15) {
            oldScale.push(`${frameName} (${exported.toFixed(2)}x)`);
            continue;
          }
          if (target.compose === 'split') {
            const why = splitMismatch(target, meta, source, allowPending, shaCache);
            if (why) {
              staleSplits.push(`${frameName}: ${why}`);
              held.set(frameName, `stale split: ${why}`);
              skipped.push(`${frameName} (stale)`);
              continue;
            }
          }
          if (target.compose === 'puppet') {
            const why = puppetMismatch(target, meta, name, source, allowPending);
            if (why) {
              stalePuppets.push(`${frameName} is ${why}`);
              held.set(frameName, `stale puppet: ${why}`);
              skipped.push(`${frameName} (stale)`);
              continue;
            }
          }
          if (source.from === 'approved') kept.push(`${frameName} (current art ${meta.assets[name]!.status})`);
          const file = source.file;
          const asset: AssetMeta = source.from === 'final' ? meta.assets[name]! : { name, status: 'approved', ...source.fields };
          const m = await sharp(file).metadata();
          const declared = declaredAspect(config, target);
          if (declared && !matchesAspect(m.width ?? 0, m.height ?? 0, declared.ratio)) {
            emit({ type: 'warn', step: 'pack', target: group, message: `${frameName} is ${m.width}x${m.height}, not ${declared.label}; run \`ukiyo final ${target.target}\`` });
          }
          if (floor !== undefined && (target.compose !== 'parts' || name === drawnRef)) {
            // An enlarged frame counts only the px its source fills.
            const detail = asset.detail !== undefined && asset.detail < 1 ? asset.detail : 1;
            const have = Math.round(Math.max(m.width ?? 0, m.height ?? 0) * detail);
            if (have < floor) {
              const room = asset.sourceScale !== undefined ? Math.floor(Math.max(m.width ?? 0, m.height ?? 0) * asset.sourceScale) : undefined;
              const report = detail < 1 || (room !== undefined && room < floor) ? sizeReport(config, target) : null;
              const fix =
                detail < 1 || (room !== undefined && room < floor)
                  ? `The source is too small, so final cannot fix it. ${report && !report.ok ? report.fix : `Generate ${target.target} again: run \`ukiyo size ${target.target}\`.`}`
                  : `Run \`ukiyo final --force ${target.target}\`.`;
              small.push(`${frameName} has ${have} px, needs ${floor} px (drawn ${target.drawn} CSS px x 3). ${fix}`);
              continue;
            }
          }
          const content = asset.content && asset.content.x + asset.content.width <= (m.width ?? 0) && asset.content.y + asset.content.height <= (m.height ?? 0) ? asset.content : undefined;
          const lights = source.from === 'approved' && (target.compose === 'split' || target.lights?.[name]?.locked) ? source.fields.lights : frameLights(target, name, meta) ?? (source.from === 'approved' ? source.fields.lights : undefined);
          inputs.push({ name: frameName, file, width: m.width ?? 0, height: m.height ?? 0, anchor: asset.anchor ?? anchorFor(target), tint: asset.tint, content, part: asset.part, ...(lights?.length ? { lights } : {}), ...(asset.detail !== undefined && asset.detail < 1 ? { detail: asset.detail } : {}), ...(asset.sourceScale !== undefined ? { source: Math.floor(Math.max(m.width ?? 0, m.height ?? 0) * asset.sourceScale) } : {}) });
        }
      }
      if (stale.length > 0) {
        emit({ type: 'error', step: 'pack', target: group, message: `packs at ${groupScale}x, but these finals were exported at another scale: ${stale.join(', ')}. Run \`ukiyo final --force\` on them first. The atlas was not written.` });
        continue;
      }
      if (oldScale.length > 0) {
        emit({ type: 'error', step: 'pack', target: group, message: `packs at ${groupScale}x, but this approved art was exported at another scale: ${oldScale.join(', ')}. Run \`ukiyo final --force\` on it, then approve the new finals that are pending. The atlas was not written.` });
        continue;
      }
      if (small.length > 0) {
        for (const line of small) emit({ type: 'error', step: 'pack', target: group, message: line });
        emit({ type: 'error', step: 'pack', target: group, message: `${small.length} frame${small.length === 1 ? ' is' : 's are'} under the drawn size. The atlas was not written.` });
        continue;
      }
      if (staleSplits.length > 0 && !allowDrop) {
        // One error: the progress view shows only the last message of a group.
        emit({ type: 'error', step: 'pack', target: group, message: `${staleSplits.length} split frame${staleSplits.length === 1 ? ' does' : 's do'} not match the base that ships: ${staleSplits.map((line) => `stale split ${line}`).join('; ')}. Redo the masks and lights (\`ukiyo plan --relabel <base target>\`), the plate (\`ukiyo gen --force <split>\`), then \`ukiyo final\` and review the plan. The atlas was not written.` });
        continue;
      }
      if (stalePuppets.length > 0 && !allowDrop) {
        emit({ type: 'error', step: 'pack', target: group, message: `${stalePuppets.length} puppet frame${stalePuppets.length === 1 ? ' does' : 's do'} not match the art that ships: ${stalePuppets.join('; ')}. If the base changed, run \`ukiyo gen --force <puppet>\`, \`ukiyo cut <puppet>\` and \`ukiyo final <puppet>\`. Then review every output of the puppet. The atlas was not written.` });
        continue;
      }
      // A frame that moved to another group's atlas is not lost.
      const elsewhere = otherAtlasFrames(group);
      const lost = [...shipped].filter((name) => !inputs.some((input) => input.name === name) && !elsewhere.has(name));
      if (lost.length > 0 && !allowDrop) {
        const named = lost.map((name) => `${name} (${held.get(name) ?? 'no final'})`);
        emit({ type: 'error', step: 'pack', target: group, message: `the current atlas ships ${lost.length} frame${lost.length === 1 ? '' : 's'} that cannot ship now: ${named.slice(0, 8).join(', ')}${named.length > 8 ? ', ...' : ''}. Approve them or restore their approved finals, or pass --allow-drop to remove them. The atlas was not written.` });
        continue;
      }
      for (const k of kept) emit({ type: 'warn', step: 'pack', target: group, message: `shipped the last approved art of ${k}` });
      if (inputs.length === 0) {
        emit({ type: 'skip', step: 'pack', target: group, message: `nothing approved${skipped.length ? `; skipped ${skipped.length}` : ''}` });
        continue;
      }
      try {
        if (config.atlas.format === 'folder') {
          const dir = path.join(config.atlasDir, group);
          fs.mkdirSync(dir, { recursive: true });
          for (const input of inputs) {
            const out = path.join(dir, `${input.name.replace('/', '__')}.png`);
            fs.copyFileSync(input.file, out);
          }
          results.push({ group, png: dir, frames: inputs.length, skipped });
          emit({ type: 'done', step: 'pack', target: group, message: `${inputs.length} files in ${path.relative(config.root, dir)}${skipped.length ? `; skipped ${skipped.length}` : ''}` });
        } else {
          // `atlas.shipScale`: a group at the master scale ships resampled to it. The finals stay at the master scale.
          const tmp = shipScale !== groupScale ? fs.mkdtempSync(path.join(os.tmpdir(), `ukiyo-ship-${group}-`)) : null;
          let result: Awaited<ReturnType<typeof packAtlas>>;
          try {
            const shipped = tmp ? await resampleInputs(inputs, shipScale / groupScale, tmp, (frame) => masterFile(frame, allowPending)) : inputs;
            result = await packAtlas(group, shipped, config.atlasDir, { padding: config.atlas.padding, maxSize: config.atlas.maxSize, scale: shipScale, masterScale: groupScale, quantize: config.atlas.quantize, quality: config.atlas.quality, pot: config.atlas.pot });
          } finally {
            if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
          }
          results.push({ group, png: result.png, frames: result.frames.length, skipped: [...skipped, ...result.skipped.map((s) => `${s} (overflow)`)] });
          emit({ type: 'done', step: 'pack', target: group, message: `${result.frames.length} frames, ${result.width}x${result.height}${skipped.length ? `; skipped ${skipped.length}` : ''}` });
        }
        for (const s of skipped) emit({ type: 'warn', step: 'pack', target: group, message: `skipped ${s}` });
      } catch (error) {
        emit({ type: 'error', step: 'pack', target: group, message: error instanceof Error ? error.message : String(error) });
      }
    }
    return results;
  };

  // ---- status / redo ---------------------------------------------------------------

  const status = (): TargetStatus[] => {
    const packed = packedFrameNames(config.atlasDir);
    return manifest.map((target) => {
      // Single/backdrop frames are named by target only.
      const names = new Set(packed);
      if (target.compose === 'single' || target.compose === 'backdrop') {
        if (packed.has(target.target)) names.add(`${target.target}/${target.target}`);
      }
      return targetStatus(config, target, names);
    });
  };

  const redo = (name: string, asset?: string) => {
    const target = byName.get(name);
    if (!target) throw new Error(`Unknown target "${name}"`);
    // Keep a copy first: a failed gen after a redo used to lose the art for good.
    protectApproved(config, target);
    const backup = backupTarget(config, name);
    const removed = removeOutputs(config, target, asset);
    const kept = backup ? `; backup at ${backup} (\`ukiyo restore ${name}\` puts it back)` : '';
    // One image holds every asset of these targets, so a cut of it gives the same art again.
    const shared = asset && (target.compose === 'sheet' || target.compose === 'parts' || (target.compose === 'strip' && asset === target.frames[0]));
    if (shared) emit({ type: 'warn', step: 'redo', target: name, message: `${asset} is part of raw.png, so \`ukiyo cut\` gives the same art again. For new art, run \`ukiyo edit ${name} ${asset} "<change>"\` before the redo, or \`ukiyo gen --force ${name}\`.` });
    emit({ type: 'done', step: 'redo', target: name, message: `${removed.length ? `removed ${removed.length} path${removed.length === 1 ? '' : 's'}` : 'nothing to remove'}${kept}` });
  };

  /** Puts back the outputs the last `redo` of the target removed. */
  const restore = (name: string) => {
    if (!byName.has(name)) throw new Error(`Unknown target "${name}"`);
    if (!restoreTarget(config, name)) throw new Error(`No backup for "${name}". A backup is taken by \`ukiyo redo\`.`);
    emit({ type: 'done', step: 'restore', target: name, message: 'restored the outputs from before the last redo' });
  };

  /** Sets the review status of assets, as the review page does. No assets: every asset of the target. */
  const review = (name: string, assets: string[], status: 'approved' | 'rejected' | 'pending', note?: string) => {
    const target = byName.get(name);
    if (!target) throw new Error(`Unknown target "${name}"`);
    const meta = readMeta(config, target);
    const all = assetNames(target).filter((a) => !meta.assets[a]?.missing);
    const chosen = assets.length ? assets : all;
    const unknown = chosen.filter((a) => !all.includes(a));
    if (unknown.length) throw new Error(`"${name}" has no asset ${unknown.map((a) => `"${a}"`).join(', ')}`);
    const failedGate = status === 'approved' && blockingGate(meta);
    if (failedGate) throw new Error(`"${name}" failed its gate; fix the art and run \`ukiyo final ${name}\` again before approving it.`);
    const now = new Date().toISOString();
    for (const a of chosen) {
      meta.assets[a] = { ...meta.assets[a]!, status, reviewedAt: status === 'pending' ? undefined : now, note: note ?? (status === 'pending' ? undefined : meta.assets[a]!.note) };
      // An approved candidate becomes the approved art.
      if (status === 'approved') snapshotApproved(config, target, meta, a);
    }
    writeMeta(config, meta);
    emit({ type: 'done', step: 'review', target: name, message: `${chosen.length} asset${chosen.length === 1 ? '' : 's'} ${status}` });
    if (status === 'rejected') settle(target, 'review');
  };

  const all = async (names?: string[]) => {
    await gen(names);
    await cut(names);
    await finalize(names);
    await sheet(names);
    const pending = status().filter((s) => s.review.pending > 0 || s.review.rejected > 0);
    if (pending.length > 0) {
      emit({ type: 'log', message: `Review gate: ${pending.length} target${pending.length === 1 ? '' : 's'} with pending or rejected assets. Run \`ukiyo review\`.` });
      return;
    }
    await pack();
  };

  return { provider, references, plan, gen, importFile, animate, edit, cut, finalize, motion, sheet, pack, status, redo, restore, review, all, pick };
}
