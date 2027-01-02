import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { AgentMessage, AgentTurnResult } from './llm-agent';
import {
  AUTO_LAYOUT_ID,
  buildGeneratingSlideSection,
  buildStandardPageShell,
  checkSampleResidue,
  extractLayoutSection,
  extractSlidePlainText,
  getTagAttr,
  isAutoLayout,
  reconcileDeckChrome,
} from './ppt-styles';
import { buildInitialUserContextParts, runStudioAgent, StudioAgentHost } from './studio-agent';
import { StudioService } from './studio-service';
import { writeDeckHtmlFromProject } from './studio-store';
import type {
  DeckCheckReport,
  PptStyleId,
  StudioProgress,
  StudioProject,
  StudioSlide,
} from './types';

let tmpRoot = '';

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'studio-content-deck-test-'));
  process.env.STUDIO_TEST_ROOT = tmpRoot;
});

after(async () => {
  delete process.env.STUDIO_TEST_ROOT;
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
});

function createBaseProject(id: string): StudioProject {
  return {
    id,
    title: '政务数据治理二十页方案',
    phase: 'intake',
    createdAt: '2026-11-15T08:00:00.000Z',
    updatedAt: '2026-11-15T08:00:00.000Z',
    deckVersion: 0,
    brief: {
      background: '面向省级大数据局领导汇报，强调安全可控与分阶段见效',
      notes: '',
      files: [],
    },
    slides: [],
    messages: [],
    revisions: {},
  };
}

function buildTwentyPageMarkdownOutline(): string {
  const blocks: string[] = ['# 省级政务数据要素流通与安全治理平台解决方案（20页完整大纲）\n'];
  for (let i = 1; i <= 20; i++) {
    const pad = String(i).padStart(2, '0');
    blocks.push(
      [
        `## 第${i}页（P${pad}）：专项能力模块与治理闭环节点 #${pad}`,
        `- 所属章节：第 ${Math.ceil(i / 4)} 篇章`,
        `- 核心判断：通过第 ${i} 层级受控机制打通跨部门数据供需壁垒，实现可计量可追溯的数据服务交付。`,
        `- 关键要点 A：建立统一的政务目录元数据血缘图谱，覆盖省市县三级 ${i * 12} 类业务专网场景。`,
        `- 关键要点 B：嵌入事前合规校验、事中动态脱敏与事后全链路国密签名审计留痕（标识锚点 P${pad}-ANCHOR）。`,
        `- 关键要点 C：分阶段对接既有政务云底座与交换总线，不推倒重来、不改动委办局存量核心库表结构。`,
        `- 口播补充口径：重点向分管领导说明第 ${i} 页机制在试点地市三个月内即可完成联调上线并沉淀标准规范。`,
      ].join('\n'),
    );
  }
  return blocks.join('\n\n');
}

function createMockHost(
  project: StudioProject,
  opts?: {
    onReloadSnapshot?: (slides: StudioSlide[]) => void;
    onSingleSync?: (slideIndex: number, slide: StudioSlide) => void;
  },
) {
  const focusedSlides: number[] = [];
  const progressEvents: (StudioProgress | null)[] = [];
  let stateEmitCount = 0;

  const cleanReport: DeckCheckReport = {
    checkedAt: new Date().toISOString(),
    total: 0,
    ok: true,
    problems: [],
    residue: [],
    warnings: [],
  };

  const host: StudioAgentHost = {
    get project() {
      return project;
    },
    async saveProject() {},
    async writeDeckAndSyncCanvas(mode, slideIndex) {
      await writeDeckHtmlFromProject(project);
      if (mode === 'reload') {
        opts?.onReloadSnapshot?.(JSON.parse(JSON.stringify(project.slides)));
      } else if (mode === 'single' && typeof slideIndex === 'number' && project.slides[slideIndex]) {
        opts?.onSingleSync?.(slideIndex, JSON.parse(JSON.stringify(project.slides[slideIndex])));
      }
    },
    pushRevision(slide, reason) {
      const list = project.revisions[slide.id] ?? [];
      list.push({
        revId: `rev-${list.length + 1}`,
        createdAt: new Date().toISOString(),
        reason,
        layoutId: slide.layoutId,
        sectionHtml: slide.sectionHtml,
        cards: slide.cards ? JSON.parse(JSON.stringify(slide.cards)) : undefined,
      });
      project.revisions[slide.id] = list;
    },
    focusSlide(slideIndex) {
      focusedSlides.push(slideIndex);
    },
    setProgress(progress) {
      progressEvents.push(progress ? { ...progress } : null);
    },
    async emitStateChanged() {
      stateEmitCount += 1;
    },
    async inspectDeck() {
      return {
        report: { ...cleanReport, total: project.slides.filter((s) => !s.skip).length },
        slotSizes: {},
      };
    },
    async captureSlideScreenshot() {
      return { slideLabel: '01 测试', width: 1920, height: 1080, mimeType: 'image/jpeg', base64Jpeg: '' };
    },
    async generateSlotImages() {
      return { generated: 0, skippedUser: 0 };
    },
    async generateSingleSlideFromSpec({ outline, slideIndex, slideSpec }) {
      // Simulate realistic sequential completion timing even with concurrency=2
      await new Promise((r) => setTimeout(r, 8 + slideIndex * 6));
      const pad = String(slideIndex + 1).padStart(2, '0');
      const shell = buildStandardPageShell(outline.styleId, slideIndex, outline.slides.length, {
        brandName: outline.brandName,
        projectName: outline.projectName,
        chapter: slideSpec.chapter,
        title: slideSpec.title,
        conclusion: slideSpec.conclusion,
        layoutId: slideSpec.layoutId,
      });
      const sectionHtml = shell.replace(
        '<!-- CONTENT_AREA -->',
        `<div style="display:grid;grid-template-columns:repeat(3,1fr);gap:24px"><div style="padding:24px;background:#fff">P${pad} 真实渲染卡片：${slideSpec.title}</div></div>`,
      );
      return {
        sectionHtml,
        cards: {
          guidance: {
            headline: slideSpec.conclusion || slideSpec.title,
            flow: ['痛点切入', '机制拆解', '价值收束'],
            keyFacts: [`第${slideIndex + 1}页核心指标`],
            transition: '下面看下一页具体落地路径。',
          },
          verbatim: {
            script: `各位领导，这一页我们聚焦 **${slideSpec.title}** / 展开说明。`,
            forSec: slideSpec.budgetSec || 60,
            forChars: 180,
          },
        },
      };
    },
  };

  return {
    host,
    focusedSlides,
    progressEvents,
    getStateEmitCount: () => stateEmitCount,
  };
}

test('buildGeneratingSlideSection & buildStandardPageShell across all 8 built-in styles have zero sample residue and reconcile cleanly', () => {
  assert.equal(AUTO_LAYOUT_ID, 'auto');
  assert.equal(isAutoLayout(undefined), true);
  assert.equal(isAutoLayout(''), true);
  assert.equal(isAutoLayout('auto'), true);
  assert.equal(isAutoLayout('custom'), true);
  assert.equal(isAutoLayout('cover'), false);

  const styles: PptStyleId[] = [
    'cobalt-white',
    'obsidian-editorial',
    'teal-paper',
    'ink-grid',
    'violet-pioneer',
    'vitality-green',
    'soft-glow-editorial',
    'cobalt-risograph',
  ];

  for (const styleId of styles) {
    const genSec = buildGeneratingSlideSection(
      styleId,
      4,
      20,
      {
        chapter: '数据安全体系',
        title: '四级分类分级与全链路国密脱敏机制',
        layoutId: 'auto',
        conclusion: '事前审批、事中脱敏、事后留痕，数据可用不可见',
        pointsMarkdown: '- 自动识别敏感字段并打标\n- 动态脱敏引擎毫秒级拦截\n- 国密签名防篡改审计账本',
      },
      {
        brandName: '晨光教学实验室',
        projectName: '省级数据要素流通平台',
      },
    );

    assert.match(genSec, /^<section\b[\s\S]*<\/section>$/);
    assert.equal(getTagAttr(genSec, 'section', 'data-studio-generating'), '1');
    assert.equal(getTagAttr(genSec, 'section', 'data-layout'), 'auto');
    assert.match(getTagAttr(genSec, 'section', 'data-label'), /^05 四级分类分级与全链路国密脱敏机制/);
    assert.match(genSec, /data-aura-orb="1"/);
    assert.match(genSec, /data-aura-shimmer="1"/);
    assert.equal(extractSlidePlainText(genSec).text, '');
    assert.doesNotMatch(genSec, /智能运营平台|品牌名称|BRAND NAME/i);

    const shellSec = buildStandardPageShell(styleId, 5, 20, {
      brandName: '晨光教学实验室',
      projectName: '省级数据要素流通平台',
      chapter: '总体架构',
      title: '云网数安一体化四层总体技术架构',
      conclusion: '分阶段叠加既有底座',
    });
    assert.match(shellSec, /^<section\b[\s\S]*<\/section>$/);
    assert.equal(getTagAttr(shellSec, 'section', 'data-layout'), 'auto');
    assert.match(shellSec, /<!-- CONTENT_AREA -->/);
    assert.doesNotMatch(shellSec, /智能运营平台|品牌名称|BRAND NAME/i);

    const autoExtracted = extractLayoutSection(styleId, 'auto', { label: '07 跨委办局供需撮合流程' });
    assert.equal(getTagAttr(autoExtracted, 'section', 'data-layout'), 'auto');
    assert.equal(getTagAttr(autoExtracted, 'section', 'data-label'), '07 跨委办局供需撮合流程');
    assert.doesNotMatch(autoExtracted, /智能运营平台|品牌名称|BRAND NAME/i);

    const slideTexts = [genSec, shellSec, autoExtracted].map((sec, idx) => {
      const plain = extractSlidePlainText(sec);
      return {
        slide: idx + 1,
        label: getTagAttr(sec, 'section', 'data-label') || `P0${idx + 1}`,
        texts: [plain.title, ...plain.text.split(/\n+/)].filter(Boolean),
      };
    });
    const residue = checkSampleResidue(
      slideTexts,
      '省级数据要素流通平台',
      `<deck-stage>${genSec}${shellSec}${autoExtracted}</deck-stage>`,
    );
    assert.deepEqual(residue.fatal, [], `Expected 0 fatal sample residue in ${styleId}`);

    // Reconcile deck chrome updates labels and page numbers cleanly
    const reconciled = reconcileDeckChrome([genSec, shellSec], styleId, {
      brandName: '新品牌署名',
      projectName: '新方案标题',
    });
    assert.equal(reconciled.length, 2);
    assert.match(getTagAttr(reconciled[0], 'section', 'data-label'), /^01 /);
    assert.match(reconciled[1], /(?:>02<|02 \/ 02)/);
    assert.match(reconciled[1], /新品牌署名/);
    assert.match(reconciled[1], /新方案标题/);
  }
});

test('20-page outline (~9.3k chars) is inlined in full in buildInitialUserContextParts and preserved 1:1 with auto layouts in write_outline', async () => {
  const project = createBaseProject('contentdeck20');
  const mdText = buildTwentyPageMarkdownOutline();
  assert.ok(mdText.length >= 4500 && mdText.length <= 36_000, `Outline length=${mdText.length}`);

  // Pad to ~9,300 chars like the user's real 20-page outline .md
  const paddedMd =
    mdText +
    '\n\n## 附录补充业务口径说明\n' +
    '政务数据授权运营全周期安全审计细则与跨层级目录同步技术规范。'.repeat(140) +
    '\n【文档末尾完整性锚点：P20-TAIL-COMPLETE-9300】';
  assert.ok(paddedMd.length >= 9000 && paddedMd.length <= 12_000, `Padded length=${paddedMd.length}`);

  project.brief.files.push({
    name: '省级政务数据治理20页大纲.md',
    chars: paddedMd.length,
    text: paddedMd,
  });

  const { host } = createMockHost(project);
  const initialCtxParts = buildInitialUserContextParts({
    host,
    mode: 'chat',
    userPrompt: '制作这个解决方案PPT',
    preferredStyleId: 'obsidian-editorial',
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
  });
  const initialCtx = `${initialCtxParts.staticPrefix}\n\n${initialCtxParts.dynamicSuffix}`;

  assert.match(initialCtx, /### 已挂载参考文档全文/);
  assert.match(initialCtx, /P01-ANCHOR/);
  assert.match(initialCtx, /P20-ANCHOR/);
  assert.match(initialCtx, /P20-TAIL-COMPLETE-9300/);

  const twentySlidesInput = Array.from({ length: 20 }, (_, i) => ({
    chapter: i === 0 ? '封面' : i === 19 ? '结语' : `第${Math.ceil(i / 4)}章`,
    title: `第 ${i + 1} 页核心治理结论标题`,
    layoutId: i === 0 ? 'cover' : i === 19 ? 'closing' : 'auto',
    conclusion: `第 ${i + 1} 页一句话核心价值结论`,
    pointsMarkdown: `- 要点一（P${i + 1}）\n- 要点二（P${i + 1}）\n- 要点三（P${i + 1}）\n- 要点四（P${i + 1}）`,
    budgetSec: 60,
  }));

  let turnIdx = 0;
  let outlineToolOutput: Record<string, unknown> | undefined;
  let templateToolOutput: Record<string, unknown> | undefined;

  const turnRunner = async (
    _sys: string,
    msgs: AgentMessage[],
  ): Promise<AgentTurnResult> => {
    turnIdx += 1;
    if (turnIdx === 1) {
      return {
        text: '',
        thinking: '先按用户提供的 20 页大纲 1:1 写入结构化大纲，不压缩页数。',
        toolCalls: [
          {
            id: 'c-tpl',
            name: 'get_layout_template',
            args: { styleId: 'obsidian-editorial', layoutIds: ['auto'] },
          },
          {
            id: 'c-outline',
            name: 'write_outline',
            args: {
              projectName: '省级政务数据要素流通平台',
              brandName: '数政科技',
              audience: '省大数据局领导班子',
              positioning: '分阶段叠加存量政务云的数据要素受控流通层',
              coreBase: '元数据血缘图谱 + 国密全链路审计',
              boundaries: ['数据可用不可见', '人工审批后授权开放'],
              styleId: 'obsidian-editorial',
              talkSec: 1200,
              qaSec: 600,
              slides: twentySlidesInput,
            },
          },
        ],
      };
    }
    const lastToolMsg = msgs[msgs.length - 1];
    if (lastToolMsg?.role === 'tool') {
      templateToolOutput = lastToolMsg.results.find((r) => r.name === 'get_layout_template')?.output as Record<
        string,
        unknown
      >;
      outlineToolOutput = lastToolMsg.results.find((r) => r.name === 'write_outline')?.output as Record<
        string,
        unknown
      >;
    }
    return {
      text: '已完整保留全部 20 页结构。',
      thinking: '',
      toolCalls: [],
    };
  };

  await runStudioAgent({
    host,
    mode: 'chat',
    userPrompt: '先帮我梳理确认这 20 页大纲',
    preferredStyleId: 'obsidian-editorial',
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
    turnRunner,
  });

  assert.equal(project.outline?.slides.length, 20);
  assert.equal(outlineToolOutput?.slideCount, 20);
  assert.equal(outlineToolOutput?.autoCorrectedLayouts, undefined);
  assert.equal(project.outline?.slides[0].layoutId, 'cover');
  assert.equal(project.outline?.slides[19].layoutId, 'closing');
  for (let i = 1; i <= 18; i++) {
    assert.equal(project.outline?.slides[i].layoutId, 'auto', `Slide ${i + 1} should remain 'auto'`);
  }

  const autoTpl = (templateToolOutput?.templates as Record<string, { valid: boolean; sectionHtml?: string }>)?.auto;
  assert.equal(autoTpl?.valid, true);
  assert.ok(autoTpl?.sectionHtml?.includes('<!-- CONTENT_AREA -->'));
  assert.ok(!autoTpl?.sectionHtml?.includes('智能运营平台'));

  // Style migration via StudioService.applyTweaks keeps 'auto' intact
  const svc = new StudioService();
  svc.project = project;
  await svc.applyTweaks({ styleId: 'teal-paper' });
  assert.equal(project.outline?.styleId, 'teal-paper');
  assert.equal(project.outline?.slides.length, 20);
  assert.equal(project.outline?.slides[0].layoutId, 'cover');
  assert.equal(project.outline?.slides[10].layoutId, 'auto');
  assert.equal(project.outline?.slides[19].layoutId, 'closing');
});

test('generate_slides_batch seeds blueprint sections, streams focusSlide(idx) page-by-page, and resets focus to 0 on deck-ready', async () => {
  const project = createBaseProject('streamdeck04');
  let seededSnapshot: StudioSlide[] = [];
  const syncedOrder: number[] = [];

  const { host, focusedSlides, progressEvents, getStateEmitCount } = createMockHost(project, {
    onReloadSnapshot(slides) {
      seededSnapshot = slides;
    },
    onSingleSync(slideIndex) {
      syncedOrder.push(slideIndex);
    },
  });

  let turnIdx = 0;
  const turnRunner = async (): Promise<AgentTurnResult> => {
    turnIdx += 1;
    if (turnIdx === 1) {
      return {
        text: '',
        thinking: '用户要求制作这个解决方案PPT，端到端写入大纲并逐页生成幻灯片。',
        toolCalls: [
          {
            id: 'c-write-outline',
            name: 'write_outline',
            args: {
              projectName: '城市一网统管建设方案',
              brandName: '西湾书屋',
              audience: '市大数据局',
              positioning: '事件感知到协同处置闭环',
              coreBase: '多源事件中枢',
              boundaries: ['人工签发督办单'],
              styleId: 'navy-red-paper',
              talkSec: 600,
              qaSec: 300,
              slides: [
                {
                  chapter: '封面',
                  title: '城市一网统管建设汇报',
                  layoutId: 'cover',
                  conclusion: '一屏观全域、一网管全城',
                  pointsMarkdown: '- 汇报团队：西湾书屋',
                  budgetSec: 30,
                },
                {
                  chapter: '痛点评估',
                  title: '跨部门协同面临四大核心梗阻',
                  layoutId: 'auto',
                  conclusion: '需建立统一分拨与闭环督办机制',
                  pointsMarkdown: '- 多头上报重复派单\n- 权责边界模糊\n- 处置超期缺预警\n- 复盘缺量化抓手',
                  budgetSec: 60,
                },
                {
                  chapter: '总体架构',
                  title: '四层解耦的非侵入式总体架构',
                  layoutId: 'auto',
                  conclusion: '复用既有委办局系统，三个月快速见效',
                  pointsMarkdown: '- 物联与网格接入层\n- 智能分拨中枢层\n- 协同联动应用层\n- 安全与审计保障层',
                  budgetSec: 75,
                },
                {
                  chapter: '结语',
                  title: '分阶段稳步推进城市治理现代化',
                  layoutId: 'closing',
                  conclusion: '首月试点跑通，季度全域推广',
                  pointsMarkdown: '- 敬请各位领导批评指正',
                  budgetSec: 30,
                },
              ],
            },
          },
          {
            id: 'c-gen-batch',
            name: 'generate_slides_batch',
            args: {},
          },
        ],
      };
    }
    if (turnIdx === 2) {
      return {
        text: '',
        thinking: '执行 1920×1080 真实版面质检。',
        toolCalls: [{ id: 'c-check', name: 'check_deck_layout', args: {} }],
      };
    }
    return {
      text: '已按大纲逐页生成全部 4 页幻灯片并通过 1920×1080 版面自检。',
      thinking: '',
      toolCalls: [],
    };
  };

  const reply = await runStudioAgent({
    host,
    mode: 'chat',
    userPrompt: '制作这个解决方案PPT',
    preferredStyleId: 'navy-red-paper',
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
    turnRunner,
  });

  assert.equal(reply.kind, 'deck-ready');
  assert.equal(project.phase, 'ready');
  assert.equal(project.slides.length, 4);

  // 1. Verify initial seeded blueprint slides had data-studio-generating="1" and 0 sample residue
  assert.equal(seededSnapshot.length, 4);
  for (const s of seededSnapshot) {
    assert.equal(s.status, 'generating');
    assert.equal(getTagAttr(s.sectionHtml, 'section', 'data-studio-generating'), '1');
    assert.doesNotMatch(s.sectionHtml, /智能运营平台|品牌名称|BRAND NAME/i);
  }
  const seedResidue = checkSampleResidue(
    seededSnapshot.map((s, idx) => {
      const plain = extractSlidePlainText(s.sectionHtml);
      return {
        slide: idx + 1,
        label: getTagAttr(s.sectionHtml, 'section', 'data-label') || s.title,
        texts: [plain.title, ...plain.text.split(/\n+/)].filter(Boolean),
      };
    }),
    '城市一网统管建设方案',
    `<deck-stage>${seededSnapshot.map((s) => s.sectionHtml).join('\n')}</deck-stage>`,
  );
  assert.deepEqual(seedResidue.fatal, []);

  // 2. Verify slides completed in order 0 -> 1 -> 2 -> 3, focused progressively, and reset to 0 on deck-ready!
  assert.deepEqual(syncedOrder, [0, 1, 2, 3]);
  // Initial seed focusSlide(0), then slides 0, 1, 2, 3 as each finishes, then final focusSlide(0) on deck-ready
  assert.deepEqual(focusedSlides, [0, 0, 1, 2, 3, 0]);

  // 3. Verify live progress labels and state emissions happened per slide
  assert.ok(progressEvents.some((p) => p?.stage === 'slides' && p.label.includes('P01')));
  assert.ok(progressEvents.some((p) => p?.stage === 'slides' && p.label.includes('P04')));
  assert.ok(getStateEmitCount() >= 6);

  // 4. Verify completed slides no longer carry data-studio-generating="1"
  for (const s of project.slides) {
    assert.equal(s.status, 'done');
    assert.equal(getTagAttr(s.sectionHtml, 'section', 'data-studio-generating'), '');
  }
});

function mixedProject() {
  const project = createBaseProject('generation-mixed');
  project.outline = {
    styleId: 'cobalt-white', brandName: '市场部', projectName: '年度经营', talkSec: 360, qaSec: 0,
    positioning: '', boundaries: [], audience: '', coreBase: '',
    slides: Array.from({ length: 6 }, (_, i) => ({
      id: 'page-' + i, chapter: '经营', budgetSec: 60, layoutId: i === 0 ? 'cover' : 'auto',
      title: i === 3 ? '收入表现' : '普通正文' + i, conclusion: '本期经营回顾', speakerIntent: '',
      pointsMarkdown: i === 3 ? '季度,收入（万元）\nQ1,120\nQ2,150\nQ3,165\nQ4,180' : '客户走访',
      visualBrief: i === 3 ? '柱形图' : '纯文字',
    })),
  };
  return project;
}

async function runMixed(host: StudioAgentHost, slideNumbers?: number[]) {
  let count = 0;
  let result: Record<string, unknown> | undefined;
  await runStudioAgent({
    host, mode: 'build-deck', userPrompt: '按照大纲生成幻灯片', signal: new AbortController().signal,
    batchWarmupStaggerMs: 0, onTurnUpdate: () => {}, disableSessionReuse: true,
    turnRunner: async (_sys, messages): Promise<AgentTurnResult> => {
      if (count++ === 0) return { text: '', thinking: '', toolCalls: [
        { id: 'build', name: 'generate_slides_batch', args: { slideNumbers } },
      ] };
      if (count === 2) {
        for (const m of messages) if (m.role === 'tool') {
          const entry = m.results.find(r => r.callId === 'build');
          if (entry) result = entry.output;
        }
        return { text: '', thinking: '', toolCalls: [{ id: 'check', name: 'check_deck_layout', args: {} }] };
      }
      return { text: '生成结束。', thinking: '', toolCalls: [] };
    },
  });
  return result!;
}

test('mixed micro-batches split at component pages, partial results stay in order, usage includes each call', async t => {
  t.mock.method(require('./settings'), 'studioBatchConcurrency', () => 1);
  const project = mixedProject();
  const seen: string[] = [];
  const order: number[] = [];
  const { host } = createMockHost(project, { onSingleSync: i => order.push(i) });
  const html = (idx: number) => ({ sectionHtml: '<section><p>普通内容' + idx + '</p></section>' });
  const usage = { inputTokens: 11, outputTokens: 7, totalTokens: 18 };
  host.generateSlidesBatchFromSpecs = async ({ items, onUsage }) => {
    onUsage!(usage);
    seen.push('multi ' + items.map(it => it.slideIndex).join(','));
    return new Map(items.filter(it => it.slideIndex !== 1).map(it => [it.slideIndex, html(it.slideIndex)]));
  };
  host.generateSingleSlideFromSpec = async ({ route, slideSpec, slideIndex, outline, onUsage }) => {
    seen.push((route?.kind ?? 'single') + ' ' + slideIndex);
    onUsage!(usage);
    if (route?.kind !== 'column') return html(slideIndex);
    const { generateColumnPage } = await import('./studio-charts/generate');
    const { renderColumn } = await import('./test-support/chart-render');
    const page = await generateColumnPage(route, outline, slideIndex, slideSpec, async () => ({
      title: '收入对比', headline: '年末最高', highlight: 'max',
    }));
    return renderColumn(page);
  };
  const result = await runMixed(host);
  assert.deepEqual(seen, ['single 0', 'multi 1,2', 'single 1', 'column 3', 'multi 4,5']);
  assert.deepEqual(order, [0, 1, 2, 3, 4, 5]);
  assert.equal(result.generatedCount, 6);
  assert.equal((result.subcallUsage as typeof usage).totalTokens, 90);
  const { loadStudioProject } = await import('./studio-store');
  const saved = (await loadStudioProject(project.id))!;
  assert.deepEqual(saved.slides.map(s => !!s.composition), [false, false, false, true, false, false]);
  const { validateComposition } = await import('./studio-charts/snapshot');
  const { data } = validateComposition(saved.slides[3]);
  assert.ok('metricValue' in data);
  assert.equal(data.metricValue, '+50%');
  const before = structuredClone(project.slides);
  host.generateSingleSlideFromSpec = async ({ route }) => {
    assert.equal(route?.kind, 'column');
    assert.equal(project.slides[3].composition, undefined);
    throw new Error('模型不可用');
  };
  const failed = await runMixed(host, [4]);
  assert.equal(failed.generatedCount, 0);
  assert.deepEqual(project.slides[3].composition, before[3].composition);
  assert.equal(project.slides[3].sectionHtml, before[3].sectionHtml);
  assert.equal(project.slides[3].error, '模型不可用');
  assert.deepEqual(project.slides[4], before[4]);
});

test('generation commits by stable slide id even if outline and deck are both reordered mid-call', async () => {
  const project = mixedProject();
  project.id = 'stable-order';
  project.outline!.slides = project.outline!.slides.slice(0, 2);
  const { host } = createMockHost(project);
  host.generateSingleSlideFromSpec = async ({ slideSpec, slideIndex }) => {
    if (slideIndex === 0) {
      project.slides.reverse();
      project.outline!.slides.reverse();
    }
    return { sectionHtml: '<section><p>正文 ' + slideSpec.id + '</p></section>' };
  };
  await runMixed(host);
  assert.deepEqual(project.slides.map(s => s.id), ['page-1', 'page-0']);
  for (const s of project.slides) assert.ok(s.sectionHtml.includes('正文 ' + s.id));
});

test('an in-flight component result is discarded when the project changes even if slide ids are reused', async () => {
  const project = mixedProject();
  project.id = 'original-deck';
  project.outline!.slides = [project.outline!.slides[3]];
  const other = structuredClone(project);
  other.id = 'next-deck';
  other.slides = [{ ...other.outline!.slides[0], status: 'done', sectionHtml: '<section>另一个项目的原文</section>' }];
  const saved = structuredClone(other.slides);
  const commits: number[] = [];
  const { host } = createMockHost(project, { onSingleSync: i => commits.push(i) });
  host.generateSingleSlideFromSpec = async ({ route }) => {
    assert.equal(route?.kind, 'column');
    Object.defineProperty(host, 'project', { value: other });
    return { sectionHtml: '<section>已过期的结果</section>' };
  };
  const result = await runMixed(host);
  assert.equal(result.ok, false);
  assert.deepEqual(other.slides, saved);
  assert.deepEqual(commits, []);
});
