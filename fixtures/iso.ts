/**
 * Checks of isometric art on a small project in a temp folder. No image API
 * is called: a fake provider draws the images. Run with `npm run check:iso`.
 *
 * 1. The guide box has the angle of the grid, and the pivot is on the centre of its footprint.
 * 2. Wall panels join each other and the floor tiles with no gap and no overlap.
 * 3. The view comes from the target, then the kind, then the project. Fields that do not fit it are refused.
 * 4. Prompts name the view, the footprint and the direction, and the guide is sent as a reference.
 * 5. `final` sets the size and the pivot from the footprint, and runs again when the footprint changes.
 * 6. A layer and a split have the pivot of their base.
 * 7. The atlas has the footprint, the direction and the cell width, also at the ship scale.
 * 8. `pack` refuses walls that were made from another panel, and finals that were made with other grid settings.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { loadConfig } from '../src/config.js';
import { viewWarnings } from '../src/doctor.js';
import { loadManifest } from '../src/manifest.js';
import { readMeta, stagePath } from '../src/meta.js';
import { composePrompt } from '../src/prompt/compose.js';
import { createPipeline, type PipelineEvent } from '../src/pipeline.js';
import type { ImageProvider } from '../src/providers/types.js';
import { reviewAssets } from '../src/review/apply.js';
import { makeProof } from '../src/review/proof.js';
import { staleFrames } from '../src/stale.js';
import { isometricStarterStyle, renderStyle, starterStyle } from '../src/style.js';
import { viewOf } from '../src/view.js';
import { alphaBounds } from '../src/ops/crop.js';
import { diamondSize, edgeAngles, EDGE_ANGLE, flipOf, fromWall, groundCentre, toScreen, toWall, wallPivot, wallSize, type Footprint } from '../src/ops/iso.js';
import { boxGuide, roomGuide } from '../src/ops/isoGuide.js';
import { readRaster, type Raster } from '../src/ops/raster.js';
import { isoRegions, REGION } from '../src/ops/tileset.js';

/** The guide with its background removed. */
async function boxArt(footprint: Footprint, rise: number): Promise<Raster> {
  const raster = await readRaster(await boxGuide(footprint, rise, '#00FF00'));
  for (let p = 0; p < raster.data.length; p += 4) if (raster.data[p]! < 60 && raster.data[p + 1]! > 200 && raster.data[p + 2]! < 60) raster.data.fill(0, p, p + 4);
  return raster;
}

async function checkGeometry() {
  for (const footprint of [[1, 1], [2, 1], [1, 3], [3, 2]] as const) {
    const art = await boxArt(footprint, 1);
    const box = alphaBounds(art)!;
    const label = footprint.join('x');
    const angles = edgeAngles(art, box);
    assert.ok(angles.left !== null && Math.abs(angles.left - EDGE_ANGLE) < 0.7, `${label}: left edge ${angles.left}`);
    assert.ok(angles.right !== null && Math.abs(angles.right - EDGE_ANGLE) < 0.7, `${label}: right edge ${angles.right}`);
    const [w, d] = footprint;
    const unit = diamondSize(footprint, 1);
    const tile = (1024 * 0.8) / Math.max(unit.width, unit.height + 1);
    const centre = groundCentre(art, box, footprint, tile);
    // The back corner of the floor, from how `boxGuide` places it.
    const origin = { x: 512 - ((w - d) * tile) / 4, y: (1024 - (unit.height + 1) * tile) / 2 + tile };
    const want = toScreen(w / 2, d / 2, tile);
    assert.ok(Math.abs(centre.x - origin.x - want.x) < 2 && Math.abs(centre.y - origin.y - want.y) < 3, `${label}: the pivot is the centre of the footprint`);
  }
  // A round shape has no straight edge to measure.
  const round: Raster = { width: 200, height: 200, data: Buffer.alloc(200 * 200 * 4), channels: 4 };
  for (let y = 0; y < 200; y += 1) for (let x = 0; x < 200; x += 1) if ((x - 100) ** 2 + (y - 100) ** 2 < 90 ** 2) round.data.fill(255, (y * 200 + x) * 4, (y * 200 + x) * 4 + 4);
  assert.deepEqual(edgeAngles(round, alphaBounds(round)!), { left: null, right: null }, 'a circle has no edge angle');

  assert.equal(flipOf('se', ['se', 'ne']), 'sw');
  assert.equal(flipOf('ne', ['se', 'ne']), 'nw');
  assert.equal(flipOf('se', ['se', 'sw']), undefined, 'a direction the target draws is not mirrored');

  // A box on the middle half of its cell: the pivot is its own centre.
  const small = await boxArt([1, 1], 1);
  const box = alphaBounds(small)!;
  const own = groundCentre(small, box, [1, 1], box.width);
  const half = groundCentre(small, box, [1, 1], box.width * 2);
  assert.ok(Math.abs(own.x - half.x) < 1 && Math.abs(own.y - half.y) < 3, 'a base smaller than the footprint has its own centre');
}

function checkWalls() {
  const tile = 32;
  const height = 40;
  const size = wallSize(2, height, tile);
  assert.deepEqual(size, { width: 32, height: 56 });
  const panel: Raster = { width: size.width, height, data: Buffer.alloc(size.width * height * 4, 255), channels: 4 };
  for (let p = 0; p < panel.data.length; p += 4) panel.data[p] = (p / 4) % 251;

  // Two panels on each side of the back corner, over a floor of 4 x 4 tiles.
  const W = 4 * tile;
  const H = height + 2 * tile;
  const hits = new Uint8Array(W * H);
  const corner = { x: W / 2, y: height };
  const add = (at: (x: number, y: number) => boolean, width: number, rows: number, left: number, top: number) => {
    for (let y = 0; y < rows; y += 1) for (let x = 0; x < width; x += 1) if (at(x, y)) hits[(top + y) * W + left + x]! += 1;
  };
  for (const side of ['left', 'right'] as const) {
    const wall = toWall(panel, side);
    assert.deepEqual(fromWall(wall, side).data, panel.data, `${side}: fromWall reverses toWall`);
    const pivot = wallPivot(side, wall.width, wall.height);
    for (const cell of [0, 2]) {
      const p = side === 'right' ? toScreen(cell, 0, tile) : toScreen(0, cell, tile);
      add((x, y) => wall.data[(y * wall.width + x) * 4 + 3]! > 0, wall.width, wall.height, corner.x + p.x - pivot.x * wall.width, corner.y + p.y - pivot.y * wall.height);
    }
  }
  const floor = isoRegions(tile, 0, false);
  for (let x = 0; x < 4; x += 1) for (let y = 0; y < 4; y += 1) {
    const p = toScreen(x, y, tile);
    add((px, py) => floor[py * tile + px] === REGION.top, tile, tile / 2, corner.x + p.x - tile / 2, corner.y + p.y);
  }
  assert.ok(hits.every((n) => n <= 1), 'walls and floor do not overlap');
  for (let x = 0; x < W; x += 1) {
    const rows = [];
    for (let y = 0; y < H; y += 1) if (hits[y * W + x]) rows.push(y);
    assert.equal(rows.at(-1)! - rows[0]! + 1, rows.length, `column ${x} has a gap`);
  }
  const dark = toWall(panel, 'right', 0.5);
  assert.equal(dark.data[1], 128, 'shade darkens the wall');
  assert.throws(() => wallSize(1, height, 34), /even number/);
}

// ---- a project ------------------------------------------------------------------------

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ukiyo-iso-check-'));
process.env.UKIYO_CACHE = path.join(root, '.cache');
const GREEN = '#00FF00';
let calls = 0;
let panel = '#B08050';
const sent: { prompt: string; refs: string[] }[] = [];

const provider: ImageProvider = {
  name: 'fake',
  async generate(prompt, options) {
    sent.push({ prompt, refs: options?.refs ?? [] });
    const file = path.join(root, `made-${(calls += 1)}.png`);
    if (prompt.includes('isometric game room')) fs.writeFileSync(file, await roomGuide(1024, 1024, [3, 3], 1.5, GREEN));
    else if (prompt.includes('backdrop band')) await sharp({ create: { width: 1024, height: 1024, channels: 4, background: panel } }).png().toFile(file);
    else if (prompt.includes('frame strip')) {
      const blob = (x: number, width: number) => `<ellipse cx="${x}" cy="500" rx="${width}" ry="200" fill="#C86432"/>`;
      await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024"><rect width="100%" height="100%" fill="${GREEN}"/>${blob(256, 150)}${blob(768, 90)}</svg>`)).png().toFile(file);
    } else fs.writeFileSync(file, await boxGuide(prompt.includes('a tea stall') ? [2, 1] : [1, 1], 1, GREEN));
    return { file };
  },
  async edit(_prompt, image) {
    const file = path.join(root, `edit-${(calls += 1)}.png`);
    const size = 120;
    const sign = await sharp({ create: { width: size, height: size, channels: 4, background: '#C02020' } }).png().toBuffer();
    await sharp(image).composite([{ input: sign, left: 452, top: 420 }]).png().toFile(file);
    return { file };
  },
  async check() {
    return { ok: true, details: [] };
  },
};

const CELL = 64;
const targets: Record<string, unknown>[] = [
  { target: 'stall', kind: 'prop', compose: 'single', group: 'yard', subject: 'a tea stall', footprint: [2, 1], facing: 'se' },
  { target: 'crate', kind: 'prop', compose: 'single', group: 'yard', subject: 'a crate', footprint: [1, 1] },
  { target: 'fox', kind: 'visitor', compose: 'strip', group: 'yard', subject: 'a fox', frames: ['idle-se', 'idle-ne'], facings: ['se', 'ne'] },
  { target: 'panel', kind: 'wall', compose: 'backdrop', group: 'yard', subject: 'a wall', aspect: '1:1', width: 2 },
  { target: 'wall', kind: 'wall', compose: 'iso-wall', group: 'yard', base: 'panel/panel', length: 2 },
  { target: 'room', kind: 'prop', compose: 'backdrop', group: 'yard', subject: 'a tea room', footprint: [3, 3] },
  { target: 'sign', kind: 'prop', compose: 'layer', group: 'yard', base: 'stall/stall', subject: 'a tea stall', layers: [{ id: 'red-sign', label: 'a red sign' }] },
  { target: 'parts', kind: 'prop', compose: 'split', group: 'yard', base: 'stall/stall', subject: 'a tea stall', plan: { source: 'hand' }, pieces: [{ id: 'top', box: [30, 0, 60, 30], joint: [45, 30], mode: 'detach' }] },
];
const configFile = path.join(root, 'ukiyo.json');
const manifestFile = path.join(root, 'art/manifest.json');
fs.mkdirSync(path.join(root, 'art'), { recursive: true });
fs.writeFileSync(path.join(root, 'art/style.md'), renderStyle(isometricStarterStyle));
const config = (extra: object = {}) => ({
  project: { name: 'Iso' }, view: 'isometric', provider: { gapMs: 0 }, cutout: { mode: 'chroma', chroma: GREEN }, atlas: { scale: 2, unit: 32 },
  kinds: { prop: { height: 1 }, visitor: { height: 1.5 }, wall: { height: 2, view: 'front' } }, ...extra,
});
let events: PipelineEvent[] = [];
const open = (list: object[] = targets, extra: object = {}) => {
  fs.writeFileSync(configFile, JSON.stringify(config(extra)));
  fs.writeFileSync(manifestFile, JSON.stringify(list));
  const loaded = loadConfig(configFile);
  const manifest = loadManifest(loaded.manifestPath);
  return { config: loaded, manifest, pipeline: createPipeline(loaded, manifest, (event) => events.push(event), provider) };
};
const errors = () => events.flatMap((e) => (e.type === 'error' && 'message' in e ? [e.message] : []));
const change = (name: string, fields: object) => targets.map((t) => (t.target === name ? { ...t, ...fields } : t));
const atlas = () => JSON.parse(fs.readFileSync(path.join(root, 'public/assets/atlas/yard.json'), 'utf8')) as { frames: Record<string, { frame: { x: number; y: number; w: number; h: number }; pivot: { x: number; y: number }; iso?: object; part?: { x: number; y: number } }>; meta: { iso?: { tile: number } } };

function checkRules() {
  const { config: c, manifest } = open(change('crate', { view: 'front', footprint: undefined }));
  const of = (name: string) => viewOf(c, manifest.find((t) => t.target === name)!);
  assert.deepEqual([of('stall'), of('panel'), of('crate')], ['isometric', 'front', 'front'], 'project, kind, target');
  const refuse = (name: string, fields: object, why: RegExp) => assert.throws(() => open(change(name, fields)), why);
  refuse('crate', { view: 'front' }, /"footprint" needs "view": "isometric"/);
  refuse('fox', { facing: 'se' }, /"facing" or "facings", not both/);
  refuse('fox', { facings: ['se'] }, /1 entries for 2 frames/);
  refuse('fox', { footprint: [1, 1] }, /strip does not take "footprint"/);
  refuse('room', { footprint: undefined }, /needs "footprint"/);
  refuse('panel', { view: 'isometric', footprint: [1, 1] }, /Set "view": "front" on "panel"/);
  refuse('wall', { base: 'none/none' }, /not in the manifest/);
  refuse('sign', { base: 'wall/left' }, /iso-wall output/);

  const text = (name: string) => composePrompt(c, manifest.find((t) => t.target === name)!);
  assert.match(text('stall'), /2:1 dimetric[\s\S]*left side of each asset is 2 cells long and its right side is 1 cell long/);
  assert.match(text('stall'), /facing the lower right/);
  assert.match(text('crate'), /Front-facing view\. No ground line/);
  assert.match(text('fox'), /idle-se: standing still in a relaxed rest pose, facing the lower right[^\n]*\n2\. idle-ne: [^\n]*its face does not show/);
  assert.match(text('room'), /floor with two back walls/);
  assert.doesNotMatch(text('stall') + text('fox') + text('room'), /[Ff]ront-facing/);
  assert.deepEqual(viewWarnings(c, manifest), []);
  fs.writeFileSync(path.join(root, 'art/style.md'), renderStyle(starterStyle));
  const front = open();
  assert.match(viewWarnings(front.config, front.manifest)[0]!, /says "front-facing"/);
  fs.writeFileSync(path.join(root, 'art/style.md'), renderStyle(isometricStarterStyle));

  // A project template from before the isometric view.
  fs.mkdirSync(path.join(root, 'prompts'));
  fs.writeFileSync(path.join(root, 'prompts/single.md'), 'One isolated sprite: {{subject}}. Front-facing view.');
  const own = open(targets, { prompts: { dir: 'prompts' } });
  assert.match(viewWarnings(own.config, own.manifest)[0]!, /single\.md in prompts has no isometric text/);
  fs.rmSync(path.join(root, 'prompts'), { recursive: true });
}

/** The px position of a frame's pivot. */
const pivotOf = (c: ReturnType<typeof loadConfig>, m: ReturnType<typeof loadManifest>, target: string, asset: string) => {
  const a = readMeta(c, m.find((t) => t.target === target)!).assets[asset]!;
  return { x: a.anchor!.x * a.width!, y: a.anchor!.y * a.height!, a };
};

async function checkPipeline() {
  let { config: c, manifest: m, pipeline } = open();
  const drawn = m.map((t) => t.target).filter((name) => name !== 'sign');
  await pipeline.gen(drawn);
  await pipeline.cut(drawn);
  // A layer is an edit of the cut of its base.
  await pipeline.gen(['sign']);
  await pipeline.cut(['sign']);
  await pipeline.finalize();
  assert.deepEqual(errors(), []);
  assert.ok(sent.find((s) => s.prompt.includes('tea stall'))!.refs.some((f) => f.endsWith('stall/guide.png')), 'the guide is sent');
  assert.match(sent.find((s) => s.prompt.includes('tea stall'))!.prompt, /is a guide for the view/);
  assert.ok(!sent.find((s) => s.prompt.includes('frame strip'))!.refs.some((f) => f.endsWith('guide.png')), 'a target with no footprint has no guide');
  assert.equal(readMeta(c, m[0]!).assets.stall!.references?.[0]?.role, 'guide');

  // The art is as wide as its footprint, and the pivot is above its lowest point by half the diamond.
  for (const [name, footprint] of [['stall', [2, 1]], ['crate', [1, 1]], ['room', [3, 3]]] as const) {
    const art = await readRaster(stagePath(c, name, 'final', name));
    const box = alphaBounds(art, 127)!;
    const full = diamondSize(footprint, CELL);
    const p = pivotOf(c, m, name, name);
    assert.ok(Math.abs(box.width - full.width) <= 2, `${name}: ${box.width} px wide, not ${full.width}`);
    assert.ok(Math.abs(box.y + box.height - p.y - full.height / 2) <= 1.5 && Math.abs(p.x - box.x - box.width / 2) <= 1.5, `${name}: the pivot is the centre of the footprint (${p.x - box.x}, ${box.y + box.height - p.y} up; want ${box.width / 2}, ${full.height / 2})`);
    assert.deepEqual(readMeta(c, m.find((t) => t.target === name)!).warnings, [], name);
  }
  assert.deepEqual(readMeta(c, m[0]!).assets.stall!.iso, { footprint: [2, 1], facing: 'se', flip: 'sw' });
  const fox = readMeta(c, m[2]!);
  assert.deepEqual([fox.assets['idle-se']!.iso, fox.assets['idle-ne']!.iso], [{ facing: 'se', flip: 'sw' }, { facing: 'ne', flip: 'nw' }]);
  assert.deepEqual(fox.assets['idle-se']!.anchor, { x: 0.5, y: 1 }, 'a character stands on its feet');

  // Drawn at the pivot of the base, a split gives the base again.
  const base = pivotOf(c, m, 'stall', 'stall');
  for (const name of ['plate', 'top']) {
    const p = pivotOf(c, m, 'parts', name);
    assert.ok(Math.abs(p.x + p.a.part!.x - base.x) < 0.01 && Math.abs(p.y + p.a.part!.y - base.y) < 0.01, `${name} has the pivot of its base`);
    assert.deepEqual(p.a.iso, base.a.iso);
  }
  // The sign was drawn 120 px wide at (452, 420) on the 1024 px image of the base.
  const stallCut = alphaBounds(await readRaster(stagePath(c, 'stall', 'cut', 'stall')))!;
  const input = await sharp(path.join(c.outDir, 'sign/base-stall-stall.png')).metadata();
  assert.equal(input.width, 1024);
  const sign = pivotOf(c, m, 'sign', 'red-sign');
  const shown = Math.min(Math.min(Math.round((stallCut.width / stallCut.height) * 594), 819) / stallCut.width, 594 / stallCut.height);
  const k = alphaBounds(await readRaster(stagePath(c, 'stall', 'final', 'stall')))!.width / (stallCut.width * shown);
  const bottom = Math.round(1024 * 0.84);
  const pivotInEdit = { x: 512, y: bottom - (diamondSize([2, 1], CELL).height / 2) / k };
  const want = { x: (pivotInEdit.x - 452) * k, y: (pivotInEdit.y - 420) * k };
  const signBox = alphaBounds(await readRaster(stagePath(c, 'sign', 'final', 'red-sign')), 127)!;
  assert.ok(Math.abs(sign.x - signBox.x - want.x) < 2 && Math.abs(sign.y - signBox.y - want.y) < 2, `the layer has the pivot of its base (${sign.x - signBox.x}, ${sign.y - signBox.y}; want ${want.x}, ${want.y})`);

  // Review and pack, at the master scale and at a lower ship scale.
  const approve = (names = m.map((t) => t.target)) => {
    for (const target of names) reviewAssets(c, m, { target, assets: [], status: 'approved' });
  };
  approve();
  const split = readMeta(c, m[7]!);
  split.plan = { status: 'approved' };
  // The pieces were written before the base had a final, so `final` cannot know that they fit it.
  delete split.stale;
  fs.writeFileSync(path.join(c.outDir, 'parts/meta.json'), JSON.stringify(split));
  await pipeline.pack();
  assert.deepEqual(errors(), []);
  const full = atlas();
  assert.equal(full.meta.iso?.tile, CELL);
  assert.deepEqual(full.frames.stall!.iso, { footprint: [2, 1], facing: 'se', flip: 'sw' });
  assert.deepEqual(full.frames['wall/left']!.iso, { wall: 'left', length: 2 });
  assert.deepEqual({ w: full.frames['wall/left']!.frame.w, h: full.frames['wall/left']!.frame.h }, { w: 64, h: 128 + 32 });

  ({ config: c, manifest: m, pipeline } = open(targets, { atlas: { scale: 2, shipScale: 1, unit: 32 } }));
  await pipeline.pack();
  assert.deepEqual(errors(), []);
  const small = atlas();
  assert.equal(small.meta.iso?.tile, CELL / 2);
  assert.deepEqual({ w: small.frames['wall/right']!.frame.w, h: small.frames['wall/right']!.frame.h }, { w: 32, h: 64 + 16 });
  assert.ok(Math.abs(small.frames.stall!.pivot.y - full.frames.stall!.pivot.y) < 1e-9);
  const at = small.frames['wall/right']!.frame;
  const shipped = await readRaster(await sharp(path.join(root, 'public/assets/atlas/yard.png')).extract({ left: at.x, top: at.y, width: 32, height: 80 }).png().toBuffer());
  for (let x = 0; x < 32; x += 1) {
    const column = Array.from({ length: 80 }, (_, y) => shipped.data[(y * 32 + x) * 4 + 3]!);
    assert.equal(column.indexOf(255), Math.floor((x + 1) / 2), 'the shipped wall has whole-px steps');
    assert.ok(column.every((a) => a === 0 || a === 255), 'the edges of the shipped wall are not soft');
  }
  assert.deepEqual(staleFrames(c, m).filter((f) => f.reason === 'size'), []);

  // Padding to an aspect moves the pivot with the art.
  ({ config: c, manifest: m, pipeline } = open(change('crate', { aspect: '1:2' })));
  await pipeline.finalize(['crate'], true);
  const padded = pivotOf(c, m, 'crate', 'crate');
  assert.ok(padded.a.height! > padded.a.width! * 1.9, 'the art is padded');
  const crate = alphaBounds(await readRaster(stagePath(c, 'crate', 'final', 'crate')), 127)!;
  assert.ok(Math.abs(crate.y + crate.height - padded.y - CELL / 4) <= 1.5, 'the pivot moves with the padding');

  // A new origin runs `final` again, and the approved art stays approved.
  const before = readMeta(c, m[0]!).assets.stall!;
  ({ config: c, manifest: m, pipeline } = open(change('stall', { origin: [0.25, 0.75] })));
  await pipeline.pack();
  assert.match(errors().join('\n'), /isometric settings of this art changed after its finals were made: stall, sign\/red-sign, parts\/plate, parts\/top/);
  events = [];
  // The layer first: its base still has the old pivot, so the layer runs again later.
  for (const name of ['sign', 'stall', 'sign', 'parts']) await pipeline.finalize([name]);
  const moved = pivotOf(c, m, 'stall', 'stall');
  assert.notDeepEqual(moved.a.anchor, before.anchor, '`final` runs again for a new origin');
  assert.equal(moved.a.status, 'approved');
  assert.ok(Math.abs(pivotOf(c, m, 'parts', 'top').x + readMeta(c, m[7]!).assets.top!.part!.x - moved.x) < 0.01, 'the split follows its base');
  assert.ok(Math.abs(pivotOf(c, m, 'sign', 'red-sign').x - sign.x - (moved.x - base.x)) < 1, 'the layer follows its base');
  ({ config: c, manifest: m, pipeline } = open(change('stall', { footprint: [4, 2] })));
  await pipeline.finalize(['stall']);
  assert.ok(Math.abs(pivotOf(c, m, 'stall', 'stall').a.width! - 3 * CELL) <= 3, '`final` runs again for a new footprint');
  assert.equal(readMeta(c, m[0]!).assets.stall!.status, 'pending');

  // Restored art has the settings it was made with, so `final` runs again.
  ({ config: c, manifest: m, pipeline } = open());
  await pipeline.finalize(['crate']);
  approve(['crate']);
  ({ config: c, manifest: m, pipeline } = open(change('crate', { footprint: [2, 2] })));
  await pipeline.finalize(['crate']);
  reviewAssets(c, m, { target: 'crate', assets: [], status: 'rejected' });
  assert.ok(Math.abs(pivotOf(c, m, 'crate', 'crate').a.width! - CELL) <= 3, 'the approved art is back');
  await pipeline.finalize(['crate']);
  assert.ok(Math.abs(pivotOf(c, m, 'crate', 'crate').a.width! - 2 * CELL) <= 3, '`final` runs again for restored art');

  // The frames of a strip have different widths and one pivot.
  ({ config: c, manifest: m, pipeline } = open(change('fox', { origin: [0.25, 0.9] })));
  await pipeline.finalize(['fox']);
  const [front, back] = ['idle-se', 'idle-ne'].map((name) => pivotOf(c, m, 'fox', name));
  assert.ok(front!.x === back!.x && front!.y === back!.y, 'the frames of a strip have one pivot');

  // A new panel: the walls do not ship until they are made from it and reviewed.
  ({ config: c, manifest: m, pipeline } = open());
  await pipeline.finalize(['stall', 'sign', 'parts', 'crate', 'fox']);
  panel = '#305080';
  await pipeline.gen(['panel'], true);
  await pipeline.cut(['panel']);
  await pipeline.finalize(['panel']);
  approve(['panel']);
  await pipeline.pack(undefined, true);
  assert.match(errors().join('\n'), /2 wall frames do not match the panel that ships/);
  events = [];
  await pipeline.finalize(['wall']);
  assert.equal(readMeta(c, m[4]!).assets.left!.status, 'pending', 'new walls go back to review');

  // Walls of a tinted panel are tinted, and a front-facing target does not copy the camera of an isometric reference.
  ({ config: c, manifest: m, pipeline } = open(change('panel', { tint: 'fabric', references: ['stall/stall'] })));
  await pipeline.finalize(['panel', 'wall'], true);
  assert.equal(readMeta(c, m[4]!).assets.left!.tint, 'fabric');
  const wallPanel = m.find((t) => t.target === 'panel')!;
  assert.match(pipeline.references.promptBlock(wallPanel, pipeline.references.resolve(wallPanel)), /do not copy its camera angle/);

  const proof = await makeProof([{ config: c, manifest: m }], { targets: ['stall', 'fox', 'wall'] });
  assert.equal(proof.proof?.items.length, 5, 'one number for each asset');
  assert.deepEqual(errors(), []);
}

try {
  await checkGeometry();
  checkWalls();
  checkRules();
  await checkPipeline();
  console.log('iso: ok');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
