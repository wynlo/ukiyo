import type { Box } from '../meta.js';
import { colorDistance, estimateBackground, luminance, type Raster, type Rgb } from './raster.js';

/**
 * Component detection: foreground mask by colour distance from the
 * estimated background plus a dark-line check, 4-connected components, box
 * merge by gap. Boxes are clustered into rows for reading order, because a
 * plain (y, x) sort mis-orders a grid whose cells sit at slightly different
 * heights.
 */

export type DetectOptions = {
  threshold: number;
  minArea: number;
  mergeGap: number;
  /** When set, the mask is "distance from this colour", not from the estimate. */
  background?: Rgb;
};

export type Component = Box & { area: number };

export function buildForegroundMask(raster: Raster, threshold: number, background: Rgb): Uint8Array {
  const { width, height, data } = raster;
  const mask = new Uint8Array(width * height);
  const backgroundIsLight = luminance(background.r, background.g, background.b) > 180;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      const r = data[i] ?? 255;
      const g = data[i + 1] ?? 255;
      const b = data[i + 2] ?? 255;
      const a = data[i + 3] ?? 255;
      if (a < 24) {
        continue;
      }
      const distance = colorDistance(r, g, b, background.r, background.g, background.b);
      const darkLine = backgroundIsLight && luminance(r, g, b) < 150 && distance > Math.max(12, threshold * 0.35);
      if (distance > threshold || darkLine) {
        mask[y * width + x] = 1;
      }
    }
  }
  return mask;
}

export function findComponents(mask: Uint8Array, width: number, height: number, minArea: number): Component[] {
  const visited = new Uint8Array(mask.length);
  const queue: number[] = [];
  const boxes: Component[] = [];
  for (let start = 0; start < mask.length; start += 1) {
    if (!mask[start] || visited[start]) continue;
    visited[start] = 1;
    queue.length = 0;
    queue.push(start);
    let minX = width;
    let minY = height;
    let maxX = 0;
    let maxY = 0;
    let area = 0;
    for (let cursor = 0; cursor < queue.length; cursor += 1) {
      const index = queue[cursor] ?? 0;
      const x = index % width;
      const y = Math.floor(index / width);
      area += 1;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
      const neighbours = [index - 1, index + 1, index - width, index + width];
      for (const n of neighbours) {
        if (n < 0 || n >= mask.length || visited[n] || !mask[n]) continue;
        if (Math.abs((n % width) - x) > 1) continue;
        visited[n] = 1;
        queue.push(n);
      }
    }
    if (area >= minArea) {
      boxes.push({ x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1, area });
    }
  }
  return boxes;
}

function touch(a: Box, b: Box, gap: number): boolean {
  return a.x <= b.x + b.width + gap && a.x + a.width + gap >= b.x && a.y <= b.y + b.height + gap && a.y + a.height + gap >= b.y;
}

/** A box at most this share of its neighbour's area is a fragment of it, and merges. */
const fragmentShare = 0.15;

export function mergeBoxes(boxes: Component[], gap: number): Component[] {
  const merged = [...boxes];
  let changed = true;
  while (changed) {
    changed = false;
    outer: for (let a = 0; a < merged.length; a += 1) {
      for (let b = a + 1; b < merged.length; b += 1) {
        const first = merged[a];
        const second = merged[b];
        if (!first || !second || !touch(first, second, gap)) continue;
        // Two big boxes that overlap are two sprites side by side (diagonal swords, a hat brim over a
        // torso). Only a small box (a detached tip or highlight) joins the box it touches.
        if (Math.min(first.area, second.area) > Math.max(first.area, second.area) * fragmentShare) continue;
        const x = Math.min(first.x, second.x);
        const y = Math.min(first.y, second.y);
        const x2 = Math.max(first.x + first.width, second.x + second.width);
        const y2 = Math.max(first.y + first.height, second.y + second.height);
        merged[a] = { x, y, width: x2 - x, height: y2 - y, area: first.area + second.area };
        merged.splice(b, 1);
        changed = true;
        break outer;
      }
    }
  }
  return merged;
}

/** Reading order: cluster into rows by centre y, then left to right. */
export function readingOrder(boxes: Component[]): Component[] {
  if (boxes.length === 0) return [];
  const avgHeight = boxes.reduce((sum, b) => sum + b.height, 0) / boxes.length;
  const rows: Component[][] = [];
  const sorted = [...boxes].sort((a, b) => a.y + a.height / 2 - (b.y + b.height / 2));
  for (const box of sorted) {
    const cy = box.y + box.height / 2;
    const row = rows.find((r) => {
      const rcy = r.reduce((sum, b) => sum + b.y + b.height / 2, 0) / r.length;
      return Math.abs(rcy - cy) < avgHeight * 0.5;
    });
    if (row) row.push(box);
    else rows.push([box]);
  }
  rows.sort((a, b) => a[0]!.y - b[0]!.y);
  return rows.flatMap((row) => row.sort((a, b) => a.x - b.x));
}

/** Drop tiny specks relative to the largest component (dust, stray dots). */
export function dropSpecks(boxes: Component[], ratio = 0.02): Component[] {
  const largest = Math.max(0, ...boxes.map((b) => b.area));
  return boxes.filter((b) => b.area >= largest * ratio);
}

export function detectComponents(raster: Raster, options: DetectOptions): { boxes: Component[]; mask: Uint8Array; background: Rgb } {
  const background = options.background ?? estimateBackground(raster);
  const mask = buildForegroundMask(raster, options.threshold, background);
  const boxes = readingOrder(dropSpecks(mergeBoxes(findComponents(mask, raster.width, raster.height, options.minArea), options.mergeGap)));
  return { boxes, mask, background };
}

/** Shrink `box` to the mask pixels inside it. Undefined when it holds none. */
function tighten(mask: Uint8Array, width: number, box: Box): Component | undefined {
  let minX = box.x + box.width;
  let minY = box.y + box.height;
  let maxX = -1;
  let maxY = -1;
  let area = 0;
  for (let y = box.y; y < box.y + box.height; y += 1) {
    for (let x = box.x; x < box.x + box.width; x += 1) {
      if (!mask[y * width + x]) continue;
      area += 1;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
  }
  if (area === 0) return undefined;
  return { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1, area };
}

/**
 * Split one box holding several sprites at the column with the fewest
 * foreground pixels, ignoring the outer tenth on each side so a thin tip is
 * not cut off. Two touching sticker rims meet in a column a few pixels tall;
 * the midpoint of the box can land anywhere inside a sprite.
 */
function splitAtValley(mask: Uint8Array, width: number, box: Component): [Component, Component] {
  const fill = new Uint32Array(box.width);
  for (let y = box.y; y < box.y + box.height; y += 1) {
    for (let c = 0; c < box.width; c += 1) fill[c] = fill[c]! + mask[y * width + box.x + c]!;
  }
  const margin = Math.max(1, Math.floor(box.width * 0.1));
  const mid = box.width / 2;
  let best = margin;
  for (let c = margin + 1; c < box.width - margin; c += 1) {
    if (fill[c]! < fill[best]! || (fill[c] === fill[best] && Math.abs(c - mid) < Math.abs(best - mid))) best = c;
  }
  const left = { x: box.x, y: box.y, width: best, height: box.height, area: 0 };
  const right = { x: box.x + best, y: box.y, width: box.width - best, height: box.height, area: 0 };
  return [tighten(mask, width, left) ?? left, tighten(mask, width, right) ?? right];
}

/**
 * Force exactly `count` boxes by merging the closest pairs (too many) or
 * splitting the widest box at its emptiest column (too few). Used for strips
 * and sheets, whose count is known. Returns the boxes and a warning when it
 * had to intervene.
 */
export function coerceCount(boxes: Component[], count: number, mask: Uint8Array, rasterWidth: number): { boxes: Component[]; warning?: string } {
  if (boxes.length === count) return { boxes };
  let working = [...boxes];
  if (working.length > count) {
    while (working.length > count) {
      // The distance between two boxes, so the end of one row is not close to the start of the next.
      let bestGap = Number.POSITIVE_INFINITY;
      let first = 0;
      let second = 1;
      for (let i = 0; i < working.length; i += 1) {
        for (let j = i + 1; j < working.length; j += 1) {
          const [a, b] = [working[i]!, working[j]!];
          const dx = Math.max(0, b.x - (a.x + a.width), a.x - (b.x + b.width));
          const dy = Math.max(0, b.y - (a.y + a.height), a.y - (b.y + b.height));
          const gap = Math.hypot(dx, dy);
          if (gap < bestGap) [bestGap, first, second] = [gap, i, j];
        }
      }
      const a = working[first]!;
      const b = working[second]!;
      const x = Math.min(a.x, b.x);
      const y = Math.min(a.y, b.y);
      const x2 = Math.max(a.x + a.width, b.x + b.width);
      const y2 = Math.max(a.y + a.height, b.y + b.height);
      working.splice(second, 1);
      working[first] = { x, y, width: x2 - x, height: y2 - y, area: a.area + b.area };
      working = readingOrder(working);
    }
    return { boxes: working, warning: `Detected ${boxes.length} components, expected ${count}; merged the closest ones.` };
  }
  if (working.length === 0) throw new Error(`No sprites found, expected ${count}. The image is empty, or \`cutout.detectThreshold\` is too high.`);
  while (working.length < count) {
    let widest = 0;
    for (let i = 1; i < working.length; i += 1) {
      if (working[i]!.width > working[widest]!.width) widest = i;
    }
    working.splice(widest, 1, ...splitAtValley(mask, rasterWidth, working[widest]!));
  }
  return { boxes: working, warning: `Detected ${boxes.length} components, expected ${count}; split the widest ones.` };
}

/**
 * Clears connected regions (alpha above 24) that touch the edge of the raster,
 * except the largest region. Used on a padded crop of one sprite: its own art
 * never reaches the edge, a neighbour reaching into the box does.
 */
export function dropEdgeRegions(raster: Raster): void {
  const { width, height, data } = raster;
  const mask = new Uint8Array(width * height);
  for (let p = 0; p < mask.length; p += 1) if ((data[p * 4 + 3] ?? 0) > 24) mask[p] = 1;
  const label = new Int32Array(mask.length).fill(-1);
  const regions: { size: number; edge: boolean }[] = [];
  const queue: number[] = [];
  for (let start = 0; start < mask.length; start += 1) {
    if (!mask[start] || label[start] !== -1) continue;
    const id = regions.length;
    const region = { size: 0, edge: false };
    regions.push(region);
    label[start] = id;
    queue.length = 0;
    queue.push(start);
    for (let cursor = 0; cursor < queue.length; cursor += 1) {
      const p = queue[cursor]!;
      const x = p % width;
      const y = (p - x) / width;
      region.size += 1;
      if (x === 0 || y === 0 || x === width - 1 || y === height - 1) region.edge = true;
      for (const n of [x > 0 ? p - 1 : -1, x < width - 1 ? p + 1 : -1, p - width, p + width]) {
        if (n < 0 || n >= mask.length || !mask[n] || label[n] !== -1) continue;
        label[n] = id;
        queue.push(n);
      }
    }
  }
  if (regions.length < 2) return;
  const largest = regions.reduce((best, r, i) => (r.size > regions[best]!.size ? i : best), 0);
  for (let p = 0; p < label.length; p += 1) {
    const id = label[p]!;
    if (id < 0 || id === largest || !regions[id]!.edge) continue;
    data[p * 4 + 3] = 0;
  }
}
