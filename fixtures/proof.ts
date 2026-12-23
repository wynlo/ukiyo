/**
 * Checks of `ukiyo proof` and of the reviews by number, on small projects in a
 * temp folder. Run with `npm run check:proof`.
 *
 * 1. A proof has boards, GIFs and a number for each review that is open. The
 *    folder ignores itself in git.
 * 2. Numbers set the review they show: art, part plan, light points, wind.
 * 3. A number whose art, lights or wind changed after the proof is refused,
 *    and then no number of the call is recorded.
 * 4. Art with a failed gate or no final is not approved.
 * 5. Filters, the limit, nested projects and the number syntax.
 * 6. `approve`, `reject` and `reset` set each kind of review by name.
 * 7. `status` fails while a part plan is pending.
 * 8. A named target with no final shows its generated image.
 * 9. A redo with a path as the asset name removes nothing.
 * 10. A command that fails exits with code 1.
 * 11. `reject` keeps approved art that has no copy in the approved slot yet.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { approvedPath } from '../src/approved.js';
import { loadConfig } from '../src/config.js';
import { assetNames, loadManifest } from '../src/manifest.js';
import { readMeta, stagePath, writeMeta, type AssetMeta, type TargetMeta } from '../src/meta.js';
import { fitText, wrapText } from '../src/review/board.js';
import { makeProof, parseNumbers, proofsDir, reviewProof, type ProofItem, type ProofProject } from '../src/review/proof.js';
import { renderStyle, starterStyle } from '../src/style.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ukiyo-proof-check-'));
process.env.UKIYO_CACHE = path.join(root, '.cache');

const kinds = { item: { height: 1, anchor: 'bottom-center' } };
const base = { kind: 'item', group: 'g' };

function project(dir: string, name: string, manifest: object[]): ProofProject {
  fs.mkdirSync(path.join(dir, 'art'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'art/style.md'), renderStyle(starterStyle));
  fs.writeFileSync(path.join(dir, 'art/manifest.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(dir, 'ukiyo.json'), JSON.stringify({ project: { name }, provider: { name: 'manual' }, kinds, rig: { materials: { paper: { describe: 'paper', pivot: 'top' }, stone: { describe: 'stone', pivot: 'center' } }, kinds: {}, score: { regions: [0, 1, 1], protrusion: [0, 1, 1], edges: [0, 1, 1], components: [0, 1, 1] }, wind: { materials: ['paper'] } }, tints: { fur: ['#cc8844', '#8899cc'] } }));
  const config = loadConfig(path.join(dir, 'ukiyo.json'));
  return { config, manifest: loadManifest(config.manifestPath) };
}

const main = project(root, 'Proof <check> & co', [
  { ...base, target: 'cup', compose: 'single', subject: 'a cup' },
  { ...base, target: 'fruit', compose: 'sheet', assets: ['apple', 'pear'], tint: 'fur' },
  { ...base, target: 'walk', compose: 'strip', subject: 'a blob', frames: ['rest', 'step'] },
  { ...base, target: 'hat', compose: 'layer', base: 'cup/cup', subject: 'a cup', layers: [{ id: 'cap', label: 'a cap' }] },
  { ...base, target: 'cup-split', compose: 'split', base: 'cup/cup', subject: 'a cup', pieces: [{ id: 'tag', mode: 'detach', box: [0.5, 0, 1, 0.5], joint: [0.5, 0] }] },
  { ...base, target: 'late', group: 'other', compose: 'single', subject: 'not made yet' },
]);
const nested = project(path.join(root, 'apps/second'), 'Second', [{ ...base, target: 'cup', compose: 'single', subject: 'another cup' }]);
const { config, manifest } = main;
const of = (name: string) => manifest.find((t) => t.target === name)!;
const meta = (name: string) => readMeta(config, of(name));
const edit = (name: string, change: (meta: TargetMeta) => void) => {
  const m = meta(name);
  change(m);
  writeMeta(config, m);
};

async function draw(where: ProofProject, name: string, asset: string, color: string, width = 40, height = 50, extra: Partial<AssetMeta> = {}): Promise<void> {
  const file = stagePath(where.config, name, 'final', asset);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  await sharp({ create: { width, height, channels: 4, background: color } }).png().toFile(file);
  const target = where.manifest.find((t) => t.target === name)!;
  const m = readMeta(where.config, target);
  m.assets[asset] = { ...m.assets[asset]!, width, height, anchor: { x: 0.5, y: 1 }, ...extra };
  writeMeta(where.config, m);
}

const statusOf = (name: string, asset = name) => meta(name).assets[asset]!.status;
const run = (...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', path.resolve('src/cli.tsx'), '-C', config.configPath, ...args], { encoding: 'utf8' });

async function check(): Promise<void> {
  const light = { x: 10, y: 10, radius: 5 } as NonNullable<AssetMeta['lights']>[number];
  const effects: AssetMeta['effects'] = { wind: ['paper'], light: 'art', lights: 1, lit: 1, why: 'a test', hash: 'x', source: 'plan', status: 'pending' };
  await draw(main, 'cup', 'cup', '#cc3333', 40, 50, { lights: [light], effects });
  await draw(main, 'fruit', 'apple', '#33cc33');
  await draw(main, 'fruit', 'pear', '#cccc33');
  await draw(main, 'walk', 'rest', '#3333cc');
  await draw(main, 'walk', 'step', '#3366cc', 60, 40);
  await draw(main, 'hat', 'cap', '#111111', 20, 10);
  assert.ok((await makeProof([main], { only: ['multipart'] })).notReady.includes('cup-split'), 'a split with a missing output has no number');
  for (const name of assetNames(of('cup-split'))) await draw(main, 'cup-split', name, '#ffffff', 20, 25, { part: { base: 'cup', baseWidth: 40, baseHeight: 50, x: 20, y: 0, joint: { x: 10, y: 0 }, z: name === 'tag' ? 1 : 0, role: name === 'tag' ? 'piece' : 'plate', rig: { rest: { kind: 'swing', amount: [4, 8] } } } as unknown as NonNullable<AssetMeta['part']> });
  await draw(nested, 'cup', 'cup', '#cc33cc');
  edit('fruit', (m) => void (m.warnings = ['a <warning> that has & in it']));

  // 1
  const all = await makeProof([main, nested], {});
  const { proof, dir } = all;
  assert.ok(proof && dir);
  const find = (kind: ProofItem['kind'], target: string, asset?: string, where = proof): ProofItem => {
    const item = where.items.find((i) => i.kind === kind && i.target === target && i.config === 'ukiyo.json' && (!asset || i.assets[0] === asset));
    assert.ok(item, `${kind} ${target} has a number`);
    return item;
  };
  assert.deepEqual(proof.items.map((i) => i.n), proof.items.map((_, i) => i + 1), 'the numbers have no gap');
  assert.equal(proof.items.length, 10, 'cup, 2 fruit, 2 frames, cap, split, lights, wind, and the cup of the nested project');
  assert.deepEqual(all.notReady, ['late/late'], 'art with no final has no number');
  for (const file of proof.files) assert.ok((await sharp(path.join(dir, file)).metadata()).width! > 0, file);
  const has = (part: string) => proof.files.some((f) => f.includes(part));
  for (const part of ['art-1.png', 'multipart-1.png', 'lights-1.png', 'wind-1.png', 'walk.gif', 'cup-split.gif', 'combinations-cup-cup.png']) assert.ok(has(part), `${part} in ${proof.files.join(', ')}`);
  assert.equal((await sharp(path.join(dir, proof.files.find((f) => f.endsWith('walk.gif'))!)).metadata()).pages, 2, 'the strip GIF has both frames');
  assert.equal(fs.readFileSync(path.join(proofsDir(config), '.gitignore'), 'utf8'), '*\n');

  // 4, then 3: a refused call records nothing
  const numbers = (...items: ProofItem[]) => items.map((i) => String(i.n));
  const approve = (...items: ProofItem[]) => reviewProof(config, String(proof.id), { numbers: numbers(...items), status: 'approved' });
  edit('cup', (m) => void (m.gate = { at: '', passed: false, results: [{ name: 'gauge', code: 1, output: 'too tall' }] }));
  assert.throws(() => approve(find('art', 'fruit', 'apple'), find('art', 'cup')), /failed its gate/);
  assert.equal(statusOf('fruit', 'apple'), 'pending', 'nothing was recorded');
  edit('cup', (m) => void delete m.gate);
  await draw(main, 'fruit', 'pear', '#000000');
  assert.throws(() => approve(find('art', 'fruit', 'apple'), find('art', 'fruit', 'pear')), /fruit\/pear.*changed after the proof/);
  assert.equal(statusOf('fruit', 'apple'), 'pending', 'nothing was recorded');
  edit('cup', (m) => void (m.assets.cup!.effects!.wind = 'none'));
  assert.throws(() => approve(find('wind', 'cup')), /changed after/, 'another wind');
  edit('cup', (m) => void (m.assets.cup!.effects!.wind = ['paper']));
  edit('cup', (m) => void (m.assets.cup!.lights![0]!.x = 20));
  assert.throws(() => approve(find('lights', 'cup')), /changed after/, 'another light point');
  edit('cup', (m) => void (m.assets.cup!.lights![0]!.x = 10));

  edit('walk', (m) => void (m.assets.step!.missing = true));
  assert.throws(() => approve(find('art', 'walk', 'rest'), find('art', 'walk', 'step')), /no such asset now/);
  assert.equal(statusOf('walk', 'rest'), 'pending', 'an asset that is gone stops the call before it records anything');
  edit('walk', (m) => void delete m.assets.step!.missing);

  // 2
  approve(find('lights', 'cup'));
  assert.equal(meta('cup').assets.cup!.lightReview?.status, 'approved');
  assert.equal(statusOf('cup'), 'pending', 'the light points are not the art');
  approve(find('wind', 'cup'));
  assert.equal(meta('cup').assets.cup!.effects!.status, 'approved');
  assert.equal(meta('cup').assets.cup!.effects!.source, 'plan', 'an approval is not an edit');
  approve(find('multipart', 'cup-split'));
  assert.equal(meta('cup-split').plan?.status, 'approved');
  assert.ok(Object.values(meta('cup-split').assets).every((a) => a.status === 'approved'));
  approve(find('art', 'cup'));
  assert.equal(statusOf('cup'), 'approved');
  assert.ok(fs.existsSync(approvedPath(config, 'cup', 'final', 'cup')), 'the approved slot has the art');
  assert.equal(readMeta(nested.config, nested.manifest[0]!).assets.cup!.status, 'pending', 'the same name in another project');
  const other = proof.items.find((i) => i.config !== 'ukiyo.json')!;
  reviewProof(config, String(proof.id), { numbers: [String(other.n)], status: 'rejected', note: 'too pink' });
  assert.equal(readMeta(nested.config, nested.manifest[0]!).assets.cup!.note, 'too pink');

  // 5
  assert.deepEqual(parseNumbers(['1,3', '5-7'], 8), [1, 3, 5, 6, 7]);
  assert.deepEqual(parseNumbers(['all'], 3), [1, 2, 3]);
  for (const bad of ['0', '9', '3-1', 'x', '1-9', '-1']) assert.throws(() => parseNumbers([bad], 8), /not a number of this proof/, bad);
  assert.throws(() => reviewProof(config, '../1', { numbers: ['1'], status: 'approved' }), /No proof/);
  assert.equal((await makeProof([main], { groups: ['other'] })).proof, undefined, 'nothing ready in the group');
  assert.deepEqual((await makeProof([main], { status: 'approved', only: ['art'] })).proof!.items.map((i) => i.target), ['cup']);
  const few = await makeProof([main], { only: ['art'], limit: 1 });
  assert.ok(few.proof!.items.length >= 1 && few.hidden > 0, 'the limit leaves numbers out');
  assert.equal(new Set(few.proof!.items.map((i) => i.target)).size, 1, 'a target is not divided');
  assert.equal((await makeProof([main], { targets: ['cup'], only: ['art'] })).proof!.items.length, 1, 'a named target shows its approved art');
  await assert.rejects(makeProof([main], { targets: ['nope'] }), /Unknown target/);
  await assert.rejects(makeProof([main], { groups: ['nope'] }), /Unknown group/);
  for (let i = 0; i < 9; i += 1) await makeProof([main], { targets: ['cup'], only: ['wind'] });
  assert.equal(fs.readdirSync(proofsDir(config)).filter((n) => n !== '.gitignore').length, 10, 'old proofs are removed');
  assert.equal(fitText('abcdefghijklmnop', 40, 14).at(-1), '…');
  assert.equal(wrapText('one two three four five six', 50, 14, 2).length, 2);

  // 6, 7, 8
  const latest = (await makeProof([main], { targets: ['fruit'], only: ['art'] })).proof!;
  const some = run('approve', '--proof', String(latest.id), 'all', '--except', '2');
  assert.equal(some.status, 0, some.stderr);
  assert.deepEqual([statusOf('fruit', 'apple'), statusOf('fruit', 'pear')], ['approved', 'pending']);
  const ok = (...args: string[]) => {
    const result = run(...args);
    assert.equal(result.status, 0, `${args.join(' ')}: ${result.stdout}${result.stderr}`);
  };
  const no = (pattern: RegExp, ...args: string[]) => {
    const result = run(...args);
    assert.equal(result.status, 1, args.join(' '));
    assert.match(result.stderr, pattern);
  };
  ok('approve', 'fruit', 'pear');
  ok('approve', 'walk');
  ok('approve', 'hat');
  ok('approve', 'cup', '--wind', 'none', '--light', 'none');
  assert.deepEqual([meta('cup').assets.cup!.effects!.wind, meta('cup').assets.cup!.effects!.light, meta('cup').assets.cup!.effects!.source], ['none', 'none', 'hand']);
  no(/No wind material "cup"/, 'approve', 'cup', '--wind', 'cup');
  ok('approve', 'cup', '--wind', 'paper');
  assert.deepEqual(meta('cup').assets.cup!.effects!.wind, ['paper']);
  ok('reset', 'cup', '--lights');
  assert.deepEqual([meta('cup').assets.cup!.lightReview?.status, statusOf('cup')], ['pending', 'approved']);
  ok('reject', 'cup-split', '--plan', '--note', 'wrong joint');
  assert.deepEqual([meta('cup-split').plan?.status, meta('cup-split').plan?.note], ['rejected', 'wrong joint']);
  no(/no final/, 'approve', 'late');
  no(/no part plan/, 'approve', 'cup', '--plan');
  no(/no light points/, 'approve', 'fruit', '--lights');
  no(/needs --proof/, 'approve', 'cup', '--except', '1');
  no(/Give a target/, 'approve');
  const plan = () => JSON.parse(run('status', '--json').stdout).find((r: { target: string }) => r.target === 'cup-split').plan;
  assert.equal(plan(), 'rejected');
  const table = run('status').stdout;
  assert.match(table, /also open: plan rejected/);
  assert.match(table, /a <warning> that has & in it/, 'a warning fits in 80 columns');
  fs.writeFileSync(path.join(root, 'bad.png'), 'not an image');
  edit('fruit', (m) => void (m.references = [{ n: 1, path: 'bad.png', role: 'style', source: 'anchor' }] as unknown as TargetMeta['references']));
  assert.ok((await makeProof([main], { targets: ['fruit'], details: true })).proof!.files.some((f) => f.startsWith('details-')), 'an unreadable reference does not stop the proof');
  fs.rmSync(path.join(config.outDir, 'late'), { recursive: true, force: true });
  fs.mkdirSync(path.join(config.outDir, 'late'), { recursive: true });
  await sharp({ create: { width: 64, height: 64, channels: 4, background: '#00ff00' } }).png().toFile(path.join(config.outDir, 'late/raw.png'));
  edit('late', (m) => void (m.assets.late!.sourceBox = { x: 8, y: 8, width: 40, height: 40 }));
  const early = (await makeProof([main], { targets: ['late'] })).proof!;
  assert.deepEqual([early.items.length, early.files], [0, ['details-late.png']], 'the cut boxes show before final');
  const pear = stagePath(config, 'fruit', 'final', 'pear');
  const failed = run('redo', 'late', '../../fruit/final/pear');
  assert.equal(failed.status, 1, `a failed command exits 1: ${failed.stdout}${failed.stderr}`);
  assert.match(failed.stdout, /Finished with errors/);
  assert.ok(fs.existsSync(pear), 'a path as the asset removes nothing');
  assert.equal(run('sheet', 'fruit').status, 0, 'a command with no error exits 0');
  assert.equal(run('review').status, 1, 'the removed command');
  await draw(main, 'late', 'late', '#777777');
  ok('approve', 'late');
  assert.equal(run('status').status, 1, 'a rejected plan fails the gate');
  ok('approve', 'cup-split', '--plan');
  assert.equal(run('status').status, 0, 'light points do not stop the gate');

  fs.rmSync(path.join(config.outDir, 'late/approved'), { recursive: true, force: true });
  edit('late', (m) => void delete m.assets.late!.approved);
  ok('reject', 'late', '--note', 'too grey');
  assert.ok(fs.existsSync(approvedPath(config, 'late', 'final', 'late')), 'the approved art has a copy');
}

check()
  .then(() => console.log('proof: all checks passed'))
  .finally(() => fs.rmSync(root, { recursive: true, force: true }))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
