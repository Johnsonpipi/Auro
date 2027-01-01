import { setUiLocale } from './i18n';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { processMeetingTranscript, type MeetingLlmCaller } from './meeting-processor';
import { calibrateSessionTimestamps, mergeOnlineTranscriptClip, type TrackedHeardClip } from './meeting-service';
import { renderMeetingMarkdown } from './meeting-store';
import type { MeetingSession, MeetingTranscriptSegment } from './types';
import { WikiService } from './wiki-service';
import type { WikiLlmCaller } from './wiki-compiler';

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

    // Committing a second batch from the SAME meeting should update raw/sessions idempotently (no duplicate source row)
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

    // Studio Agent sync prefix (used by studio-service getWikiPrefixSync) AND async prefix
    // must both immediately surface the unresolved [待补方案] question!
    const syncPrefix = wikiService.getStudioPrefixSync(createdWiki.id);
    assert.match(syncPrefix, /已关联项目知识库目录/);
    assert.match(syncPrefix, /历次会议沉淀的待补问题与高频质疑/);
    assert.match(syncPrefix, /与联影 AI 模块的核心差异是什么/);

    const studioPrefix = await wikiService.getStudioPrefix(createdWiki.id);
    assert.equal(studioPrefix, syncPrefix);
  } finally {
    if (prev === undefined) delete process.env.WIKI_TEST_ROOT;
    else process.env.WIKI_TEST_ROOT = prev;
    await rm(dir, { recursive: true, force: true });
  }
});

test('mergeOnlineTranscriptClip deduplicates speakerphone echo regardless of mic/remote arrival order', () => {
  // Case A: mic arrives BEFORE remote -> remote upgrades existing segment in-place to 'other'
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

  // Case B: remote arrives BEFORE mic -> mic echo is dropped cleanly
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

  // Sub-150ms jitter is ignored
  calibrateSessionTimestamps(session, 100, slideMarks);
  assert.equal(session.segments[0].startMs, 7000);

  // 5-second permission prompt offset shifts everything cleanly and clamps >= 0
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
        facts: [], questions: [],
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
