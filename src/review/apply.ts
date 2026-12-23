import fs from 'node:fs';
import { clearStale, fileSha, markSplitsStale, protectApproved, settleRejected, snapshotApproved } from '../approved.js';
import type { ResolvedConfig } from '../config.js';
import { assetNames, type Manifest, type Target } from '../manifest.js';
import { blockingGate, readMeta, stagePath, writeMeta, type ReviewStatus } from '../meta.js';

/** The rules of a review. The CLI records every review through this file, by name or by proof number. */

/** A review of assets of one target. No assets: every asset. No note: an approval or a rejection keeps the old note. */
export type AssetsChange = { target: string; assets: string[]; status: ReviewStatus; note?: string };
/** A review of a split target's part plan as a whole. */
export type PlanChange = { target: string; status: ReviewStatus; note?: string };
/** A review of the light points of an asset with no split (`AssetMeta.lightReview`). */
export type LightsChange = { target: string; asset: string; status: ReviewStatus; note?: string };
/** A review of an asset's wind and light classification (`AssetMeta.effects`). A changed `wind` or `light` makes it a hand review. */
export type EffectsChange = { target: string; asset: string; status: ReviewStatus; note?: string; wind?: string[] | 'none'; light?: 'art' | 'none' };

function find(manifest: Manifest, name: string): Target {
  const target = manifest.find((t) => t.target === name);
  if (!target) throw new Error(`Unknown target "${name}"`);
  return target;
}

const clean = (note: string | undefined): string | undefined => note?.trim() || undefined;
const now = (): string => new Date().toISOString();

/** Why the assets cannot be approved, or undefined. */
export function approvalProblem(config: ResolvedConfig, target: Target, assets: string[]): string | undefined {
  if (blockingGate(readMeta(config, target))) return `"${target.target}" failed its gate; fix the art and run \`ukiyo final ${target.target}\` again before approving it.`;
  const none = assets.filter((name) => !fs.existsSync(stagePath(config, target.target, 'final', name)));
  if (none.length) return `"${target.target}" has no final for ${none.map((name) => `"${name}"`).join(', ')}; run \`ukiyo final ${target.target}\` before approving it.`;
  return undefined;
}

/**
 * Sets the review status of assets. Everything is checked before anything is
 * written. Returns the assets, and a line for each side effect.
 */
export function reviewAssets(config: ResolvedConfig, manifest: Manifest, change: AssetsChange): { changed: string[]; lines: string[] } {
  const target = find(manifest, change.target);
  const known = readMeta(config, target);
  const all = assetNames(target).filter((name) => !known.assets[name]?.missing);
  const chosen = change.assets.length ? [...new Set(change.assets)] : all;
  const unknown = chosen.filter((name) => !all.includes(name));
  if (unknown.length) throw new Error(`"${target.target}" has no asset ${unknown.map((name) => `"${name}"`).join(', ')}`);
  // Tiles of two versions do not fit each other.
  if (target.compose === 'tileset' && chosen.length < all.length) throw new Error(`"${target.target}" is a tileset: review all of its tiles together. Leave out the asset names.`);
  // The frames of an effect are one clip.
  if (target.compose === 'effect' && chosen.length < all.length) throw new Error(`"${target.target}" is an effect: review all of its frames together. Leave out the asset names.`);
  if (change.status === 'approved') {
    const problem = approvalProblem(config, target, chosen);
    if (problem) throw new Error(problem);
  }
  // Art that was approved before the approved slot existed gets its copy before its status changes.
  protectApproved(config, target);
  const meta = readMeta(config, target);
  for (const name of chosen) {
    const asset = meta.assets[name]!;
    asset.status = change.status;
    asset.note = change.note === undefined && change.status !== 'pending' ? asset.note : clean(change.note);
    asset.reviewedAt = change.status === 'pending' ? undefined : now();
    // An approved candidate becomes the approved art.
    if (change.status === 'approved') snapshotApproved(config, target, meta, name);
  }
  writeMeta(config, meta);
  return { changed: chosen, lines: change.status === 'rejected' ? settle(config, manifest, target) : [] };
}

/** The wind materials as they are saved. Refuses a material that the rig rules do not list. */
export function windValue(config: ResolvedConfig, wind: string[] | 'none'): string[] | 'none' {
  const list = wind === 'none' ? [] : [...new Set(wind.map((m) => m.trim()).filter(Boolean))].sort();
  const known = config.rig?.wind?.materials.length ? config.rig.wind.materials : Object.keys(config.rig?.materials ?? {});
  const unknown = list.filter((m) => !known.includes(m));
  if (unknown.length) throw new Error(`No wind material ${unknown.map((m) => `"${m}"`).join(', ')} in ukiyo.json. Use ${known.length ? `${known.join(', ')} or none` : 'none'}.`);
  return list.length ? list : 'none';
}

/** A rejected candidate gives way to the approved art. */
function settle(config: ResolvedConfig, manifest: Manifest, target: Target): string[] {
  const lines: string[] = [];
  for (const name of settleRejected(config, target)) {
    lines.push(`${name}: candidate rejected; the approved art is back in final/ (the candidate is in rejected/)`);
    const sha = fileSha(stagePath(config, target.target, 'final', name));
    if (sha) lines.push(...markSplitsStale(config, manifest, `${target.target}/${name}`, sha));
  }
  return lines;
}

export function applyPlanChange(config: ResolvedConfig, manifest: Manifest, change: PlanChange): void {
  const target = find(manifest, change.target);
  if (target.compose !== 'split') throw new Error(`${change.target} is not a split target, so it has no part plan`);
  const meta = readMeta(config, target);
  meta.plan = { status: change.status, note: clean(change.note), reviewedAt: change.status === 'pending' ? undefined : now() };
  // An approved plan was checked on the current base: its masks and lights fit it. A stale plate still needs a new edit.
  if (change.status === 'approved') clearStale(meta, ['masks', 'lights']);
  writeMeta(config, meta);
}

export function applyLightsChange(config: ResolvedConfig, manifest: Manifest, change: LightsChange): void {
  const target = find(manifest, change.target);
  if (target.compose === 'split') throw new Error(`${change.target}: review a split's lights with its plan`);
  const meta = readMeta(config, target);
  const asset = meta.assets[change.asset];
  if (!asset?.lights?.length) throw new Error(`${change.target}/${change.asset} has no light points`);
  asset.lightReview = { status: change.status, note: clean(change.note), reviewedAt: change.status === 'pending' ? undefined : now() };
  writeMeta(config, meta);
}

export function applyEffectsChange(config: ResolvedConfig, manifest: Manifest, change: EffectsChange): void {
  const target = find(manifest, change.target);
  const meta = readMeta(config, target);
  const asset = meta.assets[change.asset];
  if (!asset?.effects) throw new Error(`${change.target}/${change.asset} has no wind and light review; run \`ukiyo plan --score\``);
  const wind = change.wind === undefined ? asset.effects.wind : windValue(config, change.wind);
  const light = change.light ?? asset.effects.light;
  const edited = JSON.stringify(wind) !== JSON.stringify(asset.effects.wind) || light !== asset.effects.light;
  asset.effects = { ...asset.effects, wind, light, ...(edited ? { source: 'hand' as const } : {}), status: change.status, note: clean(change.note), reviewedAt: change.status === 'pending' ? undefined : now() };
  writeMeta(config, meta);
}
