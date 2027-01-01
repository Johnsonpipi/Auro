import { rendererRequire } from './test-support/renderer-locale';
import { setUiLocale, tr } from './i18n';
import { renderColumn } from './test-support/chart-render';
import { planChartEdit } from './studio-charts/edit';
import { validateComposition } from './studio-charts/snapshot';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import ts from 'typescript';
import { isAllowedStudioAcpTool } from './agy-cli';
import { buildClaudeTurnToolArgs } from './claude-cli';
import { isReadOnlyStudioTool } from './codex-cli';
import type { AgentMessage, AgentToolResultItem, AgentTurnOptions, AgentTurnResult } from './llm-agent';
import { updateSettings } from './settings';
import {
  buildAgentSystemPrompt,
  buildCliSystemPrompt,
  getActiveStudioAgentTools,
  isPureCopyInspectionPrompt,
  resolveChatMutationScope,
  runStudioAgent,
  type StudioAgentHost,
} from './studio-agent';
import { saveStudioProject, writeDeckHtmlFromProject } from './studio-store';
import type { StudioAgentStep, StudioProject, StudioSlide } from './types';

async function loadAgentTimeline(): Promise<{
  toolPhrase: (step: Extract<StudioAgentStep, { kind: 'tool' }>) => { icon: string; running: string; done: string };
  summarizeTurnActions: (steps: StudioAgentStep[]) => string;
}> {
  const filePath = path.resolve(__dirname, '..', 'src', 'prep', 'studio', 'agentTimeline.ts');
  const source = await readFile(filePath, 'utf8');
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exportsObj: Record<string, unknown> = {};
  const modObj = { exports: exportsObj };
  const fn = new Function('exports', 'require', 'module', compiled);
  fn(exportsObj, rendererRequire(() => ({})), modObj);
  return modObj.exports as {
    toolPhrase: (step: Extract<StudioAgentStep, { kind: 'tool' }>) => { icon: string; running: string; done: string };
    summarizeTurnActions: (steps: StudioAgentStep[]) => string;
  };
}

let tmpRoot = '';
let prevStudioRoot: string | undefined;
let prevSettingsRoot: string | undefined;

before(async () => {
  prevStudioRoot = process.env.STUDIO_TEST_ROOT;
  prevSettingsRoot = process.env.SETTINGS_TEST_ROOT;
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'studio-copy-tool-test-'));
  process.env.STUDIO_TEST_ROOT = path.join(tmpRoot, 'studio');
  process.env.SETTINGS_TEST_ROOT = path.join(tmpRoot, 'settings');
  await mkdir(process.env.SETTINGS_TEST_ROOT, { recursive: true });
  await updateSettings({ studioAgent: { engine: 'builtin' }, scriptStyle: {} });
});

after(async () => {
  await updateSettings({ scriptStyle: {} }).catch(() => {});
  if (prevStudioRoot === undefined) delete process.env.STUDIO_TEST_ROOT;
  else process.env.STUDIO_TEST_ROOT = prevStudioRoot;
  if (prevSettingsRoot === undefined) delete process.env.SETTINGS_TEST_ROOT;
  else process.env.SETTINGS_TEST_ROOT = prevSettingsRoot;
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
});

function makeSlide(
  idx: number,
  title: string,
  bodyHtml: string,
  script = '这一页直接展示业务指标与现场落地进度。',
): StudioSlide {
  const pad = String(idx + 1).padStart(2, '0');
  return {
    id: `s-${idx + 1}`,
    layoutId: 'auto',
    chapter: '核心方案',
    title,
    conclusion: `${title}结论`,
    budgetSec: 60,
    status: 'done',
    sectionHtml: `<section data-label="${pad} ${title}"><h2>${title}</h2>${bodyHtml}</section>`,
    cards: {
      guidance: {
        headline: title,
        flow: ['看数据', '讲做法'],
        keyFacts: ['上线 30 天零故障'],
        transition: '接下来看下页细节。',
      },
      verbatim: { script },
    },
  };
}

function makeDeckProject(id: string, slides: StudioSlide[], kind: 'deck' | 'template' = 'deck'): StudioProject {
  return {
    id,
    kind,
    title: '文案体检测试方案',
    phase: 'ready',
    createdAt: '2026-12-24T00:00:00.000Z',
    updatedAt: '2026-12-24T00:00:00.000Z',
    deckVersion: 1,
    brief: { background: '技术评审汇报', notes: '', files: [] },
    outline: {
      projectName: '文案体检测试方案',
      audience: '技术评审委员会',
      positioning: '零侵入接入现有财务系统',
      coreBase: '规则校验与人工审批',
      boundaries: ['只读接入原业务库'],
      styleId: 'cobalt-white',
      brandName: '测试团队',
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
      })),
    },
    slides,
    messages: [],
    revisions: {},
  };
}

function makeHost(project: StudioProject): StudioAgentHost {
  return {
    project,
    async saveProject() {
      await saveStudioProject(project);
    },
    async writeDeckAndSyncCanvas() {
      if (project.outline && project.slides.length > 0) {
        await writeDeckHtmlFromProject(project);
      }
    },
    pushRevision() {},
    focusSlide() {},
    setProgress() {},
    async emitStateChanged() {},
    async inspectDeck() {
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
      return { generated: 0, skippedUser: 0 };
    },
    async generateSingleSlideFromSpec() {
      return { sectionHtml: '<section><p>ok</p></section>' };
    },
  };
}

function extractToolResult(messages: AgentMessage[], callId: string): AgentToolResultItem | undefined {
  for (const m of messages) {
    if (m.role !== 'tool') continue;
    const found = m.results.find((r) => r.callId === callId);
    if (found) return found;
  }
  return undefined;
}

test('audit_deck_copy is read-only and exposed cleanly across all 4 engines (excluded in template & script-only modes)', () => {
  assert.equal(isReadOnlyStudioTool('audit_deck_copy'), true);

  const deckProject = makeDeckProject('tool-expose-deck', [
    makeSlide(0, '首页', '<p>直接说明业务目标。</p>'),
  ]);
  const deckTools = getActiveStudioAgentTools(deckProject);
  const deckToolNames = deckTools.map((t) => t.name);
  assert.ok(deckToolNames.includes('audit_deck_copy'), 'deck mode must expose audit_deck_copy');

  // Claude CLI allowlist
  const claudeArgs = buildClaudeTurnToolArgs('claude', deckToolNames, false);
  assert.ok(
    claudeArgs.allowedTools.includes('mcp__studio__audit_deck_copy'),
    'Claude CLI allowedTools must include mcp__studio__audit_deck_copy',
  );

  // Antigravity ACP allowlist
  const agyAllowedSet = new Set(deckToolNames);
  assert.equal(
    isAllowedStudioAcpTool({ name: 'mcp_studio_audit_deck_copy', kind: 'read' }, agyAllowedSet),
    true,
    'Antigravity ACP must allow mcp_studio_audit_deck_copy',
  );
  assert.equal(
    isAllowedStudioAcpTool(
      {
        name: 'call_mcp_tool',
        kind: 'execute',
        rawInput: { ServerName: 'studio', ToolName: 'audit_deck_copy', Arguments: {} },
      },
      agyAllowedSet,
    ),
    true,
    'Antigravity ACP call_mcp_tool proxy must allow studio/audit_deck_copy',
  );

  // Template mode MUST NOT expose audit_deck_copy
  const tplProject = makeDeckProject('tool-expose-tpl', [
    makeSlide(0, '封面版式', '<p>品牌名称</p>'),
  ], 'template');
  const tplToolNames = getActiveStudioAgentTools(tplProject).map((t) => t.name);
  assert.equal(tplToolNames.includes('audit_deck_copy'), false, 'template mode must exclude audit_deck_copy');

  // Script-only modes MUST expose audit_deck_copy (for read-only script copy audits)
  const scriptTools = getActiveStudioAgentTools(deckProject, 'script', false).map((t) => t.name);
  assert.equal(scriptTools.includes('audit_deck_copy'), true);
  const externalScriptTools = getActiveStudioAgentTools(deckProject, 'script', true).map((t) => t.name);
  assert.equal(externalScriptTools.includes('audit_deck_copy'), true);

  // System prompt stays static (KV-cache identical) and guides audit_deck_copy usage
  const sysA = buildAgentSystemPrompt();
  const sysB = buildAgentSystemPrompt({
    host: makeHost(deckProject),
    mode: 'chat',
    userPrompt: '优化当前文字描述',
    activeSlideIndex: 0,
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
  });
  assert.equal(sysA, sysB, 'buildAgentSystemPrompt must remain byte-identical across calls');
  assert.ok(sysA.includes('audit_deck_copy'));

  const cliDeckPrompt = buildCliSystemPrompt(
    {
      host: makeHost(deckProject),
      mode: 'chat',
      userPrompt: '检查全篇文案',
      signal: new AbortController().signal,
      onTurnUpdate: () => {},
    },
    'Codex CLI',
  );
  assert.ok(cliDeckPrompt.includes('audit_deck_copy'));

  const cliTplPrompt = buildCliSystemPrompt(
    {
      host: makeHost(tplProject),
      mode: 'chat',
      userPrompt: '检查版式',
      signal: new AbortController().signal,
      onTurnUpdate: () => {},
    },
    'Codex CLI',
  );
  assert.equal(cliTplPrompt.includes('audit_deck_copy'), false);
});

test('audit_deck_copy catches AI clichés & custom user bannedWords, passes clean slides, and audits scripts when target=both', async () => {
  await updateSettings({
    scriptStyle: {
      bannedWords: ['超级生态', '降本增效神器'],
    },
  });

  const project = makeDeckProject('audit-exec-1', [
    makeSlide(
      0,
      '方案总览',
      '<p>核心在于：这并不是简单替代老系统，而是打造超级生态。</p><p>对于一线团队来说，这套流程能稳定提速。</p>',
      '这一页用降本增效神器来概括整个平台价值。',
    ),
    makeSlide(
      1,
      '实施排期',
      '<ul><li>第 1 周完成只读接口联调，核对 12 张核心财务表。</li><li>第 2 周上线审批拦截，人工确认后写回 ERP。</li></ul>',
      '第一周接通只读接口，第二周上线人工审批拦截，全过程留痕。',
    ),
  ]);
  const host = makeHost(project);
  const outputs: Record<string, Record<string, unknown>> = {};

  let turn = 0;
  const finalMsg = await runStudioAgent({
    host,
    mode: 'chat',
    userPrompt: '帮我检查全篇文案，去一下 AI 味',
    activeSlideIndex: 0,
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
    disableSessionReuse: true,
    turnRunner: async (_sys, messages, _tools, _opts: AgentTurnOptions): Promise<AgentTurnResult> => {
      turn += 1;
      if (turn === 1) {
        return {
          text: '',
          thinking: '',
          toolCalls: [
            { id: 'audit-all', name: 'audit_deck_copy', args: {} },
            { id: 'audit-clean', name: 'audit_deck_copy', args: { slideNumbers: [2], target: 'slide' } },
            { id: 'audit-both', name: 'audit_deck_copy', args: { slideNumbers: [1], target: 'both' } },
          ],
        };
      }
      for (const id of ['audit-all', 'audit-clean', 'audit-both']) {
        const res = extractToolResult(messages, id);
        if (res) outputs[id] = res.output;
      }
      return { text: '已完成全篇文案体检。', thinking: '', toolCalls: [] };
    },
  });

  // 1. Whole-deck slide audit catches AI clichés & custom banned word
  const allOut = outputs['audit-all'];
  assert.equal(allOut.ok, true);
  assert.deepEqual(allOut.auditedSlides, [1, 2]);
  assert.equal(allOut.target, 'slide');
  assert.ok(Number(allOut.totalIssues) >= 3, `expected >=3 issues, got ${JSON.stringify(allOut)}`);
  assert.ok(Number(allOut.highSignalCount) >= 3);
  assert.equal(allOut.needsFix, true);
  const allHits = allOut.hits as Array<{ level: string; rule: string; where: string; excerpt: string }>;
  assert.ok(allHits.some((h) => h.rule === '禁用词' && h.excerpt.includes('超级生态')));
  assert.ok(allHits.some((h) => h.rule === '翻案腔'));
  assert.ok(allHits.some((h) => h.rule === '提示语冒号'));
  assert.ok(allHits.every((h) => h.where.startsWith('P01')));

  // 2. Clean slide 2 returns 0 issues
  const cleanOut = outputs['audit-clean'];
  assert.equal(cleanOut.ok, true);
  assert.deepEqual(cleanOut.auditedSlides, [2]);
  assert.equal(cleanOut.totalIssues, 0);
  assert.equal(cleanOut.highSignalCount, 0);
  assert.equal(cleanOut.needsFix, false);
  assert.deepEqual(cleanOut.hits, []);

  // 3. target='both' also audits script and catches script banned word
  const bothOut = outputs['audit-both'];
  assert.equal(bothOut.ok, true);
  assert.equal(bothOut.target, 'both');
  const bothHits = bothOut.hits as Array<{ where: string; rule: string; excerpt: string }>;
  assert.ok(
    bothHits.some((h) => h.where === 'P01(script)' && h.rule === '禁用词' && h.excerpt.includes('降本增效神器')),
    `expected script banned word hit, got ${JSON.stringify(bothHits)}`,
  );

  // 4. Timeline labels & summary formatting for audit_deck_copy
  const { toolPhrase, summarizeTurnActions } = await loadAgentTimeline();
  const auditSteps = (finalMsg.steps ?? []).filter((s) => s.kind === 'tool' && s.toolName === 'audit_deck_copy');
  assert.equal(auditSteps.length, 3);
  const dirtyStep = auditSteps[0];
  const cleanStep = auditSteps[1];
  assert.equal(dirtyStep.kind, 'tool');
  assert.equal(cleanStep.kind, 'tool');
  if (dirtyStep.kind === 'tool' && cleanStep.kind === 'tool') {
    assert.match(dirtyStep.detail ?? '', /检出 \d+ 处文案问题/);
    assert.equal(cleanStep.detail, '文案检查通过');

    const dirtyPhrase = toolPhrase(dirtyStep);
    assert.equal(dirtyPhrase.icon, 'check');
    assert.match(dirtyPhrase.done, /文案去 AI 味检查.*检出 \d+ 处文案问题/);

    const cleanPhrase = toolPhrase(cleanStep);
    assert.equal(cleanPhrase.running, '正在检查文案（第 2 页）…');
    assert.match(cleanPhrase.done, /文案去 AI 味检查.*通过/);
  }
  const summary = summarizeTurnActions(finalMsg.steps ?? []);
  assert.match(summary, /3 项质检/);
});

test('timeline reads slide numbers, edit actions and issue counts from both languages', async () => {
  const { toolPhrase } = await loadAgentTimeline();
  const phrase = (toolName: string, title: string, detail?: string) => toolPhrase({
    kind: 'tool', id: 'test', status: 'done', toolName, title, detail,
  });
  setUiLocale('en');
  try {
    for (const [title, detail] of [
      ['文案去 AI 味检查（第 3 页）', '检出 2 处文案问题'],
      [tr('文案去 AI 味检查（第 {0} 页）', 3), tr('检出 {0} 处文案问题{1}{2}', 2, '', '')],
    ]) {
      const result = phrase('audit_deck_copy', title, detail);
      assert.equal(result.running, 'Checking slide 3 text…');
      assert.equal(result.done, 'Text · 2 issues');
    }
    assert.equal(phrase('manage_slides', 'Delete slide P04').done, 'Deleted P04');
    assert.equal(phrase('generate_slides_batch', 'Created 3 slides').done, 'Built 3 slides');
    assert.equal(phrase('check_deck_layout', 'Check layout', 'Found 1 issue').done, 'Layout · 1 issue');
  } finally {
    setUiLocale('zh-CN');
  }
  assert.match(phrase('check_deck_layout', 'Check layout', 'Found 2 issues').done, /发现 2 处/);
});

test('turn summary separates completed edits from blocked and still-running tools', async () => {
  const { summarizeTurnActions } = await loadAgentTimeline();
  const edit = (n: number, status: 'done' | 'error' | 'running'): StudioAgentStep => ({
    id: String(n), kind: 'tool', toolName: 'edit_slide', title: '页面微调', status, slideIndex: n - 1,
  });
  const summary = summarizeTurnActions([
    edit(1, 'error'), edit(2, 'done'), edit(3, 'error'),
    { id: 'qa', kind: 'tool', toolName: 'check_deck_layout', title: '质检', status: 'done' },
  ]);
  assert.match(summary, /已更新 1 处/);
  assert.match(summary, /已执行 1 项质检/);
  assert.match(summary, /2 项操作未成功/);
  const pending = summarizeTurnActions([edit(1, 'error'), edit(2, 'running')]);
  assert.doesNotMatch(pending, /已更新|已完成/);
  assert.match(pending, /1 项操作进行中/);
  assert.match(summarizeTurnActions([{
    kind: 'tool', id: 'batch', toolName: 'generate_slides_batch', title: '批量生成',
    status: 'error', progressDone: 2, progressTotal: 3,
  }]), /已生成 2 页幻灯片（部分失败）/);
});

test('edit_slide passive guardrail: omits copyAudit on clean copy & Level-B only, surfaces on Level-A/bannedWord, never loops on 2nd edit', async () => {
  await updateSettings({
    scriptStyle: {
      bannedWords: ['黑科技抓手'],
    },
  });

  const project = makeDeckProject('guardrail-edit-1', [
    makeSlide(0, '核心能力', '<p>原稿：每晚 22 点自动拉取对账单，差错自动标红。</p>'),
  ]);
  const host = makeHost(project);

  // Sub-case A: clean copy edit -> copyAudit completely omitted
  {
    let cleanEditOut: Record<string, unknown> | undefined;
    let turn = 0;
    await runStudioAgent({
      host,
      mode: 'chat',
      userPrompt: '修改第 1 页正文时间',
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
              {
                id: 'e-clean',
                name: 'edit_slide',
                args: {
                  slideNumber: 1,
                  edits: [
                    {
                      oldString: '每晚 22 点自动拉取对账单，差错自动标红。',
                      newString: '每天 20 点自动核对账单，异常条目直接标红提醒。',
                    },
                  ],
                  reason: '调整对账时间',
                },
              },
            ],
          };
        }
        cleanEditOut = extractToolResult(messages, 'e-clean')?.output;
        return { text: '已更新。', thinking: '', toolCalls: [] };
      },
    });
    assert.ok(cleanEditOut);
    assert.equal(cleanEditOut.ok, true);
    assert.equal('copyAudit' in cleanEditOut, false, 'clean edit must omit copyAudit completely');
  }

  // Sub-case B: Level-B only (hollow slogan, no Level-A / no banned word) -> zero-noise, omits copyAudit
  {
    let levelBOut: Record<string, unknown> | undefined;
    let turn = 0;
    await runStudioAgent({
      host,
      mode: 'chat',
      userPrompt: '改一下第 1 页表述',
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
              {
                id: 'e-levelb',
                name: 'edit_slide',
                args: {
                  slideNumber: 1,
                  edits: [
                    {
                      oldString: '每天 20 点自动核对账单，异常条目直接标红提醒。',
                      newString: '我们完善财务对账机制，每天 20 点核对账单。',
                    },
                  ],
                },
              },
            ],
          };
        }
        levelBOut = extractToolResult(messages, 'e-levelb')?.output;
        return { text: '已更新。', thinking: '', toolCalls: [] };
      },
    });
    assert.ok(levelBOut);
    assert.equal(levelBOut.ok, true);
    assert.equal('copyAudit' in levelBOut, false, 'Level-B only edit must omit copyAudit');
  }

  // Sub-case C: Level-A + banned word -> surfaces copyAudit on 1st edit, NEVER loops on 2nd edit in same turn
  {
    let firstOut: Record<string, unknown> | undefined;
    let secondOut: Record<string, unknown> | undefined;
    let turn = 0;
    await runStudioAgent({
      host,
      mode: 'chat',
      userPrompt: '重写第 1 页文案',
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
              {
                id: 'e-hit-1',
                name: 'edit_slide',
                args: {
                  slideNumber: 1,
                  edits: [
                    {
                      oldString: '我们完善财务对账机制，每天 20 点核对账单。',
                      newString: '核心在于：这不是简单工具，而是黑科技抓手。',
                    },
                  ],
                },
              },
            ],
          };
        }
        if (turn === 2) {
          firstOut = extractToolResult(messages, 'e-hit-1')?.output;
          // 2nd edit in the SAME turn still contains a Level-A phrase to prove no-loop guarantee!
          return {
            text: '',
            thinking: '',
            toolCalls: [
              {
                id: 'e-hit-2',
                name: 'edit_slide',
                args: {
                  slideNumber: 1,
                  edits: [
                    {
                      oldString: '核心在于：这不是简单工具，而是黑科技抓手。',
                      newString: '说白了，系统自动核对账单并标红差错。',
                    },
                  ],
                },
              },
            ],
          };
        }
        secondOut = extractToolResult(messages, 'e-hit-2')?.output;
        return { text: '已精修完成。', thinking: '', toolCalls: [] };
      },
    });

    assert.ok(firstOut);
    assert.equal(firstOut.ok, true);
    assert.ok(firstOut.copyAudit, '1st edit with Level-A & banned word must attach copyAudit');
    const ca = firstOut.copyAudit as {
      totalIssues: number;
      highSignalCount: number;
      needsFix: boolean;
      hits: Array<{ level: string; rule: string; excerpt: string }>;
    };
    assert.ok(ca.highSignalCount >= 2);
    assert.equal(ca.needsFix, true);
    assert.ok(ca.hits.length <= 5);
    assert.ok(ca.hits.every((h) => h.level === 'A'), 'passive copyAudit must only include Level-A hits');
    assert.ok(ca.hits.some((h) => h.rule === '禁用词' && h.excerpt.includes('黑科技抓手')));

    assert.ok(secondOut);
    assert.equal(secondOut.ok, true);
    assert.equal('copyAudit' in secondOut, false, '2nd edit in same turn must omit copyAudit (no-loop guarantee)');
  }
});

test('write_slide and batch_edit_slides passive guardrails surface Level-A hits once and skip dryRun', async () => {
  await updateSettings({
    scriptStyle: {
      bannedWords: ['超级闭环'],
    },
  });

  const project = makeDeckProject('guardrail-write-batch', [
    makeSlide(0, '第一页', '<p>原始正文一。</p>'),
    makeSlide(1, '第二页', '<p>原始正文二。</p>'),
  ]);
  const host = makeHost(project);

  // 1. write_slide with Level-A hit surfaces copyAudit; follow-up write_slide does not loop
  {
    let w1: Record<string, unknown> | undefined;
    let w2: Record<string, unknown> | undefined;
    let turn = 0;
    await runStudioAgent({
      host,
      mode: 'chat',
      userPrompt: '重写第 1 页',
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
              {
                id: 'w-1',
                name: 'write_slide',
                args: {
                  slideNumber: 1,
                  sectionHtml: '<section data-label="01 第一页"><h2>第一页</h2><p>核心在于：这不是普通方案，而是全新架构。</p></section>',
                },
              },
            ],
          };
        }
        if (turn === 2) {
          w1 = extractToolResult(messages, 'w-1')?.output;
          return {
            text: '',
            thinking: '',
            toolCalls: [
              {
                id: 'w-2',
                name: 'write_slide',
                args: {
                  slideNumber: 1,
                  sectionHtml: '<section data-label="01 第一页"><h2>第一页</h2><p>说白了，我们用只读接口接入财务系统。</p></section>',
                },
              },
            ],
          };
        }
        w2 = extractToolResult(messages, 'w-2')?.output;
        return { text: '完成。', thinking: '', toolCalls: [] };
      },
    });
    assert.ok(w1?.copyAudit, 'write_slide with Level-A hit must attach copyAudit');
    assert.equal('copyAudit' in (w2 ?? {}), false, '2nd write_slide in same turn must not loop copyAudit');
  }

  // 2. batch_edit_slides: dryRun omits copyAudit; real replacement hitting bannedWord surfaces copyAudit
  {
    let dryOut: Record<string, unknown> | undefined;
    let applyOut: Record<string, unknown> | undefined;
    let turn = 0;
    await runStudioAgent({
      host,
      mode: 'chat',
      userPrompt: '把整套所有页的「原始正文」替换掉',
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
              {
                id: 'b-dry',
                name: 'batch_edit_slides',
                args: {
                  dryRun: true,
                  replacements: [{ oldString: '原始正文', newString: '超级闭环方案' }],
                },
              },
              {
                id: 'b-apply',
                name: 'batch_edit_slides',
                args: {
                  dryRun: false,
                  replacements: [{ oldString: '原始正文', newString: '超级闭环方案' }],
                },
              },
            ],
          };
        }
        dryOut = extractToolResult(messages, 'b-dry')?.output;
        applyOut = extractToolResult(messages, 'b-apply')?.output;
        return { text: '已批量替换。', thinking: '', toolCalls: [] };
      },
    });
    assert.equal(dryOut?.ok, true);
    assert.equal('copyAudit' in (dryOut ?? {}), false, 'batch_edit_slides dryRun must not attach copyAudit');
    assert.equal(applyOut?.ok, true);
    assert.ok(applyOut?.copyAudit, 'batch_edit_slides applying banned word must attach copyAudit');
  }
});

test('Review P1 #1: pure copy-inspection prompt resolves read-only scope and blocks edit_slide / batch_edit_slides', async () => {
  assert.equal(isPureCopyInspectionPrompt('检查全篇文案'), true);
  assert.equal(isPureCopyInspectionPrompt('帮我检查一下整套 PPT 文案有没有 AI 味'), true);
  assert.equal(isPureCopyInspectionPrompt('看看这页文案有哪些问题，先别改'), true);
  assert.equal(isPureCopyInspectionPrompt('优化当前的文字描述'), false);
  assert.equal(isPureCopyInspectionPrompt('检查全篇文案并把禁用词改掉'), false);

  const project = makeDeckProject('review-p1-readonly', [
    makeSlide(0, '第一页', '<h1>核心在于：全面赋能</h1><p>正文内容</p>'),
    makeSlide(1, '第二页', '<h1>交付周期 4 周</h1><p>原始正文</p>'),
  ]);
  const scope = resolveChatMutationScope(project, {
    mode: 'chat',
    userPrompt: '检查全篇文案',
    activeSlideIndex: 0,
  });
  assert.equal(scope.mode, 'read-only');

  const host = await makeHost(project);
  let auditOut: Record<string, unknown> | undefined;
  let editOut: Record<string, unknown> | undefined;
  let turn = 0;
  await runStudioAgent({
    host,
    mode: 'chat',
    userPrompt: '检查全篇文案',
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
            { id: 'ro-audit', name: 'audit_deck_copy', args: { target: 'slide' } },
            {
              id: 'ro-edit',
              name: 'edit_slide',
              args: {
                slideNumber: 1,
                edits: [{ oldString: '核心在于：全面赋能', newString: '直接下结论' }],
              },
            },
          ],
        };
      }
      auditOut = extractToolResult(messages, 'ro-audit')?.output;
      editOut = extractToolResult(messages, 'ro-edit')?.output;
      return { text: '仅汇报检查结果。', thinking: '', toolCalls: [] };
    },
  });
  assert.equal(auditOut?.ok, true);
  assert.equal(editOut?.ok, false, 'edit_slide MUST be blocked when user only asked to inspect copy');
  assert.match(String(editOut?.error ?? ''), /只读检查保护/);
  assert.match(project.slides[0].sectionHtml, /核心在于：全面赋能/);
});

test('Review P2 #2: pure style/color edit_slide and batch_edit_slides skip passive copy guardrail', async () => {
  await updateSettings({ scriptStyle: { bannedWords: ['赋能', '闭环'] } });
  const project = makeDeckProject('review-p2-style-only', [
    makeSlide(0, '样式页', '<h1 style="color:red">全面赋能闭环</h1><p>正文</p>'),
    makeSlide(1, '样式页2', '<h1 style="color:red">继续赋能</h1><p>正文2</p>'),
  ]);
  const host = await makeHost(project);

  // Single-slide pure style change
  {
    let out: Record<string, unknown> | undefined;
    let turn = 0;
    await runStudioAgent({
      host,
      mode: 'chat',
      userPrompt: '把第 1 页标题颜色改成蓝色',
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
              {
                id: 'style-1',
                name: 'edit_slide',
                args: {
                  slideNumber: 1,
                  edits: [{ oldString: 'color:red', newString: 'color:blue' }],
                },
              },
            ],
          };
        }
        out = extractToolResult(messages, 'style-1')?.output;
        return { text: '已改色。', thinking: '', toolCalls: [] };
      },
    });
    assert.equal(out?.ok, true);
    assert.equal('copyAudit' in (out ?? {}), false, 'pure color edit must NOT trigger passive copyAudit');
  }

  // Batch pure style change
  {
    let batchOut: Record<string, unknown> | undefined;
    let turn = 0;
    await runStudioAgent({
      host,
      mode: 'chat',
      userPrompt: '把整套所有页的红色都改成绿色',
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
              {
                id: 'style-batch',
                name: 'batch_edit_slides',
                args: {
                  dryRun: false,
                  replacements: [{ oldString: 'color:red', newString: 'color:green' }],
                },
              },
            ],
          };
        }
        batchOut = extractToolResult(messages, 'style-batch')?.output;
        return { text: '已批量改色。', thinking: '', toolCalls: [] };
      },
    });
    assert.equal(batchOut?.ok, true);
    assert.equal('copyAudit' in (batchOut ?? {}), false, 'batch pure color edit must NOT trigger passive copyAudit');
  }
});

test('Review P2 #3 & #4: audit_deck_copy reports missing scripts honestly and script channel prompt guides audit_deck_copy', async () => {
  // #4 (updated by P1-12): Studio script channel (`chatChannel === 'script'`) exposes & guides audit_deck_copy across Builtin & CLI
  const project = makeDeckProject('review-p2-script-empty', [
    { ...makeSlide(0, '无讲稿1', '<p>页面一</p>'), cards: undefined },
    { ...makeSlide(1, '无讲稿2', '<p>页面二</p>'), cards: undefined },
  ]);
  const host = await makeHost(project);
  const scriptParams = {
    host,
    mode: 'chat' as const,
    chatChannel: 'script' as const,
    userPrompt: '检查讲稿',
    activeSlideIndex: 0,
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
  };
  const builtinScriptSys = buildAgentSystemPrompt(scriptParams);
  const cliScriptSys = buildCliSystemPrompt(scriptParams, 'Antigravity CLI', true);
  assert.match(builtinScriptSys, /audit_deck_copy/);
  assert.match(cliScriptSys, /audit_deck_copy/);

  // #3: target='script' when neither slide has cards -> status='no_content', auditedSlides=[], missingScriptSlides=[1,2]
  let scriptOut: Record<string, unknown> | undefined;
  let turn = 0;
  const finalMsg = await runStudioAgent({
    host,
    mode: 'chat',
    userPrompt: '检查全篇讲稿文案',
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
          toolCalls: [{ id: 'empty-script', name: 'audit_deck_copy', args: { target: 'script' } }],
        };
      }
      scriptOut = extractToolResult(messages, 'empty-script')?.output;
      return { text: '暂无讲稿。', thinking: '', toolCalls: [] };
    },
  });
  assert.equal(scriptOut?.ok, true);
  assert.equal(scriptOut?.status, 'no_content');
  assert.deepEqual(scriptOut?.auditedSlides, []);
  assert.deepEqual(scriptOut?.skippedSlides, [1, 2]);
  assert.deepEqual(scriptOut?.missingScriptSlides, [1, 2]);
  assert.match(String(scriptOut?.instruction ?? ''), /尚未生成口播稿/);
  const toolStep = (finalMsg.steps ?? []).find((s) => s.kind === 'tool' && s.toolName === 'audit_deck_copy');
  assert.ok(toolStep && toolStep.kind === 'tool');
  assert.doesNotMatch(toolStep.detail ?? '', /文案检查通过/);
  assert.match(toolStep.detail ?? '', /暂无口播稿/);
});


test('read_slide returns editable row IDs without SVG, and a review turn cannot invoke edit_chart', async () => {
  const page = require('../scripts/studio-chart-fixture.cjs')();
  const { sectionHtml, composition } = renderColumn(page);
  const slide = { ...makeSlide(0, page.title, ''), sectionHtml, composition };
  const project = makeDeckProject('review-chart', [slide]);
  const host = makeHost(project);
  let read: Record<string, unknown> | undefined;
  let write: Record<string, unknown> | undefined;
  let turn = 0;
  await runStudioAgent({
    host, mode: 'chat', userPrompt: '检查全篇文案', activeSlideIndex: 0,
    signal: new AbortController().signal, onTurnUpdate: () => {}, disableSessionReuse: true,
    turnRunner: async (_sys, messages): Promise<AgentTurnResult> => {
      if (++turn === 1) return {
        text: '', thinking: '', toolCalls: [
          { id: 'summary', name: 'read_slide', args: { slideNumber: 1 } },
          { id: 'write', name: 'edit_chart', args: { slideNumber: 1, blockId: 'income',
            operations: [{ op: 'setHighlight', rowId: 'q3' }] } },
        ],
      };
      read = extractToolResult(messages, 'summary')?.output;
      write = extractToolResult(messages, 'write')?.output;
      return { text: '检查完毕。', thinking: '', toolCalls: [] };
    },
  });
  assert.ok(read?.ok);
  assert.match(JSON.stringify(read.composition), /"rowId":"q3"/);
  assert.doesNotMatch(String(read.sectionHtml), /<svg|data-chart/);
  assert.match(String(write?.error), /只读检查保护/);
  assert.equal(slide.composition.spec.layout, 'split-4-8');
  assert.equal(slide.composition.spec.blocks[1].highlight.mode, 'max');
});

test('script agent reads intermediate chart data without SVG or plot ticks', async () => {
  const page = require('../scripts/studio-chart-fixture.cjs')();
  const slide = { ...makeSlide(0, page.title, ''), ...renderColumn(page) };
  const host = makeHost(makeDeckProject('script-chart', [slide]));
  let read: Record<string, unknown> | undefined;
  await runStudioAgent({
    host, mode: 'chat', chatChannel: 'script', userPrompt: '核对本页讲稿数据', activeSlideIndex: 0,
    signal: new AbortController().signal, onTurnUpdate: () => {}, disableSessionReuse: true,
    turnRunner: async (_sys, messages): Promise<AgentTurnResult> => {
      if (!messages.some(m => m.role === 'tool')) return { text: '', thinking: '', toolCalls: [
        { id: 'script', name: 'read_slide_scripts', args: { slideNumbers: [1], includeSlideText: true } },
      ] };
      read = extractToolResult(messages, 'script')?.output;
      return { text: '已核对。', thinking: '', toolCalls: [] };
    },
  });
  assert.ok(read?.ok);
  assert.match(JSON.stringify(read), /Q3\s*165万元/);
  assert.doesNotMatch(JSON.stringify(read), /<svg|data-chart/);
});

test('manage_slides duplicates a chart with a consistent title, leaving its source editable', async () => {
  const page = require('../scripts/studio-chart-fixture.cjs')();
  for (const title of [undefined, '复制的季度回顾']) {
    const slide = { ...makeSlide(0, page.title, ''), conclusion: page.conclusion,
      ...renderColumn(page) };
    const project = makeDeckProject('duplicate-chart', [slide]);
    let turn = 0;
    await runStudioAgent({
      host: makeHost(project), mode: 'chat', userPrompt: '复制第一页', activeSlideIndex: 0,
      signal: new AbortController().signal, onTurnUpdate: () => {}, disableSessionReuse: true,
      turnRunner: async (): Promise<AgentTurnResult> => ++turn === 1 ? { text: '', thinking: '', toolCalls: [
        { id: 'copy', name: 'manage_slides', args: { action: 'duplicate', slideNumber: 1, title } },
      ] } : { text: '已复制。', thinking: '', toolCalls: [] },
    });
    const copy = project.slides[1];
    assert.equal(copy.title, title ?? page.title);
    assert.ok(copy.sectionHtml.includes('>' + copy.title + '</h1>'));
    const change = planChartEdit(copy, { slideId: copy.id, revision: 1, key: validateComposition(copy).key,
      blockId: 'income', syncLinked: true, operations: [{ op: 'setValue', datasetId: 't1', columnId: 'revenue',
        rowId: 'q4', value: '192' }] }, '同步更新标题和结论');
    assert.equal(change.title, title ?? page.title.replace('180', '192'));
    assert.match(change.conclusion, /192/);
    assert.equal(slide.title, page.title);
  }
});
