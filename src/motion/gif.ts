import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { fileSha } from '../approved.js';
import type { ResolvedConfig } from '../config.js';
import type { Manifest, Target } from '../manifest.js';
import { readMeta, targetDir, writeMeta } from '../meta.js';
import { simulate, type Emitter } from '../ops/particles.js';
import { luminance, parseHex, readRaster, type Raster, type Rgb } from '../ops/raster.js';
import { sceneAt, sceneBounds, timeline, type Mesh } from './pose.js';
import { finalScene, isMultipart, type SceneArt } from './scene.js';

/**
 * The confirmation GIF of multipart art: each clip in turn, with its name
 * below. It is for review only. `pack` does not read it.
 */

/** Raise this when the GIF of the same art changes. */
const RENDERER = 1;
const LABEL_HEIGHT = 34;
const MARGIN = 10;
const MAX_BYTES = 3 * 1024 * 1024;
/** Longest side of the art in px and ms per frame. A file over `MAX_BYTES` is made again with the next entry. */
const QUALITY = [{ size: 400, stepMs: 50 }, { size: 400, stepMs: 80 }, { size: 300, stepMs: 80 }, { size: 220, stepMs: 100 }] as const;

export function motionGifPath(config: ResolvedConfig, target: string): string {
  return path.join(targetDir(config, target), 'motion.gif');
}

/** Art with its colours multiplied by its alpha, so that its edges blend without a fringe. */
function premultiply(raster: Raster): Raster {
  const data = Buffer.from(raster.data);
  for (let i = 0; i < data.length; i += 4) {
    const a = data[i + 3]! / 255;
    for (let c = 0; c < 3; c += 1) data[i + c] = Math.round(data[i + c]! * a);
  }
  return { ...raster, data };
}

/** Draws a mesh into an RGB frame. `toPx` maps the art's px to the frame's px. */
function drawMesh(out: Buffer, width: number, height: number, stride: number, start: number, mesh: Mesh, art: Raster, toPx: (x: number, y: number) => [number, number]): void {
  // Two triangles over the full height of a bent column tear a pattern at the diagonal, so the column is cut into rows.
  const rows = mesh.columns > 1 ? 12 : 1;
  const corner = (column: number, row: number): [number, number, number, number] => {
    const [i, f, along] = [column * 4, row / rows, column / mesh.columns];
    const at = (k: number) => mesh.points[i + k]! + (mesh.points[i + k + 2]! - mesh.points[i + k]!) * f;
    const [x, y] = toPx(at(0), at(1));
    return mesh.across ? [x, y, along, f] : [x, y, 1 - f, along];
  };
  for (let i = 0; i < mesh.columns * rows * 2; i += 1) {
    const cell = Math.floor(i / 2);
    const [column, row] = [Math.floor(cell / rows), cell % rows];
    let [a, b, c] = i % 2 ? [corner(column, row + 1), corner(column + 1, row), corner(column + 1, row + 1)] : [corner(column, row), corner(column + 1, row), corner(column, row + 1)];
    let area = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    if (Math.abs(area) < 1e-9) continue;
    if (area < 0) [b, c, area] = [c, b, -area];
    // A px on an edge belongs to one of the two triangles only, so a seam is not drawn twice.
    const owns = (p: typeof a, q: typeof a) => q[1] < p[1] || (q[1] === p[1] && q[0] > p[0]);
    const [oa, ob, oc] = [owns(b, c), owns(c, a), owns(a, b)];
    const y0 = Math.max(0, Math.floor(Math.min(a[1], b[1], c[1]) - 0.5));
    const y1 = Math.min(height - 1, Math.ceil(Math.max(a[1], b[1], c[1])));
    const x0 = Math.max(0, Math.floor(Math.min(a[0], b[0], c[0]) - 0.5));
    const x1 = Math.min(width - 1, Math.ceil(Math.max(a[0], b[0], c[0])));
    for (let y = y0; y <= y1; y += 1) {
      for (let x = x0; x <= x1; x += 1) {
        const [px, py] = [x + 0.5, y + 0.5];
        const wa = (c[0] - b[0]) * (py - b[1]) - (c[1] - b[1]) * (px - b[0]);
        const wb = (a[0] - c[0]) * (py - c[1]) - (a[1] - c[1]) * (px - c[0]);
        const wc = (b[0] - a[0]) * (py - a[1]) - (b[1] - a[1]) * (px - a[0]);
        if (wa < 0 || wb < 0 || wc < 0 || (wa === 0 && !oa) || (wb === 0 && !ob) || (wc === 0 && !oc)) continue;
        const u = ((wa * a[2] + wb * b[2] + wc * c[2]) / area) * art.width - 0.5;
        const v = ((wa * a[3] + wb * b[3] + wc * c[3]) / area) * art.height - 0.5;
        const u0 = Math.floor(u);
        const v0 = Math.floor(v);
        let [r, g, bl, al] = [0, 0, 0, 0];
        for (let oy = 0; oy < 2; oy += 1) {
          const ty = v0 + oy;
          if (ty < 0 || ty >= art.height) continue;
          for (let ox = 0; ox < 2; ox += 1) {
            const tx = u0 + ox;
            if (tx < 0 || tx >= art.width) continue;
            const w = (ox ? u - u0 : 1 - u + u0) * (oy ? v - v0 : 1 - v + v0);
            const j = (ty * art.width + tx) * 4;
            r += art.data[j]! * w;
            g += art.data[j + 1]! * w;
            bl += art.data[j + 2]! * w;
            al += art.data[j + 3]! * w;
          }
        }
        if (al < 0.5) continue;
        const o = start + y * stride + x * 3;
        const keep = 1 - al / 255;
        const light = 1 + mesh.glow;
        out[o] = Math.min(255, Math.round(out[o]! * keep + r * light));
        out[o + 1] = Math.min(255, Math.round(out[o + 1]! * keep + g * light));
        out[o + 2] = Math.min(255, Math.round(out[o + 2]! * keep + bl * light));
      }
    }
  }
}

async function labelStrip(text: string, width: number, background: Rgb): Promise<Buffer> {
  const ink = luminance(background.r, background.g, background.b) > 128 ? '#222' : '#fff';
  const clean = text.replace(/[&<>]/g, (c) => `&#${c.charCodeAt(0)};`);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${LABEL_HEIGHT}"><text x="${width / 2}" y="22" text-anchor="middle" font-family="Helvetica, Arial, sans-serif" font-size="17" font-weight="bold" fill="${ink}">${clean}</text></svg>`;
  return sharp(Buffer.from(svg)).flatten({ background }).removeAlpha().raw().toBuffer();
}

/** The style's background. A key colour such as pure green hides the art's edges, and white hides white art, so both are replaced. */
export function previewBackground(config: ResolvedConfig): string {
  const color = config.styleGuide.canvas.backgroundColor;
  const { r, g, b } = parseHex(color);
  if (Math.max(r, g, b) - Math.min(r, g, b) > 140) return '#7fb2c9';
  return luminance(r, g, b) > 240 ? '#e3e3e6' : color;
}

/** A PNG: a file or its bytes. */
export type ArtSource = string | Buffer;

export type MotionGif = { gif: Buffer; width: number; height: number; frames: number; labels: string[] };

type Textures = { view: Map<string, Raster>; side: Map<string, Raster> };

async function loadTextures({ scene, art }: SceneArt<ArtSource>, scale: number): Promise<Textures> {
  const textures: Textures = { view: new Map(), side: new Map() };
  for (const set of ['view', 'side'] as const) {
    const view = set === 'view' ? scene.view : scene.side;
    for (const part of view?.parts ?? []) {
      const small = await sharp(art[set][part.id]!).resize(Math.max(1, Math.round(part.width * scale)), Math.max(1, Math.round(part.height * scale)), { fit: 'fill' }).png().toBuffer();
      textures[set].set(part.id, premultiply(await readRaster(small)));
    }
  }
  return textures;
}

/** Encodes RGB frames that are stacked top to bottom. */
export function encodeGif(frames: Buffer, width: number, height: number, count: number, stepMs: number): Promise<Buffer> {
  return sharp(frames, { raw: { width, height: height * count, channels: 3, pageHeight: height }, limitInputPixels: false })
    .gif({ loop: 0, delay: Array.from({ length: count }, () => stepMs), dither: 0, effort: 7, interFrameMaxError: 2, keepDuplicateFrames: true })
    .toBuffer();
}

/** The rest pose as a PNG that fits in `maxWidth` x `maxHeight` (at most 2x), and how to place art px on it. */
export type Still = { png: Buffer; width: number; height: number; scale: number; toPx: (x: number, y: number) => [number, number] };

export async function renderStill({ scene: full, art }: SceneArt<ArtSource>, background: string, maxWidth: number, maxHeight: number): Promise<Still> {
  // The view alone, so that its own root is the origin.
  const scene = { view: full.view };
  const bounds = sceneBounds(scene, []);
  const scale = Math.min(2, maxWidth / bounds.width, maxHeight / bounds.height);
  const [width, height] = [Math.max(1, Math.ceil(bounds.width * scale)), Math.max(1, Math.ceil(bounds.height * scale))];
  const back = parseHex(background);
  const out = Buffer.alloc(width * height * 3);
  for (let i = 0; i < out.length; i += 3) out.set([back.r, back.g, back.b], i);
  const textures = await loadTextures({ scene, art }, scale);
  const place = (x: number, y: number): [number, number] => [(x - bounds.x) * scale, (y - bounds.y) * scale];
  for (const mesh of sceneAt(scene, undefined, 0)) drawMesh(out, width, height, width * 3, 0, mesh, textures[mesh.set].get(mesh.id)!, place);
  // `sceneAt` puts the joint of the root at 0, 0. Lights are measured from the root's top left corner.
  const root = scene.view.parts.find((part) => part.id === scene.view.root)!;
  const toPx = (x: number, y: number): [number, number] => place(x - root.x - root.joint.x, y - root.y - root.joint.y);
  return { png: await sharp(out, { raw: { width, height, channels: 3 } }).png().toBuffer(), width, height, scale, toPx };
}

/**
 * One pose as a PNG at the size of the art. `only` is the index of a clip in the
 * timeline and `ms` the time in it. With no `only`, `ms` is a time in the full timeline.
 */
export async function renderPose({ scene, art }: SceneArt<ArtSource>, background: string, only: number | undefined, ms: number): Promise<{ png: Buffer; width: number; height: number; label: string }> {
  const all = timeline(scene);
  let [item, at] = [only === undefined ? undefined : all[only], ms];
  if (only === undefined) {
    const total = all.reduce((sum, each) => sum + each.ms, 0);
    at = total ? ms % total : 0;
    item = all.find((each) => (at < each.ms ? true : ((at -= each.ms), false)));
  }
  // The bounds of the full timeline, so that every frame of one target has one size.
  const bounds = sceneBounds(scene, all);
  const [width, height] = [Math.max(1, Math.ceil(bounds.width)), Math.max(1, Math.ceil(bounds.height))];
  const back = parseHex(background);
  const out = Buffer.alloc(width * height * 3);
  for (let i = 0; i < out.length; i += 3) out.set([back.r, back.g, back.b], i);
  const textures = await loadTextures({ scene, art }, 1);
  for (const mesh of sceneAt(scene, item, at)) drawMesh(out, width, height, width * 3, 0, mesh, textures[mesh.set].get(mesh.id)!, (x, y) => [x - bounds.x, y - bounds.y]);
  return { png: await sharp(out, { raw: { width, height, channels: 3 } }).png().toBuffer(), width, height, label: item?.label ?? 'rest' };
}

export type StripFrame = { file: string; label: string; width: number; height: number; anchor: { x: number; y: number } };

/** A frame strip that plays at `fps`, each frame with its label. The pivots stay on one point. */
export async function renderStrip(frames: StripFrame[], background: string, fps = 6): Promise<Buffer> {
  const left = Math.max(...frames.map((f) => f.anchor.x * f.width));
  const right = Math.max(...frames.map((f) => (1 - f.anchor.x) * f.width));
  const top = Math.max(...frames.map((f) => f.anchor.y * f.height));
  const bottom = Math.max(...frames.map((f) => (1 - f.anchor.y) * f.height));
  const scale = Math.min(1, QUALITY[0].size / Math.max(left + right, top + bottom));
  const width = Math.max(160, Math.ceil((left + right) * scale) + MARGIN * 2);
  const artHeight = Math.ceil((top + bottom) * scale) + MARGIN * 2;
  const height = artHeight + LABEL_HEIGHT;
  const x0 = (width - (left + right) * scale) / 2 + left * scale;
  const back = parseHex(background);
  const pages: Buffer[] = [];
  for (const frame of frames) {
    const [w, h] = [Math.max(1, Math.round(frame.width * scale)), Math.max(1, Math.round(frame.height * scale))];
    const art = await sharp(frame.file).resize(w, h, { fit: 'fill' }).png().toBuffer();
    const label = await sharp(await labelStrip(frame.label, width, back), { raw: { width, height: LABEL_HEIGHT, channels: 3 } }).png().toBuffer();
    pages.push(
      await sharp({ create: { width, height, channels: 3, background: back } })
        .composite([
          { input: art, left: Math.max(0, Math.min(width - w, Math.round(x0 - frame.anchor.x * w))), top: Math.max(0, Math.min(artHeight - h, Math.round(MARGIN + top * scale - frame.anchor.y * h))) },
          { input: label, left: 0, top: artHeight },
        ])
        .removeAlpha()
        .raw()
        .toBuffer(),
    );
  }
  return encodeGif(Buffer.concat(pages), width, height, frames.length, Math.round(1000 / fps));
}

/**
 * A frame sequence as a loop at `fps`, with no labels. Every frame has the
 * size of the first. `repeat` draws each frame that many times on x and y, to
 * show that a surface loop tiles. The longer side is at most `maxSize` px.
 */
export async function renderLoop(frames: (string | Buffer)[], background: string, fps: number, repeat = 1, maxSize: number = QUALITY[0].size): Promise<Buffer> {
  const first = await sharp(frames[0]!).metadata();
  const [fw, fh] = [first.width ?? 1, first.height ?? 1];
  const scale = Math.min(1, maxSize / (Math.max(fw, fh) * repeat));
  const [w, h] = [Math.max(1, Math.round(fw * scale)), Math.max(1, Math.round(fh * scale))];
  const margin = repeat > 1 ? 0 : MARGIN;
  const [width, height] = [w * repeat + margin * 2, h * repeat + margin * 2];
  const back = parseHex(background);
  const pages: Buffer[] = [];
  for (const frame of frames) {
    const art = await sharp(frame).resize(w, h, { fit: 'fill' }).png().toBuffer();
    const copies = Array.from({ length: repeat * repeat }, (_, i) => ({ input: art, left: margin + (i % repeat) * w, top: margin + Math.floor(i / repeat) * h }));
    pages.push(await sharp({ create: { width, height, channels: 3, background: back } }).composite(copies).removeAlpha().raw().toBuffer());
  }
  return encodeGif(Buffer.concat(pages), width, height, frames.length, Math.round(1000 / fps));
}

/**
 * An emitter as a GIF: its particles in a view of `width` x `height` CSS px,
 * drawn at 2 px for each CSS px. The particles do not turn in the preview.
 */
export async function renderParticles(emitter: Emitter, sprites: (string | Buffer)[], background: string, width = 200, height = 150, fps = 15, seconds = 3): Promise<Buffer> {
  const PX = 2;
  const [w, h] = [width * PX, height * PX];
  const side = Math.max(2, Math.round(emitter.size * PX));
  const art = await Promise.all(sprites.map(async (sprite) => readRaster(await sharp(sprite).resize(side, side, { fit: 'inside' }).png().toBuffer())));
  const frames = Math.round(fps * seconds);
  const back = parseHex(background);
  const out = Buffer.alloc(w * h * 3 * frames);
  for (let i = 0; i < out.length; i += 3) out.set([back.r, back.g, back.b], i);
  simulate(emitter, art.length, width, height, frames, 1000 / fps).forEach((particles, frame) => {
    const start = frame * w * h * 3;
    for (const particle of particles) {
      const sprite = art[particle.sprite]!;
      const [pw, ph] = [Math.max(1, Math.round(sprite.width * particle.scale)), Math.max(1, Math.round(sprite.height * particle.scale))];
      const [left, top] = [Math.round(particle.x * PX - pw / 2), Math.round(particle.y * PX - ph / 2)];
      for (let y = Math.max(0, top); y < Math.min(h, top + ph); y += 1) {
        for (let x = Math.max(0, left); x < Math.min(w, left + pw); x += 1) {
          const s = (Math.min(sprite.height - 1, Math.floor(((y - top) * sprite.height) / ph)) * sprite.width + Math.min(sprite.width - 1, Math.floor(((x - left) * sprite.width) / pw))) * 4;
          const alpha = (sprite.data[s + 3]! / 255) * particle.alpha;
          if (alpha <= 0) continue;
          const o = start + (y * w + x) * 3;
          for (let c = 0; c < 3; c += 1) out[o + c] = Math.min(255, Math.round(emitter.blend === 'add' ? out[o + c]! + sprite.data[s + c]! * alpha : out[o + c]! * (1 - alpha) + sprite.data[s + c]! * alpha));
        }
      }
    }
  });
  return encodeGif(out, w, h, frames, Math.round(1000 / fps));
}

/** Renders every clip of the art. Nothing when the art has no motion. */
export async function renderMotion({ scene, art }: SceneArt<ArtSource>, background: string, quality: readonly { size: number; stepMs: number }[] = QUALITY, only?: number): Promise<MotionGif | undefined> {
  const all = timeline(scene);
  // `only` is the index of one clip in the timeline.
  const items = only === undefined ? all : all.slice(only, only + 1);
  if (!items.length) return undefined;
  const bounds = sceneBounds(scene, items);
  const back = parseHex(background);
  let result: MotionGif | undefined;
  for (const { size, stepMs } of quality) {
    const scale = Math.min(1, size / Math.max(bounds.width, bounds.height));
    const width = Math.max(160, Math.ceil(bounds.width * scale) + MARGIN * 2);
    const artHeight = Math.ceil(bounds.height * scale) + MARGIN * 2;
    const height = artHeight + LABEL_HEIGHT;
    const textures = await loadTextures({ scene, art }, scale);
    const left = (width - bounds.width * scale) / 2 - bounds.x * scale;
    const top = MARGIN - bounds.y * scale;
    const counts = items.map((item) => Math.max(1, Math.round(item.ms / stepMs)));
    const frames = counts.reduce((sum, n) => sum + n, 0);
    const stride = width * 3;
    const out = Buffer.alloc(stride * height * frames);
    for (let i = 0; i < out.length; i += 3) {
      out[i] = back.r;
      out[i + 1] = back.g;
      out[i + 2] = back.b;
    }
    let frame = 0;
    for (const [i, item] of items.entries()) {
      const label = await labelStrip(item.label, width, back);
      for (let n = 0; n < counts[i]!; n += 1) {
        const start = frame * stride * height;
        for (const mesh of sceneAt(scene, item, n * stepMs)) drawMesh(out, width, artHeight, stride, start, mesh, textures[mesh.set].get(mesh.id)!, (x, y) => [x * scale + left, y * scale + top]);
        label.copy(out, start + artHeight * stride);
        frame += 1;
      }
    }
    const gif = await encodeGif(out, width, height, frames, stepMs);
    result = { gif, width, height, frames, labels: items.map((item) => item.label) };
    if (gif.length <= MAX_BYTES) break;
  }
  return result;
}

/** Identifies the art and its placement in a GIF. */
export function motionHash(loaded: SceneArt<string> | undefined, background: string): string {
  return createHash('sha256').update(JSON.stringify([RENDERER, background, loaded?.scene, loaded && [loaded.art.view, loaded.art.side].map((set) => Object.entries(set).map(([id, png]) => [id, fileSha(png)]))])).digest('hex').slice(0, 16);
}

/**
 * Writes `<target>/motion.gif`, unless the art and its placement are the ones
 * of the file that exists. Art with no motion has no file.
 */
export async function writeMotionGif(config: ResolvedConfig, manifest: Manifest, target: Target, force = false): Promise<'written' | 'kept' | 'none'> {
  if (!isMultipart(target)) return 'none';
  const file = motionGifPath(config, target.target);
  const loaded = finalScene(config, manifest, target);
  const background = previewBackground(config);
  const hash = motionHash(loaded, background);
  if (!force && loaded && fs.existsSync(file) && readMeta(config, target).motion === hash) return 'kept';
  const made = loaded && (await renderMotion(loaded, background));
  const meta = readMeta(config, target);
  if (made) {
    fs.writeFileSync(file, made.gif);
    meta.motion = hash;
  } else {
    fs.rmSync(file, { force: true });
    delete meta.motion;
  }
  if (made || fs.existsSync(path.join(targetDir(config, target.target), 'meta.json'))) writeMeta(config, meta);
  return made ? 'written' : 'none';
}
