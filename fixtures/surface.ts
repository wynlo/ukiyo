/**
 * Checks of surface loops (`animate` on a texture) and overlay tilesets. No
 * image API is called.
 *
 * 1. Every frame repeats on x and y, and the frame after the last one is the
 *    first one.
 * 2. `flow` moves the picture a whole number of tiles in the loop.
 * 3. `pack` writes the frames and the noise beside the texture.
 * 4. An overlay tileset has no `lower` and no `edge`.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { loadManifest } from '../src/manifest.js';
import { renderLoop } from '../src/motion/gif.js';
import { fractalNoise } from '../src/ops/noise.js';
import { toSharp, type Raster } from '../src/ops/raster.js';
import { causticsTexture, frameRow, noiseTexture, surfaceFrames, type SurfaceAnimation } from '../src/ops/surface.js';
import { writeTexture } from '../src/ops/tilesheet.js';
import { edgeStep, emptyRaster } from '../src/ops/texture.js';

const SIZE = 96;

/** A water tile that repeats: blue with pale streaks. */
function water(): Raster {
  const tile = emptyRaster(SIZE, SIZE);
  for (let y = 0; y < SIZE; y += 1) {
    for (let x = 0; x < SIZE; x += 1) {
      const n = fractalNoise((x + 0.5) / SIZE, (y + 0.5) / SIZE, 4, 3, 5);
      const glint = n > 0.62 ? 70 : 0;
      tile.data.set([40 + n * 50 + glint, 110 + n * 60 + glint, Math.min(255, 180 + n * 50 + glint * 0.5), 255], (y * SIZE + x) * 4);
    }
  }
  return tile;
}

const diff = (a: Raster, b: Raster): number => {
  let sum = 0;
  for (let i = 0; i < a.data.length; i += 1) sum += Math.abs(a.data[i]! - b.data[i]!);
  return sum / a.data.length;
};

const animation: SurfaceAnimation = { frames: 4, periodMs: 1200, flow: [0, 0], ripple: 0.03, shimmer: 0.2, cells: 3 };
const tile = water();

function checkFrames() {
  const still = edgeStep(tile);
  const frames = surfaceFrames(tile, animation);
  assert.equal(frames.length, 4);
  for (const [k, frame] of frames.entries()) {
    assert.equal(`${frame.width}x${frame.height}`, `${SIZE}x${SIZE}`);
    assert.ok(edgeStep(frame) < still * 1.5 + 1, `frame ${k + 1} repeats (edge step ${edgeStep(frame).toFixed(2)}, the tile has ${still.toFixed(2)})`);
    assert.ok(diff(frame, frames[(k + 1) % 4]!) > 0.5, `frame ${k + 1} differs from the next`);
  }
  // The loop closes: 5 frames of a loop of 4 would need frame 5 to be frame 1. The same loop in 8 frames has frame 1 and frame 5 a half loop apart.
  const fine = surfaceFrames(tile, { ...animation, frames: 8 });
  assert.equal(diff(frames[0]!, fine[0]!), 0, 'frame 1 does not depend on the frame count');
  assert.equal(diff(frames[2]!, fine[4]!), 0, 'the frames are equal steps of one loop');
  const steps = fine.map((frame, k) => diff(frame, fine[(k + 1) % 8]!));
  assert.ok(Math.max(...steps) < Math.min(...steps) * 2.5, `no step of the loop is a jump, the last one too (${steps.map((s) => s.toFixed(1)).join(' ')})`);
}

function checkFlow() {
  // With no ripples, a flow of one tile in 4 frames moves the picture a quarter tile each frame.
  const frames = surfaceFrames(tile, { ...animation, ripple: 0, shimmer: 0, flow: [0, 1] });
  assert.equal(diff(frames[0]!, tile), 0, 'frame 1 is the tile');
  const moved = emptyRaster(SIZE, SIZE);
  for (let y = 0; y < SIZE; y += 1) tile.data.copy(moved.data, ((y + SIZE / 4) % SIZE) * SIZE * 4, y * SIZE * 4, (y + 1) * SIZE * 4);
  assert.equal(diff(frames[1]!, moved), 0, 'frame 2 is the tile moved down a quarter');
}

async function checkPack() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ukiyo-surface-check-'));
  const frames = surfaceFrames(tile, animation);
  await writeTexture({ name: 'pond', group: 'g', scale: 2, image: tile, animation: { frames, durationMs: 300 }, noise: noiseTexture(animation.cells) }, dir);
  const json = JSON.parse(fs.readFileSync(path.join(dir, 'pond.json'), 'utf8')) as { meta: { image: string; texture: Record<string, unknown> } };
  assert.equal(json.meta.image, 'pond.png', 'the texture itself stays one tile');
  assert.deepEqual(json.meta.texture, { repeat: true, animation: { image: 'pond-anim.png', frames: 4, frameWidth: SIZE, frameHeight: SIZE, durationMs: 300 }, noise: { image: 'pond-noise.png', size: 128 } });
  const row = await sharp(path.join(dir, 'pond-anim.png')).metadata();
  assert.equal(`${row.width}x${row.height}`, `${SIZE * 4}x${SIZE}`);
  assert.equal(frameRow(frames).width, SIZE * 4);
  // A texture that no longer moves loses its frames.
  await writeTexture({ name: 'pond', group: 'g', scale: 2, image: tile }, dir);
  assert.equal(fs.existsSync(path.join(dir, 'pond-anim.png')), false);
  assert.equal(fs.existsSync(path.join(dir, 'pond-noise.png')), false);
  fs.rmSync(dir, { recursive: true, force: true });
}

function checkCaustics() {
  const net = causticsTexture(128, 3);
  let [lit, dark] = [0, 0];
  for (let o = 3; o < net.data.length; o += 4) {
    if (net.data[o]! > 200) lit += 1;
    if (net.data[o]! < 20) dark += 1;
  }
  const share = (count: number) => count / (128 * 128);
  assert.ok(share(lit) > 0.03 && share(lit) < 0.4, `lines of light (${(share(lit) * 100).toFixed(0)}% of the px)`);
  assert.ok(share(dark) > 0.3, `with dark between them (${(share(dark) * 100).toFixed(0)}%)`);
  // It repeats: the step across its edges is like the steps inside it.
  assert.ok(edgeStep({ ...net, data: Buffer.from(net.data.map((v, i) => (i % 4 === 3 ? 255 : net.data[i - (i % 4) + 3]!))) }) < 2, 'the net repeats');
}

function checkManifest() {
  const texture = (target: string, extra: object = {}) => ({ target, kind: 'ground', compose: 'texture', subject: target, ...extra });
  const tileset = (extra: object) => ({ target: 'shore', kind: 'ground', compose: 'tileset', upper: 'grass/grass', ...extra });
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ukiyo-surface-manifest-')), 'manifest.json');
  const parse = (...entries: object[]) => {
    fs.writeFileSync(file, JSON.stringify(entries));
    return loadManifest(file);
  };
  const parsed = parse(texture('grass'), texture('pond', { animate: {} }), tileset({ overlay: true }));
  const pond = parsed.find((t) => t.target === 'pond')!;
  assert.deepEqual(pond.compose === 'texture' && pond.animate, { frames: 4, periodMs: 1200, flow: [0, 0], ripple: 0.02, shimmer: 0, cells: 3, caustics: false });
  assert.throws(() => parse(texture('grass'), texture('pond'), tileset({ overlay: true, lower: 'pond/pond' })), /an overlay has no "lower"/);
  assert.throws(() => parse(texture('grass'), tileset({})), /needs "lower"/);
  // Maps are made for atlas frames only, and a shadow for whole art only.
  assert.throws(() => parse(texture('grass', { maps: ['normal'] })), /remove "maps"/);
  assert.throws(() => parse({ target: 'tree', kind: 'ground', compose: 'parts', subject: 'a tree', parts: ['trunk', 'crown'], maps: ['shadow'] }), /remove "shadow"|parts/);
  assert.throws(() => parse(texture('pond', { animate: { flow: [0.5, 0] } })), /flow/);
}

checkFrames();
checkFlow();
await checkPack();
checkCaustics();
checkManifest();
// `UKIYO_PROOF=<dir>`: the loop on 3 x 3 tiles as a GIF, to look at.
if (process.env.UKIYO_PROOF) {
  fs.mkdirSync(process.env.UKIYO_PROOF, { recursive: true });
  const frames = await Promise.all(surfaceFrames(tile, { ...animation, frames: 8 }).map((frame) => toSharp(frame).png().toBuffer()));
  await toSharp(causticsTexture(256, 3)).flatten({ background: '#1d5f8a' }).png().toFile(path.join(process.env.UKIYO_PROOF, 'surface-caustics.png'));
  fs.writeFileSync(path.join(process.env.UKIYO_PROOF, 'surface-water.gif'), await renderLoop(frames, '#16161d', 8, 3));
}
console.log('surface: ok');
