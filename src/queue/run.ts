import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { setTimeout as realSleep } from 'node:timers/promises';
import { loadConfig, type ResolvedConfig } from '../config.js';
import { ageMs, processStart, sameProcess, takeLock } from '../lock.js';
import { assetNames, isDerived, loadManifest, type Manifest } from '../manifest.js';
import { createPipeline, type Pipeline, type PipelineEvent } from '../pipeline.js';
import { composePrompt } from '../prompt/compose.js';
import { formatReset, type ImageProvider } from '../providers/index.js';
import { createReferenceResolver, describePlan } from '../references.js';
import { sizeLine, sizeReport } from '../size.js';
import { checkEntry, blockedReason, describeEntry, entryConfigPath, ensureQueueDir, inOrder, manifestSha, mutateQueue, queuePaths, readQueue, type QueueEntry } from './store.js';

/**
 * The queue run. A session starts it with `ukiyo queue run`. It does the queued entries one after the other, sleeps
 * until the reset when the image quota is used, and exits when no entry can
 * run. One run for each project: `run.lock` holds its pid. The limiter
 * (`limiter.ts`) keeps provider calls to one at a time on the machine, so
 * runs of two projects, and a direct `ukiyo gen`, take turns.
 */

/** Failed attempts before an entry is `failed`. */
const MAX_ATTEMPTS = 2;
/** Entries that fail one after the other before the run stops: the cause is then not the entry (Codex logged out, no network). */
const MAX_FAILED_IN_ROW = 3;
/** Added to a reset time before the next call. */
const RESET_MARGIN_MS = 10000;
/** The waits after a limit that has no reset time, in minutes. */
const BLIND_WAITS = [15, 30, 60, 120];

export type RunState = {
  pid: number;
  /** When the process started (`ps`). A lock whose pid went to another process is not held. */
  born?: string | null;
  token: string;
  startedAt: string;
  state: 'running' | 'waiting';
  resumeAt?: number;
  entry?: string;
};

function readRunLock(file: string): RunState | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as RunState;
  } catch {
    return null;
  }
}

/** The run of a run lock is gone. A lock that cannot be read yet belongs to a process that is writing it. */
const runLockStale = (file: string): boolean => {
  const state = readRunLock(file);
  return state ? !sameProcess(state.pid, state.born) : ageMs(file) > 5000;
};

export type RunOptions = {
  /** In place of the provider of `ukiyo.json`. The checks pass a fake one. */
  provider?: ImageProvider;
  /** `--no-wait`: exit at the quota limit. */
  wait?: boolean;
  sleep?: (ms: number) => Promise<unknown>;
  now?: () => number;
  log?: (line: string) => void;
  /** Stop on SIGTERM and SIGINT (default true). */
  signals?: boolean;
};

export type RunResult = { code: number; reason: string };

/** The run of a project, when its process is alive. */
export function runState(config: ResolvedConfig): RunState | null {
  const state = readRunLock(queuePaths(config).runLock);
  return state && sameProcess(state.pid, state.born) ? state : null;
}

/** Local time, as `2026-12-22 09:30:12`. */
const stamp = (ms: number) => {
  const d = new Date(ms);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
};

export async function runQueue(configPath: string | undefined, options: RunOptions = {}): Promise<RunResult> {
  const sleep = options.sleep ?? ((ms: number) => realSleep(ms));
  const now = options.now ?? (() => Date.now());
  const first = loadConfig(configPath);
  const paths = ensureQueueDir(first);
  const log = (line: string) => {
    const text = `${stamp(now())} ${line}`;
    fs.appendFileSync(paths.log, `${text}\n`);
    (options.log ?? ((l: string) => console.log(l)))(text);
  };

  const mine: RunState = { pid: process.pid, born: processStart(process.pid), token: randomBytes(8).toString('hex'), startedAt: new Date(now()).toISOString(), state: 'running' };
  if (!takeLock(paths.runLock, JSON.stringify(mine), runLockStale)) {
    const owner = runState(first);
    return { code: 0, reason: `the queue runs already (pid ${owner?.pid ?? 'starting'})` };
  }
  const owns = (): boolean => readRunLock(paths.runLock)?.token === mine.token;
  const setState = (change: Partial<RunState>) => {
    if (!owns()) return;
    Object.assign(mine, { resumeAt: undefined, entry: undefined }, change);
    const tmp = `${paths.runLock}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(mine));
    fs.renameSync(tmp, paths.runLock);
  };
  /** An entry that is `running` now belongs to a run that stopped, or to this one when it stops. */
  const requeueRunning = () =>
    mutateQueue(first, (queue) => {
      for (const e of queue.entries) if (e.status === 'running') e.status = 'queued';
    });
  const release = () => {
    if (owns()) fs.rmSync(paths.runLock, { force: true });
  };

  let stopping = false;
  const onSignal = () => {
    if (stopping) return;
    stopping = true;
    log('stop requested: the entry goes back to the queue');
    void requeueRunning().finally(() => {
      release();
      process.exit(143);
    });
  };
  if (options.signals !== false) for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, onSignal);

  /** Sleeps to a time in steps of a minute at most, so a computer that slept goes on at the right time. False when the run must stop. */
  const waitUntil = async (at: number, why: string): Promise<boolean> => {
    log(`${why} Waiting ${formatReset(at - now() + Date.now())}.`);
    setState({ state: 'waiting', resumeAt: at });
    while (now() < at) {
      await sleep(Math.min(at - now(), 60000));
      if (stopping || !owns()) return false;
    }
    setState({ state: 'running' });
    return true;
  };

  /** The project as it is now. A session can be in the middle of an edit of the manifest, so a failed read is tried again. */
  type Project = { config: ResolvedConfig; manifest: Manifest; probe: Pipeline };
  const open = (configPath: string): Project => {
    const config = loadConfig(configPath);
    const manifest = loadManifest(config.manifestPath);
    // A pipeline checks more than the two files do (the views, the group names). It also reads the quota pause.
    return { config, manifest, probe: createPipeline(config, manifest, () => {}, options.provider, { concurrency: 1 }) };
  };
  const load = async (): Promise<Project | null> => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return open(first.configPath);
      } catch (error) {
        if (attempt >= 10) {
          log(`error: cannot read the project: ${error instanceof Error ? error.message : String(error)}`);
          return null;
        }
        log(`cannot read the project (attempt ${attempt}/10); trying again in 30s`);
        await sleep(30000);
      }
    }
  };

  const update = (id: string, change: (entry: QueueEntry) => void) =>
    mutateQueue(first, (queue) => {
      const entry = queue.entries.find((e) => e.id === id);
      if (entry) change(entry);
    });

  let failedInRow = 0;
  /** The lock was freed in the loop, at the exit. */
  let released = false;
  let blindWaits = 0;
  try {
    await requeueRunning();
    log(`queue run ${process.pid} started`);
    for (;;) {
      if (stopping) return { code: 143, reason: 'stopped' };
      if (!owns()) return { code: 1, reason: 'another queue run took the lock' };
      const project = await load();
      if (!project) return { code: 1, reason: 'cannot read the project' };
      const { config, probe } = project;
      const work = (e: QueueEntry) => ({ ...e, noRefs: e.options.refs?.none });
      /** The project an entry runs with: several `ukiyo.json` files can share this queue. Null when its `ukiyo.json` cannot be read now. */
      const projects = new Map<string, Project | null>([[first.configPath, project]]);
      const projectOf = (e: QueueEntry): Project | null => {
        const file = entryConfigPath(config, e);
        if (!projects.has(file)) {
          try {
            projects.set(file, open(file));
          } catch (error) {
            log(`cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`);
            projects.set(file, null);
          }
        }
        return projects.get(file)!;
      };
      const runnable = (e: QueueEntry): boolean => {
        const own = projectOf(e);
        return Boolean(own) && !blockedReason(own!.config, own!.manifest, work(e));
      };

      // A quota limit with a reset time: no call starts before it, in any ukiyo process.
      const paused = probe.pausedUntil();
      if (paused > now() && readQueue(config).entries.some((e) => e.status === 'queued' && runnable(e))) {
        if (options.wait === false) return { code: 0, reason: `the quota is used until ${new Date(paused).toLocaleTimeString()}` };
        if (!(await waitUntil(paused + RESET_MARGIN_MS, `The ${probe.provider.name} quota is used.`))) return { code: 143, reason: 'stopped' };
        continue;
      }

      /*
       * Takes the next entry under the queue lock, so a `queue add` or a
       * `queue remove` at the same time changes the entry before it is taken or
       * not at all. A blocked entry waits for its input and is checked again
       * on each pass.
       */
      const claim = await mutateQueue(config, (queue) => {
        const queued = inOrder(queue.entries.filter((e) => e.status === 'queued'));
        for (const e of queued) {
          const own = projectOf(e);
          if (!own) {
            e.blocked = `its ukiyo.json cannot be read (${e.config})`;
            continue;
          }
          const verdict = checkEntry(own.config, own.manifest, e);
          if (!verdict.ok) {
            Object.assign(e, { status: verdict.status, error: verdict.message, finishedAt: new Date(now()).toISOString() });
            delete e.blocked;
            return { kind: 'skipped' as const, line: `${verdict.status}  ${e.id}  ${describeEntry(e)}: ${verdict.message}` };
          }
          const reason = blockedReason(own.config, own.manifest, work(e));
          if (reason) {
            e.blocked = reason;
            continue;
          }
          delete e.blocked;
          const changed = manifestSha(own.manifest.find((t) => t.target === e.target)!) !== e.manifestSha;
          Object.assign(e, { status: 'running', startedAt: e.startedAt ?? new Date(now()).toISOString(), ...(changed ? { manifestChanged: true } : {}) });
          return { kind: 'entry' as const, entry: structuredClone(e), changed };
        }
        return { kind: 'none' as const, blocked: queued.length, ids: queue.entries.map((e) => e.id) };
      });
      if (claim.kind === 'skipped') {
        log(claim.line);
        continue;
      }
      if (claim.kind === 'none') {
        /*
         * The lock is freed before the last look at the queue. A `queue add`
         * that saw this run alive wrote its entry before that look, so the
         * run sees the entry and goes on. A later `queue add` sees that the
         * queue does not run, and its session starts it again.
         */
        const seen = new Set(claim.ids);
        release();
        const added = readQueue(config).entries.some((e) => e.status === 'queued' && !seen.has(e.id));
        if (added && takeLock(paths.runLock, JSON.stringify(mine), runLockStale)) continue;
        released = true;
        log(claim.blocked ? `${claim.blocked} entr${claim.blocked === 1 ? 'y is' : 'ies are'} blocked. Run \`ukiyo queue status\`.` : 'the queue is empty');
        return { code: 0, reason: claim.blocked ? 'only blocked entries remain' : 'the queue is empty' };
      }
      const { entry, changed } = claim;
      const startedAt = entry.startedAt!;
      const own = projectOf(entry)!;

      const events: PipelineEvent[] = [];
      const emit = (event: PipelineEvent) => {
        events.push(event);
        if (event.type === 'log') log(`  ${event.message}`);
        else if (event.type !== 'start') log(`  ${event.type} ${event.target}: ${event.message ?? ''}`);
      };
      let pipeline: Pipeline;
      try {
        pipeline = createPipeline(own.config, own.manifest, emit, options.provider, { refs: entry.options.refs, forceSince: Date.parse(startedAt), concurrency: 1 });
      } catch (error) {
        // The project changed after `load` read it. The entry goes back, and the next pass reads the project again.
        await update(entry.id, (e) => Object.assign(e, { status: 'queued' }));
        log(`cannot start ${entry.id}: ${error instanceof Error ? error.message : String(error)}`);
        await sleep(30000);
        continue;
      }

      log(`start  ${entry.id}  ${describeEntry(entry)}${changed ? ' (the manifest entry changed after it was queued; the current one is used)' : ''}`);
      setState({ state: 'running', entry: entry.id });
      let thrown: string | undefined;
      try {
        if (entry.command === 'gen') await pipeline.gen([entry.target], entry.options.force);
        else if (entry.command === 'animate') await pipeline.animate([entry.target], entry.options.force);
        else await pipeline.edit(entry.target, entry.asset!, entry.instruction ?? '');
      } catch (error) {
        thrown = error instanceof Error ? error.message : String(error);
      }
      if (stopping) return { code: 143, reason: 'stopped' };

      const limit = pipeline.limitHit();
      if (limit) {
        // Not a failure: the entry goes on after the reset, and keeps the images it has.
        await update(entry.id, (e) => Object.assign(e, { status: 'queued' }));
        if (options.wait === false) return { code: 0, reason: limit.message };
        const at = limit.resetsAt !== undefined ? limit.resetsAt + RESET_MARGIN_MS : now() + BLIND_WAITS[Math.min(blindWaits++, BLIND_WAITS.length - 1)]! * 60000;
        if (!(await waitUntil(at, limit.message))) return { code: 143, reason: 'stopped' };
        continue;
      }
      blindWaits = 0;

      const errors = [...events.flatMap((e) => (e.type === 'error' ? [e.message] : [])), ...(thrown ? [thrown] : [])];
      const finishedAt = new Date(now()).toISOString();
      if (errors.length === 0) {
        failedInRow = 0;
        const result = events.flatMap((e) => (e.type === 'done' && e.message ? [e.message.split(';')[0]!] : []));
        const skipped = events.flatMap((e) => (e.type === 'skip' && e.message ? [e.message] : []));
        await update(entry.id, (e) => {
          Object.assign(e, { status: 'done', finishedAt, result, ...(skipped.length ? { note: `skipped: ${skipped.join('; ')}` } : {}) });
          delete e.error;
        });
        log(`done  ${entry.id}  ${describeEntry(entry)}`);
        continue;
      }
      const error = errors.join('; ');
      const attempts = entry.attempts + 1;
      if (attempts < MAX_ATTEMPTS) {
        await update(entry.id, (e) => Object.assign(e, { status: 'queued', attempts, error }));
        log(`failed (attempt ${attempts}/${MAX_ATTEMPTS}, trying again)  ${entry.id}  ${describeEntry(entry)}: ${error}`);
        continue;
      }
      failedInRow += 1;
      if (failedInRow >= MAX_FAILED_IN_ROW) {
        await update(entry.id, (e) => Object.assign(e, { status: 'queued', attempts: 0, error }));
        log(`error: ${MAX_FAILED_IN_ROW} entries failed one after the other. The run stops, and ${entry.id} stays queued. Run \`ukiyo doctor\`.`);
        return { code: 1, reason: `${MAX_FAILED_IN_ROW} entries failed one after the other` };
      }
      await update(entry.id, (e) => Object.assign(e, { status: 'failed', attempts, error, finishedAt }));
      log(`failed  ${entry.id}  ${describeEntry(entry)}: ${error}`);
    }
  } finally {
    if (options.signals !== false) for (const signal of ['SIGTERM', 'SIGINT'] as const) process.off(signal, onSignal);
    if (!stopping) {
      log(`queue run ${process.pid} finished`);
      if (!released) release();
    }
  }
}

/** `ukiyo queue run --dry`: every check, the prompt and the reference list of each queued entry. Calls no provider and writes no file. */
export function dryRun(base: ResolvedConfig): string[] {
  const lines: string[] = [];
  const queued = inOrder(readQueue(base).entries.filter((e) => e.status === 'queued'));
  if (!queued.length) return ['the queue is empty'];
  for (const entry of queued) {
    const config = loadConfig(entryConfigPath(base, entry));
    const manifest = loadManifest(config.manifestPath);
    const resolver = createReferenceResolver(config, manifest);
    lines.push(`\n=== ${entry.id}  ${describeEntry(entry)}  (priority ${entry.priority}, by ${entry.addedBy})`);
    const verdict = checkEntry(config, manifest, entry);
    if (!verdict.ok) {
      lines.push(`would be ${verdict.status}: ${verdict.message}`);
      continue;
    }
    const target = manifest.find((t) => t.target === entry.target)!;
    const blocked = blockedReason(config, manifest, { ...entry, noRefs: entry.options.refs?.none });
    if (blocked) lines.push(`blocked: ${blocked}`);
    if (manifestSha(target) !== entry.manifestSha) lines.push('the manifest entry changed after it was queued; the current one is used');
    const size = sizeReport(config, target);
    if (size) lines.push(`size: ${sizeLine(size)}`);
    if (entry.command === 'animate' && target.compose === 'strip') lines.push(`frames: ${target.frames.slice(1).join(', ')}${entry.options.force ? ' (all again)' : ' (the missing ones)'}`);
    if (isDerived(target)) lines.push(`draws: ${assetNames(target).join(', ')}`);
    const plan = resolver.resolve(target, { request: entry.options.refs, ...(entry.command === 'edit' ? { editing: entry.asset } : {}) });
    const refs = describePlan(plan);
    lines.push(`references: ${refs.length ? `\n  ${refs.join('\n  ')}` : '(none)'}`);
    lines.push(entry.command === 'gen' ? `prompt:\n${composePrompt(config, target)}` : entry.command === 'edit' ? `instruction: ${entry.instruction}` : 'prompt: the pose instruction of each frame');
  }
  return lines;
}

