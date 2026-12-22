import type { Box } from '../meta.js';
import type { Raster } from './raster.js';

/**
 * Geometry of isometric sprites. The projection is 2:1 dimetric, the same as
 * an isometric `tileset`: the grid x axis goes right and down, the y axis goes
 * left and down, and an edge falls 1 px for each 2 px. `tile` is the width of
 * one cell in px.
 */

export const FACINGS = ['se', 'sw', 'ne', 'nw'] as const;
export type Facing = (typeof FACINGS)[number];

/** Size in cells along the grid x and y axes. */
export type Footprint = readonly [w: number, d: number];

/** What `final` records for an isometric asset, and `pack` writes to its frame. */
export type IsoMeta = {
  footprint?: [number, number];
  facing?: Facing;
  /** The direction the frame shows when the game mirrors it. */
  flip?: Facing;
  /** An `iso-wall` output: the back wall on the left or on the right of the room. */
  wall?: 'left' | 'right';
  /** An `iso-wall` output: its length in cells. */
  length?: number;
  /** The width of a cell in this frame's px, when `drawn` made the export larger than the grid. */
  tile?: number;
};

/** The angle of a grid edge from the horizontal, in degrees. */
export const EDGE_ANGLE = (Math.atan(0.5) * 180) / Math.PI;

/** The screen position of a grid point, from the point (0, 0). */
export function toScreen(x: number, y: number, tile: number): { x: number; y: number } {
  return { x: ((x - y) * tile) / 2, y: ((x + y) * tile) / 4 };
}

/** The size of a footprint's diamond in px. */
export function diamondSize([w, d]: Footprint, tile: number): { width: number; height: number } {
  return { width: ((w + d) * tile) / 2, height: ((w + d) * tile) / 4 };
}

const MIRROR: Record<Facing, Facing> = { se: 'sw', sw: 'se', ne: 'nw', nw: 'ne' };

/** The direction a frame shows when it is mirrored, or undefined when the target draws that direction itself. */
export function flipOf(facing: Facing, drawn: readonly Facing[]): Facing | undefined {
  return drawn.includes(MIRROR[facing]) ? undefined : MIRROR[facing];
}

/**
 * The point on the ground under the middle of the art, in px: the pivot of
 * art with a footprint. `box` is the art. Its lowest point is the front corner
 * of its base. The base can be smaller than the footprint (a lantern in the
 * middle of a cell), so this looks for the largest base that the art fits:
 * the side corners of a base are higher than its front corner by a quarter of
 * a cell for each cell along the edge.
 */
export function groundCentre(raster: Raster, box: Box, footprint: Footprint, tile: number): { x: number; y: number } {
  const full = diamondSize(footprint, tile);
  // How far the side corners are above the front corner.
  const reach = (Math.max(...footprint) * tile) / 4;
  let left = Infinity;
  let right = -Infinity;
  let share = 0;
  let middle = box.x + box.width / 2;
  for (let up = 0; up < Math.min(reach, box.height); up += 1) {
    const y = box.y + box.height - 1 - up;
    for (let x = box.x; x < box.x + box.width; x += 1) {
      if (raster.data[(y * raster.width + x) * 4 + 3]! < 128) continue;
      left = Math.min(left, x);
      right = Math.max(right, x + 1);
    }
    const s = Math.min(1, (up + 1) / reach);
    // A drawn edge can be steeper than the grid, so the base may be up to a quarter narrower here.
    if (right - left >= full.width * s * 0.75) [share, middle] = [s, (left + right) / 2];
  }
  share = Math.min(share, box.width / full.width);
  return { x: middle, y: box.y + box.height - (full.height * share) / 2 };
}

/** The slope of the points in degrees, or null when they are not on a straight line. `limit` is the largest mean distance in px. */
function slopeOf(points: [x: number, y: number][], limit: number): number | null {
  const n = points.length;
  if (n < 8) return null;
  const mx = points.reduce((sum, p) => sum + p[0], 0) / n;
  const my = points.reduce((sum, p) => sum + p[1], 0) / n;
  let xx = 0;
  let xy = 0;
  for (const [x, y] of points) {
    xx += (x - mx) ** 2;
    xy += (x - mx) * (y - my);
  }
  const slope = xy / xx;
  const rms = Math.sqrt(points.reduce((sum, [x, y]) => sum + (y - my - slope * (x - mx)) ** 2, 0) / n);
  return rms > limit ? null : (Math.atan(slope) * 180) / Math.PI;
}

/**
 * The angles of the two lower edges of the art, in degrees from the
 * horizontal. An edge that is short or not straight gives null: round art and
 * art with legs have no edge to measure.
 */
export function edgeAngles(raster: Raster, box: Box): { left: number | null; right: number | null } {
  const lowest: [x: number, y: number][] = [];
  for (let x = box.x; x < box.x + box.width; x += 1) {
    for (let y = box.y + box.height - 1; y >= box.y; y -= 1) {
      if (raster.data[(y * raster.width + x) * 4 + 3]! < 128) continue;
      lowest.push([x, y]);
      break;
    }
  }
  if (lowest.length === 0) return { left: null, right: null };
  const bottom = Math.max(...lowest.map((p) => p[1]));
  // A corner can be flat for some px: take the middle of its columns.
  const corner = lowest.filter((p) => p[1] >= bottom - 1);
  const at = corner[Math.floor(corner.length / 2)]![0];
  const side = (points: [number, number][]): number | null => {
    if (points.length < box.width * 0.15) return null;
    // The ends are corners, which can be round.
    const cut = Math.round(points.length * 0.15);
    return slopeOf(points.slice(cut, points.length - cut), box.width * 0.015);
  };
  const left = side(lowest.filter((p) => p[0] < at));
  const right = side(lowest.filter((p) => p[0] > at));
  return { left, right: right === null ? null : -right };
}

// ---- walls ----------------------------------------------------------------------------

/** How far column `k` of a wall is moved down. `k` counts from the back corner. It ends on the px row above the floor tiles. */
const drop = (k: number): number => Math.floor((k + 1) / 2);

/** The size of a wall panel `length` cells long and `height` px tall. */
export function wallSize(length: number, height: number, tile: number): { width: number; height: number } {
  const width = (length * tile) / 2;
  if (width % 2 !== 0 || !Number.isInteger(width)) throw new Error(`a wall of ${length} cells is ${width} px wide with a tile of ${tile} px; the width must be an even number`);
  return { width, height: height + width / 2 };
}

/**
 * A front-facing panel as a back wall of a room. Each column moves down by
 * whole px, so panels in a row join with no gap and the panel meets the
 * floor tiles. `shade` is how much darker the wall is, 0 to 1.
 */
export function toWall(panel: Raster, side: 'left' | 'right', shade = 0): Raster {
  const { width, height } = panel;
  if (width % 2 !== 0) throw new Error(`a wall panel is ${width} px wide; the width must be an even number`);
  const out: Raster = { width, height: height + width / 2, data: Buffer.alloc(width * (height + width / 2) * 4), channels: 4 };
  const light = 1 - shade;
  for (let x = 0; x < width; x += 1) {
    const down = drop(side === 'right' ? x : width - 1 - x);
    for (let y = 0; y < height; y += 1) {
      const from = (y * width + x) * 4;
      const to = ((y + down) * width + x) * 4;
      for (let c = 0; c < 3; c += 1) out.data[to + c] = Math.round(panel.data[from + c]! * light);
      out.data[to + 3] = panel.data[from + 3]!;
    }
  }
  return out;
}

/** The front-facing panel of a wall: the reverse of `toWall` with no shade. */
export function fromWall(wall: Raster, side: 'left' | 'right'): Raster {
  const { width } = wall;
  const height = wall.height - width / 2;
  const out: Raster = { width, height, data: Buffer.alloc(width * height * 4), channels: 4 };
  for (let x = 0; x < width; x += 1) {
    const down = drop(side === 'right' ? x : width - 1 - x);
    for (let y = 0; y < height; y += 1) {
      const from = ((y + down) * width + x) * 4;
      wall.data.copy(out.data, (y * width + x) * 4, from, from + 4);
    }
  }
  return out;
}

/** The pivot of a wall as fractions of its frame: the lower end of the back corner. */
export function wallPivot(side: 'left' | 'right', width: number, height: number): { x: number; y: number } {
  return { x: side === 'right' ? 0 : 1, y: (height - width / 2) / height };
}
