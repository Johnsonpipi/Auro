import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import type { AgentMessage, AgentTurnResult } from './llm-agent';
import {
  buildInitialUserContextParts,
  invalidateStudioAgentSession,
  runStudioAgent,
} from './studio-agent';
import { StudioService } from './studio-service';
import {
  getChannelMessages,
  getChannelSessions,
  loadStudioProject,
  saveStudioProject,
  studioProjectDir,
  summarizeChatSessions,
  writeDeckHtmlFromProject,
} from './studio-store';
import type {
  StudioAgentTurnPayload,
  StudioOutline,
  StudioProject,
} from './types';

let tmpRoot = '';

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'studio-script-chat-test-'));
  process.env.STUDIO_TEST_ROOT = tmpRoot;
});

after(async () => {
  invalidateStudioAgentSession();
  delete process.env.STUDIO_TEST_ROOT;
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
});

function makeDeckProject(id: string): StudioProject {
  const now = '2026-12-16T00:00:00.000Z';
  const outline: StudioOutline = {
    projectName: '双通道隔离测试方案',
    brandName: '智汇科技',
    audience: '企业评审委员会',
    positioning: '全栈 AI 演示底座',
    coreBase: '双引擎协同架构',
    boundaries: ['严禁越权改动画布'],
    styleId: 'azure-white',
    talkSec: 600,
    qaSec: 300,
    slides: [
      {
        id: 's1',
        chapter: '开场',
        title: '总体方案定调',
        layoutId: 'cover',
        conclusion: '聚焦双模块协同价值',
        pointsMarkdown: '- 核心价值一\n- 核心价值二',
        visualBrief: '封面主视觉',
        speakerIntent: '开场 45 秒直奔主题',
        budgetSec: 45,
      },
      {
        id: 's2',
        chapter: '架构',
        title: '双引擎技术架构',
        layoutId: 'cards-2',
        conclusion: '数据与执行分层解耦',
        pointsMarkdown: '- AtlasX 数据底座\n- OrbitX 沙箱引擎',
        visualBrief: '左右双栏架构图',
        speakerIntent: '强调审计与权限边界',
        budgetSec: 60,
      },
    ],
  };

  return {
    id,
    title: '双通道隔离测试方案',
    phase: 'ready',
    createdAt: now,
    updatedAt: now,
    deckVersion: 1,
    brief: { background: '面向政企 CIO', notes: '', files: [] },
    outline,
    slides: outline.slides.map((s, idx) => ({
      id: s.id,
      layoutId: s.layoutId,
      chapter: s.chapter,
      title: s.title,
      conclusion: s.conclusion,
      status: 'done',
      budgetSec: s.budgetSec,
      sectionHtml: `<section data-page="${idx + 1}"><h1>${s.title}</h1><p>画布内容${idx + 1}</p></section>`,
      cards: {
        guidance: {
          headline: `定调${idx + 1}`,
          flow: ['要点A', '要点B'],
          keyFacts: ['99.9%'],
          transition: `引出下一页${idx + 1}`,
        },
        verbatim: {
          script: `这是第 ${idx + 1} 页初始口播稿内容。`,
        },
      },
    })),
    messages: [],
    revisions: {},
  };
}

test('Store: legacy project round-trip preserves deck messages on disk dedup while keeping script sessions single-source-of-truth', async () => {
  const project = makeDeckProject('legacy_roundtrip_1');
  project.messages = [
    { id: 'd1', role: 'user', text: '把封面标题加粗', createdAt: '2026-12-16T01:00:00.000Z' },
    { id: 'd2', role: 'assistant', text: '已加粗封面标题', createdAt: '2026-12-16T01:00:05.000Z' },
  ];
  await saveStudioProject(project);

  // Legacy project (no sessions, no activeScriptSessionId) loads with empty script channel
  const loadedLegacy = await loadStudioProject(project.id);
  assert.ok(loadedLegacy);
  assert.equal(loadedLegacy!.activeScriptSessionId, undefined);
  assert.deepEqual(getChannelMessages(loadedLegacy!, 'script'), []);
  assert.equal(getChannelMessages(loadedLegacy!, 'deck').length, 2);

  // Add materialized deck session + archived deck session + script session
  const scriptUpdatedAt = '2026-12-16T02:00:05.000Z';
  loadedLegacy!.activeSessionId = 'deck-active';
  loadedLegacy!.activeScriptSessionId = 'script-active';
  loadedLegacy!.sessions = [
    {
      id: 'deck-active',
      channel: 'deck',
      title: '把封面标题加粗',
      createdAt: '2026-12-16T01:00:00.000Z',
      updatedAt: '2026-12-16T01:00:05.000Z',
      messages: loadedLegacy!.messages,
    },
    {
      id: 'deck-archived',
      title: '历史无channel字段会话', // omitted channel => legacy 'deck'
      createdAt: '2026-12-15T01:00:00.000Z',
      updatedAt: '2026-12-15T01:00:05.000Z',
      messages: [{ id: 'old1', role: 'user', text: '旧版PPT需求', createdAt: '2026-12-15T01:00:00.000Z' }],
    },
    {
      id: 'script-active',
      channel: 'script',
      title: '新对话',
      createdAt: '2026-12-16T02:00:00.000Z',
      updatedAt: scriptUpdatedAt,
      messages: [
        { id: 'sc1', role: 'user', text: '帮我把第一页口播稿改得更有感染力', createdAt: '2026-12-16T02:00:00.000Z' },
        { id: 'sc2', role: 'assistant', text: '已润色第一页口播稿', createdAt: scriptUpdatedAt },
      ],
    },
  ];
  await saveStudioProject(loadedLegacy!);

  // Raw JSON on disk: active deck session is deduplicated to [], archived deck & script sessions keep messages inline!
  const rawDisk = JSON.parse(
    await readFile(path.join(studioProjectDir(project.id), 'project.json'), 'utf8'),
  ) as StudioProject & { scriptMessages?: unknown };
  assert.equal('scriptMessages' in rawDisk, false, 'scriptMessages must NOT be duplicated at top level on disk');
  assert.equal(rawDisk.sessions!.find((s) => s.id === 'deck-active')!.messages.length, 0);
  assert.equal(rawDisk.sessions!.find((s) => s.id === 'deck-archived')!.messages.length, 1);
  assert.equal(rawDisk.sessions!.find((s) => s.id === 'script-active')!.messages.length, 2);
  assert.equal(rawDisk.sessions!.find((s) => s.id === 'script-active')!.updatedAt, scriptUpdatedAt);
  assert.ok(
    rawDisk.sessions!.find((s) => s.id === 'script-active')!.title.includes('帮我把第一页口播稿'),
    'script session title auto-derived from first user message',
  );

  // Reloading re-hydrates active deck session losslessly and preserves script session messages & channel tags
  const reloaded = await loadStudioProject(project.id);
  assert.ok(reloaded);
  assert.equal(reloaded!.activeSessionId, 'deck-active');
  assert.equal(reloaded!.activeScriptSessionId, 'script-active');
  assert.equal(getChannelMessages(reloaded!, 'deck').length, 2);
  assert.equal(getChannelMessages(reloaded!, 'script').length, 2);
  assert.equal(getChannelSessions(reloaded!, 'deck').length, 2);
  assert.equal(getChannelSessions(reloaded!, 'script').length, 1);
  const summaries = summarizeChatSessions(reloaded!)!;
  assert.equal(summaries.find((s) => s.id === 'deck-archived')?.channel, 'deck');
  assert.equal(summaries.find((s) => s.id === 'script-active')?.channel, 'script');
});

test('Service + Agent: deck and script chats isolate messages, history, warm caches, legacy default upgrade, undo, and truncate/abort', async () => {
  const project = makeDeckProject('channel_isolation_full');
  await writeDeckHtmlFromProject(project);
  invalidateStudioAgentSession(project.id);

  const seenRuns: Array<{
    msgCount: number;
    firstUserText: string;
    lastUserText: string;
    chatChannel?: string;
    chatSessionId?: string;
  }> = [];

  let shouldAbortNext = false;
  const svc = new StudioService({
    agentRunner: (params) =>
      runStudioAgent({
        ...params,
        turnRunner: async (_sys, msgs, _tools, opts): Promise<AgentTurnResult> => {
          const firstUser = msgs.find((m) => m.role === 'user');
          const lastUser = [...msgs].reverse().find((m) => m.role === 'user');
          seenRuns.push({
            msgCount: msgs.length,
            firstUserText: firstUser && 'text' in firstUser ? firstUser.text : '',
            lastUserText: lastUser && 'text' in lastUser ? lastUser.text : '',
            chatChannel: params.chatChannel,
            chatSessionId: params.chatSessionId,
          });
          if (shouldAbortNext) {
            shouldAbortNext = false;
            const err = new Error('aborted by test');
            err.name = 'AbortError';
            throw err;
          }
          // Mutate slide 1 HTML on deck turn 1 and slide 2 script on script turn 1 so both record undo checkpoints
          const lastTool = msgs.at(-1);
          if (lastTool?.role === 'tool') {
            return { text: params.chatChannel === 'script' ? '已完成讲稿润色。' : '已完成版面微调。', thinking: '', toolCalls: [] };
          }
          if (msgs.length === 1 && params.chatChannel === 'deck' && params.userPrompt.includes('把封面标题')) {
            return {
              text: '',
              thinking: '',
              toolCalls: [
                {
                  id: 'ed-deck-1',
                  name: 'edit_slide',
                  args: {
                    slideNumber: 1,
                    edits: [{ oldString: '画布内容1', newString: '画布内容1-精修版' }],
                    reason: 'deck-turn-1',
                  },
                },
              ],
            };
          }
          if (msgs.length === 1 && params.chatChannel === 'script' && params.userPrompt.includes('口播稿改口语化')) {
            return {
              text: '',
              thinking: '',
              toolCalls: [
                {
                  id: 'ed-script-1',
                  name: 'edit_slide_scripts',
                  args: {
                    updates: [{ slideNumber: 2, script: '各位评委好，第二页我们重点看双引擎解耦架构。' }],
                    reason: 'script-turn-1',
                  },
                },
              ],
            };
          }
          void opts;
          return { text: `回复：${params.userPrompt}`, thinking: '', toolCalls: [] };
        },
      }),
  });
  svc.project = project;

  // 1. Legacy project (no project.sessions yet): Turn 1 on DECK channel warms 'default' cache + records 'default' undo bucket
  await svc.sendChat({ prompt: '把封面标题和画布内容1改得更大气', activeStep: 'slides', activeSlideIndex: 0 });
  assert.equal(project.sessions, undefined, 'deck-only turn on legacy project keeps lazy sessions');
  assert.equal(project.messages.length, 2);
  const deckTurn1MsgId = project.messages[1].id;
  assert.ok(project.slides[0].sectionHtml.includes('画布内容1-精修版'));

  // 2. First SCRIPT turn on legacy project: materializes deck session (re-keying 'default' undo + cache!), creates first script session lazily
  await svc.sendChat({ prompt: '把第二页口播稿改口语化一点', activeStep: 'script', activeSlideIndex: 1 });
  assert.equal(project.messages.length, 2, 'script chat MUST NOT append to project.messages');
  assert.ok(project.activeSessionId, 'legacy deck session must be materialized before script session');
  assert.ok(project.activeScriptSessionId, 'first script session must be lazily created');
  assert.notEqual(project.activeSessionId, project.activeScriptSessionId);

  const viewAfterScript1 = (await svc.state()).project!;
  assert.equal(viewAfterScript1.messages.length, 2);
  assert.equal(viewAfterScript1.scriptMessages?.length, 2);
  const scriptTurn1MsgId = viewAfterScript1.scriptMessages![1].id;
  assert.ok(project.slides[1].cards?.verbatim.script.includes('各位评委好'));

  // Script Turn 1 must start fresh (msgs.length === 1) with ZERO deck chatter in its context
  const scriptRun1 = seenRuns.find((r) => r.chatChannel === 'script')!;
  assert.equal(scriptRun1.msgCount, 1);
  assert.ok(!scriptRun1.firstUserText.includes('把封面标题和画布内容1改得更大气'), 'script agent must not see deck chat history');

  // BOTH deck Turn 1 (upgraded from 'default') AND script Turn 1 must be visible in view.undoableTurns!
  assert.ok(viewAfterScript1.undoableTurns?.[deckTurn1MsgId], 'legacy default deck undo bucket must survive rekey upgrade');
  assert.ok(viewAfterScript1.undoableTurns?.[scriptTurn1MsgId], 'script turn undo metadata must be exposed');

  // 3. Deck Turn 2: MUST resume the warm deck builtin session (rekeyed from 'default' -> initialDeckId, so msgs.length > 1!)
  const runsBeforeDeck2 = seenRuns.length;
  await svc.sendChat({ prompt: '再把第一页副标题精简一下', activeStep: 'slides', activeSlideIndex: 0 });
  assert.ok(seenRuns[runsBeforeDeck2].msgCount >= 3, 'rekeyed deck session must resume warm cache without cold reset');
  assert.equal(project.messages.length, 4);
  assert.equal((await svc.state()).project!.scriptMessages?.length, 2);

  // 4. Script Turn 2: MUST resume warm script builtin session (not clobbered by Deck Turn 2!)
  const runsBeforeScript2 = seenRuns.length;
  await svc.sendChat({ prompt: '顺便把过渡语再收紧一点', activeStep: 'script', activeSlideIndex: 1 });
  assert.ok(seenRuns[runsBeforeScript2].msgCount >= 3, 'script session must resume its own warm cache independently');
  assert.equal((await svc.state()).project!.scriptMessages?.length, 4);

  // 5. Aborting a SCRIPT turn must settle stopped bubble ONLY into scriptMessages and MUST NOT evict the warm deck cache!
  shouldAbortNext = true;
  await svc.sendChat({ prompt: '这段讲稿测试中途停止', activeStep: 'script', activeSlideIndex: 1 });
  assert.equal(project.messages.length, 4, 'aborted script turn must not touch deck project.messages');
  const scriptMsgsAfterAbort = (await svc.state()).project!.scriptMessages!;
  assert.equal(scriptMsgsAfterAbort.length, 6);
  assert.equal(scriptMsgsAfterAbort[5].runStatus, 'stopped');

  // Verify Deck Turn 3 STILL resumes warm deck cache after Script abort!
  const runsBeforeDeck3 = seenRuns.length;
  await svc.sendChat({ prompt: '第一页配色再亮一点', activeStep: 'slides', activeSlideIndex: 0 });
  assert.ok(seenRuns[runsBeforeDeck3].msgCount >= 5, 'script abort must NOT invalidate warm deck cache');

  // 6. Truncating (edit & resend) a SCRIPT message truncates ONLY scriptMessages and keeps deck cache warm!
  const scriptUserMsg2Id = scriptMsgsAfterAbort[2].id;
  await svc.sendChat({
    prompt: '改写第二轮讲稿指令',
    activeStep: 'script',
    activeSlideIndex: 1,
    truncateFromMessageId: scriptUserMsg2Id,
  });
  const afterTruncView = (await svc.state()).project!;
  assert.equal(afterTruncView.scriptMessages!.length, 4, 'script messages truncated from msg #2 then re-appended');
  assert.equal(afterTruncView.scriptMessages![2].text, '改写第二轮讲稿指令');
  assert.equal(afterTruncView.messages.length, 6, 'deck messages untouched by script truncate');

  // 7. Undo script Turn 1 via undoAgentTurn (without passing channel) and verify surgical restore
  const undoneScript = await svc.undoAgentTurn(scriptTurn1MsgId);
  assert.equal(undoneScript, true);
  assert.equal(project.slides[1].cards?.verbatim.script, '这是第 2 页初始口播稿内容。');
  assert.ok(project.slides[0].sectionHtml.includes('画布内容1-精修版'), 'undoing script turn must preserve deck HTML edits');
});

test('Service: script multi-session CRUD stays strictly isolated from deck sessions + cross-channel guards', async () => {
  const project = makeDeckProject('script_sessions_crud');
  await writeDeckHtmlFromProject(project);
  invalidateStudioAgentSession(project.id);

  const svc = new StudioService({
    agentRunner: (params) =>
      runStudioAgent({
        ...params,
        disableSessionReuse: true,
        turnRunner: async () => ({ text: `ok:${params.userPrompt}`, thinking: '', toolCalls: [] }),
      }),
  });
  svc.project = project;

  // Create deck turn
  await svc.sendChat({ prompt: 'PPT主对话第一句', activeStep: 'slides' });
  const deckSessionCountBefore = project.sessions?.length ?? 0;
  assert.equal(deckSessionCountBefore, 0);

  // Script session 1
  await svc.sendChat({ prompt: '讲稿会话A第一句', activeStep: 'script' });
  const deckSessionId = project.activeSessionId!;
  const scriptSessA = project.activeScriptSessionId!;
  assert.ok(deckSessionId && scriptSessA && deckSessionId !== scriptSessA);

  // Create Script session 2
  const createdB = await svc.createChatSession(undefined, 'script');
  assert.ok(createdB?.sessionId);
  const scriptSessB = createdB!.sessionId;
  assert.notEqual(scriptSessB, scriptSessA);
  assert.equal(project.activeSessionId, deckSessionId, 'creating script session must not change activeSessionId');
  assert.equal(project.messages.length, 2, 'creating script session must not clear deck messages');

  // Idempotent when active script session is already empty
  const createdAgain = await svc.createChatSession(undefined, 'script');
  assert.equal(createdAgain?.sessionId, scriptSessB);

  await svc.sendChat({ prompt: '讲稿会话B第一句', activeStep: 'script' });
  assert.equal((await svc.state()).project!.scriptMessages!.length, 2);
  assert.equal((await svc.state()).project!.scriptMessages![0].text, '讲稿会话B第一句');

  // Cross-channel switch/delete mismatch must be a safe no-op
  await svc.switchChatSession(deckSessionId, 'script');
  assert.equal(project.activeScriptSessionId, scriptSessB);
  await svc.deleteChatSession(deckSessionId, 'script');
  assert.equal(getChannelSessions(project, 'deck').length, 1);

  // Switch back to Script session A
  await svc.switchChatSession(scriptSessA, 'script');
  assert.equal(project.activeScriptSessionId, scriptSessA);
  assert.equal((await svc.state()).project!.scriptMessages![0].text, '讲稿会话A第一句');
  assert.equal(project.activeSessionId, deckSessionId);
  assert.equal(project.messages[0].text, 'PPT主对话第一句');

  // Delete Script session A -> falls back to Script session B (never to deckSessionId!)
  await svc.deleteChatSession(scriptSessA, 'script');
  assert.equal(project.activeScriptSessionId, scriptSessB);
  assert.equal(getChannelSessions(project, 'script').length, 1);
  assert.equal(project.activeSessionId, deckSessionId);
  assert.equal(project.messages.length, 2);

  // Delete last Script session B -> clears activeScriptSessionId without disturbing deck channel
  await svc.deleteChatSession(scriptSessB, 'script');
  assert.equal(project.activeScriptSessionId, undefined);
  assert.equal(getChannelSessions(project, 'script').length, 0);
  assert.equal((await svc.state()).project!.scriptMessages?.length, 0);
  assert.equal(project.activeSessionId, deckSessionId);
  assert.equal(project.messages.length, 2);
});

test('Service: activeTurnChannel emission, cross-channel interject rejection, storyboard recordChatError=false, and script refTarget framing', async () => {
  const project = makeDeckProject('streaming_and_guards');
  await writeDeckHtmlFromProject(project);
  invalidateStudioAgentSession(project.id);

  // 1. Script @refTarget prompt framing omits canvas DOM wording
  const scriptRefParts = buildInitialUserContextParts({
    host: { project } as unknown as Parameters<typeof buildInitialUserContextParts>[0]['host'],
    mode: 'chat',
    activeStep: 'script',
    chatChannel: 'script',
    activeSlideIndex: 0,
    refTarget: {
      slideIndex: 0,
      slideId: 's1',
      label: 'P01 讲稿 · 总体方案定调',
      snippet: '这是第 1 页初始口播稿内容。',
    },
    userPrompt: '把开场改得更抓人',
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
  });
  const scriptRefCtx = `${scriptRefParts.staticPrefix}\n\n${scriptRefParts.dynamicSuffix}`;
  assert.ok(scriptRefCtx.includes('用户从讲稿页带入的 @指定页引用目标'));
  assert.ok(!scriptRefCtx.includes('用户在画布上框选的'));

  // 2. Streaming activeTurnChannel & cross-channel interject rejection
  let releaseTurn!: () => void;
  const turnGate = new Promise<void>((resolve) => {
    releaseTurn = resolve;
  });
  let startedTurn!: () => void;
  const turnStarted = new Promise<void>((resolve) => {
    startedTurn = resolve;
  });

  const turnEvents: StudioAgentTurnPayload[] = [];
  const svc = new StudioService({
    cardsRewriter: async () => {
      throw new Error('simulated cards rewriter failure');
    },
    deckScriptsGenerator: async () => {
      throw new Error('simulated deck scripts failure');
    },
    agentRunner: async (params) => {
      params.onTurnUpdate({
        id: 'turn-script-live',
        role: 'assistant',
        createdAt: new Date().toISOString(),
        text: '正在打磨口播稿…',
        streaming: true,
        runStatus: 'running',
      });
      startedTurn();
      await turnGate;
      return {
        id: 'turn-script-live',
        role: 'assistant',
        createdAt: new Date().toISOString(),
        text: '口播稿打磨完成',
        runStatus: 'done',
      };
    },
  });
  svc.project = project;
  svc.on('agent-turn', (p: StudioAgentTurnPayload) => turnEvents.push(p));

  const runPromise = svc.sendChat({ prompt: '精修第一页讲稿', activeStep: 'script', activeSlideIndex: 0 });
  await turnStarted;

  const midState = await svc.state();
  assert.equal(midState.running, true);
  assert.equal(midState.activeTurnChannel, 'script');
  assert.equal(midState.activeTurn?.id, 'turn-script-live');
  assert.ok(turnEvents.some((e) => e.message?.id === 'turn-script-live' && e.channel === 'script'));

  // Cross-channel interject from 'deck' MUST be rejected while 'script' turn is running
  const wrongChannelRes = await svc.interject({ text: '顺便把页面标题改红', channel: 'deck', activeStep: 'slides' });
  assert.equal(wrongChannelRes.queued, false);

  // Same-channel interject from 'script' MUST succeed
  const sameChannelRes = await svc.interject({ text: '语气更从容一点', activeStep: 'script' });
  assert.equal(sameChannelRes.queued, true);

  releaseTurn();
  await runPromise;

  const endState = await svc.state();
  assert.equal(endState.running, false);
  assert.equal(endState.activeTurn, null);
  assert.equal(endState.activeTurnChannel, null);
  assert.equal(endState.project!.messages.length, 0);
  assert.equal(endState.project!.scriptMessages?.length, 2);

  // 3. Storyboard toolbar failures (rewriteSlideCards / generateDeckScripts) must NOT push chat error bubbles
  const okRewrite = await svc.rewriteSlideCards(0, 'shorten');
  assert.equal(okRewrite, false);
  const genRes = await svc.generateDeckScripts({ mode: 'all' });
  assert.equal(genRes.generated, 0);
  assert.equal(project.messages.length, 0, 'rewriteSlideCards/generateDeckScripts errors must not pollute deck chat');
  assert.equal((await svc.state()).project!.scriptMessages?.length, 2, 'storyboard toolbar errors must not pollute script chat');
});

test('Service: template projects always clamp channel to deck and activeStep away from script', async () => {
  const project = makeDeckProject('template_clamp_deck');
  project.kind = 'template';
  await writeDeckHtmlFromProject(project);
  invalidateStudioAgentSession(project.id);

  let capturedChannel: string | undefined;
  let capturedActiveStep: string | undefined;
  let capturedUserPromptText = '';
  const svc = new StudioService({
    agentRunner: (params) => {
      capturedChannel = params.chatChannel;
      capturedActiveStep = params.activeStep;
      return runStudioAgent({
        ...params,
        disableSessionReuse: true,
        turnRunner: async (_sys, msgs) => {
          const u = msgs.find((m) => m.role === 'user');
          if (u && 'text' in u) capturedUserPromptText = u.text;
          return { text: '模板已更新', thinking: '', toolCalls: [] };
        },
      });
    },
  });
  svc.project = project;

  await svc.sendChat({ prompt: '调整模板主色', channel: 'script', activeStep: 'script' });
  assert.equal(capturedChannel, 'deck', 'template project must clamp chatChannel to deck');
  assert.equal(capturedActiveStep, 'slides', 'template project must clamp activeStep away from script');
  assert.ok(!capturedUserPromptText.includes('口播讲稿与提词卡精修'), 'template prompt must not receive script directive');
  assert.equal(project.activeScriptSessionId, undefined, 'template project must never create script session');
  assert.equal(project.messages.length, 2, 'template project chat always routes to deck messages');
  assert.equal((await svc.state()).project!.scriptMessages?.length, 0);
});
