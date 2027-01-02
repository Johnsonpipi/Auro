import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import * as vm from 'node:vm';
import { deflateSync } from 'node:zlib';
import { parseFragment, type DefaultTreeAdapterTypes } from 'parse5';
import ts from 'typescript';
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
import type { AgentMessage, AgentTurnResult } from './llm-agent';
import {
  getXmlLocalName,
  sanitizeSectionHtml,
  saveCustomStylePackage,
  setCustomStylesRoot,
  stripExternalAssetAttributes,
} from './ppt-styles';
import {
  buildAgentSystemPrompt,
  buildCliSystemPrompt,
  buildInitialUserContextParts,
  clearRedactedHtmlCache,
  formatRefTargetContextBlock,
  getActiveStudioAgentTools,
  invalidateStudioAgentSession,
  redactBulkySlideHtml,
  restoreRedactedSlideHtml,
  runStudioAgent,
  type StudioAgentHost,
  type StudioAgentRunParams,
} from './studio-agent';
import {
  buildSlidePromptParts,
  canUseFixedFrameForSlide,
  generateStudioSlide,
} from './studio-ai';
import { isReadOnlyStudioTool, startStudioMcpServer } from './studio-mcp';
import {
  inferAssetRoleHintForAsset,
  inferAssetRoleHintFromPrompt,
  StudioService,
} from './studio-service';
import { compileShowcasePage } from './studio-showcase/compile';
import {
  materializeShowcaseSpecAssets,
  planShowcaseEdit,
  pointShowcaseEditArgs,
  resolveProjectMediaMeta,
} from './studio-showcase/edit';
import {
  collectProjectMedia,
  generateShowcaseSlideFromRoute,
  planShowcaseRoute,
} from './studio-showcase/route';
import { SHOWCASE_RENDERER_VERSION } from './studio-showcase/types';
import { slideOutlineSpecHash } from './studio-slide-jobs';
import {
  ensureDeckScaffold,
  renderDeckHtmlFromProject,
  saveStudioProject,
  studioDeckHtmlPath,
  writeDeckHtmlFromProject,
} from './studio-store';
import type {
  DeckBrief,
  LibraryAssetRecord,
  StudioAssetRef,
  StudioHubAttachment,
  StudioMediaVisionSummary,
  StudioOutline,
  StudioOutlineSlide,
  StudioProject,
  StudioSlide,
} from './types';

// ── Shared synthetic fixtures & isolated environment helpers ─────────────────

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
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
  const seed = opts?.seed ?? 17;
  const rawScanline = opts?.alpha
    ? Buffer.from([0, (seed * 37) & 0xff, (seed * 73) & 0xff, (seed * 113) & 0xff, 200])
    : Buffer.from([0, (seed * 37) & 0xff, (seed * 73) & 0xff, (seed * 113) & 0xff]);
  const idat = deflateSync(rawScanline);
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

const MONO_SHIELD_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="#1A56C2" d="M12 2L4 5v6c0 5.5 3.4 10.6 8 12 4.6-1.4 8-6.5 8-12V5l-8-3z"/></svg>`;
const MONO_ROCKET_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path stroke="#0F172A" stroke-width="2" fill="none" d="M4 20l5-5m11-11c-4 0-8 2-11 5l4 4c3-3 5-7 5-11z"/></svg>`;
const MONO_CLOUD_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="#1A56C2" d="M6 19h12a4 4 0 0 0 .8-7.9A5.5 5.5 0 0 0 8.2 9.4 3.5 3.5 0 0 0 6 19z"/></svg>`;
const MULTICOLOR_BADGE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><circle cx="24" cy="24" r="20" fill="#2563EB"/><path fill="#F59E0B" d="M16 24l6 6 10-12"/></svg>`;
const MULTICOLOR_LOGO_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect x="4" y="4" width="56" height="56" rx="12" fill="#2563EB"/><path fill="#F59E0B" d="M20 34l8 8 16-20"/></svg>`;

function sha256Hex(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex');
}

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

function makeSyntheticRecord(index: number, overrides?: Partial<LibraryAssetRecord>): LibraryAssetRecord {
  const hex = index.toString(16).padStart(12, '0');
  const id = overrides?.id ?? `ast_${hex}`;
  const kind =
    overrides?.kind ??
    (index % 5 === 0 ? 'logo' : index % 5 === 1 ? 'product' : index % 5 === 2 ? 'icon' : index % 5 === 3 ? 'photo' : 'illustration');
  const scope = overrides?.scope ?? (index % 2 === 0 ? 'global' : 'project');
  const ext = overrides?.ext ?? (kind === 'icon' ? 'svg' : 'png');
  return makeRecord({
    id,
    name: overrides?.name ?? `资产素材_${index}`,
    originalFileName: overrides?.originalFileName ?? `asset_${index}.${ext}`,
    kind,
    scope,
    wikiId: overrides?.wikiId !== undefined ? overrides.wikiId : scope === 'project' ? 'wiki-alpha' : null,
    tags: overrides?.tags ?? [`标签${index % 15}`, kind === 'product' ? '工作台' : '品牌'],
    description: overrides?.description ?? `第 ${index} 号企业演示资产描述，覆盖多场景汇报与产品展示用途`,
    sha256: overrides?.sha256 ?? hex.padEnd(64, 'b'),
    ext,
    sizeBytes: 2048,
    width: 1920,
    height: 1080,
    aspectRatio: 1.7778,
    iconColorMode: ext === 'svg' ? 'monochrome' : undefined,
    svgMeta:
      ext === 'svg'
        ? { viewBox: '0 0 24 24', isSimpleVector: true, isMonochrome: true, hasComplexFeatures: false }
        : undefined,
    usageCount: index % 7,
    ...overrides,
  });
}

function makeProject(
  id: string,
  opts?: { wikiId?: string; slides?: StudioSlide[]; outline?: StudioOutline },
): StudioProject {
  const now = '2026-12-30T00:00:00.000Z';
  return {
    id,
    title: '企业数据安全平台方案',
    phase: opts?.slides?.length ? 'ready' : 'intake',
    createdAt: now,
    updatedAt: now,
    deckVersion: 1,
    ...(opts?.wikiId ? { wikiId: opts.wikiId } : {}),
    brief: {
      background: '面向政企 CIO 的年度汇报',
      notes: '核心关注私有化安全与真实产品工作台体验',
      files: [{ name: '产品介绍.md', chars: 120, text: '产品介绍：Auro 私有化数据安全平台提供统一工作台、审计与权限治理。' }],
    },
    outline: opts?.outline,
    slides: opts?.slides ?? [],
    messages: [],
    revisions: {},
  };
}

function getLastToolResults(messages: AgentMessage[]) {
  const last = messages[messages.length - 1];
  return last && last.role === 'tool' ? last.results : [];
}

function makeHost(project: StudioProject, overrides?: Partial<StudioAgentHost>): StudioAgentHost {
  return {
    project,
    saveProject: async () => {},
    writeDeckAndSyncCanvas: async () => {},
    pushRevision: (slide, reason) => {
      (project.revisions[slide.id] ??= []).push({
        revId: `rev-${Date.now()}`,
        createdAt: new Date().toISOString(),
        reason,
        layoutId: slide.layoutId,
        sectionHtml: slide.sectionHtml,
      });
    },
    focusSlide: () => {},
    setProgress: () => {},
    emitStateChanged: async () => {},
    inspectDeck: async () => ({
      report: {
        checkedAt: new Date().toISOString(),
        total: project.slides.length,
        problems: [],
        warnings: [],
        residue: [],
        ok: true,
      },
      slotSizes: {},
    }),
    captureSlideScreenshot: async (slideIndex) => ({
      slideIndex,
      slideLabel: `P${String(slideIndex + 1).padStart(2, '0')}`,
      width: 64,
      height: 36,
      mimeType: 'image/jpeg',
      base64Jpeg: makeMinimalPng(64, 36).toString('base64'),
    }),
    generateSlotImages: async () => ({ generated: 0, skippedUser: 0 }),
    generateSingleSlideFromSpec: async ({ slideSpec }) => ({
      sectionHtml: `<section data-layout="${slideSpec.layoutId}"><h1>${slideSpec.title}</h1></section>`,
    }),
    ...overrides,
  };
}

type CapturedAgentCall = { userPrompt: string; assetRefs?: StudioAssetRef[] };

function createCapturingStudio(assets: AssetLibraryService): {
  studio: StudioService;
  recordedCalls: CapturedAgentCall[];
} {
  const recordedCalls: CapturedAgentCall[] = [];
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
  return { studio, recordedCalls };
}

let tempRoot = '';
let envSeq = 0;

async function withIsolatedEnv<T>(
  fn: (ctx: { root: string; assetRoot: string; studioRoot: string }) => Promise<T>,
): Promise<T> {
  envSeq += 1;
  const root = path.join(tempRoot, `case-${envSeq}`);
  const assetRoot = path.join(root, 'assets');
  const studioRoot = path.join(root, 'studio');
  await mkdir(root, { recursive: true });
  const prevAsset = process.env.ASSET_LIB_TEST_ROOT;
  const prevStudio = process.env.STUDIO_TEST_ROOT;
  process.env.ASSET_LIB_TEST_ROOT = assetRoot;
  process.env.STUDIO_TEST_ROOT = studioRoot;
  invalidateAssetManifestCache();
  invalidateStudioAgentSession();
  clearRedactedHtmlCache();
  clearInspectLibraryInFlightForTests();
  try {
    return await fn({ root, assetRoot, studioRoot });
  } finally {
    clearInspectLibraryInFlightForTests();
    invalidateAssetManifestCache();
    invalidateStudioAgentSession();
    clearRedactedHtmlCache();
    if (prevAsset === undefined) delete process.env.ASSET_LIB_TEST_ROOT;
    else process.env.ASSET_LIB_TEST_ROOT = prevAsset;
    if (prevStudio === undefined) delete process.env.STUDIO_TEST_ROOT;
    else process.env.STUDIO_TEST_ROOT = prevStudio;
  }
}

before(async () => {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'auro-asset-pipeline-agent-'));
});

after(async () => {
  clearInspectLibraryInFlightForTests();
  invalidateStudioAgentSession();
  clearRedactedHtmlCache();
  invalidateAssetManifestCache();
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
});

// ═════════════════════════════════════════════════════════════════════════════
// Part 1: Asset Search, Materialization, Vision Single-Flight, Showcase & Icons
// ═════════════════════════════════════════════════════════════════════════════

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

  const res = searchAssetLibrary(records, { query: '私有化安全盾牌', recommendedBg: 'dark' }, 'wiki-alpha');
  assert.equal(res.ok, true);
  assert.equal(res.mode, 'search');
  assert.equal(res.hits[0]?.assetId, 'ast_100000000002');
  assert.equal(res.hits[0]?.svgTintable, true);
  assert.ok(!res.hits.some((h) => h.assetId === 'ast_100000000003'), 'must not leak wiki-beta asset');

  const nameIdx = res.hits.findIndex((h) => h.assetId === 'ast_100000000001');
  const descIdx = res.hits.findIndex((h) => h.assetId === 'ast_100000000004');
  assert.ok(nameIdx >= 0 && descIdx >= 0 && nameIdx < descIdx);

  const browse = searchAssetLibrary(records, { query: '', limit: 10 }, 'wiki-alpha');
  assert.equal(browse.mode, 'browse');
  assert.equal(browse.hits[0]?.assetId, 'ast_100000000005', 'project brand default ranks #1');
  assert.equal(browse.hits[1]?.assetId, 'ast_100000000002', 'project non-default ranks #2');
  assert.equal(browse.hits[2]?.assetId, 'ast_100000000006', 'global high usageCount ranks #3');
  assert.ok(!browse.hits.some((h) => h.assetId === 'ast_100000000003'));

  const page2 = searchAssetLibrary(records, { query: '', limit: 2, offset: 2 }, 'wiki-alpha');
  assert.equal(page2.offset, 2);
  assert.equal(page2.returned, 2);
  assert.equal(page2.hits[0]?.assetId, 'ast_100000000006');
  assert.equal(page2.hasMore, true);
});

test('searchAssetLibrary enforces <=200 chars/hit, <2800 chars total ceiling, and strips paths/raw SVG', () => {
  const verboseRecords: LibraryAssetRecord[] = [];
  for (let i = 0; i < 30; i += 1) {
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

  const byTypo = findClosestAssetIds('ast_7f3a9c210002', visible, 3);
  assert.equal(byTypo.length, 3);
  assert.equal(byTypo[0], 'ast_7f3a9c210001');

  const bySemantic = findClosestAssetIds('ast_shield_icon', visible, 2);
  assert.equal(bySemantic[0], 'ast_7f3a9c210001');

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

  const dynSummary = formatDynamicAssetLibrarySummary(visible, 'wiki-sec');
  assert.match(dynSummary, /当前项目专属 2 项/);
  assert.match(dynSummary, /全局库 2 项/);
  assert.match(dynSummary, /安全/);
  assert.match(dynSummary, /search_asset_library/);
  assert.ok(dynSummary.length < 360, `Dynamic summary too long: ${dynSummary.length}`);
  assert.equal(formatDynamicAssetLibrarySummary([], 'wiki-sec'), '');
});

test('resolveAndMaterializeSlideAssets handles strict rejection, lenient degradation, asset:// materialization, and dual-attribute icon fingerprint', async () => {
  await withIsolatedEnv(async () => {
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

    assert.match(
      iconRes.html,
      new RegExp(
        `<svg[^>]*data-studio-icon="${monoShield.asset.id}"[^>]*data-studio-icon-applied="${monoShield.asset.id}"[^>]*data-asset-id="${monoShield.asset.id}"[^>]*>`,
      ),
    );
    assert.match(iconRes.html, /color:var\(--accent\)/);
    assert.match(iconRes.html, /currentColor/);
    assert.match(
      iconRes.html,
      new RegExp(
        `<img[^>]*data-studio-icon="${multiBadge.asset.id}"[^>]*data-studio-icon-applied="${multiBadge.asset.id}"[^>]*src="assets/lib-${multiBadge.asset.id.slice(4)}-`,
      ),
    );
    assert.match(
      iconRes.html,
      new RegExp(
        `<svg[^>]*data-studio-icon="${monoRocket.asset.id}"[^>]*data-studio-icon-applied="${monoRocket.asset.id}"[^>]*>.*M4 20l5-5`,
      ),
    );
    assert.doesNotMatch(iconRes.html, /M0 0h1v1z/, 'stale old geometry must be replaced when iconId != appliedId');
    assert.match(iconRes.html, /data-studio-icon="ast_999999999999"[^>]*>.*M1 1L23 23/);
    assert.match(iconRes.html, /src="assets\/lib-deleted\.png"/);

    const sanitized = sanitizeSectionHtml(iconRes.html);
    assert.match(sanitized, new RegExp(`data-studio-icon-applied="${monoShield.asset.id}"`));
    assert.match(sanitized, /M1 1L23 23/);
    assets.shutdown();
  });
});

test('inspectLibraryAssets deduplicates concurrent Vision calls via single-flight and never leaks image/svg+xml', async () => {
  await withIsolatedEnv(async () => {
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
      await new Promise((r) => setTimeout(r, 15));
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

      assert.ok(res.inlineImages.length === 1, 'only raster image may be attached as inlineImage');
      assert.equal(res.inlineImages[0].mimeType, 'image/png');
      assert.ok(
        res.inlineImages.every((img) => (img.mimeType as string) !== 'image/svg+xml'),
        'image/svg+xml must NEVER be sent in inlineImages',
      );
    }

    const sha = screenshot.asset.sha256;
    assert.ok(existsSync(assetAiCacheAbsPath(sha)), 'ai-cache json must exist on disk');
    const fromDiskCache = await readAssetAiCacheVisionSummary(sha);
    assert.equal(fromDiskCache?.screenTitle, '控制中心首页');

    await assets.reloadFromDisk();
    const r4 = await inspectLibraryAssets({ assetIds: [screenshot.asset.id], extractUiRegions: true }, makeCtx());
    assert.equal(visionCallCount, 1, 'subsequent inspect must hit persistent cache');
    assert.equal(r4.items[0]?.cached, true);
    assert.equal(r4.items[0]?.visionSummary?.screenTitle, '控制中心首页');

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
    assets.shutdown();
  });
});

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

  const collected = collectProjectMedia(project, slideSpec, [libScreen, libAltScreen]);
  assert.equal(collected.length, 1);
  assert.equal(collected[0].asset, `asset://${libScreen.id}`);
  assert.equal(collected[0].width, 1600);
  assert.equal(collected[0].visionSummary?.screenTitle, '设置向导');

  const route = planShowcaseRoute(project, 0, slideSpec, { libraryRecords: [libScreen, libAltScreen] });
  assert.ok(route && route.kind === 'walkthrough');
  assert.equal(route.media.asset, `asset://${libScreen.id}`);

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

  const metaUnmat = resolveProjectMediaMeta(project, `asset://${libAltScreen.id}`, [libScreen, libAltScreen]);
  assert.equal(metaUnmat.asset, `asset://${libAltScreen.id}`);
  assert.equal(metaUnmat.assetWidth, 1440);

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

test('replaceSlideIconInHtml & StudioService.replaceSlideIcon preserve inline style, update dual attrs, and support undo', async () => {
  await withIsolatedEnv(async () => {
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

    const initialSection = `<section data-slide-id="s1"><div class="card"><svg viewBox="0 0 24 24" style="width:28px;height:28px;color:#E11D48;flex-shrink:0;"><circle cx="12" cy="12" r="8"/></svg><h3>标题</h3></div></section>`;
    const rocketRec = assets.getRecord(rocket.asset.id)!;
    const shieldRec = assets.getRecord(shield.asset.id)!;
    const pngRec = assets.getRecord(pngIcon.asset.id)!;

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

    await assert.rejects(
      studio.replaceSlideIcon(0, { elementPath: [0, 0] }, rocketRec.id, 'wrong-studio-id'),
      /当前方案已切换/,
    );
    await assert.rejects(
      studio.replaceSlideIcon(0, { elementPath: [0, 0] }, otherWikiIcon.asset.id, project.id),
      /不存在或超出当前项目可见范围/,
    );

    await studio.replaceSlideIcon(0, { elementPath: [0, 0], iconId: shieldRec.id }, rocketRec.id, project.id);
    assert.match(project.slides[0].sectionHtml, new RegExp(`data-studio-icon="${rocketRec.id}"`));
    assert.match(project.slides[0].sectionHtml, new RegExp(`data-studio-icon-applied="${rocketRec.id}"`));
    assert.match(project.slides[0].sectionHtml, /color:#E11D48/);
    assert.equal(project.revisions['s1']?.length, 1, 'must push undoable revision');
    const deckOnDisk = await readFile(studioDeckHtmlPath(project.id), 'utf8');
    assert.match(deckOnDisk, new RegExp(`data-studio-icon-applied="${rocketRec.id}"`));

    const undone = await studio.undoSlide(0);
    assert.equal(undone, true);
    assert.match(project.slides[0].sectionHtml, new RegExp(`data-studio-icon-applied="${shieldRec.id}"`));

    // Bridge methods on StudioService work end-to-end
    const searchRes = await studio.searchVisibleAssets({ query: '安全', kind: 'icon' }, project);
    assert.equal(searchRes.hits[0]?.assetId, shieldRec.id);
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
    assets.shutdown();
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// Part 2: Studio Agent KV Cache, MCP Tools, Interception & Stage 2 Pre-Recall
// ═════════════════════════════════════════════════════════════════════════════

test('100-asset library mid-session addition keeps staticPrefixHash 100% byte-identical, stably exposes tools, and isolates dynamic summary & assetRefs in dynamicSuffix', () => {
  const project = makeProject('m2-cache-kv', { wikiId: 'wiki-alpha' });
  const records100: LibraryAssetRecord[] = Array.from({ length: 100 }, (_, i) => makeSyntheticRecord(i + 1));
  let liveRecords: LibraryAssetRecord[] = [];

  const host = makeHost(project, {
    getVisibleLibraryRecordsSync: () => liveRecords,
  });

  const makeParams = (extra?: Partial<StudioAgentRunParams>): StudioAgentRunParams => ({
    host,
    mode: 'chat',
    userPrompt: '请规划一份企业安全平台产品介绍 PPT 大纲',
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
    ...extra,
  });

  const parts0 = buildInitialUserContextParts(makeParams());
  const hash0 = sha256Hex(parts0.staticPrefix);
  const sys0 = buildAgentSystemPrompt(makeParams());
  const tools0 = getActiveStudioAgentTools(project).map((t) => t.name);

  liveRecords = [...records100];
  const parts100 = buildInitialUserContextParts(makeParams());
  const hash100 = sha256Hex(parts100.staticPrefix);
  const sys100 = buildAgentSystemPrompt(makeParams());
  const tools100 = getActiveStudioAgentTools(project).map((t) => t.name);

  const newAsset = makeSyntheticRecord(101, {
    name: '新增核心产品工作台截图',
    kind: 'product',
    scope: 'project',
    wikiId: 'wiki-alpha',
    tags: ['全新工作台', '实时监控'],
  });
  liveRecords = [...records100, newAsset];
  const refAsset = records100[3];
  const parts101 = buildInitialUserContextParts(
    makeParams({
      assetRefs: [
        {
          assetId: newAsset.id,
          name: newAsset.name,
          kind: newAsset.kind,
          scope: newAsset.scope,
          roleHint: 'mandatory',
        },
        {
          assetId: refAsset.id,
          name: refAsset.name,
          kind: refAsset.kind,
          scope: refAsset.scope,
          roleHint: 'reference',
        },
      ],
    }),
  );
  const hash101 = sha256Hex(parts101.staticPrefix);
  const tools101 = getActiveStudioAgentTools(project).map((t) => t.name);

  assert.equal(hash0, hash100, 'staticPrefixHash must NOT change when library grows from 0 to 100 assets');
  assert.equal(hash100, hash101, 'staticPrefixHash must NOT change when adding an asset or explicit assetRefs mid-session');
  assert.equal(parts101.staticPrefix, parts0.staticPrefix);
  assert.equal(sys0, sys100, 'buildAgentSystemPrompt must stay 100% static');

  assert.match(sys0, /P0/);
  assert.match(sys0, /P1/);
  assert.match(sys0, /P2/);
  assert.match(sys0, /P3/);
  assert.match(sys0, /search_asset_library/);
  assert.match(sys0, /asset:\/\/<assetId>/);
  assert.match(sys0, /data-studio-icon/);

  assert.ok(!parts101.staticPrefix.includes('可用资源库：'));
  assert.ok(!parts101.staticPrefix.includes(newAsset.id));
  assert.match(parts100.dynamicSuffix, /可用资源库：/);
  assert.match(parts100.dynamicSuffix, /大纲前先查资源库复用真实素材/);
  assert.match(parts101.dynamicSuffix, /强制必用（mandatory/);
  assert.match(parts101.dynamicSuffix, new RegExp(newAsset.id));
  assert.match(parts101.dynamicSuffix, /候选参考（reference/);
  assert.match(parts101.dynamicSuffix, new RegExp(refAsset.id));

  assert.ok(tools0.includes('search_asset_library'));
  assert.ok(tools0.includes('inspect_library_assets'));
  assert.deepEqual(tools0, tools100);
  assert.deepEqual(tools100, tools101);

  for (const label of ['Claude Code', 'Codex CLI', 'Antigravity CLI']) {
    const cliPrompt = buildCliSystemPrompt(makeParams(), label, label === 'Antigravity CLI');
    assert.match(cliPrompt, /search_asset_library/, `${label} CLI prompt must include search_asset_library`);
    assert.match(cliPrompt, /inspect_library_assets/, `${label} CLI prompt must include inspect_library_assets`);
  }

  assert.equal(isReadOnlyStudioTool('search_asset_library'), true);
  assert.equal(isReadOnlyStudioTool('inspect_library_assets'), true);
});

test('search_asset_library returns < 3000 chars over 100 verbose assets, enforces wiki scope, and works inside Point-and-Edit & MCP bridge', async () => {
  const verboseRecords: LibraryAssetRecord[] = [
    ...Array.from({ length: 100 }, (_, i) =>
      makeSyntheticRecord(i + 1, {
        name: `超长企业级工作台核心产品界面截图展示素材名称_${i + 1}_完整版本`,
        tags: ['工作台', '安全治理', '私有化部署', '核心架构', '权限隔离'],
        description: `这是第 ${i + 1} 项非常详细的资产说明，包含 /Users/secret/path/file.png 绝对路径测试与 <svg><path/></svg> 标签净化验证，确保返回体紧凑。`,
      }),
    ),
    makeSyntheticRecord(999, {
      id: 'ast_999999999999',
      name: '其他项目机密工作台截图',
      scope: 'project',
      wikiId: 'wiki-other-secret',
      tags: ['工作台', '机密'],
    }),
  ];

  const slide: StudioSlide = {
    id: 's1',
    layoutId: 'auto',
    chapter: '产品介绍',
    title: '核心工作台',
    conclusion: '',
    sectionHtml: '<section><div id="card-1"><p>旧文案</p></div></section>',
    status: 'done',
    budgetSec: 60,
  };
  const project = makeProject('m2-search-tool', { wikiId: 'wiki-alpha', slides: [slide] });
  const host = makeHost(project, {
    getVisibleLibraryRecords: async () => verboseRecords,
    getVisibleLibraryRecordsSync: () => verboseRecords,
  });

  let capturedOutput: Record<string, unknown> | undefined;
  let turn = 0;
  await runStudioAgent({
    host,
    mode: 'chat',
    userPrompt: '帮我查一下工作台相关的真实产品图',
    activeSlideIndex: 0,
    refTarget: {
      slideIndex: 0,
      slideId: 's1',
      label: 'P01 · 图片槽位',
      snippet: '旧文案',
      elementPath: [0],
      assetId: 'ast_000000000001',
      iconId: 'ast_000000000002',
    },
    disableSessionReuse: true,
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
    turnRunner: async (_sys, messages): Promise<AgentTurnResult> => {
      turn += 1;
      if (turn === 1) {
        return {
          text: '',
          thinking: '',
          toolCalls: [{ id: 'tc-search-1', name: 'search_asset_library', args: { query: '工作台', limit: 14 } }],
        };
      }
      const toolMsg = messages.find((m) => m.role === 'tool');
      capturedOutput = toolMsg?.results?.[0]?.output;
      return { text: '已检索完成', thinking: '', toolCalls: [] };
    },
  });

  assert.ok(capturedOutput, 'search_asset_library must succeed inside Point-and-Edit');
  assert.equal(capturedOutput.ok, true);
  const serialized = JSON.stringify(capturedOutput);
  assert.ok(serialized.length < 3000, `Expected < 3000 chars, got ${serialized.length}`);
  assert.ok(!serialized.includes('/Users/secret/path'), 'must never leak local absolute paths');
  assert.ok(!serialized.includes('<svg>'), 'must never leak raw SVG markup');
  assert.ok(!serialized.includes('ast_999999999999'), 'must isolate out-of-scope project assets');

  const refBlock = formatRefTargetContextBlock(project, {
    slideIndex: 0,
    slideId: 's1',
    label: 'P01 · 自定义图标',
    snippet: '',
    elementPath: [0],
    assetId: 'ast_000000000001',
    iconId: 'ast_000000000002',
  });
  assert.match(refBlock, /ast_000000000001/);
  assert.match(refBlock, /ast_000000000002/);
});

test('inspect_library_assets never emits image/svg+xml through agent or MCP image channels while forwarding safe raster samples', async () => {
  await withIsolatedEnv(async () => {
    const assetService = new AssetLibraryService({ idleSweepDelayMs: 0 });
    await assetService.init();

    const svgMono = await assetService.ingestBytes({
      name: '安全盾牌图标',
      svgText: MONO_SHIELD_SVG,
      kind: 'icon',
      scope: 'global',
      tags: ['安全', '盾牌'],
    });
    const svgMulti = await assetService.ingestBytes({
      name: '多色品牌标识',
      svgText: MULTICOLOR_LOGO_SVG,
      kind: 'logo',
      scope: 'global',
      tags: ['品牌', 'Logo'],
    });
    const pngProduct = await assetService.ingestBytes({
      name: '统一安全工作台',
      bytes: new Uint8Array(makeMinimalPng(640, 360, { seed: 31 })),
      kind: 'product',
      scope: 'global',
      tags: ['工作台', '截图'],
    });

    const project = makeProject('m2-inspect-svg-guard', { wikiId: 'wiki-alpha' });
    const studioSvc = new StudioService({ assets: assetService });
    const host = makeHost(project, {
      getVisibleLibraryRecords: () => studioSvc.resolveVisibleLibraryRecords(project),
      getVisibleLibraryRecordsSync: () => assetService.getVisibleRecordsForWiki(project.wikiId ?? null),
      inspectLibraryAssets: (p) =>
        studioSvc.inspectVisibleAssets(p, { project, engine: 'antigravity-cli', signal: p.signal }),
    });

    let capturedResult:
      | { output: Record<string, unknown>; image?: { mimeType: string; data: string }; extraImages?: Array<{ mimeType: string; data: string }> }
      | undefined;
    let turn = 0;
    await runStudioAgent({
      host,
      mode: 'chat',
      userPrompt: '帮我查看这三个素材的详情',
      disableSessionReuse: true,
      signal: new AbortController().signal,
      onTurnUpdate: () => {},
      turnRunner: async (_sys, messages): Promise<AgentTurnResult> => {
        turn += 1;
        if (turn === 1) {
          return {
            text: '',
            thinking: '',
            toolCalls: [
              {
                id: 'tc-inspect-1',
                name: 'inspect_library_assets',
                args: { assetIds: [svgMono.asset.id, svgMulti.asset.id, pngProduct.asset.id], includeRawImages: true },
              },
            ],
          };
        }
        const toolMsg = messages.find((m) => m.role === 'tool');
        capturedResult = toolMsg?.results?.[0];
        return { text: '已查看', thinking: '', toolCalls: [] };
      },
    });

    assert.ok(capturedResult);
    assert.equal(capturedResult.output.ok, true);
    const items = capturedResult.output.items as Array<{ assetId: string; delivery: string; svgSpec?: unknown }>;
    assert.equal(items.length, 3);
    assert.equal(items.find((i) => i.assetId === svgMono.asset.id)?.delivery, 'svg-spec');
    assert.equal(items.find((i) => i.assetId === svgMulti.asset.id)?.delivery, 'svg-spec');
    assert.equal(items.find((i) => i.assetId === pngProduct.asset.id)?.delivery, 'inline-image');

    const allAttached = [
      ...(capturedResult.image ? [capturedResult.image] : []),
      ...(capturedResult.extraImages ?? []),
    ];
    assert.equal(allAttached.length, 1, 'only the raster PNG should attach as multimodal inline image');
    assert.ok(allAttached.every((img) => img.mimeType !== 'image/svg+xml'), 'MUST NEVER emit image/svg+xml');
    assert.match(allAttached[0].mimeType, /^image\/(?:png|jpeg|webp|gif)$/);

    const tools = getActiveStudioAgentTools(project);
    const mcp = await startStudioMcpServer(tools, async (call) => {
      assert.equal(call.name, 'inspect_library_assets');
      return {
        callId: call.id,
        name: call.name,
        output: capturedResult!.output,
        ...(capturedResult!.image ? { image: capturedResult!.image } : {}),
        ...(capturedResult!.extraImages ? { extraImages: capturedResult!.extraImages } : {}),
      };
    });
    try {
      const initRes = await fetch(mcp.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      });
      assert.equal(initRes.status, 200);

      const listRes = await fetch(mcp.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      });
      const listJson = (await listRes.json()) as { result: { tools: Array<{ name: string; annotations: { readOnlyHint: boolean } }> } };
      assert.equal(listJson.result.tools.find((t) => t.name === 'search_asset_library')?.annotations.readOnlyHint, true);
      assert.equal(listJson.result.tools.find((t) => t.name === 'inspect_library_assets')?.annotations.readOnlyHint, true);

      const callRes = await fetch(mcp.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'inspect_library_assets',
            arguments: { assetIds: [svgMono.asset.id, pngProduct.asset.id] },
          },
        }),
      });
      const callJson = (await callRes.json()) as { result: { content: Array<{ type: string; mimeType?: string }> } };
      const imgBlocks = callJson.result.content.filter((c) => c.type === 'image');
      assert.equal(imgBlocks.length, 1);
      assert.ok(imgBlocks.every((b) => b.mimeType !== 'image/svg+xml'));
    } finally {
      await mcp.close();
    }
    assetService.shutdown();
  });
});

test('edit_slide, batch_edit_slides, and write_slide intercept fabricated or out-of-scope assetIds with real suggestions and zero side effects', async () => {
  await withIsolatedEnv(async () => {
    const assetService = new AssetLibraryService({ idleSweepDelayMs: 0 });
    await assetService.init();

    const realProduct = await assetService.ingestBytes({
      name: '智能安全控制台',
      bytes: new Uint8Array(makeMinimalPng(1280, 720, { seed: 41 })),
      kind: 'product',
      scope: 'project',
      wikiId: 'wiki-alpha',
      tags: ['控制台', '安全'],
    });
    await assetService.ingestBytes({
      name: '安全盾牌图标',
      svgText: MONO_SHIELD_SVG,
      kind: 'icon',
      scope: 'global',
      tags: ['安全', '盾牌'],
    });
    await assetService.ingestBytes({
      name: '全局产品总览',
      bytes: new Uint8Array(makeMinimalPng(640, 360, { seed: 43 })),
      kind: 'product',
      scope: 'global',
      tags: ['产品'],
    });
    const otherWikiSecret = await assetService.ingestBytes({
      name: '机密项目图',
      bytes: new Uint8Array(makeMinimalPng(800, 600, { seed: 42 })),
      kind: 'product',
      scope: 'project',
      wikiId: 'wiki-beta',
    });

    const initialHtml = '<section data-layout="auto"><h2>产品界面</h2><image-slot id="p01-main" placeholder="旧图"></image-slot></section>';
    const project = makeProject('m2-strict-intercept', {
      wikiId: 'wiki-alpha',
      slides: [
        {
          id: 's1',
          layoutId: 'auto',
          chapter: '产品',
          title: '控制台总览',
          conclusion: '',
          sectionHtml: initialHtml,
          status: 'done',
          budgetSec: 60,
        },
      ],
    });
    await ensureDeckScaffold(project.id, 'cobalt-white');
    const studioSvc = new StudioService({ assets: assetService });
    const host = makeHost(project, {
      getVisibleLibraryRecords: () => studioSvc.resolveVisibleLibraryRecords(project),
      getVisibleLibraryRecordsSync: () => assetService.getVisibleRecordsForWiki(project.wikiId ?? null),
      resolveAndMaterializeSlideHtml: (html, mode) => studioSvc.resolveAndMaterializeSlideHtml(project, html, mode),
    });

    const fakeId = `ast_${realProduct.asset.id.slice(4, 14)}ff`;
    const toolOutputs: Record<string, Record<string, unknown>> = {};
    let turn = 0;

    await runStudioAgent({
      host,
      mode: 'chat',
      userPrompt: '修改第一页配图',
      activeSlideIndex: 0,
      disableSessionReuse: true,
      signal: new AbortController().signal,
      onTurnUpdate: () => {},
      turnRunner: async (_sys, messages): Promise<AgentTurnResult> => {
        turn += 1;
        if (turn === 1) {
          return {
            text: '',
            thinking: '',
            toolCalls: [
              {
                id: 'edit-fake',
                name: 'edit_slide',
                args: {
                  slideNumber: 1,
                  edits: [
                    {
                      oldString: '<image-slot id="p01-main" placeholder="旧图"></image-slot>',
                      newString: `<image-slot id="p01-main" src="asset://${fakeId}" data-source="user"></image-slot>`,
                    },
                  ],
                },
              },
              {
                id: 'edit-scope',
                name: 'edit_slide',
                args: {
                  slideNumber: 1,
                  edits: [
                    {
                      oldString: '<image-slot id="p01-main" placeholder="旧图"></image-slot>',
                      newString: `<image-slot id="p01-main" src="asset://${otherWikiSecret.asset.id}" data-source="user"></image-slot>`,
                    },
                  ],
                },
              },
              {
                id: 'write-fake',
                name: 'write_slide',
                args: {
                  slideNumber: 1,
                  sectionHtml: `<section data-layout="auto"><img src="asset://${fakeId}" alt="fake" /></section>`,
                },
              },
              {
                id: 'batch-fake',
                name: 'batch_edit_slides',
                args: {
                  slideNumbers: [1],
                  replacements: [{ oldString: 'placeholder="旧图"', newString: `src="asset://${fakeId}"` }],
                },
              },
            ],
          };
        }
        if (turn === 2) {
          for (const r of getLastToolResults(messages)) toolOutputs[r.callId] = r.output;
          return {
            text: '',
            thinking: '',
            toolCalls: [
              {
                id: 'edit-real',
                name: 'edit_slide',
                args: {
                  slideNumber: 1,
                  edits: [
                    {
                      oldString: '<image-slot id="p01-main" placeholder="旧图"></image-slot>',
                      newString: `<image-slot id="p01-main" src="asset://${realProduct.asset.id}" data-source="user"></image-slot>`,
                    },
                  ],
                },
              },
            ],
          };
        }
        for (const r of getLastToolResults(messages)) toolOutputs[r.callId] = r.output;
        return { text: '已替换为真实产品图', thinking: '', toolCalls: [] };
      },
    });

    const visibleIdSet = new Set(assetService.getVisibleRecordsForWiki('wiki-alpha').map((r) => r.id));
    for (const callId of ['edit-fake', 'edit-scope', 'write-fake', 'batch-fake']) {
      const out = toolOutputs[callId];
      assert.equal(out?.ok, false, `${callId} must be rejected`);
      const invalids = out?.invalidAssetIds as Array<{ assetId: string; suggestions: string[] }>;
      assert.ok(Array.isArray(invalids) && invalids.length >= 1, `${callId} must return invalidAssetIds`);
      assert.ok(invalids[0].suggestions.length > 0, `${callId} must provide visible assetId suggestions`);
      assert.ok(
        invalids[0].suggestions.every((id) => visibleIdSet.has(id) && id !== otherWikiSecret.asset.id),
        `${callId} suggestions must only contain real visible assetIds`,
      );
      if (callId !== 'edit-scope') {
        assert.ok(invalids[0].suggestions.includes(realProduct.asset.id));
      }
    }

    assert.equal(toolOutputs['edit-real']?.ok, true);
    assert.match(project.slides[0].sectionHtml, /src="assets\/lib-/);
    assert.match(project.slides[0].sectionHtml, new RegExp(`data-asset-id="${realProduct.asset.id}"`));
    assert.match(project.slides[0].sectionHtml, /data-source="user"/);
    assert.ok(!project.slides[0].sectionHtml.includes('asset://'), 'no raw asset:// URI may survive sanitization');
    assetService.shutdown();
  });
});

test('redactBulkySlideHtml folds data-studio-icon innerHTML regardless of size, and edit_slide attribute-only icon swap updates target geometry while 100% preserving deleted icon on same slide', async () => {
  await withIsolatedEnv(async () => {
    const assetService = new AssetLibraryService({ idleSweepDelayMs: 0 });
    await assetService.init();

    const iconOld = await assetService.ingestBytes({
      name: '旧盾牌图标',
      svgText: MONO_SHIELD_SVG,
      kind: 'icon',
      scope: 'global',
      tags: ['安全'],
    });
    const iconNew = await assetService.ingestBytes({
      name: '新火箭图标',
      svgText: MONO_ROCKET_SVG,
      kind: 'icon',
      scope: 'global',
      tags: ['加速'],
    });
    const iconToDelete = await assetService.ingestBytes({
      name: '即将删除的云朵图标',
      svgText: MONO_CLOUD_SVG,
      kind: 'icon',
      scope: 'global',
      tags: ['云'],
    });

    const project = makeProject('m2-dual-icon-pipeline', {
      wikiId: 'wiki-alpha',
      slides: [
        {
          id: 's1',
          layoutId: 'auto',
          chapter: '能力',
          title: '双图标测试',
          conclusion: '',
          sectionHtml: `<section data-layout="auto">
            <div class="card-a"><span data-studio-icon="${iconOld.asset.id}" style="display:inline-flex;width:32px;height:32px;color:var(--accent);"></span></div>
            <div class="card-b"><span data-studio-icon="${iconToDelete.asset.id}" style="display:inline-flex;width:28px;height:28px;color:#0F172A;"></span></div>
          </section>`,
          status: 'done',
          budgetSec: 60,
        },
      ],
    });
    const studioSvc = new StudioService({ assets: assetService });

    const initialMat = await studioSvc.resolveAndMaterializeSlideHtml(project, project.slides[0].sectionHtml, 'strict');
    assert.equal(initialMat.invalidAssetIds.length, 0);
    assert.equal(initialMat.inlinedIconIds.length, 2);
    project.slides[0].sectionHtml = initialMat.html;

    const deletedIconOriginalPath = 'M6 19h12a4 4 0 0 0 .8-7.9A5.5 5.5 0 0 0 8.2 9.4 3.5 3.5 0 0 0 6 19z';
    assert.ok(project.slides[0].sectionHtml.includes(`data-studio-icon-applied="${iconOld.asset.id}"`));
    assert.ok(project.slides[0].sectionHtml.includes(deletedIconOriginalPath));

    const hugePathD = `M0 0 ${'L10 10 '.repeat(450)}Z`;
    const hugeIconHtml = `<section><svg data-studio-icon="${iconOld.asset.id}" data-studio-icon-applied="${iconOld.asset.id}" style="width:40px;height:40px;"><path d="${hugePathD}"></path></svg></section>`;
    const redactedHuge = redactBulkySlideHtml(hugeIconHtml, project.id);
    assert.equal(redactedHuge.redactedCount, 1);
    assert.match(redactedHuge.html, new RegExp(`<svg data-studio-icon="${iconOld.asset.id}"[^>]*><!--__STUDIO_REDACTED_ICON_[0-9a-f]{8}__--></svg>`));
    assert.ok(!redactedHuge.html.includes('__STUDIO_REDACTED_SVG_'));
    assert.equal(restoreRedactedSlideHtml(redactedHuge.html, project.id), hugeIconHtml);

    await assetService.delete([iconToDelete.asset.id]);
    assert.equal(assetService.getRecord(iconToDelete.asset.id), null);

    const host = makeHost(project, {
      getVisibleLibraryRecords: () => studioSvc.resolveVisibleLibraryRecords(project),
      getVisibleLibraryRecordsSync: () => assetService.getVisibleRecordsForWiki(project.wikiId ?? null),
      resolveAndMaterializeSlideHtml: (html, mode) => studioSvc.resolveAndMaterializeSlideHtml(project, html, mode),
    });

    let readOut: Record<string, unknown> | undefined;
    let editOut: Record<string, unknown> | undefined;
    let turn = 0;

    await runStudioAgent({
      host,
      mode: 'chat',
      userPrompt: '把第一个图标换成新火箭图标',
      activeSlideIndex: 0,
      disableSessionReuse: true,
      signal: new AbortController().signal,
      onTurnUpdate: () => {},
      turnRunner: async (_sys, messages): Promise<AgentTurnResult> => {
        turn += 1;
        if (turn === 1) {
          return {
            text: '',
            thinking: '',
            toolCalls: [{ id: 'r1', name: 'read_slide', args: { slideNumber: 1, includeCards: false } }],
          };
        }
        if (turn === 2) {
          readOut = getLastToolResults(messages)[0]?.output;
          return {
            text: '',
            thinking: '',
            toolCalls: [
              {
                id: 'e1',
                name: 'edit_slide',
                args: {
                  slideNumber: 1,
                  edits: [
                    {
                      oldString: `data-studio-icon="${iconOld.asset.id}"`,
                      newString: `data-studio-icon="${iconNew.asset.id}"`,
                    },
                  ],
                  reason: '更换图标为火箭',
                },
              },
            ],
          };
        }
        editOut = getLastToolResults(messages)[0]?.output;
        return { text: '已替换第一个图标，保留第二个图标完整不变', thinking: '', toolCalls: [] };
      },
    });

    const readHtml = String(readOut?.sectionHtml ?? '');
    assert.match(readHtml, /<!--__STUDIO_REDACTED_ICON_[0-9a-f]{8}__-->/);
    assert.ok(readHtml.includes(`data-studio-icon="${iconOld.asset.id}"`));
    assert.ok(readHtml.includes(`data-studio-icon="${iconToDelete.asset.id}"`));

    assert.equal(editOut?.ok, true, `edit_slide should succeed: ${JSON.stringify(editOut)}`);
    const finalHtml = project.slides[0].sectionHtml;
    assert.ok(finalHtml.includes(`data-studio-icon="${iconNew.asset.id}"`));
    assert.ok(finalHtml.includes(`data-studio-icon-applied="${iconNew.asset.id}"`));
    assert.ok(finalHtml.includes(`data-asset-id="${iconNew.asset.id}"`));
    assert.ok(finalHtml.includes('M4 20l5-5m11-11'), 'target icon must now have new rocket SVG geometry');
    assert.ok(!finalHtml.includes('M12 2L4 5v6'), 'old shield SVG geometry must be replaced');
    assert.ok(finalHtml.includes('width:32px;height:32px;color:var(--accent);'), 'target icon inline style must be preserved');

    assert.ok(finalHtml.includes(`data-studio-icon="${iconToDelete.asset.id}"`));
    assert.ok(finalHtml.includes(`data-studio-icon-applied="${iconToDelete.asset.id}"`));
    assert.ok(finalHtml.includes(deletedIconOriginalPath), 'deleted icon SVG geometry must be 100% preserved');
    assetService.shutdown();
  });
});

test('write_outline detects missingMandatoryAssets (exempting logoAsset & reference refs) and emits assetReuseHint, then patch_outline binds assetRefs', async () => {
  await withIsolatedEnv(async () => {
    const assetService = new AssetLibraryService({ idleSweepDelayMs: 0 });
    await assetService.init();

    const mandatoryScreen = await assetService.ingestBytes({
      name: '新版安全审计工作台',
      bytes: new Uint8Array(makeMinimalPng(1920, 1080, { seed: 61 })),
      kind: 'product',
      scope: 'project',
      wikiId: 'wiki-alpha',
      tags: ['审计', '工作台'],
    });
    const mandatoryLogo = await assetService.ingestBytes({
      name: '品牌浅底 Logo',
      bytes: new Uint8Array(makeMinimalPng(240, 80, { alpha: true, seed: 62 })),
      kind: 'logo',
      scope: 'global',
      logoVariant: 'light-bg',
    });
    const optionalRef = await assetService.ingestBytes({
      name: '氛围参考图',
      bytes: new Uint8Array(makeMinimalPng(1200, 800, { seed: 63 })),
      kind: 'photo',
      scope: 'global',
    });

    const project = makeProject('m2-outline-mandatory', { wikiId: 'wiki-alpha' });
    project.uploadedImages = [
      {
        id: 'u-logo',
        name: mandatoryLogo.asset.name,
        assetRelPath: 'assets/lib-logo-light.png',
        isLogo: true,
        sourceAssetId: mandatoryLogo.asset.id,
        origin: 'library',
      },
    ];
    await ensureDeckScaffold(project.id, 'cobalt-white');

    const studioSvc = new StudioService({ assets: assetService });
    const host = makeHost(project, {
      getVisibleLibraryRecords: () => studioSvc.resolveVisibleLibraryRecords(project),
      getVisibleLibraryRecordsSync: () => assetService.getVisibleRecordsForWiki(project.wikiId ?? null),
    });

    let writeOut: Record<string, unknown> | undefined;
    let patchOut: Record<string, unknown> | undefined;
    let turn = 0;

    await runStudioAgent({
      host,
      mode: 'chat',
      userPrompt: '请按参考资料规划 2 页产品介绍大纲',
      assetRefs: [
        { assetId: mandatoryScreen.asset.id, name: mandatoryScreen.asset.name, kind: 'product', scope: 'project', roleHint: 'mandatory' },
        { assetId: mandatoryLogo.asset.id, name: mandatoryLogo.asset.name, kind: 'logo', scope: 'global', roleHint: 'mandatory' },
        { assetId: optionalRef.asset.id, name: optionalRef.asset.name, kind: 'photo', scope: 'global', roleHint: 'reference' },
      ],
      disableSessionReuse: true,
      signal: new AbortController().signal,
      onTurnUpdate: () => {},
      turnRunner: async (_sys, messages): Promise<AgentTurnResult> => {
        turn += 1;
        if (turn === 1) {
          return {
            text: '',
            thinking: '',
            toolCalls: [
              {
                id: 'wo-1',
                name: 'write_outline',
                args: {
                  projectName: '安全审计平台方案',
                  brandName: '极光安全',
                  styleId: 'cobalt-white',
                  slides: [
                    { chapter: '封面', title: '安全审计平台方案', layoutId: 'cover', pointsMarkdown: '- 私有化部署', visualBrief: '简洁企业封面' },
                    { chapter: '产品演示', title: '统一审计工作台能力', layoutId: 'auto', pointsMarkdown: '- 实时告警追踪\n- 权限留痕', visualBrief: '使用 AI 生图生成产品界面截图展示工作台' },
                  ],
                },
              },
            ],
          };
        }
        if (turn === 2) {
          writeOut = getLastToolResults(messages)[0]?.output;
          return {
            text: '',
            thinking: '',
            toolCalls: [
              {
                id: 'po-1',
                name: 'patch_outline',
                args: {
                  ops: [
                    {
                      op: 'update',
                      slideNumber: 2,
                      slide: {
                        visualBrief: '右侧展示真实审计工作台截图',
                        assetRefs: [{ assetId: mandatoryScreen.asset.id, role: 'screenshot', required: true, note: '右侧主展示区' }],
                      },
                    },
                  ],
                },
              },
            ],
          };
        }
        patchOut = getLastToolResults(messages)[0]?.output;
        return { text: '已补齐必用素材的大纲绑定', thinking: '', toolCalls: [] };
      },
    });

    assert.equal(writeOut?.ok, true);
    const missing = writeOut?.missingMandatoryAssets as Array<{ assetId: string; hint: string }>;
    assert.ok(Array.isArray(missing) && missing.length === 1, 'must report ONLY the omitted mandatory product asset');
    assert.equal(missing[0].assetId, mandatoryScreen.asset.id);
    assert.match(missing[0].hint, /patch_outline/);
    assert.ok(
      typeof writeOut?.assetReuseHint === 'string' && writeOut.assetReuseHint.includes('search_asset_library'),
      'must emit gentle assetReuseHint when product assets exist and visualBrief asks AI to fake product UI',
    );
    assert.equal(patchOut?.ok, true);
    assert.deepEqual(project.outline?.slides[1].assetRefs, [
      { assetId: mandatoryScreen.asset.id, role: 'screenshot', required: true, note: '右侧主展示区' },
    ]);
    assetService.shutdown();
  });
});

test('expanded monochrome SVG icon follows update_theme_tokens via currentColor and satisfies deck_export.js native <a:custGeom> constraints', async () => {
  await withIsolatedEnv(async () => {
    const assetService = new AssetLibraryService({ idleSweepDelayMs: 0 });
    await assetService.init();

    const monoIcon = await assetService.ingestBytes({
      name: '主题自适应盾牌',
      svgText: MONO_SHIELD_SVG,
      kind: 'icon',
      scope: 'global',
      tags: ['安全'],
    });

    const project = makeProject('m2-theme-svg-vector', {
      wikiId: 'wiki-alpha',
      outline: {
        projectName: '安全方案',
        brandName: '极光',
        audience: 'CIO',
        positioning: '私有化安全',
        coreBase: '零信任',
        boundaries: [],
        styleId: 'cobalt-white',
        talkSec: 300,
        qaSec: 0,
        slides: [
          {
            id: 's1',
            chapter: '核心能力',
            title: '安全防线',
            layoutId: 'auto',
            conclusion: '',
            pointsMarkdown: '- 盾牌防护',
            visualBrief: '图标卡片',
            speakerIntent: '',
            budgetSec: 60,
          },
        ],
      },
      slides: [
        {
          id: 's1',
          layoutId: 'auto',
          chapter: '核心能力',
          title: '安全防线',
          conclusion: '',
          sectionHtml: '<section data-layout="auto"><h2>占位</h2></section>',
          status: 'done',
          budgetSec: 60,
        },
      ],
    });
    await ensureDeckScaffold(project.id, 'cobalt-white');
    const studioSvc = new StudioService({ assets: assetService });
    const host = makeHost(project, {
      getVisibleLibraryRecords: () => studioSvc.resolveVisibleLibraryRecords(project),
      getVisibleLibraryRecordsSync: () => assetService.getVisibleRecordsForWiki(project.wikiId ?? null),
      resolveAndMaterializeSlideHtml: (html, mode) => studioSvc.resolveAndMaterializeSlideHtml(project, html, mode),
    });

    let turn = 0;
    await runStudioAgent({
      host,
      mode: 'chat',
      userPrompt: '请重写第 1 页并同步把整套主色改为翡翠绿 #0F766E',
      activeSlideIndex: 0,
      editScope: 'all-slides',
      disableSessionReuse: true,
      signal: new AbortController().signal,
      onTurnUpdate: () => {},
      turnRunner: async (): Promise<AgentTurnResult> => {
        turn += 1;
        if (turn === 1) {
          return {
            text: '',
            thinking: '',
            toolCalls: [
              {
                id: 'ws-1',
                name: 'write_slide',
                args: {
                  slideNumber: 1,
                  sectionHtml: `<section data-layout="auto"><div style="display:flex;align-items:center;gap:12px;"><span data-studio-icon="${monoIcon.asset.id}" style="display:inline-flex;width:28px;height:28px;color:var(--accent);"></span><h2 style="color:var(--accent);">安全防线</h2></div></section>`,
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
              {
                id: 'tok-1',
                name: 'update_theme_tokens',
                args: { tokens: { '--accent': '#0F766E' }, reason: '切换主色为翡翠绿' },
              },
            ],
          };
        }
        return { text: '已写入单色图标并完成全套换色', thinking: '', toolCalls: [] };
      },
    });

    const deckRender = renderDeckHtmlFromProject(project);
    assert.match(deckRender.fullHtml, /--accent:\s*#0F766E/i);

    const frag = parseFragment(project.slides[0].sectionHtml);
    const findSvg = (node: DefaultTreeAdapterTypes.ParentNode): DefaultTreeAdapterTypes.Element | null => {
      for (const c of node.childNodes ?? []) {
        if (!('tagName' in c)) continue;
        if (getXmlLocalName(c.tagName.toLowerCase()) === 'svg') return c;
        const hit = findSvg(c);
        if (hit) return hit;
      }
      return null;
    };
    const svgEl = findSvg(frag);
    assert.ok(svgEl, 'data-studio-icon must expand to inline <svg>');

    const getAttr = (el: DefaultTreeAdapterTypes.Element, name: string) =>
      el.attrs?.find((a) => a.name.toLowerCase() === name.toLowerCase())?.value;

    assert.equal(getAttr(svgEl, 'data-studio-icon'), monoIcon.asset.id);
    assert.equal(getAttr(svgEl, 'data-studio-icon-applied'), monoIcon.asset.id);
    assert.equal(getAttr(svgEl, 'data-asset-id'), monoIcon.asset.id);
    assert.ok(getAttr(svgEl, 'viewBox'));
    assert.match(getAttr(svgEl, 'style') || '', /color\s*:\s*var\(--accent\)/i);

    const FORBIDDEN_CUSTGEOM_TAGS = new Set([
      'svg', 'text', 'image', 'use', 'foreignobject', 'lineargradient', 'radialgradient',
      'pattern', 'filter', 'mask', 'clippath', 'marker', 'style', 'symbol', 'switch',
      'a', 'animate', 'animatetransform', 'animatemotion', 'set',
    ]);
    const ALLOWED_GEOM_TAGS = new Set([
      'g', 'path', 'circle', 'rect', 'line', 'polygon', 'polyline', 'ellipse', 'title', 'desc', 'defs', 'metadata',
    ]);
    let foundCurrentColor = false;
    let geomCount = 0;

    const inspectSvgTree = (parent: DefaultTreeAdapterTypes.ParentNode) => {
      for (const child of parent.childNodes ?? []) {
        if (!('tagName' in child)) continue;
        const tag = getXmlLocalName(child.tagName.toLowerCase());
        assert.ok(!FORBIDDEN_CUSTGEOM_TAGS.has(tag), `forbidden deck_export.js svgShapes tag <${tag}>`);
        assert.ok(ALLOWED_GEOM_TAGS.has(tag), `unexpected SVG child <${tag}>`);
        if (['path', 'circle', 'rect', 'line', 'polygon', 'polyline', 'ellipse'].includes(tag)) geomCount += 1;
        const fill = getAttr(child, 'fill') || '';
        const stroke = getAttr(child, 'stroke') || '';
        if (/currentcolor/i.test(fill) || /currentcolor/i.test(stroke)) foundCurrentColor = true;
        assert.ok(!/#1A56C2/i.test(fill) && !/#1A56C2/i.test(stroke));
        if (tag === 'path' && (getAttr(child, 'fill-rule') || '').toLowerCase() === 'evenodd') {
          const d = getAttr(child, 'd') || '';
          assert.ok((d.match(/[Mm]/g) || []).length < 2);
        }
        inspectSvgTree(child);
      }
    };
    inspectSvgTree(svgEl);
    assert.ok(geomCount >= 1);
    assert.equal(foundCurrentColor, true);
    assetService.shutdown();
  });
});

test('canUseFixedFrameForSlide disables fixed frame for non-logo assetRefs, Stage 2 prompts keep staticPrefix identical & pre-recall icons, generateStudioSlide resolves leniently, and edit_showcase_block + StudioService bridge work end-to-end', async () => {
  await withIsolatedEnv(async ({ studioRoot }) => {
    const assetService = new AssetLibraryService({ idleSweepDelayMs: 0 });
    await assetService.init();

    const heroPng = await assetService.ingestBytes({
      name: '企业封面主视觉',
      bytes: new Uint8Array(makeMinimalPng(1920, 1080, { seed: 81 })),
      kind: 'product',
      scope: 'project',
      wikiId: 'wiki-alpha',
      tags: ['主视觉', '工作台'],
      description: '高清产品主视觉图',
    });
    const logoPng = await assetService.ingestBytes({
      name: '品牌标准 Logo',
      bytes: new Uint8Array(makeMinimalPng(200, 60, { alpha: true, seed: 82 })),
      kind: 'logo',
      scope: 'global',
    });
    const shieldIcon = await assetService.ingestBytes({
      name: '安全防护盾牌',
      svgText: MONO_SHIELD_SVG,
      kind: 'icon',
      scope: 'global',
      tags: ['安全', '防护', '权限'],
      description: '安全架构核心防护图标',
    });
    await assetService.cacheVisionSummaryBySha256(heroPng.asset.sha256, {
      contentHash: heroPng.asset.sha256.slice(0, 16),
      analyzedAt: '2026-12-30T00:00:00.000Z',
      screenTitle: '安全治理总览工作台',
      visibleControls: ['新建策略', '审计导出'],
      suggestedStepHint: '点击新建策略配置访问规则',
      candidateRegions: [{ label: '新建策略', box: [0.7, 0.1, 0.2, 0.08] }],
    });

    const visibleRecords = assetService.getVisibleRecordsForWiki('wiki-alpha');
    const brief: DeckBrief = { background: '政企演示', notes: '', files: [] };

    const coverSpecWithHero: StudioOutlineSlide = {
      id: 's1',
      chapter: '封面',
      title: '安全平台发布',
      layoutId: 'cover',
      conclusion: '',
      pointsMarkdown: '- 私有化安全',
      visualBrief: '封面展示',
      assetRefs: [{ assetId: heroPng.asset.id, role: 'hero', required: true }],
      speakerIntent: '',
      budgetSec: 45,
    };
    const coverSpecWithLogoOnly: StudioOutlineSlide = {
      ...coverSpecWithHero,
      assetRefs: [{ assetId: logoPng.asset.id, role: 'logo', required: true }],
    };
    const chapterSpecWithBg: StudioOutlineSlide = {
      ...coverSpecWithHero,
      id: 's-ch',
      layoutId: 'chapter',
      assetRefs: [{ assetId: heroPng.asset.id, role: 'background', required: true }],
    };
    const closingSpecWithHero: StudioOutlineSlide = {
      ...coverSpecWithHero,
      id: 's-cl',
      layoutId: 'closing',
      assetRefs: [{ assetId: heroPng.asset.id, role: 'screenshot', required: true }],
    };

    assert.equal(canUseFixedFrameForSlide({ styleId: 'cobalt-white', slideSpec: coverSpecWithHero, brief, visibleLibraryRecords: visibleRecords }), false);
    assert.equal(canUseFixedFrameForSlide({ styleId: 'cobalt-white', slideSpec: chapterSpecWithBg, brief, visibleLibraryRecords: visibleRecords }), false);
    assert.equal(canUseFixedFrameForSlide({ styleId: 'cobalt-white', slideSpec: closingSpecWithHero, brief, visibleLibraryRecords: visibleRecords }), false);
    assert.equal(canUseFixedFrameForSlide({ styleId: 'cobalt-white', slideSpec: coverSpecWithLogoOnly, brief, visibleLibraryRecords: visibleRecords }), true);

    const slideSpec2: StudioOutlineSlide = {
      id: 's2',
      chapter: '核心能力',
      title: '安全防护与工作台操作',
      layoutId: 'auto',
      conclusion: '统一防护与可视审计一步到位',
      pointsMarkdown: '- 权限防护与安全盾牌\n- 一键新建策略并导出审计',
      visualBrief: '左图右要点',
      assetRefs: [{ assetId: heroPng.asset.id, role: 'screenshot', required: true, note: '左侧产品主图' }],
      speakerIntent: '',
      budgetSec: 60,
    };
    const outline: StudioOutline = {
      projectName: '安全平台方案',
      brandName: '极光安全',
      audience: 'CIO',
      positioning: '私有化数据安全',
      coreBase: '零信任审计',
      boundaries: [],
      styleId: 'cobalt-white',
      talkSec: 300,
      qaSec: 0,
      slides: [coverSpecWithLogoOnly, slideSpec2],
    };

    const p0 = buildSlidePromptParts({ outline, slideIndex: 0, slideSpec: coverSpecWithLogoOnly, brief, visibleLibraryRecords: visibleRecords, activeWikiId: 'wiki-alpha' });
    const p1 = buildSlidePromptParts({ outline, slideIndex: 1, slideSpec: slideSpec2, brief, visibleLibraryRecords: visibleRecords, activeWikiId: 'wiki-alpha' });

    assert.equal(p0.staticPrefix, p1.staticPrefix, 'Deck staticPrefix must stay 100% byte-identical across slides');
    assert.ok(p0.staticPrefix.includes(heroPng.asset.id));
    assert.ok(p0.staticPrefix.includes(logoPng.asset.id));
    assert.match(p1.dynamicSuffix, /本页分配的资源库素材/);
    assert.match(p1.dynamicSuffix, /安全治理总览工作台/);
    assert.match(p1.dynamicSuffix, /新建策略/);
    assert.match(p1.dynamicSuffix, /本页预召回候选图标/);
    assert.ok(p1.dynamicSuffix.includes(shieldIcon.asset.id));

    const studioSvc = new StudioService({ assets: assetService });
    const genProj = makeProject('m2-stage2-gen', { wikiId: 'wiki-alpha', outline });
    await ensureDeckScaffold(genProj.id, 'cobalt-white');

    const generated = await generateStudioSlide({
      projectId: genProj.id,
      project: genProj,
      outline,
      slideIndex: 1,
      slideSpec: slideSpec2,
      brief,
      visibleLibraryRecords: visibleRecords,
      activeWikiId: 'wiki-alpha',
      resolveSlideAssets: (html, mode) => studioSvc.resolveAndMaterializeSlideHtml(genProj, html, mode),
      jsonGenerator: async <T>() =>
        ({
          sectionHtml: `<section data-layout="auto">
            <span data-studio-icon="${shieldIcon.asset.id}" style="display:inline-flex;width:28px;height:28px;color:var(--accent);"></span>
            <image-slot id="p02-real" src="asset://${heroPng.asset.id}" data-source="user"></image-slot>
            <image-slot id="p02-fake" src="asset://ast_00000000dead" placeholder="降级位"></image-slot>
          </section>`,
        }) as T,
    });

    assert.match(generated.sectionHtml, /<svg[^>]+data-studio-icon-applied=/);
    assert.match(generated.sectionHtml, /src="assets\/lib-/);
    assert.ok(!generated.sectionHtml.includes('asset://'));
    assert.ok(generated.sectionHtml.includes('id="p02-fake"'));

    const showcaseCompiled = compileShowcasePage({
      styleId: 'cobalt-white',
      projectName: '安全平台方案',
      brandName: '极光安全',
      slideIndex: 0,
      totalSlides: 1,
      slideId: 's-sc',
      chapter: '演示',
      title: '工作台演示',
      conclusion: '',
      revision: 1,
      spec: {
        version: SHOWCASE_RENDERER_VERSION,
        layout: 'full',
        blocks: [
          {
            id: 'b1',
            kind: 'window-frame',
            asset: 'assets/old-screen.png',
            mediaType: 'image',
            chrome: 'macos',
            windowTitle: '旧窗口',
          },
        ],
      },
    });
    const scSlide: StudioSlide = {
      id: 's-sc',
      layoutId: 'auto',
      chapter: '演示',
      title: '工作台演示',
      conclusion: '',
      sectionHtml: showcaseCompiled.sectionHtml,
      showcase: showcaseCompiled.showcase,
      status: 'done',
      budgetSec: 60,
    };
    const scProj = makeProject('m2-showcase-agent-edit', {
      wikiId: 'wiki-alpha',
      outline: { ...outline, slides: [{ ...slideSpec2, id: 's-sc' }] },
      slides: [scSlide],
    });
    await ensureDeckScaffold(scProj.id, 'cobalt-white');

    const scHost = makeHost(scProj, {
      getVisibleLibraryRecords: () => studioSvc.resolveVisibleLibraryRecords(scProj),
      getVisibleLibraryRecordsSync: () => assetService.getVisibleRecordsForWiki(scProj.wikiId ?? null),
      materializeLibraryAsset: async (id) => {
        const m = await studioSvc.materializeLibraryAssetToProject(scProj, id, { enforceScope: true });
        return m ? { assetRelPath: m.assetRelPath, asset: m.asset } : null;
      },
    });

    const scReply = await runStudioAgent({
      host: scHost,
      mode: 'chat',
      userPrompt: `换成 asset://${heroPng.asset.id}`,
      activeSlideIndex: 0,
      refTarget: {
        slideIndex: 0,
        slideId: 's-sc',
        blockId: 'b1',
        label: 'P01 · 应用窗口',
        snippet: '旧窗口',
        elementPath: [0],
      },
      disableSessionReuse: true,
      signal: new AbortController().signal,
      onTurnUpdate: () => {},
    });

    assert.equal(scReply.runStatus, 'done', `showcase asset swap should succeed: ${scReply.text}`);
    const updatedBlock = scProj.slides[0].showcase?.spec.blocks[0];
    assert.equal(updatedBlock?.kind, 'window-frame');
    if (updatedBlock?.kind === 'window-frame') {
      assert.match(updatedBlock.asset, /^assets\/lib-/);
    }
    assert.ok(!scProj.slides[0].sectionHtml.includes('asset://'));

    let receivedHost: StudioAgentHost | undefined;
    let receivedAssetRefs: StudioAgentRunParams['assetRefs'];
    const wiredStudio = new StudioService({
      assets: assetService,
      agentRunner: async (runParams) => {
        receivedHost = runParams.host;
        receivedAssetRefs = runParams.assetRefs;
        const searchRes = await runParams.host.searchAssetLibrary?.({ query: '防护', kind: 'icon' });
        assert.equal(searchRes?.ok, true);
        assert.ok(searchRes?.hits.some((h) => h.assetId === shieldIcon.asset.id));
        return { id: 'm-ok', role: 'assistant', text: 'ok', createdAt: new Date().toISOString(), streaming: false };
      },
    });
    const proj = makeProject('m2-service-wire', { wikiId: 'wiki-alpha' });
    await ensureDeckScaffold(proj.id, 'cobalt-white');
    await saveStudioProject(proj);
    await wiredStudio.openProject(proj.id);

    await wiredStudio.sendChat({
      prompt: '请使用选定素材规划方案',
      assetRefs: [{ assetId: heroPng.asset.id, name: heroPng.asset.name, kind: 'product', scope: 'project', roleHint: 'mandatory' }],
    });

    assert.ok(receivedHost?.searchAssetLibrary);
    assert.ok(receivedHost?.inspectLibraryAssets);
    assert.ok(receivedHost?.resolveAndMaterializeSlideHtml);
    assert.ok(receivedHost?.getVisibleLibraryRecordsSync);
    assert.ok(receivedAssetRefs?.some((r) => r.assetId === heroPng.asset.id && r.roleHint === 'mandatory'));
    assert.ok(existsSync(path.join(studioRoot, proj.id)));
    assetService.shutdown();
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// Part 3: Guest Runtime Point-and-Edit VM Behavioral Tests
// ═════════════════════════════════════════════════════════════════════════════

const noop = () => {};

interface GuestRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface ComputedStyleStub {
  display: string;
  fontSize: string;
  fontWeight: string;
  color: string;
  backgroundColor: string;
  backgroundImage: string;
  borderTopWidth: string;
  borderRightWidth: string;
  borderBottomWidth: string;
  borderLeftWidth: string;
  borderTopStyle: string;
  borderRightStyle: string;
  borderBottomStyle: string;
  borderLeftStyle: string;
  gridTemplateColumns: string;
  position: string;
  flexDirection: string;
  visibility: string;
  overflowX: string;
  overflowY: string;
}

const DEFAULT_GUEST_STYLE: ComputedStyleStub = {
  display: 'block',
  fontSize: '18px',
  fontWeight: '400',
  color: 'rgb(15, 23, 42)',
  backgroundColor: 'transparent',
  backgroundImage: 'none',
  borderTopWidth: '0px',
  borderRightWidth: '0px',
  borderBottomWidth: '0px',
  borderLeftWidth: '0px',
  borderTopStyle: 'none',
  borderRightStyle: 'none',
  borderBottomStyle: 'none',
  borderLeftStyle: 'none',
  gridTemplateColumns: 'none',
  position: 'static',
  flexDirection: 'row',
  visibility: 'visible',
  overflowX: 'visible',
  overflowY: 'visible',
};

interface TextNodeStub {
  nodeType: 3;
  textContent: string;
  nodeValue: string;
}

class ElementStub {
  readonly nodeType = 1;
  readonly tagName: string;
  isConnected = true;
  parentElement: ElementStub | null = null;
  children: ElementStub[] = [];
  childNodes: Array<ElementStub | TextNodeStub> = [];
  rect: GuestRect;
  computedStyle: ComputedStyleStub;
  private attrs = new Map<string, string>();

  constructor(
    tagName: string,
    rect: GuestRect,
    attrs: Record<string, string> = {},
    style: Partial<ComputedStyleStub> = {},
    text?: string,
  ) {
    this.tagName = tagName.toUpperCase();
    this.rect = { ...rect };
    this.computedStyle = { ...DEFAULT_GUEST_STYLE, ...style };
    for (const [k, v] of Object.entries(attrs)) this.attrs.set(k, v);
    if (text) this.childNodes.push({ nodeType: 3, textContent: text, nodeValue: text });
  }

  get id(): string {
    return this.attrs.get('id') ?? '';
  }

  get attributes(): Array<{ name: string; value: string }> {
    return Array.from(this.attrs.entries()).map(([name, value]) => ({ name, value }));
  }

  get textContent(): string {
    return this.childNodes.map((n) => n.textContent || '').join('');
  }

  get outerHTML(): string {
    const tag = this.tagName.toLowerCase();
    const attrStr = Array.from(this.attrs.entries())
      .map(([k, v]) => ` ${k}="${v}"`)
      .join('');
    if (tag === 'img') return `<${tag}${attrStr}>`;
    const inner = this.childNodes
      .map((n) => (n.nodeType === 3 ? n.textContent : n.outerHTML))
      .join('');
    return `<${tag}${attrStr}>${inner}</${tag}>`;
  }

  append(...nodes: ElementStub[]): this {
    for (const child of nodes) {
      child.parentElement = this;
      this.children.push(child);
      this.childNodes.push(child);
    }
    return this;
  }

  getBoundingClientRect(): GuestRect {
    return this.rect;
  }

  getAttribute(name: string): string | null {
    return this.attrs.has(name) ? this.attrs.get(name)! : null;
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value));
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }

  contains(target: unknown): boolean {
    let cur = target as ElementStub | null;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  matches(selector: string): boolean {
    const attrMatch = selector.match(/^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]$/);
    if (attrMatch) {
      const [, attrName, attrVal] = attrMatch;
      if (!this.attrs.has(attrName)) return false;
      return attrVal === undefined ? true : this.attrs.get(attrName) === attrVal;
    }
    return selector
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .some((part) => part === this.tagName.toLowerCase());
  }

  closest(selector: string): ElementStub | null {
    let cur: ElementStub | null = this;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  querySelector(selector: string): ElementStub | null {
    for (const child of this.children) {
      if (child.matches(selector)) return child;
      const found = child.querySelector(selector);
      if (found) return found;
    }
    return null;
  }

  querySelectorAll(selector: string): ElementStub[] {
    const out: ElementStub[] = [];
    for (const child of this.children) {
      if (selector === '*' || child.matches(selector)) out.push(child);
      out.push(...child.querySelectorAll(selector));
    }
    return out;
  }

  cloneNode(deep = false): ElementStub {
    const copy = new ElementStub(
      this.tagName,
      this.rect,
      Object.fromEntries(this.attrs.entries()),
      this.computedStyle,
    );
    if (deep) {
      for (const n of this.childNodes) {
        if (n.nodeType === 3) copy.childNodes.push({ ...n });
        else copy.append(n.cloneNode(true));
      }
    }
    return copy;
  }
}

function composedPathOf(target: ElementStub): ElementStub[] {
  const pathList: ElementStub[] = [];
  let cur: ElementStub | null = target;
  while (cur) {
    pathList.push(cur);
    cur = cur.parentElement;
  }
  return pathList;
}

let cachedGuestSrc: string | null = null;
let cachedReadGuestMessage: ((msg: unknown) => any) | null = null;

function getGuestRuntimeArtifacts() {
  if (!cachedGuestSrc) {
    cachedGuestSrc = readFileSync('resources/ppt-studio/runtime/studio-guest.js', 'utf8');
  }
  if (!cachedReadGuestMessage) {
    const protocolSrc = readFileSync('src/prep/studio/protocol.ts', 'utf8');
    const protocol = { exports: {} as { readGuestMessage: (msg: unknown) => any } };
    vm.runInNewContext(
      ts.transpileModule(protocolSrc, {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
      }).outputText,
      protocol,
    );
    cachedReadGuestMessage = protocol.exports.readGuestMessage;
  }
  return { guestSrc: cachedGuestSrc, readGuestMessage: cachedReadGuestMessage };
}

async function bootGuestSandbox(sections: ElementStub[]) {
  const { guestSrc, readGuestMessage } = getGuestRuntimeArtifacts();
  const rawPosted: any[] = [];
  const parent = {
    postMessage: (msg: unknown) => {
      rawPosted.push(structuredClone(msg));
    },
  };
  const listeners: Record<string, Array<(event?: any) => void>> = {};
  const listen = (name: string, fn: (event?: any) => void) => {
    (listeners[name] ||= []).push(fn);
  };
  const emit = (name: string, event: any) => {
    for (const fn of listeners[name] ?? []) fn(event);
  };

  const stage = {
    children: sections,
    index: 0,
    addEventListener: listen,
    setAttribute: noop,
    removeAttribute: noop,
    goTo(idx: number) {
      this.index = idx;
    },
    selectSlideInPlace(idx: number) {
      this.index = idx;
    },
    shadowRoot: { querySelector: () => null },
  };

  vm.runInNewContext(guestSrc, {
    URLSearchParams,
    location: { search: '' },
    customElements: { whenDefined: () => Promise.resolve() },
    window: { parent, addEventListener: listen, postMessage: noop },
    document: {
      readyState: 'complete',
      documentElement: { style: {}, setAttribute: noop },
      createElement: () => ({ setAttribute: noop }),
      getElementById: () => true,
      querySelector: (selector: string) => (selector === 'deck-stage' ? stage : null),
      querySelectorAll: (selector: string) => sections.flatMap((s) => s.querySelectorAll(selector)),
      addEventListener: listen,
    },
    getComputedStyle: (el: ElementStub) => el.computedStyle ?? DEFAULT_GUEST_STYLE,
    requestAnimationFrame: (fn: () => void) => {
      fn();
      return 1;
    },
    cancelAnimationFrame: noop,
  });
  await Promise.resolve();

  const sendCommand = (data: object) => emit('message', { source: parent, data });
  sendCommand({ __studioCmd: 'set-point-mode', active: true });

  const clickTarget = (target: ElementStub, clientX?: number, clientY?: number) => {
    const r = target.getBoundingClientRect();
    emit('click', {
      composedPath: () => composedPathOf(target),
      target,
      clientX: clientX ?? r.left + r.width / 2,
      clientY: clientY ?? r.top + r.height / 2,
      preventDefault: noop,
      stopPropagation: noop,
    });
    return rawPosted.at(-1);
  };

  const hoverTarget = (target: ElementStub) => {
    emit('mousemove', { composedPath: () => composedPathOf(target), target });
  };

  return { rawPosted, readGuestMessage, sendCommand, clickTarget, hoverTarget };
}

test('managed small <svg> with data-studio-icon & data-asset-id bubbles from inner <path>/<circle>/<rect> and reports iconId & assetId', async () => {
  const section = new ElementStub('section', { left: 0, top: 0, width: 960, height: 540 }, { 'data-slide-id': 's-1' });
  const card = new ElementStub(
    'div',
    { left: 60, top: 80, width: 320, height: 180 },
    {},
    { backgroundColor: 'rgb(255, 255, 255)', borderTopWidth: '1px', borderTopStyle: 'solid' },
  );
  const title = new ElementStub('h3', { left: 100, top: 90, width: 200, height: 28 }, {}, { fontSize: '26px', fontWeight: '700' }, '安全防护');

  const iconSvg = new ElementStub(
    'svg',
    { left: 72, top: 92, width: 28, height: 28 },
    {
      'data-studio-icon': 'ast_ico123456789',
      'data-studio-icon-applied': 'ast_ico123456789',
      'data-asset-id': 'ast_ico123456789',
      viewBox: '0 0 24 24',
      style: 'width:28px;height:28px;color:var(--accent);',
    },
  );
  const group = new ElementStub('g', { left: 74, top: 94, width: 24, height: 24 });
  const pathEl = new ElementStub('path', { left: 74, top: 94, width: 24, height: 24 }, { d: 'M12 2L4 5v6c0 5.5 3.8 10.7 8 12' });
  const circle = new ElementStub('circle', { left: 82, top: 102, width: 8, height: 8 }, { cx: '12', cy: '12', r: '4' });
  group.append(pathEl, circle);
  iconSvg.append(group);

  const builtinIconSvg = new ElementStub(
    'svg',
    { left: 72, top: 132, width: 24, height: 24 },
    { 'data-studio-icon': 'builtin:ri-shield-check-line', viewBox: '0 0 24 24' },
  );
  const builtinRect = new ElementStub('rect', { left: 74, top: 134, width: 20, height: 20 });
  builtinIconSvg.append(builtinRect);

  const managedSvgOnlyAsset = new ElementStub(
    'svg',
    { left: 112, top: 132, width: 32, height: 32 },
    { 'data-asset-id': 'ast_svg987654321', viewBox: '0 0 32 32' },
  );
  const assetPath = new ElementStub('path', { left: 114, top: 134, width: 28, height: 28 }, { d: 'M2 2h28v28H2z' });
  managedSvgOnlyAsset.append(assetPath);

  const bitmapIconImg = new ElementStub(
    'img',
    { left: 160, top: 132, width: 28, height: 28 },
    { 'data-studio-icon': 'ast_ico_png_01', 'data-asset-id': 'ast_ico_png_01', src: 'assets/lib-ico.png' },
  );

  card.append(iconSvg, title, builtinIconSvg, managedSvgOnlyAsset, bitmapIconImg);
  section.append(card);

  const { rawPosted, clickTarget, hoverTarget, sendCommand, readGuestMessage } = await bootGuestSandbox([section]);

  hoverTarget(pathEl);
  assert.equal(iconSvg.hasAttribute('data-studio-point-hover'), true);
  assert.equal(pathEl.hasAttribute('data-studio-point-hover'), false);

  const pickPath = clickTarget(pathEl);
  assert.equal(pickPath.type, 'point-pick');
  assert.equal(pickPath.tagName, 'svg');
  assert.deepEqual(pickPath.elementPath, [0, 0]);
  assert.equal(pickPath.role, '自定义图标');
  assert.equal(pickPath.iconId, 'ast_ico123456789');
  assert.equal(pickPath.assetId, 'ast_ico123456789');
  assert.match(pickPath.outerHtmlSnippet, /data-studio-icon="ast_ico123456789"/);
  assert.match(pickPath.outerHtmlSnippet, /data-asset-id="ast_ico123456789"/);
  assert.ok(readGuestMessage(pickPath));

  const pickCircle = clickTarget(circle);
  assert.equal(pickCircle.tagName, 'svg');
  assert.deepEqual(pickCircle.elementPath, [0, 0]);
  assert.equal(pickCircle.role, '自定义图标');
  assert.equal(pickCircle.iconId, 'ast_ico123456789');
  assert.equal(pickCircle.assetId, 'ast_ico123456789');

  sendCommand({ __studioCmd: 'expand-point-target', anchorId: pickCircle.anchorId });
  const expandedCard = rawPosted.at(-1);
  assert.equal(expandedCard.type, 'point-pick');
  assert.equal(expandedCard.anchorId, pickCircle.anchorId);
  assert.equal(expandedCard.tagName, 'div');
  assert.deepEqual(expandedCard.elementPath, [0]);
  assert.equal('iconId' in expandedCard, false);
  assert.equal('assetId' in expandedCard, false);
  assert.equal(card.hasAttribute('data-studio-point-target'), true);
  assert.equal(iconSvg.hasAttribute('data-studio-point-target'), false);

  const pickTitle = clickTarget(title);
  assert.equal(pickTitle.tagName, 'h3');
  assert.equal('iconId' in pickTitle, false);
  assert.equal('assetId' in pickTitle, false);

  const pickBuiltin = clickTarget(builtinRect);
  assert.equal(pickBuiltin.tagName, 'svg');
  assert.deepEqual(pickBuiltin.elementPath, [0, 2]);
  assert.equal(pickBuiltin.role, '自定义图标');
  assert.equal(pickBuiltin.iconId, 'builtin:ri-shield-check-line');
  assert.equal('assetId' in pickBuiltin, false);

  const pickAssetSvg = clickTarget(assetPath);
  assert.equal(pickAssetSvg.tagName, 'svg');
  assert.deepEqual(pickAssetSvg.elementPath, [0, 3]);
  assert.equal(pickAssetSvg.role, '矢量图示');
  assert.equal(pickAssetSvg.assetId, 'ast_svg987654321');
  assert.equal('iconId' in pickAssetSvg, false);

  const pickBitmapIcon = clickTarget(bitmapIconImg);
  assert.equal(pickBitmapIcon.tagName, 'img');
  assert.deepEqual(pickBitmapIcon.elementPath, [0, 4]);
  assert.equal(pickBitmapIcon.role, '自定义图标');
  assert.equal(pickBitmapIcon.iconId, 'ast_ico_png_01');
  assert.equal(pickBitmapIcon.assetId, 'ast_ico_png_01');
});

test('ordinary decorative small 28x28 <svg> without data-studio-icon or data-asset-id remains filtered by 90px threshold', async () => {
  const section = new ElementStub('section', { left: 0, top: 0, width: 960, height: 540 }, { 'data-slide-id': 's-2' });

  const card = new ElementStub(
    'div',
    { left: 40, top: 40, width: 320, height: 160 },
    {},
    { backgroundColor: 'rgb(255, 255, 255)', borderTopWidth: '1px', borderTopStyle: 'solid' },
  );
  const cardDecorSvg = new ElementStub('svg', { left: 56, top: 56, width: 28, height: 28 });
  const cardDecorPath = new ElementStub('path', { left: 58, top: 58, width: 24, height: 24 });
  cardDecorSvg.append(cardDecorPath);
  const cardCopy = new ElementStub('p', { left: 96, top: 56, width: 220, height: 24 }, {}, {}, '常规特性说明');
  card.append(cardDecorSvg, cardCopy);

  const plainRow = new ElementStub('div', { left: 40, top: 230, width: 300, height: 40 }, {}, { display: 'flex' });
  const rowDecorSvg = new ElementStub('svg', { left: 44, top: 236, width: 28, height: 28 });
  const rowDecorPath = new ElementStub('path', { left: 46, top: 238, width: 24, height: 24 });
  rowDecorSvg.append(rowDecorPath);
  const rowText = new ElementStub('span', { left: 84, top: 240, width: 160, height: 20 }, {}, {}, '辅助标签');
  plainRow.append(rowDecorSvg, rowText);

  const standaloneDecorSvg = new ElementStub('svg', { left: 420, top: 60, width: 28, height: 28 });
  const standaloneDecorPath = new ElementStub('path', { left: 422, top: 62, width: 24, height: 24 });
  standaloneDecorSvg.append(standaloneDecorPath);

  const blankAttrSvg = new ElementStub(
    'svg',
    { left: 480, top: 60, width: 28, height: 28 },
    { 'data-studio-icon': '   ', 'data-asset-id': '' },
  );
  const blankAttrPath = new ElementStub('path', { left: 482, top: 62, width: 24, height: 24 });
  blankAttrSvg.append(blankAttrPath);

  section.append(card, plainRow, standaloneDecorSvg, blankAttrSvg);

  const { clickTarget, hoverTarget } = await bootGuestSandbox([section]);

  const pickCard = clickTarget(cardDecorPath);
  assert.equal(pickCard.type, 'point-pick');
  assert.equal(pickCard.tagName, 'div');
  assert.deepEqual(pickCard.elementPath, [0]);
  assert.equal(pickCard.role, '图示容器');
  assert.equal('assetId' in pickCard, false);
  assert.equal('iconId' in pickCard, false);

  const pickRow = clickTarget(rowDecorPath);
  assert.equal(pickRow.type, 'point-pick');
  assert.equal(pickRow.tagName, 'div');
  assert.deepEqual(pickRow.elementPath, [1]);
  assert.equal('assetId' in pickRow, false);
  assert.equal('iconId' in pickRow, false);

  hoverTarget(standaloneDecorPath);
  assert.equal(standaloneDecorSvg.hasAttribute('data-studio-point-hover'), false);
  const pickStandalone = clickTarget(standaloneDecorPath);
  assert.equal(pickStandalone.type, 'point-clear');
  assert.equal(standaloneDecorSvg.hasAttribute('data-studio-point-target'), false);

  const pickBlankAttr = clickTarget(blankAttrPath);
  assert.equal(pickBlankAttr.type, 'point-clear');
  assert.equal(blankAttrSvg.hasAttribute('data-studio-point-target'), false);
});

test('<img> with data-asset-id reports assetId and role 资源库图片 even inside a styled card', async () => {
  const section = new ElementStub('section', { left: 0, top: 0, width: 960, height: 540 }, { 'data-slide-id': 's-3' });
  const card = new ElementStub(
    'div',
    { left: 60, top: 60, width: 420, height: 280 },
    {},
    { backgroundColor: 'rgb(255, 255, 255)', borderTopWidth: '1px', borderTopStyle: 'solid' },
  );
  const libImg = new ElementStub(
    'img',
    { left: 80, top: 80, width: 360, height: 180 },
    { 'data-asset-id': 'ast_img123456789', src: 'assets/lib-product.png', alt: '产品主界面' },
  );
  const caption = new ElementStub('p', { left: 80, top: 276, width: 360, height: 24 }, {}, {}, '控制台实时视图');
  card.append(libImg, caption);

  const header = new ElementStub('header', { left: 0, top: 0, width: 960, height: 48 });
  const logoImg = new ElementStub(
    'img',
    { left: 24, top: 10, width: 120, height: 28 },
    { 'data-asset-id': 'ast_logo_light', src: 'assets/lib-logo.png' },
  );
  header.append(logoImg);

  section.append(card, header);

  const { clickTarget, readGuestMessage } = await bootGuestSandbox([section]);

  const pickImg = clickTarget(libImg);
  assert.equal(pickImg.type, 'point-pick');
  assert.equal(pickImg.tagName, 'img');
  assert.deepEqual(pickImg.elementPath, [0, 0]);
  assert.equal(pickImg.role, '资源库图片');
  assert.equal(pickImg.assetId, 'ast_img123456789');
  assert.equal('iconId' in pickImg, false);
  assert.deepEqual(pickImg.parentPath, [0]);
  assert.equal(pickImg.parentRole, '卡片区块');
  assert.ok(readGuestMessage(pickImg));

  const pickLogo = clickTarget(logoImg);
  assert.equal(pickLogo.type, 'point-pick');
  assert.equal(pickLogo.tagName, 'img');
  assert.equal(pickLogo.role, '资源库图片');
  assert.equal(pickLogo.assetId, 'ast_logo_light');
  assert.equal('iconId' in pickLogo, false);
  assert.equal('parentPath' in pickLogo, false, 'logo inside chrome <header> does not expand to header');
});

test('existing <image-slot>, large <svg> (>= 90px), showcase block, and chart block keep 100% backward compatibility', async () => {
  const section = new ElementStub('section', { left: 0, top: 0, width: 960, height: 540 }, { 'data-slide-id': 's-4' });

  const managedSlot = new ElementStub(
    'image-slot',
    { left: 40, top: 40, width: 320, height: 180 },
    { id: 'p04-hero', 'data-asset-id': 'ast_slot123456789', src: 'assets/lib-hero.png', 'data-source': 'user' },
  );
  const plainSlot = new ElementStub(
    'image-slot',
    { left: 40, top: 240, width: 320, height: 180 },
    { id: 'p04-plain', src: 'assets/local.png' },
  );
  const largeSvg = new ElementStub('svg', { left: 400, top: 40, width: 200, height: 100 });
  const largeSvgPath = new ElementStub('path', { left: 410, top: 50, width: 180, height: 80 });
  largeSvg.append(largeSvgPath);

  const showcaseRoot = new ElementStub(
    'div',
    { left: 400, top: 180, width: 480, height: 220 },
    { 'data-primitive-root': 'showcase', 'data-primitive-revision': '2', 'data-primitive-key': 'abcdef0123456789abcdef01' },
  );
  const showcaseBlock = new ElementStub(
    'div',
    { left: 400, top: 180, width: 480, height: 220 },
    { 'data-primitive-id': 'window-main', 'data-label': '主界面窗口' },
  );
  const showcasePart = new ElementStub(
    'div',
    { left: 416, top: 220, width: 200, height: 120 },
    { 'data-primitive-part': 'marker-1', 'data-label': '序号标注 #1' },
  );
  showcaseBlock.append(showcasePart);
  showcaseRoot.append(showcaseBlock);

  const chartRoot = new ElementStub(
    'div',
    { left: 400, top: 410, width: 480, height: 110 },
    { 'data-chart-root': '', 'data-chart-revision': '4', 'data-chart-key': '0123456789abcdef01234567' },
  );
  const chartBlock = new ElementStub(
    'div',
    { left: 400, top: 410, width: 480, height: 110 },
    { 'data-chart-id': 'rev-chart', 'data-chart-kind': 'column', 'data-label': '季度营收' },
  );
  const chartPart = new ElementStub(
    'svg',
    { left: 420, top: 420, width: 40, height: 80 },
    { 'data-chart-part': 'q4', 'data-chart-row': 'q4', 'data-label': 'Q4' },
  );
  chartBlock.append(chartPart);
  chartRoot.append(chartBlock);

  section.append(managedSlot, plainSlot, largeSvg, showcaseRoot, chartRoot);

  const { clickTarget, readGuestMessage } = await bootGuestSandbox([section]);

  const pickManagedSlot = clickTarget(managedSlot);
  assert.equal(pickManagedSlot.type, 'point-pick');
  assert.equal(pickManagedSlot.tagName, 'image-slot');
  assert.equal(pickManagedSlot.slotId, 'p04-hero');
  assert.equal(pickManagedSlot.role, '配图槽位');
  assert.equal(pickManagedSlot.assetId, 'ast_slot123456789');
  assert.equal('iconId' in pickManagedSlot, false);
  assert.ok(readGuestMessage(pickManagedSlot));

  const pickPlainSlot = clickTarget(plainSlot);
  assert.equal(pickPlainSlot.type, 'point-pick');
  assert.equal(pickPlainSlot.tagName, 'image-slot');
  assert.equal(pickPlainSlot.slotId, 'p04-plain');
  assert.equal(pickPlainSlot.role, '配图槽位');
  assert.equal('assetId' in pickPlainSlot, false);
  assert.equal('iconId' in pickPlainSlot, false);

  const pickLargeSvg = clickTarget(largeSvgPath);
  assert.equal(pickLargeSvg.type, 'point-pick');
  assert.equal(pickLargeSvg.tagName, 'svg');
  assert.deepEqual(pickLargeSvg.elementPath, [2]);
  assert.equal(pickLargeSvg.role, '矢量图示');
  assert.equal('assetId' in pickLargeSvg, false);
  assert.equal('iconId' in pickLargeSvg, false);

  const pickShowcase = clickTarget(showcasePart);
  assert.equal(pickShowcase.type, 'point-pick');
  assert.equal(pickShowcase.blockId, 'window-main');
  assert.equal(pickShowcase.partId, 'marker-1');
  assert.equal(pickShowcase.compositionRevision, 2);
  assert.equal(pickShowcase.compositionKey, 'abcdef0123456789abcdef01');
  assert.equal(pickShowcase.role, '序号标注 #1');
  assert.equal('assetId' in pickShowcase, false);
  assert.equal('iconId' in pickShowcase, false);
  assert.ok(readGuestMessage(pickShowcase));

  const pickChart = clickTarget(chartPart);
  assert.equal(pickChart.type, 'point-pick');
  assert.equal(pickChart.blockId, 'rev-chart');
  assert.equal(pickChart.partId, 'q4');
  assert.equal(pickChart.compositionRevision, 4);
  assert.equal(pickChart.compositionKey, '0123456789abcdef01234567');
  assert.equal(pickChart.role, 'Q4 · 柱形');
  assert.equal('assetId' in pickChart, false);
  assert.equal('iconId' in pickChart, false);
  assert.ok(readGuestMessage(pickChart));
});

// ═════════════════════════════════════════════════════════════════════════════
// Part 4: Per-Asset Role Inference & Brand Logo Isolation
// ═════════════════════════════════════════════════════════════════════════════

test('pure style reference prompts infer reference and bare 备选 in business copy stays mandatory', () => {
  for (const phrase of [
    '这张图仅作风格参考',
    '仅作风格参考，帮我生成新品发布会 PPT',
    '参考风格来设计整体页面氛围',
    'style reference',
    'Use this screenshot as a style reference only',
    'Use this cover as a visual reference',
    'for reference only',
    '仅作视觉参考，不要放到封面里',
    '竞品 Logo 仅作风格参考',
    '作为参考即可，不必原图贴入',
    '希望整体风格类似这张视觉稿',
    '这张图作为备选素材',
    '把这张图片留作备选',
    '备选图片，酌情使用',
    '酌情使用，保持整体统一',
    '参考这张来做配图基调',
  ]) {
    assert.equal(inferAssetRoleHintFromPrompt(phrase), 'reference', `expected 'reference' for prompt: ${phrase}`);
  }

  for (const phrase of [
    '把这张架构图原样放到第 2 页，再介绍三个备选方案',
    '请把产品架构图放进第 3 页，并对比主方案与两个备选方案',
    '对比三套备选技术架构，突出性能收益',
    '把品牌 Logo 放到封面左上角',
    '把这张图原样放到第 2 页，整体风格参考苹果发布会',
    '把这张图作为品牌 Logo 使用',
    '用这张图作为封面主图',
    '请制作一份企业云原生技术汇报 PPT',
    '把这张产品架构图放到第 2 页',
    '请根据我上传的参考资料，制作完整的演示文稿 PPT。',
    '请结合我发送的设计参考文件进行分析与处理。',
    '',
  ]) {
    assert.equal(inferAssetRoleHintFromPrompt(phrase), 'mandatory', `expected 'mandatory' for prompt: ${phrase}`);
  }
});

test('inferAssetRoleHintForAsset resolves per-asset local context across mixed multi-asset prompts', () => {
  const mixed = '把 @系统架构图 原样放到第 2 页，@竞品样式 仅作风格参考';
  const allNames = ['系统架构图.png', '竞品样式.png'];
  assert.equal(inferAssetRoleHintForAsset(mixed, '系统架构图.png', allNames), 'mandatory');
  assert.equal(inferAssetRoleHintForAsset(mixed, '竞品样式.png', allNames), 'reference');
  assert.equal(inferAssetRoleHintForAsset(mixed, '系统架构图.png'), 'mandatory');
  assert.equal(inferAssetRoleHintForAsset(mixed, '竞品样式.png'), 'reference');

  const reversed = '@竞品样式 仅作风格参考，把 @系统架构图 原样放到第 2 页';
  assert.equal(inferAssetRoleHintForAsset(reversed, '竞品样式.png', allNames), 'reference');
  assert.equal(inferAssetRoleHintForAsset(reversed, '系统架构图.png', allNames), 'mandatory');

  const commaSplit = '@系统架构图，原样放到第 2 页；@竞品样式，仅作风格参考';
  assert.equal(inferAssetRoleHintForAsset(commaSplit, '系统架构图.png', allNames), 'mandatory');
  assert.equal(inferAssetRoleHintForAsset(commaSplit, '竞品样式.png', allNames), 'reference');

  const noComma = '把 @产品架构图 放到第 2 页并将 @竞品封面 仅作风格参考';
  const pairNoComma = ['产品架构图.png', '竞品封面.png'];
  assert.equal(inferAssetRoleHintForAsset(noComma, '产品架构图.png', pairNoComma), 'mandatory');
  assert.equal(inferAssetRoleHintForAsset(noComma, '竞品封面.png', pairNoComma), 'reference');

  const logoOverlap = '请把 Logo 放到封面左上角，竞品Logo 仅作风格参考';
  const logoPair = ['Logo.png', '竞品Logo.png'];
  assert.equal(inferAssetRoleHintForAsset(logoOverlap, 'Logo.png', logoPair), 'mandatory');
  assert.equal(inferAssetRoleHintForAsset(logoOverlap, '竞品Logo.png', logoPair), 'reference');

  const sharedRef = '请将 @风格图A 和 @风格图B 仅作风格参考，把 @系统架构图 原样放到第 2 页';
  const sharedNames = ['风格图A.png', '风格图B.png', '系统架构图.png'];
  assert.equal(inferAssetRoleHintForAsset(sharedRef, '风格图A.png', sharedNames), 'reference');
  assert.equal(inferAssetRoleHintForAsset(sharedRef, '风格图B.png', sharedNames), 'reference');
  assert.equal(inferAssetRoleHintForAsset(sharedRef, '系统架构图.png', sharedNames), 'mandatory');

  const withAltOptions = '把 @系统架构图 原样放到第 2 页，再介绍三个备选方案，@竞品样式 仅作风格参考';
  assert.equal(inferAssetRoleHintForAsset(withAltOptions, '系统架构图.png', allNames), 'mandatory');
  assert.equal(inferAssetRoleHintForAsset(withAltOptions, '竞品样式.png', allNames), 'reference');

  const otherTaggedRef = '制作年度技术规划 PPT，@竞品Logo 仅作风格参考';
  assert.equal(inferAssetRoleHintForAsset(otherTaggedRef, '品牌Logo.png', ['竞品Logo.png', '品牌Logo.png']), 'mandatory');
  assert.equal(inferAssetRoleHintForAsset(otherTaggedRef, '竞品Logo.png', ['竞品Logo.png', '品牌Logo.png']), 'reference');

  assert.equal(inferAssetRoleHintForAsset('这张图仅作风格参考', '竞品Logo.png', ['竞品Logo.png']), 'reference');
  assert.equal(inferAssetRoleHintForAsset('style reference', 'mood-board.png', ['mood-board.png']), 'reference');
  assert.equal(
    inferAssetRoleHintForAsset('把这张架构图原样放到第 2 页，再介绍三个备选方案', 'arch-v2.png', ['arch-v2.png']),
    'mandatory',
  );
});

test('startFromHub and sendChat resolve style reference intent without false positives and respect explicit roleHint override', async () => {
  await withIsolatedEnv(async () => {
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

    const { studio, recordedCalls } = createCapturingStudio(assets);

    // 1. startFromHub with roleHint: undefined + "仅作风格参考" -> inferred as 'reference'
    const hubRefRes = await studio.startFromHub({
      prompt: '仅作风格参考，制作一份年度技术规划 PPT',
      styleId: 'cobalt-white',
      attachments: [],
      assetRefs: [{ assetId: styleMood.asset.id, name: styleMood.asset.name, kind: styleMood.asset.kind, scope: styleMood.asset.scope }],
    });
    assert.ok(hubRefRes?.projectId);
    await (studio as unknown as { pendingHubChat?: Promise<void> | null }).pendingHubChat;

    const hubRefProj = studio.project!;
    assert.ok(hubRefProj.referenceAssetIds?.includes(styleMood.asset.id));
    assert.ok(hubRefProj.referenceAssetRelPaths?.some((p) => p.includes(styleMood.asset.sha256.slice(0, 8))));
    assert.equal(studio.resolveProjectReferenceAssetPaths(hubRefProj).length, 1);
    assert.equal(recordedCalls[0].assetRefs?.[0]?.roleHint, 'reference');
    assert.ok(recordedCalls[0].userPrompt.includes('视觉参考'));
    assert.equal(recordedCalls[0].userPrompt.includes('必用素材'), false);

    // 2. startFromHub with roleHint: undefined + ordinary prompt -> 'mandatory'
    const hubMandRes = await studio.startFromHub({
      prompt: '请制作一份产品发布演示文稿',
      styleId: 'cobalt-white',
      attachments: [],
      assetRefs: [{ assetId: prodShot.asset.id, name: prodShot.asset.name, kind: prodShot.asset.kind, scope: prodShot.asset.scope }],
    });
    assert.ok(hubMandRes?.projectId);
    await (studio as unknown as { pendingHubChat?: Promise<void> | null }).pendingHubChat;
    assert.equal(studio.project!.referenceAssetIds?.includes(prodShot.asset.id) ?? false, false);
    assert.equal(studio.project!.referenceAssetRelPaths?.length ?? 0, 0);
    assert.equal(recordedCalls[1].assetRefs?.[0]?.roleHint, 'mandatory');
    assert.ok(recordedCalls[1].userPrompt.includes('必用素材'));

    // 3. sendChat with roleHint: undefined + "仅作风格参考" -> inferred as 'reference'
    const chatProj = await studio.createProject('sendChat 意图推断测试', 'cobalt-white');
    await ensureDeckScaffold(chatProj.id, 'cobalt-white');
    await saveStudioProject(chatProj);
    await studio.openProject(chatProj.id);

    await studio.sendChat({
      prompt: '仅作风格参考，重新规划整体视觉风格',
      assetRefs: [{ assetId: styleMood.asset.id, name: styleMood.asset.name, kind: styleMood.asset.kind, scope: styleMood.asset.scope }],
    });
    assert.ok(studio.project!.referenceAssetIds?.includes(styleMood.asset.id));
    assert.ok(studio.project!.referenceAssetRelPaths?.some((p) => p.includes(styleMood.asset.sha256.slice(0, 8))));
    assert.equal(recordedCalls[2].assetRefs?.[0]?.roleHint, 'reference');
    assert.ok(recordedCalls[2].userPrompt.includes('视觉参考'));

    // 4. sendChat with roleHint: undefined + ordinary prompt -> 'mandatory'
    await studio.sendChat({
      prompt: '把这张产品架构图展示在核心架构页',
      assetRefs: [{ assetId: prodShot.asset.id, name: prodShot.asset.name, kind: prodShot.asset.kind, scope: prodShot.asset.scope }],
    });
    assert.equal(studio.project!.referenceAssetIds?.includes(prodShot.asset.id) ?? false, false);
    assert.equal(recordedCalls[3].assetRefs?.[0]?.roleHint, 'mandatory');
    assert.ok(recordedCalls[3].userPrompt.includes('必用素材'));

    // 5. Explicit roleHint always overrides inference
    await studio.sendChat({
      prompt: '仅作风格参考，但此图显式指定必用',
      assetRefs: [
        { assetId: prodShot.asset.id, name: prodShot.asset.name, kind: prodShot.asset.kind, scope: prodShot.asset.scope, roleHint: 'mandatory' },
      ],
    });
    assert.equal(recordedCalls[4].assetRefs?.[0]?.roleHint, 'mandatory');

    assets.shutdown();
  });
});

test('competitor reference Logo never binds outline.logoAsset/logoAssetDark and never preempts default brand Logos', async () => {
  await withIsolatedEnv(async () => {
    const assets = new AssetLibraryService({ idleSweepDelayMs: 0 });
    await assets.init();

    const defaultLight = await assets.ingestBytes({
      name: '默认浅底品牌Logo.png',
      bytes: makeMinimalPng(320, 100, { alpha: true, seed: 11 }),
      kind: 'logo',
      logoVariant: 'light-bg',
    });
    const defaultDark = await assets.ingestBytes({
      name: '默认深底品牌Logo.png',
      bytes: makeMinimalPng(320, 100, { alpha: true, seed: 12 }),
      kind: 'logo',
      logoVariant: 'dark-bg',
    });
    await assets.setBrandDefault(defaultLight.asset.id, true);
    await assets.setBrandDefault(defaultDark.asset.id, true);

    const rivalLight = await assets.ingestBytes({
      name: '竞品浅底Logo.png',
      bytes: makeMinimalPng(300, 96, { alpha: true, seed: 21 }),
      kind: 'logo',
      logoVariant: 'light-bg',
    });
    const rivalDark = await assets.ingestBytes({
      name: '竞品深底Logo.png',
      bytes: makeMinimalPng(300, 96, { alpha: true, seed: 22 }),
      kind: 'logo',
      logoVariant: 'dark-bg',
    });

    const { studio, recordedCalls } = createCapturingStudio(assets);

    const hubRes = await studio.startFromHub({
      prompt: '这两张竞品 Logo 仅作风格参考，帮我制作一份企业年度汇报 PPT',
      styleId: 'cobalt-white',
      useBrandDefaults: true,
      attachments: [
        { id: 'att-rival-light', kind: 'image', name: rivalLight.asset.name, assetId: rivalLight.asset.id, assetKind: 'logo', assetScope: 'global' },
        { id: 'att-rival-dark', kind: 'image', name: rivalDark.asset.name, assetId: rivalDark.asset.id, assetKind: 'logo', assetScope: 'global' },
      ],
      assetRefs: [
        { assetId: rivalLight.asset.id, name: rivalLight.asset.name, kind: 'logo', scope: 'global' },
        { assetId: rivalDark.asset.id, name: rivalDark.asset.name, kind: 'logo', scope: 'global' },
      ],
    });
    assert.ok(hubRes?.projectId);
    await (studio as unknown as { pendingHubChat?: Promise<void> | null }).pendingHubChat;

    const proj1 = studio.project!;
    assert.ok(proj1.outline?.logoAsset?.includes(defaultLight.asset.id.slice(4)));
    assert.ok(proj1.outline?.logoAssetDark?.includes(defaultDark.asset.id.slice(4)));
    assert.equal(proj1.outline?.logoAsset?.includes(rivalLight.asset.id.slice(4)), false);
    assert.equal(proj1.outline?.logoAssetDark?.includes(rivalDark.asset.id.slice(4)), false);
    assert.ok(proj1.referenceAssetIds?.includes(rivalLight.asset.id));
    assert.ok(proj1.referenceAssetIds?.includes(rivalDark.asset.id));
    for (const rivalId of [rivalLight.asset.id, rivalDark.asset.id]) {
      const uploaded = proj1.uploadedImages?.find((u) => u.sourceAssetId === rivalId);
      assert.ok(uploaded);
      assert.equal(uploaded.isLogo, false);
    }

    assert.equal(recordedCalls[0].assetRefs?.length, 2);
    assert.equal(recordedCalls[0].assetRefs?.[0]?.roleHint, 'reference');
    assert.equal(recordedCalls[0].assetRefs?.[1]?.roleHint, 'reference');
    assert.ok(recordedCalls[0].userPrompt.includes('视觉参考'));
    assert.ok(recordedCalls[0].userPrompt.includes('勿作为本稿品牌 Logo'));
    assert.equal(recordedCalls[0].userPrompt.includes('必用素材'), false);

    const hubNoDefaultsRes = await studio.startFromHub({
      prompt: '竞品 Logo 仅作风格参考，制作技术发布会 PPT',
      styleId: 'cobalt-white',
      useBrandDefaults: false,
      attachments: [{ id: 'att-rival-only', kind: 'image', name: rivalLight.asset.name, assetId: rivalLight.asset.id, assetKind: 'logo', assetScope: 'global' }],
    });
    assert.ok(hubNoDefaultsRes?.projectId);
    await (studio as unknown as { pendingHubChat?: Promise<void> | null }).pendingHubChat;
    const proj2 = studio.project!;
    assert.equal(proj2.outline?.logoAsset, undefined);
    assert.equal(proj2.outline?.logoAssetDark, undefined);
    assert.equal(recordedCalls[1].assetRefs?.[0]?.roleHint, 'reference');

    const chatProj = await studio.createProject('sendChat 参考Logo隔离测试', 'cobalt-white');
    await ensureDeckScaffold(chatProj.id, 'cobalt-white');
    await saveStudioProject(chatProj);
    await studio.openProject(chatProj.id);

    await studio.sendChat({
      prompt: '请制作企业介绍 PPT',
      useBrandDefaults: true,
      attachments: [{ id: 'chat-att-rival', kind: 'image', name: rivalLight.asset.name, assetId: rivalLight.asset.id, assetKind: 'logo', assetScope: 'global' }],
      assetRefs: [{ assetId: rivalLight.asset.id, name: rivalLight.asset.name, kind: 'logo', scope: 'global', roleHint: 'reference' }],
    });
    const proj3 = studio.project!;
    assert.ok(proj3.outline?.logoAsset?.includes(defaultLight.asset.id.slice(4)));
    assert.ok(proj3.outline?.logoAssetDark?.includes(defaultDark.asset.id.slice(4)));
    assert.equal(proj3.outline?.logoAsset?.includes(rivalLight.asset.id.slice(4)), false);
    assert.equal(recordedCalls[2].assetRefs?.[0]?.roleHint, 'reference');
    assert.ok(recordedCalls[2].userPrompt.includes('视觉参考'));
    assert.equal(recordedCalls[2].userPrompt.includes('必用素材'), false);

    assets.shutdown();
  });
});

test('local image attachment named like a logo respects reference roleHint and does not hijack outline.logoAsset', async () => {
  await withIsolatedEnv(async ({ root }) => {
    const assets = new AssetLibraryService({ idleSweepDelayMs: 0 });
    await assets.init();

    const defaultLight = await assets.ingestBytes({
      name: '默认品牌Logo.png',
      bytes: makeMinimalPng(320, 100, { alpha: true, seed: 31 }),
      kind: 'logo',
      logoVariant: 'light-bg',
    });
    await assets.setBrandDefault(defaultLight.asset.id, true);

    const rivalLocalPath = path.join(root, 'competitor-logo.png');
    const brandLocalPath = path.join(root, 'company-logo.png');
    await writeFile(rivalLocalPath, makeMinimalPng(280, 90, { alpha: true, seed: 32 }));
    await writeFile(brandLocalPath, makeMinimalPng(280, 90, { alpha: true, seed: 33 }));

    const { studio, recordedCalls } = createCapturingStudio(assets);

    const refHub = await studio.startFromHub({
      prompt: '这张图仅作风格参考，制作产品路线图 PPT',
      styleId: 'cobalt-white',
      useBrandDefaults: true,
      attachments: [{ id: 'local-rival', kind: 'image', name: 'competitor-logo.png', filePath: rivalLocalPath }],
    });
    assert.ok(refHub?.projectId);
    await (studio as unknown as { pendingHubChat?: Promise<void> | null }).pendingHubChat;

    const projRef = studio.project!;
    assert.ok(projRef.outline?.logoAsset?.includes(defaultLight.asset.id.slice(4)));
    const localRefImg = projRef.uploadedImages?.find((u) => u.name === 'competitor-logo.png');
    assert.ok(localRefImg);
    assert.equal(localRefImg.isLogo, false);
    assert.ok(projRef.referenceAssetRelPaths?.includes(localRefImg.assetRelPath));

    const chatProj = await studio.createProject('本地品牌Logo绑定测试', 'cobalt-white');
    await ensureDeckScaffold(chatProj.id, 'cobalt-white');
    await saveStudioProject(chatProj);
    await studio.openProject(chatProj.id);

    await studio.sendChat({
      prompt: '把这张公司 Logo 放到封面左上角',
      attachments: [{ id: 'local-brand', kind: 'image', name: 'company-logo.png', filePath: brandLocalPath }],
    });
    const localBrandImg = studio.project?.uploadedImages?.find((u) => u.name === 'company-logo.png');
    assert.ok(localBrandImg);
    assert.equal(localBrandImg.isLogo, true);
    assert.equal(studio.project?.outline?.logoAsset, localBrandImg.assetRelPath);
    assert.equal(recordedCalls[1].userPrompt.includes('仅作视觉参考'), false);

    assets.shutdown();
  });
});

test('mandatory brand Logos (neutral prompt or explicit cover placement) bind outline.logoAsset and outline.logoAssetDark', async () => {
  await withIsolatedEnv(async () => {
    const assets = new AssetLibraryService({ idleSweepDelayMs: 0 });
    await assets.init();

    const brandLight = await assets.ingestBytes({
      name: '公司浅底Logo.png',
      bytes: makeMinimalPng(320, 100, { alpha: true, seed: 41 }),
      kind: 'logo',
      logoVariant: 'light-bg',
    });
    const brandDark = await assets.ingestBytes({
      name: '公司深底Logo.png',
      bytes: makeMinimalPng(320, 100, { alpha: true, seed: 42 }),
      kind: 'logo',
      logoVariant: 'dark-bg',
    });

    const { studio, recordedCalls } = createCapturingStudio(assets);

    const hubRes = await studio.startFromHub({
      prompt: '请把公司 Logo 放到封面左上角，制作年度战略汇报 PPT',
      styleId: 'cobalt-white',
      attachments: [
        { id: 'att-light', kind: 'image', name: brandLight.asset.name, assetId: brandLight.asset.id, assetKind: 'logo', assetScope: 'global' },
        { id: 'att-dark', kind: 'image', name: brandDark.asset.name, assetId: brandDark.asset.id, assetKind: 'logo', assetScope: 'global' },
      ],
    });
    assert.ok(hubRes?.projectId);
    await (studio as unknown as { pendingHubChat?: Promise<void> | null }).pendingHubChat;

    const proj1 = studio.project!;
    assert.ok(proj1.outline?.logoAsset?.includes(brandLight.asset.id.slice(4)));
    assert.ok(proj1.outline?.logoAssetDark?.includes(brandDark.asset.id.slice(4)));
    assert.equal(proj1.referenceAssetIds?.length ?? 0, 0);
    assert.equal(proj1.uploadedImages?.find((u) => u.sourceAssetId === brandLight.asset.id)?.isLogo, true);
    assert.equal(proj1.uploadedImages?.find((u) => u.sourceAssetId === brandDark.asset.id)?.isLogo, true);
    assert.equal(recordedCalls[0].assetRefs?.[0]?.roleHint, 'mandatory');
    assert.equal(recordedCalls[0].assetRefs?.[1]?.roleHint, 'mandatory');
    assert.ok(recordedCalls[0].userPrompt.includes('必用素材'));

    const chatProj = await studio.createProject('sendChat 必用品牌Logo测试', 'cobalt-white');
    await ensureDeckScaffold(chatProj.id, 'cobalt-white');
    await saveStudioProject(chatProj);
    await studio.openProject(chatProj.id);

    await studio.sendChat({
      prompt: '请帮我设计一套产品发布会 PPT 大纲',
      assetRefs: [
        { assetId: brandLight.asset.id, name: brandLight.asset.name, kind: 'logo', scope: 'global' },
        { assetId: brandDark.asset.id, name: brandDark.asset.name, kind: 'logo', scope: 'global' },
      ],
    });
    assert.ok(studio.project?.outline?.logoAsset?.includes(brandLight.asset.id.slice(4)));
    assert.ok(studio.project?.outline?.logoAssetDark?.includes(brandDark.asset.id.slice(4)));
    assert.equal(recordedCalls[1].assetRefs?.[0]?.roleHint, 'mandatory');
    assert.equal(recordedCalls[1].assetRefs?.[1]?.roleHint, 'mandatory');

    assets.shutdown();
  });
});

test('mixed multi-asset turn separates mandatory vs reference roles end-to-end (including rival Logo ordered before brand Logo)', async () => {
  await withIsolatedEnv(async () => {
    const assets = new AssetLibraryService({ idleSweepDelayMs: 0 });
    await assets.init();

    const archDiagram = await assets.ingestBytes({
      name: '系统架构图.png',
      bytes: makeMinimalPng(1280, 720, { seed: 51 }),
      kind: 'product',
    });
    const rivalStyle = await assets.ingestBytes({
      name: '竞品样式.png',
      bytes: makeMinimalPng(1280, 720, { seed: 52 }),
      kind: 'illustration',
    });
    const rivalLogo = await assets.ingestBytes({
      name: '竞品Logo.png',
      bytes: makeMinimalPng(300, 96, { alpha: true, seed: 53 }),
      kind: 'logo',
      logoVariant: 'light-bg',
    });
    const brandLogo = await assets.ingestBytes({
      name: '品牌Logo.png',
      bytes: makeMinimalPng(300, 96, { alpha: true, seed: 54 }),
      kind: 'logo',
      logoVariant: 'light-bg',
    });

    const { studio, recordedCalls } = createCapturingStudio(assets);

    const mixedAttachments: StudioHubAttachment[] = [
      { id: 'att-arch', kind: 'image', name: archDiagram.asset.name, assetId: archDiagram.asset.id, assetKind: archDiagram.asset.kind, assetScope: archDiagram.asset.scope },
      { id: 'att-rival-style', kind: 'image', name: rivalStyle.asset.name, assetId: rivalStyle.asset.id, assetKind: rivalStyle.asset.kind, assetScope: rivalStyle.asset.scope },
    ];
    const mixedRefs: StudioAssetRef[] = [
      { assetId: archDiagram.asset.id, name: archDiagram.asset.name, kind: archDiagram.asset.kind, scope: archDiagram.asset.scope },
      { assetId: rivalStyle.asset.id, name: rivalStyle.asset.name, kind: rivalStyle.asset.kind, scope: rivalStyle.asset.scope },
    ];

    const hubMixed = await studio.startFromHub({
      prompt: '把 @系统架构图 原样放到第 2 页，@竞品样式 仅作风格参考',
      styleId: 'cobalt-white',
      attachments: mixedAttachments,
      assetRefs: mixedRefs,
    });
    assert.ok(hubMixed?.projectId);
    await (studio as unknown as { pendingHubChat?: Promise<void> | null }).pendingHubChat;

    const mixedProj = studio.project!;
    assert.equal(mixedProj.referenceAssetIds?.includes(archDiagram.asset.id) ?? false, false);
    assert.equal(mixedProj.referenceAssetIds?.includes(rivalStyle.asset.id), true);

    const mixedCall = recordedCalls[0];
    assert.equal(mixedCall.assetRefs?.find((r) => r.assetId === archDiagram.asset.id)?.roleHint, 'mandatory');
    assert.equal(mixedCall.assetRefs?.find((r) => r.assetId === rivalStyle.asset.id)?.roleHint, 'reference');
    assert.ok(mixedCall.userPrompt.includes(`必用素材「${archDiagram.asset.name}」`));
    assert.ok(mixedCall.userPrompt.includes(`视觉参考「${rivalStyle.asset.name}」`));

    const logoMixProj = await studio.createProject('双Logo同轮区分测试', 'cobalt-white');
    await ensureDeckScaffold(logoMixProj.id, 'cobalt-white');
    await saveStudioProject(logoMixProj);
    await studio.openProject(logoMixProj.id);

    await studio.sendChat({
      prompt: '@竞品Logo 仅作风格参考，把 @品牌Logo 放到封面左上角',
      attachments: [
        { id: 'att-rival-logo-first', kind: 'image', name: rivalLogo.asset.name, assetId: rivalLogo.asset.id, assetKind: 'logo', assetScope: 'global' },
        { id: 'att-brand-logo-second', kind: 'image', name: brandLogo.asset.name, assetId: brandLogo.asset.id, assetKind: 'logo', assetScope: 'global' },
      ],
      assetRefs: [
        { assetId: rivalLogo.asset.id, name: rivalLogo.asset.name, kind: 'logo', scope: 'global' },
        { assetId: brandLogo.asset.id, name: brandLogo.asset.name, kind: 'logo', scope: 'global' },
      ],
    });
    assert.ok(studio.project?.outline?.logoAsset?.includes(brandLogo.asset.id.slice(4)));
    assert.equal(studio.project?.outline?.logoAsset?.includes(rivalLogo.asset.id.slice(4)), false);
    assert.equal(studio.project?.uploadedImages?.find((u) => u.sourceAssetId === rivalLogo.asset.id)?.isLogo, false);
    assert.equal(studio.project?.uploadedImages?.find((u) => u.sourceAssetId === brandLogo.asset.id)?.isLogo, true);
    assert.equal(studio.project?.referenceAssetIds?.includes(rivalLogo.asset.id), true);
    assert.equal(studio.project?.referenceAssetIds?.includes(brandLogo.asset.id) ?? false, false);
    const logoMixCall = recordedCalls[1];
    assert.equal(logoMixCall.assetRefs?.find((r) => r.assetId === rivalLogo.asset.id)?.roleHint, 'reference');
    assert.equal(logoMixCall.assetRefs?.find((r) => r.assetId === brandLogo.asset.id)?.roleHint, 'mandatory');
    assert.ok(logoMixCall.userPrompt.includes(`视觉参考「${rivalLogo.asset.name}」`));
    assert.ok(logoMixCall.userPrompt.includes('仅作视觉参考，勿作为本稿品牌 Logo 使用'));
    assert.ok(logoMixCall.userPrompt.includes(`必用素材（品牌 Logo）「${brandLogo.asset.name}」`));

    const altProj = await studio.createProject('备选方案防误判测试', 'cobalt-white');
    await ensureDeckScaffold(altProj.id, 'cobalt-white');
    await saveStudioProject(altProj);
    await studio.openProject(altProj.id);

    await studio.sendChat({
      prompt: '把这张架构图原样放到第 2 页，再介绍三个备选方案',
      assetRefs: [{ assetId: archDiagram.asset.id, name: archDiagram.asset.name, kind: archDiagram.asset.kind, scope: archDiagram.asset.scope }],
    });
    assert.equal(studio.project?.referenceAssetIds?.length ?? 0, 0);
    assert.equal(recordedCalls[2].assetRefs?.[0]?.roleHint, 'mandatory');
    assert.ok(recordedCalls[2].userPrompt.includes(`必用素材「${archDiagram.asset.name}」`));

    assets.shutdown();
  });
});
