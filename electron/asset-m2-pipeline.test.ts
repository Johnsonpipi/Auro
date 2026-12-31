import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { deflateSync } from 'node:zlib';
import {
  clearInspectLibraryInFlightForTests,
  inspectLibraryAssets,
  replaceSlideIconInHtml,
  resolveAndMaterializeSlideAssets,
} from './asset-materialize';
import {
  findClosestAssetIds,
  formatDynamicAssetLibrarySummary,
  preRecallCandidateIconsForSlide,
  searchAssetLibrary,
} from './asset-search';
import { AssetLibraryService } from './asset-service';
import {
  assetAiCacheAbsPath,
  assetBlobAbsPath,
  invalidateAssetManifestCache,
  readAssetAiCacheVisionSummary,
} from './asset-store';
import {
  sanitizeSectionHtml,
  saveCustomStylePackage,
  setCustomStylesRoot,
  stripExternalAssetAttributes,
} from './ppt-styles';
import { StudioService } from './studio-service';
import {
  materializeShowcaseSpecAssets,
  planShowcaseEdit,
  pointShowcaseEditArgs,
  resolveProjectMediaMeta,
} from './studio-showcase/edit';
import { compileShowcasePage } from './studio-showcase/compile';
import { collectProjectMedia, generateShowcaseSlideFromRoute, planShowcaseRoute } from './studio-showcase/route';
import { SHOWCASE_RENDERER_VERSION } from './studio-showcase/types';
import { slideOutlineSpecHash } from './studio-slide-jobs';
import { saveStudioProject, studioDeckHtmlPath, writeDeckHtmlFromProject } from './studio-store';
import type {
  LibraryAssetRecord,
  StudioMediaVisionSummary,
  StudioOutlineSlide,
  StudioProject,
} from './types';

// ── Minimal synthetic image fixtures ──────────────────────────────────────────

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
  const rawScanline = Buffer.from([0, opts?.seed ?? 17, 42, 88, 255]);
  const idat = deflateSync(rawScanline);
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

const MONO_SHIELD_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="#1A56C2" d="M12 2L4 5v6c0 5.5 3.4 10.6 8 12 4.6-1.4 8-6.5 8-12V5l-8-3z"/></svg>`;
const MONO_ROCKET_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path stroke="#0F172A" stroke-width="2" fill="none" d="M4 20l5-5m11-11c-4 0-8 2-11 5l4 4c3-3 5-7 5-11z"/></svg>`;
const MULTICOLOR_BADGE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><circle cx="24" cy="24" r="20" fill="#2563EB"/><path fill="#F59E0B" d="M16 24l6 6 10-12"/></svg>`;

function makeRecord(overrides: Partial<LibraryAssetRecord> & { id: string; name: string }): LibraryAssetRecord {
  const now = '2026-12-30T00:00:00.000Z';
  const ext = overrides.ext ?? 'png';
  return {
    originalFileName: `${overrides.id}.${ext}`,
    kind: 'product',
    scope: 'global',
    wikiId: null,
    tags: [],
    description: '',
    sha256: `${overrides.id.slice(4)}`.padEnd(64, 'a'),
    ext,
    mime: ext === 'svg' ? 'image/svg+xml' : 'image/png',
    sizeBytes: 1024,
    width: 1280,
    height: 720,
    aspectRatio: Number((1280 / 720).toFixed(4)),
    hasAlpha: ext === 'svg',
    pixelMeta: {
      orientation: 'landscape',
      hasAlpha: ext === 'svg',
      backgroundType: ext === 'svg' ? 'transparent' : 'light',
      recommendedBg: 'light',
    },
    usageCount: 0,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

let tempRoot = '';
let prevAssetRoot: string | undefined;
let prevStudioRoot: string | undefined;

before(async () => {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'auro-m2-pipeline-'));
  prevAssetRoot = process.env.ASSET_LIB_TEST_ROOT;
  prevStudioRoot = process.env.STUDIO_TEST_ROOT;
  process.env.ASSET_LIB_TEST_ROOT = path.join(tempRoot, 'assets');
  process.env.STUDIO_TEST_ROOT = path.join(tempRoot, 'studio');
  invalidateAssetManifestCache();
});

after(async () => {
  clearInspectLibraryInFlightForTests();
  if (prevAssetRoot === undefined) delete process.env.ASSET_LIB_TEST_ROOT;
  else process.env.ASSET_LIB_TEST_ROOT = prevAssetRoot;
  if (prevStudioRoot === undefined) delete process.env.STUDIO_TEST_ROOT;
  else process.env.STUDIO_TEST_ROOT = prevStudioRoot;
  invalidateAssetManifestCache();
  await rm(tempRoot, { recursive: true, force: true });
});

// ── 1. BM25 Search, Boosts, Zero-Query Browse & Hard Size Ceiling ────────────

test('searchAssetLibrary applies multi-field BM25 weights, project/attr boosts, scope isolation, and zero-query browse', () => {
  const records: LibraryAssetRecord[] = [
    makeRecord({
      id: 'ast_100000000001',
      name: '私有化安全盾牌',
      kind: 'icon',
      scope: 'global',
      ext: 'svg',
      iconColorMode: 'monochrome',
      svgMeta: { viewBox: '0 0 24 24', isSimpleVector: true, isMonochrome: true, hasComplexFeatures: false },
      tags: ['安全', '防护'],
      description: '用于安全模块',
      width: 24,
      height: 24,
      aspectRatio: 1,
      pixelMeta: { orientation: 'square', hasAlpha: true, backgroundType: 'transparent', recommendedBg: 'any' },
      usageCount: 2,
      updatedAt: '2026-12-28T00:00:00.000Z',
    }),
    makeRecord({
      id: 'ast_100000000002',
      name: '私有化安全盾牌',
      kind: 'icon',
      scope: 'project',
      wikiId: 'wiki-alpha',
      ext: 'svg',
      iconColorMode: 'monochrome',
      svgMeta: { viewBox: '0 0 24 24', isSimpleVector: true, isMonochrome: true, hasComplexFeatures: false },
      tags: ['安全', '防护'],
      description: '用于安全模块',
      width: 24,
      height: 24,
      aspectRatio: 1,
      pixelMeta: { orientation: 'square', hasAlpha: true, backgroundType: 'transparent', recommendedBg: 'dark' },
      usageCount: 1,
      updatedAt: '2026-12-29T00:00:00.000Z',
    }),
    makeRecord({
      id: 'ast_100000000003',
      name: '其他项目机密图',
      kind: 'product',
      scope: 'project',
      wikiId: 'wiki-beta',
      tags: ['私有化', '安全', '工作台'],
      description: '不应跨项目泄露',
    }),
    makeRecord({
      id: 'ast_100000000004',
      name: '通用配图',
      kind: 'product',
      scope: 'global',
      tags: ['架构'],
      description: '私有化安全部署流程说明图',
      originalFileName: 'deploy_arch.png',
      pixelMeta: { orientation: 'portrait', hasAlpha: false, backgroundType: 'dark', recommendedBg: 'dark' },
    }),
    makeRecord({
      id: 'ast_100000000005',
      name: '品牌默认深底 Logo',
      kind: 'logo',
      scope: 'project',
      wikiId: 'wiki-alpha',
      isBrandDefault: true,
      logoVariant: 'dark-bg',
      tags: ['品牌'],
      usageCount: 0,
      updatedAt: '2026-12-27T00:00:00.000Z',
    }),
    makeRecord({
      id: 'ast_100000000006',
      name: '全局高复用产品图',
      kind: 'product',
      scope: 'global',
      tags: ['产品'],
      usageCount: 99,
      updatedAt: '2026-12-30T00:00:00.000Z',
    }),
  ];

  // Query search: project asset gets 1.5x boost over identical global asset, wiki-beta strictly excluded
  const res = searchAssetLibrary(records, { query: '私有化安全盾牌', recommendedBg: 'dark' }, 'wiki-alpha');
  assert.equal(res.ok, true);
  assert.equal(res.mode, 'search');
  assert.equal(res.hits[0]?.assetId, 'ast_100000000002');
  assert.equal(res.hits[0]?.svgTintable, true);
  assert.ok(!res.hits.some((h) => h.assetId === 'ast_100000000003'), 'must not leak wiki-beta asset');

  // Name match (3.0) outranks description-only match (2.4)
  const nameIdx = res.hits.findIndex((h) => h.assetId === 'ast_100000000001');
  const descIdx = res.hits.findIndex((h) => h.assetId === 'ast_100000000004');
  assert.ok(nameIdx >= 0 && descIdx >= 0 && nameIdx < descIdx);

  // Zero-query browse mode: project-scoped -> brand default -> usageCount/updatedAt
  const browse = searchAssetLibrary(records, { query: '', limit: 10 }, 'wiki-alpha');
  assert.equal(browse.mode, 'browse');
  assert.equal(browse.hits[0]?.assetId, 'ast_100000000005', 'project brand default ranks #1');
  assert.equal(browse.hits[1]?.assetId, 'ast_100000000002', 'project non-default ranks #2');
  assert.equal(browse.hits[2]?.assetId, 'ast_100000000006', 'global high usageCount ranks #3');
  assert.ok(!browse.hits.some((h) => h.assetId === 'ast_100000000003'));

  // Pagination in browse mode
  const page2 = searchAssetLibrary(records, { query: '', limit: 2, offset: 2 }, 'wiki-alpha');
  assert.equal(page2.offset, 2);
  assert.equal(page2.returned, 2);
  assert.equal(page2.hits[0]?.assetId, 'ast_100000000006');
  assert.equal(page2.hasMore, true);
});

test('searchAssetLibrary enforces <=200 chars/hit, <2800 chars total ceiling, and strips paths/raw SVG', () => {
  const verboseRecords: LibraryAssetRecord[] = [];
  for (let i = 0; i < 30; i++) {
    const hex = i.toString(16).padStart(12, '0');
    verboseRecords.push(
      makeRecord({
        id: `ast_${hex}`,
        name: `超长名称企业级智能数据分析工作台核心截图模块版本迭代记录_${i}_非常长的后缀测试边界`,
        kind: 'illustration',
        scope: 'project',
        wikiId: 'wiki-huge',
        width: 3840,
        height: 2160,
        aspectRatio: 1.7778,
        pixelMeta: {
          orientation: 'landscape',
          hasAlpha: true,
          backgroundType: 'transparent',
          recommendedBg: 'dark',
        },
        tags: [
          '数据分析工作台界面截图',
          '企业级私有化部署',
          '多维看板与告警监控',
          '实时指标追踪',
          '超多标签溢出测试',
        ],
        description:
          '位于 /Users/alice/secret/blobs/ab/1234567890abcdef1234567890abcdef.png 的说明 <svg><path d="M0 0h10"/></svg> ' +
          '这是一段极长的资产描述文本，用来验证单条命中严格不超过两百字符以及整体序列化严格小于两千八百字符的硬性红线。'.repeat(3),
        visionSummary: {
          contentHash: '0123456789abcdef',
          analyzedAt: '2026-12-30T00:00:00.000Z',
          screenTitle: '工作台总览',
          visibleControls: ['导出报表'],
          suggestedStepHint: '点击右上角导出',
          candidateRegions: [{ label: '导出报表', box: [0.8, 0.1, 0.12, 0.06] }],
        },
      }),
    );
  }

  const res = searchAssetLibrary(verboseRecords, { query: '', limit: 14 }, 'wiki-huge');
  const serialized = JSON.stringify(res);
  assert.ok(serialized.length < 2800, `Expected <2800 chars, got ${serialized.length}`);
  assert.ok(res.hits.length > 0);
  for (const hit of res.hits) {
    const hitJson = JSON.stringify(hit);
    assert.ok(hitJson.length <= 200, `Hit exceeded 200 chars (${hitJson.length}): ${hitJson}`);
  }
  assert.doesNotMatch(serialized, /\/Users\/|blobs\/|<svg/i);
});

// ── 2. Helper Functions: findClosestAssetIds, preRecallCandidateIcons, dynamicSummary ──

test('findClosestAssetIds, preRecallCandidateIconsForSlide, and formatDynamicAssetLibrarySummary work deterministically', () => {
  const visible: LibraryAssetRecord[] = [
    makeRecord({
      id: 'ast_7f3a9c210001',
      name: '安全盾牌',
      kind: 'icon',
      scope: 'project',
      wikiId: 'wiki-sec',
      ext: 'svg',
      iconColorMode: 'monochrome',
      svgMeta: { viewBox: '0 0 24 24', isSimpleVector: true, isMonochrome: true, hasComplexFeatures: false },
      tags: ['安全', '防护', 'shield', '隐私'],
      description: '私有化数据安全防护图标',
    }),
    makeRecord({
      id: 'ast_7f3a9c210099',
      name: '火箭加速',
      kind: 'icon',
      scope: 'global',
      ext: 'svg',
      iconColorMode: 'monochrome',
      svgMeta: { viewBox: '0 0 24 24', isSimpleVector: true, isMonochrome: true, hasComplexFeatures: false },
      tags: ['性能', '加速', 'rocket'],
      description: '高性能加速图标',
    }),
    makeRecord({
      id: 'ast_aabbccddeeff',
      name: '主界面截图',
      kind: 'product',
      scope: 'project',
      wikiId: 'wiki-sec',
      tags: ['工作台', '安全', '截图'],
    }),
    makeRecord({
      id: 'ast_998877665544',
      name: '品牌标准 Logo',
      kind: 'logo',
      scope: 'global',
      tags: ['品牌', '安全'],
    }),
  ];

  // Typo ID -> closest Levenshtein/prefix match first
  const byTypo = findClosestAssetIds('ast_7f3a9c210002', visible, 3);
  assert.equal(byTypo.length, 3);
  assert.equal(byTypo[0], 'ast_7f3a9c210001');

  // Semantic hallucinated ID -> matches shield icon by name/tag
  const bySemantic = findClosestAssetIds('ast_shield_icon', visible, 2);
  assert.equal(bySemantic[0], 'ast_7f3a9c210001');

  // Pre-recall icons for slide: only icons, ranked by BM25 match
  const iconSummary = preRecallCandidateIconsForSlide(
    '端到端隐私安全与零信任防护',
    '- 私有化部署与数据加密防护\n- 细粒度权限审计',
    visible,
    6,
  );
  assert.match(iconSummary, /ast_7f3a9c210001/);
  assert.match(iconSummary, /单色矢量/);
  assert.doesNotMatch(iconSummary, /ast_aabbccddeeff/, 'non-icon assets must not appear in icon pre-recall');
  assert.doesNotMatch(iconSummary, /<svg|blobs\//i);

  // Dynamic summary: compact, counts project & global, lists frequent tags (<= 12)
  const dynSummary = formatDynamicAssetLibrarySummary(visible, 'wiki-sec');
  assert.match(dynSummary, /当前项目专属 2 项/);
  assert.match(dynSummary, /全局库 2 项/);
  assert.match(dynSummary, /安全/);
  assert.match(dynSummary, /search_asset_library/);
  assert.ok(dynSummary.length < 360, `Dynamic summary too long: ${dynSummary.length}`);
  assert.equal(formatDynamicAssetLibrarySummary([], 'wiki-sec'), '');
});

// ── 3. resolveAndMaterializeSlideAssets: strict vs lenient & dual-attribute fingerprint ──

let testSeq = 0;
async function withIsolatedAssetRoot(fn: () => Promise<void>): Promise<void> {
  const prev = process.env.ASSET_LIB_TEST_ROOT;
  const dir = path.join(tempRoot, `assets-case-${++testSeq}`);
  process.env.ASSET_LIB_TEST_ROOT = dir;
  invalidateAssetManifestCache();
  try {
    await fn();
  } finally {
    process.env.ASSET_LIB_TEST_ROOT = prev;
    invalidateAssetManifestCache();
  }
}

test('resolveAndMaterializeSlideAssets handles strict rejection, lenient degradation, asset:// materialization, and dual-attribute icon fingerprint', async () => {
  await withIsolatedAssetRoot(async () => {
  const assets = new AssetLibraryService({ idleSweepDelayMs: 0 });
  await assets.init();

  const pngAlpha = await assets.ingestBytes({
    name: 'product-screen.png',
    bytes: makeMinimalPng(1280, 720, { alpha: true, seed: 3 }),
    kind: 'product',
    scope: 'project',
    wikiId: 'wiki-m2',
  });
  const monoShield = await assets.ingestBytes({
    name: 'shield.svg',
    svgText: MONO_SHIELD_SVG,
    kind: 'icon',
    scope: 'global',
    iconColorMode: 'monochrome',
  });
  const monoRocket = await assets.ingestBytes({
    name: 'rocket.svg',
    svgText: MONO_ROCKET_SVG,
    kind: 'icon',
    scope: 'global',
    iconColorMode: 'monochrome',
  });
  const multiBadge = await assets.ingestBytes({
    name: 'badge-color.svg',
    svgText: MULTICOLOR_BADGE_SVG,
    kind: 'icon',
    scope: 'global',
    iconColorMode: 'multicolor',
  });
  const otherWikiAsset = await assets.ingestBytes({
    name: 'secret-other.png',
    bytes: makeMinimalPng(800, 600, { alpha: false, seed: 9 }),
    kind: 'product',
    scope: 'project',
    wikiId: 'wiki-other',
  });

  const visibleRecords = assets.getVisibleRecordsForWiki('wiki-m2');
  const materializedCalls: string[] = [];
  const fakeMaterialize = async (id: string) => {
    materializedCalls.push(id);
    const rec = assets.getRecord(id);
    if (!rec) return null;
    return {
      assetRelPath: `assets/lib-${rec.id.slice(4)}-${rec.sha256.slice(0, 8)}.${rec.ext}`,
      asset: rec,
    };
  };

  // A. Strict mode rejects fabricated ID & out-of-scope ID with closest real suggestions and zero side effects
  const strictHtml = `<section>
    <image-slot id="s1" src="asset://${pngAlpha.asset.id}"></image-slot>
    <image-slot id="s2" src="asset://ast_deadbeef0000"></image-slot>
    <img src="asset://${otherWikiAsset.asset.id}" alt="secret">
  </section>`;
  const strictRes = await resolveAndMaterializeSlideAssets(strictHtml, {
    visibleRecords: [...visibleRecords, assets.getRecord(otherWikiAsset.asset.id)!],
    activeWikiId: 'wiki-m2',
    mode: 'strict',
    materializeAsset: fakeMaterialize,
    getInlineSvg: (id, opts) => assets.getInlineSvg(id, opts),
  });
  assert.equal(strictRes.changed, false);
  assert.equal(materializedCalls.length, 0, 'strict mode must not perform partial side effects on error');
  assert.equal(strictRes.invalidAssetIds.length, 2);
  const notFoundErr = strictRes.invalidAssetIds.find((e) => e.assetId === 'ast_deadbeef0000');
  const outOfScopeErr = strictRes.invalidAssetIds.find((e) => e.assetId === otherWikiAsset.asset.id);
  assert.equal(notFoundErr?.reason, 'not-found');
  assert.ok((notFoundErr?.suggestions.length ?? 0) > 0, 'must provide closest real assetId suggestions');
  assert.equal(outOfScopeErr?.reason, 'out-of-scope');

  // B. Lenient mode degrades invalid asset:// to empty placeholder slot while materializing valid ones
  const lenientRes = await resolveAndMaterializeSlideAssets(strictHtml, {
    visibleRecords,
    activeWikiId: 'wiki-m2',
    mode: 'lenient',
    materializeAsset: fakeMaterialize,
    getInlineSvg: (id, opts) => assets.getInlineSvg(id, opts),
  });
  assert.equal(lenientRes.changed, true);
  assert.deepEqual(lenientRes.materializedAssetIds, [pngAlpha.asset.id]);
  assert.ok(lenientRes.warnings.length >= 2);
  assert.match(lenientRes.html, new RegExp(`src="assets/lib-${pngAlpha.asset.id.slice(4)}-`));
  assert.match(lenientRes.html, new RegExp(`data-asset-id="${pngAlpha.asset.id}"`));
  assert.match(lenientRes.html, /data-source="user"/);
  assert.match(lenientRes.html, /<image-slot[^>]*id="s1"[^>]*\btransparent\b/);
  assert.doesNotMatch(lenientRes.html, /asset:\/\//i, 'no raw asset:// URI may remain after lenient resolution');

  // C. Dual-attribute icon expansion, swap, and deleted-asset preservation!
  const iconSlideHtml = `<section>
    <span data-studio-icon="${monoShield.asset.id}" style="display:inline-flex;width:28px;height:28px;color:var(--accent);flex-shrink:0;"></span>
    <span data-studio-icon="${multiBadge.asset.id}" style="width:32px;height:32px;"></span>
    <svg data-studio-icon="${monoRocket.asset.id}" data-studio-icon-applied="${monoShield.asset.id}" style="width:24px;height:24px;color:#fff;"><path d="M0 0h1v1z"/></svg>
    <svg data-studio-icon="ast_999999999999" data-studio-icon-applied="ast_999999999999" data-asset-id="ast_999999999999" viewBox="0 0 24 24" style="width:20px;height:20px;"><path d="M1 1L23 23"/></svg>
    <img data-studio-icon="ast_888888888888" data-studio-icon-applied="ast_888888888888" data-asset-id="ast_888888888888" src="assets/lib-deleted.png" style="width:20px;height:20px;" alt="">
  </section>`;

  const iconRes = await resolveAndMaterializeSlideAssets(iconSlideHtml, {
    visibleRecords,
    activeWikiId: 'wiki-m2',
    mode: 'strict',
    materializeAsset: fakeMaterialize,
    getInlineSvg: (id, opts) => assets.getInlineSvg(id, opts),
  });
  assert.equal(iconRes.invalidAssetIds.length, 0, 'deleted icons with matching applied fingerprint must not fail strict mode');
  assert.equal(iconRes.changed, true);
  assert.ok(iconRes.inlinedIconIds.includes(monoShield.asset.id));
  assert.ok(iconRes.inlinedIconIds.includes(monoRocket.asset.id));
  assert.ok(iconRes.materializedAssetIds.includes(multiBadge.asset.id));
  assert.ok(iconRes.preservedIconIds.includes('ast_999999999999'));
  assert.ok(iconRes.preservedIconIds.includes('ast_888888888888'));

  // Verify tintable shield expanded with currentColor, dual attrs, preserved style
  assert.match(
    iconRes.html,
    new RegExp(
      `<svg[^>]*data-studio-icon="${monoShield.asset.id}"[^>]*data-studio-icon-applied="${monoShield.asset.id}"[^>]*data-asset-id="${monoShield.asset.id}"[^>]*>`,
    ),
  );
  assert.match(iconRes.html, /color:var\(--accent\)/);
  assert.match(iconRes.html, /currentColor/);

  // Verify multicolor SVG expanded as <img> with object-fit:contain
  assert.match(
    iconRes.html,
    new RegExp(
      `<img[^>]*data-studio-icon="${multiBadge.asset.id}"[^>]*data-studio-icon-applied="${multiBadge.asset.id}"[^>]*src="assets/lib-${multiBadge.asset.id.slice(4)}-`,
    ),
  );

  // Verify swapped icon (rocket != shield applied) got rocket path and updated data-studio-icon-applied
  assert.match(
    iconRes.html,
    new RegExp(
      `<svg[^>]*data-studio-icon="${monoRocket.asset.id}"[^>]*data-studio-icon-applied="${monoRocket.asset.id}"[^>]*>.*M4 20l5-5`,
    ),
  );
  assert.doesNotMatch(iconRes.html, /M0 0h1v1z/, 'stale old geometry must be replaced when iconId != appliedId');

  // Verify deleted library icons were 100% preserved untouched!
  assert.match(iconRes.html, /data-studio-icon="ast_999999999999"[^>]*>.*M1 1L23 23/);
  assert.match(iconRes.html, /src="assets\/lib-deleted\.png"/);

  // Verify sanitizeSectionHtml keeps the expanded output completely intact
  const sanitized = sanitizeSectionHtml(iconRes.html);
  assert.match(sanitized, new RegExp(`data-studio-icon-applied="${monoShield.asset.id}"`));
  assert.match(sanitized, /M1 1L23 23/);
  });
});

// ── 4. inspectLibraryAssets: single-flight dedup & zero image/svg+xml leakage ──

test('inspectLibraryAssets deduplicates concurrent Vision calls via single-flight and never leaks image/svg+xml', async () => {
  await withIsolatedAssetRoot(async () => {
  clearInspectLibraryInFlightForTests();
  const assets = new AssetLibraryService({ idleSweepDelayMs: 0 });
  await assets.init();

  const screenshot = await assets.ingestBytes({
    name: 'console-ui.png',
    bytes: makeMinimalPng(1440, 900, { alpha: false, seed: 55 }),
    kind: 'product',
    scope: 'global',
  });
  const svgIcon = await assets.ingestBytes({
    name: 'shield-inspect.svg',
    svgText: MONO_SHIELD_SVG,
    kind: 'icon',
    scope: 'global',
  });

  let visionCallCount = 0;
  let cacheWriteCount = 0;
  const mockVisionAnalyzer = async () => {
    visionCallCount += 1;
    await new Promise((r) => setTimeout(r, 40));
    return {
      screenTitle: '控制中心首页',
      visibleControls: ['新建项目', '模型设置'],
      suggestedStepHint: '点击右上角模型设置完成配置',
      candidateRegions: [{ label: '模型设置', box: [0.82, 0.06, 0.12, 0.05] as [number, number, number, number] }],
    };
  };

  const makeCtx = () => ({
    visibleRecords: assets.getVisibleRecordsForWiki(null),
    activeWikiId: null,
    engine: 'builtin' as const,
    visionEnabled: true,
    hasBuiltinApiKey: true,
    visionAnalyzer: mockVisionAnalyzer,
    cacheVisionSummary: async (sha256: string, summary: StudioMediaVisionSummary) => {
      cacheWriteCount += 1;
      await assets.cacheVisionSummaryBySha256(sha256, summary);
    },
  });

  // Launch 3 concurrent calls for the same screenshot + SVG icon
  const [r1, r2, r3] = await Promise.all([
    inspectLibraryAssets(
      { assetIds: [screenshot.asset.id, svgIcon.asset.id], extractUiRegions: true, includeRawImages: true },
      makeCtx(),
    ),
    inspectLibraryAssets(
      { assetIds: [screenshot.asset.id, svgIcon.asset.id], extractUiRegions: true, includeRawImages: true },
      makeCtx(),
    ),
    inspectLibraryAssets(
      { assetIds: [screenshot.asset.id, svgIcon.asset.id], extractUiRegions: true, includeRawImages: true },
      makeCtx(),
    ),
  ]);

  assert.equal(visionCallCount, 1, 'single-flight must coalesce concurrent Vision calls by contentHash');
  assert.equal(cacheWriteCount, 1, 'single-flight must persist cache once without write races');

  for (const res of [r1, r2, r3]) {
    assert.equal(res.ok, true);
    assert.equal(res.items.length, 2);
    const shotItem = res.items.find((i) => i.assetId === screenshot.asset.id)!;
    const svgItem = res.items.find((i) => i.assetId === svgIcon.asset.id)!;
    assert.equal(shotItem.delivery, 'vision-summary');
    assert.equal(shotItem.visionSummary?.screenTitle, '控制中心首页');
    assert.equal(shotItem.visionSummary?.candidateRegions?.length, 1);

    assert.equal(svgItem.delivery, 'svg-spec');
    assert.equal(svgItem.svgTintable, true);
    assert.equal(svgItem.svgSpec?.isSimpleVector, true);

    // Hard red-line check: ZERO image/svg+xml in inlineImages!
    assert.ok(res.inlineImages.length === 1, 'only raster image may be attached as inlineImage');
    assert.equal(res.inlineImages[0].mimeType, 'image/png');
    assert.ok(
      res.inlineImages.every((img) => (img.mimeType as string) !== 'image/svg+xml'),
      'image/svg+xml must NEVER be sent in inlineImages',
    );
  }

  // Verify persisted to ai-cache AND manifest
  const sha = screenshot.asset.sha256;
  assert.ok(existsSync(assetAiCacheAbsPath(sha)), 'ai-cache json must exist on disk');
  const fromDiskCache = await readAssetAiCacheVisionSummary(sha);
  assert.equal(fromDiskCache?.screenTitle, '控制中心首页');

  // Reload service from disk and verify 4th inspect hits cache with 0 Vision calls
  await assets.reloadFromDisk();
  const r4 = await inspectLibraryAssets(
    { assetIds: [screenshot.asset.id], extractUiRegions: true },
    makeCtx(),
  );
  assert.equal(visionCallCount, 1, 'subsequent inspect must hit persistent cache');
  assert.equal(r4.items[0]?.cached, true);
  assert.equal(r4.items[0]?.visionSummary?.screenTitle, '控制中心首页');

  // CLI engine mode: SVG still NEVER produces image/svg+xml; raster delivers safe inline-image
  const cliRes = await inspectLibraryAssets(
    { assetIds: [svgIcon.asset.id, screenshot.asset.id], includeRawImages: true },
    {
      visibleRecords: assets.getVisibleRecordsForWiki(null),
      activeWikiId: null,
      engine: 'antigravity-cli',
    },
  );
  assert.equal(cliRes.ok, true);
  assert.equal(cliRes.items[0]?.delivery, 'svg-spec');
  assert.ok(cliRes.inlineImages.every((img) => (img.mimeType as string) !== 'image/svg+xml'));

  // Builtin text-only model (visionEnabled: false) degrades cleanly with visionUnavailable: true
  const extraPng = await assets.ingestBytes({
    name: 'uninspected.png',
    bytes: makeMinimalPng(800, 600, { alpha: false, seed: 77 }),
    kind: 'product',
    scope: 'global',
  });
  const noVisionRes = await inspectLibraryAssets(
    {
      assetIds: [extraPng.asset.id, screenshot.asset.id, svgIcon.asset.id, extraPng.asset.id, 'ast_000000000001', 'ast_000000000002'],
      extractUiRegions: true,
    },
    {
      visibleRecords: assets.getVisibleRecordsForWiki(null),
      activeWikiId: null,
      engine: 'builtin',
      visionEnabled: false,
      hasBuiltinApiKey: false,
    },
  );
  assert.equal(noVisionRes.ok, true);
  assert.equal(noVisionRes.visionUnavailable, true);
  assert.ok(noVisionRes.items.length + (noVisionRes.missingIds?.length ?? 0) <= 4, 'must cap at 4 assetIds');
  });
});

// ── 5. slideOutlineSpecHash backward compatibility ───────────────────────────

test('slideOutlineSpecHash preserves exact legacy hash when assetRefs is absent or empty and changes when non-empty', () => {
  const baseSlide: StudioOutlineSlide = {
    id: 'slide-1',
    chapter: '产品亮点',
    title: '毫秒级检索引擎',
    layoutId: 'auto',
    conclusion: '本地零延迟召回真实素材',
    pointsMarkdown: '- 权重检索\n- 作用域隔离',
    visualBrief: '展示工作台截图',
    speakerIntent: '强调零云端依赖',
    budgetSec: 45,
  };

  const hashWithout = slideOutlineSpecHash('cobalt-white', baseSlide);
  const hashEmpty = slideOutlineSpecHash('cobalt-white', { ...baseSlide, assetRefs: [] });
  assert.equal(hashEmpty, hashWithout, 'empty assetRefs must keep 100% identical legacy hash');

  const hashWithRef = slideOutlineSpecHash('cobalt-white', {
    ...baseSlide,
    assetRefs: [{ assetId: 'ast_112233445566', role: 'screenshot', required: true }],
  });
  assert.notEqual(hashWithRef, hashWithout, 'non-empty assetRefs must change outlineSpecHash');

  const hashWithChangedRole = slideOutlineSpecHash('cobalt-white', {
    ...baseSlide,
    assetRefs: [{ assetId: 'ast_112233445566', role: 'hero', required: true }],
  });
  assert.notEqual(hashWithChangedRole, hashWithRef);
});

// ── 6. Template publishing strips external asset IDs while keeping SVGs & images ──

test('stripExternalAssetAttributes and saveCustomStylePackage strip data-asset-id and data-studio-icon(-applied) while keeping visuals', async () => {
  const rawHtml = `<section class="slide">
    <image-slot id="hero" src="assets/lib-abc123-deadbeef.png" data-asset-id="ast_abc123000000" data-source="user"></image-slot>
    <svg data-studio-icon="ast_ico111222333" data-studio-icon-applied="ast_ico111222333" data-asset-id="ast_ico111222333" viewBox="0 0 24 24" style="width:24px;height:24px;color:var(--accent);"><path fill="currentColor" d="M2 2h20v20H2z"/></svg>
  </section>`;

  const stripped = stripExternalAssetAttributes(rawHtml);
  assert.doesNotMatch(stripped, /data-asset-id|data-studio-icon/i);
  assert.match(stripped, /src="assets\/lib-abc123-deadbeef\.png"/);
  assert.match(stripped, /<svg[^>]*viewBox="0 0 24 24"/);
  assert.match(stripped, /M2 2h20v20H2z/);

  const customStylesDir = path.join(tempRoot, 'custom-styles');
  const srcAssetsDir = path.join(tempRoot, 'tpl-src-assets');
  await mkdir(srcAssetsDir, { recursive: true });
  await writeFile(path.join(srcAssetsDir, 'lib-abc123-deadbeef.png'), makeMinimalPng(200, 120));

  setCustomStylesRoot(customStylesDir);
  const catalog = saveCustomStylePackage({
    styleId: 'm2-clean-template',
    name: 'M2 清洗测试模板',
    vibe: '极简测试',
    suitableFor: '测试',
    accentColor: '#1A56C2',
    pageBg: '#FFFFFF',
    styleMd: '# Test Style',
    shellHtml: `<section class="slide"><img src="assets/lib-abc123-deadbeef.png" data-asset-id="ast_abc123000000" alt=""><!-- CONTENT_AREA --></section>`,
    layouts: [
      {
        meta: { id: 'hero', name: '主视觉', usage: '主视觉', capacity: '中', images: '1' },
        sectionHtml: rawHtml,
      },
    ],
    sourceAssetsDir: srcAssetsDir,
  });

  const layoutsHtml = await readFile(path.join(customStylesDir, catalog.id, 'layouts.html'), 'utf8');
  const shellHtml = await readFile(path.join(customStylesDir, catalog.id, 'shell.html'), 'utf8');
  assert.doesNotMatch(layoutsHtml, /data-asset-id|data-studio-icon/i);
  assert.doesNotMatch(shellHtml, /data-asset-id|data-studio-icon/i);
  assert.match(layoutsHtml, /assets\/lib-abc123-deadbeef\.png/);
  assert.match(layoutsHtml, /M2 2h20v20H2z/);
  assert.ok(existsSync(path.join(customStylesDir, catalog.id, 'assets', 'lib-abc123-deadbeef.png')));
});

// ── 7. Showcase assetRefs routing, point edit asset://, and pre-compile materialization ──

test('studio-showcase collects slideSpec.assetRefs, resolves asset:// in pointShowcaseEditArgs, and materializes before compile', async () => {
  const libScreen = makeRecord({
    id: 'ast_face12345678',
    name: '设置向导界面',
    kind: 'product',
    scope: 'project',
    wikiId: 'wiki-sc',
    width: 1600,
    height: 900,
    aspectRatio: Number((1600 / 900).toFixed(4)),
    visionSummary: {
      contentHash: 'face12345678aaaa',
      analyzedAt: '2026-12-30T00:00:00.000Z',
      width: 1600,
      height: 900,
      screenTitle: '设置向导',
      visibleControls: ['保存配置', '测试连接'],
      suggestedStepHint: '点击保存配置完成连接',
      candidateRegions: [{ label: '保存配置', box: [0.78, 0.84, 0.14, 0.08] }],
    },
  });

  const libAltScreen = makeRecord({
    id: 'ast_beef87654321',
    name: '新版监控台',
    kind: 'product',
    scope: 'global',
    width: 1440,
    height: 900,
  });

  const slideSpec: StudioOutlineSlide = {
    id: 's1',
    chapter: '快速上手',
    title: '完成基础模型配置',
    layoutId: 'auto',
    conclusion: '三步完成模型接入',
    pointsMarkdown: '1. 点击【保存配置】按钮',
    visualBrief: '展示设置向导界面截图',
    speakerIntent: '演示首次配置',
    budgetSec: 40,
    archetype: 'ui-walkthrough',
    assetRefs: [{ assetId: libScreen.id, role: 'screenshot', required: true }],
  };

  const project: StudioProject = {
    id: 'studio-showcase-m2',
    title: 'M2 Showcase Test',
    phase: 'outline',
    createdAt: '2026-12-30T00:00:00.000Z',
    updatedAt: '2026-12-30T00:00:00.000Z',
    deckVersion: 1,
    wikiId: 'wiki-sc',
    brief: { background: '', notes: '', files: [] },
    uploadedImages: [],
    outline: {
      projectName: 'M2 Showcase Test',
      playbookId: 'user-manual',
      audience: '新用户',
      positioning: '快速入门',
      coreBase: '',
      boundaries: [],
      styleId: 'cobalt-white',
      brandName: 'Auro',
      talkSec: 300,
      qaSec: 0,
      slides: [slideSpec],
    },
    slides: [],
    messages: [],
    revisions: {},
  };

  // collectProjectMedia merges unmaterialized assetRefs as asset://<id> with library metadata
  const collected = collectProjectMedia(project, slideSpec, [libScreen, libAltScreen]);
  assert.equal(collected.length, 1);
  assert.equal(collected[0].asset, `asset://${libScreen.id}`);
  assert.equal(collected[0].width, 1600);
  assert.equal(collected[0].visionSummary?.screenTitle, '设置向导');

  // planShowcaseRoute picks up the assetRef even when project.uploadedImages is empty
  const route = planShowcaseRoute(project, 0, slideSpec, { libraryRecords: [libScreen, libAltScreen] });
  assert.ok(route && route.kind === 'walkthrough');
  assert.equal(route.media.asset, `asset://${libScreen.id}`);

  // generateShowcaseSlideFromRoute materializes asset:// BEFORE compileShowcasePage runs sanitizeSectionHtml!
  const generated = await generateShowcaseSlideFromRoute({
    route,
    outline: project.outline!,
    slideIndex: 0,
    slideSpec,
    brief: project.brief,
    project,
    visibleRecords: [libScreen, libAltScreen],
    materializeAsset: async (id) => {
      const rec = id === libScreen.id ? libScreen : id === libAltScreen.id ? libAltScreen : null;
      if (!rec) return null;
      return { assetRelPath: `assets/lib-${rec.id.slice(4)}-00001111.png`, asset: rec };
    },
    askJson: async () => ({
      chrome: 'macos',
      windowTitle: '设置向导',
      urlText: '',
      markers: [{ num: 1, label: '保存配置', regionIdx: 0, anchor: 'top-left' }],
      steps: [{ num: 1, action: '点击【保存配置】完成连接', menuPath: [], keys: [], expected: '提示已保存' }],
      noticeTone: 'none',
      noticeText: '',
    }),
  });
  assert.match(generated.sectionHtml, /assets\/lib-face12345678-00001111\.png/);
  assert.doesNotMatch(generated.sectionHtml, /asset:\/\//i);

  // resolveProjectMediaMeta recognizes asset:// both before and after materialization
  const metaUnmat = resolveProjectMediaMeta(project, `asset://${libAltScreen.id}`, [libScreen, libAltScreen]);
  assert.equal(metaUnmat.asset, `asset://${libAltScreen.id}`);
  assert.equal(metaUnmat.assetWidth, 1440);

  // pointShowcaseEditArgs recognizes asset://<id> zero-LLM swap on window/ui-callout
  const compiledSlide = {
    id: 's1',
    layoutId: 'auto',
    chapter: slideSpec.chapter,
    title: slideSpec.title,
    conclusion: slideSpec.conclusion,
    status: 'done' as const,
    sectionHtml: generated.sectionHtml,
    showcase: generated.showcase,
    budgetSec: 40,
  };
  project.slides = [compiledSlide];
  const pointArgs = pointShowcaseEditArgs(
    compiledSlide,
    {
      slideIndex: 0,
      slideId: 's1',
      label: 'P01 · 窗口',
      snippet: '设置向导',
      blockId: 'b1',
      compositionRevision: generated.showcase.revision,
    },
    `换成 asset://${libAltScreen.id}`,
    project,
  );
  assert.ok(pointArgs);
  assert.deepEqual(pointArgs.operations, [{ op: 'setAsset', asset: `asset://${libAltScreen.id}` }]);

  const editChange = planShowcaseEdit(compiledSlide, pointArgs, project, undefined, {
    libraryRecords: [libScreen, libAltScreen],
  });
  const matSpec = await materializeShowcaseSpecAssets(editChange.spec, {
    project,
    visibleRecords: [libScreen, libAltScreen],
    materializeAsset: async (id) =>
      id === libAltScreen.id
        ? { assetRelPath: 'assets/lib-beef87654321-22223333.png', asset: libAltScreen }
        : null,
  });
  const recompiled = compileShowcasePage({
    styleId: 'cobalt-white',
    projectName: project.title,
    brandName: 'Auro',
    slideIndex: 0,
    totalSlides: 1,
    slideId: 's1',
    chapter: slideSpec.chapter,
    title: editChange.title,
    conclusion: editChange.conclusion,
    revision: generated.showcase.revision + 1,
    spec: matSpec.spec,
  });
  assert.match(recompiled.sectionHtml, /assets\/lib-beef87654321-22223333\.png/);
  assert.doesNotMatch(recompiled.sectionHtml, /asset:\/\//i);
  assert.equal(SHOWCASE_RENDERER_VERSION, 'showcase.v1');

  // Verify collectProjectMedia reuses already-materialized uploadedImage without duplicating it
  project.uploadedImages = [
    {
      id: 'img-lib-face',
      name: libScreen.name,
      assetRelPath: 'assets/lib-face12345678-00001111.png',
      origin: 'library',
      sourceAssetId: libScreen.id,
      width: 1600,
      height: 900,
    },
  ];
  const dedupCollected = collectProjectMedia(project, slideSpec, [libScreen, libAltScreen]);
  assert.equal(dedupCollected.length, 1);
  assert.equal(dedupCollected[0].asset, 'assets/lib-face12345678-00001111.png');
  assert.equal(dedupCollected[0].visionSummary?.screenTitle, '设置向导', 'merges fresher library visionSummary');

  // Verify pointShowcaseEditArgs supports asset:// on bento-showcase cell-1
  const bentoCompiled = compileShowcasePage({
    styleId: 'cobalt-white',
    projectName: project.title,
    brandName: 'Auro',
    slideIndex: 0,
    totalSlides: 1,
    slideId: 's-bento',
    chapter: '特性',
    title: '核心特性矩阵',
    conclusion: '全链路能力',
    revision: 1,
    spec: {
      version: SHOWCASE_RENDERER_VERSION,
      layout: 'full',
      blocks: [
        {
          id: 'b1',
          kind: 'bento-showcase',
          preset: 'mosaic-4',
          cells: [
            { title: '特性一', caption: '说明一' },
            { title: '特性二', caption: '说明二' },
          ],
        },
      ],
    },
  });
  const bentoSlide = {
    id: 's-bento',
    layoutId: 'auto',
    chapter: '特性',
    title: '核心特性矩阵',
    conclusion: '全链路能力',
    status: 'done' as const,
    sectionHtml: bentoCompiled.sectionHtml,
    showcase: bentoCompiled.showcase,
    budgetSec: 40,
  };
  const bentoPointArgs = pointShowcaseEditArgs(
    bentoSlide,
    {
      slideIndex: 0,
      slideId: 's-bento',
      label: 'P01 · 第 1 格',
      snippet: '特性一',
      blockId: 'b1',
      partId: 'cell-1',
      compositionRevision: bentoCompiled.showcase.revision,
    },
    `把这里替换为 asset://${libAltScreen.id}`,
    project,
  );
  assert.ok(bentoPointArgs);
  assert.deepEqual(bentoPointArgs.operations, [
    { op: 'updateCell', cellIndex: 1, asset: `asset://${libAltScreen.id}` },
  ]);
});

// ── 8. replaceSlideIconInHtml & StudioService.replaceSlideIcon + undo ────────

test('replaceSlideIconInHtml & StudioService.replaceSlideIcon preserve inline style, update dual attrs, and support undo', async () => {
  await withIsolatedAssetRoot(async () => {
  const assets = new AssetLibraryService({ idleSweepDelayMs: 0 });
  await assets.init();

  const shield = await assets.ingestBytes({
    name: 'shield-icon.svg',
    svgText: MONO_SHIELD_SVG,
    kind: 'icon',
    scope: 'global',
    iconColorMode: 'monochrome',
    tags: ['安全'],
  });
  const rocket = await assets.ingestBytes({
    name: 'rocket-icon.svg',
    svgText: MONO_ROCKET_SVG,
    kind: 'icon',
    scope: 'global',
    iconColorMode: 'monochrome',
    tags: ['加速'],
  });
  const pngIcon = await assets.ingestBytes({
    name: 'color-icon.png',
    bytes: makeMinimalPng(64, 64, { alpha: true, seed: 7 }),
    kind: 'icon',
    scope: 'global',
  });
  const otherWikiIcon = await assets.ingestBytes({
    name: 'other-wiki-icon.svg',
    svgText: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect x="3" y="3" width="18" height="18" fill="#111"/></svg>`,
    kind: 'icon',
    scope: 'project',
    wikiId: 'wiki-restricted',
  });

  // Pure HTML helper: replace hand-drawn <svg> by elementPath (string AND child <path> resolving enclosing <svg>)
  const initialSection = `<section data-slide-id="s1"><div class="card"><svg viewBox="0 0 24 24" style="width:28px;height:28px;color:#E11D48;flex-shrink:0;"><circle cx="12" cy="12" r="8"/></svg><h3>标题</h3></div></section>`;
  const rocketRec = assets.getRecord(rocket.asset.id)!;
  const shieldRec = assets.getRecord(shield.asset.id)!;
  const pngRec = assets.getRecord(pngIcon.asset.id)!;

  // Reject non-icon target (<h3> at [0, 1])
  await assert.rejects(
    replaceSlideIconInHtml(initialSection, [0, 1], shieldRec, {
      materializeAsset: async () => null,
      getInlineSvg: (id, opts) => assets.getInlineSvg(id, opts),
    }),
    /不是可替换的图标节点/,
  );

  const afterHandDrawnSwap = await replaceSlideIconInHtml(initialSection, '0,0', shieldRec, {
    materializeAsset: async () => null,
    getInlineSvg: (id, opts) => assets.getInlineSvg(id, opts),
  });
  assert.match(afterHandDrawnSwap, new RegExp(`data-studio-icon="${shieldRec.id}"`));
  assert.match(afterHandDrawnSwap, new RegExp(`data-studio-icon-applied="${shieldRec.id}"`));
  assert.match(afterHandDrawnSwap, /width:28px;height:28px;color:#E11D48;flex-shrink:0;/);
  assert.doesNotMatch(afterHandDrawnSwap, /<circle\b/);

  // Replace managed SVG icon with raster PNG icon -> becomes <img> keeping dimensions & object-fit:contain
  const afterPngSwap = await replaceSlideIconInHtml(
    afterHandDrawnSwap,
    { iconId: shieldRec.id },
    pngRec,
    {
      materializeAsset: async () => ({ assetRelPath: 'assets/lib-color-icon.png', asset: pngRec }),
      getInlineSvg: (id, opts) => assets.getInlineSvg(id, opts),
    },
  );
  assert.match(afterPngSwap, /<img\b/);
  assert.match(afterPngSwap, /src="assets\/lib-color-icon\.png"/);
  assert.match(afterPngSwap, /width:28px;height:28px;color:#E11D48;flex-shrink:0;object-fit:contain;/);
  assert.match(afterPngSwap, new RegExp(`data-studio-icon-applied="${pngRec.id}"`));

  // End-to-end StudioService.replaceSlideIcon + pushRevision + undo + bridge methods
  const studio = new StudioService({ assets });
  const project: StudioProject = {
    id: 'studio-icon-rpc-test',
    title: 'Icon RPC Test',
    phase: 'ready',
    createdAt: '2026-12-30T00:00:00.000Z',
    updatedAt: '2026-12-30T00:00:00.000Z',
    deckVersion: 1,
    brief: { background: '', notes: '', files: [] },
    outline: {
      projectName: 'Icon RPC Test',
      audience: '团队',
      positioning: '测试',
      coreBase: '',
      boundaries: [],
      styleId: 'cobalt-white',
      brandName: 'Auro',
      talkSec: 180,
      qaSec: 0,
      slides: [
        {
          id: 's1',
          chapter: '概览',
          title: '安全与加速',
          layoutId: 'auto',
          conclusion: '测试结论',
          pointsMarkdown: '- 图标替换',
          visualBrief: '图标',
          speakerIntent: '',
          budgetSec: 60,
        },
      ],
    },
    slides: [
      {
        id: 's1',
        layoutId: 'auto',
        chapter: '概览',
        title: '安全与加速',
        conclusion: '测试结论',
        status: 'done',
        sectionHtml: afterHandDrawnSwap,
        budgetSec: 60,
      },
    ],
    messages: [],
    revisions: {},
  };
  await saveStudioProject(project);
  await writeDeckHtmlFromProject(project);
  studio['project'] = project;

  // Guard: mismatched expectedStudioId rejects
  await assert.rejects(
    studio.replaceSlideIcon(0, { elementPath: [0, 0] }, rocketRec.id, 'wrong-studio-id'),
    /当前方案已切换/,
  );

  // Guard: out-of-scope project icon rejects
  await assert.rejects(
    studio.replaceSlideIcon(0, { elementPath: [0, 0] }, otherWikiIcon.asset.id, project.id),
    /不存在或超出当前项目可见范围/,
  );

  // Valid zero-LLM RPC replacement
  await studio.replaceSlideIcon(0, { elementPath: [0, 0], iconId: shieldRec.id }, rocketRec.id, project.id);
  assert.match(project.slides[0].sectionHtml, new RegExp(`data-studio-icon="${rocketRec.id}"`));
  assert.match(project.slides[0].sectionHtml, new RegExp(`data-studio-icon-applied="${rocketRec.id}"`));
  assert.match(project.slides[0].sectionHtml, /color:#E11D48/);
  assert.equal(project.revisions['s1']?.length, 1, 'must push undoable revision');
  const deckOnDisk = await readFile(studioDeckHtmlPath(project.id), 'utf8');
  assert.match(deckOnDisk, new RegExp(`data-studio-icon-applied="${rocketRec.id}"`));

  // Undo restores previous shield icon cleanly!
  const undone = await studio.undoSlide(0);
  assert.equal(undone, true);
  assert.match(project.slides[0].sectionHtml, new RegExp(`data-studio-icon-applied="${shieldRec.id}"`));

  // Bridge methods on StudioService work end-to-end
  const searchRes = await studio.searchVisibleAssets({ query: '安全', kind: 'icon' }, project);
  assert.equal(searchRes.hits[0]?.assetId, shieldRec.id);
  const dynSummary = await studio.getVisibleDynamicAssetSummary(project);
  assert.match(dynSummary, /可用资源库/);
  const matRes = await studio.resolveAndMaterializeSlideHtml(
    project,
    `<section><span data-studio-icon="${rocketRec.id}" style="width:20px;height:20px;"></span></section>`,
    'strict',
  );
  assert.deepEqual(matRes.inlinedIconIds, [rocketRec.id]);
  const inspectRes = await studio.inspectVisibleAssets(
    { assetIds: [rocketRec.id] },
    { project, engine: 'antigravity-cli' },
  );
  assert.equal(inspectRes.items[0]?.delivery, 'svg-spec');
  assert.equal(inspectRes.inlineImages.length, 0);
  assert.ok(existsSync(assetBlobAbsPath(rocketRec.sha256, 'svg')));
  });
});
