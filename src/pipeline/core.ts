import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import sharp from 'sharp';
import type { ResolvedConfig } from '../config.js';
import { frameName, isDerived, isTileArt, splitRef, type Manifest, type Target } from '../manifest.js';
import { readMeta, stagePath, type Box } from '../meta.js';
import { anchorFraction } from '../ops/crop.js';
import { createProvider, RateLimitError, type ImageProvider, type LimitScope } from '../providers/index.js';
import { createReferenceResolver, referenceRecords, writeGuide, type ReferenceInput } from '../references.js';
import { checkViews, isoKey } from '../view.js';
import { fileSha, markSplitsStale, settleRejected } from '../approved.js';
import { createLimiter } from '../limiter.js';
import type { StepName, Emit, PipelineOptions } from './types.js';

/** Shared by every pipeline step: the targets, the provider calls and their limits. */
export type Core = ReturnType<typeof createCore>;

export function createCore(config: ResolvedConfig, manifest: Manifest, emit: Emit, providerOverride?: ImageProvider, options: PipelineOptions = {}) {
  checkViews(config, manifest);
  const provider = providerOverride ?? createProvider(config);
  const references = createReferenceResolver(config, manifest);
  // One rate limit across every ukiyo process on the machine (see src/limiter.ts).
  const limiter = createLimiter({ concurrency: options.concurrency ?? config.provider.concurrency, gapMs: config.provider.gapMs });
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

  // `pack` names a sprite atlas after its group, and the files of tile art after its target.
  const groups = new Set(manifest.filter((t) => !isTileArt(t)).map(groupOf));
  for (const target of manifest) if (isTileArt(target) && groups.has(target.target)) throw new Error(`Target "${target.target}" has the name of an atlas group, and both write ${target.target}.png. Rename the target.`);

  const anchorFor = (target: Target) => anchorFraction(config.kinds[target.kind]?.anchor ?? 'bottom-center');

  /**
   * The pivot of an isometric base with a footprint or an origin, as fractions
   * of `box` (px of the base's final), or undefined when the pivot is the
   * kind's anchor.
   */
  const basePivot = (base: Target, asset: string, box: Box): { x: number; y: number } | undefined => {
    const meta = readMeta(config, base).assets[asset];
    if ((!base.footprint && !base.origin) || !meta?.anchor || !meta.width || !meta.height) return undefined;
    return { x: (meta.anchor.x * meta.width - box.x) / box.width, y: (meta.anchor.y * meta.height - box.y) / box.height };
  };

  /** The base an asset of a layer, a split or a puppet is made from (`<target>/<asset>`), or undefined for other art. */
  const baseOf = (target: Target, asset: string): string | undefined => {
    if (!isDerived(target)) return undefined;
    return (target.compose === 'layer' && target.layers.find((l) => l.id === asset)?.base) || target.base;
  };

  /** The `isoKey` that an asset must have to match the current settings. Art with a base has the key of its base. */
  const gridKey = (target: Target, asset: string): string | undefined => {
    const base = baseOf(target, asset);
    return isoKey(config, base ? byName.get(splitRef(base)[0])! : target);
  };

  /** The `isoKey` to record for a new final. Art with a base takes its pivot from the final of the base, so it takes the key of that final. */
  const madeKey = (target: Target, asset: string): string | undefined => {
    const base = baseOf(target, asset);
    if (!base) return isoKey(config, target);
    const [name, of] = splitRef(base);
    return readMeta(config, byName.get(name)!).assets[of]?.isoKey;
  };

  /**
   * The reference images for one call (see `references.ts`): the prompt with
   * its REFERENCE IMAGES block, the files for the provider, and the records
   * for meta.json.
   */
  const withReferences = async (target: Target, prompt: string, extra: { input?: ReferenceInput; editing?: string; exclude?: string[]; character?: string } = {}) => {
    // The input image of an edit shows the angle already.
    const guide = extra.input || options.refs?.none ? undefined : await writeGuide(config, target, backgroundFor(target));
    const plan = references.resolve(target, { request: options.refs, ...extra, guide });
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

  /** The rate limit that stopped the last provider call of this pipeline. The queue reads it: the steps catch the error and only emit an event. */
  let lastLimit: RateLimitError | undefined;
  const limitHit = (): RateLimitError | undefined => lastLimit;

  /** The time before which no image call starts in any ukiyo process (a quota limit with a reset time). 0 when there is none. */
  const pausedUntil = (): number => limiter.pausedUntil((['account', 'image'] as const).map(pauseName));

  /** With `force`, a file from this run of a queue entry is kept (`forceSince`). Without `force`, a file that exists is kept. */
  const kept = (file: string, force: boolean): boolean => {
    if (!fs.existsSync(file)) return false;
    if (!force) return true;
    return options.forceSince !== undefined && fs.statSync(file).mtimeMs >= options.forceSince;
  };

  const pauseName = (scope: LimitScope) => `${provider.name}-${scope}`;

  const withRetry = async <T>(step: StepName, target: string, fn: () => Promise<T>, uses: 'image' | 'text' = 'image'): Promise<T> => {
    let attempt = 0;
    const scopes: LimitScope[] = uses === 'image' ? ['account', 'image'] : ['account'];
    for (;;) {
      for (const scope of scopes) {
        const limit = limits.get(scope);
        if (limit && (limit.resetsAt ?? 0) > Date.now()) {
          lastLimit = limit;
          throw limit;
        }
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
        lastLimit = error;
        throw error;
      }
    }
  };

  /** The error text for a failed provider call. A rate limit also stops the rest of the step. */
  const failure = (error: unknown): string => {
    const message = error instanceof Error ? error.message : String(error);
    return error instanceof RateLimitError ? `${message} Stopped this step. Run it again after the reset, or add it to the queue with \`ukiyo queue add\`.` : message;
  };

  const copyIn = async (from: string | Buffer, to: string) => {
    fs.mkdirSync(path.dirname(to), { recursive: true });
    await sharp(from).png().toFile(to);
  };

  /** The background a target is generated on and cut from. */
  const backgroundFor = (target: Target): string =>
    target.background ?? (config.cutout.mode === 'chroma' ? config.cutout.chroma : config.styleGuide.canvas.backgroundColor);

  /** The gap between two provider calls (`provider.gapMs`). */
  const pause = async (): Promise<void> => {
    if (config.provider.gapMs > 0) await sleep(config.provider.gapMs);
  };

  /** The atlas frame name of an asset: single and backdrop targets are named by target only. */
  const frameNameOf = (ref: string): string => {
    const [name, asset] = splitRef(ref);
    const owner = byName.get(name);
    return owner ? frameName(owner, asset) : ref;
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

  return { config, manifest, emit, options, groupOf, scaleFor, pick, frameNameOf, byName, backgroundFor, withReferences, withRetry, limitHit, pausedUntil, kept, provider, copyIn, failure, pause, anchorFor, basePivot, baseOf, gridKey, madeKey, settle, references };
}
