/**
 * Checks of the motion preview on small art in a temp folder. Run with
 * `npm run check:motion`.
 *
 * 1. Poses, faces and the lag of a bend have known values.
 * 2. The rest motion of materials is one clip that ends where it starts.
 * 3. The GIF has the frames, delays and loop of its clips, and a part moves.
 * 4. A split on its base, rigged parts and a turn get a GIF. Art with no motion gets none.
 * 5. The same art is not rendered again. Changed art is.
 * 6. The packed scene reads the same poses from an atlas.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { loadConfig } from '../src/config.js';
import { loadManifest, type Target } from '../src/manifest.js';
import { readMeta, stagePath, writeMeta, type PartMeta, type RigClip } from '../src/meta.js';
import { motionGifPath, writeMotionGif } from '../src/motion/gif.js';
import { makeProof, reviewProof } from '../src/review/proof.js';
import { bendAngle, faceAt, poseAt, restClip, sceneAt, timeline, turnTime, type MotionPart } from '../src/motion/pose.js';
import { finalScene, packedScene } from '../src/motion/scene.js';
import { renderStyle, starterStyle } from '../src/style.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ukiyo-motion-check-'));
process.env.UKIYO_CACHE = path.join(root, '.cache');
const close = (a: number, b: number, message: string, by = 1e-6) => assert.ok(Math.abs(a - b) <= by, `${message}: ${a}, expected ${b}`);

const wave: RigClip = { durationMs: 1000, loop: true, keys: { arm: [{ t: 0 }, { t: 500, a: 60 }, { t: 1000 }], tail: [{ t: 0 }, { t: 500, a: 40 }, { t: 1000 }] }, faces: { arm: [{ t: 200, id: 'fist' }, { t: 600, id: null }] } };

function poses(): void {
  close(poseAt(wave, 'arm', 500).a, 60, 'a key');
  close(poseAt(wave, 'arm', 250).a, 30, 'the middle of an eased step');
  assert.ok(poseAt(wave, 'arm', 100).a < 12, 'an eased step starts slowly');
  close(poseAt({ ...wave, linear: true }, 'arm', 100).a, 12, 'a linear step');
  assert.deepEqual(poseAt(wave, 'leg', 300), { a: 0, dx: 0, dy: 0, sx: 1, sy: 1, glow: 0 }, 'a part with no keys rests');
  assert.deepEqual([0, 200, 599, 600].map((t) => faceAt(wave, 'arm', t)), [null, 'fist', 'fist', null]);
  const bend = { id: 'tail', lagMs: 200 };
  close(bendAngle(wave, bend, 500, 0), 40, 'the start of the bend has no lag');
  close(bendAngle(wave, bend, 700, 1), 40, 'the tip is 200 ms later');
  close(bendAngle(wave, bend, 100, 1), poseAt(wave, 'tail', 900).a, 'a loop takes the lag from its end');
  close(bendAngle({ ...wave, loop: false }, bend, 100, 1), 0, 'a clip that does not loop starts at rest');
  assert.deepEqual([0, 300, 780, 1260, 1560, 1860, 2340, 2820].map((t) => turnTime(960, t)), [0, 0, 480, 960, 960, 960, 480, 0], 'the turn plays there, waits, and plays back');
}

function rests(): void {
  const part = (id: string, kind: string, amount: number, periodMs?: number): MotionPart => ({ id, x: 0, y: 0, width: 10, height: 10, joint: { x: 5, y: 0 }, z: 1, role: 'piece', rest: { kind, amount: [amount, amount], ...(periodMs ? { periodMs: [periodMs, periodMs] as [number, number] } : {}) } });
  const clip = restClip([part('a', 'swing', 8, 3000), part('b', 'flutter', 6, 1100), part('c', 'glow', 0.5), part('d', 'stretch', 0.1), part('e', 'spin', 120), part('f', 'unknown', 3)])!;
  assert.deepEqual(Object.keys(clip.keys), ['a', 'b', 'c', 'd', 'e'], 'a kind with no preview rests');
  for (const id of ['a', 'b', 'c', 'd']) {
    const [first, last] = [poseAt(clip, id, 0), poseAt(clip, id, clip.durationMs)];
    for (const channel of ['a', 'sy', 'glow'] as const) close(first[channel], last[channel], `${id} ends where it starts`, 1e-6);
  }
  close(poseAt(clip, 'e', clip.durationMs).a % 360, 0, 'a spin ends on a whole turn');
  assert.ok(Math.max(...clip.keys.a!.map((k) => Math.abs(k.a!))) > 7.9, 'a swing reaches its amount');
  assert.equal(restClip([{ ...part('a', 'swing', 8), rest: undefined }]), undefined);
}

async function gifs(): Promise<void> {
  fs.mkdirSync(path.join(root, 'art'), { recursive: true });
  fs.writeFileSync(path.join(root, 'art/style.md'), renderStyle(starterStyle));
  const item = { kind: 'item', group: 'g', subject: 'a thing' };
  const puppet = (target: string) => ({ ...item, target, compose: 'puppet', base: 'lamp/lamp', limbs: ['arm'] });
  const list = [
    { ...item, target: 'lamp', compose: 'single' },
    puppet('hero'),
    puppet('hero-front'),
    puppet('still'),
    { ...item, target: 'lamp-split', compose: 'split', base: 'lamp/lamp', pieces: [{ id: 'shade', box: [0, 0, 0.5, 0.5], joint: [0.5, 0] }] },
    { ...item, target: 'robot', compose: 'parts', parts: [{ label: 'body' }, { label: 'arm' }], rig: { root: 'body', bones: { arm: { at: [0.5, 0.2], joint: [0.5, 0.1], z: 1 } } } },
  ];
  fs.writeFileSync(path.join(root, 'art/manifest.json'), JSON.stringify(list));
  fs.writeFileSync(path.join(root, 'ukiyo.json'), JSON.stringify({ project: { name: 'motion check' }, provider: { name: 'manual' }, atlas: { dir: 'atlas' }, kinds: { item: { height: 1, anchor: 'bottom-center' } } }));
  const config = loadConfig(path.join(root, 'ukiyo.json'));
  const manifest = loadManifest(path.join(root, 'art/manifest.json'));
  const of = (name: string): Target => manifest.find((t) => t.target === name)!;
  const art = async (target: string, name: string, width: number, height: number, color: string, part?: Partial<PartMeta>) => {
    const file = stagePath(config, target, 'final', name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    await sharp({ create: { width, height, channels: 4, background: color } }).png().toFile(file);
    const meta = readMeta(config, of(target));
    meta.assets[name] = { ...meta.assets[name]!, status: 'pending', width, height, ...(part ? { part: { base: `${target}/body`, baseWidth: 60, baseHeight: 80, x: 0, y: 0, joint: { x: 30, y: 40 }, z: 0, role: 'piece', ...part } } : {}) };
    writeMeta(config, meta);
  };
  const arm: Partial<PartMeta> = { x: 25, y: 20, joint: { x: 5, y: 2 }, z: 1, parent: 'body' };
  const nod: RigClip = { durationMs: 1800, loop: true, keys: { arm: [{ t: 0 }, { t: 900, a: 80 }, { t: 1800 }] } };
  const hop: RigClip = { durationMs: 700, loop: false, keys: { body: [{ t: 0 }, { t: 350, dy: -20 }, { t: 700 }] } };
  await art('lamp', 'lamp', 60, 80, '#cc3333');
  for (const name of ['hero', 'hero-front', 'still', 'robot']) {
    const turn: PartMeta['turn'] = { side: 'hero/body', durationMs: 900, swap: [300, 600], offset: { x: 0, y: 0 }, clips: { side: { durationMs: 900, loop: false, keys: {} }, front: { durationMs: 900, loop: false, keys: {} } } };
    await art(name, 'body', 60, 80, name === 'hero-front' ? '#33aa44' : '#cc3333', { role: 'plate', ...(name === 'still' ? {} : { animations: { nod, hop } }), ...(name === 'hero-front' ? { turn } : {}) });
    await art(name, 'arm', 10, 40, '#2233cc', arm);
  }
  await art('lamp-split', 'shade', 20, 40, '#2233cc', { ...arm, parent: undefined, base: 'lamp', rig: { material: 'cloth', rest: { kind: 'swing', amount: [30, 30], periodMs: [2400, 2400] }, lag: 0, stagger: 0 } });

  const frameOf = async (name: string, page: number) => sharp(motionGifPath(config, name), { page }).removeAlpha().raw().toBuffer();
  const metaOf = async (name: string) => sharp(motionGifPath(config, name), { animated: true }).metadata();

  assert.equal(await writeMotionGif(config, manifest, of('hero')), 'written');
  const hero = await metaOf('hero');
  assert.equal(hero.pages, 1800 / 50 + (700 + 300) / 50, 'one frame per 50 ms: the loop once, the hop and its hold');
  assert.ok(hero.delay!.every((ms) => ms === 50) && hero.loop === 0, 'even delays, and it loops');
  const [rest, up] = [await frameOf('hero', 0), await frameOf('hero', 18)];
  const artBytes = rest.length - hero.width! * 34 * 3;
  assert.ok(!rest.subarray(0, artBytes).equals(up.subarray(0, artBytes)), 'the arm moves');
  assert.ok(rest.subarray(artBytes).equals(up.subarray(artBytes)), 'the label of a clip stays');
  assert.ok(!rest.subarray(artBytes).equals((await frameOf('hero', 40)).subarray(artBytes)), 'the next clip has another label');

  assert.equal(await writeMotionGif(config, manifest, of('hero')), 'kept', 'the same art');
  await art('hero', 'arm', 10, 40, '#22cccc', arm);
  assert.equal(await writeMotionGif(config, manifest, of('hero')), 'written', 'changed art');
  fs.rmSync(motionGifPath(config, 'hero'));
  assert.equal(await writeMotionGif(config, manifest, of('hero')), 'written', 'a file that is gone');

  const front = finalScene(config, manifest, of('hero-front'))!;
  assert.deepEqual(timeline(front.scene).map((i) => i.label), ['nod', 'hop', 'turn']);
  const turnItem = timeline(front.scene)[2]!;
  assert.deepEqual([0, 750, 1200, 2250].map((t) => sceneAt(front.scene, turnItem, t)[0]!.set), ['side', 'view', 'side', 'view'], 'side, front, side, and back');
  assert.equal(await writeMotionGif(config, manifest, of('hero-front')), 'written');
  const { proof } = await makeProof([{ config, manifest }], { targets: ['hero-front'], only: ['multipart'] });
  await art('hero', 'arm', 10, 40, '#cc22cc', arm);
  assert.throws(() => reviewProof(config, String(proof!.id), { numbers: ['1'], status: 'approved' }), /changed after the proof/, 'the side view changed');

  assert.equal(await writeMotionGif(config, manifest, of('lamp-split')), 'written', 'a split over its base');
  assert.deepEqual(sceneAt(finalScene(config, manifest, of('lamp-split'))!.scene, undefined, 0).map((m) => m.id), ['@base', 'shade']);
  assert.equal(await writeMotionGif(config, manifest, of('robot')), 'written', 'rigged parts');
  for (const name of ['still', 'lamp']) {
    assert.equal(await writeMotionGif(config, manifest, of(name)), 'none', `${name} does not move`);
    assert.equal(fs.existsSync(motionGifPath(config, name)), false);
  }

  fs.rmSync(stagePath(config, 'robot', 'final', 'arm'));
  assert.equal(await writeMotionGif(config, manifest, of('robot')), 'none', 'a frame is gone');
  assert.equal(fs.existsSync(motionGifPath(config, 'robot')), false, 'the old GIF does not show art that is gone');

  const body = readMeta(config, of('hero')).assets.body!.part!;
  const frames = { 'hero/body': { frame: { x: 0, y: 0, w: 60, h: 80 }, part: body }, 'hero/arm': { frame: { x: 68, y: 0, w: 10, h: 40 }, part: readMeta(config, of('hero')).assets.arm!.part! } };
  assert.equal(packedScene(config, of('hero')), undefined, 'not packed yet');
  fs.mkdirSync(config.atlasDir, { recursive: true });
  fs.writeFileSync(path.join(config.atlasDir, 'g.json'), JSON.stringify({ frames }));
  const packed = packedScene(config, of('hero'))!;
  const final = finalScene(config, manifest, of('hero'))!;
  const item0 = timeline(final.scene)[0]!;
  assert.deepEqual(sceneAt(packed.scene, timeline(packed.scene)[0], 700), sceneAt(final.scene, item0, 700), 'the atlas gives the same meshes');
  assert.deepEqual(packed.art.view.arm, { x: 68, y: 0, w: 10, h: 40 });
}

async function main() {
  poses();
  rests();
  await gifs();
}

main()
  .then(() => console.log('motion: all checks passed'))
  .finally(() => fs.rmSync(root, { recursive: true, force: true }))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
