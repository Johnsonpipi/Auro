import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { parseFragment, type DefaultTreeAdapterTypes } from 'parse5';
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
import { invalidateAssetManifestCache } from './asset-store';
import {
  getAllBuiltinIcons,
  getBuiltinIconById,
  isBuiltinIconId,
  listBuiltinIconSummaries,
} from './builtin-icons';
import {
  getXmlLocalName,
  sanitizeSectionHtml,
  stripExternalAssetAttributes,
} from './ppt-styles';
import type { AgentMessage, AgentTurnResult } from './llm-agent';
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
import { StudioService } from './studio-service';
import {
  ensureDeckScaffold,
  renderDeckHtmlFromProject,
  saveStudioProject,
  studioDeckHtmlPath,
  writeDeckHtmlFromProject,
} from './studio-store';
import type {
  AssetAiSemanticMeta,
  LibraryAssetRecord,
  StudioProject,
} from './types';

let tempRoot = '';
let assetRoot = '';
let prevAssetRoot: string | undefined;
let prevStudioRoot: string | undefined;
let assetService: AssetLibraryService;

const MONO_SHIELD_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="#1A56C2" d="M12 2L4 5v6c0 5.5 3.4 10.6 8 12 4.6-1.4 8-6.5 8-12V5l-8-3z"/></svg>';

function sha256Hex(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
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

function makeHost(project: StudioProject, overrides?: Partial<StudioAgentHost>): StudioAgentHost {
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

before(async () => {
  tempRoot = await mkdtemp(path.join(tmpdir(), 'auro-m3-integration-'));
  assetRoot = path.join(tempRoot, 'assets-lib');
  prevAssetRoot = process.env.ASSET_LIB_TEST_ROOT;
  prevStudioRoot = process.env.STUDIO_TEST_ROOT;
  process.env.ASSET_LIB_TEST_ROOT = assetRoot;
  process.env.STUDIO_TEST_ROOT = path.join(tempRoot, 'studio');
  invalidateAssetManifestCache();
  invalidateStudioAgentSession();
  clearRedactedHtmlCache();
  assetService = new AssetLibraryService({ idleSweepDelayMs: 0 });
  await assetService.init();
});

after(async () => {
  invalidateStudioAgentSession();
  clearRedactedHtmlCache();
  if (prevAssetRoot === undefined) delete process.env.ASSET_LIB_TEST_ROOT;
  else process.env.ASSET_LIB_TEST_ROOT = prevAssetRoot;
  if (prevStudioRoot === undefined) delete process.env.STUDIO_TEST_ROOT;
  else process.env.STUDIO_TEST_ROOT = prevStudioRoot;
  invalidateAssetManifestCache();
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
});

// ── 1. aiMeta BM25 retrieval & User-Wins weights ──────────────────────────────

test('1. searchAssetLibrary integrates aiMeta BM25 with strict User-Wins weights and description-first summary fallback', () => {
  const userTagRec = makeRecord({
    id: 'ast_100000000001',
    name: '通用图标甲',
    kind: 'product',
    originalFileName: 'IMG_1001.png',
    tags: ['零信任网关'],
    description: '',
    aiMeta: makeAiMeta({
      suggestedTags: ['通用素材'],
      summaryZh: '普通企业示意图',
      summaryEn: 'generic enterprise diagram',
    }),
  });

  const aiTagRec = makeRecord({
    id: 'ast_100000000002',
    name: '通用图标乙',
    kind: 'product',
    originalFileName: 'IMG_1002.png',
    tags: [],
    description: '',
    aiMeta: makeAiMeta({
      suggestedTags: ['零信任网关'],
      summaryZh: '普通企业示意图',
      summaryEn: 'generic enterprise diagram',
    }),
  });

  const userDescRec = makeRecord({
    id: 'ast_100000000003',
    name: '拓扑图甲',
    kind: 'illustration',
    originalFileName: 'IMG_1003.png',
    tags: [],
    description: '多活灾备切换演练流程',
    aiMeta: makeAiMeta({
      suggestedTags: ['架构'],
      summaryZh: 'AI 生成的辅助说明',
      summaryEn: 'helper diagram',
    }),
  });

  const aiDescRec = makeRecord({
    id: 'ast_100000000004',
    name: '拓扑图乙',
    kind: 'illustration',
    originalFileName: 'IMG_1004.png',
    tags: [],
    description: '',
    aiMeta: makeAiMeta({
      suggestedTags: ['架构'],
      summaryZh: '多活灾备切换演练流程',
      summaryEn: 'active-active disaster recovery failover',
    }),
  });

  const aiOnlyEnRec = makeRecord({
    id: 'ast_100000000005',
    name: 'IMG_9999',
    kind: 'product',
    originalFileName: 'IMG_9999.png',
    tags: [],
    description: '',
    aiMeta: makeAiMeta({
      suggestedTags: ['telemetry', '可观测性'],
      summaryZh: '全链路指标追踪工作台',
      summaryEn: 'distributed observability telemetry console',
    }),
  });

  const records = [userTagRec, aiTagRec, userDescRec, aiDescRec, aiOnlyEnRec];

  // User tags (x2.8) strictly outrank aiMeta.suggestedTags (x1.8)
  const tagRes = searchAssetLibrary(records, { query: '零信任网关' });
  assert.equal(tagRes.hits.length, 2);
  assert.equal(tagRes.hits[0]?.assetId, userTagRec.id, 'userTags (x2.8) must outrank aiMeta.suggestedTags (x1.8)');
  assert.equal(tagRes.hits[1]?.assetId, aiTagRec.id);
  // Compact hit tags backfill from aiMeta.suggestedTags when user tags are empty
  assert.ok(tagRes.hits[1]?.tags?.includes('零信任网关'));

  // User description (x2.4) strictly outranks aiMeta.summaryZh (x1.5)
  const descRes = searchAssetLibrary(records, { query: '多活灾备切换演练流程' });
  assert.equal(descRes.hits.length, 2);
  assert.equal(descRes.hits[0]?.assetId, userDescRec.id, 'userDescription (x2.4) must outrank aiMeta.summaryZh (x1.5)');
  assert.equal(descRes.hits[1]?.assetId, aiDescRec.id);

  // Summary priority: user description first; falls back to aiMeta.summaryZh when description is empty
  assert.equal(descRes.hits[0]?.summary, '多活灾备切换演练流程');
  assert.equal(descRes.hits[1]?.summary, '多活灾备切换演练流程');

  // Asset with meaningless filename and no user tags/description is discoverable via aiMeta.summaryEn & suggestedTags
  const enRes = searchAssetLibrary(records, { query: 'observability telemetry' });
  assert.equal(enRes.hits[0]?.assetId, aiOnlyEnRec.id);
  assert.equal(enRes.hits[0]?.summary, '全链路指标追踪工作台');
});

// ── 2. searchAssetLibrary(kind:'icon'): custom x1.6 priority over builtin:ri-* & <2800 chars ──

test('2. searchAssetLibrary(kind:"icon") prioritizes custom icons (x1.6) over builtin:ri-*, honors includeBuiltinIcons defaults, and stays <2800 chars', () => {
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

  // Default for kind='icon': includes builtin:ri-* AND custom icon ranks #1 via x1.6 boost
  const iconRes = searchAssetLibrary([customShield, customProduct], { query: '安全', kind: 'icon', limit: 14 });
  assert.equal(iconRes.ok, true);
  assert.equal(iconRes.hits[0]?.assetId, customShield.id, 'custom icon must outrank all builtin:ri-* icons on same-term hit');
  const builtinHits = iconRes.hits.filter((h) => h.scope === 'builtin');
  assert.ok(builtinHits.length >= 3, 'kind="icon" should default includeBuiltinIcons=true and return builtin:ri-* hits');
  for (const hit of builtinHits) {
    assert.ok(isBuiltinIconId(hit.assetId), `expected builtin:ri-* id, got ${hit.assetId}`);
    assert.equal(hit.kind, 'icon');
    assert.equal(hit.scope, 'builtin');
    assert.equal(hit.svgTintable, true);
    assert.ok(hit.name.length > 0);
    assert.ok(JSON.stringify(hit).length <= 200, `builtin hit exceeded 200 chars: ${JSON.stringify(hit)}`);
  }
  const serializedIconRes = JSON.stringify(iconRes);
  assert.ok(serializedIconRes.length < 2800, `searchAssetLibrary payload must be <2800 chars, got ${serializedIconRes.length}`);
  assert.doesNotMatch(serializedIconRes, /<svg|blobs\//i);

  // Explicit includeBuiltinIcons: false suppresses built-in icons even for kind='icon'
  const customOnlyRes = searchAssetLibrary([customShield], {
    query: '安全',
    kind: 'icon',
    includeBuiltinIcons: false,
  });
  assert.equal(customOnlyRes.hits.length, 1);
  assert.equal(customOnlyRes.hits[0]?.assetId, customShield.id);

  // Default for non-icon kinds ('all' / 'product') excludes built-in icons unless explicitly opted in
  const allDefaultRes = searchAssetLibrary([customShield, customProduct], { query: '安全', kind: 'all' });
  assert.ok(!allDefaultRes.hits.some((h) => h.scope === 'builtin'), 'kind="all" defaults includeBuiltinIcons=false');
  const allOptInRes = searchAssetLibrary([customShield, customProduct], {
    query: '安全',
    kind: 'all',
    includeBuiltinIcons: true,
    limit: 10,
  });
  assert.ok(allOptInRes.hits.some((h) => h.scope === 'builtin'), 'includeBuiltinIcons=true merges builtin icons for kind="all"');

  // Exact built-in ID query puts that built-in icon at #1
  const exactBuiltin = searchAssetLibrary([customShield], { query: 'builtin:ri-database-2-line', kind: 'icon' });
  assert.equal(exactBuiltin.hits[0]?.assetId, 'builtin:ri-database-2-line');

  // Zero-query icon browse mode with 14-item page stays strictly < 2800 chars and <= 200 chars/hit
  const browseIcons = searchAssetLibrary([customShield], { query: '', kind: 'icon', limit: 14 });
  assert.equal(browseIcons.hits[0]?.assetId, customShield.id);
  assert.ok(browseIcons.hits.some((h) => h.scope === 'builtin'));
  assert.equal(browseIcons.totalMatched, 1 + getAllBuiltinIcons().length);
  assert.ok(JSON.stringify(browseIcons).length < 2800);
  for (const hit of browseIcons.hits) {
    assert.ok(JSON.stringify(hit).length <= 200);
  }
});

// ── 3. preRecallCandidateIconsForSlide mixed backfill & findClosestAssetIds ───

test('3. preRecallCandidateIconsForSlide prioritizes custom icons and backfills builtin:ri-*, and findClosestAssetIds suggests real builtin:ri-* IDs', () => {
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
    aiMeta: makeAiMeta({
      suggestedTags: ['合规', '隐私保护'],
      summaryZh: '企业零信任安全防护图标',
    }),
  });
  const nonIconProduct = makeRecord({
    id: 'ast_300000000002',
    name: '安全架构产品图',
    kind: 'product',
    scope: 'project',
    wikiId: 'wiki-m3',
    tags: ['安全', '防护'],
  });

  // Mixed recall: 1 custom icon first + 5 high-relevance builtin:ri-* icons = 6 lines total
  const mixed = preRecallCandidateIconsForSlide(
    '零信任数据安全与隐私合规防护',
    '- 端到端加密与权限审计\n- 实时主动安全防御',
    [customSecurityIcon, nonIconProduct],
    6,
    'wiki-m3',
  );
  const mixedLines = mixed.split('\n').filter(Boolean);
  assert.equal(mixedLines.length, 6, `Expected 6 pre-recalled icon lines, got ${mixedLines.length}:\n${mixed}`);
  assert.match(mixedLines[0], new RegExp(customSecurityIcon.id), 'custom icon must be ranked first');
  const builtinLines = mixedLines.slice(1);
  assert.equal(builtinLines.length, 5);
  for (const line of builtinLines) {
    const idMatch = /`(builtin:ri-[a-z0-9-]+)`/.exec(line);
    assert.ok(idMatch, `Expected builtin:ri-* ID in backfilled line: ${line}`);
    assert.ok(getBuiltinIconById(idMatch[1]), `Backfilled builtin ID must exist: ${idMatch[1]}`);
    assert.match(line, /单色矢量·内置/);
  }
  assert.doesNotMatch(mixed, new RegExp(nonIconProduct.id));
  assert.doesNotMatch(mixed, /<svg|blobs\//i);

  // Empty custom library still backfills 6 high-relevance builtin:ri-* icons for Stage 2
  const builtinOnly = preRecallCandidateIconsForSlide(
    '云端数据库存储与实时部署',
    '- 分布式数据库持久化\n- 云端一键部署上线',
    [],
    6,
    'wiki-m3',
  );
  const builtinOnlyLines = builtinOnly.split('\n').filter(Boolean);
  assert.equal(builtinOnlyLines.length, 6);
  assert.match(builtinOnly, /builtin:ri-(?:database|cloud|upload-cloud)/);

  // findClosestAssetIds suggests real builtin:ri-* IDs when invalidId starts with builtin:
  const builtinSuggestions = findClosestAssetIds('builtin:ri-shield-fake', [customSecurityIcon], 3);
  assert.equal(builtinSuggestions.length, 3);
  for (const id of builtinSuggestions) {
    assert.ok(isBuiltinIconId(id) && getBuiltinIconById(id) !== null, `Invalid builtin suggestion: ${id}`);
  }
  assert.ok(
    builtinSuggestions.some((id) => id.includes('shield')),
    `Expected shield-related suggestion, got: ${builtinSuggestions.join(', ')}`,
  );

  // findClosestAssetIds falls back to real builtin:ri-* IDs when no custom assets exist or match
  const noCustomSuggestions = findClosestAssetIds('database-icon', [], 3);
  assert.equal(noCustomSuggestions.length, 3);
  assert.ok(noCustomSuggestions.some((id) => id.includes('database')));
});

// ── 4. data-studio-icon="builtin:ri-..." inline expansion, update_theme_tokens, strict/lenient ──

test('4. data-studio-icon="builtin:ri-..." expands inline, recolors via update_theme_tokens, passes <a:custGeom>, and intercepts fabricated builtin:ri-fake in strict mode', async () => {
  let materializeCalls = 0;
  const dummyMaterialize = async () => {
    materializeCalls += 1;
    return null;
  };

  // 4a. Direct expansion via resolveAndMaterializeSlideAssets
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
  assert.equal(materializeCalls, 0, 'builtin icon expansion must not invoke disk materialization');
  assert.match(expanded.html, /data-studio-icon="builtin:ri-shield-check-line"/);
  assert.match(expanded.html, /data-studio-icon-applied="builtin:ri-shield-check-line"/);
  assert.match(expanded.html, /viewBox="0 0 24 24"/);
  assert.match(expanded.html, /fill="currentColor"/);
  assert.match(expanded.html, /aria-hidden="true"/);
  assert.match(expanded.html, /class="kpi-icon"/);
  assert.match(expanded.html, /color:var\(--accent\)/);
  assert.doesNotMatch(expanded.html, /data-asset-id=/i, 'builtin icon must not carry local ast_* data-asset-id');

  // Re-running keeps already-applied builtin icon untouched
  const idempotent = await resolveAndMaterializeSlideAssets(expanded.html, {
    visibleRecords: [],
    activeWikiId: 'wiki-m3',
    mode: 'strict',
    materializeAsset: dummyMaterialize,
  });
  assert.equal(idempotent.changed, false);
  assert.deepEqual(idempotent.preservedIconIds, ['builtin:ri-shield-check-line']);

  // 4b. Strict mode intercepts fabricated builtin:ri-fake with real builtin:ri-* suggestions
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
    assert.ok(isBuiltinIconId(sug) && getBuiltinIconById(sug) !== null, `Suggestion must be real builtin ID: ${sug}`);
  }
  assert.ok(strictFail.invalidAssetIds[0].suggestions.some((s) => s.includes('shield')));

  // 4c. Lenient mode degrades fabricated builtin:ri-nonexistent with warning while expanding valid builtin icon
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
  assert.match(lenientRes.html, /data-studio-icon-applied="builtin:ri-shield-check-line"/);

  // 4d. End-to-end Agent write_slide + strict interception + update_theme_tokens + <a:custGeom> check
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
        {
          id: 's1',
          chapter: '核心能力',
          title: '内置矢量图标页',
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
        title: '内置矢量图标页',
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
    resolveAndMaterializeSlideHtml: (html, mode) =>
      studioSvc.resolveAndMaterializeSlideHtml(project, html, mode),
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
        // First attempt uses a fabricated builtin ID -> must be rejected by strict write_slide
        return {
          text: '',
          thinking: '',
          toolCalls: [
            {
              id: 'ws-bad',
              name: 'write_slide',
              args: {
                slideNumber: 1,
                sectionHtml:
                  '<section data-layout="auto"><span data-studio-icon="builtin:ri-fake" style="width:28px;height:28px;color:var(--accent);"></span></section>',
              },
            },
          ],
        };
      }
      if (turn === 2) {
        const lastResults = getLastToolResults(messages);
        fakeWriteErr = JSON.stringify(lastResults);
        return {
          text: '',
          thinking: '',
          toolCalls: [
            {
              id: 'ws-good',
              name: 'write_slide',
              args: {
                slideNumber: 1,
                sectionHtml:
                  '<section data-layout="auto"><div style="display:flex;align-items:center;gap:12px;"><span data-studio-icon="builtin:ri-shield-check-line" style="display:inline-flex;width:28px;height:28px;color:var(--accent);"></span><h2 style="color:var(--accent);">安全防线</h2></div></section>',
              },
            },
          ],
        };
      }
      if (turn === 3) {
        return {
          text: '',
          thinking: '',
          toolCalls: [
            {
              id: 'tok-accent',
              name: 'update_theme_tokens',
              args: {
                tokens: { '--accent': '#0F766E' },
                reason: '主题切换为翡翠绿',
              },
            },
          ],
        };
      }
      return { text: '已完成内置图标写入与主题换色', thinking: '', toolCalls: [] };
    },
  });

  assert.match(fakeWriteErr, /builtin:ri-fake/, 'strict mode must report fabricated builtin:ri-fake');
  assert.match(fakeWriteErr, /builtin:ri-/, 'strict error must include real builtin:ri-* suggestions');

  const deckRender = renderDeckHtmlFromProject(project);
  assert.match(deckRender.fullHtml, /--accent:\s*#0F766E/i);

  const sanitized = sanitizeSectionHtml(project.slides[0].sectionHtml);
  const svgEl = findFirstSvg(parseFragment(sanitized));
  assert.ok(svgEl, 'expanded builtin icon must remain a valid inline <svg> after sanitizeSectionHtml');
  assert.equal(getAstAttr(svgEl, 'data-studio-icon'), 'builtin:ri-shield-check-line');
  assert.equal(getAstAttr(svgEl, 'data-studio-icon-applied'), 'builtin:ri-shield-check-line');
  assert.equal(getAstAttr(svgEl, 'viewBox'), '0 0 24 24');
  assert.equal(getAstAttr(svgEl, 'fill'), 'currentColor');
  assert.match(getAstAttr(svgEl, 'style') || '', /color\s*:\s*var\(--accent\)/i);

  // Verify deck_export.js <a:custGeom> compatibility: single <path>, no evenodd, no forbidden SVG tags
  const childElements = (svgEl.childNodes ?? []).filter(
    (n): n is DefaultTreeAdapterTypes.Element => 'tagName' in n,
  );
  assert.equal(childElements.length, 1);
  assert.equal(getXmlLocalName(childElements[0].tagName.toLowerCase()), 'path');
  assert.ok((getAstAttr(childElements[0], 'd') || '').length > 10);
  assert.equal(getAstAttr(childElements[0], 'fill-rule'), undefined);
});

// ── 5. StudioService.replaceSlideIcon zero-LLM swap to builtin:ri-* & undo ────

test('5. replaceSlideIconInHtml and StudioService.replaceSlideIcon swap to builtin:ri-* zero-LLM, preserve style, and support undo', async () => {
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

  // Pure HTML helper accepts BuiltinIconEntry directly without needing ctx callbacks
  const htmlSwapped = await replaceSlideIconInHtml(initialSection, { iconId: shieldId }, builtinDb);
  assert.match(htmlSwapped, /data-studio-icon="builtin:ri-database-2-line"/);
  assert.match(htmlSwapped, /data-studio-icon-applied="builtin:ri-database-2-line"/);
  assert.match(htmlSwapped, /width:30px;height:30px;color:#E11D48;flex-shrink:0;/);
  assert.match(htmlSwapped, /class="hero-ico"/);
  assert.match(htmlSwapped, /fill="currentColor"/);
  assert.doesNotMatch(htmlSwapped, /data-asset-id=|data-asset-sha=/i, 'replacing custom icon with builtin must drop stale asset-id/sha');

  // End-to-end StudioService.replaceSlideIcon + pushRevision + undoSlide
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
      slides: [
        {
          id: 's1',
          chapter: '概览',
          title: '存储架构',
          layoutId: 'auto',
          conclusion: '',
          pointsMarkdown: '- 数据库',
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
        title: '存储架构',
        conclusion: '',
        status: 'done',
        sectionHtml: initialSection,
        budgetSec: 60,
      },
    ],
  });
  await saveStudioProject(project);
  await writeDeckHtmlFromProject(project);
  studio['project'] = project;

  // Guard: nonexistent builtin icon rejects
  await assert.rejects(
    studio.replaceSlideIcon(0, { elementPath: [0, 0] }, 'builtin:ri-nonexistent-icon', project.id),
    /内置图标不存在/,
  );

  // Swap custom ast_* icon -> builtin:ri-cloud-line
  await studio.replaceSlideIcon(
    0,
    { elementPath: [0, 0], iconId: shieldId },
    builtinCloud.id,
    project.id,
  );
  assert.match(project.slides[0].sectionHtml, /data-studio-icon="builtin:ri-cloud-line"/);
  assert.match(project.slides[0].sectionHtml, /data-studio-icon-applied="builtin:ri-cloud-line"/);
  assert.match(project.slides[0].sectionHtml, /color:#E11D48/);
  assert.doesNotMatch(project.slides[0].sectionHtml, new RegExp(shieldId));
  assert.equal(project.revisions['s1']?.length, 1, 'must record undoable revision');
  const deckHtml = await readFile(studioDeckHtmlPath(project.id), 'utf8');
  assert.match(deckHtml, /data-studio-icon-applied="builtin:ri-cloud-line"/);

  // Undo restores previous custom icon
  const undone = await studio.undoSlide(0);
  assert.equal(undone, true);
  assert.match(project.slides[0].sectionHtml, new RegExp(`data-studio-icon-applied="${shieldId}"`));
});

// ── 6. stripExternalAssetAttributes strips data-asset-sha & ast_* while keeping builtin:ri-* & vector geometry ──

test('6. stripExternalAssetAttributes strips data-asset-sha, data-asset-id, and ast_* icon attrs while preserving builtin:ri-* and SVG geometry', () => {
  const html = `<section class="slide">
    <image-slot id="hero" src="assets/lib-abc123-deadbeef.png" data-asset-id="ast_abc123000000" data-asset-sha="deadbeef" data-source="user"></image-slot>
    <svg data-studio-icon="ast_ico111222333" data-studio-icon-applied="ast_ico111222333" data-asset-id="ast_ico111222333" data-asset-sha="12345678" viewBox="0 0 24 24" style="width:24px;height:24px;color:var(--accent);"><path fill="currentColor" d="M2 2h20v20H2z"/></svg>
    <svg data-studio-icon="builtin:ri-shield-check-line" data-studio-icon-applied="builtin:ri-shield-check-line" data-asset-sha="87654321" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" style="width:28px;height:28px;color:var(--accent);"><path d="M12 2L4 5v6c0 5.5 3.4 10.6 8 12"/></svg>
  </section>`;

  const stripped = stripExternalAssetAttributes(html);
  assert.doesNotMatch(stripped, /data-asset-id/i, 'must strip all data-asset-id attributes');
  assert.doesNotMatch(stripped, /data-asset-sha/i, 'must strip all data-asset-sha attributes');
  assert.doesNotMatch(stripped, /ast_abc123000000|ast_ico111222333/, 'must strip private user ast_* IDs');

  // Public builtin:ri-* IDs and all inline SVG vector geometry + local assets/* paths must remain intact
  assert.match(stripped, /data-studio-icon="builtin:ri-shield-check-line"/);
  assert.match(stripped, /data-studio-icon-applied="builtin:ri-shield-check-line"/);
  assert.match(stripped, /M2 2h20v20H2z/, 'custom icon inline SVG geometry must be preserved');
  assert.match(stripped, /M12 2L4 5v6c0 5\.5 3\.4 10\.6 8 12/, 'builtin icon inline SVG geometry must be preserved');
  assert.match(stripped, /src="assets\/lib-abc123-deadbeef\.png"/);
});

// ── 7. staticPrefixHash invariance, search_asset_library schema/pass-through, and IPC wiring ──

test('7. staticPrefixHash stays 100% byte-identical with aiMeta & builtin:ri-*, agent schema exposes includeBuiltinIcons, and main.ts wires assets:list-builtin-icons', async () => {
  const project = makeProject('m3-static-prefix-hash');
  let liveRecords: LibraryAssetRecord[] = [];
  const host = makeHost(project, {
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

  const parts0 = buildInitialUserContextParts(makeParams());
  const hash0 = sha256Hex(parts0.staticPrefix);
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

  const parts100 = buildInitialUserContextParts(makeParams());
  const hash100 = sha256Hex(parts100.staticPrefix);
  const sys100 = buildAgentSystemPrompt(makeParams());

  const partsWithBuiltinRef = buildInitialUserContextParts(
    makeParams({
      assetRefs: [
        {
          assetId: 'builtin:ri-shield-check-line',
          name: '安全合规盾牌',
          kind: 'icon',
          scope: 'global',
          roleHint: 'mandatory',
        },
      ],
    }),
  );
  const hashWithBuiltinRef = sha256Hex(partsWithBuiltinRef.staticPrefix);

  assert.equal(hash0, hash100, 'staticPrefixHash must stay 100% byte-identical across 0 -> 100 aiMeta assets');
  assert.equal(hash100, hashWithBuiltinRef, 'staticPrefixHash must stay 100% byte-identical with builtin:ri-* turn refs');
  assert.equal(sys0, sys100, 'buildAgentSystemPrompt must remain 100% static');
  assert.match(sys0, /data-studio-icon="builtin:ri-\.\.\."/, 'static system prompt must document builtin:ri-* icon syntax');
  assert.match(partsWithBuiltinRef.dynamicSuffix, /data-studio-icon="builtin:ri-shield-check-line"/);

  // Verify search_asset_library schema includes includeBuiltinIcons
  const searchTool = getActiveStudioAgentTools(project).find((t) => t.name === 'search_asset_library');
  assert.ok(searchTool);
  const props = (searchTool.parameters as { properties?: Record<string, { type?: string; description?: string }> }).properties;
  assert.equal(props?.includeBuiltinIcons?.type, 'boolean');
  assert.match(props?.includeBuiltinIcons?.description || '', /RemixIcon|builtin:ri-/);

  // Verify runStudioAgent forwards includeBuiltinIcons through search_asset_library tool calls
  let capturedToolOutput: Record<string, unknown> | null = null;
  let agentTurn = 0;
  await runStudioAgent({
    host: makeHost(project, {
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
          toolCalls: [
            {
              id: 'search-bi-1',
              name: 'search_asset_library',
              args: { query: '安全', kind: 'icon', includeBuiltinIcons: true, limit: 6 },
            },
          ],
        };
      }
      const lastResults = getLastToolResults(messages);
      capturedToolOutput = (lastResults[0]?.output as Record<string, unknown> | undefined) ?? null;
      return { text: '已找到内置安全图标', thinking: '', toolCalls: [] };
    },
  });
  assert.ok(capturedToolOutput, 'search_asset_library must return tool output');
  const toolHits = (capturedToolOutput as { hits?: Array<{ assetId: string; scope: string }> }).hits ?? [];
  assert.ok(toolHits.length > 0 && toolHits.every((h) => h.scope === 'builtin' && isBuiltinIconId(h.assetId)));
  assert.ok(JSON.stringify(capturedToolOutput).length < 2800);

  // Verify main.ts connects assets:list-builtin-icons to listBuiltinIconSummaries (no stub [])
  const mainSrc = await readFile(path.join(process.cwd(), 'electron', 'main.ts'), 'utf8');
  assert.match(mainSrc, /import\s*\{[^}]*listBuiltinIconSummaries[^}]*\}\s*from\s*'\.\/builtin-icons'/);
  assert.match(mainSrc, /'assets:list-builtin-icons'[\s\S]{0,600}listBuiltinIconSummaries\(/);

  const summaries = listBuiltinIconSummaries({ query: '安全', limit: 5 });
  assert.ok(summaries.length > 0 && summaries.length <= 5);
  assert.ok(summaries.every((s) => isBuiltinIconId(s.id) && s.viewBox === '0 0 24 24' && s.d.length > 0));
});
