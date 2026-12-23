import sharp, { type Sharp } from 'sharp';

export type Raster = {
  data: Buffer;
  width: number;
  height: number;
  /** Always 4 after `readRaster`. */
  channels: 4;
};

export type Rgb = { r: number; g: number; b: number };

export async function readRaster(source: string | Buffer): Promise<Raster> {
  const { data, info } = await sharp(source).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data: Buffer.from(data), width: info.width, height: info.height, channels: 4 };
}

export function toSharp(raster: Raster): Sharp {
  return sharp(raster.data, { raw: { width: raster.width, height: raster.height, channels: 4 } });
}

export async function writePng(raster: Raster, file: string): Promise<void> {
  await toSharp(raster).png().toFile(file);
}

export function parseHex(hex: string): Rgb {
  const clean = hex.replace('#', '');
  const value = Number.parseInt(clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean, 16);
  return { r: (value >> 16) & 255, g: (value >> 8) & 255, b: value & 255 };
}

export function luminance(r: number, g: number, b: number): number {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function colorDistance(r1: number, g1: number, b1: number, r2: number, g2: number, b2: number): number {
  return Math.sqrt((r1 - r2) ** 2 + (g1 - g2) ** 2 + (b1 - b2) ** 2);
}

export function pixel(raster: Raster, x: number, y: number): { r: number; g: number; b: number; a: number } {
  const i = (y * raster.width + x) * 4;
  return { r: raster.data[i] ?? 255, g: raster.data[i + 1] ?? 255, b: raster.data[i + 2] ?? 255, a: raster.data[i + 3] ?? 255 };
}

/**
 * Background colour estimate: 96 border
 * samples, keep the brightest quarter, average them.
 */
export function estimateBackground(raster: Raster): Rgb {
  const { width, height } = raster;
  const samples: { r: number; g: number; b: number; a: number }[] = [];
  const count = 24;
  for (let i = 0; i < count; i += 1) {
    const x = Math.round((i / (count - 1)) * (width - 1));
    const y = Math.round((i / (count - 1)) * (height - 1));
    samples.push(pixel(raster, x, 0), pixel(raster, x, height - 1), pixel(raster, 0, y), pixel(raster, width - 1, y));
  }
  const opaque = samples.filter((p) => p.a > 245).sort((a, b) => luminance(b.r, b.g, b.b) - luminance(a.r, a.g, a.b));
  const chosen = opaque.slice(0, Math.max(4, Math.ceil(samples.length * 0.25)));
  const source = chosen.length > 0 ? chosen : samples;
  return source.reduce(
    (sum, p) => ({ r: sum.r + p.r / source.length, g: sum.g + p.g / source.length, b: sum.b + p.b / source.length }),
    { r: 0, g: 0, b: 0 },
  );
}

/**
 * Visits the connected regions of the pixels where `inside` is true, in scan
 * order, and returns the index of the region of each pixel (-1 outside them).
 * Regions join across 4 or 8 neighbours. With `same`, two neighbours join only
 * when it is true for them. `visit` gets the pixels in the order of the fill.
 */
export function eachRegion(
  width: number,
  height: number,
  neighbours: 4 | 8,
  inside: (p: number) => boolean,
  visit: (pixels: number[], id: number) => void,
  same?: (p: number, q: number) => boolean,
): Int32Array {
  const around = neighbours === 8 ? AROUND_8 : AROUND_4;
  const label = new Int32Array(width * height).fill(-1);
  const stack: number[] = [];
  let id = 0;
  for (let start = 0; start < label.length; start += 1) {
    if (label[start] !== -1 || !inside(start)) continue;
    const pixels: number[] = [];
    label[start] = id;
    stack.push(start);
    while (stack.length > 0) {
      const p = stack.pop()!;
      pixels.push(p);
      const x = p % width;
      const y = (p - x) / width;
      for (const [ox, oy] of around) {
        const nx = x + ox;
        const ny = y + oy;
        if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
        const q = ny * width + nx;
        if (label[q] !== -1 || !inside(q) || (same && !same(p, q))) continue;
        label[q] = id;
        stack.push(q);
      }
    }
    visit(pixels, id);
    id += 1;
  }
  return label;
}

const AROUND_4 = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const;
const AROUND_8 = [[-1, -1], [0, -1], [1, -1], [-1, 0], [1, 0], [-1, 1], [0, 1], [1, 1]] as const;

/** Hue in degrees, saturation and value 0-1. */
export function hsv(r: number, g: number, b: number): [number, number, number] {
  const R = r / 255;
  const G = g / 255;
  const B = b / 255;
  const max = Math.max(R, G, B);
  const d = max - Math.min(R, G, B);
  let h = 0;
  if (d > 0) {
    h = max === R ? ((G - B) / d + 6) % 6 : max === G ? (B - R) / d + 2 : (R - G) / d + 4;
    h *= 60;
  }
  return [h, max > 0 ? d / max : 0, max];
}

/** One step of a 3x3 dilation (`grow`) or erosion of a 0/1 mask. Outside the mask is 0. */
export function morph(mask: Uint8Array, width: number, height: number, grow: boolean): Uint8Array {
  const out = new Uint8Array(mask.length);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let v = grow ? 0 : 1;
      for (let dy = -1; dy <= 1 && v === (grow ? 0 : 1); dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          const X = x + dx;
          const Y = y + dy;
          const s = X < 0 || Y < 0 || X >= width || Y >= height ? 0 : mask[Y * width + X]!;
          if (grow && s) v = 1;
          if (!grow && !s) v = 0;
        }
      }
      out[y * width + x] = v;
    }
  }
  return out;
}

/**
 * Exact Euclidean distance transform (Felzenszwalb and Huttenlocher) with the
 * index of the nearest feature pixel. `feature[p] = 1` marks the sources.
 */
export function distanceTransform(feature: Uint8Array, w: number, h: number): { dist: Float64Array; nearest: Int32Array } {
  const INF = 1e20;
  const n = w * h;
  const f = new Float64Array(n);
  const idx = new Int32Array(n).fill(-1);
  for (let p = 0; p < n; p += 1) if (feature[p]) { f[p] = 0; idx[p] = p; } else f[p] = INF;
  const size = Math.max(w, h);
  const v = new Int32Array(size);
  const z = new Float64Array(size + 1);
  const line = new Float64Array(size);
  const lineIdx = new Int32Array(size);
  const outD = new Float64Array(size);
  const outI = new Int32Array(size);
  const pass = (len: number) => {
    let k = 0;
    v[0] = 0;
    z[0] = -INF;
    z[1] = INF;
    for (let q = 1; q < len; q += 1) {
      let s = (line[q]! + q * q - (line[v[k]!]! + v[k]! * v[k]!)) / (2 * q - 2 * v[k]!);
      while (s <= z[k]!) {
        k -= 1;
        s = (line[q]! + q * q - (line[v[k]!]! + v[k]! * v[k]!)) / (2 * q - 2 * v[k]!);
      }
      k += 1;
      v[k] = q;
      z[k] = s;
      z[k + 1] = INF;
    }
    k = 0;
    for (let q = 0; q < len; q += 1) {
      while (z[k + 1]! < q) k += 1;
      const d = q - v[k]!;
      outD[q] = d * d + line[v[k]!]!;
      outI[q] = lineIdx[v[k]!]!;
    }
  };
  for (let x = 0; x < w; x += 1) {
    for (let y = 0; y < h; y += 1) { line[y] = f[y * w + x]!; lineIdx[y] = idx[y * w + x]!; }
    pass(h);
    for (let y = 0; y < h; y += 1) { f[y * w + x] = outD[y]!; idx[y * w + x] = outI[y]!; }
  }
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) { line[x] = f[y * w + x]!; lineIdx[x] = idx[y * w + x]!; }
    pass(w);
    for (let x = 0; x < w; x += 1) { f[y * w + x] = outD[x]!; idx[y * w + x] = outI[x]!; }
  }
  const dist = new Float64Array(n);
  for (let p = 0; p < n; p += 1) dist[p] = Math.sqrt(f[p]!);
  return { dist, nearest: idx };
}

/**
 * Bilinear sample at a px position, alpha-weighted. With `wrap` the raster
 * repeats, else the position is held at the edge. Writes RGBA to `out` at `o`.
 */
export function sampleBilinear(source: Raster, x: number, y: number, wrap: boolean, out: Uint8Array | Buffer, o: number): void {
  const { width, height, data } = source;
  const fx = x - 0.5;
  const fy = y - 0.5;
  const xf = Math.floor(fx);
  const yf = Math.floor(fy);
  const tx = fx - xf;
  const ty = fy - yf;
  // Written out with no helper calls: this runs for each px of each frame of a surface loop.
  let [x0, x1, y0, y1] = [xf, xf + 1, yf, yf + 1];
  if (wrap) {
    x0 = ((x0 % width) + width) % width;
    y0 = ((y0 % height) + height) % height;
    x1 = x0 + 1 === width ? 0 : x0 + 1;
    y1 = y0 + 1 === height ? 0 : y0 + 1;
  } else {
    x0 = Math.min(width - 1, Math.max(0, x0));
    x1 = Math.min(width - 1, Math.max(0, x1));
    y0 = Math.min(height - 1, Math.max(0, y0));
    y1 = Math.min(height - 1, Math.max(0, y1));
  }
  const p00 = (y0 * width + x0) * 4;
  const p10 = (y0 * width + x1) * 4;
  const p01 = (y1 * width + x0) * 4;
  const p11 = (y1 * width + x1) * 4;
  const a00 = data[p00 + 3]! * (1 - tx) * (1 - ty);
  const a10 = data[p10 + 3]! * tx * (1 - ty);
  const a01 = data[p01 + 3]! * (1 - tx) * ty;
  const a11 = data[p11 + 3]! * tx * ty;
  const a = a00 + a10 + a01 + a11;
  if (a <= 0) {
    out[o] = out[o + 1] = out[o + 2] = out[o + 3] = 0;
    return;
  }
  out[o] = Math.round((data[p00]! * a00 + data[p10]! * a10 + data[p01]! * a01 + data[p11]! * a11) / a);
  out[o + 1] = Math.round((data[p00 + 1]! * a00 + data[p10 + 1]! * a10 + data[p01 + 1]! * a01 + data[p11 + 1]! * a11) / a);
  out[o + 2] = Math.round((data[p00 + 2]! * a00 + data[p10 + 2]! * a10 + data[p01 + 2]! * a01 + data[p11 + 2]! * a11) / a);
  out[o + 3] = Math.round(a);
}
