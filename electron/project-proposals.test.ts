import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import ts from 'typescript';
import { loadDeck, saveDeck } from './deck-store';
import { MeetingService } from './meeting-service';
import { createMeeting, saveMeeting } from './meeting-store';
import { countProposalsByProject, mergeProjectProposals } from './project-proposals';
import { StudioService } from './studio-service';
import type {
  Deck,
  DeckSummary,
  StudioProjectSummary,
  WikiActiveChatTurn,
  WikiChatMessage,
  WikiChatTurnPayload,
  WikiState,
} from './types';
import type { WikiChatTurnRunner } from './wiki-chat-agent';
import { WikiService } from './wiki-service';

const candidateRoot = path.resolve(__dirname, '..');
const REPO_ROOT = existsSync(path.join(candidateRoot, 'package.json')) ? candidateRoot : process.cwd();

let tmpRoot = '';

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'project-proposals-test-'));
  process.env.STUDIO_TEST_ROOT = path.join(tmpRoot, 'studio');
  process.env.DECK_TEST_ROOT = path.join(tmpRoot, 'decks');
  process.env.WIKI_TEST_ROOT = path.join(tmpRoot, 'wikis');
  process.env.MEETING_TEST_ROOT = path.join(tmpRoot, 'meetings');
});

after(async () => {
  delete process.env.STUDIO_TEST_ROOT;
  delete process.env.DECK_TEST_ROOT;
  delete process.env.WIKI_TEST_ROOT;
  delete process.env.MEETING_TEST_ROOT;
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
});

async function withTempRoots(prefix: string, fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  const prevMeeting = process.env.MEETING_TEST_ROOT;
  const prevWiki = process.env.WIKI_TEST_ROOT;
  process.env.MEETING_TEST_ROOT = path.join(dir, 'meetings');
  process.env.WIKI_TEST_ROOT = path.join(dir, 'wikis');
  try {
    await fn(dir);
  } finally {
    if (prevMeeting === undefined) delete process.env.MEETING_TEST_ROOT;
    else process.env.MEETING_TEST_ROOT = prevMeeting;
    if (prevWiki === undefined) delete process.env.WIKI_TEST_ROOT;
    else process.env.WIKI_TEST_ROOT = prevWiki;
    await rm(dir, { recursive: true, force: true });
  }
}

async function loadProjectChatPaneHelpers(): Promise<{
  resolveRestoredLiveTurn: (
    activeChatTurn: WikiActiveChatTurn | null | undefined,
    projectId: string,
    activeSessionId?: string,
  ) => { sessionId: string; message: WikiChatMessage } | null;
}> {
  const source = await readFile(path.join(REPO_ROOT, 'src/prep/projects/ProjectChatPane.tsx'), 'utf8');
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
  const fn = new Function('exports', 'require', 'module', compiled);
  fn(exportsObj, () => noopProxy, { exports: exportsObj });
  assert.equal(typeof exportsObj.resolveRestoredLiveTurn, 'function');
  return exportsObj as {
    resolveRestoredLiveTurn: (
      activeChatTurn: WikiActiveChatTurn | null | undefined,
      projectId: string,
      activeSessionId?: string,
    ) => { sessionId: string; message: WikiChatMessage } | null;
  };
}

test('mergeProjectProposals deduplicates linked Studio + Deck pairs and normalizes deleted projects', () => {
  const studios: StudioProjectSummary[] = [
    {
      id: 'st-1',
      title: '智慧校园售前版',
      phase: 'ready',
      slideCount: 12,
      updatedAt: '2026-11-28T10:00:00.000Z',
      wikiId: 'proj-a',
      linkedDeckId: 'dk-1',
    },
    {
      id: 'st-2',
      title: '被删项目遗留草稿',
      phase: 'outline',
      slideCount: 6,
      updatedAt: '2026-11-28T08:00:00.000Z',
      wikiId: 'proj-deleted',
    },
  ];
  const decks: DeckSummary[] = [
    {
      id: 'dk-1',
      name: '智慧校园售前版.pdf',
      sourcePath: '/tmp/slides.pdf',
      slideCount: 12,
      readyCount: 12,
      failedCount: 0,
      updatedAt: '2026-11-28T12:00:00.000Z',
      wikiId: 'proj-a',
      studioId: 'st-1',
    },
    {
      id: 'dk-2',
      name: '客户原有汇报.pptx',
      sourcePath: '/tmp/客户原有汇报.pptx',
      slideCount: 8,
      readyCount: 8,
      failedCount: 0,
      updatedAt: '2026-11-28T11:00:00.000Z',
      wikiId: 'proj-a',
    },
    {
      id: 'dk-3',
      name: '临时单页.pdf',
      sourcePath: '/tmp/临时单页.pdf',
      slideCount: 3,
      readyCount: 3,
      failedCount: 0,
      updatedAt: '2026-11-28T09:00:00.000Z',
    },
  ];

  const merged = mergeProjectProposals(studios, decks, [{ id: 'proj-a' }]);
  assert.equal(merged.length, 4);

  // Linked Studio + Deck merged into one entry with latest updatedAt
  const synced = merged.find((p) => p.key === 'studio:st-1')!;
  assert.equal(synced.projectId, 'proj-a');
  assert.equal(synced.stage, 'synced');
  assert.equal(synced.deck?.id, 'dk-1');
  assert.equal(synced.updatedAt, '2026-11-28T12:00:00.000Z');

  // Deleted project ID falls back cleanly to uncategorized (null)
  const orphan = merged.find((p) => p.key === 'studio:st-2')!;
  assert.equal(orphan.projectId, null);
  assert.equal(orphan.stage, 'outline');

  const counts = countProposalsByProject(merged);
  assert.equal(counts.byProject.get('proj-a'), 2);
  assert.equal(counts.uncategorized, 2);
});

test('WikiService pin/archive sorting and StudioService.assignProjectWiki syncs linked Deck', async () => {
  const wiki = new WikiService();
  await wiki.init();
  const p1 = await wiki.create({ name: '学校项目 A' });
  const p2 = await wiki.create({ name: '政务项目 B' });
  const p3 = await wiki.create({ name: '归档项目 C' });

  await wiki.updateMeta(p1.id, { pinned: true });
  await wiki.updateMeta(p3.id, { archived: true });
  const list = await wiki.refreshList();
  assert.equal(list[0].id, p1.id);
  assert.equal(list[0].pinned, true);
  assert.equal(list[list.length - 1].id, p3.id);
  assert.equal(list[list.length - 1].archived, true);

  // Create a Studio project + linked Deck and assign them to p2 in one call
  const studio = new StudioService();
  studio.setWikiService(wiki);
  const sp = await studio.createProject('测试方案', 'azure-white');
  const deck: Deck = {
    id: 'dk-linked-01',
    name: '测试方案.pdf',
    sourcePath: '/tmp/test.pdf',
    model: 'test',
    updatedAt: new Date().toISOString(),
    slides: [],
    studio: { studioId: sp.id, htmlPath: '/tmp/index.html', syncedAt: new Date().toISOString() },
  };
  await saveDeck(deck);
  studio.project!.linkedDeckId = deck.id;

  const ok = await studio.assignProjectWiki(sp.id, p2.id);
  assert.equal(ok, true);
  assert.equal(studio.project!.wikiId, p2.id);
  const reloadedDeck = await loadDeck(deck.id);
  assert.equal(reloadedDeck?.wikiId, p2.id);
});

test('P1-25: MeetingService.peekMeeting reads historical snapshot without mutating activeMeeting or emitting changed', async () => {
  await withTempRoots('project-peek-meeting-', async () => {
    const wikiSvc = new WikiService();
    const svc = new MeetingService({ preload: '', page: 'listen' }, wikiSvc);
    await svc.init();

    const m1 = await createMeeting({ mode: 'offline', title: '会议一（当前焦点）' });
    const m2 = await createMeeting({ mode: 'offline', title: '会议二（历史摘要）' });
    m2.summary = {
      headline: '历史会议核心结论',
      keyPoints: ['要点 A'],
      decisions: ['结论 B'],
      actionItems: [],
    };
    await saveMeeting(m2);
    await svc.init();

    const opened = await svc.openMeeting(m1.id);
    assert.equal(opened?.id, m1.id);
    assert.equal(svc.state().activeMeeting?.id, m1.id);

    let changedCount = 0;
    svc.on('changed', () => {
      changedCount += 1;
    });

    const peeked = await svc.peekMeeting(m2.id);
    assert.ok(peeked);
    assert.equal(peeked.id, m2.id);
    assert.equal(peeked.summary?.headline, '历史会议核心结论');
    assert.equal(svc.state().activeMeeting?.id, m1.id, 'peekMeeting must NOT hijack global activeMeeting');
    assert.equal(changedCount, 0, 'peekMeeting must NOT emit changed');

    // Unsafe/non-existent IDs return null without mutating activeMeeting
    assert.equal(await svc.peekMeeting('../etc/passwd'), null);
    assert.equal(await svc.peekMeeting('non-existent-id'), null);
    assert.equal(svc.state().activeMeeting?.id, m1.id);
    assert.equal(changedCount, 0);
  });
});

test('P1-26: WikiService exposes activeChatTurns snapshot from start through streaming and clears atomically on settle', async () => {
  await withTempRoots('project-wiki-active-turn-', async () => {
    let markTtfbEntered!: () => void;
    const ttfbEntered = new Promise<void>((r) => {
      markTtfbEntered = r;
    });
    let allowStream!: () => void;
    const streamGate = new Promise<void>((r) => {
      allowStream = r;
    });
    let markMidStream!: () => void;
    const midStream = new Promise<void>((r) => {
      markMidStream = r;
    });
    let allowFinish!: () => void;
    const finishGate = new Promise<void>((r) => {
      allowFinish = r;
    });

    const runner: WikiChatTurnRunner = async (_sys, _msgs, _tools, options) => {
      markTtfbEntered();
      await streamGate;
      options.onThinkingDelta?.('正在比对项目红线与核心数据');
      options.onTextDelta?.('首段分析结果已产出');
      markMidStream();
      await finishGate;
      options.onTextDelta?.('，并补充完整收尾。');
      return { text: '首段分析结果已产出，并补充完整收尾。', thinking: '正在比对项目红线与核心数据', toolCalls: [] };
    };

    const svc = new WikiService(undefined, runner);
    const wiki = await svc.create({ name: '长耗时流式项目' });

    const states: WikiState[] = [];
    const turnEvents: WikiChatTurnPayload[] = [];
    svc.on('changed', (s: WikiState) => states.push(s));
    svc.on('chat-turn', (e: WikiChatTurnPayload) => turnEvents.push(e));

    const chatPromise = svc.chat({ wikiId: wiki.id, prompt: '给我一份深度研判' });
    await ttfbEntered;

    // During TTFB (before first streaming delta), WikiState already exposes running activeChatTurn
    const ttfbState = svc.state();
    const ttfbTurn = ttfbState.activeChatTurns?.[wiki.id];
    assert.ok(ttfbTurn, 'activeChatTurns[wiki.id] must exist during TTFB');
    assert.equal(ttfbTurn.wikiId, wiki.id);
    assert.ok(ttfbTurn.sessionId, 'sessionId should be resolved after prepare');
    assert.ok(ttfbTurn.turnId);
    assert.equal(ttfbTurn.status, 'running');

    // Release streaming delta and pause mid-turn (simulating user leaving chat and returning during pause)
    allowStream();
    await midStream;

    const midState = svc.state();
    const midTurn = midState.activeChatTurns?.[wiki.id];
    assert.ok(midTurn?.message, 'activeChatTurns snapshot must include latest streamed message');
    assert.match(midTurn.message.text, /首段分析结果已产出/);
    assert.match(midTurn.message.thinking ?? '', /正在比对项目红线/);
    assert.equal(midTurn.message.streaming, true);

    // Mutating returned snapshot must NOT mutate WikiService internal state
    midTurn.message.text = 'MUTATED';
    assert.match(svc.state().activeChatTurns?.[wiki.id]?.message?.text ?? '', /首段分析结果已产出/);

    // Verify ProjectChatPane's production helper restores matching wikiId+sessionId and rejects mismatches
    const { resolveRestoredLiveTurn } = await loadProjectChatPaneHelpers();
    const restored = resolveRestoredLiveTurn(svc.state().activeChatTurns?.[wiki.id], wiki.id, midTurn.sessionId);
    assert.ok(restored);
    assert.equal(restored.sessionId, midTurn.sessionId);
    assert.match(restored.message.text, /首段分析结果已产出/);

    assert.equal(resolveRestoredLiveTurn(midTurn, 'other-wiki', midTurn.sessionId), null);
    assert.equal(resolveRestoredLiveTurn(midTurn, wiki.id, 'other-session'), null);
    assert.ok(
      resolveRestoredLiveTurn({ ...midTurn, sessionId: '' }, wiki.id, midTurn.sessionId),
      'empty sessionId during early setup should match current session',
    );

    // Finish the turn and verify atomic settle clears activeChatTurns BEFORE final wiki-state emit
    allowFinish();
    const settled = await chatPromise;
    assert.ok(settled);
    assert.equal(svc.state().activeChatTurns?.[wiki.id], undefined, 'activeChatTurns must clear on settle');
    const finalState = states[states.length - 1];
    assert.equal(
      finalState.activeChatTurns?.[wiki.id],
      undefined,
      'settled wiki-state broadcast must already exclude completed turn',
    );
    assert.equal(turnEvents[turnEvents.length - 1]?.message, null);
  });
});

test('P1-26: WikiService clears activeChatTurns on supersede (newChatSession) and runner error', async () => {
  await withTempRoots('project-wiki-turn-cleanup-', async () => {
    let markStarted!: () => void;
    const started = new Promise<void>((r) => {
      markStarted = r;
    });
    const hangingRunner: WikiChatTurnRunner = async (_s, _m, _t, options) => {
      markStarted();
      await new Promise<void>((_res, rej) => {
        options.signal?.addEventListener('abort', () => rej(Object.assign(new Error('Aborted'), { name: 'AbortError' })), {
          once: true,
        });
      });
      return { text: '', thinking: '', toolCalls: [] };
    };

    const svc = new WikiService(undefined, hangingRunner);
    const wiki = await svc.create({ name: '中止清理项目' });
    const p1 = svc.chat({ wikiId: wiki.id, prompt: '问题 1' });
    await started;
    assert.ok(svc.state().activeChatTurns?.[wiki.id]);

    // Superseding via newChatSession immediately clears activeChatTurns
    await svc.newChatSession(wiki.id);
    assert.equal(svc.state().activeChatTurns?.[wiki.id], undefined);
    await p1.catch(() => {});

    // Runner error path settles with runStatus: 'error' and clears activeChatTurns
    const failingRunner: WikiChatTurnRunner = async () => {
      throw new Error('simulated upstream failure');
    };
    const svcErr = new WikiService(undefined, failingRunner);
    const wikiErr = await svcErr.create({ name: '失败清理项目' });
    const errDetail = await svcErr.chat({ wikiId: wikiErr.id, prompt: '触发异常' });
    const errMsg = errDetail?.chatMessages?.[errDetail.chatMessages.length - 1];
    assert.equal(errMsg?.runStatus, 'error');
    assert.match(errMsg?.errorText ?? '', /simulated upstream failure/);
    assert.equal(svcErr.state().activeChatTurns?.[wikiErr.id], undefined);

    // Rejection inside prepare (missing session) also clears activeChatTurns in finally
    await assert.rejects(
      () => svcErr.chat({ wikiId: wikiErr.id, sessionId: 'missing-session-id', prompt: '无效会话' }),
      /目标对话会话不存在或已被删除/,
    );
    assert.equal(svcErr.state().activeChatTurns?.[wikiErr.id], undefined);
  });
});
