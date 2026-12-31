import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import * as zlib from 'node:zlib';
import { AssetLibraryService } from './asset-service';
import { invalidateAssetManifestCache } from './asset-store';
import { clearRedactedHtmlCache, invalidateStudioAgentSession } from './studio-agent';
import {
  inferAssetRoleHintForAsset,
  inferAssetRoleHintFromPrompt,
  StudioService,
} from './studio-service';
import { ensureDeckScaffold, saveStudioProject } from './studio-store';
import type { StudioAssetRef, StudioHubAttachment } from './types';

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
  opts?: { alpha?: boolean; seed?: number },
): Buffer {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = opts?.alpha ? 6 : 2;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const seed = opts?.seed ?? 1;
  const rawScanline = opts?.alpha
    ? Buffer.from([0, (seed * 37) & 0xff, (seed * 73) & 0xff, (seed * 113) & 0xff, 200])
    : Buffer.from([0, (seed * 37) & 0xff, (seed * 73) & 0xff, (seed * 113) & 0xff]);
  const idat = zlib.deflateSync(rawScanline);
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

async function withFreshEnv(
  fn: (ctx: { root: string; assetRoot: string; studioRoot: string }) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), 'auro-asset-role-'));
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

// ── Unit tests: prompt & per-asset role inference (#9) ───────────────────────

test('#9 unit: pure style reference prompts infer reference and bare 备选 in business copy stays mandatory', () => {
  // Pure style / visual reference prompts -> 'reference'
  for (const phrase of [
    '这张图仅作风格参考',
    'style reference',
    'Use this cover as a visual reference',
    'for reference only',
    '仅作视觉参考，不要放到封面里',
    '竞品 Logo 仅作风格参考',
    '作为参考即可，不必原图贴入',
    '这张图作为备选素材',
    '把这张图片留作备选',
    '备选图片，酌情使用',
    '参考这张来做配图基调',
  ]) {
    assert.equal(
      inferAssetRoleHintFromPrompt(phrase),
      'reference',
      `expected 'reference' for prompt: ${phrase}`,
    );
  }

  // Mandatory prompts, including bare "备选" in business prose -> 'mandatory'
  for (const phrase of [
    '把这张架构图原样放到第 2 页，再介绍三个备选方案',
    '请把产品架构图放进第 3 页，并对比主方案与两个备选方案',
    '对比三套备选技术架构，突出性能收益',
    '把品牌 Logo 放到封面左上角',
    '把这张图原样放到第 2 页，整体风格参考苹果发布会',
    '把这张图作为品牌 Logo 使用',
    '用这张图作为封面主图',
    '请根据我上传的参考资料，制作完整的演示文稿 PPT。',
    '',
  ]) {
    assert.equal(
      inferAssetRoleHintFromPrompt(phrase),
      'mandatory',
      `expected 'mandatory' for prompt: ${phrase}`,
    );
  }
});

test('#9 unit: inferAssetRoleHintForAsset resolves per-asset local context across mixed multi-asset prompts', () => {
  // Standard @mention mixed prompt (with and without allAssetNames)
  const mixed = '把 @系统架构图 原样放到第 2 页，@竞品样式 仅作风格参考';
  const allNames = ['系统架构图.png', '竞品样式.png'];
  assert.equal(inferAssetRoleHintForAsset(mixed, '系统架构图.png', allNames), 'mandatory');
  assert.equal(inferAssetRoleHintForAsset(mixed, '竞品样式.png', allNames), 'reference');
  assert.equal(inferAssetRoleHintForAsset(mixed, '系统架构图.png'), 'mandatory');
  assert.equal(inferAssetRoleHintForAsset(mixed, '竞品样式.png'), 'reference');

  // Reversed order: reference first, mandatory second
  const reversed = '@竞品样式 仅作风格参考，把 @系统架构图 原样放到第 2 页';
  assert.equal(inferAssetRoleHintForAsset(reversed, '竞品样式.png', allNames), 'reference');
  assert.equal(inferAssetRoleHintForAsset(reversed, '系统架构图.png', allNames), 'mandatory');

  // Comma separating @mention and predicate
  const commaSplit = '@系统架构图，原样放到第 2 页；@竞品样式，仅作风格参考';
  assert.equal(inferAssetRoleHintForAsset(commaSplit, '系统架构图.png', allNames), 'mandatory');
  assert.equal(inferAssetRoleHintForAsset(commaSplit, '竞品样式.png', allNames), 'reference');

  // Joined without comma via conjunction
  const noComma = '把 @产品架构图 放到第 2 页并将 @竞品封面 仅作风格参考';
  const pairNoComma = ['产品架构图.png', '竞品封面.png'];
  assert.equal(inferAssetRoleHintForAsset(noComma, '产品架构图.png', pairNoComma), 'mandatory');
  assert.equal(inferAssetRoleHintForAsset(noComma, '竞品封面.png', pairNoComma), 'reference');

  // Overlapping name stems: "Logo" must not match inside "竞品Logo"
  const logoOverlap = '请把 Logo 放到封面左上角，竞品Logo 仅作风格参考';
  const logoPair = ['Logo.png', '竞品Logo.png'];
  assert.equal(inferAssetRoleHintForAsset(logoOverlap, 'Logo.png', logoPair), 'mandatory');
  assert.equal(inferAssetRoleHintForAsset(logoOverlap, '竞品Logo.png', logoPair), 'reference');

  // Shared clause conjunction
  const sharedRef = '请将 @风格图A 和 @风格图B 仅作风格参考，把 @系统架构图 原样放到第 2 页';
  const sharedNames = ['风格图A.png', '风格图B.png', '系统架构图.png'];
  assert.equal(inferAssetRoleHintForAsset(sharedRef, '风格图A.png', sharedNames), 'reference');
  assert.equal(inferAssetRoleHintForAsset(sharedRef, '风格图B.png', sharedNames), 'reference');
  assert.equal(inferAssetRoleHintForAsset(sharedRef, '系统架构图.png', sharedNames), 'mandatory');

  // Business copy "备选方案" alongside multi-asset prompt
  const withAltOptions = '把 @系统架构图 原样放到第 2 页，再介绍三个备选方案，@竞品样式 仅作风格参考';
  assert.equal(inferAssetRoleHintForAsset(withAltOptions, '系统架构图.png', allNames), 'mandatory');
  assert.equal(inferAssetRoleHintForAsset(withAltOptions, '竞品样式.png', allNames), 'reference');

  // Unmentioned mandatory asset must not be polluted by another explicitly @-tagged reference asset
  const otherTaggedRef = '制作年度技术规划 PPT，@竞品Logo 仅作风格参考';
  assert.equal(
    inferAssetRoleHintForAsset(otherTaggedRef, '品牌Logo.png', ['竞品Logo.png', '品牌Logo.png']),
    'mandatory',
  );
  assert.equal(
    inferAssetRoleHintForAsset(otherTaggedRef, '竞品Logo.png', ['竞品Logo.png', '品牌Logo.png']),
    'reference',
  );

  // Fallback when no asset name is mentioned in text
  assert.equal(
    inferAssetRoleHintForAsset('这张图仅作风格参考', '竞品Logo.png', ['竞品Logo.png']),
    'reference',
  );
  assert.equal(
    inferAssetRoleHintForAsset('style reference', 'mood-board.png', ['mood-board.png']),
    'reference',
  );
  assert.equal(
    inferAssetRoleHintForAsset(
      '把这张架构图原样放到第 2 页，再介绍三个备选方案',
      'arch-v2.png',
      ['arch-v2.png'],
    ),
    'mandatory',
  );
});

// ── Integration tests (#8 & #9): Logo binding & multi-asset pipelines ────────

test('#8: competitor reference Logo never binds outline.logoAsset/logoAssetDark and never preempts default brand Logos', async () => {
  await withFreshEnv(async () => {
    const assets = new AssetLibraryService({ idleSweepDelayMs: 0 });
    await assets.init();

    // Register global default light & dark brand Logos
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

    // Register competitor light & dark Logos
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

    // 1. startFromHub with competitor logos in BOTH attachments & assetRefs + useBrandDefaults: true
    const hubRes = await studio.startFromHub({
      prompt: '这两张竞品 Logo 仅作风格参考，帮我制作一份企业年度汇报 PPT',
      styleId: 'cobalt-white',
      useBrandDefaults: true,
      attachments: [
        {
          id: 'att-rival-light',
          kind: 'image',
          name: rivalLight.asset.name,
          assetId: rivalLight.asset.id,
          assetKind: 'logo',
          assetScope: 'global',
        },
        {
          id: 'att-rival-dark',
          kind: 'image',
          name: rivalDark.asset.name,
          assetId: rivalDark.asset.id,
          assetKind: 'logo',
          assetScope: 'global',
        },
      ],
      assetRefs: [
        {
          assetId: rivalLight.asset.id,
          name: rivalLight.asset.name,
          kind: 'logo',
          scope: 'global',
        },
        {
          assetId: rivalDark.asset.id,
          name: rivalDark.asset.name,
          kind: 'logo',
          scope: 'global',
        },
      ],
    });
    assert.ok(hubRes?.projectId);
    await (studio as unknown as { pendingHubChat?: Promise<void> | null }).pendingHubChat;

    const proj1 = studio.project!;
    assert.ok(
      proj1.outline?.logoAsset?.includes(defaultLight.asset.id.slice(4)),
      `expected default light brand logo to bind outline.logoAsset, got: ${proj1.outline?.logoAsset}`,
    );
    assert.ok(
      proj1.outline?.logoAssetDark?.includes(defaultDark.asset.id.slice(4)),
      `expected default dark brand logo to bind outline.logoAssetDark, got: ${proj1.outline?.logoAssetDark}`,
    );
    assert.equal(proj1.outline?.logoAsset?.includes(rivalLight.asset.id.slice(4)), false);
    assert.equal(proj1.outline?.logoAssetDark?.includes(rivalDark.asset.id.slice(4)), false);
    assert.ok(proj1.referenceAssetIds?.includes(rivalLight.asset.id));
    assert.ok(proj1.referenceAssetIds?.includes(rivalDark.asset.id));
    for (const rivalId of [rivalLight.asset.id, rivalDark.asset.id]) {
      const uploaded = proj1.uploadedImages?.find((u) => u.sourceAssetId === rivalId);
      assert.ok(uploaded, `expected materialized uploadedImage for ${rivalId}`);
      assert.equal(uploaded.isLogo, false, 'reference-only logo must not be flagged as brand isLogo');
    }

    const call1 = recordedCalls[0];
    assert.equal(call1.assetRefs?.length, 2);
    assert.equal(call1.assetRefs?.[0]?.roleHint, 'reference');
    assert.equal(call1.assetRefs?.[1]?.roleHint, 'reference');
    assert.ok(call1.userPrompt.includes('视觉参考'));
    assert.ok(call1.userPrompt.includes('勿作为本稿品牌 Logo'));
    assert.equal(call1.userPrompt.includes('必用素材'), false);

    // 2. startFromHub with competitor logo + "仅作风格参考" and useBrandDefaults: false -> outline stays unbound
    const hubNoDefaultsRes = await studio.startFromHub({
      prompt: '竞品 Logo 仅作风格参考，制作技术发布会 PPT',
      styleId: 'cobalt-white',
      useBrandDefaults: false,
      attachments: [
        {
          id: 'att-rival-only',
          kind: 'image',
          name: rivalLight.asset.name,
          assetId: rivalLight.asset.id,
          assetKind: 'logo',
          assetScope: 'global',
        },
      ],
    });
    assert.ok(hubNoDefaultsRes?.projectId);
    await (studio as unknown as { pendingHubChat?: Promise<void> | null }).pendingHubChat;
    const proj2 = studio.project!;
    assert.equal(proj2.outline?.logoAsset, undefined);
    assert.equal(proj2.outline?.logoAssetDark, undefined);
    assert.equal(recordedCalls[1].assetRefs?.[0]?.roleHint, 'reference');

    // 3. sendChat with competitor logo via attachments + explicit roleHint:'reference' + useBrandDefaults: true
    const chatProj = await studio.createProject('sendChat 参考Logo隔离测试', 'cobalt-white');
    await ensureDeckScaffold(chatProj.id, 'cobalt-white');
    await saveStudioProject(chatProj);
    await studio.openProject(chatProj.id);

    await studio.sendChat({
      prompt: '请制作企业介绍 PPT',
      useBrandDefaults: true,
      attachments: [
        {
          id: 'chat-att-rival',
          kind: 'image',
          name: rivalLight.asset.name,
          assetId: rivalLight.asset.id,
          assetKind: 'logo',
          assetScope: 'global',
        },
      ],
      assetRefs: [
        {
          assetId: rivalLight.asset.id,
          name: rivalLight.asset.name,
          kind: 'logo',
          scope: 'global',
          roleHint: 'reference',
        },
      ],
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

test('#8: local image attachment named like a logo respects reference roleHint and does not hijack outline.logoAsset', async () => {
  await withFreshEnv(async ({ root }) => {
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

    // 1. Local competitor-logo.png with "仅作风格参考" + useBrandDefaults: true -> must NOT hijack logoAsset
    const refHub = await studio.startFromHub({
      prompt: '这张图仅作风格参考，制作产品路线图 PPT',
      styleId: 'cobalt-white',
      useBrandDefaults: true,
      attachments: [
        {
          id: 'local-rival',
          kind: 'image',
          name: 'competitor-logo.png',
          filePath: rivalLocalPath,
        },
      ],
    });
    assert.ok(refHub?.projectId);
    await (studio as unknown as { pendingHubChat?: Promise<void> | null }).pendingHubChat;

    const projRef = studio.project!;
    assert.ok(
      projRef.outline?.logoAsset?.includes(defaultLight.asset.id.slice(4)),
      `default brand logo should bind outline.logoAsset instead of local reference logo, got: ${projRef.outline?.logoAsset}`,
    );
    const localRefImg = projRef.uploadedImages?.find((u) => u.name === 'competitor-logo.png');
    assert.ok(localRefImg);
    assert.equal(localRefImg.isLogo, false);
    assert.ok(projRef.referenceAssetRelPaths?.includes(localRefImg.assetRelPath));

    // 2. Local company-logo.png with mandatory placement -> binds outline.logoAsset normally
    const chatProj = await studio.createProject('本地品牌Logo绑定测试', 'cobalt-white');
    await ensureDeckScaffold(chatProj.id, 'cobalt-white');
    await saveStudioProject(chatProj);
    await studio.openProject(chatProj.id);

    await studio.sendChat({
      prompt: '把这张公司 Logo 放到封面左上角',
      attachments: [
        {
          id: 'local-brand',
          kind: 'image',
          name: 'company-logo.png',
          filePath: brandLocalPath,
        },
      ],
    });
    const localBrandImg = studio.project?.uploadedImages?.find((u) => u.name === 'company-logo.png');
    assert.ok(localBrandImg);
    assert.equal(localBrandImg.isLogo, true);
    assert.equal(studio.project?.outline?.logoAsset, localBrandImg.assetRelPath);
    assert.equal(recordedCalls[1].userPrompt.includes('仅作视觉参考'), false);

    assets.shutdown();
  });
});

test('#8: mandatory brand Logos (neutral prompt or explicit cover placement) bind outline.logoAsset and outline.logoAssetDark', async () => {
  await withFreshEnv(async () => {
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

    // 1. startFromHub with explicit cover placement -> binds both light and dark logos
    const hubRes = await studio.startFromHub({
      prompt: '请把公司 Logo 放到封面左上角，制作年度战略汇报 PPT',
      styleId: 'cobalt-white',
      attachments: [
        {
          id: 'att-light',
          kind: 'image',
          name: brandLight.asset.name,
          assetId: brandLight.asset.id,
          assetKind: 'logo',
          assetScope: 'global',
        },
        {
          id: 'att-dark',
          kind: 'image',
          name: brandDark.asset.name,
          assetId: brandDark.asset.id,
          assetKind: 'logo',
          assetScope: 'global',
        },
      ],
    });
    assert.ok(hubRes?.projectId);
    await (studio as unknown as { pendingHubChat?: Promise<void> | null }).pendingHubChat;

    const proj1 = studio.project!;
    assert.ok(proj1.outline?.logoAsset?.includes(brandLight.asset.id.slice(4)));
    assert.ok(proj1.outline?.logoAssetDark?.includes(brandDark.asset.id.slice(4)));
    assert.equal(proj1.referenceAssetIds?.length ?? 0, 0);
    assert.equal(
      proj1.uploadedImages?.find((u) => u.sourceAssetId === brandLight.asset.id)?.isLogo,
      true,
    );
    assert.equal(
      proj1.uploadedImages?.find((u) => u.sourceAssetId === brandDark.asset.id)?.isLogo,
      true,
    );
    assert.equal(recordedCalls[0].assetRefs?.[0]?.roleHint, 'mandatory');
    assert.equal(recordedCalls[0].assetRefs?.[1]?.roleHint, 'mandatory');
    assert.ok(recordedCalls[0].userPrompt.includes('必用素材'));

    // 2. sendChat with assetRefs-only (no attachments) + neutral prompt -> binds both light and dark logos
    const chatProj = await studio.createProject('sendChat 必用品牌Logo测试', 'cobalt-white');
    await ensureDeckScaffold(chatProj.id, 'cobalt-white');
    await saveStudioProject(chatProj);
    await studio.openProject(chatProj.id);

    await studio.sendChat({
      prompt: '请帮我设计一套产品发布会 PPT 大纲',
      assetRefs: [
        {
          assetId: brandLight.asset.id,
          name: brandLight.asset.name,
          kind: 'logo',
          scope: 'global',
        },
        {
          assetId: brandDark.asset.id,
          name: brandDark.asset.name,
          kind: 'logo',
          scope: 'global',
        },
      ],
    });
    assert.ok(studio.project?.outline?.logoAsset?.includes(brandLight.asset.id.slice(4)));
    assert.ok(studio.project?.outline?.logoAssetDark?.includes(brandDark.asset.id.slice(4)));
    assert.equal(recordedCalls[1].assetRefs?.[0]?.roleHint, 'mandatory');
    assert.equal(recordedCalls[1].assetRefs?.[1]?.roleHint, 'mandatory');

    assets.shutdown();
  });
});

test('#8 + #9: mixed multi-asset turn separates mandatory vs reference roles end-to-end (including rival Logo ordered before brand Logo)', async () => {
  await withFreshEnv(async () => {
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

    // 1. Mixed product diagram (mandatory) + competitor style (reference) in startFromHub
    const mixedAttachments: StudioHubAttachment[] = [
      {
        id: 'att-arch',
        kind: 'image',
        name: archDiagram.asset.name,
        assetId: archDiagram.asset.id,
        assetKind: archDiagram.asset.kind,
        assetScope: archDiagram.asset.scope,
      },
      {
        id: 'att-rival-style',
        kind: 'image',
        name: rivalStyle.asset.name,
        assetId: rivalStyle.asset.id,
        assetKind: rivalStyle.asset.kind,
        assetScope: rivalStyle.asset.scope,
      },
    ];
    const mixedRefs: StudioAssetRef[] = [
      {
        assetId: archDiagram.asset.id,
        name: archDiagram.asset.name,
        kind: archDiagram.asset.kind,
        scope: archDiagram.asset.scope,
      },
      {
        assetId: rivalStyle.asset.id,
        name: rivalStyle.asset.name,
        kind: rivalStyle.asset.kind,
        scope: rivalStyle.asset.scope,
      },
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
    const archCallRef = mixedCall.assetRefs?.find((r) => r.assetId === archDiagram.asset.id);
    const rivalCallRef = mixedCall.assetRefs?.find((r) => r.assetId === rivalStyle.asset.id);
    assert.equal(archCallRef?.roleHint, 'mandatory');
    assert.equal(rivalCallRef?.roleHint, 'reference');
    assert.ok(mixedCall.userPrompt.includes(`必用素材「${archDiagram.asset.name}」`));
    assert.ok(mixedCall.userPrompt.includes(`视觉参考「${rivalStyle.asset.name}」`));

    // 2. Rival Logo listed FIRST before mandatory Brand Logo in the SAME sendChat turn -> Brand Logo wins outline.logoAsset
    const logoMixProj = await studio.createProject('双Logo同轮区分测试', 'cobalt-white');
    await ensureDeckScaffold(logoMixProj.id, 'cobalt-white');
    await saveStudioProject(logoMixProj);
    await studio.openProject(logoMixProj.id);

    await studio.sendChat({
      prompt: '@竞品Logo 仅作风格参考，把 @品牌Logo 放到封面左上角',
      attachments: [
        {
          id: 'att-rival-logo-first',
          kind: 'image',
          name: rivalLogo.asset.name,
          assetId: rivalLogo.asset.id,
          assetKind: 'logo',
          assetScope: 'global',
        },
        {
          id: 'att-brand-logo-second',
          kind: 'image',
          name: brandLogo.asset.name,
          assetId: brandLogo.asset.id,
          assetKind: 'logo',
          assetScope: 'global',
        },
      ],
      assetRefs: [
        {
          assetId: rivalLogo.asset.id,
          name: rivalLogo.asset.name,
          kind: 'logo',
          scope: 'global',
        },
        {
          assetId: brandLogo.asset.id,
          name: brandLogo.asset.name,
          kind: 'logo',
          scope: 'global',
        },
      ],
    });
    assert.ok(
      studio.project?.outline?.logoAsset?.includes(brandLogo.asset.id.slice(4)),
      `expected mandatory brand logo to bind outline.logoAsset, got: ${studio.project?.outline?.logoAsset}`,
    );
    assert.equal(studio.project?.outline?.logoAsset?.includes(rivalLogo.asset.id.slice(4)), false);
    assert.equal(
      studio.project?.uploadedImages?.find((u) => u.sourceAssetId === rivalLogo.asset.id)?.isLogo,
      false,
    );
    assert.equal(
      studio.project?.uploadedImages?.find((u) => u.sourceAssetId === brandLogo.asset.id)?.isLogo,
      true,
    );
    assert.equal(studio.project?.referenceAssetIds?.includes(rivalLogo.asset.id), true);
    assert.equal(studio.project?.referenceAssetIds?.includes(brandLogo.asset.id) ?? false, false);
    const logoMixCall = recordedCalls[1];
    assert.equal(
      logoMixCall.assetRefs?.find((r) => r.assetId === rivalLogo.asset.id)?.roleHint,
      'reference',
    );
    assert.equal(
      logoMixCall.assetRefs?.find((r) => r.assetId === brandLogo.asset.id)?.roleHint,
      'mandatory',
    );
    assert.ok(logoMixCall.userPrompt.includes(`视觉参考「${rivalLogo.asset.name}」`));
    assert.ok(logoMixCall.userPrompt.includes('仅作视觉参考，勿作为本稿品牌 Logo 使用'));
    assert.ok(logoMixCall.userPrompt.includes(`必用素材（品牌 Logo）「${brandLogo.asset.name}」`));

    // 3. Business copy containing bare "备选方案" keeps architecture diagram mandatory end-to-end
    const altProj = await studio.createProject('备选方案防误判测试', 'cobalt-white');
    await ensureDeckScaffold(altProj.id, 'cobalt-white');
    await saveStudioProject(altProj);
    await studio.openProject(altProj.id);

    await studio.sendChat({
      prompt: '把这张架构图原样放到第 2 页，再介绍三个备选方案',
      assetRefs: [
        {
          assetId: archDiagram.asset.id,
          name: archDiagram.asset.name,
          kind: archDiagram.asset.kind,
          scope: archDiagram.asset.scope,
        },
      ],
    });
    assert.equal(studio.project?.referenceAssetIds?.length ?? 0, 0);
    assert.equal(recordedCalls[2].assetRefs?.[0]?.roleHint, 'mandatory');
    assert.ok(recordedCalls[2].userPrompt.includes(`必用素材「${archDiagram.asset.name}」`));

    assets.shutdown();
  });
});
