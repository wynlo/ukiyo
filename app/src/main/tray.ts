import { app, BrowserWindow, Menu, nativeImage, screen, Tray } from 'electron';
import path from 'node:path';
import type { Summary } from './summary';

const PANEL = { width: 380, height: 540 };
/** A panel that was hidden for this time is destroyed. Its renderer process uses about 40 MB. */
const UNLOAD_MS = 120_000;
const resource = (name: string) => path.join(app.getAppPath(), 'resources', name);

export type TrayOptions = {
  preload: string;
  /** Loads the panel page into its window. */
  load: (win: BrowserWindow) => void;
  openMain: () => void;
  settings: () => { muted: boolean; openAtLogin: boolean };
  setMuted: (muted: boolean) => void;
  setOpenAtLogin: (open: boolean) => void;
  onShow: () => void;
};

const time = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/** One line for the tooltip: "1 running, 10 queued, quota resets at 23:52". */
export function tooltip(summary: Summary | null): string {
  if (!summary) return 'Ukiyo';
  const { totals } = summary;
  const parts = [totals.running && `${totals.running} running`, totals.queued && `${totals.queued} queued`, totals.blocked && `${totals.blocked} blocked`, totals.problems && `${totals.problems} failed`, totals.pending && `${totals.pending} to review`].filter(Boolean);
  if (summary.pausedUntil > Date.now()) parts.push(`quota resets at ${time(summary.pausedUntil)}`);
  return parts.length ? `Ukiyo: ${parts.join(', ')}` : 'Ukiyo: no open work';
}

/** The menu bar item: an icon with the review count, and a panel under it. */
export function createTray(options: TrayOptions) {
  const images = {
    idle: nativeImage.createFromPath(resource('trayTemplate.png')),
    busy: nativeImage.createFromPath(resource('trayBusyTemplate.png')),
    attention: nativeImage.createFromPath(resource('trayAttention.png')),
  };
  images.idle.setTemplateImage(true);
  images.busy.setTemplateImage(true);

  const tray = new Tray(images.idle);
  tray.setToolTip('Ukiyo');
  let panel: BrowserWindow | null = null;
  let hiddenAt = 0;
  let unload: NodeJS.Timeout | undefined;
  /** False after `hide`. A panel that loads its page shows only when this is true. */
  let wanted = false;

  const place = (win: BrowserWindow) => {
    const icon = tray.getBounds();
    const area = screen.getDisplayNearestPoint({ x: icon.x, y: icon.y }).workArea;
    const x = Math.round(Math.min(Math.max(icon.x + icon.width / 2 - PANEL.width / 2, area.x + 8), area.x + area.width - PANEL.width - 8));
    win.setPosition(x, Math.round(icon.y + icon.height + 6), false);
  };

  const ensurePanel = (): BrowserWindow => {
    if (panel && !panel.isDestroyed()) return panel;
    panel = new BrowserWindow({
      ...PANEL,
      show: false,
      frame: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      transparent: true,
      hasShadow: true,
      webPreferences: { preload: options.preload, contextIsolation: true, sandbox: true, nodeIntegration: false },
    });
    panel.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    panel.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    panel.webContents.on('will-navigate', (event) => event.preventDefault());
    panel.on('blur', () => hide());
    options.load(panel);
    return panel;
  };

  const hide = () => {
    wanted = false;
    if (!panel || panel.isDestroyed()) return;
    if (panel.isVisible()) {
      hiddenAt = Date.now();
      panel.hide();
    }
    clearTimeout(unload);
    unload = setTimeout(() => {
      if (!panel || panel.isDestroyed() || panel.isVisible()) return;
      panel.destroy();
      panel = null;
    }, UNLOAD_MS);
  };
  const show = () => {
    clearTimeout(unload);
    wanted = true;
    const win = ensurePanel();
    place(win);
    options.onShow();
    const reveal = () => {
      if (!wanted || win.isDestroyed() || win.isVisible()) return;
      win.show();
      win.focus();
    };
    // A new panel shows after its page loaded. A page that did not load shows too, so the click has a result.
    if (win.webContents.isLoading()) {
      win.webContents.once('did-finish-load', reveal);
      win.webContents.once('did-fail-load', reveal);
    } else reveal();
  };
  const toggle = () => {
    // A click on the icon while the panel is open moves the focus first, and the blur hides the panel.
    if (panel?.isVisible() || Date.now() - hiddenAt < 250) hide();
    else show();
  };

  tray.on('click', toggle);
  tray.on('right-click', () => {
    const { muted, openAtLogin } = options.settings();
    tray.popUpContextMenu(
      Menu.buildFromTemplate([
        { label: 'Open Ukiyo', click: options.openMain },
        { type: 'separator' },
        { label: 'Pause notifications', type: 'checkbox', checked: muted, click: (item) => options.setMuted(item.checked) },
        { label: 'Open at login', type: 'checkbox', checked: openAtLogin, click: (item) => options.setOpenAtLogin(item.checked) },
        { type: 'separator' },
        { label: 'Quit Ukiyo', click: () => app.quit() },
      ]),
    );
  });

  return {
    update(summary: Summary | null) {
      const totals = summary?.totals;
      const attention = Boolean(totals && totals.problems > 0);
      const busy = Boolean(totals && totals.running > 0);
      tray.setImage(attention ? images.attention : busy ? images.busy : images.idle);
      // The number beside the icon: the art that waits for review.
      tray.setTitle(totals?.pending ? ` ${totals.pending}` : '', { fontType: 'monospacedDigit' });
      tray.setToolTip(tooltip(summary));
    },
    hide,
    show,
    panel: ensurePanel,
    destroy: () => tray.destroy(),
  };
}
