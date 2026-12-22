import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { deckDir, loadDeck, saveDeck } from './deck-store';
import { MEETING_SAMPLE_RATE } from './meeting-audio';
import { MeetingService } from './meeting-service';
import { createMeeting, loadMeeting, meetingAudioPath, saveMeeting } from './meeting-store';
import { updateSettings } from './settings';
import { StudioService } from './studio-service';
import { loadStudioProject, saveStudioProject, writeDeckHtmlFromProject } from './studio-store';
import { encodeWav } from './transcriber';
import type { Deck, MeetingSession, SlideCards, StudioProject, WikiDetail } from './types';
import { applyConflictResolution, type WikiLlmCaller } from './wiki-compiler';
import { WikiService } from './wiki-service';
import { loadWiki, loadWikiChatStore, readWikiRawFile } from './wiki-store';

async function withTempRoots(
  prefix: string,
  fn: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  const keys = [
    'MEETING_TEST_ROOT',
    'WIKI_TEST_ROOT',
    'DECK_TEST_ROOT',
    'STUDIO_TEST_ROOT',
    'SETTINGS_TEST_ROOT',
    'GEMINI_API_KEY',
    'OPENAI_API_KEY',
    'ANTHROPIC_API_KEY',
  ] as const;
  const prev = new Map<string, string | undefined>();
  for (const k of keys) prev.set(k, process.env[k]);

  process.env.MEETING_TEST_ROOT = path.join(dir, 'meetings');
  process.env.WIKI_TEST_ROOT = path.join(dir, 'wikis');
  process.env.DECK_TEST_ROOT = path.join(dir, 'decks');
  process.env.STUDIO_TEST_ROOT = path.join(dir, 'studio');
  process.env.SETTINGS_TEST_ROOT = path.join(dir, 'settings');
  delete process.env.GEMINI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;

  try {
    await updateSettings({ coach: { hotwords: '' } });
    await fn(dir);
  } finally {
    for (const [k, v] of prev.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await rm(dir, { recursive: true, force: true });
  }
}

function makeSpeechPcm(seconds: number, sampleRate = MEETING_SAMPLE_RATE): Int16Array {
  const pcm = new Int16Array(Math.floor(seconds * sampleRate));
  for (let i = 0; i < pcm.length; i++) {
    pcm[i] = Math.round(Math.sin(i * 0.12) * 11000);
  }
  return pcm;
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
    await new Promise((r) => setTimeout(r, 20));
  }
  const last = await loadMeeting(id);
  throw new Error(`Timed out waiting for meeting ${id} status in [${targetStatuses.join(', ')}], got ${last?.status}`);
}

const dummyMeetingLlm = (async () => ({
  summary: { headline: '纪要', keyPoints: [], decisions: [], actionItems: [] },
  facts: [],
  questions: [],
})) as import('./meeting-processor').MeetingLlmCaller;

const dummyWin = { preload: '', page: 'prep' as const };

function makeCards(headline: string, script: string): SlideCards {
  return {
    guidance: { headline, flow: ['要点一'], keyFacts: [], transition: '' },
    verbatim: { script, forSec: 25 },
  };
}

// ── P1 #1: Full retranscribe failure must preserve previous segments & stars ──

test('P1 #1: full retranscribe failure preserves existing transcript segments and starred highlights', async () => {
  await withTempRoots('auro-audit-p1-1-', async () => {
    const wikiService = new WikiService();
    const meetingService = new MeetingService(
      dummyWin,
      wikiService,
      dummyMeetingLlm,
      async () => {
        throw new Error('503 Service Unavailable');
      },
      5,
    );

    const session = await createMeeting({ title: '客户评审会', mode: 'offline' });
    const wavBuf = encodeWav(makeSpeechPcm(3).buffer as ArrayBuffer, MEETING_SAMPLE_RATE);
    const audioFile = meetingAudioPath(session.id, 'audio.wav');
    await writeFile(audioFile, wavBuf);

    session.audioFileName = path.basename(audioFile);
    session.durationMs = 3000;
    session.status = 'ready';
    session.segments = [
      {
        id: 'seg_keep_1',
        speaker: 'other',
        startMs: 0,
        endMs: 2800,
        text: '这是原有的重要会议转写记录，绝不能被失败的重转清空。',
        starred: true,
      },
    ];
    await saveMeeting(session);

    await meetingService.retranscribe(session.id, { onlyFailed: false });
    const after = await waitForMeetingStatus(session.id, ['failed', 'ready']);

    assert.equal(after.segments.length, 1);
    assert.equal(after.segments[0].id, 'seg_keep_1');
    assert.equal(after.segments[0].text, '这是原有的重要会议转写记录，绝不能被失败的重转清空。');
    assert.equal(after.segments[0].starred, true);
    assert.match(after.error ?? '', /已保留原有转写记录/);
    assert.ok(existsSync(audioFile), 'original audio file should remain intact');
  });
});

// ── P1 #2: Unchecked meeting content must NOT leak into project wiki by default ──

test('P1 #2: committing selected memories does not archive unchecked transcript content by default', async () => {
  await withTempRoots('auro-audit-p1-2-', async () => {
    const wikiLlm: WikiLlmCaller = async (_sys, parts, schema: any) => {
      if (schema?.properties?.pageUpdates) {
        const promptText = parts.map((p) => ('text' in p ? p.text : '')).join('\n');
        if (promptText.includes('内部机密底价')) {
          return {
            summary: '写入立场底线',
            factCount: 1,
            pageUpdates: [
              {
                slug: 'stance-and-redlines',
                markdown: '# 立场与底线红线\n\n- 内部机密底价是 38 万 [来源: 会议记录 2026-12-01 商务对齐会]\n',
              },
            ],
            conflicts: [],
          } as any;
        }
        return {
          summary: '写入已勾选事实',
          factCount: 1,
          pageUpdates: [
            {
              slug: 'facts-and-metrics',
              markdown: '# 核心数据与事实\n\n- 客户验收节点定在 Q3 末 [来源: 会议记录 2026-12-01 商务对齐会]\n',
            },
          ],
          conflicts: [],
        } as any;
      }
      return { operations: [] } as any;
    };

    const wikiService = new WikiService(wikiLlm);
    const meetingService = new MeetingService(dummyWin, wikiService, dummyMeetingLlm);
    const wiki = await wikiService.create({ name: '星湾书社专项' });

    const session = await createMeeting({ title: '商务对齐会', mode: 'offline', projectId: wiki.id });
    session.status = 'ready';
    session.segments = [
      { id: 's1', speaker: 'other', startMs: 0, endMs: 5000, text: '客户验收节点定在 Q3 末。' },
      { id: 's2', speaker: 'self', startMs: 5000, endMs: 12000, text: '内部机密底价是 38 万，绝对不要对外提。' },
    ];
    session.candidates = [
      {
        id: 'cand_checked',
        kind: 'fact',
        status: 'pending',
        targetSlug: 'facts-and-metrics',
        title: '验收时间',
        content: '客户验收节点定在 Q3 末',
      },
      {
        id: 'cand_ignored',
        kind: 'fact',
        status: 'pending',
        targetSlug: 'stance-and-redlines',
        title: '内部机密底价',
        content: '内部机密底价是 38 万',
      },
    ];
    await saveMeeting(session);

    const res = await meetingService.commitMemories(session.id, {
      projectId: wiki.id,
      candidateIds: ['cand_checked'],
    });
    assert.equal(res.factCount, 1);

    const updatedWiki = await loadWiki(wiki.id);
    assert.ok(updatedWiki);
    const archiveEntry = updatedWiki.rawSources.find((r) => r.id === `mtg-${session.id}`);
    assert.ok(archiveEntry, 'selective memory archive should exist');
    const archiveText = await readWikiRawFile(wiki.id, archiveEntry.relPath);
    assert.match(archiveText, /客户验收节点定在 Q3 末/);
    assert.doesNotMatch(archiveText, /内部机密底价/);
    assert.doesNotMatch(archiveText, /38 万/);

    // Explicit opt-in includeFullTranscript still archives the full transcript
    const resFull = await meetingService.commitMemories(session.id, {
      projectId: wiki.id,
      candidateIds: ['cand_ignored'],
      includeFullTranscript: true,
    });
    assert.equal(resFull.factCount, 1);
    const updatedWikiFull = await loadWiki(wiki.id);
    const fullArchiveEntry = updatedWikiFull!.rawSources.find((r) => r.id === `mtg-${session.id}`);
    const fullArchiveText = await readWikiRawFile(wiki.id, fullArchiveEntry!.relPath);
    assert.match(fullArchiveText, /## 完整转写/);
  });
});

// ── P1 #3: No false-positive committed status on 0 updates or offline batch commit ──

test('P1 #3a: LLM returning zero page updates leaves fact candidates pending for retry', async () => {
  await withTempRoots('auro-audit-p1-3a-', async () => {
    const zeroUpdateLlm: WikiLlmCaller = async () =>
      ({
        summary: '未产生更新',
        factCount: 0,
        pageUpdates: [],
        conflicts: [],
      }) as any;

    const wikiService = new WikiService(zeroUpdateLlm);
    const meetingService = new MeetingService(dummyWin, wikiService, dummyMeetingLlm);
    const wiki = await wikiService.create({ name: '空更新校验项目' });
    const session = await createMeeting({ title: '需求会', mode: 'offline', projectId: wiki.id });
    session.status = 'ready';
    session.candidates = [
      {
        id: 'fact_zero',
        kind: 'fact',
        status: 'pending',
        targetSlug: 'facts-and-metrics',
        title: '核心指标',
        content: '并发处理峰值达到 2000 QPS',
      },
    ];
    await saveMeeting(session);

    const res = await meetingService.commitMemories(session.id, {
      projectId: wiki.id,
      candidateIds: ['fact_zero'],
    });

    assert.equal(res.factCount, 0);
    assert.deepEqual(res.appliedFactIds, []);
    assert.equal(res.skippedFactCount, 1);
    const reloaded = await loadMeeting(session.id);
    assert.equal(reloaded!.candidates[0].status, 'pending');
  });
});

test('P1 #3b: offline batch commit of 12 facts writes all 12 intact without 1200-char truncation', async () => {
  await withTempRoots('auro-audit-p1-3b-', async () => {
    const wikiService = new WikiService(); // no custom LLM caller, no API key in env
    const meetingService = new MeetingService(dummyWin, wikiService, dummyMeetingLlm);
    const wiki = await wikiService.create({ name: '离线批量项目' });
    const session = await createMeeting({ title: '长会纪要', mode: 'offline', projectId: wiki.id });
    session.status = 'ready';

    const targets = ['facts-and-metrics', 'product-and-tech', 'objections-and-comp'] as const;
    session.candidates = Array.from({ length: 12 }, (_, idx) => ({
      id: `fact_batch_${idx + 1}`,
      kind: 'fact' as const,
      status: 'pending' as const,
      targetSlug: targets[idx % targets.length],
      title: `批量事实第${idx + 1}条`,
      content: `MARKER_FACT_${String(idx + 1).padStart(2, '0')}：${'详细业务验证数据与交付约束说明'.repeat(8)}`,
    }));
    await saveMeeting(session);

    const res = await meetingService.commitMemories(session.id, {
      projectId: wiki.id,
      candidateIds: session.candidates.map((c) => c.id),
    });

    assert.equal(res.factCount, 12);
    assert.equal(res.appliedFactIds.length, 12);
    assert.equal(res.skippedFactCount, 0);

    const updatedWiki = await loadWiki(wiki.id);
    assert.ok(updatedWiki);
    const allPagesText = updatedWiki.pages.map((p) => p.markdown).join('\n');
    for (let i = 1; i <= 12; i++) {
      assert.match(allPagesText, new RegExp(`MARKER_FACT_${String(i).padStart(2, '0')}`));
    }
    const reloaded = await loadMeeting(session.id);
    assert.ok(reloaded!.candidates.every((c) => c.status === 'committed'));
  });
});

// ── P1 #4: WikiService.delete failure rolls back deletedIds so reopen & edits persist ──

test('P1 #4: WikiService.delete rolls back deletedIds on trash failure so project remains openable and editable', async () => {
  await withTempRoots('auro-audit-p1-4-', async () => {
    const wikiService = new WikiService(undefined, undefined, async () => {
      throw new Error('EPERM: failed to move to trash');
    });

    const created = await wikiService.create({ name: '不可删保护项目' });
    await assert.rejects(() => wikiService.delete(created.id), /EPERM/);

    const reopened = await wikiService.openWiki(created.id);
    assert.ok(reopened, 'project must remain openable after failed delete');
    assert.equal(reopened.id, created.id);

    const saved = await wikiService.updatePage(
      created.id,
      'facts-and-metrics',
      '# 核心数据与事实\n\n- 删除失败后重新编辑的指标 99.95%\n',
    );
    assert.ok(saved);

    const fromDisk = await loadWiki(created.id);
    assert.ok(fromDisk);
    const factsPage = fromDisk.pages.find((p) => p.slug === 'facts-and-metrics');
    assert.match(factsPage?.markdown ?? '', /99\.95%/);
  });
});

// ── P2 #5: Conflict adoption protects existing page from destructive LLM shrinkage ──

test('P2 #5: applyConflictResolution rejects destructive single-sentence LLM overwrite and preserves existing content', async () => {
  await withTempRoots('auro-audit-p2-5-', async () => {
    const existingBody = [
      '# 核心数据与事实',
      '',
      '- 校园阅读平台上线 6 个月，日均检索 1800 次，读者采纳率 91.2% [来源: 校园试点报告]',
      '- 支持校内本地化部署，平均首字延迟低于 420ms，通过安全架构评审 [来源: 安全架构白皮书]',
      '- 上线周期原表述为 8 周完成全流程对接与培训交付 [来源: 历史商务方案]',
    ].join('\n');

    const wiki: WikiDetail = {
      id: 'wiki_conflict_guard',
      name: '冲突防覆盖测试',
      description: '',
      accentColor: '#1a56c2',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      pages: [
        { slug: 'stance-and-redlines', title: '立场与底线红线', summary: '', updatedAt: new Date().toISOString(), markdown: '' },
        { slug: 'facts-and-metrics', title: '核心数据与事实', summary: '', updatedAt: new Date().toISOString(), markdown: existingBody },
        { slug: 'product-and-tech', title: '产品与技术架构', summary: '', updatedAt: new Date().toISOString(), markdown: '' },
        { slug: 'objections-and-comp', title: '竞品与异议拆解', summary: '', updatedAt: new Date().toISOString(), markdown: '' },
      ],
      rawSources: [],
      qaItems: [],
      conflicts: [
        {
          id: 'cf_1',
          pageSlug: 'facts-and-metrics',
          topic: '上线周期',
          existingClaim: '上线周期 8 周',
          existingSource: '历史商务方案',
          incomingClaim: '上线周期缩短至 4 周',
          incomingSource: '2026 最新交付口径',
          createdAt: new Date().toISOString(),
        },
      ],
      chatMessages: [],
      chatSessions: [],
      activeChatSessionId: '',
      logTail: '',
    };

    const destructiveLlm: WikiLlmCaller = async () =>
      ({
        // Buggy LLM returns only one sentence instead of the full page
        markdown: '- 上线周期缩短至 4 周 [来源: 2026 最新交付口径]',
      }) as any;

    const resolved = await applyConflictResolution(wiki, 'cf_1', 'adopt', destructiveLlm);
    assert.ok(resolved);

    const factsPage = wiki.pages.find((p) => p.slug === 'facts-and-metrics')!;
    assert.match(factsPage.markdown, /1800 次/, 'existing content must not be wiped');
    assert.match(factsPage.markdown, /校园试点报告/, 'existing citations must be preserved');
    assert.match(factsPage.markdown, /上线周期缩短至 4 周/, 'adopted claim must still be recorded');
  });
});

// ── P2 #6: PrepService polish writes polished cards back to Studio so sync stays aligned ──

test('P2 #6: PrepService polish path writes polished cards back to Studio and aligns sync fingerprints', async () => {
  await withTempRoots('auro-audit-p2-6-', async () => {
    // 1. Verify PrepService source wires studio writeback inside the polish block
    const prepSrc = await readFile(path.resolve(__dirname, '../electron/prep-service.ts'), 'utf8');
    const polishIdx = prepSrc.indexOf('await polishExternalDeckCards(');
    assert.ok(polishIdx > 0);
    const polishSection = prepSrc.slice(polishIdx, polishIdx + 1500);
    assert.match(polishSection, /this\.writebackStudio\(deck,\s*\{\s*cardsBySlideId\s*\}\)/);

    // 2. End-to-end verification: StudioService.applyPrepWriteback updates both cards and fingerprints
    const now = new Date().toISOString();
    const initialCards = makeCards('原始开头', '原始含 AI 腔的口播稿内容。');
    const polishedCards = makeCards('精修开头', '去 AI 腔后的自然口播稿内容。');

    const project: StudioProject = {
      id: 'st_polish_sync',
      title: '精修同步测试',
      phase: 'ready',
      createdAt: now,
      updatedAt: now,
      deckVersion: 1,
      brief: { background: '背景', notes: '', files: [] },
      slides: [
        {
          id: 's1',
          layoutId: 'cover',
          chapter: '封面',
          title: '第一页',
          conclusion: '核心结论',
          status: 'done',
          budgetSec: 30,
          sectionHtml: '<section><h1>第一页</h1></section>',
          cards: initialCards,
          cardsEdited: false,
        },
      ],
      messages: [],
      revisions: {},
    };
    await saveStudioProject(project);
    await writeDeckHtmlFromProject(project);

    const studio = new StudioService({
      pdfExporter: async (_pid, outPdfPath) => {
        await writeFile(outPdfPath, Buffer.from('%PDF-1.4 v1'));
      },
    });
    await studio.openProject(project.id);
    const deckId = await studio.syncToPrep();
    assert.ok(deckId);

    // Simulate PrepService polish writeback
    const wroteBack = await studio.applyPrepWriteback(project.id, {
      cardsBySlideId: {
        s1: { cards: polishedCards, edited: false },
      },
    });
    assert.equal(wroteBack, true);

    // Syncing again must preserve polished cards (never revert to initialCards)
    const syncedAgainId = await studio.syncToPrep();
    assert.equal(syncedAgainId, deckId);
    const deckAfter = await loadDeck(deckId!);
    assert.equal(deckAfter?.slides[0].cards?.verbatim.script, polishedCards.verbatim.script);
    const studioAfter = await loadStudioProject(project.id);
    assert.equal(studioAfter?.slides[0].cards?.verbatim.script, polishedCards.verbatim.script);
  });
});

// ── P2 #7: WikiService.sendChat rejects deleted explicit sessionId without cross-session pollution ──

test('P2 #7: WikiService.sendChat rejects invalid/deleted explicit sessionId without writing to another session', async () => {
  await withTempRoots('auro-audit-p2-7-', async () => {
    const wikiService = new WikiService();
    const wiki = await wikiService.create({ name: '会话隔离项目' });
    const storeBefore = await loadWikiChatStore(wiki.id);
    const validSessionId = storeBefore.sessions[0].id;
    assert.equal(storeBefore.sessions[0].messages.length, 0);

    await assert.rejects(
      () =>
        wikiService.chat({
          wikiId: wiki.id,
          prompt: '发给已删除会话的消息',
          sessionId: 'chat_deleted_does_not_exist',
        }),
      /不存在或已被删除/,
    );

    const storeAfter = await loadWikiChatStore(wiki.id);
    const surviving = storeAfter.sessions.find((s) => s.id === validSessionId)!;
    assert.equal(surviving.messages.length, 0, 'unrelated session must remain completely untouched');
  });
});

// ── P2 #8: StudioService.syncToPrep rolls back PDF and stage HTML when deck write fails ──

test('P2 #8: StudioService.syncToPrep rolls back slides.pdf and synced-stage when saveDeck fails', async () => {
  await withTempRoots('auro-audit-p2-8-', async () => {
    const now = new Date().toISOString();
    const v1Cards = makeCards('V1 要点', '第一版讲稿');
    const v2Cards = makeCards('V2 要点', '第二版讲稿');

    const project: StudioProject = {
      id: 'st_atomic_sync',
      title: '原子同步测试',
      phase: 'ready',
      createdAt: now,
      updatedAt: now,
      deckVersion: 1,
      brief: { background: '背景', notes: '', files: [] },
      slides: [
        {
          id: 's1',
          layoutId: 'cover',
          chapter: '封面',
          title: 'V1 标题',
          conclusion: 'V1 结论',
          status: 'done',
          budgetSec: 30,
          sectionHtml: '<section><h1>V1_VISUAL_MARKER</h1></section>',
          cards: v1Cards,
        },
      ],
      messages: [],
      revisions: {},
    };
    await saveStudioProject(project);
    await writeDeckHtmlFromProject(project);

    let failDeckSave = false;
    let pdfVersion = 'V1_PDF_BYTES';
    const studio = new StudioService({
      pdfExporter: async (_pid, outPdfPath) => {
        await writeFile(outPdfPath, Buffer.from(pdfVersion));
      },
      deckSaver: async (deck: Deck, opts) => {
        if (failDeckSave) throw new Error('ENOSPC: simulated disk full');
        return saveDeck(deck, opts);
      },
    });

    await studio.openProject(project.id);
    const deckId = await studio.syncToPrep();
    assert.ok(deckId);

    const dir = deckDir(deckId!);
    const pdfPath = path.join(dir, 'slides.pdf');
    const stageHtmlPath = path.join(dir, 'synced-stage', 'index.html');
    assert.equal(await readFile(pdfPath, 'utf8'), 'V1_PDF_BYTES');
    assert.match(await readFile(stageHtmlPath, 'utf8'), /V1_VISUAL_MARKER/);

    // Mutate project to V2 and simulate disk failure during saveDeck
    const loadedProj = (await loadStudioProject(project.id))!;
    loadedProj.slides[0].title = 'V2 标题';
    loadedProj.slides[0].sectionHtml = '<section><h1>V2_VISUAL_MARKER</h1></section>';
    loadedProj.slides[0].cards = v2Cards;
    await saveStudioProject(loadedProj);
    await writeDeckHtmlFromProject(loadedProj);
    await studio.openProject(project.id);

    pdfVersion = 'V2_PDF_BYTES';
    failDeckSave = true;

    const failedResult = await studio.syncToPrep();
    assert.equal(failedResult, undefined, 'failed syncToPrep must return undefined');

    // Verify visuals AND scripts all stayed atomically at V1!
    assert.equal(await readFile(pdfPath, 'utf8'), 'V1_PDF_BYTES', 'PDF must be rolled back to V1');
    const stageHtmlAfter = await readFile(stageHtmlPath, 'utf8');
    assert.match(stageHtmlAfter, /V1_VISUAL_MARKER/, 'synced-stage HTML must be rolled back to V1');
    assert.doesNotMatch(stageHtmlAfter, /V2_VISUAL_MARKER/);

    const deckAfter = await loadDeck(deckId!);
    assert.equal(deckAfter?.slides[0].cards?.verbatim.script, '第一版讲稿');
  });
});
