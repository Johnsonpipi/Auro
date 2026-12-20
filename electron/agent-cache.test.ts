import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { buildCardPromptParts, STATIC_CARDS_SCHEMA } from './card-generator';
import {
  buildGeminiJsonRequestBody,
  buildGeminiToolJsonRequestBody,
  generateJson as generateGeminiJson,
  matchesGeminiSchema,
  resetGeminiJsonCacheCapsForTest,
  sanitizeGeminiToolSchema,
} from './gemini';
import {
  BATCH_GEMINI_EXPLICIT_CACHE_MIN_CHARS,
  ensureGeminiExplicitCache,
  resetGeminiExplicitCacheForTest,
} from './gemini-cache';
import {
  buildOpenAiMessages,
  createGeminiPartAccumulator,
  createOpenAiStreamAccumulator,
  resetAgentCapabilityCachesForTest,
  runAgentTurn,
  supportsOpenAiExplicitCacheControl,
  supportsOpenAiPromptCacheKey,
  supportsOpenAiToolCacheControl,
  type AgentToolSpec,
} from './llm-agent';
import {
  buildAgentSystemPrompt,
  buildInitialUserContextParts,
  compactAgentMessagesIfNeeded,
  createStudioInterjectionInbox,
  DEFAULT_COMPACT_TRIGGER_CHARS,
  estimateAgentMessagesChars,
  IMAGE_ESTIMATED_CHARS,
  invalidateStudioAgentSession,
  LONG_CONTEXT_COMPACT_TRIGGER_CHARS,
  resolveBuiltinContextBudgets,
  resolveBuiltinSessionTtlMs,
  runStudioAgent,
  type StudioAgentHost,
} from './studio-agent';
import type { AgentMessage } from './llm-agent';
import {
  buildAdaptSlidePromptParts,
  buildSlideCardsRewritePromptParts,
  buildSlidePromptParts,
  SLIDE_AND_CARDS_SCHEMA,
} from './studio-ai';
import type { Deck, DeckBrief, StudioOutline, StudioProject } from './types';

function makeMockHost(project: StudioProject): StudioAgentHost {
  return {
    project,
    emitStateChanged: async () => {},
    saveProject: async () => {},
    setProgress: () => {},
    writeDeckAndSyncCanvas: async () => {},
    focusSlide: () => {},
    pushRevision: () => {},
    inspectDeck: async () => ({
      report: {
        ok: true,
        total: project.slides.length,
        problems: [],
        residue: [],
        warnings: [],
        checkedAt: '2026-11-21T06:00:00.000Z',
      },
      slotSizes: {},
    }),
    captureSlideScreenshot: async () => ({
      width: 1920,
      height: 1080,
      mimeType: 'image/jpeg',
      base64Jpeg: '',
      slideLabel: '01',
    }),
    generateSlotImages: async () => ({ generated: 0, skippedUser: 0 }),
    generateSingleSlideFromSpec: async () => ({
      sectionHtml: '<section>ok</section>',
      cards: {
        guidance: { headline: 'h', flow: ['f'], keyFacts: [], transition: 't' },
        verbatim: { script: 's', forSec: 60, forChars: 200 },
      },
    }),
  };
}

function makeProject(overrides?: Partial<StudioProject>): StudioProject {
  const bigBrief = '这是核心业务参考文档内容，用于验证跨轮静态前缀稳定性。'.repeat(180); // ~4.5k chars
  return {
    id: 'cache-proj-1',
    title: '智慧学校解决方案',
    phase: 'outline',
    createdAt: '2026-11-21T06:00:00.000Z',
    updatedAt: '2026-11-21T06:00:00.000Z',
    deckVersion: 1,
    brief: {
      background: '示范学校技术部主任与分管校长',
      notes: '强调安全可控与审计留痕',
      files: [{ name: '方案资料.md', chars: bigBrief.length, text: bigBrief }],
    },
    slides: [],
    messages: [],
    revisions: {},
    ...overrides,
  };
}

test('P0: buildAgentSystemPrompt stays 100% byte-identical across modes, slide counts, outlines, and uploaded images', () => {
  const ac = new AbortController();
  const baseProject = makeProject();
  const sysIntake = buildAgentSystemPrompt({
    host: makeMockHost(baseProject),
    mode: 'chat',
    userPrompt: '先整理大纲',
    signal: ac.signal,
    onTurnUpdate: () => {},
  });

  const mutatedProject = makeProject({
    phase: 'ready',
    uploadedImages: [{ id: 'u1', name: '架构图.png', assetRelPath: 'assets/user-1.png', isLogo: false }],
    slides: [
      {
        id: 's1',
        layoutId: 'cover',
        chapter: '封面',
        title: '首页',
        conclusion: '',
        status: 'done',
        sectionHtml: '<section></section>',
        budgetSec: 30,
      },
      {
        id: 's2',
        layoutId: 'auto',
        chapter: '架构',
        title: '核心架构',
        conclusion: '',
        status: 'done',
        sectionHtml: '<section></section>',
        budgetSec: 90,
      },
    ],
  });

  const sysBuildDeck = buildAgentSystemPrompt({
    host: makeMockHost(mutatedProject),
    mode: 'build-deck',
    preferredStyleId: 'ocean-vermilion',
    activeSlideIndex: 1,
    userPrompt: '生成全部页面',
    signal: ac.signal,
    onTurnUpdate: () => {},
  });

  const sysRefine = buildAgentSystemPrompt({
    host: makeMockHost(mutatedProject),
    mode: 'chat',
    preferredStyleId: 'navy-red-paper',
    activeSlideIndex: 0,
    userPrompt: '精修第 1 页标题',
    signal: ac.signal,
    onTurnUpdate: () => {},
  });

  assert.equal(sysIntake, sysBuildDeck);
  assert.equal(sysIntake, sysRefine);
});

test('P0: buildInitialUserContextParts keeps staticPrefix 100% identical when activeSlideIndex, phase, slides, or prompt change', () => {
  const ac = new AbortController();
  const project = makeProject({
    phase: 'ready',
    slides: [
      {
        id: 's1',
        layoutId: 'cover',
        chapter: '封面',
        title: '首页',
        conclusion: '定位明确',
        status: 'done',
        sectionHtml: '<section></section>',
        budgetSec: 30,
      },
      {
        id: 's2',
        layoutId: 'auto',
        chapter: '能力',
        title: '核心能力矩阵',
        conclusion: '提效显著',
        status: 'done',
        sectionHtml: '<section></section>',
        budgetSec: 80,
      },
    ],
  });

  const turn1 = buildInitialUserContextParts({
    host: makeMockHost(project),
    mode: 'chat',
    activeSlideIndex: 0,
    userPrompt: '优化封面副标题',
    signal: ac.signal,
    onTurnUpdate: () => {},
  });

  // Switch active slide, change phase/messages/refTarget/prompt — static brief prefix MUST stay byte-identical!
  project.phase = 'outline';
  project.messages.push({ id: 'm1', role: 'user', text: '优化封面副标题', createdAt: '2026-11-21T06:01:00.000Z' });
  const turn2 = buildInitialUserContextParts({
    host: makeMockHost(project),
    mode: 'chat',
    activeSlideIndex: 1,
    refTarget: { slideIndex: 1, slideId: 's2', label: 'P02 · 卡片1', snippet: '原卡片文案' },
    userPrompt: '把这张卡片压缩到 20 字以内',
    signal: ac.signal,
    onTurnUpdate: () => {},
  });

  assert.ok(turn1.staticPrefix.includes('已挂载参考文档全文'));
  assert.equal(turn1.staticPrefix, turn2.staticPrefix);
  assert.notEqual(turn1.dynamicSuffix, turn2.dynamicSuffix);
  assert.ok(turn2.dynamicSuffix.includes('P02《核心能力矩阵》'));
  assert.ok(turn2.dynamicSuffix.includes('把这张卡片压缩到 20 字以内'));
});

test('P0: batch slide generation uses static schema and 100% identical staticPrefix across slides with different budgetSec', () => {
  const outline: StudioOutline = {
    projectName: '可信校园 AI 平台',
    brandName: '拾光书屋',
    audience: '学校技术部主任',
    positioning: '教学辅助增强而非替换',
    coreBase: '专科专项高质量数据集',
    boundaries: ['人工确认后入库', '全链路审计留痕'],
    styleId: 'azure-white',
    talkSec: 900,
    qaSec: 300,
    slides: [
      {
        id: 's1',
        chapter: '封面',
        title: '可信校园 AI 平台方案',
        layoutId: 'cover',
        conclusion: '软硬一体安全可控',
        pointsMarkdown: '- 汇报方：拾光书屋',
        visualBrief: '科技蓝封面',
        speakerIntent: '开场 30 秒定调',
        budgetSec: 25,
      },
      {
        id: 's2',
        chapter: '核心架构',
        title: '四层安全可信技术架构',
        layoutId: 'auto',
        conclusion: '全流程可管可控可审计',
        pointsMarkdown: '- 数据层\n- 模型层\n- 编排层\n- 审计层',
        visualBrief: '四层横向架构图',
        speakerIntent: '展开说明权限隔离',
        budgetSec: 95,
      },
    ],
  };

  // Schema must be static (no hardcoded per-slide targetChars/budgetSec)
  const schemaJson = JSON.stringify(SLIDE_AND_CARDS_SCHEMA);
  assert.ok(!/约 \d+ 字/.test(schemaJson));
  assert.ok(!/计划讲 \d+ 秒/.test(schemaJson));

  // Case 1: Brief <= 20k chars -> shared full brief inside staticPrefix
  const smallBrief: DeckBrief = {
    background: '示范学校评审',
    notes: '重点讲落地周期',
    files: [{ name: '产品手册.md', chars: 1200, text: '可信校园智能体平台核心参数与落地路径。'.repeat(60) }],
  };
  const p1Small = buildSlidePromptParts({
    outline,
    slideIndex: 0,
    slideSpec: outline.slides[0],
    brief: smallBrief,
    tone: 'executive',
    speakerNotes: '',
    speechRate: 220,
  });
  const p2Small = buildSlidePromptParts({
    outline,
    slideIndex: 1,
    slideSpec: outline.slides[1],
    brief: smallBrief,
    tone: 'executive',
    speakerNotes: '',
    speechRate: 220,
  });
  assert.equal(p1Small.staticPrefix, p2Small.staticPrefix);
  assert.ok(p1Small.staticPrefix.includes('可信校园智能体平台核心参数'));
  assert.ok(p1Small.dynamicSuffix.includes('计划讲演时长：25 秒'));
  assert.ok(p2Small.dynamicSuffix.includes('计划讲演时长：95 秒'));

  // Case 2: Medium brief (25k chars <= 36k) now stays inside shared staticPrefix!
  const mediumText = '中等长度标书安全审计条款'.repeat(2100); // ~25.2k chars <= 36k
  const mediumBrief: DeckBrief = {
    background: '示范学校评审',
    notes: '',
    files: [{ name: '中等标书.md', chars: mediumText.length, text: mediumText }],
  };
  const p1Med = buildSlidePromptParts({
    outline,
    slideIndex: 0,
    slideSpec: outline.slides[0],
    brief: mediumBrief,
    extraInstruction: '第 1 页突出合规亮点',
    tone: 'executive',
    speakerNotes: '',
    speechRate: 220,
  });
  const p2Med = buildSlidePromptParts({
    outline,
    slideIndex: 1,
    slideSpec: outline.slides[1],
    brief: mediumBrief,
    tone: 'executive',
    speakerNotes: '',
    speechRate: 220,
  });
  assert.equal(p1Med.staticPrefix, p2Med.staticPrefix);
  assert.ok(p1Med.staticPrefix.includes('中等标书.md'));
  assert.ok(!p1Med.staticPrefix.includes('第 1 页突出合规亮点'));
  assert.ok(p1Med.dynamicSuffix.includes('第 1 页突出合规亮点'));

  // Case 3: Huge brief (> 36k chars) -> per-slide BM25 goes into dynamicSuffix, staticPrefix STILL 100% identical!
  const hugeText = '段落内容数据安全审计'.repeat(4000); // 40k chars > 36k
  const largeBrief: DeckBrief = {
    background: '示范学校评审',
    notes: '',
    files: [{ name: '超长标书.md', chars: hugeText.length, text: hugeText }],
  };
  const p1Large = buildSlidePromptParts({
    outline,
    slideIndex: 0,
    slideSpec: outline.slides[0],
    brief: largeBrief,
    tone: 'executive',
    speakerNotes: '',
    speechRate: 220,
  });
  const p2Large = buildSlidePromptParts({
    outline,
    slideIndex: 1,
    slideSpec: outline.slides[1],
    brief: largeBrief,
    tone: 'executive',
    speakerNotes: '',
    speechRate: 220,
  });
  assert.equal(p1Large.staticPrefix, p2Large.staticPrefix);
  assert.ok(!p1Large.staticPrefix.includes('超长标书.md'));
});

test('P0: multi-provider usage parsers capture cachedInputTokens and cacheCreationTokens cleanly', () => {
  // 1. Gemini cachedContentTokenCount
  const gemAcc = createGeminiPartAccumulator();
  gemAcc.feedEvent(
    JSON.stringify({
      candidates: [{ content: { parts: [{ text: 'ok' }] } }],
      usageMetadata: {
        promptTokenCount: 10000,
        cachedContentTokenCount: 7500,
        candidatesTokenCount: 200,
        totalTokenCount: 10200,
      },
    }),
  );
  assert.deepEqual(gemAcc.result().usage, {
    inputTokens: 10000,
    outputTokens: 200,
    totalTokens: 10200,
    cachedInputTokens: 7500,
  });

  // 2. OpenAI prompt_tokens_details.cached_tokens
  const oaAcc = createOpenAiStreamAccumulator();
  oaAcc.feedEvent(
    JSON.stringify({
      choices: [{ delta: { content: 'ok' } }],
      usage: {
        prompt_tokens: 8000,
        completion_tokens: 150,
        total_tokens: 8150,
        prompt_tokens_details: { cached_tokens: 6400 },
      },
    }),
  );
  oaAcc.feedEvent('[DONE]');
  assert.deepEqual(oaAcc.finish().usage, {
    inputTokens: 8000,
    outputTokens: 150,
    totalTokens: 8150,
    cachedInputTokens: 6400,
  });

  // 3. DeepSeek prompt_cache_hit_tokens
  const dsAcc = createOpenAiStreamAccumulator();
  dsAcc.feedEvent(
    JSON.stringify({
      choices: [{ delta: { content: 'ok' } }],
      usage: {
        prompt_tokens: 5000,
        completion_tokens: 100,
        total_tokens: 5100,
        prompt_cache_hit_tokens: 4200,
      },
    }),
  );
  dsAcc.feedEvent('[DONE]');
  assert.deepEqual(dsAcc.finish().usage, {
    inputTokens: 5000,
    outputTokens: 100,
    totalTokens: 5100,
    cachedInputTokens: 4200,
  });

  // 4. Anthropic-compatible proxy cache_read_input_tokens + cache_creation_input_tokens
  const claudeProxyAcc = createOpenAiStreamAccumulator();
  claudeProxyAcc.feedEvent(
    JSON.stringify({
      choices: [{ delta: { content: 'ok' } }],
      usage: {
        prompt_tokens: 6000,
        completion_tokens: 120,
        total_tokens: 6120,
        cache_read_input_tokens: 4500,
        cache_creation_input_tokens: 800,
      },
    }),
  );
  claudeProxyAcc.feedEvent('[DONE]');
  assert.deepEqual(claudeProxyAcc.finish().usage, {
    inputTokens: 6000,
    outputTokens: 120,
    totalTokens: 6120,
    cachedInputTokens: 4500,
    cacheCreationTokens: 800,
  });
});

test('P0: TurnRecorder sums cachedInputTokens and cacheCreationTokens across multi-round tool loops', async () => {
  const ac = new AbortController();
  const project = makeProject();
  let round = 0;

  const reply = await runStudioAgent({
    engine: 'builtin',
    host: makeMockHost(project),
    mode: 'chat',
    userPrompt: '检查状态',
    signal: ac.signal,
    onTurnUpdate: () => {},
    turnRunner: async (_sys, _msgs, _tools, opts) => {
      round += 1;
      assert.equal(opts.cacheKey, `aside-studio:${project.id}`);
      if (round === 1) {
        return {
          text: '',
          thinking: '',
          toolCalls: [{ id: 'c1', name: 'get_deck_status', args: {} }],
          usage: {
            inputTokens: 4000,
            outputTokens: 80,
            totalTokens: 4080,
            cacheCreationTokens: 3200,
          },
        };
      }
      return {
        text: '状态已核对完毕。',
        thinking: '',
        toolCalls: [],
        usage: {
          inputTokens: 4500,
          outputTokens: 60,
          totalTokens: 4560,
          cachedInputTokens: 3800,
        },
      };
    },
  });

  assert.deepEqual(reply.usage, {
    inputTokens: 8500,
    outputTokens: 140,
    totalTokens: 8640,
    cachedInputTokens: 3800,
    cacheCreationTokens: 3200,
  });
});

function countCacheControlBreakpoints(obj: unknown): number {
  if (!obj || typeof obj !== 'object') return 0;
  if (Array.isArray(obj)) return obj.reduce((sum, item) => sum + countCacheControlBreakpoints(item), 0);
  const rec = obj as Record<string, unknown>;
  let count = rec.cache_control ? 1 : 0;
  for (const val of Object.values(rec)) {
    count += countCacheControlBreakpoints(val);
  }
  return count;
}

test('P1: OpenAI-compatible explicit cache_control splits staticPrefix/dynamicSuffix, caps breakpoints <= 4, and degrades cleanly on 400', async () => {
  resetAgentCapabilityCachesForTest();
  assert.equal(supportsOpenAiPromptCacheKey('https://api.openai.com/v1', 'gpt-5'), true);
  assert.equal(supportsOpenAiPromptCacheKey('http://localhost:11434/v1', 'qwen2.5'), false);
  assert.equal(supportsOpenAiExplicitCacheControl('https://openrouter.ai/api/v1', 'anthropic/claude-sonnet-4'), true);
  assert.equal(
    supportsOpenAiExplicitCacheControl('https://dashscope.aliyuncs.com/compatible-mode/v1', 'qwen3-max'),
    true,
  );

  // Verify buildOpenAiMessages breakpoint placement and <= 4 cap (including 1 for tools[last])
  const built = buildOpenAiMessages(
    '静态系统提示词',
    [
      {
        role: 'user',
        text: '静态资料全文\n\n本轮动态指令',
        staticPrefix: '静态资料全文',
        dynamicSuffix: '本轮动态指令',
      },
      {
        role: 'assistant',
        text: '',
        toolCalls: [{ id: 'c1', name: 'get_deck_status', args: {} }],
      },
      {
        role: 'tool',
        results: [{ callId: 'c1', name: 'get_deck_status', output: { ok: true } }],
      },
    ],
    true,
    { cacheControl: true },
  );

  // 1 on system + 1 on msg[0].staticPrefix + 1 on last tool result = 3 (plus 1 on tools[last] = 4 total)
  assert.equal(countCacheControlBreakpoints(built), 3);
  const firstUserContent = built[1].content as Array<Record<string, unknown>>;
  assert.equal(firstUserContent.length, 2);
  assert.deepEqual(firstUserContent[0].cache_control, { type: 'ephemeral' });
  assert.equal('cache_control' in firstUserContent[1], false);

  // End-to-end HTTP test: first request carries cache_control (4 breakpoints incl. tool), rejects with 400 -> degrades cleanly
  const receivedBodies: Record<string, unknown>[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
    receivedBodies.push(parsed);

    if (countCacheControlBreakpoints(parsed) > 0) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Unknown field: cache_control' } }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '降级成功' } }] })}\n\n`);
    res.write(
      `data: ${JSON.stringify({
        choices: [],
        usage: { prompt_tokens: 500, completion_tokens: 20, total_tokens: 520, cache_read_input_tokens: 300 },
      })}\n\n`,
    );
    res.write('data: [DONE]\n\n');
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const sampleTools: AgentToolSpec[] = [
    { name: 'get_deck_status', description: 'status', parameters: { type: 'object', properties: {} } },
  ];
  try {
    const turn = await runAgentTurn(
      '静态系统提示词',
      [
        {
          role: 'user',
          text: '静态资料\n\n动态指令',
          staticPrefix: '静态资料',
          dynamicSuffix: '动态指令',
        },
      ],
      sampleTools,
      {
        provider: 'openai',
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        apiKey: 'test-key',
        model: 'claude-3-7-sonnet',
        cacheKey: 'aside-studio:proj-1',
      },
    );
    assert.equal(receivedBodies.length, 2);
    assert.equal(countCacheControlBreakpoints(receivedBodies[0]), 3); // system + tools[0] + staticPrefix
    assert.equal(countCacheControlBreakpoints(receivedBodies[1]), 0);
    assert.equal(turn.text, '降级成功');
    assert.equal(turn.usage?.cachedInputTokens, 300);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('P1: OpenAI prompt_cache_key is sent on GPT models and degrades cleanly if proxy rejects it', async () => {
  resetAgentCapabilityCachesForTest();
  const receivedBodies: Record<string, unknown>[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
    receivedBodies.push(parsed);

    if ('prompt_cache_key' in parsed) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Unknown parameter: prompt_cache_key' } }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' } }] })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  try {
    const turn = await runAgentTurn('sys', [{ role: 'user', text: 'hi' }], [], {
      provider: 'openai',
      baseUrl: `http://127.0.0.1:${addr.port}/v1`,
      apiKey: 'test-key',
      model: 'gpt-4.1',
      cacheKey: 'aside-studio:proj-gpt',
    });
    assert.equal(receivedBodies.length, 2);
    assert.equal(receivedBodies[0].prompt_cache_key, 'aside-studio:proj-gpt');
    assert.equal('prompt_cache_key' in receivedBodies[1], false);
    assert.equal(turn.text, 'ok');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('P1: Gemini Explicit Context Caching creates once, reuses handle across turns, and falls back inline on 404 expiry', async () => {
  resetGeminiExplicitCacheForTest();
  resetAgentCapabilityCachesForTest();

  let cacheCreateCount = 0;
  let expireCacheOnNextGenerate = false;
  const generateBodies: Record<string, unknown>[] = [];

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;

    if (req.url === '/v1beta/cachedContents') {
      cacheCreateCount += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          name: `cachedContents/mock-${cacheCreateCount}`,
          expireTime: new Date(Date.now() + 900_000).toISOString(),
          usageMetadata: { totalTokenCount: 16000 },
        }),
      );
      return;
    }

    generateBodies.push(parsed);
    if (expireCacheOnNextGenerate && 'cachedContent' in parsed) {
      expireCacheOnNextGenerate = false;
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'CachedContent not found or expired' } }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(
      `data: ${JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'Gemini 缓存响应' }] } }],
        usageMetadata: {
          promptTokenCount: 16500,
          cachedContentTokenCount: 'cachedContent' in parsed ? 16000 : 0,
          candidatesTokenCount: 40,
          totalTokenCount: 16540,
        },
      })}\n\n`,
    );
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const sampleTools: AgentToolSpec[] = [
    { name: 'get_deck_status', description: 'status', parameters: { type: 'object', properties: {} } },
  ];
  const staticBrief = '大段静态参考资料内容。'.repeat(20);

  try {
    // Turn 1: creates explicit cache and uses cachedContent (omitting systemInstruction & tools)
    const t1 = await runAgentTurn(
      '静态系统提示词',
      [{ role: 'user', text: `${staticBrief}\n\n第一轮指令`, staticPrefix: staticBrief, dynamicSuffix: '第一轮指令' }],
      sampleTools,
      {
        provider: 'gemini',
        baseUrl: `http://127.0.0.1:${addr.port}`,
        apiKey: 'gem-key',
        model: 'gemini-2.5-flash',
        cacheKey: 'aside-studio:gem-1',
        geminiExplicitCacheMinChars: 100,
      },
    );
    assert.equal(cacheCreateCount, 1);
    assert.equal(generateBodies[0].cachedContent, 'cachedContents/mock-1');
    assert.equal('systemInstruction' in generateBodies[0], false);
    assert.equal('tools' in generateBodies[0], false);
    assert.equal(t1.usage?.cachedInputTokens, 16000);

    // Turn 2: reuses the SAME cachedContent without calling /v1beta/cachedContents again!
    const t2 = await runAgentTurn(
      '静态系统提示词',
      [{ role: 'user', text: `${staticBrief}\n\n第二轮指令`, staticPrefix: staticBrief, dynamicSuffix: '第二轮指令' }],
      sampleTools,
      {
        provider: 'gemini',
        baseUrl: `http://127.0.0.1:${addr.port}`,
        apiKey: 'gem-key',
        model: 'gemini-2.5-flash',
        cacheKey: 'aside-studio:gem-1',
        geminiExplicitCacheMinChars: 100,
      },
    );
    assert.equal(cacheCreateCount, 1);
    assert.equal(generateBodies[1].cachedContent, 'cachedContents/mock-1');
    assert.equal(t2.usage?.cachedInputTokens, 16000);

    // Turn 3: simulate server-side 404 expiry -> invalidates handle and retries inline seamlessly
    expireCacheOnNextGenerate = true;
    const t3 = await runAgentTurn(
      '静态系统提示词',
      [{ role: 'user', text: `${staticBrief}\n\n第三轮指令`, staticPrefix: staticBrief, dynamicSuffix: '第三轮指令' }],
      sampleTools,
      {
        provider: 'gemini',
        baseUrl: `http://127.0.0.1:${addr.port}`,
        apiKey: 'gem-key',
        model: 'gemini-2.5-flash',
        cacheKey: 'aside-studio:gem-1',
        geminiExplicitCacheMinChars: 100,
      },
    );
    assert.equal(t3.text, 'Gemini 缓存响应');
    assert.equal(generateBodies.length, 4); // body[2] failed with 404, body[3] retried inline
    assert.equal('cachedContent' in generateBodies[3], false);
    assert.ok('systemInstruction' in generateBodies[3]);
    assert.ok('tools' in generateBodies[3]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('P2: cross-turn session continuity preserves byte-identical prefix across turns and resets on brief change or invalidation', async () => {
  invalidateStudioAgentSession();
  const ac = new AbortController();
  const project = makeProject({
    id: 'session-proj-1',
    phase: 'ready',
    slides: [
      {
        id: 's1',
        layoutId: 'cover',
        chapter: '封面',
        title: '首页',
        conclusion: '',
        status: 'done',
        sectionHtml: '<section>首页</section>',
        budgetSec: 30,
      },
      {
        id: 's2',
        layoutId: 'auto',
        chapter: '架构',
        title: '核心架构',
        conclusion: '',
        status: 'done',
        sectionHtml: '<section>架构</section>',
        budgetSec: 80,
      },
    ],
  });

  // Turn 1: 2-round tool loop
  let turn1CapturedFinalMsgs: AgentMessage[] = [];
  let r1 = 0;
  await runStudioAgent({
    engine: 'builtin',
    host: makeMockHost(project),
    mode: 'chat',
    activeSlideIndex: 0,
    userPrompt: '先看下当前状态',
    signal: ac.signal,
    onTurnUpdate: () => {},
    turnRunner: async (_sys, msgs) => {
      r1 += 1;
      if (r1 === 1) {
        return {
          text: '',
          thinking: '',
          toolCalls: [{ id: 'tc1', name: 'get_deck_status', args: {} }],
        };
      }
      turn1CapturedFinalMsgs = msgs.map((m) => ({ ...m }));
      return {
        text: '当前有 2 页幻灯片。',
        thinking: '',
        toolCalls: [],
      };
    },
  });
  assert.equal(turn1CapturedFinalMsgs.length, 3); // [user0, assistant0, tool0]

  // Turn 2: switch active slide & send follow-up prompt -> MUST reuse Turn 1's entire 4-message prefix!
  let turn2SeenMsgs: AgentMessage[] = [];
  await runStudioAgent({
    engine: 'builtin',
    host: makeMockHost(project),
    mode: 'chat',
    activeSlideIndex: 1,
    userPrompt: '帮我精修第 2 页架构标题',
    signal: ac.signal,
    onTurnUpdate: () => {},
    turnRunner: async (_sys, msgs) => {
      turn2SeenMsgs = msgs.map((m) => ({ ...m }));
      return { text: '已精修第 2 页标题。', thinking: '', toolCalls: [] };
    },
  });

  assert.equal(turn2SeenMsgs.length, 5); // [user0, assistant0, tool0, assistant1, userDelta]
  assert.deepEqual(turn2SeenMsgs.slice(0, 3), turn1CapturedFinalMsgs);
  const deltaMsg = turn2SeenMsgs[4];
  assert.equal(deltaMsg.role, 'user');
  if (deltaMsg.role === 'user') {
    assert.ok(deltaMsg.text.includes('P02《核心架构》'));
    assert.ok(deltaMsg.text.includes('帮我精修第 2 页架构标题'));
    assert.ok(!deltaMsg.text.includes('已挂载参考文档全文')); // did NOT re-inline the huge brief!
  }

  // Turn 3: mutate brief -> staticPrefixHash changes -> auto-resets cleanly to fresh 1-message context!
  project.brief.files.push({ name: '补充材料.md', chars: 20, text: '新增的关键预算数据' });
  let turn3SeenMsgs: AgentMessage[] = [];
  await runStudioAgent({
    engine: 'builtin',
    host: makeMockHost(project),
    mode: 'chat',
    userPrompt: '结合新材料更新预算页',
    signal: ac.signal,
    onTurnUpdate: () => {},
    turnRunner: async (_sys, msgs) => {
      turn3SeenMsgs = msgs.map((m) => ({ ...m }));
      return { text: '已结合新材料处理。', thinking: '', toolCalls: [] };
    },
  });
  assert.equal(turn3SeenMsgs.length, 1);
  if (turn3SeenMsgs[0].role === 'user') {
    assert.ok(turn3SeenMsgs[0].text.includes('新增的关键预算数据'));
  }

  // Explicit invalidation also resets cleanly
  invalidateStudioAgentSession(project.id);
  let turn4SeenMsgs: AgentMessage[] = [];
  await runStudioAgent({
    engine: 'builtin',
    host: makeMockHost(project),
    mode: 'chat',
    userPrompt: '重新开始',
    signal: ac.signal,
    onTurnUpdate: () => {},
    turnRunner: async (_sys, msgs) => {
      turn4SeenMsgs = msgs.map((m) => ({ ...m }));
      return { text: '好的。', thinking: '', toolCalls: [] };
    },
  });
  assert.equal(turn4SeenMsgs.length, 1);
});

test('P2: compactAgentMessagesIfNeeded leaves messages untouched below watermark and compacts old heavy tool payloads above it', () => {
  const bigHtml = `<section>${'<div>架构内容</div>'.repeat(120)}</section>`; // > 2000 chars
  const fakeImg = 'A'.repeat(4000);
  const messages: AgentMessage[] = [
    { role: 'user', text: '初始静态上下文', staticPrefix: '初始静态上下文' },
    { role: 'assistant', text: '', toolCalls: [{ id: 'c1', name: 'read_slide', args: { slideNumber: 1 } }] },
    {
      role: 'tool',
      results: [
        {
          callId: 'c1',
          name: 'read_slide',
          output: { ok: true, slideNumber: 1, sectionHtml: bigHtml, cards: { verbatim: { script: 'old' } } },
        },
      ],
    },
    { role: 'assistant', text: '', toolCalls: [{ id: 'c2', name: 'view_slide_screenshot', args: { slideNumber: 1 } }] },
    {
      role: 'tool',
      results: [
        {
          callId: 'c2',
          name: 'view_slide_screenshot',
          output: { ok: true, slideNumber: 1 },
          image: { mimeType: 'image/jpeg', data: fakeImg },
        },
      ],
    },
    // Recent turns (protected by keepRecentMessages = 2)
    { role: 'assistant', text: '', toolCalls: [{ id: 'c3', name: 'read_slide', args: { slideNumber: 2 } }] },
    {
      role: 'tool',
      results: [
        {
          callId: 'c3',
          name: 'read_slide',
          output: { ok: true, slideNumber: 2, sectionHtml: bigHtml },
        },
      ],
    },
  ];

  // Below watermark -> 0 compaction, exact same array reference (0% prefix invalidation)
  const below = compactAgentMessagesIfNeeded(messages, { triggerChars: 50_000, keepRecentMessages: 2 });
  assert.equal(below.compactedCount, 0);
  assert.equal(below.messages, messages);

  // Above watermark -> older read_slide HTML & view_slide_screenshot image compacted, recent read_slide kept intact!
  const above = compactAgentMessagesIfNeeded(messages, { triggerChars: 5000, keepRecentMessages: 2 });
  assert.equal(above.compactedCount, 2);
  assert.equal(above.messages[0], messages[0]);

  const oldReadTool = above.messages[2];
  assert.equal(oldReadTool.role, 'tool');
  if (oldReadTool.role === 'tool') {
    const html = String(oldReadTool.results[0].output.sectionHtml);
    assert.ok(html.includes('历史已折叠'));
    assert.equal(oldReadTool.results[0].output.cards, '[历史已折叠]');
  }

  const oldShotTool = above.messages[4];
  assert.equal(oldShotTool.role, 'tool');
  if (oldShotTool.role === 'tool') {
    assert.equal(oldShotTool.results[0].image, undefined);
    assert.equal(oldShotTool.results[0].output.screenshotCompacted, true);
  }

  // Recent tool message (index 6) MUST remain untouched!
  const recentReadTool = above.messages[6];
  assert.equal(recentReadTool.role, 'tool');
  if (recentReadTool.role === 'tool') {
    assert.equal(recentReadTool.results[0].output.sectionHtml, bigHtml);
  }
});

test('Loop 4: read_style_spec is slim by default (~85% smaller), expands on includeFullStyleMd: true, and batch subcall usage rolls up into TurnRecorder', async () => {
  const prevTestRoot = process.env.STUDIO_TEST_ROOT;
  const tmpStudioRoot = await mkdtemp(path.join(os.tmpdir(), 'aside-cache-loop4-'));
  process.env.STUDIO_TEST_ROOT = tmpStudioRoot;
  invalidateStudioAgentSession();
  const ac = new AbortController();
  try {
  const outline: StudioOutline = {
    projectName: '测试方案',
    brandName: '测试组',
    audience: '评委',
    positioning: '精准提效',
    coreBase: '可信底座',
    boundaries: ['人工确认'],
    styleId: 'obsidian-editorial',
    talkSec: 300,
    qaSec: 120,
    slides: [
      {
        id: 's1',
        chapter: '封面',
        title: '封面页',
        layoutId: 'cover',
        conclusion: '总起',
        pointsMarkdown: '- 要点1',
        visualBrief: '封面',
        speakerIntent: '开场',
        budgetSec: 30,
      },
      {
        id: 's2',
        chapter: '架构',
        title: '架构页',
        layoutId: 'auto',
        conclusion: '三层架构',
        pointsMarkdown: '- A\n- B\n- C',
        visualBrief: '三层架构',
        speakerIntent: '细讲',
        budgetSec: 60,
      },
    ],
  };

  const project = makeProject({ id: 'loop4-proj', phase: 'outline', outline });
  const host = makeMockHost(project);
  let slideCall = 0;
  host.generateSingleSlideFromSpec = async (p) => {
    slideCall += 1;
    // Slide 1 cold (0 cached), Slide 2 warm (8000/10000 cached = 80%)
    p.onUsage?.({
      inputTokens: 10000,
      outputTokens: 600,
      totalTokens: 10600,
      ...(slideCall > 1 ? { cachedInputTokens: 8000 } : {}),
    });
    return {
      sectionHtml: `<section>P${p.slideIndex + 1}</section>`,
      cards: {
        guidance: { headline: 'h', flow: ['f'], keyFacts: [], transition: 't' },
        verbatim: { script: 's', forSec: 60, forChars: 200 },
      },
    };
  };

  let compactSpecOutput: Record<string, unknown> | undefined;
  let fullSpecOutput: Record<string, unknown> | undefined;
  let batchOutput: Record<string, unknown> | undefined;
  let round = 0;

  const reply = await runStudioAgent({
    engine: 'builtin',
    host,
    mode: 'build-deck',
    userPrompt: '生成 2 页幻灯片',
    signal: ac.signal,
    onTurnUpdate: () => {},
    turnRunner: async (_sys, msgs) => {
      round += 1;
      if (round === 1) {
        return {
          text: '',
          thinking: '',
          toolCalls: [
            { id: 'c-slim', name: 'read_style_spec', args: { styleId: 'obsidian-editorial' } },
            { id: 'c-full', name: 'read_style_spec', args: { styleId: 'obsidian-editorial', includeFullStyleMd: true } },
          ],
          usage: { inputTokens: 3000, outputTokens: 50, totalTokens: 3050 },
        };
      }
      if (round === 2) {
        const prevTool = msgs[msgs.length - 1];
        if (prevTool.role === 'tool') {
          compactSpecOutput = prevTool.results[0].output;
          fullSpecOutput = prevTool.results[1].output;
        }
        return {
          text: '',
          thinking: '',
          toolCalls: [{ id: 'c-batch', name: 'generate_slides_batch', args: {} }],
          usage: { inputTokens: 4000, outputTokens: 40, totalTokens: 4040, cachedInputTokens: 2500 },
        };
      }
      if (round === 3) {
        const prevTool = msgs[msgs.length - 1];
        if (prevTool.role === 'tool') {
          batchOutput = prevTool.results[0].output;
        }
        return {
          text: '',
          thinking: '',
          toolCalls: [{ id: 'c-check', name: 'check_deck_layout', args: {} }],
          usage: { inputTokens: 4200, outputTokens: 30, totalTokens: 4230, cachedInputTokens: 3600 },
        };
      }
      return {
        text: '全部 2 页生成并质检通过。',
        thinking: '',
        toolCalls: [],
        usage: { inputTokens: 4400, outputTokens: 60, totalTokens: 4460, cachedInputTokens: 3900 },
      };
    },
  });

  // 1. Default read_style_spec is dramatically smaller than includeFullStyleMd: true
  const slimLen = JSON.stringify(compactSpecOutput).length;
  const fullLen = JSON.stringify(fullSpecOutput).length;
  assert.ok(slimLen < 3500, `Expected slim read_style_spec < 3500 chars, got ${slimLen}`);
  assert.ok(fullLen > slimLen + 2500, `Expected full read_style_spec much larger than slim (${fullLen} vs ${slimLen})`);
  assert.equal('styleRulesExcerpt' in ((compactSpecOutput?.selectedStyle as Record<string, unknown>) ?? {}), false);
  assert.equal(typeof ((fullSpecOutput?.selectedStyle as Record<string, unknown>)?.styleRulesExcerpt), 'string');

  // 2. Batch subcall usage (20k input, 8k cached, 1.2k output) rolled into both tool output, step detail & reply.usage!
  assert.deepEqual(batchOutput?.subcallUsage, {
    inputTokens: 20000,
    outputTokens: 1200,
    totalTokens: 21200,
    cachedInputTokens: 8000,
  });
  const batchStep = reply.steps?.find((s) => s.kind === 'tool' && s.toolName === 'generate_slides_batch');
  assert.ok(batchStep && batchStep.kind === 'tool' && batchStep.detail?.includes('缓存 40%'));
  // Main agent (3000+4000+4200+4400 = 15600 in, 2500+3600+3900 = 10000 cached) + Batch (20000 in, 8000 cached)
  assert.deepEqual(reply.usage, {
    inputTokens: 35600,
    outputTokens: 1380,
    totalTokens: 36980,
    cachedInputTokens: 18000,
  });
  } finally {
    if (prevTestRoot === undefined) delete process.env.STUDIO_TEST_ROOT;
    else process.env.STUDIO_TEST_ROOT = prevTestRoot;
    await rm(tmpStudioRoot, { recursive: true, force: true });
  }
});

test('P0-Upgrade: DashScope skips tool cache_control, tool-only 400 preserves message cache_control, and image blocks receive tail breakpoint', async () => {
  resetAgentCapabilityCachesForTest();

  // 1. DashScope supports message cache_control, but NOT tool cache_control
  assert.equal(
    supportsOpenAiExplicitCacheControl('https://dashscope.aliyuncs.com/compatible-mode/v1', 'qwen3-max'),
    true,
  );
  assert.equal(
    supportsOpenAiToolCacheControl('https://dashscope.aliyuncs.com/compatible-mode/v1', 'qwen3-max'),
    false,
  );
  assert.equal(
    supportsOpenAiToolCacheControl('https://openrouter.ai/api/v1', 'anthropic/claude-sonnet-4'),
    true,
  );

  // 2. Image-last breakpoint placement + dual rolling tail breakpoints when toolCacheControl is false (total <= 4)
  const builtWithShot = buildOpenAiMessages(
    '静态系统提示词',
    [
      {
        role: 'user',
        text: '静态资料\n\n动态指令',
        staticPrefix: '静态资料',
        dynamicSuffix: '动态指令',
      },
      { role: 'assistant', text: '', toolCalls: [{ id: 'c1', name: 'get_deck_status', args: {} }] },
      { role: 'tool', results: [{ callId: 'c1', name: 'get_deck_status', output: { ok: true } }] },
      { role: 'assistant', text: '', toolCalls: [{ id: 'c2', name: 'view_slide_screenshot', args: { slideNumber: 1 } }] },
      {
        role: 'tool',
        results: [
          {
            callId: 'c2',
            name: 'view_slide_screenshot',
            output: { ok: true, slideNumber: 1 },
            image: { mimeType: 'image/jpeg', data: 'BASE64_IMG' },
          },
        ],
      },
    ],
    true,
    { cacheControl: true, toolCacheControl: false },
  );

  // 4 total breakpoints: system + msg[0].staticPrefix + prevTail (c1 tool) + currTail (c2 screenshot image_url)
  assert.equal(countCacheControlBreakpoints(builtWithShot), 4);
  const lastMsg = builtWithShot[builtWithShot.length - 1];
  const lastContent = lastMsg.content as Array<Record<string, unknown>>;
  assert.equal(lastContent[0].type, 'text');
  assert.equal('cache_control' in lastContent[0], false); // NOT before the image!
  assert.equal(lastContent[1].type, 'image_url');
  assert.deepEqual(lastContent[1].cache_control, { type: 'ephemeral' }); // ON the image block!

  // 3. Tool-specific 400 peels ONLY tool cache_control while preserving message-level cache_control!
  const bodies: Record<string, unknown>[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
    bodies.push(parsed);

    const toolsArr = (parsed.tools as Array<Record<string, unknown>> | undefined) ?? [];
    if (toolsArr.some((t) => 'cache_control' in t)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'invalid tool: tools[0].cache_control is not supported' } }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '保留消息断点成功' } }] })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  try {
    const turn = await runAgentTurn(
      'sys',
      [{ role: 'user', text: '静态\n\n动态', staticPrefix: '静态', dynamicSuffix: '动态' }],
      [{ name: 'get_deck_status', description: 'status', parameters: { type: 'object', properties: {} } }],
      {
        provider: 'openai',
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        apiKey: 'test-key',
        model: 'claude-3-7-sonnet',
      },
    );
    assert.equal(turn.text, '保留消息断点成功');
    assert.equal(bodies.length, 2);
    assert.equal(countCacheControlBreakpoints(bodies[0].tools), 1);
    assert.equal(countCacheControlBreakpoints(bodies[1].tools), 0);
    // Message-level cache_control (system + staticPrefix) MUST remain intact on retry!
    assert.equal(countCacheControlBreakpoints(bodies[1].messages), 2);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('P0-Upgrade: generate_slides_batch primes Slide 0 before fanning out Slides 1..N and keeps mid-batch interjections out of brief', async () => {
  const prevTestRoot = process.env.STUDIO_TEST_ROOT;
  const tmpStudioRoot = await mkdtemp(path.join(os.tmpdir(), 'aside-prime-fanout-'));
  process.env.STUDIO_TEST_ROOT = tmpStudioRoot;
  invalidateStudioAgentSession();
  const ac = new AbortController();

  try {
    const outline: StudioOutline = {
      projectName: '预热扇出测试',
      brandName: '测试组',
      audience: '评委',
      positioning: '精准',
      coreBase: '底座',
      boundaries: [],
      styleId: 'azure-white',
      talkSec: 300,
      qaSec: 60,
      slides: [0, 1, 2].map((i) => ({
        id: `s${i + 1}`,
        chapter: `第${i + 1}章`,
        title: `页面${i + 1}`,
        layoutId: i === 0 ? 'cover' : 'auto',
        conclusion: `结论${i + 1}`,
        pointsMarkdown: `- 要点${i + 1}`,
        visualBrief: '简洁',
        speakerIntent: '简述',
        budgetSec: 40,
      })),
    };

    const project = makeProject({ id: 'prime-fanout-proj', phase: 'outline', outline });
    const host = makeMockHost(project);
    const events: string[] = [];
    const seenNotes: string[] = [];
    const seenExtras: Array<string | undefined> = [];
    const inbox = createStudioInterjectionInbox();

    host.generateSingleSlideFromSpec = async (p) => {
      events.push(`start:${p.slideIndex}`);
      seenNotes.push(p.brief.notes);
      seenExtras.push(p.extraInstruction);
      if (p.slideIndex === 0) {
        await new Promise((r) => setTimeout(r, 40));
        // Enqueue a non-pausing mid-batch interjection right before Slide 0 completes
        inbox.enqueue({ text: '后续页面请多突出成本优势' });
      }
      events.push(`end:${p.slideIndex}`);
      return {
        sectionHtml: `<section>P${p.slideIndex + 1}</section>`,
        cards: {
          guidance: { headline: 'h', flow: ['f'], keyFacts: [], transition: 't' },
          verbatim: { script: 's', forSec: 40, forChars: 160 },
        },
      };
    };

    let round = 0;
    await runStudioAgent({
      engine: 'builtin',
      host,
      mode: 'build-deck',
      userPrompt: '生成 3 页',
      interjections: inbox,
      signal: ac.signal,
      onTurnUpdate: () => {},
      turnRunner: async () => {
        round += 1;
        if (round === 1) {
          return { text: '', thinking: '', toolCalls: [{ id: 'b1', name: 'generate_slides_batch', args: {} }] };
        }
        if (round === 2) {
          return { text: '', thinking: '', toolCalls: [{ id: 'c1', name: 'check_deck_layout', args: {} }] };
        }
        return { text: '全部完成。', thinking: '', toolCalls: [] };
      },
    });

    // Slide 0 MUST finish completely BEFORE Slide 1 or Slide 2 starts!
    const end0 = events.indexOf('end:0');
    const start1 = events.indexOf('start:1');
    const start2 = events.indexOf('start:2');
    assert.ok(end0 >= 0 && start1 > end0 && start2 > end0, `Expected Slide 0 to prime before fan-out: ${events.join(', ')}`);

    // Mid-batch interjection must NOT mutate brief.notes (staticPrefix) and must arrive via extraInstruction!
    assert.equal(seenNotes[0], seenNotes[1]);
    assert.equal(seenNotes[0], seenNotes[2]);
    assert.equal(seenExtras[0], undefined);
    assert.equal(seenExtras[1], '后续页面请多突出成本优势');
    assert.equal(seenExtras[2], '后续页面请多突出成本优势');
  } finally {
    if (prevTestRoot === undefined) delete process.env.STUDIO_TEST_ROOT;
    else process.env.STUDIO_TEST_ROOT = prevTestRoot;
    await rm(tmpStudioRoot, { recursive: true, force: true });
  }
});

test('P1/P2-Upgrade: provider-aware session TTL and static card-generator schema + split deck prefix', () => {
  assert.equal(resolveBuiltinSessionTtlMs('openai', 'https://api.anthropic.com/v1', 'claude-sonnet-4'), 5 * 60_000);
  assert.equal(resolveBuiltinSessionTtlMs('gemini', 'https://generativelanguage.googleapis.com', 'gemini-2.5-pro'), 15 * 60_000);
  assert.equal(resolveBuiltinSessionTtlMs('openai', 'https://dashscope.aliyuncs.com/compatible-mode/v1', 'qwen-vl-max'), 15 * 60_000);

  // Card generator schema must contain zero dynamic per-slide numbers
  const cardSchemaJson = JSON.stringify(STATIC_CARDS_SCHEMA);
  assert.ok(!/约 \d+ 字/.test(cardSchemaJson));
  assert.ok(!/计划讲 \d+ 秒/.test(cardSchemaJson));

  const deck: Deck = {
    id: 'deck-cache-1',
    name: '季度经营复盘.pptx',
    sourcePath: '/tmp/review.pptx',
    model: 'qwen-vl-max',
    updatedAt: '2026-11-22T00:00:00.000Z',
    timing: { talkSec: 600, qaSec: 180, reserveSec: 60, slides: {} },
    brief: { background: '面向经营会', notes: '强调毛利率改善', files: [] },
    slides: [
      { index: 1, hidden: false, title: '封面', text: '季度复盘', notes: '', status: 'pending' },
      { index: 2, hidden: false, title: '核心营收', text: '同比增长 24%', notes: '展开讲大客户', status: 'pending' },
    ],
  };
  const s1 = buildCardPromptParts(deck, deck.slides[0], '', { sec: 20, chars: 80 }, 'none');
  const s2 = buildCardPromptParts(deck, deck.slides[1], '', { sec: 90, chars: 360 }, 'none');
  assert.equal(s1.staticPrefix, s2.staticPrefix);
  assert.ok(s1.staticPrefix.includes('强调毛利率改善'));
  assert.ok(s1.dynamicSuffix.includes('只要 1～2 个要点') || s1.dynamicSuffix.includes('只需 1～2 个要点'));
  assert.ok(s2.dynamicSuffix.includes('约 360 字'));
});

test('Template Cache Optimization: base64 screenshots use bounded token-equivalent weight so multi-image loops never thrash KV cache', () => {
  // Real 1280x720 / 1440px JPEG base64 is ~150k-200k ASCII chars, but only ~1.2k vision tokens.
  const hugeJpegBase64 = 'B'.repeat(180_000);
  const messages: AgentMessage[] = [
    { role: 'user', text: '设计源概览', staticPrefix: '设计源概览', dynamicSuffix: '提取设计系统' },
    {
      role: 'assistant',
      text: '',
      toolCalls: [1, 2, 3, 4, 5, 6].map((p) => ({
        id: `inspect-${p}`,
        name: 'inspect_design_source',
        args: { sourceId: 'ds-1', pageNumber: p },
      })),
    },
    {
      role: 'tool',
      results: [1, 2, 3, 4, 5, 6].map((p) => ({
        callId: `inspect-${p}`,
        name: 'inspect_design_source',
        output: { ok: true, sourceId: 'ds-1', pageNumber: p },
        image: { mimeType: 'image/jpeg', data: hugeJpegBase64 },
      })),
    },
    { role: 'assistant', text: '', toolCalls: [{ id: 's1', name: 'view_slide_screenshot', args: { slideNumber: 1 } }] },
    {
      role: 'tool',
      results: [
        {
          callId: 's1',
          name: 'view_slide_screenshot',
          output: { ok: true, slideNumber: 1 },
          image: { mimeType: 'image/jpeg', data: hugeJpegBase64 },
        },
      ],
    },
    { role: 'assistant', text: '', toolCalls: [{ id: 's2', name: 'view_slide_screenshot', args: { slideNumber: 2 } }] },
    {
      role: 'tool',
      results: [
        {
          callId: 's2',
          name: 'view_slide_screenshot',
          output: { ok: true, slideNumber: 2 },
          image: { mimeType: 'image/jpeg', data: hugeJpegBase64 },
        },
      ],
    },
  ];

  // 8 huge JPEGs (~1.44M raw base64 chars!) must estimate near 8 * IMAGE_ESTIMATED_CHARS (~32k), far below 120k watermark!
  const est = estimateAgentMessagesChars(messages);
  assert.ok(est < DEFAULT_COMPACT_TRIGGER_CHARS, `Expected bounded image estimate < ${DEFAULT_COMPACT_TRIGGER_CHARS}, got ${est}`);
  assert.ok(est >= 8 * IMAGE_ESTIMATED_CHARS && est < 8 * IMAGE_ESTIMATED_CHARS + 5000);

  // Compaction must NOT fire below watermark -> 0% mid-turn prefix invalidation!
  const res = compactAgentMessagesIfNeeded(messages);
  assert.equal(res.compactedCount, 0);
  assert.equal(res.messages, messages);
});

test('Template Cache Optimization: Gemini Explicit Cache covers ~7k Chinese template batches and memoizes 400 too-small per hash', async () => {
  resetGeminiExplicitCacheForTest();
  let createCalls = 0;
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      contents?: Array<{ parts?: Array<{ text?: string }> }>;
    };
    createCalls += 1;
    const prefixText = body.contents?.[0]?.parts?.[0]?.text ?? '';
    if (prefixText.startsWith('TOO_SMALL:')) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Cached content is too small. min_total_token_count=4096' } }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        name: `cachedContents/tpl-${createCalls}`,
        expireTime: new Date(Date.now() + 1800_000).toISOString(),
        usageMetadata: { totalTokenCount: 5200 },
      }),
    );
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. A ~7,000-char Chinese template batch (previously skipped by 10,000-char floor) now creates & reuses explicit cache!
    const chineseStyleSpec = '主色炭黑背景纯白瑞士网格极简排版规范与标准页框。'.repeat(260); // ~6,240 chars
    const sysPrompt = '模板版式生成系统提示词。'.repeat(80); // ~960 chars -> total ~7,200 chars > 5,500
    assert.ok(chineseStyleSpec.length + sysPrompt.length >= BATCH_GEMINI_EXPLICIT_CACHE_MIN_CHARS);
    assert.ok(chineseStyleSpec.length + sysPrompt.length < 10_000);

    const h1 = await ensureGeminiExplicitCache({
      apiKey: 'k',
      model: 'gemini-2.5-pro',
      systemPrompt: sysPrompt,
      staticPrefix: chineseStyleSpec,
      minChars: BATCH_GEMINI_EXPLICIT_CACHE_MIN_CHARS,
      baseUrl,
    });
    const h2 = await ensureGeminiExplicitCache({
      apiKey: 'k',
      model: 'gemini-2.5-pro',
      systemPrompt: sysPrompt,
      staticPrefix: chineseStyleSpec,
      minChars: BATCH_GEMINI_EXPLICIT_CACHE_MIN_CHARS,
      baseUrl,
    });
    assert.equal(h1, 'cachedContents/tpl-1');
    assert.equal(h2, 'cachedContents/tpl-1');
    assert.equal(createCalls, 1);

    // 2. A borderline prompt rejected with 400 too-small is memoized per hash (1 probe, 0 retries) without blacklisting the model!
    const smallEnglish = `TOO_SMALL:${'x'.repeat(6000)}`;
    const r1 = await ensureGeminiExplicitCache({
      apiKey: 'k',
      model: 'gemini-2.5-pro',
      systemPrompt: 'sys',
      staticPrefix: smallEnglish,
      minChars: BATCH_GEMINI_EXPLICIT_CACHE_MIN_CHARS,
      baseUrl,
    });
    const r2 = await ensureGeminiExplicitCache({
      apiKey: 'k',
      model: 'gemini-2.5-pro',
      systemPrompt: 'sys',
      staticPrefix: smallEnglish,
      minChars: BATCH_GEMINI_EXPLICIT_CACHE_MIN_CHARS,
      baseUrl,
    });
    assert.equal(r1, null);
    assert.equal(r2, null);
    assert.equal(createCalls, 2); // second call skipped immediately via rejectedCacheHashes!

    // Another valid larger prompt on the SAME model still succeeds (model was NOT marked unsupported)
    const h3 = await ensureGeminiExplicitCache({
      apiKey: 'k',
      model: 'gemini-2.5-pro',
      systemPrompt: sysPrompt,
      staticPrefix: `${chineseStyleSpec}扩展规范`,
      minChars: BATCH_GEMINI_EXPLICIT_CACHE_MIN_CHARS,
      baseUrl,
    });
    assert.equal(h3, 'cachedContents/tpl-3');
    assert.equal(createCalls, 3);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Template Cache Optimization: generate_template_layouts_batch rolls up subcallUsage & cache % and keeps template prefix invariant', async () => {
  invalidateStudioAgentSession();
  const ac = new AbortController();
  const project = makeProject({
    id: 'tpl-cache-proj',
    kind: 'template',
    title: '锐黑极简',
    phase: 'intake',
    brief: { background: '', notes: '', files: [] },
    designSources: [
      {
        id: 'ds-1',
        kind: 'pdf',
        name: '设计稿.pdf',
        relPath: 'design-sources/ds-1.pdf',
        pageCount: 14,
        pagesSummary: [{ page: 1, title: '封面', snippet: '' }],
        createdAt: '2026-11-30T06:00:00.000Z',
      },
    ],
    templateDraft: {
      name: '锐黑极简',
      vibe: '瑞士极简',
      suitableFor: '高管汇报',
      accentColor: '#111111',
      pageBg: '#FFFFFF',
      palette: ['#111111', '#FFFFFF'],
      dnaSummary: '黑白极简',
      styleMd: '# 规范',
      shellHtml: '<section><!-- CONTENT_AREA --></section>',
      sampleTextTokens: ['品牌名称'],
      keepTextTokens: [],
    },
  });

  const sysBefore = buildAgentSystemPrompt({
    host: makeMockHost(project),
    mode: 'chat',
    userPrompt: '提取模板',
    signal: ac.signal,
    onTurnUpdate: () => {},
  });
  const ctxBefore = buildInitialUserContextParts({
    host: makeMockHost(project),
    mode: 'chat',
    userPrompt: '提取模板',
    signal: ac.signal,
    onTurnUpdate: () => {},
  });

  const host = makeMockHost(project);
  let layoutCall = 0;
  host.generateTemplateLayout = async (p) => {
    layoutCall += 1;
    p.onUsage?.({
      inputTokens: 6000,
      outputTokens: 800,
      totalTokens: 6800,
      cachedInputTokens: layoutCall > 1 ? 4800 : 0,
    });
    return `<section data-layout="${p.layout.id}">L${p.slideIndex + 1}</section>`;
  };

  let batchOutput: Record<string, unknown> | undefined;
  let round = 0;
  const reply = await runStudioAgent({
    engine: 'builtin',
    host,
    mode: 'chat',
    userPrompt: '批量生成 2 个版式',
    signal: ac.signal,
    onTurnUpdate: () => {},
    turnRunner: async (_sys, msgs) => {
      round += 1;
      if (round === 1) {
        return {
          text: '',
          thinking: '',
          toolCalls: [
            {
              id: 'b1',
              name: 'generate_template_layouts_batch',
              args: {
                layouts: [
                  { id: 'cover', name: '封面', usage: '封面', capacity: '简短', structureNotes: '居中' },
                  { id: 'closing', name: '尾页', usage: '尾页', capacity: '简短', structureNotes: '居中' },
                ],
              },
            },
          ],
          usage: { inputTokens: 5000, outputTokens: 100, totalTokens: 5100 },
        };
      }
      if (round === 2) {
        const prevTool = msgs[msgs.length - 1];
        if (prevTool.role === 'tool') batchOutput = prevTool.results[0].output;
        return {
          text: '',
          thinking: '',
          toolCalls: [{ id: 'c1', name: 'check_deck_layout', args: {} }],
          usage: { inputTokens: 5500, outputTokens: 50, totalTokens: 5550, cachedInputTokens: 4500 },
        };
      }
      return {
        text: '模板版式已完成。',
        thinking: '',
        toolCalls: [],
        usage: { inputTokens: 5800, outputTokens: 80, totalTokens: 5880, cachedInputTokens: 5200 },
      };
    },
  });

  // Template staticPrefix & systemPrompt stay 100% byte-identical after slides are generated!
  const sysAfter = buildAgentSystemPrompt({
    host: makeMockHost(project),
    mode: 'chat',
    activeSlideIndex: 1,
    userPrompt: '微调尾页',
    signal: ac.signal,
    onTurnUpdate: () => {},
  });
  const ctxAfter = buildInitialUserContextParts({
    host: makeMockHost(project),
    mode: 'chat',
    activeSlideIndex: 1,
    userPrompt: '微调尾页',
    signal: ac.signal,
    onTurnUpdate: () => {},
  });
  assert.equal(sysBefore, sysAfter);
  assert.equal(ctxBefore.staticPrefix, ctxAfter.staticPrefix);

  assert.deepEqual(batchOutput?.subcallUsage, {
    inputTokens: 12000,
    outputTokens: 1600,
    totalTokens: 13600,
    cachedInputTokens: 4800,
  });
  const batchStep = reply.steps?.find((s) => s.kind === 'tool' && s.toolName === 'generate_template_layouts_batch');
  assert.ok(batchStep && batchStep.kind === 'tool' && batchStep.detail?.includes('缓存 40%'));
  assert.deepEqual(reply.usage, {
    inputTokens: 28300,
    outputTokens: 1830,
    totalTokens: 30130,
    cachedInputTokens: 14500,
  });
});

test('template follow-up preserves prefix below wire budget and trims to latest current-page preview above it', async () => {
  const project = makeProject({ kind: 'template', slides: [
    { id: 'cover', chapter: '', layoutId: 'cover', title: '首页', conclusion: '', status: 'done', sectionHtml: '<section/>', budgetSec: 10 },
  ] });
  const host = makeMockHost(project);
  const options = {
    engine: 'builtin' as const, mode: 'chat' as const, host, activeSlideIndex: 0,
    userPrompt: '检查首页', signal: new AbortController().signal, onTurnUpdate: () => {},
  };
  host.inspectDesignSource = async () => ({
    output: { sourceId: 'source', pageNumber: 1, textExcerpt: '原始标题' },
    image: { mimeType: 'image/jpeg', data: 'A'.repeat(180000) },
  });
  const calls = [
    { id: 'source', name: 'inspect_design_source', args: { sourceId: 'source', pageNumber: 1 } },
    ...['old', 'new'].map(id => ({ id, name: 'view_slide_screenshot', args: { slideNumber: 1 } })),
  ];

  // 1. Light Turn 1 (~540 KB < 1.5 MB wire budget & below soft watermark): Turn 2 keeps Turn 1 untouched for 100% KV-cache reuse!
  invalidateStudioAgentSession(project.id);
  host.captureSlideScreenshot = async () => ({
    width: 1280, height: 720, mimeType: 'image/jpeg', slideLabel: '首页',
    base64Jpeg: 'B'.repeat(180000),
  });
  await runStudioAgent({ ...options, turnRunner: async (_sys, msgs) => {
    const last = msgs.at(-1);
    if (last?.role !== 'tool') return { text: '', thinking: '', toolCalls: calls };
    return { text: '已检查', thinking: '', toolCalls: [] };
  } });
  let keptUntouched = false;
  await runStudioAgent({ ...options, userPrompt: '微调标题字号', turnRunner: async (_sys, msgs) => {
    const results = msgs.flatMap(m => m.role === 'tool' ? m.results : []);
    assert.deepEqual(results.filter(r => r.image).map(r => r.callId), ['source', 'old', 'new']);
    assert.equal(results[0].output.screenshotCompacted, undefined);
    keptUntouched = true;
    return { text: '已微调', thinking: '', toolCalls: [] };
  } });
  assert.ok(keptUntouched);

  // 2. Heavy Turn 1 exceeding wire budget: trims older images and retains at most one valid current-page preview <= 256 KB.
  for (const scenario of ['current', 'oversize', 'revised']) {
    invalidateStudioAgentSession(project.id);
    let shots = 0;
    host.captureSlideScreenshot = async () => ({
      width: 1280, height: 720, mimeType: 'image/jpeg', slideLabel: '首页',
      base64Jpeg: (++shots === 1 ? 'B' : 'C').repeat(shots === 2 && scenario === 'oversize' ? 300000 : 180000),
    });
    await runStudioAgent({ ...options, turnRunner: async (_sys, msgs) => {
      const last = msgs.at(-1);
      if (last?.role !== 'tool') return { text: '', thinking: '', toolCalls: calls };
      assert.equal(last.results.filter(r => r.image).length, 3);
      return { text: '已检查', thinking: '', toolCalls: [] };
    } });
    if (scenario === 'revised') project.deckVersion++;
    let resumed = false;
    await runStudioAgent({
      ...options,
      userPrompt: '只改首页标题',
      templateFollowupImageWireBudgetChars: 400_000,
      turnRunner: async (_sys, msgs) => {
        const results = msgs.flatMap(m => m.role === 'tool' ? m.results : []);
        assert.deepEqual(results.map(r => r.callId), ['source', 'old', 'new']);
        assert.deepEqual(results.filter(r => r.image).map(r => r.callId), scenario === 'current' ? ['new'] : []);
        assert.equal(results[0].output.textExcerpt, '原始标题');
        assert.equal(results[0].output.screenshotCompacted, true);
        resumed = true;
        return { text: '完成', thinking: '', toolCalls: [] };
      },
    });
    assert.ok(resumed);
  }
});

test('Context Governance: model-aware two-tier budgets and turn-boundary clean workspace reset preserve staticPrefix & user intent', async () => {
  // 1. Model-aware two-tier budgets (1M-class default vs conservative 128k/local tier)
  const geminiBudget = resolveBuiltinContextBudgets('gemini', 'https://generativelanguage.googleapis.com', 'gemini-4-neon');
  assert.equal(geminiBudget.softCompactChars, LONG_CONTEXT_COMPACT_TRIGGER_CHARS);
  assert.equal(geminiBudget.softCompactChars, 400_000);
  assert.equal(geminiBudget.hardResetChars, 600_000);
  assert.equal(geminiBudget.softCompactTokens, 250_000);
  assert.equal(geminiBudget.hardResetTokens, 400_000);

  const claudeBudget = resolveBuiltinContextBudgets('openai', 'https://api.anthropic.com/v1', 'claude-sonnet-4');
  assert.equal(claudeBudget.softCompactChars, LONG_CONTEXT_COMPACT_TRIGGER_CHARS);
  assert.equal(claudeBudget.hardResetTokens, 400_000);

  const gpt5Budget = resolveBuiltinContextBudgets('openai', 'https://api.openai.com/v1', 'gpt-5');
  assert.equal(gpt5Budget.softCompactChars, LONG_CONTEXT_COMPACT_TRIGGER_CHARS);

  const deepseekBudget = resolveBuiltinContextBudgets('openai', 'https://api.deepseek.com/v1', 'deepseek-chat');
  assert.equal(deepseekBudget.softCompactChars, DEFAULT_COMPACT_TRIGGER_CHARS);
  assert.equal(deepseekBudget.hardResetChars, 180_000);
  assert.equal(deepseekBudget.hardResetTokens, 105_000);

  const localOllamaBudget = resolveBuiltinContextBudgets('openai', 'http://127.0.0.1:11434/v1', 'qwen3:32b');
  assert.equal(localOllamaBudget.softCompactChars, DEFAULT_COMPACT_TRIGGER_CHARS);
  assert.equal(localOllamaBudget.hardResetTokens, 105_000);

  // 2. Turn-boundary Level-2 Clean Workspace Reset when non-foldable history exceeds hardResetChars
  invalidateStudioAgentSession();
  const longPreference = '请全程坚持瑞士网格极简风格，不要任何装饰图标或渐变背景，字号全部保持在24px以上。'.repeat(6); // ~240 chars > 180, < 400
  const project = makeProject({
    id: 'hard-reset-proj',
    phase: 'ready',
    messages: [
      { id: 'u1', role: 'user', text: longPreference, createdAt: '2026-11-30T07:00:00.000Z' },
      { id: 'a1', role: 'assistant', text: '已按要求生成全部页面。'.repeat(20), createdAt: '2026-11-30T07:01:00.000Z' },
      { id: 'u2', role: 'user', text: '继续精修', createdAt: '2026-11-30T07:02:00.000Z' },
    ],
  });
  const host = makeMockHost(project);

  // Turn 1 accumulates a bulky assistant reply exceeding compactTriggerChars * 1.5 (hardResetChars = 1500)
  await runStudioAgent({
    engine: 'builtin',
    host,
    mode: 'chat',
    userPrompt: '第一轮',
    compactTriggerChars: 1000,
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
    turnRunner: async () => ({
      text: '大段无法通过折叠工具消除的纯文本历史。'.repeat(120),
      thinking: '',
      toolCalls: [],
      usage: { inputTokens: 2000, outputTokens: 500, totalTokens: 2500 },
    }),
  });

  // Turn 2 hits hardResetChars at turn boundary -> cleanly resets to fresh 1-message context preserving staticPrefix & user intent!
  let turn2Msgs: AgentMessage[] = [];
  await runStudioAgent({
    engine: 'builtin',
    host,
    mode: 'chat',
    userPrompt: '继续精修',
    compactTriggerChars: 1000,
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
    turnRunner: async (_sys, msgs) => {
      turn2Msgs = msgs.map((m) => ({ ...m }));
      return { text: '好的，已精修。', thinking: '', toolCalls: [] };
    },
  });

  assert.equal(turn2Msgs.length, 1);
  assert.equal(turn2Msgs[0].role, 'user');
  if (turn2Msgs[0].role === 'user') {
    assert.ok(turn2Msgs[0].staticPrefix?.includes('已挂载参考文档全文'));
    assert.ok(turn2Msgs[0].dynamicSuffix?.includes(longPreference));
  }

  // 3. Turn-boundary Level-2 Clean Reset triggered by real promptTokenCount >= hardResetTokens
  invalidateStudioAgentSession('hard-reset-proj');
  await runStudioAgent({
    engine: 'builtin',
    host,
    mode: 'chat',
    userPrompt: '高 token 轮次',
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
    turnRunner: async () => ({
      text: '已完成。',
      thinking: '',
      toolCalls: [],
      // Report > 400k real inputTokens (above both compact 105k and 1M-class 400k hard ceiling!)
      usage: { inputTokens: 420_000, outputTokens: 200, totalTokens: 420_200 },
    }),
  });

  let turn2TokenResetMsgs: AgentMessage[] = [];
  await runStudioAgent({
    engine: 'builtin',
    host,
    mode: 'chat',
    userPrompt: '下一轮精修',
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
    turnRunner: async (_sys, msgs) => {
      turn2TokenResetMsgs = msgs.map((m) => ({ ...m }));
      return { text: '已重置并完成。', thinking: '', toolCalls: [] };
    },
  });
  assert.equal(turn2TokenResetMsgs.length, 1);
});

test('Deck Cache Optimization: standard page shell lives in staticPrefix, and style-switch / card-rewrite share byte-identical staticPrefix', () => {
  const outline: StudioOutline = {
    projectName: '课堂速记笔记系统',
    brandName: '拾光书屋',
    audience: '学校技术部主任',
    positioning: '教学辅助增强而非替换',
    coreBase: '专科校园语音与结构化大模型',
    boundaries: ['人工审核确认入库', '全链路审计留痕'],
    styleId: 'azure-white',
    talkSec: 600,
    qaSec: 180,
    slides: [
      {
        id: 's1',
        chapter: '核心痛点',
        title: '课堂文书耗时挤占教学时间',
        layoutId: 'auto',
        conclusion: '教师 40% 时间花在录入',
        pointsMarkdown: '- 录入繁琐\n- 质控滞后',
        visualBrief: '双栏痛点对比',
        speakerIntent: '强调课堂负荷',
        budgetSec: 50,
      },
      {
        id: 's2',
        chapter: '系统架构',
        title: '端到端速记与校内 LMS 无感集成',
        layoutId: 'auto',
        conclusion: '分阶段接入现有 LMS',
        pointsMarkdown: '- 拾音转写\n- 结构化提取\n- 一键回写',
        visualBrief: '三步横向链路',
        speakerIntent: '讲清安全部署',
        budgetSec: 80,
      },
    ],
  };

  const brief: DeckBrief = {
    background: '示范学校技术部评审',
    notes: '重点强调分阶段与等保合规',
    files: [{ name: '产品白皮书.md', chars: 1500, text: '课堂速记支持本地化部署与全链路留痕。'.repeat(60) }],
  };

  // 1. buildSlidePromptParts keeps parameterized standard shell inside staticPrefix (not duplicated in dynamicSuffix)
  const sp1 = buildSlidePromptParts({ outline, slideIndex: 0, slideSpec: outline.slides[0], brief, tone: 'executive', speakerNotes: '', speechRate: 220 });
  const sp2 = buildSlidePromptParts({ outline, slideIndex: 1, slideSpec: outline.slides[1], brief, tone: 'executive', speakerNotes: '', speechRate: 220 });
  assert.equal(sp1.staticPrefix, sp2.staticPrefix);
  assert.ok(sp1.staticPrefix.includes('<!-- CONTENT_AREA -->'));
  assert.ok(sp1.staticPrefix.includes('{{PAGE_NUM}}'));
  assert.equal(sp1.dynamicSuffix.includes('<!-- CONTENT_AREA -->\n  </div>'), false);
  assert.equal(sp2.dynamicSuffix.includes('<section '), false);

  // 2. adaptSlideToLayout shares styleMd + parameterized shell in staticPrefix across slides switching style
  const ap1 = buildAdaptSlidePromptParts({
    targetStyleId: 'navy-red-paper',
    targetLayoutId: 'auto',
    slideIndex: 0,
    totalSlides: 2,
    slideTitle: outline.slides[0].title,
    brandName: outline.brandName,
    projectName: outline.projectName,
    sourceSectionHtml: '<section><h2>课堂文书耗时</h2><p>教师录入负担重</p></section>',
  });
  const ap2 = buildAdaptSlidePromptParts({
    targetStyleId: 'navy-red-paper',
    targetLayoutId: 'auto',
    slideIndex: 1,
    totalSlides: 2,
    slideTitle: outline.slides[1].title,
    brandName: outline.brandName,
    projectName: outline.projectName,
    sourceSectionHtml: '<section><h2>系统架构</h2><p>三步分阶段回写 LMS</p></section>',
  });
  assert.equal(ap1.staticPrefix, ap2.staticPrefix);
  assert.ok(ap1.staticPrefix.includes('navy-red-paper'));
  assert.ok(ap1.staticPrefix.includes('<!-- CONTENT_AREA -->'));
  assert.ok(ap1.dynamicSuffix.includes('课堂文书耗时'));
  assert.ok(ap2.dynamicSuffix.includes('三步分阶段回写 LMS'));

  // 3. rewriteStudioSlideCards shares outline + wikiStanceBlock + shared brief in staticPrefix across slides
  const cp1 = buildSlideCardsRewritePromptParts({
    outline,
    slideIndex: 0,
    totalSlides: 2,
    slideTitle: outline.slides[0].title,
    sectionHtml: '<section><h2>课堂文书耗时</h2></section>',
    nextSlideTitle: outline.slides[1].title,
    budgetSec: 45,
    action: 'shorten',
    brief,
    wikiStanceBlock: '## 知识库稳定口径\n- 严禁夸大 AI 替代教师评估',
    wikiRecalledBlock: '## 第1页检索记忆\n- 课堂日均 80 人次',
    tone: 'executive',
    speakerNotes: '',
    speechRate: 220,
  });
  const cp2 = buildSlideCardsRewritePromptParts({
    outline,
    slideIndex: 1,
    totalSlides: 2,
    slideTitle: outline.slides[1].title,
    sectionHtml: '<section><h2>系统架构</h2></section>',
    budgetSec: 90,
    action: 'expand',
    brief,
    wikiStanceBlock: '## 知识库稳定口径\n- 严禁夸大 AI 替代教师评估',
    wikiRecalledBlock: '## 第2页检索记忆\n- 支持 HL7/FHIR 接口',
    tone: 'executive',
    speakerNotes: '',
    speechRate: 220,
  });
  assert.equal(cp1.staticPrefix, cp2.staticPrefix);
  assert.ok(cp1.staticPrefix.includes('严禁夸大 AI 替代教师评估'));
  assert.ok(cp1.staticPrefix.includes('产品白皮书.md'));
  assert.ok(cp1.dynamicSuffix.includes('课堂日均 80 人次'));
  assert.ok(cp2.dynamicSuffix.includes('支持 HL7/FHIR 接口'));
});

test('Deck Cache Optimization: generate_slides_batch distinguishes zero cache hits (缓存 0%) from missing telemetry', async () => {
  const prevTestRoot = process.env.STUDIO_TEST_ROOT;
  const tmpStudioRoot = await mkdtemp(path.join(os.tmpdir(), 'aside-deck-batch-cache-'));
  process.env.STUDIO_TEST_ROOT = tmpStudioRoot;
  invalidateStudioAgentSession();

  try {
    const outline: StudioOutline = {
      projectName: '评估测试方案',
      brandName: '测试组',
      audience: '评委',
      positioning: '精准',
      coreBase: '底座',
      boundaries: [],
      styleId: 'azure-white',
      talkSec: 120,
      qaSec: 0,
      slides: [0, 1].map((i) => ({
        id: `s${i + 1}`,
        chapter: `章${i + 1}`,
        title: `页${i + 1}`,
        layoutId: 'auto',
        conclusion: `结论${i + 1}`,
        pointsMarkdown: `- 点${i + 1}`,
        visualBrief: '简洁',
        speakerIntent: '简述',
        budgetSec: 40,
      })),
    };

    for (const scenario of ['zero', 'missing'] as const) {
      const project = makeProject({ id: `diag-${scenario}`, phase: 'outline', outline });
      const host = makeMockHost(project);
      host.generateSingleSlideFromSpec = async (p) => {
        p.onUsage?.({
          inputTokens: 5000,
          outputTokens: 400,
          totalTokens: 5400,
          ...(scenario === 'zero' ? { cachedInputTokens: 0 } : {}),
        });
        return {
          sectionHtml: `<section>P${p.slideIndex + 1}</section>`,
          cards: {
            guidance: { headline: 'h', flow: ['f'], keyFacts: [], transition: 't' },
            verbatim: { script: 's', forSec: 40, forChars: 160 },
          },
        };
      };

      let round = 0;
      const reply = await runStudioAgent({
        engine: 'builtin',
        host,
        mode: 'build-deck',
        disableSessionReuse: true,
        userPrompt: '生成 2 页',
        signal: new AbortController().signal,
        onTurnUpdate: () => {},
        turnRunner: async () => {
          round += 1;
          if (round === 1) return { text: '', thinking: '', toolCalls: [{ id: 'b1', name: 'generate_slides_batch', args: {} }] };
          if (round === 2) return { text: '', thinking: '', toolCalls: [{ id: 'c1', name: 'check_deck_layout', args: {} }] };
          return { text: '完成。', thinking: '', toolCalls: [] };
        },
      });
      const step = reply.steps?.find((s) => s.kind === 'tool' && s.toolName === 'generate_slides_batch');
      assert.ok(step && step.kind === 'tool');
      assert.ok(
        step.detail?.includes(scenario === 'zero' ? '缓存 0%' : '缓存数据不完整'),
        `Expected ${scenario} detail, got: ${step.detail}`,
      );
    }
  } finally {
    if (prevTestRoot === undefined) delete process.env.STUDIO_TEST_ROOT;
    else process.env.STUDIO_TEST_ROOT = prevTestRoot;
    await rm(tmpStudioRoot, { recursive: true, force: true });
  }
});

test('Gemini Batch JSON Fix: folds staticPrefix into systemInstruction inline, streams via SSE, memoizes 400 schema-cache rejection, and caps check_deck_layout problems', async () => {
  resetGeminiExplicitCacheForTest();
  resetGeminiJsonCacheCapsForTest();

  // 1. Inline request body folds staticPrefix into systemInstruction (separated cleanly from per-slide contents)
  const inlineBody = JSON.parse(
    buildGeminiJsonRequestBody(
      '系统指令',
      [{ text: '大段共享样式与参考资料前缀' }, { text: '第 2 页动态内容' }],
      { type: 'OBJECT', properties: { sectionHtml: { type: 'STRING' } } },
      undefined,
      null,
    ),
  ) as {
    systemInstruction: { parts: Array<{ text: string }> };
    contents: Array<{ role: string; parts: Array<{ text: string }> }>;
  };
  assert.ok(inlineBody.systemInstruction.parts[0].text.includes('系统指令'));
  assert.ok(inlineBody.systemInstruction.parts[0].text.includes('大段共享样式与参考资料前缀'));
  assert.deepEqual(inlineBody.contents, [{ role: 'user', parts: [{ text: '第 2 页动态内容' }] }]);

  // 1b. Tool-JSON request body strips propertyOrdering, omits responseSchema/toolConfig, and folds staticPrefix into systemInstruction
  const sanitized = sanitizeGeminiToolSchema({
    type: 'OBJECT',
    properties: { sectionHtml: { type: 'STRING' } },
    required: ['sectionHtml'],
    propertyOrdering: ['sectionHtml'],
  });
  assert.equal('propertyOrdering' in sanitized, false);
  const toolReq = JSON.parse(
    buildGeminiToolJsonRequestBody(
      '系统指令',
      [{ text: '共享模板规范' }, { text: '第 2 页' }],
      { type: 'OBJECT', properties: { sectionHtml: { type: 'STRING' } }, required: ['sectionHtml'], propertyOrdering: ['sectionHtml'] },
    ).body,
  ) as {
    systemInstruction: { parts: Array<{ text: string }> };
    tools: Array<{ functionDeclarations: Array<{ name: string; parameters: Record<string, unknown> }> }>;
    generationConfig: Record<string, unknown>;
  };
  assert.equal(toolReq.tools[0].functionDeclarations[0].name, 'submit_result');
  assert.equal('responseSchema' in toolReq.generationConfig, false);
  assert.equal('responseMimeType' in toolReq.generationConfig, false);
  assert.ok(toolReq.systemInstruction.parts[0].text.includes('共享模板规范'));

  // 2. End-to-end HTTP test: batch JSON uses llm-agent-isomorphic tool-JSON mode (NO responseSchema!),
  //    memoizes 400 cachedContent rejection, hits implicit cache on Slide 1, and falls back to responseSchema if unstructured.
  let cacheCreateCalls = 0;
  let forceUnstructuredOnce = false;
  const streamBodies: Array<Record<string, unknown>> = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;

    if (req.url === '/v1beta/cachedContents') {
      cacheCreateCalls += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          name: `cachedContents/json-${cacheCreateCalls}`,
          expireTime: new Date(Date.now() + 1800_000).toISOString(),
        }),
      );
      return;
    }

    assert.ok(req.url?.includes(':streamGenerateContent?alt=sse'), `Expected SSE endpoint, got ${req.url}`);
    streamBodies.push(parsed);
    if ('cachedContent' in parsed) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'cachedContent rejected on preview model' } }));
      return;
    }

    const genCfg = (parsed.generationConfig ?? {}) as Record<string, unknown>;
    const isToolMode = Array.isArray(parsed.tools) && !('responseSchema' in genCfg);
    const isSecondInlineToolCall =
      streamBodies.filter((b) => !('cachedContent' in b) && Array.isArray(b.tools)).length >= 2;

    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (isToolMode && forceUnstructuredOnce) {
      forceUnstructuredOnce = false;
      res.write(
        `data: ${JSON.stringify({
          candidates: [{ content: { parts: [{ text: '这是一段未调用工具的纯文本回复' }] } }],
          usageMetadata: { promptTokenCount: 12000, candidatesTokenCount: 20, totalTokenCount: 12020 },
        })}\n\n`,
      );
    } else if (isToolMode) {
      res.write(
        `data: ${JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  { thought: true, text: '先构思版面结构' },
                  { functionCall: { name: 'submit_result', args: { sectionHtml: '<section>tool-ok</section>' } } },
                ],
              },
            },
          ],
          usageMetadata: {
            promptTokenCount: 12000,
            ...(isSecondInlineToolCall ? { cachedContentTokenCount: 10500 } : {}),
            candidatesTokenCount: 50,
            totalTokenCount: 12050,
          },
        })}\n\n`,
      );
    } else {
      res.write(
        `data: ${JSON.stringify({
          candidates: [{ content: { parts: [{ text: '{"sectionHtml":"<section>schema-fallback</section>"}' }] } }],
          usageMetadata: { promptTokenCount: 12000, candidatesTokenCount: 50, totalTokenCount: 12050 },
        })}\n\n`,
      );
    }
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const usages: Array<{ inputTokens: number; cachedInputTokens?: number }> = [];

  try {
    const sharedPrefix = '共享样式规范与资料全文。'.repeat(50);
    const schema = { type: 'OBJECT', properties: { sectionHtml: { type: 'STRING' } }, required: ['sectionHtml'] };

    // Slide 0: tries explicit cache -> 400 -> memoizes schemaCacheUnsupported -> succeeds via tool-JSON SSE with 0 cached
    const r0 = await generateGeminiJson<{ sectionHtml: string }>(
      'gemini-4-neon',
      '系统提示词',
      [{ text: sharedPrefix }, { text: '第 1 页' }],
      schema,
      {
        apiKey: 'k',
        baseUrl,
        minChars: 100,
        fetchImpl: globalThis.fetch,
        onUsage: (u) => usages.push({ inputTokens: u.inputTokens, cachedInputTokens: u.cachedInputTokens }),
      },
    );
    assert.equal(r0.sectionHtml, '<section>tool-ok</section>');
    assert.equal(cacheCreateCalls, 1);

    // Slide 1: skips doomed cachedContents -> goes straight to tool-JSON SSE with identical systemInstruction + tools -> hits implicit cache!
    const r1 = await generateGeminiJson<{ sectionHtml: string }>(
      'gemini-4-neon',
      '系统提示词',
      [{ text: sharedPrefix }, { text: '第 2 页' }],
      schema,
      {
        apiKey: 'k',
        baseUrl,
        minChars: 100,
        fetchImpl: globalThis.fetch,
        onUsage: (u) => usages.push({ inputTokens: u.inputTokens, cachedInputTokens: u.cachedInputTokens }),
      },
    );
    assert.equal(r1.sectionHtml, '<section>tool-ok</section>');
    assert.equal(cacheCreateCalls, 1);
    assert.deepEqual(usages, [
      { inputTokens: 12000, cachedInputTokens: 0 },
      { inputTokens: 12000, cachedInputTokens: 10500 },
    ]);

    const inlineReq0 = streamBodies[1] as { systemInstruction: { parts: Array<{ text: string }> }; tools?: unknown[] };
    const inlineReq1 = streamBodies[2] as { systemInstruction: { parts: Array<{ text: string }> }; tools?: unknown[] };
    assert.equal(inlineReq0.systemInstruction.parts[0].text, inlineReq1.systemInstruction.parts[0].text);
    assert.ok(Array.isArray(inlineReq0.tools) && Array.isArray(inlineReq1.tools));

    // Slide 2: if tool-JSON mode returns unstructured prose, automatically falls back to responseSchema and succeeds!
    forceUnstructuredOnce = true;
    const r2 = await generateGeminiJson<{ sectionHtml: string }>(
      'gemini-4-neon',
      '系统提示词',
      [{ text: sharedPrefix }, { text: '第 3 页' }],
      schema,
      { apiKey: 'k', baseUrl, minChars: 100, fetchImpl: globalThis.fetch },
    );
    assert.equal(r2.sectionHtml, '<section>schema-fallback</section>');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  // 3. check_deck_layout caps massive cascading issues (e.g. 383 problems on 1 broken slide) to <= 5/slide & <= 30 total
  const project = makeProject({
    id: 'cap-check-proj',
    phase: 'ready',
    slides: [
      { id: 's1', layoutId: 'auto', chapter: '章1', title: '问题页', conclusion: '', status: 'done', sectionHtml: '<section/>', budgetSec: 40 },
      { id: 's2', layoutId: 'auto', chapter: '章2', title: '次问题页', conclusion: '', status: 'done', sectionHtml: '<section/>', budgetSec: 40 },
    ],
  });
  const host = makeMockHost(project);
  host.inspectDeck = async () => ({
    report: {
      ok: false,
      total: 2,
      problems: [
        ...Array.from({ length: 380 }, (_, i) => ({ slide: 1, label: '01', why: '文字溢出卡片', text: `溢出文本 ${i}` })),
        ...Array.from({ length: 3 }, (_, i) => ({ slide: 2, label: '02', why: '标题孤字', text: `孤字 ${i}` })),
      ],
      residue: [],
      warnings: [],
      checkedAt: '2026-11-30T08:00:00.000Z',
    },
    slotSizes: {},
  });

  let checkOutput: Record<string, unknown> | undefined;
  let round = 0;
  await runStudioAgent({
    engine: 'builtin',
    host,
    mode: 'chat',
    disableSessionReuse: true,
    userPrompt: '检查版面',
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
    turnRunner: async (_sys, msgs) => {
      round += 1;
      if (round === 1) {
        return { text: '', thinking: '', toolCalls: [{ id: 'chk', name: 'check_deck_layout', args: {} }] };
      }
      const last = msgs[msgs.length - 1];
      if (last.role === 'tool') checkOutput = last.results[0].output;
      return { text: '已定位异常页。', thinking: '', toolCalls: [] };
    },
  });

  assert.equal(checkOutput?.fatalCount, 383);
  assert.equal(checkOutput?.problemsTruncated, true);
  assert.equal(checkOutput?.totalProblems, 383);
  const probs = checkOutput?.problems as Array<{ slideNumber: number }>;
  assert.equal(probs.length, 8); // 5 capped from slide 1 + 3 from slide 2
  assert.deepEqual(checkOutput?.summaryBySlide, [
    { slideNumber: 1, slideTitle: '问题页', problemCount: 380, residueCount: 0 },
    { slideNumber: 2, slideTitle: '次问题页', problemCount: 3, residueCount: 0 },
  ]);
});

test('failed template replacement reports incurred usage and distinguishes zero hits from missing telemetry', async () => {
  const project = makeProject({
    kind: 'template',
    templateDraft: {
      name: '测试', vibe: '', suitableFor: '', accentColor: '#000', pageBg: '#fff', palette: [],
      dnaSummary: '', styleMd: '规则', shellHtml: '<section/>', sampleTextTokens: [], keepTextTokens: [],
    },
    slides: [{ id: 's1', chapter: '', layoutId: 'cover', title: '原稿', conclusion: '', status: 'done', sectionHtml: '<section>原稿</section>', budgetSec: 10 }],
  });
  const originalSlides = project.slides;
  const host = makeMockHost(project);
  for (const scenario of ['zero', 'partial', 'none']) {
    host.generateTemplateLayout = async ({ slideIndex, onUsage }) => {
      if (scenario !== 'none') onUsage?.({
        inputTokens: 100, outputTokens: 10, totalTokens: 110,
        ...(scenario === 'zero' || slideIndex === 0 ? { cachedInputTokens: 0 } : {}),
      });
      if (slideIndex === 1) throw new Error('版式生成失败');
      return '<section>新稿</section>';
    };
    let output: Record<string, unknown> | undefined;
    const reply = await runStudioAgent({
      engine: 'builtin', host, mode: 'chat', disableSessionReuse: true, userPrompt: '重新生成版式',
      signal: new AbortController().signal, onTurnUpdate: () => {},
      turnRunner: async (_sys, msgs) => {
        const last = msgs.at(-1);
        if (last?.role === 'tool') {
          output = last.results[0].output;
          return { text: '保留原稿', thinking: '', toolCalls: [] };
        }
        return { text: '', thinking: '', toolCalls: [{ id: 'batch', name: 'generate_template_layouts_batch',
          args: { layouts: [{ id: 'cover', name: '封面' }, { id: 'closing', name: '尾页' }] },
        }] };
      },
    });
    assert.equal(project.slides, originalSlides);
    assert.equal(output?.ok, false);
    const summary = scenario === 'none' ? undefined : {
      inputTokens: 200, outputTokens: 20, totalTokens: 220, ...(scenario === 'zero' ? { cachedInputTokens: 0 } : {}),
    };
    assert.deepEqual(output?.subcallUsage, summary);
    const step = reply.steps?.find(s => s.kind === 'tool' && s.toolName === 'generate_template_layouts_batch');
    assert.ok(step?.kind === 'tool' && step.status === 'error');
    assert.ok(step.detail?.includes(scenario === 'zero' ? '缓存 0%' : scenario === 'partial' ? '缓存数据不完整' : '用量未报告'));
  }
});

test('Gemini tool-JSON validates declared field types and nested required keys before accepting, falling back to responseSchema on mismatch', async () => {
  const slideSchema = {
    type: 'OBJECT',
    properties: {
      sectionHtml: { type: 'STRING' },
      meta: {
        type: 'OBJECT',
        properties: {
          title: { type: 'STRING' },
          tags: { type: 'ARRAY', items: { type: 'STRING' } },
        },
        required: ['title'],
      },
    },
    required: ['sectionHtml'],
  };

  // Direct schema validator checks
  assert.equal(matchesGeminiSchema({ sectionHtml: 123 }, slideSchema), false);
  assert.equal(matchesGeminiSchema({ sectionHtml: '<section/>', meta: {} }, slideSchema), false);
  assert.equal(matchesGeminiSchema({ sectionHtml: '<section/>', meta: { title: 'ok', tags: [1] } }, slideSchema), false);
  assert.equal(matchesGeminiSchema({ sectionHtml: '<section/>', meta: { title: 'ok', tags: ['a'] } }, slideSchema), true);

  // End-to-end: tool-JSON emits wrong type {"sectionHtml": 123} -> MUST fall back to responseSchema
  resetGeminiJsonCacheCapsForTest();
  resetGeminiExplicitCacheForTest();
  const seenBodies: Array<Record<string, unknown>> = [];
  const sseBody = (payload: unknown) =>
    new Response(`data: ${JSON.stringify(payload)}\n\n`, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    });

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    if (url.includes('/cachedContents')) {
      return new Response(JSON.stringify({ error: { message: 'cache disabled in test' } }), { status: 400 });
    }
    seenBodies.push(body);
    if (seenBodies.length === 1) {
      // Tool-JSON path returns wrong field type (number instead of STRING)
      return sseBody({
        candidates: [{ content: { parts: [{ functionCall: { name: 'submit_result', args: { sectionHtml: 123 } } }] } }],
      });
    }
    // Second call must be responseSchema fallback returning valid string sectionHtml
    return sseBody({
      candidates: [{ content: { parts: [{ text: JSON.stringify({ sectionHtml: '<section>valid</section>' }) }] } }],
    });
  };

  const out = await generateGeminiJson<{ sectionHtml: string }>(
    'gemini-4-neon',
    'System prompt',
    [{ text: 'Static prefix '.repeat(40) }, { text: 'Dynamic slide prompt' }],
    slideSchema,
    { apiKey: 'test-key', baseUrl: 'https://mock.gemini.test', fetchImpl: mockFetch, minChars: 999_999 },
  );

  assert.equal(seenBodies.length, 2);
  assert.ok(Array.isArray(seenBodies[0].tools), 'first attempt should use tool-JSON path');
  assert.ok(
    (seenBodies[1].generationConfig as Record<string, unknown>)?.responseSchema,
    'second attempt should fall back to responseSchema after type validation failure',
  );
  assert.equal(out.sectionHtml, '<section>valid</section>');
});

test('Gemini explicit cache is NOT globally disabled after a request-level 400 (bad schema), and recovers on the next valid call', async () => {
  resetGeminiJsonCacheCapsForTest();
  resetGeminiExplicitCacheForTest();

  let cacheCreateCalls = 0;
  let streamCallsWithCache = 0;
  let batch = 1;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    if (url.includes('/cachedContents')) {
      cacheCreateCalls += 1;
      return new Response(JSON.stringify({ name: `cachedContents/test-${cacheCreateCalls}` }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (body.cachedContent) streamCallsWithCache += 1;
    if (batch === 1) {
      // Simulate request-level 400 due to an invalid schema on batch 1 (both cached and inline fail with 400)
      return new Response(JSON.stringify({ error: { message: 'Invalid JSON payload received: invalid schema field' } }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    // Batch 2 has a valid schema and succeeds with cachedContent!
    return new Response(
      `data: ${JSON.stringify({
        candidates: [{ content: { parts: [{ functionCall: { name: 'submit_result', args: { sectionHtml: '<section>ok</section>' } } }] } }],
      })}\n\n`,
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
    );
  };

  const validSchema = {
    type: 'OBJECT',
    properties: { sectionHtml: { type: 'STRING' } },
    required: ['sectionHtml'],
  };
  const prefix = 'S'.repeat(6000);

  // Batch 1 fails with schema 400
  await assert.rejects(
    generateGeminiJson(
      'gemini-4-neon',
      'System',
      [{ text: prefix }, { text: 'slide 1' }],
      validSchema,
      { apiKey: 'test-key', baseUrl: 'https://mock.gemini.test', fetchImpl: mockFetch, minChars: 100, cacheKey: 'batch-1' },
    ),
  );

  // Batch 2 uses a valid schema on the SAME model -> explicit cache must STILL be attempted and used!
  batch = 2;
  const beforeBatch2CacheCalls = streamCallsWithCache;
  const okRes = await generateGeminiJson<{ sectionHtml: string }>(
    'gemini-4-neon',
    'System',
    [{ text: prefix }, { text: 'slide 2' }],
    validSchema,
    { apiKey: 'test-key', baseUrl: 'https://mock.gemini.test', fetchImpl: mockFetch, minChars: 100, cacheKey: 'batch-2' },
  );

  assert.equal(okRes.sectionHtml, '<section>ok</section>');
  assert.ok(
    streamCallsWithCache > beforeBatch2CacheCalls,
    'second valid request must still send cachedContent after an earlier unrelated 400',
  );
});

test('template follow-up default 1.5M threshold preserves prefix below limit (including across deckVersion bump) and prunes above limit', async () => {
  const mkTemplateProject = (id: string) =>
    makeProject({
      id,
      kind: 'template',
      templateDraft: {
        name: '默认门槛测试', vibe: '简约', suitableFor: '', accentColor: '#111', pageBg: '#fff', palette: [],
        dnaSummary: '', styleMd: '规范', shellHtml: '<section/>', sampleTextTokens: [], keepTextTokens: [],
      },
      slides: [{ id: 's1', chapter: '', layoutId: 'cover', title: '封面', conclusion: '', status: 'done', sectionHtml: '<section/>', budgetSec: 10 }],
    });

  // Case A: Below default 1.5M wire budget (~200 KB total) -> preserves all images even after deckVersion++ to keep implicit KV cache intact
  {
    invalidateStudioAgentSession('tpl-default-below');
    const project = mkTemplateProject('tpl-default-below');
    const host = makeMockHost(project);
    const img100k = 'A'.repeat(100_000);
    host.inspectDesignSource = async () => ({
      output: { summary: '设计源', textExcerpt: '原文' },
      image: { mimeType: 'image/jpeg', data: img100k },
    });
    host.captureSlideScreenshot = async () => ({
      width: 1280, height: 720, mimeType: 'image/jpeg', slideLabel: '封面', base64Jpeg: img100k,
    });

    const baseOpts = { engine: 'builtin' as const, host, mode: 'chat' as const, signal: new AbortController().signal, onTurnUpdate: () => {} };
    let r = 0;
    await runStudioAgent({
      ...baseOpts,
      userPrompt: '看两张图',
      turnRunner: async () =>
        ++r === 1
          ? { text: '', thinking: '', toolCalls: [{ id: 'src', name: 'inspect_design_source', args: { sourceId: 's', pageNumber: 1 } }, { id: 'cap', name: 'view_slide_screenshot', args: { slideNumber: 1 } }] }
          : { text: '已看', thinking: '', toolCalls: [] },
    });
    // Revise deckVersion, then send follow-up WITHOUT overriding wire budget
    project.deckVersion += 1;
    let followupImages: string[] = [];
    await runStudioAgent({
      ...baseOpts,
      userPrompt: '微调标题',
      turnRunner: async (_sys, msgs) => {
        followupImages = msgs.flatMap((m) => (m.role === 'tool' ? m.results : [])).filter((res) => res.image).map((res) => res.callId);
        return { text: '完成', thinking: '', toolCalls: [] };
      },
    });
    assert.deepEqual(followupImages, ['src', 'cap']);
  }

  // Case B: Above default 1.5M wire budget (~1.9M total) -> triggers pruning; drops stale deckVersion screenshot
  {
    invalidateStudioAgentSession('tpl-default-above');
    const project = mkTemplateProject('tpl-default-above');
    const host = makeMockHost(project);
    const img900k = 'B'.repeat(900_000);
    const img120k = 'C'.repeat(120_000);
    host.inspectDesignSource = async () => ({
      output: { summary: '大设计源', textExcerpt: '原文' },
      image: { mimeType: 'image/jpeg', data: img900k },
    });
    let capCount = 0;
    host.captureSlideScreenshot = async () => ({
      width: 1280, height: 720, mimeType: 'image/jpeg', slideLabel: '封面', base64Jpeg: ++capCount === 1 ? img900k : img120k,
    });

    const baseOpts = { engine: 'builtin' as const, host, mode: 'chat' as const, signal: new AbortController().signal, onTurnUpdate: () => {} };
    let r = 0;
    await runStudioAgent({
      ...baseOpts,
      userPrompt: '看大图',
      turnRunner: async () =>
        ++r === 1
          ? {
              text: '',
              thinking: '',
              toolCalls: [
                { id: 'src', name: 'inspect_design_source', args: { sourceId: 's', pageNumber: 1 } },
                { id: 'old', name: 'view_slide_screenshot', args: { slideNumber: 1 } },
                { id: 'cur', name: 'view_slide_screenshot', args: { slideNumber: 1 } },
              ],
            }
          : { text: '已看', thinking: '', toolCalls: [] },
    });
    // Revise deckVersion -> above default 1.5M threshold, all stale images must be compacted
    project.deckVersion += 1;
    let followupImages: string[] = [];
    await runStudioAgent({
      ...baseOpts,
      userPrompt: '再微调',
      turnRunner: async (_sys, msgs) => {
        followupImages = msgs.flatMap((m) => (m.role === 'tool' ? m.results : [])).filter((res) => res.image).map((res) => res.callId);
        return { text: '完成', thinking: '', toolCalls: [] };
      },
    });
    assert.deepEqual(followupImages, []);
  }
});
