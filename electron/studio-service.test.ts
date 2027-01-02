import { rendererRequire } from './test-support/renderer-locale';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import Module from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import * as vm from 'node:vm';
import { parseFragment, serialize } from 'parse5';
import ts from 'typescript';
import { buildDeckCohesivePromptParts, generateDeckCardsCohesive, runPool } from './card-generator';
import { DeckScriptService } from './deck-script-service';
import {
  deckDir,
  deckIdFor,
  emptyDeckScriptWorkspace,
  listDecks,
  loadDeck,
  loadDeckScriptWorkspace,
  pushDeckScriptRevision,
  saveDeck,
  saveDeckScriptWorkspace,
} from './deck-store';
import { ensureDeckSlideIds } from './deck-sync';
import type { AgentTurnResult } from './llm-agent';
import { makeTiming, scriptStale } from './pace';
import {
  extractLayoutSection,
  extractSlideVisualOutline,
  getTagAttr,
  listStyleCatalogs,
  replaceInTextNodes,
  sanitizeSectionHtml,
  saveCustomStylePackage,
  setCustomStylesRoot,
} from './ppt-styles';
import { PrepService } from './prep-service';
import { readPptxForStudio } from './pptx-text';
import { activeSpeakingStyleName, speakerStylePrompt } from './script-style';
import {
  buildCliSystemPrompt,
  buildTurnModeDirective,
  chunkMicroBatchRun,
  coerceJsonArg,
  getActiveStudioAgentTools,
  invalidateStudioAgentSession,
  normalizeEscapedMarkdownNewlines,
  runStudioAgent,
  type StudioAgentHost,
} from './studio-agent';
import {
  buildDeckScriptsPromptParts,
  buildSlideCardsRewritePromptParts,
  canUseFixedFrameForSlide,
  chunkScriptSlideTargets,
  DEFAULT_DECK_SCRIPTS_MAX_SINGLE_SHOT,
  detectScriptQualityIssues,
  generateStudioDeckScripts,
  generateStudioSlide,
  isKeynoteMinimalChapter,
  runStudioSlidesMicroBatchSession,
  SLIDE_HTML_SCHEMA,
  slideTargetsUploadedImage,
} from './studio-ai';
import { editableFrame } from './studio-fixed-layout';
import { writeDeckPptxFile } from './studio-pptx-export';
import {
  buildStudioTiming,
  carryStudioTiming,
  gcUnreferencedProjectAssets,
  prepSlideFinder,
  type PrepToStudioPatch,
  pruneResolvedSlotWarnings,
  StudioService,
} from './studio-service';
import { StudioSlideJobs } from './studio-slide-jobs';
import {
  loadStudioProject,
  MAX_DECK_SIDECAR_BYTES,
  pruneOrphanedProjectRevisions,
  saveStudioProject,
  SLIDE_ID_ATTR,
  slideTextHash,
  stampSlideCardsAligned,
  studioAssetsDir,
  studioDeckDir,
  studioDeckHtmlPath,
  studioProjectDir,
  writeDeckHtmlFromProject,
  writeDeckSidecar,
} from './studio-store';
import type { Deck, DeckCheckReport, DeckSlide, SlideCards, StudioOutline, StudioOutlineSlide, StudioProject, StudioSlide, StudioUploadedImage } from './types';

let tmpRoot = '';
let prevSettingsRoot: string | undefined;

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'studio-service-test-'));
  prevSettingsRoot = process.env.SETTINGS_TEST_ROOT;
  process.env.STUDIO_TEST_ROOT = path.join(tmpRoot, 'studio');
  process.env.DECK_TEST_ROOT = path.join(tmpRoot, 'decks');
  process.env.SETTINGS_TEST_ROOT = path.join(tmpRoot, 'settings');
  await mkdir(process.env.SETTINGS_TEST_ROOT, { recursive: true });
});

after(async () => {
  setCustomStylesRoot(null);
  invalidateStudioAgentSession();
  delete process.env.STUDIO_TEST_ROOT;
  delete process.env.DECK_TEST_ROOT;
  if (prevSettingsRoot === undefined) delete process.env.SETTINGS_TEST_ROOT;
  else process.env.SETTINGS_TEST_ROOT = prevSettingsRoot;
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
});

function cardsFor(tag: string): SlideCards {
  return {
    guidance: { headline: tag, flow: [tag], keyFacts: [], transition: '' },
    verbatim: { script: `${tag} 的口播稿` },
  };
}

// Titles longer than the 24 characters data-label keeps, so a title match cannot tell them apart
const TITLES = [
  '打通数据孤岛，三个月内实现全集团知识资产统一检索与复用',
  '打通数据孤岛，三个月内实现全集团知识资产统一检索与沉淀',
  '打通数据孤岛，三个月内实现全集团知识资产统一检索与共享',
];

async function makeProject(id: string): Promise<StudioProject> {
  const slides: StudioSlide[] = TITLES.map((title, i) => ({
    id: `s-test-${i + 1}`,
    layoutId: 'cards-5',
    chapter: '核心方案',
    title,
    conclusion: '',
    status: 'done',
    sectionHtml: extractLayoutSection('azure-white', 'cards-5', { label: `0${i + 1} ${title}`, slotPrefix: `p0${i + 1}` }),
    cards: cardsFor(`第${i + 1}页`),
    budgetSec: 60,
  }));
  const project: StudioProject = {
    id,
    title: '测试方案',
    phase: 'ready',
    createdAt: '2026-11-14T08:00:00.000Z',
    updatedAt: '2026-11-14T08:00:00.000Z',
    deckVersion: 0,
    brief: { background: '', notes: '', files: [] },
    outline: {
      projectName: '测试方案',
      audience: '',
      positioning: '',
      coreBase: '',
      boundaries: [],
      styleId: 'azure-white',
      brandName: '',
      talkSec: 900,
      qaSec: 600,
      slides: [],
    },
    slides,
    messages: [],
    revisions: {},
  };
  await writeDeckHtmlFromProject(project);
  return project;
}

// What the canvas sends back: DOM serialization never reproduces the stored string byte for byte
function asSerializedByCanvas(sectionHtml: string): string {
  return sectionHtml.replace(/<section\b/, '<section data-canvas-roundtrip=""');
}

test('runPool takes no new work after a failure and rejects only once started items finish', async () => {
  const started: number[] = [];
  const finished: number[] = [];
  await assert.rejects(
    runPool([1, 2, 3, 4, 5], 2, async (n) => {
      started.push(n);
      await new Promise((r) => setTimeout(r, n === 1 ? 5 : 30));
      if (n === 1) throw new Error('boom');
      finished.push(n);
    }),
    /boom/,
  );
  assert.deepEqual(started, [1, 2]);
  assert.deepEqual(finished, [2]);
});

test('writeDeckHtmlFromProject stamps each section with its slide id', async () => {
  const project = await makeProject('a1b2c3d4e5f7');
  for (const s of project.slides) {
    assert.equal(getTagAttr(s.sectionHtml, 'section', SLIDE_ID_ATTR), s.id);
  }
});

test('outline reorder persists generated slides by id, leaves pending specs out and keeps their cards', async () => {
  const project = await makeProject('ce95ac253be1');
  const svc = new StudioService();
  svc.project = project;
  const specs = project.slides.map(({ id, title, budgetSec, layoutId, chapter, conclusion }) => ({
    id, title, budgetSec: budgetSec ?? 60, layoutId, chapter, conclusion,
    pointsMarkdown: '', visualBrief: '', speakerIntent: '',
  }));
  project.outline!.slides = specs;
  const [a, b, c] = specs;
  const pending = { ...b, id: 'pending' };
  const version = project.deckVersion;
  await svc.saveOutline({ ...project.outline!, slides: [c, pending, a, b] }, project.id);
  const saved = (await loadStudioProject(project.id))!;
  assert.deepEqual(saved.outline?.slides.map((s) => s.id), [c.id, pending.id, a.id, b.id]);
  assert.deepEqual(saved.slides.map((s) => s.id), [c.id, a.id, b.id]);
  assert.deepEqual(saved.slides.map((s) => s.cards?.guidance.headline), ['第3页', '第1页', '第2页']);
  assert.equal(saved.deckVersion, version + 1);
  await svc.saveOutline({ ...saved.outline!, slides: [pending, c, a, b] }, project.id);
  assert.equal(project.deckVersion, saved.deckVersion);
});

test('rail reorder and duplicate keep each slide its own cards even with long, similar titles', async () => {
  const project = await makeProject('a1b2c3d4e5f8');
  const svc = new StudioService();
  svc.project = project;
  const [a, b, c] = project.slides.map((s) => asSerializedByCanvas(s.sectionHtml));

  // Move slide 3 to the front, then duplicate the original slide 1 right after itself
  await svc.applyRailMutation([c, a, a, b], { op: 'reorder' });

  const next = svc.project!.slides;
  assert.deepEqual(
    next.map((s) => s.cards?.guidance.headline),
    ['第3页', '第1页', '第1页', '第2页'],
  );
  assert.equal(next[0].id, 's-test-3');
  assert.equal(next[1].id, 's-test-1');
  assert.notEqual(next[2].id, 's-test-1'); // the duplicate gets a fresh id
  assert.equal(next[3].id, 's-test-2');
  assert.equal(getTagAttr(next[2].sectionHtml, 'section', SLIDE_ID_ATTR), next[2].id);
});

test('a rail edit hands the canvas the saved sections instead of asking for a reload', async () => {
  const project = await makeProject('a1b2c3d4e5fd');
  const svc = new StudioService();
  svc.project = project;
  const events: { studioId: string; sections?: string[] }[] = [];
  svc.on('rail-reconciled', (p: { studioId: string; sections?: string[] }) => events.push(p));
  const [a, b, c] = project.slides.map((s) => asSerializedByCanvas(s.sectionHtml));

  await svc.applyRailMutation([b, a, c], { op: 'reorder' });

  assert.equal(events.length, 1);
  const sections = events[0].sections!;
  assert.equal(sections.length, 3);
  assert.deepEqual(
    sections.map((h) => getTagAttr(h, 'section', SLIDE_ID_ATTR)),
    ['s-test-2', 's-test-1', 's-test-3'],
  );
  assert.deepEqual(sections, svc.project!.slides.map((s) => s.sectionHtml));
});

test('canvas edits are refused while a task is running', async () => {
  const project = await makeProject('a1b2c3d4e5f9');
  const svc = new StudioService();
  svc.project = project;
  const notices: string[] = [];
  svc.on('notice', (n: { text: string }) => notices.push(n.text));
  (svc as unknown as { running: boolean }).running = true;

  const before = project.slides.map((s) => s.id);
  await svc.applyRailMutation([project.slides[2].sectionHtml], { op: 'remove' });
  await svc.updateSectionHtml(0, '<section data-layout="cards-5">改过</section>');
  const saved = await svc.updateSlideCards(0, cardsFor('改过'));

  assert.deepEqual(svc.project!.slides.map((s) => s.id), before);
  assert.notEqual(svc.project!.slides[0].sectionHtml, '<section data-layout="cards-5">改过</section>');
  assert.equal(saved, false);
  assert.equal(svc.project!.slides[0].cards?.guidance.headline, '第1页');
  assert.equal(notices.length, 3);
});

test('replaceInTextNodes renames text only, never markup or styles', () => {
  const html =
    '<section class="华宇-hero" data-label="01 华宇"><style>.华宇{color:red}</style><h1 title="华宇">华宇 &amp; 合作伙伴</h1><p>华宇数智</p></section>';
  const out = replaceInTextNodes(html, '华宇', '云峰');
  assert.equal(
    out,
    '<section class="华宇-hero" data-label="01 华宇"><style>.华宇{color:red}</style><h1 title="华宇">云峰 &amp; 合作伙伴</h1><p>云峰数智</p></section>',
  );
  assert.equal(replaceInTextNodes('<p>A&amp;B Ltd</p>', 'A&B', 'C&D'), '<p>C&amp;D Ltd</p>');
});

test('sanitizeSectionHtml strips scripts, embeds, handlers and javascript: URLs', () => {
  const dirty =
    '<section data-layout="cards-5"><script>alert(1)</script><iframe src="https://x"></iframe>' +
    '<img src="a.jpg" onerror="alert(2)"><a href="javascript:alert(3)">x</a><a href=\'javascript:void(0)\'>y</a>' +
    '<svg><a xlink:href="javascript:alert(4)"><text>t</text></a></svg><p onclick=go()>ok</p></section>';
  const clean = sanitizeSectionHtml(dirty);
  assert.doesNotMatch(clean, /<script|<iframe|onerror|onclick|javascript:/i);
  assert.match(clean, /<img src="a.jpg">/);
  assert.match(clean, /<p>ok<\/p>/);
});

test('sanitizeSectionHtml preserves every template layout semantically and is idempotent', () => {
  for (const cat of listStyleCatalogs()) {
    for (const layout of cat.layouts) {
      const sec = extractLayoutSection(cat.id, layout.id, { label: '01 x', slotPrefix: 'p01' });
      const canonical = serialize(parseFragment(sec));
      const clean = sanitizeSectionHtml(sec);
      assert.equal(clean, canonical, `${cat.id}/${layout.id}`);
      assert.equal(sanitizeSectionHtml(clean), clean, `${cat.id}/${layout.id} idempotent`);
    }
  }
});

test('renaming the brand skips a one-character old name and touches only text', async () => {
  const project = await makeProject('a1b2c3d4e5fa');
  project.outline!.brandName = 'AI';
  project.slides[0].sectionHtml = project.slides[0].sectionHtml.replace(
    '</section>',
    '<p class="AI-mark">AI 平台 · AI</p></section>',
  );
  const svc = new StudioService();
  svc.project = project;
  await svc.applyTweaks({ brandName: 'Nova' });
  assert.match(svc.project!.slides[0].sectionHtml, /<p class="AI-mark">Nova 平台 · Nova<\/p>/);

  svc.project!.outline!.brandName = '云';
  svc.project!.slides[0].sectionHtml = svc.project!.slides[0].sectionHtml.replace('</section>', '<p>云计算</p></section>');
  const notices: string[] = [];
  svc.on('notice', (n: { text: string }) => notices.push(n.text));
  await svc.applyTweaks({ brandName: '峰' });
  assert.match(svc.project!.slides[0].sectionHtml, /<p>云计算<\/p>/);
  assert.ok(notices.some((t) => t.includes('只有一个字')));
});

test('hand-edited Prep cards are found by Studio slide id after a reorder', () => {
  const prepSlide = (n: number, edited: boolean): DeckSlide => ({
    index: n,
    hidden: false,
    title: `P${n}`,
    text: '',
    notes: '',
    status: 'done',
    edited,
  });
  const prevDeck = {
    slides: [prepSlide(1, false), prepSlide(2, true)],
    studio: { studioId: 'x', htmlPath: '', syncedAt: '', slideIds: ['s-a', 's-b'] },
  } as Deck;
  const find = prepSlideFinder(prevDeck);
  // s-b moved to the front in Studio
  assert.equal(find('s-b', 0)?.edited, true);
  assert.equal(find('s-a', 1)?.edited, false);
  assert.equal(find('s-new', 2), undefined);

  // Decks synced before ids were recorded still match by slide number
  const legacy = prepSlideFinder({ ...prevDeck, studio: { studioId: 'x', htmlPath: '', syncedAt: '' } } as Deck);
  assert.equal(legacy('s-b', 0)?.title, 'P1');
});

test('a stopped regeneration restores unfinished slides and leaves the generating phase', async () => {
  const project = await makeProject('a1b2c3d4e5fb');
  const previous = new Map(project.slides.map((s) => [s.id, s] as const));
  project.phase = 'generating';
  project.slides = project.slides.map((s, i) => ({
    ...s,
    sectionHtml: '<section data-layout="cards-5">模板</section>',
    status: i === 0 ? 'done' : 'generating',
  }));
  const svc = new StudioService();
  svc.project = project;
  await (
    svc as unknown as {
      settleInterruptedGeneration(p: StudioProject, prev: Map<string, StudioSlide>, total: number, aborted: boolean): Promise<void>;
    }
  ).settleInterruptedGeneration(project, previous, 3, true);

  assert.equal(project.phase, 'ready');
  assert.match(project.slides[0].sectionHtml, /模板/);
  assert.equal(project.slides[1].cards?.guidance.headline, '第2页');
  assert.doesNotMatch(project.slides[1].sectionHtml, /模板/);
  assert.match(project.messages.at(-1)!.text, /完成 1 \/ 3 页，2 页保留了原来的内容/);
});

test('a project saved mid-generation loads as no longer generating', async () => {
  const project = await makeProject('a1b2c3d4e5fc');
  project.phase = 'generating';
  project.slides[1].status = 'generating';
  await writeFile(path.join(studioProjectDir(project.id), 'project.json'), JSON.stringify(project));
  const loaded = await loadStudioProject(project.id);
  assert.equal(loaded?.phase, 'ready');
  assert.equal(loaded?.slides[1].status, 'error');
});

test('carryStudioTiming moves locked budgets and learned pacing with reordered slide ids', () => {
  const prepSlide = (n: number): DeckSlide => ({
    index: n,
    hidden: false,
    title: `P${n}`,
    text: '',
    notes: '',
    status: 'done',
  });
  const prevDeck: Deck = {
    id: 'deck-test-1',
    name: '测试方案.pdf',
    sourcePath: '/tmp/slides.pdf',
    model: 'test',
    updatedAt: '2026-11-22T00:00:00.000Z',
    slides: [prepSlide(1), prepSlide(2)],
    timing: {
      talkSec: 180,
      qaSec: 60,
      reserveSec: 0,
      slides: {
        1: { budgetSec: 90, locked: true },
        2: { budgetSec: 90, locked: false },
      },
      learned: { at: 1000, secs: { 1: 85, 2: 45 } },
    },
    studio: { studioId: 'x', htmlPath: '', syncedAt: '', slideIds: ['s-a', 's-b'] },
  };

  // Swap s-a and s-b in Studio: s-b is now index 1, s-a is now index 2
  const carried = carryStudioTiming(prevDeck, [{ id: 's-b' }, { id: 's-a' }]);
  assert.ok(carried);
  assert.deepEqual(carried.slides[2], { budgetSec: 90, locked: true });
  assert.deepEqual(carried.slides[1], { budgetSec: 90, locked: false });
  assert.equal(carried.learned?.secs[2], 85);
  assert.equal(carried.learned?.secs[1], 45);
});

test('editing canvas text marks cardsStale while style-only edits do not, and dismiss/rewrite clears it', async () => {
  const project = await makeProject('b1c2d3e4f501');
  const svc = new StudioService({
    cardsRewriter: async (params) => ({
      guidance: {
        headline: `重写-${params.action}`,
        flow: ['对齐画布'],
        keyFacts: ['99.9%'],
        transition: '进入下一页',
      },
      verbatim: { script: `已按 ${params.action} 重写，/ 强调 **99.9%**` },
    }),
  });
  svc.project = project;

  // Attribute-only change (no visible text change) keeps cards fresh
  const styleOnly = project.slides[0].sectionHtml.replace('<section ', '<section data-tone="alt" ');
  await svc.updateSectionHtml(0, styleOnly, '样式微调');
  assert.equal(svc.project!.slides[0].cardsStale, false);

  // Visible text change flags cardsStale = true
  const textEdited = svc.project!.slides[0].sectionHtml.replace('</section>', '<p>新增量化指标 99.9%</p></section>');
  await svc.updateSectionHtml(0, textEdited, '画布内联改字');
  assert.equal(svc.project!.slides[0].cardsStale, true);

  // Dismiss clears stale and aligns hash
  await svc.dismissSlideCardsStale(0);
  assert.equal(svc.project!.slides[0].cardsStale, false);
  assert.equal(svc.project!.slides[0].cardsHtmlHash, slideTextHash(svc.project!.slides[0].sectionHtml));

  // Another text edit triggers stale again, then AI rewrite aligns and clears stale
  const textEdited2 = svc.project!.slides[0].sectionHtml.replace('99.9%', '99.95%');
  await svc.updateSectionHtml(0, textEdited2, '画布内联改字');
  assert.equal(svc.project!.slides[0].cardsStale, true);

  const ok = await svc.rewriteSlideCards(0, 'align');
  assert.equal(ok, true);
  assert.equal(svc.project!.slides[0].cardsStale, false);
  assert.equal(svc.project!.slides[0].cards?.guidance.headline, '重写-align');
  assert.equal(svc.project!.slides[0].cardsHtmlHash, slideTextHash(svc.project!.slides[0].sectionHtml));
});

test('rebalanceTalkTiming redistributes budgets and rewrites only non-hand-edited off-target slides', async () => {
  const project = await makeProject('b1c2d3e4f502');
  project.outline!.slides = project.slides.map((s) => ({
    id: s.id,
    chapter: s.chapter,
    title: s.title,
    layoutId: s.layoutId,
    conclusion: s.conclusion,
    pointsMarkdown: '',
    visualBrief: '',
    speakerIntent: '',
    budgetSec: s.budgetSec,
  }));
  // Mark slide 0 as hand-edited so rebalance protects it
  project.slides[0].cardsEdited = true;
  const rewritten: number[] = [];
  const svc = new StudioService({
    cardsRewriter: async (params) => {
      rewritten.push(params.slideIndex);
      return cardsFor(`重配-${params.slideIndex + 1}`);
    },
  });
  svc.project = project;

  await svc.rebalanceTalkTiming(300, true);
  assert.equal(svc.project!.outline!.talkSec, 300);
  assert.equal(rewritten.includes(0), false); // hand-edited slide protected
  assert.deepEqual(rewritten.sort(), [1, 2]);
  assert.equal(svc.project!.slides[0].cards?.guidance.headline, '第1页');
  assert.equal(svc.project!.slides[1].cards?.guidance.headline, '重配-2');

  // 1-minute (60s) talks are preserved without clamping up to 2 or 5 minutes
  await svc.rebalanceTalkTiming(60, false);
  assert.equal(svc.project!.outline!.talkSec, 60);
  await svc.applyTweaks({ talkSec: 60 });
  assert.equal(svc.project!.outline!.talkSec, 60);
});

test('syncToPrep skips PDF re-export when only cards/budget changed and applyPrepWriteback keeps both sides conflict-free', async () => {
  const project = await makeProject('b1c2d3e4f503');
  let pdfExports = 0;
  const svc = new StudioService({
    pdfExporter: async (_studioId, outPath) => {
      pdfExports += 1;
      await writeFile(outPath, `%PDF-1.4 mock-${pdfExports}`);
    },
  });
  svc.project = project;

  // Initial sync exports PDF
  const deckId = await svc.syncToPrep(true);
  assert.ok(deckId);
  assert.equal(pdfExports, 1);

  // Edit script and budget in Studio only -> second sync reuses existing PDF!
  await svc.updateSlideCards(0, cardsFor('创作坊精修稿'));
  await svc.updateSlideBudget(0, 95);
  const deckId2 = await svc.syncToPrep(true);
  assert.equal(deckId2, deckId);
  assert.equal(pdfExports, 1); // zero redundant Chromium PDF exports!

  const syncedDeck = await loadDeck(deckId!);
  assert.equal(syncedDeck?.slides[0].cards?.guidance.headline, '创作坊精修稿');
  assert.equal(syncedDeck?.timing?.slides[1]?.budgetSec, 95);

  // Simulate Prep silent writeback of a hand-edited card & rehearsal-calibrated budget
  const prepCard = cardsFor('备战台手改稿');
  const wrote = await svc.applyPrepWriteback(project.id, {
    slideId: project.slides[1].id,
    cards: prepCard,
    cardsEdited: true,
    budgetsBySlideId: { [project.slides[1].id]: 110 },
    talkSec: 720,
  });
  assert.equal(wrote, true);
  assert.equal(svc.project!.slides[1].cards?.guidance.headline, '备战台手改稿');
  assert.equal(svc.project!.slides[1].cardsEdited, true);
  assert.equal(svc.project!.slides[1].budgetSec, 110);
  assert.equal(svc.project!.outline!.talkSec, 720);

  // Because Studio already absorbed Prep's edit, previewSyncToPrep reports zero conflicts!
  const preview = await svc.previewSyncToPrep();
  assert.equal(preview.protectedSlides.length, 0);

  // Mutating slide HTML DOES trigger PDF re-export on next sync
  await svc.updateSectionHtml(0, svc.project!.slides[0].sectionHtml.replace('</section>', '<p>改画面</p></section>'));
  await svc.syncToPrep(true);
  assert.equal(pdfExports, 2);
});

test('Step 1C: readPptxForStudio & importPptxForRedesign extract slides, notes, and embedded images', async () => {
  // Build a real 2-slide PPTX with text, speaker notes, and a >3KB raster PNG image
  const bigPngBytes = Buffer.concat([
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    ),
    // Append a valid PNG tEXt padding chunk? Even simpler: generate a valid 4KB PNG with zlib or use png dataUrl padded via raw RGB pixel data?
    // Actually JSZip stores whatever PNG bytes pptxgenjs embeds, and readPptxForStudio checks byte length >= 3072.
    Buffer.alloc(3600, 0),
  ]);
  const bigPngDataUrl = `data:image/png;base64,${bigPngBytes.toString('base64')}`;

  const pptxPath = path.join(tmpRoot, '旧版汇报方案.pptx');
  await writeDeckPptxFile(
    {
      patches: [],
      notes: {},
      warnings: [],
      slides: [
        {
          slideId: 'p1',
          label: '封面',
          bg: 'FFFFFF',
          items: [
            {
              t: 'text',
              x: 80,
              y: 120,
              w: 1200,
              h: 90,
              align: 'left',
              paras: [
                {
                  L: 60,
                  runs: [
                    {
                      text: 'AI 知识库建设汇报',
                      font: 'Noto Sans SC',
                      size: 48,
                      weight: 700,
                      color: '0F172A',
                    },
                  ],
                },
              ],
            },
            {
              t: 'text',
              x: 80,
              y: 260,
              w: 1200,
              h: 60,
              align: 'left',
              paras: [
                {
                  L: 34,
                  runs: [
                    {
                      text: '降低知识检索耗时 60%，打通业务闭环',
                      font: 'Noto Sans SC',
                      size: 24,
                      weight: 400,
                      color: '334155',
                    },
                  ],
                },
              ],
            },
          ],
        },
        {
          slideId: 'p2',
          label: '架构',
          bg: 'FFFFFF',
          items: [
            {
              t: 'text',
              x: 80,
              y: 80,
              w: 1200,
              h: 70,
              align: 'left',
              paras: [
                {
                  L: 44,
                  runs: [
                    {
                      text: '核心架构与落地路线',
                      font: 'Noto Sans SC',
                      size: 36,
                      weight: 700,
                      color: '0F172A',
                    },
                  ],
                },
              ],
            },
            {
              t: 'pic',
              x: 100,
              y: 220,
              w: 600,
              h: 360,
              url: bigPngDataUrl,
            },
          ],
        },
      ],
    },
    new Map(),
    pptxPath,
    {
      title: '旧版汇报方案',
      slidesMeta: [
        {
          id: 'p1',
          cards: {
            guidance: { headline: '开场要点', flow: ['强调客户业务痛点'], keyFacts: [], transition: '' },
            verbatim: { script: '开场先强调客户业务痛点' },
          },
        },
        {
          id: 'p2',
          cards: {
            guidance: { headline: '架构说明', flow: ['三阶段排期'], keyFacts: [], transition: '' },
            verbatim: { script: '展示总体架构图并说明三阶段排期' },
          },
        },
      ],
    },
  );

  const extracted = await readPptxForStudio(pptxPath);
  assert.equal(extracted.slides.length, 2);
  assert.match(extracted.slides[0].text + extracted.slides[0].title, /AI 知识库建设汇报/);
  assert.match(extracted.slides[0].notes, /开场先强调客户业务痛点/);
  assert.equal(extracted.media.length, 1);
  assert.equal(extracted.media[0].ext, 'png');
  assert.deepEqual(extracted.media[0].slideNumbers, [2]);

  const svc = new StudioService();
  const res = await svc.importPptxForRedesign(pptxPath, {
    styleId: 'teal-paper',
    playbookId: 'user-manual',
    autoRunAgent: false,
  });
  assert.ok(res?.projectId);
  const project = svc.project!;
  assert.equal(project.phase, 'outline');
  assert.equal(project.outline?.styleId, 'teal-paper');
  const savedOutline = (await loadStudioProject(project.id))?.outline;
  assert.equal(savedOutline?.playbookId, 'user-manual');
  assert.equal(savedOutline?.playbookPinned, true);
  assert.equal(savedOutline?.deliveryMode, 'training');
  assert.equal(project.outline?.slides.length, 2);
  assert.equal(project.outline?.slides[0].layoutId, 'cover');
  assert.equal(project.outline?.slides[1].layoutId, 'closing');
  assert.match(project.outline?.slides[0].speakerIntent ?? '', /开场先强调客户业务痛点/);
  assert.match(project.outline?.slides[1].visualBrief ?? '', /原PPT-P02-图1\.png/);
  assert.equal(project.brief.files.length, 1);
  assert.match(project.brief.files[0].text, /AI 知识库建设汇报/);
  assert.equal(project.uploadedImages?.length, 1);
  const savedImgPath = path.join(studioAssetsDir(project.id), path.basename(project.uploadedImages![0].assetRelPath));
  assert.equal(existsSync(savedImgPath), true);

  // Omitted playbookId keeps playbookPinned unset; invalid playbookId is rejected before creating a project
  const defaultRes = await svc.importPptxForRedesign(pptxPath, {
    styleId: 'teal-paper',
    autoRunAgent: false,
  });
  assert.ok(defaultRes?.projectId);
  const defaultSaved = await loadStudioProject(defaultRes!.projectId);
  assert.equal(defaultSaved?.outline?.playbookPinned, undefined);
  assert.equal(defaultSaved?.outline?.playbookId, undefined);

  assert.throws(() => svc.validatePlaybookSelection('missing-custom-pb'), /重新选择/);
  await assert.rejects(
    svc.importPptxForRedesign(pptxPath, { playbookId: 'missing-custom-pb', autoRunAgent: false }),
    /重新选择/,
  );
});

test('removeUploadedImage and saveOutline prune stale slide.screenshot bindings while keeping valid ones', async () => {
  const svc = new StudioService();
  await svc.createProject('截图绑定清理测试', 'cobalt-white');
  const project = svc.project!;
  const imgA = 'assets/user-a.png';
  const imgB = 'assets/user-b.png';
  const imgLogo = 'assets/user-logo.png';
  project.uploadedImages = [
    { id: 'img-a', name: 'A.png', assetRelPath: imgA, width: 1280, height: 720 },
    { id: 'img-b', name: 'B.png', assetRelPath: imgB, width: 1280, height: 720 },
    { id: 'img-logo', name: 'logo.png', assetRelPath: imgLogo, isLogo: true, width: 200, height: 200 },
  ];
  project.outline = {
    projectName: '截图绑定清理测试',
    playbookId: 'user-manual',
    playbookPinned: true,
    deliveryMode: 'training',
    audience: '',
    positioning: '',
    coreBase: '',
    boundaries: [],
    styleId: 'cobalt-white',
    brandName: 'Auro',
    talkSec: 300,
    qaSec: 0,
    slides: [
      {
        id: 's-1',
        chapter: '配置',
        title: '第一步',
        layoutId: 'auto',
        archetype: 'ui-walkthrough',
        conclusion: '',
        pointsMarkdown: '1. 点击【确定】',
        visualBrief: `主图 ${imgA}`,
        screenshot: { asset: imgA, regions: [{ label: '确定', box: [0.2, 0.3, 0.1, 0.05] }] },
        speakerIntent: '',
        budgetSec: 60,
      },
      {
        id: 's-2',
        chapter: '配置',
        title: '第二步',
        layoutId: 'auto',
        archetype: 'ui-walkthrough',
        conclusion: '',
        pointsMarkdown: '1. 点击【保存】',
        visualBrief: `主图 ${imgB}`,
        screenshot: { asset: imgB, regions: [{ label: '保存', box: [0.6, 0.7, 0.1, 0.05] }] },
        speakerIntent: '',
        budgetSec: 60,
      },
    ],
  };

  // 1. Removing img-a clears slide 1's screenshot while preserving slide 2's screenshot
  await svc.removeUploadedImage('img-a');
  assert.equal(project.outline.slides[0].screenshot, undefined);
  assert.deepEqual(project.outline.slides[1].screenshot, {
    asset: imgB,
    regions: [{ label: '保存', box: [0.6, 0.7, 0.1, 0.05] }],
  });

  // 2. saveOutline preserves valid screenshot when only title changes
  const titleOnlyOutline = JSON.parse(JSON.stringify(project.outline)) as NonNullable<StudioProject['outline']>;
  titleOnlyOutline.slides[1].title = '第二步（改标题）';
  await svc.saveOutline(titleOnlyOutline, project.id);
  assert.deepEqual(project.outline.slides[1].screenshot?.asset, imgB);

  // 3. saveOutline strips screenshot referencing logo or missing asset, or when visualBrief moves off the bound asset
  const editedOutline = JSON.parse(JSON.stringify(project.outline)) as NonNullable<StudioProject['outline']>;
  editedOutline.slides[0].screenshot = { asset: imgLogo, regions: [{ label: 'Logo', box: [0.1, 0.1, 0.1, 0.1] }] };
  editedOutline.slides[1].visualBrief = '改用文字流程示意，不再引用原截图';
  await svc.saveOutline(editedOutline, project.id);
  assert.equal(project.outline.slides[0].screenshot, undefined, 'logo asset screenshot must be pruned');
  assert.equal(project.outline.slides[1].screenshot, undefined, 'screenshot must be pruned when visualBrief drops asset');
});

test('startFromHub and sendChat pin all 4 new built-in playbooks with expected default deliveryMode', async () => {
  const noopAgent = async () => ({
    id: 'm-noop',
    role: 'assistant' as const,
    createdAt: new Date().toISOString(),
    text: '已收到',
  });
  const cases: Array<{
    playbookId: 'work-review' | 'industry-research' | 'keynote-speech' | 'tech-review';
    expectedDeliveryMode: 'live-talk' | 'handout';
  }> = [
    { playbookId: 'work-review', expectedDeliveryMode: 'live-talk' },
    { playbookId: 'industry-research', expectedDeliveryMode: 'handout' },
    { playbookId: 'keynote-speech', expectedDeliveryMode: 'live-talk' },
    { playbookId: 'tech-review', expectedDeliveryMode: 'live-talk' },
  ];

  // 1. startFromHub pins each new built-in playbook and persists expected deliveryMode
  for (const tc of cases) {
    const svc = new StudioService({ agentRunner: noopAgent });
    const started = await svc.startFromHub({
      prompt: `按 ${tc.playbookId} 准备文稿`,
      styleId: 'cobalt-white',
      playbookId: tc.playbookId,
      attachments: [],
    });
    assert.ok(started?.projectId);
    await svc.waitForIdle();
    const saved = await loadStudioProject(started!.projectId);
    assert.equal(saved?.outline?.playbookId, tc.playbookId);
    assert.equal(saved?.outline?.playbookPinned, true);
    assert.equal(saved?.outline?.deliveryMode, tc.expectedDeliveryMode);
  }

  // 2. sendChat switches pinned playbook across all 4 new built-ins and updates deliveryMode accordingly
  const chatSvc = new StudioService({ agentRunner: noopAgent });
  await chatSvc.createProject('新体裁切换测试', 'cobalt-white');
  for (const tc of cases) {
    await chatSvc.sendChat({ prompt: `切换到 ${tc.playbookId}`, playbookId: tc.playbookId });
    const saved = await loadStudioProject(chatSvc.project!.id);
    assert.equal(saved?.outline?.playbookId, tc.playbookId);
    assert.equal(saved?.outline?.playbookPinned, true);
    assert.equal(saved?.outline?.deliveryMode, tc.expectedDeliveryMode);
  }
});

test('Step 1C: undoSlide and redoSlide step through revisions and clear redo on new edits', async () => {
  const svc = new StudioService();
  await svc.createProject('撤销重做测试', 'azure-white');
  const project = svc.project!;
  const v0 = '<section data-layout="auto" data-label="原稿"><h1>原稿标题</h1><p>正文A</p></section>';
  const v1 = '<section data-layout="auto" data-label="原稿"><h1 style="font-size:50px">原稿标题</h1><p>正文A</p></section>';
  const v2 = '<section data-layout="auto" data-label="原稿"><h1 style="font-size:50px">原稿标题</h1></section>';
  const v3 = '<section data-layout="auto" data-label="原稿"><h1 style="font-size:46px">原稿标题</h1><p>正文A</p></section>';

  project.slides = [
    {
      id: 's-undo',
      layoutId: 'auto',
      chapter: '一',
      title: '原稿',
      conclusion: '',
      status: 'done',
      sectionHtml: v0,
      budgetSec: 60,
    },
  ];
  await writeDeckHtmlFromProject(project);

  const updates: string[] = [];
  svc.on('section-updated', (p: { sectionHtml: string }) => updates.push(p.sectionHtml));

  await svc.updateSectionHtml(0, v1, '调大字号');
  await svc.updateSectionHtml(0, v2, '删除画布元素');
  assert.equal(project.slides[0].sectionHtml.includes('正文A'), false);
  assert.equal(project.revisions['s-undo']?.length, 2);

  // Undo twice: v2 -> v1 -> v0
  assert.equal(await svc.undoSlide(0), true);
  assert.equal(project.slides[0].sectionHtml.includes('font-size:50px'), true);
  assert.equal(project.slides[0].sectionHtml.includes('正文A'), true);

  assert.equal(await svc.undoSlide(0), true);
  assert.equal(project.slides[0].sectionHtml.includes('font-size:50px'), false);
  assert.equal(await svc.undoSlide(0), false); // stack empty

  // Redo once: v0 -> v1
  assert.equal(await svc.redoSlide(0), true);
  assert.equal(project.slides[0].sectionHtml.includes('font-size:50px'), true);
  assert.equal(updates.length, 3);

  // Making a fresh edit clears redo stack
  await svc.updateSectionHtml(0, v3, '调小字号');
  assert.equal(await svc.redoSlide(0), false);
});

test('P0-2: saveOutline and updateSlideCards ignore writes when expectedProjectId does not match or project is deleted', async () => {
  const svc = new StudioService();
  const projectA = await svc.createProject('项目A', 'azure-white');
  const projectB = await svc.createProject('项目B', 'azure-white');
  assert.equal(svc.project?.id, projectB.id);
  const initialOutlineB = svc.project?.outline
    ? JSON.parse(JSON.stringify(svc.project.outline))
    : undefined;

  // Stale unmount outline flush from projectA must NOT overwrite projectB
  await svc.saveOutline(
    {
      projectName: '旧项目A的大纲',
      audience: '评审专家',
      positioning: '旧定位',
      coreBase: '',
      boundaries: [],
      styleId: 'azure-white',
      brandName: '',
      talkSec: 900,
      qaSec: 300,
      slides: [],
    },
    projectA.id,
  );
  assert.equal(svc.project?.id, projectB.id);
  assert.equal(svc.project?.title, '项目B');
  assert.deepEqual(svc.project?.outline, initialOutlineB);

  // Stale card flush from projectA must NOT overwrite projectB slides
  projectB.slides = [
    {
      id: 's-b-1',
      layoutId: 'auto',
      chapter: '一',
      title: 'B页',
      conclusion: '',
      status: 'done',
      sectionHtml: '<section><h1>B页</h1></section>',
      budgetSec: 60,
      cards: {
        guidance: { headline: 'B原结论', flow: [], keyFacts: [], transition: '' },
        verbatim: { script: 'B原讲稿' },
      },
    },
  ];
  const staleCardOk = await svc.updateSlideCards(
    0,
    {
      guidance: { headline: 'A脏数据', flow: [], keyFacts: [], transition: '' },
      verbatim: { script: 'A脏讲稿' },
    },
    projectA.id,
  );
  assert.equal(staleCardOk, false);
  assert.equal(svc.project?.slides[0].cards?.verbatim.script, 'B原讲稿');

  // Deleting projectB leaves no active project; stale flush with projectB.id must NOT resurrect a ghost project
  await svc.deleteProject(projectB.id);
  const projectCountBefore = (await svc.state()).projects.length;
  await svc.saveOutline(
    {
      projectName: '幽灵项目',
      audience: '',
      positioning: '',
      coreBase: '',
      boundaries: [],
      styleId: 'azure-white',
      brandName: '',
      talkSec: 600,
      qaSec: 300,
      slides: [],
    },
    projectB.id,
  );
  assert.equal((await svc.state()).projects.length, projectCountBefore);
});

test('decoupled slide generation omits scripts while whole-deck script prompts carry narrative & neighbor anchors', () => {
  // 1. Slide HTML generation schema must not include guidance or script
  assert.deepEqual(Object.keys(SLIDE_HTML_SCHEMA.properties), ['sectionHtml']);

  // 2. Single-shot for <=18 slides, balanced sliding windows for >18 slides
  assert.deepEqual(chunkScriptSlideTargets([0, 1, 2, 3, 4], 18, 9), [[0, 1, 2, 3, 4]]);
  const chunks20 = chunkScriptSlideTargets(
    Array.from({ length: 20 }, (_, i) => i),
    18,
    9,
  );
  assert.equal(chunks20.length, 2);
  assert.equal(chunks20[0].length, 9);
  assert.equal(chunks20[1].length, 11);

  const outline = {
    projectName: '智能答疑平台方案',
    brandName: '拾页书社',
    audience: '示范学校技术部与教学主任',
    positioning: '校园活动记录与课程笔记助手',
    coreBase: '本地私有化大模型',
    boundaries: ['仅辅助草拟，最终由教师签名确认'],
    styleId: 'azure-white' as const,
    talkSec: 600,
    qaSec: 300,
    slides: [
      { id: 's1', chapter: '开篇', title: '课堂效率困局', layoutId: 'cover', conclusion: '教师每天花 3 小时写笔记', pointsMarkdown: '', visualBrief: '', speakerIntent: '强调课堂真实压力', budgetSec: 40 },
      { id: 's2', chapter: '方案', title: '三层分阶段架构', layoutId: 'auto', conclusion: '不改 LMS 源码直接落地', pointsMarkdown: '', visualBrief: '', speakerIntent: '说明安全审计口径', budgetSec: 70 },
      { id: 's3', chapter: '成效', title: '标杆学校实测数据', layoutId: 'auto', conclusion: '单份笔记耗时从 6 分钟降到 40 秒', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 60 },
    ],
  };
  const slides: StudioSlide[] = outline.slides.map((o) => ({
    id: o.id,
    layoutId: o.layoutId,
    chapter: o.chapter,
    title: o.title,
    conclusion: o.conclusion,
    status: 'done',
    sectionHtml: `<section><h1>${o.title}</h1><p>${o.conclusion}</p></section>`,
    budgetSec: o.budgetSec,
  }));

  const existingScriptsByIndex = new Map<number, string>([
    [1, '这套三层架构最关键的一点是分阶段。接下来我们看学校实测效果到底怎么样。'],
  ]);

  // 3. Static prefix is byte-identical across sliding-window chunks; hand-edited slide 1 acts as anchor for slides 0 and 2
  const batchA = buildDeckScriptsPromptParts({
    outline,
    slides,
    targetIndices: [0],
    brief: { background: '试点评审', notes: '', files: [] },
    existingScriptsByIndex,
    tone: 'natural',
    speakerNotes: '',
    speechRate: 240,
  });
  const batchB = buildDeckScriptsPromptParts({
    outline,
    slides,
    targetIndices: [2],
    brief: { background: '试点评审', notes: '', files: [] },
    existingScriptsByIndex,
    narrativeArc: '从教师写笔记痛点切入，以分阶段架构破局，最后用实测数据收口',
    prevWindowAnchors: [{ slideNumber: 2, title: '三层分阶段架构', script: existingScriptsByIndex.get(1)! }],
    tone: 'natural',
    speakerNotes: '',
    speechRate: 240,
  });
  assert.equal(batchA.staticPrefix, batchB.staticPrefix);
  assert.ok(batchA.dynamicSuffix.includes('下一页已定稿衔接点'));
  assert.ok(batchA.dynamicSuffix.includes('这套三层架构最关键的一点是分阶段'));
  assert.ok(batchB.dynamicSuffix.includes('已确立的全篇叙事主线'));
  assert.ok(batchB.dynamicSuffix.includes('紧接本批之前的已定稿口播原文'));
  assert.ok(batchB.dynamicSuffix.includes('接下来我们看学校实测效果到底怎么样'));
  // Slide 2 is already in prevWindowAnchors, so anchorHints must NOT duplicate it
  assert.ok(!batchB.dynamicSuffix.includes('上一页已定稿衔接点'));

  // Without prevWindowAnchors, a preserved preceding slide still injects 上一页已定稿衔接点
  const batchBNoWindow = buildDeckScriptsPromptParts({
    outline,
    slides,
    targetIndices: [2],
    brief: { background: '试点评审', notes: '', files: [] },
    existingScriptsByIndex,
    tone: 'natural',
    speakerNotes: '',
    speechRate: 240,
  });
  assert.ok(batchBNoWindow.dynamicSuffix.includes('上一页已定稿衔接点'));

  // 4. Single-slide rewrite includes both previous tail and next head
  const single = buildSlideCardsRewritePromptParts({
    outline,
    slideIndex: 1,
    totalSlides: 3,
    slideTitle: '三层分阶段架构',
    sectionHtml: slides[1].sectionHtml,
    prevSlideTitle: '课堂效率困局',
    prevSlideScriptTail: '那么怎么在不推倒旧系统的前提下把时间省出来？',
    nextSlideTitle: '标杆学校实测数据',
    nextSlideScriptHead: '看完架构，大家最关心的一定是真落到教室里跑得动吗。',
    budgetSec: 70,
    action: 'align',
    brief: { background: '', notes: '', files: [] },
    tone: 'natural',
    speakerNotes: '',
    speechRate: 240,
  });
  assert.ok(single.dynamicSuffix.includes('上一页口播收尾'));
  assert.ok(single.dynamicSuffix.includes('不推倒旧系统的前提下'));
  assert.ok(single.dynamicSuffix.includes('下一页口播开头'));
  assert.ok(single.dynamicSuffix.includes('真落到教室里跑得动吗'));
});

test('StudioService.generateDeckScripts generates missing/all scripts cohesively, protects hand-edited slides, and StudioSlideJobs accepts scriptless HTML slides', async () => {
  const project = await makeProject('b1c2d3e4f599');
  // Simulate decoupled fresh slide build: HTML is done, cards are undefined
  project.slides.forEach((s) => {
    s.cards = undefined;
    s.cardsEdited = false;
    s.cardsStale = false;
    s.status = 'done';
  });
  project.outline!.slides = project.slides.map((s) => ({
    id: s.id,
    chapter: s.chapter,
    title: s.title,
    layoutId: s.layoutId,
    conclusion: s.conclusion,
    pointsMarkdown: '',
    visualBrief: '',
    speakerIntent: '',
    budgetSec: s.budgetSec,
  }));

  // StudioSlideJobs must treat scriptless slides with valid sectionHtml as complete
  const jobs = new StudioSlideJobs(
    {
      host: { project } as never,
      userPrompt: '',
      mode: 'build-deck',
      signal: new AbortController().signal,
      onTurnUpdate: () => {},
    },
    async () => ({ callId: '1', name: 'generate_slides_batch', output: {} }),
  );
  jobs.job = {
    id: 'job-1',
    userPrompt: '',
    outlineHash: 'h',
    targetIds: project.slides.map((s) => s.id),
    pendingIds: [],
    phase: 'checking',
    mode: 'build-deck',
  };
  assert.deepEqual(jobs.incompletePages(), []);

  const calls: number[][] = [];
  const rewritePrevTails: Array<string | undefined> = [];
  const rewriteNextHeads: Array<string | undefined> = [];
  const svc = new StudioService({
    deckScriptsGenerator: async (params) => {
      calls.push([...params.targetIndices]);
      const cardsByIndex = new Map<number, SlideCards>();
      for (const idx of params.targetIndices) {
        cardsByIndex.set(idx, {
          guidance: {
            headline: `连贯结论-${idx + 1}`,
            flow: ['承上', '展开', '启下'],
            keyFacts: [],
            transition: `引出第 ${idx + 2} 页`,
          },
          verbatim: {
            script: `这是第 ${idx + 1} 页的连贯口播。接下来自然过渡到下一页。`,
            forSec: params.slides[idx].budgetSec,
            forChars: 120,
          },
        });
      }
      return { narrativeArc: '开篇破题→中段论证→结尾收束', cardsByIndex, remainingIndices: [] };
    },
    cardsRewriter: async (params) => {
      rewritePrevTails.push(params.prevSlideScriptTail);
      rewriteNextHeads.push(params.nextSlideScriptHead);
      return cardsFor(`单页精修-${params.slideIndex + 1}`);
    },
  });
  svc.project = project;

  // 1. Generate all missing scripts cohesively in one pass
  const firstRes = await svc.generateDeckScripts({ mode: 'missing', talkSec: 360 });
  assert.equal(firstRes.generated, 3);
  assert.equal(firstRes.skippedEdited, 0);
  assert.equal(firstRes.narrativeArc, '开篇破题→中段论证→结尾收束');
  assert.deepEqual(calls, [[0, 1, 2]]);
  assert.equal(svc.project.outline!.talkSec, 360);
  assert.equal(svc.project.slides[0].cards?.guidance.headline, '连贯结论-1');

  // 2. Hand-edit slide 1 and adjust slide 0's per-slide budget; regenerate with unchanged talkSec must preserve budget
  svc.project.slides[0].budgetSec = 95;
  svc.project.slides[1].cardsEdited = true;
  svc.project.slides[1].cards!.verbatim.script = '用户手改的第二页开头。用户手改的第二页收尾。';
  svc.project.slides[2].cardsStale = true;
  const secondRes = await svc.generateDeckScripts({ mode: 'all', preserveEdited: true, talkSec: 360 });
  assert.equal(secondRes.generated, 2);
  assert.equal(secondRes.skippedEdited, 1);
  assert.deepEqual(calls[1], [0, 2]);
  assert.equal(svc.project.slides[0].budgetSec, 95);
  assert.equal(svc.project.slides[1].cards?.verbatim.script, '用户手改的第二页开头。用户手改的第二页收尾。');
  assert.equal(svc.project.slides[2].cardsStale, false);

  // 3. Single-slide rewrite passes both prev tail and next head to cardsRewriter
  await svc.rewriteSlideCards(1, 'transition');
  assert.ok(rewritePrevTails[0]?.includes('这是第 1 页的连贯口播'));
  assert.ok(rewriteNextHeads[0]?.includes('这是第 3 页的连贯口播'));
});

test('speakerStylePrompt composes guided demo tone, custom styles, traits, banned words, and reference samples cleanly', () => {
  // 1. Built-in guided-demo tone includes few-shot contrast and default walkthrough traits
  const demoPrompt = speakerStylePrompt('demo', '');
  assert.ok(demoPrompt.includes('带看演示深聊风'));
  assert.ok(demoPrompt.includes('预判客户顾虑'));
  assert.ok(demoPrompt.includes('极端场景补刀'));
  assert.ok(demoPrompt.includes('语感标杆对照'));

  // 2. Custom speaking style overrides built-in tone and composes greeting, custom traits, banned words, and reference sample
  const customCfg = {
    activeCustomStyleId: 'custom-clinical-presales',
    audienceGreeting: '各位主任、各位领导',
    traits: ['anticipate_objections' as const, 'human_analogy' as const],
    bannedWords: ['赋能', '闭环'],
    referenceSample: '用一句话概括：一线只管判断，繁琐整理和核对交给系统来做。',
    customStyles: [
      {
        id: 'custom-clinical-presales',
        name: '一线带看售前风',
        description: '贴近一线工作流',
        instruction: '按真实业务动线娓娓道来，少用技术黑话。',
      },
    ],
  };
  assert.equal(activeSpeakingStyleName('natural', customCfg), '一线带看售前风');
  const customPrompt = speakerStylePrompt('natural', '喜欢说“咱们直接看效果”', customCfg);
  assert.ok(customPrompt.includes('一线带看售前风'));
  assert.ok(customPrompt.includes('按真实业务动线娓娓道来'));
  assert.ok(customPrompt.includes('各位主任、各位领导'));
  assert.ok(customPrompt.includes('预判客户顾虑'));
  assert.ok(!customPrompt.includes('结论先行直奔数据'));
  assert.ok(customPrompt.includes('禁用词 / 避雷词（严禁出现）：赋能、闭环'));
  assert.ok(customPrompt.includes('只模仿这段话的语气、口吻、句式节奏与推进方式'));
  assert.ok(customPrompt.includes('喜欢说“咱们直接看效果”'));

  // 3. Custom style's own greeting & referenceSample take precedence over global fallback values
  const customOwnPriorityPrompt = speakerStylePrompt('natural', '', {
    ...customCfg,
    customStyles: [
      {
        id: 'custom-clinical-presales',
        name: '一线带看售前风',
        description: '贴近一线工作流',
        instruction: '按真实业务动线娓娓道来。',
        audienceGreeting: '各位教学主任',
        referenceSample: '专属自定义风格参考样本：老师只管上课讲解。',
      },
    ],
  });
  assert.ok(customOwnPriorityPrompt.includes('各位教学主任'));
  assert.ok(!customOwnPriorityPrompt.includes('各位主任、各位领导'));
  assert.ok(customOwnPriorityPrompt.includes('专属自定义风格参考样本'));
  assert.ok(!customOwnPriorityPrompt.includes('一线只管判断'));
});

test('StudioService.generateDeckScripts persists each completed window incrementally and returns remainingSlideNumbers on batch budget stop', async () => {
  const project = await makeProject('deck-scripts-batch');
  // Expand to 4 slides without scripts
  project.slides = [0, 1, 2, 3].map((i) => ({
    ...project.slides[0],
    id: `s-${i + 1}`,
    title: `第 ${i + 1} 页`,
    conclusion: `第 ${i + 1} 页结论`,
    cards: undefined,
    cardsStale: false,
    cardsEdited: false,
    budgetSec: 60,
    sectionHtml: `<section><h1>第 ${i + 1} 页</h1><p>内容 ${i + 1}</p></section>`,
  }));
  project.outline!.slides = project.slides.map((s) => ({
    id: s.id,
    chapter: s.chapter,
    title: s.title,
    layoutId: s.layoutId,
    conclusion: s.conclusion,
    pointsMarkdown: '',
    visualBrief: '',
    speakerIntent: '',
    budgetSec: 60,
  }));

  const seenNarrativeArcs: Array<string | undefined> = [];
  const svc = new StudioService({
    deckScriptsGenerator: async (params) => {
      seenNarrativeArcs.push(params.narrativeArc);
      const firstHalf = params.targetIndices.slice(0, 2);
      const rest = params.batchBudgetMs && params.targetIndices.length > 2 ? params.targetIndices.slice(2) : [];
      const cardsByIndex = new Map<number, SlideCards>();
      for (const idx of firstHalf) {
        cardsByIndex.set(idx, cardsFor(`窗口口播-${idx + 1}`));
      }
      const arc = params.narrativeArc || '总主线：破题→架构→落地';
      await params.onWindowComplete?.({ chunkIndices: firstHalf, cardsByIndex, narrativeArc: arc });
      return { narrativeArc: arc, cardsByIndex, remainingIndices: rest };
    },
  });
  svc.project = project;

  // Batch 1 under MCP budget: completes slides 1-2, persists them immediately, and reports remaining [3, 4]
  const batch1 = await svc.generateDeckScripts({ mode: 'all', batchBudgetMs: 45_000 });
  assert.equal(batch1.generated, 2);
  assert.equal(batch1.partial, true);
  assert.deepEqual(batch1.completedSlideNumbers, [1, 2]);
  assert.deepEqual(batch1.remainingSlideNumbers, [3, 4]);
  assert.equal(batch1.narrativeArc, '总主线：破题→架构→落地');
  assert.equal(project.slides[0].cards?.guidance.headline, '窗口口播-1');
  assert.equal(project.slides[1].cards?.guidance.headline, '窗口口播-2');
  assert.equal(project.slides[2].cards, undefined);

  // Batch 2 continuation: passes remainingSlideNumbers & narrativeArc, finishes slides 3-4 with partial unset
  const batch2 = await svc.generateDeckScripts({
    mode: 'all',
    slideNumbers: batch1.remainingSlideNumbers,
    narrativeArc: batch1.narrativeArc,
    batchBudgetMs: 45_000,
  });
  assert.equal(batch2.generated, 2);
  assert.equal(batch2.partial, undefined);
  assert.deepEqual(batch2.completedSlideNumbers, [3, 4]);
  assert.equal(batch2.remainingSlideNumbers, undefined);
  assert.equal(seenNarrativeArcs[1], '总主线：破题→架构→落地');
  assert.equal(svc.project!.slides[2].cards?.guidance.headline, '窗口口播-3');
  assert.equal(svc.project!.slides[3].cards?.guidance.headline, '窗口口播-4');
});

test('generateStudioDeckScripts batches outputs under one unified full-deck context (multi-turn session, cached prefix, streaming, and recovery)', async () => {
  // 1. Default batching keeps every output batch small (3–6 slides) to avoid long-stream EOF/timeouts
  assert.equal(DEFAULT_DECK_SCRIPTS_MAX_SINGLE_SHOT, 6);
  const indices13 = Array.from({ length: 13 }, (_, i) => i);
  assert.deepEqual(
    chunkScriptSlideTargets(indices13).map((c) => c.length),
    [5, 4, 4],
  );
  const indices28 = Array.from({ length: 28 }, (_, i) => i);
  const chunks28 = chunkScriptSlideTargets(indices28);
  assert.ok(chunks28.length >= 5, '28 slides should output in multiple small batches');
  assert.ok(
    chunks28.every((c) => c.length >= 3 && c.length <= 6),
    'every output batch must stay within 3–6 slides',
  );

  const outline28 = {
    projectName: '校园双模块架构方案',
    brandName: 'Auro',
    audience: '政企客户评审团',
    positioning: 'AtlasX + OrbitX 校园图书服务平台',
    coreBase: '主权可控私有化引擎',
    boundaries: ['严守数据隔离红线'],
    styleId: 'azure-white' as const,
    talkSec: 1200,
    qaSec: 300,
    slides: indices28.map((i) => ({
      id: `s-${i + 1}`,
      chapter: i < 14 ? '上篇' : '下篇',
      title: `第 ${i + 1} 页标题`,
      layoutId: i === 0 ? 'cover' : i === 27 ? 'closing' : 'auto',
      conclusion: `第 ${i + 1} 页核心结论`,
      pointsMarkdown: '',
      visualBrief: '',
      speakerIntent: '',
      budgetSec: 40,
    })),
  };
  const slides28: StudioSlide[] = outline28.slides.map((o, i) => ({
    id: o.id,
    layoutId: o.layoutId,
    chapter: o.chapter,
    title: o.title,
    conclusion: o.conclusion,
    status: 'done',
    sectionHtml: `<section><h1>${o.title}</h1><p>专属画布正文标记-${i + 1}</p></section>`,
    budgetSec: o.budgetSec,
  }));

  // 2. Full-deck canvas text lives inside staticPrefix (so every batch sees P01..P28 end-to-end)
  const partsSingle = buildDeckScriptsPromptParts({
    outline: outline28,
    slides: slides28,
    targetIndices: [0, 1],
    brief: { background: '政企评审', notes: '', files: [] },
    tone: 'natural',
    speakerNotes: '',
    speechRate: 220,
  });
  assert.ok(partsSingle.staticPrefix.includes('专属画布正文标记-1'));
  assert.ok(partsSingle.staticPrefix.includes('专属画布正文标记-28'));

  // 3. Persistent single-conversation multi-turn session (antigravity-cli path):
  //    13 slides -> ONE session, 3 turns ([5, 4, 4]); Turn 1 loads full 13-slide canvas once,
  //    Turn 2 & Turn 3 send lightweight continuation prompts without resending full canvas.
  const slides13 = slides28.slice(0, 13);
  const outline13 = { ...outline28, slides: outline28.slides.slice(0, 13) };
  let sessionCount = 0;
  const sessionPrompts: string[] = [];
  const sessionPersisted: number[][] = [];
  const sessionProgress: Array<{ done: number; total: number; label: string }> = [];

  const resSession13 = await generateStudioDeckScripts({
    outline: outline13,
    slides: slides13,
    targetIndices: indices13,
    brief: { background: '政企评审', notes: '', files: [] },
    jsonSessionRunner: async (_schema, _opts, run) => {
      sessionCount += 1;
      return run({
        alive: true,
        async sendTurn<R>(prompt: string, turnOpts?: { onText?: (t: string) => void }): Promise<R> {
          sessionPrompts.push(prompt);
          const matched = [...prompt.matchAll(/slideNumber:\s*(\d+)/g)].map((m) => Number(m[1]));
          // Turn 1 also contains "slideNumber:" in the full-deck canvas block; grab the final target list section.
          const targetSection = prompt.slice(prompt.lastIndexOf('## 本'));
          const targets = [...targetSection.matchAll(/slideNumber:\s*(\d+)/g)].map((m) => Number(m[1]));
          assert.ok(matched.length >= targets.length && targets.length > 0);
          const payload = {
            narrativeArc: '总主线：先定双模块定位，再展开架构与实测收口',
            slides: targets.map((n) => ({
              slideNumber: n,
              guidance: {
                headline: `核心观点-${n}`,
                flow: [`要点A-${n}`, `要点B-${n}`],
                keyFacts: [`指标${n}%`],
                transition: `过渡到第${n + 1}页`,
              },
              script: `这是第 ${n} 页连贯口播稿，自然承接上一页并引出下一页。`,
            })),
          };
          const serialized = JSON.stringify(payload);
          turnOpts?.onText?.(serialized.slice(0, Math.floor(serialized.length / 2)));
          turnOpts?.onText?.(serialized);
          return payload as R;
        },
        async close() {
          /* no-op */
        },
      });
    },
    onWindowComplete: ({ chunkIndices }) => {
      sessionPersisted.push([...chunkIndices]);
    },
    onProgress: (done, total, label) => {
      sessionProgress.push({ done, total, label });
    },
  });

  assert.equal(sessionCount, 1, 'all 13 slides must run inside ONE single multi-turn conversation session');
  assert.equal(sessionPrompts.length, 3, '13 slides must output in 3 turns ([5, 4, 4])');
  assert.ok(sessionPrompts[0].includes('专属画布正文标记-1'), 'Turn 1 must include P01 canvas');
  assert.ok(sessionPrompts[0].includes('专属画布正文标记-13'), 'Turn 1 must include P13 full-deck canvas');
  assert.equal(sessionPrompts[1].includes('专属画布正文标记-13'), false, 'Turn 2 must NOT resend full deck canvas');
  assert.ok(sessionPrompts[1].includes('总主线：先定双模块定位'), 'Turn 2 must keep established narrativeArc');
  assert.equal(sessionPrompts[2].includes('专属画布正文标记-1'), false, 'Turn 3 must NOT resend full deck canvas');
  assert.deepEqual(sessionPersisted, [
    [0, 1, 2, 3, 4],
    [5, 6, 7, 8],
    [9, 10, 11, 12],
  ]);
  assert.equal(resSession13.cardsByIndex.size, 13);
  assert.equal(resSession13.remainingIndices.length, 0);
  assert.ok(sessionProgress.some((p) => p.done > 0 && p.done < 13));

  // 4. Mid-session timeout recovery: Batch 1 persists, Turn 2 times out -> bisects [5,6,7,8] into [5,6] & [7,8] in a fresh session
  let recoverySessions = 0;
  let turn2DidTimeout = false;
  const recoveryBatchSizes: number[] = [];
  const resRecovered = await generateStudioDeckScripts({
    outline: outline13,
    slides: slides13,
    targetIndices: indices13,
    brief: { background: '政企评审', notes: '', files: [] },
    jsonSessionRunner: async (_schema, _opts, run) => {
      recoverySessions += 1;
      let alive = true;
      return run({
        get alive() {
          return alive;
        },
        async sendTurn<R>(prompt: string): Promise<R> {
          const targetSection = prompt.slice(prompt.lastIndexOf('## 本'));
          const targets = [...targetSection.matchAll(/slideNumber:\s*(\d+)/g)].map((m) => Number(m[1]));
          recoveryBatchSizes.push(targets.length);
          if (!turn2DidTimeout && targets[0] === 6 && targets.length === 4) {
            turn2DidTimeout = true;
            alive = false;
            throw new Error('Antigravity CLI JSON 响应超时（超过 180 秒）');
          }
          return {
            narrativeArc: '恢复后延续主线',
            slides: targets.map((n) => ({
              slideNumber: n,
              guidance: { headline: `RH${n}`, flow: ['A'], keyFacts: [], transition: `RT${n}` },
              script: `恢复生成第${n}页连贯口播。`,
            })),
          } as R;
        },
        async close() {
          alive = false;
        },
      });
    },
  });
  assert.equal(recoverySessions, 2, 'must open a fresh session after timeout without losing Batch 1');
  assert.deepEqual(recoveryBatchSizes, [5, 4, 2, 2, 4], 'timed-out 4-slide batch must bisect into [2, 2]');
  assert.equal(resRecovered.cardsByIndex.size, 13);

  // 5. Stateless cached-prefix batched path (Gemini/Claude/Codex): byte-identical staticPrefix across all batches + streaming progress
  const cachedPrefixes: string[] = [];
  const progressEvents: Array<{ done: number; total: number; label: string }> = [];
  const res28 = await generateStudioDeckScripts({
    outline: outline28,
    slides: slides28,
    targetIndices: indices28,
    brief: { background: '政企评审', notes: '', files: [] },
    jsonGenerator: async ({ userContent, opts }) => {
      cachedPrefixes.push(userContent.staticPrefix);
      assert.equal(opts.stream, true);
      assert.ok(userContent.staticPrefix.includes('专属画布正文标记-28'));
      const targets = [...userContent.dynamicSuffix.matchAll(/slideNumber:\s*(\d+)/g)].map((m) => Number(m[1]));
      const payload = {
        narrativeArc: '总主线：先定双模块定位，再展开架构与实测收口',
        slides: targets.map((n) => ({
          slideNumber: n,
          guidance: {
            headline: `核心观点-${n}`,
            flow: [`要点A-${n}`, `要点B-${n}`],
            keyFacts: [`指标${n}%`],
            transition: `过渡到第${n + 1}页`,
          },
          script: `这是第 ${n} 页连贯口播稿，自然承接上一页并引出下一页。`,
        })),
      };
      const serialized = JSON.stringify(payload);
      opts.onText?.(serialized.slice(0, Math.floor(serialized.length / 2)));
      opts.onText?.(serialized);
      return payload;
    },
    onProgress: (done, total, label) => {
      progressEvents.push({ done, total, label });
    },
  });
  assert.equal(cachedPrefixes.length, chunks28.length);
  assert.ok(
    cachedPrefixes.every((p) => p === cachedPrefixes[0]),
    'staticPrefix must stay 100% byte-identical across all batches for KV/explicit context cache',
  );
  assert.equal(res28.cardsByIndex.size, 28);
  assert.equal(res28.remainingIndices.length, 0);
  assert.ok(
    progressEvents.some((p) => p.done > 0 && p.done < 28),
    'streaming onText must report intermediate per-slide progress before final completion',
  );

  // 6. Truncation salvage + seamless continuation with byte-identical staticPrefix & previous script anchors
  const indices8 = Array.from({ length: 8 }, (_, i) => i);
  const slides8 = slides28.slice(0, 8);
  const outline8 = { ...outline28, slides: outline28.slides.slice(0, 8) };
  const capturedPrefixes: string[] = [];
  const capturedDynamic: string[] = [];
  const persistedBatches: number[][] = [];
  let truncCall = 0;

  const resTrunc = await generateStudioDeckScripts({
    outline: outline8,
    slides: slides8,
    targetIndices: indices8,
    maxSingleShot: 8,
    brief: { background: '政企评审', notes: '', files: [] },
    jsonGenerator: async ({ userContent, opts }) => {
      truncCall += 1;
      capturedPrefixes.push(userContent.staticPrefix);
      capturedDynamic.push(userContent.dynamicSuffix);
      if (truncCall === 1) {
        const partialRaw = `{"narrativeArc":"连贯主线：8页一气呵成","slides":[` +
          [1, 2, 3, 4]
            .map((n) =>
              JSON.stringify({
                slideNumber: n,
                guidance: { headline: `H${n}`, flow: ['A'], keyFacts: [], transition: `T${n}` },
                script: `第${n}页完整口播内容，确保后段可以精准承接。`,
              }),
            )
            .join(',') +
          `,{"slideNumber":5,"guidance":{"headline":"被截断`;
        opts.onText?.(partialRaw);
        throw Object.assign(new Error('模型返回的内容不是合法 JSON'), { partialText: partialRaw });
      }
      return {
        narrativeArc: '连贯主线：8页一气呵成',
        slides: [5, 6, 7, 8].map((n) => ({
          slideNumber: n,
          guidance: { headline: `H${n}`, flow: ['B'], keyFacts: [], transition: `T${n}` },
          script: `第${n}页无感续写口播内容，精准顺接第4页收尾。`,
        })),
      };
    },
    onWindowComplete: ({ chunkIndices }) => {
      persistedBatches.push([...chunkIndices]);
    },
  });
  assert.equal(truncCall, 2, 'must recover slides 1-4 and seamlessly continue 5-8 in 1 extra call');
  assert.equal(resTrunc.cardsByIndex.size, 8);
  assert.equal(capturedPrefixes[0], capturedPrefixes[1], 'staticPrefix must stay byte-identical for KV cache');
  assert.ok(capturedDynamic[1].includes('连贯主线：8页一气呵成'));
  assert.ok(capturedDynamic[1].includes('第4页完整口播内容'));
  assert.deepEqual(persistedBatches, [[0, 1, 2, 3], [4, 5, 6, 7]]);

  // 7. Zero-salvage truncation bisects cohesively into two halves instead of failing
  let bisectCalls = 0;
  const bisectTargetSizes: number[] = [];
  const resBisect = await generateStudioDeckScripts({
    outline: outline8,
    slides: slides8,
    targetIndices: indices8,
    maxSingleShot: 8,
    brief: { background: '', notes: '', files: [] },
    jsonGenerator: async ({ userContent }) => {
      bisectCalls += 1;
      const matched = [...userContent.dynamicSuffix.matchAll(/slideNumber:\s*(\d+)/g)].map((m) => Number(m[1]));
      bisectTargetSizes.push(matched.length);
      if (bisectCalls === 1) {
        throw Object.assign(new Error('Gemini 返回了无效的 JSON：{"slides":['), { partialText: '{"slides":[' });
      }
      return {
        narrativeArc: '二分续写主线',
        slides: matched.map((n) => ({
          slideNumber: n,
          guidance: { headline: `BH${n}`, flow: ['F'], keyFacts: [], transition: `BT${n}` },
          script: `二分续写第${n}页口播。`,
        })),
      };
    },
  });
  assert.equal(bisectCalls, 3);
  assert.deepEqual(bisectTargetSizes, [8, 4, 4]);
  assert.equal(resBisect.cardsByIndex.size, 8);
});

test('generateDeckCardsCohesive generates imported deck cards and scripts in one holistic call with truncation recovery', async () => {
  const deckSlides: DeckSlide[] = Array.from({ length: 10 }, (_, i) => ({
    index: i + 1,
    title: `导入页 ${i + 1}`,
    text: `导入正文内容-${i + 1}`,
    notes: i === 0 ? '开场记得问候评委' : '',
    hidden: false,
    status: 'pending',
  }));
  const deck: Deck = {
    id: 'imported-cohesive-test',
    name: '导入演示文稿.pptx',
    sourcePath: '/tmp/imported.pptx',
    model: 'test-model',
    updatedAt: new Date().toISOString(),
    slides: deckSlides,
  };

  const partsCheck = buildDeckCohesivePromptParts({
    deck,
    targetSlides: deckSlides.slice(0, 3),
    part: 'cards',
    getTarget: () => ({ sec: 45, chars: 160 }),
  });
  assert.ok(partsCheck.staticPrefix.includes('导入正文内容-1'));
  assert.ok(partsCheck.staticPrefix.includes('导入正文内容-10'));

  // Single-shot cards generation
  let cardsCalls = 0;
  const resCards = await generateDeckCardsCohesive({
    deck,
    targetSlides: deckSlides,
    model: 'test-model',
    part: 'cards',
    getTarget: () => ({ sec: 45, chars: 160 }),
    jsonGenerator: async () => {
      cardsCalls += 1;
      return {
        narrativeArc: '导入文稿统一叙事主线',
        slides: deckSlides.map((s) => ({
          slideNumber: s.index,
          guidance: {
            headline: `导入核心观点-${s.index}`,
            flow: ['要点1', '要点2'],
            keyFacts: [`数据${s.index}`],
            transition: `引出第${s.index + 1}页`,
          },
          script: `导入第 ${s.index} 页连贯口播稿。`,
        })),
      };
    },
  });
  assert.equal(cardsCalls, 1);
  assert.equal(resCards.cardsBySlideNumber.size, 10);
  assert.equal(resCards.missingSlides.length, 0);

  // Script-only cohesive pass preserves existing guidance while recovering mid-JSON truncation
  deckSlides.forEach((s) => {
    s.cards = resCards.cardsBySlideNumber.get(s.index);
  });
  let scriptCalls = 0;
  const resScripts = await generateDeckCardsCohesive({
    deck,
    targetSlides: deckSlides,
    model: 'test-model',
    part: 'script',
    getTarget: () => ({ sec: 60, chars: 220 }),
    jsonGenerator: async ({ onText }) => {
      scriptCalls += 1;
      if (scriptCalls === 1) {
        const partial =
          `{"narrativeArc":"重顺主线","slides":[` +
          [1, 2, 3, 4, 5, 6]
            .map((n) => JSON.stringify({ slideNumber: n, script: `新版第${n}页口播。` }))
            .join(',') +
          `,{"slideNumber":7,"script":"截断`;
        onText?.(partial);
        throw Object.assign(new Error('模型返回的内容不是合法 JSON'), { partialText: partial });
      }
      return {
        narrativeArc: '重顺主线',
        slides: [7, 8, 9, 10].map((n) => ({ slideNumber: n, script: `新版第${n}页口播。` })),
      };
    },
  });
  assert.equal(scriptCalls, 2);
  assert.equal(resScripts.cardsBySlideNumber.size, 10);
  assert.equal(resScripts.cardsBySlideNumber.get(1)?.guidance.headline, '导入核心观点-1');
  assert.equal(resScripts.cardsBySlideNumber.get(10)?.verbatim.script, '新版第10页口播。');
  assert.equal(resScripts.cardsBySlideNumber.get(10)?.verbatim.forSec, 60);
});

test('P0+P1 script workflow: visual outline, agent style injection, 3-stage Director->Writer->Polish, and role-aware budget rebalance', async () => {
  // 1. extractSlideVisualOutline preserves spatial columns, flow chains, media slots, and strips footer chrome
  const richSection = `<section data-label="04 总体架构" data-layout="auto">
    <div style="display:grid; grid-template-columns:1fr 1fr; gap:24px;">
      <div><strong>AtlasX 数据底座</strong><p>合并各分馆书目并保留来源信息。</p></div>
      <div><strong>OrbitX 执行引擎</strong><p>检查借阅配额并预约取书。</p></div>
    </div>
    <div style="display:flex; align-items:center; gap:12px;">
      <span>采集</span><span>→</span><span>治数</span><span>→</span><span>审批留痕</span>
    </div>
    <image-slot id="p04-arch" data-source="user" placeholder="语音工作台双栏界面截图"></image-slot>
    <div style="position:absolute; left:0; right:0; bottom:14px; height:62px;"><span>品牌名称</span><span>04</span></div>
  </section>`;
  const visual = extractSlideVisualOutline(richSection);
  assert.ok(visual.layoutKind.includes('左右双栏'));
  assert.ok(visual.layoutKind.includes('流程链路'));
  assert.ok(visual.hasMedia);
  assert.ok(visual.outline.includes('[左栏]') && visual.outline.includes('[右栏]'));
  assert.ok(visual.outline.includes('[流程链路] 采集 → 治数 → 审批留痕'));
  assert.ok(visual.outline.includes('语音工作台双栏界面截图'));
  assert.ok(!visual.outline.includes('品牌名称'), 'footer chrome should be stripped from visual outline');

  // 2. Right-pane Studio Agent in script step injects active speaking style & anti-hype guidance
  const proj = await makeProject('script-p0-p1');
  const scriptDirective = buildTurnModeDirective({
    host: { project: proj } as unknown as Parameters<typeof buildTurnModeDirective>[0]['host'],
    mode: 'chat',
    userPrompt: '优化 P01 讲稿',
    activeStep: 'script',
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
  });
  assert.ok(scriptDirective.includes('口播语气与表达风格要求'), 'script step directive must inject speakerStylePrompt');
  assert.ok(scriptDirective.includes('严禁“元话语”与卖课喊麦腔'), 'script step directive must inject SCRIPT_STYLE');

  // 3. 3-stage Director -> Grounded Writer -> Editorial Polish pipeline + StudioService polish persistence + flat-60s rebalance
  const slides6: StudioSlide[] = [
    { id: 's1', layoutId: 'cover', chapter: '开场', title: 'PaperLab 核心技术科普', conclusion: '一句话定调双模块价值', status: 'done', budgetSec: 60, sectionHtml: `<section data-layout="cover"><h1>PaperLab 核心技术科普</h1><p>底层底座如何让企业 AI 跑得稳，面向政企售前团队的核心技术内训课程资料</p></section>` },
    { id: 's2', layoutId: 'toc', chapter: '目录', title: '今天只讲清四件事', conclusion: '四步推进主线', status: 'done', budgetSec: 60, sectionHtml: `<section data-layout="toc"><h1>今天只讲清四件事</h1><p>全景定位、AtlasX 湖仓本体、OrbitX 安全边界、实战答疑四个部分完整串讲</p></section>` },
    { id: 's3', layoutId: 'auto', chapter: '一', title: '三层总体架构', conclusion: '统一借阅和预约流程', status: 'done', budgetSec: 60, sectionHtml: richSection },
    { id: 's4', layoutId: 'auto', chapter: '二', title: 'AtlasX 书目溯源', conclusion: '每个数字可溯源', status: 'done', budgetSec: 60, sectionHtml: `<section><h1>AtlasX 书目溯源</h1><p>把散乱表结构映射为业务本体，所有指标附带原文血缘证据链。</p></section>` },
    { id: 's5', layoutId: 'auto', chapter: '三', title: 'OrbitX 借阅审核', conclusion: '超额借阅要人工确认', status: 'done', budgetSec: 60, sectionHtml: `<section><h1>OrbitX 借阅审核</h1><p>只读查询自动执行，写入与转账类操作自动挂起待人工审批。</p></section>` },
    { id: 's6', layoutId: 'closing', chapter: '收尾', title: '现场问答与下一步', conclusion: '预约试点验证', status: 'done', budgetSec: 60, sectionHtml: `<section data-layout="closing"><h1>现场问答与下一步</h1><p>欢迎预约 POC 试点验证，一周内完成最小闭环演示环境部署。</p></section>` },
  ];
  proj.slides = slides6;
  proj.outline = {
    projectName: 'PaperLab 技术科普',
    brandName: 'PaperLab',
    audience: '售前与解决方案团队',
    positioning: 'AtlasX + OrbitX 双模块',
    coreBase: '企业级 AI 底座',
    boundaries: ['严禁越权写入'],
    styleId: 'azure-white',
    talkSec: 210, // 3.5 min target vs 360s flat-60s defaults -> must auto-rebalance!
    qaSec: 120,
    slides: slides6.map((s) => ({
      id: s.id,
      chapter: s.chapter,
      title: s.title,
      layoutId: s.layoutId,
      conclusion: s.conclusion,
      pointsMarkdown: '',
      visualBrief: '',
      speakerIntent: '',
      budgetSec: 60,
    })),
  };

  let directorRan = false;
  let polishRan = false;
  const writerDynamicPrompts: string[] = [];

  const svc = new StudioService({
    deckScriptsGenerator: (genParams) =>
      generateStudioDeckScripts({
        ...genParams,
        directorPlanner: async () => {
          directorRan = true;
          return {
            narrativeArc: '先一句定调双模块价值，再按接入→追溯→审批走完架构，最后收口试点。',
            acts: [
              { name: '环节一 · 开场定位', slideNumbers: [1, 2], goal: '用一句话立住定位，不提前剧透细节' },
              { name: '环节二 · 双模块机制', slideNumbers: [3, 4, 5, 6], goal: '按画面逐层拆清数据追溯与审批红线' },
            ],
            slides: [
              { slideNumber: 1, visualFocus: '封面副标题「让企业 AI 跑得稳」', exclusiveFacts: ['不拆现有业务系统'], doNotRepeat: '不要提前展开湖仓和沙箱细节', technique: 'none' },
              { slideNumber: 2, visualFocus: '四步目录动线', exclusiveFacts: ['按客户追问顺序串讲'], doNotRepeat: '不要复述封面定位', technique: 'none' },
              { slideNumber: 3, visualFocus: '左栏 AtlasX 与右栏 OrbitX', exclusiveFacts: ['入库→编目→借阅登记三个步骤'], doNotRepeat: '', technique: 'analogy' },
              { slideNumber: 4, visualFocus: '馆藏来源索引', exclusiveFacts: ['每个指标挂原文出处'], doNotRepeat: '', technique: 'objection' },
              { slideNumber: 5, visualFocus: '审批挂起机制', exclusiveFacts: ['写入类动作必须人工确认'], doNotRepeat: '', technique: 'edge_case' },
              { slideNumber: 6, visualFocus: '首周试读安排', exclusiveFacts: ['一周搭最小闭环'], doNotRepeat: '', technique: 'none' },
            ],
          };
        },
        jsonGenerator: async ({ userContent }) => {
          writerDynamicPrompts.push(userContent.dynamicSuffix);
          const targets = [...userContent.dynamicSuffix.matchAll(/slideNumber:\s*(\d+)/g)].map((m) => Number(m[1]));
          return {
            narrativeArc: '先一句定调双模块价值，再按接入→追溯→审批走完架构，最后收口试点。',
            slides: targets.map((n) => ({
              slideNumber: n,
              guidance: { headline: `观点-${n}`, flow: ['看画面', '讲机制'], keyFacts: [], transition: `切到 P${n + 1}` },
              script:
                n === 1
                  ? '各位好！今天咱们不拽黑话！ / 直接看 **第一点** **第二点** **第三点** **第四点** 的核心价值。 /'
                  : `大家看第 ${n} 页左侧区块，这里展示的是真实机制 ${n}。`,
            })),
          };
        },
        editorialPolisher: async ({ cardsByIndex }) => {
          polishRan = true;
          // Confirm Stage 2 already cleaned bogus slashes and excessive bolds
          const p1Draft = cardsByIndex.get(0)?.verbatim.script ?? '';
          assert.ok(!p1Draft.includes('！ /'), 'Stage 2 must clean punctuation-adjacent slash');
          return [
            {
              slideNumber: 1,
              reason: '删元话语，改为冷静带看定调',
              script: '各位好，今天带大家看 PaperLab 的核心架构。用一句话概括：**让每本书有记录，让每次借阅有回音**。',
            },
          ];
        },
      }),
  });
  svc.project = proj;

  const res = await svc.generateDeckScripts({ mode: 'all' });
  assert.equal(directorRan, true, 'Stage 1 Director must run');
  assert.equal(polishRan, true, 'Stage 3 Editorial Polish must run');
  assert.equal(res.generated, 6);
  // Structural light slides (cover P01, toc P02, closing P06) must be allocated <= 20s instead of flat 60s!
  assert.ok(proj.slides[0].budgetSec <= 20, `cover budgetSec should be <= 20s, got ${proj.slides[0].budgetSec}`);
  assert.ok(proj.slides[1].budgetSec <= 20, `toc budgetSec should be <= 20s, got ${proj.slides[1].budgetSec}`);
  assert.ok(proj.slides[5].budgetSec <= 20, `closing budgetSec should be <= 20s, got ${proj.slides[5].budgetSec}`);
  assert.ok(proj.slides[2].budgetSec > proj.slides[0].budgetSec, 'content slide must receive more time than cover');
  // Director assignments must appear in Stage 2 Writer dynamic prompt
  assert.ok(writerDynamicPrompts.some((d) => d.includes('【严禁重复/剧透】不要提前展开湖仓和沙箱细节')));
  assert.ok(writerDynamicPrompts.some((d) => d.includes('【技巧配额】纯 PPT 画面拆解 + 机制讲透')));
  assert.ok(scriptDirective.includes('也不假装点软件'), 'script step directive must enforce PPT-native narration');
  assert.ok(speakerStylePrompt('demo', '').includes('禁止的伪软件实操腔'), 'demo style must guard against fake live-UI clicking on PPT slides');
  // Stage 3 Editorial Polish edit must overwrite Stage 2 draft cleanly in persisted project state
  assert.equal(
    proj.slides[0].cards?.verbatim.script,
    '各位好，今天带大家看 PaperLab 的核心架构。用一句话概括：**让每本书有记录，让每次借阅有回音**。',
  );

  // 4. 0ms deterministic quality auditor catches meta-talk/hype/fake-UI/overlap and returns 0 issues on clean PPT scripts
  const cleanMap = new Map<number, SlideCards>([
    [0, cardsFor('各位好，今天这套方案解决一件事：不拆现有老系统，把 AI 稳稳接进真实业务流。')],
    [1, cardsFor('整场按四步展开：先定全局定位，再看数据接入与血缘追溯，最后落到审批红线。')],
    [2, cardsFor('大家看左栏和右栏对照，底下数据层负责统一口径，上层引擎负责受控执行。')],
  ]);
  assert.deepEqual(detectScriptQualityIssues(slides6, cleanMap, [0, 1, 2]), []);

  const badMap = new Map<number, SlideCards>([
    [0, cardsFor('各位同事好！咱们不拽技术黑话，直击三个死穴！（指左侧）点一下等待 3 秒看效果。')],
    [1, cardsFor('话不多说揭开第一张底牌，听完就能直接转成对客话术。')],
  ]);
  const badIssues = detectScriptQualityIssues(slides6, badMap, [0, 1]);
  assert.equal(badIssues.length, 2);
  assert.ok(badIssues[0].reasons.some((r) => r.includes('不拽黑话')));
  assert.ok(badIssues[0].reasons.some((r) => r.includes('舞台/录屏动作括号')));
  assert.ok(badIssues[1].reasons.some((r) => r.includes('揭开底牌')));
});

test('Review regressions (P2-1, P2-2, P2-3): reject out-of-range batch slideNumber, keep budgets on mode=missing, and propagate polish persistence errors', async () => {
  // ── P2-1: Model returning P01..P05 during P06..P10 chunk must be rejected (NOT written to P06..P10 by array index) ──
  const slides10: StudioSlide[] = Array.from({ length: 10 }, (_, i) => ({
    id: `b-${i + 1}`,
    layoutId: i === 0 ? 'cover' : i === 9 ? 'closing' : 'auto',
    chapter: `第${i + 1}章`,
    title: `页面-${i + 1}`,
    conclusion: `结论-${i + 1}`,
    status: 'done',
    sectionHtml: `<section><h1>页面-${i + 1}</h1><p>正文-${i + 1}</p></section>`,
    budgetSec: 60,
  }));
  const outline10 = {
    projectName: '分批页码校验',
    brandName: 'Auro',
    audience: '客户',
    positioning: '校验',
    coreBase: '底座',
    boundaries: [] as string[],
    styleId: 'azure-white' as const,
    talkSec: 600,
    qaSec: 120,
    slides: slides10.map((s) => ({
      id: s.id,
      chapter: s.chapter,
      title: s.title,
      layoutId: s.layoutId,
      conclusion: s.conclusion,
      pointsMarkdown: '',
      visualBrief: '',
      speakerIntent: '',
      budgetSec: 60,
    })),
  };
  const emptyBrief = { background: '', notes: '', files: [] };
  let batchCall = 0;
  const batchRes = await generateStudioDeckScripts({
    outline: outline10,
    slides: slides10,
    targetIndices: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
    brief: emptyBrief,
    windowSize: 5,
    editorialPolisher: async () => [],
    jsonGenerator: async () => {
      batchCall += 1;
      if (batchCall === 1) {
        return {
          narrativeArc: '主线',
          slides: [1, 2, 3, 4, 5].map((n) => ({ slideNumber: n, script: `正确第一批第${n}页讲稿。` })),
        };
      }
      if (batchCall === 2) {
        // Buggy model repeats P01..P05 during P06..P10 batch with exact same array length 5!
        return {
          narrativeArc: '主线',
          slides: [1, 2, 3, 4, 5].map((n) => ({ slideNumber: n, script: `错位第一批第${n}页讲稿。` })),
        };
      }
      // Retry pass succeeds with the real P06..P10
      return {
        narrativeArc: '主线',
        slides: [6, 7, 8, 9, 10].map((n) => ({ slideNumber: n, script: `正确第二批第${n}页讲稿。` })),
      };
    },
  });
  assert.ok(batchCall >= 3, `out-of-range batch must be rejected and retried, got ${batchCall} calls`);
  for (let n = 6; n <= 10; n += 1) {
    assert.equal(batchRes.cardsByIndex.get(n - 1)?.verbatim.script, `正确第二批第${n}页讲稿。`);
  }

  // ── P2-3: Persistence error in Stage 3 polish onWindowComplete must propagate, never be silently swallowed ──
  await assert.rejects(
    () =>
      generateStudioDeckScripts({
        outline: outline10,
        slides: slides10.slice(0, 3),
        targetIndices: [0, 1, 2],
        brief: emptyBrief,
        windowSize: 5,
        jsonGenerator: async () => ({
          narrativeArc: '主线',
          slides: [1, 2, 3].map((n) => ({ slideNumber: n, script: `初稿第${n}页，咱们不拽黑话直击死穴。` })),
        }),
        editorialPolisher: async () => [{ slideNumber: 1, reason: '去油精修', script: '精修后的第1页平稳讲稿。' }],
        onWindowComplete: async ({ isPolish }) => {
          if (isPolish) throw new Error('ENOSPC: disk full during polish save');
        },
      }),
    /ENOSPC: disk full during polish save/,
  );

  // ── P2-2: mode='missing' with 0 missing scripts must NOT reset flat [60, 60, 60] budgets ──
  const projMissing = await makeProject('review-p2-2-missing-budget');
  projMissing.slides = [0, 1, 2].map((i) => ({
    id: `m-${i + 1}`,
    layoutId: i === 0 ? 'cover' : i === 2 ? 'closing' : 'auto',
    chapter: `章${i + 1}`,
    title: `页${i + 1}`,
    conclusion: `结${i + 1}`,
    status: 'done',
    sectionHtml: `<section><h1>页${i + 1}</h1><p>内容${i + 1}</p></section>`,
    budgetSec: 60,
    cards: cardsFor(`已有第${i + 1}页讲稿。`),
  }));
  projMissing.outline = {
    projectName: '预算保护测试',
    brandName: 'Auro',
    audience: '客户',
    positioning: '测试',
    coreBase: '底座',
    boundaries: [],
    styleId: 'azure-white',
    talkSec: 900,
    qaSec: 120,
    slides: projMissing.slides.map((s) => ({
      id: s.id,
      chapter: s.chapter,
      title: s.title,
      layoutId: s.layoutId,
      conclusion: s.conclusion,
      pointsMarkdown: '',
      visualBrief: '',
      speakerIntent: '',
      budgetSec: 60,
    })),
  };
  const missingSvc = new StudioService();
  missingSvc.project = projMissing;
  const missingRes = await missingSvc.generateDeckScripts({ mode: 'missing' });
  assert.equal(missingRes.generated, 0);
  assert.deepEqual(
    projMissing.slides.map((s) => s.budgetSec),
    [60, 60, 60],
    'mode=missing must not rewrite existing slide budgets when nothing needs generation',
  );
});

test('deck-ready recovery: partial batch failure + write_slide repair emits deck-ready, while normal single-slide edit stays slide-updated', async () => {
  const makeOutlineProject = (id: string, uploadedImages?: StudioUploadedImage[]): StudioProject => ({
    id,
    title: '配图恢复测试',
    phase: 'outline',
    createdAt: '2026-12-27T08:00:00.000Z',
    updatedAt: '2026-12-27T08:00:00.000Z',
    deckVersion: 0,
    brief: { background: '', notes: '', files: [] },
    ...(uploadedImages ? { uploadedImages } : {}),
    outline: {
      projectName: '配图恢复测试',
      brandName: 'Auro',
      audience: '管理层',
      positioning: '验证批量失败后单页修复仍能交付 deck-ready',
      coreBase: '',
      boundaries: [],
      styleId: 'cobalt-white',
      talkSec: 300,
      qaSec: 120,
      slides: [
        {
          id: 'r-s1',
          chapter: '封面',
          title: '项目总览',
          layoutId: 'cover',
          conclusion: '',
          pointsMarkdown: '',
          visualBrief: '科技感蓝色主视觉',
          speakerIntent: '',
          budgetSec: 30,
        },
        {
          id: 'r-s2',
          chapter: '方案',
          title: '核心架构',
          layoutId: 'auto',
          conclusion: '架构清晰稳定',
          pointsMarkdown: '- 要点一\n- 要点二',
          visualBrief: '三层架构图',
          speakerIntent: '',
          budgetSec: 60,
        },
      ],
    },
    slides: [],
    messages: [],
    revisions: {},
  });

  const makeAgentHost = (
    project: StudioProject,
    generateSlide: StudioAgentHost['generateSingleSlideFromSpec'],
  ): StudioAgentHost => ({
    project,
    saveProject: async () => {},
    writeDeckAndSyncCanvas: async () => {},
    pushRevision: () => {},
    focusSlide: () => {},
    setProgress: () => {},
    emitStateChanged: async () => {},
    inspectDeck: async () => ({
      report: {
        checkedAt: '2026-12-27T08:05:00.000Z',
        total: project.slides.length,
        ok: true,
        problems: [],
        residue: [],
        warnings: [],
      } satisfies DeckCheckReport,
      slotSizes: {},
    }),
    captureSlideScreenshot: async () => ({
      slideIndex: 0,
      slideLabel: '01',
      width: 1280,
      height: 720,
      mimeType: 'image/jpeg',
      base64Jpeg: '',
    }),
    generateSlotImages: async () => ({ generated: 0, skippedUser: 0 }),
    generateSingleSlideFromSpec: generateSlide,
  });

  // 1. Full build where P02 fails in generate_slides_batch and agent repairs P02 via write_slide -> must emit kind='deck-ready'
  const logoOnly: StudioUploadedImage[] = [
    { id: 'u-logo', name: 'brand-logo.png', assetRelPath: 'assets/logo.png', isLogo: true },
  ];
  const recoveryProj = makeOutlineProject('deck-ready-recovery', logoOnly);
  const capturedNotes: string[] = [];
  const capturedUploadedCounts: number[] = [];
  const recoveryHost = makeAgentHost(recoveryProj, async ({ slideIndex, brief, uploadedImages }) => {
    capturedNotes.push(brief.notes);
    capturedUploadedCounts.push(uploadedImages?.length ?? 0);
    if (slideIndex === 1) {
      throw new Error('transient JSON error on P02');
    }
    return {
      sectionHtml:
        '<section><h1>项目总览</h1><image-slot id="p01-cover" placeholder="主视觉" data-prompt="blue 3d glass"></image-slot></section>',
    };
  });

  let step = 0;
  const recoveredReply = await runStudioAgent({
    engine: 'builtin',
    host: recoveryHost,
    mode: 'build-deck',
    userPrompt: '生成全套幻灯片',
    disableSessionReuse: true,
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
    turnRunner: async () => {
      step += 1;
      if (step === 1) {
        return {
          text: '',
          thinking: '',
          toolCalls: [{ id: 'b1', name: 'generate_slides_batch', args: {} }],
        };
      }
      if (step === 2) {
        return {
          text: '',
          thinking: '',
          toolCalls: [
            {
              id: 'w2',
              name: 'write_slide',
              args: {
                slideNumber: 2,
                sectionHtml: '<section><h1>核心架构</h1><p>已补写 P02</p></section>',
                reason: '补写失败页',
              },
            },
          ],
        };
      }
      if (step === 3) {
        return {
          text: '',
          thinking: '',
          toolCalls: [{ id: 'c1', name: 'check_deck_layout', args: {} }],
        };
      }
      return { text: '全部 2 页已生成并通过质检。', thinking: '', toolCalls: [] };
    },
  });

  assert.equal(recoveredReply.kind, 'deck-ready', 'batch failure repaired via write_slide must still emit deck-ready');
  assert.deepEqual(recoveredReply.delivery, { scope: 'full', totalSlides: 2 });
  assert.ok(
    capturedNotes.every((n) => !n.includes('【用户已上传图片资源')),
    'logo-only uploadedImages must not inject 【用户已上传图片资源 into slideBrief.notes',
  );
  assert.ok(
    capturedUploadedCounts.every((c) => c === 1),
    'generate_slides_batch must forward uploadedImages to generateSingleSlideFromSpec',
  );

  // 2. Unrepaired batch failure (P02 stays status='error') must NOT falsely emit deck-ready
  const partialFailProj = makeOutlineProject('deck-ready-unrepaired');
  const partialFailHost = makeAgentHost(partialFailProj, async ({ slideIndex }) => {
    if (slideIndex === 1) throw new Error('permanent error');
    return { sectionHtml: '<section><h1>P01</h1></section>' };
  });
  let failStep = 0;
  const partialFailReply = await runStudioAgent({
    engine: 'builtin',
    host: partialFailHost,
    mode: 'build-deck',
    userPrompt: '生成全套幻灯片',
    disableSessionReuse: true,
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
    turnRunner: async () => {
      failStep += 1;
      if (failStep === 1) {
        return { text: '', thinking: '', toolCalls: [{ id: 'b-fail', name: 'generate_slides_batch', args: {} }] };
      }
      if (failStep === 2) {
        return { text: '', thinking: '', toolCalls: [{ id: 'c-fail', name: 'check_deck_layout', args: {} }] };
      }
      return { text: 'P02 生成失败。', thinking: '', toolCalls: [] };
    },
  });
  assert.equal(partialFailReply.kind, 'slide-updated', 'deck with unrepaired error slide must not emit deck-ready');

  // 3. Normal single-slide write_slide edit on an already-complete deck stays kind='slide-updated'
  const editProj = makeOutlineProject('deck-ready-normal-edit');
  editProj.phase = 'ready';
  editProj.slides = editProj.outline!.slides.map((s) => ({
    id: s.id,
    layoutId: s.layoutId,
    chapter: s.chapter,
    title: s.title,
    conclusion: s.conclusion,
    status: 'done',
    sectionHtml: `<section><h1>${s.title}</h1></section>`,
    budgetSec: s.budgetSec,
  }));
  const editHost = makeAgentHost(editProj, async () => ({ sectionHtml: '<section></section>' }));
  let editStep = 0;
  const editReply = await runStudioAgent({
    engine: 'builtin',
    host: editHost,
    mode: 'chat',
    activeSlideIndex: 1,
    userPrompt: '重写第 2 页的内容',
    disableSessionReuse: true,
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
    turnRunner: async () => {
      editStep += 1;
      if (editStep === 1) {
        return {
          text: '',
          thinking: '',
          toolCalls: [
            {
              id: 'w-edit',
              name: 'write_slide',
              args: {
                slideNumber: 2,
                sectionHtml: '<section><h1>核心架构 v2</h1></section>',
                reason: '重写第二页',
              },
            },
          ],
        };
      }
      return { text: '已重写 P02。', thinking: '', toolCalls: [] };
    },
  });
  assert.equal(editReply.kind, 'slide-updated', 'normal single-slide write_slide on complete deck must stay slide-updated');
});

test('canUseFixedFrameForSlide preserves structural cover/chapter/closing fixed frames unless that slide targets a non-logo uploaded image', () => {
  const baseCover: StudioOutlineSlide = {
    id: 'c1',
    chapter: '封面',
    title: '智能运营平台方案',
    layoutId: 'cover',
    conclusion: '',
    pointsMarkdown: '',
    visualBrief: '深蓝 3D 透明玻璃科技主视觉',
    speakerIntent: '',
    budgetSec: 30,
  };
  const logoOnly: StudioUploadedImage[] = [
    { id: 'img-1', name: 'acme-logo.png', assetRelPath: 'assets/logo.png', isLogo: true },
  ];
  const innerScreenshots: StudioUploadedImage[] = [
    ...logoOnly,
    { id: 'img-2', name: 'settings-screen.png', assetRelPath: 'assets/img-settings.png', isLogo: false },
  ];
  const injectedMediaNotes =
    '【用户已上传图片资源（位于 deck/assets/，若本页配图意图匹配某张上传图片，可在 <image-slot> 上设置 src="assets/..." data-source="user"）】\n' +
    '- 《settings-screen.png》: assets/img-settings.png';

  // Logo-only project: cover keeps fixed frame (both via uploadedImages and via legacy notes block)
  assert.equal(
    canUseFixedFrameForSlide({
      styleId: 'cobalt-white',
      slideSpec: baseCover,
      brief: {
        background: '',
        notes: '【用户已上传图片资源】\n- 《acme-logo.png》: assets/logo.png (Logo)',
        files: [],
      },
      uploadedImages: logoOnly,
    }),
    true,
  );
  assert.equal(
    canUseFixedFrameForSlide({
      styleId: 'cobalt-white',
      slideSpec: baseCover,
      brief: {
        background: '',
        notes: '【用户已上传图片资源】\n- 《acme-logo.png》: assets/logo.png (Logo)',
        files: [],
      },
    }),
    true,
  );

  // Project with screenshots intended for inner content slides: cover & closing still keep fixed frame!
  assert.equal(
    canUseFixedFrameForSlide({
      styleId: 'cobalt-white',
      slideSpec: baseCover,
      brief: { background: '', notes: injectedMediaNotes, files: [] },
      uploadedImages: innerScreenshots,
    }),
    true,
  );
  assert.equal(
    canUseFixedFrameForSlide({
      styleId: 'cobalt-white',
      slideSpec: baseCover,
      brief: {
        background: '',
        notes: `产品演示截图放在正文步骤页，封面保持原风格不要用上传的截图\n\n${injectedMediaNotes}`,
        files: [],
      },
      uploadedImages: innerScreenshots,
    }),
    true,
  );

  // Explicit asset path / filename / user-photo cue / screenshot binding on cover -> MUST bypass fixed frame
  assert.equal(
    canUseFixedFrameForSlide({
      styleId: 'cobalt-white',
      slideSpec: { ...baseCover, visualBrief: '复用 assets/img-settings.png 作为封面展示' },
      brief: { background: '', notes: injectedMediaNotes, files: [] },
      uploadedImages: innerScreenshots,
    }),
    false,
  );
  assert.equal(
    canUseFixedFrameForSlide({
      styleId: 'cobalt-white',
      slideSpec: { ...baseCover, visualBrief: '封面采用用户上传的真实产品截图' },
      brief: { background: '', notes: injectedMediaNotes, files: [] },
      uploadedImages: innerScreenshots,
    }),
    false,
  );
  assert.equal(
    canUseFixedFrameForSlide({
      styleId: 'cobalt-white',
      slideSpec: {
        ...baseCover,
        screenshot: { asset: 'assets/img-settings.png', regions: [{ label: '保存', box: [0.1, 0.1, 0.2, 0.1] }] },
      },
      brief: { background: '', notes: injectedMediaNotes, files: [] },
      uploadedImages: innerScreenshots,
    }),
    false,
  );
  assert.equal(
    canUseFixedFrameForSlide({
      styleId: 'cobalt-white',
      slideSpec: baseCover,
      brief: { background: '', notes: `封面用我上传的照片\n\n${injectedMediaNotes}`, files: [] },
      uploadedImages: innerScreenshots,
    }),
    false,
  );
  // Mentioning ONLY the logo asset path in visualBrief must NOT bypass fixed frame
  assert.equal(
    slideTargetsUploadedImage({
      layout: 'cover',
      slideSpec: { ...baseCover, visualBrief: '顶部放 assets/logo.png，下方用深蓝3D科技主视觉' },
      brief: { background: '', notes: injectedMediaNotes, files: [] },
      uploadedImages: innerScreenshots,
    }),
    false,
  );
});

test('editableFrame preserves original AI <image-slot> data-prompt when LLM returns empty or whitespace string', () => {
  const html =
    '<section><h1>原标题</h1>' +
    '<image-slot id="p01-cover" placeholder="主视觉图" data-prompt="Minimalist blue 3D glass cube, no text"></image-slot>' +
    '<image-slot id="p01-user" data-source="user" placeholder="产品截图" data-prompt="Original user prompt"></image-slot>' +
    '</section>';
  const frame = editableFrame(html)!;
  assert.ok(frame);
  // Fields: f0=h1 text, f1=p01-cover placeholder, f2=p01-cover data-prompt, f3=p01-user placeholder, f4=p01-user data-prompt
  const filledBlankPrompt = frame.fill({
    f0: '新方案标题',
    f1: '科技感主视觉',
    f2: '   ',
    f3: '实机截图',
    f4: '',
  })!;
  assert.ok(filledBlankPrompt.includes('<h1>新方案标题</h1>'));
  assert.ok(
    filledBlankPrompt.includes('data-prompt="Minimalist blue 3D glass cube, no text"'),
    'blank LLM output must preserve the original template data-prompt on AI <image-slot>',
  );
  assert.ok(
    filledBlankPrompt.includes('id="p01-user" data-source="user" placeholder="实机截图" data-prompt=""'),
    'data-source="user" slot behavior stays unaffected',
  );

  // Non-empty LLM prompt still updates the AI slot's data-prompt normally
  const frame2 = editableFrame(html)!;
  const filledCustomPrompt = frame2.fill({
    f0: '新方案标题',
    f1: '科技感主视觉',
    f2: '深蓝电光玻璃立方体，无文字',
    f3: '实机截图',
    f4: '自定义截图描述',
  })!;
  assert.ok(filledCustomPrompt.includes('data-prompt="深蓝电光玻璃立方体，无文字"'));
});

test('Log-audit #69: warm persistent micro-batch session reuses staticPrefix, recovers cleanly on disconnect, and chunks without 1-slide orphans', async () => {
  // 1. Orphan-free chunking across lengths 2..9
  assert.deepEqual(chunkMicroBatchRun([1, 2]).map((c) => c.length), [2]);
  assert.deepEqual(chunkMicroBatchRun([1, 2, 3]).map((c) => c.length), [3]);
  assert.deepEqual(chunkMicroBatchRun([1, 2, 3, 4]).map((c) => c.length), [2, 2]);
  assert.deepEqual(chunkMicroBatchRun([1, 2, 3, 4, 5]).map((c) => c.length), [2, 3]);
  assert.deepEqual(chunkMicroBatchRun([1, 2, 3, 4, 5, 6]).map((c) => c.length), [2, 2, 2]);
  assert.deepEqual(chunkMicroBatchRun([1, 2, 3, 4, 5, 6, 7]).map((c) => c.length), [2, 3, 2]);
  assert.deepEqual(chunkMicroBatchRun([1, 2, 3, 4, 5, 6, 7, 8]).map((c) => c.length), [2, 3, 3]);

  const outline = {
    projectName: '热会话复用验证',
    brandName: 'Auro',
    audience: '架构师',
    positioning: '复用持久会话降低延迟',
    coreBase: 'ACP Session',
    boundaries: [],
    styleId: 'cobalt-white' as const,
    talkSec: 360,
    qaSec: 120,
    slides: Array.from({ length: 6 }, (_, i) => ({
      id: `ws-${i + 1}`,
      chapter: '核心章节',
      title: `第 ${i + 1} 页核心内容`,
      layoutId: 'auto',
      conclusion: `结论 ${i + 1}`,
      pointsMarkdown: `- 要点 ${i + 1}`,
      visualBrief: '结构图',
      speakerIntent: '',
      budgetSec: 60,
    })),
  };

  // 2. Happy path: 3 chunks inside ONE session; Turn 1 has full style.md/staticPrefix, Turn 2 & 3 use compact continuation
  const sentPrompts: string[] = [];
  let sessionOpenCount = 0;
  const completedChunks: number[] = [];
  await runStudioSlidesMicroBatchSession({
    projectId: 'warm-session-happy',
    outline,
    brief: { background: '全局业务背景信息', notes: '', files: [] },
    chunks: [
      { items: [{ slideIndex: 0, slideSpec: outline.slides[0] }, { slideIndex: 1, slideSpec: outline.slides[1] }] },
      { items: [{ slideIndex: 2, slideSpec: outline.slides[2] }, { slideIndex: 3, slideSpec: outline.slides[3] }] },
      { items: [{ slideIndex: 4, slideSpec: outline.slides[4] }, { slideIndex: 5, slideSpec: outline.slides[5] }] },
    ],
    jsonSessionRunner: async (_schema, _opts, run) => {
      sessionOpenCount += 1;
      const fakeSession = {
        conversationId: 'conv-happy-1',
        alive: true,
        async close() {},
        async sendTurn<T>(prompt: string): Promise<T> {
          sentPrompts.push(prompt);
          const nums = [...prompt.matchAll(/slideNumber:\s*(\d+)/g)].map((m) => Number(m[1]));
          return {
            slides: nums.map((n) => ({
              slideNumber: n,
              sectionHtml: `<section data-layout="auto"><h1>页面 ${n}</h1><span data-studio-role="page-num">${n}</span></section>`,
            })),
          } as unknown as T;
        },
      };
      return run(fakeSession);
    },
    onChunkComplete: async (chunkIdx, results) => {
      completedChunks.push(chunkIdx);
      assert.equal(results?.size, 2);
    },
  });
  assert.equal(sessionOpenCount, 1, 'all 3 contiguous chunks must share ONE persistent session');
  assert.deepEqual(completedChunks, [0, 1, 2]);
  assert.equal(sentPrompts.length, 3);
  assert.ok(sentPrompts[0].includes('style.md') || sentPrompts[0].includes('全局文稿信息'), 'Turn 1 must send staticPrefix');
  assert.ok(sentPrompts[1].startsWith('沿用上方会话中已载入的'), 'Turn 2 must use compact continuation prefix');
  assert.ok(sentPrompts[2].startsWith('沿用上方会话中已载入的'), 'Turn 3 must use compact continuation prefix');
  assert.ok(sentPrompts[1].length < sentPrompts[0].length * 0.5, 'Turn 2 prompt must be dramatically smaller than Turn 1');

  // 3. Disconnect recovery: Turn 2 throws -> session closes FIRST -> coldFallback runs outside lock -> Turn 3 succeeds
  let insideSession = false;
  const coldCalls: number[][] = [];
  const recovered: number[] = [];
  await runStudioSlidesMicroBatchSession({
    projectId: 'warm-session-recover',
    outline,
    brief: { background: '', notes: '', files: [] },
    chunks: [
      { items: [{ slideIndex: 0, slideSpec: outline.slides[0] }, { slideIndex: 1, slideSpec: outline.slides[1] }] },
      { items: [{ slideIndex: 2, slideSpec: outline.slides[2] }, { slideIndex: 3, slideSpec: outline.slides[3] }] },
      { items: [{ slideIndex: 4, slideSpec: outline.slides[4] }, { slideIndex: 5, slideSpec: outline.slides[5] }] },
    ],
    jsonSessionRunner: async (_schema, _opts, run) => {
      insideSession = true;
      try {
        let localTurn = 0;
        return await run({
          conversationId: 'conv-recover-1',
          alive: true,
          async close() {},
          async sendTurn<T>(prompt: string): Promise<T> {
            localTurn += 1;
            if (localTurn === 2 && prompt.includes('P03')) {
              throw new Error('ACP connection reset');
            }
            const nums = [...prompt.matchAll(/slideNumber:\s*(\d+)/g)].map((m) => Number(m[1]));
            return {
              slides: nums.map((n) => ({
                slideNumber: n,
                sectionHtml: `<section><h1>Recovered ${n}</h1></section>`,
              })),
            } as unknown as T;
          },
        });
      } finally {
        insideSession = false;
      }
    },
    coldFallback: async (chunk) => {
      assert.equal(insideSession, false, 'coldFallback MUST run after session closes (zero serialized-mutex deadlock)');
      coldCalls.push(chunk.items.map((it) => it.slideIndex));
      return new Map(chunk.items.map((it) => [it.slideIndex, { sectionHtml: `<section><h1>Cold ${it.slideIndex}</h1></section>` }]));
    },
    onChunkComplete: async (chunkIdx, results) => {
      recovered.push(chunkIdx);
      assert.equal(results?.size, 2);
    },
  });
  assert.deepEqual(coldCalls, [[2, 3]]);
  assert.deepEqual(recovered, [0, 1, 2]);

  // 4. Dead-on-arrival session (alive=false on entry) + spawn throw: must NOT infinite-loop and MUST call onChunkStart before coldFallback
  const doaEvents: string[] = [];
  let doaAttempts = 0;
  await runStudioSlidesMicroBatchSession({
    projectId: 'warm-session-doa',
    outline,
    brief: { background: '', notes: '', files: [] },
    chunks: [
      { items: [{ slideIndex: 0, slideSpec: outline.slides[0] }, { slideIndex: 1, slideSpec: outline.slides[1] }] },
      { items: [{ slideIndex: 2, slideSpec: outline.slides[2] }, { slideIndex: 3, slideSpec: outline.slides[3] }] },
    ],
    jsonSessionRunner: async (_schema, _opts, run) => {
      doaAttempts += 1;
      if (doaAttempts === 1) {
        return run({
          conversationId: 'conv-doa-1',
          alive: false,
          async close() {},
          async sendTurn() {
            throw new Error('should not call sendTurn on dead session');
          },
        });
      }
      throw new Error('spawn failed before entering run');
    },
    coldFallback: async (chunk) => {
      doaEvents.push(`cold:${chunk.items.map((it) => it.slideIndex).join(',')}`);
      return new Map(chunk.items.map((it) => [it.slideIndex, { sectionHtml: `<section><h1>DOA ${it.slideIndex}</h1></section>` }]));
    },
    onChunkStart: (chunkIdx) => {
      doaEvents.push(`start:${chunkIdx}`);
    },
    onChunkComplete: async (chunkIdx, results) => {
      doaEvents.push(`complete:${chunkIdx}:${results?.size ?? 0}`);
    },
  });
  assert.equal(doaAttempts, 2, 'must advance cursor once per dead/failed session without infinite loop');
  assert.deepEqual(doaEvents, [
    'start:0',
    'cold:0,1',
    'complete:0:2',
    'start:1',
    'cold:2,3',
    'complete:1:2',
  ]);

  // 5. onChunkComplete error propagation: must NOT double-increment cursor, re-run coldFallback, or fire onChunkComplete twice
  let errColdCount = 0;
  const errCompleteCalls: number[] = [];
  await assert.rejects(
    () =>
      runStudioSlidesMicroBatchSession({
        projectId: 'warm-session-callback-err',
        outline,
        brief: { background: '', notes: '', files: [] },
        chunks: [
          { items: [{ slideIndex: 0, slideSpec: outline.slides[0] }, { slideIndex: 1, slideSpec: outline.slides[1] }] },
          { items: [{ slideIndex: 2, slideSpec: outline.slides[2] }, { slideIndex: 3, slideSpec: outline.slides[3] }] },
        ],
        jsonSessionRunner: async (_schema, _opts, run) =>
          run({
            conversationId: 'conv-cb-err',
            alive: true,
            async close() {},
            async sendTurn<T>(prompt: string): Promise<T> {
              const nums = [...prompt.matchAll(/slideNumber:\s*(\d+)/g)].map((m) => Number(m[1]));
              return {
                slides: nums.map((n) => ({
                  slideNumber: n,
                  sectionHtml: `<section><h1>OK ${n}</h1></section>`,
                })),
              } as unknown as T;
            },
          }),
        coldFallback: async () => {
          errColdCount += 1;
          return new Map();
        },
        onChunkComplete: async (chunkIdx) => {
          errCompleteCalls.push(chunkIdx);
          throw new Error('simulated commit persistence failure');
        },
      }),
    /simulated commit persistence failure/,
  );
  assert.equal(errColdCount, 0, 'callback failure after sendTurn must NOT trigger coldFallback');
  assert.deepEqual(errCompleteCalls, [0], 'onChunkComplete must NOT fire twice or skip to next chunk');
});

test('Log-audit #69: generateStudioSlide degrades missing chart route to HTML in multi-slide decks while preserving strict throw on single-slide', async () => {
  const slideSpec: StudioOutlineSlide = {
    id: 'c1',
    chapter: '财务',
    title: '收入趋势概览',
    layoutId: 'auto',
    conclusion: '全年保持稳步增长',
    pointsMarkdown: '- Q1 到 Q4 持续上行',
    visualBrief: '季度收入柱状图',
    speakerIntent: '',
    budgetSec: 60,
  };
  const multiOutline = {
    projectName: '财务汇报',
    brandName: 'Auro',
    audience: '管理层',
    positioning: '复盘',
    coreBase: '',
    boundaries: [],
    styleId: 'cobalt-white' as const,
    talkSec: 300,
    qaSec: 60,
    slides: [slideSpec, { ...slideSpec, id: 'c2', title: '下季度计划' }],
  };
  const missingRoute = { kind: 'missing' as const, error: '当前数据缺少季度明细表，无法直接渲染柱状图' };

  // Multi-slide deck -> gracefully degrades to HTML generation with chartFallbackNote injected
  let capturedDynamic = '';
  const fallbackRes = await generateStudioSlide({
    projectId: 'chart-fallback-multi',
    route: missingRoute,
    outline: multiOutline,
    slideIndex: 0,
    slideSpec,
    brief: { background: '', notes: '', files: [] },
    jsonGenerator: async <T>(_systemPrompt: string, userContent: string | { staticPrefix: string; dynamicSuffix: string }) => {
      capturedDynamic = typeof userContent === 'string' ? userContent : userContent.dynamicSuffix;
      return { sectionHtml: '<section data-layout="auto"><h1>收入趋势概览</h1><p>稳步增长</p></section>' } as unknown as T;
    },
  });
  assert.match(fallbackRes.sectionHtml, /收入趋势概览/);
  assert.match(capturedDynamic, /数据可视化降级说明/);
  assert.match(capturedDynamic, /严禁虚构缺失数字/);

  // Explicit single-slide (allowChartMissingFallback: false) -> still throws route.error
  await assert.rejects(
    () =>
      generateStudioSlide({
        projectId: 'chart-fallback-single',
        route: missingRoute,
        allowChartMissingFallback: false,
        outline: { ...multiOutline, slides: [slideSpec] },
        slideIndex: 0,
        slideSpec,
        brief: { background: '', notes: '', files: [] },
      }),
    /当前数据缺少季度明细表/,
  );
});

test('Log-audit #69: tool hardening (newline unescaping, JSON arg coercion, projectName fallback, patch_outline empty guard, write_slide html alias & chromeWarnings, tool-surface slimming, Keynote minimal chapter)', async () => {
  // 1. Helper unit checks
  assert.equal(normalizeEscapedMarkdownNewlines('- 第一条\\n- 第二条\\r\\n- 第三条'), '- 第一条\n- 第二条\n- 第三条');
  assert.equal(normalizeEscapedMarkdownNewlines('- 已含真实换行\n- 代码含 literal \\n'), '- 已含真实换行\n- 代码含 literal \\n');
  assert.deepEqual(coerceJsonArg<number[]>('[1,2,3]', 'array'), [1, 2, 3]);
  assert.deepEqual(coerceJsonArg<{ a: number }>('{"a":1}', 'object'), { a: 1 });
  assert.equal(coerceJsonArg('{bad json', 'object'), undefined);
  assert.equal(coerceJsonArg('[1,2]', 'object'), undefined);

  // 2. Keynote minimal chapter bypasses 3-card chapter fixed frame; solution-pitch chapter keeps it
  const keynoteChapter: StudioOutlineSlide = {
    id: 'ch1',
    chapter: '第一幕',
    title: '算力拐点已至',
    layoutId: 'chapter',
    conclusion: '',
    pointsMarkdown: '- 引出核心转折',
    visualBrief: '极简大字转场',
    speakerIntent: '',
    budgetSec: 15,
  };
  assert.equal(isKeynoteMinimalChapter(keynoteChapter, 'keynote-speech'), true);
  assert.equal(isKeynoteMinimalChapter(keynoteChapter, 'solution-pitch'), false);
  assert.equal(
    canUseFixedFrameForSlide({
      styleId: 'cobalt-white',
      playbookId: 'keynote-speech',
      slideSpec: keynoteChapter,
      brief: { background: '', notes: '', files: [] },
    }),
    false,
  );
  assert.equal(
    canUseFixedFrameForSlide({
      styleId: 'cobalt-white',
      playbookId: 'solution-pitch',
      slideSpec: keynoteChapter,
      brief: { background: '', notes: '', files: [] },
    }),
    true,
  );

  // 3. Tool-surface slimming & prompt directives
  const projNoMedia: StudioProject = {
    id: 'tool-slim-1',
    title: '新方案',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    deckVersion: 1,
    phase: 'intake',
    brief: { background: '做一个演讲 Keynote', notes: '', files: [] },
    slides: [],
    revisions: {},
    messages: [],
  };
  assert.equal(
    getActiveStudioAgentTools(projNoMedia).some((t) => t.name === 'inspect_uploaded_media'),
    false,
    'inspect_uploaded_media must be hidden when 0 uploaded media exist',
  );
  const projWithMedia: StudioProject = {
    ...projNoMedia,
    uploadedImages: [{ id: 'img-1', name: 'shot.png', assetRelPath: 'assets/shot.png' }],
  };
  assert.equal(
    getActiveStudioAgentTools(projWithMedia).some((t) => t.name === 'inspect_uploaded_media'),
    true,
    'inspect_uploaded_media must appear when uploaded media exist',
  );
  const mockHost: StudioAgentHost = {
    project: projNoMedia,
    saveProject: async () => {},
    writeDeckAndSyncCanvas: async () => {},
    pushRevision: () => {},
    focusSlide: () => {},
    setProgress: () => {},
    emitStateChanged: async () => {},
    inspectDeck: async () => ({
      report: { checkedAt: new Date().toISOString(), total: 0, ok: true, problems: [], warnings: [], residue: [] },
      slotSizes: {},
    }),
    captureSlideScreenshot: async () => ({
      slideIndex: 0,
      slideLabel: 'P01',
      mimeType: 'image/jpeg',
      base64Jpeg: '',
      width: 1920,
      height: 1080,
    }),
    generateSlotImages: async () => ({ generated: 0, skippedUser: 0 }),
    generateSingleSlideFromSpec: async () => ({ sectionHtml: '<section>ok</section>' }),
  };
  const stage1Directive = buildTurnModeDirective({
    host: mockHost,
    mode: 'chat',
    userPrompt: '帮我写一份大会主题演讲 Keynote',
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
  });
  assert.match(stage1Directive, /\*\*当前体裁单页标题上限\*\*：≤ \d+ 字/);
  const agyCliPrompt = buildCliSystemPrompt(
    { host: mockHost, mode: 'chat', userPrompt: '规划大纲', signal: new AbortController().signal, onTurnUpdate: () => {} },
    'Antigravity CLI',
    true,
  );
  assert.doesNotMatch(agyCliPrompt, /`inspect_uploaded_media`/);
  assert.match(agyCliPrompt, /单次 `write_outline` 最多写入 8 页/);

  // 4. End-to-end tool dispatch: write_outline fallback + newline unescape, patch_outline stringified ops + empty error,
  //    edit_slide stringified edits, write_slide `html` alias + chromeWarnings
  const toolOutputs = new Map<string, Record<string, unknown>>();
  let turn = 0;
  await runStudioAgent({
    engine: 'builtin',
    host: mockHost,
    mode: 'chat',
    userPrompt: '先规划一份测试方案大纲',
    disableSessionReuse: true,
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
    turnRunner: async (_systemPrompt, messages) => {
      for (const m of messages) {
        if (m.role === 'tool') {
          for (const r of m.results) toolOutputs.set(r.callId, r.output);
        }
      }
      turn += 1;
      if (turn === 1) {
        return {
          text: '',
          thinking: '',
          toolCalls: [
            {
              id: 't-write-outline',
              name: 'write_outline',
              args: {
                brandName: '测试组',
                styleId: 'cobalt-white',
                slides: JSON.stringify([
                  { chapter: '封面', title: '智能质检落地实战', layoutId: 'cover', pointsMarkdown: '- 汇报人：测试组' },
                  {
                    chapter: '方案',
                    title: '三步打通自动抽检',
                    layoutId: 'auto',
                    conclusion: '上线两周即可跑通全量质检。',
                    pointsMarkdown: '- 第一步：接入录音\\n- 第二步：规则标红',
                  },
                ]),
              },
            },
          ],
        };
      }
      if (turn === 2) {
        return {
          text: '',
          thinking: '',
          toolCalls: [
            { id: 't-patch-empty', name: 'patch_outline', args: {} },
            {
              id: 't-patch-str',
              name: 'patch_outline',
              args: {
                ops: JSON.stringify([
                  { op: 'update', slideNumber: 2, slide: { pointsMarkdown: '- 改后第一条\\n- 改后第二条' } },
                ]),
              },
            },
          ],
        };
      }
      return { text: '大纲完成。', thinking: '', toolCalls: [] };
    },
  });
  assert.equal(projNoMedia.outline?.projectName, '智能质检落地实战', 'missing projectName should fall back to P01 cover title');
  assert.equal(projNoMedia.outline?.slides[1].pointsMarkdown, '- 改后第一条\n- 改后第二条');
  assert.equal(toolOutputs.get('t-patch-empty')?.ok, false, 'empty patch_outline must return ok: false');
  assert.equal(toolOutputs.get('t-patch-str')?.ok, true, 'stringified ops in patch_outline must succeed');

  // Now attach slides and test edit_slide stringified edits + write_slide `html` alias & chromeWarnings
  projNoMedia.slides = [
    {
      id: projNoMedia.outline!.slides[0].id,
      layoutId: 'cover',
      chapter: '封面',
      title: '智能质检落地实战',
      conclusion: '',
      status: 'done',
      sectionHtml: '<section data-layout="cover"><h1>智能质检落地实战</h1></section>',
      budgetSec: 30,
    },
    {
      id: projNoMedia.outline!.slides[1].id,
      layoutId: 'auto',
      chapter: '方案',
      title: '三步打通自动抽检',
      conclusion: '上线两周即可跑通全量质检。',
      status: 'done',
      sectionHtml: '<section data-layout="auto"><h1>旧文案</h1></section>',
      budgetSec: 60,
    },
  ];
  projNoMedia.phase = 'ready';
  const slideToolOutputs = new Map<string, Record<string, unknown>>();
  let slideTurn = 0;
  await runStudioAgent({
    engine: 'builtin',
    host: mockHost,
    mode: 'chat',
    activeSlideIndex: 1,
    userPrompt: '修改 P02 的标题与版面',
    disableSessionReuse: true,
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
    turnRunner: async (_systemPrompt, messages) => {
      for (const m of messages) {
        if (m.role === 'tool') {
          for (const r of m.results) slideToolOutputs.set(r.callId, r.output);
        }
      }
      slideTurn += 1;
      if (slideTurn === 1) {
        return {
          text: '',
          thinking: '',
          toolCalls: [
            {
              id: 't-edit-str',
              name: 'edit_slide',
              args: {
                slideNumber: 2,
                edits: JSON.stringify([{ oldString: '旧文案', newString: '新文案' }]),
              },
            },
          ],
        };
      }
      if (slideTurn === 2) {
        return {
          text: '',
          thinking: '',
          toolCalls: [
            {
              id: 't-write-alias',
              name: 'write_slide',
              args: {
                slideNumber: 2,
                html: '<section data-layout="auto"><h1>纯重写正文</h1><p>缺少页码与结论条锚点</p></section>',
              },
            },
          ],
        };
      }
      return { text: '已更新 P02。', thinking: '', toolCalls: [] };
    },
  });
  assert.equal(slideToolOutputs.get('t-edit-str')?.ok, true, 'edit_slide must accept JSON-stringified edits');
  const writeOut = slideToolOutputs.get('t-write-alias') as { ok?: boolean; chromeWarnings?: string[] } | undefined;
  assert.equal(writeOut?.ok, true, 'write_slide must accept `html` fallback alias');
  assert.ok(Array.isArray(writeOut?.chromeWarnings) && writeOut.chromeWarnings.length === 2, 'must warn missing page-num & conclusion-bar anchors');
});

test('Log-audit #69: pruneResolvedSlotWarnings clears filled slot warnings and gcUnreferencedProjectAssets prunes tpl-*.jpg only after all AI slots are filled', async () => {
  const proj: StudioProject = {
    id: 'gc-tpl-prune-test',
    title: '配图收口测试',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    deckVersion: 1,
    phase: 'ready',
    brief: { background: '', notes: '', files: [] },
    outline: {
      projectName: '配图收口测试',
      brandName: 'Auro',
      audience: '',
      positioning: '',
      coreBase: '',
      boundaries: [],
      styleId: 'cobalt-white',
      talkSec: 120,
      qaSec: 0,
      slides: [],
    },
    slides: [
      {
        id: 's1',
        layoutId: 'cover',
        chapter: '封面',
        title: '配图收口测试',
        conclusion: '',
        status: 'done',
        sectionHtml:
          '<section data-layout="cover"><image-slot id="slot-cover" placeholder="主图" data-prompt="科技主视觉"></image-slot></section>',
        budgetSec: 30,
      },
    ],
    revisions: {},
    messages: [],
    checkReport: {
      checkedAt: new Date().toISOString(),
      total: 1,
      ok: true,
      problems: [],
      residue: [],
      warnings: [
        { slide: 1, label: 'P01', why: '配图槽位尚未生成图片', text: 'slot-cover' },
        { slide: 2, label: 'P02', why: '配图槽位为空', text: 'slot-body' },
        { slide: 1, label: 'P01', why: '字号略小', text: 'slot-cover' },
      ],
    },
  };

  // 1. pruneResolvedSlotWarnings removes ONLY the resolved empty-slot warning
  const pruned = pruneResolvedSlotWarnings(proj, ['slot-cover']);
  assert.equal(pruned, 1);
  assert.equal(proj.checkReport?.warnings.length, 2);
  assert.ok(proj.checkReport?.warnings.some((w) => w.text === 'slot-body' && w.why === '配图槽位为空'));
  assert.ok(proj.checkReport?.warnings.some((w) => w.why === '字号略小'));

  // 2. While AI slot `slot-cover` is STILL unfilled, gcUnreferencedProjectAssets must preserve tpl-*.jpg scaffold copies
  const assetsDir = studioAssetsDir(proj.id);
  await mkdir(assetsDir, { recursive: true });
  const tplScaffoldName = 'tpl-cover-img-rlwa.jpg';
  await writeFile(path.join(assetsDir, tplScaffoldName), Buffer.from('tpl-scaffold'));
  const removedBeforeFill = await gcUnreferencedProjectAssets(proj);
  assert.equal(
    removedBeforeFill.includes(`assets/${tplScaffoldName}`),
    false,
    'must keep tpl-* scaffold photo while any AI slot is still unfilled',
  );
  assert.equal(existsSync(path.join(assetsDir, tplScaffoldName)), true);

  // 3. Once all AI slots are filled, unreferenced tpl-* scaffold photo is cleanly pruned
  await writeFile(path.join(assetsDir, 'slot-cover-gen.jpg'), Buffer.from('real-img'));
  proj.slides[0].sectionHtml =
    '<section data-layout="cover"><image-slot id="slot-cover" src="assets/slot-cover-gen.jpg" placeholder="主图" data-prompt="科技主视觉"></image-slot></section>';
  const removedAfterFill = await gcUnreferencedProjectAssets(proj);
  assert.ok(
    removedAfterFill.includes(`assets/${tplScaffoldName}`),
    'must prune unreferenced tpl-* scaffold photo once all AI slots are filled',
  );
  assert.equal(existsSync(path.join(assetsDir, tplScaffoldName)), false);
  assert.equal(existsSync(path.join(assetsDir, 'slot-cover-gen.jpg')), true, 'referenced generated asset must stay');
});

// ── Audit & Release Regressions: Undo/Rail/Delete, Quit/Video/Sidecar, Prep/Sync Contracts ──

const studioServiceRepoRoot = path.resolve(__dirname, '..');

async function loadTranspiledStudioFrontendModule<T>(relPath: string): Promise<T> {
  const fullPath = path.join(studioServiceRepoRoot, relPath);
  const src = await readFile(fullPath, 'utf8');
  const transpiled = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: fullPath,
  }).outputText;
  const mod = { exports: {} as T };
  const fn = new Function('exports', 'require', 'module', '__filename', '__dirname', transpiled);
  fn(mod.exports, rendererRequire(require), mod, fullPath, path.dirname(fullPath));
  return mod.exports;
}

function makeServiceAuditProject(id: string, styleId: StudioOutline['styleId'] = 'azure-white'): StudioProject {
  const slides: StudioSlide[] = [1, 2, 3].map((n) => ({
    id: `slide-${n}`,
    layoutId: 'cards-5',
    chapter: `第${n}章`,
    title: `页面标题 ${n}`,
    conclusion: `结论 ${n}`,
    status: 'done',
    sectionHtml: `<section ${SLIDE_ID_ATTR}="slide-${n}" data-layout="cards-5"><h1>页面标题 ${n}</h1><p>原始文案 ${n}</p></section>`,
    cards: cardsFor(`第${n}页初始`),
    budgetSec: 60,
  }));
  return {
    id,
    title: '审计回归测试方案',
    phase: 'ready',
    createdAt: '2026-12-01T08:00:00.000Z',
    updatedAt: '2026-12-01T08:00:00.000Z',
    deckVersion: 1,
    brief: { background: '背景说明', notes: '', files: [] },
    outline: {
      projectName: '审计回归测试方案',
      audience: '技术委员会',
      positioning: '定位说明',
      coreBase: '核心底座',
      boundaries: [],
      styleId,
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
    },
    slides,
    messages: [],
    revisions: {},
  };
}

function makeServiceAuditHost(project: StudioProject): StudioAgentHost {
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
    saveProject: async () => { await saveStudioProject(project); },
    writeDeckAndSyncCanvas: async () => { await writeDeckHtmlFromProject(project); },
    pushRevision: () => {},
    focusSlide: () => {},
    setProgress: () => {},
    emitStateChanged: async () => {},
    generateSingleSlideFromSpec: async ({ slideIndex, slideSpec }) => ({
      sectionHtml: `<section data-layout="${slideSpec.layoutId}"><h1>${slideSpec.title}</h1><p>single-${slideIndex + 1}</p></section>`,
      cards: cardsFor(`单页生成 ${slideIndex + 1}`),
    }),
    inspectDeck: async () => ({ report: defaultReport, slotSizes: {} }),
    captureSlideScreenshot: async () => ({
      mimeType: 'image/jpeg',
      base64Jpeg: 'AAAA',
      width: 1920,
      height: 1080,
      slideLabel: 'P01',
    }),
    generateSlotImages: async () => ({ generated: 0, skippedUser: 0 }),
  };
}

async function withIsolatedServiceRoots<T>(
  prefix: string,
  fn: (dirs: { root: string; decks: string; studio: string }) => Promise<T>,
): Promise<T> {
  const prevDeck = process.env.DECK_TEST_ROOT;
  const prevStudio = process.env.STUDIO_TEST_ROOT;
  const root = await mkdtemp(path.join(tmpRoot, prefix));
  const decks = path.join(root, 'decks');
  const studio = path.join(root, 'studio');
  await Promise.all([mkdir(decks, { recursive: true }), mkdir(studio, { recursive: true })]);
  process.env.DECK_TEST_ROOT = decks;
  process.env.STUDIO_TEST_ROOT = studio;
  try {
    return await fn({ root, decks, studio });
  } finally {
    if (prevDeck === undefined) delete process.env.DECK_TEST_ROOT;
    else process.env.DECK_TEST_ROOT = prevDeck;
    if (prevStudio === undefined) delete process.env.STUDIO_TEST_ROOT;
    else process.env.STUDIO_TEST_ROOT = prevStudio;
  }
}

function makeReleaseCards(
  script: string,
  headline = '核心定调',
  timingStamp?: { forSec?: number; forChars?: number },
): SlideCards {
  return {
    guidance: {
      headline,
      flow: ['先给结论', '再讲依据'],
      keyFacts: ['核心指标 99.9%'],
      transition: '接着看下一页',
    },
    verbatim: {
      script,
      ...(timingStamp?.forSec !== undefined ? { forSec: timingStamp.forSec } : {}),
      ...(timingStamp?.forChars !== undefined ? { forChars: timingStamp.forChars } : {}),
    },
  };
}

function makeReleaseDeck(id: string, slides: DeckSlide[], opts?: Partial<Deck>): Deck {
  ensureDeckSlideIds(slides);
  return {
    id,
    name: '季度汇报.pptx',
    sourcePath: path.join(process.env.DECK_TEST_ROOT || tmpRoot, `${id}.pptx`),
    model: 'test-model',
    updatedAt: '2026-12-16T00:00:00.000Z',
    slides,
    timing: makeTiming(slides, 300, 60),
    ...opts,
  };
}

function makeReleaseStudioSlide(
  id: string,
  title: string,
  budgetSec: number,
  opts?: Partial<StudioSlide>,
): StudioSlide {
  return {
    id,
    chapter: '核心章节',
    title,
    conclusion: `${title}结论`,
    layoutId: 'auto',
    budgetSec,
    sectionHtml: `<section data-studio-slide-id="${id}"><h1>${title}</h1><p>${title}正文要点说明内容。</p></section>`,
    cards: makeReleaseCards(`${title}默认口播讲稿内容。`, title, { forSec: budgetSec, forChars: 340 }),
    status: 'done',
    ...opts,
  };
}

async function createSavedReleaseProject(
  id: string,
  slides: StudioSlide[],
  opts?: Partial<StudioProject>,
): Promise<StudioProject> {
  const project: StudioProject = {
    id,
    kind: 'deck',
    title: '智慧医院升级方案',
    createdAt: '2026-12-16T00:00:00.000Z',
    updatedAt: '2026-12-16T00:00:00.000Z',
    phase: 'ready',
    deckVersion: 1,
    brief: { background: '面向院领导汇报', notes: '强调零停机与合规审计', files: [] },
    outline: {
      projectName: '智慧医院升级方案',
      audience: '院领导',
      positioning: '私有化可控 AI 底座',
      coreBase: '医院临床数据与安全审计底座',
      styleId: 'tech-blue',
      brandName: 'Auro',
      talkSec: 600,
      qaSec: 180,
      boundaries: ['不现场承诺定制价格'],
      slides: slides.map((s) => ({
        id: s.id,
        chapter: s.chapter,
        title: s.title,
        layoutId: s.layoutId,
        conclusion: s.conclusion,
        pointsMarkdown: '- 核心要点',
        visualBrief: '清晰图表',
        speakerIntent: '讲清价值',
        budgetSec: s.budgetSec,
      })),
    },
    slides,
    revisions: {},
    messages: [],
    ...opts,
  };
  await saveStudioProject(project);
  return project;
}

test('P0-1: undoAgentTurn detects post-turn manual script/budget/outline edits via stateRevision and preserves untouched slides', async () => {
  const project = makeServiceAuditProject('p01_undo_state_rev');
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
              toolCalls: [{
                id: 'p01-edit-1',
                name: 'edit_slide',
                args: { slideNumber: 1, edits: [{ oldString: '原始文案 1', newString: 'Agent 修改文案 1' }] },
              }],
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

  const viewImmediately = (await svc.state()).project!;
  assert.deepEqual(viewImmediately.undoableTurns?.[assistantMsg.id], { changedSlides: 1 });

  const deckVersionBeforeManual = project.deckVersion;
  await svc.updateSlideCards(1, cardsFor('第2页手改讲稿'));
  await svc.updateSlideBudget(1, 120);
  const nextOutline = JSON.parse(JSON.stringify(project.outline!)) as StudioOutline;
  nextOutline.slides[1].conclusion = '手改大纲结论 2';
  await svc.saveOutline(nextOutline);

  assert.equal(project.deckVersion, deckVersionBeforeManual);
  const viewAfterManual = (await svc.state()).project!;
  assert.equal(viewAfterManual.undoableTurns?.[assistantMsg.id]?.diverged, true);

  const undone = await svc.undoAgentTurn(assistantMsg.id);
  assert.equal(undone, true);
  assert.ok(project.slides[0].sectionHtml.includes('原始文案 1'));
  assert.equal(project.slides[1].cards?.verbatim.script, '第2页手改讲稿 的口播稿');
  assert.equal(project.slides[1].budgetSec, 120);
  assert.equal(project.outline?.slides[1].conclusion, '手改大纲结论 2');
});

test('P0-2: applyRailMutation preserves pending ungenerated outline slides and outline writes match by slide.id', async () => {
  const project = makeServiceAuditProject('p02_outline_id_match');
  const pendingA = {
    id: 'pending-a', chapter: '待生章 A', title: '待生页 A', layoutId: 'auto',
    conclusion: '待生结论 A', pointsMarkdown: '- 待生要点 A', visualBrief: '', speakerIntent: '', budgetSec: 90,
  };
  const pendingB = {
    id: 'pending-b', chapter: '待生章 B', title: '待生页 B', layoutId: 'auto',
    conclusion: '待生结论 B', pointsMarkdown: '- 待生要点 B', visualBrief: '', speakerIntent: '', budgetSec: 75,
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

  await svc.updateSlideBudget(1, 150);
  assert.equal(project.outline!.slides.find((s) => s.id === 'pending-a')?.budgetSec, 90);
  assert.equal(project.outline!.slides.find((s) => s.id === 'slide-2')?.budgetSec, 150);

  await svc.applyPrepWriteback(project.id, { budgetsBySlideId: { 'slide-3': 180 } });
  assert.equal(project.outline!.slides.find((s) => s.id === 'slide-2')?.budgetSec, 150);
  assert.equal(project.outline!.slides.find((s) => s.id === 'slide-3')?.budgetSec, 180);
  assert.equal(project.outline!.slides.find((s) => s.id === 'pending-a')?.budgetSec, 90);

  await svc.rebalanceTalkTiming(360, false);
  assert.equal(project.outline!.slides.find((s) => s.id === 'pending-a')?.budgetSec, 90);
  assert.equal(project.outline!.slides.find((s) => s.id === 'pending-b')?.budgetSec, 75);
  assert.equal(project.outline!.slides.find((s) => s.id === 'slide-2')?.budgetSec, project.slides[1].budgetSec);

  const nextSections = project.slides.map((s, idx) =>
    idx === 1 ? s.sectionHtml.replace('<section ', '<section data-deck-skip ') : s.sectionHtml,
  );
  await svc.applyRailMutation(nextSections, { op: 'skip', index: 1 });
  assert.deepEqual(project.outline!.slides.map((s) => s.id), ['slide-1', 'pending-a', 'slide-2', 'slide-3', 'pending-b']);
  assert.equal(project.outline!.slides.find((s) => s.id === 'slide-2')?.skip, true);
  assert.equal(project.outline!.slides.find((s) => s.id === 'pending-a')?.skip, undefined);

  const host = makeServiceAuditHost(project);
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
              id: 'p02-ws', name: 'write_slide',
              args: { slideNumber: 2, title: '改写后标题 2', conclusion: '改写后结论 2', sectionHtml: '<section data-layout="cards-5"><h1>改写后标题 2</h1></section>' },
            },
            { id: 'p02-skip', name: 'manage_slides', args: { action: 'toggle_skip', slideNumber: 2 } },
            { id: 'p02-scripts', name: 'edit_slide_scripts', args: { updates: [{ slideNumber: 2, budgetSec: 110, script: '更新后的第2页口播稿' }] } },
            { id: 'p02-dup', name: 'manage_slides', args: { action: 'duplicate', slideNumber: 2, title: '复制的第2页' } },
          ],
        };
      }
      return { text: '全部更新完成', thinking: '', toolCalls: [] };
    },
  });

  const pendingAfter = project.outline!.slides.find((s) => s.id === 'pending-a')!;
  assert.equal(pendingAfter.title, '待生页 A');
  assert.equal(pendingAfter.budgetSec, 90);
  assert.equal(pendingAfter.skip, undefined);
  const slide2Outline = project.outline!.slides.find((s) => s.id === 'slide-2')!;
  assert.equal(slide2Outline.title, '改写后标题 2');
  assert.equal(slide2Outline.conclusion, '改写后结论 2');
  assert.equal(slide2Outline.budgetSec, 110);
  assert.equal(slide2Outline.skip, false);
  const slide2Idx = project.outline!.slides.findIndex((s) => s.id === 'slide-2');
  assert.equal(project.outline!.slides[slide2Idx + 1].title, '复制的第2页');
  assert.ok(project.outline!.slides.some((s) => s.id === 'pending-b'));
});

test('P0-3: deleteProject serializes with asset/session ops, blocks zombie dir resurrection, and invalidates stale openProject', async () => {
  const svc = new StudioService();
  const projA = await svc.createProject('项目 A');
  const projB = await svc.createProject('项目 B');
  assert.equal(svc.project?.id, projB.id);

  const openPromise = svc.openProject(projA.id);
  const projC = await svc.createProject('项目 C');
  await openPromise;
  assert.equal(svc.project?.id, projC.id);

  await svc.openProject(projA.id);
  assert.equal(svc.project?.id, projA.id);

  const imgPath = path.join(tmpRoot, 'sample-p03.png');
  const pngBytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  );
  await writeFile(imgPath, pngBytes);

  await Promise.all([
    svc.attachUploadedImages([{ filePath: imgPath, name: 'sample.png' }]),
    svc.deleteProject(projA.id),
    svc.createChatSession('迟到会话'),
  ]);

  assert.equal(existsSync(studioProjectDir(projA.id)), false);
  assert.notEqual(svc.project?.id, projA.id);

  await saveStudioProject(projA);
  assert.equal(existsSync(studioProjectDir(projA.id)), false);
  assert.equal(await loadStudioProject(projA.id), null);
});

test('P1-13 & P2-2: cross-project exportPdf failure rethrows without polluting open chat; failed rewriteSlideCards & no-op pushRevision preserve revisions/redoStacks', async () => {
  const projA = makeServiceAuditProject('p13_export_proj_a');
  const projB = makeServiceAuditProject('p13_export_proj_b');
  await writeDeckHtmlFromProject(projA);
  await writeDeckHtmlFromProject(projB);

  const svc = new StudioService({
    pdfExporter: async () => { throw new Error('模拟 PDF 渲染失败'); },
  });
  svc.project = projB;

  const msgCountBefore = projB.messages.length;
  await assert.rejects(() => svc.exportPdf(path.join(tmpRoot, 'out-p13.pdf'), projA.id), /模拟 PDF 渲染失败/);
  assert.equal(projB.messages.length, msgCountBefore);
  assert.equal(svc.isRunning, false);

  const revProj = makeServiceAuditProject('p22_revision_safety');
  revProj.slides[0].sectionHtml = extractLayoutSection('azure-white', 'cards-5', { label: '01 初始页', slotPrefix: 'p01' });
  await writeDeckHtmlFromProject(revProj);

  const svcRev = new StudioService({
    cardsRewriter: async () => { throw new Error('LLM 暂时不可用'); },
  });
  svcRev.project = revProj;
  assert.equal(await svcRev.rewriteSlideCards(0, 'shorten'), false);
  assert.equal(revProj.scriptRevisions?.['slide-1']?.length ?? 0, 0);

  const origHtml = revProj.slides[0].sectionHtml;
  await svcRev.updateSectionHtml(0, origHtml.replace('01 初始页', '01 改动页'), '手动改字');
  assert.equal(await svcRev.undoSlide(0), true);
  assert.equal((await svcRev.state()).project!.redoCounts?.['slide-1'], 1);

  const revs = revProj.revisions['slide-1'] ?? [];
  revs.push({
    revId: 'r-same-top',
    createdAt: new Date().toISOString(),
    reason: '同内容快照',
    layoutId: revProj.slides[0].layoutId,
    sectionHtml: revProj.slides[0].sectionHtml,
  });
  revProj.revisions['slide-1'] = revs;
  await svcRev.updateSectionHtml(0, revProj.slides[0].sectionHtml, '无变更保存');
  assert.equal((await svcRev.state()).project!.redoCounts?.['slide-1'], 1);
});

test('P1-11 & P1-19 & P1-28: StudioService awaits non-slideJob quit teardown, rolls back applyTweaks on non-abort error, repairs poisoned video files, defers mid-run poster save, and prunes orphaned revisions', async () => {
  let runSettled = false;
  let releaseAgent!: () => void;
  const agentStarted = new Promise<void>((resolve) => { releaseAgent = resolve; });
  const svcQuit = new StudioService({
    agentRunner: async (params) => {
      releaseAgent();
      await new Promise<void>((resolve) => {
        params.signal.addEventListener('abort', () => setTimeout(resolve, 30), { once: true });
      });
      runSettled = true;
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    },
  });
  const quitProj = makeServiceAuditProject('quit_non_slidejob_01');
  await saveStudioProject(quitProj);
  svcQuit.project = quitProj;

  const chatPromise = svcQuit.sendChat({ prompt: '润色整份大纲' });
  await agentStarted;
  assert.equal(svcQuit.isRunning, true);
  await svcQuit.suspendSlideJobOnQuit(2_000);
  assert.equal(runSettled, true);
  assert.equal(svcQuit.isRunning, false);
  await chatPromise;

  const svcRollback = new StudioService({
    scaffoldEnsurer: async () => { throw new Error('模拟磁盘写入失败'); },
  });
  const rbProj = makeServiceAuditProject('apply_tweaks_rollback_01', 'azure-white');
  await writeDeckHtmlFromProject(rbProj);
  svcRollback.project = rbProj;

  await svcRollback.applyTweaks({ styleId: 'ocean-vermilion', brandName: '新品牌名', projectName: '新方案名' });
  assert.equal(rbProj.title, '审计回归测试方案');
  assert.equal(rbProj.outline?.styleId, 'azure-white');
  assert.equal(rbProj.outline?.brandName, 'Auro');
  assert.equal(rbProj.outline?.projectName, '审计回归测试方案');

  const vidProj = makeServiceAuditProject('video_atomic_repair_01');
  vidProj.slides[0].sectionHtml = '<section data-layout="cover"><h1>视频</h1><image-slot id="hero" placeholder="主视觉"></image-slot></section>';
  await writeDeckHtmlFromProject(vidProj);
  const svcVid = new StudioService();
  svcVid.project = vidProj;

  const validVideoBytes = Buffer.from('00000018ftypmp42valid-video-payload-bytes', 'utf8');
  const digest = createHash('sha256').update(validVideoBytes).digest('hex').slice(0, 16);
  const poisonedPath = path.join(studioAssetsDir(vidProj.id), `video-${digest}.mp4`);
  await mkdir(path.dirname(poisonedPath), { recursive: true });
  await writeFile(poisonedPath, Buffer.alloc(0));

  const staged = await svcVid.stageSlotVideoBytes('hero', 'demo.mp4', validVideoBytes);
  assert.ok(staged);
  assert.equal(staged.copiedFresh, true);
  assert.equal((await stat(poisonedPath)).size, validVideoBytes.length);
  assert.deepEqual(await readFile(poisonedPath), validVideoBytes);

  let resumePosterRun!: () => void;
  let markPosterRunStarted!: () => void;
  const posterRunStarted = new Promise<void>((resolve) => { markPosterRunStarted = resolve; });
  const svcPoster = new StudioService({
    agentRunner: async () => {
      markPosterRunStarted();
      await new Promise<void>((r) => { resumePosterRun = r; });
      return { id: 'msg-poster-1', role: 'assistant', createdAt: new Date().toISOString(), text: '完成' };
    },
  });
  const p = makeServiceAuditProject('poster_defer_01');
  p.uploadedVideos = [
    { id: 'vid-1', name: 'demo.mp4', assetRelPath: 'assets/video-0000000000000000.mp4', sizeBytes: 100, sha256: '0'.repeat(64) },
  ];
  await saveStudioProject(p);
  svcPoster.project = p;

  const turnP = svcPoster.sendChat({ prompt: '分析结构' });
  await posterRunStarted;
  const revDuringRun = p.stateRevision;
  const ok = await svcPoster.saveUploadedVideoPoster(
    'vid-1',
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    12.4,
    p.id,
  );
  assert.equal(ok, true);
  assert.equal(p.uploadedVideos[0].posterRelPath, undefined);
  assert.equal(p.stateRevision, revDuringRun);

  resumePosterRun();
  await turnP;
  for (let i = 0; i < 40 && !p.uploadedVideos[0].posterRelPath; i++) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(p.uploadedVideos[0].posterRelPath);
  assert.equal(p.uploadedVideos[0].durationSec, 12.4);

  const gcProj = makeServiceAuditProject('revision_gc_01');
  gcProj.revisions = {
    'slide-1': [{ revId: 'r1', createdAt: new Date().toISOString(), reason: 'edit', layoutId: 'cover', sectionHtml: '<section>1</section>' }],
    deleted_slide_x: [{ revId: 'r2', createdAt: new Date().toISOString(), reason: 'old', layoutId: 'auto', sectionHtml: '<section>dead</section>' }],
  };
  gcProj.scriptRevisions = {
    'slide-2': [{ revId: 'sr1', createdAt: new Date().toISOString(), reason: 'edit', cards: cardsFor('live') }],
    deleted_slide_y: [{ revId: 'sr2', createdAt: new Date().toISOString(), reason: 'old', cards: cardsFor('dead') }],
  };
  assert.equal(pruneOrphanedProjectRevisions(gcProj), 2);
  await saveStudioProject(gcProj);
  const reloaded = await loadStudioProject(gcProj.id);
  assert.ok(reloaded?.revisions['slide-1']);
  assert.equal(reloaded?.revisions.deleted_slide_x, undefined);
  assert.ok(reloaded?.scriptRevisions?.['slide-2']);
  assert.equal(reloaded?.scriptRevisions?.deleted_slide_y, undefined);
});

test('P1-19 & P1-21: readGuestMessage validates variants strictly, studio-guest pick-slot emits media=video/image, and verifyAndCommitStagedVideo discards on commit failure', async () => {
  const proto = await loadTranspiledStudioFrontendModule<{
    readGuestMessage: (data: unknown) => Record<string, unknown> | null;
  }>('src/prep/studio/protocol.ts');

  assert.deepEqual(proto.readGuestMessage({ __studio: true, type: 'present-exit' }), { type: 'present-exit' });
  assert.deepEqual(proto.readGuestMessage({ __studio: true, type: 'present-blackout' }), { type: 'present-blackout' });
  assert.deepEqual(
    proto.readGuestMessage({ __studio: true, type: 'pick-slot', slotId: 'vid-1', media: 'video', slideIndex: 1 }),
    { type: 'pick-slot', slotId: 'vid-1', media: 'video', slideIndex: 1 },
  );

  assert.equal(proto.readGuestMessage({ __studio: true, type: 'pick-slot', slotId: '' }), null);
  assert.equal(proto.readGuestMessage({ __studio: true, type: 'pick-slot', slotId: 'a', media: 'audio' }), null);
  assert.equal(proto.readGuestMessage({ __studio: true, type: 'ready', index: '0', total: 3 }), null);
  assert.equal(proto.readGuestMessage({ __studio: true, type: 'slidechange', index: -1, total: 3 }), null);
  assert.equal(proto.readGuestMessage({ __studio: true, type: 'section-edited', slideIndex: 0, sectionHtml: 123 }), null);
  assert.equal(proto.readGuestMessage({ __studio: true, type: 'deck-mutated', sections: ['ok', 42] }), null);
  assert.equal(proto.readGuestMessage({ __studio: true, type: 'write-sidecar', file: '', content: '{}' }), null);
  assert.equal(proto.readGuestMessage({ __studio: true, type: 'undo-slide', slideIndex: 1.5 }), null);

  const guestSrc = await readFile(path.join(studioServiceRepoRoot, 'resources/ppt-studio/runtime/studio-guest.js'), 'utf8');
  const posted: Array<Record<string, unknown>> = [];
  const docListeners = new Map<string, Array<(e: unknown) => void>>();
  const winListeners = new Map<string, Array<(e: unknown) => void>>();

  const mockSection = { tagName: 'SECTION', querySelectorAll: () => [] };
  const makeSlotEl = (id: string, attrs: Record<string, string>, isVideo?: boolean) => ({
    id,
    tagName: 'IMAGE-SLOT',
    closest: (sel: string) => (sel === 'section' ? mockSection : null),
    getAttribute: (k: string) => attrs[k] ?? null,
    ...(isVideo !== undefined ? { isVideoSlot: () => isVideo } : {}),
  });

  const sandbox: Record<string, unknown> = {
    console,
    setTimeout: () => 0,
    clearTimeout: () => {},
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    URLSearchParams,
    location: { search: '' },
    getComputedStyle: () => ({}),
    NodeFilter: { SHOW_TEXT: 4 },
    customElements: { get: () => undefined, whenDefined: () => new Promise(() => {}) },
    MutationObserver: class { observe() {} disconnect() {} },
    document: {
      readyState: 'complete',
      documentElement: { style: {}, setAttribute() {}, removeAttribute() {}, getAttribute: () => null },
      head: { appendChild() {} },
      body: { style: {}, appendChild() {}, querySelectorAll: () => [] },
      createElement: () => ({ id: '', textContent: '', style: {}, setAttribute() {}, removeAttribute() {}, appendChild() {} }),
      getElementById: () => null,
      querySelector: () => ({
        index: 0, children: [mockSection], querySelectorAll: () => [mockSection],
        addEventListener() {}, setAttribute() {}, removeAttribute() {},
      }),
      querySelectorAll: () => [mockSection],
      addEventListener: (ev: string, fn: (e: unknown) => void) => {
        const list = docListeners.get(ev) ?? [];
        list.push(fn);
        docListeners.set(ev, list);
      },
    },
    window: null as unknown,
  };
  sandbox.window = {
    parent: { postMessage: (msg: Record<string, unknown>) => posted.push(msg) },
    postMessage: () => {},
    addEventListener: (ev: string, fn: (e: unknown) => void) => {
      const list = winListeners.get(ev) ?? [];
      list.push(fn);
      winListeners.set(ev, list);
    },
    omelette: {},
  };
  vm.runInNewContext(guestSrc, sandbox);

  const pickHandlers = docListeners.get('image-slot:pick') ?? [];
  assert.ok(pickHandlers.length > 0);

  posted.length = 0;
  pickHandlers[0]({
    target: makeSlotEl('slot-vid', { media: 'video', src: 'assets/demo.mp4', placeholder: '演示视频' }, true),
    detail: { id: 'slot-vid' },
  });
  const vidPick = posted.find((m) => m.type === 'pick-slot');
  assert.ok(vidPick);
  assert.equal(vidPick.slotId, 'slot-vid');
  assert.equal(vidPick.media, 'video');

  posted.length = 0;
  pickHandlers[0]({
    target: makeSlotEl('slot-img', { src: 'assets/hero.png', placeholder: '主图' }, false),
    detail: { id: 'slot-img' },
  });
  const imgPick = posted.find((m) => m.type === 'pick-slot');
  assert.ok(imgPick);
  assert.equal(imgPick.slotId, 'slot-img');
  assert.equal(imgPick.media, 'image');

  const posterMod = await loadTranspiledStudioFrontendModule<{
    verifyAndCommitStagedVideo: (
      staged: { projectId: string; slotId: string; src: string; copiedFresh: boolean },
      hooks: {
        commit: (...args: unknown[]) => Promise<boolean>;
        discard: (projectId: string, relSrc: string, copiedFresh: boolean) => Promise<void>;
        onError: (msg: string) => void;
        extract?: () => Promise<{ ok: true; posterDataUrl: string; durationSec: number; width: number; height: number }>;
      },
    ) => Promise<boolean>;
  }>('src/prep/studio/videoPoster.ts');

  const discarded: Array<[string, string, boolean]> = [];
  const okFalse = await posterMod.verifyAndCommitStagedVideo(
    { projectId: 'p1', slotId: 'slot-1', src: 'assets/video-0123456789abcdef.mp4', copiedFresh: true },
    {
      extract: async () => ({ ok: true, posterDataUrl: 'data:image/jpeg;base64,AA==', durationSec: 10, width: 1280, height: 720 }),
      commit: async () => false,
      discard: async (pid, rel, fresh) => { discarded.push([pid, rel, fresh]); },
      onError: () => {},
    },
  );
  assert.equal(okFalse, false);
  assert.deepEqual(discarded, [['p1', 'assets/video-0123456789abcdef.mp4', true]]);

  discarded.length = 0;
  await assert.rejects(
    () =>
      posterMod.verifyAndCommitStagedVideo(
        { projectId: 'p2', slotId: 'slot-2', src: 'assets/video-fedcba9876543210.mp4', copiedFresh: true },
        {
          extract: async () => ({ ok: true, posterDataUrl: 'data:image/jpeg;base64,AA==', durationSec: 5, width: 1280, height: 720 }),
          commit: async () => { throw new Error('commit ipc failed'); },
          discard: async (pid, rel, fresh) => { discarded.push([pid, rel, fresh]); },
          onError: () => {},
        },
      ),
    /commit ipc failed/,
  );
  assert.deepEqual(discarded, [['p2', 'assets/video-fedcba9876543210.mp4', true]]);
});

test('P1-13 & P1-15 & P1-25: exportPdf syncs stale deck HTML, writeSidecar/image-slot reloadFromDisk preserve dirty writes, and updateSlotPrompt enforces expectedProjectId', async () => {
  // P1-13: stale deck/index.html resynced before exportPdf
  const staleProj = makeServiceAuditProject('p1_13_stale_html');
  staleProj.slides = [
    {
      id: 's1', layoutId: 'cover', chapter: '一', title: '最新标题-2026', conclusion: '同步校验',
      status: 'done', budgetSec: 60, sectionHtml: '<section data-layout="cover"><h1>最新标题-2026</h1></section>',
    },
  ];
  await saveStudioProject(staleProj);
  await writeDeckHtmlFromProject(staleProj);
  await writeFile(
    studioDeckHtmlPath(staleProj.id),
    '<!DOCTYPE html><html><body><deck-stage><section><h1>旧缓存标题</h1></section></deck-stage></body></html>',
    'utf8',
  );

  let exportedHtmlSeen = '';
  const svcPdf = new StudioService({
    pdfExporter: async (studioId, outPath) => {
      exportedHtmlSeen = await readFile(studioDeckHtmlPath(studioId), 'utf8');
      await writeFile(outPath, Buffer.from('%PDF-1.4\n'));
    },
  });
  await svcPdf.openProject(staleProj.id);
  await svcPdf.exportPdf(path.join(tmpRoot, 'p1-13-export.pdf'));
  assert.ok(exportedHtmlSeen.includes('最新标题-2026'));
  assert.ok(!exportedHtmlSeen.includes('旧缓存标题'));

  // P1-15: writeSidecar validation & active-run write without emitChanged + image-slot reloadFromDisk
  const sidecarProj = makeServiceAuditProject('p1_15_sidecar');
  sidecarProj.slides = [
    { id: 's1', layoutId: 'auto', chapter: '一', title: '图位', conclusion: '', status: 'done', budgetSec: 60, sectionHtml: '<section><image-slot id="slot-1"></image-slot></section>' },
  ];
  await saveStudioProject(sidecarProj);
  await writeDeckHtmlFromProject(sidecarProj);

  await assert.rejects(() => writeDeckSidecar(sidecarProj.id, '.image-slots.state.json', '{not-json'), /valid JSON/);
  await assert.rejects(() => writeDeckSidecar(sidecarProj.id, '.image-slots.state.json', '[1,2,3]'), /root must be an object/);
  const oversized = `{"k":"${'a'.repeat(MAX_DECK_SIDECAR_BYTES + 16)}"}`;
  await assert.rejects(() => writeDeckSidecar(sidecarProj.id, '.image-slots.state.json', oversized), /50 MB/);

  const svcSide = new StudioService();
  await svcSide.openProject(sidecarProj.id);
  let emittedDuringRun = 0;
  svcSide.on('state-changed', () => { emittedDuringRun += 1; });
  (svcSide as unknown as { running: boolean }).running = true;
  const payload = JSON.stringify({ 'slot-1': { u: 'data:image/webp;base64,AAAA', s: 1.2, x: 0, y: 0 } });
  await svcSide.writeSidecar('.image-slots.state.json', payload, sidecarProj.id);
  (svcSide as unknown as { running: boolean }).running = false;
  assert.equal(await readFile(path.join(studioDeckDir(sidecarProj.id), '.image-slots.state.json'), 'utf8'), payload);
  assert.equal(emittedDuringRun, 0);

  const imageSlotSrc = await readFile(path.join(studioServiceRepoRoot, 'resources/ppt-studio/runtime/image-slot.js'), 'utf8');
  let fetchPayload: Record<string, unknown> = { 'slot-1': 'data:image/webp;base64,OLD', 'slot-2': 'data:image/webp;base64,DISK2' };
  let resolveWrite!: () => void;
  interface SlotStoreHarness {
    load: () => Promise<void>;
    setSlot: (id: string, val: unknown) => void;
    getSlot: (id: string) => unknown;
    reloadFromDisk: () => Promise<void>;
  }
  const instrumented = imageSlotSrc.replace(
    "document.addEventListener('image-slot:reload-sidecar', () => { void reloadFromDisk(); });",
    `document.addEventListener('image-slot:reload-sidecar', () => { void reloadFromDisk(); });
     globalThis.__testSlotStore = { setSlot, getSlot, reloadFromDisk, load };`,
  );
  const ctx = vm.createContext({
    console, setTimeout, clearTimeout, Promise, Set, Map, URL,
    HTMLElement: class {},
    customElements: { get: () => undefined, define: () => {} },
    window: {
      omelette: { writeFile: () => new Promise<void>((res) => { resolveWrite = res; }) },
      addEventListener: () => {},
    },
    document: { getElementById: () => null, addEventListener: () => {} },
    fetch: async () => ({ ok: true, json: async () => fetchPayload }),
  });
  vm.runInContext(instrumented, ctx);
  const exposedHelper = (ctx as unknown as { __testSlotStore?: SlotStoreHarness }).__testSlotStore!;
  await exposedHelper.load();
  exposedHelper.setSlot('slot-1', { u: 'data:image/webp;base64,INFLIGHT', s: 1.5, x: 0.2, y: -0.1 });
  fetchPayload = { 'slot-1': 'data:image/webp;base64,STALE_ON_DISK', 'slot-3': 'data:image/webp;base64,NEW_FROM_DISK' };
  await exposedHelper.reloadFromDisk();
  assert.deepEqual(JSON.parse(JSON.stringify(exposedHelper.getSlot('slot-1'))), {
    u: 'data:image/webp;base64,INFLIGHT', s: 1.5, x: 0.2, y: -0.1,
  });
  assert.deepEqual(JSON.parse(JSON.stringify(exposedHelper.getSlot('slot-3'))), {
    u: 'data:image/webp;base64,NEW_FROM_DISK', s: 1, x: 0, y: 0,
  });
  resolveWrite();

  // P1-25: updateSlotPrompt enforces expectedProjectId
  const slotProj = makeServiceAuditProject('p1_25_slot_a');
  slotProj.slides = [
    {
      id: 's1', layoutId: 'auto', chapter: '一', title: '配图', conclusion: '',
      status: 'done', budgetSec: 60,
      sectionHtml: '<section data-layout="auto"><image-slot id="slot-a" data-prompt="原始提示词"></image-slot></section>',
    },
  ];
  await saveStudioProject(slotProj);
  await writeDeckHtmlFromProject(slotProj);
  const svcSlot = new StudioService();
  await svcSlot.openProject(slotProj.id);
  await svcSlot.updateSlotPrompt('slot-a', '串项目脏提示词', 'other-project-id');
  assert.ok((await svcSlot.state()).project?.slides[0].sectionHtml.includes('原始提示词'));
  assert.ok(!(await svcSlot.state()).project?.slides[0].sectionHtml.includes('串项目脏提示词'));
  await svcSlot.updateSlotPrompt('slot-a', '正确新提示词', slotProj.id);
  assert.ok((await svcSlot.state()).project?.slides[0].sectionHtml.includes('正确新提示词'));
});

test('P2-19 & P2-21 & P2: atomic style swap, asset/poster GC, upload cap/SVG sanitize, applyTweaks revision/stale, init stale settle, and concurrent non-current writes', async () => {
  const customRoot = path.join(tmpRoot, 'custom-styles-p219');
  setCustomStylesRoot(customRoot);
  try {
    const styleId = 'custom-atomic-swap';
    saveCustomStylePackage({
      styleId, name: '原子包测试', vibe: '现代', suitableFor: '汇报',
      accentColor: '#1A56C2', pageBg: '#FFFFFF', palette: ['#1A56C2', '#FFFFFF'],
      dnaSummary: 'v1', styleMd: '# v1',
      shellHtml: '<!DOCTYPE html><html><head><title>v1</title></head><body><deck-stage></deck-stage></body></html>',
      layouts: [{ meta: { id: 'cover', name: '封面', usage: '', capacity: '', images: '无' }, sectionHtml: '<section><h1>v1</h1></section>' }],
    });
    const styleDirPath = path.join(customRoot, styleId);
    assert.equal(existsSync(path.join(styleDirPath, 'shell.html')), true);
    saveCustomStylePackage({
      styleId, name: '原子包测试 v2', vibe: '现代', suitableFor: '汇报',
      accentColor: '#1A56C2', pageBg: '#FFFFFF', palette: ['#1A56C2', '#FFFFFF'],
      dnaSummary: 'v2', styleMd: '# v2', shellHtml: '',
      layouts: [{ meta: { id: 'cover', name: '封面', usage: '', capacity: '', images: '无' }, sectionHtml: '<section><h1>v2</h1></section>' }],
    });
    assert.equal(existsSync(path.join(styleDirPath, 'shell.html')), false);
  } finally {
    setCustomStylesRoot(null);
  }

  // Asset GC
  const gcProj = makeServiceAuditProject('p2_19_gc');
  gcProj.slides = [{ id: 's1', layoutId: 'auto', chapter: '一', title: '资源', conclusion: '', status: 'done', budgetSec: 60, sectionHtml: '<section data-layout="auto"><img src="assets/keep-slide.png"></section>' }];
  gcProj.outline!.logoAsset = 'assets/keep-logo.svg';
  gcProj.uploadedImages = [{ id: 'u1', name: 'u1.png', assetRelPath: 'assets/keep-upload.png' }];
  gcProj.revisions = { s1: [{ revId: 'r1', createdAt: new Date().toISOString(), reason: 'old', layoutId: 'auto', sectionHtml: '<section><img src="assets/keep-rev.png"></section>' }] };
  const gcAssetsDir = studioAssetsDir(gcProj.id);
  await mkdir(gcAssetsDir, { recursive: true });
  for (const name of ['keep-slide.png', 'keep-logo.svg', 'keep-upload.png', 'keep-rev.png', 'orphan-old.png']) {
    await writeFile(path.join(gcAssetsDir, name), Buffer.from('img'));
  }
  const removed = await gcUnreferencedProjectAssets(gcProj);
  assert.deepEqual(removed, ['assets/orphan-old.png']);
  assert.equal(existsSync(path.join(gcAssetsDir, 'orphan-old.png')), false);
  assert.equal(existsSync(path.join(gcAssetsDir, 'keep-slide.png')), true);
  assert.equal(existsSync(path.join(gcAssetsDir, 'keep-logo.svg')), true);
  assert.equal(existsSync(path.join(gcAssetsDir, 'keep-upload.png')), true);
  assert.equal(existsSync(path.join(gcAssetsDir, 'keep-rev.png')), true);

  // P2-21: applyTweaks records pushRevision and marks aligned cards stale on brand/project rename
  const tweakProj = makeServiceAuditProject('p2_21_tweaks');
  tweakProj.outline!.brandName = '旧品牌名';
  tweakProj.outline!.projectName = '旧项目名称';
  tweakProj.slides = [{
    id: 's1', layoutId: 'auto', chapter: '一', title: '旧品牌名方案', conclusion: '', status: 'done', budgetSec: 60,
    sectionHtml: '<section data-layout="auto"><h1>旧品牌名 · 旧项目名称</h1></section>',
    cards: {
      guidance: { headline: '开场', flow: ['介绍旧品牌名'], keyFacts: [], transition: '' },
      verbatim: { script: '欢迎了解旧品牌名。', forSec: 30, forChars: 9 },
    },
  }];
  stampSlideCardsAligned(tweakProj.slides[0]);
  await saveStudioProject(tweakProj);
  await writeDeckHtmlFromProject(tweakProj);

  const svcTweak = new StudioService();
  await svcTweak.openProject(tweakProj.id);
  await svcTweak.applyTweaks({ brandName: '全新品牌', projectName: '全新方案名称' });
  const updatedProj = (await svcTweak.state()).project!;
  assert.ok(updatedProj.slides[0].sectionHtml.includes('全新品牌'));
  assert.ok((updatedProj.revisions.s1?.length ?? 0) >= 1);
  assert.equal(updatedProj.slides[0].cardsStale, true);

  // Poster GC, 20MB cap, SVG sanitization, init stale settle & concurrent non-current rename/wiki
  await withIsolatedServiceRoots('p2-poster-init-', async () => {
    const svc = new StudioService();
    const project = await svc.createProject('Poster GC 测试', 'azure-white');
    const assetsDir = studioAssetsDir(project.id);
    await mkdir(assetsDir, { recursive: true });
    const videoRel = 'assets/video-0123456789abcdef.mp4';
    const posterRel = 'assets/video-0123456789abcdef-poster.jpg';
    const videoPath = path.join(studioDeckDir(project.id), videoRel);
    const posterPath = path.join(studioDeckDir(project.id), posterRel);
    await writeFile(videoPath, Buffer.from('fake-mp4'));
    await writeFile(posterPath, Buffer.from('fake-jpg'));

    project.uploadedVideos = [{ id: 'vid-1', name: 'demo.mp4', assetRelPath: videoRel, posterRelPath: posterRel, sizeBytes: 8 }];
    await saveStudioProject(project);
    await svc.removeUploadedVideo('vid-1');
    assert.equal(existsSync(videoPath), false);
    assert.equal(existsSync(posterPath), false);

    const hugeDataUrl = `data:image/png;base64,${'A'.repeat(28 * 1024 * 1024)}`;
    assert.equal((await svc.attachUploadedImages([{ name: 'huge.png', dataUrl: hugeDataUrl }])).length, 0);

    const dirtySvgDataUrl = `data:image/svg+xml;base64,${Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>x()</script><rect width="10" height="10"/></svg>',
      'utf8',
    ).toString('base64')}`;
    const cleanUploaded = await svc.attachUploadedImages([{ name: 'clean-logo.svg', dataUrl: dirtySvgDataUrl }]);
    assert.equal(cleanUploaded.length, 1);
    const storedSvg = await readFile(path.join(studioDeckDir(project.id), cleanUploaded[0].assetRelPath), 'utf8');
    assert.doesNotMatch(storedSvg, /<script|onload/i);

    project.phase = 'generating';
    project.slides = [{
      id: 's1', layoutId: 'cover', chapter: '封面', title: '封面', conclusion: '',
      status: 'generating', sectionHtml: '<section data-studio-generating="true"></section>', budgetSec: 30,
    }];
    await saveStudioProject(project);
    const freshSvc = new StudioService();
    await freshSvc.init();
    assert.equal(freshSvc.project?.phase, 'ready');
    assert.equal(freshSvc.project?.slides[0].status, 'error');
    assert.ok(freshSvc.project?.slides[0].error);

    const p1 = await svc.createProject('并发项目A', 'azure-white');
    const p2 = await svc.createProject('并发项目B', 'azure-white');
    assert.equal(svc.project?.id, p2.id);
    await Promise.all([svc.renameProject(p1.id, '并发项目A-重命名'), svc.assignProjectWiki(p1.id, 'wiki-123')]);
    const reloaded = await loadStudioProject(p1.id);
    assert.equal(reloaded?.title, '并发项目A-重命名');
    assert.equal(reloaded?.wikiId, 'wiki-123');
  });
});

test('#01: manual verbatim script edit strips forSec/forChars while guidance-only edit preserves stale rewrite contract', async () => {
  await withIsolatedServiceRoots('rel-01-', async () => {
    const rewrittenByGenerateScript: number[] = [];
    const rewrittenByCohesive: number[] = [];
    const modAny = Module as unknown as { _load: (request: string, parent: unknown, isMain: boolean) => unknown };
    const origLoad = modAny._load;
    const prepPath = require.resolve('./prep-service');
    const prevPrep = require.cache[prepPath];
    delete require.cache[prepPath];

    modAny._load = function (request: string, parent: unknown, isMain: boolean) {
      if (request === './card-generator') {
        const actual = origLoad.call(this, request, parent, isMain) as typeof import('./card-generator');
        return {
          ...actual,
          generateScript: async (_deck: Deck, slide: DeckSlide) => {
            rewrittenByGenerateScript.push(slide.index);
            return { script: `按新时长重写的 P${slide.index} 口播`, forSec: 35, forChars: 130 };
          },
          generateDeckCardsCohesive: async (params: {
            targetSlides: DeckSlide[];
            onBatchComplete?: (cards: Map<number, SlideCards>) => Promise<void>;
          }) => {
            const out = new Map<number, SlideCards>();
            for (const s of params.targetSlides) {
              rewrittenByCohesive.push(s.index);
              out.set(s.index, {
                guidance: s.cards!.guidance,
                verbatim: { script: `连贯重写的 P${s.index} 口播`, forSec: 35, forChars: 130 },
              });
            }
            await params.onBatchComplete?.(out);
            return { missingSlides: [] };
          },
        };
      }
      if (request === './llm') {
        const actual = origLoad.call(this, request, parent, isMain) as typeof import('./llm');
        return { ...actual, usesCloudPdfUpload: () => false };
      }
      return origLoad.call(this, request, parent, isMain);
    };

    try {
      const { PrepService: MockedPrepService } = require('./prep-service') as typeof import('./prep-service');
      const deck = makeReleaseDeck('deck-issue-01', [
        {
          index: 1, hidden: false, title: '第一页：核心架构', text: '正文一'.repeat(40), notes: '', status: 'done',
          cards: makeReleaseCards('AI 生成的第一页原始逐字稿。', 'AI 原始定调一', { forSec: 90, forChars: 340 }),
        },
        {
          index: 2, hidden: false, title: '第二页：落地方案', text: '正文二'.repeat(40), notes: '', status: 'done',
          cards: makeReleaseCards('AI 生成的第二页原始逐字稿。', 'AI 原始定调二', { forSec: 90, forChars: 340 }),
        },
      ]);
      await saveDeck(deck);

      const prep = new MockedPrepService();
      await prep.openDeck(deck.id);

      await prep.updateCards(1, {
        guidance: deck.slides[0].cards!.guidance,
        verbatim: { script: '用户亲手改写的定制开场逐字稿，绝不能被时长调整覆盖。', forSec: 90, forChars: 340 },
      });
      await prep.updateCards(2, {
        guidance: { ...deck.slides[1].cards!.guidance, headline: '用户手改后的第二页指导定调' },
        verbatim: { script: 'AI 生成的第二页原始逐字稿。' },
      });

      const s1 = prep.deck!.slides[0];
      const s2 = prep.deck!.slides[1];
      assert.equal(s1.edited, true);
      assert.equal(s1.cards!.verbatim.forSec, undefined);
      assert.equal(s1.cards!.verbatim.forChars, undefined);
      assert.equal(s2.edited, true);
      assert.equal(s2.cards!.verbatim.forSec, 90);
      assert.equal(s2.cards!.verbatim.forChars, 340);

      await prep.setTiming(80, 0);
      assert.equal(scriptStale(prep.deck!.slides[0], prep.deck!.timing!.slides[1], 240), false);
      assert.equal(scriptStale(prep.deck!.slides[1], prep.deck!.timing!.slides[2], 240), true);

      await prep.rewriteScripts();
      assert.deepEqual([...rewrittenByGenerateScript, ...rewrittenByCohesive], [2]);
      assert.equal(prep.deck!.slides[0].cards!.verbatim.script, '用户亲手改写的定制开场逐字稿，绝不能被时长调整覆盖。');
      assert.equal(prep.deck!.slides[1].cards!.guidance.headline, '用户手改后的第二页指导定调');
      assert.match(prep.deck!.slides[1].cards!.verbatim.script, /重写的 P2 口播/);
    } finally {
      modAny._load = origLoad;
      if (prevPrep) require.cache[prepPath] = prevPrep;
      else delete require.cache[prepPath];
    }

    const project = await createSavedReleaseProject('proj-issue-01', [
      makeReleaseStudioSlide('st-1', '开篇页', 90),
      makeReleaseStudioSlide('st-2', '架构页', 90),
    ]);
    const studio = new StudioService({
      pdfExporter: async (_id, outPath) => { await writeFile(outPath, '%PDF-1.4 studio-01'); },
    });
    studio.project = project;

    await studio.updateSlideCards(0, {
      guidance: project.slides[0].cards!.guidance,
      verbatim: { script: '创作坊手改的开篇逐字稿', forSec: 90, forChars: 340 },
    });
    await studio.updateSlideCards(1, {
      guidance: { ...project.slides[1].cards!.guidance, headline: '创作坊手改指导标题' },
      verbatim: { script: project.slides[1].cards!.verbatim.script },
    });

    assert.equal(studio.project.slides[0].cards!.verbatim.forSec, undefined);
    assert.equal(studio.project.slides[0].cards!.verbatim.forChars, undefined);
    assert.equal(studio.project.slides[1].cards!.verbatim.forSec, 90);
    assert.equal(studio.project.slides[1].cards!.verbatim.forChars, 340);

    const deckId = await studio.syncToPrep(true);
    const synced = await loadDeck(deckId!);
    assert.ok(synced);
    assert.equal(scriptStale(synced.slides[0], { budgetSec: 30, locked: false }, 240), false);
    assert.equal(scriptStale(synced.slides[1], { budgetSec: 30, locked: false }, 240), true);
  });
});

test('#05: PrepService.prepare() leaves previous deck.json untouched on PDF failure/abort and cleans up fresh empty folder', async () => {
  await withIsolatedServiceRoots('rel-05-', async ({ root }) => {
    let mode: 'throw' | 'abort' = 'throw';
    let onExportStart: (() => void) | null = null;
    let releaseExport: (() => void) | null = null;

    const modAny = Module as unknown as { _load: (request: string, parent: unknown, isMain: boolean) => unknown };
    const origLoad = modAny._load;
    const prepPath = require.resolve('./prep-service');
    const prevPrep = require.cache[prepPath];
    delete require.cache[prepPath];

    modAny._load = function (request: string, parent: unknown, isMain: boolean) {
      if (request === './ppt-export') {
        return {
          exportPresentationPdf: async (_src: string, dest: string) => {
            await writeFile(dest, Buffer.from('%PDF-1.4 PARTIAL-TMP'));
            if (mode === 'throw') throw new Error('PowerPoint export crashed');
            onExportStart?.();
            await new Promise<void>((resolve) => { releaseExport = resolve; });
          },
          findPresentation: async (p: string) => ({ path: p, name: path.basename(p), saved: true }),
          listPresentations: async () => [],
          openInPowerPoint: async (p: string) => ({ path: p, name: path.basename(p), saved: true }),
        };
      }
      if (request === './pptx-text') {
        return { readSlides: async () => [{ index: 1, title: '新版本标题', text: '新版本正文', notes: '', hidden: false }] };
      }
      if (request === './llm') {
        const actual = origLoad.call(this, request, parent, isMain) as typeof import('./llm');
        return { ...actual, usesCloudPdfUpload: () => false };
      }
      return origLoad.call(this, request, parent, isMain);
    };

    try {
      const { PrepService: MockedPrepService } = require('./prep-service') as typeof import('./prep-service');
      const existingPptx = path.join(root, 'existing.pptx');
      await writeFile(existingPptx, 'fake-pptx');
      const existingId = deckIdFor(existingPptx);
      const originalDeck: Deck = {
        id: existingId, name: 'existing.pptx', sourcePath: existingPptx, model: 'test-model',
        updatedAt: '2026-12-16T00:00:00.000Z', pdfExportedAt: 111111,
        slides: [{ id: 'ds-orig-1', index: 1, title: '旧版稳定标题', text: '旧版稳定正文', notes: '', hidden: false, status: 'done', cards: makeReleaseCards('旧版可用口播稿') }],
      };
      await saveDeck(originalDeck);
      const revBefore = originalDeck.stateRevision;
      const pdfPath = path.join(deckDir(existingId), 'slides.pdf');
      await writeFile(pdfPath, '%PDF-1.4 ORIGINAL-VALID');

      const prep = new MockedPrepService();
      await prep.openDeck(existingId);

      mode = 'throw';
      await prep.prepare(existingPptx, 600, 120);
      assert.equal(prep.state().notice?.kind, 'error');
      assert.match(prep.state().notice?.text ?? '', /PowerPoint export crashed/);
      assert.equal(prep.deck?.slides[0].title, '旧版稳定标题');
      assert.equal(prep.deck?.slides[0].status, 'done');
      const diskAfterThrow = await loadDeck(existingId);
      assert.equal(diskAfterThrow?.slides[0].title, '旧版稳定标题');
      assert.equal(diskAfterThrow?.slides[0].status, 'done');
      assert.equal(diskAfterThrow?.stateRevision, revBefore);
      assert.equal(await readFile(pdfPath, 'utf8'), '%PDF-1.4 ORIGINAL-VALID');
      assert.equal((await readdir(deckDir(existingId))).some((f) => f.endsWith('.tmp')), false);

      mode = 'abort';
      const abortStarted = new Promise<void>((r) => { onExportStart = r; });
      const abortPromise = prep.prepare(existingPptx, 600, 120);
      await abortStarted;
      prep.stop();
      releaseExport!();
      await abortPromise;
      const diskAfterAbort = await loadDeck(existingId);
      assert.equal(diskAfterAbort?.slides[0].title, '旧版稳定标题');
      assert.equal(diskAfterAbort?.stateRevision, revBefore);
      assert.equal(await readFile(pdfPath, 'utf8'), '%PDF-1.4 ORIGINAL-VALID');

      const freshPptx = path.join(root, 'brand-new.pptx');
      await writeFile(freshPptx, 'fake-new-pptx');
      const freshId = deckIdFor(freshPptx);
      assert.equal(existsSync(deckDir(freshId)), false);

      const prepFresh = new MockedPrepService();
      mode = 'throw';
      await prepFresh.prepare(freshPptx, 600, 120);
      assert.equal(prepFresh.deck, null);
      assert.equal(await loadDeck(freshId), null);
      assert.equal(existsSync(deckDir(freshId)), false);

      mode = 'abort';
      const freshAbortStarted = new Promise<void>((r) => { onExportStart = r; });
      const freshAbortPromise = prepFresh.prepare(freshPptx, 600, 120);
      await freshAbortStarted;
      prepFresh.stop();
      releaseExport!();
      await freshAbortPromise;
      assert.equal(prepFresh.deck, null);
      assert.equal(await loadDeck(freshId), null);
      assert.equal(existsSync(deckDir(freshId)), false);
    } finally {
      modAny._load = origLoad;
      if (prevPrep) require.cache[prepPath] = prevPrep;
      else delete require.cache[prepPath];
    }
  });
});

test('#06: DeckScriptService.undoTurn never wipes later manual timing/budget/lock edits and writes back Studio budgets', async () => {
  await withIsolatedServiceRoots('rel-06-', async () => {
    const writebacks: Array<{ studioId: string; patch: PrepToStudioPatch }> = [];
    const deck = makeReleaseDeck(
      'deck-issue-06',
      [
        { index: 1, sid: 101, hidden: false, title: '第一页', text: '核心架构说明'.repeat(20), notes: '', status: 'done', cards: makeReleaseCards('第一页原始讲稿。', '原定调一') },
        { index: 2, sid: 102, hidden: false, title: '第二页', text: '落地路径说明'.repeat(20), notes: '', status: 'done', cards: makeReleaseCards('第二页原始讲稿。', '原定调二') },
      ],
      {
        studio: {
          studioId: 'studio-linked-06',
          htmlPath: path.join(tmpRoot, 'studio-linked-06', 'index.html'),
          syncedAt: '2026-12-16T00:00:00.000Z',
          slideIds: ['st-s1', 'st-s2'],
        },
      },
    );
    await saveDeck(deck);

    const prep = new PrepService();
    prep.setStudioWriteback(async (studioId, patch) => { writebacks.push({ studioId, patch }); });
    await prep.openDeck(deck.id);

    let turnScenario: 'script-only' | 'script-and-budget' | 'budget-only' = 'script-only';
    let targetBudgetSec = 95;
    let step = 0;
    const svc = new DeckScriptService(prep, {
      agentRunner: (params) =>
        runStudioAgent({
          ...params,
          disableSessionReuse: true,
          turnRunner: async () => {
            step += 1;
            if (step === 1) {
              if (turnScenario === 'script-only') {
                return {
                  thinking: '', text: '',
                  toolCalls: [{ id: 'tc-script-only', name: 'edit_slide_scripts', args: { reason: '仅优化第一页讲稿', updates: [{ slideNumber: 1, script: 'AI 改写后的第一页纯讲稿。' }] } }],
                };
              }
              if (turnScenario === 'script-and-budget') {
                return {
                  thinking: '', text: '',
                  toolCalls: [{ id: 'tc-both', name: 'edit_slide_scripts', args: { reason: '同时调整第一页讲稿和预算', updates: [{ slideNumber: 1, script: 'AI 带配速改写的第一页。', budgetSec: targetBudgetSec }] } }],
                };
              }
              return {
                thinking: '', text: '',
                toolCalls: [{ id: 'tc-budget-only', name: 'edit_slide_scripts', args: { reason: '仅调整第一页时长', updates: [{ slideNumber: 1, budgetSec: 110 }] } }],
              };
            }
            return { thinking: '', text: '本轮调整已完成。', toolCalls: [] };
          },
        }),
    });

    turnScenario = 'script-only';
    step = 0;
    await svc.sendChat({ prompt: '润色第一页讲稿', activeSlideIndex: 0 });
    const msgIdA = (await svc.getState()).messages.at(-1)!.id;
    assert.equal(prep.deck!.slides[0].cards!.verbatim.script, 'AI 改写后的第一页纯讲稿。');

    await prep.setBudget(2, 180);
    assert.equal((await svc.getState()).undoableTurns?.[msgIdA]?.diverged, true);
    assert.equal(await svc.undoTurn(msgIdA), true);
    assert.equal(prep.deck!.slides[0].cards!.verbatim.script, '第一页原始讲稿。');
    assert.equal(prep.deck!.timing!.slides[2].budgetSec, 180);
    assert.equal(prep.deck!.timing!.slides[2].locked, true);

    turnScenario = 'script-and-budget';
    step = 0;
    await svc.sendChat({ prompt: '调整第一页讲稿和配速', activeSlideIndex: 0 });
    const msgIdB = (await svc.getState()).messages.at(-1)!.id;
    assert.equal(prep.deck!.timing!.slides[1].budgetSec, 95);

    await prep.setTiming(600, 120);
    assert.equal((await svc.getState()).undoableTurns?.[msgIdB]?.diverged, true);
    assert.equal(await svc.undoTurn(msgIdB), true);
    assert.equal(prep.deck!.slides[0].cards!.verbatim.script, '第一页原始讲稿。');
    assert.equal(prep.deck!.timing!.talkSec, 600);
    assert.equal(prep.deck!.timing!.qaSec, 120);

    const preBudgetSlide1 = prep.deck!.timing!.slides[1].budgetSec;
    const preBudgetSlide2 = prep.deck!.timing!.slides[2].budgetSec;
    turnScenario = 'script-and-budget';
    targetBudgetSec = 135;
    step = 0;
    await svc.sendChat({ prompt: '把第一页调到 135 秒并重写', activeSlideIndex: 0 });
    const msgIdC = (await svc.getState()).messages.at(-1)!.id;
    assert.equal((await svc.getState()).undoableTurns?.[msgIdC]?.diverged, undefined);

    writebacks.length = 0;
    assert.equal(await svc.undoTurn(msgIdC), true);
    assert.equal(prep.deck!.timing!.slides[1].budgetSec, preBudgetSlide1);
    assert.equal(prep.deck!.timing!.slides[2].budgetSec, preBudgetSlide2);
    const wb = writebacks.find((w) => w.studioId === 'studio-linked-06');
    assert.ok(wb);
    assert.equal(wb!.patch.talkSec, 600);
    assert.equal(wb!.patch.qaSec, 120);
    assert.deepEqual(wb!.patch.budgetsBySlideId, { 'st-s1': preBudgetSlide1, 'st-s2': preBudgetSlide2 });

    turnScenario = 'budget-only';
    step = 0;
    await svc.sendChat({ prompt: '只把第一页调到 110 秒', activeSlideIndex: 0 });
    const msgIdD = (await svc.getState()).messages.at(-1)!.id;
    await prep.updateCards(1, makeReleaseCards('预算调整后用户手写的新讲稿', '新定调'));
    assert.equal(await svc.undoTurn(msgIdD), true);
    assert.equal(prep.deck!.slides[0].cards!.verbatim.script, '预算调整后用户手写的新讲稿');
  });
});

test('#07 & #08: syncToPrep persists stable DeckSlide.id across reorder, and buildPreviewDeck matches syncToPrep timing', async () => {
  await withIsolatedServiceRoots('rel-07-08-', async () => {
    const project = await createSavedReleaseProject('proj-issue-07', [
      makeReleaseStudioSlide('st-a', '第一页：背景', 60),
      makeReleaseStudioSlide('st-b', '第二页：架构', 90),
      makeReleaseStudioSlide('st-c', '第三页：成效', 75),
    ]);
    const studio = new StudioService({
      pdfExporter: async (_id, outPath) => { await writeFile(outPath, '%PDF-1.4 sync-07'); },
    });
    studio.project = project;

    const deckId = await studio.syncToPrep(true);
    assert.ok(deckId);
    const rawDiskFirst = JSON.parse(await readFile(path.join(deckDir(deckId!), 'deck.json'), 'utf8')) as Deck;
    const [idA, idB, idC] = rawDiskFirst.slides.map((s) => s.id);
    assert.ok(idA?.startsWith('ds-') && idB?.startsWith('ds-') && idC?.startsWith('ds-'));
    assert.equal(new Set([idA, idB, idC]).size, 3);

    const ws = emptyDeckScriptWorkspace();
    assert.ok(pushDeckScriptRevision(ws, idA!, { revId: 'rev-a1', reason: 'A 页历史修订', source: 'manual', cards: makeReleaseCards('A 页历史版本讲稿') }));
    assert.ok(pushDeckScriptRevision(ws, idC!, { revId: 'rev-c1', reason: 'C 页历史修订', source: 'agent', cards: makeReleaseCards('C 页历史版本讲稿') }));
    await saveDeckScriptWorkspace(deckId!, ws, { requireDeckDir: true });

    const newSlideD = makeReleaseStudioSlide('st-d', '新增页：安全边界', 50);
    studio.project.slides = [studio.project.slides[2], newSlideD, studio.project.slides[0], studio.project.slides[1]];
    await saveStudioProject(studio.project);

    const deckId2 = await studio.syncToPrep(true);
    assert.equal(deckId2, deckId);
    const rawDiskSecond = JSON.parse(await readFile(path.join(deckDir(deckId!), 'deck.json'), 'utf8')) as Deck;
    assert.equal(rawDiskSecond.slides[0].id, idC);
    assert.equal(rawDiskSecond.slides[2].id, idA);
    assert.equal(rawDiskSecond.slides[3].id, idB);
    const idD = rawDiskSecond.slides[1].id;
    assert.ok(idD?.startsWith('ds-') && new Set([idA, idB, idC, idD]).size === 4);

    const prep = new PrepService();
    await prep.openDeck(deckId!);
    const deckScript = new DeckScriptService(prep);
    const scriptState = await deckScript.getState();
    assert.equal(scriptState.scriptRevisions[idA!]?.[0]?.revId, 'rev-a1');
    assert.equal(scriptState.scriptRevisions[idC!]?.[0]?.revId, 'rev-c1');
    const reloadedWs = await loadDeckScriptWorkspace(deckId!);
    assert.equal(reloadedWs.scriptRevisions[idA!]?.length, 1);
    assert.equal(reloadedWs.scriptRevisions[idC!]?.length, 1);

    // #08: buildPreviewDeck timing parity
    const p8 = await createSavedReleaseProject('proj-issue-08', [
      makeReleaseStudioSlide('s1', '封面页', 35),
      makeReleaseStudioSlide('s2', '核心方案', 140),
      makeReleaseStudioSlide('s3', '隐藏备份页', 90, { skip: true }),
      makeReleaseStudioSlide('s4', '实施计划', 85),
    ]);
    studio.project = p8;
    const preview = studio.buildPreviewDeck(p8);
    assert.equal(preview!.timing!.talkSec, 600);
    assert.equal(preview!.timing!.qaSec, 180);
    assert.equal(preview!.timing!.slides[1]?.budgetSec, 35);
    assert.equal(preview!.timing!.slides[2]?.budgetSec, 140);
    assert.equal(preview!.timing!.slides[3], undefined);
    assert.equal(preview!.timing!.slides[4]?.budgetSec, 85);

    const d8 = await studio.syncToPrep(true);
    const synced8 = await loadDeck(d8!);
    assert.deepEqual(preview!.timing, synced8!.timing);

    const noOutlineProject: StudioProject = { ...p8, id: 'proj-issue-08-no-outline', outline: undefined, linkedDeckId: undefined };
    const previewNoOutline = studio.buildPreviewDeck(noOutlineProject);
    assert.equal(previewNoOutline!.timing!.talkSec, 35 + 140 + 85);
    const zeroBudgetSlides = p8.slides.map((s) => ({ ...s, budgetSec: 0 }));
    assert.equal(buildStudioTiming({ outline: undefined, slides: zeroBudgetSlides }, previewNoOutline!.slides).talkSec, 900);
  });
});

test('#10: PrepService.prepare() on Studio-linked deck regenerates in-place without duplicating deck or breaking Studio alignment', async () => {
  await withIsolatedServiceRoots('rel-10-', async () => {
    const project = await createSavedReleaseProject(
      'proj-issue-10',
      [
        makeReleaseStudioSlide('st-10-1', '开篇定调', 45, { cards: makeReleaseCards('用户手改的第一页旧稿', '手改定调'), cardsEdited: true }),
        makeReleaseStudioSlide('st-10-2', '隐藏备份页', 60, { skip: true }),
        makeReleaseStudioSlide('st-10-3', '价值收益', 90),
      ],
      { wikiId: 'wiki-hospital-10' },
    );
    const studio = new StudioService({
      pdfExporter: async (_id, outPath) => { await writeFile(outPath, '%PDF-1.4 studio-10-valid'); },
    });
    studio.project = project;
    const deckId = await studio.syncToPrep(true);
    const syncedBefore = await loadDeck(deckId!);
    const originalSlideIds = syncedBefore!.slides.map((s) => s.id);
    assert.equal((await listDecks()).length, 1);

    const generatedSlideIndices: number[] = [];
    const writebacks: Array<{ studioId: string; patch: PrepToStudioPatch }> = [];
    const modAny = Module as unknown as { _load: (request: string, parent: unknown, isMain: boolean) => unknown };
    const origLoad = modAny._load;
    const prepPath = require.resolve('./prep-service');
    const prevPrep = require.cache[prepPath];
    delete require.cache[prepPath];

    modAny._load = function (request: string, parent: unknown, isMain: boolean) {
      if (request === './card-generator') {
        const actual = origLoad.call(this, request, parent, isMain) as typeof import('./card-generator');
        return {
          ...actual,
          generateDeckCardsCohesive: async (params: {
            targetSlides: DeckSlide[];
            onBatchComplete?: (cards: Map<number, SlideCards>) => Promise<void>;
          }) => {
            const out = new Map<number, SlideCards>();
            for (const s of params.targetSlides) {
              generatedSlideIndices.push(s.index);
              out.set(s.index, makeReleaseCards(`全量重生后的第 ${s.index} 页口播`, `重生标题 ${s.index}`));
            }
            await params.onBatchComplete?.(out);
            return { missingSlides: [] };
          },
          generateTrims: async () => new Map(),
        };
      }
      if (request === './pdf-slides') {
        return { readPdfSlides: async () => { throw new Error('BUG: prepare() must NOT re-parse slides.pdf on a Studio-linked deck!'); } };
      }
      if (request === './llm') {
        const actual = origLoad.call(this, request, parent, isMain) as typeof import('./llm');
        return { ...actual, usesCloudPdfUpload: () => false };
      }
      return origLoad.call(this, request, parent, isMain);
    };

    try {
      const { PrepService: MockedPrepService } = require('./prep-service') as typeof import('./prep-service');
      const prep = new MockedPrepService();
      prep.setStudioWriteback(async (studioId, patch) => { writebacks.push({ studioId, patch }); });

      await prep.prepare(syncedBefore!.sourcePath, 480, 120);

      const allDecks = await listDecks();
      assert.equal(allDecks.length, 1);
      assert.equal(allDecks[0].id, deckId);
      assert.equal(allDecks[0].name, '智慧医院升级方案.pdf');

      const after = await loadDeck(deckId!);
      assert.equal(after!.studio?.studioId, project.id);
      assert.deepEqual(after!.studio?.slideIds, ['st-10-1', 'st-10-2', 'st-10-3']);
      assert.equal(after!.wikiId, 'wiki-hospital-10');
      assert.match(after!.brief?.background ?? '', /面向院领导汇报/);
      assert.equal(after!.slides.length, 3);
      assert.equal(after!.slides[1].hidden, true);
      assert.deepEqual(after!.slides.map((s) => s.id), originalSlideIds);
      assert.equal(after!.timing?.talkSec, 480);
      assert.equal(after!.timing?.qaSec, 120);
      assert.deepEqual(generatedSlideIndices.sort(), [1, 3]);
      assert.equal(after!.slides[0].cards?.verbatim.script, '全量重生后的第 1 页口播');
      assert.equal(after!.slides[0].edited, false);
      assert.equal(after!.slides[2].cards?.verbatim.script, '全量重生后的第 3 页口播');
      assert.ok(writebacks.some((w) => w.studioId === project.id && w.patch.talkSec === 480 && w.patch.qaSec === 120));
      assert.ok(
        writebacks.some(
          (w) =>
            w.studioId === project.id &&
            w.patch.cardsBySlideId?.['st-10-1']?.cards.verbatim.script === '全量重生后的第 1 页口播' &&
            w.patch.cardsBySlideId?.['st-10-3']?.cards.verbatim.script === '全量重生后的第 3 页口播',
        ),
      );
    } finally {
      modAny._load = origLoad;
      if (prevPrep) require.cache[prepPath] = prevPrep;
      else delete require.cache[prepPath];
    }
  });
});
