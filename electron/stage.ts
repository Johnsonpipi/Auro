import { tr } from './i18n';
import { BrowserWindow, screen } from 'electron';
import { EventEmitter } from 'events';
import { existsSync } from 'fs';
import { readFile, stat } from 'fs/promises';
import * as path from 'path';
import { deckTitle, isPdfPath } from './deck-match';
import { deckDir, isSafeDeckId } from './deck-store';
import { findInternalDisplay, isAnyDisplayMirrored } from './displays';
import { loadPage } from './pages';
import { readPdfSlides } from './pdf-slides';
import { resolveVisibleStageSlide, stepStageSlide } from './slide-pages';
import { sanitizeStagePointerPayload } from './stage-pointer';
import type { CardMode, Deck, PptState, StagePointerPayload, StageState } from './types';

const CLEAR_POINTER_PAYLOAD: Readonly<StagePointerPayload> = Object.freeze({
  visible: false,
  nx: 0,
  ny: 0,
  pressed: false,
  style: 'laser',
});

export function cachedDeckPdfPath(deck: Deck | null): string | null {
  if (!deck?.id || !isSafeDeckId(deck.id)) return null;
  const pdf = path.join(deckDir(deck.id), 'slides.pdf');
  return existsSync(pdf) ? pdf : null;
}

export function syncedStageHtmlPath(deck: Deck | null): string | null {
  if (!deck?.id || !isSafeDeckId(deck.id)) return null;
  const html = path.join(deckDir(deck.id), 'synced-stage', 'index.html');
  return existsSync(html) ? html : null;
}

export function syncedStageHtmlUrl(deck: Deck): string | null {
  if (!deck.studio?.studioId || !syncedStageHtmlPath(deck)) return null;
  const version = deck.studio.syncedAt || String(deck.pdfExportedAt ?? Date.now());
  return `studio://project/${encodeURIComponent(deck.studio.studioId)}/synced/${encodeURIComponent(deck.id)}/index.html?mode=present&v=${encodeURIComponent(version)}`;
}

export function canPresentInStage(sourcePath: string, deck: Deck | null): boolean {
  if (deck?.studio?.studioId && syncedStageHtmlPath(deck)) return true;
  if (cachedDeckPdfPath(deck)) return true;
  return isPdfPath(sourcePath);
}

export interface StageOptions {
  preload: string;
  getReferenceWindow?: () => BrowserWindow | null;
  getPreferredDisplay?: () => Electron.Display | null;
  getMirrorFused?: () => boolean;
  shouldYieldFocus?: () => boolean;
  onModeShortcut?: (mode: CardMode) => void;
  /**
   * When true (set by `electron/main.ts`), StagePlayer skips registering its own
   * `screen.on('display-*')` listeners so the host's topology-settled `moveToDisplay` /
   * `relocateDisplay` owns display relocation without racing `targetDisplayId` or
   * macOS `simpleFullScreen` transitions.
   */
  manageDisplayChangesExternally?: boolean;
}

// Built-in fullscreen presentation stage for PDF decks and Studio HTML decks.
// Unlike the HUD windows, content protection stays OFF here so projectors and screen-sharing apps capture the slides,
// while the HUD NSPanels float invisibly above at screen-saver level.
export class StagePlayer extends EventEmitter {
  private win: BrowserWindow | null = null;
  private winReady = false;
  private targetDisplayId: number | null = null;
  private current: StageState | null = null;
  private openingPromise: Promise<void> | null = null;
  private pendingOpens = new Set<{ deckId?: string; studioId?: string }>();
  private openSeq = 0;
  private closeSeq = 0;
  private focusConfirmTimer: NodeJS.Timeout | null = null;
  private readonly windowStates = new WeakMap<
    BrowserWindow,
    { closedHandled: boolean; cleanupScreenListeners?: () => void }
  >();

  constructor(private readonly opts: StageOptions) {
    super();
  }

  get active(): boolean {
    return Boolean(this.win && !this.win.isDestroyed() && this.current);
  }

  get isOpeningOrActive(): boolean {
    return this.active || Boolean(this.openingPromise) || this.pendingOpens.size > 0;
  }

  isStageSender(sender: Electron.WebContents): boolean {
    return Boolean(this.win && !this.win.isDestroyed() && this.win.webContents === sender);
  }

  stageState(): StageState | null {
    return this.active ? this.current : null;
  }

  closeIfMatching(match: { deckId?: string; studioId?: string }): boolean {
    const matchesPending = [...this.pendingOpens].some(
      (p) => Boolean((match.deckId && p.deckId === match.deckId) || (match.studioId && p.studioId === match.studioId)),
    );
    const matchesDeck = Boolean(match.deckId && this.current?.deckId === match.deckId);
    const matchesStudio = Boolean(match.studioId && this.current?.studioId === match.studioId);
    if (!matchesDeck && !matchesStudio && !matchesPending) return false;
    this.close();
    return true;
  }

  closeIfStudio(): boolean {
    const matchesPending = [...this.pendingOpens].some((p) => Boolean(p.studioId));
    const matchesCurrent = Boolean(this.current?.studioId);
    if (!matchesCurrent && !matchesPending) return false;
    this.close();
    return true;
  }

  pptState(): PptState {
    if (!this.active || !this.current) return { kind: 'none' };
    return {
      kind: 'show',
      slide: this.current.slide,
      total: this.current.total,
      name: this.current.name,
      path: this.current.sourcePath,
    };
  }

  async start(sourcePath: string, deck: Deck | null, fromSlide = 1): Promise<void> {
    const closeGen = this.closeSeq;
    const resolved = path.resolve(sourcePath);

    // If this Deck is linked to a Studio project and has a version-bound synced HTML snapshot,
    // present the synced 1920x1080 HTML snapshot (never the live unsynced Studio working copy).
    // Legacy synced decks without a synced HTML snapshot fall through to their synced slides.pdf.
    const safeFrom = typeof fromSlide === 'number' && Number.isFinite(fromSlide) ? fromSlide : 1;
    const hiddenSlides = deck?.slides.filter((s) => s.hidden).map((s) => s.index) ?? [];
    const syncedUrl = deck ? syncedStageHtmlUrl(deck) : null;
    if (deck?.studio?.studioId && syncedUrl) {
      const total = Math.max(1, deck.slides.length);
      const slide = resolveVisibleStageSlide(safeFrom, total, hiddenSlides, 1);
      await this.openWithState(
        {
          deckId: deck.id,
          studioId: deck.studio.studioId,
          kind: 'html',
          htmlUrl: syncedUrl,
          name: deck.name,
          sourcePath: resolved,
          slide,
          total,
          pdfVersion: deck.pdfExportedAt ?? Date.now(),
          ...(hiddenSlides.length ? { hiddenSlides } : {}),
        },
        closeGen,
      );
      return;
    }

    const pdfFile = cachedDeckPdfPath(deck) ?? (isPdfPath(resolved) ? resolved : null);
    if (!pdfFile) {
      throw new Error(tr('找不到可用于应用内放映的画面缓存，请先同步文稿或在「放映 ▾」菜单中改用 PowerPoint 放映'));
    }

    const pending = { deckId: deck?.id, studioId: deck?.studio?.studioId };
    this.pendingOpens.add(pending);
    try {
      let total = deck?.slides.length ?? 0;
      const name = deck?.name ?? path.basename(resolved);
      let pdfVersion = deck?.pdfExportedAt ?? 0;

      if (!total) {
        const slides = await readPdfSlides(pdfFile);
        if (closeGen !== this.closeSeq) return;
        total = slides.length;
      }
      if (!pdfVersion) {
        const info = await stat(pdfFile).catch(() => null);
        if (closeGen !== this.closeSeq) return;
        pdfVersion = info?.mtimeMs ?? Date.now();
      }
      if (closeGen !== this.closeSeq) return;

      const slide = resolveVisibleStageSlide(safeFrom, Math.max(1, total), hiddenSlides, 1);
      await this.openWithState(
        {
          deckId: deck?.id,
          kind: 'pdf',
          name,
          sourcePath: resolved,
          slide,
          total,
          pdfVersion,
          ...(hiddenSlides.length ? { hiddenSlides } : {}),
        },
        closeGen,
      );
    } finally {
      this.pendingOpens.delete(pending);
    }
  }

  async startStudioHtml(params: {
    studioId: string;
    htmlPath: string;
    name: string;
    total: number;
    deckId?: string;
    fromSlide?: number;
    hiddenSlides?: number[];
  }): Promise<void> {
    const closeGen = this.closeSeq;
    const total = Math.max(1, params.total);
    const safeFrom = typeof params.fromSlide === 'number' && Number.isFinite(params.fromSlide) ? params.fromSlide : 1;
    const hiddenSlides = Array.isArray(params.hiddenSlides)
      ? [
          ...new Set(
            params.hiddenSlides
              .filter((n): n is number => typeof n === 'number' && Number.isFinite(n))
              .map((n) => Math.round(n))
              .filter((n) => n >= 1 && n <= total),
          ),
        ]
      : [];
    const slide = resolveVisibleStageSlide(safeFrom, total, hiddenSlides, 1);
    await this.openWithState(
      {
        deckId: params.deckId,
        studioId: params.studioId,
        kind: 'html',
        htmlUrl: `studio://project/${encodeURIComponent(params.studioId)}/deck/index.html?mode=present&v=${Date.now()}`,
        name: params.name,
        sourcePath: path.resolve(params.htmlPath),
        slide,
        total,
        pdfVersion: Date.now(),
        ...(hiddenSlides.length ? { hiddenSlides } : {}),
      },
      closeGen,
    );
  }

  private async openWithState(nextState: StageState, closeGen: number): Promise<void> {
    const pending = { deckId: nextState.deckId, studioId: nextState.studioId };
    this.pendingOpens.add(pending);
    const prev = this.openingPromise;
    const next = (prev ? prev.catch(() => {}) : Promise.resolve()).then(() =>
      this.openWithStateLocked(nextState, closeGen),
    );
    this.openingPromise = next;
    try {
      await next;
    } finally {
      if (this.openingPromise === next) this.openingPromise = null;
      this.pendingOpens.delete(pending);
    }
  }

  private async openWithStateLocked(nextState: StageState, closeGen: number): Promise<void> {
    if (closeGen !== this.closeSeq) return;
    this.clearFocusConfirmTimer();
    const seq = ++this.openSeq;
    this.current = nextState;

    if (this.win && !this.win.isDestroyed()) {
      this.win.setTitle(tr('放映 · {0}', deckTitle(nextState.name)));
      const target = await this.pickTargetDisplay();
      if (seq !== this.openSeq || closeGen !== this.closeSeq || !this.win || this.win.isDestroyed()) return;
      this.targetDisplayId = target.id;
      if (this.winReady) {
        this.enterStageFullscreen(this.win, target.bounds);
        this.emit('shown');
      } else {
        this.win.setBounds(target.bounds);
      }
      this.pushToRenderer();
      this.emitState();
      return;
    }

    const target = await this.pickTargetDisplay();
    if (seq !== this.openSeq || closeGen !== this.closeSeq) {
      if (!this.win || this.win.isDestroyed()) this.current = null;
      return;
    }
    const win = new BrowserWindow({
      x: target.bounds.x,
      y: target.bounds.y,
      width: target.bounds.width,
      height: target.bounds.height,
      title: tr('放映 · {0}', deckTitle(nextState.name)),
      frame: false,
      backgroundColor: '#000000',
      autoHideMenuBar: true,
      movable: false,
      resizable: true,
      fullscreenable: true,
      show: false,
      webPreferences: {
        preload: this.opts.preload,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        autoplayPolicy: 'no-user-gesture-required',
      },
    });
    const winState: { closedHandled: boolean; cleanupScreenListeners?: () => void } = {
      closedHandled: false,
    };
    this.windowStates.set(win, winState);
    this.win = win;
    this.winReady = false;
    this.targetDisplayId = target.id;

    void loadPage(win, 'stage').catch((err) => {
      if (!win.isDestroyed()) console.warn('[stage] loadPage failed:', err);
    });

    const hasScreenEvents =
      !this.opts.manageDisplayChangesExternally &&
      typeof screen.on === 'function' &&
      typeof screen.removeListener === 'function';
    if (hasScreenEvents) {
      const syncDisplayBounds = () => {
        if (this.win !== win || win.isDestroyed()) return;
        void this.pickTargetDisplay()
          .then((nextTarget) => {
            if (this.win !== win || win.isDestroyed()) return;
            this.moveToDisplay(nextTarget, { emitShown: false });
          })
          .catch(() => {});
      };
      screen.on('display-added', syncDisplayBounds);
      screen.on('display-removed', syncDisplayBounds);
      screen.on('display-metrics-changed', syncDisplayBounds);
      winState.cleanupScreenListeners = () => {
        screen.removeListener('display-added', syncDisplayBounds);
        screen.removeListener('display-removed', syncDisplayBounds);
        screen.removeListener('display-metrics-changed', syncDisplayBounds);
        winState.cleanupScreenListeners = undefined;
      };
    }

    win.webContents.on('did-finish-load', () => {
      if (this.win === win && !win.isDestroyed()) this.pushToRenderer();
    });
    win.webContents.on('render-process-gone', (_event, details) => {
      console.warn('[stage] render-process-gone:', details?.reason ?? 'unknown');
      if (this.win === win) {
        this.close();
      }
      if (!win.isDestroyed()) {
        win.destroy();
      }
    });
    win.webContents.on('before-input-event', (event, input) => {
      if (this.win !== win || win.isDestroyed()) return;
      if (
        input.type !== 'keyDown' ||
        input.meta ||
        input.control ||
        input.alt ||
        input.isComposing
      ) {
        return;
      }
      if (input.key === 'Escape') {
        event.preventDefault();
        this.close();
        return;
      }
      // Intercept 1 / 2 before the embedded studio:// HTML deck iframe sees them (deck-stage.js
      // maps digits to slide jump, which would leak slide 1 or 2 to the audience mid-talk).
      if (!input.shift && (input.key === '1' || input.key === '2')) {
        event.preventDefault();
        this.opts.onModeShortcut?.(input.key === '1' ? 'guidance' : 'verbatim');
      }
    });
    win.once('ready-to-show', () => {
      if (this.win !== win || win.isDestroyed()) return;
      this.winReady = true;
      const desiredId = this.targetDisplayId ?? target.id;
      const latest = screen.getAllDisplays().find((d) => d.id === desiredId) ?? findInternalDisplay();
      this.enterStageFullscreen(win, latest.bounds);
      this.emit('shown');
    });
    win.on('focus', () => {
      if (this.win !== win || win.isDestroyed()) return;
      if (process.platform === 'darwin' && typeof win.setAlwaysOnTop === 'function') {
        win.setAlwaysOnTop(true, 'pop-up-menu');
      }
      this.emit('shown');
    });
    win.on('blur', () => {
      if (this.win !== win) return;
      this.clearFocusConfirmTimer();
      if (win.isDestroyed()) return;
      // On a single display, release the above-menu-bar level when switching away (Cmd+Tab)
      // so the user is never trapped behind the stage window.
      if (
        process.platform === 'darwin' &&
        typeof win.setAlwaysOnTop === 'function' &&
        screen.getAllDisplays().length <= 1
      ) {
        win.setAlwaysOnTop(false);
      }
    });
    win.on('closed', () => {
      winState.cleanupScreenListeners?.();
      if (winState.closedHandled) return;
      winState.closedHandled = true;
      if (this.win !== win) return;
      this.clearFocusConfirmTimer();
      const last = this.current;
      this.win = null;
      this.winReady = false;
      this.targetDisplayId = null;
      this.current = null;
      if (last) this.emit('closed', { path: last.sourcePath, slide: last.slide });
      this.emitState();
    });

    this.emitState();
  }

  goTo(slide: number) {
    if (!this.active || !this.current) return;
    if (typeof slide !== 'number' || !Number.isFinite(slide)) return;
    const rounded = Math.round(slide);
    const direction: 1 | -1 = rounded < this.current.slide ? -1 : 1;
    const next = resolveVisibleStageSlide(rounded, this.current.total, this.current.hiddenSlides, direction);
    if (next === this.current.slide && !this.current.blackout) return;
    this.current = { ...this.current, slide: next, blackout: false };
    this.pushToRenderer();
    this.emitState();
  }

  step(delta: number) {
    if (!this.active || !this.current) return;
    if (typeof delta !== 'number' || !Number.isFinite(delta)) return;
    const next = stepStageSlide(this.current.slide, delta, this.current.total, this.current.hiddenSlides);
    this.goTo(next);
  }

  setBlackout(next: boolean) {
    if (!this.active || !this.current) return;
    const flag = Boolean(next);
    if (flag) {
      this.clearPointer();
    }
    if (Boolean(this.current.blackout) === flag) return;
    this.current = { ...this.current, blackout: flag };
    this.pushToRenderer();
    this.emitState();
  }

  toggleBlackout() {
    if (!this.active || !this.current) return;
    this.setBlackout(!this.current.blackout);
  }

  sendPointer(payload: StagePointerPayload): void {
    const win = this.win;
    if (
      !this.active ||
      !win ||
      win.isDestroyed() ||
      win.webContents?.isDestroyed?.() ||
      typeof win.webContents?.send !== 'function'
    ) {
      return;
    }
    const clean = sanitizeStagePointerPayload(payload);
    if (!clean) return;
    if (this.current?.blackout) {
      win.webContents.send('stage:pointer', {
        ...clean,
        visible: false,
        pressed: false,
      });
      return;
    }
    win.webContents.send('stage:pointer', clean);
  }

  clearPointer(): void {
    const win = this.win;
    if (
      !win ||
      win.isDestroyed() ||
      win.webContents?.isDestroyed?.() ||
      typeof win.webContents?.send !== 'function'
    ) {
      return;
    }
    win.webContents.send('stage:pointer', { ...CLEAR_POINTER_PAYLOAD });
  }

  moveToDisplay(display: Electron.Display, opts?: { emitShown?: boolean }): void {
    const win = this.win;
    if (!win || win.isDestroyed()) return;
    const displayChanged = this.targetDisplayId !== display.id;
    this.targetDisplayId = display.id;
    if (displayChanged) {
      this.clearPointer();
    }
    if (!this.winReady) {
      win.setBounds(display.bounds);
      return;
    }
    if (process.platform === 'darwin') {
      if (displayChanged && typeof win.isSimpleFullScreen === 'function' && win.isSimpleFullScreen()) {
        win.setSimpleFullScreen(false);
        win.setBounds(display.bounds);
        win.setSimpleFullScreen(true);
      } else {
        win.setBounds(display.bounds);
      }
      if (typeof win.setAlwaysOnTop === 'function') {
        const shouldReleaseLevel =
          typeof win.isFocused === 'function' &&
          !win.isFocused() &&
          screen.getAllDisplays().length <= 1;
        if (shouldReleaseLevel) {
          win.setAlwaysOnTop(false);
        } else {
          win.setAlwaysOnTop(true, 'pop-up-menu');
        }
      }
    } else if (
      displayChanged &&
      typeof win.isFullScreen === 'function' &&
      typeof win.setFullScreen === 'function' &&
      win.isFullScreen()
    ) {
      win.setFullScreen(false);
      win.setBounds(display.bounds);
      win.setFullScreen(true);
    } else {
      win.setBounds(display.bounds);
    }
    if (opts?.emitShown !== false) {
      this.emit('shown');
    }
  }

  async relocateDisplay(): Promise<void> {
    const win = this.win;
    if (!this.active || !win || win.isDestroyed()) return;
    const nextTarget = await this.pickTargetDisplay();
    if (this.win !== win || win.isDestroyed()) return;
    this.moveToDisplay(nextTarget);
  }

  async readPdf(): Promise<Uint8Array | null> {
    if (!this.current || this.current.kind === 'html') return null;
    if (this.current.deckId && isSafeDeckId(this.current.deckId)) {
      try {
        return await readFile(path.join(deckDir(this.current.deckId), 'slides.pdf'));
      } catch {
        // Fall back to the original PDF path on disk (only if it is actually a PDF).
      }
    }
    if (!isPdfPath(this.current.sourcePath)) return null;
    return readFile(this.current.sourcePath).catch(() => null);
  }

  close() {
    this.clearFocusConfirmTimer();
    this.closeSeq++;
    this.openSeq++;
    this.pendingOpens.clear();
    const win = this.win;
    const last = this.current;
    if (!win || win.isDestroyed()) {
      this.win = null;
      this.winReady = false;
      this.targetDisplayId = null;
      this.current = null;
      return;
    }
    this.clearPointer();
    const winState = this.windowStates.get(win);
    winState?.cleanupScreenListeners?.();
    const shouldEmitClose = !winState || !winState.closedHandled;
    if (winState) {
      winState.closedHandled = true;
    }
    // Synchronously clear active state before win.close() so rapid restart creates a fresh
    // BrowserWindow and old async 'closed' events never tear down a newly started show.
    this.win = null;
    this.winReady = false;
    this.targetDisplayId = null;
    this.current = null;
    try {
      if (process.platform === 'darwin') {
        if (typeof win.setAlwaysOnTop === 'function') {
          win.setAlwaysOnTop(false);
        }
        if (typeof win.isSimpleFullScreen === 'function' && win.isSimpleFullScreen()) {
          win.setSimpleFullScreen(false);
        }
      } else if (typeof win.isFullScreen === 'function' && typeof win.setFullScreen === 'function' && win.isFullScreen()) {
        win.setFullScreen(false);
      }
    } catch {
      // Ignore fullscreen teardown race if OS is already closing the window.
    }
    try {
      win.close();
    } finally {
      if (shouldEmitClose) {
        if (last) this.emit('closed', { path: last.sourcePath, slide: last.slide });
        this.emitState();
      }
    }
  }

  refocusIfActive(): void {
    const win = this.win;
    if (!this.active || !win || win.isDestroyed()) return;
    if (this.opts.shouldYieldFocus?.()) {
      this.emit('shown');
      return;
    }
    if (process.platform === 'darwin' && typeof win.setAlwaysOnTop === 'function') {
      win.setAlwaysOnTop(true, 'pop-up-menu');
    }
    if (typeof win.moveTop === 'function') win.moveTop();
    win.focus();
    if (typeof win.webContents?.focus === 'function') win.webContents.focus();
    this.emit('shown');
  }

  private clearFocusConfirmTimer() {
    if (this.focusConfirmTimer !== null) {
      clearTimeout(this.focusConfirmTimer);
      this.focusConfirmTimer = null;
    }
  }

  private enterStageFullscreen(win: BrowserWindow, bounds: Electron.Rectangle) {
    if (win.isDestroyed()) return;
    this.clearFocusConfirmTimer();
    // Place the window on the target display before showing so the OS associates
    // fullscreen and activation with the secondary display from the start.
    win.setBounds(bounds);
    win.show();
    if (process.platform === 'darwin') {
      if (typeof win.isSimpleFullScreen === 'function' && !win.isSimpleFullScreen()) {
        win.setSimpleFullScreen(true);
      }
      // On macOS (especially notched MacBooks or when the system menu bar is pinned),
      // a normal-level simpleFullscreen window can remain below the 37pt menu bar.
      // Elevating to 'pop-up-menu' covers the menu bar while staying strictly below
      // the invisible HUD NSPanels ('screen-saver').
      if (typeof win.setAlwaysOnTop === 'function') {
        const shouldReleaseLevel =
          typeof win.isFocused === 'function' &&
          !win.isFocused() &&
          screen.getAllDisplays().length <= 1;
        if (shouldReleaseLevel) {
          win.setAlwaysOnTop(false);
        } else {
          win.setAlwaysOnTop(true, 'pop-up-menu');
        }
      }
    } else if (typeof win.isFullScreen === 'function' && typeof win.setFullScreen === 'function') {
      if (!win.isFullScreen()) {
        win.setFullScreen(true);
      }
    }
    win.setBounds(bounds);
    if (typeof win.moveTop === 'function') win.moveTop();
    if (!this.opts.shouldYieldFocus?.()) {
      win.focus();
      if (typeof win.webContents?.focus === 'function') win.webContents.focus();

      // Confirm focus once after the macOS display/fullscreen transition settles,
      // without stealing focus if the user switched to another application or Presenter Console owns focus.
      const timer = setTimeout(() => {
        if (this.focusConfirmTimer === timer) this.focusConfirmTimer = null;
        if (this.win !== win || win.isDestroyed()) return;
        if (this.opts.shouldYieldFocus?.()) return;
        if (typeof win.isFocused === 'function' && win.isFocused()) return;
        const focused = typeof BrowserWindow.getFocusedWindow === 'function' ? BrowserWindow.getFocusedWindow() : null;
        if (!focused) return;
        win.focus();
        if (typeof win.webContents?.focus === 'function') win.webContents.focus();
      }, 80);
      timer.unref?.();
      this.focusConfirmTimer = timer;
    }
  }

  private async pickTargetDisplay() {
    const all = screen.getAllDisplays();
    const preferred = this.opts.getPreferredDisplay?.();
    if (preferred) {
      const latest = all.find((d) => d.id === preferred.id);
      if (latest) return latest;
    }
    if (all.length > 1) {
      const mirrored = this.opts.getMirrorFused
        ? this.opts.getMirrorFused()
        : await isAnyDisplayMirrored().catch(() => false);
      if (!mirrored) {
        const latestAll = screen.getAllDisplays();
        const latestInternal = findInternalDisplay();
        if (latestAll.length > 1) {
          return latestAll.find((d) => d.id !== latestInternal.id) ?? latestInternal;
        }
      }
    }
    const ref = this.opts.getReferenceWindow?.();
    if (ref && !ref.isDestroyed()) {
      return screen.getDisplayMatching(ref.getBounds());
    }
    return findInternalDisplay();
  }

  refreshTitle(): void {
    if (this.win && !this.win.isDestroyed() && this.current) {
      this.win.setTitle(tr('放映 · {0}', deckTitle(this.current.name)));
    }
  }

  private pushToRenderer() {
    if (this.win && !this.win.isDestroyed() && this.current) {
      this.win.webContents.send('stage-state', this.current);
    }
  }

  private emitState() {
    const state = this.pptState();
    console.log(`[stage] ${Date.now()} ${JSON.stringify(state)}`);
    this.emit('state', state);
  }
}
