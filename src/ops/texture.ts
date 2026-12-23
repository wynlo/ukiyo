import sharp from 'sharp';
import { toSharp, type Raster } from './raster.js';

/**
 * Seamless textures. The model draws one material, and this file makes its
 * opposite edges match.
 */

/** The usual share of the generated image that the two edges overlap by. The tile is smaller than the image by this share. */
export const OVERLAP = 1 / 8;

/** A seam score over this is reported: the join is likely to show. */
export const SEAM_LIMIT = 2;
/** A join of a texture fails above this step: the change that the cut adds, against the grain of the image. Good joins are under 2. */
export const STEP_LIMIT = 3;
/** A repair fails above this drift: how far the edit is from the texture where the two are mixed, as a share of the contrast. */
export const REPAIR_LIMIT = 0.35;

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
 * The cheapest path down a cost grid: one column for each row. `sideways` is
 * the cost to move the path across a column between a row and the row above
 * it, so the path can run along a level line to the next upright one.
 * `start`: the path begins at this column and ends within one column of it, so
 * it also joins itself from the last row to the first.
 */
function cheapestPath(cost: Float64Array, sideways: Float64Array, columns: number, rows: number, start?: number): { path: number[]; total: number } {
  const sum = new Float64Array(columns * rows).fill(Infinity);
  const from = new Int32Array(columns * rows);
  for (let x = 0; x < columns; x += 1) if (start === undefined || x === start) sum[x] = cost[x]!;
  const reach = new Float64Array(columns);
  const origin = new Int32Array(columns);
  for (let y = 1; y < rows; y += 1) {
    const up = (y - 1) * columns;
    const row = y * columns;
    // From the left: the path of the row above, moved right across the columns between.
    for (let x = 0; x < columns; x += 1) {
      const moved = x > 0 ? reach[x - 1]! + sideways[row + x - 1]! : Infinity;
      if (moved < sum[up + x]!) [reach[x], origin[x]] = [moved, origin[x - 1]!];
      else [reach[x], origin[x]] = [sum[up + x]!, x];
    }
    for (let x = 0; x < columns; x += 1) [sum[row + x], from[row + x]] = [reach[x]! + cost[row + x]!, origin[x]!];
    // From the right.
    for (let x = columns - 1; x >= 0; x -= 1) {
      const moved = x < columns - 1 ? reach[x + 1]! + sideways[row + x]! : Infinity;
      if (moved < sum[up + x]!) [reach[x], origin[x]] = [moved, origin[x + 1]!];
      else [reach[x], origin[x]] = [sum[up + x]!, x];
      if (reach[x]! + cost[row + x]! < sum[row + x]!) [sum[row + x], from[row + x]] = [reach[x]! + cost[row + x]!, origin[x]!];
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
    at = from[y * columns + at]!;
  }
  return { path, total };
}

/** The change across a px, in colour units, below which an area counts as flat for the cut. */
const EDGE_FLOOR = 12;

/** The least grain of an image, in colour units, that the step of a join is compared with. */
const GRAIN_FLOOR = 2;

/** The largest difference in light between the two ends, in colour units, that `levelSides` takes out. */
const TILT_LIMIT = 16;

/** The overlaps `bestOverlap` tries, as shares of the image. A wide range would stretch the texture. */
const OVERLAPS = { from: 0.04, to: 0.27 } as const;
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
function joinSides(image: Raster, closed: boolean, overlap: number): { raster: Raster; seam: number; step: number } {
  const source = levelSides(image, overlap);
  const { width, height } = source;
  const feather = Math.max(1, Math.round(overlap / 24));
  const size = width - overlap;
  // The path stays clear of both ends of the overlap, so the feather fits.
  const margin = feather + 1;
  const columns = overlap - margin * 2;
  const plain = new Float64Array(columns * height);
  const cost = new Float64Array(columns * height);
  const edges = new Float64Array(columns * height);
  const sideways = new Float64Array(columns * height);
  /** The change across one px of the image, from the px on its left. */
  const edge = (x: number, y: number): number => distance(source, (y * width + x) * 4, source, (y * width + x - 1) * 4);
  /** The change from the px above. */
  const rise = (x: number, y: number): number => distance(source, (y * width + x) * 4, source, ((y - 1) * width + x) * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < columns; x += 1) {
      // A cut at this column: the px on its left comes from the end of the image, and this px from its start.
      const own = x + margin;
      const over = size + x + margin;
      const here = distance(source, (y * width + own) * 4, source, (y * width + over) * 4);
      const before = distance(source, (y * width + own - 1) * 4, source, (y * width + over - 1) * 4);
      // A cut along a line that one of the two images has there does not show. A cut across a flat area does.
      const lines = edge(own, y) + edge(own + 1, y) + edge(over, y) + edge(over + 1, y);
      plain[y * columns + x] = here;
      edges[y * columns + x] = lines;
      cost[y * columns + x] = ((here + before) / (EDGE_FLOOR + lines)) ** 2;
      if (y === 0) continue;
      // The same for a cut between this row and the row above, at this column.
      const above = distance(source, ((y - 1) * width + own) * 4, source, ((y - 1) * width + over) * 4);
      const level = rise(own, y) + rise(over, y) + (y > 1 ? rise(own, y - 1) + rise(over, y - 1) : 0);
      sideways[y * columns + x] = ((here + above) / (EDGE_FLOOR + level)) ** 2;
    }
  }
  let best = cheapestPath(cost, sideways, columns, height);
  if (closed) {
    const starts = Array.from({ length: 16 }, (_, i) => Math.round((i * (columns - 1)) / 15));
    best = [...new Set([best.path[0]!, ...starts])].map((start) => cheapestPath(cost, sideways, columns, height, start)).reduce((a, b) => (b.total < a.total ? b : a));
  }
  const raster = emptyRaster(size, height);
  for (let y = 0; y < height; y += 1) {
    const cut = best.path[y]! + margin;
    // On a line the cut is sharp, so the line stays crisp. In a flat area it is soft.
    const soft = 1 + (feather - 1) * (1 - Math.min(1, edges[y * columns + best.path[y]!]! / (EDGE_FLOOR * 4)));
    for (let x = 0; x < size; x += 1) {
      const own = (y * width + x) * 4;
      const over = (y * width + size + x) * 4;
      mixPixel(raster, (y * size + x) * 4, source, x < overlap ? over : own, source, own, x < overlap ? smoothstep(-soft, soft, x - cut) : 1);
    }
  }
  // The difference along the cut, against the usual difference over the same distance inside the image.
  let along = 0;
  for (let y = 0; y < height; y += 1) along += plain[y * columns + best.path[y]!]! / height;
  let usual = 0;
  let count = 0;
  const step = feather * 2;
  const pairs: number[] = [];
  for (let y = 0; y < height; y += 7) {
    for (let x = 0; x + step < width; x += 7, count += 1) {
      const apart = distance(source, (y * width + x) * 4, source, (y * width + x + step) * 4);
      usual += apart;
      pairs.push(apart);
    }
  }
  // In flat art most px have the colour of the px beside them, so the median is near 0 and a small step shows. In grainy art it does not.
  const grain = Math.max(GRAIN_FLOOR, pairs.sort((p, q) => p - q)[pairs.length >> 1] ?? 0);
  // The step the cut adds: the change across it, less the change that either image has at that place.
  let added = 0;
  for (let y = 0; y < height; y += 1) {
    const own = best.path[y]! + margin;
    const over = size + own;
    const across = distance(source, (y * width + over - 1) * 4, source, (y * width + own) * 4);
    added += Math.max(0, across - Math.max(edge(own, y), edge(over, y))) / height;
    if (y === 0) continue;
    // Between two rows the cut runs level, across the columns between their cuts.
    const [left, right] = [Math.min(best.path[y - 1]!, best.path[y]!) + margin, Math.max(best.path[y - 1]!, best.path[y]!) + margin];
    const upper = best.path[y - 1]! > best.path[y]! ? 0 : size;
    for (let x = left; x < right; x += 1) {
      const down = distance(source, ((y - 1) * width + x + upper) * 4, source, (y * width + x + size - upper) * 4);
      added += Math.max(0, down - Math.max(rise(x, y), rise(x + size, y))) / height;
    }
  }
  return { raster, seam: along / Math.max(1, usual / count), step: added / grain };
}

/**
 * Takes out the difference in light between the left and the right end of an
 * image, as a slope from one side to the other. Without it, the part that
 * comes from the other end shows as a lighter or darker band beside the cut.
 */
function levelSides(source: Raster, overlap: number): Raster {
  const { width, height } = source;
  const tilt = [0, 0, 0];
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < overlap; x += 1) {
      for (let c = 0; c < 3; c += 1) tilt[c]! += (source.data[(y * width + width - overlap + x) * 4 + c]! - source.data[(y * width + x) * 4 + c]!) / (overlap * height);
    }
  }
  // A large difference is another material at the other end, not light. A slope cannot hide it.
  if (tilt.every((value) => Math.abs(value) < 0.5) || tilt.some((value) => Math.abs(value) > TILT_LIMIT)) return source;
  const out: Raster = { ...source, data: Buffer.from(source.data) };
  // The two ends are `width - overlap` px apart.
  for (let x = 0; x < width; x += 1) {
    const share = (x - (width - 1) / 2) / (width - overlap);
    for (let y = 0; y < height; y += 1) {
      const i = (y * width + x) * 4;
      for (let c = 0; c < 3; c += 1) out.data[i + c] = Math.min(255, Math.max(0, Math.round(source.data[i + c]! - tilt[c]! * share)));
    }
  }
  return out;
}

/** The spread of the colours of an image: the root mean square distance from its mean colour, at least 4. */
function contrastOf(source: Raster): number {
  const count = source.width * source.height;
  const mean = [0, 0, 0];
  for (let p = 0; p < count; p += 1) for (let c = 0; c < 3; c += 1) mean[c]! += source.data[p * 4 + c]! / count;
  let spread = 0;
  for (let p = 0; p < count; p += 1) for (let c = 0; c < 3; c += 1) spread += (source.data[p * 4 + c]! - mean[c]!) ** 2 / count;
  return Math.max(4, Math.sqrt(spread));
}

/** Makes an image repeat in both directions. `seam` is how much the worst join shows: about 1 is the texture's own variation. */
export async function makeSeamless(source: Raster, flatten: number): Promise<{ raster: Raster; seam: number; step: number }> {
  const flat = await flattenLight(await squareOf(source), flatten);
  const across = await bestOverlap(flat);
  const sides = joinSides(flat, false, across);
  const turned = transpose(sides.raster);
  const down = await bestOverlap(turned);
  const ends = joinSides(turned, true, down);
  const joined = transpose(ends.raster);
  const seam = Math.max(sides.seam, ends.seam);
  const step = Math.max(sides.step, ends.step);
  // The usual size, with the joins at the usual place, whatever the overlaps were.
  const usual = Math.max(8, Math.round(flat.width * OVERLAP));
  const size = flat.width - usual;
  if (across === usual && down === usual) return { raster: joined, seam, step };
  const place = (overlap: number): number => Math.round((usual - (overlap * size) / (flat.width - overlap)) / 2);
  return { raster: roll(await resizeWrapped(joined, size), place(across), place(down)), seam, step };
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
export async function applyRepair(tile: Raster, edit: Raster): Promise<{ raster: Raster; drift: number }> {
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
  // Where the two are mixed, an edit that moved the pattern shows as a second, faded copy of it.
  // Blocks of px are compared, so grain in the edit does not count and a line that moved does.
  const block = Math.max(4, Math.round(size / 128));
  let apart = 0;
  let mixed = 0;
  for (let y = 0; y + block <= size; y += block) {
    for (let x = 0; x + block <= size; x += block) {
      const share = Math.max(arm(x), arm(y)) * fade(x) * fade(y);
      if (share < 0.1 || share > 0.9) continue;
      const sum = [0, 0, 0];
      for (let v = 0; v < block; v += 1) {
        for (let u = 0; u < block; u += 1) {
          const i = ((y + v) * size + x + u) * 4;
          for (let c = 0; c < 3; c += 1) sum[c]! += moved.data[i + c]! - drawn.data[i + c]!;
        }
      }
      apart += Math.hypot(...sum) / (block * block);
      mixed += 1;
    }
  }
  const back = -toCentre(size);
  return { raster: roll(out, back, back), drift: apart / Math.max(1, mixed) / contrastOf(tile) };
}
