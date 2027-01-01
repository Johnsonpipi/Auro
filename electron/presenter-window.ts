import { tr } from './i18n';
import { randomUUID } from 'crypto';
import { app, BrowserWindow, type Display } from 'electron';
import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'fs';
import * as path from 'path';
import { loadPage } from './pages';
import { resolvePresenterBounds, type PresenterRect } from './presenter-state';
import type { PresenterState } from './types';

const STATE_VERSION = 1;
const stateFile = () => path.join(app.getPath('userData'), 'presenter-window-state.json');

interface SavedPresenterBounds extends PresenterRect {
  version?: number;
}

function loadSavedPresenterBounds(): PresenterRect | null {
  try {
    const raw = JSON.parse(readFileSync(stateFile(), 'utf8')) as unknown;
    const saved = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Partial<SavedPresenterBounds>) : null;
    if (
      saved &&
      saved.version === STATE_VERSION &&
      [saved.x, saved.y, saved.width, saved.height].every((v) => typeof v === 'number' && Number.isFinite(v))
    ) {
      return { x: saved.x!, y: saved.y!, width: saved.width!, height: saved.height! };
    }
  } catch {
    // First launch or unreadable file: use compact default bounds
  }
  return null;
}

function savePresenterBounds(bounds: PresenterRect): void {
  const target = stateFile();
  const tmp = `${target}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const payload: SavedPresenterBounds = { version: STATE_VERSION, ...bounds };
    writeFileSync(tmp, JSON.stringify(payload));
    renameSync(tmp, target);
  } catch {
    try {
      unlinkSync(tmp);
    } catch {
      // ignore cleanup error
    }
  }
}

export interface PresenterWindowOptions {
  preload: string;
  getIconPath?: () => string | undefined;
  getInitialState: () => PresenterState;
  onUserClosed: () => void;
}

/**
 * Manages the Dual-Screen Presenter Console window ("演讲工作台").
 * Opens at a compact, comfortable default size (~1020×640, centered slightly toward the camera)
 * on the speaker's non-audience display, remembers user-resized bounds, stays protected against
 * screen capture (`setContentProtection`), and hides immediately on mirror-fuse or unplug events.
 */
export class PresenterConsoleWindow {
  private win: BrowserWindow | null = null;
  private winReady = false;
  private displayId: number | null = null;
  private closingProgrammatically = false;
  private pendingShow = false;
  private pendingFocus = false;
  private saveTimer: NodeJS.Timeout | undefined;
  private lastSavedBounds: PresenterRect | null = null;

  constructor(private readonly opts: PresenterWindowOptions) {}

  isSender(contents: Electron.WebContents): boolean {
    return Boolean(this.win && !this.win.isDestroyed() && this.win.webContents === contents);
  }

  get visible(): boolean {
    return Boolean(this.win && !this.win.isDestroyed() && this.win.isVisible());
  }

  private clearSaveTimer(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = undefined;
    }
  }

  private persistCurrentBounds(win: BrowserWindow): void {
    if (win.isDestroyed() || win.isMinimized() || win.isFullScreen()) return;
    const rect = win.getNormalBounds();
    this.lastSavedBounds = rect;
    savePresenterBounds(rect);
  }

  private schedulePersistBounds(win: BrowserWindow): void {
    this.clearSaveTimer();
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      if (this.win === win) this.persistCurrentBounds(win);
    }, 350);
    this.saveTimer.unref?.();
  }

  showOnDisplay(display: Display, stealth: boolean, focus = false): void {
    const saved = this.lastSavedBounds ?? loadSavedPresenterBounds();
    if (this.win && !this.win.isDestroyed()) {
      const moved = this.displayId !== display.id;
      this.displayId = display.id;
      this.win.setContentProtection(stealth);
      if (moved) {
        // When swapped to another display, preserve the user's preferred size centered cleanly on the new screen.
        const currentSize = this.win.getNormalBounds();
        const nextBounds = resolvePresenterBounds(display.workArea, currentSize, false);
        this.win.setMinimumSize(nextBounds.minWidth, nextBounds.minHeight);
        this.win.setBounds({
          x: nextBounds.x,
          y: nextBounds.y,
          width: nextBounds.width,
          height: nextBounds.height,
        });
      }
      if (this.winReady) {
        if (!this.win.isVisible()) {
          this.win.show();
        }
        if (focus) this.win.focus();
      } else {
        this.pendingShow = true;
        if (focus) this.pendingFocus = true;
      }
      return;
    }

    const bounds = resolvePresenterBounds(display.workArea, saved, true);
    const isMac = process.platform === 'darwin';
    const icon = this.opts.getIconPath?.();
    const win = new BrowserWindow({
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      minWidth: bounds.minWidth,
      minHeight: bounds.minHeight,
      title: tr('演讲工作台 · Auro'),
      ...(icon ? { icon } : {}),
      ...(isMac
        ? {
            titleBarStyle: 'hiddenInset',
            trafficLightPosition: { x: 18, y: 19 },
          }
        : {
            titleBarStyle: 'hidden',
          }),
      backgroundColor: '#0b0b0d',
      show: false,
      webPreferences: {
        preload: this.opts.preload,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
      },
    });

    this.win = win;
    this.winReady = false;
    this.displayId = display.id;
    this.pendingShow = true;
    this.pendingFocus = focus;
    win.setContentProtection(stealth);

    void loadPage(win, 'presenter').catch((err) => {
      if (!win.isDestroyed()) console.warn('[presenter] loadPage failed:', err);
    });

    win.once('ready-to-show', () => {
      if (this.win !== win || win.isDestroyed()) return;
      this.winReady = true;
      if (this.pendingShow) {
        win.show();
        if (this.pendingFocus) win.focus();
      }
      this.pendingShow = false;
      this.pendingFocus = false;
    });

    win.webContents.on('did-finish-load', () => {
      if (this.win !== win || win.isDestroyed()) return;
      this.sendState(this.opts.getInitialState());
    });

    win.on('resize', () => this.schedulePersistBounds(win));
    win.on('move', () => this.schedulePersistBounds(win));

    win.webContents.on('render-process-gone', (_event, details) => {
      console.warn(`[presenter] renderer process gone (${details?.reason ?? 'unknown'})`);
      this.clearSaveTimer();
      const wasProgrammatic = this.closingProgrammatically;
      if (this.win === win) {
        this.win = null;
        this.winReady = false;
        this.displayId = null;
      }
      if (!win.isDestroyed()) win.destroy();
      if (!wasProgrammatic) this.opts.onUserClosed();
    });

    win.on('close', () => {
      this.clearSaveTimer();
      this.persistCurrentBounds(win);
    });

    win.on('closed', () => {
      this.clearSaveTimer();
      const wasProgrammatic = this.closingProgrammatically;
      if (this.win === win) {
        this.win = null;
        this.winReady = false;
        this.displayId = null;
        this.pendingShow = false;
        this.pendingFocus = false;
      }
      if (!wasProgrammatic) {
        this.opts.onUserClosed();
      }
    });
  }

  hide(): void {
    this.pendingShow = false;
    this.pendingFocus = false;
    if (this.win && !this.win.isDestroyed() && this.win.isVisible()) {
      this.win.hide();
    }
  }

  close(): void {
    this.clearSaveTimer();
    this.pendingShow = false;
    this.pendingFocus = false;
    const win = this.win;
    if (!win || win.isDestroyed()) {
      this.win = null;
      this.winReady = false;
      this.displayId = null;
      return;
    }
    this.closingProgrammatically = true;
    try {
      win.close();
    } finally {
      this.closingProgrammatically = false;
      if (this.win === win) {
        this.win = null;
        this.winReady = false;
        this.displayId = null;
      }
    }
  }

  setStealth(stealth: boolean): void {
    if (this.win && !this.win.isDestroyed()) {
      this.win.setContentProtection(stealth);
    }
  }

  sendState(state: PresenterState): void {
    if (this.win && !this.win.isDestroyed() && !this.win.webContents.isDestroyed()) {
      this.win.webContents.send('presenter-state', state);
    }
  }

  refreshTitle(): void {
    if (this.win && !this.win.isDestroyed()) {
      this.win.setTitle(tr('演讲工作台 · Auro'));
    }
  }

  sendScroll(deltaPx: number): void {
    if (this.win && !this.win.isDestroyed() && !this.win.webContents.isDestroyed()) {
      this.win.webContents.send('presenter-scroll', deltaPx);
    }
  }
}
