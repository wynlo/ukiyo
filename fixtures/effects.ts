/**
 * Checks of the `effect` compose, in a temp folder with a fake provider. No
 * image API is called.
 *
 * 1. `gen` draws the second image of a loop from the first.
 * 2. `cut` makes frames of one size with soft alpha, and a loop whose last
 *    frame leads into its first.
 * 3. `final` and `pack` write the clip to `meta.animations`, with the clip of
 *    a strip.
 * 4. A clip that plays once ends on a faint frame.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { loadConfig } from '../src/config.js';
import { assetNames, loadManifest } from '../src/manifest.js';
import { renderLoop, renderParticles } from '../src/motion/gif.js';
import { readMeta, stagePath } from '../src/meta.js';
import { cutout } from '../src/ops/cutout.js';
import { alignFrames, buildLoop, countFrames, frameEnergy, loopClosure, splitRow } from '../src/ops/loop.js';
import type { Raster } from '../src/ops/raster.js';
import { emptyRaster } from '../src/ops/texture.js';
import { DEFAULT_LIGHT_RULES, atlasLights, detectLights } from '../src/ops/lights.js';
import { valueNoise } from '../src/ops/noise.js';
import { EMITTER_PRESETS, PARTICLE_PRESETS, emitterOf, simulate } from '../src/ops/particles.js';
import { detectWater } from '../src/ops/water.js';
import { readRaster } from '../src/ops/raster.js';
import { createPipeline, type PipelineEvent } from '../src/pipeline.js';
import type { ImageProvider } from '../src/providers/types.js';
import { renderStyle, starterStyle } from '../src/style.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ukiyo-effects-check-'));
process.env.UKIYO_CACHE = path.join(root, '.cache');

const FRAMES = 8;
const CELL = 128;
let made = 0;
/** The first frame of the next image: the second image goes on from the first. */
let clock = 0;
/** A burst that fades, not a flame. */
let burst = false;

/** A row of flame frames on black. The flame changes with `clock` and never repeats. */
async function flameRow(): Promise<Buffer> {
  const [width, height] = [CELL * FRAMES, 256];
  const data = Buffer.alloc(width * height * 3);
  for (let k = 0; k < FRAMES; k += 1) {
    const t = (clock + k) * 0.45;
    const tall = burst ? 60 * Math.sin(((k + 1) / (FRAMES + 1)) * Math.PI) : 110 + 50 * valueNoise(t, 0.5, 64, 1);
    const lean = burst ? 0 : (valueNoise(t, 3.5, 64, 2) - 0.5) * 30;
    const cx = k * CELL + CELL / 2;
    const base = burst ? height / 2 : height - 30;
    for (let y = 0; y < height; y += 1) {
      for (let x = k * CELL; x < (k + 1) * CELL; x += 1) {
        const up = (base - y) / tall;
        const across = burst ? Math.hypot(x - cx, y - base) / Math.max(1, tall) : Math.abs(x - cx - lean * up * up) / (26 * (1 - up * 0.8) + 1);
        const heat = burst ? Math.max(0, 1 - across) : up < 0 || up > 1 ? 0 : Math.max(0, 1 - across) * (1 - up * up);
        const o = (y * width + x) * 3;
        data[o] = Math.round(255 * Math.min(1, heat * 1.6));
        data[o + 1] = Math.round(255 * Math.min(1, heat * heat * 1.3));
        data[o + 2] = Math.round(255 * Math.min(1, heat ** 4));
      }
    }
  }
  clock += FRAMES;
  return sharp(data, { raw: { width, height, channels: 3 } }).png().toBuffer();
}

const fake: ImageProvider = {
  name: 'fake',
  async generate() {
    made += 1;
    const file = path.join(root, `.made-${made}.png`);
    fs.writeFileSync(file, await flameRow());
    return { file };
  },
  async edit(prompt, _image, options) {
    return this.generate(prompt, options);
  },
  async check() {
    return { ok: true, details: [] };
  },
};

const manifestPath = path.join(root, 'art/manifest.json');
fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
fs.writeFileSync(
  manifestPath,
  JSON.stringify([
    { target: 'flame', kind: 'fx', compose: 'effect', group: 'g', subject: 'small candle flame' },
    { target: 'puff', kind: 'fx', compose: 'effect', group: 'g', subject: 'a puff of sparks', loop: false, frames: 6, anchor: 'center', fps: 16 },
    { target: 'petal', kind: 'fx', compose: 'single', group: 'g', subject: 'a pink petal', background: '#000000', particles: { preset: 'petals', rate: 9 } },
    { target: 'walk', kind: 'fx', compose: 'strip', group: 'g', subject: 'a blob', frames: ['a', 'b'], background: '#000000', fps: 8 },
  ]),
);
fs.writeFileSync(path.join(root, 'art/style.md'), renderStyle(starterStyle));
fs.writeFileSync(path.join(root, 'ukiyo.json'), JSON.stringify({ project: { name: 'effects check' }, provider: { name: 'manual', concurrency: 1, gapMs: 0 }, kinds: { fx: { height: 2, anchor: 'bottom-center' } } }));
const config = loadConfig(path.join(root, 'ukiyo.json'));
const events: PipelineEvent[] = [];
const pipe = createPipeline(config, loadManifest(manifestPath), (e) => events.push(e), fake);
const targetOf = (name: string) => loadManifest(manifestPath).find((t) => t.target === name)!;
const errors = () => events.filter((e) => e.type === 'error').map((e) => `${e.target}: ${e.message}`);

/** A raster of one colour with a square of another on it. */
function patch(size: number, ground: [number, number, number], square: [number, number, number], box: [number, number, number, number]) {
  const data = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const inside = x >= box[0] && x < box[0] + box[2] && y >= box[1] && y < box[1] + box[3];
      data.set([...(inside ? square : ground), 255], (y * size + x) * 4);
    }
  }
  return { data, width: size, height: size, channels: 4 as const };
}

function checkLoopEdges() {
  // A soft glow: the canvas holds all of it, so no edge of a frame has alpha.
  const glow = (cx: number): Raster => {
    const frame = emptyRaster(160, 160);
    for (let y = 0; y < 160; y += 1) for (let x = 0; x < 160; x += 1) frame.data.set([255, 200, 90, Math.round(255 * Math.exp(-((x - cx) ** 2 + (y - 80) ** 2) / 500))], (y * 160 + x) * 4);
    return frame;
  };
  const [first] = alignFrames([glow(78), glow(82)], 'center');
  let edge = 0;
  for (let x = 0; x < first!.width; x += 1) edge = Math.max(edge, first!.data[x * 4 + 3]!, first!.data[((first!.height - 1) * first!.width + x) * 4 + 3]!);
  for (let y = 0; y < first!.height; y += 1) edge = Math.max(edge, first!.data[y * first!.width * 4 + 3]!, first!.data[(y * first!.width + first!.width - 1) * 4 + 3]!);
  assert.ok(edge <= 3, `the glow ends inside the canvas (alpha ${edge} on its edge)`);
  // A source with one or two frames more than the loop: every length gives a loop, and no step is over two source steps.
  const moving = (count: number) => Array.from({ length: count }, (_, i) => glow(40 + i * 6));
  for (const length of [8, 9, 10, 12, 16, 24]) {
    const loop = buildLoop(moving(length), 8);
    assert.equal(loop.frames.length, 8);
    assert.equal(loop.blended, Math.min(4, length - 8));
  }
  assert.ok(buildLoop(moving(16), 8).closure < buildLoop(moving(9), 8).closure, 'more source frames give a smaller largest step');
  assert.deepEqual(emitterOf({ preset: 'sparks', burst: 0, rate: 20 }).burst, undefined);
}

async function checkFrameCount() {
  const row = (count: number, gapped: boolean) => {
    const raster = emptyRaster(count * 100, 80);
    for (let k = 0; k < count; k += 1) {
      for (let y = 20; y < 60; y += 1) for (let x = k * 100 + 30; x < k * 100 + 70; x += 1) if (!gapped || Math.abs(x - k * 100 - 50) > 8) raster.data.set([255, 180, 60, 255], (y * raster.width + x) * 4);
    }
    return raster;
  };
  for (const count of [4, 6, 8]) assert.equal(countFrames(row(count, false)), count);
  // Two marks in each frame: the art gives no clear count.
  assert.equal(countFrames(row(6, true)), null);
  assert.equal(countFrames(emptyRaster(300, 80)), null);
}

function checkParticles() {
  for (const preset of PARTICLE_PRESETS) {
    const emitter = EMITTER_PRESETS[preset];
    const frames = simulate(emitter, 2, 200, 150, 30, 66);
    assert.equal(frames.length, 30);
    assert.ok(frames.some((particles) => particles.length > 0), `${preset} has particles in the view`);
    assert.deepEqual(simulate(emitter, 2, 200, 150, 30, 66), frames, `${preset} is the same on each run`);
    for (const particle of frames.flat()) assert.ok(particle.alpha >= 0 && particle.alpha <= 1 && particle.scale >= 0 && particle.sprite < 2);
  }
  // Rain falls and embers rise.
  const mean = (preset: 'rain' | 'embers') => {
    const frames = simulate(EMITTER_PRESETS[preset], 1, 200, 150, 2, 66);
    return frames.map((particles) => particles.reduce((sum, p) => sum + p.y, 0) / particles.length);
  };
  assert.ok(simulate(EMITTER_PRESETS.rain, 1, 200, 150, 1, 66)[0]!.every((p) => p.y > -20), 'rain starts at the top');
  assert.ok(mean('embers')[0]! < 150 * 0.8, 'embers rise from their point');
}

function checkDetection() {
  // A cyan glow is no light with the warm band, and is one with a cool band.
  const neon = patch(64, [20, 20, 30], [60, 250, 255], [20, 20, 16, 16]);
  assert.equal(detectLights(neon, 'lit').length, 0, 'the default band is warm');
  const cool = { ...DEFAULT_LIGHT_RULES, lit: { ...DEFAULT_LIGHT_RULES.lit, hue: [[35, 75], [170, 200]] as [number, number][] } };
  assert.equal(detectLights(neon, 'lit', cool).length, 1, 'a second band finds the cool light');
  // A band through 0 degrees: reds.
  const red = patch(64, [20, 20, 30], [255, 40, 60], [20, 20, 16, 16]);
  assert.equal(detectLights(red, 'lit', { ...cool, lit: { ...cool.lit, hue: [[330, 20]] } }).length, 1, 'a band may go through 0');
  // Flicker and the emitter of a light reach the atlas. A steady light has no flicker there.
  const point = { x: 32, y: 32, radius: 8, color: '#ffcc66', intensity: 1 };
  const box = { x: 0, y: 0, width: 64, height: 64 };
  assert.deepEqual(atlasLights([{ ...point, flicker: { kind: 'flicker', amount: 0.2, periodMs: 800 }, emitter: 'embers' }], box)[0], { x: 0.5, y: 0.5, radius: 0.125, color: '#ffcc66', intensity: 1, flicker: { kind: 'flicker', amount: 0.2, periodMs: 800 }, emitter: 'embers' });
  assert.equal(atlasLights([{ ...point, flicker: { kind: 'steady', amount: 0, periodMs: 800 } }], box)[0]!.flicker, undefined);
  // Water: the pond is found, the thin blue line is not.
  const pond = patch(100, [90, 140, 70], [60, 130, 200], [10, 50, 60, 30]);
  for (let x = 0; x < 100; x += 1) pond.data.set([60, 130, 200, 255], (5 * 100 + x) * 4);
  assert.deepEqual(detectWater(pond, { hue: [165, 250], minSat: 0.18, minValue: 0.25, minShare: 0.01 }), [{ x: 10, y: 50, width: 60, height: 30, fill: 1 }]);
}

async function checkLoop() {
  await pipe.gen(['flame']);
  assert.deepEqual(errors(), []);
  const take = path.join(config.outDir, 'flame/frames/take-2.png');
  assert.equal(fs.existsSync(take), true, 'gen draws the second image of a loop');
  assert.equal(made, 2, 'one call for each image');
  await pipe.gen(['flame']);
  assert.equal(made, 2, 'images that exist are kept');

  await pipe.cut(['flame']);
  assert.deepEqual(errors(), []);
  const meta = readMeta(config, targetOf('flame'));
  assert.equal(meta.effect?.sources, 16, 'the loop is made from the frames of both images');
  assert.equal(meta.effect?.blended, 4, 'half of the loop is mixed with the frames before its start');
  const cuts = await Promise.all(Object.keys(meta.assets).map((name) => readRaster(stagePath(config, 'flame', 'cut', name))));
  assert.equal(cuts.length, FRAMES);
  assert.equal(new Set(cuts.map((c) => `${c.width}x${c.height}`)).size, 1, 'every frame has one size');
  let soft = 0;
  for (let o = 3; o < cuts[0]!.data.length; o += 4) if (cuts[0]!.data[o]! > 20 && cuts[0]!.data[o]! < 235) soft += 1;
  assert.ok(soft > 500, `the edge of the flame keeps its alpha (${soft} soft px)`);
  // The base of the flame is on the bottom centre of every frame.
  for (const frame of cuts) {
    const y = frame.height - 2;
    let [sum, weight] = [0, 0];
    for (let x = 0; x < frame.width; x += 1) {
      const a = frame.data[(y * frame.width + x) * 4 + 3]!;
      sum += (x + 0.5) * a;
      weight += a;
    }
    assert.ok(weight > 0 && Math.abs(sum / weight - frame.width / 2) < 4, 'the base is on the bottom centre');
  }
  // The same frames with no mixing: the first 8 in time order.
  const plain: Awaited<ReturnType<typeof readRaster>>[] = [];
  for (const file of [path.join(config.outDir, 'flame/raw.png'), take]) plain.push(...splitRow(cutout(await readRaster(file), { mode: 'black', background: { r: 0, g: 0, b: 0 }, threshold: 0, feather: 0, despill: false }).raster, FRAMES));
  const aligned = alignFrames(plain, 'bottom');
  const naive = loopClosure(aligned.slice(0, FRAMES), aligned);
  const closure = meta.effect!.closure!;
  console.log(`effects: loop closure ${closure}, ${naive.toFixed(2)} with no mixing`);
  assert.ok(closure <= 1, `no step of the loop is larger than a step of the images (closure ${closure})`);
  assert.ok(naive > 1.25, `the loop with no mixing gets the warning (${naive.toFixed(2)})`);
  assert.ok(closure < naive, `mixing closes the loop (${closure} against ${naive.toFixed(2)})`);
  assert.throws(() => buildLoop(aligned.slice(0, 4), FRAMES), /needs at least 8 source frames/);
}

async function checkOnce() {
  burst = true;
  clock = 0;
  await pipe.gen(['puff']);
  assert.equal(fs.existsSync(path.join(config.outDir, 'puff/frames/take-2.png')), false, 'a clip that plays once is one image');
  await pipe.cut(['puff']);
  assert.deepEqual(errors(), []);
  const frames = await Promise.all(['f01', 'f03', 'f06'].map((name) => readRaster(stagePath(config, 'puff', 'cut', name))));
  assert.ok(frameEnergy(frames[2]!) < frameEnergy(frames[1]!) * 0.5, 'the last frame is faint');
  assert.equal(readMeta(config, targetOf('puff')).effect?.closure, undefined);
}

async function checkPack() {
  // A strip of two boxes, so that the atlas has the clip of a strip too.
  const strip = path.join(config.outDir, 'walk/raw.png');
  fs.mkdirSync(path.dirname(strip), { recursive: true });
  const box = await sharp({ create: { width: 100, height: 100, channels: 4, background: '#D04030' } }).png().toBuffer();
  await sharp({ create: { width: 512, height: 256, channels: 4, background: '#000000' } }).composite([{ input: box, left: 60, top: 80 }, { input: box, left: 340, top: 80 }]).png().toFile(strip);
  const petal = path.join(config.outDir, 'petal/raw.png');
  fs.mkdirSync(path.dirname(petal), { recursive: true });
  await sharp({ create: { width: 256, height: 256, channels: 4, background: '#000000' } }).composite([{ input: await sharp({ create: { width: 90, height: 60, channels: 4, background: '#F0A0C0' } }).png().toBuffer(), left: 83, top: 98 }]).png().toFile(petal);
  await pipe.cut(['walk', 'petal']);
  await pipe.finalize();
  assert.deepEqual(errors(), []);
  const flame = readMeta(config, targetOf('flame')).assets;
  assert.deepEqual(flame.f01!.anchor, { x: 0.5, y: 1 }, 'the pivot of a flame is its base');
  assert.deepEqual(readMeta(config, targetOf('puff')).assets.f01!.anchor, { x: 0.5, y: 0.5 }, 'the pivot of a burst is its centre');
  // Each frame of a flame has one light, at a share of the light of the brightest frame.
  const lights = Object.values(flame).map((asset) => asset.lights ?? []);
  assert.ok(lights.every((points) => points.length === 1), 'one light for each frame of a flame');
  assert.equal(Math.max(...lights.map(([light]) => light!.intensity)), 1, 'the brightest frame has intensity 1');
  assert.ok(Math.min(...lights.map(([light]) => light!.intensity)) < 1, 'the other frames have less');
  // The frames of an effect are one clip, so they are reviewed together.
  assert.throws(() => pipe.review('flame', ['f03'], 'rejected'), /review all of its frames together/);
  for (const name of ['flame', 'puff', 'walk', 'petal']) pipe.review(name, [], 'approved');
  // The frames of an effect come from its images, so one frame takes no edit.
  await assert.rejects(() => pipe.edit('flame', 'f03', 'a taller flame'), /is an effect/);
  await pipe.pack();
  assert.deepEqual(errors(), []);
  const atlas = JSON.parse(fs.readFileSync(path.join(config.atlasDir, 'g.json'), 'utf8')) as { frames: Record<string, { lights?: { y: number; intensity: number }[] }>; meta: { animations?: Record<string, { frames: string[]; fps: number; loop: boolean; blend?: string }>; emitters?: Record<string, Record<string, unknown>> } };
  // The emitter of a target has its preset, the values the target sets, and the frames that ship.
  const emitter = atlas.meta.emitters?.petal;
  assert.deepEqual(emitter, { ...EMITTER_PRESETS.petals, rate: 9, frames: ['petal'] });
  assert.equal(Object.keys(atlas.meta.emitters ?? {}).length, 1);
  const clips = atlas.meta.animations ?? {};
  assert.deepEqual(clips.flame, { frames: Array.from({ length: 8 }, (_, i) => `flame/f0${i + 1}`), fps: 12, loop: true, blend: 'add' });
  assert.deepEqual({ ...clips.puff, frames: clips.puff?.frames.length }, { frames: 6, fps: 16, loop: false, blend: 'add' });
  assert.deepEqual(clips.walk, { frames: ['walk/a', 'walk/b'], fps: 8, loop: true }, 'a strip has a clip too');
  assert.equal(atlas.frames['flame/f01']!.lights?.length, 1, 'the light of a frame is in the atlas');
  for (const frame of Object.values(clips).flatMap((clip) => clip.frames)) assert.ok(atlas.frames[frame], `${frame} is in the atlas`);
}

checkDetection();
checkParticles();
checkLoopEdges();
await checkFrameCount();
await checkLoop();
await checkOnce();
await checkPack();
// `UKIYO_PROOF=<dir>`: the clips as GIFs, to look at.
if (process.env.UKIYO_PROOF) {
  fs.mkdirSync(process.env.UKIYO_PROOF, { recursive: true });
  fs.writeFileSync(path.join(process.env.UKIYO_PROOF, 'effects-petals.gif'), await renderParticles(EMITTER_PRESETS.petals, [stagePath(config, 'petal', 'final', 'petal')], '#2b3a2e'));
  fs.writeFileSync(path.join(process.env.UKIYO_PROOF, 'effects-embers.gif'), await renderParticles(EMITTER_PRESETS.embers, [stagePath(config, 'flame', 'final', 'f01')], '#16161d'));
  for (const name of ['flame', 'puff']) {
    const target = targetOf(name);
    const files = assetNames(target).map((frame) => stagePath(config, name, 'final', frame));
    fs.writeFileSync(path.join(process.env.UKIYO_PROOF, `effects-${name}.gif`), await renderLoop(files, '#16161d', target.compose === 'effect' ? target.fps : 6));
  }
}
fs.rmSync(root, { recursive: true, force: true });
console.log('effects: ok');
