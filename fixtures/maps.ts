/**
 * Checks of the maps `pack` makes from a sprite (`maps` on a target). No
 * image API is called.
 *
 * 1. The normal map of a disc faces out at its edge and the viewer at its
 *    centre, with y up.
 * 2. The emissive map holds only the lit pixels.
 * 3. The shadow is under the foot of the art.
 * 4. `packAtlas` writes the map sheets with the frames of the atlas.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { DEFAULT_LIGHT_RULES } from '../src/ops/lights.js';
import { emissiveMap, flatNormal, groundShadow, normalMap } from '../src/ops/maps.js';
import { packAtlas } from '../src/ops/pack.js';
import { readRaster, writePng, type Raster } from '../src/ops/raster.js';
import { emptyRaster } from '../src/ops/texture.js';

const SIZE = 96;

/** A grey disc with a small lit window. */
function lamp(): Raster {
  const out = emptyRaster(SIZE, SIZE);
  for (let y = 0; y < SIZE; y += 1) {
    for (let x = 0; x < SIZE; x += 1) {
      if (Math.hypot(x + 0.5 - SIZE / 2, y + 0.5 - SIZE / 2) > 40) continue;
      const lit = x >= 42 && x < 54 && y >= 42 && y < 54;
      out.data.set(lit ? [255, 225, 120, 255] : [110, 110, 120, 255], (y * SIZE + x) * 4);
    }
  }
  return out;
}

const sprite = lamp();
const at = (raster: Raster, x: number, y: number) => [...raster.data.subarray((y * raster.width + x) * 4, (y * raster.width + x) * 4 + 4)];

function checkNormal() {
  // The lit window is brighter than the disc. With no detail, only the shape gives the relief.
  const map = normalMap(sprite, { bevel: 0.18, detail: 0, strength: 2 });
  const [left, right, top, bottom, centre] = [at(map, 11, 48), at(map, 84, 48), at(map, 48, 11), at(map, 48, 84), at(map, 30, 48)];
  assert.ok(left[0]! < 100 && right[0]! > 156, `x: the left edge faces left and the right edge right (${left[0]}, ${right[0]})`);
  assert.ok(top[1]! > 156 && bottom[1]! < 100, `y is up: the top edge faces up and the bottom edge down (${top[1]}, ${bottom[1]})`);
  assert.ok(Math.abs(centre[0]! - 128) < 6 && Math.abs(centre[1]! - 128) < 6 && centre[2]! > 245, `the inside faces the viewer (${centre.join(' ')})`);
  assert.equal(at(map, 2, 2)[3], 0, 'no normal outside the sprite');
  for (const [x, y] of [[11, 48], [48, 48], [70, 30]] as const) {
    const [r, g, b] = at(map, x, y).map((v) => v / 127.5 - 1);
    assert.ok(Math.abs(Math.hypot(r!, g!, b!) - 1) < 0.03, 'a normal has length 1');
  }
  assert.deepEqual(at(flatNormal(sprite), 48, 48), [128, 128, 255, 255]);
}

function checkEmissive() {
  const map = emissiveMap(sprite, DEFAULT_LIGHT_RULES);
  assert.deepEqual(at(map, 48, 48), [255, 225, 120, 255], 'the lit window keeps its colour');
  assert.equal(at(map, 20, 48)[3], 0, 'the grey disc gives no light');
  assert.deepEqual(at(emissiveMap(sprite, DEFAULT_LIGHT_RULES, true), 20, 48), [110, 110, 120, 255], 'every pixel of an effect gives light');
}

function checkShadow() {
  const shadow = groundShadow(sprite)!;
  assert.ok(Math.abs(shadow.x - SIZE / 2) < 1 && shadow.y === 88, `the shadow is under the disc (${shadow.x}, ${shadow.y})`);
  assert.ok(shadow.rx > 20 && shadow.rx < 40 && Math.abs(shadow.ry - shadow.rx * 0.3) < 0.01, 'as wide as the foot of the art, and flat');
  assert.equal(groundShadow(emptyRaster(8, 8)), undefined);
}

async function checkPack() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ukiyo-maps-check-'));
  const file = (name: string) => path.join(dir, `${name}.png`);
  await writePng(sprite, file('lamp'));
  await writePng(normalMap(sprite), file('lamp-n'));
  await writePng(emissiveMap(sprite, DEFAULT_LIGHT_RULES), file('lamp-e'));
  await sharp({ create: { width: 40, height: 40, channels: 4, background: '#3060c0' } }).png().toFile(file('box'));
  const input = (name: string, size: number) => ({ name, file: file(name), width: size, height: size, anchor: { x: 0.5, y: 1 } });
  const options = { padding: 2, maxSize: 512, scale: 2 };
  const out = path.join(dir, 'atlas');
  await packAtlas('g', [{ ...input('lamp', SIZE), maps: { normal: file('lamp-n'), emissive: file('lamp-e') }, shadow: groundShadow(sprite) }, input('box', 40)], out, options);
  const atlas = JSON.parse(fs.readFileSync(path.join(out, 'g.json'), 'utf8')) as { frames: Record<string, { frame: { x: number; y: number }; shadow?: object }>; meta: { size: { w: number; h: number }; maps?: object } };
  assert.deepEqual(atlas.meta.maps, { normal: 'g_n.png', emissive: 'g_e.png' });
  assert.deepEqual(atlas.frames.lamp!.shadow, { x: 0.5, y: 0.9167, rx: 0.3667, ry: 0.11 });
  const [normal, emissive] = [await readRaster(path.join(out, 'g_n.png')), await readRaster(path.join(out, 'g_e.png'))];
  for (const sheet of [normal, emissive]) assert.deepEqual([sheet.width, sheet.height], [atlas.meta.size.w, atlas.meta.size.h], 'a map sheet has the size of the atlas');
  const [lampAt, boxAt] = [atlas.frames.lamp!.frame, atlas.frames.box!.frame];
  assert.deepEqual(at(emissive, lampAt.x + 48, lampAt.y + 48), [255, 225, 120, 255], 'the emissive map is at the place of its frame');
  assert.deepEqual(at(normal, boxAt.x + 20, boxAt.y + 20), [128, 128, 255, 255], 'a frame with no normal map faces the viewer');
  assert.equal(at(emissive, boxAt.x + 20, boxAt.y + 20)[3], 0, 'a frame with no emissive map gives no light');
  // With no maps, the sheets of an older pack go.
  await packAtlas('g', [input('lamp', SIZE), input('box', 40)], out, options);
  assert.equal(fs.existsSync(path.join(out, 'g_n.png')), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(out, 'g.json'), 'utf8')).meta.maps, undefined);
  fs.rmSync(dir, { recursive: true, force: true });
}

checkNormal();
checkEmissive();
checkShadow();
await checkPack();
console.log('maps: ok');

// `UKIYO_PROOF=<dir>`: the lamp under a light that goes round it, to look at the normal map.
if (process.env.UKIYO_PROOF) {
  const { encodeGif } = await import('../src/motion/gif.js');
  const [normal, glow] = [normalMap(sprite), emissiveMap(sprite, DEFAULT_LIGHT_RULES)];
  const [PX, STEPS] = [3, 24];
  const side = SIZE * PX;
  const out = Buffer.alloc(side * side * 3 * STEPS);
  for (let step = 0; step < STEPS; step += 1) {
    const turn = (step / STEPS) * Math.PI * 2;
    // The light, as a direction to it: x right, y up, z to the viewer.
    const light = [Math.cos(turn) * 0.8, Math.sin(turn) * 0.8, 0.6];
    for (let y = 0; y < side; y += 1) {
      for (let x = 0; x < side; x += 1) {
        const from = (Math.floor(y / PX) * SIZE + Math.floor(x / PX)) * 4;
        const to = (step * side * side + y * side + x) * 3;
        const alpha = sprite.data[from + 3]! / 255;
        const n = [0, 1, 2].map((c) => normal.data[from + c]! / 127.5 - 1);
        const lit = 0.35 + Math.max(0, n[0]! * light[0]! + n[1]! * light[1]! + n[2]! * light[2]!) * 0.9;
        for (let c = 0; c < 3; c += 1) out[to + c] = Math.min(255, Math.round((sprite.data[from + c]! * lit + glow.data[from + c]! * (glow.data[from + 3]! / 255)) * alpha + 22 * (1 - alpha)));
      }
    }
  }
  fs.mkdirSync(process.env.UKIYO_PROOF, { recursive: true });
  fs.writeFileSync(path.join(process.env.UKIYO_PROOF, 'maps-relight.gif'), await encodeGif(out, side, side, STEPS, 80));
}
