import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { isAllowedStudioAcpTool } from './agy-cli';
import { runPool } from './card-generator';
import { buildClaudeTurnToolArgs } from './claude-cli';
import { isReadOnlyStudioTool } from './codex-cli';
import { translateFor } from './i18n';
import type { AgentMessage, AgentToolResultItem, AgentTurnOptions, AgentTurnResult } from './llm-agent';
import { extractLayoutSection, resolveDeckThemeTokens } from './ppt-styles';
import { currentSettings, llmSettings, studioAgentSettings, updateSettings } from './settings';
import {
  applySurgicalSectionEdits,
  buildCliSystemPrompt,
  buildCompactEditDiff,
  buildExternalDeckScriptSystemPrompt,
  buildTurnModeDirective,
  clearRedactedHtmlCache,
  compactAgentMessagesIfNeeded,
  estimateAgentMessagesChars,
  estimateToolImageWireChars,
  extractCleanSectionOnly,
  findUnresolvedRedactedTokens,
  getActiveStudioAgentTools,
  invalidateStudioAgentSession,
  normalizeAskOption,
  pruneExcessSessionImages,
  redactBulkySlideHtml,
  replaceHexColorsSinglePass,
  resolveChatMutationScope,
  restoreRedactedSlideHtml,
  runStudioAgent,
  SCRIPT_ONLY_TOOL_NAMES,
  type StudioAgentHost,
  type StudioAgentRunParams,
} from './studio-agent';
import { detectScriptQualityIssues, preserveSourceMediaSlots } from './studio-ai';
import {
  auditGuidanceCard,
  auditScriptText,
  auditSlideCopy,
  extractSlideCopyText,
  isHiddenOpeningTag,
} from './studio-copy-rules';
import { StudioService } from './studio-service';
import { slideOutlineSpecHash, StudioSlideJobs, syncInPlaceGeneratingSlides } from './studio-slide-jobs';
import {
  loadStudioProject,
  renderDeckHtmlFromProject,
  saveStudioProject,
  SLIDE_ID_ATTR,
  studioProjectDir,
  writeDeckHtmlFromProject,
} from './studio-store';
import type { DeckInspectionResult } from './html-deck-inspector';
import type {
  DeckCheckReport,
  SlideCards,
  StudioChatMessage,
  StudioOutline,
  StudioProject,
  StudioSlide,
} from './types';

let tmpRoot = '';
let prevSettingsRoot: string | undefined;

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'studio-agent-test-'));
  prevSettingsRoot = process.env.SETTINGS_TEST_ROOT;
  process.env.STUDIO_TEST_ROOT = tmpRoot;
  process.env.SETTINGS_TEST_ROOT = path.join(tmpRoot, 'settings');
  await mkdir(process.env.SETTINGS_TEST_ROOT, { recursive: true });
});

after(async () => {
  await updateSettings({ scriptStyle: {} }).catch(() => {});
  delete process.env.STUDIO_TEST_ROOT;
  if (prevSettingsRoot === undefined) delete process.env.SETTINGS_TEST_ROOT;
  else process.env.SETTINGS_TEST_ROOT = prevSettingsRoot;
  invalidateStudioAgentSession();
  clearRedactedHtmlCache();
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
});

function createBaseProject(id: string): StudioProject {
  return {
    id,
    title: '新建方案',
    phase: 'intake',
    createdAt: '2026-11-14T10:00:00.000Z',
    updatedAt: '2026-11-14T10:00:00.000Z',
    deckVersion: 0,
    brief: {
      background: '听众为学校信息中心主任与教务处负责人；强调不改动现有 LMS 库表。',
      notes: '预计汇报 15 分钟，答辩 10 分钟。',
      files: [
        {
          name: '研修需求说明书.md',
          chars: 120,
          text: '# 智慧研修平台\n\n核心痛点：轮转排班靠手工 Excel、笔记质控滞后、过程考核分散。\n核心底座：校园大模型辅助引擎（只做辅助建议，签字权归指导老师）。',
        },
      ],
    },
    slides: [],
    messages: [],
    revisions: {},
  };
}

function createMockHost(
  project: StudioProject,
  overrides?: {
    inspectImpl?: () => Promise<DeckInspectionResult>;
  },
): {
  host: StudioAgentHost;
  focusedSlides: number[];
  revisionsPushed: { slideId: string; reason: string }[];
  syncCalls: { mode: string; slideIndex?: number }[];
} {
  const focusedSlides: number[] = [];
  const revisionsPushed: { slideId: string; reason: string }[] = [];
  const syncCalls: { mode: string; slideIndex?: number }[] = [];

  const defaultReport: DeckCheckReport = {
    checkedAt: new Date().toISOString(),
    total: project.slides.length,
    ok: true,
    problems: [],
    residue: [],
    warnings: [],
  };

  const host: StudioAgentHost = {
    project,
    async saveProject() {
      await saveStudioProject(project);
    },
    async writeDeckAndSyncCanvas(mode, slideIndex) {
      syncCalls.push({ mode, slideIndex });
      if (project.outline && project.slides.length > 0) {
        await writeDeckHtmlFromProject(project);
      }
    },
    pushRevision(slide: StudioSlide, reason: string) {
      revisionsPushed.push({ slideId: slide.id, reason });
    },
    focusSlide(slideIndex: number) {
      focusedSlides.push(slideIndex);
    },
    setProgress() {},
    async emitStateChanged() {},
    async inspectDeck() {
      if (overrides?.inspectImpl) return overrides.inspectImpl();
      return {
        report: { ...defaultReport, total: project.slides.filter((s) => !s.skip).length },
        slotSizes: {},
      };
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
      return { generated: 2, skippedUser: 0 };
    },
    async generateSingleSlideFromSpec({ outline, slideIndex, slideSpec }) {
      const pad = String(slideIndex + 1).padStart(2, '0');
      const raw = extractLayoutSection(outline.styleId, slideSpec.layoutId, {
        stripSlotSrc: true,
        label: `${pad} ${slideSpec.title}`,
        slotPrefix: `p${pad}`,
      });
      // Inject deterministic marker text so edit_slide tests can target it cleanly
      const markerHtml = raw.replace(
        /<\/section>\s*$/i,
        `<div data-test-title="${slideSpec.id}">${slideSpec.title}｜初始长句待精修验证</div></section>`,
      );
      return {
        sectionHtml: markerHtml,
        cards: {
          guidance: {
            headline: slideSpec.conclusion || slideSpec.title,
            flow: ['痛点切入', '架构回应'],
            keyFacts: ['分阶段对接 LMS'],
            transition: '下面看下一部分',
          },
          verbatim: {
            script: `各位主任好，这一页我们重点看${slideSpec.title}。`,
          },
        },
      };
    },
  };

  return { host, focusedSlides, revisionsPushed, syncCalls };
}

test('applySurgicalSectionEdits handles exact match, replaceAll, ambiguity, script stripping and broken section tags', () => {
  const base = `<section data-label="01 测试"><div class="card"><h3>旧标题</h3><p>重复词</p><p>重复词</p></div></section>`;

  // 1. Exact single match + compact diff
  const okSingle = applySurgicalSectionEdits(base, [
    { oldString: '<h3>旧标题</h3>', newString: '<h3>新标题</h3><script>alert(1)</script>' },
  ]);
  assert.equal(okSingle.ok, true);
  if (okSingle.ok) {
    assert.ok(okSingle.html.includes('<h3>新标题</h3>'));
    assert.ok(!okSingle.html.includes('<script>'));
  }
  const diff = buildCompactEditDiff([{ oldString: '<h3>旧标题</h3>', newString: '<h3>新标题</h3>' }]);
  assert.deepEqual(diff, { before: '旧标题', after: '新标题' });

  // 2. Ambiguous multi-match rejected when replaceAll is omitted
  const ambiguous = applySurgicalSectionEdits(base, [
    { oldString: '<p>重复词</p>', newString: '<p>唯一词</p>' },
  ]);
  assert.equal(ambiguous.ok, false);
  if (!ambiguous.ok) {
    assert.match(ambiguous.error, /出现 2 次/);
  }

  // 3. replaceAll replaces every occurrence
  const replacedAll = applySurgicalSectionEdits(base, [
    { oldString: '<p>重复词</p>', newString: '<p>统一词</p>', replaceAll: true },
  ]);
  assert.equal(replacedAll.ok, true);
  if (replacedAll.ok) {
    assert.equal(replacedAll.html.split('<p>统一词</p>').length - 1, 2);
  }

  // 4. Missing oldString rejected
  const missing = applySurgicalSectionEdits(base, [
    { oldString: '<h3>不存在的标题</h3>', newString: '<h3>新标题</h3>' },
  ]);
  assert.equal(missing.ok, false);

  // 5. Broken top-level <section> rejected
  const broken = applySurgicalSectionEdits(base, [
    { oldString: '</section>', newString: '</div>' },
  ]);
  assert.equal(broken.ok, false);

  // 6. Whitespace-tolerant unique fallback matches differing indentation/newlines safely and preserves $ literals
  const indented = `<section data-label="03 章节">\n  <div\n    data-studio-role="chapter-bar"\n    style="display:flex;gap:12px">\n    <span>01</span>\n  </div>\n  <p class="dup">\n    重复块\n  </p>\n  <p class="dup">重复块</p>\n</section>`;
  const wsMatch = applySurgicalSectionEdits(indented, [
    {
      oldString: '<div data-studio-role="chapter-bar" style="display:flex;gap:12px"> <span>01</span> </div>',
      newString: '<div data-studio-role="chapter-bar" style="display:flex;gap:8px"><span>$100</span></div>',
    },
  ]);
  assert.equal(wsMatch.ok, true);
  if (wsMatch.ok) {
    assert.ok(wsMatch.html.includes('<span>$100</span>'));
  }
  const wsAmbiguous = applySurgicalSectionEdits(indented, [
    { oldString: '<p class="dup"> 重复块 </p>', newString: '<p class="dup">改后</p>' },
  ]);
  assert.equal(wsAmbiguous.ok, false);
  if (!wsAmbiguous.ok) {
    assert.match(wsAmbiguous.error, /出现 2 次/);
  }
});

test('Stage 1 chat mode reads brief & style spec, writes outline, and pauses with outline-ready', async () => {
  const project = createBaseProject('agentstage1a');
  const { host } = createMockHost(project);
  const snapshots: (StudioChatMessage | null)[] = [];

  let turnIdx = 0;
  const turnRunner = async (
    _sys: string,
    _msgs: AgentMessage[],
    _tools: unknown,
    opts: AgentTurnOptions,
  ): Promise<AgentTurnResult> => {
    turnIdx += 1;
    if (turnIdx === 1) {
      opts.onThinkingDelta?.('先阅读研修需求说明书与科技蓝版式清单…');
      return {
        text: '',
        thinking: '先阅读研修需求说明书与科技蓝版式清单…',
        toolCalls: [
          {
            id: 'call-todos-1',
            name: 'update_todos',
            args: {
              todos: [
                { content: '阅读研修需求材料与边界', status: 'in_progress' },
                { content: '规划五段式方案大纲', status: 'pending' },
              ],
            },
          },
          { id: 'call-brief', name: 'read_brief', args: { action: 'overview' } },
          { id: 'call-style', name: 'read_style_spec', args: { styleId: 'azure-white' } },
        ],
      };
    }
    if (turnIdx === 2) {
      return {
        text: '',
        thinking: '材料已读完，开始写入结构化大纲。',
        toolCalls: [
          {
            id: 'call-outline',
            name: 'write_outline',
            args: {
              projectName: '智慧研修全流程质控平台汇报',
              brandName: '星湾书社',
              audience: '信息中心主任与教务处负责人',
              positioning: '叠加于现有 LMS 之上的教学过程质控与 AI 辅助层，独立数据表',
              coreBase: '校园教学知识图谱 + 教学大模型辅助引擎',
              boundaries: ['AI 仅生成评价草稿，最终签字权归属指导老师', '校内私有化部署，数据不出校区'],
              styleId: 'azure-white',
              talkSec: 900,
              qaSec: 600,
              slides: [
                {
                  chapter: '开篇',
                  title: '智慧研修全流程质控解决方案',
                  layoutId: 'cover',
                  conclusion: '分阶段赋能教学研修指导与考核闭环',
                  pointsMarkdown: '- 汇报人：方案架构组',
                  budgetSec: 45,
                },
                {
                  chapter: '痛点与架构',
                  title: '三大研修管理断层与非侵入式总体架构',
                  layoutId: 'cards-3',
                  conclusion: '不改 LMS 一张表，三个月打通排班、笔记质控与结课考核',
                  pointsMarkdown: '- 手工排班易冲突\n- 笔记内涵质控滞后\n- 考核数据分散难追溯',
                  budgetSec: 120,
                },
                {
                  chapter: '收尾',
                  title: '携手共建高质量教学研修标杆',
                  layoutId: 'closing',
                  conclusion: '分三阶段稳步上线，首月见效',
                  pointsMarkdown: '- 感谢聆听，敬请批评指正',
                  budgetSec: 45,
                },
              ],
            },
          },
        ],
      };
    }
    opts.onTextDelta?.('已为您梳理完成 3 页结构化大纲，确立了“分阶段叠加 LMS”的核心定位，请审阅后确认生成幻灯片。');
    return {
      text: '已为您梳理完成 3 页结构化大纲，确立了“分阶段叠加 LMS”的核心定位，请审阅后确认生成幻灯片。',
      thinking: '',
      toolCalls: [],
    };
  };

  const reply = await runStudioAgent({
    host,
    mode: 'chat',
    userPrompt: '帮我根据上传的研修需求说明书先出一版 15 分钟汇报大纲',
    preferredStyleId: 'azure-white',
    signal: new AbortController().signal,
    onTurnUpdate: (t) => snapshots.push(t ? JSON.parse(JSON.stringify(t)) : null),
    turnRunner,
  });

  assert.equal(reply.kind, 'outline-ready');
  assert.equal(reply.streaming, false);
  assert.equal(project.phase, 'outline');
  assert.equal(project.outline?.slides.length, 3);
  assert.equal(project.outline?.brandName, '星湾书社');
  assert.ok(snapshots.some((s) => s !== null && s.streaming === true));
  assert.equal(snapshots[snapshots.length - 1], null);

  const toolSteps = (reply.steps ?? []).filter((s) => s.kind === 'tool');
  assert.deepEqual(
    toolSteps.map((s) => (s.kind === 'tool' ? s.toolName : '')),
    ['read_brief', 'read_style_spec', 'write_outline'],
  );
  assert.ok((reply.todos ?? []).every((td) => td.status === 'completed'));
});

test('Stage 2 build-deck enforces layout check gate and self-heals overflow via read_slide + edit_slide', async () => {
  const project = createBaseProject('agentstage2b');
  project.phase = 'outline';
  project.outline = {
    projectName: '智慧研修汇报',
    brandName: '星湾书社',
    audience: '学校技术部',
    positioning: '叠加增强层',
    coreBase: '校园大模型底座',
    boundaries: ['辅助不替代人工'],
    styleId: 'azure-white',
    talkSec: 600,
    qaSec: 300,
    slides: [
      {
        id: 'sl-1',
        chapter: '开篇',
        title: '智慧研修方案',
        layoutId: 'cover',
        conclusion: '分阶段赋能研修',
        pointsMarkdown: '',
        visualBrief: '',
        speakerIntent: '',
        budgetSec: 45,
      },
      {
        id: 'sl-2',
        chapter: '核心能力',
        title: '笔记内涵质控闭环',
        layoutId: 'cards-3',
        conclusion: '事中实时提醒，缺陷率显著下降',
        pointsMarkdown: '',
        visualBrief: '',
        speakerIntent: '',
        budgetSec: 90,
      },
    ],
  };

  let inspectCount = 0;
  const { host, revisionsPushed, focusedSlides } = createMockHost(project, {
    async inspectImpl() {
      inspectCount += 1;
      if (inspectCount === 1) {
        return {
          report: {
            checkedAt: new Date().toISOString(),
            total: 2,
            ok: false,
            problems: [
              {
                slide: 2,
                label: '02 笔记内涵质控闭环',
                why: '卡片纵向溢出 18px',
                text: '笔记内涵质控闭环｜初始长句待精修验证',
              },
            ],
            residue: [],
            warnings: [],
          },
          slotSizes: {},
        };
      }
      return {
        report: {
          checkedAt: new Date().toISOString(),
          total: 2,
          ok: true,
          problems: [],
          residue: [],
          warnings: [],
        },
        slotSizes: {},
      };
    },
  });

  const seenUserNudges: string[] = [];
  let turnIdx = 0;

  const turnRunner = async (
    _sys: string,
    msgs: AgentMessage[],
    _tools: unknown,
    opts: AgentTurnOptions,
  ): Promise<AgentTurnResult> => {
    turnIdx += 1;
    const lastMsg = msgs[msgs.length - 1];
    if (lastMsg?.role === 'user' && turnIdx > 1) {
      seenUserNudges.push(lastMsg.text);
    }

    if (turnIdx === 1) {
      return {
        text: '',
        thinking: '并行生成全部 2 页幻灯片。',
        toolCalls: [{ id: 'c-batch', name: 'generate_slides_batch', args: {} }],
      };
    }
    if (turnIdx === 2) {
      // Pretend model forgot check_deck_layout on first try -> runtime quality gate must nudge it!
      return {
        text: '我已经生成完毕。',
        thinking: '',
        toolCalls: [],
      };
    }
    if (turnIdx === 3) {
      return {
        text: '',
        thinking: '执行 1920×1080 真实版面质检。',
        toolCalls: [{ id: 'c-check-1', name: 'check_deck_layout', args: {} }],
      };
    }
    if (turnIdx === 4) {
      return {
        text: '',
        thinking: 'P02 有纵向溢出，先读取 P02 HTML 再精准精简文案。',
        toolCalls: [{ id: 'c-read-2', name: 'read_slide', args: { slideNumber: 2 } }],
      };
    }
    if (turnIdx === 5) {
      return {
        text: '',
        thinking: '压缩 P02 溢出长句。',
        toolCalls: [
          {
            id: 'c-edit-2',
            name: 'edit_slide',
            args: {
              slideNumber: 2,
              reason: '压缩卡片溢出文案',
              edits: [
                {
                  oldString: '笔记内涵质控闭环｜初始长句待精修验证',
                  newString: '笔记质控实时闭环',
                },
              ],
            },
          },
          { id: 'c-check-2', name: 'check_deck_layout', args: {} },
        ],
      };
    }

    opts.onTextDelta?.('已完成全部 2 页幻灯片与提词卡生成，修复了 P02 的纵向溢出并通过 1920×1080 版面复检。');
    return {
      text: '已完成全部 2 页幻灯片与提词卡生成，修复了 P02 的纵向溢出并通过 1920×1080 版面复检。',
      thinking: '',
      toolCalls: [],
    };
  };

  const reply = await runStudioAgent({
    host,
    mode: 'build-deck',
    userPrompt: '请生成全套幻灯片',
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
    turnRunner,
  });

  assert.equal(reply.kind, 'deck-ready');
  assert.deepEqual(reply.delivery, { scope: 'full', totalSlides: 2 });
  assert.equal(seenUserNudges.length, 1);
  assert.match(seenUserNudges[0], /系统质检提醒/);
  assert.equal(inspectCount, 2);
  assert.equal(project.checkReport?.ok, true);
  assert.ok(project.slides[1].sectionHtml.includes('笔记质控实时闭环'));
  assert.ok(!project.slides[1].sectionHtml.includes('初始长句待精修验证'));
  assert.ok(revisionsPushed.some((r) => r.slideId === 'sl-2' && r.reason === '压缩卡片溢出文案'));
  assert.deepEqual(focusedSlides, [0, 0, 1, 1, 0]);

  const editStep = (reply.steps ?? []).find((s) => s.kind === 'tool' && s.toolName === 'edit_slide');
  assert.ok(editStep && editStep.kind === 'tool');
  assert.deepEqual(editStep.diff, {
    before: '笔记内涵质控闭环｜初始长句待精修验证',
    after: '笔记质控实时闭环',
  });
});

test('manage_slides (insert, move, delete) and ask_user early pause work accurately', async () => {
  const project = createBaseProject('agentmanage3c');
  project.phase = 'ready';
  project.outline = {
    projectName: '结构调整测试',
    brandName: '测试组',
    audience: '',
    positioning: '',
    coreBase: '',
    boundaries: [],
    styleId: 'azure-white',
    talkSec: 300,
    qaSec: 300,
    slides: [
      {
        id: 's1',
        chapter: '一',
        title: '第一页',
        layoutId: 'cover',
        conclusion: '',
        pointsMarkdown: '',
        visualBrief: '',
        speakerIntent: '',
        budgetSec: 60,
      },
      {
        id: 's2',
        chapter: '二',
        title: '第二页',
        layoutId: 'closing',
        conclusion: '',
        pointsMarkdown: '',
        visualBrief: '',
        speakerIntent: '',
        budgetSec: 60,
      },
    ],
  };
  project.slides = project.outline.slides.map((s, i) => ({
    id: s.id,
    layoutId: s.layoutId,
    chapter: s.chapter,
    title: s.title,
    conclusion: '',
    status: 'done',
    budgetSec: 60,
    sectionHtml: extractLayoutSection('azure-white', s.layoutId, { label: `0${i + 1} ${s.title}` }),
  }));

  const { host } = createMockHost(project);
  let turnIdx = 0;

  const reply = await runStudioAgent({
    host,
    mode: 'chat',
    userPrompt: '在第 2 页插入一页安全边界，然后问我需不需要补充私有化部署参数',
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
    turnRunner: async () => {
      turnIdx += 1;
      if (turnIdx === 1) {
        return {
          text: '',
          thinking: '',
          toolCalls: [
            {
              id: 'm-ins',
              name: 'manage_slides',
              args: {
                action: 'insert',
                slideNumber: 2,
                layoutId: 'cards-3',
                chapter: '安全边界',
                title: '权限隔离与审计边界',
              },
            },
            {
              id: 'm-move',
              name: 'manage_slides',
              args: {
                action: 'move',
                slideNumber: 2,
                toSlideNumber: 3,
              },
            },
            {
              id: 'm-ask',
              name: 'ask_user',
              args: {
                question: '已新增《权限隔离与审计边界》，是否需要补充信创服务器硬件配置明细？',
                options: ['补充信创硬件参数表', '保持当前定性描述即可'],
              },
            },
          ],
        };
      }
      throw new Error('ask_user should have paused the agent loop immediately');
    },
  });

  assert.equal(turnIdx, 1);
  assert.equal(project.slides.length, 3);
  assert.equal(project.slides[2].title, '权限隔离与审计边界');
  const askStep = (reply.steps ?? []).find((s) => s.kind === 'ask');
  assert.ok(askStep && askStep.kind === 'ask');
  assert.deepEqual(askStep.options, ['补充信创硬件参数表', '保持当前定性描述即可']);
});

test('English starter actions and slide references keep the requested editing scope', () => {
  const project = createBaseProject('scope-en');
  project.phase = 'ready';
  project.slides = Array.from({ length: 5 }, (_, i) => ({
    id: 's' + i, layoutId: 'auto', chapter: '', title: 'Topic ' + (i + 1),
    conclusion: '', status: 'done', sectionHtml: '<section/>', budgetSec: 60,
  }));
  const scope = (userPrompt: string, all = false) => resolveChatMutationScope(project, {
    mode: 'chat', userPrompt, activeSlideIndex: 1, ...(all ? { editScope: 'all-slides' as const } : {}),
  });
  for (const key of [
    '请检查整套 PPT 的版面排版与文字溢出问题，并直接修复。',
    '请对整套模板执行一次 1920×1080 版面自检，并修复发现的问题。',
    '请通读全篇口播稿，统一口吻并消除重复车轱辘话，让节奏更紧凑。',
  ] as const) assert.equal(scope(translateFor('en', key)).mode, 'unrestricted', key);
  for (const [prompt, expected] of [
    [translateFor('en', '请优化当前页到下一页的翻页过渡语，承上启下、避免生硬报幕。'), [2]],
    [translateFor('en', '请精简当前页的文字密度，更适合现场口头汇报展示。'), [2]],
    ['Only edit this slide, leave slide 4 alone.', [2]],
    ['Only update slide 5. Keep slide 2 unchanged.', [5]],
    ['Change the label on slide 4 to 5%.', [4]],
    ['Revise slides 1, 3, and 5', [1, 3, 5]],
    ['Revise slides 1–3 and 5', [1, 2, 3, 5]],
    ['Update the final slide', [5]],
  ] as const) {
    const result = scope(prompt, prompt.startsWith('Only'));
    assert.ok(result.mode === 'scoped' || result.mode === 'single-active', prompt);
    assert.deepEqual([...result.allowedSlideNumbers], expected, prompt);
  }
  assert.equal(scope('Plan a 5 slide talk').mode, 'single-active');
  assert.equal(scope('Check all slides. Do not change anything.', true).mode, 'read-only');
  assert.equal(scope('Review the speaker notes without editing.', true).mode, 'read-only');
  assert.equal(scope('Check the wording and fix typos.').mode, 'single-active');
});

test('resolveChatMutationScope defaults ambiguous tweaks like 调个色 to active slide and recognizes explicit single/multi/global scopes', () => {
  const project = createBaseProject('scope-unit-1');
  project.phase = 'ready';
  project.slides = [
    { id: 's1', layoutId: 'cover', chapter: '开篇', title: '智慧研修方案', conclusion: '', status: 'done', sectionHtml: '<section/>', budgetSec: 45 },
    { id: 's2', layoutId: 'cards-3', chapter: '质控', title: '笔记内涵质控', conclusion: '', status: 'done', sectionHtml: '<section/>', budgetSec: 60 },
    { id: 's3', layoutId: 'auto', chapter: '安全', title: '权限隔离与审计', conclusion: '', status: 'done', sectionHtml: '<section/>', budgetSec: 60 },
    { id: 's4', layoutId: 'closing', chapter: '收尾', title: '致谢与展望', conclusion: '', status: 'done', sectionHtml: '<section/>', budgetSec: 30 },
  ];

  // 1. Ambiguous "调个色" locks to active slide P02
  const ambig = resolveChatMutationScope(project, { mode: 'chat', userPrompt: '调个色', activeSlideIndex: 1 });
  assert.equal(ambig.mode, 'single-active');
  if (ambig.mode === 'single-active') {
    assert.deepEqual([...ambig.allowedSlideNumbers], [2]);
  }

  // 2. "这一页的所有卡片" must NOT be misclassified as global deck scope
  const localAll = resolveChatMutationScope(project, {
    mode: 'chat',
    userPrompt: '把这一页的所有卡片都调成浅蓝',
    activeSlideIndex: 1,
  });
  assert.equal(localAll.mode, 'scoped');
  if (localAll.mode === 'scoped') {
    assert.deepEqual([...localAll.allowedSlideNumbers], [2]);
  }

  // 3. Explicit single-page restriction wins even if prompt repeats words
  const onlyCurrent = resolveChatMutationScope(project, {
    mode: 'chat',
    userPrompt: '仅调整当前页 P02',
    activeSlideIndex: 1,
  });
  assert.equal(onlyCurrent.mode, 'scoped');
  if (onlyCurrent.mode === 'scoped') {
    assert.deepEqual([...onlyCurrent.allowedSlideNumbers], [2]);
  }

  // 4. Explicit global / ask_user confirmation unlocks full deck
  assert.equal(
    resolveChatMutationScope(project, { mode: 'chat', userPrompt: '同步应用到全部 4 页', activeSlideIndex: 1 }).mode,
    'unrestricted',
  );
  assert.equal(
    resolveChatMutationScope(project, { mode: 'chat', userPrompt: '把整套 PPT 配色调深一点', activeSlideIndex: 1 }).mode,
    'unrestricted',
  );

  // 5. Explicit multi-page list, range, landmarks, and title references
  const multi = resolveChatMutationScope(project, {
    mode: 'chat',
    userPrompt: '把第 1、3 页和尾页的蓝色调深',
    activeSlideIndex: 1,
  });
  assert.equal(multi.mode, 'scoped');
  if (multi.mode === 'scoped') {
    assert.deepEqual([...multi.allowedSlideNumbers].sort((a, b) => a - b), [1, 3, 4]);
  }

  const byTitle = resolveChatMutationScope(project, {
    mode: 'chat',
    userPrompt: '把《权限隔离》那一页换个颜色',
    activeSlideIndex: 0,
  });
  assert.equal(byTitle.mode, 'scoped');
  if (byTitle.mode === 'scoped') {
    assert.deepEqual([...byTitle.allowedSlideNumbers], [3]);
  }
});

test('scoped chat refinement blocks off-target edits, full-deck rebuilds, outline overwrites, filters QA to mutated slides, and preserves outlineSpecHash', async () => {
  const project = createBaseProject('scope-guard-deck');
  project.phase = 'ready';
  const specs = [
    { id: 's1', chapter: '一', title: '封面页', layoutId: 'cover', conclusion: '旧结论1', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 45 },
    { id: 's2', chapter: '二', title: '核心方案', layoutId: 'cards-3', conclusion: '旧结论2', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 60 },
    { id: 's3', chapter: '三', title: '总结页', layoutId: 'closing', conclusion: '旧结论3', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 45 },
  ];
  project.outline = {
    projectName: '测试方案',
    brandName: '测试组',
    audience: '客户',
    positioning: '定位',
    coreBase: '底座',
    boundaries: [],
    styleId: 'azure-white',
    talkSec: 300,
    qaSec: 300,
    slides: specs,
  };
  project.slides = specs.map((s, i) => ({
    id: s.id,
    layoutId: s.layoutId,
    chapter: s.chapter,
    title: s.title,
    conclusion: s.conclusion,
    status: 'done',
    budgetSec: s.budgetSec,
    outlineSpecHash: slideOutlineSpecHash('azure-white', s),
    sectionHtml: `<section data-label="0${i + 1}"><div style="color:#1A56C2">${s.title}内容</div></section>`,
  }));

  const { host } = createMockHost(project, {
    async inspectImpl() {
      return {
        report: {
          checkedAt: new Date().toISOString(),
          total: 3,
          ok: false,
          problems: [
            { slide: 1, label: '01 封面页', why: '封面历史孤字', text: '历史问题1' },
            { slide: 3, label: '03 总结页', why: '尾页历史溢出', text: '历史问题3' },
          ],
          residue: [],
          warnings: [],
        },
        slotSizes: {},
      };
    },
  });

  const toolOutputs: Record<string, Record<string, unknown>> = {};
  let round = 0;
  const reply = await runStudioAgent({
    host,
    mode: 'chat',
    activeSlideIndex: 1, // user is viewing P02
    userPrompt: '调个色',
    disableSessionReuse: true,
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
    turnRunner: async (_sys, msgs) => {
      round += 1;
      const last = msgs.at(-1);
      if (last?.role === 'tool') {
        for (const r of last.results) toolOutputs[r.callId] = r.output;
      }
      if (round === 1) {
        return {
          text: '',
          thinking: '',
          toolCalls: [
            // Off-target slide edit must be blocked
            { id: 'bad-edit-1', name: 'edit_slide', args: { slideNumber: 1, edits: [{ oldString: '#1A56C2', newString: '#0F766E' }] } },
            // Full outline overwrite must be blocked
            { id: 'bad-outline', name: 'write_outline', args: { projectName: '新', brandName: '新', audience: 'a', positioning: 'b', styleId: 'navy-red-paper', talkSec: 300, qaSec: 300, slides: specs } },
            // Global style switch via patch_outline must be blocked
            { id: 'bad-style', name: 'patch_outline', args: { meta: { styleId: 'navy-red-paper' } } },
            // Omitted slideNumbers full-deck batch rebuild must be blocked
            { id: 'bad-batch-all', name: 'generate_slides_batch', args: {} },
            // Multi-slide batch rebuild covering off-target pages must be blocked
            { id: 'bad-batch-multi', name: 'generate_slides_batch', args: { slideNumbers: [1, 2, 3] } },
            // Active slide P02 surgical edit must SUCCEED
            { id: 'ok-edit-2', name: 'edit_slide', args: { slideNumber: 2, title: '核心方案（调色）', edits: [{ oldString: '#1A56C2', newString: '#0F766E' }] } },
          ],
        };
      }
      if (round === 2) {
        return {
          text: '',
          thinking: '',
          toolCalls: [{ id: 'qa-scoped', name: 'check_deck_layout', args: {} }],
        };
      }
      return { text: '已仅对当前页 P02 调整颜色并通过局部质检。', thinking: '', toolCalls: [] };
    },
  });

  assert.equal(toolOutputs['bad-edit-1']?.ok, false);
  assert.match(String(toolOutputs['bad-edit-1']?.error), /防扩散保护已拦截/);
  assert.equal(toolOutputs['bad-outline']?.ok, false);
  assert.equal(toolOutputs['bad-style']?.ok, false);
  assert.equal(toolOutputs['bad-batch-all']?.ok, false);
  assert.match(String(toolOutputs['bad-batch-all']?.error), /防全量重做保护已拦截/);
  assert.equal(toolOutputs['bad-batch-multi']?.ok, false);
  assert.equal(toolOutputs['ok-edit-2']?.ok, true);

  // Only P02 changed; P01 and P03 remain untouched
  assert.ok(project.slides[0].sectionHtml.includes('#1A56C2'));
  assert.ok(project.slides[1].sectionHtml.includes('#0F766E'));
  assert.ok(project.slides[2].sectionHtml.includes('#1A56C2'));
  assert.equal(project.outline!.styleId, 'azure-white');

  // edit_slide kept outlineSpecHash in sync after updating title
  assert.equal(
    project.slides[1].outlineSpecHash,
    slideOutlineSpecHash(project.outline!.styleId, project.outline!.slides[1]),
  );

  // Scoped QA filtered out unrelated P01 & P03 issues while keeping full project.checkReport intact
  assert.equal(toolOutputs['qa-scoped']?.deckClean, true);
  assert.equal(toolOutputs['qa-scoped']?.fatalCount, 0);
  assert.deepEqual(toolOutputs['qa-scoped']?.scopedSlideNumbers, [2]);
  assert.equal(toolOutputs['qa-scoped']?.omittedOtherSlideIssues, 2);
  assert.equal(project.checkReport?.problems.length, 2);
  assert.equal(reply.kind, 'slide-updated');
});

test('single-slide generate_slides_batch does not set builtFullDeck or trigger full-deck repair nudges, and template mode guards global spec edits', async () => {
  // 1. Single-slide regeneration in chat mode must stay kind='slide-updated' without full-deck repair nudge
  const project = createBaseProject('single-regen-no-nudge');
  project.phase = 'ready';
  const specs = [
    { id: 's1', chapter: '一', title: '第一页', layoutId: 'cover', conclusion: 'c1', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 45 },
    { id: 's2', chapter: '二', title: '第二页', layoutId: 'cards-3', conclusion: 'c2', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 60 },
  ];
  project.outline = {
    projectName: '单页重做测试',
    brandName: '测试组',
    audience: '客户',
    positioning: '定位',
    coreBase: '底座',
    boundaries: [],
    styleId: 'azure-white',
    talkSec: 300,
    qaSec: 300,
    slides: specs,
  };
  project.slides = specs.map((s) => ({
    id: s.id,
    layoutId: s.layoutId,
    chapter: s.chapter,
    title: s.title,
    conclusion: s.conclusion,
    status: 'done',
    budgetSec: s.budgetSec,
    sectionHtml: `<section>${s.title}</section>`,
  }));

  const { host } = createMockHost(project);
  let turnCalls = 0;
  const regenReply = await runStudioAgent({
    host,
    mode: 'chat',
    activeSlideIndex: 1,
    userPrompt: '重新生成第 2 页',
    disableSessionReuse: true,
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
    turnRunner: async () => {
      turnCalls += 1;
      if (turnCalls === 1) {
        return { text: '', thinking: '', toolCalls: [{ id: 'g2', name: 'generate_slides_batch', args: { slideNumbers: [2] } }] };
      }
      return { text: '已重做 P02。', thinking: '', toolCalls: [] };
    },
  });
  assert.equal(turnCalls, 2, 'single-slide regen must NOT force checkNudge / repairNudge loop');
  assert.equal(regenReply.kind, 'slide-updated');

  // 2. Template project: ambiguous "调个色" blocks save_template_spec & off-target layout edits
  const tplProj = createBaseProject('tpl-scope-guard');
  tplProj.kind = 'template';
  tplProj.phase = 'ready';
  tplProj.templateDraft = {
    name: '测试模板',
    vibe: '简洁',
    suitableFor: '汇报',
    accentColor: '#1A56C2',
    pageBg: '#FFFFFF',
    palette: ['#1A56C2', '#FFFFFF'],
    dnaSummary: '科技蓝',
    styleMd: '# 规范',
    shellHtml: '<section><!-- CONTENT_AREA --></section>',
    sampleTextTokens: [],
    keepTextTokens: [],
  };
  tplProj.slides = [
    { id: 't1', layoutId: 'cover', chapter: '模板版式', title: '封面', conclusion: '', status: 'done', sectionHtml: '<section>封面 #1A56C2</section>', budgetSec: 60 },
    { id: 't2', layoutId: 'cards-3', chapter: '模板版式', title: '三栏卡', conclusion: '', status: 'done', sectionHtml: '<section>三栏 #1A56C2</section>', budgetSec: 60 },
  ];
  const tplHost = createMockHost(tplProj).host;
  const tplOuts: Record<string, Record<string, unknown>> = {};
  let tplRound = 0;
  await runStudioAgent({
    host: tplHost,
    mode: 'chat',
    activeSlideIndex: 1,
    userPrompt: '调个色',
    disableSessionReuse: true,
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
    turnRunner: async (_sys, msgs) => {
      tplRound += 1;
      const last = msgs.at(-1);
      if (last?.role === 'tool') {
        for (const r of last.results) tplOuts[r.callId] = r.output;
      }
      if (tplRound === 1) {
        return {
          text: '',
          thinking: '',
          toolCalls: [
            { id: 'tpl-spec', name: 'save_template_spec', args: { name: '测试模板', vibe: '暖', suitableFor: '汇报', accentColor: '#C2410C', pageBg: '#FFF', dnaSummary: '暖', styleMd: '新', shellHtml: '<section><!-- CONTENT_AREA --></section>' } },
            { id: 'tpl-batch', name: 'generate_template_layouts_batch', args: { layouts: [{ id: 'cover', name: '封面', usage: 'u', capacity: 'c', structureNotes: 'n' }] } },
            { id: 'tpl-edit-1', name: 'edit_slide', args: { slideNumber: 1, edits: [{ oldString: '#1A56C2', newString: '#C2410C' }] } },
            { id: 'tpl-edit-2', name: 'edit_slide', args: { slideNumber: 2, edits: [{ oldString: '#1A56C2', newString: '#C2410C' }] } },
          ],
        };
      }
      return { text: '已仅修改当前版式 L02。', thinking: '', toolCalls: [] };
    },
  });
  assert.equal(tplOuts['tpl-spec']?.ok, false);
  assert.equal(tplOuts['tpl-batch']?.ok, false);
  assert.equal(tplOuts['tpl-edit-1']?.ok, false);
  assert.equal(tplOuts['tpl-edit-2']?.ok, true);
  assert.equal(tplProj.templateDraft!.accentColor, '#1A56C2');
  assert.ok(tplProj.slides[0].sectionHtml.includes('#1A56C2'));
  assert.ok(tplProj.slides[1].sectionHtml.includes('#C2410C'));
});

test('StudioService.undoAgentTurn restores all slides modified in an Agent turn with one call', async () => {
  const project = createBaseProject('turn-undo-test');
  project.phase = 'ready';
  project.outline = {
    projectName: '整轮撤回测试',
    brandName: '测试组',
    audience: '客户',
    positioning: '定位',
    coreBase: '底座',
    boundaries: [],
    styleId: 'azure-white',
    talkSec: 300,
    qaSec: 300,
    slides: [
      { id: 'u1', chapter: '一', title: '原页1', layoutId: 'cover', conclusion: 'c1', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 45 },
      { id: 'u2', chapter: '二', title: '原页2', layoutId: 'cards-3', conclusion: 'c2', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 60 },
    ],
  };
  project.slides = project.outline.slides.map((s) => ({
    id: s.id,
    layoutId: s.layoutId,
    chapter: s.chapter,
    title: s.title,
    conclusion: s.conclusion,
    status: 'done',
    budgetSec: s.budgetSec,
    sectionHtml: `<section data-orig="1"><h1>${s.title}</h1><p style="color:#1A56C2">原文</p></section>`,
  }));
  await saveStudioProject(project);
  await writeDeckHtmlFromProject(project);

  const svc = new StudioService({
    agentRunner: (params) =>
      runStudioAgent({
        ...params,
        disableSessionReuse: true,
        turnRunner: async (_sys, msgs) => {
          if (msgs.at(-1)?.role === 'tool') {
            return { text: '已同步调色全部 2 页。', thinking: '', toolCalls: [] };
          }
          return {
            text: '',
            thinking: '',
            toolCalls: [
              { id: 'e1', name: 'edit_slide', args: { slideNumber: 1, edits: [{ oldString: '#1A56C2', newString: '#0F766E' }] } },
              { id: 'e2', name: 'edit_slide', args: { slideNumber: 2, edits: [{ oldString: '#1A56C2', newString: '#0F766E' }] } },
            ],
          };
        },
      }),
  });
  svc.project = project;

  await svc.sendChat({ prompt: '把整套全部 2 页调成翡翠绿', activeSlideIndex: 0 });
  assert.ok(project.slides[0].sectionHtml.includes('#0F766E'));
  assert.ok(project.slides[1].sectionHtml.includes('#0F766E'));

  const assistantMsg = project.messages.at(-1)!;
  assert.equal(assistantMsg.role, 'assistant');
  const viewBeforeUndo = (await svc.state()).project!;
  assert.deepEqual(viewBeforeUndo.undoableTurns?.[assistantMsg.id], { changedSlides: 2 });

  const undone = await svc.undoAgentTurn(assistantMsg.id);
  assert.equal(undone, true);
  assert.ok(svc.project!.slides[0].sectionHtml.includes('#1A56C2'));
  assert.ok(svc.project!.slides[1].sectionHtml.includes('#1A56C2'));

  const viewAfterUndo = (await svc.state()).project!;
  assert.deepEqual(viewAfterUndo.undoableTurns?.[assistantMsg.id], { changedSlides: 2, reverted: true });
  // Second undo on same already-reverted turn is a safe no-op
  assert.equal(await svc.undoAgentTurn(assistantMsg.id), false);
});

test('Wave 1: resolveChatMutationScope handles ask_user ordinal/letter replies and never hijacks L1/P1 domain terms', () => {
  const project = createBaseProject('scope-domain-terms');
  project.phase = 'ready';
  project.slides = [1, 2, 3, 4].map((n) => ({
    id: `sd-${n}`,
    layoutId: 'cards-3',
    chapter: '架构',
    title: `第${n}页`,
    conclusion: '',
    status: 'done',
    budgetSec: 60,
    sectionHtml: `<section><h1>第${n}页</h1></section>`,
  }));

  // "L1 缓存" and "P1 优先级" on a content deck must NOT redirect target slide away from activeSlideIndex (P04).
  const domainScope = resolveChatMutationScope(project, {
    mode: 'chat',
    activeSlideIndex: 3,
    userPrompt: '补充说明 L1 缓存命中率和 P1 优先级告警机制',
  });
  assert.equal(domainScope.mode, 'single-active');
  if (domainScope.mode === 'single-active' || domainScope.mode === 'scoped') {
    assert.deepEqual([...domainScope.allowedSlideNumbers], [4]);
  }

  // Answering an ask_user prompt with ordinal "2" or letter "A" resolves against options & inherits Turn-1 scope!
  const askAllScope = resolveChatMutationScope(project, {
    mode: 'chat',
    activeSlideIndex: 3,
    userPrompt: '2',
    askContext: {
      question: '这次调色是只改当前页还是整套统一调整？',
      options: ['仅调整当前页 P04', '整套全部页面统一调色'],
      priorUserPrompt: '调个色',
    },
  });
  assert.equal(askAllScope.mode, 'unrestricted');

  const askSingleScope = resolveChatMutationScope(project, {
    mode: 'chat',
    activeSlideIndex: 3,
    userPrompt: 'A',
    askContext: {
      question: '这次调色是只改当前页还是整套统一调整？',
      options: ['仅调整当前页 P04', '整套全部页面统一调色'],
      priorUserPrompt: '把整套调个色',
    },
  });
  assert.ok(askSingleScope.mode === 'single-active' || askSingleScope.mode === 'scoped');
  if (askSingleScope.mode === 'single-active' || askSingleScope.mode === 'scoped') {
    assert.deepEqual([...askSingleScope.allowedSlideNumbers], [4]);
  }

  // Structured ask_user option objects must normalize cleanly instead of "[object Object]"
  assert.equal(normalizeAskOption({ label: '仅修复 P12', description: '保持其他页不动' }), '仅修复 P12（保持其他页不动）');
  assert.equal(normalizeAskOption({ title: '检查全部页面' }), '检查全部页面');
  assert.equal(normalizeAskOption({}), '');

  // Bare "3页有些错位" (without "第") matches P03, while count phrases like "共4页PPT" stay anchored to activeSlideIndex
  const barePageScope = resolveChatMutationScope(project, {
    mode: 'chat',
    activeSlideIndex: 0,
    userPrompt: '3页有些错位，请对齐一下',
  });
  assert.equal(barePageScope.mode, 'scoped');
  if (barePageScope.mode === 'scoped') {
    assert.deepEqual([...barePageScope.allowedSlideNumbers], [3]);
  }

  // Clicking "跳过，让 AI 自行判断" on an ask_user card naming P03 unlocks P03 instead of deadlocking on P01
  const skippedAskScope = resolveChatMutationScope(project, {
    mode: 'chat',
    activeSlideIndex: 0,
    userPrompt: '请结合当前资料与场景自行做出最稳妥的判断并继续执行。',
    askContext: {
      question: '我已定位到第 3 页（P03）存在错位，请确认修复范围：',
      options: ['[object Object]', '[object Object]'],
      skipped: true,
      priorUserPrompt: '错位还在',
    },
  });
  assert.equal(skippedAskScope.mode, 'scoped');
  if (skippedAskScope.mode === 'scoped') {
    assert.deepEqual([...skippedAskScope.allowedSlideNumbers], [3]);
  }
});

test('Wave 1: preserveSourceMediaSlots retains user images and video attributes across layout adaptation', () => {
  const source = `<section>
    <image-slot id="p03-main" data-source="user" media="video" src="assets/video-abcdef0123456789.mp4" poster="assets/poster-1.jpg" autoplay="true" loop="true" muted="false" fit="contain" duration="42" placeholder="产品演示"></image-slot>
    <image-slot id="p03-side" src="assets/user-123-arch.png" placeholder="架构图"></image-slot>
  </section>`;
  const adapted = `<section>
    <image-slot id="new-slot-a" placeholder="左侧图位"></image-slot>
    <image-slot id="new-slot-b" placeholder="右侧图位"></image-slot>
  </section>`;

  const preserved = preserveSourceMediaSlots(source, adapted);
  assert.ok(preserved.includes('src="assets/video-abcdef0123456789.mp4"'));
  assert.ok(preserved.includes('media="video"'));
  assert.ok(preserved.includes('poster="assets/poster-1.jpg"'));
  assert.ok(preserved.includes('data-source="user"'));
  assert.ok(preserved.includes('src="assets/user-123-arch.png"'));
});

test('Wave 1: surgical undoAgentTurn preserves subsequent edits on unrelated slides and flags diverged', async () => {
  const project = createBaseProject('surgical-turn-undo');
  project.phase = 'ready';
  project.outline = {
    projectName: '局部撤回测试',
    brandName: '测试组',
    audience: '客户',
    positioning: '定位',
    coreBase: '底座',
    boundaries: [],
    styleId: 'azure-white',
    talkSec: 300,
    qaSec: 300,
    slides: [
      { id: 'su1', chapter: '一', title: '页1', layoutId: 'cover', conclusion: 'c1', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 45 },
      { id: 'su2', chapter: '二', title: '页2', layoutId: 'cards-3', conclusion: 'c2', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 60 },
    ],
  };
  project.slides = project.outline.slides.map((s) => ({
    id: s.id,
    layoutId: s.layoutId,
    chapter: s.chapter,
    title: s.title,
    conclusion: s.conclusion,
    status: 'done',
    budgetSec: s.budgetSec,
    sectionHtml: `<section><h1>${s.title}</h1><p>初始文案</p></section>`,
  }));
  await saveStudioProject(project);
  await writeDeckHtmlFromProject(project);

  const svc = new StudioService({
    agentRunner: (params) =>
      runStudioAgent({
        ...params,
        disableSessionReuse: true,
        turnRunner: async (_sys, msgs) => {
          if (msgs.at(-1)?.role === 'tool') {
            return { text: '已改完目标页。', thinking: '', toolCalls: [] };
          }
          const targetSlide = params.activeSlideIndex === 1 ? 2 : 1;
          const nextText = targetSlide === 1 ? '第一轮修改P01' : '第二轮修改P02';
          return {
            text: '',
            thinking: '',
            toolCalls: [
              { id: `e-${targetSlide}`, name: 'edit_slide', args: { slideNumber: targetSlide, edits: [{ oldString: '初始文案', newString: nextText }] } },
            ],
          };
        },
      }),
  });
  svc.project = project;

  await svc.sendChat({ prompt: '修改这一页文案', activeSlideIndex: 0 });
  const turn1Id = project.messages.at(-1)!.id;
  assert.ok(project.slides[0].sectionHtml.includes('第一轮修改P01'));

  // Subsequent turn edits ONLY P02
  await svc.sendChat({ prompt: '修改这一页文案', activeSlideIndex: 1 });
  assert.ok(project.slides[1].sectionHtml.includes('第二轮修改P02'));

  // Turn 1 now reports diverged=true because deckVersion moved forward
  const stateBefore = (await svc.state()).project!;
  assert.equal(stateBefore.undoableTurns?.[turn1Id]?.diverged, true);

  // Surgical undo of Turn 1 reverts ONLY P01 and preserves Turn 2's edit on P02!
  const ok = await svc.undoAgentTurn(turn1Id);
  assert.equal(ok, true);
  assert.ok(project.slides[0].sectionHtml.includes('初始文案'));
  assert.ok(project.slides[1].sectionHtml.includes('第二轮修改P02'));
});

test('Wave 2: inspect_deck_styles, batch_edit_slides, update_theme_tokens and CSS/SVG buildCompactEditDiff', async () => {
  // 1. buildCompactEditDiff shows CSS & SVG declaration changes cleanly
  const cssDiff = buildCompactEditDiff([
    {
      oldString: '<div class="card" style="padding:16px; color:#1A56C2; font-size:18px; border-color:#1A56C2"><svg><rect fill="#1A56C2" stroke="#0B3B8C" width="100" height="20"/></svg></div>',
      newString: '<div class="card" style="padding:16px; color:#0F766E; font-size:18px; border-color:#0F766E"><svg><rect fill="#0F766E" stroke="#115E59" width="100" height="20"/></svg></div>',
    },
  ]);
  assert.ok(cssDiff);
  assert.ok(cssDiff!.before.includes('#1A56C2'));
  assert.ok(cssDiff!.after.includes('#0F766E'));
  assert.notEqual(cssDiff!.before, cssDiff!.after);

  // 2. Tools: inspect_deck_styles + batch_edit_slides + update_theme_tokens + scope guard
  const project = createBaseProject('wave2-palette-tools');
  project.phase = 'ready';
  project.outline = {
    projectName: '配色工具测试',
    brandName: '测试组',
    audience: '高管',
    positioning: '定位',
    coreBase: '底座',
    boundaries: [],
    styleId: 'azure-white',
    talkSec: 300,
    qaSec: 300,
    slides: [
      { id: 'w1', chapter: '一', title: '封面', layoutId: 'cover', conclusion: 'c1', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 45 },
      { id: 'w2', chapter: '二', title: '架构', layoutId: 'cards-3', conclusion: 'c2', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 60 },
    ],
  };
  project.slides = project.outline.slides.map((s) => ({
    id: s.id,
    layoutId: s.layoutId,
    chapter: s.chapter,
    title: s.title,
    conclusion: s.conclusion,
    status: 'done',
    budgetSec: s.budgetSec,
    sectionHtml: `<section><h1 style="color:#165DFF; font-family:Inter, sans-serif">${s.title}</h1><p style="border-color:#165DFF">正文</p></section>`,
  }));
  const host = createMockHost(project).host;

  // Under single-slide scope (activeSlideIndex=0, editScope='active-slide'), update_theme_tokens and out-of-scope batch_edit_slides are blocked
  const blockedOuts: Record<string, Record<string, unknown>> = {};
  let r1 = 0;
  await runStudioAgent({
    host,
    mode: 'chat',
    activeSlideIndex: 0,
    editScope: 'active-slide',
    userPrompt: '把颜色调暖一点',
    disableSessionReuse: true,
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
    turnRunner: async (_sys, msgs) => {
      r1 += 1;
      const last = msgs.at(-1);
      if (last?.role === 'tool') {
        for (const res of last.results) blockedOuts[res.callId] = res.output;
        return { text: '已确认范围保护生效。', thinking: '', toolCalls: [] };
      }
      return {
        text: '',
        thinking: '',
        toolCalls: [
          { id: 'ins', name: 'inspect_deck_styles', args: {} },
          { id: 'tok-block', name: 'update_theme_tokens', args: { tokens: { '--accent': '#0F766E' } } },
          { id: 'batch-block', name: 'batch_edit_slides', args: { slideNumbers: [1, 2], replacements: [{ oldString: '#165DFF', newString: '#0F766E' }] } },
        ],
      };
    },
  });
  assert.equal(blockedOuts['ins']?.ok, true);
  assert.ok(Array.isArray(blockedOuts['ins']?.topColors));
  assert.equal(blockedOuts['tok-block']?.ok, false);
  assert.equal(blockedOuts['batch-block']?.ok, false);
  assert.equal(project.outline.themeOverrides, undefined);

  // Under all-slides scope: dryRun previews without mutating, then apply updates tokens + inline colors across both slides
  const allowedOuts: Record<string, Record<string, unknown>> = {};
  let r2 = 0;
  await runStudioAgent({
    host,
    mode: 'chat',
    activeSlideIndex: 0,
    editScope: 'all-slides',
    userPrompt: '把整套主色改为翡翠绿',
    disableSessionReuse: true,
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
    turnRunner: async (_sys, msgs) => {
      r2 += 1;
      const last = msgs.at(-1);
      if (last?.role === 'tool') {
        for (const res of last.results) allowedOuts[res.callId] = res.output;
      }
      if (r2 === 1) {
        return {
          text: '',
          thinking: '',
          toolCalls: [
            { id: 'batch-dry', name: 'batch_edit_slides', args: { dryRun: true, replacements: [{ oldString: '#165DFF', newString: '#0F766E' }] } },
          ],
        };
      }
      if (r2 === 2) {
        assert.ok(project.slides[0].sectionHtml.includes('#165DFF'), 'dryRun must not mutate HTML');
        return {
          text: '',
          thinking: '',
          toolCalls: [
            {
              id: 'tok-apply',
              name: 'update_theme_tokens',
              args: {
                tokens: { '--accent': '#0F766E' },
                syncInlineColors: true,
              },
            },
            {
              id: 'batch-apply',
              name: 'batch_edit_slides',
              args: {
                replacements: [{ oldString: '#165DFF', newString: '#0F766E' }],
              },
            },
          ],
        };
      }
      return { text: '已更新整套主色为翡翠绿。', thinking: '', toolCalls: [] };
    },
  });
  assert.equal(allowedOuts['batch-dry']?.ok, true);
  assert.equal(allowedOuts['batch-dry']?.dryRun, true);
  assert.equal(allowedOuts['batch-dry']?.totalReplacements, 4);
  assert.equal(allowedOuts['tok-apply']?.ok, true);
  assert.equal(allowedOuts['batch-apply']?.ok, true);
  assert.equal(project.outline.themeOverrides?.['--accent'], '#0F766E');
  assert.ok(project.slides[0].sectionHtml.includes('#0F766E'));
  assert.ok(project.slides[1].sectionHtml.includes('#0F766E'));
});

test('Wave 3: read_slide base64 redaction round-trips cleanly, compaction folds toolCalls.args while keeping thoughtSignature, and _rawArgs / empty edit_slide are rejected', async () => {
  // 1. Redaction round-trip (>= 512 base64 chars)
  const bigBase64 = 'A'.repeat(600);
  const srcHtml = `<section><img src="data:image/png;base64,${bigBase64}" /><p>旧标题</p></section>`;
  const redacted = redactBulkySlideHtml(srcHtml);
  assert.equal(redacted.redactedCount, 1);
  assert.ok(!redacted.html.includes(bigBase64));
  assert.ok(redacted.html.includes('__STUDIO_REDACTED_'));
  assert.equal(restoreRedactedSlideHtml(redacted.html), srcHtml);

  // Surgical edit on redacted HTML transparently restores full data URI on save
  const edited = applySurgicalSectionEdits(srcHtml, [
    {
      oldString: redacted.html.slice(redacted.html.indexOf('<img'), redacted.html.indexOf('</section>')),
      newString: redacted.html
        .slice(redacted.html.indexOf('<img'), redacted.html.indexOf('</section>'))
        .replace('旧标题', '新标题'),
    },
  ]);
  assert.equal(edited.ok, true);
  if (edited.ok) {
    assert.ok(edited.html.includes(bigBase64));
    assert.ok(edited.html.includes('新标题'));
  }

  // 2. Compaction folds bulky assistant.toolCalls[].args AND mirrors geminiParts while preserving thoughtSignature
  const hugeHtml = `<section>${'x'.repeat(3500)}</section>`;
  const msgs: AgentMessage[] = [
    { role: 'user', text: '生成页面' },
    {
      role: 'assistant',
      text: '',
      thinking: '先写第一页',
      toolCalls: [{ id: 'c1', name: 'write_slide', args: { slideNumber: 1, sectionHtml: hugeHtml } }],
      geminiParts: [
        { thought: true, text: '先写第一页', thoughtSignature: 'sig-thought-keep' },
        {
          functionCall: { name: 'write_slide', args: { slideNumber: 1, sectionHtml: hugeHtml } },
          thoughtSignature: 'sig-fn-keep',
        },
      ],
    },
    { role: 'tool', results: [{ callId: 'c1', name: 'write_slide', output: { ok: true } }] },
    { role: 'assistant', text: '继续', thinking: '', toolCalls: [{ id: 'c2', name: 'get_deck_status', args: {} }] },
    { role: 'tool', results: [{ callId: 'c2', name: 'get_deck_status', output: { ok: true } }] },
    { role: 'assistant', text: '继续2', thinking: '', toolCalls: [{ id: 'c3', name: 'get_deck_status', args: {} }] },
    { role: 'tool', results: [{ callId: 'c3', name: 'get_deck_status', output: { ok: true } }] },
    { role: 'assistant', text: '继续3', thinking: '', toolCalls: [{ id: 'c4', name: 'get_deck_status', args: {} }] },
    { role: 'tool', results: [{ callId: 'c4', name: 'get_deck_status', output: { ok: true } }] },
    { role: 'assistant', text: '完成', thinking: '', toolCalls: [] },
  ];
  const compacted = compactAgentMessagesIfNeeded(msgs, { triggerChars: 1000, keepRecentMessages: 4 });
  assert.ok(compacted.compactedCount >= 1);
  const foldedAssistant = compacted.messages[1];
  assert.equal(foldedAssistant.role, 'assistant');
  if (foldedAssistant.role === 'assistant') {
    const argHtml = String(foldedAssistant.toolCalls?.[0]?.args?.sectionHtml ?? '');
    assert.ok(argHtml.includes('历史已折叠'), `expected compacted args placeholder, got: ${argHtml}`);
    assert.equal(foldedAssistant.geminiParts?.[0]?.thoughtSignature, 'sig-thought-keep');
    assert.equal(foldedAssistant.geminiParts?.[1]?.thoughtSignature, 'sig-fn-keep');
    const fnCall = foldedAssistant.geminiParts?.[1]?.functionCall as { args?: { sectionHtml?: string } };
    assert.ok(String(fnCall?.args?.sectionHtml ?? '').includes('历史已折叠'));
  }

  // 3. _rawArgs & empty no-op edit_slide are rejected cleanly; checkNudges runs BEFORE repairNudges after post-repair edit
  const project = createBaseProject('wave3-guards-nudges');
  project.phase = 'ready';
  project.outline = {
    projectName: '质检顺序测试',
    brandName: '测试组',
    audience: '客户',
    positioning: '定位',
    coreBase: '底座',
    boundaries: [],
    styleId: 'azure-white',
    talkSec: 300,
    qaSec: 300,
    slides: [
      { id: 'g1', chapter: '一', title: '页1', layoutId: 'cover', conclusion: 'c1', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 60 },
    ],
  };
  project.slides = [
    { id: 'g1', layoutId: 'cover', chapter: '一', title: '页1', conclusion: 'c1', status: 'done', budgetSec: 60, sectionHtml: '<section><h1>页1</h1><p>溢出长文案</p></section>' },
  ];
  let inspectCalls = 0;
  const host = createMockHost(project, {
    inspectImpl: async () => {
      inspectCalls += 1;
      const bad = inspectCalls === 1;
      return {
        report: {
          checkedAt: '2026-12-08T00:00:00Z',
          total: 1,
          ok: !bad,
          problems: bad ? [{ slide: 1, label: 'P01', why: '文字溢出', text: '溢出长文案' }] : [],
          residue: [],
          warnings: [],
        },
        slotSizes: {},
      };
    },
  }).host;

  const toolOuts: Record<string, Record<string, unknown>> = {};
  const nudgesSeen: string[] = [];
  let turnNo = 0;
  await runStudioAgent({
    host,
    mode: 'build-deck',
    userPrompt: '质检并修复',
    disableSessionReuse: true,
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
    turnRunner: async (_sys, msgs) => {
      turnNo += 1;
      const last = msgs.at(-1);
      if (last?.role === 'tool') {
        for (const r of last.results) toolOuts[r.callId] = r.output;
      } else if (last?.role === 'user' && turnNo > 1) {
        nudgesSeen.push(last.text);
      }
      if (turnNo === 1) {
        return {
          text: '',
          thinking: '',
          toolCalls: [
            { id: 'bad-raw', name: 'edit_slide', args: { _rawArgs: '{broken json' } },
            { id: 'empty-edit', name: 'edit_slide', args: { slideNumber: 1 } },
            { id: 'chk-1', name: 'check_deck_layout', args: {} },
          ],
        };
      }
      if (turnNo === 2) {
        // Edit slide to fix overflow, then return text WITHOUT re-checking -> must trigger check_deck_layout nudge (NOT stale repair nudge!)
        return {
          text: '',
          thinking: '',
          toolCalls: [
            { id: 'fix-1', name: 'edit_slide', args: { slideNumber: 1, edits: [{ oldString: '溢出长文案', newString: '精简文案' }] } },
          ],
        };
      }
      if (turnNo === 3) {
        return { text: '已经改好了', thinking: '', toolCalls: [] };
      }
      if (turnNo === 4) {
        return {
          text: '',
          thinking: '',
          toolCalls: [{ id: 'chk-2', name: 'check_deck_layout', args: {} }],
        };
      }
      return { text: '复检通过。', thinking: '', toolCalls: [] };
    },
  });
  assert.equal(toolOuts['bad-raw']?.ok, false);
  assert.equal(toolOuts['empty-edit']?.ok, false);
  assert.equal(inspectCalls, 2);
  assert.ok(
    nudgesSeen.some((n) => n.includes('尚未执行最新一轮 `check_deck_layout`')),
    `expected re-check nudge before repair nudge, got: ${JSON.stringify(nudgesSeen)}`,
  );
  assert.ok(
    !nudgesSeen.some((n) => n.includes('仍有 1 处版面问题未消除')),
    'must not fire stale repair nudge while dirtySinceLastCheck is true',
  );
});

test('Wave 4: saveStudioProject deduplicates active session messages on disk and loadStudioProject re-hydrates losslessly, and runPool continueOnError isolates failures', async () => {
  const project = createBaseProject('wave4-dedup-session');
  project.messages = [
    { id: 'm1', role: 'user', text: '你好', createdAt: '2026-12-08T00:00:00Z' },
    { id: 'm2', role: 'assistant', text: '已收到', createdAt: '2026-12-08T00:00:01Z' },
  ];
  project.activeSessionId = 'sess-active';
  project.sessions = [
    { id: 'sess-active', title: '当前对话', createdAt: '2026-12-08T00:00:00Z', updatedAt: '2026-12-08T00:00:01Z', messages: project.messages },
    { id: 'sess-old', title: '历史对话', createdAt: '2026-12-07T00:00:00Z', updatedAt: '2026-12-07T00:00:01Z', messages: [{ id: 'old1', role: 'user', text: '旧消息', createdAt: '2026-12-07T00:00:00Z' }] },
  ];
  await saveStudioProject(project);

  // Raw JSON on disk stores empty [] on active session while keeping archived sessions intact
  const rawJson = JSON.parse(await readFile(path.join(studioProjectDir(project.id), 'project.json'), 'utf8')) as StudioProject;
  const rawActive = rawJson.sessions!.find((s) => s.id === 'sess-active')!;
  const rawOld = rawJson.sessions!.find((s) => s.id === 'sess-old')!;
  assert.equal(rawActive.messages.length, 0);
  assert.equal(rawOld.messages.length, 1);

  // Loading re-hydrates active session messages from top-level project.messages
  const loaded = await loadStudioProject(project.id);
  assert.ok(loaded);
  assert.equal(loaded!.messages.length, 2);
  assert.equal(loaded!.sessions!.find((s) => s.id === 'sess-active')!.messages.length, 2);
  assert.equal(loaded!.sessions!.find((s) => s.id === 'sess-old')!.messages.length, 1);

  // runPool with continueOnError finishes all items despite one failure and clamps concurrency <= 0
  const visited: number[] = [];
  await runPool(
    [1, 2, 3],
    0,
    async (n) => {
      visited.push(n);
      if (n === 2) throw new Error('boom-2');
    },
    undefined,
    { continueOnError: true },
  );
  assert.deepEqual(visited, [1, 2, 3]);
});

test('Direct in-place mid-deck insert: patch_outline(insert) + same-turn generate_slides_batch inserts & focuses directly in place, blocks duplicate manage_slides(insert), and honors explicit outline-only opt-out', async () => {
  // Part A: Default direct in-place insertion at P02..P03 (between P01 and old P02) without stopping for outline confirmation
  const project = createBaseProject('inc-direct-mid-insert');
  project.phase = 'ready';
  project.outline = {
    projectName: '智慧校园汇报',
    brandName: '星湾云',
    audience: '校领导',
    positioning: '全校 AI 底座',
    coreBase: '零幻觉',
    boundaries: [],
    styleId: 'azure-white',
    talkSec: 600,
    qaSec: 300,
    slides: [
      { id: 's1', chapter: '一', title: '开篇封面', layoutId: 'cover', conclusion: '总览', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 45 },
      { id: 's2', chapter: '二', title: '核心架构', layoutId: 'auto', conclusion: '三层架构', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 60 },
      { id: 's3', chapter: '三', title: '总结收尾', layoutId: 'closing', conclusion: '试点落地', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 30 },
    ],
  };
  project.slides = project.outline.slides.map((s) => ({
    id: s.id,
    layoutId: s.layoutId,
    chapter: s.chapter,
    title: s.title,
    conclusion: s.conclusion,
    status: 'done',
    sectionHtml: `<section data-orig="${s.id}"><h1>${s.title}</h1></section>`,
    outlineSpecHash: slideOutlineSpecHash('azure-white', s),
    budgetSec: s.budgetSec,
  }));

  const { host: baseHost, focusedSlides } = createMockHost(project);
  const generatedIndices: number[] = [];
  const placeholderSnapshots: Array<{ len: number; atIndex1Status?: string; atIndex2Status?: string; atIndex3Id?: string }> = [];
  const host: StudioAgentHost = {
    ...baseHost,
    generateSingleSlideFromSpec: async ({ slideIndex, slideSpec }) => {
      generatedIndices.push(slideIndex);
      if (placeholderSnapshots.length === 0) {
        placeholderSnapshots.push({
          len: project.slides.length,
          atIndex1Status: project.slides[1]?.status,
          atIndex2Status: project.slides[2]?.status,
          atIndex3Id: project.slides[3]?.id,
        });
      }
      return {
        sectionHtml: `<section data-inserted="${slideSpec.id}"><h1>${slideSpec.title}</h1></section>`,
      };
    },
    inspectDeck: async () => ({
      report: {
        checkedAt: new Date().toISOString(),
        total: project.slides.length,
        ok: true,
        problems: [],
        residue: [],
        warnings: [],
      },
      slotSizes: {},
    }),
  };

  const toolOuts: Record<string, Record<string, unknown>> = {};
  let turnNo = 0;

  const reply = await runStudioAgent({
    host,
    mode: 'chat',
    activeSlideIndex: 0, // User is standing on P01 while asking to insert after P01
    userPrompt: '在 P01 后面直接插入 2 页：业务痛点与教学场景',
    disableSessionReuse: true,
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
    turnRunner: async (_sys, messages) => {
      turnNo += 1;
      for (const m of messages) {
        if (m.role === 'tool') {
          for (const r of m.results) toolOuts[r.callId] = r.output;
        }
      }
      if (turnNo === 1) {
        return {
          text: '',
          thinking: '',
          toolCalls: [
            {
              id: 'p-ins',
              name: 'patch_outline',
              args: {
                ops: [
                  {
                    op: 'insert',
                    slideNumber: 2,
                    slide: { chapter: '一', title: '教学核心痛点', layoutId: 'auto', conclusion: '直击效率卡点', pointsMarkdown: '- 笔记耗时', budgetSec: 60 },
                  },
                  {
                    op: 'insert',
                    slideNumber: 3,
                    slide: { chapter: '一', title: '课堂典型场景', layoutId: 'auto', conclusion: '覆盖各校区', pointsMarkdown: '- 实时速记', budgetSec: 60 },
                  },
                ],
              },
            },
            // Duplicate manage_slides(insert) in the same turn must still be blocked
            { id: 'dup-insert', name: 'manage_slides', args: { action: 'insert', slideNumber: 2, title: '重复页' } },
            // Same-turn generate_slides_batch for newly inserted pages MUST succeed directly in place!
            { id: 'direct-batch', name: 'generate_slides_batch', args: { slideNumbers: [2, 3] } },
          ],
        };
      }
      if (turnNo === 2) {
        return {
          text: '',
          thinking: '',
          toolCalls: [
            { id: 'qa-new', name: 'check_deck_layout', args: { slideNumbers: [2, 3] } },
            // Verify post-generation edit_slide on newly inserted P02 is allowed even though activeSlideIndex is 0
            {
              id: 'edit-new',
              name: 'edit_slide',
              args: {
                slideNumber: 2,
                edits: [
                  {
                    oldString: '<h1>教学核心痛点</h1>',
                    newString: '<h1>教学核心痛点精修</h1>',
                  },
                ],
              },
            },
          ],
        };
      }
      return { text: '已在 P02、P03 原位插入并生成完毕。', thinking: '', toolCalls: [] };
    },
  });

  assert.equal(toolOuts['p-ins']?.ok, true);
  assert.deepEqual(toolOuts['p-ins']?.insertedSlideNumbers, [2, 3]);
  assert.match(String(toolOuts['p-ins']?.nextStepHint ?? ''), /无需等待确认.*generate_slides_batch/);
  assert.equal(toolOuts['dup-insert']?.ok, false);
  assert.match(String(toolOuts['dup-insert']?.error ?? ''), /防重复插页保护/);
  assert.equal(toolOuts['direct-batch']?.ok, true);
  assert.equal(toolOuts['edit-new']?.ok, true, 'post-generation repair on newly inserted P02 must not be blocked by active-slide guard');

  // Placeholders must have been placed directly at indices 1 and 2 BEFORE generation started, shifting old s2 to index 3!
  assert.deepEqual(placeholderSnapshots[0], {
    len: 5,
    atIndex1Status: 'generating',
    atIndex2Status: 'generating',
    atIndex3Id: 's2',
  });
  assert.deepEqual(generatedIndices, [1, 2], 'must generate ONLY at the exact insertion indices [1, 2]');
  assert.equal(focusedSlides[0], 1, 'canvas focus must jump immediately to the first inserted slide index (P02)');
  assert.deepEqual(
    project.slides.map((s) => s.title),
    ['开篇封面', '教学核心痛点', '课堂典型场景', '核心架构', '总结收尾'],
  );
  assert.ok(project.slides[0].sectionHtml.includes('data-orig="s1"') && project.slides[0].sectionHtml.includes('data-label="01 开篇封面"'), 'P01 content preserved & page label reconciled');
  assert.ok(project.slides[3].sectionHtml.includes('data-orig="s2"') && project.slides[3].sectionHtml.includes('data-label="04 核心架构"'), 'shifted old P02 content preserved & page label updated to 04');
  assert.ok(project.slides[4].sectionHtml.includes('data-orig="s3"') && project.slides[4].sectionHtml.includes('data-label="05 总结收尾"'), 'shifted old P03 content preserved & page label updated to 05');
  assert.ok(project.slides[1].sectionHtml.includes('教学核心痛点精修'));
  assert.equal(reply.kind, 'deck-ready');
  assert.deepEqual(reply.delivery, {
    scope: 'incremental',
    slideIds: [project.slides[1].id, project.slides[2].id],
    slideNumbers: [2, 3],
    totalSlides: 5,
  });

  // Part B: Explicit outline-only request ("先改大纲暂不生成") still stops for confirmation & emits outline-ready
  const optOutProject = createBaseProject('inc-explicit-outline-only');
  optOutProject.phase = 'ready';
  optOutProject.outline = {
    ...project.outline,
    slides: project.outline.slides.slice(0, 2).map((s) => ({ ...s })),
  };
  optOutProject.slides = optOutProject.outline.slides.map((s) => ({
    id: s.id,
    layoutId: s.layoutId,
    chapter: s.chapter,
    title: s.title,
    conclusion: s.conclusion,
    status: 'done',
    sectionHtml: `<section data-orig="${s.id}"><h1>${s.title}</h1></section>`,
    outlineSpecHash: slideOutlineSpecHash('azure-white', s),
    budgetSec: s.budgetSec,
  }));
  const { host: optOutHost } = createMockHost(optOutProject);
  const optOutOuts: Record<string, Record<string, unknown>> = {};
  let optOutTurn = 0;
  const optOutReply = await runStudioAgent({
    host: optOutHost,
    mode: 'chat',
    editScope: 'all-slides',
    userPrompt: '先改一下大纲，在后面加 1 页报价方案，暂不生成页面',
    disableSessionReuse: true,
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
    turnRunner: async (_sys, messages) => {
      optOutTurn += 1;
      for (const m of messages) {
        if (m.role === 'tool') {
          for (const r of m.results) optOutOuts[r.callId] = r.output;
        }
      }
      if (optOutTurn === 1) {
        return {
          text: '',
          thinking: '',
          toolCalls: [
            {
              id: 'p-only',
              name: 'patch_outline',
              args: {
                ops: [{ op: 'insert', slideNumber: 3, slide: { chapter: '三', title: '报价方案', layoutId: 'auto', conclusion: '清晰透明', pointsMarkdown: '- 订阅制', budgetSec: 60 } }],
              },
            },
            { id: 'blocked-batch', name: 'generate_slides_batch', args: { slideNumbers: [3] } },
          ],
        };
      }
      return { text: '已先写入大纲，待您确认后再生成。', thinking: '', toolCalls: [] };
    },
  });
  assert.equal(optOutOuts['p-only']?.ok, true);
  assert.equal(optOutOuts['blocked-batch']?.ok, false);
  assert.match(String(optOutOuts['blocked-batch']?.error ?? ''), /大纲优先保护已拦截/);
  assert.equal(optOutProject.slides.length, 2);
  assert.equal(optOutReply.kind, 'outline-ready');

  // Part C: StudioSlideJobs.accept immediately splices generating placeholder at mid-deck insertion index,
  // focuses that index, and marks job.incremental = true even in chat mode without incrementalSlideNumbers
  const jobProject = createBaseProject('inc-job-mid-placeholder');
  jobProject.phase = 'ready';
  const origSpecs = [
    { id: 'j1', layoutId: 'cover', chapter: '一', title: '封面', conclusion: 'k1', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 45 },
    { id: 'j-mid', layoutId: 'auto', chapter: '一', title: '中间插入页', conclusion: 'k-mid', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 60 },
    { id: 'j2', layoutId: 'auto', chapter: '二', title: '架构页', conclusion: 'k2', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 60 },
  ];
  jobProject.outline = { ...project.outline, slides: origSpecs };
  jobProject.slides = [origSpecs[0], origSpecs[2]].map((s) => ({
    id: s.id,
    layoutId: s.layoutId,
    chapter: s.chapter,
    title: s.title,
    conclusion: s.conclusion,
    status: 'done',
    sectionHtml: `<section data-orig="${s.id}"><h1>${s.title}</h1></section>`,
    outlineSpecHash: slideOutlineSpecHash('azure-white', s),
    budgetSec: s.budgetSec,
  }));
  const { host: jobHost, focusedSlides: jobFocused } = createMockHost(jobProject);
  const jobs = new StudioSlideJobs(
    {
      host: jobHost,
      mode: 'chat',
      activeSlideIndex: 0,
      userPrompt: '在 P01 后面插入一页中间插入页',
      signal: new AbortController().signal,
      onTurnUpdate: () => {},
    },
    async (call) => {
      jobProject.slides[1].status = 'done';
      jobProject.slides[1].sectionHtml = '<section data-mid="done"><h1>中间插入页</h1></section>';
      return { callId: call.id, name: call.name, output: { ok: true } };
    },
  );
  const ack = await jobs.accept({ id: 'mid-job', name: 'generate_slides_batch', args: { slideNumbers: [2] } });
  assert.equal(ack.output.ok, true);
  assert.equal(jobs.job?.incremental, true, 'mid-deck insertion in chat mode must be tagged incremental so QA checks only new slide');
  assert.equal(jobProject.slides.length, 3, 'accept() must immediately splice placeholder into project.slides');
  assert.equal(jobProject.slides[1].id, 'j-mid');
  assert.equal(jobProject.slides[1].status, 'generating', 'placeholder must appear directly at index 1 (P02) before worker starts');
  assert.equal(jobProject.slides[2].id, 'j2', 'old P02 must shift cleanly to index 2 (P03)');
  assert.equal(jobFocused[0], 1, 'canvas focus must jump immediately to insertion index 1 (P02)');
  jobs.notifyPlannerIdle();
  await jobs.join();
  assert.equal(jobProject.slides[1].status, 'done');
});

test('Incremental add-pages Stage 2: onlyPending clamps batch generation & QA to new pages, protects existing slides, emits deck-ready, and focuses first new slide', async () => {
  const project = createBaseProject('inc-stage2-build-pending');
  project.phase = 'ready';
  project.outline = {
    projectName: '智慧校园汇报',
    brandName: '星湾云',
    audience: '校领导',
    positioning: '全校 AI 底座',
    coreBase: '零幻觉',
    boundaries: [],
    styleId: 'azure-white',
    talkSec: 600,
    qaSec: 300,
    slides: [
      { id: 's1', chapter: '一', title: '开篇封面', layoutId: 'cover', conclusion: '总览', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 45 },
      { id: 's2', chapter: '二', title: '核心架构', layoutId: 'auto', conclusion: '三层架构', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 60 },
      { id: 's3', chapter: '三', title: '商业化交付模式', layoutId: 'auto', conclusion: '分层订阅', pointsMarkdown: '- 标准版', visualBrief: '', speakerIntent: '', budgetSec: 60 },
      { id: 's4', chapter: '三', title: '报价与 ROI 测算', layoutId: 'auto', conclusion: '一年回本', pointsMarkdown: '- ROI', visualBrief: '', speakerIntent: '', budgetSec: 60 },
    ],
  };
  project.slides = project.outline.slides.slice(0, 2).map((s) => ({
    id: s.id,
    layoutId: s.layoutId,
    chapter: s.chapter,
    title: s.title,
    conclusion: s.conclusion,
    status: 'done',
    sectionHtml: `<section data-untouched="${s.id}"><h1>${s.title}</h1></section>`,
    cards: {
      guidance: { headline: `保留-${s.id}`, flow: ['保留'], keyFacts: [], transition: '' },
      verbatim: { script: `原稿-${s.id}`, forSec: 45, forChars: 120 },
    },
    outlineSpecHash: slideOutlineSpecHash('azure-white', s),
    budgetSec: s.budgetSec,
  }));

  const generatedIndices: number[] = [];
  const inspectedVisibleSlides: Array<number[] | undefined> = [];
  const { host: baseHost, focusedSlides } = createMockHost(project);
  const host: StudioAgentHost = {
    ...baseHost,
    generateSingleSlideFromSpec: async ({ slideIndex, slideSpec }) => {
      generatedIndices.push(slideIndex);
      return {
        sectionHtml: `<section data-new="${slideSpec.id}"><h1>${slideSpec.title}</h1></section>`,
        cards: {
          guidance: { headline: slideSpec.title, flow: ['新增要点'], keyFacts: [], transition: '' },
          verbatim: { script: `新增讲稿-${slideSpec.id}`, forSec: 60, forChars: 180 },
        },
      };
    },
    inspectDeck: async (opts) => {
      inspectedVisibleSlides.push(opts?.onlyVisibleSlides);
      return {
        report: {
          checkedAt: new Date().toISOString(),
          total: project.slides.length,
          ok: true,
          problems: [],
          residue: [],
          warnings: [],
        },
        slotSizes: {},
      };
    },
  };

  const toolOuts: Record<string, Record<string, unknown>> = {};
  let turnNo = 0;
  const reply = await runStudioAgent({
    host,
    mode: 'build-deck',
    incrementalSlideNumbers: [3, 4],
    userPrompt: '请仅生成 P03、P04 新增页',
    disableSessionReuse: true,
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
    turnRunner: async (_sys, messages) => {
      turnNo += 1;
      for (const m of messages) {
        if (m.role === 'tool') {
          for (const r of m.results) toolOuts[r.callId] = r.output;
        }
      }
      if (turnNo === 1) {
        return {
          text: '',
          thinking: '',
          // Intentionally omit slideNumbers -> must still clamp strictly to [3, 4]!
          toolCalls: [{ id: 'inc-batch', name: 'generate_slides_batch', args: {} }],
        };
      }
      if (turnNo === 2) {
        return {
          text: '',
          thinking: '',
          toolCalls: [
            // Attempt to touch untouched P01 -> must be rejected by incremental mutation guard!
            { id: 'bad-edit-p1', name: 'edit_slide', args: { slideNumber: 1, edits: [{ oldString: '开篇封面', newString: '篡改封面' }] } },
            // Omit slideNumbers on check_deck_layout -> must auto-scope to [3, 4]!
            { id: 'inc-qa', name: 'check_deck_layout', args: {} },
          ],
        };
      }
      return { text: '已完成新增 P03、P04 生成与质检。', thinking: '', toolCalls: [] };
    },
  });

  assert.deepEqual(generatedIndices.sort((a, b) => a - b), [2, 3], 'must generate ONLY P03 and P04');
  assert.equal(project.slides.length, 4);
  assert.ok(project.slides[0].sectionHtml.includes('data-untouched="s1"'));
  assert.ok(project.slides[0].sectionHtml.includes('<h1>开篇封面</h1>'));
  assert.ok(!project.slides[0].sectionHtml.includes('篡改封面'));
  assert.ok(project.slides[1].sectionHtml.includes('data-untouched="s2"'));
  assert.ok(project.slides[1].sectionHtml.includes('<h1>核心架构</h1>'));
  assert.equal(project.slides[0].cards?.verbatim.script, '原稿-s1');
  assert.ok(project.slides[2].sectionHtml.includes('data-new="s3"'));
  assert.ok(project.slides[3].sectionHtml.includes('data-new="s4"'));
  assert.equal(toolOuts['bad-edit-p1']?.ok, false);
  assert.match(String(toolOuts['bad-edit-p1']?.error ?? ''), /增量构建保护已拦截/);
  assert.deepEqual(inspectedVisibleSlides, [[3, 4]], 'QA must auto-scope strictly to new pages [3, 4]');
  assert.equal(reply.kind, 'deck-ready');
  assert.equal(focusedSlides[focusedSlides.length - 1], 2, 'must settle focus on first newly generated slide (P03)');

  // Also verify StudioService.generateDeck(false, { onlyPending: true }) forwards exact incrementalSlideNumbers
  // and returns cleanly when no pending pages remain.
  const svcProj = createBaseProject('inc-svc-only-pending');
  svcProj.phase = 'ready';
  svcProj.outline = JSON.parse(JSON.stringify(project.outline));
  svcProj.slides = JSON.parse(JSON.stringify(project.slides.slice(0, 2)));
  await saveStudioProject(svcProj);

  const seenIncrementalArgs: Array<number[] | undefined> = [];
  const svc = new StudioService({
    agentRunner: async (p) => {
      seenIncrementalArgs.push(p.incrementalSlideNumbers);
      // Mark the pending slides done to verify subsequent no-op call
      for (const n of p.incrementalSlideNumbers ?? []) {
        const spec = p.host.project.outline!.slides[n - 1];
        p.host.project.slides.push({
          id: spec.id,
          layoutId: spec.layoutId,
          chapter: spec.chapter,
          title: spec.title,
          conclusion: spec.conclusion,
          status: 'done',
          sectionHtml: `<section>${spec.title}</section>`,
          budgetSec: spec.budgetSec,
        });
      }
      return {
        id: 'inc-reply-1',
        role: 'assistant',
        createdAt: new Date().toISOString(),
        text: 'ok',
        kind: 'deck-ready',
      };
    },
  });
  await svc.openProject(svcProj.id);
  await svc.generateDeck(false, { onlyPending: true });
  assert.deepEqual(seenIncrementalArgs, [[3, 4]]);

  // Second call when all pages are done must be a clean no-op without invoking agentRunner
  await svc.generateDeck(false, { onlyPending: true });
  assert.equal(seenIncrementalArgs.length, 1);
});

test('StudioService records undo checkpoint when an Agent turn fails or aborts after mutating slides/outline', async () => {
  // 1. Editing existing slides: Agent edits P01 then throws an unhandled error on the next step
  const project = createBaseProject('failed-turn-undo-slides');
  project.phase = 'ready';
  project.outline = {
    projectName: '失败撤回测试',
    brandName: '测试组',
    audience: '客户',
    positioning: '定位',
    coreBase: '底座',
    boundaries: [],
    styleId: 'azure-white',
    talkSec: 300,
    qaSec: 300,
    slides: [
      { id: 'fu1', chapter: '一', title: '原页1', layoutId: 'cover', conclusion: 'c1', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 45 },
      { id: 'fu2', chapter: '二', title: '原页2', layoutId: 'cards-3', conclusion: 'c2', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 60 },
    ],
  };
  project.slides = project.outline.slides.map((s) => ({
    id: s.id,
    layoutId: s.layoutId,
    chapter: s.chapter,
    title: s.title,
    conclusion: s.conclusion,
    status: 'done',
    budgetSec: s.budgetSec,
    sectionHtml: `<section><h1>${s.title}</h1><p>初始文案</p></section>`,
  }));
  await saveStudioProject(project);
  await writeDeckHtmlFromProject(project);

  let mode: 'edit-then-fail' | 'fail-without-edit' | 'edit-then-abort' = 'edit-then-fail';
  const svc = new StudioService({
    agentRunner: (params) =>
      runStudioAgent({
        ...params,
        disableSessionReuse: true,
        turnRunner: async (_sys, msgs) => {
          if (mode === 'fail-without-edit') {
            throw new Error('上游 API 503 不可用');
          }
          if (msgs.at(-1)?.role === 'tool') {
            if (mode === 'edit-then-abort') {
              const abortErr = new Error('The operation was aborted');
              abortErr.name = 'AbortError';
              throw abortErr;
            }
            throw new Error('模型响应中断（socket hang up）');
          }
          return {
            text: '',
            thinking: '',
            toolCalls: [
              {
                id: `edit-${mode}`,
                name: 'edit_slide',
                args: { slideNumber: 1, edits: [{ oldString: '初始文案', newString: '半成品错误修改' }] },
              },
            ],
          };
        },
      }),
  });
  svc.project = project;

  await svc.sendChat({ prompt: '修改第一页文案', activeSlideIndex: 0 });
  assert.ok(project.slides[0].sectionHtml.includes('半成品错误修改'));
  const failedMsg = project.messages.at(-1)!;
  assert.equal(failedMsg.role, 'assistant');
  assert.equal(failedMsg.runStatus, 'error');

  const viewAfterFail = (await svc.state()).project!;
  assert.deepEqual(
    viewAfterFail.undoableTurns?.[failedMsg.id],
    { changedSlides: 1 },
    'failed turn that mutated slides must expose an undo checkpoint',
  );

  // Undo restores P01 cleanly and marks reverted
  const undone = await svc.undoAgentTurn(failedMsg.id);
  assert.equal(undone, true);
  assert.ok(project.slides[0].sectionHtml.includes('初始文案'));
  assert.deepEqual((await svc.state()).project!.undoableTurns?.[failedMsg.id], {
    changedSlides: 1,
    reverted: true,
  });

  // 2. Failed turn WITHOUT any mutations must NOT create an undo checkpoint
  mode = 'fail-without-edit';
  await svc.sendChat({ prompt: '再试一次', activeSlideIndex: 0 });
  const pureFailMsg = project.messages.at(-1)!;
  assert.equal(pureFailMsg.runStatus, 'error');
  assert.equal(
    (await svc.state()).project!.undoableTurns?.[pureFailMsg.id],
    undefined,
    'failed turn with zero mutations must not expose an undo checkpoint',
  );

  // 3. Aborted turn after mutating P01 must also expose an undo checkpoint
  mode = 'edit-then-abort';
  await svc.sendChat({ prompt: '继续改第一页', activeSlideIndex: 0 });
  assert.ok(project.slides[0].sectionHtml.includes('半成品错误修改'));
  const stoppedMsg = project.messages.at(-1)!;
  assert.equal(stoppedMsg.runStatus, 'stopped');
  assert.deepEqual((await svc.state()).project!.undoableTurns?.[stoppedMsg.id], { changedSlides: 1 });
  assert.equal(await svc.undoAgentTurn(stoppedMsg.id), true);
  assert.ok(project.slides[0].sectionHtml.includes('初始文案'));
});

test('StudioService records undo checkpoint when failed turn starts from 0 slides (partial generation or outline edit)', async () => {
  const project = createBaseProject('failed-turn-undo-zero-slides');
  project.phase = 'outline';
  project.outline = {
    projectName: '初始大纲标题',
    brandName: '测试组',
    audience: '客户',
    positioning: '定位',
    coreBase: '底座',
    boundaries: [],
    styleId: 'azure-white',
    talkSec: 300,
    qaSec: 300,
    slides: [
      { id: 'z1', chapter: '一', title: '封面', layoutId: 'cover', conclusion: 'c1', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 45 },
      { id: 'z2', chapter: '二', title: '架构', layoutId: 'cards-3', conclusion: 'c2', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 60 },
    ],
  };
  project.slides = [];
  await saveStudioProject(project);

  // Case A: Agent modifies outline while slides.length === 0, then throws
  const svcOutline = new StudioService({
    agentRunner: async (params) => {
      params.host.project.outline!.projectName = '被改坏的大纲标题';
      await params.host.saveProject();
      throw new Error('修改大纲后网络断开');
    },
  });
  svcOutline.project = project;

  await svcOutline.sendChat({ prompt: '调整大纲标题' });
  assert.equal(project.outline?.projectName, '被改坏的大纲标题');
  const outlineErrMsg = project.messages.at(-1)!;
  assert.equal(outlineErrMsg.runStatus, 'error');
  assert.deepEqual((await svcOutline.state()).project!.undoableTurns?.[outlineErrMsg.id], { changedSlides: 0 });
  assert.equal(await svcOutline.undoAgentTurn(outlineErrMsg.id), true);
  assert.equal(project.outline?.projectName, '初始大纲标题');

  // Case B: First-time generateDeck generates 1 slide out of 2, then throws
  const svcDeck = new StudioService({
    agentRunner: async (params) => {
      const first = params.host.project.outline!.slides[0];
      params.host.project.slides = [
        {
          id: first.id,
          layoutId: first.layoutId,
          chapter: first.chapter,
          title: first.title,
          conclusion: first.conclusion,
          status: 'done',
          budgetSec: first.budgetSec,
          sectionHtml: '<section><h1>半成品封面</h1></section>',
        },
        {
          id: params.host.project.outline!.slides[1].id,
          layoutId: 'cards-3',
          chapter: '二',
          title: '架构',
          conclusion: 'c2',
          status: 'generating',
          budgetSec: 60,
          sectionHtml: '',
        },
      ];
      await params.host.writeDeckAndSyncCanvas('reload');
      throw new Error('第 2 页生成失败');
    },
  });
  svcDeck.project = project;

  await svcDeck.generateDeck();
  assert.equal(project.slides.length, 2);
  const deckErrMsg = project.messages.at(-1)!;
  assert.equal(deckErrMsg.runStatus, 'error');
  assert.deepEqual((await svcDeck.state()).project!.undoableTurns?.[deckErrMsg.id], { changedSlides: 2 });

  assert.equal(await svcDeck.undoAgentTurn(deckErrMsg.id), true);
  assert.equal(project.slides.length, 0);
  assert.equal(project.phase, 'outline');
});

test('Script revision history records manual edits, AI rewrites, and restores script without touching HTML canvas', async () => {
  const project = createBaseProject('script-rev-history');
  project.phase = 'ready';
  project.outline = {
    projectName: '讲稿修订历史测试',
    brandName: '测试组',
    audience: '客户',
    positioning: '定位',
    coreBase: '底座',
    boundaries: [],
    styleId: 'azure-white',
    talkSec: 300,
    qaSec: 300,
    slides: [
      { id: 'sr1', chapter: '一', title: '开篇封面', layoutId: 'cover', conclusion: 'c1', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 45 },
    ],
  };
  project.slides = [
    {
      id: 'sr1',
      layoutId: 'cover',
      chapter: '一',
      title: '开篇封面',
      conclusion: 'c1',
      status: 'done',
      budgetSec: 45,
      sectionHtml: '<section data-v="1"><h1>开篇封面</h1><p>初始画布</p></section>',
      cards: {
        guidance: { headline: '开场定调V1', flow: ['问候'], keyFacts: ['99%'], transition: '进入目录' },
        verbatim: { script: '各位好，这是第一版初始讲稿。' },
      },
    },
  ];
  await saveStudioProject(project);
  await writeDeckHtmlFromProject(project);

  const svc = new StudioService({
    cardsRewriter: async () => ({
      guidance: { headline: '开场定调V3-AI', flow: ['精简开场'], keyFacts: ['99%'], transition: '直入主题' },
      verbatim: { script: '大家好，这是 AI 精简后的第三版讲稿。' },
    }),
  });
  svc.project = project;

  // 1. Manual edit records V1 into scriptRevisions
  const okManual = await svc.updateSlideCards(0, {
    guidance: { headline: '开场定调V2-手改', flow: ['问候', '抛问题'], keyFacts: ['99%'], transition: '进入目录' },
    verbatim: { script: '各位老师好，这是手动修改后的第二版讲稿。' },
  });
  assert.equal(okManual, true);
  let view = (await svc.state()).project!;
  assert.equal(view.scriptRevisions?.sr1?.length, 1);
  assert.equal(view.scriptRevisions?.sr1?.[0].source, 'manual');
  assert.ok(view.scriptRevisions?.sr1?.[0].scriptPreview.includes('第一版初始讲稿'));

  // 2. AI quick rewrite records V2 into scriptRevisions
  const okRewrite = await svc.rewriteSlideCards(0, 'shorten');
  assert.equal(okRewrite, true);
  view = (await svc.state()).project!;
  assert.equal(view.scriptRevisions?.sr1?.length, 2);
  assert.equal(view.scriptRevisions?.sr1?.[1].source, 'ai');
  assert.ok(view.scriptRevisions?.sr1?.[1].scriptPreview.includes('第二版讲稿'));

  // 3. Canvas HTML is later edited to V2 — restoring V1 script MUST NOT overwrite canvas HTML!
  await svc.updateSectionHtml(0, '<section data-v="2"><h1>开篇封面</h1><p>最新画布文案</p></section>', '画布更新');
  const firstRevId = view.scriptRevisions!.sr1![0].revId;
  const fullDetail = svc.getScriptRevision('sr1', firstRevId);
  assert.equal(fullDetail?.cards.verbatim.script, '各位好，这是第一版初始讲稿。');

  const restored = await svc.restoreScriptRevision('sr1', firstRevId);
  assert.equal(restored, true);
  assert.equal(project.slides[0].cards?.verbatim.script, '各位好，这是第一版初始讲稿。');
  assert.ok(
    project.slides[0].sectionHtml.includes('最新画布文案'),
    'restoring a script revision must NEVER overwrite slide HTML',
  );
  // Pre-restore V3 snapshot was saved so restore itself can be undone
  const afterRestore = (await svc.state()).project!.scriptRevisions?.sr1 ?? [];
  assert.equal(afterRestore.length, 3);
  assert.equal(afterRestore[2].source, 'restore');
  assert.ok(afterRestore[2].scriptPreview.includes('第三版讲稿'));
});

test('Agent read_slide_scripts + edit_slide_scripts modifies scripts cleanly without touching HTML, records history, and supports undoAgentTurn', async () => {
  const project = createBaseProject('agent-script-editing');
  project.phase = 'ready';
  project.outline = {
    projectName: '右侧助手改讲稿测试',
    brandName: '测试组',
    audience: '高管',
    positioning: '定位',
    coreBase: '底座',
    boundaries: [],
    styleId: 'azure-white',
    talkSec: 300,
    qaSec: 300,
    slides: [
      { id: 'as1', chapter: '一', title: '开场页', layoutId: 'cover', conclusion: 'c1', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 45 },
      { id: 'as2', chapter: '二', title: '核心架构', layoutId: 'cards-3', conclusion: 'c2', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 60 },
    ],
  };
  project.slides = project.outline.slides.map((s, idx) => ({
    id: s.id,
    layoutId: s.layoutId,
    chapter: s.chapter,
    title: s.title,
    conclusion: s.conclusion,
    status: 'done',
    budgetSec: s.budgetSec,
    sectionHtml: `<section data-page="${idx + 1}"><h1>${s.title}</h1><p>画布固定文案${idx + 1}</p></section>`,
    cards: {
      guidance: { headline: `定调${idx + 1}`, flow: ['要点A'], keyFacts: [], transition: `去下一页${idx + 1}` },
      verbatim: { script: `这是第${idx + 1}页的旧版讲稿，里面包含旧术语。` },
    },
  }));
  await saveStudioProject(project);
  await writeDeckHtmlFromProject(project);
  const deckVersionBefore = project.deckVersion;

  let capturedReadOut: Record<string, unknown> | undefined;
  let capturedBlockedOut: Record<string, unknown> | undefined;
  let capturedEditOut: Record<string, unknown> | undefined;
  let seenDirective = '';

  const svc = new StudioService({
    agentRunner: (params) =>
      runStudioAgent({
        ...params,
        disableSessionReuse: true,
        turnRunner: async (_sys, msgs) => {
          const firstUser = msgs.find((m) => m.role === 'user');
          if (firstUser && 'text' in firstUser && typeof firstUser.text === 'string' && !seenDirective) {
            seenDirective = firstUser.text;
          }
          const last = msgs.at(-1);
          if (last?.role === 'tool') {
            for (const r of last.results) {
              if (r.callId === 'rs-1') capturedReadOut = r.output;
              if (r.callId === 'es-blocked') capturedBlockedOut = r.output;
              if (r.callId === 'es-ok') capturedEditOut = r.output;
            }
            if (last.results.some((r) => r.callId === 'rs-1')) {
              return {
                text: '',
                thinking: '',
                toolCalls: [
                  // Attempt off-target edit on P02 while scope is active-slide (P01) -> must be blocked
                  {
                    id: 'es-blocked',
                    name: 'edit_slide_scripts',
                    args: { updates: [{ slideNumber: 2, script: '越权修改P02' }], reason: '越权测试' },
                  },
                  // Valid surgical edit on P01 + transition + budgetSec
                  {
                    id: 'es-ok',
                    name: 'edit_slide_scripts',
                    args: {
                      updates: [
                        {
                          slideNumber: 1,
                          edits: [{ oldString: '旧术语', newString: '**新底座术语**' }],
                          transition: '下面看双模块全景架构',
                          budgetSec: 50,
                        },
                      ],
                      reason: '替换开场页关键术语',
                    },
                  },
                ],
              };
            }
            return { text: '已按要求更新 P01 讲稿并存入修订记录。', thinking: '', toolCalls: [] };
          }
          return {
            text: '',
            thinking: '',
            toolCalls: [{ id: 'rs-1', name: 'read_slide_scripts', args: { slideNumbers: [1] } }],
          };
        },
      }),
  });
  svc.project = project;

  await svc.sendChat({
    prompt: '把当前页讲稿里的旧术语换成新底座术语，过渡语顺一下',
    activeSlideIndex: 0,
    activeStep: 'script',
    editScope: 'active-slide',
  });

  // Directive included script-step context
  assert.ok(seenDirective.includes('口播讲稿与提词卡精修'));
  assert.equal(capturedReadOut?.ok, true);
  assert.equal(capturedBlockedOut?.ok, false, 'scope guard must block off-target P02 script edit');
  assert.equal(capturedEditOut?.ok, true);

  // P01 script updated, P02 untouched, HTML & deckVersion completely untouched
  assert.ok(project.slides[0].cards?.verbatim.script.includes('**新底座术语**'));
  assert.equal(project.slides[0].cards?.guidance.transition, '下面看双模块全景架构');
  assert.equal(project.slides[0].budgetSec, 50);
  assert.equal(project.slides[1].cards?.verbatim.script, '这是第2页的旧版讲稿，里面包含旧术语。');
  assert.equal(project.deckVersion, deckVersionBefore, 'script-only edit must not rebuild HTML deck');

  // Recorded in scriptRevisions with source='agent'
  const view = (await svc.state()).project!;
  assert.equal(view.scriptRevisions?.as1?.length, 1);
  assert.equal(view.scriptRevisions?.as1?.[0].source, 'agent');
  assert.equal(view.scriptRevisions?.as1?.[0].reason, '替换开场页关键术语');

  // Turn-level undoAgentTurn also works for script-only Agent turns, and script chat stays isolated from deck messages!
  assert.equal(project.messages.length, 0, 'script-step chat must not pollute PPT deck messages');
  assert.ok(view.scriptMessages && view.scriptMessages.length >= 2, 'script chat messages must live in scriptMessages');
  const assistantMsg = view.scriptMessages.at(-1)!;
  assert.deepEqual(view.undoableTurns?.[assistantMsg.id], { changedSlides: 1 });
  assert.equal(await svc.undoAgentTurn(assistantMsg.id), true);
  assert.equal(project.slides[0].cards?.verbatim.script, '这是第1页的旧版讲稿，里面包含旧术语。');
});

test('Slide revision history exposes unified source/summary metadata and restoreRevision isolates HTML from script edits', async () => {
  const project = createBaseProject('slide-rev-unified-isolation');
  project.phase = 'ready';
  project.outline = {
    projectName: '页面与讲稿历史隔离测试',
    brandName: '测试组',
    audience: '客户',
    positioning: '定位',
    coreBase: '底座',
    boundaries: [],
    styleId: 'azure-white',
    talkSec: 300,
    qaSec: 300,
    slides: [
      { id: 'iso1', chapter: '一', title: '架构总览', layoutId: 'cards-3', conclusion: 'c1', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 60 },
    ],
  };
  project.slides = [
    {
      id: 'iso1',
      layoutId: 'cards-3',
      chapter: '一',
      title: '架构总览',
      conclusion: 'c1',
      status: 'done',
      budgetSec: 60,
      sectionHtml: '<section data-v="1"><h1>架构总览</h1><p>第一版画布内容</p></section>',
      cards: {
        guidance: { headline: '定调1', flow: ['A'], keyFacts: [], transition: '下一节' },
        verbatim: { script: '初始讲稿文案。' },
      },
    },
  ];
  await saveStudioProject(project);
  await writeDeckHtmlFromProject(project);

  const svc = new StudioService({
    cardsRewriter: async () => ({
      guidance: { headline: '定调2', flow: ['A'], keyFacts: [], transition: '下一节' },
      verbatim: { script: 'AI 改写后的最新讲稿。' },
    }),
  });
  svc.project = project;

  // 1. Edit slide HTML manually -> creates slide revision with source='manual' and summary
  await svc.updateSectionHtml(0, '<section data-v="2"><h1>架构总览</h1><p>第二版画布内容</p></section>', '画布内联改字');
  let view = (await svc.state()).project!;
  assert.equal(view.revisions.iso1.length, 1);
  assert.equal(view.revisions.iso1[0].source, 'manual');
  assert.ok(view.revisions.iso1[0].summary?.includes('第一版画布内容'));

  // 2. Edit script (AI rewrite) -> records in scriptRevisions, MUST NOT pollute slide HTML revisions
  await svc.rewriteSlideCards(0, 'shorten');
  view = (await svc.state()).project!;
  assert.equal(view.revisions.iso1.length, 1, 'script-only rewrite must not pollute slide HTML revisions');
  assert.equal(view.scriptRevisions?.iso1?.length, 1);

  // 3. Restore slide HTML V1 -> restores HTML & pushes restore snapshot, MUST preserve latest script!
  const slideRevId = view.revisions.iso1[0].revId;
  await svc.restoreRevision('iso1', slideRevId);
  assert.ok(project.slides[0].sectionHtml.includes('第一版画布内容'));
  assert.equal(
    project.slides[0].cards?.verbatim.script,
    'AI 改写后的最新讲稿。',
    'restoring slide HTML revision must NOT overwrite separately edited script',
  );
  view = (await svc.state()).project!;
  assert.equal(view.revisions.iso1.length, 2);
  assert.equal(view.revisions.iso1[1].source, 'restore');
});

test('Review regressions (P1-1, P1-2, P1-3): regen preserves edited script & snapshot, outline-only guard intercepts, and mid-deck insert keeps old slot IDs', async () => {
  // ── P1-1: Regenerating an existing slide must preserve hand-edited script, mark cardsStale, and save pre-regen snapshot ──
  const regenProject = createBaseProject('review-p1-1-regen');
  regenProject.phase = 'ready';
  const origP02Html = '<section data-label="02 旧方案" data-layout="auto"><h1>旧方案</h1><p>旧正文内容</p></section>';
  regenProject.outline = {
    projectName: '保稿测试',
    brandName: 'Auro',
    audience: '架构师',
    positioning: '保稿',
    coreBase: '底座',
    boundaries: [],
    styleId: 'azure-white',
    talkSec: 180,
    qaSec: 60,
    slides: [
      { id: 'r1', chapter: '开篇', title: '封面', layoutId: 'cover', conclusion: '开篇', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 60 },
      { id: 'r2', chapter: '方案', title: '旧方案', layoutId: 'auto', conclusion: '要点', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 60 },
    ],
  };
  regenProject.slides = [
    { id: 'r1', layoutId: 'cover', chapter: '开篇', title: '封面', conclusion: '开篇', status: 'done', sectionHtml: '<section data-label="01 封面"><h1>封面</h1></section>', budgetSec: 60 },
    {
      id: 'r2',
      layoutId: 'auto',
      chapter: '方案',
      title: '旧方案',
      conclusion: '要点',
      status: 'done',
      sectionHtml: origP02Html,
      budgetSec: 60,
      cardsEdited: true,
      cards: {
        guidance: { headline: '手改要点', flow: ['A'], keyFacts: [], transition: '' },
        verbatim: { script: '这是我手工精修过的 P02 讲稿，重生成画面不能丢。', forSec: 60, forChars: 180 },
      },
    },
  ];
  const regenRevisions: Array<{ slideId: string; reason: string; html: string }> = [];
  const { host: regenHost } = createMockHost(regenProject);
  regenHost.pushRevision = (slide, reason) => {
    regenRevisions.push({ slideId: slide.id, reason, html: slide.sectionHtml });
  };
  regenHost.generateSingleSlideFromSpec = async ({ slideIndex }) => ({
    sectionHtml: `<section data-label="0${slideIndex + 1} 新方案" data-layout="auto"><h1>全新重构方案</h1><p>完全不同的新版内容</p></section>`,
  });
  let regenRound = 0;
  await runStudioAgent({
    host: regenHost,
    mode: 'chat',
    userPrompt: '重做 P02 页面排版',
    activeSlideIndex: 1,
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
    turnRunner: async () => {
      regenRound += 1;
      if (regenRound === 1) {
        return {
          text: '',
          thinking: '',
          toolCalls: [{ id: 'reg-1', name: 'generate_slides_batch', args: { slideNumbers: [2] } }],
        };
      }
      if (regenRound === 2) {
        return {
          text: '',
          thinking: '',
          toolCalls: [{ id: 'reg-2', name: 'check_deck_layout', args: { slideNumbers: [2] } }],
        };
      }
      return { text: '已重做 P02。', thinking: '', toolCalls: [] };
    },
  });
  assert.equal(regenProject.slides[1].cards?.verbatim.script, '这是我手工精修过的 P02 讲稿，重生成画面不能丢。');
  assert.equal(regenProject.slides[1].cardsEdited, true);
  assert.equal(regenProject.slides[1].cardsStale, true, 'script must be flagged stale when slide HTML changed');
  assert.ok(
    regenRevisions.some((r) => r.slideId === 'r2' && r.html.includes('旧正文内容')),
    'must capture pre-regeneration HTML revision snapshot before overwriting with shimmer placeholder',
  );

  // ── P1-2: Explicit outline-only intents ("只修改大纲..." / "先调整大纲...") must hard-block generate_slides_batch,
  //    and title-only patch_outline must NOT trigger generating unrelated historical pending slides ──
  for (const prompt of [
    '只修改大纲，在 P02 后加一页报价，等我确认后再做幻灯片',
    '先调整大纲，在 P02 后加一页报价，等我确认后再做幻灯片',
  ]) {
    const p = createBaseProject('review-p1-2-outline-only');
    p.phase = 'ready';
    p.outline = {
      projectName: '大纲拦截测试',
      brandName: 'Auro',
      audience: '客户',
      positioning: '测试',
      coreBase: '底座',
      boundaries: [],
      styleId: 'azure-white',
      talkSec: 180,
      qaSec: 60,
      slides: [
        { id: 'o1', chapter: '开篇', title: '封面', layoutId: 'cover', conclusion: '开篇', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 60 },
        { id: 'o2', chapter: '方案', title: '架构', layoutId: 'auto', conclusion: '架构', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 60 },
      ],
    };
    p.slides = p.outline.slides.map((s, i) => ({
      id: s.id,
      layoutId: s.layoutId,
      chapter: s.chapter,
      title: s.title,
      conclusion: s.conclusion,
      status: 'done',
      sectionHtml: `<section data-label="0${i + 1} ${s.title}"><h1>${s.title}</h1></section>`,
      budgetSec: 60,
    }));
    let generatedAny = false;
    const { host: h } = createMockHost(p);
    h.generateSingleSlideFromSpec = async () => {
      generatedAny = true;
      return { sectionHtml: '<section><h1>不应生成</h1></section>' };
    };
    let r = 0;
    const res = await runStudioAgent({
      host: h,
      mode: 'chat',
      userPrompt: prompt,
      activeSlideIndex: 1,
      signal: new AbortController().signal,
      onTurnUpdate: () => {},
      turnRunner: async () => {
        r += 1;
        if (r === 1) {
          return {
            text: '',
            thinking: '',
            toolCalls: [
              {
                id: 'po-1',
                name: 'patch_outline',
                args: { ops: [{ op: 'insert', slideNumber: 3, slide: { chapter: '商务', title: '报价方案', layoutId: 'auto', conclusion: '分档报价' } }] },
              },
            ],
          };
        }
        if (r === 2) {
          // Simulate a disobedient model attempting generate_slides_batch anyway
          return {
            text: '',
            thinking: '',
            toolCalls: [{ id: 'gb-blocked', name: 'generate_slides_batch', args: { slideNumbers: [3] } }],
          };
        }
        return { text: '已仅修改大纲，等您确认后再生成。', thinking: '', toolCalls: [] };
      },
    });
    assert.equal(generatedAny, false, `must not generate slides for prompt: ${prompt}`);
    assert.equal(p.slides.length, 2, `slide count must stay 2 for prompt: ${prompt}`);
    assert.equal(res.kind, 'outline-ready');
  }

  // Title-only patch_outline with a historical pending P03 must NOT emit nextStepHint to generate P03
  const histProj = createBaseProject('review-p1-2-hist-pending');
  histProj.phase = 'ready';
  histProj.outline = {
    projectName: '历史待生页隔离',
    brandName: 'Auro',
    audience: '客户',
    positioning: '测试',
    coreBase: '底座',
    boundaries: [],
    styleId: 'azure-white',
    talkSec: 180,
    qaSec: 60,
    slides: [
      { id: 'h1', chapter: '开篇', title: '封面', layoutId: 'cover', conclusion: '开篇', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 60 },
      { id: 'h2', chapter: '方案', title: '旧标题', layoutId: 'auto', conclusion: '架构', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 60 },
      { id: 'h3', chapter: '历史', title: '历史遗留未生成页', layoutId: 'auto', conclusion: '遗留', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 60 },
    ],
  };
  histProj.slides = histProj.outline.slides.slice(0, 2).map((s, i) => ({
    id: s.id,
    layoutId: s.layoutId,
    chapter: s.chapter,
    title: s.title,
    conclusion: s.conclusion,
    status: 'done',
    sectionHtml: `<section data-label="0${i + 1} ${s.title}"><h1>${s.title}</h1></section>`,
    budgetSec: 60,
  }));
  let patchToolOutput: Record<string, unknown> | undefined;
  let histGenBlocked = false;
  let hr = 0;
  const { host: histHost } = createMockHost(histProj);
  await runStudioAgent({
    host: histHost,
    mode: 'chat',
    userPrompt: '把大纲里 P02 的标题改成新标题',
    activeSlideIndex: 1,
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
    turnRunner: async (_sys, messages) => {
      hr += 1;
      if (hr === 1) {
        return {
          text: '',
          thinking: '',
          toolCalls: [{ id: 'po-title', name: 'patch_outline', args: { ops: [{ op: 'update', slideNumber: 2, slide: { title: '新标题' } }] } }],
        };
      }
      if (hr === 2) {
        const lastTool = messages[messages.length - 1];
        if (lastTool?.role === 'tool' && lastTool.results?.[0]) {
          patchToolOutput = lastTool.results[0].output as Record<string, unknown>;
        }
        return {
          text: '',
          thinking: '',
          toolCalls: [{ id: 'gb-hist', name: 'generate_slides_batch', args: { slideNumbers: [3] } }],
        };
      }
      const lastTool = messages[messages.length - 1];
      if (lastTool?.role === 'tool' && lastTool.results?.[0]) {
        histGenBlocked = (lastTool.results[0].output as Record<string, unknown>).ok === false;
      }
      return { text: '已更新 P02 大纲标题。', thinking: '', toolCalls: [] };
    },
  });
  assert.equal(patchToolOutput?.nextStepHint, undefined, 'title-only outline update must NOT emit nextStepHint for historical pending P03');
  assert.equal(histGenBlocked, true, 'must block auto-generating unrelated historical pending P03');
});

test('resolveChatMutationScope handles English multi-slide only targets, negated only-clauses, and non-range "to N%" phrases', () => {
  const proj = createBaseProject('scope-en-reg');
  proj.slides = Array.from({ length: 6 }, (_, i) => ({
    id: `s${i + 1}`,
    layoutId: 'auto',
    chapter: 'Main',
    title: `Slide ${i + 1}`,
    conclusion: '',
    status: 'done',
    sectionHtml: `<section><h1>Slide ${i + 1}</h1></section>`,
    budgetSec: 60,
  }));

  const multiOnly = resolveChatMutationScope(proj, {
    mode: 'chat',
    userPrompt: 'Only edit slide 2 and slide 3',
    activeSlideIndex: 0,
  });
  assert.equal(multiOnly.mode, 'scoped');
  if (multiOnly.mode === 'scoped') {
    assert.deepEqual([...multiOnly.allowedSlideNumbers].sort((a, b) => a - b), [2, 3]);
  }

  const leaveAlone = resolveChatMutationScope(proj, {
    mode: 'chat',
    userPrompt: 'Only edit this slide, leave slide 4 alone',
    activeSlideIndex: 0,
  });
  assert.equal(leaveAlone.mode, 'scoped');
  if (leaveAlone.mode === 'scoped') {
    assert.deepEqual([...leaveAlone.allowedSlideNumbers], [1]);
  }

  const negatedOnly = resolveChatMutationScope(proj, {
    mode: 'chat',
    userPrompt: "Don't just edit this slide, update all slides",
    activeSlideIndex: 0,
  });
  assert.equal(negatedOnly.mode, 'unrestricted');

  const pctNotRange = resolveChatMutationScope(proj, {
    mode: 'chat',
    userPrompt: 'Set slides 2 and 3 to 5%',
    activeSlideIndex: 0,
  });
  assert.equal(pctNotRange.mode, 'scoped');
  if (pctNotRange.mode === 'scoped') {
    assert.deepEqual([...pctNotRange.allowedSlideNumbers].sort((a, b) => a - b), [2, 3]);
  }
});

// ── Audit Regressions: Compaction, Session Switch, Batch/Theme, Guardrails, Redaction & SlideJobs ──

function makeAuditCards(tag: string): SlideCards {
  return {
    guidance: { headline: tag, flow: [tag], keyFacts: [], transition: '' },
    verbatim: { script: `${tag} 的口播内容` },
  };
}

function makeAuditDeckProject(id: string): StudioProject {
  const slides: StudioSlide[] = [1, 2, 3].map((n) => ({
    id: `slide-${n}`,
    layoutId: 'cards-5',
    chapter: `第${n}章`,
    title: `页面标题 ${n}`,
    conclusion: `结论 ${n}`,
    status: 'done',
    sectionHtml: `<section ${SLIDE_ID_ATTR}="slide-${n}" data-layout="cards-5"><h1>页面标题 ${n}</h1><p>原始文案 ${n}</p></section>`,
    cards: makeAuditCards(`第${n}页初始`),
    budgetSec: 60,
  }));
  const outline: StudioOutline = {
    projectName: '审计回归测试方案',
    audience: '技术委员会',
    positioning: '定位说明',
    coreBase: '核心底座',
    boundaries: [],
    styleId: 'azure-white',
    brandName: 'Auro',
    talkSec: 600,
    qaSec: 300,
    slides: slides.map((s) => ({
      id: s.id,
      chapter: s.chapter,
      title: s.title,
      layoutId: s.layoutId,
      conclusion: s.conclusion,
      pointsMarkdown: `- 要点 ${s.title}`,
      visualBrief: '',
      speakerIntent: '',
      budgetSec: s.budgetSec,
    })),
  };
  return {
    id,
    title: outline.projectName,
    phase: 'ready',
    createdAt: '2026-12-01T08:00:00.000Z',
    updatedAt: '2026-12-01T08:00:00.000Z',
    deckVersion: 1,
    brief: { background: '背景说明', notes: '', files: [] },
    outline,
    slides,
    messages: [],
    revisions: {},
  };
}

function makeGuardrailSlide(
  id: string,
  idx: number,
  title: string,
  bodyHtml: string,
  script?: string,
  guidance?: Partial<SlideCards['guidance']>,
): StudioSlide {
  const pad = String(idx + 1).padStart(2, '0');
  const cards: SlideCards | undefined =
    script === undefined && guidance === undefined
      ? undefined
      : {
          guidance: {
            headline: guidance?.headline ?? title,
            flow: guidance?.flow ?? ['看现状', '讲做法'],
            keyFacts: guidance?.keyFacts ?? ['上线 30 天零事故'],
            transition: guidance?.transition ?? '',
          },
          verbatim: { script: script ?? '' },
        };
  return {
    id,
    layoutId: idx === 0 ? 'cover' : 'auto',
    chapter: '核心方案',
    title,
    conclusion: `${title}结论`,
    budgetSec: 60,
    status: 'done',
    sectionHtml: bodyHtml ? `<section data-label="${pad} ${title}"><h2>${title}</h2>${bodyHtml}</section>` : '',
    ...(cards ? { cards } : {}),
  };
}

function makeGuardrailProject(id: string, slides: StudioSlide[]): StudioProject {
  return {
    id,
    kind: 'deck',
    title: '护栏回归测试方案',
    phase: 'ready',
    createdAt: '2026-12-25T00:00:00.000Z',
    updatedAt: '2026-12-25T00:00:00.000Z',
    deckVersion: 1,
    brief: { background: '架构评审', notes: '', files: [] },
    outline: {
      projectName: '护栏回归测试方案',
      audience: '技术委员会',
      positioning: '外挂零侵入接入现有财务系统',
      coreBase: '规则校验与人工审批',
      boundaries: ['只读接入原库'],
      styleId: 'cobalt-white',
      brandName: '产品组',
      talkSec: 600,
      qaSec: 300,
      slides: slides.map((s) => ({
        id: s.id,
        layoutId: s.layoutId,
        chapter: s.chapter,
        title: s.title,
        pointsMarkdown: '- 核对数据口径',
        visualBrief: '',
        speakerIntent: '',
        conclusion: s.conclusion,
        budgetSec: s.budgetSec,
        skip: s.skip,
      })),
    },
    slides,
    messages: [],
    revisions: {},
  };
}

function makeAuditHost(
  project: StudioProject,
  overrides?: Partial<StudioAgentHost> & {
    onInspect?: (onlyVisibleSlides?: number[]) => void;
    onFocus?: (slideIndex: number) => void;
    onSlotImages?: () => void;
    onDeckScripts?: (opts: { mode: 'all' | 'missing'; slideNumbers?: number[] }) => void;
    onSync?: (mode: string, slideIndex?: number) => void;
  },
): StudioAgentHost {
  return {
    project,
    async saveProject() {
      await saveStudioProject(project);
    },
    async writeDeckAndSyncCanvas(mode, slideIndex) {
      overrides?.onSync?.(mode, slideIndex);
      if (project.outline && project.slides.length > 0 && project.slides.some((s) => s.sectionHtml.trim())) {
        await writeDeckHtmlFromProject(project);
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
      });
      project.revisions[slide.id] = list;
    },
    focusSlide(slideIndex) {
      overrides?.onFocus?.(slideIndex);
    },
    setProgress() {},
    async emitStateChanged() {},
    async inspectDeck(opts): Promise<DeckInspectionResult> {
      overrides?.onInspect?.(opts?.onlyVisibleSlides);
      return {
        report: {
          checkedAt: new Date().toISOString(),
          total: project.slides.filter((s) => !s.skip).length,
          ok: true,
          problems: [],
          residue: [],
          warnings: [],
        },
        slotSizes: {},
      };
    },
    async captureSlideScreenshot() {
      return {
        slideLabel: '01',
        mimeType: 'image/jpeg',
        base64Jpeg: Buffer.from('jpg').toString('base64'),
        width: 1280,
        height: 720,
      };
    },
    async generateSlotImages() {
      overrides?.onSlotImages?.();
      return { generated: 1, skippedUser: 0 };
    },
    async generateSingleSlideFromSpec(input) {
      return {
        sectionHtml: `<section data-label="${input.slideSpec.title}"><h1>${input.slideSpec.title}</h1><p>生成正文</p></section>`,
        cards: makeAuditCards(`单页生成 ${input.slideIndex + 1}`),
      };
    },
    async generateDeckScripts(opts) {
      overrides?.onDeckScripts?.({ mode: opts?.mode ?? 'all', slideNumbers: opts?.slideNumbers });
      const count = opts?.slideNumbers?.length ?? project.slides.length;
      return { generated: count, skippedEdited: 0 };
    },
    ...overrides,
  };
}

function findToolResult(messages: AgentMessage[], callId: string): AgentToolResultItem | undefined {
  for (const m of messages) {
    if (m.role !== 'tool') continue;
    const hit = m.results.find((r) => r.callId === callId);
    if (hit) return hit;
  }
  return undefined;
}

test('P1-9: compactAgentMessagesIfNeeded folds read_template_spec draft.styleMd and draft.shellHtml without mutating original draft', () => {
  const originalDraft = {
    name: '企业定制模板',
    styleMd: 'S'.repeat(6000),
    shellHtml: `<section>${'X'.repeat(6000)}</section>`,
    accentColor: '#1A56C2',
    pageBg: '#FFFFFF',
  };
  const messages: AgentMessage[] = [
    { role: 'user', text: '读取模板规范' },
    { role: 'assistant', text: '', toolCalls: [{ id: 'c1', name: 'read_template_spec', args: {} }] },
    {
      role: 'tool',
      results: [{ callId: 'c1', name: 'read_template_spec', output: { ok: true, draft: originalDraft, layouts: [] } }],
    },
    { role: 'assistant', text: '已读取', toolCalls: [] },
    { role: 'user', text: '继续 1' },
    { role: 'assistant', text: '好的 1', toolCalls: [] },
    { role: 'user', text: '继续 2' },
    { role: 'assistant', text: '好的 2', toolCalls: [] },
    { role: 'user', text: '继续 3' },
    { role: 'assistant', text: '好的 3', toolCalls: [] },
  ];

  const { messages: compacted, compactedCount } = compactAgentMessagesIfNeeded(messages, {
    triggerChars: 1000,
    keepRecentMessages: 4,
  });
  assert.equal(compactedCount, 1);

  const toolMsg = compacted[2];
  assert.equal(toolMsg.role, 'tool');
  const foldedDraft = toolMsg.results[0].output.draft as { styleMd: string; shellHtml: string; name: string };
  assert.match(foldedDraft.styleMd, /历史已折叠：模板 styleMd 6000 字符/);
  assert.match(foldedDraft.shellHtml, /历史已折叠：模板 shellHtml/);
  assert.equal(foldedDraft.name, '企业定制模板');
  assert.equal(originalDraft.styleMd.length, 6000);
  assert.ok(originalDraft.shellHtml.startsWith('<section>'));
});

test('P1-10: builtin session re-injects step directive on activeStep switch and invalidates resume on OpenAI baseUrl change', async () => {
  const prevCfg = llmSettings();
  const project = makeAuditDeckProject('p10_session_step_baseurl');
  await writeDeckHtmlFromProject(project);
  const host = makeAuditHost(project);

  try {
    await updateSettings({
      llm: {
        provider: 'openai',
        baseUrl: 'https://gateway-one.example.test/v1',
        model: 'shared-model-x',
      },
    });
    invalidateStudioAgentSession(project.id);

    const seenTurnMessages: AgentMessage[][] = [];
    const runner = async (_sys: string, msgs: AgentMessage[]): Promise<AgentTurnResult> => {
      seenTurnMessages.push(JSON.parse(JSON.stringify(msgs)) as AgentMessage[]);
      return { text: '好的，已完成', thinking: '', toolCalls: [] };
    };

    await runStudioAgent({
      host,
      mode: 'chat',
      activeStep: 'slides',
      activeSlideIndex: 0,
      userPrompt: '看看第 1 页',
      signal: new AbortController().signal,
      onTurnUpdate: () => {},
      turnRunner: runner,
    });
    assert.equal(seenTurnMessages[0].length, 1);

    await runStudioAgent({
      host,
      mode: 'chat',
      activeStep: 'script',
      activeSlideIndex: 0,
      userPrompt: '顺一下第 1 页口播稿',
      signal: new AbortController().signal,
      onTurnUpdate: () => {},
      turnRunner: runner,
    });
    assert.equal(seenTurnMessages[1].length, 3, 'same gateway should resume session');
    const turn2User = seenTurnMessages[1][2];
    assert.equal(turn2User.role, 'user');
    assert.match(turn2User.text, /口播讲稿与提词卡精修/, 'switching to script step must re-inject script directive');

    await runStudioAgent({
      host,
      mode: 'chat',
      activeStep: 'slides',
      activeSlideIndex: 0,
      userPrompt: '改一下第 1 页标题',
      signal: new AbortController().signal,
      onTurnUpdate: () => {},
      turnRunner: runner,
    });
    assert.equal(seenTurnMessages[2].length, 5, 'same gateway still resumes session');
    const turn3User = seenTurnMessages[2][4];
    assert.equal(turn3User.role, 'user');
    assert.match(turn3User.text, /画布交互式 Agent 精修/, 'switching back to slides must re-inject canvas directive');

    await updateSettings({
      llm: {
        provider: 'openai',
        baseUrl: 'https://gateway-two.example.test/v1',
        model: 'shared-model-x',
      },
    });
    await runStudioAgent({
      host,
      mode: 'chat',
      activeStep: 'slides',
      activeSlideIndex: 0,
      userPrompt: '继续第 1 页',
      signal: new AbortController().signal,
      onTurnUpdate: () => {},
      turnRunner: runner,
    });
    assert.equal(seenTurnMessages[3].length, 1, 'changing OpenAI baseUrl must start a fresh session instead of resuming');
  } finally {
    await updateSettings({
      llm: {
        provider: prevCfg.provider,
        baseUrl: prevCfg.baseUrl,
        model: prevCfg.model,
      },
    });
  }
});

test('P1-11: generate_slides_batch removes missed micro-batch slides from attemptedIndices so budget-cutoff fallback slides appear in remainingSlideNumbers', async () => {
  const project = makeAuditDeckProject('p11_micro_batch_attempted');
  project.slides = [];
  project.phase = 'outline';
  project.outline!.slides = [1, 2, 3].map((n) => ({
    id: `s-p11-${n}`,
    chapter: '核心章节',
    title: `内容页 ${n}`,
    layoutId: 'cards-5',
    conclusion: `结论 ${n}`,
    pointsMarkdown: `- 要点 ${n}`,
    visualBrief: '',
    speakerIntent: '',
    budgetSec: 60,
  }));
  await saveStudioProject(project);

  let toolResultOutput: Record<string, unknown> | null = null;
  let singleFallbacks = 0;

  const host = makeAuditHost(project, {
    generateSlidesBatchFromSpecs: async ({ items }) => {
      await new Promise((r) => setTimeout(r, 25));
      const first = items[0];
      const map = new Map<number, { sectionHtml: string; cards?: SlideCards }>();
      map.set(first.slideIndex, {
        sectionHtml: `<section data-layout="cards-5"><h1>${first.slideSpec.title}</h1></section>`,
        cards: makeAuditCards(`微批 ${first.slideIndex + 1}`),
      });
      return map;
    },
    generateSingleSlideFromSpec: async ({ slideIndex, slideSpec }) => {
      singleFallbacks += 1;
      return {
        sectionHtml: `<section data-layout="${slideSpec.layoutId}"><h1>${slideSpec.title}</h1></section>`,
        cards: makeAuditCards(`回退 ${slideIndex + 1}`),
      };
    },
  });

  const prevConcurrency = currentSettings().concurrency;
  const prevEngine = studioAgentSettings().engine;
  await updateSettings({ concurrency: 1, studioAgent: { engine: 'builtin' } });
  try {
    let round = 0;
    await runStudioAgent({
      host,
      mode: 'build-deck',
      userPrompt: '按大纲生成幻灯片',
      disableSessionReuse: true,
      mcpBatchBudgetMs: 10,
      signal: new AbortController().signal,
      onTurnUpdate: () => {},
      turnRunner: async (_sys, msgs): Promise<AgentTurnResult> => {
        round += 1;
        if (round === 1) {
          return {
            text: '',
            thinking: '',
            toolCalls: [{ id: 'p11-gen', name: 'generate_slides_batch', args: {} }],
          };
        }
        const toolMsg = msgs.find((m) => m.role === 'tool');
        if (toolMsg && toolMsg.role === 'tool') {
          toolResultOutput = toolMsg.results[0].output;
        }
        return { text: '本批次已分段完成', thinking: '', toolCalls: [] };
      },
    });
  } finally {
    await updateSettings({ concurrency: prevConcurrency, studioAgent: { engine: prevEngine } });
  }

  assert.ok(toolResultOutput, 'expected generate_slides_batch tool output');
  assert.equal(singleFallbacks, 0, 'budget cutoff should skip single-slide fallback');
  assert.equal((toolResultOutput as { partial?: boolean }).partial, true);
  assert.deepEqual((toolResultOutput as { remainingSlideNumbers?: number[] }).remainingSlideNumbers, [2, 3]);
});

test('P1-12: template update_theme_tokens handles 2-element palette, persists themeOverrides, resets cleanly, and marks dirtySincePublish', async () => {
  const project: StudioProject = {
    id: 'p12_template_theme',
    kind: 'template',
    title: '自定义模板',
    phase: 'ready',
    createdAt: '2026-12-01T08:00:00.000Z',
    updatedAt: '2026-12-01T08:00:00.000Z',
    deckVersion: 1,
    brief: { background: '', notes: '', files: [] },
    templateDraft: {
      styleId: 'custom-p12',
      name: '自定义模板',
      vibe: '极简',
      suitableFor: '通用',
      accentColor: '#1A56C2',
      pageBg: '#FFFFFF',
      palette: ['#1A56C2', '#FFFFFF'],
      dnaSummary: '测试 DNA',
      styleMd: '# Style',
      shellHtml: '',
      sampleTextTokens: [],
      keepTextTokens: [],
      publishedAt: '2026-12-01T09:00:00.000Z',
      publishedVersion: 1,
      dirtySincePublish: false,
    },
    slides: [
      {
        id: 'tpl-1',
        layoutId: 'cover',
        chapter: '模板版式',
        title: '封面',
        conclusion: '封面版式',
        status: 'done',
        sectionHtml: '<section data-layout="cover" style="background:#FFFFFF;color:#1A56C2"><h1>标题</h1></section>',
        budgetSec: 60,
        templateMeta: { id: 'cover', name: '封面', usage: '封面版式', capacity: '短', images: '无' },
      },
    ],
    messages: [],
    revisions: {},
  };
  await writeDeckHtmlFromProject(project);

  const beforeRender = renderDeckHtmlFromProject(project);
  const azureDefaults = resolveDeckThemeTokens('azure-white');
  assert.ok(
    beforeRender.fullHtml.includes(`--accent-deep:${azureDefaults['--accent-deep']}`),
    '2-element palette[1] (#FFFFFF) must not overwrite --accent-deep',
  );

  const host = makeAuditHost(project);
  let step = 0;
  await runStudioAgent({
    host,
    mode: 'chat',
    userPrompt: '修改整套模板配色和圆角与字体',
    editScope: 'all-slides',
    disableSessionReuse: true,
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
    turnRunner: async (): Promise<AgentTurnResult> => {
      step += 1;
      if (step === 1) {
        return {
          text: '',
          thinking: '',
          toolCalls: [
            {
              id: 'p12-tok-1',
              name: 'update_theme_tokens',
              args: {
                tokens: {
                  '--bg': '#FAF8F5',
                  '--accent': '#C8102E',
                  '--radius-card': '16px',
                  '--font-heading': 'Georgia, serif',
                },
              },
            },
          ],
        };
      }
      return { text: '主题已更新', thinking: '', toolCalls: [] };
    },
  });

  assert.equal(project.templateDraft!.themeOverrides?.['--radius-card'], '16px');
  assert.equal(project.templateDraft!.themeOverrides?.['--font-heading'], 'Georgia, serif');
  assert.equal(project.templateDraft!.accentColor, '#C8102E');
  assert.equal(project.templateDraft!.pageBg, '#FAF8F5');
  assert.deepEqual(project.templateDraft!.palette, ['#C8102E', '#FAF8F5']);
  assert.equal(project.templateDraft!.dirtySincePublish, true, 'update_theme_tokens must mark dirtySincePublish');

  const renderedAfterUpdate = renderDeckHtmlFromProject(project);
  assert.ok(renderedAfterUpdate.fullHtml.includes('--radius-card:16px'));
  assert.ok(renderedAfterUpdate.fullHtml.includes('--font-heading:Georgia, serif'));
  assert.ok(renderedAfterUpdate.fullHtml.includes('--bg:#FAF8F5'));

  project.templateDraft!.dirtySincePublish = false;
  step = 0;
  await runStudioAgent({
    host,
    mode: 'chat',
    userPrompt: '重置整套模板主题配色',
    editScope: 'all-slides',
    disableSessionReuse: true,
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
    turnRunner: async (): Promise<AgentTurnResult> => {
      step += 1;
      if (step === 1) {
        return {
          text: '',
          thinking: '',
          toolCalls: [{ id: 'p12-reset', name: 'update_theme_tokens', args: { reset: true } }],
        };
      }
      return { text: '已重置', thinking: '', toolCalls: [] };
    },
  });

  assert.equal(project.templateDraft!.themeOverrides, undefined);
  assert.equal(project.templateDraft!.accentColor, azureDefaults['--accent']);
  assert.equal(project.templateDraft!.pageBg, azureDefaults['--bg']);
  assert.deepEqual(project.templateDraft!.palette, [azureDefaults['--accent'], azureDefaults['--bg']]);
  assert.equal(project.templateDraft!.dirtySincePublish, true);

  project.templateDraft!.dirtySincePublish = false;
  step = 0;
  await runStudioAgent({
    host,
    mode: 'chat',
    userPrompt: '修改标题文字',
    activeSlideIndex: 0,
    disableSessionReuse: true,
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
    turnRunner: async (): Promise<AgentTurnResult> => {
      step += 1;
      if (step === 1) {
        return {
          text: '',
          thinking: '',
          toolCalls: [
            {
              id: 'p12-es',
              name: 'edit_slide',
              args: { slideNumber: 1, edits: [{ oldString: '<h1>标题</h1>', newString: '<h1>新标题</h1>' }] },
            },
          ],
        };
      }
      return { text: '已改标题', thinking: '', toolCalls: [] };
    },
  });
  assert.equal(project.templateDraft!.dirtySincePublish, true, 'edit_slide on published template must mark dirtySincePublish');
});

test('P2-1 & P2-22a: save_template_layout restores redacted payloads, rejects unresolved placeholders, caches >64 per project, and handles nested <svg>', async () => {
  clearRedactedHtmlCache();

  const tokensA: string[] = [];
  const rawsA: string[] = [];
  for (let i = 0; i < 80; i++) {
    const rawUri = `data:image/png;base64,${String(i).padStart(4, '0')}${'A'.repeat(600)}`;
    const { html, redactedCount } = redactBulkySlideHtml(`<section><img src="${rawUri}"></section>`, 'proj-alpha');
    assert.equal(redactedCount, 1);
    const tok = findUnresolvedRedactedTokens(html)[0];
    assert.ok(tok);
    tokensA.push(tok);
    rawsA.push(rawUri);
  }
  assert.equal(restoreRedactedSlideHtml(tokensA[0], 'proj-alpha'), rawsA[0]);
  assert.equal(restoreRedactedSlideHtml(tokensA[0], 'proj-beta'), tokensA[0]);

  const innerSvg = `<svg viewBox="0 0 10 10"><path d="M0 0 ${'L1 1 '.repeat(600)}"/></svg>`;
  const nestedSvg = `<svg viewBox="0 0 100 100"><g>${innerSvg}<svg width="4" height="4" /><rect width="10" height="10"/></g></svg>`;
  const slideWithNested = `<section><h1>图表</h1>${nestedSvg}<p>尾部文案</p></section>`;
  const redactedNested = redactBulkySlideHtml(slideWithNested, 'p2_22_svg');
  assert.equal(redactedNested.redactedCount, 1);
  assert.ok(!redactedNested.html.includes('</svg>'), 'nested closing </svg> must not leak outside redaction token');
  assert.ok(redactedNested.html.includes('<p>尾部文案</p>'));
  assert.equal(restoreRedactedSlideHtml(redactedNested.html, 'p2_22_svg'), slideWithNested);

  const bigSvg = `<svg viewBox="0 0 100 100">${'<rect width="10" height="10"/>'.repeat(140)}</svg>`;
  assert.ok(bigSvg.length > 3000);
  const project: StudioProject = {
    id: 'p21_tpl_redact',
    kind: 'template',
    title: '模板防占位符',
    phase: 'ready',
    createdAt: '2026-12-01T08:00:00.000Z',
    updatedAt: '2026-12-01T08:00:00.000Z',
    deckVersion: 1,
    brief: { background: '', notes: '', files: [] },
    templateDraft: {
      name: '模板防占位符',
      vibe: '科技',
      suitableFor: '通用',
      accentColor: '#1A56C2',
      pageBg: '#FFFFFF',
      palette: ['#1A56C2', '#FFFFFF'],
      dnaSummary: '',
      styleMd: '# Style',
      shellHtml: '',
      sampleTextTokens: [],
      keepTextTokens: [],
    },
    slides: [
      {
        id: 'tpl-1',
        layoutId: 'hero',
        chapter: '模板版式',
        title: '封面',
        conclusion: '封面',
        status: 'done',
        sectionHtml: `<section data-layout="hero"><h1>旧标题</h1>${bigSvg}</section>`,
        budgetSec: 60,
        templateMeta: { id: 'hero', name: '封面', usage: '封面', capacity: '短', images: '无' },
      },
    ],
    messages: [],
    revisions: {},
  };
  await writeDeckHtmlFromProject(project);
  const host = makeAuditHost(project);

  let round = 0;
  let capturedRedactedHtml = '';
  let unresolvedRejectOutput: Record<string, unknown> | null = null;
  await runStudioAgent({
    host,
    mode: 'chat',
    userPrompt: '更新封面标题',
    activeSlideIndex: 0,
    disableSessionReuse: true,
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
    turnRunner: async (_sys, msgs): Promise<AgentTurnResult> => {
      round += 1;
      if (round === 1) {
        return { text: '', thinking: '', toolCalls: [{ id: 'r1', name: 'read_slide', args: { slideNumber: 1 } }] };
      }
      if (round === 2) {
        const toolMsg = msgs.at(-1)!;
        assert.equal(toolMsg.role, 'tool');
        capturedRedactedHtml = String(toolMsg.results[0].output.sectionHtml);
        assert.ok(capturedRedactedHtml.includes('__STUDIO_REDACTED_SVG_'));
        return {
          text: '',
          thinking: '',
          toolCalls: [
            {
              id: 'r2-good',
              name: 'save_template_layout',
              args: {
                slideNumber: 1,
                layoutId: 'hero',
                layoutName: '封面',
                sectionHtml: capturedRedactedHtml.replace('旧标题', '新标题'),
              },
            },
            {
              id: 'r2-bad',
              name: 'save_template_layout',
              args: {
                slideNumber: 1,
                layoutId: 'hero',
                layoutName: '封面',
                sectionHtml: '<section data-layout="hero"><img src="__STUDIO_REDACTED_DATA_URI_deadbeef__"></section>',
              },
            },
          ],
        };
      }
      const toolMsg = msgs.at(-1)!;
      assert.equal(toolMsg.role, 'tool');
      unresolvedRejectOutput = toolMsg.results.find((r) => r.callId === 'r2-bad')?.output ?? null;
      return { text: '完成', thinking: '', toolCalls: [] };
    },
  });

  assert.ok(project.slides[0].sectionHtml.includes('新标题'));
  assert.ok(project.slides[0].sectionHtml.includes('<svg'), 'save_template_layout must restore redacted SVG');
  assert.equal(findUnresolvedRedactedTokens(project.slides[0].sectionHtml).length, 0);
  assert.equal((unresolvedRejectOutput as { ok?: boolean } | null)?.ok, false, 'unresolved placeholder must be rejected before writing');

  const editRes = applySurgicalSectionEdits(
    '<section><p>hello</p></section>',
    [{ oldString: '<p>hello</p>', newString: '<img src="__STUDIO_REDACTED_DATA_URI_12345678__">' }],
    project.id,
  );
  assert.equal(editRes.ok, false);
});

test('P1-12: audit_deck_copy is exposed in script-only runs across all engines, defaults to script, and breaks read-only deadlock', async () => {
  await updateSettings({ studioAgent: { engine: 'builtin' }, scriptStyle: { bannedWords: ['超级生态'] } });

  assert.equal(SCRIPT_ONLY_TOOL_NAMES.has('audit_deck_copy'), true);
  assert.equal(isReadOnlyStudioTool('audit_deck_copy'), true);

  const project = makeGuardrailProject('p1-12-script-audit', [
    makeGuardrailSlide(
      's1',
      0,
      '方案总览',
      '<p>画布里故意放翻案腔：这不是旧工具，而是新平台。</p>',
      '核心在于：我们通过超级生态实现全面提速。',
    ),
    makeGuardrailSlide(
      's2',
      1,
      '落地排期',
      '<p>排期清晰。</p>',
      '第一周完成只读接口联调，第二周开放人工审批拦截。',
    ),
  ]);

  const studioScriptTools = getActiveStudioAgentTools(project, 'script', false);
  const externalScriptTools = getActiveStudioAgentTools(project, 'script', true);
  const studioAuditTool = studioScriptTools.find((t) => t.name === 'audit_deck_copy');
  const externalAuditTool = externalScriptTools.find((t) => t.name === 'audit_deck_copy');
  assert.ok(studioAuditTool, 'Studio script tab must expose audit_deck_copy');
  assert.ok(externalAuditTool, 'External deck scriptOnlyMode must expose audit_deck_copy');
  assert.deepEqual(
    externalAuditTool.parameters.properties?.target?.enum,
    ['script'],
    'External deck scriptOnlyMode must restrict audit_deck_copy target enum to ["script"]',
  );

  const extToolNames = externalScriptTools.map((t) => t.name);
  const claudeArgs = buildClaudeTurnToolArgs('claude', extToolNames, false);
  assert.ok(claudeArgs.allowedTools.includes('mcp__studio__audit_deck_copy'));
  assert.equal(
    isAllowedStudioAcpTool({ name: 'mcp_studio_audit_deck_copy', kind: 'read' }, new Set(extToolNames)),
    true,
  );

  const extSysPrompt = buildExternalDeckScriptSystemPrompt();
  assert.match(extSysPrompt, /audit_deck_copy/);
  assert.equal(extSysPrompt.includes('write_outline'), false);
  assert.equal(extSysPrompt.includes('edit_slide`'), false);

  const host = makeAuditHost(project);
  const scriptTabDirective = buildTurnModeDirective({
    host,
    mode: 'chat',
    activeStep: 'script',
    chatChannel: 'script',
    userPrompt: '检查全篇讲稿',
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
  });
  const extDirective = buildTurnModeDirective({
    host,
    mode: 'chat',
    scriptOnlyMode: true,
    chatChannel: 'script',
    userPrompt: '检查全篇讲稿',
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
  });
  assert.match(scriptTabDirective, /audit_deck_copy/);
  assert.match(extDirective, /audit_deck_copy/);
  assert.match(
    buildCliSystemPrompt(
      {
        host,
        mode: 'chat',
        chatChannel: 'script',
        scriptOnlyMode: true,
        userPrompt: '检查全篇讲稿',
        signal: new AbortController().signal,
        onTurnUpdate: () => {},
      },
      'Codex CLI',
    ),
    /audit_deck_copy/,
  );

  {
    let auditOut: Record<string, unknown> | undefined;
    let editOut: Record<string, unknown> | undefined;
    let turn = 0;
    await runStudioAgent({
      host,
      mode: 'chat',
      chatChannel: 'script',
      activeStep: 'script',
      userPrompt: '检查全篇讲稿有没有 AI 味和禁用词',
      activeSlideIndex: 0,
      signal: new AbortController().signal,
      onTurnUpdate: () => {},
      disableSessionReuse: true,
      turnRunner: async (_sys, messages): Promise<AgentTurnResult> => {
        turn += 1;
        if (turn === 1) {
          return {
            text: '',
            thinking: '',
            toolCalls: [
              { id: 'script-ro-edit', name: 'edit_slide_scripts', args: { updates: [{ slideNumber: 1, script: '擅自修改' }] } },
              { id: 'script-ro-audit', name: 'audit_deck_copy', args: {} },
            ],
          };
        }
        editOut = findToolResult(messages, 'script-ro-edit')?.output;
        auditOut = findToolResult(messages, 'script-ro-audit')?.output;
        return { text: '已列出讲稿问题清单。', thinking: '', toolCalls: [] };
      },
    });

    assert.equal(editOut?.ok, false, 'edit_slide_scripts must be blocked in read-only inspection turn');
    assert.match(String(editOut?.error ?? ''), /只读检查保护/);

    assert.equal(auditOut?.ok, true, 'audit_deck_copy must succeed in Studio script channel (no deadlock)');
    assert.equal(auditOut?.target, 'script', 'Studio script channel must default audit_deck_copy target to script');
    const hits = (auditOut?.hits ?? []) as Array<{ where: string; rule: string; excerpt: string }>;
    assert.ok(hits.some((h) => h.where === 'P01(script)' && h.rule === '禁用词' && h.excerpt.includes('超级生态')));
    assert.ok(hits.every((h) => !h.where.includes('(slide)')), 'default script-channel audit must not audit slide canvas');
  }

  {
    const extProject = makeGuardrailProject('p1-12-external-script', [
      makeGuardrailSlide('e1', 0, '外稿一', '', '说白了，这是超级生态方案。'),
      makeGuardrailSlide('e2', 1, '外稿二', '', '第二周完成联调上线。'),
    ]);
    const extHost = makeAuditHost(extProject);
    let forcedSlideOut: Record<string, unknown> | undefined;
    let forcedBothOut: Record<string, unknown> | undefined;
    let turn = 0;
    await runStudioAgent({
      host: extHost,
      mode: 'chat',
      chatChannel: 'script',
      scriptOnlyMode: true,
      userPrompt: '检查全篇讲稿有没有禁用词',
      activeSlideIndex: 0,
      signal: new AbortController().signal,
      onTurnUpdate: () => {},
      disableSessionReuse: true,
      turnRunner: async (_sys, messages): Promise<AgentTurnResult> => {
        turn += 1;
        if (turn === 1) {
          return {
            text: '',
            thinking: '',
            toolCalls: [
              { id: 'ext-slide-target', name: 'audit_deck_copy', args: { target: 'slide' } },
              { id: 'ext-both-target', name: 'audit_deck_copy', args: { target: 'both' } },
            ],
          };
        }
        forcedSlideOut = findToolResult(messages, 'ext-slide-target')?.output;
        forcedBothOut = findToolResult(messages, 'ext-both-target')?.output;
        return { text: '已检查外部文稿讲稿。', thinking: '', toolCalls: [] };
      },
    });

    assert.equal(forcedSlideOut?.ok, true);
    assert.equal(forcedSlideOut?.target, 'script');
    assert.equal('missingCanvasSlides' in (forcedSlideOut ?? {}), false);
    assert.deepEqual(forcedSlideOut?.auditedSlides, [1, 2]);
    assert.equal(forcedBothOut?.ok, true);
    assert.equal(forcedBothOut?.target, 'script');
    assert.equal('missingCanvasSlides' in (forcedBothOut ?? {}), false);
  }
  await updateSettings({ scriptStyle: {} });
});

test('P1-13: isHiddenOpeningTag and extractSlideCopyText respect attribute quote boundaries and never swallow visible copy', () => {
  assert.equal(isHiddenOpeningTag(' data-label="No hidden fees"'), false);
  assert.equal(isHiddenOpeningTag(' class="card hidden flex"'), false);
  assert.equal(isHiddenOpeningTag(' title="avoid style=display:none bugs"'), false);
  assert.equal(isHiddenOpeningTag(' aria-label=\'hidden style="visibility:hidden"\''), false);
  assert.equal(isHiddenOpeningTag(' data-hidden="true" data-style="display:none"'), false);
  assert.equal(isHiddenOpeningTag(' style="--note: \'a; display: none\'; color: #333"'), false);
  assert.equal(isHiddenOpeningTag(' style="/* display: none */ opacity: 0.5"'), false);
  assert.equal(isHiddenOpeningTag(' hidden="false"'), false);

  assert.equal(isHiddenOpeningTag(' hidden'), true);
  assert.equal(isHiddenOpeningTag(' HIDDEN'), true);
  assert.equal(isHiddenOpeningTag(' hidden=""'), true);
  assert.equal(isHiddenOpeningTag(' hidden="hidden"'), true);
  assert.equal(isHiddenOpeningTag(' hidden="true"'), true);
  assert.equal(isHiddenOpeningTag(' hidden="until-found"'), true);
  assert.equal(isHiddenOpeningTag(' data-x="a\'b" hidden'), true);
  assert.equal(isHiddenOpeningTag(' data-x=\'a"b\' style="display: none"'), true);
  assert.equal(isHiddenOpeningTag(' style="color:#333; display: none !important"'), true);
  assert.equal(isHiddenOpeningTag(" style='visibility:hidden'"), true);
  assert.equal(isHiddenOpeningTag(' style="opacity: 0"'), true);
  assert.equal(isHiddenOpeningTag(' style="opacity: 0.0 !important"'), true);
  assert.equal(isHiddenOpeningTag(' style=display:none'), true);
  assert.equal(isHiddenOpeningTag(' style=display:none/'), true);
  assert.equal(isHiddenOpeningTag(' style="display&#58;none"'), true);

  assert.equal(
    extractSlideCopyText('<section data-label="No hidden fees"><h1>这不是升级，而是重构</h1></section>'),
    '这不是升级，而是重构',
  );
  assert.equal(
    extractSlideCopyText('<div class="card hidden flex">这不是升级，而是重构</div>'),
    '这不是升级，而是重构',
  );
  assert.equal(
    extractSlideCopyText('<div title="avoid style=display:none bugs">这不是升级，而是重构</div>'),
    '这不是升级，而是重构',
  );

  const mixedHtml = `
    <section data-label="No hidden fees">
      <h1>核心在于：这不是升级，而是重构</h1>
      <div class="card hidden flex"><p>真实可见卡片正文</p></div>
      <div hidden><div><p>隐藏禁用词内容</p></div></div>
      <div style="display: none"><p>隐藏样式内容</p></div>
      <div style="opacity: 0"><span>零透明隐藏内容</span></div>
      <p style="opacity: 0.85">半透明页脚仍可见</p>
    </section>
  `;
  const extracted = extractSlideCopyText(mixedHtml);
  assert.deepEqual(extracted.split('\n'), [
    '核心在于：这不是升级，而是重构',
    '真实可见卡片正文',
    '半透明页脚仍可见',
  ]);
  const audit = auditSlideCopy([{ slideNumber: 1, sectionHtml: mixedHtml }]);
  assert.ok(audit.issues.some((i) => i.ruleId === 'prompt_colon'));
  assert.ok(audit.issues.some((i) => i.ruleId === 'reversal'));
});

test('P1-14: executeStudioTool blocks ALL write tools in read-only mode (patch_outline, manage_slides insert, generate_slot_images, generate_deck_scripts)', async () => {
  const project = makeGuardrailProject('p1-14-readonly-all', [
    makeGuardrailSlide('s1', 0, '第一页', '<p>核心在于：全面赋能</p>', '第一页讲稿'),
    makeGuardrailSlide('s2', 1, '第二页', '<p>交付周期 4 周</p>', '第二页讲稿'),
  ]);
  let slotImageCalls = 0;
  let deckScriptCalls = 0;
  const host = makeAuditHost(project, {
    onSlotImages: () => { slotImageCalls += 1; },
    onDeckScripts: () => { deckScriptCalls += 1; },
  });

  const outputs: Record<string, Record<string, unknown>> = {};
  let turn = 0;
  await runStudioAgent({
    host,
    mode: 'chat',
    userPrompt: '只检查全篇文案有没有问题，先别改',
    activeSlideIndex: 0,
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
    disableSessionReuse: true,
    turnRunner: async (_sys, messages): Promise<AgentTurnResult> => {
      turn += 1;
      if (turn === 1) {
        return {
          text: '',
          thinking: '',
          toolCalls: [
            { id: 'ro-todos', name: 'update_todos', args: { todos: [{ id: 't1', label: '体检文案', status: 'in_progress' }] } },
            { id: 'ro-audit', name: 'audit_deck_copy', args: { target: 'both' } },
            {
              id: 'ro-patch-insert',
              name: 'patch_outline',
              args: {
                meta: { projectName: '被篡改方案名' },
                ops: [{ op: 'insert', slideNumber: 3, slide: { title: '偷插页', chapter: '偷插' } }],
              },
            },
            { id: 'ro-manage-insert', name: 'manage_slides', args: { action: 'insert', slideNumber: 3, title: '偷插幻灯片' } },
            { id: 'ro-slot-img', name: 'generate_slot_images', args: {} },
            { id: 'ro-gen-scripts', name: 'generate_deck_scripts', args: { mode: 'all' } },
          ],
        };
      }
      for (const id of ['ro-todos', 'ro-audit', 'ro-patch-insert', 'ro-manage-insert', 'ro-slot-img', 'ro-gen-scripts']) {
        const res = findToolResult(messages, id);
        if (res) outputs[id] = res.output;
      }
      return { text: '仅汇报检查结果。', thinking: '', toolCalls: [] };
    },
  });

  assert.equal(outputs['ro-todos']?.ok, true, 'update_todos must stay allowed in read-only mode');
  assert.equal(outputs['ro-audit']?.ok, true, 'audit_deck_copy must stay allowed in read-only mode');
  for (const blockedId of ['ro-patch-insert', 'ro-manage-insert', 'ro-slot-img', 'ro-gen-scripts']) {
    assert.equal(outputs[blockedId]?.ok, false, `${blockedId} must be blocked in read-only mode`);
    assert.match(String(outputs[blockedId]?.error ?? ''), /只读检查保护/);
  }
  assert.equal(slotImageCalls, 0);
  assert.equal(deckScriptCalls, 0);
  assert.equal(project.outline?.projectName, '护栏回归测试方案');
  assert.equal(project.outline?.slides.length, 2);
  assert.equal(project.slides.length, 2);
});

test('P1-14: generate_deck_scripts enforces single-active, scoped, global, and missing-script scope rules', async () => {
  const project = makeGuardrailProject('p1-14-scripts-scope', [
    makeGuardrailSlide('s1', 0, '第一页', '<p>一</p>', '已有讲稿一'),
    makeGuardrailSlide('s2', 1, '第二页', '<p>二</p>', '已有讲稿二'),
    makeGuardrailSlide('s3', 2, '第三页', '<p>三</p>', '已有讲稿三'),
  ]);
  const scriptInvocations: Array<{ mode: 'all' | 'missing'; slideNumbers?: number[] }> = [];
  const host = makeAuditHost(project, {
    onDeckScripts: (call) => scriptInvocations.push(call),
  });

  {
    let outAll: Record<string, unknown> | undefined;
    let outMulti: Record<string, unknown> | undefined;
    let outSingle: Record<string, unknown> | undefined;
    let turn = 0;
    await runStudioAgent({
      host,
      mode: 'chat',
      chatChannel: 'script',
      userPrompt: '帮我重写一下讲稿，换个更轻松的口吻',
      activeSlideIndex: 0,
      signal: new AbortController().signal,
      onTurnUpdate: () => {},
      disableSessionReuse: true,
      turnRunner: async (_sys, messages): Promise<AgentTurnResult> => {
        turn += 1;
        if (turn === 1) {
          return {
            text: '',
            thinking: '',
            toolCalls: [
              { id: 'gs-all', name: 'generate_deck_scripts', args: { mode: 'all' } },
              { id: 'gs-12', name: 'generate_deck_scripts', args: { mode: 'all', slideNumbers: [1, 2] } },
              { id: 'gs-1', name: 'generate_deck_scripts', args: { mode: 'all', slideNumbers: [1] } },
            ],
          };
        }
        outAll = findToolResult(messages, 'gs-all')?.output;
        outMulti = findToolResult(messages, 'gs-12')?.output;
        outSingle = findToolResult(messages, 'gs-1')?.output;
        return { text: '已处理。', thinking: '', toolCalls: [] };
      },
    });

    assert.equal(outAll?.ok, false);
    assert.match(String(outAll?.error ?? ''), /防扩散保护/);
    assert.equal(outMulti?.ok, false);
    assert.match(String(outMulti?.error ?? ''), /P02/);
    assert.equal(outSingle?.ok, true);
    assert.deepEqual(scriptInvocations, [{ mode: 'all', slideNumbers: [1] }]);
  }

  scriptInvocations.length = 0;
  {
    let outOutside: Record<string, unknown> | undefined;
    let outInside: Record<string, unknown> | undefined;
    let turn = 0;
    await runStudioAgent({
      host,
      mode: 'chat',
      chatChannel: 'script',
      userPrompt: '把第 2、3 页讲稿重新生成一下',
      activeSlideIndex: 0,
      signal: new AbortController().signal,
      onTurnUpdate: () => {},
      disableSessionReuse: true,
      turnRunner: async (_sys, messages): Promise<AgentTurnResult> => {
        turn += 1;
        if (turn === 1) {
          return {
            text: '',
            thinking: '',
            toolCalls: [
              { id: 'sc-out', name: 'generate_deck_scripts', args: { mode: 'all', slideNumbers: [1, 2, 3] } },
              { id: 'sc-in', name: 'generate_deck_scripts', args: { mode: 'all', slideNumbers: [2, 3] } },
            ],
          };
        }
        outOutside = findToolResult(messages, 'sc-out')?.output;
        outInside = findToolResult(messages, 'sc-in')?.output;
        return { text: '完成。', thinking: '', toolCalls: [] };
      },
    });
    assert.equal(outOutside?.ok, false);
    assert.match(String(outOutside?.error ?? ''), /P01/);
    assert.equal(outInside?.ok, true);
    assert.deepEqual(scriptInvocations, [{ mode: 'all', slideNumbers: [2, 3] }]);
  }

  scriptInvocations.length = 0;
  {
    let outGlobal: Record<string, unknown> | undefined;
    let turn = 0;
    await runStudioAgent({
      host,
      mode: 'chat',
      chatChannel: 'script',
      userPrompt: '帮我重顺全篇讲稿',
      activeSlideIndex: 0,
      signal: new AbortController().signal,
      onTurnUpdate: () => {},
      disableSessionReuse: true,
      turnRunner: async (_sys, messages): Promise<AgentTurnResult> => {
        turn += 1;
        if (turn === 1) {
          return {
            text: '',
            thinking: '',
            toolCalls: [{ id: 'gl-all', name: 'generate_deck_scripts', args: { mode: 'all' } }],
          };
        }
        outGlobal = findToolResult(messages, 'gl-all')?.output;
        return { text: '完成全篇。', thinking: '', toolCalls: [] };
      },
    });
    assert.equal(outGlobal?.ok, true);
    assert.equal(scriptInvocations.length, 1);
  }

  {
    const partialProj = makeGuardrailProject('p1-14-missing-scripts', [
      makeGuardrailSlide('m1', 0, '页一', '<p>一</p>'),
      makeGuardrailSlide('m2', 1, '页二', '<p>二</p>'),
      makeGuardrailSlide('m3', 2, '页三', '<p>三</p>'),
    ]);
    const partialCalls: Array<{ mode: 'all' | 'missing'; slideNumbers?: number[] }> = [];
    const partialHost = makeAuditHost(partialProj, { onDeckScripts: (c) => partialCalls.push(c) });

    let anchoredOut: Record<string, unknown> | undefined;
    let t1 = 0;
    await runStudioAgent({
      host: partialHost,
      mode: 'chat',
      chatChannel: 'script',
      userPrompt: '把第 1 页补齐口播稿',
      activeSlideIndex: 0,
      signal: new AbortController().signal,
      onTurnUpdate: () => {},
      disableSessionReuse: true,
      turnRunner: async (_sys, messages): Promise<AgentTurnResult> => {
        t1 += 1;
        if (t1 === 1) {
          return { text: '', thinking: '', toolCalls: [{ id: 'ms-anchored', name: 'generate_deck_scripts', args: { mode: 'missing' } }] };
        }
        anchoredOut = findToolResult(messages, 'ms-anchored')?.output;
        return { text: '已拦截。', thinking: '', toolCalls: [] };
      },
    });
    assert.equal(anchoredOut?.ok, false, 'single-page anchored prompt must not sweep all missing slides');
    assert.equal(partialCalls.length, 0);

    let fillOut: Record<string, unknown> | undefined;
    let t2 = 0;
    await runStudioAgent({
      host: partialHost,
      mode: 'chat',
      chatChannel: 'script',
      userPrompt: '帮我补齐缺失的口播稿',
      activeSlideIndex: 0,
      signal: new AbortController().signal,
      onTurnUpdate: () => {},
      disableSessionReuse: true,
      turnRunner: async (_sys, messages): Promise<AgentTurnResult> => {
        t2 += 1;
        if (t2 === 1) {
          return { text: '', thinking: '', toolCalls: [{ id: 'ms-fill', name: 'generate_deck_scripts', args: { mode: 'missing' } }] };
        }
        fillOut = findToolResult(messages, 'ms-fill')?.output;
        return { text: '已补齐。', thinking: '', toolCalls: [] };
      },
    });
    assert.equal(fillOut?.ok, true, 'explicit missing-fill prompt without single-page anchor should allow mode=missing');
    assert.equal(partialCalls.length, 1);
  }
});

test('P1-15: incremental build maps outline specs to actual project.slides indices for batch output, check_deck_layout, delivery, focus, mutation guard, and StudioSlideJobs', async () => {
  const initialSlides = [
    makeGuardrailSlide('s1', 0, '封面', '<p>封面</p>'),
    makeGuardrailSlide('s3', 1, '已有三', '<p>三</p>'),
    makeGuardrailSlide('s4', 2, '已有四', '<p>四</p>'),
    makeGuardrailSlide('s5', 3, '已有五', '<p>五</p>'),
  ];
  const project = makeGuardrailProject('p1-15-skew-chat', initialSlides);
  project.outline!.slides = [
    { id: 's1', layoutId: 'cover', chapter: '一', title: '封面', pointsMarkdown: '', visualBrief: '', speakerIntent: '', conclusion: '', budgetSec: 45 },
    { id: 's2-hist-pending', layoutId: 'auto', chapter: '二', title: '历史未生成页', pointsMarkdown: '', visualBrief: '', speakerIntent: '', conclusion: '', budgetSec: 60 },
    { id: 's3', layoutId: 'auto', chapter: '三', title: '已有三', pointsMarkdown: '', visualBrief: '', speakerIntent: '', conclusion: '', budgetSec: 60 },
    { id: 's4', layoutId: 'auto', chapter: '四', title: '已有四', pointsMarkdown: '', visualBrief: '', speakerIntent: '', conclusion: '', budgetSec: 60 },
    { id: 's5', layoutId: 'auto', chapter: '五', title: '已有五', pointsMarkdown: '', visualBrief: '', speakerIntent: '', conclusion: '', budgetSec: 60 },
    { id: 's6-new', layoutId: 'auto', chapter: '六', title: '本次新增六', pointsMarkdown: '', visualBrief: '', speakerIntent: '', conclusion: '', budgetSec: 60 },
    { id: 's7-new', layoutId: 'auto', chapter: '七', title: '本次新增七', pointsMarkdown: '', visualBrief: '', speakerIntent: '', conclusion: '', budgetSec: 60 },
  ];

  const inspectedSlices: Array<number[] | undefined> = [];
  const focusedIndices: number[] = [];
  const host = makeAuditHost(project, {
    onInspect: (onlyVisibleSlides) => inspectedSlices.push(onlyVisibleSlides),
    onFocus: (idx) => focusedIndices.push(idx),
  });

  let batchOut: Record<string, unknown> | undefined;
  let checkOut: Record<string, unknown> | undefined;
  let turn = 0;
  const finalMsg = await runStudioAgent({
    host,
    mode: 'chat',
    userPrompt: '继续生成新增的第 6、7 页',
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
    disableSessionReuse: true,
    turnRunner: async (_sys, messages): Promise<AgentTurnResult> => {
      turn += 1;
      if (turn === 1) {
        return { text: '', thinking: '', toolCalls: [{ id: 'inc-gen', name: 'generate_slides_batch', args: { slideNumbers: [6, 7] } }] };
      }
      if (turn === 2) {
        batchOut = findToolResult(messages, 'inc-gen')?.output;
        return { text: '', thinking: '', toolCalls: [{ id: 'inc-check', name: 'check_deck_layout', args: {} }] };
      }
      checkOut = findToolResult(messages, 'inc-check')?.output;
      return { text: '新增两页已生成并通过质检。', thinking: '', toolCalls: [] };
    },
  });

  assert.deepEqual(project.slides.map((s) => s.id), ['s1', 's3', 's4', 's5', 's6-new', 's7-new']);
  assert.deepEqual(batchOut?.generatedSlideNumbers, [5, 6]);
  assert.match(String(batchOut?.nextStepHint ?? ''), /\[5,6\]/);
  assert.deepEqual(inspectedSlices, [[5, 6]]);
  assert.deepEqual(checkOut?.scopedSlideNumbers, [5, 6]);
  assert.equal(finalMsg.kind, 'deck-ready');
  assert.deepEqual(finalMsg.delivery, {
    scope: 'incremental',
    slideIds: ['s6-new', 's7-new'],
    slideNumbers: [5, 6],
    totalSlides: 6,
  });
  assert.equal(focusedIndices.at(-1), 4);

  const buildProj = makeGuardrailProject('p1-15-skew-build', [
    makeGuardrailSlide('a1', 0, '封面', '<p>封面</p>'),
    makeGuardrailSlide('a4', 1, '已有尾页', '<p>尾页原稿</p>'),
  ]);
  buildProj.outline!.slides = [
    { id: 'a1', layoutId: 'cover', chapter: '一', title: '封面', pointsMarkdown: '', visualBrief: '', speakerIntent: '', conclusion: '', budgetSec: 45 },
    { id: 'a2-pending', layoutId: 'auto', chapter: '二', title: '历史待定页', pointsMarkdown: '', visualBrief: '', speakerIntent: '', conclusion: '', budgetSec: 60 },
    { id: 'a3-new', layoutId: 'auto', chapter: '三', title: '本次新增页', pointsMarkdown: '', visualBrief: '', speakerIntent: '', conclusion: '', budgetSec: 60 },
    { id: 'a4', layoutId: 'closing', chapter: '四', title: '已有尾页', pointsMarkdown: '', visualBrief: '', speakerIntent: '', conclusion: '', budgetSec: 45 },
  ];
  const buildInspected: Array<number[] | undefined> = [];
  const buildHost = makeAuditHost(buildProj, { onInspect: (vis) => buildInspected.push(vis) });

  let badEditOut: Record<string, unknown> | undefined;
  let goodEditOut: Record<string, unknown> | undefined;
  let bt = 0;
  await runStudioAgent({
    host: buildHost,
    mode: 'build-deck',
    incrementalSlideNumbers: [3],
    userPrompt: '仅生成并质检本次新增页',
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
    disableSessionReuse: true,
    turnRunner: async (_sys, messages): Promise<AgentTurnResult> => {
      bt += 1;
      if (bt === 1) {
        return { text: '', thinking: '', toolCalls: [{ id: 'b-gen', name: 'generate_slides_batch', args: { slideNumbers: [3] } }] };
      }
      if (bt === 2) {
        return {
          text: '',
          thinking: '',
          toolCalls: [
            { id: 'b-edit-old', name: 'edit_slide', args: { slideNumber: 3, edits: [{ oldString: '尾页原稿', newString: '篡改尾页' }] } },
            { id: 'b-edit-new', name: 'edit_slide', args: { slideNumber: 2, edits: [{ oldString: '生成正文', newString: '精修新增正文' }] } },
            { id: 'b-check', name: 'check_deck_layout', args: {} },
          ],
        };
      }
      badEditOut = findToolResult(messages, 'b-edit-old')?.output;
      goodEditOut = findToolResult(messages, 'b-edit-new')?.output;
      return { text: '增量构建完成。', thinking: '', toolCalls: [] };
    },
  });

  assert.deepEqual(buildProj.slides.map((s) => s.id), ['a1', 'a3-new', 'a4']);
  assert.equal(badEditOut?.ok, false);
  assert.match(String(badEditOut?.error ?? ''), /增量构建保护/);
  assert.equal(goodEditOut?.ok, true);
  assert.deepEqual(buildInspected, [[2]]);

  const jobProj = makeGuardrailProject('p1-15-job-incomplete', [
    makeGuardrailSlide('j1', 0, '封面', '<p>封面</p>'),
    makeGuardrailSlide('j3', 1, '正文', '<p>正文</p>'),
  ]);
  jobProj.outline!.slides = [
    { id: 'j1', layoutId: 'cover', chapter: '一', title: '封面', pointsMarkdown: '', visualBrief: '', speakerIntent: '', conclusion: '', budgetSec: 45 },
    { id: 'j2-pending', layoutId: 'auto', chapter: '二', title: '历史挂起', pointsMarkdown: '', visualBrief: '', speakerIntent: '', conclusion: '', budgetSec: 60 },
    { id: 'j3', layoutId: 'auto', chapter: '三', title: '正文', pointsMarkdown: '', visualBrief: '', speakerIntent: '', conclusion: '', budgetSec: 60 },
    { id: 'j4-new', layoutId: 'auto', chapter: '四', title: '新增页', pointsMarkdown: '', visualBrief: '', speakerIntent: '', conclusion: '', budgetSec: 60 },
  ];
  const jobHost = makeAuditHost(jobProj);
  await syncInPlaceGeneratingSlides(jobProj, ['j4-new'], jobHost);
  jobProj.slides[2].status = 'error';
  jobProj.slides[2].error = '生成超时';
  const jobs = new StudioSlideJobs(
    {
      host: jobHost,
      mode: 'chat',
      userPrompt: '生成新增页',
      signal: new AbortController().signal,
      onTurnUpdate: () => {},
    },
    async () => ({ callId: 'noop', name: 'generate_slides_batch', output: { ok: true } }),
  );
  jobs.job = {
    id: 'job-skew',
    userPrompt: '生成新增页',
    outlineHash: 'h',
    targetIds: ['j4-new'],
    pendingIds: ['j4-new'],
    phase: 'checking',
    mode: 'chat',
    incremental: true,
  };
  assert.deepEqual(jobs.incompletePages(), ['P3 生成超时']);
});

test('P2-15: auditScriptText, auditGuidanceCard, edit_slide_scripts, and detectScriptQualityIssues enforce effective bannedWords, and write_slide skips passive guardrail on style-only rewrites', async () => {
  const scriptRes = auditScriptText('这一页我们用超级生态抓手直接打通财务对账。', 1, ['超级生态', '抓手']);
  assert.equal(scriptRes.needsFix, true);
  assert.equal(scriptRes.issues.filter((i) => i.ruleId === 'banned_word').length, 2);

  const guidanceRes = auditGuidanceCard(
    {
      headline: '财务自动化对账',
      flow: ['看老流程', '看新做法'],
      keyFacts: ['接入超级底座后零漏检'],
      transition: '看下一张排期表',
    },
    2,
    ['超级底座'],
  );
  assert.equal(guidanceRes.needsFix, true);
  assert.ok(guidanceRes.issues.some((i) => i.ruleId === 'banned_word' && i.suggestion.includes('超级底座')));

  await updateSettings({ scriptStyle: { bannedWords: ['定制禁词X', '定制禁词Y'] } });
  try {
    const qSlide = makeGuardrailSlide('q1', 0, '业务指标', '<p>日均处理 5 万单</p>');
    const qCardsScriptBanned: SlideCards = {
      guidance: { headline: '日均处理 5 万单', flow: ['看规模'], keyFacts: [], transition: '' },
      verbatim: { script: '这套流程用定制禁词X帮团队把日均处理量拉到五万单。' },
    };
    const qCardsGuidanceBanned: SlideCards = {
      guidance: { headline: '定制禁词Y落地效果', flow: ['看规模'], keyFacts: [], transition: '' },
      verbatim: { script: '团队上线两周后，每天稳定处理五万单财务核对。' },
    };
    const flaggedScript = detectScriptQualityIssues([qSlide], new Map([[0, qCardsScriptBanned]]), [0]);
    assert.equal(flaggedScript.length, 1);
    assert.ok(flaggedScript[0].reasons.some((r) => r.includes('定制禁词X')));
    const flaggedGuidance = detectScriptQualityIssues([qSlide], new Map([[0, qCardsGuidanceBanned]]), [0]);
    assert.equal(flaggedGuidance.length, 1);
    assert.ok(flaggedGuidance[0].reasons.some((r) => r.includes('定制禁词Y')));
    assert.deepEqual(detectScriptQualityIssues([qSlide], new Map([[0, qCardsScriptBanned]]), [0], []), []);

    {
      const scriptProj = makeGuardrailProject('p2-15-edit-scripts-banned', [
        makeGuardrailSlide('es1', 0, '对账流程', '<p>对账</p>', '第一周接通只读接口。'),
      ]);
      const scriptHost = makeAuditHost(scriptProj);
      let firstEditOut: Record<string, unknown> | undefined;
      let secondEditOut: Record<string, unknown> | undefined;
      let turn = 0;
      await runStudioAgent({
        host: scriptHost,
        mode: 'chat',
        chatChannel: 'script',
        userPrompt: '改一下第 1 页口播稿',
        activeSlideIndex: 0,
        signal: new AbortController().signal,
        onTurnUpdate: () => {},
        disableSessionReuse: true,
        turnRunner: async (_sys, messages): Promise<AgentTurnResult> => {
          turn += 1;
          if (turn === 1) {
            return {
              text: '',
              thinking: '',
              toolCalls: [{
                id: 'es-hit',
                name: 'edit_slide_scripts',
                args: { updates: [{ slideNumber: 1, script: '第一周用定制禁词X接通只读接口，第二周上线人工审批。' }], reason: '扩写口播' },
              }],
            };
          }
          if (turn === 2) {
            firstEditOut = findToolResult(messages, 'es-hit')?.output;
            return {
              text: '',
              thinking: '',
              toolCalls: [{
                id: 'es-fix',
                name: 'edit_slide_scripts',
                args: { updates: [{ slideNumber: 1, script: '第一周用定制禁词Y接通只读接口，第二周上线人工审批。' }], reason: '二次修改' },
              }],
            };
          }
          secondEditOut = findToolResult(messages, 'es-fix')?.output;
          return { text: '已修改。', thinking: '', toolCalls: [] };
        },
      });
      assert.equal(firstEditOut?.ok, true);
      assert.ok(firstEditOut?.copyAudit);
      const hits = (firstEditOut?.copyAudit as { hits: Array<{ rule: string; excerpt: string }> }).hits;
      assert.ok(hits.some((h) => h.rule.includes('禁用词') && h.excerpt.includes('定制禁词X')));
      assert.equal(secondEditOut?.ok, true);
      assert.equal('copyAudit' in (secondEditOut ?? {}), false);
    }

    {
      const gProj = makeGuardrailProject('p2-15-edit-guidance-banned', [
        makeGuardrailSlide('eg1', 0, '对账流程', '<p>对账</p>', '第一周接通只读接口。'),
      ]);
      const gHost = makeAuditHost(gProj);
      let gOut: Record<string, unknown> | undefined;
      let turn = 0;
      await runStudioAgent({
        host: gHost,
        mode: 'chat',
        chatChannel: 'script',
        userPrompt: '修改第 1 页提词指导卡',
        activeSlideIndex: 0,
        signal: new AbortController().signal,
        onTurnUpdate: () => {},
        disableSessionReuse: true,
        turnRunner: async (_sys, messages): Promise<AgentTurnResult> => {
          turn += 1;
          if (turn === 1) {
            return {
              text: '',
              thinking: '',
              toolCalls: [{
                id: 'eg-hit',
                name: 'edit_slide_scripts',
                args: { updates: [{ slideNumber: 1, headline: '定制禁词Y核心亮点' }], reason: '调整提词卡标题' },
              }],
            };
          }
          gOut = findToolResult(messages, 'eg-hit')?.output;
          return { text: '已修改。', thinking: '', toolCalls: [] };
        },
      });
      assert.equal(gOut?.ok, true);
      assert.ok(gOut?.copyAudit);
      const gHits = (gOut?.copyAudit as { hits: Array<{ rule: string; excerpt: string }> }).hits;
      assert.ok(gHits.some((h) => h.rule.includes('禁用词') && h.excerpt.includes('定制禁词Y')));
    }

    {
      const writeProj = makeGuardrailProject('p2-15-write-slide-consistency', [
        makeGuardrailSlide('ws1', 0, '旧页', '<p class="old">核心在于：定制禁词X加速交付。</p>'),
      ]);
      const writeHost = makeAuditHost(writeProj);

      let layoutOnlyOut: Record<string, unknown> | undefined;
      let t1 = 0;
      await runStudioAgent({
        host: writeHost,
        mode: 'chat',
        userPrompt: '给第 1 页换一个双栏版式，文字保持不变',
        activeSlideIndex: 0,
        signal: new AbortController().signal,
        onTurnUpdate: () => {},
        disableSessionReuse: true,
        turnRunner: async (_sys, messages): Promise<AgentTurnResult> => {
          t1 += 1;
          if (t1 === 1) {
            return {
              text: '',
              thinking: '',
              toolCalls: [{
                id: 'ws-layout-only',
                name: 'write_slide',
                args: {
                  slideNumber: 1,
                  sectionHtml:
                    '<section data-label="01 旧页"><div style="display:grid;gap:24px"><h2 style="color:#1d4ed8">旧页</h2><p style="font-size:24px">核心在于：定制禁词X加速交付。</p></div></section>',
                  reason: '仅更换网格版式',
                },
              }],
            };
          }
          layoutOnlyOut = findToolResult(messages, 'ws-layout-only')?.output;
          return { text: '已调整版式。', thinking: '', toolCalls: [] };
        },
      });
      assert.equal(layoutOnlyOut?.ok, true);
      assert.equal('copyAudit' in (layoutOnlyOut ?? {}), false);

      let copyChangedOut: Record<string, unknown> | undefined;
      let t2 = 0;
      await runStudioAgent({
        host: writeHost,
        mode: 'chat',
        userPrompt: '重写第 1 页文案',
        activeSlideIndex: 0,
        signal: new AbortController().signal,
        onTurnUpdate: () => {},
        disableSessionReuse: true,
        turnRunner: async (_sys, messages): Promise<AgentTurnResult> => {
          t2 += 1;
          if (t2 === 1) {
            return {
              text: '',
              thinking: '',
              toolCalls: [{
                id: 'ws-copy-change',
                name: 'write_slide',
                args: {
                  slideNumber: 1,
                  sectionHtml:
                    '<section data-label="01 旧页"><h2>旧页</h2><p>我们采用定制禁词Y来重塑全流程交付。</p></section>',
                  reason: '重写页面文案',
                },
              }],
            };
          }
          copyChangedOut = findToolResult(messages, 'ws-copy-change')?.output;
          return { text: '已重写。', thinking: '', toolCalls: [] };
        },
      });
      assert.equal(copyChangedOut?.ok, true);
      assert.ok(copyChangedOut?.copyAudit);
    }
  } finally {
    await updateSettings({ scriptStyle: {} });
  }
});

test('P1-11: patch_outline syncs project.slides by id (update/move/delete) with reload canvas sync and guards by outline id', async () => {
  const project = makeGuardrailProject('p1_11_patch_sync', [
    { id: 's1', layoutId: 'cover', chapter: '一', title: '封面', conclusion: '开篇', status: 'done', budgetSec: 45, sectionHtml: '<section data-layout="cover"><h1>封面</h1></section>' },
    { id: 's2', layoutId: 'auto', chapter: '二', title: '现状分析', conclusion: '痛点', status: 'done', budgetSec: 60, sectionHtml: '<section data-layout="auto"><h1>现状分析</h1></section>' },
    { id: 's3', layoutId: 'closing', chapter: '三', title: '总结', conclusion: '收尾', status: 'done', budgetSec: 30, sectionHtml: '<section data-layout="closing"><h1>总结</h1></section>' },
  ]);

  const syncCalls: Array<{ mode: string; slideIndex?: number }> = [];
  const host = makeAuditHost(project, { onSync: (mode, slideIndex) => syncCalls.push({ mode, slideIndex }) });
  let turn = 0;
  await runStudioAgent({
    host,
    mode: 'chat',
    userPrompt: '整体调整整套方案大纲：隐藏第2页并改预算为90秒、章节改为核心洞察，把第3页移到第2页，并删除原第2页',
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
    disableSessionReuse: true,
    turnRunner: async () => {
      turn += 1;
      if (turn === 1) {
        return {
          text: '',
          thinking: '',
          toolCalls: [{
            id: 'po-sync',
            name: 'patch_outline',
            args: {
              ops: [
                { op: 'update', slideNumber: 2, slide: { skip: true, budgetSec: 90, chapter: '核心洞察' } },
                { op: 'move', slideNumber: 3, toSlideNumber: 2 },
              ],
            },
          }],
        };
      }
      return { text: '已同步大纲与页面。', thinking: '', toolCalls: [] };
    },
  });

  assert.deepEqual(project.slides.map((s) => s.id), ['s1', 's3', 's2']);
  assert.equal(project.slides[2].skip, true);
  assert.equal(project.slides[2].budgetSec, 90);
  assert.equal(project.slides[2].chapter, '核心洞察');
  assert.ok(syncCalls.some((c) => c.mode === 'reload'));

  let turnDel = 0;
  syncCalls.length = 0;
  await runStudioAgent({
    host,
    mode: 'chat',
    userPrompt: '删除整套大纲第3页',
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
    disableSessionReuse: true,
    turnRunner: async () => {
      turnDel += 1;
      if (turnDel === 1) {
        return { text: '', thinking: '', toolCalls: [{ id: 'po-del', name: 'patch_outline', args: { ops: [{ op: 'delete', slideNumber: 3 }] } }] };
      }
      return { text: '已删除第3页。', thinking: '', toolCalls: [] };
    },
  });
  assert.deepEqual(project.slides.map((s) => s.id), ['s1', 's3']);
  assert.ok(syncCalls.some((c) => c.mode === 'reload'));

  const gapProject = makeGuardrailProject('p1_11_guard_gap', [
    { id: 'g1', layoutId: 'cover', chapter: '一', title: '封面', conclusion: '', status: 'done', budgetSec: 45, sectionHtml: '<section><h1>封面</h1></section>' },
    { id: 'g3', layoutId: 'auto', chapter: '三', title: '第三页', conclusion: '', status: 'done', budgetSec: 60, sectionHtml: '<section><h1>第三页</h1></section>' },
  ]);
  gapProject.outline!.slides.splice(1, 0, {
    id: 'g2-pending',
    layoutId: 'auto',
    chapter: '二',
    title: '未生成占位',
    conclusion: '',
    pointsMarkdown: '',
    visualBrief: '',
    speakerIntent: '',
    budgetSec: 60,
  });
  const gapHost = makeAuditHost(gapProject);
  let gapOut: Record<string, unknown> | undefined;
  let gt = 0;
  await runStudioAgent({
    host: gapHost,
    mode: 'chat',
    activeSlideIndex: 0,
    userPrompt: '改一下当前页标题',
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
    disableSessionReuse: true,
    turnRunner: async (_sys, msgs) => {
      gt += 1;
      if (gt === 1) {
        return {
          text: '',
          thinking: '',
          toolCalls: [{ id: 'po-gap', name: 'patch_outline', args: { ops: [{ op: 'update', slideNumber: 3, slide: { title: '越界改P3' } }] } }],
        };
      }
      const last = msgs[msgs.length - 1];
      if (last?.role === 'tool' && last.results?.[0]) gapOut = last.results[0].output as Record<string, unknown>;
      return { text: '完成', thinking: '', toolCalls: [] };
    },
  });
  assert.equal(gapOut?.ok, false, 'mutation guard must block updating generated g3 at outline slideNumber 3');
});

test('P1-12: syncInPlaceGeneratingSlides skips historical pending outline slides and generate_slides_batch commits by slide.id', async () => {
  const project = makeGuardrailProject('p1_12_pending_skip', [
    { id: 'h1', layoutId: 'cover', chapter: '一', title: '封面', conclusion: '', status: 'done', budgetSec: 45, sectionHtml: '<section><h1>封面</h1></section>' },
    { id: 'h2', layoutId: 'auto', chapter: '二', title: '核心方案', conclusion: '', status: 'done', budgetSec: 60, sectionHtml: '<section><h1>核心方案</h1></section>' },
  ]);
  project.outline!.slides.push(
    { id: 'h3-hist-pending', layoutId: 'auto', chapter: '三', title: '历史未确认页', conclusion: '', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 60 },
    { id: 'h4-new-target', layoutId: 'auto', chapter: '四', title: '本次新增页', conclusion: '', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 60 },
  );

  const syncCalls: Array<{ mode: string; slideIndex?: number }> = [];
  const host = makeAuditHost(project, { onSync: (mode, slideIndex) => syncCalls.push({ mode, slideIndex }) });
  const synced = await syncInPlaceGeneratingSlides(project, ['h4-new-target'], host);
  assert.equal(synced.changed, true);
  assert.equal(synced.firstTargetIndex, 2);
  assert.deepEqual(project.slides.map((s) => s.id), ['h1', 'h2', 'h4-new-target']);
  assert.equal(project.slides[2].status, 'generating');

  project.slides = project.slides.slice(0, 2);
  syncCalls.length = 0;
  let turn = 0;
  await runStudioAgent({
    host,
    mode: 'chat',
    userPrompt: '在最后直接新增并生成第4页「本次新增页」',
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
    disableSessionReuse: true,
    turnRunner: async () => {
      turn += 1;
      if (turn === 1) {
        return { text: '', thinking: '', toolCalls: [{ id: 'gb-4', name: 'generate_slides_batch', args: { slideNumbers: [4] } }] };
      }
      return { text: '已生成第4页。', thinking: '', toolCalls: [] };
    },
  });

  assert.deepEqual(project.slides.map((s) => s.id), ['h1', 'h2', 'h4-new-target']);
  assert.equal(project.slides[2].status, 'done');
  assert.ok(project.slides[2].sectionHtml.includes('本次新增页'));
  const singleCommit = syncCalls.find((c) => c.mode === 'single');
  assert.equal(singleCommit?.slideIndex, 2);
});

test('P1-27 & P2: StudioSlideJobs allows subset rebuild after checking, retries micro-batch 503, and re-inserts only failing slideId on save error', async () => {
  const project = makeAuditDeckProject('slide_job_subset_p1');
  let batchAttempts = 0;
  const progressLabels: string[] = [];

  const host = makeAuditHost(project, {
    setProgress: (p) => { if (p?.label) progressLabels.push(p.label); },
    generateSlidesBatchFromSpecs: async (input) => {
      batchAttempts += 1;
      if (batchAttempts === 1) throw new Error('HTTP 503 Service Unavailable');
      const map = new Map<number, { sectionHtml: string }>();
      for (const item of input.items) {
        map.set(item.slideIndex, { sectionHtml: `<section data-rebuilt="1">P${item.slideIndex + 1}</section>` });
      }
      return map;
    },
  });

  const runParams: StudioAgentRunParams = {
    host,
    mode: 'chat',
    userPrompt: '重做第 2 页',
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
  };

  const generatedBatches: number[][] = [];
  const jobs = new StudioSlideJobs(runParams, async (call, p) => {
    const nums = (call.args.slideNumbers as number[]) ?? [];
    generatedBatches.push(nums);
    if (p.host.generateSlidesBatchFromSpecs && project.outline) {
      const items = nums.map((n) => ({ slideIndex: n - 1, slideSpec: project.outline!.slides[n - 1] }));
      const map = await p.host.generateSlidesBatchFromSpecs({ outline: project.outline, items, brief: project.brief });
      for (const [idx, val] of map.entries()) {
        project.slides[idx].sectionHtml = val.sectionHtml;
        project.slides[idx].status = 'done';
        await p.host.writeDeckAndSyncCanvas('single', idx);
      }
    }
    return { callId: call.id, name: call.name, output: { ok: true } };
  });

  project.slides.forEach((s) => { s.status = 'generating'; s.sectionHtml = ''; });
  const firstReceipt = await jobs.accept({ id: 'c1', name: 'generate_slides_batch', args: {} });
  assert.equal((firstReceipt.output as { status?: string }).status, 'accepted');
  jobs.notifyPlannerIdle();
  await jobs.join();
  assert.equal(jobs.job?.phase, 'checking');
  assert.equal(batchAttempts, 2, 'generateSlidesBatchFromSpecs should retry once on 503');
  assert.ok(progressLabels.some((l) => l.includes('重试') && l.includes('P01')));

  const bounced = await jobs.accept({ id: 'c2', name: 'generate_slides_batch', args: {} });
  assert.equal((bounced.output as { status?: string }).status, 'checking');

  const subsetReceipt = await jobs.accept({ id: 'c3', name: 'generate_slides_batch', args: { slideNumbers: [2] } });
  assert.equal((subsetReceipt.output as { status?: string }).status, 'accepted');
  jobs.notifyPlannerIdle();
  await jobs.join();
  assert.deepEqual(generatedBatches[generatedBatches.length - 1], [2]);

  // Save failure on s1 re-inserts only s1 without overwriting concurrent s2 completion
  const failProj = makeAuditDeckProject('slide_job_save_fail');
  failProj.outline!.slides = failProj.outline!.slides.slice(0, 2);
  failProj.slides = failProj.slides.slice(0, 2).map((s) => ({ ...s, status: 'generating' as const }));
  let releaseS1Fail!: () => void;
  const s1Gate = new Promise<void>((resolve) => { releaseS1Fail = resolve; });
  const failHost = makeAuditHost(failProj, {
    writeDeckAndSyncCanvas: async (_mode, index) => {
      if (index === 0) {
        await s1Gate;
        throw new Error('disk full on s1');
      }
    },
  });
  const failJobs = new StudioSlideJobs(
    { host: failHost, mode: 'chat', userPrompt: '生成', signal: new AbortController().signal, onTurnUpdate: () => {} },
    async (_call, params) => {
      failProj.slides[0].status = 'done';
      failProj.slides[1].status = 'done';
      const p0 = params.host.writeDeckAndSyncCanvas('single', 0).catch(() => {});
      await params.host.writeDeckAndSyncCanvas('single', 1);
      releaseS1Fail();
      await p0;
      return { callId: 'c', name: 'generate_slides_batch', output: { ok: true } };
    },
  );
  await failJobs.accept({ id: 'call-1', name: 'generate_slides_batch', args: { slideNumbers: [1, 2] } });
  failJobs.notifyPlannerIdle();
  await failJobs.join();
  assert.deepEqual(failProj.slideJob?.pendingIds, ['slide-1']);
  assert.equal(failProj.slides[0].status, 'error');
  assert.equal(failProj.slides[1].status, 'done');
});

test('P2: studio-agent nested <section>, simultaneous hex swap, and extraImages accounting/pruning', () => {
  const nested = '```html\n<section data-label="outer"><section class="inner">A</section><p>After</p></section>\n```';
  const extracted = extractCleanSectionOnly(nested, '<section>fallback</section>');
  assert.ok(extracted.includes('<section class="inner">A</section>'));
  assert.ok(extracted.includes('<p>After</p>'));

  const swapped = replaceHexColorsSinglePass(
    '<section style="background:#111111;color:#222222"><span>#111111</span></section>',
    [
      { from: '#111111', to: '#222222' },
      { from: '#222222', to: '#111111' },
    ],
  );
  assert.equal(swapped.count, 3);
  assert.equal(swapped.html, '<section style="background:#222222;color:#111111"><span>#222222</span></section>');

  const bigChunk = 'A'.repeat(2 * 1024 * 1024);
  const msgs: AgentMessage[] = [
    {
      role: 'tool',
      results: [{ callId: 'c1', name: 'inspect_design_source', output: { ok: true }, extraImages: [{ mimeType: 'image/jpeg', data: bigChunk }] }],
    },
    {
      role: 'tool',
      results: [{ callId: 'c2', name: 'view_slide_screenshot', output: { ok: true }, extraImages: [{ mimeType: 'image/jpeg', data: bigChunk }] }],
    },
    {
      role: 'tool',
      results: [{ callId: 'c3', name: 'view_slide_screenshot', output: { ok: true }, extraImages: [{ mimeType: 'image/jpeg', data: bigChunk }] }],
    },
  ];
  assert.equal(estimateToolImageWireChars(msgs), 3 * bigChunk.length);
  assert.ok(estimateAgentMessagesChars(msgs) >= 3 * 4000);

  const pruned = pruneExcessSessionImages(msgs);
  const firstTool = pruned[0];
  assert.equal(firstTool.role, 'tool');
  if (firstTool.role === 'tool') {
    assert.equal(firstTool.results[0].extraImages, undefined, 'oldest extraImages should be pruned');
  }
  const lastTool = pruned[2];
  assert.equal(lastTool.role, 'tool');
  if (lastTool.role === 'tool') {
    assert.equal(lastTool.results[0].extraImages?.length, 1, 'most recent 2 tool results stay intact');
  }
});
