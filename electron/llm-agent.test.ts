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
  buildGeminiContents,
  buildOpenAiMessages,
  createGeminiPartAccumulator,
  createOpenAiStreamAccumulator,
  parseToolArgs,
  resetAgentCapabilityCachesForTest,
  runAgentTurn,
  StreamThinkSplitter,
  toGeminiSchema,
  type AgentMessage,
  type AgentToolSpec,
} from './llm-agent';
import { LlmError, parseModelJson, stripThinking } from './llm-json';
import { flushSettingsWrites, loadSettings, updateSettings } from './settings';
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
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'auro-llm-agent-test-'));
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

test('StreamThinkSplitter separates <think> blocks cleanly across arbitrary chunk boundaries', () => {
  const splitter = new StreamThinkSplitter();
  let thought = '';
  let visible = '';

  for (const piece of ['<thi', 'nk>先分析材料', '，选 8 页版式</th', 'ink>\n好的，这是**大纲**：']) {
    const d = splitter.push(piece);
    thought += d.thinkingDelta;
    visible += d.textDelta;
  }
  const tail = splitter.flush();
  thought += tail.thinkingDelta;
  visible += tail.textDelta;

  assert.equal(thought, '先分析材料，选 8 页版式');
  assert.equal(visible, '好的，这是**大纲**：');
});

test('createOpenAiStreamAccumulator reassembles indexed tool_calls and reasoning_content', () => {
  const thoughts: string[] = [];
  const texts: string[] = [];
  const acc = createOpenAiStreamAccumulator({
    onThinkingDelta: (d) => thoughts.push(d),
    onTextDelta: (d) => texts.push(d),
  });

  const chunks = [
    { choices: [{ delta: { reasoning_content: '先看参考资料' } }] },
    { choices: [{ delta: { reasoning_content: '与风格清单' } }] },
    { choices: [{ delta: { content: '我先读取项目资料并查阅版式规范。' } }] },
    {
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 0, id: 'call_1', type: 'function', function: { name: 'read_', arguments: '{"act' } },
              { index: 1, id: 'call_2', type: 'function', function: { name: 'read_style_spec', arguments: '{"styleId":' } },
            ],
          },
        },
      ],
    },
    {
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 0, function: { name: 'brief', arguments: 'ion":"overview"}' } },
              { index: 1, function: { arguments: '"azure-white"}' } },
            ],
          },
        },
      ],
    },
  ];

  for (const c of chunks) acc.feedEvent(JSON.stringify(c));
  acc.feedEvent('[DONE]');
  const res = acc.finish();

  assert.equal(res.thinking, '先看参考资料与风格清单');
  assert.equal(res.hadReasoningField, true);
  assert.equal(res.text, '我先读取项目资料并查阅版式规范。');
  assert.equal(res.toolCalls.length, 2);
  assert.deepEqual(res.toolCalls[0], {
    id: 'call_1',
    name: 'read_brief',
    args: { action: 'overview' },
  });
  assert.deepEqual(res.toolCalls[1], {
    id: 'call_2',
    name: 'read_style_spec',
    args: { styleId: 'azure-white' },
  });

  // Ensure DeepSeek reasoning_content is preserved when replaying assistant tool_calls
  const replay = buildOpenAiMessages(
    'sys',
    [
      { role: 'user', text: '做一份 PPT' },
      {
        role: 'assistant',
        text: res.text,
        thinking: res.thinking,
        hadReasoningField: res.hadReasoningField,
        toolCalls: res.toolCalls,
      },
      {
        role: 'tool',
        results: [
          { callId: 'call_1', name: 'read_brief', output: { ok: true } },
          { callId: 'call_2', name: 'read_style_spec', output: { ok: true } },
        ],
      },
    ],
    true,
  );
  assert.equal((replay[2] as { reasoning_content?: string }).reasoning_content, '先看参考资料与风格清单');
  assert.equal(replay.length, 5);
});

test('createGeminiPartAccumulator preserves thoughtSignature on thought and functionCall parts for Gemini 2.5/3', () => {
  const acc = createGeminiPartAccumulator();
  acc.feedEvent(
    JSON.stringify({
      candidates: [{ content: { parts: [{ thought: true, text: '先检查' }] } }],
    }),
  );
  acc.feedEvent(
    JSON.stringify({
      candidates: [{ content: { parts: [{ thought: true, text: '大纲结构', thoughtSignature: 'sig-thought-1' }] } }],
    }),
  );
  acc.feedEvent(
    JSON.stringify({
      candidates: [
        {
          content: {
            parts: [
              {
                functionCall: { name: 'check_deck_layout', args: {} },
                thoughtSignature: 'sig-fn-1',
              },
            ],
          },
        },
      ],
    }),
  );

  const res = acc.result();
  assert.equal(res.thinking, '先检查大纲结构');
  assert.equal(res.toolCalls.length, 1);
  assert.equal(res.toolCalls[0].name, 'check_deck_layout');
  assert.equal(res.geminiParts?.length, 2);
  assert.equal(res.geminiParts?.[0].thoughtSignature, 'sig-thought-1');
  assert.equal(res.geminiParts?.[1].thoughtSignature, 'sig-fn-1');

  const contents = buildGeminiContents([
    { role: 'user', text: '检查版面' },
    { role: 'assistant', text: res.text, thinking: res.thinking, toolCalls: res.toolCalls, geminiParts: res.geminiParts },
    {
      role: 'tool',
      results: [
        {
          callId: res.toolCalls[0].id,
          name: 'check_deck_layout',
          output: { ok: true },
          image: { mimeType: 'image/jpeg', data: 'AAAA' },
        },
      ],
    },
  ]);

  assert.equal(contents.length, 3);
  assert.deepEqual((contents[1].parts as unknown[])[1], res.geminiParts?.[1]);
  assert.equal(((contents[2].parts as Record<string, unknown>[])[1].inlineData as { data: string }).data, 'AAAA');
});

test('toGeminiSchema uppercases types and omits empty required arrays', () => {
  const converted = toGeminiSchema({
    type: 'object',
    properties: {
      slideNumber: { type: 'integer', description: '1-based slide index' },
    },
    required: [],
  });
  assert.deepEqual(converted, {
    type: 'OBJECT',
    properties: {
      slideNumber: { type: 'INTEGER', description: '1-based slide index' },
    },
  });
  assert.deepEqual(parseToolArgs('```json\n{"slideNumber": 3}\n```'), { slideNumber: 3 });
});

test('Wave 3B: parseToolArgs repairs double-encoded JSON, trailing commas, unescaped newlines, and returns _rawArgs when invalid', () => {
  // Double-encoded JSON string
  assert.deepEqual(parseToolArgs('"{\\"slideNumber\\": 2, \\"reason\\": \\"调色\\"}"'), {
    slideNumber: 2,
    reason: '调色',
  });
  // Trailing comma + raw newline inside string literal
  assert.deepEqual(parseToolArgs('{"title": "第一行\n第二行", "slideNumber": 4,}'), {
    title: '第一行\n第二行',
    slideNumber: 4,
  });
  // Balanced first object with leading prose
  assert.deepEqual(parseToolArgs('好的，调用参数如下：{"slideNumber": 5} 谢谢'), {
    slideNumber: 5,
  });
  // Truly invalid input preserves _rawArgs so executeStudioTool can reject instead of silently executing
  const broken = parseToolArgs('{not valid json at all');
  assert.equal(typeof broken._rawArgs, 'string');
});

test('Wave 3B: buildGeminiContents & buildOpenAiMessages merge adjacent user messages, attach extraImages, and echo native functionResponse.id', () => {
  const geminiContents = buildGeminiContents([
    { role: 'user', text: '先看下第 1 页' },
    { role: 'user', text: '顺便把标题调小一点' },
    {
      role: 'assistant',
      text: '',
      toolCalls: [
        { id: 'native-call-99', name: 'view_slide_screenshot', args: { slideNumbers: [1, 2] } },
        { id: 'gcall_local_1_2', name: 'get_deck_status', args: {} },
      ],
    },
    {
      role: 'tool',
      results: [
        {
          callId: 'native-call-99',
          name: 'view_slide_screenshot',
          output: { ok: true },
          image: { mimeType: 'image/jpeg', data: 'IMG1' },
          extraImages: [{ mimeType: 'image/jpeg', data: 'IMG2' }],
        },
        {
          callId: 'gcall_local_1_2',
          name: 'get_deck_status',
          output: { ok: true },
        },
      ],
    },
  ]);

  // Leading two adjacent user messages merged into 1 user content
  assert.equal(geminiContents.length, 3);
  assert.equal(geminiContents[0].role, 'user');
  assert.equal((geminiContents[0].parts as unknown[]).length, 2);

  // Tool response carries native id for native-call-99, omits synthetic gcall_local_*, and includes both IMG1 & IMG2
  const toolParts = geminiContents[2].parts as Record<string, unknown>[];
  const fnResp1 = toolParts[0].functionResponse as { id?: string; name: string };
  assert.equal(fnResp1.id, 'native-call-99');
  const fnResp2 = toolParts.find((p) => (p.functionResponse as { name?: string } | undefined)?.name === 'get_deck_status')
    ?.functionResponse as { id?: string };
  assert.equal(fnResp2.id, undefined);
  const imgData = toolParts
    .map((p) => (p.inlineData as { data?: string } | undefined)?.data)
    .filter(Boolean);
  assert.deepEqual(imgData, ['IMG1', 'IMG2']);

  // OpenAI adjacent user merge + extraImages attachment
  const openAiMsgs = buildOpenAiMessages(
    'sys',
    [
      { role: 'user', text: '消息 A' },
      { role: 'user', text: '消息 B' },
      {
        role: 'assistant',
        text: '',
        toolCalls: [{ id: 'oc-1', name: 'view_slide_screenshot', args: { slideNumbers: [1, 2] } }],
      },
      {
        role: 'tool',
        results: [
          {
            callId: 'oc-1',
            name: 'view_slide_screenshot',
            output: { ok: true },
            image: { mimeType: 'image/jpeg', data: 'O1' },
            extraImages: [{ mimeType: 'image/jpeg', data: 'O2' }],
          },
        ],
      },
      { role: 'user', text: '追加插话' },
    ],
    true,
  );
  // [system, mergedUser(A+B), assistant, tool, mergedUser(screenshots + 追加插话)] -> 5 messages (no consecutive user roles!)
  assert.equal(openAiMsgs.length, 5);
  assert.equal(openAiMsgs[1].role, 'user');
  assert.equal(openAiMsgs[4].role, 'user');
  const finalUserBlocks = openAiMsgs[4].content as { type: string; image_url?: { url: string }; text?: string }[];
  const imageUrls = finalUserBlocks.filter((b) => b.type === 'image_url').map((b) => b.image_url?.url);
  assert.equal(imageUrls.length, 2);
  assert.ok(imageUrls[0]?.endsWith('O1'));
  assert.ok(imageUrls[1]?.endsWith('O2'));
  assert.ok(finalUserBlocks.some((b) => b.type === 'text' && b.text?.includes('追加插话')));
});

test('Wave 3B: createGeminiPartAccumulator counts thoughtsTokenCount in outputTokens and preserves cachedInputTokens: 0', () => {
  const acc = createGeminiPartAccumulator();
  acc.feedEvent(
    JSON.stringify({
      candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
      usageMetadata: {
        promptTokenCount: 1000,
        cachedContentTokenCount: 0,
        candidatesTokenCount: 120,
        thoughtsTokenCount: 380,
        totalTokenCount: 1500,
      },
    }),
  );
  const res = acc.result();
  assert.equal(res.usage?.inputTokens, 1000);
  assert.equal(res.usage?.outputTokens, 500);
  assert.equal(res.usage?.cachedInputTokens, 0);
  assert.equal(res.finishReason, 'STOP');
});

// ── DashScope / Qwen3, Explicit Cache, SSE Retry, Timeouts & Peel Loops ──────

test('P1-8: DashScope/Qwen3 generateOpenAiJson auto-enables stream:true when thinkingEffort is set and parses JSON without onText', async () => {
  resetOpenAiJsonCapsForTest();
  const schema = { type: 'OBJECT', properties: { answer: { type: 'STRING' } }, required: ['answer'] };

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
      apiKey: 'sk-dash-test',
      thinkingEffort: 'medium',
      fetchImpl: dashFetch,
    },
  );
  assert.deepEqual(out, { answer: '百炼流式思考成功' });
  assert.equal(sentBodies.length, 1, 'must succeed on first attempt without eating a 400');
  assert.equal(sentBodies[0].stream, true);
  assert.equal(sentBodies[0].enable_thinking, true);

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
      apiKey: 'sk-proxy',
      thinkingEffort: 'high',
      fetchImpl: proxyFetch,
    },
  );
  assert.deepEqual(nonStreamOut, { answer: 'nonstream-fallback' });
  assert.equal(proxyBodies.length, 2);
  assert.equal(proxyBodies[0].reasoning_effort, 'high');
  assert.equal('reasoning_effort' in proxyBodies[1], false);

  const streamOut = await generateOpenAiJson<{ answer: string }>(
    'custom-reasoning-alias',
    'sys',
    [{ text: 'hi again' }],
    schema,
    {
      baseUrl: 'https://proxy.example.test/v1',
      apiKey: 'sk-proxy',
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

  const r1 = await ensureGeminiExplicitCache({
    apiKey: 'AIza-key',
    model: 'gemini-2.5-pro',
    systemPrompt: 'sys',
    staticPrefix: 'A'.repeat(200),
    tools: [{ functionDeclarations: [{ name: 'search_wiki' }] }, { google_search: {} }],
    minChars: 100,
    fetchImpl,
  });
  assert.equal(r1, null);

  const r2 = await ensureGeminiExplicitCache({
    apiKey: 'AIza-key',
    model: 'gemini-2.5-pro',
    systemPrompt: 'sys',
    staticPrefix: 'B'.repeat(200),
    staticParts: [{ fileData: { mimeType: 'application/x-unsupported', fileUri: 'https://x/f' } }],
    minChars: 100,
    fetchImpl,
  });
  assert.equal(r2, null);

  const r3 = await ensureGeminiExplicitCache({
    apiKey: 'AIza-key',
    model: 'gemini-2.5-pro',
    systemPrompt: 'sys',
    staticPrefix: 'C'.repeat(200),
    tools: [{ functionDeclarations: [{ name: 'search_wiki' }] }],
    minChars: 100,
    fetchImpl,
  });
  assert.equal(r3, 'cachedContents/healthy-1');
  assert.equal(fetchCount, 3);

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
      apiKey: 'AIza-key',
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
      apiKey: 'AIza-key',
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

test('P1-11: 0-event premature SSE disconnect in OpenAI and Gemini agent turns throws retryable 502 and retries cleanly', async () => {
  resetAgentCapabilityCachesForTest();
  // Shrink runAgentTurn's 1500ms+ retry backoff timers to 5ms while keeping exact 502 retry & cap non-persistence behavior.
  const origSetTimeout = globalThis.setTimeout;
  const backoffDelaysSeen: number[] = [];
  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...rest: unknown[]) => {
    if (typeof ms === 'number' && ms >= 1000 && ms <= 10_000) {
      backoffDelaysSeen.push(ms);
      return origSetTimeout(fn, 5, ...rest);
    }
    return origSetTimeout(fn, ms, ...rest);
  }) as typeof setTimeout;

  try {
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
      apiKey: 'sk-test',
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
      apiKey: 'AIza-test',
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
        return sseResponse([]);
      }
      return sseResponse([
        'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n',
        'data: [DONE]\n\n',
      ]);
    };
    const resNoPersist = await runAgentTurn('sys', [{ role: 'user', text: 'hi' }], [], {
      provider: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-5',
      apiKey: 'sk-test',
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
    assert.equal(backoffDelaysSeen.length, 3, 'all 3 retry backoffs must have been scheduled');
    assert.ok(backoffDelaysSeen.every((ms) => ms >= 1500), 'backoff delays must use >= 1500ms retry schedule');
  } finally {
    globalThis.setTimeout = origSetTimeout;
  }
});

test('P2-7: stalled application/json fallback and error body reads time out across llm.ts, gemini.ts, and llm-agent.ts', async () => {
  resetOpenAiJsonCapsForTest();
  resetGeminiJsonCacheCapsForTest();
  resetAgentCapabilityCachesForTest();
  const schema = { type: 'OBJECT', properties: { ok: { type: 'BOOLEAN' } }, required: ['ok'] };

  await assert.rejects(
    () =>
      generateOpenAiJson('gpt-4o', 'sys', [{ text: 'hi' }], schema, {
        stream: true,
        apiKey: 'sk-test',
        baseUrl: 'https://api.openai.com/v1',
        fetchTimeoutMs: 50,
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
      generateGeminiJson('gemini-2.5-flash', 'sys', [{ text: 'prefix' }, { text: 'dynamic' }], schema, {
        apiKey: 'AIza-test',
        fetchTimeoutMs: 50,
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
        apiKey: 'AIza-test',
        fetchTimeoutMs: 50,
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
        apiKey: 'AIza-test',
        fetchTimeoutMs: 50,
        fetchImpl: async (_url, init) =>
          stallingBodyResponse(500, 'application/json', {
            signal: init?.signal ?? undefined,
            keepEventLoopAlive: true,
          }),
      }),
    (err: unknown) => err instanceof LlmError && err.status === 504 && Boolean((err as { isIdleTimeout?: boolean }).isIdleTimeout),
  );

  await Promise.all(
    ([
      ['gemini-err-body', 'gemini', undefined, 'gemini-2.5-flash', 500],
      ['gemini-json-body', 'gemini', undefined, 'gemini-2.5-flash', 200],
      ['openai-json-body', 'openai', 'https://api.openai.com/v1', 'gpt-4o', 200],
      ['openai-err-body', 'openai', 'https://api.openai.com/v1', 'gpt-4o', 500],
    ] as const).map(async ([label, provider, baseUrl, model, status]) => {
      const ac = new AbortController();
      let timedOutDuringBody = false;
      const t0 = Date.now();
      await assert.rejects(
        () =>
          runAgentTurn('sys', [{ role: 'user', text: 'hi' }], [], {
            provider,
            ...(baseUrl ? { baseUrl } : {}),
            model,
            apiKey: provider === 'gemini' ? 'AIza-test' : 'sk-test',
            fetchTimeoutMs: 50,
            signal: ac.signal,
            fetchImpl: async (_url, init) => {
              init?.signal?.addEventListener(
                'abort',
                () => {
                  if (!ac.signal.aborted) {
                    timedOutDuringBody = true;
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
    }),
  );
});

test('P2-8: non-cache 400 preserves shared remote Gemini cache (no DELETE), and runGeminiAgentTurn fails fast on FATAL_400_RE', async () => {
  resetGeminiExplicitCacheForTest();
  resetGeminiJsonCacheCapsForTest();
  resetAgentCapabilityCachesForTest();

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
      apiKey: 'AIza-test',
      baseUrl: 'https://generativelanguage.googleapis.com',
      fetchImpl: gemJsonFetch,
    },
  );
  assert.deepEqual(out, { ok: true });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(geminiDeletes.length, 0, 'non-cache 400 in gemini.ts must NOT delete shared remote cache');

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
      apiKey: 'AIza-test',
      geminiExplicitCacheMinChars: 100,
      fetchImpl: agentNonCacheFetch,
    },
  );
  assert.equal(agentRes.text, '内联回退成功');
  assert.equal(agentGenCalls, 2);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(agentDeletes.length, 0, 'non-cache 400 in runGeminiAgentTurn must NOT delete shared remote cache');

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
            apiKey: 'AIza-test',
            geminiExplicitCacheMinChars: 100,
            fetchImpl: fatalFetch,
          },
        ),
      (err: unknown) => err instanceof LlmError && err.status === 400,
    );
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(fatalGenCalls, 1, `fatal 400 "${fatalMsg}" must not retry inline`);
    assert.equal(fatalDeletes, 0, `fatal 400 "${fatalMsg}" must not DELETE remote cache`);
  }
});

test('P2-9: multi-profile calls isolate vision and thinkingEffort in llm-agent, wiki-chat-agent, and wiki-compiler', async () => {
  await resetIsolatedSettings('settings-p2-9');
  resetAgentCapabilityCachesForTest();
  resetOpenAiJsonCapsForTest();

  await updateSettings({
    upsertLlmProfile: {
      id: 'prof-global-text-high',
      name: 'Global Text High',
      provider: 'openai',
      baseUrl: 'https://global.example.test/v1',
      model: 'deepseek-reasoner',
      vision: false,
      thinkingEffort: 'high',
      apiKey: 'sk-global',
      activate: true,
    },
  });
  await updateSettings({
    upsertLlmProfile: {
      id: 'prof-alt-vision-no-effort',
      name: 'Alt Vision Plain',
      provider: 'openai',
      baseUrl: 'https://vision.example.test/v1',
      model: 'gpt-4o',
      vision: true,
      thinkingEffort: '',
      apiKey: 'sk-vision',
      activate: false,
    },
  });
  await updateSettings({
    upsertLlmProfile: {
      id: 'prof-same-base-no-effort',
      name: 'Same Base Plain',
      provider: 'openai',
      baseUrl: 'https://global.example.test/v1',
      model: 'deepseek-chat',
      vision: true,
      thinkingEffort: '',
      apiKey: 'sk-same-base',
      activate: false,
    },
  });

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
      apiKey: 'sk-vision',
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

  await runAgentTurn('sys', [{ role: 'user', text: 'hello' }], [], {
    provider: 'openai',
    baseUrl: 'https://global.example.test/v1',
    model: 'deepseek-chat',
    apiKey: 'sk-same-base',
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

test('P2-10: runOpenAiAgentTurn peels all 10 optional switches one-by-one and succeeds on the 11th non-streaming attempt', async () => {
  resetAgentCapabilityCachesForTest();
  const seenPayloads: Record<string, unknown>[] = [];

  const strictNonStreamFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    seenPayloads.push(body);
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

  const result = await runAgentTurn('sys', messages, tools, {
    provider: 'openai',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'gpt-5',
    apiKey: 'sk-openrouter',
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

test('P1-14: buildOpenAiMessages omits reasoning_content unless hadReasoningField, and runOpenAiAgentTurn strips baseUrl slash + retries 400 rejecting reasoning_content', async () => {
  resetAgentCapabilityCachesForTest();

  const builtNoField = buildOpenAiMessages(
    'sys',
    [
      { role: 'user', text: 'hello' },
      {
        role: 'assistant',
        text: '',
        thinking: 'internal think block',
        hadReasoningField: false,
        toolCalls: [{ id: 'c1', name: 'get_deck_status', args: {} }],
      },
      { role: 'tool', results: [{ callId: 'c1', name: 'get_deck_status', output: { ok: true } }] },
    ],
    false,
  );
  const assistantMsgNoField = builtNoField[2] as Record<string, unknown>;
  assert.equal('reasoning_content' in assistantMsgNoField, false, 'must not attach reasoning_content when hadReasoningField is false');

  const requestedUrls: string[] = [];
  const requestedPayloads: Record<string, unknown>[] = [];
  const mockFetch = (async (url: string | URL, init?: RequestInit) => {
    requestedUrls.push(String(url));
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    requestedPayloads.push(body);
    const msgs = (body.messages as Record<string, unknown>[]) ?? [];
    const hasReasoningField = msgs.some((m) => 'reasoning_content' in m);
    if (hasReasoningField) {
      return new Response(
        JSON.stringify({ error: { message: 'Unrecognized field: reasoning_content is not allowed' } }),
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      );
    }
    const sse = `data: ${JSON.stringify({ choices: [{ delta: { content: '重试成功' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`;
    return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  }) as typeof fetch;

  const res = await runAgentTurn(
    'sys',
    [
      { role: 'user', text: 'hello' },
      {
        role: 'assistant',
        text: '',
        thinking: 'deepseek reasoning',
        hadReasoningField: true,
        toolCalls: [{ id: 'c1', name: 'get_deck_status', args: {} }],
      },
      { role: 'tool', results: [{ callId: 'c1', name: 'get_deck_status', output: { ok: true } }] },
    ],
    [{ name: 'get_deck_status', description: 'status', parameters: { type: 'object', properties: {} } }],
    {
      provider: 'openai',
      model: 'strict-gateway-model',
      baseUrl: 'https://strict.example.test/v1///',
      apiKey: 'sk-test-key',
      fetchImpl: mockFetch,
    },
  );

  assert.equal(res.text, '重试成功');
  assert.equal(requestedUrls.length, 2);
  assert.equal(requestedUrls[0], 'https://strict.example.test/v1/chat/completions', 'trailing slashes stripped');
  assert.equal(requestedUrls[1], 'https://strict.example.test/v1/chat/completions');
  const firstMsgs = requestedPayloads[0].messages as Record<string, unknown>[];
  const retryMsgs = requestedPayloads[1].messages as Record<string, unknown>[];
  assert.equal('reasoning_content' in firstMsgs[2], true);
  assert.equal('reasoning_content' in retryMsgs[2], false, '400 retry stripped reasoning_content');
});

test('P1-17: buildGeminiContents emits matching functionCall.id for OpenAI->Gemini switch and omits mismatched ids', () => {
  const switched = buildGeminiContents([
    { role: 'user', text: 'check slide 1' },
    {
      role: 'assistant',
      text: '',
      toolCalls: [
        { id: 'call_openai_1', name: 'read_slide', args: { slideNumber: 1 } },
        { id: 'gcall_local_2', name: 'get_deck_status', args: {} },
      ],
    },
    {
      role: 'tool',
      results: [
        { callId: 'call_openai_1', name: 'read_slide', output: { ok: true } },
        { callId: 'gcall_local_2', name: 'get_deck_status', output: { ok: true } },
      ],
    },
  ]);

  const modelParts = switched[1].parts as Array<{ functionCall?: { id?: string; name?: string } }>;
  const toolParts = switched[2].parts as Array<{ functionResponse?: { id?: string; name?: string } }>;

  assert.equal(modelParts[0].functionCall?.id, 'call_openai_1');
  assert.equal(toolParts[0].functionResponse?.id, 'call_openai_1');
  assert.equal('id' in (modelParts[1].functionCall ?? {}), false);
  assert.equal('id' in (toolParts[1].functionResponse ?? {}), false);

  const noIdGemini = buildGeminiContents([
    { role: 'user', text: 'inspect' },
    {
      role: 'assistant',
      text: '',
      toolCalls: [{ id: 'synthetic_external_id', name: 'read_slide', args: {} }],
      geminiParts: [{ functionCall: { name: 'read_slide', args: {} } }],
    },
    {
      role: 'tool',
      results: [{ callId: 'synthetic_external_id', name: 'read_slide', output: { ok: true } }],
    },
  ]);
  const noIdToolParts = noIdGemini[2].parts as Array<{ functionResponse?: { id?: string } }>;
  assert.equal('id' in (noIdToolParts[0].functionResponse ?? {}), false);
});

test('P1-18: gemini.ts (tool-JSON & fast SSE) and llm.ts (fast SSE) abort stalled streams on chunk idle timeout', async () => {
  resetOpenAiJsonCapsForTest();
  let geminiToolCancelled = false;
  let geminiFastCancelled = false;
  let openAiCancelled = false;

  await Promise.all([
    assert.rejects(
      () =>
        generateGeminiJson(
          'gemini-2.5-flash',
          'sys',
          [{ text: 'static prefix' }, { text: 'hello' }],
          { type: 'OBJECT', properties: { ok: { type: 'BOOLEAN' } }, required: ['ok'] },
          {
            apiKey: 'test-key',
            baseUrl: 'https://generativelanguage.googleapis.com',
            streamIdleTimeoutMs: 50,
            fetchImpl: async () =>
              stallingBodyResponse(200, 'text/event-stream', { onCancel: () => { geminiToolCancelled = true; } }),
          },
        ),
      (err: unknown) =>
        err instanceof LlmError && err.status === 504 && Boolean((err as { isIdleTimeout?: boolean }).isIdleTimeout),
    ),
    assert.rejects(
      () =>
        generateGeminiJson(
          'gemini-2.5-flash',
          'sys',
          [{ text: 'hello' }],
          { type: 'OBJECT', properties: { ok: { type: 'BOOLEAN' } }, required: ['ok'] },
          {
            fast: true,
            apiKey: 'test-key',
            baseUrl: 'https://generativelanguage.googleapis.com',
            streamIdleTimeoutMs: 50,
            fetchImpl: async () =>
              stallingBodyResponse(200, 'text/event-stream', { onCancel: () => { geminiFastCancelled = true; } }),
          },
        ),
      (err: unknown) =>
        err instanceof LlmError && err.status === 504 && Boolean((err as { isIdleTimeout?: boolean }).isIdleTimeout),
    ),
    assert.rejects(
      () =>
        generateOpenAiJson(
          'gpt-4o',
          'sys',
          [{ text: 'hello' }],
          { type: 'OBJECT', properties: { ok: { type: 'BOOLEAN' } }, required: ['ok'] },
          {
            fast: true,
            apiKey: 'test-key',
            baseUrl: 'https://api.openai.com/v1',
            streamIdleTimeoutMs: 50,
            fetchImpl: async () =>
              stallingBodyResponse(200, 'text/event-stream', { onCancel: () => { openAiCancelled = true; } }),
          },
        ),
      (err: unknown) =>
        err instanceof LlmError && err.status === 504 && Boolean((err as { isIdleTimeout?: boolean }).isIdleTimeout),
    ),
  ]);

  assert.equal(geminiToolCancelled, true);
  assert.equal(geminiFastCancelled, true);
  assert.equal(openAiCancelled, true);
});

test('P2: generateOpenAiJson does not poison session caps when text-only model rejects images', async () => {
  resetOpenAiJsonCapsForTest();
  const bodies: Array<Record<string, unknown>> = [];
  const fetchImpl: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    bodies.push(body);
    const userContent = (body.messages as Array<{ content: unknown }>)[1]?.content;
    const hasImg = Array.isArray(userContent) && userContent.some((p: { type?: string }) => p.type === 'image_url');
    if (hasImg) {
      return new Response(JSON.stringify({ error: { message: 'This model does not support image_url inputs' } }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(
      JSON.stringify({ choices: [{ message: { content: '{"title":"ok"}' } }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };

  const schema = { type: 'OBJECT', properties: { title: { type: 'STRING' } }, required: ['title'] };
  const res1 = await generateOpenAiJson<{ title: string }>(
    'claude-3-5-sonnet',
    'sys',
    [{ text: 'slide text' }, { inlineData: { mimeType: 'image/png', data: 'AAAA' } }],
    schema,
    { apiKey: 'k', baseUrl: 'https://openrouter.ai/api/v1', fetchImpl },
  );
  assert.deepEqual(res1, { title: 'ok' });
  assert.equal(bodies.length, 2);
  assert.deepEqual(bodies[1].response_format, { type: 'json_object' });
  assert.ok(Array.isArray((bodies[1].messages as Array<{ content: unknown }>)[0].content), 'cache_control system content preserved');

  const res2 = await generateOpenAiJson<{ title: string }>(
    'claude-3-5-sonnet',
    'sys',
    [{ text: 'next slide' }],
    schema,
    { apiKey: 'k', baseUrl: 'https://openrouter.ai/api/v1', fetchImpl },
  );
  assert.deepEqual(res2, { title: 'ok' });
  assert.equal(bodies.length, 3);
  assert.deepEqual(bodies[2].response_format, { type: 'json_object' });
  assert.ok(Array.isArray((bodies[2].messages as Array<{ content: unknown }>)[0].content));
});

test('P2: mid-stream 400 after partial delta does NOT trigger downgrade retries in llm.ts or llm-agent.ts', async () => {
  resetOpenAiJsonCapsForTest();
  let llmAttempts = 0;
  const llmFetch: typeof fetch = async () => {
    llmAttempts += 1;
    return sseResponse([
      'data: {"choices":[{"delta":{"content":"{\\"partial\\":"}}]}\n\n',
      'data: {"error":{"code":400,"message":"mid-stream bad request"}}\n\n',
    ]);
  };
  await assert.rejects(
    () =>
      generateOpenAiJson(
        'gpt-4o',
        'sys',
        [{ text: 'hi' }],
        { type: 'OBJECT', properties: { partial: { type: 'STRING' } } },
        { fast: true, apiKey: 'k', baseUrl: 'https://api.openai.com/v1', fetchImpl: llmFetch },
      ),
    /mid-stream bad request/,
  );
  assert.equal(llmAttempts, 1, 'llm.ts must not retry 400 after streaming deltas were emitted');

  resetAgentCapabilityCachesForTest();
  let agentAttempts = 0;
  const agentFetch: typeof fetch = async () => {
    agentAttempts += 1;
    return sseResponse([
      'data: {"choices":[{"delta":{"content":"Hello "}}]}\n\n',
      'data: {"error":{"code":400,"message":"agent mid-stream 400"}}\n\n',
    ]);
  };
  await assert.rejects(
    () =>
      runAgentTurn(
        'sys',
        [{ role: 'user', text: 'go' }],
        [],
        {
          provider: 'openai',
          model: 'gpt-4o',
          apiKey: 'k',
          baseUrl: 'https://api.openai.com/v1',
          fetchImpl: agentFetch,
        },
      ),
    /agent mid-stream 400/,
  );
  assert.equal(agentAttempts, 1, 'llm-agent.ts must not retry 400 after streaming deltas were emitted');
});

test('P2: createOpenAiStreamAccumulator separates distinct tool_call IDs reusing index:0 and parseToolArgs preserves commas inside strings', () => {
  const acc = createOpenAiStreamAccumulator();
  acc.feedEvent(JSON.stringify({
    choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_a', function: { name: 'read_slide', arguments: '{"slideNumber":' } }] } }],
  }));
  acc.feedEvent(JSON.stringify({
    choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '1}' } }] } }],
  }));
  acc.feedEvent(JSON.stringify({
    choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_b', function: { name: 'read_slide', arguments: '{"slideNumber":' } }] } }],
  }));
  acc.feedEvent(JSON.stringify({
    choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '2}' } }] } }],
  }));
  const res = acc.finish();
  assert.equal(res.toolCalls.length, 2);
  assert.deepEqual(res.toolCalls[0], { id: 'call_a', name: 'read_slide', args: { slideNumber: 1 } });
  assert.deepEqual(res.toolCalls[1], { id: 'call_b', name: 'read_slide', args: { slideNumber: 2 } });

  const parsed = parseToolArgs('{"snippet": "const a = [1, 2, ]; const o = {k: 1, };", "num": 3,}');
  assert.deepEqual(parsed, {
    snippet: 'const a = [1, 2, ]; const o = {k: 1, };',
    num: 3,
  });
});

test('P2: parseModelJson preserves <think> inside valid JSON strings and stripThinking runs in linear time', () => {
  assert.deepEqual(
    parseModelJson('{"note":"use <think> tags for chain-of-thought","ok":true}'),
    { note: 'use <think> tags for chain-of-thought', ok: true },
  );
  assert.deepEqual(
    parseModelJson('```json\n{"note":"literal <think> inside fenced json"}\n```'),
    { note: 'literal <think> inside fenced json' },
  );

  const pathological = '<think>'.repeat(50_000);
  const t0 = Date.now();
  const stripped = stripThinking(pathological);
  const elapsedMs = Date.now() - t0;
  assert.deepEqual(stripped, { text: '', hadThought: true });
  assert.ok(elapsedMs < 200, `stripThinking took ${elapsedMs}ms (expected linear O(N) < 200ms)`);
});

test('P2: gemini.ts passes deleteRemote=true on 400 cachedContent rejection in responseSchema path', async () => {
  resetGeminiExplicitCacheForTest();
  const calls: Array<{ method: string; url: string }> = [];
  let cacheSeq = 0;
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    calls.push({ method, url });

    if (url.endsWith('/v1beta/cachedContents') && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { tools?: unknown };
      cacheSeq += 1;
      const name = body.tools ? `cachedContents/cache-tool-${cacheSeq}` : `cachedContents/cache-schema-${cacheSeq}`;
      return new Response(
        JSON.stringify({
          name,
          expireTime: new Date(Date.now() + 300_000).toISOString(),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.includes('/v1beta/cachedContents/') && method === 'DELETE') {
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.includes(':generateContent') || url.includes(':streamGenerateContent')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        cachedContent?: string;
        generationConfig?: { responseSchema?: unknown };
      };
      if (!body.generationConfig?.responseSchema) {
        return sseResponse([
          'data: {"candidates":[{"content":{"parts":[{"text":"plain unstructured text"}]}}]}\n\n',
        ]);
      }
      if (body.cachedContent) {
        return new Response(
          JSON.stringify({ error: { code: 400, message: 'Cached content incompatible with responseSchema' } }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return sseResponse([
        'data: {"candidates":[{"content":{"parts":[{"text":"{\\"ok\\":true}"}]}}]}\n\n',
      ]);
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  };

  const result = await generateGeminiJson<{ ok: boolean }>(
    'gemini-2.5-pro',
    'System prompt',
    [{ text: 'Static prefix '.repeat(20) }, { text: 'Dynamic prompt' }],
    { type: 'OBJECT', properties: { ok: { type: 'BOOLEAN' } }, required: ['ok'] },
    {
      minChars: 100,
      apiKey: 'test-key',
      baseUrl: 'https://generativelanguage.googleapis.com',
      fetchImpl,
    },
  );
  assert.deepEqual(result, { ok: true });
  await new Promise((r) => setTimeout(r, 15));
  assert.ok(
    calls.some((c) => c.method === 'DELETE' && c.url.includes('/v1beta/cachedContents/cache-schema-')),
    `expected remote DELETE for 400 cachedContent rejection in responseSchema path, got calls: ${JSON.stringify(calls)}`,
  );
});
