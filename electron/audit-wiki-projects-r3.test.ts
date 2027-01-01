import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import ts from 'typescript';
import { MeetingService } from './meeting-service';
import { createMeeting, saveMeeting } from './meeting-store';
import type { WikiActiveChatTurn, WikiChatMessage, WikiChatTurnPayload, WikiState } from './types';
import type { WikiChatTurnRunner } from './wiki-chat-agent';
import { WikiService } from './wiki-service';

const candidateRoot = path.resolve(__dirname, '..');
const REPO_ROOT = existsSync(path.join(candidateRoot, 'package.json')) ? candidateRoot : process.cwd();

async function readSrc(relPath: string): Promise<string> {
  return readFile(path.join(REPO_ROOT, relPath), 'utf8');
}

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
  const source = await readSrc('src/prep/projects/ProjectChatPane.tsx');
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

// ── 1. P1-25: meeting:get read-only IPC + peekMeeting + ProjectMeetingsPane ──

test('P1-25: meeting:get IPC uses prep policy + peekMeeting and never mutates activeMeeting or broadcasts changed', async () => {
  const [mainSrc, preloadSrc, apiSrc] = await Promise.all([
    readSrc('electron/main.ts'),
    readSrc('electron/preload.ts'),
    readSrc('src/api.ts'),
  ]);

  assert.match(
    mainSrc,
    /handleIpc\('prep',\s*'meeting:get',\s*\(_event,\s*id:\s*string\)\s*=>\s*meeting\.peekMeeting\(id\)\);/,
    'meeting:get must be registered with prep policy calling meeting.peekMeeting(id)',
  );
  assert.match(preloadSrc, /getMeeting:\s*invoke\('meeting:get'\),/);
  assert.match(apiSrc, /getMeeting\(id:\s*string\):\s*Promise<MeetingSession \| null>;/);

  await withTempRoots('audit-r3-meeting-get-', async () => {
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

test('P1-25: ProjectMeetingsPane uses read-only api.getMeeting, invalidates stale cache, and guards handleCommit locks', async () => {
  const src = await readSrc('src/prep/projects/ProjectMeetingsPane.tsx');

  // Read-only fetch replaces api.openMeeting
  assert.match(src, /await api\.getMeeting\(meetingId\)/);
  assert.doesNotMatch(src, /api\.openMeeting\(/);

  // Metadata signature invalidation & silent refresh on updatedAt/status/pendingMemoryCount changes
  assert.match(src, /function meetingListSig\(m:\s*MeetingListItem\)/);
  assert.match(src, /\$\{m\.updatedAt\}\|\$\{m\.status\}\|\$\{m\.pendingMemoryCount\}/);
  assert.match(src, /cachedMetaSigRef/);
  assert.match(src, /void loadMeetingSnapshot\(expandedId,\s*\{\s*silent:\s*true,\s*expectedSig:\s*nextSig\s*\}\);/);

  // Mounted, project, epoch, sequence, and conditional unlock guards in handleCommit
  assert.match(src, /const mountedRef = useRef\(true\);/);
  assert.match(src, /const projectIdRef = useRef\(project\.id\);/);
  assert.match(src, /const committingRef = useRef<string \| null>\(null\);/);
  assert.match(src, /setCommittingId\(\(cur\) => \(cur === meetingId \? null : cur\)\);/);
});

// ── 2. P1-26: WikiService activeChatTurns lifecycle & remount hydration ──────

test('P1-26: WikiService exposes activeChatTurns snapshot from start through streaming and clears atomically on settle/abort/error', async () => {
  await withTempRoots('audit-r3-wiki-active-turn-', async () => {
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
  await withTempRoots('audit-r3-wiki-turn-cleanup-', async () => {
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

test('P1-26: ProjectChatPane, WikiPage, and ProjectEditorialHome wire activeChatTurn restoration and prevent silent abort', async () => {
  const [chatSrc, wikiSrc, homeSrc] = await Promise.all([
    readSrc('src/prep/projects/ProjectChatPane.tsx'),
    readSrc('src/prep/WikiPage.tsx'),
    readSrc('src/prep/projects/ProjectEditorialHome.tsx'),
  ]);

  assert.match(chatSrc, /activeChatTurn\?:\s*WikiActiveChatTurn \| null;/);
  assert.match(chatSrc, /resolveRestoredLiveTurn\(activeChatTurn,\s*project\.id,\s*project\.activeChatSessionId\)/);
  assert.match(chatSrc, /api\s*\.\s*getWikiState\(\)/);
  assert.match(chatSrc, /const running =\s*sending \|\|\s*projectTurnRunning \|\|/);

  assert.match(wikiSrc, /const activeChatTurns = wikiState\.activeChatTurns \?\? \{\};/);
  assert.match(wikiSrc, /const activeChatTurn = activeWiki \? activeChatTurns\[activeWiki\.id\] \?\? null : null;/);
  assert.match(wikiSrc, /<ProjectEditorialHome[\s\S]*?activeChatTurn=\{activeChatTurn\}[\s\S]*?onResumeRunningChat=\{handleResumeRunningChat\}/);
  assert.match(wikiSrc, /<ProjectChatPane[\s\S]*?activeChatTurn=\{activeChatTurn\}/);
  assert.match(wikiSrc, /当前项目有正在进行的研判对话，请先查看或停止后再发起新提问/);

  assert.match(homeSrc, /activeChatTurn\?:\s*WikiActiveChatTurn \| null;/);
  assert.match(homeSrc, /className="wk-ed-running-hint"/);
  assert.match(homeSrc, /const canSendChat = chatDraft\.trim\(\)\.length > 0 && !startingChat && !chatRunning;/);
  assert.match(homeSrc, /disabled=\{startingChat \|\| chatRunning\}/);
});

// ── 3. P1-22: Global Esc guards across Chat / WikiPage / EditorialSheet ──────

test('P1-22: ProjectChatPane, WikiPage, and ProjectEditorialSheet enforce shared overlay/defaultPrevented/input Esc guards', async () => {
  const [chatSrc, wikiSrc, sheetSrc] = await Promise.all([
    readSrc('src/prep/projects/ProjectChatPane.tsx'),
    readSrc('src/prep/WikiPage.tsx'),
    readSrc('src/prep/projects/ProjectEditorialSheet.tsx'),
  ]);

  // ProjectChatPane uses shared hasBlockingOverlayOpen + e.defaultPrevented in both Esc listeners
  assert.match(chatSrc, /import \{ hasBlockingOverlayOpen \} from '\.\.\/\.\.\/shared\/overlayGuard';/);
  const hasBlockingCalls = chatSrc.match(/if \(hasBlockingOverlayOpen\(\)\) return;/g) ?? [];
  assert.ok(hasBlockingCalls.length >= 2, 'both overlay-drawer and stop-turn Esc listeners must call hasBlockingOverlayOpen()');

  // WikiPage passes real knowledgeDrawerOpen={Boolean(sheetTarget)} and stops propagation in WikiQuickIngestDock
  assert.match(wikiSrc, /knowledgeDrawerOpen=\{Boolean\(sheetTarget\)\}/);
  assert.doesNotMatch(wikiSrc, /knowledgeDrawerOpen=\{false\}/);
  assert.match(
    wikiSrc,
    /else if \(e\.key === 'Escape' && !submitting\) \{\s*e\.preventDefault\(\);\s*e\.stopPropagation\(\);/,
  );

  // ProjectEditorialSheet checks defaultPrevented, stacked overlays (excluding itself), editable fields, and prevents default
  assert.match(sheetSrc, /import \{ isOverlayElementVisible \} from '\.\.\/\.\.\/shared\/overlayGuard';/);
  assert.match(sheetSrc, /if \(e\.key !== 'Escape' \|\| e\.isComposing \|\| e\.keyCode === 229 \|\| e\.defaultPrevented\) return;/);
  assert.match(sheetSrc, /SHEET_BLOCKING_OVERLAY_SELECTOR[\s\S]*?\.settings-modal-backdrop[\s\S]*?\.ant-modal-wrap[\s\S]*?\.ant-dropdown/);
  assert.doesNotMatch(
    sheetSrc.match(/const SHEET_BLOCKING_OVERLAY_SELECTOR = \[[\s\S]*?\]\.join/)?.[0] ?? '',
    /\.wk-ed-sheet-backdrop/,
    'EditorialSheet must not self-block its own Esc handler',
  );
  assert.match(sheetSrc, /isEditable\(e\.target instanceof Element \? e\.target : null\) \|\|\s*isEditable\(document\.activeElement\)/);
  assert.match(sheetSrc, /e\.preventDefault\(\);\s*onClose\(\);/);
});

// ── 4. P2-22: ProjectEditorialSheet Portal & stacking context CSS ────────────

test('P2-22: ProjectEditorialSheet mounts via createPortal to .app/body with fixed z-index above .app__toggle and Windows 48px clearance', async () => {
  const [sheetSrc, cssSrc] = await Promise.all([
    readSrc('src/prep/projects/ProjectEditorialSheet.tsx'),
    readSrc('src/prep/wiki.css'),
  ]);

  assert.match(sheetSrc, /import \{ createPortal \} from 'react-dom';/);
  assert.match(sheetSrc, /className="wk-ed-sheet-backdrop wiki-portal-scope"/);
  assert.match(sheetSrc, /document\.querySelector\('\.app'\) \?\? document\.body/);
  assert.match(sheetSrc, /createPortal\(sheetContent,\s*portalContainer\)/);

  const backdropRule = cssSrc.match(/\.wk-ed-sheet-backdrop\s*\{[\s\S]*?\}/)?.[0] ?? '';
  assert.match(backdropRule, /position:\s*fixed;/);
  const zMatch = backdropRule.match(/z-index:\s*(\d+);/);
  assert.ok(zMatch, 'expected explicit z-index on .wk-ed-sheet-backdrop');
  const zVal = Number(zMatch[1]);
  assert.ok(zVal > 40 && zVal < 60, `expected z-index between 40 (.app__toggle) and 60 (.settings-modal-backdrop), got ${zVal}`);

  assert.match(
    cssSrc,
    /\.app--win:not\(\.app--fullscreen\) \.wk-ed-sheet-backdrop,\s*body:has\(\.app--win:not\(\.app--fullscreen\)\) \.wk-ed-sheet-backdrop\s*\{\s*padding-top:\s*max\(24px,\s*48px\);/,
  );
});

// ── 5. P2-28: Async races, unsaved create guard, edit-fail rollback ──────────

test('P2-28: ProjectChatPane, WikiPage, and ProjectEditorialHome guard async races, unsaved edit creation, and edit rollback', async () => {
  const [chatSrc, wikiSrc, homeSrc] = await Promise.all([
    readSrc('src/prep/projects/ProjectChatPane.tsx'),
    readSrc('src/prep/WikiPage.tsx'),
    readSrc('src/prep/projects/ProjectEditorialHome.tsx'),
  ]);

  // ProjectChatPane: rollback editingMessageId on send failure + seq/mounted guards on sessions/attachments
  assert.match(chatSrc, /const prevEditingId = editingMessageId;/);
  assert.match(chatSrc, /if \(prevEditingId\) \{\s*setEditingMessageId\(\(cur\) => cur \?\? prevEditingId\);/);
  assert.match(chatSrc, /const sessionOpSeqRef = useRef\(0\);/);
  assert.match(chatSrc, /const attachOpSeqRef = useRef\(0\);/);
  assert.match(chatSrc, /const picked = await api\.wikiPickChatFiles\('any'\);\s*if \(\s*!mountedRef\.current \|\|\s*projectIdRef\.current !== targetProjectId \|\|\s*seq !== attachOpSeqRef\.current/);
  assert.match(chatSrc, /await api\.wikiSwitchChatSession\(targetProjectId,\s*sessionId\);\s*if \(\s*!mountedRef\.current \|\|\s*projectIdRef\.current !== targetProjectId \|\|\s*seq !== sessionOpSeqRef\.current/);

  // WikiPage: handleOpenSession seq/wikiId guard, openProjectDetail post-open commit, openCreateModal discard confirm, handleSaveEditPage lock
  assert.match(wikiSrc, /const sessionOpenSeqRef = useRef\(0\);/);
  assert.match(wikiSrc, /const savingEditRef = useRef\(false\);/);
  assert.match(wikiSrc, /const openCreateModal = useCallback\(\(\) => \{\s*confirmDiscardWikiEdit\(\(\) => \{/);
  assert.match(wikiSrc, /const opened = await api\.wikiOpen\(id\);\s*if \(!mountedRef\.current \|\| seq !== openReqSeqRef\.current\) return;\s*if \(!opened\)/);
  assert.match(wikiSrc, /await api\.wikiUpdatePage\(wikiId,\s*slug,\s*editDraft\);\s*if \(!mountedRef\.current \|\| activeWikiIdRef\.current !== wikiId\) return;/);

  // ProjectEditorialHome: startChatWithLatestModel lock + mountedRef + projectIdRef
  assert.match(
    homeSrc,
    /const startChatWithLatestModel = useCallback\(\s*async \(prompt: string\): Promise<boolean> => \{\s*if \(submittingRef\.current\) return false;[\s\S]*?const submittedProjectId = projectIdRef\.current;\s*submittingRef\.current = true;\s*setStartingChat\(true\);[\s\S]*?if \(!mountedRef\.current \|\| projectIdRef\.current !== submittedProjectId\)/,
  );
});

// ── 6. P2-29 & P2-30: Local ErrorBoundary & global drag-overlay cleanup ──────

test('P2-29 & P2-30: WikiPage & ProjectEditorialSheet wrap core sub-panels in ErrorBoundary and clean up drag overlays on window dragend/drop/blur', async () => {
  const [wikiSrc, sheetSrc] = await Promise.all([
    readSrc('src/prep/WikiPage.tsx'),
    readSrc('src/prep/projects/ProjectEditorialSheet.tsx'),
  ]);

  // P2-29: Local ErrorBoundary around WikiPage panels & EditorialSheet body
  assert.match(wikiSrc, /import \{ ErrorBoundary \} from '\.\.\/shared\/ErrorBoundary';/);
  assert.match(wikiSrc, /<ErrorBoundary\s+label=\{tr\('项目空间列表'\)\}/);
  assert.match(wikiSrc, /<ErrorBoundary label=\{tr\('项目主页'\)\} resetKey=\{`\$\{activeWiki\.id\}:home`\}>/);
  assert.match(wikiSrc, /<ErrorBoundary\s+label=\{tr\('项目研判对话'\)\}/);
  assert.match(wikiSrc, /<ErrorBoundary label=\{tr\('项目记忆索引'\)\} compact resetKey=\{`\$\{activeWiki\.id\}:rail`\}>/);
  assert.match(wikiSrc, /<ErrorBoundary\s+label=\{tr\('项目精读面板'\)\}/);
  assert.match(sheetSrc, /<ErrorBoundary\s+label=\{tr\('精读内容区'\)\}/);

  // P2-30: Both targets use the shared window fallback and remove its listeners.
  const dropSrc = await readSrc('src/prep/shared/useFileDrop.ts');
  assert.match(wikiSrc, /useFileDrop\(\{\s*target: 'deck'/);
  assert.match(wikiSrc, /\{\.\.\.overviewDropProps\}/);
  assert.match(sheetSrc, /useFileDrop\(\{\s*target: 'documents'/);
  assert.match(sheetSrc, /\{\.\.\.dropProps\}/);
  for (const target of ["'dragend', clearDragActive, true", "'drop', clearDragActive, true", "'blur', clearDragActive"]) {
    assert.ok(dropSrc.includes(`window.addEventListener(${target})`));
    assert.ok(dropSrc.includes(`window.removeEventListener(${target})`));
  }
});
