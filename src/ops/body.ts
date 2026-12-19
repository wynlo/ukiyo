import type { Raster } from './raster.js';

/**
 * The body of a character: the largest thick region of its silhouette. Limbs,
 * held items and other thin parts are left out, so two poses of one character
 * give nearly the same body. Sizes are in px of the raster.
 */
export type BodyCore = { x: number; y: number; width: number; height: number; area: number; radius: number };

const ALPHA_ON = 128;
const FAR = 1e9;

/** Distance in px to the nearest zero of `mask`, by a 3-4 chamfer. Outside the canvas counts as zero. */
function distanceInside(mask: Uint8Array, width: number, height: number): Float64Array {
  const d = new Float64Array(mask.length);
  const at = (x: number, y: number) => (x < 0 || y < 0 || x >= width || y >= height ? 0 : d[y * width + x]!);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const p = y * width + x;
      d[p] = mask[p] ? Math.min(FAR, at(x - 1, y) + 3, at(x, y - 1) + 3, at(x - 1, y - 1) + 4, at(x + 1, y - 1) + 4) : 0;
    }
  }
  for (let y = height - 1; y >= 0; y -= 1) {
    for (let x = width - 1; x >= 0; x -= 1) {
      const p = y * width + x;
      if (mask[p]) d[p] = Math.min(d[p]!, at(x + 1, y) + 3, at(x, y + 1) + 3, at(x + 1, y + 1) + 4, at(x - 1, y + 1) + 4);
    }
  }
  for (let p = 0; p < d.length; p += 1) d[p] = d[p]! / 3;
  return d;
}

/** Morphological opening of `mask` by a disc of `radius` px: parts thinner than about twice the radius are removed. */
export function openMask(mask: Uint8Array, width: number, height: number, radius: number): Uint8Array {
  // Padded, so the dilation is not limited by the canvas edge.
  const pad = Math.ceil(radius) + 2;
  const w = width + pad * 2;
  const h = height + pad * 2;
  const src = new Uint8Array(w * h);
  for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) src[(y + pad) * w + x + pad] = mask[y * width + x]!;
  const inside = distanceInside(src, w, h);
  const outside = new Uint8Array(w * h);
  for (let p = 0; p < outside.length; p += 1) outside[p] = inside[p]! > radius ? 0 : 1;
  const away = distanceInside(outside, w, h);
  const out = new Uint8Array(mask.length);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const p = (y + pad) * w + x + pad;
      out[y * width + x] = src[p] && away[p]! <= radius ? 1 : 0;
    }
  }
  return out;
}

/** The body of the character in `raster`, or null when it is empty. */
export function bodyCore(raster: Raster): BodyCore | null {
  const { width, height } = raster;
  const mask = new Uint8Array(width * height);
  for (let p = 0; p < mask.length; p += 1) mask[p] = (raster.data[p * 4 + 3] ?? 0) >= ALPHA_ON ? 1 : 0;
  const inside = distanceInside(mask, width, height);
  let centre = 0;
  for (let p = 1; p < inside.length; p += 1) if (inside[p]! > inside[centre]!) centre = p;
  const radius = inside[centre]!;
  if (radius <= 0) return null;
  const open = openMask(mask, width, height, radius * 0.5);
  const seen = new Uint8Array(mask.length);
  const stack = [centre];
  seen[centre] = 1;
  let [x0, y0, x1, y1, area] = [width, height, -1, -1, 0];
  while (stack.length) {
    const p = stack.pop()!;
    const x = p % width;
    const y = (p - x) / width;
    area += 1;
    x0 = Math.min(x0, x);
    x1 = Math.max(x1, x);
    y0 = Math.min(y0, y);
    y1 = Math.max(y1, y);
    for (const q of [x > 0 ? p - 1 : -1, x < width - 1 ? p + 1 : -1, p - width, p + width]) {
      if (q < 0 || q >= open.length || seen[q] || !open[q]) continue;
      seen[q] = 1;
      stack.push(q);
    }
  }
  return { x: x0, y: y0, width: x1 - x0 + 1, height: y1 - y0 + 1, area, radius };
}

/**
 * How far a body differs from the reference body. `shape` is the change of
 * width over height. `size` is the change of scale (the square root of the
 * area), and means something only when both images have one scale.
 */
export function bodyDrift(reference: BodyCore, body: BodyCore): { shape: number; size: number } {
  return {
    shape: body.width / body.height / (reference.width / reference.height) - 1,
    size: Math.sqrt(body.area / reference.area) - 1,
  };
}
