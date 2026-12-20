import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import {
  buildOpenAiMessages,
  resetAgentCapabilityCachesForTest,
  runAgentTurn,
  type AgentMessage,
  type AgentTurnResult,
} from './llm-agent';
import { extractLayoutSection, resolveDeckThemeTokens } from './ppt-styles';
import { llmSettings, updateSettings } from './settings';
import {
  applySurgicalSectionEdits,
  clearRedactedHtmlCache,
  compactAgentMessagesIfNeeded,
  findUnresolvedRedactedTokens,
  invalidateStudioAgentSession,
  redactBulkySlideHtml,
  restoreRedactedSlideHtml,
  runStudioAgent,
  type StudioAgentHost,
} from './studio-agent';
import { StudioService } from './studio-service';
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
  StudioOutline,
  StudioProject,
  StudioSlide,
} from './types';

let tmpRoot = '';
let prevSettingsRoot: string | undefined;

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'audit-studio-fixes-'));
  process.env.STUDIO_TEST_ROOT = path.join(tmpRoot, 'studio');
  process.env.DECK_TEST_ROOT = path.join(tmpRoot, 'decks');
  prevSettingsRoot = process.env.SETTINGS_TEST_ROOT;
  process.env.SETTINGS_TEST_ROOT = path.join(tmpRoot, 'settings');
});

after(async () => {
  delete process.env.STUDIO_TEST_ROOT;
  delete process.env.DECK_TEST_ROOT;
  if (prevSettingsRoot === undefined) delete process.env.SETTINGS_TEST_ROOT;
  else process.env.SETTINGS_TEST_ROOT = prevSettingsRoot;
  invalidateStudioAgentSession();
  clearRedactedHtmlCache();
  resetAgentCapabilityCachesForTest();
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
});

function makeCards(tag: string): SlideCards {
  return {
    guidance: { headline: tag, flow: [tag], keyFacts: [], transition: '' },
    verbatim: { script: `${tag} 的口播内容` },
  };
}

function makeDeckProject(id: string): StudioProject {
  const slides: StudioSlide[] = [1, 2, 3].map((n) => ({
    id: `slide-${n}`,
    layoutId: 'cards-5',
    chapter: `第${n}章`,
    title: `页面标题 ${n}`,
    conclusion: `结论 ${n}`,
    status: 'done',
    sectionHtml: `<section ${SLIDE_ID_ATTR}="slide-${n}" data-layout="cards-5"><h1>页面标题 ${n}</h1><p>原始文案 ${n}</p></section>`,
    cards: makeCards(`第${n}页初始`),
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

function createMockHost(
  project: StudioProject,
  overrides?: Partial<StudioAgentHost>,
): StudioAgentHost {
  const defaultReport: DeckCheckReport = {
    checkedAt: new Date().toISOString(),
    total: project.slides.length,
    ok: true,
    problems: [],
    residue: [],
    warnings: [],
  };
  return {
    project,
    saveProject: async () => {
      await saveStudioProject(project);
    },
    writeDeckAndSyncCanvas: async () => {
      await writeDeckHtmlFromProject(project);
    },
    pushRevision: () => {},
    focusSlide: () => {},
    setProgress: () => {},
    emitStateChanged: async () => {},
    generateSingleSlideFromSpec: async ({ slideIndex, slideSpec }) => ({
      sectionHtml: `<section data-layout="${slideSpec.layoutId}"><h1>${slideSpec.title}</h1><p>single-${slideIndex + 1}</p></section>`,
      cards: makeCards(`单页生成 ${slideIndex + 1}`),
    }),
    inspectDeck: async (): Promise<DeckInspectionResult> => ({ report: defaultReport, slotSizes: {} }),
    captureSlideScreenshot: async () => ({
      slideIndex: 0,
      mimeType: 'image/jpeg',
      base64Jpeg: 'AAAA',
      width: 1920,
      height: 1080,
      slideLabel: 'P01',
    }),
    generateSlotImages: async () => ({ generated: 0, skippedUser: 0 }),
    ...overrides,
  };
}

// ── P0-1: undoAgentTurn diverged detection via stateRevision ──────────────────

test('P0-1: undoAgentTurn detects post-turn manual script/budget/outline edits via stateRevision and preserves untouched slides', async () => {
  const project = makeDeckProject('p01_undo_state_rev');
  await writeDeckHtmlFromProject(project);

  const svc = new StudioService({
    agentRunner: (params) =>
      runStudioAgent({
        ...params,
        disableSessionReuse: true,
        turnRunner: async (_systemPrompt, messages): Promise<AgentTurnResult> => {
          const alreadyEdited = messages.some(
            (m) => m.role === 'tool' && m.results.some((r) => r.name === 'edit_slide'),
          );
          if (!alreadyEdited) {
            return {
              text: '我先更新第 1 页文案。',
              thinking: '',
              toolCalls: [
                {
                  id: 'p01-edit-1',
                  name: 'edit_slide',
                  args: {
                    slideNumber: 1,
                    edits: [{ oldString: '原始文案 1', newString: 'Agent 修改文案 1' }],
                  },
                },
              ],
            };
          }
          return { text: '已更新第 1 页。', thinking: '', toolCalls: [] };
        },
      }),
  });
  svc.project = project;

  await svc.sendChat({ prompt: '修改第 1 页文案', activeSlideIndex: 0 });
  const assistantMsg = project.messages.at(-1)!;
  assert.ok(project.slides[0].sectionHtml.includes('Agent 修改文案 1'));

  // Immediately after the turn, diverged must NOT be true
  const viewImmediately = (await svc.state()).project!;
  assert.deepEqual(viewImmediately.undoableTurns?.[assistantMsg.id], { changedSlides: 1 });

  // Now manually edit slide 2's script, budget, and outline (none of these bump deckVersion!)
  const deckVersionBeforeManual = project.deckVersion;
  await svc.updateSlideCards(1, makeCards('第2页手改讲稿'));
  await svc.updateSlideBudget(1, 120);
  const nextOutline = JSON.parse(JSON.stringify(project.outline!)) as StudioOutline;
  nextOutline.slides[1].conclusion = '手改大纲结论 2';
  await svc.saveOutline(nextOutline);

  assert.equal(project.deckVersion, deckVersionBeforeManual, 'manual script/budget/outline edits do not bump deckVersion');

  // projectView must now flag diverged=true via stateRevision
  const viewAfterManual = (await svc.state()).project!;
  assert.equal(viewAfterManual.undoableTurns?.[assistantMsg.id]?.diverged, true);

  // Clicking undoAgentTurn must surgically restore slide 1 while preserving ALL slide 2 manual edits!
  const undone = await svc.undoAgentTurn(assistantMsg.id);
  assert.equal(undone, true);
  assert.ok(project.slides[0].sectionHtml.includes('原始文案 1'), 'slide 1 reverted');
  assert.equal(project.slides[1].cards?.verbatim.script, '第2页手改讲稿 的口播内容', 'slide 2 manual script survived');
  assert.equal(project.slides[1].budgetSec, 120, 'slide 2 manual budget survived');
  assert.equal(project.outline?.slides[1].conclusion, '手改大纲结论 2', 'slide 2 manual outline conclusion survived');
});

// ── P0-2: applyRailMutation pending preservation + slide.id outline writes ────

test('P0-2: applyRailMutation preserves pending ungenerated outline slides and outline writes match by slide.id', async () => {
  const project = makeDeckProject('p02_outline_id_match');
  // Insert a pending ungenerated slide between slide-1 and slide-2 in outline.slides
  // so outline.slides = [slide-1, pending-a, slide-2, slide-3, pending-b] while project.slides = [slide-1, slide-2, slide-3]
  const pendingA = {
    id: 'pending-a',
    chapter: '待生章 A',
    title: '待生页 A',
    layoutId: 'auto',
    conclusion: '待生结论 A',
    pointsMarkdown: '- 待生要点 A',
    visualBrief: '',
    speakerIntent: '',
    budgetSec: 90,
  };
  const pendingB = {
    id: 'pending-b',
    chapter: '待生章 B',
    title: '待生页 B',
    layoutId: 'auto',
    conclusion: '待生结论 B',
    pointsMarkdown: '- 待生要点 B',
    visualBrief: '',
    speakerIntent: '',
    budgetSec: 75,
  };
  project.outline!.slides = [
    project.outline!.slides[0],
    pendingA,
    project.outline!.slides[1],
    project.outline!.slides[2],
    pendingB,
  ];
  await writeDeckHtmlFromProject(project);

  const svc = new StudioService();
  svc.project = project;

  // 1. updateSlideBudget on project.slides[1] (slide-2) must update outline slide-2, NOT pending-a at index 1!
  await svc.updateSlideBudget(1, 150);
  assert.equal(project.outline!.slides.find((s) => s.id === 'pending-a')?.budgetSec, 90, 'pending-a untouched');
  assert.equal(project.outline!.slides.find((s) => s.id === 'slide-2')?.budgetSec, 150, 'slide-2 updated by id');

  // 2. applyPrepWriteback budgetsBySlideId must update by slide.id
  await svc.applyPrepWriteback(project.id, { budgetsBySlideId: { 'slide-3': 180 } });
  assert.equal(project.outline!.slides.find((s) => s.id === 'slide-2')?.budgetSec, 150);
  assert.equal(project.outline!.slides.find((s) => s.id === 'slide-3')?.budgetSec, 180);
  assert.equal(project.outline!.slides.find((s) => s.id === 'pending-a')?.budgetSec, 90);

  // 3. rebalanceTalkTiming must update generated slides by id and leave pending slides intact
  await svc.rebalanceTalkTiming(360, false);
  assert.equal(project.outline!.slides.find((s) => s.id === 'pending-a')?.budgetSec, 90);
  assert.equal(project.outline!.slides.find((s) => s.id === 'pending-b')?.budgetSec, 75);
  assert.equal(
    project.outline!.slides.find((s) => s.id === 'slide-2')?.budgetSec,
    project.slides[1].budgetSec,
  );

  // 4. applyRailMutation (toggle skip on slide-2) must preserve pending-a and pending-b in outline!
  const nextSections = project.slides.map((s, idx) =>
    idx === 1 ? s.sectionHtml.replace('<section ', '<section data-deck-skip ') : s.sectionHtml,
  );
  await svc.applyRailMutation(nextSections, { op: 'skip', index: 1 });
  const outlineIds = project.outline!.slides.map((s) => s.id);
  assert.deepEqual(outlineIds, ['slide-1', 'pending-a', 'slide-2', 'slide-3', 'pending-b']);
  assert.equal(project.outline!.slides.find((s) => s.id === 'slide-2')?.skip, true);
  assert.equal(project.outline!.slides.find((s) => s.id === 'pending-a')?.skip, undefined);

  // 5. Agent write_slide / manage_slides(toggle_skip, duplicate) / edit_slide_scripts all match by slide.id
  const host = createMockHost(project);
  let step = 0;
  await runStudioAgent({
    host,
    mode: 'chat',
    userPrompt: '修改整套第 2 页并调整讲稿时长',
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
              id: 'p02-ws',
              name: 'write_slide',
              args: {
                slideNumber: 2,
                title: '改写后标题 2',
                conclusion: '改写后结论 2',
                sectionHtml: '<section data-layout="cards-5"><h1>改写后标题 2</h1></section>',
              },
            },
            {
              id: 'p02-skip',
              name: 'manage_slides',
              args: { action: 'toggle_skip', slideNumber: 2 },
            },
            {
              id: 'p02-scripts',
              name: 'edit_slide_scripts',
              args: {
                updates: [{ slideNumber: 2, budgetSec: 110, script: '更新后的第2页口播稿' }],
              },
            },
            {
              id: 'p02-dup',
              name: 'manage_slides',
              args: { action: 'duplicate', slideNumber: 2, title: '复制的第2页' },
            },
          ],
        };
      }
      return { text: '全部更新完成', thinking: '', toolCalls: [] };
    },
  });

  // pending-a must remain completely untouched
  const pendingAfter = project.outline!.slides.find((s) => s.id === 'pending-a')!;
  assert.equal(pendingAfter.title, '待生页 A');
  assert.equal(pendingAfter.budgetSec, 90);
  assert.equal(pendingAfter.skip, undefined);
  // slide-2 outline entry updated properly
  const slide2Outline = project.outline!.slides.find((s) => s.id === 'slide-2')!;
  assert.equal(slide2Outline.title, '改写后标题 2');
  assert.equal(slide2Outline.conclusion, '改写后结论 2');
  assert.equal(slide2Outline.budgetSec, 110);
  assert.equal(slide2Outline.skip, false);
  // Duplicated slide inserted immediately after slide-2 in outline (keeping pending-a before slide-2)
  const slide2Idx = project.outline!.slides.findIndex((s) => s.id === 'slide-2');
  const dupOutline = project.outline!.slides[slide2Idx + 1];
  assert.equal(dupOutline.title, '复制的第2页');
  assert.ok(project.outline!.slides.some((s) => s.id === 'pending-b'));
});

// ── P0-3: deleteProject serialization, zombie dir guard & openProjectSeq ──────

test('P0-3: deleteProject serializes with asset/session ops, blocks zombie dir resurrection, and invalidates stale openProject', async () => {
  const svc = new StudioService();
  const projA = await svc.createProject('项目 A');
  const projB = await svc.createProject('项目 B');
  assert.equal(svc.project?.id, projB.id);

  // Race 1: openProject(A) races with createProject(C) — openProjectSeq must prevent stale A from overwriting C
  const openPromise = svc.openProject(projA.id);
  const projC = await svc.createProject('项目 C');
  await openPromise;
  assert.equal(svc.project?.id, projC.id, 'stale openProject(A) must not overwrite newly created project C');

  // Race 2: deleteProject(A) while an asset upload & session op are queued on A must NOT resurrect A's directory
  await svc.openProject(projA.id);
  assert.equal(svc.project?.id, projA.id);

  const imgPath = path.join(tmpRoot, 'sample.png');
  // 1x1 valid PNG bytes
  const pngBytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  );
  await writeFile(imgPath, pngBytes);

  const uploadTask = svc.attachUploadedImages([{ filePath: imgPath, name: 'sample.png' }]);
  const deleteTask = svc.deleteProject(projA.id);
  const sessionTask = svc.createChatSession('迟到会话');
  await Promise.all([uploadTask, deleteTask, sessionTask]);

  assert.equal(existsSync(studioProjectDir(projA.id)), false, 'deleted project dir must not be resurrected');
  assert.notEqual(svc.project?.id, projA.id, 'deleted project must not remain active');

  // Even a late direct saveStudioProject on deleted projA must be ignored and never recreate dir
  await saveStudioProject(projA);
  assert.equal(existsSync(studioProjectDir(projA.id)), false, 'late saveStudioProject must not resurrect deleted dir');
  assert.equal(await loadStudioProject(projA.id), null);
});

// ── P1-9: compactAgentMessagesIfNeeded folds read_template_spec draft fields ──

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
      results: [
        {
          callId: 'c1',
          name: 'read_template_spec',
          output: { ok: true, draft: originalDraft, layouts: [] },
        },
      ],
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

  // Original draft reference must NOT be mutated
  assert.equal(originalDraft.styleMd.length, 6000);
  assert.ok(originalDraft.shellHtml.startsWith('<section>'));
});

// ── P1-10: SessionStateSnapshot.lastActiveStep & OpenAI baseUrl resume match ──

test('P1-10: builtin session re-injects step directive on activeStep switch and invalidates resume on OpenAI baseUrl change', async () => {
  const prevCfg = llmSettings();
  const project = makeDeckProject('p10_session_step_baseurl');
  await writeDeckHtmlFromProject(project);
  const host = createMockHost(project);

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

    // Turn 1: slides step on gateway-one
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

    // Turn 2: switch to script step on SAME gateway-one -> resumes session AND re-injects script mode directive!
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

    // Turn 3: switch back to slides step -> resumes session AND re-injects canvas refinement directive!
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

    // Turn 4: change OpenAI baseUrl while keeping the SAME model name -> MUST NOT resume old gateway session!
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

// ── P1-11: generate_slides_batch micro-batch fallback removes from attemptedIndices ──

test('P1-11: generate_slides_batch removes missed micro-batch slides from attemptedIndices so budget-cutoff fallback slides appear in remainingSlideNumbers', async () => {
  const project = makeDeckProject('p11_micro_batch_attempted');
  project.slides = [];
  project.phase = 'outline';
  // 3 non-structural content slides so micro-batch groups slides [0, 1] and [2]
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

  const host = createMockHost(project, {
    generateSlidesBatchFromSpecs: async ({ items }) => {
      // Exceed batchBudgetMs during micro-batch, succeed ONLY for idx 0, and omit idx 1!
      await new Promise((r) => setTimeout(r, 25));
      const first = items[0];
      const map = new Map<number, { sectionHtml: string; cards?: SlideCards }>();
      map.set(first.slideIndex, {
        sectionHtml: `<section data-layout="cards-5"><h1>${first.slideSpec.title}</h1></section>`,
        cards: makeCards(`微批 ${first.slideIndex + 1}`),
      });
      return map;
    },
    generateSingleSlideFromSpec: async ({ slideIndex, slideSpec }) => {
      singleFallbacks += 1;
      return {
        sectionHtml: `<section data-layout="${slideSpec.layoutId}"><h1>${slideSpec.title}</h1></section>`,
        cards: makeCards(`回退 ${slideIndex + 1}`),
      };
    },
  });

  // Force concurrency <= 1 while staying on builtin engine so `canMicroBatch` activates with our mock turnRunner!
  const prevConcurrency = (await import('./settings')).currentSettings().concurrency;
  const prevEngine = (await import('./settings')).studioAgentSettings().engine;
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
  // Slide 2 (omitted by micro-batch and skipped by budget cutoff) AND slide 3 must BOTH be in remainingSlideNumbers!
  assert.deepEqual((toolResultOutput as { remainingSlideNumbers?: number[] }).remainingSlideNumbers, [2, 3]);
});

// ── P1-12: update_theme_tokens in template projects & dirtySincePublish ───────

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
      palette: ['#1A56C2', '#FFFFFF'], // 2-element palette: [accent, pageBg]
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

  // Before any edit, renderDeckHtmlFromProject must NOT misread palette[1] (#FFFFFF) as --accent-deep!
  const beforeRender = renderDeckHtmlFromProject(project);
  const azureDefaults = resolveDeckThemeTokens('azure-white');
  assert.ok(
    beforeRender.fullHtml.includes(`--accent-deep:${azureDefaults['--accent-deep']}`),
    '2-element palette[1] (#FFFFFF) must not overwrite --accent-deep',
  );

  const host = createMockHost(project);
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

  // 1. Non-color tokens persisted in templateDraft.themeOverrides and rendered into deck HTML
  assert.equal(project.templateDraft!.themeOverrides?.['--radius-card'], '16px');
  assert.equal(project.templateDraft!.themeOverrides?.['--font-heading'], 'Georgia, serif');
  assert.equal(project.templateDraft!.accentColor, '#C8102E');
  assert.equal(project.templateDraft!.pageBg, '#FAF8F5');
  // 2-element palette stayed 2 elements [accent, pageBg] (did NOT shift --bg into palette[2]!)
  assert.deepEqual(project.templateDraft!.palette, ['#C8102E', '#FAF8F5']);
  assert.equal(project.templateDraft!.dirtySincePublish, true, 'update_theme_tokens must mark dirtySincePublish');

  const renderedAfterUpdate = renderDeckHtmlFromProject(project);
  assert.ok(renderedAfterUpdate.fullHtml.includes('--radius-card:16px'));
  assert.ok(renderedAfterUpdate.fullHtml.includes('--font-heading:Georgia, serif'));
  assert.ok(renderedAfterUpdate.fullHtml.includes('--bg:#FAF8F5'));

  // 2. reset: true clears themeOverrides and resets accentColor / pageBg / palette cleanly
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

  // 3. Other template mutation tools (edit_slide) also mark dirtySincePublish = true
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

// ── P1-13: Cross-project export rethrows & never pollutes this.project.messages ──

test('P1-13: cross-project exportPdf failure rethrows to caller and does not pollute open project chat messages', async () => {
  const projA = makeDeckProject('p13_export_proj_a');
  const projB = makeDeckProject('p13_export_proj_b');
  await writeDeckHtmlFromProject(projA);
  await writeDeckHtmlFromProject(projB);

  const svc = new StudioService({
    pdfExporter: async () => {
      throw new Error('模拟 PDF 渲染失败');
    },
  });
  svc.project = projB; // Currently open on Project B

  const msgCountBefore = projB.messages.length;
  await assert.rejects(
    () => svc.exportPdf(path.join(tmpRoot, 'out.pdf'), projA.id),
    /模拟 PDF 渲染失败/,
  );

  assert.equal(
    projB.messages.length,
    msgCountBefore,
    'failed export of project A must never pollute currently open project B chat messages',
  );
  assert.equal(svc.isRunning, false);
});

// ── P1-14: runOpenAiAgentTurn reasoning_content + 400 fallback + baseUrl slash ──

test('P1-14: buildOpenAiMessages omits reasoning_content unless hadReasoningField, and runOpenAiAgentTurn strips baseUrl slash + retries 400 rejecting reasoning_content', async () => {
  resetAgentCapabilityCachesForTest();

  // 1. Inline <think> / delta.reasoning (hadReasoningField falsy) must NOT attach reasoning_content even with toolCalls
  const builtNoField = buildOpenAiMessages(
    'sys',
    [
      { role: 'user', text: 'hello' },
      {
        role: 'assistant',
        text: '',
        thinking: 'internal think block',
        hadReasoningField: false,
        toolCalls: [{ id: 'c1', name: 'get_deck_status', args: {} }],
      },
      { role: 'tool', results: [{ callId: 'c1', name: 'get_deck_status', output: { ok: true } }] },
    ],
    false,
  );
  const assistantMsgNoField = builtNoField[2] as Record<string, unknown>;
  assert.equal('reasoning_content' in assistantMsgNoField, false, 'must not attach reasoning_content when hadReasoningField is false');

  // 2. When hadReasoningField is true, runOpenAiAgentTurn strips trailing slash on baseUrl and falls back on 400 rejecting reasoning_content
  const requestedUrls: string[] = [];
  const requestedPayloads: Record<string, unknown>[] = [];
  const mockFetch = (async (url: string | URL, init?: RequestInit) => {
    requestedUrls.push(String(url));
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    requestedPayloads.push(body);
    const msgs = (body.messages as Record<string, unknown>[]) ?? [];
    const hasReasoningField = msgs.some((m) => 'reasoning_content' in m);
    if (hasReasoningField) {
      return new Response(
        JSON.stringify({ error: { message: 'Unrecognized field: reasoning_content is not allowed' } }),
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      );
    }
    const sse = `data: ${JSON.stringify({ choices: [{ delta: { content: '重试成功' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`;
    return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  }) as typeof fetch;

  const res = await runAgentTurn(
    'sys',
    [
      { role: 'user', text: 'hello' },
      {
        role: 'assistant',
        text: '',
        thinking: 'deepseek reasoning',
        hadReasoningField: true,
        toolCalls: [{ id: 'c1', name: 'get_deck_status', args: {} }],
      },
      { role: 'tool', results: [{ callId: 'c1', name: 'get_deck_status', output: { ok: true } }] },
    ],
    [{ name: 'get_deck_status', description: 'status', parameters: { type: 'object', properties: {} } }],
    {
      provider: 'openai',
      model: 'strict-gateway-model',
      baseUrl: 'https://strict.example.test/v1///',
      apiKey: 'sk-test-key',
      fetchImpl: mockFetch,
    },
  );

  assert.equal(res.text, '重试成功');
  assert.equal(requestedUrls.length, 2);
  assert.equal(requestedUrls[0], 'https://strict.example.test/v1/chat/completions', 'trailing slashes stripped');
  assert.equal(requestedUrls[1], 'https://strict.example.test/v1/chat/completions');
  const firstMsgs = requestedPayloads[0].messages as Record<string, unknown>[];
  const retryMsgs = requestedPayloads[1].messages as Record<string, unknown>[];
  assert.equal('reasoning_content' in firstMsgs[2], true);
  assert.equal('reasoning_content' in retryMsgs[2], false, '400 retry stripped reasoning_content');
});

// ── P2-1: save_template_layout restores redacted tokens, rejects unresolved, and scopes >64 cache ──

test('P2-1: save_template_layout restores redacted payloads, rejects unresolved placeholders, and caches >64 per project', async () => {
  clearRedactedHtmlCache();

  // 1. Per-project cache holds > 64 entries and isolates between projects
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
  // Even the very first entry (#0, beyond old 64 LRU limit!) must still restore for proj-alpha
  assert.equal(restoreRedactedSlideHtml(tokensA[0], 'proj-alpha'), rawsA[0]);
  // And must NOT leak into proj-beta
  assert.equal(restoreRedactedSlideHtml(tokensA[0], 'proj-beta'), tokensA[0]);

  // 2. save_template_layout restores redacted token cleanly AND rejects unresolved token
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
  const host = createMockHost(project);

  // First round: read_slide redacts bigSvg -> save_template_layout round-trips redacted placeholder back to real SVG!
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
        return {
          text: '',
          thinking: '',
          toolCalls: [{ id: 'r1', name: 'read_slide', args: { slideNumber: 1 } }],
        };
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

  // applySurgicalSectionEdits also rejects unresolved placeholders
  const editRes = applySurgicalSectionEdits(
    '<section><p>hello</p></section>',
    [{ oldString: '<p>hello</p>', newString: '<img src="__STUDIO_REDACTED_DATA_URI_12345678__">' }],
    project.id,
  );
  assert.equal(editRes.ok, false);
});

// ── P2-2: No premature revision push / redo clear on failed LLM edits ─────────

test('P2-2: rewriteSlideCards does not push script revision when LLM throws, and no-op pushRevision keeps redoStacks', async () => {
  const project = makeDeckProject('p22_revision_safety');
  project.slides[0].sectionHtml = extractLayoutSection('azure-white', 'cards-5', {
    label: '01 初始页',
    slotPrefix: 'p01',
  });
  await writeDeckHtmlFromProject(project);

  const svc = new StudioService({
    cardsRewriter: async () => {
      throw new Error('LLM 暂时不可用');
    },
  });
  svc.project = project;

  // 1. rewriteSlideCards fails -> must NOT push a phantom script revision
  const ok = await svc.rewriteSlideCards(0, 'shorten');
  assert.equal(ok, false);
  assert.equal(project.scriptRevisions?.['slide-1']?.length ?? 0, 0, 'failed rewrite must not push script revision');

  // 2. Edit + undo creates a redo stack entry; a no-op pushRevision with identical HTML must NOT clear redoStacks
  const origHtml = project.slides[0].sectionHtml;
  const editedHtml = origHtml.replace('01 初始页', '01 改动页');
  await svc.updateSectionHtml(0, editedHtml, '手动改字');
  assert.equal(await svc.undoSlide(0), true);
  assert.equal((await svc.state()).project!.redoCounts?.['slide-1'], 1);

  // Trigger a duplicate no-op revision push via direct update with the exact same HTML as top revision
  // First verify redo is still available before any real edit
  const revs = project.revisions['slide-1'] ?? [];
  revs.push({
    revId: 'r-same-top',
    createdAt: new Date().toISOString(),
    reason: '同内容快照',
    layoutId: project.slides[0].layoutId,
    sectionHtml: project.slides[0].sectionHtml,
  });
  project.revisions['slide-1'] = revs;
  await svc.updateSectionHtml(0, project.slides[0].sectionHtml, '无变更保存');
  assert.equal(
    (await svc.state()).project!.redoCounts?.['slide-1'],
    1,
    'no-op pushRevision with identical HTML must preserve redoStacks',
  );
});
