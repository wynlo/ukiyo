import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import sharp from 'sharp';
import { findNestedConfigs } from '../config.js';
import { runDoctor } from '../doctor.js';
import type { ImageProvider } from '../providers/index.js';
import { addProject, configPathOf, discoverProjects, forgetProject, groupProjects, listedConfigs, listProjects } from '../projects.js';
import { isDirectFile } from '../queue/direct.js';
import { addEntries, mutateQueue, queuePaths, removeEntries, retryEntries } from '../queue/store.js';
import { applyEffectsChange, applyLightsChange, applyPlanChange, reviewAssets } from '../review/apply.js';
import { reviewItems } from '../review/proof.js';
import { JOB_COMMANDS, methods, PROTOCOL_VERSION, REFUSED_FLAGS, requestSchema, type BridgeEvent, type BridgeResponse, type JobInfo, type MethodName, type Params } from './protocol.js';
import { openProject, projectSnapshot, queueSnapshot, stageData, stageExport, targetDetail, type Project } from './snapshot.js';

export type BridgeOptions = {
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  /** The version the `hello` response gives. */
  version?: string;
  /** In place of the provider of `ukiyo.json`, for the quota of a snapshot. The checks pass a fake one. */
  provider?: ImageProvider;
};

const DEBOUNCE_MS = 250;
/** The last lines of a job's output that `job.list` keeps. */
const KEEP_LINES = 200;

/**
 * Serves the desktop app until its input closes. Every request names its
 * `ukiyo.json`, and that file must be in the project list: the bridge reads and
 * writes nothing outside the listed projects.
 */
export async function runBridge(options: BridgeOptions = {}): Promise<void> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const send = (message: BridgeResponse | BridgeEvent) => void output.write(`${JSON.stringify(message)}\n`);
  // The bridge runs for as long as the app does. It reads image sizes and makes exports, so it needs only a small cache of sharp.
  sharp.cache({ memory: 16, files: 0, items: 16 });

  /** The project of a request. A path that is not in the list is refused. */
  const project = (config: string): Project => {
    const file = path.resolve(config);
    if (!listedConfigs().includes(file)) throw new Error(`${file} is not in the project list. Add it first.`);
    return openProject(file);
  };

  // ---- file watching ----

  const watchers = new Map<string, { close: () => void }>();
  const watch = (config: string, { config: loaded }: Project) => {
    if (watchers.has(config)) return;
    const timers = new Map<string, NodeJS.Timeout>();
    const changed = (what: 'queue' | 'manifest' | 'art') => {
      clearTimeout(timers.get(what));
      timers.set(what, setTimeout(() => send({ event: 'changed', data: { config, what } }), DEBOUNCE_MS));
    };
    const handles: fs.FSWatcher[] = [];
    const add = (target: string, onChange: (name: string) => void, recursive = false): boolean => {
      try {
        if (!fs.existsSync(target)) return false;
        handles.push(fs.watch(target, { recursive }, (_event, name) => (name ? onChange(String(name)) : undefined)).on('error', () => {}));
        return true;
      } catch {
        // The folder cannot be watched. The app still refreshes after its own actions.
        return true;
      }
    };
    const manifestName = path.basename(loaded.manifestPath);
    const queueDir = queuePaths(loaded).dir;
    // The first `queue add`, the first `gen` and the first `pack` make these folders.
    let late: { what: 'queue' | 'art'; start: () => boolean }[] = [
      { what: 'queue', start: () => add(queueDir, (name) => (name === 'queue.json' || name === 'run.lock' || isDirectFile(name) ? changed('queue') : undefined)) },
      // meta.json changes with every step and every review. Image writes come with one.
      { what: 'art', start: () => add(loaded.outDir, (name) => (path.basename(name) === 'meta.json' ? changed('art') : undefined), true) },
      { what: 'art', start: () => add(loaded.atlasDir, (name) => (name.endsWith('.json') ? changed('art') : undefined)) },
    ];
    /** Watches each folder that exists now. A folder made after the last call has changes that no watcher saw. */
    const watchLate = (report: boolean) => {
      late = late.filter(({ what, start }) => {
        if (!start()) return true;
        if (report) changed(what);
        return false;
      });
    };
    // Watch the folder, not the file. An editor that saves with a rename replaces the file.
    add(path.dirname(loaded.manifestPath), (name) => {
      if (name === manifestName) changed('manifest');
      if (name === path.basename(queueDir)) watchLate(true);
    });
    // A change of `ukiyo.json` can move the folders, so the next snapshot starts new watchers.
    add(path.dirname(config), (name) => {
      if (name !== path.basename(config)) return;
      watchers.get(config)?.close();
      watchers.delete(config);
      // The delay lets the write end.
      setTimeout(() => send({ event: 'changed', data: { config, what: 'manifest' } }), DEBOUNCE_MS);
    });
    watchLate(false);
    const poll = setInterval(() => watchLate(true), 5000);
    poll.unref();
    watchers.set(config, {
      close: () => {
        clearInterval(poll);
        for (const timer of timers.values()) clearTimeout(timer);
        for (const handle of handles) handle.close();
      },
    });
  };

  // ---- jobs ----

  const jobs = new Map<string, { info: JobInfo; child: ChildProcess; lines: string[] }>();
  let jobCount = 0;

  const startJob = ({ config, command, args = [] }: Params<'job.start'>): JobInfo => {
    const { config: loaded } = project(config);
    if (!(JOB_COMMANDS as readonly string[]).includes(command)) throw new Error(`"${command}" is not a command a job can run`);
    const refused = args.find((arg) => (REFUSED_FLAGS as readonly string[]).some((flag) => arg === flag || arg.startsWith(`${flag}=`)));
    if (refused) throw new Error(`${refused} is not available here. It gets art past a check.`);
    // `-C<path>` in one argument is also the config flag.
    if (args.some((arg) => arg.startsWith('-C') || arg === '--config' || arg.startsWith('--config='))) throw new Error('A job runs in the project of its request');
    const id = `j-${Date.now().toString(36)}-${(jobCount += 1)}`;
    const child = spawn(process.execPath, [...process.execArgv, process.argv[1]!, '-C', loaded.configPath, '--events', command, ...args], { cwd: loaded.root, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, UKIYO_BY: process.env.UKIYO_BY ?? 'ukiyo app' } });
    const info: JobInfo = { id, config: loaded.configPath, command, args, pid: child.pid, startedAt: new Date().toISOString(), state: 'running' };
    const job = { info, child, lines: [] as string[] };
    jobs.set(id, job);
    const line = (text: string) => {
      if (!text.trim()) return;
      job.lines.push(text);
      if (job.lines.length > KEEP_LINES) job.lines.shift();
      let event: unknown;
      try {
        event = text.startsWith('{') ? JSON.parse(text) : undefined;
      } catch {
        event = undefined;
      }
      if (event && typeof event === 'object' && 'type' in event) send({ event: 'job.event', data: { id, event } });
      else send({ event: 'job.output', data: { id, line: text } });
    };
    readline.createInterface({ input: child.stdout! }).on('line', line);
    readline.createInterface({ input: child.stderr! }).on('line', line);
    child.on('error', (error) => line(error.message));
    child.on('close', (code, signal) => {
      info.finishedAt = new Date().toISOString();
      info.code = code;
      info.state = info.state === 'stopped' || signal ? 'stopped' : code === 0 ? 'done' : 'failed';
      send({ event: 'job.exit', data: info });
    });
    return info;
  };

  // ---- methods ----

  const handlers: { [M in MethodName]: (params: Params<M>) => unknown } = {
    hello: () => ({ protocol: PROTOCOL_VERSION, version: options.version ?? null, node: process.versions.node, pid: process.pid }),

    'projects.list': () => {
      try {
        discoverProjects();
      } catch {
        // The list is correct without the search.
      }
      return groupProjects(listProjects());
    },
    'projects.add': ({ path: given, nested }) => {
      const file = configPathOf(given);
      openProject(file); // a file that does not load is not added
      const failed: { config: string; error: string }[] = [];
      const added = [file, ...(nested ? findNestedConfigs(path.dirname(file)) : [])].filter((config) => {
        try {
          openProject(config);
        } catch (error) {
          // A nested project that does not load does not stop the others.
          failed.push({ config, error: error instanceof Error ? error.message : String(error) });
          return false;
        }
        return addProject(config, true);
      });
      return { config: file, added, failed };
    },
    'projects.remove': ({ config }) => {
      watchers.get(path.resolve(config))?.close();
      watchers.delete(path.resolve(config));
      return { removed: forgetProject(config) };
    },

    'project.snapshot': ({ config, watch: watched }) => {
      const opened = project(config);
      if (watched !== false) watch(opened.config.configPath, opened);
      return projectSnapshot(opened, options.provider);
    },
    'project.unwatch': ({ config }) => {
      const file = path.resolve(config);
      watchers.get(file)?.close();
      return { unwatched: watchers.delete(file) };
    },

    'quota.get': ({ config }) => {
      const first = config ?? listProjects().find((p) => p.ok)?.config;
      if (!first) return { quota: null, pausedUntil: 0 };
      const { quota, pausedUntil } = projectSnapshot(project(first), options.provider, false);
      return { quota, pausedUntil };
    },
    'health.get': async ({ config }) => ({ checks: await runDoctor(config ? project(config).config.configPath : undefined) }),

    'target.detail': ({ config, target }) => targetDetail(project(config), target),
    'target.scene': ({ config, target }) => stageData(project(config), target),
    'stage.export': ({ config, ...options }) => stageExport(project(config), options),

    'queue.add': async ({ config, entries, refs, priority, by, session }) => {
      const opened = project(config);
      const results = await addEntries(opened.config, opened.manifest, entries.map((entry) => ({ ...entry, refs, priority })), by ?? 'ukiyo app', session);
      // The app adds entries only. A session starts the queue with `ukiyo queue run`.
      return { results };
    },
    'queue.remove': async ({ config, keys = [], done }) => ({ lines: await removeEntries(project(config).config, keys, done) }),
    'queue.retry': async ({ config, keys }) => {
      const opened = project(config);
      return { lines: await retryEntries(opened.config, opened.manifest, keys) };
    },
    'queue.priority': async ({ config, id, priority }) => {
      const found = await mutateQueue(project(config).config, (queue) => {
        const entry = queue.entries.find((e) => e.id === id);
        if (entry && entry.status === 'queued') entry.priority = priority;
        return Boolean(entry && entry.status === 'queued');
      });
      if (!found) throw new Error(`No queued entry ${id}`);
      return { id, priority };
    },
    'queue.log': ({ config, lines = 200 }) => {
      const { log } = queueSnapshot(project(config));
      if (!fs.existsSync(log)) return { file: log, lines: [] };
      // The log grows by a few lines for each entry, so the whole file is small.
      return { file: log, lines: fs.readFileSync(log, 'utf8').trimEnd().split('\n').slice(-lines) };
    },

    'review.assets': ({ config, target, assets = [], status, note }) => {
      if (status === 'rejected' && !note?.trim()) throw new Error('A reject needs a note: say why, or what to change');
      const opened = project(config);
      return reviewAssets(opened.config, opened.manifest, { target, assets, status, note });
    },
    'review.items': ({ config, status }) => reviewItems(project(config), status),
    'review.lights': ({ config, target, asset, status, note }) => {
      if (status === 'rejected' && !note?.trim()) throw new Error('A reject needs a note: say why, or what to change');
      const opened = project(config);
      applyLightsChange(opened.config, opened.manifest, { target, asset, status, note });
      return { target, asset, status };
    },
    'review.effects': ({ config, target, asset, status, note }) => {
      if (status === 'rejected' && !note?.trim()) throw new Error('A reject needs a note: say why, or what to change');
      const opened = project(config);
      applyEffectsChange(opened.config, opened.manifest, { target, asset, status, note });
      return { target, asset, status };
    },
    'review.plan': ({ config, target, status, note }) => {
      if (status === 'rejected' && !note?.trim()) throw new Error('A reject needs a note: say why, or what to change');
      const opened = project(config);
      const found = opened.manifest.find((t) => t.target === target);
      if (!found) throw new Error(`Unknown target "${target}"`);
      if (found.compose !== 'split') throw new Error(`${target} is not a split target, so it has no part plan`);
      applyPlanChange(opened.config, opened.manifest, { target, status, note });
      return { target, status };
    },

    'job.start': (params) => startJob(params),
    'job.stop': ({ id }) => {
      const job = jobs.get(id);
      if (!job) throw new Error(`No job ${id}`);
      if (job.info.state === 'running') {
        job.info.state = 'stopped';
        job.child.kill('SIGTERM');
      }
      return job.info;
    },
    'job.list': () => [...jobs.values()].map(({ info, lines }) => ({ ...info, lines })),
  };

  const handle = async (text: string): Promise<void> => {
    let id: number | string | null = null;
    try {
      const request = requestSchema.parse(JSON.parse(text));
      id = request.id;
      if (!Object.hasOwn(methods, request.method)) throw new Error(`Unknown method "${request.method}"`);
      const method = request.method as MethodName;
      const params = methods[method].safeParse(request.params ?? {});
      if (!params.success) throw new Error(`${method}: ${params.error.issues.map((issue) => `${issue.path.join('.') || 'params'}: ${issue.message}`).join('; ')}`);
      const result = await (handlers[method] as (params: unknown) => unknown)(params.data);
      send({ id, ok: true, result: result ?? null });
    } catch (error) {
      send({ id, ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  };

  const lines = readline.createInterface({ input });
  const pending = new Set<Promise<void>>();
  for await (const line of lines) {
    if (!line.trim()) continue;
    const work = handle(line);
    pending.add(work);
    void work.finally(() => pending.delete(work));
  }
  // The app closed its end. Stop the jobs that it started. Queue runs are not jobs and continue.
  await Promise.all(pending);
  for (const watcher of watchers.values()) watcher.close();
  for (const { info, child } of jobs.values()) if (info.state === 'running') child.kill('SIGTERM');
}
