import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { formatRefTargetContextBlock, resolveChatMutationScope, runStudioAgent } from './studio-agent';
import { StudioService } from './studio-service';
import { loadStudioProject, saveStudioProject, writeDeckHtmlFromProject } from './studio-store';
import type { StudioProject, StudioRefTarget, StudioSendChatParams } from './types';

let tmpRoot = '';

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'studio-point-edit-test-'));
  process.env.STUDIO_TEST_ROOT = path.join(tmpRoot, 'studio');
  process.env.DECK_TEST_ROOT = path.join(tmpRoot, 'decks');
});

after(async () => {
  delete process.env.STUDIO_TEST_ROOT;
  delete process.env.DECK_TEST_ROOT;
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
});

const SAMPLE_SECTION = `<section data-label="01 封面" data-layout="cover">
  <div class="slide-body">
    <h1 class="slide-title">产品定位与核心价值</h1>
    <div class="visual-box"><svg width="320" height="240"></svg></div>
  </div>
</section>`;

function makeProject(id: string): StudioProject {
  const now = new Date().toISOString();
  return {
    id,
    title: '指哪改哪回归测试项目',
    phase: 'ready',
    deckVersion: 1,
    brief: { background: '', files: [], notes: '' },
    createdAt: now,
    updatedAt: now,
    messages: [],
    outline: {
      projectName: '指哪改哪回归测试项目',
      brandName: '测试品牌',
      audience: '管理层',
      positioning: '产品介绍',
      coreBase: '',
      boundaries: [],
      styleId: 'cobalt-white',
      talkSec: 300,
      qaSec: 120,
      slides: [
        {
          id: 's-1',
          title: '定位与核心价值',
          layoutId: 'cover',
          chapter: '01',
          pointsMarkdown: '- 核心价值',
          visualBrief: '',
          speakerIntent: '',
          conclusion: '',
          budgetSec: 60,
        },
      ],
    },
    slides: [
      {
        id: 's-1',
        title: '定位与核心价值',
        chapter: '01',
        layoutId: 'cover',
        status: 'done',
        budgetSec: 60,
        sectionHtml: SAMPLE_SECTION,
        conclusion: '',
      },
    ],
    revisions: {},
  };
}

test('formatRefTargetContextBlock includes elementPath and 1920x1080 boxMetrics for point-edit targets', () => {
  const project = makeProject('ref-format-proj');
  const refTarget: StudioRefTarget = {
    slideIndex: 0,
    slideId: 's-1',
    label: 'P01 · 矢量图示',
    snippet: '矢量图示',
    tagName: 'svg',
    domPath: 'div > div:nth-of-type(2) > svg',
    elementPath: [0, 1, 0],
    outerHtmlSnippet: '<svg width="320" height="240"></svg>',
    boxMetrics: {
      x: 1120,
      y: 260,
      width: 640,
      height: 480,
      parentWidth: 680,
      parentHeight: 520,
      display: 'flex',
      fontSize: 32,
    },
  };

  const block = formatRefTargetContextBlock(project, refTarget, 'slides');
  assert.match(block, /元素下标路径：`\[0, 1, 0\]`/);
  assert.match(block, /1920×1080 基准宽 640px × 高 480px/);
  assert.match(block, /父容器 680×520px/);
  assert.match(block, /当前字号 32px/);
  assert.match(block, /DOM 定位：`div > div:nth-of-type\(2\) > svg`/);
});

test('StudioService.sendChat with refTarget does NOT misclassify point-edit prompt as answering a pending ask_user card', async () => {
  const project = makeProject('point-ask-isolation');
  project.messages = [
    {
      id: 'u-prev',
      role: 'user',
      text: '帮我做一版方案',
      createdAt: new Date().toISOString(),
    },
    {
      id: 'a-prev',
      role: 'assistant',
      text: '请先确认一个问题',
      createdAt: new Date().toISOString(),
      steps: [
        {
          id: 'ask-1',
          kind: 'ask',
          question: '目标受众更偏技术还是商务？',
          options: ['偏技术', '偏商务'],
          startedAt: Date.now() - 5000,
        },
      ],
    },
  ];
  await saveStudioProject(project);

  let capturedAskContext: unknown = 'unset';
  let capturedRefTarget: StudioRefTarget | undefined;
  const svc = new StudioService({
    agentRunner: async (params) => {
      capturedAskContext = params.askContext;
      capturedRefTarget = params.refTarget;
      return {
        id: 'a-next',
        role: 'assistant',
        text: '已精细化该矢量图',
        createdAt: new Date().toISOString(),
        steps: [],
      };
    },
  });
  await svc.openProject(project.id);

  await svc.sendChat({
    expectedProjectId: project.id,
    prompt: '精细化这个矢量图',
    activeStep: 'slides',
    channel: 'deck',
    activeSlideIndex: 0,
    editScope: 'active-slide',
    refTarget: {
      slideIndex: 0,
      slideId: 's-1',
      label: 'P01 · 矢量图示',
      snippet: '矢量图示',
      tagName: 'svg',
      elementPath: [0, 1, 0],
      boxMetrics: {
        x: 1120,
        y: 260,
        width: 640,
        height: 480,
        parentWidth: 680,
        parentHeight: 520,
        fontSize: 32,
      },
    },
  });

  // Unanswered ClarifyCard must stay unanswered, and askContext must remain undefined
  assert.equal(capturedAskContext, undefined);
  assert.deepEqual(capturedRefTarget?.elementPath, [0, 1, 0]);
  assert.equal(capturedRefTarget?.boxMetrics?.fontSize, 32);

  const saved = await loadStudioProject(project.id);
  const prevAskMsg = saved?.messages.find((m) => m.id === 'a-prev');
  const askStep = prevAskMsg?.steps?.find((s) => s.id === 'ask-1');
  assert.ok(askStep && askStep.kind === 'ask');
  assert.equal(askStep.answered, undefined);
  assert.equal(askStep.skipped, undefined);
});

function threeSlides(id: string) {
  const project = makeProject(id);
  const slides = [1, 2, 3].map((n) => ({ id: `s-${n}`, title: `卡片${n}`, layoutId: 'cards-3' }));
  project.slides = slides.map((s) => ({
    ...project.slides[0], ...s,
    sectionHtml: `<section data-layout="cards-3"><div style="color:#1A56C2">${s.title}</div><image-slot id="img-${s.id}"></image-slot></section>`,
  }));
  project.outline!.slides = slides.map((s) => ({ ...project.outline!.slides[0], ...s }));
  const request: StudioSendChatParams = {
    expectedProjectId: id,
    prompt: '把这里改为红色',
    activeStep: 'slides',
    channel: 'deck',
    activeSlideIndex: 1,
    editScope: 'active-slide',
    refTarget: { slideIndex: 1, slideId: 's-2', label: 'P02 · 卡片', snippet: '卡片2', elementPath: [0] },
  };
  return { project, request };
}

// Use real tool guards and disk writes. The simulated model tries every page, including the old index.
function editingService() {
  const results = new Map<string, boolean>();
  const svc = new StudioService({
    agentRunner: async (params) => {
      let round = 0;
      return runStudioAgent({
        ...params,
        engine: 'builtin',
        disableSessionReuse: true,
        host: {
          ...params.host,
          inspectDeck: async () => ({
            report: { ok: true, checkedAt: new Date().toISOString(), total: 3, problems: [], residue: [], warnings: [] },
            slotSizes: {},
          }),
          generateSlotImages: async () => ({ generated: 0, skippedUser: 0 }),
        },
        turnRunner: async (_, messages) => {
          const last = messages.at(-1);
          if (last?.role === 'tool') {
            for (const item of last.results) results.set(item.callId, item.output.ok === true);
          }
          round++;
          if (round === 1) return {
            text: '', thinking: '',
            toolCalls: [
              ...[1, 2, 3].map((slideNumber) => ({
                id: `edit-${slideNumber}`, name: 'edit_slide',
                args: { slideNumber, edits: [{ oldString: '#1A56C2', newString: '#E92929' }] },
              })),
              { id: 'duplicate', name: 'manage_slides', args: { action: 'duplicate', slideNumber: 2 } },
              { id: 'all-images', name: 'generate_slot_images', args: {} },
              { id: 'mixed-images', name: 'generate_slot_images', args: { slotIds: ['img-s-1', 'img-s-2'] } },
              { id: 'local-image', name: 'generate_slot_images', args: { slotIds: ['img-s-2'] } },
            ],
          };
          if (round === 2) return { text: '', thinking: '', toolCalls: [{ id: 'qa', name: 'check_deck_layout', args: {} }] };
          return { text: '完成', thinking: '', toolCalls: [] };
        },
      });
    },
  });
  return { svc, results };
}

for (const [name, prior] of [['global-ask', '把整套 PPT 改成蓝色'], ['other-ask', '把第1页改成蓝色'], ['local-all', '']]) {
  test(`point edits only persist changes to the picked slide (${name})`, async () => {
    const { project, request } = threeSlides(`point-${name}`);
    if (prior) {
      project.messages = [
        { id: 'u', role: 'user', text: prior, createdAt: project.createdAt },
        { id: 'a', role: 'assistant', text: '想用哪种蓝色？', createdAt: project.createdAt,
          steps: [{ kind: 'ask', id: 'ask', question: '想用哪种蓝色？', options: ['天蓝', '深蓝'], startedAt: Date.now() }] },
      ];
    } else {
      request.prompt = '把这张卡片里的文字都改成红色';
    }
    await saveStudioProject(project);
    const { svc, results } = editingService();
    await svc.openProject(project.id);
    await svc.sendChat(request);
    assert.deepEqual(Object.fromEntries(results), {
      'edit-1': false, 'edit-2': true, 'edit-3': false, duplicate: false,
      'all-images': false, 'mixed-images': false, 'local-image': true, qa: true,
    });
    const saved = await loadStudioProject(project.id);
    assert.deepEqual(saved?.slides.map((s) => s.sectionHtml.includes('#E92929')), [false, true, false]);
  });
}

test('point scope respects inspection-only requests, missing targets and ordinary global chat', () => {
  const { project, request: { refTarget } } = threeSlides('point-inspect');
  const params = { mode: 'chat' as const, userPrompt: '把整套 PPT 改成蓝色' };
  assert.equal(resolveChatMutationScope(project, params).mode, 'unrestricted');
  assert.equal(resolveChatMutationScope(project, { ...params, refTarget, userPrompt: '只检查文案，不要改' }).mode, 'read-only');
  project.slides = [];
  assert.equal(resolveChatMutationScope(project, { ...params, refTarget }).mode, 'read-only');
});

test('retry rebinds the saved slide ID after a rail reorder and changes only the new page number', async () => {
  const { project, request } = threeSlides('point-reorder');
  project.messages = [{ id: 'retry', role: 'user', text: request.prompt, refTarget: request.refTarget, createdAt: project.createdAt }];
  await writeDeckHtmlFromProject(project);
  const { svc, results } = editingService();
  await svc.openProject(project.id);
  await svc.applyRailMutation([0, 2, 1].map((i) => project.slides[i].sectionHtml), { op: 'move', from: 1, to: 2 }, project.id);
  await svc.sendChat({ ...request, truncateFromMessageId: 'retry' });
  const saved = await loadStudioProject(project.id);
  assert.equal(results.get('edit-2'), false);
  assert.equal(results.get('edit-3'), true);
  assert.deepEqual(saved?.slides.filter((s) => s.sectionHtml.includes('#E92929')).map((s) => s.id), ['s-2']);
  assert.deepEqual(saved?.messages.find((m) => m.role === 'user')?.refTarget, {
    ...request.refTarget, slideIndex: 2, label: 'P03 · 卡片',
  });
});

test('missing slide and switched project reject a stale retry before truncation, even with reused slide IDs', async () => {
  const { request } = threeSlides('point-original');
  const { project } = threeSlides('point-active');
  project.messages = [{ id: 'keep', role: 'user', text: '保留此消息', createdAt: project.createdAt }];
  await saveStudioProject(project);
  const { svc, results } = editingService();
  await svc.openProject(project.id);
  request.truncateFromMessageId = 'keep';
  await assert.rejects(svc.sendChat(request), /项目已切换/);
  await assert.rejects(svc.sendChat({ ...request, expectedProjectId: undefined }), /项目已切换/);
  await assert.rejects(svc.sendChat({
    ...request,
    expectedProjectId: project.id,
    refTarget: { ...request.refTarget!, slideId: 'deleted' },
  }), /页面已不存在/);
  assert.equal(results.size, 0);
  assert.deepEqual((await loadStudioProject(project.id))?.messages.map((m) => m.id), ['keep']);
});

test('a busy service rejects a point edit instead of signalling a successful submission', async () => {
  const { project, request } = threeSlides('point-busy');
  await saveStudioProject(project);
  const { svc } = editingService();
  await svc.openProject(project.id);
  const first = svc.sendChat(request);
  await assert.rejects(svc.sendChat(request), /正在执行其他任务/);
  await first;
  const saved = await loadStudioProject(project.id);
  assert.equal(saved?.messages.filter((m) => m.role === 'user').length, 1);
});
