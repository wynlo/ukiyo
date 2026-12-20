/**
 * Checks of the review server's request rules and of the exit code of a failed
 * command, on a small project in a temp folder. Run with `npm run check:review`.
 *
 * 1. The page's own requests work.
 * 2. Requests of another site are refused: another Host, another Origin, or a
 *    body that is not JSON.
 * 3. A redo with a path as the asset name removes nothing.
 * 4. The page refuses to approve art whose gate failed, and a redo keeps a backup.
 * 5. A folder or a missing file gives 404, and the server keeps running.
 * 6. The Motion window gets its page, scripts, poses and atlas, and nothing outside them.
 * 7. A command that fails exits with code 1.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { restoreTarget } from '../src/backup.js';
import { loadConfig } from '../src/config.js';
import { loadManifest } from '../src/manifest.js';
import { readMeta, stagePath, writeMeta } from '../src/meta.js';
import { startReviewServer } from '../src/review/server.js';
import { renderStyle, starterStyle } from '../src/style.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ukiyo-review-check-'));
process.env.UKIYO_CACHE = path.join(root, '.cache');
const PORT = 41877;

function send(method: string, url: string, headers: Record<string, string>, body?: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: PORT, method, path: url, headers }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function main() {
  fs.mkdirSync(path.join(root, 'art'), { recursive: true });
  fs.writeFileSync(path.join(root, 'art/style.md'), renderStyle(starterStyle));
  const manifestPath = path.join(root, 'art/manifest.json');
  const single = (target: string) => ({ target, compose: 'single', kind: 'prop', game: 'g', subject: 'a cup' });
  fs.writeFileSync(manifestPath, JSON.stringify([single('cup'), single('pot'), { target: 'cup-puppet', compose: 'puppet', kind: 'prop', game: 'g', base: 'cup/cup', subject: 'a cup', limbs: ['tail'] }]));
  const configPath = path.join(root, 'ukiyo.json');
  fs.writeFileSync(configPath, JSON.stringify({ project: { name: 'review check' }, provider: { name: 'manual' }, kinds: { prop: { height: 1, anchor: 'bottom-center' } } }));
  const config = loadConfig(configPath);
  const manifest = loadManifest(manifestPath);
  const pot = stagePath(config, 'pot', 'final', 'pot');
  for (const name of ['cup', 'pot']) {
    const file = stagePath(config, name, 'final', name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    await sharp({ create: { width: 8, height: 8, channels: 4, background: '#c33' } }).png().toFile(file);
  }
  const status = () => readMeta(config, manifest[0]!).assets.cup!.status;

  const server = await startReviewServer([{ config, manifest }], PORT);
  try {
    const json = { 'content-type': 'application/json' };
    const own = { host: `127.0.0.1:${PORT}` };
    const approve = JSON.stringify({ target: 'cup', asset: 'cup', status: 'approved' });
    assert.equal(await send('POST', '/api/status', { ...own, ...json, origin: 'https://example.com' }, approve), 403, 'another origin');
    assert.equal(await send('POST', '/api/status', { ...own, ...json, origin: 'null' }, approve), 403, 'an opaque origin');
    assert.equal(await send('POST', '/api/status', { ...own, 'content-type': 'text/plain' }, approve), 415, 'a plain-text body');
    assert.equal(await send('POST', '/api/status', { ...json, host: 'evil.example' }, approve), 403, 'another host');
    assert.equal(await send('GET', '/api/state', { host: 'evil.example' }), 403, 'the state is not readable through another host');
    assert.equal(status(), 'pending', 'no refused request changed the review');
    const redo = JSON.stringify({ target: 'cup', asset: '../../pot/final/pot', status: 'rejected', redo: true });
    assert.equal(await send('POST', '/api/status', { ...own, ...json }, redo), 400, 'a path as the asset');
    assert.ok(fs.existsSync(pot), 'the other file is still there');
    assert.equal(await send('GET', '/api/state', own), 200);
    assert.equal(await send('POST', '/api/status', { host: `localhost:${PORT}`, origin: `http://localhost:${PORT}`, ...json }, approve), 200, 'the page itself');
    assert.equal(status(), 'approved');

    const meta = readMeta(config, manifest[1]!);
    meta.gate = { at: '2026-01-01T00:00:00Z', passed: false, results: [{ name: 'gauge', command: 'gauge', code: 1, output: '' }] } as unknown as typeof meta.gate;
    writeMeta(config, meta);
    const change = (body: object) => send('POST', '/api/status', { ...own, ...json }, JSON.stringify({ target: 'pot', asset: 'pot', ...body }));
    assert.equal(await change({ status: 'approved' }), 400, 'art whose gate failed');
    assert.equal(readMeta(config, manifest[1]!).assets.pot!.status, 'pending');
    assert.equal(await change({ status: 'rejected', redo: true }), 200, 'a redo');
    assert.equal(fs.existsSync(pot), false, 'the redo removes the final');
    assert.ok(restoreTarget(config, 'pot') && fs.existsSync(pot), 'the redo kept a backup');

    for (const url of ['/p/review-check/file/pot/final', '/p/review-check/file/pot/final/gone.png', '/p/review-check/root/art', '/p/review-check/root/art/gone.png', '/app/cli.js', '/app/..%2Fpackage.json', '/app/review/server.js', '/p/review-check/atlas/..%2Fukiyo.json', '/p/review-check/atlas/..%2F..%2Fart%2Fx.png', '/p/review-check/atlas/gone.png']) {
      assert.equal(await send('GET', url, own), 404, url);
    }
    assert.equal(await send('GET', '/p/review-check/file/pot/final/pot.png', own), 200, 'a file, after the failed requests');
    for (const url of ['/motion', '/app/phaser.js', '/app/review/motion/player.js', '/app/motion/pose.js', '/api/motion?target=cup-puppet', '/api/motion?target=cup-puppet&from=atlas']) {
      assert.equal(await send('GET', url, own), 200, url);
      assert.equal(await send('GET', url, { host: 'evil.example' }), 403, `${url} through another host`);
    }
    assert.equal(await send('GET', '/api/motion?target=cup', own), 400, 'a target with one frame');
    assert.equal(await send('GET', '/api/motion?target=../cup', own), 400, 'a path as the target');
  } finally {
    server.close();
  }

  const run = (...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', path.resolve('src/cli.tsx'), '-C', configPath, ...args], { encoding: 'utf8' });
  const failed = run('final', 'cup-puppet');
  assert.equal(failed.status, 1, `a failed command exits 1: ${failed.stdout}${failed.stderr}`);
  assert.match(failed.stdout, /Finished with errors/);
  assert.equal(run('final', 'pot').status, 0, 'a command with no error exits 0');
}

main()
  .then(() => console.log('review: all checks passed'))
  .finally(() => fs.rmSync(root, { recursive: true, force: true }))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
