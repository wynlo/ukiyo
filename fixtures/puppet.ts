/**
 * Checks of `puppet` targets and of the character reference, on a small
 * project in a temp folder. A fake provider draws the edits as SVG, a little
 * moved and scaled, as an image model does. Run with `npm run check:puppet`.
 *
 * 1. `gen` draws the body first, then each limb on the marked body, with the
 *    approved character as the character reference.
 * 2. `final` keeps the approved pixels of the body, fills the place of the
 *    limbs, and places each limb on its approved place with the overlap.
 * 3. A limb that does not touch the body, and an edit that redraws the body,
 *    give a warning.
 * 4. The parts of the atlas rebuild the character.
 * 5. Strips: the character reference, its prompt text, and the body check.
 *    A large hand gives no warning.
 * 6. Prompts of targets with no character do not change.
 * 7. Manifest errors.
 * 8. Limbs with `cut` come from the approved art: one edit, exact pixels, and a
 *    round root under the body.
 * 9. Limbs given only by id are found in the approved art, and preset clips
 *    move every limb and return to their first pose.
 * 10. Pixel steps on drawn shapes: thin limbs at small sizes, detached art,
 *    limbs on the wrong side, the rim of a root, joints of front limbs.
 * 11. A hand that hangs from an arm, a redrawn body, a puppet that does not
 *    match its base or body at `pack`, a ship scale, and a rate limit in `gen`.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { loadConfig } from '../src/config.js';
import { loadManifest } from '../src/manifest.js';
import { readMeta, stagePath, targetDir } from '../src/meta.js';
import { bodyCore, bodyDrift } from '../src/ops/body.js';
import { matchLimbs } from '../src/ops/limbs.js';
import { resampleInputs } from '../src/ops/pack.js';
import { cutLimb, lockBody, removedArt } from '../src/ops/puppet.js';
import { readRaster, type Raster } from '../src/ops/raster.js';
import { createPipeline, type PipelineEvent } from '../src/pipeline.js';
import { composePrompt } from '../src/prompt/compose.js';
import { RateLimitError, type ImageProvider } from '../src/providers/types.js';
import { staleFrames } from '../src/stale.js';
import { renderStyle, starterStyle } from '../src/style.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ukiyo-puppet-check-'));
process.env.UKIYO_CACHE = path.join(root, '.cache');
const keep = process.argv.includes('--keep');

const GREEN = '#00FF00';
const SKIN = '#E8A06A';
const TUNIC = '#3A6FD8';
const body = `<ellipse cx="500" cy="500" rx="230" ry="260" fill="${TUNIC}"/><circle cx="500" cy="330" r="190" fill="${SKIN}"/><circle cx="440" cy="330" r="16" fill="#2A1A14"/><circle cx="560" cy="330" r="16" fill="#2A1A14"/><rect x="290" y="560" width="420" height="50" fill="#6A4020"/>`;
/** The arm lies over the tunic and has the colour of the face. The boot is dark and goes behind the body. */
const limbs: Record<string, string> = {
  arm: `<path d="M640 480 L790 560" stroke="${SKIN}" stroke-width="74" stroke-linecap="round"/>`,
  boot: `<ellipse cx="430" cy="770" rx="80" ry="56" fill="#3A241A"/>`,
  hand: `<circle cx="190" cy="560" r="50" fill="${SKIN}"/>`,
};
const character = `${limbs.boot}${body}${limbs.arm}${limbs.hand}`;
/** The box of the character's art in SVG units: the hand on the left, the arm on the right, the head, the boot. */
const ART = { x0: 140, y0: 140, x1: 790 + 37, y1: 826 };

const svg = (inner: string, background?: string) => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024">${background ? `<rect width="1024" height="1024" fill="${background}"/>` : ''}${inner}</svg>`);
/** SVG units to the canvas that `gen` sends (80% x 72% of 1024, centred). */
const onCanvas = (inner: string) => {
  const k = Math.min(819 / (ART.x1 - ART.x0), 737 / (ART.y1 - ART.y0));
  const tx = 512 - (k * (ART.x0 + ART.x1)) / 2;
  const ty = 512 - (k * (ART.y0 + ART.y1)) / 2;
  return `<g transform="translate(${tx} ${ty}) scale(${k})">${inner}</g>`;
};

type Call = { prompt: string; image?: string; refs: string[] };
const calls: Call[] = [];
/** Set to make the fake model misbehave. */
const fault = { loose: false, redraw: false, limit: false };
let serial = 0;

const provider: ImageProvider = {
  name: 'fake',
  check: async () => ({ ok: true, details: [] }),
  generate: async (prompt, options) => {
    calls.push({ prompt, refs: options.refs ?? [] });
    const file = path.join(root, `out-${(serial += 1)}.png`);
    const frame = (x: number, inner: string) => `<g transform="translate(${x} 250) scale(0.5)">${inner}</g>`;
    await sharp(svg(frame(0, character) + frame(500, `${limbs.boot}${body}${limbs.arm}<circle cx="190" cy="560" r="95" fill="${SKIN}"/>`), GREEN)).png().toFile(file);
    return { file };
  },
  edit: async (prompt, image, options) => {
    calls.push({ prompt, image, refs: options.refs ?? [] });
    if (fault.limit) throw new RateLimitError('limit', { retryAfterMs: 3_600_000 });
    const file = path.join(root, `out-${(serial += 1)}.png`);
    let art: Buffer;
    if (/remove these parts/.test(prompt)) {
      art = await sharp(svg(onCanvas(fault.redraw ? `<rect x="180" y="200" width="640" height="520" fill="#C03050"/><circle cx="500" cy="330" r="190" fill="${SKIN}"/>` : body), GREEN)).png().toBuffer();
    } else {
      const id = /one part of the character: the (\w+)/.exec(prompt)![1]!;
      const inner = fault.loose && id === 'arm' ? `<g transform="translate(130 60)">${limbs.arm}</g>` : limbs[id]!;
      art = await sharp(image).composite([{ input: svg(onCanvas(inner)) }]).png().toBuffer();
    }
    // The model never keeps the exact scale and place.
    const moved = await sharp(art).resize(1045, 1045).extract({ left: 4, top: 15, width: 1024, height: 1024 }).png().toBuffer();
    await sharp(moved).png().toFile(file);
    return { file };
  },
};

const manifest: object[] = [
  { target: 'hero', kind: 'character', compose: 'single', game: 'g', subject: 'a small hero', background: GREEN },
  {
    target: 'hero-puppet', kind: 'character', compose: 'puppet', game: 'g', base: 'hero/hero', subject: 'a small hero', background: GREEN,
    limbs: [
      { id: 'arm', label: 'the arm', z: 1, draw: true },
      { id: 'boot', label: 'the boot', z: -1, planted: true, draw: true },
      { id: 'hand', label: 'the hand', z: 2, floating: true, draw: true },
    ],
    animations: { wave: { durationMs: 400, keys: { arm: [{ t: 0 }, { t: 200, a: -30 }, { t: 400 }] } } },
  },
  { target: 'hero-walk', kind: 'character', compose: 'strip', game: 'g', subject: 'a small hero', background: GREEN, frames: ['idle', 'step'], character: 'hero/hero' },
  { target: 'other-walk', kind: 'character', compose: 'strip', game: 'g', subject: 'a fox', background: GREEN, frames: ['idle', 'step'] },
];

const alphaAt = (r: Raster, x: number, y: number) => (Math.round(x) < 0 || Math.round(x) >= r.width ? 0 : (r.data[(Math.round(y) * r.width + Math.round(x)) * 4 + 3] ?? 0));
const rgbAt = (r: Raster, x: number, y: number) => [0, 1, 2].map((c) => r.data[(Math.round(y) * r.width + Math.round(x)) * 4 + c] ?? 0);
const near = (a: number[], b: number[], tolerance: number) => a.every((v, i) => Math.abs(v - b[i]!) <= tolerance);
const hex = (h: string) => [1, 3, 5].map((i) => Number.parseInt(h.slice(i, i + 2), 16));

async function main() {
  fs.mkdirSync(path.join(root, 'art'), { recursive: true });
  fs.writeFileSync(path.join(root, 'art/style.md'), renderStyle(starterStyle));
  const manifestPath = path.join(root, 'art/manifest.json');
  const load = (list: object[]) => {
    fs.writeFileSync(manifestPath, JSON.stringify(list, null, 2));
    return loadManifest(manifestPath);
  };
  fs.writeFileSync(
    path.join(root, 'ukiyo.json'),
    JSON.stringify({ project: { name: 'puppet check' }, provider: { name: 'manual', gapMs: 0 }, kinds: { character: { height: 2, anchor: 'bottom-center' } }, atlas: { scale: 3, unit: 64 } }, null, 2),
  );
  const config = loadConfig(path.join(root, 'ukiyo.json'));
  const list = load(manifest);
  const target = (name: string) => list.find((t) => t.target === name)!;
  const events: PipelineEvent[] = [];
  const pipe = createPipeline(config, list, (e) => events.push(e), provider);
  const of = (type: string) => events.filter((e) => e.type === type).map((e) => e.message ?? '');

  const raw = path.join(targetDir(config, 'hero'), 'raw.png');
  fs.mkdirSync(path.dirname(raw), { recursive: true });
  await sharp(svg(character, GREEN)).png().toFile(raw);
  await pipe.cut(['hero']);
  await pipe.finalize(['hero']);
  pipe.review('hero', [], 'approved');

  // ---- 1. gen
  events.length = 0;
  await pipe.gen(['hero-puppet']);
  assert.deepEqual(of('error'), [], 'gen: no errors');
  assert.equal(calls.length, 4, 'one edit for the body and one for each limb');
  assert.match(calls[0]!.prompt, /remove these parts of it:\n- the arm\n- the boot\n- the hand/);
  assert.match(path.basename(calls[0]!.image!), /base-character/);
  for (const call of calls.slice(1)) {
    assert.match(path.basename(call.image!), /base-marker/, 'a limb is drawn on the marked body');
    assert.match(path.basename(call.refs[0]!), /base-character/, 'the character is the first reference');
    assert.match(call.prompt, /Image 2 \(.*base-character\.png\) is the approved character/);
    assert.doesNotMatch(call.prompt, /references only/);
  }
  assert.match(calls[1]!.prompt, /grows out of the body/);
  assert.match(calls[3]!.prompt, /floats beside the body/);
  await pipe.gen(['hero-puppet']);
  assert.equal(calls.length, 4, 'a second gen draws nothing');

  // ---- 2. final
  events.length = 0;
  await pipe.cut(['hero-puppet']);
  await pipe.finalize(['hero-puppet']);
  assert.deepEqual([...of('error'), ...of('warn')], [], 'final: no errors or warnings');
  const meta = readMeta(config, target('hero-puppet'));
  const hero = await readRaster(stagePath(config, 'hero', 'final', 'hero'));
  const k = hero.height / (ART.y1 - ART.y0);
  const heroMeta = readMeta(config, target('hero')).assets.hero!;
  const off = heroMeta.content ?? { x: 0, y: 0 };
  const at = (x: number, y: number): [number, number] => [off.x + (x - ART.x0) * k, off.y + (y - ART.y0) * k];
  const bodyPng = await readRaster(stagePath(config, 'hero-puppet', 'final', 'body'));
  const bodyPart = meta.assets.body!.part!;
  // Where the body frame sits on the approved final: from its art box, then to the px by the pixels that must be equal.
  const box = meta.assets.body!.content!;
  const same = (dx: number, dy: number) => {
    let n = 0;
    for (let y = 200; y < 700; y += 10) for (let x = 400; x < 560; x += 10) {
      const [hx, hy] = at(x, y).map(Math.round) as [number, number];
      if (near(rgbAt(bodyPng, hx - dx, hy - dy), rgbAt(hero, hx, hy), 0)) n += 1;
    }
    return n;
  };
  let [bx, by, exact] = [0, 0, -1];
  for (let dy = -4; dy <= 4; dy += 1) for (let dx = -4; dx <= 4; dx += 1) {
    const x = Math.round(at(270, 0)[0]) - box.x + dx;
    const y = Math.round(at(0, 140)[1]) - box.y + dy;
    const n = same(x, y);
    if (n > exact) [bx, by, exact] = [x, y, n];
  }
  const onBody = (x: number, y: number): [number, number] => [at(x, y)[0] - bx, at(x, y)[1] - by];
  assert.ok(near(rgbAt(bodyPng, ...onBody(660, 500)), hex(TUNIC), 20), `the tunic is filled behind the arm (${rgbAt(bodyPng, ...onBody(660, 500))})`);
  assert.equal(alphaAt(bodyPng, ...onBody(780, 555)), 0, 'the arm is gone beside the body');
  assert.equal(exact, 50 * 16, 'the body keeps the approved pixels');

  const jointOf = (id: string): [number, number] => {
    const part = meta.assets[id]!.part!;
    return [(part.x + part.joint.x + bx - off.x) / k + ART.x0, (part.y + part.joint.y + by - off.y) / k + ART.y0];
  };
  const [ax, ay] = jointOf('arm');
  assert.ok(ax > 620 && ax < 720 && ay > 460 && ay < 540, `the arm turns where it overlaps the body (${Math.round(ax)}, ${Math.round(ay)})`);
  const arm = await readRaster(stagePath(config, 'hero-puppet', 'final', 'arm'));
  const armPart = meta.assets.arm!.part!;
  const onArm = (x: number, y: number): [number, number] => [onBody(x, y)[0] - armPart.x, onBody(x, y)[1] - armPart.y];
  assert.ok(alphaAt(arm, ...onArm(650, 486)) > 200, 'the arm has its root over the body');
  // No marker colour is left on a limb.
  for (const id of ['arm', 'boot', 'hand']) {
    const limb = await readRaster(stagePath(config, 'hero-puppet', 'final', id));
    const want = id === 'boot' ? hex('#3A241A') : hex(SKIN);
    let wrong = 0;
    let n = 0;
    for (let p = 0; p < limb.width * limb.height; p += 1) {
      if ((limb.data[p * 4 + 3] ?? 0) < 60) continue;
      n += 1;
      if (!near([limb.data[p * 4]!, limb.data[p * 4 + 1]!, limb.data[p * 4 + 2]!], want, 45)) wrong += 1;
    }
    assert.ok(n > 100 && wrong / n < 0.01, `${id}: only its own colours (${wrong} of ${n} px differ)`);
  }
  assert.deepEqual([bodyPart.role, meta.assets.arm!.part!.parent, meta.assets.boot!.part!.parent, meta.assets.boot!.part!.z], ['plate', 'body', undefined, -1]);
  assert.ok(bodyPart.animations?.wave, 'the clips are on the body');
  assert.ok(fs.existsSync(path.join(targetDir(config, 'hero-puppet'), 'registered/joints.png')), 'the joint check image');

  // The joint check turns the limbs: its third and fourth panels differ from the rest pose beside the body.
  const joints = await readRaster(path.join(targetDir(config, 'hero-puppet'), 'registered/joints.png'));
  const panel = joints.width / 4;
  const differs = (a: number, b: number) => {
    let n = 0;
    for (let y = 0; y < joints.height; y += 2) for (let x = 0; x < panel; x += 2) if (!near(rgbAt(joints, a * panel + x, y), rgbAt(joints, b * panel + x, y), 60)) n += 1;
    return n / ((joints.height / 2) * (panel / 2));
  };
  assert.ok(differs(0, 1) < 0.005, `the rest pose is the approved character (${differs(0, 1)})`);
  assert.ok(differs(1, 2) > 0.005 && differs(1, 3) > 0.005, 'the limbs turn in the joint check');

  // ---- 4. the parts rebuild the character
  const order = ['body', 'arm', 'boot', 'hand'].sort((a, b) => meta.assets[a]!.part!.z - meta.assets[b]!.part!.z);
  const pad = 200;
  const built = await readRaster(
    await sharp({ create: { width: hero.width + pad * 2, height: hero.height + pad * 2, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
      .composite(order.map((id) => ({ input: stagePath(config, 'hero-puppet', 'final', id), left: Math.round(pad + bx + meta.assets[id]!.part!.x), top: Math.round(pad + by + meta.assets[id]!.part!.y) })))
      .png()
      .toBuffer(),
  );
  let bad = 0;
  let count = 0;
  for (let y = 0; y < hero.height; y += 1) for (let x = 0; x < hero.width; x += 1) {
    const [a, b] = [alphaAt(hero, x, y), alphaAt(built, x + pad, y + pad)];
    if (a < 250 && b < 250) continue;
    count += 1;
    if (Math.abs(a - b) > 128 || !near(rgbAt(hero, x, y), rgbAt(built, x + pad, y + pad), 60)) bad += 1;
  }
  assert.ok(bad / count < 0.03, `the parts rebuild the character (${((bad / count) * 100).toFixed(1)}% differs)`);

  pipe.review('hero-puppet', [], 'approved');
  events.length = 0;
  await pipe.finalize(['hero-puppet']);
  assert.equal(readMeta(config, target('hero-puppet')).assets.arm!.status, 'approved', 'an unchanged rebuild keeps the approval');
  const packed = await pipe.pack(['g'], true);
  const atlas = JSON.parse(fs.readFileSync(packed[0]!.png.replace(/\.png$/, '.json'), 'utf8')) as { frames: Record<string, { part?: object }> };
  assert.ok(atlas.frames['hero-puppet/arm']?.part && atlas.frames['hero-puppet/body']?.part, 'the atlas has the parts');

  // ---- 3. faults
  fault.loose = true;
  pipe.redo('hero-puppet', 'arm');
  events.length = 0;
  await pipe.gen(['hero-puppet']);
  await pipe.cut(['hero-puppet']);
  await pipe.finalize(['hero-puppet']);
  assert.equal(calls.length, 5, 'redo of one limb draws one limb');
  assert.ok(of('warn').some((m) => /^arm: does not touch the body/.test(m)), `a loose arm warns: ${of('warn').join('; ')}`);
  fault.loose = false;
  fault.redraw = true;
  events.length = 0;
  await pipe.gen(['hero-puppet'], true);
  await pipe.cut(['hero-puppet']);
  await pipe.finalize(['hero-puppet']);
  assert.ok(of('warn').some((m) => /^body: the edit drew the body again/.test(m)), `a redrawn body warns: ${[...of('warn'), ...of('error')].join('; ')}`);

  // ---- 5. strips
  calls.length = 0;
  events.length = 0;
  await pipe.gen(['hero-walk']);
  assert.match(path.basename(calls[0]!.refs[0]!), /\.png$/);
  assert.match(calls[0]!.prompt, /Draw the character of image 1\./);
  assert.match(calls[0]!.prompt, /Every limb grows out of the body/);
  await pipe.cut(['hero-walk']);
  await pipe.finalize(['hero-walk']);
  assert.deepEqual([...of('error'), ...of('warn')].filter((m) => /the body is/.test(m)), [], 'a large hand is not a body change');
  const core = async (inner: string) => bodyCore(await readRaster(svg(inner)))!;
  const raised = bodyDrift(await core(character), await core(`${limbs.boot}${body}<path d="M640 480 L760 330" stroke="${SKIN}" stroke-width="74" stroke-linecap="round"/>`));
  assert.ok(Math.abs(raised.shape) < 0.1 && Math.abs(raised.size) < 0.05, `a raised arm is not a body change (${raised.shape.toFixed(2)}, ${raised.size.toFixed(2)})`);
  const wide = bodyDrift(await core(character), await core(`<g transform="translate(-150 0) scale(1.3 1)">${body}</g>`));
  assert.ok(wide.shape > 0.2, `a wider body is a body change (${wide.shape.toFixed(2)})`);

  // ---- 6. prompts with no character
  await pipe.gen(['other-walk'], true);
  const plain = composePrompt(config, target('other-walk'));
  assert.doesNotMatch(plain, /approved character|grows out of the body/);
  assert.match(plain, /Only the pose changes\. Keep the head size constant\.\nUse /, 'the v1 strip prompt is unchanged');

  // ---- 8. limbs cut from the approved art
  const boxOf = (x0: number, y0: number, x1: number, y1: number) => [(x0 - ART.x0) / (ART.x1 - ART.x0), (y0 - ART.y0) / (ART.y1 - ART.y0), (x1 - x0) / (ART.x1 - ART.x0), (y1 - y0) / (ART.y1 - ART.y0)];
  fault.redraw = false;
  calls.length = 0;
  events.length = 0;
  const cutList = load([manifest[0]!, {
    ...manifest[1]!, target: 'hero-cut', animations: undefined, limbs: [
      { id: 'arm', label: 'the arm', z: 1, cut: boxOf(590, 430, 840, 610) },
      { id: 'boot', label: 'the boot', z: -1, cut: boxOf(340, 700, 520, 840) },
      { id: 'hand', label: 'the hand', floating: true, cut: boxOf(130, 500, 250, 620) },
    ],
  }]);
  const cutPipe = createPipeline(config, cutList, (e) => events.push(e), provider);
  await cutPipe.gen(['hero-cut']);
  await cutPipe.cut(['hero-cut']);
  await cutPipe.finalize(['hero-cut']);
  assert.equal(calls.length, 1, 'cut limbs use one edit, for the body');
  assert.deepEqual([...of('error'), ...of('warn')], [], 'cut limbs: no errors or warnings');
  const cutMeta = readMeta(config, cutList[1]!).assets;
  const boot = await readRaster(stagePath(config, 'hero-cut', 'final', 'boot'));
  const bootPart = cutMeta.boot!.part!;
  assert.ok(alphaAt(boot, bootPart.joint.x, bootPart.joint.y - 8) > 200, 'the boot has a root above its joint, under the body');
  let bootWrong = 0;
  for (let p = 0; p < boot.width * boot.height; p += 1) if ((boot.data[p * 4 + 3] ?? 0) > 200 && !near([0, 1, 2].map((c) => boot.data[p * 4 + c]!), hex('#3A241A'), 45)) bootWrong += 1;
  assert.ok(bootWrong < 20, `the root has the colour of the boot (${bootWrong} px differ)`);
  const cutArm = await readRaster(stagePath(config, 'hero-cut', 'final', 'arm'));
  assert.ok(Math.abs(cutArm.width - arm.width) < 12 && Math.abs(cutArm.height - arm.height) < 12, `an arm in front keeps its shape (${cutArm.width}x${cutArm.height}, drawn ${arm.width}x${arm.height})`);

  // ---- 9. limbs found by name, and preset clips
  const autoList = load([manifest[0]!, { ...manifest[1]!, target: 'hero-auto', limbs: ['left-hand', 'boot', 'right-arm'], animations: { idle: 'breathe', wave: 'wave', walk: 'walk', swim: 'swim', hop: 'hop' } }]);
  events.length = 0;
  calls.length = 0;
  const autoPipe = createPipeline(config, autoList, (e) => events.push(e), provider);
  await autoPipe.gen(['hero-auto']);
  await autoPipe.cut(['hero-auto']);
  await autoPipe.finalize(['hero-auto']);
  assert.equal(calls.length, 1, 'limbs found by name use one edit');
  assert.match(calls[0]!.prompt, /- the hand at the left side of the image\n- the boot\n- the arm at the right side of the image/);
  assert.deepEqual([...of('error'), ...of('warn')], [], 'found limbs: no errors or warnings');
  const auto = readMeta(config, autoList[1]!).assets;
  for (const [id, cutId] of [['left-hand', 'hand'], ['boot', 'boot'], ['right-arm', 'arm']] as const) {
    const [a, b] = [auto[id]!, cutMeta[cutId]!];
    assert.ok(Math.abs(a.width! - b.width!) <= 2 && Math.abs(a.part!.x - b.part!.x) <= 2 && Math.abs(a.part!.y - b.part!.y) <= 2, `${id} is the same art as its cut box gives`);
  }
  assert.deepEqual(['left-hand', 'boot', 'right-arm'].map((id) => Math.sign(auto[id]!.part!.z)), [1, -1, auto['right-arm']!.part!.z < 0 ? -1 : 1], 'the boot is behind the body');
  const clips = auto.body!.part!.animations!;
  assert.deepEqual(Object.keys(clips), ['idle', 'wave', 'walk', 'swim', 'hop']);
  for (const [name, clip] of Object.entries(clips)) for (const [id, list2] of Object.entries(clip.keys)) {
    assert.ok(auto[id], `${name} moves an output`);
    assert.equal(list2[0]!.t, 0, `${name}/${id} starts at 0`);
    assert.equal(list2.at(-1)!.t, clip.durationMs, `${name}/${id} ends with the clip`);
    assert.deepEqual({ ...list2[0], t: 0 }, { ...list2.at(-1), t: 0 }, `${name}/${id} ends in its first pose`);
  }
  assert.ok(clips.wave!.keys['right-arm']!.some((k) => k.a === -38), 'the right arm waves up');
  const preview = fs.readFileSync(path.join(targetDir(config, 'hero-auto'), 'preview.html'), 'utf8');
  assert.match(preview, /"id":"right-arm"/);
  events.length = 0;
  const manyPipe = createPipeline(config, load([manifest[0]!, { ...manifest[1]!, target: 'hero-auto', limbs: ['left-hand', 'boot', 'right-arm', 'tail'], animations: undefined }]), (e) => events.push(e), provider);
  await manyPipe.finalize(['hero-auto']);
  assert.ok(of('error').some((m) => /not found\. The body edit removed 3 separate areas for 4 limbs/.test(m)), `a limb with no art is an error: ${of('error').join('; ')}`);

  // ---- 10. pixel steps
  const shape = async (size: number, inner: string) => readRaster(await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="${size}" height="${size}">${inner}</svg>`)).png().toBuffer());
  const ball = '<circle cx="50" cy="50" r="30" fill="#E8A06A"/>';
  const stick = (x: number, w: number) => `<path d="M${x < 50 ? 25 : 75} 55 L${x} 62" stroke="#3A6FD8" stroke-width="${w}" stroke-linecap="round"/>`;
  for (const size of [64, 128, 192, 512]) {
    const art = await shape(size, stick(96, Math.max(3, 300 / size)) + ball);
    const locked = lockBody(art, await shape(size, ball)).raster;
    assert.equal(removedArt(art, locked).regions.length, 1, `a thin limb is found at ${size} px`);
  }
  const spark = '<circle cx="88" cy="12" r="2.5" fill="#FFE060"/>';
  const sparkled = await shape(512, stick(96, 10) + ball + spark);
  const kept = lockBody(sparkled, await shape(512, ball + spark)).raster;
  assert.equal(alphaAt(kept, 450, 61), 255, 'a sparkle that the edit kept stays on the body');
  assert.equal(removedArt(sparkled, kept).regions.length, 1, 'the sparkle is not a limb');
  const oneArm = await shape(512, stick(96, 10) + ball);
  const bare = await shape(512, ball);
  const sides = removedArt(oneArm, bare);
  assert.deepEqual(matchLimbs(oneArm, bare, sides, ['left-arm']).missing, ['left-arm'], 'a limb does not take art of the other side');
  const twoArms = await shape(512, stick(96, 10) + stick(4, 10) + ball);
  const extra = matchLimbs(twoArms, bare, removedArt(twoArms, bare), ['left-arm']);
  assert.deepEqual([extra.missing, extra.spare, extra.regions.get('left-arm')!.length], [[], 1, 1], 'art of the other side is reported');
  for (const behind of [true, false]) {
    const piece = cutLimb(oneArm, bare, sides.mask, sides.regions, behind);
    assert.ok(piece.joint && piece.joint[0] > 395 && piece.joint[0] < 420, `the joint is at the body's edge (${piece.joint})`);
    for (const p of sides.regions[0]!.pixels) assert.ok(piece.raster.data[p * 4 + 3]! >= oneArm.data[p * 4 + 3]!, 'the root does not clear limb pixels');
  }

  // ---- 11. hierarchy, redrawn body, pack, ship scale, rate limit
  const nestList = load([manifest[0]!, {
    ...manifest[1]!, target: 'hero-nest', animations: undefined, limbs: [
      { id: 'tip', parent: 'upper', cut: boxOf(735, 430, 840, 610) },
      { id: 'upper', cut: boxOf(590, 430, 735, 610) },
      { id: 'boot' }, { id: 'left-hand' },
    ],
  }]);
  events.length = 0;
  const nestPipe = createPipeline(config, nestList, (e) => events.push(e), provider);
  await nestPipe.gen(['hero-nest']);
  await nestPipe.cut(['hero-nest']);
  await nestPipe.finalize(['hero-nest']);
  assert.deepEqual([...of('error'), ...of('warn')], [], 'a nested limb: no errors or warnings');
  const nest = readMeta(config, nestList[1]!).assets;
  const placeOf = (id: string) => [nest[id]!.part!.x + nest[id]!.part!.joint.x + nest.body!.part!.x, nest[id]!.part!.y + nest[id]!.part!.joint.y] as const;
  const perUnit = k;
  const span = (placeOf('tip')[0] - placeOf('upper')[0]) / perUnit;
  assert.ok(span > 20 && span < 130, `the hand turns where it meets the arm (${span.toFixed(0)} units from the shoulder)`);
  assert.ok(nest.tip!.part!.z < nest.upper!.part!.z, 'its root is behind the arm');
  assert.equal(nest.tip!.part!.parent, 'upper');

  fault.redraw = true;
  events.length = 0;
  const beforeRedraw = fs.readFileSync(stagePath(config, 'hero-auto', 'final', 'boot'));
  const autoAgain = createPipeline(config, load([manifest[0]!, { ...manifest[1]!, target: 'hero-auto', limbs: ['left-hand', 'boot', 'right-arm'], animations: undefined }]), (e) => events.push(e), provider);
  await autoAgain.gen(['hero-auto'], true);
  await autoAgain.cut(['hero-auto']);
  await autoAgain.finalize(['hero-auto']);
  assert.ok(of('error').some((m) => /limbs cannot be cut/.test(m)), `a redrawn body stops cut limbs: ${of('error').join('; ')}`);
  assert.ok(beforeRedraw.equals(fs.readFileSync(stagePath(config, 'hero-auto', 'final', 'boot'))), 'the finals are kept');
  fault.redraw = false;

  const shipList = load([manifest[0]!, { ...manifest[1]!, target: 'hero-ship', limbs: ['left-hand', 'boot', 'right-arm'], animations: undefined }]);
  const ship = createPipeline(config, shipList, (e) => events.push(e), provider);
  const shipNow = async () => {
    events.length = 0;
    await ship.pack(['g']);
    return of('error');
  };
  await ship.gen(['hero-ship']);
  await ship.cut(['hero-ship']);
  await ship.finalize(['hero-ship']);
  ship.review('hero-ship', [], 'approved');
  const atlasDrop = path.join(config.atlasDir, 'g.json');
  fs.rmSync(atlasDrop, { force: true });
  assert.deepEqual(await shipNow(), [], 'a puppet that matches its base packs');
  const recolour = async (file: string) => {
    const r = await readRaster(file);
    for (let p = 0; p < r.width * r.height; p += 1) if (r.data[p * 4 + 3]! > 200) r.data[p * 4] = Math.max(0, r.data[p * 4]! - 9);
    await sharp(r.data, { raw: { width: r.width, height: r.height, channels: 4 } }).png().toFile(file);
  };
  await recolour(stagePath(config, 'hero-ship', 'final', 'body'));
  ship.review('hero-ship', ['body'], 'approved');
  assert.ok((await shipNow()).some((m) => /hero-ship\/boot is placed on another body/.test(m)), 'limbs of another body do not pack');
  await ship.finalize(['hero-ship']);
  ship.review('hero-ship', [], 'approved');
  assert.deepEqual(await shipNow(), [], 'a rebuilt puppet packs');
  await recolour(stagePath(config, 'hero', 'final', 'hero'));
  ship.review('hero', [], 'approved');
  assert.ok((await shipNow()).some((m) => /hero-ship\/body is made from another hero\/hero/.test(m)), 'a puppet of an older base does not pack');

  const parts = Object.entries(readMeta(config, shipList[1]!).assets).map(([id, a]) => ({ name: `hero-ship/${id}`, file: stagePath(config, 'hero-ship', 'final', id), width: a.width!, height: a.height!, anchor: { x: 0, y: 0 }, part: a.part! }));
  const plain2x = await resampleInputs(parts, 2 / 3, path.join(root, 'ship-a'));
  const seamed = await resampleInputs(parts, 2 / 3, path.join(root, 'ship-b'), (frame) => stagePath(config, 'hero-ship', 'final', frame.split('/')[1]!));
  for (let i = 0; i < parts.length; i += 1) assert.ok(fs.readFileSync(plain2x[i]!.file).equals(fs.readFileSync(seamed[i]!.file)), `${parts[i]!.name} keeps its colours at the ship scale`);

  const sized = (atlas: object) => staleFrames({ ...config, atlas: { ...config.atlas, ...atlas } }, shipList).filter((r) => r.reason === 'size').length;
  assert.equal(sized({}), 0, 'the atlas matches its finals');
  assert.ok(sized({ shipScale: 2 }) > 0, 'a new ship scale makes the atlas stale');

  const limitList = load([manifest[0]!, ...['one', 'two'].map((id) => ({ ...manifest[1]!, target: id, limbs: ['boot'], animations: undefined }))]);
  fault.limit = true;
  calls.length = 0;
  events.length = 0;
  await createPipeline(config, limitList, (e) => events.push(e), provider).gen(['one', 'two']);
  assert.equal(calls.length, 1);
  assert.deepEqual([...new Set(events.filter((e) => 'target' in e).map((e) => (e as { target: string }).target))], ['one'], 'a rate limit stops the whole step');
  fault.limit = false;

  // ---- 7. manifest errors
  const puppet = manifest[1] as Record<string, unknown>;
  const fails = (change: object, pattern: RegExp) => assert.throws(() => load([manifest[0]!, { ...puppet, ...change }]), pattern);
  fails({ limbs: [{ id: 'a', draw: true, cut: [0, 0, 1, 1] }], animations: undefined }, /"draw" or "cut", not both/);
  fails({ animations: { idle: 'dance' } }, /idle/);
  fails({ base: 'nobody/x' }, /not in the manifest/);
  fails({ drawn: 40 }, /A puppet target takes the scale of its base/);
  fails({ limbs: [{ id: 'body', label: 'x' }], animations: undefined }, /named twice/);
  fails({ limbs: [{ id: 'a', label: 'x', parent: 'b' }, { id: 'b', label: 'y', parent: 'a' }], animations: undefined }, /form a loop/);
  fails({ animations: { w: { durationMs: 1, keys: { leg: [{ t: 0 }] } } } }, /moves "leg"/);
  assert.throws(() => load([puppet, manifest[0]!]), /must come before/);
}

main()
  .then(() => console.log('puppet: all checks passed'))
  .finally(() => (keep ? console.log(root) : fs.rmSync(root, { recursive: true, force: true })))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
