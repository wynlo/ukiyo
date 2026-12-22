import sharp from 'sharp';
import { toSharp, type Raster } from './raster.js';

/**
 * Seamless textures. The model draws one material; this file makes its
 * opposite edges match. The result repeats exactly, whatever the model drew.
 */

/** The usual share of the generated image that the two edges overlap by. The tile is smaller than the image by this share. */
export const OVERLAP = 1 / 8;

/** A seam score over this is reported: the join is likely to show. */
export const SEAM_LIMIT = 2;

export const smoothstep = (from: number, to: number, value: number): number => {
  const t = Math.min(1, Math.max(0, (value - from) / (to - from)));
  return t * t * (3 - 2 * t);
};

export const emptyRaster = (width: number, height: number): Raster => ({ data: Buffer.alloc(width * height * 4), width, height, channels: 4 });

const mod = (value: number, size: number): number => ((value % size) + size) % size;

/** Writes `a` mixed with `b` (`t` of it) to a pixel of `out`. Colours are weighted by alpha, so a transparent pixel adds none. */
export function mixPixel(out: Raster, o: number, a: Raster, i: number, b: Raster, j: number, t: number): void {
  if (t <= 0 || t >= 1) {
    const [from, at] = t <= 0 ? [a, i] : [b, j];
    for (let c = 0; c < 4; c += 1) out.data[o + c] = from.data[at + c]!;
    return;
  }
  const wa = a.data[i + 3]! * (1 - t);
  const wb = b.data[j + 3]! * t;
  const alpha = wa + wb;
  for (let c = 0; c < 3; c += 1) out.data[o + c] = alpha > 0 ? Math.round((a.data[i + c]! * wa + b.data[j + c]! * wb) / alpha) : 0;
  out.data[o + 3] = Math.round(alpha);
}

function transpose(source: Raster): Raster {
  const out = emptyRaster(source.height, source.width);
  for (let y = 0; y < source.height; y += 1) for (let x = 0; x < source.width; x += 1) source.data.copy(out.data, (x * out.width + y) * 4, (y * source.width + x) * 4, (y * source.width + x) * 4 + 4);
  return out;
}

/** The centre square of an image, with no transparency. */
export async function squareOf(source: Raster): Promise<Raster> {
  const size = Math.min(source.width, source.height);
  const left = Math.floor((source.width - size) / 2);
  const top = Math.floor((source.height - size) / 2);
  const out = emptyRaster(size, size);
  for (let y = 0; y < size; y += 1) source.data.copy(out.data, y * size * 4, ((y + top) * source.width + left) * 4, ((y + top) * source.width + left + size) * 4);
  for (let i = 3; i < out.data.length; i += 4) out.data[i] = 255;
  return out;
}

/**
 * Removes slow brightness and colour changes (a corner lit more than another
 * one). They repeat with the tile and show as a grid on a large area.
 * `amount` 0 keeps the image, 1 removes all of them.
 */
export async function flattenLight(source: Raster, amount: number): Promise<Raster> {
  if (amount <= 0) return source;
  const { width, height } = source;
  const small = await toSharp(source).removeAlpha().resize(64, 64, { fit: 'fill' }).blur(10).png().toBuffer();
  const low = await sharp(small).resize(width, height, { fit: 'fill', kernel: 'cubic' }).removeAlpha().raw().toBuffer();
  const mean = [0, 0, 0];
  for (let i = 0; i < low.length; i += 1) mean[i % 3]! += low[i]! / (width * height);
  const out = emptyRaster(width, height);
  for (let p = 0; p < width * height; p += 1) {
    for (let c = 0; c < 3; c += 1) out.data[p * 4 + c] = Math.min(255, Math.max(0, Math.round(source.data[p * 4 + c]! - (low[p * 3 + c]! - mean[c]!) * amount)));
    out.data[p * 4 + 3] = source.data[p * 4 + 3]!;
  }
  return out;
}

const distance = (a: Raster, i: number, b: Raster, j: number): number => Math.hypot(a.data[i]! - b.data[j]!, a.data[i + 1]! - b.data[j + 1]!, a.data[i + 2]! - b.data[j + 2]!);

/**
 * The cheapest path down a cost grid. It moves at most one column per row.
 * `start`: the path begins at this column and ends within one column of it, so
 * it also joins itself from the last row to the first.
 */
function cheapestPath(cost: Float64Array, columns: number, rows: number, start?: number): { path: number[]; total: number } {
  const sum = new Float64Array(columns * rows).fill(Infinity);
  for (let x = 0; x < columns; x += 1) if (start === undefined || x === start) sum[x] = cost[x]!;
  for (let y = 1; y < rows; y += 1) {
    for (let x = 0; x < columns; x += 1) {
      const up = (y - 1) * columns + x;
      const best = Math.min(sum[up]!, x > 0 ? sum[up - 1]! : Infinity, x < columns - 1 ? sum[up + 1]! : Infinity);
      sum[y * columns + x] = best + cost[y * columns + x]!;
    }
  }
  let at = -1;
  for (let x = 0; x < columns; x += 1) {
    if (start !== undefined && Math.abs(x - start) > 1) continue;
    if (at < 0 || sum[(rows - 1) * columns + x]! < sum[(rows - 1) * columns + at]!) at = x;
  }
  const total = sum[(rows - 1) * columns + at]!;
  const path = new Array<number>(rows);
  for (let y = rows - 1; y >= 0; y -= 1) {
    path[y] = at;
    if (y === 0) break;
    const up = (y - 1) * columns;
    let next = at;
    for (const x of [at - 1, at + 1]) if (x >= 0 && x < columns && sum[up + x]! < sum[up + next]!) next = x;
    at = next;
  }
  return { path, total };
}

/** The overlaps `bestOverlap` tries, as shares of the image. A wide range would stretch the texture. */
const OVERLAPS = { from: 0.04, to: 0.22 } as const;
/** Another overlap than `OVERLAP` is used when the edges differ by less than this share of the usual difference, and of the difference at a smaller overlap. */
const BETTER = 0.5;

/**
 * The overlap, in px, at which the left and right edges match best. A regular
 * pattern, such as bricks, only continues when the tile holds whole bricks.
 * An irregular material matches a little better the smaller the overlap is, but
 * has no overlap that is much better than a smaller one. It keeps `OVERLAP`.
 */
async function bestOverlap(source: Raster): Promise<number> {
  const usual = Math.max(8, Math.round(source.width * OVERLAP));
  const [width, height] = [256, 128];
  const small: Raster = { data: await toSharp(source).ensureAlpha().resize(width, height, { fit: 'fill' }).raw().toBuffer(), width, height, channels: 4 };
  const difference = (overlap: number): number => {
    let sum = 0;
    for (let y = 0; y < height; y += 1) for (let x = 0; x < overlap; x += 1) sum += distance(small, (y * width + x) * 4, small, (y * width + width - overlap + x) * 4);
    return sum / (overlap * height);
  };
  let best = Math.round(width * OVERLAP);
  const limit = difference(best) * BETTER;
  let least = limit;
  let highest = 0;
  for (let overlap = 3; overlap <= width * OVERLAPS.to; overlap += 1) {
    const value = difference(overlap);
    if (overlap >= width * OVERLAPS.from && value < least && value < highest * BETTER) [best, least] = [overlap, value];
    highest = Math.max(highest, value);
  }
  return least < limit ? Math.max(8, Math.round((best * source.width) / width)) : usual;
}

/**
 * Joins the left and right edges: the last columns are laid over the first
 * ones and cut along the path where the two differ least. The result is
 * narrower by the overlap. `closed`: the path also joins from the last row to
 * the first, which keeps a top-bottom join that is there already.
 */
function joinSides(source: Raster, closed: boolean, overlap: number): { raster: Raster; seam: number } {
  const { width, height } = source;
  const feather = Math.max(1, Math.round(overlap / 24));
  const size = width - overlap;
  // The path stays clear of both ends of the overlap, so the feather fits.
  const margin = feather + 1;
  const columns = overlap - margin * 2;
  const cost = new Float64Array(columns * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < columns; x += 1) cost[y * columns + x] = distance(source, (y * width + x + margin) * 4, source, (y * width + size + x + margin) * 4) ** 2;
  }
  let best = cheapestPath(cost, columns, height);
  if (closed) {
    const starts = Array.from({ length: 16 }, (_, i) => Math.round((i * (columns - 1)) / 15));
    best = [...new Set([best.path[0]!, ...starts])].map((start) => cheapestPath(cost, columns, height, start)).reduce((a, b) => (b.total < a.total ? b : a));
  }
  const raster = emptyRaster(size, height);
  for (let y = 0; y < height; y += 1) {
    const cut = best.path[y]! + margin;
    for (let x = 0; x < size; x += 1) {
      const own = (y * width + x) * 4;
      const over = (y * width + size + x) * 4;
      mixPixel(raster, (y * size + x) * 4, source, x < overlap ? over : own, source, own, x < overlap ? smoothstep(-feather, feather, x - cut) : 1);
    }
  }
  // The difference along the cut, against the usual difference over the same distance inside the image.
  let along = 0;
  for (let y = 0; y < height; y += 1) along += Math.sqrt(cost[y * columns + best.path[y]!]!) / height;
  let usual = 0;
  let count = 0;
  const step = feather * 2;
  for (let y = 0; y < height; y += 7) for (let x = 0; x + step < width; x += 7, count += 1) usual += distance(source, (y * width + x) * 4, source, (y * width + x + step) * 4);
  return { raster, seam: along / Math.max(1, usual / count) };
}

/** Makes an image repeat in both directions. `seam` is how much the worst join shows: about 1 is the texture's own variation. */
export async function makeSeamless(source: Raster, flatten: number): Promise<{ raster: Raster; seam: number }> {
  const flat = await flattenLight(await squareOf(source), flatten);
  const across = await bestOverlap(flat);
  const sides = joinSides(flat, false, across);
  const turned = transpose(sides.raster);
  const down = await bestOverlap(turned);
  const ends = joinSides(turned, true, down);
  const joined = transpose(ends.raster);
  const seam = Math.max(sides.seam, ends.seam);
  // The usual size, with the joins at the usual place, whatever the overlaps were.
  const usual = Math.max(8, Math.round(flat.width * OVERLAP));
  const size = flat.width - usual;
  if (across === usual && down === usual) return { raster: joined, seam };
  const place = (overlap: number): number => Math.round((usual - (overlap * size) / (flat.width - overlap)) / 2);
  return { raster: roll(await resizeWrapped(joined, size), place(across), place(down)), seam };
}

/** Resizes a texture that repeats. The neighbours of the edges are the opposite edges, so it still repeats. */
export async function resizeWrapped(source: Raster, size: number): Promise<Raster> {
  if (source.width === size && source.height === size) return source;
  const around = emptyRaster(source.width * 3, source.height * 3);
  const row = source.width * 4;
  for (let y = 0; y < around.height; y += 1) for (let k = 0; k < 3; k += 1) source.data.copy(around.data, y * row * 3 + k * row, (y % source.height) * row, ((y % source.height) + 1) * row);
  // Two pipelines: sharp may move an extract before the resize of the same one.
  const large = await toSharp(around).resize(size * 3, size * 3, { fit: 'fill', kernel: 'lanczos3' }).raw().toBuffer();
  const data = await sharp(large, { raw: { width: size * 3, height: size * 3, channels: 4 } }).extract({ left: size, top: size, width: size, height: size }).raw().toBuffer();
  return { data: Buffer.from(data), width: size, height: size, channels: 4 };
}

/** The step across the edges of a repeated image, against the steps between neighbours inside it. About 1 when it repeats. */
export function edgeStep(source: Raster): number {
  const { width, height } = source;
  const at = (x: number, y: number) => (y * width + x) * 4;
  let across = 0;
  let inside = 0;
  for (let y = 0; y < height; y += 1) {
    across += distance(source, at(width - 1, y), source, at(0, y)) / height;
    for (let x = 1; x < width; x += 1) inside += distance(source, at(x - 1, y), source, at(x, y)) / (height * (width - 1));
  }
  let down = 0;
  let within = 0;
  for (let x = 0; x < width; x += 1) {
    down += distance(source, at(x, height - 1), source, at(x, 0)) / width;
    for (let y = 1; y < height; y += 1) within += distance(source, at(x, y - 1), source, at(x, y)) / (width * (height - 1));
  }
  return Math.max(across / Math.max(0.5, inside), down / Math.max(0.5, within));
}

/** Moves a repeated image by `dx`, `dy`. What leaves on one side comes in on the other. */
export function roll(source: Raster, dx: number, dy: number): Raster {
  const { width, height } = source;
  const out = emptyRaster(width, height);
  for (let y = 0; y < height; y += 1) {
    const from = mod(y - dy, height);
    for (let x = 0; x < width; x += 1) {
      const i = (from * width + mod(x - dx, width)) * 4;
      source.data.copy(out.data, (y * width + x) * 4, i, i + 4);
    }
  }
  return out;
}

/** The px the joins are moved by, so that they cross at the centre of the image. */
const toCentre = (size: number): number => {
  // `joinSides` cuts inside the first `overlap` px. The image was larger than the tile by that overlap.
  const overlap = (size * OVERLAP) / (1 - OVERLAP);
  return Math.round(size / 2 - overlap / 2);
};

/** The image to send for a repair: the texture with its two joins as a cross at the centre. */
export function repairInput(tile: Raster): Raster {
  return roll(tile, toCentre(tile.width), toCentre(tile.width));
}

/**
 * Takes the centre cross of an edit of `repairInput` back into the texture.
 * The cross fades out before the image border, so the texture still repeats.
 */
export async function applyRepair(tile: Raster, edit: Raster): Promise<Raster> {
  const size = tile.width;
  const moved = repairInput(tile);
  const resized = await toSharp(await squareOf(edit)).resize(size, size, { fit: 'fill' }).raw().toBuffer();
  const drawn: Raster = { data: Buffer.from(resized), width: size, height: size, channels: 4 };
  // The edit may be a little lighter or darker as a whole.
  for (let c = 0; c < 3; c += 1) {
    let shift = 0;
    for (let i = c; i < drawn.data.length; i += 4) shift += (moved.data[i]! - drawn.data[i]!) / (size * size);
    for (let i = c; i < drawn.data.length; i += 4) drawn.data[i] = Math.min(255, Math.max(0, Math.round(drawn.data[i]! + shift)));
  }
  const half = (size * OVERLAP) / (1 - OVERLAP) / 2;
  const arm = (v: number) => 1 - smoothstep(half, half * 1.8, Math.abs(v + 0.5 - size / 2));
  const fade = (v: number) => smoothstep(1, size / 12, Math.min(v, size - 1 - v));
  const out = emptyRaster(size, size);
  for (let y = 0; y < size; y += 1) for (let x = 0; x < size; x += 1) mixPixel(out, (y * size + x) * 4, moved, (y * size + x) * 4, drawn, (y * size + x) * 4, Math.max(arm(x), arm(y)) * fade(x) * fade(y));
  const back = -toCentre(size);
  return roll(out, back, back);
}
