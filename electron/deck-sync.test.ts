// Run with `npm test`. Telling which slide is which after the presentation was edited, carrying things across,
// Studio -> Prep sync snapshotting, PrepService / Pacer / CardGenerator / PPTX / PDF resilience.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import Module from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import JSZip from 'jszip';
import { deckDir, deckIdFor, loadDeck, removeDeck, resolveDeckIdFor, saveDeck } from './deck-store';
import { carrySlides, carryTiming, driftOf, ensureDeckSlideIds, matchSlides, renumbers, slidesToRedo } from './deck-sync';
import { makeTiming, plannedTotal, withBudget } from './pace';
import { Pacer } from './pacer';
import { type PdfImageElectronRuntime, renderPdfPageJpegCrossPlatform } from './pdf-image';
import { MAX_PDF_PAGES, readPdfSlides } from './pdf-slides';
import { exportPresentationPdf, waitForFinishedFile } from './ppt-export';
import { extractLayoutSection } from './ppt-styles';
import { readPptxForStudio, readSlides } from './pptx-text';
import { renumbered } from './rehearsal';
import { saveRehearsal } from './rehearsal-store';
import { handleStudioRequest, resolveStudioUrlToFilePath } from './studio-protocol';
import {
  extractRelativeLocalMediaPaths,
  normalizeSyncedMediaRelPath,
  snapshotSyncedStage,
  StudioService,
} from './studio-service';
import {
  saveStudioProject,
  studioAssetsDir,
  studioDeckDir,
  studioDeckHtmlPath,
  studioProjectDir,
  writeDeckHtmlFromProject,
  writeDeckSidecar,
} from './studio-store';
import type {
  Deck,
  DeckSlide,
  PptState,
  Rehearsal,
  Renumbering,
  SlideCards,
  SlideSource,
  StudioProject,
  StudioSlide,
} from './types';

const REPO_ROOT = path.resolve(__dirname, '..');

const TOPICS = [
  '项目背景与现状',
  '用户访谈里听到的三个问题',
  '方案总览：一个入口三条链路',
  '技术架构和数据流向',
  '上线计划与里程碑',
  '投入产出测算',
  '风险与应对措施',
  '需要各位支持的事项',
];

const deck = (n = TOPICS.length): SlideSource[] =>
  TOPICS.slice(0, n).map((title, i) => ({
    index: i + 1,
    hidden: false,
    title,
    text: `${title}的要点：第一条说明，第二条说明，第三条说明。`,
    notes: '',
    sid: 256 + i,
    media: `a${i}`,
  }));
const file = (slides: SlideSource[]): SlideSource[] => slides.map((s, i) => ({ ...s, index: i + 1 }));
const legacy = (slides: SlideSource[]): SlideSource[] => slides.map(({ sid: _sid, media: _media, ...s }) => s);
const added = (title: string, sid = 900): SlideSource => ({
  index: 0,
  hidden: false,
  title,
  text: `${title}：这是后来补的一页，讲补充材料。`,
  notes: '',
  sid,
  media: 'new',
});
const from = (before: SlideSource[], after: SlideSource[]) => matchSlides(before, after).rows.map((r) => r.from);

async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function withIsolatedSyncRoots<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  return withTempDir(prefix, async (dir) => {
    const prevStudio = process.env.STUDIO_TEST_ROOT;
    const prevDeck = process.env.DECK_TEST_ROOT;
    process.env.STUDIO_TEST_ROOT = path.join(dir, 'studio');
    process.env.DECK_TEST_ROOT = path.join(dir, 'decks');
    try {
      return await fn(dir);
    } finally {
      if (prevStudio === undefined) delete process.env.STUDIO_TEST_ROOT;
      else process.env.STUDIO_TEST_ROOT = prevStudio;
      if (prevDeck === undefined) delete process.env.DECK_TEST_ROOT;
      else process.env.DECK_TEST_ROOT = prevDeck;
    }
  });
}

function cardsFor(tag: string): SlideCards {
  return {
    guidance: { headline: tag, flow: [tag], keyFacts: [], transition: '' },
    verbatim: { script: `${tag} 的口播内容` },
  };
}

function makeCards(headline: string, script: string): SlideCards {
  return {
    guidance: {
      headline,
      flow: ['核心观点', '关键依据'],
      keyFacts: ['指标 95%'],
      transition: '我们接着看下一页',
    },
    verbatim: { script },
  };
}

function buildMinimalPdfBuffer(pageCount: number): Buffer {
  const chunks: string[] = ['%PDF-1.4\n'];
  const offsets: number[] = [0];
  let offset = Buffer.byteLength(chunks[0], 'utf8');
  const pushObj = (id: number, body: string) => {
    offsets[id] = offset;
    const text = `${id} 0 obj\n${body}\nendobj\n`;
    chunks.push(text);
    offset += Buffer.byteLength(text, 'utf8');
  };
  const kids = Array.from({ length: pageCount }, (_, i) => `${i + 3} 0 R`).join(' ');
  pushObj(1, '<< /Type /Catalog /Pages 2 0 R >>');
  pushObj(2, `<< /Type /Pages /Count ${pageCount} /Kids [ ${kids} ] >>`);
  for (let i = 0; i < pageCount; i++) {
    pushObj(i + 3, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>');
  }
  const xrefStart = offset;
  const totalObjs = pageCount + 3;
  let xref = `xref\n0 ${totalObjs}\n0000000000 65535 f \n`;
  for (let id = 1; id < totalObjs; id++) {
    xref += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`;
  }
  xref += `trailer\n<< /Size ${totalObjs} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  chunks.push(xref);
  return Buffer.from(chunks.join(''), 'utf8');
}

async function buildSyntheticPptx(
  outPath: string,
  slides: Array<{ title: string; body: string; images?: Array<{ target: string; data: Buffer }> }>,
): Promise<void> {
  const zip = new JSZip();
  const sldIds: string[] = [];
  const presRels: string[] = [];
  const writtenTargets = new Set<string>();

  for (let i = 0; i < slides.length; i++) {
    const n = i + 1;
    const rId = `rId${n}`;
    sldIds.push(`<p:sldId id="${255 + n}" r:id="${rId}"/>`);
    presRels.push(
      `<Relationship Id="${rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${n}.xml"/>`,
    );

    const s = slides[i];
    const slideXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree>
    <p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>${s.title}</a:t></a:r></a:p></p:txBody></p:sp>
    <p:sp><p:nvSpPr><p:nvPr/></p:nvSpPr><p:txBody><a:p><a:r><a:t>${s.body}</a:t></a:r></a:p></p:txBody></p:sp>
  </p:spTree></p:cSld>
</p:sld>`;
    zip.file(`ppt/slides/slide${n}.xml`, slideXml);

    const relEntries: string[] = [];
    if (s.images) {
      s.images.forEach((img, idx) => {
        relEntries.push(
          `<Relationship Id="rImg${idx + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/${img.target}"/>`,
        );
        if (!writtenTargets.has(img.target)) {
          writtenTargets.add(img.target);
          zip.file(`ppt/media/${img.target}`, img.data);
        }
      });
    }
    zip.file(
      `ppt/slides/_rels/slide${n}.xml.rels`,
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relEntries.join('')}</Relationships>`,
    );
  }

  zip.file(
    'ppt/presentation.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst>${sldIds.join('')}</p:sldIdLst></p:presentation>`,
  );
  zip.file(
    'ppt/_rels/presentation.xml.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${presRels.join('')}</Relationships>`,
  );

  // Use fastest DEFLATE level 1 so large zero-filled test fixtures compress quickly while preserving exact uncompressed sizes.
  const buf = await zip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 1 },
  });
  await writeFile(outPath, buf);
}

async function makeStudioProject(
  id: string,
  opts?: { extraSectionHtml?: string; logoAsset?: string; styleId?: 'azure-white' | 'navy-crimson' },
): Promise<StudioProject> {
  const styleId = opts?.styleId ?? 'azure-white';
  const base1 = extractLayoutSection(styleId, 'cover', { label: '01 封面', slotPrefix: 'p01' });
  const base2 = extractLayoutSection(styleId, 'cards-5', { label: '02 方案', slotPrefix: 'p02' });
  const section2 = opts?.extraSectionHtml
    ? base2.replace('</section>', `${opts.extraSectionHtml}</section>`)
    : base2;

  const slides: StudioSlide[] = [
    {
      id: `${id}-s1`,
      layoutId: 'cover',
      chapter: '开场',
      title: '智慧架构方案',
      conclusion: '统一底座',
      status: 'done',
      sectionHtml: base1,
      cards: cardsFor('封面讲稿'),
      budgetSec: 45,
    },
    {
      id: `${id}-s2`,
      layoutId: 'cards-5',
      chapter: '核心能力',
      title: '五大能力全景',
      conclusion: '全流程闭环',
      status: 'done',
      sectionHtml: section2,
      cards: cardsFor('能力讲稿'),
      budgetSec: 75,
    },
  ];

  const project: StudioProject = {
    id,
    title: '回归测试方案',
    phase: 'ready',
    createdAt: '2026-12-09T08:00:00.000Z',
    updatedAt: '2026-12-09T08:00:00.000Z',
    deckVersion: 0,
    brief: { background: '技术决策层汇报', notes: '', files: [] },
    outline: {
      projectName: '回归测试方案',
      audience: 'CTO',
      positioning: '可控高可用',
      coreBase: '原生智能引擎',
      boundaries: [],
      styleId,
      brandName: '测试科技',
      ...(opts?.logoAsset ? { logoAsset: opts.logoAsset } : {}),
      talkSec: 600,
      qaSec: 300,
      slides: [],
    },
    slides,
    messages: [],
    revisions: {},
  };
  await writeDeckHtmlFromProject(project);
  return project;
}

// ── 1. Core Slide Matching, Drift Detection, Carry & Renumbering ─────────────

test('nothing changed: no drift, every slide where it was', () => {
  const plan = matchSlides(deck(), deck());
  assert.equal(driftOf(plan, deck()), null);
  assert.equal(renumbers(plan), false);
  assert.deepEqual(plan.to, { 1: 1, 2: 2, 3: 3, 4: 4, 5: 5, 6: 6, 7: 7, 8: 8 });
});

test('a slide added in the middle: the ones after it keep their cards under new numbers', () => {
  const before = deck(5);
  const after = file([before[0], before[1], added('补充：竞品对比'), before[2], before[3], before[4]]);
  const plan = matchSlides(before, after);
  assert.deepEqual(plan.rows.map((r) => r.from), [1, 2, null, 3, 4, 5]);
  assert.deepEqual(plan.to, { 1: 1, 2: 2, 3: 4, 4: 5, 5: 6 });
  const drift = driftOf(plan, before)!;
  assert.deepEqual([drift.added, drift.changed, drift.removed, drift.moved], [[3], [], [], 3]);
  assert.deepEqual(drift.seams, [2]);
  assert.deepEqual(slidesToRedo(drift, true), [3]);
  assert.ok(renumbers(plan));
});

test('a slide removed: reported by its old number', () => {
  const before = deck(5);
  const after = file([before[0], before[1], before[3], before[4]]);
  const plan = matchSlides(before, after);
  const drift = driftOf(plan, before)!;
  assert.deepEqual(plan.removed, [3]);
  assert.deepEqual([drift.removed, drift.moved, drift.seams, slidesToRedo(drift, true)], [[3], 2, [2], []]);
});

test('the last slide removed: the one before it now ends the talk', () => {
  const before = deck(4);
  const drift = driftOf(matchSlides(before, file(before.slice(0, 3))), before)!;
  assert.deepEqual([drift.removed, drift.moved, drift.seams], [[4], 0, [3]]);
});

test('a slide moved keeps its cards; nothing is written again', () => {
  const before = deck(5);
  const after = file([before[0], before[3], before[1], before[2], before[4]]);
  const plan = matchSlides(before, after);
  assert.deepEqual(plan.rows.map((r) => r.from), [1, 4, 2, 3, 5]);
  const drift = driftOf(plan, before)!;
  assert.deepEqual([drift.moved, slidesToRedo(drift, true)], [3, []]);
  assert.deepEqual(drift.seams, [1, 2, 4]);
});

test('reworded and moved at once: the id says which slide it is', () => {
  const before = deck(5);
  const rewritten = { ...before[3], title: '完全换了一个标题', text: '里面的字也全都重写过了，和原来没有一句相同。' };
  const plan = matchSlides(before, file([rewritten, before[0], before[1], before[2], before[4]]));
  assert.deepEqual(plan.rows[0], { index: 1, from: 4, change: 'text', hid: false });
  assert.deepEqual(driftOf(plan, before)!.changed, [1]);
});

test('notes changed count as words changed', () => {
  const before = deck(3);
  const after = file([before[0], { ...before[1], notes: '这里要提一下上周的事故' }, before[2]]);
  assert.deepEqual(driftOf(matchSlides(before, after), before)!.changed, [2]);
});

test('a swapped picture is its own kind of change, and optional', () => {
  const before = deck(4);
  const after = file([before[0], { ...before[1], media: 'zz' }, before[2], before[3]]);
  const drift = driftOf(matchSlides(before, after), before)!;
  assert.deepEqual([drift.changed, drift.pictures, drift.seams], [[], [2], []]);
  assert.deepEqual(slidesToRedo(drift, true), [2]);
  assert.deepEqual(slidesToRedo(drift, false), []);
});

test('cards made before pictures were fingerprinted: a picture never counts as changed', () => {
  const before = legacy(deck(4));
  assert.equal(driftOf(matchSlides(before, deck(4)), before), null);
});

test('without ids: added, removed and reworded slides are told apart by what they say', () => {
  const before = legacy(deck(6));
  const reworded = { ...before[4], text: `${before[4].text}另外补了一句新的说明。` };
  const after = legacy(file([before[0], added('补充：竞品对比'), before[1], before[3], reworded, before[5]]));
  const plan = matchSlides(before, after);
  assert.deepEqual(plan.rows.map((r) => r.from), [1, null, 2, 4, 5, 6]);
  assert.deepEqual(plan.removed, [3]);
  const drift = driftOf(plan, before)!;
  assert.deepEqual([drift.added, drift.changed, drift.removed], [[2], [5], [3]]);
});

test('without ids: a slide rewritten where it stood is still that slide', () => {
  const before = legacy(deck(4));
  const after = [...before];
  after[2] = { ...before[2], title: '换了个讲法', text: '从头写过，一个词都没留。' };
  const plan = matchSlides(before, after);
  assert.deepEqual(plan.rows[2], { index: 3, from: 3, change: 'text', hid: false });
  assert.deepEqual(plan.removed, []);
});

test('without ids: a moved slide is found again', () => {
  const before = legacy(deck(5));
  assert.deepEqual(from(before, file([before[0], before[3], before[1], before[2], before[4]])), [1, 4, 2, 3, 5]);
});

test('ids handed out afresh by another tool are not believed', () => {
  const before = deck(5);
  const after = before.map((s, i) => ({ ...s, sid: before[(i + 1) % 5].sid }));
  const plan = matchSlides(before, after);
  assert.deepEqual(plan.rows.map((r) => r.from), [1, 2, 3, 4, 5]);
  assert.equal(driftOf(plan, before), null);
});

test('picture-only slides with no words: order and picture tell them apart', () => {
  const blank = (index: number, media: string): SlideSource => ({ index, hidden: false, title: '', text: '', notes: '', media });
  const before = [blank(1, 'x'), blank(2, 'y'), blank(3, 'z')];
  const plan = matchSlides(before, [blank(1, 'y'), blank(2, 'z')]);
  assert.deepEqual(plan.rows.map((r) => r.from), [2, 3]);
  assert.deepEqual(plan.removed, [1]);
});

test('hidden or shown again: noted, cards kept', () => {
  const before = deck(3);
  const after = file([before[0], { ...before[1], hidden: true }, before[2]]);
  const drift = driftOf(matchSlides(before, after), before)!;
  assert.deepEqual([drift.hidden, slidesToRedo(drift, true)], [[2], []]);
});

test('cards edited by hand are left alone and said so', () => {
  const before: (SlideSource & { edited?: boolean })[] = deck(4);
  before[1].edited = true;
  const after = file([before[0], { ...before[1], text: '改了正文' }, { ...before[2], text: '也改了正文' }, before[3]]);
  const drift = driftOf(matchSlides(before, after), before)!;
  assert.deepEqual([drift.changed, drift.byHand], [[3], [2]]);
  assert.deepEqual(slidesToRedo(drift, true), [3]);
});

test('carrySlides: cards, edits and advice follow the slide', () => {
  const cards = (label: string) => ({ label }) as unknown as DeckSlide['cards'];
  const before: DeckSlide[] = deck(3).map((s) => ({
    ...s,
    status: 'done',
    cards: cards(`c${s.index}`),
    trim: { priority: 'must', brief: `t${s.index}` },
  }));
  before[2].edited = true;
  const after = file([added('新的开场'), before[0], before[2]]);
  const slides = carrySlides(before, after, matchSlides(before, after));
  assert.deepEqual(
    slides.map((s) => [s.index, s.status, (s.cards as unknown as { label: string } | undefined)?.label, s.trim?.brief, s.edited]),
    [
      [1, 'pending', undefined, undefined, undefined],
      [2, 'done', 'c1', 't1', undefined],
      [3, 'done', 'c3', 't3', true],
    ],
  );
  assert.equal(slides[0].title, '新的开场');
});

test('carryTiming: locks and rehearsal seconds follow the slide, and the total holds', () => {
  const before = deck(5);
  let timing = makeTiming(before, 600, 0);
  timing = withBudget(timing, before, 4, 200);
  timing = { ...timing, learned: { at: 1, secs: { 1: 50, 2: 60, 3: 70, 4: 190, 5: 80 } } };
  const after = file([added('新的开场'), before[0], before[2], before[3], before[4]]);
  const plan = matchSlides(before, after);
  const carried = carryTiming(timing, plan.to);
  assert.deepEqual(plan.to, { 1: 2, 3: 3, 4: 4, 5: 5 });
  assert.deepEqual(carried.slides[4], { budgetSec: 200, locked: true });
  assert.equal(carried.slides[2].budgetSec, timing.slides[1].budgetSec);
  assert.deepEqual(carried.learned, { at: 1, secs: { 2: 50, 3: 70, 4: 190, 5: 80 } });
  const next = makeTiming(after, 600, 0, carried);
  assert.deepEqual(next.slides[4], { budgetSec: 200, locked: true });
  assert.equal(Object.keys(next.slides).length, 5);
  assert.equal(plannedTotal(next), 600 - next.reserveSec);
  assert.ok(next.slides[1].budgetSec > 0);
  assert.deepEqual(next.learned, carried.learned);
});

test('renumbered: an earlier rehearsal reads in today’s numbers', () => {
  const row = (index: number, actualSec: number) => ({ index, plannedSec: 60, actualSec, visits: 1 });
  const record: Rehearsal = {
    startedAt: 1000,
    deckName: 'demo.pptx',
    talkSec: 300,
    qaSec: 0,
    talkElapsedSec: 290,
    qaElapsedSec: 0,
    slides: [row(1, 50), row(2, 60), row(3, 70), row(4, 110)],
  };
  assert.equal(renumbered(record, undefined), record);
  assert.equal(renumbered(record, [{ at: 500, to: { 1: 2, 2: 1 } }]), record);
  const moves: Renumbering[] = [
    { at: 2000, to: { 1: 2, 3: 3, 4: 4 } },
    { at: 3000, to: { 1: 2, 2: 3, 3: 4, 4: 1 } },
  ];
  const now = renumbered(record, moves);
  assert.deepEqual(now.slides.map((s) => [s.index, s.actualSec]), [[1, 110], [3, 50], [4, 70]]);
  assert.equal(now.talkElapsedSec, 290);
  assert.deepEqual(
    renumbered({ ...record, startedAt: 2500 }, moves).slides.map((s) => [s.index, s.actualSec]),
    [[1, 110], [2, 50], [3, 60], [4, 70]],
  );
});

// ── 2. Studio -> Prep Sync Snapshotting, Trash Safety & Theme Hash ───────────

test('P1-4: removeStudioProject propagates shell.trashItem error without deleting directory when STUDIO_TEST_ROOT is unset', async () => {
  const userDataDir = await mkdtemp(path.join(os.tmpdir(), 'studio-prod-userdata-'));
  const prevStudioRoot = process.env.STUDIO_TEST_ROOT;
  const trashCalls: string[] = [];
  let shouldFailTrash = true;

  const modAny = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = modAny._load;
  const storePath = require.resolve('./studio-store');
  const prevStoreCache = require.cache[storePath];

  try {
    delete process.env.STUDIO_TEST_ROOT;
    delete require.cache[storePath];

    modAny._load = function patchedLoad(request: string, parent: unknown, isMain: boolean) {
      if (request === 'electron') {
        return {
          app: { getPath: () => userDataDir },
          shell: {
            trashItem: async (target: string) => {
              trashCalls.push(target);
              if (shouldFailTrash) throw new Error('Trash unavailable (EACCES)');
              await rm(target, { recursive: true, force: true });
            },
          },
        };
      }
      return origLoad.call(this, request, parent, isMain);
    };

    const prodStore = require('./studio-store') as typeof import('./studio-store');
    const id = 'prodproj0001';
    const projDir = prodStore.studioProjectDir(id);
    await mkdir(projDir, { recursive: true });
    await writeFile(path.join(projDir, 'project.json'), '{"keep":true}', 'utf8');

    await assert.rejects(() => prodStore.removeStudioProject(id), /Trash unavailable \(EACCES\)/);
    assert.deepEqual(trashCalls, [projDir]);
    assert.equal(existsSync(projDir), true);

    shouldFailTrash = false;
    await prodStore.removeStudioProject(id);
    assert.equal(trashCalls.length, 2);
    assert.equal(existsSync(projDir), false);
  } finally {
    modAny._load = origLoad;
    if (prevStoreCache) require.cache[storePath] = prevStoreCache;
    else delete require.cache[storePath];
    if (prevStudioRoot === undefined) delete process.env.STUDIO_TEST_ROOT;
    else process.env.STUDIO_TEST_ROOT = prevStudioRoot;
    await rm(userDataDir, { recursive: true, force: true });
  }
});

test('P2-2: syncToPrep snapshots all referenced local media independently of the original Studio project, prunes stale files, and backfills missing media', async () => {
  await withIsolatedSyncRoots('codex-sync-media-', async () => {
    const studioId = 'syncmedia001';
    const extraHtml = `
      <div style="background-image:url('assets/bg-pattern.png?v=2')">
        <img src="assets/hero.png" />
        <img data-src="./assets/sub/lazy.webp" />
        <video poster="assets/poster.jpg"><source src="assets/clips/demo.mp4" type="video/mp4" /></video>
        <svg><image href="assets/vector-icon.svg" /><image xlink:href="assets/xlink-icon.svg" /></svg>
        <img src="https://example.com/remote.png" />
        <img src="data:image/png;base64,iVBORw0KGgo=" />
        <img src="../escape.png" />
      </div>
    `;

    const project = await makeStudioProject(studioId, {
      extraSectionHtml: extraHtml,
      logoAsset: 'assets/brand-logo.svg',
    });

    const assetsRoot = studioAssetsDir(studioId);
    await mkdir(path.join(assetsRoot, 'sub'), { recursive: true });
    await mkdir(path.join(assetsRoot, 'clips'), { recursive: true });

    const payloads: Record<string, Buffer> = {
      'assets/hero.png': Buffer.from('PNG-HERO-BYTES'),
      'assets/bg-pattern.png': Buffer.from('PNG-BG-BYTES'),
      'assets/sub/lazy.webp': Buffer.from('WEBP-LAZY-BYTES'),
      'assets/poster.jpg': Buffer.from('JPG-POSTER-BYTES'),
      'assets/clips/demo.mp4': Buffer.from('MP4-DEMO-STREAM-BYTES'),
      'assets/vector-icon.svg': Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
      'assets/xlink-icon.svg': Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><circle r="1"/></svg>'),
      'assets/brand-logo.svg': Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>'),
      'assets/sidecar-slot.png': Buffer.from('PNG-SIDECAR-BYTES'),
      'assets/unreferenced.png': Buffer.from('UNREFERENCED-BYTES'),
    };

    for (const [rel, data] of Object.entries(payloads)) {
      const abs = path.join(studioDeckDir(studioId), rel);
      await mkdir(path.dirname(abs), { recursive: true });
      await writeFile(abs, data);
    }

    await writeDeckSidecar(
      studioId,
      '.image-slots.state.json',
      JSON.stringify({ 'p01-hero': { u: 'assets/sidecar-slot.png', ox: 50, oy: 50, z: 1.2 } }),
    );

    assert.equal(normalizeSyncedMediaRelPath('assets/hero.png%00.jpg'), null);
    assert.equal(normalizeSyncedMediaRelPath('assets/hero\0.png'), null);
    assert.equal(normalizeSyncedMediaRelPath('assets/hero.png/'), 'assets/hero.png');
    assert.equal(normalizeSyncedMediaRelPath('index.html/'), null);
    assert.equal(normalizeSyncedMediaRelPath('../'), null);
    assert.equal(normalizeSyncedMediaRelPath('./'), null);

    const extracted = extractRelativeLocalMediaPaths(
      await readFile(studioDeckHtmlPath(studioId), 'utf8'),
      JSON.stringify({ 'p01-hero': { u: 'assets/sidecar-slot.png' } }),
      [project.outline?.logoAsset],
    );
    for (const expectedRel of Object.keys(payloads).filter((k) => k !== 'assets/unreferenced.png')) {
      assert.ok(extracted.includes(expectedRel), `expected extracted media to include ${expectedRel}`);
    }
    assert.equal(extracted.includes('deck-stage.js'), false);
    assert.equal(extracted.some((p) => p.includes('escape.png')), false);

    let pdfExports = 0;
    const svc = new StudioService({
      pdfExporter: async (_sid, outPath) => {
        pdfExports += 1;
        await writeFile(outPath, `%PDF-1.4 media-v${pdfExports}`);
      },
    });
    svc.project = project;

    const deckId = await svc.syncToPrep(true);
    assert.ok(deckId);
    assert.equal(pdfExports, 1);

    const syncedStageDir = path.join(deckDir(deckId!), 'synced-stage');
    const expectedSnapshotted = Object.keys(payloads).filter((k) => k !== 'assets/unreferenced.png');
    for (const rel of expectedSnapshotted) {
      const srcAbs = path.join(studioDeckDir(studioId), rel);
      const snapAbs = path.join(syncedStageDir, rel);
      assert.equal(existsSync(snapAbs), true);
      const [srcSt, snapSt] = await Promise.all([stat(srcAbs), stat(snapAbs)]);
      assert.notEqual(snapSt.ino, srcSt.ino);
    }
    assert.equal(existsSync(path.join(syncedStageDir, 'assets/unreferenced.png')), false);

    const livePosterAbs = path.join(studioDeckDir(studioId), 'assets/poster.jpg');
    const snapPosterAbs = path.join(syncedStageDir, 'assets/poster.jpg');
    await writeFile(livePosterAbs, Buffer.from('MUTATED-UNSYNCED-POSTER-BYTES'));
    assert.deepEqual(await readFile(snapPosterAbs), payloads['assets/poster.jpg']);
    await writeFile(livePosterAbs, payloads['assets/poster.jpg']);

    await rm(path.join(syncedStageDir, 'assets/hero.png'));
    await svc.syncToPrep(true);
    assert.equal(pdfExports, 1);
    assert.equal(existsSync(path.join(syncedStageDir, 'assets/hero.png')), true);

    svc.project!.slides[1].sectionHtml = svc.project!.slides[1].sectionHtml.replace(
      'assets/clips/demo.mp4',
      'assets/hero.png',
    );
    await writeDeckHtmlFromProject(svc.project!);
    await svc.syncToPrep(true);
    assert.equal(pdfExports, 2);
    assert.equal(existsSync(path.join(syncedStageDir, 'assets/clips/demo.mp4')), false);
    assert.equal(existsSync(path.join(syncedStageDir, 'assets/clips')), false);

    await rm(studioProjectDir(studioId), { recursive: true, force: true });
    assert.equal(existsSync(studioProjectDir(studioId)), false);

    const remainingAssets = expectedSnapshotted.filter((rel) => rel !== 'assets/clips/demo.mp4');
    for (const rel of remainingAssets) {
      const url = `studio://project/${studioId}/synced/${deckId}/${rel}`;
      assert.ok(resolveStudioUrlToFilePath(url));
      const res = await handleStudioRequest({ url, headers: new Headers() });
      assert.equal(res.status, 200);
      assert.deepEqual(Buffer.from(await res.arrayBuffer()), payloads[rel]);
    }
  });
});

test('P2-2: snapshotSyncedStage falls back to plain copyFile when CoW clone fails with EXDEV', async () => {
  await withTempDir('snapshot-exdev-', async (workDir) => {
    const deckRoot = path.join(workDir, 'deck');
    const stageDir = path.join(workDir, 'synced-stage');
    await mkdir(path.join(deckRoot, 'assets'), { recursive: true });
    const htmlPath = path.join(deckRoot, 'index.html');
    await writeFile(htmlPath, '<html><body><img src="assets/big.mp4" /></body></html>', 'utf8');
    await writeFile(path.join(deckRoot, 'assets', 'big.mp4'), Buffer.from('VIDEO-EXDEV-DATA'));

    let cloneAttempts = 0;
    const snapshotted = await snapshotSyncedStage({
      deckRoot,
      syncedStageDir: stageDir,
      htmlPath,
      sidecarRaw: '{}',
      mediaRelPaths: ['assets/big.mp4'],
      cloneImpl: async () => {
        cloneAttempts += 1;
        const err = new Error('cross-device clone not permitted') as NodeJS.ErrnoException;
        err.code = 'EXDEV';
        throw err;
      },
    });

    assert.equal(cloneAttempts, 1);
    assert.deepEqual(snapshotted, ['assets/big.mp4']);
    assert.deepEqual(await readFile(path.join(stageDir, 'assets', 'big.mp4')), Buffer.from('VIDEO-EXDEV-DATA'));
  });
});

test('P2-4: changing only global themeOverrides invalidates canReusePdf and updates synced HTML/PDF, while script-only edits still fast-sync', async () => {
  await withIsolatedSyncRoots('codex-sync-theme-', async () => {
    const project = await makeStudioProject('themehash001');
    const exportedThemes: string[] = [];

    const svc = new StudioService({
      pdfExporter: async (sid, outPath) => {
        const html = await readFile(studioDeckHtmlPath(sid), 'utf8');
        const accentMatch = html.match(/--accent:([^;]+)/);
        exportedThemes.push(accentMatch?.[1] ?? '');
        await writeFile(outPath, `%PDF-1.4 theme-${exportedThemes.length}-${accentMatch?.[1] ?? 'none'}`);
      },
    });
    svc.project = project;

    const deckId = await svc.syncToPrep(true);
    assert.ok(deckId);
    assert.equal(exportedThemes.length, 1);
    const deck1 = await loadDeck(deckId!);
    assert.ok(deck1?.studio?.htmlHash);
    const initialHash = deck1!.studio!.htmlHash!;
    const syncedHtmlPath = path.join(deckDir(deckId!), 'synced-stage', 'index.html');
    assert.ok(!(await readFile(syncedHtmlPath, 'utf8')).includes('--accent:#DC2626'));

    await svc.updateSlideCards(0, cardsFor('仅改讲稿不改主题'));
    await svc.updateSlideBudget(0, 80);
    await svc.syncToPrep(true);
    assert.equal(exportedThemes.length, 1);
    const deck2 = await loadDeck(deckId!);
    assert.equal(deck2?.slides[0].cards?.guidance.headline, '仅改讲稿不改主题');
    assert.equal(deck2?.studio?.htmlHash, initialHash);

    svc.project!.outline!.themeOverrides = { '--accent': '#DC2626' };
    await saveStudioProject(svc.project!);
    await writeDeckHtmlFromProject(svc.project!);

    const preview = await svc.previewSyncToPrep();
    assert.ok(preview.changedCount >= 1);

    await svc.syncToPrep(true);
    assert.equal(exportedThemes.length, 2);
    assert.equal(exportedThemes[1], '#DC2626');
    const deck3 = await loadDeck(deckId!);
    assert.notEqual(deck3!.studio!.htmlHash, initialHash);
    assert.match(await readFile(syncedHtmlPath, 'utf8'), /--accent:#DC2626/);

    await svc.updateSlideCards(1, cardsFor('主题更新后再次仅改讲稿'));
    await svc.syncToPrep(true);
    assert.equal(exportedThemes.length, 2);

    svc.project!.outline!.themeOverrides = { '--accent': '#059669' };
    await saveStudioProject(svc.project!);
    await svc.syncToPrep(true);
    assert.equal(exportedThemes.length, 3);
    assert.equal(exportedThemes[2], '#059669');
    assert.match(await readFile(syncedHtmlPath, 'utf8'), /--accent:#059669/);
  });
});

// ── 3. CardGenerator, PrepService, Pacer, PPTX/PDF & Release Tag Guard ───────

test('card-generator: fitLength never replaces valid script with empty string; generateTrims coerces string index', async () => {
  const modAny = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = modAny._load;
  const cgPath = require.resolve('./card-generator');
  const prevCg = require.cache[cgPath];
  delete require.cache[cgPath];

  let llmCall = 0;
  modAny._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === './llm') {
      return {
        usesCloudPdfUpload: () => false,
        LlmError: class extends Error {
          constructor(message: string, readonly status: number) {
            super(message);
          }
        },
        generateJson: async () => {
          llmCall += 1;
          if (llmCall === 1) {
            return {
              guidance: { headline: '结论', flow: ['要点'], keyFacts: [], transition: '下一项' },
              verbatim: { script: '这是一段非常长但完全有效的口播逐字稿内容，用来验证字数调整失败或返回空字符串时不会把原稿清空，必须保留原稿。'.repeat(2) },
            };
          }
          return { script: '。。。' };
        },
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    const cg = require('./card-generator') as typeof import('./card-generator');
    const slide: DeckSlide = { index: 1, title: '测试页', text: '内容', notes: '', hidden: false, status: 'pending' };
    const d: Deck = { id: 'deck_fit_test', name: 'test.pptx', sourcePath: '/tmp/test.pptx', model: 'test-model', updatedAt: '', slides: [slide] };
    const card = await cg.generateSlideCards(d, slide, 'test-model', '', { sec: 10, chars: 40 });
    assert.ok(card.verbatim.script.length > 50);
  } finally {
    modAny._load = origLoad;
    if (prevCg) require.cache[cgPath] = prevCg;
    else delete require.cache[cgPath];
  }

  delete require.cache[cgPath];
  modAny._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === './llm') {
      return {
        usesCloudPdfUpload: () => false,
        LlmError: class extends Error {
          constructor(message: string, readonly status: number) {
            super(message);
          }
        },
        generateJson: async () => ({
          pages: [
            { index: '2', priority: 'optional', brief: '可一句话带过' },
            { index: 1, priority: 'must', brief: null },
            null,
          ],
        }),
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };
  try {
    const cg = require('./card-generator') as typeof import('./card-generator');
    const d: Deck = {
      id: 'deck_trim_test',
      name: 'trim.pptx',
      sourcePath: '/tmp/trim.pptx',
      model: 'm',
      updatedAt: '',
      slides: [
        {
          index: 2,
          title: 'P2',
          text: 't',
          notes: '',
          hidden: false,
          status: 'done',
          cards: { guidance: { headline: 'h', flow: [], keyFacts: [], transition: '' }, verbatim: { script: 's' } },
        },
      ],
    };
    const trims = await cg.generateTrims(d, 'm');
    assert.deepEqual(trims.get(2), { priority: 'optional', brief: '可一句话带过' });
  } finally {
    modAny._load = origLoad;
    if (prevCg) require.cache[cgPath] = prevCg;
    else delete require.cache[cgPath];
  }
});

test('prep-service: generateTrims receives abort signal and exclusive finally respects openSeq', async () => {
  await withIsolatedSyncRoots('auro-prep-p2-', async () => {
    let trimSignal: AbortSignal | undefined;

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
          generateTrims: (_d: Deck, _model: string, signal?: AbortSignal) => {
            trimSignal = signal;
            return new Promise((_resolve, reject) => {
              signal?.addEventListener('abort', () =>
                reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
              );
            });
          },
        };
      }
      return origLoad.call(this, request, parent, isMain);
    };

    try {
      const { PrepService } = require('./prep-service') as typeof import('./prep-service');
      const deck1: Deck = {
        id: 'deck_one',
        name: 'one.pptx',
        sourcePath: '/nonexistent/one.pptx',
        model: 'm',
        updatedAt: '',
        slides: [
          {
            index: 1,
            title: 'P1',
            text: 'hello',
            notes: '',
            hidden: false,
            status: 'done',
            cards: { guidance: { headline: 'h', flow: [], keyFacts: [], transition: '' }, verbatim: { script: 's' } },
          },
        ],
      };
      const deck2: Deck = { ...deck1, id: 'deck_two', name: 'two.pptx', sourcePath: '/nonexistent/two.pptx' };
      await saveDeck(deck1);
      await saveDeck(deck2);

      const prep = new PrepService();
      await prep.openDeck(deck1.id);
      const trimsPromise = prep.generateTrims();
      await new Promise((r) => setTimeout(r, 10));
      assert.ok(trimSignal);
      assert.equal(trimSignal.aborted, false);
      prep.stop();
      assert.equal(trimSignal.aborted, true);
      await trimsPromise;
      assert.equal(prep.isRunning, false);
      assert.equal(existsSync(deckDir(deck2.id)), true);
    } finally {
      modAny._load = origLoad;
      if (prevPrep) require.cache[prepPath] = prevPrep;
      else delete require.cache[prepPath];
    }
  });
});

test('P1-18: runDeckScriptsInternal excludes slides edited during generate and never overwrites slides edited during polishExternalDeckCards', async () => {
  await withIsolatedSyncRoots('auro-p1-18-polish-', async () => {
    const modAny = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = modAny._load;
    const prepPath = require.resolve('./prep-service');
    const prevPrep = require.cache[prepPath];
    delete require.cache[prepPath];

    const realCardGen = require('./card-generator') as typeof import('./card-generator');
    const realSettings = require('./settings') as typeof import('./settings');
    const realLlm = require('./llm') as typeof import('./llm');

    let prepInstance: any = null;
    const flaggedPassedToPolish: number[] = [];
    const studioWritebacks: Array<{ studioId: string; patch: any }> = [];
    const aiToneScript = '这**不是**一次普通升级，**而是**对整个行业底层逻辑的全面重构与赋能。';

    modAny._load = function (request: string, parent: unknown, isMain: boolean) {
      if (request === './llm') return { ...realLlm, usesCloudPdfUpload: () => false };
      if (request === './settings') {
        return {
          ...realSettings,
          activeCardModel: () => 'gpt-4o-test',
          currentSettings: () => ({ ...realSettings.currentSettings(), concurrency: 2 }),
          llmSettings: () => ({ ...realSettings.llmSettings(), provider: 'openai', vision: false }),
          paceSettings: () => ({ ...realSettings.paceSettings(), speechRate: 240 }),
        };
      }
      if (request === './card-generator') {
        return {
          ...realCardGen,
          generateTrims: async () => new Map(),
          generateDeckCardsCohesive: async (params: {
            targetSlides: DeckSlide[];
            onBatchComplete?: (cards: Map<number, SlideCards>) => Promise<void>;
          }) => {
            await prepInstance.updateCards(1, makeCards('用户手改P1', '这是我在生成阶段手改的第一页口播稿。'));
            const map = new Map<number, SlideCards>();
            for (const s of params.targetSlides) {
              map.set(s.index, makeCards(`初始P${s.index}`, aiToneScript));
            }
            await params.onBatchComplete?.(map);
            return { cardsBySlideNumber: map, missingSlides: [] };
          },
          polishExternalDeckCards: async (params: { flagged: Array<{ slide: DeckSlide; reasons: string[] }> }) => {
            for (const item of params.flagged) flaggedPassedToPolish.push(item.slide.index);
            await prepInstance.updateCards(2, makeCards('用户手改P2', '这是我在精修阶段并发手改的第二页口播稿。'));
            const out = new Map<number, SlideCards>();
            for (const item of params.flagged) {
              out.set(item.slide.index, makeCards(`精修后P${item.slide.index}`, `精修自然口播P${item.slide.index}。`));
            }
            return out;
          },
        };
      }
      return origLoad.call(this, request, parent, isMain);
    };

    try {
      const { PrepService: IsolatedPrepService } = require('./prep-service') as typeof import('./prep-service');
      const prep = new IsolatedPrepService();
      prepInstance = prep;
      prep.setStudioWriteback(async (studioId, patch) => {
        studioWritebacks.push({ studioId, patch });
      });

      const deckId = 'aabbccddeeff';
      await mkdir(deckDir(deckId), { recursive: true });
      await writeFile(path.join(deckDir(deckId), 'slides.pdf'), buildMinimalPdfBuffer(3));
      const slides: DeckSlide[] = [1, 2, 3].map((index) => ({
        index,
        title: `第 ${index} 页`,
        text: `第 ${index} 页充分的业务正文说明与核心数据指标展示。`,
        notes: '',
        hidden: false,
        status: 'pending',
      }));
      ensureDeckSlideIds(slides);
      const d: Deck = {
        id: deckId,
        name: '并发精修保护测试.pptx',
        sourcePath: '/tmp/concurrent-polish.pptx',
        model: 'gpt-4o-test',
        updatedAt: new Date().toISOString(),
        slides,
        studio: {
          studioId: 'st_concurrent_polish',
          htmlPath: '/tmp/deck.html',
          syncedAt: new Date().toISOString(),
          slideIds: ['sl-1', 'sl-2', 'sl-3'],
        },
      };
      await saveDeck(d, { allowCreate: true });
      await prep.openDeck(deckId);
      await prep.generateDeckScripts({ mode: 'all', preserveEdited: true });

      const finalDeck = prep.deck!;
      assert.deepEqual(flaggedPassedToPolish, [2, 3]);
      assert.equal(finalDeck.slides[0].cards?.verbatim.script, '这是我在生成阶段手改的第一页口播稿。');
      assert.equal(finalDeck.slides[0].edited, true);
      assert.equal(finalDeck.slides[1].cards?.verbatim.script, '这是我在精修阶段并发手改的第二页口播稿。');
      assert.equal(finalDeck.slides[1].edited, true);
      assert.equal(finalDeck.slides[2].cards?.verbatim.script, '精修自然口播P3。');
      assert.equal(finalDeck.slides[2].edited, false);

      const batchWritebacks = studioWritebacks.filter((w) => w.patch?.cardsBySlideId);
      assert.deepEqual(Object.keys(batchWritebacks[batchWritebacks.length - 1].patch.cardsBySlideId), ['sl-3']);
    } finally {
      modAny._load = origLoad;
      if (prevPrep) require.cache[prepPath] = prevPrep;
      else delete require.cache[prepPath];
    }
  });
});

test('pacer: pause clears timer, close clears running, and reset does not clobber next run savedToast', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] });

  const ppt: PptState = { kind: 'edit', slide: 1, total: 2, name: 'talk.pptx', path: '/tmp/talk.pptx' };
  const d: Deck = {
    id: 'deck_pace_p2',
    name: 'talk.pptx',
    sourcePath: '/tmp/talk.pptx',
    model: 'm',
    updatedAt: '',
    slides: [
      { index: 1, title: 'S1', text: 'a', notes: '', hidden: false, status: 'done' },
      { index: 2, title: 'S2', text: 'b', notes: '', hidden: false, status: 'done' },
    ],
    timing: {
      talkSec: 120,
      qaSec: 0,
      reserveSec: 20,
      slides: { 1: { budgetSec: 50, locked: false }, 2: { budgetSec: 50, locked: false } },
    },
  };

  const pacer = new Pacer(() => ({ ppt, deck: d }));
  pacer.sync();
  pacer.toggle();
  assert.equal(pacer.running, true);

  let ticksWhileRunning = 0;
  pacer.on('changed', () => {
    ticksWhileRunning += 1;
  });
  t.mock.timers.tick(2000);
  assert.ok(ticksWhileRunning >= 2);

  pacer.toggle();
  assert.equal(pacer.running, false);
  const afterPauseCount = ticksWhileRunning;
  t.mock.timers.tick(5000);
  assert.equal(ticksWhileRunning, afterPauseCount);

  pacer.toggle();
  assert.equal(pacer.running, true);
  await pacer.close();
  assert.equal(pacer.running, false);
});

test('pacer: reset() while old saveRehearsal is in flight does not suppress next run saved event', async () => {
  const saveResolvers: Array<(id: string) => void> = [];
  const modAny = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = modAny._load;
  const pacerPath = require.resolve('./pacer');
  const prevPacer = require.cache[pacerPath];
  delete require.cache[pacerPath];

  modAny._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === 'electron') return { app: { isReady: () => true } };
    if (request === './rehearsal-store') {
      return {
        saveRehearsal: () => new Promise<string>((resolve) => saveResolvers.push(resolve)),
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    const { Pacer: MockedPacer } = require('./pacer') as typeof import('./pacer');
    const ppt: PptState = { kind: 'edit', slide: 1, total: 1, name: 'talk.pptx', path: '/tmp/talk.pptx' };
    const d: Deck = {
      id: 'deck_toast_p2',
      name: 'talk.pptx',
      sourcePath: '/tmp/talk.pptx',
      model: 'm',
      updatedAt: '',
      slides: [{ index: 1, title: 'S1', text: 'a', notes: '', hidden: false, status: 'done' }],
      timing: { talkSec: 120, qaSec: 0, reserveSec: 20, slides: { 1: { budgetSec: 100, locked: false } } },
    };

    const pacer = new MockedPacer(() => ({ ppt, deck: d }));
    const savedIds: string[] = [];
    pacer.on('saved', (_deckId: string, id: string) => savedIds.push(id));

    pacer.sync();
    pacer.toggle();
    (pacer as unknown as { talkMs: number; startedAt: number }).talkMs = 35_000;
    (pacer as unknown as { startedAt: number }).startedAt = 1_000_000;

    pacer.reset();
    assert.equal(saveResolvers.length, 1);

    pacer.toggle();
    (pacer as unknown as { talkMs: number; startedAt: number }).talkMs = 40_000;
    (pacer as unknown as { startedAt: number }).startedAt = 2_000_000;

    saveResolvers[0]('run-1');
    await new Promise((r) => setTimeout(r, 10));

    pacer.advance();
    assert.equal(saveResolvers.length, 2);
    saveResolvers[1]('run-2');
    await new Promise((r) => setTimeout(r, 10));

    assert.deepEqual(savedIds, ['run-1', 'run-2']);
    await pacer.close();
  } finally {
    modAny._load = origLoad;
    if (prevPacer) require.cache[pacerPath] = prevPacer;
    else delete require.cache[pacerPath];
  }
});

test('P2-13: readPptxForStudio isolates media budget from slide XML and stops decompressing new images after MAX_STUDIO_IMAGES while preserving reuse', async () => {
  await withTempDir('auro-p2-13-pptx-', async (dir) => {
    const heavyPptx = path.join(dir, 'heavy-media.pptx');
    const heavySlides = Array.from({ length: 12 }, (_, idx) => {
      if (idx < 10) {
        const buf = Buffer.alloc(10 * 1024 * 1024, 0);
        buf.write(`UNIQUE_HEAVY_PNG_${idx}_HEADER`, 0, 'utf8');
        return {
          title: `大图页 ${idx + 1}`,
          body: `第 ${idx + 1} 页核心内容`,
          images: [{ target: `heavy_${idx + 1}.png`, data: buf }],
        };
      }
      return { title: `尾页 ${idx + 1}`, body: `第 ${idx + 1} 页 XML 不应被图片预算挤占` };
    });
    await buildSyntheticPptx(heavyPptx, heavySlides);

    const heavyOut = await readPptxForStudio(heavyPptx);
    assert.equal(heavyOut.slides.length, 12);
    assert.equal(heavyOut.slides[10].title, '尾页 11');
    assert.match(heavyOut.slides[11].text, /不应被图片预算挤占/);
    assert.ok(heavyOut.media.length >= 1 && heavyOut.media.length <= 8);

    const manyPptx = path.join(dir, 'many-images.pptx');
    const img1Buf = Buffer.alloc(5000, 0x11);
    img1Buf.write('IMG_ONE', 0, 'utf8');
    const img2Buf = Buffer.alloc(5000, 0x22);
    img2Buf.write('IMG_TWO', 0, 'utf8');
    const manySlides = Array.from({ length: 20 }, (_, idx) => {
      if (idx === 0) return { title: 'P1', body: 'Slide 1', images: [{ target: 'img1.png', data: img1Buf }] };
      if (idx === 1) return { title: 'P2', body: 'Slide 2', images: [{ target: 'img2.png', data: img2Buf }] };
      if (idx < 16) {
        const b = Buffer.alloc(5000, idx + 3);
        b.write(`IMG_${idx + 1}`, 0, 'utf8');
        return { title: `P${idx + 1}`, body: `Slide ${idx + 1}`, images: [{ target: `img${idx + 1}.png`, data: b }] };
      }
      if (idx < 19) {
        const huge = Buffer.alloc(11 * 1024 * 1024, 0);
        huge.write(`OVER_CAP_${idx + 1}`, 0, 'utf8');
        return { title: `P${idx + 1}`, body: `Slide ${idx + 1}`, images: [{ target: `overcap_${idx + 1}.png`, data: huge }] };
      }
      return {
        title: 'P20',
        body: 'Reuse check',
        images: [
          { target: 'img1.png', data: img1Buf },
          { target: 'img2_copy.png', data: Buffer.from(img2Buf) },
        ],
      };
    });
    await buildSyntheticPptx(manyPptx, manySlides);

    const manyOut = await readPptxForStudio(manyPptx);
    assert.equal(manyOut.slides.length, 20);
    assert.equal(manyOut.media.length, 16);
    const extractedImg1 = manyOut.media.find((m) => m.data.subarray(0, 7).toString('utf8') === 'IMG_ONE');
    const extractedImg2 = manyOut.media.find((m) => m.data.subarray(0, 7).toString('utf8') === 'IMG_TWO');
    assert.deepEqual(extractedImg1?.slideNumbers, [1, 20]);
    assert.deepEqual(extractedImg2?.slideNumbers, [2, 20]);

    const origLoadAsync = JSZip.loadAsync;
    const hugeMediaPptx = path.join(dir, 'oversized-media-nocrc.pptx');
    const oversizedImg = Buffer.alloc(13 * 1024 * 1024, 0);
    oversizedImg.write('OVERSIZED_NOCRC', 0, 'utf8');
    await buildSyntheticPptx(hugeMediaPptx, [
      { title: '超大媒体无CRC', body: '应安全降级而非崩溃', images: [{ target: 'giant.png', data: oversizedImg }] },
    ]);
    (JSZip as any).loadAsync = async (...args: Parameters<typeof JSZip.loadAsync>) => {
      const zip = await origLoadAsync.apply(JSZip, args);
      const entry = zip.file('ppt/media/giant.png') as unknown as { _data?: { crc32?: number } } | null;
      if (entry?._data) delete entry._data.crc32;
      return zip;
    };
    try {
      const out = await readPptxForStudio(hugeMediaPptx);
      assert.equal(out.slides.length, 1);
      assert.equal(out.slides[0].title, '超大媒体无CRC');
      assert.match(out.slides[0].media ?? '', /^lim:/);
    } finally {
      (JSZip as any).loadAsync = origLoadAsync;
    }
  });
});

test('P2-14: renderPdfPageJpegCrossPlatform absorbs late renderPromise rejection on timeout and skips executeJavaScript if destroyed', async () => {
  await withTempDir('auro-p2-14-pdf-timeout-', async (dir) => {
    const pdfPath = path.join(dir, 'sample.pdf');
    await writeFile(pdfPath, buildMinimalPdfBuffer(1));

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      let execCalled = false;
      const hangingLoadRuntime: PdfImageElectronRuntime = {
        app: { isReady: () => true, whenReady: async () => {} },
        BrowserWindow: class HangingLoadWindow {
          private destroyed = false;
          private rejectLoad: ((err: Error) => void) | null = null;
          webContents = {
            executeJavaScript: async () => {
              execCalled = true;
              return '';
            },
          };
          loadFile() { return this.loadURL(); }
          loadURL(): Promise<void> {
            return new Promise((_resolve, reject) => {
              this.rejectLoad = reject;
            });
          }
          isDestroyed() { return this.destroyed; }
          destroy(): void {
            this.destroyed = true;
            setTimeout(() => {
              this.rejectLoad?.(new Error('ERR_ABORTED: window destroyed'));
            }, 5);
          }
        },
      };

      const res1 = await renderPdfPageJpegCrossPlatform(pdfPath, 1, {
        timeoutMs: 15,
        electronRuntime: hangingLoadRuntime,
      });
      assert.equal(res1, null);
      assert.equal(execCalled, false);
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(unhandled.length, 0);

      let execCalled2 = false;
      const destroyedAfterLoadRuntime: PdfImageElectronRuntime = {
        app: { isReady: () => true, whenReady: async () => {} },
        BrowserWindow: class DestroyedAfterLoadWindow {
          private destroyed = false;
          webContents = {
            executeJavaScript: async () => {
              execCalled2 = true;
              return 'should-not-run';
            },
          };
          loadFile() { return this.loadURL(); }
          async loadURL(): Promise<void> { this.destroyed = true; }
          isDestroyed() { return this.destroyed; }
          destroy(): void { this.destroyed = true; }
        },
      };
      const res2 = await renderPdfPageJpegCrossPlatform(pdfPath, 1, {
        timeoutMs: 500,
        electronRuntime: destroyedAfterLoadRuntime,
      });
      assert.equal(res2, null);
      assert.equal(execCalled2, false);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

test('P2-8, P2-9 & P2-11: PPTX <a:t> attributes, NFC/NFD deckId fallback, rehearsal-store deleted-deck guard, ppt-export abort, pdf-slides cap & PrepService edit protection', async () => {
  await withTempDir('live-p2-pptx-', async (tmpDir) => {
    const zip = new JSZip();
    zip.file('ppt/presentation.xml', `<p:presentation><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>`);
    zip.file('ppt/_rels/presentation.xml.rels', `<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>`);
    zip.file(
      'ppt/slides/slide1.xml',
      `<p:sld><p:cSld><p:spTree>
        <p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t xml:space="preserve">Keynote 标题</a:t></a:r></a:p></p:txBody></p:sp>
        <p:sp><p:nvSpPr><p:nvPr/></p:nvSpPr><p:txBody><a:p><a:r><a:t xml:space="preserve">带属性的段落文本 </a:t></a:r><a:r><a:t>继续内容</a:t></a:r></a:p></p:txBody></p:sp>
      </p:spTree></p:cSld></p:sld>`,
    );
    const pptxPath = path.join(tmpDir, 'attr.pptx');
    await writeFile(pptxPath, await zip.generateAsync({ type: 'nodebuffer' }));
    const slides = await readSlides(pptxPath);
    assert.equal(slides.length, 1);
    assert.equal(slides[0].title, 'Keynote 标题');
    assert.equal(slides[0].text, '带属性的段落文本 继续内容');

    if (process.platform === 'darwin') {
      const overLimitPdf = path.join(tmpDir, 'over-limit.pdf');
      await writeFile(overLimitPdf, buildMinimalPdfBuffer(MAX_PDF_PAGES + 1));
      await assert.rejects(
        () => readPdfSlides(overLimitPdf),
        (err: unknown) => err instanceof Error && err.message.includes('超过上限') && err.message.includes(String(MAX_PDF_PAGES)),
      );
    }

    const aborted = new AbortController();
    aborted.abort();
    await assert.rejects(
      () => exportPresentationPdf('/nonexistent/demo.pptx', path.join(tmpDir, 'out.pdf'), tmpDir, aborted.signal),
      (err: unknown) => err instanceof Error && err.name === 'AbortError',
    );
    const liveAbort = new AbortController();
    const waitP = waitForFinishedFile(path.join(tmpDir, 'never-appears.pdf'), liveAbort.signal);
    setTimeout(() => liveAbort.abort(), 15);
    await assert.rejects(() => waitP, (err: unknown) => err instanceof Error && err.name === 'AbortError');
  });

  await withIsolatedSyncRoots('live-p2-deck-', async (dir) => {
    const nfcPath = '/Users/demo/Cafe\u0301_汇报.pptx'.normalize('NFC');
    const nfdPath = nfcPath.normalize('NFD');
    assert.notEqual(nfcPath, nfdPath);
    assert.equal(deckIdFor(nfcPath), deckIdFor(nfdPath));

    const legacyNfdId = createHash('sha1').update(nfdPath).digest('hex').slice(0, 12);
    assert.notEqual(legacyNfdId, deckIdFor(nfcPath));
    const legacyDeck: Deck = {
      id: legacyNfdId,
      name: 'legacy.pptx',
      sourcePath: nfdPath,
      model: 'test-model',
      updatedAt: new Date().toISOString(),
      slides: [{ index: 1, hidden: false, title: 'T', text: 'B', notes: '', status: 'done' }],
    };
    await saveDeck(legacyDeck);
    assert.equal(resolveDeckIdFor(nfcPath), legacyNfdId);

    await rm(deckDir(legacyNfdId), { recursive: true, force: true });
    const dummyRun: Rehearsal = {
      startedAt: Date.now(),
      deckName: 'legacy.pptx',
      talkSec: 300,
      qaSec: 60,
      talkElapsedSec: 120,
      qaElapsedSec: 0,
      slides: [{ index: 1, plannedSec: 300, actualSec: 120, visits: 1 }],
    };
    await assert.rejects(() => saveRehearsal(legacyNfdId, dummyRun), /Deck folder no longer exists/);
    assert.equal(existsSync(deckDir(legacyNfdId)), false);
    void removeDeck;

    let releaseSlide1!: () => void;
    let slide1Started!: () => void;
    const waitSlide1Start = new Promise<void>((r) => {
      slide1Started = r;
    });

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
          generateSlideCards: async () => {
            slide1Started();
            await new Promise<void>((r) => {
              releaseSlide1 = r;
            });
            return {
              guidance: { headline: 'AI旧结果', flow: ['A'], keyFacts: [], transition: '' },
              verbatim: { script: 'AI覆盖稿' },
            };
          },
          generateTrims: async () => new Map(),
        };
      }
      if (request === './pptx-text') {
        return { readSlides: async () => [{ index: 1, hidden: false, title: 'P1', text: '正文内容', notes: '' }] };
      }
      if (request === './ppt-export') {
        return {
          findPresentation: async () => null,
          listPresentations: async () => [],
          openInPowerPoint: async (p: string) => ({ path: p, name: path.basename(p), saved: true }),
          exportPresentationPdf: async () => {},
        };
      }
      if (request === './llm') {
        const actual = origLoad.call(this, request, parent, isMain) as typeof import('./llm');
        return { ...actual, usesCloudPdfUpload: () => false };
      }
      return origLoad.call(this, request, parent, isMain);
    };

    try {
      const { PrepService } = require('./prep-service') as typeof import('./prep-service');
      const fakePptx = path.join(dir, 'edit-race.pptx');
      await writeFile(fakePptx, Buffer.from('stub'));
      const deckId = deckIdFor(fakePptx);
      await saveDeck({
        id: deckId,
        name: 'edit-race.pptx',
        sourcePath: fakePptx,
        model: 'test-model',
        updatedAt: new Date().toISOString(),
        slides: [
          {
            index: 1,
            hidden: false,
            title: 'P1',
            text: '正文内容',
            notes: '',
            status: 'done',
            cards: { guidance: { headline: '初始', flow: [], keyFacts: [], transition: '' }, verbatim: { script: '初始稿' } },
          },
        ],
      });

      const prep = new PrepService();
      await prep.openDeck(deckId);
      const regenPromise = prep.regenerateSlide(1, '');
      await waitSlide1Start;

      await prep.updateCards(1, {
        guidance: { headline: '用户手改标题', flow: ['手改'], keyFacts: [], transition: '' },
        verbatim: { script: '用户手改口播稿' },
      });

      releaseSlide1();
      await regenPromise;

      const finalSlide = prep.deck?.slides[0];
      assert.equal(finalSlide?.cards?.guidance.headline, '用户手改标题');
      assert.equal(finalSlide?.cards?.verbatim.script, '用户手改口播稿');
      assert.equal(finalSlide?.edited, true);
    } finally {
      modAny._load = origLoad;
      if (prevPrep) require.cache[prepPath] = prevPrep;
      else delete require.cache[prepPath];
    }
  });
});

test('P2-5: .github/workflows/release.yml blocks release when pushed v* tag does not match package.json version', async () => {
  const workflowPath = path.join(REPO_ROOT, '.github/workflows/release.yml');
  const yaml = (await readFile(workflowPath, 'utf8')).replace(/\r\n/g, '\n');
  const pkg = JSON.parse(await readFile(path.join(REPO_ROOT, 'package.json'), 'utf8')) as { version: string };

  const stepMatch = yaml.match(
    /- name: Verify release tag matches package\.json version[\s\S]*?run: \|\n([\s\S]*?)\n(?:\n)?\s+- (?:name|run):/,
  );
  assert.ok(stepMatch, 'must find bash run block in Verify release tag step');
  const bashScript = stepMatch[1]
    .split('\n')
    .map((line) => line.replace(/^ {10}/, ''))
    .join('\n');

  const bashBin =
    process.platform === 'win32'
      ? ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files\\Git\\usr\\bin\\bash.exe'].find((p) =>
          existsSync(p),
        ) ?? 'bash'
      : 'bash';

  const okOut = execFileSync(bashBin, ['-c', bashScript], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      GITHUB_EVENT_NAME: 'push',
      GITHUB_REF_TYPE: 'tag',
      GITHUB_REF: `refs/tags/v${pkg.version}`,
      GITHUB_REF_NAME: `v${pkg.version}`,
      INPUT_TAG: '',
    },
    encoding: 'utf8',
  });
  assert.match(okOut, new RegExp(`Verified release tag v${pkg.version.replace(/\./g, '\\.')}`));

  assert.throws(
    () =>
      execFileSync(bashBin, ['-c', bashScript], {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          GITHUB_EVENT_NAME: 'push',
          GITHUB_REF_TYPE: 'tag',
          GITHUB_REF: 'refs/tags/v99.99.99',
          GITHUB_REF_NAME: 'v99.99.99',
          INPUT_TAG: '',
        },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    (err: unknown) => {
      const stderr = String((err as { stderr?: unknown })?.stderr ?? '');
      return /Release tag mismatch/.test(stderr) && /v99\.99\.99/.test(stderr);
    },
  );
});
