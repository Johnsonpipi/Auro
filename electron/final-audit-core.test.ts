import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import Module from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { deckDir } from './deck-store';
import { isAllowedMeetingMediaRequest } from './meeting-media';
import { resolveTrustedDevUrl } from './pages';
import { setCustomStylesRoot } from './ppt-styles';
import { currentSettings, llmKeyInfo, loadSettings, settingsView, updateSettings } from './settings';
import {
  handleStudioRequest,
  isAllowedStudioFile,
  resolveStudioMediaCorsOrigin,
  resolveStudioUrlToFilePath,
  serveStudioMediaFile,
} from './studio-protocol';
import { studioProjectDir } from './studio-store';

let tmpRoot = '';
const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = [
  'SETTINGS_TEST_ROOT',
  'STUDIO_TEST_ROOT',
  'DECK_TEST_ROOT',
  'PROMPTER_DEV_URL',
  'GEMINI_API_KEY',
  'OPENAI_API_KEY',
  'DASHSCOPE_API_KEY',
] as const;

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'auro-final-audit-core-'));
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env.SETTINGS_TEST_ROOT = path.join(tmpRoot, 'settings');
  process.env.STUDIO_TEST_ROOT = path.join(tmpRoot, 'studio');
  process.env.DECK_TEST_ROOT = path.join(tmpRoot, 'decks');
  await mkdir(process.env.SETTINGS_TEST_ROOT, { recursive: true });
  await mkdir(process.env.STUDIO_TEST_ROOT, { recursive: true });
  await mkdir(process.env.DECK_TEST_ROOT, { recursive: true });
});

after(async () => {
  setCustomStylesRoot(null);
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
});

// ── P1-1: PROMPTER_DEV_URL hardening ─────────────────────────────────────────

test('P1-1: resolveTrustedDevUrl restricts dev URLs to unpackaged loopback origins', async () => {
  assert.equal(resolveTrustedDevUrl('http://127.0.0.1:5173/', false)?.origin, 'http://127.0.0.1:5173');
  assert.equal(resolveTrustedDevUrl('http://localhost:5173/', false)?.origin, 'http://localhost:5173');
  assert.equal(resolveTrustedDevUrl('http://[::1]:5173/', false)?.origin, 'http://[::1]:5173');

  // Packaged builds must reject PROMPTER_DEV_URL even for loopback
  assert.equal(resolveTrustedDevUrl('http://127.0.0.1:5173/', true), null);
  assert.equal(resolveTrustedDevUrl('http://localhost:5173/', true), null);

  // Non-loopback hosts and non-http(s) protocols must be rejected even when unpackaged
  assert.equal(resolveTrustedDevUrl('https://attacker.example/', false), null);
  assert.equal(resolveTrustedDevUrl('http://192.168.1.50:5173/', false), null);
  assert.equal(resolveTrustedDevUrl('http://localhost.attacker.example:5173/', false), null);
  assert.equal(resolveTrustedDevUrl('file:///etc/passwd', false), null);

  // Studio media CORS & meeting-media protocol honor the same packaged + loopback policy
  assert.equal(resolveStudioMediaCorsOrigin('http://localhost:5173', 'http://localhost:5173', false), 'http://localhost:5173');
  assert.equal(resolveStudioMediaCorsOrigin('http://localhost:5173', 'http://localhost:5173', true), null);
  assert.equal(resolveStudioMediaCorsOrigin('https://attacker.example', 'https://attacker.example', false), null);

  const videoPath = path.join(tmpRoot, 'clip.mp4');
  await writeFile(videoPath, Buffer.from('fake-mp4'));
  const packagedOptions = await serveStudioMediaFile(
    videoPath,
    { method: 'OPTIONS', headers: new Headers({ origin: 'http://localhost:5173' }) },
    'http://localhost:5173',
    true,
  );
  assert.equal(packagedOptions.status, 403);

  const remoteOptions = await serveStudioMediaFile(
    videoPath,
    { method: 'OPTIONS', headers: new Headers({ origin: 'https://attacker.example' }) },
    'https://attacker.example',
    false,
  );
  assert.equal(remoteOptions.status, 403);

  assert.equal(
    isAllowedMeetingMediaRequest(
      {
        method: 'GET',
        headers: new Headers({
          referer: 'http://localhost:5173/prep.html',
          'sec-fetch-dest': 'audio',
          'sec-fetch-mode': 'no-cors',
        }),
      },
      'http://localhost:5173/',
      true,
    ),
    false,
  );
  assert.equal(
    isAllowedMeetingMediaRequest(
      {
        method: 'GET',
        headers: new Headers({
          referer: 'https://attacker.example/prep.html',
          'sec-fetch-dest': 'audio',
          'sec-fetch-mode': 'no-cors',
        }),
      },
      'https://attacker.example/',
      false,
    ),
    false,
  );
});

test('P1-1: loadPage falls back to local file when packaged or PROMPTER_DEV_URL is non-loopback', async () => {
  const modAny = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = modAny._load;
  const pagesPath = require.resolve('./pages');
  const prevPages = require.cache[pagesPath];
  delete require.cache[pagesPath];

  let fakePackaged = false;
  modAny._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === 'electron') {
      return {
        app: {
          get isPackaged() {
            return fakePackaged;
          },
        },
        BrowserWindow: class {},
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    const isolatedPages = require('./pages') as typeof import('./pages');
    const calls: Array<{ kind: 'file' | 'url'; target: string }> = [];
    const fakeWin = {
      isDestroyed: () => false,
      loadFile: async (f: string) => {
        calls.push({ kind: 'file', target: f });
      },
      loadURL: async (u: string) => {
        calls.push({ kind: 'url', target: u });
      },
    } as unknown as Electron.BrowserWindow;

    // Unpackaged + non-loopback -> loadFile
    process.env.PROMPTER_DEV_URL = 'https://attacker.example/';
    fakePackaged = false;
    await isolatedPages.loadPage(fakeWin, 'prep');
    assert.equal(calls.at(-1)?.kind, 'file');

    // Packaged + loopback -> loadFile
    process.env.PROMPTER_DEV_URL = 'http://127.0.0.1:5173/';
    fakePackaged = true;
    await isolatedPages.loadPage(fakeWin, 'prep');
    assert.equal(calls.at(-1)?.kind, 'file');

    // Unpackaged + loopback -> loadURL
    fakePackaged = false;
    await isolatedPages.loadPage(fakeWin, 'prep');
    assert.equal(calls.at(-1)?.kind, 'url');
    assert.equal(calls.at(-1)?.target, 'http://127.0.0.1:5173/prep.html');
  } finally {
    delete process.env.PROMPTER_DEV_URL;
    modAny._load = origLoad;
    if (prevPages) require.cache[pagesPath] = prevPages;
    else delete require.cache[pagesPath];
  }
});

// ── P2-1 & P2-2: studio:// script restriction, directory 404 & synced bypass ─

test('P2-1 & P2-2: studio:// blocks non-runtime JS, returns 404 on directories, and blocks encoded synced-stage fallback bypass', async () => {
  const studioId = 'a1b2c3d4e5f6';
  const deckId = '112233445566';
  const projectDeckDir = path.join(studioProjectDir(studioId), 'deck');
  const assetsDir = path.join(projectDeckDir, 'assets');
  const syncedDir = path.join(deckDir(deckId), 'synced-stage');
  const customStylesDir = path.join(tmpRoot, 'custom-styles');
  const customStyleId = 'custom-audit-style';
  const customStylePath = path.join(customStylesDir, customStyleId);

  await mkdir(assetsDir, { recursive: true });
  await mkdir(syncedDir, { recursive: true });
  await mkdir(customStylePath, { recursive: true });
  setCustomStylesRoot(customStylesDir);

  await writeFile(path.join(projectDeckDir, 'index.html'), '<html><body>LIVE-UNSYNCED</body></html>', 'utf8');
  await writeFile(path.join(projectDeckDir, '.image-slots.state.json'), '{"live":true}', 'utf8');
  await writeFile(path.join(projectDeckDir, 'evil.js'), 'alert(1)', 'utf8');
  await writeFile(path.join(assetsDir, 'evil.mjs'), 'export default 1;', 'utf8');
  await writeFile(path.join(assetsDir, 'pic.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  await writeFile(
    path.join(customStylePath, 'manifest.json'),
    JSON.stringify({ id: customStyleId, name: 'Audit Style', source: 'custom' }),
    'utf8',
  );
  await writeFile(path.join(customStylePath, 'layouts.html'), '<html></html>', 'utf8');
  await writeFile(path.join(customStylePath, 'injected.js'), 'window.pwned = true;', 'utf8');

  // P2-1: Non-runtime scripts in project/style dirs must be blocked (403 / null)
  assert.equal(isAllowedStudioFile(path.join(projectDeckDir, 'evil.js')), false);
  assert.equal(resolveStudioUrlToFilePath(`studio://project/${studioId}/deck/evil.js`), null);
  assert.equal(resolveStudioUrlToFilePath(`studio://project/${studioId}/deck/assets/evil.mjs`), null);
  assert.equal(resolveStudioUrlToFilePath(`studio://styles/${customStyleId}/injected.js`), null);

  const evilProjectJs = await handleStudioRequest({
    url: `studio://project/${studioId}/deck/evil.js`,
    headers: new Headers(),
  });
  assert.equal(evilProjectJs.status, 403);

  const evilAssetMjs = await handleStudioRequest({
    url: `studio://project/${studioId}/deck/assets/evil.mjs`,
    headers: new Headers(),
  });
  assert.equal(evilAssetMjs.status, 403);

  const evilStyleJs = await handleStudioRequest({
    url: `studio://styles/${customStyleId}/injected.js`,
    headers: new Headers(),
  });
  assert.equal(evilStyleJs.status, 403);

  // Trusted bundled runtime scripts must still be served (200)
  const liveRuntime = await handleStudioRequest({
    url: `studio://project/${studioId}/deck/deck-stage.js`,
    headers: new Headers(),
  });
  assert.equal(liveRuntime.status, 200);
  assert.ok(resolveStudioUrlToFilePath(`studio://runtime/deck-stage.js`));

  // P2-2a: Directory paths must return 404 (not 500 EISDIR)
  assert.equal(resolveStudioUrlToFilePath(`studio://project/${studioId}/deck/`), null);
  assert.equal(resolveStudioUrlToFilePath(`studio://project/${studioId}/deck/assets`), null);

  const dirRootRes = await handleStudioRequest({
    url: `studio://project/${studioId}/deck/`,
    headers: new Headers(),
  });
  assert.equal(dirRootRes.status, 404);

  const dirAssetsRes = await handleStudioRequest({
    url: `studio://project/${studioId}/deck/assets`,
    headers: new Headers(),
  });
  assert.equal(dirAssetsRes.status, 404);

  // P2-2b: Encoded / dot-segment synced-stage fallback must NOT expose live unsynced deck/index.html or sidecar
  for (const bypassPath of [
    'index.html',
    '%69ndex.html',
    '%2e/index.html',
    'assets/%2e%2e/index.html',
    '.image-slots.state.json',
    '%2eimage-slots.state.json',
  ]) {
    const u = `studio://project/${studioId}/synced/${deckId}/${bypassPath}`;
    assert.equal(resolveStudioUrlToFilePath(u), null, `resolveStudioUrlToFilePath should block ${bypassPath}`);
    const res = await handleStudioRequest({ url: u, headers: new Headers() });
    assert.equal(res.status, 404, `handleStudioRequest should return 404 for ${bypassPath}`);
  }

  // Regular asset still falls back cleanly from synced-stage to live deck/assets
  const fallbackAssetUrl = `studio://project/${studioId}/synced/${deckId}/assets/pic.png`;
  assert.ok(resolveStudioUrlToFilePath(fallbackAssetUrl));
  const fallbackAssetRes = await handleStudioRequest({ url: fallbackAssetUrl, headers: new Headers() });
  assert.equal(fallbackAssetRes.status, 200);
});

// ── P2-4 & P2-5: StagePlayer pending open cancellation & unplug alwaysOnTop ──

test('P2-4 & P2-5: StagePlayer cancels pending async opens and releases alwaysOnTop when unfocused on display unplug', async () => {
  const createdWindows: FakeStageWindow[] = [];
  const screenEmitter = new EventEmitter();
  let displays = [
    { id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, internal: true },
    { id: 2, bounds: { x: 1440, y: 0, width: 1920, height: 1080 }, internal: false },
  ];
  let mirrorGate: Promise<void> = Promise.resolve();

  class FakeStageWindow extends EventEmitter {
    webContents = Object.assign(new EventEmitter(), { send: () => {} });
    destroyed = false;
    focused = true;
    simpleFs = false;
    alwaysOnTopCalls: Array<{ flag: boolean; level?: string }> = [];
    boundsHistory: Array<Electron.Rectangle> = [];

    constructor(_opts: Record<string, unknown>) {
      super();
      createdWindows.push(this);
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
    }
    setAlwaysOnTop(flag: boolean, level?: string) {
      this.alwaysOnTopCalls.push({ flag, level });
    }
    setBounds(b: Electron.Rectangle) {
      this.boundsHistory.push(b);
    }
    show() {}
    focus() {
      this.focused = true;
    }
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
        BrowserWindow: FakeStageWindow,
        screen: Object.assign(screenEmitter, {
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
        isAnyDisplayMirrored: async () => {
          await mirrorGate;
          return false;
        },
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    const { StagePlayer } = require('./stage') as typeof import('./stage');
    const stage = new StagePlayer({ preload: '/tmp/preload.js' });

    // 1. Unconditional close() during pending ~500ms pickTargetDisplay() cancels window creation
    let releaseGate!: () => void;
    mirrorGate = new Promise<void>((r) => {
      releaseGate = r;
    });
    const p1 = stage.startStudioHtml({ studioId: 'st-cancel-1', htmlPath: '/tmp/a.html', name: 'A', total: 3 });
    assert.equal(stage.active, false);
    assert.equal(stage.isOpeningOrActive, true);
    stage.close();
    releaseGate();
    await p1;
    assert.equal(createdWindows.length, 0);
    assert.equal(stage.isOpeningOrActive, false);

    // 2. closeIfMatching() cancels matching pending open and ignores non-matching ids
    mirrorGate = new Promise<void>((r) => {
      releaseGate = r;
    });
    const p2 = stage.startStudioHtml({
      studioId: 'st-del-2',
      deckId: 'aabbccddeeff',
      htmlPath: '/tmp/b.html',
      name: 'B',
      total: 4,
    });
    assert.equal(stage.closeIfMatching({ studioId: 'other-studio' }), false);
    assert.equal(stage.closeIfMatching({ studioId: 'st-del-2' }), true);
    releaseGate();
    await p2;
    assert.equal(createdWindows.length, 0);

    // 3. Display unplug while unfocused releases setAlwaysOnTop(false) on macOS
    mirrorGate = Promise.resolve();
    await stage.startStudioHtml({ studioId: 'st-unplug', htmlPath: '/tmp/c.html', name: 'C', total: 2 });
    assert.equal(createdWindows.length, 1);
    const win = createdWindows[0];
    win.emit('ready-to-show');
    // Blur while 2 displays are connected: alwaysOnTop stays true
    win.focused = false;
    win.emit('blur');
    const lastAfterBlur = win.alwaysOnTopCalls.at(-1);
    assert.equal(lastAfterBlur?.flag, true);

    // Unplug external display while still unfocused
    displays = [displays[0]];
    screenEmitter.emit('display-removed');
    await new Promise((r) => setTimeout(r, 20));
    if (process.platform === 'darwin') {
      assert.equal(win.alwaysOnTopCalls.at(-1)?.flag, false);
    }
    stage.close();
  } finally {
    modAny._load = origLoad;
    if (prevStage) require.cache[stagePath] = prevStage;
    else delete require.cache[stagePath];
  }
});

// ── P2-7: Legacy empty/whitespace apiKey clears key instead of encrypting "" ─

test('P2-7: empty/whitespace legacy patch.apiKey and patch.llm.apiKey delete stored keys', async () => {
  await writeFile(path.join(process.env.SETTINGS_TEST_ROOT!, 'settings.json'), '{}', 'utf8');
  await loadSettings();

  await updateSettings({ apiKey: 'fixture-k-gemini-test-1234' });
  assert.equal(currentSettings().apiKey, 'fixture-k-gemini-test-1234');

  // Whitespace string must clear the key instead of storing an encrypted/sessionOnly empty string
  await updateSettings({ apiKey: '   ' });
  assert.equal(currentSettings().apiKey, '');
  assert.equal(settingsView().hasSessionOnlyKeys, false);

  await updateSettings({
    llm: {
      provider: 'openai',
      baseUrl: 'https://gateway.example.com/v1',
      apiKey: 'fixture-k-openai-test-5678',
    },
  });
  assert.equal(llmKeyInfo('https://gateway.example.com/v1').key, 'fixture-k-openai-test-5678');

  await updateSettings({ llm: { apiKey: '' } });
  assert.equal(llmKeyInfo('https://gateway.example.com/v1').key, '');
  assert.equal(settingsView().hasSessionOnlyKeys, false);
});

// ── P2-3, P2-6, P2-8: Structural checks for main.ts, package.json, start.mjs ─

test('P2-3, P2-6, P2-8: main.ts startup/quit guards & saveDialog sanitization, package.json & start.mjs hygiene', async () => {
  const root = path.resolve(__dirname, '..');
  const mainSrc = await readFile(path.join(root, 'electron/main.ts'), 'utf8');

  // P1-1 in main.ts
  assert.match(mainSrc, /key === 'PROMPTER_DEV_URL' && app\.isPackaged/);
  assert.match(mainSrc, /const devUrl = resolveTrustedDevUrl\(\)/);

  // P2-3: quitting guards in startup and window/shortcut helpers
  assert.match(mainSrc, /await loadSettings\(\);\s*if \(quitting\) return;/);
  assert.match(mainSrc, /await prep\.init\(\);\s*if \(quitting\) return;/);
  assert.match(mainSrc, /await studio\.init\(\);\s*if \(quitting\) return;/);
  assert.match(mainSrc, /function createHud\(\)\s*\{\s*if \(quitting\) return;/);
  assert.match(mainSrc, /function createMiniWindow\(\)\s*\{\s*if \(quitting\) return;/);
  assert.match(mainSrc, /function registerShortcuts\(\):[\s\S]*?if \(quitting\)/);

  // P2-4: unconditional stage.close() on before-quit & PowerPoint show takeover, closeIfMatching on deletes
  assert.match(mainSrc, /if \(state\.kind === 'show'\) stage\.close\(\);/);
  assert.match(mainSrc, /before-quit[\s\S]*?bridge\.stop\(\);\s*stage\.close\(\);/);
  assert.match(mainSrc, /stage\.closeIfMatching\(\{\s*deckId:\s*id\s*\}\)/);
  assert.match(mainSrc, /stage\.closeIfMatching\(\{\s*studioId:\s*id\s*\}\)/);

  // P2-6: all 6 showSaveDialog calls use sanitizeDialogFilename
  assert.doesNotMatch(mainSrc, /defaultPath:\s*`\$\{project\.title/);
  const saveDialogCount = (mainSrc.match(/showSaveDialog\(/g) ?? []).length / 2;
  const sanitizedCallCount = (mainSrc.match(/sanitizeDialogFilename\(/g) ?? []).length; // helper is imported from file-formats
  assert.equal(sanitizedCallCount, saveDialogCount, 'every showSaveDialog handler should sanitize its filename');

  // P2-8: pptxgenjs removed & start.mjs has NSMicrophoneUsageDescription
  const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>;
  };
  assert.equal('pptxgenjs' in (pkg.dependencies ?? {}), false);

  const startSrc = await readFile(path.join(root, 'scripts/start.mjs'), 'utf8');
  assert.match(startSrc, /NSMicrophoneUsageDescription:/);
});
