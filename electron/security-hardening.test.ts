import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import Module from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { listModels, pingModel } from './llm';
import { PowerPointBridge } from './ppt-bridge';
import {
  imageGenKeyInfo,
  isDashScopeUrl,
  llmKeyInfo,
  loadSettings,
  openaiApiKey,
  qwenApiKey,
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
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'aside-security-hardening-'));
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env.SETTINGS_TEST_ROOT = tmpRoot;
});

after(async () => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
});

async function resetSettings(raw: Record<string, unknown> = {}) {
  await writeFile(path.join(tmpRoot, 'settings.json'), JSON.stringify(raw, null, 2), 'utf8');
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
