import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import JSZip from 'jszip';
import { AssetLibraryService } from './asset-service';
import { ensureAssetThumb, getAssetManifestDiskParseCount, invalidateAssetManifestCache } from './asset-store';
import { buildCliEnv } from './cli-runtime';
import { findDeckFor, listDecks, loadDeck, removeDeck, saveDeck } from './deck-store';
import { processMeetingTranscript } from './meeting-processor';
import {
  createMeeting,
  listMeetings,
  meetingJsonPath,
  recoverAndListMeetings,
  removeMeeting,
  saveMeeting,
} from './meeting-store';
import {
  disposePdfRenderPool,
  type PdfImageElectronRuntime,
  renderPdfPageJpegCrossPlatform,
} from './pdf-image';
import { extractLayoutSection } from './ppt-styles';
import { CLI_DETECT_CACHE_TTL_MS, invalidateCliDetectionCache } from './settings';
import { StudioService } from './studio-service';
import {
  buildPptxBuffer,
  buildPptxBufferAsync,
  disposePptxExportWorker,
  encodePng,
  matte,
  matteAsync,
  writeDeckPptxFile,
  type DeckExportData,
} from './studio-pptx-export';
import {
  ensureDeckScaffold,
  listStudioProjects,
  listStudioProjectsWithNewestForEditing,
  loadStudioProject,
  readSlotsWithSidecar,
  removeStudioProject,
  saveStudioProject,
  studioProjectDir,
  writeDeckHtmlFromProject,
  writeDeckSidecar,
} from './studio-store';
import type { Deck, MeetingSession, StudioProject } from './types';

const PNG_1X1_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function buildValidPng(width: number, height: number, r: number, g: number, b: number, a = 255): Buffer {
  const rgba = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    rgba[i * 4] = r;
    rgba[i * 4 + 1] = g;
    rgba[i * 4 + 2] = b;
    rgba[i * 4 + 3] = a;
  }
  return encodePng(width, height, rgba);
}

function makeStudioProject(id: string, title: string, updatedAt: string): StudioProject {
  return {
    id,
    title,
    phase: 'ready',
    createdAt: updatedAt,
    updatedAt,
    deckVersion: 1,
    brief: { background: '', notes: '', files: [] },
    outline: {
      projectName: title,
      audience: '管理层',
      positioning: '核心汇报',
      coreBase: '技术底座',
      boundaries: [],
      styleId: 'azure-white',
      brandName: 'Auro',
      talkSec: 600,
      qaSec: 300,
      slides: [
        {
          id: 's-1',
          chapter: '封面',
          title,
          layoutId: 'cover',
          conclusion: '核心结论',
          pointsMarkdown: '- 要点 1',
          visualBrief: '',
          speakerIntent: '',
          budgetSec: 60,
        },
      ],
    },
    slides: [
      {
        id: 's-1',
        layoutId: 'cover',
        chapter: '封面',
        title,
        conclusion: '核心结论',
        status: 'done',
        sectionHtml: extractLayoutSection('azure-white', 'cover', { stripSlotSrc: true, slotPrefix: 'p01' }),
        budgetSec: 60,
      },
    ],
    messages: [],
    revisions: {},
  };
}

after(() => {
  disposePptxExportWorker();
  disposePdfRenderPool();
});

test('StudioService setProgress emits lightweight progress without triggering state() changed broadcast storm', async () => {
  const svc = new StudioService();
  let progressEvents = 0;
  let changedEvents = 0;
  svc.on('progress', () => {
    progressEvents += 1;
  });
  svc.on('changed', () => {
    changedEvents += 1;
  });

  const setProgress = (svc as unknown as { setProgress: (p: unknown) => void }).setProgress.bind(svc);
  for (let i = 0; i < 5; i += 1) {
    setProgress({ stage: 'slides', done: 1, total: 10, label: `正在生成 P02 · ${i} 秒` });
  }
  await new Promise((r) => setTimeout(r, 450));

  assert.equal(progressEvents, 5);
  assert.equal(changedEvents, 0);
});

test('studio-store caches readSlotsWithSidecar and listStudioProjects, invalidating cleanly on writes and external mutations', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'perf-studio-store-'));
  const prevRoot = process.env.STUDIO_TEST_ROOT;
  process.env.STUDIO_TEST_ROOT = tmp;
  try {
    const id1 = 'perfproj0001';
    const id2 = 'perfproj0002';
    await ensureDeckScaffold(id1, 'azure-white');
    const p1 = makeStudioProject(id1, '旧项目', '2026-01-01T00:00:00.000Z');
    const p2 = makeStudioProject(id2, '新项目', '2026-02-01T00:00:00.000Z');
    await saveStudioProject(p1);
    await writeDeckHtmlFromProject(p1);
    await saveStudioProject(p2);

    // 1. readSlotsWithSidecar returns cloned objects and invalidates on writeDeckSidecar + sectionHtml edit
    const slots1 = await readSlotsWithSidecar(p1);
    assert.ok(slots1.length >= 1);
    const slotId = slots1[0].slotId;
    slots1[0].src = 'mutated-by-caller';
    const slots2 = await readSlotsWithSidecar(p1);
    assert.equal(slots2[0].src, '', 'caller mutation must not poison slots cache');

    const dataUrl = 'data:image/png;base64,iVBORw0KGgo=';
    await writeDeckSidecar(id1, '.image-slots.state.json', JSON.stringify({ [slotId]: { u: dataUrl } }));
    const slots3 = await readSlotsWithSidecar(p1);
    assert.equal(slots3[0].src, dataUrl);

    // External sidecar update without writeDeckSidecar still invalidates via mtime/size/ino
    const dataUrl2 = 'data:image/png;base64,AAAAAAAAAAAAAAAAAAAA';
    const sidecarPath = path.join(studioProjectDir(id1), 'deck', '.image-slots.state.json');
    await writeFile(sidecarPath, JSON.stringify({ [slotId]: { u: dataUrl2 } }), 'utf8');
    const slots4 = await readSlotsWithSidecar(p1);
    assert.equal(slots4[0].src, dataUrl2);

    // In-memory sectionHtml change without deckVersion bump also invalidates
    p1.slides[0].sectionHtml = '<section><h1>No slots</h1></section>';
    const slots5 = await readSlotsWithSidecar(p1);
    assert.equal(slots5.length, 0);

    // 2. listStudioProjects summary cache + listStudioProjectsWithNewestForEditing single-pass handoff
    const { summaries, firstProject } = await listStudioProjectsWithNewestForEditing();
    assert.equal(summaries.length, 2);
    assert.equal(firstProject?.id, summaries[0].id);

    // External JSON mutation invalidates summary cache
    const p2Path = path.join(studioProjectDir(id2), 'project.json');
    const rawP2 = JSON.parse(await readFile(p2Path, 'utf8')) as StudioProject;
    rawP2.title = '外部修改后的标题';
    await writeFile(p2Path, JSON.stringify(rawP2, null, 2), 'utf8');
    const listedAfterExternal = await listStudioProjects();
    assert.equal(listedAfterExternal.find((x) => x.id === id2)?.title, '外部修改后的标题');

    // Fast .bak backup rolls cleanly on repeated saves without corrupting backup
    p2.title = '第二版';
    await saveStudioProject(p2);
    p2.title = '第三版';
    await saveStudioProject(p2);
    const bak = JSON.parse(await readFile(path.join(studioProjectDir(id2), 'project.json.bak'), 'utf8')) as StudioProject;
    assert.equal(bak.title, '第二版');

    await removeStudioProject(id1);
    assert.equal((await listStudioProjects()).length, 1);
  } finally {
    if (prevRoot === undefined) delete process.env.STUDIO_TEST_ROOT;
    else process.env.STUDIO_TEST_ROOT = prevRoot;
    await rm(tmp, { recursive: true, force: true });
  }
});

test('deck-store caches listDecks summaries by mtime and findDeckFor avoids double-loading', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'perf-deck-store-'));
  const prevRoot = process.env.DECK_TEST_ROOT;
  process.env.DECK_TEST_ROOT = tmp;
  try {
    const srcA = path.join(tmp, 'alpha.pptx');
    await writeFile(srcA, 'fake-pptx');
    const deckA: Deck = {
      id: 'deckalpha001',
      name: 'alpha.pptx',
      sourcePath: srcA,
      model: 'test-model',
      updatedAt: '2026-01-01T00:00:00.000Z',
      slides: [{ index: 0, title: 'S1', text: 'hello', status: 'pending', hidden: false, notes: '' }],
    };
    await saveDeck(deckA);

    const found = await findDeckFor('alpha.pptx', srcA);
    assert.equal(found?.id, 'deckalpha001');

    const summaries1 = await listDecks();
    assert.equal(summaries1.length, 1);
    assert.equal(summaries1[0].name, 'alpha.pptx');

    // Update deck -> invalidates summary cache
    deckA.name = 'alpha-renamed.pptx';
    await saveDeck(deckA);
    const summaries2 = await listDecks();
    assert.equal(summaries2[0].name, 'alpha-renamed.pptx');
    assert.equal((await loadDeck('deckalpha001'))?.name, 'alpha-renamed.pptx');

    await removeDeck('deckalpha001').catch(() => {});
  } finally {
    if (prevRoot === undefined) delete process.env.DECK_TEST_ROOT;
    else process.env.DECK_TEST_ROOT = prevRoot;
    await rm(tmp, { recursive: true, force: true });
  }
});

test('meeting-store recoverAndListMeetings combines recovery + listing + newest load in one pass and caches summaries', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'perf-meeting-store-'));
  const prevRoot = process.env.MEETING_TEST_ROOT;
  process.env.MEETING_TEST_ROOT = tmp;
  try {
    const mOld = await createMeeting({
      id: 'mtg_perf_old_01',
      title: '较早会议',
      mode: 'offline',
      status: 'ready',
      startedAt: 1_700_000_000_000,
    });
    const mNew = await createMeeting({
      id: 'mtg_perf_new_02',
      title: '中断会议',
      mode: 'online',
      status: 'recording',
      startedAt: 1_700_000_500_000,
    });
    assert.ok(mOld.id && mNew.id);

    const result = await recoverAndListMeetings();
    assert.equal(result.recovered, 1);
    assert.equal(result.meetings.length, 2);
    assert.equal(result.meetings[0].id, 'mtg_perf_new_02');
    assert.equal(result.meetings[0].status, 'failed');
    assert.equal(result.newestMeeting?.id, 'mtg_perf_new_02');

    // External modification invalidates summary cache
    const rawOld = JSON.parse(await readFile(meetingJsonPath(mOld.id), 'utf8')) as MeetingSession;
    rawOld.title = '更新后的较早会议';
    await writeFile(meetingJsonPath(mOld.id), JSON.stringify(rawOld, null, 2), 'utf8');
    const listed = await listMeetings();
    assert.equal(listed.find((m) => m.id === mOld.id)?.title, '更新后的较早会议');

    // Save + remove invalidation
    rawOld.title = '再次更新';
    await saveMeeting(rawOld);
    assert.equal((await listMeetings()).find((m) => m.id === mOld.id)?.title, '再次更新');
    await removeMeeting(mOld.id);
    assert.equal((await listMeetings()).length, 1);
  } finally {
    if (prevRoot === undefined) delete process.env.MEETING_TEST_ROOT;
    else process.env.MEETING_TEST_ROOT = prevRoot;
    await rm(tmp, { recursive: true, force: true });
  }
});

test('asset-service batches manifest saves per ingestPaths, coalesces vision manifest flushes, and ensureAssetThumb deduplicates concurrent requests', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'perf-assets-'));
  const prevRoot = process.env.ASSET_LIB_TEST_ROOT;
  const assetRoot = path.join(tmp, 'assets');
  process.env.ASSET_LIB_TEST_ROOT = assetRoot;
  invalidateAssetManifestCache();
  try {
    const svc = new AssetLibraryService({
      idleSweepDelayMs: 0,
      enableAutoVision: false,
      visionConfigProvider: () => ({ enabled: true, hasTextModel: true, visionEnabled: true, model: 'test-vision' }),
      visionLlmRunner: async () => ({
        displayName: '视觉标签素材',
        summaryZh: '测试图像摘要',
        tags: ['测试', '图表'],
        kind: 'photo',
      }),
    });
    await svc.init();

    // Create 5 distinct valid PNG files
    const inputFiles: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      const fp = path.join(tmp, `img-${i}.png`);
      await writeFile(fp, buildValidPng(400, 400, i * 40, 80, 160));
      inputFiles.push(fp);
    }

    const res = await svc.ingestPaths(inputFiles);
    assert.equal(res.added.length, 5);
    assert.equal(res.skipped.length, 0);

    // Trigger batch vision analysis and verify debounced manifest save flushes cleanly on waitForVisionIdle
    await svc.analyzeAssets(res.added.map((a) => a.id), { force: true });
    await svc.waitForVisionIdle();

    // Reload from fresh service instance to prove both batched ingest and vision metadata flushed to disk
    const parsesBefore = getAssetManifestDiskParseCount();
    const svc2 = new AssetLibraryService({ idleSweepDelayMs: 0 });
    const state2 = await svc2.init();
    assert.equal(state2.assets.length, 5);
    assert.equal(getAssetManifestDiskParseCount(), parsesBefore + 1);
    assert.ok(state2.assets.every((a) => a.aiStatus === 'done'));

    // Single-flight dedup on ensureAssetThumb: delete any derived thumb first, then fire 6 concurrent requests
    const rec = svc.getRecord(res.added[0].id)!;
    if (rec.thumbRelPath) {
      const thumbAbs = path.join(assetRoot, rec.thumbRelPath);
      await rm(thumbAbs, { force: true });
    }
    const thumbResults = await Promise.all(Array.from({ length: 6 }, () => ensureAssetThumb(rec)));
    assert.ok(thumbResults[0] && existsSync(thumbResults[0]!));
    for (const p of thumbResults) {
      assert.equal(p, thumbResults[0]);
    }

    // Also verify PNG_1X1_BYTES small-asset path resolves cleanly
    const smallPath = path.join(tmp, 'tiny.png');
    await writeFile(smallPath, PNG_1X1_BYTES);
    const smallIngest = await svc.ingestPaths([smallPath]);
    assert.equal(smallIngest.added.length, 1);

    svc.shutdown();
    svc2.shutdown();
  } finally {
    if (prevRoot === undefined) delete process.env.ASSET_LIB_TEST_ROOT;
    else process.env.ASSET_LIB_TEST_ROOT = prevRoot;
    invalidateAssetManifestCache();
    await rm(tmp, { recursive: true, force: true });
  }
});

test('studio-pptx-export worker offloads matteAsync + buildPptxBufferAsync and parallelizes transcodeImageToPngAsync', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'perf-pptx-'));
  try {
    // 1. matteAsync matches sync matte() output via worker_threads
    const onBlack = buildValidPng(16, 16, 100, 50, 20, 255);
    const onWhite = buildValidPng(16, 16, 228, 178, 148, 255);
    const syncMatted = matte(onBlack, onWhite);
    const asyncMatted = await matteAsync(onBlack, onWhite);
    assert.ok(syncMatted && asyncMatted);
    assert.deepEqual(asyncMatted, syncMatted);

    // 2. buildPptxBufferAsync produces a valid PPTX zip with async file reads
    const imgPath = path.join(tmp, 'photo.png');
    await writeFile(imgPath, buildValidPng(8, 8, 12, 34, 56));
    const deck = {
      title: 'Worker Test',
      slides: [
        {
          label: 'Slide 1',
          bg: 'FFFFFF',
          items: [
            { t: 'pic' as const, x: 100, y: 100, w: 400, h: 300, src: imgPath, ext: 'png', name: 'photo' },
          ],
        },
      ],
    };
    const asyncBuf = await buildPptxBufferAsync(deck);
    const syncBuf = buildPptxBuffer(deck);
    const zipAsync = await JSZip.loadAsync(asyncBuf);
    const zipSync = await JSZip.loadAsync(syncBuf);
    assert.deepEqual(Object.keys(zipAsync.files).sort(), Object.keys(zipSync.files).sort());
    assert.ok(zipAsync.file('ppt/media/image1.png'));

    // 3. writeDeckPptxFile parallelizes transcodeImageToPngAsync with bounded concurrency (<= 5)
    const exportData: DeckExportData = {
      slides: [
        {
          label: 'S1',
          bg: 'FFFFFF',
          items: Array.from({ length: 8 }, (_, idx) => ({
            t: 'pic' as const,
            x: idx * 50,
            y: 50,
            w: 100,
            h: 100,
            url: `data:image/webp;base64,fake-${idx}`,
            ext: 'webp',
            name: `w${idx}`,
          })),
        },
      ],
      patches: [],
      notes: {},
      warnings: [],
    };
    let inFlight = 0;
    let maxInFlight = 0;
    const outPptx = path.join(tmp, 'out.pptx');
    const result = await writeDeckPptxFile(exportData, new Map(), outPptx, {
      transcodeImageToPngAsync: async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 25));
        inFlight -= 1;
        return buildValidPng(4, 4, 255, 0, 0);
      },
    });
    assert.equal(result.slides, 1);
    assert.ok(maxInFlight >= 2 && maxInFlight <= 5, `expected bounded concurrency 2..5, got ${maxInFlight}`);
    const st = await stat(outPptx);
    assert.ok(st.size > 0);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('pdf-image pooled window recovers from renderer cache miss and destroys cleanly on idle TTL', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'perf-pdf-pool-'));
  try {
    const pdfPath = path.join(tmp, 'doc.pdf');
    await writeFile(pdfPath, '%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF');
    const fakeJpeg = Buffer.from('fake-jpeg-data-longer-than-thirty-two-bytes-123456').toString('base64');

    let createCount = 0;
    let destroyCount = 0;
    let missSimulated = false;
    const calls: string[] = [];

    const runtime: PdfImageElectronRuntime = {
      app: { isReady: () => true, whenReady: async () => {} },
      BrowserWindow: class MockPdfWin {
        private destroyed = false;
        webContents = {
          executeJavaScript: async (code: string) => {
            calls.push(code);
            // Simulate renderer cache miss on the first empty-base64 call to prove automatic retry with full base64
            if (code.includes('...["",2,') && !missSimulated) {
              missSimulated = true;
              return '__PDF_DOC_MISS__';
            }
            return fakeJpeg;
          },
        };
        constructor() {
          createCount += 1;
        }
        async loadURL(): Promise<void> {}
        async loadFile(): Promise<void> {}
        isDestroyed() {
          return this.destroyed;
        }
        destroy() {
          this.destroyed = true;
          destroyCount += 1;
        }
      },
    };

    const r1 = await renderPdfPageJpegCrossPlatform(pdfPath, 1, { electronRuntime: runtime, idleTtlMs: 40 });
    const r2 = await renderPdfPageJpegCrossPlatform(pdfPath, 2, { electronRuntime: runtime, idleTtlMs: 40 });
    assert.equal(r1, fakeJpeg);
    assert.equal(r2, fakeJpeg);
    assert.equal(createCount, 1);
    assert.equal(calls.length, 3, 'page 1 load + page 2 miss + page 2 retry with base64');
    assert.ok(calls[1].includes('...["",2,'));
    assert.ok(!calls[2].includes('...["",2,'));

    // Wait for idle TTL to destroy pooled window cleanly
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(destroyCount, 1);
  } finally {
    disposePdfRenderPool();
    await rm(tmp, { recursive: true, force: true });
  }
});

test('meeting-processor parallelizes long transcript chunk digestion (concurrency <= 3) while preserving exact order', async () => {
  const longText = '讨论关键财务指标与交付节奏。'.repeat(120);
  const segments = Array.from({ length: 24 }, (_, i) => ({
    id: `seg-${i}`,
    startMs: i * 10_000,
    endMs: (i + 1) * 10_000,
    speaker: 'self' as const,
    text: `[块${i}] ${longText}`,
  }));
  const session: MeetingSession = {
    id: 'mtg_long_parallel',
    title: '超长会议测试',
    mode: 'online',
    status: 'processing',
    projectId: null,
    deckId: null,
    deckName: null,
    startedAt: Date.now(),
    endedAt: Date.now() + 240_000,
    durationMs: 240_000,
    hasAudio: false,
    audioFileName: null,
    audioUrl: null,
    error: null,
    segments,
    bookmarks: [],
    summary: null,
    candidates: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  let inFlight = 0;
  let maxInFlight = 0;
  let finalPrompt = '';
  const result = await processMeetingTranscript(
    session,
    null,
    async (_sys, parts) => {
      const firstPart = parts[0];
      const prompt = firstPart && 'text' in firstPart ? firstPart.text : '';
      if (prompt.includes('段会议转写')) {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        const match = prompt.match(/第 (\d+)\/\d+ 段/);
        const num = Number(match?.[1] ?? 0);
        // Reverse delay so earlier chunks finish slower -> proves output ordering is preserved by index
        await new Promise((r) => setTimeout(r, (6 - Math.min(5, num)) * 12));
        inFlight -= 1;
        return { digest: `DIGEST_${num}` } as never;
      }
      finalPrompt = prompt;
      return {
        summary: { headline: 'ok', keyPoints: [], decisions: [], actionItems: [] },
        candidates: [],
      } as never;
    },
  );

  assert.equal(result.summary.headline, 'ok');
  assert.ok(maxInFlight >= 2 && maxInFlight <= 3, `expected bounded concurrency 2..3, got ${maxInFlight}`);
  const idx1 = finalPrompt.indexOf('DIGEST_1');
  const idx2 = finalPrompt.indexOf('DIGEST_2');
  const idx3 = finalPrompt.indexOf('DIGEST_3');
  assert.ok(idx1 >= 0 && idx2 > idx1 && idx3 > idx2, 'digests must appear in strict ascending chunk order');
});

test('cli-runtime buildCliEnv returns isolated cached env copies and settings lengthens CLI detect cache TTL', () => {
  assert.ok(CLI_DETECT_CACHE_TTL_MS >= 120_000);
  const env1 = buildCliEnv('/usr/local/bin/codex', {
    platform: 'darwin',
    baseEnv: { PATH: '/usr/bin', HOME: '/tmp/nonexistent-home-perf' },
    homeDir: '/tmp/nonexistent-home-perf',
  });
  env1.PATH = '/mutated-by-caller';
  env1.CUSTOM_MUTATION = '1';

  const env2 = buildCliEnv('/usr/local/bin/codex', {
    platform: 'darwin',
    baseEnv: { PATH: '/usr/bin', HOME: '/tmp/nonexistent-home-perf' },
    homeDir: '/tmp/nonexistent-home-perf',
  });
  assert.notEqual(env2.PATH, '/mutated-by-caller');
  assert.equal(env2.CUSTOM_MUTATION, undefined);
  assert.ok(env2.PATH?.includes('/usr/local/bin'));
  invalidateCliDetectionCache();
});
