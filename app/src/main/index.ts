import { app, BrowserWindow, clipboard, ClipboardItem, dialog, ipcMain, nativeImage, nativeTheme, net, Notification, shell } from 'electron';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Bridge, cliPath } from './bridge';
import { handleFiles, registerScheme, setFileRoots } from './files';
import { notices, summarize, type Summary } from './summary';
import { createTray } from './tray';
import type { ProjectSnapshot } from '@core/bridge/snapshot';

registerScheme();

let window: BrowserWindow | null = null;
const send = (channel: string, payload: unknown) => {
  for (const win of BrowserWindow.getAllWindows()) if (!win.isDestroyed()) win.webContents.send(channel, payload);
};
const bridge = new Bridge((event) => {
  send('ukiyo:event', event);
  // A change on disk or a finished job changes what the menu bar item shows.
  if (event.event === 'changed' || event.event === 'job.exit' || event.event === 'bridge.stopped') {
    kept.clear();
    soon();
  }
});
const checking = Boolean(process.env.UKIYO_PROOF_OUT || process.env.UKIYO_SHOT);
const preload = path.join(__dirname, '../preload/index.js');
const page = (win: BrowserWindow, name: string) => (process.env.ELECTRON_RENDERER_URL ? win.loadURL(`${process.env.ELECTRON_RENDERER_URL}/${name}`) : win.loadFile(path.join(__dirname, '../renderer', name)));

// ---- version check ----

const RELEASES = 'https://github.com/wynlo/ukiyo/releases';
let update: { version: string; url: string } | null = null;

/** `a` is a later version than `b`. Both are numbers with dots. */
const later = (a: string, b: string): boolean => {
  const [x, y] = [a, b].map((version) => version.split('.').map((part) => Number.parseInt(part, 10) || 0));
  for (let i = 0; i < Math.max(x!.length, y!.length); i += 1) if ((x![i] ?? 0) !== (y![i] ?? 0)) return (x![i] ?? 0) > (y![i] ?? 0);
  return false;
};

/**
 * The build is not signed, so it cannot update itself. The app reads the newest
 * release and shows a link. The request contains no user data and no project data.
 */
async function checkVersion(): Promise<void> {
  if (!app.isPackaged) return;
  try {
    const response = await net.fetch('https://api.github.com/repos/wynlo/ukiyo/releases/latest', { headers: { accept: 'application/vnd.github+json' } });
    if (!response.ok) return;
    const { tag_name: tag } = (await response.json()) as { tag_name?: unknown };
    const version = typeof tag === 'string' ? tag.replace(/^[^\d]*/, '') : '';
    if (!/^\d+(\.\d+)*$/.test(version)) return;
    update = later(version, app.getVersion()) ? { version, url: `${RELEASES}/latest` } : null;
    send('ukiyo:event', { event: 'app.update', data: update });
  } catch {
    // No network. The next check is in 24 hours.
  }
}

// ---- settings ----

type Settings = { muted: boolean };
const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
let settings: Settings = { muted: false };
const loadSettings = () => {
  try {
    settings = { ...settings, ...(JSON.parse(fs.readFileSync(settingsFile(), 'utf8')) as Partial<Settings>) };
  } catch {
    // no settings yet
  }
};
const saveSettings = () => {
  fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
  fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2));
};

// ---- menu bar summary ----

let tray: ReturnType<typeof createTray> | null = null;
let summary: Summary | null = null;
let refreshing: Promise<Summary | null> | null = null;
let timer: NodeJS.Timeout | undefined;

const openMain = (view?: string) => {
  if (!window) createWindow();
  else {
    window.show();
    window.focus();
  }
  if (view) {
    const go = () => send('ukiyo:event', { event: 'navigate', data: { view } });
    if (window!.webContents.isLoading()) window!.webContents.once('did-finish-load', go);
    else go();
  }
  tray?.hide();
};

async function refreshSummary(): Promise<Summary | null> {
  refreshing ??= (async () => {
    try {
      const groups = await projects();
      const snapshots = new Map<string, ProjectSnapshot | Error>();
      await Promise.all(
        groups.map(async (group) => {
          const lead = group.projects.find((p) => p.ok);
          if (!lead) return;
          try {
            snapshots.set(lead.config, await snapshotOf(lead.config));
          } catch (error) {
            snapshots.set(lead.config, error instanceof Error ? error : new Error(String(error)));
          }
        }),
      );
      const next = summarize(groups as never, snapshots);
      if (!settings.muted && !checking && Notification.isSupported()) {
        for (const notice of notices(summary, next)) {
          const note = new Notification({ title: notice.title, body: notice.body, icon: nativeImage.createFromPath(path.join(app.getAppPath(), 'resources', 'icon.png')) });
          note.on('click', () => openMain(notice.view));
          note.show();
        }
      }
      summary = next;
      tray?.update(summary);
      send('ukiyo:event', { event: 'summary', data: summary });
    } catch {
      // The bridge is restarting. The next refresh has the data.
    } finally {
      refreshing = null;
    }
    return summary;
  })();
  return refreshing;
}

/** Schedules one refresh for a burst of change events. */
function soon(): void {
  clearTimeout(timer);
  timer = setTimeout(() => void refreshSummary(), 800);
}

/**
 * One snapshot request for each project at a time. The window and the menu bar
 * summary ask for the same data, and a large project takes about a second.
 */
const kept = new Map<string, { at: number; value: Promise<ProjectSnapshot> }>();
function snapshotOf(config: string): Promise<ProjectSnapshot> {
  const known = kept.get(config);
  if (known && Date.now() - known.at < 1500) return known.value;
  const value = bridge.call('project.snapshot', { config }) as Promise<ProjectSnapshot>;
  kept.set(config, { at: Date.now(), value });
  // A failed request is not kept.
  value.catch(() => (kept.get(config)?.value === value ? kept.delete(config) : undefined));
  return value;
}

type Group = { manifest: string; projects: { config: string; ok: boolean; root?: string; out?: string; atlas?: string; manifest?: string }[] };

/** After each change of the project list, the file protocol gets the art folders of the listed projects. */
async function projects(): Promise<Group[]> {
  const groups = (await bridge.call('projects.list')) as Group[];
  setFileRoots(groups.flatMap((g) => g.projects.flatMap((p) => [p.out, p.atlas, p.manifest ? path.join(path.dirname(p.manifest), 'proofs') : undefined])));
  return groups;
}

const which = (name: string): string | null => {
  for (const dir of bridge.path.split(':')) {
    const file = path.join(dir, name);
    try {
      fs.accessSync(file, fs.constants.X_OK);
      return file;
    } catch {
      // next folder
    }
  }
  return null;
};

/** The requests the main process answers itself. Every other request goes to the bridge. */
const local: Record<string, (params: any) => unknown> = {
  'app.info': () => ({ version: app.getVersion(), packaged: app.isPackaged, cli: cliPath(), electron: process.versions.electron, dark: nativeTheme.shouldUseDarkColors, update }),
  'app.openRelease': () => {
    void shell.openExternal(`${RELEASES}/latest`);
    return true;
  },
  'app.pickFolder': async () => {
    const result = await dialog.showOpenDialog(window!, { title: 'Choose a project folder', message: 'Choose the folder that holds ukiyo.json', properties: ['openDirectory'] });
    return result.canceled ? null : (result.filePaths[0] ?? null);
  },
  'app.setup': () => {
    const codex = which('codex');
    let version: string | null = null;
    if (codex) {
      try {
        version = execFileSync(codex, ['--version'], { encoding: 'utf8', timeout: 5000, env: { ...process.env, PATH: bridge.path } }).trim();
      } catch {
        version = null;
      }
    }
    const home = process.env.CODEX_HOME ?? path.join(app.getPath('home'), '.codex');
    return { codex, version, login: fs.existsSync(path.join(home, 'auth.json')) };
  },
  'app.copy': ({ text }: { text: string }) => {
    clipboard.writeText(String(text));
    return true;
  },
  'app.reveal': ({ file }: { file: string }) => {
    shell.showItemInFolder(String(file));
    return true;
  },
  'app.openSession': ({ session }: { session: string }) => {
    // Only a session id goes into the link.
    if (!/^local_[0-9a-f-]{36}$/.test(String(session))) throw new Error('Not a session id');
    void shell.openExternal(`claude://claude.ai/epitaxy/${session}`);
    return true;
  },
  'app.sessions': ({ ids }: { ids: string[] }) => {
    // The titles of Claude sessions, from the session files of the Claude desktop app. A session with no file has no title.
    const root = path.join(app.getPath('appData'), 'Claude', 'claude-code-sessions');
    const wanted = new Set((Array.isArray(ids) ? ids : []).filter((id) => /^local_[0-9a-f-]{36}$/.test(String(id))));
    const titles: Record<string, string> = {};
    const folders = (dir: string) => {
      try {
        return fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => path.join(dir, entry.name));
      } catch {
        return [];
      }
    };
    for (const dir of folders(root).flatMap(folders)) {
      for (const id of wanted) {
        if (titles[id]) continue;
        try {
          const { title } = JSON.parse(fs.readFileSync(path.join(dir, `${id}.json`), 'utf8')) as { title?: unknown };
          if (typeof title === 'string' && title.trim()) titles[id] = title.trim().slice(0, 120);
        } catch {
          // not in this folder
        }
      }
    }
    return titles;
  },
  'app.exportStage': async ({ to, ...params }: { to: 'file' | 'clipboard' } & Record<string, unknown>) => {
    const made = (await bridge.call('stage.export', params)) as { name: string; mime: string; base64: string; width: number; height: number };
    const bytes = Buffer.from(made.base64, 'base64');
    const size = { name: made.name, width: made.width, height: made.height };
    if (to === 'clipboard') {
      if (made.mime !== 'image/png') throw new Error('Only a PNG goes to the clipboard');
      await clipboard.write([new ClipboardItem({ 'image/png': new Blob([new Uint8Array(bytes)], { type: 'image/png' }) })]);
      return { ...size, file: null };
    }
    const result = await dialog.showSaveDialog(window!, { title: 'Export', defaultPath: path.join(app.getPath('downloads'), made.name), filters: [made.mime === 'image/png' ? { name: 'PNG image', extensions: ['png'] } : { name: 'GIF image', extensions: ['gif'] }] });
    if (result.canceled || !result.filePath) return null;
    fs.writeFileSync(result.filePath, bytes);
    return { ...size, file: result.filePath };
  },
  'app.summary': async ({ fresh }: { fresh?: boolean }) => (fresh || !summary ? refreshSummary() : summary),
  'app.open': ({ view }: { view?: string }) => {
    openMain(typeof view === 'string' ? view : undefined);
    return true;
  },
  'app.hidePanel': () => {
    tray?.hide();
    return true;
  },
  'app.quit': () => {
    app.quit();
    return true;
  },
  'app.terminal': ({ command }: { command: 'codex login' }) => {
    if (command !== 'codex login') throw new Error('Not a setup command');
    execFileSync('osascript', ['-e', 'tell application "Terminal" to activate', '-e', `tell application "Terminal" to do script "${command}"`]);
    return true;
  },
};

ipcMain.handle('ukiyo:call', async (_event, method: unknown, params: unknown) => {
  if (typeof method !== 'string') throw new Error('A request needs a method');
  if (Object.hasOwn(local, method)) return local[method]!(params ?? {});
  if (method === 'projects.list') return projects();
  const asked = params as { config?: unknown; watch?: unknown } | null;
  if (method === 'project.snapshot' && typeof asked?.config === 'string' && asked.watch === undefined) return snapshotOf(asked.config);
  const result = await bridge.call(method, params ?? {});
  // A change by the app makes the kept snapshots old.
  if (/^(projects|queue|review|job)\.(?!list|log)/.test(method)) kept.clear();
  if (method === 'projects.add' || method === 'projects.remove') await projects();
  // An action in the app changes the queue, so refresh the menu bar item.
  if (/^(projects|queue|review|job)\.(?!list|log)/.test(method)) soon();
  return result;
});

function createWindow(): void {
  window = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 960,
    minHeight: 600,
    show: false,
    backgroundColor: '#0F1012',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 16, y: 18 },
    webPreferences: { preload, contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  void app.dock?.show();
  window.once('ready-to-show', () => (process.env.UKIYO_SHOT ? undefined : window?.show()));
  // The app shows its own pages only. A link opens in the browser.
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) void shell.openExternal(url);
    return { action: 'deny' };
  });
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  void page(window, 'index.html');
  window.on('closed', () => {
    window = null;
    // The app stays in the menu bar. The Dock icon shows only while the window is open.
    if (tray) app.dock?.hide();
  });
}

/** Checks of the build. `UKIYO_PROOF_OUT`: what the bundled bridge answers. `UKIYO_SHOT`: a picture of the window. */
async function selfCheck(): Promise<boolean> {
  if (process.env.UKIYO_PROOF_OUT) {
    const result: Record<string, unknown> = { cli: cliPath(), packaged: app.isPackaged, electron: process.versions.electron };
    try {
      result.replies = [await bridge.call('hello'), await bridge.call('health.get')];
    } catch (error) {
      result.error = String(error);
    }
    result.stderr = bridge.stderr;
    fs.writeFileSync(process.env.UKIYO_PROOF_OUT, JSON.stringify(result, null, 2));
    app.exit(result.error ? 1 : 0);
    return true;
  }
  if (process.env.UKIYO_SHOT) {
    let win: BrowserWindow;
    if (process.env.UKIYO_SHOT_PANEL) {
      // The panel as a plain window: a picture of it needs no menu bar.
      win = new BrowserWindow({ width: 380, height: 540, show: false, frame: false, transparent: true, webPreferences: { preload, contextIsolation: true, sandbox: true, nodeIntegration: false } });
      void page(win, 'panel.html');
    } else {
      createWindow();
      win = window!;
      win.setSize(Number(process.env.UKIYO_SHOT_W ?? 1280), Number(process.env.UKIYO_SHOT_H ?? 820));
    }
    win.showInactive();
    await new Promise<void>((resolve) => win.webContents.once('did-finish-load', () => resolve()));
    if (process.env.UKIYO_SHOT_JS) await win.webContents.executeJavaScript(process.env.UKIYO_SHOT_JS);
    await new Promise((resolve) => setTimeout(resolve, Number(process.env.UKIYO_SHOT_WAIT ?? 4000)));
    fs.writeFileSync(process.env.UKIYO_SHOT, (await win.webContents.capturePage()).toPNG());
    app.exit(0);
    return true;
  }
  return false;
}

// A second start shows the window of the running app.
const second = !checking && !app.requestSingleInstanceLock();
if (second) app.quit();
app.on('second-instance', () => openMain());

void app.whenReady().then(async () => {
  if (second) return;
  handleFiles();
  loadSettings();
  if (await selfCheck()) return;
  tray = createTray({
    preload,
    load: (win) => void page(win, 'panel.html'),
    openMain: () => openMain(),
    settings: () => ({ muted: settings.muted, openAtLogin: app.getLoginItemSettings().openAtLogin }),
    setMuted: (muted) => {
      settings.muted = muted;
      saveSettings();
    },
    setOpenAtLogin: (openAtLogin) => app.setLoginItemSettings({ openAtLogin }),
    onShow: () => void refreshSummary(),
  });
  // Started at login: the menu bar item only.
  if (app.getLoginItemSettings().wasOpenedAtLogin) app.dock?.hide();
  else createWindow();
  void refreshSummary();
  // The state of the queue and the quota change with no file event.
  setInterval(() => void refreshSummary(), 60_000);
  void checkVersion();
  setInterval(() => void checkVersion(), 24 * 60 * 60 * 1000);
  app.on('activate', () => openMain());
});

// The menu bar item keeps the app running. "Quit Ukiyo" ends it. A queue that a session runs is a separate process and continues.
app.on('window-all-closed', () => {
  if (checking) app.quit();
});
app.on('before-quit', () => bridge.stop());
