import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, type ResolvedConfig } from '../config.js';
import { assetNames, loadManifest, type Manifest, type SplitTarget, type Target } from '../manifest.js';
import { metaPath, rawPath, readMeta, stagePath, targetDir, type EffectsReview, type TargetStatus } from '../meta.js';
import type { LightPoint } from '../ops/lights.js';
import { createPipeline } from '../pipeline.js';
import type { ImageProvider } from '../providers/index.js';
import { directRuns, type DirectRun } from '../queue/direct.js';
import { runState, type RunState } from '../queue/run.js';
import { inOrder, needsCut, queuePaths, readQueue, type QueueEntry } from '../queue/store.js';
import { sizeReport } from '../size.js';
import sharp from 'sharp';
import { previewBackground, renderMotion, renderPose, renderStrip } from '../motion/gif.js';
import { finalScene, type SceneArt } from '../motion/scene.js';

export type Project = { config: ResolvedConfig; manifest: Manifest };

const mtime = (file: string): number => {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
};

/** The loaded projects of this process, by config path. An entry is valid while both files keep their change time. */
const opened = new Map<string, { stamp: string; project: Project }>();

/** Loads a project. A large manifest takes 40 ms or more to load, so the result is kept until a file changes. */
export function openProject(configPath: string): Project {
  const known = opened.get(configPath);
  if (known && known.stamp === `${mtime(configPath)}:${mtime(known.project.config.manifestPath)}`) return known.project;
  const config = loadConfig(configPath);
  const project = { config, manifest: loadManifest(config.manifestPath) };
  opened.set(configPath, { stamp: `${mtime(configPath)}:${mtime(config.manifestPath)}`, project });
  return project;
}

/** The quota estimate of a provider takes about 160 ms to read, and each snapshot needs it. One value serves 15 s. */
const quotas = new Map<string, { at: number; value: { used: number; cap: number } | null }>();
function quotaOf(provider: ImageProvider): { used: number; cap: number } | null {
  const known = quotas.get(provider.name);
  if (known && Date.now() - known.at < 15_000) return known.value;
  const value = provider.imageQuota?.() ?? null;
  quotas.set(provider.name, { at: Date.now(), value });
  return value;
}

/** `direct`: the `gen`, `animate` and `edit` commands that run now with no queue entry. */
export type QueueSnapshot = { dir: string; log: string; run: RunState | null; direct: DirectRun[]; entries: QueueEntry[]; needsCut: string[] };

export function queueSnapshot({ config, manifest }: Project): QueueSnapshot {
  const queue = readQueue(config);
  const open = inOrder(queue.entries.filter((e) => e.status === 'queued' || e.status === 'running'));
  // Open entries in run order, then the finished ones, newest first.
  const finished = queue.entries.filter((e) => !open.includes(e)).sort((a, b) => (b.finishedAt ?? b.addedAt).localeCompare(a.finishedAt ?? a.addedAt));
  return { dir: queuePaths(config).dir, log: queuePaths(config).log, run: runState(config), direct: directRuns(config), entries: [...open, ...finished], needsCut: needsCut(config, manifest, queue) };
}

export type TargetRow = {
  target: string;
  group?: string;
  kind: string;
  compose: Target['compose'];
  view?: string;
  status: TargetStatus;
  /** One image of the target for a list: the first final, else the first cut, else the generated image. */
  thumb?: string;
  /** When the generated image was written, epoch ms. Not set before the first generation. */
  generatedAt?: number;
  /** When that image changed, epoch ms. A new value means a new picture. */
  thumbAt?: number;
};

/** When the generated image of a target was written, epoch ms. */
function generatedAt(config: ResolvedConfig, target: Target): { generatedAt?: number } {
  try {
    return { generatedAt: Math.round(fs.statSync(rawPath(config, target.target)).mtimeMs) };
  } catch {
    return {};
  }
}

function thumbOf(config: ResolvedConfig, target: Target): { thumb?: string; thumbAt?: number } {
  const first = assetNames(target)[0];
  const files = [...(first ? [stagePath(config, target.target, 'final', first), stagePath(config, target.target, 'cut', first)] : []), rawPath(config, target.target)];
  for (const file of files) {
    try {
      return { thumb: file, thumbAt: Math.round(fs.statSync(file).mtimeMs) };
    } catch {
      // the next stage
    }
  }
  return {};
}

export type ProjectSnapshot = {
  config: string;
  name: string;
  root: string;
  manifest: string;
  out: string;
  atlas: string;
  provider: string;
  at: string;
  targets: TargetRow[];
  counts: { targets: number; pending: number; rejected: number; approved: number; stale: number };
  queue: QueueSnapshot;
  /** The limiter pause of this provider, epoch ms. 0 when there is none. */
  pausedUntil: number;
  quota: { used: number; cap: number } | null;
};

/** `full: false` leaves out the targets: the quota and the queue only. */
export function projectSnapshot(project: Project, provider?: ImageProvider, full = true): ProjectSnapshot {
  const { config, manifest } = project;
  const pipeline = createPipeline(config, manifest, () => {}, provider);
  const byName = new Map(manifest.map((t) => [t.target, t]));
  const targets = (full ? pipeline.status() : []).map((status): TargetRow => {
    const target = byName.get(status.target)!;
    return { target: target.target, group: target.group, kind: target.kind, compose: target.compose, view: 'view' in target ? (target.view as string | undefined) : undefined, status, ...thumbOf(config, target), ...generatedAt(config, target) };
  });
  const sum = (pick: (row: TargetRow) => number) => targets.reduce((n, row) => n + pick(row), 0);
  return {
    config: config.configPath,
    name: config.project.name,
    root: config.root,
    manifest: config.manifestPath,
    out: config.outDir,
    atlas: config.atlasDir,
    provider: config.provider.name,
    at: new Date().toISOString(),
    targets,
    counts: { targets: targets.length, pending: sum((r) => r.status.review.pending), rejected: sum((r) => r.status.review.rejected), approved: sum((r) => r.status.review.approved), stale: sum((r) => r.status.stale.length) },
    queue: queueSnapshot(project),
    pausedUntil: pipeline.pausedUntil(),
    // A provider that the caller passed is read each time: the checks change its quota between calls.
    quota: provider ? (provider.imageQuota?.() ?? null) : quotaOf(pipeline.provider),
  };
}

const existing = (file: string): string | null => (fs.existsSync(file) ? file : null);

export type TargetDetail = {
  target: Target;
  dir: string;
  raw: string | null;
  motion: string | null;
  sheet: string | null;
  assets: { name: string; cut: string | null; final: string | null; approved: string | null; meta: unknown }[];
  meta: unknown;
  size: ReturnType<typeof sizeReport>;
};

export function targetDetail({ config, manifest }: Project, name: string): TargetDetail {
  const target = manifest.find((t) => t.target === name);
  if (!target) throw new Error(`Unknown target "${name}"`);
  const meta = fs.existsSync(metaPath(config, name)) ? readMeta(config, target) : null;
  const dir = targetDir(config, name);
  return {
    target,
    dir,
    raw: existing(rawPath(config, name)),
    motion: existing(path.join(dir, 'motion.gif')),
    sheet: existing(path.join(dir, 'sheet.png')),
    assets: assetNames(target).map((asset) => ({
      name: asset,
      cut: existing(stagePath(config, name, 'cut', asset)),
      final: existing(stagePath(config, name, 'final', asset)),
      approved: existing(path.join(dir, 'approved', 'final', `${asset}.png`)),
      meta: meta?.assets[asset] ?? null,
    })),
    meta,
    size: sizeReport(config, target),
  };
}

/** One final PNG of a target, for the Stage of the app. */
export type StageFrame = {
  name: string;
  file: string;
  anchor: { x: number; y: number };
  status: string;
  /** The light points of the frame, in px of its PNG. */
  lights?: LightPoint[];
  /** The wind and light review of the asset. */
  effects?: Pick<EffectsReview, 'wind' | 'light' | 'status'>;
  /** The split target that moves the pieces of this asset. */
  split?: string;
};

export type StageData = {
  target: string;
  compose: Target['compose'];
  /** The view of a tileset. */
  view?: string;
  /** `rig`: parts that move by clips. `frames`: one PNG at a time. `tiles`: PNGs that repeat. */
  mode: 'rig' | 'frames' | 'tiles';
  /** The frames are an animation (a strip). */
  animated: boolean;
  /** Frames per second of a strip or an effect, when it sets one. */
  fps?: number;
  /** The style's preview background, as the GIFs use it. */
  background: string;
  /** The key colour of the style. */
  chroma: string;
  rig?: SceneArt<string>;
  /** The light points of a split, in px of the canvas of its parts. */
  lights?: LightPoint[];
  frames: StageFrame[];
  /** Assets with no final yet. */
  missing: string[];
  /** The newest change of the art, epoch ms. */
  at: number;
};

/** The light points with their `flicker`, as `pack` sets it: from the material of the piece, or from `rig.lights`. */
function withFlicker(config: ResolvedConfig, splits: SplitTarget[], points: LightPoint[] | undefined): LightPoint[] | undefined {
  if (!points?.length) return undefined;
  const materials = new Map(splits.flatMap((split) => split.pieces.map((piece) => [piece.id, piece.material ? config.rig?.materials[piece.material] : undefined] as const)));
  return points.map((point) => {
    const flicker = (point.piece ? materials.get(point.piece) : config.rig?.lights)?.flicker;
    return { ...point, ...(flicker ? { flicker } : {}) };
  });
}

/** What the Stage needs to show a target: the files and the same placement data as `motion.gif`. */
export function stageData({ config, manifest }: Project, name: string): StageData {
  const target = manifest.find((t) => t.target === name);
  if (!target) throw new Error(`Unknown target "${name}"`);
  const meta = fs.existsSync(metaPath(config, name)) ? readMeta(config, target) : null;
  const frames: StageFrame[] = [];
  const missing: string[] = [];
  let at = 0;
  for (const asset of assetNames(target)) {
    const file = stagePath(config, name, 'final', asset);
    const info = meta?.assets[asset];
    if (info?.missing) continue;
    try {
      at = Math.max(at, Math.round(fs.statSync(file).mtimeMs));
      const splits = manifest.filter((t): t is SplitTarget => t.compose === 'split' && t.base === `${name}/${asset}`);
      // The pieces of a split carry the lights of its base.
      const fromSplits = splits.flatMap((split) => (fs.existsSync(metaPath(config, split.target)) ? (readMeta(config, split).lights ?? []) : []).filter((light) => (light.from ?? 'base') === 'base'));
      const lights = target.compose === 'effect' || info?.lightReview?.status === 'rejected' ? undefined : withFlicker(config, splits, fromSplits.length ? fromSplits : info?.lights);
      frames.push({
        name: asset,
        file,
        anchor: info?.anchor ?? { x: 0.5, y: 1 },
        status: info?.status ?? 'pending',
        ...(lights ? { lights } : {}),
        ...(info?.effects ? { effects: { wind: info.effects.wind, light: info.effects.light, status: info.effects.status } } : {}),
        ...(splits[0] ? { split: splits[0].target } : {}),
      });
    } catch {
      missing.push(asset);
    }
  }
  const rig = finalScene(config, manifest, target);
  for (const file of rig ? [...Object.values(rig.art.view), ...Object.values(rig.art.side)] : []) at = Math.max(at, Math.round(fs.statSync(file).mtimeMs));
  return {
    target: name,
    compose: target.compose,
    ...(target.compose === 'tileset' ? { view: target.view } : {}),
    mode: rig ? 'rig' : target.compose === 'texture' || target.compose === 'tileset' ? 'tiles' : 'frames',
    animated: target.compose === 'strip' || target.compose === 'effect',
    ...((target.compose === 'strip' || target.compose === 'effect') && target.fps !== undefined ? { fps: target.fps } : {}),
    background: previewBackground(config),
    chroma: config.styleGuide.canvas.backgroundColor,
    ...(rig ? { rig } : {}),
    ...(rig && target.compose === 'split' && meta?.lights?.length ? { lights: withFlicker(config, [target], meta.lights) } : {}),
    frames,
    missing,
    at,
  };
}

export type StageExportOptions = { target: string; format: 'png' | 'gif'; background?: string; clip?: number; ms?: number; frame?: string; fps?: number };
export type StageExport = { name: string; mime: 'image/png' | 'image/gif'; base64: string; width: number; height: number };

/**
 * A PNG or a GIF of what the Stage shows, made by the renderer of `motion.gif`.
 * The export is never larger than the art. The bridge returns the bytes and writes no file.
 */
export async function stageExport(project: Project, { target, format, background, clip, ms = 0, frame, fps }: StageExportOptions): Promise<StageExport> {
  const data = stageData(project, target);
  const fill = background ?? data.background;
  const result = async (name: string, bytes: Buffer): Promise<StageExport> => {
    const { width = 0, height = 0 } = await sharp(bytes).metadata();
    return { name, mime: format === 'png' ? 'image/png' : 'image/gif', base64: bytes.toString('base64'), width, height };
  };
  if (data.rig) {
    if (format === 'png') {
      const pose = await renderPose(data.rig, fill, clip, ms);
      return result(`${target}-${pose.label.replace(/[^\w-]+/g, '-')}.png`, pose.png);
    }
    const made = await renderMotion(data.rig, fill, undefined, clip);
    if (!made) throw new Error(`${target} has no clip and no rest motion, so it has no GIF`);
    return result(`${target}${clip === undefined ? '' : `-${made.labels[0]!.replace(/[^\w-]+/g, '-')}`}.gif`, made.gif);
  }
  if (!data.frames.length) throw new Error(`${target} has no final art yet`);
  if (format === 'gif') {
    if (!data.animated || data.frames.length < 2) throw new Error(`${target} is not a strip or an effect, so it has no GIF`);
    const frames = await Promise.all(
      data.frames.map(async (each) => {
        const { width = 1, height = 1 } = await sharp(each.file).metadata();
        return { file: each.file, label: each.name, width, height, anchor: each.anchor };
      }),
    );
    return result(`${target}.gif`, await renderStrip(frames, fill, fps ?? data.fps ?? 6));
  }
  const found = frame ? data.frames.find((each) => each.name === frame) : data.frames[0];
  if (!found) throw new Error(`${target} has no final art for "${frame}"`);
  const bytes = background ? await sharp(found.file).flatten({ background }).png().toBuffer() : fs.readFileSync(found.file);
  return result(data.frames.length > 1 ? `${target}-${found.name}.png` : `${target}.png`, bytes);
}
