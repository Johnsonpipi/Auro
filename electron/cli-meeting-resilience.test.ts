import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import {
  clearAgyModelCache,
  generateJsonViaAgyCli,
  listAgyModels,
  openAgyAcpSession,
  withAgyJsonSession,
} from './agy-cli';
import {
  generateJsonViaClaudeCli,
  resetClaudeCliFlagCacheForTest,
  runClaudeExecTurn,
} from './claude-cli';
import {
  buildCliEnv,
  execCliSimple,
  isProcessGroupAlive,
  terminateChildProcess,
  trackActiveCliProcess,
} from './cli-runtime';
import {
  buildCliEnv as codexReexportedBuildCliEnv,
  generateJsonViaCodexCli,
  isReadOnlyStudioTool,
  runCodexExecTurn,
  terminateChildProcess as codexReexportedTerminateChildProcess,
} from './codex-cli';
import {
  DEFAULT_UPLOAD_POLL_TIMEOUT_MS,
  GeminiError,
  generateJson as generateGeminiJson,
  listModels as listGeminiModels,
  pingModel as pingGeminiModel,
  resetGeminiJsonCacheCapsForTest,
  uploadFile,
} from './gemini';
import {
  ensureGeminiExplicitCache,
  resetGeminiExplicitCacheForTest,
} from './gemini-cache';
import {
  generateOpenAiJson,
  listModels as listLlmModels,
  LlmError,
  pingModel as pingLlmModel,
  resetOpenAiJsonCapsForTest,
} from './llm';
import {
  buildOpenAiMessages,
  createGeminiPartAccumulator,
  createOpenAiStreamAccumulator,
  resetAgentCapabilityCachesForTest,
  runAgentTurn,
  type AgentToolSpec,
} from './llm-agent';
import {
  extractCompletedArrayObjects,
  isLikelyTruncatedJsonError,
  parseModelJson,
} from './llm-json';
import {
  AFCONVERT_TIMEOUT_MS,
  archiveImportedAudio,
  decodeAudioFileToWavFile,
  encodePcm16ToM4a,
  runAfconvert,
} from './meeting-audio';
import {
  isAllowedMeetingMediaRequest,
  MEETING_MEDIA_SCHEME_SPEC,
  parseByteRange,
} from './meeting-media';
import { flushSettingsWrites, loadSettings, updateSettings } from './settings';
import {
  DEFAULT_TRANSCRIBE_TIMEOUT_MS,
  encodeWav,
  transcribe,
  TranscribeError,
} from './transcriber';
import { writeNodeCliMock } from './test-support/cli-mock';
import type { CoachSettings } from './types';

let tmpRoot = '';
let prevSettingsRoot: string | undefined;

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'auro-cli-resilience-'));
  prevSettingsRoot = process.env.SETTINGS_TEST_ROOT;
  process.env.SETTINGS_TEST_ROOT = path.join(tmpRoot, 'settings');
  await mkdir(process.env.SETTINGS_TEST_ROOT, { recursive: true });
  await loadSettings();
});

after(async () => {
  await flushSettingsWrites().catch(() => {});
  if (prevSettingsRoot === undefined) delete process.env.SETTINGS_TEST_ROOT;
  else process.env.SETTINGS_TEST_ROOT = prevSettingsRoot;
  await loadSettings().catch(() => {});
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
});

async function startTempServer(
  handler: http.RequestListener,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

async function writeExecutableScript(name: string, body: string): Promise<string> {
  return writeNodeCliMock(path.join(tmpRoot, name), body);
}

function makeCoachSettings(overrides: Partial<CoachSettings> = {}): CoachSettings {
  return {
    provider: 'openai',
    deviceId: '',
    language: 'zh',
    hotwords: '',
    assistModel: '',
    stallSeconds: 4,
    showTranscript: true,
    followScript: true,
    persona: 'calm',
    personaName: '',
    geminiModel: 'gemini-2.5-flash',
    openaiBaseUrl: 'http://127.0.0.1:18999/v1',
    openaiModel: 'whisper-1',
    qwenBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    qwenModel: 'qwen3-asr-flash',
    meetingDefaultMode: 'online',
    ...overrides,
  };
}

// ── 1. aside-media:// byte-range & origin restriction ────────────────────────

test('parseByteRange returns invalid for suffix and standard ranges on 0-byte files', () => {
  assert.equal(parseByteRange('bytes=-500', 0), 'invalid');
  assert.equal(parseByteRange('bytes=-1', 0), 'invalid');
  assert.equal(parseByteRange('bytes=0-0', 0), 'invalid');
  assert.equal(parseByteRange('bytes=0-', 0), 'invalid');
  assert.equal(parseByteRange('bytes=-0', 100), 'invalid');
  assert.deepEqual(parseByteRange('bytes=-500', 120), { start: 0, end: 119 });
});

test('MEETING_MEDIA_SCHEME_SPEC disables CORS/FetchAPI and isAllowedMeetingMediaRequest blocks untrusted origins', () => {
  assert.equal(MEETING_MEDIA_SCHEME_SPEC.privileges.corsEnabled, false);
  assert.equal(MEETING_MEDIA_SCHEME_SPEC.privileges.supportFetchAPI, false);
  assert.equal(MEETING_MEDIA_SCHEME_SPEC.privileges.stream, true);

  assert.equal(
    isAllowedMeetingMediaRequest(
      {
        method: 'GET',
        headers: new Headers({
          'sec-fetch-dest': 'audio',
          'sec-fetch-mode': 'no-cors',
          'sec-fetch-site': 'cross-site',
        }),
        referrer: '',
      },
      undefined,
    ),
    true,
  );

  assert.equal(
    isAllowedMeetingMediaRequest(
      {
        method: 'GET',
        headers: new Headers({
          referer: 'file:///Applications/Aside.app/Contents/Resources/app/build/renderer/prep.html',
          'sec-fetch-dest': 'audio',
          'sec-fetch-mode': 'no-cors',
        }),
      },
      undefined,
    ),
    true,
  );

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
    ),
    true,
  );

  assert.equal(
    isAllowedMeetingMediaRequest(
      {
        method: 'GET',
        headers: new Headers({
          referer: 'studio://project/proj_123/deck/index.html',
          'sec-fetch-dest': 'audio',
          'sec-fetch-mode': 'no-cors',
        }),
      },
      'http://localhost:5173/',
    ),
    false,
  );
  assert.equal(
    isAllowedMeetingMediaRequest(
      {
        method: 'GET',
        headers: new Headers({ origin: 'studio://project', 'sec-fetch-dest': 'audio' }),
      },
      'http://localhost:5173/',
    ),
    false,
  );
  assert.equal(
    isAllowedMeetingMediaRequest(
      {
        method: 'GET',
        headers: new Headers({ referer: 'https://evil.example/page.html', 'sec-fetch-dest': 'audio' }),
      },
      'http://localhost:5173/',
    ),
    false,
  );
  assert.equal(
    isAllowedMeetingMediaRequest(
      {
        method: 'GET',
        headers: new Headers({ 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' }),
      },
      'http://localhost:5173/',
    ),
    false,
  );
});

// ── 2. gemini-cache, Gemini upload/SSE/guardrails & LLM key/SSE/retry ────────

test('ensureGeminiExplicitCache keeps shared fetch alive when Worker #1 aborts while Worker #2 waits', async () => {
  resetGeminiExplicitCacheForTest();

  let fetchCalls = 0;
  let capturedSignal: AbortSignal | null | undefined;
  let resolveFetch!: (res: Response) => void;

  const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    fetchCalls += 1;
    capturedSignal = init?.signal;
    return await new Promise<Response>((resolve, reject) => {
      resolveFetch = resolve;
      init?.signal?.addEventListener(
        'abort',
        () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
        { once: true },
      );
    });
  }) as unknown as typeof fetch;

  const baseParams = {
    apiKey: 'fixture-g-multi-waiter-1',
    model: 'gemini-2.5-pro',
    systemPrompt: 'system prompt',
    staticPrefix: 'S'.repeat(200),
    minChars: 100,
    fetchImpl: mockFetch,
  };

  const ctrl1 = new AbortController();
  const ctrl2 = new AbortController();

  const p1 = ensureGeminiExplicitCache({ ...baseParams, signal: ctrl1.signal });
  const p2 = ensureGeminiExplicitCache({ ...baseParams, signal: ctrl2.signal });

  assert.equal(fetchCalls, 1);
  assert.ok(capturedSignal);
  assert.equal(capturedSignal.aborted, false);

  ctrl1.abort();
  await assert.rejects(() => p1, { name: 'AbortError' });
  assert.equal(capturedSignal.aborted, false);

  resolveFetch(
    new Response(
      JSON.stringify({
        name: 'cachedContents/shared-ok-1',
        expireTime: new Date(Date.now() + 1800_000).toISOString(),
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ),
  );
  assert.equal(await p2, 'cachedContents/shared-ok-1');
});

test('ensureGeminiExplicitCache rejects Worker #2 immediately on abort and only aborts shared fetch when ALL waiters abort', async () => {
  resetGeminiExplicitCacheForTest();

  let fetchCalls = 0;
  const fetchSignals: AbortSignal[] = [];

  const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    fetchCalls += 1;
    const sig = init?.signal;
    if (sig) fetchSignals.push(sig);
    if (fetchCalls === 1) {
      return await new Promise<Response>((_resolve, reject) => {
        sig?.addEventListener(
          'abort',
          () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
          { once: true },
        );
      });
    }
    return new Response(
      JSON.stringify({
        name: 'cachedContents/fresh-after-abort',
        expireTime: new Date(Date.now() + 1800_000).toISOString(),
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }) as unknown as typeof fetch;

  const baseParams = {
    apiKey: 'fixture-g-multi-waiter-2',
    model: 'gemini-2.5-pro',
    systemPrompt: 'system prompt',
    staticPrefix: 'T'.repeat(200),
    minChars: 100,
    fetchImpl: mockFetch,
  };

  const ctrl1 = new AbortController();
  const ctrl2 = new AbortController();

  const p1 = ensureGeminiExplicitCache({ ...baseParams, signal: ctrl1.signal });
  const p2 = ensureGeminiExplicitCache({ ...baseParams, signal: ctrl2.signal });

  ctrl2.abort();
  await assert.rejects(() => p2, { name: 'AbortError' });
  assert.equal(fetchSignals[0].aborted, false);

  ctrl1.abort();
  await assert.rejects(() => p1, { name: 'AbortError' });
  assert.equal(fetchSignals[0].aborted, true);

  const h3 = await ensureGeminiExplicitCache(baseParams);
  assert.equal(h3, 'cachedContents/fresh-after-abort');
  assert.equal(fetchCalls, 2);
});

test('meeting-audio functions reject immediately on aborted AbortSignal and enforce default 120s timeout constant', async () => {
  assert.equal(AFCONVERT_TIMEOUT_MS, 120_000);
  const ctrl = new AbortController();
  ctrl.abort();

  await assert.rejects(() => runAfconvert(['--help'], { signal: ctrl.signal }), { name: 'AbortError' });
  await assert.rejects(() => decodeAudioFileToWavFile('-leading-dash.wav', undefined, { signal: ctrl.signal }), {
    name: 'AbortError',
  });
  await assert.rejects(
    () => encodePcm16ToM4a(new Int16Array(160), '/tmp/unused.m4a', 16000, { signal: ctrl.signal }),
    { name: 'AbortError' },
  );
  await assert.rejects(
    () => archiveImportedAudio('-leading-dash.mp3', '/tmp/unused.m4a', { signal: ctrl.signal }),
    { name: 'AbortError' },
  );
});

test('transcribe supports caller AbortSignal cancellation and inner timeout enforcement (both TimeoutError and Electron AbortError)', async () => {
  assert.equal(DEFAULT_TRANSCRIBE_TIMEOUT_MS, 45_000);
  const wav = encodeWav(new Int16Array(160).buffer, 16000);
  const settings = makeCoachSettings();

  const preAborted = new AbortController();
  preAborted.abort();
  let called = false;
  await assert.rejects(
    () =>
      transcribe(wav, { terms: [], previous: '' }, settings, {
        signal: preAborted.signal,
        fetchImpl: (async () => {
          called = true;
          return new Response('{}');
        }) as unknown as typeof fetch,
      }),
    { name: 'AbortError' },
  );
  assert.equal(called, false);

  // Simulate Electron net.fetch rejecting with plain AbortError on any signal abort
  const hangingFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    return await new Promise<Response>((_resolve, reject) => {
      const keepAlive = setTimeout(() => {}, 5_000);
      const onAbort = () => {
        clearTimeout(keepAlive);
        reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
      };
      if (init?.signal?.aborted) onAbort();
      else init?.signal?.addEventListener('abort', onAbort, { once: true });
    });
  }) as unknown as typeof fetch;

  const callerCtrl = new AbortController();
  const inFlight = transcribe(wav, { terms: [], previous: '' }, settings, {
    signal: callerCtrl.signal,
    timeoutMs: 5_000,
    fetchImpl: hangingFetch,
  });
  setTimeout(() => callerCtrl.abort(), 15);
  await assert.rejects(
    () => inFlight,
    (err: unknown) => err instanceof Error && err.name === 'AbortError' && !(err instanceof TranscribeError),
  );

  await assert.rejects(
    () =>
      transcribe(wav, { terms: [], previous: '' }, settings, {
        timeoutMs: 25,
        fetchImpl: hangingFetch,
      }),
    (err: unknown) => err instanceof TranscribeError && err.status === 408 && /超时/.test(err.message),
  );
});

test('uploadFile enforces polling deadline, step timeouts, caller AbortSignal, and zero-copy byte fidelity', async () => {
  assert.equal(DEFAULT_UPLOAD_POLL_TIMEOUT_MS, 180_000);
  const sampleFile = path.join(tmpRoot, 'deck-upload.pdf');
  const payload = Buffer.from('%PDF-1.4-MOCK-CONTENT-1234567890');
  await writeFile(sampleFile, payload);

  const processingFetch = (async (url: string | URL | Request) => {
    const u = String(url);
    if (u.includes('/upload/v1beta/files')) {
      return new Response('', { status: 200, headers: { 'x-goog-upload-url': 'https://upload.test/session-1' } });
    }
    if (u === 'https://upload.test/session-1') {
      return new Response(
        JSON.stringify({ file: { name: 'files/abc123', state: 'PROCESSING', uri: 'https://files/abc123' } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response(
      JSON.stringify({ name: 'files/abc123', state: 'PROCESSING', uri: 'https://files/abc123' }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }) as unknown as typeof fetch;

  await assert.rejects(
    () =>
      uploadFile(sampleFile, 'application/pdf', 'deck.pdf', {
        apiKey: 'fixture-g-upload-test',
        pollTimeoutMs: 40,
        pollIntervalMs: 10,
        fetchImpl: processingFetch,
      }),
    /超时/,
  );

  const ctrl = new AbortController();
  setTimeout(() => ctrl.abort(), 15);
  await assert.rejects(
    () =>
      uploadFile(sampleFile, 'application/pdf', 'deck.pdf', {
        apiKey: 'fixture-g-upload-test',
        pollTimeoutMs: 5_000,
        pollIntervalMs: 1_000,
        signal: ctrl.signal,
        fetchImpl: processingFetch,
      }),
    { name: 'AbortError' },
  );

  const keepAliveHangingFetch = (init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      const keepAlive = setTimeout(() => {}, 5000);
      init?.signal?.addEventListener(
        'abort',
        () => {
          clearTimeout(keepAlive);
          reject(new DOMException('Aborted', 'AbortError'));
        },
        { once: true },
      );
    });

  await assert.rejects(
    () =>
      uploadFile(sampleFile, 'application/pdf', 'sample.pdf', {
        apiKey: 'AIza-test',
        startTimeoutMs: 25,
        fetchImpl: ((_url: unknown, init?: RequestInit) => keepAliveHangingFetch(init)) as typeof fetch,
      }),
    (err: unknown) => err instanceof GeminiError && /超时/.test(err.message),
  );

  let step = 0;
  await assert.rejects(
    () =>
      uploadFile(sampleFile, 'application/pdf', 'sample.pdf', {
        apiKey: 'AIza-test',
        uploadTimeoutMs: 25,
        fetchImpl: ((_url: unknown, init?: RequestInit) => {
          step += 1;
          if (step === 1) {
            return Promise.resolve(
              new Response('', { status: 200, headers: { 'x-goog-upload-url': 'https://example.test/upload/1' } }),
            );
          }
          return keepAliveHangingFetch(init);
        }) as typeof fetch,
      }),
    (err: unknown) => err instanceof GeminiError && /超时/.test(err.message),
  );

  let receivedBody: Uint8Array | null = null;
  let callIdx = 0;
  const uri = await uploadFile(sampleFile, 'application/pdf', 'sample.pdf', {
    apiKey: 'AIza-test',
    fetchImpl: (async (_url: unknown, init?: RequestInit) => {
      callIdx += 1;
      if (callIdx === 1) {
        return new Response('', { status: 200, headers: { 'x-goog-upload-url': 'https://example.test/upload/ok' } });
      }
      assert.ok(init?.body instanceof Uint8Array);
      receivedBody = init.body;
      return new Response(JSON.stringify({ file: { name: 'files/abc', uri: 'https://gemini/files/abc', state: 'ACTIVE' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch,
  });
  assert.equal(uri, 'https://gemini/files/abc');
  assert.ok(receivedBody);
  assert.deepEqual(Buffer.from(receivedBody), payload);
});

test('Gemini SSE parsers tolerate malformed JSON frames without crashing', async () => {
  const acc = createGeminiPartAccumulator();
  acc.feedEvent('{not-valid-json');
  acc.feedEvent(JSON.stringify({ candidates: [{ content: { parts: [{ text: '正常文本' }] } }] }));
  assert.equal(acc.result().text, '正常文本');

  resetGeminiJsonCacheCapsForTest();
  const sseBody = [
    'data: {corrupt-frame',
    '',
    `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }] })}`,
    '',
  ].join('\n');
  const mockFetch = (async () =>
    new Response(sseBody, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })) as unknown as typeof fetch;

  const out = await generateGeminiJson<{ ok: boolean }>(
    'gemini-2.5-flash',
    'sys',
    [{ text: 'hi' }],
    { type: 'OBJECT', properties: { ok: { type: 'BOOLEAN' } }, required: ['ok'] },
    { fast: true, apiKey: 'AIza-sse-test', fetchImpl: mockFetch },
  );
  assert.deepEqual(out, { ok: true });
});

test('P1-13 & P1-14: SSE endpoints classify HTTP 200 JSON error envelopes, reject non-SSE HTML, and enforce fetchTimeoutMs', async () => {
  resetOpenAiJsonCapsForTest();
  resetAgentCapabilityCachesForTest();

  let mode: 'json-error-429' | 'html-200' | 'json-error-401' | 'json-ok' | 'gemini-json-error' | 'gemini-text' =
    'json-error-429';

  const srv = await startTempServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (mode === 'json-error-429') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Quota exceeded', code: 'rate_limit_exceeded' } }));
      } else if (mode === 'html-200') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<html><body>Captive Portal Login</body></html>');
      } else if (mode === 'json-error-401') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Invalid upstream token', code: 'invalid_api_key' } }));
      } else if (mode === 'json-ok') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: 'non-stream-fallback-ok' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
          }),
        );
      } else if (mode === 'gemini-json-error') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 403, status: 'PERMISSION_DENIED', message: 'Key restricted' } }));
      } else {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('upstream proxy error without SSE framing');
      }
    });
  });

  try {
    mode = 'json-error-429';
    await assert.rejects(
      () =>
        generateOpenAiJson(
          'gpt-4o-mini',
          'sys',
          [{ text: 'hi' }],
          { type: 'OBJECT', properties: { ok: { type: 'BOOLEAN' } } },
          { baseUrl: srv.url, apiKey: 'sk-test', stream: true },
        ),
      (err: unknown) => err instanceof LlmError && err.status === 429 && /Quota exceeded/.test(err.message),
    );

    mode = 'html-200';
    await assert.rejects(
      () =>
        generateOpenAiJson(
          'gpt-4o-mini',
          'sys',
          [{ text: 'hi' }],
          { type: 'OBJECT', properties: { ok: { type: 'BOOLEAN' } } },
          { baseUrl: srv.url, apiKey: 'sk-test', stream: true },
        ),
      (err: unknown) => err instanceof LlmError && /SSE|Captive Portal/.test(err.message),
    );

    mode = 'json-error-401';
    await assert.rejects(
      () =>
        runAgentTurn('sys', [{ role: 'user', text: 'hi' }], [], {
          provider: 'openai',
          model: 'gpt-4o-mini',
          baseUrl: srv.url,
          apiKey: 'sk-test',
          fetchImpl: globalThis.fetch,
        }),
      (err: unknown) => err instanceof LlmError && err.status === 401 && /Invalid upstream token/.test(err.message),
    );

    mode = 'json-ok';
    const okRes = await runAgentTurn('sys', [{ role: 'user', text: 'hi' }], [], {
      provider: 'openai',
      model: 'gpt-4o-mini',
      baseUrl: srv.url,
      apiKey: 'sk-test',
      fetchImpl: globalThis.fetch,
    });
    assert.equal(okRes.text, 'non-stream-fallback-ok');

    mode = 'gemini-json-error';
    await assert.rejects(
      () =>
        runAgentTurn('sys', [{ role: 'user', text: 'hi' }], [], {
          provider: 'gemini',
          model: 'models/gemini-2.5-pro',
          baseUrl: srv.url,
          apiKey: 'AIza-test',
          fetchImpl: globalThis.fetch,
        }),
      (err: unknown) => err instanceof LlmError && err.status === 403 && /Key restricted/.test(err.message),
    );

    mode = 'gemini-text';
    await assert.rejects(
      () =>
        generateGeminiJson(
          'models/gemini-2.5-flash',
          'sys',
          [{ text: 'hi' }],
          { type: 'OBJECT', properties: { ok: { type: 'BOOLEAN' } } },
          { baseUrl: srv.url, apiKey: 'AIza-test', fetchImpl: globalThis.fetch },
        ),
      (err: unknown) => err instanceof LlmError && /SSE|upstream proxy/.test(err.message),
    );

    const hangingFetch: typeof fetch = (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
          { once: true },
        );
      });
    const t0 = Date.now();
    await assert.rejects(
      () =>
        generateOpenAiJson(
          'gpt-4o-mini',
          'sys',
          [{ text: 'hi' }],
          { type: 'OBJECT', properties: { ok: { type: 'BOOLEAN' } } },
          { baseUrl: srv.url, apiKey: 'sk-test', stream: false, fetchTimeoutMs: 40, fetchImpl: hangingFetch },
        ),
      (err: unknown) => err instanceof LlmError && err.status === 504 && /无响应|超时/.test(err.message),
    );
    assert.ok(Date.now() - t0 < 2000);
  } finally {
    await srv.close();
  }
});

test('P2-1, P2-8 & P2-13: llm-agent isolates Pass-1 capability downgrades, maps SSE string error codes, never retries non-idle HTTP 400, and avoids empty content arrays', async () => {
  resetAgentCapabilityCachesForTest();

  const wire = buildOpenAiMessages(
    '系统提示',
    [
      { role: 'user', text: '第一轮对话' },
      { role: 'assistant', text: '收到', toolCalls: [] },
      { role: 'user', text: '', images: [{ mimeType: 'image/png', data: 'iVBORw0KGgo=' }] },
    ],
    false,
    { cacheControl: true },
  );
  const userMsgs = wire.filter((m) => m.role === 'user');
  const tailUserMsg = userMsgs[userMsgs.length - 1];
  assert.ok(Array.isArray(tailUserMsg?.content));
  assert.deepEqual((tailUserMsg.content as Record<string, unknown>[])[0], {
    type: 'text',
    text: '请继续',
    cache_control: { type: 'ephemeral' },
  });

  const acc429 = createOpenAiStreamAccumulator({});
  assert.throws(
    () => acc429.feedEvent(JSON.stringify({ error: { message: 'Slow down', code: 'rate_limit_exceeded' } })),
    (err: unknown) => err instanceof LlmError && err.status === 429,
  );
  const acc503 = createOpenAiStreamAccumulator({});
  assert.throws(
    () => acc503.feedEvent(JSON.stringify({ error: { message: 'Busy', code: 'overloaded_error' } })),
    (err: unknown) => err instanceof LlmError && err.status === 503,
  );

  const requests: Array<Record<string, unknown>> = [];
  const srv = await startTempServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.from(c)));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      requests.push(body);
      if ('reasoning_effort' in body) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Extra field not permitted: reasoning_effort' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(
        `data: ${JSON.stringify({ choices: [{ delta: { content: 'isolated-ok' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
      );
    });
  });

  try {
    const tools: AgentToolSpec[] = [{ name: 'ping', description: 'ping', parameters: { type: 'object', properties: {} } }];
    const msgs = [
      {
        role: 'user' as const,
        staticPrefix: '静态前缀内容'.repeat(200),
        dynamicSuffix: '动态问题',
        text: `${'静态前缀内容'.repeat(200)}\n动态问题`,
      },
    ];
    const r1 = await runAgentTurn('sys', msgs, tools, {
      provider: 'openai',
      model: 'claude-3-7-sonnet',
      baseUrl: srv.url,
      apiKey: 'sk-test',
      thinkingEffort: 'high',
      fetchImpl: globalThis.fetch,
    });
    assert.equal(r1.text, 'isolated-ok');

    const r2 = await runAgentTurn('sys', msgs, tools, {
      provider: 'openai',
      model: 'claude-3-7-sonnet',
      baseUrl: srv.url,
      apiKey: 'sk-test',
      thinkingEffort: 'high',
      fetchImpl: globalThis.fetch,
    });
    assert.equal(r2.text, 'isolated-ok');
    const lastBody = requests[requests.length - 1];
    assert.equal('reasoning_effort' in lastBody, false);
    assert.ok(JSON.stringify(lastBody.messages).includes('"cache_control"'));
  } finally {
    await srv.close();
  }

  let fatalCalls = 0;
  const fatalSrv = await startTempServer((req, res) => {
    fatalCalls += 1;
    req.resume();
    req.on('end', () => {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'context_length_exceeded: network trace payload too large' } }));
    });
  });
  try {
    await assert.rejects(
      () =>
        runAgentTurn('sys', [{ role: 'user', text: 'hi' }], [], {
          provider: 'openai',
          model: 'gpt-4o-mini',
          baseUrl: fatalSrv.url,
          apiKey: 'sk-test',
          fetchImpl: globalThis.fetch,
        }),
      (err: unknown) => err instanceof LlmError && err.status === 400,
    );
    assert.equal(fatalCalls, 1);
  } finally {
    await fatalSrv.close();
  }
});

test('P2-6, P2-9, P2-14 & Opt-1: parseModelJson repairs loose JSON, gemini parsed<T> preserves 502+partialText and fast-fails fatal 400s, gemini-cache 404 does not blacklist', async () => {
  const messy = '说明：{背景备注}\n{\n  "title": "第一行\n第二行",\n  "items": [1, 2,],\n}\n附注：{结束}';
  assert.deepEqual(parseModelJson(messy), { title: '第一行\n第二行', items: [1, 2] });

  const withLiteralThink = '<think>internal</think>\n{"slides":[{"id":1,"note":"literal <think> tag"}]}';
  assert.deepEqual(parseModelJson(withLiteralThink), { slides: [{ id: 1, note: 'literal <think> tag' }] });
  const salvaged = extractCompletedArrayObjects<{ id: number; note: string }>(
    '<think>plan</think>\n{"slides":[{"id":1,"note":"keep <think> literal"},{"id":2,"note":"cut',
    'slides',
  );
  assert.equal(salvaged.items.length, 1);
  assert.equal(salvaged.items[0].note, 'keep <think> literal');

  let truncatedErr: unknown = null;
  try {
    parseModelJson('这是结果：\n{\n  "slides": [{"id": 1}, {"id": 2, "text": "截断');
  } catch (err) {
    truncatedErr = err;
  }
  assert.ok(truncatedErr && isLikelyTruncatedJsonError(truncatedErr));

  resetGeminiJsonCacheCapsForTest();
  resetGeminiExplicitCacheForTest();

  const schema = { type: 'OBJECT', properties: { answer: { type: 'STRING' } }, required: ['answer'] };
  const fencedBody = JSON.stringify({
    candidates: [{ content: { parts: [{ text: '```json\n{"answer":"ok-fenced"}\n```' }] }, finishReason: 'STOP' }],
  });
  const fencedRes = await generateGeminiJson<{ answer: string }>('gemini-2.5-flash', 'sys', [{ text: 'hi' }], schema, {
    fast: true,
    apiKey: 'AIza-test',
    fetchImpl: (async () =>
      new Response(`data: ${fencedBody}\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } })) as typeof fetch,
  });
  assert.equal(fencedRes.answer, 'ok-fenced');

  const truncatedRaw = '{"slides":[{"title":"被截断';
  const truncBody = JSON.stringify({
    candidates: [{ content: { parts: [{ text: truncatedRaw }] }, finishReason: 'MAX_TOKENS' }],
  });
  await assert.rejects(
    () =>
      generateGeminiJson('gemini-2.5-flash', 'sys', [{ text: 'hi' }], schema, {
        fast: true,
        apiKey: 'AIza-test',
        fetchImpl: (async () =>
          new Response(`data: ${truncBody}\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } })) as typeof fetch,
      }),
    (err: unknown) => {
      assert.ok(err instanceof GeminiError);
      assert.equal(err.status, 502);
      assert.equal((err as { partialText?: string }).partialText, truncatedRaw);
      assert.equal(isLikelyTruncatedJsonError(err), true);
      return true;
    },
  );

  let generateCalls = 0;
  await assert.rejects(
    () =>
      generateGeminiJson('gemini-2.5-pro', 'sys', [{ text: 'hi' }], schema, {
        fast: false,
        apiKey: 'AIza-bad',
        fetchImpl: (async (url: unknown) => {
          if (/generateContent/i.test(String(url))) generateCalls += 1;
          return new Response(
            JSON.stringify({ error: { code: 400, message: 'API key not valid. Please pass a valid API key. (API_KEY_INVALID)' } }),
            { status: 400, headers: { 'content-type': 'application/json' } },
          );
        }) as typeof fetch,
      }),
    (err: unknown) => err instanceof GeminiError && err.status === 400,
  );
  assert.equal(generateCalls, 1);

  let cacheCalls = 0;
  const mockCacheFetch: typeof fetch = async (_url, init) => {
    cacheCalls += 1;
    const body = String(init?.body ?? '');
    if (body.includes('files/expired-pdf')) {
      return new Response(
        JSON.stringify({ error: { code: 404, message: 'File files/expired-pdf not found' } }),
        { status: 404, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response(
      JSON.stringify({ name: 'cachedContents/ok-123', usageMetadata: { totalTokenCount: 5000 } }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };

  const bigPrefix = '静态项目背景材料。'.repeat(1000);
  const first = await ensureGeminiExplicitCache({
    apiKey: 'AIza-cache-test',
    model: 'gemini-2.5-pro',
    systemPrompt: 'sys',
    staticPrefix: bigPrefix,
    staticParts: [{ fileData: { fileUri: 'https://generativelanguage.googleapis.com/v1beta/files/expired-pdf', mimeType: 'application/pdf' } }],
    minChars: 1000,
    fetchImpl: mockCacheFetch,
  });
  assert.equal(first, null);

  const second = await ensureGeminiExplicitCache({
    apiKey: 'AIza-cache-test',
    model: 'gemini-2.5-pro',
    systemPrompt: 'sys',
    staticPrefix: bigPrefix,
    minChars: 1000,
    fetchImpl: mockCacheFetch,
  });
  assert.equal(second, 'cachedContents/ok-123');
  assert.equal(cacheCalls, 2);
});

test('P1-19 & P2-14: gemini empty key rejection, multi-profile key isolation, and llm.listModels 429/5xx/404 handling', async () => {
  await assert.rejects(() => listGeminiModels(''), (err: unknown) => err instanceof GeminiError && err.status === 0);
  await assert.rejects(() => listGeminiModels('   '), (err: unknown) => err instanceof GeminiError && err.status === 0);
  await assert.rejects(
    () => pingGeminiModel('gemini-2.5-flash', ''),
    (err: unknown) => err instanceof GeminiError && err.status === 0,
  );

  await updateSettings({
    apiKey: 'AIza-GLOBAL-SECRET-KEY',
    upsertLlmProfile: {
      id: 'prof-gemini-global',
      name: 'Global Gemini',
      provider: 'gemini',
      baseUrl: '',
      model: 'gemini-2.5-flash',
      apiKey: 'AIza-GLOBAL-SECRET-KEY',
    },
    activeLlmProfileId: 'prof-gemini-global',
  });
  await updateSettings({
    upsertLlmProfile: {
      id: 'prof-gemini-empty',
      name: 'Empty Gemini Profile',
      provider: 'gemini',
      baseUrl: '',
      model: 'gemini-2.5-flash',
      apiKey: '',
    },
  });

  await assert.rejects(
    () => listLlmModels({ profileId: 'prof-gemini-empty' }),
    (err: unknown) => err instanceof GeminiError && err.status === 0,
  );
  await assert.rejects(
    () => pingLlmModel('gemini-2.5-flash', { profileId: 'prof-gemini-empty' }),
    (err: unknown) => err instanceof GeminiError && err.status === 0,
  );

  let mode: 429 | 503 | 404 = 429;
  const srv = await startTempServer((_req, res) => {
    res.writeHead(mode, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: `status-${mode}` } }));
  });
  try {
    mode = 429;
    await assert.rejects(
      () => listLlmModels({ provider: 'openai', baseUrl: srv.url, apiKey: 'sk-test' }),
      (err: unknown) => err instanceof LlmError && err.status === 429,
    );
    mode = 503;
    await assert.rejects(
      () => listLlmModels({ provider: 'openai', baseUrl: srv.url, apiKey: 'sk-test' }),
      (err: unknown) => err instanceof LlmError && err.status === 503,
    );
    mode = 404;
    const empty = await listLlmModels({ provider: 'openai', baseUrl: srv.url, apiKey: '' });
    assert.deepEqual(empty, []);
  } finally {
    await srv.close();
  }
});

// ── 3. CLI Runtime, Process-Group Reaping & Claude/Codex/AGY CLI Runners ─────

test('P1-5: buildCliEnv merges loopback into NO_PROXY & no_proxy, strips Electron/Node flags, and resolves symlink realpath', async () => {
  assert.equal(codexReexportedBuildCliEnv, buildCliEnv);
  assert.equal(codexReexportedTerminateChildProcess, terminateChildProcess);

  const realDir = path.join(tmpRoot, 'real-node-bin');
  const linkDir = path.join(tmpRoot, 'link-bin');
  await mkdir(realDir, { recursive: true });
  await mkdir(linkDir, { recursive: true });
  const realBin = path.join(realDir, 'fake-cli');
  const linkBin = path.join(linkDir, 'fake-cli');
  await writeFile(realBin, '#!/bin/sh\necho ok\n', 'utf8');
  await chmod(realBin, 0o755);
  await symlink(realBin, linkBin);

  const saved = {
    NO_PROXY: process.env.NO_PROXY,
    no_proxy: process.env.no_proxy,
    ELECTRON_RUN_AS_NODE: process.env.ELECTRON_RUN_AS_NODE,
    NODE_OPTIONS: process.env.NODE_OPTIONS,
  };
  try {
    process.env.NO_PROXY = 'corp.internal,localhost';
    process.env.no_proxy = 'example.org';
    process.env.ELECTRON_RUN_AS_NODE = '1';
    process.env.NODE_OPTIONS = '--inspect=0';

    const env = buildCliEnv(linkBin);
    assert.equal(env.ELECTRON_RUN_AS_NODE, undefined);
    assert.equal(env.NODE_OPTIONS, undefined);
    assert.equal(env.NO_PROXY, env.no_proxy);

    const noProxyItems = (env.NO_PROXY ?? '').split(',');
    for (const item of ['corp.internal', 'example.org', '127.0.0.1', 'localhost', '::1']) {
      assert.ok(noProxyItems.includes(item));
    }
    assert.equal(noProxyItems.filter((x) => x.toLowerCase() === 'localhost').length, 1);

    const pathParts = (env.PATH ?? '').split(path.delimiter);
    assert.ok(pathParts.includes(linkDir));
    assert.ok(pathParts.some((p) => p.endsWith('real-node-bin')));
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('P1-12: terminateChildProcess escalates SIGKILL to detached POSIX descendants after leader exits and is idempotent', async () => {
  if (process.platform === 'win32') return;

  const readyFile = path.join(tmpRoot, 'pgroup-ready.txt');
  const script = `
    const { spawn } = require('child_process');
    const fs = require('fs');
    const worker = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 10000);"], {
      stdio: 'ignore',
      detached: false,
    });
    fs.writeFileSync(${JSON.stringify(readyFile)}, String(worker.pid));
    process.on('SIGTERM', () => process.exit(0));
    setInterval(() => {}, 10000);
  `;

  const child = spawn(process.execPath, ['-e', script], { stdio: 'ignore', detached: true });
  assert.ok(child.pid && child.pid > 0);
  trackActiveCliProcess(child);

  const deadline = Date.now() + 5000;
  let workerPid = 0;
  while (Date.now() < deadline) {
    if (existsSync(readyFile)) {
      const parsed = Number((await readFile(readyFile, 'utf8')).trim());
      if (parsed > 0) {
        workerPid = parsed;
        break;
      }
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(workerPid > 0);

  terminateChildProcess(child, 80);
  terminateChildProcess(child, 80);

  const killDeadline = Date.now() + 3000;
  while (Date.now() < killDeadline && isProcessGroupAlive(child.pid)) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(isProcessGroupAlive(child.pid), false);
  let workerStillAlive = false;
  try {
    process.kill(workerPid, 0);
    workerStillAlive = true;
  } catch {
    workerStillAlive = false;
  }
  assert.equal(workerStillAlive, false);
});

test('P1-20: execCliSimple actively rejects on timeout and kills detached descendant holding stdout', async () => {
  const pidFile = path.join(tmpRoot, 'exec-simple-child.pid');
  const script = await writeExecutableScript(
    'mock-exec-hang.mjs',
    `#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 30000)'], {
  stdio: ['ignore', 'inherit', 'inherit'],
});
writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
setInterval(() => {}, 30000);
`,
  );

  const started = Date.now();
  await assert.rejects(() => execCliSimple(script, [], 100), /超时/);
  assert.ok(Date.now() - started < 3000);

  if (existsSync(pidFile)) {
    const childPid = Number((await readFile(pidFile, 'utf8')).trim());
    if (Number.isInteger(childPid) && childPid > 0) {
      let alive = true;
      for (let i = 0; i < 30; i++) {
        try {
          process.kill(childPid, 0);
          await new Promise((r) => setTimeout(r, 25));
        } catch {
          alive = false;
          break;
        }
      }
      assert.equal(alive, false, `descendant pid ${childPid} should be terminated`);
    }
  }
});

test('P1-4 & P2-16: claude-cli enforces headless sandbox flags, degrades unsupported flags, preserves split UTF-8, and fires onThinkingDone once', async () => {
  resetClaudeCliFlagCacheForTest();
  const capturedArgsFile = path.join(tmpRoot, 'claude-p1-4-args.json');
  const mockClaude = await writeExecutableScript(
    'mock-claude-p1-4.mjs',
    `#!/usr/bin/env node
import fs from 'node:fs';
const argv = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(capturedArgsFile)}, JSON.stringify(argv));
for await (const _ of process.stdin) {}
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
emit({ type: 'system', subtype: 'init', session_id: 'cs-1' });
emit({ type: 'stream_event', event: { type: 'message_start' } });
emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: '思' } } });
emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: '考中' } } });
for (const ch of ['ok', '-sandboxed']) {
  emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: ch } } });
}
emit({ type: 'result', subtype: 'success', session_id: 'cs-1', result: 'ok-sandboxed', usage: { input_tokens: 10, output_tokens: 5 } });
`,
  );

  let thinkingDoneCalls = 0;
  let thinkingText = '';
  let bodyText = '';
  const turn = await runClaudeExecTurn({
    systemPrompt: 'sys',
    prompt: 'hello',
    mcpUrl: 'http://127.0.0.1:12345/mcp/test',
    toolNames: ['read_wiki_page', 'read_raw_source'],
    claudeBin: mockClaude,
    onThinkingDelta: (d) => {
      thinkingText += d;
    },
    onThinkingDone: () => {
      thinkingDoneCalls += 1;
    },
    onTextDelta: (d) => {
      bodyText += d;
    },
  });
  assert.equal(turn.text, 'ok-sandboxed');
  assert.equal(thinkingText, '思考中');
  assert.equal(bodyText, 'ok-sandboxed');
  assert.equal(thinkingDoneCalls, 1);

  const argv = JSON.parse(await readFile(capturedArgsFile, 'utf8')) as string[];
  const toolsIdx = argv.indexOf('--tools');
  assert.ok(toolsIdx >= 0 && argv[toolsIdx + 1] === '');
  assert.ok(argv.includes('--disable-slash-commands'));
  const ssIdx = argv.indexOf('--setting-sources');
  assert.ok(ssIdx >= 0 && argv[ssIdx + 1] === '');

  const disallowed = argv[argv.indexOf('--disallowedTools') + 1].split(',');
  for (const tool of ['Agent', 'Skill', 'MultiEdit', 'LS', 'NotebookRead', 'ToolSearch', 'CronCreate', 'Bash']) {
    assert.ok(disallowed.includes(tool));
  }
  const allowed = argv[argv.indexOf('--allowedTools') + 1].split(',');
  assert.deepEqual(allowed, ['mcp__studio__read_wiki_page', 'mcp__studio__read_raw_source']);
  assert.ok(!allowed.some((t) => t.includes('*') || t === 'mcp__studio'));

  // Legacy Claude CLI fallback + split multi-byte UTF-8 stdout chunk preservation
  const callsFile = path.join(tmpRoot, 'claude-legacy-calls.json');
  const legacyClaude = await writeExecutableScript(
    'mock-claude-legacy.mjs',
    `#!/usr/bin/env node
import fs from 'node:fs';
const argv = process.argv.slice(2);
const prev = fs.existsSync(${JSON.stringify(callsFile)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(callsFile)}, 'utf8')) : [];
prev.push(argv);
fs.writeFileSync(${JSON.stringify(callsFile)}, JSON.stringify(prev));
for await (const _ of process.stdin) {}
if (argv.includes('--setting-sources')) {
  process.stderr.write("error: unknown option '--setting-sources'\\n");
  process.exit(1);
}
const payload = Buffer.from(JSON.stringify({
  type: 'result',
  subtype: 'success',
  is_error: false,
  structured_output: { title: '校园读书会与AI教学辅助决策平台' },
}) + '\\n', 'utf8');
// Intentionally split right inside a 3-byte UTF-8 Chinese character
const splitAt = payload.indexOf(Buffer.from('读', 'utf8')) + 1;
process.stdout.write(payload.subarray(0, splitAt));
setTimeout(() => {
  process.stdout.write(payload.subarray(splitAt));
  process.exit(0);
}, 15);
`,
  );

  const res1 = await generateJsonViaClaudeCli<{ title: string }>(
    'sys',
    'prompt',
    { type: 'OBJECT', properties: { title: { type: 'STRING' } }, required: ['title'] },
    { claudeBin: legacyClaude, timeoutMs: 10_000 },
  );
  assert.equal(res1.title, '校园读书会与AI教学辅助决策平台');
  assert.equal(res1.title.includes('\uFFFD'), false);

  const res2 = await generateJsonViaClaudeCli<{ title: string }>(
    'sys',
    'prompt2',
    { type: 'OBJECT', properties: { title: { type: 'STRING' } }, required: ['title'] },
    { claudeBin: legacyClaude, timeoutMs: 10_000 },
  );
  assert.equal(res2.title, '校园读书会与AI教学辅助决策平台');

  const calls = JSON.parse(await readFile(callsFile, 'utf8')) as string[][];
  assert.equal(calls.length, 3);
  assert.ok(calls[0].includes('--setting-sources'));
  assert.ok(!calls[1].includes('--setting-sources'));
  assert.ok(!calls[2].includes('--setting-sources'));
  assert.ok(calls[2].includes('--disable-slash-commands'));
});

test('P1-21, P2-2 & P3-2: codex-cli classifies auth & exit-0 turn.failed with isResumeError; agy-cli streams NDJSON & deduplicates listAgyModels', async () => {
  assert.equal(isReadOnlyStudioTool('read_raw_source'), true);

  const [mockCodexFail, mockCodexExit0Fail, mockCodexRecover, mockAgyFail, mockAgyOk, mockAgyModels] =
    await Promise.all([
      writeExecutableScript(
        'mock-codex-fail.mjs',
        `#!/usr/bin/env node
for await (const _ of process.stdin) {}
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '{"stale":true}' } }));
console.log(JSON.stringify({ type: 'turn.failed', error: { message: 'Unauthorized: please login again' } }));
process.exit(1);
`,
      ),
      writeExecutableScript(
        'mock-codex-turn-failed.mjs',
        `#!/usr/bin/env node
process.stdin.resume();
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'th_old' }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'turn.failed', error: { message: 'thread not found: th_old' } }) + '\\n');
  process.exit(0);
});
`,
      ),
      writeExecutableScript(
        'mock-codex-recover.mjs',
        `#!/usr/bin/env node
process.stdin.resume();
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({ type: 'error', message: 'Reconnecting... 1/3' }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: '恢复成功' } }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }) + '\\n');
  process.exit(0);
});
`,
      ),
      writeExecutableScript(
        'mock-agy-fail.mjs',
        `#!/usr/bin/env node
for await (const _ of process.stdin) {}
console.log(JSON.stringify({ type: 'message', role: 'assistant', content: '{"partial":1}' }));
process.stderr.write('backend crashed mid-turn\\n');
process.exit(1);
`,
      ),
      writeExecutableScript(
        'mock-agy-ok.mjs',
        `#!/usr/bin/env node
for await (const _ of process.stdin) {}
console.log(JSON.stringify({ event: 'progress', detail: 'thinking...' }));
console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '{"ok":42}' } }));
`,
      ),
      writeExecutableScript(
        'mock-agy-models.mjs',
        `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === 'acp') process.exit(1);
if (args[0] === 'models') {
  const prev = fs.existsSync(${JSON.stringify(path.join(tmpRoot, 'agy-models-spawn-count.txt'))}) ? Number(fs.readFileSync(${JSON.stringify(path.join(tmpRoot, 'agy-models-spawn-count.txt'))}, 'utf8')) : 0;
  fs.writeFileSync(${JSON.stringify(path.join(tmpRoot, 'agy-models-spawn-count.txt'))}, String(prev + 1));
  await new Promise((r) => setTimeout(r, 40));
  console.log('gemini-2.5-pro  Gemini 2.5 Pro (high, medium)');
  process.exit(0);
}
process.exit(0);
`,
      ),
    ]);

  const countFile = path.join(tmpRoot, 'agy-models-spawn-count.txt');
  clearAgyModelCache();

  await Promise.all([
    assert.rejects(
      () =>
        generateJsonViaCodexCli(
          'sys',
          'prompt',
          { type: 'OBJECT', properties: { stale: { type: 'BOOLEAN' } } },
          { cliBin: mockCodexFail },
        ),
      /未授权或登录失效/,
    ),
    assert.rejects(
      () =>
        runCodexExecTurn({
          cliBin: mockCodexExit0Fail,
          prompt: 'hello',
          resumeThreadId: 'th_old',
          mcpUrl: 'http://127.0.0.1:9999/mcp',
        }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /thread not found/);
        assert.equal((err as { isResumeError?: boolean }).isResumeError, true);
        return true;
      },
    ),
    runCodexExecTurn({
      cliBin: mockCodexRecover,
      prompt: 'hello',
      mcpUrl: 'http://127.0.0.1:9999/mcp',
    }).then((recovered) => {
      assert.equal(recovered.text, '恢复成功');
    }),
    (async () => {
      await assert.rejects(
        () =>
          generateJsonViaAgyCli(
            'sys',
            'prompt',
            { type: 'OBJECT', properties: { partial: { type: 'INTEGER' } } },
            { agyBin: mockAgyFail, minGapMs: 0 },
          ),
        /backend crashed mid-turn|进程退出码 1/,
      );
      const agyOut = await generateJsonViaAgyCli<{ ok: number }>(
        'sys',
        'prompt',
        { type: 'OBJECT', properties: { ok: { type: 'INTEGER' } } },
        { agyBin: mockAgyOk, minGapMs: 0 },
      );
      assert.deepEqual(agyOut, { ok: 42 });
    })(),
    (async () => {
      const [m1, m2] = await Promise.all([
        listAgyModels({ agyBin: mockAgyModels }),
        listAgyModels({ agyBin: mockAgyModels }),
      ]);
      assert.equal(m1.length, 1);
      assert.equal(m2.length, 1);
      assert.equal(Number(await readFile(countFile, 'utf8')), 1);
    })(),
  ]);
});

test('P1-20 & P2-16: openAgyAcpSession keeps signal active & reaps orphan worker; AgyJsonSession.alive flips false immediately on timeout', async () => {
  const workerPidFile = path.join(tmpRoot, 'acp-worker.pid');
  const [mockAcpSignalBin, mockAcpOrphanBin, mockAgyTimeoutBin] = await Promise.all([
    writeExecutableScript(
      'mock-agy-acp-signal.mjs',
      `#!/usr/bin/env node
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + '\\n');
  } else if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-sig-1' } }) + '\\n');
  } else if (msg.method === 'session/close') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
  }
});
`,
    ),
    writeExecutableScript(
      'mock-agy-acp-orphan.mjs',
      `#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import readline from 'node:readline';

const worker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], {
  stdio: 'ignore',
  detached: false,
});
writeFileSync(${JSON.stringify(workerPidFile)}, String(worker.pid));
worker.unref();

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + '\\n');
  } else if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-orphan-1' } }) + '\\n');
    setTimeout(() => process.exit(0), 15);
  }
});
`,
    ),
    writeExecutableScript(
      'mock-agy-json-timeout.mjs',
      `#!/usr/bin/env node
process.on('SIGTERM', () => { setTimeout(() => process.exit(0), 40); });
process.stdin.resume();
`,
    ),
  ]);

  await Promise.all([
    (async () => {
      const sessionCtrl = new AbortController();
      const session = await openAgyAcpSession({
        agyBin: mockAcpSignalBin,
        systemPrompt: '',
        mcpUrl: 'http://127.0.0.1:9999/mcp',
        toolNames: [],
        signal: sessionCtrl.signal,
        persistSession: false,
      });
      try {
        const promptPromise = session.runPrompt({ prompt: 'hello', timeoutMs: 10_000 });
        setTimeout(() => sessionCtrl.abort(), 25);
        await assert.rejects(
          () => promptPromise,
          (err: unknown) => err instanceof Error && err.name === 'AbortError',
        );
      } finally {
        await session.close();
      }
    })(),
    (async () => {
      // POSIX process-group (-pid) reaping after leader exit is POSIX-specific;
      // Windows tree reaping (`taskkill /PID /T /F`) is verified directly in audit-p0-win-cli.test.ts.
      if (process.platform === 'win32') return;
      const orphanSession = await openAgyAcpSession({
        agyBin: mockAcpOrphanBin,
        systemPrompt: '',
        mcpUrl: 'http://127.0.0.1:9999/mcp',
        toolNames: [],
        persistSession: false,
      });
      await new Promise((r) => setTimeout(r, 50));
      const workerPid = Number((await readFile(workerPidFile, 'utf8')).trim());
      assert.ok(Number.isInteger(workerPid) && workerPid > 0);
      let workerAliveBeforeClose = false;
      try {
        process.kill(workerPid, 0);
        workerAliveBeforeClose = true;
      } catch {
        workerAliveBeforeClose = false;
      }
      assert.equal(workerAliveBeforeClose, true);

      await orphanSession.close();
      let workerAliveAfterClose = true;
      for (let i = 0; i < 40; i++) {
        try {
          process.kill(workerPid, 0);
          await new Promise((r) => setTimeout(r, 25));
        } catch {
          workerAliveAfterClose = false;
          break;
        }
      }
      assert.equal(workerAliveAfterClose, false);
      assert.equal(isProcessGroupAlive(workerPid), false);
    })(),
    withAgyJsonSession(
      { type: 'OBJECT', properties: { ok: { type: 'BOOLEAN' } }, required: ['ok'] },
      { agyBin: mockAgyTimeoutBin, minGapMs: 0 },
      async (jsonSession) => {
        assert.equal(jsonSession.alive, true);
        await assert.rejects(() => jsonSession.sendTurn('hang forever', { timeoutMs: 60 }), /超时/);
        assert.equal(jsonSession.alive, false);
        await assert.rejects(() => jsonSession.sendTurn('second turn'), /会话已关闭/);
      },
    ),
  ]);
});
