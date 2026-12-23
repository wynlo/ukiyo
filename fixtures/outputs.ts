/**
 * Checks of the steps between a generated image and its final, on a small
 * project in a temp folder with a fake provider. No image API is called.
 * Run with `npm run check:outputs`.
 *
 * 1. Too many boxes on a sheet with two rows merge by distance.
 * 2. `cut` takes an edit of a single, and cuts again when its source changes.
 * 3. A changed final goes back to `pending`. A rejected raw image is not cut again.
 * 4. A redo of one asset removes the image it is made from.
 * 5. A review made during a provider call is kept.
 * 6. `pack` refuses approved art exported at another scale.
 * 7. A layer follows a new base final, and a failed layer is an error.
 * 8. `names` and output names are validated.
 * 9. gpt-image-1 gets a size it accepts.
 * 10. `skill install` keeps a real folder.
 * 11. A Codex image that was made is used after a rate-limit message.
 * 12. The runner leaves the app open after a task.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { createElement } from 'react';
import sharp from 'sharp';
import { fileSha } from '../src/approved.js';
import { loadConfig } from '../src/config.js';
import { loadManifest } from '../src/manifest.js';
import { readMeta, stagePath } from '../src/meta.js';
import { coerceCount } from '../src/ops/autocrop.js';
import { createPipeline, type PipelineEvent } from '../src/pipeline.js';
import { createCodexProvider } from '../src/providers/codex.js';
import { acceptedSize } from '../src/providers/openai.js';
import type { ImageProvider } from '../src/providers/types.js';
import { installSkill, projectSkillDir } from '../src/skill.js';
import { renderStyle, starterStyle } from '../src/style.js';
import { Runner } from '../src/ui/Runner.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ukiyo-outputs-check-'));
process.env.UKIYO_CACHE = path.join(root, '.cache');

const RED = '#DB4032';
const BLUE = '#3050D0';
const PURPLE = '#9040B0';

let color = RED;
/** An extra square on the next images: a layer's new pixels. */
let hat = false;
let made = 0;
/** Runs during the next provider call. */
let during: (() => void) | null = null;
const square = (width: number, height: number, background: string) => sharp({ create: { width, height, channels: 4, background } }).png().toBuffer();

const fake: ImageProvider = {
  name: 'fake',
  async generate() {
    during?.();
    during = null;
    made += 1;
    const file = path.join(root, `.made-${made}.png`);
    await sharp({ create: { width: 512, height: 512, channels: 4, background: '#00FF00' } })
      .composite([{ input: await square(200, 200, color), left: 156, top: 156 }, ...(hat ? [{ input: await square(80, 60, '#202020'), left: 216, top: 100 }] : [])])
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
const single = (target: string) => ({ target, kind: 'item', compose: 'single', group: 'g', subject: `${target} art`, background: '#00FF00' });

function writeConfig(extra: object = {}) {
  const config = {
    project: { name: 'outputs check' },
    provider: { name: 'manual', concurrency: 1, gapMs: 0 },
    cutout: { mode: 'flood', chroma: '#00FF00' },
    kinds: { item: { height: 48, anchor: 'bottom-center', aspect: '1:1' } },
    ...extra,
  };
  fs.writeFileSync(path.join(root, 'ukiyo.json'), JSON.stringify(config, null, 2));
  return loadConfig(path.join(root, 'ukiyo.json'));
}

const events: PipelineEvent[] = [];
const errors = () => events.filter((e) => e.type === 'error').map((e) => e.message ?? '');
const pipeline = (config: ReturnType<typeof writeConfig>) => createPipeline(config, loadManifest(manifestPath), (e) => events.push(e), fake);
const targetOf = (name: string) => loadManifest(manifestPath).find((t) => t.target === name)!;

/** The colour at the centre of an image, as the nearest of the test colours. */
async function colorOf(file: string): Promise<string> {
  const { data, info } = await sharp(file).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const at = (Math.floor(info.height / 2) * info.width + Math.floor(info.width / 2)) * 4;
  const off = (hex: string) => [1, 3, 5].reduce((sum, i, c) => sum + Math.abs(parseInt(hex.slice(i, i + 2), 16) - data[at + c]!), 0);
  return [RED, BLUE, PURPLE].sort((a, b) => off(a) - off(b))[0]!;
}

function checkBoxes() {
  const box = (x: number, y: number, width = 80, height = 80) => ({ x, y, width, height, area: width * height });
  // Two rows of two. The last sprite of row 1 has a loose piece beside it.
  const boxes = [box(0, 0), box(200, 0), box(290, 0, 20, 80), box(0, 200), box(200, 200)];
  const { boxes: merged } = coerceCount(boxes, 4, new Uint8Array(400 * 300), 400);
  assert.deepEqual(merged.map((b) => [b.x, b.y, b.width]), [[0, 0, 80], [200, 0, 110], [0, 200, 80], [200, 200, 80]], 'the loose piece joins its neighbour, and the rows stay apart');
  assert.throws(() => coerceCount([], 4, new Uint8Array(400 * 300), 400), /No sprites found, expected 4/);
}

async function checkCut() {
  writeManifest([single('box'), single('lost')]);
  const config = writeConfig();
  const pipe = pipeline(config);
  const cut = stagePath(config, 'box', 'cut', 'box');
  const final = stagePath(config, 'box', 'final', 'box');
  const frame = path.join(config.outDir, 'box/frames/box.png');
  const make = async (force = false) => {
    await pipe.gen(['box'], force);
    await pipe.cut(['box']);
    await pipe.finalize(['box']);
  };
  const status = () => readMeta(config, targetOf('box')).assets.box!.status;
  color = RED;
  await make();
  pipe.review('box', [], 'approved');

  // 2. An edit is cut without --force. New raw art replaces the edit.
  color = BLUE;
  await pipe.edit('box', 'box', 'make it blue');
  await pipe.cut(['box']);
  await pipe.finalize(['box']);
  assert.equal(await colorOf(final), BLUE, 'the edit of a single reaches its final');
  color = PURPLE;
  await make(true);
  assert.equal(fs.existsSync(frame), false, 'new raw art removes the old edit');
  assert.equal(await colorOf(cut), PURPLE, 'new raw art is cut without --force');

  // 3. The rejection restores the approved art. raw.png still holds the rejected art.
  pipe.review('box', [], 'rejected', 'too purple');
  assert.equal(status(), 'approved');
  await pipe.cut(['box']);
  await pipe.finalize(['box']);
  assert.equal(await colorOf(final), RED, 'the rejected raw image is not cut again');
  assert.equal(status(), 'approved');
  await pipe.cut(['box'], true);
  await pipe.finalize(['box']);
  assert.equal(await colorOf(final), PURPLE);
  assert.equal(status(), 'pending', 'a forced cut of other art needs a new review');
  assert.equal(await colorOf(path.join(config.outDir, 'box/approved/final/box.png')), RED, 'the approved slot keeps the approved art');

  // 4. A redo of the asset makes new art.
  pipe.redo('box', 'box');
  assert.equal(fs.existsSync(path.join(config.outDir, 'box/raw.png')), false, 'a redo of a single removes its raw image');
  color = BLUE;
  await make();
  assert.equal(await colorOf(final), BLUE, 'gen makes new art after the redo');

  // 5. The asset is approved while a new image is made.
  const before = fileSha(final);
  color = RED;
  during = () => pipe.review('box', [], 'approved');
  await pipe.edit('box', 'box', 'make it red');
  assert.equal(readMeta(config, targetOf('box')).assets.box!.approved?.sha256, before, 'an approval during the call is kept');

  // 6. The scale changes. `final --force` exports the approved cut again.
  await pipe.cut(['box']);
  await pipe.finalize(['box']);
  pipe.review('box', [], 'approved');
  const scale = config.atlas.scale;
  const bigger = writeConfig({ atlas: { scale: scale * 2 } });
  const big = pipeline(bigger);
  events.length = 0;
  color = BLUE;
  await big.gen(['box'], true);
  await big.cut(['box']);
  await big.finalize(['box']);
  await big.pack(['g']);
  assert.ok(errors().some((m) => /exported at another scale: box/.test(m)), `pack names the old export (${errors().join(' | ')})`);
  big.review('box', [], 'approved');
  events.length = 0;
  await big.pack(['g']);
  assert.deepEqual(errors(), []);
  const back = pipeline(writeConfig());
  await back.finalize(['box'], true);
  assert.equal(status(), 'approved', 'the approved cut at another scale keeps its approval');
}

async function checkLayer() {
  writeManifest([single('cat'), { target: 'wear', kind: 'item', compose: 'layer', group: 'g', base: 'cat/cat', subject: 'a cat', background: '#00FF00', baseTint: RED, layers: [{ id: 'hat', label: 'a hat' }] }]);
  const config = writeConfig();
  const pipe = pipeline(config);
  // The edit shows the white base in `baseTint`.
  color = '#FFFFFF';
  hat = false;
  await pipe.gen(['cat']);
  await pipe.cut(['cat']);
  await pipe.finalize(['cat']);
  color = RED;
  hat = true;
  await pipe.gen(['wear']);
  hat = false;
  await pipe.cut(['wear']);
  events.length = 0;
  await pipe.finalize(['wear']);
  assert.deepEqual(errors(), []);
  const final = stagePath(config, 'wear', 'final', 'hat');
  const width = async () => (await sharp(final).metadata()).width!;
  const small = await width();
  const big = pipeline(writeConfig({ atlas: { scale: config.atlas.scale * 2 } }));
  await big.finalize(['cat'], true);
  await big.finalize(['wear']);
  assert.ok((await width()) > small * 1.5, 'the layer takes the size of the new base final');
  fs.rmSync(stagePath(config, 'cat', 'final', 'cat'));
  events.length = 0;
  await big.finalize(['wear'], true);
  assert.ok(errors().some((m) => /layer hat: base cat\/cat has no final/.test(m)), 'a failed layer is an error');
  assert.ok(!events.some((e) => e.type === 'done' && e.step === 'final'), 'and is not reported as done');
}

function checkManifest() {
  const sheet = { target: 's', kind: 'item', compose: 'sheet', assets: ['a cup', 'a pot'] };
  writeManifest([{ ...sheet, names: ['cup'] }]);
  assert.throws(() => loadManifest(manifestPath), /"names" has 1 entries for 2 assets/);
  writeManifest([{ ...sheet, names: ['cup', 'cup'] }]);
  assert.throws(() => loadManifest(manifestPath), /output "cup" is named twice/);
  writeManifest([{ ...sheet, assets: ['a cup', 'A cup!'] }]);
  assert.throws(() => loadManifest(manifestPath), /output "a-cup" is named twice/);
  writeManifest([sheet]);
  loadManifest(manifestPath);
}

function checkSizes() {
  for (const [from, to] of [['1536x512', '1536x1024'], ['1536x864', '1536x1024'], ['864x1536', '1024x1536'], ['1024x1024', '1024x1024'], ['auto', 'auto']]) {
    assert.equal(acceptedSize('gpt-image-1', from), to, `${from} for gpt-image-1`);
  }
  assert.equal(acceptedSize('gpt-image-2', '1536x512'), '1536x512', 'another model gets the size as it is');
}

function checkSkill() {
  const project = path.join(root, 'project');
  const dir = projectSkillDir(project);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), 'mine');
  assert.throws(() => installSkill('project', project), /real folder/);
  assert.equal(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8'), 'mine', 'the folder is kept');
  fs.rmSync(dir, { recursive: true });
  installSkill('project', project);
  installSkill('project', project);
  assert.ok(fs.lstatSync(dir).isSymbolicLink(), 'a link is replaced');
}

/** A stand-in for the `codex` command: it writes an image when IMAGE is set, and a rate-limit line. */
async function checkCodex() {
  const bin = path.join(root, 'bin');
  const home = path.join(root, 'codex-home');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(
    path.join(bin, 'codex'),
    `#!${process.execPath}
const fs = require('fs');
process.stdin.resume();
process.stdin.on('end', () => {
  console.log(JSON.stringify({ type: 'thread.started', thread_id: 't1' }));
  if (process.env.CHECK_IMAGE) {
    fs.mkdirSync(process.env.CODEX_HOME + '/generated_images/t1', { recursive: true });
    fs.writeFileSync(process.env.CODEX_HOME + '/generated_images/t1/a.png', 'png');
  }
  console.error('429 Too Many Requests, try again in 2s');
});
`,
    { mode: 0o755 },
  );
  const saved = { PATH: process.env.PATH, CODEX_HOME: process.env.CODEX_HOME };
  Object.assign(process.env, { PATH: `${bin}${path.delimiter}${process.env.PATH}`, CODEX_HOME: home });
  try {
    const codex = createCodexProvider({ model: 'm', effort: 'low', timeoutMs: 20000, cwd: root, relayPrompt: (view) => view.prompt });
    await assert.rejects(codex.generate('a cup', {}), /usage limit/, 'a limit with no image is a limit error');
    process.env.CHECK_IMAGE = '1';
    assert.equal((await codex.generate('a cup', {})).file, path.join(home, 'generated_images/t1/a.png'), 'the image is used');
  } finally {
    delete process.env.CHECK_IMAGE;
    process.env.PATH = saved.PATH;
    if (saved.CODEX_HOME === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = saved.CODEX_HOME;
  }
}

async function checkRunner() {
  const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 24 });
  stdout.resume();
  let closed = false;
  let finish: () => void = () => undefined;
  const finished = new Promise<void>((resolve) => { finish = resolve; });
  const app = render(createElement(Runner, { title: 't', task: async () => undefined, onFinish: () => finish() }), { stdout: stdout as unknown as NodeJS.WriteStream, patchConsole: false });
  void app.waitUntilExit().then(() => { closed = true; });
  await finished;
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(closed, false, 'the app is open after the task');
  app.unmount();
}

async function main() {
  fs.mkdirSync(path.join(root, 'art'), { recursive: true });
  fs.writeFileSync(path.join(root, 'art/style.md'), renderStyle(starterStyle));
  checkBoxes();
  await checkCut();
  await checkLayer();
  checkManifest();
  checkSizes();
  checkSkill();
  await checkCodex();
  await checkRunner();
}

main()
  .then(() => console.log('check:outputs: ok'))
  .finally(() => fs.rmSync(root, { recursive: true, force: true }))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
