import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AgyJsonSession, AgyJsonSessionOptions } from './agy-cli';
import {
  generateDeckCardsCohesive,
  generateScript,
  generateSlideCards,
  runPool,
  type CardLlmConfig,
} from './card-generator';
import type { Deck, DeckSlide } from './types';

function makeDeck(slideCount: number): Deck {
  const slides: DeckSlide[] = Array.from({ length: slideCount }, (_, i) => ({
    index: i + 1,
    hidden: false,
    title: `第 ${i + 1} 页主题`,
    text: `第 ${i + 1} 页核心内容与业务数据指标说明。`,
    notes: '',
    status: 'pending',
  }));
  return {
    id: `deck-agy-${slideCount}`,
    name: 'Antigravity 会话复用测试.pptx',
    sourcePath: '/tmp/agy-test.pptx',
    model: 'antigravity-cli',
    updatedAt: '2026-01-10T00:00:00.000Z',
    slides,
  };
}

test('P1-14: generateDeckCardsCohesive reuses ONE withAgyJsonSession across multi-window chunks and falls back cleanly on disconnect', async () => {
  const deck = makeDeck(8);
  let sessionOpens = 0;
  let sessionCloses = 0;
  const sessionPrompts: string[] = [];
  let coldFallbacks = 0;

  const llmConfig: CardLlmConfig = {
    engine: 'antigravity-cli',
    model: 'gemini-4-carbon',
    agyModel: 'gemini-4-carbon',
    agyEffort: 'low',
    useCloudPdfUpload: false,
    vision: false,
    isScriptOverride: true,
    deps: {
      withAgyJsonSession: async <T>(
        _schema: Record<string, unknown>,
        opts: AgyJsonSessionOptions | undefined,
        run: (session: AgyJsonSession) => Promise<T>,
      ): Promise<T> => {
        sessionOpens += 1;
        assert.equal(opts?.model, 'gemini-4-carbon');
        assert.equal(opts?.effort, 'low');
        let alive = true;
        try {
          return await run({
            conversationId: `conv-cohesive-${sessionOpens}`,
            get alive() {
              return alive;
            },
            sendTurn: async <R>(prompt: string): Promise<R> => {
              sessionPrompts.push(prompt);
              const nums = [...prompt.matchAll(/slideNumber:\s*(\d+)/g)].map((m) => Number(m[1]));
              return {
                narrativeArc: '总分总递进主线',
                slides: nums.map((n) => ({
                  slideNumber: n,
                  guidance: {
                    headline: `第${n}页核心判断`,
                    flow: ['背景', '方案'],
                    keyFacts: [],
                    transition: '继续看下一页',
                  },
                  script: `这是第 ${n} 页通过持久化会话生成的自然口播逐字稿内容。`,
                })),
              } as R;
            },
            close: async () => {
              alive = false;
            },
          });
        } finally {
          sessionCloses += 1;
        }
      },
      generateJsonViaAgyCli: async () => {
        coldFallbacks += 1;
        throw new Error('should not fall back when session succeeds');
      },
    },
  };

  // Force 2 windows (maxSingleShot=4, windowSize=4) over 8 slides
  const res = await generateDeckCardsCohesive({
    deck,
    targetSlides: deck.slides,
    model: 'gemini-4-carbon',
    part: 'cards',
    getTarget: () => ({ sec: 30, chars: 100 }),
    maxSingleShot: 4,
    windowSize: 4,
    llmConfig,
  });

  assert.equal(res.cardsBySlideNumber.size, 8);
  assert.equal(res.missingSlides.length, 0);
  assert.equal(sessionOpens, 1, 'multi-window cohesive generation must open ONE persistent session');
  assert.equal(sessionCloses, 1, 'persistent session must close cleanly after completion');
  assert.equal(sessionPrompts.length, 2);
  assert.match(sessionPrompts[0], /## 演示文稿全局设定/, 'turn 1 sends full staticPrefix');
  assert.doesNotMatch(sessionPrompts[1], /## 演示文稿全局设定/, 'turn 2 omits staticPrefix to reuse KV cache');
  assert.equal(coldFallbacks, 0);

  // Verify cold fallback when persistent session disconnects mid-window
  let fallbackUsed = 0;
  const fallbackConfig: CardLlmConfig = {
    ...llmConfig,
    deps: {
      withAgyJsonSession: async <T>(
        _schema: Record<string, unknown>,
        _opts: AgyJsonSessionOptions | undefined,
        run: (session: AgyJsonSession) => Promise<T>,
      ): Promise<T> => {
        return run({
          conversationId: 'conv-flaky',
          alive: true,
          sendTurn: async () => {
            throw new Error('stream disconnected');
          },
          close: async () => {},
        });
      },
      generateJsonViaAgyCli: async <T>(_sys: string, user: string): Promise<T> => {
        fallbackUsed += 1;
        const nums = [...user.matchAll(/slideNumber:\s*(\d+)/g)].map((m) => Number(m[1]));
        return {
          narrativeArc: '回退主线',
          slides: nums.map((n) => ({
            slideNumber: n,
            guidance: { headline: `回退第${n}页`, flow: ['要点'], keyFacts: [], transition: '' },
            script: `冷启动回退生成的第 ${n} 页口播稿内容。`,
          })),
        } as T;
      },
    },
  };
  const fallbackDeck = makeDeck(2);
  const fallbackRes = await generateDeckCardsCohesive({
    deck: fallbackDeck,
    targetSlides: fallbackDeck.slides,
    model: 'gemini-4-carbon',
    part: 'cards',
    getTarget: () => null,
    llmConfig: fallbackConfig,
  });
  assert.equal(fallbackRes.cardsBySlideNumber.size, 2);
  assert.equal(fallbackUsed, 1);
});

test('P1-14: runPool (concurrency=1) reuses ONE withAgyJsonSession across multiple generateSlideCards calls while isolating fitLength', async () => {
  const deck = makeDeck(3);
  let sessionOpens = 0;
  let sessionClosed = false;
  const prompts: string[] = [];
  const isolatedFitPrompts: string[] = [];

  const llmConfig: CardLlmConfig = {
    engine: 'antigravity-cli',
    model: 'gemini-4-carbon',
    agyModel: 'gemini-4-carbon',
    agyEffort: 'low',
    useCloudPdfUpload: false,
    vision: false,
    isScriptOverride: true,
    deps: {
      withAgyJsonSession: async <T>(
        _schema: Record<string, unknown>,
        _opts: AgyJsonSessionOptions | undefined,
        run: (session: AgyJsonSession) => Promise<T>,
      ): Promise<T> => {
        sessionOpens += 1;
        let alive = true;
        try {
          return await run({
            conversationId: 'conv-pool-1',
            get alive() {
              return alive;
            },
            sendTurn: async <R>(prompt: string): Promise<R> => {
              prompts.push(prompt);
              // Slide 1 initial turn returns an intentionally too-short script to trigger isolated fitLength retry!
              if (prompts.length === 1) {
                return {
                  guidance: { headline: '第一页判断', flow: ['A', 'B'], keyFacts: ['96.4%'], transition: '下一页' },
                  verbatim: { script: '太短了。' },
                } as R;
              }
              return {
                guidance: { headline: '标准判断', flow: ['A', 'B'], keyFacts: ['96.4%'], transition: '下一页' },
                verbatim: {
                  script:
                    '这是一段字数贴合目标时长的标准真人口播逐字稿，清晰交代核心业务结论、关键数据支撑以及落地价值，确保听众一眼听懂重点。',
                },
              } as R;
            },
            close: async () => {
              alive = false;
            },
          });
        } finally {
          sessionClosed = true;
        }
      },
      generateJsonViaAgyCli: async <T>(_sys: string, user: string): Promise<T> => {
        isolatedFitPrompts.push(user);
        return {
          script:
            '这是独立单轮改写后的标准口播逐字稿，完整保留核心观点与关键指标，同时把字数精准贴合本页二十秒目标时长。',
        } as T;
      },
    },
  };

  const results: number[] = [];
  await runPool(deck.slides, 1, async (slide) => {
    const cards = await generateSlideCards(
      deck,
      slide,
      'gemini-4-carbon',
      '',
      { sec: 20, chars: 60 },
      undefined,
      undefined,
      undefined,
      llmConfig,
    );
    results.push(cards.verbatim.script.length);
  });

  assert.equal(results.length, 3);
  assert.equal(sessionOpens, 1, 'all 3 slides must reuse ONE persistent withAgyJsonSession');
  assert.equal(sessionClosed, true, 'runPool finally must close the persistent session before returning');
  // Slide 1 + Slide 2 + Slide 3 = 3 clean turns in the pooled session; Slide 1's fitLength ran isolated!
  assert.equal(prompts.length, 3);
  assert.equal(isolatedFitPrompts.length, 1, 'fitLength must run as an isolated single-turn call');
  assert.match(isolatedFitPrompts[0], /上一版口播稿/);
  assert.equal(
    prompts.some((p) => p.includes('保持上述 `guidance` 字段内容不变')),
    false,
    'pooled multi-slide session must never receive guidance-freezing fitLength instructions',
  );
  assert.match(prompts[0], /全文大纲/, 'turn 1 sends deck staticPrefix');
  assert.doesNotMatch(prompts[1], /全文大纲/, 'slide 2 omits staticPrefix to reuse KV cache');
  assert.doesNotMatch(prompts[2], /全文大纲/, 'slide 3 omits staticPrefix to reuse KV cache');
});

test('P1-14: standalone generateScript reuses ONE withAgyJsonSession across initial rewrite and immediate fitLength retry', async () => {
  const deck = makeDeck(2);
  const slide = deck.slides[0];
  let sessionOpens = 0;
  let sessionClosed = false;
  const turns: string[] = [];

  const llmConfig: CardLlmConfig = {
    engine: 'antigravity-cli',
    model: 'gemini-4-carbon',
    agyModel: 'gemini-4-carbon',
    useCloudPdfUpload: false,
    vision: false,
    isScriptOverride: true,
    deps: {
      withAgyJsonSession: async <T>(
        _schema: Record<string, unknown>,
        _opts: AgyJsonSessionOptions | undefined,
        run: (session: AgyJsonSession) => Promise<T>,
      ): Promise<T> => {
        sessionOpens += 1;
        let alive = true;
        try {
          return await run({
            conversationId: 'conv-script-fit',
            get alive() {
              return alive;
            },
            sendTurn: async <R>(prompt: string): Promise<R> => {
              turns.push(prompt);
              if (turns.length === 1) {
                return { script: '初稿太短。' } as R;
              }
              return {
                script:
                  '这是经过字数微调后的标准口播稿，完整保留核心观点与关键指标，同时把节奏精准控制在二十秒左右的舒适语速区间。',
              } as R;
            },
            close: async () => {
              alive = false;
            },
          });
        } finally {
          sessionClosed = true;
        }
      },
      generateJsonViaAgyCli: async () => {
        throw new Error('fitLength retry must reuse the active session instead of cold spawning');
      },
    },
  };

  const verbatim = await generateScript(
    deck,
    slide,
    {
      guidance: { headline: '核心结论', flow: ['A', 'B'], keyFacts: ['96.4%'], transition: '下一页' },
      verbatim: { script: '旧稿' },
    },
    'gemini-4-carbon',
    { sec: 20, chars: 55 },
    undefined,
    undefined,
    undefined,
    llmConfig,
  );

  assert.equal(sessionOpens, 1);
  assert.equal(sessionClosed, true);
  assert.equal(turns.length, 2);
  assert.match(turns[1], /上一版口播稿/);
  assert.match(verbatim.script, /字数微调后/);
});
