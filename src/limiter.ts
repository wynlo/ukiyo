import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { takeLock } from './lock.js';

/**
 * One rate limit for every ukiyo process on the machine. Several sessions
 * can run ukiyo at once against one Codex login, and each used to keep its
 * own `concurrency` and `gapMs`, so together they sent more than either
 * setting allowed. The limiter keeps its state in files under
 * `~/.cache/ukiyo/limiter` (or `UKIYO_CACHE`):
 *
 * - `slot-<n>.lock` holds the pid of the process using slot n. A process
 *   takes a free slot (or one whose pid is gone) before a provider call and
 *   frees it after. There are `concurrency` slots.
 * - `last` holds the time of the last call. A call starts at least `gapMs`
 *   after it.
 * - `pause-<name>` holds a time before which no call with that name starts. A
 *   process that meets a quota limit writes the reset time here, so every
 *   process waits. The name is the provider and the scope of the limit: an
 *   image limit does not hold text calls, or calls to another provider.
 */
export type LimiterOptions = { concurrency: number; gapMs: number; dir?: string; pollMs?: number };

export function limiterDir(): string {
  return path.join(process.env.UKIYO_CACHE ?? path.join(os.homedir(), '.cache', 'ukiyo'), 'limiter');
}

const readNumber = (file: string): number => {
  try {
    return Number(fs.readFileSync(file, 'utf8').trim()) || 0;
  } catch {
    return 0;
  }
};

export function createLimiter(options: LimiterOptions) {
  const dir = options.dir ?? limiterDir();
  const poll = options.pollMs ?? 250;
  const slots = Math.max(1, options.concurrency);
  fs.mkdirSync(dir, { recursive: true });
  const slotFile = (n: number) => path.join(dir, `slot-${n}.lock`);
  const lastFile = path.join(dir, 'last');
  const pauseFile = (name: string) => path.join(dir, `pause-${name.replace(/[^a-z0-9-]+/gi, '_')}`);

  /** Takes a slot: creates its lock file exclusively, or takes over one whose owner is gone. */
  const tryTake = (): number | null => {
    for (let n = 0; n < slots; n += 1) {
      const file = slotFile(n);
      if (takeLock(file)) return n;
    }
    return null;
  };

  /** Writes a time before which no ukiyo process starts a call with this pause name. */
  const pauseUntil = (ms: number, name: string): void => {
    if (ms > readNumber(pauseFile(name))) fs.writeFileSync(pauseFile(name), String(ms));
  };

  /** The latest time before which no call with one of these pause names starts. 0 when there is none. */
  const pausedUntil = (names: readonly string[]): number => Math.max(0, ...names.map((name) => readNumber(pauseFile(name))));

  /** Runs `fn` when a slot is free, the gap has passed and none of the named pauses is set. */
  const run = async <T>(fn: () => Promise<T>, onWait: ((message: string) => void) | undefined, pauses: readonly string[]): Promise<T> => {
    let told = false;
    let slot: number | null = null;
    for (;;) {
      const pause = pausedUntil(pauses);
      if (pause > Date.now()) {
        if (!told && onWait) onWait(`Another ukiyo process met a quota limit. Waiting until ${new Date(pause).toLocaleTimeString()}.`);
        told = true;
        await sleep(Math.min(pause - Date.now(), 60000));
        continue;
      }
      slot = tryTake();
      if (slot === null) {
        if (!told && onWait) onWait('Waiting for a free provider slot (other ukiyo processes are generating).');
        told = true;
        await sleep(poll);
        continue;
      }
      const wait = readNumber(lastFile) + options.gapMs - Date.now();
      if (wait > 0) {
        fs.rmSync(slotFile(slot), { force: true });
        slot = null;
        await sleep(Math.min(wait, 60000));
        continue;
      }
      fs.writeFileSync(lastFile, String(Date.now()));
      break;
    }
    try {
      return await fn();
    } finally {
      fs.rmSync(slotFile(slot), { force: true });
    }
  };

  return { run, pauseUntil, pausedUntil, dir };
}

export type Limiter = ReturnType<typeof createLimiter>;
