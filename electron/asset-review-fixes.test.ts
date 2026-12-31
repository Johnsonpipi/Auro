import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import * as zlib from 'node:zlib';
import JSZip from 'jszip';
import { parseFragment, type DefaultTreeAdapterTypes } from 'parse5';
import { searchAssetLibrary } from './asset-search';
import { AssetLibraryService } from './asset-service';
import {
  ASSET_AI_CACHE_SCHEMA_VERSION,
  assetAiCacheAbsPath,
  assetManifestPath,
  assetRecordAiMetaAbsPath,
  invalidateAssetManifestCache,
  loadAssetManifest,
  readAssetAiCache,
  readAssetAiCacheSemanticMeta,
  readAssetAiCacheVisionSummary,
  readAssetRecordAiMeta,
  writeAssetAiCacheVisionSummary,
} from './asset-store';
import { analyzeAssetSemantics, AssetVisionQueue, type AssetVisionLlmRunner } from './asset-vision';
import { getXmlLocalName } from './ppt-styles';
import { clearRedactedHtmlCache, invalidateStudioAgentSession } from './studio-agent';
import {
  gcUnreferencedProjectAssets,
  inferAssetRoleHintFromPrompt,
  StudioService,
} from './studio-service';
import { compileShowcasePage } from './studio-showcase/compile';
import { buildShowcasePageForSlide, planShowcaseEdit } from './studio-showcase/edit';
import {
  parseShowcaseSection,
  showcaseDigest,
  showcaseEditKey,
  validateShowcaseComposition,
} from './studio-showcase/snapshot';
import type { ShowcaseSpec } from './studio-showcase/types';
import { ensureDeckScaffold, saveStudioProject, studioDeckDir, writeDeckHtmlFromProject } from './studio-store';
import type { StudioAssetRef, StudioProject, StudioSlide } from './types';

// ── Test Fixtures & Helpers ───────────────────────────────────────────────────

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let j = 0; j < 8; j += 1) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}

function makeMinimalPng(
  width: number,
  height: number,
  opts?: { alpha?: boolean; seed?: number; minBytes?: number },
): Buffer {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = opts?.alpha ? 6 : 2; // RGBA or RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const seed = opts?.seed ?? 1;
  const rawScanline = opts?.alpha
    ? Buffer.from([0, (seed * 37) & 0xff, (seed * 73) & 0xff, (seed * 113) & 0xff, 200])
    : Buffer.from([0, (seed * 37) & 0xff, (seed * 73) & 0xff, (seed * 113) & 0xff]);
  const idat = zlib.deflateSync(rawScanline);
  const chunks = [sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat)];
  if (opts?.minBytes && opts.minBytes > 128) {
    const padLen = opts.minBytes;
    const pad = Buffer.alloc(padLen, (seed + 0x41) & 0x7f);
    chunks.push(pngChunk('tEXt', Buffer.concat([Buffer.from('Comment\0', 'ascii'), pad])));
  }
  chunks.push(pngChunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(chunks);
}

async function makeMinimalPptxWithImage(outPath: string, imageBytes: Buffer): Promise<void> {
  const zip = new JSZip();
  zip.file(
    'ppt/presentation.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst>
</p:presentation>`,
  );
  zip.file(
    'ppt/_rels/presentation.xml.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
</Relationships>`,
  );
  zip.file(
    'ppt/slides/slide1.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree><p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>原演示文稿核心页</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld>
</p:sld>`,
  );
  zip.file(
    'ppt/slides/_rels/slide1.xml.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image1.png"/>
</Relationships>`,
  );
  zip.file('ppt/media/image1.png', imageBytes);
  const buf = await zip.generateAsync({ type: 'nodebuffer' });
  await writeFile(outPath, buf);
}

const ICON_SVG_V1 =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M12 2L4 5v6c0 5.5 3.4 10.6 8 12 4.6-1.4 8-6.5 8-12V5l-8-3z" fill="#1A56C2"/></svg>';

const ICON_SVG_V2 =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M12 1L3 4v7c0 6 3.8 11.4 9 13 5.2-1.6 9-7 9-13V4l-9-3zm-1 14l-3.5-3.5 1.4-1.4L11 12.2l4.6-4.6 1.4 1.4L11 15z" fill="#0F766E"/></svg>';

function findElementsByTag(
  html: string,
  tagName: string,
): DefaultTreeAdapterTypes.Element[] {
  const frag = parseFragment(html);
  const out: DefaultTreeAdapterTypes.Element[] = [];
  const target = tagName.toLowerCase();
  const walk = (parent: DefaultTreeAdapterTypes.ParentNode) => {
    for (const child of parent.childNodes ?? []) {
      if (!('tagName' in child)) continue;
      const el = child as DefaultTreeAdapterTypes.Element;
      if (getXmlLocalName(el.tagName.toLowerCase()) === target) {
        out.push(el);
      }
      walk(el);
    }
  };
  walk(frag);
  return out;
}

function getAttr(el: DefaultTreeAdapterTypes.Element, name: string): string | undefined {
  const target = name.toLowerCase();
  return el.attrs?.find((a) => a.name.toLowerCase() === target)?.value;
}

async function withFreshEnv(
  fn: (ctx: { root: string; assetRoot: string; studioRoot: string }) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), 'auro-review-fixes-'));
  const assetRoot = path.join(root, 'assets');
  const studioRoot = path.join(root, 'studio');
  const prevAsset = process.env.ASSET_LIB_TEST_ROOT;
  const prevStudio = process.env.STUDIO_TEST_ROOT;
  process.env.ASSET_LIB_TEST_ROOT = assetRoot;
  process.env.STUDIO_TEST_ROOT = studioRoot;
  invalidateAssetManifestCache();
  invalidateStudioAgentSession();
  clearRedactedHtmlCache();
  try {
    await fn({ root, assetRoot, studioRoot });
  } finally {
    invalidateAssetManifestCache();
    invalidateStudioAgentSession();
    clearRedactedHtmlCache();
    if (prevAsset === undefined) delete process.env.ASSET_LIB_TEST_ROOT;
    else process.env.ASSET_LIB_TEST_ROOT = prevAsset;
    if (prevStudio === undefined) delete process.env.STUDIO_TEST_ROOT;
    else process.env.STUDIO_TEST_ROOT = prevStudio;
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }
}

// ── #3: Syncing library assets preserves Showcase integrity & pushRevision order ──

test('#3: syncOutdatedLibraryAssets recompiles Showcase slides as ready, updates assetWidth/assetHeight, keeps edit_showcase_block working, and undoSlide restores ready snapshot', async () => {
  await withFreshEnv(async () => {
    const assets = new AssetLibraryService({ idleSweepDelayMs: 0 });
    await assets.init();

    const prodV1 = await assets.ingestBytes({
      name: '控制台主界面.png',
      bytes: makeMinimalPng(1200, 800, { alpha: false, seed: 11 }),
      kind: 'product',
      tags: ['控制台'],
    });

    const studio = new StudioService({ assets });
    const proj = await studio.createProject('Showcase 同步完整性测试', 'cobalt-white');
    proj.outline = {
      projectName: 'Showcase 同步完整性测试',
      audience: '研发团队',
      positioning: '产品演示',
      coreBase: '核心工作台',
      boundaries: [],
      styleId: 'cobalt-white',
      brandName: 'Auro',
      talkSec: 300,
      qaSec: 120,
      slides: [
        {
          id: 's1',
          layoutId: 'auto',
          chapter: '一',
          title: '工作台操作指引',
          conclusion: '两步完成环境配置',
          pointsMarkdown: '- 打开控制台\n- 确认参数',
          visualBrief: '界面标注',
          speakerIntent: '演示操作步骤',
          budgetSec: 60,
        },
        {
          id: 's2',
          layoutId: 'auto',
          chapter: '二',
          title: '核心特性总览',
          conclusion: '统一视图覆盖全链路',
          pointsMarkdown: '- 实时监控\n- 一键回滚',
          visualBrief: 'Bento 特性矩阵',
          speakerIntent: '概括核心卖点',
          budgetSec: 60,
        },
      ],
    };

    const matV1 = await studio.materializeLibraryAssetToProject(proj, prodV1.asset.id);
    assert.ok(matV1);

    const calloutSpec: ShowcaseSpec = {
      version: 'showcase.v1',
      layout: 'split-7-5',
      blocks: [
        {
          id: 'b1',
          kind: 'ui-callout',
          chrome: 'macos',
          windowTitle: 'Auro Console',
          asset: matV1.assetRelPath,
          assetWidth: 1200,
          assetHeight: 800,
          markers: [
            { num: 1, label: '新建任务', box: [0.1, 0.12, 0.22, 0.1], anchor: 'top-left' },
          ],
        },
        {
          id: 'b2',
          kind: 'step-rail',
          title: '操作步骤',
          steps: [{ num: 1, action: '点击【新建任务】按钮并填写项目名称' }],
        },
      ],
    };

    const bentoSpec: ShowcaseSpec = {
      version: 'showcase.v1',
      layout: 'full',
      blocks: [
        {
          id: 'bento1',
          kind: 'bento-showcase',
          preset: 'hero-left-3',
          cells: [
            {
              title: '主控面板',
              caption: '一屏查看全量部署状态',
              asset: matV1.assetRelPath,
              assetWidth: 1200,
              assetHeight: 800,
              chrome: 'macos',
            },
            { title: '毫秒告警', metric: '<50ms', caption: '实时指标异常拦截' },
            { title: '审计回溯', tag: '安全', caption: '全操作链路可回滚' },
            { title: '跨云协同', caption: '支持多区域统一调度' },
          ],
        },
      ],
    };

    const compiled1 = compileShowcasePage({
      styleId: 'cobalt-white',
      projectName: proj.outline.projectName,
      brandName: proj.outline.brandName,
      slideIndex: 0,
      totalSlides: 2,
      slideId: 's1',
      chapter: '一',
      title: '工作台操作指引',
      conclusion: '两步完成环境配置',
      spec: calloutSpec,
    });
    const compiled2 = compileShowcasePage({
      styleId: 'cobalt-white',
      projectName: proj.outline.projectName,
      brandName: proj.outline.brandName,
      slideIndex: 1,
      totalSlides: 2,
      slideId: 's2',
      chapter: '二',
      title: '核心特性总览',
      conclusion: '统一视图覆盖全链路',
      spec: bentoSpec,
    });

    proj.slides = [
      {
        id: 's1',
        layoutId: 'auto',
        chapter: '一',
        title: '工作台操作指引',
        conclusion: '两步完成环境配置',
        status: 'done',
        budgetSec: 60,
        sectionHtml: compiled1.sectionHtml,
        showcase: compiled1.showcase,
      },
      {
        id: 's2',
        layoutId: 'auto',
        chapter: '二',
        title: '核心特性总览',
        conclusion: '统一视图覆盖全链路',
        status: 'done',
        budgetSec: 60,
        sectionHtml: compiled2.sectionHtml,
        showcase: compiled2.showcase,
      },
    ];
    await saveStudioProject(proj);
    await writeDeckHtmlFromProject(proj);
    studio.project = proj;

    // Pre-sync invariant: both Showcase slides are 'ready'
    assert.equal(validateShowcaseComposition(proj.slides[0], proj)?.status, 'ready');
    assert.equal(validateShowcaseComposition(proj.slides[1], proj)?.status, 'ready');
    const preSyncSlide1Html = proj.slides[0].sectionHtml;
    const preSyncSlide1Showcase = structuredClone(proj.slides[0].showcase!);

    // In-place library upgrade with NEW dimensions (1600x900)
    const prodV2 = await assets.replaceAssetFile(prodV1.asset.id, {
      bytes: makeMinimalPng(1600, 900, { alpha: true, seed: 22 }),
      name: '控制台主界面-v2.png',
    });
    assert.ok(prodV2);
    assert.equal(prodV2.width, 1600);
    assert.equal(prodV2.height, 900);

    const outdated = await studio.checkOutdatedLibraryAssets(proj.id);
    assert.equal(outdated.length, 1);
    assert.deepEqual(outdated[0].slideNumbers, [1, 2]);

    const syncRes = await studio.syncOutdatedLibraryAssets(undefined, proj.id);
    assert.deepEqual(syncRes.syncedAssetIds, [prodV1.asset.id]);
    assert.deepEqual(syncRes.updatedSlides, [1, 2]);

    // Post-sync: BOTH Showcase slides remain 'ready' with valid specKey / bodyKey / blockKeys & refreshed dimensions
    for (const idx of [0, 1]) {
      const s: StudioSlide = studio.project!.slides[idx];
      const sc = s.showcase!;
      assert.equal(
        validateShowcaseComposition(s, studio.project!)?.status,
        'ready',
        `slide ${idx + 1} showcase must remain 'ready' after sync`,
      );
      const parsed = parseShowcaseSection(s.sectionHtml);
      assert.equal(showcaseDigest(sc.spec), sc.specKey, 'specKey must match synced spec digest');
      assert.equal(parsed.bodyKey, sc.bodyKey, 'bodyKey must match synced DOM root');
      assert.equal(
        showcaseDigest(parsed.blocks),
        showcaseDigest(sc.blockKeys),
        'blockKeys must match synced DOM blocks',
      );
      assert.ok(s.sectionHtml.includes(prodV2.sha256.slice(0, 8)), 'HTML must reference v2 asset path');
    }

    const syncedCalloutBlock = studio.project!.slides[0].showcase!.spec.blocks[0];
    assert.equal(syncedCalloutBlock.kind, 'ui-callout');
    assert.ok(syncedCalloutBlock.asset.includes(prodV2.sha256.slice(0, 8)));
    assert.equal(syncedCalloutBlock.assetWidth, 1600);
    assert.equal(syncedCalloutBlock.assetHeight, 900);

    const syncedBentoBlock = studio.project!.slides[1].showcase!.spec.blocks[0];
    assert.equal(syncedBentoBlock.kind, 'bento-showcase');
    assert.ok(syncedBentoBlock.cells[0].asset?.includes(prodV2.sha256.slice(0, 8)));
    assert.equal(syncedBentoBlock.cells[0].assetWidth, 1600);
    assert.equal(syncedBentoBlock.cells[0].assetHeight, 900);

    // Structured edit (`edit_showcase_block`) MUST succeed after sync!
    const scAfterSync = studio.project!.slides[0].showcase!;
    const editKeyAfterSync = showcaseEditKey(scAfterSync.revision, scAfterSync.specKey, scAfterSync.themeKey);
    const editChange = planShowcaseEdit(
      studio.project!.slides[0],
      {
        slideNumber: 1,
        slideId: 's1',
        blockId: 'b1',
        revision: scAfterSync.revision,
        key: editKeyAfterSync,
        operations: [{ op: 'setChrome', chrome: 'browser', urlText: 'https://console.auro.dev' }],
      },
      studio.project!,
    );
    const edited = compileShowcasePage(
      buildShowcasePageForSlide(studio.project!, studio.project!.slides[0], 0, editChange),
    );
    assert.equal(validateShowcaseComposition(edited, studio.project!)?.status, 'ready');

    // Undo MUST restore exact pre-sync showcase + sectionHtml and remain 'ready' (proving pushRevision ran BEFORE mutation!)
    const undone = await studio.undoSlide(0);
    assert.equal(undone, true);
    const restoredSlide1 = studio.project!.slides[0];
    assert.equal(restoredSlide1.sectionHtml, preSyncSlide1Html);
    assert.deepEqual(restoredSlide1.showcase, preSyncSlide1Showcase);
    assert.equal(
      validateShowcaseComposition(restoredSlide1, studio.project!)?.status,
      'ready',
      'undone showcase slide must remain ready',
    );

    // Structured edit (`edit_showcase_block`) MUST also succeed on the undone slide!
    const scAfterUndo = restoredSlide1.showcase!;
    const editKeyAfterUndo = showcaseEditKey(scAfterUndo.revision, scAfterUndo.specKey, scAfterUndo.themeKey);
    const undoEditChange = planShowcaseEdit(
      restoredSlide1,
      {
        slideNumber: 1,
        slideId: 's1',
        blockId: 'b1',
        revision: scAfterUndo.revision,
        key: editKeyAfterUndo,
        operations: [{ op: 'setChrome', chrome: 'windows' }],
      },
      studio.project!,
    );
    assert.equal(undoEditChange.spec.blocks[0].kind, 'ui-callout');
    assert.equal(undoEditChange.spec.blocks[0].chrome, 'windows');

    // Fallback resilience: upgrading to a tall portrait image (aspect ratio > 1.8) that rejects compileShowcasePage
    // must fall back cleanly to DOM key resync and still keep Showcase 'ready'!
    const prodV3Tall = await assets.replaceAssetFile(prodV1.asset.id, {
      bytes: makeMinimalPng(600, 1400, { alpha: false, seed: 33 }),
      name: '超长截图-v3.png',
    });
    assert.ok(prodV3Tall);
    const tallSyncRes = await studio.syncOutdatedLibraryAssets(undefined, proj.id);
    assert.deepEqual(tallSyncRes.syncedAssetIds, [prodV1.asset.id]);
    assert.ok(tallSyncRes.updatedSlides.includes(1));
    assert.equal(
      validateShowcaseComposition(studio.project!.slides[0], studio.project!)?.status,
      'ready',
      'fallback DOM key resync on tall replacement image must preserve ready state',
    );
    assert.ok(studio.project!.slides[0].sectionHtml.includes(prodV3Tall.sha256.slice(0, 8)));

    assets.shutdown();
  });
});

// ── #4: Replacing image slot with video clears data-asset-id & sync skips video slots ──

test('#4: commitSlotVideo clears data-asset-id/transparent and outdated sync skips both clean and legacy-dirty video slots', async () => {
  await withFreshEnv(async () => {
    const assets = new AssetLibraryService({ idleSweepDelayMs: 0 });
    await assets.init();

    const prodV1 = await assets.ingestBytes({
      name: '透明产品图.png',
      bytes: makeMinimalPng(800, 600, { alpha: true, seed: 41 }),
      kind: 'product',
    });

    const studio = new StudioService({ assets });
    const proj = await studio.createProject('视频槽位同步防护测试', 'cobalt-white');
    proj.outline = {
      projectName: '视频槽位同步防护测试',
      audience: '产品',
      positioning: '演示',
      coreBase: '',
      boundaries: [],
      styleId: 'cobalt-white',
      brandName: 'Auro',
      talkSec: 180,
      qaSec: 60,
      slides: [
        { id: 's1', layoutId: 'auto', chapter: '一', title: '视频演示页', conclusion: '', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 60 },
        { id: 's2', layoutId: 'auto', chapter: '二', title: '旧脏数据视频页', conclusion: '', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 60 },
      ],
    };
    proj.slides = [
      {
        id: 's1',
        layoutId: 'auto',
        chapter: '一',
        title: '视频演示页',
        conclusion: '',
        status: 'done',
        budgetSec: 60,
        sectionHtml: '<section class="slide"><image-slot id="slot-hero" placeholder="核心画面"></image-slot></section>',
      },
      {
        id: 's2',
        layoutId: 'auto',
        chapter: '二',
        title: '旧脏数据视频页',
        conclusion: '',
        status: 'done',
        budgetSec: 60,
        // Legacy dirty HTML: video slots that still carry stale data-asset-id from before the fix
        sectionHtml: `<section class="slide"><image-slot id="slot-dirty-media" media="video" src="assets/video-1122334455667788.mp4" data-asset-id="${prodV1.asset.id}" transparent=""></image-slot><image-slot id="slot-dirty-ext" src="assets/demo-clip.webm" data-asset-id="${prodV1.asset.id}"></image-slot></section>`,
      },
    ];
    await saveStudioProject(proj);
    await writeDeckHtmlFromProject(proj);
    studio.project = proj;

    // Step 1: Place library image into slot-hero -> verify data-asset-id & transparent stamped
    await studio.applyAssetToSlot('slot-hero', prodV1.asset.id, proj.id);
    const slotAfterImage = findElementsByTag(studio.project!.slides[0].sectionHtml, 'image-slot')[0];
    assert.equal(getAttr(slotAfterImage, 'data-asset-id'), prodV1.asset.id);
    assert.notEqual(getAttr(slotAfterImage, 'transparent'), undefined);

    // Step 2: Replace slot-hero with video via stageSlotVideoBytes + commitSlotVideo
    const fakeMp4 = Buffer.from('00000018667479706d703432000000006d70343269736f6d', 'hex');
    const staged = await studio.stageSlotVideoBytes('slot-hero', 'demo.mp4', fakeMp4);
    assert.ok(staged);
    const committed = await studio.commitSlotVideo('slot-hero', proj.id, staged.src, undefined, 12.5);
    assert.equal(committed, true);

    const slotAfterVideo = findElementsByTag(studio.project!.slides[0].sectionHtml, 'image-slot')[0];
    assert.equal(getAttr(slotAfterVideo, 'media'), 'video');
    assert.equal(getAttr(slotAfterVideo, 'src'), staged.src);
    assert.equal(
      getAttr(slotAfterVideo, 'data-asset-id'),
      undefined,
      'commitSlotVideo must clear data-asset-id',
    );
    assert.equal(
      getAttr(slotAfterVideo, 'transparent'),
      undefined,
      'commitSlotVideo must clear transparent',
    );

    // Step 3: Upgrade library image in-place to v2
    const prodV2 = await assets.replaceAssetFile(prodV1.asset.id, {
      bytes: makeMinimalPng(1024, 768, { alpha: false, seed: 42 }),
      name: '透明产品图-v2.png',
    });
    assert.ok(prodV2);

    // Neither Slide 1 (clean video) nor Slide 2 (dirty legacy video slots) may be flagged as outdated slides
    const outdated = await studio.checkOutdatedLibraryAssets(proj.id);
    for (const item of outdated) {
      assert.deepEqual(
        item.slideNumbers,
        [],
        'video slots (both clean and dirty legacy HTML) must never be reported in outdated slideNumbers',
      );
    }

    // Even when sync runs (because project.uploadedImages still holds the earlier materialized entry),
    // BOTH Slide 1 and Slide 2 video slots must remain 100% untouched!
    const syncRes = await studio.syncOutdatedLibraryAssets(undefined, proj.id);
    assert.deepEqual(syncRes.updatedSlides, [], 'sync must not modify any slide whose only matching slots are videos');

    const s1SlotFinal = findElementsByTag(studio.project!.slides[0].sectionHtml, 'image-slot')[0];
    assert.equal(getAttr(s1SlotFinal, 'media'), 'video');
    assert.equal(getAttr(s1SlotFinal, 'src'), staged.src);
    assert.equal(getAttr(s1SlotFinal, 'data-asset-id'), undefined);

    const s2SlotsFinal = findElementsByTag(studio.project!.slides[1].sectionHtml, 'image-slot');
    assert.equal(s2SlotsFinal.length, 2);
    assert.equal(getAttr(s2SlotsFinal[0], 'media'), 'video');
    assert.equal(getAttr(s2SlotsFinal[0], 'src'), 'assets/video-1122334455667788.mp4');
    assert.equal(getAttr(s2SlotsFinal[1], 'src'), 'assets/demo-clip.webm');

    assets.shutdown();
  });
});

// ── #5: Mixed upload preserves prior local images & PPTX extracted images ────

test('#5: mixed attachment ingestion retains prior local images and PPTX extracted images before/after library assets and survives GC', async () => {
  await withFreshEnv(async ({ root }) => {
    const assets = new AssetLibraryService({ idleSweepDelayMs: 0 });
    await assets.init();

    const libA = await assets.ingestBytes({
      name: '资源库产品图A.png',
      bytes: makeMinimalPng(640, 480, { seed: 51 }),
      kind: 'product',
    });
    const libB = await assets.ingestBytes({
      name: '资源库产品图B.png',
      bytes: makeMinimalPng(800, 450, { seed: 52 }),
      kind: 'product',
    });

    const localImg1Path = path.join(root, 'local-before.png');
    const localImg2Path = path.join(root, 'local-after.png');
    await writeFile(localImg1Path, makeMinimalPng(500, 320, { seed: 53 }));
    await writeFile(localImg2Path, makeMinimalPng(520, 340, { seed: 54 }));

    const pptxPath = path.join(root, 'deck-with-img.pptx');
    await makeMinimalPptxWithImage(
      pptxPath,
      makeMinimalPng(900, 500, { seed: 55, minBytes: 4096 }),
    );

    const noopAgentRunner = (async () => ({
      id: 'm-noop',
      role: 'assistant' as const,
      text: 'ok',
      createdAt: new Date().toISOString(),
      streaming: false,
    })) as unknown as NonNullable<ConstructorParameters<typeof StudioService>[0]>['agentRunner'];

    const studio = new StudioService({ assets, agentRunner: noopAgentRunner });

    // Case A: [local image -> library asset]
    const projA = await studio.createProject('混合上传-本地在前', 'cobalt-white');
    await studio.sendChat({
      prompt: '结合这两张图规划方案',
      attachments: [
        { id: 'att-loc-1', kind: 'image', name: 'local-before.png', filePath: localImg1Path },
        { id: 'att-lib-a', kind: 'image', name: libA.asset.name, assetId: libA.asset.id },
      ],
    });
    const imgsA = studio.project!.uploadedImages ?? [];
    assert.equal(imgsA.length, 2, 'both prior local image and subsequent library asset must be preserved');
    assert.ok(imgsA.some((u) => u.name === 'local-before.png' && !u.sourceAssetId));
    assert.ok(imgsA.some((u) => u.sourceAssetId === libA.asset.id));
    for (const img of imgsA) {
      assert.ok(existsSync(path.join(studioDeckDir(projA.id), img.assetRelPath)), `file must exist: ${img.assetRelPath}`);
    }
    const gcRemovedA = await gcUnreferencedProjectAssets(studio.project!);
    assert.deepEqual(gcRemovedA, [], 'GC must not delete preserved local or library images');
    for (const img of imgsA) {
      assert.ok(existsSync(path.join(studioDeckDir(projA.id), img.assetRelPath)));
    }

    // Case B: [PPTX with embedded image -> library asset]
    const projB = await studio.createProject('混合上传-PPTX在前', 'cobalt-white');
    await studio.sendChat({
      prompt: '参考旧 PPT 并融合资源库图',
      attachments: [
        { id: 'att-pptx', kind: 'doc', name: 'deck-with-img.pptx', filePath: pptxPath },
        { id: 'att-lib-a2', kind: 'image', name: libA.asset.name, assetId: libA.asset.id },
      ],
    });
    const imgsB = studio.project!.uploadedImages ?? [];
    assert.equal(imgsB.length, 2, 'both PPTX extracted image and subsequent library asset must be preserved');
    assert.ok(imgsB.some((u) => u.id.startsWith('pptx-img-') && u.name.includes('原PPT-P01-图1')));
    assert.ok(imgsB.some((u) => u.sourceAssetId === libA.asset.id));
    const gcRemovedB = await gcUnreferencedProjectAssets(studio.project!);
    assert.deepEqual(gcRemovedB, [], 'GC must not delete PPTX extracted image');
    for (const img of imgsB) {
      assert.ok(existsSync(path.join(studioDeckDir(projB.id), img.assetRelPath)));
    }

    // Case C: [library asset -> local image -> PPTX -> library asset B]
    const projC = await studio.createProject('混合上传-交错顺序', 'cobalt-white');
    await studio.sendChat({
      prompt: '融合所有素材制作演示文稿',
      attachments: [
        { id: 'c-lib-a', kind: 'image', name: libA.asset.name, assetId: libA.asset.id },
        { id: 'c-loc-2', kind: 'image', name: 'local-after.png', filePath: localImg2Path },
        { id: 'c-pptx', kind: 'doc', name: 'deck-with-img.pptx', filePath: pptxPath },
        { id: 'c-lib-b', kind: 'image', name: libB.asset.name, assetId: libB.asset.id },
      ],
    });
    const imgsC = studio.project!.uploadedImages ?? [];
    assert.equal(imgsC.length, 4, 'all 4 images across interleaved library/local/pptx attachments must be retained');
    assert.ok(imgsC.some((u) => u.sourceAssetId === libA.asset.id));
    assert.ok(imgsC.some((u) => u.name === 'local-after.png'));
    assert.ok(imgsC.some((u) => u.id.startsWith('pptx-img-')));
    assert.ok(imgsC.some((u) => u.sourceAssetId === libB.asset.id));
    assert.deepEqual(await gcUnreferencedProjectAssets(studio.project!), []);
    for (const img of imgsC) {
      assert.ok(existsSync(path.join(studioDeckDir(projC.id), img.assetRelPath)));
    }

    assets.shutdown();
  });
});

// ── #7 (Backend): Style reference intent inference across startFromHub & sendChat ──

test('#7: inferAssetRoleHintFromPrompt, startFromHub, and sendChat resolve style reference intent without false positives', async () => {
  // Pure helper checks: positive reference phrases
  for (const phrase of [
    '仅作风格参考，帮我生成新品发布会 PPT',
    '参考风格来设计整体页面氛围',
    '参考这张来做配图基调',
    '作为参考即可，不必原图贴入',
    '希望整体风格类似这张视觉稿',
    '这张图作为备选素材',
    '酌情使用，保持整体统一',
    'Use this screenshot as a style reference only',
  ]) {
    assert.equal(
      inferAssetRoleHintFromPrompt(phrase),
      'reference',
      `expected 'reference' for prompt: ${phrase}`,
    );
  }

  // Pure helper checks: normal & default Hub prompts MUST stay 'mandatory'
  for (const normal of [
    '',
    '请制作一份企业云原生技术汇报 PPT',
    '把这张产品架构图放到第 2 页',
    '请根据我上传的参考资料，制作完整的演示文稿 PPT。',
    '请结合我发送的设计参考文件进行分析与处理。',
  ]) {
    assert.equal(
      inferAssetRoleHintFromPrompt(normal),
      'mandatory',
      `expected 'mandatory' for prompt: ${normal}`,
    );
  }

  await withFreshEnv(async () => {
    const assets = new AssetLibraryService({ idleSweepDelayMs: 0 });
    await assets.init();

    const styleMood = await assets.ingestBytes({
      name: '科技感主视觉.png',
      bytes: makeMinimalPng(1280, 720, { seed: 71 }),
      kind: 'illustration',
    });
    const prodShot = await assets.ingestBytes({
      name: '核心架构图.png',
      bytes: makeMinimalPng(1280, 720, { seed: 72 }),
      kind: 'product',
    });

    const recordedCalls: Array<{ userPrompt: string; assetRefs?: StudioAssetRef[] }> = [];
    const capturingAgentRunner = (async (params: {
      userPrompt: string;
      assetRefs?: StudioAssetRef[];
    }) => {
      recordedCalls.push({
        userPrompt: params.userPrompt,
        assetRefs: params.assetRefs ? structuredClone(params.assetRefs) : undefined,
      });
      return {
        id: `m-${recordedCalls.length}`,
        role: 'assistant' as const,
        text: 'ok',
        createdAt: new Date().toISOString(),
        streaming: false,
      };
    }) as unknown as NonNullable<ConstructorParameters<typeof StudioService>[0]>['agentRunner'];

    const studio = new StudioService({ assets, agentRunner: capturingAgentRunner });

    // 1. startFromHub with roleHint: undefined + "仅作风格参考" -> inferred as 'reference'
    const hubRefRes = await studio.startFromHub({
      prompt: '仅作风格参考，制作一份年度技术规划 PPT',
      styleId: 'cobalt-white',
      attachments: [],
      assetRefs: [
        {
          assetId: styleMood.asset.id,
          name: styleMood.asset.name,
          kind: styleMood.asset.kind,
          scope: styleMood.asset.scope,
          // roleHint intentionally omitted (undefined)
        },
      ],
    });
    assert.ok(hubRefRes?.projectId);
    // Wait for background hub chat to finish
    await (studio as unknown as { pendingHubChat?: Promise<void> | null }).pendingHubChat;

    const hubRefProj = studio.project!;
    assert.ok(
      hubRefProj.referenceAssetIds?.includes(styleMood.asset.id),
      'startFromHub must record inferred reference asset ID',
    );
    assert.ok(
      hubRefProj.referenceAssetRelPaths?.some((p) => p.includes(styleMood.asset.sha256.slice(0, 8))),
      'startFromHub must record inferred referenceAssetRelPaths',
    );
    assert.equal(
      studio.resolveProjectReferenceAssetPaths(hubRefProj).length,
      1,
      'resolveProjectReferenceAssetPaths must expose the recorded bitmap for runSlotImageBatch',
    );
    const hubRefCall = recordedCalls[0];
    assert.equal(hubRefCall.assetRefs?.[0]?.roleHint, 'reference');
    assert.ok(hubRefCall.userPrompt.includes('视觉参考'));
    assert.equal(hubRefCall.userPrompt.includes('必用素材'), false);

    // 2. startFromHub with roleHint: undefined + ordinary prompt -> defaults to 'mandatory'
    const hubMandRes = await studio.startFromHub({
      prompt: '请制作一份产品发布演示文稿',
      styleId: 'cobalt-white',
      attachments: [],
      assetRefs: [
        {
          assetId: prodShot.asset.id,
          name: prodShot.asset.name,
          kind: prodShot.asset.kind,
          scope: prodShot.asset.scope,
        },
      ],
    });
    assert.ok(hubMandRes?.projectId);
    await (studio as unknown as { pendingHubChat?: Promise<void> | null }).pendingHubChat;

    const hubMandProj = studio.project!;
    assert.equal(hubMandProj.referenceAssetIds?.includes(prodShot.asset.id) ?? false, false);
    assert.equal(hubMandProj.referenceAssetRelPaths?.length ?? 0, 0);
    const hubMandCall = recordedCalls[1];
    assert.equal(hubMandCall.assetRefs?.[0]?.roleHint, 'mandatory');
    assert.ok(hubMandCall.userPrompt.includes('必用素材'));

    // 3. sendChat with roleHint: undefined + "仅作风格参考" -> inferred as 'reference'
    const chatProj = await studio.createProject('sendChat 意图推断测试', 'cobalt-white');
    await ensureDeckScaffold(chatProj.id, 'cobalt-white');
    await saveStudioProject(chatProj);
    await studio.openProject(chatProj.id);

    await studio.sendChat({
      prompt: '仅作风格参考，重新规划整体视觉风格',
      assetRefs: [
        {
          assetId: styleMood.asset.id,
          name: styleMood.asset.name,
          kind: styleMood.asset.kind,
          scope: styleMood.asset.scope,
        },
      ],
    });
    assert.ok(studio.project!.referenceAssetIds?.includes(styleMood.asset.id));
    assert.ok(
      studio.project!.referenceAssetRelPaths?.some((p) => p.includes(styleMood.asset.sha256.slice(0, 8))),
    );
    const chatRefCall = recordedCalls[2];
    assert.equal(chatRefCall.assetRefs?.[0]?.roleHint, 'reference');
    assert.ok(chatRefCall.userPrompt.includes('视觉参考'));

    // 4. sendChat with roleHint: undefined + ordinary prompt -> 'mandatory'
    await studio.sendChat({
      prompt: '把这张产品架构图展示在核心架构页',
      assetRefs: [
        {
          assetId: prodShot.asset.id,
          name: prodShot.asset.name,
          kind: prodShot.asset.kind,
          scope: prodShot.asset.scope,
        },
      ],
    });
    assert.equal(studio.project!.referenceAssetIds?.includes(prodShot.asset.id) ?? false, false);
    const chatMandCall = recordedCalls[3];
    assert.equal(chatMandCall.assetRefs?.[0]?.roleHint, 'mandatory');
    assert.ok(chatMandCall.userPrompt.includes('必用素材'));

    // 5. Explicit roleHint always overrides inference
    await studio.sendChat({
      prompt: '仅作风格参考，但此图显式指定必用',
      assetRefs: [
        {
          assetId: prodShot.asset.id,
          name: prodShot.asset.name,
          kind: prodShot.asset.kind,
          scope: prodShot.asset.scope,
          roleHint: 'mandatory',
        },
      ],
    });
    assert.equal(recordedCalls[4].assetRefs?.[0]?.roleHint, 'mandatory');

    assets.shutdown();
  });
});

// ── #8: Undo after sync still detects outdated assets & re-sync updates Showcase + HTML ──

test('#8: after sync -> undoSlide, checkOutdatedLibraryAssets re-detects exact undone slides and second sync restores latest Showcase + HTML + SVG icon as ready', async () => {
  await withFreshEnv(async () => {
    const assets = new AssetLibraryService({ idleSweepDelayMs: 0 });
    await assets.init();

    const prodV1 = await assets.ingestBytes({
      name: '核心产品图.png',
      bytes: makeMinimalPng(1200, 750, { alpha: false, seed: 81 }),
      kind: 'product',
    });
    const iconV1 = await assets.ingestBytes({
      name: '安全盾牌.svg',
      svgText: ICON_SVG_V1,
      kind: 'icon',
      iconColorMode: 'monochrome',
    });

    const studio = new StudioService({ assets });
    const proj = await studio.createProject('撤销后再检测同步测试', 'cobalt-white');
    proj.outline = {
      projectName: '撤销后再检测同步测试',
      audience: '客户',
      positioning: '演示',
      coreBase: '',
      boundaries: [],
      styleId: 'cobalt-white',
      brandName: 'Auro',
      talkSec: 240,
      qaSec: 60,
      slides: [
        { id: 's1', layoutId: 'auto', chapter: '一', title: 'Showcase 窗口页', conclusion: '直观展示', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 60 },
        { id: 's2', layoutId: 'auto', chapter: '二', title: '产品与图标页', conclusion: '安全可靠', pointsMarkdown: '', visualBrief: '', speakerIntent: '', budgetSec: 60 },
      ],
    };

    const matV1 = await studio.materializeLibraryAssetToProject(proj, prodV1.asset.id);
    assert.ok(matV1);

    const wfSpec: ShowcaseSpec = {
      version: 'showcase.v1',
      layout: 'full',
      blocks: [
        {
          id: 'wf1',
          kind: 'window-frame',
          chrome: 'macos',
          windowTitle: 'Core Studio',
          asset: matV1.assetRelPath,
          assetWidth: 1200,
          assetHeight: 750,
        },
      ],
    };
    const compiledS1 = compileShowcasePage({
      styleId: 'cobalt-white',
      projectName: proj.outline.projectName,
      brandName: proj.outline.brandName,
      slideIndex: 0,
      totalSlides: 2,
      slideId: 's1',
      chapter: '一',
      title: 'Showcase 窗口页',
      conclusion: '直观展示',
      spec: wfSpec,
    });

    proj.slides = [
      {
        id: 's1',
        layoutId: 'auto',
        chapter: '一',
        title: 'Showcase 窗口页',
        conclusion: '直观展示',
        status: 'done',
        budgetSec: 60,
        sectionHtml: compiledS1.sectionHtml,
        showcase: compiledS1.showcase,
      },
      {
        id: 's2',
        layoutId: 'auto',
        chapter: '二',
        title: '产品与图标页',
        conclusion: '安全可靠',
        status: 'done',
        budgetSec: 60,
        sectionHtml: `<section class="slide"><image-slot id="s2-prod" src="${matV1.assetRelPath}" data-asset-id="${prodV1.asset.id}" data-source="user"></image-slot><svg data-studio-icon="${iconV1.asset.id}" data-studio-icon-applied="${iconV1.asset.id}" data-asset-id="${iconV1.asset.id}" viewBox="0 0 24 24" style="width:28px;height:28px;color:var(--accent);"><path d="M12 2L4 5v6c0 5.5 3.4 10.6 8 12 4.6-1.4 8-6.5 8-12V5l-8-3z" fill="currentColor"></path></svg></section>`,
      },
    ];
    await saveStudioProject(proj);
    await writeDeckHtmlFromProject(proj);
    studio.project = proj;

    // Upgrade both assets to v2
    const prodV2 = await assets.replaceAssetFile(prodV1.asset.id, {
      bytes: makeMinimalPng(1600, 900, { alpha: false, seed: 82 }),
      name: '核心产品图-v2.png',
    });
    const iconV2 = await assets.replaceAssetFile(iconV1.asset.id, {
      svgText: ICON_SVG_V2,
      name: '安全盾牌-v2.svg',
    });
    assert.ok(prodV2 && iconV2);

    // First sync updates both slides and updates project.uploadedImages to v2
    const firstSync = await studio.syncOutdatedLibraryAssets(undefined, proj.id);
    assert.deepEqual(firstSync.updatedSlides, [1, 2]);
    assert.deepEqual(await studio.checkOutdatedLibraryAssets(proj.id), []);
    assert.ok(
      studio.project!.uploadedImages?.every(
        (u) => u.sourceAssetId !== prodV1.asset.id || u.sourceAssetSha256 === prodV2.sha256,
      ),
      'sanity: project.uploadedImages now holds only v2',
    );

    // Undo ONLY Slide 1 -> Slide 1 reverts to v1 while uploadedImages & Slide 2 stay on v2
    assert.equal(await studio.undoSlide(0), true);
    assert.equal(validateShowcaseComposition(studio.project!.slides[0], studio.project!)?.status, 'ready');
    assert.ok(studio.project!.slides[0].sectionHtml.includes(prodV1.asset.sha256.slice(0, 8)));

    const afterUndo1 = await studio.checkOutdatedLibraryAssets(proj.id);
    assert.equal(afterUndo1.length, 1, 'must re-detect outdated prodAsset on undone Slide 1 even though uploadedImages is v2');
    assert.equal(afterUndo1[0].assetId, prodV1.asset.id);
    assert.deepEqual(afterUndo1[0].slideNumbers, [1], 'must accurately report ONLY stale Slide 1 (not up-to-date Slide 2)');

    // Also undo Slide 2 -> both prodAsset (slides [1, 2]) and iconAsset (slide [2]) must be detected
    assert.equal(await studio.undoSlide(1), true);
    const afterUndoBoth = await studio.checkOutdatedLibraryAssets(proj.id);
    const byId = new Map(afterUndoBoth.map((o) => [o.assetId, o]));
    assert.equal(afterUndoBoth.length, 2);
    assert.deepEqual(byId.get(prodV1.asset.id)?.slideNumbers, [1, 2]);
    assert.deepEqual(byId.get(iconV1.asset.id)?.slideNumbers, [2]);

    // Second sync MUST restore v2 on BOTH slides including Slide 1 Showcase (still 'ready'!)
    const secondSync = await studio.syncOutdatedLibraryAssets(undefined, proj.id);
    assert.deepEqual(secondSync.updatedSlides, [1, 2]);
    assert.equal(secondSync.syncedAssetIds.length, 2);

    const s1Final = studio.project!.slides[0];
    assert.ok(s1Final.sectionHtml.includes(prodV2.sha256.slice(0, 8)), 'Slide 1 HTML must be back on v2');
    const s1Block = s1Final.showcase!.spec.blocks[0];
    assert.equal(s1Block.kind, 'window-frame');
    assert.ok(s1Block.asset.includes(prodV2.sha256.slice(0, 8)), 'Slide 1 Showcase spec must be back on v2');
    assert.equal(s1Block.assetWidth, 1600);
    assert.equal(s1Block.assetHeight, 900);
    assert.equal(
      validateShowcaseComposition(s1Final, studio.project!)?.status,
      'ready',
      'Slide 1 Showcase must remain ready after re-sync following undo',
    );

    const s2Final = studio.project!.slides[1];
    assert.ok(s2Final.sectionHtml.includes(prodV2.sha256.slice(0, 8)), 'Slide 2 image must be back on v2');
    assert.ok(s2Final.sectionHtml.includes('M12 1L3 4v7'), 'Slide 2 inline SVG icon must be back on v2');

    // Clean state after second sync
    assert.deepEqual(await studio.checkOutdatedLibraryAssets(proj.id), []);

    // Bonus precision check: undo ONLY Slide 1 again -> re-sync touches ONLY Slide 1, leaving Slide 2 untouched
    assert.equal(await studio.undoSlide(0), true);
    const s2RevCountBefore = (studio.project!.revisions['s2'] ?? []).length;
    const partialResync = await studio.syncOutdatedLibraryAssets(undefined, proj.id);
    assert.deepEqual(partialResync.updatedSlides, [1], 're-sync after undoing only Slide 1 must only update Slide 1');
    assert.equal(
      (studio.project!.revisions['s2'] ?? []).length,
      s2RevCountBefore,
      'already-up-to-date Slide 2 must not receive redundant revision',
    );
    assert.equal(validateShowcaseComposition(studio.project!.slides[0], studio.project!)?.status, 'ready');
    assert.deepEqual(await studio.checkOutdatedLibraryAssets(proj.id), []);

    assets.shutdown();
  });
});

// ── R2 #4 (P1): Legacy v1 AI cache is rejected across load / import / replace / analyze ──

test('R2 #4: legacy v1 and unversioned ai-cache files are rejected at every entry point and safely overwritten with schemaVersion 2', async () => {
  await withFreshEnv(async () => {
    const sharedBytes = makeMinimalPng(1000, 620, { alpha: false, seed: 141 });
    const otherBytes = makeMinimalPng(640, 480, { alpha: false, seed: 142 });

    let llmCalls = 0;
    const cleanVisionRunner: AssetVisionLlmRunner = async () => {
      llmCalls += 1;
      return {
        summaryZh: '通用云端架构示意图',
        summaryEn: 'Generic cloud architecture diagram',
        suggestedKind: 'illustration',
        isUiScreenshot: false,
        suggestedLogoVariant: '',
        suggestedTags: ['架构', '云端', 'architecture', 'cloud'],
        hasEmbeddedText: false,
        recommendedBg: 'light',
      };
    };

    const svc = new AssetLibraryService({
      idleSweepDelayMs: 0,
      trashItem: async (fp) => {
        await rm(fp, { force: true });
      },
      visionConfigProvider: () => ({
        enabled: true,
        hasTextModel: true,
        visionEnabled: true,
        model: 'mock-vision',
      }),
      visionLlmRunner: cleanVisionRunner,
    });
    await svc.init();

    // Seed an asset just to obtain its real sha256, then delete it so we can test fresh import/replace/load against legacy v1 disk cache
    const probe = await svc.ingestBytes({ name: 'probe.png', bytes: sharedBytes, scope: 'global' });
    const sha = probe.asset.sha256;

    // Plant a poisoned legacy schemaVersion=1 ai-cache file on disk containing private cross-project notes
    const cachePath = assetAiCacheAbsPath(sha);
    await mkdir(path.dirname(cachePath), { recursive: true });
    await writeFile(
      cachePath,
      JSON.stringify(
        {
          schemaVersion: 1,
          sha256: sha,
          updatedAt: '2026-01-01T00:00:00.000Z',
          visionSummary: {
            contentHash: sha.slice(0, 16),
            analyzedAt: '2026-01-01T00:00:00.000Z',
            screenTitle: '蓝鲸机密项目控制台',
            visibleControls: ['机密收购'],
            suggestedStepHint: '内部机密步骤',
          },
          semanticMeta: {
            schemaVersion: 1,
            contentHash: sha,
            analyzedAt: '2026-01-01T00:00:00.000Z',
            source: 'vision',
            summaryZh: '代号蓝鲸机密收购案核心拓扑',
            summaryEn: 'Project BlueWhale confidential M&A topology',
            suggestedKind: 'illustration',
            isUiScreenshot: false,
            suggestedTags: ['代号蓝鲸', '机密收购'],
            hasEmbeddedText: false,
            recommendedBg: 'light',
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    // 1) Direct ai-cache readers MUST reject v1 strictly
    assert.equal(ASSET_AI_CACHE_SCHEMA_VERSION, 2);
    assert.equal(await readAssetAiCache(sha), null, 'readAssetAiCache must reject schemaVersion=1');
    assert.equal(await readAssetAiCacheSemanticMeta(sha), null, 'readAssetAiCacheSemanticMeta must reject v1');
    assert.equal(await readAssetAiCacheVisionSummary(sha), null, 'readAssetAiCacheVisionSummary must reject v1');

    // 2) loadAssetManifest (restart) MUST NOT hydrate legacy v1 cache onto existing records
    invalidateAssetManifestCache();
    const reloadedManifest = await loadAssetManifest();
    const loadedProbe = reloadedManifest.items.find((i) => i.id === probe.asset.id)!;
    assert.equal(loadedProbe.aiMeta, undefined, 'loadAssetManifest must not hydrate v1 ai-cache');
    assert.equal(loadedProbe.aiDescription, undefined);

    // 3) Import into another scope (project / global) MUST NOT inherit v1 cache
    await svc.delete([probe.asset.id]);
    // Re-plant v1 cache (since delete GC'd zero-ref cache)
    await mkdir(path.dirname(cachePath), { recursive: true });
    await writeFile(
      cachePath,
      JSON.stringify({
        schemaVersion: 1,
        sha256: sha,
        updatedAt: '2026-01-01T00:00:00.000Z',
        semanticMeta: {
          schemaVersion: 1,
          contentHash: sha,
          analyzedAt: '2026-01-01T00:00:00.000Z',
          source: 'vision',
          summaryZh: '代号蓝鲸机密收购案核心拓扑',
          summaryEn: 'BlueWhale secret',
          suggestedKind: 'illustration',
          isUiScreenshot: false,
          suggestedTags: ['代号蓝鲸', '机密收购'],
          hasEmbeddedText: false,
          recommendedBg: 'light',
        },
      }),
      'utf8',
    );

    const imported = await svc.ingestBytes({ name: 'IMG_0099.png', bytes: sharedBytes, scope: 'global' });
    assert.equal(imported.asset.aiStatus, undefined, 'import must not mark done from v1 cache');
    assert.equal(imported.asset.aiDescription, undefined, 'import must not leak v1 aiDescription');
    assert.equal(imported.asset.aiTags, undefined, 'import must not leak v1 aiTags');
    assert.equal(svc.getRecord(imported.asset.id)?.aiMeta, undefined);

    // 4) replaceAssetFile MUST NOT inherit v1 cache either
    const replaceable = await svc.ingestBytes({ name: 'other.png', bytes: otherBytes, scope: 'global' });
    const replaced = await svc.replaceAssetFile(
      replaceable.asset.id,
      { name: 'replaced.png', bytes: sharedBytes },
      { reanalyze: false },
    );
    assert.ok(replaced);
    assert.equal(replaced.sha256, sha);
    assert.equal(replaced.aiStatus, 'idle', 'replaceAssetFile must ignore legacy v1 cache');
    assert.equal(replaced.aiDescription, undefined);
    assert.equal(replaced.aiTags, undefined);

    // 5) analyzeAssetSemantics MUST NOT cache-hit v1; instead re-runs model and overwrites with schemaVersion=2
    const directRes = await analyzeAssetSemantics({
      record: svc.getRecord(imported.asset.id)!,
      config: { enabled: true, hasTextModel: true, visionEnabled: true, model: 'mock-vision' },
      llmRunner: cleanVisionRunner,
      force: false,
    });
    assert.equal(llmCalls, 1, 'analyzeAssetSemantics must bypass v1 cache and invoke model');
    assert.equal(directRes.cached, false);
    assert.equal(directRes.shareable, true);
    assert.equal(directRes.meta?.summaryZh, '通用云端架构示意图');
    assert.equal(directRes.meta?.suggestedTags.includes('代号蓝鲸'), false);

    // Verify disk file is now clean schemaVersion=2 on BOTH envelope and cached semanticMeta
    const rawV2 = JSON.parse(await readFile(cachePath, 'utf8')) as {
      schemaVersion: number;
      sha256: string;
      semanticMeta?: { schemaVersion: number; summaryZh: string };
    };
    assert.equal(rawV2.schemaVersion, 2);
    assert.equal(rawV2.sha256, sha);
    assert.equal(rawV2.semanticMeta?.schemaVersion, 2);
    assert.equal(rawV2.semanticMeta?.summaryZh, '通用云端架构示意图');

    // Coexistence check: writing visionSummary after semanticMeta preserves v2 semanticMeta cleanly
    await writeAssetAiCacheVisionSummary(sha, {
      contentHash: sha.slice(0, 16),
      analyzedAt: new Date().toISOString(),
      screenTitle: '纯净架构视图',
      visibleControls: ['缩放'],
      suggestedStepHint: '高亮核心节点',
    });
    const envV2 = await readAssetAiCache(sha);
    assert.equal(envV2?.schemaVersion, 2);
    assert.equal(envV2?.visionSummary?.screenTitle, '纯净架构视图');
    assert.equal(envV2?.semanticMeta?.summaryZh, '通用云端架构示意图');

    // 6) Also reject unversioned raw visionSummary and v2 envelope wrapping downgraded v1 semanticMeta
    await writeFile(
      cachePath,
      JSON.stringify({ contentHash: sha.slice(0, 16), screenTitle: '无版本号旧文件' }),
      'utf8',
    );
    assert.equal(await readAssetAiCache(sha), null, 'unversioned legacy ai-cache must be rejected');

    await writeFile(
      cachePath,
      JSON.stringify({
        schemaVersion: 2,
        sha256: sha,
        updatedAt: new Date().toISOString(),
        semanticMeta: {
          schemaVersion: 1,
          contentHash: sha,
          analyzedAt: new Date().toISOString(),
          source: 'vision',
          summaryZh: '降级v1语义不应被共享缓存采信',
          summaryEn: 'downgraded v1',
          suggestedKind: 'photo',
          isUiScreenshot: false,
          suggestedTags: ['降级'],
          hasEmbeddedText: false,
          recommendedBg: 'any',
        },
      }),
      'utf8',
    );
    assert.equal(await readAssetAiCacheSemanticMeta(sha), null, 'v2 envelope with v1 semanticMeta must be rejected');

    svc.shutdown();
  });
});

// ── R2 #5 (P1): Replacing coalesced same-SHA asset mid-flight never analyzes the new file ──

test('R2 #5: replacing a coalesced same-SHA asset with reanalyze=false during non-shareable fallback cancels the coalesced job and never sends the new file to the model', async () => {
  await withFreshEnv(async () => {
    let aStarted!: () => void;
    const aStartedPromise = new Promise<void>((r) => {
      aStarted = r;
    });
    let releaseA!: () => void;
    const aGate = new Promise<void>((r) => {
      releaseA = r;
    });

    const llmInputs: Array<{ mode: string; text: string }> = [];
    const controlledRunner: AssetVisionLlmRunner = async (input) => {
      const text = input.parts.map((p) => ('text' in p ? p.text : '')).join('\n');
      llmInputs.push({ mode: input.mode, text });
      if (text.includes('alpha_quarterly_plan.png')) {
        aStarted();
        await aGate;
        return {
          summaryZh: '季度业务规划示意图',
          summaryEn: 'Quarterly business plan diagram',
          suggestedKind: 'illustration',
          isUiScreenshot: false,
          suggestedLogoVariant: '',
          suggestedTags: ['季度规划', '业务方案', 'quarterly'],
          hasEmbeddedText: false,
          recommendedBg: 'light',
        };
      }
      return {
        summaryZh: `意外调用:${text.slice(0, 40)}`,
        summaryEn: 'Unexpected model call',
        suggestedKind: 'photo',
        isUiScreenshot: false,
        suggestedLogoVariant: '',
        suggestedTags: ['意外标签'],
        hasEmbeddedText: false,
        recommendedBg: 'any',
      };
    };

    const svc = new AssetLibraryService({
      idleSweepDelayMs: 0,
      enableAutoVision: false,
      trashItem: async (fp) => {
        await rm(fp, { force: true });
      },
      // Text-only (visionEnabled: false) forces non-shareable filename-text fallback!
      visionConfigProvider: () => ({
        enabled: false,
        hasTextModel: true,
        visionEnabled: false,
        model: 'mock-text-only',
      }),
      visionLlmRunner: controlledRunner,
    });
    await svc.init();

    const sharedBytes = makeMinimalPng(840, 520, { alpha: false, seed: 151 });
    const replacementBytes = makeMinimalPng(960, 600, { alpha: false, seed: 152 });

    const assetA = await svc.ingestBytes({
      name: 'alpha_quarterly_plan.png',
      bytes: sharedBytes,
      scope: 'global',
    });
    const assetB = await svc.ingestBytes({
      name: 'beta_original_chart.png',
      bytes: sharedBytes,
      scope: 'project',
      wikiId: 'wiki_r2_five',
    });
    assert.equal(assetA.asset.sha256, assetB.asset.sha256);

    // Enqueue A and B together so B is coalesced into A's activeJob
    const analyzeBatchPromise = svc.analyzeAssets([assetA.asset.id, assetB.asset.id]);
    await aStartedPromise;

    // While A is in flight, replace B with a brand-new confidential file (reanalyze: false, autoTag disabled!)
    const replacedB = await svc.replaceAssetFile(
      assetB.asset.id,
      {
        name: 'confidential_new_replacement.png',
        bytes: replacementBytes,
      },
      { reanalyze: false },
    );
    assert.ok(replacedB);
    assert.notEqual(replacedB.sha256, assetA.asset.sha256);

    // Release A; A falls back to non-shareable filename-text and MUST NOT re-enqueue replaced B!
    releaseA();
    await analyzeBatchPromise;
    await svc.waitForVisionIdle();

    assert.equal(llmInputs.length, 1, 'LLM must ONLY be called once for assetA, NEVER for replaced assetB');
    assert.equal(llmInputs[0].mode, 'filename-text');
    assert.ok(llmInputs[0].text.includes('alpha_quarterly_plan.png'));
    assert.equal(
      llmInputs.some((c) => c.text.includes('confidential_new_replacement.png') || c.text.includes('960×600')),
      false,
      'replaced file must NEVER be sent to model when reanalyze=false',
    );

    // Verify final states: A is done with its own non-shareable meta; B remains idle on newSha with zero AI meta
    const finalA = svc.getSummary(assetA.asset.id)!;
    const finalB = svc.getSummary(assetB.asset.id)!;
    assert.equal(finalA.aiStatus, 'done');
    assert.equal(finalA.aiDescription, '季度业务规划示意图');
    assert.equal(finalB.sha256, replacedB.sha256);
    assert.equal(finalB.aiStatus, 'idle');
    assert.equal(finalB.aiDescription, undefined);
    assert.equal(finalB.aiTags, undefined);

    // Also verify AssetVisionQueue directly: even without notifyAssetReplaced, runJob's bound-sha256 guard
    // and coalesced auto-job filter refuse to analyze a stale/disabled job!
    let directCalls = 0;
    const mutableRecs = new Map(
      [svc.getRecord(assetA.asset.id)!, svc.getRecord(assetB.asset.id)!].map((r) => [r.id, structuredClone(r)]),
    );
    const bRec = mutableRecs.get(assetB.asset.id)!;
    let gateStart!: () => void;
    const gateStartPromise = new Promise<void>((r) => {
      gateStart = r;
    });
    let gateRelease!: () => void;
    const gateHold = new Promise<void>((r) => {
      gateRelease = r;
    });
    let autoCfgEnabled = true;

    const q = new AssetVisionQueue({
      getRecord: (id) => mutableRecs.get(id) ?? null,
      getAllRecordsWithSha: (s) => [...mutableRecs.values()].filter((r) => r.sha256 === s),
      getConfig: () => ({
        enabled: autoCfgEnabled,
        hasTextModel: true,
        visionEnabled: false,
        model: 'mock-text-only',
      }),
      llmRunner: async (input) => {
        directCalls += 1;
        const text = input.parts.map((p) => ('text' in p ? p.text : '')).join('\n');
        if (text.includes('alpha_quarterly_plan.png')) {
          gateStart();
          await gateHold;
        }
        return {
          summaryZh: '测试语义',
          summaryEn: 'Test semantic',
          suggestedKind: 'photo',
          isUiScreenshot: false,
          suggestedLogoVariant: '',
          suggestedTags: ['测试'],
          hasEmbeddedText: false,
          recommendedBg: 'any',
        };
      },
      onSemanticMetaReady: async () => {},
    });

    // Make B temporarily share A's sha, enqueue A (manual) + B (auto), then disable autoCfgEnabled mid-flight
    bRec.sha256 = assetA.asset.sha256;
    bRec.originalFileName = 'auto_coalesced_file.png';
    const pA = q.enqueue([assetA.asset.id], { origin: 'manual' });
    const pB = q.enqueue([assetB.asset.id], { origin: 'auto' });
    await gateStartPromise;
    autoCfgEnabled = false;
    gateRelease();
    await Promise.all([pA, pB]);
    await q.waitForIdle();
    assert.equal(directCalls, 1, 'coalesced auto job must NOT re-enqueue when auto config is disabled');

    svc.shutdown();
  });
});

// ── R2 #6 (P2): Non-shareable AI suggestedTags persist per-record across restart & clean up properly ──

test('R2 #6: non-shareable AI suggestedTags persist in isolated ai-meta/<assetId>.json across restarts, stay searchable, never leak across same-SHA siblings, and clean up on upgrade/replace/delete', async () => {
  await withFreshEnv(async () => {
    let visionEnabled = false;
    const runner: AssetVisionLlmRunner = async (input) => {
      if (input.mode === 'vision') {
        return {
          summaryZh: '升级后的全局视觉识别图',
          summaryEn: 'Upgraded shared vision recognition',
          suggestedKind: 'illustration',
          isUiScreenshot: false,
          suggestedLogoVariant: '',
          suggestedTags: ['视觉升级标签', 'cloud-vision'],
          hasEmbeddedText: false,
          recommendedBg: 'dark',
        };
      }
      return {
        summaryZh: '财务大屏方案图',
        summaryEn: 'Finance dashboard plan',
        suggestedKind: 'product',
        isUiScreenshot: true,
        suggestedLogoVariant: '',
        suggestedTags: ['合规审计', '风控预警', 'risk-audit'],
        hasEmbeddedText: true,
        recommendedBg: 'light',
      };
    };

    const sharedBytes = makeMinimalPng(1100, 680, { alpha: false, seed: 161 });
    const replaceBytes = makeMinimalPng(1200, 700, { alpha: false, seed: 162 });

    const svc1 = new AssetLibraryService({
      idleSweepDelayMs: 0,
      trashItem: async (fp) => {
        await rm(fp, { force: true });
      },
      visionConfigProvider: () => ({
        enabled: true,
        hasTextModel: true,
        visionEnabled,
        model: 'mock-model',
      }),
      visionLlmRunner: runner,
    });
    await svc1.init();

    // Asset A (project scope, meaningful filename) and Asset B (global scope, same bytes, meaningless filename)
    const assetA = await svc1.ingestBytes({
      name: 'finance_risk_dashboard.png',
      bytes: sharedBytes,
      scope: 'project',
      wikiId: 'wiki_fin',
    });
    const assetB = await svc1.ingestBytes({
      name: 'IMG_6001.png',
      bytes: sharedBytes,
      scope: 'global',
    });

    await svc1.analyzeAssets([assetA.asset.id]);

    // Pre-restart checks: persisted to ai-meta/<A.id>.json, NEVER to shared ai-cache/<sha>.json or manifest.json
    assert.equal(existsSync(assetAiCacheAbsPath(assetA.asset.sha256)), false, 'non-shareable result must not write global ai-cache');
    assert.ok(existsSync(assetRecordAiMetaAbsPath(assetA.asset.id)), 'non-shareable result must write isolated ai-meta/<assetId>.json');
    assert.equal(existsSync(assetRecordAiMetaAbsPath(assetB.asset.id)), false);
    const rawManifest = JSON.parse(await readFile(assetManifestPath(), 'utf8')) as {
      items: Array<Record<string, unknown>>;
    };
    for (const item of rawManifest.items) {
      assert.equal(item.aiMeta, undefined, 'manifest.json must remain compact without inline aiMeta');
    }

    // Also verify readAssetRecordAiMeta rejects mismatched sha256
    assert.equal(
      await readAssetRecordAiMeta(assetA.asset.id, '0'.repeat(64)),
      null,
      'readAssetRecordAiMeta must reject mismatched sha256',
    );
    svc1.shutdown();

    // Simulate full process restart
    invalidateAssetManifestCache();
    const svc2 = new AssetLibraryService({
      idleSweepDelayMs: 0,
      trashItem: async (fp) => {
        await rm(fp, { force: true });
      },
      visionConfigProvider: () => ({
        enabled: true,
        hasTextModel: true,
        visionEnabled,
        model: 'mock-model',
      }),
      visionLlmRunner: runner,
    });
    await svc2.init();

    // Post-restart: A retains aiMeta/aiTags/aiSource and matches AI-only suggestedTag BM25 search!
    const reloadedA = svc2.getSummary(assetA.asset.id)!;
    const reloadedB = svc2.getSummary(assetB.asset.id)!;
    assert.equal(reloadedA.aiStatus, 'done');
    assert.equal(reloadedA.aiSource, 'filename-text');
    assert.deepEqual(reloadedA.aiTags, ['合规审计', '风控预警', 'risk-audit']);
    const searchHitsA = searchAssetLibrary(
      svc2.getVisibleRecordsForWiki('wiki_fin'),
      { query: '合规审计' },
      'wiki_fin',
    );
    assert.equal(searchHitsA.hits.length, 1, 'AI-only suggestedTag search must hit assetA after restart');
    assert.equal(searchHitsA.hits[0].assetId, assetA.asset.id);

    // Post-restart isolation: same-SHA global sibling B and newly imported C MUST NOT inherit A's isolated ai-meta!
    assert.equal(reloadedB.aiTags, undefined);
    assert.equal(svc2.getRecord(assetB.asset.id)?.aiMeta, undefined);
    assert.equal(
      searchAssetLibrary(svc2.getVisibleRecordsForWiki(null), { query: '合规审计' }, null).hits.length,
      0,
    );

    const importedC = await svc2.ingestBytes({
      name: 'IMG_6002.png',
      bytes: sharedBytes,
      scope: 'project',
      wikiId: 'wiki_other',
    });
    assert.equal(importedC.asset.aiTags, undefined, 'new import with same SHA must not be polluted by A per-record ai-meta');
    assert.equal(
      searchAssetLibrary(svc2.getVisibleRecordsForWiki('wiki_other'), { query: '合规审计' }, 'wiki_other').hits.length,
      0,
    );

    // Cleanup #1: upgrading to shareable Vision result removes old per-record ai-meta/<A.id>.json
    visionEnabled = true;
    await svc2.analyzeAssets([assetA.asset.id], { force: true });
    assert.equal(
      existsSync(assetRecordAiMetaAbsPath(assetA.asset.id)),
      false,
      'upgrading to shareable v2 ai-cache must remove obsolete per-record ai-meta file',
    );
    assert.ok(existsSync(assetAiCacheAbsPath(assetA.asset.sha256)));
    assert.ok(svc2.getSummary(assetA.asset.id)?.aiTags?.includes('视觉升级标签'));

    // Cleanup #2 & #3: verify replaceAssetFile and delete both remove per-record ai-meta files cleanly
    visionEnabled = false;
    const forReplace = await svc2.ingestBytes({
      name: 'growth_funnel_chart.png',
      bytes: makeMinimalPng(800, 500, { alpha: false, seed: 163 }),
      scope: 'global',
    });
    await svc2.analyzeAssets([forReplace.asset.id]);
    assert.ok(existsSync(assetRecordAiMetaAbsPath(forReplace.asset.id)));
    await svc2.replaceAssetFile(
      forReplace.asset.id,
      { name: 'IMG_7001.png', bytes: replaceBytes },
      { reanalyze: false },
    );
    assert.equal(
      existsSync(assetRecordAiMetaAbsPath(forReplace.asset.id)),
      false,
      'replaceAssetFile must clean up old per-record ai-meta file',
    );

    const delBytes = makeMinimalPng(760, 480, { alpha: false, seed: 164 });
    const forDelete = await svc2.ingestBytes({
      name: 'security_compliance_map.png',
      bytes: delBytes,
      scope: 'project',
      wikiId: 'wiki_del',
    });
    // Keep a second record with the same SHA so sha256 refcount remains > 0 after deleting forDelete
    const siblingKept = await svc2.ingestBytes({
      name: 'IMG_7002.png',
      bytes: delBytes,
      scope: 'global',
    });
    await svc2.analyzeAssets([forDelete.asset.id]);
    assert.ok(existsSync(assetRecordAiMetaAbsPath(forDelete.asset.id)));
    await svc2.delete([forDelete.asset.id]);
    assert.equal(
      existsSync(assetRecordAiMetaAbsPath(forDelete.asset.id)),
      false,
      'delete must remove per-record ai-meta even when another record still shares the same sha256',
    );
    assert.ok(svc2.getRecord(siblingKept.asset.id));

    svc2.shutdown();
  });
});

// ── R2 #7 (P2): Same-SHA sibling never persists 'pending' or gets stuck after restart ──

test('R2 #7: same-SHA sibling never persists aiStatus=pending after non-shareable fallback, survives restart as idle (re-analyzable), and legacy dirty pending in manifest heals to idle on load', async () => {
  await withFreshEnv(async () => {
    let visionEnabled = false;
    const runner: AssetVisionLlmRunner = async (input) => {
      if (input.mode === 'vision') {
        return {
          summaryZh: '重新识别成功的全局架构图',
          summaryEn: 'Successfully re-analyzed global architecture',
          suggestedKind: 'illustration',
          isUiScreenshot: false,
          suggestedLogoVariant: '',
          suggestedTags: ['重识别成功', 'architecture'],
          hasEmbeddedText: false,
          recommendedBg: 'light',
        };
      }
      return {
        summaryZh: '研发路线图非共享回退',
        summaryEn: 'R&D roadmap non-shareable fallback',
        suggestedKind: 'illustration',
        isUiScreenshot: false,
        suggestedLogoVariant: '',
        suggestedTags: ['路线图', 'roadmap'],
        hasEmbeddedText: false,
        recommendedBg: 'light',
      };
    };

    const sharedBytes = makeMinimalPng(1024, 640, { alpha: false, seed: 171 });

    const svc1 = new AssetLibraryService({
      idleSweepDelayMs: 0,
      visionConfigProvider: () => ({
        enabled: true,
        hasTextModel: true,
        visionEnabled,
        model: 'mock-model',
      }),
      visionLlmRunner: runner,
    });
    await svc1.init();

    const assetA = await svc1.ingestBytes({
      name: 'product_roadmap_2026.png',
      bytes: sharedBytes,
      scope: 'project',
      wikiId: 'wiki_r2_seven',
    });
    const assetB = await svc1.ingestBytes({
      name: 'IMG_7777.png',
      bytes: sharedBytes,
      scope: 'global',
    });

    // Analyze ONLY A (runJob marks both same-SHA records A & B as pending, then A takes non-shareable fallback)
    await svc1.analyzeAssets([assetA.asset.id]);

    assert.equal(svc1.getSummary(assetA.asset.id)?.aiStatus, 'done');
    assert.deepEqual(svc1.getSummary(assetA.asset.id)?.aiTags, ['路线图', 'roadmap']);
    assert.equal(svc1.getSummary(assetB.asset.id)?.aiStatus, 'idle', 'in-memory sibling B must return to idle');

    // Inspect raw manifest.json on disk: NO record may be persisted with transient aiStatus='pending'
    const diskBeforeRestart = JSON.parse(await readFile(assetManifestPath(), 'utf8')) as {
      items: Array<{ id: string; aiStatus?: string }>;
    };
    const diskA = diskBeforeRestart.items.find((i) => i.id === assetA.asset.id)!;
    const diskB = diskBeforeRestart.items.find((i) => i.id === assetB.asset.id)!;
    assert.equal(diskA.aiStatus, 'done');
    assert.notEqual(diskB.aiStatus, 'pending', 'manifest.json on disk must NEVER persist aiStatus=pending');
    assert.equal(diskB.aiStatus, 'idle');
    svc1.shutdown();

    // Simulate process restart and reload fresh AssetLibraryService
    invalidateAssetManifestCache();
    const svc2 = new AssetLibraryService({
      idleSweepDelayMs: 0,
      visionConfigProvider: () => ({
        enabled: true,
        hasTextModel: true,
        visionEnabled,
        model: 'mock-model',
      }),
      visionLlmRunner: runner,
    });
    await svc2.init();

    const afterRestartA = svc2.getSummary(assetA.asset.id)!;
    const afterRestartB = svc2.getSummary(assetB.asset.id)!;
    assert.equal(afterRestartA.aiStatus, 'done');
    assert.deepEqual(afterRestartA.aiTags, ['路线图', 'roadmap'], 'A must keep its aiTags after restart');
    assert.equal(afterRestartB.aiStatus, 'idle', 'B must NOT be stuck in pending after restart');

    // Verify B can now be re-analyzed normally when Vision is turned on
    visionEnabled = true;
    const reanalyzedB = await svc2.analyzeAssets([assetB.asset.id]);
    assert.equal(reanalyzedB.length, 1);
    assert.equal(reanalyzedB[0].aiStatus, 'done');
    assert.equal(reanalyzedB[0].aiDescription, '重新识别成功的全局架构图');
    assert.ok(reanalyzedB[0].aiTags?.includes('重识别成功'));
    svc2.shutdown();

    // Defense-in-depth check: even if a legacy dirty manifest.json on disk already has aiStatus='pending',
    // loadAssetManifest automatically heals it to 'idle' on startup!
    const rawDirty = JSON.parse(await readFile(assetManifestPath(), 'utf8')) as {
      version: 1;
      updatedAt: string;
      items: Array<Record<string, unknown>>;
    };
    const targetDirty = rawDirty.items.find((i) => i.id === assetB.asset.id)!;
    targetDirty.aiStatus = 'pending';
    await writeFile(assetManifestPath(), JSON.stringify(rawDirty, null, 2), 'utf8');
    invalidateAssetManifestCache();
    const healed = await loadAssetManifest();
    const healedB = healed.items.find((i) => i.id === assetB.asset.id)!;
    assert.equal(healedB.aiStatus, 'idle', 'loadAssetManifest must heal legacy dirty pending -> idle');
  });
});
