import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

/**
 * Lock files shared by ukiyo processes. A lock is a file that holds the pid
 * of its owner. The limiter (`limiter.ts`) and the queue (`queue/`) use them.
 */

export function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * When a process started, as `ps` prints it, or null when `ps` cannot say (no such process, or no `ps`).
 * A pid can go to another process after a restart of the computer, and the start time tells the two apart.
 */
export function processStart(pid: number): string | null {
  try {
    return execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null;
  } catch {
    return null;
  }
}

/** The process `pid` is alive and is the one that started at `born`. Without `born`, or without `ps`, the pid decides. */
export function sameProcess(pid: number, born?: string | null): boolean {
  if (!alive(pid)) return false;
  const now = born ? processStart(pid) : null;
  return !born || now === null || now === born;
}

/** The pid at the start of a lock file, or 0. The file holds a number, or JSON with a `pid`. */
export function lockOwner(file: string): number {
  try {
    const text = fs.readFileSync(file, 'utf8').trim();
    if (text.startsWith('{')) return Number((JSON.parse(text) as { pid?: number }).pid) || 0;
    return Number(text) || 0;
  } catch {
    return 0;
  }
}

/** Creates a file that must not exist. */
export function createLock(file: string, content: string = String(process.pid)): boolean {
  try {
    fs.writeFileSync(file, content, { flag: 'wx' });
    return true;
  } catch {
    return false;
  }
}

export function ageMs(file: string): number {
  try {
    return Date.now() - fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

/** The owner of a lock is gone. A new lock with no pid yet belongs to a process that is writing it. */
export function abandoned(file: string): boolean {
  const owner = lockOwner(file);
  return owner ? !alive(owner) : ageMs(file) > 5000;
}

/**
 * Replaces a lock whose owner is gone. The lock is replaced by a rename and
 * is never absent, and only the process that holds `<lock>.takeover` does
 * it, so two processes cannot both take the lock. `stale` decides whether the
 * lock can be taken (default: `abandoned`).
 */
export function takeOver(file: string, content: string = String(process.pid), stale: (file: string) => boolean = abandoned): boolean {
  const guard = `${file}.takeover`;
  if (!createLock(guard)) {
    // Left by a process that stopped here. The next poll tries again.
    if (ageMs(guard) > 10000) fs.rmSync(guard, { force: true });
    return false;
  }
  try {
    if (!fs.existsSync(file) || !stale(file)) return false;
    const own = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(own, content);
    fs.renameSync(own, file);
    return true;
  } finally {
    fs.rmSync(guard, { force: true });
  }
}

/** Takes a lock: creates it, or takes over one whose owner is gone. */
export function takeLock(file: string, content: string = String(process.pid), stale: (file: string) => boolean = abandoned): boolean {
  return createLock(file, content) || (stale(file) && takeOver(file, content, stale));
}
