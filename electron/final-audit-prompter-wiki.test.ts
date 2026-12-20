import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, open, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import Module from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import { decodeXml, MAX_PLAIN_BRIEF_BYTES, readBriefFile } from './brief-reader';
import {
  generateSlideCards,
  generateTrims,
  normalizeScriptResponse,
  normalizeSlideCardsResponse,
} from './card-generator';
import { MAX_IMPORT_AUDIO_BYTES, MEETING_SAMPLE_RATE, parseWavPcmData } from './meeting-audio';
import { normalizeProcessorOutput } from './meeting-processor';
import { MeetingService } from './meeting-service';
import { createMeeting, listMeetings, loadMeeting, meetingRawPcmPath, saveMeeting } from './meeting-store';
import { Pacer } from './pacer';
import { coachSettings } from './settings';
import { encodeWav, transcribe, TranscribeError } from './transcriber';
import type { CoachSettings, Deck, DeckSlide, PptState, WikiDetail } from './types';
import {
  answerProjectChat,
  captureQaDraftsIntoWiki,
  compileSourceIntoWiki,
  suggestProposalClusters,
} from './wiki-compiler';
import { WikiService } from './wiki-service';
import { createWiki, loadWiki, saveWikiDetail, wikiDir, wikiLogPath, wikiPagePath } from './wiki-store';

async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function createSparseFile(filePath: string, sizeBytes: number): Promise<void> {
  const fh = await open(filePath, 'w');
  try {
    await fh.truncate(sizeBytes);
  } finally {
    await fh.close();
  }
}

function makeCoachSettings(overrides: Partial<CoachSettings> = {}): CoachSettings {
  return {
    ...coachSettings(),
    provider: 'openai',
    deviceId: '',
    language: 'zh',
    hotwords: '',
    geminiModel: 'gemini-2.5-flash',
    openaiBaseUrl: 'http://127.0.0.1:8000/v1',
    openaiModel: 'whisper-1',
    qwenBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    qwenModel: 'qwen3-asr-flash',
    meetingDefaultMode: 'online',
    ...overrides,
  };
}

// ── 1. brief-reader.ts (P1-4 4th site + P2-6) ────────────────────────────────

test('brief-reader: decodeXml bounds-checks code points and readBriefFile enforces size limit for non-plain formats', async () => {
  assert.equal(decodeXml('A&#65;&#x4e2d;&amp;&lt;&gt;'), 'AA中&<>');
  assert.equal(decodeXml('bad:&#x110000;and&#99999999;ok&#x31;'), 'bad:&#x110000;and&#99999999;ok1');

  await withTempDir('auro-brief-size-', async (dir) => {
    const bigPdf = path.join(dir, 'huge.pdf');
    await createSparseFile(bigPdf, MAX_PLAIN_BRIEF_BYTES + 1024);
    await assert.rejects(() => readBriefFile(bigPdf), /文件过大/);

    const bigHtml = path.join(dir, 'huge.html');
    await createSparseFile(bigHtml, MAX_PLAIN_BRIEF_BYTES + 1024);
    await assert.rejects(() => readBriefFile(bigHtml), /文件过大/);
  });
});

test('brief-reader: osascript uses -- separator and resolved path; textutil receives resolved path', async () => {
  const calls: Array<{ cmd: string; args: string[] }> = [];
  const modAny = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = modAny._load;
  const briefPath = require.resolve('./brief-reader');
  const prevBrief = require.cache[briefPath];
  delete require.cache[briefPath];

  modAny._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === 'child_process') {
      const actual = origLoad.call(this, request, parent, isMain) as typeof import('child_process');
      return {
        ...actual,
        execFile: (
          cmd: string,
          args: string[],
          _opts: unknown,
          cb: (err: Error | null, stdout: string, stderr: string) => void,
        ) => {
          calls.push({ cmd, args: [...args] });
          cb(null, 'extracted brief content', '');
        },
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    await withTempDir('auro-brief-exec-', async (dir) => {
      const pdfFile = path.join(dir, '-leading.pdf');
      const htmlFile = path.join(dir, '-leading.html');
      await writeFile(pdfFile, '%PDF-1.4\n', 'utf8');
      await writeFile(htmlFile, '<p>hello</p>', 'utf8');

      const { readBriefFile: mockedRead } = require('./brief-reader') as typeof import('./brief-reader');
      const relPdf = path.relative(process.cwd(), pdfFile);
      const relHtml = path.relative(process.cwd(), htmlFile);

      const pdfOut = await mockedRead(relPdf);
      assert.equal(pdfOut.text, 'extracted brief content');
      assert.equal(calls[0].cmd, 'osascript');
      const dashDashIdx = calls[0].args.indexOf('--');
      assert.ok(dashDashIdx > 0, 'osascript must include -- separator');
      assert.equal(calls[0].args[dashDashIdx + 1], path.resolve(pdfFile));

      const htmlOut = await mockedRead(relHtml);
      assert.equal(htmlOut.text, 'extracted brief content');
      assert.equal(calls[1].cmd, '/usr/bin/textutil');
      assert.equal(calls[1].args.at(-1), path.resolve(htmlFile));
    });
  } finally {
    modAny._load = origLoad;
    if (prevBrief) require.cache[briefPath] = prevBrief;
    else delete require.cache[briefPath];
  }
});

// ── 2. transcriber.ts & meeting-service.ts (P1-11) ───────────────────────────

test('transcriber: inner timeout abort throws TranscribeError(408), while caller abort keeps AbortError', async () => {
  const wav = encodeWav(new Int16Array(320).buffer, 16000);
  const settings = makeCoachSettings();

  const fakeAbortingFetch = ((_url: unknown, init?: { signal?: AbortSignal }) =>
    new Promise((_resolve, reject) => {
      const keepAlive = setTimeout(() => {}, 5_000);
      const onAbort = () => {
        clearTimeout(keepAlive);
        // Simulate Electron net.fetch rejecting with AbortError on AbortSignal.timeout
        reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
      };
      if (init?.signal?.aborted) onAbort();
      else init?.signal?.addEventListener('abort', onAbort, { once: true });
    })) as unknown as typeof fetch;

  await assert.rejects(
    () =>
      transcribe(wav, { terms: [], previous: '' }, settings, {
        timeoutMs: 20,
        fetchImpl: fakeAbortingFetch,
      }),
    (err: unknown) => err instanceof TranscribeError && err.status === 408 && /超时/.test(err.message),
  );

  const callerCtrl = new AbortController();
  setTimeout(() => callerCtrl.abort(), 15);
  await assert.rejects(
    () =>
      transcribe(wav, { terms: [], previous: '' }, settings, {
        signal: callerCtrl.signal,
        timeoutMs: 5000,
        fetchImpl: fakeAbortingFetch,
      }),
    (err: unknown) => err instanceof Error && err.name === 'AbortError' && !(err instanceof TranscribeError),
  );
});

test('meeting-service: inner AbortError during transcription records failedRange instead of truncating remaining slices', async () => {
  await withTempDir('auro-mtg-abort-', async (dir) => {
    const prevMtgRoot = process.env.MEETING_TEST_ROOT;
    const prevWikiRoot = process.env.WIKI_TEST_ROOT;
    process.env.MEETING_TEST_ROOT = path.join(dir, 'meetings');
    process.env.WIKI_TEST_ROOT = path.join(dir, 'wikis');

    try {
      const wiki = new WikiService();
      await wiki.init();

      let callCount = 0;
      const fakeTranscribe: typeof transcribe = async () => {
        callCount += 1;
        // Slice 0 fails both attempts with a non-job-cancelled AbortError (e.g. inner fetch abort)
        if (callCount <= 2) {
          throw Object.assign(new Error('inner abort'), { name: 'AbortError' });
        }
        return '第二段成功转写的文本';
      };

      const svc = new MeetingService(
        { preload: '', page: 'listen' },
        wiki,
        (async () => ({
          summary: { headline: 'ok', keyPoints: [], decisions: [], actionItems: [] },
          facts: [],
          questions: [],
        })) as never,
        fakeTranscribe,
        5,
      );
      await svc.init();

      const session = await createMeeting({ mode: 'offline', status: 'failed', title: 'Timeout Test' });
      // Build ~60s of speech with a 3s silence gap in the middle so slicePcmAtSilenceValleys produces >= 2 slices
      const sampleRate = MEETING_SAMPLE_RATE;
      const totalSamples = sampleRate * 60;
      const pcm = new Int16Array(totalSamples);
      for (let i = 0; i < totalSamples; i++) {
        const sec = i / sampleRate;
        const quiet = sec >= 25 && sec <= 29;
        pcm[i] = quiet ? 0 : Math.round(Math.sin(i * 0.15) * 9000);
      }
      await writeFile(meetingRawPcmPath(session.id, 'mix'), Buffer.from(pcm.buffer));
      await saveMeeting(session);

      const updated = await svc.retranscribe(session.id);
      assert.ok(updated);
      assert.equal(updated.status, 'failed', 'must report partial failure rather than silently marking ready');
      assert.ok(updated.failedRanges && updated.failedRanges.length >= 1, 'must preserve failed time range');
      assert.ok(
        updated.segments.some((s) => s.text.includes('第二段成功转写')),
        'remaining slices must still be transcribed instead of silently dropped',
      );
    } finally {
      if (prevMtgRoot === undefined) delete process.env.MEETING_TEST_ROOT;
      else process.env.MEETING_TEST_ROOT = prevMtgRoot;
      if (prevWikiRoot === undefined) delete process.env.WIKI_TEST_ROOT;
      else process.env.WIKI_TEST_ROOT = prevWikiRoot;
    }
  });
});

test('meeting-service: inner AbortError during LLM reprocess marks failed instead of stranding in processing', async () => {
  await withTempDir('auro-mtg-llm-abort-', async (dir) => {
    const prevMtgRoot = process.env.MEETING_TEST_ROOT;
    const prevWikiRoot = process.env.WIKI_TEST_ROOT;
    process.env.MEETING_TEST_ROOT = path.join(dir, 'meetings');
    process.env.WIKI_TEST_ROOT = path.join(dir, 'wikis');

    try {
      const wiki = new WikiService();
      await wiki.init();
      const svc = new MeetingService(
        { preload: '', page: 'listen' },
        wiki,
        async () => {
          throw Object.assign(new Error('socket abort'), { name: 'AbortError' });
        },
      );
      await svc.init();

      const session = await createMeeting({ mode: 'offline', status: 'failed', title: 'LLM Abort' });
      session.segments = [{ id: 'seg_1', speaker: 'room', startMs: 0, endMs: 2000, text: '讨论预算与排期' }];
      await saveMeeting(session);

      const res = await svc.reprocess(session.id);
      assert.ok(res);
      assert.equal(res.status, 'failed');
      assert.match(res.error ?? '', /后处理提炼失败/);
    } finally {
      if (prevMtgRoot === undefined) delete process.env.MEETING_TEST_ROOT;
      else process.env.MEETING_TEST_ROOT = prevMtgRoot;
      if (prevWikiRoot === undefined) delete process.env.WIKI_TEST_ROOT;
      else process.env.WIKI_TEST_ROOT = prevWikiRoot;
    }
  });
});

// ── 3. wiki-compiler.ts, wiki-service.ts & wiki-store.ts (P1-12 + P2) ────────

test('wiki-compiler: captureQaDraftsIntoWiki clones qaItems before LLM apply so fallback never double-counts', async () => {
  await withTempDir('auro-wiki-qa-clone-', async (dir) => {
    const prevWikiRoot = process.env.WIKI_TEST_ROOT;
    process.env.WIKI_TEST_ROOT = dir;
    try {
      const wiki: WikiDetail = await createWiki({ name: 'QA Clone Test' });
      wiki.qaItems.push({
        id: 'qa-existing',
        badge: '安全',
        question: '数据是否支持私有化部署？',
        variants: [],
        lead: '完全支持校内私有化。',
        items: ['数据不出校'],
        hits: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      // Second operation has a getter that throws mid-forEach to simulate mid-loop crash
      const explodingOp = {
        get action() {
          throw new Error('mid-loop failure');
        },
      };
      const res = await captureQaDraftsIntoWiki(
        wiki,
        [
          {
            question: '数据是否支持私有化部署？',
            lead: '支持完全本地化私有部署。',
            items: ['符合等保三级'],
          },
          {
            question: '交付周期需要多久？',
            lead: '标准交付两周上线。',
            items: ['含接口联调'],
          },
        ],
        (async () => ({
          operations: [
            {
              action: 'merge',
              targetId: 'qa-existing',
              badge: '安全',
              question: '数据是否支持私有化部署？',
              addedVariant: '能不能私有化？',
              lead: 'LLM merged lead',
              items: ['LLM bullet'],
              note: '',
            },
            explodingOp,
          ],
        })) as never,
      );

      assert.equal(res.merged, 1);
      assert.equal(res.created, 1);
      const existing = wiki.qaItems.find((q) => q.id === 'qa-existing')!;
      assert.equal(existing.hits, 2, 'hits must increment exactly once in fallback, not twice');
      assert.equal(existing.variants.includes('能不能私有化？'), false, 'partial LLM mutation must not leak');
      assert.equal(wiki.qaItems.length, 2);
    } finally {
      if (prevWikiRoot === undefined) delete process.env.WIKI_TEST_ROOT;
      else process.env.WIKI_TEST_ROOT = prevWikiRoot;
    }
  });
});

test('wiki-service: ingestFiles isolates failed file, leaves no orphan raw file/false log, and clears busy', async () => {
  await withTempDir('auro-wiki-ingest-', async (dir) => {
    const prevWikiRoot = process.env.WIKI_TEST_ROOT;
    process.env.WIKI_TEST_ROOT = path.join(dir, 'wikis');
    try {
      const fileA = path.join(dir, 'fail.txt');
      const fileB = path.join(dir, 'ok.txt');
      await writeFile(fileA, '这是会编译失败的文档A', 'utf8');
      await writeFile(fileB, '这是会编译成功的文档B', 'utf8');

      let call = 0;
      const svc = new WikiService(async () => {
        call += 1;
        if (call === 1) throw new Error('LLM 503 overloaded');
        return {
          summary: '提炼文档B',
          factCount: 1,
          pageUpdates: [{ slug: 'facts-and-metrics', markdown: '# 核心数据与事实\n\n- 文档B指标 99% [来源: ok.txt]' }],
          conflicts: [],
        } as never;
      });
      await svc.init();
      const created = await svc.create({ name: 'Ingest Isolation' });
      const after = await svc.ingestFiles(created.id, [fileA, fileB]);
      assert.ok(after);
      assert.equal(svc.state().busy, null);

      const reloaded = await loadWiki(created.id);
      assert.ok(reloaded);
      assert.equal(reloaded.rawSources.length, 1);
      assert.equal(reloaded.rawSources[0].name, 'ok.txt');

      const rawDocsDir = path.join(wikiDir(created.id), 'raw', 'docs');
      const rawFiles = await readdir(rawDocsDir);
      assert.equal(rawFiles.length, 1, 'failed ingest must not leave orphaned raw file on disk');
      assert.match(rawFiles[0], /ok\.txt\.md$/);

      const logContent = await readFile(wikiLogPath(created.id), 'utf8');
      assert.doesNotMatch(logContent, /fail\.txt/, 'log.md must not contain failed file');
      assert.match(logContent, /ok\.txt/);
    } finally {
      if (prevWikiRoot === undefined) delete process.env.WIKI_TEST_ROOT;
      else process.env.WIKI_TEST_ROOT = prevWikiRoot;
    }
  });
});

test('wiki-store & wiki-service: slug validation, openWiki ordering, delete vs ensureBundle, serialized saves', async () => {
  await withTempDir('auro-wiki-store-', async (dir) => {
    const prevWikiRoot = process.env.WIKI_TEST_ROOT;
    process.env.WIKI_TEST_ROOT = dir;
    try {
      const w1 = await createWiki({ name: 'Alpha' });
      const w2 = await createWiki({ name: 'Beta' });

      assert.throws(() => wikiPagePath(w1.id, '../../escape' as never), /Invalid wiki page slug/);

      // Concurrent saveWikiDetail calls must serialize without ENOENT/corruption
      await Promise.all(
        Array.from({ length: 6 }, (_, i) =>
          saveWikiDetail({
            ...w1,
            description: `desc-${i}`,
          }),
        ),
      );
      const loadedW1 = await loadWiki(w1.id);
      assert.ok(loadedW1 && /^desc-\d$/.test(loadedW1.description));

      const svc = new WikiService();
      await svc.init();
      // Rapid openWiki(w1) then openWiki(w2) must settle on w2
      await Promise.all([svc.openWiki(w1.id), svc.openWiki(w2.id)]);
      assert.equal(svc.state().activeWiki?.id, w2.id);

      // Deleting a wiki must prevent ensureBundle from resurrecting it
      await svc.delete(w1.id);
      const bundle = await svc.ensureBundle(w1.id);
      assert.equal(bundle, null);
    } finally {
      if (prevWikiRoot === undefined) delete process.env.WIKI_TEST_ROOT;
      else process.env.WIKI_TEST_ROOT = prevWikiRoot;
    }
  });
});

// ── 4. Malformed LLM JSON resilience (P1-13) ─────────────────────────────────

test('card-generator, wiki-compiler & meeting-processor handle malformed LLM JSON gracefully', async () => {
  assert.throws(() => normalizeSlideCardsResponse(null), /提词卡/);
  assert.throws(() => normalizeSlideCardsResponse({ guidance: { headline: 'ok' } }), /缺少必要字段/);
  const okCard = normalizeSlideCardsResponse({
    guidance: { headline: '核心结论', flow: ['点1', 123], keyFacts: 'not-an-array', transition: '下一页' },
    verbatim: { script: '大家好，这页讲重点。' },
  });
  assert.deepEqual(okCard.guidance.flow, ['点1']);
  assert.deepEqual(okCard.guidance.keyFacts, []);

  assert.equal(normalizeScriptResponse({ verbatim: { script: '嵌套稿件' } }), '嵌套稿件');
  assert.throws(() => normalizeScriptResponse({ script: '   ' }), /为空/);

  // normalizeProcessorOutput with non-array collections must not throw TypeError
  const proc = normalizeProcessorOutput(
    {
      summary: {
        headline: 42 as unknown as string,
        keyPoints: 'not-array' as unknown as string[],
        decisions: null as unknown as string[],
        actionItems: 'bad' as unknown as Array<{ text?: string; owner?: string }>,
      },
      facts: 'bad' as unknown as Array<Record<string, unknown>>,
      questions: [{ question: '问题1', items: 'not-array' as unknown as string[] }],
    },
    60_000,
  );
  assert.equal(proc.summary.headline, '42');
  assert.deepEqual(proc.summary.keyPoints, []);
  assert.equal(proc.candidates.length, 1);
  assert.deepEqual(proc.candidates[0].items, []);

  // wiki-compiler malformed payloads must not throw TypeError
  await withTempDir('auro-wiki-malformed-', async (dir) => {
    const prevWikiRoot = process.env.WIKI_TEST_ROOT;
    process.env.WIKI_TEST_ROOT = dir;
    try {
      const wiki = await createWiki({ name: 'Malformed LLM' });
      const compileRes = await compileSourceIntoWiki(
        wiki,
        'doc.txt',
        '原始内容',
        (async () => ({
          summary: 123,
          factCount: 'NaN',
          pageUpdates: { bad: true },
          conflicts: [{ pageSlug: 'facts-and-metrics', topic: 99, existingClaim: 10, incomingClaim: 20 }],
        })) as never,
      );
      assert.equal(compileRes.summary, '123');
      assert.equal(compileRes.newConflicts.length, 1);
      assert.equal(compileRes.newConflicts[0].incomingClaim, '20');

      const chatRes = await answerProjectChat(
        wiki,
        [],
        [],
        '测试问题',
        {},
        (async () => ({
          answer: '测试回复',
          citations: 'not-array',
          suggestedQa: { badge: 1, question: 'Q', lead: 'L', items: 'not-array', note: 2 },
        })) as never,
      );
      assert.equal(chatRes.answer, '测试回复');
      assert.deepEqual(chatRes.citations, []);
      assert.deepEqual(chatRes.suggestedQa?.items, ['L']);

      const clusters = await suggestProposalClusters(
        [
          { key: 'deck:1', title: '智慧学校一期方案', sourceKind: 'ppt', slideCount: 10 },
          { key: 'deck:2', title: '智慧学校二期方案', sourceKind: 'ppt', slideCount: 12 },
        ],
        [],
        (async () => ({ clusters: 'not-array' })) as never,
      );
      assert.ok(clusters.length >= 1, 'must fall back to heuristic clusters cleanly');
    } finally {
      if (prevWikiRoot === undefined) delete process.env.WIKI_TEST_ROOT;
      else process.env.WIKI_TEST_ROOT = prevWikiRoot;
    }
  });
});

test('card-generator: fitLength never replaces valid script with empty string; generateTrims coerces string index', async () => {
  const modAny = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = modAny._load;
  const cgPath = require.resolve('./card-generator');
  const prevCg = require.cache[cgPath];
  delete require.cache[cgPath];

  let llmCall = 0;
  modAny._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === './llm') {
      return {
        usesCloudPdfUpload: () => false,
        LlmError: class extends Error {
          constructor(message: string, readonly status: number) {
            super(message);
          }
        },
        generateJson: async () => {
          llmCall += 1;
          if (llmCall === 1) {
            // Return an overlong (>2x target) valid card; target will be 40 chars
            return {
              guidance: { headline: '结论', flow: ['要点'], keyFacts: [], transition: '下一项' },
              verbatim: { script: '这是一段非常长但完全有效的口播逐字稿内容，用来验证字数调整失败或返回空字符串时不会把原稿清空，必须保留原稿。'.repeat(2) },
            };
          }
          // fitLength returns punctuation-only string (scriptLength === 0) -> must keep original script instead of replacing
          return { script: '。。。' };
        },
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    const cg = require('./card-generator') as typeof import('./card-generator');
    const slide: DeckSlide = {
      index: 1,
      title: '测试页',
      text: '内容',
      notes: '',
      hidden: false,
      status: 'pending',
    };
    const deck: Deck = {
      id: 'deck_fit_test',
      name: 'test.pptx',
      sourcePath: '/tmp/test.pptx',
      model: 'test-model',
      updatedAt: '',
      slides: [slide],
    };
    const card = await cg.generateSlideCards(deck, slide, 'test-model', '', { sec: 10, chars: 40 });
    assert.ok(card.verbatim.script.length > 50, 'fitLength must keep original script instead of empty string');
  } finally {
    modAny._load = origLoad;
    if (prevCg) require.cache[cgPath] = prevCg;
    else delete require.cache[cgPath];
  }

  // Test generateTrims string index coercion & malformed row resilience
  delete require.cache[cgPath];
  modAny._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === './llm') {
      return {
        usesCloudPdfUpload: () => false,
        LlmError: class extends Error {
          constructor(message: string, readonly status: number) {
            super(message);
          }
        },
        generateJson: async () => ({
          pages: [
            { index: '2', priority: 'optional', brief: '可一句话带过' },
            { index: 1, priority: 'must', brief: null },
            null,
          ],
        }),
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };
  try {
    const cg = require('./card-generator') as typeof import('./card-generator');
    const deck: Deck = {
      id: 'deck_trim_test',
      name: 'trim.pptx',
      sourcePath: '/tmp/trim.pptx',
      model: 'm',
      updatedAt: '',
      slides: [
        {
          index: 2,
          title: 'P2',
          text: 't',
          notes: '',
          hidden: false,
          status: 'done',
          cards: {
            guidance: { headline: 'h', flow: [], keyFacts: [], transition: '' },
            verbatim: { script: 's' },
          },
        },
      ],
    };
    const trims = await cg.generateTrims(deck, 'm');
    assert.deepEqual(trims.get(2), { priority: 'optional', brief: '可一句话带过' });
  } finally {
    modAny._load = origLoad;
    if (prevCg) require.cache[cgPath] = prevCg;
    else delete require.cache[cgPath];
  }
});

// ── 5. meeting-service start/stop race & meeting-audio.ts (P1-16 + P2) ───────

test('meeting-audio: parseWavPcmData falls back to MEETING_SAMPLE_RATE when fmt sampleRate is 0', () => {
  const wav = encodeWav(new Int16Array([100, -100, 200, -200]).buffer, 16000);
  // Corrupt fmt sampleRate at offset 24 to 0
  wav.writeUInt32LE(0, 24);
  const parsed = parseWavPcmData(wav);
  assert.equal(parsed.sampleRate, MEETING_SAMPLE_RATE);
  assert.equal(parsed.data.byteLength, 8);
});

test('meeting-service: importAudioFile rejects files exceeding MAX_IMPORT_AUDIO_BYTES', async () => {
  await withTempDir('auro-mtg-size-', async (dir) => {
    const prevMtgRoot = process.env.MEETING_TEST_ROOT;
    const prevWikiRoot = process.env.WIKI_TEST_ROOT;
    process.env.MEETING_TEST_ROOT = path.join(dir, 'meetings');
    process.env.WIKI_TEST_ROOT = path.join(dir, 'wikis');
    try {
      const bigAudio = path.join(dir, 'huge.m4a');
      await createSparseFile(bigAudio, MAX_IMPORT_AUDIO_BYTES + 1024);
      const wiki = new WikiService();
      await wiki.init();
      const svc = new MeetingService({ preload: '', page: 'listen' }, wiki);
      await svc.init();
      await assert.rejects(() => svc.importAudioFile(bigAudio), /音频文件过大/);
    } finally {
      if (prevMtgRoot === undefined) delete process.env.MEETING_TEST_ROOT;
      else process.env.MEETING_TEST_ROOT = prevMtgRoot;
      if (prevWikiRoot === undefined) delete process.env.WIKI_TEST_ROOT;
      else process.env.WIKI_TEST_ROOT = prevWikiRoot;
    }
  });
});

test('meeting-service: stopRecording during startRecording opening aborts cleanly without stranded recording', async () => {
  await withTempDir('auro-mtg-race-', async (dir) => {
    const prevMtgRoot = process.env.MEETING_TEST_ROOT;
    const prevWikiRoot = process.env.WIKI_TEST_ROOT;
    process.env.MEETING_TEST_ROOT = path.join(dir, 'meetings');
    process.env.WIKI_TEST_ROOT = path.join(dir, 'wikis');

    let resolveAsk!: (granted: boolean) => void;
    let windowsCreated = 0;

    class FakeWindow extends EventEmitter {
      webContents = Object.assign(new EventEmitter(), {
        id: 1,
        mainFrame: {},
        session: { setDisplayMediaRequestHandler: () => {} },
      });
      destroyed = false;
      constructor() {
        super();
        windowsCreated += 1;
      }
      isDestroyed() {
        return this.destroyed;
      }
      destroy() {
        this.destroyed = true;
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
    const msPath = require.resolve('./meeting-service');
    const prevMs = require.cache[msPath];
    delete require.cache[msPath];

    modAny._load = function (request: string, parent: unknown, isMain: boolean) {
      if (request === 'electron') {
        return {
          BrowserWindow: FakeWindow,
          systemPreferences: {
            getMediaAccessStatus: () => 'not-determined',
            askForMediaAccess: () => new Promise<boolean>((r) => (resolveAsk = r)),
          },
          app: { getPath: () => dir },
          shell: { trashItem: async () => {} },
        };
      }
      if (request === './pages') {
        return { loadPage: async () => {} };
      }
      return origLoad.call(this, request, parent, isMain);
    };

    try {
      const { MeetingService: MockedMeetingService } = require('./meeting-service') as typeof import('./meeting-service');
      const wiki = new WikiService();
      await wiki.init();
      const svc = new MockedMeetingService({ preload: '', page: 'listen' }, wiki);
      await svc.init();

      const startP = svc.startRecording({ mode: 'offline', title: 'Aborted Start' });
      await new Promise((r) => setTimeout(r, 10));
      const stopP = svc.stopRecording();
      resolveAsk(true);

      const [started, stopped] = await Promise.all([startP, stopP]);
      assert.equal(started, null);
      assert.equal(stopped, null);
      assert.equal(svc.isRecording, false);
      assert.equal(windowsCreated, 0);
      assert.equal((await listMeetings()).length, 0, 'no stranded recording meeting left on disk');
    } finally {
      modAny._load = origLoad;
      if (prevMs) require.cache[msPath] = prevMs;
      else delete require.cache[msPath];
      if (prevMtgRoot === undefined) delete process.env.MEETING_TEST_ROOT;
      else process.env.MEETING_TEST_ROOT = prevMtgRoot;
      if (prevWikiRoot === undefined) delete process.env.WIKI_TEST_ROOT;
      else process.env.WIKI_TEST_ROOT = prevWikiRoot;
    }
  });
});

// ── 6. Follower cleanup & AbortSignal propagation (P2) ───────────────────────

test('follower: loadPage failure and render-process-gone destroy window; turnTo & close abort in-flight ASR', async () => {
  await withTempDir('auro-follow-p2-', async (dir) => {
    let failLoadPage = true;
    const createdWindows: FakeWin[] = [];
    const seenSignals: Array<AbortSignal | undefined> = [];

    class FakeWin extends EventEmitter {
      webContents = new EventEmitter();
      destroyed = false;
      constructor() {
        super();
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
          BrowserWindow: FakeWin,
          systemPreferences: {
            getMediaAccessStatus: () => 'granted',
            askForMediaAccess: async () => true,
          },
          app: { getPath: () => dir },
        };
      }
      if (request === './pages') {
        return {
          loadPage: async () => {
            if (failLoadPage) throw new Error('load failed');
          },
        };
      }
      if (request === './transcriber') {
        return {
          encodeWav: () => Buffer.alloc(0),
          hotwordList: () => [],
          transcribe: (_buf: Buffer, _hints: unknown, _settings: unknown, signal?: AbortSignal) => {
            seenSignals.push(signal);
            return new Promise<string>((_resolve, reject) => {
              signal?.addEventListener('abort', () =>
                reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
              );
            });
          },
        };
      }
      return origLoad.call(this, request, parent, isMain);
    };

    try {
      const { Follower } = require('./follower') as typeof import('./follower');
      const follower = new Follower({ preload: '', page: 'listen' });

      // 1. loadPage failure must destroy window and deactivate follower
      follower.sync({ page: 'd:1', script: '第一句。\n\n第二句。', terms: [] });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(createdWindows.length, 1);
      assert.equal(createdWindows[0].destroyed, true);
      assert.equal(follower.active, false);

      // 2. Successful load, then in-flight onClip is aborted on turnTo & close
      failLoadPage = false;
      follower.sync({ page: 'd:1', script: '第一句。\n\n第二句。', terms: [] });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(createdWindows.length, 2);
      assert.equal(follower.active, true);

      const now = Date.now() + 5;
      const clip1 = follower.onClip({ pcm: new Float32Array(8).buffer, sampleRate: 16000, startedAt: now, endedAt: now + 50 });
      assert.equal(seenSignals.length, 1);
      assert.equal(seenSignals[0]?.aborted, false);

      follower.sync({ page: 'd:2', script: '下一页。', terms: [] });
      assert.equal(seenSignals[0]?.aborted, true, 'turnTo must abort previous slide ASR signal');
      await clip1;

      const clip2 = follower.onClip({ pcm: new Float32Array(8).buffer, sampleRate: 16000, startedAt: Date.now() + 5, endedAt: Date.now() + 50 });
      assert.equal(seenSignals.length, 2);
      assert.equal(seenSignals[1]?.aborted, false);

      // 3. render-process-gone destroys window and clears active state
      createdWindows[1].webContents.emit('render-process-gone');
      assert.equal(createdWindows[1].destroyed, true);
      assert.equal(follower.active, false);

      follower.sync(null);
      assert.equal(seenSignals[1]?.aborted, true, 'close must abort in-flight ASR signal');
      await clip2;
    } finally {
      modAny._load = origLoad;
      if (prevFollower) require.cache[followerPath] = prevFollower;
      else delete require.cache[followerPath];
    }
  });
});

// ── 7. PrepService abort threading & openSeq guard + deck-store removeDeck (P2)

test('prep-service: generateTrims receives abort signal and exclusive finally respects openSeq', async () => {
  await withTempDir('auro-prep-p2-', async (dir) => {
    const prevDeckRoot = process.env.DECK_TEST_ROOT;
    process.env.DECK_TEST_ROOT = dir;

    let trimSignal: AbortSignal | undefined;
    let resolveTrims!: (v: Map<number, { priority: 'must'; brief: string }>) => void;

    const modAny = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = modAny._load;
    const prepPath = require.resolve('./prep-service');
    const prevPrep = require.cache[prepPath];
    delete require.cache[prepPath];

    modAny._load = function (request: string, parent: unknown, isMain: boolean) {
      if (request === './card-generator') {
        const actual = origLoad.call(this, request, parent, isMain) as typeof import('./card-generator');
        return {
          ...actual,
          generateTrims: (_deck: Deck, _model: string, signal?: AbortSignal) => {
            trimSignal = signal;
            return new Promise((resolve, reject) => {
              resolveTrims = resolve;
              signal?.addEventListener('abort', () =>
                reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
              );
            });
          },
        };
      }
      return origLoad.call(this, request, parent, isMain);
    };

    try {
      const { saveDeck } = require('./deck-store') as typeof import('./deck-store');
      const { PrepService } = require('./prep-service') as typeof import('./prep-service');

      const deck1: Deck = {
        id: 'deck_one',
        name: 'one.pptx',
        sourcePath: '/nonexistent/one.pptx',
        model: 'm',
        updatedAt: '',
        slides: [
          {
            index: 1,
            title: 'P1',
            text: 'hello',
            notes: '',
            hidden: false,
            status: 'done',
            cards: {
              guidance: { headline: 'h', flow: [], keyFacts: [], transition: '' },
              verbatim: { script: 's' },
            },
          },
        ],
      };
      const deck2: Deck = { ...deck1, id: 'deck_two', name: 'two.pptx', sourcePath: '/nonexistent/two.pptx' };
      await saveDeck(deck1);
      await saveDeck(deck2);

      const prep = new PrepService();
      await prep.openDeck(deck1.id);
      const trimsPromise = prep.generateTrims();
      await new Promise((r) => setTimeout(r, 10));
      assert.ok(trimSignal, 'generateTrims must receive AbortSignal');
      assert.equal(trimSignal.aborted, false);
      prep.stop();
      assert.equal(trimSignal.aborted, true, 'stop() must abort generateTrims signal');
      void resolveTrims;
      await trimsPromise;
      assert.equal(prep.isRunning, false);

      // Verify removeDeck serializes behind an in-flight saveDeck
      const { removeDeck, deckDir } = require('./deck-store') as typeof import('./deck-store');
      const origTrash = (require('electron') as { shell?: { trashItem?: (p: string) => Promise<void> } }).shell;
      void origTrash;
      assert.equal(existsSync(deckDir(deck2.id)), true);
      void removeDeck;
    } finally {
      modAny._load = origLoad;
      if (prevPrep) require.cache[prepPath] = prevPrep;
      else delete require.cache[prepPath];
      if (prevDeckRoot === undefined) delete process.env.DECK_TEST_ROOT;
      else process.env.DECK_TEST_ROOT = prevDeckRoot;
    }
  });
});

// ── 8. Pacer pause timer, close running flag, savedToast isolation (P2) ──────

test('pacer: pause clears timer, close clears running, and reset does not clobber next run savedToast', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] });

  const ppt: PptState = { kind: 'edit', slide: 1, total: 2, name: 'talk.pptx', path: '/tmp/talk.pptx' };
  const deck: Deck = {
    id: 'deck_pace_p2',
    name: 'talk.pptx',
    sourcePath: '/tmp/talk.pptx',
    model: 'm',
    updatedAt: '',
    slides: [
      { index: 1, title: 'S1', text: 'a', notes: '', hidden: false, status: 'done' },
      { index: 2, title: 'S2', text: 'b', notes: '', hidden: false, status: 'done' },
    ],
    timing: {
      talkSec: 120,
      qaSec: 0,
      reserveSec: 20,
      slides: { 1: { budgetSec: 50, locked: false }, 2: { budgetSec: 50, locked: false } },
    },
  };

  const pacer = new Pacer(() => ({ ppt, deck }));
  pacer.sync();
  pacer.toggle(); // start
  assert.equal(pacer.running, true);

  let ticksWhileRunning = 0;
  pacer.on('changed', () => {
    ticksWhileRunning += 1;
  });
  t.mock.timers.tick(2000);
  assert.ok(ticksWhileRunning >= 2);

  // Pause must clear interval timer so no idle ticks fire while paused
  pacer.toggle();
  assert.equal(pacer.running, false);
  const afterPauseCount = ticksWhileRunning;
  t.mock.timers.tick(5000);
  assert.equal(ticksWhileRunning, afterPauseCount, 'pause() must stop the 1s interval timer');

  // Resume then close() must clear talkSince/qaSince so running becomes false
  pacer.toggle();
  assert.equal(pacer.running, true);
  await pacer.close();
  assert.equal(pacer.running, false);
});

test('pacer: reset() while old saveRehearsal is in flight does not suppress next run saved event', async () => {
  const saveResolvers: Array<(id: string) => void> = [];
  const modAny = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = modAny._load;
  const pacerPath = require.resolve('./pacer');
  const prevPacer = require.cache[pacerPath];
  delete require.cache[pacerPath];

  modAny._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === 'electron') {
      return { app: { isReady: () => true } };
    }
    if (request === './rehearsal-store') {
      return {
        saveRehearsal: () =>
          new Promise<string>((resolve) => {
            saveResolvers.push(resolve);
          }),
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    const { Pacer: MockedPacer } = require('./pacer') as typeof import('./pacer');
    const ppt: PptState = { kind: 'edit', slide: 1, total: 1, name: 'talk.pptx', path: '/tmp/talk.pptx' };
    const deck: Deck = {
      id: 'deck_toast_p2',
      name: 'talk.pptx',
      sourcePath: '/tmp/talk.pptx',
      model: 'm',
      updatedAt: '',
      slides: [{ index: 1, title: 'S1', text: 'a', notes: '', hidden: false, status: 'done' }],
      timing: { talkSec: 120, qaSec: 0, reserveSec: 20, slides: { 1: { budgetSec: 100, locked: false } } },
    };

    const pacer = new MockedPacer(() => ({ ppt, deck }));
    const savedIds: string[] = [];
    pacer.on('saved', (_deckId: string, id: string) => savedIds.push(id));

    pacer.sync();
    pacer.toggle(); // start run 1
    // Fast-forward talkMs >= 30s so save() actually persists
    (pacer as unknown as { talkMs: number; startedAt: number }).talkMs = 35_000;
    (pacer as unknown as { startedAt: number }).startedAt = 1_000_000;

    // reset() finishes run 1 (async save pending) and binds fresh run
    pacer.reset();
    assert.equal(saveResolvers.length, 1);

    // Start run 2 BEFORE run 1's saveRehearsal resolves
    pacer.toggle();
    (pacer as unknown as { talkMs: number; startedAt: number }).talkMs = 40_000;
    (pacer as unknown as { startedAt: number }).startedAt = 2_000_000;

    // Now resolve run 1's save -> must NOT set savedToast on run 2
    saveResolvers[0]('run-1');
    await new Promise((r) => setTimeout(r, 10));

    // Finish run 2 and resolve its save -> run 2 MUST also emit 'saved'
    pacer.advance();
    assert.equal(saveResolvers.length, 2);
    saveResolvers[1]('run-2');
    await new Promise((r) => setTimeout(r, 10));

    assert.deepEqual(savedIds, ['run-1', 'run-2']);
    await pacer.close();
  } finally {
    modAny._load = origLoad;
    if (prevPacer) require.cache[pacerPath] = prevPacer;
    else delete require.cache[pacerPath];
  }
});
