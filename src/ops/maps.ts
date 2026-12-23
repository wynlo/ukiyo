import { litMask, type LightRules } from './lights.js';
import { distanceTransform, luminance, type Raster } from './raster.js';
import { emptyRaster } from './texture.js';

/*
 * Maps made from a sprite, for light at run time. Each has the size of the
 * sprite, so a sheet of them has the frames of the atlas.
 *
 * - normal: the direction each pixel faces. A 2D light shades the sprite with it.
 * - emissive: the pixels that give light. A game draws them at night with no
 *   shade, and blooms them.
 * - shadow: an ellipse on the ground under the sprite.
 */

export type NormalOptions = {
  /** How far from its edge the shape is rounded, as a share of its shorter side. */
  bevel: number;
  /** How much the brightness of the art adds to the height, 0 to 1. Painted shading becomes false relief at a high value, so the default is low. */
  detail: number;
  /** How steep the relief is. */
  strength: number;
};

export const DEFAULT_NORMAL: NormalOptions = { bevel: 0.18, detail: 0.15, strength: 2 };

/** A box blur of a height field, `radius` px, 2 passes. */
function blur(field: Float32Array, width: number, height: number, radius: number): Float32Array {
  let from: Float32Array = field;
  for (let pass = 0; pass < 2; pass += 1) {
    const across = new Float32Array(from.length);
    const down = new Float32Array(from.length);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        let [sum, n] = [0, 0];
        for (let d = -radius; d <= radius; d += 1) {
          const X = x + d;
          if (X < 0 || X >= width) continue;
          sum += from[y * width + X]!;
          n += 1;
        }
        across[y * width + x] = sum / n;
      }
    }
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        let [sum, n] = [0, 0];
        for (let d = -radius; d <= radius; d += 1) {
          const Y = y + d;
          if (Y < 0 || Y >= height) continue;
          sum += across[Y * width + x]!;
          n += 1;
        }
        down[y * width + x] = sum / n;
      }
    }
    from = down;
  }
  return from;
}

/**
 * The normal map of a sprite (the method of Laigter): the shape rises from
 * its edge like a pillow, and the brightness of the art adds a little relief.
 * `R` is the x of the normal (right is over 128) and `G` its y (up is over
 * 128), as Phaser, Godot and Unity read it. Alpha is that of the sprite.
 */
export function normalMap(sprite: Raster, options: NormalOptions = DEFAULT_NORMAL): Raster {
  const { width, height, data } = sprite;
  const outside = new Uint8Array(width * height);
  let [x0, y0, x1, y1] = [width, height, -1, -1];
  for (let p = 0; p < width * height; p += 1) {
    if (data[p * 4 + 3]! < 128) {
      outside[p] = 1;
      continue;
    }
    const x = p % width;
    const y = (p - x) / width;
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  const out = emptyRaster(width, height);
  if (x1 < 0) return out;
  // The edge of the image is an edge of the shape too.
  const { dist } = distanceTransform(outside, width, height);
  const reach = Math.max(2, Math.min(x1 - x0 + 1, y1 - y0 + 1) * options.bevel);
  let field: Float32Array = new Float32Array(width * height);
  for (let p = 0; p < width * height; p += 1) {
    if (outside[p]) continue;
    const x = p % width;
    const y = (p - x) / width;
    const d = Math.min(dist[p]!, x + 1, y + 1, width - x, height - y);
    const t = Math.min(1, d / reach);
    // A quarter circle: steep at the edge, flat inside.
    const pillow = Math.sqrt(1 - (1 - t) ** 2);
    field[p] = (pillow + (options.detail * luminance(data[p * 4]!, data[p * 4 + 1]!, data[p * 4 + 2]!)) / 255) * reach;
  }
  field = blur(field, width, height, Math.max(1, Math.round(reach / 8)));
  const at = (x: number, y: number): number => field[Math.min(height - 1, Math.max(0, y)) * width + Math.min(width - 1, Math.max(0, x))]!;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const p = y * width + x;
      const alpha = data[p * 4 + 3]!;
      if (alpha === 0) continue;
      const nx = ((at(x - 1, y) - at(x + 1, y)) / 2) * options.strength;
      // y of the image goes down, y of the normal goes up.
      const ny = ((at(x, y + 1) - at(x, y - 1)) / 2) * options.strength;
      const length = Math.hypot(nx, ny, 1);
      out.data.set([Math.round((nx / length) * 127.5 + 127.5), Math.round((ny / length) * 127.5 + 127.5), Math.round((1 / length) * 127.5 + 127.5), alpha], p * 4);
    }
  }
  return out;
}

/** A normal map that faces the viewer everywhere, with the alpha of the sprite. For frames with no map of their own. */
export function flatNormal(sprite: Raster): Raster {
  const out = emptyRaster(sprite.width, sprite.height);
  for (let p = 0; p < sprite.width * sprite.height; p += 1) {
    const alpha = sprite.data[p * 4 + 3]!;
    if (alpha > 0) out.data.set([128, 128, 255, alpha], p * 4);
  }
  return out;
}

/**
 * The emissive map of a sprite: its lit pixels in their own colour, with a
 * soft edge, and nothing else. `all`: every pixel gives light (an effect).
 */
export function emissiveMap(sprite: Raster, rules: LightRules, all = false): Raster {
  const { width, height, data } = sprite;
  if (all) return { data: Buffer.from(data), width, height, channels: 4 };
  const mask = litMask(sprite, 'lit', rules);
  const soft = blur(Float32Array.from(mask), width, height, 1);
  const out = emptyRaster(width, height);
  for (let p = 0; p < width * height; p += 1) {
    const alpha = Math.round(soft[p]! * data[p * 4 + 3]!);
    if (alpha > 0) out.data.set([data[p * 4]!, data[p * 4 + 1]!, data[p * 4 + 2]!, alpha], p * 4);
  }
  return out;
}

/** An ellipse on the ground under a sprite, in its px: centre, and half width and half height. */
export type GroundShadow = { x: number; y: number; rx: number; ry: number };

/**
 * The shadow of a sprite that stands on the ground: as wide as its foot (the
 * lowest fifth of the art), on its lowest row. `flat` is the height of the
 * ellipse over its width: 0.3 from the side, 0.5 for an isometric view.
 */
export function groundShadow(sprite: Raster, flat = 0.3): GroundShadow | undefined {
  const { width, height, data } = sprite;
  let [top, bottom] = [-1, -1];
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (data[(y * width + x) * 4 + 3]! < 128) continue;
      if (top < 0) top = y;
      bottom = y;
      break;
    }
  }
  if (bottom < 0) return undefined;
  let [x0, x1] = [width, -1];
  for (let y = Math.round(bottom - (bottom - top) * 0.2); y <= bottom; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (data[(y * width + x) * 4 + 3]! < 128) continue;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
    }
  }
  const rx = ((x1 - x0 + 1) / 2) * 1.1;
  return { x: (x0 + x1 + 1) / 2, y: bottom + 1, rx, ry: rx * flat };
}
