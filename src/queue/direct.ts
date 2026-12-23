import fs from 'node:fs';
import path from 'node:path';
import type { ResolvedConfig } from '../config.js';
import { processStart, sameProcess } from '../lock.js';
import type { PipelineEvent } from '../pipeline/types.js';
import { addedSession, ensureQueueDir, queuePaths, type QueueCommand } from './store.js';

/**
 * A `gen`, `animate` or `edit` command that runs outside the queue. The
 * command writes `direct-<pid>.json` in the queue folder when it starts and
 * removes the file when it ends. The desktop app reads these files to show
 * work that has no queue entry.
 */
export type DirectRun = {
  pid: number;
  /** When the process started (`ps`). A file whose pid went to another process is ignored. */
  born?: string | null;
  command: QueueCommand;
  /** The targets of the command line. Empty for a `gen` or an `animate` of every target. */
  targets: string[];
  asset?: string;
  /** The target of the last pipeline event. */
  current?: string;
  startedAt: string;
  by?: string;
  /** The Claude session of the process, when it is known. */
  session?: string;
};

const PREFIX = 'direct-';
export const isDirectFile = (name: string): boolean => name.startsWith(PREFIX) && name.endsWith('.json');

/** Records this process as a direct run. Call `end` when the command ends. A process that is killed leaves a file that `directRuns` removes. */
export function startDirect(config: ResolvedConfig, work: Pick<DirectRun, 'command' | 'targets' | 'asset'>): { event: (event: PipelineEvent) => void; end: () => void } {
  const none = { event: () => undefined, end: () => undefined };
  let file: string;
  const session = addedSession();
  const run: DirectRun = { pid: process.pid, born: processStart(process.pid), ...work, startedAt: new Date().toISOString(), ...(process.env.UKIYO_BY ? { by: process.env.UKIYO_BY } : {}), ...(session ? { session } : {}) };
  const write = () => {
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(run));
    fs.renameSync(tmp, file);
  };
  try {
    file = path.join(ensureQueueDir(config).dir, `${PREFIX}${process.pid}.json`);
    write();
  } catch {
    // The record is for the app only. The command runs without it.
    return none;
  }
  const end = () => fs.rmSync(file, { force: true });
  process.once('exit', end);
  return {
    event: (event) => {
      if (event.type !== 'start' || !('target' in event) || event.target === run.current) return;
      run.current = event.target;
      try {
        write();
      } catch {
        // The next event writes it.
      }
    },
    end,
  };
}

/** The direct runs of a project whose process is alive, oldest first. Removes the file of a process that is gone. */
export function directRuns(config: ResolvedConfig): DirectRun[] {
  const { dir } = queuePaths(config);
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter(isDirectFile);
  } catch {
    return [];
  }
  const runs: DirectRun[] = [];
  for (const name of names) {
    const file = path.join(dir, name);
    try {
      const run = JSON.parse(fs.readFileSync(file, 'utf8')) as DirectRun;
      if (sameProcess(run.pid, run.born)) runs.push(run);
      else fs.rmSync(file, { force: true });
    } catch {
      // The file is being written, or it is not a record.
    }
  }
  return runs.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
}
