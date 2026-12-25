import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { isAllowedStudioAcpTool } from './agy-cli';
import { buildClaudeTurnToolArgs } from './claude-cli';
import { isReadOnlyStudioTool } from './codex-cli';
import type { AgentMessage, AgentToolResultItem, AgentTurnResult } from './llm-agent';
import { updateSettings } from './settings';
import {
  buildAgentSystemPrompt,
  buildCliSystemPrompt,
  buildExternalDeckScriptSystemPrompt,
  buildTurnModeDirective,
  getActiveStudioAgentTools,
  runStudioAgent,
  SCRIPT_ONLY_TOOL_NAMES,
  type StudioAgentHost,
} from './studio-agent';
import { detectScriptQualityIssues } from './studio-ai';
import {
  auditGuidanceCard,
  auditScriptText,
  auditSlideCopy,
  extractSlideCopyText,
  isHiddenOpeningTag,
} from './studio-copy-rules';
import { StudioSlideJobs, syncInPlaceGeneratingSlides } from './studio-slide-jobs';
import { saveStudioProject, writeDeckHtmlFromProject } from './studio-store';
import type { SlideCards, StudioProject, StudioSlide } from './types';

let tmpRoot = '';
let prevStudioRoot: string | undefined;
let prevSettingsRoot: string | undefined;

before(async () => {
  prevStudioRoot = process.env.STUDIO_TEST_ROOT;
  prevSettingsRoot = process.env.SETTINGS_TEST_ROOT;
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'audit-studio-guardrails-'));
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

function makeProject(id: string, slides: StudioSlide[]): StudioProject {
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
      })),
    },
    slides,
    messages: [],
    revisions: {},
  };
}

function makeHost(
  project: StudioProject,
  overrides?: Partial<StudioAgentHost> & {
    onInspect?: (onlyVisibleSlides?: number[]) => void;
    onFocus?: (slideIndex: number) => void;
    onSlotImages?: () => void;
    onDeckScripts?: (opts: { mode: 'all' | 'missing'; slideNumbers?: number[] }) => void;
  },
): StudioAgentHost {
  return {
    project,
    async saveProject() {
      await saveStudioProject(project);
    },
    async writeDeckAndSyncCanvas() {
      if (project.outline && project.slides.length > 0 && project.slides.some((s) => s.sectionHtml.trim())) {
        await writeDeckHtmlFromProject(project);
      }
    },
    pushRevision() {},
    focusSlide(slideIndex) {
      overrides?.onFocus?.(slideIndex);
    },
    setProgress() {},
    async emitStateChanged() {},
    async inspectDeck(opts) {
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

function extractToolResult(messages: AgentMessage[], callId: string): AgentToolResultItem | undefined {
  for (const m of messages) {
    if (m.role !== 'tool') continue;
    const hit = m.results.find((r) => r.callId === callId);
    if (hit) return hit;
  }
  return undefined;
}

// ── P1-12: audit_deck_copy in SCRIPT_ONLY_TOOL_NAMES & script-only defaults ──

test('P1-12: audit_deck_copy is exposed in script-only runs across all engines, defaults to script, and breaks read-only deadlock', async () => {
  await updateSettings({ scriptStyle: { bannedWords: ['超级生态'] } });

  assert.equal(SCRIPT_ONLY_TOOL_NAMES.has('audit_deck_copy'), true);
  assert.equal(isReadOnlyStudioTool('audit_deck_copy'), true);

  const project = makeProject('p1-12-script-audit', [
    makeSlide(
      's1',
      0,
      '方案总览',
      '<p>画布里故意放翻案腔：这不是旧工具，而是新平台。</p>',
      '核心在于：我们通过超级生态实现全面提速。',
    ),
    makeSlide(
      's2',
      1,
      '落地排期',
      '<p>排期清晰。</p>',
      '第一周完成只读接口联调，第二周开放人工审批拦截。',
    ),
  ]);

  // 1. Studio script channel & external scriptOnlyMode expose audit_deck_copy with proper target schemas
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

  // CLI allowlists (Claude & Antigravity ACP) include audit_deck_copy in script-only runs
  const extToolNames = externalScriptTools.map((t) => t.name);
  const claudeArgs = buildClaudeTurnToolArgs('claude', extToolNames, false);
  assert.ok(claudeArgs.allowedTools.includes('mcp__studio__audit_deck_copy'));
  assert.equal(
    isAllowedStudioAcpTool({ name: 'mcp_studio_audit_deck_copy', kind: 'read' }, new Set(extToolNames)),
    true,
  );

  // Prompts guide audit_deck_copy cleanly without leaking canvas edit tools
  const extSysPrompt = buildExternalDeckScriptSystemPrompt();
  assert.match(extSysPrompt, /audit_deck_copy/);
  assert.equal(extSysPrompt.includes('write_outline'), false);
  assert.equal(extSysPrompt.includes('edit_slide`'), false);

  const host = makeHost(project);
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

  // 2. Runtime Studio script tab: read-only prompt blocks edit_slide_scripts, allows audit_deck_copy & defaults target='script'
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
        editOut = extractToolResult(messages, 'script-ro-edit')?.output;
        auditOut = extractToolResult(messages, 'script-ro-audit')?.output;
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

  // 3. Runtime external deck workbench (empty sectionHtml): forces target='script' even when model passes 'slide' or 'both'
  {
    const extProject = makeProject('p1-12-external-script', [
      makeSlide('e1', 0, '外稿一', '', '说白了，这是超级生态方案。'),
      makeSlide('e2', 1, '外稿二', '', '第二周完成联调上线。'),
    ]);
    const extHost = makeHost(extProject);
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
        forcedSlideOut = extractToolResult(messages, 'ext-slide-target')?.output;
        forcedBothOut = extractToolResult(messages, 'ext-both-target')?.output;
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
});

// ── P1-13: isHiddenOpeningTag lexical attribute scanner ──────────────────────

test('P1-13: isHiddenOpeningTag and extractSlideCopyText respect attribute quote boundaries and never swallow visible copy', () => {
  // False-positive cases from audit report MUST NOT be classified as hidden
  assert.equal(isHiddenOpeningTag(' data-label="No hidden fees"'), false);
  assert.equal(isHiddenOpeningTag(' class="card hidden flex"'), false);
  assert.equal(isHiddenOpeningTag(' title="avoid style=display:none bugs"'), false);
  assert.equal(isHiddenOpeningTag(' aria-label=\'hidden style="visibility:hidden"\''), false);
  assert.equal(isHiddenOpeningTag(' data-hidden="true" data-style="display:none"'), false);
  assert.equal(isHiddenOpeningTag(' style="--note: \'a; display: none\'; color: #333"'), false);
  assert.equal(isHiddenOpeningTag(' style="/* display: none */ opacity: 0.5"'), false);
  assert.equal(isHiddenOpeningTag(' hidden="false"'), false);

  // Genuine hidden attributes & inline hiding styles MUST still be stripped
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

  // End-to-end PoCs from audit report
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

  // Mixed visible + truly hidden nested nodes inside a section whose data-label contains "hidden"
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

// ── P1-14: Unified read-only guard & generate_deck_scripts scope guard ───────

test('P1-14: executeStudioTool blocks ALL write tools in read-only mode (patch_outline, manage_slides insert, generate_slot_images, generate_deck_scripts)', async () => {
  const project = makeProject('p1-14-readonly-all', [
    makeSlide('s1', 0, '第一页', '<p>核心在于：全面赋能</p>', '第一页讲稿'),
    makeSlide('s2', 1, '第二页', '<p>交付周期 4 周</p>', '第二页讲稿'),
  ]);
  let slotImageCalls = 0;
  let deckScriptCalls = 0;
  const host = makeHost(project, {
    onSlotImages: () => {
      slotImageCalls += 1;
    },
    onDeckScripts: () => {
      deckScriptCalls += 1;
    },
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
            {
              id: 'ro-manage-insert',
              name: 'manage_slides',
              args: { action: 'insert', slideNumber: 3, title: '偷插幻灯片' },
            },
            { id: 'ro-slot-img', name: 'generate_slot_images', args: {} },
            { id: 'ro-gen-scripts', name: 'generate_deck_scripts', args: { mode: 'all' } },
          ],
        };
      }
      for (const id of ['ro-todos', 'ro-audit', 'ro-patch-insert', 'ro-manage-insert', 'ro-slot-img', 'ro-gen-scripts']) {
        const res = extractToolResult(messages, id);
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

  assert.equal(slotImageCalls, 0, 'generate_slot_images must not invoke billing/image service in read-only mode');
  assert.equal(deckScriptCalls, 0, 'generate_deck_scripts must not run in read-only mode');
  assert.equal(project.outline?.projectName, '护栏回归测试方案');
  assert.equal(project.outline?.slides.length, 2);
  assert.equal(project.slides.length, 2);
});

test('P1-14: generate_deck_scripts enforces single-active, scoped, global, and missing-script scope rules', async () => {
  const project = makeProject('p1-14-scripts-scope', [
    makeSlide('s1', 0, '第一页', '<p>一</p>', '已有讲稿一'),
    makeSlide('s2', 1, '第二页', '<p>二</p>', '已有讲稿二'),
    makeSlide('s3', 2, '第三页', '<p>三</p>', '已有讲稿三'),
  ]);
  const scriptInvocations: Array<{ mode: 'all' | 'missing'; slideNumbers?: number[] }> = [];
  const host = makeHost(project, {
    onDeckScripts: (call) => scriptInvocations.push(call),
  });

  // 1. Single-active scope (user on P01 with ambiguous prompt): blocks whole-deck & out-of-scope, allows [1]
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
        outAll = extractToolResult(messages, 'gs-all')?.output;
        outMulti = extractToolResult(messages, 'gs-12')?.output;
        outSingle = extractToolResult(messages, 'gs-1')?.output;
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

  // 2. Scoped prompt ("第 2、3 页"): blocks [1, 2, 3], allows [2, 3]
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
        outOutside = extractToolResult(messages, 'sc-out')?.output;
        outInside = extractToolResult(messages, 'sc-in')?.output;
        return { text: '完成。', thinking: '', toolCalls: [] };
      },
    });
    assert.equal(outOutside?.ok, false);
    assert.match(String(outOutside?.error ?? ''), /P01/);
    assert.equal(outInside?.ok, true);
    assert.deepEqual(scriptInvocations, [{ mode: 'all', slideNumbers: [2, 3] }]);
  }

  // 3. Global prompt allows whole-deck generate_deck_scripts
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
        outGlobal = extractToolResult(messages, 'gl-all')?.output;
        return { text: '完成全篇。', thinking: '', toolCalls: [] };
      },
    });
    assert.equal(outGlobal?.ok, true);
    assert.equal(scriptInvocations.length, 1);
  }

  // 4. Missing-script fill prompt allows mode='missing' across blank slides, while single-page anchor blocks sweeping others
  {
    const partialProj = makeProject('p1-14-missing-scripts', [
      makeSlide('m1', 0, '页一', '<p>一</p>'),
      makeSlide('m2', 1, '页二', '<p>二</p>'),
      makeSlide('m3', 2, '页三', '<p>三</p>'),
    ]);
    const partialCalls: Array<{ mode: 'all' | 'missing'; slideNumbers?: number[] }> = [];
    const partialHost = makeHost(partialProj, {
      onDeckScripts: (c) => partialCalls.push(c),
    });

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
          return {
            text: '',
            thinking: '',
            toolCalls: [{ id: 'ms-anchored', name: 'generate_deck_scripts', args: { mode: 'missing' } }],
          };
        }
        anchoredOut = extractToolResult(messages, 'ms-anchored')?.output;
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
          return {
            text: '',
            thinking: '',
            toolCalls: [{ id: 'ms-fill', name: 'generate_deck_scripts', args: { mode: 'missing' } }],
          };
        }
        fillOut = extractToolResult(messages, 'ms-fill')?.output;
        return { text: '已补齐。', thinking: '', toolCalls: [] };
      },
    });
    assert.equal(fillOut?.ok, true, 'explicit missing-fill prompt without single-page anchor should allow mode=missing');
    assert.equal(partialCalls.length, 1);
  }
});

// ── P1-15: Historical pending outline slides must not skew deck indices ──────

test('P1-15: incremental build maps outline specs to actual project.slides indices for batch output, check_deck_layout, delivery, focus, mutation guard, and StudioSlideJobs', async () => {
  // Outline has 7 specs: [s1, s2-hist-pending, s3, s4, s5, s6-new, s7-new]
  // project.slides starts with [s1, s3, s4, s5] (skipping historical pending s2-hist-pending)
  const initialSlides = [
    makeSlide('s1', 0, '封面', '<p>封面</p>'),
    makeSlide('s3', 1, '已有三', '<p>三</p>'),
    makeSlide('s4', 2, '已有四', '<p>四</p>'),
    makeSlide('s5', 3, '已有五', '<p>五</p>'),
  ];
  const project = makeProject('p1-15-skew-chat', initialSlides);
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
  const host = makeHost(project, {
    onInspect: (onlyVisibleSlides) => inspectedSlices.push(onlyVisibleSlides),
    onFocus: (idx) => focusedIndices.push(idx),
  });

  // Part A: Chat incremental generation of outline slides [6, 7] -> actual project.slides positions [5, 6]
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
        return {
          text: '',
          thinking: '',
          toolCalls: [{ id: 'inc-gen', name: 'generate_slides_batch', args: { slideNumbers: [6, 7] } }],
        };
      }
      if (turn === 2) {
        batchOut = extractToolResult(messages, 'inc-gen')?.output;
        // Omit slideNumbers so check_deck_layout auto-scopes from tracker!
        return {
          text: '',
          thinking: '',
          toolCalls: [{ id: 'inc-check', name: 'check_deck_layout', args: {} }],
        };
      }
      checkOut = extractToolResult(messages, 'inc-check')?.output;
      return { text: '新增两页已生成并通过质检。', thinking: '', toolCalls: [] };
    },
  });

  assert.deepEqual(
    project.slides.map((s) => s.id),
    ['s1', 's3', 's4', 's5', 's6-new', 's7-new'],
    'historical pending s2-hist-pending must stay unmaterialized',
  );
  assert.deepEqual(batchOut?.generatedSlideNumbers, [5, 6], 'generatedSlideNumbers must use actual project.slides positions [5, 6]');
  assert.match(String(batchOut?.nextStepHint ?? ''), /\[5,6\]/);

  assert.deepEqual(inspectedSlices, [[5, 6]], 'check_deck_layout must inspect actual visible deck pages [5, 6], not [6, 7]');
  assert.deepEqual(checkOut?.scopedSlideNumbers, [5, 6]);

  assert.equal(finalMsg.kind, 'deck-ready');
  assert.deepEqual(finalMsg.delivery, {
    scope: 'incremental',
    slideIds: ['s6-new', 's7-new'],
    slideNumbers: [5, 6],
    totalSlides: 6,
  });
  assert.equal(focusedIndices.at(-1), 4, 'settleFinalMessage must focus first new slide index 4 (s6-new), not 5');

  // Part B: build-deck mode with incrementalSlideNumbers=[3] when outline=[a1, a2-pending, a3-new, a4]
  // project.slides=[a1, a3-new, a4] -> a3-new is at deck P02 while old slide a4 sits at deck P03!
  const buildProj = makeProject('p1-15-skew-build', [
    makeSlide('a1', 0, '封面', '<p>封面</p>'),
    makeSlide('a4', 1, '已有尾页', '<p>尾页原稿</p>'),
  ]);
  buildProj.outline!.slides = [
    { id: 'a1', layoutId: 'cover', chapter: '一', title: '封面', pointsMarkdown: '', visualBrief: '', speakerIntent: '', conclusion: '', budgetSec: 45 },
    { id: 'a2-pending', layoutId: 'auto', chapter: '二', title: '历史待定页', pointsMarkdown: '', visualBrief: '', speakerIntent: '', conclusion: '', budgetSec: 60 },
    { id: 'a3-new', layoutId: 'auto', chapter: '三', title: '本次新增页', pointsMarkdown: '', visualBrief: '', speakerIntent: '', conclusion: '', budgetSec: 60 },
    { id: 'a4', layoutId: 'closing', chapter: '四', title: '已有尾页', pointsMarkdown: '', visualBrief: '', speakerIntent: '', conclusion: '', budgetSec: 45 },
  ];
  const buildInspected: Array<number[] | undefined> = [];
  const buildHost = makeHost(buildProj, {
    onInspect: (vis) => buildInspected.push(vis),
  });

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
        return {
          text: '',
          thinking: '',
          toolCalls: [{ id: 'b-gen', name: 'generate_slides_batch', args: { slideNumbers: [3] } }],
        };
      }
      if (bt === 2) {
        return {
          text: '',
          thinking: '',
          toolCalls: [
            // Deck P03 is old slide a4 (whose deck number 3 equals outline number 3!) — MUST BE BLOCKED!
            {
              id: 'b-edit-old',
              name: 'edit_slide',
              args: { slideNumber: 3, edits: [{ oldString: '尾页原稿', newString: '篡改尾页' }] },
            },
            // Deck P02 is new slide a3-new — MUST BE ALLOWED!
            {
              id: 'b-edit-new',
              name: 'edit_slide',
              args: { slideNumber: 2, edits: [{ oldString: '生成正文', newString: '精修新增正文' }] },
            },
            { id: 'b-check', name: 'check_deck_layout', args: {} },
          ],
        };
      }
      badEditOut = extractToolResult(messages, 'b-edit-old')?.output;
      goodEditOut = extractToolResult(messages, 'b-edit-new')?.output;
      return { text: '增量构建完成。', thinking: '', toolCalls: [] };
    },
  });

  assert.deepEqual(buildProj.slides.map((s) => s.id), ['a1', 'a3-new', 'a4']);
  assert.equal(badEditOut?.ok, false, 'incremental build guard must block editing old slide a4 at deck P03');
  assert.match(String(badEditOut?.error ?? ''), /增量构建保护/);
  assert.equal(goodEditOut?.ok, true, 'incremental build guard must allow editing new slide a3-new at deck P02');
  assert.deepEqual(buildInspected, [[2]], 'check_deck_layout must inspect actual deck P02 (a3-new), not P03 (a4)');

  // Part C: StudioSlideJobs.incompletePages() reports actual project.slides page number when skewed
  const jobProj = makeProject('p1-15-job-incomplete', [
    makeSlide('j1', 0, '封面', '<p>封面</p>'),
    makeSlide('j3', 1, '正文', '<p>正文</p>'),
  ]);
  jobProj.outline!.slides = [
    { id: 'j1', layoutId: 'cover', chapter: '一', title: '封面', pointsMarkdown: '', visualBrief: '', speakerIntent: '', conclusion: '', budgetSec: 45 },
    { id: 'j2-pending', layoutId: 'auto', chapter: '二', title: '历史挂起', pointsMarkdown: '', visualBrief: '', speakerIntent: '', conclusion: '', budgetSec: 60 },
    { id: 'j3', layoutId: 'auto', chapter: '三', title: '正文', pointsMarkdown: '', visualBrief: '', speakerIntent: '', conclusion: '', budgetSec: 60 },
    { id: 'j4-new', layoutId: 'auto', chapter: '四', title: '新增页', pointsMarkdown: '', visualBrief: '', speakerIntent: '', conclusion: '', budgetSec: 60 },
  ];
  const jobHost = makeHost(jobProj);
  await syncInPlaceGeneratingSlides(jobProj, ['j4-new'], jobHost);
  // j4-new is at project.slides[2] (deck P03) while at outline.slides[3] (outline P04)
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
  assert.deepEqual(
    jobs.incompletePages(),
    ['P3 生成超时'],
    'incompletePages must report actual project.slides page P3 (not outline page P4)',
  );
});

// ── P2-15: bannedWords in script guardrails & detectScriptQualityIssues + write_slide consistency ──

test('P2-15: auditScriptText, auditGuidanceCard, edit_slide_scripts, and detectScriptQualityIssues enforce effective bannedWords, and write_slide skips passive guardrail on style-only rewrites', async () => {
  // 1. Pure unit checks for auditScriptText & auditGuidanceCard with bannedWords (including adjacent words)
  const scriptRes = auditScriptText('这一页我们用超级生态抓手直接打通财务对账。', 1, ['超级生态', '抓手']);
  assert.equal(scriptRes.needsFix, true);
  const scriptBanned = scriptRes.issues.filter((i) => i.ruleId === 'banned_word');
  assert.equal(scriptBanned.length, 2, 'adjacent custom banned words must both be reported');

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

  // 2. detectScriptQualityIssues honors user-configured scriptStyle.bannedWords & explicit override
  await updateSettings({
    scriptStyle: {
      bannedWords: ['定制禁词X', '定制禁词Y'],
    },
  });
  const qSlide = makeSlide('q1', 0, '业务指标', '<p>日均处理 5 万单</p>');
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

  // Explicit empty bannedWords override suppresses banned-word flagging
  assert.deepEqual(detectScriptQualityIssues([qSlide], new Map([[0, qCardsScriptBanned]]), [0], []), []);

  // 3. edit_slide_scripts passive guardrail flags custom bannedWords in script & guidance, then stops on 2nd edit
  {
    const scriptProj = makeProject('p2-15-edit-scripts-banned', [
      makeSlide('es1', 0, '对账流程', '<p>对账</p>', '第一周接通只读接口。'),
    ]);
    const scriptHost = makeHost(scriptProj);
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
            toolCalls: [
              {
                id: 'es-hit',
                name: 'edit_slide_scripts',
                args: {
                  updates: [{ slideNumber: 1, script: '第一周用定制禁词X接通只读接口，第二周上线人工审批。' }],
                  reason: '扩写口播',
                },
              },
            ],
          };
        }
        if (turn === 2) {
          firstEditOut = extractToolResult(messages, 'es-hit')?.output;
          return {
            text: '',
            thinking: '',
            toolCalls: [
              {
                id: 'es-fix',
                name: 'edit_slide_scripts',
                args: {
                  updates: [{ slideNumber: 1, script: '第一周用定制禁词Y接通只读接口，第二周上线人工审批。' }],
                  reason: '二次修改验证不死循环',
                },
              },
            ],
          };
        }
        secondEditOut = extractToolResult(messages, 'es-fix')?.output;
        return { text: '已修改。', thinking: '', toolCalls: [] };
      },
    });
    assert.equal(firstEditOut?.ok, true);
    assert.ok(firstEditOut?.copyAudit, 'edit_slide_scripts must surface copyAudit when hitting user bannedWords');
    const hits = (firstEditOut?.copyAudit as { hits: Array<{ rule: string; excerpt: string }> }).hits;
    assert.ok(hits.some((h) => h.rule.includes('禁用词') && h.excerpt.includes('定制禁词X')));
    assert.equal(secondEditOut?.ok, true);
    assert.equal('copyAudit' in (secondEditOut ?? {}), false, '2nd edit_slide_scripts in same turn must not loop');
  }

  // 3b. edit_slide_scripts passive guardrail also flags user bannedWords inside guidance card alone
  {
    const gProj = makeProject('p2-15-edit-guidance-banned', [
      makeSlide('eg1', 0, '对账流程', '<p>对账</p>', '第一周接通只读接口。'),
    ]);
    const gHost = makeHost(gProj);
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
            toolCalls: [
              {
                id: 'eg-hit',
                name: 'edit_slide_scripts',
                args: {
                  updates: [{ slideNumber: 1, headline: '定制禁词Y核心亮点' }],
                  reason: '调整提词卡标题',
                },
              },
            ],
          };
        }
        gOut = extractToolResult(messages, 'eg-hit')?.output;
        return { text: '已修改。', thinking: '', toolCalls: [] };
      },
    });
    assert.equal(gOut?.ok, true);
    assert.ok(gOut?.copyAudit, 'edit_slide_scripts must surface copyAudit when guidance hits user bannedWords');
    const gHits = (gOut?.copyAudit as { hits: Array<{ rule: string; excerpt: string }> }).hits;
    assert.ok(gHits.some((h) => h.rule.includes('禁用词') && h.excerpt.includes('定制禁词Y')));
  }

  // 4. write_slide skips passive copyAudit on layout/style-only rewrite (unchanged visible copy),
  //    and surfaces passive copyAudit when visible copy changes
  {
    const writeProj = makeProject('p2-15-write-slide-consistency', [
      makeSlide('ws1', 0, '旧页', '<p class="old">核心在于：定制禁词X加速交付。</p>'),
    ]);
    const writeHost = makeHost(writeProj);

    // Sub-case A: layout/CSS rewrite preserving exact visible copy -> NO copyAudit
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
            toolCalls: [
              {
                id: 'ws-layout-only',
                name: 'write_slide',
                args: {
                  slideNumber: 1,
                  sectionHtml:
                    '<section data-label="01 旧页"><div style="display:grid;gap:24px"><h2 style="color:#1d4ed8">旧页</h2><p style="font-size:24px">核心在于：定制禁词X加速交付。</p></div></section>',
                  reason: '仅更换网格版式',
                },
              },
            ],
          };
        }
        layoutOnlyOut = extractToolResult(messages, 'ws-layout-only')?.output;
        return { text: '已调整版式。', thinking: '', toolCalls: [] };
      },
    });
    assert.equal(layoutOnlyOut?.ok, true);
    assert.equal(
      'copyAudit' in (layoutOnlyOut ?? {}),
      false,
      'write_slide pure layout/style rewrite with unchanged visible copy must skip passive copyAudit',
    );

    // Sub-case B: copy rewrite changing visible text to include bannedWord -> surfaces copyAudit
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
            toolCalls: [
              {
                id: 'ws-copy-change',
                name: 'write_slide',
                args: {
                  slideNumber: 1,
                  sectionHtml:
                    '<section data-label="01 旧页"><h2>旧页</h2><p>我们采用定制禁词Y来重塑全流程交付。</p></section>',
                  reason: '重写页面文案',
                },
              },
            ],
          };
        }
        copyChangedOut = extractToolResult(messages, 'ws-copy-change')?.output;
        return { text: '已重写。', thinking: '', toolCalls: [] };
      },
    });
    assert.equal(copyChangedOut?.ok, true);
    assert.ok(copyChangedOut?.copyAudit, 'write_slide changing visible copy to bannedWord must attach copyAudit');
  }
});
