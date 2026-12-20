import assert from 'node:assert/strict';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { deckDir, loadDeck } from './deck-store';
import { MEETING_SAMPLE_RATE, encodePcm16ToM4a, slicePcmAtSilenceValleys } from './meeting-audio';
import { MeetingService } from './meeting-service';
import { createMeeting, loadMeeting, meetingAudioPath, meetingAudioUrl, saveMeeting } from './meeting-store';
import { learnedFrom, renumbered } from './rehearsal';
import { loadRehearsal, saveRehearsal } from './rehearsal-store';
import { currentSettings, loadSettings, resolveLlmProfileAuth, settingsView, updateSettings } from './settings';
import { resolveVisibleStageSlide, stagePdfPageForSlide, stepStageSlide } from './slide-pages';
import { syncedStageHtmlPath, syncedStageHtmlUrl } from './stage';
import { resolveStudioUrlToFilePath } from './studio-protocol';
import { StudioService } from './studio-service';
import {
  newStudioId,
  saveStudioProject,
  studioDeckHtmlPath,
  writeDeckHtmlFromProject,
  writeDeckSidecar,
} from './studio-store';
import type { Deck, Rehearsal, SlideCards, StudioProject } from './types';
import { WikiService } from './wiki-service';

let tmpRoot = '';
let prevStudioRoot: string | undefined;
let prevDeckRoot: string | undefined;
let prevSettingsRoot: string | undefined;
let prevMeetingRoot: string | undefined;
let prevWikiRoot: string | undefined;
let prevGeminiKey: string | undefined;

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'aside-release-audit-'));
  prevStudioRoot = process.env.STUDIO_TEST_ROOT;
  prevDeckRoot = process.env.DECK_TEST_ROOT;
  prevSettingsRoot = process.env.SETTINGS_TEST_ROOT;
  prevMeetingRoot = process.env.MEETING_TEST_ROOT;
  prevWikiRoot = process.env.WIKI_TEST_ROOT;
  prevGeminiKey = process.env.GEMINI_API_KEY;
  process.env.STUDIO_TEST_ROOT = path.join(tmpRoot, 'studio');
  process.env.DECK_TEST_ROOT = path.join(tmpRoot, 'decks');
  process.env.SETTINGS_TEST_ROOT = path.join(tmpRoot, 'settings');
  process.env.MEETING_TEST_ROOT = path.join(tmpRoot, 'meetings');
  process.env.WIKI_TEST_ROOT = path.join(tmpRoot, 'wikis');
  delete process.env.GEMINI_API_KEY;
});

after(async () => {
  const restore = (k: string, v: string | undefined) => {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  };
  restore('STUDIO_TEST_ROOT', prevStudioRoot);
  restore('DECK_TEST_ROOT', prevDeckRoot);
  restore('SETTINGS_TEST_ROOT', prevSettingsRoot);
  restore('MEETING_TEST_ROOT', prevMeetingRoot);
  restore('WIKI_TEST_ROOT', prevWikiRoot);
  restore('GEMINI_API_KEY', prevGeminiKey);
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
});

function cardsFor(headline: string): SlideCards {
  return {
    guidance: {
      headline,
      flow: [`要点-${headline}`],
      keyFacts: [],
      transition: '下一页',
    },
    verbatim: {
      script: `讲稿：${headline}`,
    },
  };
}

async function makeStudioProject(id = newStudioId()): Promise<StudioProject> {
  const now = new Date().toISOString();
  const project: StudioProject = {
    id,
    title: '发布前专项回归测试',
    phase: 'ready',
    brief: { background: '技术评审', notes: '', files: [] },
    outline: {
      projectName: '发布前专项回归测试',
      audience: '研发团队',
      positioning: '核心方案',
      coreBase: '自研底座',
      boundaries: [],
      styleId: 'azure-white',
      brandName: 'Auro',
      talkSec: 300,
      qaSec: 120,
      slides: [
        { id: 's-a', chapter: '01', title: 'A页', layoutId: 'cover', conclusion: 'A', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 80 },
        { id: 's-b', chapter: '02', title: 'B页', layoutId: 'kpi', conclusion: 'B', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 40 },
        { id: 's-c', chapter: '03', title: 'C页', layoutId: 'cards', conclusion: 'C', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 60 },
      ],
    },
    slides: [
      {
        id: 's-a',
        chapter: '01',
        title: 'A页',
        layoutId: 'cover',
        conclusion: 'A',
        budgetSec: 80,
        status: 'done',
        sectionHtml: '<section data-slide-id="s-a"><h1>SLIDE-A-MARKER</h1></section>',
        cards: cardsFor('A页原稿'),
      },
      {
        id: 's-b',
        chapter: '02',
        title: 'B页',
        layoutId: 'kpi',
        conclusion: 'B',
        budgetSec: 40,
        status: 'done',
        sectionHtml: '<section data-slide-id="s-b"><h1>SLIDE-B-MARKER</h1></section>',
        cards: cardsFor('B页原稿'),
      },
      {
        id: 's-c',
        chapter: '03',
        title: 'C页',
        layoutId: 'cards',
        conclusion: 'C',
        budgetSec: 60,
        status: 'done',
        sectionHtml: '<section data-slide-id="s-c"><h1>SLIDE-C-MARKER</h1></section>',
        cards: cardsFor('C页原稿'),
      },
    ],
    deckVersion: 1,
    messages: [],
    revisions: {},
    createdAt: now,
    updatedAt: now,
  };
  await saveStudioProject(project);
  await writeDeckHtmlFromProject(project);
  return project;
}

// ── 1. Deleted slide writeback must NEVER overwrite another slide by index ──

test('applyPrepWriteback does not overwrite another slide when explicit slideId was deleted in Studio', async () => {
  const project = await makeStudioProject('audita100001');
  const svc = new StudioService();
  svc.project = project;

  // Delete slide B (index 1) in Studio; slide C moves to index 1, slide A stays at index 0.
  svc.project.slides = svc.project.slides.filter((s) => s.id !== 's-b');
  await saveStudioProject(svc.project);

  // Prep still holds stale slide B (old slideId 's-b', old slideIndex 0 or 1) and writes back an edit.
  const wroteAt0 = await svc.applyPrepWriteback(project.id, {
    slideId: 's-b',
    slideIndex: 0,
    cards: cardsFor('误写覆盖稿'),
    cardsEdited: true,
  });
  assert.equal(wroteAt0, false);

  const wroteAt1 = await svc.applyPrepWriteback(project.id, {
    slideId: 's-b',
    slideIndex: 1,
    cards: cardsFor('误写覆盖稿'),
    cardsEdited: true,
  });
  assert.equal(wroteAt1, false);

  assert.equal(svc.project.slides[0].id, 's-a');
  assert.equal(svc.project.slides[0].cards?.guidance.headline, 'A页原稿');
  assert.equal(svc.project.slides[1].id, 's-c');
  assert.equal(svc.project.slides[1].cards?.guidance.headline, 'C页原稿');
});

// ── 2. PowerPoint hidden slide PDF page mapping & stepping in Stage ─────────

test('Stage PDF helpers skip hidden slides and map original slide indices to PDF pages accurately', () => {
  // 4-slide PowerPoint deck with slide 2 hidden -> exported PDF has 3 pages: [P1, P3, P4]
  const total = 4;
  const hidden = [2];
  const pdfPages = 3;

  // Starting from slide 3 shows PDF page 2 (original slide 3), not page 3 (slide 4).
  assert.equal(resolveVisibleStageSlide(3, total, hidden, 1), 3);
  assert.equal(stagePdfPageForSlide(3, total, hidden, pdfPages), 2);

  // Stepping forward from slide 3 goes to slide 4 (PDF page 3), and stepping again stays at 4.
  assert.equal(stepStageSlide(3, 1, total, hidden), 4);
  assert.equal(stagePdfPageForSlide(4, total, hidden, pdfPages), 3);
  assert.equal(stepStageSlide(4, 1, total, hidden), 4);

  // Stepping backward from slide 3 skips hidden slide 2 and lands on slide 1 (PDF page 1).
  assert.equal(stepStageSlide(3, -1, total, hidden), 1);
  assert.equal(stagePdfPageForSlide(1, total, hidden, pdfPages), 1);

  // Starting directly on hidden slide 2 advances to visible slide 3 (PDF page 2).
  assert.equal(resolveVisibleStageSlide(2, total, hidden, 1), 3);
  assert.equal(stagePdfPageForSlide(2, total, hidden, pdfPages), 2);
});

// ── 3. Prep Stage binds HTML playback strictly to the synced version ────────

test('syncToPrep writes a frozen stage snapshot so unsynced Studio reorders never leak into Prep Stage', async () => {
  const project = await makeStudioProject('audita100002');
  const svc = new StudioService({
    pdfExporter: async (_studioId, outPath) => {
      await writeFile(outPath, '%PDF-1.4 synced-snapshot');
    },
  });
  svc.project = project;

  const deckId = await svc.syncToPrep(true);
  assert.ok(deckId);
  const deck = await loadDeck(deckId!);
  assert.ok(deck);

  const snapshotHtml = syncedStageHtmlPath(deck);
  assert.ok(snapshotHtml && existsSync(snapshotHtml));
  const syncedUrl = syncedStageHtmlUrl(deck);
  assert.ok(syncedUrl && syncedUrl.includes(`/synced/${deckId}/index.html`));

  // Move slide B to first position in Studio WITHOUT re-syncing to Prep.
  const [slideA, slideB, slideC] = svc.project!.slides;
  svc.project!.slides = [slideB, slideA, slideC];
  await saveStudioProject(svc.project!);
  await writeDeckHtmlFromProject(svc.project!);

  // Live Studio HTML now has B before A...
  const liveHtml = await readFile(studioDeckHtmlPath(project.id), 'utf8');
  assert.ok(liveHtml.indexOf('SLIDE-B-MARKER') < liveHtml.indexOf('SLIDE-A-MARKER'));

  // ...while Prep Stage's studio:// synced URL still resolves to the frozen snapshot with A before B!
  const resolvedStageFile = resolveStudioUrlToFilePath(syncedUrl!);
  assert.equal(resolvedStageFile, realpathSync(snapshotHtml!));
  const frozenHtml = await readFile(resolvedStageFile!, 'utf8');
  assert.ok(frozenHtml.indexOf('SLIDE-A-MARKER') < frozenHtml.indexOf('SLIDE-B-MARKER'));

  // A legacy synced deck without synced-stage/index.html must NOT fall back to live Studio HTML URL.
  await rm(path.join(deckDir(deckId!), 'synced-stage'), { recursive: true, force: true });
  assert.equal(syncedStageHtmlUrl(deck), null);
});

// ── 4. Studio reorder records deck.renumbered so rehearsal durations stay on the right slide ──

test('syncToPrep records deck.renumbered on slide reorder so earlier rehearsal durations map to the moved slide', async () => {
  const project = await makeStudioProject('audita100003');
  const svc = new StudioService({
    pdfExporter: async (_studioId, outPath) => {
      await writeFile(outPath, '%PDF-1.4 reorder-test');
    },
  });
  svc.project = project;

  const deckId = await svc.syncToPrep(true);
  assert.ok(deckId);

  // Record a rehearsal before reorder: slide 1 (A) took 80s, slide 2 (B) took 15s.
  const startedAt = Date.now() - 10_000;
  const run: Rehearsal = {
    startedAt,
    deckName: '发布前专项回归测试.pdf',
    talkSec: 300,
    talkElapsedSec: 95,
    qaSec: 120,
    qaElapsedSec: 0,
    slides: [
      { index: 1, plannedSec: 80, actualSec: 80, visits: 1 },
      { index: 2, plannedSec: 40, actualSec: 15, visits: 1 },
      { index: 3, plannedSec: 60, actualSec: 0, visits: 0 },
    ],
  };
  const runId = await saveRehearsal(deckId!, run);

  // Swap A and B in Studio and re-sync: B is now slide 1, A is now slide 2.
  const [slideA, slideB, slideC] = svc.project!.slides;
  svc.project!.slides = [slideB, slideA, slideC];
  await saveStudioProject(svc.project!);
  await svc.syncToPrep(true);

  const syncedDeck = (await loadDeck(deckId!)) as Deck;
  assert.ok(syncedDeck.renumbered && syncedDeck.renumbered.length === 1);
  assert.deepEqual(syncedDeck.renumbered[0].to, { 1: 2, 2: 1, 3: 3 });

  const loaded = await loadRehearsal(deckId!, runId, syncedDeck.renumbered);
  assert.ok(loaded);
  const bySlide = new Map(loaded.slides.map((s) => [s.index, s.actualSec]));
  assert.equal(bySlide.get(1), 15); // B is now slide 1 -> 15s
  assert.equal(bySlide.get(2), 80); // A is now slide 2 -> 80s

  // Also verify learnedFrom re-timing uses the remapped durations.
  const learned = learnedFrom(renumbered(run, syncedDeck.renumbered), syncedDeck.timing!);
  assert.equal(learned[1], 15);
  assert.equal(learned[2], 80);
});

// ── 5. Image crop edit in .image-slots.state.json invalidates PDF cache ────

test('syncToPrep re-exports PDF when only .image-slots.state.json crop state changes', async () => {
  const project = await makeStudioProject('audita100004');
  let pdfExports = 0;
  const svc = new StudioService({
    pdfExporter: async (_studioId, outPath) => {
      pdfExports += 1;
      await writeFile(outPath, `%PDF-1.4 crop-v${pdfExports}`);
    },
  });
  svc.project = project;

  await svc.syncToPrep(true);
  assert.equal(pdfExports, 1);

  // Re-sync with no changes -> reuses PDF
  await svc.syncToPrep(true);
  assert.equal(pdfExports, 1);

  // Edit only image crop state in sidecar (sectionHtml untouched)
  await writeDeckSidecar(
    project.id,
    '.image-slots.state.json',
    JSON.stringify({ hero: { u: 'assets/hero.png', ox: 35, oy: 60, z: 1.4 } }),
  );
  const preview = await svc.previewSyncToPrep();
  assert.ok(preview.changedCount >= 1);

  await svc.syncToPrep(true);
  assert.equal(pdfExports, 2);
});

// ── 6. Meeting partial transcription failure is preserved & individually retryable ──

test('MeetingService preserves failed time ranges on partial transcription failure and supports targeted retry', async () => {
  const wiki = new WikiService();

  // Build a 74s PCM recording with two speech regions separated by a silence valley around 36s,
  // so slicePcmAtSilenceValleys deterministically produces 2 slices.
  const totalSec = 74;
  const pcm = new Int16Array(totalSec * MEETING_SAMPLE_RATE);
  for (let i = 0; i < pcm.length; i++) {
    const sec = i / MEETING_SAMPLE_RATE;
    const inValley = sec >= 35.5 && sec <= 37.5;
    pcm[i] = inValley ? 0 : Math.round(Math.sin(i * 0.08) * 12000);
  }
  const expectedSlices = slicePcmAtSilenceValleys(pcm, MEETING_SAMPLE_RATE);
  assert.ok(expectedSlices.length >= 2, `expected >= 2 slices, got ${expectedSlices.length}`);

  const session = await createMeeting({
    id: '20261204-150000-partial',
    title: '74秒部分失败样例',
    mode: 'offline',
    status: 'transcribing',
  });
  const m4aPath = meetingAudioPath(session.id, 'audio.m4a');
  await encodePcm16ToM4a(pcm, m4aPath, MEETING_SAMPLE_RATE);
  session.hasAudio = true;
  session.audioFileName = 'audio.m4a';
  session.audioUrl = meetingAudioUrl(session.id, 'audio.m4a');
  session.durationMs = totalSec * 1000;
  await saveMeeting(session);

  let failSecondSlice = true;
  let transcribeCalls = 0;
  let llmCalls = 0;
  const svc = new MeetingService(
    { preload: '', page: 'listen' },
    wiki,
    (async () => {
      llmCalls += 1;
      return {
        summary: {
          headline: '完整纪要',
          keyPoints: ['要点1'],
          decisions: [],
          actionItems: [],
        },
        facts: [],
        questions: [],
      };
    }) as import('./meeting-processor').MeetingLlmCaller,
    async () => {
      transcribeCalls += 1;
      if (failSecondSlice && transcribeCalls >= 2) {
        throw new Error('ASR 503 upstream timeout');
      }
      return `第 ${transcribeCalls} 次转写内容`;
    },
    1,
  );

  // First pass: slice 1 succeeds, remaining slice(s) fail twice -> MUST NOT mark ready or run LLM!
  const afterFail = await svc.retranscribe(session.id);
  assert.ok(afterFail);
  assert.equal(afterFail.status, 'failed');
  assert.ok(afterFail.error && afterFail.error.includes('部分语音转写失败'));
  assert.equal(afterFail.segments.length, 1);
  assert.ok(afterFail.failedRanges && afterFail.failedRanges.length === expectedSlices.length - 1);
  assert.equal(afterFail.summary, null);
  assert.equal(llmCalls, 0);

  // Targeted retry of ONLY the failed time ranges: should only call transcriber for the failed slice(s),
  // merge with the preserved first segment, clear failedRanges, and run LLM post-processing!
  failSecondSlice = false;
  const callsBeforeRetry = transcribeCalls;
  const afterRetry = await svc.retranscribe(session.id, { onlyFailed: true });
  assert.ok(afterRetry);
  assert.equal(transcribeCalls - callsBeforeRetry, expectedSlices.length - 1);
  assert.equal(afterRetry.status, 'ready');
  assert.equal(afterRetry.error, null);
  assert.equal(afterRetry.failedRanges, undefined);
  assert.equal(afterRetry.segments.length, expectedSlices.length);
  assert.equal(afterRetry.summary?.headline, '完整纪要');
  assert.equal(llmCalls, 1);
});

// ── 7. Committing meeting memories to a deleted project must fail without marking committed ──

test('commitMemories rejects deleted target project and keeps candidates pending', async () => {
  const wiki = new WikiService();
  const svc = new MeetingService({ preload: '', page: 'listen' }, wiki);
  const session = await createMeeting({
    id: '20261204-150100-delwiki',
    title: '项目已删除会议',
    mode: 'offline',
    status: 'ready',
    projectId: 'deleted-project-id',
  });
  session.candidates = [
    {
      id: 'cand-1',
      kind: 'fact',
      status: 'pending',
      targetSlug: 'facts-and-metrics',
      title: '关键指标',
      content: '交付周期缩短至 2 周',
    },
  ];
  await saveMeeting(session);

  await assert.rejects(
    () =>
      svc.commitMemories(session.id, {
        projectId: 'deleted-project-id',
        candidateIds: ['cand-1'],
      }),
    /不存在或已被删除/,
  );

  const reloaded = await loadMeeting(session.id);
  assert.ok(reloaded);
  assert.equal(reloaded.candidates[0].status, 'pending');
  assert.equal(reloaded.candidates[0].committedWikiId, undefined);
});

// ── 8. When safeStorage encryption is unavailable, API keys stay session-only and never hit disk in plaintext ──

test('updateSettings keeps API keys session-only and never persists plaintext keys when safeStorage is unavailable', async () => {
  await mkdir(process.env.SETTINGS_TEST_ROOT!, { recursive: true });
  const settingsFile = path.join(process.env.SETTINGS_TEST_ROOT!, 'settings.json');
  await writeFile(settingsFile, '{}', 'utf8');
  await loadSettings();

  const secretGemini = 'fixture-g-session-only-gemini-secret-1234';
  const secretOpenAi = 'fixture-k-session-only-openai-secret-5678';
  await updateSettings({
    apiKey: secretGemini,
    upsertLlmProfile: {
      id: 'sec-profile',
      name: 'Session Only Profile',
      provider: 'openai',
      baseUrl: 'https://api.example.com/v1',
      model: 'gpt-5',
      apiKey: secretOpenAi,
      activate: true,
    },
  });

  // Works in-memory during this run
  assert.equal(currentSettings().apiKey, secretGemini);
  assert.equal(resolveLlmProfileAuth('sec-profile')?.key, secretOpenAi);

  // SettingsView truthfully reports non-keychain session-only storage
  const view = settingsView();
  assert.equal(view.keychainEncrypted, false);
  assert.equal(view.hasSessionOnlyKeys, true);

  // On-disk settings.json must NEVER contain plaintext secrets
  const diskJson = await readFile(settingsFile, 'utf8');
  assert.equal(diskJson.includes(secretGemini), false);
  assert.equal(diskJson.includes(secretOpenAi), false);

  // Simulating restart via loadSettings() confirms keys were not persisted
  await loadSettings();
  assert.equal(currentSettings().apiKey, '');
  assert.equal(resolveLlmProfileAuth('sec-profile')?.key, '');
});

// ── 9. Direct chat-bar attachments (images & docs) ingest cleanly into project and user message ──

test('StudioService.sendChat ingests inline image and doc attachments directly and persists message chips', async () => {
  const project = await makeStudioProject('audita100009');
  const notePath = path.join(tmpRoot, 'direct-note.md');
  await writeFile(notePath, '# 直接附加文档\n核心结论：Q4 转化率提升 38%', 'utf8');

  let capturedPrompt = '';
  const svc = new StudioService({
    agentRunner: async (params) => {
      capturedPrompt = params.userPrompt;
      return {
        id: 'm-reply-att',
        role: 'assistant',
        createdAt: new Date().toISOString(),
        text: '已收到图片与文档。',
        runStatus: 'done',
      };
    },
  });
  svc.project = project;

  const tinyPngDataUrl =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

  await svc.sendChat({
    prompt: '',
    attachments: [
      { id: 'att-img-1', kind: 'image', name: 'architecture.png', dataUrl: tinyPngDataUrl },
      { id: 'att-doc-1', kind: 'doc', name: 'direct-note.md', filePath: notePath },
    ],
  });

  assert.ok(svc.project!.brief.files.some((f) => f.name === 'direct-note.md'));
  assert.ok(svc.project!.uploadedImages?.some((img) => img.name === 'architecture.png'));
  const userMsg = svc.project!.messages.find((m) => m.role === 'user');
  assert.ok(userMsg);
  assert.equal(userMsg.attachments?.length, 2);
  assert.equal(userMsg.attachments?.[0].kind, 'image');
  assert.ok(userMsg.attachments?.[0].assetRelPath?.startsWith('assets/'));
  assert.equal(userMsg.attachments?.[1].kind, 'doc');
  assert.ok(capturedPrompt.includes('architecture.png'));
  assert.ok(capturedPrompt.includes('direct-note.md'));
});
