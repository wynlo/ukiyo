import type { Raster } from './raster.js';
import { emptyRaster, mixPixel, smoothstep } from './texture.js';
import { maskAt, paste, type Shape } from './tileset.js';

/**
 * Tilesets for a front view that looks a little from above. The upper
 * material is the top of a raised area. Below each of its lower borders is
 * its front face, `height` tiles tall. The 16 corner tiles hold the face down
 * to their lower edge. A taller face continues in face tiles, which are drawn
 * over the ground: one row of left end, middle and right end per tile of height.
 */

export const FRONT = { lower: 0, upper: 1, face: 2 } as const;
/** The radius of a corner, in tiles. */
const RADIUS: Record<Shape, number> = { round: 0.2, square: 0.05 };
export const FACE_PARTS = ['left', 'middle', 'right'] as const;

/** The rows of face tiles under the corner tiles, which hold half a tile of the face. */
export const faceRows = (height: number): number => Math.max(0, Math.ceil(height - 0.5 - 1e-6));
export const faceName = (row: number, part: (typeof FACE_PARTS)[number]): string => `face-${row + 1}-${part}`;
export const faceNames = (height: number): string[] => Array.from({ length: faceRows(height) }, (_, row) => FACE_PARTS.map((part) => faceName(row, part))).flat();

/** A test for points of a tile: whether they are on the top of the raised area. */
function topOf(mask: number, radius: number): (u: number, v: number) => boolean {
  const set = [1, 2, 4, 8].filter((bit) => mask & bit);
  const half = 0.5 - radius;
  /** Whether a point is in the quarter of a corner, with the corner towards the tile's middle rounded. */
  const inQuarter = (bit: number, u: number, v: number): boolean => {
    const a = (bit === 2 || bit === 8 ? 1 - u : u) - half;
    const b = (bit === 4 || bit === 8 ? 1 - v : v) - half;
    if (a >= radius || b >= radius) return false;
    return a <= 0 || b <= 0 || a * a + b * b < radius * radius;
  };
  if (set.length === 3) return (u, v) => !inQuarter(15 - mask, u, v);
  // Only a corner on its own, or two that are diagonal, is rounded.
  if (set.length === 1) return (u, v) => inQuarter(mask, u, v);
  if (mask === 6 || mask === 9) return (u, v) => inQuarter(set[0]!, u, v) || inQuarter(set[1]!, u, v);
  return (u, v) => (mask & ((u >= 0.5 ? 2 : 1) * (v >= 0.5 ? 4 : 1))) !== 0;
}

/** The part of the picture each px of a tile belongs to (`FRONT`). `T` px wide. */
export function frontRegions(mask: number, T: number, height: number, shape: Shape): Uint8Array {
  const out = new Uint8Array(T * T);
  const onTop = topOf(mask, RADIUS[shape]);
  for (let x = 0; x < T; x += 1) {
    let last = -Infinity;
    for (let y = 0; y < T; y += 1) {
      const v = (y + 0.5) / T;
      if (onTop((x + 0.5) / T, v)) {
        out[y * T + x] = FRONT.upper;
        last = v;
      } else if (v <= last + height || (v > 0.5 && last > -Infinity && height >= 0.5)) out[y * T + x] = FRONT.face;
      // In an inner corner the face ends on a straight line.
      if (out[y * T + x] === FRONT.face && v > 0.5 + height) out[y * T + x] = FRONT.lower;
    }
  }
  return out;
}

/** How dark the foot of a face is, and how far the shade goes up, in tiles. */
const FOOT = { shade: 0.8, reach: 0.14 } as const;
/** `up`: how far a px of the face is above the ground, in tiles. */
const footShade = (up: number): number => FOOT.shade + (1 - FOOT.shade) * smoothstep(0, FOOT.reach, up);

const shaded = (source: Raster, i: number, shade: number, out: Raster, o: number): void => {
  for (let c = 0; c < 3; c += 1) out.data[o + c] = Math.round(source.data[i + c]! * shade);
  out.data[o + 3] = source.data[i + 3]!;
};

type Materials = { upper: Raster; lower: Raster; face: Raster };

/** The regions of the whole 4x4 map. */
export function frontMapRegions(T: number, height: number, shape: Shape): Uint8Array {
  const out = new Uint8Array(T * T * 16);
  for (let row = 0; row < 4; row += 1)
    for (let column = 0; column < 4; column += 1) {
      const tile = frontRegions(maskAt(column, row), T, height, shape);
      for (let y = 0; y < T; y += 1) out.set(tile.subarray(y * T, (y + 1) * T), (row * T + y) * T * 4 + column * T);
    }
  return out;
}

/** The map of the 16 corner tiles, filled with the textures. All are one tile in size. */
export function drawFrontMap({ upper, lower, face }: Materials, height: number, shape: Shape): Raster {
  const T = upper.width;
  const out = emptyRaster(T * 4, T * 4);
  // Drawn at three times the size and averaged, so the borders are smooth.
  const fine = frontMapRegions(T * 3, height, shape);
  for (let y = 0; y < T * 4; y += 1) {
    for (let x = 0; x < T * 4; x += 1) {
      let [below, top, front] = [0, 0, 0];
      for (let j = 0; j < 3; j += 1) {
        for (let i = 0; i < 3; i += 1) {
          const region = fine[(y * 3 + j) * T * 12 + x * 3 + i]!;
          if (region === FRONT.upper) top += 1;
          else if (region === FRONT.face) front += 1;
          else below += 1;
        }
      }
      const i = ((y % T) * T + (x % T)) * 4;
      const shade = footShade(0.5 + height - ((y % T) + 0.5) / T);
      const o = (y * T * 4 + x) * 4;
      for (let c = 0; c < 3; c += 1) out.data[o + c] = Math.round((lower.data[i + c]! * below + upper.data[i + c]! * top + face.data[i + c]! * shade * front) / 9);
      out.data[o + 3] = 255;
    }
  }
  return out;
}

/** The face tiles of a tall face, in the order of `faceNames`. They are empty outside the face. */
export function drawFaceTiles(face: Raster, height: number, shape: Shape): Raster[] {
  const T = face.width;
  const radius = RADIUS[shape];
  return Array.from({ length: faceRows(height) }, (_, row) =>
    FACE_PARTS.map((part) => {
      const out = emptyRaster(T, T);
      for (let y = 0; y < T; y += 1) {
        for (let x = 0; x < T; x += 1) {
          const u = (x + 0.5) / T;
          // How far the px is inside the end of the face.
          const inward = part === 'left' ? u - 0.5 : part === 'right' ? 0.5 - u : 1;
          if (inward <= 0) continue;
          const up = height - 0.5 - row - (y + 0.5) / T;
          // The foot has the same round corner as the top.
          const lift = inward < radius ? radius - Math.sqrt(radius ** 2 - (radius - inward) ** 2) : 0;
          const cover = Math.min(1, Math.max(0, (up - lift) * T + 0.5));
          if (cover <= 0) continue;
          const i = (y * T + x) * 4;
          shaded(face, i, footShade(up), out, i);
          out.data[i + 3] = Math.round(255 * cover);
        }
      }
      return out;
    }),
  ).flat();
}

/** The edit counts fully up to `NEAR` from a border, in tiles, and not at all from `FAR`. */
const NEAR = 0.11;
const FAR = 0.24;

/** The distance of each px of a tile to the next border inside the tile, in tiles, up to `FAR`. */
function borderDistance(regions: Uint8Array, T: number): Float32Array {
  const out = new Float32Array(T * T).fill(FAR);
  const reach = Math.ceil(FAR * T);
  for (let y = 0; y < T; y += 1) {
    for (let x = 0; x < T; x += 1) {
      const own = regions[y * T + x]!;
      if ((x + 1 >= T || regions[y * T + x + 1] === own) && (y + 1 >= T || regions[(y + 1) * T + x] === own)) continue;
      for (let j = Math.max(0, y - reach); j <= Math.min(T - 1, y + reach); j += 1)
        for (let i = Math.max(0, x - reach); i <= Math.min(T - 1, x + reach); i += 1) {
          const d = Math.hypot(i - x, j - y) / T;
          if (d < out[j * T + i]!) out[j * T + i] = d;
        }
    }
  }
  return out;
}

/** `applyEdge` for a front view: keeps the edit near the borders, and not on a tile edge that has one material. */
export function applyFrontEdge(map: Raster, edit: Raster, regions: Uint8Array, height: number): { raster: Raster; drift: number } {
  const size = map.width;
  const T = size / 4;
  const count = size * size;
  const weights = new Float32Array(count);
  // The model sees a tall face that ends at the tile. That end is not kept.
  const fade = height >= 0.5 ? 0.3 : 0.1;
  for (let row = 0; row < 4; row += 1) {
    for (let column = 0; column < 4; column += 1) {
      const mask = maskAt(column, row);
      const at = (x: number, y: number): number => (row * T + y) * size + column * T + x;
      const own = new Uint8Array(T * T);
      for (let y = 0; y < T; y += 1) for (let x = 0; x < T; x += 1) own[y * T + x] = regions[at(x, y)]!;
      const distance = borderDistance(own, T);
      const same = (a: number, b: number): boolean => Boolean(mask & a) === Boolean(mask & b);
      for (let y = 0; y < T; y += 1) {
        for (let x = 0; x < T; x += 1) {
          const [u, v] = [(x + 0.5) / T, (y + 0.5) / T];
          let weight = 1 - smoothstep(NEAR, FAR, distance[y * T + x]!);
          if (same(1, 2)) weight *= smoothstep(0, 0.1, v - 0.5 / T);
          // The foot of a face can be close to the lower tile edge. Only a border that crosses that edge is kept on it.
          const crossing = same(4, 8) || own[y * T + x] === FRONT.face ? 0 : 1 - smoothstep(NEAR, FAR, Math.abs(u - 0.5));
          weight *= Math.max(crossing, smoothstep(0, fade, 1 - v - 0.5 / T));
          if (same(1, 4)) weight *= smoothstep(0, 0.1, u - 0.5 / T);
          if (same(2, 8)) weight *= smoothstep(0, 0.1, 1 - u - 0.5 / T);
          weights[at(x, y)] = weight;
        }
      }
    }
  }
  // The model returns a material a little lighter or darker: measured where nothing should change.
  const shifts = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  const seen = [0, 0, 0];
  for (let p = 0; p < count; p += 1) {
    if (weights[p]! > 0) continue;
    const region = regions[p]!;
    seen[region]! += 1;
    for (let c = 0; c < 3; c += 1) shifts[region]![c]! += map.data[p * 4 + c]! - edit.data[p * 4 + c]!;
  }
  for (const [region, shift] of shifts.entries()) for (let c = 0; c < 3; c += 1) shift[c]! /= Math.max(1, seen[region]!);
  const even: Raster = { ...edit, data: Buffer.from(edit.data) };
  const raster = emptyRaster(size, size);
  let drift = 0;
  for (let p = 0; p < count; p += 1) {
    const i = p * 4;
    for (let c = 0; c < 3; c += 1) {
      even.data[i + c] = Math.min(255, Math.max(0, Math.round(edit.data[i + c]! + shifts[regions[p]!]![c]!)));
      if (weights[p] === 0) drift += Math.abs(map.data[i + c]! - even.data[i + c]!) / 3;
    }
    mixPixel(raster, i, map, i, even, i, weights[p]!);
  }
  return { raster, drift: drift / Math.max(1, seen[0]! + seen[1]! + seen[2]!) };
}

/** Whether the tile has a tall face at its lower edge beside the raised area. That edge then differs from the others of its kind. */
export const faceAtFoot = (mask: number, height: number): boolean => height >= 0.5 && [6, 7, 9, 11].includes(mask);

/** Two raised areas on lower ground, with room for a tall face below each. */
const SAMPLE = ['0000000000', '0111100110', '0111100110', '0110000000', '0000000000', '0000000000', '0000011110', '0100011110', '0000000000', '0000000000', '0000000000'];

/** The tiles on a sample map, as a game draws them: the corner tiles, then the face tiles below each raised area. */
export function sampleFront(tiles: Raster[], rows: number): Raster {
  const [w, h] = [SAMPLE[0]!.length - 1, SAMPLE.length - 1];
  const T = tiles[0]!.width;
  const at = (x: number, y: number): boolean => SAMPLE[y]?.[x] === '1';
  const out = emptyRaster(w * T, h * T);
  for (let y = 0; y < h; y += 1) for (let x = 0; x < w; x += 1) paste(out, tiles[Number(at(x, y)) + Number(at(x + 1, y)) * 2 + Number(at(x, y + 1)) * 4 + Number(at(x + 1, y + 1)) * 8]!, x * T, y * T);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const [left, right] = [at(x, y) && !at(x, y + 1), at(x + 1, y) && !at(x + 1, y + 1)];
      if (!left && !right) continue;
      for (let row = 0; row < rows; row += 1) paste(out, tiles[16 + row * 3 + (left && right ? 1 : left ? 2 : 0)]!, x * T, (y + 1 + row) * T);
    }
  }
  return out;
}
