import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import test, { after, before } from 'node:test';
import { isAllowedStudioAcpTool } from './agy-cli';
import { isReadOnlyStudioTool } from './codex-cli';
import {
  buildInitialUserContextParts,
  compactAgentMessagesIfNeeded,
  createMcpCliAgentDriver,
  estimateToolImageWireChars,
  getActiveStudioAgentTools,
  invalidateStudioAgentSession,
  runStudioAgent,
  type StudioAgentHost,
} from './studio-agent';
import { StudioService } from './studio-service';
import { buildSlidePromptParts } from './studio-ai';
import {
  formatCachedMediaVisionContext,
  inspectUploadedMediaBatch,
  listUninspectedUploadedMedia,
  planVideoKeyframeTimestamps,
  readImageDimensionsFromBuffer,
  resolveSafeDeckAssetPath,
  sanitizeCandidateRegions,
} from './studio-media-inspect';
import { studioDeckDir } from './studio-store';
import type { DeckCheckReport, StudioOutline, StudioProject } from './types';

let studioRoot = '';

before(() => {
  studioRoot = mkdtempSync(path.join(tmpdir(), 'auro-media-inspect-'));
  process.env.STUDIO_TEST_ROOT = studioRoot;
});

after(() => {
  delete process.env.STUDIO_TEST_ROOT;
  if (studioRoot) {
    rmSync(studioRoot, { recursive: true, force: true });
  }
});

/** Synthesizes a minimal valid PNG header + IEND chunk with arbitrary dimensions. */
function makeMinimalPng(width: number, height: number, salt = 0): Buffer {
  const buf = Buffer.alloc(37);
  // PNG signature
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  // IHDR chunk length (13) + "IHDR"
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8; // bit depth
  buf[25] = 6; // RGBA
  buf[29] = salt & 0xff;
  buf.write('IEND', 33, 'ascii');
  return buf;
}

/** Synthesizes a minimal valid JPEG SOI + SOF0 segment with arbitrary dimensions. */
function makeMinimalJpeg(width: number, height: number): Buffer {
  const buf = Buffer.alloc(20);
  buf[0] = 0xff;
  buf[1] = 0xd8; // SOI
  buf[2] = 0xff;
  buf[3] = 0xc0; // SOF0
  buf.writeUInt16BE(11, 4); // length
  buf[6] = 8; // precision
  buf.writeUInt16BE(height, 7);
  buf.writeUInt16BE(width, 9);
  buf[18] = 0xff;
  buf[19] = 0xd9; // EOI
  return buf;
}

function makeProjectWithAssets(id: string): { project: StudioProject; deckDir: string } {
  const deckDir = studioDeckDir(id);
  const assetsDir = path.join(deckDir, 'assets');
  mkdirSync(assetsDir, { recursive: true });

  const png1 = makeMinimalPng(1920, 1080, 1);
  const png2 = makeMinimalPng(1440, 900, 2);
  const logoPng = makeMinimalPng(256, 256, 3);
  const posterJpg = makeMinimalJpeg(1280, 720);

  writeFileSync(path.join(assetsDir, 'user-step1.png'), png1);
  writeFileSync(path.join(assetsDir, 'user-step2.png'), png2);
  writeFileSync(path.join(assetsDir, 'logo.png'), logoPng);
  writeFileSync(path.join(assetsDir, 'video-demo.mp4'), Buffer.from('fake-mp4-bytes'));
  writeFileSync(path.join(assetsDir, 'video-demo-poster.jpg'), posterJpg);

  const project: StudioProject = {
    id,
    title: 'Auro 操作手册项目',
    phase: 'intake',
    createdAt: '2026-12-26T12:00:00.000Z',
    updatedAt: '2026-12-26T12:00:00.000Z',
    deckVersion: 1,
    brief: {
      background: '新员工培训手册',
      notes: '',
      files: [{ name: 'readme.md', chars: 40, text: 'Auro 快速配置与放映流程说明。' }],
    },
    uploadedImages: [
      {
        id: 'img-1',
        name: 'IMG_01.png',
        assetRelPath: 'assets/user-step1.png',
        sha256: createHash('sha256').update(png1).digest('hex'),
      },
      {
        id: 'img-2',
        name: 'IMG_02.png',
        assetRelPath: 'assets/user-step2.png',
        sha256: createHash('sha256').update(png2).digest('hex'),
      },
      {
        id: 'img-logo',
        name: 'auro-logo.png',
        assetRelPath: 'assets/logo.png',
        isLogo: true,
      },
    ],
    uploadedVideos: [
      {
        id: 'vid-1',
        name: 'demo-flow.mp4',
        assetRelPath: 'assets/video-demo.mp4',
        posterRelPath: 'assets/video-demo-poster.jpg',
        durationSec: 16,
        sizeBytes: 14,
        sha256: 'vidhash1234567890',
      },
    ],
    slides: [],
    messages: [],
    revisions: {},
  };

  return { project, deckDir };
}

function makeMockHost(project: StudioProject): StudioAgentHost {
  const report: DeckCheckReport = {
    checkedAt: '2026-12-26T12:00:00.000Z',
    total: 0,
    ok: true,
    problems: [],
    residue: [],
    warnings: [],
  };
  return {
    project,
    saveProject: async () => {},
    writeDeckAndSyncCanvas: async () => {},
    pushRevision: () => {},
    focusSlide: () => {},
    setProgress: () => {},
    emitStateChanged: async () => {},
    inspectDeck: async () => ({ report, slotSizes: {} }),
    captureSlideScreenshot: async () => ({
      slideIndex: 0,
      slideLabel: '01',
      width: 1280,
      height: 720,
      mimeType: 'image/jpeg',
      base64Jpeg: '',
    }),
    generateSlotImages: async () => ({ generated: 0, skippedUser: 0 }),
    generateSingleSlideFromSpec: async () => ({ sectionHtml: '<section></section>' }),
  };
}

test('PR3: pure Buffer image dimensions, candidate region clamping, keyframe planning, and path confinement work cleanly', async () => {
  const pngDims = readImageDimensionsFromBuffer(makeMinimalPng(1920, 1080));
  assert.deepEqual(pngDims, { width: 1920, height: 1080, mimeType: 'image/png' });

  const jpgDims = readImageDimensionsFromBuffer(makeMinimalJpeg(1280, 720));
  assert.deepEqual(jpgDims, { width: 1280, height: 720, mimeType: 'image/jpeg' });

  const clamped = sanitizeCandidateRegions([
    { label: '设置按钮', x: 0.92, y: 0.03, w: 0.15, h: 0.06 },
    { label: '非法负框', x: -0.5, y: 0.2, w: 0.1, h: 0.1 },
    { label: '极小噪点', x: 0.1, y: 0.1, w: 0.001, h: 0.05 },
  ]);
  assert.equal(clamped.length, 1);
  assert.equal(clamped[0].label, '设置按钮');
  assert.deepEqual(clamped[0].box, [0.92, 0.03, 0.08, 0.06]);

  assert.equal(planVideoKeyframeTimestamps(2).length, 1);
  assert.equal(planVideoKeyframeTimestamps(8).length, 3);
  assert.equal(planVideoKeyframeTimestamps(20).length, 4);

  const { deckDir } = makeProjectWithAssets('proj-path-guard');
  const validPath = await resolveSafeDeckAssetPath(deckDir, 'assets/user-step1.png');
  assert.ok(validPath && validPath.endsWith('user-step1.png'));
  assert.equal(await resolveSafeDeckAssetPath(deckDir, '../project.json'), null);
  assert.equal(await resolveSafeDeckAssetPath(deckDir, 'assets/../project.json'), null);

  // Symlink escaping deckDir must be rejected
  const outsideFile = path.join(studioRoot, 'outside-secret.png');
  writeFileSync(outsideFile, makeMinimalPng(100, 100));
  const escapeLink = path.join(deckDir, 'assets', 'escape.png');
  symlinkSync(outsideFile, escapeLink);
  assert.equal(await resolveSafeDeckAssetPath(deckDir, 'assets/escape.png'), null);
});

test('PR3: inspectUploadedMediaBatch extracts UI controls, caches by contentHash (0 repeat LLM calls), and extracts video keyframes + poster fallback', async () => {
  const { project } = makeProjectWithAssets('proj-cache-video');

  // Logo is excluded from uninspected queue
  const pendingBefore = listUninspectedUploadedMedia(project);
  assert.deepEqual(
    pendingBefore.map((p) => p.assetRelPath),
    ['assets/user-step1.png', 'assets/user-step2.png', 'assets/video-demo.mp4'],
  );

  let analyzerCalls = 0;
  let extractedTimestamps: number[] = [];

  const firstRun = await inspectUploadedMediaBatch({
    project,
    assets: [], // omitted -> automatically inspects all 3 uninspected non-logo assets
    engine: 'builtin',
    visionAnalyzer: async (input) => {
      analyzerCalls += 1;
      if (input.kind === 'video') {
        assert.equal(input.frames.length, 4, '16s video should receive 4 extracted keyframes');
        return {
          screenTitle: '创作坊生成与放映演示流程',
          visibleControls: ['新建 PPT', '确认大纲并生成幻灯片', '同步到备战台'],
          suggestedStepHint: '从输入主题到生成大纲并同步备战台的端到端录屏',
          usage: { inputTokens: 400, outputTokens: 80, totalTokens: 480 },
        };
      }
      return {
        screenTitle: input.name === 'IMG_01.png' ? '模型服务设置弹窗' : '快捷键配置页',
        visibleControls: input.name === 'IMG_01.png' ? ['模型服务', 'API Key', '测试连接'] : ['快捷键', '恢复默认'],
        suggestedStepHint: input.name === 'IMG_01.png' ? '步骤 1：配置并测试密钥' : '步骤 2：自定义隐身浮窗热键',
        candidateRegions: [{ label: '测试连接', box: [0.78, 0.64, 0.14, 0.06] }],
        usage: { inputTokens: 200, outputTokens: 50, totalTokens: 250 },
      };
    },
    videoKeyframeExtractor: async ({ timestampsSec }) => {
      extractedTimestamps = timestampsSec;
      const frameBuf = makeMinimalJpeg(1280, 720);
      return timestampsSec.map((ts, i) => ({
        mimeType: 'image/jpeg',
        base64: frameBuf.toString('base64'),
        width: 1280,
        height: 720,
        timestampSec: ts,
        label: `帧 ${i + 1}`,
      }));
    },
  });

  assert.equal(firstRun.ok, true);
  assert.equal(firstRun.mutatedProject, true);
  assert.equal(analyzerCalls, 3);
  assert.equal(extractedTimestamps.length, 4);
  assert.equal(firstRun.usage?.totalTokens, 980);
  assert.equal(project.uploadedImages![0].width, 1920);
  assert.equal(project.uploadedImages![0].height, 1080);
  assert.deepEqual(project.uploadedImages![0].visionSummary?.visibleControls, ['模型服务', 'API Key', '测试连接']);
  assert.equal(listUninspectedUploadedMedia(project).length, 0);

  // Second run on the same assets hits persistent cache -> 0 analyzer calls & 0 inline image bloat!
  const cachedRun = await inspectUploadedMediaBatch({
    project,
    assets: ['assets/user-step1.png', 'assets/video-demo.mp4'],
    engine: 'builtin',
    visionAnalyzer: async () => {
      analyzerCalls += 1;
      throw new Error('should not invoke visionAnalyzer on cache hit');
    },
  });
  assert.equal(cachedRun.ok, true);
  assert.equal(cachedRun.mutatedProject, false);
  assert.equal(analyzerCalls, 3);
  assert.ok(cachedRun.items.every((it) => it.cached === true));
  assert.equal(cachedRun.inlineImages.length, 0, 'cache hit omits redundant base64 unless includeRawImages=true');

  // Video poster fallback when ffmpeg is unavailable
  const { project: noFfmpegProj } = makeProjectWithAssets('proj-poster-fallback');
  const posterRun = await inspectUploadedMediaBatch({
    project: noFfmpegProj,
    assets: ['assets/video-demo.mp4'],
    engine: 'codex-cli',
    hasBuiltinApiKey: false,
    ffmpegBin: null,
  });
  assert.equal(posterRun.ok, true);
  assert.equal(posterRun.items[0].frameSource, 'poster-fallback');
  assert.equal(posterRun.items[0].delivery, 'inline-image');
  assert.equal(posterRun.inlineImages.length, 1);
});

test('CLI media inspection keeps screenshots and video frames on the selected driver with built-in vision enabled', async () => {
  for (const engine of ['claude-cli', 'codex-cli', 'antigravity-cli'] as const) {
    const { project } = makeProjectWithAssets('proj-media-' + engine);
    let calls = 0;
    const result = await inspectUploadedMediaBatch({
      project,
      engine,
      assets: ['assets/user-step1.png', 'assets/video-demo.mp4'],
      visionEnabled: true,
      hasBuiltinApiKey: true,
      ffmpegBin: null,
      visionAnalyzer: async () => {
        calls++;
        throw new Error('unexpected built-in vision request');
      },
    });
    assert.equal(calls, 0, engine);
    assert.deepEqual(result.items.map(item => item.delivery), ['inline-image', 'inline-image']);
    assert.deepEqual(result.inlineImages.map(frame => frame.mimeType), ['image/png', 'image/jpeg']);
    assert.equal(result.usage, undefined);
    assert.equal(project.uploadedImages![0].visionSummary, undefined);
    assert.equal(project.uploadedVideos![0].visionSummary, undefined);
  }
});

test('PR3: text-only model degrades deterministically with visionUnavailable anti-hallucination guardrail', async () => {
  const { project } = makeProjectWithAssets('proj-no-vision');
  const res = await inspectUploadedMediaBatch({
    project,
    assets: ['IMG_01.png'], // also verifies forgiving display-name lookup
    engine: 'builtin',
    visionEnabled: false,
    hasBuiltinApiKey: true,
  });
  assert.equal(res.ok, true);
  assert.equal(res.visionUnavailable, true);
  assert.match(res.guidance || '', /ask_user/);
  assert.match(res.guidance || '', /严禁凭空猜测/);
});

test('PR3: StudioAgent registers inspect_uploaded_media across all 4 engines, preserves staticPrefix KV-cache, and runs pre-outline vision flow', async () => {
  const { project } = makeProjectWithAssets('proj-agent-e2e');
  const host = makeMockHost(project);
  const ac = new AbortController();

  // 1. Registered as read-only MCP tool & ACP allowed tool
  assert.equal(isReadOnlyStudioTool('inspect_uploaded_media'), true);
  const activeTools = getActiveStudioAgentTools(project);
  const toolNames = new Set(activeTools.map((t) => t.name));
  assert.equal(toolNames.has('inspect_uploaded_media'), true);
  assert.equal(
    isAllowedStudioAcpTool({ name: 'mcp_studio_inspect_uploaded_media', kind: 'read' }, toolNames),
    true,
  );

  // 2. Before inspection: staticPrefix has asset manifest, dynamicSuffix prompts pre-outline inspect_uploaded_media
  const beforeCtx = buildInitialUserContextParts({
    host,
    mode: 'chat',
    userPrompt: '按上传的截图做一份操作手册',
    signal: ac.signal,
    onTurnUpdate: () => {},
  });
  assert.match(beforeCtx.dynamicSuffix, /大纲前多模态看图铁律/);
  assert.match(beforeCtx.dynamicSuffix, /inspect_uploaded_media/);

  // 3. End-to-end Agent turn: inspect_uploaded_media -> write_outline
  let turnIdx = 0;
  await runStudioAgent({
    engine: 'builtin',
    host: {
      ...host,
      inspectUploadedMedia: async ({ assets, engine }) =>
        inspectUploadedMediaBatch({
          project,
          assets,
          engine,
          ffmpegBin: null,
          visionAnalyzer: async (input) => ({
            screenTitle: `识别界面:${input.name}`,
            visibleControls: ['模型服务', '保存配置'],
            suggestedStepHint: '点击保存生效',
            candidateRegions: [{ label: '保存配置', box: [0.8, 0.85, 0.12, 0.06] }],
          }),
        }),
    },
    mode: 'chat',
    userPrompt: '按上传的截图做一份操作手册',
    signal: ac.signal,
    onTurnUpdate: () => {},
    turnRunner: async (_sys, messages) => {
      turnIdx += 1;
      if (turnIdx === 1) {
        return {
          text: '',
          thinking: '',
          toolCalls: [{ id: 'c-inspect', name: 'inspect_uploaded_media', args: {} }],
        };
      }
      if (turnIdx === 2) {
        // Verify tool result delivered inline images and structured items
        const lastMsg = messages[messages.length - 1];
        assert.equal(lastMsg.role, 'tool');
        if (lastMsg.role === 'tool') {
          assert.equal(lastMsg.results[0].name, 'inspect_uploaded_media');
          assert.ok(lastMsg.results[0].image?.data);
          assert.ok((lastMsg.results[0].extraImages?.length ?? 0) >= 1);
        }
        assert.ok(estimateToolImageWireChars(messages) > 0);
        const compacted = compactAgentMessagesIfNeeded(
          [
            ...messages,
            { role: 'assistant', text: '准备写大纲', toolCalls: [] },
            { role: 'user', text: '继续' },
          ],
          { keepRecentMessages: 2, force: true },
        );
        assert.ok(compacted.compactedCount >= 1);

        return {
          text: '',
          thinking: '',
          toolCalls: [
            {
              id: 'c-outline',
              name: 'write_outline',
              args: {
                projectName: 'Auro 配置操作手册',
                brandName: 'Auro',
                playbookId: 'user-manual',
                styleId: 'cobalt-white',
                slides: [
                  {
                    chapter: '封面',
                    title: 'Auro 配置操作手册',
                    layoutId: 'cover',
                    pointsMarkdown: '- 快速上手指南',
                  },
                  {
                    chapter: '系统配置',
                    title: '步骤 1：进入模型服务并保存配置',
                    layoutId: 'auto',
                    archetype: 'ui-walkthrough',
                    chromeMode: 'compact',
                    pointsMarkdown: '1. 点击【模型服务】页签\n2. 填写密钥后点击【保存配置】',
                    visualBrief: '引用 assets/user-step1.png 左侧大图展示',
                  },
                ],
              },
            },
          ],
        };
      }
      return {
        text: '已读取全部截图真实控件并生成操作手册大纲。',
        thinking: '',
        toolCalls: [],
      };
    },
  });

  // 4. After visionSummary is populated: outer staticPrefix remains 100% byte-identical!
  const afterCtx = buildInitialUserContextParts({
    host,
    mode: 'chat',
    userPrompt: '修改第 2 页标题',
    signal: ac.signal,
    onTurnUpdate: () => {},
  });
  assert.equal(
    beforeCtx.staticPrefix,
    afterCtx.staticPrefix,
    'populating visionSummary must NEVER bust the 36k brief staticPrefix cache',
  );
  assert.doesNotMatch(afterCtx.dynamicSuffix, /大纲前多模态看图铁律/, 'all non-logo media are now inspected');
  assert.match(afterCtx.dynamicSuffix, /真实可见控件：【模型服务】、【保存配置】/);

  // 5. Stage 2 batch slide generation embeds cached visionSummary inside deck-wide staticPrefix across all slides
  const mediaVisionBlock = formatCachedMediaVisionContext(project);
  const outline = project.outline as StudioOutline;
  const sp1 = buildSlidePromptParts({
    outline,
    slideIndex: 0,
    slideSpec: outline.slides[0],
    brief: project.brief,
    mediaVisionBlock,
  });
  const sp2 = buildSlidePromptParts({
    outline,
    slideIndex: 1,
    slideSpec: outline.slides[1],
    brief: project.brief,
    mediaVisionBlock,
  });
  assert.equal(sp1.staticPrefix, sp2.staticPrefix);
  assert.match(sp1.staticPrefix, /【模型服务】、【保存配置】/);
});

test('manual generation inspects a late screenshot once and passes the observed regions to both walkthrough pages', async () => {
  const { project } = makeProjectWithAssets('proj-manual-late');
  const host = makeMockHost(project);
  project.phase = 'outline';
  project.outline = {
    projectName: '操作手册', brandName: 'Auro', playbookId: 'user-manual', styleId: 'cobalt-white',
    audience: '新用户', coreBase: '', positioning: '', boundaries: [], talkSec: 90, qaSec: 0,
    slides: ['保存配置', '检查结果'].map((title, index) => ({
      id: 'screen-' + index, chapter: '操作', title, layoutId: 'auto', archetype: 'ui-walkthrough',
      pointsMarkdown: '1. 点击【保存配置】', visualBrief: '截图 assets/user-step2.png', speakerIntent: '',
      conclusion: '', budgetSec: 45,
    })),
  };
  const inspected: string[] = [];
  host.inspectUploadedMedia = async request => inspectUploadedMediaBatch({
    project, ...request, ffmpegBin: null,
    visionAnalyzer: async input => {
      inspected.push(input.assetRelPath);
      return { screenTitle: '设置', visibleControls: ['保存配置'], suggestedStepHint: '点击保存',
        candidateRegions: [{ label: '保存配置', box: [0.7, 0.8, 0.06, 0.03] }] };
    },
  });
  const { generateShowcaseSlideFromRoute } = await import('./studio-showcase/route');
  host.generateSingleSlideFromSpec = async args => {
    const route = args.showcaseRoute;
    assert.ok(route?.kind === 'walkthrough');
    return generateShowcaseSlideFromRoute({ ...args, route, askJson: async () => ({
      steps: [{ action: '点击【保存配置】' }], markers: [], chrome: 'clean',
    }) });
  };
  let turn = 0;
  await runStudioAgent({
    engine: 'builtin', host, mode: 'chat', userPrompt: '确认大纲，生成全部页面', batchWarmupStaggerMs: 0,
    signal: new AbortController().signal, onTurnUpdate: () => {},
    turnRunner: async () => (++turn === 1
      ? { text: '', thinking: '', toolCalls: [{ id: 'generate', name: 'generate_slides_batch', args: {} }] }
      : { text: '完成', thinking: '', toolCalls: [] }),
  });
  assert.deepEqual(inspected, ['assets/user-step2.png']);
  assert.equal(project.slides.length, 2);
  for (const slide of project.slides) {
    assert.equal(slide.status, 'done', slide.error);
    assert.match(slide.sectionHtml, /data-showcase-crop/);
    assert.match(slide.sectionHtml, /局部放大/);
    assert.match(slide.sectionHtml, /marker-1/);
  }
});

test('manual outline accepts original-image regions only for directly viewed screenshots', async () => {
  const { project } = makeProjectWithAssets('proj-manual-direct');
  const host = makeMockHost(project);
  host.inspectUploadedMedia = request => inspectUploadedMediaBatch({
    ...request, project, engine: 'antigravity-cli', ffmpegBin: null,
  });
  const pages = ['assets/user-step1.png', 'assets/user-step2.png'].map(asset => ({
    chapter: '配置', title: '打开菜单', layoutId: 'auto', archetype: 'ui-walkthrough',
    pointsMarkdown: '1. 点击【设置】', visualBrief: asset,
    screenshot: { asset, regions: [{ label: '设置', box: [0.5, 0.5, 0.03, 0.04] }] },
  }));
  let turn = 0;
  await runStudioAgent({
    engine: 'builtin', host, mode: 'chat', userPrompt: '按截图制作操作手册',
    signal: new AbortController().signal, onTurnUpdate: () => {},
    turnRunner: async () => {
      turn++;
      if (turn === 1) return { text: '', thinking: '', toolCalls: [{
        id: 'inspect', name: 'inspect_uploaded_media', args: { assets: ['assets/user-step1.png'] },
      }] };
      if (turn === 2) return { text: '', thinking: '', toolCalls: [{
        id: 'write', name: 'write_outline', args: { projectName: '操作手册', brandName: 'Auro',
          playbookId: 'user-manual', styleId: 'cobalt-white', slides: pages },
      }] };
      return { text: '大纲已写入', thinking: '', toolCalls: [] };
    },
  });
  assert.deepEqual(project.outline?.slides[0].screenshot, pages[0].screenshot);
  assert.equal(project.outline?.slides[1].screenshot, undefined);
});

async function callMcpTool(
  mcpUrl: string,
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const res = await fetch(mcpUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const payload = (await res.json()) as { result?: { content?: Array<{ type: string; text?: string }> } };
  const textBlock = payload.result?.content?.find((c) => c.type === 'text');
  return textBlock?.text ? (JSON.parse(textBlock.text) as Record<string, unknown>) : {};
}

test('CLI session preserves seenScreenshots across resumed turns, warns on rejected screenshot, and clears on upstream-400 reset', async () => {
  const { project } = makeProjectWithAssets('proj-cli-seen-persist');
  const host = makeMockHost(project);
  host.inspectUploadedMedia = (request) =>
    inspectUploadedMediaBatch({ ...request, project, engine: 'antigravity-cli', ffmpegBin: null });

  const region1 = { label: '设置', box: [0.5, 0.5, 0.04, 0.04] as [number, number, number, number] };
  const region2 = { label: '保存', box: [0.7, 0.8, 0.06, 0.04] as [number, number, number, number] };
  let writeOut: Record<string, unknown> | undefined;
  let patchOut: Record<string, unknown> | undefined;
  let round = 0;

  const driver = createMcpCliAgentDriver({
    id: 'antigravity-cli',
    cliLabel: 'Mock CLI',
    progressPrefix: 'Mock',
    sessionTtlMs: 60_000,
    getModel: () => 'mock-model',
    execTurn: async ({ mcpUrl, resumeSessionId }) => {
      round += 1;
      if (round === 1) {
        assert.equal(resumeSessionId, undefined);
        await callMcpTool(mcpUrl, 'inspect_uploaded_media', { assets: ['assets/user-step1.png'] });
        await callMcpTool(mcpUrl, 'ask_user', { question: '确认受众？', options: ['新员工'] });
        return { sessionId: 'cli-sess-seen-1' };
      }
      if (round === 2) {
        assert.equal(resumeSessionId, 'cli-sess-seen-1', 'turn 2 should resume CLI session');
        writeOut = await callMcpTool(mcpUrl, 'write_outline', {
          projectName: '操作手册',
          brandName: 'Auro',
          playbookId: 'user-manual',
          styleId: 'cobalt-white',
          slides: [
            {
              chapter: '配置',
              title: '步骤1',
              layoutId: 'auto',
              archetype: 'ui-walkthrough',
              pointsMarkdown: '1. 点击【设置】',
              visualBrief: 'assets/user-step1.png',
              screenshot: { asset: 'assets/user-step1.png', regions: [region1] },
            },
            {
              chapter: '配置',
              title: '步骤2',
              layoutId: 'auto',
              archetype: 'ui-walkthrough',
              pointsMarkdown: '1. 点击【保存】',
              visualBrief: 'assets/user-step2.png',
              screenshot: { asset: 'assets/user-step2.png', regions: [region2] },
            },
          ],
        });
        return { sessionId: 'cli-sess-seen-1' };
      }
      assert.equal(resumeSessionId, 'cli-sess-seen-1', 'turn 3 should still resume CLI session');
      patchOut = await callMcpTool(mcpUrl, 'patch_outline', {
        ops: [
          {
            op: 'update',
            slideNumber: 2,
            slide: {
              visualBrief: 'assets/user-step1.png',
              screenshot: { asset: 'assets/user-step1.png', regions: [region1] },
            },
          },
        ],
      });
      return { sessionId: 'cli-sess-seen-1' };
    },
  });

  try {
    await driver.run({
      host,
      mode: 'chat',
      userPrompt: '先看截图并确认受众',
      signal: new AbortController().signal,
      onTurnUpdate: () => {},
    });
    await driver.run({
      host,
      mode: 'chat',
      userPrompt: '受众是新员工，写大纲',
      signal: new AbortController().signal,
      onTurnUpdate: () => {},
    });
    assert.deepEqual(project.outline?.slides[0].screenshot, {
      asset: 'assets/user-step1.png',
      regions: [region1],
    });
    assert.equal(project.outline?.slides[1].screenshot, undefined);
    assert.ok(Array.isArray(writeOut?.screenshotWarnings));
    assert.match(String((writeOut?.screenshotWarnings as string[])[0] ?? ''), /P02.*user-step2\.png/);

    await driver.run({
      host,
      mode: 'chat',
      userPrompt: '把第2页也改成使用 step1 截图',
      signal: new AbortController().signal,
      onTurnUpdate: () => {},
    });
    assert.deepEqual(project.outline?.slides[1].screenshot, {
      asset: 'assets/user-step1.png',
      regions: [region1],
    });
    assert.equal(patchOut?.screenshotWarnings, undefined);
  } finally {
    invalidateStudioAgentSession(project.id);
  }

  // Upstream-400 fresh-session retry must clear tracker.seenScreenshots so unviewed assets are rejected
  const { project: retryProject } = makeProjectWithAssets('proj-cli-400-reset');
  const retryHost = makeMockHost(retryProject);
  retryHost.inspectUploadedMedia = (request) =>
    inspectUploadedMediaBatch({ ...request, project: retryProject, engine: 'antigravity-cli', ffmpegBin: null });

  let retryWriteOut: Record<string, unknown> | undefined;
  let retryRound = 0;
  const retryDriver = createMcpCliAgentDriver({
    id: 'antigravity-cli',
    cliLabel: 'Mock CLI',
    progressPrefix: 'Mock',
    sessionTtlMs: 60_000,
    getModel: () => 'mock-model',
    execTurn: async ({ mcpUrl, recorder }) => {
      retryRound += 1;
      if (retryRound === 1) {
        await callMcpTool(mcpUrl, 'inspect_uploaded_media', { assets: ['assets/user-step1.png'] });
        recorder.appendText('⚠ INVALID_ARGUMENT (code 400): payload too large');
        return { sessionId: 'cli-sess-400-old' };
      }
      retryWriteOut = await callMcpTool(mcpUrl, 'write_outline', {
        projectName: '操作手册',
        brandName: 'Auro',
        playbookId: 'user-manual',
        styleId: 'cobalt-white',
        slides: [
          {
            chapter: '配置',
            title: '步骤1',
            layoutId: 'auto',
            archetype: 'ui-walkthrough',
            pointsMarkdown: '1. 点击【设置】',
            visualBrief: 'assets/user-step1.png',
            screenshot: { asset: 'assets/user-step1.png', regions: [region1] },
          },
        ],
      });
      return { sessionId: 'cli-sess-400-new' };
    },
  });

  try {
    await retryDriver.run({
      host: retryHost,
      mode: 'chat',
      userPrompt: '根据截图写操作手册大纲',
      signal: new AbortController().signal,
      onTurnUpdate: () => {},
    });
    assert.equal(retryRound, 2);
    assert.equal(retryProject.outline?.slides[0].screenshot, undefined);
    assert.ok(Array.isArray(retryWriteOut?.screenshotWarnings));
  } finally {
    invalidateStudioAgentSession(retryProject.id);
  }
});

test('sendChat seeds seenScreenshots from chat-attached non-logo userImages so write_outline accepts their screenshot without re-inspection', async () => {
  const attachedPngPath = path.join(studioRoot, 'pasted-manual-shot.png');
  writeFileSync(attachedPngPath, makeMinimalPng(1280, 720, 7));

  let capturedUserImages: Array<{ assetRelPath?: string }> | undefined;
  const svc = new StudioService({
    agentRunner: async (params) => {
      capturedUserImages = params.userImages;
      const asset = params.userImages?.[0]?.assetRelPath;
      assert.ok(asset, 'sendChat must pass assetRelPath on non-logo turnUserImages');
      let step = 0;
      return runStudioAgent({
        ...params,
        engine: 'builtin',
        turnRunner: async () =>
          step++ === 0
            ? {
                text: '',
                thinking: '',
                toolCalls: [
                  {
                    id: 'w-attached',
                    name: 'write_outline',
                    args: {
                      projectName: '粘贴截图手册',
                      brandName: 'Auro',
                      playbookId: 'user-manual',
                      styleId: 'cobalt-white',
                      slides: [
                        {
                          chapter: '配置',
                          title: '打开面板',
                          layoutId: 'auto',
                          archetype: 'ui-walkthrough',
                          pointsMarkdown: '1. 点击【应用】',
                          visualBrief: asset,
                          screenshot: { asset, regions: [{ label: '应用', box: [0.4, 0.5, 0.08, 0.04] }] },
                        },
                      ],
                    },
                  },
                ],
              }
            : { text: '已生成大纲', thinking: '', toolCalls: [] },
      });
    },
  });
  await svc.createProject('粘贴截图测试', 'cobalt-white');
  await svc.sendChat({
    prompt: '根据我附带的这张截图写操作手册大纲',
    playbookId: 'user-manual',
    attachments: [{ id: 'att-shot', kind: 'image', name: 'pasted-manual-shot.png', filePath: attachedPngPath }],
  });

  const asset = capturedUserImages?.[0]?.assetRelPath;
  assert.ok(asset);
  assert.deepEqual(svc.project?.outline?.slides[0].screenshot, {
    asset,
    regions: [{ label: '应用', box: [0.4, 0.5, 0.08, 0.04] }],
  });
});

test('CLI inspectUploadedMediaBatch enforces MAX_TOTAL_INLINE_IMAGES cap for both images and videos', async () => {
  const { project, deckDir } = makeProjectWithAssets('proj-cli-overflow');
  const assetsDir = path.join(deckDir, 'assets');
  const extraImg3 = makeMinimalPng(1280, 720, 13);
  const extraImg4 = makeMinimalPng(1280, 720, 14);
  writeFileSync(path.join(assetsDir, 'user-step3.png'), extraImg3);
  writeFileSync(path.join(assetsDir, 'user-step4.png'), extraImg4);
  writeFileSync(path.join(assetsDir, 'video-demo-2.mp4'), Buffer.from('fake-mp4-bytes-2'));
  project.uploadedImages!.push(
    { id: 'img-3', name: 'IMG_03.png', assetRelPath: 'assets/user-step3.png' },
    { id: 'img-4', name: 'IMG_04.png', assetRelPath: 'assets/user-step4.png' },
  );
  project.uploadedVideos!.push({
    id: 'vid-2',
    name: 'demo-2.mp4',
    assetRelPath: 'assets/video-demo-2.mp4',
    durationSec: 20,
    width: 1280,
    height: 720,
  });

  const fakeFrames = [0, 5, 10, 15].map((ts) => ({
    mimeType: 'image/jpeg' as const,
    base64: Buffer.from(`frame-${ts}`).toString('base64'),
    width: 1280,
    height: 720,
    timestampSec: ts,
    label: `t=${ts}s`,
  }));

  // 2 images (2) + video1 (4) fills the 6-image cap; trailing image3 and video2 must degrade to metadata-only
  const fullOverflow = await inspectUploadedMediaBatch({
    project,
    engine: 'antigravity-cli',
    assets: [
      'assets/user-step1.png',
      'assets/user-step2.png',
      'assets/video-demo.mp4',
      'assets/user-step3.png',
      'assets/video-demo-2.mp4',
    ],
    videoKeyframeExtractor: async () => fakeFrames,
  });
  assert.equal(fullOverflow.ok, true);
  assert.equal(fullOverflow.inlineImages.length, 6);
  assert.equal(fullOverflow.items[0].delivery, 'inline-image');
  assert.equal(fullOverflow.items[1].delivery, 'inline-image');
  assert.equal(fullOverflow.items[2].delivery, 'inline-image');
  assert.equal(fullOverflow.items[2].frameCount, 4);
  assert.equal(fullOverflow.items[3].delivery, 'metadata-only');
  assert.match(fullOverflow.items[3].note ?? '', /上限/);
  assert.equal(fullOverflow.items[4].delivery, 'metadata-only');
  assert.equal(fullOverflow.items[4].frameCount, 0);
  assert.equal(fullOverflow.items[4].frameSource, 'none');
  assert.match(fullOverflow.items[4].note ?? '', /上限/);

  // 4 images + 1 video (4 keyframes) pushes only 2 keyframes and reports frameCount: 2
  const partialOverflow = await inspectUploadedMediaBatch({
    project,
    engine: 'antigravity-cli',
    assets: [
      'assets/user-step1.png',
      'assets/user-step2.png',
      'assets/user-step3.png',
      'assets/user-step4.png',
      'assets/video-demo.mp4',
    ],
    videoKeyframeExtractor: async () => fakeFrames,
  });
  assert.equal(partialOverflow.inlineImages.length, 6);
  const vidItem = partialOverflow.items[4];
  assert.equal(vidItem.delivery, 'inline-image');
  assert.equal(vidItem.frameCount, 2);
  assert.match(vidItem.note ?? '', /2 张视频关键帧/);
});
