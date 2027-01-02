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

export interface PresenterRecoveryTarget {
  display: Display;
  stealth: boolean;
  fillScreen: boolean;
  allowedDisplayIds?: readonly number[];
}

export interface PresenterWindowOptions {
  preload: string;
  getIconPath?: () => string | undefined;
  getInitialState: () => PresenterState;
  onUserClosed: () => void;
  onClearPointer?: () => void;
  onMovedToDisplay?: (display: Display) => void;
  getRecoveryTarget?: () => PresenterRecoveryTarget | null;
  crashWindowMs?: number;
  maxAutoRecreate?: number;
  crashBaseDelayMs?: number;
}

const DEFAULT_PRESENTER_CRASH_WINDOW_MS = 10_000;
const DEFAULT_PRESENTER_MAX_AUTO_RECREATE = 3;
const DEFAULT_PRESENTER_CRASH_BASE_DELAY_MS = 150;

interface PresenterWindowLifecycleState {
  suppressUserClosed: boolean;
  closedHandled: boolean;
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
  private readonly windowStates = new WeakMap<BrowserWindow, PresenterWindowLifecycleState>();
  private readonly crashTimestamps: number[] = [];
  private recreateTimer: NodeJS.Timeout | undefined;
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

  get isAutoRecreatePaused(): boolean {
    return Boolean(this.recreateTimer) || this.isCrashBreakerTripped();
  }

  resetCrashBreaker(): void {
    this.crashTimestamps.length = 0;
    this.clearRecreateTimer();
  }

  private clearRecreateTimer(): void {
    if (this.recreateTimer) {
      clearTimeout(this.recreateTimer);
      this.recreateTimer = undefined;
    }
  }

  private isCrashBreakerTripped(now = Date.now()): boolean {
    const windowMs = this.opts.crashWindowMs ?? DEFAULT_PRESENTER_CRASH_WINDOW_MS;
    const maxRecreate = this.opts.maxAutoRecreate ?? DEFAULT_PRESENTER_MAX_AUTO_RECREATE;
    while (this.crashTimestamps.length > 0 && now - this.crashTimestamps[0] > windowMs) {
      this.crashTimestamps.shift();
    }
    return this.crashTimestamps.length > maxRecreate;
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

    this.clearRecreateTimer();
    const winState: PresenterWindowLifecycleState = {
      suppressUserClosed: false,
      closedHandled: false,
    };
    this.windowStates.set(win, winState);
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
      if (this.win !== win || this.repositioningProgrammatically || this.fillScreen) return;
      this.schedulePersistBounds(win);
    });
    win.on('move', () => {
      if (this.win !== win || this.repositioningProgrammatically) return;
      if (!this.fillScreen) this.schedulePersistBounds(win);
      this.scheduleMoveCheck(win);
    });
    win.on('moved', () => {
      if (this.win !== win || this.repositioningProgrammatically) return;
      this.clearMoveCheckTimer();
      this.handleMoveSettled(win);
    });
    win.on('blur', () => {
      if (this.win === win) this.opts.onClearPointer?.();
    });
    win.on('hide', () => {
      if (this.win === win) this.opts.onClearPointer?.();
    });
    win.on('minimize', () => {
      if (this.win === win) this.opts.onClearPointer?.();
    });

    win.webContents.on('render-process-gone', (_event, details) => {
      if (winState.closedHandled) return;
      const alreadySuppressed = winState.suppressUserClosed;
      const wasCurrent = this.win === win;
      // Latch per-window guards before win.destroy() so subsequent sync/async 'closed'
      // never double-fires onUserClosed() or tears down a newer replacement window.
      winState.suppressUserClosed = true;
      winState.closedHandled = true;
      console.warn(`[presenter] renderer process gone (${details?.reason ?? 'unknown'})`);
      if (wasCurrent) {
        this.clearSaveTimer();
        this.clearMoveCheckTimer();
        this.opts.onClearPointer?.();
        this.win = null;
        this.winReady = false;
        this.displayId = null;
        this.pendingShow = false;
        this.pendingFocus = false;
      }
      if (!win.isDestroyed()) win.destroy();
      if (alreadySuppressed || !wasCurrent) return;

      const recoveryTarget = this.opts.getRecoveryTarget?.() ?? null;
      if (!recoveryTarget) {
        this.opts.onUserClosed();
        return;
      }
      const now = Date.now();
      const windowMs = this.opts.crashWindowMs ?? DEFAULT_PRESENTER_CRASH_WINDOW_MS;
      const maxRecreate = this.opts.maxAutoRecreate ?? DEFAULT_PRESENTER_MAX_AUTO_RECREATE;
      const baseDelayMs = this.opts.crashBaseDelayMs ?? DEFAULT_PRESENTER_CRASH_BASE_DELAY_MS;
      while (this.crashTimestamps.length > 0 && now - this.crashTimestamps[0] > windowMs) {
        this.crashTimestamps.shift();
      }
      this.crashTimestamps.push(now);
      if (this.crashTimestamps.length > maxRecreate) {
        this.clearRecreateTimer();
        console.warn(
          `[presenter] renderer crashed ${this.crashTimestamps.length} times within ${windowMs}ms; pausing auto-recreate`,
        );
        this.opts.onUserClosed();
        return;
      }
      this.clearRecreateTimer();
      const delayMs = baseDelayMs * 2 ** (this.crashTimestamps.length - 1);
      this.recreateTimer = setTimeout(() => {
        this.recreateTimer = undefined;
        if (this.win && !this.win.isDestroyed()) return;
        const latestTarget = this.opts.getRecoveryTarget?.() ?? null;
        if (!latestTarget) return;
        this.showOnDisplay(latestTarget.display, latestTarget.stealth, false, latestTarget.fillScreen);
        if (latestTarget.allowedDisplayIds) {
          this.enforceAllowedDisplays(latestTarget.allowedDisplayIds, latestTarget.display);
        }
      }, delayMs);
      this.recreateTimer.unref?.();
    });

    win.on('close', () => {
      if (this.win === win) {
        this.clearSaveTimer();
        this.clearMoveCheckTimer();
      }
      if (!winState.suppressUserClosed) {
        this.persistCurrentBounds(win);
      }
    });

    win.on('closed', () => {
      if (winState.closedHandled) return;
      winState.closedHandled = true;
      if (this.win === win) {
        this.clearSaveTimer();
        this.clearMoveCheckTimer();
        this.opts.onClearPointer?.();
        this.win = null;
        this.winReady = false;
        this.displayId = null;
        this.pendingShow = false;
        this.pendingFocus = false;
      }
      if (!winState.suppressUserClosed) {
        this.opts.onUserClosed();
      }
    });
  }

  hide(): void {
    this.clearMoveCheckTimer();
    this.clearRecreateTimer();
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
    this.clearRecreateTimer();
    this.pendingShow = false;
    this.pendingFocus = false;
    this.opts.onClearPointer?.();
    const win = this.win;
    if (win && !win.isDestroyed()) {
      this.persistCurrentBounds(win);
      const winState = this.windowStates.get(win);
      if (winState) {
        winState.suppressUserClosed = true;
      }
    }
    // Synchronously detach active window before invoking win.close(), whose 'closed' event
    // fires asynchronously in real Electron.
    this.win = null;
    this.winReady = false;
    this.displayId = null;
    if (!win || win.isDestroyed()) {
      return;
    }
    win.close();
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
