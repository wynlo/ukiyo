/**
 * Checks of `ukiyo bridge` (`src/bridge/`), the process the desktop app talks
 * to. The check starts a real bridge process on a small project in a temp
 * folder and sends it requests. No image API is called and no queue run
 * starts. Run with `npm run check:bridge`.
 *
 * 1. The project list: add, list, remove. A path outside the list is refused.
 * 2. A snapshot holds the targets, the queue and the counts.
 * 3. A job (`cut`, `final`) sends its events and its exit. Flags that get art
 *    past a check are refused.
 * 4. The queue: add, priority, remove.
 * 5. Review: approve, and a reject needs a note.
 * 6. A change on disk sends a `changed` event.
 * 7. A bad request gets an error, and the bridge goes on.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { renderStyle, starterStyle } from '../src/style.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ukiyo-bridge-check-'));
const configPath = path.join(root, 'ukiyo.json');
const env = { ...process.env, UKIYO_HOME: path.join(root, '.home'), UKIYO_CACHE: path.join(root, '.cache'), UKIYO_BY: 'check' };

type Message = { id?: number; ok?: boolean; result?: any; error?: string; event?: string; data?: any };

const child = spawn(process.execPath, [path.join(repo, 'node_modules/tsx/dist/cli.mjs'), path.join(repo, 'src/cli.tsx'), 'bridge'], { cwd: root, env, stdio: ['pipe', 'pipe', 'inherit'] });
const waiting = new Map<number, (message: Message) => void>();
const events: Message[] = [];
const eventWaits: { match: (message: Message) => boolean; resolve: (message: Message) => void }[] = [];
readline.createInterface({ input: child.stdout }).on('line', (line) => {
  const message = JSON.parse(line) as Message;
  if (message.event) {
    events.push(message);
    for (const wait of [...eventWaits]) {
      if (!wait.match(message)) continue;
      eventWaits.splice(eventWaits.indexOf(wait), 1);
      wait.resolve(message);
    }
  } else if (typeof message.id === 'number') waiting.get(message.id)?.(message);
});

let nextId = 0;
const send = (method: string, params: object = {}): Promise<Message> =>
  new Promise((resolve) => {
    const id = (nextId += 1);
    waiting.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
  });
const call = async (method: string, params: object = {}): Promise<any> => {
  const message = await send(method, params);
  assert.ok(message.ok, `${method}: ${message.error}`);
  return message.result;
};
const refused = async (method: string, params: object, pattern: RegExp, what: string) => {
  const message = await send(method, params);
  assert.equal(message.ok, false, `${what}: refused`);
  assert.match(message.error ?? '', pattern, what);
};
const event = (match: (message: Message) => boolean, what: string, ms = 20000): Promise<Message> => {
  const seen = events.find(match);
  if (seen) return Promise.resolve(seen);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no event: ${what}`)), ms);
    eventWaits.push({ match, resolve: (message) => (clearTimeout(timer), resolve(message)) });
  });
};

async function setup() {
  fs.mkdirSync(path.join(root, 'art/generated/a'), { recursive: true });
  fs.writeFileSync(path.join(root, 'art/style.md'), renderStyle(starterStyle));
  fs.writeFileSync(path.join(root, 'ukiyo.json'), JSON.stringify({ project: { name: 'bridge check' }, provider: { name: 'codex', concurrency: 1, gapMs: 0 }, cutout: { mode: 'flood', chroma: '#00FF00' }, kinds: { item: { height: 1, anchor: 'bottom-center', aspect: '1:1' } } }, null, 2));
  const single = (target: string) => ({ target, kind: 'item', compose: 'single', group: 'g', subject: `${target} art`, background: '#00FF00' });
  fs.writeFileSync(path.join(root, 'art/manifest.json'), JSON.stringify([single('a'), single('b')], null, 2));
  // The generated image of `a`: a square on chroma green. `cut` and `final` need no provider.
  await sharp({ create: { width: 512, height: 512, channels: 4, background: '#00FF00' } })
    .composite([{ input: await sharp({ create: { width: 200, height: 200, channels: 4, background: '#D03030' } }).png().toBuffer(), left: 156, top: 156 }])
    .png()
    .toFile(path.join(root, 'art/generated/a/raw.png'));
}

async function main() {
  await setup();

  // 1. The project list.
  const hello = await call('hello');
  assert.equal(hello.protocol, 1, 'hello gives the protocol version');
  await refused('project.snapshot', { config: configPath }, /not in the project list/, 'a project that is not listed');
  await refused('projects.add', { path: path.join(root, 'nowhere') }, /No ukiyo\.json/, 'a folder with no ukiyo.json');
  const added = await call('projects.add', { path: root });
  assert.deepEqual(added.added, [configPath], 'projects.add takes a folder');
  const groups = await call('projects.list');
  assert.equal(groups.length, 1, 'one manifest, one group');
  assert.equal(groups[0].projects[0].name, 'bridge check', 'the list has the project name');
  assert.ok(fs.existsSync(path.join(root, '.home/projects.json')), 'the list is in UKIYO_HOME');

  // 2. A snapshot.
  const first = await call('project.snapshot', { config: configPath });
  assert.deepEqual(first.targets.map((t: any) => t.target), ['a', 'b'], 'the snapshot has every target');
  assert.equal(first.targets[0].status.raw, 'done', 'the snapshot has the state of each step');
  assert.equal(first.queue.entries.length, 0, 'the queue is empty');

  // 3. Jobs.
  await refused('job.start', { config: configPath, command: 'final', args: ['a', '--no-gates'] }, /not available/, 'a flag that gets art past a check');
  await refused('job.start', { config: configPath, command: 'queue', args: [] }, /command/, 'a command that is not a job');
  await refused('job.start', { config: configPath, command: 'cut', args: ['-C', '/tmp/x'] }, /project of its request/, 'a job in another project');
  await refused('job.start', { config: configPath, command: 'cut', args: ['-C/tmp/x/ukiyo.json'] }, /project of its request/, 'the config flag joined to its value');
  for (const command of ['cut', 'final']) {
    const job = await call('job.start', { config: configPath, command, args: ['a'] });
    const exit = await event((m) => m.event === 'job.exit' && m.data.id === job.id, `${command} exits`, 60000);
    assert.equal(exit.data.state, 'done', `${command} ends with code 0: ${JSON.stringify(events.filter((m) => m.data?.id === job.id).slice(-3))}`);
    assert.ok(events.some((m) => m.event === 'job.event' && m.data.id === job.id && m.data.event.type === 'done' && m.data.event.target === 'a'), `${command} sends its events`);
  }
  assert.ok(fs.existsSync(path.join(root, 'art/generated/a/final/a.png')), 'the jobs wrote the final');
  const jobs = await call('job.list');
  assert.equal(jobs.length, 2, 'job.list has both jobs');

  // 6. The jobs changed art on disk.
  await event((m) => m.event === 'changed' && m.data.what === 'art', 'changed art');

  // 4. The queue. `queue.add` adds entries only, so no provider call.
  const queued = await call('queue.add', { config: configPath, entries: [{ command: 'gen', target: 'b' }, { command: 'gen', target: 'a' }], session: 'local_check' });
  assert.equal(queued.results[0].ok, true, 'queue.add adds an entry');
  assert.equal(queued.results[1].ok, false, 'queue.add gives the refusal of an entry that cannot run');
  await event((m) => m.event === 'changed' && m.data.what === 'queue', 'changed queue');
  let snapshot = await call('project.snapshot', { config: configPath });
  assert.equal(snapshot.queue.run, null, 'queue.add starts no queue run');
  const entry = snapshot.queue.entries[0];
  assert.equal(entry.target, 'b');
  assert.equal(entry.addedBy, 'ukiyo app', 'an entry from the app says so');
  assert.equal(entry.session, 'local_check', 'an entry keeps its session');
  await call('queue.priority', { config: configPath, id: entry.id, priority: 5 });
  await refused('queue.priority', { config: configPath, id: 'q-none', priority: 1 }, /No queued entry/, 'an entry that does not exist');
  snapshot = await call('project.snapshot', { config: configPath });
  assert.equal(snapshot.queue.entries[0].priority, 5, 'queue.priority changes the entry');
  await call('queue.remove', { config: configPath, keys: [entry.id] });
  assert.equal((await call('project.snapshot', { config: configPath })).queue.entries.length, 0, 'queue.remove removes the entry');

  // A `gen` that a session runs with no queue entry writes `direct-<pid>.json`. The pid of this check is alive.
  const directFile = (pid: number) => path.join(snapshot.queue.dir, `direct-${pid}.json`);
  fs.writeFileSync(directFile(process.pid), JSON.stringify({ pid: process.pid, command: 'gen', targets: ['b'], startedAt: new Date().toISOString() }));
  fs.writeFileSync(directFile(1e9), JSON.stringify({ pid: 1e9, command: 'edit', targets: ['a'], startedAt: new Date().toISOString() }));
  await event((m) => m.event === 'changed' && m.data.what === 'queue', 'changed queue for a direct run');
  const direct = (await call('project.snapshot', { config: configPath })).queue.direct;
  assert.deepEqual(direct.map((run: { command: string; targets: string[] }) => [run.command, run.targets]), [['gen', ['b']]], 'the snapshot lists the direct run of a live process only');
  assert.equal(fs.existsSync(directFile(1e9)), false, 'the record of a process that is gone is removed');
  fs.rmSync(directFile(process.pid));

  // 5. Review.
  assert.equal(snapshot.targets[0].status.review.pending, 1, 'new art is pending');
  await refused('review.assets', { config: configPath, target: 'a', status: 'rejected' }, /needs a note/, 'a reject with no note');
  await refused('review.assets', { config: configPath, target: 'b', status: 'approved' }, /no final/, 'an approve of art with no final');
  const open = await call('review.items', { config: configPath });
  assert.deepEqual(open.items.map((item: { target: string; kind: string; status: string }) => [item.target, item.kind, item.status]), [['a', 'art', 'pending']], 'review.items lists the pending art');
  assert.equal(open.items[0].files.length, 1, 'a review item has its final');
  const stage = await call('target.scene', { config: configPath, target: 'a' });
  assert.equal(stage.mode, 'frames', 'a single target shows as frames');
  assert.equal(stage.frames.length, 1, 'the stage has the final of the target');
  assert.ok(/^#[0-9a-f]{6}$/i.test(stage.background), 'the stage has a background colour');
  const png = await call('stage.export', { config: configPath, target: 'a', format: 'png' });
  assert.ok(png.name === 'a.png' && png.mime === 'image/png' && png.width > 0, 'stage.export gives the final as a PNG');
  assert.deepEqual([...Buffer.from(png.base64, 'base64').subarray(1, 4)], [0x50, 0x4e, 0x47], 'the export is a PNG file');
  const flat = await call('stage.export', { config: configPath, target: 'a', format: 'png', background: '#102030' });
  assert.equal(flat.width, png.width, 'an export on a colour keeps the size of the art');
  await assert.rejects(call('stage.export', { config: configPath, target: 'a', format: 'gif' }), /not a strip/, 'art that does not move has no GIF');
  await call('review.assets', { config: configPath, target: 'a', status: 'approved' });
  assert.equal((await call('review.items', { config: configPath })).items.length, 0, 'approved art is not in the pending list');
  snapshot = await call('project.snapshot', { config: configPath });
  assert.equal(snapshot.targets[0].status.review.approved, 1, 'review.assets approves');
  assert.equal(snapshot.counts.approved, 1, 'the counts follow');
  const detail = await call('target.detail', { config: configPath, target: 'a' });
  assert.ok(detail.assets[0].final.endsWith('final/a.png') && detail.assets[0].approved, 'target.detail has the files of each asset');

  // 7. Bad requests.
  await refused('nothing.here', {}, /Unknown method/, 'an unknown method');
  await refused('project.snapshot', { config: configPath, extra: 1 }, /project\.snapshot/, 'an unknown parameter');
  child.stdin.write('not json\n');
  assert.equal((await call('hello')).protocol, 1, 'the bridge goes on after a line that is not JSON');

  // 1. Remove.
  assert.equal((await call('projects.remove', { config: configPath })).removed, true, 'projects.remove');
  await refused('project.snapshot', { config: configPath }, /not in the project list/, 'a removed project');

  child.stdin.end();
  const code = await new Promise((resolve) => child.on('close', resolve));
  assert.equal(code, 0, 'the bridge exits when its input closes');
  console.log('bridge checks passed');
}

main().catch((error) => {
  console.error(error);
  child.kill();
  process.exit(1);
});
