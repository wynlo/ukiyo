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
 * 12. A mirrored limb, a face, and the turn between two views: both views show
 *    the head in the same place and size when they change.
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
import { bentSpine } from '../src/motion/pose.js';
import { bendRaster } from '../src/ops/bend.js';
import { MOTION_PRESETS, presetClip, turnClips, type Clip, type TurnView } from '../src/ops/motion.js';
import { coveredBy, cutLimb, limbPixels, lockBody, removedArt } from '../src/ops/puppet.js';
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
    } else if (/one change to its face/.test(prompt)) {
      art = await sharp(svg(onCanvas(`<g transform="translate(5 4)">${character}<circle cx="740" cy="537" r="22" fill="#2A1A14"/></g>`), GREEN)).png().toBuffer();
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
  { target: 'hero', kind: 'character', compose: 'single', group: 'g', subject: 'a small hero', background: GREEN },
  {
    target: 'hero-puppet', kind: 'character', compose: 'puppet', group: 'g', base: 'hero/hero', subject: 'a small hero', background: GREEN,
    limbs: [
      { id: 'arm', label: 'the arm', z: 1, draw: true },
      { id: 'boot', label: 'the boot', z: -1, planted: true, draw: true },
      { id: 'hand', label: 'the hand', z: 2, floating: true, draw: true },
    ],
    animations: { wave: { durationMs: 400, keys: { arm: [{ t: 0 }, { t: 200, a: -30 }, { t: 400 }] } } },
  },
  { target: 'hero-walk', kind: 'character', compose: 'strip', group: 'g', subject: 'a small hero', background: GREEN, frames: ['idle', 'step'], character: 'hero/hero' },
  { target: 'other-walk', kind: 'character', compose: 'strip', group: 'g', subject: 'a fox', background: GREEN, frames: ['idle', 'step'] },
];

const alphaAt = (r: Raster, x: number, y: number) => (Math.round(x) < 0 || Math.round(x) >= r.width ? 0 : (r.data[(Math.round(y) * r.width + Math.round(x)) * 4 + 3] ?? 0));
const rgbAt = (r: Raster, x: number, y: number) => [0, 1, 2].map((c) => r.data[(Math.round(y) * r.width + Math.round(x)) * 4 + c] ?? 0);
const near = (a: number[], b: number[], tolerance: number) => a.every((v, i) => Math.abs(v - b[i]!) <= tolerance);
const hex = (h: string) => [1, 3, 5].map((i) => Number.parseInt(h.slice(i, i + 2), 16));

/** A limb that fades into the marker body keeps no marker colour, and a body hidden by a limb of its own colour is clean. */
function checkFade() {
  const size = 200;
  const paint = (at: (x: number, y: number) => number[]): Raster => {
    const data = Buffer.alloc(size * size * 4);
    for (let p = 0; p < size * size; p += 1) data.set(at(p % size, Math.floor(p / size)), p * 4);
    return { width: size, height: size, data } as Raster;
  };
  const marker = [32, 216, 240];
  const cream = [254, 238, 221];
  const onBody = (y: number) => y < 120;
  const body = paint((_x, y) => (onBody(y) ? [...cream, 255] : [0, 0, 0, 0]));
  // The limb is a column from y 60 to 190. Its top 40 px fade into the marker.
  const edit = paint((x, y) => {
    const share = x >= 80 && x < 120 && y < 190 ? Math.max(0, Math.min(1, (y - 60) / 40)) : 0;
    if (share === 0) return onBody(y) ? [...marker, 255] : [0, 0, 0, 0];
    return [...cream.map((v, c) => Math.round(v * share + marker[c]! * (1 - share))), 255];
  });
  for (const behind of [false, true]) {
    const limb = limbPixels(edit, '#20D8F0', body, 64, behind);
    let worst = 0;
    for (let p = 0; p < size * size; p += 1) if (limb.data[p * 4 + 3]! > 8) worst = Math.max(worst, ...cream.map((v, c) => Math.abs(v - limb.data[p * 4 + c]!)));
    assert.ok(worst <= 12, `no marker colour stays in the limb (off by ${worst})`);
    const half = limb.data[(80 * size + 100) * 4 + 3]!;
    assert.ok(behind ? half > 240 : Math.abs(half - 128) < 12, `the root ${behind ? 'behind the body is solid' : 'fades'} (${half})`);
    assert.ok(limb.data[(150 * size + 100) * 4 + 3]! > 250, 'the limb itself is solid');
  }
  // The approved art has a shade of the limb, close to the body's colour.
  const approved = paint((x, y) => (onBody(y) ? (x >= 80 && x < 120 && y > 60 ? [240, 215, 195, 255] : [...cream, 255]) : [0, 0, 0, 0]));
  const limb = paint((x, y) => (x >= 80 && x < 120 && y > 60 ? [...cream, 255] : [0, 0, 0, 0]));
  const locked = lockBody(approved, body, { redrawn: false, covered: coveredBy([limb]) }).raster;
  assert.deepEqual(rgbAt(locked, 100, 90), cream, 'the shade of the limb is gone from the body');
}

/** The bending end: its shape, its clips and its validation. */
function checkBend(load: (list: object[]) => unknown) {
  // A bar from x 20 to 180. Its left half bends.
  const size = 240;
  const bar = { width: size, height: size, data: Buffer.alloc(size * size * 4) } as Raster;
  for (let y = 110; y < 130; y += 1) for (let x = 20; x < 180; x += 1) bar.data.set([200, 100, 50, 255], (y * size + x) * 4);
  const line = { from: [100, 120] as [number, number], to: [20, 120] as [number, number] };
  const area = (r: Raster) => { let n = 0; for (let p = 3; p < r.data.length; p += 4) n += r.data[p]! / 255; return n; };
  assert.ok(Math.abs(area(bendRaster(bar, line, 0)) - area(bar)) < 1, 'no bend keeps the art');
  const up = bendRaster(bar, line, 90);
  const tip = bentSpine(line, () => 90).at(-1)!;
  assert.ok(tip.y < 80 && tip.x > 20, 'a clockwise turn moves a tail on the left up');
  assert.ok(alphaAt(up, tip.x, tip.y + 4) > 200, 'the art follows the spine');
  assert.equal(alphaAt(up, 30, 120), 0, 'and leaves its old place');
  assert.ok(alphaAt(up, 150, 120) > 250 && alphaAt(up, 99, 120) > 250, 'art before the bend stays');
  assert.ok(Math.abs(area(up) / area(bar) - 1) < 0.03, 'the bend opens no gap');

  for (const preset of MOTION_PRESETS) {
    const keys = presetClip(preset, ['head', 'near-paw'], 100, 'tail').keys.tail!;
    assert.ok(keys.some((key) => Math.abs(key.a ?? 0) > 10), `${preset} bends the tail`);
    assert.equal(presetClip(preset, ['near-paw'], 100).keys.tail, undefined, `${preset} adds no tail to a body without a bend`);
  }
  const flip = presetClip('flip', ['head'], 100, 'tail');
  assert.equal(flip.keys.body!.at(-1)!.a, -360, 'a flip is one whole turn');

  const puppet = manifest[1]!;
  const bend = { from: [0.5, 0.5], to: [0.1, 0.5] };
  load([manifest[0]!, { ...puppet, bend, animations: { flip: 'flip', own: { durationMs: 100, keys: { tail: [{ t: 0 }] } } } }]);
  assert.throws(() => load([manifest[0]!, { ...puppet, bend: { ...bend, id: 'arm' } }]), /the bend "arm" has the name of an output/);
  assert.throws(() => load([manifest[0]!, { ...puppet, bend: { ...bend, to: bend.from } }]), /must be apart/);
}

/** Where a point of the head is, from the body's joint, with the body and the head moved by the clip at `t`. */
function headAt(clip: Clip, view: TurnView, t: number, point: { x: number; y: number }): { x: number; y: number } {
  const pose = (id: string) => {
    const keys = clip.keys[id]!;
    const next = keys.findIndex((key) => key.t >= t);
    const [a, b] = [keys[Math.max(0, next - 1)]!, keys[next]!];
    const u = b.t === a.t ? 0 : (t - a.t) / (b.t - a.t);
    const mix = (c: 'a' | 'dx' | 'dy' | 'sx' | 'sy', rest: number) => (a[c] ?? rest) + ((b[c] ?? rest) - (a[c] ?? rest)) * u;
    return { a: (mix('a', 0) * Math.PI) / 180, dx: mix('dx', 0), dy: mix('dy', 0), sx: mix('sx', 1), sy: mix('sy', 1) };
  };
  const move = (p: ReturnType<typeof pose>, joint: { x: number; y: number }, at: { x: number; y: number }) => {
    const [x, y] = [(at.x - joint.x) * p.sx, (at.y - joint.y) * p.sy];
    return { x: joint.x + p.dx + x * Math.cos(p.a) - y * Math.sin(p.a), y: joint.y + p.dy + x * Math.sin(p.a) + y * Math.cos(p.a) };
  };
  return move(pose('body'), { x: 0, y: 0 }, move(pose('head'), view.joint, point));
}

/** The turn: no jump of the head when the views change, for a side view that faces either way. */
function checkTurn() {
  for (const facing of [1, -1]) {
    const side: TurnView = { limbs: ['head', 'paw'], bend: 'tail', face: 'blink', joint: { x: 106 * facing, y: 54 }, centre: { x: 270 * facing, y: -117 } };
    const front: TurnView = { limbs: ['head', 'left-paw'], bend: 'tail', face: 'blink', joint: { x: 0, y: -114 }, centre: { x: 0, y: -364 } };
    const turn = turnClips(side, front, 960);
    assert.deepEqual(turn.swap, [320, 640]);
    for (const t of turn.swap) {
      // The middle, and the points 100 px beside it.
      for (const along of [0, 100]) {
        const mirror = t === turn.swap[1] ? -1 : 1;
        const a = headAt(turn.clips.side, side, t, { x: side.centre.x + along * mirror, y: side.centre.y });
        const b = headAt(turn.clips.front, front, t, { x: front.centre.x + along, y: front.centre.y });
        assert.ok(Math.abs(a.x - b.x) < 4, `the head does not jump sideways at ${t} ms (${a.x.toFixed(1)}, ${b.x.toFixed(1)})`);
        assert.ok(Math.abs(a.y - b.y - turn.offset.y) < 12, `the head does not jump up or down at ${t} ms (${a.y.toFixed(1)}, ${(b.y + turn.offset.y).toFixed(1)})`);
      }
    }
    const body = turn.clips.side.keys.body!;
    assert.deepEqual([body[0]!.sx, body.at(-1)!.sx], [1, -1], 'the side view ends mirrored');
    for (const clip of Object.values(turn.clips)) {
      const shown = clip.faces!.head!;
      for (const t of turn.swap) assert.equal(shown.filter((key) => key.t <= t).at(-1)!.id, 'blink', 'the eyes are closed when the views change');
      assert.equal(shown.at(-1)!.id, null, 'the eyes open again');
      for (const keys of Object.values(clip.keys)) for (const key of keys) for (const v of Object.values(key)) assert.ok(Number.isFinite(v), 'every key is a number');
    }
  }
}

async function main() {
  checkFade();
  checkTurn();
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
  checkBend(load);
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
    assert.match(call.prompt, /Image 2 \(.*base-character\.png\) shows the finished character/);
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
  const gif = path.join(targetDir(config, 'hero-auto'), 'motion.gif');
  const played = Object.values(clips).reduce((sum, clip) => sum + (clip.loop ? clip.durationMs * (clip.durationMs < 1500 ? 2 : 1) : clip.durationMs + 300), 0);
  const gifMeta = await sharp(gif, { animated: true }).metadata();
  const shown = gifMeta.delay!.reduce((sum, ms) => sum + ms, 0);
  assert.ok(Math.abs(shown - played) <= 250, `the GIF plays every clip (${shown} ms of ${played})`);
  assert.ok(!fs.existsSync(path.join(targetDir(config, 'hero-auto'), 'preview.html')));
  const made = fs.statSync(gif).mtimeMs;
  await autoPipe.finalize(['hero-auto']);
  assert.equal(fs.statSync(gif).mtimeMs, made, 'final with the same art keeps the GIF');
  // A folder in the place of the file: the render fails, the finals stay.
  fs.rmSync(gif);
  fs.mkdirSync(path.join(gif, 'x'), { recursive: true });
  const metaFile = path.join(targetDir(config, 'hero-auto'), 'meta.json');
  fs.writeFileSync(metaFile, fs.readFileSync(metaFile, 'utf8').replace(/"motion": "\w+"/, '"motion": "old"'));
  events.length = 0;
  await autoPipe.finalize(['hero-auto']);
  assert.ok(of('warn').some((m) => m.startsWith('no motion preview')) && of('error').length === 0, 'a failed render is a warning');
  assert.ok(fs.existsSync(stagePath(config, 'hero-auto', 'final', 'right-arm')));
  fs.rmSync(gif, { recursive: true });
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

  const shipList = load([manifest[0]!, { ...manifest[1]!, target: 'hero-ship', pivot: [0.5, 0.5], bend: { from: [0.5, 0.6], to: [0.5, 0.95] }, limbs: ['left-hand', 'boot', 'right-arm'], animations: undefined }]);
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

  const bentPart = readMeta(config, shipList[1]!).assets.body!.part!;
  assert.equal(bentPart.bend!.id, 'tail', 'the bend is on the body, with its default name');
  assert.equal(Math.round(bentPart.bend!.from.x), Math.round(bentPart.joint.x), 'the bend and the pivot use the same fractions');
  assert.ok(bentPart.bend!.to.y > bentPart.bend!.from.y && bentPart.joint.y < bentPart.bend!.from.y);
  const parts = Object.entries(readMeta(config, shipList[1]!).assets).map(([id, a]) => ({ name: `hero-ship/${id}`, file: stagePath(config, 'hero-ship', 'final', id), width: a.width!, height: a.height!, anchor: { x: 0, y: 0 }, part: a.part! }));
  const plain2x = await resampleInputs(parts, 2 / 3, path.join(root, 'ship-a'));
  const shipped = plain2x.find((part) => part.name === 'hero-ship/body')!.part!;
  const onBase = (part: typeof bentPart) => [part.x + part.bend!.to.x, part.y + part.bend!.to.y];
  onBase(bentPart).forEach((v, i) => assert.ok(Math.abs(onBase(shipped)[i]! - (v * 2) / 3) < 1, 'the bend scales with the art'));
  const seamed = await resampleInputs(parts, 2 / 3, path.join(root, 'ship-b'), (frame) => stagePath(config, 'hero-ship', 'final', frame.split('/')[1]!));
  for (let i = 0; i < parts.length; i += 1) assert.ok(fs.readFileSync(plain2x[i]!.file).equals(fs.readFileSync(seamed[i]!.file)), `${parts[i]!.name} keeps its colours at the ship scale`);

  const sized = (atlas: object) => staleFrames({ ...config, atlas: { ...config.atlas, ...atlas } }, shipList).filter((r) => r.reason === 'size').length;
  assert.equal(sized({}), 0, 'the atlas matches its finals');
  assert.ok(sized({ shipScale: 2 }) > 0, 'a new ship scale makes the atlas stale');

  // ---- 12. a mirrored limb, a face and a turn
  const head = { id: 'head', label: 'the arm', z: 1, cut: boxOf(590, 430, 840, 610) };
  const others = [{ id: 'boot', label: 'the boot', cut: boxOf(340, 700, 520, 840) }, { id: 'hand', label: 'the hand', floating: true, cut: boxOf(130, 500, 250, 620) }];
  const blink = { id: 'blink', label: 'a dark spot' };
  const view = (name: string, extra: object) => ({ ...manifest[1]!, target: name, animations: undefined, limbs: [head, ...others], faces: [blink], ...extra });
  const turnList = load([manifest[0]!, view('hero-side', {}), view('hero-front', { turn: { side: 'hero-side', face: 'blink' } })]);
  calls.length = 0;
  events.length = 0;
  const turnPipe = createPipeline(config, turnList, (e) => events.push(e), provider);
  await turnPipe.gen(['hero-side', 'hero-front']);
  assert.equal(calls.length, 4, 'a body and a face for each view');
  assert.match(path.basename(calls[1]!.image!), /base-character/, 'a face is an edit of the approved character');
  await turnPipe.cut(['hero-side', 'hero-front']);
  await turnPipe.finalize(['hero-side', 'hero-front']);
  assert.deepEqual([...of('error'), ...of('warn')], [], 'faces: no errors or warnings');
  const frontMeta = readMeta(config, turnList[2]!).assets;
  assert.equal(frontMeta.blink!.part!.face, 'head');
  assert.deepEqual([frontMeta.blink!.width, frontMeta.blink!.height, frontMeta.blink!.part!.x, frontMeta.blink!.part!.y], [frontMeta.head!.width, frontMeta.head!.height, frontMeta.head!.part!.x, frontMeta.head!.part!.y], 'a face lies exactly on its limb');
  const plainHead = await readRaster(stagePath(config, 'hero-front', 'final', 'head'));
  const blinkHead = await readRaster(stagePath(config, 'hero-front', 'final', 'blink'));
  let faceChanged = 0;
  let dark = 0;
  let solidHead = 0;
  for (let p = 0; p < plainHead.width * plainHead.height; p += 1) {
    assert.equal(blinkHead.data[p * 4 + 3], plainHead.data[p * 4 + 3], 'a face keeps the outline of its limb');
    if (plainHead.data[p * 4 + 3]! < 200) continue;
    solidHead += 1;
    const px = [0, 1, 2].map((c) => blinkHead.data[p * 4 + c]!);
    if (!near(px, [0, 1, 2].map((c) => plainHead.data[p * 4 + c]!), 6)) faceChanged += 1;
    if (near(px, hex('#2A1A14'), 30)) dark += 1;
  }
  assert.ok(dark > 100, `the spot is on the face (${dark} px)`);
  assert.ok(faceChanged < solidHead * 0.3 && faceChanged < dark * 3, `the rest is the limb's own art (${faceChanged} of ${solidHead} px changed)`);
  const turn = frontMeta.body!.part!.turn!;
  assert.equal(turn.side, 'hero-side/body');
  const frontParts = Object.entries(frontMeta).map(([id, a]) => ({ name: `hero-front/${id}`, file: stagePath(config, 'hero-front', 'final', id), width: a.width!, height: a.height!, anchor: { x: 0, y: 0 }, part: a.part! }));
  const smallTurn = (await resampleInputs(frontParts, 2 / 3, path.join(root, 'ship-c'))).find((part) => part.name === 'hero-front/body')!.part!.turn!;
  const dx = (of: typeof turn) => of.clips.side.keys.head!.find((key) => key.t === 320)!.dx!;
  assert.ok(Math.abs(dx(turn)) > 1 && Math.abs(dx(smallTurn) - (dx(turn) * 2) / 3) < 0.6, 'the turn scales with the art');

  const mirrorList = load([manifest[0]!, { ...manifest[1]!, target: 'hero-mirror', animations: undefined, limbs: [{ id: 'left-arm', label: 'the other arm', mirror: 'arm', joint: [0.25, 0.5] }, { id: 'arm', label: 'the arm', z: 1, draw: true, joint: [0.75, 0.5] }] }]);
  calls.length = 0;
  events.length = 0;
  const mirrorPipe = createPipeline(config, mirrorList, (e) => events.push(e), provider);
  await mirrorPipe.gen(['hero-mirror']);
  await mirrorPipe.cut(['hero-mirror']);
  await mirrorPipe.finalize(['hero-mirror']);
  assert.equal(calls.length, 2, 'a mirrored limb uses no image');
  assert.deepEqual(of('error'), []);
  const own = await readRaster(stagePath(config, 'hero-mirror', 'final', 'arm'));
  const copy = await readRaster(stagePath(config, 'hero-mirror', 'final', 'left-arm'));
  assert.deepEqual([copy.width, copy.height], [own.width, own.height]);
  for (let y = 0; y < own.height; y += 7) for (let x = 0; x < own.width; x += 7) assert.equal(alphaAt(copy, own.width - 1 - x, y), alphaAt(own, x, y), 'the copy is the limb flipped left to right');

  // The rate limit stays in force for the provider, so this comes after every other gen.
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
  fails({ limbs: [{ id: 'a', mirror: 'b' }, { id: 'b' }], animations: undefined }, /not a limb with "draw"/);
  fails({ limbs: [{ id: 'a', mirror: 'b' }, { id: 'b', draw: true, parent: 'a' }], animations: undefined }, /form a loop/);
  fails({ faces: [{ id: 'blink', label: 'x' }] }, /which is not a limb/);
  fails({ faces: [{ id: 'hand', label: 'x', limb: 'arm' }] }, /named twice/);
  fails({ faces: [{ id: 'blink', label: 'x', limb: 'arm' }], animations: { w: { durationMs: 1, keys: {}, faces: { hand: [{ t: 0, id: 'blink' }] } } } }, /not a face of "hand"/);
  fails({ turn: { side: 'nobody' } }, /must name a puppet target/);
  assert.throws(() => load([manifest[0]!, { ...puppet, target: 'p' }, { ...puppet, turn: { side: 'p' } }]), /needs a limb with "head"/);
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
