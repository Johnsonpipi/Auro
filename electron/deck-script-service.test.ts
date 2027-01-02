import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { DeckScriptService } from './deck-script-service';
import {
  deckDir,
  deckScriptWorkspacePath,
  emptyDeckScriptWorkspace,
  getDeckScriptRevision,
  loadDeck,
  loadDeckScriptWorkspace,
  MAX_DECK_SCRIPT_REVISIONS_PER_SLIDE,
  pushDeckScriptRevision,
  saveDeck,
  saveDeckScriptWorkspace,
  summarizeDeckScriptRevisions,
} from './deck-store';
import { carrySlides, ensureDeckSlideIds, matchSlides } from './deck-sync';
import type { AgentMessage, AgentToolSpec, AgentTurnOptions, AgentTurnResult } from './llm-agent';
import { makeTiming } from './pace';
import { PrepService } from './prep-service';
import {
  buildAgentSystemPrompt,
  buildCliSystemPrompt,
  getActiveStudioAgentTools,
  invalidateStudioAgentSession,
  runStudioAgent,
  SCRIPT_ONLY_TOOL_NAMES,
} from './studio-agent';
import { buildMinimalColoredPdfBuffer } from './test-support/cli-mock';
import type { Deck, DeckFocusSlidePayload, DeckSlide, SlideCards, StudioProject } from './types';

let tmpRoot = '';
const prevDeckRoot = process.env.DECK_TEST_ROOT;

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'deck-script-service-test-'));
  process.env.DECK_TEST_ROOT = tmpRoot;
});

after(async () => {
  invalidateStudioAgentSession();
  if (prevDeckRoot === undefined) delete process.env.DECK_TEST_ROOT;
  else process.env.DECK_TEST_ROOT = prevDeckRoot;
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
});

function makeCards(script: string, headline = '核心观点'): SlideCards {
  return {
    guidance: {
      headline,
      flow: ['先抛出核心判断', '展开事实依据'],
      keyFacts: ['核心指标 99.9%'],
      transition: '下面来看下一页架构设计',
    },
    verbatim: {
      script,
    },
  };
}

function makeTestDeck(id: string, slides: DeckSlide[], talkSec = 300): Deck {
  ensureDeckSlideIds(slides);
  return {
    id,
    name: '季度架构汇报.pptx',
    sourcePath: path.join(tmpRoot, `${id}.pptx`),
    model: 'test-model',
    updatedAt: '2026-12-16T00:00:00.000Z',
    slides,
    timing: makeTiming(slides, talkSec, 60),
    brief: {
      background: '面向技术委员会做季度架构升级评审',
      notes: '强调零停机迁移与灰度回滚能力',
      files: [],
    },
  };
}

function makeMinimalStudioProject(): StudioProject {
  return {
    id: 'proj-iso',
    kind: 'deck',
    title: '隔离测试方案',
    createdAt: '2026-12-16T00:00:00.000Z',
    updatedAt: '2026-12-16T00:00:00.000Z',
    phase: 'ready',
    deckVersion: 1,
    brief: { background: '', notes: '', files: [] },
    slides: [
      {
        id: 's1',
        chapter: '总览',
        title: '封面',
        conclusion: '',
        layoutId: 'cover',
        budgetSec: 60,
        sectionHtml: '<section><h1>封面</h1></section>',
        cards: makeCards('各位评委好，今天汇报核心升级方案。'),
        status: 'done',
      },
    ],
    revisions: {},
    messages: [],
  };
}

async function makeTestPdf(
  outPath: string,
  pages: { label: string; color: [number, number, number] }[],
): Promise<void> {
  if (process.platform !== 'darwin') {
    await writeFile(outPath, buildMinimalColoredPdfBuffer(pages));
    return;
  }
  const jxa = `
ObjC.import("Quartz");
ObjC.import("AppKit");
function run(argv) {
  var outPath = argv[0];
  var specs = JSON.parse(argv[1]);
  var doc = $.PDFDocument.alloc.init;
  for (var i = 0; i < specs.length; i++) {
    var spec = specs[i];
    var rect = $.NSMakeRect(0, 0, 640, 360);
    var box = $.NSBox.alloc.initWithFrame(rect);
    box.boxType = $.NSBoxCustom;
    box.borderWidth = 0;
    box.fillColor = $.NSColor.colorWithSRGBRedGreenBlueAlpha(spec.color[0], spec.color[1], spec.color[2], 1.0);
    if (spec.label) {
      var tf = $.NSTextField.labelWithString($(spec.label));
      tf.frame = $.NSMakeRect(40, 180, 560, 120);
      tf.font = $.NSFont.boldSystemFontOfSize(24);
      box.addSubview(tf);
    }
    var pdfData = box.dataWithPDFInsideRect(rect);
    var subDoc = $.PDFDocument.alloc.initWithData(pdfData);
    doc.insertPageAtIndex(subDoc.pageAtIndex(0), i);
  }
  doc.writeToFile($(outPath));
  return "ok";
}
`;
  return new Promise((resolve, reject) => {
    execFile('osascript', ['-l', 'JavaScript', '-e', jxa, outPath, JSON.stringify(pages)], { timeout: 20_000 }, (err) =>
      err ? reject(err) : resolve(),
    );
  });
}

// ── 1. SCRIPT_ONLY_TOOL_NAMES Hard Isolation ─────────────────────────────────

test('SCRIPT_ONLY_TOOL_NAMES hard-filters PPT/HTML tools in script channel & external scriptOnlyMode', async () => {
  const project = makeMinimalStudioProject();
  const forbidden = [
    'write_outline',
    'patch_outline',
    'generate_slides_batch',
    'edit_slide',
    'write_slide',
    'read_slide',
    'manage_slides',
    'check_deck_layout',
    'generate_slot_images',
    'batch_edit_slides',
    'update_theme_tokens',
    'inspect_deck_styles',
    'read_style_spec',
    'get_layout_template',
    'get_deck_status',
  ];

  // Studio script channel
  const studioScriptTools = getActiveStudioAgentTools(project, 'script', false);
  assert.ok(studioScriptTools.length > 0);
  for (const tool of studioScriptTools) {
    assert.ok(SCRIPT_ONLY_TOOL_NAMES.has(tool.name), `unexpected non-script tool: ${tool.name}`);
  }
  for (const name of forbidden) {
    assert.equal(
      studioScriptTools.some((t) => t.name === name),
      false,
      `studio script channel must exclude ${name}`,
    );
  }

  // External deck scriptOnlyMode
  const externalTools = getActiveStudioAgentTools(project, 'script', true);
  assert.deepEqual(
    externalTools.map((t) => t.name).sort(),
    [...SCRIPT_ONLY_TOOL_NAMES].sort(),
  );
  const editScriptsTool = externalTools.find((t) => t.name === 'edit_slide_scripts');
  assert.ok(editScriptsTool);
  const itemProps = editScriptsTool.parameters.properties?.updates?.items?.properties ?? {};
  assert.ok(itemProps.trimPriority, 'external scriptOnlyMode should expose trimPriority on edit_slide_scripts');
  assert.ok(itemProps.trimBrief, 'external scriptOnlyMode should expose trimBrief on edit_slide_scripts');

  // System prompts: standard Studio prompt remains untouched; scriptOnlyMode prompt mentions zero HTML/PPT Studio creation
  const stdPrompt = buildAgentSystemPrompt();
  const extPrompt = buildAgentSystemPrompt({
    host: { project } as never,
    mode: 'chat',
    userPrompt: '优化讲稿',
    chatChannel: 'script',
    scriptOnlyMode: true,
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
  });
  assert.ok(stdPrompt.includes('PPT 创作坊'));
  assert.equal(extPrompt.includes('PPT 创作坊'), false);
  assert.equal(extPrompt.includes('write_outline'), false);
  assert.ok(extPrompt.includes('read_slide_scripts'));
  assert.ok(extPrompt.includes('view_slide_screenshot'));

  const cliPrompt = buildCliSystemPrompt(
    {
      host: { project } as never,
      mode: 'chat',
      userPrompt: '帮我润色',
      chatChannel: 'script',
      scriptOnlyMode: true,
      signal: new AbortController().signal,
      onTurnUpdate: () => {},
    },
    'Codex CLI',
    false,
  );
  assert.ok(cliPrompt.includes('讲稿助手'));
  assert.equal(cliPrompt.includes('write_outline'), false);
  assert.equal(cliPrompt.includes('generate_slides_batch'), false);
  assert.equal(cliPrompt.includes('edit_slide`'), false);

  // Runtime defense-in-depth: hallucinated edit_slide / write_outline calls are rejected cleanly
  let callCount = 0;
  let observedToolOutputs: unknown[] = [];
  const deck = makeTestDeck('deck-guard-1', [
    {
      index: 1,
      hidden: false,
      title: '总体架构',
      text: '多云双活容灾架构',
      notes: '提醒听众关注 RPO=0',
      status: 'done',
      cards: makeCards('原始第一页口播稿。'),
    },
  ]);
  await saveDeck(deck);
  const prep = new PrepService();
  await prep.openDeck(deck.id);
  const service = new DeckScriptService(prep, {
    agentRunner: (params) =>
      runStudioAgent({
        ...params,
        disableSessionReuse: true,
        turnRunner: async (_sys, messages, tools) => {
          callCount += 1;
          for (const tool of tools) {
            assert.ok(SCRIPT_ONLY_TOOL_NAMES.has(tool.name), `tool leak in turnRunner: ${tool.name}`);
          }
          if (callCount === 1) {
            return {
              thinking: '',
              text: '',
              toolCalls: [
                { id: 'c1', name: 'edit_slide', args: { slideNumber: 1, edits: [] } },
                { id: 'c2', name: 'write_outline', args: { projectName: 'illegal' } },
              ],
            };
          }
          const lastToolMsg = messages[messages.length - 1];
          if (lastToolMsg?.role === 'tool') {
            observedToolOutputs = lastToolMsg.results.map((r) => r.output);
          }
          return { thinking: '', text: '已确认仅可调整讲稿内容。', toolCalls: [] };
        },
      }),
  });

  await service.sendChat({ prompt: '帮我改下版面', activeSlideIndex: 0 });
  assert.equal(observedToolOutputs.length, 2);
  for (const out of observedToolOutputs) {
    assert.equal((out as { ok: boolean }).ok, false);
    assert.match(String((out as { error?: string }).error), /讲稿助手/);
  }
});

// ── 2. DeckSlide.id Lazy Assignment & carrySlides Preservation ───────────────

test('DeckSlide.id assigns lazily on loadDeck and survives reorder/insert/delete in carrySlides', async () => {
  const legacyId = 'deck-legacy-ids';
  const legacyDeck: Deck = {
    id: legacyId,
    name: '历史文稿.pptx',
    sourcePath: path.join(tmpRoot, 'legacy.pptx'),
    model: 'test-model',
    updatedAt: '2026-12-16T00:00:00.000Z',
    slides: [
      { index: 1, sid: 101, hidden: false, title: '封面', text: '季度复盘', notes: '', status: 'done', cards: makeCards('封面稿') },
      { index: 2, hidden: false, title: '核心数据', text: '增长 42%', notes: '', status: 'done', cards: makeCards('数据稿') },
      { index: 3, sid: 103, hidden: false, title: '行动计划', text: 'Q3 路线图', notes: '', status: 'done', cards: makeCards('计划稿') },
    ],
  };
  await saveDeck(legacyDeck);

  // Strip `id` on disk to simulate pre-upgrade deck.json
  const diskPath = path.join(deckDir(legacyId), 'deck.json');
  const rawJson = JSON.parse(await readFile(diskPath, 'utf8')) as Deck;
  for (const s of rawJson.slides) delete s.id;
  await writeFile(diskPath, JSON.stringify(rawJson, null, 2));

  const loaded = await loadDeck(legacyId);
  assert.ok(loaded);
  assert.equal(loaded.slides[0].id, 'ds-sid-101');
  assert.ok(loaded.slides[1].id && loaded.slides[1].id.startsWith('ds-'));
  assert.equal(loaded.slides[2].id, 'ds-sid-103');
  const idSet = new Set(loaded.slides.map((s) => s.id));
  assert.equal(idSet.size, 3);

  const originalDataSlideId = loaded.slides[1].id!;
  const originalPlanSlideId = loaded.slides[2].id!;

  // PowerPoint edits: delete slide 1 (封面), swap slide 2 & 3, insert brand-new slide at index 2
  const updatedSource = [
    { index: 1, sid: 103, hidden: false, title: '行动计划', text: 'Q3 路线图与里程碑', notes: '' },
    { index: 2, sid: 999, hidden: false, title: '新增预算页', text: '年度预算明细', notes: '' },
    { index: 3, hidden: false, title: '核心数据', text: '增长 42%', notes: '' },
  ];
  const plan = matchSlides(loaded.slides, updatedSource);
  const carried = carrySlides(loaded.slides, updatedSource, plan);

  assert.equal(carried.length, 3);
  assert.equal(carried[0].id, originalPlanSlideId, 'moved slide 3->1 keeps stable id');
  assert.equal(carried[2].id, originalDataSlideId, 'moved slide 2->3 keeps stable id');
  assert.equal(carried[1].id, 'ds-sid-999', 'inserted slide receives fresh stable id');
  assert.equal(carried[2].cards?.verbatim.script, '数据稿');
});

// ── 3. script-workspace.json Sidecar Persistence & Revision Cap ──────────────

test('script-workspace.json persists atomically, deduplicates revisions, caps at 20, and separates summary vs detail', async () => {
  const deck = makeTestDeck('deck-ws-roundtrip', [
    { index: 1, sid: 201, hidden: false, title: '首页', text: '内容', notes: '', status: 'done', cards: makeCards('初始稿') },
  ]);
  await saveDeck(deck);
  const slideId = deck.slides[0].id!;

  const ws = emptyDeckScriptWorkspace();
  ws.activeSessionId = 'sess-1';
  ws.sessions.push({
    id: 'sess-1',
    channel: 'script',
    title: '首轮打磨',
    createdAt: '2026-12-16T01:00:00.000Z',
    updatedAt: '2026-12-16T01:05:00.000Z',
    messages: [{ id: 'm1', role: 'user', text: '精简一下开场', createdAt: '2026-12-16T01:00:00.000Z' }],
  });

  // Push empty cards -> ignored (returns null)
  assert.equal(
    pushDeckScriptRevision(ws, slideId, {
      reason: '空白',
      source: 'manual',
      cards: { guidance: { headline: '', flow: [], keyFacts: [], transition: '' }, verbatim: { script: '   ' } },
    }),
    null,
  );

  // Push 25 distinct revisions + 1 duplicate right after last
  for (let i = 1; i <= 25; i += 1) {
    assert.ok(
      pushDeckScriptRevision(ws, slideId, {
        revId: `rev-${i}`,
        reason: `版本 ${i}`,
        source: i % 2 === 0 ? 'agent' : 'manual',
        cards: makeCards(`第 ${i} 版口播逐字稿内容，用来验证保留上限。`),
      }),
    );
  }
  assert.equal(
    pushDeckScriptRevision(ws, slideId, {
      revId: 'rev-dup',
      reason: '重复版本',
      source: 'manual',
      cards: makeCards('第 25 版口播逐字稿内容，用来验证保留上限。'),
    }),
    null,
    'identical consecutive cards should be deduplicated',
  );

  await saveDeckScriptWorkspace(deck.id, ws, { requireDeckDir: true });
  assert.ok(existsSync(deckScriptWorkspacePath(deck.id)));

  const loaded = await loadDeckScriptWorkspace(deck.id);
  assert.equal(loaded.activeSessionId, 'sess-1');
  assert.equal(loaded.sessions.length, 1);
  assert.equal(loaded.scriptRevisions[slideId].length, MAX_DECK_SCRIPT_REVISIONS_PER_SLIDE);
  assert.equal(loaded.scriptRevisions[slideId][0].revId, 'rev-6');
  assert.equal(loaded.scriptRevisions[slideId][MAX_DECK_SCRIPT_REVISIONS_PER_SLIDE - 1].revId, 'rev-25');

  const summary = summarizeDeckScriptRevisions(loaded);
  assert.equal(summary[slideId].length, MAX_DECK_SCRIPT_REVISIONS_PER_SLIDE);
  const newestMeta = summary[slideId][summary[slideId].length - 1];
  assert.equal(newestMeta.revId, 'rev-25');
  assert.equal('cards' in newestMeta, false, 'summary metadata must omit full cards payload');
  assert.ok(newestMeta.scriptChars > 0);
  assert.ok(newestMeta.scriptPreview.includes('第 25 版'));

  const detail = await getDeckScriptRevision(deck.id, slideId, 'rev-10');
  assert.ok(detail);
  assert.equal(detail.revId, 'rev-10');
  assert.ok(detail.cards.verbatim.script.includes('第 10 版'));
});

// ── 4. PrepService.prepare({ skipGenerate: true }) ───────────────────────────

test('PrepService.prepare with skipGenerate: true imports PDF slides + timing without invoking LLM', async () => {
  const pdfPath = path.join(tmpRoot, 'skip-gen-demo.pdf');
  await makeTestPdf(pdfPath, [
    {
      label: process.platform === 'darwin' ? '项目背景\n企业级数据中台演进' : 'Project Background\nEnterprise Data Platform',
      color: [1, 1, 1],
    },
    {
      label: process.platform === 'darwin' ? '核心收益\n查询性能提升 5 倍' : 'Key Impact\n5x faster query throughput',
      color: [0.95, 0.97, 1],
    },
  ]);

  const prep = new PrepService();
  // Explicitly clear LLM API keys to guarantee any accidental LLM call would fail loudly.
  const prevGemini = process.env.GEMINI_API_KEY;
  const prevOpenAi = process.env.OPENAI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  delete process.env.OPENAI_API_KEY;

  try {
    await prep.prepare(pdfPath, 360, 60, undefined, { skipGenerate: true });
  } finally {
    if (prevGemini !== undefined) process.env.GEMINI_API_KEY = prevGemini;
    if (prevOpenAi !== undefined) process.env.OPENAI_API_KEY = prevOpenAi;
  }

  assert.ok(prep.deck, 'deck should be created and opened');
  assert.equal(prep.deck.slides.length, 2);
  assert.equal(prep.deck.timing?.talkSec, 360);
  assert.equal(prep.deck.timing?.qaSec, 60);
  assert.ok(prep.deck.pdfExportedAt && prep.deck.pdfExportedAt > 0);
  assert.ok(existsSync(path.join(deckDir(prep.deck.id), 'slides.pdf')), 'companion slides.pdf must be copied');

  for (const s of prep.deck.slides) {
    assert.ok(s.id && s.id.startsWith('ds-'), 'each imported slide must get a stable id');
    assert.equal(s.status, 'pending', 'skipGenerate leaves unscripted slides in pending status');
    assert.equal(s.cards, undefined, 'skipGenerate must not generate cards');
  }
  assert.equal(prep.state().notice?.kind, 'success');
  assert.match(prep.state().notice?.text ?? '', /已导入/);
});

// ── 5. DeckScriptService End-to-End: Tools, Vision, Sessions, Undo, Restore, Mutex ──

test('DeckScriptService end-to-end: read/screenshot/edit tools, sessions, undoTurn, restoreScriptRevision, and mutex', async () => {
  const deck = makeTestDeck('deck-e2e-workbench', [
    {
      index: 1,
      sid: 301,
      hidden: false,
      title: '总体架构总览',
      text: '三层解耦：接入层、计算层、存储层',
      notes: '务必强调异地多活 RTO < 30 秒',
      status: 'done',
      cards: makeCards('第一页原始讲稿：介绍整体架构分层。', '总体架构定调'),
      trim: { priority: 'normal', brief: '三层架构异地多活' },
    },
    {
      index: 2,
      sid: 302,
      hidden: true,
      title: '隐藏备份页',
      text: '历史对比数据（隐藏）',
      notes: '',
      status: 'done',
      cards: makeCards('隐藏页讲稿'),
    },
    {
      index: 3,
      sid: 303,
      hidden: false,
      title: '性能基准测试图表',
      text: 'P99 延迟对比',
      notes: '左图峰值 QPS 12 万',
      status: 'done',
      cards: makeCards('第三页原始讲稿：P99 延迟稳定。', '性能基准'),
    },
  ]);
  await saveDeck(deck);

  const prep = new PrepService();
  await prep.openDeck(deck.id);

  const renderedPdfCalls: Array<{ pdfPath: string; pageNumber: number }> = [];
  const focusEvents: DeckFocusSlidePayload[] = [];
  let capturedReadOutput: Record<string, unknown> | undefined;
  let capturedScreenshotHasImage = false;
  let turnStep = 0;

  const service = new DeckScriptService(prep, {
    pdfPageRenderer: async (pdfPath, pageNumber) => {
      renderedPdfCalls.push({ pdfPath, pageNumber });
      return Buffer.from(`fake-jpeg-p${pageNumber}`).toString('base64');
    },
    agentRunner: (params) =>
      runStudioAgent({
        ...params,
        disableSessionReuse: true,
        turnRunner: async (
          _sys: string,
          messages: AgentMessage[],
          tools: AgentToolSpec[],
          _opts: AgentTurnOptions,
        ): Promise<AgentTurnResult> => {
          for (const t of tools) {
            assert.ok(SCRIPT_ONLY_TOOL_NAMES.has(t.name));
          }
          turnStep += 1;
          if (turnStep === 1) {
            // Read slide 1 & 3 + view screenshot of slide 3 (which is PDF page 2 because slide 2 is hidden!)
            return {
              thinking: '',
              text: '',
              toolCalls: [
                { id: 'r1', name: 'read_slide_scripts', args: { slideNumbers: [1, 3], includeSlideText: true } },
                { id: 'v1', name: 'view_slide_screenshot', args: { slideNumber: 3 } },
              ],
            };
          }
          if (turnStep === 2) {
            const lastToolMsg = messages[messages.length - 1];
            assert.equal(lastToolMsg.role, 'tool');
            const readRes = lastToolMsg.results.find((r) => r.name === 'read_slide_scripts');
            const viewRes = lastToolMsg.results.find((r) => r.name === 'view_slide_screenshot');
            capturedReadOutput = (readRes?.output ?? undefined) as Record<string, unknown> | undefined;
            capturedScreenshotHasImage = Boolean(viewRes?.image?.data && viewRes.image.mimeType === 'image/jpeg');

            return {
              thinking: '',
              text: '',
              toolCalls: [
                {
                  id: 'e1',
                  name: 'edit_slide_scripts',
                  args: {
                    reason: '突出 RTO 与高管结论',
                    updates: [
                      {
                        slideNumber: 1,
                        script: '各位好，今天直接看结论：**三层解耦架构**把异地多活 RTO 压到了 30 秒以内。',
                        headline: '结论先行：RTO < 30s',
                        budgetSec: 90,
                        trimPriority: 'must',
                        trimBrief: '三层解耦，RTO 压至 30 秒内',
                      },
                    ],
                  },
                },
              ],
            };
          }
          return { thinking: '', text: '已完成第 1 页讲稿优化，并同步更新了时长预算与必讲标记。', toolCalls: [] };
        },
      }),
  });

  service.on('focus-slide', (ev: DeckFocusSlidePayload) => focusEvents.push(ev));

  // (a) sendChat exercises read_slide_scripts, view_slide_screenshot PDF bridge, and edit_slide_scripts
  await service.sendChat({ prompt: '结合第 1 页备注和第 3 页图表，把第 1 页改成高管结论口吻并设为必讲', activeSlideIndex: 0 });

  assert.ok(capturedReadOutput);
  assert.equal((capturedReadOutput as Record<string, unknown>).ok, true);
  const scriptsRead = (capturedReadOutput as Record<string, unknown>).scripts as Array<Record<string, unknown>>;
  assert.equal(scriptsRead.length, 2);
  assert.equal(scriptsRead[0].speakerNotes, '务必强调异地多活 RTO < 30 秒');
  assert.match(String(scriptsRead[0].slideText), /三层解耦/);
  assert.equal(scriptsRead[0].hasVisualPage, true);

  assert.equal(capturedScreenshotHasImage, true);
  assert.equal(renderedPdfCalls.length, 1);
  assert.equal(renderedPdfCalls[0].pageNumber, 2, 'slide 3 maps to PDF page 2 because slide 2 is hidden');

  assert.equal(focusEvents.length, 1);
  assert.deepEqual(focusEvents[0], { deckId: deck.id, slideIndex: 0 });

  const slide1 = prep.deck!.slides[0];
  assert.match(slide1.cards!.verbatim.script, /三层解耦架构/);
  assert.equal(slide1.cards!.guidance.headline, '结论先行：RTO < 30s');
  assert.equal(slide1.trim?.priority, 'must');
  assert.equal(slide1.trim?.brief, '三层解耦，RTO 压至 30 秒内');
  assert.equal(prep.deck!.timing?.slides[1]?.budgetSec, 90);

  const stateAfterEdit = await service.getState();
  assert.equal(stateAfterEdit.deckId, deck.id);
  assert.equal(stateAfterEdit.messages.length, 2);
  const assistantMsgId = stateAfterEdit.messages[1].id;
  assert.ok(stateAfterEdit.undoableTurns?.[assistantMsgId]);
  assert.equal(stateAfterEdit.undoableTurns![assistantMsgId].changedSlides, 1);
  assert.equal(stateAfterEdit.scriptRevisions[slide1.id!]?.length, 1);
  assert.equal(stateAfterEdit.scriptRevisions[slide1.id!][0].reason, '突出 RTO 与高管结论');

  // Verify revision detail fetch
  const origRevId = stateAfterEdit.scriptRevisions[slide1.id!][0].revId;
  const revDetail = await service.getScriptRevision(slide1.id!, origRevId);
  assert.ok(revDetail);
  assert.equal(revDetail.cards.verbatim.script, '第一页原始讲稿：介绍整体架构分层。');

  // (b) Manual edit on Slide 3 causes post-turn divergence -> surgical undoTurn must restore Slide 1 while keeping Slide 3!
  await prep.updateCards(3, makeCards('用户手动改写的第三页讲稿。', '手改基准'));
  const stateDiverged = await service.getState();
  assert.equal(stateDiverged.undoableTurns?.[assistantMsgId]?.diverged, true);

  const undone = await service.undoTurn(assistantMsgId);
  assert.equal(undone, true);
  assert.equal(prep.deck!.slides[0].cards!.verbatim.script, '第一页原始讲稿：介绍整体架构分层。');
  assert.equal(prep.deck!.slides[0].trim?.priority, 'normal');
  assert.equal(
    prep.deck!.slides[2].cards!.verbatim.script,
    '用户手动改写的第三页讲稿。',
    'surgical rollback must preserve post-turn manual edits on untouched slides',
  );
  const stateAfterUndo = await service.getState();
  assert.equal(stateAfterUndo.undoableTurns?.[assistantMsgId]?.reverted, true);

  // (c) restoreScriptRevision restores the agent-edited revision backed up during undoTurn
  const slide1Revs = stateAfterUndo.scriptRevisions[slide1.id!];
  const agentSnapshotMeta = slide1Revs.find((r) => r.reason === '撤回本轮改动前快照');
  assert.ok(agentSnapshotMeta, 'undoTurn should push pre-rollback snapshot into script history');
  const restored = await service.restoreScriptRevision(slide1.id!, agentSnapshotMeta.revId);
  assert.equal(restored, true);
  assert.match(prep.deck!.slides[0].cards!.verbatim.script, /三层解耦架构/);

  // (d) Multi-session CRUD
  const firstSessionId = stateAfterUndo.activeSessionId!;
  const created = await service.createChatSession('第二轮优化');
  assert.ok(created && created.sessionId !== firstSessionId);
  let wsState = await service.getState();
  assert.equal(wsState.sessions.length, 2);
  assert.equal(wsState.activeSessionId, created.sessionId);
  assert.equal(wsState.messages.length, 0);

  await service.switchChatSession(firstSessionId);
  wsState = await service.getState();
  assert.equal(wsState.activeSessionId, firstSessionId);
  assert.equal(wsState.messages.length, 2);

  await service.deleteChatSession(created.sessionId);
  wsState = await service.getState();
  assert.equal(wsState.sessions.length, 1);
  assert.equal(wsState.activeSessionId, firstSessionId);

  // (e) PrepService mutex serialization: concurrent sendChat refused while PrepService holds runExclusive
  let releaseLock!: () => void;
  const lockReady = new Promise<void>((resolve) => {
    void prep.runExclusive(async () => {
      resolve();
      await new Promise<void>((r) => {
        releaseLock = r;
      });
    });
  });
  await lockReady;
  assert.equal(prep.isRunning, true);
  const msgCountBeforeBlocked = (await service.getState()).messages.length;
  await service.sendChat({ prompt: '并发冲突测试消息' });
  assert.equal(
    (await service.getState()).messages.length,
    msgCountBeforeBlocked,
    'sendChat must refuse to run while PrepService holds the exclusive lock',
  );
  releaseLock();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(prep.isRunning, false);

  // (f) onDeckDeleted clears in-memory workspace & undo snapshots and allows clean re-open of same deckId later
  prep.deck = null;
  service.onDeckDeleted(deck.id);
  const emptyState = await service.getState();
  assert.equal(emptyState.deckId, null);
  assert.equal(emptyState.messages.length, 0);
  assert.equal(emptyState.undoableTurns, undefined);

  // Re-opening the same deckId clears the deleted guard and reloads persisted workspace cleanly
  await prep.openDeck(deck.id);
  const reopenedState = await service.getState();
  assert.equal(reopenedState.deckId, deck.id);
  assert.equal(reopenedState.messages.length, 2);
});

// ── 6. rewriteSlideCards Error & Abort Status Recovery ───────────────────────

test('PrepService.rewriteSlideCards resets slide.status cleanly on LLM error and on user stop/abort', async () => {
  // (a) LLM error -> status='error', error message recorded, persisted on disk, never stuck on 'generating'
  const errDeck = makeTestDeck('deck-rewrite-err', [
    {
      index: 1,
      sid: 401,
      hidden: false,
      title: '开场页',
      text: '内容要点',
      notes: '',
      status: 'done',
      cards: makeCards('原始第一页稿件'),
    },
  ]);
  errDeck.pdf = { fileUri: 'files/test-err-pdf', uploadedAt: Date.now() };
  await saveDeck(errDeck);
  const prepErr = new PrepService({
    slideCardsGenerator: async () => {
      throw new Error('upstream 503 overloaded');
    },
  });
  await prepErr.openDeck(errDeck.id);

  const okErr = await prepErr.rewriteSlideCards(0, 'shorten');
  assert.equal(okErr, false);
  assert.equal(prepErr.isRunning, false);
  assert.equal(prepErr.deck!.slides[0].status, 'error');
  assert.match(prepErr.deck!.slides[0].error ?? '', /503 overloaded/);
  assert.equal(prepErr.state().notice?.kind, 'error');
  const persistedErr = await loadDeck(errDeck.id);
  assert.equal(persistedErr?.slides[0].status, 'error');

  // (b) Stop/AbortError -> status restores to 'done' (when cards exist) or 'pending' (when empty)
  const abortDeck = makeTestDeck('deck-rewrite-abort', [
    {
      index: 1,
      sid: 402,
      hidden: false,
      title: '已有讲稿页',
      text: '要点 A',
      notes: '',
      status: 'done',
      cards: makeCards('已有旧稿'),
    },
    {
      index: 2,
      sid: 403,
      hidden: false,
      title: '空白页',
      text: '要点 B',
      notes: '',
      status: 'pending',
    },
  ]);
  abortDeck.pdf = { fileUri: 'files/test-abort-pdf', uploadedAt: Date.now() };
  await saveDeck(abortDeck);
  const prepAbort = new PrepService({
    slideCardsGenerator: async (_deck, _slide, _model, _inst, _target, _pdf, _wiki, signal) => {
      return new Promise<SlideCards>((_resolve, reject) => {
        const onAbort = () => {
          const e = new Error('Aborted');
          e.name = 'AbortError';
          reject(e);
        };
        if (signal?.aborted) {
          onAbort();
          return;
        }
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    },
  });
  await prepAbort.openDeck(abortDeck.id);

  // Stop while rewriting slide 0 (has prior cards -> restores to 'done')
  const p0 = prepAbort.rewriteSlideCards(0, 'punchy');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(prepAbort.deck!.slides[0].status, 'generating');
  prepAbort.stop();
  assert.equal(await p0, false);
  assert.equal(prepAbort.deck!.slides[0].status, 'done');
  assert.equal(prepAbort.deck!.slides[0].error, undefined);

  // Stop while rewriting slide 1 (no cards -> restores to 'pending')
  const p1 = prepAbort.rewriteSlideCards(1, 'expand');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(prepAbort.deck!.slides[1].status, 'generating');
  prepAbort.stop();
  assert.equal(await p1, false);
  assert.equal(prepAbort.deck!.slides[1].status, 'pending');
  assert.equal(prepAbort.deck!.slides[1].error, undefined);
});

// ── 7. Concurrent Manual Edit Preservation During Agent Chat ─────────────────

test('DeckScriptService.syncStudioSlidesBackToDeck preserves concurrent manual updateCards on untouched slides', async () => {
  const deck = makeTestDeck('deck-concurrent-edit', [
    {
      index: 1,
      sid: 501,
      hidden: false,
      title: '第一页',
      text: '方案一',
      notes: '',
      status: 'done',
      cards: makeCards('第一页原始稿件'),
    },
    {
      index: 2,
      sid: 502,
      hidden: false,
      title: '第二页',
      text: '方案二',
      notes: '',
      status: 'done',
      cards: makeCards('第二页原始稿件'),
    },
  ]);
  await saveDeck(deck);

  const prep = new PrepService();
  await prep.openDeck(deck.id);

  let step = 0;
  const service = new DeckScriptService(prep, {
    agentRunner: (params) =>
      runStudioAgent({
        ...params,
        disableSessionReuse: true,
        turnRunner: async () => {
          step += 1;
          if (step === 1) {
            // Simulate user manually editing Slide 2 while agent is mid-turn BEFORE agent edits Slide 1!
            await prep.updateCards(2, makeCards('用户并发手改的第二页稿件', '手改标题'));
            return {
              thinking: '',
              text: '',
              toolCalls: [
                {
                  id: 'e-slide1',
                  name: 'edit_slide_scripts',
                  args: {
                    reason: '润色第一页',
                    updates: [{ slideNumber: 1, script: 'Agent 改写后的第一页稿件。' }],
                  },
                },
              ],
            };
          }
          return { thinking: '', text: '已仅修改第一页。', toolCalls: [] };
        },
      }),
  });

  await service.sendChat({ prompt: '只优化第一页讲稿', activeSlideIndex: 0 });

  assert.equal(prep.deck!.slides[0].cards!.verbatim.script, 'Agent 改写后的第一页稿件。');
  assert.equal(
    prep.deck!.slides[1].cards!.verbatim.script,
    '用户并发手改的第二页稿件',
    'concurrent manual edit on untouched Slide 2 must NOT be clobbered by stale project snapshot',
  );
  assert.equal(prep.deck!.slides[1].edited, true);

  // Undoing the agent turn must also keep Slide 2's manual edit intact while restoring Slide 1!
  const st = await service.getState();
  const assistantMsgId = st.messages[st.messages.length - 1].id;
  assert.equal(await service.undoTurn(assistantMsgId), true);
  assert.equal(prep.deck!.slides[0].cards!.verbatim.script, '第一页原始稿件');
  assert.equal(
    prep.deck!.slides[1].cards!.verbatim.script,
    '用户并发手改的第二页稿件',
    'undoTurn must preserve concurrent manual edit on untouched Slide 2',
  );
});
