import type { Raster } from './raster.js';
import { emptyRaster, mixPixel, smoothstep } from './texture.js';

/**
 * Tilesets of 16 tiles, one for each way to set the four corners of a tile to
 * the upper or the lower material. A tile is named by its corner mask:
 * top-left 1, top-right 2, bottom-left 4, bottom-right 8. A corner that is set
 * has the upper material.
 *
 * All 16 tiles are drawn as one 4x4 map, so the model sees a continuous
 * picture. `lockEdges` then makes the edges of the tiles match pixel by pixel.
 */

export const CORNERS = { topLeft: 1, topRight: 2, bottomLeft: 4, bottomRight: 8 } as const;

export type Shape = 'round' | 'square';

/** The corners of the map. It repeats, and each of the 16 tiles is in it once. */
export const LAYOUT = [
  [0, 0, 0, 1],
  [0, 0, 1, 0],
  [1, 0, 1, 1],
  [0, 1, 1, 1],
] as const;

export const tileName = (mask: number): string => String(mask).padStart(2, '0');
export const TILE_NAMES: readonly string[] = Array.from({ length: 16 }, (_, mask) => tileName(mask));
/** The raised tile of an isometric tileset with a `side`. */
export const BLOCK = 'block';

const corner = (column: number, row: number): number => LAYOUT[((row % 4) + 4) % 4]![((column % 4) + 4) % 4]!;

/** The corner mask of the tile at a place of the map. */
export function maskAt(column: number, row: number): number {
  return corner(column, row) * 1 + corner(column + 1, row) * 2 + corner(column, row + 1) * 4 + corner(column + 1, row + 1) * 8;
}

/**
 * How far a point of a tile is inside the upper material, in tiles. Negative:
 * in the lower one. The boundary crosses each tile edge at its midpoint and at
 * a right angle, so it continues in the next tile.
 */
export function inside(mask: number, u: number, v: number, shape: Shape): number {
  const reach = (cu: number, cv: number): number => (shape === 'square' ? Math.max(Math.abs(u - cu), Math.abs(v - cv)) : Math.hypot(u - cu, v - cv));
  switch (mask) {
    case 0:
      return -1;
    case 15:
      return 1;
    case 3:
      return 0.5 - v;
    case 12:
      return v - 0.5;
    case 5:
      return 0.5 - u;
    case 10:
      return u - 0.5;
    case 6:
      return Math.max(0.5 - reach(1, 0), 0.5 - reach(0, 1));
    case 9:
      return Math.max(0.5 - reach(0, 0), 0.5 - reach(1, 1));
  }
  // One corner has the other material than the three others.
  const single = [1, 2, 4, 8].includes(mask);
  const odd = single ? mask : 15 - mask;
  const d = 0.5 - reach(odd === 2 || odd === 8 ? 1 : 0, odd === 4 || odd === 8 ? 1 : 0);
  return single ? d : -d;
}

/** The map filled with the two textures. Both are one tile in size. No `lower`: transparent. */
export function drawMap(upper: Raster, lower: Raster | null, shape: Shape): Raster {
  const T = upper.width;
  const out = emptyRaster(T * 4, T * 4);
  const none = emptyRaster(1, 1);
  for (let y = 0; y < T * 4; y += 1) {
    for (let x = 0; x < T * 4; x += 1) {
      const mask = maskAt(Math.floor(x / T), Math.floor(y / T));
      const cover = Math.min(1, Math.max(0, inside(mask, ((x % T) + 0.5) / T, ((y % T) + 0.5) / T, shape) * T + 0.5));
      const i = ((y % T) * T + (x % T)) * 4;
      mixPixel(out, (y * T * 4 + x) * 4, lower ?? none, lower ? i : 0, upper, i, cover);
    }
  }
  return out;
}

/** The edit counts fully up to this distance from the boundary, in tiles, and not at all from `FAR`. */
const NEAR = 0.2;
/** Under 0.375, so the corners of a tile are always plain texture (see `LOCK`). */
const FAR = 0.36;
/** How deep the locked strip of an edge goes into a tile, in tiles. At most 0.5 - `FAR`, so two strips meet on plain texture. */
const LOCK = 0.125;

/**
 * Takes the pixels near the boundary from the edit of the map. The rest stays
 * the approved textures. The model often returns a material a little lighter
 * or darker: that shift is measured away from the boundary and taken out.
 * `drift` is the mean difference that is left there, per channel.
 */
export function applyEdge(map: Raster, edit: Raster, shape: Shape): { raster: Raster; drift: number } {
  const T = map.width / 4;
  const count = map.width * map.height;
  const depth = new Float32Array(count);
  const shifts = [[0, 0, 0], [0, 0, 0]];
  const seen = [0, 0];
  const plain = (p: number): boolean => Math.abs(depth[p]!) >= FAR && map.data[p * 4 + 3]! > 200 && edit.data[p * 4 + 3]! > 200;
  for (let p = 0; p < count; p += 1) {
    const [x, y] = [p % map.width, Math.floor(p / map.width)];
    depth[p] = inside(maskAt(Math.floor(x / T), Math.floor(y / T)), ((x % T) + 0.5) / T, ((y % T) + 0.5) / T, shape);
    if (!plain(p)) continue;
    const side = depth[p]! > 0 ? 1 : 0;
    seen[side]! += 1;
    for (let c = 0; c < 3; c += 1) shifts[side]![c]! += map.data[p * 4 + c]! - edit.data[p * 4 + c]!;
  }
  for (const side of [0, 1]) for (let c = 0; c < 3; c += 1) shifts[side]![c]! /= Math.max(1, seen[side]!);
  const even: Raster = { ...edit, data: Buffer.from(edit.data) };
  const raster = emptyRaster(map.width, map.height);
  let drift = 0;
  for (let p = 0; p < count; p += 1) {
    const i = p * 4;
    const upper = smoothstep(-0.1, 0.1, depth[p]!);
    for (let c = 0; c < 3; c += 1) {
      even.data[i + c] = Math.min(255, Math.max(0, Math.round(edit.data[i + c]! + shifts[0]![c]! * (1 - upper) + shifts[1]![c]! * upper)));
      if (plain(p)) drift += Math.abs(map.data[i + c]! - even.data[i + c]!) / 3;
    }
    mixPixel(raster, i, map, i, even, i, 1 - smoothstep(NEAR, FAR, Math.abs(depth[p]!)));
  }
  return { raster, drift: drift / Math.max(1, seen[0]! + seen[1]!) };
}

/** How far into a tile `alignEdges` moves px, in tiles. Under 0.5, so it does not reach the opposite border. */
const REACH = 0.45;

/** The materials must differ by this many times their own colour variation. Under it, the place of a border cannot be measured. */
const CONTRAST = 2;

/**
 * Compares the two materials of a map, measured in the full and the empty tile.
 * `share`: 0 for a px in the average colour of the lower material, 1 for the
 * upper one. `contrast`: the difference between the two averages, against the
 * variation inside the materials.
 */
export function compareMaterials(image: Raster): { share: (x: number, y: number) => number; contrast: number } {
  const size = image.width;
  const T = size / 4;
  const px = (x: number, y: number): number[] => {
    const i = (((y + size) % size) * size + ((x + size) % size)) * 4;
    const a = image.data[i + 3]!;
    return [(image.data[i]! * a) / 255, (image.data[i + 1]! * a) / 255, (image.data[i + 2]! * a) / 255, a];
  };
  const [from, to] = [Math.floor(T * 0.25), Math.ceil(T * 0.75)];
  const count = (to - from) ** 2;
  /** Runs `visit` on the middle of the tile with this mask. */
  const middleOf = (mask: number, visit: (x: number, y: number) => void): void => {
    const place = Array.from({ length: 16 }, (_, i) => i).find((i) => maskAt(i % 4, Math.floor(i / 4)) === mask)!;
    for (let y = from; y < to; y += 1) for (let x = from; x < to; x += 1) visit((place % 4) * T + x, Math.floor(place / 4) * T + y);
  };
  const [lower, upper] = [0, 15].map((mask) => {
    const sum = [0, 0, 0, 0];
    middleOf(mask, (x, y) => px(x, y).forEach((v, c) => (sum[c]! += v)));
    return sum.map((v) => v / count);
  }) as [number[], number[]];
  const axis = upper.map((v, c) => v - lower[c]!);
  const length = Math.max(1, axis.reduce((sum, v) => sum + v * v, 0));
  const share = (x: number, y: number): number => px(x, y).reduce((sum, v, c) => sum + (v - lower[c]!) * axis[c]!, 0) / length;
  const spreads = [0, 15].map((mask) => {
    let sum = 0;
    middleOf(mask, (x, y) => (sum += (share(x, y) - (mask ? 1 : 0)) ** 2));
    return Math.sqrt(sum / count);
  });
  return { share, contrast: 1 / Math.max(1e-6, ...spreads) };
}

/**
 * Where the border between the materials crosses each tile edge, in px from
 * the corner, or null for an edge with one material. Index: `[upright ? 0 : 1][line][lane]`,
 * then the side of the edge: before it, and after it. `odd`: a tile whose lower
 * edge is not like the others. The tile below it is measured instead.
 */
export function crossings(image: Raster, odd: (mask: number) => boolean = () => false): ([number, number] | null)[][][] {
  const T = image.width / 4;
  const solid = Math.max(1, Math.floor(T / 32));
  const { share } = compareMaterials(image);
  return [true, false].map((upright) =>
    [0, 1, 2, 3].map((line) =>
      [0, 1, 2, 3].map((lane) => {
        const [a, b] = upright ? [corner(line, lane), corner(line, lane + 1)] : [corner(lane, line), corner(lane + 1, line)];
        if (a === b) return null;
        const side = (from: number): number => {
          let sum = 0;
          for (let across = from; across < from + solid; across += 1)
            for (let along = 0; along < T; along += 1) {
              const [p, q] = [line * T + across, lane * T + along];
              const upper = Math.min(1, Math.max(0, upright ? share(p, q) : share(q, p)));
              sum += a ? upper : 1 - upper;
            }
          return sum / solid;
        };
        const after = side(0);
        return [!upright && odd(maskAt(lane, line - 1)) ? after : side(-solid), after];
      }),
    ),
  );
}

/**
 * The model draws the border a few px beside its place, and not equally far
 * on every tile edge. A locked edge would then show a step. This moves the px
 * near each edge along it, so the border crosses all edges of one kind at the
 * same point. Materials with little contrast are left as they are.
 */
export function alignEdges(edit: Raster, odd?: (mask: number) => boolean): Raster {
  if (compareMaterials(edit).contrast < CONTRAST) return edit;
  const size = edit.width;
  const T = size / 4;
  const limit = T * 0.15;
  const moves = crossings(edit, odd).map((lines, axis) => {
    const kind = (line: number, lane: number): number => (axis === 0 ? corner(line, lane) : corner(lane, line));
    const middle = [0, 1].map((first) => {
      const all = lines.flatMap((lanes, line) => lanes.flatMap((at, lane) => (at && kind(line, lane) === first ? at : []))).sort((a, b) => a - b);
      return (all[all.length / 2 - 1]! + all[all.length / 2]!) / 2;
    });
    return lines.map((lanes, line) => lanes.map((at, lane) => at && at.map((v) => Math.min(limit, Math.max(-limit, v - middle[kind(line, lane)]!)))));
  });
  const solid = Math.max(1, Math.floor(T / 32));
  const near = (away: number): number => 1 - smoothstep(solid, T * REACH, away);
  const out = emptyRaster(size, size);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const [column, row] = [Math.floor(x / T), Math.floor(y / T)];
      const [u, v] = [(x % T) + 0.5, (y % T) + 0.5];
      const [upright, level] = moves as [typeof moves[0], typeof moves[0]];
      const dy = (upright[column]![row]?.[1] ?? 0) * near(u) + (upright[(column + 1) % 4]![row]?.[0] ?? 0) * near(T - u);
      const dx = (level[row]![column]?.[1] ?? 0) * near(v) + (level[(row + 1) % 4]![column]?.[0] ?? 0) * near(T - v);
      const [sx, sy] = [Math.min(size - 1, Math.max(0, x + dx)), Math.min(size - 1, Math.max(0, y + dy))];
      const [x0, y0] = [Math.floor(sx), Math.floor(sy)];
      const [fx, fy] = [sx - x0, sy - y0];
      const sum = [0, 0, 0, 0];
      for (const [px, py, w] of [[x0, y0, (1 - fx) * (1 - fy)], [x0 + 1, y0, fx * (1 - fy)], [x0, y0 + 1, (1 - fx) * fy], [x0 + 1, y0 + 1, fx * fy]] as const) {
        if (w <= 0) continue;
        const i = (Math.min(size - 1, py) * size + Math.min(size - 1, px)) * 4;
        const a = edit.data[i + 3]! * w;
        for (let c = 0; c < 3; c += 1) sum[c]! += edit.data[i + c]! * a;
        sum[3]! += a;
      }
      const o = (y * size + x) * 4;
      if (sum[3]! <= 0) continue;
      for (let c = 0; c < 3; c += 1) out.data[o + c] = Math.round(sum[c]! / sum[3]!);
      out.data[o + 3] = Math.round(sum[3]!);
    }
  }
  return out;
}

/**
 * Makes the tiles fit in any order. The map has each edge between two
 * materials several times, and the model drew each one differently. For each
 * of the four kinds of edge, one of them is chosen and blended into every tile
 * with that kind of edge. At the edge itself its pixels are used unchanged.
 * With `regions`, only px of the same region are blended.
 */
export function lockEdges(map: Raster, regions?: Uint8Array, odd: (mask: number) => boolean = () => false): Raster {
  const T = map.width / 4;
  const depth = Math.max(2, Math.floor(T * LOCK));
  const solid = Math.max(1, Math.floor(T / 32));
  const out: Raster = { ...map, data: Buffer.from(map.data) };
  const size = map.width;
  // The foot of a face can be close to a lower tile edge, so only the middle of that edge is blended.
  const middle = (along: number): number => 1 - smoothstep(0.26, 0.4, Math.abs((along + 0.5) / T - 0.5));
  for (const upright of [true, false]) {
    /** The px at `across` px from an edge (negative: the tile before it) and `along` px down it. */
    const at = (line: number, lane: number, across: number, along: number): number => {
      const p = (line * T + across + size) % size;
      const q = lane * T + along;
      return (upright ? q * size + p : p * size + q) * 4;
    };
    for (const first of [0, 1]) {
      const places: { line: number; lane: number }[] = [];
      for (let line = 0; line < 4; line += 1)
        for (let lane = 0; lane < 4; lane += 1) {
          const [a, b] = upright ? [corner(line, lane), corner(line, lane + 1)] : [corner(lane, line), corner(lane + 1, line)];
          if (a === first && b === 1 - first) places.push({ line, lane });
        }
      // Line 0 is the border of the picture. The model did not draw both sides of it together.
      const drawn = places.filter((place) => place.line > 0 && (upright || !odd(maskAt(place.lane, place.line - 1))));
      const difference = (a: (typeof places)[number], b: (typeof places)[number]): number => {
        let sum = 0;
        for (let across = -solid; across < solid; across += 1)
          for (let along = 0; along < T; along += 1) for (let c = 0; c < 4; c += 1) sum += Math.abs(map.data[at(a.line, a.lane, across, along) + c]! - map.data[at(b.line, b.lane, across, along) + c]!);
        return sum;
      };
      // The one most like the others needs the least change in their tiles.
      const totals = drawn.map((a) => drawn.reduce((sum, b) => sum + difference(a, b), 0));
      const chosen = drawn[totals.indexOf(Math.min(...totals))]!;
      for (const place of places) {
        for (let across = -depth; across < depth; across += 1) {
          const away = across < 0 ? -across - 1 : across;
          const weight = 1 - smoothstep(solid - 1, depth, away);
          for (let along = 0; along < T; along += 1) {
            const o = at(place.line, place.lane, across, along);
            const i = at(chosen.line, chosen.lane, across, along);
            if (!regions || regions[o / 4] === regions[i / 4]) mixPixel(out, o, out, o, map, i, weight * (regions && !upright ? middle(along) : 1));
          }
        }
      }
    }
  }
  return out;
}

export function crop(source: Raster, left: number, top: number, width: number, height: number): Raster {
  const out = emptyRaster(width, height);
  for (let y = 0; y < height; y += 1) source.data.copy(out.data, y * width * 4, ((top + y) * source.width + left) * 4, ((top + y) * source.width + left + width) * 4);
  return out;
}

/** The 16 tiles of a map, by corner mask. */
export function cutTiles(map: Raster): Raster[] {
  const T = map.width / 4;
  const tiles: Raster[] = [];
  for (let row = 0; row < 4; row += 1) for (let column = 0; column < 4; column += 1) tiles[maskAt(column, row)] = crop(map, column * T, row * T, T, T);
  return tiles;
}

// ---- isometric ------------------------------------------------------------------------

/** The part of an isometric tile each px belongs to. */
export const REGION = { none: 0, top: 1, left: 2, right: 3 } as const;

/**
 * The regions of an isometric tile, `width` px wide and `width / 2 + depth` px
 * tall. Flat: a 2:1 diamond at the bottom. Raised: the diamond at the top, and
 * two sides below it. Every px of a map of diamonds belongs to exactly one of
 * them: the test uses whole numbers, and takes one side of each border only.
 */
export function isoRegions(width: number, depth: number, raised: boolean): Uint8Array {
  if (width % 4 !== 0) throw new Error(`an isometric tile is ${width} px wide; the width must be a multiple of 4`);
  const height = width / 2;
  const regions = new Uint8Array(width * (height + depth));
  const inDiamond = (x: number, y: number): boolean => {
    const [u, v] = isoNumerators(x, y, width);
    return u >= 0 && u < width * 2 && v >= 0 && v < width * 2;
  };
  const shift = raised ? 0 : depth;
  for (let x = 0; x < width; x += 1) {
    for (let y = 0; y < height; y += 1) {
      if (!inDiamond(x, y)) continue;
      regions[(y + shift) * width + x] = REGION.top;
      if (!raised || (y + 1 < height && inDiamond(x, y + 1))) continue;
      for (let d = 1; d <= depth; d += 1) regions[(y + d) * width + x] = x < width / 2 ? REGION.left : REGION.right;
    }
  }
  return regions;
}

/** Where a px centre is in the square tile, times `width * 2`. `u` goes right and down, `v` goes left and down. */
function isoNumerators(x: number, y: number, width: number): [u: number, v: number] {
  const across = 2 * x + 1 - width;
  const down = 2 * (2 * y + 1);
  return [down + across, down - across];
}

/** Average colour of a texture around a point, in tiles. `wrap`: outside the tile it repeats. */
function sample(source: Raster, u: number, v: number, reach: number, wrap: boolean): [number, number, number, number] {
  const { width, height } = source;
  const steps = 4;
  const sum = [0, 0, 0, 0];
  const place = (value: number, size: number): number => (wrap ? (((Math.floor(value * size) % size) + size) % size) : Math.min(size - 1, Math.max(0, Math.floor(value * size))));
  for (let j = 0; j < steps; j += 1) {
    for (let i = 0; i < steps; i += 1) {
      // The footprint of a px in the square tile is a diamond, so the samples are turned too.
      const [a, b] = [((i + 0.5) / steps - 0.5) * reach, ((j + 0.5) / steps - 0.5) * reach];
      const p = (place(v + b, height) * width + place(u + a, width)) * 4;
      const alpha = source.data[p + 3]!;
      for (let c = 0; c < 3; c += 1) sum[c]! += source.data[p + c]! * alpha;
      sum[3]! += alpha;
    }
  }
  const alpha = sum[3]!;
  return alpha > 0 ? [sum[0]! / alpha, sum[1]! / alpha, sum[2]! / alpha, alpha / (steps * steps)] : [0, 0, 0, 0];
}

/** How dark the two sides of a raised tile are drawn. The light comes from the top left. */
const SIDE_SHADE = { left: 0.88, right: 0.72 } as const;

/** A square tile as an isometric one. With `side`: a raised tile with that texture on its two sides. */
export function toIso(tile: Raster, width: number, depth: number, side?: Raster): Raster {
  const regions = isoRegions(width, depth, Boolean(side));
  const height = width / 2;
  const out = emptyRaster(width, height + depth);
  const shift = side ? 0 : depth;
  /** The length of a tile edge in px. The sides use the texture at that scale. */
  const edge = width / Math.SQRT2;
  // The first px row of each column's side.
  const from = new Int32Array(width).fill(-1);
  for (let y = 0; y < out.height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const region = regions[y * width + x]!;
      if (region === REGION.none) continue;
      let color: [number, number, number, number];
      if (region === REGION.top) {
        const [u, v] = isoNumerators(x, y - shift, width);
        color = sample(tile, u / (width * 2), v / (width * 2), 1.5 / width, false);
      } else {
        if (from[x] === -1) from[x] = y;
        const along = ((x + 0.5) % (width / 2)) / (width / 2);
        const shade = region === REGION.left ? SIDE_SHADE.left : SIDE_SHADE.right;
        const [r, g, b, a] = sample(side!, along, (y - from[x]! + 0.5) / edge, 1.4 / edge, true);
        color = [r * shade, g * shade, b * shade, a];
      }
      for (let c = 0; c < 4; c += 1) out.data[(y * width + x) * 4 + c] = Math.round(color[c]!);
    }
  }
  return out;
}

/**
 * Repeats the outer px of an isometric tile, 2 px to each side and 1 px up and
 * down. The tiles then overlap a little on the map. Without this, a map that is
 * drawn at a fraction of its size shows the background between the tiles.
 */
export function bleedIso(tile: Raster): Raster {
  const { width, height } = tile;
  const out: Raster = { ...tile, data: Buffer.from(tile.data) };
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const o = (y * width + x) * 4;
      if (tile.data[o + 3]! > 0) continue;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1], [2, 0], [-2, 0]] as const) {
        const [sx, sy] = [x + dx, y + dy];
        if (sx < 0 || sy < 0 || sx >= width || sy >= height) continue;
        const i = (sy * width + sx) * 4;
        if (tile.data[i + 3]! === 0) continue;
        tile.data.copy(out.data, o, i, i + 4);
        break;
      }
    }
  }
  return out;
}

// ---- scaling and previews ---------------------------------------------------------------

/**
 * Shrinks a tile by averaging. No px outside the tile is used, and the px of
 * an edge depend on that edge only, so tiles that fit still fit.
 */
export function shrink(source: Raster, width: number, height: number): Raster {
  const out = emptyRaster(width, height);
  const [fx, fy] = [source.width / width, source.height / height];
  const spans = (count: number, factor: number, limit: number) =>
    Array.from({ length: count }, (_, i) => {
      const [from, to] = [i * factor, (i + 1) * factor];
      const list: [at: number, share: number][] = [];
      for (let p = Math.floor(from); p < Math.min(limit, Math.ceil(to - 1e-9)); p += 1) list.push([p, Math.min(to, p + 1) - Math.max(from, p)]);
      return list;
    });
  const columns = spans(width, fx, source.width);
  const rows = spans(height, fy, source.height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const sum = [0, 0, 0, 0];
      for (const [sy, wy] of rows[y]!)
        for (const [sx, wx] of columns[x]!) {
          const p = (sy * source.width + sx) * 4;
          const w = wx * wy * source.data[p + 3]!;
          for (let c = 0; c < 3; c += 1) sum[c]! += source.data[p + c]! * w;
          sum[3]! += w;
        }
      const o = (y * width + x) * 4;
      if (sum[3]! <= 0) continue;
      for (let c = 0; c < 3; c += 1) out.data[o + c] = Math.round(sum[c]! / sum[3]!);
      out.data[o + 3] = Math.round(sum[3]! / (fx * fy));
    }
  }
  return out;
}

/** Shrinks an isometric tile. The diamond is cut again at the new size, so its border stays sharp. */
export function shrinkIso(source: Raster, width: number, depth: number, raised: boolean): Raster {
  const regions = isoRegions(width, depth, raised);
  const out = shrink(source, width, width / 2 + depth);
  for (let p = 0; p < regions.length; p += 1) {
    if (regions[p] === REGION.none) out.data.fill(0, p * 4, p * 4 + 4);
    else out.data[p * 4 + 3] = 255;
  }
  return out;
}

/** Draws `tile` on `out`. A px of the tile covers what is below it by its alpha. */
export function paste(out: Raster, tile: Raster, left: number, top: number): void {
  for (let y = Math.max(0, -top); y < tile.height && top + y < out.height; y += 1) {
    for (let x = Math.max(0, -left); x < tile.width && left + x < out.width; x += 1) {
      const i = (y * tile.width + x) * 4;
      const o = ((top + y) * out.width + left + x) * 4;
      const a = tile.data[i + 3]! / 255;
      if (a <= 0) continue;
      const below = (out.data[o + 3]! / 255) * (1 - a);
      const alpha = a + below;
      for (let c = 0; c < 3; c += 1) out.data[o + c] = Math.round((tile.data[i + c]! * a + out.data[o + c]! * below) / alpha);
      out.data[o + 3] = Math.round(alpha * 255);
    }
  }
}

/** The corners of the map that a proof shows: an island, a pond, a path and single cells. */
const SAMPLE = ['000000000', '011100010', '011110000', '011011001', '001110111', '000000110', '010011100', '000001000'];
/** The same for a side view: ground with a step, a hole and floating platforms. */
const SAMPLE_SIDE = ['000000000', '000000000', '001100000', '001100010', '000000000', '110001111', '111011111', '111111011'];

/** The tiles on a sample map, as a game draws them. `depth`: the px of an isometric tile above its diamond. */
export function sampleMap(tiles: Raster[], view: 'top-down' | 'side' | 'isometric', depth = 0): Raster {
  const rows = view === 'side' ? SAMPLE_SIDE : SAMPLE;
  const [w, h] = [rows[0]!.length - 1, rows.length - 1];
  const at = (x: number, y: number): number => Number(rows[y]![x]!);
  const { width, height } = tiles[0]!;
  const iso = view === 'isometric';
  const half = width / 2;
  const out = iso ? emptyRaster((w + h) * half, ((w + h) * half) / 2 + depth) : emptyRaster(w * width, h * height);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const tile = tiles[at(x, y) + at(x + 1, y) * 2 + at(x, y + 1) * 4 + at(x + 1, y + 1) * 8]!;
      if (iso) paste(out, tile, (x - y + h - 1) * half, ((x + y) * half) / 2);
      else paste(out, tile, x * width, y * height);
    }
  }
  return out;
}

/** All tiles side by side with a gap, for a proof. */
export function tileBoard(tiles: Raster[], columns = 4, gap = 0.12): Raster {
  const { width, height } = tiles[0]!;
  const space = Math.max(2, Math.round(width * gap));
  const out = emptyRaster(columns * (width + space) - space, Math.ceil(tiles.length / columns) * (height + space) - space);
  for (const [i, tile] of tiles.entries()) paste(out, tile, (i % columns) * (width + space), Math.floor(i / columns) * (height + space));
  return out;
}
