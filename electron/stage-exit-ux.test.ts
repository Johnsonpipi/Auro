import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import Module from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';

interface MockInput {
  type: string;
  key: string;
  meta: boolean;
  control: boolean;
  alt: boolean;
  shift: boolean;
  isComposing: boolean;
}

interface MockStageHarness {
  StagePlayer: typeof import('./stage').StagePlayer;
  createdWindows: FakeStageWindow[];
  setFocusedWindow: (win: unknown | null) => void;
  setAllWindows: (wins: unknown[]) => void;
  cleanup: () => void;
}

class FakeStageWindow extends EventEmitter {
  calls: string[] = [];
  webContents: EventEmitter & {
    send: () => void;
    focus: () => void;
  };
  destroyed = false;
  focused = false;
  simpleFs = false;
  focusCount = 0;
  webContentsFocusCount = 0;
  boundsHistory: Electron.Rectangle[] = [];

  constructor(_opts: Record<string, unknown>, onCreate: (w: FakeStageWindow) => void) {
    super();
    const self = this;
    this.webContents = Object.assign(new EventEmitter(), {
      send: () => {},
      focus: () => {
        self.webContentsFocusCount++;
        self.calls.push('webContents.focus');
      },
    });
    onCreate(this);
  }

  isDestroyed() {
    return this.destroyed;
  }
  isFocused() {
    return this.focused;
  }
  setTitle() {}
  isSimpleFullScreen() {
    return this.simpleFs;
  }
  setSimpleFullScreen(v: boolean) {
    this.simpleFs = v;
    this.calls.push(`setSimpleFullScreen(${v})`);
  }
  setAlwaysOnTop(flag: boolean, level?: string) {
    this.calls.push(`setAlwaysOnTop(${flag}${level ? `,${level}` : ''})`);
  }
  setBounds(b: Electron.Rectangle) {
    this.boundsHistory.push(b);
    this.calls.push(`setBounds(${b.x},${b.y},${b.width}x${b.height})`);
  }
  show() {
    this.calls.push('show');
  }
  moveTop() {
    this.calls.push('moveTop');
  }
  focus() {
    this.focusCount++;
    this.calls.push('focus');
  }
  loadFile() {
    return Promise.resolve();
  }
  loadURL() {
    return Promise.resolve();
  }
  close() {
    this.calls.push('close');
    this.destroyed = true;
    this.emit('closed');
  }
}

function loadIsolatedStagePlayer(): MockStageHarness {
  const createdWindows: FakeStageWindow[] = [];
  const displays = [
    { id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, internal: true },
    { id: 2, bounds: { x: 1440, y: 0, width: 1920, height: 1080 }, internal: false },
  ];
  let focusedWindow: unknown | null = null;
  let allWindows: unknown[] = createdWindows;

  class MockBrowserWindow extends FakeStageWindow {
    constructor(opts: Record<string, unknown>) {
      super(opts, (w) => createdWindows.push(w));
    }
    static getFocusedWindow() {
      return focusedWindow;
    }
    static getAllWindows() {
      return allWindows;
    }
  }

  const modAny = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = modAny._load;
  const stagePath = require.resolve('./stage');
  const prevStage = require.cache[stagePath];
  delete require.cache[stagePath];

  modAny._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === 'electron') {
      return {
        BrowserWindow: MockBrowserWindow,
        screen: Object.assign(new EventEmitter(), {
          getAllDisplays: () => displays,
          getPrimaryDisplay: () => displays[0],
          getDisplayMatching: () => displays[0],
        }),
        app: { getPath: () => os.tmpdir() },
      };
    }
    if (request === './displays') {
      return {
        findInternalDisplay: () => displays[0],
        isAnyDisplayMirrored: async () => false,
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  const { StagePlayer } = require('./stage') as typeof import('./stage');

  return {
    StagePlayer,
    createdWindows,
    setFocusedWindow: (win) => {
      focusedWindow = win;
    },
    setAllWindows: (wins) => {
      allWindows = wins;
    },
    cleanup: () => {
      modAny._load = origLoad;
      if (prevStage) require.cache[stagePath] = prevStage;
      else delete require.cache[stagePath];
    },
  };
}

function fireBeforeInput(win: FakeStageWindow, partial: Partial<MockInput>): { prevented: boolean } {
  let prevented = false;
  const event = {
    preventDefault: () => {
      prevented = true;
    },
  };
  const input: MockInput = {
    type: 'keyDown',
    key: 'Escape',
    meta: false,
    control: false,
    alt: false,
    shift: false,
    isComposing: false,
    ...partial,
  };
  win.webContents.emit('before-input-event', event, input);
  return { prevented };
}

test('StagePlayer before-input-event closes on plain Escape and ignores composing / modified / keyUp events', async () => {
  const harness = loadIsolatedStagePlayer();
  try {
    const stage = new harness.StagePlayer({ preload: '/tmp/preload.js' });
    await stage.startStudioHtml({
      studioId: 'st-esc-1',
      htmlPath: '/tmp/deck.html',
      name: 'Esc Test',
      total: 5,
    });
    assert.equal(harness.createdWindows.length, 1);
    const win = harness.createdWindows[0];
    assert.equal(stage.active, true);

    // Ignored: IME composing
    assert.equal(fireBeforeInput(win, { isComposing: true }).prevented, false);
    assert.equal(stage.active, true);

    // Ignored: Cmd+Escape, Ctrl+Escape, Alt+Escape
    assert.equal(fireBeforeInput(win, { meta: true }).prevented, false);
    assert.equal(fireBeforeInput(win, { control: true }).prevented, false);
    assert.equal(fireBeforeInput(win, { alt: true }).prevented, false);
    assert.equal(stage.active, true);

    // Ignored: keyUp and non-Escape keys
    assert.equal(fireBeforeInput(win, { type: 'keyUp' }).prevented, false);
    assert.equal(fireBeforeInput(win, { key: 'ArrowRight' }).prevented, false);
    assert.equal(stage.active, true);

    // Plain Escape keyDown closes Stage immediately and prevents default
    const res = fireBeforeInput(win, { type: 'keyDown', key: 'Escape' });
    assert.equal(res.prevented, true);
    assert.equal(stage.active, false);
    assert.equal(win.destroyed, true);
  } finally {
    harness.cleanup();
  }
});

test('StagePlayer before-input-event intercepts plain 1 / 2 mode shortcuts before HTML iframe sees them', async () => {
  const harness = loadIsolatedStagePlayer();
  try {
    const modeCalls: string[] = [];
    const stage = new harness.StagePlayer({
      preload: '/tmp/preload.js',
      onModeShortcut: (nextMode) => modeCalls.push(nextMode),
    });
    await stage.startStudioHtml({
      studioId: 'st-mode-1',
      htmlPath: '/tmp/deck.html',
      name: 'Mode Shortcut Test',
      total: 20,
      fromSlide: 20,
    });
    const win = harness.createdWindows[0];
    assert.equal(stage.stageState()?.slide, 20);

    // Ignored: Shift+1 / Cmd+1 / Ctrl+2 / Alt+1 / composing / keyUp
    assert.equal(fireBeforeInput(win, { key: '1', shift: true }).prevented, false);
    assert.equal(fireBeforeInput(win, { key: '1', meta: true }).prevented, false);
    assert.equal(fireBeforeInput(win, { key: '2', control: true }).prevented, false);
    assert.equal(fireBeforeInput(win, { key: '1', alt: true }).prevented, false);
    assert.equal(fireBeforeInput(win, { key: '1', isComposing: true }).prevented, false);
    assert.equal(fireBeforeInput(win, { type: 'keyUp', key: '1' }).prevented, false);
    assert.deepEqual(modeCalls, []);

    // Plain 1 / 2 are prevented before deck-stage.js iframe can jump slides and invoke onModeShortcut
    assert.equal(fireBeforeInput(win, { type: 'keyDown', key: '1' }).prevented, true);
    assert.equal(fireBeforeInput(win, { type: 'keyDown', key: '2' }).prevented, true);
    assert.deepEqual(modeCalls, ['guidance', 'verbatim']);
    assert.equal(stage.stageState()?.slide, 20, '1 / 2 must not jump away from slide 20');
    stage.close();
  } finally {
    harness.cleanup();
  }
});

test('enterStageFullscreen orders setBounds -> show -> fullscreen/alwaysOnTop -> setBounds -> moveTop/focus/webContents.focus', async () => {
  const harness = loadIsolatedStagePlayer();
  try {
    const stage = new harness.StagePlayer({ preload: '/tmp/preload.js' });
    await stage.startStudioHtml({
      studioId: 'st-order-1',
      htmlPath: '/tmp/deck.html',
      name: 'Order Test',
      total: 3,
    });
    const win = harness.createdWindows[0];
    win.focused = true;
    win.emit('ready-to-show');

    const secondaryBoundsCall = 'setBounds(1440,0,1920x1080)';
    const firstBoundsIdx = win.calls.indexOf(secondaryBoundsCall);
    const showIdx = win.calls.indexOf('show');
    const fsIdx = win.calls.indexOf('setSimpleFullScreen(true)');
    const secondBoundsIdx = win.calls.indexOf(secondaryBoundsCall, fsIdx + 1);
    const moveTopIdx = win.calls.indexOf('moveTop');
    const focusIdx = win.calls.indexOf('focus');
    const wcFocusIdx = win.calls.indexOf('webContents.focus');

    assert.ok(firstBoundsIdx >= 0, 'expected initial setBounds on secondary display');
    assert.ok(showIdx > firstBoundsIdx, 'setBounds must run before show()');
    assert.ok(fsIdx > showIdx, 'setSimpleFullScreen(true) must run after show()');
    if (process.platform === 'darwin') {
      const aotIdx = win.calls.indexOf('setAlwaysOnTop(true,pop-up-menu)');
      assert.ok(aotIdx > fsIdx, 'setAlwaysOnTop(true, pop-up-menu) must run after setSimpleFullScreen(true)');
      assert.ok(secondBoundsIdx > aotIdx, 're-applied setBounds must run after setAlwaysOnTop');
    } else {
      assert.ok(secondBoundsIdx > fsIdx, 're-applied setBounds must run after setSimpleFullScreen(true)');
    }
    assert.ok(moveTopIdx > secondBoundsIdx, 'moveTop() must run after final setBounds');
    assert.ok(focusIdx > moveTopIdx, 'focus() must run after moveTop()');
    assert.ok(wcFocusIdx > focusIdx, 'webContents.focus() must run after focus()');

    // Already focused: post-transition confirmation timer should NOT issue redundant focus
    const focusBeforeWait = win.focusCount;
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(win.focusCount, focusBeforeWait);

    stage.close();
  } finally {
    harness.cleanup();
  }
});

test('enterStageFullscreen post-transition timer confirms focus when unfocused, and cancels on blur or close', async () => {
  const harness = loadIsolatedStagePlayer();
  try {
    // Case 1: window stays unfocused after transition while app owns focus -> timer confirms focus once
    const stage1 = new harness.StagePlayer({ preload: '/tmp/preload.js' });
    await stage1.startStudioHtml({
      studioId: 'st-confirm-1',
      htmlPath: '/tmp/deck.html',
      name: 'Confirm Focus',
      total: 2,
    });
    const win1 = harness.createdWindows[0];
    win1.focused = false;
    // Another window of this app (e.g. prepWindow) still owns focus during fullscreen transition
    harness.setFocusedWindow({ id: 'prep-window' });
    win1.emit('ready-to-show');
    assert.equal(win1.focusCount, 1);
    assert.equal(win1.webContentsFocusCount, 1);

    await new Promise((r) => setTimeout(r, 120));
    assert.equal(win1.focusCount, 2, 'expected one post-transition focus() confirmation');
    assert.equal(win1.webContentsFocusCount, 2, 'expected one post-transition webContents.focus() confirmation');
    stage1.close();

    // Case 2: blur cancels timer (never steals focus if user Cmd+Tabbed away)
    const stage2 = new harness.StagePlayer({ preload: '/tmp/preload.js' });
    await stage2.startStudioHtml({
      studioId: 'st-confirm-2',
      htmlPath: '/tmp/deck.html',
      name: 'Blur Cancels',
      total: 2,
    });
    const win2 = harness.createdWindows[1];
    win2.focused = false;
    harness.setFocusedWindow({ id: 'prep-window' });
    win2.emit('ready-to-show');
    assert.equal(win2.focusCount, 1);
    win2.emit('blur');
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(win2.focusCount, 1, 'blur must cancel post-transition focus confirmation');
    stage2.close();

    // Case 3: close cancels timer
    const stage3 = new harness.StagePlayer({ preload: '/tmp/preload.js' });
    await stage3.startStudioHtml({
      studioId: 'st-confirm-3',
      htmlPath: '/tmp/deck.html',
      name: 'Close Cancels',
      total: 2,
    });
    const win3 = harness.createdWindows[2];
    win3.focused = false;
    harness.setFocusedWindow({ id: 'prep-window' });
    win3.emit('ready-to-show');
    assert.equal(win3.focusCount, 1);
    stage3.close();
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(win3.focusCount, 1, 'close() must cancel post-transition focus confirmation');

    // Case 4: external app owns focus (BrowserWindow.getFocusedWindow() === null) -> must NOT steal focus
    const stage4 = new harness.StagePlayer({ preload: '/tmp/preload.js' });
    await stage4.startStudioHtml({
      studioId: 'st-confirm-4',
      htmlPath: '/tmp/deck.html',
      name: 'External App Focus Guard',
      total: 2,
    });
    const win4 = harness.createdWindows[3];
    win4.focused = false;
    harness.setFocusedWindow(null);
    win4.emit('ready-to-show');
    assert.equal(win4.focusCount, 1);
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(win4.focusCount, 1, 'null getFocusedWindow() means external app owns focus; must not steal focus');
    stage4.close();
  } finally {
    harness.cleanup();
  }
});

test('main.ts, types.ts, prep/main.tsx, and mini controller wire stageActive, stage:close sender policy, Esc exit, and stop button', async () => {
  const root = path.resolve(__dirname, '..');
  const [typesSrc, mainSrc, prepSrc, miniSrc, miniCss] = await Promise.all([
    readFile(path.join(root, 'electron/types.ts'), 'utf8'),
    readFile(path.join(root, 'electron/main.ts'), 'utf8'),
    readFile(path.join(root, 'src/prep/main.tsx'), 'utf8'),
    readFile(path.join(root, 'src/mini/main.tsx'), 'utf8'),
    readFile(path.join(root, 'src/mini/mini.css'), 'utf8'),
  ]);

  // 1. LiveState.stageActive declaration & liveState() population + transition push
  assert.match(typesSrc, /export interface LiveState\s*\{[\s\S]*?stageActive\?:\s*boolean;/);
  assert.match(mainSrc, /function liveState\(\):\s*LiveState\s*\{[\s\S]*?stageActive:\s*stage\.active,/);
  assert.match(
    mainSrc,
    /function syncEffectivePpt\(\)\s*\{[\s\S]*?stageActiveChanged\s*=\s*stage\.active\s*!==\s*lastStageActive[\s\S]*?bridgeKindChanged\s*=\s*bridgePpt\.kind\s*!==\s*lastBridgePptKind[\s\S]*?if\s*\(samePptState\(ppt,\s*next\)\s*&&\s*!stageActiveChanged\s*&&\s*!bridgeKindChanged\)\s*return;[\s\S]*?pushLiveState\(\);/,
  );

  // 2. stage:close accepts trusted main frames from stage.win, presenterWin, prepWindow, or miniWindow,
  //    while stage:goto and stage:step remain restricted to isStageControlEvent (stage.win or presenterWin)
  assert.match(
    mainSrc,
    /function isStageControlEvent\(event:\s*Electron\.IpcMainEvent\):\s*boolean\s*\{\s*return isStageEvent\(event\)\s*\|\|\s*isPresenterSender\(event\);\s*\}/,
  );
  assert.match(
    mainSrc,
    /function isStageCloseEvent\(event:\s*Electron\.IpcMainEvent\):\s*boolean\s*\{\s*return isStageEvent\(event\)\s*\|\|\s*isPresenterSender\(event\)\s*\|\|\s*isPrepSender\(event\)\s*\|\|\s*isMiniSender\(event\);\s*\}/,
  );
  assert.match(mainSrc, /ipcMain\.on\('stage:goto',\s*\(event,\s*slide:\s*number\)\s*=>\s*isStageControlEvent\(event\)\s*&&\s*stage\.goTo\(slide\)\);/);
  assert.match(mainSrc, /ipcMain\.on\('stage:step',\s*\(event,\s*delta:\s*number\)\s*=>\s*isStageControlEvent\(event\)\s*&&\s*stage\.step\(delta\)\);/);
  assert.match(mainSrc, /ipcMain\.on\('stage:close',\s*\(event\)\s*=>\s*isStageCloseEvent\(event\)\s*&&\s*stage\.close\(\)\);/);

  // 3. prepWindow Escape handler exits active Stage outside inputs and Ant Design overlays
  assert.match(
    prepSrc,
    /live\.stageActive\s*&&\s*e\.key\s*===\s*'Escape'\s*&&\s*!e\.defaultPrevented\s*&&\s*(?:!hasBlockingOverlayOpen\(\)|!document\.querySelector\([\s\S]*?\.ant-modal-wrap:not\(\[style\*="display: none"\]\)[\s\S]*?\.ant-drawer-open[\s\S]*?\.ant-popover:not\(\.ant-popover-hidden\)[\s\S]*?\.ant-dropdown:not\(\.ant-dropdown-hidden\)[\s\S]*?\))\s*\)\s*\{\s*e\.preventDefault\(\);\s*api\.closeStage\(\);\s*return;\s*\}/,
  );
  assert.match(prepSrc, /\[inDeck,\s*deck,\s*slide,\s*deckEditing,\s*settingsOpen,\s*(?:lengthAsk,\s*)?live\.stageActive\]/);

  // 4. Mini controller tracks stageActive in sameMiniLive and shows a non-draggable "结束放映" button calling api.closeStage()
  assert.match(miniSrc, /function sameMiniLive[\s\S]*?Boolean\(a\.stageActive\)\s*!==\s*Boolean\(b\.stageActive\)/);
  assert.match(
    miniSrc,
    /live\.stageActive\s*&&\s*\([\s\S]*?className="mini-stop-stage"[\s\S]*?onPointerDown=\{\(e\)\s*=>\s*e\.stopPropagation\(\)\}[\s\S]*?onClick=\{\(\)\s*=>\s*api\.closeStage\(\)\}[\s\S]*?结束放映/,
  );
  assert.match(miniCss, /\.mini-head__actions\s*\{[\s\S]*?flex:\s*none;/);
  assert.match(miniCss, /\.mini-stop-stage\s*\{[\s\S]*?white-space:\s*nowrap;/);
});
