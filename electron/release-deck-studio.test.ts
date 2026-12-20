import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import Module from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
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
import { makeTiming, scriptStale } from './pace';
import { PrepService } from './prep-service';
import { invalidateStudioAgentSession, runStudioAgent } from './studio-agent';
import { buildStudioTiming, type PrepToStudioPatch, StudioService } from './studio-service';
import { saveStudioProject } from './studio-store';
import type { Deck, DeckSlide, SlideCards, StudioProject, StudioSlide } from './types';

let tmpRoot = '';
const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = ['DECK_TEST_ROOT', 'STUDIO_TEST_ROOT', 'SETTINGS_TEST_ROOT'] as const;

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'auro-release-deck-studio-'));
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  process.env.DECK_TEST_ROOT = path.join(tmpRoot, 'decks');
  process.env.STUDIO_TEST_ROOT = path.join(tmpRoot, 'studio');
  process.env.SETTINGS_TEST_ROOT = path.join(tmpRoot, 'settings');
  await Promise.all([
    mkdir(process.env.DECK_TEST_ROOT, { recursive: true }),
    mkdir(process.env.STUDIO_TEST_ROOT, { recursive: true }),
    mkdir(process.env.SETTINGS_TEST_ROOT, { recursive: true }),
  ]);
});

after(async () => {
  invalidateStudioAgentSession();
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
});

async function withIsolatedRoots<T>(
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

function makeCards(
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

function makeDeck(id: string, slides: DeckSlide[], opts?: Partial<Deck>): Deck {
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

function makeStudioSlide(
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
    cards: makeCards(`${title}默认口播讲稿内容。`, title, { forSec: budgetSec, forChars: 340 }),
    status: 'done',
    ...opts,
  };
}

async function createSavedStudioProject(
  id: string,
  slides: StudioSlide[],
  opts?: Partial<StudioProject>,
): Promise<StudioProject> {
  const project: StudioProject = {
    id,
    kind: 'deck',
    title: '智慧学校升级方案',
    createdAt: '2026-12-16T00:00:00.000Z',
    updatedAt: '2026-12-16T00:00:00.000Z',
    phase: 'ready',
    deckVersion: 1,
    brief: { background: '面向校领导汇报', notes: '强调零停机与合规审计', files: [] },
    outline: {
      projectName: '智慧学校升级方案',
      audience: '校领导',
      positioning: '私有化可控 AI 底座',
      coreBase: '学校教学数据与安全审计底座',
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

// ── #01: Duration change must NOT overwrite manually edited verbatim script ──

test('#01: manual verbatim script edit strips forSec/forChars while guidance-only edit preserves stale rewrite contract', async () => {
  await withIsolatedRoots('rel-01-', async () => {
    const rewrittenByGenerateScript: number[] = [];
    const rewrittenByCohesive: number[] = [];

    const modAny = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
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
      const deck = makeDeck('deck-issue-01', [
        {
          index: 1,
          hidden: false,
          title: '第一页：核心架构',
          text: '正文一'.repeat(40),
          notes: '',
          status: 'done',
          cards: makeCards('AI 生成的第一页原始逐字稿。', 'AI 原始定调一', { forSec: 90, forChars: 340 }),
        },
        {
          index: 2,
          hidden: false,
          title: '第二页：落地方案',
          text: '正文二'.repeat(40),
          notes: '',
          status: 'done',
          cards: makeCards('AI 生成的第二页原始逐字稿。', 'AI 原始定调二', { forSec: 90, forChars: 340 }),
        },
      ]);
      await saveDeck(deck);

      const prep = new MockedPrepService();
      await prep.openDeck(deck.id);

      // Slide 1: manually edit verbatim script, intentionally passing stale forSec/forChars to verify server strips them
      await prep.updateCards(1, {
        guidance: deck.slides[0].cards!.guidance,
        verbatim: {
          script: '用户亲手改写的定制开场逐字稿，绝不能被时长调整覆盖。',
          forSec: 90,
          forChars: 340,
        },
      });

      // Slide 2: edit ONLY guidance headline (normalized script identical) without passing forSec/forChars
      await prep.updateCards(2, {
        guidance: {
          ...deck.slides[1].cards!.guidance,
          headline: '用户手改后的第二页指导定调',
        },
        verbatim: {
          script: 'AI 生成的第二页原始逐字稿。',
        },
      });

      const s1 = prep.deck!.slides[0];
      const s2 = prep.deck!.slides[1];
      assert.equal(s1.edited, true);
      assert.equal(s1.cards!.verbatim.forSec, undefined, 'manual script edit must strip forSec');
      assert.equal(s1.cards!.verbatim.forChars, undefined, 'manual script edit must strip forChars');

      assert.equal(s2.edited, true);
      assert.equal(s2.cards!.verbatim.forSec, 90, 'guidance-only edit must preserve forSec');
      assert.equal(s2.cards!.verbatim.forChars, 340, 'guidance-only edit must preserve forChars');

      // Drastically shorten talk duration -> Slide 1 must NOT be stale, Slide 2 MUST be stale
      await prep.setTiming(80, 0);
      assert.equal(
        scriptStale(prep.deck!.slides[0], prep.deck!.timing!.slides[1], 240),
        false,
        'manually edited verbatim script must never be flagged stale',
      );
      assert.equal(
        scriptStale(prep.deck!.slides[1], prep.deck!.timing!.slides[2], 240),
        true,
        'guidance-only edited slide must still be flagged stale when duration changes',
      );

      await prep.rewriteScripts();
      assert.deepEqual([...rewrittenByGenerateScript, ...rewrittenByCohesive], [2]);
      assert.equal(
        prep.deck!.slides[0].cards!.verbatim.script,
        '用户亲手改写的定制开场逐字稿，绝不能被时长调整覆盖。',
        'rewriteScripts must NOT overwrite manually edited Slide 1 script',
      );
      assert.equal(
        prep.deck!.slides[1].cards!.guidance.headline,
        '用户手改后的第二页指导定调',
        'rewriteScripts must keep manually edited guidance on Slide 2',
      );
      assert.match(prep.deck!.slides[1].cards!.verbatim.script, /重写的 P2 口播/);
    } finally {
      modAny._load = origLoad;
      if (prevPrep) require.cache[prepPath] = prevPrep;
      else delete require.cache[prepPath];
    }

    // StudioService.updateSlideCards enforces the exact same invariant and carries it across syncToPrep
    const project = await createSavedStudioProject('proj-issue-01', [
      makeStudioSlide('st-1', '开篇页', 90),
      makeStudioSlide('st-2', '架构页', 90),
    ]);
    const studio = new StudioService({
      pdfExporter: async (_id, outPath) => {
        await writeFile(outPath, '%PDF-1.4 studio-01');
      },
    });
    studio.project = project;

    // Slide 0: manual script edit with stale timing stamps -> must strip forSec/forChars
    await studio.updateSlideCards(0, {
      guidance: project.slides[0].cards!.guidance,
      verbatim: { script: '创作坊手改的开篇逐字稿', forSec: 90, forChars: 340 },
    });
    // Slide 1: guidance-only edit -> must preserve forSec/forChars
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

    // Frontend guard: ScriptStoryboardView must NOT spread old verbatim timing stamps on manual script edit
    const storyboardSrc = await readFile(
      path.resolve(__dirname, '../src/prep/studio/ScriptStoryboardView.tsx'),
      'utf8',
    );
    const scriptBranch = storyboardSrc.slice(
      storyboardSrc.indexOf("kind === 'script'"),
      storyboardSrc.indexOf("kind === 'script'") + 260,
    );
    assert.doesNotMatch(scriptBranch, /\.\.\.baseCards\.verbatim/);
  });
});

// ── #05: PrepService.prepare() must NOT write deck.json before PDF export succeeds ──

test('#05: PrepService.prepare() leaves previous deck.json untouched on PDF failure/abort and cleans up fresh empty folder', async () => {
  await withIsolatedRoots('rel-05-', async ({ root }) => {
    let mode: 'throw' | 'abort' = 'throw';
    let onExportStart: (() => void) | null = null;
    let releaseExport: (() => void) | null = null;

    const modAny = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = modAny._load;
    const prepPath = require.resolve('./prep-service');
    const prevPrep = require.cache[prepPath];
    delete require.cache[prepPath];

    modAny._load = function (request: string, parent: unknown, isMain: boolean) {
      if (request === './ppt-export') {
        return {
          exportPresentationPdf: async (_src: string, dest: string) => {
            await writeFile(dest, Buffer.from('%PDF-1.4 PARTIAL-TMP'));
            if (mode === 'throw') {
              throw new Error('PowerPoint export crashed');
            }
            onExportStart?.();
            await new Promise<void>((resolve) => {
              releaseExport = resolve;
            });
          },
          findPresentation: async (p: string) => ({ path: p, name: path.basename(p), saved: true }),
          listPresentations: async () => [],
          openInPowerPoint: async (p: string) => ({ path: p, name: path.basename(p), saved: true }),
        };
      }
      if (request === './pptx-text') {
        return {
          readSlides: async () => [
            { index: 1, title: '新版本标题', text: '新版本正文', notes: '', hidden: false },
          ],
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

      // (a) Existing deck: export failure leaves deck.json, slides.pdf, and in-memory deck untouched
      const existingPptx = path.join(root, 'existing.pptx');
      await writeFile(existingPptx, 'fake-pptx');
      const existingId = deckIdFor(existingPptx);
      const originalDeck: Deck = {
        id: existingId,
        name: 'existing.pptx',
        sourcePath: existingPptx,
        model: 'test-model',
        updatedAt: '2026-12-16T00:00:00.000Z',
        pdfExportedAt: 111111,
        slides: [
          {
            id: 'ds-orig-1',
            index: 1,
            title: '旧版稳定标题',
            text: '旧版稳定正文',
            notes: '',
            hidden: false,
            status: 'done',
            cards: makeCards('旧版可用口播稿'),
          },
        ],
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
      assert.equal(diskAfterThrow?.slides[0].status, 'done', 'failed export must never leave slides stuck in pending');
      assert.equal(diskAfterThrow?.stateRevision, revBefore, 'failed export must not rewrite deck.json');
      assert.equal(await readFile(pdfPath, 'utf8'), '%PDF-1.4 ORIGINAL-VALID');
      assert.equal((await readdir(deckDir(existingId))).some((f) => f.endsWith('.tmp')), false);

      // (b) Existing deck: stop() during export also leaves deck.json and slides.pdf untouched
      mode = 'abort';
      const abortStarted = new Promise<void>((r) => {
        onExportStart = r;
      });
      const abortPromise = prep.prepare(existingPptx, 600, 120);
      await abortStarted;
      prep.stop();
      releaseExport!();
      await abortPromise;

      const diskAfterAbort = await loadDeck(existingId);
      assert.equal(diskAfterAbort?.slides[0].title, '旧版稳定标题');
      assert.equal(diskAfterAbort?.slides[0].status, 'done');
      assert.equal(diskAfterAbort?.stateRevision, revBefore);
      assert.equal(await readFile(pdfPath, 'utf8'), '%PDF-1.4 ORIGINAL-VALID');
      assert.equal((await readdir(deckDir(existingId))).some((f) => f.endsWith('.tmp')), false);

      // (c) Fresh .pptx import: export failure cleans up newly created empty folder & leaves zero orphan deck.json
      const freshPptx = path.join(root, 'brand-new.pptx');
      await writeFile(freshPptx, 'fake-new-pptx');
      const freshId = deckIdFor(freshPptx);
      assert.equal(existsSync(deckDir(freshId)), false);

      const prepFresh = new MockedPrepService();
      mode = 'throw';
      await prepFresh.prepare(freshPptx, 600, 120);
      assert.equal(prepFresh.deck, null);
      assert.equal(await loadDeck(freshId), null, 'failed fresh import must not leave orphan PDF-less deck.json');
      assert.equal(existsSync(deckDir(freshId)), false, 'failed fresh import must remove freshly created empty folder');

      // (d) Fresh .pptx import: stop() during export also cleans up freshly created empty folder
      mode = 'abort';
      const freshAbortStarted = new Promise<void>((r) => {
        onExportStart = r;
      });
      const freshAbortPromise = prepFresh.prepare(freshPptx, 600, 120);
      await freshAbortStarted;
      prepFresh.stop();
      releaseExport!();
      await freshAbortPromise;
      assert.equal(prepFresh.deck, null);
      assert.equal(await loadDeck(freshId), null);
      assert.equal(existsSync(deckDir(freshId)), false, 'aborted fresh import must remove freshly created empty folder');
    } finally {
      modAny._load = origLoad;
      if (prevPrep) require.cache[prepPath] = prevPrep;
      else delete require.cache[prepPath];
    }
  });
});

// ── #06: DeckScriptService.undoTurn preserves later manual timing/budget/lock edits & writes back budgets ──

test('#06: DeckScriptService.undoTurn never wipes later manual timing/budget/lock edits and writes back Studio budgets', async () => {
  await withIsolatedRoots('rel-06-', async () => {
    const writebacks: Array<{ studioId: string; patch: PrepToStudioPatch }> = [];
    const deck = makeDeck(
      'deck-issue-06',
      [
        {
          index: 1,
          sid: 101,
          hidden: false,
          title: '第一页',
          text: '核心架构说明'.repeat(20),
          notes: '',
          status: 'done',
          cards: makeCards('第一页原始讲稿。', '原定调一'),
        },
        {
          index: 2,
          sid: 102,
          hidden: false,
          title: '第二页',
          text: '落地路径说明'.repeat(20),
          notes: '',
          status: 'done',
          cards: makeCards('第二页原始讲稿。', '原定调二'),
        },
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
    prep.setStudioWriteback(async (studioId, patch) => {
      writebacks.push({ studioId, patch });
    });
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
                  thinking: '',
                  text: '',
                  toolCalls: [
                    {
                      id: 'tc-script-only',
                      name: 'edit_slide_scripts',
                      args: {
                        reason: '仅优化第一页讲稿',
                        updates: [{ slideNumber: 1, script: 'AI 改写后的第一页纯讲稿。' }],
                      },
                    },
                  ],
                };
              }
              if (turnScenario === 'script-and-budget') {
                return {
                  thinking: '',
                  text: '',
                  toolCalls: [
                    {
                      id: 'tc-both',
                      name: 'edit_slide_scripts',
                      args: {
                        reason: '同时调整第一页讲稿和预算',
                        updates: [{ slideNumber: 1, script: 'AI 带配速改写的第一页。', budgetSec: targetBudgetSec }],
                      },
                    },
                  ],
                };
              }
              return {
                thinking: '',
                text: '',
                toolCalls: [
                  {
                    id: 'tc-budget-only',
                    name: 'edit_slide_scripts',
                    args: {
                      reason: '仅调整第一页时长',
                      updates: [{ slideNumber: 1, budgetSec: 110 }],
                    },
                  },
                ],
              };
            }
            return { thinking: '', text: '本轮调整已完成。', toolCalls: [] };
          },
        }),
    });

    // (a) Pure-script AI turn -> user manually locks Slide 2 budget -> undoTurn must restore Slide 1 script & KEEP Slide 2 budget/lock!
    turnScenario = 'script-only';
    step = 0;
    await svc.sendChat({ prompt: '润色第一页讲稿', activeSlideIndex: 0 });
    const msgIdA = (await svc.getState()).messages.at(-1)!.id;
    assert.equal(prep.deck!.slides[0].cards!.verbatim.script, 'AI 改写后的第一页纯讲稿。');

    await prep.setBudget(2, 180);
    assert.equal(prep.deck!.timing!.slides[2].budgetSec, 180);
    assert.equal(prep.deck!.timing!.slides[2].locked, true);
    assert.equal(
      (await svc.getState()).undoableTurns?.[msgIdA]?.diverged,
      true,
      'manual setBudget must bump deck revision and mark prior turn diverged',
    );

    assert.equal(await svc.undoTurn(msgIdA), true);
    assert.equal(prep.deck!.slides[0].cards!.verbatim.script, '第一页原始讲稿。');
    assert.equal(prep.deck!.timing!.slides[2].budgetSec, 180, 'undoTurn must NOT wipe manual setBudget');
    assert.equal(prep.deck!.timing!.slides[2].locked, true, 'undoTurn must NOT wipe manual budget lock');

    // (b) AI turn changes script + budget -> user manually changes total timing -> undoTurn must restore script & preserve manual setTiming!
    turnScenario = 'script-and-budget';
    step = 0;
    await svc.sendChat({ prompt: '调整第一页讲稿和配速', activeSlideIndex: 0 });
    const msgIdB = (await svc.getState()).messages.at(-1)!.id;
    assert.equal(prep.deck!.timing!.slides[1].budgetSec, 95);

    await prep.setTiming(600, 120);
    assert.equal((await svc.getState()).undoableTurns?.[msgIdB]?.diverged, true);

    assert.equal(await svc.undoTurn(msgIdB), true);
    assert.equal(prep.deck!.slides[0].cards!.verbatim.script, '第一页原始讲稿。');
    assert.equal(prep.deck!.timing!.talkSec, 600, 'undoTurn must preserve subsequent manual setTiming talkSec');
    assert.equal(prep.deck!.timing!.qaSec, 120, 'undoTurn must preserve subsequent manual setTiming qaSec');

    // (c) AI turn changes script + budget -> NO subsequent edits -> undoTurn restores timing AND writes back budgetsBySlideId to Studio!
    const preBudgetSlide1 = prep.deck!.timing!.slides[1].budgetSec;
    const preBudgetSlide2 = prep.deck!.timing!.slides[2].budgetSec;
    turnScenario = 'script-and-budget';
    targetBudgetSec = 135;
    step = 0;
    await svc.sendChat({ prompt: '把第一页调到 135 秒并重写', activeSlideIndex: 0 });
    const msgIdC = (await svc.getState()).messages.at(-1)!.id;
    assert.equal((await svc.getState()).undoableTurns?.[msgIdC]?.diverged, undefined);
    assert.equal(prep.deck!.timing!.slides[1].budgetSec, 135);

    writebacks.length = 0;
    assert.equal(await svc.undoTurn(msgIdC), true);
    assert.equal(prep.deck!.timing!.slides[1].budgetSec, preBudgetSlide1, 'non-diverged timing turn must restore slide 1 budget');
    assert.equal(prep.deck!.timing!.slides[2].budgetSec, preBudgetSlide2, 'non-diverged timing turn must restore slide 2 budget');
    const wb = writebacks.find((w) => w.studioId === 'studio-linked-06');
    assert.ok(wb, 'undoTurn on Studio-linked deck must trigger writeback');
    assert.equal(wb!.patch.talkSec, 600);
    assert.equal(wb!.patch.qaSec, 120);
    assert.deepEqual(wb!.patch.budgetsBySlideId, {
      'st-s1': preBudgetSlide1,
      'st-s2': preBudgetSlide2,
    });

    // (d) Budget-only AI turn -> user manually edits Slide 1 script -> undoTurn must NOT wipe Slide 1's manual script edit!
    turnScenario = 'budget-only';
    step = 0;
    await svc.sendChat({ prompt: '只把第一页调到 110 秒', activeSlideIndex: 0 });
    const msgIdD = (await svc.getState()).messages.at(-1)!.id;
    assert.equal(prep.deck!.timing!.slides[1].budgetSec, 110);

    await prep.updateCards(1, makeCards('预算调整后用户手写的新讲稿', '新定调'));
    assert.equal(await svc.undoTurn(msgIdD), true);
    assert.equal(
      prep.deck!.slides[0].cards!.verbatim.script,
      '预算调整后用户手写的新讲稿',
      'undoing a budget-only turn must never clobber later manual script edits on that slide',
    );
  });
});

// ── #07: StudioService.syncToPrep() preserves/persists stable DeckSlide.id ──

test('#07: StudioService.syncToPrep() persists stable DeckSlide.id on first sync and preserves scriptRevisions across re-sync & reorder', async () => {
  await withIsolatedRoots('rel-07-', async () => {
    const project = await createSavedStudioProject('proj-issue-07', [
      makeStudioSlide('st-a', '第一页：背景', 60),
      makeStudioSlide('st-b', '第二页：架构', 90),
      makeStudioSlide('st-c', '第三页：成效', 75),
    ]);
    const studio = new StudioService({
      pdfExporter: async (_id, outPath) => {
        await writeFile(outPath, '%PDF-1.4 sync-07');
      },
    });
    studio.project = project;

    // First sync: raw deck.json on disk must already have stable, unique slide IDs persisted
    const deckId = await studio.syncToPrep(true);
    assert.ok(deckId);
    const rawDiskFirst = JSON.parse(await readFile(path.join(deckDir(deckId!), 'deck.json'), 'utf8')) as Deck;
    const [idA, idB, idC] = rawDiskFirst.slides.map((s) => s.id);
    assert.ok(idA && idA.startsWith('ds-'));
    assert.ok(idB && idB.startsWith('ds-'));
    assert.ok(idC && idC.startsWith('ds-'));
    assert.equal(new Set([idA, idB, idC]).size, 3);

    // Record script revisions keyed by those slide IDs in Prep's script-workspace.json
    const ws = emptyDeckScriptWorkspace();
    assert.ok(
      pushDeckScriptRevision(ws, idA!, {
        revId: 'rev-a1',
        reason: 'A 页历史修订',
        source: 'manual',
        cards: makeCards('A 页历史版本讲稿'),
      }),
    );
    assert.ok(
      pushDeckScriptRevision(ws, idC!, {
        revId: 'rev-c1',
        reason: 'C 页历史修订',
        source: 'agent',
        cards: makeCards('C 页历史版本讲稿'),
      }),
    );
    await saveDeckScriptWorkspace(deckId!, ws, { requireDeckDir: true });

    // Reorder slides in Studio ([C, D(new), A, B]) and re-sync!
    const newSlideD = makeStudioSlide('st-d', '新增页：安全边界', 50);
    studio.project.slides = [
      studio.project.slides[2], // st-c
      newSlideD,                // st-d (brand new)
      studio.project.slides[0], // st-a
      studio.project.slides[1], // st-b
    ];
    await saveStudioProject(studio.project);

    const deckId2 = await studio.syncToPrep(true);
    assert.equal(deckId2, deckId);

    const rawDiskSecond = JSON.parse(await readFile(path.join(deckDir(deckId!), 'deck.json'), 'utf8')) as Deck;
    assert.equal(rawDiskSecond.slides.length, 4);
    assert.equal(rawDiskSecond.slides[0].id, idC, 'reordered slide C must keep its stable DeckSlide.id');
    assert.equal(rawDiskSecond.slides[2].id, idA, 'reordered slide A must keep its stable DeckSlide.id');
    assert.equal(rawDiskSecond.slides[3].id, idB, 'reordered slide B must keep its stable DeckSlide.id');
    const idD = rawDiskSecond.slides[1].id;
    assert.ok(idD && idD.startsWith('ds-'));
    assert.equal(new Set([idA, idB, idC, idD]).size, 4, 'newly inserted slide D must receive a unique stable id');

    // Opening in Prep + DeckScriptService must still match all saved scriptRevisions
    const prep = new PrepService();
    await prep.openDeck(deckId!);
    const deckScript = new DeckScriptService(prep);
    const scriptState = await deckScript.getState();
    assert.equal(scriptState.scriptRevisions[idA!]?.[0]?.revId, 'rev-a1');
    assert.equal(scriptState.scriptRevisions[idC!]?.[0]?.revId, 'rev-c1');
    const reloadedWs = await loadDeckScriptWorkspace(deckId!);
    assert.equal(reloadedWs.scriptRevisions[idA!]?.length, 1);
    assert.equal(reloadedWs.scriptRevisions[idC!]?.length, 1);
  });
});

// ── #08: StudioService.buildPreviewDeck() honors per-slide budgetSec consistently with syncToPrep() ──

test('#08: StudioService.buildPreviewDeck() honors custom per-slide budgetSec and matches syncToPrep() timing', async () => {
  await withIsolatedRoots('rel-08-', async () => {
    const project = await createSavedStudioProject('proj-issue-08', [
      makeStudioSlide('s1', '封面页', 35),
      makeStudioSlide('s2', '核心方案', 140),
      makeStudioSlide('s3', '隐藏备份页', 90, { skip: true }),
      makeStudioSlide('s4', '实施计划', 85),
    ]);
    const studio = new StudioService({
      pdfExporter: async (_id, outPath) => {
        await writeFile(outPath, '%PDF-1.4 sync-08');
      },
    });
    studio.project = project;

    const preview = studio.buildPreviewDeck(project);
    assert.ok(preview?.timing);
    assert.equal(preview!.timing!.talkSec, 600);
    assert.equal(preview!.timing!.qaSec, 180);
    assert.equal(preview!.timing!.slides[1]?.budgetSec, 35);
    assert.equal(preview!.timing!.slides[2]?.budgetSec, 140);
    assert.equal(preview!.timing!.slides[3], undefined, 'skipped slide must get no budget');
    assert.equal(preview!.timing!.slides[4]?.budgetSec, 85);

    const deckId = await studio.syncToPrep(true);
    const synced = await loadDeck(deckId!);
    assert.ok(synced?.timing);
    assert.deepEqual(preview!.timing, synced!.timing, 'buildPreviewDeck timing must match syncToPrep timing');

    // When outline.talkSec is missing/unset, fall back to sum of visible slides' budgetSec instead of hardcoded 900
    const noOutlineProject: StudioProject = {
      ...project,
      id: 'proj-issue-08-no-outline',
      outline: undefined,
      linkedDeckId: undefined,
    };
    const previewNoOutline = studio.buildPreviewDeck(noOutlineProject);
    assert.ok(previewNoOutline?.timing);
    assert.equal(
      previewNoOutline!.timing!.talkSec,
      35 + 140 + 85,
      'missing outline.talkSec should fall back to sum of visible slides budgetSec (260), not 900',
    );
    assert.equal(previewNoOutline!.timing!.slides[1]?.budgetSec, 35);
    assert.equal(previewNoOutline!.timing!.slides[2]?.budgetSec, 140);
    assert.equal(previewNoOutline!.timing!.slides[3], undefined);
    assert.equal(previewNoOutline!.timing!.slides[4]?.budgetSec, 85);

    // Direct helper check when neither outline.talkSec nor positive slide budgets exist -> falls back to 900
    const zeroBudgetSlides = project.slides.map((s) => ({ ...s, budgetSec: 0 }));
    const fallbackTiming = buildStudioTiming(
      { outline: undefined, slides: zeroBudgetSlides },
      previewNoOutline!.slides,
    );
    assert.equal(fallbackTiming.talkSec, 900);
  });
});

// ── #10: Regenerate All on Studio-linked deck must NOT create duplicate slides.pdf deck or break alignment ──

test('#10: PrepService.prepare() on Studio-linked deck regenerates in-place without duplicating deck or breaking Studio alignment', async () => {
  await withIsolatedRoots('rel-10-', async () => {
    const project = await createSavedStudioProject(
      'proj-issue-10',
      [
        makeStudioSlide('st-10-1', '开篇定调', 45, {
          cards: makeCards('用户手改的第一页旧稿', '手改定调'),
          cardsEdited: true,
        }),
        makeStudioSlide('st-10-2', '隐藏备份页', 60, { skip: true }),
        makeStudioSlide('st-10-3', '价值收益', 90),
      ],
      { wikiId: 'wiki-hospital-10' },
    );

    const studio = new StudioService({
      pdfExporter: async (_id, outPath) => {
        await writeFile(outPath, '%PDF-1.4 studio-10-valid');
      },
    });
    studio.project = project;
    const deckId = await studio.syncToPrep(true);
    assert.ok(deckId);
    const syncedBefore = await loadDeck(deckId!);
    assert.ok(syncedBefore);
    const originalSlideIds = syncedBefore!.slides.map((s) => s.id);
    assert.equal((await listDecks()).length, 1);

    const generatedSlideIndices: number[] = [];
    const writebacks: Array<{ studioId: string; patch: PrepToStudioPatch }> = [];

    const modAny = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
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
              out.set(s.index, makeCards(`全量重生后的第 ${s.index} 页口播`, `重生标题 ${s.index}`));
            }
            await params.onBatchComplete?.(out);
            return { missingSlides: [] };
          },
          generateTrims: async () => new Map(),
        };
      }
      if (request === './pdf-slides') {
        return {
          readPdfSlides: async () => {
            throw new Error('BUG: prepare() must NOT re-parse slides.pdf on a Studio-linked deck!');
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
      const prep = new MockedPrepService();
      prep.setStudioWriteback(async (studioId, patch) => {
        writebacks.push({ studioId, patch });
      });

      // Even without pre-opening the deck, calling prepare() with `<decksRoot>/<deckId>/slides.pdf` must
      // detect the Studio-linked deck and regenerate in-place!
      await prep.prepare(syncedBefore!.sourcePath, 480, 120);

      const allDecks = await listDecks();
      assert.equal(allDecks.length, 1, 'must NOT create a duplicate slides.pdf deck');
      assert.equal(allDecks[0].id, deckId);
      assert.equal(allDecks[0].name, '智慧学校升级方案.pdf', 'deck.name must NOT become slides.pdf');

      const after = await loadDeck(deckId!);
      assert.ok(after);
      assert.equal(after!.id, deckId);
      assert.equal(after!.name, '智慧学校升级方案.pdf');
      assert.equal(after!.studio?.studioId, project.id);
      assert.deepEqual(after!.studio?.slideIds, ['st-10-1', 'st-10-2', 'st-10-3']);
      assert.equal(after!.wikiId, 'wiki-hospital-10');
      assert.match(after!.brief?.background ?? '', /面向校领导汇报/);
      assert.equal(after!.slides.length, 3, 'hidden slide must remain aligned with studio.slideIds');
      assert.equal(after!.slides[1].hidden, true);
      assert.deepEqual(
        after!.slides.map((s) => s.id),
        originalSlideIds,
        'stable slide IDs must be preserved',
      );
      assert.equal(after!.timing?.talkSec, 480);
      assert.equal(after!.timing?.qaSec, 120);

      // Only visible slides (1 and 3, including previously hand-edited slide 1) were regenerated
      assert.deepEqual(generatedSlideIndices.sort(), [1, 3]);
      assert.equal(after!.slides[0].cards?.verbatim.script, '全量重生后的第 1 页口播');
      assert.equal(after!.slides[0].edited, false);
      assert.equal(after!.slides[2].cards?.verbatim.script, '全量重生后的第 3 页口播');

      // Timing and regenerated cards were written back to Studio
      assert.ok(
        writebacks.some((w) => w.studioId === project.id && w.patch.talkSec === 480 && w.patch.qaSec === 120),
        'updated timing must be written back to Studio',
      );
      assert.ok(
        writebacks.some(
          (w) =>
            w.studioId === project.id &&
            w.patch.cardsBySlideId?.['st-10-1']?.cards.verbatim.script === '全量重生后的第 1 页口播' &&
            w.patch.cardsBySlideId?.['st-10-3']?.cards.verbatim.script === '全量重生后的第 3 页口播',
        ),
        'regenerated cards must be written back to Studio',
      );
    } finally {
      modAny._load = origLoad;
      if (prevPrep) require.cache[prepPath] = prevPrep;
      else delete require.cache[prepPath];
    }

    // Frontend guard: main.tsx routes Studio-linked generateAll through setTiming + prepGenerateDeckScripts,
    // and LengthDialog prefers matchedDeck.name over sourcePath basename ("slides.pdf").
    const mainTsx = await readFile(path.resolve(__dirname, '../src/prep/main.tsx'), 'utf8');
    const genAllSection = mainTsx.slice(
      mainTsx.indexOf('const generateAll = useCallback('),
      mainTsx.indexOf('const deleteDeck = useCallback('),
    );
    assert.match(genAllSection, /deck\.studio\?\.studioId/);
    assert.match(genAllSection, /api\.setTiming\(talkSec,\s*qaSec\)/);
    assert.match(genAllSection, /api\.prepGenerateDeckScripts\(/);
    assert.match(genAllSection, /preserveEdited:\s*false/);
    assert.match(mainTsx, /info\?\.name \?\? matchedDeck\?\.name \?\? sourcePath\.split\('\/'\)\.pop\(\)/);
  });
});
