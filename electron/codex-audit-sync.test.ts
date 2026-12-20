import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import Module from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { deckDir, loadDeck } from './deck-store';
import { extractLayoutSection } from './ppt-styles';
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
import type { SlideCards, StudioProject, StudioSlide } from './types';

let tmpRoot = '';

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'codex-audit-sync-test-'));
  process.env.STUDIO_TEST_ROOT = path.join(tmpRoot, 'studio');
  process.env.DECK_TEST_ROOT = path.join(tmpRoot, 'decks');
});

after(async () => {
  delete process.env.STUDIO_TEST_ROOT;
  delete process.env.DECK_TEST_ROOT;
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
});

function cardsFor(tag: string): SlideCards {
  return {
    guidance: { headline: tag, flow: [tag], keyFacts: [], transition: '' },
    verbatim: { script: `${tag} 的口播内容` },
  };
}

async function makeProject(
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

// ── 1. P1-4: removeStudioProject must NOT silently fall back to rm when shell.trashItem fails ──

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
          app: {
            getPath: (name: string) => (name === 'userData' ? userDataDir : userDataDir),
          },
          shell: {
            trashItem: async (target: string) => {
              trashCalls.push(target);
              if (shouldFailTrash) {
                throw new Error('Trash unavailable (EACCES)');
              }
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

    // When shell.trashItem fails in production, error MUST propagate and dir MUST remain intact.
    await assert.rejects(() => prodStore.removeStudioProject(id), /Trash unavailable \(EACCES\)/);
    assert.deepEqual(trashCalls, [projDir]);
    assert.equal(existsSync(projDir), true);
    assert.equal(existsSync(path.join(projDir, 'project.json')), true);

    // Retry succeeds once shell.trashItem succeeds.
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

// ── 2. P2-2: Self-contained synced stage snapshot media ─────────────────────

test('P2-2: syncToPrep snapshots all referenced local media independently of the original Studio project, prunes stale files, and backfills missing media', async () => {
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

  const project = await makeProject(studioId, {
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
    JSON.stringify({
      'p01-hero': { u: 'assets/sidecar-slot.png', ox: 50, oy: 50, z: 1.2 },
    }),
  );

  // Verify normalizer rejects NUL bytes (raw & percent-encoded) and strips trailing slashes
  assert.equal(normalizeSyncedMediaRelPath('assets/hero.png%00.jpg'), null);
  assert.equal(normalizeSyncedMediaRelPath('assets/hero\0.png'), null);
  assert.equal(normalizeSyncedMediaRelPath('assets/hero.png/'), 'assets/hero.png');
  assert.equal(normalizeSyncedMediaRelPath('index.html/'), null);
  assert.equal(normalizeSyncedMediaRelPath('../'), null);
  assert.equal(normalizeSyncedMediaRelPath('./'), null);

  // Verify pure extractor picks up all relative local media and ignores external/data/traversal/runtime scripts
  const extracted = extractRelativeLocalMediaPaths(
    await readFile(studioDeckHtmlPath(studioId), 'utf8'),
    JSON.stringify({ 'p01-hero': { u: 'assets/sidecar-slot.png' } }),
    [project.outline?.logoAsset],
  );
  for (const expectedRel of Object.keys(payloads).filter((k) => k !== 'assets/unreferenced.png')) {
    assert.ok(extracted.includes(expectedRel), `expected extracted media to include ${expectedRel}`);
  }
  assert.equal(extracted.includes('deck-stage.js'), false);
  assert.equal(extracted.includes('image-slot.js'), false);
  assert.equal(extracted.includes('studio-guest.js'), false);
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

  // Every referenced asset exists in synced-stage with its own distinct inode (CoW clone / copy)
  const expectedSnapshotted = Object.keys(payloads).filter((k) => k !== 'assets/unreferenced.png');
  for (const rel of expectedSnapshotted) {
    const srcAbs = path.join(studioDeckDir(studioId), rel);
    const snapAbs = path.join(syncedStageDir, rel);
    assert.equal(existsSync(snapAbs), true, `snapshot should contain ${rel}`);
    const [srcSt, snapSt] = await Promise.all([stat(srcAbs), stat(snapAbs)]);
    assert.notEqual(snapSt.ino, srcSt.ino, `${rel} must have its own inode so live edits cannot mutate snapshot`);
  }
  // Unreferenced asset is NOT copied unnecessarily
  assert.equal(existsSync(path.join(syncedStageDir, 'assets/unreferenced.png')), false);

  // In-place overwrite (like saveVideoPoster's writeFile) on live deck/assets MUST NOT mutate synced-stage bytes
  const livePosterAbs = path.join(studioDeckDir(studioId), 'assets/poster.jpg');
  const snapPosterAbs = path.join(syncedStageDir, 'assets/poster.jpg');
  await writeFile(livePosterAbs, Buffer.from('MUTATED-UNSYNCED-POSTER-BYTES'));
  assert.deepEqual(
    await readFile(snapPosterAbs),
    payloads['assets/poster.jpg'],
    'in-place writeFile on live Studio asset must not mutate synced-stage snapshot',
  );
  // Restore original poster bytes before subsequent re-sync assertions
  await writeFile(livePosterAbs, payloads['assets/poster.jpg']);

  // Test backfill: delete one snapshotted asset from synced-stage and re-sync without visual changes
  await rm(path.join(syncedStageDir, 'assets/hero.png'));
  assert.equal(existsSync(path.join(syncedStageDir, 'assets/hero.png')), false);
  await svc.syncToPrep(true);
  assert.equal(pdfExports, 1, 'backfilling missing snapshot media should still reuse valid PDF');
  assert.equal(existsSync(path.join(syncedStageDir, 'assets/hero.png')), true, 'missing asset must be backfilled');

  // Test stale pruning: remove demo.mp4 reference from slide 2, re-sync -> clips/demo.mp4 & empty clips/ dir pruned
  svc.project!.slides[1].sectionHtml = svc.project!.slides[1].sectionHtml.replace(
    'assets/clips/demo.mp4',
    'assets/hero.png',
  );
  await writeDeckHtmlFromProject(svc.project!);
  await svc.syncToPrep(true);
  assert.equal(pdfExports, 2);
  assert.equal(existsSync(path.join(syncedStageDir, 'assets/clips/demo.mp4')), false);
  assert.equal(existsSync(path.join(syncedStageDir, 'assets/clips')), false);

  // Now completely delete the original Studio project directory!
  await rm(studioProjectDir(studioId), { recursive: true, force: true });
  assert.equal(existsSync(studioProjectDir(studioId)), false);

  // Every remaining snapshotted asset must still resolve and serve 200 with exact bytes via studio:// synced URL
  const remainingAssets = expectedSnapshotted.filter((rel) => rel !== 'assets/clips/demo.mp4');
  for (const rel of remainingAssets) {
    const url = `studio://project/${studioId}/synced/${deckId}/${rel}`;
    const resolved = resolveStudioUrlToFilePath(url);
    assert.ok(resolved, `resolved path should exist for ${rel} after deleting Studio project`);
    const res = await handleStudioRequest({ url, headers: new Headers() });
    assert.equal(res.status, 200, `studio:// request for ${rel} must return 200 after deleting Studio project`);
    const body = Buffer.from(await res.arrayBuffer());
    assert.deepEqual(body, payloads[rel]);
  }
});

test('P2-2: snapshotSyncedStage falls back to plain copyFile when CoW clone fails with EXDEV', async () => {
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'snapshot-exdev-'));
  try {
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
    const copied = await readFile(path.join(stageDir, 'assets', 'big.mp4'));
    assert.deepEqual(copied, Buffer.from('VIDEO-EXDEV-DATA'));
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

// ── 3. P2-4: Global theme changes invalidate sync cache while script-only edits stay fast-synced ──

test('P2-4: changing only global themeOverrides invalidates canReusePdf and updates synced HTML/PDF, while script-only edits still fast-sync', async () => {
  const project = await makeProject('themehash001');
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

  // 1) Initial sync exports PDF and records htmlHash
  const deckId = await svc.syncToPrep(true);
  assert.ok(deckId);
  assert.equal(exportedThemes.length, 1);
  const deck1 = await loadDeck(deckId!);
  assert.ok(deck1?.studio?.htmlHash);
  const initialHash = deck1!.studio!.htmlHash!;
  const syncedHtmlPath = path.join(deckDir(deckId!), 'synced-stage', 'index.html');
  const syncedHtml1 = await readFile(syncedHtmlPath, 'utf8');
  assert.ok(!syncedHtml1.includes('--accent:#DC2626'));

  // 2) Script & budget-only edit MUST still hit fast-sync (no PDF re-export)
  await svc.updateSlideCards(0, cardsFor('仅改讲稿不改主题'));
  await svc.updateSlideBudget(0, 80);
  await svc.syncToPrep(true);
  assert.equal(exportedThemes.length, 1, 'script/budget-only edit must reuse PDF');
  const deck2 = await loadDeck(deckId!);
  assert.equal(deck2?.slides[0].cards?.guidance.headline, '仅改讲稿不改主题');
  assert.equal(deck2?.studio?.htmlHash, initialHash);

  // 3) Mutate ONLY global themeOverrides accent color (sections untouched)
  svc.project!.outline!.themeOverrides = { '--accent': '#DC2626' };
  await saveStudioProject(svc.project!);
  await writeDeckHtmlFromProject(svc.project!);

  // previewSyncToPrep must report a pending change
  const preview = await svc.previewSyncToPrep();
  assert.ok(preview.changedCount >= 1, 'previewSyncToPrep should detect global theme change');

  // syncToPrep MUST invalidate canReusePdf, re-export PDF, and update synced-stage/index.html
  await svc.syncToPrep(true);
  assert.equal(exportedThemes.length, 2, 'global themeOverrides change must invalidate canReusePdf');
  assert.equal(exportedThemes[1], '#DC2626');

  const deck3 = await loadDeck(deckId!);
  assert.ok(deck3?.studio?.htmlHash);
  assert.notEqual(deck3!.studio!.htmlHash, initialHash);
  const syncedHtml3 = await readFile(syncedHtmlPath, 'utf8');
  assert.match(syncedHtml3, /--accent:#DC2626/);

  // 4) Subsequent script-only edit MUST again hit fast-sync reuse path
  await svc.updateSlideCards(1, cardsFor('主题更新后再次仅改讲稿'));
  await svc.syncToPrep(true);
  assert.equal(exportedThemes.length, 2, 'script-only edit after theme sync must reuse PDF again');

  // 5) Mutate themeOverrides in memory without calling writeDeckHtmlFromProject beforehand:
  // syncToPrep must regenerate deck/index.html before exporting PDF and snapshotting!
  svc.project!.outline!.themeOverrides = { '--accent': '#059669' };
  await saveStudioProject(svc.project!);
  await svc.syncToPrep(true);
  assert.equal(exportedThemes.length, 3);
  assert.equal(exportedThemes[2], '#059669');
  const syncedHtml5 = await readFile(syncedHtmlPath, 'utf8');
  assert.match(syncedHtml5, /--accent:#059669/);
});
