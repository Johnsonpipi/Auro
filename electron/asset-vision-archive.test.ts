import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { deflateSync } from 'node:zlib';
import JSZip from 'jszip';
import { parseFragment, type DefaultTreeAdapterTypes } from 'parse5';
import {
  ASSET_ZIP_MANIFEST_FILE,
  exportAssetsToZip,
  importAssetsFromZip,
  importAssetsFromZipBuffer,
  MAX_ASSET_ZIP_ARCHIVE_BYTES,
  MAX_ASSET_ZIP_ENTRIES,
  MAX_ASSET_ZIP_TOTAL_BYTES,
} from './asset-archive';
import {
  replaceSlideIconInHtml,
  resolveAndMaterializeSlideAssets,
} from './asset-materialize';
import {
  findClosestAssetIds,
  preRecallCandidateIconsForSlide,
  searchAssetLibrary,
} from './asset-search';
import { AssetLibraryService } from './asset-service';
import {
  ASSET_AI_CACHE_SCHEMA_VERSION,
  assetAiCacheAbsPath,
  assetBlobAbsPath,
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
  BUILTIN_ICON_CATEGORIES,
  buildBuiltinIconInlineSvg,
  getAllBuiltinIcons,
  getBuiltinIconById,
  isBuiltinIconId,
  listBuiltinIconSummaries,
  resolveBuiltinIconsFilePath,
  searchBuiltinIcons,
  type BuiltinIconEntry,
} from './builtin-icons';
import type { AgentMessage, AgentTurnResult } from './llm-agent';
import {
  getXmlLocalName,
  sanitizeSectionHtml,
  sanitizeSvgContent,
  stripExternalAssetAttributes,
} from './ppt-styles';
import {
  buildAgentSystemPrompt,
  buildInitialUserContextParts,
  clearRedactedHtmlCache,
  getActiveStudioAgentTools,
  invalidateStudioAgentSession,
  runStudioAgent,
  type StudioAgentHost,
  type StudioAgentRunParams,
} from './studio-agent';
import {
  buildCodexSlotImageArgs,
  buildGeminiSlotImageParts,
  generateSlotImage,
  resolveValidReferenceBitmaps,
} from './studio-image';
import { StudioService } from './studio-service';
import { compileShowcasePage } from './studio-showcase/compile';
import { buildShowcasePageForSlide, planShowcaseEdit } from './studio-showcase/edit';
import {
  parseShowcaseSection,
  showcaseDigest,
  showcaseEditKey,
  validateShowcaseComposition,
} from './studio-showcase/snapshot';
import type { ShowcaseSpec } from './studio-showcase/types';
import {
  ensureDeckScaffold,
  renderDeckHtmlFromProject,
  saveStudioProject,
  studioDeckDir,
  studioDeckHtmlPath,
  writeDeckHtmlFromProject,
} from './studio-store';
import type {
  AssetAiSemanticMeta,
  AssetSummary,
  LibraryAssetRecord,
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

const MONO_SHIELD_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="#1A56C2" d="M12 2L4 5v6c0 5.5 3.4 10.6 8 12 4.6-1.4 8-6.5 8-12V5l-8-3z"/></svg>';
const SIMPLE_SHIELD_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" aria-label="安全盾牌"><title>安全合规盾牌</title><path d="M12 2L4 5v6c0 5.5 3.4 10.6 8 12 4.6-1.4 8-6.5 8-12V5l-8-3z" fill="#1A56C2"/></svg>';
const UPDATED_SHIELD_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M12 1L3 4v7c0 6 4 11 9 12 5-1 9-6 9-12V4l-9-3zm-1 14l-3-3 1.4-1.4L11 12.2l4.6-4.6L17 9l-6 6z" fill="#0F172A"/></svg>';
const SIMPLE_LOGO_SVG_V1 =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 32"><rect x="2" y="4" width="24" height="24" fill="#111827"/></svg>';
const SIMPLE_LOGO_SVG_V2 =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 32"><circle cx="16" cy="16" r="12" fill="#111827"/></svg>';

function sha256Hex(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function isElement(node: DefaultTreeAdapterTypes.Node): node is DefaultTreeAdapterTypes.Element {
  return 'tagName' in node;
}

function getAstAttr(el: DefaultTreeAdapterTypes.Element, name: string): string | undefined {
  const target = name.toLowerCase();
  return el.attrs?.find((a) => a.name.toLowerCase() === target)?.value;
}

function findFirstSvg(node: DefaultTreeAdapterTypes.ParentNode): DefaultTreeAdapterTypes.Element | null {
  for (const child of node.childNodes ?? []) {
    if (!('tagName' in child)) continue;
    if (getXmlLocalName(child.tagName.toLowerCase()) === 'svg') return child;
    const hit = findFirstSvg(child);
    if (hit) return hit;
  }
  return null;
}

function makeAiMeta(overrides: Partial<AssetAiSemanticMeta> = {}): AssetAiSemanticMeta {
  return {
    schemaVersion: 1,
    contentHash: 'a'.repeat(64),
    analyzedAt: '2026-12-30T00:00:00.000Z',
    source: 'vision',
    summaryZh: 'AI 生成的默认语义摘要',
    summaryEn: 'AI generated semantic summary',
    suggestedKind: 'icon',
    isUiScreenshot: false,
    suggestedTags: ['ai默认标签'],
    hasEmbeddedText: false,
    recommendedBg: 'any',
    ...overrides,
  };
}

function makeRecord(overrides: Partial<LibraryAssetRecord> & { id: string }): LibraryAssetRecord {
  const now = '2026-12-30T00:00:00.000Z';
  return {
    name: '测试资产',
    originalFileName: 'asset.png',
    kind: 'product',
    scope: 'global',
    tags: [],
    description: '',
    sha256: '0'.repeat(64),
    ext: 'png',
    mime: 'image/png',
    sizeBytes: 1024,
    usageCount: 0,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeProject(id: string, overrides?: Partial<StudioProject>): StudioProject {
  const now = '2026-12-30T00:00:00.000Z';
  return {
    id,
    title: 'M3 集成测试演示文稿',
    phase: 'intake',
    wikiId: 'wiki-m3',
    createdAt: now,
    updatedAt: now,
    deckVersion: 1,
    brief: { background: '企业技术汇报', notes: '', files: [] },
    uploadedImages: [],
    slides: [],
    messages: [],
    revisions: {},
    ...overrides,
  };
}

function getLastToolResults(messages: AgentMessage[]) {
  const last = messages[messages.length - 1];
  return last && last.role === 'tool' ? last.results : [];
}

function makeHost(
  project: StudioProject,
  assetService: AssetLibraryService,
  overrides?: Partial<StudioAgentHost>,
): StudioAgentHost {
  return {
    project,
    saveProject: async () => {
      await saveStudioProject(project);
    },
    writeDeckAndSyncCanvas: async () => {
      await writeDeckHtmlFromProject(project);
    },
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
      base64Jpeg: '',
    }),
    generateSlotImages: async () => ({ generated: 0, skippedUser: 0 }),
    generateSingleSlideFromSpec: async ({ slideSpec }) => ({
      sectionHtml: `<section data-layout="${slideSpec.layoutId}"><h1>${slideSpec.title}</h1></section>`,
    }),
    getVisibleLibraryRecords: async () => assetService.getVisibleRecordsForWiki(project.wikiId ?? null),
    getVisibleLibraryRecordsSync: () => assetService.getVisibleRecordsForWiki(project.wikiId ?? null),
    ...overrides,
  };
}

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
  invalidateAssetManifestCache();
  invalidateStudioAgentSession();
  clearRedactedHtmlCache();
  try {
    return await fn(dirs);
  } finally {
    invalidateAssetManifestCache();
    invalidateStudioAgentSession();
    clearRedactedHtmlCache();
    if (prevAssets === undefined) delete process.env.ASSET_LIB_TEST_ROOT;
    else process.env.ASSET_LIB_TEST_ROOT = prevAssets;
    if (prevStudio === undefined) delete process.env.STUDIO_TEST_ROOT;
    else process.env.STUDIO_TEST_ROOT = prevStudio;
  }
}

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'auro-asset-vision-archive-'));
});

after(async () => {
  invalidateStudioAgentSession();
  clearRedactedHtmlCache();
  invalidateAssetManifestCache();
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
});

// ═════════════════════════════════════════════════════════════════════════════
// Part 1: Curated Built-in RemixIcon Subset & Sanitization
// ═════════════════════════════════════════════════════════════════════════════

test('remix-subset.json meets curated count (240-360), compact size (<200KB), unique valid IDs, and 10 categories', () => {
  const jsonPath = resolveBuiltinIconsFilePath();
  const stats = statSync(jsonPath);
  assert.ok(
    stats.size > 20 * 1024 && stats.size < 200 * 1024,
    `Expected remix-subset.json size < 200KB, got ${(stats.size / 1024).toFixed(1)}KB`,
  );

  const all = getAllBuiltinIcons();
  assert.ok(all.length >= 240 && all.length <= 360, `Expected 240-360 icons, got ${all.length}`);

  const seen = new Set<string>();
  const categories = new Set<string>();
  for (const entry of all) {
    assert.ok(isBuiltinIconId(entry.id), `Invalid builtin icon id: ${entry.id}`);
    assert.ok(!seen.has(entry.id), `Duplicate builtin icon id: ${entry.id}`);
    seen.add(entry.id);
    assert.ok(entry.name.trim().length > 0, `Empty Chinese name for ${entry.id}`);
    assert.ok(entry.nameEn.trim().length > 0, `Empty English name for ${entry.id}`);
    assert.equal(entry.viewBox, '0 0 24 24', `Unexpected viewBox on ${entry.id}`);
    assert.ok(Array.isArray(entry.tags) && entry.tags.length > 0, `Missing tags on ${entry.id}`);
    assert.ok(entry.d.trim().length > 0, `Empty path d on ${entry.id}`);
    categories.add(entry.category);
  }

  for (const cat of BUILTIN_ICON_CATEGORIES) {
    assert.ok(categories.has(cat.id), `Missing expected icon category: ${cat.id}`);
  }
  assert.ok(categories.size >= 10, `Expected at least 10 categories, got ${categories.size}`);
  assert.equal(getAllBuiltinIcons(), all);
});

test('every built-in icon path matches official @remixicon/react SVG geometry verbatim', () => {
  let remixIcons: Record<string, (props: Record<string, unknown>) => { props?: { viewBox?: string; children?: unknown } }> | null = null;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    remixIcons = require('@remixicon/react');
  } catch {
    remixIcons = null;
  }
  assert.ok(remixIcons, 'Expected @remixicon/react to be installed in node_modules');

  const exportByRiId = new Map<string, (props: Record<string, unknown>) => { props?: { viewBox?: string; children?: unknown } }>();
  for (const [exportName, comp] of Object.entries(remixIcons)) {
    if (!exportName.startsWith('Ri') || typeof comp !== 'function') continue;
    const kebab = exportName
      .slice(2)
      .replace(/([a-z])([A-Z])/g, '$1-$2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2')
      .replace(/([a-zA-Z])(\d)/g, '$1-$2')
      .replace(/(\d)([A-Z])/g, '$1-$2')
      .toLowerCase();
    exportByRiId.set(`builtin:ri-${kebab}`, comp);
  }

  for (const entry of getAllBuiltinIcons()) {
    const comp = exportByRiId.get(entry.id);
    assert.ok(comp, `Icon ${entry.id} not found in installed @remixicon/react`);
    const rendered = comp({});
    assert.equal(rendered?.props?.viewBox, '0 0 24 24', `Unexpected RemixIcon viewBox for ${entry.id}`);
    const child = rendered?.props?.children as { type?: string; props?: { d?: string; fillRule?: string; 'fill-rule'?: string } } | undefined;
    assert.equal(child?.type, 'path', `Expected single <path> child for ${entry.id}`);
    assert.equal(child?.props?.fillRule, undefined, `Unexpected fillRule on ${entry.id}`);
    assert.equal(child?.props?.['fill-rule'], undefined, `Unexpected fill-rule on ${entry.id}`);
    assert.equal(entry.d, String(child?.props?.d ?? '').trim(), `Path d mismatch for ${entry.id}`);
  }
});

test('every built-in icon generates lossless monochrome inline SVG that passes sanitizeSvgContent without evenodd or unsafe tags', () => {
  const forbiddenRe = /evenodd|<script|<use|<style|lineargradient|radialgradient|<filter|javascript:/i;

  for (const entry of getAllBuiltinIcons()) {
    assert.ok(entry.d.trim().length > 0);
    assert.ok(!forbiddenRe.test(entry.d));

    const rawSvg = buildBuiltinIconInlineSvg(entry);
    assert.ok(!forbiddenRe.test(rawSvg));

    const sanitized = sanitizeSvgContent(rawSvg, { rejectEntity: true });
    assert.ok(!forbiddenRe.test(sanitized));

    const frag = parseFragment(sanitized);
    const svgEl = frag.childNodes.find((n): n is DefaultTreeAdapterTypes.Element => isElement(n) && n.tagName.toLowerCase() === 'svg');
    assert.ok(svgEl);
    assert.equal(getAstAttr(svgEl, 'data-studio-icon'), entry.id);
    assert.equal(getAstAttr(svgEl, 'data-studio-icon-applied'), entry.id);
    assert.equal(getAstAttr(svgEl, 'viewBox'), '0 0 24 24');
    assert.equal(getAstAttr(svgEl, 'fill'), 'currentColor');
    assert.equal(getAstAttr(svgEl, 'aria-hidden'), 'true');
    assert.equal(getAstAttr(svgEl, 'fill-rule'), undefined);

    const pathEls = (svgEl.childNodes ?? []).filter(
      (n): n is DefaultTreeAdapterTypes.Element => isElement(n) && n.tagName.toLowerCase() === 'path',
    );
    assert.equal(pathEls.length, 1);
    assert.equal(getAstAttr(pathEls[0], 'd'), entry.d);
    assert.equal(getAstAttr(pathEls[0], 'fill-rule'), undefined);
  }
});

test('buildBuiltinIconInlineSvg preserves safe style/className/extraAttrs and strips hostile attributes/CSS', () => {
  const shield = getBuiltinIconById('builtin:ri-shield-check-line');
  assert.ok(shield);

  const styledSvg = buildBuiltinIconInlineSvg(shield, {
    style: 'width:28px;height:28px;color:#1B1AB4;',
    className: 'feature-icon hero-badge',
    extraAttrs: 'width="28" height="28" data-label="安全盾牌" onclick="alert(1)" fill-rule="evenodd" data-studio-icon="forged"',
  });

  const sanitized = sanitizeSvgContent(styledSvg);
  const frag = parseFragment(sanitized);
  const svgEl = frag.childNodes.find((n): n is DefaultTreeAdapterTypes.Element => isElement(n) && n.tagName.toLowerCase() === 'svg');
  assert.ok(svgEl);
  assert.equal(getAstAttr(svgEl, 'data-studio-icon'), 'builtin:ri-shield-check-line');
  assert.equal(getAstAttr(svgEl, 'data-studio-icon-applied'), 'builtin:ri-shield-check-line');
  assert.equal(getAstAttr(svgEl, 'class'), 'feature-icon hero-badge');
  assert.equal(getAstAttr(svgEl, 'style'), 'width:28px;height:28px;color:#1B1AB4;');
  assert.equal(getAstAttr(svgEl, 'width'), '28');
  assert.equal(getAstAttr(svgEl, 'height'), '28');
  assert.equal(getAstAttr(svgEl, 'data-label'), '安全盾牌');
  assert.equal(getAstAttr(svgEl, 'onclick'), undefined);
  assert.equal(getAstAttr(svgEl, 'fill-rule'), undefined);

  const hostileStyleSvg = buildBuiltinIconInlineSvg(shield, {
    style: 'background:url(javascript:alert(1));fill-rule:evenodd;color:var(--accent);width:24px;',
  });
  assert.ok(!/javascript:/i.test(hostileStyleSvg));
  assert.ok(!/evenodd/i.test(hostileStyleSvg));
  assert.ok(/color:var\(--accent\)/i.test(hostileStyleSvg));

  const forgedEntry: BuiltinIconEntry = { ...shield, id: 'builtin:ri-bad" onclick="alert(1)' };
  assert.throws(() => buildBuiltinIconInlineSvg(forgedEntry), /Invalid built-in icon id/);

  const forgedPath: BuiltinIconEntry = { ...shield, d: 'M0 0"/><script>alert(1)</script><path d="M0 0' };
  assert.throws(() => buildBuiltinIconInlineSvg(forgedPath), /Invalid SVG path data/);
});

test('bilingual Chinese and English BM25 search hits high-relevance icons accurately', () => {
  const topIds = (query: string, limit = 5) => searchBuiltinIcons(query, { limit }).map((hit) => hit.entry.id);

  assert.ok(topIds('安全').some((id) => id.includes('shield') || id.includes('lock')));
  assert.ok(topIds('部署').some((id) => id.includes('cloud') || id.includes('server') || id.includes('instance') || id.includes('rocket')));
  assert.ok(topIds('增长').some((id) => id.includes('line-chart') || id.includes('arrow-right-up') || id.includes('funds') || id.includes('rocket')));
  assert.equal(topIds('rocket')[0], 'builtin:ri-rocket-2-line');
  assert.equal(topIds('database')[0], 'builtin:ri-database-2-line');

  const synonymExpectations: Array<[string, RegExp]> = [
    ['合规', /shield|pass-valid|scales|file-shield/],
    ['隐私', /shield-keyhole|eye-close|spy|lock/],
    ['云', /cloud/],
    ['AI', /ai-|brain|robot|sparkling|chat-ai/],
    ['芯片', /cpu/],
    ['算力', /cpu|server|instance/],
    ['架构', /organization-chart|stacked-chart|node-tree/],
    ['流程', /flow-chart|route|loop|task|refresh/],
    ['趋势', /line-chart|arrow-right-up|funds/],
    ['成本', /money|coin|wallet|coupon|calculator|arrow-right-down/],
    ['团队', /group|user-shared/],
    ['客户', /user|group|customer-service|contacts/],
    ['医疗', /hospital|heart-pulse|stethoscope|capsule|first-aid|syringe/],
    ['文档', /file-|book-/],
    ['搜索', /search/],
    ['设置', /settings|equalizer/],
    ['闪电', /flashlight/],
    ['速度', /speed|flashlight|timer|dashboard/],
    ['告警', /alarm|alert|error-warning|notification/],
    ['定位', /map-pin|crosshair|focus|navigation/],
    ['目标', /focus|crosshair|flag/],
    ['里程碑', /flag|road-map|calendar/],
  ];

  for (const [query, expectedRe] of synonymExpectations) {
    const hits = searchBuiltinIcons(query, { limit: 5 });
    assert.ok(hits.length > 0 && hits[0].score > 0);
    assert.ok(hits.some((h) => expectedRe.test(h.entry.id)), `Expected top 5 for "${query}" to match ${expectedRe}`);
  }

  assert.equal(searchBuiltinIcons('builtin:ri-shield-check-line', { limit: 3 })[0]?.entry.id, 'builtin:ri-shield-check-line');
});

test('category browsing, listBuiltinIconSummaries, and defensive invalid ID handling work cleanly', () => {
  const dataBrowse = searchBuiltinIcons('', { category: 'data', limit: 10 });
  assert.equal(dataBrowse.length, 10);
  assert.ok(dataBrowse.every((h) => h.entry.category === 'data' && h.score === 0));

  const techCloud = searchBuiltinIcons('cloud', { category: 'tech', limit: 10 });
  assert.ok(techCloud.length > 0 && techCloud.every((h) => h.entry.category === 'tech'));

  assert.deepEqual(searchBuiltinIcons('安全', { category: 'does-not-exist' }), []);
  assert.deepEqual(listBuiltinIconSummaries({ category: 'does-not-exist' }), []);
  assert.deepEqual(searchBuiltinIcons('安全', { limit: 0 }), []);

  const allSummaries = listBuiltinIconSummaries();
  assert.equal(allSummaries.length, getAllBuiltinIcons().length);
  const firstSummary = allSummaries[0];
  assert.ok(firstSummary.id && firstSummary.name && firstSummary.nameEn && firstSummary.viewBox && firstSummary.d);
  firstSummary.tags.push('mutated-tag-should-not-leak');
  assert.ok(!getAllBuiltinIcons()[0].tags.includes('mutated-tag-should-not-leak'));

  assert.equal(listBuiltinIconSummaries({ query: 'database', limit: 5 })[0]?.id, 'builtin:ri-database-2-line');

  for (const badId of [
    'builtin:ri-nonexistent',
    'builtin:ri-not-a-real-icon-999',
    'builtin:RI-SHIELD-CHECK-LINE',
    'builtin:ri-../etc/passwd',
    'ast_0123456789ab',
    'ri-shield-check-line',
    '',
    '   ',
  ]) {
    assert.equal(getBuiltinIconById(badId), null);
  }

  assert.equal(isBuiltinIconId('builtin:ri-shield-check-line'), true);
  assert.equal(isBuiltinIconId('builtin:ri-24-hours-line'), true);
  assert.equal(isBuiltinIconId('builtin:ri-UPPER-line'), false);
  assert.equal(isBuiltinIconId('builtin:ri-bad_underscore'), false);
  assert.equal(isBuiltinIconId('builtin:ri-'), false);
  assert.equal(isBuiltinIconId('ast_1234567890ab'), false);
});

// ═════════════════════════════════════════════════════════════════════════════
// Part 2: aiMeta Search, builtin:ri-* Agent Integration & Template Strip
// ═════════════════════════════════════════════════════════════════════════════

test('searchAssetLibrary integrates aiMeta BM25 with strict User-Wins weights and description-first summary fallback', () => {
  const userTagRec = makeRecord({
    id: 'ast_100000000001',
    name: '通用图标甲',
    kind: 'product',
    originalFileName: 'IMG_1001.png',
    tags: ['零信任网关'],
    aiMeta: makeAiMeta({ suggestedTags: ['通用素材'], summaryZh: '普通企业示意图', summaryEn: 'generic enterprise diagram' }),
  });
  const aiTagRec = makeRecord({
    id: 'ast_100000000002',
    name: '通用图标乙',
    kind: 'product',
    originalFileName: 'IMG_1002.png',
    aiMeta: makeAiMeta({ suggestedTags: ['零信任网关'], summaryZh: '普通企业示意图', summaryEn: 'generic enterprise diagram' }),
  });
  const userDescRec = makeRecord({
    id: 'ast_100000000003',
    name: '拓扑图甲',
    kind: 'illustration',
    originalFileName: 'IMG_1003.png',
    description: '多活灾备切换演练流程',
    aiMeta: makeAiMeta({ suggestedTags: ['架构'], summaryZh: 'AI 生成的辅助说明', summaryEn: 'helper diagram' }),
  });
  const aiDescRec = makeRecord({
    id: 'ast_100000000004',
    name: '拓扑图乙',
    kind: 'illustration',
    originalFileName: 'IMG_1004.png',
    aiMeta: makeAiMeta({ suggestedTags: ['架构'], summaryZh: '多活灾备切换演练流程', summaryEn: 'active-active disaster recovery failover' }),
  });
  const aiOnlyEnRec = makeRecord({
    id: 'ast_100000000005',
    name: 'IMG_9999',
    kind: 'product',
    originalFileName: 'IMG_9999.png',
    aiMeta: makeAiMeta({
      suggestedTags: ['telemetry', '可观测性'],
      summaryZh: '全链路指标追踪工作台',
      summaryEn: 'distributed observability telemetry console',
    }),
  });

  const records = [userTagRec, aiTagRec, userDescRec, aiDescRec, aiOnlyEnRec];

  const tagRes = searchAssetLibrary(records, { query: '零信任网关' });
  assert.equal(tagRes.hits.length, 2);
  assert.equal(tagRes.hits[0]?.assetId, userTagRec.id);
  assert.equal(tagRes.hits[1]?.assetId, aiTagRec.id);
  assert.ok(tagRes.hits[1]?.tags?.includes('零信任网关'));

  const descRes = searchAssetLibrary(records, { query: '多活灾备切换演练流程' });
  assert.equal(descRes.hits.length, 2);
  assert.equal(descRes.hits[0]?.assetId, userDescRec.id);
  assert.equal(descRes.hits[1]?.assetId, aiDescRec.id);
  assert.equal(descRes.hits[0]?.summary, '多活灾备切换演练流程');
  assert.equal(descRes.hits[1]?.summary, '多活灾备切换演练流程');

  const enRes = searchAssetLibrary(records, { query: 'observability telemetry' });
  assert.equal(enRes.hits[0]?.assetId, aiOnlyEnRec.id);
  assert.equal(enRes.hits[0]?.summary, '全链路指标追踪工作台');
});

test('searchAssetLibrary(kind:"icon") prioritizes custom icons (x1.6) over builtin:ri-*, honors includeBuiltinIcons defaults, and stays <2800 chars', () => {
  const customShield = makeRecord({
    id: 'ast_200000000001',
    name: '企业自定义盾牌',
    originalFileName: 'corp-shield.svg',
    kind: 'icon',
    scope: 'global',
    ext: 'svg',
    mime: 'image/svg+xml',
    iconColorMode: 'monochrome',
    svgMeta: { viewBox: '0 0 24 24', isSimpleVector: true, isMonochrome: true, hasComplexFeatures: false },
    tags: ['安全', '防护'],
    description: '企业专属安全防护图标',
  });
  const customProduct = makeRecord({
    id: 'ast_200000000002',
    name: '安全防护产品界面',
    kind: 'product',
    scope: 'global',
    tags: ['安全', '防护'],
    description: '核心安全工作台截图',
  });

  const iconRes = searchAssetLibrary([customShield, customProduct], { query: '安全', kind: 'icon', limit: 14 });
  assert.equal(iconRes.ok, true);
  assert.equal(iconRes.hits[0]?.assetId, customShield.id);
  const builtinHits = iconRes.hits.filter((h) => h.scope === 'builtin');
  assert.ok(builtinHits.length >= 3);
  for (const hit of builtinHits) {
    assert.ok(isBuiltinIconId(hit.assetId));
    assert.equal(hit.kind, 'icon');
    assert.equal(hit.scope, 'builtin');
    assert.equal(hit.svgTintable, true);
    assert.ok(hit.name.length > 0 && JSON.stringify(hit).length <= 200);
  }
  const serializedIconRes = JSON.stringify(iconRes);
  assert.ok(serializedIconRes.length < 2800);
  assert.doesNotMatch(serializedIconRes, /<svg|blobs\//i);

  const customOnlyRes = searchAssetLibrary([customShield], { query: '安全', kind: 'icon', includeBuiltinIcons: false });
  assert.equal(customOnlyRes.hits.length, 1);
  assert.equal(customOnlyRes.hits[0]?.assetId, customShield.id);

  assert.ok(!searchAssetLibrary([customShield, customProduct], { query: '安全', kind: 'all' }).hits.some((h) => h.scope === 'builtin'));
  assert.ok(searchAssetLibrary([customShield, customProduct], { query: '安全', kind: 'all', includeBuiltinIcons: true, limit: 10 }).hits.some((h) => h.scope === 'builtin'));
  assert.equal(searchAssetLibrary([customShield], { query: 'builtin:ri-database-2-line', kind: 'icon' }).hits[0]?.assetId, 'builtin:ri-database-2-line');

  const browseIcons = searchAssetLibrary([customShield], { query: '', kind: 'icon', limit: 14 });
  assert.equal(browseIcons.hits[0]?.assetId, customShield.id);
  assert.ok(browseIcons.hits.some((h) => h.scope === 'builtin'));
  assert.equal(browseIcons.totalMatched, 1 + getAllBuiltinIcons().length);
  assert.ok(JSON.stringify(browseIcons).length < 2800);
  for (const hit of browseIcons.hits) assert.ok(JSON.stringify(hit).length <= 200);
});

test('preRecallCandidateIconsForSlide prioritizes custom icons and backfills builtin:ri-*, and findClosestAssetIds suggests real builtin:ri-* IDs', () => {
  const customSecurityIcon = makeRecord({
    id: 'ast_300000000001',
    name: '零信任盾牌',
    kind: 'icon',
    scope: 'project',
    wikiId: 'wiki-m3',
    ext: 'svg',
    mime: 'image/svg+xml',
    iconColorMode: 'monochrome',
    svgMeta: { viewBox: '0 0 24 24', isSimpleVector: true, isMonochrome: true, hasComplexFeatures: false },
    tags: ['安全'],
    aiMeta: makeAiMeta({ suggestedTags: ['合规', '隐私保护'], summaryZh: '企业零信任安全防护图标' }),
  });
  const nonIconProduct = makeRecord({
    id: 'ast_300000000002',
    name: '安全架构产品图',
    kind: 'product',
    scope: 'project',
    wikiId: 'wiki-m3',
    tags: ['安全', '防护'],
  });

  const mixed = preRecallCandidateIconsForSlide(
    '零信任数据安全与隐私合规防护',
    '- 端到端加密与权限审计\n- 实时主动安全防御',
    [customSecurityIcon, nonIconProduct],
    6,
    'wiki-m3',
  );
  const mixedLines = mixed.split('\n').filter(Boolean);
  assert.equal(mixedLines.length, 6);
  assert.match(mixedLines[0], new RegExp(customSecurityIcon.id));
  for (const line of mixedLines.slice(1)) {
    const idMatch = /`(builtin:ri-[a-z0-9-]+)`/.exec(line);
    assert.ok(idMatch && getBuiltinIconById(idMatch[1]));
    assert.match(line, /单色矢量·内置/);
  }
  assert.doesNotMatch(mixed, new RegExp(nonIconProduct.id));
  assert.doesNotMatch(mixed, /<svg|blobs\//i);

  const builtinOnly = preRecallCandidateIconsForSlide(
    '云端数据库存储与实时部署',
    '- 分布式数据库持久化\n- 云端一键部署上线',
    [],
    6,
    'wiki-m3',
  );
  assert.equal(builtinOnly.split('\n').filter(Boolean).length, 6);
  assert.match(builtinOnly, /builtin:ri-(?:database|cloud|upload-cloud)/);

  const builtinSuggestions = findClosestAssetIds('builtin:ri-shield-fake', [customSecurityIcon], 3);
  assert.equal(builtinSuggestions.length, 3);
  for (const id of builtinSuggestions) assert.ok(isBuiltinIconId(id) && getBuiltinIconById(id) !== null);
  assert.ok(builtinSuggestions.some((id) => id.includes('shield')));

  const noCustomSuggestions = findClosestAssetIds('database-icon', [], 3);
  assert.equal(noCustomSuggestions.length, 3);
  assert.ok(noCustomSuggestions.some((id) => id.includes('database')));
});

test('data-studio-icon="builtin:ri-..." expands inline, recolors via update_theme_tokens, passes <a:custGeom>, and intercepts fabricated builtin:ri-fake in strict mode', async () => {
  await withFreshEnv(async () => {
    const assetService = new AssetLibraryService({ idleSweepDelayMs: 0 });
    await assetService.init();

    let materializeCalls = 0;
    const dummyMaterialize = async () => {
      materializeCalls += 1;
      return null;
    };

    const rawSlide = `<section data-layout="auto">
      <div class="kpi-card">
        <span data-studio-icon="builtin:ri-shield-check-line" class="kpi-icon" style="display:inline-flex;width:28px;height:28px;color:var(--accent);"></span>
        <h3>合规保障</h3>
      </div>
    </section>`;

    const expanded = await resolveAndMaterializeSlideAssets(rawSlide, {
      visibleRecords: [],
      activeWikiId: 'wiki-m3',
      mode: 'strict',
      materializeAsset: dummyMaterialize,
    });
    assert.equal(expanded.changed, true);
    assert.equal(expanded.invalidAssetIds.length, 0);
    assert.deepEqual(expanded.inlinedIconIds, ['builtin:ri-shield-check-line']);
    assert.equal(materializeCalls, 0);
    assert.match(expanded.html, /data-studio-icon="builtin:ri-shield-check-line"/);
    assert.match(expanded.html, /data-studio-icon-applied="builtin:ri-shield-check-line"/);
    assert.match(expanded.html, /viewBox="0 0 24 24"/);
    assert.match(expanded.html, /fill="currentColor"/);
    assert.match(expanded.html, /aria-hidden="true"/);
    assert.match(expanded.html, /class="kpi-icon"/);
    assert.match(expanded.html, /color:var\(--accent\)/);
    assert.doesNotMatch(expanded.html, /data-asset-id=/i);

    const idempotent = await resolveAndMaterializeSlideAssets(expanded.html, {
      visibleRecords: [],
      activeWikiId: 'wiki-m3',
      mode: 'strict',
      materializeAsset: dummyMaterialize,
    });
    assert.equal(idempotent.changed, false);
    assert.deepEqual(idempotent.preservedIconIds, ['builtin:ri-shield-check-line']);

    const fabricatedHtml = `<section>
      <span data-studio-icon="builtin:ri-shield-check-line" style="width:24px;height:24px;"></span>
      <span data-studio-icon="builtin:ri-fake-shield" style="width:24px;height:24px;"></span>
    </section>`;
    const strictFail = await resolveAndMaterializeSlideAssets(fabricatedHtml, {
      visibleRecords: [],
      activeWikiId: 'wiki-m3',
      mode: 'strict',
      materializeAsset: dummyMaterialize,
    });
    assert.equal(strictFail.changed, false);
    assert.equal(strictFail.invalidAssetIds.length, 1);
    assert.equal(strictFail.invalidAssetIds[0]?.assetId, 'builtin:ri-fake-shield');
    assert.equal(strictFail.invalidAssetIds[0]?.usage, 'studio-icon');
    assert.equal(strictFail.invalidAssetIds[0]?.reason, 'not-found');
    assert.ok(strictFail.invalidAssetIds[0].suggestions.length >= 1);
    for (const sug of strictFail.invalidAssetIds[0].suggestions) {
      assert.ok(isBuiltinIconId(sug) && getBuiltinIconById(sug) !== null);
    }
    assert.ok(strictFail.invalidAssetIds[0].suggestions.some((s) => s.includes('shield')));

    const lenientRes = await resolveAndMaterializeSlideAssets(fabricatedHtml, {
      visibleRecords: [],
      activeWikiId: 'wiki-m3',
      mode: 'lenient',
      materializeAsset: dummyMaterialize,
    });
    assert.equal(lenientRes.changed, true);
    assert.deepEqual(lenientRes.inlinedIconIds, ['builtin:ri-shield-check-line']);
    assert.ok(lenientRes.warnings.some((w) => w.includes('builtin:ri-fake-shield')));
    assert.doesNotMatch(lenientRes.html, /builtin:ri-fake-shield/);

    const project = makeProject('m3-builtin-theme', {
      outline: {
        projectName: '内置图标主题联动',
        brandName: '极光',
        audience: '高管',
        positioning: '云安全',
        coreBase: '零信任',
        boundaries: [],
        styleId: 'cobalt-white',
        talkSec: 180,
        qaSec: 0,
        slides: [
          { id: 's1', chapter: '核心能力', title: '内置矢量图标页', layoutId: 'auto', conclusion: '', pointsMarkdown: '- 盾牌防护', visualBrief: '图标卡片', speakerIntent: '', budgetSec: 60 },
        ],
      },
      slides: [
        { id: 's1', layoutId: 'auto', chapter: '核心能力', title: '内置矢量图标页', conclusion: '', sectionHtml: '<section data-layout="auto"><h2>占位</h2></section>', status: 'done', budgetSec: 60 },
      ],
    });
    await ensureDeckScaffold(project.id, 'cobalt-white');
    const studioSvc = new StudioService({ assets: assetService });
    const host = makeHost(project, assetService, {
      resolveAndMaterializeSlideHtml: (html, mode) => studioSvc.resolveAndMaterializeSlideHtml(project, html, mode),
    });

    let turn = 0;
    let fakeWriteErr = '';
    await runStudioAgent({
      host,
      mode: 'chat',
      userPrompt: '请写入内置盾牌图标并把全套主色改为翡翠绿 #0F766E',
      activeSlideIndex: 0,
      editScope: 'all-slides',
      disableSessionReuse: true,
      signal: new AbortController().signal,
      onTurnUpdate: () => {},
      turnRunner: async (_system, messages): Promise<AgentTurnResult> => {
        turn += 1;
        if (turn === 1) {
          return {
            text: '',
            thinking: '',
            toolCalls: [{ id: 'ws-bad', name: 'write_slide', args: { slideNumber: 1, sectionHtml: '<section data-layout="auto"><span data-studio-icon="builtin:ri-fake" style="width:28px;height:28px;color:var(--accent);"></span></section>' } }],
          };
        }
        if (turn === 2) {
          fakeWriteErr = JSON.stringify(getLastToolResults(messages));
          return {
            text: '',
            thinking: '',
            toolCalls: [{ id: 'ws-good', name: 'write_slide', args: { slideNumber: 1, sectionHtml: '<section data-layout="auto"><div style="display:flex;align-items:center;gap:12px;"><span data-studio-icon="builtin:ri-shield-check-line" style="display:inline-flex;width:28px;height:28px;color:var(--accent);"></span><h2 style="color:var(--accent);">安全防线</h2></div></section>' } }],
          };
        }
        if (turn === 3) {
          return {
            text: '',
            thinking: '',
            toolCalls: [{ id: 'tok-accent', name: 'update_theme_tokens', args: { tokens: { '--accent': '#0F766E' }, reason: '主题切换为翡翠绿' } }],
          };
        }
        return { text: '已完成内置图标写入与主题换色', thinking: '', toolCalls: [] };
      },
    });

    assert.match(fakeWriteErr, /builtin:ri-fake/);
    assert.match(fakeWriteErr, /builtin:ri-/);

    const deckRender = renderDeckHtmlFromProject(project);
    assert.match(deckRender.fullHtml, /--accent:\s*#0F766E/i);

    const sanitized = sanitizeSectionHtml(project.slides[0].sectionHtml);
    const svgEl = findFirstSvg(parseFragment(sanitized));
    assert.ok(svgEl);
    assert.equal(getAstAttr(svgEl, 'data-studio-icon'), 'builtin:ri-shield-check-line');
    assert.equal(getAstAttr(svgEl, 'data-studio-icon-applied'), 'builtin:ri-shield-check-line');
    assert.equal(getAstAttr(svgEl, 'viewBox'), '0 0 24 24');
    assert.equal(getAstAttr(svgEl, 'fill'), 'currentColor');
    assert.match(getAstAttr(svgEl, 'style') || '', /color\s*:\s*var\(--accent\)/i);

    const childElements = (svgEl.childNodes ?? []).filter(isElement);
    assert.equal(childElements.length, 1);
    assert.equal(getXmlLocalName(childElements[0].tagName.toLowerCase()), 'path');
    assert.ok((getAstAttr(childElements[0], 'd') || '').length > 10);
    assert.equal(getAstAttr(childElements[0], 'fill-rule'), undefined);
    assetService.shutdown();
  });
});

test('replaceSlideIconInHtml and StudioService.replaceSlideIcon swap to builtin:ri-* zero-LLM, preserve style, and support undo', async () => {
  await withFreshEnv(async () => {
    const assetService = new AssetLibraryService({ idleSweepDelayMs: 0 });
    await assetService.init();

    const shieldIngest = await assetService.ingestBytes({
      name: 'custom-shield.svg',
      svgText: MONO_SHIELD_SVG,
      kind: 'icon',
      scope: 'global',
      iconColorMode: 'monochrome',
      tags: ['安全'],
    });
    const shieldId = shieldIngest.asset.id;
    const builtinDb = getBuiltinIconById('builtin:ri-database-2-line')!;
    const builtinCloud = getBuiltinIconById('builtin:ri-cloud-line')!;
    assert.ok(builtinDb && builtinCloud);

    const initialSection = `<section data-slide-id="s1"><div class="card"><svg data-studio-icon="${shieldId}" data-studio-icon-applied="${shieldId}" data-asset-id="${shieldId}" data-asset-sha="deadbeef" viewBox="0 0 24 24" style="width:30px;height:30px;color:#E11D48;flex-shrink:0;" class="hero-ico"><path fill="currentColor" d="M12 2L4 5v6z"/></svg><h3>核心存储</h3></div></section>`;

    const htmlSwapped = await replaceSlideIconInHtml(initialSection, { iconId: shieldId }, builtinDb);
    assert.match(htmlSwapped, /data-studio-icon="builtin:ri-database-2-line"/);
    assert.match(htmlSwapped, /data-studio-icon-applied="builtin:ri-database-2-line"/);
    assert.match(htmlSwapped, /width:30px;height:30px;color:#E11D48;flex-shrink:0;/);
    assert.match(htmlSwapped, /class="hero-ico"/);
    assert.match(htmlSwapped, /fill="currentColor"/);
    assert.doesNotMatch(htmlSwapped, /data-asset-id=|data-asset-sha=/i);

    const studio = new StudioService({ assets: assetService });
    const project = makeProject('m3-replace-builtin-icon', {
      phase: 'ready',
      outline: {
        projectName: '内置图标零 LLM 替换',
        audience: '团队',
        positioning: '测试',
        coreBase: '',
        boundaries: [],
        styleId: 'cobalt-white',
        brandName: 'Auro',
        talkSec: 120,
        qaSec: 0,
        slides: [{ id: 's1', chapter: '概览', title: '存储架构', layoutId: 'auto', conclusion: '', pointsMarkdown: '- 数据库', visualBrief: '图标', speakerIntent: '', budgetSec: 60 }],
      },
      slides: [{ id: 's1', layoutId: 'auto', chapter: '概览', title: '存储架构', conclusion: '', status: 'done', sectionHtml: initialSection, budgetSec: 60 }],
    });
    await saveStudioProject(project);
    await writeDeckHtmlFromProject(project);
    studio['project'] = project;

    await assert.rejects(
      studio.replaceSlideIcon(0, { elementPath: [0, 0] }, 'builtin:ri-nonexistent-icon', project.id),
      /内置图标不存在/,
    );

    await studio.replaceSlideIcon(0, { elementPath: [0, 0], iconId: shieldId }, builtinCloud.id, project.id);
    assert.match(project.slides[0].sectionHtml, /data-studio-icon="builtin:ri-cloud-line"/);
    assert.match(project.slides[0].sectionHtml, /data-studio-icon-applied="builtin:ri-cloud-line"/);
    assert.match(project.slides[0].sectionHtml, /color:#E11D48/);
    assert.doesNotMatch(project.slides[0].sectionHtml, new RegExp(shieldId));
    assert.equal(project.revisions['s1']?.length, 1);
    const deckHtml = await readFile(studioDeckHtmlPath(project.id), 'utf8');
    assert.match(deckHtml, /data-studio-icon-applied="builtin:ri-cloud-line"/);

    assert.equal(await studio.undoSlide(0), true);
    assert.match(project.slides[0].sectionHtml, new RegExp(`data-studio-icon-applied="${shieldId}"`));
    assetService.shutdown();
  });
});

test('stripExternalAssetAttributes strips data-asset-sha, data-asset-id, and ast_* icon attrs while preserving builtin:ri-* and SVG geometry', () => {
  const html = `<section class="slide">
    <image-slot id="hero" src="assets/lib-abc123-deadbeef.png" data-asset-id="ast_abc123000000" data-asset-sha="deadbeef" data-source="user"></image-slot>
    <svg data-studio-icon="ast_ico111222333" data-studio-icon-applied="ast_ico111222333" data-asset-id="ast_ico111222333" data-asset-sha="12345678" viewBox="0 0 24 24" style="width:24px;height:24px;color:var(--accent);"><path fill="currentColor" d="M2 2h20v20H2z"/></svg>
    <svg data-studio-icon="builtin:ri-shield-check-line" data-studio-icon-applied="builtin:ri-shield-check-line" data-asset-sha="87654321" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" style="width:28px;height:28px;color:var(--accent);"><path d="M12 2L4 5v6c0 5.5 3.4 10.6 8 12"/></svg>
  </section>`;

  const stripped = stripExternalAssetAttributes(html);
  assert.doesNotMatch(stripped, /data-asset-id/i);
  assert.doesNotMatch(stripped, /data-asset-sha/i);
  assert.doesNotMatch(stripped, /ast_abc123000000|ast_ico111222333/);
  assert.match(stripped, /data-studio-icon="builtin:ri-shield-check-line"/);
  assert.match(stripped, /data-studio-icon-applied="builtin:ri-shield-check-line"/);
  assert.match(stripped, /M2 2h20v20H2z/);
  assert.match(stripped, /M12 2L4 5v6c0 5\.5 3\.4 10\.6 8 12/);
  assert.match(stripped, /src="assets\/lib-abc123-deadbeef\.png"/);
});

test('staticPrefixHash stays 100% byte-identical with aiMeta & builtin:ri-* and search_asset_library forwards includeBuiltinIcons', async () => {
  await withFreshEnv(async () => {
    const assetService = new AssetLibraryService({ idleSweepDelayMs: 0 });
    await assetService.init();

    const project = makeProject('m3-static-prefix-hash');
    let liveRecords: LibraryAssetRecord[] = [];
    const host = makeHost(project, assetService, {
      getVisibleLibraryRecordsSync: () => liveRecords,
    });

    const makeParams = (extra?: Partial<StudioAgentRunParams>): StudioAgentRunParams => ({
      host,
      mode: 'chat',
      userPrompt: '请规划一份企业数字化安全方案 PPT',
      signal: new AbortController().signal,
      onTurnUpdate: () => {},
      ...extra,
    });

    const hash0 = sha256Hex(buildInitialUserContextParts(makeParams()).staticPrefix);
    const sys0 = buildAgentSystemPrompt(makeParams());

    liveRecords = Array.from({ length: 100 }, (_, i) =>
      makeRecord({
        id: `ast_${(i + 1).toString(16).padStart(12, '0')}`,
        name: `智能素材_${i + 1}`,
        kind: i % 2 === 0 ? 'icon' : 'product',
        scope: i % 3 === 0 ? 'project' : 'global',
        wikiId: i % 3 === 0 ? 'wiki-m3' : null,
        tags: ['企业', `模块${i % 10}`],
        aiMeta: makeAiMeta({
          suggestedTags: ['安全', '架构', `aiTag${i}`],
          summaryZh: `第 ${i + 1} 项视觉标注摘要`,
          summaryEn: `vision semantic summary ${i + 1}`,
        }),
      }),
    );

    const hash100 = sha256Hex(buildInitialUserContextParts(makeParams()).staticPrefix);
    const sys100 = buildAgentSystemPrompt(makeParams());

    const partsWithBuiltinRef = buildInitialUserContextParts(
      makeParams({
        assetRefs: [{ assetId: 'builtin:ri-shield-check-line', name: '安全合规盾牌', kind: 'icon', scope: 'global', roleHint: 'mandatory' }],
      }),
    );
    const hashWithBuiltinRef = sha256Hex(partsWithBuiltinRef.staticPrefix);

    assert.equal(hash0, hash100);
    assert.equal(hash100, hashWithBuiltinRef);
    assert.equal(sys0, sys100);
    assert.match(sys0, /data-studio-icon="builtin:ri-\.\.\."/);
    assert.match(partsWithBuiltinRef.dynamicSuffix, /data-studio-icon="builtin:ri-shield-check-line"/);

    const searchTool = getActiveStudioAgentTools(project).find((t) => t.name === 'search_asset_library');
    assert.ok(searchTool);
    const props = (searchTool.parameters as { properties?: Record<string, { type?: string; description?: string }> }).properties;
    assert.equal(props?.includeBuiltinIcons?.type, 'boolean');
    assert.match(props?.includeBuiltinIcons?.description || '', /RemixIcon|builtin:ri-/);

    let capturedToolOutput: Record<string, unknown> | null = null;
    let agentTurn = 0;
    await runStudioAgent({
      host: makeHost(project, assetService, {
        getVisibleLibraryRecords: async () => [],
        getVisibleLibraryRecordsSync: () => [],
      }),
      mode: 'chat',
      userPrompt: '搜索安全图标',
      disableSessionReuse: true,
      signal: new AbortController().signal,
      onTurnUpdate: () => {},
      turnRunner: async (_system, messages): Promise<AgentTurnResult> => {
        agentTurn += 1;
        if (agentTurn === 1) {
          return {
            text: '',
            thinking: '',
            toolCalls: [{ id: 'search-bi-1', name: 'search_asset_library', args: { query: '安全', kind: 'icon', includeBuiltinIcons: true, limit: 6 } }],
          };
        }
        capturedToolOutput = (getLastToolResults(messages)[0]?.output as Record<string, unknown> | undefined) ?? null;
        return { text: '已找到内置安全图标', thinking: '', toolCalls: [] };
      },
    });
    assert.ok(capturedToolOutput);
    const toolHits = (capturedToolOutput as { hits?: Array<{ assetId: string; scope: string }> }).hits ?? [];
    assert.ok(toolHits.length > 0 && toolHits.every((h) => h.scope === 'builtin' && isBuiltinIconId(h.assetId)));
    assert.ok(JSON.stringify(capturedToolOutput).length < 2800);

    const summaries = listBuiltinIconSummaries({ query: '安全', limit: 5 });
    assert.ok(summaries.length > 0 && summaries.length <= 5);
    assert.ok(summaries.every((s) => isBuiltinIconId(s.id) && s.viewBox === '0 0 24 24' && s.d.length > 0));
    assetService.shutdown();
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// Part 3: Vision Queue, User-Wins, Replace/Sync, .zip Security & Style Refs
// ═════════════════════════════════════════════════════════════════════════════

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

    const aGlobal = await svc.ingestBytes({ name: 'dashboard_main.png', bytes: pngBytes, scope: 'global' });
    const aProj = await svc.ingestBytes({ name: 'dashboard_copy.png', bytes: pngBytes, scope: 'project', wikiId: 'wiki_hosp01' });
    const aOther = await svc.ingestBytes({ name: 'arch_diagram.png', bytes: pngBytes2, scope: 'global' });

    await writeAssetAiCacheVisionSummary(aGlobal.asset.sha256, {
      contentHash: aGlobal.asset.sha256.slice(0, 16),
      analyzedAt: new Date().toISOString(),
      screenTitle: '临床数据控制台',
      visibleControls: ['新建任务', '导出报告'],
      suggestedStepHint: '点击新建任务开始分析',
    });

    const results = await svc.analyzeAssets([aGlobal.asset.id, aProj.asset.id, aOther.asset.id]);
    assert.equal(results.length, 3);
    assert.equal(maxConcurrent, 1);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].mode, 'vision');
    assert.equal(calls[0].hasInlineData, true);
    assert.equal(calls[0].inlineMime, 'image/png');

    const sGlobal = svc.getSummary(aGlobal.asset.id)!;
    const sProj = svc.getSummary(aProj.asset.id)!;
    assert.equal(sGlobal.aiStatus, 'done');
    assert.equal(sGlobal.aiSource, 'vision');
    assert.equal(sGlobal.aiDescription, '医院数据平台主控界面截图');
    assert.ok(sGlobal.aiTags?.includes('工作台'));
    assert.equal(sProj.aiStatus, 'done');
    assert.equal(sProj.aiDescription, '医院数据平台主控界面截图');

    const cacheFile = assetAiCacheAbsPath(aGlobal.asset.sha256);
    assert.ok(existsSync(cacheFile));
    const envelope = await readAssetAiCache(aGlobal.asset.sha256);
    assert.equal(envelope?.visionSummary?.screenTitle, '临床数据控制台');
    assert.equal(envelope?.semanticMeta?.summaryZh, '医院数据平台主控界面截图');
    assert.equal((await readAssetAiCacheVisionSummary(aGlobal.asset.sha256))?.screenTitle, '临床数据控制台');
    assert.equal((await readAssetAiCacheSemanticMeta(aGlobal.asset.sha256))?.source, 'vision');

    const rawManifest = JSON.parse(await readFile(assetManifestPath(), 'utf8')) as { items: Array<Record<string, unknown>> };
    for (const item of rawManifest.items) assert.equal(item.aiMeta, undefined);

    await svc.analyzeAssets([aGlobal.asset.id]);
    assert.equal(calls.length, 2);

    const svc2 = new AssetLibraryService({ idleSweepDelayMs: 0 });
    await svc2.init();
    const reloaded = svc2.getSummary(aGlobal.asset.id)!;
    assert.equal(reloaded.aiSource, 'vision');
    assert.ok(reloaded.aiTags?.includes('dashboard'));
    assert.equal(reloaded.aiDescription, '医院数据平台主控界面截图');

    const autoSvc = new AssetLibraryService({
      idleSweepDelayMs: 0,
      enableAutoVision: true,
      visionConfigProvider: () => visionCfg,
      visionLlmRunner: mockRunner,
    });
    await autoSvc.init();
    const freshImg = await autoSvc.ingestBytes({ name: 'auto_enqueue_dashboard.png', bytes: makeMinimalPng(900, 500, { alpha: false, seed: 123 }) });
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
      visionConfigProvider: () => ({ enabled: true, hasTextModel: true, visionEnabled: true, model: 'mock-vision' }),
      visionLlmRunner: conflictingAi,
    });
    await svc.init();

    const { asset } = await svc.ingestBytes({
      name: 'acme_logo.png',
      bytes: makeMinimalPng(300, 120, { alpha: true, seed: 7 }),
      scope: 'global',
    });

    const edited = await svc.updateMeta(asset.id, {
      name: '星云科技主 Logo',
      kind: 'logo',
      description: '用户手写权威品牌说明',
      tags: ['核心品牌', '官方'],
      logoVariant: 'light-bg',
      iconColorMode: 'multicolor',
    });
    assert.ok(edited);
    assert.deepEqual(new Set(edited.lockedFields), new Set(['name', 'kind', 'description', 'tags', 'logoVariant', 'iconColorMode']));

    await svc.analyzeAssets([asset.id], { force: true });
    const afterAi = svc.getSummary(asset.id)!;
    assert.equal(afterAi.name, '星云科技主 Logo');
    assert.equal(afterAi.kind, 'logo');
    assert.equal(afterAi.description, '用户手写权威品牌说明');
    assert.deepEqual(afterAi.tags, ['核心品牌', '官方']);
    assert.equal(afterAi.logoVariant, 'light-bg');
    assert.equal(afterAi.iconColorMode, 'multicolor');
    assert.equal(afterAi.aiDescription, 'AI 自动生成的描述');
    assert.deepEqual(afterAi.aiTags, ['AI标签1', 'AI标签2', 'ai-tag']);

    const unlockedDefault = {
      ...svc.getRecord(asset.id)!,
      lockedFields: [],
      isBrandDefault: true,
      kind: 'logo' as const,
      logoVariant: 'light-bg' as const,
    };
    const mergedDefault = applyAiSemanticMetaToRecord(unlockedDefault, {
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
    });
    assert.equal(mergedDefault.kind, 'logo');
    assert.equal(mergedDefault.logoVariant, 'light-bg');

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

test('SVG uses svg-text (<=4KB, never image/svg+xml); no-Vision, text-only, meaningless filename, and LLM errors degrade with zero crashes', async () => {
  await withFreshEnv(async () => {
    const observedCalls: Array<{ mode: string; parts: Parameters<AssetVisionLlmRunner>[0]['parts'] }> = [];
    const svgRunner: AssetVisionLlmRunner = async (input) => {
      observedCalls.push({ mode: input.mode, parts: input.parts });
      for (const p of input.parts) {
        if ('inlineData' in p) {
          assert.notEqual(p.inlineData.mimeType.toLowerCase(), 'image/svg+xml');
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
      visionConfigProvider: () => ({ enabled: true, hasTextModel: true, visionEnabled: true, model: 'mock-model' }),
      visionLlmRunner: svgRunner,
    });
    await svc.init();

    const svg1 = await svc.ingestBytes({ name: 'shield_check.svg', svgText: SIMPLE_SHIELD_SVG, scope: 'project', wikiId: 'wiki_sec' });
    await svc.analyzeAssets([svg1.asset.id]);
    assert.equal(observedCalls.length, 1);
    assert.equal(observedCalls[0].mode, 'svg-text');
    assert.equal(observedCalls[0].parts.some((p) => 'inlineData' in p), false);
    const svgPromptText = observedCalls[0].parts.map((p) => ('text' in p ? p.text : '')).join('\n');
    assert.ok(svgPromptText.includes('安全合规盾牌'));
    assert.equal(svgPromptText.includes('零信任安全方案'), false);
    assert.equal(svgPromptText.includes('shield_check'), false);
    assert.equal(svc.getSummary(svg1.asset.id)?.aiSource, 'svg-text');

    const complexBigSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><defs><linearGradient id="g"><stop offset="0%" stop-color="#f00"/><stop offset="100%" stop-color="#00f"/></linearGradient></defs><path d="M0 0 ${'L1 1 '.repeat(1500)}Z" fill="url(#g)"/></svg>`;
    const svg2 = await svc.ingestBytes({ name: 'complex_banner.svg', svgText: complexBigSvg });
    await svc.analyzeAssets([svg2.asset.id]);
    assert.equal(observedCalls.length, 2);
    assert.equal(observedCalls[1].mode, 'svg-text');
    assert.equal(observedCalls[1].parts.some((p) => 'inlineData' in p), false);
    assert.ok(observedCalls[1].parts.map((p) => ('text' in p ? p.text : '')).join('\n').includes('<!-- truncated -->'));

    const meaningfulPng = await svc.ingestBytes({ name: 'cloud_architecture_diagram.png', bytes: makeMinimalPng(1024, 640, { seed: 3 }) });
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
    assert.equal(observedCalls[observedCalls.length - 1].parts.map((p) => ('text' in p ? p.text : '')).join('\n').includes('混合云架构'), false);
    assert.equal(existsSync(assetAiCacheAbsPath(meaningfulPng.asset.sha256)), false);

    assert.equal(isMeaninglessFilename('IMG_2041.png'), true);
    assert.equal(isMeaninglessFilename('截屏2026-12-30 10.20.30.png'), true);
    assert.equal(isMeaninglessFilename('cloud_architecture.png'), false);

    const callsBeforeIdle = observedCalls.length;
    const genericPng = await svc.ingestBytes({ name: 'IMG_2041.png', bytes: makeMinimalPng(640, 480, { seed: 4 }) });
    const idleRes = await analyzeAssetSemantics({
      record: svc.getRecord(genericPng.asset.id)!,
      config: { enabled: true, hasTextModel: true, visionEnabled: false, model: 'deepseek-chat' },
      llmRunner: svgRunner,
    });
    assert.equal(idleRes.status, 'idle');
    assert.equal(idleRes.meta, null);
    assert.equal(observedCalls.length, callsBeforeIdle);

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
    assert.equal(existsSync(assetAiCacheAbsPath(noKeySvg.asset.sha256)), false);

    const errPng = await svc.ingestBytes({ name: 'IMG_9999.png', bytes: makeMinimalPng(400, 300, { seed: 5 }) });
    svc.configureVision({
      llmRunner: async () => {
        throw new Error('503 upstream gateway timeout');
      },
      configProvider: () => ({ enabled: true, hasTextModel: true, visionEnabled: true, model: 'broken-model' }),
    });
    const errOut = await svc.analyzeAssets([errPng.asset.id], { force: true });
    assert.equal(errOut.length, 1);
    assert.equal(errOut[0].aiStatus, 'idle');
    assert.equal(errOut[0].width, 400);

    svc.shutdown();
  });
});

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
    const iconOrig = await assets.ingestBytes({ name: '安全盾牌', svgText: SIMPLE_SHIELD_SVG, kind: 'icon', tags: ['安全'] });
    const deletedOrig = await assets.ingestBytes({ name: '历史旧图', bytes: makeMinimalPng(500, 400, { alpha: false, seed: 33 }), kind: 'photo' });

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

    const prodMat = await studio.materializeLibraryAssetToProject(proj, prodOrig.asset.id);
    const delMat = await studio.materializeLibraryAssetToProject(proj, deletedOrig.asset.id);
    assert.ok(prodMat && delMat);
    assert.ok(await assets.getInlineSvg(iconOrig.asset.id, { colorMode: 'monochrome', stripDimensions: true }));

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

    await studio.applyAssetAsLogo(logoOrig.asset.id, proj.id);
    const oldLogoDarkRel = studio.project!.outline!.logoAssetDark!;
    assert.ok(studio.project!.outline!.logoAsset!.includes(logoOrig.asset.sha256.slice(0, 8)));
    assert.ok(oldLogoDarkRel.endsWith('-dark.svg'));

    await assets.delete([deletedOrig.asset.id]);
    assert.deepEqual(await studio.checkOutdatedLibraryAssets(proj.id), []);

    await assert.rejects(() => assets.replaceAssetFile(prodOrig.asset.id, { bytes: Buffer.from('<html>bad</html>'), name: 'bad.png' }), /不支持/);
    await assert.rejects(() => assets.replaceAssetFile(prodOrig.asset.id, { bytes: makeMinimalPng(10_000, 10_000), name: 'bomb.png' }), /64MP/);
    assert.equal(assets.getRecord(prodOrig.asset.id)?.sha256, prodOrig.asset.sha256);

    const oldLogoBlob = assetBlobAbsPath(logoOrig.asset.sha256, 'svg');
    const newProdPath = path.join(root, 'product_v2.png');
    await writeFile(newProdPath, makeMinimalPng(1600, 900, { alpha: true, seed: 88 }));

    const logoV2 = await assets.replaceAssetFile(logoOrig.asset.id, { svgText: SIMPLE_LOGO_SVG_V2, name: 'logo-v2.svg' });
    const prodV2 = await assets.replaceAssetFile(prodOrig.asset.id, { filePath: newProdPath });
    const iconV2 = await assets.replaceAssetFile(iconOrig.asset.id, { svgText: UPDATED_SHIELD_SVG, name: 'shield-v2.svg' });

    assert.ok(logoV2 && prodV2 && iconV2);
    assert.equal(logoV2.id, logoOrig.asset.id);
    assert.equal(logoV2.name, '星云品牌标');
    assert.equal(logoV2.description, '用户锁定描述');
    assert.ok(logoV2.lockedFields?.includes('description'));
    assert.notEqual(logoV2.sha256, logoOrig.asset.sha256);
    assert.equal(existsSync(oldLogoBlob), false);
    assert.ok(trashed.includes(oldLogoBlob));
    assert.equal(prodV2.width, 1600);
    assert.equal(prodV2.height, 900);
    assert.equal(prodV2.hasAlpha, true);

    const outdated = await studio.checkOutdatedLibraryAssets(proj.id);
    assert.equal(outdated.length, 3);
    const byId = new Map(outdated.map((o) => [o.assetId, o]));
    assert.equal(byId.get(logoOrig.asset.id)?.isLogo, true);
    assert.deepEqual(byId.get(prodOrig.asset.id)?.slideNumbers, [1]);
    assert.equal(byId.get(iconOrig.asset.id)?.isIcon, true);
    assert.deepEqual(byId.get(iconOrig.asset.id)?.slideNumbers, [2]);

    const preSyncSlide2Html = studio.project!.slides[1].sectionHtml;
    const partialRes = await studio.syncOutdatedLibraryAssets([iconOrig.asset.id], proj.id);
    assert.deepEqual(partialRes.syncedAssetIds, [iconOrig.asset.id]);
    assert.deepEqual(partialRes.updatedSlides, [2]);
    assert.equal(partialRes.updatedLogos, false);
    assert.ok(studio.project!.slides[1].sectionHtml.includes('M12 1L3 4v7'));
    assert.ok(studio.project!.slides[1].sectionHtml.includes('width:28px;height:28px;color:var(--accent);'));
    assert.ok(studio.project!.slides[1].sectionHtml.includes(delMat.assetRelPath));

    assert.equal((await studio.checkOutdatedLibraryAssets(proj.id)).length, 2);

    const preSyncSlide1Html = studio.project!.slides[0].sectionHtml;
    const fullRes = await studio.syncOutdatedLibraryAssets(undefined, proj.id);
    assert.equal(fullRes.syncedAssetIds.length, 2);
    assert.deepEqual(fullRes.updatedSlides, [1]);
    assert.equal(fullRes.updatedLogos, true);
    assert.ok(studio.project!.slides[0].sectionHtml.includes(prodV2.sha256.slice(0, 8)));
    assert.ok(studio.project!.outline!.logoAsset!.includes(logoV2.sha256.slice(0, 8)));
    assert.ok(studio.project!.outline!.logoAssetDark!.includes(logoV2.sha256.slice(0, 8)));
    assert.equal(existsSync(path.join(studioDeckDir(proj.id), oldLogoDarkRel)), false);

    assert.deepEqual(await studio.checkOutdatedLibraryAssets(proj.id), []);

    assert.equal(await studio.undoSlide(0), true);
    assert.equal(await studio.undoSlide(1), true);
    assert.equal(studio.project!.slides[0].sectionHtml, preSyncSlide1Html);
    assert.equal(studio.project!.slides[1].sectionHtml, preSyncSlide2Html);

    assets.shutdown();
  });
});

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
    assert.ok(expRes.sizeBytes > 0 && existsSync(exportZipPath));

    const loadedZip = await JSZip.loadAsync(await readFile(exportZipPath));
    assert.ok(loadedZip.file(ASSET_ZIP_MANIFEST_FILE));

    const svcBRoot = path.join(root, 'assets-b');
    process.env.ASSET_LIB_TEST_ROOT = svcBRoot;
    invalidateAssetManifestCache();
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
    assert.ok(impProd && impProd.description === '控制台主界面');

    const impDup = await svcB.importAssetZip(exportZipPath, { scope: 'global' });
    assert.equal(impDup.added.length, 0);
    assert.equal(impDup.duplicates.length, 2);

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
    assert.ok(shield.tags.includes('security'));
    assert.equal(shield.tags.includes('icons'), false);
    const shieldSvgDisk = await readFile(assetBlobAbsPath(shield.sha256, 'svg'), 'utf8');
    assert.equal(shieldSvgDisk.includes('<script'), false);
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

    // Security 4: Zip Bomb (3MB DEFLATE-compressed SVG > 2MB limit)
    const bombZip = new JSZip();
    bombZip.file('icons/bomb.svg', Buffer.alloc(3 * 1024 * 1024, 0x20));
    const bombBuf = await bombZip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 9 } });
    assert.ok(bombBuf.length < 32 * 1024);
    await assert.rejects(
      () => importAssetsFromZipBuffer(bombBuf, { ingestBuffer: async () => { throw new Error('should not run'); } }),
      /过大|上限/,
    );

    // Security 5: Export skips missing blobs gracefully & missing zip throws friendly error
    const exportSingleMissing = path.join(root, 'skip-missing.zip');
    const recMissing = { ...svcA.getRecord(logo.asset.id)!, sha256: '0'.repeat(64) };
    const expSkip = await exportAssetsToZip([recMissing, svcA.getRecord(prod.asset.id)!], exportSingleMissing, {
      resolveBlobPath: (r) => (r.sha256 === '0'.repeat(64) ? path.join(root, 'does-not-exist.svg') : path.join(root, 'assets', 'blobs', r.sha256.slice(0, 2), `${r.sha256}.${r.ext}`)),
    });
    assert.equal(expSkip.exportedCount, 1);
    assert.equal(expSkip.skippedCount, 1);

    await assert.rejects(() => importAssetsFromZip(path.join(root, 'missing.zip'), { ingestBuffer: async () => { throw new Error('unused'); } }), /找不到/);

    svcA.shutdown();
    svcB.shutdown();
  });
});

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

    assert.deepEqual(resolveValidReferenceBitmaps([refSvg, missing, ref1, ref1, ref2, ref3]), [path.resolve(ref1), path.resolve(ref2)]);

    const codexArgs = buildCodexSlotImageArgs('抽象蓝色云端网络', 'cobalt-white', 1.5, [refSvg, missing, ref1, ref2, ref3]);
    const iFlags: string[] = [];
    for (let i = 0; i < codexArgs.length - 1; i += 1) {
      if (codexArgs[i] === '-i') iFlags.push(codexArgs[i + 1]);
    }
    assert.ok(iFlags.includes(path.resolve(ref1)));
    assert.ok(iFlags.includes(path.resolve(ref2)));
    assert.equal(iFlags.includes(path.resolve(ref3)), false);
    assert.equal(iFlags.some((p) => p.endsWith('.svg')), false);

    const geminiParts = await buildGeminiSlotImageParts('科技架构插画', undefined, [refSvg, ref1, ref2, ref3]);
    const inlineParts = geminiParts.filter((p) => 'inlineData' in p) as Array<{ inlineData: { mimeType: string; data: string } }>;
    assert.equal(inlineParts.length, 2);
    assert.equal(inlineParts[0].inlineData.mimeType, 'image/png');
    assert.equal(inlineParts[1].inlineData.mimeType, 'image/jpeg');
    const textParts = geminiParts.filter((p) => typeof p.text === 'string').map((p) => String(p.text)).join('\n');
    assert.ok(textParts.includes('仅作风格借鉴') || textParts.includes('不要直接生硬拼贴'));

    let capturedBody: { contents?: Array<{ parts?: Array<Record<string, unknown>> }> } | null = null;
    const outPath = path.join(root, 'generated-slot.png');
    const fakeReturnPng = makeMinimalPng(64, 64, { seed: 9 });
    await generateSlotImage({
      prompt: '企业级数据中台概念视觉',
      outPath,
      referenceAssetPaths: [refSvg, missing, ref1, ref2, ref3],
      imageGenOverride: { provider: 'gemini', geminiModel: 'gemini-2.5-flash-image', apiKey: 'test-gemini-key' },
      fetchImpl: async (_url, init) => {
        capturedBody = JSON.parse(String(init?.body ?? '{}'));
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: fakeReturnPng.toString('base64') } }] } }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    });
    assert.ok(existsSync(outPath));
    const sentParts = capturedBody!.contents![0].parts!;
    const sentInline = sentParts.filter((p) => 'inlineData' in p) as Array<{ inlineData: { mimeType: string; data: string } }>;
    assert.equal(sentInline.length, 2);
    assert.equal(sentInline.some((p) => p.inlineData.mimeType.includes('svg')), false);
    assert.ok(sentParts.filter((p) => typeof p.text === 'string').map((p) => String(p.text)).join('\n').includes('不要直接生硬拼贴'));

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

test('Regression #1: shared sha256 semantic analysis & fallback never leak project wikiName/description/tags/filename across scopes', async () => {
  await withFreshEnv(async () => {
    const capturedPrompts: Array<{ mode: string; text: string }> = [];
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
      visionConfigProvider: () => ({ enabled: true, hasTextModel, visionEnabled, model: hasTextModel ? 'mock-model' : '' }),
      visionLlmRunner: echoRunner,
    });
    await svc.init();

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
    assert.equal(capturedPrompts[0].text.includes('蓝鲸'), false);
    assert.equal(capturedPrompts[0].text.includes('机密'), false);
    assert.equal(capturedPrompts[0].text.includes('收购'), false);

    const globalImg = await svc.ingestBytes({ name: 'IMG_8801.png', bytes: sharedRaster, scope: 'global' });
    const globalRec = svc.getRecord(globalImg.asset.id)!;
    const globalSummary = svc.getSummary(globalImg.asset.id)!;
    assert.equal(globalSummary.aiStatus, 'done');
    assert.equal(globalSummary.aiDescription?.includes('蓝鲸'), false);
    assert.equal(JSON.stringify(globalRec.aiMeta ?? {}).includes('蓝鲸'), false);
    assert.equal(searchAssetLibrary(svc.getVisibleRecordsForWiki(null), { query: '蓝鲸' }).hits.length, 0);
    assert.equal(searchAssetLibrary(svc.getVisibleRecordsForWiki(null), { query: '机密收购' }).hits.length, 0);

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
    const globalFallback = await svc.ingestBytes({ name: 'IMG_8802.png', bytes: fallbackRaster, scope: 'global' });
    await svc.analyzeAssets([projFallback.asset.id, globalFallback.asset.id]);

    const lastFilenamePrompt = capturedPrompts[capturedPrompts.length - 1];
    assert.equal(lastFilenamePrompt.mode, 'filename-text');
    assert.equal(lastFilenamePrompt.text.includes('蓝鲸机密收购方案'), false);
    assert.equal(lastFilenamePrompt.text.includes('内部机密'), false);
    assert.equal(lastFilenamePrompt.text.includes('路线说明'), false);
    assert.equal(existsSync(assetAiCacheAbsPath(projFallback.asset.sha256)), false);

    const globalFallbackRec = svc.getRecord(globalFallback.asset.id)!;
    assert.equal(globalFallbackRec.aiStatus, 'idle');
    assert.equal(globalFallbackRec.aiMeta, undefined);
    assert.equal(searchAssetLibrary(svc.getVisibleRecordsForWiki(null), { query: '蓝鲸' }).hits.length, 0);

    hasTextModel = false;
    const heurRaster = makeMinimalPng(800, 600, { alpha: false, seed: 203 });
    const projHeur = await svc.ingestBytes({
      name: '代号蓝鲸_cloud_plan.png',
      bytes: heurRaster,
      scope: 'project',
      wikiId: 'wiki_whale',
      description: '代号蓝鲸秘密描述',
    });
    const globalHeur = await svc.ingestBytes({ name: 'IMG_8803.png', bytes: heurRaster, scope: 'global' });
    await svc.analyzeAssets([projHeur.asset.id]);
    assert.equal(existsSync(assetAiCacheAbsPath(projHeur.asset.sha256)), false);
    assert.equal(svc.getRecord(globalHeur.asset.id)?.aiMeta, undefined);
    assert.equal(svc.getRecord(projHeur.asset.id)?.aiMeta?.summaryZh.includes('秘密描述'), false);
    assert.equal(svc.getRecord(projHeur.asset.id)?.aiMeta?.summaryZh.includes('收购方案'), false);

    assert.equal(
      buildHeuristicSemanticMeta(
        { ...svc.getRecord(globalHeur.asset.id)!, name: '代号蓝鲸', description: '机密备注', tags: ['绝密'] },
        { wikiName: '蓝鲸机密项目' },
      ),
      null,
    );

    svc.shutdown();
  });
});

test('Regression #2: turning off assetAutoTag cancels queued & in-flight auto jobs, resets pending->idle without touching done, and allows manual analyzeAssets', async () => {
  await withFreshEnv(async () => {
    let firstStarted!: () => void;
    const firstStartedPromise = new Promise<void>((r) => { firstStarted = r; });
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => { releaseFirst = r; });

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
      visionConfigProvider: () => ({ enabled: autoEnabled, hasTextModel: true, visionEnabled: true, model: 'mock-vision' }),
      visionLlmRunner: controlledRunner,
    });
    await svc.init();

    const doneImg = await svc.ingestBytes({ name: 'already_done.png', bytes: makeMinimalPng(400, 300, { seed: 10 }) });
    await svc.waitForVisionIdle();
    assert.equal(svc.getSummary(doneImg.asset.id)?.aiStatus, 'done');

    const img1 = await svc.ingestBytes({ name: 'batch_1.png', bytes: makeMinimalPng(501, 301, { seed: 11 }) });
    await firstStartedPromise;
    assert.equal(svc.getSummary(img1.asset.id)?.aiStatus, 'pending');

    const img2 = await svc.ingestBytes({ name: 'batch_2.png', bytes: makeMinimalPng(502, 302, { seed: 12 }) });
    const img3 = await svc.ingestBytes({ name: 'batch_3.png', bytes: makeMinimalPng(503, 303, { seed: 13 }) });

    autoEnabled = false;
    svc.configureVision({ autoTag: false });
    releaseFirst();
    await svc.waitForVisionIdle();

    assert.equal(firstAborted, true);
    assert.equal(invokedDims.includes('502×302'), false);
    assert.equal(invokedDims.includes('503×303'), false);
    assert.equal(svc.getSummary(img1.asset.id)?.aiStatus, 'idle');
    assert.equal(svc.getSummary(img2.asset.id)?.aiStatus ?? 'idle', 'idle');
    assert.equal(svc.getSummary(doneImg.asset.id)?.aiStatus, 'done');

    const manualRes = await svc.analyzeAssets([img2.asset.id]);
    assert.equal(manualRes.length, 1);
    assert.equal(manualRes[0].aiStatus, 'done');
    assert.equal(manualRes[0].aiDescription, '语义结果 502×302');

    await svc.replaceAssetFile(img3.asset.id, { bytes: makeMinimalPng(504, 304, { seed: 14 }), name: 'replaced_manual.png' }, { reanalyze: true });
    await svc.waitForVisionIdle();
    assert.equal(svc.getSummary(img3.asset.id)?.aiStatus, 'done');
    assert.equal(svc.getSummary(img3.asset.id)?.aiDescription, '语义结果 504×304');

    svc.shutdown();
  });
});

test('Regression #6: replaceAssetFile mid-flight never poisons new record/ai-cache, never resurrects old ai-cache, and never swallows new image analysis', async () => {
  await withFreshEnv(async () => {
    let oldCallStarted!: () => void;
    const oldStartedPromise = new Promise<void>((r) => { oldCallStarted = r; });
    let releaseOldCall!: () => void;
    const oldCallGate = new Promise<void>((r) => { releaseOldCall = r; });

    const calledDims: string[] = [];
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
      trashItem: async (fp) => { await rm(fp, { force: true }); },
      visionConfigProvider: () => ({ enabled: true, hasTextModel: true, visionEnabled: true, model: 'mock-vision' }),
      visionLlmRunner: stubbornRunner,
    });
    await svc.init();

    const oldIngest = await svc.ingestBytes({ name: 'wrong_upload.png', bytes: makeMinimalPng(601, 401, { seed: 61 }) });
    const oldSha = oldIngest.asset.sha256;
    await oldStartedPromise;

    const replaced = await svc.replaceAssetFile(oldIngest.asset.id, { name: 'correct_arch.png', bytes: makeMinimalPng(802, 502, { seed: 62 }) });
    assert.ok(replaced);
    const newSha = replaced.sha256;
    assert.notEqual(newSha, oldSha);

    releaseOldCall();
    await svc.waitForVisionIdle();

    assert.equal(existsSync(assetAiCacheAbsPath(oldSha)), false);
    assert.deepEqual(calledDims, ['601×401', '802×502']);
    const finalSummary = svc.getSummary(oldIngest.asset.id)!;
    assert.equal(finalSummary.sha256, newSha);
    assert.equal(finalSummary.aiStatus, 'done');
    assert.equal(finalSummary.aiDescription, '新图：正式产品架构图');
    assert.ok(finalSummary.aiTags?.includes('产品架构'));
    assert.equal(finalSummary.aiTags?.includes('旧图标签'), false);

    const newCache = await readAssetAiCacheSemanticMeta(newSha);
    assert.equal(newCache?.contentHash, newSha);
    assert.equal(newCache?.summaryZh, '新图：正式产品架构图');

    let sharedStarted!: () => void;
    const sharedStartedPromise = new Promise<void>((r) => { sharedStarted = r; });
    let releaseShared!: () => void;
    const sharedGate = new Promise<void>((r) => { releaseShared = r; });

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
      trashItem: async (fp) => { await rm(fp, { force: true }); },
      visionConfigProvider: () => ({ enabled: true, hasTextModel: true, visionEnabled: true, model: 'mock-vision' }),
      visionLlmRunner: sharedRunner,
    });
    await svc2.init();

    const copyA = await svc2.ingestBytes({ name: 'a.png', bytes: sharedBytes, scope: 'global' });
    const copyB = await svc2.ingestBytes({ name: 'b.png', bytes: sharedBytes, scope: 'project', wikiId: 'wiki_keep' });
    const analyzePromise = svc2.analyzeAssets([copyA.asset.id]);
    await sharedStartedPromise;

    const repA = await svc2.replaceAssetFile(copyA.asset.id, { name: 'a_new.png', bytes: replacementBytes }, { reanalyze: true });
    assert.ok(repA);
    releaseShared();
    await analyzePromise;
    await svc2.waitForVisionIdle();

    assert.equal(svc2.getSummary(copyB.asset.id)?.aiDescription, '旧图共享内容');
    assert.equal(svc2.getSummary(copyA.asset.id)?.aiDescription, '替换后独立新图');
    assert.equal((await readAssetAiCacheSemanticMeta(copyB.asset.sha256))?.summaryZh, '旧图共享内容');
    assert.equal((await readAssetAiCacheSemanticMeta(repA.sha256))?.summaryZh, '替换后独立新图');

    svc.shutdown();
    svc2.shutdown();
  });
});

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

    const records500 = makeSyntheticRecords(MAX_ASSET_ZIP_ENTRIES);
    const zip500Path = path.join(root, 'pack-500.zip');
    const exp500 = await exportAssetsToZip(records500, zip500Path, {
      packName: '500项完整包',
      resolveBlobPath: () => sharedSvgPath,
    });
    assert.equal(exp500.ok, true);
    assert.equal(exp500.exportedCount, MAX_ASSET_ZIP_ENTRIES);

    const parsedZip500 = await JSZip.loadAsync(await readFile(zip500Path));
    assert.equal(Object.values(parsedZip500.files).filter((f) => !f.dir).length, MAX_ASSET_ZIP_ENTRIES + 1);

    const makeMockSummary = (id: string, input: { displayName?: string; fileName: string; kind?: LibraryAssetRecord['kind']; scope?: LibraryAssetRecord['scope']; wikiId?: string | null; tags?: string[]; description?: string; bytes: Uint8Array }): AssetSummary => ({
      id,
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
    });

    let impCount = 0;
    const imp500 = await importAssetsFromZip(zip500Path, {
      ingestBuffer: async (input) => ({ asset: makeMockSummary(`ast_imp_${++impCount}`, input), duplicated: false }),
    });
    assert.equal(imp500.totalEntries, MAX_ASSET_ZIP_ENTRIES);
    assert.equal(imp500.added.length, MAX_ASSET_ZIP_ENTRIES);
    assert.equal(imp500.skipped.length, 0);

    const wrappedZip = new JSZip();
    const manifestRaw = await parsedZip500.file(ASSET_ZIP_MANIFEST_FILE)!.async('string');
    wrappedZip.file(`bundle/${ASSET_ZIP_MANIFEST_FILE}`, manifestRaw);
    for (const [name, entry] of Object.entries(parsedZip500.files)) {
      if (entry.dir || name === ASSET_ZIP_MANIFEST_FILE) continue;
      wrappedZip.file(`bundle/${name}`, await entry.async('nodebuffer'));
    }
    let wrappedCount = 0;
    const impWrapped = await importAssetsFromZipBuffer(
      await wrappedZip.generateAsync({ type: 'nodebuffer', compression: 'STORE' }),
      { ingestBuffer: async (input) => ({ asset: makeMockSummary(`ast_w_${++wrappedCount}`, input), duplicated: false }) },
    );
    assert.equal(impWrapped.added.length, MAX_ASSET_ZIP_ENTRIES);

    const zip501Path = path.join(root, 'pack-501.zip');
    await assert.rejects(
      () => exportAssetsToZip(makeSyntheticRecords(MAX_ASSET_ZIP_ENTRIES + 1), zip501Path, { resolveBlobPath: () => sharedSvgPath }),
      /最多 500 项|超过上限/,
    );
    assert.equal(existsSync(zip501Path), false);

    const noManifest501 = new JSZip();
    for (let i = 0; i < MAX_ASSET_ZIP_ENTRIES + 1; i += 1) noManifest501.file(`icons/icon-${i}.svg`, tinySvg);
    const noManifest501Buf = await noManifest501.generateAsync({ type: 'nodebuffer', compression: 'STORE' });
    await assert.rejects(
      () => importAssetsFromZipBuffer(noManifest501Buf, { ingestBuffer: async () => { throw new Error('should not run'); } }),
      /文件数量过多|500/,
    );

    noManifest501.file(ASSET_ZIP_MANIFEST_FILE, manifestRaw);
    const withManifest502Buf = await noManifest501.generateAsync({ type: 'nodebuffer', compression: 'STORE' });
    await assert.rejects(
      () => importAssetsFromZipBuffer(withManifest502Buf, { ingestBuffer: async () => { throw new Error('should not run'); } }),
      /文件数量过多|500/,
    );

    const oversizedArchive = Buffer.allocUnsafe(MAX_ASSET_ZIP_ARCHIVE_BYTES + 1);
    await assert.rejects(
      () => importAssetsFromZipBuffer(oversizedArchive, { ingestBuffer: async () => { throw new Error('should not run'); } }),
      /220 MB|压缩包体积超过/,
    );

    const sparseOverCapPath = path.join(blobDir, 'oversized.png');
    const fh = await open(sparseOverCapPath, 'w');
    try {
      await fh.truncate(MAX_ASSET_ZIP_TOTAL_BYTES + 1);
    } finally {
      await fh.close();
    }
    const overCapZipPath = path.join(root, 'over-cap-total.zip');
    await assert.rejects(
      () => exportAssetsToZip(makeSyntheticRecords(1), overCapZipPath, { resolveBlobPath: () => sparseOverCapPath }),
      /200 MB|总大小超过/,
    );
    assert.equal(existsSync(overCapZipPath), false);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// Part 4: Showcase Sync/Undo & AI Cache Isolation Regressions (Review Fixes)
// ═════════════════════════════════════════════════════════════════════════════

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
        { id: 's1', layoutId: 'auto', chapter: '一', title: '工作台操作指引', conclusion: '两步完成环境配置', pointsMarkdown: '- 打开控制台\n- 确认参数', visualBrief: '界面标注', speakerIntent: '演示操作步骤', budgetSec: 60 },
        { id: 's2', layoutId: 'auto', chapter: '二', title: '核心特性总览', conclusion: '统一视图覆盖全链路', pointsMarkdown: '- 实时监控\n- 一键回滚', visualBrief: 'Bento 特性矩阵', speakerIntent: '概括核心卖点', budgetSec: 60 },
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
          markers: [{ num: 1, label: '新建任务', box: [0.1, 0.12, 0.22, 0.1], anchor: 'top-left' }],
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
            { title: '主控面板', caption: '一屏查看全量部署状态', asset: matV1.assetRelPath, assetWidth: 1200, assetHeight: 800, chrome: 'macos' },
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
      { id: 's1', layoutId: 'auto', chapter: '一', title: '工作台操作指引', conclusion: '两步完成环境配置', status: 'done', budgetSec: 60, sectionHtml: compiled1.sectionHtml, showcase: compiled1.showcase },
      { id: 's2', layoutId: 'auto', chapter: '二', title: '核心特性总览', conclusion: '统一视图覆盖全链路', status: 'done', budgetSec: 60, sectionHtml: compiled2.sectionHtml, showcase: compiled2.showcase },
    ];
    await saveStudioProject(proj);
    await writeDeckHtmlFromProject(proj);
    studio.project = proj;

    assert.equal(validateShowcaseComposition(proj.slides[0], proj)?.status, 'ready');
    assert.equal(validateShowcaseComposition(proj.slides[1], proj)?.status, 'ready');
    const preSyncSlide1Html = proj.slides[0].sectionHtml;
    const preSyncSlide1Showcase = structuredClone(proj.slides[0].showcase!);

    const prodV2 = await assets.replaceAssetFile(prodV1.asset.id, {
      bytes: makeMinimalPng(1600, 900, { alpha: true, seed: 22 }),
      name: '控制台主界面-v2.png',
    });
    assert.ok(prodV2 && prodV2.width === 1600 && prodV2.height === 900);

    const outdated = await studio.checkOutdatedLibraryAssets(proj.id);
    assert.equal(outdated.length, 1);
    assert.deepEqual(outdated[0].slideNumbers, [1, 2]);

    const syncRes = await studio.syncOutdatedLibraryAssets(undefined, proj.id);
    assert.deepEqual(syncRes.syncedAssetIds, [prodV1.asset.id]);
    assert.deepEqual(syncRes.updatedSlides, [1, 2]);

    for (const idx of [0, 1]) {
      const s: StudioSlide = studio.project!.slides[idx];
      const sc = s.showcase!;
      assert.equal(validateShowcaseComposition(s, studio.project!)?.status, 'ready');
      const parsed = parseShowcaseSection(s.sectionHtml);
      assert.equal(showcaseDigest(sc.spec), sc.specKey);
      assert.equal(parsed.bodyKey, sc.bodyKey);
      assert.equal(showcaseDigest(parsed.blocks), showcaseDigest(sc.blockKeys));
      assert.ok(s.sectionHtml.includes(prodV2.sha256.slice(0, 8)));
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

    const scAfterSync = studio.project!.slides[0].showcase!;
    const editChange = planShowcaseEdit(
      studio.project!.slides[0],
      {
        slideNumber: 1,
        slideId: 's1',
        blockId: 'b1',
        revision: scAfterSync.revision,
        key: showcaseEditKey(scAfterSync.revision, scAfterSync.specKey, scAfterSync.themeKey),
        operations: [{ op: 'setChrome', chrome: 'browser', urlText: 'https://console.auro.dev' }],
      },
      studio.project!,
    );
    const edited = compileShowcasePage(buildShowcasePageForSlide(studio.project!, studio.project!.slides[0], 0, editChange));
    assert.equal(validateShowcaseComposition(edited, studio.project!)?.status, 'ready');

    assert.equal(await studio.undoSlide(0), true);
    const restoredSlide1 = studio.project!.slides[0];
    assert.equal(restoredSlide1.sectionHtml, preSyncSlide1Html);
    assert.deepEqual(restoredSlide1.showcase, preSyncSlide1Showcase);
    assert.equal(validateShowcaseComposition(restoredSlide1, studio.project!)?.status, 'ready');

    const scAfterUndo = restoredSlide1.showcase!;
    const undoEditChange = planShowcaseEdit(
      restoredSlide1,
      {
        slideNumber: 1,
        slideId: 's1',
        blockId: 'b1',
        revision: scAfterUndo.revision,
        key: showcaseEditKey(scAfterUndo.revision, scAfterUndo.specKey, scAfterUndo.themeKey),
        operations: [{ op: 'setChrome', chrome: 'windows' }],
      },
      studio.project!,
    );
    assert.equal(undoEditChange.spec.blocks[0].kind, 'ui-callout');
    assert.equal(undoEditChange.spec.blocks[0].chrome, 'windows');

    const prodV3Tall = await assets.replaceAssetFile(prodV1.asset.id, {
      bytes: makeMinimalPng(600, 1400, { alpha: false, seed: 33 }),
      name: '超长截图-v3.png',
    });
    assert.ok(prodV3Tall);
    const tallSyncRes = await studio.syncOutdatedLibraryAssets(undefined, proj.id);
    assert.deepEqual(tallSyncRes.syncedAssetIds, [prodV1.asset.id]);
    assert.ok(tallSyncRes.updatedSlides.includes(1));
    assert.equal(validateShowcaseComposition(studio.project!.slides[0], studio.project!)?.status, 'ready');
    assert.ok(studio.project!.slides[0].sectionHtml.includes(prodV3Tall.sha256.slice(0, 8)));

    assets.shutdown();
  });
});

test('#8: after sync -> undoSlide, checkOutdatedLibraryAssets re-detects exact undone slides and second sync restores latest Showcase + HTML + SVG icon as ready', async () => {
  await withFreshEnv(async () => {
    const assets = new AssetLibraryService({ idleSweepDelayMs: 0 });
    await assets.init();

    const prodV1 = await assets.ingestBytes({ name: '核心产品图.png', bytes: makeMinimalPng(1200, 750, { alpha: false, seed: 81 }), kind: 'product' });
    const iconV1 = await assets.ingestBytes({ name: '安全盾牌.svg', svgText: MONO_SHIELD_SVG, kind: 'icon', iconColorMode: 'monochrome' });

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
      spec: {
        version: 'showcase.v1',
        layout: 'full',
        blocks: [{ id: 'wf1', kind: 'window-frame', chrome: 'macos', windowTitle: 'Core Studio', asset: matV1.assetRelPath, assetWidth: 1200, assetHeight: 750 }],
      },
    });

    proj.slides = [
      { id: 's1', layoutId: 'auto', chapter: '一', title: 'Showcase 窗口页', conclusion: '直观展示', status: 'done', budgetSec: 60, sectionHtml: compiledS1.sectionHtml, showcase: compiledS1.showcase },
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

    const prodV2 = await assets.replaceAssetFile(prodV1.asset.id, { bytes: makeMinimalPng(1600, 900, { alpha: false, seed: 82 }), name: '核心产品图-v2.png' });
    const iconV2 = await assets.replaceAssetFile(iconV1.asset.id, { svgText: UPDATED_SHIELD_SVG, name: '安全盾牌-v2.svg' });
    assert.ok(prodV2 && iconV2);

    const firstSync = await studio.syncOutdatedLibraryAssets(undefined, proj.id);
    assert.deepEqual(firstSync.updatedSlides, [1, 2]);
    assert.deepEqual(await studio.checkOutdatedLibraryAssets(proj.id), []);

    assert.equal(await studio.undoSlide(0), true);
    assert.equal(validateShowcaseComposition(studio.project!.slides[0], studio.project!)?.status, 'ready');
    assert.ok(studio.project!.slides[0].sectionHtml.includes(prodV1.asset.sha256.slice(0, 8)));

    const afterUndo1 = await studio.checkOutdatedLibraryAssets(proj.id);
    assert.equal(afterUndo1.length, 1);
    assert.equal(afterUndo1[0].assetId, prodV1.asset.id);
    assert.deepEqual(afterUndo1[0].slideNumbers, [1]);

    assert.equal(await studio.undoSlide(1), true);
    const afterUndoBoth = await studio.checkOutdatedLibraryAssets(proj.id);
    const byId = new Map(afterUndoBoth.map((o) => [o.assetId, o]));
    assert.equal(afterUndoBoth.length, 2);
    assert.deepEqual(byId.get(prodV1.asset.id)?.slideNumbers, [1, 2]);
    assert.deepEqual(byId.get(iconV1.asset.id)?.slideNumbers, [2]);

    const secondSync = await studio.syncOutdatedLibraryAssets(undefined, proj.id);
    assert.deepEqual(secondSync.updatedSlides, [1, 2]);
    assert.equal(secondSync.syncedAssetIds.length, 2);

    const s1Final = studio.project!.slides[0];
    assert.ok(s1Final.sectionHtml.includes(prodV2.sha256.slice(0, 8)));
    const s1Block = s1Final.showcase!.spec.blocks[0];
    assert.equal(s1Block.kind, 'window-frame');
    assert.ok(s1Block.asset.includes(prodV2.sha256.slice(0, 8)));
    assert.equal(s1Block.assetWidth, 1600);
    assert.equal(s1Block.assetHeight, 900);
    assert.equal(validateShowcaseComposition(s1Final, studio.project!)?.status, 'ready');

    const s2Final = studio.project!.slides[1];
    assert.ok(s2Final.sectionHtml.includes(prodV2.sha256.slice(0, 8)));
    assert.ok(s2Final.sectionHtml.includes('M12 1L3 4v7'));
    assert.deepEqual(await studio.checkOutdatedLibraryAssets(proj.id), []);

    assert.equal(await studio.undoSlide(0), true);
    const s2RevCountBefore = (studio.project!.revisions['s2'] ?? []).length;
    const partialResync = await studio.syncOutdatedLibraryAssets(undefined, proj.id);
    assert.deepEqual(partialResync.updatedSlides, [1]);
    assert.equal((studio.project!.revisions['s2'] ?? []).length, s2RevCountBefore);
    assert.equal(validateShowcaseComposition(studio.project!.slides[0], studio.project!)?.status, 'ready');
    assert.deepEqual(await studio.checkOutdatedLibraryAssets(proj.id), []);

    assets.shutdown();
  });
});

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
      trashItem: async (fp) => { await rm(fp, { force: true }); },
      visionConfigProvider: () => ({ enabled: true, hasTextModel: true, visionEnabled: true, model: 'mock-vision' }),
      visionLlmRunner: cleanVisionRunner,
    });
    await svc.init();

    const probe = await svc.ingestBytes({ name: 'probe.png', bytes: sharedBytes, scope: 'global' });
    const sha = probe.asset.sha256;

    const cachePath = assetAiCacheAbsPath(sha);
    await mkdir(path.dirname(cachePath), { recursive: true });
    await writeFile(
      cachePath,
      JSON.stringify({
        schemaVersion: 1,
        sha256: sha,
        updatedAt: '2026-01-01T00:00:00.000Z',
        visionSummary: { contentHash: sha.slice(0, 16), analyzedAt: '2026-01-01T00:00:00.000Z', screenTitle: '蓝鲸机密项目控制台', visibleControls: ['机密收购'], suggestedStepHint: '内部机密步骤' },
        semanticMeta: { schemaVersion: 1, contentHash: sha, analyzedAt: '2026-01-01T00:00:00.000Z', source: 'vision', summaryZh: '代号蓝鲸机密收购案核心拓扑', summaryEn: 'Project BlueWhale confidential M&A topology', suggestedKind: 'illustration', isUiScreenshot: false, suggestedTags: ['代号蓝鲸', '机密收购'], hasEmbeddedText: false, recommendedBg: 'light' },
      }),
      'utf8',
    );

    assert.equal(ASSET_AI_CACHE_SCHEMA_VERSION, 2);
    assert.equal(await readAssetAiCache(sha), null);
    assert.equal(await readAssetAiCacheSemanticMeta(sha), null);
    assert.equal(await readAssetAiCacheVisionSummary(sha), null);

    invalidateAssetManifestCache();
    const reloadedManifest = await loadAssetManifest();
    const loadedProbe = reloadedManifest.items.find((i) => i.id === probe.asset.id)!;
    assert.equal(loadedProbe.aiMeta, undefined);
    assert.equal(loadedProbe.aiDescription, undefined);

    await svc.delete([probe.asset.id]);
    await mkdir(path.dirname(cachePath), { recursive: true });
    await writeFile(
      cachePath,
      JSON.stringify({
        schemaVersion: 1,
        sha256: sha,
        updatedAt: '2026-01-01T00:00:00.000Z',
        semanticMeta: { schemaVersion: 1, contentHash: sha, analyzedAt: '2026-01-01T00:00:00.000Z', source: 'vision', summaryZh: '代号蓝鲸机密收购案核心拓扑', summaryEn: 'BlueWhale secret', suggestedKind: 'illustration', isUiScreenshot: false, suggestedTags: ['代号蓝鲸', '机密收购'], hasEmbeddedText: false, recommendedBg: 'light' },
      }),
      'utf8',
    );

    const imported = await svc.ingestBytes({ name: 'IMG_0099.png', bytes: sharedBytes, scope: 'global' });
    assert.equal(imported.asset.aiStatus, undefined);
    assert.equal(imported.asset.aiDescription, undefined);
    assert.equal(imported.asset.aiTags, undefined);
    assert.equal(svc.getRecord(imported.asset.id)?.aiMeta, undefined);

    const replaceable = await svc.ingestBytes({ name: 'other.png', bytes: otherBytes, scope: 'global' });
    const replaced = await svc.replaceAssetFile(replaceable.asset.id, { name: 'replaced.png', bytes: sharedBytes }, { reanalyze: false });
    assert.ok(replaced && replaced.sha256 === sha);
    assert.equal(replaced.aiStatus, 'idle');
    assert.equal(replaced.aiDescription, undefined);
    assert.equal(replaced.aiTags, undefined);

    const directRes = await analyzeAssetSemantics({
      record: svc.getRecord(imported.asset.id)!,
      config: { enabled: true, hasTextModel: true, visionEnabled: true, model: 'mock-vision' },
      llmRunner: cleanVisionRunner,
      force: false,
    });
    assert.equal(llmCalls, 1);
    assert.equal(directRes.cached, false);
    assert.equal(directRes.shareable, true);
    assert.equal(directRes.meta?.summaryZh, '通用云端架构示意图');
    assert.equal(directRes.meta?.suggestedTags.includes('代号蓝鲸'), false);

    const rawV2 = JSON.parse(await readFile(cachePath, 'utf8')) as { schemaVersion: number; sha256: string; semanticMeta?: { schemaVersion: number; summaryZh: string } };
    assert.equal(rawV2.schemaVersion, 2);
    assert.equal(rawV2.sha256, sha);
    assert.equal(rawV2.semanticMeta?.schemaVersion, 2);
    assert.equal(rawV2.semanticMeta?.summaryZh, '通用云端架构示意图');

    await writeAssetAiCacheVisionSummary(sha, { contentHash: sha.slice(0, 16), analyzedAt: new Date().toISOString(), screenTitle: '纯净架构视图', visibleControls: ['缩放'], suggestedStepHint: '高亮核心节点' });
    const envV2 = await readAssetAiCache(sha);
    assert.equal(envV2?.schemaVersion, 2);
    assert.equal(envV2?.visionSummary?.screenTitle, '纯净架构视图');
    assert.equal(envV2?.semanticMeta?.summaryZh, '通用云端架构示意图');

    await writeFile(cachePath, JSON.stringify({ contentHash: sha.slice(0, 16), screenTitle: '无版本号旧文件' }), 'utf8');
    assert.equal(await readAssetAiCache(sha), null);

    await writeFile(
      cachePath,
      JSON.stringify({
        schemaVersion: 2,
        sha256: sha,
        updatedAt: new Date().toISOString(),
        semanticMeta: { schemaVersion: 1, contentHash: sha, analyzedAt: new Date().toISOString(), source: 'vision', summaryZh: '降级v1语义不应被共享缓存采信', summaryEn: 'downgraded v1', suggestedKind: 'photo', isUiScreenshot: false, suggestedTags: ['降级'], hasEmbeddedText: false, recommendedBg: 'any' },
      }),
      'utf8',
    );
    assert.equal(await readAssetAiCacheSemanticMeta(sha), null);

    svc.shutdown();
  });
});

test('R2 #5: replacing a coalesced same-SHA asset with reanalyze=false during non-shareable fallback cancels the coalesced job and never sends the new file to the model', async () => {
  await withFreshEnv(async () => {
    let aStarted!: () => void;
    const aStartedPromise = new Promise<void>((r) => { aStarted = r; });
    let releaseA!: () => void;
    const aGate = new Promise<void>((r) => { releaseA = r; });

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
      trashItem: async (fp) => { await rm(fp, { force: true }); },
      visionConfigProvider: () => ({ enabled: false, hasTextModel: true, visionEnabled: false, model: 'mock-text-only' }),
      visionLlmRunner: controlledRunner,
    });
    await svc.init();

    const sharedBytes = makeMinimalPng(840, 520, { alpha: false, seed: 151 });
    const replacementBytes = makeMinimalPng(960, 600, { alpha: false, seed: 152 });

    const assetA = await svc.ingestBytes({ name: 'alpha_quarterly_plan.png', bytes: sharedBytes, scope: 'global' });
    const assetB = await svc.ingestBytes({ name: 'beta_original_chart.png', bytes: sharedBytes, scope: 'project', wikiId: 'wiki_r2_five' });
    assert.equal(assetA.asset.sha256, assetB.asset.sha256);

    const analyzeBatchPromise = svc.analyzeAssets([assetA.asset.id, assetB.asset.id]);
    await aStartedPromise;

    const replacedB = await svc.replaceAssetFile(assetB.asset.id, { name: 'confidential_new_replacement.png', bytes: replacementBytes }, { reanalyze: false });
    assert.ok(replacedB && replacedB.sha256 !== assetA.asset.sha256);

    releaseA();
    await analyzeBatchPromise;
    await svc.waitForVisionIdle();

    assert.equal(llmInputs.length, 1);
    assert.equal(llmInputs[0].mode, 'filename-text');
    assert.ok(llmInputs[0].text.includes('alpha_quarterly_plan.png'));
    assert.equal(llmInputs.some((c) => c.text.includes('confidential_new_replacement.png') || c.text.includes('960×600')), false);

    const finalA = svc.getSummary(assetA.asset.id)!;
    const finalB = svc.getSummary(assetB.asset.id)!;
    assert.equal(finalA.aiStatus, 'done');
    assert.equal(finalA.aiDescription, '季度业务规划示意图');
    assert.equal(finalB.sha256, replacedB.sha256);
    assert.equal(finalB.aiStatus, 'idle');
    assert.equal(finalB.aiDescription, undefined);
    assert.equal(finalB.aiTags, undefined);

    let directCalls = 0;
    const mutableRecs = new Map([svc.getRecord(assetA.asset.id)!, svc.getRecord(assetB.asset.id)!].map((r) => [r.id, structuredClone(r)]));
    const bRec = mutableRecs.get(assetB.asset.id)!;
    let gateStart!: () => void;
    const gateStartPromise = new Promise<void>((r) => { gateStart = r; });
    let gateRelease!: () => void;
    const gateHold = new Promise<void>((r) => { gateRelease = r; });
    let autoCfgEnabled = true;

    const q = new AssetVisionQueue({
      getRecord: (id) => mutableRecs.get(id) ?? null,
      getAllRecordsWithSha: (s) => [...mutableRecs.values()].filter((r) => r.sha256 === s),
      getConfig: () => ({ enabled: autoCfgEnabled, hasTextModel: true, visionEnabled: false, model: 'mock-text-only' }),
      llmRunner: async (input) => {
        directCalls += 1;
        const text = input.parts.map((p) => ('text' in p ? p.text : '')).join('\n');
        if (text.includes('alpha_quarterly_plan.png')) {
          gateStart();
          await gateHold;
        }
        return { summaryZh: '测试语义', summaryEn: 'Test semantic', suggestedKind: 'photo', isUiScreenshot: false, suggestedLogoVariant: '', suggestedTags: ['测试'], hasEmbeddedText: false, recommendedBg: 'any' };
      },
      onSemanticMetaReady: async () => {},
    });

    bRec.sha256 = assetA.asset.sha256;
    bRec.originalFileName = 'auto_coalesced_file.png';
    const pA = q.enqueue([assetA.asset.id], { origin: 'manual' });
    const pB = q.enqueue([assetB.asset.id], { origin: 'auto' });
    await gateStartPromise;
    autoCfgEnabled = false;
    gateRelease();
    await Promise.all([pA, pB]);
    await q.waitForIdle();
    assert.equal(directCalls, 1);

    svc.shutdown();
  });
});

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
      trashItem: async (fp) => { await rm(fp, { force: true }); },
      visionConfigProvider: () => ({ enabled: true, hasTextModel: true, visionEnabled, model: 'mock-model' }),
      visionLlmRunner: runner,
    });
    await svc1.init();

    const assetA = await svc1.ingestBytes({ name: 'finance_risk_dashboard.png', bytes: sharedBytes, scope: 'project', wikiId: 'wiki_fin' });
    const assetB = await svc1.ingestBytes({ name: 'IMG_6001.png', bytes: sharedBytes, scope: 'global' });
    await svc1.analyzeAssets([assetA.asset.id]);

    assert.equal(existsSync(assetAiCacheAbsPath(assetA.asset.sha256)), false);
    assert.ok(existsSync(assetRecordAiMetaAbsPath(assetA.asset.id)));
    assert.equal(existsSync(assetRecordAiMetaAbsPath(assetB.asset.id)), false);
    const rawManifest = JSON.parse(await readFile(assetManifestPath(), 'utf8')) as { items: Array<Record<string, unknown>> };
    for (const item of rawManifest.items) assert.equal(item.aiMeta, undefined);
    assert.equal(await readAssetRecordAiMeta(assetA.asset.id, '0'.repeat(64)), null);
    svc1.shutdown();

    invalidateAssetManifestCache();
    const svc2 = new AssetLibraryService({
      idleSweepDelayMs: 0,
      trashItem: async (fp) => { await rm(fp, { force: true }); },
      visionConfigProvider: () => ({ enabled: true, hasTextModel: true, visionEnabled, model: 'mock-model' }),
      visionLlmRunner: runner,
    });
    await svc2.init();

    const reloadedA = svc2.getSummary(assetA.asset.id)!;
    const reloadedB = svc2.getSummary(assetB.asset.id)!;
    assert.equal(reloadedA.aiStatus, 'done');
    assert.equal(reloadedA.aiSource, 'filename-text');
    assert.deepEqual(reloadedA.aiTags, ['合规审计', '风控预警', 'risk-audit']);
    const searchHitsA = searchAssetLibrary(svc2.getVisibleRecordsForWiki('wiki_fin'), { query: '合规审计' }, 'wiki_fin');
    assert.equal(searchHitsA.hits.length, 1);
    assert.equal(searchHitsA.hits[0].assetId, assetA.asset.id);

    assert.equal(reloadedB.aiTags, undefined);
    assert.equal(svc2.getRecord(assetB.asset.id)?.aiMeta, undefined);
    assert.equal(searchAssetLibrary(svc2.getVisibleRecordsForWiki(null), { query: '合规审计' }, null).hits.length, 0);

    const importedC = await svc2.ingestBytes({ name: 'IMG_6002.png', bytes: sharedBytes, scope: 'project', wikiId: 'wiki_other' });
    assert.equal(importedC.asset.aiTags, undefined);
    assert.equal(searchAssetLibrary(svc2.getVisibleRecordsForWiki('wiki_other'), { query: '合规审计' }, 'wiki_other').hits.length, 0);

    visionEnabled = true;
    await svc2.analyzeAssets([assetA.asset.id], { force: true });
    assert.equal(existsSync(assetRecordAiMetaAbsPath(assetA.asset.id)), false);
    assert.ok(existsSync(assetAiCacheAbsPath(assetA.asset.sha256)));
    assert.ok(svc2.getSummary(assetA.asset.id)?.aiTags?.includes('视觉升级标签'));

    visionEnabled = false;
    const forReplace = await svc2.ingestBytes({ name: 'growth_funnel_chart.png', bytes: makeMinimalPng(800, 500, { alpha: false, seed: 163 }), scope: 'global' });
    await svc2.analyzeAssets([forReplace.asset.id]);
    assert.ok(existsSync(assetRecordAiMetaAbsPath(forReplace.asset.id)));
    await svc2.replaceAssetFile(forReplace.asset.id, { name: 'IMG_7001.png', bytes: replaceBytes }, { reanalyze: false });
    assert.equal(existsSync(assetRecordAiMetaAbsPath(forReplace.asset.id)), false);

    const delBytes = makeMinimalPng(760, 480, { alpha: false, seed: 164 });
    const forDelete = await svc2.ingestBytes({ name: 'security_compliance_map.png', bytes: delBytes, scope: 'project', wikiId: 'wiki_del' });
    const siblingKept = await svc2.ingestBytes({ name: 'IMG_7002.png', bytes: delBytes, scope: 'global' });
    await svc2.analyzeAssets([forDelete.asset.id]);
    assert.ok(existsSync(assetRecordAiMetaAbsPath(forDelete.asset.id)));
    await svc2.delete([forDelete.asset.id]);
    assert.equal(existsSync(assetRecordAiMetaAbsPath(forDelete.asset.id)), false);
    assert.ok(svc2.getRecord(siblingKept.asset.id));

    svc2.shutdown();
  });
});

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
      visionConfigProvider: () => ({ enabled: true, hasTextModel: true, visionEnabled, model: 'mock-model' }),
      visionLlmRunner: runner,
    });
    await svc1.init();

    const assetA = await svc1.ingestBytes({ name: 'product_roadmap_2026.png', bytes: sharedBytes, scope: 'project', wikiId: 'wiki_r2_seven' });
    const assetB = await svc1.ingestBytes({ name: 'IMG_7777.png', bytes: sharedBytes, scope: 'global' });

    await svc1.analyzeAssets([assetA.asset.id]);
    assert.equal(svc1.getSummary(assetA.asset.id)?.aiStatus, 'done');
    assert.deepEqual(svc1.getSummary(assetA.asset.id)?.aiTags, ['路线图', 'roadmap']);
    assert.equal(svc1.getSummary(assetB.asset.id)?.aiStatus, 'idle');

    const diskBeforeRestart = JSON.parse(await readFile(assetManifestPath(), 'utf8')) as { items: Array<{ id: string; aiStatus?: string }> };
    assert.equal(diskBeforeRestart.items.find((i) => i.id === assetA.asset.id)?.aiStatus, 'done');
    assert.equal(diskBeforeRestart.items.find((i) => i.id === assetB.asset.id)?.aiStatus, 'idle');
    svc1.shutdown();

    invalidateAssetManifestCache();
    const svc2 = new AssetLibraryService({
      idleSweepDelayMs: 0,
      visionConfigProvider: () => ({ enabled: true, hasTextModel: true, visionEnabled, model: 'mock-model' }),
      visionLlmRunner: runner,
    });
    await svc2.init();

    assert.equal(svc2.getSummary(assetA.asset.id)?.aiStatus, 'done');
    assert.deepEqual(svc2.getSummary(assetA.asset.id)?.aiTags, ['路线图', 'roadmap']);
    assert.equal(svc2.getSummary(assetB.asset.id)?.aiStatus, 'idle');

    visionEnabled = true;
    const reanalyzedB = await svc2.analyzeAssets([assetB.asset.id]);
    assert.equal(reanalyzedB.length, 1);
    assert.equal(reanalyzedB[0].aiStatus, 'done');
    assert.equal(reanalyzedB[0].aiDescription, '重新识别成功的全局架构图');
    assert.ok(reanalyzedB[0].aiTags?.includes('重识别成功'));
    svc2.shutdown();

    const rawDirty = JSON.parse(await readFile(assetManifestPath(), 'utf8')) as { version: 1; updatedAt: string; items: Array<Record<string, unknown>> };
    rawDirty.items.find((i) => i.id === assetB.asset.id)!.aiStatus = 'pending';
    await writeFile(assetManifestPath(), JSON.stringify(rawDirty, null, 2), 'utf8');
    invalidateAssetManifestCache();
    const healed = await loadAssetManifest();
    assert.equal(healed.items.find((i) => i.id === assetB.asset.id)?.aiStatus, 'idle');
  });
});
