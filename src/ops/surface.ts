import { noiseField, readField, type NoiseField } from './noise.js';
import { sampleBilinear, type Raster } from './raster.js';
import { emptyRaster } from './texture.js';

/*
 * Surface loops: water, lava, fog and waterfalls from one repeating texture.
 *
 * No frame is drawn by the image model. Each frame is the texture with its
 * pixels moved by two noise fields that repeat like the texture does. The
 * fields travel a whole number of their own repeats during the loop, and the
 * texture a whole number of tiles, so the frame after the last one is the
 * first one, and every frame repeats on x and y.
 */

export type SurfaceAnimation = {
  /** Frames of the loop. 3 or 4 are enough for water. */
  frames: number;
  /** Length of the loop. */
  periodMs: number;
  /** Tiles the picture moves during the loop, on x and y. Whole numbers. `[0, 1]`: a waterfall. */
  flow: [number, number];
  /** How far the ripples move a pixel, as a share of the tile. */
  ripple: number;
  /** How much the ripples change the brightness, 0 to 1. For the glints of water. */
  shimmer: number;
  /** Ripples across one tile. */
  cells: number;
};

/** The noise fields are this many px: ripples are wide, so a small field is enough. */
const FIELD = 128;

type Fields = { ax: NoiseField; ay: NoiseField; bx: NoiseField; by: NoiseField };

const fieldsOf = (cells: number): Fields => ({ ax: noiseField(FIELD, cells, 3, 11), ay: noiseField(FIELD, cells, 3, 23), bx: noiseField(FIELD, cells, 3, 37), by: noiseField(FIELD, cells, 3, 53) });

/** The frames of the loop. `tile` repeats on x and y. */
export function surfaceFrames(tile: Raster, animation: SurfaceAnimation): Raster[] {
  const { width, height } = tile;
  const fields = fieldsOf(animation.cells);
  return Array.from({ length: animation.frames }, (_, k) => {
    const p = k / animation.frames;
    const out = emptyRaster(width, height);
    for (let y = 0; y < height; y += 1) {
      const v = (y + 0.5) / height;
      for (let x = 0; x < width; x += 1) {
        const u = (x + 0.5) / width;
        // Field `a` goes down to the right and field `b` up to the left, each one repeat in the loop.
        const dx = readField(fields.ax, u + p, v + p) + readField(fields.bx, u - p, v - p) - 1;
        const dy = readField(fields.ay, u + p, v + p) + readField(fields.by, u - p, v - p) - 1;
        const o = (y * width + x) * 4;
        sampleBilinear(tile, (u - animation.flow[0] * p + dx * animation.ripple) * width, (v - animation.flow[1] * p + dy * animation.ripple) * height, true, out.data, o);
        if (animation.shimmer > 0) {
          const gain = 1 + animation.shimmer * (dx + dy);
          for (let c = 0; c < 3; c += 1) out.data[o + c] = Math.min(255, Math.max(0, Math.round(out.data[o + c]! * gain)));
        }
      }
    }
    return out;
  });
}

/**
 * The two noise fields of a surface as one texture that repeats: `R` moves
 * a pixel on x and `G` on y, 128 is no move. For a game that moves the
 * pixels itself in a shader, in place of the baked frames.
 */
export function noiseTexture(cells: number): Raster {
  const { ax, ay } = fieldsOf(cells);
  const out = emptyRaster(FIELD, FIELD);
  for (let p = 0; p < FIELD * FIELD; p += 1) out.data.set([Math.round(ax.data[p]! * 255), Math.round(ay.data[p]! * 255), 128, 255], p * 4);
  return out;
}

/**
 * Caustics: the net of light lines on the floor of shallow water, as a
 * texture that repeats. It is white with alpha. A game draws it two times
 * over the water with `add` blend and moves the two copies at different
 * speeds. A line is where a noise field crosses its middle value.
 */
export function causticsTexture(size: number, cells: number): Raster {
  const [a, b, warp] = [noiseField(FIELD, cells, 2, 71), noiseField(FIELD, cells, 2, 89), noiseField(FIELD, cells * 2, 2, 97)];
  const out = emptyRaster(size, size);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const [u, v] = [(x + 0.5) / size, (y + 0.5) / size];
      const bend = (readField(warp, u, v) - 0.5) * 0.08;
      // Two nets of lines, added. One net alone looks too regular.
      const line = (field: NoiseField, du: number, dv: number): number => Math.max(0, 1 - Math.abs(readField(field, u + bend + du, v + bend + dv) - 0.5) * 9);
      const light = Math.min(1, line(a, 0, 0) ** 2 + line(b, 0.37, 0.61) ** 2);
      out.data.set([255, 255, 255, Math.round(light * 255)], (y * size + x) * 4);
    }
  }
  return out;
}

/** Frames of one size in one row. */
export function frameRow(frames: Raster[]): Raster {
  const { width, height } = frames[0]!;
  const out = emptyRaster(width * frames.length, height);
  frames.forEach((frame, k) => {
    for (let y = 0; y < height; y += 1) frame.data.copy(out.data, (y * out.width + k * width) * 4, y * width * 4, (y + 1) * width * 4);
  });
  return out;
}
