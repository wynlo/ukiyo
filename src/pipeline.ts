import type { ResolvedConfig } from './config.js';
import { assetNames, type Manifest } from './manifest.js';
import { removeOutputs, targetStatus, type ReviewStatus, type TargetStatus } from './meta.js';
import { packedFrameNames } from './ops/pack.js';
import { reviewAssets } from './review/apply.js';
import type { ImageProvider } from './providers/index.js';
import { protectApproved } from './approved.js';
import { backupTarget, restoreTarget } from './backup.js';
import { staleFrames } from './stale.js';
import { createCore } from './pipeline/core.js';
import { createLightsSteps } from './pipeline/lights.js';
import { createCutSteps } from './pipeline/cut.js';
import { createSplitSteps } from './pipeline/split.js';
import { createPuppetSteps } from './pipeline/puppet.js';
import { createTileSteps } from './pipeline/tiles.js';
import { createWallSteps } from './pipeline/walls.js';
import { createGenSteps } from './pipeline/gen.js';
import { createPlanSteps } from './pipeline/plan.js';
import { createFinalSteps } from './pipeline/final.js';
import { createPackSteps } from './pipeline/pack.js';
import type { Emit, PipelineOptions } from './pipeline/types.js';

export type { StepName, PipelineEvent, Emit, PlanRow, PipelineOptions } from './pipeline/types.js';

export type Pipeline = ReturnType<typeof createPipeline>;

/** The steps of the art pipeline. Each file in `pipeline/` holds the steps it is named after. */
export function createPipeline(config: ResolvedConfig, manifest: Manifest, emit: Emit, providerOverride?: ImageProvider, options: PipelineOptions = {}) {
  const core = createCore(config, manifest, emit, providerOverride, options);
  const { byName, provider, references, pick, limitHit, pausedUntil } = core;
  const lightsSteps = createLightsSteps(core);
  const cutSteps = createCutSteps(core);
  const splitSteps = createSplitSteps(core, lightsSteps);
  const puppetSteps = createPuppetSteps(core, splitSteps);
  const tileSteps = createTileSteps(core, cutSteps);
  const wallSteps = createWallSteps(core);
  const genSteps = createGenSteps(core, cutSteps, puppetSteps, tileSteps);
  const planSteps = createPlanSteps(core, lightsSteps);
  const finalSteps = createFinalSteps(core, lightsSteps, splitSteps, puppetSteps, tileSteps, wallSteps);
  const packSteps = createPackSteps(core, lightsSteps, tileSteps);
  const { cut } = cutSteps;
  const { gen, importFile, animate, edit } = genSteps;
  const { plan } = planSteps;
  const { finalize, motion } = finalSteps;
  const { sheet, pack } = packSteps;

  // ---- status / redo ---------------------------------------------------------------

  const status = (): TargetStatus[] => {
    const packed = packedFrameNames(config.atlasDir);
    const stale = staleFrames(config, manifest).filter((frame) => frame.reason === 'size');
    return manifest.map((target) => targetStatus(config, target, packed, stale.filter((frame) => frame.target === target.target).map((frame) => frame.asset)));
  };

  const redo = (name: string, asset?: string) => {
    const target = byName.get(name);
    if (!target) throw new Error(`Unknown target "${name}"`);
    // The name becomes a file path, so it is checked before anything is removed.
    if (asset !== undefined && !assetNames(target).includes(asset)) throw new Error(`"${name}" has no asset "${asset}"`);
    if (asset !== undefined && target.compose === 'tileset') throw new Error(`"${name}" is a tileset: its tiles are drawn together. Run \`ukiyo redo ${name}\`.`);
    // Keep a copy first: a failed gen after a redo used to lose the art for good.
    protectApproved(config, target);
    const backup = backupTarget(config, name);
    const removed = removeOutputs(config, target, asset);
    const kept = backup ? `; backup at ${backup} (\`ukiyo restore ${name}\` puts it back)` : '';
    // One image holds every asset of these targets, so a cut of it gives the same art again.
    const shared = asset && (target.compose === 'sheet' || target.compose === 'parts' || (target.compose === 'strip' && asset === target.frames[0]));
    if (asset && target.compose === 'effect') emit({ type: 'warn', step: 'redo', target: name, message: `${asset} is made from the images of the effect, so \`ukiyo cut\` gives the same frame again. For new art, run \`ukiyo gen --force ${name}\`.` });
    if (shared) emit({ type: 'warn', step: 'redo', target: name, message: `${asset} is part of raw.png, so \`ukiyo cut\` gives the same art again. For new art, run \`ukiyo edit ${name} ${asset} "<change>"\` before the redo, or \`ukiyo gen --force ${name}\`.` });
    emit({ type: 'done', step: 'redo', target: name, message: `${removed.length ? `removed ${removed.length} path${removed.length === 1 ? '' : 's'}` : 'nothing to remove'}${kept}` });
  };

  /** Puts back the outputs the last `redo` of the target removed. */
  const restore = (name: string) => {
    if (!byName.has(name)) throw new Error(`Unknown target "${name}"`);
    if (!restoreTarget(config, name)) throw new Error(`No backup for "${name}". A backup is taken by \`ukiyo redo\`.`);
    emit({ type: 'done', step: 'restore', target: name, message: 'restored the outputs from before the last redo' });
  };

  /** Sets the review status of assets. No assets: every asset of the target. */
  const review = (name: string, assets: string[], status: ReviewStatus, note?: string) => {
    const { changed, lines } = reviewAssets(config, manifest, { target: name, assets, status, note });
    emit({ type: 'done', step: 'review', target: name, message: `${changed.length} asset${changed.length === 1 ? '' : 's'} ${status}` });
    for (const line of lines) emit({ type: 'warn', step: 'review', target: name, message: line });
  };

  const all = async (names?: string[]) => {
    await gen(names);
    await cut(names);
    await finalize(names);
    await sheet(names);
    const pending = status().filter((s) => s.review.pending > 0 || s.review.rejected > 0);
    if (pending.length > 0) {
      emit({ type: 'log', message: `Review gate: ${pending.length} target${pending.length === 1 ? '' : 's'} with pending or rejected assets. Run \`ukiyo proof\`.` });
      return;
    }
    await pack();
  };

  return { provider, references, limitHit, pausedUntil, plan, gen, importFile, animate, edit, cut, finalize, motion, sheet, pack, status, redo, restore, review, all, pick };
}
