/*
 * Tileable noise. Every field repeats after `period` cells on x and y, and
 * `loopNoise` also repeats in time, so a frame sequence made from it loops
 * with no jump and each frame tiles.
 */

function hash(x: number, y: number, seed: number): number {
  let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(seed, 2147483647);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

const fade = (t: number): number => t * t * t * (t * (t * 6 - 15) + 10);
const wrap = (value: number, size: number): number => ((value % size) + size) % size;

/** Value noise, 0 to 1. `x` and `y` are in cells. It repeats every `period` cells. */
export function valueNoise(x: number, y: number, period: number, seed = 0): number {
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const tx = fade(x - x0);
  const ty = fade(y - y0);
  const at = (i: number, j: number): number => hash(wrap(x0 + i, period), wrap(y0 + j, period), seed);
  const top = at(0, 0) + (at(1, 0) - at(0, 0)) * tx;
  const bottom = at(0, 1) + (at(1, 1) - at(0, 1)) * tx;
  return top + (bottom - top) * ty;
}

/** Sum of `octaves` value noises, 0 to 1. `u` and `v` are 0 to 1 over one tile. */
export function fractalNoise(u: number, v: number, cells: number, octaves = 3, seed = 0): number {
  let [sum, weight, total] = [0, 1, 0];
  for (let o = 0; o < octaves; o += 1) {
    const period = cells * 2 ** o;
    sum += valueNoise(u * period, v * period, period, seed + o * 17) * weight;
    total += weight;
    weight /= 2;
  }
  return sum / total;
}

export type NoiseField = { size: number; data: Float32Array };

/** A square field of fractal noise, 0 to 1, that tiles. */
export function noiseField(size: number, cells: number, octaves = 3, seed = 0): NoiseField {
  const data = new Float32Array(size * size);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) data[y * size + x] = fractalNoise((x + 0.5) / size, (y + 0.5) / size, cells, octaves, seed);
  }
  return { size, data };
}

/** Bilinear read of a field at 0-1 coordinates. The field repeats. */
export function readField(field: NoiseField, u: number, v: number): number {
  const { size, data } = field;
  // Written out with no helper calls: a surface loop reads four fields for each px of each frame.
  const fx = (u - Math.floor(u)) * size - 0.5;
  const fy = (v - Math.floor(v)) * size - 0.5;
  const xf = Math.floor(fx);
  const yf = Math.floor(fy);
  const tx = fx - xf;
  const ty = fy - yf;
  const x0 = xf < 0 ? xf + size : xf;
  const y0 = yf < 0 ? yf + size : yf;
  const x1 = x0 + 1 === size ? 0 : x0 + 1;
  const y1 = y0 + 1 === size ? 0 : y0 + 1;
  const top = data[y0 * size + x0]! * (1 - tx) + data[y0 * size + x1]! * tx;
  const bottom = data[y1 * size + x0]! * (1 - tx) + data[y1 * size + x1]! * tx;
  return top + (bottom - top) * ty;
}

/** A value in -1 to 1 that changes with time and repeats every `periodMs`. For light flicker. */
export function loopNoise(ms: number, periodMs: number, steps = 8, seed = 0): number {
  const t = (wrap(ms, periodMs) / periodMs) * steps;
  return valueNoise(t, 0.5, steps, seed) * 2 - 1;
}
