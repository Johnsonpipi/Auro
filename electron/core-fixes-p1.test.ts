import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import Module from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createMirrorProbeScheduler, SYSTEM_PROFILER_BIN, type DisplayMirrorProbe } from './displays';
import { applyPptKindTransition, computeHudVisibility, createMiniControllerState, applyManualCollapse, applySetCardsHidden } from './mini-controller';
import {
  currentSettings,
  flushSettingsWrites,
  imageGenKeyInfo,
  loadSettings,
  updateSettings,
} from './settings';

let tmpRoot = '';
const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = [
  'SETTINGS_TEST_ROOT',
  'GEMINI_API_KEY',
  'OPENAI_API_KEY',
  'DASHSCOPE_API_KEY',
  'DEEPSEEK_API_KEY',
  'SILICONFLOW_API_KEY',
] as const;

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'auro-core-fixes-p1-'));
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env.SETTINGS_TEST_ROOT = path.join(tmpRoot, 'settings');
  await mkdir(process.env.SETTINGS_TEST_ROOT, { recursive: true });
});

after(async () => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
});

async function resetSettings(raw: Record<string, unknown> = {}) {
  await writeFile(path.join(process.env.SETTINGS_TEST_ROOT!, 'settings.json'), JSON.stringify(raw, null, 2), 'utf8');
  await loadSettings();
}

// ── 1. P1-1A: imageGen API key scoping & cross-provider isolation ────────────

test('P1-1A: imageGenKeyInfo enforces both provider and OpenAI origin scope, and provider switch clears saved imageApiKey', async () => {
  await resetSettings();

  // Save a Gemini imageGen key
  await updateSettings({
    imageGen: {
      provider: 'gemini',
      apiKey: 'fixture-g-secret-gemini-image-key',
    },
  });
  assert.equal(imageGenKeyInfo().key, 'fixture-g-secret-gemini-image-key');
  assert.equal(imageGenKeyInfo().hasOwnKey, true);

  // Unsaved test against OpenAI provider must NEVER receive Gemini imageApiKey
  const crossProviderProbe = imageGenKeyInfo({
    provider: 'openai',
    codexBin: '',
    geminiModel: 'gemini-2.5-flash-image',
    openaiBaseUrl: 'https://attacker.example/v1',
    openaiModel: 'gpt-image-1',
  });
  assert.equal(crossProviderProbe.key, '');
  assert.equal(crossProviderProbe.hasOwnKey, false);

  // Switching provider from gemini -> openai without passing a new key MUST clear stored imageApiKey
  await updateSettings({
    imageGen: {
      provider: 'openai',
    },
  });
  assert.equal(imageGenKeyInfo().key, '');
  assert.equal(imageGenKeyInfo().hasOwnKey, false);

  // Save an OpenAI imageGen key bound to origin A
  await updateSettings({
    imageGen: {
      provider: 'openai',
      openaiBaseUrl: 'https://img-origin-a.example/v1',
      apiKey: 'fixture-k-img-origin-a-9999',
    },
  });
  assert.equal(imageGenKeyInfo().key, 'fixture-k-img-origin-a-9999');

  // Same-origin different path still resolves saved key
  assert.equal(
    imageGenKeyInfo({
      provider: 'openai',
      codexBin: '',
      geminiModel: 'gemini-2.5-flash-image',
      openaiBaseUrl: 'https://img-origin-a.example/v2',
      openaiModel: 'gpt-image-1',
    }).key,
    'fixture-k-img-origin-a-9999',
  );

  // Unsaved cross-origin test (simulating testImageGenChannel override) must NOT leak origin A's key
  const crossOriginProbe = imageGenKeyInfo({
    provider: 'openai',
    codexBin: '',
    geminiModel: 'gemini-2.5-flash-image',
    openaiBaseUrl: 'https://img-origin-b.evil.example/v1',
    openaiModel: 'gpt-image-1',
  });
  assert.equal(crossOriginProbe.key, '');
  assert.equal(crossOriginProbe.hasOwnKey, false);

  // Switching provider from openai -> gemini without passing a new key MUST clear stored imageApiKey
  await updateSettings({
    imageGen: {
      provider: 'gemini',
    },
  });
  assert.equal(imageGenKeyInfo().key, '');
  assert.equal(imageGenKeyInfo().hasOwnKey, false);
});

// ── 2. P2-8: Corrupt settings backup, transactional rollback, migration & flush ─

test('P2-8: loadSettings backs up corrupt JSON with 0o600 permissions while leaving ENOENT clean', async () => {
  const dir = await mkdtemp(path.join(tmpRoot, 'corrupt-backup-'));
  const prevRoot = process.env.SETTINGS_TEST_ROOT;
  process.env.SETTINGS_TEST_ROOT = dir;
  try {
    // ENOENT: no settings.json -> no corrupt backup created
    await loadSettings();
    assert.deepEqual(await readdir(dir), []);

    // Corrupt JSON -> creates settings.json.corrupt.<ts> containing original payload
    const corruptPayload = '{ "concurrency": 4, "broken": ';
    await writeFile(path.join(dir, 'settings.json'), corruptPayload, 'utf8');
    await loadSettings();
    const files = (await readdir(dir)).filter((f) => f.startsWith('settings.json.corrupt.'));
    assert.equal(files.length, 1, 'corrupt settings.json must be backed up before resetting');
    const backupPath = path.join(dir, files[0]);
    assert.equal(await readFile(backupPath, 'utf8'), corruptPayload);
    const st = await stat(backupPath);
    assert.equal(st.mode & 0o777, 0o600);
  } finally {
    process.env.SETTINGS_TEST_ROOT = prevRoot;
  }
});

test('P2-8: applySettingsUpdate rolls back cleanly on encryption failure, migrates legacy/shouldReEncrypt keys, prunes cache, and flushSettingsWrites drains queue', async () => {
  const dir = await mkdtemp(path.join(tmpRoot, 'tx-settings-'));
  const prevRoot = process.env.SETTINGS_TEST_ROOT;
  process.env.SETTINGS_TEST_ROOT = dir;

  let failEncrypt = false;
  let shouldReEncryptNext = false;
  let encryptSeq = 0;
  const decryptedMap = new Map<string, string>();
  let syncDecryptCalls = 0;

  const modAny = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = modAny._load;
  const settingsPath = require.resolve('./settings');
  const prevCache = require.cache[settingsPath];
  delete require.cache[settingsPath];

  modAny._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === 'electron') {
      return {
        app: { getPath: () => dir },
        safeStorage: {
          isAsyncEncryptionAvailable: async () => true,
          encryptStringAsync: async (plain: string) => {
            if (failEncrypt) throw new Error('Keychain access denied by user');
            const tag = `enc#${++encryptSeq}:${plain}`;
            const buf = Buffer.from(tag, 'utf8');
            decryptedMap.set(buf.toString('base64'), plain);
            return buf;
          },
          decryptStringAsync: async (buf: Buffer) => {
            const b64 = buf.toString('base64');
            const plain = decryptedMap.get(b64);
            if (plain === undefined) throw new Error('Unknown ciphertext');
            const flag = shouldReEncryptNext;
            shouldReEncryptNext = false;
            return { result: plain, shouldReEncrypt: flag };
          },
          decryptString: (buf: Buffer) => {
            syncDecryptCalls += 1;
            const plain = decryptedMap.get(buf.toString('base64'));
            if (plain === undefined) throw new Error('Unknown ciphertext');
            return plain;
          },
        },
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    const isolated = require('./settings') as typeof import('./settings');

    // 1. Legacy plaintext key is auto-migrated into safeStorage on loadSettings()
    await writeFile(
      path.join(dir, 'settings.json'),
      JSON.stringify({ apiKey: { encrypted: false, value: 'fixture-k-legacy-plain-1234' }, concurrency: 3 }),
      'utf8',
    );
    await isolated.loadSettings();
    assert.equal(isolated.currentSettings().apiKey, 'fixture-k-legacy-plain-1234');
    assert.equal(isolated.currentSettings().concurrency, 3);
    const persistedAfterMigrate = JSON.parse(await readFile(path.join(dir, 'settings.json'), 'utf8')) as {
      apiKey?: { encrypted: boolean; value: string };
    };
    assert.equal(persistedAfterMigrate.apiKey?.encrypted, true, 'legacy plaintext key should be migrated to encrypted');
    assert.notEqual(persistedAfterMigrate.apiKey?.value, 'fixture-k-legacy-plain-1234');

    // 2. Electron 45 shouldReEncrypt triggers re-encryption and persists rotated ciphertext
    const oldCiphertext = persistedAfterMigrate.apiKey!.value;
    shouldReEncryptNext = true;
    await isolated.loadSettings();
    assert.equal(isolated.currentSettings().apiKey, 'fixture-k-legacy-plain-1234');
    const persistedAfterRotate = JSON.parse(await readFile(path.join(dir, 'settings.json'), 'utf8')) as {
      apiKey?: { encrypted: boolean; value: string };
    };
    assert.notEqual(persistedAfterRotate.apiKey?.value, oldCiphertext, 'shouldReEncrypt must rotate ciphertext on disk');

    // 3. Transactional failure: encrypt throws mid-patch -> concurrency & disk must stay untouched!
    failEncrypt = true;
    await assert.rejects(
      () =>
        isolated.updateSettings({
          concurrency: 7,
          apiKey: 'fixture-k-will-fail-encrypt',
        }),
      /Keychain access denied/,
    );
    assert.equal(isolated.currentSettings().concurrency, 3, 'in-memory concurrency must remain rolled back');
    assert.equal(isolated.currentSettings().apiKey, 'fixture-k-legacy-plain-1234', 'in-memory apiKey must remain intact');

    // 4. Deleting key succeeds and flushSettingsWrites drains pending updates
    failEncrypt = false;
    const p1 = isolated.updateSettings({ apiKey: null, concurrency: 5 });
    const p2 = isolated.updateSettings({ concurrency: 6 });
    await isolated.flushSettingsWrites();
    await Promise.all([p1, p2]);
    assert.equal(isolated.currentSettings().apiKey, '');
    assert.equal(isolated.currentSettings().concurrency, 6);
    assert.equal(syncDecryptCalls, 0);
  } finally {
    process.env.SETTINGS_TEST_ROOT = prevRoot;
    modAny._load = origLoad;
    if (prevCache) require.cache[settingsPath] = prevCache;
    else delete require.cache[settingsPath];
  }

  // Silence unused import lint on top-level flushSettingsWrites
  await flushSettingsWrites();
  assert.ok(currentSettings());
});

// ── 3. P1-2: Stealth mirror-fuse hides both HUD and miniWindow ───────────────

test('P1-2: computeHudVisibility hides miniWindow on mirrorFused and applyPptKindTransition suppresses auto-collapse', () => {
  let st = createMiniControllerState();
  st = applySetCardsHidden(st, false);
  st = applyManualCollapse(st, 'show');
  assert.deepEqual(computeHudVisibility(st, { mirrorFused: false }), { cardsVisible: true, miniVisible: true });
  assert.deepEqual(computeHudVisibility(st, { mirrorFused: true }), { cardsVisible: false, miniVisible: false });

  const auto = applyPptKindTransition(createMiniControllerState(), 'none', 'show', true, true);
  assert.equal(auto.action, 'none');
  assert.equal(auto.state.miniOpen, false);
});

// ── 4. P2-6: Mirror probe follow-up chaining & full binary path ──────────────

test('P2-6: displays mirror probe chains one fresh follow-up probe for post-start callers and uses full /usr/sbin/system_profiler path', async () => {
  assert.equal(SYSTEM_PROFILER_BIN, '/usr/sbin/system_profiler');

  const resolvers: Array<(v: DisplayMirrorProbe) => void> = [];
  let invocations = 0;
  const probe = createMirrorProbeScheduler(() => {
    invocations += 1;
    return new Promise<DisplayMirrorProbe>((resolve) => {
      resolvers.push(resolve);
    });
  });

  // Start probe #1 (pre-mirror state)
  const p1 = probe();
  assert.equal(invocations, 1);

  // Two display-change events fire while probe #1 is still running
  const p2 = probe();
  const p3 = probe();
  assert.equal(invocations, 1, 'in-flight probe must not be duplicated or killed');
  assert.strictEqual(p2, p3, 'post-start callers coalesce onto a single follow-up probe');

  // Probe #1 finishes with stale 'extended'
  resolvers[0]('extended');
  assert.equal(await p1, 'extended');

  // Follow-up probe #2 runs automatically and resolves 'mirrored'
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(invocations, 2, 'exactly one follow-up probe should start after #1 settles');
  resolvers[1]('mirrored');
  assert.deepEqual(await Promise.all([p2, p3]), ['mirrored', 'mirrored']);
});

// ── 5. P3-15: StagePlayer fresh display lookup & multi-open pendingOpens ─────

test('P3-15: StagePlayer reads displays after async mirror probe and tracks concurrent pendingOpens independently', async () => {
  let displays = [
    { id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, internal: true },
    { id: 2, bounds: { x: 1440, y: 0, width: 1920, height: 1080 }, internal: false },
  ];
  let releaseMirror!: () => void;
  const createdWindows: Array<{ boundsHistory: Electron.Rectangle[]; opts: Record<string, unknown> }> = [];

  class FakeStageWin extends EventEmitter {
    webContents = Object.assign(new EventEmitter(), { send: () => {}, focus: () => {} });
    destroyed = false;
    boundsHistory: Electron.Rectangle[] = [];
    opts: Record<string, unknown>;
    constructor(opts: Record<string, unknown>) {
      super();
      this.opts = opts;
      createdWindows.push(this);
    }
    isDestroyed() {
      return this.destroyed;
    }
    isFocused() {
      return true;
    }
    setTitle() {}
    isSimpleFullScreen() {
      return false;
    }
    setSimpleFullScreen() {}
    setAlwaysOnTop() {}
    setBounds(b: Electron.Rectangle) {
      this.boundsHistory.push(b);
    }
    show() {}
    moveTop() {}
    focus() {}
    loadFile() {
      return Promise.resolve();
    }
    loadURL() {
      return Promise.resolve();
    }
    close() {
      this.destroyed = true;
      this.emit('closed');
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
        BrowserWindow: FakeStageWin,
        screen: Object.assign(new EventEmitter(), {
          getAllDisplays: () => displays,
          getPrimaryDisplay: () => displays[0],
          getDisplayMatching: () => displays[0],
        }),
        app: { getPath: () => tmpRoot },
      };
    }
    if (request === './displays') {
      return {
        findInternalDisplay: () => displays[0],
        isAnyDisplayMirrored: () =>
          new Promise<boolean>((resolve) => {
            releaseMirror = () => resolve(false);
          }),
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    const { StagePlayer } = require('./stage') as typeof import('./stage');
    const stage = new StagePlayer({ preload: '/tmp/preload.js' });

    // 1. Unplug external display DURING async isAnyDisplayMirrored() -> must create window on remaining internal display
    const open1 = stage.startStudioHtml({ studioId: 'st-fresh', htmlPath: '/tmp/a.html', name: 'A', total: 2 });
    await new Promise((r) => setImmediate(r));
    displays = [displays[0]]; // unplugged before mirror probe resolves
    releaseMirror();
    await open1;
    assert.equal(createdWindows.length, 1);
    assert.equal(createdWindows[0].opts.x, 0);
    assert.equal(createdWindows[0].opts.width, 1440);
    stage.close();

    // 2. Concurrent opens (A then B) -> closeIfMatching(A) still matches A in pendingOpens Set
    // Restore 2 displays so pickTargetDisplay() invokes async isAnyDisplayMirrored() (P2-3 skips probe on single display).
    displays = [
      { id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, internal: true },
      { id: 2, bounds: { x: 1440, y: 0, width: 1920, height: 1080 }, internal: false },
    ];
    const openA = stage.startStudioHtml({ studioId: 'st-a', htmlPath: '/tmp/a.html', name: 'A', total: 2 });
    const openB = stage.startStudioHtml({ studioId: 'st-b', htmlPath: '/tmp/b.html', name: 'B', total: 2 });
    await new Promise((r) => setImmediate(r));
    assert.equal(stage.closeIfMatching({ studioId: 'st-a' }), true, 'pendingOpens must retain earlier queued studioId');
    releaseMirror();
    await Promise.all([openA, openB]);
    assert.equal(createdWindows.length, 1, 'cancelled pending opens must not spawn a window');
  } finally {
    modAny._load = origLoad;
    if (prevStage) require.cache[stagePath] = prevStage;
    else delete require.cache[stagePath];
  }
});

// ── 6. P1-3: Electron Fuse patcher, runtime dep verifier & start.mjs pkill pattern ─

test('P1-3: package-mac fuse patcher, MAIN_RUNTIME_DEPS verifier, and start.mjs process pattern enforce hardening', async () => {
  const root = path.resolve(__dirname, '..');
  // Preserve native dynamic import() across CommonJS emit so Node loads .mjs ESM modules directly.
  const importEsm = new Function('u', 'return import(u)') as (u: string) => Promise<unknown>;
  const pkgMod = (await importEsm(pathToFileURL(path.join(root, 'scripts/package-mac.mjs')).href)) as {
    ELECTRON_FUSE_SENTINEL: string;
    FUSE_V1_INDEX: Record<string, number>;
    RELEASE_FUSE_OVERRIDES: Record<number, boolean>;
    patchElectronFuseBuffer: (
      buf: Buffer,
      overrides?: Record<number, boolean>,
    ) => { patchedSlices: number; before: string; after: string };
    verifyMainRuntimeDeps: (buildDir: string, declaredDeps?: string[]) => string[];
  };

  // Single + multi-slice (universal binary) fuse patching
  const makeSlice = (version: number, flags: string) =>
    Buffer.concat([
      Buffer.from([0xaa, 0xbb, 0xcc]),
      Buffer.from(pkgMod.ELECTRON_FUSE_SENTINEL, 'ascii'),
      Buffer.from([version, flags.length]),
      Buffer.from(flags, 'ascii'),
      Buffer.from([0xdd, 0xee]),
    ]);

  const fatBuf = Buffer.concat([makeSlice(1, '101100011'), makeSlice(1, '101100011')]);
  const res = pkgMod.patchElectronFuseBuffer(fatBuf, pkgMod.RELEASE_FUSE_OVERRIDES);
  assert.equal(res.patchedSlices, 2);
  assert.equal(res.before, '101100011');
  assert.equal(res.after, '010000011');

  // Rejects missing sentinel, wrong wire version, and removed ('r') fuse
  assert.throws(() => pkgMod.patchElectronFuseBuffer(Buffer.from('no-sentinel-here')), /sentinel/i);
  assert.throws(() => pkgMod.patchElectronFuseBuffer(makeSlice(2, '101100011')), /version 2/i);
  assert.throws(
    () => pkgMod.patchElectronFuseBuffer(makeSlice(1, 'r01100011'), { [pkgMod.FUSE_V1_INDEX.RunAsNode]: false }),
    /removed/i,
  );

  // verifyMainRuntimeDeps catches undeclared main-process npm dependencies while ignoring builtins/renderer/tests
  const fakeBuild = await mkdtemp(path.join(tmpRoot, 'fake-build-'));
  await mkdir(path.join(fakeBuild, 'renderer'), { recursive: true });
  await writeFile(
    path.join(fakeBuild, 'main.js'),
    `const fs = require('node:fs'); const e = require('electron'); const p = require('parse5'); const z = require('jszip'); const loc = require('./local');`,
    'utf8',
  );
  await writeFile(path.join(fakeBuild, 'foo.test.js'), `require('undeclared-test-only');`, 'utf8');
  await writeFile(path.join(fakeBuild, 'renderer', 'app.js'), `require('react');`, 'utf8');
  assert.deepEqual(pkgMod.verifyMainRuntimeDeps(fakeBuild, ['parse5', 'jszip']), ['jszip', 'parse5']);

  await writeFile(path.join(fakeBuild, 'extra.js'), `require('@scope/missing-dep/sub');`, 'utf8');
  assert.throws(
    () => pkgMod.verifyMainRuntimeDeps(fakeBuild, ['parse5', 'jszip']),
    /@scope\/missing-dep/,
  );

  // start.mjs anchored main-process pattern matches ONLY main Electron binary, never Helper/Renderer children
  const startMod = (await importEsm(pathToFileURL(path.join(root, 'scripts/start.mjs')).href)) as {
    mainElectronProcessPattern: (appPath: string, executableName?: string) => string;
  };
  const re = new RegExp(startMod.mainElectronProcessPattern('/Users/dev/app/Auro.app', 'Electron'));
  assert.equal(re.test('/Users/dev/app/Auro.app/Contents/MacOS/Electron /repo'), true);
  assert.equal(re.test('/Users/dev/app/Auro.app/Contents/MacOS/Electron'), true);
  assert.equal(
    re.test(
      '/Users/dev/app/Auro.app/Contents/Frameworks/Electron Helper (Renderer).app/Contents/MacOS/Electron Helper (Renderer) --type=renderer',
    ),
    false,
  );
  assert.equal(re.test('node scripts/start.mjs /Users/dev/app/Auro.app/Contents/MacOS/Electron'), false);
});

// ── 7. P1-4, P1-5, P2-7: Behavioral main.ts security & pre-ready quit tests ──

test('P1-4, P1-5, P2-7: main.ts validates shell:open-external strictly, denies window.open, blocks will-download, and survives pre-ready quit', async () => {
  const appEmitter = new EventEmitter();
  let appReady = false;
  let quitCalls = 0;
  let releaseReady!: () => void;
  const readyPromise = new Promise<void>((resolve) => {
    releaseReady = () => {
      appReady = true;
      resolve();
    };
  });

  const ipcHandlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  const ipcOnHandlers = new Map<string, Array<(event: unknown, ...args: unknown[]) => void>>();
  const openedExternal: string[] = [];
  let willDownloadHandler: ((e: { preventDefault: () => void }) => void) | null = null;
  let reapedCli = 0;
  const fakeFollowerSender = Object.assign(new EventEmitter(), { isDestroyed: () => false });
  let followerReadyCalls = 0;
  const followerErrorCalls: string[] = [];
  let wikiShutdownCalls = 0;
  const wikiShutdownControl: { gate: Promise<void> | null; release: (() => void) | null } = {
    gate: null,
    release: null,
  };
  const deleteDeckOrder: string[] = [];

  const mockSession = {
    setPermissionCheckHandler: () => {},
    setPermissionRequestHandler: () => {},
    on: (ev: string, fn: (e: { preventDefault: () => void }) => void) => {
      if (ev === 'will-download') willDownloadHandler = fn;
    },
    protocol: { handle: () => {} },
    webRequest: { onBeforeRequest: () => {} },
  };

  class MockWindow extends EventEmitter {
    webContents = Object.assign(new EventEmitter(), {
      send: () => {},
      isDestroyed: () => false,
      getURL: () => '',
      mainFrame: { parent: null, url: '' },
      setWindowOpenHandler: () => {},
      session: mockSession,
    });
    destroyed = false;
    visible = false;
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
    getNormalBounds() {
      return { x: 0, y: 0, width: 1200, height: 800 };
    }
    setContentProtection() {}
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setIgnoreMouseEvents() {}
    setBounds() {}
    show() {
      this.visible = true;
    }
    showInactive() {
      this.visible = true;
    }
    hide() {
      this.visible = false;
    }
    focus() {}
    loadFile() {
      return Promise.resolve();
    }
    loadURL() {
      return Promise.resolve();
    }
    destroy() {
      this.destroyed = true;
      this.emit('closed');
    }
    close() {
      this.destroy();
    }
  }

  const createdWindows: MockWindow[] = [];
  class TrackedWindow extends MockWindow {
    constructor() {
      super();
      createdWindows.push(this);
    }
  }

  const fakeScreen = Object.assign(new EventEmitter(), {
    getAllDisplays: () => {
      if (!appReady) throw new Error("The 'screen' module can't be used before the app 'ready' event");
      return [{ id: 1, internal: true, label: 'Built-in', bounds: { x: 0, y: 0, width: 1440, height: 900 }, workArea: { x: 0, y: 25, width: 1440, height: 875 } }];
    },
    getPrimaryDisplay: () => ({ id: 1, internal: true, label: 'Built-in', bounds: { x: 0, y: 0, width: 1440, height: 900 }, workArea: { x: 0, y: 25, width: 1440, height: 875 } }),
    getDisplayNearestPoint: () => ({ id: 1, internal: true, label: 'Built-in', bounds: { x: 0, y: 0, width: 1440, height: 900 }, workArea: { x: 0, y: 25, width: 1440, height: 875 } }),
    getDisplayMatching: () => ({ id: 1, internal: true, label: 'Built-in', bounds: { x: 0, y: 0, width: 1440, height: 900 }, workArea: { x: 0, y: 25, width: 1440, height: 875 } }),
    getCursorScreenPoint: () => ({ x: 100, y: 100 }),
  });
  const origScreenRemove = fakeScreen.removeListener.bind(fakeScreen);
  fakeScreen.removeListener = ((ev: string | symbol, fn: (...args: unknown[]) => void) => {
    if (!appReady) throw new Error("The 'screen' module can't be used before the app 'ready' event");
    return origScreenRemove(ev, fn);
  }) as typeof fakeScreen.removeListener;

  const origUnhandled = new Set(process.listeners('unhandledRejection'));
  const origUncaught = new Set(process.listeners('uncaughtException'));
  const modAny = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = modAny._load;
  const mainPath = require.resolve('./main');
  const prevMain = require.cache[mainPath];
  delete require.cache[mainPath];

  // Isolate userData dirs so main.ts test never touches real user files
  const prevRoots = {
    DECK_TEST_ROOT: process.env.DECK_TEST_ROOT,
    STUDIO_TEST_ROOT: process.env.STUDIO_TEST_ROOT,
    WIKI_TEST_ROOT: process.env.WIKI_TEST_ROOT,
    MEETING_TEST_ROOT: process.env.MEETING_TEST_ROOT,
  };
  process.env.DECK_TEST_ROOT = path.join(tmpRoot, 'main-decks');
  process.env.STUDIO_TEST_ROOT = path.join(tmpRoot, 'main-studio');
  process.env.WIKI_TEST_ROOT = path.join(tmpRoot, 'main-wiki');
  process.env.MEETING_TEST_ROOT = path.join(tmpRoot, 'main-meetings');
  await Promise.all([
    mkdir(process.env.DECK_TEST_ROOT, { recursive: true }),
    mkdir(process.env.STUDIO_TEST_ROOT, { recursive: true }),
    mkdir(process.env.WIKI_TEST_ROOT, { recursive: true }),
    mkdir(process.env.MEETING_TEST_ROOT, { recursive: true }),
  ]);

  modAny._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === 'electron') {
      return {
        app: Object.assign(appEmitter, {
          isPackaged: false,
          isReady: () => appReady,
          whenReady: () => readyPromise,
          getPath: () => tmpRoot,
          setName: () => {},
          setPath: () => {},
          requestSingleInstanceLock: () => true,
          quit: () => {
            quitCalls += 1;
          },
          exit: () => {},
        }),
        BrowserWindow: TrackedWindow,
        clipboard: { writeText: () => {} },
        dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }), showSaveDialog: async () => ({ canceled: true }) },
        globalShortcut: {
          register: () => true,
          unregisterAll: () => {
            if (!appReady) throw new Error('globalShortcut cannot be used before the app is ready');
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
        Notification: { isSupported: () => false },
        protocol: { registerSchemesAsPrivileged: () => {}, handle: () => {} },
        screen: fakeScreen,
        session: { defaultSession: mockSession, fromPartition: () => mockSession },
        shell: {
          openExternal: async (url: string) => {
            openedExternal.push(url);
          },
          trashItem: async () => {},
          openPath: async () => '',
        },
        safeStorage: { isAsyncEncryptionAvailable: async () => false },
        systemPreferences: { getMediaAccessStatus: () => 'denied', askForMediaAccess: async () => false },
      };
    }
    if (request === './codex-cli') {
      const actual = origLoad.call(this, request, parent, isMain) as Record<string, unknown>;
      return {
        ...actual,
        reapActiveCliProcesses: () => {
          reapedCli += 1;
        },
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
      return {
        ...actual,
        listPresentations: async () => [],
      };
    }
    if (request === './displays') {
      const actual = origLoad.call(this, request, parent, isMain) as Record<string, unknown>;
      return {
        ...actual,
        findInternalDisplay: () => fakeScreen.getPrimaryDisplay(),
        probeDisplayMirroring: async () => 'extended',
      };
    }
    if (request === './follower') {
      const actual = origLoad.call(this, request, parent, isMain) as typeof import('./follower');
      return {
        ...actual,
        Follower: class TrackedFollower extends actual.Follower {
          override isListener(sender: Electron.WebContents): boolean {
            return sender === (fakeFollowerSender as unknown as Electron.WebContents) || super.isListener(sender);
          }
          override onListenerReady(): void {
            followerReadyCalls += 1;
            super.onListenerReady();
          }
          override onListenerError(err: string): void {
            followerErrorCalls.push(err);
            super.onListenerError(err);
          }
        },
      };
    }
    if (request === './wiki-service') {
      const actual = origLoad.call(this, request, parent, isMain) as typeof import('./wiki-service');
      return {
        ...actual,
        WikiService: class TrackedWikiService extends actual.WikiService {
          override async shutdown(): Promise<void> {
            wikiShutdownCalls += 1;
            if (wikiShutdownControl.gate) await wikiShutdownControl.gate;
            await super.shutdown();
          }
        },
      };
    }
    if (request === './pacer') {
      const actual = origLoad.call(this, request, parent, isMain) as typeof import('./pacer');
      return {
        ...actual,
        Pacer: class TrackedPacer extends actual.Pacer {
          override forget(deckId: string): void {
            deleteDeckOrder.push(`pacer.forget:${deckId}`);
            super.forget(deckId);
          }
        },
      };
    }
    if (request === './stage') {
      const actual = origLoad.call(this, request, parent, isMain) as typeof import('./stage');
      return {
        ...actual,
        StagePlayer: class TrackedStagePlayer extends actual.StagePlayer {
          override closeIfMatching(match: { deckId?: string; studioId?: string }): boolean {
            if (match.deckId) deleteDeckOrder.push(`stage.closeIfMatching:${match.deckId}`);
            return super.closeIfMatching(match);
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
    const mainMod = require('./main') as { parseAllowedExternalUrl: (u: unknown) => string | null };

    // 1. parseAllowedExternalUrl strict URL validation
    assert.equal(mainMod.parseAllowedExternalUrl('https://example.com/docs?q=1#top'), 'https://example.com/docs?q=1#top');
    assert.equal(mainMod.parseAllowedExternalUrl('mailto:team@example.com'), 'mailto:team@example.com');
    for (const bad of [
      '',
      '   ',
      'http://example.com',
      'javascript:alert(1)',
      'file:///etc/passwd',
      'data:text/html,<script>alert(1)</script>',
      'studio://project/abc/deck/index.html',
      'https://',
      'mailto:',
      'https://example.com/\r\nSet-Cookie: a=b',
      null,
      123,
    ]) {
      assert.equal(mainMod.parseAllowedExternalUrl(bad), null, `should reject ${String(bad)}`);
    }

    // 2. web-contents-created always registers fail-closed setWindowOpenHandler returning { action: 'deny' }
    let windowOpenHandler: ((details: unknown) => { action: string }) | null = null;
    const fakeContents = Object.assign(new EventEmitter(), {
      setWindowOpenHandler: (fn: (details: unknown) => { action: string }) => {
        windowOpenHandler = fn;
      },
    });
    appEmitter.emit('web-contents-created', {}, fakeContents);
    assert.ok(windowOpenHandler);
    assert.deepEqual(
      (windowOpenHandler as (d: unknown) => { action: string })({
        url: 'https://example.com',
        referrer: { url: pathToFileURL(path.join(__dirname, 'renderer', 'prep.html')).href },
      }),
      { action: 'deny' },
    );
    assert.equal(openedExternal.length, 0, 'setWindowOpenHandler must never call shell.openExternal directly');

    // 3. Pre-ready before-quit and will-quit must NOT throw on screen/globalShortcut and MUST invoke app.quit() + reapActiveCliProcesses()
    let prevented = false;
    assert.doesNotThrow(() => {
      appEmitter.emit('before-quit', { preventDefault: () => { prevented = true; } });
    });
    assert.equal(prevented, true);
    // Must not re-enter app.quit() in the same microtask turn (macOS AppKit drops re-entrant terminate calls).
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(quitCalls, 0, 'before-quit must defer app.quit() past microtasks so macOS Cmd+Q exits on the first press');
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(quitCalls, 1, 'pre-ready before-quit must still complete teardown and call app.quit()');

    assert.doesNotThrow(() => {
      appEmitter.emit('will-quit');
    });
    assert.equal(reapedCli, 1, 'pre-ready will-quit must still run reapActiveCliProcesses()');

    // Release readyPromise so nothing hangs; main.ts sees quitting=true and exits startup cleanly
    releaseReady();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(createdWindows.length, 0, 'quitting before ready must not spawn windows');

    // Verify shell:open-external and will-download registration by loading a second clean ready instance
    delete require.cache[mainPath];
    appEmitter.removeAllListeners();
    ipcHandlers.clear();
    ipcOnHandlers.clear();
    willDownloadHandler = null;
    appReady = true;
    const readyNow = Promise.resolve();
    const prevLoad = modAny._load;
    modAny._load = function (request: string, parent: unknown, isMain: boolean) {
      if (request === 'electron') {
        const base = prevLoad.call(this, request, parent, isMain) as Record<string, unknown>;
        return {
          ...base,
          app: Object.assign(appEmitter, {
            isPackaged: false,
            isReady: () => true,
            whenReady: () => readyNow,
            getPath: () => tmpRoot,
            setName: () => {},
            setPath: () => {},
            requestSingleInstanceLock: () => true,
            quit: () => {
              quitCalls += 1;
            },
            exit: () => {},
          }),
        };
      }
      return prevLoad.call(this, request, parent, isMain);
    };
    require('./main');
    const deadline = Date.now() + 3000;
    while (createdWindows.length < 3 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }

    // defaultSession will-download handler must prevent browser downloads
    assert.ok(willDownloadHandler, 'defaultSession must attach will-download blocker');
    let dlPrevented = false;
    (willDownloadHandler as (e: { preventDefault: () => void }) => void)({
      preventDefault: () => {
        dlPrevented = true;
      },
    });
    assert.equal(dlPrevented, true);

    // shell:open-external IPC enforces trusted prep main frame and https:/mailto: allowlist
    const openExternalHandler = ipcHandlers.get('shell:open-external');
    assert.ok(openExternalHandler, 'shell:open-external IPC must be registered');
    const prepWin = createdWindows[2]; // createHud, createMiniWindow, showPrepWindow
    assert.ok(prepWin);
    const trustedPrepUrl = pathToFileURL(path.join(__dirname, 'renderer', 'prep.html')).href;
    const trustedEvent = {
      sender: prepWin.webContents,
      senderFrame: { parent: null, url: trustedPrepUrl },
    };
    assert.equal(await openExternalHandler(trustedEvent, 'https://docs.example.com/guide'), true);
    assert.equal(await openExternalHandler(trustedEvent, 'mailto:support@example.com'), true);
    assert.equal(await openExternalHandler(trustedEvent, 'javascript:alert(1)'), false);
    assert.equal(await openExternalHandler(trustedEvent, 'http://insecure.example.com'), false);
    assert.deepEqual(openedExternal, ['https://docs.example.com/guide', 'mailto:support@example.com']);

    // Subframe (e.g. studio:// iframe inside prepWindow) MUST be rejected
    assert.throws(
      () =>
        openExternalHandler(
          {
            sender: prepWin.webContents,
            senderFrame: { parent: {}, url: 'studio://project/abc/deck/index.html' },
          },
          'https://docs.example.com/guide',
        ),
      /Unauthorized IPC frame/,
    );

    // Cleanly stop timers/listeners created by the second ready instance
    // Verify second-instance does NOT spawn prepWindow while async startup is still in flight,
    // and HUD render-process-gone trips its crash-loop breaker after 3 crashes within 10s.
    const hudWin0 = createdWindows[0];
    assert.ok(hudWin0);
    // Enable HUD visibility via live:set-hud-hidden
    const setHudHiddenHandler = ipcHandlers.get('live:set-hud-hidden');
    assert.ok(setHudHiddenHandler);
    await setHudHiddenHandler(trustedEvent, false);
    const beforeCrashCount = createdWindows.length;
    // Trigger 4 rapid HUD crashes: crashes 1..3 schedule backoff recreate; 4th trips breaker (no tight loop!)
    hudWin0.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
    assert.equal(createdWindows.length, beforeCrashCount, 'crash recreate must be backed off, not synchronous tight-loop');
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(createdWindows.length, beforeCrashCount + 1, '1st crash recreates after backoff');
    createdWindows.at(-1)!.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
    await new Promise((r) => setTimeout(r, 360));
    assert.equal(createdWindows.length, beforeCrashCount + 2, '2nd crash recreates after backoff');
    createdWindows.at(-1)!.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
    await new Promise((r) => setTimeout(r, 680));
    assert.equal(createdWindows.length, beforeCrashCount + 3, '3rd crash recreates after backoff');
    // 4th crash within 10s trips the breaker -> no 4th auto-recreate
    createdWindows.at(-1)!.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(createdWindows.length, beforeCrashCount + 3, '4th crash within 10s must trip auto-recreate breaker');
    // Manual toggle resets crash breaker and recreates HUD cleanly
    await setHudHiddenHandler(trustedEvent, false);
    assert.equal(createdWindows.length, beforeCrashCount + 4, 'manual toggle must reset breaker and recreate HUD');

    // Integration: listen:ready & listen:error route trusted follower events to follower.onListenerReady()/onListenerError()
    const listenReadyListeners = ipcOnHandlers.get('listen:ready') ?? [];
    const listenErrorListeners = ipcOnHandlers.get('listen:error') ?? [];
    assert.ok(listenReadyListeners.length > 0, 'listen:ready IPC listener must be registered');
    assert.ok(listenErrorListeners.length > 0, 'listen:error IPC listener must be registered');
    const trustedListenUrl = pathToFileURL(path.join(__dirname, 'renderer', 'listen.html')).href;
    const trustedFollowerEvent = {
      sender: fakeFollowerSender,
      senderFrame: { parent: null, url: trustedListenUrl },
    };
    for (const fn of listenReadyListeners) fn(trustedFollowerEvent);
    for (const fn of listenErrorListeners) fn(trustedFollowerEvent, 'mic disconnected');
    assert.equal(followerReadyCalls, 1, 'listen:ready from follower listener must call follower.onListenerReady()');
    assert.deepEqual(followerErrorCalls, ['mic disconnected'], 'listen:error from follower listener must call follower.onListenerError()');

    // Untrusted frame or non-follower sender must NOT reach follower listener hooks
    const untrustedFollowerEvent = {
      sender: fakeFollowerSender,
      senderFrame: { parent: {}, url: trustedListenUrl },
    };
    for (const fn of listenReadyListeners) fn(untrustedFollowerEvent);
    for (const fn of listenErrorListeners) fn(untrustedFollowerEvent, 'spoofed subframe error');
    for (const fn of listenReadyListeners) fn(trustedEvent);
    for (const fn of listenErrorListeners) fn(trustedEvent, 'spoofed prep error');
    assert.equal(followerReadyCalls, 1, 'untrusted/non-follower listen:ready must be ignored');
    assert.deepEqual(followerErrorCalls, ['mic disconnected'], 'untrusted/non-follower listen:error must be ignored');

    // Integration: prep:delete-deck forgets pacer run BEFORE closing matching stage window
    const deleteDeckHandler = ipcHandlers.get('prep:delete-deck');
    assert.ok(deleteDeckHandler, 'prep:delete-deck IPC must be registered');
    deleteDeckOrder.length = 0;
    await deleteDeckHandler(trustedEvent, 'deck-delete-order-test');
    const forgetIdx = deleteDeckOrder.indexOf('pacer.forget:deck-delete-order-test');
    const closeIdx = deleteDeckOrder.indexOf('stage.closeIfMatching:deck-delete-order-test');
    assert.ok(forgetIdx >= 0 && closeIdx >= 0 && forgetIdx < closeIdx, `expected pacer.forget before stage.closeIfMatching, got: ${deleteDeckOrder.join(', ')}`);

    // Integration: before-quit awaits wiki.shutdown() before calling app.quit()
    const quitCallsBefore = quitCalls;
    const wikiShutdownBefore = wikiShutdownCalls;
    wikiShutdownControl.gate = new Promise<void>((resolve) => {
      wikiShutdownControl.release = resolve;
    });
    appEmitter.emit('before-quit', { preventDefault: () => {} });
    assert.equal(wikiShutdownCalls, wikiShutdownBefore + 1, 'before-quit must invoke wiki.shutdown()');
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(quitCalls, quitCallsBefore, 'before-quit must await wiki.shutdown() before app.quit()');
    wikiShutdownControl.release?.();
    wikiShutdownControl.release = null;
    wikiShutdownControl.gate = null;
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(quitCalls, quitCallsBefore + 1, 'app.quit() must fire once wiki.shutdown() settles');
    appEmitter.emit('will-quit');

    // Verify second-instance emitted AFTER app.whenReady() resolves but BEFORE async init finishes does NOT open prepWindow prematurely
    delete require.cache[mainPath];
    appEmitter.removeAllListeners();
    createdWindows.length = 0;
    let releaseInit!: () => void;
    const initGate = new Promise<void>((r) => {
      releaseInit = r;
    });
    const prevLoad2 = modAny._load;
    modAny._load = function (request: string, parent: unknown, isMain: boolean) {
      if (request === './settings') {
        const actual = prevLoad2.call(this, request, parent, isMain) as Record<string, unknown>;
        return {
          ...actual,
          loadSettings: async () => {
            await initGate;
            return (actual.loadSettings as () => Promise<void>)();
          },
        };
      }
      return prevLoad2.call(this, request, parent, isMain);
    };
    require('./main');
    await new Promise((r) => setTimeout(r, 25));
    // app.isReady() is true, but loadSettings()/registerIpc()/showPrepWindow() have not finished yet
    appEmitter.emit('second-instance');
    assert.equal(createdWindows.length, 0, 'second-instance during async init must not spawn prepWindow before IPC registration');
    releaseInit();
    const initDeadline = Date.now() + 3000;
    while (createdWindows.length < 3 && Date.now() < initDeadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(createdWindows.length, 3, 'normal startup finishes with hud + mini + prep windows');
    // Now that startupReady=true, hiding prepWindow and emitting second-instance restores it
    createdWindows[2].hide();
    assert.equal(createdWindows[2].isVisible(), false);
    appEmitter.emit('second-instance');
    assert.equal(createdWindows[2].isVisible(), true);
    appEmitter.emit('before-quit', { preventDefault: () => {} });
    await new Promise((r) => setTimeout(r, 20));
    appEmitter.emit('will-quit');
  } finally {
    wikiShutdownControl.release?.();
    wikiShutdownControl.release = null;
    wikiShutdownControl.gate = null;
    modAny._load = origLoad;
    if (prevMain) require.cache[mainPath] = prevMain;
    else delete require.cache[mainPath];
    for (const [k, v] of Object.entries(prevRoots)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    for (const fn of process.listeners('unhandledRejection')) {
      if (!origUnhandled.has(fn)) process.removeListener('unhandledRejection', fn);
    }
    for (const fn of process.listeners('uncaughtException')) {
      if (!origUncaught.has(fn)) process.removeListener('uncaughtException', fn);
    }
  }
});
