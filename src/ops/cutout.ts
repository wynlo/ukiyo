import { colorDistance, type Raster, type Rgb } from './raster.js';

/**
 * Background removal.
 *
 * `flood` runs a flood fill from every
 * edge pixel, removing pixels within `threshold` of the background colour.
 * Enclosed background (a hole inside a mug handle) is reached through
 * `fillHoles`, which runs a second pass from any remaining background-coloured
 * pixel that touches an already-removed one.
 *
 * `chroma` removes every pixel near the chroma colour regardless of position.
 *
 * Both are followed by feather and despill.
 *
 * `ink` is for line art on paper, where fills inside a shape are the same white as the paper and
 * the model paints that paper a hazy off-white. Darkness becomes alpha: anything within
 * `INK_PAPER_MARGIN` of the background's luminance is fully transparent, the ink colour fully
 * opaque, and every pixel takes the ink colour, so antialiasing stays smooth on any surface.
 *
 * `black` is for effects that give off light (flame, sparks, glow, steam), drawn on pure black.
 * A pixel is its own colour over black, so alpha is its brightest channel and the colour is the
 * pixel divided by that alpha. Soft edges and glow keep their true alpha.
 */

export type CutoutOptions = {
  mode: 'flood' | 'chroma' | 'ink' | 'black';
  background: Rgb;
  /** Line colour for `ink` mode. */
  ink?: Rgb;
  threshold: number;
  feather: number;
  despill: boolean;
  /** Repaint solid pixels that are a blend of the background and a solid neighbour. Off when unset. */
  unmix?: UnmixOptions;
};

export type UnmixOptions = {
  /** Neighbour search radius in px. */
  radius: number;
  /** Smallest background share a blended pixel may have. */
  minMix: number;
  /** Largest background share a blended pixel may have. */
  maxMix: number;
  /** Largest colour distance from the blend line. */
  maxResidual: number;
};

function floodFromEdges(raster: Raster, background: Rgb, threshold: number): Uint8Array {
  const { width, height, data } = raster;
  const removed = new Uint8Array(width * height);
  const visited = new Uint8Array(width * height);
  const queue: number[] = [];
  const isBackground = (index: number) => {
    const o = index * 4;
    const a = data[o + 3] ?? 255;
    if (a < 24) return true;
    return colorDistance(data[o] ?? 0, data[o + 1] ?? 0, data[o + 2] ?? 0, background.r, background.g, background.b) <= threshold;
  };
  const enqueue = (x: number, y: number) => {
    if (x < 0 || x >= width || y < 0 || y >= height) return;
    const index = y * width + x;
    if (visited[index]) return;
    visited[index] = 1;
    if (!isBackground(index)) return;
    queue.push(index);
  };
  for (let x = 0; x < width; x += 1) {
    enqueue(x, 0);
    enqueue(x, height - 1);
  }
  for (let y = 1; y < height - 1; y += 1) {
    enqueue(0, y);
    enqueue(width - 1, y);
  }
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const index = queue[cursor] ?? 0;
    removed[index] = 1;
    const x = index % width;
    const y = Math.floor(index / width);
    enqueue(x, y - 1);
    enqueue(x - 1, y);
    enqueue(x + 1, y);
    enqueue(x, y + 1);
  }
  return removed;
}

function chromaMask(raster: Raster, background: Rgb, threshold: number): Uint8Array {
  const { width, height, data } = raster;
  const removed = new Uint8Array(width * height);
  for (let i = 0; i < width * height; i += 1) {
    const o = i * 4;
    if (colorDistance(data[o] ?? 0, data[o + 1] ?? 0, data[o + 2] ?? 0, background.r, background.g, background.b) <= threshold) {
      removed[i] = 1;
    }
  }
  return removed;
}

/** Soft alpha near the mask edge: box-blur the removal mask by `radius`. */
function featherAlpha(removed: Uint8Array, width: number, height: number, radius: number): Float32Array {
  const alpha = new Float32Array(width * height);
  for (let i = 0; i < alpha.length; i += 1) alpha[i] = removed[i] ? 0 : 1;
  if (radius <= 0) return alpha;
  const r = Math.ceil(radius);
  const tmp = new Float32Array(alpha.length);
  // horizontal
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let sum = 0;
      let n = 0;
      for (let k = -r; k <= r; k += 1) {
        const xx = x + k;
        if (xx < 0 || xx >= width) continue;
        sum += alpha[y * width + xx]!;
        n += 1;
      }
      tmp[y * width + x] = sum / n;
    }
  }
  // vertical
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let sum = 0;
      let n = 0;
      for (let k = -r; k <= r; k += 1) {
        const yy = y + k;
        if (yy < 0 || yy >= height) continue;
        sum += tmp[yy * width + x]!;
        n += 1;
      }
      alpha[y * width + x] = sum / n;
    }
  }
  // Keep the interior fully opaque and the removed area fully clear; only
  // the band around the edge is soft.
  for (let i = 0; i < alpha.length; i += 1) {
    if (removed[i]) alpha[i] = Math.min(alpha[i]!, 0.999);
    else alpha[i] = Math.max(alpha[i]!, 0.001);
  }
  return alpha;
}

/**
 * Despill: pixels in the soft band take the colour of the nearest solid
 * foreground pixels, so a cream or green halo does not survive into the
 * edge blend.
 */
function despillEdges(raster: Raster, removed: Uint8Array, alpha: Float32Array, radius: number): void {
  const { width, height, data } = raster;
  const r = Math.max(1, Math.ceil(radius) + 1);
  const out = Buffer.from(data);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = y * width + x;
      const a = alpha[i]!;
      if (a >= 0.999 || a <= 0.001) continue;
      let sr = 0;
      let sg = 0;
      let sb = 0;
      let n = 0;
      for (let dy = -r; dy <= r; dy += 1) {
        for (let dx = -r; dx <= r; dx += 1) {
          const xx = x + dx;
          const yy = y + dy;
          if (xx < 0 || xx >= width || yy < 0 || yy >= height) continue;
          const j = yy * width + xx;
          if (removed[j] || alpha[j]! < 0.999) continue;
          const o = j * 4;
          sr += data[o]!;
          sg += data[o + 1]!;
          sb += data[o + 2]!;
          n += 1;
        }
      }
      if (n > 0) {
        const o = i * 4;
        out[o] = Math.round(sr / n);
        out[o + 1] = Math.round(sg / n);
        out[o + 2] = Math.round(sb / n);
      }
    }
  }
  out.copy(data);
}

/**
 * Background blends inside the kept art: a thin seam of red mixed with magenta
 * that sits too far from the background to be keyed out. A solid pixel is a
 * blend when its colour lies within maxResidual of the line from a solid
 * neighbour's colour to the background colour, with a background share in
 * [minMix, maxMix]. It takes the colour of the neighbour with the smallest
 * residual. Alpha does not change. A pixel is left alone when a clean
 * neighbour has nearly its colour, or when two clean neighbours of different
 * colours explain it better (anti-aliasing between two art colours). Blends
 * are found first, so a blend never takes another blend's colour.
 */
function unmixBlends(raster: Raster, alpha: Float32Array, background: Rgb, options: UnmixOptions): number {
  const { width, height, data } = raster;
  const r = Math.max(1, Math.round(options.radius));
  const solid = (j: number) => alpha[j]! >= 0.999;
  const best = (i: number, skip?: Uint8Array, guard?: Uint8Array, minMix = options.minMix): number => {
    const x = i % width;
    const y = (i - x) / width;
    const o = i * 4;
    const pr = data[o]!;
    const pg = data[o + 1]!;
    const pb = data[o + 2]!;
    let found = -1;
    let least = options.maxResidual;
    for (let dy = -r; dy <= r; dy += 1) {
      const yy = y + dy;
      if (yy < 0 || yy >= height) continue;
      for (let dx = -r; dx <= r; dx += 1) {
        const xx = x + dx;
        if ((dx === 0 && dy === 0) || xx < 0 || xx >= width) continue;
        const j = yy * width + xx;
        if (!solid(j) || skip?.[j]) continue;
        const q = j * 4;
        const nr = data[q]!;
        const ng = data[q + 1]!;
        const nb = data[q + 2]!;
        const br = background.r - nr;
        const bg = background.g - ng;
        const bb = background.b - nb;
        const span = br * br + bg * bg + bb * bb;
        if (span < 1) continue;
        const t = ((pr - nr) * br + (pg - ng) * bg + (pb - nb) * bb) / span;
        if (t < minMix || t > options.maxMix) continue;
        const residual = Math.hypot(pr - (nr + t * br), pg - (ng + t * bg), pb - (nb + t * bb));
        if (residual <= least) {
          least = residual;
          found = j;
        }
      }
    }
    if (found < 0 || !guard) return found;
    // Anti-aliasing between two art colours is not a background blend: skip the
    // pixel when two solid, unblended neighbours of clearly different colours
    // explain it better, or when one of them has nearly its colour.
    const near: number[] = [];
    for (let dy = -r; dy <= r; dy += 1) {
      for (let dx = -r; dx <= r; dx += 1) {
        const xx = x + dx;
        const yy = y + dy;
        if ((dx === 0 && dy === 0) || xx < 0 || xx >= width || yy < 0 || yy >= height) continue;
        const j = yy * width + xx;
        if (!solid(j) || guard[j]) continue;
        // An unblended neighbour of nearly the same colour: the pixel is a shade of the art, not a blend.
        const o = j * 4;
        if (Math.hypot(pr - data[o]!, pg - data[o + 1]!, pb - data[o + 2]!) < options.maxResidual * 0.75) return -1;
        near.push(o);
      }
    }
    const apart = 4 * options.maxResidual * options.maxResidual;
    for (let m = 0; m < near.length; m += 1) {
      const ao = near[m]!;
      for (let n = m + 1; n < near.length; n += 1) {
        const bo = near[n]!;
        const er = data[bo]! - data[ao]!;
        const eg = data[bo + 1]! - data[ao + 1]!;
        const eb = data[bo + 2]! - data[ao + 2]!;
        const span = er * er + eg * eg + eb * eb;
        if (span < apart) continue;
        const t = ((pr - data[ao]!) * er + (pg - data[ao + 1]!) * eg + (pb - data[ao + 2]!) * eb) / span;
        if (t < 0.1 || t > 0.9) continue;
        const residual = Math.hypot(pr - (data[ao]! + t * er), pg - (data[ao + 1]! + t * eg), pb - (data[ao + 2]! + t * eb));
        if (residual < least) return -1;
      }
    }
    return found;
  };
  // Find the blends first, so a blend never takes another blend's colour. A blend
  // with only blends round it waits until a neighbour is repainted.
  // Faint blends (half the smallest share) are marked too, so they cannot pass
  // for clean art beside a stronger blend; only blends at minMix and over repaint.
  const candidate = new Uint8Array(width * height);
  for (let i = 0; i < candidate.length; i += 1) if (solid(i) && best(i, undefined, undefined, options.minMix / 2) >= 0) candidate[i] = 1;
  const pending = new Uint8Array(width * height);
  for (let i = 0; i < pending.length; i += 1) if (candidate[i] && best(i, undefined, candidate) >= 0) pending[i] = 1;
  let count = 0;
  for (let pass = 0; pass <= r * 2; pass += 1) {
    const updates: Array<[number, number]> = [];
    for (let i = 0; i < pending.length; i += 1) {
      if (!pending[i]) continue;
      const j = best(i, pending);
      if (j >= 0) updates.push([i, j]);
    }
    if (updates.length === 0) break;
    for (const [i, j] of updates) {
      data[i * 4] = data[j * 4]!;
      data[i * 4 + 1] = data[j * 4 + 1]!;
      data[i * 4 + 2] = data[j * 4 + 2]!;
    }
    for (const [i] of updates) pending[i] = 0;
    count += updates.length;
  }
  return count;
}

const INK_PAPER_MARGIN = 30;

const luminance = ({ r, g, b }: Rgb) => 0.299 * r + 0.587 * g + 0.114 * b;

function inkOnly(raster: Raster, background: Rgb, ink: Rgb): { raster: Raster; removedPixels: number } {
  const paper = luminance(background) - INK_PAPER_MARGIN;
  const span = Math.max(1, paper - luminance(ink));
  let removedPixels = 0;
  for (let i = 0; i < raster.width * raster.height; i += 1) {
    const o = i * 4;
    const level = luminance({ r: raster.data[o]!, g: raster.data[o + 1]!, b: raster.data[o + 2]! });
    const alpha = Math.min(1, Math.max(0, (paper - level) / span));
    if (alpha === 0) removedPixels += 1;
    raster.data[o] = ink.r;
    raster.data[o + 1] = ink.g;
    raster.data[o + 2] = ink.b;
    raster.data[o + 3] = Math.round((raster.data[o + 3] ?? 255) * alpha);
  }
  return { raster, removedPixels };
}

/** Alpha below this is noise of the black background. */
const BLACK_FLOOR = 10;

function fromBlack(raster: Raster): { raster: Raster; removedPixels: number } {
  let removedPixels = 0;
  for (let i = 0; i < raster.width * raster.height; i += 1) {
    const o = i * 4;
    const peak = Math.max(raster.data[o]!, raster.data[o + 1]!, raster.data[o + 2]!);
    // The floor is taken off and the rest is stretched, so the faintest glow starts at 0.
    const alpha = peak <= BLACK_FLOOR ? 0 : Math.round(((peak - BLACK_FLOOR) / (255 - BLACK_FLOOR)) * 255);
    if (alpha === 0) {
      removedPixels += 1;
      raster.data.fill(0, o, o + 4);
      continue;
    }
    for (let c = 0; c < 3; c += 1) raster.data[o + c] = Math.min(255, Math.round((raster.data[o + c]! * 255) / peak));
    raster.data[o + 3] = Math.round(((raster.data[o + 3] ?? 255) * alpha) / 255);
  }
  return { raster, removedPixels };
}

export function cutout(raster: Raster, options: CutoutOptions): { raster: Raster; removedPixels: number } {
  if (options.mode === 'black') return fromBlack(raster);
  if (options.mode === 'ink') return inkOnly(raster, options.background, options.ink ?? { r: 0x33, g: 0x33, b: 0x33 });
  const removed = options.mode === 'chroma' ? chromaMask(raster, options.background, options.threshold) : floodFromEdges(raster, options.background, options.threshold);
  const alpha = featherAlpha(removed, raster.width, raster.height, options.feather);
  if (options.despill) {
    despillEdges(raster, removed, alpha, options.feather);
  }
  if (options.unmix) unmixBlends(raster, alpha, options.background, options.unmix);
  let removedPixels = 0;
  for (let i = 0; i < removed.length; i += 1) {
    const o = i * 4 + 3;
    const value = Math.round((raster.data[o] ?? 255) * alpha[i]!);
    if (removed[i]) removedPixels += 1;
    raster.data[o] = removed[i] ? 0 : value;
  }
  return { raster, removedPixels };
}
