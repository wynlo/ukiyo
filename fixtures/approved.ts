/**
 * Checks of the approved slot on a small project in a temp folder, with a
 * fake provider. No image API is called. Run with `npm run check:approved`.
 *
 * 1. `pack` ships the last approved art while the candidate is pending or
 *    rejected, and fails, naming the asset, when a shipped frame has no
 *    approved art. `--allow-pending` never ships rejected art.
 * 2. A regeneration loop whose candidates the gate rejects 3 rounds running
 *    leaves the approved art in `final/` and `cut/`. A redo followed by a
 *    failed gen keeps it too.
 * 3. A changed base final marks its splits stale; `pack` refuses them until
 *    the masks and lights are redone and the new outputs are approved.
 * 4. `plan` names a new split `prop-<target>-<asset>` when `prop-<asset>`
 *    belongs to another base, writes it after its base, and puts it in its
 *    base's atlas group when the rig group packs at another scale.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { approvedPath, fileSha, rejectedPath } from '../src/approved.js';
import { loadConfig } from '../src/config.js';
import { loadManifest } from '../src/manifest.js';
import { readMeta, stagePath, writeMeta } from '../src/meta.js';
import { createPipeline, type PipelineEvent } from '../src/pipeline.js';
import type { ImageProvider } from '../src/providers/types.js';
import { applyPlanChange } from '../src/review/apply.js';
import { renderStyle, starterStyle } from '../src/style.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ukiyo-approved-check-'));
process.env.UKIYO_CACHE = path.join(root, '.cache');

const RED = '#DB4032';
const BLUE = '#3050D0';
const PURPLE = '#9040B0';

/** A provider that draws one square of `color` on chroma green. `fail` makes every call throw. */
let color = RED;
let fail = false;
let made = 0;
const fake: ImageProvider = {
  name: 'fake',
  async generate() {
    if (fail) throw new Error('fake provider is down');
    made += 1;
    const file = path.join(root, `.made-${made}.png`);
    await sharp({ create: { width: 512, height: 512, channels: 4, background: '#00FF00' } })
      .composite([{ input: await sharp({ create: { width: 200, height: 200, channels: 4, background: color } }).png().toBuffer(), left: 156, top: 156 }])
      .png()
      .toFile(file);
    return { file };
  },
  async edit(prompt, _image, options) {
    return this.generate(prompt, options);
  },
  async check() {
    return { ok: true, details: [] };
  },
  /** Labels a lantern in the right part of the picture (see `plan`). */
  async describe() {
    return JSON.stringify({ parts: [{ label: 'lantern', material: 'lantern', box: [0.55, 0.3, 0.95, 0.9], seed: [0.75, 0.6] }] });
  },
};

const manifestPath = path.join(root, 'art/manifest.json');
const writeManifest = (entries: object[]) => fs.writeFileSync(manifestPath, JSON.stringify(entries, null, 2));
const single = (target: string) => ({ target, kind: 'item', compose: 'single', group: 'g', subject: `${target} art`, background: '#00FF00' });

function writeConfig(extra: object = {}) {
  const config = {
    project: { name: 'approved check' },
    provider: { name: 'manual', concurrency: 1, gapMs: 0 },
    cutout: { mode: 'flood', chroma: '#00FF00' },
    kinds: { item: { height: 1, anchor: 'bottom-center', aspect: '1:1' } },
    ...extra,
  };
  fs.writeFileSync(path.join(root, 'ukiyo.json'), JSON.stringify(config, null, 2));
  return loadConfig(path.join(root, 'ukiyo.json'));
}

const events: PipelineEvent[] = [];
const record = (e: PipelineEvent) => { events.push(e); if (process.env.DEBUG) console.log(e.type, e.step ?? "", e.target ?? "", e.message ?? ""); };
const errors = () => events.filter((e) => e.type === 'error').map((e) => e.message ?? '');

/** The colour at the centre of an atlas frame. */
async function frameColor(atlasDir: string, group: string, frame: string): Promise<string> {
  const doc = JSON.parse(fs.readFileSync(path.join(atlasDir, `${group}.json`), 'utf8')) as { frames: Record<string, { frame: { x: number; y: number; w: number; h: number } }> };
  const f = doc.frames[frame];
  assert.ok(f, `atlas ${group} has frame ${frame}`);
  const { data, info } = await sharp(path.join(atlasDir, `${group}.png`)).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const at = ((f.frame.y + Math.floor(f.frame.h / 2)) * info.width + f.frame.x + Math.floor(f.frame.w / 2)) * 4;
  return `#${[data[at]!, data[at + 1]!, data[at + 2]!].map((v) => v.toString(16).padStart(2, '0')).join('')}`.toUpperCase();
}

const near = (a: string, b: string) => {
  const p = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const [x, y] = [p(a), p(b)];
  return x.every((v, i) => Math.abs(v - y[i]!) < 40);
};

async function makeArt(config: ReturnType<typeof writeConfig>, names: string[], force = false) {
  const pipe = createPipeline(config, loadManifest(manifestPath), record, fake);
  await pipe.gen(names, force);
  await pipe.cut(names, force);
  await pipe.finalize(names);
  return pipe;
}

async function checkPack() {
  writeManifest([single('box'), single('legacy')]);
  const config = writeConfig();
  const target = (name: string) => loadManifest(manifestPath).find((t) => t.target === name)!;
  color = RED;
  let pipe = await makeArt(config, ['box', 'legacy']);
  pipe.review('box', [], 'approved');
  pipe.review('legacy', [], 'approved');
  assert.ok(fs.existsSync(approvedPath(config, 'box', 'final', 'box')), 'approve copies the final to the approved slot');
  await pipe.pack(['g']);
  assert.ok(near(await frameColor(config.atlasDir, 'g', 'box'), RED), 'the approved art packs');

  // A new candidate is pending: the approved art keeps shipping.
  color = BLUE;
  events.length = 0;
  pipe = await makeArt(config, ['box'], true);
  assert.equal(readMeta(config, target('box')).assets.box!.status, 'pending', 'the candidate is pending');
  await pipe.pack(['g']);
  assert.deepEqual(errors(), [], 'pack with a pending candidate succeeds');
  assert.ok(near(await frameColor(config.atlasDir, 'g', 'box'), RED), 'pack ships the last approved art, not the pending candidate');
  assert.ok(events.some((e) => e.type === 'warn' && /last approved art of box/.test(e.message ?? '')), 'pack says it shipped the approved art');

  // --allow-pending previews the pending candidate.
  await pipe.pack(['g'], true);
  assert.ok(near(await frameColor(config.atlasDir, 'g', 'box'), BLUE), '--allow-pending ships the pending candidate');

  // A rejected candidate: never shipped, also not with --allow-pending.
  pipe.review('box', [], 'rejected', 'too blue');
  const meta = readMeta(config, target('box'));
  assert.equal(meta.assets.box!.status, 'approved', 'rejecting a candidate puts the approved art back');
  assert.equal(fileSha(stagePath(config, 'box', 'final', 'box')), meta.assets.box!.approved!.sha256, 'final/ holds the approved art again');
  assert.ok(fs.existsSync(rejectedPath(config, 'box', 'final', 'box')), 'the rejected candidate moves to rejected/');
  await pipe.pack(['g'], true);
  assert.ok(near(await frameColor(config.atlasDir, 'g', 'box'), RED), 'a rejected candidate never ships, not even with --allow-pending');

  // Shipped art with no approved art (written before the slot existed) that is now rejected: pack fails and names it.
  const legacy = readMeta(config, target('legacy'));
  delete legacy.assets.legacy!.approved;
  legacy.assets.legacy!.status = 'rejected';
  writeMeta(config, legacy);
  fs.rmSync(path.join(config.outDir, 'legacy', 'approved'), { recursive: true, force: true });
  const before = fs.readFileSync(path.join(config.atlasDir, 'g.json'), 'utf8');
  events.length = 0;
  await pipe.pack(['g'], true);
  assert.ok(errors().some((m) => /legacy \(rejected, no approved art\)/.test(m) && /not written/.test(m)), `pack fails and names the asset (${errors().join(' | ')})`);
  assert.equal(fs.readFileSync(path.join(config.atlasDir, 'g.json'), 'utf8'), before, 'the atlas is unchanged');
  console.log('  1. pack ships approved art only: ok');
}

async function checkLoop() {
  writeManifest([single('loop')]);
  const flag = path.join(root, 'gauge-on');
  const gate = path.join(root, 'gauge.mjs');
  // Like a project gauge: when on, it marks every asset rejected in meta.json and fails.
  fs.writeFileSync(
    gate,
    `import fs from 'node:fs';
if (!fs.existsSync(${JSON.stringify(flag)})) process.exit(0);
const file = ${JSON.stringify(path.join(root, 'art/generated'))} + '/' + process.argv[2] + '/meta.json';
const meta = JSON.parse(fs.readFileSync(file, 'utf8'));
for (const a of Object.values(meta.assets)) { a.status = 'rejected'; a.note = 'gauge: off style'; }
fs.writeFileSync(file, JSON.stringify(meta, null, 2));
process.exit(1);
`,
  );
  const config = writeConfig({ gates: [{ name: 'gauge', command: `node ${gate} {target}`, blocksPack: false }] });
  const target = loadManifest(manifestPath).find((t) => t.target === 'loop')!;
  color = RED;
  let pipe = await makeArt(config, ['loop']);
  pipe.review('loop', [], 'approved');
  const approved = readMeta(config, target).assets.loop!.approved!.sha256;
  const approvedCut = fs.readFileSync(stagePath(config, 'loop', 'cut', 'loop'));

  fs.writeFileSync(flag, '');
  for (const [round, c] of [BLUE, PURPLE, BLUE].entries()) {
    color = c;
    events.length = 0;
    pipe = await makeArt(config, ['loop'], true);
    const meta = readMeta(config, target);
    assert.equal(fileSha(stagePath(config, 'loop', 'final', 'loop')), approved, `round ${round + 1}: final/ keeps the approved art`);
    assert.ok(fs.readFileSync(stagePath(config, 'loop', 'cut', 'loop')).equals(approvedCut), `round ${round + 1}: cut/ keeps the approved art`);
    assert.equal(meta.assets.loop!.status, 'approved', `round ${round + 1}: the asset stays approved`);
    assert.ok(fs.existsSync(rejectedPath(config, 'loop', 'final', 'loop')), `round ${round + 1}: the candidate is in rejected/`);
  }
  fs.rmSync(flag);
  events.length = 0;
  await pipe.pack(['g']);
  assert.deepEqual(errors(), []);
  assert.ok(near(await frameColor(config.atlasDir, 'g', 'loop'), RED), 'after 3 rejected rounds the approved art ships');

  // A redo, then a gen that fails: the approved art stays and ships.
  pipe.redo('loop');
  fail = true;
  await pipe.gen(['loop']);
  fail = false;
  assert.ok(fs.existsSync(approvedPath(config, 'loop', 'final', 'loop')), 'redo keeps the approved slot');
  events.length = 0;
  await pipe.pack(['g']);
  assert.deepEqual(errors(), [], 'pack after a redo and a failed gen succeeds');
  assert.ok(near(await frameColor(config.atlasDir, 'g', 'loop'), RED), 'it ships the approved art');
  console.log('  2. a failed regeneration keeps the approved art: ok');
}

async function checkStale() {
  const base = { target: 'hall', kind: 'item', compose: 'single', group: 'g', subject: 'a hall', background: '#00FF00' };
  writeManifest([base]);
  const config = writeConfig();
  color = RED;
  let pipe = await makeArt(config, ['hall']);
  pipe.review('hall', [], 'approved');
  const size = (await sharp(stagePath(config, 'hall', 'final', 'hall')).metadata()) as { width: number; height: number };
  const w = size.width;
  const h = size.height;
  const split = {
    target: 'prop-hall',
    compose: 'split',
    kind: 'item',
    group: 'g',
    base: 'hall/hall',
    subject: 'a hall',
    pieceScale: config.atlas.scale,
    pieces: [{ id: 'flag', box: [0, 0, w, Math.round(h / 3)], mode: 'cover', joint: [Math.round(w / 2), 0] }],
  };
  writeManifest([base, split]);
  const splitTarget = () => loadManifest(manifestPath).find((t) => t.target === 'prop-hall')!;
  pipe = createPipeline(config, loadManifest(manifestPath), record, fake);
  events.length = 0;
  await pipe.finalize(['prop-hall']);
  assert.deepEqual(errors(), [], 'the split finalizes');
  applyPlanChange(config, loadManifest(manifestPath), { target: 'prop-hall', status: 'approved' });
  pipe.review('prop-hall', [], 'approved');
  await pipe.pack(['g']);
  assert.deepEqual(errors(), [], 'base and split pack');

  // A new base candidate: the split is stale, but the approved base still ships with the approved split.
  color = BLUE;
  events.length = 0;
  pipe = await makeArt(config, ['hall'], true);
  const stale = readMeta(config, splitTarget()).stale;
  assert.ok(stale && stale.base === 'hall/hall', 'a changed base final marks its split stale');
  assert.deepEqual(stale.redo, ['masks', 'lights'], 'masks and lights must be redone (no plate)');
  assert.equal(readMeta(config, splitTarget()).plan?.status, 'pending', 'its plan goes back to review');
  assert.ok(events.some((e) => e.type === 'warn' && /prop-hall is stale/.test(e.message ?? '')), 'final reports the stale split');
  events.length = 0;
  await pipe.pack(['g']);
  assert.deepEqual(errors(), [], 'pending base: the approved base and split still ship together');

  // The new base is approved: the split must be redone before pack.
  pipe.review('hall', [], 'approved');
  events.length = 0;
  await pipe.pack(['g']);
  assert.ok(errors().some((m) => /stale split prop-hall\/flag/.test(m)), `pack refuses the stale split (${errors().join(' | ')})`);
  await pipe.finalize(['prop-hall']);
  events.length = 0;
  await pipe.pack(['g']);
  assert.ok(errors().some((m) => /stale split prop-hall/.test(m)), 'a new final on the old masks is still stale');

  // Masks and lights checked on the new base (plan approved): the new outputs need approval, then it packs.
  applyPlanChange(config, loadManifest(manifestPath), { target: 'prop-hall', status: 'approved' });
  assert.equal(readMeta(config, splitTarget()).stale, undefined, 'approving the plan on the new base clears the stale mark');
  await pipe.finalize(['prop-hall']);
  events.length = 0;
  await pipe.pack(['g']);
  assert.ok(errors().some((m) => /cut from another hall\/hall/.test(m)), 'the old approved split never ships with the new base');
  pipe.review('prop-hall', [], 'approved');
  events.length = 0;
  await pipe.pack(['g']);
  assert.deepEqual(errors(), [], 'redone and approved, the split packs');
  console.log('  3. a changed base marks its splits stale: ok');
}

async function checkPlan() {
  const sheet = (target: string) => ({ target, kind: 'stall', compose: 'sheet', group: 'g', assets: ['a lamp post'], names: ['lamp'], background: '#00FF00' });
  const east = sheet('east');
  const west = sheet('west');
  const config = writeConfig({
    kinds: { stall: { height: 1, anchor: 'bottom-center', aspect: '1:1' } },
    // The rig group packs at another scale than the bases: a split must not go there.
    atlas: { groupScale: { props: 4 } },
    rig: {
      group: 'props',
      materials: { lantern: { describe: 'a paper lantern', pivot: 'contact-top', lag: 0 } },
      kinds: { stall: { threshold: 0, maxParts: 4 } },
      score: { regions: [0, 1, 1], protrusion: [0, 1, 1], edges: [0, 1, 1], components: [0, 1, 1] },
      triggers: [{ match: 'lamp' }],
    },
  });
  const other = { target: 'prop-lamp', compose: 'split', kind: 'stall', group: 'g', base: 'east/lamp', subject: 'east lamp', pieces: [{ id: 'top', box: [0, 0, 10, 10], joint: [5, 0] }] };
  writeManifest([east, other, west]);
  // A post with a red lantern hanging on its right.
  for (const name of ['east', 'west']) {
    const file = stagePath(config, name, 'final', 'lamp');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    await sharp({ create: { width: 128, height: 128, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
      .composite([
        { input: await sharp({ create: { width: 16, height: 120, channels: 4, background: '#7c4a25' } }).png().toBuffer(), left: 30, top: 8 },
        { input: await sharp({ create: { width: 70, height: 8, channels: 4, background: '#7c4a25' } }).png().toBuffer(), left: 30, top: 30 },
        { input: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="40" height="50"><ellipse cx="20" cy="25" rx="18" ry="24" fill="#e73726"/></svg>'), left: 76, top: 40 },
      ])
      .png()
      .toFile(file);
  }
  const pipe = createPipeline(config, loadManifest(manifestPath), record, fake);
  events.length = 0;
  const rows = await pipe.plan(['west']);
  const row = rows.find((r) => r.target === 'west');
  assert.ok(row && /planned prop-west-lamp/.test(row.action), `plan names the new split prop-west-lamp (${row?.action}; ${errors().join(' | ')})`);
  const written = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as { target: string; base?: string; group?: string }[];
  assert.equal(written.find((t) => t.target === 'prop-west-lamp')!.group, 'g', "a split packs with its base when the rig group's scale differs");
  assert.deepEqual(written.map((t) => t.target), ['east', 'prop-lamp', 'west', 'prop-west-lamp'], 'the new split comes right after its base');
  assert.equal(written.find((t) => t.target === 'prop-lamp')!.base, 'east/lamp', "another base's split is not overwritten");
  loadManifest(manifestPath);

  // A replan keeps the split after its base.
  await pipe.plan(['west'], { relabel: true });
  const again = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as { target: string }[];
  assert.deepEqual(again.map((t) => t.target), ['east', 'prop-lamp', 'west', 'prop-west-lamp'], 'a replan keeps the order');
  loadManifest(manifestPath);
  console.log('  4. plan names and places splits: ok');
}

async function main() {
  fs.mkdirSync(path.join(root, 'art'), { recursive: true });
  fs.writeFileSync(path.join(root, 'art/style.md'), renderStyle(starterStyle));
  await checkPack();
  fs.rmSync(writeConfig().atlasDir, { recursive: true, force: true });
  await checkLoop();
  fs.rmSync(path.join(root, 'art/generated'), { recursive: true, force: true });
  fs.rmSync(writeConfig().atlasDir, { recursive: true, force: true });
  await checkStale();
  fs.rmSync(path.join(root, 'art/generated'), { recursive: true, force: true });
  await checkPlan();
  fs.rmSync(root, { recursive: true, force: true });
  console.log('check:approved: ok');
}

main().catch((error) => {
  console.error(error);
  console.error(`project left in ${root}`);
  process.exit(1);
});
