import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import Module from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import type { AgentMessage, AgentToolSpec } from './llm-agent';
import {
  createMeeting,
  loadMeeting,
  meetingAudioPath,
  meetingRawPcmPath,
  recoverInterruptedMeetings,
  saveMeeting,
} from './meeting-store';
import type { Deck, WikiChatMessage, WikiConflictItem, WikiQaItem, WikiRawSource } from './types';
import {
  buildNormalizedWikiChatMessages,
  buildScopedWikiTools,
  buildStaticPrefix,
  resolveAttachmentTextBlock,
  runWikiChatTurn,
  type WikiChatTurnRunner,
} from './wiki-chat-agent';
import { WikiService } from './wiki-service';
import {
  buildWikiRecallBundle,
  loadWiki,
  loadWikiChatStore,
  saveWikiDetail,
  wikiDir,
  writeWikiRawFile,
} from './wiki-store';

let tmpRoot = '';
const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = ['MEETING_TEST_ROOT', 'WIKI_TEST_ROOT', 'DECK_TEST_ROOT', 'SETTINGS_TEST_ROOT'] as const;

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'auro-audit-core-fixes-'));
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
  }
  process.env.MEETING_TEST_ROOT = path.join(tmpRoot, 'meetings');
  process.env.WIKI_TEST_ROOT = path.join(tmpRoot, 'wikis');
  process.env.DECK_TEST_ROOT = path.join(tmpRoot, 'decks');
  process.env.SETTINGS_TEST_ROOT = path.join(tmpRoot, 'settings');
  await Promise.all([
    mkdir(process.env.MEETING_TEST_ROOT, { recursive: true }),
    mkdir(process.env.WIKI_TEST_ROOT, { recursive: true }),
    mkdir(process.env.DECK_TEST_ROOT, { recursive: true }),
    mkdir(process.env.SETTINGS_TEST_ROOT, { recursive: true }),
  ]);
});

after(async () => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
});

async function withIsolatedSubRoot<T>(
  envKey: 'MEETING_TEST_ROOT' | 'WIKI_TEST_ROOT' | 'DECK_TEST_ROOT',
  prefix: string,
  fn: (dir: string) => Promise<T>,
): Promise<T> {
  const prev = process.env[envKey];
  const dir = await mkdtemp(path.join(tmpRoot, prefix));
  process.env[envKey] = dir;
  try {
    return await fn(dir);
  } finally {
    if (prev === undefined) delete process.env[envKey];
    else process.env[envKey] = prev;
  }
}

// ── P1-1: Startup init races (main.ts, recoverInterruptedMeetings, wiki.init) ─

test('P1-1: recoverInterruptedMeetings excludes active sessions; wiki.init protects startup bundles & deletedIds', async () => {
  await withIsolatedSubRoot('MEETING_TEST_ROOT', 'p1-1-mtg-', async () => {
    const active = await createMeeting({ mode: 'offline', status: 'recording', title: '正在录的新会议' });
    const crashed = await createMeeting({ mode: 'offline', status: 'recording', title: '上次崩溃的会议' });
    await writeFile(meetingRawPcmPath(crashed.id, 'mic'), Buffer.alloc(3200, 1));

    const recovered = await recoverInterruptedMeetings({
      excludeIds: [active.id],
    });
    assert.equal(recovered, 1);

    const activeAfter = await loadMeeting(active.id);
    const crashedAfter = await loadMeeting(crashed.id);
    assert.equal(activeAfter?.status, 'recording', 'active recording session must not be marked failed');
    assert.equal(crashedAfter?.status, 'failed');
    assert.equal(crashedAfter?.recoveredPcm, true);
  });

  await withIsolatedSubRoot('WIKI_TEST_ROOT', 'p1-1-wiki-', async () => {
    const svc = new WikiService();
    const w1 = await svc.create({ name: '启动期新建项目' });
    const w2 = await svc.create({ name: '启动期秒删项目' });
    // Modify w1 page in-memory/disk after creation, and delete w2
    await svc.updatePage(w1.id, 'stance-and-redlines', '# 最新立场\n不可松口底线：必须私有化部署。');
    await svc.delete(w2.id);

    await svc.init();
    const state = svc.state();
    assert.equal(state.wikis.some((w) => w.id === w1.id), true);
    assert.equal(state.wikis.some((w) => w.id === w2.id), false, 'deleted wiki must not reappear after init()');
    const coachCtx = svc.getCoachContextSync(w1.id, '私有化');
    assert.match(coachCtx.stanceBlock, /不可松口底线/);
    assert.equal(svc.getCoachContextSync(w2.id, 'anything').stanceBlock, '');
  });

  const mainSrc = await readFile(path.resolve(__dirname, '../electron/main.ts'), 'utf8');
  assert.doesNotMatch(mainSrc, /void wiki\.init\(/);
  assert.doesNotMatch(mainSrc, /void meeting\.init\(/);
  const startupSection = mainSrc.slice(mainSrc.indexOf('app.whenReady().then('));
  const initPromiseIdx = startupSection.indexOf('await Promise.all([');
  const wikiInitIdx = startupSection.indexOf('wiki.init()', initPromiseIdx);
  const meetingInitIdx = startupSection.indexOf('meeting.init()', initPromiseIdx);
  const shortcutsIdx = startupSection.indexOf('registerShortcuts();');
  const showPrepIdx = startupSection.indexOf('showPrepWindow();');
  assert.ok(initPromiseIdx > 0 && wikiInitIdx > initPromiseIdx && meetingInitIdx > initPromiseIdx);
  assert.ok(wikiInitIdx < shortcutsIdx && meetingInitIdx < shortcutsIdx);
  assert.ok(shortcutsIdx < showPrepIdx);
});

// ── P1-2 & P1-3: Meeting transcode failure recoveredPcm & listener crash cleanup ─

test('P1-2: hydrateSession dynamically detects non-empty raw PCM when !hasAudio, and clears it once audio.m4a exists', async () => {
  await withIsolatedSubRoot('MEETING_TEST_ROOT', 'p1-2-hydrate-', async () => {
    const m = await createMeeting({ mode: 'offline', status: 'failed', title: '转码失败的会议' });
    m.error = '处理失败：afconvert timeout';
    m.recoveredPcm = undefined;
    await saveMeeting(m);

    // Without PCM, recoveredPcm stays undefined
    const beforePcm = await loadMeeting(m.id);
    assert.equal(beforePcm?.recoveredPcm, undefined);

    // Non-empty raw PCM on disk must be dynamically surfaced as recoveredPcm = true
    await writeFile(meetingRawPcmPath(m.id, 'mic'), Buffer.alloc(6400, 7));
    const withPcm = await loadMeeting(m.id);
    assert.equal(withPcm?.hasAudio, false);
    assert.equal(withPcm?.recoveredPcm, true);

    // Once archived audio.m4a exists, hasAudio becomes true and recoveredPcm clears
    await writeFile(meetingAudioPath(m.id, 'audio.m4a'), Buffer.from('fake-m4a-bytes'));
    withPcm!.audioFileName = 'audio.m4a';
    await saveMeeting(withPcm!);
    const withAudio = await loadMeeting(m.id);
    assert.equal(withAudio?.hasAudio, true);
    assert.equal(withAudio?.recoveredPcm, undefined);
  });
});

test('P1-2 & P1-3: MeetingService destroys crashed listener on render-process-gone and preserves recoveredPcm on transcode failure', async () => {
  await withIsolatedSubRoot('MEETING_TEST_ROOT', 'p1-2-3-svc-', async () => {
    const createdWindows: FakeMeetingWindow[] = [];

    class FakeMeetingWindow extends EventEmitter {
      webContents: EventEmitter & {
        id: number;
        mainFrame: object;
        session: { setDisplayMediaRequestHandler: (fn: unknown) => void };
      };
      destroyed = false;
      destroyCalls = 0;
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
        this.destroyCalls += 1;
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
      if (request === './meeting-audio') {
        const actual = origLoad.call(this, request, parent, isMain) as typeof import('./meeting-audio');
        return {
          ...actual,
          encodePcm16ToM4a: async () => {
            throw new Error('afconvert timed out after 120s');
          },
        };
      }
      return origLoad.call(this, request, parent, isMain);
    };

    try {
      const { MeetingService } = require('./meeting-service') as typeof import('./meeting-service');
      const wikiSvc = new WikiService();
      const svc = new MeetingService({ preload: '/fake/preload.js', page: 'listen' }, wikiSvc);

      const session = await svc.startRecording({ mode: 'offline', title: '崩溃与转码失败回归' });
      assert.ok(session);
      assert.equal(createdWindows.length, 1);
      const win = createdWindows[0];

      // Feed a valid PCM chunk so raw mic PCM file is non-empty on disk
      const samples = new Int16Array(3200).fill(500);
      svc.onPcmChunk({ channel: 'mic', pcm: samples.buffer, sampleRate: 16000, startedAt: Date.now() });

      // Simulate renderer crash (render-process-gone): window MUST be destroyed (P1-3)
      // and stopRecording -> finalizeRecordedSession fails encoding -> recoveredPcm MUST be true (P1-2)
      win.webContents.emit('render-process-gone');
      assert.equal(win.destroyed, true, 'crashed listener BrowserWindow must be destroyed immediately');
      assert.equal(win.destroyCalls, 1);

      // Wait for async stopRecording + finalizeRecordedSession to settle
      const deadline = Date.now() + 3000;
      let latest = await loadMeeting(session.id);
      while (Date.now() < deadline && latest?.status !== 'failed') {
        await new Promise((r) => setTimeout(r, 30));
        latest = await loadMeeting(session.id);
      }
      assert.equal(latest?.status, 'failed');
      assert.equal(latest?.hasAudio, false);
      assert.equal(latest?.recoveredPcm, true, 'transcode failure must preserve recoveredPcm = true');
      assert.equal(existsSync(meetingRawPcmPath(session.id, 'mic')), true, 'raw PCM must remain on disk');

      await svc.shutdown();
    } finally {
      modAny._load = origLoad;
      if (prevSvc) require.cache[svcPath] = prevSvc;
      else delete require.cache[svcPath];
    }
  });
});

// ── P1-4: Follower backoff, circuit breaker & no sync reopen on teardown ─────

test('P1-4: Follower prevents synchronous reopen inside teardown changed callback, backs off exponentially, and trips circuit breaker', async () => {
  let fakeNow = 10_000;
  let createdCount = 0;

  class FakeFollowerWindow extends EventEmitter {
    webContents = new EventEmitter();
    destroyed = false;
    constructor() {
      super();
      createdCount += 1;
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
        BrowserWindow: FakeFollowerWindow,
        systemPreferences: {
          getMediaAccessStatus: () => 'granted',
          askForMediaAccess: async () => true,
        },
        app: { getPath: () => tmpRoot },
      };
    }
    if (request === './pages') {
      return {
        loadPage: async () => {
          throw new Error('listen bundle unavailable');
        },
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    const { Follower } = require('./follower') as typeof import('./follower');
    const follower = new Follower(
      { preload: '/fake/preload.js', page: 'listen' },
      { baseBackoffMs: 1000, maxConsecutiveFailures: 4, now: () => fakeNow },
    );
    const target = { page: 'deck:P1', script: '第一句。/ 第二句。', terms: [] };

    // Simulate legacy main.ts pattern where 'changed' listener synchronously calls follower.sync(target)
    follower.on('changed', () => {
      follower.sync(target);
    });

    // Attempt 1 fails -> synchronous 'changed' callback MUST NOT reopen a second window
    follower.sync(target);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(createdCount, 1, 'teardown changed callback must not synchronously reopen listener');

    // Attempt 2 (explicit retry after first failure) fails -> backoff becomes 1000ms
    follower.sync(target);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(createdCount, 2);

    // Sync before 1000ms backoff elapses -> blocked
    fakeNow += 500;
    follower.sync(target);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(createdCount, 2, 'must respect 1000ms backoff after 2nd failure');

    // Advance past 1000ms -> Attempt 3 fails -> backoff becomes 2000ms
    fakeNow += 500;
    follower.sync(target);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(createdCount, 3);

    // Sync after 1500ms (< 2000ms) -> blocked
    fakeNow += 1500;
    follower.sync(target);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(createdCount, 3, 'must respect 2000ms exponential backoff after 3rd failure');

    // Advance past 2000ms -> Attempt 4 fails -> circuit breaker trips (maxConsecutiveFailures = 4)
    fakeNow += 600;
    follower.sync(target);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(createdCount, 4);

    // Even hours later, circuit breaker stays open until close()
    fakeNow += 3_600_000;
    follower.sync(target);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(createdCount, 4, 'circuit breaker must stop reopening after max consecutive failures');

    // Reset via sync(null) allows opening again
    follower.sync(null);
    follower.sync(target);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(createdCount, 5);
    follower.sync(null);
  } finally {
    modAny._load = origLoad;
    if (prevFollower) require.cache[followerPath] = prevFollower;
    else delete require.cache[followerPath];
  }

  const mainSrc = await readFile(path.resolve(__dirname, '../electron/main.ts'), 'utf8');
  assert.doesNotMatch(mainSrc, /follower\.on\('changed',\s*pushHudStatus\)/);
});

// ── P1-5: saveWikiDetail always returns freshly read chat state ──────────────

test('P1-5: saveWikiDetail returns fresh chatStore state instead of stale detail snapshot', async () => {
  await withIsolatedSubRoot('WIKI_TEST_ROOT', 'p1-5-wiki-', async () => {
    const runner: WikiChatTurnRunner = async () => ({
      text: '实时对话回复内容',
      thinking: '',
      toolCalls: [],
      hadReasoningField: false,
    });
    const svc = new WikiService(undefined, runner);
    const created = await svc.create({ name: '实时聊天不回退测试' });

    // Capture stale detail BEFORE concurrent chat activity (simulates start of 20s compile)
    const staleBeforeChat = (await loadWiki(created.id))!;
    assert.equal(staleBeforeChat.chatMessages?.length, 0);

    // Meanwhile user chats and switches model selection
    await svc.chat({ wikiId: created.id, prompt: '编译期间的新问题' });
    await svc.setChatModelSelection(created.id, { engine: 'claude-cli', model: 'claude-sonnet-4-5' });
    const afterChat = (await loadWiki(created.id))!;
    assert.equal(afterChat.chatMessages?.length, 2);
    assert.equal(afterChat.chatModelSelection?.engine, 'claude-cli');

    // Compile finishes and saves staleBeforeChat (with updated page content)
    staleBeforeChat.pages[0].markdown = '# 更新后的立场页\n编译完成。';
    const saved = await saveWikiDetail(staleBeforeChat);

    assert.equal(saved.chatMessages?.length, 2, 'saveWikiDetail must preserve newly added chatMessages');
    assert.equal(saved.chatMessages?.[1]?.text, '实时对话回复内容');
    assert.equal(saved.chatModelSelection?.engine, 'claude-cli');
    assert.equal(saved.activeChatSessionId, afterChat.activeChatSessionId);
  });
});

// ── P1-6: Wiki Chat concurrency races (turn registration, savedToQa, delete) ─

test('P1-6: WikiService registers turn ownership synchronously, preserves concurrent savedToQa, and never resurrects deleted wiki', async () => {
  await withIsolatedSubRoot('WIKI_TEST_ROOT', 'p1-6-wiki-', async () => {
    let callIdx = 0;
    let releaseTurn2!: () => void;
    let turn2Started!: () => void;
    const turn2StartedPromise = new Promise<void>((r) => {
      turn2Started = r;
    });

    const runner: WikiChatTurnRunner = async (_sys, _msgs, _tools, opts) => {
      callIdx += 1;
      const myCall = callIdx;
      if (myCall === 1) {
        return { text: '第一轮答复', thinking: '', toolCalls: [], hadReasoningField: false };
      }
      if (myCall === 2) {
        turn2Started();
        await new Promise<void>((resolve, reject) => {
          releaseTurn2 = resolve;
          opts.signal?.addEventListener('abort', () =>
            reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
          );
        });
        return { text: '第二轮答复', thinking: '', toolCalls: [], hadReasoningField: false };
      }
      return { text: `第${myCall}轮答复`, thinking: '', toolCalls: [], hadReasoningField: false };
    };

    const svc = new WikiService(undefined, runner);
    const wiki = await svc.create({ name: '并发竞态测试项目' });

    // 1. Seed turn 1 so we have an assistant message to mark savedToQa during turn 2
    const afterTurn1 = await svc.chat({ wikiId: wiki.id, prompt: '第一轮提问' });
    const firstAssistantId = afterTurn1?.chatMessages?.find((m) => m.role === 'assistant')?.id;
    assert.ok(firstAssistantId);

    // 2. Start turn 2; while turn 2 is awaiting LLM, mark turn 1's answer as savedToQa
    const turn2Promise = svc.chat({ wikiId: wiki.id, prompt: '第二轮提问' });
    await turn2StartedPromise;
    await svc.markChatMessageSavedQa(wiki.id, firstAssistantId);
    releaseTurn2();
    const afterTurn2 = await turn2Promise;

    const persistedStore = await loadWikiChatStore(wiki.id);
    const activeSession = persistedStore.sessions.find((s) => s.id === persistedStore.activeSessionId)!;
    const savedMsg1 = activeSession.messages.find((m) => m.id === firstAssistantId);
    assert.equal(savedMsg1?.savedToQa, true, 'concurrent savedToQa flag must not be clobbered by in-flight chat turn');
    assert.equal(activeSession.messages.at(-1)?.text, '第二轮答复');
    assert.equal(afterTurn2?.chatMessages?.find((m) => m.id === firstAssistantId)?.savedToQa, true);

    // 3. Synchronous pre-await turn registration: fire chat(A) then immediately clearChat() in the same tick
    const racedChat = svc.chat({ wikiId: wiki.id, prompt: '会被立刻清空抢占的提问' });
    const clearPromise = svc.clearChat(wiki.id);
    await Promise.all([racedChat, clearPromise]);
    const storeAfterClear = await loadWikiChatStore(wiki.id);
    const sessAfterClear = storeAfterClear.sessions.find((s) => s.id === storeAfterClear.activeSessionId)!;
    assert.equal(sessAfterClear.messages.length, 0, 'pre-await chat() must be superseded by same-tick clearChat()');

    // 4. Deleting wiki while chat operations race must never resurrect the directory on disk
    const wikiToDelete = await svc.create({ name: '待删除防复活项目' });
    const dirPath = wikiDir(wikiToDelete.id);
    assert.equal(existsSync(dirPath), true);

    const pRename = svc.renameChatSession(
      wikiToDelete.id,
      wikiToDelete.activeChatSessionId!,
      '不应复活目录的标题',
    );
    const pDelete = svc.delete(wikiToDelete.id);
    const pModel = svc.setChatModelSelection(wikiToDelete.id, { engine: 'codex-cli' });
    await Promise.all([pRename, pDelete, pModel]);

    assert.equal(existsSync(dirPath), false, 'deleted wiki directory must never be resurrected by racing chat writes');
  });
});

// ── P1-7: Wiki chat history normalization (never starts with role: "model") ──

test('P1-7: buildNormalizedWikiChatMessages strips leading non-user turns, merges same-role turns, and pins staticPrefix to messages[0]', () => {
  const mkMsg = (id: string, role: 'user' | 'assistant', text: string, runStatus?: WikiChatMessage['runStatus']): WikiChatMessage => ({
    id,
    role,
    text,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...(runStatus ? { runStatus } : {}),
  });

  // Case 1: 9 valid messages after filtering an error -> .slice(-8) starts with assistant!
  const historyStartsAssistant: WikiChatMessage[] = [
    mkMsg('u0', 'user', '问题0'),
    mkMsg('a0', 'assistant', '回答0'),
    mkMsg('u1', 'user', '问题1'),
    mkMsg('a1', 'assistant', '报错', 'error'),
    mkMsg('u2', 'user', '问题2'),
    mkMsg('a2', 'assistant', '回答2'),
    mkMsg('u3', 'user', '问题3'),
    mkMsg('a3', 'assistant', '回答3'),
    mkMsg('u4', 'user', '问题4'),
    mkMsg('a4', 'assistant', '回答4'),
  ];

  const msgs1 = buildNormalizedWikiChatMessages(historyStartsAssistant, 'STATIC_PREFIX', 'CURRENT_Q');
  assert.equal(msgs1[0].role, 'user', 'messages[0] must always have role user');
  assert.equal(msgs1[0].role === 'user' ? msgs1[0].staticPrefix : undefined, 'STATIC_PREFIX');
  // Strict alternation: user, assistant, user, assistant, ..., user
  for (let i = 0; i < msgs1.length; i += 1) {
    assert.equal(msgs1[i].role, i % 2 === 0 ? 'user' : 'assistant', `turn ${i} must strictly alternate`);
  }
  assert.equal(msgs1[msgs1.length - 1].role, 'user');

  // Case 2: Trailing unanswered user turn (prior assistant errored) merges cleanly with current turn
  const historyTrailingUser: WikiChatMessage[] = [
    mkMsg('u1', 'user', '第一问'),
    mkMsg('a1', 'assistant', '第一答'),
    mkMsg('u2', 'user', '失败的那一问'),
    mkMsg('a2', 'assistant', '请求失败', 'error'),
  ];
  const msgs2 = buildNormalizedWikiChatMessages(historyTrailingUser, 'STATIC_PREFIX', '追问内容');
  assert.deepEqual(
    msgs2.map((m) => m.role),
    ['user', 'assistant', 'user'],
  );
  assert.equal(msgs2[0].role === 'user' ? msgs2[0].staticPrefix : undefined, 'STATIC_PREFIX');
  assert.match(msgs2[2].role === 'user' ? msgs2[2].text : '', /失败的那一问/);
  assert.match(msgs2[2].role === 'user' ? msgs2[2].text : '', /追问内容/);

  // Case 3: Only assistant messages in history -> stripped cleanly, staticPrefix attaches to current turn
  const msgs3 = buildNormalizedWikiChatMessages([mkMsg('a-only', 'assistant', '孤立回复')], 'STATIC_PREFIX', '新问题');
  assert.equal(msgs3.length, 1);
  assert.equal(msgs3[0].role, 'user');
  assert.equal(msgs3[0].role === 'user' ? msgs3[0].staticPrefix : undefined, 'STATIC_PREFIX');
});

// ── P2-4 & P2-5: StagePlayer.startStudioHtml hiddenSlides + main.ts wiring ───

test('P2-4: StagePlayer.startStudioHtml honors hiddenSlides and resolves initial visible slide via resolveVisibleStageSlide', async () => {
  class FakeStageWin extends EventEmitter {
    webContents = Object.assign(new EventEmitter(), { send: () => {}, focus: () => {} });
    destroyed = false;
    isDestroyed() {
      return this.destroyed;
    }
    isFocused() {
      return true;
    }
    setTitle() {}
    isSimpleFullScreen() {
      return false;
    }
    setSimpleFullScreen() {}
    setAlwaysOnTop() {}
    setBounds() {}
    show() {}
    moveTop() {}
    focus() {}
    loadFile() {
      return Promise.resolve();
    }
    loadURL() {
      return Promise.resolve();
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
  const stagePath = require.resolve('./stage');
  const prevStage = require.cache[stagePath];
  delete require.cache[stagePath];

  const disp = { id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, internal: true };
  modAny._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === 'electron') {
      return {
        BrowserWindow: FakeStageWin,
        screen: Object.assign(new EventEmitter(), {
          getAllDisplays: () => [disp],
          getPrimaryDisplay: () => disp,
          getDisplayMatching: () => disp,
        }),
        app: { getPath: () => tmpRoot },
      };
    }
    if (request === './displays') {
      return { findInternalDisplay: () => disp, isAnyDisplayMirrored: async () => false };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    const { StagePlayer } = require('./stage') as typeof import('./stage');
    const stage = new StagePlayer({ preload: '/fake/preload.js' });
    await stage.startStudioHtml({
      studioId: 'st-skip-test',
      htmlPath: '/tmp/deck.html',
      name: 'Skip Test',
      total: 5,
      fromSlide: 1,
      hiddenSlides: [1, 3],
    });
    // Slide 1 is hidden -> initial slide must resolve to 2
    assert.equal(stage.stageState()?.slide, 2);
    assert.deepEqual(stage.stageState()?.hiddenSlides, [1, 3]);

    // Stepping forward from 2 must skip hidden slide 3 and land on 4
    stage.step(1);
    assert.equal(stage.stageState()?.slide, 4);

    // Stepping backward from 4 must skip hidden slide 3 and land back on 2
    stage.step(-1);
    assert.equal(stage.stageState()?.slide, 2);

    stage.close();
  } finally {
    modAny._load = origLoad;
    if (prevStage) require.cache[stagePath] = prevStage;
    else delete require.cache[stagePath];
  }

  // Structural verification of P1-8, P2-3, P2-4 in electron/main.ts
  const mainSrc = await readFile(path.resolve(__dirname, '../electron/main.ts'), 'utf8');
  assert.match(mainSrc, /isStudioLivePreviewDeck\(liveDeck\)/);
  assert.match(mainSrc, /'studio:delete-project'[\s\S]*?pacer\.forget\(/);
  const startStudioCalls = mainSrc.match(/stage\.startStudioHtml\(\{[\s\S]*?\}\);/g) ?? [];
  assert.equal(startStudioCalls.length, 2);
  for (const call of startStudioCalls) {
    assert.match(call, /hiddenSlides/);
  }
});

// ── P2-6: wiki-chat-agent scope filtering & honest CLI image handling ────────

test('P2-6: wiki-chat-agent filters staticPrefix/tools by scope, enforces scope in tool executor, and never falsely claims images for claude-cli/codex-cli', async () => {
  await withIsolatedSubRoot('WIKI_TEST_ROOT', 'p2-6-wiki-', async () => {
    const svc = new WikiService();
    const created = await svc.create({ name: 'Scope 边界测试项目' });
    const rawRel = await writeWikiRawFile(created.id, 'docs', 'secret-spec.md', '机密原始文档内容 9999');
    const detail = (await loadWiki(created.id))!;
    detail.pages[0].markdown = '# 立场与底线\n红线秘密内容 ALPHA';
    detail.rawSources = [
      {
        id: 'raw-secret01',
        kind: 'doc',
        name: 'secret-spec.md',
        relPath: rawRel,
        chars: 20,
        summary: '机密文档摘要',
        addedAt: '2026-01-01T00:00:00.000Z',
      } satisfies WikiRawSource,
    ];
    detail.qaItems = [
      {
        id: 'qa-item0001',
        badge: '高频真题',
        question: '私有化 SLA 怎么保障？',
        variants: [],
        lead: '99.95% 可用性承诺',
        items: ['双活容灾'],
        hits: 3,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      } satisfies WikiQaItem,
    ];
    detail.conflicts = [
      {
        id: 'cf-00001111',
        pageSlug: 'facts-and-metrics',
        topic: '交付周期冲突',
        existingClaim: '6 周',
        existingSource: '旧文档',
        incomingClaim: '4 周',
        incomingSource: '新文档',
        createdAt: '2026-01-01T00:00:00.000Z',
      } satisfies WikiConflictItem,
    ];
    const saved = await saveWikiDetail(detail);
    const bundle = buildWikiRecallBundle(saved);

    // 1. Only QA enabled: wiki pages, conflicts, and raw sources must NOT appear in staticPrefix or tools
    const qaOnlyScope = { wiki: false, raw: false, qa: true };
    const qaPrefix = buildStaticPrefix(saved, bundle, qaOnlyScope);
    assert.doesNotMatch(qaPrefix, /红线秘密内容 ALPHA/);
    assert.doesNotMatch(qaPrefix, /交付周期冲突/);
    assert.doesNotMatch(qaPrefix, /raw-secret01/);
    assert.match(qaPrefix, /私有化 SLA 怎么保障/);

    const qaTools = buildScopedWikiTools(qaOnlyScope);
    assert.deepEqual(
      qaTools.map((t) => t.name),
      ['search_wiki', 'read_wiki_page'],
    );
    const searchKindsEnum = qaTools[0].parameters.properties?.kinds?.items?.enum;
    assert.deepEqual(searchKindsEnum, ['qa']);
    const slugEnum = qaTools[1].parameters.properties?.slug?.enum;
    assert.deepEqual(slugEnum, ['qa-bank', 'index']);

    // 2. All scopes disabled -> zero tools exposed
    assert.deepEqual(buildScopedWikiTools({ wiki: false, raw: false, qa: false }), []);

    // 3. End-to-end runWikiChatTurn enforces scope even if model attempts disallowed tool call
    const seenTools: AgentToolSpec[][] = [];
    const seenMessages: AgentMessage[][] = [];
    let round = 0;
    const msg = await runWikiChatTurn({
      wiki: saved,
      bundle,
      sessionId: 'cs-scope',
      history: [],
      userPrompt: '查询信息',
      scope: qaOnlyScope,
      turnRunner: async (_sys, msgs, tools) => {
        round += 1;
        seenTools.push(tools);
        seenMessages.push(msgs.map((m) => ({ ...m })));
        if (round === 1) {
          return {
            text: '',
            thinking: '',
            hadReasoningField: false,
            toolCalls: [
              { id: 'tc-1', name: 'read_raw_source', args: { sourceId: 'raw-secret01' } },
              { id: 'tc-2', name: 'read_wiki_page', args: { slug: 'stance-and-redlines' } },
              { id: 'tc-3', name: 'search_wiki', args: { query: '红线', kinds: ['wiki', 'raw'] } },
            ],
          };
        }
        return { text: '仅基于真题库回答完成。', thinking: '', hadReasoningField: false, toolCalls: [] };
      },
    });
    assert.equal(msg.runStatus, 'done');
    assert.deepEqual(
      seenTools[0].map((t) => t.name),
      ['search_wiki', 'read_wiki_page'],
    );
    const toolResultMsg = seenMessages[1].find((m) => m.role === 'tool');
    assert.ok(toolResultMsg && toolResultMsg.role === 'tool');
    assert.equal((toolResultMsg.results[0].output as { ok: boolean }).ok, false);
    assert.equal((toolResultMsg.results[1].output as { ok: boolean }).ok, false);
    assert.equal((toolResultMsg.results[2].output as { ok: boolean }).ok, false);

    // 4. Image attachment prompt block for claude-cli / codex-cli must NOT falsely claim images were provided
    const cliNote = await resolveAttachmentTextBlock(
      [{ id: 'img-1', kind: 'image', name: 'architecture.png' }],
      { supportsImages: false, engineLabel: 'Claude CLI', loadedImageNames: [] },
    );
    assert.doesNotMatch(cliNote, /已附带图片：architecture\.png（请结合图片画面与项目资料回答）/);
    assert.match(cliNote, /不支持传图|未向模型传入图片/);
    assert.match(cliNote, /architecture\.png/);

    // Builtin with loaded image keeps the visual instruction
    const builtinNote = await resolveAttachmentTextBlock(
      [{ id: 'img-1', kind: 'image', name: 'architecture.png' }],
      { supportsImages: true, loadedImageNames: ['architecture.png'] },
    );
    assert.match(builtinNote, /已附带图片：architecture\.png（请结合图片画面与项目资料回答）/);
  });
});

// ── P2-7: PrepService.sync() & prepare() honor stop() across exportPresentationPdf ─

test('P2-7: PrepService.sync() and prepare() honor stop() across exportPresentationPdf and clean up temp files', async () => {
  await withIsolatedSubRoot('DECK_TEST_ROOT', 'p2-7-prep-', async (deckRoot) => {
    let exportCalls = 0;
    let generateCalls = 0;
    let onExportStarted: (() => void) | null = null;
    let releaseExport: (() => void) | null = null;

    const modAny = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = modAny._load;
    const prepPath = require.resolve('./prep-service');
    const prevPrep = require.cache[prepPath];
    delete require.cache[prepPath];

    modAny._load = function (request: string, parent: unknown, isMain: boolean) {
      if (request === './ppt-export') {
        return {
          exportPresentationPdf: async (_src: string, dest: string) => {
            exportCalls += 1;
            await writeFile(dest, Buffer.from('%PDF-1.4 NEW-STAGED-EXPORT'));
            onExportStarted?.();
            await new Promise<void>((resolve) => {
              releaseExport = resolve;
            });
          },
          findPresentation: async (p: string) => ({ path: p, name: path.basename(p), saved: true }),
          listPresentations: async () => [],
          openInPowerPoint: async (p: string) => ({ path: p, name: path.basename(p), saved: true }),
        };
      }
      if (request === './pptx-text') {
        return {
          readSlides: async () => [
            { index: 1, title: '新标题', text: '改动后的正文内容', notes: '', hidden: false },
          ],
        };
      }
      if (request === './card-generator') {
        const actual = origLoad.call(this, request, parent, isMain) as typeof import('./card-generator');
        return {
          ...actual,
          generateSlideCards: async () => {
            generateCalls += 1;
            return {
              guidance: { headline: 'h', flow: [], keyFacts: [], transition: '' },
              verbatim: { script: 's' },
            };
          },
        };
      }
      if (request === './llm') {
        const actual = origLoad.call(this, request, parent, isMain) as typeof import('./llm');
        return {
          ...actual,
          usesCloudPdfUpload: () => false, // non-cloud path where old code ignored stop()!
        };
      }
      return origLoad.call(this, request, parent, isMain);
    };

    try {
      const { deckDir, deckIdFor, loadDeck, saveDeck } = require('./deck-store') as typeof import('./deck-store');
      const { PrepService } = require('./prep-service') as typeof import('./prep-service');

      const fakePptx = path.join(deckRoot, 'demo.pptx');
      await writeFile(fakePptx, Buffer.from('fake-pptx'));
      const deckId = deckIdFor(fakePptx);
      const originalDeck: Deck = {
        id: deckId,
        name: 'demo.pptx',
        sourcePath: fakePptx,
        model: 'test-model',
        updatedAt: '2026-01-01T00:00:00.000Z',
        pdfExportedAt: 123456,
        slides: [
          {
            index: 1,
            title: '旧标题',
            text: '旧正文内容',
            notes: '',
            hidden: false,
            status: 'done',
            cards: {
              guidance: { headline: '旧要点', flow: [], keyFacts: [], transition: '' },
              verbatim: { script: '旧口播' },
            },
          },
        ],
      };
      await saveDeck(originalDeck);
      const existingPdfPath = path.join(deckDir(deckId), 'slides.pdf');
      await writeFile(existingPdfPath, Buffer.from('%PDF-1.4 ORIGINAL-PDF'));

      const prep = new PrepService();
      await prep.openDeck(deckId);

      // 1. Stop during sync() exportPresentationPdf -> slides.pdf & deck.json untouched, tmp cleaned up
      const syncStarted = new Promise<void>((resolve) => {
        onExportStarted = resolve;
      });
      const syncPromise = prep.sync(true);
      await syncStarted;
      prep.stop();
      releaseExport!();
      await syncPromise;

      assert.equal(exportCalls, 1);
      assert.equal(generateCalls, 0);
      assert.equal(await readFile(existingPdfPath, 'utf8'), '%PDF-1.4 ORIGINAL-PDF', 'sync stop must not overwrite slides.pdf');
      assert.equal((await loadDeck(deckId))?.slides[0]?.title, '旧标题', 'sync stop must not overwrite deck.json');
      const filesAfterSync = await readdir(deckDir(deckId));
      assert.equal(filesAfterSync.some((f) => f.endsWith('.tmp')), false, 'sync stop must clean up staged temp PDF');

      // 2. Stop during prepare() exportPresentationPdf -> slides.pdf untouched, tmp cleaned up, no card generation
      const prepStarted = new Promise<void>((resolve) => {
        onExportStarted = resolve;
      });
      const prepPromise = prep.prepare(fakePptx, 600, 300);
      await prepStarted;
      prep.stop();
      releaseExport!();
      await prepPromise;

      assert.equal(exportCalls, 2);
      assert.equal(generateCalls, 0, 'prepare stop must skip card generation');
      assert.equal(await readFile(existingPdfPath, 'utf8'), '%PDF-1.4 ORIGINAL-PDF', 'prepare stop must not overwrite slides.pdf');
      const filesAfterPrep = await readdir(deckDir(deckId));
      assert.equal(filesAfterPrep.some((f) => f.endsWith('.tmp')), false, 'prepare stop must clean up staged temp PDF');
    } finally {
      modAny._load = origLoad;
      if (prevPrep) require.cache[prepPath] = prevPrep;
      else delete require.cache[prepPath];
    }
  });
});
