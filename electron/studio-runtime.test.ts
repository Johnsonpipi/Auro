import assert from 'node:assert/strict';
import * as http from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import {
  createGeminiPartAccumulator,
  createOpenAiStreamAccumulator,
  runAgentTurn,
  type AgentMessage,
  type AgentTurnOptions,
  type AgentTurnResult,
} from './llm-agent';
import {
  buildCompactEditDiff,
  createStudioInterjectionInbox,
  runStudioAgent,
  type StudioAgentHost,
} from './studio-agent';
import { StudioService } from './studio-service';
import { loadStudioProject, saveStudioProject, writeDeckHtmlFromProject } from './studio-store';
import type {
  DeckCheckReport,
  StudioAgentStep,
  StudioChatMessage,
  StudioOutline,
  StudioProject,
} from './types';

let tmpRoot = '';

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'studio-runtime-test-'));
  process.env.STUDIO_TEST_ROOT = tmpRoot;
});

after(async () => {
  delete process.env.STUDIO_TEST_ROOT;
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
});

function makeOutline(slideCount = 3): StudioOutline {
  const slides = Array.from({ length: slideCount }, (_, i) => ({
    id: `s-${i + 1}`,
    chapter: i === 0 ? '封面' : `第${i}章`,
    title: `第${i + 1}页核心结论`,
    layoutId: i === 0 ? 'cover' : 'auto',
    conclusion: `第${i + 1}页一句话结论`,
    pointsMarkdown: '- 要点 A\n- 要点 B',
    visualBrief: '三栏对照卡',
    speakerIntent: '补充口径说明',
    budgetSec: 60,
  }));
  return {
    projectName: '智慧学校智能体平台',
    brandName: '墨屿书社',
    audience: '学校信息中心主任',
    positioning: '校内私有化教学辅助底座',
    coreBase: '专科教育知识图谱',
    boundaries: ['辅助建议不替代教师签字'],
    styleId: 'azure-white',
    talkSec: 900,
    qaSec: 600,
    slides,
  };
}

function makeProject(id: string, withOutline = true): StudioProject {
  return {
    id,
    title: '智慧学校智能体平台',
    phase: withOutline ? 'outline' : 'intake',
    createdAt: '2026-11-15T08:00:00.000Z',
    updatedAt: '2026-11-15T08:00:00.000Z',
    deckVersion: 0,
    brief: {
      background: '听众为示范学校信息中心主任',
      notes: '15分钟汇报',
      files: [],
    },
    ...(withOutline ? { outline: makeOutline(3) } : {}),
    slides: [],
    messages: [],
    revisions: {},
  };
}

function makeMockHost(
  project: StudioProject,
  opts?: {
    onGenerateSlide?: (idx: number, briefNotes: string) => Promise<void> | void;
  },
): StudioAgentHost {
  const report: DeckCheckReport = {
    checkedAt: new Date().toISOString(),
    total: 3,
    ok: true,
    problems: [],
    residue: [],
    warnings: [],
  };

  return {
    project,
    async saveProject() {
      await saveStudioProject(project);
    },
    async writeDeckAndSyncCanvas() {
      await writeDeckHtmlFromProject(project);
    },
    pushRevision() {},
    focusSlide() {},
    setProgress() {},
    async emitStateChanged() {},
    async inspectDeck() {
      return { report, slotSizes: {} };
    },
    async captureSlideScreenshot() {
      return {
        slideLabel: '01 测试',
        mimeType: 'image/jpeg',
        base64Jpeg: Buffer.from('fake-jpeg').toString('base64'),
        width: 1280,
        height: 720,
      };
    },
    async generateSlotImages() {
      return { generated: 0, skippedUser: 0 };
    },
    async generateSingleSlideFromSpec({ slideIndex, slideSpec, brief }) {
      await opts?.onGenerateSlide?.(slideIndex, brief.notes);
      return {
        sectionHtml: `<section data-layout="${slideSpec.layoutId}"><h2>${slideSpec.title}</h2><p>${slideSpec.conclusion}</p></section>`,
        cards: {
          guidance: {
            headline: slideSpec.title,
            flow: ['先讲现状', '再给方案'],
            keyFacts: ['分阶段部署'],
            transition: '翻下一页',
          },
          verbatim: {
            script: `各位专家好，这里是${slideSpec.title}。`,
            forSec: 60,
            forChars: 16,
          },
        },
      };
    },
  };
}

test('Gemini & OpenAI stream accumulators capture token usage and OpenAI retries cleanly on 400 stream_options rejection', async () => {
  // 1. Gemini usageMetadata capture
  const gemAcc = createGeminiPartAccumulator();
  gemAcc.feedEvent(
    JSON.stringify({
      candidates: [{ content: { parts: [{ text: '正在分析…', thought: true }] } }],
      usageMetadata: { promptTokenCount: 420, candidatesTokenCount: 30, totalTokenCount: 450 },
    }),
  );
  gemAcc.feedEvent(
    JSON.stringify({
      candidates: [{ content: { parts: [{ text: '处理完成。' }] } }],
      usageMetadata: { promptTokenCount: 420, candidatesTokenCount: 95, totalTokenCount: 515 },
    }),
  );
  const gemRes = gemAcc.result();
  assert.deepEqual(gemRes.usage, {
    inputTokens: 420,
    outputTokens: 95,
    totalTokens: 515,
  });

  // 2. OpenAI stream accumulator captures final choices:[] usage chunk
  const oaAcc = createOpenAiStreamAccumulator();
  oaAcc.feedEvent(
    JSON.stringify({
      choices: [{ delta: { content: '你好，已完成。' } }],
    }),
  );
  oaAcc.feedEvent(
    JSON.stringify({
      choices: [],
      usage: { prompt_tokens: 310, completion_tokens: 48, total_tokens: 358 },
    }),
  );
  const oaRes = oaAcc.finish();
  assert.equal(oaRes.text, '你好，已完成。');
  assert.deepEqual(oaRes.usage, {
    inputTokens: 310,
    outputTokens: 48,
    totalTokens: 358,
  });

  // 3. OpenAI HTTP endpoint rejecting stream_options with 400 triggers clean retry without stream_options
  const receivedBodies: Record<string, unknown>[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
    receivedBodies.push(parsed);

    if ('stream_options' in parsed) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Unknown parameter: stream_options' } }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '重试成功返回' } }] })}\n\n`);
    res.write(
      `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 120, completion_tokens: 15, total_tokens: 135 } })}\n\n`,
    );
    res.write('data: [DONE]\n\n');
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  try {
    const turn = await runAgentTurn(
      '系统提示词',
      [{ role: 'user', text: '测试请求' }],
      [],
      {
        provider: 'openai',
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        apiKey: 'test-key',
        model: 'mock-openai-compat',
      },
    );
    assert.equal(receivedBodies.length, 2);
    assert.deepEqual(receivedBodies[0].stream_options, { include_usage: true });
    assert.equal('stream_options' in receivedBodies[1], false);
    assert.equal(turn.text, '重试成功返回');
    assert.deepEqual(turn.usage, { inputTokens: 120, outputTokens: 15, totalTokens: 135 });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('TurnRecorder stamps timestamps, round & todoIndex bucketing, live batch slide progress, crisp HTML-stripped diffs, and usage sum', async () => {
  // Crisp HTML-stripped diff check
  const diff = buildCompactEditDiff([
    {
      oldString:
        '<div class="card-title" style="font-size:28px;color:#0f172a;font-weight:700">旧版手工排班流程繁琐低效</div>',
      newString:
        '<div class="card-title" style="font-size:28px;color:#0f172a;font-weight:700">AI 智能排班秒级生成零冲突</div>',
    },
  ]);
  assert.ok(diff);
  assert.doesNotMatch(diff.before, /<div|style=|font-size/);
  assert.doesNotMatch(diff.after, /<div|style=|font-size/);
  assert.match(diff.before, /旧版手工排班/);
  assert.match(diff.after, /AI 智能排班/);

  // Multi-round runStudioAgent check
  const project = makeProject('rtbucket01', true);
  const host = makeMockHost(project);
  const observedBatchProgress: Array<{ done?: number; total?: number; labels: string[] }> = [];

  let round = 0;
  const turnRunner = async (
    _sys: string,
    _msgs: AgentMessage[],
    _tools: unknown[],
    opts: AgentTurnOptions,
  ): Promise<AgentTurnResult> => {
    round += 1;
    if (round === 1) {
      opts.onThinkingDelta?.('先建立三步计划并启动逐页生成');
      return {
        text: '',
        thinking: '先建立三步计划并启动逐页生成',
        toolCalls: [
          {
            id: 'c-todo-1',
            name: 'update_todos',
            args: {
              todos: [
                { id: 't1', content: '逐页生成 3 页幻灯片', status: 'in_progress' },
                { id: 't2', content: '执行 1920×1080 版面自检', status: 'pending' },
                { id: 't3', content: '按需生成 AI 配图', status: 'skipped' },
              ],
            },
          },
          {
            id: 'c-batch',
            name: 'generate_slides_batch',
            args: {},
          },
        ],
        usage: { inputTokens: 1000, outputTokens: 250, totalTokens: 1250 },
      };
    }
    if (round === 2) {
      opts.onThinkingDelta?.('切换到第二步版面质检');
      return {
        text: '',
        thinking: '切换到第二步版面质检',
        toolCalls: [
          {
            id: 'c-todo-2',
            name: 'update_todos',
            args: {
              todos: [
                { id: 't1', content: '逐页生成 3 页幻灯片', status: 'completed' },
                { id: 't2', content: '执行 1920×1080 版面自检', status: 'in_progress' },
                { id: 't3', content: '按需生成 AI 配图', status: 'skipped' },
              ],
            },
          },
          {
            id: 'c-check',
            name: 'check_deck_layout',
            args: {},
          },
        ],
        usage: { inputTokens: 1400, outputTokens: 120, totalTokens: 1520 },
      };
    }
    opts.onTextDelta?.('全部 3 页幻灯片已生成并通过 1920×1080 质检。');
    return {
      text: '全部 3 页幻灯片已生成并通过 1920×1080 质检。',
      thinking: '',
      toolCalls: [],
      usage: { inputTokens: 1500, outputTokens: 80, totalTokens: 1580 },
    };
  };

  const reply = await runStudioAgent({
    host,
    mode: 'build-deck',
    userPrompt: '生成幻灯片',
    signal: new AbortController().signal,
    turnRunner,
    onTurnUpdate: (turn) => {
      if (!turn?.steps) return;
      const batchTool = turn.steps.find(
        (s): s is Extract<StudioAgentStep, { kind: 'tool' }> =>
          s.kind === 'tool' && s.toolName === 'generate_slides_batch',
      );
      if (batchTool && typeof batchTool.progressDone === 'number') {
        observedBatchProgress.push({
          done: batchTool.progressDone,
          total: batchTool.progressTotal,
          labels: (batchTool.completedSlides ?? []).map((cs) => cs.label),
        });
      }
    },
  });

  assert.equal(reply.runStatus, 'done');
  assert.equal(typeof reply.startedAt, 'number');
  assert.equal(typeof reply.finishedAt, 'number');
  assert.ok((reply.finishedAt ?? 0) >= (reply.startedAt ?? 0));

  // Token usage summed across all 3 rounds
  assert.deepEqual(reply.usage, {
    inputTokens: 3900,
    outputTokens: 450,
    totalTokens: 4350,
  });

  // Todos preserve startedAt/startRound, mark leftover in_progress completed, and preserve 'skipped'
  assert.equal(reply.todos?.length, 3);
  assert.equal(reply.todos?.[0].status, 'completed');
  assert.equal(reply.todos?.[0].startRound, 0);
  assert.equal(reply.todos?.[0].endRound, 1);
  assert.ok((reply.todos?.[0].finishedAt ?? 0) >= (reply.todos?.[0].startedAt ?? 0));
  assert.equal(reply.todos?.[1].status, 'completed');
  assert.equal(reply.todos?.[1].startRound, 1);
  assert.equal(reply.todos?.[2].status, 'skipped');

  // Every recorded step carries startedAt, finishedAt, round, and accurate todoIndex bucketing
  const steps = reply.steps ?? [];
  const batchStep = steps.find(
    (s): s is Extract<StudioAgentStep, { kind: 'tool' }> =>
      s.kind === 'tool' && s.toolName === 'generate_slides_batch',
  );
  const checkStep = steps.find(
    (s): s is Extract<StudioAgentStep, { kind: 'tool' }> =>
      s.kind === 'tool' && s.toolName === 'check_deck_layout',
  );
  const finalTextStep = steps.find(
    (s): s is Extract<StudioAgentStep, { kind: 'text' }> => s.kind === 'text',
  );

  assert.ok(batchStep);
  assert.equal(batchStep.round, 0);
  assert.equal(batchStep.todoIndex, 0);
  assert.equal(typeof batchStep.startedAt, 'number');
  assert.equal(typeof batchStep.finishedAt, 'number');
  assert.equal(batchStep.progressDone, 3);
  assert.equal(batchStep.progressTotal, 3);
  assert.deepEqual(
    batchStep.completedSlides?.map((c) => c.label),
    ['P01 · 第1页核心结论', 'P02 · 第2页核心结论', 'P03 · 第3页核心结论'],
  );

  // Live per-slide progress snapshots included 0 -> 1 -> 2 -> 3
  assert.ok(observedBatchProgress.some((p) => p.done === 1 && p.labels.length === 1));
  assert.ok(observedBatchProgress.some((p) => p.done === 2 && p.labels.length === 2));
  assert.ok(observedBatchProgress.some((p) => p.done === 3 && p.labels.length === 3));

  assert.ok(checkStep);
  assert.equal(checkStep.round, 1);
  assert.equal(checkStep.todoIndex, 1);

  assert.ok(finalTextStep);
  assert.equal(finalTextStep.round, 2);
  assert.equal(finalTextStep.todoIndex, 1);
  assert.equal(typeof finalTextStep.startedAt, 'number');
  assert.equal(typeof finalTextStep.finishedAt, 'number');
});

test('mid-run interjections queue synchronously (<20ms), flip to delivered on next round, and guard superseded final non-tool turns', async () => {
  const project = makeProject('rtinterject01', true);
  const host = makeMockHost(project);
  const inbox = createStudioInterjectionInbox();
  const snapshots: StudioChatMessage[] = [];
  const seenPrompts: string[] = [];

  let callIdx = 0;
  const turnRunner = async (
    _sys: string,
    msgs: AgentMessage[],
    _tools: unknown[],
    opts: AgentTurnOptions,
  ): Promise<AgentTurnResult> => {
    callIdx += 1;
    const latestUser = [...msgs].reverse().find((m) => m.role === 'user');
    if (latestUser && latestUser.role === 'user') {
      seenPrompts.push(latestUser.text);
    }

    if (callIdx === 1) {
      // Round 1 calls a read tool; user interjects while round 1 is active
      return {
        text: '',
        thinking: '先看当前状态',
        toolCalls: [{ id: 'c1', name: 'get_deck_status', args: {} }],
      };
    }

    if (callIdx === 2) {
      // Round 2 receives tool output + 1st interjection, starts streaming a final non-tool answer,
      // and user sends a 2nd interjection mid-stream!
      opts.onTextDelta?.('我先按学校信息中心视角调整了表述。');
      const t0 = Date.now();
      inbox.enqueue({
        text: '再补一条：强调私有化算力只需 2 张推理卡即可起步',
        refTarget: { slideIndex: 1, slideId: 's-2', label: '核心架构卡', snippet: '校内私有化教学辅助底座' },
      });
      const elapsed = Date.now() - t0;
      assert.ok(elapsed < 20, `enqueue + synchronous UI emit took ${elapsed}ms`);

      // Immediately after enqueue, the latest snapshot MUST already contain status: 'queued'
      const liveSnap = snapshots.at(-1);
      const queuedSteps = (liveSnap?.steps ?? []).filter(
        (s): s is Extract<StudioAgentStep, { kind: 'interjection' }> =>
          s.kind === 'interjection' && s.status === 'queued',
      );
      assert.equal(queuedSteps.length, 1);
      assert.match(queuedSteps[0].text, /2 张推理卡/);

      return {
        text: '我先按学校信息中心视角调整了表述。',
        thinking: '',
        toolCalls: [],
      };
    }

    // Call 3 only happens because the superseded final turn guard caught the mid-stream interjection!
    opts.onTextDelta?.('已进一步补充「仅需 2 张推理卡即可私有化起步」的轻量化算力说明。');
    return {
      text: '已进一步补充「仅需 2 张推理卡即可私有化起步」的轻量化算力说明。',
      thinking: '',
      toolCalls: [],
    };
  };

  // Pre-queue 1st interjection right after run starts (simulate user sending during tool execution)
  const origStatus = host.emitStateChanged.bind(host);
  host.emitStateChanged = async () => {
    await origStatus();
  };

  // Enqueue 1st interjection before round 1 finishes
  inbox.enqueue({ text: '请把汇报受众改为分管校园副校长' });

  const reply = await runStudioAgent({
    host,
    mode: 'chat',
    userPrompt: '查看当前大纲情况',
    signal: new AbortController().signal,
    turnRunner,
    interjections: inbox,
    onTurnUpdate: (turn) => {
      if (turn) snapshots.push(turn);
    },
  });

  // Both interjections ran -> 3 total LLM rounds!
  assert.equal(callIdx, 3);
  assert.ok(seenPrompts.some((p) => p.includes('【用户运行中补充要求】') && p.includes('分管校园副校长')));
  assert.ok(
    seenPrompts.some(
      (p) => p.includes('【用户运行中补充要求】') && p.includes('P02 @核心架构卡') && p.includes('2 张推理卡'),
    ),
  );

  const interjectionSteps = (reply.steps ?? []).filter(
    (s): s is Extract<StudioAgentStep, { kind: 'interjection' }> => s.kind === 'interjection',
  );
  assert.equal(interjectionSteps.length, 2);
  assert.ok(interjectionSteps.every((s) => s.status === 'delivered' && typeof s.deliveredAt === 'number'));

  // Superseded assistant text step from round 2 is preserved in timeline alongside final round 3 text step
  const textSteps = (reply.steps ?? []).filter(
    (s): s is Extract<StudioAgentStep, { kind: 'text' }> => s.kind === 'text',
  );
  assert.equal(textSteps.length, 2);
  assert.match(textSteps[0].text, /学校信息中心视角/);
  assert.match(textSteps[1].text, /2 张推理卡/);
  assert.match(reply.text, /2 张推理卡/);
});

test('mid-batch pause interjection stops remaining slides cleanly and StudioService.interject handles active vs idle fallback', async () => {
  const project = makeProject('rtbatchpause01', true);
  await saveStudioProject(project);

  let svc!: StudioService;
  let generatedIndices: number[] = [];
  let llmRound = 0;

  svc = new StudioService({
    agentRunner: (params) =>
      runStudioAgent({
        ...params,
        host: makeMockHost(params.host.project, {
          onGenerateSlide: async (idx) => {
            generatedIndices.push(idx);
            if (idx === 0) {
              const res = await svc.interject({ text: '先停一下，暂停生成剩余页面，我要先改大纲' });
              assert.equal(res.queued, true);
            }
          },
        }),
        turnRunner: async (_sys, _msgs, _tools, opts) => {
          llmRound += 1;
          if (llmRound === 1) {
            return {
              text: '',
              thinking: '',
              toolCalls: [{ id: 'b1', name: 'generate_slides_batch', args: {} }],
            };
          }
          opts.onTextDelta?.('好的，已在完成 P01 后暂停剩余页面生成，请告诉我大纲调整方向。');
          return {
            text: '好的，已在完成 P01 后暂停剩余页面生成，请告诉我大纲调整方向。',
            thinking: '',
            toolCalls: [],
          };
        },
      }),
  });
  svc.project = project;

  await svc.sendChat({ prompt: '开始生成全部幻灯片' });

  // Concurrency in test is 1..2; pausing on slide 0 stops remaining unstarted slides and cleans any generating placeholders
  assert.ok(generatedIndices.length < 3 || project.slides.every((s) => s.status !== 'generating'));
  assert.ok(project.slides.every((s) => s.status !== 'generating'));
  const lastAssistant = project.messages.at(-1)!;
  assert.equal(lastAssistant.role, 'assistant');
  assert.equal(lastAssistant.runStatus, 'done');
  assert.match(lastAssistant.text, /暂停剩余页面生成/);

  // Idle fallback: calling interject when no run is active falls back to sendChat and returns { queued: false }
  const idleRes = await svc.interject({ text: '空闲状态下直接发送新指令' });
  assert.equal(idleRes.queued, false);
  assert.equal(project.messages.at(-2)?.role, 'user');
  assert.equal(project.messages.at(-2)?.text, '空闲状态下直接发送新指令');
});

test('StudioService supports truncateFromMessageId, answerAsk settlement, AbortError partial trace persistence, and errorText persistence', async () => {
  const project = makeProject('rtservice01', true);
  project.messages = [
    {
      id: 'm-u1',
      role: 'user',
      createdAt: '2026-11-15T08:01:00.000Z',
      text: '帮我做一份学校汇报',
    },
    {
      id: 'm-a1',
      role: 'assistant',
      createdAt: '2026-11-15T08:01:05.000Z',
      text: '请问本次汇报的核心听众是谁？',
      runStatus: 'done',
      steps: [
        {
          id: 'ask-1',
          kind: 'ask',
          question: '请问本次汇报的核心听众是谁？',
          detail: '不同听众决定技术深度与 ROI 篇幅',
          options: ['分管校长', '信息中心主任'],
          startedAt: 1000,
          finishedAt: 1000,
          round: 0,
        },
      ],
    },
  ];
  await saveStudioProject(project);

  // 1. answerAsk settles historical ClarifyCard step cleanly
  const svc = new StudioService({
    agentRunner: async (params) => {
      return runStudioAgent({
        ...params,
        host: makeMockHost(params.host.project),
        turnRunner: async (_sys, _msgs, _tools, opts) => {
          opts.onTextDelta?.('收到，按信息中心主任视角推进。');
          return {
            text: '收到，按信息中心主任视角推进。',
            thinking: '',
            toolCalls: [],
            usage: { inputTokens: 200, outputTokens: 30, totalTokens: 230 },
          };
        },
      });
    },
  });
  svc.project = project;

  await svc.sendChat({
    prompt: '信息中心主任',
    answerAsk: {
      messageId: 'm-a1',
      stepId: 'ask-1',
      answer: '信息中心主任',
      skipped: false,
    },
  });

  const settledAskMsg = project.messages.find((m) => m.id === 'm-a1')!;
  const settledAskStep = settledAskMsg.steps?.[0] as Extract<StudioAgentStep, { kind: 'ask' }>;
  assert.equal(settledAskStep.answered, '信息中心主任');
  assert.equal(settledAskStep.skipped, false);
  assert.ok((settledAskStep.finishedAt ?? 0) > 1000);
  assert.equal(project.messages.length, 4); // m-u1, m-a1, new user, new assistant

  // 2. truncateFromMessageId slices conversation from target message onward (Edit & Resend / Regenerate)
  const secondUserMsgId = project.messages[2].id;
  await svc.sendChat({
    prompt: '改为面向校长办公会的 10 分钟精简汇报',
    truncateFromMessageId: secondUserMsgId,
  });
  assert.equal(project.messages.length, 4);
  assert.equal(project.messages[2].role, 'user');
  assert.equal(project.messages[2].text, '改为面向校长办公会的 10 分钟精简汇报');
  assert.equal(project.messages[3].role, 'assistant');
  assert.equal(project.messages[3].runStatus, 'done');

  // 3. Abort / svc.stop() mid-turn persists partial steps, todos, usage, and runStatus: 'stopped'
  let abortSvc!: StudioService;
  abortSvc = new StudioService({
    agentRunner: async (params) => {
      return runStudioAgent({
        ...params,
        host: makeMockHost(params.host.project),
        turnRunner: async (_sys, _msgs, _tools, opts) => {
          opts.onThinkingDelta?.('正在拆解校长办公会核心指标…');
          return {
            text: '',
            thinking: '正在拆解校长办公会核心指标…',
            toolCalls: [
              {
                id: 'td-stop',
                name: 'update_todos',
                args: {
                  todos: [
                    { id: 's1', content: '提炼校长办公会三页摘要', status: 'in_progress' },
                    { id: 's2', content: '生成页面与提词卡', status: 'pending' },
                  ],
                },
              },
              {
                id: 'status-stop',
                name: 'get_deck_status',
                args: {},
              },
            ],
            usage: { inputTokens: 510, outputTokens: 65, totalTokens: 575 },
          };
        },
        onTurnUpdate: (turn) => {
          params.onTurnUpdate(turn);
          if (turn?.steps?.some((s) => s.kind === 'tool' && s.status === 'done')) {
            abortSvc.stop();
          }
        },
      });
    },
  });
  abortSvc.project = project;

  await abortSvc.sendChat({ prompt: '生成三页摘要测试中途停止' });
  const stoppedMsg = project.messages.at(-1)!;
  assert.equal(stoppedMsg.role, 'assistant');
  assert.equal(stoppedMsg.runStatus, 'stopped');
  assert.equal(typeof stoppedMsg.startedAt, 'number');
  assert.equal(typeof stoppedMsg.finishedAt, 'number');
  assert.deepEqual(stoppedMsg.usage, { inputTokens: 510, outputTokens: 65, totalTokens: 575 });
  assert.ok((stoppedMsg.steps ?? []).some((s) => s.kind === 'thinking' && s.done === true));
  assert.ok((stoppedMsg.steps ?? []).some((s) => s.kind === 'tool' && s.toolName === 'get_deck_status'));
  assert.equal(stoppedMsg.todos?.length, 2);
  assert.equal(stoppedMsg.todos?.[0].status, 'in_progress');
  assert.equal(typeof stoppedMsg.todos?.[0].finishedAt, 'number');

  // Verify persisted on disk in project.json too
  const reloadedAfterStop = await loadStudioProject(project.id);
  assert.equal(reloadedAfterStop?.messages.at(-1)?.runStatus, 'stopped');
  assert.equal(reloadedAfterStop?.messages.at(-1)?.steps?.length, stoppedMsg.steps?.length);

  // 4. Unhandled runtime failure persists runStatus: 'error' + errorText + settled partial trace
  const errSvc = new StudioService({
    agentRunner: async (params) => {
      return runStudioAgent({
        ...params,
        host: makeMockHost(params.host.project),
        turnRunner: async (_sys, _msgs, _tools, opts) => {
          opts.onThinkingDelta?.('尝试连接模型网关…');
          throw new Error('Upstream gateway 502 Bad Gateway');
        },
      });
    },
  });
  errSvc.project = project;

  await errSvc.sendChat({ prompt: '触发异常分支测试' });
  const errorMsg = project.messages.at(-1)!;
  assert.equal(errorMsg.role, 'assistant');
  assert.equal(errorMsg.kind, 'error');
  assert.equal(errorMsg.runStatus, 'error');
  assert.equal(errorMsg.errorText, 'Upstream gateway 502 Bad Gateway');
  assert.equal(typeof errorMsg.startedAt, 'number');
  assert.equal(typeof errorMsg.finishedAt, 'number');
  assert.ok((errorMsg.steps ?? []).some((s) => s.kind === 'thinking' && s.done === true));
});

test('StudioService serializes concurrent image uploads and deduplicates by content without overwriting distinct same-name pastes', async () => {
  const svc = new StudioService();
  await svc.createProject();
  const projectId = svc.project!.id;

  const srcDir = await mkdtemp(path.join(os.tmpdir(), 'studio-upload-race-'));
  try {
    const fileA = path.join(srcDir, 'a.png');
    const fileB = path.join(srcDir, 'b.png');
    await writeFile(fileA, Buffer.from('fake-png-bytes-alpha'));
    await writeFile(fileB, Buffer.from('fake-png-bytes-beta'));

    // 1. Concurrent uploads on the same project must both persist
    const [resA, resB] = await Promise.all([
      svc.attachUploadedImages([{ filePath: fileA }]),
      svc.attachUploadedImages([{ filePath: fileB }]),
    ]);
    assert.equal(resA.length, 1);
    assert.equal(resB.length, 1);
    assert.equal(svc.project!.uploadedImages?.length, 2);

    const reloadedAfterConcurrent = await loadStudioProject(projectId);
    assert.deepEqual(
      (reloadedAfterConcurrent?.uploadedImages ?? []).map((u) => u.name).sort(),
      ['a.png', 'b.png'],
    );

    // 2. Sequential clipboard pastes with identical generic filename ("image.png") but distinct bytes keep both
    const paste1 = `data:image/png;base64,${Buffer.from('clipboard-shot-one').toString('base64')}`;
    const paste2 = `data:image/png;base64,${Buffer.from('clipboard-shot-two').toString('base64')}`;
    const [p1] = await svc.attachUploadedImages([{ name: 'image.png', dataUrl: paste1 }]);
    const [p2] = await svc.attachUploadedImages([{ name: 'image.png', dataUrl: paste2 }]);
    assert.ok(p1 && p2);
    assert.notEqual(p1.id, p2.id);
    assert.equal(p1.name, 'image.png');
    assert.equal(p2.name, 'image (2).png');
    assert.equal(svc.project!.uploadedImages?.length, 4);

    // 3. Re-pasting identical bytes deduplicates cleanly instead of duplicating
    const [p1Dup] = await svc.attachUploadedImages([{ name: 'image.png', dataUrl: paste1 }]);
    assert.equal(p1Dup.id, p1.id);
    assert.equal(svc.project!.uploadedImages?.length, 4);

    // Verify full persistence after reopening the project from disk
    const reopened = await loadStudioProject(projectId);
    assert.equal(reopened?.uploadedImages?.length, 4);
    assert.deepEqual(
      (reopened?.uploadedImages ?? []).map((u) => u.name),
      ['a.png', 'b.png', 'image.png', 'image (2).png'],
    );
  } finally {
    await rm(srcDir, { recursive: true, force: true });
  }
});

test('StudioService supports multi-session conversations that isolate LLM context while preserving slides and history', async () => {
  const seenTurnMsgCounts: number[] = [];
  const seenTurnUserTexts: string[] = [];

  const svc = new StudioService({
    agentRunner: async (params) => {
      return runStudioAgent({
        ...params,
        host: makeMockHost(params.host.project),
        turnRunner: async (_sys, msgs) => {
          seenTurnMsgCounts.push(msgs.length);
          const firstUser = msgs[0]?.role === 'user' ? `${msgs[0].staticPrefix ?? ''}\n${msgs[0].dynamicSuffix ?? msgs[0].text}` : '';
          seenTurnUserTexts.push(firstUser);
          return {
            text: `已完成：${params.userPrompt}`,
            thinking: '',
            toolCalls: [],
            usage: { inputTokens: 1200, outputTokens: 120, totalTokens: 1320 },
          };
        },
      });
    },
  });

  await svc.createProject('多会话测试方案', 'azure-white');
  const project = svc.project!;
  project.slides = [
    {
      id: 's1',
      layoutId: 'cover',
      chapter: '开场',
      title: '测试封面',
      conclusion: '核心结论',
      status: 'done',
      sectionHtml: '<section><h1>测试封面</h1></section>',
      budgetSec: 45,
    },
  ];
  project.phase = 'ready';
  await saveStudioProject(project);

  const initialMsgCount = project.messages.length;
  // Turn 1 & Turn 2 in initial session: Turn 2 reuses in-memory session (msgs.length === 3: user1, assistant1, user2)
  await svc.sendChat({ prompt: '第一会话的首轮需求：强调教学合规优势' });
  await svc.sendChat({ prompt: '第一会话的续聊追问' });
  assert.equal(seenTurnMsgCounts[0], 1);
  assert.equal(seenTurnMsgCounts[1], 3);
  assert.equal(project.messages.length, initialMsgCount + 4);

  // Create a brand-new session -> archives Session 1, clears messages & isolates LLM context, preserves slides
  const created = await svc.createChatSession();
  assert.ok(created?.sessionId);
  const session2Id = created!.sessionId;
  const session1Id = project.sessions!.find((s) => s.id !== session2Id)!.id;
  assert.equal(project.messages.length, 0);
  assert.equal(project.slides.length, 1);
  assert.equal(project.sessions?.length, 2);

  // Idempotent when active session is already empty
  const createdAgain = await svc.createChatSession();
  assert.equal(createdAgain?.sessionId, session2Id);
  assert.equal(project.sessions?.length, 2);

  // Turn 1 in Session 2 must start with a fresh 1-message context containing ZERO Session 1 chatter
  await svc.sendChat({ prompt: '第二会话：精简首页副标题' });
  assert.equal(seenTurnMsgCounts[2], 1);
  assert.ok(!seenTurnUserTexts[2].includes('强调教学合规优势'), 'new session must not leak prior session messages');
  assert.ok(seenTurnUserTexts[2].includes('测试封面'), 'new session must still see current slides snapshot');
  assert.equal(project.messages.length, 2);

  // Verify persistence & session summaries in StudioState view
  const stateView = await svc.state();
  assert.equal(stateView.project?.activeSessionId, session2Id);
  assert.equal(stateView.project?.sessions?.length, 2);
  const s2Summary = stateView.project?.sessions?.find((s) => s.id === session2Id);
  assert.ok(s2Summary?.title.includes('第二会话'));
  assert.equal(s2Summary?.totalTokens, 1320);

  // Switch back to Session 1 -> restores Session 1 messages cleanly
  await svc.switchChatSession(session1Id);
  assert.equal(project.activeSessionId, session1Id);
  assert.equal(project.messages.length, initialMsgCount + 4);
  assert.ok(project.messages.some((m) => m.role === 'user' && m.text === '第一会话的首轮需求：强调教学合规优势'));

  // Delete Session 1 -> switches back to Session 2 and persists to disk
  await svc.deleteChatSession(session1Id);
  assert.equal(project.activeSessionId, session2Id);
  assert.equal(project.sessions?.length, 1);
  assert.equal(project.messages.length, 2);

  const reopened = await loadStudioProject(project.id);
  assert.equal(reopened?.activeSessionId, session2Id);
  assert.equal(reopened?.sessions?.length, 1);
  assert.equal(reopened?.messages.length, 2);
});
