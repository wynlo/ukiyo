/**
 * The approved slot of a target: `<target>/approved/{final,cut,frames}/<asset>.png`
 * and the `approved` record of each asset in meta.json.
 *
 * `raw.png`, `frames/`, `cut/` and `final/` hold the candidate: the art that
 * gen, edit, import, cut and final write, and that the gates and the review
 * judge. The approved slot holds the last art that was approved. It
 * changes only when a candidate is approved:
 *
 * - `protectApproved` copies approved art into the slot before a step
 *   writes a new candidate over it.
 * - `pack` ships the slot while the candidate is pending or rejected.
 * - `settleRejected` puts the slot back into `cut/` and `final/` when a
 *   candidate is rejected, and moves the rejected candidate to `rejected/`.
 *   A regeneration loop that fails every round so leaves the approved art in
 *   place.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ResolvedConfig } from './config.js';
import { assetNames, type Manifest, type Target } from './manifest.js';
import { rawPath, readMeta, stagePath, targetDir, writeMeta, type ApprovedRecord, type AssetMeta, type SplitStale, type TargetMeta } from './meta.js';

export type SlotStage = 'final' | 'cut' | 'frames';

/** First 16 hex digits of a file's SHA-256, or null when the file does not exist. */
export function fileSha(file: string): string | null {
  if (!fs.existsSync(file)) return null;
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 16);
}

export function approvedPath(config: ResolvedConfig, target: string, stage: SlotStage, asset: string): string {
  return path.join(targetDir(config, target), 'approved', stage, `${asset}.png`);
}

export function rejectedPath(config: ResolvedConfig, target: string, stage: SlotStage, asset: string): string {
  return path.join(targetDir(config, target), 'rejected', stage, `${asset}.png`);
}

function candidatePath(config: ResolvedConfig, target: string, stage: SlotStage, asset: string): string {
  return stage === 'frames' ? path.join(targetDir(config, target), 'frames', `${asset}.png`) : stagePath(config, target, stage, asset);
}

/** Copies a file through a temporary file, so a reader never sees half of it. */
function copyAtomic(from: string, to: string): void {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  const tmp = `${to}.${process.pid}.tmp`;
  fs.copyFileSync(from, tmp);
  fs.renameSync(tmp, to);
}

type SlotPath = typeof approvedPath;

/** Copies the edit of a tileset (`frames/edge.png`, and its cut on a side view) from one slot to another. The tiles are made from it. */
function copyEdge(config: ResolvedConfig, target: string, from: SlotPath, to: SlotPath): void {
  // Frame before cut: `cut` treats a frame newer than its cut as new art.
  for (const stage of ['frames', 'cut'] as const) {
    const [source, copy] = [from(config, target, stage, 'edge'), to(config, target, stage, 'edge')];
    if (fs.existsSync(source)) copyAtomic(source, copy);
    else fs.rmSync(copy, { force: true });
  }
}

/** The approved record of an asset, when its slot file is still there. */
export function approvedOf(config: ResolvedConfig, target: string, asset: AssetMeta | undefined): ApprovedRecord | undefined {
  const record = asset?.approved;
  if (!record || !asset) return undefined;
  return fs.existsSync(approvedPath(config, target, 'final', asset.name)) ? record : undefined;
}

/**
 * Copies an approved asset's final (and its cut and frame) into the approved
 * slot, with its frame fields. Does nothing when the asset is not approved,
 * has no final, or the slot holds the same final already. Returns true when
 * the slot changed. Changes `meta`; the caller writes it.
 */
export function snapshotApproved(config: ResolvedConfig, target: Target, meta: TargetMeta, name: string): boolean {
  const asset = meta.assets[name];
  if (!asset || asset.status !== 'approved' || asset.missing) return false;
  const final = stagePath(config, target.target, 'final', name);
  const sha = fileSha(final);
  if (!sha) return false;
  if (asset.approved?.sha256 === sha && fs.existsSync(approvedPath(config, target.target, 'final', name))) {
    const before = JSON.stringify(asset.approved);
    // A record from before the scale was kept.
    if (asset.approved.scale === undefined && meta.finalScale !== undefined) asset.approved.scale = meta.finalScale;
    // A new footprint, direction or origin can leave the pixels as they are.
    if (asset.isoKey !== asset.approved.isoKey) Object.assign(asset.approved, { iso: asset.iso, isoKey: asset.isoKey, anchor: asset.anchor });
    return JSON.stringify(asset.approved) !== before;
  }
  for (const stage of ['cut', 'frames'] as const) {
    const from = candidatePath(config, target.target, stage, name);
    const to = approvedPath(config, target.target, stage, name);
    if (fs.existsSync(from)) copyAtomic(from, to);
    else fs.rmSync(to, { force: true });
  }
  copyAtomic(final, approvedPath(config, target.target, 'final', name));
  if (target.compose === 'tileset') copyEdge(config, target.target, candidatePath, approvedPath);
  asset.approved = {
    sha256: sha,
    at: new Date().toISOString(),
    ...(meta.finalScale !== undefined ? { scale: meta.finalScale } : {}),
    ...(asset.width !== undefined ? { width: asset.width } : {}),
    ...(asset.height !== undefined ? { height: asset.height } : {}),
    ...(asset.content ? { content: asset.content } : {}),
    ...(asset.anchor ? { anchor: asset.anchor } : {}),
    ...(asset.iso ? { iso: asset.iso } : {}),
    ...(asset.isoKey ? { isoKey: asset.isoKey } : {}),
    ...(asset.tint ? { tint: asset.tint } : {}),
    ...(asset.detail !== undefined ? { detail: asset.detail } : {}),
    ...(asset.sourceScale !== undefined ? { sourceScale: asset.sourceScale } : {}),
    ...(asset.part ? { part: asset.part } : {}),
    ...(asset.lights ? { lights: asset.lights } : {}),
    ...(asset.water ? { water: asset.water } : {}),
    ...(asset.builtOn ? { builtOn: asset.builtOn } : {}),
    ...(asset.builtBody ? { builtBody: asset.builtBody } : {}),
    ...(target.compose === 'tileset' && meta.drawnFrom ? { drawnFrom: meta.drawnFrom } : {}),
  };
  return true;
}

/**
 * Takes a snapshot of every approved asset of a target whose slot is missing
 * or older than its final. Run it before any step writes a candidate.
 * Returns the assets whose slot changed.
 */
export function protectApproved(config: ResolvedConfig, target: Target): string[] {
  if (!fs.existsSync(targetDir(config, target.target))) return [];
  const meta = readMeta(config, target);
  const changed = assetNames(target).filter((name) => snapshotApproved(config, target, meta, name));
  if (changed.length > 0) writeMeta(config, meta);
  return changed;
}

/**
 * Puts the approved art of a rejected asset back into `cut/` and `final/`.
 * The rejected candidate moves to `rejected/`. Changes `meta`; the caller
 * writes it. Returns false when the asset has no approved art, or its final
 * is the approved art already.
 */
export function restoreApproved(config: ResolvedConfig, target: Target, meta: TargetMeta, name: string): boolean {
  const asset = meta.assets[name];
  const record = approvedOf(config, target.target, asset);
  if (!asset || !record) return false;
  const final = stagePath(config, target.target, 'final', name);
  const current = fileSha(final);
  // No candidate final (a redo removed it, and gen makes a new one), or the final is the approved art already.
  if (!current || current === record.sha256) return false;
  for (const stage of ['frames', 'cut', 'final'] as const) {
    const file = candidatePath(config, target.target, stage, name);
    if (fs.existsSync(file)) {
      const to = rejectedPath(config, target.target, stage, name);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.renameSync(file, to);
    }
  }
  // Cut before final: `final` treats a cut newer than its final as new art.
  for (const stage of ['frames', 'cut', 'final'] as const) {
    const from = approvedPath(config, target.target, stage, name);
    if (fs.existsSync(from)) copyAtomic(from, candidatePath(config, target.target, stage, name));
  }
  const why = asset.note ? `; candidate rejected: ${asset.note}` : '; candidate rejected';
  const { sha256: _sha, at: _at, scale: _scale, drawnFrom: _drawnFrom, ...fields } = record;
  // The cut is the approved one now. `raw.png` can still hold the rejected art, so `cut` must not take it as new.
  const frame = candidatePath(config, target.target, 'frames', name);
  const cutFrom = fileSha(fs.existsSync(frame) ? frame : rawPath(config, target.target)) ?? undefined;
  meta.assets[name] = {
    ...asset,
    content: undefined,
    iso: undefined,
    isoKey: undefined,
    lights: undefined,
    part: undefined,
    detail: undefined,
    sourceScale: undefined,
    ...fields,
    cutFrom,
    status: 'approved',
    reviewedAt: record.at,
    note: `kept the approved art${why} (rejected/ holds the candidate)`,
  };
  return true;
}

/**
 * Restores the approved art of every rejected asset of a target that has
 * some. Returns the restored assets.
 */
export function settleRejected(config: ResolvedConfig, target: Target): string[] {
  if (!fs.existsSync(targetDir(config, target.target))) return [];
  const meta = readMeta(config, target);
  const restored = assetNames(target).filter((name) => meta.assets[name]?.status === 'rejected' && restoreApproved(config, target, meta, name));
  if (restored.length === 0) return restored;
  if (target.compose === 'tileset') {
    // `final` always makes the tiles again, so the edit they are made from goes back too.
    copyEdge(config, target.target, candidatePath, rejectedPath);
    copyEdge(config, target.target, approvedPath, candidatePath);
    meta.drawnFrom = meta.assets[restored[0]!]!.approved!.drawnFrom;
    // Some tiles are the same in every version. They are the approved art already, so they were not restored above.
    for (const name of assetNames(target)) {
      const asset = meta.assets[name]!;
      if (asset.status === 'rejected' && asset.approved && fileSha(stagePath(config, target.target, 'final', name)) === asset.approved.sha256) meta.assets[name] = { ...asset, status: 'approved', reviewedAt: asset.approved.at };
    }
  }
  if (target.compose === 'effect') {
    // A frame that is the same in both clips was not restored above.
    for (const name of assetNames(target)) {
      const asset = meta.assets[name]!;
      if (asset.status === 'rejected' && asset.approved && fileSha(stagePath(config, target.target, 'final', name)) === asset.approved.sha256) meta.assets[name] = { ...asset, status: 'approved', reviewedAt: asset.approved.at };
    }
    // The loop values and warnings are those of the rejected clip.
    if (meta.effect) meta.effect = { cutFrom: meta.effect.cutFrom, sources: meta.effect.sources };
    meta.warnings = [];
  }
  // The gate judged the candidate. When every asset is back to its approved art, its record no longer applies.
  const back = assetNames(target).every((n) => meta.assets[n]?.missing || (meta.assets[n]?.status === 'approved' && fileSha(stagePath(config, target.target, 'final', n)) === meta.assets[n]?.approved?.sha256));
  if (back) meta.gate = undefined;
  writeMeta(config, meta);
  return restored;
}

/**
 * Marks every split target cut from `ref` (`<target>/<asset>`) as stale after
 * the base final changed to `sha`. A split whose masks were made for `sha`
 * is fresh again. Returns one line per split that changed state.
 */
export function markSplitsStale(config: ResolvedConfig, manifest: Manifest, ref: string, sha: string, previous?: string | null): string[] {
  const lines: string[] = [];
  for (const split of manifest) {
    if (split.compose !== 'split' || split.base !== ref) continue;
    const meta = readMeta(config, split);
    // A split with no record was made for the base before this change.
    if (meta.fitsBase === undefined && previous) meta.fitsBase = previous;
    if (meta.fitsBase === sha) {
      if (!meta.stale) continue;
      delete meta.stale;
      lines.push(`${split.target}: ${ref} is back to the art its masks were made for; no longer stale`);
    } else {
      if (meta.stale?.sha256 === sha) continue;
      meta.stale = { base: ref, sha256: sha, at: new Date().toISOString(), redo: ['masks', 'lights', ...(split.plate ? (['plate'] as const) : [])] };
      meta.plan = { status: 'pending', note: `${ref} changed: redo the masks, light points${split.plate ? ' and plate' : ''}, then review the plan` };
      lines.push(`${split.target} is stale: ${ref} changed. Redo its masks and lights (\`ukiyo plan --relabel ${ref.split('/')[0]}\`)${split.plate ? `, its plate (\`ukiyo gen --force ${split.target}\`)` : ''}, then \`ukiyo final ${split.target}\` and review its plan. \`pack\` does not ship its new outputs until then.`);
    }
    writeMeta(config, meta);
  }
  return lines;
}

/**
 * Records redone work on a stale split. When nothing is left, the split fits
 * its base again. Changes `meta`; the caller writes it.
 */
export function clearStale(meta: TargetMeta, done: SplitStale['redo']): void {
  if (!meta.stale) return;
  meta.stale.redo = meta.stale.redo.filter((r) => !done.includes(r));
  if (meta.stale.redo.length > 0) return;
  meta.fitsBase = meta.stale.sha256;
  delete meta.stale;
}
