import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import {
  generateJson as generateGeminiJson,
  resetGeminiJsonCacheCapsForTest,
} from './gemini';
import {
  ensureGeminiExplicitCache,
  isCacheCapabilityError,
  resetGeminiExplicitCacheForTest,
} from './gemini-cache';
import {
  buildOpenAiJsonBody,
  generateOpenAiJson,
  resetOpenAiJsonCapsForTest,
} from './llm';
import {
  resetAgentCapabilityCachesForTest,
  runAgentTurn,
  type AgentMessage,
  type AgentToolSpec,
} from './llm-agent';
import { LlmError } from './llm-json';
import { flushSettingsWrites, loadSettings, updateSettings } from './settings';
import { clearTtsMemoryCache, pcm16ToWav, synthesizeScriptSpeech } from './tts-service';
import { resolveWikiModelRuntime, runWikiChatTurn, type WikiChatTurnRunner } from './wiki-chat-agent';
import { runWikiCompilerJson } from './wiki-compiler';
import { buildWikiRecallBundle, createWiki } from './wiki-store';

let tmpRoot = '';
let prevWikiRoot: string | undefined;
let prevSettingsRoot: string | undefined;
const ENV_KEYS = [
  'GEMINI_API_KEY',
  'OPENAI_API_KEY',
  'DASHSCOPE_API_KEY',
  'DEEPSEEK_API_KEY',
  'SILICONFLOW_API_KEY',
  'GEMINI_MODEL',
] as const;
const savedEnv: Record<string, string | undefined> = {};

function clearEnvKeys(): void {
  for (const k of ENV_KEYS) delete process.env[k];
}

async function resetIsolatedSettings(subdir: string): Promise<void> {
  process.env.SETTINGS_TEST_ROOT = path.join(tmpRoot, subdir);
  clearEnvKeys();
  await loadSettings();
}

function sseResponse(frames: string[], status = 200): Response {
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const f of frames) controller.enqueue(enc.encode(f));
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

function stallingBodyResponse(
  status: number,
  contentType: string,
  opts?: {
    onCancel?: () => void;
    initialBytes?: Uint8Array;
    signal?: AbortSignal;
    keepEventLoopAlive?: boolean;
  },
): Response {
  let keepAlive: ReturnType<typeof setTimeout> | null = null;
  const clearKeepAlive = () => {
    if (keepAlive !== null) {
      clearTimeout(keepAlive);
      keepAlive = null;
    }
  };
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (opts?.initialBytes && opts.initialBytes.byteLength > 0) {
        controller.enqueue(opts.initialBytes);
      }
      if (opts?.keepEventLoopAlive) {
        keepAlive = setTimeout(() => {}, 5_000);
      }
      if (opts?.signal) {
        const onAbort = () => {
          clearKeepAlive();
          try {
            controller.error(opts.signal?.reason ?? new DOMException('Aborted', 'AbortError'));
          } catch {
            // already closed/cancelled
          }
        };
        if (opts.signal.aborted) onAbort();
        else opts.signal.addEventListener('abort', onAbort, { once: true });
      }
      // Intentionally never closes to simulate stalled response body after headers arrive
    },
    cancel() {
      clearKeepAlive();
      opts?.onCancel?.();
    },
  });
  return new Response(stream, {
    status,
    headers: { 'Content-Type': contentType },
  });
}

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'auro-audit-llm-tts-p1-'));
  prevWikiRoot = process.env.WIKI_TEST_ROOT;
  prevSettingsRoot = process.env.SETTINGS_TEST_ROOT;
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  process.env.WIKI_TEST_ROOT = path.join(tmpRoot, 'wikis');
  await resetIsolatedSettings('settings-init');
});

after(async () => {
  await flushSettingsWrites().catch(() => {});
  if (prevWikiRoot === undefined) delete process.env.WIKI_TEST_ROOT;
  else process.env.WIKI_TEST_ROOT = prevWikiRoot;
  if (prevSettingsRoot === undefined) delete process.env.SETTINGS_TEST_ROOT;
  else process.env.SETTINGS_TEST_ROOT = prevSettingsRoot;
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  await loadSettings().catch(() => {});
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
});

// ── P1-8: DashScope / Qwen3 auto-stream thinking & non-streaming 400 never poisons global cache ──

test('P1-8: DashScope/Qwen3 generateOpenAiJson auto-enables stream:true when thinkingEffort is set and parses JSON without onText', async () => {
  resetOpenAiJsonCapsForTest();
  const schema = { type: 'OBJECT', properties: { answer: { type: 'STRING' } }, required: ['answer'] };

  // Direct buildOpenAiJsonBody check for both DashScope URL and qwen3 model on custom URL
  const builtDash = JSON.parse(
    buildOpenAiJsonBody(
      'https://dashscope.aliyuncs.com/compatible-mode/v1',
      'qwen-plus',
      'sys',
      [{ text: 'hello' }],
      schema,
      { thinkingEffort: 'medium' },
    ),
  ) as Record<string, unknown>;
  assert.equal(builtDash.stream, true);
  assert.equal(builtDash.enable_thinking, true);
  assert.equal(builtDash.thinking_budget, 4096);

  const builtQwen3 = JSON.parse(
    buildOpenAiJsonBody(
      'https://api.siliconflow.cn/v1',
      'Qwen/Qwen3-32B',
      'sys',
      [{ text: 'hello' }],
      schema,
      { thinkingEffort: 'low' },
    ),
  ) as Record<string, unknown>;
  assert.equal(builtQwen3.stream, true);
  assert.equal(builtQwen3.enable_thinking, true);
  assert.equal(builtQwen3.thinking_budget, 1024);

  // End-to-end generateOpenAiJson without stream/onText on DashScope -> sends stream:true on first try (zero 400 round-trip)
  const sentBodies: Record<string, unknown>[] = [];
  const dashFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    sentBodies.push(body);
    if (!body.stream && body.enable_thinking === true) {
      return new Response(
        JSON.stringify({
          error: { message: 'parameter.enable_thinking must be set to false for non-streaming calls' },
        }),
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return sseResponse([
      'data: {"choices":[{"delta":{"reasoning_content":"先梳理要点"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"{\\"answer\\":"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"\\"百炼流式思考成功\\"}"}}]}\n\n',
      'data: [DONE]\n\n',
    ]);
  };

  const out = await generateOpenAiJson<{ answer: string }>(
    'qwen-plus',
    'sys',
    [{ text: 'user prompt' }],
    schema,
    {
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      apiKey: 'fixture-k-dash-test',
      thinkingEffort: 'medium',
      fetchImpl: dashFetch,
    },
  );
  assert.deepEqual(out, { answer: '百炼流式思考成功' });
  assert.equal(sentBodies.length, 1, 'must succeed on first attempt without eating a 400');
  assert.equal(sentBodies[0].stream, true);
  assert.equal(sentBodies[0].enable_thinking, true);

  // Non-streaming 400 error mentioning `non-streaming` on a custom proxy alias must NOT poison openAiJsonEffortUnsupported
  const proxyBodies: Record<string, unknown>[] = [];
  const proxyFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    proxyBodies.push(body);
    if (!body.stream && body.reasoning_effort) {
      return new Response(
        JSON.stringify({
          error: { message: 'parameter.enable_thinking must be set to false for non-streaming calls' },
        }),
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (body.stream) {
      return sseResponse([
        'data: {"choices":[{"delta":{"content":"{\\"answer\\":\\"stream-ok\\"}"}}]}\n\n',
        'data: [DONE]\n\n',
      ]);
    }
    return new Response(
      JSON.stringify({ choices: [{ message: { content: '{"answer":"nonstream-fallback"}' } }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };

  const nonStreamOut = await generateOpenAiJson<{ answer: string }>(
    'custom-reasoning-alias',
    'sys',
    [{ text: 'hi' }],
    schema,
    {
      baseUrl: 'https://proxy.example.test/v1',
      apiKey: 'fixture-k-proxy',
      thinkingEffort: 'high',
      fetchImpl: proxyFetch,
    },
  );
  assert.deepEqual(nonStreamOut, { answer: 'nonstream-fallback' });
  assert.equal(proxyBodies.length, 2);
  assert.equal(proxyBodies[0].reasoning_effort, 'high');
  assert.equal('reasoning_effort' in proxyBodies[1], false);

  // Subsequent streaming call on the SAME (baseUrl, model, effort) MUST STILL send reasoning_effort (cache not poisoned)
  const streamOut = await generateOpenAiJson<{ answer: string }>(
    'custom-reasoning-alias',
    'sys',
    [{ text: 'hi again' }],
    schema,
    {
      baseUrl: 'https://proxy.example.test/v1',
      apiKey: 'fixture-k-proxy',
      thinkingEffort: 'high',
      stream: true,
      fetchImpl: proxyFetch,
    },
  );
  assert.deepEqual(streamOut, { answer: 'stream-ok' });
  assert.equal(proxyBodies.length, 3);
  assert.equal(proxyBodies[2].stream, true);
  assert.equal(
    proxyBodies[2].reasoning_effort,
    'high',
    'non-streaming 400 must never poison openAiJsonEffortUnsupported for later streaming calls',
  );
});

// ── P1-9: TTS timeout covers full response body read & releases inflightSyntheses ──

test('P1-9: TTS timeout aborts stalled JSON/audio body reads across Gemini, Qwen OSS download, and OpenAI, freeing inflightSyntheses', async () => {
  clearTtsMemoryCache();

  // 1. OpenAI audio body stalls after 200 headers -> times out, frees inflightSyntheses, retry succeeds
  let openAiAttempt = 0;
  let openAiBodyCancelled = false;
  const openAiFetch: typeof fetch = async () => {
    openAiAttempt += 1;
    if (openAiAttempt === 1) {
      return stallingBodyResponse(200, 'audio/mpeg', {
        onCancel: () => {
          openAiBodyCancelled = true;
        },
        initialBytes: new Uint8Array([0x49, 0x44, 0x33]),
      });
    }
    return new Response(new Uint8Array(Buffer.alloc(200, 0xaa)), {
      status: 200,
      headers: { 'Content-Type': 'audio/mpeg' },
    });
  };
  const oaReq = {
    text: 'P1-9 OpenAI 音频流卡死释放去重槽测试',
    provider: 'openai' as const,
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini-tts',
    voice: 'coral',
    apiKey: 'fixture-k-tts-test',
  };
  await assert.rejects(
    () => synthesizeScriptSpeech(oaReq, { fetchImpl: openAiFetch, timeoutMs: 60 }),
    /超时/,
  );
  assert.equal(openAiBodyCancelled, true, 'stalled OpenAI audio reader must be cancelled on timeout');
  const oaRetry = await synthesizeScriptSpeech(oaReq, { fetchImpl: openAiFetch, timeoutMs: 2000 });
  assert.equal(oaRetry.mimeType, 'audio/mpeg');
  assert.equal(openAiAttempt, 2, 'inflightSyntheses must be cleared so subsequent call executes cleanly');

  // 2. DashScope Qwen OSS audio download stalls after 200 headers -> times out, frees inflightSyntheses, retry succeeds
  let qwenOssAttempt = 0;
  let qwenOssCancelled = false;
  const goodWav = pcm16ToWav(Buffer.alloc(1600, 5), 24_000, 1);
  const qwenFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes('/multimodal-generation/generation')) {
      return new Response(
        JSON.stringify({ output: { audio: { url: 'https://oss.example.test/speech.wav' } } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    qwenOssAttempt += 1;
    if (qwenOssAttempt === 1) {
      return stallingBodyResponse(200, 'audio/wav', {
        onCancel: () => {
          qwenOssCancelled = true;
        },
      });
    }
    return new Response(new Uint8Array(goodWav), {
      status: 200,
      headers: { 'Content-Type': 'audio/wav' },
    });
  };
  const qwenReq = {
    text: 'P1-9 百炼 OSS 音频下载卡死释放去重槽测试',
    provider: 'qwen' as const,
    baseUrl: 'https://dashscope.aliyuncs.com',
    model: 'qwen3-tts-flash',
    voice: 'Cherry',
    apiKey: 'fixture-k-qwen-tts',
  };
  await assert.rejects(
    () => synthesizeScriptSpeech(qwenReq, { fetchImpl: qwenFetch, timeoutMs: 60 }),
    /超时/,
  );
  assert.equal(qwenOssCancelled, true, 'stalled Qwen OSS download stream must be cancelled on timeout');
  const qwenRetry = await synthesizeScriptSpeech(qwenReq, { fetchImpl: qwenFetch, timeoutMs: 2000 });
  assert.equal(qwenRetry.mimeType, 'audio/wav');
  assert.equal(qwenOssAttempt, 2);

  // 3. Gemini TTS JSON response body stalls after 200 headers -> times out, frees inflightSyntheses, retry succeeds
  let geminiAttempt = 0;
  const rawPcm = Buffer.alloc(1200, 9);
  const geminiFetch: typeof fetch = async (_url, init) => {
    geminiAttempt += 1;
    if (geminiAttempt === 1) {
      return stallingBodyResponse(200, 'application/json', { signal: init?.signal ?? undefined });
    }
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [{ inlineData: { mimeType: 'audio/L16;codec=pcm;rate=24000', data: rawPcm.toString('base64') } }],
            },
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };
  const geminiReq = {
    text: 'P1-9 Gemini JSON 响应体卡死测试',
    provider: 'gemini' as const,
    model: 'gemini-2.5-flash-preview-tts',
    voice: 'Kore',
    apiKey: 'fixture-g-tts-test',
  };
  await assert.rejects(
    () => synthesizeScriptSpeech(geminiReq, { fetchImpl: geminiFetch, timeoutMs: 60 }),
    /超时/,
  );
  const geminiRetry = await synthesizeScriptSpeech(geminiReq, { fetchImpl: geminiFetch, timeoutMs: 2000 });
  assert.equal(geminiRetry.mimeType, 'audio/wav');
  assert.equal(geminiAttempt, 2);
});

// ── P1-10: ensureGeminiExplicitCache tightens explicitlyUnsupported to cache-subject errors only ──

test('P1-10: ensureGeminiExplicitCache does not blacklist model on tool/google_search/MIME 400s, only on cache capability errors', async () => {
  resetGeminiExplicitCacheForTest();

  assert.equal(isCacheCapabilityError('Tool use with function calling is not supported'), false);
  assert.equal(isCacheCapabilityError('MIME type image/svg+xml is not supported'), false);
  assert.equal(isCacheCapabilityError('CachedContent is not supported for this model'), true);
  assert.equal(isCacheCapabilityError('Context caching is not enabled for this model'), true);

  let fetchCount = 0;
  const fetchImpl: typeof fetch = async (_url, init) => {
    fetchCount += 1;
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      tools?: Array<Record<string, unknown>>;
      contents?: Array<{ parts?: Array<{ fileData?: { mimeType?: string } }> }>;
    };
    const hasSearch = Boolean(body.tools?.some((t) => 'google_search' in t));
    if (hasSearch) {
      return new Response(
        JSON.stringify({ error: { message: 'Tool use with function calling is not supported with google_search' } }),
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      );
    }
    const hasBadMime = Boolean(
      body.contents?.[0]?.parts?.some((p) => p.fileData?.mimeType === 'application/x-unsupported'),
    );
    if (hasBadMime) {
      return new Response(
        JSON.stringify({ error: { message: 'Unsupported MIME type: application/x-unsupported is not supported' } }),
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response(
      JSON.stringify({
        name: 'cachedContents/healthy-1',
        expireTime: new Date(Date.now() + 300_000).toISOString(),
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };

  // Call 1: google_search + functionDeclarations fails with 400 "not supported" -> returns null, MUST NOT blacklist model
  const r1 = await ensureGeminiExplicitCache({
    apiKey: 'fixture-g-key',
    model: 'gemini-2.5-pro',
    systemPrompt: 'sys',
    staticPrefix: 'A'.repeat(200),
    tools: [{ functionDeclarations: [{ name: 'search_wiki' }] }, { google_search: {} }],
    minChars: 100,
    fetchImpl,
  });
  assert.equal(r1, null);

  // Call 2: unsupported media MIME fails with 400 "not supported" -> returns null, MUST NOT blacklist model
  const r2 = await ensureGeminiExplicitCache({
    apiKey: 'fixture-g-key',
    model: 'gemini-2.5-pro',
    systemPrompt: 'sys',
    staticPrefix: 'B'.repeat(200),
    staticParts: [{ fileData: { mimeType: 'application/x-unsupported', fileUri: 'https://x/f' } }],
    minChars: 100,
    fetchImpl,
  });
  assert.equal(r2, null);

  // Call 3: normal request for the SAME model MUST STILL create explicit cache!
  const r3 = await ensureGeminiExplicitCache({
    apiKey: 'fixture-g-key',
    model: 'gemini-2.5-pro',
    systemPrompt: 'sys',
    staticPrefix: 'C'.repeat(200),
    tools: [{ functionDeclarations: [{ name: 'search_wiki' }] }],
    minChars: 100,
    fetchImpl,
  });
  assert.equal(r3, 'cachedContents/healthy-1');
  assert.equal(fetchCount, 3);

  // Contrast: genuine cache capability error ("CachedContent is not supported") DOES blacklist that model
  let capErrCalls = 0;
  const unsupportedFetch: typeof fetch = async () => {
    capErrCalls += 1;
    return new Response(
      JSON.stringify({ error: { message: 'CachedContent is not supported for models/gemini-no-cache' } }),
      { status: 400, headers: { 'Content-Type': 'application/json' } },
    );
  };
  assert.equal(
    await ensureGeminiExplicitCache({
      apiKey: 'fixture-g-key',
      model: 'gemini-no-cache',
      systemPrompt: 'sys',
      staticPrefix: 'D'.repeat(200),
      minChars: 100,
      fetchImpl: unsupportedFetch,
    }),
    null,
  );
  assert.equal(
    await ensureGeminiExplicitCache({
      apiKey: 'fixture-g-key',
      model: 'gemini-no-cache',
      systemPrompt: 'sys',
      staticPrefix: 'E'.repeat(200),
      minChars: 100,
      fetchImpl: unsupportedFetch,
    }),
    null,
  );
  assert.equal(capErrCalls, 1, 'genuine cachedContent capability 400 must blacklist model on subsequent calls');
});

// ── P1-11: 0-event premature SSE disconnect throws retryable 502 and triggers runAgentTurn retry without persisting caps ──

test('P1-11: 0-event premature SSE disconnect in OpenAI and Gemini agent turns throws retryable 502 and retries cleanly', async () => {
  resetAgentCapabilityCachesForTest();

  // 1. OpenAI: first attempt returns 0-event keep-alive-only SSE -> throws 502 -> runAgentTurn retries and succeeds
  let oaCalls = 0;
  const oaFetch: typeof fetch = async () => {
    oaCalls += 1;
    if (oaCalls === 1) {
      return sseResponse([': keep-alive\n\n']);
    }
    return sseResponse([
      'data: {"choices":[{"delta":{"content":"重连成功回复"}}]}\n\n',
      'data: [DONE]\n\n',
    ]);
  };
  const oaRes = await runAgentTurn('sys', [{ role: 'user', text: 'hello' }], [], {
    provider: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o',
    apiKey: 'fixture-k-test',
    fetchImpl: oaFetch,
  });
  assert.equal(oaCalls, 2, 'runAgentTurn must automatically retry after 0-event OpenAI SSE disconnect');
  assert.equal(oaRes.text, '重连成功回复');

  // 2. Gemini: first attempt returns 0-byte empty SSE -> throws 502 -> runAgentTurn retries and succeeds
  let gemCalls = 0;
  const gemFetch: typeof fetch = async () => {
    gemCalls += 1;
    if (gemCalls === 1) {
      return sseResponse([]);
    }
    return sseResponse([
      'data: {"candidates":[{"content":{"parts":[{"text":"Gemini 重连成功"}]},"finishReason":"STOP"}]}\n\n',
    ]);
  };
  const gemRes = await runAgentTurn('sys', [{ role: 'user', text: 'hello' }], [], {
    provider: 'gemini',
    model: 'gemini-2.5-flash',
    apiKey: 'fixture-g-test',
    fetchImpl: gemFetch,
  });
  assert.equal(gemCalls, 2, 'runAgentTurn must automatically retry after 0-event Gemini SSE disconnect');
  assert.equal(gemRes.text, 'Gemini 重连成功');

  // 3. OpenAI: when a targeted 400 downgrade happens before a 0-event SSE disconnect, persistCapabilities must NOT be called
  resetAgentCapabilityCachesForTest();
  const seenBodies: Record<string, unknown>[] = [];
  let stage = 0;
  const noPersistFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    seenBodies.push(body);
    stage += 1;
    if (stage === 1) {
      return new Response(
        JSON.stringify({ error: { message: 'Unknown parameter: prompt_cache_key' } }),
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (stage === 2) {
      // 0-event SSE disconnect after downgrade -> must throw 502 without persisting openAiCacheKeyCap=false
      return sseResponse([]);
    }
    // Retry turn starts fresh — prompt_cache_key MUST still be present on stage 3!
    return sseResponse([
      'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n',
      'data: [DONE]\n\n',
    ]);
  };
  const resNoPersist = await runAgentTurn('sys', [{ role: 'user', text: 'hi' }], [], {
    provider: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-5',
    apiKey: 'fixture-k-test',
    cacheKey: 'proj-cache-1',
    fetchImpl: noPersistFetch,
  });
  assert.equal(resNoPersist.text, 'ok');
  assert.equal(seenBodies.length, 3);
  assert.equal(seenBodies[0].prompt_cache_key, 'proj-cache-1');
  assert.equal('prompt_cache_key' in seenBodies[1], false);
  assert.equal(
    seenBodies[2].prompt_cache_key,
    'proj-cache-1',
    '0-event SSE disconnect must NOT call persistCapabilities()',
  );
});

// ── P2-7: All 6 non-SSE fallback/error body reads stay within timeout scope ──

test('P2-7: stalled application/json fallback and error body reads time out across llm.ts, gemini.ts, and llm-agent.ts', async () => {
  resetOpenAiJsonCapsForTest();
  resetGeminiJsonCacheCapsForTest();
  resetAgentCapabilityCachesForTest();
  const schema = { type: 'OBJECT', properties: { ok: { type: 'BOOLEAN' } }, required: ['ok'] };

  // 1. llm.ts streamOpenAiOnce: 200 application/json body stall
  await assert.rejects(
    () =>
      generateOpenAiJson('gpt-4o', 'sys', [{ text: 'hi' }], schema, {
        stream: true,
        apiKey: 'fixture-k-test',
        baseUrl: 'https://api.openai.com/v1',
        fetchTimeoutMs: 60,
        fetchImpl: async (_url, init) =>
          stallingBodyResponse(200, 'application/json', {
            signal: init?.signal ?? undefined,
            keepEventLoopAlive: true,
          }),
      }),
    (err: unknown) => err instanceof LlmError && err.status === 504 && Boolean((err as { isIdleTimeout?: boolean }).isIdleTimeout),
  );

  // 2. gemini.ts streamOnceToolOrJson: 200 application/json body stall
  await assert.rejects(
    () =>
      generateGeminiJson('gemini-2.5-flash', 'sys', [{ text: 'prefix' }, { text: 'dynamic' }], schema, {
        apiKey: 'fixture-g-test',
        fetchTimeoutMs: 60,
        fetchImpl: async (_url, init) =>
          stallingBodyResponse(200, 'application/json', {
            signal: init?.signal ?? undefined,
            keepEventLoopAlive: true,
          }),
      }),
    (err: unknown) => err instanceof LlmError && err.status === 504 && Boolean((err as { isIdleTimeout?: boolean }).isIdleTimeout),
  );

  // 3. gemini.ts streamOnce: 200 application/json body stall & 500 error body stall
  await assert.rejects(
    () =>
      generateGeminiJson('gemini-2.5-flash', 'sys', [{ text: 'hi' }], schema, {
        fast: true,
        apiKey: 'fixture-g-test',
        fetchTimeoutMs: 60,
        fetchImpl: async (_url, init) =>
          stallingBodyResponse(200, 'application/json', {
            signal: init?.signal ?? undefined,
            keepEventLoopAlive: true,
          }),
      }),
    (err: unknown) => err instanceof LlmError && err.status === 504 && Boolean((err as { isIdleTimeout?: boolean }).isIdleTimeout),
  );
  await assert.rejects(
    () =>
      generateGeminiJson('gemini-2.5-flash', 'sys', [{ text: 'hi' }], schema, {
        fast: true,
        apiKey: 'fixture-g-test',
        fetchTimeoutMs: 60,
        fetchImpl: async (_url, init) =>
          stallingBodyResponse(500, 'application/json', {
            signal: init?.signal ?? undefined,
            keepEventLoopAlive: true,
          }),
      }),
    (err: unknown) => err instanceof LlmError && err.status === 504 && Boolean((err as { isIdleTimeout?: boolean }).isIdleTimeout),
  );

  // 4 & 5. llm-agent.ts runGeminiAgentTurn: 500 error body stall AND 200 application/json body stall
  // Verify the headersTimeout aborts during body read (~60ms) and triggers retry backoff (interrupted quickly via caller signal).
  for (const [label, provider, baseUrl, model, status] of [
    ['gemini-err-body', 'gemini', undefined, 'gemini-2.5-flash', 500],
    ['gemini-json-body', 'gemini', undefined, 'gemini-2.5-flash', 200],
    ['openai-json-body', 'openai', 'https://api.openai.com/v1', 'gpt-4o', 200],
    ['openai-err-body', 'openai', 'https://api.openai.com/v1', 'gpt-4o', 500],
  ] as const) {
    const ac = new AbortController();
    let timedOutDuringBody = false;
    const t0 = Date.now();
    await assert.rejects(
      () =>
        runAgentTurn('sys', [{ role: 'user', text: 'hi' }], [], {
          provider,
          ...(baseUrl ? { baseUrl } : {}),
          model,
          apiKey: provider === 'gemini' ? 'fixture-g-test' : 'fixture-k-test',
          fetchTimeoutMs: 60,
          signal: ac.signal,
          fetchImpl: async (_url, init) => {
            init?.signal?.addEventListener(
              'abort',
              () => {
                if (!ac.signal.aborted) {
                  timedOutDuringBody = true;
                  // Let runAgentTurn catch the 504 timeout and enter backoff sleep, then abort sleep promptly
                  setTimeout(() => ac.abort(), 15);
                }
              },
              { once: true },
            );
            return stallingBodyResponse(status, 'application/json', {
              signal: init?.signal ?? undefined,
              keepEventLoopAlive: true,
            });
          },
        }),
      (err: unknown) =>
        (err instanceof LlmError && err.status === 504) || (err instanceof Error && err.name === 'AbortError'),
    );
    const elapsed = Date.now() - t0;
    assert.equal(timedOutDuringBody, true, `${label}: fetch timeout must fire during stalled body read`);
    assert.ok(elapsed < 1000, `${label}: expected fast timeout abort (<1000ms), took ${elapsed}ms`);
  }
});

// ── P2-8: Non-cache 400 does NOT send deleteRemote:true; runGeminiAgentTurn fast-fails on FATAL_400_RE ──

test('P2-8: non-cache 400 preserves shared remote Gemini cache (no DELETE), and runGeminiAgentTurn fails fast on FATAL_400_RE', async () => {
  resetGeminiExplicitCacheForTest();
  resetGeminiJsonCacheCapsForTest();
  resetAgentCapabilityCachesForTest();

  // 1. gemini.ts generateJson: non-cache 400 falls back inline WITHOUT calling DELETE on shared remote cache
  const geminiDeletes: string[] = [];
  const gemJsonFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url.endsWith('/v1beta/cachedContents') && method === 'POST') {
      return new Response(
        JSON.stringify({
          name: 'cachedContents/shared-batch-1',
          expireTime: new Date(Date.now() + 300_000).toISOString(),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (method === 'DELETE' && url.includes('/v1beta/cachedContents/')) {
      geminiDeletes.push(url);
      return new Response('{}', { status: 200 });
    }
    const body = JSON.parse(String(init?.body ?? '{}')) as { cachedContent?: string };
    if (body.cachedContent) {
      // Non-cache 400 (e.g. dynamic slide content issue)
      return new Response(
        JSON.stringify({ error: { code: 400, message: 'Invalid argument in dynamic user image payload' } }),
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return sseResponse([
      'data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"submit_result","args":{"ok":true}}}]}}]}\n\n',
    ]);
  };

  const out = await generateGeminiJson<{ ok: boolean }>(
    'gemini-2.5-pro',
    'sys',
    [{ text: 'Static prefix '.repeat(20) }, { text: 'slide 1' }],
    { type: 'OBJECT', properties: { ok: { type: 'BOOLEAN' } }, required: ['ok'] },
    {
      minChars: 100,
      apiKey: 'fixture-g-test',
      baseUrl: 'https://generativelanguage.googleapis.com',
      fetchImpl: gemJsonFetch,
    },
  );
  assert.deepEqual(out, { ok: true });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(geminiDeletes.length, 0, 'non-cache 400 in gemini.ts must NOT delete shared remote cache');

  // 2. llm-agent.ts runGeminiAgentTurn: non-cache 400 falls back inline WITHOUT DELETE
  resetGeminiExplicitCacheForTest();
  const agentDeletes: string[] = [];
  let agentGenCalls = 0;
  const agentNonCacheFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url.endsWith('/v1beta/cachedContents') && method === 'POST') {
      return new Response(
        JSON.stringify({
          name: 'cachedContents/shared-agent-1',
          expireTime: new Date(Date.now() + 300_000).toISOString(),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (method === 'DELETE' && url.includes('/v1beta/cachedContents/')) {
      agentDeletes.push(url);
      return new Response('{}', { status: 200 });
    }
    agentGenCalls += 1;
    const body = JSON.parse(String(init?.body ?? '{}')) as { cachedContent?: string };
    if (body.cachedContent) {
      return new Response(
        JSON.stringify({ error: { code: 400, message: 'Invalid image byte sequence in user turn' } }),
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return sseResponse([
      'data: {"candidates":[{"content":{"parts":[{"text":"内联回退成功"}]},"finishReason":"STOP"}]}\n\n',
    ]);
  };
  const prefix = '共享大段静态资料。'.repeat(20);
  const agentRes = await runAgentTurn(
    'sys',
    [{ role: 'user', text: `${prefix}\n动态问题`, staticPrefix: prefix, dynamicSuffix: '动态问题' }],
    [],
    {
      provider: 'gemini',
      model: 'gemini-2.5-pro',
      apiKey: 'fixture-g-test',
      geminiExplicitCacheMinChars: 100,
      fetchImpl: agentNonCacheFetch,
    },
  );
  assert.equal(agentRes.text, '内联回退成功');
  assert.equal(agentGenCalls, 2);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(agentDeletes.length, 0, 'non-cache 400 in runGeminiAgentTurn must NOT delete shared remote cache');

  // 3. llm-agent.ts runGeminiAgentTurn: FATAL_400_RE (API_KEY_INVALID / context_length_exceeded / safety) fails fast with 1 call & 0 DELETEs
  for (const fatalMsg of [
    'API_KEY_INVALID: API key not valid',
    'context_length_exceeded: token count exceeds maximum',
    'Request blocked by safety policy',
  ]) {
    resetGeminiExplicitCacheForTest();
    let fatalGenCalls = 0;
    let fatalDeletes = 0;
    const fatalFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.endsWith('/v1beta/cachedContents') && method === 'POST') {
        return new Response(
          JSON.stringify({
            name: 'cachedContents/fatal-check',
            expireTime: new Date(Date.now() + 300_000).toISOString(),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (method === 'DELETE') {
        fatalDeletes += 1;
        return new Response('{}', { status: 200 });
      }
      fatalGenCalls += 1;
      return new Response(JSON.stringify({ error: { code: 400, message: fatalMsg } }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    await assert.rejects(
      () =>
        runAgentTurn(
          'sys',
          [{ role: 'user', text: `${prefix}\n问题`, staticPrefix: prefix, dynamicSuffix: '问题' }],
          [],
          {
            provider: 'gemini',
            model: 'gemini-2.5-pro',
            apiKey: 'fixture-g-test',
            geminiExplicitCacheMinChars: 100,
            fetchImpl: fatalFetch,
          },
        ),
      (err: unknown) => err instanceof LlmError && err.status === 400,
    );
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(fatalGenCalls, 1, `fatal 400 "${fatalMsg}" must not retry inline`);
    assert.equal(fatalDeletes, 0, `fatal 400 "${fatalMsg}" must not DELETE remote cache`);
  }
});

// ── P2-9: Multi-profile isolation for vision & thinkingEffort across llm-agent, wiki-chat-agent, wiki-compiler ──

test('P2-9: multi-profile calls isolate vision and thinkingEffort in llm-agent, wiki-chat-agent, and wiki-compiler', async () => {
  await resetIsolatedSettings('settings-p2-9');
  resetAgentCapabilityCachesForTest();
  resetOpenAiJsonCapsForTest();

  // Global active profile: vision=false, thinkingEffort='high', baseUrl='https://global.example.test/v1'
  await updateSettings({
    upsertLlmProfile: {
      id: 'prof-global-text-high',
      name: 'Global Text High',
      provider: 'openai',
      baseUrl: 'https://global.example.test/v1',
      model: 'deepseek-reasoner',
      vision: false,
      thinkingEffort: 'high',
      apiKey: 'fixture-k-global',
      activate: true,
    },
  });
  // Secondary profile: vision=true, thinkingEffort='', baseUrl='https://vision.example.test/v1'
  await updateSettings({
    upsertLlmProfile: {
      id: 'prof-alt-vision-no-effort',
      name: 'Alt Vision Plain',
      provider: 'openai',
      baseUrl: 'https://vision.example.test/v1',
      model: 'gpt-4o',
      vision: true,
      thinkingEffort: '',
      apiKey: 'fixture-k-vision',
      activate: false,
    },
  });
  // Third profile: SAME baseUrl as global, but vision=true and thinkingEffort=''
  await updateSettings({
    upsertLlmProfile: {
      id: 'prof-same-base-no-effort',
      name: 'Same Base Plain',
      provider: 'openai',
      baseUrl: 'https://global.example.test/v1',
      model: 'deepseek-chat',
      vision: true,
      thinkingEffort: '',
      apiKey: 'fixture-k-same-base',
      activate: false,
    },
  });

  // 1. llm-agent.ts: options.vision=true overrides global cfg.vision=false, and different baseUrl does NOT inherit global thinkingEffort='high'
  const agentBodies: Record<string, unknown>[] = [];
  const captureFetch: typeof fetch = async (_url, init) => {
    agentBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
    return sseResponse([
      'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n',
      'data: [DONE]\n\n',
    ]);
  };
  await runAgentTurn(
    'sys',
    [{ role: 'user', text: '看图说话', images: [{ mimeType: 'image/png', data: 'AAAA' }] }],
    [],
    {
      provider: 'openai',
      baseUrl: 'https://vision.example.test/v1',
      model: 'gpt-4o',
      apiKey: 'fixture-k-vision',
      vision: true,
      fetchImpl: captureFetch,
    },
  );
  assert.equal(agentBodies.length, 1);
  assert.ok(
    JSON.stringify(agentBodies[0].messages).includes('image_url'),
    'options.vision=true must send image_url even when global cfg.vision=false',
  );
  assert.equal(
    'reasoning_effort' in agentBodies[0],
    false,
    'different baseUrl without explicit thinkingEffort must NOT inherit global cfg.thinkingEffort',
  );

  // 2. llm-agent.ts: explicit thinkingEffort:'' on SAME baseUrl overrides global cfg.thinkingEffort='high'
  await runAgentTurn('sys', [{ role: 'user', text: 'hello' }], [], {
    provider: 'openai',
    baseUrl: 'https://global.example.test/v1',
    model: 'deepseek-chat',
    apiKey: 'fixture-k-same-base',
    vision: false,
    thinkingEffort: '',
    fetchImpl: captureFetch,
  });
  assert.equal(agentBodies.length, 2);
  assert.equal(
    'reasoning_effort' in agentBodies[1],
    false,
    'explicit thinkingEffort="" must override global cfg.thinkingEffort',
  );

  // 3. wiki-chat-agent.ts: resolveWikiModelRuntime & runWikiChatTurn forward profile's vision & thinkingEffort (including '')
  const rt = resolveWikiModelRuntime({ engine: 'builtin', profileId: 'prof-alt-vision-no-effort' });
  assert.equal(rt.engine, 'builtin');
  assert.equal(rt.vision, true);
  assert.equal(rt.thinkingEffort, '');

  const wiki = await createWiki({ name: 'P2-9 Wiki Chat 多配置隔离' });
  const bundle = buildWikiRecallBundle(wiki);
  let capturedTurnOpts: { vision?: boolean; thinkingEffort?: string } | null = null;
  const mockRunner: WikiChatTurnRunner = async (_sys, _msgs, _tools, opts) => {
    capturedTurnOpts = { vision: opts.vision, thinkingEffort: opts.thinkingEffort };
    return { text: '已回答', thinking: '', toolCalls: [] };
  };
  await runWikiChatTurn({
    wiki,
    bundle,
    sessionId: 'cs-p2-9',
    history: [],
    userPrompt: '测试透传',
    modelSelection: { engine: 'builtin', profileId: 'prof-alt-vision-no-effort' },
    turnRunner: mockRunner,
  });
  assert.deepEqual(capturedTurnOpts, { vision: true, thinkingEffort: '' });

  // 4. wiki-compiler.ts: independent profile with thinkingEffort:'' passes '' explicitly (even on SAME baseUrl as global 'high')
  let compilerCapturedEffort: string | undefined = 'UNSET';
  const compiled = await runWikiCompilerJson<{ ok: boolean }>(
    'sys',
    [{ text: 'doc' }],
    { type: 'OBJECT', properties: { ok: { type: 'BOOLEAN' } }, required: ['ok'] },
    undefined,
    {
      selection: { engine: 'builtin', profileId: 'prof-same-base-no-effort' },
      generateOpenAiJsonFn: (async (_model, _sys, _parts, _schema, opts) => {
        compilerCapturedEffort = opts?.thinkingEffort;
        return { ok: true };
      }) as typeof generateOpenAiJson,
    },
  );
  assert.deepEqual(compiled, { ok: true });
  assert.equal(
    compilerCapturedEffort,
    '',
    'wiki-compiler must explicitly pass thinkingEffort:"" for independent profile so global thinkingEffort is not inherited',
  );
});

// ── P2-10: runOpenAiAgentTurn 400 peel loop reaches attempt 10 (non-streaming) after all 10 switches peel ──

test('P2-10: runOpenAiAgentTurn peels all 10 optional switches one-by-one and succeeds on the 11th non-streaming attempt', async () => {
  resetAgentCapabilityCachesForTest();
  const seenPayloads: Record<string, unknown>[] = [];

  const strictNonStreamFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    seenPayloads.push(body);
    // Reject every streaming request with a generic 400 (forcing Pass 2 to peel all 10 flags one per attempt!)
    if (body.stream === true) {
      return new Response(
        JSON.stringify({ error: { message: 'Bad request: generic gateway validation error' } }),
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: '第11次非流式降级成功' }, finish_reason: 'stop' }],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };

  const tools: AgentToolSpec[] = [
    { name: 'get_status', description: 'status', parameters: { type: 'object', properties: {} } },
  ];
  const messages: AgentMessage[] = [
    {
      role: 'user',
      text: '静态前缀\n\n第一问',
      staticPrefix: '静态前缀',
      dynamicSuffix: '第一问',
      images: [{ mimeType: 'image/png', data: 'AAAA' }],
    },
    {
      role: 'assistant',
      text: '',
      thinking: '先查状态',
      hadReasoningField: true,
      toolCalls: [{ id: 'c1', name: 'get_status', args: {} }],
    },
    {
      role: 'tool',
      results: [{ callId: 'c1', name: 'get_status', output: { ok: true } }],
    },
  ];

  // OpenRouter + gpt-5 + webSearch + thinkingEffort + cacheKey + vision + tools + reasoning history activates all 10 switches!
  const result = await runAgentTurn('sys', messages, tools, {
    provider: 'openai',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'gpt-5',
    apiKey: 'fixture-k-openrouter',
    vision: true,
    thinkingEffort: 'high',
    cacheKey: 'proj-p2-10',
    webSearch: true,
    fetchImpl: strictNonStreamFetch,
  });

  assert.equal(result.text, '第11次非流式降级成功');
  assert.equal(seenPayloads.length, 11, 'all 10 streaming peels + 11th non-streaming attempt must execute');
  assert.equal(seenPayloads[0].stream, true);
  assert.deepEqual(seenPayloads[0].plugins, [{ id: 'web' }]);
  assert.equal(seenPayloads[0].reasoning_effort, 'high');
  assert.equal(seenPayloads[0].prompt_cache_key, 'proj-p2-10');
  assert.deepEqual(seenPayloads[0].stream_options, { include_usage: true });
  assert.equal(seenPayloads[10].stream, false, 'final 11th attempt must actually send stream:false');
});
