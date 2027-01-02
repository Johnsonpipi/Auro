import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import Module from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { Display } from 'electron';
import { AssetLibraryService } from './asset-service';
import { invalidateAssetManifestCache } from './asset-store';
import {
  extractCssUrlTargets,
  isDangerousInlineCssStyle,
  normalizeCssOutsideStrings,
  sanitizeStyleSheetCss,
  SVG_CSS_SANITIZE_OPTIONS,
} from './css-sanitize';
import { createMeeting, summarizeMeeting } from './meeting-store';
import { MeetingService } from './meeting-service';
import { setCustomStylesRoot } from './ppt-styles';
import { assertValidStandaloneScripts } from './studio-html-export';
import { encodePng } from './studio-pptx-export';
import {
  clearStudioProtocolCaches,
  getStudioProtocolCacheStats,
  handleStudioRequest,
  isAllowedStudioAssetRequestHeaders,
  isVerifiedVersionToken,
  MAX_COVER_CACHE_TOTAL_BYTES,
  resolveStaticCacheControl,
  resolveStudioMediaCorsOrigin,
  studioResponseHeaders,
} from './studio-protocol';
import { studioAssetsDir, studioDeckHtmlPath } from './studio-store';
import type { MeetingListItem, PresenterState } from './types';
import { WikiService } from './wiki-service';

const REPO_ROOT = path.resolve(__dirname, '..');

let tmpRoot = '';
const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = [
  'SETTINGS_TEST_ROOT',
  'STUDIO_TEST_ROOT',
  'DECK_TEST_ROOT',
  'WIKI_TEST_ROOT',
  'MEETING_TEST_ROOT',
  'ASSET_LIB_TEST_ROOT',
  'PROMPTER_DEV_URL',
] as const;

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'auro-review-fixes-core-'));
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env.SETTINGS_TEST_ROOT = path.join(tmpRoot, 'settings');
  process.env.STUDIO_TEST_ROOT = path.join(tmpRoot, 'studio');
  process.env.DECK_TEST_ROOT = path.join(tmpRoot, 'decks');
  process.env.WIKI_TEST_ROOT = path.join(tmpRoot, 'wikis');
  process.env.MEETING_TEST_ROOT = path.join(tmpRoot, 'meetings');
  process.env.ASSET_LIB_TEST_ROOT = path.join(tmpRoot, 'assets');
  const stylesRoot = path.join(tmpRoot, 'custom-styles');
  setCustomStylesRoot(stylesRoot);
  await Promise.all(
    [
      process.env.SETTINGS_TEST_ROOT,
      process.env.STUDIO_TEST_ROOT,
      process.env.DECK_TEST_ROOT,
      process.env.WIKI_TEST_ROOT,
      process.env.MEETING_TEST_ROOT,
      process.env.ASSET_LIB_TEST_ROOT,
      stylesRoot,
    ].map((d) => mkdir(d, { recursive: true })),
  );
  invalidateAssetManifestCache();
  clearStudioProtocolCaches();
});

after(async () => {
  clearStudioProtocolCaches();
  setCustomStylesRoot(null);
  invalidateAssetManifestCache();
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
});

// ── P1-2: CSS Sanitizer escaped-newline line continuations & unclosed strings ─

test('P1-2: CSS sanitizer blocks escaped-newline line continuations and unclosed strings in image-set / -webkit-image-set / url', () => {
  const bypassPayloads = [
    'background-image: image-set("https:\\\n//evil.example/track.png" 1x);',
    'background-image: image-set("https:\\\r\n//evil.example/track.png" 1x);',
    "background-image: -webkit-image-set('https:\\\r//evil.example/track.png' 1x);",
    'background-image: image-set("https:\\\f//evil.example/track.png" 1x);',
    'background-image: image-set("h\\\nt\\\r\nt\\\rp\\\fs://evil.example/multi.png" 1x);',
    "background-image: -webkit-image-set('data:image/svg+xml;base64,\\\nPHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+' 1x);",
    'background-image: image-set("data:image/svg+xml;base64,\\\r\nPHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+" 1x);',
    'background-image: image-set("javascript:\\\nalert(1)" 1x);',
    // Unclosed <bad-string-token> (unescaped newline) & EOF-unclosed strings must fail closed
    'background-image: image-set("assets/ok.png\n" 1x);',
    'background-image: image-set("assets/ok.png\r" 1x);',
    'background-image: image-set("assets/ok.png\f" 1x);',
    'background-image: image-set("https://evil.example/eof.png',
    'background-image: image-set("assets/ok.png',
    'background-image: image-set("assets/ok.png\\',
    'background-image: url("https://evil.example/eof.png',
  ];

  for (const payload of bypassPayloads) {
    const cleaned = sanitizeStyleSheetCss(`.x { ${payload} }`);
    assert.doesNotMatch(
      cleaned,
      /evil\.example|image\/svg\+xml|javascript:/i,
      `sanitizeStyleSheetCss must neutralize: ${JSON.stringify(payload)} -> ${cleaned}`,
    );
    assert.match(
      cleaned,
      /background-image:\s*none/,
      `sanitizeStyleSheetCss must fail closed to none for: ${JSON.stringify(payload)} -> ${cleaned}`,
    );
    assert.equal(
      sanitizeStyleSheetCss(cleaned),
      cleaned,
      `sanitizeStyleSheetCss must be idempotent for: ${JSON.stringify(payload)}`,
    );

    assert.equal(
      isDangerousInlineCssStyle(payload),
      true,
      `isDangerousInlineCssStyle must flag: ${JSON.stringify(payload)}`,
    );

    const targets = extractCssUrlTargets(normalizeCssOutsideStrings(payload));
    assert.ok(
      targets.length > 0,
      `extractCssUrlTargets must extract targets/sentinel for: ${JSON.stringify(payload)}`,
    );

    const standaloneHtml = `<!doctype html><html><body><deck-stage><section><style>.x { ${payload} }</style></section></deck-stage></body></html>`;
    assert.throws(
      () => assertValidStandaloneScripts(standaloneHtml),
      /CSS/,
      `assertValidStandaloneScripts must reject: ${JSON.stringify(payload)}`,
    );
  }

  // Legitimate image-set with type("image/png"), relative local assets, and raster data URI survives intact
  const safeImageSet =
    '.hero { background-image: image-set("assets/hero.png" 1x type("image/png"), "data:image/png;base64,iVBORw0KGgo=" 2x); }';
  assert.equal(sanitizeStyleSheetCss(safeImageSet), safeImageSet);
  assert.equal(
    isDangerousInlineCssStyle(
      'background-image: image-set("assets/hero.png" 1x type("image/png"), "assets/hero@2x.png" 2x)',
    ),
    false,
  );
  // SVG policy still permits type("image/png") with hash/disallowed-relative check
  assert.equal(
    isDangerousInlineCssStyle('background-image: image-set("assets/hero.png" 1x type("image/png"))', SVG_CSS_SANITIZE_OPTIONS),
    true,
  );
});

// ── P1-6: PresenterConsoleWindow & StagePlayer async 'closed' + crash recovery ─

test('P1-6: PresenterConsoleWindow prevents async close() bogus onUserClosed, avoids double render-process-gone, and supports bounded crash recovery', async () => {
  const localDir = await mkdtemp(path.join(tmpRoot, 'presenter-lifecycle-'));
  const dSafe = {
    id: 20,
    internal: false,
    label: 'Speaker',
    scaleFactor: 2,
    bounds: { x: 1440, y: 0, width: 1920, height: 1080 },
    workArea: { x: 1440, y: 25, width: 1920, height: 1055 },
  };

  class AsyncPresenterWindow extends EventEmitter {
    webContents = Object.assign(new EventEmitter(), {
      send: () => {},
      isDestroyed: () => this.destroyed,
    });
    destroyed = false;
    visible = false;
    bounds = { x: 1440, y: 25, width: 1920, height: 1055 };
    closeCalled = false;
    destroyCalled = false;

    constructor(opts: { x: number; y: number; width: number; height: number }) {
      super();
      this.bounds = { x: opts.x, y: opts.y, width: opts.width, height: opts.height };
      created.push(this);
    }
    isDestroyed() {
      return this.destroyed;
    }
    isVisible() {
      return this.visible;
    }
    isMinimized() {
      return false;
    }
    isFullScreen() {
      return false;
    }
    isMaximized() {
      return false;
    }
    getNormalBounds() {
      return { ...this.bounds };
    }
    getBounds() {
      return { ...this.bounds };
    }
    setMinimumSize() {}
    setBounds(b: Electron.Rectangle) {
      this.bounds = { ...b };
    }
    setContentProtection() {}
    setTitle() {}
    show() {
      this.visible = true;
    }
    hide() {
      this.visible = false;
      this.emit('hide');
    }
    focus() {}
    // Real Electron behavior: close() emits 'close' now and 'closed' asynchronously on a later tick
    close() {
      this.closeCalled = true;
      this.emit('close');
      setTimeout(() => {
        if (this.destroyed) return;
        this.destroyed = true;
        this.visible = false;
        this.emit('closed');
      }, 15);
    }
    destroy() {
      this.destroyCalled = true;
      if (this.destroyed) return;
      this.destroyed = true;
      this.visible = false;
      this.emit('closed');
    }
  }

  const created: AsyncPresenterWindow[] = [];
  const modAny = Module as unknown as { _load: (req: string, parent: unknown, isMain: boolean) => unknown };
  const origLoad = modAny._load;
  const presWinPath = require.resolve('./presenter-window');
  const prevPresWin = require.cache[presWinPath];
  delete require.cache[presWinPath];

  modAny._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === 'electron') {
      return {
        app: { getPath: () => localDir },
        BrowserWindow: AsyncPresenterWindow,
        screen: {
          getAllDisplays: () => [dSafe],
          getDisplayMatching: () => dSafe,
        },
      };
    }
    if (request === './pages') {
      return { loadPage: async () => {} };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    const { PresenterConsoleWindow } = require('./presenter-window') as typeof import('./presenter-window');

    // 1. Async close() + immediate reopen must NOT fire onUserClosed or clobber new window
    let userClosedCount = 0;
    const pres1 = new PresenterConsoleWindow({
      preload: '/tmp/preload.js',
      getInitialState: () => ({}) as PresenterState,
      onUserClosed: () => {
        userClosedCount += 1;
      },
    });
    pres1.showOnDisplay(dSafe as unknown as Display, true, true, true);
    const win1 = created[0];
    win1.emit('ready-to-show');
    assert.equal(pres1.visible, true);

    pres1.close();
    assert.equal(win1.closeCalled, true);
    assert.equal(win1.destroyed, false, 'async close() has not emitted closed yet');
    assert.equal(pres1.visible, false, 'this.win must be cleared synchronously in close()');

    // Rapid reopen before win1 finishes closing
    pres1.showOnDisplay(dSafe as unknown as Display, true, true, true);
    assert.equal(created.length, 2, 'rapid reopen must allocate a fresh BrowserWindow');
    const win2 = created[1];
    win2.emit('ready-to-show');
    assert.equal(pres1.visible, true);

    // Wait for win1's delayed 'closed' event
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(win1.destroyed, true);
    assert.equal(userClosedCount, 0, 'programmatic async close() must never fire onUserClosed');
    assert.equal(pres1.visible, true, 'old window async closed must never tear down win2');

    // 2. render-process-gone WITHOUT recovery target calls onUserClosed ONCE (never twice)
    win2.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
    assert.equal(win2.destroyCalled, true);
    assert.equal(userClosedCount, 1, 'render-process-gone must call onUserClosed at most once');

    // 3. Bounded crash recovery WITH getRecoveryTarget
    let recoveryUserClosed = 0;
    let stageActive = true;
    const pres2 = new PresenterConsoleWindow({
      preload: '/tmp/preload.js',
      getInitialState: () => ({}) as PresenterState,
      onUserClosed: () => {
        recoveryUserClosed += 1;
      },
      getRecoveryTarget: () =>
        stageActive
          ? { display: dSafe as unknown as Display, stealth: true, fillScreen: true, allowedDisplayIds: [dSafe.id] }
          : null,
      crashWindowMs: 5000,
      maxAutoRecreate: 2,
      crashBaseDelayMs: 12,
    });

    const beforeCount = created.length;
    pres2.showOnDisplay(dSafe as unknown as Display, true, false, true);
    assert.equal(created.length, beforeCount + 1);

    // Crash #1 -> auto-recreates after ~12ms without calling onUserClosed
    created.at(-1)!.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
    assert.equal(recoveryUserClosed, 0);
    assert.equal(pres2.isAutoRecreatePaused, true);
    await new Promise((r) => setTimeout(r, 35));
    assert.equal(created.length, beforeCount + 2, 'crash #1 should auto-recreate');
    assert.equal(recoveryUserClosed, 0);

    // Crash #2 -> auto-recreates after ~24ms without calling onUserClosed
    created.at(-1)!.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
    assert.equal(recoveryUserClosed, 0);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(created.length, beforeCount + 3, 'crash #2 should auto-recreate');
    assert.equal(recoveryUserClosed, 0);

    // Crash #3 (> maxAutoRecreate=2) -> trips breaker, stops recreating, calls onUserClosed ONCE
    created.at(-1)!.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
    assert.equal(recoveryUserClosed, 1, 'tripped breaker should fall back to onUserClosed once');
    assert.equal(pres2.isAutoRecreatePaused, true);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(created.length, beforeCount + 3, 'tripped breaker must not auto-recreate');

    // Resetting crash breaker re-enables recovery; close() cancels any pending recreate timer
    pres2.resetCrashBreaker();
    assert.equal(pres2.isAutoRecreatePaused, false);
    pres2.showOnDisplay(dSafe as unknown as Display, true, false, true);
    const countAfterReopen = created.length;
    created.at(-1)!.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
    pres2.close();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(created.length, countAfterReopen, 'close() must cancel pending crash recovery timer');
    stageActive = false;
  } finally {
    modAny._load = origLoad;
    if (prevPresWin) require.cache[presWinPath] = prevPresWin;
    else delete require.cache[presWinPath];
  }
});

test('P1-6: StagePlayer async close() clears state synchronously for rapid restart and removes duplicate screen.on listeners', async () => {
  const screenEmitter = new EventEmitter();
  const d1 = { id: 1, internal: true, bounds: { x: 0, y: 0, width: 1440, height: 900 } };
  const d2 = { id: 2, internal: false, bounds: { x: 1440, y: 0, width: 1920, height: 1080 } };
  const d3 = { id: 3, internal: false, bounds: { x: 3360, y: 0, width: 2560, height: 1440 } };
  const displays = [d1, d2, d3];

  class AsyncStageWindow extends EventEmitter {
    calls: string[] = [];
    sent: Array<{ ch: string; payload: unknown }> = [];
    webContents = Object.assign(new EventEmitter(), {
      send: (ch: string, payload: unknown) => {
        this.sent.push({ ch, payload });
      },
      focus: () => {},
      isDestroyed: () => this.destroyed,
    });
    destroyed = false;
    simpleFs = false;
    fullScreen = false;
    bounds: Electron.Rectangle;

    constructor(opts: { x: number; y: number; width: number; height: number }) {
      super();
      this.bounds = { x: opts.x, y: opts.y, width: opts.width, height: opts.height };
      created.push(this);
    }
    isDestroyed() {
      return this.destroyed;
    }
    isFocused() {
      return true;
    }
    setTitle() {}
    isSimpleFullScreen() {
      return this.simpleFs;
    }
    setSimpleFullScreen(v: boolean) {
      this.simpleFs = v;
      this.calls.push(`setSimpleFullScreen(${v})`);
    }
    isFullScreen() {
      return this.fullScreen;
    }
    setFullScreen(v: boolean) {
      this.fullScreen = v;
      this.calls.push(`setFullScreen(${v})`);
    }
    setAlwaysOnTop(v: boolean, level?: string) {
      this.calls.push(`setAlwaysOnTop(${v}${level ? `,${level}` : ''})`);
    }
    setBounds(b: Electron.Rectangle) {
      this.bounds = { ...b };
      this.calls.push(`setBounds(${b.x},${b.y},${b.width}x${b.height})`);
    }
    show() {}
    moveTop() {}
    focus() {}
    // Real Electron behavior: close() emits 'closed' asynchronously on a later tick
    close() {
      this.calls.push('close');
      setTimeout(() => {
        if (this.destroyed) return;
        this.destroyed = true;
        this.emit('closed');
      }, 15);
    }
    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      this.emit('closed');
    }
  }

  const created: AsyncStageWindow[] = [];
  const modAny = Module as unknown as { _load: (req: string, parent: unknown, isMain: boolean) => unknown };
  const origLoad = modAny._load;
  const stagePath = require.resolve('./stage');
  const prevStage = require.cache[stagePath];
  delete require.cache[stagePath];

  modAny._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === 'electron') {
      return {
        BrowserWindow: Object.assign(AsyncStageWindow, { getFocusedWindow: () => null }),
        screen: Object.assign(screenEmitter, {
          getAllDisplays: () => displays,
          getPrimaryDisplay: () => d1,
          getDisplayMatching: () => d1,
        }),
        app: { getPath: () => tmpRoot },
      };
    }
    if (request === './pages') {
      return { loadPage: async () => {} };
    }
    if (request === './displays') {
      return { findInternalDisplay: () => d1, isAnyDisplayMirrored: async () => false };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    const { StagePlayer } = require('./stage') as typeof import('./stage');
    let preferredDisplay = d2;
    const stage = new StagePlayer({
      preload: '/tmp/preload.js',
      getPreferredDisplay: () => preferredDisplay as unknown as Display,
      getMirrorFused: () => false,
      manageDisplayChangesExternally: true,
    });
    const closedEvents: Array<{ path: string; slide: number }> = [];
    stage.on('closed', (ev) => closedEvents.push(ev));

    await stage.startStudioHtml({
      studioId: 'show-1',
      htmlPath: '/tmp/show-1.html',
      name: 'Show 1',
      total: 5,
      fromSlide: 2,
    });
    const win1 = created[0];
    win1.emit('ready-to-show');
    assert.equal(stage.active, true);

    // 1. With manageDisplayChangesExternally (used by main.ts), StagePlayer registers ZERO duplicate screen.on listeners
    assert.equal(screenEmitter.listenerCount('display-added'), 0);
    assert.equal(screenEmitter.listenerCount('display-removed'), 0);
    assert.equal(screenEmitter.listenerCount('display-metrics-changed'), 0);
    const mainSrc = await readFile(path.join(REPO_ROOT, 'electron/main.ts'), 'utf8');
    assert.match(mainSrc, /new StagePlayer\(\{[\s\S]*?manageDisplayChangesExternally:\s*true/);

    // Emit display events before main.ts calls moveToDisplay(d3): targetDisplayId must NOT be clobbered
    preferredDisplay = d3;
    screenEmitter.emit('display-added');
    screenEmitter.emit('display-metrics-changed');
    win1.calls.length = 0;
    win1.sent.length = 0;

    stage.moveToDisplay(d3 as unknown as Display);
    if (process.platform === 'darwin') {
      const offIdx = win1.calls.indexOf('setSimpleFullScreen(false)');
      const boundsIdx = win1.calls.indexOf('setBounds(3360,0,2560x1440)');
      const onIdx = win1.calls.indexOf('setSimpleFullScreen(true)');
      assert.ok(offIdx >= 0 && boundsIdx > offIdx && onIdx > boundsIdx, `expected simpleFullScreen relocation sequence, got: ${win1.calls.join(' -> ')}`);
    } else {
      assert.ok(win1.calls.includes('setBounds(3360,0,2560x1440)'));
    }
    assert.equal(
      win1.sent.some((m) => m.ch === 'stage:pointer' && (m.payload as { visible: boolean }).visible === false),
      true,
      'moveToDisplay must clear pointer',
    );

    // 2. Async close() clears active/current synchronously and rapid restart opens a fresh window
    stage.close();
    assert.equal(stage.active, false, 'stage.active must become false synchronously on close()');
    assert.equal(stage.stageState(), null);
    assert.equal(closedEvents.length, 1);
    assert.equal(closedEvents[0].path, path.resolve('/tmp/show-1.html'));

    await stage.startStudioHtml({
      studioId: 'show-2',
      htmlPath: '/tmp/show-2.html',
      name: 'Show 2',
      total: 4,
      fromSlide: 1,
    });
    assert.equal(created.length, 2, 'rapid restart must create a new BrowserWindow rather than reusing closing win1');
    const win2 = created[1];
    assert.equal(stage.active, true);
    assert.equal(stage.stageState()?.studioId, 'show-2');

    // Wait for win1's delayed 'closed' event -> must NOT emit another 'closed' or tear down show-2
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(win1.destroyed, true);
    assert.equal(closedEvents.length, 1, 'old async closed event must not emit bogus closed for show-2');
    assert.equal(stage.active, true);
    assert.equal(stage.stageState()?.studioId, 'show-2');
    assert.equal(win2.destroyed, false);

    stage.close();
  } finally {
    modAny._load = origLoad;
    if (prevStage) require.cache[stagePath] = prevStage;
    else delete require.cache[stagePath];
  }
});

// ── P1-7: MeetingService.init() merges concurrent startup sessions ────────────

test('P1-7: MeetingService.init() merges concurrent startup entries in this.meetings instead of overwriting them', async () => {
  await createMeeting({
    id: 'mtg_disk_existing_01',
    title: '磁盘已有会议',
    mode: 'offline',
    status: 'ready',
    startedAt: 1_700_000_000_000,
  });

  const wiki = new WikiService();
  const svc = new MeetingService({ preload: '/tmp/preload.js', page: 'listen' }, wiki);
  const concurrentSession: MeetingListItem = summarizeMeeting({
    id: 'mtg_startup_live_02',
    title: '启动并发录音会话',
    mode: 'online',
    status: 'recording',
    projectId: null,
    deckId: null,
    deckName: null,
    startedAt: 1_700_000_999_000,
    endedAt: null,
    durationMs: 0,
    hasAudio: false,
    audioFileName: null,
    audioUrl: null,
    error: null,
    segments: [],
    bookmarks: [],
    summary: null,
    candidates: [],
    createdAt: new Date(1_700_000_999_000).toISOString(),
    updatedAt: new Date(1_700_000_999_000).toISOString(),
  });
  (svc as unknown as { meetings: MeetingListItem[] }).meetings = [concurrentSession];

  await svc.init();
  const ids = svc.state().meetings.map((m) => m.id);
  assert.deepEqual(ids, ['mtg_startup_live_02', 'mtg_disk_existing_01']);
  svc.shutdown();
  await wiki.shutdown();
});

// ── P2-4 & P2-5: studio:// protocol Referrer-Policy, Origin/Sec-Fetch-Site, CORS, 32MB cache cap, verified immutable & ETag ──

test('P2-4: studioResponseHeaders sets Referrer-Policy, studio://assets/* validates Origin/Sec-Fetch-Site, and media/font CORS is tightened', async () => {
  // 1. Referrer-Policy: same-origin on all studio responses
  for (const ext of ['.html', '.png', '.svg', '.js', '.woff2', '.mp4']) {
    assert.equal(studioResponseHeaders(ext)['Referrer-Policy'], 'same-origin');
  }

  // 2. Origin / Sec-Fetch-Site / Sec-Fetch-Dest validation on studio://assets/*
  const assetsSvc = new AssetLibraryService({ idleSweepDelayMs: 0 });
  await assetsSvc.init();
  const pngBytes = encodePng(2, 2, Buffer.alloc(16, 200));
  const ingested = await assetsSvc.ingestBytes({
    name: 'guard.png',
    bytes: pngBytes,
    scope: 'global',
  });
  const assetUrl = ingested.asset.rawUrl;

  assert.equal(
    isAllowedStudioAssetRequestHeaders(new Headers({ origin: 'studio://project' })),
    false,
  );
  assert.equal(
    isAllowedStudioAssetRequestHeaders(new Headers({ origin: 'studio://styles' })),
    false,
  );
  assert.equal(
    isAllowedStudioAssetRequestHeaders(new Headers({ origin: 'null' })),
    false,
  );
  assert.equal(
    isAllowedStudioAssetRequestHeaders(new Headers({ 'sec-fetch-site': 'same-origin' })),
    false,
  );
  assert.equal(
    isAllowedStudioAssetRequestHeaders(new Headers({ 'sec-fetch-site': 'same-site' })),
    false,
  );
  assert.equal(
    isAllowedStudioAssetRequestHeaders(new Headers({ 'sec-fetch-site': 'cross-site', 'sec-fetch-dest': 'empty' })),
    false,
  );
  assert.equal(
    isAllowedStudioAssetRequestHeaders(new Headers({ 'sec-fetch-site': 'cross-site', 'sec-fetch-dest': 'image' })),
    true,
  );

  for (const badHeaders of [
    new Headers({ origin: 'studio://project' }),
    new Headers({ origin: 'studio://styles' }),
    new Headers({ origin: 'null' }),
    new Headers({ origin: 'https://evil.example' }),
    new Headers({ 'sec-fetch-site': 'same-origin' }),
    new Headers({ 'sec-fetch-site': 'same-site' }),
    new Headers({ 'sec-fetch-site': 'cross-site', 'sec-fetch-dest': 'empty' }),
    new Headers({ 'sec-fetch-site': 'cross-site', 'sec-fetch-dest': 'document' }),
  ]) {
    const blocked = await handleStudioRequest({ url: assetUrl, headers: badHeaders });
    assert.equal(blocked.status, 403, `studio://assets/* must reject ${JSON.stringify([...badHeaders.entries()])}`);
  }

  const allowedImg = await handleStudioRequest({
    url: assetUrl,
    headers: new Headers({ 'sec-fetch-site': 'cross-site', 'sec-fetch-dest': 'image' }),
  });
  assert.equal(allowedImg.status, 200);
  assert.equal(allowedImg.headers.get('referrer-policy'), 'same-origin');

  // 3. Tightened resolveStudioMediaCorsOrigin & cross-host studio://styles -> studio://project block
  assert.equal(
    resolveStudioMediaCorsOrigin('studio://styles', undefined, false, { targetOrigin: 'studio://project' }),
    null,
  );
  assert.equal(
    resolveStudioMediaCorsOrigin('studio://project', undefined, false, { targetOrigin: 'studio://styles' }),
    null,
  );
  assert.equal(
    resolveStudioMediaCorsOrigin('studio://assets', undefined, false, { targetOrigin: 'studio://project' }),
    null,
  );
  assert.equal(
    resolveStudioMediaCorsOrigin('studio://random-host', undefined, false),
    null,
  );
  assert.equal(
    resolveStudioMediaCorsOrigin('studio://project', undefined, false, { targetOrigin: 'studio://project' }),
    'studio://project',
  );
  assert.equal(
    resolveStudioMediaCorsOrigin('null', undefined, true, { secFetchDest: 'empty' }),
    null,
  );
  assert.equal(
    resolveStudioMediaCorsOrigin('null', undefined, true, { secFetchDest: 'video' }),
    '*',
  );
  assert.equal(
    resolveStudioMediaCorsOrigin('null', 'http://localhost:5173', false, { secFetchDest: 'video' }),
    null,
  );
  assert.equal(
    resolveStudioMediaCorsOrigin('null', 'http://localhost:5173', false, { secFetchDest: 'font' }),
    '*',
  );

  // Cross-host Origin: studio://styles requesting studio://project font/media -> 403
  const projId = 'p24_cors_proj';
  const projAssets = studioAssetsDir(projId);
  await mkdir(projAssets, { recursive: true });
  await writeFile(path.join(projAssets, 'demo.woff2'), Buffer.from('wOF2-fake-font'));
  const crossStyleFont = await handleStudioRequest({
    url: `studio://project/${projId}/deck/assets/demo.woff2`,
    headers: new Headers({ origin: 'studio://styles' }),
  });
  assert.equal(crossStyleFont.status, 403);

  const sameProjectFont = await handleStudioRequest({
    url: `studio://project/${projId}/deck/assets/demo.woff2`,
    headers: new Headers({ origin: 'studio://project' }),
  });
  assert.equal(sameProjectFont.status, 200);
  assert.equal(sameProjectFont.headers.get('access-control-allow-origin'), 'studio://project');

  await assetsSvc.shutdown();
});

test('P2-5: studio:// enforces 32 MB combined cover/sidecar byte budget and restricts immutable to verified hash/mtime tokens with ETag/304', async () => {
  clearStudioProtocolCaches();
  assert.equal(MAX_COVER_CACHE_TOTAL_BYTES, 32 * 1024 * 1024);

  // 1. 32 MB combined byte cap across coverSlotStateCache + coverHtmlCache
  const chunkPayload = 'A'.repeat(6 * 1024 * 1024); // ~6 MB sidecar -> ~12 MB combined (sidecar + cover HTML) per project
  for (let i = 1; i <= 4; i += 1) {
    const pid = `p25_cap_proj_${i}`;
    const deckPath = studioDeckHtmlPath(pid);
    const deckRoot = path.dirname(deckPath);
    await mkdir(deckRoot, { recursive: true });
    await writeFile(
      deckPath,
      `<!doctype html><html><body><deck-stage><section><h1>Deck ${i}</h1><image-slot id="hero"></image-slot></section></deck-stage></body></html>`,
      'utf8',
    );
    await writeFile(
      path.join(deckRoot, '.image-slots.state.json'),
      JSON.stringify({ hero: { u: `data:image/png;base64,${chunkPayload}` } }),
      'utf8',
    );
    const resp = await handleStudioRequest({
      url: `studio://project/${pid}/deck/cover.html?slide=0`,
      headers: new Headers(),
    });
    assert.equal(resp.status, 200);
    const stats = getStudioProtocolCacheStats();
    assert.ok(
      stats.totalBytes <= MAX_COVER_CACHE_TOTAL_BYTES,
      `cache totalBytes (${stats.totalBytes}) exceeded 32 MB cap after project ${i}`,
    );
  }
  const finalStats = getStudioProtocolCacheStats();
  assert.ok(finalStats.totalBytes > 0 && finalStats.totalBytes <= MAX_COVER_CACHE_TOTAL_BYTES);
  assert.ok(finalStats.htmlEntries + finalStats.sidecarEntries < 8, 'older entries must have been evicted to stay under 32 MB');

  clearStudioProtocolCaches();
  assert.equal(getStudioProtocolCacheStats().totalBytes, 0);

  // 2. Verified hash/mtime token -> immutable; unverified ?v= or mutable project font -> no-cache + ETag + 304
  const pid = 'p25_etag_proj';
  const assetsDir = studioAssetsDir(pid);
  await mkdir(assetsDir, { recursive: true });
  const fontPath = path.join(assetsDir, 'custom.woff2');
  await writeFile(fontPath, Buffer.from('wOF2-version-1'));
  const st1 = await stat(fontPath);

  // Mutable project font without verified token MUST return no-cache (NOT max-age=3600) + ETag
  const f1 = await handleStudioRequest({
    url: `studio://project/${pid}/deck/assets/custom.woff2?v=1`,
    headers: new Headers(),
  });
  assert.equal(f1.status, 200);
  assert.equal(f1.headers.get('cache-control'), 'no-cache');
  const etag1 = f1.headers.get('etag');
  assert.ok(etag1 && etag1.startsWith('"'));

  // Matching If-None-Match returns 304 Not Modified
  const f304 = await handleStudioRequest({
    url: `studio://project/${pid}/deck/assets/custom.woff2?v=1`,
    headers: new Headers({ 'if-none-match': etag1! }),
  });
  assert.equal(f304.status, 304);

  // Verified mtime token grants immutable
  const mtimeToken = String(Math.trunc(st1.mtimeMs));
  const fMtime = await handleStudioRequest({
    url: `studio://project/${pid}/deck/assets/custom.woff2?v=${mtimeToken}`,
    headers: new Headers(),
  });
  assert.equal(fMtime.status, 200);
  assert.equal(fMtime.headers.get('cache-control'), 'public, max-age=31536000, immutable');

  // Verified content hash token grants immutable
  const hash8 = etag1!.replace(/"/g, '').slice(0, 8);
  const fHash = await handleStudioRequest({
    url: `studio://project/${pid}/deck/assets/custom.woff2?v=${hash8}`,
    headers: new Headers(),
  });
  assert.equal(fHash.status, 200);
  assert.equal(fHash.headers.get('cache-control'), 'public, max-age=31536000, immutable');

  // Replacing the file in-place changes ETag and downgrades stale ?v=<oldHash> back to no-cache
  await writeFile(fontPath, Buffer.from('wOF2-version-2-replaced'));
  const f2 = await handleStudioRequest({
    url: `studio://project/${pid}/deck/assets/custom.woff2?v=${hash8}`,
    headers: new Headers({ 'if-none-match': etag1! }),
  });
  assert.equal(f2.status, 200);
  assert.equal(f2.headers.get('cache-control'), 'no-cache');
  assert.notEqual(f2.headers.get('etag'), etag1);
  assert.equal(Buffer.from(await f2.arrayBuffer()).toString('utf8'), 'wOF2-version-2-replaced');

  // Direct unit check on helper functions
  assert.equal(isVerifiedVersionToken('42', { mtimeMs: 1700000000000, size: 100, contentSha256: 'deadbeef12345678' }), false);
  assert.equal(isVerifiedVersionToken('deadbeef', { mtimeMs: 1700000000000, size: 100, contentSha256: 'deadbeef12345678' }), true);
  assert.equal(
    resolveStaticCacheControl('.woff2', new URL('studio://project/p/deck/assets/f.woff2'), {
      isRuntime: false,
      isBuiltinStyle: false,
    }),
    'no-cache',
  );
  assert.equal(
    resolveStaticCacheControl('.woff2', new URL('studio://styles/cobalt-white/f.woff2'), {
      isRuntime: false,
      isBuiltinStyle: true,
    }),
    'public, max-age=3600',
  );
});

// ── P2-8: assets.shutdown() returns Promise<void> awaiting manifest flush ─────

test('P2-8: AssetLibraryService.shutdown() awaits pending debounced vision manifest flush to disk', async () => {
  const localAssetsRoot = await mkdtemp(path.join(tmpRoot, 'assets-shutdown-'));
  const prevAssetsRoot = process.env.ASSET_LIB_TEST_ROOT;
  process.env.ASSET_LIB_TEST_ROOT = localAssetsRoot;
  invalidateAssetManifestCache();

  try {
    const svc = new AssetLibraryService({
      idleSweepDelayMs: 0,
      enableAutoVision: false,
      visionConfigProvider: () => ({ enabled: true, hasTextModel: true, visionEnabled: true, model: 'test-vision' }),
      visionLlmRunner: async () => ({
        displayName: '停机落盘验证图',
        summaryZh: '验证 shutdown 等待 manifest 落盘',
        tags: ['停机落盘'],
        kind: 'photo',
      }),
    });
    await svc.init();
    const { asset } = await svc.ingestBytes({
      name: 'shutdown-flush.png',
      bytes: encodePng(8, 8, Buffer.alloc(8 * 8 * 4, 180)),
      scope: 'global',
    });

    // Simulate a debounced vision metadata update marked dirty (250ms timer has NOT fired yet)
    const rec = svc.getRecord(asset.id)!;
    rec.name = '停机前未落盘名称';
    rec.aiStatus = 'done';
    (svc as unknown as { scheduleVisionManifestFlush: () => void }).scheduleVisionManifestFlush();

    // Immediately call await svc.shutdown() BEFORE the 250ms debounce timer fires
    await svc.shutdown();

    // Reload from a brand-new AssetLibraryService instance -> persisted manifest MUST have the flushed update
    invalidateAssetManifestCache();
    const svc2 = new AssetLibraryService({ idleSweepDelayMs: 0 });
    const reloaded = await svc2.init();
    const persisted = reloaded.assets.find((a) => a.id === asset.id);
    assert.ok(persisted);
    assert.equal(persisted.name, '停机前未落盘名称');
    assert.equal(persisted.aiStatus, 'done');
    await svc2.shutdown();
  } finally {
    if (prevAssetsRoot === undefined) delete process.env.ASSET_LIB_TEST_ROOT;
    else process.env.ASSET_LIB_TEST_ROOT = prevAssetsRoot;
    invalidateAssetManifestCache();
  }
});

// ── P2-13: Packaging scripts strip .map/.d.ts/types/ and scan require.resolve / import() ──

test('P2-13: package-mac.mjs & package-win.mjs strip *.map/*.d.ts/types/ and scan require.resolve + dynamic import()', async () => {
  const importEsm = new Function('u', 'return import(u)') as (u: string) => Promise<unknown>;
  const macPkgMod = (await importEsm(pathToFileURL(path.join(REPO_ROOT, 'scripts/package-mac.mjs')).href)) as {
    MAIN_RUNTIME_DEPS: string[];
    NON_MAC_ONLY_RUNTIME_DEPS: string[];
    findRequiredPackagesInBuildDir: (buildDir: string) => Map<string, Set<string>>;
    verifyMainRuntimeDeps: (buildDir: string, declaredDeps?: string[]) => string[];
    copyRuntimeNodeModuleDir: (srcDir: string, dstDir: string) => void;
    shouldExcludeRuntimeNodeModulesEntry: (name: string, isDir: boolean) => boolean;
  };
  const winPkgMod = (await importEsm(pathToFileURL(path.join(REPO_ROOT, 'scripts/package-win.mjs')).href)) as {
    WIN_RUNTIME_DEPS: string[];
    copyRuntimeNodeModuleDir: (srcDir: string, dstDir: string) => void;
    verifyMainRuntimeDeps: (buildDir: string, declaredDeps?: string[]) => string[];
  };

  // 1. copyRuntimeNodeModuleDir excludes *.map, *.d.ts, *.d.mts, *.d.cts, types/, .DS_Store while preserving runtime files
  const fakePkgSrc = await mkdtemp(path.join(tmpRoot, 'pkg-src-'));
  const fakePkgDst = path.join(tmpRoot, 'pkg-dst');
  await mkdir(path.join(fakePkgSrc, 'dist'), { recursive: true });
  await mkdir(path.join(fakePkgSrc, 'types', 'nested'), { recursive: true });
  await mkdir(path.join(fakePkgSrc, 'ssr', 'types'), { recursive: true });
  await writeFile(path.join(fakePkgSrc, 'package.json'), '{"name":"demo","main":"dist/index.js"}');
  await writeFile(path.join(fakePkgSrc, 'dist', 'index.js'), 'module.exports = 1;');
  await writeFile(path.join(fakePkgSrc, 'dist', 'index.mjs'), 'export default 1;');
  await writeFile(path.join(fakePkgSrc, 'dist', 'index.js.map'), '{"version":3}');
  await writeFile(path.join(fakePkgSrc, 'dist', 'index.d.ts'), 'export declare const x: number;');
  await writeFile(path.join(fakePkgSrc, 'dist', 'index.d.mts'), 'export declare const x: number;');
  await writeFile(path.join(fakePkgSrc, 'dist', 'index.d.cts'), 'export declare const x: number;');
  await writeFile(path.join(fakePkgSrc, 'types', 'index.d.ts'), 'export type A = 1;');
  await writeFile(path.join(fakePkgSrc, 'types', 'nested', 'b.d.ts'), 'export type B = 2;');
  await writeFile(path.join(fakePkgSrc, 'ssr', 'types', 'client.d.ts'), 'export type C = 3;');
  await writeFile(path.join(fakePkgSrc, '.DS_Store'), 'junk');

  macPkgMod.copyRuntimeNodeModuleDir(fakePkgSrc, fakePkgDst);
  assert.equal(existsSync(path.join(fakePkgDst, 'package.json')), true);
  assert.equal(existsSync(path.join(fakePkgDst, 'dist', 'index.js')), true);
  assert.equal(existsSync(path.join(fakePkgDst, 'dist', 'index.mjs')), true);
  assert.equal(existsSync(path.join(fakePkgDst, 'dist', 'index.js.map')), false);
  assert.equal(existsSync(path.join(fakePkgDst, 'dist', 'index.d.ts')), false);
  assert.equal(existsSync(path.join(fakePkgDst, 'dist', 'index.d.mts')), false);
  assert.equal(existsSync(path.join(fakePkgDst, 'dist', 'index.d.cts')), false);
  assert.equal(existsSync(path.join(fakePkgDst, 'types')), false);
  assert.equal(existsSync(path.join(fakePkgDst, 'ssr', 'types')), false);
  assert.equal(existsSync(path.join(fakePkgDst, '.DS_Store')), false);
  assert.equal(typeof winPkgMod.copyRuntimeNodeModuleDir, 'function');

  // 2. findRequiredPackagesInBuildDir matches require(), require.resolve(), and dynamic import(), while ignoring ObjC.import()
  const fakeBuild = await mkdtemp(path.join(tmpRoot, 'pkg-build-'));
  await mkdir(path.join(fakeBuild, 'renderer'), { recursive: true });
  await writeFile(
    path.join(fakeBuild, 'main.js'),
    [
      `const p = require('parse5');`,
      `const pdfPkg = require.resolve('pdfjs-dist/package.json');`,
      `const dyn = import('echarts/core');`,
      `const scoped = import("@scope/dynamic-pkg/sub");`,
      `const jxa = 'ObjC.import("CoreGraphics"); ObjC.import("AppKit");';`,
      `const propCall = helper.import("not-a-package");`,
      `const local = import('./local-mod');`,
      `const builtin = require.resolve('node:fs');`,
    ].join('\n'),
    'utf8',
  );
  await writeFile(path.join(fakeBuild, 'renderer', 'ignored.js'), `import('react');`, 'utf8');
  await writeFile(path.join(fakeBuild, 'sample.test.js'), `require.resolve('test-only-pkg');`, 'utf8');

  const found = macPkgMod.findRequiredPackagesInBuildDir(fakeBuild);
  assert.deepEqual([...found.keys()].sort(), ['@scope/dynamic-pkg', 'echarts', 'parse5', 'pdfjs-dist']);
  assert.throws(
    () => macPkgMod.verifyMainRuntimeDeps(fakeBuild, ['parse5', 'echarts']),
    /pdfjs-dist.*@scope\/dynamic-pkg|@scope\/dynamic-pkg.*pdfjs-dist/,
  );
  assert.deepEqual(
    winPkgMod.verifyMainRuntimeDeps(fakeBuild, ['parse5', 'echarts', 'pdfjs-dist', '@scope/dynamic-pkg']),
    ['@scope/dynamic-pkg', 'echarts', 'parse5', 'pdfjs-dist'],
  );

  // Also verify against real build/ if present
  const realBuildDir = path.join(REPO_ROOT, 'build');
  if (existsSync(path.join(realBuildDir, 'main.js'))) {
    const macFound = macPkgMod.verifyMainRuntimeDeps(realBuildDir, macPkgMod.MAIN_RUNTIME_DEPS);
    assert.ok(macFound.includes('pdfjs-dist'), 'real build/ scan must detect require.resolve("pdfjs-dist/package.json")');
    assert.ok(macFound.includes('echarts'));
    assert.ok(macFound.includes('jszip'));
    assert.ok(macFound.includes('parse5'));
    const winFound = winPkgMod.verifyMainRuntimeDeps(realBuildDir, winPkgMod.WIN_RUNTIME_DEPS);
    assert.deepEqual(winFound, macFound);
  }
});

// ── P1-1, P1-7, P2-5, P2-8: End-to-end electron/main.ts integration tests ────

test('P1-1 / P1-7 / P2-5 / P2-8: main.ts hud:get-status IPC, isLoadingMainFrame guard, parallel boot + transitive waitForStoreInit, qa.toggle, protocol cache invalidation, and awaited assets.shutdown()', async () => {
  const localTmp = await mkdtemp(path.join(tmpRoot, 'main-review-fixes-'));
  const prevRoots = {
    SETTINGS_TEST_ROOT: process.env.SETTINGS_TEST_ROOT,
    DECK_TEST_ROOT: process.env.DECK_TEST_ROOT,
    STUDIO_TEST_ROOT: process.env.STUDIO_TEST_ROOT,
    WIKI_TEST_ROOT: process.env.WIKI_TEST_ROOT,
    MEETING_TEST_ROOT: process.env.MEETING_TEST_ROOT,
    ASSET_LIB_TEST_ROOT: process.env.ASSET_LIB_TEST_ROOT,
  };
  process.env.SETTINGS_TEST_ROOT = path.join(localTmp, 'settings');
  process.env.DECK_TEST_ROOT = path.join(localTmp, 'decks');
  process.env.STUDIO_TEST_ROOT = path.join(localTmp, 'studio');
  process.env.WIKI_TEST_ROOT = path.join(localTmp, 'wiki');
  process.env.MEETING_TEST_ROOT = path.join(localTmp, 'meetings');
  process.env.ASSET_LIB_TEST_ROOT = path.join(localTmp, 'assets');
  await Promise.all(
    [
      process.env.SETTINGS_TEST_ROOT,
      process.env.DECK_TEST_ROOT,
      process.env.STUDIO_TEST_ROOT,
      process.env.WIKI_TEST_ROOT,
      process.env.MEETING_TEST_ROOT,
      process.env.ASSET_LIB_TEST_ROOT,
    ].map((d) => mkdir(d, { recursive: true })),
  );

  const displays = [
    {
      id: 1,
      internal: true,
      label: 'Built-in',
      scaleFactor: 2,
      bounds: { x: 0, y: 0, width: 1440, height: 900 },
      workArea: { x: 0, y: 25, width: 1440, height: 875 },
    },
  ];

  // Controllable startup init gates
  let studioInitStarted = false;
  let wikiInitStarted = false;
  let meetingInitStarted = false;
  let assetsInitStarted = false;
  let resolveStudioInit!: () => void;
  let resolveWikiInit!: () => void;
  let resolveMeetingInit!: () => void;
  let resolveAssetsInit!: () => void;
  const studioInitGate = new Promise<void>((r) => { resolveStudioInit = r; });
  const wikiInitGate = new Promise<void>((r) => { resolveWikiInit = r; });
  const meetingInitGate = new Promise<void>((r) => { resolveMeetingInit = r; });
  const assetsInitGate = new Promise<void>((r) => { resolveAssetsInit = r; });

  let resolveAssetsShutdown!: () => void;
  const assetsShutdownGate = new Promise<void>((r) => { resolveAssetsShutdown = r; });
  let assetsShutdownCalls = 0;
  let meetingToggleCalls = 0;
  let clearProtoCacheCalls = 0;
  let quitCalls = 0;

  const appEmitter = new EventEmitter();
  const screenEmitter = new EventEmitter();
  const ipcHandlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  const shortcutCallbacks = new Map<string, () => void>();

  class LoadingAwareWindow extends EventEmitter {
    static getFocusedWindow() {
      return null;
    }
    static getAllWindows() {
      return createdWindows;
    }
    pageName = '';
    loadingMainFrame = true;
    destroyed = false;
    visible = false;
    showInactiveCalls = 0;
    sent: Array<{ channel: string; payload: unknown }> = [];
    bounds = { x: 0, y: 0, width: 800, height: 600 };
    webContents: EventEmitter & {
      send: (ch: string, payload: unknown) => void;
      isDestroyed: () => boolean;
      isLoadingMainFrame: () => boolean;
      getURL: () => string;
      mainFrame: { parent: null; url: string };
      setWindowOpenHandler: () => void;
      focus: () => void;
    };

    constructor() {
      super();
      const self = this;
      this.webContents = Object.assign(new EventEmitter(), {
        send: (ch: string, payload: unknown) => {
          self.sent.push({ channel: ch, payload });
        },
        isDestroyed: () => self.destroyed,
        isLoadingMainFrame: () => self.loadingMainFrame,
        getURL: () => self.webContents.mainFrame.url,
        mainFrame: { parent: null, url: '' },
        setWindowOpenHandler: () => {},
        focus: () => {},
      });
      createdWindows.push(this);
    }
    isDestroyed() { return this.destroyed; }
    isVisible() { return this.visible; }
    isMinimized() { return false; }
    isMaximized() { return false; }
    isFullScreen() { return false; }
    getNormalBounds() { return this.bounds; }
    getBounds() { return this.bounds; }
    getPosition(): [number, number] { return [this.bounds.x, this.bounds.y]; }
    setPosition(x: number, y: number) { this.bounds = { ...this.bounds, x, y }; }
    setContentProtection() {}
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setIgnoreMouseEvents() {}
    setBounds(b: Electron.Rectangle) { this.bounds = { ...b }; }
    show() { this.visible = true; }
    showInactive() {
      this.showInactiveCalls += 1;
      this.visible = true;
    }
    hide() { this.visible = false; }
    focus() {}
    moveTop() {}
    destroy() {
      this.destroyed = true;
      this.visible = false;
      this.emit('closed');
    }
    close() { this.destroy(); }
  }

  const createdWindows: LoadingAwareWindow[] = [];
  const fakeScreen = Object.assign(screenEmitter, {
    getAllDisplays: () => displays,
    getPrimaryDisplay: () => displays[0],
    getDisplayNearestPoint: () => displays[0],
    getDisplayMatching: () => displays[0],
    getCursorScreenPoint: () => ({ x: 100, y: 100 }),
  });
  const mockSession = {
    setPermissionCheckHandler: () => {},
    setPermissionRequestHandler: () => {},
    on: () => {},
    protocol: { handle: () => {} },
    webRequest: { onBeforeRequest: () => {} },
  };

  const origUnhandled = new Set(process.listeners('unhandledRejection'));
  const origUncaught = new Set(process.listeners('uncaughtException'));
  const modAny = Module as unknown as { _load: (req: string, parent: unknown, isMain: boolean) => unknown };
  const origLoad = modAny._load;
  const mainPath = require.resolve('./main');
  const prevMain = require.cache[mainPath];
  delete require.cache[mainPath];

  modAny._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === 'electron') {
      return {
        app: Object.assign(appEmitter, {
          isPackaged: false,
          isReady: () => true,
          whenReady: () => Promise.resolve(),
          getPath: () => localTmp,
          setName: () => {},
          setPath: () => {},
          setAppUserModelId: () => {},
          requestSingleInstanceLock: () => true,
          quit: () => { quitCalls += 1; },
          exit: () => {},
        }),
        BrowserWindow: LoadingAwareWindow,
        clipboard: { writeText: () => {} },
        dialog: {
          showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
          showSaveDialog: async () => ({ canceled: true }),
        },
        globalShortcut: {
          register: (acc: string, cb: () => void) => {
            shortcutCallbacks.set(acc, cb);
            return true;
          },
          unregisterAll: () => {
            shortcutCallbacks.clear();
          },
        },
        ipcMain: {
          handle: (ch: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
            ipcHandlers.set(ch, fn);
          },
          on: () => {},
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
        loadPage: async (win: LoadingAwareWindow, page: string) => {
          win.pageName = page;
          win.webContents.mainFrame.url = pathToFileURL(path.join(__dirname, 'renderer', `${page}.html`)).href;
        },
      };
    }
    if (request === './displays') {
      const actual = origLoad.call(this, request, parent, isMain) as typeof import('./displays');
      return {
        ...actual,
        findInternalDisplay: () => displays[0],
        probeDisplayTopology: async () => ({
          probeStatus: 'ok' as const,
          displays: displays.map((d) => ({ ...d, primary: true, isMirrored: false, mirrorCount: 1 })),
          mirroredDisplayIds: [],
          safeDisplayIds: [1],
          fingerprint: 'fp-1',
        }),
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
    if (request === './studio-protocol') {
      const actual = origLoad.call(this, request, parent, isMain) as typeof import('./studio-protocol');
      return {
        ...actual,
        installStudioProtocolHandler: () => {},
        clearStudioProtocolCaches: () => {
          clearProtoCacheCalls += 1;
          actual.clearStudioProtocolCaches();
        },
      };
    }
    if (request === './meeting-media') {
      const actual = origLoad.call(this, request, parent, isMain) as typeof import('./meeting-media');
      return { ...actual, installMeetingMediaProtocolHandler: () => {} };
    }
    if (request === './studio-service') {
      const actual = origLoad.call(this, request, parent, isMain) as typeof import('./studio-service');
      return {
        ...actual,
        StudioService: class extends actual.StudioService {
          override async init() {
            studioInitStarted = true;
            await studioInitGate;
          }
          override async deleteProject(_id: string) {}
          override async deleteCustomStyle() {
            return true;
          }
        },
      };
    }
    if (request === './wiki-service') {
      const actual = origLoad.call(this, request, parent, isMain) as typeof import('./wiki-service');
      return {
        ...actual,
        WikiService: class extends actual.WikiService {
          override async init() {
            wikiInitStarted = true;
            await wikiInitGate;
          }
        },
      };
    }
    if (request === './meeting-service') {
      const actual = origLoad.call(this, request, parent, isMain) as typeof import('./meeting-service');
      return {
        ...actual,
        MeetingService: class extends actual.MeetingService {
          override async init() {
            meetingInitStarted = true;
            await meetingInitGate;
          }
          override async toggleRecording() {
            meetingToggleCalls += 1;
            return this.state();
          }
          override async stopRecording() {
            return null;
          }
        },
      };
    }
    if (request === './asset-service') {
      const actual = origLoad.call(this, request, parent, isMain) as typeof import('./asset-service');
      return {
        ...actual,
        AssetLibraryService: class extends actual.AssetLibraryService {
          override async init() {
            assetsInitStarted = true;
            await assetsInitGate;
            return this.getAssetsState();
          }
          override async shutdown() {
            assetsShutdownCalls += 1;
            await assetsShutdownGate;
            await super.shutdown();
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

  try {
    require('./main');

    const deadline = Date.now() + 3000;
    while (!createdWindows.some((w) => w.pageName === 'prep') && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await new Promise((r) => setTimeout(r, 25));

    // ── P1-7 (1): wiki.init() & meeting.init() start in parallel with studio.init() ──
    assert.equal(studioInitStarted, true);
    assert.equal(wikiInitStarted, true, 'wiki.init() must start in parallel without waiting on studio.init()');
    assert.equal(meetingInitStarted, true, 'meeting.init() must start in parallel without waiting on studio.init()');
    assert.equal(assetsInitStarted, true);

    const prepWin = createdWindows.find((w) => w.pageName === 'prep')!;
    const makeEvent = (win: LoadingAwareWindow) => ({
      sender: win.webContents,
      senderFrame: win.webContents.mainFrame,
    });

    // ── P1-7 (2): cross-store prep:* waits on studio+wiki, while prep:get-state is immediate ──
    let prepGetStateDone = false;
    await Promise.resolve(ipcHandlers.get('prep:get-state')!(makeEvent(prepWin)));
    prepGetStateDone = true;
    assert.equal(prepGetStateDone, true);

    let prepSetWikiDone = false;
    const prepSetWikiPromise = Promise.resolve(ipcHandlers.get('prep:set-wiki')!(makeEvent(prepWin), null)).then(
      () => {
        prepSetWikiDone = true;
      },
    );

    // ── P1-7 (3): studio:* waits on studio + wiki + assets (even after studioInit resolves!) ──
    let studioGetStateDone = false;
    const studioGetStatePromise = Promise.resolve(ipcHandlers.get('studio:get-state')!(makeEvent(prepWin))).then(
      () => {
        studioGetStateDone = true;
      },
    );

    // ── P1-7 (4): qa.toggle global shortcut awaits meetingInitReady ──
    const { shortcutBindings } = require('./settings') as typeof import('./settings');
    const { toPlatformAccelerator } = require('./shortcuts') as typeof import('./shortcuts');
    const qaBinding = shortcutBindings()['qa.toggle'];
    assert.ok(qaBinding, 'qa.toggle binding must be configured');
    const qaAccel = toPlatformAccelerator(qaBinding);
    const qaCb = shortcutCallbacks.get(qaAccel);
    assert.ok(qaCb, 'qa.toggle shortcut must be registered');
    qaCb!();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(meetingToggleCalls, 0, 'qa.toggle must wait on meetingInitReady before toggleRecording()');

    // Release studioInit ONLY -> studio:get-state and prep:set-wiki MUST still wait on wiki/assets
    resolveStudioInit();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(prepSetWikiDone, false, 'prep:set-wiki must still wait for wikiInitReady');
    assert.equal(studioGetStateDone, false, 'studio:get-state must still wait for wikiInitReady and assetsInitReady');

    // Release wikiInit -> prep:set-wiki unblocks, studio:get-state still waits for assetsInitReady
    resolveWikiInit();
    await prepSetWikiPromise;
    assert.equal(prepSetWikiDone, true);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(studioGetStateDone, false, 'studio:get-state must still wait for assetsInitReady');

    // Release assetsInit -> studio:get-state unblocks
    resolveAssetsInit();
    await studioGetStatePromise;
    assert.equal(studioGetStateDone, true);

    // Release meetingInit -> qa.toggle fires meeting.toggleRecording()
    resolveMeetingInit();
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(meetingToggleCalls, 1, 'qa.toggle must invoke toggleRecording() once meetingInitReady settles');

    // ── P1-1: applyVisibility guards showInactive() while isLoadingMainFrame() === true + hud:get-status IPC ──
    await ipcHandlers.get('live:set-hud-hidden')!(makeEvent(prepWin), false);
    await ipcHandlers.get('live:collapse-mini')!(makeEvent(prepWin));
    const hudWin = createdWindows.find((w) => w.pageName === 'hud')!;
    const miniWin = createdWindows.find((w) => w.pageName === 'mini')!;
    assert.ok(hudWin && miniWin);

    // Both windows are still loading main frame -> showInactive() MUST NOT have been called yet
    assert.equal(hudWin.showInactiveCalls, 0, 'applyVisibility must not showInactive cardsHud while loading main frame');
    assert.equal(miniWin.showInactiveCalls, 0, 'applyVisibility must not showInactive miniWindow while loading main frame');
    assert.equal(hudWin.visible, false);
    assert.equal(miniWin.visible, false);

    // Normal ready-to-show after main frame finishes loading reveals cardsHud cleanly
    hudWin.loadingMainFrame = false;
    hudWin.emit('ready-to-show');
    assert.equal(hudWin.showInactiveCalls, 1);
    assert.equal(hudWin.visible, true);

    // Edge case: ready-to-show fires while main frame is still loading, then did-finish-load finishes -> reveals miniWindow
    miniWin.emit('ready-to-show');
    assert.equal(miniWin.showInactiveCalls, 0);
    miniWin.loadingMainFrame = false;
    miniWin.webContents.emit('did-finish-load');
    assert.equal(miniWin.showInactiveCalls, 1);
    assert.equal(miniWin.visible, true);

    // hud:get-status IPC contract: allowed for hudWin, rejected for prepWin & miniWin
    const hudGetStatus = ipcHandlers.get('hud:get-status');
    assert.ok(hudGetStatus, 'hud:get-status IPC handler must be registered');
    const status = (await hudGetStatus!(makeEvent(hudWin))) as { mode: string; stealth: boolean };
    assert.equal(typeof status.mode, 'string');
    assert.equal(typeof status.stealth, 'boolean');
    assert.throws(() => hudGetStatus!(makeEvent(prepWin)), /Unauthorized IPC sender/);
    assert.throws(() => hudGetStatus!(makeEvent(miniWin)), /Unauthorized IPC sender/);

    // Verify preload.ts exposes exact `getHudStatus: invoke('hud:get-status')` contract
    const preloadSrc = await readFile(path.join(REPO_ROOT, 'electron/preload.ts'), 'utf8');
    assert.match(preloadSrc, /getHudStatus:\s*invoke\('hud:get-status'\)/);

    // ── P2-5: clearStudioProtocolCaches() wired to project delete, style delete, and data:clear-storage ──
    const beforeDeleteProj = clearProtoCacheCalls;
    await ipcHandlers.get('studio:delete-project')!(makeEvent(prepWin), 'proj-x');
    assert.ok(clearProtoCacheCalls > beforeDeleteProj, 'studio:delete-project must clear studio protocol caches');

    const beforeDeleteStyle = clearProtoCacheCalls;
    await ipcHandlers.get('studio:delete-custom-style')!(makeEvent(prepWin), 'custom-x');
    assert.ok(clearProtoCacheCalls > beforeDeleteStyle, 'studio:delete-custom-style must clear studio protocol caches');

    const beforeClearStorage = clearProtoCacheCalls;
    await ipcHandlers.get('data:clear-storage')!(makeEvent(prepWin), 'appCache');
    assert.ok(clearProtoCacheCalls > beforeClearStorage, 'data:clear-storage must clear studio protocol caches');

    // ── P2-8: before-quit awaits assets.shutdown() inside Promise.allSettled before calling app.quit() ──
    let prevented = false;
    appEmitter.emit('before-quit', { preventDefault: () => { prevented = true; } });
    assert.equal(prevented, true);
    assert.equal(assetsShutdownCalls, 1);
    await new Promise((r) => setTimeout(r, 35));
    assert.equal(quitCalls, 0, 'app.quit() must wait for assets.shutdown() to finish flushing manifest');

    resolveAssetsShutdown();
    await new Promise((r) => setTimeout(r, 35));
    assert.equal(quitCalls, 1, 'app.quit() should proceed once assets.shutdown() settles');
    appEmitter.emit('will-quit');
  } finally {
    // Ensure gates never dangle if an assertion threw early
    resolveStudioInit();
    resolveWikiInit();
    resolveMeetingInit();
    resolveAssetsInit();
    resolveAssetsShutdown();
    modAny._load = origLoad;
    if (prevMain) require.cache[mainPath] = prevMain;
    else delete require.cache[mainPath];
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
    await rm(localTmp, { recursive: true, force: true });
  }
});
