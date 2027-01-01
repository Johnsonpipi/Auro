import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import test, { after, before } from 'node:test';
import JSZip from 'jszip';
import { buildCardPromptParts, buildDeckCohesivePromptParts } from './card-generator';
import {
  applySlideChromeModeToHtml,
  BUILTIN_STYLE_IDS,
  buildStandardPageShell,
} from './ppt-styles';
import {
  buildAgentSystemPrompt,
  buildInitialUserContextParts,
  runStudioAgent,
  type StudioAgentHost,
} from './studio-agent';
import {
  buildDeckScriptsPromptParts,
  buildSlideCardsRewritePromptParts,
  buildSlidePromptParts,
  detectScriptQualityIssues,
} from './studio-ai';
import { auditOutlineCopy, auditSlideCopy } from './studio-copy-rules';
import {
  BUILTIN_PLAYBOOK_COPY_POLICIES,
  buildPlaybookScriptCoachDirective,
  buildPlaybookTrimHint,
  DEFAULT_PLAYBOOK_ID,
  getDeckPlaybook,
  getDefaultPlaybookQaSec,
  getPlaybookGuidanceLabels,
  listDeckPlaybooks,
  recommendDeckPlaybook,
  resolveEffectivePlaybookProfile,
  resolveSlideChromeMode,
  setCustomPlaybooksRoot,
} from './studio-playbooks';
import { assembleDeckForPptx, buildPptxBuffer, formatCardsAsSpeakerNotes } from './studio-pptx-export';
import { StudioService } from './studio-service';
import { slideOutlineSpecHash } from './studio-slide-jobs';
import { loadStudioProject } from './studio-store';
import type { Deck, DeckBrief, DeckCheckReport, SlideCards, StudioOutline, StudioOutlineSlide, StudioProject, StudioSlide } from './types';

let studioTestRoot = '';

before(() => {
  studioTestRoot = mkdtempSync(path.join(tmpdir(), 'auro-playbook-studio-'));
  process.env.STUDIO_TEST_ROOT = studioTestRoot;
});

after(() => {
  delete process.env.STUDIO_TEST_ROOT;
  if (studioTestRoot) {
    rmSync(studioTestRoot, { recursive: true, force: true });
  }
});

function makeEmptyProject(overrides?: Partial<StudioProject>): StudioProject {
  return {
    id: 'proj-pb-test',
    title: '测试文稿',
    phase: 'intake',
    createdAt: '2026-12-26T10:00:00.000Z',
    updatedAt: '2026-12-26T10:00:00.000Z',
    deckVersion: 1,
    brief: {
      background: '桌面端效率软件团队',
      notes: '',
      files: [{ name: '说明.md', chars: 120, text: 'Auro 支持本地录音、PPT 创作与隐身提词。' }],
    },
    slides: [],
    messages: [],
    revisions: {},
    ...overrides,
  };
}

function makeMockHost(project: StudioProject): StudioAgentHost {
  const emptyReport: DeckCheckReport = {
    checkedAt: '2026-12-26T10:00:00.000Z',
    total: project.slides.length,
    ok: true,
    problems: [],
    residue: [],
    warnings: [],
  };
  return {
    project,
    saveProject: async () => {},
    writeDeckAndSyncCanvas: async () => {},
    pushRevision: () => {},
    focusSlide: () => {},
    setProgress: () => {},
    emitStateChanged: async () => {},
    inspectDeck: async () => ({ report: emptyReport, slotSizes: {} }),
    captureSlideScreenshot: async () => ({
      slideIndex: 0,
      slideLabel: '01',
      width: 1280,
      height: 720,
      mimeType: 'image/jpeg',
      base64Jpeg: '',
    }),
    generateSlotImages: async () => ({ generated: 0, skippedUser: 0 }),
    generateSingleSlideFromSpec: async () => ({ sectionHtml: '<section></section>' }),
  };
}

test('Playbook registry loads all 8 built-in playbooks and falls back safely to solution-pitch', () => {
  setCustomPlaybooksRoot(null);
  const all = listDeckPlaybooks();
  const ids = all.map((p) => p.id);
  assert.deepEqual(ids, [
    'solution-pitch',
    'product-showcase',
    'user-manual',
    'business-plan',
    'work-review',
    'industry-research',
    'keynote-speech',
    'tech-review',
  ]);

  const solution = getDeckPlaybook('solution-pitch');
  assert.equal(solution.defaultDeliveryMode, 'live-talk');
  assert.equal(solution.defaultChromeMode, 'standard');
  assert.equal(solution.copyPolicy.requireConclusion, true);
  assert.equal(solution.copyPolicy.allowActionStepList, false);

  const showcase = getDeckPlaybook('product-showcase');
  assert.equal(showcase.defaultDeliveryMode, 'live-talk');
  assert.equal(showcase.defaultChromeMode, 'no-conclusion');
  assert.equal(showcase.copyPolicy.requireConclusion, false);

  const manual = getDeckPlaybook('user-manual');
  assert.equal(manual.defaultDeliveryMode, 'training');
  assert.equal(manual.defaultChromeMode, 'compact');
  assert.equal(manual.copyPolicy.allowActionStepList, true);
  assert.equal(manual.copyPolicy.allowBreadcrumbArrows, true);

  const bp = getDeckPlaybook('business-plan');
  assert.equal(bp.name, '商业计划书与融资路演');
  assert.equal(bp.defaultDeliveryMode, 'live-talk');
  assert.equal(bp.defaultChromeMode, 'no-conclusion');
  assert.equal(bp.copyPolicy.requireConclusion, false);
  assert.equal(bp.copyPolicy.allowActionStepList, false);
  assert.match(bp.playbookMd, /TAM \/ SAM \/ SOM/);

  const workReview = getDeckPlaybook('work-review');
  assert.equal(workReview.name, '工作汇报与经营复盘');
  assert.equal(workReview.defaultDeliveryMode, 'live-talk');
  assert.equal(workReview.defaultChromeMode, 'standard');
  assert.equal(workReview.copyPolicy.requireConclusion, true);
  assert.ok(workReview.playbookMd.length >= 100);

  const research = getDeckPlaybook('industry-research');
  assert.equal(research.name, '行业研究与调研报告');
  assert.equal(research.defaultDeliveryMode, 'handout');
  assert.equal(research.defaultChromeMode, 'standard');
  assert.equal(research.copyPolicy.requireConclusion, true);
  assert.ok(research.playbookMd.length >= 100);

  const keynote = getDeckPlaybook('keynote-speech');
  assert.equal(keynote.name, '主题演讲与大会 Keynote');
  assert.equal(keynote.defaultDeliveryMode, 'live-talk');
  assert.equal(keynote.defaultChromeMode, 'no-conclusion');
  assert.equal(keynote.copyPolicy.requireConclusion, false);
  assert.equal(keynote.copyPolicy.titleMaxChars, 12);
  assert.ok(keynote.playbookMd.length >= 100);

  const techReview = getDeckPlaybook('tech-review');
  assert.equal(techReview.name, '技术方案与架构评审');
  assert.equal(techReview.defaultDeliveryMode, 'live-talk');
  assert.equal(techReview.defaultChromeMode, 'standard');
  assert.equal(techReview.copyPolicy.requireConclusion, false);
  assert.ok(techReview.playbookMd.length >= 100);

  // Manifest copyPolicy must stay 100% aligned with browser-safe BUILTIN_PLAYBOOK_COPY_POLICIES
  for (const pb of all) {
    assert.deepEqual(
      pb.copyPolicy,
      BUILTIN_PLAYBOOK_COPY_POLICIES[pb.id as keyof typeof BUILTIN_PLAYBOOK_COPY_POLICIES],
      `manifest copyPolicy for ${pb.id} must match BUILTIN_PLAYBOOK_COPY_POLICIES`,
    );
  }

  // Unknown, deleted, or malformed IDs fall back silently to solution-pitch
  assert.equal(getDeckPlaybook(undefined).id, DEFAULT_PLAYBOOK_ID);
  assert.equal(getDeckPlaybook('').id, DEFAULT_PLAYBOOK_ID);
  assert.equal(getDeckPlaybook('deleted-custom-playbook').id, DEFAULT_PLAYBOOK_ID);
  assert.equal(getDeckPlaybook('../evil-path').id, DEFAULT_PLAYBOOK_ID);
});

test('Playbook registry loads sanitized custom playbooks and blocks built-in ID hijacking', () => {
  const tmpRoot = mkdtempSync(path.join(tmpdir(), 'auro-playbooks-'));
  try {
    const customDir = path.join(tmpRoot, 'clinical-sop');
    mkdirSync(customDir, { recursive: true });
    writeFileSync(
      path.join(customDir, 'manifest.json'),
      JSON.stringify({
        id: 'clinical-sop',
        version: 1,
        name: '临床护理 SOP 手册',
        summary: '院内科室护理标准操作规程与核查清单',
        defaultDeliveryMode: 'handout',
        defaultChromeMode: 'compact',
        recommendedArchetypes: ['prereq-checklist', 'ui-walkthrough'],
        copyPolicy: {
          requireConclusion: false,
          allowActionStepList: true,
          allowBreadcrumbArrows: true,
          titleMaxChars: 22,
        },
      }),
      'utf8',
    );
    writeFileSync(
      path.join(customDir, 'playbook.md'),
      '## 临床 SOP 规范\n<!-- hidden comment -->\n<script>alert(1)</script>\n- 每步写明双人核对动作。',
      'utf8',
    );

    // Attempted hijack of built-in ID inside custom dir must be ignored
    const hijackDir = path.join(tmpRoot, 'solution-pitch');
    mkdirSync(hijackDir, { recursive: true });
    writeFileSync(
      path.join(hijackDir, 'manifest.json'),
      JSON.stringify({ id: 'solution-pitch', name: 'Hijacked', summary: 'Bad' }),
      'utf8',
    );
    writeFileSync(path.join(hijackDir, 'playbook.md'), 'hijacked', 'utf8');

    setCustomPlaybooksRoot(tmpRoot);
    const loadedCustom = getDeckPlaybook('clinical-sop');
    assert.equal(loadedCustom.id, 'clinical-sop');
    assert.equal(loadedCustom.source, 'custom');
    assert.equal(loadedCustom.defaultDeliveryMode, 'handout');
    const route = recommendDeckPlaybook({
      existingPlaybookId: loadedCustom.id, playbookPinned: true, userPrompt: '商业计划书',
    });
    assert.equal(route.playbookId, 'clinical-sop');
    assert.equal(route.deliveryMode, 'handout');
    assert.equal(route.confidence, 'pinned');
    assert.doesNotMatch(loadedCustom.playbookMd, /<script>|hidden comment/i);
    assert.match(loadedCustom.playbookMd, /双人核对动作/);

    const builtinStillIntact = getDeckPlaybook('solution-pitch');
    assert.equal(builtinStillIntact.source, 'builtin');
    assert.equal(builtinStillIntact.name, '商业与政企解决方案');
  } finally {
    setCustomPlaybooksRoot(null);
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('English requests recognize all built-in playbooks and delivery modes', () => {
  for (const [userPrompt, id, mode] of [
    ['Create a user guide for hands-on training', 'user-manual', 'training'],
    ['Draft a product introduction for a live presentation', 'product-showcase', 'live-talk'],
    ['Write a sales proposal for a live pitch', 'solution-pitch', 'live-talk'],
    ['Create an investor pitch for offline reading', 'business-plan', 'handout'],
    ['Prepare the quarterly review as a handout', 'work-review', 'handout'],
    ['Give a live presentation on market research', 'industry-research', 'live-talk'],
    ['Create a keynote for the conference', 'keynote-speech', 'live-talk'],
    ['Prepare a technical review for a training session', 'tech-review', 'training'],
  ]) {
    const route = recommendDeckPlaybook({ userPrompt });
    assert.equal(route.confidence, 'explicit', userPrompt);
    assert.equal(route.playbookId, id, userPrompt);
    assert.equal(route.deliveryMode, mode, userPrompt);
  }
});

test('recommendDeckPlaybook routes solution, product showcase, and user manual intents deterministically', () => {
  // 1. Explicit user prompt routing
  const manualRoute = recommendDeckPlaybook({
    userPrompt: '根据这几张截图做一份新员工上手操作手册，用于外发自学阅读',
  });
  assert.equal(manualRoute.playbookId, 'user-manual');
  assert.equal(manualRoute.deliveryMode, 'handout');
  assert.equal(manualRoute.confidence, 'explicit');

  const productRoute = recommendDeckPlaybook({
    userPrompt: '帮我准备下周 Auro 2.0 新品发布会的产品介绍 PPT',
  });
  assert.equal(productRoute.playbookId, 'product-showcase');
  assert.equal(productRoute.deliveryMode, 'live-talk');
  assert.equal(productRoute.confidence, 'explicit');

  const solutionRoute = recommendDeckPlaybook({
    userPrompt: '给某三甲医院信息科做一套电子病历质控解决方案汇报',
  });
  assert.equal(solutionRoute.playbookId, 'solution-pitch');
  assert.equal(solutionRoute.deliveryMode, 'live-talk');

  const bpLiveRoute = recommendDeckPlaybook({
    userPrompt: '帮我做一份 Pre-A 轮融资路演的商业计划书 PPT',
  });
  assert.equal(bpLiveRoute.playbookId, 'business-plan');
  assert.equal(bpLiveRoute.deliveryMode, 'live-talk');
  assert.equal(bpLiveRoute.confidence, 'explicit');

  const bpHandoutRoute = recommendDeckPlaybook({
    userPrompt: '整理一份外发给投资人看的阅读版 BP',
  });
  assert.equal(bpHandoutRoute.playbookId, 'business-plan');
  assert.equal(bpHandoutRoute.deliveryMode, 'handout');
  assert.equal(bpHandoutRoute.confidence, 'explicit');

  // 2. Preserves locked outline Playbook on generic refinement turns, but allows explicit genre switch
  const lockedTurn = recommendDeckPlaybook({
    userPrompt: '把第 3 页标题改短一点',
    existingPlaybookId: 'user-manual',
    existingDeliveryMode: 'training',
  });
  assert.equal(lockedTurn.playbookId, 'user-manual');
  assert.equal(lockedTurn.deliveryMode, 'training');
  assert.equal(lockedTurn.confidence, 'locked');

  const switchedTurn = recommendDeckPlaybook({
    userPrompt: '这套改成面向客户的产品介绍发布会风格',
    existingPlaybookId: 'user-manual',
  });
  assert.equal(switchedTurn.playbookId, 'product-showcase');
  assert.equal(switchedTurn.confidence, 'explicit');

  // 3. Infers from brief filename & step/screenshot signals when prompt is generic
  const inferredManual = recommendDeckPlaybook({
    userPrompt: '按上传的材料生成一套 PPT',
    uploadedImagesCount: 5,
    brief: {
      background: '',
      notes: '',
      files: [
        {
          name: '后台配置与故障排查说明.md',
          chars: 300,
          text: '步骤 1：点击【设置】菜单。步骤 2：填写密钥。快捷键 Ctrl+K 搜索。常见报错与故障排查如下。',
        },
      ],
    },
  });
  assert.equal(inferredManual.playbookId, 'user-manual');
  assert.equal(inferredManual.confidence, 'inferred');

  const inferredBp = recommendDeckPlaybook({
    userPrompt: '根据这份材料生成一套 PPT',
    brief: {
      background: '',
      notes: '',
      files: [
        {
          name: '跨境物流智能SaaS项目材料.md',
          chars: 320,
          text: '市场测算：TAM / SAM 规模达 180 亿元。单位经济模型：LTV/CAC 为 4.6x，回本周期 4.2 个月。本轮融资规划 3000 万元及资金用途说明。',
        },
      ],
    },
  });
  assert.equal(inferredBp.playbookId, 'business-plan');
  assert.equal(inferredBp.confidence, 'inferred');
});

test('recommendDeckPlaybook routes and disambiguates work-review, industry-research, keynote-speech, and tech-review', () => {
  setCustomPlaybooksRoot(null);

  // 1. Explicit routing for the 4 new built-in playbooks
  const workRoute = recommendDeckPlaybook({
    userPrompt: '帮我整理一份 Q3 经营复盘和 OKR 总结工作汇报 PPT',
  });
  assert.equal(workRoute.playbookId, 'work-review');
  assert.equal(workRoute.deliveryMode, 'live-talk');
  assert.equal(workRoute.confidence, 'explicit');

  const researchDefault = recommendDeckPlaybook({
    userPrompt: '整理一份 2026 新能源汽车行业研究与竞品分析报告',
  });
  assert.equal(researchDefault.playbookId, 'industry-research');
  assert.equal(researchDefault.deliveryMode, 'handout');
  assert.equal(researchDefault.confidence, 'explicit');

  const researchLive = recommendDeckPlaybook({
    userPrompt: '做一份 2026 AI 行业研报，用于明天现场汇报',
  });
  assert.equal(researchLive.playbookId, 'industry-research');
  assert.equal(researchLive.deliveryMode, 'live-talk');
  assert.equal(researchLive.confidence, 'explicit');

  const researchTraining = recommendDeckPlaybook({
    userPrompt: '整理一份行业调研报告用于新员工培训带教',
  });
  assert.equal(researchTraining.playbookId, 'industry-research');
  assert.equal(researchTraining.deliveryMode, 'training');
  assert.equal(researchTraining.confidence, 'explicit');

  const keynoteRoute = recommendDeckPlaybook({
    userPrompt: '帮我准备下周行业峰会的主题演讲 Keynote',
  });
  assert.equal(keynoteRoute.playbookId, 'keynote-speech');
  assert.equal(keynoteRoute.deliveryMode, 'live-talk');
  assert.equal(keynoteRoute.confidence, 'explicit');

  assert.equal(
    recommendDeckPlaybook({ userPrompt: '做一个 TED 风格演讲 PPT' }).playbookId,
    'keynote-speech',
  );
  assert.equal(
    recommendDeckPlaybook({ userPrompt: 'Prepare a TED talk for our annual summit' }).playbookId,
    'keynote-speech',
  );

  // Regression: English words containing "ted" must NEVER falsely trigger keynote-speech
  for (const falseTedPrompt of [
    'Create an updated enterprise architecture proposal',
    'Automated workflow overview for customers',
    '帮我把 updated_notes.md 整理成汇报',
    '帮我做一份关于分布式系统 distributed database 的方案',
  ]) {
    const r = recommendDeckPlaybook({ userPrompt: falseTedPrompt });
    assert.notEqual(
      r.playbookId,
      'keynote-speech',
      `prompt "${falseTedPrompt}" must not falsely match keynote-speech`,
    );
  }
  const falseTedBrief = recommendDeckPlaybook({
    userPrompt: '按材料整理一套 PPT',
    brief: {
      background: '',
      notes: 'related items updated yesterday',
      files: [{ name: 'updated_notes.md', chars: 50, text: 'hosted automated workflow' }],
    },
  });
  assert.notEqual(falseTedBrief.playbookId, 'keynote-speech', 'updated_notes.md brief must not trigger keynote-speech');

  const techRfcRoute = recommendDeckPlaybook({
    userPrompt: '写一份支付网关重构技术方案与架构评审 RFC',
  });
  assert.equal(techRfcRoute.playbookId, 'tech-review');
  assert.equal(techRfcRoute.deliveryMode, 'live-talk');
  assert.equal(techRfcRoute.confidence, 'explicit');

  // 2. Disambiguation across overlapping keywords
  const postmortemRoute = recommendDeckPlaybook({
    userPrompt: '整理昨晚订单服务线上故障复盘 Postmortem 报告',
  });
  assert.equal(postmortemRoute.playbookId, 'tech-review', '故障复盘 must route to tech-review, not work-review');

  const govSolutionRoute = recommendDeckPlaybook({
    userPrompt: '给某政企客户做一套智慧政务售前解决方案与建设方案',
  });
  assert.equal(govSolutionRoute.playbookId, 'solution-pitch');

  const bpWithCompRoute = recommendDeckPlaybook({
    userPrompt: '做一份 A 轮融资商业计划书，里面需要竞品分析章节',
  });
  assert.equal(bpWithCompRoute.playbookId, 'business-plan', 'BP with competitor analysis stays business-plan');

  const launchProductRoute = recommendDeckPlaybook({
    userPrompt: '帮我准备下周新品发布会的产品介绍 PPT',
  });
  assert.equal(launchProductRoute.playbookId, 'product-showcase');

  const switchedToResearch = recommendDeckPlaybook({
    userPrompt: '这套改成行业研究报告',
    existingPlaybookId: 'user-manual',
    existingDeliveryMode: 'training',
  });
  assert.equal(switchedToResearch.playbookId, 'industry-research');
  assert.equal(switchedToResearch.deliveryMode, 'handout', 'explicit switch should adopt target playbook default deliveryMode');

  // 3. Inferred routing from brief signals (generic prompt)
  const inferredTech = recommendDeckPlaybook({
    userPrompt: '按材料整理一套 PPT',
    brief: {
      background: '',
      notes: '',
      files: [
        {
          name: 'gateway-v2.md',
          chars: 220,
          text: 'Non-Goals: 不改动老协议。Trade-offs 对比三套方案。压测基线 QPS 12000，P99 18ms，含灰度发布与回滚预案。',
        },
      ],
    },
  });
  assert.equal(inferredTech.playbookId, 'tech-review');
  assert.equal(inferredTech.confidence, 'inferred');

  const inferredWork = recommendDeckPlaybook({
    userPrompt: '按材料整理一套 PPT',
    brief: {
      background: '',
      notes: '',
      files: [
        {
          name: 'q3-summary.md',
          chars: 200,
          text: 'OKR 达成率 94%，实际完成 1880 万，未达标项偏差归因明确，纠偏动作与下季度计划及需支持事项如下。',
        },
      ],
    },
  });
  assert.equal(inferredWork.playbookId, 'work-review');
  assert.equal(inferredWork.confidence, 'inferred');

  const inferredResearch = recommendDeckPlaybook({
    userPrompt: '按材料整理一套 PPT',
    brief: {
      background: '',
      notes: '',
      files: [
        {
          name: 'ev-2026.md',
          chars: 200,
          text: '本次问卷调研样本量 2400 份，渗透率 41%，CR5 市场份额集中度提升，CAGR 26%，附产业链与竞品矩阵数据来源。',
        },
      ],
    },
  });
  assert.equal(inferredResearch.playbookId, 'industry-research');
  assert.equal(inferredResearch.deliveryMode, 'handout');
  assert.equal(inferredResearch.confidence, 'inferred');

  const inferredKeynote = recommendDeckPlaybook({
    userPrompt: '按材料整理一套 PPT',
    brief: {
      background: '',
      notes: '',
      files: [
        {
          name: 'summit-draft.md',
          chars: 200,
          text: '开场故事切入时代拐点，用反常识观点和核心金句引发听众共鸣，最后以愿景宣言和行动号召收尾。',
        },
      ],
    },
  });
  assert.equal(inferredKeynote.playbookId, 'keynote-speech');
  assert.equal(inferredKeynote.confidence, 'inferred');
});

test('Playbook copy policy exempts UI step lists, menu breadcrumbs, and conditional triggers in user-manual while catching AI clichés', () => {
  const cleanManualOutline: StudioOutline = {
    projectName: 'Auro 快速上手手册',
    playbookId: 'user-manual',
    deliveryMode: 'training',
    brandName: 'Auro 团队',
    audience: '新入职售前工程师',
    positioning: '10 分钟完成模型配置与首次排练',
    coreBase: '',
    boundaries: [],
    styleId: 'cobalt-white',
    talkSec: 600,
    qaSec: 0,
    slides: [
      {
        id: 's1',
        chapter: '模型配置',
        title: '步骤 1：配置模型 API Key 并验证连通性',
        layoutId: 'auto',
        archetype: 'ui-walkthrough',
        chromeMode: 'compact',
        conclusion: '',
        pointsMarkdown: [
          '1. 通过右上角【设置】▸【模型服务】进入密钥配置面板',
          '2. 通过【新增配置】填入网关地址与密钥，支持 ⌘K 快速检索设置项',
          '3. 通过【测试连接】确认返回绿标；当提示连接超时时，检查本机代理端口',
        ].join('\n'),
        visualBrief: '左侧主设置窗口截图，右侧三步操作轨',
        speakerIntent: '提醒大家注意区分百炼与 OpenAI 兼容网关地址',
        budgetSec: 60,
      },
      {
        id: 's2',
        chapter: '排错指南',
        title: '常见报错：导出 PPTX 提示文件被占用',
        layoutId: 'auto',
        archetype: 'troubleshoot-faq',
        chromeMode: 'compact',
        conclusion: '',
        pointsMarkdown: [
          '- 现象：点击导出后弹窗提示无法写入目标文件',
          '- 原因：桌面版 PowerPoint 正打开同名文稿锁定了句柄',
          '- 排查：当弹出占用提示时，先关闭同名窗口或换新文件名另存',
        ].join('\n'),
        visualBrief: '三栏排错对照表',
        speakerIntent: 'Windows 学员最常遇到这一条',
        budgetSec: 45,
      },
    ],
  };

  const manualAudit = auditOutlineCopy(cleanManualOutline);
  assert.equal(
    manualAudit.totalIssues,
    0,
    `clean user-manual outline should have 0 false positives, got: ${JSON.stringify(manualAudit.issues)}`,
  );

  // Even on user-manual, genuine universal AI clichés (reversal, prompt colon, hollow slogan) are caught!
  const aiManualOutline: StudioOutline = {
    ...cleanManualOutline,
    slides: [
      {
        ...cleanManualOutline.slides[0],
        title: '不是简单的设置面板，而是全方位智能配置新范式',
        pointsMarkdown: '- 核心在于：构建全链路模型治理生态体系',
      },
    ],
  };
  const aiManualAudit = auditOutlineCopy(aiManualOutline);
  const aiRuleIds = new Set(aiManualAudit.issues.map((i) => i.ruleId));
  assert.ok(aiRuleIds.has('reversal'));
  assert.ok(aiRuleIds.has('prompt_colon'));
  assert.ok(aiRuleIds.has('hollow_slogan'));

  // Meanwhile, in solution-pitch, non-step "通过…实现…" triple repetition & "当…时，" are still flagged!
  const solutionAudit = auditOutlineCopy({
    ...cleanManualOutline,
    playbookId: 'solution-pitch',
    slides: [
      {
        ...cleanManualOutline.slides[0],
        archetype: 'argument',
        pointsMarkdown: [
          '- 采集：通过统一日志网关实现跨院区数据汇聚',
          '- 治理：通过规则质控模块实现脏数据自动拦截',
          '- 服务：通过标准接口封装实现下游业务快速调用',
        ].join('\n'),
      },
    ],
  });
  assert.ok(solutionAudit.issues.some((i) => i.ruleId === 'isomorphic_bullets'));

  // Canvas slide audit also honors manual exemptions for mixed-deck ui-walkthrough slides
  const slideCanvasAudit = auditSlideCopy(
    [
      {
        slideNumber: 1,
        archetype: 'ui-walkthrough',
        sectionHtml: `<section>
          <h1>步骤 1：打开模型设置</h1>
          <p>现象：首次启动尚未配置服务商</p>
          <p>1. 通过【设置】▸【模型服务】打开面板</p>
          <p>2. 通过【API Key】输入框粘贴密钥</p>
          <p>3. 通过【保存】按钮完成启用；当提示密钥无效时，核对首尾空格</p>
        </section>`,
      },
    ],
    { playbookId: 'solution-pitch' },
  );
  assert.equal(
    slideCanvasAudit.totalIssues,
    0,
    `mixed-deck ui-walkthrough slide should have 0 false positives, got: ${JSON.stringify(slideCanvasAudit.issues)}`,
  );
});

test('All 8 built-in page shells cleanly strip conclusion-bar in no-conclusion and compact chrome modes', () => {
  for (const styleId of BUILTIN_STYLE_IDS) {
    const standard = buildStandardPageShell(styleId, 1, 8, {
      brandName: 'Auro',
      projectName: '产品手册',
      chapter: '核心亮点',
      title: '单页标题示例',
      conclusion: '底部核心结论句',
      chromeMode: 'standard',
    });
    assert.match(standard, /data-studio-role="conclusion-bar"/, `${styleId} standard mode should keep conclusion-bar`);

    const compact = buildStandardPageShell(styleId, 1, 8, {
      brandName: 'Auro',
      projectName: '操作手册',
      chapter: '操作步骤',
      title: '步骤 1：导入参考文档',
      conclusion: '即使传入结论也应按 compact 剥离',
      chromeMode: 'compact',
    });
    assert.doesNotMatch(
      compact,
      /data-studio-role="conclusion-bar"/,
      `${styleId} compact mode must strip conclusion-bar`,
    );
    assert.match(compact, /data-chrome-mode="compact"/, `${styleId} compact mode must stamp data-chrome-mode`);
    // Brand name and page numbering must remain intact (including violet-pioneer where footer only wrapped conclusion-bar)
    assert.match(compact, /data-studio-role="brand-name"/, `${styleId} compact mode must preserve brand-name`);
    assert.match(
      compact,
      /data-studio-role="page-(?:num|fraction)"/,
      `${styleId} compact mode must preserve page number`,
    );

    // Post-generation enforcement strips habit-copied conclusion bars on content slides
    const enforced = applySlideChromeModeToHtml(standard, {
      chromeMode: 'no-conclusion',
      hasConclusion: false,
      isStructuralFrame: false,
    });
    assert.doesNotMatch(enforced, /data-studio-role="conclusion-bar"/);
  }
});

test('KV-cache & spec hash invariants hold across Playbooks and mixed chromeMode slides', () => {
  const ac = new AbortController();
  const pA = makeEmptyProject();
  const pB = makeEmptyProject({
    outline: {
      projectName: 'Auro 操作手册',
      playbookId: 'user-manual',
      deliveryMode: 'training',
      brandName: 'Auro',
      audience: '全员',
      positioning: '快速上手',
      coreBase: '',
      boundaries: [],
      styleId: 'cobalt-white',
      talkSec: 600,
      qaSec: 0,
      slides: [],
    },
  });

  // 1. System prompt stays 100% byte-identical across Playbooks
  const sysA = buildAgentSystemPrompt({
    host: makeMockHost(pA),
    mode: 'chat',
    userPrompt: '做一套政企解决方案',
    signal: ac.signal,
    onTurnUpdate: () => {},
  });
  const sysB = buildAgentSystemPrompt({
    host: makeMockHost(pB),
    mode: 'chat',
    userPrompt: '做一套操作手册',
    signal: ac.signal,
    onTurnUpdate: () => {},
  });
  assert.equal(sysA, sysB);

  // 2. Outer Agent staticPrefix (36k reference docs) stays 100% byte-identical even after outline locks a Playbook
  const ctxBefore = buildInitialUserContextParts({
    host: makeMockHost(pA),
    mode: 'chat',
    userPrompt: '帮我做一份软件操作手册',
    signal: ac.signal,
    onTurnUpdate: () => {},
  });
  const ctxAfter = buildInitialUserContextParts({
    host: makeMockHost(pB),
    mode: 'chat',
    userPrompt: '把第 2 页改成排错表',
    signal: ac.signal,
    onTurnUpdate: () => {},
  });
  assert.equal(ctxBefore.staticPrefix, ctxAfter.staticPrefix);
  assert.match(ctxBefore.dynamicSuffix, /user-manual/);

  // 3. Stage 2 batch slide staticPrefix stays 100% byte-identical across slides with mixed chromeMode & archetype
  const showcaseOutline: StudioOutline = {
    projectName: 'Auro 2.0 发布会',
    playbookId: 'product-showcase',
    deliveryMode: 'live-talk',
    brandName: 'Auro',
    audience: '产品经理与售前团队',
    positioning: '从备课到上台的一体化 AI 演示搭档',
    coreBase: '',
    boundaries: [],
    styleId: 'obsidian-editorial',
    talkSec: 600,
    qaSec: 0,
    slides: [
      {
        id: 'p1',
        chapter: '核心亮点',
        title: '点选图表即可原地改数',
        layoutId: 'auto',
        archetype: 'hero-feature',
        chromeMode: 'no-conclusion',
        conclusion: '',
        pointsMarkdown: '- 选中柱子一句话改完关联指标',
        visualBrief: '大画幅应用窗口截图',
        speakerIntent: '现场切一段 15 秒实机演示',
        budgetSec: 60,
      },
      {
        id: 'p2',
        chapter: '快速配置',
        title: '三步接入本机已登录 CLI',
        layoutId: 'auto',
        archetype: 'ui-walkthrough',
        chromeMode: 'compact',
        conclusion: '',
        pointsMarkdown: '1. 打开【设置】▸【创作坊引擎】\n2. 选择 Codex 或 Claude CLI',
        visualBrief: '左图右步骤轨',
        speakerIntent: '强调零额外 API Key 配置',
        budgetSec: 45,
      },
    ],
  };
  const brief: DeckBrief = {
    background: '新品发布',
    notes: '',
    files: [{ name: 'release.md', chars: 80, text: 'Auro 2.0 新增多体裁 Playbook 引擎。' }],
  };
  const sp1 = buildSlidePromptParts({ outline: showcaseOutline, slideIndex: 0, slideSpec: showcaseOutline.slides[0], brief });
  const sp2 = buildSlidePromptParts({ outline: showcaseOutline, slideIndex: 1, slideSpec: showcaseOutline.slides[1], brief });
  assert.equal(sp1.staticPrefix, sp2.staticPrefix);
  assert.match(sp1.staticPrefix, /product-showcase/);
  assert.equal(resolveSlideChromeMode(showcaseOutline.slides[0], getDeckPlaybook('product-showcase')), 'no-conclusion');
  assert.equal(resolveSlideChromeMode(showcaseOutline.slides[1], getDeckPlaybook('product-showcase')), 'compact');

  // 4. Legacy slideOutlineSpecHash compatibility
  const baseSlide: StudioOutlineSlide = {
    id: 'legacy-1',
    chapter: '架构',
    title: '三层零侵入部署架构',
    layoutId: 'auto',
    conclusion: '不动原有数据库',
    pointsMarkdown: '- 旁路挂接业务系统',
    visualBrief: '三层架构图',
    speakerIntent: '打消信息科顾虑',
    budgetSec: 60,
  };
  const hashLegacy = slideOutlineSpecHash('cobalt-white', baseSlide);
  const hashDefaultExplicit = slideOutlineSpecHash(
    'cobalt-white',
    { ...baseSlide, archetype: 'auto', chromeMode: 'standard' },
    'solution-pitch',
  );
  assert.equal(hashLegacy, hashDefaultExplicit, 'default solution-pitch fields must preserve legacy spec hash');

  const hashCompactManual = slideOutlineSpecHash(
    'cobalt-white',
    { ...baseSlide, archetype: 'ui-walkthrough', chromeMode: 'compact' },
    'user-manual',
  );
  assert.notEqual(hashLegacy, hashCompactManual);
});

test('Chat selection survives clarification and overrides conflicting outline writes and patches until cleared', async () => {
  const service = new StudioService({
    agentRunner: async params => {
      let n = 0;
      const project = params.host.project;
      const first = project.messages.filter(m => m.role === 'user').length === 1;
      const tools = first ? [] : [
        {
          id: 'gen', name: 'write_outline', args: {
            projectName: '产品介绍', styleId: 'cobalt-white', playbookId: 'product-showcase', deliveryMode: 'live-talk',
            slides: [{ chapter: '入门', title: '连接工作区', layoutId: 'auto', pointsMarkdown: '- 登录控制台' }],
          },
        },
        {
          id: 'patch', name: 'patch_outline', args: {
            meta: { playbookId: 'business-plan', deliveryMode: 'live-talk', audience: '新同事' }, ops: [],
          },
        },
      ];
      return runStudioAgent({
        ...params, engine: 'builtin',
        turnRunner: async () => {
          const tool = tools[n++];
          return { text: tool ? '' : '收到', thinking: '', toolCalls: tool ? [tool] : [] };
        },
      });
    },
  });
  const created = await service.startFromHub({
    prompt: '产品介绍', playbookId: 'user-manual', styleId: 'cobalt-white', attachments: [],
  });
  assert.ok(created);
  await service.waitForIdle();
  const project = service.project!;
  assert.equal(project.title, '产品介绍');
  assert.equal(project.outline?.playbookPinned, true);
  assert.equal(project.outline?.playbookId, 'user-manual');
  assert.equal(project.outline?.deliveryMode, 'training');
  const { dynamicSuffix } = buildInitialUserContextParts({
    host: makeMockHost(project), mode: 'chat', userPrompt: '商业计划书',
    signal: new AbortController().signal, onTurnUpdate: () => {},
  });
  assert.match(dynamicSuffix, /必须保留 playbookId 为 user-manual/);
  await service.sendChat({ prompt: '按产品介绍的资料整理' });
  assert.equal(project.outline?.audience, '新同事');
  assert.equal(project.outline?.playbookId, 'user-manual');
  assert.equal(project.outline?.deliveryMode, 'training');
  assert.equal(project.outline?.playbookPinned, true);
  await service.sendChat({ prompt: '继续调整', playbookId: 'solution-pitch' });
  assert.equal(project.outline?.playbookId, 'solution-pitch');
  assert.equal(project.outline?.deliveryMode, 'live-talk');
  assert.equal(project.outline?.playbookPinned, true);
  const persistedPinned = await loadStudioProject(project.id);
  assert.equal(persistedPinned?.outline?.playbookId, 'solution-pitch');
  assert.equal(persistedPinned?.outline?.deliveryMode, 'live-talk');
  assert.equal(persistedPinned?.outline?.playbookPinned, true);
  await service.sendChat({ prompt: '根据资料自动判断', playbookId: null });
  assert.equal(project.outline?.playbookPinned, undefined);
  assert.equal(project.outline?.playbookId, 'business-plan');
  const length = project.messages.length;
  await assert.rejects(service.sendChat({ prompt: '重新生成', playbookId: 'deleted-id' }), /重新选择/);
  assert.equal(project.messages.length, length);
  assert.equal(project.outline?.playbookId, 'business-plan');
});

test('sendChat unpin clears empty outline metadata, preserves handout deliveryMode on default pin, rejects script channel without creating project, and respects post-gen pin guard', async () => {
  // 1. Unpinning when outline.slides is empty removes playbookPinned, playbookId, and deliveryMode
  const noopRunner = async (params: Parameters<typeof runStudioAgent>[0]) =>
    runStudioAgent({
      ...params,
      engine: 'builtin',
      turnRunner: async () => ({ text: '已收到', thinking: '', toolCalls: [] }),
    });
  const svc = new StudioService({ agentRunner: noopRunner });
  const created = await svc.startFromHub({
    prompt: '先聊聊大纲方向',
    playbookId: 'user-manual',
    styleId: 'cobalt-white',
    attachments: [],
  });
  assert.ok(created);
  await svc.waitForIdle();
  const project = svc.project!;
  assert.equal(project.outline?.slides.length, 0);
  assert.equal(project.outline?.playbookPinned, true);
  assert.equal(project.outline?.playbookId, 'user-manual');
  assert.equal(project.outline?.deliveryMode, 'training');

  await svc.sendChat({ prompt: '恢复自动选择体裁', playbookId: null });
  assert.equal(project.outline?.playbookPinned, undefined);
  assert.equal(project.outline?.playbookId, undefined);
  assert.equal(project.outline?.deliveryMode, undefined);
  const reloadedUnpinned = await loadStudioProject(project.id);
  assert.equal(reloadedUnpinned?.outline?.playbookPinned, undefined);
  assert.equal(reloadedUnpinned?.outline?.playbookId, undefined);
  assert.equal(reloadedUnpinned?.outline?.deliveryMode, undefined);

  // 2. Pinning default solution-pitch on an outline with omitted playbookId preserves deliveryMode: 'handout'
  project.outline!.deliveryMode = 'handout';
  await svc.sendChat({ prompt: '锁定解决方案体裁', playbookId: 'solution-pitch' });
  assert.equal(project.outline?.playbookId, 'solution-pitch');
  assert.equal(project.outline?.playbookPinned, true);
  assert.equal(project.outline?.deliveryMode, 'handout');

  // 3. Rejecting playbookId on script channel when this.project is null must not create an orphan project
  const freshSvc = new StudioService({ agentRunner: noopRunner });
  await assert.rejects(
    freshSvc.sendChat({ prompt: '调整讲稿', channel: 'script', playbookId: 'user-manual' }),
    /大纲或页面对话/,
  );
  assert.equal(freshSvc.project, null, 'rejected script-channel playbookId must not create a project');

  // 4. Post-generation patch_outline ignores conflicting meta.playbookId when pinned without tripping scope guard
  project.outline!.playbookId = 'user-manual';
  project.outline!.playbookPinned = true;
  project.outline!.deliveryMode = 'training';
  project.outline!.slides = [
    {
      id: 's-pin-1',
      chapter: '操作',
      title: '登录工作台',
      layoutId: 'auto',
      conclusion: '',
      pointsMarkdown: '1. 点击【登录】',
      visualBrief: '',
      speakerIntent: '',
      budgetSec: 45,
    },
  ];
  project.slides = [
    {
      id: 's-pin-1',
      layoutId: 'auto',
      chapter: '操作',
      title: '登录工作台',
      conclusion: '',
      status: 'done',
      sectionHtml: '<section><h1>登录工作台</h1></section>',
      budgetSec: 45,
    },
  ];
  let patchOutput: Record<string, unknown> | undefined;
  let calls = 0;
  await runStudioAgent({
    engine: 'builtin',
    host: makeMockHost(project),
    mode: 'chat',
    userPrompt: '修改一下第1页受众说明',
    activeSlideIndex: 0,
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
    turnRunner: async (_sys, msgs) => {
      if (calls === 0) {
        calls += 1;
        return {
          text: '',
          thinking: '',
          toolCalls: [
            {
              id: 'p1',
              name: 'patch_outline',
              args: { meta: { playbookId: 'business-plan', deliveryMode: 'live-talk', audience: '研发团队' }, ops: [] },
            },
          ],
        };
      }
      const lastTool = msgs.filter((m) => m.role === 'tool').at(-1);
      patchOutput = lastTool?.role === 'tool' ? lastTool.results[0]?.output : undefined;
      return { text: '已更新受众', thinking: '', toolCalls: [] };
    },
  });
  assert.equal(patchOutput?.ok, true, 'pinned deck must ignore conflicting meta.playbookId without scope-guard error');
  assert.equal(project.outline?.audience, '研发团队');
  assert.equal(project.outline?.playbookId, 'user-manual');
  assert.equal(project.outline?.deliveryMode, 'training');
  assert.equal(project.outline?.playbookPinned, true);
});

test('patch_outline and save_deck_playbook clear stale playbookPinned when pinned custom playbook was deleted', async () => {
  const tmpCustomRoot = mkdtempSync(path.join(tmpdir(), 'auro-stale-pin-pb-'));
  setCustomPlaybooksRoot(tmpCustomRoot);
  try {
    // 1. patch_outline overwriting a deleted pinned custom playbook must clear playbookPinned
    const project = makeEmptyProject({
      outline: {
        projectName: '旧体裁项目',
        playbookId: 'deleted-custom-pb',
        playbookPinned: true,
        deliveryMode: 'handout',
        audience: '',
        positioning: '',
        coreBase: '',
        boundaries: [],
        styleId: 'cobalt-white',
        brandName: 'Auro',
        talkSec: 600,
        qaSec: 0,
        slides: [
          {
            id: 's-1',
            chapter: '开篇',
            title: '产品总览',
            layoutId: 'auto',
            conclusion: '',
            pointsMarkdown: '- 核心特性',
            visualBrief: '',
            speakerIntent: '',
            budgetSec: 60,
          },
        ],
      },
    });
    let step = 0;
    await runStudioAgent({
      engine: 'builtin',
      host: makeMockHost(project),
      mode: 'chat',
      userPrompt: '改用产品介绍体裁',
      signal: new AbortController().signal,
      onTurnUpdate: () => {},
      turnRunner: async () =>
        step++ === 0
          ? {
              text: '',
              thinking: '',
              toolCalls: [
                { id: 'patch-stale', name: 'patch_outline', args: { meta: { playbookId: 'product-showcase' }, ops: [] } },
              ],
            }
          : { text: '已切换', thinking: '', toolCalls: [] },
    });
    assert.equal(project.outline?.playbookId, 'product-showcase');
    assert.equal(project.outline?.playbookPinned, undefined, 'patch_outline must not pin new playbook via stale flag');

    // 2. save_deck_playbook binding to a project with a deleted pinned custom playbook must also clear playbookPinned
    project.outline!.playbookId = 'deleted-custom-pb-2';
    project.outline!.playbookPinned = true;
    step = 0;
    let savePlaybookOut: Record<string, unknown> | undefined;
    await runStudioAgent({
      engine: 'builtin',
      host: makeMockHost(project),
      mode: 'chat',
      userPrompt: '保存一个新的自定义体裁并应用到当前大纲',
      signal: new AbortController().signal,
      onTurnUpdate: () => {},
      turnRunner: async (_sys, msgs) => {
        if (step++ === 0) {
          return {
            text: '',
            thinking: '',
            toolCalls: [
              {
                id: 'save-pb',
                name: 'save_deck_playbook',
                args: {
                  id: 'team-review-pb',
                  name: '团队评审体裁',
                  summary: '季度技术方案与架构评审',
                  defaultDeliveryMode: 'live-talk',
                  defaultChromeMode: 'standard',
                  playbookMd:
                    '## 团队评审体裁规范\n1. 每页开篇直接给出架构决策结论与核心量化指标，避免铺垫空话。\n2. 关键变更必须列明回滚边界、风险清单与责任人。',
                  bindToCurrentProject: true,
                },
              },
            ],
          };
        }
        const lastTool = msgs.filter((m) => m.role === 'tool').at(-1);
        savePlaybookOut = lastTool?.role === 'tool' ? lastTool.results[0]?.output : undefined;
        return { text: '已保存并绑定', thinking: '', toolCalls: [] };
      },
    });
    assert.equal(savePlaybookOut?.ok, true, 'save_deck_playbook tool call must succeed');
    assert.equal(savePlaybookOut?.boundTarget, 'deck-outline');
    assert.equal(project.outline?.playbookId, 'team-review-pb');
    assert.equal(project.outline?.playbookPinned, undefined, 'save_deck_playbook must clear stale playbookPinned');
  } finally {
    setCustomPlaybooksRoot(null);
    rmSync(tmpCustomRoot, { recursive: true, force: true });
  }
});

test('write_outline and patch_outline accept relaxed manual/product fields and persist playbook metadata', async () => {
  const project = makeEmptyProject();
  const host = makeMockHost(project);
  const ac = new AbortController();

  let turnCount = 0;
  const reply = await runStudioAgent({
    engine: 'builtin',
    host,
    mode: 'chat',
    userPrompt: '帮我做一份 Auro 新用户上手操作手册',
    signal: ac.signal,
    onTurnUpdate: () => {},
    turnRunner: async () => {
      turnCount += 1;
      if (turnCount === 1) {
        return {
          text: '',
          thinking: '',
          toolCalls: [
            {
              id: 'call-outline-1',
              name: 'write_outline',
              // Deliberately omit audience, positioning, coreBase, boundaries, talkSec, qaSec, conclusion, budgetSec
              args: {
                projectName: 'Auro 快速操作手册',
                brandName: 'Auro',
                styleId: 'cobalt-white',
                slides: [
                  {
                    chapter: '封面',
                    title: 'Auro 快速操作手册',
                    layoutId: 'cover',
                    pointsMarkdown: '- 桌面演示与提词助手上手指南',
                  },
                  {
                    chapter: '快速配置',
                    title: '步骤 1：填写模型服务密钥',
                    layoutId: 'auto',
                    archetype: 'ui-walkthrough',
                    chromeMode: 'compact',
                    pointsMarkdown: '1. 点击【设置】▸【模型服务】\n2. 粘贴 API Key 并点击【保存】',
                  },
                ],
              },
            },
          ],
        };
      }
      if (turnCount === 2) {
        return {
          text: '',
          thinking: '',
          toolCalls: [
            {
              id: 'call-patch-1',
              name: 'patch_outline',
              args: {
                meta: { deliveryMode: 'handout' },
                ops: [
                  {
                    op: 'insert',
                    slideNumber: 3,
                    slide: {
                      chapter: '排错指南',
                      title: '常见报错与排查方法',
                      layoutId: 'auto',
                      archetype: 'troubleshoot-faq',
                      chromeMode: 'no-conclusion',
                      pointsMarkdown: '- 现象：无法录音\n- 排查：开启系统麦克风与屏幕录制权限',
                    },
                  },
                ],
              },
            },
          ],
        };
      }
      return {
        text: '已按操作手册体裁为您整理好 3 页大纲。',
        thinking: '',
        toolCalls: [],
      };
    },
  });

  assert.match(reply.text, /操作手册/);
  assert.ok(project.outline);
  assert.equal(project.outline!.playbookId, 'user-manual');
  assert.equal(project.outline!.deliveryMode, 'handout');
  assert.equal(project.outline!.qaSec, 0);
  assert.deepEqual(project.outline!.boundaries, []);
  assert.equal(project.outline!.slides.length, 3);
  assert.equal(project.outline!.slides[1].archetype, 'ui-walkthrough');
  assert.equal(project.outline!.slides[1].chromeMode, 'compact');
  assert.equal(project.outline!.slides[1].conclusion, '');
  assert.equal(project.outline!.slides[2].archetype, 'troubleshoot-faq');
  assert.equal(project.outline!.slides[2].chromeMode, 'no-conclusion');
});

test('PR2: multi-persona script coach directives, guidance labels, and operational walkthrough quality checks adapt cleanly per Playbook', () => {
  // 1. Default solution-pitch + live-talk preserves legacy labels and empty coach addendum
  const solLabels = getPlaybookGuidanceLabels();
  assert.equal(solLabels.headlineLabel, '核心定调');
  assert.equal(solLabels.keyFactsLabel, '关键数字 / 口径');
  assert.equal(solLabels.keyFactsHudBadge, undefined);
  assert.equal(solLabels.verbatimModeLabel, '口播稿');
  assert.equal(buildPlaybookScriptCoachDirective('solution-pitch', 'live-talk'), '');
  assert.equal(buildPlaybookTrimHint('solution-pitch', 'live-talk'), '');

  // 2. Product showcase switches to evangelist labels and Demo/metric cues
  const prodLabels = getPlaybookGuidanceLabels('product-showcase', 'live-talk');
  assert.equal(prodLabels.headlineLabel, '亮点体感');
  assert.equal(prodLabels.flowLabel, '演绎节奏');
  assert.equal(prodLabels.keyFactsHudBadge, '演示 / 指标');
  assert.match(buildPlaybookScriptCoachDirective('product-showcase', 'live-talk'), /产品发布与路演布道师/);
  assert.match(buildPlaybookTrimHint('product-showcase', 'live-talk'), /产品介绍\/路演取舍准则/);

  // 2b. Business plan switches to founder fundraising coach labels and financial/Q&A defense cues
  const bpLabels = getPlaybookGuidanceLabels('business-plan', 'live-talk');
  assert.equal(bpLabels.coachRoleName, '融资路演与 BP 教练');
  assert.equal(bpLabels.headlineLabel, '核心投资亮点');
  assert.equal(bpLabels.flowLabel, '路演推进');
  assert.equal(bpLabels.keyFactsHudBadge, '口径 / 防守');
  assert.equal(bpLabels.verbatimModeLabel, '路演逐字稿');
  assert.match(buildPlaybookScriptCoachDirective('business-plan', 'live-talk'), /创始人融资路演与 BP 教练/);
  assert.match(buildPlaybookTrimHint('business-plan', 'live-talk'), /商业计划书\/融资路演取舍准则/);

  // 3. User manual + training switches to instructor labels and allows natural training wait/UI cues
  const trainLabels = getPlaybookGuidanceLabels('user-manual', 'training');
  assert.equal(trainLabels.headlineLabel, '本步目标');
  assert.equal(trainLabels.flowLabel, '带教口令');
  assert.equal(trainLabels.keyFactsHudBadge, '防坑 / 停顿');
  assert.equal(trainLabels.verbatimModeLabel, '带教口播');
  assert.match(buildPlaybookScriptCoachDirective('user-manual', 'training'), /实操培训带教讲师/);
  assert.match(buildPlaybookTrimHint('user-manual', 'training'), /实操手册\/培训取舍准则/);

  // 4. Handout mode switches to external-reader notes labels
  const handoutLabels = getPlaybookGuidanceLabels('user-manual', 'handout');
  assert.equal(handoutLabels.headlineLabel, '本页摘要');
  assert.equal(handoutLabels.keyFactsHudBadge, '注意事项');
  assert.equal(handoutLabels.verbatimModeLabel, '详细备注');
  assert.match(buildPlaybookScriptCoachDirective('user-manual', 'handout'), /外发自学文档与演讲者备注模式/);

  // 4b. New built-in playbooks: profiles, guidance labels, coach directives, trim hints, and qaSec defaults
  const workProfile = resolveEffectivePlaybookProfile('work-review');
  assert.equal(workProfile.playbookKey, 'work-review');
  assert.equal(workProfile.deliveryMode, 'live-talk');
  assert.equal(workProfile.defaultChromeMode, 'standard');
  assert.equal(workProfile.defaultQaSec, 300);
  assert.equal(getPlaybookGuidanceLabels('work-review').headlineLabel, '本页结论');
  assert.match(buildPlaybookScriptCoachDirective('work-review'), /内部业务汇报与经营复盘教练/);
  assert.match(buildPlaybookTrimHint('work-review'), /工作汇报\/经营复盘取舍准则/);

  const researchProfile = resolveEffectivePlaybookProfile('industry-research');
  assert.equal(researchProfile.playbookKey, 'industry-research');
  assert.equal(researchProfile.deliveryMode, 'handout');
  assert.equal(researchProfile.defaultChromeMode, 'standard');
  assert.equal(researchProfile.defaultQaSec, 0);
  assert.equal(getPlaybookGuidanceLabels('industry-research').headlineLabel, '本页摘要');
  const researchHandoutDirective = buildPlaybookScriptCoachDirective('industry-research');
  assert.match(researchHandoutDirective, /行业研究外发阅读版与分析备注撰稿/);
  assert.match(researchHandoutDirective, /统计时间窗口、样本量、权威数据出处/);
  assert.doesNotMatch(researchHandoutDirective, /操作参考手册|精确菜单\/按钮原文|常见报错处理/);
  assert.equal(getPlaybookGuidanceLabels('industry-research', 'live-talk').headlineLabel, '核心洞察');
  assert.match(buildPlaybookScriptCoachDirective('industry-research', 'live-talk'), /行业研究与咨询分析顾问/);
  assert.match(buildPlaybookTrimHint('industry-research'), /行业研究\/调研报告取舍准则/);

  const keynoteProfile = resolveEffectivePlaybookProfile('keynote-speech');
  assert.equal(keynoteProfile.playbookKey, 'keynote-speech');
  assert.equal(keynoteProfile.deliveryMode, 'live-talk');
  assert.equal(keynoteProfile.defaultChromeMode, 'no-conclusion');
  assert.equal(keynoteProfile.defaultQaSec, 0);
  assert.equal(keynoteProfile.copyPolicy.titleMaxChars, 12);
  assert.equal(getPlaybookGuidanceLabels('keynote-speech').headlineLabel, '核心命题');
  assert.match(buildPlaybookScriptCoachDirective('keynote-speech'), /大会主旨演讲与 Keynote 导演/);
  assert.match(buildPlaybookTrimHint('keynote-speech'), /主题演讲\/Keynote 取舍准则/);

  const techProfile = resolveEffectivePlaybookProfile('tech-review');
  assert.equal(techProfile.playbookKey, 'tech-review');
  assert.equal(techProfile.deliveryMode, 'live-talk');
  assert.equal(techProfile.defaultChromeMode, 'standard');
  assert.equal(techProfile.defaultQaSec, 600);
  assert.equal(getPlaybookGuidanceLabels('tech-review').headlineLabel, '核心决策');
  assert.match(buildPlaybookScriptCoachDirective('tech-review'), /技术架构与方案评审教练/);
  assert.match(buildPlaybookTrimHint('tech-review'), /技术方案评审\/故障复盘取舍准则/);

  assert.equal(getDefaultPlaybookQaSec('solution-pitch'), 600);
  assert.equal(getDefaultPlaybookQaSec('business-plan'), 600);
  assert.equal(getDefaultPlaybookQaSec('tech-review'), 600);
  assert.equal(getDefaultPlaybookQaSec('work-review'), 300);
  assert.equal(getDefaultPlaybookQaSec('product-showcase'), 0);
  assert.equal(getDefaultPlaybookQaSec('user-manual'), 0);
  assert.equal(getDefaultPlaybookQaSec('industry-research'), 0);
  assert.equal(getDefaultPlaybookQaSec('keynote-speech'), 0);
  assert.equal(getDefaultPlaybookQaSec('custom-unlisted'), 0);

  // 5. Studio & Prep script prompt builders keep staticPrefix byte-identical across slides/batches
  const manualOutline: StudioOutline = {
    projectName: 'Auro 实操带教手册',
    playbookId: 'user-manual',
    deliveryMode: 'training',
    brandName: 'Auro',
    audience: '新员工',
    positioning: '10 分钟配好环境',
    coreBase: '',
    boundaries: [],
    styleId: 'cobalt-white',
    talkSec: 300,
    qaSec: 0,
    slides: [
      {
        id: 'm1',
        chapter: '配置',
        title: '步骤 1：打开模型设置',
        layoutId: 'auto',
        conclusion: '',
        pointsMarkdown: '1. 点击【设置】▸【模型服务】',
        visualBrief: '设置截图',
        speakerIntent: '停 5 秒确认大家打开面板',
        budgetSec: 60,
      },
      {
        id: 'm2',
        chapter: '配置',
        title: '步骤 2：验证连通性',
        layoutId: 'auto',
        conclusion: '',
        pointsMarkdown: '1. 点击【测试连接】看绿标',
        visualBrief: '连通绿标截图',
        speakerIntent: '代理端口最容易填错',
        budgetSec: 60,
      },
    ],
  };
  const studioSlides: StudioSlide[] = manualOutline.slides.map((s) => ({
    id: s.id,
    layoutId: s.layoutId,
    chapter: s.chapter,
    title: s.title,
    conclusion: s.conclusion,
    status: 'done',
    sectionHtml: `<section><h1>${s.title}</h1><p>${s.pointsMarkdown}</p></section>`,
    budgetSec: s.budgetSec,
  }));
  const brief: DeckBrief = { background: '内部培训', notes: '', files: [] };

  const sb1 = buildDeckScriptsPromptParts({ outline: manualOutline, slides: studioSlides, targetIndices: [0], brief });
  const sb2 = buildDeckScriptsPromptParts({ outline: manualOutline, slides: studioSlides, targetIndices: [1], brief });
  assert.equal(sb1.staticPrefix, sb2.staticPrefix);
  assert.match(sb1.staticPrefix, /实操培训带教讲师/);

  const rw1 = buildSlideCardsRewritePromptParts({
    outline: manualOutline,
    slideIndex: 0,
    totalSlides: 2,
    slideTitle: studioSlides[0].title,
    sectionHtml: studioSlides[0].sectionHtml,
    budgetSec: 60,
    action: 'align',
    brief,
  });
  const rw2 = buildSlideCardsRewritePromptParts({
    outline: manualOutline,
    slideIndex: 1,
    totalSlides: 2,
    slideTitle: studioSlides[1].title,
    sectionHtml: studioSlides[1].sectionHtml,
    budgetSec: 60,
    action: 'shorten',
    brief,
  });
  assert.equal(rw1.staticPrefix, rw2.staticPrefix);
  assert.match(rw1.staticPrefix, /实操培训带教讲师/);

  const prepDeck: Deck = {
    id: 'deck-manual-1',
    name: 'Auro 实操带教手册.pdf',
    sourcePath: '/tmp/manual.pdf',
    model: 'gemini-2.5-pro',
    updatedAt: '2026-12-26T10:00:00.000Z',
    playbookId: 'user-manual',
    deliveryMode: 'training',
    slides: [
      { index: 1, hidden: false, title: '步骤 1', text: '点击设置', notes: '', status: 'pending' },
      { index: 2, hidden: false, title: '步骤 2', text: '测试连接', notes: '', status: 'pending' },
    ],
  };
  const cp1 = buildCardPromptParts(prepDeck, prepDeck.slides[0], '', { sec: 45, chars: 180 }, 'none');
  const cp2 = buildCardPromptParts(prepDeck, prepDeck.slides[1], '', { sec: 60, chars: 240 }, 'none');
  assert.equal(cp1.staticPrefix, cp2.staticPrefix);
  assert.match(cp1.staticPrefix, /实操培训带教讲师/);

  const coh = buildDeckCohesivePromptParts({
    deck: prepDeck,
    targetSlides: prepDeck.slides,
    part: 'cards',
    getTarget: () => ({ sec: 45, chars: 180 }),
  });
  assert.match(coh.staticPrefix, /实操培训带教讲师/);

  // 6. Operational training script quality check allows "等待 5 秒" on non-media manual slide, but still catches stage brackets
  const cardsMap = new Map<number, SlideCards>([
    [
      0,
      {
        guidance: { headline: '打开设置面板', flow: ['点右上角设置'], keyFacts: ['右上角齿轮'], transition: '接着填密钥' },
        verbatim: { script: '大家点右上角【设置】打开面板，我等待 5 秒确认大家都跟上了。' },
      },
    ],
    [
      1,
      {
        guidance: { headline: '验证连通性', flow: ['点测试连接'], keyFacts: ['看绿标'], transition: '完成配置' },
        verbatim: { script: '（指左侧）现在点击测试连接按钮。' },
      },
    ],
  ]);
  const solIssues = detectScriptQualityIssues(studioSlides, cardsMap, [0], [], {
    playbookId: 'solution-pitch',
    deliveryMode: 'live-talk',
  });
  assert.equal(solIssues.length, 1, 'solution-pitch should flag fake UI waiting phrasing on non-media slide');

  const manualIssues = detectScriptQualityIssues(studioSlides, cardsMap, [0, 1], [], {
    playbookId: 'user-manual',
    deliveryMode: 'training',
  });
  assert.equal(manualIssues.length, 1, 'user-manual should allow 等待 5 秒 on slide 1 and only flag stage bracket on slide 2');
  assert.equal(manualIssues[0].slideNumber, 2);
});

test('PR2: PPTX Speaker Notes export and Prep preview deck propagate Playbook & handout structured notes into OOXML', async () => {
  const sampleCards: SlideCards = {
    guidance: {
      headline: '配置 API Key 并验证连通性',
      flow: ['打开设置面板', '填入网关与密钥', '点击测试连接'],
      keyFacts: ['右上角齿轮入口', '切勿带首尾空格', '停 5 秒等绿标'],
      transition: '配通后进入新建文稿',
    },
    verbatim: {
      script: '请打开 **设置** 面板 / 粘贴密钥并点击测试连接，服务地址支持 https://api.example.com/v1 兼容网关。',
    },
  };

  // 1. Legacy 1-arg call remains 100% unchanged
  const legacyNotes = formatCardsAsSpeakerNotes(sampleCards);
  assert.match(legacyNotes, /【核心定调】配置 API Key 并验证连通性/);
  assert.match(legacyNotes, /【讲演脉络】打开设置面板 → 填入网关与密钥 → 点击测试连接/);
  assert.match(legacyNotes, /【关键锚点】右上角齿轮入口 ｜ 切勿带首尾空格 ｜ 停 5 秒等绿标/);
  assert.match(legacyNotes, /https:\/\/api\.example\.com\/v1/);

  // 2. Training manual headers
  const trainingNotes = formatCardsAsSpeakerNotes(sampleCards, {
    playbookId: 'user-manual',
    deliveryMode: 'training',
  });
  assert.match(trainingNotes, /【本步目标】配置 API Key 并验证连通性/);
  assert.match(trainingNotes, /【操作口令】打开设置面板 → 填入网关与密钥 → 点击测试连接/);
  assert.match(trainingNotes, /【带教防坑与停顿】右上角齿轮入口/);

  // 3. Handout mode structured reader notes + unscripted fallback from outline speakerIntent
  const handoutNotes = formatCardsAsSpeakerNotes(sampleCards, {
    playbookId: 'user-manual',
    deliveryMode: 'handout',
  });
  assert.match(handoutNotes, /【本页摘要】配置 API Key 并验证连通性/);
  assert.match(handoutNotes, /【核心步骤与要点】\n1\. 打开设置面板\n2\. 填入网关与密钥/);
  assert.match(handoutNotes, /【前置与注意事项】\n• 右上角齿轮入口\n• 切勿带首尾空格/);

  const unscriptedHandoutNotes = formatCardsAsSpeakerNotes(undefined, {
    playbookId: 'user-manual',
    deliveryMode: 'handout',
    conclusion: '首次启动需先配置密钥',
    speakerIntent: '若在内网环境，需提前开通 443 出站白名单。',
  });
  assert.match(unscriptedHandoutNotes, /【本页摘要】首次启动需先配置密钥/);
  assert.match(unscriptedHandoutNotes, /【补充说明】若在内网环境，需提前开通 443 出站白名单。/);

  // 4. assembleDeckForPptx + buildPptxBuffer writes handout notes into ppt/notesSlides/notesSlide1.xml
  const assembled = assembleDeckForPptx(
    {
      slides: [{ slideId: 's-handout-1', bg: '#FFFFFF', label: '01 配置', items: [] }],
      patches: [],
      warnings: [],
      notes: {},
    },
    new Map(),
    {
      title: 'Auro 操作手册',
      playbookId: 'user-manual',
      deliveryMode: 'handout',
      slidesMeta: [{ id: 's-handout-1', skip: false, cards: sampleCards, conclusion: '' }],
      outlineSlides: [{ id: 's-handout-1', speakerIntent: '内网白名单提醒', conclusion: '' }],
    },
  );
  const pptxBuf = buildPptxBuffer(assembled.deck);
  const zip = await JSZip.loadAsync(pptxBuf);
  const notesXml = await zip.file('ppt/notesSlides/notesSlide1.xml')?.async('string');
  assert.ok(notesXml, 'PPTX should embed notesSlide1.xml');
  assert.match(notesXml!, /本页摘要/);
  assert.match(notesXml!, /前置与注意事项/);

  // 5. StudioService.buildPreviewDeck propagates playbookId, deliveryMode, and speakerIntent notes to Prep Deck
  const svc = new StudioService();
  const project = makeEmptyProject({
    outline: {
      projectName: 'Auro 手册',
      playbookId: 'user-manual',
      deliveryMode: 'training',
      brandName: 'Auro',
      audience: '新员工',
      positioning: '快速上手',
      coreBase: '',
      boundaries: [],
      styleId: 'cobalt-white',
      talkSec: 300,
      qaSec: 0,
      slides: [
        {
          id: 's1',
          chapter: '配置',
          title: '步骤 1',
          layoutId: 'auto',
          conclusion: '',
          pointsMarkdown: '1. 打开设置',
          visualBrief: '',
          speakerIntent: '提醒学员看右上角齿轮图标',
          budgetSec: 60,
        },
      ],
    },
    slides: [
      {
        id: 's1',
        layoutId: 'auto',
        chapter: '配置',
        title: '步骤 1',
        conclusion: '',
        status: 'done',
        sectionHtml: '<section><h1>步骤 1</h1><p>1. 打开设置</p></section>',
        budgetSec: 60,
      },
    ],
  });
  const previewDeck = svc.buildPreviewDeck(project);
  assert.ok(previewDeck);
  assert.equal(previewDeck!.playbookId, 'user-manual');
  assert.equal(previewDeck!.deliveryMode, 'training');
  assert.equal(previewDeck!.studio?.playbookId, 'user-manual');
  assert.equal(previewDeck!.studio?.deliveryMode, 'training');
  assert.match(previewDeck!.slides[0].notes, /提醒学员看右上角齿轮图标/);
});

test('write_outline applies per-playbook qaSec and deliveryMode defaults for all 4 new built-in playbooks', async () => {
  setCustomPlaybooksRoot(null);
  const cases: Array<{
    playbookId: 'work-review' | 'industry-research' | 'keynote-speech' | 'tech-review';
    expectedQaSec: number;
    expectedDeliveryMode: 'live-talk' | 'handout';
  }> = [
    { playbookId: 'work-review', expectedQaSec: 300, expectedDeliveryMode: 'live-talk' },
    { playbookId: 'industry-research', expectedQaSec: 0, expectedDeliveryMode: 'handout' },
    { playbookId: 'keynote-speech', expectedQaSec: 0, expectedDeliveryMode: 'live-talk' },
    { playbookId: 'tech-review', expectedQaSec: 600, expectedDeliveryMode: 'live-talk' },
  ];

  for (const tc of cases) {
    const project = makeEmptyProject({ id: `proj-qa-${tc.playbookId}` });
    let step = 0;
    await runStudioAgent({
      engine: 'builtin',
      host: makeMockHost(project),
      mode: 'chat',
      userPrompt: '生成大纲',
      signal: new AbortController().signal,
      onTurnUpdate: () => {},
      turnRunner: async () =>
        step++ === 0
          ? {
              text: '',
              thinking: '',
              toolCalls: [
                {
                  id: `w-${tc.playbookId}`,
                  name: 'write_outline',
                  args: {
                    projectName: '测试文稿',
                    brandName: 'Auro',
                    playbookId: tc.playbookId,
                    styleId: 'cobalt-white',
                    slides: [
                      {
                        chapter: '核心',
                        title: '第一页标题',
                        layoutId: 'auto',
                        pointsMarkdown: '- 核心要点说明',
                      },
                    ],
                  },
                },
              ],
            }
          : { text: '大纲完成', thinking: '', toolCalls: [] },
    });
    assert.equal(project.outline?.playbookId, tc.playbookId);
    assert.equal(project.outline?.qaSec, tc.expectedQaSec, `qaSec mismatch for ${tc.playbookId}`);
    assert.equal(
      project.outline?.deliveryMode ?? 'live-talk',
      tc.expectedDeliveryMode,
      `deliveryMode mismatch for ${tc.playbookId}`,
    );
  }
});
