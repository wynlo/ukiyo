/**
 * Checks of the `drawn` manifest field on a small project in a temp folder.
 * No image API is called: the cut PNGs are written by hand. Run with
 * `npm run check:drawn`.
 *
 * 1. `final` raises the export so the longest side reaches `drawn` x 3, for
 *    singles, wide singles, strips and parts, and prints one line.
 * 2. `final` keeps the `height` export when it is already larger.
 * 3. `final` fails a target whose source is too small for `drawn` x 3, and
 *    `pack` refuses a frame under `drawn` x 3, also an enlarged one, and does
 *    not write the atlas. The atlas frame records `source`.
 * 4. `drawn` on a `split` target is a manifest error. On a `layer` target it
 *    raises the base export.
 * 5. `ukiyo size`: the px per frame from the provider limits, and the fix.
 *    `gen` refuses a target that cannot reach `drawn` x 3.
 * 6. `ukiyo stale`: a final exported again but not packed.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { loadConfig } from '../src/config.js';
import { loadManifest } from '../src/manifest.js';
import { readMeta, stagePath } from '../src/meta.js';
import { createPipeline, type PipelineEvent } from '../src/pipeline.js';
import { cellPx, outputSize, sizeReport } from '../src/size.js';
import { staleFrames } from '../src/stale.js';
import { renderStyle, starterStyle } from '../src/style.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ukiyo-drawn-check-'));
process.env.UKIYO_CACHE = path.join(root, '.cache');

const png = async (file: string, width: number, height: number) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  await sharp({ create: { width, height, channels: 4, background: '#DB4032' } }).png().toFile(file);
};

const manifest: object[] = [
  { target: 'big', kind: 'item', compose: 'single', group: 'g', subject: 'a box', drawn: 100 },
  { target: 'small', kind: 'item', compose: 'single', group: 'g', subject: 'a box', drawn: 40 },
  { target: 'wide', kind: 'item', compose: 'single', group: 'g', subject: 'a long box', drawn: 300 },
  { target: 'walk', kind: 'item', compose: 'strip', group: 'g', subject: 'a box', frames: ['a', 'b'], drawn: 100 },
  { target: 'cat', kind: 'item', compose: 'parts', group: 'g', subject: 'a cat', parts: [{ label: 'body' }, { label: 'head' }], uniformFrom: 'body', proportions: { body: 0.5 }, drawn: 49 },
  { target: 'dog', kind: 'item', compose: 'parts', group: 'g', subject: 'a dog', parts: [{ label: 'body' }, { label: 'head' }], drawn: 100 },
  { target: 'tiny', kind: 'item', compose: 'single', group: 'h', subject: 'a box', drawn: 100 },
];

const cuts: [string, string, number, number][] = [
  ['big', 'big', 400, 400],
  ['small', 'small', 400, 400],
  ['wide', 'wide', 1000, 250],
  ['walk', 'a', 300, 300],
  ['walk', 'b', 300, 300],
  ['cat', 'body', 400, 400],
  ['cat', 'head', 300, 200],
  ['dog', 'body', 400, 400],
  ['dog', 'head', 200, 200],
  ['tiny', 'tiny', 100, 100],
];

async function main() {
  fs.mkdirSync(path.join(root, 'art'), { recursive: true });
  fs.writeFileSync(path.join(root, 'art/style.md'), renderStyle(starterStyle));
  const manifestPath = path.join(root, 'art/manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  fs.writeFileSync(
    path.join(root, 'ukiyo.json'),
    JSON.stringify({ project: { name: 'drawn check' }, provider: { name: 'manual' }, kinds: { item: { height: 1, anchor: 'bottom-center' } }, atlas: { scale: 3, unit: 64, groupScale: { h: 3 } } }, null, 2),
  );
  const config = loadConfig(path.join(root, 'ukiyo.json'));
  for (const [target, asset, w, h] of cuts) await png(stagePath(config, target, 'cut', asset), w, h);

  const events: PipelineEvent[] = [];
  const pipe = createPipeline(config, loadManifest(manifestPath), (e) => events.push(e));
  await pipe.finalize();
  const errors = events.filter((e) => e.type === 'error');
  // The 100 px cut of `tiny` cannot fill 300 px: final fails it, and only it.
  assert.deepEqual(errors.map((e) => e.target), ['tiny'], `final fails only tiny: ${errors.map((e) => e.message).join('; ')}`);
  assert.match(errors[0]!.message ?? '', /^tiny has 104 px of real detail, needs 300 px\. The source is too small, so final cannot fix it\./, 'final: error names have, need and why');
  const size = async (target: string, asset: string) => {
    const m = await sharp(stagePath(config, target, 'final', asset)).metadata();
    return [m.width ?? 0, m.height ?? 0];
  };
  const raised = (target: string) => events.filter((e) => e.type === 'warn' && e.target === target && /export raised/.test(e.message ?? '')).length;

  // ---- 1. raised to drawn x 3
  assert.deepEqual(await size('big', 'big'), [300, 300], 'single: 192 px raised to 300');
  assert.equal(raised('big'), 1, 'single: one line');
  const [wideW, wideH] = await size('wide', 'wide');
  assert.ok(wideW! >= 900 && wideW! <= 904 && wideH! < wideW!, `wide single: the longest side (width) reaches 900 (${wideW}x${wideH})`);
  assert.deepEqual(await size('walk', 'a'), [300, 300], 'strip frame a');
  assert.deepEqual(await size('walk', 'b'), [300, 300], 'strip frame b');
  const [catBodyW, catBodyH] = await size('cat', 'body');
  const [, catHeadH] = await size('cat', 'head');
  assert.equal(Math.max(catBodyW!, catBodyH!), 147, 'parts: the uniformFrom part reaches 49 x 3');
  assert.ok(Math.abs(catHeadH! / catBodyH! - 0.5) < 0.02, `parts: the other part keeps the same factor (${catHeadH}/${catBodyH})`);
  assert.equal(raised('cat'), 1, 'parts: one line');
  const [dogBodyW] = await size('dog', 'body');
  const [dogHeadW] = await size('dog', 'head');
  assert.equal(dogBodyW, 300, 'parts without uniformFrom: the longest part reaches 300');
  assert.ok(Math.abs(dogHeadW! - 151) <= 1, `parts without uniformFrom: the other part keeps its relative size (${dogHeadW})`);

  // ---- 2. height already larger
  assert.deepEqual(await size('small', 'small'), [192, 192], 'height export kept when it is larger');
  assert.equal(raised('small'), 0, 'no line when height wins');

  // ---- 3. pack
  events.length = 0;
  const packed = await pipe.pack(['g'], true);
  assert.equal(packed.length, 1, `group g packs: ${events.filter((e) => e.type === 'error').map((e) => e.message).join('; ')}`);
  // The 104 px aligned source of `tiny` was enlarged to 300 px.
  events.length = 0;
  assert.equal((await pipe.pack(['h'], true)).length, 0, 'enlarged frame: group h does not pack');
  assert.ok(events.some((e) => e.type === 'error' && /^tiny has 104 px, needs 300 px/.test(e.message ?? '') && /The source is too small/.test(e.message ?? '') && /ukiyo size tiny/.test(e.message ?? '')), 'enlarged frame: error names have, need and fix');
  assert.equal(fs.existsSync(path.join(config.atlasDir, 'h.json')), false, 'enlarged frame: atlas not written');
  // A larger `drawn` with the old finals: pack refuses.
  const atlasBefore = fs.readFileSync(path.join(config.atlasDir, 'g.json'));
  fs.writeFileSync(manifestPath, JSON.stringify(manifest.map((t) => ((t as { target: string }).target === 'cat' ? { ...t, drawn: 60 } : t)), null, 2));
  events.length = 0;
  const strict = createPipeline(config, loadManifest(manifestPath), (e) => events.push(e));
  assert.equal((await strict.pack(['g'], true)).length, 0, 'drawn raised: group g does not pack');
  assert.ok(events.some((e) => e.type === 'error' && /^cat\/body has 147 px, needs 180 px/.test(e.message ?? '') && /ukiyo final --force cat/.test(e.message ?? '')), 'drawn raised: error names have, need and fix');
  assert.ok(!events.some((e) => /cat\/head/.test(e.message ?? '')), 'parts: only the reference part is checked');
  assert.ok(fs.readFileSync(path.join(config.atlasDir, 'g.json')).equals(atlasBefore), 'drawn raised: atlas not written');
  assert.equal(readMeta(config, loadManifest(manifestPath).find((t) => t.target === 'cat')!).assets.body!.detail, 1, 'parts: body not enlarged');
  const shipped = JSON.parse(fs.readFileSync(path.join(config.atlasDir, 'g.json'), 'utf8')) as { frames: Record<string, { source?: number }> };
  assert.equal(shipped.frames.big!.source, 404, `atlas frame records source: the 404 px aligned source (${shipped.frames.big!.source})`);

  // ---- 4. layer and split
  fs.writeFileSync(manifestPath, JSON.stringify([...manifest, { target: 'cut-up', kind: 'item', compose: 'split', group: 'g', base: 'big/big', subject: 'a box', pieces: [{ id: 'lid', box: [0, 0, 10, 10], joint: [5, 0] }], drawn: 10 }], null, 2));
  assert.throws(() => loadManifest(manifestPath), /remove "drawn"/, 'drawn on a split target is refused');
  await layerChecks();

  // ---- 5. size
  const limits = config.provider.limits;
  assert.deepEqual(outputSize(limits, '2560x1440'), { width: 1672, height: 941 }, 'a 16:9 request returns 1672x941');
  assert.deepEqual(outputSize(limits, '1024x1024'), { width: 1254, height: 1254 }, 'a square request returns 1254x1254');
  assert.deepEqual(outputSize(limits, '2880x864'), { width: 2172, height: 724 }, 'a request past 3:1 returns 3:1');
  assert.equal(cellPx(limits, 1254, 1254), 902, 'one frame per image: about 900 px');
  assert.ok(Math.abs(cellPx(limits, 1672 / 4, 941) - 383) <= 2, `4 frames in 1672x941: about 383 px (${cellPx(limits, 1672 / 4, 941)})`);
  const sizeManifest = [
    ...manifest,
    { target: 'run4', kind: 'item', compose: 'strip', group: 's', subject: 'a box', frames: ['a', 'b', 'c', 'd'], drawn: 200 },
    { target: 'run2', kind: 'item', compose: 'strip', group: 's', subject: 'a box', frames: ['a', 'b'], drawn: 100 },
    { target: 'sky', kind: 'item', compose: 'backdrop', group: 's', subject: 'a sky', aspect: '16:9', drawn: 1000 },
    { target: 'icons', kind: 'item', compose: 'sheet', group: 's', subject: 'icons', assets: ['a', 'b', 'c', 'd', 'e', 'f'], names: ['a', 'b', 'c', 'd', 'e', 'f'], drawn: 150 },
  ];
  fs.writeFileSync(manifestPath, JSON.stringify(sizeManifest, null, 2));
  const sized = loadManifest(manifestPath);
  const report = (name: string) => sizeReport(config, sized.find((t) => t.target === name)!)!;
  assert.equal(report('run2').ok, true, `2 frames reach 300 px (${report('run2').framePx})`);
  assert.equal(report('run4').ok, false, 'a 4-frame strip cannot reach 600 px');
  assert.equal(report('run4').maxFrames, 1, 'run4: one frame per image reaches 600 px');
  assert.match(report('run4').fix ?? '', /at most 1 frame each/, 'run4: the fix names fewer frames per image');
  assert.match(report('sky').fix ?? '', /above the provider cap: draw it as a nine-slice or as tiles/, 'sky: the fix names another draw method');
  assert.equal(report('icons').ok, false, 'a sheet of 6 cannot reach 450 px');
  assert.ok((report('icons').maxFrames ?? 0) >= 1 && (report('icons').maxFrames ?? 0) < 6, `icons: fewer assets per image (${report('icons').maxFrames})`);
  // gen refuses before the provider is called, also with the manual provider.
  events.length = 0;
  await createPipeline(config, sized, (e) => events.push(e)).gen(['run4', 'run2']);
  assert.ok(events.some((e) => e.type === 'error' && e.target === 'run4' && /^not generated: drawn 200 CSS px needs 600 px/.test(e.message ?? '')), 'gen refuses run4');
  assert.ok(!events.some((e) => e.type === 'error' && e.target === 'run2'), 'gen does not refuse run2');
  events.length = 0;
  await createPipeline(config, sized, (e) => events.push(e), undefined, { allowSmall: true }).gen(['run4']);
  assert.ok(!events.some((e) => e.type === 'error'), 'gen --allow-small does not refuse run4');

  // ---- 6. stale
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  assert.deepEqual(staleFrames(config, loadManifest(manifestPath)).filter((r) => r.reason === 'size'), [], 'no stale frame after pack');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest.map((t) => ((t as { target: string }).target === 'big' ? { ...t, drawn: 120 } : t)), null, 2));
  await createPipeline(config, loadManifest(manifestPath), () => {}).finalize(['big'], true);
  const stale = staleFrames(config, loadManifest(manifestPath)).filter((r) => r.reason === 'size');
  assert.deepEqual(stale.map((r) => [r.atlas, r.frame, r.shipped.w, r.final.w]), [['g', 'big', 300, 360]], 'the re-exported final is stale until pack');
  const row = createPipeline(config, loadManifest(manifestPath), () => {}).status().find((r) => r.target === 'big');
  const approved = readMeta(config, loadManifest(manifestPath).find((t) => t.target === 'big')!).assets.big?.status === 'approved';
  assert.deepEqual(row?.stale, approved ? ['big'] : [], 'status lists approved finals that are not packed');

  fs.rmSync(root, { recursive: true, force: true });
  console.log('drawn checks passed');
}

/**
 * A layer with `drawn` on the single `base`: the first final of the layer
 * fails and names the base, the next final of the base raises its export, and
 * the layer then reaches its floor.
 */
async function layerChecks() {
  const dir = path.join(root, 'layer');
  fs.mkdirSync(path.join(dir, 'art'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'art/style.md'), renderStyle(starterStyle));
  const manifestPath = path.join(dir, 'art/manifest.json');
  const targets = [
    { target: 'base', kind: 'item', compose: 'single', group: 'g', subject: 'a box', drawn: 100 },
    { target: 'coat', kind: 'item', compose: 'layer', group: 'g', base: 'base/base', subject: 'a box', layers: [{ id: 'hat', label: 'a hat' }], drawn: 40 },
  ];
  fs.writeFileSync(manifestPath, JSON.stringify(targets, null, 2));
  fs.writeFileSync(path.join(dir, 'ukiyo.json'), JSON.stringify({ project: { name: 'layer check' }, provider: { name: 'manual' }, kinds: { item: { height: 1, anchor: 'bottom-center' } }, atlas: { scale: 3, unit: 64 } }, null, 2));
  const config = loadConfig(path.join(dir, 'ukiyo.json'));
  // The base: a 600 px white square (the marker tint multiplies it) on an 800 px cut. The layer edit: the base in the marker colour with a dark 200 px hat on it.
  const square = (size: number, color: string) => sharp({ create: { width: size, height: size, channels: 4, background: color } }).png().toBuffer();
  const clear = () => sharp({ create: { width: 800, height: 800, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } });
  const baseCut = stagePath(config, 'base', 'cut', 'base');
  const hat = stagePath(config, 'coat', 'cut', 'hat');
  for (const file of [baseCut, hat]) fs.mkdirSync(path.dirname(file), { recursive: true });
  await clear().composite([{ input: await square(600, '#FFFFFF'), left: 100, top: 100 }]).png().toFile(baseCut);
  await clear().composite([{ input: await square(600, '#8FB3E0'), left: 100, top: 100 }, { input: await square(200, '#202020'), left: 300, top: 100 }]).png().toFile(hat);
  const events: PipelineEvent[] = [];
  const run = async (names: string[]) => {
    events.length = 0;
    await createPipeline(config, loadManifest(manifestPath), (e) => events.push(e)).finalize(names, true);
    return events.filter((e) => e.type === 'error');
  };
  assert.deepEqual(await run(['base']), [], 'layer: base final');
  const first = await run(['coat']);
  assert.equal(first.length, 1, `layer: the first final of the layer fails (${first.map((e) => e.message).join('; ')})`);
  assert.match(first[0]!.message ?? '', /^coat\/hat has \d+ px of real detail, needs 120 px .*ukiyo final --force base/, 'layer: the error names the base');
  assert.deepEqual(await run(['base']), [], 'layer: base final again');
  assert.ok(events.some((e) => e.type === 'warn' && /the drawn size of a layer on it needs \d+ px/.test(e.message ?? '')), 'layer: the base export is raised for the layer');
  const again = await run(['coat']);
  assert.deepEqual(again, [], `layer: the layer reaches its floor (${again.map((e) => e.message).join('; ')})`);
  const m = await sharp(stagePath(config, 'coat', 'final', 'hat')).metadata();
  assert.ok(Math.max(m.width ?? 0, m.height ?? 0) >= 120, `layer: hat is ${m.width}x${m.height}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
