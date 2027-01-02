import assert from 'node:assert/strict';
import { execFileSync, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import Module from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import * as vm from 'node:vm';
import JSZip from 'jszip';
import { parse as parseHtml, type DefaultTreeAdapterTypes } from 'parse5';
import { readBriefFile } from './brief-reader';
import { startStudioMcpServer } from './codex-cli';
import { deckDir } from './deck-store';
import { ensureGeminiExplicitCache, resetGeminiExplicitCacheForTest } from './gemini-cache';
import { listModels, pingModel } from './llm';
import { resetAgentCapabilityCachesForTest, runAgentTurn } from './llm-agent';
import { isAllowedMeetingMediaRequest } from './meeting-media';
import { resolveTrustedDevUrl } from './pages';
import { POLL_SCRIPT, PowerPointBridge } from './ppt-bridge';
import { openInPowerPoint } from './ppt-export';
import {
  buildStudioCoverHtml,
  buildStudioSectionCoverHtml,
  COVER_FIT_SCRIPT_CSP_HASH,
  setCustomStylesRoot,
} from './ppt-styles';
import {
  imageGenKeyInfo,
  imageGenSettings,
  isDashScopeUrl,
  llmKeyInfo,
  loadSettings,
  openaiApiKey,
  qwenApiKey,
  resolveLlmProfileAuth,
  settingsView,
  ttsKeyInfo,
  ttsSettings,
  updateSettings,
} from './settings';
import { assembleDeckForPptx, buildPptxBuffer } from './studio-pptx-export';
import {
  handleStudioRequest,
  isAllowedStudioFile,
  resolveStudioMediaCorsOrigin,
  resolveStudioUrlToFilePath,
  serveStudioMediaFile,
  studioResponseHeaders,
} from './studio-protocol';
import { studioDeckDir, studioProjectDir, writeDeckHtmlFromProject, writeDeckSidecar } from './studio-store';
import { importCustomStyleFromZipBuffer } from './style-archive';
import type { Deck, PptState, StudioProject } from './types';
import { createWiki, removeWikiRawFile, wikiDir, writeWikiRawFile } from './wiki-store';

const REPO_ROOT = path.resolve(__dirname, '..');

let tmpRoot = '';
const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = [
  'SETTINGS_TEST_ROOT',
  'STUDIO_TEST_ROOT',
  'DECK_TEST_ROOT',
  'WIKI_TEST_ROOT',
  'MEETING_TEST_ROOT',
  'PROMPTER_DEV_URL',
  'GEMINI_API_KEY',
  'OPENAI_API_KEY',
  'DASHSCOPE_API_KEY',
  'DEEPSEEK_API_KEY',
  'SILICONFLOW_API_KEY',
] as const;

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'aside-security-hardening-'));
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env.SETTINGS_TEST_ROOT = path.join(tmpRoot, 'settings');
  process.env.STUDIO_TEST_ROOT = path.join(tmpRoot, 'studio');
  process.env.DECK_TEST_ROOT = path.join(tmpRoot, 'decks');
  process.env.WIKI_TEST_ROOT = path.join(tmpRoot, 'wikis');
  process.env.MEETING_TEST_ROOT = path.join(tmpRoot, 'meetings');
  const stylesRoot = path.join(tmpRoot, 'custom-styles');
  setCustomStylesRoot(stylesRoot);
  await Promise.all(
    [
      process.env.SETTINGS_TEST_ROOT,
      process.env.STUDIO_TEST_ROOT,
      process.env.DECK_TEST_ROOT,
      process.env.WIKI_TEST_ROOT,
      process.env.MEETING_TEST_ROOT,
      stylesRoot,
    ].map((d) => mkdir(d, { recursive: true })),
  );
});

after(async () => {
  setCustomStylesRoot(null);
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

function clearApiKeyEnv() {
  delete process.env.GEMINI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  delete process.env.DASHSCOPE_API_KEY;
  delete process.env.DEEPSEEK_API_KEY;
  delete process.env.SILICONFLOW_API_KEY;
}

// ── P1-2: Strict URL hostname parsing & env key isolation ────────────────────

test('P1-2: isDashScopeUrl parses hostname strictly and rejects spoofed paths/suffixes', () => {
  assert.equal(isDashScopeUrl('https://dashscope.aliyuncs.com/compatible-mode/v1'), true);
  assert.equal(isDashScopeUrl('https://dashscope-intl.aliyuncs.com/compatible-mode/v1'), true);
  assert.equal(isDashScopeUrl('https://cn.dashscope.aliyuncs.com/v1'), true);

  assert.equal(isDashScopeUrl('https://evil.com/dashscope.aliyuncs.com/v1'), false);
  assert.equal(isDashScopeUrl('https://dashscope.aliyuncs.com.evil.com/v1'), false);
  assert.equal(isDashScopeUrl('https://notdashscope.aliyuncs.com/v1'), false);
  assert.equal(isDashScopeUrl('https://user:dashscope.aliyuncs.com@evil.com/v1'), false);
  assert.equal(isDashScopeUrl('not-a-valid-url'), false);
});

test('P1-2: envKeyForUrl restricts OPENAI_API_KEY to api.openai.com and prevents host spoofing', async () => {
  await resetSettings();
  process.env.OPENAI_API_KEY = 'fixture-k-env-openai-secret';
  process.env.DASHSCOPE_API_KEY = 'fixture-k-env-dashscope-secret';
  process.env.DEEPSEEK_API_KEY = 'fixture-k-env-deepseek-secret';
  process.env.SILICONFLOW_API_KEY = 'fixture-k-env-siliconflow-secret';

  try {
    // Legitimate hosts receive only their matching env key
    assert.equal(llmKeyInfo('https://api.openai.com/v1').key, 'fixture-k-env-openai-secret');
    assert.equal(llmKeyInfo('https://dashscope.aliyuncs.com/compatible-mode/v1').key, 'fixture-k-env-dashscope-secret');
    assert.equal(llmKeyInfo('https://api.deepseek.com/v1').key, 'fixture-k-env-deepseek-secret');
    assert.equal(llmKeyInfo('https://api.siliconflow.cn/v1').key, 'fixture-k-env-siliconflow-secret');

    // Attacker or unrelated hosts NEVER receive OPENAI_API_KEY or spoofed provider keys
    assert.equal(llmKeyInfo('https://evil.example.com/v1').key, '');
    assert.equal(llmKeyInfo('https://api.openai.com.evil.com/v1').key, '');
    assert.equal(llmKeyInfo('https://evil.com/deepseek.com/v1').key, '');
    assert.equal(llmKeyInfo('https://notdeepseek.com/v1').key, '');
    assert.equal(llmKeyInfo('https://siliconflow.cn.evil.com/v1').key, '');

    // When DashScope/DeepSeek env key is absent, must NOT fall back to OPENAI_API_KEY
    delete process.env.DASHSCOPE_API_KEY;
    delete process.env.DEEPSEEK_API_KEY;
    assert.equal(llmKeyInfo('https://dashscope.aliyuncs.com/compatible-mode/v1').key, '');
    assert.equal(llmKeyInfo('https://api.deepseek.com/v1').key, '');
  } finally {
    clearApiKeyEnv();
  }
});

test('P1-2: llmKeyInfo and listModels/pingModel never leak active profile key to a different baseUrl origin', async () => {
  clearApiKeyEnv();
  await resetSettings();
  await updateSettings({
    upsertLlmProfile: {
      id: 'corp-gateway',
      name: 'Corp Gateway',
      provider: 'openai',
      baseUrl: 'https://gateway.corp.example/v1',
      model: 'gpt-5',
      apiKey: 'fixture-k-corp-secret-9999',
      activate: true,
    },
  });

  // Matching or omitted baseUrl still resolves active profile key
  assert.equal(llmKeyInfo().key, 'fixture-k-corp-secret-9999');
  assert.equal(llmKeyInfo('https://gateway.corp.example/v1').key, 'fixture-k-corp-secret-9999');

  // Explicit unrelated baseUrl must NOT fall back to active profile or legacy mirror stored.llmApiKey
  const foreign = llmKeyInfo('https://attacker.example/v1');
  assert.equal(foreign.key, '');
  assert.equal(foreign.source, 'none');

  // listModels / pingModel with profileId + modified cross-origin baseUrl must NOT reuse profileAuth.key
  await assert.rejects(
    () =>
      listModels({
        profileId: 'corp-gateway',
        provider: 'openai',
        baseUrl: 'https://attacker.example/v1',
      }),
    /还没有配置 API Key/,
  );
  await assert.rejects(
    () =>
      pingModel('gpt-5', {
        profileId: 'corp-gateway',
        provider: 'openai',
        baseUrl: 'https://attacker.example/v1',
      }),
    /还没有配置 API Key/,
  );
});

test('P1-2: changing imageGen.openaiBaseUrl or coach openaiBaseUrl/qwenBaseUrl origin clears saved key', async () => {
  clearApiKeyEnv();
  await resetSettings();

  // 1. imageGen.openaiBaseUrl origin change clears imageApiKey
  await updateSettings({
    imageGen: {
      provider: 'openai',
      openaiBaseUrl: 'https://img-a.example.com/v1',
      apiKey: 'fixture-k-img-a-1111',
    },
  });
  assert.equal(imageGenKeyInfo().key, 'fixture-k-img-a-1111');

  // Same-origin path update preserves key
  await updateSettings({
    imageGen: {
      openaiBaseUrl: 'https://img-a.example.com/v2',
    },
  });
  assert.equal(imageGenKeyInfo().key, 'fixture-k-img-a-1111');

  // Different origin without new apiKey clears saved key
  await updateSettings({
    imageGen: {
      openaiBaseUrl: 'https://img-b.attacker.example/v1',
    },
  });
  assert.equal(imageGenKeyInfo().key, '');
  assert.equal(imageGenKeyInfo().hasOwnKey, false);

  // Different origin WITH a new apiKey in the same patch stores the new key
  await updateSettings({
    imageGen: {
      openaiBaseUrl: 'https://img-c.example.com/v1',
      apiKey: 'fixture-k-img-c-2222',
    },
  });
  assert.equal(imageGenKeyInfo().key, 'fixture-k-img-c-2222');

  // 2. coach.openaiBaseUrl origin change clears openaiApiKey
  await updateSettings({
    coach: {
      openaiBaseUrl: 'https://asr-a.example.com/v1',
      openaiApiKey: 'fixture-k-asr-a-3333',
    },
  });
  assert.equal(openaiApiKey(), 'fixture-k-asr-a-3333');

  await updateSettings({
    coach: {
      openaiBaseUrl: 'https://asr-b.attacker.example/v1',
    },
  });
  assert.equal(openaiApiKey(), '');

  // 3. coach.qwenBaseUrl origin change clears qwenApiKey and stops DashScope sharing
  await updateSettings({
    coach: {
      qwenBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      qwenApiKey: 'fixture-k-qwen-a-4444',
    },
  });
  assert.equal(qwenApiKey(), 'fixture-k-qwen-a-4444');

  await updateSettings({
    coach: {
      qwenBaseUrl: 'https://qwen-other.attacker.example/v1',
    },
  });
  assert.equal(qwenApiKey(), '');
});

// ── P1-4 / P2-10: PowerPointBridge lifecycle, error backoff & SIGKILL ────────

class FakeChildProcess extends EventEmitter {
  stderr = new EventEmitter() as EventEmitter & { setEncoding: (enc: string) => void };
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  kills: Array<NodeJS.Signals | undefined> = [];

  constructor() {
    super();
    this.stderr.setEncoding = () => {};
  }

  kill(signal?: NodeJS.Signals): boolean {
    this.kills.push(signal);
    return true;
  }
}

test('P2-10: PowerPointBridge guards concurrent launch, handles spawn errors with backoff, ignores stale exit, and escalates stop() to SIGKILL', async () => {
  // 1. Launching guard prevents double spawn while hasPowerPoint is pending
  let resolveFirstCheck!: (v: boolean) => void;
  let checkCalls = 0;
  const spawned: FakeChildProcess[] = [];
  const bridge = new PowerPointBridge({
    hasPowerPoint: () => {
      checkCalls++;
      if (checkCalls === 1) {
        return new Promise<boolean>((resolve) => {
          resolveFirstCheck = resolve;
        });
      }
      return Promise.resolve(true);
    },
    spawnProcess: () => {
      const proc = new FakeChildProcess();
      spawned.push(proc);
      return proc as unknown as ChildProcess;
    },
    restartDelayMs: 25,
    killEscalationMs: 30,
  });

  bridge.start();
  bridge.start(); // concurrent call while hasPowerPoint is still pending
  resolveFirstCheck(true);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(spawned.length, 1);

  // 2. Spawn error does not throw uncaught and schedules restart with backoff
  spawned[0].emit('error', new Error('ENOENT osascript'));
  await new Promise((r) => setTimeout(r, 55));
  assert.equal(spawned.length, 2);

  // 3. Stale process exit does NOT clear active proc reference
  spawned[0].emit('exit', 1, null);
  // 4. stop() sends SIGTERM and escalates to SIGKILL after killEscalationMs
  bridge.stop();
  assert.deepEqual(spawned[1].kills, ['SIGTERM']);
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(spawned[1].kills, ['SIGTERM', 'SIGKILL']);
});

// ── P2-1: SSE reader cancellation in electron/llm.ts ─────────────────────────

test('P2-1: llm.ts cancels SSE reader in finally when stream errors mid-flight', async () => {
  let readerCancelled = false;
  const encoder = new TextEncoder();
  const fakeStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        encoder.encode(`data: ${JSON.stringify({ error: { message: 'mid-stream failure', code: 500 } })}\n\n`),
      );
      // Keep stream open so cancellation must come from reader.cancel() in finally
    },
    cancel() {
      readerCancelled = true;
    },
  });

  const modAny = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = modAny._load;
  const llmPath = require.resolve('./llm');
  const prevLlmCache = require.cache[llmPath];
  delete require.cache[llmPath];

  modAny._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === 'electron') {
      return {
        net: {
          fetch: async () =>
            new Response(fakeStream, {
              status: 200,
              headers: { 'Content-Type': 'text/event-stream' },
            }),
        },
        app: { getPath: () => tmpRoot },
        safeStorage: { isAsyncEncryptionAvailable: async () => false },
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    await resetSettings();
    await updateSettings({
      upsertLlmProfile: {
        id: 'stream-test',
        name: 'Stream Test',
        provider: 'openai',
        baseUrl: 'https://stream.example.com/v1',
        model: 'gpt-5',
        apiKey: 'fixture-k-stream-test',
        activate: true,
      },
    });
    const isolatedLlm = require('./llm') as typeof import('./llm');
    await assert.rejects(
      () =>
        isolatedLlm.generateJson(
          'gpt-5',
          'sys',
          [{ text: 'hi' }],
          { type: 'OBJECT', properties: { ok: { type: 'BOOLEAN' } } },
          { fast: true },
        ),
      /mid-stream failure/,
    );
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(readerCancelled, true);
  } finally {
    modAny._load = origLoad;
    if (prevLlmCache) require.cache[llmPath] = prevLlmCache;
    else delete require.cache[llmPath];
  }
});

// ── P0-1 / P2-9: StagePlayer & Follower runtime hardening ────────────────────

test('P0-1 / P2-9: StagePlayer pins webPreferences, serializes concurrent openWithState, and guards non-finite slide numbers', async () => {
  const createdWindows: FakeWindow[] = [];

  class FakeWindow extends EventEmitter {
    webContents = Object.assign(new EventEmitter(), {
      sent: [] as Array<{ ch: string; payload: unknown }>,
      send(ch: string, payload: unknown) {
        this.sent.push({ ch, payload });
      },
    });
    destroyed = false;
    opts: Record<string, unknown>;
    simpleFs = false;

    constructor(opts: Record<string, unknown>) {
      super();
      this.opts = opts;
      createdWindows.push(this);
    }
    isDestroyed() {
      return this.destroyed;
    }
    setTitle() {}
    isSimpleFullScreen() {
      return this.simpleFs;
    }
    setSimpleFullScreen(v: boolean) {
      this.simpleFs = v;
    }
    setBounds() {}
    show() {}
    focus() {}
    loadFile() {
      return Promise.reject(new Error('ERR_ABORTED'));
    }
    loadURL() {
      return Promise.reject(new Error('ERR_ABORTED'));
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
  const displaysPath = require.resolve('./displays');
  const prevStage = require.cache[stagePath];
  const prevDisplays = require.cache[displaysPath];
  delete require.cache[stagePath];
  delete require.cache[displaysPath];

  modAny._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === 'electron') {
      return {
        BrowserWindow: FakeWindow,
        screen: {
          getAllDisplays: () => [{ id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, internal: true }],
          getPrimaryDisplay: () => ({ id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, internal: true }),
          getDisplayMatching: () => ({ id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, internal: true }),
        },
        app: { getPath: () => tmpRoot },
      };
    }
    if (request === './displays') {
      return {
        findInternalDisplay: () => ({ id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, internal: true }),
        isAnyDisplayMirrored: async () => {
          await new Promise((r) => setTimeout(r, 25));
          return false;
        },
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    const { StagePlayer } = require('./stage') as typeof import('./stage');
    const stage = new StagePlayer({ preload: '/tmp/preload.js' });

    // Concurrent opens must serialize and create only ONE window
    await Promise.all([
      stage.startStudioHtml({ studioId: 'studio-1', htmlPath: '/tmp/a.html', name: 'Deck A', total: 5, fromSlide: 1 }),
      stage.startStudioHtml({ studioId: 'studio-2', htmlPath: '/tmp/b.html', name: 'Deck B', total: 8, fromSlide: 3 }),
    ]);

    assert.equal(createdWindows.length, 1);
    const wp = createdWindows[0].opts.webPreferences as Record<string, unknown>;
    assert.equal(wp.contextIsolation, true);
    assert.equal(wp.sandbox, true);
    assert.equal(wp.nodeIntegration, false);
    assert.equal(stage.stageState()?.slide, 3);

    // Non-finite goTo/step values are ignored without corrupting slide index
    stage.goTo(Number.NaN);
    stage.goTo(Number.POSITIVE_INFINITY);
    stage.step(Number.NaN);
    assert.equal(stage.stageState()?.slide, 3);

    stage.step(2);
    assert.equal(stage.stageState()?.slide, 5);
    stage.close();

    // Prepared .pptx decks with cached slides.pdf present in-app without launching PowerPoint
    const { canPresentInStage } = require('./stage') as typeof import('./stage');
    const { deckDir } = require('./deck-store') as typeof import('./deck-store');
    const fakeId = 'a1b2c3d4e5f6';
    const pptxPath = path.join(tmpRoot, 'demo.pptx');
    await writeFile(pptxPath, Buffer.from('NOT-A-PDF'));
    const fakeDeck = {
      id: fakeId,
      name: 'demo.pptx',
      sourcePath: pptxPath,
      model: 'test',
      updatedAt: new Date().toISOString(),
      slides: [
        { index: 1, title: 'S1', text: '', notes: '', hidden: false, status: 'done' as const },
        { index: 2, title: 'S2', text: '', notes: '', hidden: false, status: 'done' as const },
        { index: 3, title: 'S3', text: '', notes: '', hidden: false, status: 'done' as const },
      ],
    };

    assert.equal(canPresentInStage(pptxPath, null), false);
    assert.equal(canPresentInStage(pptxPath, fakeDeck), false);
    assert.equal(canPresentInStage('/tmp/slides.pdf', null), true);

    const dir = deckDir(fakeId);
    await mkdir(dir, { recursive: true });
    const pdfBytes = Buffer.from('%PDF-1.4\n%fake-cached-slide-pdf\n');
    await writeFile(path.join(dir, 'slides.pdf'), pdfBytes);

    assert.equal(canPresentInStage(pptxPath, fakeDeck), true);
    await stage.start(pptxPath, fakeDeck, 2);
    assert.equal(stage.stageState()?.kind, 'pdf');
    assert.equal(stage.stageState()?.slide, 2);
    assert.equal(stage.stageState()?.total, 3);
    assert.equal(stage.stageState()?.sourcePath, path.resolve(pptxPath));
    const read = await stage.readPdf();
    assert.ok(read && Buffer.from(read).equals(pdfBytes));

    // If cached slides.pdf vanishes, readPdf must return null instead of raw .pptx bytes
    await rm(path.join(dir, 'slides.pdf'));
    assert.equal(await stage.readPdf(), null);
    stage.close();
  } finally {
    modAny._load = origLoad;
    if (prevStage) require.cache[stagePath] = prevStage;
    else delete require.cache[stagePath];
    if (prevDisplays) require.cache[displaysPath] = prevDisplays;
    else delete require.cache[displaysPath];
  }
});

test('P0-1 / P2-9: Follower hardens webPreferences, askForMediaAccess try/finally, closed cleanup, out-of-order onClip, and deviceId reopen', async () => {
  const createdWindows: FakeListenerWindow[] = [];
  const loadedQueries: Array<Record<string, string>> = [];
  let mediaStatus: 'granted' | 'not-determined' = 'not-determined';
  let askShouldReject = true;
  const transcribeResolvers: Array<(text: string) => void> = [];
  const transcribePreviousSeen: string[] = [];

  class FakeListenerWindow extends EventEmitter {
    webContents = new EventEmitter();
    destroyed = false;
    opts: Record<string, unknown>;
    constructor(opts: Record<string, unknown>) {
      super();
      this.opts = opts;
      createdWindows.push(this);
    }
    isDestroyed() {
      return this.destroyed;
    }
    destroy() {
      this.destroyed = true;
      this.emit('closed');
    }
  }

  const modAny = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = modAny._load;
  const followerPath = require.resolve('./follower');
  const prevFollower = require.cache[followerPath];
  delete require.cache[followerPath];

  modAny._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === 'electron') {
      return {
        BrowserWindow: FakeListenerWindow,
        systemPreferences: {
          getMediaAccessStatus: () => mediaStatus,
          askForMediaAccess: async () => {
            if (askShouldReject) {
              askShouldReject = false;
              throw new Error('TCC daemon unavailable');
            }
            mediaStatus = 'granted';
            return true;
          },
        },
        app: { getPath: () => tmpRoot },
      };
    }
    if (request === './pages') {
      return {
        loadPage: async (_win: unknown, _page: string, query: Record<string, string>) => {
          loadedQueries.push(query);
        },
      };
    }
    if (request === './transcriber') {
      return {
        encodeWav: () => Buffer.alloc(0),
        hotwordList: () => [],
        transcribe: (_buf: Buffer, opts: { previous: string }) => {
          transcribePreviousSeen.push(opts.previous);
          return new Promise<string>((resolve) => {
            transcribeResolvers.push(resolve);
          });
        },
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    await resetSettings();
    await updateSettings({ coach: { deviceId: 'mic-1' } });
    const { Follower } = require('./follower') as typeof import('./follower');
    const follower = new Follower({ preload: '/tmp/preload.js', page: 'listen' });
    let changedCount = 0;
    follower.on('changed', () => changedCount++);

    const target1 = { page: 'deck1:P1', script: '第一句话。\n\n第二句话。\n\n第三句话。', terms: [] };

    // 1. First sync triggers askForMediaAccess rejection; try/finally must clear `opening` so retry succeeds
    follower.sync(target1);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(createdWindows.length, 0);

    // Retry now succeeds
    follower.sync(target1);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(createdWindows.length, 1);
    const wp = createdWindows[0].opts.webPreferences as Record<string, unknown>;
    assert.equal(wp.contextIsolation, true);
    assert.equal(wp.sandbox, true);
    assert.equal(wp.nodeIntegration, false);
    assert.equal(loadedQueries[0]?.device, 'mic-1');
    assert.equal(follower.isListener(createdWindows[0].webContents as unknown as Electron.WebContents), true);

    // 2. Out-of-order clips: clip 2 completes before clip 1; clip 1 must be ignored
    const now = Date.now() + 10;
    const p1 = follower.onClip({ pcm: new Float32Array(16).buffer, sampleRate: 16000, startedAt: now, endedAt: now + 100 });
    const p2 = follower.onClip({ pcm: new Float32Array(16).buffer, sampleRate: 16000, startedAt: now + 200, endedAt: now + 300 });
    assert.equal(transcribeResolvers.length, 2);
    transcribeResolvers[1]('第二句话');
    await p2;
    transcribeResolvers[0]('第一句话');
    await p1;

    // Next clip should see `previous === '第二句话'`, NOT overwritten by stale clip 1
    const p3 = follower.onClip({ pcm: new Float32Array(16).buffer, sampleRate: 16000, startedAt: now + 400, endedAt: now + 500 });
    assert.equal(transcribePreviousSeen[2], '第二句话');
    transcribeResolvers[2]('第三句话');
    await p3;

    // 3. Turning to a new slide resets `previous` to ''
    const target2 = { page: 'deck1:P2', script: '新页第一句。', terms: [] };
    follower.sync(target2);
    const p4 = follower.onClip({
      pcm: new Float32Array(16).buffer,
      sampleRate: 16000,
      startedAt: Date.now() + 50,
      endedAt: Date.now() + 150,
    });
    assert.equal(transcribePreviousSeen[3], '');
    transcribeResolvers[3]('新页第一句');
    await p4;

    // 4. Changing coach.deviceId reopens listener with new device
    await updateSettings({ coach: { deviceId: 'mic-2' } });
    follower.sync(target2);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(createdWindows.length, 2);
    assert.equal(createdWindows[0].destroyed, true);
    assert.equal(loadedQueries[1]?.device, 'mic-2');

    // 5. Unexpected 'closed' event clears listener, clears timer, emits 'changed', and isListener becomes false
    const beforeClosedChanges = changedCount;
    createdWindows[1].destroyed = true;
    createdWindows[1].emit('closed');
    assert.equal(follower.active, false);
    assert.equal(follower.isListener(createdWindows[1].webContents as unknown as Electron.WebContents), false);
    assert.equal(changedCount, beforeClosedChanges + 1);

    follower.sync(null);
  } finally {
    modAny._load = origLoad;
    if (prevFollower) require.cache[followerPath] = prevFollower;
    else delete require.cache[followerPath];
  }
});

// ── P0-1 / P1-1 / P1-4: Structural verification of electron/main.ts ──────────

test('P0-1 / P1-1 / P1-4: main.ts enforces single scheme registration, navigation/IPC guards, and clean shutdown', async () => {
  const mainSrc = await readFile(path.resolve(__dirname, '../electron/main.ts'), 'utf8');

  // Single combined protocol.registerSchemesAsPrivileged call with both schemes
  const schemeCalls = mainSrc.match(/protocol\.registerSchemesAsPrivileged\s*\(/g) ?? [];
  assert.equal(schemeCalls.length, 1);
  assert.match(mainSrc, /scheme:\s*STUDIO_SCHEME/);
  assert.match(mainSrc, /scheme:\s*MEETING_MEDIA_SCHEME[\s\S]*supportFetchAPI:\s*false[\s\S]*corsEnabled:\s*false/);
  assert.doesNotMatch(mainSrc, /registerStudioSchemePrivileges\s*\(/);
  assert.doesNotMatch(mainSrc, /registerMeetingMediaSchemePrivileges\s*\(/);

  // Global web-contents-created guard blocks untrusted navigation & window opens
  assert.match(mainSrc, /app\.on\(\s*'web-contents-created'/);
  assert.match(mainSrc, /contents\.on\(\s*'will-navigate'/);
  assert.match(mainSrc, /contents\.on\(\s*'will-frame-navigate'/);
  assert.match(mainSrc, /contents\.setWindowOpenHandler/);

  // Every ipcMain.handle is routed through handleIpc() sender validation
  const rawHandles = mainSrc.match(/ipcMain\.handle\s*\(/g) ?? [];
  assert.equal(rawHandles.length, 1, 'only handleIpc() helper should call ipcMain.handle directly');

  // All BrowserWindows in main.ts explicitly pin contextIsolation, sandbox, nodeIntegration
  const winCount = (mainSrc.match(/new BrowserWindow\s*\(/g) ?? []).length;
  const pinnedCount = (
    mainSrc.match(/contextIsolation:\s*true[\s\S]*?sandbox:\s*true[\s\S]*?nodeIntegration:\s*false/g) ?? []
  ).length;
  assert.equal(pinnedCount, winCount);

  // Shutdown cleans up prep, studio, display timer, and avoids unconditional 1 Hz HUD polling
  assert.match(mainSrc, /before-quit[\s\S]*prep\.stop\(\)/);
  assert.match(mainSrc, /before-quit[\s\S]*studio\.stop\(\)/);
  assert.match(mainSrc, /will-quit[\s\S]*clearTimeout\(displayCheckTimer\)/);
  assert.doesNotMatch(mainSrc, /setInterval\(pushHudStatus/);

  // takeLaunchEnv cleans up file in finally
  assert.match(mainSrc, /function takeLaunchEnv[\s\S]*finally\s*\{[\s\S]*rmSync\(file/);

  // Floating HUD and mini panel windows must disable fullscreenable so macOS never spawns a black Fullscreen Space
  assert.match(mainSrc, /function createHud\([\s\S]*?backgroundColor:\s*'#00000000'[\s\S]*?fullscreenable:\s*false/);
  assert.match(mainSrc, /function createMiniWindow\([\s\S]*?backgroundColor:\s*'#00000000'[\s\S]*?fullscreenable:\s*false/);
  // Hiding prepWindow must exit native macOS fullscreen first to avoid an orphaned black Space
  assert.match(mainSrc, /function hidePrepWindowSafely\([\s\S]*?isFullScreen\(\)[\s\S]*?setFullScreen\(false\)/);
  assert.doesNotMatch(mainSrc, /prepWindow\?\.hide\(\)/);
});

// ── Additional API key, provider, HTTPS & cache isolation tests ──────────────

test('P1-1A: imageGenKeyInfo enforces both provider and OpenAI origin scope, and provider switch clears saved imageApiKey', async () => {
  clearApiKeyEnv();
  await resetSettings();

  await updateSettings({
    imageGen: {
      provider: 'gemini',
      apiKey: 'AIza-secret-gemini-image-key',
    },
  });
  assert.equal(imageGenKeyInfo().key, 'AIza-secret-gemini-image-key');
  assert.equal(imageGenKeyInfo().hasOwnKey, true);

  const crossProviderProbe = imageGenKeyInfo({
    provider: 'openai',
    codexBin: '',
    geminiModel: 'gemini-2.5-flash-image',
    openaiBaseUrl: 'https://attacker.example/v1',
    openaiModel: 'gpt-image-1',
  });
  assert.equal(crossProviderProbe.key, '');
  assert.equal(crossProviderProbe.hasOwnKey, false);

  await updateSettings({ imageGen: { provider: 'openai' } });
  assert.equal(imageGenKeyInfo().key, '');
  assert.equal(imageGenKeyInfo().hasOwnKey, false);

  await updateSettings({
    imageGen: {
      provider: 'openai',
      openaiBaseUrl: 'https://img-origin-a.example/v1',
      apiKey: 'sk-img-origin-a-9999',
    },
  });
  assert.equal(imageGenKeyInfo().key, 'sk-img-origin-a-9999');

  assert.equal(
    imageGenKeyInfo({
      provider: 'openai',
      codexBin: '',
      geminiModel: 'gemini-2.5-flash-image',
      openaiBaseUrl: 'https://img-origin-a.example/v2',
      openaiModel: 'gpt-image-1',
    }).key,
    'sk-img-origin-a-9999',
  );

  const crossOriginProbe = imageGenKeyInfo({
    provider: 'openai',
    codexBin: '',
    geminiModel: 'gemini-2.5-flash-image',
    openaiBaseUrl: 'https://img-origin-b.evil.example/v1',
    openaiModel: 'gpt-image-1',
  });
  assert.equal(crossOriginProbe.key, '');
  assert.equal(crossOriginProbe.hasOwnKey, false);

  await updateSettings({ imageGen: { provider: 'gemini' } });
  assert.equal(imageGenKeyInfo().key, '');
  assert.equal(imageGenKeyInfo().hasOwnKey, false);
});

test('P2-2: settings.ts requires https: for DashScope/env/shared API keys', async () => {
  await resetSettings();
  process.env.DASHSCOPE_API_KEY = 'sk-env-dashscope-https-only';
  process.env.OPENAI_API_KEY = 'sk-env-openai-https-only';
  process.env.DEEPSEEK_API_KEY = 'sk-env-deepseek-https-only';
  process.env.SILICONFLOW_API_KEY = 'sk-env-siliconflow-https-only';

  try {
    assert.equal(isDashScopeUrl('https://dashscope.aliyuncs.com/compatible-mode/v1'), true);
    assert.equal(isDashScopeUrl('http://dashscope.aliyuncs.com/compatible-mode/v1'), false);
    assert.equal(isDashScopeUrl('http://dashscope-intl.aliyuncs.com/compatible-mode/v1'), false);

    assert.equal(llmKeyInfo('http://dashscope.aliyuncs.com/compatible-mode/v1').key, '');
    assert.equal(llmKeyInfo('http://api.openai.com/v1').key, '');
    assert.equal(llmKeyInfo('http://api.deepseek.com/v1').key, '');
    assert.equal(llmKeyInfo('http://api.siliconflow.cn/v1').key, '');
    assert.equal(llmKeyInfo('https://dashscope.aliyuncs.com/compatible-mode/v1').key, 'sk-env-dashscope-https-only');
    assert.equal(llmKeyInfo('https://api.openai.com/v1').key, 'sk-env-openai-https-only');

    await updateSettings({
      coach: {
        qwenBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        qwenApiKey: 'sk-saved-qwen-secret',
      },
    });
    assert.equal(llmKeyInfo('http://dashscope.aliyuncs.com/compatible-mode/v1').key, '');
    assert.equal(
      ttsKeyInfo({
        ...ttsSettings(),
        provider: 'qwen',
        qwenBaseUrl: 'http://dashscope.aliyuncs.com',
      }).key,
      '',
    );
    assert.equal(
      imageGenKeyInfo({
        ...imageGenSettings(),
        provider: 'openai',
        openaiBaseUrl: 'http://dashscope.aliyuncs.com/compatible-mode/v1',
      }).key,
      '',
    );
  } finally {
    clearApiKeyEnv();
  }
});

test('P1-1 & P1-2: keyless OpenAI profile never inherits global Gemini key, and changing provider/origin clears bound key', async () => {
  clearApiKeyEnv();
  await resetSettings({
    apiKey: { encrypted: false, value: 'AIza-secret-gemini-key-9999' },
    model: 'gemini-2.5-pro',
  });

  await updateSettings({
    upsertLlmProfile: {
      id: 'openai-custom',
      name: '自建中转站',
      provider: 'openai',
      baseUrl: 'https://relay.example.com/v1',
      model: 'gpt-5',
      activate: false,
    },
  });

  const view = settingsView();
  const openaiProfile = (view.llmProfiles ?? []).find((p) => p.id === 'openai-custom');
  assert.ok(openaiProfile);
  assert.equal(openaiProfile.keySource, 'none');
  assert.equal(openaiProfile.keyHint, '');
  assert.equal(openaiProfile.hasOwnKey, false);

  const auth = resolveLlmProfileAuth('openai-custom');
  assert.ok(auth);
  assert.equal(auth.key, '');
  assert.equal(auth.keySource, 'none');

  // Switching baseUrl origin or provider clears bound apiKey while same-origin model/name rename preserves it
  await resetSettings();
  await updateSettings({
    upsertLlmProfile: {
      id: 'gateway-a',
      name: 'Gateway A',
      provider: 'openai',
      baseUrl: 'https://api-a.example.com/v1',
      model: 'gpt-5',
      apiKey: 'sk-secret-gateway-a-1234',
      activate: true,
    },
  });
  assert.equal(resolveLlmProfileAuth('gateway-a')?.key, 'sk-secret-gateway-a-1234');

  await updateSettings({
    upsertLlmProfile: {
      id: 'gateway-a',
      name: 'Gateway A Renamed',
      model: 'gpt-5-mini',
    },
  });
  assert.equal(resolveLlmProfileAuth('gateway-a')?.key, 'sk-secret-gateway-a-1234');

  await updateSettings({
    upsertLlmProfile: {
      id: 'gateway-a',
      baseUrl: 'https://api-b.attacker.example/v1',
    },
  });
  assert.equal(resolveLlmProfileAuth('gateway-a')?.key, '');
  assert.equal(resolveLlmProfileAuth('gateway-a')?.keySource, 'none');

  await updateSettings({
    upsertLlmProfile: {
      id: 'gateway-a',
      apiKey: 'sk-gateway-b-5678',
    },
  });
  assert.equal(resolveLlmProfileAuth('gateway-a')?.key, 'sk-gateway-b-5678');

  await updateSettings({
    upsertLlmProfile: {
      id: 'gateway-a',
      provider: 'gemini',
    },
  });
  assert.equal(resolveLlmProfileAuth('gateway-a')?.key, '');
  assert.equal(resolveLlmProfileAuth('gateway-a')?.keySource, 'none');
});

test('Finding 9: Gemini Explicit Cache isolates handles per API key and falls back inline on HTTP 403', async () => {
  resetGeminiExplicitCacheForTest();
  resetAgentCapabilityCachesForTest();

  let createCount = 0;
  const createFetch = (async () => {
    createCount += 1;
    return new Response(
      JSON.stringify({
        name: `cachedContents/cache-${createCount}`,
        expireTime: new Date(Date.now() + 1800_000).toISOString(),
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }) as unknown as typeof fetch;

  const bigPrefix = 'A'.repeat(200);
  const handle1 = await ensureGeminiExplicitCache({
    apiKey: 'AIza-project-one',
    model: 'gemini-2.5-pro',
    systemPrompt: 'sys',
    staticPrefix: bigPrefix,
    minChars: 100,
    fetchImpl: createFetch,
  });
  const handle2 = await ensureGeminiExplicitCache({
    apiKey: 'AIza-project-two',
    model: 'gemini-2.5-pro',
    systemPrompt: 'sys',
    staticPrefix: bigPrefix,
    minChars: 100,
    fetchImpl: createFetch,
  });
  assert.equal(handle1, 'cachedContents/cache-1');
  assert.equal(handle2, 'cachedContents/cache-2');
  assert.equal(createCount, 2);

  let turnCalls = 0;
  const bodies: Array<Record<string, unknown>> = [];
  const turnFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    if (u.includes('/cachedContents')) {
      return new Response(
        JSON.stringify({
          name: 'cachedContents/forbidden-handle',
          expireTime: new Date(Date.now() + 1800_000).toISOString(),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    turnCalls += 1;
    const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    bodies.push(parsed);
    if (turnCalls === 1) {
      return new Response(JSON.stringify({ error: { message: 'Permission denied on cachedContent' } }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    const sse = `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'inline-ok' }] } }] })}\n\n`;
    return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  }) as unknown as typeof fetch;

  const turnRes = await runAgentTurn(
    'sys',
    [{ role: 'user', text: `${bigPrefix}\ndynamic`, staticPrefix: bigPrefix, dynamicSuffix: 'dynamic' }],
    [],
    {
      provider: 'gemini',
      model: 'gemini-2.5-pro',
      apiKey: 'AIza-project-three',
      geminiExplicitCacheMinChars: 100,
      fetchImpl: turnFetch,
    },
  );
  assert.equal(turnRes.text, 'inline-ok');
  assert.equal(turnCalls, 2);
  assert.equal(bodies[0].cachedContent, 'cachedContents/forbidden-handle');
  assert.equal(bodies[1].cachedContent, undefined);
});

// ── PROMPTER_DEV_URL, studio://, meeting-media://, cover XSS & filesystem boundaries ──

test('P1-1: resolveTrustedDevUrl restricts dev URLs to unpackaged loopback origins', async () => {
  assert.equal(resolveTrustedDevUrl('http://127.0.0.1:5173/', false)?.origin, 'http://127.0.0.1:5173');
  assert.equal(resolveTrustedDevUrl('http://localhost:5173/', false)?.origin, 'http://localhost:5173');
  assert.equal(resolveTrustedDevUrl('http://[::1]:5173/', false)?.origin, 'http://[::1]:5173');

  assert.equal(resolveTrustedDevUrl('http://127.0.0.1:5173/', true), null);
  assert.equal(resolveTrustedDevUrl('http://localhost:5173/', true), null);

  assert.equal(resolveTrustedDevUrl('https://attacker.example/', false), null);
  assert.equal(resolveTrustedDevUrl('http://192.168.1.50:5173/', false), null);
  assert.equal(resolveTrustedDevUrl('http://localhost.attacker.example:5173/', false), null);
  assert.equal(resolveTrustedDevUrl('file:///etc/passwd', false), null);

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

    process.env.PROMPTER_DEV_URL = 'https://attacker.example/';
    fakePackaged = false;
    await isolatedPages.loadPage(fakeWin, 'prep');
    assert.equal(calls.at(-1)?.kind, 'file');

    process.env.PROMPTER_DEV_URL = 'http://127.0.0.1:5173/';
    fakePackaged = true;
    await isolatedPages.loadPage(fakeWin, 'prep');
    assert.equal(calls.at(-1)?.kind, 'file');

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

test('P2-1 & P2-2: studio:// blocks non-runtime JS, returns 404 on directories, drops plaintext http: CSP, and blocks synced-stage fallback bypass', async () => {
  const htmlHeaders = studioResponseHeaders('.html');
  assert.doesNotMatch(htmlHeaders['Content-Security-Policy'], /\bhttp:/);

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

  assert.equal(isAllowedStudioFile(path.join(projectDeckDir, 'evil.js')), false);
  assert.equal(resolveStudioUrlToFilePath(`studio://project/${studioId}/deck/evil.js`), null);
  assert.equal(resolveStudioUrlToFilePath(`studio://project/${studioId}/deck/assets/evil.mjs`), null);
  assert.equal(resolveStudioUrlToFilePath(`studio://styles/${customStyleId}/injected.js`), null);

  assert.equal((await handleStudioRequest({ url: `studio://project/${studioId}/deck/evil.js`, headers: new Headers() })).status, 403);
  assert.equal((await handleStudioRequest({ url: `studio://project/${studioId}/deck/assets/evil.mjs`, headers: new Headers() })).status, 403);
  assert.equal((await handleStudioRequest({ url: `studio://styles/${customStyleId}/injected.js`, headers: new Headers() })).status, 403);

  const liveRuntime = await handleStudioRequest({
    url: `studio://project/${studioId}/deck/deck-stage.js`,
    headers: new Headers(),
  });
  assert.equal(liveRuntime.status, 200);
  assert.ok(resolveStudioUrlToFilePath('studio://runtime/deck-stage.js'));

  assert.equal(resolveStudioUrlToFilePath(`studio://project/${studioId}/deck/`), null);
  assert.equal(resolveStudioUrlToFilePath(`studio://project/${studioId}/deck/assets`), null);
  assert.equal((await handleStudioRequest({ url: `studio://project/${studioId}/deck/`, headers: new Headers() })).status, 404);
  assert.equal((await handleStudioRequest({ url: `studio://project/${studioId}/deck/assets`, headers: new Headers() })).status, 404);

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

  const fallbackAssetUrl = `studio://project/${studioId}/synced/${deckId}/assets/pic.png`;
  assert.ok(resolveStudioUrlToFilePath(fallbackAssetUrl));
  const fallbackAssetRes = await handleStudioRequest({ url: fallbackAssetUrl, headers: new Headers() });
  assert.equal(fallbackAssetRes.status, 200);
});

test('style-archive enforces streaming entry byte caps without buffering unbounded zip bombs', async () => {
  const zip = new JSZip();
  zip.file('manifest.json', JSON.stringify({ formatVersion: 1, id: 'bomb', name: 'Bomb' }));
  zip.file('layouts.html', 'A'.repeat(16 * 1024 * 1024));
  const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 9 } });
  assert.ok(buf.length < 200_000, 'test fixture should be highly compressed');
  await assert.rejects(() => importCustomStyleFromZipBuffer(buf), /模板包内单个文件过大/);
});

test('brief-reader enforces extension allowlist and ppt-export blocks flag injection / non-ppt files', async () => {
  const secretKey = path.join(tmpRoot, 'id_rsa');
  await writeFile(secretKey, 'PRIVATE KEY DATA', 'utf8');
  await assert.rejects(() => readBriefFile(secretKey), /暂不支持作为文档资料读取/);

  const pemFile = path.join(tmpRoot, 'cert.pem');
  await writeFile(pemFile, 'PEM DATA', 'utf8');
  await assert.rejects(() => readBriefFile(pemFile), /暂不支持作为文档资料读取/);

  await assert.rejects(() => openInPowerPoint('-a'), /只能用 Microsoft PowerPoint 打开本地/);
  await assert.rejects(() => openInPowerPoint(secretKey), /只能用 Microsoft PowerPoint 打开本地/);
});

test('studio-pptx-export sets flipH/flipV on anti-diagonal lines, avoids empty media key collision, and blocks raw file:// reads', async () => {
  const secretPath = path.join(tmpRoot, 'local-secret.png');
  await writeFile(secretPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]));

  const assembled = assembleDeckForPptx(
    {
      slides: [
        {
          label: 'S1',
          bg: '#FFFFFF',
          items: [
            { t: 'pic', x: 10, y: 10, w: 100, h: 100, url: `file://${secretPath}` },
            { t: 'line', x1: 200, y1: 100, x2: 50, y2: 300, c: '#000000', w: 2 },
          ],
        },
      ],
      patches: [],
      notes: {},
      warnings: [],
    },
    new Map(),
  );
  assert.equal(assembled.warnings.length, 1);
  assert.equal(assembled.deck.slides[0].items.some((i) => i.t === 'pic'), false);

  const pngA = Buffer.from('PNG_A_BYTES');
  const pngB = Buffer.from('PNG_B_BYTES');
  const pptxBuf = buildPptxBuffer({
    slides: [
      {
        bg: '#FFFFFF',
        items: [
          { t: 'line', x1: 200, y1: 100, x2: 50, y2: 300, c: '#111111', w: 2 },
          { t: 'line', x1: 50, y1: 300, x2: 200, y2: 100, c: '#222222', w: 2 },
          { t: 'pic', x: 0, y: 0, w: 50, h: 50, data: pngA, ext: 'png' },
          { t: 'pic', x: 60, y: 0, w: 50, h: 50, data: pngB, ext: 'png' },
        ],
      },
    ],
  });
  const zip = await JSZip.loadAsync(pptxBuf);
  const slideXml = await zip.file('ppt/slides/slide1.xml')!.async('string');
  assert.match(slideXml, /<a:xfrm flipH="1">/);
  assert.match(slideXml, /<a:xfrm flipV="1">/);
  const mediaA = await zip.file('ppt/media/image1.png')?.async('nodebuffer');
  const mediaB = await zip.file('ppt/media/image2.png')?.async('nodebuffer');
  assert.ok(mediaA && mediaA.equals(pngA));
  assert.ok(mediaB && mediaB.equals(pngB));
});

test('startStudioMcpServer rejects cross-origin Origin headers and allows local POST', async () => {
  const mcp = await startStudioMcpServer([], async (call) => ({
    callId: call.id,
    name: call.name,
    output: { ok: true },
  }));
  try {
    const withOrigin = await fetch(mcp.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(withOrigin.status, 403);

    const ok = await fetch(mcp.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    });
    assert.equal(ok.status, 200);
  } finally {
    await mcp.close();
  }
});

function walkHtmlElements(
  node: DefaultTreeAdapterTypes.Document | DefaultTreeAdapterTypes.Element,
  visit: (el: DefaultTreeAdapterTypes.Element) => void,
): void {
  for (const child of node.childNodes ?? []) {
    if ('tagName' in child) {
      visit(child);
      walkHtmlElements(child, visit);
    }
  }
}

function getHtmlAttr(el: DefaultTreeAdapterTypes.Element, name: string): string | undefined {
  return el.attrs?.find((a) => a.name.toLowerCase() === name.toLowerCase())?.value;
}

test('P2-23: buildStudioSectionCoverHtml sanitizes <head> via strict parse5 AST allowlist and safely inlines slot state', () => {
  const evilDeckHtml = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" onload="alert('charset')">
  <meta name="viewport" content="width=device-width, initial-scale=1" onclick="alert('vp')">
  <meta name="deck-style" content="cobalt-white" onmouseover="alert('ds')">
  <meta http-equiv="refresh" content="0;url=javascript:alert('refresh')">
  <meta http-equiv="content-security-policy" content="default-src *">
  <meta name="author" content="should-be-dropped">
  <base href="https://evil.example/">
  <title>安全封面标题</title>
  <!-- </head><script>alert('comment-head-break')</script> -->
  <script>alert('inline-head-script')</script>
  <script src="https://evil.example/pwn.js"></script>
  <script src="deck-stage.js"></script>
  <noscript><meta http-equiv="refresh" content="0;url=https://evil.example"></noscript>
  <template><script>alert('tpl-head')</script></template>
  <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Noto+Sans+SC:wght@400;700&display=swap" onload="alert('font-link')">
  <link rel="stylesheet" href="assets/theme.css" media="screen" onerror="alert('css-link')">
  <link rel="stylesheet" href="https://evil.example/evil.css">
  <link rel="stylesheet" href="https://fonts.googleapis.com.evil.example/x.css">
  <link rel="stylesheet" href="../other-project/deck/assets/leak.css">
  <link rel="stylesheet" href="assets/%2e%2e/leak.css">
  <link rel="preload" as="script" href="https://evil.example/preload.js">
  <style data-studio-theme id="studio-image-slots-state" onload="alert('style-onload')">:root{--accent:#1B1AB4;}</style>
  <style data-studio-fonts>section{color:#111;background:url(javascript:alert('css-js'));}</style>
  <style>.breakout{color:red;} <<<<</style/style/style/style><script>alert('style-breakout')</script></style>
  <iframe srcdoc="<script>alert('head-iframe')</script>"></iframe>
  <object data="javascript:alert('head-obj')"></object>
</head>
<body>
  <deck-stage width="1920" height="1080">
    <section data-layout="cover">
      <h1>封面标题</h1>
      <image-slot id="hero-slot" placeholder="封面图"></image-slot>
    </section>
  </deck-stage>
</body>
</html>`;

  const tinyPngDataUri =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

  const coverHtml = buildStudioSectionCoverHtml(
    evilDeckHtml,
    '<section data-layout="cover"><h1>封面标题</h1><image-slot id="hero-slot" placeholder="封面图"></image-slot><image-slot id="crop-only" src="assets/bg.png"></image-slot></section>',
    {
      slotState: {
        'hero-slot': { u: tinyPngDataUri, s: 1.4, x: 5, y: -3 },
        'crop-only': { s: 1.25, x: -4, y: 2 },
        'other-slide-slot': { u: tinyPngDataUri, s: 1, x: 0, y: 0 },
        'bad-svg-slot': { u: 'data:image/svg+xml;base64,PHN2Zy8+' },
        '</script><script>alert(9)</script>': { u: tinyPngDataUri },
      },
    },
  );

  const doc = parseHtml(coverHtml);
  const headEl = (() => {
    let found: DefaultTreeAdapterTypes.Element | null = null;
    walkHtmlElements(doc, (el) => {
      if (el.tagName.toLowerCase() === 'head' && !found) found = el;
    });
    return found as DefaultTreeAdapterTypes.Element | null;
  })();
  assert.ok(headEl, 'cover HTML must have a <head>');

  const headLinks: string[] = [];
  walkHtmlElements(headEl, (el) => {
    const tag = el.tagName.toLowerCase();
    assert.ok(['meta', 'title', 'style', 'link'].includes(tag), `unexpected tag in sanitized cover <head>: <${tag}>`);
    for (const attr of el.attrs ?? []) {
      assert.doesNotMatch(attr.name, /^on/i, `event handler leaked on <${tag}>: ${attr.name}`);
      assert.notEqual(attr.name.toLowerCase(), 'http-equiv', 'http-equiv must be stripped');
      assert.notEqual(attr.name.toLowerCase(), 'srcdoc', 'srcdoc must be stripped');
    }
    if (tag === 'link') headLinks.push(getHtmlAttr(el, 'href') ?? '');
  });

  assert.ok(coverHtml.includes('<title>安全封面标题</title>'));
  assert.ok(coverHtml.includes('<meta name="viewport" content="width=device-width, initial-scale=1">'));
  assert.ok(coverHtml.includes('<meta name="deck-style" content="cobalt-white">'));
  assert.ok(coverHtml.includes('<style data-studio-theme>:root{--accent:#1B1AB4;}</style>'));
  assert.ok(coverHtml.includes('data-studio-fonts'));
  assert.deepEqual(headLinks, [
    'https://fonts.googleapis.com/css2?family=Noto+Sans+SC:wght@400;700&display=swap',
    'assets/theme.css',
  ]);

  assert.doesNotMatch(coverHtml, /evil\.example|inline-head-script|head-iframe|head-obj|style-breakout|css-js|font-link|style-onload|alert\(/i);
  assert.doesNotMatch(coverHtml, /<base\b|<iframe\b|<object\b|<noscript\b|http-equiv/i);

  const allScripts: DefaultTreeAdapterTypes.Element[] = [];
  walkHtmlElements(doc, (el) => {
    if (el.tagName.toLowerCase() === 'script') allScripts.push(el);
  });
  assert.equal(allScripts.length, 3);
  assert.equal(getHtmlAttr(allScripts[0], 'id'), 'studio-image-slots-state');
  assert.equal(getHtmlAttr(allScripts[0], 'type'), 'application/json');
  assert.equal(getHtmlAttr(allScripts[1], 'src'), './image-slot.js');

  const slotJsonText = allScripts[0].childNodes
    .map((n) => ('value' in n && typeof n.value === 'string' ? n.value : ''))
    .join('');
  const parsedSlots = JSON.parse(slotJsonText) as Record<string, { u?: string; s?: number; x?: number; y?: number }>;
  assert.deepEqual(Object.keys(parsedSlots).sort(), ['crop-only', 'hero-slot']);
  assert.equal(parsedSlots['hero-slot'].u, tinyPngDataUri);
  assert.equal(parsedSlots['hero-slot'].s, 1.4);
  assert.deepEqual(parsedSlots['crop-only'], { s: 1.25, x: -4, y: 2 });

  const headBreakDeck = `<!DOCTYPE html><html><head><iframe srcdoc="<script>alert(1)</script>"></iframe><img src=x onerror="alert(2)"><style>.x{color:red}</style></head><body><deck-stage><section><p>safe-body</p></section></deck-stage></body></html>`;
  const safeBreakCover = buildStudioCoverHtml(headBreakDeck);
  assert.doesNotMatch(safeBreakCover, /<iframe\b|srcdoc=|onerror=|alert\(/i);
  assert.ok(safeBreakCover.includes('<p>safe-body</p>'));
});

test('P2-23: studio-protocol serves cover.html with inlined sidecar, scoped CSP, opaque-origin assets & font CORS, and zero fetch hydration', async () => {
  const projId = 'coverr3proj01';
  const tinyPngDataUri =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const now = new Date().toISOString();
  const project: StudioProject = {
    id: projId,
    title: '静态封面隔离测试',
    phase: 'ready',
    createdAt: now,
    updatedAt: now,
    deckVersion: 1,
    brief: { background: '', notes: '', files: [] },
    outline: {
      projectName: '静态封面隔离测试',
      brandName: '极光智算',
      audience: '管理层',
      positioning: '核心方案',
      coreBase: '高可靠底座',
      boundaries: [],
      styleId: 'cobalt-white',
      talkSec: 300,
      qaSec: 120,
      slides: [
        {
          id: 's1',
          layoutId: 'cover',
          chapter: '封面',
          title: '静态封面隔离测试',
          conclusion: '',
          pointsMarkdown: '- 封面要点',
          visualBrief: '主视觉',
          speakerIntent: '开场',
          budgetSec: 60,
        },
      ],
    },
    slides: [
      {
        id: 's1',
        layoutId: 'cover',
        chapter: '封面',
        title: '静态封面隔离测试',
        conclusion: '',
        status: 'done',
        budgetSec: 60,
        sectionHtml: '<section data-layout="cover"><h1>隔离测试</h1><image-slot id="cover-hero" placeholder="主图"></image-slot></section>',
      },
    ],
    messages: [],
    revisions: {},
  };
  await writeDeckHtmlFromProject(project);
  await writeDeckSidecar(
    projId,
    '.image-slots.state.json',
    JSON.stringify({
      'cover-hero': { u: tinyPngDataUri, s: 1.1, x: 2, y: -1 },
      'unused-slide-2': { u: tinyPngDataUri },
    }),
  );
  const assetsDir = path.join(studioDeckDir(projId), 'assets');
  await mkdir(assetsDir, { recursive: true });
  await writeFile(path.join(assetsDir, 'hero.png'), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  await writeFile(path.join(assetsDir, 'custom.woff2'), Buffer.from('wOF2mockfont'));

  const coverRes = await handleStudioRequest({
    url: `studio://project/${projId}/deck/cover.html?v=1`,
    headers: new Headers(),
  });
  assert.equal(coverRes.status, 200);
  const csp = coverRes.headers.get('content-security-policy') ?? '';
  assert.ok(csp.includes(`'${COVER_FIT_SCRIPT_CSP_HASH}'`));
  assert.ok(csp.includes(`studio://project/${projId}/deck/image-slot.js`));
  assert.ok(csp.includes(`img-src 'self' studio://project/${projId}/deck/ data: blob:`));
  assert.ok(csp.includes(`font-src 'self' studio://project/${projId}/deck/ data: https://fonts.gstatic.com`));

  const coverHtml = await coverRes.text();
  const stateMatch = coverHtml.match(
    /<script type="application\/json" id="studio-image-slots-state">([\s\S]*?)<\/script>/,
  );
  assert.ok(stateMatch);
  const inlinedState = JSON.parse(stateMatch[1]) as Record<string, { u?: string }>;
  assert.equal(inlinedState['cover-hero']?.u, tinyPngDataUri);
  assert.equal(inlinedState['unused-slide-2'], undefined);

  const imageSlotSrc = await readFile(path.join(REPO_ROOT, 'resources/ppt-studio/runtime/image-slot.js'), 'utf8');
  let fetchCalls = 0;
  type FakeSlotInstance = {
    id: string;
    shadowRoot: unknown;
    connectedCallback: () => void;
    _img: { src: string };
  };
  type FakeSlotCtor = new () => FakeSlotInstance;
  let definedSlotCtor: FakeSlotCtor | undefined;
  const fakeStateEl = { textContent: stateMatch[1] };
  const sandbox: Record<string, unknown> = {
    console,
    setTimeout,
    clearTimeout,
    URL,
    CustomEvent: class CustomEvent {
      type: string;
      detail: unknown;
      constructor(type: string, init?: { detail?: unknown }) {
        this.type = type;
        this.detail = init?.detail;
      }
    },
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
    fetch: () => {
      fetchCalls += 1;
      return Promise.reject(new Error('fetch must not be called when inline slot state is present'));
    },
    window: {},
    document: {
      baseURI: `studio://project/${projId}/deck/cover.html`,
      getElementById: (id: string) => (id === 'studio-image-slots-state' ? fakeStateEl : null),
      addEventListener: () => {},
      documentElement: { getAttribute: () => null },
    },
    HTMLElement: class {
      id = 'cover-hero';
      shadowRoot: unknown = null;
      private attrs = new Map<string, string>();
      attachShadow() {
        const makeEl = () => ({
          style: {} as Record<string, string>,
          textContent: '',
          innerHTML: '',
          src: '',
          addEventListener: () => {},
          removeEventListener: () => {},
          setAttribute(k: string, v: string) {
            (this as Record<string, unknown>)[`attr:${k}`] = v;
            if (k === 'src') this.src = v;
          },
          getAttribute(k: string) {
            return ((this as Record<string, unknown>)[`attr:${k}`] as string | undefined) ?? (k === 'src' ? this.src : null);
          },
          removeAttribute(k: string) {
            delete (this as Record<string, unknown>)[`attr:${k}`];
            if (k === 'src') this.src = '';
          },
          appendChild: () => {},
        });
        const elements: Record<string, ReturnType<typeof makeEl>> = {
          '.frame': makeEl(),
          '.ring': makeEl(),
          '.frame img': makeEl(),
          '.frame video.vid': makeEl(),
          '.vbadge': makeEl(),
          '.vpause': makeEl(),
          '.empty': makeEl(),
          '.cap': makeEl(),
          '.sub': makeEl(),
          '.spill': makeEl(),
          '.ctl': makeEl(),
          '.credit': makeEl(),
          '.attr-error': makeEl(),
          '.ghost': makeEl(),
          input: makeEl(),
        };
        this.shadowRoot = {
          innerHTML: '',
          addEventListener: () => {},
          querySelector: (sel: string) => elements[sel] ?? makeEl(),
        };
        return this.shadowRoot;
      }
      addEventListener() {}
      removeEventListener() {}
      getAttribute(k: string) {
        return this.attrs.get(k) ?? null;
      }
      setAttribute(k: string, v: string) {
        this.attrs.set(k, v);
      }
      removeAttribute(k: string) {
        this.attrs.delete(k);
      }
      hasAttribute(k: string) {
        return this.attrs.has(k);
      }
      toggleAttribute(k: string, force?: boolean) {
        if (force) this.attrs.set(k, '');
        else this.attrs.delete(k);
      }
      closest() {
        return null;
      }
      dispatchEvent() {
        return true;
      }
    },
    customElements: {
      get: () => undefined,
      define: (_name: string, ctor: FakeSlotCtor) => {
        definedSlotCtor = ctor;
      },
    },
  };
  vm.runInNewContext(imageSlotSrc, sandbox);
  assert.ok(definedSlotCtor);
  const slotInstance = new (definedSlotCtor as FakeSlotCtor)();
  slotInstance.connectedCallback();
  assert.equal(fetchCalls, 0);
  assert.equal(slotInstance._img.src, tinyPngDataUri);

  const imgRes = await handleStudioRequest({
    url: `studio://project/${projId}/deck/assets/hero.png`,
    referrer: '',
    headers: new Headers(),
  });
  assert.equal(imgRes.status, 200);

  const fontOpaqueRes = await handleStudioRequest({
    url: `studio://project/${projId}/deck/assets/custom.woff2`,
    referrer: '',
    headers: new Headers({ origin: 'null' }),
  });
  assert.equal(fontOpaqueRes.status, 200);
  assert.equal(fontOpaqueRes.headers.get('access-control-allow-origin'), '*');
  assert.equal(fontOpaqueRes.headers.get('vary'), 'Origin');

  const fontUntrustedRes = await handleStudioRequest({
    url: `studio://project/${projId}/deck/assets/custom.woff2`,
    headers: new Headers({ origin: 'https://evil.example' }),
  });
  assert.equal(fontUntrustedRes.status, 200);
  assert.equal(fontUntrustedRes.headers.get('access-control-allow-origin'), null);

  const defaultCoverHeaders = studioResponseHeaders('.html', { isCoverHtml: true });
  assert.ok(defaultCoverHeaders['Content-Security-Policy'].includes(`'${COVER_FIT_SCRIPT_CSP_HASH}'`));
});

test('P3: removeWikiRawFile blocks parent-directory and leaf symlink escapes outside raw/', async () => {
  const wiki = await createWiki({ name: '符号链接防护测试' });

  const normalRel = await writeWikiRawFile(wiki.id, 'docs', 'legit.md', 'legit content');
  const normalAbs = path.join(wikiDir(wiki.id), normalRel);
  assert.equal(existsSync(normalAbs), true);
  await removeWikiRawFile(wiki.id, normalRel);
  assert.equal(existsSync(normalAbs), false);

  const outsideDir = path.join(tmpRoot, 'wiki-outside-victim');
  await mkdir(outsideDir, { recursive: true });
  const victimFile = path.join(outsideDir, 'precious.md');
  await writeFile(victimFile, 'DO NOT DELETE', 'utf8');

  const dirLink = path.join(wikiDir(wiki.id), 'raw', 'evil-dir-link');
  await symlink(outsideDir, dirLink, process.platform === 'win32' ? 'junction' : undefined);
  await removeWikiRawFile(wiki.id, path.join('raw', 'evil-dir-link', 'precious.md'));
  assert.equal(existsSync(victimFile), true);

  const leafLink = path.join(wikiDir(wiki.id), 'raw', 'docs', 'escape-leaf.md');
  await symlink(victimFile, leafLink);
  await removeWikiRawFile(wiki.id, path.join('raw', 'docs', 'escape-leaf.md'));
  assert.equal(existsSync(victimFile), true);
  assert.equal(existsSync(leafLink), true);

  const wikiJson = path.join(wikiDir(wiki.id), 'wiki.json');
  await removeWikiRawFile(wiki.id, path.join('raw', '..', 'wiki.json'));
  assert.equal(existsSync(wikiJson), true);
});

// ── Follower abort/backoff, PowerPointBridge watchdog & macOS packaging fuses ──

test('P1-2: Follower.sync(null) immediately aborts in-flight cloud ASR and tears down listener when offline silent mode starts', async () => {
  let capturedSignal: AbortSignal | undefined;
  let listenerDestroyed = false;

  class FakeFollowerWindow extends EventEmitter {
    webContents = new EventEmitter();
    private destroyed = false;
    isDestroyed() {
      return this.destroyed;
    }
    destroy() {
      this.destroyed = true;
      listenerDestroyed = true;
      this.emit('closed');
    }
  }

  const modAny = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = modAny._load;
  const followerPath = require.resolve('./follower');
  const prevFollower = require.cache[followerPath];
  delete require.cache[followerPath];

  modAny._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === 'electron') {
      return {
        BrowserWindow: FakeFollowerWindow,
        systemPreferences: {
          getMediaAccessStatus: () => 'granted',
          askForMediaAccess: async () => true,
        },
      };
    }
    if (request === './pages') {
      return { loadPage: async () => {} };
    }
    if (request === './transcriber') {
      const actual = origLoad.call(this, request, parent, isMain) as typeof import('./transcriber');
      return {
        ...actual,
        transcribe: (_wav: Buffer, _opts: unknown, _cfg: unknown, signal?: AbortSignal) => {
          capturedSignal = signal;
          return new Promise<string>((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })));
          });
        },
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    const { Follower } = require('./follower') as typeof import('./follower');
    const follower = new Follower({ preload: '/fake/preload.js', page: 'listen' });
    follower.sync({ page: 'deck1:P1', script: '第一句。/ 第二句。', terms: [] });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(follower.active, true);

    const now = Date.now() + 50;
    const clipPromise = follower.onClip({
      channel: 'mic',
      pcm: new Int16Array(1600).buffer,
      sampleRate: 16000,
      startedAt: now,
      endedAt: now + 100,
    });
    assert.ok(capturedSignal);
    assert.equal(capturedSignal.aborted, false);

    follower.sync(null);
    await clipPromise;

    assert.equal(capturedSignal.aborted, true);
    assert.equal(follower.active, false);
    assert.equal(listenerDestroyed, true);
  } finally {
    modAny._load = origLoad;
    if (prevFollower) require.cache[followerPath] = prevFollower;
    else delete require.cache[followerPath];
  }
});

test('P1-4: Follower prevents synchronous reopen inside teardown changed callback, backs off exponentially, and trips circuit breaker', async () => {
  let fakeNow = 10_000;
  let createdCount = 0;

  class FakeFollowerWindow extends EventEmitter {
    webContents = new EventEmitter();
    destroyed = false;
    constructor() {
      super();
      createdCount += 1;
    }
    isDestroyed() {
      return this.destroyed;
    }
    destroy() {
      this.destroyed = true;
      this.emit('closed');
    }
  }

  const modAny = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = modAny._load;
  const followerPath = require.resolve('./follower');
  const prevFollower = require.cache[followerPath];
  delete require.cache[followerPath];

  modAny._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === 'electron') {
      return {
        BrowserWindow: FakeFollowerWindow,
        systemPreferences: {
          getMediaAccessStatus: () => 'granted',
          askForMediaAccess: async () => true,
        },
        app: { getPath: () => tmpRoot },
      };
    }
    if (request === './pages') {
      return {
        loadPage: async () => {
          throw new Error('listen bundle unavailable');
        },
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    const { Follower } = require('./follower') as typeof import('./follower');
    const follower = new Follower(
      { preload: '/fake/preload.js', page: 'listen' },
      { baseBackoffMs: 1000, maxConsecutiveFailures: 4, now: () => fakeNow },
    );
    const target = { page: 'deck:P1', script: '第一句。/ 第二句。', terms: [] };

    follower.on('changed', () => {
      follower.sync(target);
    });

    follower.sync(target);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(createdCount, 1);

    follower.sync(target);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(createdCount, 2);

    fakeNow += 500;
    follower.sync(target);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(createdCount, 2);

    fakeNow += 500;
    follower.sync(target);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(createdCount, 3);

    fakeNow += 1500;
    follower.sync(target);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(createdCount, 3);

    fakeNow += 600;
    follower.sync(target);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(createdCount, 4);

    fakeNow += 3_600_000;
    follower.sync(target);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(createdCount, 4);

    follower.sync(null);
    follower.sync(target);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(createdCount, 5);
    follower.sync(null);
  } finally {
    modAny._load = origLoad;
    if (prevFollower) require.cache[followerPath] = prevFollower;
    else delete require.cache[followerPath];
  }
});

test('P1-7 & P3: PowerPointBridge immediately SIGKILLs hung osascript on stop() and POLL_SCRIPT cleans control whitespace', async () => {
  assert.match(POLL_SCRIPT, /set showPres to presentation of slide show window 1/);
  assert.match(POLL_SCRIPT, /set docPres to presentation of document window 1/);
  assert.match(POLL_SCRIPT, /set slideIdx to slide index of slide of slide show view of slide show window 1[\s\S]*on error[\s\S]*set slideIdx to totalSlides/);
  assert.match(POLL_SCRIPT, /set slideIdx to slide index of slide range of selection of document window 1[\s\S]*on error[\s\S]*set slideIdx to 1/);
  assert.match(POLL_SCRIPT, /on cleanField\(rawText\)/);
  assert.match(POLL_SCRIPT, /\{return & linefeed, tab, return, linefeed\}/);
  assert.match(POLL_SCRIPT, /set presName to my cleanField\(name of showPres\)/);
  assert.match(POLL_SCRIPT, /set presFull to my cleanField\(full name of showPres\)/);
  assert.match(POLL_SCRIPT, /set presName to my cleanField\(name of docPres\)/);
  assert.match(POLL_SCRIPT, /set presFull to my cleanField\(full name of docPres\)/);

  if (process.platform === 'darwin') {
    const handlerMatch = POLL_SCRIPT.match(/on cleanField\(rawText\)[\s\S]*?end cleanField/);
    assert.ok(handlerMatch);
    const testScript = `${handlerMatch[0]}
set s to "A" & tab & "B" & return & linefeed & "C" & linefeed & "D" & return & "E"
return my cleanField(s)`;
    const cleaned = execFileSync('osascript', ['-e', testScript], { encoding: 'utf8' }).trim();
    assert.equal(cleaned, 'A B C D E');
  }

  const spawned: FakeChildProcess[] = [];
  const bridge = new PowerPointBridge({
    hasPowerPoint: async () => true,
    spawnProcess: () => {
      const p = new FakeChildProcess();
      spawned.push(p);
      return p as unknown as ChildProcess;
    },
    watchdogTimeoutMs: 35,
    killEscalationMs: 10_000,
    restartDelayMs: 5_000,
  });

  bridge.start();
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(spawned.length, 1);
  assert.deepEqual(spawned[0].kills, ['SIGTERM']);

  bridge.stop();
  assert.deepEqual(spawned[0].kills, ['SIGTERM', 'SIGKILL']);
});

test('P1-3: package-mac fuse patcher, MAIN_RUNTIME_DEPS verifier, and start.mjs process pattern enforce hardening', async () => {
  const importEsm = new Function('u', 'return import(u)') as (u: string) => Promise<unknown>;
  const pkgMod = (await importEsm(pathToFileURL(path.join(REPO_ROOT, 'scripts/package-mac.mjs')).href)) as {
    ELECTRON_FUSE_SENTINEL: string;
    FUSE_V1_INDEX: Record<string, number>;
    RELEASE_FUSE_OVERRIDES: Record<number, boolean>;
    patchElectronFuseBuffer: (
      buf: Buffer,
      overrides?: Record<number, boolean>,
    ) => { patchedSlices: number; before: string; after: string };
    verifyMainRuntimeDeps: (buildDir: string, declaredDeps?: string[]) => string[];
  };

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

  assert.throws(() => pkgMod.patchElectronFuseBuffer(Buffer.from('no-sentinel-here')), /sentinel/i);
  assert.throws(() => pkgMod.patchElectronFuseBuffer(makeSlice(2, '101100011')), /version 2/i);
  assert.throws(
    () => pkgMod.patchElectronFuseBuffer(makeSlice(1, 'r01100011'), { [pkgMod.FUSE_V1_INDEX.RunAsNode]: false }),
    /removed/i,
  );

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
  assert.throws(() => pkgMod.verifyMainRuntimeDeps(fakeBuild, ['parse5', 'jszip']), /@scope\/missing-dep/);

  const startMod = (await importEsm(pathToFileURL(path.join(REPO_ROOT, 'scripts/start.mjs')).href)) as {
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

// ── End-to-end main.ts behavioral security, IPC & lifecycle tests ────────────

function makeMainTestDeck(id: string, name: string, sourcePath: string, headline = '核心要点'): Deck {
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
  const studioProtoPath = require.resolve('./studio-protocol');
  const meetingMediaPath = require.resolve('./meeting-media');
  const prevMain = require.cache[mainPath];
  const prevStudioProto = require.cache[studioProtoPath];
  const prevMeetingMedia = require.cache[meetingMediaPath];
  delete require.cache[mainPath];
  delete require.cache[studioProtoPath];
  delete require.cache[meetingMediaPath];

  const prevRoots = {
    DECK_TEST_ROOT: process.env.DECK_TEST_ROOT,
    STUDIO_TEST_ROOT: process.env.STUDIO_TEST_ROOT,
    WIKI_TEST_ROOT: process.env.WIKI_TEST_ROOT,
    MEETING_TEST_ROOT: process.env.MEETING_TEST_ROOT,
  };
  process.env.DECK_TEST_ROOT = path.join(tmpRoot, 'main-sec-decks');
  process.env.STUDIO_TEST_ROOT = path.join(tmpRoot, 'main-sec-studio');
  process.env.WIKI_TEST_ROOT = path.join(tmpRoot, 'main-sec-wiki');
  process.env.MEETING_TEST_ROOT = path.join(tmpRoot, 'main-sec-meetings');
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
      const actual = origLoad.call(this, request, parent, isMain) as typeof import('./displays');
      return {
        ...actual,
        findInternalDisplay: () => fakeScreen.getPrimaryDisplay(),
        probeDisplayMirroring: async () => 'extended',
        probeDisplayTopology: async (list?: readonly Electron.Display[]) => {
          const all = list ?? fakeScreen.getAllDisplays();
          const items = all.map((d, idx) => ({
            id: d.id,
            label: d.label || 'Built-in',
            bounds: d.bounds,
            workArea: d.workArea,
            scaleFactor: 'scaleFactor' in d && typeof d.scaleFactor === 'number' ? d.scaleFactor : 1,
            internal: Boolean(d.internal),
            primary: idx === 0,
            isMirrored: false,
            mirrorCount: 1,
          }));
          return {
            probeStatus: 'ok' as const,
            displays: items,
            mirroredDisplayIds: [],
            safeDisplayIds: items.map((d) => d.id),
            fingerprint: actual.buildTopologyFingerprint(items),
          };
        },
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
    assert.equal(openedExternal.length, 0);

    let prevented = false;
    assert.doesNotThrow(() => {
      appEmitter.emit('before-quit', { preventDefault: () => { prevented = true; } });
    });
    assert.equal(prevented, true);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(quitCalls, 0);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(quitCalls, 1);

    assert.doesNotThrow(() => {
      appEmitter.emit('will-quit');
    });
    assert.equal(reapedCli, 1);

    releaseReady();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(createdWindows.length, 0);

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
    while (createdWindows.length < 1 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(createdWindows.length, 1, 'only prepWindow should be created eagerly at boot');

    assert.ok(willDownloadHandler);
    let dlPrevented = false;
    (willDownloadHandler as (e: { preventDefault: () => void }) => void)({
      preventDefault: () => {
        dlPrevented = true;
      },
    });
    assert.equal(dlPrevented, true);

    const openExternalHandler = ipcHandlers.get('shell:open-external');
    assert.ok(openExternalHandler);
    const prepWin = createdWindows[0];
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

    const setHudHiddenHandler = ipcHandlers.get('live:set-hud-hidden');
    assert.ok(setHudHiddenHandler);
    await setHudHiddenHandler(trustedEvent, false);
    const hudWin0 = createdWindows[1];
    assert.ok(hudWin0, 'HUD window must be lazily created when shown');
    const beforeCrashCount = createdWindows.length;
    hudWin0.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
    assert.equal(createdWindows.length, beforeCrashCount);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(createdWindows.length, beforeCrashCount + 1);
    createdWindows.at(-1)!.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
    await new Promise((r) => setTimeout(r, 360));
    assert.equal(createdWindows.length, beforeCrashCount + 2);
    createdWindows.at(-1)!.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
    await new Promise((r) => setTimeout(r, 680));
    assert.equal(createdWindows.length, beforeCrashCount + 3);
    createdWindows.at(-1)!.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(createdWindows.length, beforeCrashCount + 3);
    await setHudHiddenHandler(trustedEvent, false);
    assert.equal(createdWindows.length, beforeCrashCount + 4);

    const listenReadyListeners = ipcOnHandlers.get('listen:ready') ?? [];
    const listenErrorListeners = ipcOnHandlers.get('listen:error') ?? [];
    assert.ok(listenReadyListeners.length > 0);
    assert.ok(listenErrorListeners.length > 0);
    const trustedListenUrl = pathToFileURL(path.join(__dirname, 'renderer', 'listen.html')).href;
    const trustedFollowerEvent = {
      sender: fakeFollowerSender,
      senderFrame: { parent: null, url: trustedListenUrl },
    };
    for (const fn of listenReadyListeners) fn(trustedFollowerEvent);
    for (const fn of listenErrorListeners) fn(trustedFollowerEvent, 'mic disconnected');
    assert.equal(followerReadyCalls, 1);
    assert.deepEqual(followerErrorCalls, ['mic disconnected']);

    const untrustedFollowerEvent = {
      sender: fakeFollowerSender,
      senderFrame: { parent: {}, url: trustedListenUrl },
    };
    for (const fn of listenReadyListeners) fn(untrustedFollowerEvent);
    for (const fn of listenErrorListeners) fn(untrustedFollowerEvent, 'spoofed subframe error');
    for (const fn of listenReadyListeners) fn(trustedEvent);
    for (const fn of listenErrorListeners) fn(trustedEvent, 'spoofed prep error');
    assert.equal(followerReadyCalls, 1);
    assert.deepEqual(followerErrorCalls, ['mic disconnected']);

    const deleteDeckHandler = ipcHandlers.get('prep:delete-deck');
    assert.ok(deleteDeckHandler);
    deleteDeckOrder.length = 0;
    await deleteDeckHandler(trustedEvent, 'deck-delete-order-test');
    const forgetIdx = deleteDeckOrder.indexOf('pacer.forget:deck-delete-order-test');
    const closeIdx = deleteDeckOrder.indexOf('stage.closeIfMatching:deck-delete-order-test');
    assert.ok(forgetIdx >= 0 && closeIdx >= 0 && forgetIdx < closeIdx);

    const quitCallsBefore = quitCalls;
    const wikiShutdownBefore = wikiShutdownCalls;
    wikiShutdownControl.gate = new Promise<void>((resolve) => {
      wikiShutdownControl.release = resolve;
    });
    appEmitter.emit('before-quit', { preventDefault: () => {} });
    assert.equal(wikiShutdownCalls, wikiShutdownBefore + 1);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(quitCalls, quitCallsBefore);
    wikiShutdownControl.release?.();
    wikiShutdownControl.release = null;
    wikiShutdownControl.gate = null;
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(quitCalls, quitCallsBefore + 1);
    appEmitter.emit('will-quit');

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
    appEmitter.emit('second-instance');
    assert.equal(createdWindows.length, 0);
    releaseInit();
    const initDeadline = Date.now() + 3000;
    while (createdWindows.length < 1 && Date.now() < initDeadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(createdWindows.length, 1);
    createdWindows[0].hide();
    assert.equal(createdWindows[0].isVisible(), false);
    appEmitter.emit('second-instance');
    assert.equal(createdWindows[0].isVisible(), true);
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
    if (prevStudioProto) require.cache[studioProtoPath] = prevStudioProto;
    else delete require.cache[studioProtoPath];
    if (prevMeetingMedia) require.cache[meetingMediaPath] = prevMeetingMedia;
    else delete require.cache[meetingMediaPath];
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

test('P1-1, P1-2, P1-5, P1-6, P2-1, P2-4: main.ts end-to-end IPC, mirror-fuse optimistic hide, liveDeck recovery, studio cleanup, win32 URL trust, and crash/quit guards', async () => {
  const localTmp = await mkdtemp(path.join(os.tmpdir(), 'auro-audit-main-'));
  const prevRoots = {
    SETTINGS_TEST_ROOT: process.env.SETTINGS_TEST_ROOT,
    DECK_TEST_ROOT: process.env.DECK_TEST_ROOT,
    STUDIO_TEST_ROOT: process.env.STUDIO_TEST_ROOT,
    WIKI_TEST_ROOT: process.env.WIKI_TEST_ROOT,
    MEETING_TEST_ROOT: process.env.MEETING_TEST_ROOT,
  };
  process.env.SETTINGS_TEST_ROOT = path.join(localTmp, 'settings');
  process.env.DECK_TEST_ROOT = path.join(localTmp, 'decks');
  process.env.STUDIO_TEST_ROOT = path.join(localTmp, 'studio');
  process.env.WIKI_TEST_ROOT = path.join(localTmp, 'wiki');
  process.env.MEETING_TEST_ROOT = path.join(localTmp, 'meetings');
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

  const deckAPath = path.join(localTmp, 'DeckA.pptx');
  const deckA = makeMainTestDeck('aabbccddeeff', 'DeckA.pptx', deckAPath, 'Deck A 核心结论');
  const studioProjectId = 'st-demo-1234';
  const studioHtmlDir = path.join(process.env.STUDIO_TEST_ROOT, studioProjectId, 'deck');
  const studioHtmlPath = path.join(studioHtmlDir, 'index.html');
  await mkdir(studioHtmlDir, { recursive: true });
  await writeFile(studioHtmlPath, '<html><body><section>Studio</section></body></html>', 'utf8');
  const studioPreviewDeck = makeMainTestDeck('112233445566', 'Studio 方案', studioHtmlPath, 'Studio 预览结论');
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
  const studioProtoPath = require.resolve('./studio-protocol');
  const meetingMediaPath = require.resolve('./meeting-media');
  const prevMain = require.cache[mainPath];
  const prevStudioProto = require.cache[studioProtoPath];
  const prevMeetingMedia = require.cache[meetingMediaPath];
  delete require.cache[mainPath];
  delete require.cache[studioProtoPath];
  delete require.cache[meetingMediaPath];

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
        probeDisplayTopology: async (list?: readonly Electron.Display[]) => {
          probeCalls += 1;
          const probe = await probeHandler();
          const all = (list ?? (displays as unknown as Electron.Display[])) as Electron.Display[];
          if (probe === 'unknown') {
            return actual.buildFailClosedTopologySnapshot(all, { primaryDisplayId: all[0]?.id ?? null });
          }
          const mirrored = probe === 'mirrored';
          const items = all.map((d, idx) => ({
            id: d.id,
            label: d.label || 'Display',
            bounds: d.bounds,
            workArea: d.workArea,
            scaleFactor: 'scaleFactor' in d && typeof d.scaleFactor === 'number' ? d.scaleFactor : 1,
            internal: Boolean(d.internal),
            primary: idx === 0,
            isMirrored: mirrored,
            mirrorCount: mirrored ? 2 : 1,
          }));
          return {
            probeStatus: 'ok' as const,
            displays: items,
            mirroredDisplayIds: mirrored ? items.map((d) => d.id) : [],
            safeDisplayIds: mirrored ? [] : items.map((d) => d.id),
            fingerprint: actual.buildTopologyFingerprint(items),
          };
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

    const deadline = Date.now() + 3000;
    while (!createdWindows.some((w) => w.pageName === 'prep') && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(createdWindows.length, 1, 'only prepWindow should be created eagerly at boot');
    const prepWin = createdWindows.find((w) => w.pageName === 'prep')!;
    assert.ok(prepWin);

    const makeEvent = (win: MockWindow) => ({
      sender: win.webContents,
      senderFrame: win.webContents.mainFrame,
    });

    // Lazily materialize HUD and Mini via real IPC actions
    const setHudHidden = ipcHandlers.get('live:set-hud-hidden')!;
    const collapseMini = ipcHandlers.get('live:collapse-mini')!;
    await setHudHidden(makeEvent(prepWin), false);
    await collapseMini(makeEvent(prepWin));
    await new Promise((r) => setTimeout(r, 20));
    const hudWin = createdWindows.find((w) => w.pageName === 'hud')!;
    const miniWin = createdWindows.find((w) => w.pageName === 'mini')!;
    assert.ok(hudWin && miniWin && prepWin);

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
    const trustBase = path.join(localTmp, 'trusted-renderer');
    const outsideFile = path.join(localTmp, 'outside-secret.html');
    await mkdir(trustBase, { recursive: true });
    await writeFile(outsideFile, 'secret', 'utf8');
    const symEscape = path.join(trustBase, 'escape.html');
    await symlink(outsideFile, symEscape);
    assert.equal(mainMod.isFilePathInsideTrustedDirs(symEscape, [trustBase]), false);

    miniWin.sent.length = 0;
    miniWin.webContents.emit('did-finish-load');
    const initChannels = miniWin.sent.map((m) => m.channel);
    assert.ok(initChannels.includes('live-state'));
    assert.ok(initChannels.includes('meeting-state'));
    assert.ok(initChannels.includes('pace-state'));
    assert.ok(initChannels.includes('prep-state'));

    const paceGet = ipcHandlers.get('pace:get')!;
    const paceAdvance = ipcHandlers.get('pace:advance')!;
    assert.doesNotThrow(() => paceGet(makeEvent(miniWin)));
    assert.doesNotThrow(() => paceGet(makeEvent(prepWin)));
    assert.doesNotThrow(() => paceAdvance(makeEvent(miniWin)));
    assert.throws(() => paceGet(makeEvent(hudWin)), /Unauthorized IPC sender/);
    assert.throws(() => paceAdvance(makeEvent(hudWin)), /Unauthorized IPC sender/);

    const settingsUpdate = ipcHandlers.get('settings:update')!;
    miniWin.sent.length = 0;
    await settingsUpdate(makeEvent(prepWin), { coach: { meetingDefaultMode: 'offline' } });
    assert.equal(miniWin.sent.filter((m) => m.channel === 'prep-state').length, 1);
    miniWin.sent.length = 0;
    await settingsUpdate(makeEvent(prepWin), { concurrency: 5 });
    assert.equal(miniWin.sent.filter((m) => m.channel === 'prep-state').length, 0);

    await setHudHidden(makeEvent(prepWin), false);
    await collapseMini(makeEvent(prepWin));
    assert.equal(hudWin.visible, true);
    assert.equal(miniWin.visible, true);

    for (const fn of ipcOnHandlers.get('mini:drag') ?? []) fn(makeEvent(miniWin), 'start');

    let releaseProbe!: (res: 'mirrored' | 'extended') => void;
    probeHandler = () =>
      new Promise<'mirrored' | 'extended'>((resolve) => {
        releaseProbe = resolve;
      });
    const probeBefore = probeCalls;
    displays = [displays[0]];
    screenEmitter.emit('display-removed');

    assert.equal(hudWin.visible, false);
    assert.equal(miniWin.visible, false);
    assert.equal(probeCalls, probeBefore + 1);

    await setHudHidden(makeEvent(prepWin), false);
    assert.equal(hudWin.visible, false);

    releaseProbe('extended');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(hudWin.visible, true);
    assert.equal(miniWin.visible, true);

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
    assert.equal(hudWin.hideCalls, hideCallsBefore);
    assert.equal(hudWin.visible, true);

    displays = [displays[0]];
    probeHandler = () =>
      new Promise<'mirrored' | 'extended'>((resolve) => {
        releaseProbe = resolve;
      });
    screenEmitter.emit('display-metrics-changed', {}, displays[0], ['scaleFactor']);
    assert.equal(hudWin.visible, false);
    releaseProbe('extended');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(hudWin.visible, true);

    const bridgeInst = refs.bridge;
    const stageInst = refs.stage;
    const studioInst = refs.studio;
    const pacerInst = refs.pacer;
    assert.ok(bridgeInst && stageInst && studioInst && pacerInst);
    bridgeInst.emit('state', { kind: 'edit', slide: 1, total: 2, name: 'DeckA.pptx', path: deckAPath });
    await new Promise((r) => setTimeout(r, 25));

    const setMode = ipcHandlers.get('live:set-mode')!;
    await setMode(makeEvent(prepWin), 'guidance');
    studioInst.project = { id: studioProjectId, title: 'Studio 方案', slides: [{}, {}] };
    const startPreviewShow = ipcHandlers.get('studio:start-preview-show')!;

    stageStartMode = 'fail';
    await assert.rejects(async () => {
      await startPreviewShow(makeEvent(prepWin), 1);
    }, /studio stage start failed/);
    const liveGet = ipcHandlers.get('live:get')!;
    assert.equal((liveGet(makeEvent(prepWin)) as { mode: string }).mode, 'guidance');

    stageStartMode = 'cancel';
    await startPreviewShow(makeEvent(prepWin), 1);
    assert.equal((liveGet(makeEvent(prepWin)) as { mode: string }).mode, 'guidance');

    stageStartMode = 'ok';
    await startPreviewShow(makeEvent(prepWin), 1);
    assert.equal(stageInst.active, true);
    miniWin.sent.length = 0;
    await ipcHandlers.get('pace:toggle')!(makeEvent(prepWin));
    assert.ok(miniWin.sent.some((m) => m.channel === 'pace-state'));

    stageInst.close();
    await new Promise((r) => setTimeout(r, 30));

    hudWin.sent.length = 0;
    bridgeInst.emit('state', { kind: 'show', slide: 1, total: 2, name: 'DeckA.pptx', path: deckAPath });
    await new Promise((r) => setTimeout(r, 30));
    const lastHudAfterReturn = hudWin.sent.filter((m) => m.channel === 'hud-status').at(-1)?.payload as
      | { deckName: string | null; slide: { cards?: { guidance?: { headline?: string } } } | null }
      | undefined;
    assert.equal(lastHudAfterReturn?.deckName, 'DeckA.pptx');
    assert.equal(lastHudAfterReturn?.slide?.cards?.guidance?.headline, 'Deck A 核心结论');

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

    bridgeInst.emit('state', { kind: 'none' });
    await new Promise((r) => setTimeout(r, 20));
    await startPreviewShow(makeEvent(prepWin), 1);
    assert.equal(stageInst.active, true);
    const prevCloseStudioCalls = stageInst.closeIfStudioCalls;
    pacerInst.forgotten.length = 0;
    hudWin.sent.length = 0;

    await ipcHandlers.get('data:clear-storage')!(makeEvent(prepWin), 'studio');
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(stageInst.closeIfStudioCalls > prevCloseStudioCalls);
    assert.equal(stageInst.active, false);
    assert.ok(pacerInst.forgotten.includes(studioPreviewDeck.id));
    assert.ok(studioInst.reloadCalls >= 1);
    const hudAfterStudioClear = hudWin.sent.filter((m) => m.channel === 'hud-status').at(-1)?.payload as
      | { deckName: string | null }
      | undefined;
    assert.equal(hudAfterStudioClear?.deckName, null);

    const expandMini = ipcHandlers.get('live:expand-mini')!;
    await expandMini(makeEvent(miniWin));
    assert.equal(prepWin.visible, true);
    const setRecShortcuts = ipcHandlers.get('shortcuts:set-recording')!;
    await setRecShortcuts(makeEvent(prepWin), true);
    const registerBeforeCrash = registerCalls;
    const windowsBeforeCrash = createdWindows.length;

    prepWin.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
    assert.equal(prepWin.destroyed, true);
    assert.equal(quitCalls, 0);
    assert.ok(registerCalls > registerBeforeCrash);

    await new Promise((r) => setTimeout(r, 220));
    assert.equal(createdWindows.length, windowsBeforeCrash + 1);
    const recoveredPrep = createdWindows[createdWindows.length - 1];
    assert.equal(recoveredPrep.pageName, 'prep');
    assert.equal(recoveredPrep.destroyed, false);

    refs.wikiShutdownGate = new Promise<void>((resolve) => {
      refs.releaseWikiShutdown = resolve;
    });
    const unregBeforeQuit = unregisterAllCalls;
    let prevented = false;
    appEmitter.emit('before-quit', { preventDefault: () => { prevented = true; } });
    assert.equal(prevented, true);
    assert.equal(unregisterAllCalls, unregBeforeQuit + 1);
    refs.releaseWikiShutdown?.();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(quitCalls, 1);
    appEmitter.emit('will-quit');
  } finally {
    modAny._load = origLoad;
    if (prevMain) require.cache[mainPath] = prevMain;
    else delete require.cache[mainPath];
    if (prevStudioProto) require.cache[studioProtoPath] = prevStudioProto;
    else delete require.cache[studioProtoPath];
    if (prevMeetingMedia) require.cache[meetingMediaPath] = prevMeetingMedia;
    else delete require.cache[meetingMediaPath];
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
