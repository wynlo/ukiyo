/**
 * Checks of `ukiyo prune` on a small project in a temp folder. Run with
 * `npm run check:prune`.
 *
 * 1. A folder with no manifest entry is an orphan.
 * 2. A file in cut/, final/ or registered/ that is not an output is stale.
 * 3. raw.png, frames/, meta.json and plan-labels.json are never listed.
 * 4. `intermediates` adds sheet.png, sheet.html, plan-grid.png and registered/.
 * 5. Archiving moves the files, writes archive.json and removes empty stage folders.
 * 6. Archiving into a folder that is not empty fails.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import { loadManifest } from '../src/manifest.js';
import { archiveEntries, defaultArchiveDir, findPrunable } from '../src/prune.js';
import { renderStyle, starterStyle } from '../src/style.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ukiyo-prune-check-'));
process.env.UKIYO_CACHE = path.join(root, '.cache');

const touch = (rel: string, body = 'x') => {
  const file = path.join(root, 'art/generated', rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
};

const manifest = [
  // `game` is the old name of `group`. A manifest with it must load.
  { target: 'lamp', kind: 'item', compose: 'single', game: 'g', subject: 'a lamp' },
  { target: 'fruit', kind: 'item', compose: 'sheet', group: 'g', subject: 'fruit', assets: ['apple', 'pear'] },
];

fs.mkdirSync(path.join(root, 'art'), { recursive: true });
fs.writeFileSync(path.join(root, 'art/style.md'), renderStyle(starterStyle));
fs.writeFileSync(path.join(root, 'art/manifest.json'), JSON.stringify(manifest, null, 2));
fs.writeFileSync(
  path.join(root, 'ukiyo.json'),
  JSON.stringify({ project: { name: 'prune check' }, provider: { name: 'manual' }, kinds: { item: { height: 1, anchor: 'bottom-center' } } }, null, 2),
);
const config = loadConfig(path.join(root, 'ukiyo.json'));
const m = loadManifest(config.manifestPath);

// Kept: outputs and sources.
for (const rel of ['lamp/raw.png', 'lamp/meta.json', 'lamp/cut/lamp.png', 'lamp/final/lamp.png', 'lamp/frames/old.png', 'lamp/plan-labels.json', 'fruit/raw.png', 'fruit/cut/apple.png', 'fruit/final/apple.png', 'fruit/final/pear.png']) touch(rel);
// Stale and orphan.
for (const rel of ['fruit/cut/banana.png', 'fruit/final/banana.png', 'lamp/registered/ghost.png', 'gone/raw.png', 'gone/final/gone.png']) touch(rel);
// Intermediates.
for (const rel of ['lamp/sheet.png', 'lamp/sheet.html', 'fruit/plan-grid.png', 'fruit/registered/apple.png']) touch(rel);
touch('fruit/final/.DS_Store');

const paths = (entries: ReturnType<typeof findPrunable>) => entries.map((e) => `${e.reason} ${e.path}`).sort();

// ---- 1-3
assert.deepEqual(paths(findPrunable(config, m)), [
  'orphan gone',
  'stale fruit/cut/banana.png',
  'stale fruit/final/banana.png',
  'stale lamp/registered/ghost.png',
]);

// ---- 4
const all = findPrunable(config, m, { intermediates: true });
assert.deepEqual(paths(all), [
  'intermediate fruit/plan-grid.png',
  'intermediate fruit/registered',
  'intermediate lamp/registered',
  'intermediate lamp/sheet.html',
  'intermediate lamp/sheet.png',
  'orphan gone',
  'stale fruit/cut/banana.png',
  'stale fruit/final/banana.png',
]);
assert.equal(all.find((e) => e.path === 'gone')!.bytes, 2, 'an orphan counts every file in it');

// ---- 5
const archive = defaultArchiveDir(config);
assert.ok(archive.startsWith(path.join(root, '.cache', 'archive')), 'the archive is under UKIYO_CACHE');
archiveEntries(config, all, archive);
const out = (rel: string) => fs.existsSync(path.join(config.outDir, rel));
assert.ok(!out('gone') && !out('fruit/cut/banana.png') && !out('lamp/sheet.png'), 'listed files are moved');
assert.ok(!out('lamp/registered') && !out('fruit/registered'), 'moved folders are gone');
assert.ok(out('lamp/raw.png') && out('lamp/frames/old.png') && out('lamp/plan-labels.json') && out('fruit/final/pear.png'), 'kept files stay');
assert.ok(fs.existsSync(path.join(archive, 'gone/final/gone.png')), 'an orphan keeps its layout in the archive');
assert.ok(fs.existsSync(path.join(archive, 'fruit/final/banana.png')), 'a stale file keeps its path in the archive');
const record = JSON.parse(fs.readFileSync(path.join(archive, 'archive.json'), 'utf8')) as { entries: unknown[]; project: string };
assert.equal(record.entries.length, all.length);
assert.equal(record.project, 'prune check');
assert.deepEqual(findPrunable(config, m, { intermediates: true }), [], 'nothing is left to prune');

// Empty stage folders are removed.
touch('lamp/cut/old.png');
archiveEntries(config, findPrunable(config, m), path.join(root, 'second'));
assert.ok(out('lamp/cut'), 'a stage folder with files stays');
touch('fruit/registered/x.png');
archiveEntries(config, findPrunable(config, m), path.join(root, 'third'));
assert.ok(!out('fruit/registered'), 'an empty stage folder is removed');

// ---- 6
touch('gone2/raw.png');
assert.throws(() => archiveEntries(config, findPrunable(config, m), path.join(root, 'second')), /not empty/);
assert.ok(out('gone2/raw.png'), 'nothing moves when the archive folder is not empty');

fs.rmSync(root, { recursive: true, force: true });
console.log('prune checks passed');
