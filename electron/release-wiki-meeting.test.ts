import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import Module from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import ts from 'typescript';
import { encodePcm16ToM4a, MEETING_SAMPLE_RATE } from './meeting-audio';
import {
  appendFailedRange,
  isSegmentEligibleForRetryReplacement,
  MeetingService,
  mergeRetriedSegments,
  shouldBindLiveDeckToRecording,
  shouldIncludeLiveSlideTerms,
} from './meeting-service';
import { createMeeting, loadMeeting, meetingAudioPath, meetingAudioUrl, saveMeeting } from './meeting-store';
import { coachSettings, updateSettings } from './settings';
import { encodeWav, transcribe, TranscribeError, type TranscribeHints } from './transcriber';
import type { MeetingSession, MeetingTranscriptSegment } from './types';
import { WikiService } from './wiki-service';
import { createWiki } from './wiki-store';

const REPO_ROOT = path.resolve(__dirname, '..');

async function withTempMeetingEnv(
  prefix: string,
  fn: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  const prevMeeting = process.env.MEETING_TEST_ROOT;
  const prevWiki = process.env.WIKI_TEST_ROOT;
  const prevSettings = process.env.SETTINGS_TEST_ROOT;
  const prevGeminiKey = process.env.GEMINI_API_KEY;
  process.env.MEETING_TEST_ROOT = path.join(dir, 'meetings');
  process.env.WIKI_TEST_ROOT = path.join(dir, 'wikis');
  process.env.SETTINGS_TEST_ROOT = path.join(dir, 'settings');
  delete process.env.GEMINI_API_KEY;
  try {
    await updateSettings({ coach: { hotwords: '' } });
    await fn(dir);
  } finally {
    const restore = (key: string, val: string | undefined) => {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    };
    restore('MEETING_TEST_ROOT', prevMeeting);
    restore('WIKI_TEST_ROOT', prevWiki);
    restore('SETTINGS_TEST_ROOT', prevSettings);
    restore('GEMINI_API_KEY', prevGeminiKey);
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

const dummyLlm = (async () => ({
  summary: {
    headline: '测试纪要',
    keyPoints: ['要点 A'],
    decisions: [],
    actionItems: [],
  },
  facts: [],
  questions: [],
})) as import('./meeting-processor').MeetingLlmCaller;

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

async function withMockedRecordingMeetingService(
  tmpRoot: string,
  fn: (
    MockedMeetingService: typeof MeetingService,
    getWindows: () => Array<{ destroy: () => void; destroyed: boolean }>,
  ) => Promise<void>,
): Promise<void> {
  const createdWindows: FakeMeetingWindow[] = [];

  class FakeMeetingWindow extends EventEmitter {
    webContents: EventEmitter & {
      id: number;
      mainFrame: object;
      session: { setDisplayMediaRequestHandler: (handler: unknown) => void };
    };
    destroyed = false;
    constructor() {
      super();
      this.webContents = Object.assign(new EventEmitter(), {
        id: createdWindows.length + 1,
        mainFrame: {},
        session: { setDisplayMediaRequestHandler: () => {} },
      });
      createdWindows.push(this);
    }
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
    await fn(Mocked, () => createdWindows);
  } finally {
    modAny._load = origLoad;
    if (prevSvc) require.cache[svcPath] = prevSvc;
    else delete require.cache[svcPath];
  }
}

// ══════════════════════════════════════════════════════════════════════════════
// Issue #02 — Wiki switching projects / overview round-trip must NEVER re-send
//             last "追问"
// ══════════════════════════════════════════════════════════════════════════════

interface PendingPromptLike {
  seq: number;
  wikiId: string;
  text: string;
}

async function loadProjectChatPanePromptHelper(): Promise<{
  shouldConsumePendingPrompt: (
    pendingPrompt: PendingPromptLike | null | undefined,
    currentProjectId: string,
    lastConsumedSeq: number,
    running: boolean,
    stopPhase: 'idle' | 'pending' | 'timedOut' | 'landed',
  ) => boolean;
}> {
  const srcPath = path.join(REPO_ROOT, 'src/prep/projects/ProjectChatPane.tsx');
  const source = await readFile(srcPath, 'utf8');
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  }).outputText;

  const exportsObj: Record<string, unknown> = {};
  const noopProxy: unknown = new Proxy(() => null, {
    get: (_t, prop) => {
      if (prop === '__esModule') return true;
      if (prop === 'default') return noopProxy;
      if (prop === 'memo' || prop === 'forwardRef') return (c: unknown) => c;
      return noopProxy;
    },
    apply: () => null,
  });
  const stubRequire = (_id: string): unknown => noopProxy;
  const fn = new Function('exports', 'require', 'module', compiled);
  fn(exportsObj, stubRequire, { exports: exportsObj });
  assert.equal(typeof exportsObj.shouldConsumePendingPrompt, 'function');
  return exportsObj as {
    shouldConsumePendingPrompt: (
      pendingPrompt: PendingPromptLike | null | undefined,
      currentProjectId: string,
      lastConsumedSeq: number,
      running: boolean,
      stopPhase: 'idle' | 'pending' | 'timedOut' | 'landed',
    ) => boolean;
  };
}

test('Issue #02: Wiki pending chat prompt is scoped by wikiId, cleared on consume & project switches, and never re-sends on round-trip', async () => {
  const { shouldConsumePendingPrompt } = await loadProjectChatPanePromptHelper();

  // Direct guard assertions on production helper from ProjectChatPane.tsx
  assert.equal(
    shouldConsumePendingPrompt({ seq: 1, wikiId: 'proj-A', text: '追问 A' }, 'proj-B', 0, false, 'idle'),
    false,
    'mismatched wikiId must never be consumed by Project B',
  );
  assert.equal(
    shouldConsumePendingPrompt({ seq: 1, wikiId: 'proj-A', text: '追问 A' }, 'proj-A', 0, true, 'idle'),
    false,
    'must defer while running === true',
  );
  assert.equal(
    shouldConsumePendingPrompt({ seq: 1, wikiId: 'proj-A', text: '追问 A' }, 'proj-A', 0, false, 'landed'),
    false,
    'must defer while stopPhase === landed',
  );
  assert.equal(
    shouldConsumePendingPrompt({ seq: 1, wikiId: 'proj-A', text: '追问 A' }, 'proj-A', 0, false, 'idle'),
    true,
    'matching wikiId when idle must consume once',
  );
  assert.equal(
    shouldConsumePendingPrompt({ seq: 1, wikiId: 'proj-A', text: '追问 A' }, 'proj-A', 1, false, 'idle'),
    false,
    'already consumed seq must not re-fire',
  );

  // Full WikiPage + ProjectChatPane state-machine simulation (remounting pane resets lastPendingSeqRef to 0!)
  let activeWikiId: string | null = 'proj-A';
  let pendingChatPrompt: PendingPromptLike | null = null;
  let seqCounter = 0;
  let paneLastPendingSeq = 0;
  const sentCalls: Array<{ wikiId: string; text: string }> = [];

  const askInChat = (text: string) => {
    if (!activeWikiId) return;
    const seq = ++seqCounter;
    pendingChatPrompt = { seq, wikiId: activeWikiId, text };
  };
  const consumePendingPrompt = (seq: number) => {
    if (pendingChatPrompt && pendingChatPrompt.seq === seq) {
      pendingChatPrompt = null;
    }
  };
  const switchProject = (nextId: string | null) => {
    if (nextId !== activeWikiId) {
      pendingChatPrompt = null; // cleared in openProjectDetail / backToOverview / activeWiki?.id effect
      paneLastPendingSeq = 0; // <ProjectChatPane key={activeWiki.id} /> remounts with fresh ref
    }
    activeWikiId = nextId;
  };
  const runPaneEffect = (running = false, stopPhase: 'idle' | 'pending' | 'timedOut' | 'landed' = 'idle') => {
    if (!activeWikiId) return;
    const propPrompt =
      pendingChatPrompt && pendingChatPrompt.wikiId === activeWikiId ? pendingChatPrompt : null;
    if (!shouldConsumePendingPrompt(propPrompt, activeWikiId, paneLastPendingSeq, running, stopPhase)) {
      return;
    }
    if (!propPrompt) return;
    paneLastPendingSeq = propPrompt.seq;
    consumePendingPrompt(propPrompt.seq);
    sentCalls.push({ wikiId: activeWikiId, text: propPrompt.text });
  };

  // Flow 1: Ask in Project A -> switch to Project B -> return to Project A -> Overview -> Project A
  askInChat('结合「核心观点」提炼 30 秒口播');
  runPaneEffect(false);
  assert.deepEqual(sentCalls, [{ wikiId: 'proj-A', text: '结合「核心观点」提炼 30 秒口播' }]);
  assert.equal(pendingChatPrompt, null);

  switchProject('proj-B');
  runPaneEffect(false);
  assert.equal(sentCalls.length, 1, 'switching to Project B must send ZERO requests');

  switchProject('proj-A');
  runPaneEffect(false);
  assert.equal(sentCalls.length, 1, 'returning to Project A must send ZERO duplicate requests');

  switchProject(null); // Overview
  switchProject('proj-A'); // Re-open Project A
  runPaneEffect(false);
  assert.equal(sentCalls.length, 1, 'Overview -> Project A round-trip must send ZERO duplicate requests');

  // Flow 2: Ask in Project A while running === true -> switch to Project B -> return to Project A (now idle)
  askInChat('在生成期间点击的追问');
  runPaneEffect(true); // deferred while running
  assert.equal(sentCalls.length, 1);
  const deferredPrompt = pendingChatPrompt as PendingPromptLike | null;
  assert.ok(deferredPrompt && deferredPrompt.wikiId === 'proj-A');

  switchProject('proj-B');
  runPaneEffect(false);
  assert.equal(sentCalls.length, 1, 'deferred prompt from Project A must never fire in Project B');

  switchProject('proj-A');
  runPaneEffect(false);
  assert.equal(sentCalls.length, 1, 'deferred prompt abandoned on switch must never fire on return to Project A');

  // Flow 3: New ask in Project A after round-trip still works cleanly once
  askInChat('第二次新追问');
  runPaneEffect(false);
  runPaneEffect(false);
  assert.equal(sentCalls.length, 2);
  assert.deepEqual(sentCalls[1], { wikiId: 'proj-A', text: '第二次新追问' });

  // Verify real WikiPage.tsx & ProjectChatPane.tsx source wiring
  const [wikiSrc, paneSrc, mainSrc] = await Promise.all([
    readFile(path.join(REPO_ROOT, 'src/prep/WikiPage.tsx'), 'utf8'),
    readFile(path.join(REPO_ROOT, 'src/prep/projects/ProjectChatPane.tsx'), 'utf8'),
    readFile(path.join(REPO_ROOT, 'electron/main.ts'), 'utf8'),
  ]);
  assert.match(wikiSrc, /onConsumePendingPrompt=\{handleConsumePendingPrompt\}/);
  assert.match(wikiSrc, /setPendingChatPrompt\(\{ seq, wikiId, text \}\)/);
  assert.match(wikiSrc, /setPendingChatPrompt\(null\)/);
  assert.match(paneSrc, /pendingPrompt\.wikiId !== currentProjectId/);
  assert.match(paneSrc, /onConsumePendingPrompt\?\.\(pendingPrompt\.seq\)/);
  assert.match(mainSrc, /const isPresenting = ppt\.kind === 'show'/);
  assert.match(mainSrc, /meeting\.setPresentationContext\(/);
});

// ══════════════════════════════════════════════════════════════════════════════
// Issue #03 — Audio transcription must NOT leak active deck/project context into
//             unrelated recordings, imports, or historical re-transcriptions
// ══════════════════════════════════════════════════════════════════════════════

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

    // Simulate Deck A open in edit state (e.g., PDF in Prep) with sensitive slideTerms
    svc.setPresentationContext({
      isPresenting: false,
      deckId: 'deck-alpha',
      deckName: 'DeckA商业机密汇报',
      slideIndex: 2,
      slideTerms: ['DeckA商业机密汇报', '核心壁垒架构', '年度营收3.8亿'],
      projectId: wikiA.id,
    });

    // Build a real 3s WAV file to import
    const wavPath = path.join(dir, 'unrelated-note.wav');
    const wavBuf = encodeWav(makeSpeechPcm(3).buffer as ArrayBuffer, MEETING_SAMPLE_RATE);
    await writeFile(wavPath, wavBuf);

    // 1. Import unassociated audio (projectId: null) while Deck A PDF is in edit state
    const importedUnlinked = await svc.importAudioFile(wavPath, { projectId: null, title: '无关录音导入' });
    const doneUnlinked = await waitForMeetingStatus(importedUnlinked.id, ['ready', 'failed']);
    assert.equal(doneUnlinked.status, 'ready');
    assert.equal(doneUnlinked.deckId, null);
    assert.equal(doneUnlinked.deckName, null);
    assert.ok(capturedHints.length >= 1);
    for (const h of capturedHints) {
      assert.equal(h.terms.includes('DeckA商业机密汇报'), false, 'must NOT leak DeckA name');
      assert.equal(h.terms.includes('核心壁垒架构'), false, 'must NOT leak DeckA slide title');
      assert.equal(h.terms.includes('年度营收3.8亿'), false, 'must NOT leak DeckA key facts');
      assert.equal(h.terms.includes(wikiA.name), false, 'must NOT leak Project A name');
      assert.deepEqual(h.terms, [], 'unassociated import with no global hotwords must pass empty terms');
    }

    // 2. Import audio associated with Project B while Deck A is actively presenting!
    capturedHints.length = 0;
    svc.setPresentationContext({ isPresenting: true });
    const importedProjB = await svc.importAudioFile(wavPath, { projectId: wikiB.id, title: '贝塔音频导入' });
    const doneProjB = await waitForMeetingStatus(importedProjB.id, ['ready', 'failed']);
    assert.equal(doneProjB.status, 'ready');
    assert.ok(capturedHints.length >= 1);
    for (const h of capturedHints) {
      assert.ok(h.terms.includes(wikiB.name), 'should include its own Project B wiki name');
      assert.equal(h.terms.includes('DeckA商业机密汇报'), false, 'import must NEVER leak actively presenting DeckA');
      assert.equal(h.terms.includes('核心壁垒架构'), false);
      assert.equal(h.terms.includes(wikiA.name), false);
    }

    // 3. Historical retranscribe MUST NEVER read live ctx.slideTerms (even if ctx is presenting!)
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
    const m4aPath = meetingAudioPath(histSession.id, 'audio.m4a');
    await encodePcm16ToM4a(makeSpeechPcm(3), m4aPath, MEETING_SAMPLE_RATE);
    histSession.hasAudio = true;
    histSession.audioFileName = 'audio.m4a';
    histSession.audioUrl = meetingAudioUrl(histSession.id, 'audio.m4a');
    histSession.durationMs = 3000;
    await saveMeeting(histSession);

    const retranscribed = await svc.retranscribe(histSession.id);
    assert.equal(retranscribed?.status, 'ready');
    assert.ok(capturedHints.length >= 1);
    for (const h of capturedHints) {
      assert.equal(h.terms.includes('LiveWorkspaceSecretTerm'), false, 'historical retranscribe must NEVER read live ctx.slideTerms');
      assert.equal(h.terms.includes('DeckA商业机密汇报'), false);
      assert.equal(h.terms.includes(wikiA.name), false);
      assert.deepEqual(h.terms, []);
    }

    // 4. Even if a historical session previously had deckId === ctx.deckId, retranscribe still reads ZERO live ctx.slideTerms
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
    const m4aPath2 = meetingAudioPath(histSameDeck.id, 'audio.m4a');
    await encodePcm16ToM4a(makeSpeechPcm(3), m4aPath2, MEETING_SAMPLE_RATE);
    histSameDeck.hasAudio = true;
    histSameDeck.audioFileName = 'audio.m4a';
    histSameDeck.audioUrl = meetingAudioUrl(histSameDeck.id, 'audio.m4a');
    histSameDeck.durationMs = 3000;
    await saveMeeting(histSameDeck);

    const retranscribedSameDeck = await svc.retranscribe(histSameDeck.id);
    assert.equal(retranscribedSameDeck?.status, 'ready');
    assert.ok(capturedHints.length >= 1);
    for (const h of capturedHints) {
      assert.ok(h.terms.includes(wikiA.name), 'should include session own projectId wiki name');
      assert.equal(
        h.terms.includes('LiveWorkspaceSecretTerm'),
        false,
        'retranscribe must NEVER read live ctx.slideTerms even when deckId matches',
      );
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

    // Pure helper truth-table sanity checks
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
    assert.equal(
      shouldIncludeLiveSlideTerms({ mode: 'import', deckId: 'deck-A', projectId: wikiA.id }, showCtx),
      false,
    );
    assert.equal(
      shouldIncludeLiveSlideTerms({ mode: 'online', deckId: null, projectId: null }, showCtx),
      false,
    );
    assert.equal(
      shouldIncludeLiveSlideTerms({ mode: 'online', deckId: 'deck-A', projectId: wikiA.id }, showCtx),
      true,
    );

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

      // Case A: Deck A is open in edit state (PDF not presenting). User starts recording with projectId: null.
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
      assert.equal(unlinkedRec.deckId, null, 'unassociated recording while not presenting must NOT bind Deck A');
      assert.equal(unlinkedRec.deckName, null);
      assert.equal(svc.state().recording?.deckName, null);
      assert.equal(svc.state().recording?.slideIndex, null);
      svc.onListenerReady();

      // Switching slides in background edit state mid-recording must NOT bind or pollute this session!
      svc.setPresentationContext({
        isPresenting: false,
        slideIndex: 3,
        slideTerms: ['DeckA商业机密', '第3页保密内容'],
      });
      assert.equal(svc.state().activeMeeting?.deckId, null);
      assert.equal(svc.state().recording?.slideIndex, null);

      const sampleBuf = makeSpeechPcm(1).buffer as ArrayBuffer;
      svc.onClip({
        pcm: sampleBuf,
        sampleRate: MEETING_SAMPLE_RATE,
        startedAt: unlinkedRec.startedAt + 500,
        endedAt: unlinkedRec.startedAt + 1500,
        channel: 'mic',
      });
      const wait1 = Date.now() + 2000;
      while (Date.now() < wait1 && (svc.state().recording?.pendingClips ?? 0) > 0) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(capturedHints.length, 1);
      assert.deepEqual(capturedHints[0].terms, [], 'unassociated recording must leak ZERO Deck A terms');
      await svc.stopRecording({ skipFinalize: true });

      // Case B: User explicitly picks Project B while Deck A belongs to Project A -> ZERO Deck A leak
      capturedHints.length = 0;
      const projBRec = await svc.startRecording({ mode: 'online', projectId: wikiB.id, title: '贝塔项目录音' });
      assert.ok(projBRec);
      assert.equal(projBRec.deckId, null);
      assert.equal(projBRec.deckName, null);
      svc.onListenerReady();
      svc.onClip({
        pcm: sampleBuf,
        sampleRate: MEETING_SAMPLE_RATE,
        startedAt: projBRec.startedAt + 500,
        endedAt: projBRec.startedAt + 1500,
        channel: 'mic',
      });
      const wait2 = Date.now() + 2000;
      while (Date.now() < wait2 && (svc.state().recording?.pendingClips ?? 0) > 0) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(capturedHints.length, 1);
      const projBTerms: string[] = [...capturedHints[0].terms];
      assert.deepEqual(projBTerms, [wikiB.name]);
      assert.equal(projBTerms.includes('DeckA商业机密'), false);
      await svc.stopRecording({ skipFinalize: true });

      // Case C: User IS actively presenting Deck A (`isPresenting: true`) -> DOES bind Deck A & include Deck A terms!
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
      assert.equal(presentingRec.deckName, 'DeckA商业机密');
      assert.equal(presentingRec.projectId, wikiA.id);
      assert.equal(svc.state().recording?.slideIndex, 4);
      svc.onListenerReady();

      svc.onClip({
        pcm: sampleBuf,
        sampleRate: MEETING_SAMPLE_RATE,
        startedAt: presentingRec.startedAt + 500,
        endedAt: presentingRec.startedAt + 1500,
        channel: 'mic',
      });
      const wait3 = Date.now() + 2000;
      while (Date.now() < wait3 && (svc.state().recording?.pendingClips ?? 0) > 0) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(capturedHints.length, 1);
      const presentingTerms: string[] = [...capturedHints[0].terms];
      assert.ok(presentingTerms.includes('DeckA商业机密'), 'presenting recording MUST include Deck A name');
      assert.ok(presentingTerms.includes('核心指标99.9%'), 'presenting recording MUST include Deck A slide terms');
      assert.ok(presentingTerms.includes(wikiA.name), 'presenting recording MUST include Project A name');

      // Mid-recording switch of live context to an unrelated Deck B must NOT leak Deck B terms into Deck A's session!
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
      const wait4 = Date.now() + 2000;
      while (Date.now() < wait4 && (svc.state().recording?.pendingClips ?? 0) > 0) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(capturedHints.length, 1);
      const afterSwitchTerms: string[] = [...capturedHints[0].terms];
      assert.equal(afterSwitchTerms.includes('UnrelatedDeckB'), false);
      assert.equal(afterSwitchTerms.includes('SecretFromB'), false);
      await svc.stopRecording({ skipFinalize: true });

      // Case D: Offline recording finalizeRecordedSession while NOT presenting (`projectId: null`) -> ZERO Deck A terms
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
      assert.equal(offlineUnlinked.deckId, null);
      svc.onListenerReady();
      svc.onPcmChunk({
        channel: 'mic',
        pcm: makeSpeechPcm(2).buffer as ArrayBuffer,
        sampleRate: MEETING_SAMPLE_RATE,
        startedAt: offlineUnlinked.startedAt + 100,
      });
      await svc.stopRecording();
      const offlineDone = await waitForMeetingStatus(offlineUnlinked.id, ['ready', 'failed']);
      assert.equal(offlineDone.status, 'ready');
      assert.equal(offlineDone.deckId, null);
      assert.ok(capturedHints.length >= 1);
      for (const h of capturedHints) {
        const terms: string[] = [...h.terms];
        assert.equal(terms.includes('DeckA商业机密'), false);
        assert.equal(terms.includes('离线隔离验证词'), false);
      }

      // Case E: Offline recording finalizeRecordedSession while actively presenting Deck A -> DOES include Deck A terms!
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
      assert.equal(offlinePresenting.deckId, 'deck-A');
      svc.onListenerReady();
      svc.onPcmChunk({
        channel: 'mic',
        pcm: makeSpeechPcm(2).buffer as ArrayBuffer,
        sampleRate: MEETING_SAMPLE_RATE,
        startedAt: offlinePresenting.startedAt + 100,
      });
      await svc.stopRecording();
      const offlinePresDone = await waitForMeetingStatus(offlinePresenting.id, ['ready', 'failed']);
      assert.equal(offlinePresDone.status, 'ready');
      assert.ok(capturedHints.length >= 1);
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

    // 1. OpenAI provider: empty terms/previous -> NO prompt field in multipart body
    let openaiBody = '';
    const openaiRes = await transcribe(wav, { terms: [], previous: '' }, { ...baseSettings, provider: 'openai' }, {
      fetchImpl: (async (_url, init) => {
        openaiBody = Buffer.from(init?.body as Uint8Array).toString('utf8');
        return new Response(JSON.stringify({ text: '干净转写' }), { status: 200 });
      }) as typeof fetch,
    });
    assert.equal(openaiRes, '干净转写');
    assert.equal(openaiBody.includes('name="prompt"'), false, 'OpenAI must not send prompt when hints are empty');

    // 2. Qwen provider: empty terms -> NO system message sent at all
    let qwenPayload: { messages: Array<{ role: string; content: unknown }> } | null = null;
    const qwenRes = await transcribe(wav, { terms: [], previous: '' }, { ...baseSettings, provider: 'qwen' }, {
      fetchImpl: (async (_url, init) => {
        qwenPayload = JSON.parse(String(init?.body ?? '{}'));
        return new Response(JSON.stringify({ choices: [{ message: { content: '百炼干净转写' } }] }), { status: 200 });
      }) as typeof fetch,
    });
    assert.equal(qwenRes, '百炼干净转写');
    assert.ok(qwenPayload);
    assert.equal(
      (qwenPayload as { messages: Array<{ role: string }> }).messages.some((m) => m.role === 'system'),
      false,
      'Qwen must not send system hotword message when terms are empty',
    );

    // 3. Gemini provider: empty terms -> NO 词表 prompt line (and scoped terms ARE forwarded when provided)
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
    assert.equal(geminiPayloadStr.includes('词表（只用于写对名词'), false, 'Gemini must not inject 词表 when terms are empty');

    // Verify all 3 providers DO forward explicitly scoped terms when present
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

// ══════════════════════════════════════════════════════════════════════════════
// Issue #04 — Retrying failed transcription ranges must NEVER delete valid or
//             starred segments (especially on the opposite channel)
// ══════════════════════════════════════════════════════════════════════════════

test('Issue #04: appendFailedRange merges overlapping same-channel ranges only and keeps mic/remote distinct', () => {
  const session = { failedRanges: undefined } as unknown as MeetingSession;
  appendFailedRange(session, { startMs: 2000, endMs: 3000, error: 'e1', channel: 'mic' });
  appendFailedRange(session, { startMs: 2200, endMs: 3200, error: 'e2', channel: 'remote' });
  assert.equal(session.failedRanges?.length, 2, 'mic and remote overlapping ranges must NOT merge');
  assert.equal(session.failedRanges?.[0].channel, 'mic');
  assert.equal(session.failedRanges?.[1].channel, 'remote');

  // Overlapping same-channel merges
  appendFailedRange(session, { startMs: 2800, endMs: 4000, error: 'e3', channel: 'mic' });
  assert.equal(session.failedRanges?.length, 2, 'overlapping mic ranges should merge into one');
  assert.deepEqual(session.failedRanges?.[0], { startMs: 2000, endMs: 4000, error: 'e3', channel: 'mic' });

  // Adjacent boundary-touching same-channel slices (endMs === next.startMs) do NOT merge
  appendFailedRange(session, { startMs: 4000, endMs: 5000, error: 'e4', channel: 'mic' });
  assert.equal(session.failedRanges?.length, 3, 'non-overlapping adjacent slices must remain separate');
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
    const m4aPath = meetingAudioPath(session.id, 'audio.m4a');
    await encodePcm16ToM4a(makeSpeechPcm(6), m4aPath, MEETING_SAMPLE_RATE);
    session.hasAudio = true;
    session.audioFileName = 'audio.m4a';
    session.audioUrl = meetingAudioUrl(session.id, 'audio.m4a');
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
    session.failedRanges = [
      {
        startMs: 2000,
        endMs: 2500,
        error: 'live mic 503',
        channel: 'mic',
      },
    ];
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

    // 1. Retry FAILS again -> opposite-channel starred segment MUST be 100% preserved
    const afterFail = await svc.retranscribe(session.id, { onlyFailed: true });
    assert.ok(afterFail);
    assert.equal(afterFail.status, 'failed');
    assert.equal(afterFail.segments.length, 1, 'failed retry must NEVER delete existing segments');
    assert.equal(afterFail.segments[0].id, 'seg-other-starred');
    assert.equal(afterFail.segments[0].speaker, 'other');
    assert.equal(afterFail.segments[0].starred, true, 'starred flag must remain true');
    assert.equal(afterFail.segments[0].text, '对方非常关键的商业条款说明');
    assert.equal(afterFail.failedRanges?.length, 1);
    assert.equal(afterFail.failedRanges?.[0].channel, 'mic', 'failed range channel must survive retry failure');

    // 2. Retry returns EMPTY -> opposite-channel starred segment MUST STILL be 100% preserved
    mode = 'empty';
    const afterEmpty = await svc.retranscribe(session.id, { onlyFailed: true });
    assert.ok(afterEmpty);
    assert.equal(afterEmpty.status, 'failed');
    assert.equal(afterEmpty.segments.length, 1, 'empty retry must NEVER delete existing segments');
    assert.equal(afterEmpty.segments[0].id, 'seg-other-starred');
    assert.equal(afterEmpty.segments[0].starred, true);
    assert.equal(afterEmpty.failedRanges?.length, 1);
    assert.equal(afterEmpty.failedRanges?.[0].channel, 'mic');

    // 3. Retry SUCCEEDS -> opposite-channel starred segment STILL preserved, mic failedRange cleared & new segment inserted
    mode = 'succeed';
    const afterSuccess = await svc.retranscribe(session.id, { onlyFailed: true });
    assert.ok(afterSuccess);
    assert.equal(afterSuccess.status, 'ready');
    assert.equal(afterSuccess.failedRanges, undefined);
    assert.equal(afterSuccess.segments.length, 2);
    assert.equal(afterSuccess.segments[0].id, 'seg-other-starred');
    assert.equal(afterSuccess.segments[0].speaker, 'other');
    assert.equal(afterSuccess.segments[0].starred, true, 'other starred segment must NEVER be deleted or unstarred');
    assert.equal(afterSuccess.segments[0].text, '对方非常关键的商业条款说明');
    assert.equal(afterSuccess.segments[1].speaker, 'self', 'retried mic slice should be tagged self');
    assert.equal(afterSuccess.segments[1].startMs, 2000);
    assert.equal(afterSuccess.segments[1].endMs, 2500);
    assert.equal(afterSuccess.segments[1].text, '我方在2秒处的简短插话');

    svc.shutdown();
  });
});

test('Issue #04: remote failure never deletes identical-span self segment, same-channel replacement preserves stars, and legacy untagged failedRanges stay safe', async () => {
  // Unit assertions on mergeRetriedSegments & isSegmentEligibleForRetryReplacement
  const selfExact: MeetingTranscriptSegment = {
    id: 'seg-self-exact',
    speaker: 'self',
    startMs: 2000,
    endMs: 2500,
    text: '我方同步发言',
    starred: true,
  };
  assert.equal(
    isSegmentEligibleForRetryReplacement(selfExact, { startMs: 2000, endMs: 2500, channel: 'remote' }),
    false,
    'remote failure must NEVER replace self segment even with identical timestamps',
  );
  const mergedOpp = mergeRetriedSegments(
    [selfExact],
    [{ startMs: 2000, endMs: 2500, channel: 'remote' }],
    [{ id: 'seg-new-remote', speaker: 'other', startMs: 2000, endMs: 2500, text: '对方同时回应' }],
  );
  assert.equal(mergedOpp.length, 2);
  assert.ok(mergedOpp.some((s) => s.id === 'seg-self-exact' && s.starred === true));
  assert.ok(mergedOpp.some((s) => s.id === 'seg-new-remote' && s.speaker === 'other'));

  // Same-channel contained starred segment replacement preserves starred: true
  const mergedStarred = mergeRetriedSegments(
    [{ id: 'seg-old-mic', speaker: 'self', startMs: 2050, endMs: 2450, text: '残缺旧文本', starred: true }],
    [{ startMs: 2000, endMs: 2500, channel: 'mic' }],
    [{ id: 'seg-new-mic', speaker: 'self', startMs: 2000, endMs: 2500, text: '补全后的完整文本' }],
  );
  assert.equal(mergedStarred.length, 1);
  assert.equal(mergedStarred[0].id, 'seg-new-mic');
  assert.equal(mergedStarred[0].starred, true, 'replacing a starred same-channel segment must preserve starred: true');

  // End-to-end backward compatibility when failedRange.channel is undefined
  await withTempMeetingEnv('release-04-legacy-', async () => {
    const wikiSvc = new WikiService();
    await wikiSvc.init();

    const legacy = await createMeeting({
      id: '20261216-110500-legacy',
      title: '旧版无channel字段失败段',
      mode: 'offline',
      status: 'failed',
    });
    const m4aPath = meetingAudioPath(legacy.id, 'audio.m4a');
    await encodePcm16ToM4a(makeSpeechPcm(6), m4aPath, MEETING_SAMPLE_RATE);
    legacy.hasAudio = true;
    legacy.audioFileName = 'audio.m4a';
    legacy.audioUrl = meetingAudioUrl(legacy.id, 'audio.m4a');
    legacy.durationMs = 6000;
    legacy.segments = [
      {
        id: 'seg-long-room',
        speaker: 'room',
        startMs: 500,
        endMs: 5800,
        text: '一段跨越整段的完整记录',
        starred: true,
      },
    ];
    // Notice: NO `channel` property (older session JSON format)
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

    // Retry fails -> legacy segment 100% preserved
    const afterFail = await svc.retranscribe(legacy.id, { onlyFailed: true });
    assert.ok(afterFail);
    assert.equal(afterFail.status, 'failed');
    assert.equal(afterFail.segments.length, 1);
    assert.equal(afterFail.segments[0].id, 'seg-long-room');
    assert.equal(afterFail.segments[0].starred, true);
    assert.equal(afterFail.failedRanges?.length, 1);
    assert.equal(afterFail.failedRanges?.[0].channel, undefined);

    // Retry succeeds -> long segment [500, 5800] extending substantially beyond [2000, 2500] is STILL preserved!
    shouldFail = false;
    const afterOk = await svc.retranscribe(legacy.id, { onlyFailed: true });
    assert.ok(afterOk);
    assert.equal(afterOk.status, 'ready');
    assert.equal(afterOk.failedRanges, undefined);
    assert.equal(afterOk.segments.length, 2);
    assert.ok(afterOk.segments.some((s) => s.id === 'seg-long-room' && s.starred === true));
    assert.ok(afterOk.segments.some((s) => s.text === '补转的小片段' && s.startMs === 2000 && s.endMs === 2500));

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
        await new Promise((r) => setTimeout(r, 15));
      }

      const active = svc.state().activeMeeting;
      assert.equal(active?.failedRanges?.length, 2, 'overlapping mic and remote failures must both be recorded');
      assert.deepEqual(
        active?.failedRanges?.map((r) => r.channel).sort(),
        ['mic', 'remote'],
        'live failures must tag failedRanges with exact channel',
      );
      await svc.stopRecording({ skipFinalize: true });
      svc.shutdown();
    });

    // Multi-slice retry (5 failed slices -> triggers periodic checkpoint at slice 4):
    // Even if slices fail across checkpoint boundary, existing opposite-channel starred segment is preserved at EVERY checkpoint!
    const multi = await createMeeting({
      id: '20261216-111000-chkpt',
      title: '多段补转检查点保护',
      mode: 'online',
      status: 'failed',
    });
    const m4aPath = meetingAudioPath(multi.id, 'audio.m4a');
    await encodePcm16ToM4a(makeSpeechPcm(10), m4aPath, MEETING_SAMPLE_RATE);
    multi.hasAudio = true;
    multi.audioFileName = 'audio.m4a';
    multi.audioUrl = meetingAudioUrl(multi.id, 'audio.m4a');
    multi.durationMs = 10000;
    multi.segments = [
      {
        id: 'seg-other-anchor',
        speaker: 'other',
        startMs: 500,
        endMs: 9500,
        text: '全程对方核心发言',
        starred: true,
      },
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
          // Right before slice 5 starts (after slice 4 checkpoint saved to disk!), inspect persisted session on disk
          const onDisk = await loadMeeting(multi.id);
          assert.ok(onDisk);
          assert.ok(
            onDisk.segments.some((s) => s.id === 'seg-other-anchor' && s.starred === true),
            'checkpoint on disk must keep opposite-channel starred segment intact',
          );
          assert.ok(
            onDisk.failedRanges?.every((r) => r.channel === 'mic'),
            'checkpoint on disk must preserve channel on failed & remaining ranges',
          );
          checkpointVerified = true;
        }
        throw new TranscribeError('all slices fail', 503);
      },
      1,
    );
    await svcMulti.init();
    const res = await svcMulti.retranscribe(multi.id, { onlyFailed: true });
    assert.equal(checkpointVerified, true, 'must have verified checkpoint after slice 4');
    assert.ok(res);
    assert.equal(res.status, 'failed');
    assert.equal(res.segments.length, 1);
    assert.equal(res.segments[0].id, 'seg-other-anchor');
    assert.equal(res.segments[0].starred, true);
    assert.equal(res.failedRanges?.length, 5);
    assert.ok(res.failedRanges?.every((r) => r.channel === 'mic'));
    svcMulti.shutdown();
  });
});
