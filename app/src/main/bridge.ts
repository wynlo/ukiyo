import { app } from 'electron';
import { spawn, type ChildProcess } from 'node:child_process';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import readline from 'node:readline';

/** The built CLI: inside the app when it is packaged, the repository build in development. */
export function cliPath(): string {
  return app.isPackaged ? path.join(process.resourcesPath, 'cli', 'dist', 'cli.js') : path.resolve(app.getAppPath(), '..', 'dist', 'cli.js');
}

/**
 * The PATH of the user's login shell. An app started from the Finder gets a
 * short PATH, and the CLI must find `codex` where a terminal finds it.
 */
function shellPath(): string {
  const extra = ['/opt/homebrew/bin', '/usr/local/bin', `${process.env.HOME}/.local/bin`, `${process.env.HOME}/.npm-global/bin`];
  let found = '';
  try {
    const shell = process.env.SHELL ?? '/bin/zsh';
    const out = execFileSync(shell, ['-ilc', 'printf "\\n__PATH__%s\\n" "$PATH"'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
    found = out.split('\n').find((line) => line.startsWith('__PATH__'))?.slice('__PATH__'.length) ?? '';
  } catch {
    // The shell did not start. The usual folders still apply.
  }
  return [...new Set([...found.split(':'), ...(process.env.PATH ?? '').split(':'), ...extra].filter(Boolean))].join(':');
}

export type BridgeEvent = { event: string; data: unknown };

/** The `ukiyo bridge` process and its requests. The next request starts it again after it ended. */
export class Bridge {
  private child: ChildProcess | null = null;
  private nextId = 0;
  private waiting = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private stopped = false;
  private readonly env: NodeJS.ProcessEnv;
  stderr = '';

  constructor(private readonly onEvent: (event: BridgeEvent) => void) {
    // The Node runtime of Electron runs the CLI, so no Node install is needed.
    this.env = { ...process.env, PATH: shellPath(), ELECTRON_RUN_AS_NODE: '1' };
  }

  get path(): string {
    return this.env.PATH ?? '';
  }

  private start(): ChildProcess {
    const child = spawn(process.execPath, [cliPath(), 'bridge'], { env: this.env, stdio: ['pipe', 'pipe', 'pipe'] });
    readline.createInterface({ input: child.stdout! }).on('line', (line) => {
      let message: { id?: number; ok?: boolean; result?: unknown; error?: string; event?: string; data?: unknown };
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      if (message.event) this.onEvent({ event: message.event, data: message.data });
      else if (typeof message.id === 'number') {
        const wait = this.waiting.get(message.id);
        this.waiting.delete(message.id);
        if (message.ok) wait?.resolve(message.result);
        else wait?.reject(new Error(message.error ?? 'The request failed'));
      }
    });
    child.stderr!.on('data', (chunk) => (this.stderr = (this.stderr + String(chunk)).slice(-4000)));
    const ended = (why: string) => {
      if (this.child !== child) return;
      this.child = null;
      for (const wait of this.waiting.values()) wait.reject(new Error(`The ukiyo bridge stopped (${why}). ${this.stderr.trim().split('\n').at(-1) ?? ''}`));
      this.waiting.clear();
      if (!this.stopped) this.onEvent({ event: 'bridge.stopped', data: { why } });
    };
    // A write to a process that ended gives an error on the stream. The close event rejects the open requests.
    child.stdin!.on('error', () => undefined);
    child.on('error', (error) => ended(error.message));
    child.on('close', (code) => ended(`exit ${code}`));
    return child;
  }

  call(method: string, params: unknown = {}): Promise<unknown> {
    if (this.stopped) return Promise.reject(new Error('The app is closing'));
    this.child ??= this.start();
    const id = (this.nextId += 1);
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      this.child!.stdin!.write(`${JSON.stringify({ id, method, params })}\n`);
    });
  }

  stop(): void {
    this.stopped = true;
    this.child?.stdin?.end();
  }
}
