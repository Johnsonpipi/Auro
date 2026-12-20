import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { generateJsonViaClaudeCli } from './claude-cli';
import {
  DEFAULT_UPLOAD_POLL_TIMEOUT_MS,
  generateJson as generateGeminiJson,
  resetGeminiJsonCacheCapsForTest,
  uploadFile,
} from './gemini';
import {
  ensureGeminiExplicitCache,
  resetGeminiExplicitCacheForTest,
} from './gemini-cache';
import { createGeminiPartAccumulator } from './llm-agent';
import {
  AFCONVERT_TIMEOUT_MS,
  archiveImportedAudio,
  decodeAudioFileToPcm16,
  encodePcm16ToM4a,
  runAfconvert,
} from './meeting-audio';
import {
  isAllowedMeetingMediaRequest,
  MEETING_MEDIA_SCHEME_SPEC,
  parseByteRange,
} from './meeting-media';
import {
  DEFAULT_TRANSCRIBE_TIMEOUT_MS,
  encodeWav,
  transcribe,
  TranscribeError,
} from './transcriber';
import type { CoachSettings } from './types';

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
  // Non-empty file suffix clamped cleanly to full file
  assert.deepEqual(parseByteRange('bytes=-500', 120), { start: 0, end: 119 });
});

test('MEETING_MEDIA_SCHEME_SPEC disables CORS/FetchAPI and isAllowedMeetingMediaRequest blocks untrusted origins', () => {
  assert.equal(MEETING_MEDIA_SCHEME_SPEC.privileges.corsEnabled, false);
  assert.equal(MEETING_MEDIA_SCHEME_SPEC.privileges.supportFetchAPI, false);
  assert.equal(MEETING_MEDIA_SCHEME_SPEC.privileges.stream, true);

  // Prod <audio> from file:// renderer (Chromium omits Referer from file:// and sets Sec-Fetch-Dest: audio)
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

  // Prod <audio> with explicit file:// referrer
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

  // Dev <audio> from PROMPTER_DEV_URL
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

  // Untrusted studio:// iframe must be rejected (403)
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
        headers: new Headers({
          origin: 'studio://project',
          'sec-fetch-dest': 'audio',
        }),
      },
      'http://localhost:5173/',
    ),
    false,
  );

  // External HTTP origin or CORS/fetch requests must be rejected
  assert.equal(
    isAllowedMeetingMediaRequest(
      {
        method: 'GET',
        headers: new Headers({
          referer: 'https://evil.example/page.html',
          'sec-fetch-dest': 'audio',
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
        headers: new Headers({
          'sec-fetch-mode': 'cors',
          'sec-fetch-dest': 'empty',
        }),
      },
      'http://localhost:5173/',
    ),
    false,
  );
});

// ── 2. gemini-cache multi-waiter abort decoupling ────────────────────────────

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

  // Worker #1 aborts -> only Worker #1 rejects; shared fetch stays alive for Worker #2!
  ctrl1.abort();
  await assert.rejects(() => p1, { name: 'AbortError' });
  assert.equal(capturedSignal.aborted, false);

  // Shared fetch completes -> Worker #2 receives the cachedContent handle!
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

  // Worker #2 aborts first -> Worker #2 rejects immediately, shared fetch stays alive for Worker #1
  ctrl2.abort();
  await assert.rejects(() => p2, { name: 'AbortError' });
  assert.equal(fetchSignals[0].aborted, false);

  // Now Worker #1 also aborts -> ALL waiters gone -> shared fetch IS aborted immediately
  ctrl1.abort();
  await assert.rejects(() => p1, { name: 'AbortError' });
  assert.equal(fetchSignals[0].aborted, true);

  // Worker #3 arriving immediately starts a clean fresh fetch (does not attach to aborted entry)
  const h3 = await ensureGeminiExplicitCache(baseParams);
  assert.equal(h3, 'cachedContents/fresh-after-abort');
  assert.equal(fetchCalls, 2);
});

// ── 3. meeting-audio & transcriber abort / timeout handling ──────────────────

test('meeting-audio functions reject immediately on aborted AbortSignal and enforce default 120s timeout constant', async () => {
  assert.equal(AFCONVERT_TIMEOUT_MS, 120_000);
  const ctrl = new AbortController();
  ctrl.abort();

  await assert.rejects(() => runAfconvert(['--help'], { signal: ctrl.signal }), { name: 'AbortError' });
  await assert.rejects(() => decodeAudioFileToPcm16('-leading-dash.wav', { signal: ctrl.signal }), {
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

test('transcribe supports caller AbortSignal cancellation and timeout enforcement', async () => {
  assert.equal(DEFAULT_TRANSCRIBE_TIMEOUT_MS, 45_000);
  const wav = encodeWav(new Int16Array(160).buffer, 16000);
  const settings = makeCoachSettings();

  // 1. Pre-aborted signal fails fast before hitting network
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

  // 2. Caller aborts an in-flight transcription request
  const callerCtrl = new AbortController();
  const hangingFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    return await new Promise<Response>((_resolve, reject) => {
      // Simulate an open network socket keeping the event loop alive while awaiting upstream bytes
      const keepAlive = setTimeout(() => {}, 10_000);
      init?.signal?.addEventListener(
        'abort',
        () => {
          clearTimeout(keepAlive);
          reject(init.signal?.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        },
        { once: true },
      );
    });
  }) as unknown as typeof fetch;

  const inFlight = transcribe(wav, { terms: [], previous: '' }, settings, {
    signal: callerCtrl.signal,
    timeoutMs: 10_000,
    fetchImpl: hangingFetch,
  });
  setTimeout(() => callerCtrl.abort(), 20);
  await assert.rejects(() => inFlight, { name: 'AbortError' });

  // 3. Per-request timeout aborts a hung upstream ASR endpoint automatically and surfaces TranscribeError(408)
  await assert.rejects(
    () =>
      transcribe(wav, { terms: [], previous: '' }, settings, {
        timeoutMs: 40,
        fetchImpl: hangingFetch,
      }),
    (err: unknown) => err instanceof TranscribeError && err.status === 408,
  );
});

// ── 4. Gemini uploadFile deadline/abort & malformed SSE resilience ───────────

test('uploadFile enforces polling deadline and caller AbortSignal', async () => {
  assert.equal(DEFAULT_UPLOAD_POLL_TIMEOUT_MS, 180_000);
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'aside-upload-test-'));
  const sampleFile = path.join(tmp, 'deck.pdf');
  await writeFile(sampleFile, Buffer.from('%PDF-1.4 sample'));

  try {
    const processingFetch = (async (url: string | URL | Request) => {
      const u = String(url);
      if (u.includes('/upload/v1beta/files')) {
        return new Response('', {
          status: 200,
          headers: { 'x-goog-upload-url': 'https://upload.test/session-1' },
        });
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

    // Deadline exceeded while stuck in PROCESSING -> throws GeminiError timeout
    await assert.rejects(
      () =>
        uploadFile(sampleFile, 'application/pdf', 'deck.pdf', {
          apiKey: 'fixture-g-upload-test',
          pollTimeoutMs: 50,
          pollIntervalMs: 15,
          fetchImpl: processingFetch,
        }),
      /超时/,
    );

    // Caller abort during polling -> throws AbortError
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(), 20);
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
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('Gemini SSE parsers tolerate malformed JSON frames without crashing', async () => {
  // 1. llm-agent Gemini accumulator
  const acc = createGeminiPartAccumulator();
  acc.feedEvent('{not-valid-json');
  acc.feedEvent(
    JSON.stringify({
      candidates: [{ content: { parts: [{ text: '正常文本' }] } }],
    }),
  );
  assert.equal(acc.result().text, '正常文本');

  // 2. gemini.ts streamOnce with malformed SSE event interspersed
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

// ── 5. Multi-byte UTF-8 split chunk integrity in CLI runners ─────────────────

test('generateJsonViaClaudeCli preserves multi-byte UTF-8 characters split across stdout chunk boundaries', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'aside-utf8-cli-'));
  const mockBin = path.join(tmp, 'mock-claude-utf8.mjs');
  const script = `#!/usr/bin/env node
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
}, 25);
`;
  await writeFile(mockBin, script, 'utf8');
  await chmod(mockBin, 0o755);

  try {
    const res = await generateJsonViaClaudeCli<{ title: string }>(
      'sys',
      'user',
      { type: 'OBJECT', properties: { title: { type: 'STRING' } }, required: ['title'] },
      { claudeBin: mockBin, timeoutMs: 10_000 },
    );
    assert.equal(res.title, '校园读书会与AI教学辅助决策平台');
    assert.equal(res.title.includes('\uFFFD'), false);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
