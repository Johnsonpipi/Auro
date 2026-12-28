import { discoverStudioTools } from './test-support/mcp-discovery';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import * as vm from 'node:vm';
import { DeckInspectionResult } from './html-deck-inspector';
import { PDF_PAGE_IMAGE_JPEG_QUALITY, PDF_PAGE_IMAGE_MAX_EDGE } from './pdf-image';
import {
  collectImageSlotIds,
  extractSlotsFromSections,
  normalizeTemplateImageSlotIds,
  pickSurfaceColorForPageBg,
  reconcileTemplateSections,
  resolveDeckThemeTokens,
  sanitizeSectionHtml,
} from './ppt-styles';
import { studioAgentSettings, updateSettings } from './settings';
import {
  buildCliSystemPrompt,
  buildInitialUserContextParts,
  buildTurnModeDirective,
  getActiveStudioAgentTools,
  parseTemplateBatchLayoutsInput,
  runStudioAgent,
  StudioAgentHost,
  TurnRecorder,
} from './studio-agent';
import { extractTemplateThemeOverrides, renderDeckHtmlFromProject } from './studio-store';
import { importHtmlResources, ingestDesignSource } from './template-source';
import { StudioProject, StudioSlide } from './types';

function makeTemplateProject(overrides: Partial<StudioProject> = {}): StudioProject {
  const now = new Date().toISOString();
  return {
    id: `tpl-test-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    kind: 'template',
    title: '埃森哲紫色极简模板',
    createdAt: now,
    updatedAt: now,
    deckVersion: 0,
    phase: 'outline',
    brief: { background: '', notes: '', files: [] },
    slides: [],
    messages: [],
    revisions: {},
    templateDraft: {
      name: '埃森哲紫色极简模板',
      vibe: '纯白底色、克制紫色几何极简',
      suitableFor: '咨询汇报、战略洞察、高管沟通',
      accentColor: '#A100FF',
      pageBg: '#FFFFFF',
      palette: ['#A100FF', '#7500C0', '#000000', '#F4F4F5', '#FFFFFF'],
      dnaSummary: '纯白底色 + 电光紫 #A100FF 主强调 + 零圆角极简排版',
      styleMd: '# Style Spec\n- 主色: #A100FF\n- 底色: #FFFFFF\n',
      shellHtml:
        '<section style="width:1920px;height:1080px;background:#FFFFFF;position:relative;"><header>{{TITLE}}</header><!-- CONTENT_AREA --><footer><span data-studio-role="brand-name">{{BRAND}}</span><span data-studio-role="page-num">{{PAGE_NUM}}</span></footer></section>',
      sampleTextTokens: ['品牌名称', '智能运营平台'],
      keepTextTokens: ['目录', 'CONTENTS'],
    },
    ...overrides,
  };
}

function makeMockHost(project: StudioProject, overrides: Partial<StudioAgentHost> = {}): StudioAgentHost {
  return {
    project,
    saveProject: async () => {},
    writeDeckAndSyncCanvas: async () => {},
    pushRevision: () => {},
    focusSlide: () => {},
    setProgress: () => {},
    emitStateChanged: async () => {},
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
    captureSlideScreenshot: async () => ({
      slideIndex: 0,
      mimeType: 'image/jpeg',
      base64Jpeg: '',
      width: 1920,
      height: 1080,
      slideLabel: 'L01',
    }),
    generateSlotImages: async () => ({ generated: 0, skippedUser: 0 }),
    generateSingleSlideFromSpec: async () => ({ sectionHtml: '<section>slide</section>' }),
    generateTemplateLayout: async ({ layout }) =>
      `<section style="width:1920px;height:1080px;background:#FFFFFF;"><h1>${layout.name}</h1><image-slot shape="rect" placeholder="主视觉" data-prompt="minimal abstract"></image-slot></section>`,
    ...overrides,
  };
}

// ── 1. generate_template_layouts_batch immunity & accounting ───────────────────

test('parseTemplateBatchLayoutsInput rejects null/non-object items gracefully and parses layoutsJson & string items', () => {
  const allNull = parseTemplateBatchLayoutsInput({ layouts: [null, null, null] });
  assert.equal(allNull.ok, false);
  if (!allNull.ok) {
    assert.equal(allNull.nullCount, 3);
    assert.equal(allNull.totalCount, 3);
    assert.match(allNull.error, /layoutsJson/);
    assert.match(allNull.error, /save_template_layout/);
  }

  const partialNull = parseTemplateBatchLayoutsInput({
    layouts: [{ id: 'cover', name: '封面', usage: '开篇', capacity: '主标题', structureNotes: '居中' }, null],
  });
  assert.equal(partialNull.ok, false);
  if (!partialNull.ok) {
    assert.equal(partialNull.nullCount, 1);
    assert.equal(partialNull.totalCount, 2);
  }

  const fromJson = parseTemplateBatchLayoutsInput({
    layoutsJson: JSON.stringify([
      { id: 'cover', name: '封面', usage: '开篇封面', capacity: '主副标题', images: '主视觉 1 张', structureNotes: '左文右图' },
      { id: 'closing', name: '尾页', usage: '致谢收尾', capacity: '一句标语', structureNotes: '居中大字' },
    ]),
  });
  assert.equal(fromJson.ok, true);
  if (fromJson.ok) {
    assert.equal(fromJson.layouts.length, 2);
    assert.equal(fromJson.layouts[0].id, 'cover');
    assert.equal(fromJson.layouts[1].id, 'closing');
  }

  const fromStringItems = parseTemplateBatchLayoutsInput({
    layouts: [
      JSON.stringify({ id: 'toc', name: '目录', usage: '章节导航', capacity: '4-6 项', structureNotes: '两列清单' }),
    ],
  });
  assert.equal(fromStringItems.ok, true);
  if (fromStringItems.ok) {
    assert.equal(fromStringItems.layouts[0].id, 'toc');
  }

  const dupIds = parseTemplateBatchLayoutsInput({
    layoutsJson: JSON.stringify([
      { id: 'cards-3', name: '三栏', usage: 'u', capacity: 'c', structureNotes: 'n' },
      { id: 'cards-3', name: '三栏重复', usage: 'u', capacity: 'c', structureNotes: 'n' },
    ]),
  });
  assert.equal(dupIds.ok, false);
  if (!dupIds.ok) {
    assert.match(dupIds.error, /唯一/);
    assert.match(dupIds.error, /cards-3/);
  }
});

test('generate_template_layouts_batch survives [null, null] without throwing, succeeds via layoutsJson, retries transient errors once, and accounts failures honestly', async () => {
  const project = makeTemplateProject();
  const attemptsByLayout = new Map<string, number>();
  const toolOutputs: Array<Record<string, unknown>> = [];

  const host = makeMockHost(project, {
    generateTemplateLayout: async ({ layout }) => {
      const next = (attemptsByLayout.get(layout.id) ?? 0) + 1;
      attemptsByLayout.set(layout.id, next);
      if (layout.id === 'cover' && next === 1) {
        throw new Error('503 Service Unavailable: transient backend timeout');
      }
      if (layout.id === 'cards-3') {
        throw new Error('模型输出缺少合法 section 结构');
      }
      return `<section style="width:1920px;height:1080px;background:#FFFFFF;"><h1>${layout.name}</h1><image-slot data-slot="hero-img" placeholder="配图"></image-slot><image-slot placeholder="次图"></image-slot></section>`;
    },
  });

  let turn = 0;
  const reply = await runStudioAgent({
    engine: 'builtin',
    host,
    mode: 'chat',
    userPrompt: '生成模板版式',
    signal: new AbortController().signal,
    disableSessionReuse: true,
    onTurnUpdate: () => {},
    turnRunner: async (_sys, messages) => {
      const lastToolMsg = [...messages].reverse().find((m) => m.role === 'tool');
      if (lastToolMsg && lastToolMsg.role === 'tool') {
        for (const item of lastToolMsg.results) {
          toolOutputs.push(item.output);
        }
      }
      turn += 1;
      if (turn === 1) {
        return {
          text: '',
          thinking: '',
          toolCalls: [
            {
              id: 'call-null',
              name: 'generate_template_layouts_batch',
              args: { layouts: [null, null] },
            },
          ],
        };
      }
      if (turn === 2) {
        return {
          text: '',
          thinking: '',
          toolCalls: [
            {
              id: 'call-json',
              name: 'generate_template_layouts_batch',
              args: {
                layoutsJson: JSON.stringify([
                  { id: 'cover', name: '封面', usage: '开篇', capacity: '主标题', structureNotes: '极简大标题' },
                  { id: 'cards-3', name: '三栏卡片', usage: '对比', capacity: '3 卡', structureNotes: '三列卡片' },
                ]),
              },
            },
          ],
        };
      }
      return { text: '已完成批次生成并记录失败项。', thinking: '', toolCalls: [] };
    },
  });

  // First call returned structured recovery error (never uncaught TypeError)
  assert.equal(toolOutputs[0]?.ok, false);
  assert.match(String(toolOutputs[0]?.error || ''), /layoutsJson/);
  assert.match(String(toolOutputs[0]?.error || ''), /save_template_layout/);

  // Second call retried transient 503 on cover (2 attempts), did NOT retry non-transient error on cards-3 (1 attempt)
  assert.equal(attemptsByLayout.get('cover'), 2);
  assert.equal(attemptsByLayout.get('cards-3'), 1);

  // Accounting must NOT count failed cards-3 as done
  assert.equal(toolOutputs[1]?.succeeded, 1);
  assert.equal(toolOutputs[1]?.total, 2);
  assert.equal(toolOutputs[1]?.failedCount, 1);
  assert.deepEqual(toolOutputs[1]?.failedLayoutIds, ['cards-3']);
  assert.match(String(toolOutputs[1]?.nextStep || ''), /save_template_layout/);

  const batchSteps = (reply.steps ?? []).filter(
    (s): s is Extract<NonNullable<typeof reply.steps>[number], { kind: 'tool' }> =>
      s.kind === 'tool' && s.toolName === 'generate_template_layouts_batch',
  );
  assert.equal(batchSteps[1]?.progressDone, 1, 'progressDone must reflect actual succeeded count, not total');
  assert.equal(batchSteps[1]?.progressTotal, 2);

  // Normalized <image-slot> IDs on generated cover slide (require whitespace before id= to exclude slot-id/data-slot-id)
  assert.match(project.slides[0].sectionHtml, /<image-slot\b[^>]*\s+id="hero-img"/);
  assert.match(project.slides[0].sectionHtml, /<image-slot\b[^>]*\s+id="tpl-cover-slot-2"/);
  assert.deepEqual(collectImageSlotIds(project.slides[0].sectionHtml), ['hero-img', 'tpl-cover-slot-2']);
});

test('save_template_layout recovery & post-batch edit_slide succeed on "继续" resume turn with activeSlideIndex=0 after partial batch failure', async () => {
  const project = makeTemplateProject();
  const toolOutputs: Record<string, Record<string, unknown>> = {};
  const host = makeMockHost(project, {
    generateTemplateLayout: async ({ layout }) => {
      if (layout.id === 'cards-3') {
        throw new Error('模型输出格式错误');
      }
      return `<section style="width:1920px;height:1080px;background:#FFFFFF;"><h1>${layout.name}</h1><p>待微调文案</p></section>`;
    },
  });

  let turn = 0;
  await runStudioAgent({
    engine: 'builtin',
    host,
    mode: 'chat',
    userPrompt: '继续',
    activeSlideIndex: 0,
    signal: new AbortController().signal,
    disableSessionReuse: true,
    onTurnUpdate: () => {},
    turnRunner: async (_sys, messages) => {
      const lastTool = [...messages].reverse().find((m) => m.role === 'tool');
      if (lastTool && lastTool.role === 'tool') {
        for (const item of lastTool.results) {
          toolOutputs[item.callId] = item.output;
        }
      }
      turn += 1;
      if (turn === 1) {
        return {
          text: '',
          thinking: '',
          toolCalls: [
            {
              id: 'batch-1',
              name: 'generate_template_layouts_batch',
              args: {
                layoutsJson: JSON.stringify([
                  { id: 'cover', name: '封面', usage: '开篇', capacity: '主标题', structureNotes: '居中' },
                  { id: 'toc', name: '目录', usage: '导航', capacity: '4 项', structureNotes: '双列' },
                  { id: 'cards-3', name: '三栏卡片', usage: '要点对比', capacity: '3 卡', structureNotes: '三列卡片' },
                ]),
              },
            },
          ],
        };
      }
      if (turn === 2) {
        // Immediately follow nextStep to repair failed L03 via save_template_layout AND QA-edit L02 via edit_slide
        return {
          text: '',
          thinking: '',
          toolCalls: [
            {
              id: 'recover-l03',
              name: 'save_template_layout',
              args: {
                layoutId: 'cards-3',
                layoutName: '三栏卡片',
                usage: '要点对比',
                capacity: '3 卡',
                sectionHtml:
                  '<section style="width:1920px;height:1080px;background:#FFFFFF;"><h1>三栏卡片补齐</h1><image-slot slot-id="cards-hero" placeholder="插图"></image-slot></section>',
              },
            },
            {
              id: 'qa-edit-l02',
              name: 'edit_slide',
              args: {
                slideNumber: 2,
                edits: [{ oldString: '待微调文案', newString: '已精简目录文案' }],
              },
            },
          ],
        };
      }
      return { text: '已补齐失败版式并完成 QA 修复。', thinking: '', toolCalls: [] };
    },
  });

  assert.equal(toolOutputs['batch-1']?.succeeded, 2);
  assert.deepEqual(toolOutputs['batch-1']?.failedLayoutIds, ['cards-3']);
  assert.equal(toolOutputs['recover-l03']?.ok, true, `save_template_layout recovery must not be blocked: ${JSON.stringify(toolOutputs['recover-l03'])}`);
  assert.equal(toolOutputs['qa-edit-l02']?.ok, true, `post-batch QA edit_slide must not be blocked: ${JSON.stringify(toolOutputs['qa-edit-l02'])}`);
  assert.equal(project.slides[2].status, 'done');
  assert.match(project.slides[2].sectionHtml, /\s+id="cards-hero"/);
  assert.match(project.slides[1].sectionHtml, /已精简目录文案/);
});

// ── 2. Template zero-rework resume, 400 auto-retry & honest error settlement ───

test('template prompts, context snapshot, history tail, CLI rules, and tool descriptions match zero-rework design', () => {
  const project = makeTemplateProject({
    designSources: [
      {
        id: 'src-1',
        kind: 'html',
        name: 'reference.html',
        relPath: 'design-sources/src-1.html',
        pageCount: 6,
        createdAt: new Date().toISOString(),
        importWarnings: ['检测到宽目录，已跳过 2 个外部相对图片素材'],
      },
    ],
    messages: [
      {
        id: 'm1',
        role: 'assistant',
        kind: 'chat',
        text: '上一轮触发了异常',
        createdAt: new Date().toISOString(),
        steps: [
          { id: 's1', kind: 'tool', toolName: 'list_design_sources', title: '读取设计源文档目录', status: 'done', startedAt: 1 },
          { id: 's2', kind: 'tool', toolName: 'inspect_design_source', title: '分析设计源第 1 页', status: 'done', startedAt: 2 },
          { id: 's3', kind: 'tool', toolName: 'inspect_design_source', title: '分析设计源第 2 页', status: 'done', startedAt: 3 },
          { id: 's4', kind: 'tool', toolName: 'inspect_design_source', title: '分析设计源第 3 页', status: 'done', startedAt: 4 },
          { id: 's5', kind: 'tool', toolName: 'inspect_design_source', title: '分析设计源第 4 页', status: 'done', startedAt: 5 },
          { id: 's6', kind: 'tool', toolName: 'save_template_spec', title: '写入模板设计规范《埃森哲紫色极简模板》', status: 'done', startedAt: 6 },
        ],
      },
    ],
  });

  const params = {
    host: makeMockHost(project),
    mode: 'chat' as const,
    userPrompt: '继续',
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
  };

  const directive = buildTurnModeDirective(params);
  assert.match(directive, /零返工/);
  assert.match(directive, /严禁重复调用 `inspect_design_source`.*`save_template_spec`/);
  assert.match(directive, /layoutsJson/);

  const ctx = buildInitialUserContextParts(params);
  assert.match(ctx.staticPrefix, /导入提示：检测到宽目录，已跳过 2 个外部相对图片素材/);
  assert.match(ctx.dynamicSuffix, /style\.md 已保存（\d+ 字）｜shell\.html 已保存（\d+ 字）/);
  assert.match(ctx.dynamicSuffix, /… → .*写入模板设计规范《埃森哲紫色极简模板》/);

  const cliPrompt = buildCliSystemPrompt(params, 'Antigravity CLI', true);
  assert.match(cliPrompt, /4～5 页/);
  assert.match(cliPrompt, /layoutsJson/);

  const tplTools = getActiveStudioAgentTools(project);
  const batchTool = tplTools.find((t) => t.name === 'generate_template_layouts_batch');
  assert.ok(batchTool?.parameters.properties?.layoutsJson, 'generate_template_layouts_batch should expose layoutsJson');
  assert.deepEqual(batchTool?.parameters.required, []);
  const tplSlotTool = tplTools.find((t) => t.name === 'generate_slot_images');
  assert.match(tplSlotTool?.description || '', /模板制作模式下/);

  const deckProject = makeTemplateProject({ kind: 'deck', templateDraft: undefined });
  const deckSlotTool = getActiveStudioAgentTools(deckProject).find((t) => t.name === 'generate_slot_images');
  assert.match(deckSlotTool?.description || '', /常规生成幻灯片时不要主动调用/);
});

test('antigravity-cli template mode auto-retries once after save_template_spec + 400 with fresh context, and settles persistent 400 honestly as runStatus=error without fake-completing todos', async () => {
  const tmpRoot = mkdtempSync(path.join(tmpdir(), 'aside-tpl-400-retry-'));
  const prevBin = process.env.AGY_BIN;
  const prevSettingsRoot = process.env.SETTINGS_TEST_ROOT;
  const mockBin = path.join(tmpRoot, 'mock-agy-tpl-400.mjs');
  const logPath = path.join(tmpRoot, 'log.jsonl');

  writeFileSync(
    mockBin,
    `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';

const logPath = process.env.MOCK_TPL_LOG;
const mode = process.env.MOCK_TPL_MODE || 'recover';
const stateFile = process.env.MOCK_TPL_STATE;
let mcpUrl = '';
let sid = '';

function nextSeq() {
  let n = 0;
  try { n = Number(fs.readFileSync(stateFile, 'utf8')) || 0; } catch {}
  n += 1;
  fs.writeFileSync(stateFile, String(n), 'utf8');
  return n;
}
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }

async function callMcp(id, name, args) {
  const res = await fetch(mcpUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
  });
  return res.json();
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === 'session/new') {
    const seq = nextSeq();
    sid = 'tpl-sid-' + seq;
    mcpUrl = msg.params?.mcpServers?.[0]?.url || '';
    ${discoverStudioTools}
    fs.appendFileSync(logPath, JSON.stringify({ event: 'new', mode, sid }) + '\\n');
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: sid,
        configOptions: [
          {
            id: 'thinking_effort',
            category: 'thought_level',
            options: [
              { value: 'low', name: 'Low' },
              { value: 'medium', name: 'Medium' },
              { value: 'high', name: 'High' },
            ],
          },
        ],
      },
    });
  } else if (msg.method === 'session/set_config_option') {
    fs.appendFileSync(
      logPath,
      JSON.stringify({
        event: 'set_config_option',
        mode,
        sid: msg.params?.sessionId || sid,
        configId: msg.params?.configId,
        value: msg.params?.value,
      }) + '\\n',
    );
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
  } else if (msg.method === 'session/prompt') {
    const promptText = (msg.params?.prompt || []).map((p) => p.text || '').join('\\n');
    fs.appendFileSync(logPath, JSON.stringify({
      event: 'prompt',
      mode,
      sid,
      hasSavedSpecSnapshot: promptText.includes('style.md 已保存'),
      hasZeroReworkDirective: promptText.includes('严禁重跑') || promptText.includes('严禁重复调用'),
    }) + '\\n');

    if (sid.endsWith('-1')) {
      await callMcp(1, 'update_todos', {
        todos: [
          { id: 't1', content: '写入设计规范', status: 'done' },
          { id: 't2', content: '批量生成模板版式', status: 'running' },
          { id: 't3', content: '执行版面质检', status: 'pending' },
        ],
      });
      await callMcp(2, 'save_template_spec', {
        name: '极简紫模板',
        vibe: '纯白极简',
        suitableFor: '高管汇报',
        accentColor: '#A100FF',
        pageBg: '#FFFFFF',
        palette: ['#A100FF', '#7500C0', '#000000', '#F4F4F5', '#FFFFFF'],
        dnaSummary: '纯白底色 + 紫色强调',
        styleMd: '# Style Spec\\n纯白极简设计规范内容足够长。',
        shellHtml: '<section style="width:1920px;height:1080px;background:#FFFFFF;"><!-- CONTENT_AREA --><span data-studio-role="page-num">{{PAGE_NUM}}</span></section>',
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: '⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.' },
          },
        },
      });
    } else if (mode === 'recover') {
      await callMcp(3, 'generate_template_layouts_batch', {
        layoutsJson: JSON.stringify([
          { id: 'cover', name: '封面', usage: '开篇', capacity: '主标题', structureNotes: '居中大字' },
        ]),
      });
      await callMcp(4, 'check_deck_layout', {});
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '模板版式已完成并质检通过。' } },
        },
      });
    } else {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: '⚠ INVALID_ARGUMENT (code 400): persistent 400 on retry' },
          },
        },
      });
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
}
`,
    'utf8',
  );
  chmodSync(mockBin, 0o755);

  process.env.AGY_BIN = mockBin;
  process.env.SETTINGS_TEST_ROOT = path.join(tmpRoot, 'settings');
  process.env.MOCK_TPL_LOG = logPath;
  await updateSettings({ studioAgent: { engine: 'antigravity-cli', agyEffort: 'high' } });

  try {
    // Scenario A: 400 after save_template_spec auto-retries once in fresh session and recovers cleanly
    const stateA = path.join(tmpRoot, 'state-a.txt');
    process.env.MOCK_TPL_MODE = 'recover';
    process.env.MOCK_TPL_STATE = stateA;
    const projA = makeTemplateProject({ templateDraft: undefined });
    const replyA = await runStudioAgent({
      engine: 'antigravity-cli',
      host: makeMockHost(projA),
      mode: 'chat',
      userPrompt: '/template 提取设计系统',
      disableSessionReuse: true,
      signal: new AbortController().signal,
      onTurnUpdate: () => {},
    });

    assert.equal(replyA.runStatus, 'done');
    assert.equal(projA.slides.length, 1);
    assert.doesNotMatch(replyA.text, /INVALID_ARGUMENT|code 400/);
    assert.match(replyA.text, /模板版式已完成/);
    assert.equal(studioAgentSettings().agyEffort, 'high', 'temporary retry downgrade must not mutate settings');

    const logsA = readFileSync(logPath, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const retryPromptA = logsA.find((e) => e.event === 'prompt' && e.mode === 'recover' && e.sid === 'tpl-sid-2');
    assert.equal(retryPromptA?.hasSavedSpecSnapshot, true, 'retry prompt must rebuild fresh workspace snapshot with saved style.md');
    assert.equal(retryPromptA?.hasZeroReworkDirective, true, 'retry prompt must tell agent not to re-run spec');
    const effortSid1 = logsA.find(
      (e) => e.event === 'set_config_option' && e.mode === 'recover' && e.sid === 'tpl-sid-1' && e.configId === 'thinking_effort',
    );
    const effortSid2 = logsA.find(
      (e) => e.event === 'set_config_option' && e.mode === 'recover' && e.sid === 'tpl-sid-2' && e.configId === 'thinking_effort',
    );
    assert.equal(effortSid1?.value, 'high', 'initial session must honor configured high effort');
    assert.equal(effortSid2?.value, 'medium', '400 retry session must downgrade effort to medium');

    // Scenario B: persistent 400 settles honestly as runStatus='error' with unfinished todos preserved
    const stateB = path.join(tmpRoot, 'state-b.txt');
    process.env.MOCK_TPL_MODE = 'always-fail';
    process.env.MOCK_TPL_STATE = stateB;
    const projB = makeTemplateProject({ templateDraft: undefined });
    const replyB = await runStudioAgent({
      engine: 'antigravity-cli',
      host: makeMockHost(projB),
      mode: 'chat',
      userPrompt: '/template 提取设计系统',
      disableSessionReuse: true,
      signal: new AbortController().signal,
      onTurnUpdate: () => {},
    });

    assert.equal(replyB.runStatus, 'error');
    assert.match(replyB.errorText || '', /INVALID_ARGUMENT/);
    assert.ok(replyB.todos && replyB.todos.length === 3);
    assert.equal(replyB.todos[0].status, 'completed', 'todo status "done" must normalize to "completed"');
    assert.equal(replyB.todos[1].status, 'in_progress', 'unfinished todo must NOT be force-marked completed on error');
    assert.equal(replyB.todos[2].status, 'pending', 'pending todo must NOT be force-marked completed on error');
  } finally {
    if (prevBin === undefined) delete process.env.AGY_BIN;
    else process.env.AGY_BIN = prevBin;
    if (prevSettingsRoot === undefined) delete process.env.SETTINGS_TEST_ROOT;
    else process.env.SETTINGS_TEST_ROOT = prevSettingsRoot;
    delete process.env.MOCK_TPL_LOG;
    delete process.env.MOCK_TPL_MODE;
    delete process.env.MOCK_TPL_STATE;
    await updateSettings({ studioAgent: { engine: 'builtin', agyEffort: 'medium' } }).catch(() => {});
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// ── 3. MCP payload caps & TurnRecorder todo normalization ──────────────────────

test('list_design_sources and read_template_spec stay strictly within mcpToolMaxChars and support pagination', async () => {
  const bigPages = Array.from({ length: 67 }, (_, i) => ({
    page: i + 1,
    title: `第 ${i + 1} 页战略数字化转型与AI架构演进报告`,
    snippet: '这是非常长的一段摘录内容用于模拟真实67页PDF文档每页140字的摘要文本，如果不做紧凑化会导致MCP返回体超过16KB并落盘到临时文件。'.repeat(2),
  }));
  const project = makeTemplateProject({
    designSources: [
      {
        id: 'pdf-67',
        kind: 'pdf',
        name: 'accenture-67p.pdf',
        relPath: 'design-sources/pdf-67.pdf',
        pageCount: 67,
        createdAt: new Date().toISOString(),
        pagesSummary: bigPages,
        importWarnings: ['测试警告：某项提示'],
      },
    ],
    templateDraft: {
      ...makeTemplateProject().templateDraft!,
      styleMd: Array.from({ length: 120 }, (_, i) => `## 规则章节 ${i + 1}\n详细排版与配色细则说明文字内容示例。`).join('\n'),
      shellHtml: `<section style="width:1920px;height:1080px;">${'<div class="chrome">标准外框装饰区块</div>\n'.repeat(120)}<!-- CONTENT_AREA --></section>`,
    },
  });

  const outputs = new Map<string, Record<string, unknown>>();
  let step = 0;
  await runStudioAgent({
    engine: 'builtin',
    host: makeMockHost(project),
    mode: 'chat',
    userPrompt: '查看设计源和规范',
    mcpToolMaxChars: 3_400,
    signal: new AbortController().signal,
    disableSessionReuse: true,
    onTurnUpdate: () => {},
    turnRunner: async (_sys, messages) => {
      const lastTool = [...messages].reverse().find((m) => m.role === 'tool');
      if (lastTool && lastTool.role === 'tool') {
        for (const item of lastTool.results) {
          outputs.set(item.callId, item.output);
        }
      }
      step += 1;
      if (step === 1) {
        return {
          text: '',
          thinking: '',
          toolCalls: [
            { id: 'list-compact', name: 'list_design_sources', args: {} },
            { id: 'list-paged', name: 'list_design_sources', args: { pageOffset: 60, pageLimit: 7 } },
            { id: 'spec-compact', name: 'read_template_spec', args: {} },
            { id: 'spec-style-slice', name: 'read_template_spec', args: { section: 'styleMd', offset: 0, maxChars: 600 } },
            { id: 'spec-meta-only', name: 'read_template_spec', args: { includeBody: false } },
          ],
        };
      }
      return { text: '读取完成', thinking: '', toolCalls: [] };
    },
  });

  const listCompact = outputs.get('list-compact')!;
  assert.ok(JSON.stringify(listCompact).length <= 3_400, `list_design_sources exceeded cap: ${JSON.stringify(listCompact).length}`);
  const src0 = (listCompact.sources as Array<Record<string, unknown>>)[0];
  assert.equal(src0.pagesCompacted, true);
  assert.deepEqual(src0.importWarnings, ['测试警告：某项提示']);
  const firstPage = (src0.pagesSummary as Array<Record<string, unknown>>)[0];
  assert.equal('snippet' in firstPage, false, 'compacted pagesSummary must drop bulky snippets');

  const listPaged = outputs.get('list-paged')!;
  const pagedSrc0 = (listPaged.sources as Array<Record<string, unknown>>)[0];
  assert.equal((pagedSrc0.pagesSummary as unknown[]).length, 7);

  const specCompact = outputs.get('spec-compact')!;
  assert.ok(JSON.stringify(specCompact).length <= 3_400, `read_template_spec exceeded cap: ${JSON.stringify(specCompact).length}`);
  assert.equal(specCompact.truncated, true);
  assert.equal(specCompact.hasStyleMd, true);
  assert.equal(specCompact.hasShellHtml, true);
  assert.ok(Number(specCompact.styleMdChars) > 3000);
  assert.ok(Number(specCompact.shellHtmlChars) > 3000);

  const specStyleSlice = outputs.get('spec-style-slice')!;
  assert.equal(specStyleSlice.section, 'styleMd');
  assert.equal((specStyleSlice.draft as { shellHtml: string }).shellHtml, '');
  assert.ok((specStyleSlice.draft as { styleMd: string }).styleMd.length <= 600);

  const specMetaOnly = outputs.get('spec-meta-only')!;
  assert.equal(specMetaOnly.bodyOmitted, true);
  assert.equal((specMetaOnly.draft as { styleMd: string }).styleMd, '');

  // TurnRecorder.setTodos status synonym normalization
  const rec = new TurnRecorder('antigravity-cli', () => {});
  rec.setTodos([
    { id: 'a', content: '步骤1', status: 'done' as unknown as 'completed' },
    { id: 'b', content: '步骤2', status: 'running' as unknown as 'in_progress' },
    { id: 'c', content: '步骤3', status: 'skip' as unknown as 'skipped' },
    { id: 'd', content: '步骤4', status: 'pending' },
  ]);
  assert.equal(rec.msg.todos?.[0].status, 'completed');
  assert.ok(typeof rec.msg.todos?.[0].finishedAt === 'number');
  assert.equal(rec.msg.todos?.[1].status, 'in_progress');
  assert.ok(typeof rec.msg.todos?.[1].startedAt === 'number');
  assert.equal(rec.msg.todos?.[2].status, 'skipped');
  assert.equal(rec.msg.todos?.[3].status, 'pending');
});

// ── 4. deck_checks.js real execution + check_deck_layout skipResidue ───────────

interface MockRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

interface MockNode {
  nodeType: number;
  tagName?: string;
  attrs: Record<string, string>;
  style: Record<string, string>;
  rect: MockRect;
  parentElement: MockNode | null;
  childNodes: MockNode[];
  children: MockNode[];
  nodeValue?: string;
  textContent: string;
  scrollWidth: number;
  clientWidth: number;
  scrollHeight: number;
  clientHeight: number;
  hasAttribute(name: string): boolean;
  getAttribute(name: string): string | null;
  getBoundingClientRect(): MockRect;
  closest(selector: string): MockNode | null;
  querySelector(selector: string): MockNode | null;
  querySelectorAll(selector: string): MockNode[];
  contains(other: MockNode): boolean;
  remove(): void;
}

function makeRect(left: number, top: number, width: number, height: number): MockRect {
  return { left, top, right: left + width, bottom: top + height, width, height };
}

function matchesSimpleSelector(el: MockNode, sel: string): boolean {
  for (const part of sel.split(',').map((s) => s.trim())) {
    if (part === '*') return el.nodeType === 1;
    const roleMatch = part.match(/^\[data-studio-role="([^"]+)"\]$/);
    if (roleMatch) {
      if (el.getAttribute('data-studio-role') === roleMatch[1]) return true;
      continue;
    }
    if (el.tagName && el.tagName.toLowerCase() === part.toLowerCase()) return true;
  }
  return false;
}

function createMockElement(
  tagName: string,
  rect: MockRect,
  attrs: Record<string, string> = {},
  style: Record<string, string> = {},
): MockNode {
  const el: MockNode = {
    nodeType: 1,
    tagName: tagName.toUpperCase(),
    attrs,
    style: {
      display: 'block',
      visibility: 'visible',
      opacity: '1',
      overflowX: 'visible',
      overflowY: 'visible',
      backgroundColor: 'transparent',
      backgroundImage: 'none',
      color: 'rgb(0, 0, 0)',
      fontSize: '20px',
      fontFamily: 'sans-serif',
      position: 'static',
      borderTopWidth: '0px',
      borderRightWidth: '0px',
      borderBottomWidth: '0px',
      borderLeftWidth: '0px',
      borderTopStyle: 'none',
      borderRightStyle: 'none',
      borderBottomStyle: 'none',
      borderLeftStyle: 'none',
      borderTopColor: 'transparent',
      borderRightColor: 'transparent',
      borderBottomColor: 'transparent',
      borderLeftColor: 'transparent',
      width: `${rect.width}px`,
      height: `${rect.height}px`,
      ...style,
    },
    rect,
    parentElement: null,
    childNodes: [],
    children: [],
    get textContent() {
      return this.childNodes.map((c) => (c.nodeType === 3 ? c.nodeValue || '' : c.textContent)).join('');
    },
    scrollWidth: rect.width,
    clientWidth: rect.width,
    scrollHeight: rect.height,
    clientHeight: rect.height,
    hasAttribute(name: string) {
      return Object.prototype.hasOwnProperty.call(this.attrs, name);
    },
    getAttribute(name: string) {
      return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null;
    },
    getBoundingClientRect() {
      return this.rect;
    },
    closest(selector: string) {
      let cur: MockNode | null = this;
      while (cur) {
        if (matchesSimpleSelector(cur, selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    querySelector(selector: string) {
      return this.querySelectorAll(selector)[0] ?? null;
    },
    querySelectorAll(selector: string) {
      const found: MockNode[] = [];
      const walk = (node: MockNode) => {
        for (const ch of node.children) {
          if (matchesSimpleSelector(ch, selector)) found.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return found;
    },
    contains(other: MockNode) {
      let cur: MockNode | null = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    },
    remove() {},
  };
  return el;
}

function appendChild(parent: MockNode, child: MockNode): MockNode {
  child.parentElement = parent;
  parent.childNodes.push(child);
  if (child.nodeType === 1) parent.children.push(child);
  return child;
}

function appendText(parent: MockNode, text: string): MockNode {
  const tn: MockNode = {
    nodeType: 3,
    attrs: {},
    style: {},
    rect: parent.rect,
    parentElement: parent,
    childNodes: [],
    children: [],
    nodeValue: text,
    textContent: text,
    scrollWidth: 0,
    clientWidth: 0,
    scrollHeight: 0,
    clientHeight: 0,
    hasAttribute: () => false,
    getAttribute: () => null,
    getBoundingClientRect: () => parent.rect,
    closest: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    contains: () => false,
    remove: () => {},
  };
  parent.childNodes.push(tn);
  return tn;
}

function runDeckChecksInVm(slides: MockNode[]): {
  total: number;
  problems: Array<{ slide: number; why: string; text: string }>;
  warnings: Array<{ slide: number; why: string; text: string }>;
} {
  const scriptSrc = readFileSync(path.join(process.cwd(), 'resources/ppt-studio/runtime/deck_checks.js'), 'utf8');
  let selectedTextNode: MockNode | null = null;
  const documentMock = {
    querySelectorAll(sel: string) {
      if (sel === 'deck-stage > section') return slides;
      return [];
    },
    createRange() {
      return {
        selectNodeContents(n: MockNode) {
          selectedTextNode = n;
        },
        setStart(n: MockNode) {
          selectedTextNode = n;
        },
        setEnd() {},
        getClientRects() {
          return selectedTextNode ? [selectedTextNode.parentElement!.rect] : [];
        },
        getBoundingClientRect() {
          return selectedTextNode ? selectedTextNode.parentElement!.rect : makeRect(0, 0, 0, 0);
        },
      };
    },
    createTreeWalker(root: MockNode) {
      const list: MockNode[] = [];
      const walk = (n: MockNode) => {
        for (const ch of n.childNodes) {
          if (ch.nodeType === 3) list.push(ch);
          else walk(ch);
        }
      };
      walk(root);
      let idx = 0;
      return {
        nextNode() {
          return idx < list.length ? list[idx++] : null;
        },
      };
    },
    createElement(tag: string) {
      return createMockElement(tag, makeRect(0, 0, 100, 20));
    },
    body: { appendChild() {} },
  };

  const sandbox = {
    document: documentMock,
    NodeFilter: { SHOW_TEXT: 4 },
    getComputedStyle: (el: MockNode) => el.style,
  };
  const fn = vm.runInNewContext(`(${scriptSrc})`, sandbox) as (opts?: Record<string, unknown>) => {
    total: number;
    problems: Array<{ slide: number; why: string; text: string }>;
    warnings: Array<{ slide: number; why: string; text: string }>;
  };
  return fn({});
}

test('deck_checks.js prioritizes explicit data-studio-role page numbers, ignores column badge 03 on slide 4, and still catches real mismatches', () => {
  const makeSlide = (n: number, items: Array<{ text: string; rect: MockRect; role?: string }>) => {
    const sec = createMockElement('section', makeRect(0, 0, 1920, 1080), { 'data-label': `L0${n}` }, { backgroundColor: 'rgb(255, 255, 255)' });
    for (const it of items) {
      const span = createMockElement('span', it.rect, it.role ? { 'data-studio-role': it.role } : {});
      appendText(span, it.text);
      appendChild(sec, span);
    }
    return sec;
  };

  // Case 1: L04 has explicit footer page-num "04" + top-right decorative column badge "03" -> 0 problems!
  const explicitSlides = [
    makeSlide(1, [{ text: '01', rect: makeRect(1800, 1010, 40, 24), role: 'page-num' }]),
    makeSlide(2, [{ text: '02', rect: makeRect(1800, 1010, 40, 24), role: 'page-num' }]),
    makeSlide(3, [{ text: '03', rect: makeRect(1800, 1010, 40, 24), role: 'page-num' }]),
    makeSlide(4, [
      { text: '03', rect: makeRect(1600, 120, 40, 28) }, // unannotated column-3 badge in top-right!
      { text: '04', rect: makeRect(1800, 1010, 40, 24), role: 'page-num' },
    ]),
  ];
  const res1 = runDeckChecksInVm(explicitSlides);
  assert.equal(res1.problems.length, 0, `unexpected problems: ${JSON.stringify(res1.problems)}`);

  // Case 2: Unannotated top-right page numbers with both [04, 03] and [03, 04] ordering -> 0 false positives!
  for (const order of [
    [
      { text: '04', rect: makeRect(1820, 40, 40, 24) },
      { text: '03', rect: makeRect(1600, 120, 40, 24) },
    ],
    [
      { text: '03', rect: makeRect(1600, 120, 40, 24) },
      { text: '04', rect: makeRect(1820, 40, 40, 24) },
    ],
  ]) {
    const heuristicSlides = [
      makeSlide(1, [{ text: '01', rect: makeRect(1820, 40, 40, 24) }]),
      makeSlide(2, [{ text: '02', rect: makeRect(1820, 40, 40, 24) }]),
      makeSlide(3, [{ text: '03', rect: makeRect(1820, 40, 40, 24) }]),
      makeSlide(4, order),
    ];
    const res2 = runDeckChecksInVm(heuristicSlides);
    assert.equal(res2.problems.length, 0, `unexpected heuristic false positive: ${JSON.stringify(res2.problems)}`);
  }

  // Case 3: Genuine wrong explicit page number "05" on slide 4 IS caught!
  const wrongNumSlides = [
    makeSlide(1, [{ text: '01', rect: makeRect(1800, 1010, 40, 24), role: 'page-num' }]),
    makeSlide(2, [{ text: '02', rect: makeRect(1800, 1010, 40, 24), role: 'page-num' }]),
    makeSlide(3, [{ text: '03', rect: makeRect(1800, 1010, 40, 24), role: 'page-num' }]),
    makeSlide(4, [{ text: '05', rect: makeRect(1800, 1010, 40, 24), role: 'page-num' }]),
  ];
  const res3 = runDeckChecksInVm(wrongNumSlides);
  assert.ok(res3.problems.some((p) => p.slide === 4 && /shows 5.*slide 4/.test(p.why)));

  // Case 4: Split page-fraction (page-num + page-total) checks total accurately without misreading total as page number!
  const splitFracSlides = [
    makeSlide(1, [{ text: '01', rect: makeRect(1800, 1010, 40, 24), role: 'page-num' }]),
    makeSlide(2, [{ text: '02', rect: makeRect(1800, 1010, 40, 24), role: 'page-num' }]),
    makeSlide(3, [{ text: '03', rect: makeRect(1800, 1010, 40, 24), role: 'page-num' }]),
  ];
  const slide4 = createMockElement('section', makeRect(0, 0, 1920, 1080), { 'data-label': 'L04' }, { backgroundColor: 'rgb(255, 255, 255)' });
  const fracWrap = createMockElement('div', makeRect(1750, 1010, 120, 24), { 'data-studio-role': 'page-fraction' });
  const numSpan = createMockElement('span', makeRect(1750, 1010, 36, 24), { 'data-studio-role': 'page-num' });
  appendText(numSpan, '04');
  const slashSpan = createMockElement('span', makeRect(1790, 1010, 16, 24));
  appendText(slashSpan, '/');
  const totalSpan = createMockElement('span', makeRect(1810, 1010, 36, 24), { 'data-studio-role': 'page-total' });
  appendText(totalSpan, '12');
  appendChild(fracWrap, numSpan);
  appendChild(fracWrap, slashSpan);
  appendChild(fracWrap, totalSpan);
  appendChild(slide4, fracWrap);
  splitFracSlides.push(slide4);

  const res4 = runDeckChecksInVm(splitFracSlides);
  assert.ok(res4.problems.some((p) => p.slide === 4 && /page total shows 12.*4 slides/.test(p.why)));
  assert.equal(res4.problems.some((p) => /page number shows 12/.test(p.why)), false);
});

test('check_deck_layout passes skipResidue=true in template mode and filters residual sample warnings', async () => {
  const slide: StudioSlide = {
    id: 's1',
    layoutId: 'cover',
    chapter: '模板版式',
    title: '封面',
    conclusion: '',
    status: 'done',
    sectionHtml: '<section>封面</section>',
    budgetSec: 60,
  };
  const tplProject = makeTemplateProject({ slides: [slide] });
  let receivedOpts: { onlyVisibleSlides?: number[]; skipResidue?: boolean } | undefined;

  let ran = false;
  await runStudioAgent({
    engine: 'builtin',
    host: makeMockHost(tplProject, {
      inspectDeck: async (opts): Promise<DeckInspectionResult> => {
        receivedOpts = opts;
        return {
          report: {
            checkedAt: new Date().toISOString(),
            total: 1,
            ok: false,
            problems: [],
            residue: [{ slide: 1, label: 'L01', why: '未替换模板示例词', text: '品牌名称' }],
            warnings: [
              { slide: 1, label: 'L01', why: '短标签与模板示例一致（请确认是否需按当前项目改写）', text: '目录' },
              { slide: 1, label: 'L01', why: 'image slot is empty', text: 'tpl-cover-slot-1' },
            ],
          },
          slotSizes: {},
        };
      },
    }),
    mode: 'chat',
    userPrompt: '执行版面质检',
    signal: new AbortController().signal,
    disableSessionReuse: true,
    onTurnUpdate: () => {},
    turnRunner: async () => {
      if (ran) return { text: '质检完成', thinking: '', toolCalls: [] };
      ran = true;
      return { text: '', thinking: '', toolCalls: [{ id: 'chk', name: 'check_deck_layout', args: {} }] };
    },
  });

  assert.equal(receivedOpts?.skipResidue, true);
  assert.equal(tplProject.checkReport?.ok, true);
  assert.equal(tplProject.checkReport?.residue.length, 0);
  assert.equal(tplProject.checkReport?.warnings.length, 1);
  assert.match(tplProject.checkReport?.warnings[0].why || '', /image slot is empty/);
});

// ── 5. Template auto-normalization, --surface polarity & inline CSS sanitizer ──

test('renderDeckHtmlFromProject & reconcileTemplateSections auto-normalize template image-slot IDs and page markers while keeping sample copy intact', () => {
  const project = makeTemplateProject({
    slides: [
      {
        id: 's1',
        layoutId: 'cover',
        chapter: '模板版式',
        title: '封面',
        conclusion: '',
        status: 'done',
        sectionHtml:
          '<section><span data-studio-role="brand-name">品牌名称</span><image-slot data-slot="cover-hero" placeholder="主图"></image-slot><span data-studio-role="page-num">99</span></section>',
        budgetSec: 60,
        templateMeta: { id: 'cover', name: '封面', usage: '开篇', capacity: '主标题', images: '1张' },
      },
      {
        id: 's2',
        layoutId: 'cards-3',
        chapter: '模板版式',
        title: '三栏卡片',
        conclusion: '',
        status: 'done',
        sectionHtml:
          '<section><image-slot placeholder="图1"></image-slot><image-slot id="cover-hero" placeholder="重复ID"></image-slot><span data-studio-role="page-fraction">09 / 99</span></section>',
        budgetSec: 60,
        templateMeta: { id: 'cards-3', name: '三栏卡片', usage: '三栏', capacity: '3卡', images: '2张' },
      },
    ],
  });

  const { fullHtml: html } = renderDeckHtmlFromProject(project);
  assert.match(html, /<image-slot\b[^>]*\s+id="cover-hero"/);
  assert.match(html, /<image-slot\b[^>]*\s+id="tpl-cards-3-slot-1"/);
  assert.match(html, /<image-slot\b[^>]*\s+id="tpl-cards-3-cover-hero"/);
  assert.match(html, /data-studio-role="page-num">01</);
  assert.match(html, /data-studio-role="page-fraction">02 \/ 02</);
  assert.match(html, /品牌名称/, 'template sample brand placeholder must NOT be overwritten');

  // Direct unit checks on normalizeTemplateImageSlotIds with slot-id, data-slot-id, and duplicate slot-id
  const used = new Set<string>();
  const norm = normalizeTemplateImageSlotIds(
    '<section><image-slot slot-id="arch-main" placeholder="架构图"></image-slot></section>',
    'arch',
    used,
  );
  assert.match(norm, /<image-slot\b[^>]*\s+id="arch-main"/);
  assert.match(norm, /slot-id="arch-main"/, 'original slot-id attribute must remain intact while real id is inserted');
  assert.equal(extractSlotsFromSections([norm])[0]?.slotId, 'arch-main');
  assert.deepEqual(collectImageSlotIds(norm), ['arch-main']);

  // Duplicate slot-id and data-slot-id must insert real distinct id="..." instead of mutating slot-id="..."
  const normDupAndDataSlotId = normalizeTemplateImageSlotIds(
    '<section><image-slot slot-id="arch-main" placeholder="重复位"></image-slot><image-slot data-slot-id="arch-sub" placeholder="子图"></image-slot></section>',
    'arch',
    used,
  );
  assert.match(normDupAndDataSlotId, /<image-slot\b[^>]*slot-id="arch-main"[^>]*\s+id="tpl-arch-arch-main"/);
  assert.match(normDupAndDataSlotId, /<image-slot\b[^>]*data-slot-id="arch-sub"[^>]*\s+id="arch-sub"/);
  assert.deepEqual(
    extractSlotsFromSections([normDupAndDataSlotId]).map((s) => s.slotId),
    ['tpl-arch-arch-main', 'arch-sub'],
  );
  assert.deepEqual(collectImageSlotIds(normDupAndDataSlotId), ['tpl-arch-arch-main', 'arch-sub']);
  // Ensure collectImageSlotIds ignores slot-id / data-slot-id / data-id when no real id exists
  assert.deepEqual(
    collectImageSlotIds('<section><image-slot slot-id="only-alias" data-id="other"></image-slot></section>'),
    [],
  );

  // Also ensure reconcileTemplateSections skips generating placeholders
  const [keptGen] = reconcileTemplateSections(
    ['<section data-studio-generating="1"><span data-studio-role="page-num">09</span></section>'],
    [{ id: 'gen' }],
  );
  assert.match(keptGen, />09</);
});

test('pickSurfaceColorForPageBg, extractTemplateThemeOverrides, and resolveDeckThemeTokens never assign dark surface to light canvas', () => {
  // Exact Accenture palette from user session: palette[2] was #000000!
  const accenturePalette = ['#A100FF', '#7500C0', '#000000', '#F4F4F5', '#FFFFFF'];
  assert.equal(pickSurfaceColorForPageBg('#FFFFFF', accenturePalette, '#A100FF'), '#F4F4F5');

  const tpl = makeTemplateProject();
  const overrides = extractTemplateThemeOverrides(tpl.templateDraft!);
  assert.equal(overrides['--bg'], '#FFFFFF');
  assert.equal(overrides['--accent'], '#A100FF');
  assert.equal(overrides['--surface'], '#F4F4F5', '--surface must pick light neutral #F4F4F5 instead of black #000000');

  // When palette has ONLY black + white + purple (no light gray candidate), fall back to clean light neutral (not black)
  const monochromeFallback = pickSurfaceColorForPageBg('#FFFFFF', ['#A100FF', '#7500C0', '#000000', '#FFFFFF'], '#A100FF');
  assert.notEqual(monochromeFallback.toUpperCase(), '#000000');
  assert.equal(monochromeFallback, '#F4F5F7');

  // Dark canvas must pick dark surface, never white
  const darkSurface = pickSurfaceColorForPageBg('#0B0F19', ['#38BDF8', '#0284C7', '#1E293B', '#F8FAFC'], '#38BDF8');
  assert.equal(darkSurface, '#1E293B');

  // resolveDeckThemeTokens with explicit light override still keeps light surface
  const tokens = resolveDeckThemeTokens('azure-white', { '--bg': '#FFFFFF', '--accent': '#A100FF', '--surface': '#F4F4F5' });
  assert.equal(tokens['--surface'], '#F4F4F5');
});

test('sanitizeSectionHtml preserves benign inline layout CSS when neutralizing dangerous data:image/svg+xml or external URLs', () => {
  const input =
    '<section style="display:flex;padding:60px;background-image:url(\'data:image/svg+xml,<svg xmlns=http://www.w3.org/2000/svg></svg>\');background-color:#FFFFFF;"><div style="width:800px;background:url(https://evil.example/bg.png);color:#111111;">OK</div><span style="behavior:url(evil.htc);-moz-binding:url(x);">Safe</span></section>';
  const clean1 = sanitizeSectionHtml(input);
  const clean2 = sanitizeSectionHtml(clean1);

  assert.equal(clean1, clean2, 'sanitizeSectionHtml must be idempotent');
  assert.match(clean1, /display:\s*flex/i);
  assert.match(clean1, /padding:\s*60px/i);
  assert.match(clean1, /background-color:\s*#FFFFFF/i);
  assert.match(clean1, /width:\s*800px/i);
  assert.match(clean1, /color:\s*#111111/i);
  assert.doesNotMatch(clean1, /data:image\/svg\+xml/i);
  assert.doesNotMatch(clean1, /evil\.example/i);
  assert.doesNotMatch(clean1, /behavior\s*:/i);
  assert.doesNotMatch(clean1, /-moz-binding/i);
});

// ── 6. PDF image tuning & broad-dir import warnings ────────────────────────────

test('PDF page JPEG defaults are tuned to 960px / 0.72 quality', () => {
  assert.equal(PDF_PAGE_IMAGE_MAX_EDGE, 960);
  assert.equal(PDF_PAGE_IMAGE_JPEG_QUALITY, 0.72);
});

test('importHtmlResources and ingestDesignSource surface explicit warnings when broad-dir guard skips sibling assets', async () => {
  const tmpRoot = mkdtempSync(path.join(tmpdir(), 'aside-broad-warn-'));
  try {
    const broadDir = path.join(tmpRoot, 'Downloads');
    const companionDir = path.join(broadDir, 'deck_files');
    const assetsOut = path.join(tmpRoot, 'out-assets');
    mkdirSync(companionDir, { recursive: true });
    mkdirSync(assetsOut, { recursive: true });

    writeFileSync(path.join(companionDir, 'ok.png'), Buffer.from('PNG_OK'));
    writeFileSync(path.join(broadDir, 'sibling-banner.png'), Buffer.from('PNG_SIBLING'));

    const htmlPath = path.join(broadDir, 'deck.html');
    const rawHtml = `<!doctype html><html><body><section><img src="./deck_files/ok.png"><img src="./sibling-banner.png"></section></body></html>`;
    writeFileSync(htmlPath, rawHtml, 'utf8');

    const res = await importHtmlResources(rawHtml, broadDir, assetsOut, {
      forceBroadRoot: true,
      htmlFileName: 'deck.html',
    });
    assert.equal(res.assets.length, 1, 'security guard must still block sibling-banner.png');
    assert.deepEqual(res.skippedBroadDirAssets, ['./sibling-banner.png']);
    assert.ok(res.warnings.length > 0);
    assert.match(res.warnings[0], /sibling-banner\.png/);

    // When all images live inside deck_files, no warning is emitted
    const cleanHtml = `<!doctype html><html><body><section><img src="./deck_files/ok.png"></section></body></html>`;
    const cleanRes = await importHtmlResources(cleanHtml, broadDir, assetsOut, {
      forceBroadRoot: true,
      htmlFileName: 'deck.html',
    });
    assert.equal(cleanRes.assets.length, 1);
    assert.equal(cleanRes.skippedBroadDirAssets.length, 0);
    assert.equal(cleanRes.warnings.length, 0);

    // Also verify ingestDesignSource attaches importWarnings on StudioDesignSource when skipped
    const projectDir = path.join(tmpRoot, 'project');
    const deckAssetsDir = path.join(projectDir, 'deck', 'assets');
    mkdirSync(projectDir, { recursive: true });
    // Create a normal subdir (not broad) to confirm no false warnings in normal folders
    const normalDir = path.join(tmpRoot, 'my-template-pack');
    mkdirSync(normalDir, { recursive: true });
    writeFileSync(path.join(normalDir, 'pic.png'), Buffer.from('PNG_LOCAL'));
    const normalHtmlPath = path.join(normalDir, 'index.html');
    writeFileSync(normalHtmlPath, '<!doctype html><html><body><section><img src="./pic.png"></section></body></html>', 'utf8');
    const ingested = await ingestDesignSource(normalHtmlPath, projectDir, deckAssetsDir);
    assert.equal(ingested.importWarnings, undefined);
    assert.equal(ingested.extractedAssets?.length, 1);
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});
