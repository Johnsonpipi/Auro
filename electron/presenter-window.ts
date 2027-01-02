import { tr } from './i18n';
import { randomUUID } from 'crypto';
import { app, BrowserWindow, screen, type Display } from 'electron';
import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'fs';
import * as path from 'path';
import { loadPage } from './pages';
import {
  resolvePresenterBounds,
  resolvePresenterFilledBounds,
  type PresenterRect,
} from './presenter-state';
import { clampOverlayDisplayId } from './window-visibility';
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
  onClearPointer?: () => void;
  onMovedToDisplay?: (display: Display) => void;
}

/**
 * Manages the Dual-Screen Presenter Console window ("演讲工作台").
 * Defaults to a 0ms borderless fill of the target speaker display's `workArea` (`fillScreen = true`),
 * supports instant toggle to a compact floating window (~1020×640 or user-resized bounds saved in
 * `presenter-window-state.json` without ever clobbering windowed bounds during fill-screen mode),
 * stays protected against screen capture (`setContentProtection`), and hides immediately on mirror-fuse
 * or unplug events.
 */
export class PresenterConsoleWindow {
  private win: BrowserWindow | null = null;
  private winReady = false;
  private displayId: number | null = null;
  private fillScreen = true;
  private closingProgrammatically = false;
  private pendingShow = false;
  private pendingFocus = false;
  private saveTimer: NodeJS.Timeout | undefined;
  private moveCheckTimer: NodeJS.Timeout | undefined;
  private repositioningProgrammatically = false;
  private lastSavedBounds: PresenterRect | null = null;

  constructor(private readonly opts: PresenterWindowOptions) {}

  isSender(contents: Electron.WebContents): boolean {
    return Boolean(this.win && !this.win.isDestroyed() && this.win.webContents === contents);
  }

  get visible(): boolean {
    return Boolean(this.win && !this.win.isDestroyed() && this.win.isVisible());
  }

  get isFillScreen(): boolean {
    return this.fillScreen;
  }

  getDisplayId(): number | null {
    const win = this.win;
    if (win && !win.isDestroyed()) {
      try {
        if (typeof screen?.getDisplayMatching === 'function') {
          const matched = screen.getDisplayMatching(win.getBounds());
          if (matched && typeof matched.id === 'number') {
            return matched.id;
          }
        }
      } catch {
        // Fall back to cached displayId if screen query is unavailable
      }
    }
    return this.displayId;
  }

  private clearSaveTimer(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = undefined;
    }
  }

  private clearMoveCheckTimer(): void {
    if (this.moveCheckTimer) {
      clearTimeout(this.moveCheckTimer);
      this.moveCheckTimer = undefined;
    }
  }

  private handleMoveSettled(win: BrowserWindow): void {
    if (this.win !== win || win.isDestroyed() || this.repositioningProgrammatically) return;
    if (typeof screen?.getDisplayMatching !== 'function') return;
    try {
      const display = screen.getDisplayMatching(win.getBounds());
      if (!display) return;
      this.displayId = display.id;
      this.opts.onMovedToDisplay?.(display);
    } catch {
      // Ignore screen lookup errors during shutdown/transitions
    }
  }

  private scheduleMoveCheck(win: BrowserWindow): void {
    this.clearMoveCheckTimer();
    this.moveCheckTimer = setTimeout(() => {
      this.moveCheckTimer = undefined;
      this.handleMoveSettled(win);
    }, 180);
    this.moveCheckTimer.unref?.();
  }

  enforceAllowedDisplays(allowedDisplayIds: readonly number[], fallbackDisplay: Display | null): boolean {
    const win = this.win;
    if (!win || win.isDestroyed()) return false;
    const currentId = this.getDisplayId();
    const { displayId, clamped } = clampOverlayDisplayId(
      currentId,
      allowedDisplayIds,
      fallbackDisplay?.id ?? null,
    );
    if (!clamped) return false;
    this.clearSaveTimer();
    this.clearMoveCheckTimer();
    if (displayId === null) {
      this.hide();
      return true;
    }
    let targetDisplay: Display | null = null;
    if (fallbackDisplay && fallbackDisplay.id === displayId) {
      targetDisplay = fallbackDisplay;
    } else if (typeof screen?.getAllDisplays === 'function') {
      targetDisplay = screen.getAllDisplays().find((d) => d.id === displayId) ?? fallbackDisplay;
    } else {
      targetDisplay = fallbackDisplay;
    }
    if (!targetDisplay) {
      this.hide();
      return true;
    }
    const nextBounds = this.fillScreen
      ? resolvePresenterFilledBounds(targetDisplay.workArea)
      : resolvePresenterBounds(targetDisplay.workArea, win.getNormalBounds(), false);
    this.repositioningProgrammatically = true;
    try {
      this.displayId = targetDisplay.id;
      if (typeof win.isMaximized === 'function' && win.isMaximized() && typeof win.unmaximize === 'function') {
        win.unmaximize();
      }
      win.setMinimumSize(nextBounds.minWidth, nextBounds.minHeight);
      win.setBounds({
        x: nextBounds.x,
        y: nextBounds.y,
        width: nextBounds.width,
        height: nextBounds.height,
      });
      if (!this.fillScreen) {
        this.lastSavedBounds = {
          x: nextBounds.x,
          y: nextBounds.y,
          width: nextBounds.width,
          height: nextBounds.height,
        };
      }
    } finally {
      this.repositioningProgrammatically = false;
    }
    this.opts.onClearPointer?.();
    return true;
  }

  private persistCurrentBounds(win: BrowserWindow): void {
    if (this.fillScreen) return;
    if (win.isDestroyed() || win.isMinimized() || win.isFullScreen()) return;
    if (typeof win.isMaximized === 'function' && win.isMaximized()) return;
    const rect = win.getNormalBounds();
    this.lastSavedBounds = rect;
    savePresenterBounds(rect);
  }

  private schedulePersistBounds(win: BrowserWindow): void {
    if (this.fillScreen) return;
    this.clearSaveTimer();
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      if (this.win === win) this.persistCurrentBounds(win);
    }, 350);
    this.saveTimer.unref?.();
  }

  setFillScreen(fill: boolean, display: Display): boolean {
    const nextFill = Boolean(fill);
    const prevFill = this.fillScreen;
    const win = this.win;
    if (!win || win.isDestroyed()) {
      this.fillScreen = nextFill;
      return this.fillScreen;
    }
    const moved = this.displayId !== display.id;
    if (!prevFill && !nextFill && !moved) {
      return this.fillScreen;
    }
    this.clearSaveTimer();
    // Preserve the current windowed geometry before expanding into fill-screen mode.
    if (!prevFill && nextFill) {
      this.persistCurrentBounds(win);
    }
    this.fillScreen = nextFill;
    this.clearMoveCheckTimer();
    this.displayId = display.id;
    const saved = this.lastSavedBounds ?? loadSavedPresenterBounds();
    const nextBounds = this.fillScreen
      ? resolvePresenterFilledBounds(display.workArea)
      : resolvePresenterBounds(display.workArea, saved, !moved);
    if (prevFill && nextFill && !moved) {
      const cur = win.getBounds();
      if (
        cur.x === nextBounds.x &&
        cur.y === nextBounds.y &&
        cur.width === nextBounds.width &&
        cur.height === nextBounds.height
      ) {
        return this.fillScreen;
      }
    }
    this.repositioningProgrammatically = true;
    try {
      if (typeof win.isMaximized === 'function' && win.isMaximized() && typeof win.unmaximize === 'function') {
        win.unmaximize();
      }
      win.setMinimumSize(nextBounds.minWidth, nextBounds.minHeight);
      win.setBounds({
        x: nextBounds.x,
        y: nextBounds.y,
        width: nextBounds.width,
        height: nextBounds.height,
      });
    } finally {
      this.repositioningProgrammatically = false;
    }
    this.opts.onClearPointer?.();
    return this.fillScreen;
  }

  showOnDisplay(display: Display, stealth: boolean, focus = false, fillScreen?: boolean): void {
    const prevFill = this.fillScreen;
    const nextFill = typeof fillScreen === 'boolean' ? fillScreen : this.fillScreen;
    if (this.win && !this.win.isDestroyed()) {
      const moved = this.displayId !== display.id;
      const fillChanged = prevFill !== nextFill;
      if (!prevFill && nextFill) {
        this.clearSaveTimer();
        this.persistCurrentBounds(this.win);
      }
      this.fillScreen = nextFill;
      this.displayId = display.id;
      this.win.setContentProtection(stealth);
      let needsGeometrySync = moved || fillChanged;
      let nextBounds: (PresenterRect & { minWidth: number; minHeight: number }) | null = null;
      if (this.fillScreen) {
        const filled = resolvePresenterFilledBounds(display.workArea);
        const cur = this.win.getBounds();
        if (
          needsGeometrySync ||
          cur.x !== filled.x ||
          cur.y !== filled.y ||
          cur.width !== filled.width ||
          cur.height !== filled.height
        ) {
          needsGeometrySync = true;
          nextBounds = filled;
        }
      } else if (fillChanged) {
        const saved = this.lastSavedBounds ?? loadSavedPresenterBounds();
        nextBounds = resolvePresenterBounds(display.workArea, saved, !moved);
      } else if (moved) {
        // When swapped to another display in windowed mode, preserve preferred size centered cleanly.
        const currentSize = this.win.getNormalBounds();
        nextBounds = resolvePresenterBounds(display.workArea, currentSize, false);
      }
      if (needsGeometrySync && nextBounds) {
        this.clearSaveTimer();
        this.repositioningProgrammatically = true;
        try {
          if (
            typeof this.win.isMaximized === 'function' &&
            this.win.isMaximized() &&
            typeof this.win.unmaximize === 'function'
          ) {
            this.win.unmaximize();
          }
          this.win.setMinimumSize(nextBounds.minWidth, nextBounds.minHeight);
          this.win.setBounds({
            x: nextBounds.x,
            y: nextBounds.y,
            width: nextBounds.width,
            height: nextBounds.height,
          });
        } finally {
          this.repositioningProgrammatically = false;
        }
        this.opts.onClearPointer?.();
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

    this.fillScreen = nextFill;
    const saved = this.lastSavedBounds ?? loadSavedPresenterBounds();
    const bounds = this.fillScreen
      ? resolvePresenterFilledBounds(display.workArea)
      : resolvePresenterBounds(display.workArea, saved, true);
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

    win.on('resize', () => {
      if (this.repositioningProgrammatically || this.fillScreen) return;
      this.schedulePersistBounds(win);
    });
    win.on('move', () => {
      if (this.repositioningProgrammatically) return;
      if (!this.fillScreen) this.schedulePersistBounds(win);
      this.scheduleMoveCheck(win);
    });
    win.on('moved', () => {
      if (this.repositioningProgrammatically) return;
      this.clearMoveCheckTimer();
      this.handleMoveSettled(win);
    });
    win.on('blur', () => {
      this.opts.onClearPointer?.();
    });
    win.on('hide', () => {
      this.opts.onClearPointer?.();
    });
    win.on('minimize', () => {
      this.opts.onClearPointer?.();
    });

    win.webContents.on('render-process-gone', (_event, details) => {
      console.warn(`[presenter] renderer process gone (${details?.reason ?? 'unknown'})`);
      this.clearSaveTimer();
      this.clearMoveCheckTimer();
      this.opts.onClearPointer?.();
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
      this.clearMoveCheckTimer();
      this.persistCurrentBounds(win);
    });

    win.on('closed', () => {
      this.clearSaveTimer();
      this.clearMoveCheckTimer();
      this.opts.onClearPointer?.();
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
    this.clearMoveCheckTimer();
    this.pendingShow = false;
    this.pendingFocus = false;
    this.opts.onClearPointer?.();
    if (this.win && !this.win.isDestroyed() && this.win.isVisible()) {
      this.win.hide();
    }
  }

  close(): void {
    this.clearSaveTimer();
    this.clearMoveCheckTimer();
    this.pendingShow = false;
    this.pendingFocus = false;
    this.opts.onClearPointer?.();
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
