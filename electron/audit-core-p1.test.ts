import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import Module from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  classifyDisplayChange,
  createPlatformMirrorProbeRunner,
  getMirrorProbeCommand,
  resolveWindowsMirrorProbeDllPath,
  WINDOWS_MIRROR_PROBE_HASH,
  WINDOWS_MIRROR_PROBE_SCRIPT,
} from './displays';
import {
  eventToAccelerator,
  findShortcutConflict,
  formatAcceleratorForPlatform,
  isShortcutCustomized,
  normalizePlatformAccelerator,
  resolveShortcutBindings,
  SHORTCUT_DEFAULTS,
  toPlatformAccelerator,
  validateShortcutAccelerator,
} from './shortcuts';
import type { Deck, PptState } from './types';

function makeDeck(id: string, name: string, sourcePath: string, headline = '核心要点'): Deck {
  return {
    id,
    name,
    sourcePath,
    model: 'gemini-pro-latest',
    updatedAt: new Date().toISOString(),
    slides: [
      {
        index: 1,
        hidden: false,
        title: `${name} P1`,
        text: '正文内容',
        notes: '',
        status: 'done',
        cards: {
          guidance: {
            headline,
            flow: ['要点一', '要点二'],
            keyFacts: ['99.9%'],
            transition: '下一页',
          },
          verbatim: { script: `${name} 第一页口播稿` },
        },
      },
      {
        index: 2,
        hidden: false,
        title: `${name} P2`,
        text: '第二页',
        notes: '',
        status: 'done',
        cards: {
          guidance: {
            headline: `${headline} 2`,
            flow: ['要点三'],
            keyFacts: [],
            transition: '结束',
          },
          verbatim: { script: `${name} 第二页口播稿` },
        },
      },
    ],
    timing: {
      talkSec: 300,
      qaSec: 120,
      reserveSec: 20,
      slides: {
        1: { budgetSec: 140, locked: false },
        2: { budgetSec: 140, locked: false },
      },
    },
  };
}

// ── P1-2: Display change classification & Windows cached probe DLL ───────────

test('P1-2: classifyDisplayChange hides immediately with zero debounce on topology/bounds/scale changes and avoids flicker on workArea-only metrics', () => {
  assert.deepEqual(classifyDisplayChange('display-added'), { optimisticHide: true, debounceMs: 0 });
  assert.deepEqual(classifyDisplayChange('display-removed'), { optimisticHide: true, debounceMs: 0 });
  assert.deepEqual(classifyDisplayChange('display-metrics-changed', ['bounds']), { optimisticHide: true, debounceMs: 0 });
  assert.deepEqual(classifyDisplayChange('display-metrics-changed', ['scaleFactor']), { optimisticHide: true, debounceMs: 0 });
  assert.deepEqual(classifyDisplayChange('display-metrics-changed', ['workArea', 'bounds']), {
    optimisticHide: true,
    debounceMs: 0,
  });
  // Fail-safe when metrics array is empty or omitted
  assert.deepEqual(classifyDisplayChange('display-metrics-changed', []), { optimisticHide: true, debounceMs: 0 });
  assert.deepEqual(classifyDisplayChange('display-metrics-changed'), { optimisticHide: true, debounceMs: 0 });
  // Normal extended-mode Dock/taskbar workArea adjustment must not flash HUD
  assert.deepEqual(classifyDisplayChange('display-metrics-changed', ['workArea']), {
    optimisticHide: false,
    debounceMs: 300,
  });
  assert.deepEqual(classifyDisplayChange('startup'), { optimisticHide: false, debounceMs: 0 });
});

test('P1-2: Windows display probe caches precompiled assembly in controlled cacheDir and passes path via env', async () => {
  const controlledDir = 'C:\\Users\\Alice\\AppData\\Roaming\\Auro\\cache\\display-probe';
  const dllPath = resolveWindowsMirrorProbeDllPath(controlledDir);
  assert.equal(dllPath, `${controlledDir}\\auro-display-probe-${WINDOWS_MIRROR_PROBE_HASH}.dll`);
  assert.equal(resolveWindowsMirrorProbeDllPath('bad\npath'), null);

  const cmd = getMirrorProbeCommand('win32', { cacheDir: controlledDir });
  assert.ok(cmd);
  assert.equal(cmd.env?.AURO_DISPLAY_PROBE_DLL, dllPath);
  assert.match(WINDOWS_MIRROR_PROBE_SCRIPT, /\$env:AURO_DISPLAY_PROBE_DLL/);
  assert.match(WINDOWS_MIRROR_PROBE_SCRIPT, /Add-Type -Path \$dllPath/);
  assert.match(WINDOWS_MIRROR_PROBE_SCRIPT, /-OutputAssembly \$tmp -OutputType Library/);
  assert.match(WINDOWS_MIRROR_PROBE_SCRIPT, /\[System\.IO\.File\]::Move\(\$tmp, \$dllPath\)/);
  assert.match(WINDOWS_MIRROR_PROBE_SCRIPT, /Add-Type -TypeDefinition \$src -ErrorAction Stop/);

  let seenEnvDll: string | undefined;
  const runner = createPlatformMirrorProbeRunner(
    'win32',
    (_file, _args, opts, cb) => {
      seenEnvDll = opts.env?.AURO_DISPLAY_PROBE_DLL;
      cb(null, JSON.stringify({ mirrored: true, topology: 2, activePaths: 2, duplicateSources: 1 }), '');
    },
    { cacheDir: controlledDir },
  );
  assert.equal(await runner(), 'mirrored');
  assert.equal(seenEnvDll, dllPath);
});

// ── P1-3: safeStorage negative cache on decryption failure ───────────────────

test('P1-3: settings.ts negative-caches failed safeStorage decryptions, prevents sync Keychain storms, and prunes on update/reload', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'auro-audit-p1-3-'));
  const prevTestRoot = process.env.SETTINGS_TEST_ROOT;
  delete process.env.SETTINGS_TEST_ROOT;

  let decryptAsyncCalls = 0;
  let decryptSyncCalls = 0;
  let encryptCalls = 0;
  let failDecrypt = true;
  let allowAsyncDecrypt = true;
  const cipherMap = new Map<string, string>();
  let seq = 0;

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
            encryptCalls += 1;
            const b = Buffer.from(`ok#${++seq}:${plain}`, 'utf8');
            cipherMap.set(b.toString('base64'), plain);
            return b;
          },
          get decryptStringAsync() {
            if (!allowAsyncDecrypt) return undefined;
            return async (buf: Buffer) => {
              decryptAsyncCalls += 1;
              if (failDecrypt) throw new Error('User denied Keychain access');
              const plain = cipherMap.get(buf.toString('base64'));
              if (plain === undefined) throw new Error('Unknown ciphertext');
              return { result: plain, shouldReEncrypt: false };
            };
          },
          decryptString: (buf: Buffer) => {
            decryptSyncCalls += 1;
            if (failDecrypt) throw new Error('User denied Keychain access');
            const plain = cipherMap.get(buf.toString('base64'));
            if (plain === undefined) throw new Error('Unknown ciphertext');
            return plain;
          },
        },
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    const settings = require('./settings') as typeof import('./settings');
    const badGemini = Buffer.from('corrupt-gemini-cipher', 'utf8').toString('base64');
    const badOpenAi = Buffer.from('corrupt-openai-cipher', 'utf8').toString('base64');
    const badQwen = Buffer.from('corrupt-qwen-cipher', 'utf8').toString('base64');
    const badImg = Buffer.from('corrupt-img-cipher', 'utf8').toString('base64');
    const badTts = Buffer.from('corrupt-tts-cipher', 'utf8').toString('base64');

    await writeFile(
      path.join(dir, 'settings.json'),
      JSON.stringify({
        // Mirror the exact same ciphertext across apiKey and gemini profile to test in-flight dedup too
        apiKey: { encrypted: true, value: badGemini },
        llmApiKey: { encrypted: true, value: badOpenAi },
        openaiApiKey: { encrypted: true, value: badOpenAi },
        qwenApiKey: { encrypted: true, value: badQwen },
        imageApiKey: { encrypted: true, value: badImg },
        ttsApiKey: { encrypted: true, value: badTts },
        llmProfiles: [
          { id: 'gemini-default', name: 'Google Gemini', provider: 'gemini', apiKey: { encrypted: true, value: badGemini } },
          {
            id: 'openai-default',
            name: 'OpenAI',
            provider: 'openai',
            baseUrl: 'https://api.openai.com/v1',
            apiKey: { encrypted: true, value: badOpenAi },
          },
        ],
        activeLlmProfileId: 'gemini-default',
      }),
      'utf8',
    );

    await settings.loadSettings();
    // 5 unique ciphertexts tried asynchronously (deduplicated even though badGemini/badOpenAi appear twice)
    assert.equal(decryptAsyncCalls, 5);
    assert.equal(decryptSyncCalls, 0);
    assert.equal(settings.hasFailedKeyDecrypts(), true);

    // Calling settingsView() and every key getter repeatedly must NEVER trigger synchronous safeStorage.decryptString
    for (let i = 0; i < 10; i++) {
      const view = settings.settingsView();
      assert.equal(view.keychainEncrypted, false, 'settingsView should reflect failed keychain decryption');
      assert.equal(view.hasSessionOnlyKeys, false);
      assert.equal(settings.currentSettings().apiKey, '');
      assert.equal(settings.llmApiKey(), '');
      assert.equal(settings.openaiApiKey(), '');
      assert.equal(settings.qwenApiKey(), '');
      assert.equal(settings.imageGenApiKey(), '');
      assert.equal(settings.ttsApiKey(), '');
    }
    assert.equal(decryptSyncCalls, 0, 'failed async decrypts must not fall back to repeated sync decryptString storms');

    // Sync-only fallback path (when decryptStringAsync is absent) must also negative-cache after 1 attempt
    allowAsyncDecrypt = false;
    decryptAsyncCalls = 0;
    decryptSyncCalls = 0;
    await writeFile(
      path.join(dir, 'settings.json'),
      JSON.stringify({ apiKey: { encrypted: true, value: badGemini } }),
      'utf8',
    );
    await settings.loadSettings();
    assert.equal(decryptSyncCalls, 0);
    settings.settingsView();
    settings.settingsView();
    settings.settingsView();
    assert.equal(decryptSyncCalls, 1, 'sync decryptString failure must be negative-cached after first failure');
    assert.equal(settings.hasFailedKeyDecrypts(), true);
    assert.equal(settings.settingsView().keychainEncrypted, false);

    // Replacing the failed key clears it from failedDecrypts via pruneKeyCaches and restores keychainEncrypted
    allowAsyncDecrypt = true;
    failDecrypt = false;
    await settings.updateSettings({ apiKey: 'fixture-g-recovered-9999' });
    assert.equal(encryptCalls, 1);
    assert.equal(settings.hasFailedKeyDecrypts(), false);
    assert.equal(settings.settingsView().keychainEncrypted, true);
    assert.equal(settings.currentSettings().apiKey, 'fixture-g-recovered-9999');

    // Reloading clean settings resets failedDecrypts
    await writeFile(path.join(dir, 'settings.json'), '{}', 'utf8');
    await settings.loadSettings();
    assert.equal(settings.hasFailedKeyDecrypts(), false);
    assert.equal(settings.settingsView().keychainEncrypted, true);
  } finally {
    modAny._load = origLoad;
    if (prevCache) require.cache[settingsPath] = prevCache;
    else delete require.cache[settingsPath];
    if (prevTestRoot === undefined) delete process.env.SETTINGS_TEST_ROOT;
    else process.env.SETTINGS_TEST_ROOT = prevTestRoot;
    await rm(dir, { recursive: true, force: true });
  }
});

// ── P1-4: Windows shortcut reserved hotkeys & modifier conflict normalization ─

test('P1-4: shortcuts normalize Command/Control/CommandOrControl on non-darwin, block Windows system hotkeys, and catch conflicts', () => {
  // Modifier normalization on win32 / linux vs darwin
  assert.equal(normalizePlatformAccelerator('Alt+Command+H', 'win32'), 'Control+Alt+H');
  assert.equal(normalizePlatformAccelerator('Alt+CommandOrControl+H', 'win32'), 'Control+Alt+H');
  assert.equal(normalizePlatformAccelerator('Control+Alt+H', 'win32'), 'Control+Alt+H');
  assert.equal(normalizePlatformAccelerator('Shift+Control+Z', 'win32'), 'Control+Shift+Z');
  assert.equal(normalizePlatformAccelerator('Shift+Command+Z', 'win32'), 'Control+Shift+Z');
  assert.equal(toPlatformAccelerator('Alt+Command+1', 'win32'), 'Control+Alt+1');
  assert.equal(toPlatformAccelerator('Alt+Command+1', 'darwin'), 'Alt+Command+1');
  assert.equal(formatAcceleratorForPlatform('Control+Shift+Z', 'win32'), 'Ctrl+Shift+Z');

  // Non-darwin blocks all required Windows/Linux reserved system shortcuts
  const blockedWin = [
    'Control+C',
    'Control+V',
    'Control+X',
    'Control+A',
    'Control+Z',
    'Control+Y',
    'Control+W',
    'Control+Q',
    'Shift+Control+Z',
    'Control+Shift+Z',
    'Alt+F4',
    'Alt+Tab',
    'Command+C',
    'CommandOrControl+V',
    'Shift+Command+Z',
    'Control+,',
  ];
  for (const acc of blockedWin) {
    assert.equal(validateShortcutAccelerator(acc, 'win32').ok, false, `win32 must reject ${acc}`);
    assert.equal(validateShortcutAccelerator(acc, 'linux').ok, false, `linux must reject ${acc}`);
  }

  // Recorded KeyboardEvent on Windows rejects Ctrl+C and Alt+F4, accepts Ctrl+Alt+K
  assert.equal(
    eventToAccelerator(
      { code: 'KeyC', key: 'c', ctrlKey: true, altKey: false, shiftKey: false, metaKey: false },
      'win32',
    ).kind,
    'invalid',
  );
  assert.equal(
    eventToAccelerator(
      { code: 'F4', key: 'F4', ctrlKey: false, altKey: true, shiftKey: false, metaKey: false },
      'win32',
    ).kind,
    'invalid',
  );
  assert.deepEqual(
    eventToAccelerator(
      { code: 'KeyK', key: 'k', ctrlKey: true, altKey: true, shiftKey: false, metaKey: false },
      'win32',
    ),
    { kind: 'ok', accelerator: 'Control+Alt+K' },
  );

  // Conflict detection normalizes Control+Alt+H against default Alt+Command+H on win32, distinct on darwin
  assert.equal(findShortcutConflict(SHORTCUT_DEFAULTS, 'qa.toggle', 'Control+Alt+H', 'win32'), 'hud.toggle');
  assert.equal(findShortcutConflict(SHORTCUT_DEFAULTS, 'hud.toggle', 'Control+Alt+H', 'win32'), null);
  assert.equal(findShortcutConflict(SHORTCUT_DEFAULTS, 'qa.toggle', 'Alt+CommandOrControl+H', 'win32'), 'hud.toggle');
  assert.equal(findShortcutConflict(SHORTCUT_DEFAULTS, 'qa.toggle', 'Control+Alt+H', 'darwin'), null);

  // resolveShortcutBindings deduplicates platform-equivalent bindings & drops reserved bindings on win32
  const resolvedWin = resolveShortcutBindings(
    {
      'qa.toggle': 'Control+Alt+H',
      'pace.toggle': 'Control+C',
    },
    'win32',
  );
  // qa.toggle comes before hud.toggle in SHORTCUT_ACTION_IDS, so hud.toggle duplicate is disabled
  assert.equal(resolvedWin['qa.toggle'], 'Control+Alt+H');
  assert.equal(resolvedWin['hud.toggle'], null);
  assert.equal(resolvedWin['pace.toggle'], SHORTCUT_DEFAULTS['pace.toggle']);

  // Platform-equivalent binding to default is not treated as customized
  assert.equal(isShortcutCustomized({ ...SHORTCUT_DEFAULTS, 'hud.toggle': 'Control+Alt+H' }, 'hud.toggle', 'win32'), false);
  assert.equal(isShortcutCustomized({ ...SHORTCUT_DEFAULTS, 'hud.toggle': 'Control+Alt+H' }, 'hud.toggle', 'darwin'), true);
});

test('P1-4: settings.ts updateSettings blocks Windows reserved shortcuts and platform-equivalent conflicts', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'auro-audit-p1-4-win-'));
  const prevRoot = process.env.SETTINGS_TEST_ROOT;
  const origPlatformDesc = Object.getOwnPropertyDescriptor(process, 'platform');
  process.env.SETTINGS_TEST_ROOT = dir;
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  try {
    const settings = await import('./settings');
    await writeFile(path.join(dir, 'settings.json'), '{}', 'utf8');
    await settings.loadSettings();

    // Reserved Windows system shortcut must be rejected
    await settings.updateSettings({ shortcuts: { 'hud.toggle': 'Control+C' } });
    assert.equal(settings.shortcutBindings()['hud.toggle'], SHORTCUT_DEFAULTS['hud.toggle']);

    // Single-key conflict: Control+Alt+H collides with default Alt+Command+H (hud.toggle) on win32
    await settings.updateSettings({ shortcuts: { 'qa.toggle': 'Control+Alt+H' } });
    assert.equal(settings.shortcutBindings()['qa.toggle'], SHORTCUT_DEFAULTS['qa.toggle']);

    // Multi-key patch with platform-equivalent duplicates must deduplicate
    await settings.updateSettings({
      shortcuts: {
        'hud.modeGuidance': 'Alt+Command+9',
        'hud.modeVerbatim': 'Control+Alt+9',
      },
    });
    assert.equal(settings.shortcutBindings()['hud.modeGuidance'], 'Alt+Command+9');
    assert.equal(settings.shortcutBindings()['hud.modeVerbatim'], SHORTCUT_DEFAULTS['hud.modeVerbatim']);

    // Restoring defaults clears custom overrides cleanly on win32
    await settings.updateSettings({ shortcuts: { ...SHORTCUT_DEFAULTS } });
    assert.deepEqual(settings.shortcutBindings(), SHORTCUT_DEFAULTS);
  } finally {
    if (origPlatformDesc) Object.defineProperty(process, 'platform', origPlatformDesc);
    if (prevRoot === undefined) delete process.env.SETTINGS_TEST_ROOT;
    else process.env.SETTINGS_TEST_ROOT = prevRoot;
    await rm(dir, { recursive: true, force: true });
  }
});

// ── P2-2 & P2-19: HTTPS-only key injection & deleteLlmProfileId wiki reset ───

test('P2-2 & P2-19: settings.ts requires https: for DashScope/env keys and resets wikiCompilerModel when its profile is deleted', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'auro-audit-p2-2-'));
  const prevEnv = {
    SETTINGS_TEST_ROOT: process.env.SETTINGS_TEST_ROOT,
    DASHSCOPE_API_KEY: process.env.DASHSCOPE_API_KEY,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY,
    SILICONFLOW_API_KEY: process.env.SILICONFLOW_API_KEY,
  };
  process.env.SETTINGS_TEST_ROOT = dir;
  process.env.DASHSCOPE_API_KEY = 'fixture-k-env-dashscope-https-only';
  process.env.OPENAI_API_KEY = 'fixture-k-env-openai-https-only';
  process.env.DEEPSEEK_API_KEY = 'fixture-k-env-deepseek-https-only';
  process.env.SILICONFLOW_API_KEY = 'fixture-k-env-siliconflow-https-only';

  try {
    const settings = await import('./settings');
    await writeFile(path.join(dir, 'settings.json'), '{}', 'utf8');
    await settings.loadSettings();

    // P2-2: Plaintext http:// must NEVER match DashScope or receive env/shared API keys
    assert.equal(settings.isDashScopeUrl('https://dashscope.aliyuncs.com/compatible-mode/v1'), true);
    assert.equal(settings.isDashScopeUrl('http://dashscope.aliyuncs.com/compatible-mode/v1'), false);
    assert.equal(settings.isDashScopeUrl('http://dashscope-intl.aliyuncs.com/compatible-mode/v1'), false);

    assert.equal(settings.llmKeyInfo('http://dashscope.aliyuncs.com/compatible-mode/v1').key, '');
    assert.equal(settings.llmKeyInfo('http://api.openai.com/v1').key, '');
    assert.equal(settings.llmKeyInfo('http://api.deepseek.com/v1').key, '');
    assert.equal(settings.llmKeyInfo('http://api.siliconflow.cn/v1').key, '');
    assert.equal(settings.llmKeyInfo('https://dashscope.aliyuncs.com/compatible-mode/v1').key, 'fixture-k-env-dashscope-https-only');
    assert.equal(settings.llmKeyInfo('https://api.openai.com/v1').key, 'fixture-k-env-openai-https-only');

    // Shared qwenApiKey must also not leak to plaintext http:// DashScope URLs
    await settings.updateSettings({
      coach: {
        qwenBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        qwenApiKey: 'fixture-k-saved-qwen-secret',
      },
    });
    assert.equal(settings.llmKeyInfo('http://dashscope.aliyuncs.com/compatible-mode/v1').key, '');
    assert.equal(
      settings.ttsKeyInfo({
        ...settings.ttsSettings(),
        provider: 'qwen',
        qwenBaseUrl: 'http://dashscope.aliyuncs.com',
      }).key,
      '',
    );
    assert.equal(
      settings.imageGenKeyInfo({
        ...settings.imageGenSettings(),
        provider: 'openai',
        openaiBaseUrl: 'http://dashscope.aliyuncs.com/compatible-mode/v1',
      }).key,
      '',
    );

    // P2-19: Deleting a profile referenced by wikiCompilerModel resets wikiCompilerModel to null
    await settings.updateSettings({
      upsertLlmProfile: {
        id: 'prof-wiki-del',
        name: 'Wiki Custom Profile',
        provider: 'openai',
        baseUrl: 'https://api.deepseek.com/v1',
        model: 'deepseek-chat',
        activate: false,
      },
    });
    await settings.updateSettings({
      upsertLlmProfile: {
        id: 'prof-wiki-keep',
        name: 'Wiki Keep Profile',
        provider: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o-mini',
        activate: false,
      },
    });
    await settings.updateSettings({
      wikiCompilerModel: {
        engine: 'builtin',
        profileId: 'prof-wiki-del',
        model: 'deepseek-chat',
      },
    });
    assert.equal(settings.wikiCompilerModelSettings()?.profileId, 'prof-wiki-del');

    // Deleting an unrelated profile preserves wikiCompilerModel
    await settings.updateSettings({ deleteLlmProfileId: 'prof-wiki-keep' });
    assert.equal(settings.wikiCompilerModelSettings()?.profileId, 'prof-wiki-del');

    // Deleting the referenced profile clears wikiCompilerModel
    await settings.updateSettings({ deleteLlmProfileId: 'prof-wiki-del' });
    assert.equal(settings.wikiCompilerModelSettings(), null);
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await rm(dir, { recursive: true, force: true });
  }
});

// ── P2-3: StagePlayer.pickTargetDisplay skips mirror probe on single display ─

test('P2-3: StagePlayer.pickTargetDisplay skips isAnyDisplayMirrored on single display and probes when multi-display', async () => {
  let displays = [{ id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, internal: true }];
  let mirrorProbeCalls = 0;
  let mirroredResult = false;

  class FakeStageWindow extends EventEmitter {
    webContents = Object.assign(new EventEmitter(), { send: () => {}, focus: () => {} });
    destroyed = false;
    bounds: Electron.Rectangle;
    constructor(opts: { x: number; y: number; width: number; height: number }) {
      super();
      this.bounds = { x: opts.x, y: opts.y, width: opts.width, height: opts.height };
    }
    isDestroyed() {
      return this.destroyed;
    }
    setTitle() {}
    setBounds(b: Electron.Rectangle) {
      this.bounds = b;
    }
    show() {}
    focus() {}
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
        isAnyDisplayMirrored: async () => {
          mirrorProbeCalls += 1;
          return mirroredResult;
        },
      };
    }
    if (request === './pages') {
      return { loadPage: async () => {} };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    const { StagePlayer } = require('./stage') as typeof import('./stage');
    const stage = new StagePlayer({ preload: '/tmp/preload.js' });

    // 1. Single display: zero mirror probe calls
    await stage.startStudioHtml({ studioId: 'st-single', htmlPath: '/tmp/a.html', name: 'A', total: 2 });
    assert.equal(mirrorProbeCalls, 0, 'single-display launch must not invoke isAnyDisplayMirrored');
    assert.equal(stage.closeIfStudio(), true);
    assert.equal(stage.active, false);

    // 2. Multi-display: invokes mirror probe once
    displays = [
      { id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, internal: true },
      { id: 2, bounds: { x: 1440, y: 0, width: 1920, height: 1080 }, internal: false },
    ];
    mirroredResult = false;
    await stage.startStudioHtml({ studioId: 'st-dual', htmlPath: '/tmp/b.html', name: 'B', total: 2 });
    assert.equal(mirrorProbeCalls, 1, 'multi-display launch should invoke isAnyDisplayMirrored');
    stage.close();
  } finally {
    modAny._load = origLoad;
    if (prevStage) require.cache[stagePath] = prevStage;
    else delete require.cache[stagePath];
  }
});

// ── P2-6: window-state.ts clamps minWidth/minHeight to small workAreas ───────

test('P2-6: prepWindowBounds dynamically clamps minWidth/minHeight to workArea on low-res / high-DPI screens', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'auro-audit-winstate-'));
  let mockWorkArea = { x: 0, y: 0, width: 853, height: 440 }; // 1280x720 @ 150% DPI

  const modAny = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = modAny._load;
  const wsPath = require.resolve('./window-state');
  const prevWs = require.cache[wsPath];
  delete require.cache[wsPath];

  modAny._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === 'electron') {
      return {
        app: { getPath: () => dir },
        screen: {
          getCursorScreenPoint: () => ({ x: 10, y: 10 }),
          getDisplayNearestPoint: () => ({ workArea: mockWorkArea }),
          getDisplayMatching: () => ({ workArea: mockWorkArea }),
        },
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    const ws = require('./window-state') as typeof import('./window-state');

    // 1. High-DPI 1280x720@150% (853x440 logical workArea)
    const small = ws.prepWindowBounds();
    assert.equal(small.minWidth, 853);
    assert.equal(small.minHeight, 440);
    assert.equal(small.width, 853);
    assert.equal(small.height, 440);
    assert.ok(small.x >= mockWorkArea.x && small.x + small.width <= mockWorkArea.x + mockWorkArea.width);
    assert.ok(small.y >= mockWorkArea.y && small.y + small.height <= mockWorkArea.y + mockWorkArea.height);

    // 2. 1366x768@125% (1092x574 logical workArea)
    mockWorkArea = { x: 0, y: 0, width: 1092, height: 574 };
    const med = ws.prepWindowBounds();
    assert.equal(med.minWidth, 1080);
    assert.equal(med.minHeight, 574);
    assert.equal(med.width, 1080);
    assert.equal(med.height, 574);

    // 3. Saved large window restored onto small workArea still clamps minWidth/minHeight & bounds
    await writeFile(
      path.join(dir, 'window-state.json'),
      JSON.stringify({ version: 2, x: 50, y: 50, width: 1440, height: 900 }),
      'utf8',
    );
    mockWorkArea = { x: 0, y: 0, width: 853, height: 440 };
    const restoredSmall = ws.prepWindowBounds();
    assert.equal(restoredSmall.minWidth, 853);
    assert.equal(restoredSmall.minHeight, 440);
    assert.equal(restoredSmall.width, 853);
    assert.equal(restoredSmall.height, 440);

    // 4. Standard 1920x1080 screen preserves full 1080x680 min bounds
    mockWorkArea = { x: 0, y: 0, width: 1920, height: 1040 };
    const standard = ws.prepWindowBounds();
    assert.equal(standard.minWidth, 1080);
    assert.equal(standard.minHeight, 680);
    assert.equal(standard.width, 1440);
    assert.equal(standard.height, 900);
  } finally {
    modAny._load = origLoad;
    if (prevWs) require.cache[wsPath] = prevWs;
    else delete require.cache[wsPath];
    await rm(dir, { recursive: true, force: true });
  }
});

// ── P1-1, P1-2, P1-5, P1-6, P2-1, P2-4: Behavioral main.ts integration tests ─

test('P1-1, P1-2, P1-5, P1-6, P2-1, P2-4: main.ts end-to-end IPC, mirror-fuse optimistic hide, liveDeck recovery, studio cleanup, win32 URL trust, and crash/quit guards', async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'auro-audit-main-'));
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

  const appEmitter = new EventEmitter();
  const screenEmitter = new EventEmitter();
  const ipcHandlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  const ipcOnHandlers = new Map<string, Array<(event: unknown, ...args: unknown[]) => void>>();

  let displays = [
    {
      id: 1,
      internal: true,
      label: 'Built-in',
      bounds: { x: 0, y: 0, width: 1440, height: 900 },
      workArea: { x: 0, y: 25, width: 1440, height: 875 },
    },
  ];
  let probeHandler: () => Promise<'mirrored' | 'extended' | 'unknown'> = async () => 'extended';
  let probeCalls = 0;
  let unregisterAllCalls = 0;
  let registerCalls = 0;
  let quitCalls = 0;
  let stageStartMode: 'ok' | 'fail' | 'cancel' = 'ok';
  const refs: {
    bridge: (EventEmitter & { start: () => void; stop: () => void }) | null;
    stage: FakeStagePlayer | null;
    pacer: { forgotten: string[] } | null;
    studio: { project: { id: string; title: string; slides: Array<{ skip?: boolean }> } | null; reloadCalls: number } | null;
    wikiShutdownGate: Promise<void> | null;
    releaseWikiShutdown: (() => void) | null;
  } = {
    bridge: null,
    stage: null,
    pacer: null,
    studio: null,
    wikiShutdownGate: null,
    releaseWikiShutdown: null,
  };

  const deckAPath = path.join(tmpRoot, 'DeckA.pptx');
  const deckA = makeDeck('aabbccddeeff', 'DeckA.pptx', deckAPath, 'Deck A 核心结论');
  const studioProjectId = 'st-demo-1234';
  const studioHtmlDir = path.join(process.env.STUDIO_TEST_ROOT, studioProjectId, 'deck');
  const studioHtmlPath = path.join(studioHtmlDir, 'index.html');
  await mkdir(studioHtmlDir, { recursive: true });
  await writeFile(studioHtmlPath, '<html><body><section>Studio</section></body></html>', 'utf8');
  const studioPreviewDeck = makeDeck('112233445566', 'Studio 方案', studioHtmlPath, 'Studio 预览结论');
  studioPreviewDeck.studio = {
    studioId: studioProjectId,
    htmlPath: studioHtmlPath,
    syncedAt: new Date().toISOString(),
  };

  class FakeStagePlayer extends EventEmitter {
    active = false;
    isOpeningOrActive = false;
    current: { studioId?: string; deckId?: string; sourcePath: string; slide: number; total: number; name: string } | null = null;
    closeIfStudioCalls = 0;
    isStageSender() {
      return false;
    }
    stageState() {
      return this.active ? this.current : null;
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
    async start(sourcePath: string, deck: Deck | null, fromSlide = 1) {
      if (stageStartMode === 'fail') throw new Error('stage start failed');
      if (stageStartMode === 'cancel') {
        this.active = false;
        this.current = null;
        return;
      }
      this.active = true;
      this.isOpeningOrActive = true;
      this.current = {
        deckId: deck?.id,
        studioId: deck?.studio?.studioId,
        sourcePath: path.resolve(sourcePath),
        slide: fromSlide,
        total: deck?.slides.length ?? 1,
        name: deck?.name ?? path.basename(sourcePath),
      };
      this.emit('state', this.pptState());
    }
    async startStudioHtml(params: {
      studioId: string;
      htmlPath: string;
      name: string;
      total: number;
      deckId?: string;
      fromSlide?: number;
    }) {
      if (stageStartMode === 'fail') throw new Error('studio stage start failed');
      if (stageStartMode === 'cancel') {
        this.active = false;
        this.current = null;
        return;
      }
      this.active = true;
      this.isOpeningOrActive = true;
      this.current = {
        studioId: params.studioId,
        deckId: params.deckId,
        sourcePath: path.resolve(params.htmlPath),
        slide: params.fromSlide ?? 1,
        total: params.total,
        name: params.name,
      };
      this.emit('state', this.pptState());
    }
    closeIfMatching(match: { deckId?: string; studioId?: string }) {
      if (!this.current) return false;
      if ((match.deckId && this.current.deckId === match.deckId) || (match.studioId && this.current.studioId === match.studioId)) {
        this.close();
        return true;
      }
      return false;
    }
    closeIfStudio() {
      this.closeIfStudioCalls += 1;
      if (!this.current?.studioId) return false;
      this.close();
      return true;
    }
    close() {
      const last = this.current;
      this.active = false;
      this.isOpeningOrActive = false;
      this.current = null;
      if (last) {
        this.emit('closed', { path: last.sourcePath, slide: last.slide });
        this.emit('state', { kind: 'none' });
      }
    }
    refocusIfActive() {}
  }

  class MockWindow extends EventEmitter {
    sent: Array<{ channel: string; payload: unknown }> = [];
    webContents: EventEmitter & {
      send: (ch: string, payload: unknown) => void;
      isDestroyed: () => boolean;
      getURL: () => string;
      mainFrame: { parent: null; url: string };
      setWindowOpenHandler: () => void;
    };
    destroyed = false;
    visible = false;
    hideCalls = 0;
    pos: [number, number] = [100, 100];
    bounds = { x: 100, y: 100, width: 680, height: 200 };
    pageName = '';

    constructor() {
      super();
      const self = this;
      this.webContents = Object.assign(new EventEmitter(), {
        send: (ch: string, payload: unknown) => {
          self.sent.push({ channel: ch, payload });
        },
        isDestroyed: () => self.destroyed,
        getURL: () => self.webContents.mainFrame.url,
        mainFrame: { parent: null, url: '' },
        setWindowOpenHandler: () => {},
      });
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
    isMaximized() {
      return false;
    }
    isFullScreen() {
      return false;
    }
    getNormalBounds() {
      return this.bounds;
    }
    getBounds() {
      return this.bounds;
    }
    getPosition(): [number, number] {
      return this.pos;
    }
    setPosition(x: number, y: number) {
      this.pos = [x, y];
      this.bounds = { ...this.bounds, x, y };
    }
    setContentProtection() {}
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setIgnoreMouseEvents() {}
    setBounds(b: Electron.Rectangle) {
      this.bounds = { ...b };
      this.pos = [b.x, b.y];
    }
    show() {
      this.visible = true;
    }
    showInactive() {
      this.visible = true;
    }
    hide() {
      this.visible = false;
      this.hideCalls += 1;
    }
    focus() {}
    moveTop() {}
    loadFile() {
      return Promise.resolve();
    }
    loadURL() {
      return Promise.resolve();
    }
    destroy() {
      this.destroyed = true;
      this.visible = false;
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

  const fakeScreen = Object.assign(screenEmitter, {
    getAllDisplays: () => displays,
    getPrimaryDisplay: () => displays[0],
    getDisplayNearestPoint: () => displays[0],
    getDisplayMatching: () => displays[0],
    getCursorScreenPoint: () => ({ x: 120, y: 120 }),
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
  const modAny = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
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
          getPath: () => tmpRoot,
          setName: () => {},
          setPath: () => {},
          setAppUserModelId: () => {},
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
          register: () => {
            registerCalls += 1;
            return true;
          },
          unregisterAll: () => {
            unregisterAllCalls += 1;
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
        loadPage: async (win: MockWindow, page: string) => {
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
        probeDisplayMirroring: async () => {
          probeCalls += 1;
          return probeHandler();
        },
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
    if (request === './deck-store') {
      const actual = origLoad.call(this, request, parent, isMain) as typeof import('./deck-store');
      return {
        ...actual,
        findDeckFor: async (_name: string, p: string) =>
          path.resolve(p) === path.resolve(deckAPath) ? deckA : null,
      };
    }
    if (request === './stage') {
      const actual = origLoad.call(this, request, parent, isMain) as typeof import('./stage');
      return {
        ...actual,
        StagePlayer: class extends FakeStagePlayer {
          constructor() {
            super();
            refs.stage = this;
          }
        },
      };
    }
    if (request === './pacer') {
      const actual = origLoad.call(this, request, parent, isMain) as typeof import('./pacer');
      return {
        ...actual,
        Pacer: class extends actual.Pacer {
          forgotten: string[] = [];
          constructor(getSource: () => { ppt: PptState; deck: Deck | null }) {
            super(getSource);
            refs.pacer = this;
          }
          override forget(deckId: string): void {
            this.forgotten.push(deckId);
            super.forget(deckId);
          }
        },
      };
    }
    if (request === './studio-service') {
      const actual = origLoad.call(this, request, parent, isMain) as typeof import('./studio-service');
      return {
        ...actual,
        StudioService: class extends actual.StudioService {
          reloadCalls = 0;
          constructor() {
            super();
            refs.studio = this as unknown as typeof refs.studio;
          }
          override buildPreviewDeck() {
            return studioPreviewDeck;
          }
          override async reloadAfterStorageCleanup() {
            this.reloadCalls += 1;
            this.project = null;
          }
        },
      };
    }
    if (request === './wiki-service') {
      const actual = origLoad.call(this, request, parent, isMain) as typeof import('./wiki-service');
      return {
        ...actual,
        WikiService: class extends actual.WikiService {
          override async shutdown() {
            if (refs.wikiShutdownGate) await refs.wikiShutdownGate;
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
    const mainMod = require('./main') as {
      isTrustedAppUrl: (
        rawUrl: string | undefined | null,
        opts?: { rendererDirs?: readonly string[]; platform?: NodeJS.Platform },
      ) => boolean;
      isFilePathInsideTrustedDirs: (
        filePath: string,
        trustedDirs: readonly string[],
        platform?: NodeJS.Platform,
      ) => boolean;
    };

    // Wait for startup to create hud, mini, prep windows
    const deadline = Date.now() + 3000;
    while (createdWindows.length < 3 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(createdWindows.length, 3);
    const hudWin = createdWindows.find((w) => w.pageName === 'hud')!;
    const miniWin = createdWindows.find((w) => w.pageName === 'mini')!;
    const prepWin = createdWindows.find((w) => w.pageName === 'prep')!;
    assert.ok(hudWin && miniWin && prepWin);

    const makeEvent = (win: MockWindow) => ({
      sender: win.webContents,
      senderFrame: win.webContents.mainFrame,
    });

    // ── P2-1: isTrustedAppUrl win32 case-insensitivity & symlink escape guard ──
    assert.equal(
      mainMod.isTrustedAppUrl('file:///C:/App/Build/renderer/prep.html', {
        rendererDirs: ['c:\\app\\build\\renderer'],
        platform: 'win32',
      }),
      true,
    );
    assert.equal(
      mainMod.isTrustedAppUrl('file:///c:/APP/BUILD/RENDERER/mini.html', {
        rendererDirs: ['C:\\App\\Build\\renderer'],
        platform: 'win32',
      }),
      true,
    );
    assert.equal(
      mainMod.isTrustedAppUrl('file:///C:/App/Build/renderer-evil/prep.html', {
        rendererDirs: ['c:\\app\\build\\renderer'],
        platform: 'win32',
      }),
      false,
    );
    assert.equal(
      mainMod.isTrustedAppUrl('file:///C:/App/Build/renderer/../secret.txt', {
        rendererDirs: ['c:\\app\\build\\renderer'],
        platform: 'win32',
      }),
      false,
    );
    // Symlink escape inside a trusted dir must be rejected
    const trustBase = path.join(tmpRoot, 'trusted-renderer');
    const outsideFile = path.join(tmpRoot, 'outside-secret.html');
    await mkdir(trustBase, { recursive: true });
    await writeFile(outsideFile, 'secret', 'utf8');
    const symEscape = path.join(trustBase, 'escape.html');
    await symlink(outsideFile, symEscape);
    assert.equal(mainMod.isFilePathInsideTrustedDirs(symEscape, [trustBase]), false);

    // ── P1-1: Mini pace:get / pace:advance permissions + did-finish-load + pace-state / prep-state sync ──
    miniWin.sent.length = 0;
    miniWin.webContents.emit('did-finish-load');
    const initChannels = miniWin.sent.map((m) => m.channel);
    assert.ok(initChannels.includes('live-state'));
    assert.ok(initChannels.includes('meeting-state'));
    assert.ok(initChannels.includes('pace-state'), 'miniWindow did-finish-load must push pace-state');
    assert.ok(initChannels.includes('prep-state'), 'miniWindow did-finish-load must push prep-state');

    const paceGet = ipcHandlers.get('pace:get')!;
    const paceAdvance = ipcHandlers.get('pace:advance')!;
    assert.doesNotThrow(() => paceGet(makeEvent(miniWin)));
    assert.doesNotThrow(() => paceGet(makeEvent(prepWin)));
    assert.doesNotThrow(() => paceAdvance(makeEvent(miniWin)));
    assert.throws(() => paceGet(makeEvent(hudWin)), /Unauthorized IPC sender/);
    assert.throws(() => paceAdvance(makeEvent(hudWin)), /Unauthorized IPC sender/);

    // Updating meetingDefaultMode pushes prep-state to miniWindow; unrelated updates do not spam miniWindow
    const settingsUpdate = ipcHandlers.get('settings:update')!;
    miniWin.sent.length = 0;
    await settingsUpdate(makeEvent(prepWin), { coach: { meetingDefaultMode: 'offline' } });
    assert.equal(
      miniWin.sent.filter((m) => m.channel === 'prep-state').length,
      1,
      'changing meetingDefaultMode must sync prep-state to miniWindow',
    );
    miniWin.sent.length = 0;
    await settingsUpdate(makeEvent(prepWin), { concurrency: 5 });
    assert.equal(
      miniWin.sent.filter((m) => m.channel === 'prep-state').length,
      0,
      'unrelated prep updates must not spam prep-state to miniWindow',
    );

    // ── P1-2: Optimistic hide on 1 logical display, zero debounce, drag cleanup, and no workArea flicker ──
    const setHudHidden = ipcHandlers.get('live:set-hud-hidden')!;
    await setHudHidden(makeEvent(prepWin), false);
    const collapseMini = ipcHandlers.get('live:collapse-mini')!;
    await collapseMini(makeEvent(prepWin));
    assert.equal(hudWin.visible, true);
    assert.equal(miniWin.visible, true);

    // Start dragging mini window before display-removed
    for (const fn of ipcOnHandlers.get('mini:drag') ?? []) fn(makeEvent(miniWin), 'start');

    let releaseProbe!: (res: 'mirrored' | 'extended') => void;
    probeHandler = () =>
      new Promise<'mirrored' | 'extended'>((resolve) => {
        releaseProbe = resolve;
      });
    const probeBefore = probeCalls;
    displays = [displays[0]]; // 1 logical display (mirrors / Windows Duplicate)
    screenEmitter.emit('display-removed');

    // Synchronously hidden with ZERO debounce even when displays.length === 1
    assert.equal(hudWin.visible, false, 'cardsHud must optimistically hide on display-removed even with 1 logical display');
    assert.equal(miniWin.visible, false, 'miniWindow must optimistically hide on display-removed even with 1 logical display');
    assert.equal(probeCalls, probeBefore + 1, 'display-removed must probe immediately with zero debounce');

    // While probe is in flight, attempting to unhide HUD must not prematurely show it
    await setHudHidden(makeEvent(prepWin), false);
    assert.equal(hudWin.visible, false, 'optimistic hide guard must keep HUD hidden until probe finishes');

    // Resolve as extended -> HUD and mini restore cleanly
    releaseProbe('extended');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(hudWin.visible, true);
    assert.equal(miniWin.visible, true);

    // Normal extended-mode workArea-only display-metrics-changed must NOT optimistically hide (no flicker)
    displays = [
      displays[0],
      {
        id: 2,
        internal: false,
        label: 'External',
        bounds: { x: 1440, y: 0, width: 1920, height: 1080 },
        workArea: { x: 1440, y: 0, width: 1920, height: 1040 },
      },
    ];
    probeHandler = async () => 'extended';
    const hideCallsBefore = hudWin.hideCalls;
    screenEmitter.emit('display-metrics-changed', {}, displays[0], ['workArea']);
    assert.equal(hudWin.hideCalls, hideCallsBefore, 'workArea-only change must not optimistically hide HUD');
    assert.equal(hudWin.visible, true);

    // Bounds/scaleFactor change on single display DOES immediately optimistically hide
    displays = [displays[0]];
    probeHandler = () =>
      new Promise<'mirrored' | 'extended'>((resolve) => {
        releaseProbe = resolve;
      });
    screenEmitter.emit('display-metrics-changed', {}, displays[0], ['scaleFactor']);
    assert.equal(hudWin.visible, false, 'scaleFactor change must optimistically hide HUD immediately');
    releaseProbe('extended');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(hudWin.visible, true);

    // ── P1-5: Stage exit restores liveDeck from bridgePpt; failed/cancelled start rolls back liveDeck & mode ──
    const bridgeInst = refs.bridge;
    const stageInst = refs.stage;
    const studioInst = refs.studio;
    const pacerInst = refs.pacer;
    assert.ok(bridgeInst && stageInst && studioInst && pacerInst);
    bridgeInst.emit('state', { kind: 'edit', slide: 1, total: 2, name: 'DeckA.pptx', path: deckAPath });
    await new Promise((r) => setTimeout(r, 25));

    // Switch mode to guidance, then fail studio preview start -> mode and liveDeck must roll back
    const setMode = ipcHandlers.get('live:set-mode')!;
    await setMode(makeEvent(prepWin), 'guidance');
    studioInst.project = { id: studioProjectId, title: 'Studio 方案', slides: [{}, {}] };
    const startPreviewShow = ipcHandlers.get('studio:start-preview-show')!;

    stageStartMode = 'fail';
    await assert.rejects(async () => {
      await startPreviewShow(makeEvent(prepWin), 1);
    }, /studio stage start failed/);
    const liveGet = ipcHandlers.get('live:get')!;
    assert.equal((liveGet(makeEvent(prepWin)) as { mode: string }).mode, 'guidance', 'failed stage start must roll back mode');

    // Cancelled start (returns without becoming active) also rolls back mode & restores DeckA
    stageStartMode = 'cancel';
    await startPreviewShow(makeEvent(prepWin), 1);
    assert.equal((liveGet(makeEvent(prepWin)) as { mode: string }).mode, 'guidance', 'cancelled stage start must roll back mode');

    // Successful Studio preview show overwrites liveDeck; closing Stage restores DeckA for PowerPoint show
    stageStartMode = 'ok';
    await startPreviewShow(makeEvent(prepWin), 1);
    assert.equal(stageInst.active, true);
    // Also verify pacer-state reaches miniWindow when pace toggles during timed show
    miniWin.sent.length = 0;
    await ipcHandlers.get('pace:toggle')!(makeEvent(prepWin));
    assert.ok(
      miniWin.sent.some((m) => m.channel === 'pace-state'),
      'pacer.on(changed) must broadcast pace-state to miniWindow',
    );

    // Exit Studio Stage -> stage.on('closed') restores DeckA from bridgePpt
    stageInst.close();
    await new Promise((r) => setTimeout(r, 30));

    // PowerPoint starts slideshow on the SAME already-open DeckA.pptx path -> HUD receives DeckA cards
    hudWin.sent.length = 0;
    bridgeInst.emit('state', { kind: 'show', slide: 1, total: 2, name: 'DeckA.pptx', path: deckAPath });
    await new Promise((r) => setTimeout(r, 30));
    const lastHudAfterReturn = hudWin.sent.filter((m) => m.channel === 'hud-status').at(-1)?.payload as
      | { deckName: string | null; slide: { cards?: { guidance?: { headline?: string } } } | null }
      | undefined;
    assert.equal(lastHudAfterReturn?.deckName, 'DeckA.pptx');
    assert.equal(lastHudAfterReturn?.slide?.cards?.guidance?.headline, 'Deck A 核心结论');

    // Direct bridge takeover (show on same DeckA.pptx while Studio Stage is open) closes Stage and restores DeckA
    await startPreviewShow(makeEvent(prepWin), 1);
    assert.equal(stageInst.active, true);
    hudWin.sent.length = 0;
    bridgeInst.emit('state', { kind: 'show', slide: 2, total: 2, name: 'DeckA.pptx', path: deckAPath });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(stageInst.active, false);
    const lastHudAfterTakeover = hudWin.sent.filter((m) => m.channel === 'hud-status').at(-1)?.payload as
      | { deckName: string | null; slide: { index?: number; cards?: { guidance?: { headline?: string } } } | null }
      | undefined;
    assert.equal(lastHudAfterTakeover?.deckName, 'DeckA.pptx');
    assert.equal(lastHudAfterTakeover?.slide?.index, 2);
    assert.equal(lastHudAfterTakeover?.slide?.cards?.guidance?.headline, 'Deck A 核心结论 2');

    // ── P1-6: data:clear-storage('studio') closes Studio stage, forgets pacer, clears Studio liveDeck & syncs ──
    bridgeInst.emit('state', { kind: 'none' });
    await new Promise((r) => setTimeout(r, 20));
    await startPreviewShow(makeEvent(prepWin), 1);
    assert.equal(stageInst.active, true);
    const prevCloseStudioCalls = stageInst.closeIfStudioCalls;
    pacerInst.forgotten.length = 0;
    hudWin.sent.length = 0;

    await ipcHandlers.get('data:clear-storage')!(makeEvent(prepWin), 'studio');
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(stageInst.closeIfStudioCalls > prevCloseStudioCalls, 'onStudioChanged must call stage.closeIfStudio()');
    assert.equal(stageInst.active, false, 'Studio stage must be closed on studio cleanup');
    assert.ok(pacerInst.forgotten.includes(studioPreviewDeck.id), 'onStudioChanged must forget Studio preview deck in pacer');
    assert.ok(studioInst.reloadCalls >= 1);
    const hudAfterStudioClear = hudWin.sent.filter((m) => m.channel === 'hud-status').at(-1)?.payload as
      | { deckName: string | null }
      | undefined;
    assert.equal(hudAfterStudioClear?.deckName, null, 'HUD liveDeck must be cleared after studio storage cleanup');

    // ── P2-4: prepWindow render-process-gone recovery & before-quit immediate shortcut unregister ──
    const expandMini = ipcHandlers.get('live:expand-mini')!;
    await expandMini(makeEvent(miniWin));
    assert.equal(prepWin.visible, true);
    const setRecShortcuts = ipcHandlers.get('shortcuts:set-recording')!;
    await setRecShortcuts(makeEvent(prepWin), true);
    const registerBeforeCrash = registerCalls;
    const windowsBeforeCrash = createdWindows.length;

    prepWin.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
    assert.equal(prepWin.destroyed, true, 'crashed prepWindow must be destroyed');
    assert.equal(quitCalls, 0, 'prepWindow crash recovery must not quit the app');
    assert.ok(registerCalls > registerBeforeCrash, 'prepWindow crash must immediately restore suspended shortcuts');

    // Auto-recreate fires after 150ms backoff
    await new Promise((r) => setTimeout(r, 220));
    assert.equal(createdWindows.length, windowsBeforeCrash + 1, 'prepWindow must auto-recreate after renderer crash');
    const recoveredPrep = createdWindows[createdWindows.length - 1];
    assert.equal(recoveredPrep.pageName, 'prep');
    assert.equal(recoveredPrep.destroyed, false);

    // before-quit must immediately unregisterAll global shortcuts BEFORE async teardown settles
    refs.wikiShutdownGate = new Promise<void>((resolve) => {
      refs.releaseWikiShutdown = resolve;
    });
    const unregBeforeQuit = unregisterAllCalls;
    let prevented = false;
    appEmitter.emit('before-quit', { preventDefault: () => { prevented = true; } });
    assert.equal(prevented, true);
    assert.equal(
      unregisterAllCalls,
      unregBeforeQuit + 1,
      'before-quit must immediately call globalShortcut.unregisterAll() before async teardown completes',
    );
    refs.releaseWikiShutdown?.();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(quitCalls, 1);
    appEmitter.emit('will-quit');
  } finally {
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
    await rm(tmpRoot, { recursive: true, force: true });
  }
});
