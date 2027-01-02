import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import Module from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { setUiLocale } from './i18n';
import { LlmError } from './llm';
import { MEETING_SAMPLE_RATE, mixRawPcmFilesToWav } from './meeting-audio';
import {
  isRetryableMeetingLlmError,
  processMeetingTranscript,
  withMeetingLlmRetry,
  type MeetingLlmCaller,
} from './meeting-processor';
import {
  appendFailedRange,
  calibrateSessionTimestamps,
  deduplicateStereoBatchSegments,
  isSegmentEligibleForRetryReplacement,
  MeetingService,
  mergeOnlineTranscriptClip,
  mergeRetriedSegments,
  shouldBindLiveDeckToRecording,
  shouldIncludeLiveSlideTerms,
  type TrackedHeardClip,
} from './meeting-service';
import {
  createMeeting,
  loadMeeting,
  meetingAudioPath,
  meetingAudioUrl,
  meetingRawPcmPath,
  renderMeetingMarkdown,
  saveMeeting,
} from './meeting-store';
import { coachSettings, flushSettingsWrites, loadSettings, updateSettings } from './settings';
import { encodeWav, transcribe, TranscribeError, type TranscribeHints } from './transcriber';
import type { MeetingSession, MeetingTranscriptSegment, MemoryCandidate } from './types';
import type { WikiLlmCaller } from './wiki-compiler';
import { WikiService } from './wiki-service';
import { createWiki } from './wiki-store';

function makeSession(overrides: Partial<MeetingSession> = {}): MeetingSession {
  return {
    id: 'mtg_20261201_abc123',
    title: '示范学校需求评审会',
    mode: 'online',
    status: 'processing',
    projectId: null,
    startedAt: Date.UTC(2026, 11, 1, 2, 0, 0),
    durationMs: 600_000,
    hasAudio: true,
    audioFileName: 'audio.m4a',
    segments: [
      { id: 's1', speaker: 'other', startMs: 30_000, endMs: 42_000, text: '我们目前日均 图书 借书量 1200 例，交付周期必须压在 2 周内。', slideIndex: 3 },
      { id: 's2', speaker: 'other', startMs: 120_000, endMs: 132_000, text: '你们和联影的 AI 模块相比有什么差异？今天没讲透，下次补一下。', slideIndex: 6, starred: true },
    ],
    bookmarks: [{ id: 'b1', atMs: 120_000, note: '竞品对比没讲透', slideIndex: 6 }],
    summary: null,
    candidates: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

function makeSpeechPcm(seconds: number, sampleRate = MEETING_SAMPLE_RATE): Int16Array {
  const pcm = new Int16Array(Math.floor(seconds * sampleRate));
  for (let i = 0; i < pcm.length; i++) {
    pcm[i] = Math.round(Math.sin(i * 0.12) * 11000);
  }
  return pcm;
}

function makeTone(seconds: number, amplitude = 0.25, freqHz = 440, sampleRate = MEETING_SAMPLE_RATE): Int16Array {
  const n = Math.round(seconds * sampleRate);
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = Math.round(Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * amplitude * 32767);
  }
  return out;
}

function concatPcm(...parts: Int16Array[]): Int16Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Int16Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function makeCandidate(overrides: Partial<MemoryCandidate> = {}): MemoryCandidate {
  return {
    id: 'cand-1',
    kind: 'fact',
    status: 'pending',
    targetSlug: 'facts-and-metrics',
    title: '初始事实标题',
    content: '日均阅片量 1200 例',
    quoteStartMs: 10_000,
    ...overrides,
  };
}

const dummyLlm: MeetingLlmCaller = (async () => ({
  summary: {
    headline: '测试纪要',
    keyPoints: ['要点 A'],
    decisions: [],
    actionItems: [],
  },
  facts: [],
  questions: [],
})) as MeetingLlmCaller;

async function withTempMeetingEnv(
  prefix: string,
  fn: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  const keys = [
    'MEETING_TEST_ROOT',
    'WIKI_TEST_ROOT',
    'SETTINGS_TEST_ROOT',
    'GEMINI_API_KEY',
    'OPENAI_API_KEY',
    'ANTHROPIC_API_KEY',
  ] as const;
  const prev = new Map<string, string | undefined>();
  for (const k of keys) prev.set(k, process.env[k]);
  process.env.MEETING_TEST_ROOT = path.join(dir, 'meetings');
  process.env.WIKI_TEST_ROOT = path.join(dir, 'wikis');
  process.env.SETTINGS_TEST_ROOT = path.join(dir, 'settings');
  delete process.env.GEMINI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  try {
    await loadSettings();
    await updateSettings({ coach: { hotwords: '' } });
    await fn(dir);
  } finally {
    await flushSettingsWrites().catch(() => {});
    for (const [k, v] of prev.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await loadSettings().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
}

async function waitForMeetingStatus(
  id: string,
  targetStatuses: Array<MeetingSession['status']>,
  timeoutMs = 8000,
): Promise<MeetingSession> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const loaded = await loadMeeting(id);
    if (loaded && targetStatuses.includes(loaded.status)) {
      return loaded;
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  const last = await loadMeeting(id);
  throw new Error(`Timed out waiting for meeting ${id} status in [${targetStatuses.join(', ')}], got ${last?.status}`);
}

async function withMockedRecordingMeetingService(
  tmpRoot: string,
  fn: (MockedMeetingService: typeof MeetingService) => Promise<void>,
): Promise<void> {
  class FakeMeetingWindow extends EventEmitter {
    webContents = Object.assign(new EventEmitter(), {
      id: 1,
      mainFrame: {},
      session: { setDisplayMediaRequestHandler: () => {} },
    });
    destroyed = false;
    isDestroyed() {
      return this.destroyed;
    }
    destroy() {
      this.destroyed = true;
      this.emit('closed');
    }
    close() {
      this.destroy();
    }
  }

  const modAny = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = modAny._load;
  const svcPath = require.resolve('./meeting-service');
  const prevSvc = require.cache[svcPath];
  delete require.cache[svcPath];

  modAny._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === 'electron') {
      return {
        BrowserWindow: FakeMeetingWindow,
        systemPreferences: {
          getMediaAccessStatus: () => 'granted',
          askForMediaAccess: async () => true,
        },
        app: { getPath: () => tmpRoot },
        shell: { trashItem: async () => {} },
      };
    }
    if (request === './pages') {
      return { loadPage: async () => {} };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    const { MeetingService: Mocked } = require('./meeting-service') as typeof import('./meeting-service');
    await fn(Mocked);
  } finally {
    modAny._load = origLoad;
    if (prevSvc) require.cache[svcPath] = prevSvc;
    else delete require.cache[svcPath];
  }
}

// ── Core Meeting Processor, Transcript Merging, Timestamps & Locale ──────────

test('processMeetingTranscript extracts structured summary, facts with conflicts, and gap questions', async () => {
  const mockLlm: MeetingLlmCaller = async () =>
    ({
      summary: {
        headline: '客户明确日均 1200 例 图书 规模与 2 周交付诉求，要求下次补齐联影对比。',
        keyPoints: ['客户日均 图书 借书量 1200 例', '交付死线要求压在 2 周内'],
        decisions: ['下周五前提交定制对比材料'],
        actionItems: [{ text: '准备与联影 AI 模块的对比页', owner: '我方' }],
      },
      facts: [
        {
          targetSlug: 'facts-and-metrics',
          title: '客户日均 图书 借书量',
          content: '该院日均 图书 借书量约 1200 例。',
          quoteSeconds: 30,
          quoteText: '我们目前日均 图书 借书量 1200 例',
          conflictExistingClaim: '',
          conflictReason: '',
        },
        {
          targetSlug: 'stance-and-redlines',
          title: '客户交付周期硬约束',
          content: '客户明确要求交付周期压在 2 周内。',
          quoteSeconds: 35,
          quoteText: '交付周期必须压在 2 周内',
          conflictExistingClaim: '标准单校私有化交付周期为 4 周',
          conflictReason: '客户诉求 2 周短于现有标准 4 周口径',
        },
      ],
      questions: [
        {
          badge: '竞品对比',
          tag: 'gap',
          question: '与联影 AI 模块的核心差异是什么？',
          lead: '我们的优势在于跨厂商设备兼容与校内闭环微调能力。',
          items: ['不绑定单一图像硬件', '支持校内学科内容增量迭代'],
          note: '下次 PPT 需补充完整对比矩阵页',
          quoteSeconds: 120,
          quoteText: '你们和联影的 AI 模块相比有什么差异',
        },
      ],
    }) as any;

  const res = await processMeetingTranscript(makeSession(), null, mockLlm);
  assert.match(res.summary.headline, /1200 例/);
  assert.equal(res.candidates.length, 3);

  const conflictFact = res.candidates.find((c) => c.kind === 'fact' && c.conflictWarning);
  assert.ok(conflictFact);
  assert.equal(conflictFact.targetSlug, 'stance-and-redlines');
  assert.equal(conflictFact.quoteStartMs, 35_000);
  assert.match(conflictFact.conflictWarning!.existingClaim, /4 周/);

  const gapQ = res.candidates.find((c) => c.kind === 'question');
  assert.ok(gapQ);
  assert.equal(gapQ.tag, 'gap');
  assert.equal(gapQ.quoteStartMs, 120_000);
});

test('processMeetingTranscript runs chunked digestion when transcript exceeds single-pass threshold', async () => {
  const longSegments = Array.from({ length: 120 }, (_, i) => ({
    id: `s_${i}`,
    speaker: 'room' as const,
    startMs: i * 15_000,
    endMs: (i + 1) * 15_000,
    text: `第 ${i + 1} 段会议详细讨论记录：` + '客户提出了关于数据合规与部署架构的详细要求。'.repeat(12),
  }));

  let calls = 0;
  const mockLlm: MeetingLlmCaller = async (_sys, _parts, schema: any) => {
    calls += 1;
    if (schema?.properties?.digest) {
      return { digest: `[00:15] 客户关注数据合规与部署架构（第 ${calls} 段）` } as any;
    }
    return {
      summary: { headline: '超长会议完成分段汇总', keyPoints: ['数据合规'], decisions: [], actionItems: [] },
      facts: [],
      questions: [],
    } as any;
  };

  const res = await processMeetingTranscript(makeSession({ segments: longSegments, durationMs: 1_800_000 }), null, mockLlm);
  assert.ok(calls >= 3, `expected >= 2 chunk calls + 1 final call, got ${calls}`);
  assert.equal(res.summary.headline, '超长会议完成分段汇总');
});

test('Opt-3: withMeetingLlmRetry retries transient 429/503, fast-fails 400, and respects AbortSignal', async () => {
  assert.equal(isRetryableMeetingLlmError(new LlmError('rate limit', 429)), true);
  assert.equal(isRetryableMeetingLlmError(new LlmError('service unavailable', 503)), true);
  assert.equal(isRetryableMeetingLlmError(new LlmError('bad request', 400)), false);

  let attempts = 0;
  const ok = await withMeetingLlmRetry(
    async () => {
      attempts += 1;
      if (attempts === 1) throw new LlmError('too many requests', 429);
      if (attempts === 2) throw new LlmError('bad gateway', 502);
      return 'ok-after-retries';
    },
    { baseDelayMs: 5 },
  );
  assert.equal(ok, 'ok-after-retries');
  assert.equal(attempts, 3);

  let badAttempts = 0;
  await assert.rejects(
    () =>
      withMeetingLlmRetry(
        async () => {
          badAttempts += 1;
          throw new LlmError('invalid prompt', 400);
        },
        { baseDelayMs: 5 },
      ),
    (err: unknown) => err instanceof LlmError && err.status === 400,
  );
  assert.equal(badAttempts, 1);

  const ctrl = new AbortController();
  let abortAttempts = 0;
  setTimeout(() => ctrl.abort(), 15);
  await assert.rejects(
    () =>
      withMeetingLlmRetry(
        async () => {
          abortAttempts += 1;
          throw new LlmError('rate limit', 429);
        },
        { signal: ctrl.signal, baseDelayMs: 5000 },
      ),
    (err: unknown) => err instanceof Error && err.name === 'AbortError',
  );
  assert.equal(abortAttempts, 1);
});

test('WikiService.commitMeetingMemories writes facts, dedupes gap questions, archives session idempotently, and surfaces gaps to Studio prefix', async () => {
  const prev = process.env.WIKI_TEST_ROOT;
  const dir = await mkdtemp(path.join(os.tmpdir(), 'aside-mtg-wiki-'));
  process.env.WIKI_TEST_ROOT = dir;

  try {
    const wikiLlm: WikiLlmCaller = async (_sys, _parts, schema: any) => {
      if (schema?.properties?.pageUpdates) {
        return {
          summary: '补充客户 图书 规模数据',
          factCount: 1,
          pageUpdates: [
            {
              slug: 'facts-and-metrics',
              markdown: '# 核心数据与事实\n\n- 客户日均 图书 借书量 1200 例 [来源: 会议记录 2026-12-01 示范学校需求评审会]\n',
            },
          ],
          conflicts: [],
        } as any;
      }
      return {
        operations: [
          {
            action: 'create',
            targetId: '',
            badge: '待补方案',
            question: '与联影 AI 模块的核心差异是什么？',
            addedVariant: '',
            lead: '跨厂商兼容与校内闭环微调能力是核心差异。',
            items: ['支持多品牌 CT', '校内数据不出校微调'],
            note: '下次 PPT 补充对比矩阵',
          },
        ],
      } as any;
    };

    const wikiService = new WikiService(wikiLlm);
    const createdWiki = await wikiService.create({ name: '书社校区项目' });
    const session = makeSession({ projectId: createdWiki.id });
    const archiveMd = renderMeetingMarkdown(session);

    const first = await wikiService.commitMeetingMemories(createdWiki.id, {
      meetingId: session.id,
      meetingTitle: session.title,
      meetingDate: '2026-12-01',
      facts: [
        {
          id: 'mem_f1',
          targetSlug: 'facts-and-metrics',
          title: '客户日均 图书 借书量',
          content: '客户日均 图书 借书量 1200 例',
          quoteStartMs: 30_000,
        },
      ],
      questions: [
        {
          id: 'mem_q1',
          badge: '竞品对比',
          tag: 'gap',
          question: '与联影 AI 模块的核心差异是什么？',
          lead: '跨厂商兼容与校内闭环微调能力是核心差异。',
          items: ['支持多品牌 CT'],
          note: '下次 PPT 补充对比矩阵',
        },
      ],
      sessionArchiveMarkdown: archiveMd,
    });

    assert.equal(first.factCount, 1);
    assert.equal(first.qaCreated, 1);
    assert.ok(first.wiki);
    assert.equal(first.wiki.rawSources.filter((r) => r.id === `mtg-${session.id}`).length, 1);

    const second = await wikiService.commitMeetingMemories(createdWiki.id, {
      meetingId: session.id,
      meetingTitle: session.title,
      meetingDate: '2026-12-01',
      facts: [
        {
          id: 'mem_f2',
          targetSlug: 'facts-and-metrics',
          title: '补充事实',
          content: '追加一条补充事实',
        },
      ],
      questions: [],
      sessionArchiveMarkdown: archiveMd,
    });
    assert.equal(second.wiki!.rawSources.filter((r) => r.id === `mtg-${session.id}`).length, 1);

    // Studio Agent sync prefix must immediately surface the unresolved [待补方案] question
    const syncPrefix = wikiService.getStudioPrefixSync(createdWiki.id);
    assert.match(syncPrefix, /已关联项目知识库目录/);
    assert.match(syncPrefix, /历次会议沉淀的待补问题与高频质疑/);
    assert.match(syncPrefix, /与联影 AI 模块的核心差异是什么/);
  } finally {
    if (prev === undefined) delete process.env.WIKI_TEST_ROOT;
    else process.env.WIKI_TEST_ROOT = prev;
    await rm(dir, { recursive: true, force: true });
  }
});

test('mergeOnlineTranscriptClip deduplicates speakerphone echo regardless of mic/remote arrival order', () => {
  const segsA: MeetingTranscriptSegment[] = [];
  const clipsA: TrackedHeardClip[] = [];
  const t0 = 1_700_000_000_000;
  assert.equal(
    mergeOnlineTranscriptClip(segsA, clipsA, {
      channel: 'mic',
      startedAt: t0,
      endedAt: t0 + 3000,
      startMs: 1000,
      endMs: 4000,
      text: '你们私有化交付周期大概要多久',
      slideIndex: 2,
    }),
    'added',
  );
  assert.equal(segsA.length, 1);
  assert.equal(segsA[0].speaker, 'self');

  assert.equal(
    mergeOnlineTranscriptClip(segsA, clipsA, {
      channel: 'remote',
      startedAt: t0 + 100,
      endedAt: t0 + 3100,
      startMs: 1100,
      endMs: 4100,
      text: '你们私有化交付周期大概要多久？',
      slideIndex: 2,
    }),
    'upgraded',
  );
  assert.equal(segsA.length, 1);
  assert.equal(segsA[0].speaker, 'other');
  assert.equal(segsA[0].text, '你们私有化交付周期大概要多久？');

  const segsB: MeetingTranscriptSegment[] = [];
  const clipsB: TrackedHeardClip[] = [];
  assert.equal(
    mergeOnlineTranscriptClip(segsB, clipsB, {
      channel: 'remote',
      startedAt: t0,
      endedAt: t0 + 3000,
      startMs: 1000,
      endMs: 4000,
      text: '数据安全合规怎么保障？',
      slideIndex: 5,
    }),
    'added',
  );
  assert.equal(
    mergeOnlineTranscriptClip(segsB, clipsB, {
      channel: 'mic',
      startedAt: t0 + 80,
      endedAt: t0 + 2900,
      startMs: 1080,
      endMs: 3900,
      text: '数据安全合规怎么保障',
      slideIndex: 5,
    }),
    'dropped',
  );
  assert.equal(segsB.length, 1);
  assert.equal(segsB[0].speaker, 'other');
});

test('calibrateSessionTimestamps aligns segments, bookmarks, and slide marks to audio 0-second origin', () => {
  const session = makeSession({
    segments: [
      { id: 's1', speaker: 'other', startMs: 7000, endMs: 12000, text: '第一句', slideIndex: 1 },
      { id: 's2', speaker: 'self', startMs: 3000, endMs: 5000, text: '过早的一句', slideIndex: 1 },
    ],
    bookmarks: [{ id: 'b1', atMs: 8500, note: '重点', slideIndex: 1 }],
  });
  const slideMarks = [{ atMs: 6000, slideIndex: 2 }];

  calibrateSessionTimestamps(session, 100, slideMarks);
  assert.equal(session.segments[0].startMs, 7000);

  calibrateSessionTimestamps(session, 5000, slideMarks);
  assert.equal(session.segments[0].startMs, 2000);
  assert.equal(session.segments[0].endMs, 7000);
  assert.equal(session.segments[1].startMs, 0);
  assert.equal(session.segments[1].endMs, 2000);
  assert.equal(session.bookmarks[0].atMs, 3500);
  assert.equal(slideMarks[0].atMs, 1000);
});

test('English meeting notes preserve original speech and project data', async () => {
  setUiLocale('en');
  try {
    const session = makeSession();
    const res = await processMeetingTranscript(session, null, async (system, parts) => {
      assert.match(system, /idiomatic English/);
      assert.match(JSON.stringify(parts), /日均 图书 借书量 1200 例/);
      return {
        summary: { headline: 'Delivery review', keyPoints: ['Two weeks'], decisions: [], actionItems: [] },
        facts: [],
        questions: [],
      } as never;
    });
    const md = renderMeetingMarkdown({ ...session, summary: res.summary });
    assert.match(md, /## Meeting notes/);
    assert.match(md, /Delivery review/);
    assert.match(md, /## Transcript/);
    assert.match(md, /\[Them\]/);
    assert.ok(md.includes(session.segments[0].text));
    assert.ok(md.includes(session.title));
  } finally {
    setUiLocale('zh-CN');
  }
});

// ── Memory Commit, Concurrent Queue Merge & Abort Resilience ─────────────────

test('P2-3: MeetingService.commitMemories marks only applied QA candidates committed, leaves omitted pending for retry, and handles full 2-of-2 batch', async () => {
  await withTempMeetingEnv('auro-codex-commit-qa-', async () => {
    let qaCall = 0;
    const partialThenRetryLlm: WikiLlmCaller = async <T>() => {
      qaCall += 1;
      if (qaCall === 1) {
        return {
          operations: [
            {
              draftIndex: 1,
              action: 'create',
              targetId: '',
              badge: '数据安全',
              question: '病历数据会不会离开院内？',
              addedVariant: '',
              lead: '100% 院内私有化部署，绝不出院。',
              items: ['物理隔离', '三级等保'],
              note: '',
            },
          ],
        } as T;
      }
      return {
        operations: [
          {
            draftIndex: 1,
            action: 'create',
            targetId: '',
            badge: '交付周期',
            question: 'HIS 接口对接周期要多久？',
            addedVariant: '',
            lead: '标准 HL7/FHIR 适配器 2 周联调完成。',
            items: ['提供标准前置机'],
            note: '',
          },
        ],
      } as T;
    };

    const wikiSvc = new WikiService(partialThenRetryLlm);
    await wikiSvc.init();
    const project = await wikiSvc.create({ name: '三甲医院项目' });

    const mtgSvc = new MeetingService({ preload: '', page: 'listen' }, wikiSvc);
    const mtgNotices: Array<{ kind: string; text: string }> = [];
    mtgSvc.on('notice', (n: { kind: string; text: string }) => mtgNotices.push(n));

    const session = await createMeeting({
      id: 'mtg_20261209_qa001',
      title: '技术架构沟通会',
      mode: 'online',
      status: 'ready',
      projectId: project.id,
    });
    session.candidates = [
      {
        id: 'cand_q1',
        kind: 'question',
        status: 'pending',
        badge: '数据安全',
        question: '病历数据会不会离开院内？',
        lead: '院内私有化部署，绝不出院。',
        items: ['物理隔离'],
      },
      {
        id: 'cand_q2',
        kind: 'question',
        status: 'pending',
        badge: '交付周期',
        question: 'HIS 接口对接周期要多久？',
        lead: '2 周完成接口联调。',
        items: ['标准前置机'],
      },
    ];
    await saveMeeting(session);

    const partialRes = await mtgSvc.commitMemories(session.id, {
      projectId: project.id,
      candidateIds: ['cand_q1', 'cand_q2'],
    });
    assert.equal(partialRes.qaCreated, 1);
    assert.deepEqual(partialRes.appliedQaIds, ['cand_q1']);
    assert.equal(partialRes.skippedQaCount, 1);
    assert.ok(mtgNotices.some((n) => n.kind === 'warning' && n.text.includes('1 条问题未归档')));

    const afterPartial = await loadMeeting(session.id);
    assert.ok(afterPartial);
    assert.equal(afterPartial.candidates.find((c) => c.id === 'cand_q1')?.status, 'committed');
    assert.equal(afterPartial.candidates.find((c) => c.id === 'cand_q2')?.status, 'pending');

    const retryRes = await mtgSvc.commitMemories(session.id, {
      projectId: project.id,
      candidateIds: ['cand_q2'],
    });
    assert.equal(retryRes.qaCreated, 1);
    assert.deepEqual(retryRes.appliedQaIds, ['cand_q2']);
    assert.equal(retryRes.skippedQaCount, 0);
    assert.equal((await loadMeeting(session.id))?.candidates.find((c) => c.id === 'cand_q2')?.status, 'committed');

    const fullBatchLlm: WikiLlmCaller = async <T>() =>
      ({
        operations: [
          {
            draftIndex: 1,
            action: 'create',
            targetId: '',
            badge: '性能指标',
            question: '高并发下响应延迟是多少？',
            addedVariant: '',
            lead: 'P95 延迟控制在 800ms 以内。',
            items: ['本地量化加速'],
            note: '',
          },
          {
            draftIndex: 2,
            action: 'create',
            targetId: '',
            badge: '商务底线',
            question: '是否赠送免费二次开发？',
            addedVariant: '',
            lead: '标准版不含定制开发，定制需求单独评估人天。',
            items: ['标准接口免适配费'],
            note: '',
          },
        ],
      }) as T;

    const fullWikiSvc = new WikiService(fullBatchLlm);
    await fullWikiSvc.init();
    const fullMtgSvc = new MeetingService({ preload: '', page: 'listen' }, fullWikiSvc);
    const fullNotices: Array<{ kind: string; text: string }> = [];
    fullMtgSvc.on('notice', (n: { kind: string; text: string }) => fullNotices.push(n));

    const session2 = await createMeeting({
      id: 'mtg_20261209_qa002',
      title: '全量归档验证会',
      mode: 'offline',
      status: 'ready',
      projectId: project.id,
    });
    session2.candidates = [
      { id: 'cand_full_1', kind: 'question', status: 'pending', question: '高并发下响应延迟是多少？', lead: '800ms 以内。', items: ['本地加速'] },
      { id: 'cand_full_2', kind: 'question', status: 'pending', question: '是否赠送免费二次开发？', lead: '定制需求单算。', items: ['标准接口免费'] },
    ];
    await saveMeeting(session2);

    const fullRes = await fullMtgSvc.commitMemories(session2.id, {
      projectId: project.id,
      candidateIds: ['cand_full_1', 'cand_full_2'],
    });
    assert.equal(fullRes.qaCreated, 2);
    assert.deepEqual(fullRes.appliedQaIds, ['cand_full_1', 'cand_full_2']);
    assert.equal(fullRes.skippedQaCount, 0);
    assert.equal(fullNotices.filter((n) => n.kind === 'warning').length, 0);
  });
});

test('P1-17: runLlmPostProcessing & commitPipelineSession merge latest candidates and bookmarks inside lock', async () => {
  await withTempMeetingEnv('auro-p1-17-merge-', async () => {
    const wikiLlm: WikiLlmCaller = async (_sys, _parts, schema: any) => {
      if (schema?.properties?.pageUpdates) {
        return {
          summary: '入库事实',
          factCount: 1,
          pageUpdates: [
            {
              slug: 'facts-and-metrics',
              markdown: '# 核心数据与事实\n\n- 客户日均阅片量 1200 例 [来源: 会议]\n',
            },
          ],
          conflicts: [],
        } as any;
      }
      return { operations: [] } as any;
    };
    const wikiService = new WikiService(wikiLlm);
    await wikiService.init();
    const wiki = await wikiService.create({ name: '并发保护测试项目' });

    let releaseLlm!: () => void;
    let llmEntered!: () => void;
    const llmEnteredPromise = new Promise<void>((r) => {
      llmEntered = r;
    });
    const llmGate = new Promise<void>((r) => {
      releaseLlm = r;
    });

    const slowMeetingLlm: MeetingLlmCaller = async () => {
      llmEntered();
      await llmGate;
      return {
        summary: { headline: '新提炼的会议纪要', keyPoints: ['新要点 A'], decisions: [], actionItems: [] },
        facts: [
          {
            targetSlug: 'facts-and-metrics',
            title: '新提炼事实',
            content: '新提炼内容',
            quoteSeconds: 20,
            quoteText: '原话',
            conflictExistingClaim: '',
            conflictReason: '',
          },
        ],
        questions: [],
      } as any;
    };

    const svc = new MeetingService({ preload: '', page: 'listen' }, wikiService, slowMeetingLlm);
    await svc.init();

    const created = await createMeeting({
      mode: 'online',
      status: 'ready',
      title: '原始标题',
      projectId: wiki.id,
      startedAt: Date.now() - 60_000,
    });
    created.segments = [
      { id: 'seg-1', speaker: 'other', startMs: 10_000, endMs: 25_000, text: '日均阅片量 1200 例，需要两周交付。' },
    ];
    created.bookmarks = [{ id: 'bm-1', atMs: 10_000, note: '初始书签' }];
    created.candidates = [makeCandidate({ id: 'cand-old-1' }), makeCandidate({ id: 'cand-old-2', title: '第二条' })];
    await saveMeeting(created);

    const reprocessPromise = svc.reprocess(created.id);
    await llmEnteredPromise;

    await svc.updateCandidate(created.id, 'cand-old-1', { title: '用户编辑后的标题' });
    await svc.commitMemories(created.id, { projectId: wiki.id, candidateIds: ['cand-old-1'] });
    await svc.updateMeta(created.id, { title: '用户重命名后的标题' });
    const diskBeforeRelease = (await loadMeeting(created.id))!;
    diskBeforeRelease.bookmarks.push({ id: 'bm-2', atMs: 20_000, note: '并发新增书签' });
    await saveMeeting(diskBeforeRelease);

    releaseLlm();
    const finalSession = await reprocessPromise;
    assert.ok(finalSession);
    assert.equal(finalSession.title, '用户重命名后的标题');
    assert.equal(finalSession.bookmarks.length, 2);
    assert.ok(finalSession.bookmarks.some((b) => b.id === 'bm-2' && b.note === '并发新增书签'));

    const preservedCommitted = finalSession.candidates.find((c) => c.id === 'cand-old-1');
    assert.ok(preservedCommitted, 'committed candidate during LLM run must not be lost');
    assert.equal(preservedCommitted.status, 'committed');
    assert.equal(preservedCommitted.committedWikiId, wiki.id);
    assert.equal(preservedCommitted.title, '用户编辑后的标题');
    assert.ok(finalSession.candidates.some((c) => c.title === '新提炼事实' && c.status === 'pending'));

    const staleCopy = structuredClone(created);
    staleCopy.status = 'ready';
    staleCopy.candidates = [makeCandidate({ id: 'cand-old-1', status: 'pending', title: '过期标题' })];
    staleCopy.bookmarks = [{ id: 'bm-1', atMs: 10_000, note: '初始书签' }];
    const merged = await (svc as any).commitPipelineSession(staleCopy);
    const afterDirectMerge = merged.candidates.find((c: MemoryCandidate) => c.id === 'cand-old-1');
    assert.equal(afterDirectMerge?.status, 'committed');
    assert.equal(afterDirectMerge?.title, '用户编辑后的标题');
    assert.ok(merged.bookmarks.some((b: { id: string }) => b.id === 'bm-2'));
  });
});

test('meeting-service: inner AbortError during transcription records failedRange instead of truncating remaining slices', async () => {
  await withTempMeetingEnv('auro-mtg-abort-', async () => {
    const wiki = new WikiService();
    await wiki.init();

    let callCount = 0;
    const fakeTranscribe: typeof transcribe = async () => {
      callCount += 1;
      if (callCount <= 2) {
        throw Object.assign(new Error('inner abort'), { name: 'AbortError' });
      }
      return '第二段成功转写的文本';
    };

    const svc = new MeetingService({ preload: '', page: 'listen' }, wiki, dummyLlm, fakeTranscribe, 5);
    await svc.init();

    const session = await createMeeting({ mode: 'offline', status: 'failed', title: 'Timeout Test' });
    // ~60s of speech with a 3s silence gap in the middle so scanPcmFileSliceRanges produces >= 2 slices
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
    assert.equal(updated.status, 'failed');
    assert.ok(updated.failedRanges && updated.failedRanges.length >= 1);
    assert.ok(updated.segments.some((s) => s.text.includes('第二段成功转写')));
  });
});

test('meeting-service: inner AbortError during LLM reprocess marks failed instead of stranding in processing', async () => {
  await withTempMeetingEnv('auro-mtg-llm-abort-', async () => {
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
  });
});

// ── Issue #03: Context Isolation & ASR Provider Scoping ──────────────────────

test('Issue #03: imported audio & historical retranscribe NEVER leak active deck/PDF slideTerms', async () => {
  await withTempMeetingEnv('release-03-import-', async (dir) => {
    const wikiA = await createWiki({ name: '阿尔法绝密项目' });
    const wikiB = await createWiki({ name: '贝塔无关项目' });
    const wikiSvc = new WikiService();
    await wikiSvc.init();

    const capturedHints: TranscribeHints[] = [];
    const svc = new MeetingService(
      { preload: '', page: 'listen' },
      wikiSvc,
      dummyLlm,
      async (_wav, hints) => {
        capturedHints.push({ terms: [...hints.terms], previous: hints.previous });
        return '导入或重转写的一段正常讲话内容';
      },
      5,
    );
    await svc.init();

    svc.setPresentationContext({
      isPresenting: false,
      deckId: 'deck-alpha',
      deckName: 'DeckA商业机密汇报',
      slideIndex: 2,
      slideTerms: ['DeckA商业机密汇报', '核心壁垒架构', '年度营收3.8亿'],
      projectId: wikiA.id,
    });

    const wavPath = path.join(dir, 'unrelated-note.wav');
    const wavBuf = encodeWav(makeSpeechPcm(1.5).buffer as ArrayBuffer, MEETING_SAMPLE_RATE);
    await writeFile(wavPath, wavBuf);

    const importedUnlinked = await svc.importAudioFile(wavPath, { projectId: null, title: '无关录音导入' });
    const doneUnlinked = await waitForMeetingStatus(importedUnlinked.id, ['ready', 'failed']);
    assert.equal(doneUnlinked.status, 'ready');
    assert.equal(doneUnlinked.deckId, null);
    assert.equal(doneUnlinked.deckName, null);
    assert.ok(capturedHints.length >= 1);
    for (const h of capturedHints) {
      assert.deepEqual(h.terms, []);
    }

    capturedHints.length = 0;
    svc.setPresentationContext({ isPresenting: true });
    const importedProjB = await svc.importAudioFile(wavPath, { projectId: wikiB.id, title: '贝塔音频导入' });
    const doneProjB = await waitForMeetingStatus(importedProjB.id, ['ready', 'failed']);
    assert.equal(doneProjB.status, 'ready');
    assert.ok(capturedHints.length >= 1);
    for (const h of capturedHints) {
      assert.ok(h.terms.includes(wikiB.name));
      assert.equal(h.terms.includes('DeckA商业机密汇报'), false);
      assert.equal(h.terms.includes(wikiA.name), false);
    }

    capturedHints.length = 0;
    svc.setPresentationContext({
      isPresenting: true,
      deckId: 'deck-alpha',
      deckName: 'DeckA商业机密汇报',
      slideIndex: 4,
      slideTerms: ['LiveWorkspaceSecretTerm', 'DeckA商业机密汇报', '实时幻灯片机密'],
      projectId: wikiA.id,
    });

    const histSession = await createMeeting({
      id: '20261216-100000-hist01',
      title: '历史无关联会议',
      mode: 'offline',
      status: 'ready',
      projectId: null,
    });
    await writeFile(meetingAudioPath(histSession.id, 'audio.wav'), wavBuf);
    histSession.hasAudio = true;
    histSession.audioFileName = 'audio.wav';
    histSession.audioUrl = meetingAudioUrl(histSession.id, 'audio.wav');
    histSession.durationMs = 1500;
    await saveMeeting(histSession);

    const retranscribed = await svc.retranscribe(histSession.id);
    assert.equal(retranscribed?.status, 'ready');
    assert.ok(capturedHints.length >= 1);
    for (const h of capturedHints) {
      assert.deepEqual(h.terms, []);
    }

    capturedHints.length = 0;
    const histSameDeck = await createMeeting({
      id: '20261216-100001-hist02',
      title: '历史关联Deck会议',
      mode: 'offline',
      status: 'ready',
      projectId: wikiA.id,
      deckId: 'deck-alpha',
      deckName: 'DeckA商业机密汇报',
    });
    await writeFile(meetingAudioPath(histSameDeck.id, 'audio.wav'), wavBuf);
    histSameDeck.hasAudio = true;
    histSameDeck.audioFileName = 'audio.wav';
    histSameDeck.audioUrl = meetingAudioUrl(histSameDeck.id, 'audio.wav');
    histSameDeck.durationMs = 1500;
    await saveMeeting(histSameDeck);

    const retranscribedSameDeck = await svc.retranscribe(histSameDeck.id);
    assert.equal(retranscribedSameDeck?.status, 'ready');
    assert.ok(capturedHints.length >= 1);
    for (const h of capturedHints) {
      assert.ok(h.terms.includes(wikiA.name));
      assert.equal(h.terms.includes('LiveWorkspaceSecretTerm'), false);
      assert.equal(h.terms.includes('实时幻灯片机密'), false);
    }

    svc.shutdown();
  });
});

test('Issue #03: startRecording isolates unassociated/mismatched recordings from Deck A, and includes Deck A when actively presenting', async () => {
  await withTempMeetingEnv('release-03-live-', async (dir) => {
    const wikiA = await createWiki({ name: '阿尔法项目' });
    const wikiB = await createWiki({ name: '贝塔项目' });
    const wikiSvc = new WikiService();
    await wikiSvc.init();

    const editCtx = {
      isPresenting: false,
      deckId: 'deck-A',
      deckName: 'DeckA',
      slideIndex: 2,
      slideTerms: ['DeckA', 'SlideFactA'],
      projectId: wikiA.id,
    };
    const showCtx = { ...editCtx, isPresenting: true };
    assert.equal(shouldBindLiveDeckToRecording(null, editCtx), false);
    assert.equal(shouldBindLiveDeckToRecording(wikiB.id, editCtx), false);
    assert.equal(shouldBindLiveDeckToRecording(wikiA.id, editCtx), true);
    assert.equal(shouldBindLiveDeckToRecording(null, showCtx), true);
    assert.equal(shouldBindLiveDeckToRecording(wikiA.id, showCtx), true);
    assert.equal(shouldBindLiveDeckToRecording(wikiB.id, showCtx), false);
    assert.equal(shouldIncludeLiveSlideTerms({ mode: 'import', deckId: 'deck-A', projectId: wikiA.id }, showCtx), false);
    assert.equal(shouldIncludeLiveSlideTerms({ mode: 'online', deckId: null, projectId: null }, showCtx), false);
    assert.equal(shouldIncludeLiveSlideTerms({ mode: 'online', deckId: 'deck-A', projectId: wikiA.id }, showCtx), true);

    await withMockedRecordingMeetingService(dir, async (MockedMeetingService) => {
      const capturedHints: TranscribeHints[] = [];
      const svc = new MockedMeetingService(
        { preload: '/fake/preload.js', page: 'listen' },
        wikiSvc,
        dummyLlm,
        async (_wav, hints) => {
          capturedHints.push({ terms: [...hints.terms], previous: hints.previous });
          return '实时转写正常文本';
        },
        5,
      );
      await svc.init();

      const waitClips = async () => {
        const deadline = Date.now() + 2000;
        while (Date.now() < deadline && (svc.state().recording?.pendingClips ?? 0) > 0) {
          await new Promise((r) => setTimeout(r, 10));
        }
      };

      svc.setPresentationContext({
        isPresenting: false,
        deckId: 'deck-A',
        deckName: 'DeckA商业机密',
        slideIndex: 2,
        slideTerms: ['DeckA商业机密', '核心指标99.9%'],
        projectId: wikiA.id,
      });

      const unlinkedRec = await svc.startRecording({ mode: 'online', projectId: null, title: '不关联项目录音' });
      assert.ok(unlinkedRec);
      assert.equal(unlinkedRec.deckId, null);
      assert.equal(svc.state().recording?.slideIndex, null);
      svc.onListenerReady();
      svc.setPresentationContext({ isPresenting: false, slideIndex: 3, slideTerms: ['DeckA商业机密', '第3页保密内容'] });
      assert.equal(svc.state().recording?.slideIndex, null);

      const sampleBuf = makeSpeechPcm(1).buffer as ArrayBuffer;
      svc.onClip({
        pcm: sampleBuf,
        sampleRate: MEETING_SAMPLE_RATE,
        startedAt: unlinkedRec.startedAt + 500,
        endedAt: unlinkedRec.startedAt + 1500,
        channel: 'mic',
      });
      await waitClips();
      assert.deepEqual(capturedHints[0].terms, []);
      await svc.stopRecording({ skipFinalize: true });

      capturedHints.length = 0;
      const projBRec = await svc.startRecording({ mode: 'online', projectId: wikiB.id, title: '贝塔项目录音' });
      assert.ok(projBRec);
      assert.equal(projBRec.deckId, null);
      svc.onListenerReady();
      svc.onClip({
        pcm: sampleBuf,
        sampleRate: MEETING_SAMPLE_RATE,
        startedAt: projBRec.startedAt + 500,
        endedAt: projBRec.startedAt + 1500,
        channel: 'mic',
      });
      await waitClips();
      assert.deepEqual(capturedHints[0].terms, [wikiB.name]);
      await svc.stopRecording({ skipFinalize: true });

      capturedHints.length = 0;
      svc.setPresentationContext({
        isPresenting: true,
        deckId: 'deck-A',
        deckName: 'DeckA商业机密',
        slideIndex: 4,
        slideTerms: ['DeckA商业机密', '核心指标99.9%'],
        projectId: wikiA.id,
      });

      const presentingRec = await svc.startRecording({ mode: 'online', title: '正式汇报录音' });
      assert.ok(presentingRec);
      assert.equal(presentingRec.deckId, 'deck-A');
      assert.equal(presentingRec.projectId, wikiA.id);
      svc.onListenerReady();

      svc.onClip({
        pcm: sampleBuf,
        sampleRate: MEETING_SAMPLE_RATE,
        startedAt: presentingRec.startedAt + 500,
        endedAt: presentingRec.startedAt + 1500,
        channel: 'mic',
      });
      await waitClips();
      const presentingTerms: string[] = [...capturedHints[0].terms];
      assert.ok(presentingTerms.includes('DeckA商业机密'));
      assert.ok(presentingTerms.includes('核心指标99.9%'));
      assert.ok(presentingTerms.includes(wikiA.name));

      capturedHints.length = 0;
      svc.setPresentationContext({
        isPresenting: false,
        deckId: 'deck-B',
        deckName: 'UnrelatedDeckB',
        slideIndex: 1,
        slideTerms: ['UnrelatedDeckB', 'SecretFromB'],
        projectId: wikiB.id,
      });
      svc.onClip({
        pcm: sampleBuf,
        sampleRate: MEETING_SAMPLE_RATE,
        startedAt: presentingRec.startedAt + 2000,
        endedAt: presentingRec.startedAt + 3000,
        channel: 'mic',
      });
      await waitClips();
      const afterSwitchTerms: string[] = [...capturedHints[0].terms];
      assert.equal(afterSwitchTerms.includes('UnrelatedDeckB'), false);
      assert.equal(afterSwitchTerms.includes('SecretFromB'), false);
      await svc.stopRecording({ skipFinalize: true });

      capturedHints.length = 0;
      svc.setPresentationContext({
        isPresenting: false,
        deckId: 'deck-A',
        deckName: 'DeckA商业机密',
        slideIndex: 1,
        slideTerms: ['DeckA商业机密', '离线隔离验证词'],
        projectId: wikiA.id,
      });
      const offlineUnlinked = await svc.startRecording({ mode: 'offline', projectId: null, title: '线下无关联录音' });
      assert.ok(offlineUnlinked);
      svc.onListenerReady();
      svc.onPcmChunk({
        channel: 'mic',
        pcm: makeSpeechPcm(1.5).buffer as ArrayBuffer,
        sampleRate: MEETING_SAMPLE_RATE,
        startedAt: offlineUnlinked.startedAt + 100,
      });
      await svc.stopRecording();
      const offlineDone = await waitForMeetingStatus(offlineUnlinked.id, ['ready', 'failed']);
      assert.equal(offlineDone.status, 'ready');
      assert.equal(offlineDone.deckId, null);
      for (const h of capturedHints) {
        assert.equal(h.terms.includes('DeckA商业机密'), false);
        assert.equal(h.terms.includes('离线隔离验证词'), false);
      }

      capturedHints.length = 0;
      svc.setPresentationContext({
        isPresenting: true,
        deckId: 'deck-A',
        deckName: 'DeckA商业机密',
        slideIndex: 1,
        slideTerms: ['DeckA商业机密', '线下汇报专有词'],
        projectId: wikiA.id,
      });
      const offlinePresenting = await svc.startRecording({ mode: 'offline', title: '线下正式汇报' });
      assert.ok(offlinePresenting);
      svc.onListenerReady();
      svc.onPcmChunk({
        channel: 'mic',
        pcm: makeSpeechPcm(1.5).buffer as ArrayBuffer,
        sampleRate: MEETING_SAMPLE_RATE,
        startedAt: offlinePresenting.startedAt + 100,
      });
      await svc.stopRecording();
      const offlinePresDone = await waitForMeetingStatus(offlinePresenting.id, ['ready', 'failed']);
      assert.equal(offlinePresDone.status, 'ready');
      const offlinePresTerms: string[] = [...capturedHints[0].terms];
      assert.ok(offlinePresTerms.includes('DeckA商业机密'));
      assert.ok(offlinePresTerms.includes('线下汇报专有词'));

      svc.shutdown();
    });
  });
});

test('Issue #03: all 3 ASR providers (openai, qwen, gemini) omit context biasing when terms are empty and forward only scoped terms', async () => {
  await withTempMeetingEnv('release-03-asr-providers-', async () => {
    await updateSettings({
      apiKey: 'fake-gemini-key',
      coach: {
        openaiApiKey: 'fake-openai-key',
        qwenApiKey: 'fake-qwen-key',
      },
    });
    const wav = encodeWav(makeSpeechPcm(0.5).buffer as ArrayBuffer, MEETING_SAMPLE_RATE);

    const baseSettings = {
      ...coachSettings(),
      geminiModel: 'gemini-2.5-flash',
      openaiBaseUrl: 'https://api.example.com/v1',
      openaiModel: 'whisper-1',
      qwenBaseUrl: 'https://dashscope.example.com/compatible-mode/v1',
      qwenModel: 'qwen3-asr-flash',
      language: 'zh' as const,
      hotwords: '',
    };

    let openaiBody = '';
    const openaiRes = await transcribe(wav, { terms: [], previous: '' }, { ...baseSettings, provider: 'openai' }, {
      fetchImpl: (async (_url, init) => {
        openaiBody = Buffer.from(init?.body as Uint8Array).toString('utf8');
        return new Response(JSON.stringify({ text: '干净转写' }), { status: 200 });
      }) as typeof fetch,
    });
    assert.equal(openaiRes, '干净转写');
    assert.equal(openaiBody.includes('name="prompt"'), false);

    let qwenPayload: { messages: Array<{ role: string; content: unknown }> } | null = null;
    const qwenRes = await transcribe(wav, { terms: [], previous: '' }, { ...baseSettings, provider: 'qwen' }, {
      fetchImpl: (async (_url, init) => {
        qwenPayload = JSON.parse(String(init?.body ?? '{}'));
        return new Response(JSON.stringify({ choices: [{ message: { content: '百炼干净转写' } }] }), { status: 200 });
      }) as typeof fetch,
    });
    assert.equal(qwenRes, '百炼干净转写');
    assert.equal((qwenPayload as { messages: Array<{ role: string }> } | null)?.messages.some((m) => m.role === 'system'), false);

    let geminiPayloadStr = '';
    const sseGeminiResponse = (text: string) =>
      new Response(
        `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ text }) }] } }] })}\n\n`,
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    const geminiRes = await transcribe(wav, { terms: [], previous: '' }, { ...baseSettings, provider: 'gemini' }, {
      fetchImpl: (async (_url, init) => {
        geminiPayloadStr = String(init?.body ?? '');
        return sseGeminiResponse('Gemini干净转写');
      }) as typeof fetch,
    });
    assert.equal(geminiRes, 'Gemini干净转写');
    assert.equal(geminiPayloadStr.includes('词表（只用于写对名词'), false);

    let openaiScopedBody = '';
    await transcribe(wav, { terms: ['专属词A'], previous: '' }, { ...baseSettings, provider: 'openai' }, {
      fetchImpl: (async (_url, init) => {
        openaiScopedBody = Buffer.from(init?.body as Uint8Array).toString('utf8');
        return new Response(JSON.stringify({ text: 'ok' }), { status: 200 });
      }) as typeof fetch,
    });
    assert.ok(openaiScopedBody.includes('专属词A'));

    let qwenScopedBody = '';
    await transcribe(wav, { terms: ['专属词B'], previous: '' }, { ...baseSettings, provider: 'qwen' }, {
      fetchImpl: (async (_url, init) => {
        qwenScopedBody = String(init?.body ?? '');
        return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 });
      }) as typeof fetch,
    });
    assert.ok(qwenScopedBody.includes('专属词B'));

    let geminiScopedBody = '';
    await transcribe(wav, { terms: ['专属词C'], previous: '' }, { ...baseSettings, provider: 'gemini' }, {
      fetchImpl: (async (_url, init) => {
        geminiScopedBody = String(init?.body ?? '');
        return sseGeminiResponse('ok');
      }) as typeof fetch,
    });
    assert.ok(geminiScopedBody.includes('专属词C'));
  });
});

// ── Issue #04, P1 #3, Stereo Echo Dedup, Handle Safety & Crash Recovery ──────

test('Issue #04: appendFailedRange merges overlapping same-channel ranges only and keeps mic/remote distinct', () => {
  const session = { failedRanges: undefined } as unknown as MeetingSession;
  appendFailedRange(session, { startMs: 2000, endMs: 3000, error: 'e1', channel: 'mic' });
  appendFailedRange(session, { startMs: 2200, endMs: 3200, error: 'e2', channel: 'remote' });
  assert.equal(session.failedRanges?.length, 2);
  assert.equal(session.failedRanges?.[0].channel, 'mic');
  assert.equal(session.failedRanges?.[1].channel, 'remote');

  appendFailedRange(session, { startMs: 2800, endMs: 4000, error: 'e3', channel: 'mic' });
  assert.equal(session.failedRanges?.length, 2);
  assert.deepEqual(session.failedRanges?.[0], { startMs: 2000, endMs: 4000, error: 'e3', channel: 'mic' });

  appendFailedRange(session, { startMs: 4000, endMs: 5000, error: 'e4', channel: 'mic' });
  assert.equal(session.failedRanges?.length, 3);
});

test('Issue #04: dual-channel failed-range retry preserves opposite-channel starred segment on both failure and success', async () => {
  await withTempMeetingEnv('release-04-dual-', async () => {
    const wikiSvc = new WikiService();
    await wikiSvc.init();

    const session = await createMeeting({
      id: '20261216-110000-dual01',
      title: '双声道补转回归',
      mode: 'online',
      status: 'failed',
    });
    await writeFile(
      meetingAudioPath(session.id, 'audio.wav'),
      encodeWav(makeSpeechPcm(6).buffer as ArrayBuffer, MEETING_SAMPLE_RATE),
    );
    session.hasAudio = true;
    session.audioFileName = 'audio.wav';
    session.audioUrl = meetingAudioUrl(session.id, 'audio.wav');
    session.durationMs = 6000;
    session.segments = [
      {
        id: 'seg-other-starred',
        speaker: 'other',
        startMs: 500,
        endMs: 5800,
        text: '对方非常关键的商业条款说明',
        slideIndex: 1,
        starred: true,
      },
    ];
    session.failedRanges = [{ startMs: 2000, endMs: 2500, error: 'live mic 503', channel: 'mic' }];
    await saveMeeting(session);

    let mode: 'fail' | 'empty' | 'succeed' = 'fail';
    const svc = new MeetingService(
      { preload: '', page: 'listen' },
      wikiSvc,
      dummyLlm,
      async () => {
        if (mode === 'fail') throw new TranscribeError('upstream 503 again', 503);
        if (mode === 'empty') return '';
        return '我方在2秒处的简短插话';
      },
      1,
    );
    await svc.init();

    const afterFail = await svc.retranscribe(session.id, { onlyFailed: true });
    assert.ok(afterFail);
    assert.equal(afterFail.status, 'failed');
    assert.equal(afterFail.segments.length, 1);
    assert.equal(afterFail.segments[0].id, 'seg-other-starred');
    assert.equal(afterFail.segments[0].starred, true);
    assert.equal(afterFail.failedRanges?.[0].channel, 'mic');

    mode = 'empty';
    const afterEmpty = await svc.retranscribe(session.id, { onlyFailed: true });
    assert.ok(afterEmpty);
    assert.equal(afterEmpty.status, 'failed');
    assert.equal(afterEmpty.segments.length, 1);
    assert.equal(afterEmpty.segments[0].starred, true);

    mode = 'succeed';
    const afterSuccess = await svc.retranscribe(session.id, { onlyFailed: true });
    assert.ok(afterSuccess);
    assert.equal(afterSuccess.status, 'ready');
    assert.equal(afterSuccess.failedRanges, undefined);
    assert.equal(afterSuccess.segments.length, 2);
    assert.equal(afterSuccess.segments[0].id, 'seg-other-starred');
    assert.equal(afterSuccess.segments[0].starred, true);
    assert.equal(afterSuccess.segments[1].speaker, 'self');
    assert.equal(afterSuccess.segments[1].text, '我方在2秒处的简短插话');

    svc.shutdown();
  });
});

test('Issue #04: remote failure never deletes identical-span self segment, same-channel replacement preserves stars, and legacy untagged failedRanges stay safe', async () => {
  const selfExact: MeetingTranscriptSegment = {
    id: 'seg-self-exact',
    speaker: 'self',
    startMs: 2000,
    endMs: 2500,
    text: '我方同步发言',
    starred: true,
  };
  assert.equal(isSegmentEligibleForRetryReplacement(selfExact, { startMs: 2000, endMs: 2500, channel: 'remote' }), false);
  const mergedOpp = mergeRetriedSegments(
    [selfExact],
    [{ startMs: 2000, endMs: 2500, channel: 'remote' }],
    [{ id: 'seg-new-remote', speaker: 'other', startMs: 2000, endMs: 2500, text: '对方同时回应' }],
  );
  assert.equal(mergedOpp.length, 2);
  assert.ok(mergedOpp.some((s) => s.id === 'seg-self-exact' && s.starred === true));

  const mergedStarred = mergeRetriedSegments(
    [{ id: 'seg-old-mic', speaker: 'self', startMs: 2050, endMs: 2450, text: '残缺旧文本', starred: true }],
    [{ startMs: 2000, endMs: 2500, channel: 'mic' }],
    [{ id: 'seg-new-mic', speaker: 'self', startMs: 2000, endMs: 2500, text: '补全后的完整文本' }],
  );
  assert.equal(mergedStarred.length, 1);
  assert.equal(mergedStarred[0].starred, true);

  await withTempMeetingEnv('release-04-legacy-', async () => {
    const wikiSvc = new WikiService();
    await wikiSvc.init();

    const legacy = await createMeeting({
      id: '20261216-110500-legacy',
      title: '旧版无channel字段失败段',
      mode: 'offline',
      status: 'failed',
    });
    await writeFile(
      meetingAudioPath(legacy.id, 'audio.wav'),
      encodeWav(makeSpeechPcm(6).buffer as ArrayBuffer, MEETING_SAMPLE_RATE),
    );
    legacy.hasAudio = true;
    legacy.audioFileName = 'audio.wav';
    legacy.audioUrl = meetingAudioUrl(legacy.id, 'audio.wav');
    legacy.durationMs = 6000;
    legacy.segments = [
      { id: 'seg-long-room', speaker: 'room', startMs: 500, endMs: 5800, text: '一段跨越整段的完整记录', starred: true },
    ];
    legacy.failedRanges = [{ startMs: 2000, endMs: 2500, error: 'legacy timeout' }];
    await saveMeeting(legacy);

    let shouldFail = true;
    const svc = new MeetingService(
      { preload: '', page: 'listen' },
      wikiSvc,
      dummyLlm,
      async () => {
        if (shouldFail) throw new TranscribeError('still down', 503);
        return '补转的小片段';
      },
      1,
    );
    await svc.init();

    const afterFail = await svc.retranscribe(legacy.id, { onlyFailed: true });
    assert.equal(afterFail?.status, 'failed');
    assert.equal(afterFail?.segments.length, 1);
    assert.equal(afterFail?.segments[0].starred, true);

    shouldFail = false;
    const afterOk = await svc.retranscribe(legacy.id, { onlyFailed: true });
    assert.equal(afterOk?.status, 'ready');
    assert.equal(afterOk?.segments.length, 2);
    assert.ok(afterOk?.segments.some((s) => s.id === 'seg-long-room' && s.starred === true));
    assert.ok(afterOk?.segments.some((s) => s.text === '补转的小片段'));

    svc.shutdown();
  });
});

test('Issue #04: live online ASR failure records channel on failedRanges and multi-slice retry checkpoint never drops segments', async () => {
  await withTempMeetingEnv('release-04-live-channel-', async (dir) => {
    const wikiSvc = new WikiService();
    await wikiSvc.init();

    await withMockedRecordingMeetingService(dir, async (MockedMeetingService) => {
      const svc = new MockedMeetingService(
        { preload: '/fake/preload.js', page: 'listen' },
        wikiSvc,
        dummyLlm,
        async () => {
          throw new TranscribeError('bad mic chunk', 400);
        },
        1,
      );
      await svc.init();

      const rec = await svc.startRecording({ mode: 'online', projectId: null, title: '声道失败标记测试' });
      assert.ok(rec);
      svc.onListenerReady();
      const buf = makeSpeechPcm(1).buffer as ArrayBuffer;
      svc.onClip({
        pcm: buf,
        sampleRate: MEETING_SAMPLE_RATE,
        startedAt: rec.startedAt + 1000,
        endedAt: rec.startedAt + 2000,
        channel: 'mic',
      });
      svc.onClip({
        pcm: buf,
        sampleRate: MEETING_SAMPLE_RATE,
        startedAt: rec.startedAt + 1200,
        endedAt: rec.startedAt + 2200,
        channel: 'remote',
      });

      const deadline = Date.now() + 2000;
      while (Date.now() < deadline && (svc.state().recording?.pendingClips ?? 0) > 0) {
        await new Promise((r) => setTimeout(r, 10));
      }

      const active = svc.state().activeMeeting;
      assert.equal(active?.failedRanges?.length, 2);
      assert.deepEqual(active?.failedRanges?.map((r) => r.channel).sort(), ['mic', 'remote']);
      await svc.stopRecording({ skipFinalize: true });
      svc.shutdown();
    });

    const multi = await createMeeting({
      id: '20261216-111000-chkpt',
      title: '多段补转检查点保护',
      mode: 'online',
      status: 'failed',
    });
    await writeFile(
      meetingAudioPath(multi.id, 'audio.wav'),
      encodeWav(makeSpeechPcm(10).buffer as ArrayBuffer, MEETING_SAMPLE_RATE),
    );
    multi.hasAudio = true;
    multi.audioFileName = 'audio.wav';
    multi.audioUrl = meetingAudioUrl(multi.id, 'audio.wav');
    multi.durationMs = 10000;
    multi.segments = [
      { id: 'seg-other-anchor', speaker: 'other', startMs: 500, endMs: 9500, text: '全程对方核心发言', starred: true },
    ];
    multi.failedRanges = [
      { startMs: 1000, endMs: 1500, error: 'e1', channel: 'mic' },
      { startMs: 2500, endMs: 3000, error: 'e2', channel: 'mic' },
      { startMs: 4000, endMs: 4500, error: 'e3', channel: 'mic' },
      { startMs: 5500, endMs: 6000, error: 'e4', channel: 'mic' },
      { startMs: 7000, endMs: 7500, error: 'e5', channel: 'mic' },
    ];
    await saveMeeting(multi);

    let sliceCall = 0;
    let checkpointVerified = false;
    const svcMulti = new MeetingService(
      { preload: '', page: 'listen' },
      wikiSvc,
      dummyLlm,
      async () => {
        sliceCall += 1;
        if (sliceCall === 9) {
          const onDisk = await loadMeeting(multi.id);
          assert.ok(onDisk);
          assert.ok(onDisk.segments.some((s) => s.id === 'seg-other-anchor' && s.starred === true));
          assert.ok(onDisk.failedRanges?.every((r) => r.channel === 'mic'));
          checkpointVerified = true;
        }
        throw new TranscribeError('all slices fail', 503);
      },
      1,
    );
    await svcMulti.init();
    const res = await svcMulti.retranscribe(multi.id, { onlyFailed: true });
    assert.equal(checkpointVerified, true);
    assert.equal(res?.status, 'failed');
    assert.equal(res?.segments.length, 1);
    assert.equal(res?.segments[0].starred, true);
    assert.equal(res?.failedRanges?.length, 5);
    svcMulti.shutdown();
  });
});

test('P1 #3: full retranscribe preserves previous transcript & stars on all-empty ASR and on partial failure', async () => {
  await withTempMeetingEnv('auro-p1-3-retrans-', async () => {
    const emptySvc = new MeetingService({ preload: '', page: 'prep' }, new WikiService(), dummyLlm, async () => '   ', 5);
    const sEmpty = await createMeeting({ title: '空识别保护测试', mode: 'offline' });
    const wav3s = encodeWav(makeSpeechPcm(3).buffer as ArrayBuffer, MEETING_SAMPLE_RATE);
    await writeFile(meetingAudioPath(sEmpty.id, 'audio.wav'), wav3s);
    sEmpty.hasAudio = true;
    sEmpty.audioFileName = 'audio.wav';
    sEmpty.durationMs = 3000;
    sEmpty.status = 'ready';
    sEmpty.segments = [
      { id: 'seg_orig_empty', speaker: 'room', startMs: 0, endMs: 2900, text: '原有完整会议记录绝不可被空转写抹除。', starred: true },
    ];
    await saveMeeting(sEmpty);

    const afterEmpty = await emptySvc.retranscribe(sEmpty.id, { onlyFailed: false });
    assert.ok(afterEmpty);
    assert.equal(afterEmpty.status, 'failed');
    assert.equal(afterEmpty.segments.length, 1);
    assert.equal(afterEmpty.segments[0].id, 'seg_orig_empty');
    assert.equal(afterEmpty.segments[0].starred, true);
    assert.match(afterEmpty.error ?? '', /已保留原有转写记录/);

    const combined = concatPcm(
      makeSpeechPcm(28),
      new Int16Array(Math.round(1.5 * MEETING_SAMPLE_RATE)),
      makeSpeechPcm(26),
    );
    let callCount = 0;
    const partialSvc = new MeetingService(
      { preload: '', page: 'prep' },
      new WikiService(),
      dummyLlm,
      async () => {
        callCount += 1;
        if (callCount === 1) return '前半段最新转写内容。';
        throw new Error('503 Service Unavailable');
      },
      5,
    );

    const sPartial = await createMeeting({ title: '部分失败保护测试', mode: 'offline' });
    await writeFile(
      meetingAudioPath(sPartial.id, 'audio.wav'),
      encodeWav(combined.buffer as ArrayBuffer, MEETING_SAMPLE_RATE),
    );
    sPartial.hasAudio = true;
    sPartial.audioFileName = 'audio.wav';
    sPartial.durationMs = Math.round((combined.length / MEETING_SAMPLE_RATE) * 1000);
    sPartial.status = 'ready';
    sPartial.segments = [
      { id: 'seg_old_1', speaker: 'room', startMs: 0, endMs: 28_000, text: '旧前半段内容。', starred: true },
      { id: 'seg_old_2', speaker: 'room', startMs: 29_500, endMs: 55_500, text: '旧后半段重要结论必须保留。', starred: true },
    ];
    await saveMeeting(sPartial);

    const afterPartial = await partialSvc.retranscribe(sPartial.id, { onlyFailed: false });
    assert.ok(afterPartial);
    assert.equal(afterPartial.status, 'failed');
    assert.equal(afterPartial.segments.length, 2);
    assert.equal(afterPartial.segments[0].text, '前半段最新转写内容。');
    assert.equal(afterPartial.segments[0].starred, true);
    assert.equal(afterPartial.segments[1].id, 'seg_old_2');
    assert.equal(afterPartial.segments[1].starred, true);
  });
});

test('P1-19: MeetingService.transcribePcmSourceAndProcess closes fhLeft if opening fhRight fails', async () => {
  await withTempMeetingEnv('auro-p1-19-svc-fh-', async (dir) => {
    const micPath = path.join(dir, 'svc-mic.pcm');
    const remPath = path.join(dir, 'svc-rem.pcm');
    const stereoWavPath = path.join(dir, 'svc-stereo.wav');
    const tone = Buffer.from(makeTone(1.5, 0.25).buffer);
    await writeFile(micPath, tone);
    await writeFile(remPath, tone);
    const stereoInfo = await mixRawPcmFilesToWav({
      micPath,
      remotePath: remPath,
      outWavPath: stereoWavPath,
      sampleRate: MEETING_SAMPLE_RATE,
      stereo: true,
    });
    assert.ok(stereoInfo);

    const modAny = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = modAny._load;
    const svcPath = require.resolve('./meeting-service');
    const prevSvc = require.cache[svcPath];
    delete require.cache[svcPath];

    const realFsPromises = require('fs/promises') as typeof import('fs/promises');
    const openRightChecked = new Set<string>();
    const openHandles = new Set<string>();
    let failRightOpen = true;

    modAny._load = function (request: string, parent: unknown, isMain: boolean) {
      if (request === 'fs/promises') {
        return {
          ...realFsPromises,
          open: async (filePath: string, flags?: string) => {
            const base = path.basename(String(filePath));
            if (failRightOpen && base.startsWith('aside-ch-r-') && flags === 'r') {
              openRightChecked.add(base);
              throw Object.assign(new Error('Injected EMFILE on right split track'), { code: 'EMFILE' });
            }
            const realFh = await realFsPromises.open(filePath, flags as never);
            const tag = `${base}:${flags ?? 'r'}`;
            openHandles.add(tag);
            return new Proxy(realFh, {
              get(target, prop, receiver) {
                if (prop === 'close') {
                  return async () => {
                    openHandles.delete(tag);
                    return target.close();
                  };
                }
                const val = Reflect.get(target, prop, receiver);
                return typeof val === 'function' ? val.bind(target) : val;
              },
            });
          },
        };
      }
      return origLoad.call(this, request, parent, isMain);
    };

    try {
      const { MeetingService: MockedMeetingService } = require('./meeting-service') as typeof import('./meeting-service');
      const wiki = new WikiService();
      await wiki.init();
      const svc = new MockedMeetingService({ preload: '', page: 'listen' }, wiki, undefined, async () => 'text', 5);
      await svc.init();
      const session = await createMeeting({ mode: 'online', status: 'transcribing', title: '双轨句柄泄漏回归' });
      await assert.rejects(
        () => (svc as any).transcribePcmSourceAndProcess(session, stereoInfo, [], undefined, {}),
        /EMFILE/,
      );
      assert.ok(openRightChecked.size >= 1);
      assert.equal(openHandles.size, 0, 'fhLeft must be closed when fhRight open throws');
    } finally {
      failRightOpen = false;
      modAny._load = origLoad;
      if (prevSvc) require.cache[svcPath] = prevSvc;
      else delete require.cache[svcPath];
    }
  });
});

test('P2-20: deduplicateStereoBatchSegments and stereo batch retranscribe drop speakerphone self echoes while keeping stars', async () => {
  const input: MeetingTranscriptSegment[] = [
    { id: 's1', speaker: 'other', startMs: 1_000, endMs: 9_000, text: '你们的私有化部署方案具体多久可以上线交付？' },
    { id: 's2', speaker: 'self', startMs: 1_100, endMs: 8_900, text: '你们的私有化部署方案具体多久可以上线交付', starred: true },
    { id: 's3', speaker: 'self', startMs: 5_000, endMs: 6_000, text: '好的' },
    { id: 's4', speaker: 'self', startMs: 10_000, endMs: 16_000, text: '标准单院私有化交付周期是三周左右，包含安全验收。' },
  ];
  const deduped = deduplicateStereoBatchSegments(input);
  assert.equal(deduped.length, 3);
  assert.equal(deduped[0].speaker, 'other');
  assert.equal(deduped[0].starred, true);
  assert.equal(deduped[1].text, '好的');
  assert.equal(deduped[2].speaker, 'self');

  await withTempMeetingEnv('auro-p2-20-stereo-echo-', async (dir) => {
    const wiki = new WikiService();
    await wiki.init();

    const sampleRate = MEETING_SAMPLE_RATE;
    const totalSamples = sampleRate * 51;
    const micPcm = new Int16Array(totalSamples);
    const remPcm = new Int16Array(totalSamples);
    micPcm.set(makeTone(25.0, 0.25, 440), 0);
    remPcm.set(makeTone(25.0, 0.25, 660), 0);
    micPcm.set(makeTone(22.0, 0.25, 520), sampleRate * 29);

    const micPath = path.join(dir, 'src.mic.pcm');
    const remPath = path.join(dir, 'src.rem.pcm');
    await writeFile(micPath, Buffer.from(micPcm.buffer));
    await writeFile(remPath, Buffer.from(remPcm.buffer));

    const session = await createMeeting({ mode: 'online', status: 'failed', title: '立体声回声去重测试' });
    const stereoAudioPath = meetingAudioPath(session.id, 'audio.wav');
    await mixRawPcmFilesToWav({ micPath, remotePath: remPath, outWavPath: stereoAudioPath, sampleRate, stereo: true });
    session.hasAudio = true;
    session.audioFileName = 'audio.wav';
    await saveMeeting(session);

    const fakeTranscripts = [
      '请问这个私有化方案支持国产化芯片部署吗？',
      '请问这个私有化方案支持国产化芯片部署吗？',
      '完全支持鲲鹏和海光平台，已有三家三甲医院落地。',
    ];
    let idx = 0;
    const svc = new MeetingService({ preload: '', page: 'listen' }, wiki, dummyLlm, async () => fakeTranscripts[idx++] ?? '', 5);
    await svc.init();

    const updated = await svc.retranscribe(session.id);
    assert.ok(updated);
    assert.equal(updated.status, 'ready');
    assert.equal(updated.segments.length, 2);
    assert.equal(updated.segments[0].speaker, 'other');
    assert.equal(updated.segments[1].speaker, 'self');
  });
});

test('P2-5, P2-6 & P2-7: updateMeta does not block behind transcription, checkpoints persist mid-run, and crash recovery restores slideTimeline', async (t) => {
  if (!existsSync('/usr/bin/afconvert')) {
    t.skip('macOS afconvert not available');
    return;
  }
  await withTempMeetingEnv('live-p2-meta-', async () => {
    const wiki = new WikiService();
    const project = await createWiki({ name: '星图Alpha项目', description: '测试并发归属项目' });

    const parts: Int16Array[] = [];
    for (let i = 0; i < 5; i++) {
      parts.push(makeTone(28, 0.2));
      if (i < 4) parts.push(new Int16Array(Math.round(2 * MEETING_SAMPLE_RATE)));
    }
    const pcm = concatPcm(...parts);

    const session = await createMeeting({
      id: '20261213-010000-chkpt',
      title: '初始标题',
      mode: 'offline',
      status: 'failed',
    });
    await writeFile(meetingRawPcmPath(session.id, 'mic'), Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength));
    (session as typeof session & { slideTimeline?: Array<{ atMs: number; slideIndex: number }> }).slideTimeline = [
      { atMs: 0, slideIndex: 2 },
      { atMs: 55_000, slideIndex: 5 },
    ];
    await saveMeeting(session);

    let pauseSlice1!: () => void;
    let slice1Reached!: () => void;
    const slice1Started = new Promise<void>((r) => {
      slice1Reached = r;
    });
    let calls = 0;
    let seenLlmTitle = '';
    let seenLlmWikiName = false;
    let checkpointSeenAfterSlice4 = 0;

    const svc = new MeetingService(
      { preload: '', page: 'listen' },
      wiki,
      (async (_sys, partsArg) => {
        const promptText = partsArg.map((p) => ('text' in p ? p.text : '')).join('\n');
        seenLlmTitle = promptText.includes('并发重命名标题') ? '并发重命名标题' : '';
        seenLlmWikiName = promptText.includes('星图Alpha项目');
        return {
          summary: { headline: 'ok', keyPoints: [], decisions: [], actionItems: [] },
          facts: [],
          questions: [],
        } as never;
      }),
      async () => {
        calls += 1;
        if (calls === 1) {
          slice1Reached();
          await new Promise<void>((r) => {
            pauseSlice1 = r;
          });
        }
        if (calls === 5) {
          const midDisk = await loadMeeting(session.id);
          checkpointSeenAfterSlice4 = midDisk?.segments.length ?? 0;
        }
        return `第 ${calls} 段文字`;
      },
      1,
    );

    const jobPromise = svc.retranscribe(session.id);
    await slice1Started;

    const metaStart = Date.now();
    const updated = await svc.updateMeta(session.id, { title: '并发重命名标题', projectId: project.id });
    assert.ok(Date.now() - metaStart < 500, 'updateMeta must not block on transcription job');
    assert.equal(updated?.title, '并发重命名标题');
    assert.equal(updated?.projectId, project.id);

    pauseSlice1();
    const done = await jobPromise;
    assert.ok(done);
    assert.equal(done.status, 'ready');
    assert.equal(done.title, '并发重命名标题');
    assert.equal(done.projectId, project.id);
    assert.equal(seenLlmTitle, '并发重命名标题');
    assert.equal(seenLlmWikiName, true);
    assert.ok(checkpointSeenAfterSlice4 >= 4);
    assert.equal(done.segments[0].slideIndex, 2);
    assert.ok(done.segments.some((s) => s.slideIndex === 5));
    assert.equal(done.hasAudio, true);
    assert.equal(done.audioUrl, meetingAudioUrl(session.id, 'audio.m4a'));
  });
});
