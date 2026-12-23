/**
 * How many px one generated image can give each frame of a target, before
 * any image is generated (`ukiyo size`, `ukiyo gen`).
 *
 * The image provider returns about `provider.limits.maxPixels` px whatever
 * size is asked: a `size` hint only sets the side ratio. A strip of 4 frames
 * in one image gives each frame about a quarter of the width, so its frames
 * can never reach a large `drawn` size, and `final` can only enlarge them.
 * This module estimates the px of each frame from the provider limits, the
 * compose kind, the frame count and the declared aspect, and names the fix
 * when the estimate is under `drawn` x 3.
 */
import type { ResolvedConfig } from './config.js';
import { drawnFloor, isDerived, isRoom, isTileArt, splitRef, type Manifest, type Target } from './manifest.js';
import { declaredAspect } from './ops/aspect.js';
import { OVERLAP } from './ops/texture.js';
import { defaultSize } from './prompt/compose.js';

export type Limits = ResolvedConfig['provider']['limits'];

export type SizeReport = {
  target: string;
  compose: Target['compose'];
  /** Frames (or assets, or parts) in one image. */
  frames: number;
  /** The `size` the request asks for. */
  request: string;
  /** The image the provider returns: the request's side ratio at `maxPixels`. */
  image: { width: number; height: number };
  /** The layout of the frames in the image. */
  grid: { cols: number; rows: number };
  /** Estimated px on the longest side of each frame. */
  framePx: number;
  /** The target's `drawn`, and the px it needs (`drawn` x 3). */
  drawn?: number;
  floor?: number;
  /** False when `framePx` is under `floor`. */
  ok: boolean;
  /** The most frames per image that still reach `floor`, when fewer than `frames`. */
  maxFrames?: number;
  /** The fix, when not `ok`. */
  fix?: string;
};

/** The image the provider returns for a `WxH` request: the same side ratio (at most `maxAspect`), at `maxPixels`. */
export function outputSize(limits: Limits, request: string): { width: number; height: number } {
  const [w, h] = request.split('x').map(Number) as [number, number];
  const ratio = Math.min(limits.maxAspect, Math.max(1 / limits.maxAspect, w > 0 && h > 0 ? w / h : 1));
  return { width: Math.round(Math.sqrt(limits.maxPixels * ratio)), height: Math.round(Math.sqrt(limits.maxPixels / ratio)) };
}

/**
 * Estimated px on the longest side of art of side ratio `aspect` (width:height)
 * in one cell of `cellW` x `cellH` px. The art box fits the cell at
 * `cellFill`, and covers at most `fill` of the cell by area.
 */
export function cellPx(limits: Limits, cellW: number, cellH: number, aspect = 1): number {
  const long = Math.max(aspect, 1 / aspect);
  const boxW = Math.min(cellW, cellH * aspect) * limits.cellFill;
  const boxH = Math.min(cellH, cellW / aspect) * limits.cellFill;
  const byArea = limits.fill * Math.sqrt(cellW * cellH * long);
  return Math.floor(Math.min(Math.max(boxW, boxH), byArea));
}

/** The best grid for `n` frames in one image, and the px each frame gets. A strip is always one row. */
function layout(limits: Limits, image: { width: number; height: number }, n: number, aspect: number, row: boolean): { cols: number; rows: number; px: number } {
  let best = { cols: n, rows: 1, px: cellPx(limits, image.width / n, image.height, aspect) };
  if (row) return best;
  for (let cols = 1; cols <= n; cols += 1) {
    const rows = Math.ceil(n / cols);
    const px = cellPx(limits, image.width / cols, image.height / rows, aspect);
    if (px > best.px) best = { cols, rows, px };
  }
  return best;
}

/** The frame count of one image of a target: 1 for a single or a backdrop. */
function frameCount(target: Target): number {
  switch (target.compose) {
    case 'sheet':
      return target.assets.length;
    case 'strip':
      return target.frames.length;
    case 'effect':
      return target.frames;
    case 'parts':
      return target.parts.length;
    default:
      return 1;
  }
}

/** The request size for `n` frames: a strip of more than 3 frames asks for a wide image, as `defaultSize` does. */
function requestFor(target: Target, n: number): string {
  if (target.compose === 'strip' && !target.size) return n > 3 ? '1536x1024' : '1024x1024';
  return defaultSize(target);
}

/** Estimated px per frame for a target, with `n` frames in one image. */
function estimate(config: ResolvedConfig, target: Target, n: number): { request: string; image: { width: number; height: number }; cols: number; rows: number; px: number } {
  const limits = config.provider.limits;
  const request = requestFor(target, n);
  const image = outputSize(limits, request);
  if (target.compose === 'backdrop' && !isRoom(target)) return { request, image, cols: 1, rows: 1, px: Math.max(image.width, image.height) };
  // The opposite edges of a texture are laid over each other.
  if (target.compose === 'texture') return { request, image, cols: 1, rows: 1, px: Math.floor(Math.min(image.width, image.height) * (1 - OVERLAP)) };
  const aspect = declaredAspect(config, target)?.ratio ?? 1;
  return { request, image, ...layout(limits, image, n, aspect, target.compose === 'strip' || target.compose === 'effect') };
}

/**
 * The size report of a target, or null for a `layer`, `split` or `puppet` target: those
 * are edits of their base and take its scale. Null for a `tileset` and an `iso-wall` too: they have the px of their sources.
 */
export function sizeReport(config: ResolvedConfig, target: Target): SizeReport | null {
  if (isDerived(target) || target.compose === 'tileset' || target.compose === 'iso-wall') return null;
  const frames = frameCount(target);
  const now = estimate(config, target, frames);
  const floor = drawnFloor(target);
  const report: SizeReport = {
    target: target.target,
    compose: target.compose,
    frames,
    request: now.request,
    image: now.image,
    grid: { cols: now.cols, rows: now.rows },
    framePx: now.px,
    ...(target.drawn !== undefined ? { drawn: target.drawn, floor } : {}),
    ok: floor === undefined || now.px >= floor,
  };
  if (report.ok || floor === undefined) return report;
  const each = target.compose === 'sheet' ? 'asset' : target.compose === 'parts' ? 'part' : 'frame';
  let fewer = 0;
  for (let k = frames - 1; k >= 1; k -= 1) {
    if (estimate(config, target, k).px >= floor) {
      fewer = k;
      break;
    }
  }
  const need = `drawn ${target.drawn} CSS px needs ${floor} px, one image gives each ${each} about ${now.px} px`;
  if (fewer > 0) {
    report.maxFrames = fewer;
    report.fix = `${need}. Split it into targets of at most ${fewer} ${each}${fewer === 1 ? '' : 's'} each.`;
  } else {
    const most = target.compose === 'backdrop' || isTileArt(target) ? now.px : estimate(config, { ...target, compose: 'single', size: target.size } as Target, 1).px;
    report.fix =
      target.compose === 'backdrop'
        ? `${need}. That is above the provider cap: draw it as a nine-slice or as tiles, split it into several targets, or lower drawn.`
        : target.compose === 'texture'
          ? `${need}. That is above the provider cap: let the texture repeat more often, and lower drawn.`
          : `${need}, and one ${each} alone in an image gets about ${most} px. That is above the provider cap: draw it as a nine-slice or as tiles, split it into several targets, or lower drawn.`;
  }
  return report;
}

/** One line for `ukiyo size`. */
export function sizeLine(report: SizeReport): string {
  const head = `${report.target} (${report.compose}, ${report.frames} in ${report.grid.cols}x${report.grid.rows}, ${report.image.width}x${report.image.height}): about ${report.framePx} px per ${report.compose === 'sheet' ? 'asset' : report.compose === 'parts' ? 'part' : 'frame'}`;
  if (report.floor === undefined) return `${head}, no drawn. Most drawn: ${Math.floor(report.framePx / 3)} CSS px.`;
  return report.ok ? `${head}, needs ${report.floor} px (drawn ${report.drawn}). OK.` : `${head}. TOO SMALL: ${report.fix}`;
}

/** The size reports of the layers drawn on a base target: their `drawn` floors. */
export function layerFloors(manifest: Manifest, base: string): { layer: string; id: string; asset: string; floor: number }[] {
  const out: { layer: string; id: string; asset: string; floor: number }[] = [];
  for (const target of manifest) {
    if (target.compose !== 'layer') continue;
    const floor = drawnFloor(target);
    if (floor === undefined) continue;
    for (const layer of target.layers) {
      const [name, asset] = splitRef(layer.base ?? target.base);
      if (name === base) out.push({ layer: target.target, id: layer.id, asset, floor });
    }
  }
  return out;
}
