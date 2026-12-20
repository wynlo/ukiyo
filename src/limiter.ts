import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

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

  /** Creates a file that must not exist. */
  const create = (file: string): boolean => {
    try {
      fs.writeFileSync(file, String(process.pid), { flag: 'wx' });
      return true;
    } catch {
      return false;
    }
  };
  const ageMs = (file: string): number => {
    try {
      return Date.now() - fs.statSync(file).mtimeMs;
    } catch {
      return 0;
    }
  };
  /** The owner of a lock is gone. A new lock with no pid yet belongs to a process that is writing it. */
  const abandoned = (file: string): boolean => {
    const owner = readNumber(file);
    return owner ? !alive(owner) : ageMs(file) > 5000;
  };

  /**
   * Replaces a lock whose owner is gone. The lock is replaced by a rename and
   * is never absent, and only the process that holds `<lock>.takeover` does
   * it, so two processes cannot both take the slot.
   */
  const takeOver = (file: string): boolean => {
    const guard = `${file}.takeover`;
    if (!create(guard)) {
      // Left by a process that stopped here. The next poll tries again.
      if (ageMs(guard) > 10000) fs.rmSync(guard, { force: true });
      return false;
    }
    try {
      if (!fs.existsSync(file) || !abandoned(file)) return false;
      const own = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(own, String(process.pid));
      fs.renameSync(own, file);
      return true;
    } finally {
      fs.rmSync(guard, { force: true });
    }
  };

  /** Takes a slot: creates its lock file exclusively, or takes over one whose owner is gone. */
  const tryTake = (): number | null => {
    for (let n = 0; n < slots; n += 1) {
      const file = slotFile(n);
      if (create(file) || (abandoned(file) && takeOver(file))) return n;
    }
    return null;
  };

  /** Writes a time before which no ukiyo process starts a call with this pause name. */
  const pauseUntil = (ms: number, name: string): void => {
    if (ms > readNumber(pauseFile(name))) fs.writeFileSync(pauseFile(name), String(ms));
  };

  /** Runs `fn` when a slot is free, the gap has passed and none of the named pauses is set. */
  const run = async <T>(fn: () => Promise<T>, onWait: ((message: string) => void) | undefined, pauses: readonly string[]): Promise<T> => {
    let told = false;
    let slot: number | null = null;
    for (;;) {
      const pause = Math.max(0, ...pauses.map((name) => readNumber(pauseFile(name))));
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

  return { run, pauseUntil, dir };
}

export type Limiter = ReturnType<typeof createLimiter>;
