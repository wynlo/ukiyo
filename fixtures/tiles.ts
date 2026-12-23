/**
 * Checks of `texture` and `tileset` targets on a small project in a temp
 * folder. No image API is called: a fake provider draws the images. Run with
 * `npm run check:tiles`.
 *
 * 1. `final` makes an uneven image repeat, and `repair` keeps it repeating.
 * 2. The map holds each of the 16 tiles once, and its borders cross each tile
 *    edge at the midpoint.
 * 3. The edges of the tiles match pixel by pixel after an edit that draws
 *    every border differently.
 * 4. A side view has transparent air, and its edges match too.
 * 5. Isometric tiles cover a map with no gap and no overlap, also at the ship scale.
 * 6. The packed image, JSON and Tiled file agree.
 * 7. `pack` refuses a tileset that is pending, or made from other textures.
 * 8. A tileset is reviewed as a whole, and a proof gives it one number.
 * 9. Manifest errors.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { loadConfig } from '../src/config.js';
import { assetNames, loadManifest } from '../src/manifest.js';
import { readMeta, stagePath } from '../src/meta.js';
import { parseHex, readRaster, type Raster } from '../src/ops/raster.js';
import { edgeStep, emptyRaster, makeSeamless, SEAM_LIMIT } from '../src/ops/texture.js';
import { faceNames, faceRows, FRONT, frontRegions } from '../src/ops/front.js';
import { alignEdges, bleedIso, crop, cutTiles, drawMap, edgeShifts, inside, isoRegions, lockEdges, maskAt, padMap, TILE_NAMES } from '../src/ops/tileset.js';
import { EXTRUDE } from '../src/ops/tilesheet.js';
import { createPipeline, type PipelineEvent } from '../src/pipeline.js';
import type { ImageProvider } from '../src/providers/types.js';
import { makeProof } from '../src/review/proof.js';
import { reviewAssets } from '../src/review/apply.js';
import { renderStyle, starterStyle } from '../src/style.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ukiyo-tiles-check-'));
process.env.UKIYO_CACHE = path.join(root, '.cache');

/** The same numbers in every run. */
let seed = 7;
const random = (): number => {
  // mulberry32. A simpler generator repeats itself a little from row to row, which counts as a pattern.
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

/** Smooth blobs of one colour, lighter towards one corner: opposite edges do not match. */
async function material(hex: string, size = 640): Promise<Buffer> {
  const cells = 40;
  const noise = Buffer.from(Array.from({ length: cells * cells }, () => Math.floor(random() * 256)));
  const blobs = await sharp(noise, { raw: { width: cells, height: cells, channels: 1 } }).resize(size, size, { kernel: 'cubic' }).toColourspace('b-w').raw().toBuffer();
  const { r, g, b } = parseHex(hex);
  const out = emptyRaster(size, size);
  for (let p = 0; p < size * size; p += 1) {
    const light = (blobs[p]! - 128) * 0.25 + ((p % size) / size + Math.floor(p / size) / size - 1) * 45;
    for (const [c, v] of [r, g, b].entries()) out.data[p * 4 + c] = Math.min(255, Math.max(0, Math.round(v + light)));
    out.data[p * 4 + 3] = 255;
  }
  return sharp(out.data, { raw: { width: size, height: size, channels: 4 } }).png().toBuffer();
}

const COLORS: Record<string, string> = { grass: '#5F9E4A', path: '#D2B48C', soil: '#7A5230' };
let edits = 0;
/** Runs once, in the middle of the next edit. */
let during: (() => void) | undefined;
/** Draws a material by the name in the prompt. An edit gets noise on every pixel, so nothing in it matches by chance. */
const provider: ImageProvider = {
  name: 'fake',
  async generate(prompt) {
    const name = Object.keys(COLORS).find((key) => prompt.includes(`game texture: ${key}`))!;
    const file = path.join(root, `${name}-${Math.floor(random() * 1e9)}.png`);
    fs.writeFileSync(file, await material(COLORS[name]!));
    return { file };
  },
  async edit(_prompt, image) {
    edits += 1;
    during?.();
    during = undefined;
    const raster = await readRaster(image);
    for (let i = 0; i < raster.data.length; i += 4) {
      // The background of the side view stays, as the prompt asks.
      if (raster.data[i] === 0 && raster.data[i + 1] === 255) continue;
      for (let c = 0; c < 3; c += 1) raster.data[i + c] = Math.min(255, Math.max(0, raster.data[i + c]! + Math.round((random() - 0.5) * 50)));
    }
    const file = path.join(root, `edit-${edits}.png`);
    await sharp(raster.data, { raw: { width: raster.width, height: raster.height, channels: 4 } }).png().toFile(file);
    return { file };
  },
  async check() {
    return { ok: true, details: [] };
  },
};

const tile = { kind: 'tile', group: 'land' };
const manifest: object[] = [
  { ...tile, target: 'grass', compose: 'texture', subject: 'grass' },
  { ...tile, target: 'path', compose: 'texture', subject: 'path', repair: true },
  { ...tile, target: 'soil', compose: 'texture', subject: 'soil', surface: 'wall' },
  { ...tile, target: 'grass-path', compose: 'tileset', upper: 'grass/grass', lower: 'path/path', edge: 'tufts' },
  { ...tile, target: 'plain', compose: 'tileset', upper: 'grass/grass', lower: 'path/path', shape: 'square' },
  { ...tile, target: 'cliff', compose: 'tileset', view: 'side', upper: 'soil/soil', edge: 'grass on the top' },
  { ...tile, target: 'grass-path-iso', compose: 'tileset', view: 'isometric', source: 'grass-path', side: 'soil/soil', depth: 0.5, width: 2 },
  { ...tile, target: 'terrace', compose: 'tileset', view: 'front', upper: 'grass/grass', lower: 'path/path', face: 'soil/soil', edge: 'tufts' },
  { ...tile, target: 'house', compose: 'tileset', view: 'front', upper: 'grass/grass', lower: 'path/path', face: 'soil/soil', height: 1.75, shape: 'square', edge: 'a ridge' },
];
const configFile = path.join(root, 'ukiyo.json');
const manifestFile = path.join(root, 'art/manifest.json');
fs.mkdirSync(path.join(root, 'art'), { recursive: true });
fs.writeFileSync(path.join(root, 'art/style.md'), renderStyle(starterStyle));
const writeConfig = (atlas: object) => fs.writeFileSync(configFile, JSON.stringify({ project: { name: 'Tiles' }, provider: { gapMs: 0 }, cutout: { mode: 'chroma', chroma: '#00FF00' }, atlas: { scale: 2, unit: 64, ...atlas } }));
writeConfig({});
fs.writeFileSync(manifestFile, JSON.stringify(manifest));

let events: PipelineEvent[] = [];
const open = () => {
  const config = loadConfig(configFile);
  const targets = loadManifest(config.manifestPath);
  return { config, targets, pipeline: createPipeline(config, targets, (event) => events.push(event), provider) };
};
const messages = (type: PipelineEvent['type'], target?: string) => events.flatMap((e) => (e.type === type && 'message' in e && e.message && (!target || ('target' in e && e.target === target)) ? [e.message] : []));
const noErrors = (what: string) => assert.deepEqual(messages('error'), [], what);

// 1. A texture repeats.
const uneven = await readRaster(await material('#5F9E4A'));
const before = edgeStep(uneven);
const { raster: even, seam } = await makeSeamless(uneven, 0.7);
assert.ok(before > 3, `the drawn image has a visible edge (${before})`);
assert.ok(edgeStep(even) < 1.5, `the texture repeats (${edgeStep(even)})`);
assert.ok(seam < SEAM_LIMIT, `the join is under the limit (${seam})`);

// A regular pattern keeps whole rows. Here 1/8 of the image is not a whole number of rows.
const boards = emptyRaster(512, 512);
for (let y = 0; y < 512; y += 1) for (let x = 0; x < 512; x += 1) boards.data.set(y % 47 < 6 ? [90, 60, 30, 255] : [220, 170, 100, 255], (y * 512 + x) * 4);
const floor = (await makeSeamless(boards, 0)).raster;
const joints = Array.from({ length: floor.height }, (_, y) => y).filter((y) => floor.data[y * floor.width * 4]! < 155 && floor.data[((y + floor.height - 1) % floor.height) * floor.width * 4]! >= 155);
const gaps = joints.map((y, i) => (joints[(i + 1) % joints.length]! - y + floor.height) % floor.height);
assert.ok(Math.max(...gaps) - Math.min(...gaps) <= 4, `the boards have one height across the join (${gaps.join(', ')})`);

let { config, targets, pipeline } = open();
const textures = ['grass', 'path', 'soil'];
await pipeline.gen(textures);
await pipeline.cut(textures);
await pipeline.finalize(textures);
noErrors('textures');
assert.equal(edits, 1, 'only the texture with "repair" takes an edit');
const final = (target: string, asset = target) => readRaster(stagePath(config, target, 'final', asset));
for (const name of textures) {
  const image = await final(name);
  assert.deepEqual([image.width, image.height], [128, 128], `${name}: 1 unit x 64 x 2`);
  assert.ok(edgeStep(image) < 1.6, `${name} repeats after final (${edgeStep(image)})`);
}
assert.deepEqual(messages('warn'), [], 'no warning on a good texture');
events = [];
await pipeline.gen(textures);
assert.equal(edits, 1, 'a second gen draws nothing again');

// 2. The map.
const masks = Array.from({ length: 16 }, (_, i) => maskAt(i % 4, Math.floor(i / 4)));
assert.deepEqual([...masks].sort((a, b) => a - b), Array.from({ length: 16 }, (_, i) => i), 'each tile is on the map once');
for (const shape of ['round', 'square'] as const) {
  for (let mask = 0; mask < 16; mask += 1) {
    const bit = (b: number) => (mask & b ? 1 : 0);
    // The four edges, as the bits of their ends and a point on them.
    const edges = [[1, 2, (t: number) => [t, 0]], [4, 8, (t: number) => [t, 1]], [1, 4, (t: number) => [0, t]], [2, 8, (t: number) => [1, t]]] as const;
    for (const [a, b, at] of edges) {
      for (const t of [0.1, 0.3, 0.45, 0.55, 0.7, 0.9]) {
        const [u, v] = at(t) as [number, number];
        assert.equal(inside(mask, u, v, shape) > 0, bit(t < 0.5 ? a : b) === 1, `${shape} mask ${mask}: the border crosses the edge at its midpoint`);
      }
    }
  }
}

// 3. The edges of the tiles.
/** The outer line of px of a tile, on one side. */
const line = (image: Raster, side: 'left' | 'right' | 'top' | 'bottom'): string => {
  const px: number[] = [];
  for (let i = 0; i < image.width; i += 1) {
    const [x, y] = side === 'left' ? [0, i] : side === 'right' ? [image.width - 1, i] : side === 'top' ? [i, 0] : [i, image.height - 1];
    const o = (y * image.width + x) * 4;
    px.push(...(image.data[o + 3] === 0 ? [0, 0, 0, 0] : image.data.subarray(o, o + 4)));
  }
  return px.join();
};
const ENDS = { left: [1, 4], right: [2, 8], top: [1, 2], bottom: [4, 8] } as const;
/** How many sides have more than one version of an edge with the same corners. */
const mismatches = (tiles: Raster[]): number => {
  let count = 0;
  for (const side of ['left', 'right', 'top', 'bottom'] as const) {
    for (const [a, b] of [[0, 0], [0, 1], [1, 0], [1, 1]]) {
      const [p, q] = ENDS[side];
      const lines = new Set(tiles.flatMap((image, mask) => (Boolean(mask & p) === Boolean(a) && Boolean(mask & q) === Boolean(b) ? [line(image, side)] : [])));
      if (lines.size !== 1) count += 1;
    }
  }
  return count;
};
await pipeline.gen(['grass-path', 'cliff', 'terrace', 'house']);
await pipeline.finalize();
noErrors('tilesets');
const tilesOf = async (target: string) => Promise.all(TILE_NAMES.map((name) => final(target, name)));
const drawn = await tilesOf('grass-path');
assert.equal(mismatches(drawn), 0, 'top-down: every edge has one version');
assert.equal(mismatches(await tilesOf('plain')), 0, 'without an edit: every edge has one version');
assert.deepEqual(drawn[15]!.data, (await final('grass')).data, 'the full tile is the texture');
assert.deepEqual(drawn[0]!.data, (await final('path')).data, 'the empty tile is the other texture');
// The check itself: without the lock, an edit with noise does not match.
const noisy = drawMap(await final('grass'), await final('path'), 'round');
for (let i = 0; i < noisy.data.length; i += 1) if (i % 4 !== 3) noisy.data[i] = Math.min(255, noisy.data[i]! + Math.floor(random() * 30));
assert.ok(mismatches(cutTiles(noisy)) > 0, 'unlocked edges differ');
// The two px beside an edge come from one place of the picture, so the step across it is no larger than inside.
const locked = cutTiles(lockEdges(drawMap(await final('grass'), await final('path'), 'round')));
assert.equal(mismatches(locked), 0);
// A border that the model drew beside its place, by another distance in each row, crosses all edges of one kind at one point.
const flat = (r: number, g: number, b: number): Raster => ({ width: 128, height: 128, data: Buffer.from(Array.from({ length: 128 * 128 }, () => [r, g, b, 255]).flat()) });
const moved = drawMap(flat(95, 158, 74), flat(214, 178, 120), 'round');
const straight = Buffer.from(moved.data);
for (let y = 0; y < moved.height; y += 1) {
  const by = [0, 9, -6, 4][Math.floor(y / 128)]!;
  for (let x = 0; x < moved.width; x += 1) straight.copy(moved.data, (y * moved.width + x) * 4, (y * moved.width + ((x + by + moved.width) % moved.width)) * 4, (y * moved.width + ((x + by + moved.width) % moved.width)) * 4 + 4);
}
/** The largest difference between two crossings of one kind, in px. Lines 1 to 3: both sides of them are inside the picture. */
const spread = (image: Raster): number =>
  Math.max(...[0, 1].map((first) => {
    const at = edgeShifts(image)[1]!.flatMap((lanes, y) => lanes.flatMap((sides, x) => (y > 0 && sides && Boolean(maskAt(x, y) & 1) === Boolean(first) ? sides : [])));
    return Math.max(...at) - Math.min(...at);
  }));
assert.ok(spread(moved) > 8, `the moved borders do not meet (${spread(moved)})`);
assert.ok(spread(alignEdges(moved)) < 2, `the borders meet after the alignment (${spread(alignEdges(moved))})`);
// A straight border that is drawn beside its place moves as a whole: it does not bend inside a tile.
const beside = drawMap(flat(95, 158, 74), flat(214, 178, 120), 'square');
const place = [0, 1, 2, 3].flatMap((row) => [0, 1, 2, 3].map((column) => [column, row] as const)).find(([column, row]) => maskAt(column, row) === 5)!;
const borderAt = (image: Raster, y: number): number => {
  const row = place[1] * 128 + y;
  return Array.from({ length: 128 }, (_, x) => x).find((x) => image.data[(row * 512 + place[0] * 128 + x) * 4]! > 150)!;
};
for (let y = 0; y < 128; y += 1) for (let x = 64; x < 72; x += 1) beside.data.set([95, 158, 74], ((place[1] * 128 + y) * 512 + place[0] * 128 + x) * 4);
const aligned = alignEdges(beside);
const lined = Array.from({ length: 128 }, (_, y) => borderAt(aligned, y));
assert.ok(borderAt(beside, 64) === 72 && Math.max(...lined) - Math.min(...lined) <= 1 && Math.abs(lined[64]! - 64) <= 1, `a straight border stays straight after the alignment (${Math.min(...lined)} to ${Math.max(...lined)})`);

// The map the model edits has a margin of its own repeat, and `gen` crops it from the edit.
const plainMap = drawMap(flat(95, 158, 74), flat(214, 178, 120), 'square');
const padded = padMap(plainMap, 64);
assert.deepEqual(crop(padded, 64, 64, 512, 512).data, plainMap.data, 'the margin is outside the map');
assert.deepEqual(crop(padded, 0, 64, 64, 512).data, crop(padded, 512, 64, 64, 512).data, 'the left margin repeats the right side');
for (const stage of ['raw.png', 'frames/edge.png']) {
  const { width } = await sharp(path.join(config.outDir, 'grass-path', stage)).metadata();
  assert.equal(width, stage === 'raw.png' ? 1280 : 1024, `${stage}: the margin is in the input only`);
}

// A line in a third colour on a straight border does not count as a move.
const kerb = drawMap(flat(95, 158, 74), flat(214, 178, 120), 'square');
for (let p = 0; p < 512 * 512; p += 1) {
  const [x, y] = [p % 512, Math.floor(p / 512)];
  if (Math.abs(inside(maskAt(Math.floor(x / 128), Math.floor(y / 128)), ((x % 128) + 0.5) / 128, ((y % 128) + 0.5) / 128, 'square')) < 0.04) kerb.data.set(x % 40 < 20 ? [230, 60, 40] : [250, 250, 250], p * 4);
}
assert.ok(spread(kerb) === 0, `a straight kerb stays straight (${spread(kerb)})`);

// Between two materials of nearly one colour, noise does not move the border.
const close = drawMap(flat(95, 158, 74), flat(98, 160, 78), 'round');
for (let i = 0; i < close.data.length; i += 1) if (i % 4 !== 3) close.data[i] = close.data[i]! + Math.floor(random() * 30);
assert.ok(alignEdges(close) === close, 'materials with little contrast keep their borders');

// 4. The side view.
const cliff = await tilesOf('cliff');
assert.equal(mismatches(cliff), 0, 'side: every edge has one version');
assert.ok(cliff[0]!.data.every((v, i) => i % 4 !== 3 || v === 0), 'the empty tile is transparent');
assert.equal(cliff[12]!.data[3], 0, 'air above the ground');
assert.equal(cliff[12]!.data.at(-1), 255, 'ground below');

// The front view.
const terrace = await tilesOf('terrace');
assert.equal(mismatches(terrace), 0, 'front: every edge has one version');
assert.deepEqual(terrace[15]!.data, (await final('grass')).data, 'front: the full tile is the texture');
assert.deepEqual(terrace[0]!.data, (await final('path')).data, 'front: the empty tile is the ground');
assert.deepEqual(faceNames(0.4), [], 'a low face is in the corner tiles');
assert.deepEqual([faceRows(0.5), faceRows(1.5), faceRows(1.75)], [0, 1, 2]);
const count = (mask: number, region: number, height: number) => frontRegions(mask, 128, height, 'square').filter((r) => r === region).length;
assert.equal(count(3, FRONT.face, 0.25), 128 * 32, 'the face is below the raised area');
assert.equal(count(12, FRONT.face, 0.25), 0, 'no face at the back');
assert.equal(count(5, FRONT.face, 0.25), 0, 'no face at the sides');
const house = await tilesOf('house');
for (const side of ['left', 'right'] as const) {
  for (const [a, b] of [[0, 1], [1, 0]] as const) {
    const [p, q] = ENDS[side];
    assert.equal(new Set(house.flatMap((image, mask) => (Boolean(mask & p) === Boolean(a) && Boolean(mask & q) === Boolean(b) ? [line(image, side)] : []))).size, 1, 'a tall face: the upright edges have one version');
  }
}
const front = await final('soil');
assert.ok(line(house[3]!, 'bottom') === line(front, 'bottom'), 'the corner tile ends on the last row of the face texture');
const pieces = Object.fromEntries(await Promise.all(faceNames(1.75).map(async (name) => [name, await final('house', name)] as const)));
assert.ok(line(pieces['face-1-middle']!, 'top') === line(front, 'top'), 'the face tile starts on the first row of it');
assert.ok(line(pieces['face-1-middle']!, 'left') === line(pieces['face-1-right']!, 'left'), 'the right end continues the middle');
assert.ok(line(pieces['face-1-middle']!, 'right') === line(pieces['face-1-left']!, 'right'), 'the left end continues the middle');
const alphaAt = (image: Raster, x: number, y: number) => image.data[(y * image.width + x) * 4 + 3];
assert.deepEqual([alphaAt(pieces['face-1-left']!, 20, 64), alphaAt(pieces['face-1-left']!, 100, 64)], [0, 255]);
assert.deepEqual([alphaAt(pieces['face-2-middle']!, 64, 20), alphaAt(pieces['face-2-middle']!, 64, 40)], [255, 0], 'the last row ends at the height');

// 5. The isometric view.
for (const [width, depth] of [[128, 0], [64, 32], [20, 6]] as const) {
  const regions = isoRegions(width, depth, false);
  const size = width * 4;
  const hits = new Uint8Array(size * size);
  for (let y = -2; y < 8; y += 1)
    for (let x = -2; x < 8; x += 1)
      for (let p = 0; p < regions.length; p += 1) {
        if (!regions[p]) continue;
        const px = ((x - y) * width) / 2 + size / 2 + (p % width);
        const py = ((x + y) * width) / 4 + Math.floor(p / width) - depth;
        if (px >= 0 && py >= 0 && px < size && py < size) hits[py * size + px]! += 1;
      }
  // The middle of the area is covered by the map on every side.
  for (let y = width; y < width * 1.5; y += 1) for (let x = size / 2 - width; x < size / 2 + width; x += 1) assert.equal(hits[y * size + x], 1, `a ${width} px diamond map covers ${x},${y} once`);
}
const iso = await final('grass-path-iso', '15');
assert.deepEqual([iso.width, iso.height], [256, 128 + 64], '2 units wide, with room for the block');
const block = await final('grass-path-iso', 'block');
assert.equal(block.data[(64 * 256 + 128) * 4 + 3], 255);
assert.equal(iso.data[(10 * 256 + 128) * 4 + 3], 0, 'a flat tile is empty above its diamond');

// 7. Pending art does not ship.
events = [];
await pipeline.pack();
assert.ok(!fs.existsSync(path.join(config.atlasDir, 'grass-path.png')), 'a pending tileset is not packed');
const approve = (name: string) => reviewAssets(config, targets, { target: name, assets: [], status: 'approved' });
approve('grass-path');
events = [];
await pipeline.pack();
assert.match(messages('error', 'grass-path')[0] ?? '', /grass cannot ship/, 'a tileset needs approved textures');

// 8. Reviews.
assert.throws(() => reviewAssets(config, targets, { target: 'grass-path', assets: ['03'], status: 'rejected' }), /review all of its tiles together/);
const proof = await makeProof([{ config, manifest: targets }], {});
assert.deepEqual(proof.proof!.items.map((item) => [item.kind, item.target]).sort(), [['tiles', 'cliff'], ['tiles', 'grass'], ['tiles', 'grass-path-iso'], ['tiles', 'house'], ['tiles', 'path'], ['tiles', 'plain'], ['tiles', 'soil'], ['tiles', 'terrace']], 'one number for each');
assert.ok(proof.proof!.files.includes('tiles-1.png'));

// 6. The packed files.
for (const target of targets) approve(target.target);
events = [];
await pipeline.pack();
noErrors('pack');
const readJson = (file: string) => JSON.parse(fs.readFileSync(path.join(config.atlasDir, file), 'utf8'));
for (const name of ['grass-path', 'cliff', 'grass-path-iso', 'plain', 'terrace', 'house']) {
  const sheet = await readRaster(path.join(config.atlasDir, `${name}.png`));
  const json = readJson(`${name}.json`);
  const tsj = readJson(`${name}.tsj`);
  const { tileset } = json.meta;
  assert.equal(tileset.frames.length, 16);
  assert.deepEqual([tsj.imagewidth, tsj.imageheight, tsj.tilewidth, tsj.tileheight, tsj.margin, tsj.spacing], [sheet.width, sheet.height, tileset.tileWidth, tileset.tileHeight, EXTRUDE, EXTRUDE * 2]);
  // Tiled computes the column count and the place of a tile from these numbers.
  assert.equal(Math.floor((sheet.width - tsj.margin + tsj.spacing) / (tsj.tilewidth + tsj.spacing)), tsj.columns);
  for (const [mask, frame] of (tileset.frames as string[]).entries()) {
    const rect = json.frames[frame].frame;
    assert.deepEqual([rect.x, rect.y], [tsj.margin + (mask % 4) * (tsj.tilewidth + tsj.spacing), tsj.margin + Math.floor(mask / 4) * (tsj.tileheight + tsj.spacing)], 'the tile index is the mask');
    const plainTile = await final(name, TILE_NAMES[mask]!);
    const source = name === 'grass-path-iso' ? bleedIso(plainTile) : plainTile;
    for (let y = -EXTRUDE; y < rect.h + EXTRUDE; y += 1) {
      const sy = Math.min(rect.h - 1, Math.max(0, y));
      for (const x of [-EXTRUDE, -1, 0, Math.floor(rect.w / 2), rect.w - 1, rect.w, rect.w + EXTRUDE - 1]) {
        const s = (sy * rect.w + Math.min(rect.w - 1, Math.max(0, x))) * 4;
        const o = ((rect.y + y) * sheet.width + rect.x + x) * 4;
        if (source.data[s + 3] === 0) assert.equal(sheet.data[o + 3], 0);
        else assert.deepEqual([...sheet.data.subarray(o, o + 4)], [...source.data.subarray(s, s + 4)], `${frame}: px ${x},${y} is the tile or its edge`);
      }
    }
    const wang = tsj.wangsets[0].wangtiles.find((t: { tileid: number }) => t.tileid === mask);
    // Tiled: top, top right, right, bottom right, bottom, bottom left, left, top left.
    if (name === 'cliff' && mask === 0) assert.equal(wang, undefined);
    else assert.deepEqual([7, 1, 5, 3].map((i, bit) => (wang.wangid[i] === 1) === Boolean(mask & (1 << bit))), [true, true, true, true], `${name}: Wang corners of ${mask}`);
  }
}
assert.equal(readJson('grass-path-iso.tsj').tilecount, 17);
assert.equal(readJson('grass-path-iso.json').meta.tileset.block, 'grass-path-iso/block');
assert.equal(readJson('house.tsj').tilecount, 22);
assert.equal(readJson('house.json').meta.tileset.height, 1.75);
assert.deepEqual(readJson('house.json').meta.tileset.faces[1], { left: 'house/face-2-left', middle: 'house/face-2-middle', right: 'house/face-2-right' });
assert.deepEqual(readJson('terrace.json').meta.tileset.faces, []);
assert.equal(readJson('grass.json').frames.grass.frame.w, 128);
assert.ok(pipeline.status().every((row) => row.packed === 'done' && row.stale.length === 0), 'status shows every target as packed');

// The ship scale keeps the edges and the diamonds.
writeConfig({ shipScale: 1 });
({ config, targets, pipeline } = open());
events = [];
await pipeline.pack();
noErrors('pack at the ship scale');
const cutSheet = async (name: string): Promise<Raster[]> => {
  const json = readJson(`${name}.json`);
  return Promise.all((json.meta.tileset.frames as string[]).map(async (frame) => {
    const { x, y, w, h } = json.frames[frame].frame;
    return readRaster(await sharp(path.join(config.atlasDir, `${name}.png`)).extract({ left: x, top: y, width: w, height: h }).png().toBuffer());
  }));
};
const small = await cutSheet('grass-path');
assert.equal(small[0]!.width, 64);
assert.equal(mismatches(small), 0, 'the edges match at the ship scale');
const regions = isoRegions(128, 32, false);
for (const image of await cutSheet('grass-path-iso')) {
  for (let p = 0; p < regions.length; p += 1) {
    const x = p % 128;
    const beside = [1, 2].some((d) => (x >= d && regions[p - d]) || (x + d < 128 && regions[p + d])) || Boolean(regions[p - 128]) || Boolean(regions[p + 128]);
    assert.equal(image.data[p * 4 + 3], regions[p] || beside ? 255 : 0, 'a sharp diamond at the ship scale, with 2 px of overlap');
  }
}
assert.deepEqual(pipeline.status().flatMap((row) => row.stale), []);
writeConfig({ shipScale: 0.7 });
({ pipeline } = open());
events = [];
await pipeline.pack();
assert.match(messages('error', 'grass-path')[0] ?? '', /whole number/, 'a fraction of a px is refused');

// 7. A texture that changed.
writeConfig({});
({ config, targets, pipeline } = open());
await pipeline.gen(['grass'], true);
await pipeline.cut(['grass']);
await pipeline.finalize(['grass']);
reviewAssets(config, targets, { target: 'grass', assets: [], status: 'approved' });
events = [];
await pipeline.pack();
assert.match(messages('error', 'grass-path')[0] ?? '', /made from other textures/);
await pipeline.finalize();
const again = targets.find((t) => t.target === 'grass-path')!;
assert.ok(assetNames(again).every((name) => readMeta(config, again).assets[name]!.status === 'pending'), 'all tiles go back to review');
assert.match(readMeta(config, again).warnings.join(), /textures changed after the edge/);
// A rejected version gives way to the approved one as a whole.
reviewAssets(config, targets, { target: 'grass-path', assets: [], status: 'rejected' });
assert.ok(assetNames(again).every((name) => readMeta(config, again).assets[name]!.status === 'approved'), 'every tile is the approved one again');
assert.deepEqual((await final('grass-path', '03')).data, drawn[3]!.data);

// The approved edge goes back with its tiles, so `final` does not make the rejected ones again.
await pipeline.finalize(['grass-path']);
reviewAssets(config, targets, { target: 'grass-path', assets: [], status: 'approved' });
const edgeFile = path.join(config.outDir, 'grass-path/frames/edge.png');
const approvedEdge = fs.readFileSync(edgeFile);
const statuses = (name: string) => {
  const target = targets.find((t) => t.target === name)!;
  return [...new Set(assetNames(target).map((asset) => readMeta(config, target).assets[asset]!.status))];
};
await pipeline.gen(['grass-path'], true);
await pipeline.finalize(['grass-path']);
assert.ok(!fs.readFileSync(edgeFile).equals(approvedEdge));
assert.deepEqual(statuses('grass-path'), ['pending']);
reviewAssets(config, targets, { target: 'grass-path', assets: [], status: 'rejected' });
assert.ok(fs.readFileSync(edgeFile).equals(approvedEdge), 'the approved edge is back');
await pipeline.finalize(['grass-path']);
assert.deepEqual(statuses('grass-path'), ['approved'], 'the next final gives the approved tiles');

// A run that stops before the tiles are replaced leaves no approval on them.
reviewAssets(config, targets, { target: 'plain', assets: [], status: 'approved' });
await pipeline.gen(['grass'], true);
await pipeline.cut(['grass']);
await pipeline.finalize(['grass']);
const plainFinals = path.dirname(stagePath(config, 'plain', 'final', '00'));
fs.chmodSync(plainFinals, 0o555);
events = [];
await pipeline.finalize(['plain']);
fs.chmodSync(plainFinals, 0o755);
assert.equal(messages('error', 'plain').length, 1);
assert.deepEqual(statuses('plain'), ['pending'], 'a stopped final is not approved');

// A texture that changes during the call is not recorded as the one the edge was drawn on.
during = () => fs.appendFileSync(stagePath(config, 'grass', 'final', 'grass'), ' ');
await pipeline.gen(['grass-path'], true);
events = [];
await pipeline.finalize(['grass-path']);
assert.match(messages('warn', 'grass-path').join(), /textures changed after the edge/);

// A repair is used only on the image it was drawn for.
await pipeline.gen(['path'], true);
events = [];
await pipeline.finalize(['path'], true);
assert.match(messages('warn', 'path').join(), /no repair of its current image/, 'cut/ still holds the old image');
await pipeline.cut(['path']);
events = [];
await pipeline.finalize(['path'], true);
assert.deepEqual(messages('warn', 'path'), []);
const changedLight = JSON.parse(JSON.stringify(manifest));
changedLight[1].flatten = 0;
fs.writeFileSync(manifestFile, JSON.stringify(changedLight));
({ config, targets, pipeline } = open());
events = [];
await pipeline.finalize(['path'], true);
assert.match(messages('warn', 'path').join(), /no repair of its current image/, '`flatten` changes the joins');
// With no `flatten` and no repair, the light corner and the dark corner meet at the join. That is a failed check, not a warning only.
assert.match(messages('warn', 'path').join(), /the two ends do not match/, 'a join that shows fails the texture');
assert.equal(readMeta(config, targets[1]!).checks?.[0]?.name, 'texture-join', 'the failed check is recorded');
assert.throws(() => reviewAssets(config, targets, { target: 'path', assets: [], status: 'approved' }), /failed its gate/, 'a failed check stops approval');
({ config, targets, pipeline } = open());

// Frames that ship are not dropped by accident.
const lower = JSON.parse(JSON.stringify(manifest));
lower[8].height = 1.2;
fs.writeFileSync(manifestFile, JSON.stringify(lower));
({ config, targets, pipeline } = open());
await pipeline.finalize(['path'], true);
assert.equal(readMeta(config, targets[1]!).checks, undefined, 'a good final clears the failed check');
await pipeline.finalize();
for (const target of targets) approve(target.target);
events = [];
await pipeline.pack();
assert.match(messages('error', 'house')[0] ?? '', /face-2-left.*--allow-drop/);
assert.equal(readJson('house.json').meta.tileset.faces.length, 2, 'the old files stay');
events = [];
await pipeline.pack(undefined, false, false, true);
noErrors('pack with --allow-drop');
assert.equal(readJson('house.json').meta.tileset.faces.length, 1);

// The edit has 256 px for each tile. Larger tiles have soft borders.
writeConfig({ scale: 8 });
({ config, targets, pipeline } = open());
events = [];
await pipeline.finalize(['grass', 'path', 'grass-path'], true);
assert.match(messages('warn', 'grass-path').join(), /borders are soft/);

// 9. Manifest errors.
const refused = (change: object[], pattern: RegExp) => {
  const file = path.join(root, 'bad.json');
  fs.writeFileSync(file, JSON.stringify(change));
  assert.throws(() => loadManifest(file), pattern);
};
const [grass, sand] = manifest as [object, object];
refused([grass, { ...tile, target: 'a', compose: 'tileset', upper: 'grass/grass' }], /needs "lower"/);
refused([grass, sand, { ...tile, target: 'a', compose: 'tileset', view: 'side', upper: 'grass/grass', lower: 'path/path' }], /does not take "lower"/);
refused([grass, { ...tile, target: 'a', compose: 'tileset', view: 'front', upper: 'grass/grass', lower: 'grass/grass' }], /needs "face"/);
refused([grass, { ...tile, target: 'a', compose: 'tileset', upper: 'grass/grass', lower: 'grass/grass', face: 'grass/grass' }], /does not take "face"/);
refused([grass, { ...tile, target: 'a', compose: 'tileset', view: 'isometric', source: 'grass' }], /must name a top-down tileset/);
refused([{ ...tile, target: 'a', compose: 'tileset', view: 'side', upper: 'grass/grass' }, grass], /must come after/);
refused([grass, { ...tile, target: 'a', compose: 'split', base: 'grass/grass', subject: 'x', pieces: [{ id: 'p', polygon: [[0, 0], [1, 0], [1, 1]], joint: [0, 0] }] }], /is a texture output/);
fs.writeFileSync(manifestFile, JSON.stringify([grass, { target: 'cup', kind: 'item', compose: 'single', group: 'grass', subject: 'a cup' }]));
assert.throws(open, /name of an atlas group/);

fs.rmSync(root, { recursive: true, force: true });
console.log('tiles: ok');
