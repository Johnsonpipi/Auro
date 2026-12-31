import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { deflateSync } from 'node:zlib';
import JSZip from 'jszip';
import {
  ASSET_ZIP_MANIFEST_FILE,
  exportAssetsToZip,
  importAssetsFromZip,
  importAssetsFromZipBuffer,
  MAX_ASSET_ZIP_ARCHIVE_BYTES,
  MAX_ASSET_ZIP_ENTRIES,
  MAX_ASSET_ZIP_TOTAL_BYTES,
} from './asset-archive';
import { searchAssetLibrary } from './asset-search';
import { AssetLibraryService } from './asset-service';
import {
  assetAiCacheAbsPath,
  assetBlobAbsPath,
  assetManifestPath,
  readAssetAiCache,
  readAssetAiCacheSemanticMeta,
  readAssetAiCacheVisionSummary,
  writeAssetAiCacheVisionSummary,
} from './asset-store';
import {
  analyzeAssetSemantics,
  applyAiSemanticMetaToRecord,
  AssetVisionQueue,
  buildHeuristicSemanticMeta,
  isMeaninglessFilename,
  type AssetVisionLlmRunner,
  type AssetVisionRuntimeConfig,
} from './asset-vision';
import {
  buildCodexSlotImageArgs,
  buildGeminiSlotImageParts,
  generateSlotImage,
  resolveValidReferenceBitmaps,
} from './studio-image';
import { StudioService } from './studio-service';
import { saveStudioProject, studioDeckDir } from './studio-store';
import type { AssetAiSemanticMeta, AssetSummary, LibraryAssetRecord, StudioProject } from './types';

// ── Synthetic image builders (zero external fixtures) ────────────────────────

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function makeMinimalPng(width: number, height: number, opts?: { alpha?: boolean; seed?: number }): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = opts?.alpha ? 6 : 2;
  const rawScanline = Buffer.from([0, opts?.seed ?? 17, 34, 56, 255]);
  const idat = deflateSync(rawScanline);
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

function makeMinimalJpeg(width: number, height: number, seed = 1): Buffer {
  const sof = Buffer.alloc(19);
  sof[0] = 0xff;
  sof[1] = 0xc0;
  sof.writeUInt16BE(17, 2);
  sof[4] = 8;
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  sof[9] = 3;
  sof[10] = 1; sof[11] = 0x11; sof[12] = seed & 0xff;
  sof[13] = 2; sof[14] = 0x11; sof[15] = 1;
  sof[16] = 3; sof[17] = 0x11; sof[18] = 1;
  return Buffer.concat([Buffer.from([0xff, 0xd8]), sof, Buffer.from([0xff, 0xd9])]);
}

const SIMPLE_SHIELD_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" aria-label="安全盾牌"><title>安全合规盾牌</title><path d="M12 2L4 5v6c0 5.5 3.4 10.6 8 12 4.6-1.4 8-6.5 8-12V5l-8-3z" fill="#1A56C2"/></svg>';

const UPDATED_SHIELD_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M12 1L3 4v7c0 6 4 11 9 12 5-1 9-6 9-12V4l-9-3zm-1 14l-3-3 1.4-1.4L11 12.2l4.6-4.6L17 9l-6 6z" fill="#0F172A"/></svg>';

const SIMPLE_LOGO_SVG_V1 =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 32"><rect x="2" y="4" width="24" height="24" fill="#111827"/></svg>';

const SIMPLE_LOGO_SVG_V2 =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 32"><circle cx="16" cy="16" r="12" fill="#111827"/></svg>';

let tmpRoot = '';
let envSeq = 0;

async function withFreshEnv<T>(
  fn: (dirs: { root: string; assets: string; studio: string }) => Promise<T>,
): Promise<T> {
  envSeq += 1;
  const sub = path.join(tmpRoot, `case-${envSeq}`);
  const dirs = {
    root: sub,
    assets: path.join(sub, 'assets'),
    studio: path.join(sub, 'studio'),
  };
  await mkdir(dirs.root, { recursive: true });
  const prevAssets = process.env.ASSET_LIB_TEST_ROOT;
  const prevStudio = process.env.STUDIO_TEST_ROOT;
  process.env.ASSET_LIB_TEST_ROOT = dirs.assets;
  process.env.STUDIO_TEST_ROOT = dirs.studio;
  try {
    return await fn(dirs);
  } finally {
    if (prevAssets === undefined) delete process.env.ASSET_LIB_TEST_ROOT;
    else process.env.ASSET_LIB_TEST_ROOT = prevAssets;
    if (prevStudio === undefined) delete process.env.STUDIO_TEST_ROOT;
    else process.env.STUDIO_TEST_ROOT = prevStudio;
  }
}

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'auro-m3-vision-archive-'));
});

after(async () => {
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
});

// ── 1. Tier 1 Vision Queue, sha256 Cache, ai-cache Coexistence & Serial Concurrency ──

test('AssetVisionQueue runs serially (concurrency=1), deduplicates by sha256, keeps aiMeta out of manifest.json, and coexists with visionSummary', async () => {
  await withFreshEnv(async () => {
    let inFlight = 0;
    let maxConcurrent = 0;
    const calls: Array<{ mode: string; hasInlineData: boolean; inlineMime?: string }> = [];

    const mockRunner: AssetVisionLlmRunner = async (input) => {
      inFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      const inlinePart = input.parts.find((p) => 'inlineData' in p);
      calls.push({
        mode: input.mode,
        hasInlineData: Boolean(inlinePart),
        inlineMime: inlinePart && 'inlineData' in inlinePart ? inlinePart.inlineData.mimeType : undefined,
      });
      await new Promise((r) => setTimeout(r, 15));
      inFlight -= 1;
      return {
        summaryZh: '医院数据平台主控界面截图',
        summaryEn: 'Hospital data platform main dashboard screenshot',
        suggestedKind: 'product',
        isUiScreenshot: true,
        suggestedLogoVariant: '',
        suggestedTags: ['工作台', '医疗', '看板', 'dashboard', 'medical'],
        hasEmbeddedText: true,
        recommendedBg: 'light',
      };
    };

    const visionCfg: AssetVisionRuntimeConfig = {
      enabled: true,
      hasTextModel: true,
      visionEnabled: true,
      model: 'mock-vision-model',
    };

    const svc = new AssetLibraryService({
      idleSweepDelayMs: 0,
      visionConfigProvider: () => visionCfg,
      visionLlmRunner: mockRunner,
    });
    await svc.init();

    const pngBytes = makeMinimalPng(1280, 720, { alpha: false, seed: 42 });
    const pngBytes2 = makeMinimalPng(800, 600, { alpha: true, seed: 99 });

    // Same sha256 stored in global AND project scope -> should share 1 Vision call!
    const aGlobal = await svc.ingestBytes({ name: 'dashboard_main.png', bytes: pngBytes, scope: 'global' });
    const aProj = await svc.ingestBytes({
      name: 'dashboard_copy.png',
      bytes: pngBytes,
      scope: 'project',
      wikiId: 'wiki_hosp01',
    });
    const aOther = await svc.ingestBytes({ name: 'arch_diagram.png', bytes: pngBytes2, scope: 'global' });

    // Pre-seed M2 visionSummary in ai-cache for aGlobal.sha256 to prove coexistence
    await writeAssetAiCacheVisionSummary(aGlobal.asset.sha256, {
      contentHash: aGlobal.asset.sha256.slice(0, 16),
      analyzedAt: new Date().toISOString(),
      screenTitle: '临床数据控制台',
      visibleControls: ['新建任务', '导出报告'],
      suggestedStepHint: '点击新建任务开始分析',
    });

    const results = await svc.analyzeAssets([aGlobal.asset.id, aProj.asset.id, aOther.asset.id]);
    assert.equal(results.length, 3);
    assert.equal(maxConcurrent, 1, 'AssetVisionQueue must run strictly serially (concurrency === 1)');
    assert.equal(calls.length, 2, 'identical sha256 across global+project must only invoke Vision once');
    assert.equal(calls[0].mode, 'vision');
    assert.equal(calls[0].hasInlineData, true);
    assert.equal(calls[0].inlineMime, 'image/png');

    // Both global and project records received semantic metadata
    const sGlobal = svc.getSummary(aGlobal.asset.id)!;
    const sProj = svc.getSummary(aProj.asset.id)!;
    assert.equal(sGlobal.aiStatus, 'done');
    assert.equal(sGlobal.aiSource, 'vision');
    assert.equal(sGlobal.aiDescription, '医院数据平台主控界面截图');
    assert.ok(sGlobal.aiTags?.includes('工作台'));
    assert.equal(sProj.aiStatus, 'done');
    assert.equal(sProj.aiDescription, '医院数据平台主控界面截图');

    // Verify ai-cache stores BOTH visionSummary and semanticMeta side-by-side
    const cacheFile = assetAiCacheAbsPath(aGlobal.asset.sha256);
    assert.ok(existsSync(cacheFile), 'ai-cache JSON must exist on disk');
    const envelope = await readAssetAiCache(aGlobal.asset.sha256);
    assert.equal(envelope?.visionSummary?.screenTitle, '临床数据控制台', 'existing visionSummary must not be clobbered');
    assert.equal(envelope?.semanticMeta?.summaryZh, '医院数据平台主控界面截图');
    assert.equal((await readAssetAiCacheVisionSummary(aGlobal.asset.sha256))?.screenTitle, '临床数据控制台');
    assert.equal((await readAssetAiCacheSemanticMeta(aGlobal.asset.sha256))?.source, 'vision');

    // Verify manifest.json on disk does NOT bloat with `aiMeta`
    const rawManifest = JSON.parse(await readFile(assetManifestPath(), 'utf8')) as {
      items: Array<Record<string, unknown>>;
    };
    for (const item of rawManifest.items) {
      assert.equal(item.aiMeta, undefined, 'manifest.json must NOT persist bulky aiMeta inline');
    }

    // Re-running analyzeAssets without force hits sha256 cache with 0 LLM calls
    await svc.analyzeAssets([aGlobal.asset.id]);
    assert.equal(calls.length, 2, 'cached sha256 must not trigger redundant LLM call');

    // Re-opening service hydrates aiMeta/aiTags/aiSource from ai-cache cleanly
    const svc2 = new AssetLibraryService({ idleSweepDelayMs: 0 });
    await svc2.init();
    const reloaded = svc2.getSummary(aGlobal.asset.id)!;
    assert.equal(reloaded.aiSource, 'vision');
    assert.ok(reloaded.aiTags?.includes('dashboard'));
    assert.equal(reloaded.aiDescription, '医院数据平台主控界面截图');

    // Auto-enqueue on ingest when enableAutoVision is true + direct AssetVisionQueue stop() check
    const autoSvc = new AssetLibraryService({
      idleSweepDelayMs: 0,
      enableAutoVision: true,
      visionConfigProvider: () => visionCfg,
      visionLlmRunner: mockRunner,
    });
    await autoSvc.init();
    const freshImg = await autoSvc.ingestBytes({
      name: 'auto_enqueue_dashboard.png',
      bytes: makeMinimalPng(900, 500, { alpha: false, seed: 123 }),
    });
    await autoSvc.waitForVisionIdle();
    assert.equal(autoSvc.getSummary(freshImg.asset.id)?.aiStatus, 'done');
    assert.equal(autoSvc.getSummary(freshImg.asset.id)?.aiSource, 'vision');

    const standaloneQueue = new AssetVisionQueue({
      getRecord: () => null,
      getConfig: () => visionCfg,
      onSemanticMetaReady: async () => {},
    });
    assert.equal(standaloneQueue.isBusy(), false);
    standaloneQueue.stop();
    await standaloneQueue.enqueue([freshImg.asset.id]);
    assert.equal(standaloneQueue.pendingCount(), 0);

    autoSvc.shutdown();
    svc.shutdown();
    svc2.shutdown();
  });
});

// ── 2. lockedFields User-Wins Protection & Brand Default Guard ───────────────

test('lockedFields enforces strict User-Wins across updateMeta, batchUpdateMeta, and forced AI re-analysis', async () => {
  await withFreshEnv(async () => {
    const conflictingAi: AssetVisionLlmRunner = async () => ({
      summaryZh: 'AI 自动生成的描述',
      summaryEn: 'AI generated summary',
      suggestedKind: 'photo',
      isUiScreenshot: false,
      suggestedLogoVariant: 'dark-bg',
      suggestedTags: ['AI标签1', 'AI标签2', 'ai-tag'],
      hasEmbeddedText: false,
      recommendedBg: 'dark',
    });

    const svc = new AssetLibraryService({
      idleSweepDelayMs: 0,
      visionConfigProvider: () => ({
        enabled: true,
        hasTextModel: true,
        visionEnabled: true,
        model: 'mock-vision',
      }),
      visionLlmRunner: conflictingAi,
    });
    await svc.init();

    const { asset } = await svc.ingestBytes({
      name: 'acme_logo.png',
      bytes: makeMinimalPng(300, 120, { alpha: true, seed: 7 }),
      scope: 'global',
    });

    // User manually edits all 6 lockable fields -> all must lock automatically
    const edited = await svc.updateMeta(asset.id, {
      name: '星云科技主 Logo',
      kind: 'logo',
      description: '用户手写权威品牌说明',
      tags: ['核心品牌', '官方'],
      logoVariant: 'light-bg',
      iconColorMode: 'multicolor',
    });
    assert.ok(edited);
    assert.deepEqual(
      new Set(edited.lockedFields),
      new Set(['name', 'kind', 'description', 'tags', 'logoVariant', 'iconColorMode']),
    );

    // Forced AI re-analysis must NEVER overwrite any locked/user field
    await svc.analyzeAssets([asset.id], { force: true });
    const afterAi = svc.getSummary(asset.id)!;
    assert.equal(afterAi.name, '星云科技主 Logo');
    assert.equal(afterAi.kind, 'logo');
    assert.equal(afterAi.description, '用户手写权威品牌说明');
    assert.deepEqual(afterAi.tags, ['核心品牌', '官方']);
    assert.equal(afterAi.logoVariant, 'light-bg');
    assert.equal(afterAi.iconColorMode, 'multicolor');
    // AI output stays cleanly separated in aiDescription / aiTags
    assert.equal(afterAi.aiDescription, 'AI 自动生成的描述');
    assert.deepEqual(afterAi.aiTags, ['AI标签1', 'AI标签2', 'ai-tag']);

    // Direct pure unit check: brand-default logo without lockedFields is STILL never reclassified away from 'logo'
    const brandDefaultRec = svc.getRecord(asset.id)!;
    const unlockedDefault = {
      ...brandDefaultRec,
      lockedFields: [],
      isBrandDefault: true,
      kind: 'logo' as const,
      logoVariant: 'light-bg' as const,
    };
    const metaTryingToReclassify: AssetAiSemanticMeta = {
      schemaVersion: 1,
      contentHash: unlockedDefault.sha256,
      analyzedAt: new Date().toISOString(),
      source: 'vision',
      summaryZh: '尝试误判为照片',
      summaryEn: 'Misclassified photo',
      suggestedKind: 'photo',
      isUiScreenshot: false,
      suggestedLogoVariant: 'dark-bg',
      suggestedTags: ['误判'],
      hasEmbeddedText: false,
      recommendedBg: 'dark',
    };
    const mergedDefault = applyAiSemanticMetaToRecord(unlockedDefault, metaTryingToReclassify);
    assert.equal(mergedDefault.kind, 'logo', 'brand default logo kind must stay protected');
    assert.equal(mergedDefault.logoVariant, 'light-bg', 'brand default logoVariant must stay protected');

    // Batch update meta: addTags, removeTags, kind, scope/wikiId
    const second = await svc.ingestBytes({
      name: 'feature_icon.png',
      bytes: makeMinimalPng(96, 96, { alpha: true, seed: 11 }),
      scope: 'global',
      tags: ['旧标签', '保留'],
    });
    const batchOut = await svc.batchUpdateMeta([second.asset.id], {
      addTags: ['新标签', '保留'],
      removeTags: ['旧标签'],
      kind: 'illustration',
      scope: 'project',
      wikiId: 'wiki_batch01',
    });
    assert.equal(batchOut.length, 1);
    assert.deepEqual(batchOut[0].tags, ['保留', '新标签']);
    assert.equal(batchOut[0].kind, 'illustration');
    assert.equal(batchOut[0].scope, 'project');
    assert.equal(batchOut[0].wikiId, 'wiki_batch01');
    assert.ok(batchOut[0].lockedFields?.includes('tags'));
    assert.ok(batchOut[0].lockedFields?.includes('kind'));

    svc.shutdown();
  });
});

// ── 3. Adaptive 3-Tier Strategy: Zero image/svg+xml to Vision + No-Vision / Error Fallbacks ──

test('SVG uses svg-text (<=4KB, never image/svg+xml); no-Vision, text-only, meaningless filename, and LLM errors degrade with zero crashes', async () => {
  await withFreshEnv(async () => {
    const observedCalls: Array<{ mode: string; parts: Parameters<AssetVisionLlmRunner>[0]['parts'] }> = [];
    const svgRunner: AssetVisionLlmRunner = async (input) => {
      observedCalls.push({ mode: input.mode, parts: input.parts });
      // Hard assertion: NEVER send image/svg+xml to Vision!
      for (const p of input.parts) {
        if ('inlineData' in p) {
          assert.notEqual(
            p.inlineData.mimeType.toLowerCase(),
            'image/svg+xml',
            'image/svg+xml must NEVER be sent to Vision API',
          );
        }
      }
      return {
        summaryZh: '安全防护盾牌矢量图标',
        summaryEn: 'Security compliance shield vector icon',
        suggestedKind: 'icon',
        isUiScreenshot: false,
        suggestedLogoVariant: '',
        suggestedTags: ['安全', '防护', '合规', 'shield', 'security'],
        hasEmbeddedText: false,
        recommendedBg: 'any',
      };
    };

    const svc = new AssetLibraryService({
      idleSweepDelayMs: 0,
      resolveWikiName: (id) => (id === 'wiki_sec' ? '零信任安全方案' : undefined),
      visionConfigProvider: () => ({
        enabled: true,
        hasTextModel: true,
        visionEnabled: true,
        model: 'mock-model',
      }),
      visionLlmRunner: svgRunner,
    });
    await svc.init();

    // 1) Simple monochrome SVG -> svg-text mode, zero inlineData, includes embedded <title> & aria-label, excludes private wikiName/filename
    const svg1 = await svc.ingestBytes({
      name: 'shield_check.svg',
      svgText: SIMPLE_SHIELD_SVG,
      scope: 'project',
      wikiId: 'wiki_sec',
    });
    await svc.analyzeAssets([svg1.asset.id]);
    assert.equal(observedCalls.length, 1);
    assert.equal(observedCalls[0].mode, 'svg-text');
    assert.equal(
      observedCalls[0].parts.some((p) => 'inlineData' in p),
      false,
      'SVG must use text-only prompt (zero visual tokens)',
    );
    const svgPromptText = observedCalls[0].parts
      .map((p) => ('text' in p ? p.text : ''))
      .join('\n');
    assert.ok(svgPromptText.includes('安全合规盾牌'));
    assert.equal(
      svgPromptText.includes('零信任安全方案'),
      false,
      'svg-text prompt must NOT leak private project wikiName into shared sha256 semantic cache',
    );
    assert.equal(
      svgPromptText.includes('shield_check'),
      false,
      'svg-text prompt must NOT include mutable originalFileName in shared sha256 analysis',
    );
    assert.equal(svc.getSummary(svg1.asset.id)?.aiSource, 'svg-text');

    // 2) Complex >4KB SVG with gradient -> STILL svg-text (NEVER image/svg+xml), truncated <= 4KB
    const hugePaddingPath = 'L1 1 '.repeat(1500);
    const complexBigSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><defs><linearGradient id="g"><stop offset="0%" stop-color="#f00"/><stop offset="100%" stop-color="#00f"/></linearGradient></defs><path d="M0 0 ${hugePaddingPath}Z" fill="url(#g)"/></svg>`;
    const svg2 = await svc.ingestBytes({ name: 'complex_banner.svg', svgText: complexBigSvg });
    await svc.analyzeAssets([svg2.asset.id]);
    assert.equal(observedCalls.length, 2);
    assert.equal(observedCalls[1].mode, 'svg-text');
    assert.equal(observedCalls[1].parts.some((p) => 'inlineData' in p), false);
    const bigPromptText = observedCalls[1].parts.map((p) => ('text' in p ? p.text : '')).join('\n');
    assert.ok(bigPromptText.includes('<!-- truncated -->'), 'oversized SVG source must be truncated at 4KB');

    // 3) Text-only model (visionEnabled: false) with meaningful filename -> non-shareable filename-text mode
    const meaningfulPng = await svc.ingestBytes({
      name: 'cloud_architecture_diagram.png',
      bytes: makeMinimalPng(1024, 640, { seed: 3 }),
    });
    const textOnlyRes = await analyzeAssetSemantics({
      record: svc.getRecord(meaningfulPng.asset.id)!,
      wikiName: '混合云架构',
      config: { enabled: true, hasTextModel: true, visionEnabled: false, model: 'deepseek-chat' },
      llmRunner: svgRunner,
    });
    assert.equal(textOnlyRes.status, 'done');
    assert.equal(textOnlyRes.shareable, false);
    assert.equal(textOnlyRes.meta?.source, 'filename-text');
    assert.equal(observedCalls[observedCalls.length - 1].mode, 'filename-text');
    const filenamePromptText = observedCalls[observedCalls.length - 1].parts
      .map((p) => ('text' in p ? p.text : ''))
      .join('\n');
    assert.equal(
      filenamePromptText.includes('混合云架构'),
      false,
      'filename-text prompt must NOT leak wikiName',
    );
    assert.equal(
      existsSync(assetAiCacheAbsPath(meaningfulPng.asset.sha256)),
      false,
      'non-shareable filename-text result must NEVER persist to global ai-cache',
    );

    // 4) Text-only model with meaningless filename -> idle (no wasted LLM call, zero crash)
    assert.equal(isMeaninglessFilename('IMG_2041.png'), true);
    assert.equal(isMeaninglessFilename('截屏2026-12-30 10.20.30.png'), true);
    assert.equal(isMeaninglessFilename('cloud_architecture.png'), false);

    const callsBeforeIdle = observedCalls.length;
    const genericPng = await svc.ingestBytes({
      name: 'IMG_2041.png',
      bytes: makeMinimalPng(640, 480, { seed: 4 }),
    });
    const idleRes = await analyzeAssetSemantics({
      record: svc.getRecord(genericPng.asset.id)!,
      config: { enabled: true, hasTextModel: true, visionEnabled: false, model: 'deepseek-chat' },
      llmRunner: svgRunner,
    });
    assert.equal(idleRes.status, 'idle');
    assert.equal(idleRes.meta, null);
    assert.equal(observedCalls.length, callsBeforeIdle, 'meaningless filename without Vision must not call LLM');

    // 5) No API key at all -> heuristic fallback for meaningful name, idle for generic name
    const noKeySvg = await svc.ingestBytes({
      name: 'rocket_growth_badge.svg',
      svgText: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8" fill="#111"/></svg>',
    });
    const heurRes = await analyzeAssetSemantics({
      record: svc.getRecord(noKeySvg.asset.id)!,
      config: { enabled: true, hasTextModel: false, visionEnabled: false, model: '' },
    });
    assert.equal(heurRes.status, 'done');
    assert.equal(heurRes.shareable, false);
    assert.equal(heurRes.meta?.source, 'heuristic');
    assert.ok(heurRes.meta?.suggestedTags.includes('增长'));
    assert.equal(
      existsSync(assetAiCacheAbsPath(noKeySvg.asset.sha256)),
      false,
      'filename-derived heuristic result must NEVER persist to global ai-cache',
    );

    // 6) LLM throws hard error -> zero crash, graceful fallback preserving Tier 0 metadata
    const throwingRunner: AssetVisionLlmRunner = async () => {
      throw new Error('503 upstream gateway timeout');
    };
    const errPng = await svc.ingestBytes({
      name: 'IMG_9999.png',
      bytes: makeMinimalPng(400, 300, { seed: 5 }),
    });
    svc.configureVision({
      llmRunner: throwingRunner,
      configProvider: () => ({
        enabled: true,
        hasTextModel: true,
        visionEnabled: true,
        model: 'broken-model',
      }),
    });
    const errOut = await svc.analyzeAssets([errPng.asset.id], { force: true });
    assert.equal(errOut.length, 1);
    assert.equal(errOut[0].aiStatus, 'idle', 'hard LLM error on generic image degrades smoothly to idle');
    assert.equal(errOut[0].width, 400, 'Tier 0 dimensions stay intact after LLM failure');

    svc.shutdown();
  });
});

// ── 4. replaceAssetFile + StudioService checkOutdatedLibraryAssets / syncOutdatedLibraryAssets + Undo ──

test('replaceAssetFile upgrades in-place while keeping ID/metadata; Studio detects & syncs outdated canvas images, inline icons, and dual-state logos with undo', async () => {
  await withFreshEnv(async ({ root }) => {
    const trashed: string[] = [];
    const assets = new AssetLibraryService({
      idleSweepDelayMs: 0,
      trashItem: async (fp) => {
        trashed.push(fp);
        await rm(fp, { force: true });
      },
    });
    await assets.init();

    // Create 3 library assets: Logo SVG, Product PNG, Icon SVG, plus 1 soon-to-be-deleted PNG
    const logoOrig = await assets.ingestBytes({
      name: '星云品牌标',
      svgText: SIMPLE_LOGO_SVG_V1,
      kind: 'logo',
      logoVariant: 'light-bg',
      tags: ['官方'],
      description: '浅底主 Logo',
    });
    await assets.updateMeta(logoOrig.asset.id, { description: '用户锁定描述' });

    const prodOrig = await assets.ingestBytes({
      name: '产品驾驶舱',
      bytes: makeMinimalPng(1200, 800, { alpha: false, seed: 21 }),
      kind: 'product',
      tags: ['产品'],
    });
    const iconOrig = await assets.ingestBytes({
      name: '安全盾牌',
      svgText: SIMPLE_SHIELD_SVG,
      kind: 'icon',
      tags: ['安全'],
    });
    const deletedOrig = await assets.ingestBytes({
      name: '历史旧图',
      bytes: makeMinimalPng(500, 400, { alpha: false, seed: 33 }),
      kind: 'photo',
    });

    const studio = new StudioService({ assets });
    const proj: StudioProject = await studio.createProject('M3 资产同步测试', 'cobalt-white');
    proj.outline = {
      projectName: 'M3 资产同步测试',
      audience: '管理层',
      positioning: '演示',
      coreBase: '核心底座',
      boundaries: [],
      styleId: 'cobalt-white',
      brandName: '星云',
      talkSec: 600,
      qaSec: 300,
      slides: [
        { id: 's1', layoutId: 'content-split', chapter: '一', title: '产品演示', conclusion: '结论', pointsMarkdown: '- 要点', visualBrief: '产品界面', speakerIntent: '展示核心功能', budgetSec: 60 },
        { id: 's2', layoutId: 'three-column', chapter: '二', title: '安全能力', conclusion: '结论', pointsMarkdown: '- 安全', visualBrief: '三栏特性', speakerIntent: '强调安全合规', budgetSec: 60 },
      ],
    };

    // Materialize product PNG and deleted PNG, apply logo, inline icon SVG
    const prodMat = await studio.materializeLibraryAssetToProject(proj, prodOrig.asset.id);
    const delMat = await studio.materializeLibraryAssetToProject(proj, deletedOrig.asset.id);
    assert.ok(prodMat && delMat);

    const inlineIconV1 = await assets.getInlineSvg(iconOrig.asset.id, {
      colorMode: 'monochrome',
      stripDimensions: true,
    });
    assert.ok(inlineIconV1);

    proj.slides = [
      {
        id: 's1',
        layoutId: 'content-split',
        chapter: '一',
        title: '产品演示',
        conclusion: '结论',
        status: 'done',
        budgetSec: 60,
        sectionHtml: `<section class="slide"><image-slot id="slot-prod" src="${prodMat.assetRelPath}" data-asset-id="${prodOrig.asset.id}" data-source="user"></image-slot></section>`,
      },
      {
        id: 's2',
        layoutId: 'three-column',
        chapter: '二',
        title: '安全能力',
        conclusion: '结论',
        status: 'done',
        budgetSec: 60,
        sectionHtml: `<section class="slide"><div class="icon-wrap"><svg data-studio-icon="${iconOrig.asset.id}" data-studio-icon-applied="${iconOrig.asset.id}" data-asset-id="${iconOrig.asset.id}" viewBox="0 0 24 24" style="width:28px;height:28px;color:var(--accent);" aria-hidden="true"><path d="M12 2L4 5v6c0 5.5 3.4 10.6 8 12 4.6-1.4 8-6.5 8-12V5l-8-3z" fill="currentColor"></path></svg></div><img src="${delMat.assetRelPath}" data-asset-id="${deletedOrig.asset.id}" alt="legacy"></section>`,
      },
    ];
    await saveStudioProject(proj);
    studio.project = proj;

    // Set brand logo (also generates auto-inverted dark SVG logo)
    await studio.applyAssetAsLogo(logoOrig.asset.id, proj.id);
    const oldLogoRel = studio.project!.outline!.logoAsset!;
    const oldLogoDarkRel = studio.project!.outline!.logoAssetDark!;
    assert.ok(oldLogoRel.includes(logoOrig.asset.sha256.slice(0, 8)));
    assert.ok(oldLogoDarkRel.endsWith('-dark.svg'));

    // Delete `deletedOrig` from library -> Copy-on-Use keeps deck intact and NOT reported as outdated
    await assets.delete([deletedOrig.asset.id]);
    assert.deepEqual(
      await studio.checkOutdatedLibraryAssets(proj.id),
      [],
      'before replacement, no assets should be reported as outdated (zero false positives)',
    );

    // Replace invalid file on prodOrig must fail cleanly without mutating original record
    await assert.rejects(
      () => assets.replaceAssetFile(prodOrig.asset.id, { bytes: Buffer.from('<html>bad</html>'), name: 'bad.png' }),
      /不支持/,
    );
    await assert.rejects(
      () => assets.replaceAssetFile(prodOrig.asset.id, { bytes: makeMinimalPng(10_000, 10_000), name: 'bomb.png' }),
      /64MP/,
    );
    assert.equal(assets.getRecord(prodOrig.asset.id)?.sha256, prodOrig.asset.sha256);

    // Perform in-place upgrades on Logo, Product PNG, and Icon SVG
    const oldLogoBlob = assetBlobAbsPath(logoOrig.asset.sha256, 'svg');
    const newProdPath = path.join(root, 'product_v2.png');
    await writeFile(newProdPath, makeMinimalPng(1600, 900, { alpha: true, seed: 88 }));

    const logoV2 = await assets.replaceAssetFile(logoOrig.asset.id, { svgText: SIMPLE_LOGO_SVG_V2, name: 'logo-v2.svg' });
    const prodV2 = await assets.replaceAssetFile(prodOrig.asset.id, { filePath: newProdPath });
    const iconV2 = await assets.replaceAssetFile(iconOrig.asset.id, { svgText: UPDATED_SHIELD_SVG, name: 'shield-v2.svg' });

    assert.ok(logoV2 && prodV2 && iconV2);
    assert.equal(logoV2.id, logoOrig.asset.id, 'in-place replace must preserve asset ID');
    assert.equal(logoV2.name, '星云品牌标', 'in-place replace must preserve user name');
    assert.equal(logoV2.description, '用户锁定描述', 'in-place replace must preserve user description');
    assert.ok(logoV2.lockedFields?.includes('description'), 'in-place replace must preserve lockedFields');
    assert.notEqual(logoV2.sha256, logoOrig.asset.sha256);
    assert.equal(existsSync(oldLogoBlob), false, 'zero-ref old blob must be cleaned up');
    assert.ok(trashed.includes(oldLogoBlob));

    assert.equal(prodV2.width, 1600);
    assert.equal(prodV2.height, 900);
    assert.equal(prodV2.hasAlpha, true);

    // Detect all 3 outdated assets accurately
    const outdated = await studio.checkOutdatedLibraryAssets(proj.id);
    assert.equal(outdated.length, 3);
    const byId = new Map(outdated.map((o) => [o.assetId, o]));
    assert.equal(byId.get(logoOrig.asset.id)?.isLogo, true);
    assert.deepEqual(byId.get(prodOrig.asset.id)?.slideNumbers, [1]);
    assert.equal(byId.get(iconOrig.asset.id)?.isIcon, true);
    assert.deepEqual(byId.get(iconOrig.asset.id)?.slideNumbers, [2]);

    // Selective sync: sync ONLY the inline SVG icon first
    const preSyncSlide2Html = studio.project!.slides[1].sectionHtml;
    const partialRes = await studio.syncOutdatedLibraryAssets([iconOrig.asset.id], proj.id);
    assert.deepEqual(partialRes.syncedAssetIds, [iconOrig.asset.id]);
    assert.deepEqual(partialRes.updatedSlides, [2]);
    assert.equal(partialRes.updatedLogos, false);
    assert.ok(
      studio.project!.slides[1].sectionHtml.includes('M12 1L3 4v7'),
      'inline SVG geometry must be updated to v2',
    );
    assert.ok(
      studio.project!.slides[1].sectionHtml.includes('width:28px;height:28px;color:var(--accent);'),
      'author inline style on SVG icon must be preserved',
    );
    assert.ok(
      studio.project!.slides[1].sectionHtml.includes(delMat.assetRelPath),
      'deleted library asset on same slide must remain untouched',
    );

    // Remaining outdated should now be only Logo + Product PNG
    const remaining = await studio.checkOutdatedLibraryAssets(proj.id);
    assert.equal(remaining.length, 2);

    // Full sync updates Product PNG on Slide 1 + dual-state Logo
    const preSyncSlide1Html = studio.project!.slides[0].sectionHtml;
    const fullRes = await studio.syncOutdatedLibraryAssets(undefined, proj.id);
    assert.equal(fullRes.syncedAssetIds.length, 2);
    assert.deepEqual(fullRes.updatedSlides, [1]);
    assert.equal(fullRes.updatedLogos, true);
    assert.ok(studio.project!.slides[0].sectionHtml.includes(prodV2.sha256.slice(0, 8)));
    assert.ok(studio.project!.outline!.logoAsset!.includes(logoV2.sha256.slice(0, 8)));
    assert.ok(studio.project!.outline!.logoAssetDark!.includes(logoV2.sha256.slice(0, 8)));
    // Superseded old logo file on disk was GC'd (only logos without slide revision refs get removed immediately)
    assert.equal(
      existsSync(path.join(studioDeckDir(proj.id), oldLogoDarkRel)),
      false,
      'old inverted dark logo file should be GCd',
    );

    // Zero outdated assets after full sync!
    assert.deepEqual(await studio.checkOutdatedLibraryAssets(proj.id), []);

    // Undo restores pre-sync slides via pushRevision!
    const undone1 = await studio.undoSlide(0);
    const undone2 = await studio.undoSlide(1);
    assert.equal(undone1, true);
    assert.equal(undone2, true);
    assert.equal(studio.project!.slides[0].sectionHtml, preSyncSlide1Html);
    assert.equal(studio.project!.slides[1].sectionHtml, preSyncSlide2Html);

    assets.shutdown();
  });
});

// ── 5. .zip Export & Dual-Mode Import + Zip Slip / Symlink / Zip Bomb Security ──

test('.zip roundtrip restores full manifest metadata, third-party packs auto-tag from folders, and Zip Slip / Symlink / Zip Bomb are blocked', async () => {
  await withFreshEnv(async ({ root }) => {
    const svcA = new AssetLibraryService({ idleSweepDelayMs: 0 });
    await svcA.init();

    const logo = await svcA.ingestBytes({
      name: 'xingyun-logo.svg',
      svgText: SIMPLE_LOGO_SVG_V1,
      kind: 'logo',
      logoVariant: 'dark-bg',
      isBrandDefault: true,
      tags: ['品牌', '深底'],
      description: '深色背景反白主标',
    });
    await svcA.updateMeta(logo.asset.id, { name: '星云深底主标' });

    const prod = await svcA.ingestBytes({
      name: 'console-ui.png',
      bytes: makeMinimalPng(1000, 600, { alpha: true, seed: 55 }),
      kind: 'product',
      tags: ['工作台'],
      description: '控制台主界面',
    });

    const exportZipPath = path.join(root, 'brand-pack.zip');
    const expRes = await svcA.exportAssetZip(exportZipPath);
    assert.equal(expRes.ok, true);
    assert.equal(expRes.exportedCount, 2);
    assert.ok(expRes.sizeBytes > 0);
    assert.ok(existsSync(exportZipPath));

    // Verify assets-manifest.json exists inside the zip
    const loadedZip = await JSZip.loadAsync(await readFile(exportZipPath));
    assert.ok(loadedZip.file(ASSET_ZIP_MANIFEST_FILE), 'exported zip must contain assets-manifest.json');

    // Import into a clean second asset library environment
    const svcBRoot = path.join(root, 'assets-b');
    process.env.ASSET_LIB_TEST_ROOT = svcBRoot;
    const svcB = new AssetLibraryService({ idleSweepDelayMs: 0 });
    await svcB.init();

    const impRes = await svcB.importAssetZip(exportZipPath, { scope: 'global', tags: ['导入批次'] });
    assert.equal(impRes.totalEntries, 2);
    assert.equal(impRes.added.length, 2);
    assert.equal(impRes.duplicates.length, 0);
    assert.equal(impRes.skipped.length, 0);

    const impLogo = impRes.added.find((a) => a.name === '星云深底主标');
    const impProd = impRes.added.find((a) => a.kind === 'product');
    assert.ok(impLogo);
    assert.equal(impLogo.kind, 'logo');
    assert.equal(impLogo.logoVariant, 'dark-bg');
    assert.equal(impLogo.isBrandDefault, true);
    assert.equal(impLogo.description, '深色背景反白主标');
    assert.ok(impLogo.tags.includes('品牌') && impLogo.tags.includes('导入批次'));
    assert.ok(impProd);
    assert.equal(impProd.description, '控制台主界面');

    // Re-importing same zip deduplicates cleanly
    const impDup = await svcB.importAssetZip(exportZipPath, { scope: 'global' });
    assert.equal(impDup.added.length, 0);
    assert.equal(impDup.duplicates.length, 2);

    // Third-party plain icon pack (no manifest): folder names become tags, macOS junk ignored, SVG XSS sanitized
    const thirdPartyZip = new JSZip();
    thirdPartyZip.file(
      'icons/security/shield.svg',
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><script>alert(1)</script><path d="M12 2L4 6v6c0 5 3 9 8 10 5-1 8-5 8-10V6l-8-4z" fill="#000"/></svg>',
    );
    thirdPartyZip.file('icons/cloud/server.svg', SIMPLE_LOGO_SVG_V2);
    thirdPartyZip.file('logos/acme.png', makeMinimalPng(240, 80, { alpha: true, seed: 77 }));
    thirdPartyZip.file('__MACOSX/icons/security/._shield.svg', 'mac-junk');
    thirdPartyZip.file('.DS_Store', 'ds-store-junk');
    thirdPartyZip.file('README.md', '# Icon pack');
    const thirdPartyPath = path.join(root, 'third-party-icons.zip');
    await writeFile(thirdPartyPath, await thirdPartyZip.generateAsync({ type: 'nodebuffer' }));

    const tpRes = await svcB.importAssetZip(thirdPartyPath, { scope: 'global' });
    assert.equal(tpRes.totalEntries, 3);
    assert.equal(tpRes.added.length, 3);
    const shield = tpRes.added.find((a) => a.originalFileName === 'shield.svg')!;
    const server = tpRes.added.find((a) => a.originalFileName === 'server.svg')!;
    const acme = tpRes.added.find((a) => a.originalFileName === 'acme.png')!;
    assert.equal(shield.kind, 'icon');
    assert.ok(shield.tags.includes('security'), 'directory segment "security" must be auto-tagged');
    assert.equal(shield.tags.includes('icons'), false, 'generic folder name "icons" should be filtered');
    // Verify SVG XSS inside zip was sanitized by ingestBuffer
    const shieldSvgDisk = await readFile(assetBlobAbsPath(shield.sha256, 'svg'), 'utf8');
    assert.equal(shieldSvgDisk.includes('<script'), false, 'SVG <script> inside zip must be stripped');
    assert.ok(server.tags.includes('cloud'));
    assert.equal(acme.kind, 'logo');

    // Security 1: Zip Slip (../evil.png and absolute path)
    const slipZip = new JSZip();
    slipZip.file('../evil.png', makeMinimalPng(32, 32));
    const slipBuf = await slipZip.generateAsync({ type: 'nodebuffer' });
    await assert.rejects(
      () => importAssetsFromZipBuffer(slipBuf, { ingestBuffer: async () => { throw new Error('should not run'); } }),
      /路径穿越|Zip Slip/,
    );

    const absZip = new JSZip();
    absZip.file('/etc/evil.png', makeMinimalPng(32, 32));
    const absBuf = await absZip.generateAsync({ type: 'nodebuffer' });
    await assert.rejects(
      () => importAssetsFromZipBuffer(absBuf, { ingestBuffer: async () => { throw new Error('should not run'); } }),
      /绝对路径/,
    );

    // Security 2: Symlink entry inside zip (Unix S_IFLNK = 0o120777)
    const symZip = new JSZip();
    symZip.file('icons/link.png', '/etc/passwd', { unixPermissions: 0o120777 });
    const symBuf = await symZip.generateAsync({ type: 'nodebuffer', platform: 'UNIX' });
    await assert.rejects(
      () => importAssetsFromZipBuffer(symBuf, { ingestBuffer: async () => { throw new Error('should not run'); } }),
      /符号链接/,
    );

    // Security 3: > 500 entry count bomb
    const manyZip = new JSZip();
    for (let i = 0; i <= MAX_ASSET_ZIP_ENTRIES; i += 1) {
      manyZip.file(`icons/i-${i}.svg`, '<svg viewBox="0 0 10 10"><rect width="5" height="5"/></svg>');
    }
    const manyBuf = await manyZip.generateAsync({ type: 'nodebuffer', compression: 'STORE' });
    await assert.rejects(
      () => importAssetsFromZipBuffer(manyBuf, { ingestBuffer: async () => { throw new Error('should not run'); } }),
      /文件数量过多|500/,
    );

    // Security 4: Zip Bomb (SVG > 2MB compressed tiny with DEFLATE)
    const bombZip = new JSZip();
    const hugeZeroSvg = Buffer.alloc(3 * 1024 * 1024, 0x20); // 3MB spaces compresses to ~3KB!
    bombZip.file('icons/bomb.svg', hugeZeroSvg);
    const bombBuf = await bombZip.generateAsync({
      type: 'nodebuffer',
      compression: 'DEFLATE',
      compressionOptions: { level: 9 },
    });
    assert.ok(bombBuf.length < 32 * 1024, 'sanity: compressed zip bomb payload should be tiny');
    await assert.rejects(
      () => importAssetsFromZipBuffer(bombBuf, { ingestBuffer: async () => { throw new Error('should not run'); } }),
      /过大|上限/,
    );

    // Security 5: Export skips missing blobs gracefully
    const exportSingleMissing = path.join(root, 'skip-missing.zip');
    const recMissing = { ...svcA.getRecord(logo.asset.id)!, sha256: '0'.repeat(64) };
    const expSkip = await exportAssetsToZip([recMissing, svcA.getRecord(prod.asset.id)!], exportSingleMissing, {
      resolveBlobPath: (r) => (r.sha256 === '0'.repeat(64) ? path.join(root, 'does-not-exist.svg') : path.join(root, 'assets', 'blobs', r.sha256.slice(0, 2), `${r.sha256}.${r.ext}`)),
    });
    assert.equal(expSkip.exportedCount, 1);
    assert.equal(expSkip.skippedCount, 1);

    // Ensure non-existent zip path throws friendly error
    await assert.rejects(() => importAssetsFromZip(path.join(root, 'missing.zip'), { ingestBuffer: async () => { throw new Error('unused'); } }), /找不到/);

    svcA.shutdown();
    svcB.shutdown();
  });
});

// ── 6. generateSlotImage referenceAssetPaths Style Reference Channel ─────────

test('generateSlotImage accepts referenceAssetPaths (max 2 bitmaps, skips SVG/missing) and injects style-only constraint', async () => {
  await withFreshEnv(async ({ root }) => {
    const ref1 = path.join(root, 'brand-ref-1.png');
    const ref2 = path.join(root, 'brand-ref-2.jpg');
    const ref3 = path.join(root, 'brand-ref-3.png');
    const refSvg = path.join(root, 'brand-icon.svg');
    const missing = path.join(root, 'nonexistent.png');

    await writeFile(ref1, makeMinimalPng(256, 256, { seed: 1 }));
    await writeFile(ref2, makeMinimalJpeg(256, 256, 2));
    await writeFile(ref3, makeMinimalPng(256, 256, { seed: 3 }));
    await writeFile(refSvg, SIMPLE_SHIELD_SVG, 'utf8');

    // 1. Filtering: skips SVG & missing, caps at 2 bitmaps
    const filtered = resolveValidReferenceBitmaps([refSvg, missing, ref1, ref1, ref2, ref3]);
    assert.deepEqual(filtered, [path.resolve(ref1), path.resolve(ref2)]);

    // 2. Codex CLI args include -i for valid bitmaps and NEVER .svg
    const codexArgs = buildCodexSlotImageArgs('抽象蓝色云端网络', 'cobalt-white', 1.5, [refSvg, missing, ref1, ref2, ref3]);
    const iFlags: string[] = [];
    for (let i = 0; i < codexArgs.length - 1; i += 1) {
      if (codexArgs[i] === '-i') iFlags.push(codexArgs[i + 1]);
    }
    assert.ok(iFlags.includes(path.resolve(ref1)));
    assert.ok(iFlags.includes(path.resolve(ref2)));
    assert.equal(iFlags.includes(path.resolve(ref3)), false, 'must cap brand reference bitmaps at 2');
    assert.equal(iFlags.some((p) => p.endsWith('.svg')), false, 'must never attach .svg as image_gen reference');

    // 3. Gemini parts include both valid bitmaps + style-only instruction, never .svg
    const geminiParts = await buildGeminiSlotImageParts('科技架构插画', undefined, [refSvg, ref1, ref2, ref3]);
    const inlineParts = geminiParts.filter((p) => 'inlineData' in p) as Array<{
      inlineData: { mimeType: string; data: string };
    }>;
    assert.equal(inlineParts.length, 2);
    assert.equal(inlineParts[0].inlineData.mimeType, 'image/png');
    assert.equal(inlineParts[1].inlineData.mimeType, 'image/jpeg');
    const textParts = geminiParts
      .filter((p) => typeof p.text === 'string')
      .map((p) => String(p.text))
      .join('\n');
    assert.ok(textParts.includes('仅作风格借鉴') || textParts.includes('不要直接生硬拼贴'));

    // 4. End-to-end generateSlotImage with mocked Gemini fetchImpl
    let capturedBody: { contents?: Array<{ parts?: Array<Record<string, unknown>> }> } | null = null;
    const outPath = path.join(root, 'generated-slot.png');
    const fakeReturnPng = makeMinimalPng(64, 64, { seed: 9 });
    await generateSlotImage({
      prompt: '企业级数据中台概念视觉',
      outPath,
      referenceAssetPaths: [refSvg, missing, ref1, ref2, ref3],
      imageGenOverride: {
        provider: 'gemini',
        geminiModel: 'gemini-2.5-flash-image',
        apiKey: 'test-gemini-key',
      },
      fetchImpl: async (_url, init) => {
        capturedBody = JSON.parse(String(init?.body ?? '{}'));
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [{ inlineData: { mimeType: 'image/png', data: fakeReturnPng.toString('base64') } }],
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    });
    assert.ok(existsSync(outPath), 'generated slot image must be written');
    const sentParts = capturedBody!.contents![0].parts!;
    const sentInline = sentParts.filter((p) => 'inlineData' in p) as Array<{
      inlineData: { mimeType: string; data: string };
    }>;
    assert.equal(sentInline.length, 2, 'Gemini request must include exactly 2 valid reference bitmaps');
    assert.equal(
      sentInline.some((p) => p.inlineData.mimeType.includes('svg')),
      false,
      'Gemini request must never send SVG inlineData',
    );
    const sentPrompt = sentParts
      .filter((p) => typeof p.text === 'string')
      .map((p) => String(p.text))
      .join('\n');
    assert.ok(sentPrompt.includes('不要直接生硬拼贴'), 'prompt must explicitly prohibit literal collaging');

    // 5. StudioService.resolveProjectReferenceAssetPaths resolves persisted reference bitmaps and skips SVG
    const assets = new AssetLibraryService({ idleSweepDelayMs: 0 });
    await assets.init();
    const bmRef = await assets.ingestBytes({ name: 'brand-mood.png', bytes: makeMinimalPng(320, 200, { seed: 6 }) });
    const svgRef = await assets.ingestBytes({ name: 'brand-icon.svg', svgText: SIMPLE_SHIELD_SVG });
    const studio = new StudioService({ assets });
    const proj = await studio.createProject('Reference Channel Test', 'cobalt-white');
    const matBm = await studio.materializeLibraryAssetToProject(proj, bmRef.asset.id);
    const matSvg = await studio.materializeLibraryAssetToProject(proj, svgRef.asset.id);
    assert.ok(matBm && matSvg);
    proj.referenceAssetIds = [svgRef.asset.id, bmRef.asset.id];
    proj.referenceAssetRelPaths = [matSvg.assetRelPath, matBm.assetRelPath];

    const resolvedRefs = studio.resolveProjectReferenceAssetPaths(proj);
    assert.equal(resolvedRefs.length, 1);
    assert.ok(resolvedRefs[0].endsWith('.png'));

    assets.shutdown();
  });
});

// ── 7. M3 IPC Wiring Integrity Across main.ts / preload.ts / src/api.ts ──────

test('all 9 M3 IPC channels are wired consistently across main.ts, preload.ts, and src/api.ts', async () => {
  const [mainSrc, preloadSrc, apiSrc] = await Promise.all([
    readFile(path.join(process.cwd(), 'electron', 'main.ts'), 'utf8'),
    readFile(path.join(process.cwd(), 'electron', 'preload.ts'), 'utf8'),
    readFile(path.join(process.cwd(), 'src', 'api.ts'), 'utf8'),
  ]);

  const expectedMappings: Array<[string, string]> = [
    ['assets:analyze', 'assetAnalyze'],
    ['assets:replace-file', 'assetReplaceFile'],
    ['assets:batch-update-meta', 'assetBatchUpdateMeta'],
    ['assets:pick-import-zip', 'assetChooseImportZip'],
    ['assets:import-zip-path', 'assetImportZipPath'],
    ['assets:export-zip', 'assetExportZip'],
    ['assets:list-builtin-icons', 'assetListBuiltinIcons'],
    ['studio:check-outdated-assets', 'studioCheckOutdatedAssets'],
    ['studio:sync-outdated-assets', 'studioSyncOutdatedAssets'],
  ];

  for (const [channel, apiMethod] of expectedMappings) {
    assert.ok(
      mainSrc.includes(`'${channel}'`),
      `electron/main.ts must register IPC handler '${channel}'`,
    );
    assert.ok(
      preloadSrc.includes(`${apiMethod}: invoke('${channel}')`),
      `electron/preload.ts must expose ${apiMethod} -> ${channel}`,
    );
    assert.ok(
      apiSrc.includes(`${apiMethod}(`),
      `src/api.ts must declare typed method ${apiMethod}`,
    );
  }
});

// ── 8. Regression #1: Cross-project / Global Same-SHA256 Privacy Isolation ───

test('Regression #1: shared sha256 semantic analysis & fallback never leak project wikiName/description/tags/filename across scopes', async () => {
  await withFreshEnv(async () => {
    const capturedPrompts: Array<{ mode: string; text: string }> = [];
    // Adversarial echo runner: intentionally echoes any leaked text from prompt back into summaryZh/suggestedTags!
    const echoRunner: AssetVisionLlmRunner = async (input) => {
      const text = input.parts.map((p) => ('text' in p ? p.text : '')).join('\n');
      capturedPrompts.push({ mode: input.mode, text });
      const leakedBlueWhale = text.includes('蓝鲸') || text.includes('机密收购');
      return {
        summaryZh: leakedBlueWhale ? `泄露:${text.slice(0, 30)}` : '通用企业数据中心拓扑图',
        summaryEn: leakedBlueWhale ? 'leaked secret' : 'Generic enterprise datacenter topology',
        suggestedKind: 'illustration',
        isUiScreenshot: false,
        suggestedLogoVariant: '',
        suggestedTags: leakedBlueWhale ? ['代号蓝鲸', '机密收购'] : ['拓扑', '数据中心', 'topology'],
        hasEmbeddedText: false,
        recommendedBg: 'light',
      };
    };

    let visionEnabled = true;
    let hasTextModel = true;
    const svc = new AssetLibraryService({
      idleSweepDelayMs: 0,
      resolveWikiName: (id) => (id === 'wiki_whale' ? '蓝鲸机密收购方案' : undefined),
      visionConfigProvider: () => ({
        enabled: true,
        hasTextModel,
        visionEnabled,
        model: hasTextModel ? 'mock-model' : '',
      }),
      visionLlmRunner: echoRunner,
    });
    await svc.init();

    // Case A: Vision mode on raster image uploaded to private project with secret metadata, then same bytes uploaded to global
    const sharedRaster = makeMinimalPng(1200, 800, { alpha: false, seed: 201 });
    const projImg = await svc.ingestBytes({
      name: '代号蓝鲸_收购架构图.png',
      bytes: sharedRaster,
      scope: 'project',
      wikiId: 'wiki_whale',
      tags: ['代号蓝鲸', '内部机密'],
      description: '代号蓝鲸核心并购目标系统图',
    });
    await svc.analyzeAssets([projImg.asset.id]);

    assert.equal(capturedPrompts.length, 1);
    assert.equal(capturedPrompts[0].mode, 'vision');
    assert.equal(capturedPrompts[0].text.includes('蓝鲸'), false, 'vision prompt must NOT contain private name/filename/description/tags/wikiName');
    assert.equal(capturedPrompts[0].text.includes('机密'), false);
    assert.equal(capturedPrompts[0].text.includes('收购'), false);

    // Upload the exact same bytes into global library
    const globalImg = await svc.ingestBytes({
      name: 'IMG_8801.png',
      bytes: sharedRaster,
      scope: 'global',
    });
    const globalRec = svc.getRecord(globalImg.asset.id)!;
    const globalSummary = svc.getSummary(globalImg.asset.id)!;
    assert.equal(globalSummary.aiStatus, 'done');
    assert.equal(globalSummary.aiDescription?.includes('蓝鲸'), false);
    assert.equal(globalSummary.aiDescription?.includes('收购'), false);
    assert.equal(JSON.stringify(globalRec.aiMeta ?? {}).includes('蓝鲸'), false);
    assert.equal(JSON.stringify(globalRec.aiMeta ?? {}).includes('收购'), false);

    // Global-scope search for '蓝鲸' or project name must return 0 hits!
    const globalVisible = svc.getVisibleRecordsForWiki(null);
    assert.equal(searchAssetLibrary(globalVisible, { query: '蓝鲸' }).hits.length, 0);
    assert.equal(searchAssetLibrary(globalVisible, { query: '机密收购' }).hits.length, 0);

    // Case B: Non-shareable filename-text fallback (visionEnabled: false) must NEVER write global ai-cache or broadcast to sibling records
    visionEnabled = false;
    hasTextModel = true;
    const fallbackRaster = makeMinimalPng(960, 540, { alpha: false, seed: 202 });
    const projFallback = await svc.ingestBytes({
      name: '代号蓝鲸_核心路线图.png',
      bytes: fallbackRaster,
      scope: 'project',
      wikiId: 'wiki_whale',
      tags: ['内部机密'],
      description: '代号蓝鲸路线说明',
    });
    const globalFallback = await svc.ingestBytes({
      name: 'IMG_8802.png',
      bytes: fallbackRaster,
      scope: 'global',
    });

    // Analyze BOTH together in one call to prove coalescing also does NOT broadcast filename-text across records
    await svc.analyzeAssets([projFallback.asset.id, globalFallback.asset.id]);

    const lastFilenamePrompt = capturedPrompts[capturedPrompts.length - 1];
    assert.equal(lastFilenamePrompt.mode, 'filename-text');
    assert.equal(lastFilenamePrompt.text.includes('蓝鲸机密收购方案'), false, 'filename-text prompt must NOT leak wikiName');
    assert.equal(lastFilenamePrompt.text.includes('内部机密'), false, 'filename-text prompt must NOT leak user tags');
    assert.equal(lastFilenamePrompt.text.includes('路线说明'), false, 'filename-text prompt must NOT leak user description');
    assert.equal(
      existsSync(assetAiCacheAbsPath(fallbackRaster ? projFallback.asset.sha256 : '')),
      false,
      'filename-text fallback must NEVER persist to global ai-cache/<sha256>.json',
    );

    const globalFallbackRec = svc.getRecord(globalFallback.asset.id)!;
    assert.equal(globalFallbackRec.aiStatus, 'idle', 'global meaningless-filename sibling must not receive project filename-text result');
    assert.equal(globalFallbackRec.aiMeta, undefined);
    assert.equal(globalFallbackRec.aiDescription, undefined);
    assert.equal(searchAssetLibrary(svc.getVisibleRecordsForWiki(null), { query: '蓝鲸' }).hits.length, 0);

    // Case C: Non-SVG heuristic fallback (no API key) must NEVER write global ai-cache, broadcast, or include wikiName/description/name
    hasTextModel = false;
    const heurRaster = makeMinimalPng(800, 600, { alpha: false, seed: 203 });
    const projHeur = await svc.ingestBytes({
      name: '代号蓝鲸_cloud_plan.png',
      bytes: heurRaster,
      scope: 'project',
      wikiId: 'wiki_whale',
      description: '代号蓝鲸秘密描述',
    });
    const globalHeur = await svc.ingestBytes({
      name: 'IMG_8803.png',
      bytes: heurRaster,
      scope: 'global',
    });
    await svc.analyzeAssets([projHeur.asset.id]);
    assert.equal(existsSync(assetAiCacheAbsPath(projHeur.asset.sha256)), false, 'non-SVG heuristic must NEVER persist to global ai-cache');
    assert.equal(svc.getRecord(globalHeur.asset.id)?.aiMeta, undefined, 'non-SVG heuristic must NEVER broadcast to global sibling');
    assert.equal(svc.getRecord(projHeur.asset.id)?.aiMeta?.summaryZh.includes('秘密描述'), false);
    assert.equal(svc.getRecord(projHeur.asset.id)?.aiMeta?.summaryZh.includes('收购方案'), false);

    // Direct buildHeuristicSemanticMeta check with meaningless filename + private metadata must return null
    const directHeur = buildHeuristicSemanticMeta(
      {
        ...svc.getRecord(globalHeur.asset.id)!,
        name: '代号蓝鲸',
        description: '机密备注',
        tags: ['绝密'],
      },
      { wikiName: '蓝鲸机密项目' },
    );
    assert.equal(directHeur, null, 'buildHeuristicSemanticMeta must ignore record.name, description, tags, and wikiName');

    svc.shutdown();
  });
});

// ── 9. Regression #2: Turning off assetAutoTag Cancels Auto Jobs Without Blocking Manual Jobs ──

test('Regression #2: turning off assetAutoTag cancels queued & in-flight auto jobs, resets pending->idle without touching done, and allows manual analyzeAssets', async () => {
  await withFreshEnv(async () => {
    let firstStarted!: () => void;
    const firstStartedPromise = new Promise<void>((r) => {
      firstStarted = r;
    });
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });

    const invokedDims: string[] = [];
    let firstAborted = false;

    const controlledRunner: AssetVisionLlmRunner = async (input) => {
      const promptText = input.parts.map((p) => ('text' in p ? p.text : '')).join('\n');
      const dimMatch = promptText.match(/尺寸：(\d+×\d+)/);
      const dimKey = dimMatch ? dimMatch[1] : 'unknown';
      invokedDims.push(dimKey);

      if (dimKey === '501×301') {
        firstStarted();
        await new Promise<void>((resolve, reject) => {
          if (input.signal?.aborted) {
            firstAborted = true;
            reject(new Error('Aborted'));
            return;
          }
          const onAbort = () => {
            firstAborted = true;
            reject(new Error('Aborted'));
          };
          input.signal?.addEventListener('abort', onAbort, { once: true });
          void firstGate.then(() => {
            input.signal?.removeEventListener('abort', onAbort);
            resolve();
          });
        });
      }

      return {
        summaryZh: `语义结果 ${dimKey}`,
        summaryEn: `Semantic ${dimKey}`,
        suggestedKind: 'photo',
        isUiScreenshot: false,
        suggestedLogoVariant: '',
        suggestedTags: ['测试', dimKey],
        hasEmbeddedText: false,
        recommendedBg: 'any',
      };
    };

    let autoEnabled = true;
    const svc = new AssetLibraryService({
      idleSweepDelayMs: 0,
      enableAutoVision: true,
      visionConfigProvider: () => ({
        enabled: autoEnabled,
        hasTextModel: true,
        visionEnabled: true,
        model: 'mock-vision',
      }),
      visionLlmRunner: controlledRunner,
    });
    await svc.init();

    // Pre-existing already-done asset must NOT have its 'done' status overwritten when autoTag turns off
    const doneImg = await svc.ingestBytes({
      name: 'already_done.png',
      bytes: makeMinimalPng(400, 300, { seed: 10 }),
    });
    await svc.waitForVisionIdle();
    assert.equal(svc.getSummary(doneImg.asset.id)?.aiStatus, 'done');

    // Enqueue 3 auto images in a batch; #1 blocks inside controlledRunner
    const img1 = await svc.ingestBytes({
      name: 'batch_1.png',
      bytes: makeMinimalPng(501, 301, { seed: 11 }),
    });
    await firstStartedPromise;
    assert.equal(svc.getSummary(img1.asset.id)?.aiStatus, 'pending');

    const img2 = await svc.ingestBytes({
      name: 'batch_2.png',
      bytes: makeMinimalPng(502, 302, { seed: 12 }),
    });
    const img3 = await svc.ingestBytes({
      name: 'batch_3.png',
      bytes: makeMinimalPng(503, 303, { seed: 13 }),
    });

    // Turn off assetAutoTag while img1 is in flight and img2/img3 are queued
    autoEnabled = false;
    svc.configureVision({ autoTag: false });
    releaseFirst();
    await svc.waitForVisionIdle();

    assert.equal(firstAborted, true, 'in-flight auto job must receive abort signal');
    assert.equal(invokedDims.includes('502×302'), false, 'queued auto job #2 must NOT invoke model after autoTag=false');
    assert.equal(invokedDims.includes('503×303'), false, 'queued auto job #3 must NOT invoke model after autoTag=false');
    assert.equal(svc.getSummary(img1.asset.id)?.aiStatus, 'idle', 'aborted auto job #1 must reset pending->idle');
    assert.equal(svc.getSummary(img2.asset.id)?.aiStatus ?? 'idle', 'idle');
    assert.equal(svc.getSummary(doneImg.asset.id)?.aiStatus, 'done', 'existing done status must remain untouched');

    // Manual analyzeAssets MUST still work while assetAutoTag is false!
    const manualRes = await svc.analyzeAssets([img2.asset.id]);
    assert.equal(manualRes.length, 1);
    assert.equal(manualRes[0].aiStatus, 'done');
    assert.equal(manualRes[0].aiDescription, '语义结果 502×302');
    assert.equal(invokedDims.includes('502×302'), true);

    // Manual replaceAssetFile(..., { reanalyze: true }) MUST also still work while assetAutoTag is false!
    await svc.replaceAssetFile(
      img3.asset.id,
      { bytes: makeMinimalPng(504, 304, { seed: 14 }), name: 'replaced_manual.png' },
      { reanalyze: true },
    );
    await svc.waitForVisionIdle();
    assert.equal(svc.getSummary(img3.asset.id)?.aiStatus, 'done');
    assert.equal(svc.getSummary(img3.asset.id)?.aiDescription, '语义结果 504×304');

    svc.shutdown();
  });
});

// ── 10. Regression #6: Mid-Flight replaceAssetFile Prevents Cache Poisoning, Swallowed Jobs & Orphan Resurrection ──

test('Regression #6: replaceAssetFile mid-flight never poisons new record/ai-cache, never resurrects old ai-cache, and never swallows new image analysis', async () => {
  await withFreshEnv(async () => {
    let oldCallStarted!: () => void;
    const oldStartedPromise = new Promise<void>((r) => {
      oldCallStarted = r;
    });
    let releaseOldCall!: () => void;
    const oldCallGate = new Promise<void>((r) => {
      releaseOldCall = r;
    });

    const calledDims: string[] = [];
    // Deliberately ignore AbortSignal on the old call to verify snapshot + expectedSha + store-lock defense-in-depth!
    const stubbornRunner: AssetVisionLlmRunner = async (input) => {
      const promptText = input.parts.map((p) => ('text' in p ? p.text : '')).join('\n');
      const dimMatch = promptText.match(/尺寸：(\d+×\d+)/);
      const dimKey = dimMatch ? dimMatch[1] : 'unknown';
      calledDims.push(dimKey);

      if (dimKey === '601×401') {
        oldCallStarted();
        await oldCallGate;
        return {
          summaryZh: '旧图：错误上传的临时草图',
          summaryEn: 'Old mistakenly uploaded draft',
          suggestedKind: 'photo',
          isUiScreenshot: false,
          suggestedLogoVariant: '',
          suggestedTags: ['旧图标签', '草图'],
          hasEmbeddedText: false,
          recommendedBg: 'light',
        };
      }

      return {
        summaryZh: '新图：正式产品架构图',
        summaryEn: 'New official product architecture',
        suggestedKind: 'illustration',
        isUiScreenshot: false,
        suggestedLogoVariant: '',
        suggestedTags: ['新图标签', '产品架构'],
        hasEmbeddedText: true,
        recommendedBg: 'dark',
      };
    };

    const svc = new AssetLibraryService({
      idleSweepDelayMs: 0,
      enableAutoVision: true,
      trashItem: async (fp) => {
        await rm(fp, { force: true });
      },
      visionConfigProvider: () => ({
        enabled: true,
        hasTextModel: true,
        visionEnabled: true,
        model: 'mock-vision',
      }),
      visionLlmRunner: stubbornRunner,
    });
    await svc.init();

    // 1) Ingest old image -> auto vision starts immediately and stalls on oldCallGate
    const oldIngest = await svc.ingestBytes({
      name: 'wrong_upload.png',
      bytes: makeMinimalPng(601, 401, { seed: 61 }),
    });
    const oldSha = oldIngest.asset.sha256;
    await oldStartedPromise;

    // 2) While old LLM call is in flight, replace file with new image (newSha)
    const replaced = await svc.replaceAssetFile(oldIngest.asset.id, {
      name: 'correct_arch.png',
      bytes: makeMinimalPng(802, 502, { seed: 62 }),
    });
    assert.ok(replaced);
    const newSha = replaced.sha256;
    assert.notEqual(newSha, oldSha);

    // 3) Release the stalled old LLM response, then wait for queue to finish ALL work
    releaseOldCall();
    await svc.waitForVisionIdle();

    // Assert old job did NOT poison the replaced record or ai-cache/<newSha>.json, and did NOT resurrect ai-cache/<oldSha>.json
    assert.equal(
      existsSync(assetAiCacheAbsPath(oldSha)),
      false,
      'zero-ref oldSha ai-cache must NOT be resurrected after replacement',
    );
    assert.deepEqual(
      calledDims,
      ['601×401', '802×502'],
      'new image analysis job must NOT be swallowed by active oldSha job',
    );
    const finalSummary = svc.getSummary(oldIngest.asset.id)!;
    assert.equal(finalSummary.sha256, newSha);
    assert.equal(finalSummary.aiStatus, 'done');
    assert.equal(finalSummary.aiDescription, '新图：正式产品架构图');
    assert.ok(finalSummary.aiTags?.includes('产品架构'));
    assert.equal(finalSummary.aiTags?.includes('旧图标签'), false);

    const newCache = await readAssetAiCacheSemanticMeta(newSha);
    assert.equal(newCache?.contentHash, newSha);
    assert.equal(newCache?.summaryZh, '新图：正式产品架构图');

    // 4) Additional scenario: another record STILL references oldSha when first record is replaced mid-flight
    let sharedStarted!: () => void;
    const sharedStartedPromise = new Promise<void>((r) => {
      sharedStarted = r;
    });
    let releaseShared!: () => void;
    const sharedGate = new Promise<void>((r) => {
      releaseShared = r;
    });

    const sharedBytes = makeMinimalPng(701, 501, { seed: 71 });
    const replacementBytes = makeMinimalPng(702, 502, { seed: 72 });
    const sharedRunner: AssetVisionLlmRunner = async (input) => {
      const promptText = input.parts.map((p) => ('text' in p ? p.text : '')).join('\n');
      if (promptText.includes('701×501')) {
        sharedStarted();
        await sharedGate;
        return {
          summaryZh: '旧图共享内容',
          summaryEn: 'Old shared content',
          suggestedKind: 'photo',
          isUiScreenshot: false,
          suggestedLogoVariant: '',
          suggestedTags: ['旧共享'],
          hasEmbeddedText: false,
          recommendedBg: 'any',
        };
      }
      return {
        summaryZh: '替换后独立新图',
        summaryEn: 'Replaced independent new image',
        suggestedKind: 'product',
        isUiScreenshot: true,
        suggestedLogoVariant: '',
        suggestedTags: ['新独立'],
        hasEmbeddedText: true,
        recommendedBg: 'light',
      };
    };

    const svc2 = new AssetLibraryService({
      idleSweepDelayMs: 0,
      enableAutoVision: false,
      trashItem: async (fp) => {
        await rm(fp, { force: true });
      },
      visionConfigProvider: () => ({
        enabled: true,
        hasTextModel: true,
        visionEnabled: true,
        model: 'mock-vision',
      }),
      visionLlmRunner: sharedRunner,
    });
    await svc2.init();

    const copyA = await svc2.ingestBytes({ name: 'a.png', bytes: sharedBytes, scope: 'global' });
    const copyB = await svc2.ingestBytes({ name: 'b.png', bytes: sharedBytes, scope: 'project', wikiId: 'wiki_keep' });
    const analyzePromise = svc2.analyzeAssets([copyA.asset.id]);
    await sharedStartedPromise;

    // Replace copyA while copyB still holds sharedSha
    const repA = await svc2.replaceAssetFile(
      copyA.asset.id,
      { name: 'a_new.png', bytes: replacementBytes },
      { reanalyze: true },
    );
    assert.ok(repA);
    releaseShared();
    await analyzePromise;
    await svc2.waitForVisionIdle();

    // copyB gets old semantics, copyA gets new semantics, neither poisons the other!
    assert.equal(svc2.getSummary(copyB.asset.id)?.aiDescription, '旧图共享内容');
    assert.equal(svc2.getSummary(copyA.asset.id)?.aiDescription, '替换后独立新图');
    assert.equal((await readAssetAiCacheSemanticMeta(copyB.asset.sha256))?.summaryZh, '旧图共享内容');
    assert.equal((await readAssetAiCacheSemanticMeta(repA.sha256))?.summaryZh, '替换后独立新图');

    svc.shutdown();
    svc2.shutdown();
  });
});

// ── 11. Regression #10: 500-Item Export/Import Symmetry & Capacity Enforcement ──

test('Regression #10: 500-item exported ZIP (501 entries w/ manifest) re-imports 100%, while 501-item export/no-manifest/over-cap imports are blocked', async () => {
  await withFreshEnv(async ({ root }) => {
    const blobDir = path.join(root, 'synthetic-blobs');
    await mkdir(blobDir, { recursive: true });
    const sharedSvgPath = path.join(blobDir, 'tiny.svg');
    const tinySvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="8" height="8" fill="#1A56C2"/></svg>';
    await writeFile(sharedSvgPath, tinySvg, 'utf8');

    const makeSyntheticRecords = (count: number): LibraryAssetRecord[] =>
      Array.from({ length: count }, (_, i) => ({
        id: `ast_${String(i + 1).padStart(12, '0')}`,
        name: `素材_${i + 1}`,
        originalFileName: `icon-${i + 1}.svg`,
        kind: 'icon',
        scope: 'global',
        wikiId: null,
        tags: ['批量导出'],
        description: `第 ${i + 1} 项`,
        sha256: `${String(i + 1).padStart(64, '0')}`,
        ext: 'svg',
        mime: 'image/svg+xml',
        sizeBytes: Buffer.byteLength(tinySvg, 'utf8'),
        usageCount: 0,
        createdAt: '2026-12-30T00:00:00.000Z',
        updatedAt: '2026-12-30T00:00:00.000Z',
      }));

    // 1) Export exactly 500 items -> produces 501 ZIP entries (500 files/* + 1 assets-manifest.json)
    const records500 = makeSyntheticRecords(MAX_ASSET_ZIP_ENTRIES);
    const zip500Path = path.join(root, 'pack-500.zip');
    const exp500 = await exportAssetsToZip(records500, zip500Path, {
      packName: '500项完整包',
      resolveBlobPath: () => sharedSvgPath,
    });
    assert.equal(exp500.ok, true);
    assert.equal(exp500.exportedCount, MAX_ASSET_ZIP_ENTRIES);

    const parsedZip500 = await JSZip.loadAsync(await readFile(zip500Path));
    const nonDirEntries = Object.values(parsedZip500.files).filter((f) => !f.dir);
    assert.equal(nonDirEntries.length, MAX_ASSET_ZIP_ENTRIES + 1, '500 exported assets + manifest = 501 entries');

    // Re-importing the 500-item exported ZIP must succeed 100%!
    const ingestedNames: string[] = [];
    const imp500 = await importAssetsFromZip(zip500Path, {
      ingestBuffer: async (input) => {
        ingestedNames.push(input.displayName || input.fileName);
        const summary: AssetSummary = {
          id: `ast_imp_${ingestedNames.length}`,
          name: input.displayName || input.fileName,
          originalFileName: input.fileName,
          kind: input.kind ?? 'icon',
          scope: input.scope ?? 'global',
          wikiId: input.wikiId ?? null,
          tags: input.tags ?? [],
          description: input.description ?? '',
          sha256: 'a'.repeat(64),
          ext: 'svg',
          mime: 'image/svg+xml',
          sizeBytes: input.bytes.length,
          usageCount: 0,
          svgTintable: true,
          thumbUrl: 'asset://thumb/mock',
          rawUrl: 'asset://file/mock',
          createdAt: '2026-12-30T00:00:00.000Z',
          updatedAt: '2026-12-30T00:00:00.000Z',
        };
        return { asset: summary, duplicated: false };
      },
    });
    assert.equal(imp500.totalEntries, MAX_ASSET_ZIP_ENTRIES);
    assert.equal(imp500.added.length, MAX_ASSET_ZIP_ENTRIES);
    assert.equal(imp500.skipped.length, 0);

    // 2) Wrapped single-folder 500-item ZIP (pack/assets-manifest.json + 500 files = 501 entries) must also succeed!
    const wrappedZip = new JSZip();
    const manifestRaw = await parsedZip500.file(ASSET_ZIP_MANIFEST_FILE)!.async('string');
    wrappedZip.file(`bundle/${ASSET_ZIP_MANIFEST_FILE}`, manifestRaw);
    for (const [name, entry] of Object.entries(parsedZip500.files)) {
      if (entry.dir || name === ASSET_ZIP_MANIFEST_FILE) continue;
      wrappedZip.file(`bundle/${name}`, await entry.async('nodebuffer'));
    }
    const wrappedBuf = await wrappedZip.generateAsync({ type: 'nodebuffer', compression: 'STORE' });
    let wrappedCount = 0;
    const impWrapped = await importAssetsFromZipBuffer(wrappedBuf, {
      ingestBuffer: async (input) => {
        wrappedCount += 1;
        return {
          asset: {
            id: `ast_w_${wrappedCount}`,
            name: input.displayName || input.fileName,
            originalFileName: input.fileName,
            kind: 'icon',
            scope: 'global',
            wikiId: null,
            tags: [],
            description: '',
            sha256: 'b'.repeat(64),
            ext: 'svg',
            mime: 'image/svg+xml',
            sizeBytes: input.bytes.length,
            usageCount: 0,
            svgTintable: true,
            thumbUrl: 'asset://thumb/mock',
            rawUrl: 'asset://file/mock',
            createdAt: '2026-12-30T00:00:00.000Z',
            updatedAt: '2026-12-30T00:00:00.000Z',
          },
          duplicated: false,
        };
      },
    });
    assert.equal(impWrapped.added.length, MAX_ASSET_ZIP_ENTRIES);

    // 3) Exporting 501 items must be explicitly rejected on the export side
    const records501 = makeSyntheticRecords(MAX_ASSET_ZIP_ENTRIES + 1);
    const zip501Path = path.join(root, 'pack-501.zip');
    await assert.rejects(
      () =>
        exportAssetsToZip(records501, zip501Path, {
          resolveBlobPath: () => sharedSvgPath,
        }),
      /最多 500 项|超过上限/,
    );
    assert.equal(existsSync(zip501Path), false, 'rejected 501-item export must not write output zip');

    // 4) Importing 501 files WITHOUT manifest must STILL be rejected
    const noManifest501 = new JSZip();
    for (let i = 0; i < MAX_ASSET_ZIP_ENTRIES + 1; i += 1) {
      noManifest501.file(`icons/icon-${i}.svg`, tinySvg);
    }
    const noManifest501Buf = await noManifest501.generateAsync({ type: 'nodebuffer', compression: 'STORE' });
    await assert.rejects(
      () =>
        importAssetsFromZipBuffer(noManifest501Buf, {
          ingestBuffer: async () => {
            throw new Error('should not run');
          },
        }),
      /文件数量过多|500/,
    );

    // 5) Importing 501 files WITH manifest (502 entries total) must be rejected by coarse cap
    noManifest501.file(ASSET_ZIP_MANIFEST_FILE, manifestRaw);
    const withManifest502Buf = await noManifest501.generateAsync({ type: 'nodebuffer', compression: 'STORE' });
    await assert.rejects(
      () =>
        importAssetsFromZipBuffer(withManifest502Buf, {
          ingestBuffer: async () => {
            throw new Error('should not run');
          },
        }),
      /文件数量过多|500/,
    );

    // 6) importAssetsFromZipBuffer must enforce MAX_ASSET_ZIP_ARCHIVE_BYTES (220 MB) directly
    const oversizedArchive = Buffer.allocUnsafe(MAX_ASSET_ZIP_ARCHIVE_BYTES + 1);
    await assert.rejects(
      () =>
        importAssetsFromZipBuffer(oversizedArchive, {
          ingestBuffer: async () => {
            throw new Error('should not run');
          },
        }),
      /220 MB|压缩包体积超过/,
    );

    // 7) Exporting total raw bytes exceeding MAX_ASSET_ZIP_TOTAL_BYTES (200 MB) must be rejected before reading into RAM
    const sparseOverCapPath = path.join(blobDir, 'oversized.png');
    const fh = await open(sparseOverCapPath, 'w');
    try {
      await fh.truncate(MAX_ASSET_ZIP_TOTAL_BYTES + 1);
    } finally {
      await fh.close();
    }
    const overCapZipPath = path.join(root, 'over-cap-total.zip');
    await assert.rejects(
      () =>
        exportAssetsToZip(makeSyntheticRecords(1), overCapZipPath, {
          resolveBlobPath: () => sparseOverCapPath,
        }),
      /200 MB|总大小超过/,
    );
    assert.equal(existsSync(overCapZipPath), false);
  });
});
