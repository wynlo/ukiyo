import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import type { ResolvedConfig } from '../config.js';
import { abandoned, ageMs, takeLock } from '../lock.js';
import { assetNames, effectTakes, isDerived, splitRef, type Manifest, type Target } from '../manifest.js';
import { rawPath, stagePath, targetDir } from '../meta.js';
import { sizeReport } from '../size.js';

/**
 * The generation queue of a project: `gen`, `animate` and `edit` calls that
 * wait for the image quota. The entries are in `<manifest folder>/queue/queue.json`.
 * One run (`run.ts`) does them in sequence. Several sessions add entries at
 * the same time, so every change is made under `queue.lock` and written by a
 * rename. The folder ignores itself in git: the queue is working state.
 */

const refsSchema = z
  .object({
    add: z.array(z.string()).optional(),
    only: z.array(z.string()).optional(),
    none: z.boolean().optional(),
    max: z.number().int().min(0).optional(),
    pending: z.boolean().optional(),
  })
  .strict();

export const QUEUE_COMMANDS = ['gen', 'animate', 'edit'] as const;
export type QueueCommand = (typeof QUEUE_COMMANDS)[number];

const entrySchema = z.object({
  id: z.string(),
  command: z.enum(QUEUE_COMMANDS),
  /**
   * The `ukiyo.json` the entry was added with, relative to the manifest folder. Several `ukiyo.json` files can
   * share one manifest, and so one queue: each has its own style and kinds. Omitted in old entries: the run's own.
   */
  config: z.string().optional(),
  /** The Claude session that added the entry, when it is known. The desktop app links to it. */
  session: z.string().optional(),
  /** One target. A command with several targets is one entry for each. */
  target: z.string(),
  /** `edit` only. */
  asset: z.string().optional(),
  /** `edit` only. */
  instruction: z.string().optional(),
  options: z.object({ force: z.boolean().optional(), refs: refsSchema.optional() }).prefault({}),
  priority: z.number().int().default(0),
  addedBy: z.string(),
  addedAt: z.string(),
  /** SHA-256 of the manifest entry of the target when the entry was added. */
  manifestSha: z.string(),
  status: z.enum(['queued', 'running', 'done', 'failed', 'refused', 'stale']),
  /** On a queued entry: the input that is missing. The run skips the entry and checks it again on each pass. */
  blocked: z.string().optional(),
  /** Failed attempts. A quota limit is not an attempt. */
  attempts: z.number().int().default(0),
  /** The time of the first attempt. With `force`, files written after it are kept when the entry continues. */
  startedAt: z.string().optional(),
  finishedAt: z.string().optional(),
  error: z.string().optional(),
  /** The files the entry wrote, relative to the project root. */
  result: z.array(z.string()).optional(),
  /** What a done entry skipped. */
  note: z.string().optional(),
  /** The manifest entry was not the same at run time as at add time. */
  manifestChanged: z.boolean().optional(),
});

const queueSchema = z.object({ version: z.literal(1), entries: z.array(entrySchema) });

export type QueueEntry = z.infer<typeof entrySchema>;
export type QueueFile = z.infer<typeof queueSchema>;
export type QueueStatus = QueueEntry['status'];

export const FINISHED: readonly QueueStatus[] = ['done', 'failed', 'refused', 'stale'];
/** The most finished entries the file keeps. */
const KEEP_FINISHED = 100;

export type QueuePaths = { dir: string; file: string; lock: string; runLock: string; log: string };

export function queuePaths(config: ResolvedConfig): QueuePaths {
  const dir = path.join(path.dirname(config.manifestPath), 'queue');
  return { dir, file: path.join(dir, 'queue.json'), lock: path.join(dir, 'queue.lock'), runLock: path.join(dir, 'run.lock'), log: path.join(dir, 'run.log') };
}

/** The absolute path of the `ukiyo.json` an entry runs with. `base` is the config of the process that reads the queue. */
export function entryConfigPath(base: ResolvedConfig, entry: Pick<QueueEntry, 'config'>): string {
  return entry.config ? path.resolve(path.dirname(base.manifestPath), entry.config) : base.configPath;
}

/** Makes the queue folder, with a `.gitignore` that ignores everything in it. */
export function ensureQueueDir(config: ResolvedConfig): QueuePaths {
  const paths = queuePaths(config);
  fs.mkdirSync(paths.dir, { recursive: true });
  const ignore = path.join(paths.dir, '.gitignore');
  if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, '*\n');
  return paths;
}

/** The queue as it is on disk. Reads without the lock: a write is a rename, so the file is always whole. */
export function readQueue(config: ResolvedConfig): QueueFile {
  const { file } = queuePaths(config);
  if (!fs.existsSync(file)) return { version: 1, entries: [] };
  const parsed = queueSchema.safeParse(JSON.parse(fs.readFileSync(file, 'utf8')));
  if (!parsed.success) throw new Error(`Invalid ${file}:\n${parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n')}`);
  return parsed.data;
}

/** A write lock is held for milliseconds. One that is older belongs to a process that stopped. */
const writeLockStale = (file: string): boolean => abandoned(file) || ageMs(file) > 30000;

/**
 * Changes the queue: takes `queue.lock`, reads the file, runs `change`, writes
 * the result by a rename, and frees the lock. `change` must not wait for anything.
 */
export async function mutateQueue<T>(config: ResolvedConfig, change: (queue: QueueFile) => T): Promise<T> {
  const paths = ensureQueueDir(config);
  const deadline = Date.now() + 10000;
  while (!takeLock(paths.lock, String(process.pid), writeLockStale)) {
    if (Date.now() > deadline) throw new Error(`The queue is locked (${paths.lock}). Try again.`);
    await sleep(50);
  }
  try {
    const queue = readQueue(config);
    const result = change(queue);
    const finished = queue.entries.filter((e) => FINISHED.includes(e.status));
    if (finished.length > KEEP_FINISHED) {
      const drop = new Set(finished.sort((a, b) => (a.finishedAt ?? a.addedAt).localeCompare(b.finishedAt ?? b.addedAt)).slice(0, finished.length - KEEP_FINISHED).map((e) => e.id));
      queue.entries = queue.entries.filter((e) => !drop.has(e.id));
    }
    const tmp = `${paths.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(queue, null, 2)}\n`);
    fs.renameSync(tmp, paths.file);
    return result;
  } finally {
    fs.rmSync(paths.lock, { force: true });
  }
}

export function manifestSha(target: Target): string {
  return createHash('sha256').update(JSON.stringify(target)).digest('hex');
}

/** The order the run takes entries in: the highest priority first, then the oldest. */
export function inOrder(entries: QueueEntry[]): QueueEntry[] {
  return [...entries].sort((a, b) => b.priority - a.priority || a.addedAt.localeCompare(b.addedAt));
}

export type Verdict = { ok: true } | { ok: false; status: 'stale' | 'refused'; message: string };

type Work = Pick<QueueEntry, 'command' | 'target' | 'asset'> & { force?: boolean; /** `--no-refs`: a strip is then drawn without its character. */ noRefs?: boolean };

/**
 * Whether an entry can run with the manifest as it is now. `stale`: its
 * target or asset is gone. `refused`: the command cannot make art for the
 * target, or one image cannot give each frame its drawn size. Checked when an
 * entry is added and again before it runs. `adding` also refuses a `gen`
 * that would do nothing.
 */
export function checkEntry(config: ResolvedConfig, manifest: Manifest, work: Work, adding = false): Verdict {
  const target = manifest.find((t) => t.target === work.target);
  if (!target) return { ok: false, status: 'stale', message: `Unknown target "${work.target}"` };
  const refused = (message: string): Verdict => ({ ok: false, status: 'refused', message });
  if (work.command === 'edit') {
    if (target.compose === 'iso-wall') return refused(`"${target.target}" is an iso-wall. Edit its base ${target.base}.`);
    if (target.compose === 'effect') return refused(`"${target.target}" is an effect: its frames are made from the whole images. Queue \`gen --force ${target.target}\`.`);
    if (target.compose === 'tileset') return refused(`"${target.target}" is a tileset: its tiles are drawn together. Queue \`gen --force ${target.target}\`.`);
    if (!work.asset || !assetNames(target).includes(work.asset)) return { ok: false, status: 'stale', message: `"${target.target}" has no asset "${work.asset ?? ''}"` };
    return { ok: true };
  }
  if (work.command === 'animate') return target.compose === 'strip' ? { ok: true } : refused(`"${target.target}" is not a strip, so \`animate\` has nothing to draw`);
  if (target.compose === 'iso-wall') return refused(`nothing to generate: the walls are made from ${target.base}`);
  if (target.compose === 'tileset' && !target.edge) return refused('nothing to generate: the tiles are made from the textures');
  const size = sizeReport(config, target);
  if (size && !size.ok) return refused(`not generated: ${size.fix} Run \`ukiyo size ${target.target}\` for the numbers.`);
  const oneImage = !isDerived(target) && target.compose !== 'tileset' && !(target.compose === 'texture' && target.repair) && !(target.compose === 'effect' && effectTakes(target) > 1);
  if (adding && !work.force && oneImage && fs.existsSync(rawPath(config, target.target))) return refused(`raw.png exists for "${target.target}". Pass --force to generate it again.`);
  return { ok: true };
}

/** The input an entry needs that is not there yet, or undefined. A blocked entry waits: it is not a failure. */
export function blockedReason(config: ResolvedConfig, manifest: Manifest, work: Work): string | undefined {
  const target = manifest.find((t) => t.target === work.target);
  if (!target) return undefined;
  const first = work.command === 'animate' && target.compose === 'strip' ? target.frames[0] : work.command === 'edit' ? work.asset : undefined;
  if (first && !fs.existsSync(stagePath(config, target.target, 'cut', first))) return `cut/${first}.png missing; run \`ukiyo cut ${target.target}\``;
  if (work.command === 'edit') return undefined;
  // The art that `gen` and `animate` draw from: the base of a layer, a split or a puppet, the reference of a parts sheet, the character of a strip.
  const cutOf = (ref: string): string | undefined => {
    const [name, asset] = splitRef(ref);
    return fs.existsSync(stagePath(config, name, 'cut', asset)) ? undefined : `${ref} is not cut yet; run \`ukiyo cut ${name}\``;
  };
  if (work.command === 'gen' && isDerived(target)) {
    const bases = [target.base, ...(target.compose === 'layer' ? target.layers.flatMap((layer) => (layer.base ? [layer.base] : [])) : [])];
    for (const base of bases) {
      const missing = cutOf(base);
      if (missing) return missing;
    }
  }
  if (work.command === 'gen' && target.compose === 'parts' && target.reference) return cutOf(target.reference);
  if (target.compose === 'strip' && target.character && !work.noRefs) {
    const [name, asset] = splitRef(target.character);
    if (!(['final', 'cut'] as const).some((stage) => fs.existsSync(stagePath(config, name, stage, asset)))) return `character ${target.character} is not cut yet; run \`ukiyo cut ${name}\``;
  }
  return undefined;
}

export type AddRequest = Work & { instruction?: string; refs?: QueueEntry['options']['refs']; priority?: number };
export type AddResult = { id?: string; line: string; ok: boolean };

/** An id that no entry of the queue has. */
function newId(now: Date, queue: QueueFile): string {
  const two = (n: number) => String(n).padStart(2, '0');
  for (;;) {
    const id = `q-${two(now.getMonth() + 1)}${two(now.getDate())}-${two(now.getHours())}${two(now.getMinutes())}-${randomBytes(3).toString('hex')}`;
    if (!queue.entries.some((e) => e.id === id)) return id;
  }
}

/** Who adds an entry: `--by`, else `UKIYO_BY`, else the OS user. */
/** The Claude session of this process: `--session`, else the id the Claude desktop app sets, else the Claude Code session id. */
export function addedSession(session?: string): string | undefined {
  return session ?? process.env.CLAUDE_CODE_HOST_SESSION_ID ?? process.env.CLAUDE_CODE_SESSION_ID ?? undefined;
}

export function addedBy(by?: string): string {
  return by ?? process.env.UKIYO_BY ?? os.userInfo().username;
}

const sameWork = (a: Work, b: Work) => a.command === b.command && a.target === b.target && (a.command !== 'edit' || a.asset === b.asset);

export const describeEntry = (e: Work & { instruction?: string }): string => `${e.command} ${e.target}${e.asset ? ` ${e.asset}` : ''}${e.instruction ? ` "${e.instruction}"` : ''}`;

/**
 * Adds entries. A request that cannot run is not added. A request for work
 * that is queued already replaces the options and the instruction of that
 * entry, and the entry keeps its place.
 */
export async function addEntries(config: ResolvedConfig, manifest: Manifest, requests: AddRequest[], by?: string, session?: string): Promise<AddResult[]> {
  if (config.provider.name === 'manual') throw new Error('The provider is `manual`, so the queue has nothing to call. Use `ukiyo prompt` and `ukiyo import`.');
  const checked = requests.map((request) => ({ request, verdict: checkEntry(config, manifest, request, true) }));
  const ownConfig = path.relative(path.dirname(config.manifestPath), config.configPath);
  const from = addedSession(session);
  return mutateQueue(config, (queue) =>
    checked.map(({ request, verdict }): AddResult => {
      if (!verdict.ok) return { ok: false, line: `not added  ${describeEntry(request)}: ${verdict.message}` };
      const target = manifest.find((t) => t.target === request.target)!;
      const options = { ...(request.force ? { force: true } : {}), ...(request.refs && Object.values(request.refs).some((v) => v !== undefined && v !== false) ? { refs: request.refs } : {}) };
      const pendingCandidate = request.force && fs.existsSync(rawPath(config, target.target)) ? ' (--force replaces the art that is there now)' : '';
      const queued = queue.entries.find((e) => e.status === 'queued' && sameWork(e, request));
      if (queued) {
        const replaced = queued.instruction && queued.instruction !== request.instruction ? ` (replaced the instruction "${queued.instruction}")` : '';
        queued.options = options;
        queued.config = ownConfig;
        if (from) queued.session = from;
        queued.instruction = request.instruction;
        queued.manifestSha = manifestSha(target);
        if (request.priority !== undefined) queued.priority = request.priority;
        // It is new work: nothing of an earlier, interrupted run of the entry is kept.
        queued.attempts = 0;
        for (const key of ['blocked', 'startedAt', 'error', 'manifestChanged'] as const) delete queued[key];
        return { ok: true, id: queued.id, line: `updated  ${queued.id}  ${describeEntry(queued)}${replaced}${pendingCandidate}` };
      }
      const now = new Date();
      const entry: QueueEntry = {
        id: newId(now, queue),
        config: ownConfig,
        ...(from ? { session: from } : {}),
        command: request.command,
        target: request.target,
        ...(request.asset ? { asset: request.asset } : {}),
        ...(request.instruction ? { instruction: request.instruction } : {}),
        options,
        priority: request.priority ?? 0,
        addedBy: addedBy(by),
        addedAt: now.toISOString(),
        manifestSha: manifestSha(target),
        status: 'queued',
        attempts: 0,
      };
      queue.entries.push(entry);
      return { ok: true, id: entry.id, line: `queued  ${entry.id}  ${describeEntry(entry)}${pendingCandidate}` };
    }),
  );
}

/** The entries that an id or a target name selects. */
const selected = (queue: QueueFile, keys: string[]) => queue.entries.filter((e) => keys.includes(e.id) || keys.includes(e.target));

/** Removes entries by id or target, or every finished entry. A running entry stays. */
export async function removeEntries(config: ResolvedConfig, keys: string[], done = false): Promise<string[]> {
  return mutateQueue(config, (queue) => {
    const picked = done ? queue.entries.filter((e) => FINISHED.includes(e.status)) : selected(queue, keys);
    const lines = picked.map((e) => (e.status === 'running' ? `kept  ${e.id}  ${describeEntry(e)}: it is running. Stop the \`ukiyo queue run\` process first.` : `removed  ${e.id}  ${describeEntry(e)}`));
    const drop = new Set(picked.filter((e) => e.status !== 'running').map((e) => e.id));
    queue.entries = queue.entries.filter((e) => !drop.has(e.id));
    return lines;
  });
}

/** Sets failed, refused and stale entries back to queued, for the manifest as it is now. */
export async function retryEntries(config: ResolvedConfig, manifest: Manifest, keys: string[]): Promise<string[]> {
  return mutateQueue(config, (queue) =>
    selected(queue, keys).flatMap((e) => {
      if (!(['failed', 'refused', 'stale'] as QueueStatus[]).includes(e.status)) return [];
      const target = manifest.find((t) => t.target === e.target);
      if (!target) return [`kept  ${e.id}  ${describeEntry(e)}: unknown target "${e.target}"`];
      Object.assign(e, { status: 'queued', attempts: 0, manifestSha: manifestSha(target) });
      for (const key of ['error', 'finishedAt', 'startedAt', 'blocked', 'manifestChanged', 'note', 'result'] as const) delete e[key];
      return [`queued  ${e.id}  ${describeEntry(e)}`];
    }),
  );
}

const newest = (files: string[]): number => Math.max(0, ...files.map((file) => (fs.existsSync(file) ? fs.statSync(file).mtimeMs : 0)));

/** The targets of done entries whose new image is not cut yet. The queue does not cut: that step and the review stay with a session. */
export function needsCut(config: ResolvedConfig, manifest: Manifest, queue: QueueFile): string[] {
  const names = [...new Set(queue.entries.filter((e) => e.status === 'done').map((e) => e.target))];
  return names.filter((name) => {
    const target = manifest.find((t) => t.target === name);
    if (!target || target.compose === 'iso-wall') return false;
    const dir = targetDir(config, name);
    const cutDir = path.join(dir, 'cut');
    const cuts = fs.existsSync(cutDir) ? fs.readdirSync(cutDir).map((f) => path.join(cutDir, f)) : [];
    const framesDir = path.join(dir, 'frames');
    const frames = fs.existsSync(framesDir) ? fs.readdirSync(framesDir).filter((f) => f.endsWith('.png')) : [];
    // A tileset has no cut: its edge goes to `final`.
    if (target.compose === 'tileset') {
      const finals = path.join(dir, 'final');
      return newest(frames.map((f) => path.join(framesDir, f))) > newest(fs.existsSync(finals) ? fs.readdirSync(finals).map((f) => path.join(finals, f)) : []);
    }
    if (fs.existsSync(rawPath(config, name)) && newest([rawPath(config, name)]) > newest(cuts)) return true;
    return frames.some((f) => newest([path.join(framesDir, f)]) > newest([path.join(cutDir, f)]));
  });
}
