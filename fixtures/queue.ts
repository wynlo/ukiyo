/**
 * Checks of the generation queue (`src/queue/`) on a small project in a temp
 * folder, with a fake provider and a fake clock. No image API is called, and
 * no run is left behind. Run with `npm run check:queue`.
 *
 * 1. `queue add` refuses work that cannot run, and replaces a queued entry.
 * 2. Parallel `queue add` processes lose no entry.
 * 3. One run at a time. A lock of a process that is gone is taken, and its
 *    entry runs again.
 * 4. A quota limit is not a failure: the run waits for the reset, and does
 *    not draw the finished images of the entry again.
 * 5. A failed entry does not stop the queue. Three in sequence stop the run.
 * 6. A removed target is stale, a changed manifest entry runs, and an entry
 *    without its input waits.
 * 7. Art from the queue is pending.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { loadConfig } from '../src/config.js';
import { limiterDir } from '../src/limiter.js';
import { loadManifest } from '../src/manifest.js';
import { readMeta } from '../src/meta.js';
import { createPipeline } from '../src/pipeline.js';
import { RateLimitError } from '../src/providers/index.js';
import type { ImageProvider } from '../src/providers/types.js';
import { runState, runQueue } from '../src/queue/run.js';
import { addEntries, needsCut, queuePaths, readQueue, removeEntries, retryEntries } from '../src/queue/store.js';
import { renderStyle, starterStyle } from '../src/style.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ukiyo-queue-check-'));
process.env.UKIYO_CACHE = path.join(root, '.cache');
process.env.UKIYO_BY = 'check';

/** A provider that draws one square on chroma green. */
let calls = 0;
/** Call numbers that meet the quota limit. */
let limitOn: number[] = [];
let slowMs = 0;
const prompts: string[] = [];
const fake: ImageProvider = {
  name: 'fake',
  async generate(prompt) {
    calls += 1;
    prompts.push(prompt);
    if (limitOn.includes(calls)) throw new RateLimitError('fake image limit reached.', { scope: 'image', resetsAt: Date.now() + 60 * 60 * 1000 });
    if (prompt.includes('bad')) throw new Error('fake provider cannot draw this');
    if (slowMs) await new Promise((resolve) => setTimeout(resolve, slowMs));
    const file = path.join(root, `.made-${calls}.png`);
    await sharp({ create: { width: 512, height: 512, channels: 4, background: '#00FF00' } })
      .composite([{ input: await sharp({ create: { width: 200, height: 200, channels: 4, background: '#D03030' } }).png().toBuffer(), left: 156, top: 156 }])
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
};

const manifestPath = path.join(root, 'art/manifest.json');
const writeManifest = (entries: object[]) => fs.writeFileSync(manifestPath, JSON.stringify(entries, null, 2));
const single = (target: string, subject = `${target} art`) => ({ target, kind: 'item', compose: 'single', group: 'g', subject, background: '#00FF00' });
const project = () => {
  const config = loadConfig(path.join(root, 'ukiyo.json'));
  return { config, manifest: loadManifest(manifestPath) };
};

/** A clock that `sleep` moves on. A sleep also ends the quota pause, as the real reset does. */
let offset = 0;
const sleeps: number[] = [];
const run = (extra: Parameters<typeof runQueue>[1] = {}) =>
  runQueue(path.join(root, 'ukiyo.json'), {
    provider: fake,
    signals: false,
    log: (line) => process.env.DEBUG && console.log(line),
    now: () => Date.now() + offset,
    sleep: async (ms) => {
      sleeps.push(ms);
      offset += ms;
      for (const name of fs.readdirSync(limiterDir())) if (name.startsWith('pause-')) fs.rmSync(path.join(limiterDir(), name));
    },
    ...extra,
  });

const entries = () => readQueue(project().config).entries;
const entryOf = (target: string) => entries().find((e) => e.target === target);
const clear = async () => {
  await removeEntries(project().config, [], true);
  await removeEntries(project().config, entries().map((e) => e.id));
  assert.equal(entries().length, 0, 'the queue is empty between checks');
  calls = 0;
  limitOn = [];
  offset = 0;
  sleeps.length = 0;
};
const add = (requests: Parameters<typeof addEntries>[2]) => {
  const { config, manifest } = project();
  return addEntries(config, manifest, requests);
};

async function setup() {
  fs.mkdirSync(path.join(root, 'art'), { recursive: true });
  fs.writeFileSync(path.join(root, 'art/style.md'), renderStyle(starterStyle));
  fs.writeFileSync(
    path.join(root, 'ukiyo.json'),
    JSON.stringify({ project: { name: 'queue check' }, provider: { name: 'codex', concurrency: 1, gapMs: 0 }, cutout: { mode: 'flood', chroma: '#00FF00' }, kinds: { item: { height: 1, anchor: 'bottom-center', aspect: '1:1' } } }, null, 2),
  );
}

const baseManifest = () => [
  single('a'),
  single('b'),
  single('c'),
  single('bad1', 'bad one'),
  single('bad2', 'bad two'),
  single('bad3', 'bad three'),
  { ...single('huge'), drawn: 5000 },
  single('base'),
  { target: 'hats', kind: 'item', compose: 'layer', group: 'g', base: 'base/base', subject: 'a box', layers: [{ id: 'cap', label: 'a cap' }, { id: 'crown', label: 'a crown' }, { id: 'bow', label: 'a bow' }] },
  ...Array.from({ length: 20 }, (_, i) => single(`p${i}`)),
];

async function checkAdd() {
  const results = await add([
    { command: 'gen', target: 'a' },
    { command: 'gen', target: 'nope' },
    { command: 'gen', target: 'huge' },
    { command: 'animate', target: 'a' },
    { command: 'edit', target: 'a', asset: 'other', instruction: 'x' },
  ]);
  assert.deepEqual(results.map((r) => r.ok), [true, false, false, false, false], 'add: only work that can run is added');
  assert.match(results[1]!.line, /Unknown target/, 'add: an unknown target is named');
  assert.match(results[2]!.line, /not generated: drawn 5000/, 'add: a target below drawn x 3 gets the message of `gen`');
  assert.match(results[3]!.line, /not a strip/, 'add: animate needs a strip');
  assert.equal(entries().length, 1, 'add: one entry');
  assert.equal(entryOf('a')!.addedBy, 'check', 'add: UKIYO_BY names who added it');
  assert.ok(fs.readFileSync(path.join(queuePaths(project().config).dir, '.gitignore'), 'utf8').startsWith('*'), 'add: the queue folder ignores itself in git');

  // The same work again replaces the options and keeps the place.
  const again = await add([{ command: 'gen', target: 'a', force: true, refs: { max: 2 }, priority: 3 }]);
  assert.match(again[0]!.line, /^updated/, 'add: the same work updates the queued entry');
  assert.equal(entries().length, 1, 'add: still one entry');
  assert.deepEqual(entryOf('a')!.options, { force: true, refs: { max: 2 } }, 'add: the new options replace the old ones');
  await add([{ command: 'edit', target: 'b', asset: 'b', instruction: 'first' }]);
  const second = await add([{ command: 'edit', target: 'b', asset: 'b', instruction: 'second' }]);
  assert.match(second[0]!.line, /replaced the instruction "first"/, 'add: the replaced instruction is named');
  assert.equal(entryOf('b')!.instruction, 'second', 'add: the last instruction is kept');
  await clear();

  // A layer target whose base is not cut waits. It is not a failure, and it does not count toward the stop of the run.
  await add([{ command: 'gen', target: 'hats' }]);
  assert.equal((await run()).reason, 'only blocked entries remain', 'blocked: a layer target without the cut of its base waits');
  assert.match(entryOf('hats')!.blocked ?? '', /base\/base is not cut yet/, 'blocked: the base is named');
  assert.equal(entryOf('hats')!.attempts, 0, 'blocked: no attempt is counted');
  assert.equal(calls, 0, 'blocked: the provider is not called');
  await clear();
}

async function checkParallelAdds() {
  const run = promisify(execFile);
  const tsx = path.resolve('node_modules/.bin/tsx');
  await Promise.all(Array.from({ length: 20 }, (_, i) => run(tsx, [path.resolve('src/cli.tsx'), '-C', path.join(root, 'ukiyo.json'), 'queue', 'add', 'gen', `p${i}`], { env: process.env })));
  assert.equal(entries().length, 20, 'parallel adds: every entry is in the file');
  assert.equal(new Set(entries().map((e) => e.id)).size, 20, 'parallel adds: every id is different');
  assert.equal(runState(project().config), null, 'parallel adds: `queue add` starts no queue run');
  await clear();
}

async function checkRunLock() {
  const { config } = project();
  await add([{ command: 'gen', target: 'a' }, { command: 'gen', target: 'b', priority: 5 }]);
  slowMs = 150;
  const [one, two] = await Promise.all([run(), new Promise((resolve) => setTimeout(resolve, 50)).then(() => run())]);
  slowMs = 0;
  assert.equal(one.reason, 'the queue is empty', 'run lock: the first run does the queue');
  assert.match((two as Awaited<ReturnType<typeof run>>).reason, /the queue runs already \(pid \d+\)/, 'run lock: a second run does not start');
  assert.equal(calls, 2, 'run lock: each entry is generated once');
  assert.ok(entryOf('b')!.startedAt! <= entryOf('a')!.startedAt!, 'order: the higher priority runs first');
  assert.equal(fs.existsSync(queuePaths(config).runLock), false, 'run lock: freed at the end');
  assert.deepEqual(needsCut(config, project().manifest, readQueue(config)).sort(), ['a', 'b'], 'status: the new art is listed as not cut');
  // 7. The review gate: art from the queue is pending.
  assert.deepEqual(Object.values(readMeta(config, project().manifest.find((t) => t.target === 'a')!).assets).map((asset) => asset.status), ['pending'], 'gate: art from the queue is pending');
  await clear();

  // A run that is gone: its lock is taken, and its entry runs again.
  await add([{ command: 'gen', target: 'c' }]);
  const paths = queuePaths(config);
  const file = JSON.parse(fs.readFileSync(paths.file, 'utf8')) as { entries: { status: string }[] };
  file.entries[0]!.status = 'running';
  fs.writeFileSync(paths.file, JSON.stringify(file));
  fs.writeFileSync(paths.runLock, JSON.stringify({ pid: 2 ** 22 + 12345, token: 'gone', startedAt: new Date().toISOString(), state: 'running' }));
  assert.equal(runState(config), null, 'stale lock: a run whose process is gone is not active');
  assert.equal((await run()).code, 0, 'stale lock: the next run starts');
  assert.equal(entryOf('c')!.status, 'done', 'stale lock: the entry of the run that stopped is done');
  await clear();
}

async function checkLimit() {
  const { config, manifest } = project();
  // The base of the layers: generated and cut outside the queue.
  const pipe = createPipeline(config, manifest, () => {}, fake);
  await pipe.gen(['base']);
  await pipe.cut(['base']);
  calls = 0;

  // Three layers, three calls. The second call meets the limit.
  await add([{ command: 'gen', target: 'hats', force: true }, { command: 'gen', target: 'a', force: true }]);
  limitOn = [2];
  assert.equal((await run({ wait: false })).code, 0, 'limit: --no-wait exits at the limit');
  assert.equal(entryOf('hats')!.status, 'queued', 'limit: the entry stays queued');
  assert.equal(entryOf('hats')!.attempts, 0, 'limit: a limit is not an attempt');
  assert.equal(calls, 2, 'limit: the run stops at the limit');
  assert.equal((await run({ wait: false })).code, 0, 'limit: a second run during the pause exits');
  assert.equal(calls, 2, 'limit: no call starts during the pause');
  assert.ok(entryOf('hats')!.startedAt, 'limit: the entry records its first start');

  const result = await run();
  assert.equal(result.reason, 'the queue is empty', 'limit: the run goes on after the reset');
  assert.ok(sleeps.length > 0 && sleeps.every((ms) => ms <= 60000), 'limit: the run sleeps in steps of a minute at most');
  assert.ok(offset >= 50 * 60 * 1000, 'limit: the run waits for the reset time');
  assert.equal(entryOf('hats')!.status, 'done', 'limit: the entry is done after the reset');
  // cap (call 1), crown (call 2: limit), then crown and bow, then the single `a`: 5 calls. Without `forceSince`, cap is drawn again: 6.
  assert.equal(calls, 5, 'limit: an image from before the limit is not drawn again');
  assert.match(entryOf('hats')!.note ?? '', /frames\/cap\.png exists/, 'limit: the finished layer is skipped');
  assert.equal(entryOf('a')!.status, 'done', 'limit: the next entry runs after the reset');
  assert.equal(fs.existsSync(queuePaths(config).runLock), false, 'limit: the lock is freed');
  await clear();
}

/** The same work added again after an interrupted run is new work: nothing of the first run is kept. */
async function checkAddAgain() {
  await add([{ command: 'gen', target: 'hats', force: true }]);
  limitOn = [2];
  await run({ wait: false });
  assert.ok(entryOf('hats')!.startedAt, 'add again: the entry was started');
  const again = await add([{ command: 'gen', target: 'hats', force: true }]);
  assert.match(again[0]!.line, /^updated/, 'add again: the queued entry is updated');
  assert.equal(entryOf('hats')!.startedAt, undefined, 'add again: the first start is dropped');
  calls = 0;
  limitOn = [];
  await run();
  assert.equal(calls, 3, 'add again: every layer is drawn again');
  await clear();
}

async function checkFailures() {
  await add([{ command: 'gen', target: 'bad1' }, { command: 'gen', target: 'a', force: true }]);
  assert.equal((await run()).code, 0, 'failure: one bad entry does not stop the queue');
  assert.equal(entryOf('bad1')!.status, 'failed', 'failure: the entry is failed');
  assert.equal(entryOf('bad1')!.attempts, 2, 'failure: after one retry');
  assert.match(entryOf('bad1')!.error ?? '', /cannot draw this/, 'failure: the error is kept');
  assert.equal(entryOf('a')!.status, 'done', 'failure: the next entry is done');

  const retried = await retryEntries(project().config, project().manifest, ['bad1']);
  assert.match(retried[0]!, /^queued/, 'retry: a failed entry is queued again');
  assert.equal(entryOf('bad1')!.attempts, 0, 'retry: the attempts start again');
  await clear();

  // Three in sequence: the cause is not the entry. The run stops and the last one stays queued.
  await add([{ command: 'gen', target: 'bad1' }, { command: 'gen', target: 'bad2' }, { command: 'gen', target: 'bad3' }, { command: 'gen', target: 'b', force: true }]);
  const stopped = await run();
  assert.equal(stopped.code, 1, 'failure: three failed entries in sequence stop the run');
  assert.deepEqual(['bad1', 'bad2', 'bad3', 'b'].map((name) => entryOf(name)!.status), ['failed', 'failed', 'queued', 'queued'], 'failure: the third entry and the rest stay queued');
  await clear();
}

async function checkManifest() {
  await add([{ command: 'gen', target: 'a', force: true }, { command: 'gen', target: 'b', force: true }, { command: 'edit', target: 'c', asset: 'c', instruction: 'make it blue' }]);
  // Another session edits the manifest: `a` gets another subject and `b` is removed.
  writeManifest(baseManifest().filter((t) => t.target !== 'b').map((t) => (t.target === 'a' ? single('a', 'another a') : t)));
  const result = await run();
  assert.equal(result.reason, 'only blocked entries remain', 'manifest: the run exits when only blocked entries remain');
  assert.equal(entryOf('a')!.status, 'done', 'manifest: a changed entry runs');
  assert.equal(entryOf('a')!.manifestChanged, true, 'manifest: the change is recorded');
  assert.equal(entryOf('b')!.status, 'stale', 'manifest: a removed target is stale');
  assert.equal(entryOf('c')!.status, 'queued', 'blocked: an edit without its cut waits');
  assert.match(entryOf('c')!.blocked ?? '', /cut\/c\.png missing/, 'blocked: the missing input is named');
  assert.equal(calls, 1, 'manifest: only the entry that can run calls the provider');

  // The input arrives: the entry runs.
  writeManifest(baseManifest());
  const { config, manifest } = project();
  const pipe = createPipeline(config, manifest, () => {}, fake);
  await pipe.gen(['c']);
  await pipe.cut(['c']);
  assert.equal((await run()).reason, 'the queue is empty', 'blocked: the entry runs when its input is there');
  assert.equal(entryOf('c')!.status, 'done', 'blocked: the edit is done');
  assert.equal(entryOf('c')!.blocked, undefined, 'blocked: the mark is removed');
  await clear();
}

/** Two `ukiyo.json` files with one manifest have one queue. Each entry runs with the file it was added with. */
async function checkSharedManifest() {
  const sub = path.join(root, 'apps/sub');
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(
    path.join(sub, 'ukiyo.json'),
    JSON.stringify({ project: { name: 'sub game', description: 'SUBGAME-MARK' }, manifest: '../../art/manifest.json', out: '../../art/generated', style: { file: '../../art/style.md' }, provider: { name: 'codex', concurrency: 1, gapMs: 0 }, cutout: { mode: 'flood', chroma: '#00FF00' }, kinds: { item: { height: 1, anchor: 'bottom-center', aspect: '1:1' } } }, null, 2),
  );
  const other = loadConfig(path.join(sub, 'ukiyo.json'));
  assert.equal(queuePaths(other).dir, queuePaths(project().config).dir, 'shared manifest: one queue folder');
  await addEntries(other, loadManifest(other.manifestPath), [{ command: 'gen', target: 'a', force: true }]);
  await add([{ command: 'gen', target: 'b', force: true }]);
  assert.equal(entryOf('a')!.config, path.join('..', 'apps', 'sub', 'ukiyo.json'), 'shared manifest: the entry records its ukiyo.json');
  prompts.length = 0;
  assert.equal((await run()).reason, 'the queue is empty', 'shared manifest: one run does both');
  assert.ok(prompts[0]!.includes('SUBGAME-MARK'), 'shared manifest: the entry runs with its own ukiyo.json');
  assert.ok(!prompts[1]!.includes('SUBGAME-MARK'), 'shared manifest: the other entry runs with the other one');
  await clear();
}

async function main() {
  await setup();
  writeManifest(baseManifest());
  await checkAdd();
  await checkParallelAdds();
  await checkRunLock();
  await checkLimit();
  await checkAddAgain();
  await checkFailures();
  await checkManifest();
  await checkSharedManifest();
  console.log('queue checks passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
