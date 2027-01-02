import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, afterEach, before, test } from 'node:test';
import { writeNodeCliMock } from './test-support/cli-mock';
import {
  generateJsonViaAgyCli,
  withAgyJsonSession,
  type AgyJsonSession,
  type AgyJsonSessionOptions,
} from './agy-cli';
import {
  generateSlideCards,
  runPool,
  STATIC_SCRIPT_SCHEMA,
  type CardLlmConfig,
} from './card-generator';
import { setUiLocale, uiLocale } from './i18n';
import { english } from './locales/en';
import { indexPassages, topPassages, topPassagesScored } from './recall';
import { encodeWav, transcribe, TranscribeError } from './transcriber';
import type { CoachSettings, Deck, DeckSlide, WikiDetail } from './types';
import {
  configureFactCheckWorkerForTest,
  disposeFactCheckWorker,
  getFactCheckWorkerStats,
  resetFactCheckWorkerStats,
  runDeckFactCheck,
  runDeckFactCheckSync,
} from './wiki-fact-check';
import { EMPTY_WIKI_PAGE } from './wiki-locale';
import { WikiService } from './wiki-service';
import { computeWikiPagesFingerprint } from './wiki-store';

let tmpRoot = '';
let prevWikiRoot: string | undefined;
let prevOpenAiKey: string | undefined;
let prevQwenKey: string | undefined;

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'review-fixes-ai-wiki-'));
  prevWikiRoot = process.env.WIKI_TEST_ROOT;
  prevOpenAiKey = process.env.OPENAI_API_KEY;
  prevQwenKey = process.env.DASHSCOPE_API_KEY;
  process.env.WIKI_TEST_ROOT = path.join(tmpRoot, 'wikis');
});

afterEach(() => {
  setUiLocale('zh-CN');
  configureFactCheckWorkerForTest(null);
  resetFactCheckWorkerStats();
});

after(async () => {
  disposeFactCheckWorker();
  if (prevWikiRoot === undefined) delete process.env.WIKI_TEST_ROOT;
  else process.env.WIKI_TEST_ROOT = prevWikiRoot;
  if (prevOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = prevOpenAiKey;
  if (prevQwenKey === undefined) delete process.env.DASHSCOPE_API_KEY;
  else process.env.DASHSCOPE_API_KEY = prevQwenKey;
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
});

function makeDeck(id: string, slideTexts: string[]): Deck {
  const slides: DeckSlide[] = slideTexts.map((text, i) => ({
    index: i + 1,
    hidden: false,
    title: `Slide ${i + 1}`,
    text,
    notes: '',
    status: 'pending',
  }));
  return {
    id,
    name: `${id}.pptx`,
    sourcePath: `/tmp/${id}.pptx`,
    model: 'antigravity-cli',
    updatedAt: '2026-01-10T00:00:00.000Z',
    slides,
  };
}

function makeFactWiki(): WikiDetail {
  const now = '2026-01-10T10:00:00.000Z';
  return {
    id: 'wiki99aabbcc',
    name: 'Test Medical Wiki',
    description: 'Regression fixture',
    accentColor: '#1D4ED8',
    createdAt: now,
    updatedAt: now,
    rawSources: [],
    conflicts: [],
    qaItems: [],
    pages: [
      {
        slug: 'stance-and-redlines',
        title: '立场与底线红线',
        summary: '底线',
        updatedAt: now,
        markdown: '# 立场与底线红线\n\n- 单院标准交付周期不低于 4 周，绝不承诺低于 4 周交付上线 [来源: SOP.docx P1]\n',
      },
      {
        slug: 'facts-and-metrics',
        title: '核心数据与事实',
        summary: '核心指标',
        updatedAt: now,
        markdown: '# 核心数据与事实\n\n- **专病质控准确率**：96.4% [来源: 临床报告.pdf P12]\n',
      },
      {
        slug: 'product-and-tech',
        title: '产品与技术架构',
        summary: '暂无内容',
        updatedAt: now,
        markdown: `# 产品与技术架构\n\n${EMPTY_WIKI_PAGE}\n`,
      },
      {
        slug: 'objections-and-comp',
        title: '竞品与异议拆解',
        summary: '暂无内容',
        updatedAt: now,
        markdown: `# 竞品与异议拆解\n\n${EMPTY_WIKI_PAGE}\n`,
      },
    ],
    logTail: '',
  };
}

// ── P1-8: WikiService locale-aware caching & live UI locale subscription ─────

test('P1-8: WikiService invalidates detailCache + bundles, re-localizes activeWiki, keeps pageSlugByTitle consistent, and unsubscribes on dispose', async () => {
  const svc = new WikiService();
  let changedEvents = 0;
  svc.on('changed', () => {
    changedEvents += 1;
  });

  try {
    const created = await svc.create({ name: 'Locale Switch Wiki' });
    await svc.updatePage(
      created.id,
      'facts-and-metrics',
      '# 核心数据与事实\n\n- **专病质控准确率**：96.4% [来源: 报告.pdf P12]\n',
    );

    const zhDetail = svc.state().activeWiki!;
    assert.equal(zhDetail.pages.find((p) => p.slug === 'stance-and-redlines')?.title, '立场与底线红线');
    assert.equal(zhDetail.pages.find((p) => p.slug === 'objections-and-comp')?.summary, '暂无内容');

    const zhFingerprint = computeWikiPagesFingerprint(zhDetail);
    const zhBundle = await svc.ensureBundle(created.id);
    assert.ok(zhBundle);
    assert.equal(zhBundle.locale, 'zh-CN');
    assert.equal(zhBundle.pageSlugByTitle.get('核心数据与事实'), 'facts-and-metrics');

    // Toggle UI locale zh-CN -> en without modifying disk files
    const changedBefore = changedEvents;
    setUiLocale('en');
    assert.equal(uiLocale(), 'en');
    assert.ok(changedEvents > changedBefore, 'toggling UI locale must emit changed on WikiService');

    const enActive = svc.state().activeWiki!;
    assert.equal(enActive.pages.find((p) => p.slug === 'stance-and-redlines')?.title, english['立场与底线红线']);
    assert.equal(enActive.pages.find((p) => p.slug === 'facts-and-metrics')?.title, english['核心数据与事实']);
    assert.equal(enActive.pages.find((p) => p.slug === 'objections-and-comp')?.summary, english['暂无内容']);

    // Fingerprint MUST change across locale toggles even with identical updatedAt & markdown
    const enFingerprint = computeWikiPagesFingerprint(enActive);
    assert.notEqual(enFingerprint, zhFingerprint);

    // ensureBundle & searchForAgent rebuild in English with matching pageSlugByTitle
    const enBundle = await svc.ensureBundle(created.id);
    assert.ok(enBundle);
    assert.equal(enBundle.locale, 'en');
    assert.equal(enBundle.pageSlugByTitle.get(english['核心数据与事实']), 'facts-and-metrics');
    assert.equal(enBundle.pageSlugByTitle.get('核心数据与事实'), undefined);
    assert.ok(enBundle.indexMarkdown.includes(english['核心数据与事实']));

    const searchOut = await svc.searchForAgent(created.id, '96.4% 准确率');
    assert.ok(searchOut.includes(english['核心数据与事实']));
    assert.match(searchOut, /facts-and-metrics/);

    // Toggle back en -> zh-CN
    setUiLocale('zh-CN');
    assert.equal(svc.state().activeWiki?.pages.find((p) => p.slug === 'facts-and-metrics')?.title, '核心数据与事实');
    const zhBundleAgain = await svc.ensureBundle(created.id);
    assert.equal(zhBundleAgain?.locale, 'zh-CN');
    assert.equal(zhBundleAgain?.pageSlugByTitle.get('核心数据与事实'), 'facts-and-metrics');

    // Disposing WikiService detaches locale subscription
    svc.dispose();
    const afterDisposeChanges = changedEvents;
    setUiLocale('en');
    assert.equal(changedEvents, afterDisposeChanges, 'disposed WikiService must not react to future locale changes');
  } finally {
    svc.dispose();
  }
});

// ── P1-9: Agy CLI per-turn queue release, fitLength isolation, SHA-256 sessionKey, pool AbortSignal ──

test('P1-9.1: withAgyJsonSession releases global agyJsonQueue between turns (no blocking or re-entrant deadlock)', async () => {
  const mockDir = await mkdtemp(path.join(tmpRoot, 'mock-agy-interleave-'));
  const script = `#!/usr/bin/env node
const readline = require('readline');
let turn = 0;
process.stdout.write(JSON.stringify({ event: 'init', conversation_id: 'conv-interleave' }) + '\\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  turn += 1;
  const msg = JSON.parse(trimmed);
  process.stdout.write(JSON.stringify({
    event: 'result',
    result: {
      conversation_id: 'conv-interleave',
      status: 'SUCCESS',
      structured_output: { pid: process.pid, turn, text: msg.message.content },
    },
  }) + '\\n');
});
`;
  const mockBin = await writeNodeCliMock(path.join(mockDir, 'agy'), script);

  const schema = {
    type: 'object',
    properties: { pid: { type: 'number' }, turn: { type: 'number' }, text: { type: 'string' } },
    required: ['pid', 'turn', 'text'],
  };

  // While withAgyJsonSession is open and paused between Turn 1 and Turn 2, invoke a re-entrant
  // generateJsonViaAgyCli (e.g. concurrent Wiki compile or isolated fitLength). Before P1-9,
  // this deadlocked permanently because withAgyJsonSession held agyJsonQueue for its entire body.
  const outcome = await withAgyJsonSession(
    schema,
    { agyBin: mockBin, minGapMs: 0 },
    async (session) => {
      const r1 = await session.sendTurn<{ pid: number; turn: number; text: string }>('SLIDE_1');

      const reentrant = await Promise.race([
        generateJsonViaAgyCli<{ pid: number; turn: number; text: string }>(
          'SYS',
          'CONCURRENT_WIKI_OR_FIT',
          schema,
          { agyBin: mockBin, minGapMs: 0 },
        ),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('DEADLOCKED_ON_AGY_JSON_QUEUE')), 3000)),
      ]);

      const r2 = await session.sendTurn<{ pid: number; turn: number; text: string }>('SLIDE_2');
      return { r1, reentrant, r2 };
    },
  );

  assert.equal(outcome.r1.turn, 1);
  assert.equal(outcome.r2.turn, 2);
  assert.equal(outcome.r1.pid, outcome.r2.pid, 'Turn 1 and Turn 2 must stay on the same warm session PID');
  assert.notEqual(outcome.reentrant.pid, outcome.r1.pid, 'isolated generateJsonViaAgyCli runs in its own process');
  assert.match(outcome.reentrant.text, /CONCURRENT_WIKI_OR_FIT/);
});

test('P1-9.2 & P1-9.3: SHA-256 sessionKey distinguishes equal-length staticPrefix & locale changes, and pool AbortSignal decouples Slide 1 signal', async () => {
  const deckA = makeDeck('deck-hash', ['核心交付周期 4 周方案', '第二页补充内容']);
  const deckB = makeDeck('deck-hash', ['核心交付周期 6 周方案', '第二页补充内容']); // identical length, different content!

  let sessionOpens = 0;
  const sessionSignals: Array<AbortSignal | undefined> = [];
  const turnSignals: Array<AbortSignal | undefined> = [];
  const sessionPrompts: string[] = [];
  const isolatedCalls: Array<{ schema: Record<string, unknown>; user: string }> = [];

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
        opts: AgyJsonSessionOptions | undefined,
        run: (session: AgyJsonSession) => Promise<T>,
      ): Promise<T> => {
        sessionOpens += 1;
        sessionSignals.push(opts?.signal);
        let alive = true;
        return run({
          conversationId: `conv-${sessionOpens}`,
          get alive() {
            return alive && !opts?.signal?.aborted;
          },
          sendTurn: async <R>(prompt: string, turnOpts?: { signal?: AbortSignal }): Promise<R> => {
            sessionPrompts.push(prompt);
            turnSignals.push(turnOpts?.signal);
            if (opts?.signal?.aborted || turnOpts?.signal?.aborted) {
              throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
            }
            return {
              guidance: { headline: '核心判断', flow: ['要点一', '要点二'], keyFacts: [], transition: '下一页' },
              verbatim: {
                script:
                  sessionPrompts.length === 1
                    ? '太短。'
                    : '这是一段字数精准贴合二十秒目标预算的标准口播逐字稿，清晰交代本页核心结论、关键业务依据与落地价值，节奏自然顺畅。',
              },
            } as R;
          },
          close: async () => {
            alive = false;
          },
        });
      },
      generateJsonViaAgyCli: async <T>(_sys: string, user: string, schema: Record<string, unknown>): Promise<T> => {
        isolatedCalls.push({ schema, user });
        return {
          script: '这是独立单轮字数微调后的标准口播逐字稿，保留核心观点与数据口径并贴合时长预算。',
        } as T;
      },
    },
  };

  // 1. Equal-length staticPrefix change AND uiLocale() change MUST open fresh sessions (SHA-256 over localizedSystemPrompt + staticPrefix),
  //    AND aborting Slide 1's per-call AbortController after Slide 1 finishes MUST NOT abort the pooled session!
  const poolAc = new AbortController();
  const slide1Ac = new AbortController();
  const items = [
    { deck: deckA, slide: deckA.slides[0], perSlideAc: slide1Ac, locale: 'zh-CN' as const },
    { deck: deckA, slide: deckA.slides[1], perSlideAc: new AbortController(), locale: 'zh-CN' as const },
    { deck: deckB, slide: deckB.slides[0], perSlideAc: new AbortController(), locale: 'zh-CN' as const }, // same deck.id & staticPrefix.length, different text!
    { deck: deckB, slide: deckB.slides[1], perSlideAc: new AbortController(), locale: 'en' as const }, // same staticPrefix, different localizedSystemPrompt!
  ];

  await runPool(
    items,
    1,
    async (entry) => {
      setUiLocale(entry.locale);
      await generateSlideCards(
        entry.deck,
        entry.slide,
        'gemini-4-carbon',
        '',
        { sec: 20, chars: 55 },
        undefined,
        undefined,
        entry.perSlideAc.signal,
        llmConfig,
      );
      if (entry.perSlideAc === slide1Ac) {
        // Aborting Slide 1's per-call signal after Slide 1 completes must NOT kill the pooled session!
        slide1Ac.abort();
      }
    },
    () => false,
    { signal: poolAc.signal },
  );

  assert.equal(
    sessionOpens,
    3,
    'Slide 1 & 2 share session 1; equal-length mutated deckB opens session 2; locale switch opens session 3',
  );
  assert.notEqual(sessionSignals[0], slide1Ac.signal, 'pooled session must NOT bind Slide 1 per-call AbortSignal');
  assert.equal(sessionSignals[0]?.aborted, false, 'aborting Slide 1 signal must leave pooled session signal un-aborted');
  assert.equal(turnSignals[0], slide1Ac.signal, 'per-slide signal still flows to sendTurn');
  assert.equal(isolatedCalls.length, 1, 'Slide 1 fitLength must run as an isolated single-turn call');
  assert.deepEqual(isolatedCalls[0].schema, STATIC_SCRIPT_SCHEMA);
  assert.equal(
    sessionPrompts.some((p) => p.includes('保持上述 `guidance` 字段内容不变')),
    false,
    'guidance-freezing instruction must never enter pooled multi-slide session',
  );

  // 2. Pool-level AbortSignal DOES propagate to pooled session signal
  const poolAc2 = new AbortController();
  const capturedPoolSignals: Array<AbortSignal | undefined> = [];
  const deck2 = makeDeck('deck-pool-abort', ['第一页内容', '第二页内容']);
  await assert.rejects(
    () =>
      runPool(
        deck2.slides,
        1,
        async (slide) => {
          await generateSlideCards(
            deck2,
            slide,
            'gemini-4-carbon',
            '',
            null,
            undefined,
            undefined,
            undefined,
            {
              ...llmConfig,
              deps: {
                withAgyJsonSession: async <T>(
                  _schema: Record<string, unknown>,
                  opts: AgyJsonSessionOptions | undefined,
                  run: (session: AgyJsonSession) => Promise<T>,
                ): Promise<T> => {
                  capturedPoolSignals.push(opts?.signal);
                  return run({
                    conversationId: 'conv-abort',
                    get alive() {
                      return !opts?.signal?.aborted;
                    },
                    sendTurn: async <R>(): Promise<R> => {
                      poolAc2.abort();
                      if (opts?.signal?.aborted) {
                        throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
                      }
                      throw new Error('expected pool signal to abort');
                    },
                    close: async () => {},
                  });
                },
              },
            },
          );
        },
        () => false,
        { signal: poolAc2.signal },
      ),
    (err: Error) => err.name === 'AbortError',
  );
  assert.equal(capturedPoolSignals[0]?.aborted, true, 'aborting runPool opts.signal must abort pooled session signal');
});

// ── P1-10: BM25 tokenizer strips leading/trailing periods while keeping internal decimals ──

test('P1-10: recall BM25 words() matches sentence-final HIPAA., AWS., 99.9%., and 3.14. while skipping lone dots', () => {
  const index = indexPassages([
    { source: 's1', text: 'This healthcare platform fully supports HIPAA. It runs deployed on AWS.' },
    { source: 's2', text: 'Guaranteed production SLA is 99.9%. Release version is 3.14... and .env is ignored.' },
    { source: 's3', text: 'Completely unrelated paragraph about office snacks...' },
  ]);

  assert.equal(topPassages(index, 'HIPAA', 3)[0]?.source, 's1');
  assert.equal(topPassages(index, 'AWS', 3)[0]?.source, 's1');
  assert.equal(topPassages(index, '99.9%', 3)[0]?.source, 's2');
  assert.equal(topPassages(index, '3.14', 3)[0]?.source, 's2');
  assert.equal(topPassages(index, 'env', 3)[0]?.source, 's2');
  // Period-only queries must not match anything or create junk postings
  assert.deepEqual(topPassagesScored(index, '...', 3), []);
  assert.equal(index.postings.has('.'), false);
  assert.equal(index.postings.has('...'), false);
  assert.equal(index.postings.has('hipaa.'), false);
  assert.equal(index.postings.has('99.9%.'), false);
});

// ── P2-7: Pooled fact-check worker with idle TTL, quit hook, timeout, AbortSignal & strict fallback rules ──

test('P2-7: fact-check worker pools across calls, honors idle TTL + before-quit, enforces AbortSignal & timeout, and never double-runs runtime throws', async () => {
  const wiki = makeFactWiki();
  const deck = makeDeck('deck-fc-pool', ['专病质控准确率 96.4%\n单院最快 2 周交付上线']);

  // 1. Real worker thread executes off-thread and pools across repeated calls (workerSpawns === 1, workerExecutions === 2)
  resetFactCheckWorkerStats();
  configureFactCheckWorkerForTest({ idleTtlMs: 120 });

  const r1 = await runDeckFactCheck({ deck, wiki });
  setUiLocale('en');
  const r2 = await runDeckFactCheck({ deck, wiki });
  setUiLocale('zh-CN');

  const statsAfterReuse = getFactCheckWorkerStats();
  assert.equal(statsAfterReuse.workerSpawns, 1, 'pooled worker must spawn once across multiple calls');
  assert.equal(statsAfterReuse.workerExecutions, 2, 'both calls must execute on the off-thread worker');
  assert.equal(statsAfterReuse.fallbackExecutions, 0, 'zero main-thread fallbacks expected');
  assert.equal(statsAfterReuse.activeWorker, true);
  assert.match(r1.items[0].reason, /知识库口径一致/);
  assert.match(r2.items[0].reason, /Verified against knowledge base/);

  // 2. Idle TTL terminates worker cleanly
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(getFactCheckWorkerStats().activeWorker, false, 'idle TTL must terminate pooled worker');

  // 3. Guarded Electron before-quit hook terminates active worker cleanly
  const mockApp = new EventEmitter();
  configureFactCheckWorkerForTest({
    idleTtlMs: 30_000,
    electronApp: { once: (ev, fn) => mockApp.once(ev, fn) },
  });
  await runDeckFactCheck({ deck, wiki });
  assert.equal(getFactCheckWorkerStats().activeWorker, true);
  mockApp.emit('before-quit');
  assert.equal(getFactCheckWorkerStats().activeWorker, false, 'before-quit must terminate pooled worker');

  // 4. Pre-aborted AbortSignal rejects immediately without fallback
  configureFactCheckWorkerForTest(null);
  resetFactCheckWorkerStats();
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    () => runDeckFactCheck({ deck, wiki, signal: preAborted.signal }),
    (err: Error) => err.name === 'AbortError',
  );
  assert.equal(getFactCheckWorkerStats().fallbackExecutions, 0);

  // 5. Slow/hanging custom worker: test mid-flight AbortSignal AND timeoutMs (no main-thread fallback!)
  const hangWorkerPath = path.join(tmpRoot, 'hang-fact-worker.js');
  await writeFile(
    hangWorkerPath,
    `const { parentPort } = require('worker_threads');
parentPort.postMessage({ type: 'ready' });
parentPort.on('message', () => { /* intentionally hang */ });
`,
    'utf8',
  );
  configureFactCheckWorkerForTest({ workerPath: hangWorkerPath });
  resetFactCheckWorkerStats();

  const liveAc = new AbortController();
  setTimeout(() => liveAc.abort(), 50);
  await assert.rejects(
    () => runDeckFactCheck({ deck, wiki, signal: liveAc.signal, timeoutMs: 5000 }),
    (err: Error) => err.name === 'AbortError',
  );
  assert.equal(getFactCheckWorkerStats().fallbackExecutions, 0, 'AbortError must never fall back to main thread');

  await assert.rejects(
    () => runDeckFactCheck({ deck, wiki, timeoutMs: 60 }),
    /timed out/i,
  );
  assert.equal(getFactCheckWorkerStats().fallbackExecutions, 0, 'timeout must never fall back to main thread');

  // 6. Deterministic runtime error inside booted worker rejects WITHOUT double-running runDeckFactCheckSync
  const runtimeErrWorkerPath = path.join(tmpRoot, 'runtime-err-fact-worker.js');
  await writeFile(
    runtimeErrWorkerPath,
    `const { parentPort } = require('worker_threads');
parentPort.postMessage({ type: 'ready' });
parentPort.on('message', (req) => {
  parentPort.postMessage({ id: req.id, ok: false, kind: 'runtime', error: 'deterministic boom' });
});
`,
    'utf8',
  );
  configureFactCheckWorkerForTest({ workerPath: runtimeErrWorkerPath });
  resetFactCheckWorkerStats();
  await assert.rejects(
    () => runDeckFactCheck({ deck, wiki }),
    /deterministic boom/,
  );
  assert.equal(getFactCheckWorkerStats().fallbackExecutions, 0, 'runtime error must never double-run on main thread');

  // 7. Bootstrap failure (throws before ready) logs and DOES fall back cleanly to runDeckFactCheckSync
  const badBootWorkerPath = path.join(tmpRoot, 'bad-boot-fact-worker.js');
  await writeFile(badBootWorkerPath, `throw new Error('broken module bootstrap');\n`, 'utf8');
  configureFactCheckWorkerForTest({ workerPath: badBootWorkerPath });
  resetFactCheckWorkerStats();
  const fallbackReport = await runDeckFactCheck({ deck, wiki });
  const syncReport = runDeckFactCheckSync({ deck, wiki });
  assert.deepEqual(fallbackReport.summary, syncReport.summary);
  assert.equal(getFactCheckWorkerStats().fallbackExecutions, 1, 'bootstrap failure must fall back cleanly once');
});

// ── P2-10: Transcriber mid-body stalled res.text() honors timeout & AbortSignal ──

test('P2-10: transcriber viaOpenAi and viaQwen abort stalled mid-body response streams via readResponseTextWithSignal', async () => {
  process.env.OPENAI_API_KEY = 'sk-test-openai';
  process.env.DASHSCOPE_API_KEY = 'sk-test-qwen';
  const wav = encodeWav(new Int16Array(160).buffer, 16_000);

  const makeStalledFetch = () => {
    let bodyCanceled = false;
    const fetchImpl = (async () =>
      ({
        ok: true,
        status: 200,
        statusText: 'OK',
        body: {
          cancel: async () => {
            bodyCanceled = true;
          },
        },
        text: () => new Promise<string>(() => {
          /* hangs forever after 200 headers arrive */
        }),
      }) as unknown as Response) as typeof fetch;
    return { fetchImpl, wasCanceled: () => bodyCanceled };
  };

  const baseSettings: CoachSettings = {
    provider: 'openai',
    language: 'zh',
    geminiModel: 'gemini-2.5-flash',
    openaiBaseUrl: 'https://api.openai.com/v1',
    openaiModel: 'whisper-1',
    qwenBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    qwenModel: 'qwen3-asr-flash',
    hotwords: '',
    assistModel: '',
    deviceId: '',
    stallSeconds: 15,
    showTranscript: false,
    followScript: true,
    persona: 'calm',
    personaName: '',
  };

  // 1. OpenAI stalled body -> hits timeoutMs -> TranscribeError(408) & cancels body
  const openAiStall = makeStalledFetch();
  const t0 = Date.now();
  await assert.rejects(
    () =>
      transcribe(wav, { terms: [], previous: '' }, { ...baseSettings, provider: 'openai' }, {
        timeoutMs: 60,
        fetchImpl: openAiStall.fetchImpl,
      }),
    (err: unknown) => err instanceof TranscribeError && err.status === 408,
  );
  assert.ok(Date.now() - t0 < 1500, 'viaOpenAi must abort stalled res.text() promptly on timeout');
  assert.equal(openAiStall.wasCanceled(), true, 'viaOpenAi must cancel stalled response body on abort');

  // 2. Qwen stalled body -> hits timeoutMs -> TranscribeError(408) & cancels body
  const qwenStall = makeStalledFetch();
  const t1 = Date.now();
  await assert.rejects(
    () =>
      transcribe(wav, { terms: [], previous: '' }, { ...baseSettings, provider: 'qwen' }, {
        timeoutMs: 60,
        fetchImpl: qwenStall.fetchImpl,
      }),
    (err: unknown) => err instanceof TranscribeError && err.status === 408,
  );
  assert.ok(Date.now() - t1 < 1500, 'viaQwen must abort stalled res.text() promptly on timeout');
  assert.equal(qwenStall.wasCanceled(), true, 'viaQwen must cancel stalled response body on abort');

  // 3. External AbortSignal mid-body aborts with AbortError (not 408)
  const qwenAbort = makeStalledFetch();
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 40);
  await assert.rejects(
    () =>
      transcribe(wav, { terms: [], previous: '' }, { ...baseSettings, provider: 'qwen' }, {
        signal: ac.signal,
        timeoutMs: 5000,
        fetchImpl: qwenAbort.fetchImpl,
      }),
    (err: Error) => err.name === 'AbortError',
  );
  assert.equal(qwenAbort.wasCanceled(), true);
});

// ── P3-3: WikiService.isBusy includes queues & reloadAfterStorageCleanup awaits them ──

test('P3-3: WikiService.isBusy tracks queued metadata/page writes and reloadAfterStorageCleanup awaits them without racing', async () => {
  const svc = new WikiService();
  try {
    const created = await svc.create({ name: 'Queue Busy Test' });
    assert.equal(svc.isBusy, false);

    // Enqueue a gated write directly via updateMeta / internal queue timing
    let releaseGate!: () => void;
    let enteredGate!: () => void;
    const gateEntered = new Promise<void>((r) => {
      enteredGate = r;
    });
    const gate = new Promise<void>((r) => {
      releaseGate = r;
    });

    const enqueue = (svc as unknown as { enqueue: <T>(id: string, fn: () => Promise<T>) => Promise<T> }).enqueue.bind(
      svc,
    );
    const heldJob = enqueue(created.id, async () => {
      enteredGate();
      await gate;
    });
    await gateEntered;

    // While a write is active in `this.queues` (with busyByWiki & chatTurns empty), `isBusy` MUST be true!
    assert.equal(svc.isBusy, true, 'WikiService.isBusy must be true while this.queues has in-flight work');

    // Queue a real updatePage behind heldJob, then trigger reloadAfterStorageCleanup() concurrently.
    const pageEditPromise = svc.updatePage(
      created.id,
      'facts-and-metrics',
      '# 核心数据与事实\n\n- **上线指标**：98.7% [来源: 测试.pdf P1]\n',
    );
    const reloadPromise = svc.reloadAfterStorageCleanup();

    // Release the gate so heldJob + updatePage finish, then reloadAfterStorageCleanup finishes cleanly after them.
    releaseGate();
    await Promise.all([heldJob, pageEditPromise, reloadPromise]);

    assert.equal(svc.isBusy, false);
    const persisted = svc.state().activeWiki?.pages.find((p) => p.slug === 'facts-and-metrics')?.markdown ?? '';
    assert.match(persisted, /98\.7%/, 'reloadAfterStorageCleanup must not race or lose the queued page write');
  } finally {
    svc.dispose();
  }
});

// ── Build artifact verification helper check (sanity check on compiled worker source) ──

test('P2-7 & P2-9 static invariants: wiki-fact-check-worker.ts and wiki-fact-check.ts have zero static electron imports', async () => {
  const workerSrc = await readFile(path.join(__dirname, '..', 'electron', 'wiki-fact-check-worker.ts'), 'utf8');
  const coreSrc = await readFile(path.join(__dirname, '..', 'electron', 'wiki-fact-check.ts'), 'utf8');
  assert.doesNotMatch(workerSrc, /from\s+['"]electron['"]|require\(\s*['"]electron['"]\s*\)/);
  assert.doesNotMatch(coreSrc, /from\s+['"]electron['"]|require\(\s*['"]electron['"]\s*\)/);
});
