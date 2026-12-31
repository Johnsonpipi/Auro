import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { deflateSync } from 'node:zlib';
import { parseFragment, type DefaultTreeAdapterTypes } from 'parse5';
import { AssetLibraryService } from './asset-service';
import { invalidateAssetManifestCache } from './asset-store';
import type { AgentMessage, AgentTurnResult } from './llm-agent';
import { getXmlLocalName } from './ppt-styles';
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
import { StudioService } from './studio-service';
import { compileShowcasePage } from './studio-showcase/compile';
import { SHOWCASE_RENDERER_VERSION } from './studio-showcase/types';
import { ensureDeckScaffold, renderDeckHtmlFromProject, saveStudioProject } from './studio-store';
import type {
  DeckBrief,
  LibraryAssetRecord,
  StudioOutline,
  StudioOutlineSlide,
  StudioProject,
  StudioSlide,
} from './types';

// ── Synthetic image / SVG fixtures ────────────────────────────────────────────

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
  const rawScanline = Buffer.from([0, opts?.seed ?? 23, 56, 99, 255]);
  const idat = deflateSync(rawScanline);
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

const MONO_SHIELD_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="#1A56C2" d="M12 2L4 5v6c0 5.5 3.4 10.6 8 12 4.6-1.4 8-6.5 8-12V5l-8-3z"/></svg>`;
const MONO_ROCKET_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path stroke="#0F172A" stroke-width="2" fill="none" d="M4 20l5-5m11-11c-4 0-8 2-11 5l4 4c3-3 5-7 5-11z"/></svg>`;
const MONO_CLOUD_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="#1A56C2" d="M6 19h12a4 4 0 0 0 .8-7.9A5.5 5.5 0 0 0 8.2 9.4 3.5 3.5 0 0 0 6 19z"/></svg>`;
const MULTICOLOR_LOGO_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect x="4" y="4" width="56" height="56" rx="12" fill="#2563EB"/><path fill="#F59E0B" d="M20 34l8 8 16-20"/></svg>`;

function sha256Hex(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function makeSyntheticRecord(
  index: number,
  overrides?: Partial<LibraryAssetRecord>,
): LibraryAssetRecord {
  const hex = index.toString(16).padStart(12, '0');
  const id = overrides?.id ?? `ast_${hex}`;
  const kind = overrides?.kind ?? (index % 5 === 0 ? 'logo' : index % 5 === 1 ? 'product' : index % 5 === 2 ? 'icon' : index % 5 === 3 ? 'photo' : 'illustration');
  const scope = overrides?.scope ?? (index % 2 === 0 ? 'global' : 'project');
  const ext = overrides?.ext ?? (kind === 'icon' ? 'svg' : 'png');
  return {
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
    mime: ext === 'svg' ? 'image/svg+xml' : 'image/png',
    sizeBytes: 2048,
    width: 1920,
    height: 1080,
    aspectRatio: 1.7778,
    hasAlpha: ext === 'svg',
    iconColorMode: ext === 'svg' ? 'monochrome' : undefined,
    svgMeta:
      ext === 'svg'
        ? {
            viewBox: '0 0 24 24',
            isSimpleVector: true,
            isMonochrome: true,
            hasComplexFeatures: false,
          }
        : undefined,
    pixelMeta: {
      orientation: 'landscape',
      hasAlpha: ext === 'svg',
      backgroundType: ext === 'svg' ? 'transparent' : 'light',
      recommendedBg: 'light',
    },
    usageCount: index % 7,
    createdAt: '2026-12-30T00:00:00.000Z',
    updatedAt: '2026-12-30T00:00:00.000Z',
    ...overrides,
  };
}

function makeProject(id: string, opts?: { wikiId?: string; slides?: StudioSlide[]; outline?: StudioOutline }): StudioProject {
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

function makeHost(
  project: StudioProject,
  overrides?: Partial<StudioAgentHost>,
): StudioAgentHost {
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

let tempRoot = '';
let prevAssetRoot: string | undefined;
let prevStudioRoot: string | undefined;
let assetService: AssetLibraryService;

before(async () => {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'auro-asset-m2-agent-'));
  prevAssetRoot = process.env.ASSET_LIB_TEST_ROOT;
  prevStudioRoot = process.env.STUDIO_TEST_ROOT;
  process.env.ASSET_LIB_TEST_ROOT = path.join(tempRoot, 'assets');
  process.env.STUDIO_TEST_ROOT = path.join(tempRoot, 'studio');
  invalidateAssetManifestCache();
  invalidateStudioAgentSession();
  clearRedactedHtmlCache();
  assetService = new AssetLibraryService();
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
  if (tempRoot) {
    await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }
});

// ── 1. 100-asset library mid-session addition keeps staticPrefixHash 100% identical ──

test('1. 100-asset library mid-session addition keeps staticPrefixHash 100% byte-identical, stably exposes tools, and isolates dynamic summary & assetRefs in dynamicSuffix', () => {
  const project = makeProject('m2-cache-kv', { wikiId: 'wiki-alpha' });
  const records100: LibraryAssetRecord[] = Array.from({ length: 100 }, (_, i) =>
    makeSyntheticRecord(i + 1),
  );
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

  // 0 assets
  const parts0 = buildInitialUserContextParts(makeParams());
  const hash0 = sha256Hex(parts0.staticPrefix);
  const sys0 = buildAgentSystemPrompt(makeParams());
  const tools0 = getActiveStudioAgentTools(project).map((t) => t.name);

  // 100 assets
  liveRecords = [...records100];
  const parts100 = buildInitialUserContextParts(makeParams());
  const hash100 = sha256Hex(parts100.staticPrefix);
  const sys100 = buildAgentSystemPrompt(makeParams());
  const tools100 = getActiveStudioAgentTools(project).map((t) => t.name);

  // 101 assets (mid-session addition with brand-new tag & mandatory/reference explicit assetRefs)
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

  // KV Cache & CLI Session Resume hard invariant: 100% byte-identical staticPrefixHash
  assert.equal(hash0, hash100, 'staticPrefixHash must NOT change when library grows from 0 to 100 assets');
  assert.equal(hash100, hash101, 'staticPrefixHash must NOT change when adding an asset or explicit assetRefs mid-session');
  assert.equal(parts101.staticPrefix, parts0.staticPrefix);
  assert.equal(sys0, sys100, 'buildAgentSystemPrompt must stay 100% static');

  // Static prompt contains P0 > P1 > P2 > P3 priority rules and author syntax
  assert.match(sys0, /P0/);
  assert.match(sys0, /P1/);
  assert.match(sys0, /P2/);
  assert.match(sys0, /P3/);
  assert.match(sys0, /search_asset_library/);
  assert.match(sys0, /asset:\/\/<assetId>/);
  assert.match(sys0, /data-studio-icon/);

  // Dynamic summary, Stage 1 proactive search directive, and mandatory/reference refs live ONLY in dynamicSuffix
  assert.ok(!parts101.staticPrefix.includes('可用资源库：'));
  assert.ok(!parts101.staticPrefix.includes(newAsset.id));
  assert.match(parts100.dynamicSuffix, /可用资源库：/);
  assert.match(parts100.dynamicSuffix, /大纲前先查资源库复用真实素材/);
  assert.match(parts101.dynamicSuffix, /强制必用（mandatory/);
  assert.match(parts101.dynamicSuffix, new RegExp(newAsset.id));
  assert.match(parts101.dynamicSuffix, /候选参考（reference/);
  assert.match(parts101.dynamicSuffix, new RegExp(refAsset.id));

  // Tools are stably exposed across 0 -> 100 -> 101 assets & synced into CLI system prompts
  assert.ok(tools0.includes('search_asset_library'));
  assert.ok(tools0.includes('inspect_library_assets'));
  assert.deepEqual(tools0, tools100);
  assert.deepEqual(tools100, tools101);

  for (const label of ['Claude Code', 'Codex CLI', 'Antigravity CLI']) {
    const cliPrompt = buildCliSystemPrompt(makeParams(), label, label === 'Antigravity CLI');
    assert.match(cliPrompt, /search_asset_library/, `${label} CLI prompt must include search_asset_library`);
    assert.match(cliPrompt, /inspect_library_assets/, `${label} CLI prompt must include inspect_library_assets`);
  }

  // Both tools registered in MCP_READONLY_TOOLS
  assert.equal(isReadOnlyStudioTool('search_asset_library'), true);
  assert.equal(isReadOnlyStudioTool('inspect_library_assets'), true);
});

// ── 2. search_asset_library tool returns < 3000 chars and enforces scope & Point-and-Edit pass-through ──

test('2. search_asset_library returns < 3000 chars over 100 verbose assets, enforces wiki scope, and works inside Point-and-Edit & MCP bridge', async () => {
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

  // Execute search_asset_library during a Point-and-Edit turn (refTarget.elementPath set) to verify MCP_READONLY_TOOLS pass-through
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
          toolCalls: [
            {
              id: 'tc-search-1',
              name: 'search_asset_library',
              args: { query: '工作台', limit: 14 },
            },
          ],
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

  // Verify formatRefTargetContextBlock surfaces both assetId and iconId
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

// ── 3. inspect_library_assets NEVER sends image/svg+xml (and forwards safe raster via MCP image channel) ──

test('3. inspect_library_assets never emits image/svg+xml through agent or MCP image channels while forwarding safe raster samples', async () => {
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
      studioSvc.inspectVisibleAssets(p, {
        project,
        engine: 'antigravity-cli',
        signal: p.signal,
      }),
  });

  let capturedResult: { output: Record<string, unknown>; image?: { mimeType: string; data: string }; extraImages?: Array<{ mimeType: string; data: string }> } | undefined;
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
              args: {
                assetIds: [svgMono.asset.id, svgMulti.asset.id, pngProduct.asset.id],
                includeRawImages: true,
              },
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

  // Also verify via real loopback MCP server JSON-RPC tools/call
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
    const searchTool = listJson.result.tools.find((t) => t.name === 'search_asset_library');
    const inspectTool = listJson.result.tools.find((t) => t.name === 'inspect_library_assets');
    assert.equal(searchTool?.annotations.readOnlyHint, true);
    assert.equal(inspectTool?.annotations.readOnlyHint, true);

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
    const callJson = (await callRes.json()) as {
      result: { content: Array<{ type: string; mimeType?: string }> };
    };
    const imgBlocks = callJson.result.content.filter((c) => c.type === 'image');
    assert.equal(imgBlocks.length, 1);
    assert.ok(imgBlocks.every((b) => b.mimeType !== 'image/svg+xml'));
  } finally {
    await mcp.close();
  }
});

// ── 4. edit_slide / batch_edit_slides / write_slide reject fabricated assetId with closest real suggestions ──

test('4. edit_slide, batch_edit_slides, and write_slide intercept fabricated or out-of-scope assetIds with real suggestions and zero side effects', async () => {
  const realProduct = await assetService.ingestBytes({
    name: '智能安全控制台',
    bytes: new Uint8Array(makeMinimalPng(1280, 720, { seed: 41 })),
    kind: 'product',
    scope: 'project',
    wikiId: 'wiki-alpha',
    tags: ['控制台', '安全'],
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
    resolveAndMaterializeSlideHtml: (html, mode) =>
      studioSvc.resolveAndMaterializeSlideHtml(project, html, mode),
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
                replacements: [
                  {
                    oldString: 'placeholder="旧图"',
                    newString: `src="asset://${fakeId}"`,
                  },
                ],
              },
            },
          ],
        };
      }
      if (turn === 2) {
        for (const r of getLastToolResults(messages)) {
          toolOutputs[r.callId] = r.output;
        }
        // Now self-correct with the real assetId!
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
      for (const r of getLastToolResults(messages)) {
        toolOutputs[r.callId] = r.output;
      }
      return { text: '已替换为真实产品图', thinking: '', toolCalls: [] };
    },
  });

  // All 4 invalid attempts must fail cleanly with real visible ID suggestions (and never suggest out-of-scope IDs)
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
      assert.ok(
        invalids[0].suggestions.includes(realProduct.asset.id),
        `${callId} suggestions must include closest real visible assetId`,
      );
    }
  }

  // Self-corrected edit with real assetId must succeed and materialize BEFORE sanitizeSectionHtml
  assert.equal(toolOutputs['edit-real']?.ok, true);
  assert.match(project.slides[0].sectionHtml, /src="assets\/lib-/);
  assert.match(project.slides[0].sectionHtml, new RegExp(`data-asset-id="${realProduct.asset.id}"`));
  assert.match(project.slides[0].sectionHtml, /data-source="user"/);
  assert.ok(!project.slides[0].sectionHtml.includes('asset://'), 'no raw asset:// URI may survive sanitization');
});

// ── 5. Dual-attribute icon folding & edit_slide swap preserves deleted library icon 100% intact ──

test('5. redactBulkySlideHtml folds data-studio-icon innerHTML regardless of size, and edit_slide attribute-only icon swap updates target geometry while 100% preserving deleted icon on same slide', async () => {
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

  // Step 0: Materialize initial slide icons so both carry dual attributes (data-studio-icon === data-studio-icon-applied)
  const initialMat = await studioSvc.resolveAndMaterializeSlideHtml(
    project,
    project.slides[0].sectionHtml,
    'strict',
  );
  assert.equal(initialMat.invalidAssetIds.length, 0);
  assert.equal(initialMat.inlinedIconIds.length, 2);
  project.slides[0].sectionHtml = initialMat.html;

  // Verify initial expanded HTML has BOTH icons' original paths and dual attributes
  assert.ok(project.slides[0].sectionHtml.includes(`data-studio-icon="${iconOld.asset.id}"`));
  assert.ok(project.slides[0].sectionHtml.includes(`data-studio-icon-applied="${iconOld.asset.id}"`));
  assert.ok(project.slides[0].sectionHtml.includes(`data-studio-icon="${iconToDelete.asset.id}"`));
  assert.ok(project.slides[0].sectionHtml.includes(`data-studio-icon-applied="${iconToDelete.asset.id}"`));
  const deletedIconOriginalPath = 'M6 19h12a4 4 0 0 0 .8-7.9A5.5 5.5 0 0 0 8.2 9.4 3.5 3.5 0 0 0 6 19z';
  assert.ok(project.slides[0].sectionHtml.includes(deletedIconOriginalPath));

  // Verify redaction folds BOTH small (<3000B) icons AND huge (>3000B) data-studio-icon innerHTML while preserving opening tag
  const hugePathD = `M0 0 ${'L10 10 '.repeat(450)}Z`;
  const hugeIconHtml = `<section><svg data-studio-icon="${iconOld.asset.id}" data-studio-icon-applied="${iconOld.asset.id}" style="width:40px;height:40px;"><path d="${hugePathD}"></path></svg></section>`;
  const redactedHuge = redactBulkySlideHtml(hugeIconHtml, project.id);
  assert.equal(redactedHuge.redactedCount, 1);
  assert.match(redactedHuge.html, new RegExp(`<svg data-studio-icon="${iconOld.asset.id}"[^>]*><!--__STUDIO_REDACTED_ICON_[0-9a-f]{8}__--></svg>`));
  assert.ok(!redactedHuge.html.includes('__STUDIO_REDACTED_SVG_'), 'data-studio-icon SVG must fold innerHTML before generic >3000B SVG folding');
  assert.equal(restoreRedactedSlideHtml(redactedHuge.html, project.id), hugeIconHtml);

  // NOW delete `iconToDelete` from the Asset Library!
  await assetService.delete([iconToDelete.asset.id]);
  assert.equal(assetService.getRecord(iconToDelete.asset.id), null);

  const host = makeHost(project, {
    getVisibleLibraryRecords: () => studioSvc.resolveVisibleLibraryRecords(project),
    getVisibleLibraryRecordsSync: () => assetService.getVisibleRecordsForWiki(project.wikiId ?? null),
    resolveAndMaterializeSlideHtml: (html, mode) =>
      studioSvc.resolveAndMaterializeSlideHtml(project, html, mode),
  });

  // Agent reads slide (triggering icon innerHTML redaction) and calls edit_slide changing ONLY data-studio-icon attr of iconOld -> iconNew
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

  // Verify read_slide folded both small icons' innerHTML while keeping opening tags
  const readHtml = String(readOut?.sectionHtml ?? '');
  assert.match(readHtml, /<!--__STUDIO_REDACTED_ICON_[0-9a-f]{8}__-->/);
  assert.ok(readHtml.includes(`data-studio-icon="${iconOld.asset.id}"`));
  assert.ok(readHtml.includes(`data-studio-icon="${iconToDelete.asset.id}"`));

  // Verify edit_slide succeeded cleanly!
  assert.equal(editOut?.ok, true, `edit_slide should succeed: ${JSON.stringify(editOut)}`);
  const finalHtml = project.slides[0].sectionHtml;

  // Target icon geometry replaced with iconNew (rocket), dual attributes refreshed, original style preserved!
  assert.ok(finalHtml.includes(`data-studio-icon="${iconNew.asset.id}"`));
  assert.ok(finalHtml.includes(`data-studio-icon-applied="${iconNew.asset.id}"`));
  assert.ok(finalHtml.includes(`data-asset-id="${iconNew.asset.id}"`));
  assert.ok(finalHtml.includes('M4 20l5-5m11-11'), 'target icon must now have new rocket SVG geometry');
  assert.ok(!finalHtml.includes('M12 2L4 5v6'), 'old shield SVG geometry must be replaced');
  assert.ok(finalHtml.includes('width:32px;height:32px;color:var(--accent);'), 'target icon inline style must be preserved');

  // Untouched deleted library icon on the same slide is 100% preserved intact!
  assert.ok(finalHtml.includes(`data-studio-icon="${iconToDelete.asset.id}"`));
  assert.ok(finalHtml.includes(`data-studio-icon-applied="${iconToDelete.asset.id}"`));
  assert.ok(finalHtml.includes(deletedIconOriginalPath), 'deleted icon SVG geometry must be 100% preserved');
});

// ── 6. write_outline returns missingMandatoryAssets & assetReuseHint, and patch_outline persists assetRefs ──

test('6. write_outline detects missingMandatoryAssets (exempting logoAsset & reference refs) and emits assetReuseHint, then patch_outline binds assetRefs', async () => {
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
      {
        assetId: mandatoryScreen.asset.id,
        name: mandatoryScreen.asset.name,
        kind: 'product',
        scope: 'project',
        roleHint: 'mandatory',
      },
      {
        assetId: mandatoryLogo.asset.id,
        name: mandatoryLogo.asset.name,
        kind: 'logo',
        scope: 'global',
        roleHint: 'mandatory',
      },
      {
        assetId: optionalRef.asset.id,
        name: optionalRef.asset.name,
        kind: 'photo',
        scope: 'global',
        roleHint: 'reference',
      },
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
                  {
                    chapter: '封面',
                    title: '安全审计平台方案',
                    layoutId: 'cover',
                    pointsMarkdown: '- 私有化部署',
                    visualBrief: '简洁企业封面',
                  },
                  {
                    chapter: '产品演示',
                    title: '统一审计工作台能力',
                    layoutId: 'auto',
                    pointsMarkdown: '- 实时告警追踪\n- 权限留痕',
                    visualBrief: '使用 AI 生图生成产品界面截图展示工作台',
                  },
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
                      assetRefs: [
                        {
                          assetId: mandatoryScreen.asset.id,
                          role: 'screenshot',
                          required: true,
                          note: '右侧主展示区',
                        },
                      ],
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

  // patch_outline binds assetRefs onto outline slide 2
  assert.equal(patchOut?.ok, true);
  assert.deepEqual(project.outline?.slides[1].assetRefs, [
    {
      assetId: mandatoryScreen.asset.id,
      role: 'screenshot',
      required: true,
      note: '右侧主展示区',
    },
  ]);
});

// ── 7. Monochrome SVG icon recolors with update_theme_tokens & satisfies deck_export.js <a:custGeom> rules ──

test('7. expanded monochrome SVG icon follows update_theme_tokens via currentColor and satisfies deck_export.js native <a:custGeom> constraints', async () => {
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
    resolveAndMaterializeSlideHtml: (html, mode) =>
      studioSvc.resolveAndMaterializeSlideHtml(project, html, mode),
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
              args: {
                tokens: { '--accent': '#0F766E' },
                reason: '切换主色为翡翠绿',
              },
            },
          ],
        };
      }
      return { text: '已写入单色图标并完成全套换色', thinking: '', toolCalls: [] };
    },
  });

  // Verify deck HTML injects updated --accent: #0F766E AND SVG uses currentColor + var(--accent)
  const deckRender = renderDeckHtmlFromProject(project);
  assert.match(deckRender.fullHtml, /--accent:\s*#0F766E/i, 'theme override CSS variable must reflect updated accent color');

  const sectionHtml = project.slides[0].sectionHtml;
  const frag = parseFragment(sectionHtml);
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
  assert.ok(getAttr(svgEl, 'viewBox'), 'expanded SVG must carry viewBox for vector export');
  assert.match(getAttr(svgEl, 'style') || '', /color\s*:\s*var\(--accent\)/i);

  // Verify every descendant satisfies deck_export.js svgShapes() <a:custGeom> whitelist!
  const FORBIDDEN_CUSTGEOM_TAGS = new Set([
    'svg', 'text', 'image', 'use', 'foreignobject', 'lineargradient', 'radialgradient',
    'pattern', 'filter', 'mask', 'clippath', 'marker', 'style', 'symbol', 'switch',
    'a', 'animate', 'animatetransform', 'animatemotion', 'set',
  ]);
  const ALLOWED_GEOM_TAGS = new Set(['g', 'path', 'circle', 'rect', 'line', 'polygon', 'polyline', 'ellipse', 'title', 'desc', 'defs', 'metadata']);
  let foundCurrentColor = false;
  let geomCount = 0;

  const inspectSvgTree = (parent: DefaultTreeAdapterTypes.ParentNode) => {
    for (const child of parent.childNodes ?? []) {
      if (!('tagName' in child)) continue;
      const tag = getXmlLocalName(child.tagName.toLowerCase());
      assert.ok(!FORBIDDEN_CUSTGEOM_TAGS.has(tag), `forbidden deck_export.js svgShapes tag <${tag}>`);
      assert.ok(ALLOWED_GEOM_TAGS.has(tag), `unexpected SVG child <${tag}>`);
      if (['path', 'circle', 'rect', 'line', 'polygon', 'polyline', 'ellipse'].includes(tag)) {
        geomCount += 1;
      }
      const fill = getAttr(child, 'fill') || '';
      const stroke = getAttr(child, 'stroke') || '';
      if (/currentcolor/i.test(fill) || /currentcolor/i.test(stroke)) {
        foundCurrentColor = true;
      }
      assert.ok(!/#1A56C2/i.test(fill) && !/#1A56C2/i.test(stroke), 'original hex color must be normalized to currentColor');
      if (tag === 'path' && (getAttr(child, 'fill-rule') || '').toLowerCase() === 'evenodd') {
        const d = getAttr(child, 'd') || '';
        assert.ok((d.match(/[Mm]/g) || []).length < 2, 'must not contain multi-subpath evenodd fill');
      }
      inspectSvgTree(child);
    }
  };
  inspectSvgTree(svgEl);
  assert.ok(geomCount >= 1, 'expanded SVG must have drawable geometry');
  assert.equal(foundCurrentColor, true, 'monochrome icon must use currentColor to react to update_theme_tokens');
});

// ── 8. canUseFixedFrameForSlide, Stage 2 buildSlidePromptParts KV cache + pre-recall, generateStudioSlide lenient, edit_showcase_block & StudioService wiring ──

test('8. canUseFixedFrameForSlide disables fixed frame for non-logo assetRefs, Stage 2 prompts keep staticPrefix identical & pre-recall icons, generateStudioSlide resolves leniently, and edit_showcase_block + StudioService bridge work end-to-end', async () => {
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

  // 8a. canUseFixedFrameForSlide checks slideSpec.assetRefs (non-logo -> false; logo-only -> true)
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

  assert.equal(
    canUseFixedFrameForSlide({ styleId: 'cobalt-white', slideSpec: coverSpecWithHero, brief, visibleLibraryRecords: visibleRecords }),
    false,
    'cover bound to non-logo assetRef must exit text-only fixed frame',
  );
  assert.equal(
    canUseFixedFrameForSlide({ styleId: 'cobalt-white', slideSpec: chapterSpecWithBg, brief, visibleLibraryRecords: visibleRecords }),
    false,
    'chapter bound to non-logo assetRef must exit text-only fixed frame',
  );
  assert.equal(
    canUseFixedFrameForSlide({ styleId: 'cobalt-white', slideSpec: closingSpecWithHero, brief, visibleLibraryRecords: visibleRecords }),
    false,
    'closing bound to non-logo assetRef must exit text-only fixed frame',
  );
  assert.equal(
    canUseFixedFrameForSlide({ styleId: 'cobalt-white', slideSpec: coverSpecWithLogoOnly, brief, visibleLibraryRecords: visibleRecords }),
    true,
    'cover bound ONLY to a logo assetRef keeps fast fixed frame',
  );

  // 8b. Stage 2 buildSlidePromptParts: byte-identical deck staticPrefix + per-slide assignedAssets (with uiDetail) & 0ms icon pre-recall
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

  const p0 = buildSlidePromptParts({
    outline,
    slideIndex: 0,
    slideSpec: coverSpecWithLogoOnly,
    brief,
    visibleLibraryRecords: visibleRecords,
    activeWikiId: 'wiki-alpha',
  });
  const p1 = buildSlidePromptParts({
    outline,
    slideIndex: 1,
    slideSpec: slideSpec2,
    brief,
    visibleLibraryRecords: visibleRecords,
    activeWikiId: 'wiki-alpha',
  });

  assert.equal(p0.staticPrefix, p1.staticPrefix, 'Deck staticPrefix must stay 100% byte-identical across slides');
  assert.ok(p0.staticPrefix.includes(heroPng.asset.id), 'staticPrefix lists deduped outline bound assetRefs');
  assert.ok(p0.staticPrefix.includes(logoPng.asset.id), 'staticPrefix lists deduped outline bound assetRefs');
  assert.match(p1.dynamicSuffix, /本页分配的资源库素材/);
  assert.match(p1.dynamicSuffix, /安全治理总览工作台/, 'assignedAssets includes uiDetail screenTitle');
  assert.match(p1.dynamicSuffix, /新建策略/, 'assignedAssets includes uiDetail visibleControls');
  assert.match(p1.dynamicSuffix, /本页预召回候选图标/);
  assert.ok(p1.dynamicSuffix.includes(shieldIcon.asset.id), '0ms BM25 pre-recall must surface matching custom icon');

  // 8c. generateStudioSlide resolves valid asset:// & data-studio-icon AND leniently degrades fabricated asset:// before sanitizeSectionHtml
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

  assert.match(generated.sectionHtml, /<svg[^>]+data-studio-icon-applied=/, 'monochrome icon expanded to inline SVG');
  assert.match(generated.sectionHtml, /src="assets\/lib-/, 'valid asset:// materialized to relative path');
  assert.ok(!generated.sectionHtml.includes('asset://'), 'lenient mode must strip/materialize all asset:// URIs before sanitize');
  assert.ok(generated.sectionHtml.includes('id="p02-fake"'), 'invalid slot degrades cleanly to empty placeholder');

  // 8d. edit_showcase_block materializes asset:// via materializeShowcaseSpecAssets before compileShowcasePage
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

  // Trigger zero-LLM fast path in runStudioAgent via pointShowcaseEditArgs with asset://<id>!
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
    assert.match(updatedBlock.asset, /^assets\/lib-/, 'edit_showcase_block must materialize asset:// before compile');
  }
  assert.ok(!scProj.slides[0].sectionHtml.includes('asset://'));

  // 8e. StudioService wires Asset Library host callbacks cleanly into sendChat -> agentRunner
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
      return {
        id: 'm-ok',
        role: 'assistant',
        text: 'ok',
        createdAt: new Date().toISOString(),
        streaming: false,
      };
    },
  });
  const proj = makeProject('m2-service-wire', { wikiId: 'wiki-alpha' });
  await ensureDeckScaffold(proj.id, 'cobalt-white');
  await saveStudioProject(proj);
  await wiredStudio.openProject(proj.id);

  await wiredStudio.sendChat({
    prompt: '请使用选定素材规划方案',
    assetRefs: [
      {
        assetId: heroPng.asset.id,
        name: heroPng.asset.name,
        kind: 'product',
        scope: 'project',
        roleHint: 'mandatory',
      },
    ],
  });

  assert.ok(receivedHost?.searchAssetLibrary, 'StudioService.createAgentHost must wire searchAssetLibrary');
  assert.ok(receivedHost?.inspectLibraryAssets, 'StudioService.createAgentHost must wire inspectLibraryAssets');
  assert.ok(receivedHost?.resolveAndMaterializeSlideHtml, 'StudioService.createAgentHost must wire resolveAndMaterializeSlideHtml');
  assert.ok(receivedHost?.getVisibleLibraryRecordsSync, 'StudioService.createAgentHost must wire getVisibleLibraryRecordsSync');
  assert.ok(receivedAssetRefs?.some((r) => r.assetId === heroPng.asset.id && r.roleHint === 'mandatory'));
  assert.ok(existsSync(path.join(tempRoot, 'studio', proj.id)));
});
