import * as assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import Module from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { Display } from 'electron';
import { buildTopologyFingerprint, type DisplayTopologySnapshot } from './displays';
import type {
  DisplayTopologyInfo,
  LiveState,
  PrepState,
  PresenterState,
  StagePointerPayload,
  StagePointerPrefs,
} from './types';
import {
  createDisplayMirrorSwitcher,
  loadTempUnmirrorJournal,
  MAC_RESTORE_MIRROR_SCRIPT,
  MAC_UNMIRROR_SCRIPT,
  TEMP_UNMIRROR_JOURNAL_FILENAME,
  WINDOWS_RESTORE_MIRROR_SCRIPT,
  WINDOWS_UNMIRROR_SCRIPT,
  type DisplayMirrorSwitcher,
  type TempRestoreResult,
  type TempUnmirrorResult,
  type TempUnmirrorSession,
} from './display-mirror-switch';

interface MockDisplay {
  id: number;
  internal: boolean;
  label: string;
  scaleFactor: number;
  bounds: { x: number; y: number; width: number; height: number };
  workArea: { x: number; y: number; width: number; height: number };
  isMirrored?: boolean;
  mirrorCount?: number;
}

function makeSnapshot(
  displays: readonly MockDisplay[],
  probeStatus: 'ok' | 'unknown' = 'ok',
  primaryId?: number,
): DisplayTopologySnapshot {
  const effectivePrimary = primaryId ?? displays[0]?.id ?? null;
  const items = displays.map((d) => {
    const isMirrored = probeStatus === 'unknown' ? true : Boolean(d.isMirrored);
    const mirrorCount = isMirrored ? Math.max(2, d.mirrorCount ?? 2) : 1;
    return {
      id: d.id,
      label: d.label,
      bounds: { ...d.bounds },
      workArea: { ...d.workArea },
      scaleFactor: d.scaleFactor,
      internal: d.internal,
      primary: effectivePrimary !== null && d.id === effectivePrimary,
      isMirrored,
      mirrorCount,
    };
  });
  return {
    probeStatus,
    displays: items,
    mirroredDisplayIds: items.filter((d) => d.isMirrored || probeStatus === 'unknown').map((d) => d.id),
    safeDisplayIds: probeStatus === 'ok' ? items.filter((d) => !d.isMirrored).map((d) => d.id) : [],
    fingerprint: buildTopologyFingerprint(items),
  };
}

class MockBrowserWindow extends EventEmitter {
  static getFocusedWindow() {
    return null;
  }

  sent: Array<{ channel: string; payload: unknown }> = [];
  webContents: EventEmitter & {
    send: (ch: string, payload: unknown) => void;
    isDestroyed: () => boolean;
    getURL: () => string;
    mainFrame: { parent: null; url: string };
    setWindowOpenHandler: () => void;
    focus: () => void;
  };
  destroyed = false;
  visible = false;
  maximized = false;
  unmaximizeCalls = 0;
  simpleFullScreen = false;
  fullScreen = false;
  bounds = { x: 0, y: 0, width: 800, height: 600 };
  pageName = '';
  title = '';

  constructor(opts?: { x?: number; y?: number; width?: number; height?: number; show?: boolean; title?: string }) {
    super();
    this.visible = opts?.show !== false;
    this.title = opts?.title ?? '';
    if (opts && typeof opts.x === 'number' && typeof opts.y === 'number') {
      this.bounds = {
        x: opts.x,
        y: opts.y,
        width: opts.width ?? 800,
        height: opts.height ?? 600,
      };
    }
    const self = this;
    this.webContents = Object.assign(new EventEmitter(), {
      send: (ch: string, payload: unknown) => {
        self.sent.push({ channel: ch, payload });
      },
      isDestroyed: () => self.destroyed,
      getURL: () => self.webContents.mainFrame.url,
      mainFrame: { parent: null, url: '' },
      setWindowOpenHandler: () => {},
      focus: () => {},
    });
  }

  isDestroyed() {
    return this.destroyed;
  }
  isVisible() {
    return this.visible;
  }
  isFocused() {
    return false;
  }
  isMinimized() {
    return false;
  }
  isMaximized() {
    return this.maximized;
  }
  maximize() {
    this.maximized = true;
  }
  unmaximize() {
    this.maximized = false;
    this.unmaximizeCalls += 1;
  }
  isFullScreen() {
    return this.fullScreen;
  }
  setFullScreen(flag: boolean) {
    this.fullScreen = flag;
  }
  isSimpleFullScreen() {
    return this.simpleFullScreen;
  }
  setSimpleFullScreen(flag: boolean) {
    this.simpleFullScreen = flag;
  }
  setTitle(t: string) {
    this.title = t;
  }
  getNormalBounds() {
    return { ...this.bounds };
  }
  getBounds() {
    return { ...this.bounds };
  }
  getPosition(): [number, number] {
    return [this.bounds.x, this.bounds.y];
  }
  setPosition(x: number, y: number) {
    this.bounds = { ...this.bounds, x, y };
  }
  setMinimumSize() {}
  setContentProtection() {}
  setAlwaysOnTop() {}
  setVisibleOnAllWorkspaces() {}
  setIgnoreMouseEvents() {}
  setBounds(b: Electron.Rectangle) {
    this.bounds = { ...b };
  }
  show() {
    this.visible = true;
  }
  showInactive() {
    this.visible = true;
  }
  hide() {
    this.visible = false;
    this.emit('hide');
  }
  focus() {}
  moveTop() {}
  loadURL() {
    return Promise.resolve();
  }
  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.visible = false;
    this.emit('closed');
  }
  close() {
    this.emit('close');
    this.destroy();
  }
}

// ── 1. Real StagePlayer unit tests (sendPointer, clearPointer, blackout, moveToDisplay) ──

test('StagePlayer: moveToDisplay preserves slide state; sendPointer/clearPointer enforce blackout suppression, close clear & payload sanitization', async () => {
  const screenEmitter = new EventEmitter();
  const d1: MockDisplay = {
    id: 1,
    internal: true,
    label: 'Built-in',
    scaleFactor: 2,
    bounds: { x: 0, y: 0, width: 1440, height: 900 },
    workArea: { x: 0, y: 25, width: 1440, height: 875 },
  };
  const d2: MockDisplay = {
    id: 2,
    internal: false,
    label: 'Projector',
    scaleFactor: 1,
    bounds: { x: 1440, y: 0, width: 1920, height: 1080 },
    workArea: { x: 1440, y: 0, width: 1920, height: 1080 },
  };
  const d3: MockDisplay = {
    id: 3,
    internal: false,
    label: 'Side Monitor',
    scaleFactor: 2,
    bounds: { x: 3360, y: 0, width: 2560, height: 1440 },
    workArea: { x: 3360, y: 0, width: 2560, height: 1440 },
  };
  const allDisplays = [d1, d2, d3];

  const created: MockBrowserWindow[] = [];
  class TrackedWin extends MockBrowserWindow {
    constructor(opts?: ConstructorParameters<typeof MockBrowserWindow>[0]) {
      super(opts);
      created.push(this);
    }
  }

  const fakeScreen = Object.assign(screenEmitter, {
    getAllDisplays: () => allDisplays,
    getPrimaryDisplay: () => d1,
    getDisplayMatching: (rect: { x: number }) =>
      allDisplays.find((d) => rect.x >= d.bounds.x && rect.x < d.bounds.x + d.bounds.width) ?? d1,
  });

  const modAny = Module as unknown as { _load: (req: string, parent: unknown, isMain: boolean) => unknown };
  const origLoad = modAny._load;
  const stagePath = require.resolve('./stage');
  const prevStage = require.cache[stagePath];
  delete require.cache[stagePath];

  modAny._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === 'electron') {
      return {
        BrowserWindow: TrackedWin,
        screen: fakeScreen,
        app: { getPath: () => os.tmpdir() },
      };
    }
    if (request === './pages') {
      const actual = origLoad.call(this, request, parent, isMain) as typeof import('./pages');
      return { ...actual, loadPage: async () => {} };
    }
    if (request === './displays') {
      const actual = origLoad.call(this, request, parent, isMain) as typeof import('./displays');
      return { ...actual, findInternalDisplay: () => d1, isAnyDisplayMirrored: async () => false };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    const { StagePlayer } = require('./stage') as typeof import('./stage');
    let preferred: MockDisplay | null = d2;
    const player = new StagePlayer({
      preload: '/tmp/preload.js',
      getPreferredDisplay: () => preferred as unknown as Display | null,
      getMirrorFused: () => true, // Even when mirrorFused=true, getPreferredDisplay must be obeyed!
    });

    // Pointer calls before active are safely ignored (no throw)
    player.sendPointer({ visible: true, nx: 0.5, ny: 0.5, pressed: false, style: 'laser' });

    await player.startStudioHtml({
      studioId: 'st-ptr',
      htmlPath: '/tmp/deck/index.html',
      name: 'Pointer Demo',
      total: 5,
      fromSlide: 3,
    });
    assert.equal(created.length, 1);
    const stageWin = created[0];
    stageWin.emit('ready-to-show');
    assert.equal(stageWin.bounds.x, d2.bounds.x, 'Stage must open on preferred display even when mirrorFused=true');
    assert.equal(player.stageState()?.slide, 3);

    // Valid pointer payload forwards cleanly and clamps out-of-range coordinates
    stageWin.sent.length = 0;
    player.sendPointer({ visible: true, nx: 1.4, ny: -0.2, pressed: true, style: 'cursor' });
    const ptrMsgs = stageWin.sent.filter((m) => m.channel === 'stage:pointer');
    assert.equal(ptrMsgs.length, 1);
    assert.deepEqual(ptrMsgs[0].payload, {
      visible: true,
      nx: 1,
      ny: 0,
      pressed: true,
      style: 'cursor',
    });

    // Invalid payloads (NaN / Infinity / malformed) are strictly dropped
    stageWin.sent.length = 0;
    player.sendPointer({ visible: true, nx: Number.NaN, ny: 0.5, pressed: false, style: 'laser' });
    player.sendPointer({ visible: true, nx: 0.5, ny: Number.POSITIVE_INFINITY, pressed: false, style: 'laser' });
    player.sendPointer(null as unknown as StagePointerPayload);
    assert.equal(stageWin.sent.filter((m) => m.channel === 'stage:pointer').length, 0);

    // Entering blackout automatically clears pointer
    stageWin.sent.length = 0;
    player.setBlackout(true);
    const clearOnBlackout = stageWin.sent.filter((m) => m.channel === 'stage:pointer');
    assert.equal(clearOnBlackout.length, 1);
    assert.equal((clearOnBlackout[0].payload as StagePointerPayload).visible, false);

    // Visible pointer frames during blackout are forced hidden (visible: false, pressed: false)
    stageWin.sent.length = 0;
    player.sendPointer({ visible: true, nx: 0.4, ny: 0.6, pressed: true, style: 'laser' });
    const blackoutPtr = stageWin.sent.filter((m) => m.channel === 'stage:pointer');
    assert.equal(blackoutPtr.length, 1);
    assert.deepEqual(blackoutPtr[0].payload, {
      visible: false,
      nx: 0.4,
      ny: 0.6,
      pressed: false,
      style: 'laser',
    });

    // Leaving blackout allows visible pointer again
    player.setBlackout(false);
    stageWin.sent.length = 0;
    player.sendPointer({ visible: true, nx: 0.25, ny: 0.75, pressed: false, style: 'laser' });
    assert.equal((stageWin.sent.find((m) => m.channel === 'stage:pointer')?.payload as StagePointerPayload).visible, true);

    // moveToDisplay transitions Stage live to d3 without losing slide index or deck state, and clears stale pointer
    preferred = d3;
    stageWin.sent.length = 0;
    player.moveToDisplay(d3 as unknown as Display);
    assert.equal(stageWin.bounds.x, d3.bounds.x);
    assert.equal(stageWin.bounds.width, d3.bounds.width);
    assert.equal(player.stageState()?.slide, 3);
    assert.equal(player.stageState()?.studioId, 'st-ptr');
    const clearOnMove = stageWin.sent.filter((m) => m.channel === 'stage:pointer');
    assert.equal(clearOnMove.length, 1, 'moveToDisplay onto another display must clear stale pointer');
    assert.equal((clearOnMove[0].payload as StagePointerPayload).visible, false);

    // Closing Stage sends clear pointer before window teardown
    stageWin.sent.length = 0;
    player.close();
    const clearOnClose = stageWin.sent.filter((m) => m.channel === 'stage:pointer');
    assert.equal(clearOnClose.length, 1);
    assert.equal((clearOnClose[0].payload as StagePointerPayload).visible, false);
  } finally {
    modAny._load = origLoad;
    if (prevStage) require.cache[stagePath] = prevStage;
    else delete require.cache[stagePath];
  }
});

// ── 2. Real PresenterConsoleWindow anti-ghosting & enforceAllowedDisplays unit tests ──

test('PresenterConsoleWindow: clears pointer on blur/hide/minimize/closed and snaps back via enforceAllowedDisplays', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'auro-pres-win-'));
  const dMirrored: MockDisplay = {
    id: 10,
    internal: true,
    label: 'Mirrored Built-in',
    scaleFactor: 2,
    bounds: { x: 0, y: 0, width: 1440, height: 900 },
    workArea: { x: 0, y: 25, width: 1440, height: 875 },
  };
  const dSafe: MockDisplay = {
    id: 20,
    internal: false,
    label: 'Safe Desk Monitor',
    scaleFactor: 2,
    bounds: { x: 1440, y: 0, width: 2560, height: 1440 },
    workArea: { x: 1440, y: 25, width: 2560, height: 1415 },
  };
  const displays = [dMirrored, dSafe];
  const created: MockBrowserWindow[] = [];
  class TrackedWin extends MockBrowserWindow {
    constructor(opts?: ConstructorParameters<typeof MockBrowserWindow>[0]) {
      super(opts);
      created.push(this);
    }
  }

  const fakeScreen = {
    getAllDisplays: () => displays,
    getPrimaryDisplay: () => dMirrored,
    getDisplayMatching: (rect: { x: number }) =>
      displays.find((d) => rect.x >= d.bounds.x && rect.x < d.bounds.x + d.bounds.width) ?? dMirrored,
  };

  const modAny = Module as unknown as { _load: (req: string, parent: unknown, isMain: boolean) => unknown };
  const origLoad = modAny._load;
  const presWinPath = require.resolve('./presenter-window');
  const prevPresWin = require.cache[presWinPath];
  delete require.cache[presWinPath];

  modAny._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === 'electron') {
      return {
        app: { getPath: () => tmpDir },
        BrowserWindow: TrackedWin,
        screen: fakeScreen,
      };
    }
    if (request === './pages') {
      const actual = origLoad.call(this, request, parent, isMain) as typeof import('./pages');
      return { ...actual, loadPage: async () => {} };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    const { PresenterConsoleWindow } = require('./presenter-window') as typeof import('./presenter-window');
    let clearPointerCalls = 0;
    const movedDisplays: number[] = [];
    const pres = new PresenterConsoleWindow({
      preload: '/tmp/preload.js',
      getInitialState: () => ({}) as PresenterState,
      onUserClosed: () => {},
      onClearPointer: () => {
        clearPointerCalls += 1;
      },
      onMovedToDisplay: (d) => {
        movedDisplays.push(d.id);
      },
    });

    pres.showOnDisplay(dSafe as unknown as Display, true, true);
    const win = created[0];
    win.emit('ready-to-show');
    assert.equal(pres.getDisplayId(), dSafe.id);
    assert.equal(pres.enforceAllowedDisplays([dSafe.id], dSafe as unknown as Display), false);

    // Anti-ghosting: blur, minimize, hide each trigger onClearPointer
    const beforeBlur = clearPointerCalls;
    win.emit('blur');
    assert.equal(clearPointerCalls, beforeBlur + 1);
    win.emit('minimize');
    assert.equal(clearPointerCalls, beforeBlur + 2);
    win.emit('hide');
    assert.equal(clearPointerCalls, beforeBlur + 3);

    // Simulate user dragging Console onto mirrored display dMirrored -> moved fires + enforceAllowedDisplays snaps back!
    win.setBounds({ x: 100, y: 100, width: 960, height: 600 });
    win.emit('moved');
    assert.deepEqual(movedDisplays, [dMirrored.id]);
    assert.equal(pres.getDisplayId(), dMirrored.id);

    const beforeSnap = clearPointerCalls;
    const snapped = pres.enforceAllowedDisplays([dSafe.id], dSafe as unknown as Display);
    assert.equal(snapped, true);
    assert.equal(pres.getDisplayId(), dSafe.id);
    assert.ok(win.bounds.x >= dSafe.workArea.x, `expected Console snapped back to dSafe, got x=${win.bounds.x}`);
    assert.equal(clearPointerCalls, beforeSnap + 1, 'snap-back must clear any active Stage pointer');

    // Empty allowedDisplayIds hides Console completely
    const hiddenByEmptyFence = pres.enforceAllowedDisplays([], null);
    assert.equal(hiddenByEmptyFence, true);
    assert.equal(win.visible, false);

    // Closing triggers onClearPointer
    const beforeClose = clearPointerCalls;
    pres.close();
    assert.ok(clearPointerCalls > beforeClose);
    assert.equal(pres.getDisplayId(), null);
  } finally {
    modAny._load = origLoad;
    if (prevPresWin) require.cache[presWinPath] = prevPresWin;
    else delete require.cache[presWinPath];
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('PresenterConsoleWindow: fillScreen 0ms workArea fill, windowed toggle restores saved bounds without corruption, and hard-fence snap preserves fillScreen', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'auro-pres-fill-'));
  const statePath = path.join(tmpDir, 'presenter-window-state.json');
  const initialCompact = { version: 1, x: 1560, y: 120, width: 900, height: 560 };
  await writeFile(statePath, JSON.stringify(initialCompact), 'utf8');

  const dMirrored: MockDisplay = {
    id: 10,
    internal: true,
    label: 'Mirrored Built-in',
    scaleFactor: 2,
    bounds: { x: 0, y: 0, width: 1440, height: 900 },
    workArea: { x: 0, y: 25, width: 1440, height: 875 },
  };
  const dSafe: MockDisplay = {
    id: 20,
    internal: false,
    label: 'Safe Desk Monitor',
    scaleFactor: 2,
    bounds: { x: 1440, y: 0, width: 2560, height: 1440 },
    workArea: { x: 1440, y: 25, width: 2560, height: 1415 },
  };
  const displays = [dMirrored, dSafe];
  const created: MockBrowserWindow[] = [];
  class TrackedWin extends MockBrowserWindow {
    constructor(opts?: ConstructorParameters<typeof MockBrowserWindow>[0]) {
      super(opts);
      created.push(this);
    }
  }

  const fakeScreen = {
    getAllDisplays: () => displays,
    getPrimaryDisplay: () => dMirrored,
    getDisplayMatching: (rect: { x: number }) =>
      displays.find((d) => rect.x >= d.bounds.x && rect.x < d.bounds.x + d.bounds.width) ?? dMirrored,
  };

  const modAny = Module as unknown as { _load: (req: string, parent: unknown, isMain: boolean) => unknown };
  const origLoad = modAny._load;
  const presWinPath = require.resolve('./presenter-window');
  const prevPresWin = require.cache[presWinPath];
  delete require.cache[presWinPath];

  modAny._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === 'electron') {
      return {
        app: { getPath: () => tmpDir },
        BrowserWindow: TrackedWin,
        screen: fakeScreen,
      };
    }
    if (request === './pages') {
      const actual = origLoad.call(this, request, parent, isMain) as typeof import('./pages');
      return { ...actual, loadPage: async () => {} };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    const { PresenterConsoleWindow } = require('./presenter-window') as typeof import('./presenter-window');
    let clearPointerCalls = 0;
    const pres = new PresenterConsoleWindow({
      preload: '/tmp/preload.js',
      getInitialState: () => ({}) as PresenterState,
      onUserClosed: () => {},
      onClearPointer: () => {
        clearPointerCalls += 1;
      },
    });

    // Opens filled by default covering exact workArea without clobbering saved windowed bounds
    pres.showOnDisplay(dSafe as unknown as Display, true, true, true);
    const win = created[0];
    win.emit('ready-to-show');
    assert.equal(pres.isFillScreen, true);
    assert.deepEqual(win.bounds, dSafe.workArea);

    // Resize/move events while filled must NEVER overwrite presenter-window-state.json
    win.emit('resize');
    win.emit('move');
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(JSON.parse(await readFile(statePath, 'utf8')), initialCompact);

    // Toggle to windowed (even if OS flagged maximized on Windows) -> unmaximizes, restores saved compact bounds & clears pointer
    win.maximized = true;
    const beforeWindowed = clearPointerCalls;
    const windowedRes = pres.setFillScreen(false, dSafe as unknown as Display);
    assert.equal(windowedRes, false);
    assert.equal(pres.isFillScreen, false);
    assert.equal(win.unmaximizeCalls, 1);
    assert.deepEqual(win.bounds, { x: 1560, y: 120, width: 900, height: 560 });
    assert.equal(clearPointerCalls, beforeWindowed + 1);

    // User resizes while windowed -> toggling back to fillScreen saves the new windowed rect BEFORE expanding!
    win.setBounds({ x: 1640, y: 150, width: 980, height: 610 });
    const beforeRefill = clearPointerCalls;
    const filledAgain = pres.setFillScreen(true, dSafe as unknown as Display);
    assert.equal(filledAgain, true);
    assert.equal(pres.isFillScreen, true);
    assert.deepEqual(win.bounds, dSafe.workArea);
    assert.equal(clearPointerCalls, beforeRefill + 1);
    assert.deepEqual(JSON.parse(await readFile(statePath, 'utf8')), {
      version: 1,
      x: 1640,
      y: 150,
      width: 980,
      height: 610,
    });

    // Hard-fence snap while filled snaps back to full workArea AND preserves saved windowed bounds!
    win.setBounds({ x: 10, y: 30, width: 1440, height: 875 });
    const snapped = pres.enforceAllowedDisplays([dSafe.id], dSafe as unknown as Display);
    assert.equal(snapped, true);
    assert.deepEqual(win.bounds, dSafe.workArea);
    assert.deepEqual(JSON.parse(await readFile(statePath, 'utf8')), {
      version: 1,
      x: 1640,
      y: 150,
      width: 980,
      height: 610,
    });

    // Closing while filled must NOT overwrite saved windowed bounds; reopening windowed restores them!
    pres.close();
    assert.deepEqual(JSON.parse(await readFile(statePath, 'utf8')), {
      version: 1,
      x: 1640,
      y: 150,
      width: 980,
      height: 610,
    });

    pres.showOnDisplay(dSafe as unknown as Display, true, true, false);
    const win2 = created[1];
    assert.equal(pres.isFillScreen, false);
    assert.deepEqual(win2.bounds, { x: 1640, y: 150, width: 980, height: 610 });
    pres.close();
  } finally {
    modAny._load = origLoad;
    if (prevPresWin) require.cache[presWinPath] = prevPresWin;
    else delete require.cache[presWinPath];
    await rm(tmpDir, { recursive: true, force: true });
  }
});

// ── 3. Full End-to-End main.ts Integration & Security Tests ──────────────────

test('main.ts decoupled multi-display integration: profile persistence, live Stage move, partial-mirror fence, override auto-revoke, no-prompter mode, and pointer IPC security', async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'auro-decoupled-main-'));
  const prevRoots = {
    SETTINGS_TEST_ROOT: process.env.SETTINGS_TEST_ROOT,
    DECK_TEST_ROOT: process.env.DECK_TEST_ROOT,
    STUDIO_TEST_ROOT: process.env.STUDIO_TEST_ROOT,
    WIKI_TEST_ROOT: process.env.WIKI_TEST_ROOT,
    MEETING_TEST_ROOT: process.env.MEETING_TEST_ROOT,
  };
  process.env.SETTINGS_TEST_ROOT = path.join(tmpRoot, 'settings');
  process.env.DECK_TEST_ROOT = path.join(tmpRoot, 'decks');
  process.env.STUDIO_TEST_ROOT = path.join(tmpRoot, 'studio');
  process.env.WIKI_TEST_ROOT = path.join(tmpRoot, 'wiki');
  process.env.MEETING_TEST_ROOT = path.join(tmpRoot, 'meetings');
  await Promise.all([
    mkdir(process.env.SETTINGS_TEST_ROOT, { recursive: true }),
    mkdir(process.env.DECK_TEST_ROOT, { recursive: true }),
    mkdir(process.env.STUDIO_TEST_ROOT, { recursive: true }),
    mkdir(process.env.WIKI_TEST_ROOT, { recursive: true }),
    mkdir(process.env.MEETING_TEST_ROOT, { recursive: true }),
  ]);

  const studioProjectId = 'st-decoupled-e2e';
  const studioHtmlDir = path.join(process.env.STUDIO_TEST_ROOT, studioProjectId, 'deck');
  const studioHtmlPath = path.join(studioHtmlDir, 'index.html');
  await mkdir(studioHtmlDir, { recursive: true });
  await writeFile(studioHtmlPath, '<html><body><section>Slide 1</section><section>Slide 2</section></body></html>', 'utf8');

  const dA: MockDisplay = {
    id: 1,
    internal: true,
    label: 'Built-in Retina',
    scaleFactor: 2,
    bounds: { x: 0, y: 0, width: 1512, height: 982 },
    workArea: { x: 0, y: 38, width: 1512, height: 944 },
    isMirrored: false,
    mirrorCount: 1,
  };
  const dB: MockDisplay = {
    id: 2,
    internal: false,
    label: 'HDMI Projector',
    scaleFactor: 1,
    bounds: { x: 1512, y: 0, width: 1920, height: 1080 },
    workArea: { x: 1512, y: 0, width: 1920, height: 1080 },
    isMirrored: false,
    mirrorCount: 1,
  };
  const dC: MockDisplay = {
    id: 3,
    internal: false,
    label: 'Dell Desk Monitor',
    scaleFactor: 2,
    bounds: { x: 3432, y: 0, width: 2560, height: 1440 },
    workArea: { x: 3432, y: 25, width: 2560, height: 1415 },
    isMirrored: false,
    mirrorCount: 1,
  };

  let displays: MockDisplay[] = [dA, dB, dC];
  let probeStatus: 'ok' | 'unknown' = 'ok';
  let cursorPoint = { x: 100, y: 100 };
  const deferredProbe: { active: boolean; release: (() => void) | null } = { active: false, release: null };

  const appEmitter = new EventEmitter();
  const screenEmitter = new EventEmitter();
  const ipcHandlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  const ipcOnHandlers = new Map<string, Array<(event: unknown, ...args: unknown[]) => void>>();
  const registeredShortcuts = new Map<string, () => void>();
  const createdWindows: MockBrowserWindow[] = [];
  const identifyCalls: Array<{ snapshot: DisplayTopologySnapshot; opts?: unknown }> = [];
  let identifyDismissCalls = 0;

  class TrackedWin extends MockBrowserWindow {
    constructor(opts?: ConstructorParameters<typeof MockBrowserWindow>[0]) {
      super(opts);
      createdWindows.push(this);
    }
  }

  const fakeScreen = Object.assign(screenEmitter, {
    getAllDisplays: () => displays,
    getPrimaryDisplay: () => displays[0],
    getDisplayNearestPoint: (pt: { x: number; y: number }) =>
      displays.find((d) => pt.x >= d.bounds.x && pt.x < d.bounds.x + d.bounds.width) ?? displays[0],
    getDisplayMatching: (rect: { x: number; y: number; width: number; height: number }) =>
      displays.find((d) => rect.x >= d.bounds.x && rect.x < d.bounds.x + d.bounds.width) ?? displays[0],
    getCursorScreenPoint: () => cursorPoint,
  });

  const mockSession = {
    setPermissionCheckHandler: () => {},
    setPermissionRequestHandler: () => {},
    on: () => {},
    protocol: { handle: () => {} },
    webRequest: { onBeforeRequest: () => {} },
  };

  const refs: {
    bridge: (EventEmitter & { start: () => void; stop: () => void }) | null;
    studio: { project: { id: string; title: string; slides: Array<{ skip?: boolean }> } | null } | null;
  } = { bridge: null, studio: null };

  const origUnhandled = new Set(process.listeners('unhandledRejection'));
  const origUncaught = new Set(process.listeners('uncaughtException'));
  const modAny = Module as unknown as { _load: (req: string, parent: unknown, isMain: boolean) => unknown };
  const origLoad = modAny._load;
  const mainPath = require.resolve('./main');
  const stagePath = require.resolve('./stage');
  const presWinPath = require.resolve('./presenter-window');
  const prevMain = require.cache[mainPath];
  const prevStage = require.cache[stagePath];
  const prevPresWin = require.cache[presWinPath];
  delete require.cache[mainPath];
  delete require.cache[stagePath];
  delete require.cache[presWinPath];

  modAny._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === 'electron') {
      return {
        app: Object.assign(appEmitter, {
          isPackaged: false,
          isReady: () => true,
          whenReady: () => Promise.resolve(),
          getPath: () => tmpRoot,
          setName: () => {},
          setPath: () => {},
          setAppUserModelId: () => {},
          requestSingleInstanceLock: () => true,
          quit: () => {},
          exit: () => {},
        }),
        BrowserWindow: TrackedWin,
        clipboard: { writeText: () => {} },
        dialog: {
          showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
          showSaveDialog: async () => ({ canceled: true }),
        },
        globalShortcut: {
          register: (acc: string, cb: () => void) => {
            registeredShortcuts.set(acc, cb);
            return true;
          },
          unregisterAll: () => {
            registeredShortcuts.clear();
          },
        },
        ipcMain: {
          handle: (ch: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
            ipcHandlers.set(ch, fn);
          },
          on: (ch: string, fn: (event: unknown, ...args: unknown[]) => void) => {
            const list = ipcOnHandlers.get(ch) ?? [];
            list.push(fn);
            ipcOnHandlers.set(ch, list);
          },
        },
        Menu: { buildFromTemplate: () => ({}), setApplicationMenu: () => {} },
        Notification: { isSupported: () => false },
        protocol: { registerSchemesAsPrivileged: () => {}, handle: () => {} },
        screen: fakeScreen,
        session: { defaultSession: mockSession, fromPartition: () => mockSession },
        shell: { openExternal: async () => {}, trashItem: async () => {}, openPath: async () => '' },
        safeStorage: { isAsyncEncryptionAvailable: async () => false },
        systemPreferences: { getMediaAccessStatus: () => 'denied', askForMediaAccess: async () => false },
      };
    }
    if (request === './pages') {
      const actual = origLoad.call(this, request, parent, isMain) as typeof import('./pages');
      return {
        ...actual,
        loadPage: async (win: MockBrowserWindow, page: string) => {
          win.pageName = page;
          win.webContents.mainFrame.url = pathToFileURL(path.join(__dirname, 'renderer', `${page}.html`)).href;
        },
      };
    }
    if (request === './displays') {
      const actual = origLoad.call(this, request, parent, isMain) as typeof import('./displays');
      return {
        ...actual,
        findInternalDisplay: () => displays.find((d) => d.internal) ?? displays[0],
        probeDisplayTopology: async (list?: readonly Display[]) => {
          const target = (list as readonly MockDisplay[] | undefined) ?? displays;
          const snap = makeSnapshot(target, probeStatus, displays[0]?.id);
          if (deferredProbe.active) {
            deferredProbe.active = false;
            await new Promise<void>((resolve) => {
              deferredProbe.release = resolve;
            });
          }
          return snap;
        },
      };
    }
    if (request === './display-identify') {
      return {
        DisplayIdentifier: class {
          identify(snapshot: DisplayTopologySnapshot, opts?: unknown) {
            identifyCalls.push({ snapshot, opts });
          }
          dismiss() {
            identifyDismissCalls += 1;
          }
        },
      };
    }
    if (request === './display-mirror-switch') {
      const actual = origLoad.call(this, request, parent, isMain) as typeof import('./display-mirror-switch');
      const noopSwitcher: DisplayMirrorSwitcher = {
        unmirrorTemporarily: async () => ({ ok: false, reason: 'not-mirrored' }),
        restoreMirrored: async () => ({ ok: true, restored: false, reason: 'no-session' }),
        recoverStaleSessionOnStartup: async () => null,
      };
      return {
        ...actual,
        createDisplayMirrorSwitcher: () => noopSwitcher,
        unmirrorDisplaysTemporarily: () => noopSwitcher.unmirrorTemporarily(),
        restoreTemporarilyUnmirroredDisplays: (s?: TempUnmirrorSession | null) => noopSwitcher.restoreMirrored(s),
        recoverStaleTempUnmirrorOnStartup: () => noopSwitcher.recoverStaleSessionOnStartup(),
      };
    }
    if (request === './ppt-bridge') {
      return {
        PowerPointBridge: class extends EventEmitter {
          constructor() {
            super();
            refs.bridge = this;
          }
          start() {}
          stop() {}
        },
      };
    }
    if (request === './ppt-export') {
      const actual = origLoad.call(this, request, parent, isMain) as Record<string, unknown>;
      return { ...actual, listPresentations: async () => [] };
    }
    if (request === './studio-service') {
      const actual = origLoad.call(this, request, parent, isMain) as typeof import('./studio-service');
      return {
        ...actual,
        StudioService: class extends actual.StudioService {
          constructor() {
            super();
            refs.studio = this as unknown as typeof refs.studio;
          }
          override buildPreviewDeck() {
            return null;
          }
        },
      };
    }
    if (request === './window-state') {
      return {
        prepWindowBounds: () => ({ x: 0, y: 0, width: 1200, height: 800, minWidth: 1080, minHeight: 680 }),
        rememberPrepWindow: () => {},
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  const makeEvent = (win: MockBrowserWindow) => ({
    sender: win.webContents,
    senderFrame: win.webContents.mainFrame,
  });

  try {
    require('./main');
    const deadline = Date.now() + 3000;
    while (!createdWindows.some((w) => w.pageName === 'prep') && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    await new Promise((r) => setTimeout(r, 40));

    const prepWin = createdWindows.find((w) => w.pageName === 'prep')!;
    const studioInst = refs.studio!;
    assert.ok(prepWin && studioInst);
    assert.equal(createdWindows.some((w) => w.pageName === 'hud' || w.pageName === 'mini'), false, 'hud/mini created lazily');
    const uncreatedHud = new MockBrowserWindow({ show: false });
    uncreatedHud.webContents.mainFrame.url = pathToFileURL(path.join(__dirname, 'renderer', 'hud.html')).href;
    const uncreatedMini = new MockBrowserWindow({ show: false });
    uncreatedMini.webContents.mainFrame.url = pathToFileURL(path.join(__dirname, 'renderer', 'mini.html')).href;
    const getHudWin = () => createdWindows.find((w) => w.pageName === 'hud') ?? uncreatedHud;
    const getMiniWin = () => createdWindows.find((w) => w.pageName === 'mini') ?? uncreatedMini;

    const getTopology = ipcHandlers.get('display:get-topology')!;
    const setDisplayConfig = ipcHandlers.get('display:set-config')!;
    const identifyDisplays = ipcHandlers.get('display:identify')!;
    const setMirrorOverride = ipcHandlers.get('display:set-mirror-override')!;
    const setPointerPrefs = ipcHandlers.get('display:set-pointer-prefs')!;
    const liveGet = ipcHandlers.get('live:get')!;
    const presenterGet = ipcHandlers.get('presenter:get-state')!;
    const presenterUpdatePrefs = ipcHandlers.get('presenter:update-prefs')!;

    // ── A. Decoupled profile persistence per fingerprint & live Stage reconfiguration ──
    const topo1 = (await getTopology(makeEvent(prepWin), { refresh: true })) as DisplayTopologyInfo;
    assert.equal(topo1.topology.probeStatus, 'ok');
    assert.equal(topo1.topology.displays.length, 3);
    assert.equal(topo1.displayTopology, 'multi-extended');
    assert.equal(topo1.policy, 'smart-isolate');
    assert.deepEqual(topo1.pointer, { mode: 'hover', style: 'laser' });

    const configured = (await setDisplayConfig(makeEvent(prepWin), {
      stageDisplayId: dB.id,
      prompterDisplayId: dC.id,
      prompterMode: 'console',
    })) as DisplayTopologyInfo;
    assert.equal(configured.resolvedStageDisplayId, dB.id);
    assert.equal(configured.resolvedPrompterDisplayId, dC.id);
    assert.equal(configured.effectivePrompterMode, 'console');

    // Verify profile was persisted under current topology fingerprint in settings.json
    const diskSettings = JSON.parse(
      await readFile(path.join(process.env.SETTINGS_TEST_ROOT, 'settings.json'), 'utf8'),
    ) as { displayProfiles?: Record<string, { stageDisplayId: number | 'auto'; prompterDisplayId: number | 'auto'; prompterMode: string }> };
    assert.equal(diskSettings.displayProfiles?.[topo1.topology.fingerprint]?.stageDisplayId, dB.id);
    assert.equal(diskSettings.displayProfiles?.[topo1.topology.fingerprint]?.prompterDisplayId, dC.id);

    // Start live Stage show -> opens Stage on dB and Presenter Console on dC
    studioInst.project = { id: studioProjectId, title: 'Decoupled Show', slides: [{}, {}] };
    await ipcHandlers.get('studio:start-preview-show')!(makeEvent(prepWin), 1);
    const stageWin = createdWindows.find((w) => w.pageName === 'stage')!;
    const presenterWinMock = createdWindows.find((w) => w.pageName === 'presenter')!;
    assert.ok(stageWin && presenterWinMock);
    stageWin.emit('ready-to-show');
    presenterWinMock.emit('ready-to-show');

    assert.equal(stageWin.bounds.x, dB.bounds.x, 'Stage opens on configured dB');
    assert.ok(
      presenterWinMock.bounds.x >= dC.workArea.x,
      `Console opens on configured dC, got x=${presenterWinMock.bounds.x}`,
    );

    // Rich state broadcast on LiveState & PresenterState
    const liveNow = liveGet(makeEvent(prepWin)) as LiveState;
    assert.equal(liveNow.resolvedStageDisplayId, dB.id);
    assert.equal(liveNow.resolvedPrompterDisplayId, dC.id);
    assert.equal(liveNow.effectivePrompterMode, 'console');
    assert.equal(liveNow.pointerSyncEligible, true);
    assert.equal(liveNow.hud.mirrorFused, false);
    assert.equal(liveNow.topology?.fingerprint, topo1.topology.fingerprint);

    const presNow = presenterGet(makeEvent(presenterWinMock)) as PresenterState;
    assert.equal(presNow.resolvedStageDisplayId, dB.id);
    assert.equal(presNow.resolvedPrompterDisplayId, dC.id);
    assert.equal(presNow.pointerSyncEligible, true);
    assert.equal(presNow.topology?.fingerprint, topo1.topology.fingerprint);

    // Identify displays passes active stage & prompter IDs
    await identifyDisplays(makeEvent(prepWin));
    assert.equal(identifyCalls.length, 1);
    assert.deepEqual(identifyCalls[0].opts, { stageDisplayId: dB.id, prompterDisplayId: dC.id });

    // Live Stage move via display:set-config moves Stage to dA & Console to dB without closing Stage!
    const movedLive = (await setDisplayConfig(makeEvent(presenterWinMock), {
      stageDisplayId: dA.id,
      prompterDisplayId: dB.id,
    })) as DisplayTopologyInfo;
    assert.equal(movedLive.resolvedStageDisplayId, dA.id);
    assert.equal(movedLive.resolvedPrompterDisplayId, dB.id);
    assert.equal(stageWin.destroyed, false);
    assert.equal(stageWin.bounds.x, dA.bounds.x, 'Live Stage must relocate cleanly to dA');
    assert.ok(
      presenterWinMock.bounds.x >= dB.workArea.x && presenterWinMock.bounds.x < dC.bounds.x,
      `Console must relocate cleanly to dB, got x=${presenterWinMock.bounds.x}`,
    );

    // ── B. Stage Pointer IPC Forwarding & Strict Sender Allowlist Security ──
    const pointerListeners = ipcOnHandlers.get('presenter:pointer') ?? [];
    assert.ok(pointerListeners.length >= 1, 'presenter:pointer listener must be registered');

    // Non-presenter windows and untrusted subframes CANNOT spoof presenter:pointer
    stageWin.sent.length = 0;
    const spoofPayload: StagePointerPayload = { visible: true, nx: 0.42, ny: 0.58, pressed: false, style: 'laser' };
    for (const fn of pointerListeners) {
      fn(makeEvent(prepWin), spoofPayload);
      fn(makeEvent(getMiniWin()), spoofPayload);
      fn(makeEvent(getHudWin()), spoofPayload);
      fn(makeEvent(stageWin), spoofPayload);
      fn(
        {
          sender: presenterWinMock.webContents,
          senderFrame: { parent: {}, url: presenterWinMock.webContents.mainFrame.url },
        },
        spoofPayload,
      );
    }
    assert.equal(
      stageWin.sent.filter((m) => m.channel === 'stage:pointer').length,
      0,
      'Non-presenter senders and subframes must never spoof stage:pointer',
    );

    // Authorized Presenter Console main frame forwards pointer cleanly to Stage
    for (const fn of pointerListeners) fn(makeEvent(presenterWinMock), spoofPayload);
    const forwarded = stageWin.sent.filter((m) => m.channel === 'stage:pointer');
    assert.equal(forwarded.length, 1);
    assert.deepEqual(forwarded[0].payload, spoofPayload);

    // Unauthorized senders blocked on display:* invoke IPCs
    assert.throws(() => getTopology(makeEvent(getHudWin())), /Unauthorized IPC sender/);
    assert.throws(() => setDisplayConfig(makeEvent(getHudWin()), { prompterMode: 'hud' }), /Unauthorized IPC sender/);
    assert.throws(() => identifyDisplays(makeEvent(stageWin)), /Unauthorized IPC sender/);
    assert.throws(() => setMirrorOverride(makeEvent(getHudWin()), { displayId: 1 }), /Unauthorized IPC sender/);
    assert.throws(() => setPointerPrefs(makeEvent(stageWin), { mode: 'off' }), /Unauthorized IPC sender/);

    // Turning pointer off via presenter:update-prefs persists prefs and clears Stage pointer immediately
    stageWin.sent.length = 0;
    await presenterUpdatePrefs(makeEvent(presenterWinMock), {
      pointer: { mode: 'off', style: 'cursor' },
      displayPolicy: 'warn-only', // disallowed key must be ignored
    });
    assert.equal(
      stageWin.sent.some(
        (m) => m.channel === 'stage:pointer' && (m.payload as StagePointerPayload).visible === false,
      ),
      true,
      'Turning pointer off must clear Stage pointer immediately',
    );
    const afterPtrOff = (await getTopology(makeEvent(prepWin))) as DisplayTopologyInfo;
    assert.deepEqual(afterPtrOff.pointer, { mode: 'off', style: 'cursor' });
    assert.equal(afterPtrOff.policy, 'smart-isolate', 'disallowed displayPolicy in presenter:update-prefs must be dropped');

    // Re-enable pointer via display:set-pointer-prefs
    const reEnabledPtr = (await setPointerPrefs(makeEvent(prepWin), {
      mode: 'press',
      style: 'laser',
    })) as StagePointerPrefs;
    assert.deepEqual(reEnabledPtr, { mode: 'press', style: 'laser' });

    // ── C. Prompter Mode === 'none' suppresses Console, HUD & Mini, while togglePrompter recovers ──
    await setDisplayConfig(makeEvent(prepWin), { prompterMode: 'none' });
    assert.equal(presenterWinMock.visible, false);
    assert.equal(getHudWin().visible, false);
    assert.equal(getMiniWin().visible, false);
    assert.equal((liveGet(makeEvent(prepWin)) as LiveState).effectivePrompterMode, 'none');

    // Changing only stageDisplayId (to dC, distinct from prompterDisplayId=dB) while prompterMode === 'none' must NOT spuriously flip sessionPrompterVisible on
    await setDisplayConfig(makeEvent(prepWin), { stageDisplayId: dC.id });
    assert.equal((liveGet(makeEvent(prepWin)) as LiveState).effectivePrompterMode, 'none');
    assert.equal((liveGet(makeEvent(prepWin)) as LiveState).hud.userHidden, true);
    assert.equal(presenterWinMock.visible, false);
    assert.equal(getHudWin().visible, false);

    // User can still toggle prompter back on via prompter:toggle!
    await ipcHandlers.get('prompter:toggle')!(makeEvent(prepWin));
    assert.equal(presenterWinMock.visible, true, 'prompter:toggle must allow re-enabling prompter from none');

    // Reset profile back to auto
    await setDisplayConfig(makeEvent(prepWin), { reset: true });
    assert.equal((await getTopology(makeEvent(prepWin)) as DisplayTopologyInfo).config.stageDisplayId, 'auto');

    // Reset during active PowerPoint show when prevMode === 'none' must re-enable HUD cleanly
    for (const fn of ipcOnHandlers.get('stage:close') ?? []) fn(makeEvent(prepWin));
    await new Promise((r) => setTimeout(r, 20));
    await setDisplayConfig(makeEvent(prepWin), { prompterMode: 'none' });
    refs.bridge!.emit('state', { kind: 'show', slide: 1, total: 3, name: 'Deck.pptx', path: '/tmp/Deck.pptx' });
    assert.equal(getHudWin().visible, false, 'PowerPoint show with prompterMode=none starts with HUD hidden');
    await setDisplayConfig(makeEvent(prepWin), { reset: true });
    assert.equal(getHudWin().visible, true, 'reset: true during active PowerPoint show from none must re-enable HUD');
    refs.bridge!.emit('state', { kind: 'none' });

    // Re-open Stage for partial-mirror & fail-closed optimistic-hide tests
    await ipcHandlers.get('studio:start-preview-show')!(makeEvent(prepWin), 1);
    const activePresenterWin = createdWindows.filter((w) => w.pageName === 'presenter').at(-1)!;
    const activeStageWin = createdWindows.filter((w) => w.pageName === 'stage').at(-1)!;
    assert.ok(activePresenterWin && activeStageWin);
    activeStageWin.emit('ready-to-show');
    activePresenterWin.emit('ready-to-show');

    // ── D. Partial Mirror (3-screen: A+B mirrored on id=1, C independent safe on id=3) ──
    const dMirroredAB: MockDisplay = { ...dA, isMirrored: true, mirrorCount: 2 };
    displays = [dMirroredAB, dC];
    const dismissBefore = identifyDismissCalls;
    screenEmitter.emit('display-removed');
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(identifyDismissCalls > dismissBefore, 'display change must dismiss DisplayIdentifier');

    const partialInfo = (await getTopology(makeEvent(prepWin))) as DisplayTopologyInfo;
    assert.equal(partialInfo.displayTopology, 'partial-mirrored');
    assert.equal(partialInfo.prompterSafety.fused, false, 'partial mirror with safe C must NOT fuse');
    assert.equal(partialInfo.prompterSafety.reason, 'partial-mirrored-safe');
    assert.equal(partialInfo.resolvedStageDisplayId, dMirroredAB.id);
    assert.equal(partialInfo.resolvedPrompterDisplayId, dC.id);
    assert.equal(partialInfo.pointerSyncEligible, true);
    assert.equal(activePresenterWin.visible, true);
    assert.ok(activePresenterWin.bounds.x >= dC.workArea.x, 'Console stays isolated on safe display C');

    // Swap attempt onto mirrored display is blocked safely!
    await ipcHandlers.get('presenter:swap-displays')!(makeEvent(activePresenterWin));
    assert.equal(
      ((await getTopology(makeEvent(prepWin))) as DisplayTopologyInfo).resolvedPrompterDisplayId,
      dC.id,
      'swap must be blocked when target display is mirrored',
    );

    // Hard-fence drag clamp: dragging Presenter Console onto mirrored display A snaps right back to safe C!
    activeStageWin.sent.length = 0;
    activePresenterWin.setBounds({ x: 100, y: 100, width: 960, height: 600 });
    activePresenterWin.emit('moved');
    assert.ok(
      activePresenterWin.bounds.x >= dC.workArea.x,
      `Console dragged onto mirrored A must bounce back to safe C, got x=${activePresenterWin.bounds.x}`,
    );
    assert.equal(
      activeStageWin.sent.some(
        (m) => m.channel === 'stage:pointer' && (m.payload as StagePointerPayload).visible === false,
      ),
      true,
      'Console fence snap-back must clear Stage pointer',
    );

    // Regression: switching from blocked mirrored A -> safe C via display:set-config MUST refresh
    // lastKnownMirrorFused so unplugging C immediately fires 0ms synchronous optimistic hide before probe settles!
    await setDisplayConfig(makeEvent(prepWin), { prompterDisplayId: dMirroredAB.id, prompterMode: 'console' });
    screenEmitter.emit('display-metrics-changed', {}, dMirroredAB, ['bounds']);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(activePresenterWin.visible, false, 'Picking mirrored A fuses Console');
    await setDisplayConfig(makeEvent(prepWin), { prompterDisplayId: dC.id, prompterMode: 'console' });
    assert.equal(activePresenterWin.visible, true, 'Switching back to safe C restores Console');

    // Arm deferred probe, unplug safe C -> Console MUST hide synchronously at 0ms while probe is still pending!
    deferredProbe.active = true;
    displays = [dMirroredAB];
    screenEmitter.emit('display-removed');
    assert.equal(
      activePresenterWin.visible,
      false,
      '0ms optimistic hide MUST fire synchronously on display-removed after blocked A -> safe C transition',
    );
    assert.equal(getHudWin().visible, false);
    assert.equal(getMiniWin().visible, false);
    assert.ok(deferredProbe.release, 'deferred topology probe must be in flight');
    deferredProbe.release();
    deferredProbe.release = null;
    await new Promise((r) => setTimeout(r, 40));

    // Re-attach safe C so HUD/Mini fence & inline launch tests run cleanly on partial mirror
    displays = [dMirroredAB, dC];
    screenEmitter.emit('display-added');
    await new Promise((r) => setTimeout(r, 40));

    // Hard-fence drag clamp for HUD onto mirrored A -> clamps onto safe C!
    await setDisplayConfig(makeEvent(prepWin), { prompterMode: 'hud' });
    assert.equal(getHudWin().visible, true);
    assert.ok(getHudWin().bounds.x >= dC.workArea.x, 'HUD opens isolated on safe C');
    const dragToggleAcc = [...registeredShortcuts.keys()].find((k) => k.endsWith('+M'))!;
    assert.ok(dragToggleAcc, 'HUD drag toggle shortcut must be registered');
    registeredShortcuts.get(dragToggleAcc)!(); // unlock HUD drag
    await Promise.resolve();
    cursorPoint = { x: dC.bounds.x + 120, y: 100 };
    for (const fn of ipcOnHandlers.get('hud:drag') ?? []) fn(makeEvent(getHudWin()), 'start');
    cursorPoint = { x: 100, y: 100 }; // inside mirrored A!
    for (const fn of ipcOnHandlers.get('hud:drag') ?? []) fn(makeEvent(getHudWin()), 'move');
    assert.ok(getHudWin().bounds.x >= dC.workArea.x, `HUD dragged onto mirrored A must clamp to safe C, got x=${getHudWin().bounds.x}`);
    for (const fn of ipcOnHandlers.get('hud:drag') ?? []) fn(makeEvent(getHudWin()), 'end');
    registeredShortcuts.get(dragToggleAcc)!(); // re-lock HUD drag
    await Promise.resolve();

    // Mini dragged onto mirrored A also clamps onto safe C (lazily create mini first via collapse-mini)
    await ipcHandlers.get('live:collapse-mini')!(makeEvent(prepWin));
    cursorPoint = { x: 100, y: 100 };
    for (const fn of ipcOnHandlers.get('mini:drag') ?? []) fn(makeEvent(getMiniWin()), 'start');
    for (const fn of ipcOnHandlers.get('mini:drag') ?? []) fn(makeEvent(getMiniWin()), 'move');
    assert.ok(getMiniWin().bounds.x >= dC.workArea.x, `Mini dragged onto mirrored A must clamp to safe C, got x=${getMiniWin().bounds.x}`);
    for (const fn of ipcOnHandlers.get('mini:drag') ?? []) fn(makeEvent(getMiniWin()), 'end');

    // Inline displayConfig override on launch (`prompterMode: 'none'`) suppresses Console, HUD, and Mini cleanly
    for (const fn of ipcOnHandlers.get('stage:close') ?? []) fn(makeEvent(prepWin));
    await new Promise((r) => setTimeout(r, 20));
    await ipcHandlers.get('studio:start-preview-show')!(makeEvent(prepWin), 1, {
      displayConfig: { prompterMode: 'none' },
    });
    const noPrompterLive = liveGet(makeEvent(prepWin)) as LiveState;
    assert.equal(noPrompterLive.stageActive, true);
    assert.equal(noPrompterLive.effectivePrompterMode, 'none');
    assert.equal(noPrompterLive.presenterOpen, false);
    assert.equal(getHudWin().visible, false);
    assert.equal(getMiniWin().visible, false);

    // Restore HUD mode before unplugging C so full-fuse transition is verified directly
    await setDisplayConfig(makeEvent(prepWin), { prompterMode: 'hud' });
    assert.equal(getHudWin().visible, true);

    // ── E. Session-scoped mirror override granted & automatically revoked on unplug/policy change ──
    // Unplug safe C -> ONLY mirrored A+B remains -> immediate fuse!
    displays = [dMirroredAB];
    screenEmitter.emit('display-removed');
    await new Promise((r) => setTimeout(r, 40));

    const fusedInfo = (await getTopology(makeEvent(prepWin))) as DisplayTopologyInfo;
    assert.equal(fusedInfo.prompterSafety.fused, true);
    assert.equal(fusedInfo.prompterSafety.reason, 'all-mirrored-blocked');
    assert.equal(getHudWin().visible, false);
    assert.equal(activePresenterWin.visible, false);
    assert.equal(getMiniWin().visible, false);

    // Grant explicit session-only mirror override for display 1 -> prompter allowed with warnOnly
    const overridden = (await setMirrorOverride(makeEvent(prepWin), {
      displayId: dMirroredAB.id,
    })) as DisplayTopologyInfo;
    assert.equal(overridden.prompterSafety.overrideActive, true);
    assert.equal(overridden.prompterSafety.warnOnly, true);
    assert.equal(overridden.prompterSafety.fused, false);
    assert.equal(overridden.statusCode, 'mirror-override');
    assert.equal(overridden.mirrorOverrideDisplayId, dMirroredAB.id);
    assert.equal(getHudWin().visible, true, 'Session override allows HUD on mirrored display');

    // ANY display topology change MUST auto-revoke mirrorOverrideDisplayId!
    screenEmitter.emit('display-metrics-changed', {}, dMirroredAB, ['bounds']);
    await new Promise((r) => setTimeout(r, 40));
    const afterMetrics = (await getTopology(makeEvent(prepWin))) as DisplayTopologyInfo;
    assert.equal(afterMetrics.mirrorOverrideDisplayId, null, 'bounds change must auto-revoke mirror override');
    assert.equal(afterMetrics.prompterSafety.overrideActive, false);
    assert.equal(afterMetrics.prompterSafety.fused, true);
    assert.equal(getHudWin().visible, false);

    // Grant override again, then changing displayPolicy MUST auto-revoke it!
    await setMirrorOverride(makeEvent(prepWin), { displayId: dMirroredAB.id });
    assert.equal(
      ((await getTopology(makeEvent(prepWin))) as DisplayTopologyInfo).mirrorOverrideDisplayId,
      dMirroredAB.id,
    );
    await ipcHandlers.get('settings:update')!(makeEvent(prepWin), { displayPolicy: 'strict-all' });
    const afterPolicy = (await getTopology(makeEvent(prepWin))) as DisplayTopologyInfo;
    assert.equal(afterPolicy.mirrorOverrideDisplayId, null, 'displayPolicy change must auto-revoke mirror override');
    assert.equal(afterPolicy.prompterSafety.reason, 'strict-policy-blocked');
    assert.equal(afterPolicy.prompterSafety.fused, true);

    // Explicit revoke via null works cleanly too
    await setMirrorOverride(makeEvent(prepWin), { displayId: dMirroredAB.id });
    const revoked = (await setMirrorOverride(makeEvent(prepWin), { displayId: null })) as DisplayTopologyInfo;
    assert.equal(revoked.mirrorOverrideDisplayId, null);
    assert.equal(revoked.prompterSafety.fused, true);

    // Clean shutdown dismisses DisplayIdentifier
    const dismissBeforeQuit = identifyDismissCalls;
    appEmitter.emit('before-quit', { preventDefault: () => {} });
    await new Promise((r) => setTimeout(r, 30));
    appEmitter.emit('will-quit');
    assert.ok(identifyDismissCalls > dismissBeforeQuit);
  } finally {
    modAny._load = origLoad;
    if (prevMain) require.cache[mainPath] = prevMain;
    else delete require.cache[mainPath];
    if (prevStage) require.cache[stagePath] = prevStage;
    else delete require.cache[stagePath];
    if (prevPresWin) require.cache[presWinPath] = prevPresWin;
    else delete require.cache[presWinPath];
    for (const [k, v] of Object.entries(prevRoots)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    for (const l of process.listeners('unhandledRejection')) {
      if (!origUnhandled.has(l)) process.removeListener('unhandledRejection', l);
    }
    for (const l of process.listeners('uncaughtException')) {
      if (!origUncaught.has(l)) process.removeListener('uncaughtException', l);
    }
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

// ── 4. Auto Temporary Extend on Full Mirror & Auto-Restore Integration Tests ──

interface MirrorSwitchHarness {
  prepWin: MockBrowserWindow;
  hudWin: MockBrowserWindow;
  miniWin: MockBrowserWindow;
  createdWindows: MockBrowserWindow[];
  ipcHandlers: Map<string, (event: unknown, ...args: unknown[]) => unknown>;
  ipcOnHandlers: Map<string, Array<(event: unknown, ...args: unknown[]) => void>>;
  appEmitter: EventEmitter;
  screenEmitter: EventEmitter;
  bridge: EventEmitter & { start: () => void; stop: () => void };
  settingsRoot: string;
  studioInst: { project: { id: string; title: string; slides: Array<{ skip?: boolean }> } | null };
  studioProjectId: string;
  startSlideShowCalls: Array<{ sourcePath: string; slide?: number; dual?: boolean }>;
  makeEvent: (win: MockBrowserWindow) => {
    sender: MockBrowserWindow['webContents'];
    senderFrame: MockBrowserWindow['webContents']['mainFrame'];
  };
  getDisplays: () => MockDisplay[];
  setDisplays: (next: MockDisplay[]) => void;
  setProbeStatus: (next: 'ok' | 'unknown') => void;
  getNotices: () => Array<{ kind: string; text: string }>;
  mainExports: {
    isFullMirrorEligibleForAutoExtend: (
      topology: DisplayTopologySnapshot,
      platform?: NodeJS.Platform,
    ) => boolean;
  };
  cleanup: () => Promise<void>;
}

async function bootMainWithMockMirrorSwitch(opts: {
  initialDisplays: MockDisplay[];
  probeStatus?: 'ok' | 'unknown';
  initialSettings?: Record<string, unknown>;
  settleTimeoutMs?: number;
  settlePollMs?: number;
  switcher: {
    unmirrorTemporarily: () => Promise<TempUnmirrorResult>;
    restoreMirrored: (session?: TempUnmirrorSession | null) => Promise<TempRestoreResult>;
    recoverStaleSessionOnStartup?: () => Promise<TempRestoreResult | null>;
  };
}): Promise<MirrorSwitchHarness> {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'auro-temp-extend-main-'));
  const prevEnv: Record<string, string | undefined> = {
    SETTINGS_TEST_ROOT: process.env.SETTINGS_TEST_ROOT,
    DECK_TEST_ROOT: process.env.DECK_TEST_ROOT,
    STUDIO_TEST_ROOT: process.env.STUDIO_TEST_ROOT,
    WIKI_TEST_ROOT: process.env.WIKI_TEST_ROOT,
    MEETING_TEST_ROOT: process.env.MEETING_TEST_ROOT,
    AURO_TEMP_UNMIRROR_SETTLE_TIMEOUT_MS: process.env.AURO_TEMP_UNMIRROR_SETTLE_TIMEOUT_MS,
    AURO_TEMP_UNMIRROR_SETTLE_POLL_MS: process.env.AURO_TEMP_UNMIRROR_SETTLE_POLL_MS,
    AURO_TEMP_UNMIRROR_RESTORE_SETTLE_TIMEOUT_MS: process.env.AURO_TEMP_UNMIRROR_RESTORE_SETTLE_TIMEOUT_MS,
  };
  process.env.SETTINGS_TEST_ROOT = path.join(tmpRoot, 'settings');
  process.env.DECK_TEST_ROOT = path.join(tmpRoot, 'decks');
  process.env.STUDIO_TEST_ROOT = path.join(tmpRoot, 'studio');
  process.env.WIKI_TEST_ROOT = path.join(tmpRoot, 'wiki');
  process.env.MEETING_TEST_ROOT = path.join(tmpRoot, 'meetings');
  process.env.AURO_TEMP_UNMIRROR_SETTLE_TIMEOUT_MS = String(opts.settleTimeoutMs ?? 120);
  process.env.AURO_TEMP_UNMIRROR_SETTLE_POLL_MS = String(opts.settlePollMs ?? 10);
  process.env.AURO_TEMP_UNMIRROR_RESTORE_SETTLE_TIMEOUT_MS = String(opts.settleTimeoutMs ?? 120);

  await Promise.all([
    mkdir(process.env.SETTINGS_TEST_ROOT, { recursive: true }),
    mkdir(process.env.DECK_TEST_ROOT, { recursive: true }),
    mkdir(process.env.STUDIO_TEST_ROOT, { recursive: true }),
    mkdir(process.env.WIKI_TEST_ROOT, { recursive: true }),
    mkdir(process.env.MEETING_TEST_ROOT, { recursive: true }),
  ]);
  if (opts.initialSettings) {
    await writeFile(
      path.join(process.env.SETTINGS_TEST_ROOT, 'settings.json'),
      JSON.stringify(opts.initialSettings),
      'utf8',
    );
  }

  const studioProjectId = 'st-mirror-switch-e2e';
  const studioHtmlDir = path.join(process.env.STUDIO_TEST_ROOT, studioProjectId, 'deck');
  const studioHtmlPath = path.join(studioHtmlDir, 'index.html');
  await mkdir(studioHtmlDir, { recursive: true });
  await writeFile(studioHtmlPath, '<html><body><section>Slide 1</section><section>Slide 2</section></body></html>', 'utf8');

  let displays: MockDisplay[] = [...opts.initialDisplays];
  let probeStatus: 'ok' | 'unknown' = opts.probeStatus ?? 'ok';

  const appEmitter = new EventEmitter();
  const screenEmitter = new EventEmitter();
  const ipcHandlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  const ipcOnHandlers = new Map<string, Array<(event: unknown, ...args: unknown[]) => void>>();
  const createdWindows: MockBrowserWindow[] = [];
  const startSlideShowCalls: Array<{ sourcePath: string; slide?: number; dual?: boolean }> = [];
  const notices: Array<{ kind: string; text: string }> = [];

  class TrackedWin extends MockBrowserWindow {
    constructor(winOpts?: ConstructorParameters<typeof MockBrowserWindow>[0]) {
      super(winOpts);
      createdWindows.push(this);
    }
  }

  const fakeScreen = Object.assign(screenEmitter, {
    getAllDisplays: () => displays,
    getPrimaryDisplay: () => displays[0],
    getDisplayNearestPoint: (pt: { x: number; y: number }) =>
      displays.find((d) => pt.x >= d.bounds.x && pt.x < d.bounds.x + d.bounds.width) ?? displays[0],
    getDisplayMatching: (rect: { x: number; y: number; width: number; height: number }) =>
      displays.find((d) => rect.x >= d.bounds.x && rect.x < d.bounds.x + d.bounds.width) ?? displays[0],
    getCursorScreenPoint: () => ({ x: 100, y: 100 }),
  });

  const mockSession = {
    setPermissionCheckHandler: () => {},
    setPermissionRequestHandler: () => {},
    on: () => {},
    protocol: { handle: () => {} },
    webRequest: { onBeforeRequest: () => {} },
  };

  const refs: {
    bridge: (EventEmitter & { start: () => void; stop: () => void }) | null;
    studio: { project: { id: string; title: string; slides: Array<{ skip?: boolean }> } | null } | null;
  } = { bridge: null, studio: null };

  const mockSwitcher: DisplayMirrorSwitcher = {
    unmirrorTemporarily: () => opts.switcher.unmirrorTemporarily(),
    restoreMirrored: (session?: TempUnmirrorSession | null) => opts.switcher.restoreMirrored(session),
    recoverStaleSessionOnStartup: () =>
      opts.switcher.recoverStaleSessionOnStartup
        ? opts.switcher.recoverStaleSessionOnStartup()
        : Promise.resolve(null),
  };

  const origUnhandled = new Set(process.listeners('unhandledRejection'));
  const origUncaught = new Set(process.listeners('uncaughtException'));
  const modAny = Module as unknown as { _load: (req: string, parent: unknown, isMain: boolean) => unknown };
  const origLoad = modAny._load;
  const mainPath = require.resolve('./main');
  const stagePath = require.resolve('./stage');
  const presWinPath = require.resolve('./presenter-window');
  const prevMain = require.cache[mainPath];
  const prevStage = require.cache[stagePath];
  const prevPresWin = require.cache[presWinPath];
  delete require.cache[mainPath];
  delete require.cache[stagePath];
  delete require.cache[presWinPath];

  modAny._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === 'electron') {
      return {
        app: Object.assign(appEmitter, {
          isPackaged: false,
          isReady: () => true,
          whenReady: () => Promise.resolve(),
          getPath: () => tmpRoot,
          setName: () => {},
          setPath: () => {},
          setAppUserModelId: () => {},
          requestSingleInstanceLock: () => true,
          quit: () => {},
          exit: () => {},
        }),
        BrowserWindow: TrackedWin,
        clipboard: { writeText: () => {} },
        dialog: {
          showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
          showSaveDialog: async () => ({ canceled: true }),
        },
        globalShortcut: {
          register: () => true,
          unregisterAll: () => {},
        },
        ipcMain: {
          handle: (ch: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
            ipcHandlers.set(ch, fn);
          },
          on: (ch: string, fn: (event: unknown, ...args: unknown[]) => void) => {
            const list = ipcOnHandlers.get(ch) ?? [];
            list.push(fn);
            ipcOnHandlers.set(ch, list);
          },
        },
        Menu: { buildFromTemplate: () => ({}), setApplicationMenu: () => {} },
        Notification: { isSupported: () => false },
        protocol: { registerSchemesAsPrivileged: () => {}, handle: () => {} },
        screen: fakeScreen,
        session: { defaultSession: mockSession, fromPartition: () => mockSession },
        shell: { openExternal: async () => {}, trashItem: async () => {}, openPath: async () => '' },
        safeStorage: { isAsyncEncryptionAvailable: async () => false },
        systemPreferences: { getMediaAccessStatus: () => 'denied', askForMediaAccess: async () => false },
      };
    }
    if (request === './pages') {
      const actual = origLoad.call(this, request, parent, isMain) as typeof import('./pages');
      return {
        ...actual,
        loadPage: async (win: MockBrowserWindow, page: string) => {
          win.pageName = page;
          win.webContents.mainFrame.url = pathToFileURL(path.join(__dirname, 'renderer', `${page}.html`)).href;
        },
      };
    }
    if (request === './displays') {
      const actual = origLoad.call(this, request, parent, isMain) as typeof import('./displays');
      return {
        ...actual,
        findInternalDisplay: () => displays.find((d) => d.internal) ?? displays[0],
        probeDisplayTopology: async (list?: readonly Display[]) => {
          const target = (list as readonly MockDisplay[] | undefined) ?? displays;
          return makeSnapshot(target, probeStatus, displays[0]?.id);
        },
      };
    }
    if (request === './display-identify') {
      return {
        DisplayIdentifier: class {
          identify() {}
          dismiss() {}
        },
      };
    }
    if (request === './display-mirror-switch') {
      const actual = origLoad.call(this, request, parent, isMain) as typeof import('./display-mirror-switch');
      return {
        ...actual,
        createDisplayMirrorSwitcher: () => mockSwitcher,
        unmirrorDisplaysTemporarily: () => mockSwitcher.unmirrorTemporarily(),
        restoreTemporarilyUnmirroredDisplays: (s?: TempUnmirrorSession | null) => mockSwitcher.restoreMirrored(s),
        recoverStaleTempUnmirrorOnStartup: () => mockSwitcher.recoverStaleSessionOnStartup(),
      };
    }
    if (request === './ppt-bridge') {
      return {
        PowerPointBridge: class extends EventEmitter {
          constructor() {
            super();
            refs.bridge = this;
          }
          start() {}
          stop() {}
        },
      };
    }
    if (request === './ppt-export') {
      const actual = origLoad.call(this, request, parent, isMain) as Record<string, unknown>;
      return {
        ...actual,
        listPresentations: async () => [],
        startSlideShow: async (sourcePath: string, slide?: number, dual?: boolean) => {
          startSlideShowCalls.push({ sourcePath, slide, dual });
        },
      };
    }
    if (request === './studio-service') {
      const actual = origLoad.call(this, request, parent, isMain) as typeof import('./studio-service');
      return {
        ...actual,
        StudioService: class extends actual.StudioService {
          constructor() {
            super();
            refs.studio = this as unknown as typeof refs.studio;
          }
          override buildPreviewDeck() {
            return null;
          }
        },
      };
    }
    if (request === './window-state') {
      return {
        prepWindowBounds: () => ({ x: 0, y: 0, width: 1200, height: 800, minWidth: 1080, minHeight: 680 }),
        rememberPrepWindow: () => {},
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  let mainExports: MirrorSwitchHarness['mainExports'];
  try {
    mainExports = require('./main') as MirrorSwitchHarness['mainExports'];
    const deadline = Date.now() + 3000;
    while (!createdWindows.some((w) => w.pageName === 'prep') && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    await new Promise((r) => setTimeout(r, 50));
  } catch (err) {
    modAny._load = origLoad;
    if (prevMain) require.cache[mainPath] = prevMain;
    else delete require.cache[mainPath];
    if (prevStage) require.cache[stagePath] = prevStage;
    else delete require.cache[stagePath];
    if (prevPresWin) require.cache[presWinPath] = prevPresWin;
    else delete require.cache[presWinPath];
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await rm(tmpRoot, { recursive: true, force: true });
    throw err;
  }

  const prepWin = createdWindows.find((w) => w.pageName === 'prep')!;
  const studioInst = refs.studio!;
  assert.ok(prepWin && studioInst);
  const uncreatedHud = new MockBrowserWindow({ show: false });
  uncreatedHud.webContents.mainFrame.url = pathToFileURL(path.join(__dirname, 'renderer', 'hud.html')).href;
  const uncreatedMini = new MockBrowserWindow({ show: false });
  uncreatedMini.webContents.mainFrame.url = pathToFileURL(path.join(__dirname, 'renderer', 'mini.html')).href;

  const collectNotices = () => {
    const seen = new Set<number>();
    const out: Array<{ kind: string; text: string }> = [];
    for (const msg of prepWin.sent) {
      if (msg.channel === 'app-notice') {
        const n = msg.payload as PrepState['notice'];
        if (n && !seen.has(n.seq)) {
          seen.add(n.seq);
          out.push({ kind: n.kind, text: n.text });
        }
        continue;
      }
      if (msg.channel !== 'prep-state') continue;
      const n = (msg.payload as PrepState)?.notice;
      if (n && !seen.has(n.seq)) {
        seen.add(n.seq);
        out.push({ kind: n.kind, text: n.text });
      }
    }
    return [...notices, ...out];
  };

  return {
    prepWin,
    get hudWin() {
      return createdWindows.find((w) => w.pageName === 'hud') ?? uncreatedHud;
    },
    get miniWin() {
      return createdWindows.find((w) => w.pageName === 'mini') ?? uncreatedMini;
    },
    createdWindows,
    ipcHandlers,
    ipcOnHandlers,
    appEmitter,
    screenEmitter,
    bridge: refs.bridge!,
    settingsRoot: process.env.SETTINGS_TEST_ROOT!,
    studioInst,
    studioProjectId,
    startSlideShowCalls,
    makeEvent: (win) => ({
      sender: win.webContents,
      senderFrame: win.webContents.mainFrame,
    }),
    getDisplays: () => displays,
    setDisplays: (next) => {
      displays = [...next];
    },
    setProbeStatus: (next) => {
      probeStatus = next;
    },
    getNotices: collectNotices,
    mainExports,
    cleanup: async () => {
      try {
        appEmitter.emit('before-quit', { preventDefault: () => {} });
        await new Promise((r) => setTimeout(r, 30));
        appEmitter.emit('will-quit');
      } finally {
        modAny._load = origLoad;
        if (prevMain) require.cache[mainPath] = prevMain;
        else delete require.cache[mainPath];
        if (prevStage) require.cache[stagePath] = prevStage;
        else delete require.cache[stagePath];
        if (prevPresWin) require.cache[presWinPath] = prevPresWin;
        else delete require.cache[presWinPath];
        for (const [k, v] of Object.entries(prevEnv)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
        for (const l of process.listeners('unhandledRejection')) {
          if (!origUnhandled.has(l)) process.removeListener('unhandledRejection', l);
        }
        for (const l of process.listeners('uncaughtException')) {
          if (!origUncaught.has(l)) process.removeListener('uncaughtException', l);
        }
        await rm(tmpRoot, { recursive: true, force: true });
      }
    },
  };
}

const MIRRORED_PAIR_INTERNAL: MockDisplay = {
  id: 1,
  internal: true,
  label: 'Built-in Retina',
  scaleFactor: 2,
  bounds: { x: 0, y: 0, width: 1512, height: 982 },
  workArea: { x: 0, y: 38, width: 1512, height: 944 },
  isMirrored: true,
  mirrorCount: 2,
};

const EXTENDED_INTERNAL: MockDisplay = {
  id: 1,
  internal: true,
  label: 'Built-in Retina',
  scaleFactor: 2,
  bounds: { x: 0, y: 0, width: 1512, height: 982 },
  workArea: { x: 0, y: 38, width: 1512, height: 944 },
  isMirrored: false,
  mirrorCount: 1,
};

const EXTENDED_EXTERNAL: MockDisplay = {
  id: 2,
  internal: false,
  label: 'HDMI Projector',
  scaleFactor: 1,
  bounds: { x: 1512, y: 0, width: 1920, height: 1080 },
  workArea: { x: 1512, y: 0, width: 1920, height: 1080 },
  isMirrored: false,
  mirrorCount: 1,
};

const SAFE_THIRD_MONITOR: MockDisplay = {
  id: 3,
  internal: false,
  label: 'Dell Desk Monitor',
  scaleFactor: 2,
  bounds: { x: 3432, y: 0, width: 2560, height: 1440 },
  workArea: { x: 3432, y: 25, width: 2560, height: 1415 },
  isMirrored: false,
  mirrorCount: 1,
};

function makeMockSession(): TempUnmirrorSession {
  return process.platform === 'win32'
    ? {
        version: 1,
        platform: 'win32',
        createdAt: Date.now(),
        winPreviousTopology: 'clone',
      }
    : {
        version: 1,
        platform: 'darwin',
        createdAt: Date.now(),
        macPairs: [{ secondaryId: EXTENDED_EXTERNAL.id, primaryId: EXTENDED_INTERNAL.id }],
        preferredSpeakerDisplayId: EXTENDED_INTERNAL.id,
        preferredStageDisplayId: EXTENDED_EXTERNAL.id,
      };
}

test('auto-extend lifecycle (2-screen full mirror): 0ms pre-hide before unmirror -> Stage on external + Console on internal -> Stage close 0ms pre-hide before restore -> mirror restored', async () => {
  const events: string[] = [];
  let unmirrorCalls = 0;
  let restoreCalls = 0;
  let restoredSession: TempUnmirrorSession | null | undefined;
  let harnessRef: MirrorSwitchHarness | null = null;

  const h = await bootMainWithMockMirrorSwitch({
    initialDisplays: [MIRRORED_PAIR_INTERNAL],
    initialSettings: { autoExtendOnFullMirror: true },
    switcher: {
      unmirrorTemporarily: async () => {
        unmirrorCalls += 1;
        // CRITICAL: Verify 0ms pre-hide BEFORE OS unmirror runs!
        assert.equal(harnessRef!.hudWin.visible, false, 'HUD must be hidden BEFORE unmirrorTemporarily runs');
        assert.equal(harnessRef!.miniWin.visible, false, 'Mini must be hidden BEFORE unmirrorTemporarily runs');
        for (const w of harnessRef!.createdWindows.filter((x) => x.pageName === 'presenter')) {
          assert.equal(w.visible, false, 'Presenter Console must be hidden BEFORE unmirrorTemporarily runs');
        }
        events.push('unmirror');
        harnessRef!.setDisplays([EXTENDED_INTERNAL, EXTENDED_EXTERNAL]);
        harnessRef!.screenEmitter.emit('display-added');
        return { ok: true, session: makeMockSession() };
      },
      restoreMirrored: async (session) => {
        restoreCalls += 1;
        restoredSession = session;
        // CRITICAL: Verify 0ms pre-hide BEFORE OS merges screens back into Mirror Mode!
        assert.equal(harnessRef!.hudWin.visible, false, 'HUD must be hidden BEFORE restoreMirrored runs');
        assert.equal(harnessRef!.miniWin.visible, false, 'Mini must be hidden BEFORE restoreMirrored runs');
        for (const w of harnessRef!.createdWindows.filter((x) => x.pageName === 'presenter')) {
          assert.equal(w.visible, false, 'Presenter Console must be hidden BEFORE restoreMirrored runs');
        }
        events.push('restore');
        harnessRef!.setDisplays([MIRRORED_PAIR_INTERNAL]);
        harnessRef!.screenEmitter.emit('display-removed');
        return { ok: true, restored: true };
      },
    },
  });
  harnessRef = h;

  try {
    // Pure eligibility guard checks across platforms & topologies
    assert.equal(
      h.mainExports.isFullMirrorEligibleForAutoExtend(makeSnapshot([MIRRORED_PAIR_INTERNAL], 'ok'), 'darwin'),
      true,
    );
    assert.equal(
      h.mainExports.isFullMirrorEligibleForAutoExtend(makeSnapshot([MIRRORED_PAIR_INTERNAL], 'ok'), 'win32'),
      true,
    );
    assert.equal(
      h.mainExports.isFullMirrorEligibleForAutoExtend(makeSnapshot([MIRRORED_PAIR_INTERNAL], 'ok'), 'linux'),
      false,
    );
    assert.equal(
      h.mainExports.isFullMirrorEligibleForAutoExtend(makeSnapshot([MIRRORED_PAIR_INTERNAL], 'unknown'), 'darwin'),
      false,
    );
    assert.equal(
      h.mainExports.isFullMirrorEligibleForAutoExtend(
        makeSnapshot([MIRRORED_PAIR_INTERNAL, SAFE_THIRD_MONITOR], 'ok'),
        'darwin',
      ),
      false,
      '3-screen partial-mirrored must NEVER be eligible for auto-extend',
    );
    assert.equal(
      h.mainExports.isFullMirrorEligibleForAutoExtend(makeSnapshot([EXTENDED_INTERNAL], 'ok'), 'darwin'),
      false,
      'single unmirrored display must NEVER be eligible',
    );

    const liveGet = h.ipcHandlers.get('live:get')!;
    const getTopology = h.ipcHandlers.get('display:get-topology')!;
    const presenterGet = h.ipcHandlers.get('presenter:get-state')!;

    // Initial full-mirror state advertises canAutoExtendMirror=true, tempUnmirrorActive=false, mirrorFused=true
    const beforeLive = liveGet(h.makeEvent(h.prepWin)) as LiveState;
    assert.equal(beforeLive.autoExtendOnFullMirror, true);
    assert.equal(beforeLive.tempUnmirrorActive, false);
    assert.equal(beforeLive.canAutoExtendMirror, true);
    assert.equal(beforeLive.hud.mirrorFused, true);

    // Even if user granted a temporary mirror override & opened HUD before launching Stage,
    // Step A 0ms pre-hide must hide HUD before unmirrorTemporarily runs!
    await h.ipcHandlers.get('display:set-mirror-override')!(h.makeEvent(h.prepWin), {
      displayId: MIRRORED_PAIR_INTERNAL.id,
    });
    await h.ipcHandlers.get('live:set-hud-hidden')!(h.makeEvent(h.prepWin), false);
    assert.equal(h.hudWin.visible, true, 'HUD was visible under override prior to launch');

    // Launch native Stage show -> triggers auto-extend -> opens Stage on external + Console on internal
    h.studioInst.project = { id: h.studioProjectId, title: 'Auto Extend Show', slides: [{}, {}] };
    await h.ipcHandlers.get('studio:start-preview-show')!(h.makeEvent(h.prepWin), 1);

    assert.equal(unmirrorCalls, 1, 'Stage launch on full mirror must call unmirrorTemporarily once');
    assert.equal(restoreCalls, 0);

    const stageWin = h.createdWindows.find((w) => w.pageName === 'stage')!;
    const presenterWinMock = h.createdWindows.find((w) => w.pageName === 'presenter')!;
    assert.ok(stageWin && presenterWinMock, 'Stage and Presenter Console windows must be created');
    stageWin.emit('ready-to-show');
    presenterWinMock.emit('ready-to-show');

    assert.equal(stageWin.bounds.x, EXTENDED_EXTERNAL.bounds.x, 'Stage must open on external display');
    assert.ok(
      presenterWinMock.bounds.x >= EXTENDED_INTERNAL.workArea.x &&
        presenterWinMock.bounds.x < EXTENDED_EXTERNAL.bounds.x,
      `Presenter Console must open on internal display, got x=${presenterWinMock.bounds.x}`,
    );
    assert.equal(presenterWinMock.visible, true);

    const duringLive = liveGet(h.makeEvent(h.prepWin)) as LiveState;
    assert.equal(duringLive.tempUnmirrorActive, true);
    assert.equal(duringLive.canAutoExtendMirror, false);
    assert.equal(duringLive.hud.mirrorFused, false);
    assert.equal(duringLive.resolvedStageDisplayId, EXTENDED_EXTERNAL.id);
    assert.equal(duringLive.resolvedPrompterDisplayId, EXTENDED_INTERNAL.id);

    const duringPres = presenterGet(h.makeEvent(presenterWinMock)) as PresenterState;
    assert.equal(duringPres.tempUnmirrorActive, true);
    assert.equal(duringPres.canAutoExtendMirror, false);
    assert.equal(duringPres.autoExtendOnFullMirror, true);
    assert.equal(duringPres.mirrorFused, false);

    // Close Stage -> 0ms pre-hide BEFORE restore -> restores mirror automatically
    for (const fn of h.ipcOnHandlers.get('stage:close') ?? []) fn(h.makeEvent(h.prepWin));
    await new Promise((r) => setTimeout(r, 50));

    assert.equal(restoreCalls, 1, 'Stage close must automatically call restoreMirrored once');
    assert.ok(restoredSession, 'restoreMirrored must receive the active TempUnmirrorSession');
    assert.deepEqual(events, ['unmirror', 'restore']);

    const afterLive = liveGet(h.makeEvent(h.prepWin)) as LiveState;
    assert.equal(afterLive.tempUnmirrorActive, false);
    assert.equal(afterLive.canAutoExtendMirror, true);
    assert.equal(afterLive.hud.mirrorFused, true);
    assert.equal(h.hudWin.visible, false);
    assert.equal(presenterWinMock.visible, false);

    const afterTopo = (await getTopology(h.makeEvent(h.prepWin))) as DisplayTopologyInfo;
    assert.equal(afterTopo.tempUnmirrorActive, false);
    assert.equal(afterTopo.canAutoExtendMirror, true);

    const noticeTexts = h.getNotices().map((n) => n.text);
    assert.ok(
      noticeTexts.includes('已自动临时切换为扩展模式，结束放映将自动还原镜像'),
      `expected auto-extend toast, got: ${JSON.stringify(noticeTexts)}`,
    );
    assert.ok(
      noticeTexts.includes('已自动恢复屏幕镜像'),
      `expected auto-restore toast, got: ${JSON.stringify(noticeTexts)}`,
    );
  } finally {
    await h.cleanup();
  }
});

test('auto-extend non-interference (3-screen partial mirror): Stage launch MUST NOT call unmirrorTemporarily and keeps safe screen C isolated', async () => {
  let unmirrorCalls = 0;
  let restoreCalls = 0;

  const h = await bootMainWithMockMirrorSwitch({
    initialDisplays: [MIRRORED_PAIR_INTERNAL, SAFE_THIRD_MONITOR],
    initialSettings: { autoExtendOnFullMirror: true },
    switcher: {
      unmirrorTemporarily: async () => {
        unmirrorCalls += 1;
        return { ok: true, session: makeMockSession() };
      },
      restoreMirrored: async () => {
        restoreCalls += 1;
        return { ok: true, restored: true };
      },
    },
  });

  try {
    const liveGet = h.ipcHandlers.get('live:get')!;
    const before = liveGet(h.makeEvent(h.prepWin)) as LiveState;
    assert.equal(before.displayTopology, 'partial-mirrored');
    assert.equal(before.canAutoExtendMirror, false, '3-screen partial mirror must report canAutoExtendMirror=false');
    assert.equal(before.hud.mirrorFused, false);

    h.studioInst.project = { id: h.studioProjectId, title: 'Partial Mirror Show', slides: [{}, {}] };
    await h.ipcHandlers.get('studio:start-preview-show')!(h.makeEvent(h.prepWin), 1);

    assert.equal(unmirrorCalls, 0, '3-screen partial mirror MUST NOT invoke unmirrorTemporarily');
    assert.equal(restoreCalls, 0);

    const stageWin = h.createdWindows.find((w) => w.pageName === 'stage')!;
    const presenterWinMock = h.createdWindows.find((w) => w.pageName === 'presenter')!;
    stageWin.emit('ready-to-show');
    presenterWinMock.emit('ready-to-show');

    assert.equal(stageWin.bounds.x, MIRRORED_PAIR_INTERNAL.bounds.x);
    assert.ok(presenterWinMock.bounds.x >= SAFE_THIRD_MONITOR.workArea.x, 'Console stays isolated on safe display C');
    assert.equal((liveGet(h.makeEvent(h.prepWin)) as LiveState).tempUnmirrorActive, false);
  } finally {
    await h.cleanup();
  }
});

test('auto-extend gating: prompterMode=none, displayPolicy=strict-all, autoExtendOnFullMirror=false, and external PowerPoint MUST NOT auto-unmirror; settings:update broadcasts updates', async () => {
  let unmirrorCalls = 0;

  const h = await bootMainWithMockMirrorSwitch({
    initialDisplays: [MIRRORED_PAIR_INTERNAL],
    initialSettings: { autoExtendOnFullMirror: true },
    switcher: {
      unmirrorTemporarily: async () => {
        unmirrorCalls += 1;
        return { ok: true, session: makeMockSession() };
      },
      restoreMirrored: async () => ({ ok: true, restored: true }),
    },
  });

  try {
    const liveGet = h.ipcHandlers.get('live:get')!;
    const updateSettingsIpc = h.ipcHandlers.get('settings:update')!;
    const setDisplayConfig = h.ipcHandlers.get('display:set-config')!;
    const startPreviewShow = h.ipcHandlers.get('studio:start-preview-show')!;
    const startSlideshowIpc = h.ipcHandlers.get('prep:start-slideshow')!;

    h.studioInst.project = { id: h.studioProjectId, title: 'Gated Show', slides: [{}, {}] };

    // 1. Inline prompterMode: 'none' MUST NOT auto-unmirror
    await startPreviewShow(h.makeEvent(h.prepWin), 1, { displayConfig: { prompterMode: 'none' } });
    assert.equal(unmirrorCalls, 0, 'inline prompterMode=none must not auto-unmirror');
    assert.equal((liveGet(h.makeEvent(h.prepWin)) as LiveState).stageActive, true);
    for (const fn of h.ipcOnHandlers.get('stage:close') ?? []) fn(h.makeEvent(h.prepWin));
    await new Promise((r) => setTimeout(r, 20));

    // 2. Saved prompterMode: 'none' MUST NOT auto-unmirror
    await setDisplayConfig(h.makeEvent(h.prepWin), { prompterMode: 'none' });
    await startPreviewShow(h.makeEvent(h.prepWin), 1);
    assert.equal(unmirrorCalls, 0, 'saved prompterMode=none must not auto-unmirror');
    for (const fn of h.ipcOnHandlers.get('stage:close') ?? []) fn(h.makeEvent(h.prepWin));
    await new Promise((r) => setTimeout(r, 20));
    await setDisplayConfig(h.makeEvent(h.prepWin), { reset: true });

    // 3. displayPolicy: 'strict-all' MUST NOT auto-unmirror & reports canAutoExtendMirror=false
    await updateSettingsIpc(h.makeEvent(h.prepWin), { displayPolicy: 'strict-all' });
    assert.equal((liveGet(h.makeEvent(h.prepWin)) as LiveState).canAutoExtendMirror, false);
    await startPreviewShow(h.makeEvent(h.prepWin), 1);
    assert.equal(unmirrorCalls, 0, 'displayPolicy=strict-all must not auto-unmirror');
    for (const fn of h.ipcOnHandlers.get('stage:close') ?? []) fn(h.makeEvent(h.prepWin));
    await new Promise((r) => setTimeout(r, 20));
    await updateSettingsIpc(h.makeEvent(h.prepWin), { displayPolicy: 'smart-isolate' });

    // 4. autoExtendOnFullMirror: false broadcasts LiveState & MUST NOT auto-unmirror
    h.prepWin.sent.length = 0;
    await updateSettingsIpc(h.makeEvent(h.prepWin), { autoExtendOnFullMirror: false });
    const broadcastLive = h.prepWin.sent
      .filter((m) => m.channel === 'live-state')
      .map((m) => m.payload as LiveState)
      .at(-1);
    assert.ok(broadcastLive, 'settings:update({ autoExtendOnFullMirror }) must broadcast LiveState');
    assert.equal(broadcastLive.autoExtendOnFullMirror, false);
    assert.equal((liveGet(h.makeEvent(h.prepWin)) as LiveState).autoExtendOnFullMirror, false);
    await startPreviewShow(h.makeEvent(h.prepWin), 1);
    assert.equal(unmirrorCalls, 0, 'autoExtendOnFullMirror=false must not auto-unmirror');
    for (const fn of h.ipcOnHandlers.get('stage:close') ?? []) fn(h.makeEvent(h.prepWin));
    await new Promise((r) => setTimeout(r, 20));

    // 5. Re-enable autoExtendOnFullMirror=true, launch EXTERNAL PowerPoint -> MUST NOT auto-unmirror
    await updateSettingsIpc(h.makeEvent(h.prepWin), { autoExtendOnFullMirror: true });
    await startSlideshowIpc(h.makeEvent(h.prepWin), '/tmp/external.pptx', 1, { player: 'powerpoint' });
    assert.equal(unmirrorCalls, 0, 'external PowerPoint launch must NEVER auto-unmirror');
    assert.equal(h.startSlideShowCalls.length, 1);
  } finally {
    await h.cleanup();
  }
});

test('auto-extend failure resilience: hardware refusal and settle-timeout rollback keep Stage running cleanly and prompter strictly fail-closed', async () => {
  let mode: 'apply-failed' | 'settle-timeout' = 'apply-failed';
  let unmirrorCalls = 0;
  let rollbackCalls = 0;

  const h = await bootMainWithMockMirrorSwitch({
    initialDisplays: [MIRRORED_PAIR_INTERNAL],
    initialSettings: { autoExtendOnFullMirror: true },
    settleTimeoutMs: 40,
    settlePollMs: 10,
    switcher: {
      unmirrorTemporarily: async () => {
        unmirrorCalls += 1;
        if (mode === 'apply-failed') {
          return { ok: false, reason: 'apply-failed', error: 'CGCompleteDisplayConfiguration failed: 1000' };
        }
        // Hardware claimed ok, but displays NEVER become 2 safe displays (still mirrored!)
        return { ok: true, session: makeMockSession() };
      },
      restoreMirrored: async () => {
        rollbackCalls += 1;
        return { ok: true, restored: true };
      },
    },
  });

  try {
    const liveGet = h.ipcHandlers.get('live:get')!;
    const startPreviewShow = h.ipcHandlers.get('studio:start-preview-show')!;
    h.studioInst.project = { id: h.studioProjectId, title: 'Refusal Show', slides: [{}, {}] };

    // Case A: Hardware refusal (`apply-failed`)
    await startPreviewShow(h.makeEvent(h.prepWin), 1);
    assert.equal(unmirrorCalls, 1);
    assert.equal(rollbackCalls, 0);

    const stageWin1 = h.createdWindows.filter((w) => w.pageName === 'stage').at(-1)!;
    assert.ok(stageWin1, 'Stage MUST still open cleanly when unmirrorTemporarily fails');
    stageWin1.emit('ready-to-show');
    assert.equal(stageWin1.bounds.x, MIRRORED_PAIR_INTERNAL.bounds.x);

    const live1 = liveGet(h.makeEvent(h.prepWin)) as LiveState;
    assert.equal(live1.stageActive, true);
    assert.equal(live1.tempUnmirrorActive, false);
    assert.equal(live1.hud.mirrorFused, true, 'prompter must remain fail-closed fused');
    assert.equal(live1.presenterOpen, false);
    assert.equal(h.hudWin.visible, false);
    assert.equal(h.miniWin.visible, false);
    for (const w of h.createdWindows.filter((x) => x.pageName === 'presenter')) {
      assert.equal(w.visible, false);
    }

    for (const fn of h.ipcOnHandlers.get('stage:close') ?? []) fn(h.makeEvent(h.prepWin));
    await new Promise((r) => setTimeout(r, 20));

    // Case B: Settle timeout -> immediate rollback via restoreMirrored, Stage still opens cleanly, prompter fail-closed
    mode = 'settle-timeout';
    await startPreviewShow(h.makeEvent(h.prepWin), 1);
    assert.equal(unmirrorCalls, 2);
    assert.equal(rollbackCalls, 1, 'settle-timeout must immediately invoke rollback restoreMirrored(session)');

    const live2 = liveGet(h.makeEvent(h.prepWin)) as LiveState;
    assert.equal(live2.stageActive, true, 'Stage MUST still open cleanly after settle-timeout rollback');
    assert.equal(live2.tempUnmirrorActive, false);
    assert.equal(live2.hud.mirrorFused, true, 'prompter must stay fail-closed after settle-timeout');
    assert.equal(h.hudWin.visible, false);
    assert.equal(h.miniWin.visible, false);

    const noticeTexts = h.getNotices().map((n) => n.text);
    assert.ok(
      noticeTexts.includes('当前设备不支持自动切换扩展模式，已仅放映幻灯片并隐藏提词'),
      `expected fallback notice, got: ${JSON.stringify(noticeTexts)}`,
    );
  } finally {
    await h.cleanup();
  }
});

test('manual temp-extend/restore IPCs, sender allowlist, before-quit restore, and startup stale journal recovery', async () => {
  let unmirrorCalls = 0;
  let restoreCalls = 0;
  let startupRecoverCalls = 0;
  let harnessRef: MirrorSwitchHarness | null = null;
  let unmirrorGate: (() => void) | null = null;

  const h = await bootMainWithMockMirrorSwitch({
    initialDisplays: [MIRRORED_PAIR_INTERNAL],
    initialSettings: { autoExtendOnFullMirror: false },
    switcher: {
      recoverStaleSessionOnStartup: async () => {
        startupRecoverCalls += 1;
        return { ok: true, restored: true };
      },
      unmirrorTemporarily: async () => {
        unmirrorCalls += 1;
        if (unmirrorGate) {
          await new Promise<void>((resolve) => {
            const release = unmirrorGate!;
            unmirrorGate = null;
            setTimeout(() => {
              release();
              resolve();
            }, 15);
          });
        }
        harnessRef!.setDisplays([EXTENDED_INTERNAL, EXTENDED_EXTERNAL]);
        return { ok: true, session: makeMockSession() };
      },
      restoreMirrored: async () => {
        restoreCalls += 1;
        assert.equal(harnessRef!.hudWin.visible, false, 'HUD hidden before restore');
        assert.equal(harnessRef!.miniWin.visible, false, 'Mini hidden before restore');
        for (const w of harnessRef!.createdWindows.filter((x) => x.pageName === 'presenter')) {
          assert.equal(w.visible, false, 'Presenter Console hidden before restore');
        }
        harnessRef!.setDisplays([MIRRORED_PAIR_INTERNAL]);
        return { ok: true, restored: true };
      },
    },
  });
  harnessRef = h;

  try {
    // 1. Startup stale journal recovery ran automatically and pushed recovery notice
    assert.equal(startupRecoverCalls, 1, 'app startup must invoke recoverStaleSessionOnStartup once');
    const startupNotices = h.getNotices().map((n) => n.text);
    assert.ok(
      startupNotices.includes('已恢复上次异常中断前临时解除的屏幕镜像'),
      `expected startup recovery notice, got: ${JSON.stringify(startupNotices)}`,
    );

    const enterIpc = h.ipcHandlers.get('display:enter-temp-extend');
    const restoreIpc = h.ipcHandlers.get('display:restore-temp-mirror');
    const liveGet = h.ipcHandlers.get('live:get')!;
    assert.ok(enterIpc && restoreIpc);

    // 2. Unauthorized senders (e.g. cardsHud) blocked on both new IPCs
    assert.throws(() => enterIpc(h.makeEvent(h.hudWin)), /Unauthorized IPC sender/);
    assert.throws(() => restoreIpc(h.makeEvent(h.hudWin)), /Unauthorized IPC sender/);

    // 3. Double-click / overlapping manual enterTempExtendMode calls are serialized (only 1 OS call!)
    unmirrorGate = () => {};
    const [enterRes1, enterRes2] = (await Promise.all([
      enterIpc(h.makeEvent(h.prepWin)),
      enterIpc(h.makeEvent(h.prepWin)),
    ])) as Array<{ ok: boolean; switched: boolean; info: DisplayTopologyInfo }>;
    assert.equal(unmirrorCalls, 1, 'overlapping manual enter calls must serialize to a single OS switch');
    assert.equal(enterRes1.ok, true);
    assert.equal(enterRes1.switched, true);
    assert.equal(enterRes1.info.tempUnmirrorActive, true);
    assert.equal(enterRes1.info.canAutoExtendMirror, false);
    assert.equal(enterRes2.ok, true);

    // Idempotent call while already active returns ok=true, switched=false
    const enterAgain = (await enterIpc(h.makeEvent(h.prepWin))) as {
      ok: boolean;
      switched: boolean;
      info: DisplayTopologyInfo;
    };
    assert.equal(enterAgain.ok, true);
    assert.equal(enterAgain.switched, false);
    assert.equal(unmirrorCalls, 1);

    // 4. Manual restoreTempMirrorMode IPC round-trip restores mirroring cleanly
    const restoreRes = (await restoreIpc(h.makeEvent(h.prepWin))) as {
      ok: boolean;
      restored: boolean;
      info: DisplayTopologyInfo;
    };
    assert.equal(restoreCalls, 1);
    assert.equal(restoreRes.ok, true);
    assert.equal(restoreRes.restored, true);
    assert.equal(restoreRes.info.tempUnmirrorActive, false);
    assert.equal(restoreRes.info.canAutoExtendMirror, true);
    assert.equal((liveGet(h.makeEvent(h.prepWin)) as LiveState).tempUnmirrorActive, false);

    // Calling restore again when no session is active returns no-session cleanly
    const restoreNoop = (await restoreIpc(h.makeEvent(h.prepWin))) as {
      ok: boolean;
      restored: boolean;
      reason?: string;
    };
    assert.equal(restoreNoop.ok, true);
    assert.equal(restoreNoop.restored, false);
    assert.equal(restoreNoop.reason, 'no-session');
    assert.equal(restoreCalls, 1);

    // 5. Enter temp-extend again while Stage is running, then trigger app `before-quit` -> restores mirroring cleanly!
    h.studioInst.project = { id: h.studioProjectId, title: 'Quit Restore Show', slides: [{}, {}] };
    await h.ipcHandlers.get('studio:start-preview-show')!(h.makeEvent(h.prepWin), 1);
    const stageWin = h.createdWindows.filter((w) => w.pageName === 'stage').at(-1)!;
    stageWin.emit('ready-to-show');
    const enterDuringShow = (await enterIpc(h.makeEvent(h.prepWin))) as {
      ok: boolean;
      switched: boolean;
      info: DisplayTopologyInfo;
    };
    assert.equal(enterDuringShow.ok, true);
    assert.equal(enterDuringShow.switched, true);
    assert.equal(stageWin.bounds.x, EXTENDED_EXTERNAL.bounds.x, 'manual extend mid-show moves active Stage to external display');

    const presenterWinMock = h.createdWindows.filter((w) => w.pageName === 'presenter').at(-1)!;
    assert.ok(presenterWinMock);
    presenterWinMock.emit('ready-to-show');
    assert.equal(presenterWinMock.visible, true);

    // Emit before-quit -> MUST pre-hide and call restoreMirrored exactly once!
    const restoresBeforeQuit = restoreCalls;
    let prevented = false;
    h.appEmitter.emit('before-quit', {
      preventDefault: () => {
        prevented = true;
      },
    });
    assert.equal(prevented, true);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(restoreCalls, restoresBeforeQuit + 1, 'before-quit must restore active tempUnmirrorSession once');
  } finally {
    await h.cleanup();
  }
});

test('review regressions (#2, #3, #4): switching write-lock preserves displayProfiles, external PowerPoint exit auto-restores with 0ms pre-hide, manual idle extend opens prompter, and failed restore preserves session + disk journal', async () => {
  // ── Part A (#2): Write-lock during tempUnmirrorSwitching prevents display:set-config({ reset: true }) & set-mirror-override from mutating saved displayProfiles ──
  const mirroredFp = makeSnapshot([MIRRORED_PAIR_INTERNAL], 'ok').fingerprint;
  const extendedFp = makeSnapshot([EXTENDED_INTERNAL, EXTENDED_EXTERNAL], 'ok').fingerprint;
  let releaseUnmirror: (() => void) | null = null;
  let releaseRestore: (() => void) | null = null;
  let harnessA: MirrorSwitchHarness | null = null;

  const hA = await bootMainWithMockMirrorSwitch({
    initialDisplays: [MIRRORED_PAIR_INTERNAL],
    initialSettings: {
      autoExtendOnFullMirror: false,
      displayProfiles: {
        [mirroredFp]: {
          stageDisplayId: MIRRORED_PAIR_INTERNAL.id,
          prompterDisplayId: 'auto',
          prompterMode: 'hud',
          updatedAt: 1_770_000_000_000,
        },
        [extendedFp]: {
          stageDisplayId: EXTENDED_EXTERNAL.id,
          prompterDisplayId: EXTENDED_INTERNAL.id,
          prompterMode: 'console',
          updatedAt: 1_770_000_000_000,
        },
      },
    },
    switcher: {
      unmirrorTemporarily: async () => {
        await new Promise<void>((resolve) => {
          releaseUnmirror = resolve;
        });
        harnessA!.setDisplays([EXTENDED_INTERNAL, EXTENDED_EXTERNAL]);
        return { ok: true, session: makeMockSession() };
      },
      restoreMirrored: async () => {
        await new Promise<void>((resolve) => {
          releaseRestore = resolve;
        });
        harnessA!.setDisplays([MIRRORED_PAIR_INTERNAL]);
        return { ok: true, restored: true };
      },
    },
  });
  harnessA = hA;

  try {
    const enterIpc = hA.ipcHandlers.get('display:enter-temp-extend')!;
    const restoreIpc = hA.ipcHandlers.get('display:restore-temp-mirror')!;
    const setDisplayConfig = hA.ipcHandlers.get('display:set-config')!;
    const setMirrorOverride = hA.ipcHandlers.get('display:set-mirror-override')!;
    const settingsFile = path.join(hA.settingsRoot, 'settings.json');

    // 1. Start enterTempExtendMode and pause mid-flight (`tempUnmirrorSwitching === true`)
    const enterPromise = enterIpc(hA.makeEvent(hA.prepWin)) as Promise<{ ok: boolean; switched: boolean }>;
    while (!releaseUnmirror) await new Promise((r) => setTimeout(r, 5));

    // Late clicks during enter transition MUST NOT reset/write displayProfiles or grant mirror override
    const blockedResetDuringEnter = (await setDisplayConfig(hA.makeEvent(hA.prepWin), {
      reset: true,
    })) as DisplayTopologyInfo;
    assert.ok(blockedResetDuringEnter.topology, 'blocked display:set-config must still return valid DisplayTopologyInfo');
    const blockedOverrideDuringEnter = (await setMirrorOverride(hA.makeEvent(hA.prepWin), {
      displayId: MIRRORED_PAIR_INTERNAL.id,
    })) as DisplayTopologyInfo;
    assert.equal(blockedOverrideDuringEnter.mirrorOverrideDisplayId, null);

    let diskAfterEnterAttempt = JSON.parse(await readFile(settingsFile, 'utf8')) as {
      displayProfiles?: Record<string, { stageDisplayId: number | 'auto'; prompterMode: string }>;
    };
    assert.equal(
      diskAfterEnterAttempt.displayProfiles?.[mirroredFp]?.stageDisplayId,
      MIRRORED_PAIR_INTERNAL.id,
      'saved mirrored displayProfile must NOT be deleted by display:set-config({ reset: true }) while entering temp-extend',
    );

    // Release enter transition and let it finish cleanly
    const relEnter = releaseUnmirror as () => void;
    releaseUnmirror = null;
    relEnter();
    const entered = await enterPromise;
    assert.equal(entered.ok, true);
    assert.equal(entered.switched, true);

    // 2. Start restoreTempMirrorMode and pause mid-flight (`tempUnmirrorSwitching === true`, session temporarily cleared)
    const restorePromise = restoreIpc(hA.makeEvent(hA.prepWin)) as Promise<{ ok: boolean; restored: boolean }>;
    while (!releaseRestore) await new Promise((r) => setTimeout(r, 5));

    // Late display:set-config({ reset: true }) & patch & override during restore MUST be no-ops on disk profiles!
    await setDisplayConfig(hA.makeEvent(hA.prepWin), { reset: true });
    await setDisplayConfig(hA.makeEvent(hA.prepWin), { stageDisplayId: 1, prompterMode: 'none' });
    const blockedOverrideDuringRestore = (await setMirrorOverride(hA.makeEvent(hA.prepWin), {
      displayId: EXTENDED_INTERNAL.id,
    })) as DisplayTopologyInfo;
    assert.equal(blockedOverrideDuringRestore.mirrorOverrideDisplayId, null);

    const diskAfterRestoreAttempt = JSON.parse(await readFile(settingsFile, 'utf8')) as {
      displayProfiles?: Record<string, { stageDisplayId: number | 'auto'; prompterMode: string }>;
    };
    assert.equal(
      diskAfterRestoreAttempt.displayProfiles?.[extendedFp]?.stageDisplayId,
      EXTENDED_EXTERNAL.id,
      'saved extended displayProfile must NOT be deleted by display:set-config({ reset: true }) during restore',
    );
    assert.equal(
      diskAfterRestoreAttempt.displayProfiles?.[extendedFp]?.prompterMode,
      'console',
      'saved extended displayProfile must NOT be overwritten during restore',
    );
    assert.equal(
      diskAfterRestoreAttempt.displayProfiles?.[mirroredFp]?.stageDisplayId,
      MIRRORED_PAIR_INTERNAL.id,
      'saved mirrored displayProfile must remain intact during restore',
    );

    const relRestore = releaseRestore as () => void;
    releaseRestore = null;
    relRestore();
    const restored = await restorePromise;
    assert.equal(restored.ok, true);
    assert.equal(restored.restored, true);
  } finally {
    await hA.cleanup();
  }

  // ── Part B (#3): Manual idle extend opens prompter on safe extended screen + external PowerPoint 'show' -> 'edit' auto-restores with 0ms pre-hide ──
  let pptRestoreCalls = 0;
  let harnessB: MirrorSwitchHarness | null = null;
  const hB = await bootMainWithMockMirrorSwitch({
    initialDisplays: [MIRRORED_PAIR_INTERNAL],
    initialSettings: { autoExtendOnFullMirror: false },
    switcher: {
      unmirrorTemporarily: async () => {
        harnessB!.setDisplays([EXTENDED_INTERNAL, EXTENDED_EXTERNAL]);
        return { ok: true, session: makeMockSession() };
      },
      restoreMirrored: async () => {
        pptRestoreCalls += 1;
        // CRITICAL: 0ms pre-hide MUST have already hidden HUD before OS restore runs!
        assert.equal(harnessB!.hudWin.visible, false, 'HUD must be hidden BEFORE PowerPoint-exit restoreMirrored runs');
        assert.equal(harnessB!.miniWin.visible, false, 'Mini must be hidden BEFORE PowerPoint-exit restoreMirrored runs');
        harnessB!.setDisplays([MIRRORED_PAIR_INTERNAL]);
        return { ok: true, restored: true };
      },
    },
  });
  harnessB = hB;

  try {
    const enterIpc = hB.ipcHandlers.get('display:enter-temp-extend')!;
    const restoreIpc = hB.ipcHandlers.get('display:restore-temp-mirror')!;
    const liveGet = hB.ipcHandlers.get('live:get')!;

    // 1. Idle manual extend MUST set idleHudOpen=true and immediately show floating HUD on safe extended screen!
    assert.equal(hB.hudWin.visible, false, 'HUD starts closed while mirrored & idle');
    const idleLiveBefore = liveGet(hB.makeEvent(hB.prepWin)) as LiveState;
    assert.equal(idleLiveBefore.hud.userHidden, true);

    const idleEnter = (await enterIpc(hB.makeEvent(hB.prepWin))) as {
      ok: boolean;
      switched: boolean;
      info: DisplayTopologyInfo;
    };
    assert.equal(idleEnter.ok, true);
    assert.equal(idleEnter.switched, true);
    assert.equal(hB.hudWin.visible, true, 'manual idle display:enter-temp-extend MUST open floating HUD immediately');
    assert.ok(
      hB.hudWin.bounds.x >= EXTENDED_INTERNAL.workArea.x &&
        hB.hudWin.bounds.x < EXTENDED_EXTERNAL.bounds.x,
      `idle HUD must open on safe extended speaker display, got x=${hB.hudWin.bounds.x}`,
    );
    const idleLiveAfter = liveGet(hB.makeEvent(hB.prepWin)) as LiveState;
    assert.equal(idleLiveAfter.tempUnmirrorActive, true);
    assert.equal(idleLiveAfter.prompterActive, true);
    assert.equal(idleLiveAfter.activePrompterSurface, 'hud');
    assert.equal(idleLiveAfter.hud.hidden, false);
    assert.equal(idleLiveAfter.hud.userHidden, false, 'idleHudOpen must be true after manual idle temp-extend');
    assert.ok(
      hB.getNotices().some((n) => n.text === '已临时切换为扩展模式并开启提词，可随时手动恢复镜像'),
      `expected idle manual-extend notice, got: ${JSON.stringify(hB.getNotices())}`,
    );

    // Idle PowerPoint edit events MUST NOT prematurely auto-restore an idle manual extend session
    hB.bridge.emit('state', { kind: 'edit', slide: 1, total: 5, name: 'Pitch.pptx', path: '/tmp/Pitch.pptx' });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(pptRestoreCalls, 0, 'idle PowerPoint edit must not prematurely restore manual idle extend');
    assert.equal((liveGet(hB.makeEvent(hB.prepWin)) as LiveState).tempUnmirrorActive, true);

    // Restore manually so we can test entering during active external PowerPoint show
    await restoreIpc(hB.makeEvent(hB.prepWin));
    assert.equal(pptRestoreCalls, 1);
    assert.equal((liveGet(hB.makeEvent(hB.prepWin)) as LiveState).tempUnmirrorActive, false);

    // 2. External PowerPoint enters 'show' while mirrored -> manual temp-extend turns prompter ON -> PowerPoint exits 'show' -> 'edit' -> auto-restores with 0ms pre-hide!
    await hB.ipcHandlers.get('live:set-hud-hidden')!(hB.makeEvent(hB.prepWin), true);
    hB.bridge.emit('state', { kind: 'show', slide: 1, total: 5, name: 'Pitch.pptx', path: '/tmp/Pitch.pptx' });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(hB.hudWin.visible, false, 'mirrored PowerPoint show keeps HUD fail-closed');

    const pptEnter = (await enterIpc(hB.makeEvent(hB.prepWin))) as { ok: boolean; switched: boolean };
    assert.equal(pptEnter.ok, true);
    assert.equal(pptEnter.switched, true);
    assert.equal(hB.hudWin.visible, true, 'manual temp-extend during PowerPoint show opens HUD on safe screen');
    assert.equal((liveGet(hB.makeEvent(hB.prepWin)) as LiveState).tempUnmirrorActive, true);

    // External PowerPoint exits slideshow ('show' -> 'edit') -> synchronous 0ms pre-hide + auto-restore!
    hB.bridge.emit('state', { kind: 'edit', slide: 5, total: 5, name: 'Pitch.pptx', path: '/tmp/Pitch.pptx' });
    assert.equal(hB.hudWin.visible, false, 'PowerPoint exit must pre-hide HUD synchronously at 0ms');
    await new Promise((r) => setTimeout(r, 60));

    assert.equal(pptRestoreCalls, 2, 'external PowerPoint show -> edit exit MUST auto-restore tempUnmirrorSession');
    const afterPptExit = liveGet(hB.makeEvent(hB.prepWin)) as LiveState;
    assert.equal(afterPptExit.tempUnmirrorActive, false);
    assert.equal(afterPptExit.hud.mirrorFused, true);
    assert.ok(
      hB.getNotices().some((n) => n.text === '已自动恢复屏幕镜像'),
      `expected auto-restore notice on PowerPoint exit, got: ${JSON.stringify(hB.getNotices())}`,
    );
  } finally {
    await hB.cleanup();
  }

  // ── Part C (#4): Failed restoreMirrored keeps tempUnmirrorSession active, preserves disk journal, returns { ok: false, error }, and retry succeeds ──
  const journalDir = await mkdtemp(path.join(os.tmpdir(), 'auro-issue4-journal-'));
  const journalPath = path.join(journalDir, TEMP_UNMIRROR_JOURNAL_FILENAME);
  let failRestore = true;
  let harnessC: MirrorSwitchHarness | null = null;
  const platform: 'darwin' | 'win32' = process.platform === 'win32' ? 'win32' : 'darwin';

  const realSwitcher = createDisplayMirrorSwitcher({
    platform,
    journalPath,
    execFileImpl: (_file, args, _opts, cb) => {
      const isUnmirror = args[3] === MAC_UNMIRROR_SCRIPT || args[5] === WINDOWS_UNMIRROR_SCRIPT;
      const isRestore = args[3] === MAC_RESTORE_MIRROR_SCRIPT || args[5] === WINDOWS_RESTORE_MIRROR_SCRIPT;
      if (isUnmirror) {
        harnessC!.setDisplays([EXTENDED_INTERNAL, EXTENDED_EXTERNAL]);
        if (platform === 'darwin') {
          cb(
            null,
            JSON.stringify({
              ok: true,
              pairs: [{ secondaryId: EXTENDED_EXTERNAL.id, primaryId: EXTENDED_INTERNAL.id }],
              preferredSpeakerDisplayId: EXTENDED_INTERNAL.id,
              preferredStageDisplayId: EXTENDED_EXTERNAL.id,
            }),
            '',
          );
        } else {
          cb(null, JSON.stringify({ ok: true, activePaths: 2 }), '');
        }
        return;
      }
      if (isRestore) {
        if (failRestore) {
          cb(
            null,
            JSON.stringify({
              ok: false,
              restored: false,
              reason: 'apply-failed',
              error: 'CGCompleteDisplayConfiguration failed: 1004',
            }),
            '',
          );
        } else {
          harnessC!.setDisplays([MIRRORED_PAIR_INTERNAL]);
          cb(null, JSON.stringify({ ok: true, restored: true }), '');
        }
        return;
      }
      cb(new Error('unexpected switcher script'), '', '');
    },
  });

  const hC = await bootMainWithMockMirrorSwitch({
    initialDisplays: [MIRRORED_PAIR_INTERNAL],
    initialSettings: { autoExtendOnFullMirror: true },
    switcher: {
      unmirrorTemporarily: () => realSwitcher.unmirrorTemporarily(),
      restoreMirrored: (s) => realSwitcher.restoreMirrored(s),
      recoverStaleSessionOnStartup: () => realSwitcher.recoverStaleSessionOnStartup(),
    },
  });
  harnessC = hC;

  try {
    const restoreIpc = hC.ipcHandlers.get('display:restore-temp-mirror')!;
    const liveGet = hC.ipcHandlers.get('live:get')!;
    const presenterGet = hC.ipcHandlers.get('presenter:get-state')!;

    // Launch Stage with auto-extend so session & journal are created
    hC.studioInst.project = { id: hC.studioProjectId, title: 'Failed Restore Show', slides: [{}, {}] };
    await hC.ipcHandlers.get('studio:start-preview-show')!(hC.makeEvent(hC.prepWin), 1);
    const stageWin = hC.createdWindows.filter((w) => w.pageName === 'stage').at(-1)!;
    const presenterWinMock = hC.createdWindows.filter((w) => w.pageName === 'presenter').at(-1)!;
    stageWin.emit('ready-to-show');
    presenterWinMock.emit('ready-to-show');

    assert.equal(existsSync(journalPath), true, 'journal must exist after unmirror');
    assert.equal((liveGet(hC.makeEvent(hC.prepWin)) as LiveState).tempUnmirrorActive, true);

    // Attempt manual restore while OS returns apply-failed -> MUST preserve session, PresenterState, LiveState & disk journal!
    const failedRestore = (await restoreIpc(hC.makeEvent(presenterWinMock))) as {
      ok: boolean;
      restored: boolean;
      reason?: string;
      error?: string;
      info: DisplayTopologyInfo;
    };
    assert.equal(failedRestore.ok, false);
    assert.equal(failedRestore.restored, false);
    assert.equal(failedRestore.reason, 'apply-failed');
    assert.equal(failedRestore.error, 'CGCompleteDisplayConfiguration failed: 1004');
    assert.equal(
      failedRestore.info.tempUnmirrorActive,
      true,
      'failed restore MUST keep info.tempUnmirrorActive=true so user can retry',
    );
    assert.equal((liveGet(hC.makeEvent(hC.prepWin)) as LiveState).tempUnmirrorActive, true);
    assert.equal((presenterGet(hC.makeEvent(presenterWinMock)) as PresenterState).tempUnmirrorActive, true);
    assert.equal(existsSync(journalPath), true, 'failed live restore MUST preserve crash-recovery journal on disk');
    assert.ok(loadTempUnmirrorJournal(journalPath), 'preserved journal on disk must remain valid & loadable');

    // Retry once hardware recovers -> succeeds, clears tempUnmirrorActive AND removes journal on disk!
    failRestore = false;
    const retriedRestore = (await restoreIpc(hC.makeEvent(presenterWinMock))) as {
      ok: boolean;
      restored: boolean;
      info: DisplayTopologyInfo;
    };
    assert.equal(retriedRestore.ok, true);
    assert.equal(retriedRestore.restored, true);
    assert.equal(retriedRestore.info.tempUnmirrorActive, false);
    assert.equal((liveGet(hC.makeEvent(hC.prepWin)) as LiveState).tempUnmirrorActive, false);
    assert.equal(existsSync(journalPath), false, 'successful retry restore must clear journal on disk');
  } finally {
    await hC.cleanup();
    await rm(journalDir, { recursive: true, force: true });
  }
});

// ── 5. Fullscreen Presenter Console Redesign (Scheme A + C): fillScreen IPC, layout prefs & Meeting recording sync ──

test('main.ts integration: presenter:set-fill-screen, console layout prefs, meeting:start/stop from Presenter, and live PresenterState.recording/windowFilled sync', async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'auro-presenter-scheme-ac-'));
  const prevRoots = {
    SETTINGS_TEST_ROOT: process.env.SETTINGS_TEST_ROOT,
    DECK_TEST_ROOT: process.env.DECK_TEST_ROOT,
    STUDIO_TEST_ROOT: process.env.STUDIO_TEST_ROOT,
    WIKI_TEST_ROOT: process.env.WIKI_TEST_ROOT,
    MEETING_TEST_ROOT: process.env.MEETING_TEST_ROOT,
  };
  process.env.SETTINGS_TEST_ROOT = path.join(tmpRoot, 'settings');
  process.env.DECK_TEST_ROOT = path.join(tmpRoot, 'decks');
  process.env.STUDIO_TEST_ROOT = path.join(tmpRoot, 'studio');
  process.env.WIKI_TEST_ROOT = path.join(tmpRoot, 'wiki');
  process.env.MEETING_TEST_ROOT = path.join(tmpRoot, 'meetings');
  await Promise.all([
    mkdir(process.env.SETTINGS_TEST_ROOT, { recursive: true }),
    mkdir(process.env.DECK_TEST_ROOT, { recursive: true }),
    mkdir(process.env.STUDIO_TEST_ROOT, { recursive: true }),
    mkdir(process.env.WIKI_TEST_ROOT, { recursive: true }),
    mkdir(process.env.MEETING_TEST_ROOT, { recursive: true }),
  ]);

  const studioProjectId = 'st-scheme-ac';
  const studioHtmlDir = path.join(process.env.STUDIO_TEST_ROOT, studioProjectId, 'deck');
  const studioHtmlPath = path.join(studioHtmlDir, 'index.html');
  await mkdir(studioHtmlDir, { recursive: true });
  await writeFile(studioHtmlPath, '<html><body><section>Slide 1</section><section>Slide 2</section></body></html>', 'utf8');

  const dSpeaker: MockDisplay = {
    id: 1,
    internal: true,
    label: 'Built-in Retina',
    scaleFactor: 2,
    bounds: { x: 0, y: 0, width: 1512, height: 982 },
    workArea: { x: 0, y: 38, width: 1512, height: 944 },
    isMirrored: false,
    mirrorCount: 1,
  };
  const dAudience: MockDisplay = {
    id: 2,
    internal: false,
    label: 'HDMI Projector',
    scaleFactor: 1,
    bounds: { x: 1512, y: 0, width: 1920, height: 1080 },
    workArea: { x: 1512, y: 0, width: 1920, height: 1080 },
    isMirrored: false,
    mirrorCount: 1,
  };
  const displays = [dSpeaker, dAudience];

  const appEmitter = new EventEmitter();
  const screenEmitter = new EventEmitter();
  const ipcHandlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  const ipcOnHandlers = new Map<string, Array<(event: unknown, ...args: unknown[]) => void>>();
  const createdWindows: MockBrowserWindow[] = [];

  class TrackedWin extends MockBrowserWindow {
    constructor(opts?: ConstructorParameters<typeof MockBrowserWindow>[0]) {
      super(opts);
      createdWindows.push(this);
    }
  }

  const fakeScreen = Object.assign(screenEmitter, {
    getAllDisplays: () => displays,
    getPrimaryDisplay: () => dSpeaker,
    getDisplayNearestPoint: (pt: { x: number; y: number }) =>
      displays.find((d) => pt.x >= d.bounds.x && pt.x < d.bounds.x + d.bounds.width) ?? dSpeaker,
    getDisplayMatching: (rect: { x: number; y: number; width: number; height: number }) =>
      displays.find((d) => rect.x >= d.bounds.x && rect.x < d.bounds.x + d.bounds.width) ?? dSpeaker,
    getCursorScreenPoint: () => ({ x: 100, y: 100 }),
  });

  const mockSession = {
    setPermissionCheckHandler: () => {},
    setPermissionRequestHandler: () => {},
    on: () => {},
    protocol: { handle: () => {} },
    webRequest: { onBeforeRequest: () => {} },
  };

  interface MockMeetingStub extends EventEmitter {
    startCalls: Array<{ mode: 'online' | 'offline'; projectId?: string | null; title?: string }>;
    stopCalls: number;
    recording: {
      meetingId: string;
      mode: 'online' | 'offline';
      phase: 'starting' | 'recording';
      startedAt: number;
      paused?: boolean;
      pausedAt?: number | null;
      pausedTotalMs?: number;
      speaking: boolean;
      systemAudioError: string | null;
      error: string | null;
      pendingClips: number;
      slideIndex: number | null;
      deckName: string | null;
    } | null;
    isRecording: boolean;
    state: () => { meetings: unknown[]; activeMeeting: null; recording: MockMeetingStub['recording']; progress: Record<string, never> };
    startRecording: (opts: { mode: 'online' | 'offline'; projectId?: string | null; title?: string }) => Promise<null>;
    stopRecording: () => Promise<null>;
  }

  const refs: {
    studio: { project: { id: string; title: string; slides: Array<{ skip?: boolean }> } | null } | null;
    meeting: MockMeetingStub | null;
  } = { studio: null, meeting: null };

  const origUnhandled = new Set(process.listeners('unhandledRejection'));
  const origUncaught = new Set(process.listeners('uncaughtException'));
  const modAny = Module as unknown as { _load: (req: string, parent: unknown, isMain: boolean) => unknown };
  const origLoad = modAny._load;
  const mainPath = require.resolve('./main');
  const stagePath = require.resolve('./stage');
  const presWinPath = require.resolve('./presenter-window');
  const prevMain = require.cache[mainPath];
  const prevStage = require.cache[stagePath];
  const prevPresWin = require.cache[presWinPath];
  delete require.cache[mainPath];
  delete require.cache[stagePath];
  delete require.cache[presWinPath];

  modAny._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === 'electron') {
      return {
        app: Object.assign(appEmitter, {
          isPackaged: false,
          isReady: () => true,
          whenReady: () => Promise.resolve(),
          getPath: () => tmpRoot,
          setName: () => {},
          setPath: () => {},
          setAppUserModelId: () => {},
          requestSingleInstanceLock: () => true,
          quit: () => {},
          exit: () => {},
        }),
        BrowserWindow: TrackedWin,
        clipboard: { writeText: () => {} },
        dialog: {
          showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
          showSaveDialog: async () => ({ canceled: true }),
        },
        globalShortcut: { register: () => true, unregisterAll: () => {} },
        ipcMain: {
          handle: (ch: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
            ipcHandlers.set(ch, fn);
          },
          on: (ch: string, fn: (event: unknown, ...args: unknown[]) => void) => {
            const list = ipcOnHandlers.get(ch) ?? [];
            list.push(fn);
            ipcOnHandlers.set(ch, list);
          },
        },
        Menu: { buildFromTemplate: () => ({}), setApplicationMenu: () => {} },
        Notification: { isSupported: () => false },
        protocol: { registerSchemesAsPrivileged: () => {}, handle: () => {} },
        screen: fakeScreen,
        session: { defaultSession: mockSession, fromPartition: () => mockSession },
        shell: { openExternal: async () => {}, trashItem: async () => {}, openPath: async () => '' },
        safeStorage: { isAsyncEncryptionAvailable: async () => false },
        systemPreferences: { getMediaAccessStatus: () => 'denied', askForMediaAccess: async () => false },
      };
    }
    if (request === './pages') {
      const actual = origLoad.call(this, request, parent, isMain) as typeof import('./pages');
      return {
        ...actual,
        loadPage: async (win: MockBrowserWindow, page: string) => {
          win.pageName = page;
          win.webContents.mainFrame.url = pathToFileURL(path.join(__dirname, 'renderer', `${page}.html`)).href;
        },
      };
    }
    if (request === './displays') {
      const actual = origLoad.call(this, request, parent, isMain) as typeof import('./displays');
      return {
        ...actual,
        findInternalDisplay: () => dSpeaker,
        probeDisplayTopology: async (list?: readonly Display[]) =>
          makeSnapshot((list as readonly MockDisplay[] | undefined) ?? displays, 'ok', dSpeaker.id),
      };
    }
    if (request === './display-identify') {
      return { DisplayIdentifier: class { identify() {} dismiss() {} } };
    }
    if (request === './display-mirror-switch') {
      const actual = origLoad.call(this, request, parent, isMain) as typeof import('./display-mirror-switch');
      const noopSwitcher: DisplayMirrorSwitcher = {
        unmirrorTemporarily: async () => ({ ok: false, reason: 'not-mirrored' }),
        restoreMirrored: async () => ({ ok: true, restored: false, reason: 'no-session' }),
        recoverStaleSessionOnStartup: async () => null,
      };
      return {
        ...actual,
        createDisplayMirrorSwitcher: () => noopSwitcher,
        unmirrorDisplaysTemporarily: () => noopSwitcher.unmirrorTemporarily(),
        restoreTemporarilyUnmirroredDisplays: (s?: TempUnmirrorSession | null) => noopSwitcher.restoreMirrored(s),
        recoverStaleTempUnmirrorOnStartup: () => noopSwitcher.recoverStaleSessionOnStartup(),
      };
    }
    if (request === './ppt-bridge') {
      return {
        PowerPointBridge: class extends EventEmitter {
          start() {}
          stop() {}
        },
      };
    }
    if (request === './ppt-export') {
      const actual = origLoad.call(this, request, parent, isMain) as Record<string, unknown>;
      return { ...actual, listPresentations: async () => [] };
    }
    if (request === './studio-service') {
      const actual = origLoad.call(this, request, parent, isMain) as typeof import('./studio-service');
      return {
        ...actual,
        StudioService: class extends actual.StudioService {
          constructor() {
            super();
            refs.studio = this as unknown as typeof refs.studio;
          }
          override buildPreviewDeck() {
            return null;
          }
        },
      };
    }
    if (request === './meeting-service') {
      return {
        MeetingService: class extends EventEmitter {
          startCalls: Array<{ mode: 'online' | 'offline'; projectId?: string | null; title?: string }> = [];
          stopCalls = 0;
          recording: MockMeetingStub['recording'] = null;
          constructor() {
            super();
            refs.meeting = this as unknown as MockMeetingStub;
          }
          async init() {}
          get isRecording() {
            return this.recording !== null;
          }
          get isBusy() {
            return this.recording !== null;
          }
          isListener() {
            return false;
          }
          setPresentationContext() {}
          setContext() {}
          state() {
            return { meetings: [], activeMeeting: null, recording: this.recording, progress: {} };
          }
          async startRecording(opts: { mode: 'online' | 'offline'; projectId?: string | null; title?: string }) {
            this.startCalls.push(opts);
            this.recording = {
              meetingId: 'mtg-presenter-1',
              mode: opts.mode === 'offline' ? 'offline' : 'online',
              phase: 'starting',
              startedAt: Date.now() - 5000,
              speaking: false,
              systemAudioError: null,
              error: null,
              pendingClips: 0,
              slideIndex: 1,
              deckName: 'Scheme A+C Show',
            };
            this.emit('changed', this.state());
            return null;
          }
          async stopRecording() {
            this.stopCalls += 1;
            this.recording = null;
            this.emit('changed', this.state());
            return null;
          }
          async shutdown() {}
        },
      };
    }
    if (request === './window-state') {
      return {
        prepWindowBounds: () => ({ x: 0, y: 0, width: 1200, height: 800, minWidth: 1080, minHeight: 680 }),
        rememberPrepWindow: () => {},
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  const makeEvent = (win: MockBrowserWindow) => ({
    sender: win.webContents,
    senderFrame: win.webContents.mainFrame,
  });

  try {
    require('./main');
    const deadline = Date.now() + 3000;
    while (!createdWindows.some((w) => w.pageName === 'prep') && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    await new Promise((r) => setTimeout(r, 40));

    const prepWin = createdWindows.find((w) => w.pageName === 'prep')!;
    const hudWin = new MockBrowserWindow({ show: false });
    hudWin.webContents.mainFrame.url = pathToFileURL(path.join(__dirname, 'renderer', 'hud.html')).href;
    const studioInst = refs.studio!;
    const meetingInst = refs.meeting!;
    assert.ok(prepWin && studioInst && meetingInst);

    const presenterGet = ipcHandlers.get('presenter:get-state')!;
    const presenterSetFill = ipcHandlers.get('presenter:set-fill-screen')!;
    const presenterUpdatePrefs = ipcHandlers.get('presenter:update-prefs')!;
    const meetingStart = ipcHandlers.get('meeting:start')!;
    const meetingStop = ipcHandlers.get('meeting:stop')!;
    assert.ok(presenterSetFill, 'presenter:set-fill-screen IPC must be registered');

    // Start dual-extended Stage show -> Presenter opens filled on dSpeaker workArea by default!
    studioInst.project = { id: studioProjectId, title: 'Scheme A+C Show', slides: [{}, {}] };
    await ipcHandlers.get('studio:start-preview-show')!(makeEvent(prepWin), 1);
    const stageWin = createdWindows.find((w) => w.pageName === 'stage')!;
    const presenterWinMock = createdWindows.find((w) => w.pageName === 'presenter')!;
    assert.ok(stageWin && presenterWinMock);
    stageWin.emit('ready-to-show');
    presenterWinMock.emit('ready-to-show');

    assert.deepEqual(presenterWinMock.bounds, dSpeaker.workArea, 'Presenter opens 0ms borderless filled by default');
    const initialPres = presenterGet(makeEvent(presenterWinMock)) as PresenterState;
    assert.equal(initialPres.windowFilled, true);
    assert.deepEqual(initialPres.console, {
      theme: 'dark',
      fontSize: 20,
      fillScreen: true,
      splitRatio: 58,
      slideStripOpen: false,
    });
    assert.deepEqual(initialPres.recording, {
      active: false,
      startedAt: null,
      elapsedSec: 0,
      mode: 'online',
      busy: false,
    });

    // Unauthorized senders blocked on presenter:set-fill-screen and meeting:start/stop
    assert.throws(() => presenterSetFill(makeEvent(hudWin), false), /Unauthorized IPC sender/);
    assert.throws(() => presenterSetFill(makeEvent(stageWin), false), /Unauthorized IPC sender/);
    assert.throws(() => meetingStart(makeEvent(hudWin), { mode: 'online' }), /Unauthorized IPC sender/);
    assert.throws(() => meetingStart(makeEvent(stageWin), { mode: 'online' }), /Unauthorized IPC sender/);
    assert.throws(() => meetingStop(makeEvent(hudWin)), /Unauthorized IPC sender/);
    assert.throws(() => meetingStop(makeEvent(stageWin)), /Unauthorized IPC sender/);

    // Toggle windowed via presenter:set-fill-screen(false) -> resizes immediately, persists & broadcasts windowFilled: false
    presenterWinMock.sent.length = 0;
    const afterWindowed = (await presenterSetFill(makeEvent(presenterWinMock), false)) as boolean;
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(afterWindowed, false);
    assert.ok(
      presenterWinMock.bounds.width < dSpeaker.workArea.width,
      `expected compact windowed width < ${dSpeaker.workArea.width}, got ${presenterWinMock.bounds.width}`,
    );
    const windowedPres = presenterGet(makeEvent(presenterWinMock)) as PresenterState;
    assert.equal(windowedPres.windowFilled, false);
    assert.equal(windowedPres.console?.fillScreen, false);
    assert.ok(
      presenterWinMock.sent.some(
        (m) => m.channel === 'presenter-state' && (m.payload as PresenterState).windowFilled === false,
      ),
      'presenter:set-fill-screen must push updated PresenterState',
    );

    // Update splitRatio (clamped), slideStripOpen, and fillScreen=true live via presenter:update-prefs
    await presenterUpdatePrefs(makeEvent(presenterWinMock), {
      console: { splitRatio: 99, slideStripOpen: true, fillScreen: true },
    });
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(presenterWinMock.bounds, dSpeaker.workArea, 'presenter:update-prefs fillScreen:true refills immediately');
    const updatedPres = presenterGet(makeEvent(presenterWinMock)) as PresenterState;
    assert.equal(updatedPres.windowFilled, true);
    assert.equal(updatedPres.console?.splitRatio, 72);
    assert.equal(updatedPres.console?.slideStripOpen, true);
    assert.equal(updatedPres.console?.fillScreen, true);

    // Start & stop meeting recording directly from Presenter Console -> allowed & live PresenterState.recording pushes!
    presenterWinMock.sent.length = 0;
    await meetingStart(makeEvent(presenterWinMock), { mode: 'offline' });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(meetingInst.startCalls.length, 1);
    assert.equal(meetingInst.startCalls[0].mode, 'offline');
    const startingState = presenterGet(makeEvent(presenterWinMock)) as PresenterState;
    assert.equal(startingState.recording?.active, true);
    assert.equal(startingState.recording?.mode, 'offline');
    assert.equal(startingState.recording?.busy, true);
    assert.ok((startingState.recording?.elapsedSec ?? 0) >= 4);
    assert.ok(
      presenterWinMock.sent.some(
        (m) =>
          m.channel === 'presenter-state' &&
          (m.payload as PresenterState).recording?.active === true &&
          (m.payload as PresenterState).recording?.mode === 'offline',
      ),
      'meeting.on(changed) must push live recording state to Presenter Console',
    );

    // Transition to recording phase -> busy flips to false
    meetingInst.recording!.phase = 'recording';
    meetingInst.emit('changed', meetingInst.state());
    await new Promise((r) => setTimeout(r, 10));
    const liveRecState = presenterGet(makeEvent(presenterWinMock)) as PresenterState;
    assert.equal(liveRecState.recording?.active, true);
    assert.equal(liveRecState.recording?.busy, false);

    // Stop recording from Presenter Console -> pushes inactive recording state
    presenterWinMock.sent.length = 0;
    await meetingStop(makeEvent(presenterWinMock));
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(meetingInst.stopCalls, 1);
    const stoppedState = presenterGet(makeEvent(presenterWinMock)) as PresenterState;
    assert.equal(stoppedState.recording?.active, false);
    assert.equal(stoppedState.recording?.startedAt, null);
    assert.equal(stoppedState.recording?.elapsedSec, 0);
    assert.ok(
      presenterWinMock.sent.some(
        (m) => m.channel === 'presenter-state' && (m.payload as PresenterState).recording?.active === false,
      ),
      'stopping meeting recording must push recording.active=false to Presenter Console',
    );
  } finally {
    try {
      appEmitter.emit('before-quit', { preventDefault: () => {} });
      await new Promise((r) => setTimeout(r, 30));
      appEmitter.emit('will-quit');
    } finally {
      modAny._load = origLoad;
      if (prevMain) require.cache[mainPath] = prevMain;
      else delete require.cache[mainPath];
      if (prevStage) require.cache[stagePath] = prevStage;
      else delete require.cache[stagePath];
      if (prevPresWin) require.cache[presWinPath] = prevPresWin;
      else delete require.cache[presWinPath];
      for (const [k, v] of Object.entries(prevRoots)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      for (const l of process.listeners('unhandledRejection')) {
        if (!origUnhandled.has(l)) process.removeListener('unhandledRejection', l);
      }
      for (const l of process.listeners('uncaughtException')) {
        if (!origUncaught.has(l)) process.removeListener('uncaughtException', l);
      }
      await rm(tmpRoot, { recursive: true, force: true });
    }
  }
});
