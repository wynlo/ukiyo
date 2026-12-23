import { emptyRaster, smoothstep } from './texture.js';
import { luminance, type Raster } from './raster.js';

/*
 * Effect clips: a row of frames on one image becomes frames of one size that
 * play as a clip.
 *
 * An image model does not draw a sequence that ends where it starts. A loop
 * is made from more frames than it has: the frames before the first frame of
 * the loop are mixed into its last frames, so the last frame leads into the
 * first one (the method of Unity's Image Sequencer and of "Video Textures",
 * Schödl 2000).
 */

/** Alpha under this is not part of the effect when its box is measured. */
const SOLID = 24;

/**
 * How many frames a row has, counted from its art. An image model does not
 * always draw the number of frames that the prompt asks for. Returns null
 * when the art gives no clear count: for example sparks, where one frame is
 * several separate marks.
 */
export function countFrames(raster: Raster): number | null {
  const { width, height, data } = raster;
  const used = new Uint8Array(width);
  for (let x = 0; x < width; x += 1) {
    for (let y = 0; y < height; y += 1) {
      if (data[(y * width + x) * 4 + 3]! < SOLID) continue;
      used[x] = 1;
      break;
    }
  }
  // Runs of columns with art. A gap narrower than 1% of the row is part of a frame.
  const gap = Math.max(2, Math.round(width * 0.01));
  const runs: [number, number][] = [];
  for (let x = 0; x < width; x += 1) {
    if (!used[x]) continue;
    const last = runs[runs.length - 1];
    if (last && x - last[1] <= gap) last[1] = x;
    else runs.push([x, x]);
  }
  if (runs.length < 2) return null;
  // Frames are in equal cells, so their centres are at equal steps.
  const centres = runs.map(([from, to]) => (from + to) / 2);
  const steps = centres.slice(1).map((centre, i) => centre - centres[i]!);
  const mean = steps.reduce((sum, step) => sum + step, 0) / steps.length;
  if (steps.some((step) => Math.abs(step - mean) > mean * 0.2)) return null;
  // The row is `count` cells wide, with the first and last centre half a cell from its ends.
  return Math.abs(width / mean - runs.length) < 0.5 ? runs.length : null;
}

/**
 * The frames of a row, cut at the emptiest column near each cell border.
 * `raster` has its background removed. A cell that the model drew a little
 * wide or narrow keeps all of its frame.
 */
export function splitRow(raster: Raster, count: number): Raster[] {
  const { width, height, data } = raster;
  const energy = new Float64Array(width);
  for (let x = 0; x < width; x += 1) {
    let sum = 0;
    for (let y = 0; y < height; y += 1) sum += data[(y * width + x) * 4 + 3]!;
    energy[x] = sum;
  }
  const cell = width / count;
  const reach = Math.floor(cell / 4);
  const smooth = (x: number): number => {
    let sum = 0;
    for (let d = -2; d <= 2; d += 1) sum += energy[Math.min(width - 1, Math.max(0, x + d))]!;
    return sum;
  };
  const cuts = [0];
  for (let k = 1; k < count; k += 1) {
    const centre = Math.round(k * cell);
    let best = centre;
    for (let x = centre - reach; x <= centre + reach; x += 1) {
      // The nearest of two equal columns wins, so empty gaps are cut at the cell border.
      if (smooth(x) < smooth(best) || (smooth(x) === smooth(best) && Math.abs(x - centre) < Math.abs(best - centre))) best = x;
    }
    cuts.push(best);
  }
  cuts.push(width);
  return Array.from({ length: count }, (_, k) => {
    const [x0, x1] = [cuts[k]!, cuts[k + 1]!];
    const out = emptyRaster(x1 - x0, height);
    for (let y = 0; y < height; y += 1) data.copy(out.data, y * out.width * 4, (y * width + x0) * 4, (y * width + x1) * 4);
    return out;
  });
}

/** Fades the alpha to 0 over `share` of the frame at each side, so art that a cell border cut has no hard line. */
export function fadeBorders(frame: Raster, share = 0.04): void {
  const { width, height, data } = frame;
  const [bx, by] = [Math.max(1, width * share), Math.max(1, height * share)];
  for (let y = 0; y < height; y += 1) {
    const fy = smoothstep(0, 1, Math.min(y + 0.5, height - y - 0.5) / by);
    for (let x = 0; x < width; x += 1) {
      const fx = smoothstep(0, 1, Math.min(x + 0.5, width - x - 0.5) / bx);
      if (fx * fy >= 1) continue;
      const o = (y * width + x) * 4 + 3;
      data[o] = Math.round(data[o]! * fx * fy);
    }
  }
}

/** Alpha from which a px is part of the glow of a frame. */
const FAINT = 3;

type Placed = { frame: Raster; x: number; y: number; left: number; right: number; up: number; down: number } | null;

/** The point of a frame that stays in place, and how far its art reaches from it. */
function measure(frame: Raster, anchor: 'bottom' | 'center'): Placed {
  const { width, height, data } = frame;
  let [x0, y0, x1, y1] = [width, height, -1, -1];
  // The glow reaches further than the art that sets the anchor. The canvas must hold all of it, or an `add` effect shows a rectangle.
  let [gx0, gy0, gx1, gy1] = [width, height, -1, -1];
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const alpha = data[(y * width + x) * 4 + 3]!;
      if (alpha < FAINT) continue;
      if (x < gx0) gx0 = x;
      if (x > gx1) gx1 = x;
      if (y < gy0) gy0 = y;
      if (y > gy1) gy1 = y;
      if (alpha < SOLID) continue;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  }
  if (x1 < 0) return null;
  // A flame leans and changes height, but its base does not move. The base is the lowest quarter of the art.
  const from = anchor === 'bottom' ? Math.round(y1 - (y1 - y0) * 0.25) : y0;
  let [sx, sy, sum] = [0, 0, 0];
  for (let y = from; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      const a = data[(y * width + x) * 4 + 3]!;
      sx += (x + 0.5) * a;
      sy += (y + 0.5) * a;
      sum += a;
    }
  }
  const x = sum > 0 ? sx / sum : (x0 + x1 + 1) / 2;
  const y = anchor === 'bottom' ? y1 + 1 : sum > 0 ? sy / sum : (y0 + y1 + 1) / 2;
  return { frame, x, y, left: x - gx0, right: gx1 + 1 - x, up: y - gy0, down: gy1 + 1 - y };
}

/**
 * Every frame on a canvas of one size, with its anchor point on one place:
 * the bottom centre of the canvas, or its centre. A frame with no art stays empty.
 */
export function alignFrames(frames: Raster[], anchor: 'bottom' | 'center', margin = 2): Raster[] {
  const placed = frames.map((frame) => measure(frame, anchor));
  const some = placed.filter((p): p is NonNullable<Placed> => p !== null);
  if (some.length === 0) throw new Error('every frame is empty: the image has no effect on a black background');
  const side = Math.ceil(Math.max(...some.map((p) => Math.max(p.left, p.right)))) + margin;
  const up = Math.ceil(Math.max(...some.map((p) => p.up))) + margin;
  const down = anchor === 'bottom' ? 0 : Math.ceil(Math.max(...some.map((p) => p.down))) + margin;
  const [width, height] = [side * 2, anchor === 'bottom' ? up : Math.max(up, down) * 2];
  const [ax, ay] = [side, anchor === 'bottom' ? height : height / 2];
  return placed.map((p) => {
    const out = emptyRaster(width, height);
    if (!p) return out;
    const [dx, dy] = [Math.round(ax - p.x), Math.round(ay - p.y)];
    for (let y = 0; y < p.frame.height; y += 1) {
      const Y = y + dy;
      if (Y < 0 || Y >= height) continue;
      for (let x = 0; x < p.frame.width; x += 1) {
        const X = x + dx;
        if (X < 0 || X >= width) continue;
        const o = (y * p.frame.width + x) * 4;
        if (p.frame.data[o + 3] === 0) continue;
        p.frame.data.copy(out.data, (Y * width + X) * 4, o, o + 4);
      }
    }
    return out;
  });
}

/** A frame as a small premultiplied picture, for comparing frames. */
function thumb(frame: Raster, size = 32): Float32Array {
  const out = new Float32Array(size * size * 4);
  const count = new Float32Array(size * size);
  const { width, height, data } = frame;
  for (let y = 0; y < height; y += 1) {
    const ty = Math.min(size - 1, Math.floor((y * size) / height));
    for (let x = 0; x < width; x += 1) {
      const t = ty * size + Math.min(size - 1, Math.floor((x * size) / width));
      const o = (y * width + x) * 4;
      const a = data[o + 3]! / 255;
      out[t * 4] = out[t * 4]! + data[o]! * a;
      out[t * 4 + 1] = out[t * 4 + 1]! + data[o + 1]! * a;
      out[t * 4 + 2] = out[t * 4 + 2]! + data[o + 2]! * a;
      out[t * 4 + 3] = out[t * 4 + 3]! + data[o + 3]!;
      count[t] = count[t]! + 1;
    }
  }
  for (let t = 0; t < count.length; t += 1) if (count[t]! > 0) for (let c = 0; c < 4; c += 1) out[t * 4 + c] = out[t * 4 + c]! / count[t]!;
  return out;
}

/** How different two frames are: the root mean square of their difference, 0 to 255. */
function distance(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) sum += (a[i]! - b[i]!) ** 2;
  return Math.sqrt(sum / a.length);
}

/** `a` and `b` mixed, `t` of `b`. Colours are mixed by their alpha. */
function mix(a: Raster, b: Raster, t: number): Raster {
  const out = emptyRaster(a.width, a.height);
  for (let o = 0; o < out.data.length; o += 4) {
    const wa = a.data[o + 3]! * (1 - t);
    const wb = b.data[o + 3]! * t;
    const alpha = wa + wb;
    if (alpha <= 0) continue;
    for (let c = 0; c < 3; c += 1) out.data[o + c] = Math.round((a.data[o + c]! * wa + b.data[o + c]! * wb) / alpha);
    out.data[o + 3] = Math.round(alpha);
  }
  return out;
}

export type LoopResult = {
  frames: Raster[];
  /** Index of the source frame the loop starts on. */
  start: number;
  /** How many of its last frames are mixed with the frames before the start. */
  blended: number;
  /** The largest step of the loop over the largest step between source frames. 1 or less: no jump. */
  closure: number;
};

/**
 * The largest step of a loop over the largest step of `of`. The step from
 * the last frame to the first is included in the first, and not in the
 * second. `of` is the frames themselves, or the source of a loop. At 1 or
 * less, no step of the loop is larger than a step the source has.
 */
export function loopClosure(frames: Raster[], of: Raster[] = frames): number {
  const small = frames.map((frame) => thumb(frame));
  const source = of === frames ? small : of.map((frame) => thumb(frame));
  const usual = Math.max(0, ...source.slice(1).map((frame, i) => distance(source[i]!, frame)));
  let largest = 0;
  for (let i = 0; i < small.length; i += 1) largest = Math.max(largest, distance(small[i]!, small[(i + 1) % small.length]!));
  return usual > 0 ? largest / usual : 1;
}

/**
 * A loop of `count` frames from a longer sequence in time order. The loop is
 * `source[start .. start + count)`. Its last `blended` frames are mixed with
 * the frames before `start`, more with each frame. The last frame is mostly
 * `source[start - 1]`, so the first frame of the loop follows it. `start` is
 * the position where the mixed frames differ least.
 */
export function buildLoop(source: Raster[], count: number): LoopResult {
  if (source.length < count) throw new Error(`a loop of ${count} frames needs at least ${count} source frames, and there are ${source.length}`);
  const blended = Math.min(Math.floor(count / 2), source.length - count);
  if (blended === 0) return { frames: source.slice(0, count), start: 0, blended: 0, closure: loopClosure(source.slice(0, count)) };
  const small = source.map((frame) => thumb(frame));
  let [start, cost] = [blended, Infinity];
  for (let a = blended; a + count <= source.length; a += 1) {
    let sum = 0;
    for (let k = count - blended; k < count; k += 1) sum += distance(small[a + k]!, small[a + k - count]!);
    // The step from the last frame to the first is this step of the source.
    sum += distance(small[a - 1]!, small[a]!);
    if (sum < cost) [start, cost] = [a, sum];
  }
  const frames = Array.from({ length: count }, (_, k) => {
    const own = source[start + k]!;
    const into = k - (count - blended);
    // `blended + 1` equal steps go from one run of frames to the other. The last of them is the step to the first frame.
    return into < 0 ? own : mix(own, source[start + k - count]!, (into + 1) / (blended + 1));
  });
  return { frames, start, blended, closure: loopClosure(frames, source) };
}

/** The light a frame gives: the sum of alpha times brightness. */
export function frameEnergy(frame: Raster): number {
  let sum = 0;
  for (let o = 0; o < frame.data.length; o += 4) sum += (frame.data[o + 3]! / 255) * luminance(frame.data[o]!, frame.data[o + 1]!, frame.data[o + 2]!);
  return sum;
}

/**
 * Brings the light of each frame towards the mean of the sequence, by at
 * most `limit`. Frames of two images differ a little in strength, and that
 * shows as a flash once in each turn of the loop.
 */
export function evenEnergy(frames: Raster[], limit = 0.15): void {
  const energy = frames.map(frameEnergy);
  const mean = energy.reduce((sum, e) => sum + e, 0) / frames.length;
  frames.forEach((frame, i) => {
    if (energy[i]! <= 0) return;
    const gain = Math.min(1 + limit, Math.max(1 - limit, mean / energy[i]!));
    for (let o = 3; o < frame.data.length; o += 4) frame.data[o] = Math.min(255, Math.round(frame.data[o]! * gain));
  });
}

/** Fades the glow on the lowest rows of a frame to 0, over `share` of its height. Solid art keeps its alpha. */
export function fadeBase(frame: Raster, share = 0.02): void {
  const { width, height, data } = frame;
  const rows = Math.max(1, Math.round(height * share));
  for (let y = height - rows; y < height; y += 1) {
    const keep = smoothstep(0, 1, (height - y - 0.5) / rows);
    for (let x = 0; x < width; x += 1) {
      const o = (y * width + x) * 4 + 3;
      if (data[o]! < SOLID) data[o] = Math.round(data[o]! * keep);
    }
  }
}

/** Fades the last `over` frames of a one-shot clip towards transparent, and towards the colour of the effect. The last frame fades most. */
export function fadeOut(frames: Raster[], over = 2): void {
  // The colour of the effect: the mean colour of its frames, with its largest channel at 1.
  const sum = [0, 0, 0];
  for (const frame of frames) {
    for (let o = 0; o < frame.data.length; o += 4) for (let c = 0; c < 3; c += 1) sum[c]! += frame.data[o + c]! * frame.data[o + 3]!;
  }
  const top = Math.max(...sum);
  const tint = top > 0 ? sum.map((channel) => channel / top) : [1, 1, 1];
  for (let k = 0; k < Math.min(over, frames.length - 1); k += 1) {
    const frame = frames[frames.length - 1 - k]!;
    const keep = (k + 1) / (over + 1);
    for (let o = 0; o < frame.data.length; o += 4) {
      // A white core at low alpha looks grey when it is drawn as light, so the core takes the colour of the effect as it fades.
      for (let c = 0; c < 3; c += 1) frame.data[o + c] = Math.round(frame.data[o + c]! * tint[c]! ** (2 * (1 - keep)));
      frame.data[o + 3] = Math.round(frame.data[o + 3]! * keep);
    }
  }
}
