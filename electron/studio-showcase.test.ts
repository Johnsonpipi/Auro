import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import * as vm from 'node:vm';
import JSZip from 'jszip';
import { parseFragment, type DefaultTreeAdapterTypes } from 'parse5';
import type { AgentMessage, AgentToolSpec, AgentTurnOptions, AgentTurnResult } from './llm-agent';
import { getStudioAgentDriver, runStudioAgent, type StudioAgentHost } from './studio-agent';
import { protectBody, restoreComposition, revisionFields, slideView, validatePoint } from './studio-charts/snapshot';
import { DETAIL_HEADER, isVideoAsset, planScreenshotFocus, usableTarget, type ScreenshotFocus } from './studio-showcase/focus';
import { matchStepMarkers, readScreenshotBinding } from './studio-showcase/annotations';
import {
  BUILTIN_STYLE_IDS,
  extractLayoutSection,
  extractSlotsFromSections,
  hasLayout,
  listStyleCatalogs,
} from './ppt-styles';
import { StudioService } from './studio-service';
import { slideOutlineSpecHash } from './studio-slide-jobs';
import { commitShowcaseChange, loadStudioProject, writeDeckHtmlFromProject } from './studio-store';
import {
  assembleDeckForPptx,
  encodePng,
  type DeckExportData,
  writeDeckPptxFile,
} from './studio-pptx-export';
import {
  CALLOUT_BADGE_SIZE,
  compileShowcasePage,
  computeContainRect,
  generateShowcaseSlideFromRoute,
  describeShowcaseSlide,
  planShowcaseEdit,
  planShowcaseRoute,
  placeCalloutBadges,
  pointShowcaseEditArgs,
  projectNormalizedBox,
  reflowShowcaseEdits,
  rethemeShowcaseSlides,
  SHOWCASE_RENDERER_VERSION,
  showcaseEditKey,
  showcaseMutationKey,
  ShowcaseError,
  validateShowcaseComposition,
  type ShowcasePage,
  type ShowcaseSpec,
} from './studio-showcase';
import type { StudioProject, StudioRefTarget, StudioSlide } from './types';

type Element = DefaultTreeAdapterTypes.Element;
type Node = DefaultTreeAdapterTypes.Node;
const isElement = (n: Node): n is Element => 'tagName' in n;
const getAttr = (el: Element, name: string) => el.attrs.find((a) => a.name === name)?.value;

function findElementPathInSection(
  sectionHtml: string,
  predicate: (el: Element) => boolean,
): number[] {
  const frag = parseFragment(sectionHtml);
  const section = frag.childNodes.find((n): n is Element => isElement(n) && n.tagName === 'section');
  assert.ok(section, 'expected top-level <section>');

  function walk(cur: Element, pathAcc: number[]): number[] | null {
    if (cur !== section && predicate(cur)) return pathAcc;
    const kids = cur.childNodes
      .filter(isElement)
      .filter((e) => e.tagName !== 'style' && e.tagName !== 'script');
    for (let i = 0; i < kids.length; i += 1) {
      const hit = walk(kids[i], [...pathAcc, i]);
      if (hit) return hit;
    }
    return null;
  }

  const found = walk(section, []);
  assert.ok(found && found.length > 0, 'expected matching element path in section');
  return found;
}

function parseInlineStyle(styleStr: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const decl of styleStr.split(';')) {
    const colon = decl.indexOf(':');
    if (colon <= 0) continue;
    const prop = decl.slice(0, colon).trim().toLowerCase();
    const val = decl.slice(colon + 1).trim();
    if (prop && val) out[prop] = val;
  }
  return out;
}

/**
 * Verify every element inside `[data-primitive-root="showcase"]` obeys `deck_export.js`
 * zero-raster-patch invariants:
 * - No `backdrop-filter`, `filter`, `clip-path`, `mask`, `background-clip:text`, or non-identity `transform`
 * - No unequal 4-corner `border-radius` (single token only)
 * - No rounded box (`border-radius > 2px`) combined with single-side border (`border-top/right/bottom/left`)
 * - No `box-shadow` on an unfilled/transparent box
 */
function assertZeroRasterTriggerCss(sectionHtml: string): void {
  const frag = parseFragment(sectionHtml);
  let visitedShowcaseNodes = 0;

  function walk(node: Node, insideShowcase: boolean) {
    if (!isElement(node)) return;
    const nowInShowcase = insideShowcase || getAttr(node, 'data-primitive-root') === 'showcase';
    if (nowInShowcase) {
      visitedShowcaseNodes += 1;
      const rawStyle = getAttr(node, 'style') || '';
      const st = parseInlineStyle(rawStyle);

      for (const banned of [
        'backdrop-filter',
        '-webkit-backdrop-filter',
        'filter',
        'clip-path',
        'mask',
        'mask-image',
        '-webkit-mask-image',
        'transform',
      ]) {
        assert.equal(st[banned], undefined, `Showcase element <${node.tagName}> must not use ${banned}`);
      }

      if (st['border-radius']) {
        const tokens = st['border-radius'].split(/\s+/).filter(Boolean);
        assert.equal(
          tokens.length,
          1,
          `border-radius must be 4-corner uniform, got "${st['border-radius']}"`,
        );
        const radiusPx = parseFloat(tokens[0]) || 0;
        if (radiusPx > 2) {
          for (const side of ['border-top', 'border-right', 'border-bottom', 'border-left']) {
            assert.equal(
              st[side],
              undefined,
              `Rounded element (radius=${radiusPx}px) must not use single-side ${side} (triggers raster patch in deck_export.js)`,
            );
          }
        }
      }

      if (st['box-shadow'] && st['box-shadow'] !== 'none') {
        const bg = (st['background'] || st['background-color'] || '').toLowerCase();
        assert.ok(
          bg && bg !== 'transparent' && bg !== 'none',
          `Element with box-shadow must have an opaque background fill to avoid raster fallback, got "${bg}"`,
        );
      }
    }
    node.childNodes.forEach((child) => walk(child, nowInShowcase));
  }

  frag.childNodes.forEach((n) => walk(n, false));
  assert.ok(visitedShowcaseNodes >= 8, 'expected to audit showcase subtree elements');
}

function makeWalkthroughSpec(): ShowcaseSpec {
  return {
    version: SHOWCASE_RENDERER_VERSION,
    layout: 'split-7-5',
    blocks: [
      {
        id: 'b1',
        kind: 'ui-callout',
        asset: 'assets/01-api-settings.png',
        mediaType: 'image',
        assetWidth: 1600,
        assetHeight: 1000,
        chrome: 'macos',
        windowTitle: 'Auro · 模型服务设置',
        markers: [
          { num: 1, label: '模型服务页签', box: [0.05, 0.18, 0.14, 0.08], anchor: 'top-left' },
          { num: 2, label: '新建密钥', box: [0.78, 0.12, 0.16, 0.08], anchor: 'top-right' },
        ],
      },
      {
        id: 'b2',
        kind: 'step-rail',
        title: '配置并验证 API Key',
        steps: [
          {
            num: 1,
            action: '进入模型服务配置页',
            menuPath: ['设置', '模型服务', '密钥管理'],
            keys: ['Cmd', ','],
            expected: '右侧展示当前已绑定的服务商列表',
          },
          {
            num: 2,
            action: '点击【新建密钥】粘贴 Token 并点【测试连通】',
            keys: ['Cmd', 'Enter'],
            expected: '状态指示灯变为绿色“已就绪”',
          },
        ],
        notice: {
          tone: 'warn',
          text: '切勿在公开屏幕共享时展开明文密钥。',
        },
      },
    ],
  };
}

function makeSamplePage(overrides?: Partial<ShowcasePage>): ShowcasePage {
  return {
    styleId: 'cobalt-white',
    projectName: 'Auro 快速上手手册',
    brandName: 'Auro',
    slideIndex: 1,
    totalSlides: 6,
    slideId: 's-step-2',
    chapter: '02 快速配置',
    title: '步骤 2：配置模型 API Key 并验证连通性',
    conclusion: '',
    chromeMode: 'compact',
    spec: makeWalkthroughSpec(),
    ...overrides,
  };
}

test('runtime JS syntax: studio-guest.js and deck_export.js parse cleanly without syntax errors', async () => {
  const guestSrc = await readFile(
    path.resolve(__dirname, '../resources/ppt-studio/runtime/studio-guest.js'),
    'utf8',
  );
  const exportSrc = await readFile(
    path.resolve(__dirname, '../resources/ppt-studio/runtime/deck_export.js'),
    'utf8',
  );
  assert.doesNotThrow(() => new Function(guestSrc));
  assert.doesNotThrow(() => new Function(`return (${exportSrc});`));
  assert.match(guestSrc, /data-primitive-root/);
  assert.match(exportSrc, /data-primitive-root="showcase"/);
});

test('geometry: computeContainRect & projectNormalizedBox lock 100% onto letterboxed image coordinates', () => {
  // 1600x900 (16:9) image inside a 980x740 (taller than 16:9) stage -> letterboxed top & bottom!
  const contain = computeContainRect(1600, 900, 980, 740);
  assert.equal(contain.w, 980);
  assert.equal(contain.h, 551.25);
  assert.equal(contain.x, 0);
  assert.equal(contain.y, 94.38);

  // Top-right button at normalized [0.75, 0.10, 0.20, 0.10]
  const projected = projectNormalizedBox([0.75, 0.1, 0.2, 0.1], contain);
  assert.equal(projected.x, Math.round(0 + 0.75 * 980)); // 735
  assert.equal(projected.y, Math.round(94.38 + 0.1 * 551.25)); // 150
  assert.equal(projected.w, Math.round(0.2 * 980)); // 196
  assert.equal(projected.h, Math.round(0.1 * 551.25)); // 55
});

test('geometry: placeCalloutBadges avoids badge collisions across overlapping markers and degrades boxless markers safely', () => {
  const res = placeCalloutBadges({
    stageW: 900,
    stageH: 640,
    assetWidth: 1600,
    assetHeight: 1000,
    markers: [
      { num: 1, label: '保存按钮', box: [0.5, 0.4, 0.12, 0.08], anchor: 'top-left' },
      { num: 2, label: '保存旁下拉箭头', box: [0.505, 0.405, 0.12, 0.08], anchor: 'top-left' },
      { num: 3, label: '紧贴原点的同一坐标', box: [0.5, 0.4, 0.12, 0.08], anchor: 'top-left' },
      { num: 4, label: '无坐标降级按钮' }, // missing box -> boxless!
    ],
  });

  assert.equal(res.placed.length, 3);
  assert.equal(res.boxless.length, 1);
  assert.equal(res.boxless[0].num, 4);
  assert.ok(res.reanchoredCount >= 1, 'colliding badges must shift anchor corners');

  // Verify zero pairwise overlap among placed 32x32 circular badges and stage bounds compliance
  for (let i = 0; i < res.placed.length; i += 1) {
    const a = res.placed[i].badge;
    assert.equal(a.w, CALLOUT_BADGE_SIZE);
    assert.equal(a.h, CALLOUT_BADGE_SIZE);
    assert.ok(a.x >= 4 && a.x + a.w <= 900 - 4);
    assert.ok(a.y >= 4 && a.y + a.h <= 640 - 4);
    for (let j = i + 1; j < res.placed.length; j += 1) {
      const b = res.placed[j].badge;
      const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
      const iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
      assert.equal(ix * iy, 0, `Badge #${res.placed[i].num} and #${res.placed[j].num} must not overlap`);
    }
  }
});

test('tall screenshot guard: rejects H/W > 1.8 scrolling screenshots in both compiler and router', () => {
  const tallSpec = makeWalkthroughSpec();
  if (tallSpec.blocks[0].kind === 'ui-callout') {
    tallSpec.blocks[0].assetWidth = 1200;
    tallSpec.blocks[0].assetHeight = 5000;
  }
  assert.throws(
    () => compileShowcasePage(makeSamplePage({ spec: tallSpec })),
    (err: unknown) => err instanceof ShowcaseError && err.code === 'TALL_ASSET' && /拆分为 2～3 页/.test(err.message),
  );

  // Also check planShowcaseRoute diagnostic on tall uploaded screenshot
  const project: StudioProject = {
    id: 'proj-tall',
    title: '操作手册',
    phase: 'outline',
    createdAt: '2026-12-26T00:00:00.000Z',
    updatedAt: '2026-12-26T00:00:00.000Z',
    deckVersion: 1,
    brief: { background: '', notes: '', files: [] },
    uploadedImages: [
      {
        id: 'img-1',
        name: 'long-scroll.png',
        assetRelPath: 'assets/long-scroll.png',
        width: 1200,
        height: 4800,
      },
    ],
    outline: {
      projectName: '操作手册',
      brandName: 'Auro',
      audience: '新用户',
      positioning: '快速上手',
      coreBase: '',
      boundaries: [],
      styleId: 'cobalt-white',
      playbookId: 'user-manual',
      deliveryMode: 'training',
      talkSec: 300,
      qaSec: 0,
      slides: [
        {
          id: 's-1',
          chapter: '操作步骤',
          layoutId: 'auto',
          archetype: 'ui-walkthrough',
          chromeMode: 'compact',
          title: '步骤 1：填写全部表单项',
          conclusion: '',
          pointsMarkdown: '- 依次填写参数',
          visualBrief: '展示 long-scroll.png 全页面截图',
          speakerIntent: '',
          budgetSec: 60,
        },
      ],
    },
    slides: [],
    messages: [],
    revisions: {},
  };
  const route = planShowcaseRoute(project, 0);
  assert.ok(route);
  assert.equal(route.kind, 'tall-asset');
  if (route.kind === 'tall-asset') {
    assert.match(route.error, /超长纵向滚动图/);
  }
});

test('compileShowcasePage: compiles all 4 primitives, honors zero-radius & dark themes, and obeys zero-raster-patch CSS rules', () => {
  // 1. Walkthrough (`ui-callout` + `step-rail`) on standard light rounded theme
  const walkthrough = compileShowcasePage(makeSamplePage());
  assert.equal(walkthrough.showcase.domain, 'showcase');
  assert.equal(walkthrough.showcase.rendererVersion, 'showcase.v1');
  assert.match(walkthrough.sectionHtml, /data-primitive-root="showcase"/);
  assert.match(walkthrough.sectionHtml, /data-primitive-part="marker-1"/);
  assert.match(walkthrough.sectionHtml, /data-primitive-part="marker-2"/);
  assert.match(walkthrough.sectionHtml, /data-primitive-part="step-1"/);
  assert.match(walkthrough.sectionHtml, /data-primitive-part="notice"/);
  assert.match(walkthrough.sectionHtml, /设置 ▸ 模型服务 ▸ 密钥管理/);
  assert.match(walkthrough.sectionHtml, /fit="contain"/);
  assert.doesNotMatch(walkthrough.sectionHtml, /data-studio-role="conclusion-bar"/);
  assertZeroRasterTriggerCss(walkthrough.sectionHtml);

  // 2. Zero-radius override (`--radius-card: 0px`) -> sharp 0px rectangles everywhere except 999px circular badges!
  const sharp = compileShowcasePage(
    makeSamplePage({
      themeOverrides: { '--radius-card': '0px' },
    }),
  );
  assert.match(sharp.sectionHtml, /border-radius:0px/);
  assert.doesNotMatch(sharp.sectionHtml, /border-radius:14px/);
  assert.match(sharp.sectionHtml, /border-radius:999px/);
  assertZeroRasterTriggerCss(sharp.sectionHtml);

  // 3. Bento Showcase (`bento-showcase` with embedded video `window-frame` on dark theme `obsidian-editorial`)
  const bento = compileShowcasePage({
    styleId: 'obsidian-editorial',
    projectName: 'Auro 2.0 产品发布',
    brandName: 'Auro',
    slideIndex: 2,
    totalSlides: 8,
    slideId: 's-bento',
    chapter: '02 核心亮点',
    title: '毫秒级离线提词，多端零延迟协同',
    conclusion: '',
    chromeMode: 'no-conclusion',
    spec: {
      version: SHOWCASE_RENDERER_VERSION,
      layout: 'full',
      blocks: [
        {
          id: 'b1',
          kind: 'bento-showcase',
          preset: 'hero-left-3',
          cells: [
            {
              title: '本地离线语音跟随',
              metric: '< 35ms',
              tag: '核心引擎',
              caption: '断网环境下依然逐字精准滚动，零云端上传隐私风险。',
              asset: 'assets/demo-follow.mp4',
              mediaType: 'video',
              poster: 'assets/demo-follow-poster.jpg',
              assetWidth: 1920,
              assetHeight: 1080,
              chrome: 'browser',
              urlText: 'auro.local/live-hud',
            },
            {
              title: '视线零偏移隐身浮窗',
              metric: '100% 防录屏',
              caption: '紧贴摄像头下方，腾讯会议与飞书共享屏幕完全隐形。',
            },
            {
              title: '原生可编辑 PPTX 导出',
              metric: '0 贴图回退',
              caption: '窗口框、序号圆标与文案在 PowerPoint 中均可独立拖拽改字。',
            },
          ],
        },
      ],
    },
  });
  assert.match(bento.sectionHtml, /data-primitive-kind="bento-showcase"/);
  assert.match(bento.sectionHtml, /data-primitive-part="cell-1"/);
  assert.match(bento.sectionHtml, /media="video"/);
  assert.match(bento.sectionHtml, /auro\.local\/live-hud/);
  assertZeroRasterTriggerCss(bento.sectionHtml);
});

test('PPTX OOXML export: showcase primitives export as native PowerPoint groups, shapes, editable text & original image with patch === 0', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'auro-showcase-pptx-'));
  try {
    const screenshotPng = encodePng(
      4,
      3,
      Buffer.alloc(4 * 3 * 4, 220),
    );
    const screenshotDataUrl = `data:image/png;base64,${screenshotPng.toString('base64')}`;

    // Build real display-list payload matching deck_export.js output for ui-callout + step-rail (0 patches!)
    const exportData: DeckExportData = {
      patches: [],
      notes: {},
      warnings: [],
      chartChecks: [
        { slide: 1, blockId: 'b1', text: 3, shape: 8, path: 0, pic: 1, patch: 0 },
        { slide: 1, blockId: 'b2', text: 9, shape: 8, path: 0, pic: 0, patch: 0 },
      ],
      slides: [
        {
          slideId: 's-step-2',
          label: '02 配置模型 API Key',
          bg: 'F8FAFC',
          items: [
            {
              t: 'group',
              x: 80,
              y: 168,
              w: 1008,
              h: 820,
              name: '界面序号标注框',
              items: [
                // Window frame card
                {
                  t: 'rect',
                  geom: 'roundRect',
                  adj: 2000,
                  x: 80,
                  y: 168,
                  w: 1008,
                  h: 820,
                  fill: { c: 'FFFFFF', a: 1 },
                  line: { w: 1, c: 'E2E8F0', a: 1 },
                  name: 'window-card',
                },
                // macOS traffic light dot
                {
                  t: 'rect',
                  geom: 'ellipse',
                  x: 96,
                  y: 182,
                  w: 12,
                  h: 12,
                  fill: { c: 'FF5F56', a: 1 },
                  name: 'dot-close',
                },
                // User original screenshot (fit=contain, uncropped!)
                {
                  t: 'pic',
                  x: 92,
                  y: 260,
                  w: 984,
                  h: 615,
                  url: screenshotDataUrl,
                  name: 'image #p02-b1-media',
                },
                // Dual-stroke callout highlight box
                {
                  t: 'rect',
                  geom: 'roundRect',
                  adj: 8000,
                  x: 840,
                  y: 330,
                  w: 158,
                  h: 50,
                  fill: { c: '2563EB', a: 0.12 },
                  line: { w: 2.5, c: '2563EB', a: 1 },
                  name: '序号标注 #2 · 新建密钥',
                },
                // Circular callout badge + editable number text
                {
                  t: 'rect',
                  geom: 'ellipse',
                  x: 980,
                  y: 316,
                  w: 32,
                  h: 32,
                  fill: { c: '2563EB', a: 1 },
                  line: { w: 2, c: 'FFFFFF', a: 1 },
                  name: 'badge-2',
                },
                {
                  t: 'text',
                  x: 986,
                  y: 322,
                  w: 20,
                  h: 20,
                  align: 'center',
                  paras: [
                    {
                      L: 20,
                      runs: [{ text: '2', font: 'Noto Sans SC', weight: 700, size: 16, color: 'FFFFFF', alpha: 1 }],
                    },
                  ],
                  name: '2',
                },
              ],
            },
            {
              t: 'group',
              x: 1120,
              y: 168,
              w: 720,
              h: 820,
              name: '操作步骤轨',
              items: [
                {
                  t: 'rect',
                  geom: 'roundRect',
                  adj: 3000,
                  x: 1120,
                  y: 168,
                  w: 720,
                  h: 156,
                  fill: { c: 'FFFFFF', a: 1 },
                  line: { w: 1, c: 'E2E8F0', a: 1 },
                  name: '步骤 1',
                },
                {
                  t: 'text',
                  x: 1180,
                  y: 186,
                  w: 620,
                  h: 32,
                  align: 'left',
                  paras: [
                    {
                      L: 28,
                      runs: [
                        {
                          text: '设置 ▸ 模型服务 ▸ 密钥管理',
                          font: 'Noto Sans SC',
                          weight: 600,
                          size: 14,
                          color: '2563EB',
                          alpha: 1,
                        },
                      ],
                    },
                  ],
                  name: 'breadcrumb',
                },
                {
                  t: 'rect',
                  geom: 'roundRect',
                  adj: 12000,
                  x: 1180,
                  y: 224,
                  w: 54,
                  h: 26,
                  fill: { c: 'FFFFFF', a: 1 },
                  line: { w: 1, c: 'CBD5E1', a: 1 },
                  name: 'kbd-Cmd',
                },
                {
                  t: 'text',
                  x: 1188,
                  y: 228,
                  w: 38,
                  h: 18,
                  align: 'center',
                  paras: [
                    {
                      L: 18,
                      runs: [{ text: 'Cmd', font: 'Consolas', weight: 700, size: 14, color: '0F172A', alpha: 1 }],
                    },
                  ],
                  name: 'Cmd',
                },
              ],
            },
          ],
        },
      ],
    };

    assert.ok(exportData.chartChecks?.every((c) => c.patch === 0 && !c.reason));
    const exportOpts = {
      slidesMeta: [
        {
          id: 's-step-2',
          conclusion: '',
          cards: {
            guidance: {
              headline: '带领学员完成 API Key 连通性验证',
              flow: ['打开模型服务页签', '粘贴密钥并点测试连通'],
              keyFacts: ['右上角新建密钥按钮', '等待 5 秒确认状态灯变绿'],
              transition: '下一步查看快捷键列表。',
            },
            verbatim: {
              script: '大家看屏幕右上角第 2 号标框，点击新建密钥，粘贴刚才复制的 Token。',
            },
          },
        },
      ],
      playbookId: 'user-manual' as const,
      deliveryMode: 'training' as const,
    };
    const assembled = assembleDeckForPptx(exportData, new Map(), exportOpts);

    assert.equal(assembled.counts.patch, 0);
    assert.equal(assembled.counts.pic, 1);

    const outPath = path.join(tmpDir, 'manual.pptx');
    await writeDeckPptxFile(exportData, new Map(), outPath, exportOpts);
    const zip = await JSZip.loadAsync(await readFile(outPath));
    const slideXml = await zip.file('ppt/slides/slide1.xml')!.async('string');
    const notesXml = await zip.file('ppt/notesSlides/notesSlide1.xml')!.async('string');

    // Verify native PowerPoint groups, shapes, editable text runs, embedded image, and training speaker notes!
    assert.match(slideXml, /<p:grpSp>/);
    assert.match(slideXml, /prst="roundRect"/);
    assert.match(slideXml, /prst="ellipse"/);
    assert.match(slideXml, /<p:pic>/);
    assert.match(slideXml, /设置 ▸ 模型服务 ▸ 密钥管理/);
    assert.match(slideXml, /<a:t>Cmd<\/a:t>/);
    assert.match(slideXml, /<a:t>2<\/a:t>/);
    assert.ok(zip.file('ppt/media/image1.png'), 'expected embedded user screenshot media');
    assert.match(notesXml, /【本步目标】带领学员完成 API Key 连通性验证/);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

function makeShowcaseProject(): StudioProject {
  const initialCompiled = compileShowcasePage(makeSamplePage());
  const slide: StudioSlide = {
    id: 's-step-2',
    layoutId: 'auto',
    chapter: '02 快速配置',
    title: '步骤 2：配置模型 API Key 并验证连通性',
    conclusion: '',
    status: 'done',
    sectionHtml: initialCompiled.sectionHtml,
    showcase: initialCompiled.showcase,
    budgetSec: 60,
  };

  return {
    id: 'proj-showcase-agent',
    title: 'Auro 快速上手手册',
    phase: 'ready',
    createdAt: '2026-12-26T00:00:00.000Z',
    updatedAt: '2026-12-26T00:00:00.000Z',
    deckVersion: 1,
    brief: { background: '新员工入职培训手册', notes: '', files: [] },
    outline: {
      projectName: 'Auro 快速上手手册',
      brandName: 'Auro',
      audience: '新用户',
      positioning: '10 分钟完成配置',
      coreBase: '',
      boundaries: [],
      styleId: 'cobalt-white',
      playbookId: 'user-manual',
      deliveryMode: 'training',
      talkSec: 360,
      qaSec: 0,
      slides: [
        {
          id: 's-step-2',
          chapter: '02 快速配置',
          layoutId: 'auto',
          archetype: 'ui-walkthrough',
          chromeMode: 'compact',
          title: slide.title,
          conclusion: '',
          pointsMarkdown: '- 进入模型服务页\n- 新建密钥并测试连通',
          visualBrief: '窗口打点与操作步骤',
          speakerIntent: '',
          budgetSec: 60,
        },
      ],
    },
    slides: [slide],
    messages: [],
    revisions: {},
  };
}

test('Showcase canvas edits keep point selection valid, persist through the service, and protect copied slides', async (t) => {
  const prevRoot = process.env.STUDIO_TEST_ROOT;
  const root = await mkdtemp(path.join(os.tmpdir(), 'auro-showcase-save-'));
  process.env.STUDIO_TEST_ROOT = root;
  t.after(async () => {
    if (prevRoot === undefined) delete process.env.STUDIO_TEST_ROOT;
    else process.env.STUDIO_TEST_ROOT = prevRoot;
    await rm(root, { recursive: true, force: true });
  });
  const project = makeShowcaseProject();
  const htmlPath = await writeDeckHtmlFromProject(project);
  const service = new StudioService();
  service['project'] = project;
  const host = service['createAgentHost'](project);
  host.inspectDeck = async () => ({
    report: { ok: true, total: 1, problems: [], residue: [], warnings: [], checkedAt: new Date().toISOString() },
    slotSizes: {},
  });

  const initial = project.slides[0];
  const pendingKey = showcaseMutationKey(project, initial);
  const sc = initial.showcase!;
  const withSlotState = (html: string) => html.replace(/<image-slot\b/, '<image-slot data-filled="" data-editable="" data-credit=""');
  const title = '步骤 2：连接模型服务';
  const liveHtml = withSlotState(initial.sectionHtml.replace(initial.title + '</h1>', title + '</h1>'));
  assert.match(liveHtml, /data-filled/);
  await service.updateSectionHtml(0, liveHtml);
  assert.doesNotMatch(project.slides[0].sectionHtml, /data-filled|data-editable|data-credit/);
  await assert.rejects(commitShowcaseChange(project, 0, pendingKey, () => {
    assert.fail('a pending component edit must not overwrite a newer title');
  }), /组件已变化/);
  assert.equal(project.slides[0].title, title);
  assert.equal(project.outline!.slides[0].title, title);
  const ref: StudioRefTarget = {
    slideIndex: 0, slideId: initial.id, label: '标注 #2', snippet: '2',
    elementPath: findElementPathInSection(liveHtml, el => getAttr(el, 'data-primitive-part') === 'marker-2'),
    blockId: 'b1', partId: 'marker-2', compositionRevision: sc.revision,
    compositionKey: showcaseEditKey(sc.revision, sc.specKey, sc.themeKey),
  };
  validatePoint(project.slides[0], ref);

  const driverRun = t.mock.method(getStudioAgentDriver('builtin'), 'run', async () => ({
    id: 'freeform', role: 'assistant' as const, text: '已收到', createdAt: new Date().toISOString(),
  }));
  const params = {
    engine: 'builtin' as const, host, mode: 'chat' as const, refTarget: ref,
    onTurnUpdate: () => {}, signal: new AbortController().signal,
  };
  const freeform = await runStudioAgent({ ...params, userPrompt: '把窗口标题改成产品控制台' });
  assert.equal(freeform.id, 'freeform');
  const reply = await runStudioAgent({ ...params, userPrompt: '删掉这个标框' });
  assert.equal(driverRun.mock.callCount(), 1);
  assert.match(reply.text, /已移除序号标注 #2/);
  const saved = await loadStudioProject(project.id);
  assert.ok(saved);
  assert.equal(saved.slides[0].title, title);
  assert.equal(saved.slides[0].showcase?.revision, sc.revision + 1);
  assert.equal(validateShowcaseComposition(saved.slides[0], saved)?.status, 'ready');
  assert.equal(saved.revisions[initial.id].length, 2);
  const deck = await readFile(htmlPath, 'utf8');
  assert.match(deck, /连接模型服务/);
  assert.doesNotMatch(deck, /data-primitive-part="marker-2"/);

  const current = project.slides[0];
  const tampered = withSlotState(current.sectionHtml).replace('assets/01-api-settings.png', 'assets/other.png');
  await assert.rejects(service.updateSectionHtml(0, tampered), /edit_showcase_block/);
  await assert.rejects(commitShowcaseChange(project, 0, showcaseMutationKey(project, current), (_, slide) => {
    slide.sectionHtml = tampered;
  }), /组件已变化/);
  assert.equal(await readFile(htmlPath, 'utf8'), deck);
  assert.equal(project.deckVersion, saved.deckVersion);
  assert.equal((await loadStudioProject(project.id))!.deckVersion, saved.deckVersion);

  const snapshot = withSlotState(current.sectionHtml);
  await service.applyRailMutation([snapshot, snapshot], { op: 'duplicate', index: 0 });
  const copyId = project.slides[1].id;
  assert.notEqual(copyId, initial.id);
  await service.applyRailMutation(project.slides.map(s => s.sectionHtml).reverse(), { op: 'move', from: 1, to: 0 });
  assert.deepEqual(project.slides.map(s => s.id), [copyId, initial.id]);
  for (const slide of project.slides) assert.equal(validateShowcaseComposition(slide, project)?.status, 'ready');
});

test('Agent & Point-and-Edit integration: read_slide, edit_showcase_block, subtree protection, fast-path point edit, revision restore & retheme', async () => {
  const project = makeShowcaseProject();
  const slide = project.slides[0];

  const host: StudioAgentHost = {
    project,
    emitStateChanged: async () => {},
    saveProject: async () => {},
    setProgress: () => {},
    writeDeckAndSyncCanvas: async () => {},
    focusSlide: () => {},
    pushRevision: (s, reason) => {
      const list = project.revisions[s.id] ?? [];
      list.push({
        revId: `rev-${list.length + 1}`,
        createdAt: new Date().toISOString(),
        reason,
        layoutId: s.layoutId,
        sectionHtml: s.sectionHtml,
        ...revisionFields(s),
      });
      project.revisions[s.id] = list;
    },
    inspectDeck: async () => ({
      report: { ok: true, total: 1, problems: [], residue: [], warnings: [], checkedAt: new Date().toISOString() },
      slotSizes: {},
    }),
    captureSlideScreenshot: async () => ({
      width: 1920,
      height: 1080,
      mimeType: 'image/jpeg',
      base64Jpeg: '',
      slideLabel: '01',
    }),
    generateSlotImages: async () => ({ generated: 0, skippedUser: 0 }),
    generateSingleSlideFromSpec: async () => ({ sectionHtml: slide.sectionHtml }),
  };

  // 1. slideView strips heavy showcase spec and exposes lightweight componentInfo
  const view = slideView(slide, project.brief);
  assert.equal((view as unknown as Record<string, unknown>).showcase, undefined);
  assert.deepEqual(view.componentInfo, {
    domain: 'showcase',
    status: 'ready',
    revision: 1,
    blocks: [
      { id: 'b1', kind: 'ui-callout' },
      { id: 'b2', kind: 'step-rail' },
    ],
  });

  // 2. Subtree protection blocks raw HTML tampering inside [data-primitive-root="showcase"]
  assert.throws(
    () => protectBody(slide, slide.sectionHtml.replace('新建密钥', '被篡改的按钮名')),
    /edit_showcase_block/,
  );

  // Outer shell title edits are allowed via reflowShowcaseEdits while keeping showcase ready!
  const outerEditedHtml = slide.sectionHtml.replace(
    '步骤 2：配置模型 API Key 并验证连通性',
    '步骤 2：填写模型密钥并一键验活',
  );
  const reflowed = reflowShowcaseEdits(project, [{ idx: 0, nextHtml: outerEditedHtml }]).get(0);
  assert.ok(reflowed);
  assert.equal(reflowed.showcase.revision, 2);
  assert.equal(validateShowcaseComposition({ sectionHtml: reflowed.sectionHtml, showcase: reflowed.showcase })?.status, 'ready');

  // 3. Agent turn: read_slide -> edit_showcase_block (moveMarker)
  let stepIdx = 0;
  const fakeTurnRunner = async (
    _systemPrompt: string,
    messages: AgentMessage[],
    tools: AgentToolSpec[],
    _options: AgentTurnOptions,
  ): Promise<AgentTurnResult> => {
    // Verify edit_showcase_block tool is exposed when project has showcase slides
    assert.ok(tools.some((t) => t.name === 'edit_showcase_block'));
    stepIdx += 1;
    if (stepIdx === 1) {
      return {
        text: '',
        thinking: '',
        toolCalls: [{ id: 'tc-read', name: 'read_slide', args: { slideNumber: 1 } }],
      };
    }
    if (stepIdx === 2) {
      const lastToolMsg = messages.filter((m) => m.role === 'tool').at(-1)!;
      const readOut = lastToolMsg.results[0].output;
      assert.match(String(readOut.sectionHtml), /SHOWCASE_MANAGED_ROOT/);
      const scMeta = readOut.showcase as { slideId: string; revision: number; key: string };
      assert.equal(scMeta.revision, 1);

      const editArgs = {
        slideNumber: 1,
        slideId: scMeta.slideId,
        blockId: 'b1',
        revision: scMeta.revision,
        key: scMeta.key,
        operations: [
          {
            op: 'moveMarker',
            num: 2,
            box: [0.82, 0.84, 0.14, 0.08],
            anchor: 'bottom-left',
            label: '右下角测试连通',
          },
        ],
      };
      return {
        text: '',
        thinking: '',
        toolCalls: [{ id: 'tc-edit-sc', name: 'edit_showcase_block', args: editArgs }],
      };
    }
    return {
      text: '已将 ② 号标注框移至右下角【测试连通】按钮位置。',
      thinking: '',
      toolCalls: [],
    };
  };

  const reply = await runStudioAgent({
    host,
    mode: 'chat',
    userPrompt: '把第 1 页的 2 号标框移到右下角测试连通按钮上',
    turnRunner: fakeTurnRunner,
    onTurnUpdate: () => {},
    signal: new AbortController().signal,
  });
  assert.match(reply.text, /测试连通/);
  assert.equal(slide.showcase?.revision, 2);
  assert.match(slide.sectionHtml, /右下角测试连通/);
  assert.equal(project.revisions[slide.id]?.length, 1);

  // 4. Point-and-Edit DOM path validation & zero-LLM fast path (`marker-2` -> "删掉这个标框")
  const curSc = slide.showcase!;
  const curKey = showcaseEditKey(curSc.revision, curSc.specKey, curSc.themeKey);
  const marker2Path = findElementPathInSection(
    slide.sectionHtml,
    (el) => getAttr(el, 'data-primitive-part') === 'marker-2',
  );
  const refMarker2: StudioRefTarget = {
    slideIndex: 0,
    slideId: slide.id,
    label: '序号标注 #2',
    snippet: '2',
    elementPath: marker2Path,
    blockId: 'b1',
    partId: 'marker-2',
    compositionRevision: curSc.revision,
    compositionKey: curKey,
  };
  assert.doesNotThrow(() => validatePoint(slide, refMarker2));

  // Cross-part scope guard: clicking marker-2 cannot delete marker-1!
  assert.throws(
    () =>
      planShowcaseEdit(
        slide,
        {
          slideNumber: 1,
          slideId: slide.id,
          blockId: 'b1',
          revision: curSc.revision,
          key: curKey,
          operations: [{ op: 'removeMarker', num: 1 }],
        },
        project,
        refMarker2,
      ),
    (err: unknown) => err instanceof ShowcaseError && err.code === 'SCOPE',
  );

  // Fast-path point edit executes deterministically with zero LLM call!
  const fastArgs = pointShowcaseEditArgs(slide, refMarker2, '删掉这个标框', project);
  assert.ok(fastArgs);
  assert.deepEqual(pointShowcaseEditArgs(slide, refMarker2, 'Remove this callout', project), fastArgs);
  assert.equal(pointShowcaseEditArgs(slide, refMarker2, 'Do not remove this callout', project), undefined);
  assert.equal(pointShowcaseEditArgs(slide, refMarker2, 'Remove callout 1', project), undefined);
  const fastReply = await runStudioAgent({
    host,
    mode: 'chat',
    refTarget: refMarker2,
    userPrompt: '删掉这个标框',
    onTurnUpdate: () => {},
    signal: new AbortController().signal,
  });
  assert.match(fastReply.text, /已移除序号标注 #2/);
  assert.equal(slide.showcase?.revision, 3);
  assert.doesNotMatch(slide.sectionHtml, /data-primitive-part="marker-2"/);

  // 5. Restore initial revision -> marker-2 comes right back and snapshot validates as ready!
  const firstRev = project.revisions[slide.id]![0];
  slide.sectionHtml = firstRev.sectionHtml;
  restoreComposition(project, slide, firstRev);
  assert.equal(slide.showcase?.revision, 1);
  assert.match(slide.sectionHtml, /data-primitive-part="marker-2"/);
  assert.equal(validateShowcaseComposition(slide, project)?.status, 'ready');

  // 6. Retheme to dark style (`obsidian-editorial`) deterministically updates palette & keeps snapshot ready
  project.outline!.styleId = 'obsidian-editorial';
  const rethemed = rethemeShowcaseSlides(project, [0], {
    nextStyleId: 'obsidian-editorial',
    rebuildShell: true,
  }).get(0);
  assert.ok(rethemed);
  slide.sectionHtml = rethemed.sectionHtml;
  slide.showcase = rethemed.showcase;
  assert.equal(validateShowcaseComposition(slide, project)?.status, 'ready');
  const descAfterTheme = describeShowcaseSlide(slide, project);
  assert.equal((descAfterTheme.showcase as { status: string }).status, 'ready');
});

test('Regression (P1 #1 & #2): Agy micro-batch routes showcase slides to single-slide compiler, and slot-ID dedupe / duplicate / transient hover attrs keep showcase status ready', async () => {
  const tmpSettingsDir = await mkdtemp(path.join(os.tmpdir(), 'auro-showcase-settings-'));
  const prevSettingsRoot = process.env.SETTINGS_TEST_ROOT;
  const prevStudioRoot = process.env.STUDIO_TEST_ROOT;
  process.env.SETTINGS_TEST_ROOT = tmpSettingsDir;
  process.env.STUDIO_TEST_ROOT = path.join(tmpSettingsDir, 'studio');
  const { currentSettings, updateSettings } = await import('./settings');
  const prevConcurrency = currentSettings().concurrency;
  await updateSettings({ concurrency: 1 });
  try {
    const walkthroughCompiled = compileShowcasePage(
      makeSamplePage({
        slideIndex: 1,
        slideId: 's-walk',
      }),
    );

    const project: StudioProject = {
      id: 'proj-microbatch-reg',
      title: '产品与操作混合演示',
      phase: 'outline',
      createdAt: '2026-12-27T00:00:00.000Z',
      updatedAt: '2026-12-27T00:00:00.000Z',
      deckVersion: 1,
      brief: { background: '混合手册', notes: '', files: [] },
      uploadedImages: [
        {
          id: 'u-1',
          name: '01-api-settings.png',
          assetRelPath: 'assets/01-api-settings.png',
          width: 1600,
          height: 1000,
        },
      ],
      outline: {
        projectName: '产品与操作混合演示',
        brandName: 'Auro',
        audience: '用户',
        positioning: '快速掌握',
        coreBase: '',
        boundaries: [],
        styleId: 'cobalt-white',
        playbookId: 'user-manual',
        deliveryMode: 'training',
        talkSec: 300,
        qaSec: 0,
        slides: [
          {
            id: 's-intro',
            chapter: '01 概览',
            layoutId: 'auto',
            archetype: 'prereq-checklist',
            title: '开始前核对三项环境前提',
            conclusion: '',
            pointsMarkdown: '- 账号权限\n- 网络连通',
            visualBrief: '清单卡片',
            speakerIntent: '',
            budgetSec: 45,
          },
          {
            id: 's-walk',
            chapter: '02 实操',
            layoutId: 'auto',
            archetype: 'ui-walkthrough',
            chromeMode: 'compact',
            title: '步骤 1：配置 API Key',
            conclusion: '',
            pointsMarkdown: '- 点击新建密钥',
            visualBrief: '展示 01-api-settings.png 窗口与步骤',
            speakerIntent: '',
            budgetSec: 60,
          },
          {
            id: 's-faq-1',
            chapter: '03 排错',
            layoutId: 'auto',
            archetype: 'troubleshoot-faq',
            title: '常见连接超时排查表',
            conclusion: '',
            pointsMarkdown: '- 检查代理端口',
            visualBrief: '排错双栏对照',
            speakerIntent: '',
            budgetSec: 45,
          },
          {
            id: 's-faq-2',
            chapter: '03 排错',
            layoutId: 'auto',
            archetype: 'troubleshoot-faq',
            title: '错误码与重试策略对照',
            conclusion: '',
            pointsMarkdown: '- 401 检查密钥\n- 429 降低并发',
            visualBrief: '错误码对照卡片',
            speakerIntent: '',
            budgetSec: 45,
          },
        ],
      },
      slides: [],
      messages: [],
      revisions: {},
    };

    const singleCalls: Array<{ slideIndex: number; hasShowcaseRoute: boolean }> = [];
    const microBatchCalls: number[][] = [];

    const host: StudioAgentHost = {
      project,
      emitStateChanged: async () => {},
      saveProject: async () => {},
      setProgress: () => {},
      writeDeckAndSyncCanvas: async () => {},
      focusSlide: () => {},
      pushRevision: () => {},
      inspectDeck: async () => ({
        report: { ok: true, total: project.slides.length, problems: [], residue: [], warnings: [], checkedAt: new Date().toISOString() },
        slotSizes: {},
      }),
      captureSlideScreenshot: async () => ({
        width: 1920,
        height: 1080,
        mimeType: 'image/jpeg',
        base64Jpeg: '',
        slideLabel: '01',
      }),
      generateSlotImages: async () => ({ generated: 0, skippedUser: 0 }),
      generateSingleSlideFromSpec: async (p) => {
        singleCalls.push({ slideIndex: p.slideIndex, hasShowcaseRoute: Boolean(p.showcaseRoute) });
        if (p.showcaseRoute) {
          // Deliberately return a colliding slot ID (`p01-b1-media`) that `dedupeSlideImageSlotIds` will rewrite!
          const collidingHtml = walkthroughCompiled.sectionHtml.replace('id="p02-b1-media"', 'id="p01-b1-media"');
          return {
            sectionHtml: collidingHtml,
            showcase: walkthroughCompiled.showcase,
          };
        }
        // Slide 0 claims `p01-b1-media` first so Slide 1 MUST undergo slot-ID deduplication!
        return {
          sectionHtml: `<section data-layout="auto"><h2>${p.slideSpec.title}</h2><image-slot id="p01-b1-media" placeholder="示意图"></image-slot></section>`,
        };
      },
      // Providing generateSlidesBatchFromSpecs simulates Antigravity CLI micro-batch mode when concurrency <= 1
      generateSlidesBatchFromSpecs: async (p) => {
        microBatchCalls.push(p.items.map((it) => it.slideIndex));
        return new Map(
          p.items.map((it) => [
            it.slideIndex,
            { sectionHtml: `<section data-layout="auto"><h2>${it.slideSpec.title}</h2></section>` },
          ]),
        );
      },
    };

    let turn = 0;
    await runStudioAgent({
      host,
      mode: 'chat',
      batchWarmupStaggerMs: 0,
      userPrompt: '生成全部 4 页并复制第 2 页',
      onTurnUpdate: () => {},
      signal: new AbortController().signal,
      turnRunner: async () => {
        turn += 1;
        if (turn === 1) {
          return {
            text: '',
            thinking: '',
            toolCalls: [{ id: 'g1', name: 'generate_slides_batch', args: {} }],
          };
        }
        if (turn === 2) {
          return {
            text: '',
            thinking: '',
            toolCalls: [{ id: 'dup1', name: 'manage_slides', args: { action: 'duplicate', slideNumber: 2 } }],
          };
        }
        return { text: '已完成生成与复制。', thinking: '', toolCalls: [] };
      },
    });

    // 1. Micro-batch actually executed for adjacent non-showcase slides [2, 3], while showcase slide (index 1) was isolated!
    assert.ok(microBatchCalls.length >= 1, 'expected micro-batching to run on adjacent freeform slides');
    for (const batch of microBatchCalls) {
      assert.equal(batch.includes(1), false, 'Showcase slide index 1 must not be grouped into micro-batch HTML');
    }
    assert.ok(
      singleCalls.some((c) => c.slideIndex === 1 && c.hasShowcaseRoute),
      'Showcase slide index 1 must be routed to generateSingleSlideFromSpec with showcaseRoute',
    );

    // 2. Both Slide 2 (after colliding slot ID rewrite) and duplicated Slide 3 remain `ready`!
    const originalShowcaseSlide = project.slides[1];
    const duplicatedShowcaseSlide = project.slides[2];
    assert.ok(originalShowcaseSlide?.showcase);
    assert.ok(duplicatedShowcaseSlide?.showcase);
    assert.notEqual(originalShowcaseSlide.id, duplicatedShowcaseSlide.id);
    assert.doesNotMatch(originalShowcaseSlide.sectionHtml, /id="p01-b1-media"/);
    assert.equal(validateShowcaseComposition(originalShowcaseSlide, project)?.status, 'ready');
    assert.equal(validateShowcaseComposition(duplicatedShowcaseSlide, project)?.status, 'ready');

    // 3. Transient guest hover/selection attributes do not corrupt showcase validation
    const withHover = originalShowcaseSlide.sectionHtml.replace(
      'data-primitive-part="marker-1"',
      'data-primitive-part="marker-1" data-studio-hover="" data-studio-point-target=""',
    );
    assert.equal(
      validateShowcaseComposition({ sectionHtml: withHover, showcase: originalShowcaseSlide.showcase }, project)?.status,
      'ready',
    );
  } finally {
    await updateSettings({ concurrency: prevConcurrency }).catch(() => {});
    if (prevSettingsRoot === undefined) delete process.env.SETTINGS_TEST_ROOT;
    else process.env.SETTINGS_TEST_ROOT = prevSettingsRoot;
    if (prevStudioRoot === undefined) delete process.env.STUDIO_TEST_ROOT;
    else process.env.STUDIO_TEST_ROOT = prevStudioRoot;
    await rm(tmpSettingsDir, { recursive: true, force: true });
  }
});

test('manual screenshots link only verified targets to real steps, including a directly inspected CLI image', async () => {
  const project = makeShowcaseProject();
  const outline = project.outline!;
  const slideSpec = outline.slides[0];
  const asset = 'assets/settings.png';
  project.uploadedImages = [
    { id: 'logo', name: 'logo.png', assetRelPath: 'assets/logo.png', isLogo: true },
    { id: 'ui', name: 'settings.png', assetRelPath: asset, width: 1920, height: 1080 },
  ];
  const raw = { asset, regions: [
    { label: '验证保存', box: [0.74, 0.54, 0.056, 0.027] },
    { label: '测试', box: [0.75, 0.63, 0.046, 0.031] },
    { label: '坏坐标', box: [0.9, 0.1, 0.5, 0.05] },
  ] };
  assert.equal(readScreenshotBinding(raw, project, new Set()), undefined);
  assert.equal(readScreenshotBinding({ ...raw, asset: 'assets/logo.png' }, project, new Set(['assets/logo.png'])), undefined);
  const binding = readScreenshotBinding(raw, project, new Set([asset]));
  assert.ok(binding);
  assert.equal(binding.regions.length, 2);
  const steps = [{ num: 1, action: '点击【测试】' }, { num: 2, action: '关闭窗口' },
    { num: 3, action: '点【验证保存】按钮' }];
  assert.deepEqual(matchStepMarkers(steps, [...binding.regions, ...binding.regions]), []);
  assert.deepEqual(matchStepMarkers([{ num: 1, action: '点【测试全部】' }], binding.regions,
    [{ num: 1, label: '测试', regionIdx: 1 }]), [], 'a partial label cannot override the named button');
  slideSpec.screenshot = binding;
  const route = planShowcaseRoute(project, 0);
  assert.ok(route?.kind === 'walkthrough');
  assert.equal(route.media.asset, asset);
  const generated = await generateShowcaseSlideFromRoute({
    route, outline, slideIndex: 0, slideSpec, brief: project.brief,
    askJson: async (_, prompt) => {
      assert.match(prompt, /验证保存/);
      return { steps, chrome: 'clean', markers: [
        { num: 1, label: '验证保存', regionIdx: 0 },
        { num: 2, label: '关闭窗口', regionIdx: -1 },
      ] };
    },
  });
  const block = generated.showcase.spec.blocks[0];
  assert.ok(block.kind === 'ui-callout' && block.autoFocus);
  assert.deepEqual(block.markers.map(m => [m.num, m.label]), [[1, '测试'], [3, '验证保存']]);
  assert.match(generated.sectionHtml, /局部放大/);
  assert.equal(generated.sectionHtml.match(/data-showcase-crop=/g)?.length, 3);
  assert.doesNotMatch(generated.sectionHtml, /marker-2/);
  assertZeroRasterTriggerCss(generated.sectionHtml);
  const slide = { ...project.slides[0], ...generated };
  const sc = generated.showcase;
  const change = planShowcaseEdit(slide, {
    blockId: block.id, slideId: slide.id, revision: sc.revision, key: showcaseEditKey(sc.revision, sc.specKey, sc.themeKey),
    operations: [{ op: 'setAsset', asset: 'assets/other.png' }],
  }, project);
  assert.doesNotMatch(compileShowcasePage(makeSamplePage({ spec: change.spec })).sectionHtml, /data-showcase-crop|marker-/);
  assert.equal(block.markers.length, 2, 'editing a new version must leave the old one intact');
  const updated = planShowcaseEdit(slide, {
    blockId: 'b2', slideId: slide.id, revision: sc.revision, key: showcaseEditKey(sc.revision, sc.specKey, sc.themeKey),
    operations: [{ op: 'upsertStep', num: 1, action: '点击【重置】' }, { op: 'removeStep', num: 3 }],
  }, project);
  const updatedHtml = compileShowcasePage(makeSamplePage({ spec: updated.spec })).sectionHtml;
  assert.doesNotMatch(updatedHtml, /data-showcase-crop|marker-/);
  assert.match(updatedHtml, /点击【重置】/);
  delete slideSpec.screenshot;
  const plain = planShowcaseRoute(project, 0);
  assert.ok(plain?.kind === 'walkthrough');
  assert.equal(plain.media.asset, asset, 'do not use a logo as a screenshot');
  const fallback = await generateShowcaseSlideFromRoute({
    route: plain, outline, slideIndex: 0, slideSpec, brief: project.brief,
    askJson: async () => ({ steps, markers: [{ num: 1, label: '虚构', regionIdx: 0 }] }),
  });
  assert.doesNotMatch(fallback.sectionHtml, /data-showcase-crop|marker-/);
  assert.match(fallback.sectionHtml, /fit="contain"/);
});

test('screenshot crops and details stay aligned at every image edge and through portrait / landscape changes', () => {
  const block = makeWalkthroughSpec().blocks[0];
  assert.ok(block.kind === 'ui-callout');
  assert.equal(planScreenshotFocus(block, 982, 794), undefined);
  block.autoFocus = true;
  for (const [width, height] of [[2560, 1440], [1920, 1200], [1170, 2532], [920, 5800]]) {
    block.assetWidth = width;
    block.assetHeight = height;
    for (const x of [0, 0.42, 0.97]) {
      for (const y of [0, 0.67, 0.98]) {
        block.markers = [{ num: 1, label: '发送', box: [x, y, 0.03, 0.02] }];
        const focus: ScreenshotFocus = planScreenshotFocus(block, 982, 794)!;
        assert.ok(focus.overview.crop[2] < 1 || focus.overview.crop[3] < 1);
        assert.equal(focus.details.length, 1);
        const detail = focus.details[0];
        assert.ok(detail.magnification >= 1.5);
        assert.ok(detail.panel.x >= focus.overview.w || detail.panel.y - DETAIL_HEADER >= focus.overview.h);
        assert.ok(detail.panel.y - DETAIL_HEADER >= 0);
        assert.ok(detail.panel.x + detail.panel.w <= 982 && detail.panel.y + detail.panel.h <= 794);
        for (const [view, mark] of [[focus.overview, focus.markers[0]], [detail.view, detail.marker]] as const) {
          const [l, t, w, h] = view.crop;
          const [mx, my, mw, mh] = mark.box!;
          assert.ok(l >= 0 && t >= 0 && l + w <= 1.00001 && t + h <= 1.00001);
          assert.ok(mx >= -1e-5 && my >= -1e-5 && mx + mw <= 1.00001 && my + mh <= 1.00001);
          assert.ok(Math.abs(l + mx * w - x) < 1e-5 && Math.abs(t + my * h - y) < 1e-5);
          assert.ok(Math.abs(mw * w - 0.03) < 1e-5 && Math.abs(mh * h - 0.02) < 1e-5);
        }
      }
    }
  }
  assert.equal(planScreenshotFocus({ ...block, mediaType: 'video' }, 982, 794), undefined);
  assert.equal(planScreenshotFocus({ ...block, assetWidth: undefined }, 982, 794), undefined);
  assert.equal(planScreenshotFocus({ ...block, markers: [] }, 982, 794), undefined);
  const spec = makeWalkthroughSpec();
  spec.blocks[0] = block;
  assert.match(compileShowcasePage(makeSamplePage({ spec })).sectionHtml, /data-showcase-crop/);
  block.markers.push({ num: 2, label: '顶部', box: [0.12, 0.01, 0.05, 0.02] });
  assert.throws(() => compileShowcasePage(makeSamplePage({ spec })), /超长纵向截图/);
});

test('English walkthroughs retain their step labels, captions and notes in a Chinese UI', () => {
  const spec = makeWalkthroughSpec();
  spec.locale = 'en';
  const right = spec.blocks[1];
  assert.equal(right.kind, 'step-rail');
  right.steps = [{ num: 1, action: 'Click Sync', expected: 'Ready' }];
  right.notice = { tone: 'tip', text: 'Keep this window open.' };
  const { sectionHtml } = compileShowcasePage(makeSamplePage({ spec, chromeMode: 'compact' }));
  assert.match(sectionHtml, /data-label="Step 1"/);
  assert.match(sectionHtml, /Result · Ready/);
  assert.match(sectionHtml, /Tip · Keep this window open\./);
  assert.doesNotMatch(sectionHtml, /预期结果|提示：|操作提示条|窗口顶栏/);
});

test('showcase regression: step-rail notice CSS, roomy overflow guard, and detail magnification nowrap', () => {
  // 1. Non-roomy step-rail (non-autoFocus) must emit valid `margin-top:auto;` (never `autopx`).
  const standardSpec = makeWalkthroughSpec();
  const standardHtml = compileShowcasePage(makeSamplePage({ spec: standardSpec, chromeMode: 'compact' })).sectionHtml;
  assert.doesNotMatch(standardHtml, /margin-top:autopx/);
  assert.match(standardHtml, /data-primitive-part="notice"[^>]*style="[^"]*margin-top:auto;/);

  // 2. Roomy step-rail (autoFocus + <=3 concise steps, no title, fits budget) emits `margin-top:10px;` & `justify-content:safe center;`.
  const roomySpec = structuredClone(standardSpec);
  const left = roomySpec.blocks[0];
  const right = roomySpec.blocks[1];
  assert.ok(left.kind === 'ui-callout' && right.kind === 'step-rail');
  left.autoFocus = true;
  left.markers = [{ num: 1, label: '新建密钥', box: [0.78, 0.12, 0.03, 0.02], anchor: 'top-right' }];
  right.title = undefined;
  right.steps = [
    { num: 1, action: '点击【新建密钥】', expected: '弹出密钥创建弹窗' },
    { num: 2, action: '复制生成的密钥', expected: '状态变为已复制' },
  ];
  right.notice = { tone: 'tip', text: '密钥仅展示一次，请妥善保存。' };
  const roomyHtml = compileShowcasePage(makeSamplePage({ spec: roomySpec, chromeMode: 'compact' })).sectionHtml;
  assert.doesNotMatch(roomyHtml, /margin-top:autopx/);
  assert.match(roomyHtml, /data-primitive-part="notice"[^>]*style="[^"]*margin-top:10px;/);
  assert.match(roomyHtml, /justify-content:safe center;/);
  assert.match(roomyHtml, /flex:none;white-space:nowrap;[^>]*>局部放大 /);

  // 3. Adding a title or 3 steps with meta+notice disables roomy to prevent vertical overflow into the footer.
  const titledSpec = structuredClone(roomySpec);
  assert.ok(titledSpec.blocks[1].kind === 'step-rail');
  titledSpec.blocks[1].title = '操作步骤';
  const titledHtml = compileShowcasePage(makeSamplePage({ spec: titledSpec, chromeMode: 'compact' })).sectionHtml;
  assert.doesNotMatch(titledHtml, /justify-content:safe center;/);
  assert.match(titledHtml, /data-primitive-part="notice"[^>]*style="[^"]*margin-top:auto;/);

  const full3Spec = structuredClone(roomySpec);
  assert.ok(full3Spec.blocks[1].kind === 'step-rail');
  full3Spec.blocks[1].steps.push({ num: 3, action: '点击【验证连接】', menuPath: ['设置', '模型服务'], expected: '显示绿色连接成功' });
  const full3Html = compileShowcasePage(makeSamplePage({ spec: full3Spec, chromeMode: 'no-conclusion' })).sectionHtml;
  assert.doesNotMatch(full3Html, /justify-content:safe center;/);
  assert.match(full3Html, /data-primitive-part="notice"[^>]*style="[^"]*margin-top:auto;/);
});

test('showcase regression: matchStepMarkers handles Chinese quotes and used-region context, readScreenshotBinding normalizes & clones', () => {
  const project = makeShowcaseProject();
  project.uploadedImages = [
    { id: 'ui', name: 'settings.png', assetRelPath: 'assets/settings.png', width: 1920, height: 1080 },
  ];
  const rawBox: [number, number, number, number] = [0.2, 0.3, 0.1, 0.04];
  const bound = readScreenshotBinding(
    { asset: ' /assets/settings.png ', regions: [{ label: 'API Key', box: rawBox }] },
    project,
    new Set(['assets/settings.png']),
  );
  assert.ok(bound);
  assert.equal(bound.asset, 'assets/settings.png');
  rawBox[0] = 0.99;
  assert.equal(bound.regions[0].box[0], 0.2, 'readScreenshotBinding must clone box tuples');

  // 1. Chinese double quotes (“...”) around typed values must not block matching the real control.
  const regions = [
    { label: '设置', box: [0.05, 0.1, 0.08, 0.04] as [number, number, number, number] },
    { label: 'API Key', box: [0.3, 0.25, 0.18, 0.04] as [number, number, number, number] },
    { label: '保存', box: [0.8, 0.85, 0.08, 0.04] as [number, number, number, number] },
  ];
  const quotedSteps = [
    { num: 1, action: '点击【设置】打开系统配置' },
    { num: 2, action: '在【设置】页面中点击【API Key】' },
    { num: 3, action: '点击保存并确认出现“已保存”提示', menuPath: ['设置', '保存'] },
  ];
  const matched = matchStepMarkers(quotedSteps, regions);
  assert.deepEqual(
    matched.map((m) => [m.num, m.label]),
    [[1, '设置'], [2, 'API Key'], [3, '保存']],
  );

  // Also works when action uses “...” for typed text without 【】 brackets.
  const typedMatched = matchStepMarkers(
    [{ num: 1, action: '在 API Key 栏输入“sk-123456”并回车', menuPath: ['模型服务', 'API Key'] }],
    regions,
    [{ num: 1, label: 'API Key', regionIdx: 1 }],
  );
  assert.deepEqual(typedMatched.map((m) => [m.num, m.label]), [[1, 'API Key']]);

  // 2. Duplicate-label controls remain conservatively skipped when ambiguous without a disambiguating hint.
  const dupRegions = [
    { label: '确定', box: [0.2, 0.2, 0.08, 0.04] as [number, number, number, number] },
    { label: '确定', box: [0.7, 0.7, 0.08, 0.04] as [number, number, number, number] },
  ];
  const dupMatched = matchStepMarkers(
    [{ num: 1, action: '点击【确定】' }, { num: 2, action: '再次点击【确定】' }],
    dupRegions,
    [{ num: 1, label: '确定', regionIdx: 0 }],
  );
  assert.deepEqual(
    dupMatched.map((m) => [m.num, m.box]),
    [[1, [0.2, 0.2, 0.08, 0.04]]],
    'step 2 without disambiguating hint must not guess the second duplicate-label button',
  );
});

test('showcase regression: parseNormalizedBoxInput clamping, upsertStep manual marker preservation, stale screenshot fallback, and tall-asset edge cases', async () => {
  // 1. parseNormalizedBoxInput clamps edge boxes and 4-decimal rounding so usableTarget always passes.
  const project = makeShowcaseProject();
  const baseSpec = makeWalkthroughSpec();
  const b1 = baseSpec.blocks[0];
  assert.ok(b1.kind === 'ui-callout');
  b1.autoFocus = true;
  const compiled = compileShowcasePage(makeSamplePage({ spec: baseSpec }));
  const slide: StudioSlide = { ...project.slides[0], ...compiled };
  const sc = compiled.showcase;
  const key = showcaseEditKey(sc.revision, sc.specKey, sc.themeKey);

  const clampedEdit = planShowcaseEdit(
    slide,
    {
      slideNumber: 1,
      slideId: slide.id,
      blockId: 'b1',
      revision: sc.revision,
      key,
      operations: [
        { op: 'moveMarker', num: 1, box: [0.66665, 0.1, 0.33335, 0.1] },
        { op: 'moveMarker', num: 2, box: [-0.01, 0.85, 0.2, 0.2] },
      ],
    },
    project,
  );
  const clampedBlock = clampedEdit.spec.blocks[0];
  assert.ok(clampedBlock.kind === 'ui-callout');
  for (const m of clampedBlock.markers) {
    assert.ok(usableTarget(m.box), `clamped marker #${m.num} box ${JSON.stringify(m.box)} must satisfy usableTarget`);
  }
  const clampedHtml = compileShowcasePage(makeSamplePage({ spec: clampedEdit.spec })).sectionHtml;
  assert.match(clampedHtml, /data-showcase-crop=/);
  assert.match(clampedHtml, /marker-1/);
  assert.match(clampedHtml, /marker-2/);

  // 2. upsertStep preserves manually added markers (absent from visionSummary) and manually moved/relabeled markers.
  project.uploadedImages = [
    {
      id: 'img1',
      name: '01-api-settings.png',
      assetRelPath: 'assets/01-api-settings.png',
      width: 1600,
      height: 1000,
      visionSummary: {
        contentHash: 'h1',
        analyzedAt: new Date().toISOString(),
        screenTitle: '模型服务设置',
        visibleControls: ['保存', '新建密钥'],
        suggestedStepHint: '',
        candidateRegions: [
          { label: '保存', box: [0.1, 0.1, 0.08, 0.04] },
          { label: '新建密钥', box: [0.78, 0.12, 0.16, 0.08] },
        ],
      },
    },
  ];
  const manualSpec = structuredClone(baseSpec);
  assert.ok(manualSpec.blocks[0].kind === 'ui-callout' && manualSpec.blocks[1].kind === 'step-rail');
  manualSpec.blocks[0].autoFocus = true;
  manualSpec.blocks[0].markers = [
    { num: 1, label: '导出 PDF', box: [0.55, 0.45, 0.12, 0.05] }, // manual marker absent from visionSummary
    { num: 2, label: '保存配置', box: [0.11, 0.11, 0.09, 0.04] }, // manually moved & relabeled
  ];
  manualSpec.blocks[1].steps = [
    { num: 1, action: '点击【导出 PDF】' },
    { num: 2, action: '点击【保存配置】' },
  ];
  const manualCompiled = compileShowcasePage(makeSamplePage({ spec: manualSpec }));
  const manualSlide: StudioSlide = { ...project.slides[0], ...manualCompiled };
  const msc = manualCompiled.showcase;
  const mKey = showcaseEditKey(msc.revision, msc.specKey, msc.themeKey);

  const reworded = planShowcaseEdit(
    manualSlide,
    {
      slideNumber: 1,
      slideId: manualSlide.id,
      blockId: 'b2',
      revision: msc.revision,
      key: mKey,
      operations: [
        { op: 'upsertStep', num: 1, action: '点击【导出 PDF】生成交付文件', menuPath: ['文件', '导出 PDF'] },
        { op: 'upsertStep', num: 2, action: '点击保存配置并确认生效' },
      ],
    },
    project,
  );
  const preservedBlock = reworded.spec.blocks[0];
  assert.ok(preservedBlock.kind === 'ui-callout');
  assert.deepEqual(preservedBlock.markers[0], { num: 1, label: '导出 PDF', box: [0.55, 0.45, 0.12, 0.05] });
  assert.deepEqual(preservedBlock.markers[1], { num: 2, label: '保存配置', box: [0.11, 0.11, 0.09, 0.04] });

  // Switching Step 1 to a genuinely different control in visionSummary rebinds Marker 1 cleanly.
  const rebound = planShowcaseEdit(
    manualSlide,
    {
      slideNumber: 1,
      slideId: manualSlide.id,
      blockId: 'b2',
      revision: msc.revision,
      key: mKey,
      operations: [{ op: 'upsertStep', num: 1, action: '点击【新建密钥】创建 Token' }],
    },
    project,
  );
  const reboundBlock = rebound.spec.blocks[0];
  assert.ok(reboundBlock.kind === 'ui-callout');
  assert.equal(reboundBlock.markers[0].label, '新建密钥');

  // 3. Stale/deleted/logo-flagged spec.screenshot.asset falls back to matchBestMediaForSlide without applying stale regions.
  const staleProj = makeShowcaseProject();
  staleProj.uploadedImages = [
    { id: 'logo', name: 'logo.png', assetRelPath: 'assets/logo.png', isLogo: true, width: 400, height: 400 },
    { id: 'live', name: 'live.png', assetRelPath: 'assets/live.png', width: 1920, height: 1080 },
  ];
  staleProj.outline!.slides[0].screenshot = {
    asset: 'assets/deleted.png',
    regions: [{ label: '幽灵按钮', box: [0.1, 0.1, 0.1, 0.05] }],
  };
  const fallbackRoute = planShowcaseRoute(staleProj, 0);
  assert.ok(fallbackRoute?.kind === 'walkthrough');
  assert.equal(fallbackRoute.media.asset, 'assets/live.png');
  assert.equal(fallbackRoute.media.visionSummary, undefined, 'stale binding regions must not attach to fallback image');

  // 4. Tall video without explicit mediaType cannot bypass assertNotExtremeTallAsset; window-frame upgrade skips autoFocus for .mp4.
  assert.equal(isVideoAsset('assets/demo.mp4'), true);
  const tallVideoSpec = structuredClone(baseSpec);
  assert.ok(tallVideoSpec.blocks[0].kind === 'ui-callout');
  tallVideoSpec.blocks[0].asset = 'assets/tall-demo.mp4';
  tallVideoSpec.blocks[0].mediaType = undefined;
  tallVideoSpec.blocks[0].assetWidth = 900;
  tallVideoSpec.blocks[0].assetHeight = 2400;
  tallVideoSpec.blocks[0].autoFocus = true;
  tallVideoSpec.blocks[0].markers = [{ num: 1, label: '按钮', box: [0.2, 0.2, 0.1, 0.02] }];
  assert.throws(() => compileShowcasePage(makeSamplePage({ spec: tallVideoSpec })), (err: unknown) => {
    return err instanceof ShowcaseError && err.code === 'TALL_ASSET';
  });

  const videoFrameSpec: ShowcaseSpec = {
    version: SHOWCASE_RENDERER_VERSION,
    layout: 'split-7-5',
    blocks: [
      { id: 'b1', kind: 'window-frame', asset: 'assets/clip.mp4', assetWidth: 1600, assetHeight: 1000, chrome: 'macos' },
      { id: 'b2', kind: 'step-rail', steps: [{ num: 1, action: '播放演示' }] },
    ],
  };
  const vfCompiled = compileShowcasePage(makeSamplePage({ spec: videoFrameSpec }));
  const vfSlide: StudioSlide = { ...project.slides[0], ...vfCompiled };
  const vfEdit = planShowcaseEdit(
    vfSlide,
    {
      slideNumber: 1,
      slideId: vfSlide.id,
      blockId: 'b1',
      revision: vfCompiled.showcase.revision,
      key: showcaseEditKey(vfCompiled.showcase.revision, vfCompiled.showcase.specKey, vfCompiled.showcase.themeKey),
      operations: [{ op: 'upsertMarker', num: 1, label: '播放', box: [0.4, 0.4, 0.1, 0.1] }],
    },
    project,
  );
  assert.ok(vfEdit.spec.blocks[0].kind === 'ui-callout');
  assert.equal(vfEdit.spec.blocks[0].autoFocus, undefined);

  // 5. Removing the last marker on an existing tall-screenshot autoFocus slide throws actionable SPEC error (not cryptic TALL_ASSET).
  const tallSpec = structuredClone(baseSpec);
  assert.ok(tallSpec.blocks[0].kind === 'ui-callout' && tallSpec.blocks[1].kind === 'step-rail');
  tallSpec.blocks[0].assetWidth = 1000;
  tallSpec.blocks[0].assetHeight = 3000;
  tallSpec.blocks[0].autoFocus = true;
  tallSpec.blocks[0].markers = [{ num: 1, label: '保存', box: [0.2, 0.1, 0.1, 0.02] }];
  tallSpec.blocks[1].steps = [{ num: 1, action: '点击【保存】' }, { num: 2, action: '等待提示' }];
  const tallCompiled = compileShowcasePage(makeSamplePage({ spec: tallSpec }));
  const tallSlide: StudioSlide = { ...project.slides[0], ...tallCompiled };
  const tallKey = showcaseEditKey(
    tallCompiled.showcase.revision,
    tallCompiled.showcase.specKey,
    tallCompiled.showcase.themeKey,
  );
  assert.throws(
    () =>
      planShowcaseEdit(
        tallSlide,
        {
          slideNumber: 1,
          slideId: tallSlide.id,
          blockId: 'b1',
          revision: tallCompiled.showcase.revision,
          key: tallKey,
          operations: [{ op: 'removeMarker', num: 1 }],
        },
        project,
      ),
    (err: unknown) => err instanceof ShowcaseError && err.code === 'SPEC' && /至少需要保留 1 个有效标注框/.test(err.message),
  );
  assert.throws(
    () =>
      planShowcaseEdit(
        tallSlide,
        {
          slideNumber: 1,
          slideId: tallSlide.id,
          blockId: 'b2',
          revision: tallCompiled.showcase.revision,
          key: tallKey,
          operations: [{ op: 'removeStep', num: 1 }],
        },
        project,
      ),
    (err: unknown) => err instanceof ShowcaseError && err.code === 'SPEC' && /联动超长截图组件/.test(err.message),
  );

  // 6. generateShowcaseSlideFromRoute distinguishes 0-match tall manual screenshot from excessive vertical span.
  const tallRouteProj = makeShowcaseProject();
  tallRouteProj.uploadedImages = [
    {
      id: 'tall',
      name: 'tall.png',
      assetRelPath: 'assets/tall.png',
      width: 1000,
      height: 3000,
      visionSummary: {
        contentHash: 'ht',
        analyzedAt: new Date().toISOString(),
        screenTitle: '长设置页',
        visibleControls: ['新建密钥'],
        suggestedStepHint: '',
        candidateRegions: [{ label: '新建密钥', box: [0.2, 0.1, 0.1, 0.02] }],
      },
    },
  ];
  const tallRoute = planShowcaseRoute(tallRouteProj, 0);
  assert.ok(tallRoute?.kind === 'walkthrough');
  await assert.rejects(
    generateShowcaseSlideFromRoute({
      route: tallRoute,
      outline: tallRouteProj.outline!,
      slideIndex: 0,
      slideSpec: tallRouteProj.outline!.slides[0],
      brief: tallRouteProj.brief,
      askJson: async () => ({
        chrome: 'macos',
        windowTitle: '设置',
        steps: [{ num: 1, action: '点击【完全不存在的按钮】', menuPath: [], keys: [], expected: '' }],
        markers: [{ num: 1, label: '不存在', regionIdx: -1, anchor: 'top-left' }],
      }),
    }),
    (err: unknown) => err instanceof ShowcaseError && err.code === 'TALL_ASSET' && /未能将步骤与已识别控件匹配/.test(err.message),
  );
});

test('image-slot.js applies data-showcase-crop on async img load and sets dropEffect=none on dragover', async () => {
  const imageSlotSrc = await readFile(
    path.join(process.cwd(), 'resources/ppt-studio/runtime/image-slot.js'),
    'utf8',
  );
  type FakeImg = {
    src: string;
    naturalWidth: number;
    naturalHeight: number;
    complete: boolean;
    style: Record<string, string>;
    listeners: Record<string, Array<() => void>>;
    addEventListener: (ev: string, fn: () => void) => void;
    removeEventListener: () => void;
    setAttribute: (k: string, v: string) => void;
    getAttribute: (k: string) => string | null;
    removeAttribute: (k: string) => void;
  };
  type FakeSlotInstance = {
    id: string;
    clientWidth: number;
    clientHeight: number;
    _img: FakeImg;
    _view: { s: number; x: number; y: number };
    setAttribute: (k: string, v: string) => void;
    connectedCallback: () => void;
    handleEvent: (e: { type: string; preventDefault: () => void; stopPropagation: () => void; dataTransfer?: { dropEffect: string } }) => void;
  };
  let SlotCtor: (new () => FakeSlotInstance) | undefined;
  const fakeStateEl = { textContent: '{}' };
  const sandbox: Record<string, unknown> = {
    console,
    setTimeout,
    clearTimeout,
    URL,
    CustomEvent: class CustomEvent {
      type: string;
      detail: unknown;
      constructor(type: string, init?: { detail?: unknown }) {
        this.type = type;
        this.detail = init?.detail;
      }
    },
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
    fetch: () => Promise.resolve({ ok: false }),
    window: { omelette: { writeFile: () => Promise.resolve() } },
    document: {
      baseURI: 'studio://project/p1/deck/index.html',
      getElementById: (id: string) => (id === 'studio-image-slots-state' ? fakeStateEl : null),
      addEventListener: () => {},
      documentElement: { getAttribute: () => null },
    },
    HTMLElement: class {
      id = 'p01-b1-media';
      clientWidth = 400;
      clientHeight = 400;
      shadowRoot: unknown = null;
      private attrs = new Map<string, string>();
      attachShadow() {
        const makeEl = () => {
          const listeners: Record<string, Array<() => void>> = {};
          const attrMap = new Map<string, string>();
          return {
            style: {} as Record<string, string>,
            textContent: '',
            innerHTML: '',
            src: '',
            naturalWidth: 0,
            naturalHeight: 0,
            complete: false,
            listeners,
            addEventListener(ev: string, fn: () => void) {
              (listeners[ev] ??= []).push(fn);
            },
            removeEventListener() {},
            setAttribute(k: string, v: string) {
              attrMap.set(k, v);
              if (k === 'src') this.src = v;
            },
            getAttribute(k: string) {
              return attrMap.get(k) ?? (k === 'src' && this.src ? this.src : null);
            },
            removeAttribute(k: string) {
              attrMap.delete(k);
              if (k === 'src') this.src = '';
            },
            appendChild() {},
          };
        };
        const elements: Record<string, ReturnType<typeof makeEl>> = {
          '.frame': makeEl(),
          '.ring': makeEl(),
          '.frame img': makeEl(),
          '.frame video.vid': makeEl(),
          '.vbadge': makeEl(),
          '.vpause': makeEl(),
          '.empty': makeEl(),
          '.cap': makeEl(),
          '.sub': makeEl(),
          '.spill': makeEl(),
          '.ctl': makeEl(),
          '.credit': makeEl(),
          '.attr-error': makeEl(),
          '.ghost': makeEl(),
          input: makeEl(),
        };
        this.shadowRoot = {
          innerHTML: '',
          addEventListener: () => {},
          querySelector: (sel: string) => elements[sel] ?? makeEl(),
        };
        return this.shadowRoot;
      }
      addEventListener() {}
      removeEventListener() {}
      getAttribute(k: string) {
        return this.attrs.get(k) ?? null;
      }
      setAttribute(k: string, v: string) {
        this.attrs.set(k, v);
      }
      removeAttribute(k: string) {
        this.attrs.delete(k);
      }
      hasAttribute(k: string) {
        return this.attrs.has(k);
      }
      toggleAttribute(k: string, force?: boolean) {
        if (force) this.attrs.set(k, '');
        else this.attrs.delete(k);
      }
      closest() {
        return null;
      }
      dispatchEvent() {
        return true;
      }
    },
    customElements: {
      get: () => undefined,
      define: (_name: string, ctor: new () => FakeSlotInstance) => {
        SlotCtor = ctor;
      },
    },
  };
  vm.runInNewContext(imageSlotSrc, sandbox);
  assert.ok(SlotCtor);
  const slot = new SlotCtor();
  slot.setAttribute('src', 'assets/screen.png');
  slot.setAttribute('fit', 'contain');
  slot.setAttribute('shape', 'rect');
  slot.setAttribute('data-showcase-crop', '0.5,0.25,0.25,0.5');

  // Initial connect happens while naturalWidth/Height are still 0 (async decode pending).
  slot.connectedCallback();
  assert.deepEqual({ ...slot._view }, { s: 1, x: 0, y: 0 });

  // Image finishes decoding asynchronously and fires `load` with NO subsequent ResizeObserver/hover.
  slot._img.naturalWidth = 1600;
  slot._img.naturalHeight = 800;
  slot._img.complete = true;
  for (const fn of slot._img.listeners.load ?? []) fn();

  assert.equal(slot._view.s, 4);
  assert.equal(slot._view.x, -50);
  assert.equal(slot._view.y, 0);
  assert.equal(slot._img.style.width, '400%');
  assert.equal(slot._img.style.height, '200%');
  assert.equal(slot._img.style.left, '0%');
  assert.equal(slot._img.style.top, '50%');

  // Dragover on managed crop slot blocks drop and signals dropEffect = 'none'.
  let prevented = false;
  let stopped = false;
  const dt = { dropEffect: 'copy' };
  slot.handleEvent({
    type: 'dragover',
    preventDefault: () => { prevented = true; },
    stopPropagation: () => { stopped = true; },
    dataTransfer: dt,
  });
  assert.equal(prevented, true);
  assert.equal(stopped, true);
  assert.equal(dt.dropEffect, 'none');
});

test('new built-in playbooks: manifests, markdown, showcase routing, and slideOutlineSpecHash integration', async () => {
  const expectedPlaybooks = [
    {
      id: 'work-review',
      name: '工作汇报与经营复盘',
      defaultDeliveryMode: 'live-talk',
      defaultChromeMode: 'standard',
      requireConclusion: true,
      titleMaxChars: 16,
    },
    {
      id: 'industry-research',
      name: '行业研究与调研报告',
      defaultDeliveryMode: 'handout',
      defaultChromeMode: 'standard',
      requireConclusion: true,
      titleMaxChars: 18,
    },
    {
      id: 'keynote-speech',
      name: '主题演讲与大会 Keynote',
      defaultDeliveryMode: 'live-talk',
      defaultChromeMode: 'no-conclusion',
      requireConclusion: false,
      titleMaxChars: 12,
    },
    {
      id: 'tech-review',
      name: '技术方案与架构评审',
      defaultDeliveryMode: 'live-talk',
      defaultChromeMode: 'standard',
      requireConclusion: false,
      titleMaxChars: 16,
    },
  ] as const;

  const baseRoot = path.join(process.cwd(), 'resources/ppt-studio/playbooks');
  for (const exp of expectedPlaybooks) {
    const manifest = JSON.parse(await readFile(path.join(baseRoot, exp.id, 'manifest.json'), 'utf8')) as {
      id: string;
      version: number;
      name: string;
      summary: string;
      defaultDeliveryMode: string;
      defaultChromeMode: string;
      recommendedArchetypes: string[];
      copyPolicy: {
        requireConclusion: boolean;
        allowActionStepList: boolean;
        allowBreadcrumbArrows: boolean;
        titleMaxChars: number;
      };
    };
    const md = (await readFile(path.join(baseRoot, exp.id, 'playbook.md'), 'utf8')).trim();
    assert.equal(manifest.id, exp.id);
    assert.equal(manifest.version, 1);
    assert.equal(manifest.name, exp.name);
    assert.ok(manifest.summary.length >= 20);
    assert.equal(manifest.defaultDeliveryMode, exp.defaultDeliveryMode);
    assert.equal(manifest.defaultChromeMode, exp.defaultChromeMode);
    assert.ok(Array.isArray(manifest.recommendedArchetypes) && manifest.recommendedArchetypes.length >= 4);
    assert.equal(manifest.copyPolicy.requireConclusion, exp.requireConclusion);
    assert.equal(manifest.copyPolicy.allowActionStepList, false);
    assert.equal(manifest.copyPolicy.allowBreadcrumbArrows, false);
    assert.equal(manifest.copyPolicy.titleMaxChars, exp.titleMaxChars);
    assert.ok(md.includes(`\`${exp.id}\``) && md.length >= 300);
  }

  // 1. tech-review routes dashboard/flamegraph/console hero-feature screenshots into hero-window.
  const techProj = makeShowcaseProject();
  techProj.outline!.playbookId = 'tech-review';
  techProj.uploadedImages = [
    { id: 'dash', name: 'grafana.png', assetRelPath: 'assets/grafana.png', width: 1920, height: 1080 },
  ];
  techProj.outline!.slides[0] = {
    ...techProj.outline!.slides[0],
    archetype: 'hero-feature',
    chromeMode: undefined,
    conclusion: '',
    visualBrief: '展示 Grafana 监控面板 P99 延迟对比',
    pointsMarkdown: '- 读写分离后 P99 从 420ms 降至 65ms',
  };
  const techRoute = planShowcaseRoute(techProj, 0);
  assert.ok(techRoute?.kind === 'hero-window');
  assert.equal(techRoute.media.asset, 'assets/grafana.png');
  assert.equal(techRoute.chromeMode, 'no-conclusion');

  // 2. keynote-speech keeps atmospheric hero-feature photos freeform, while explicit UI screenshots route to hero-window.
  const keynoteProj = makeShowcaseProject();
  keynoteProj.outline!.playbookId = 'keynote-speech';
  keynoteProj.uploadedImages = [
    { id: 'bg', name: 'stage.png', assetRelPath: 'assets/stage.png', width: 1920, height: 1080 },
  ];
  keynoteProj.outline!.slides[0] = {
    ...keynoteProj.outline!.slides[0],
    archetype: 'hero-feature',
    chromeMode: undefined,
    conclusion: '',
    title: '好工具应该隐身',
    visualBrief: '全屏舞台光线摄影配极简大字主命题',
    pointsMarkdown: '- 让表达回到人本身',
  };
  assert.equal(planShowcaseRoute(keynoteProj, 0), undefined);
  keynoteProj.outline!.slides[0].visualBrief = '实机界面演示与产品截图特写';
  const keynoteScreenRoute = planShowcaseRoute(keynoteProj, 0);
  assert.ok(keynoteScreenRoute?.kind === 'hero-window');
  assert.equal(keynoteScreenRoute.chromeMode, 'no-conclusion');

  // 3. work-review & industry-research keep data-chart/comparison off showcase while allowing explicit bento-grid.
  for (const pbId of ['work-review', 'industry-research'] as const) {
    const p = makeShowcaseProject();
    p.outline!.playbookId = pbId;
    p.uploadedImages = [{ id: 'c', name: 'chart.png', assetRelPath: 'assets/chart.png', width: 1600, height: 1000 }];
    p.outline!.slides[0] = {
      ...p.outline!.slides[0],
      archetype: 'data-chart',
      visualBrief: '季度达成瀑布图与同比趋势',
      pointsMarkdown: '- 营收完成率 104%',
    };
    assert.equal(planShowcaseRoute(p, 0), undefined);
    p.outline!.slides[0].archetype = 'bento-grid';
    assert.equal(planShowcaseRoute(p, 0)?.kind, 'bento');
  }

  // 4. slideOutlineSpecHash stays distinct across all 4 new playbooks and default solution-pitch.
  const sampleSpec = techProj.outline!.slides[0];
  const hashes = new Set(
    ['solution-pitch', 'work-review', 'industry-research', 'keynote-speech', 'tech-review'].map((pbId) =>
      slideOutlineSpecHash('cobalt-white', sampleSpec, pbId),
    ),
  );
  assert.equal(hashes.size, 5, 'all 4 new playbooks must hash distinctly from solution-pitch and each other');
});

test('all built-in styles resolve structural cover/toc/chapter/closing layouts and extractSlotsFromSections falls back to placeholder on AI slots', () => {
  // 1. Every built-in style must expose standard structural layout IDs (no silent fallback on soft-glow-editorial).
  for (const styleId of BUILTIN_STYLE_IDS) {
    for (const structural of ['cover', 'toc', 'chapter', 'closing'] as const) {
      assert.equal(
        hasLayout(styleId, structural),
        true,
        `${styleId} must expose standard "${structural}" structural layout`,
      );
    }
  }

  // 2. soft-glow-editorial structural templates carry stripped AI <image-slot>s with prompts ready for pendingAiSlots.
  for (const lid of ['cover', 'chapter', 'closing'] as const) {
    const sec = extractLayoutSection('soft-glow-editorial', lid, { slotPrefix: 'p01' });
    const slots = extractSlotsFromSections([sec]);
    assert.equal(slots.length, 1, `soft-glow-editorial/${lid} must retain its AI <image-slot>`);
    assert.equal(slots[0].userSource, false);
    assert.equal(slots[0].src, '');
    assert.ok(slots[0].prompt.trim().length > 20);
  }

  // 3. Catalog metadata accurately reports image slots for soft-glow-editorial & cobalt-risograph.
  const catalogs = new Map(listStyleCatalogs().map((c) => [c.id, c]));
  const softGlow = catalogs.get('soft-glow-editorial');
  assert.ok(softGlow);
  for (const lid of ['cover', 'chapter', 'closing']) {
    const entry = softGlow.layouts.find((l) => l.id === lid);
    assert.ok(entry && entry.hasImageSlot && !/^无$/.test(entry.images), `soft-glow-editorial/${lid} metadata must reflect image slot`);
  }
  const riso = catalogs.get('cobalt-risograph');
  assert.ok(riso);
  for (const lid of ['editorial-intro', 'visual-split']) {
    const entry = riso.layouts.find((l) => l.id === lid);
    assert.ok(entry && entry.hasImageSlot && !/^无$/.test(entry.images), `cobalt-risograph/${lid} metadata must reflect image slot`);
  }

  // 4. extractSlotsFromSections falls back to explicit placeholder for promptless AI slots, never for user/video/no-placeholder slots.
  const extracted = extractSlotsFromSections([
    `<section data-label="P01 测试">` +
      `<image-slot id="s-explicit" placeholder="占位描述" data-prompt="Minimalist blue geometric cover"></image-slot>` +
      `<image-slot id="s-no-prompt" placeholder="科技感抽象背景图"></image-slot>` +
      `<image-slot id="s-blank-prompt" placeholder="温暖纸面光线插画" data-prompt="   "></image-slot>` +
      `<image-slot id="s-bare"></image-slot>` +
      `<image-slot id="s-user" data-source="user" placeholder="真实系统截图"></image-slot>` +
      `<image-slot id="s-video" media="video" placeholder="实机操作录屏"></image-slot>` +
      `<image-slot id="s-mp4" src="assets/demo.mp4" placeholder="演示视频"></image-slot>` +
      `</section>`,
  ]);
  const byId = new Map(extracted.map((s) => [s.slotId, s]));
  assert.equal(byId.get('s-explicit')?.prompt, 'Minimalist blue geometric cover');
  assert.equal(byId.get('s-no-prompt')?.prompt, '科技感抽象背景图');
  assert.equal(byId.get('s-blank-prompt')?.prompt, '温暖纸面光线插画');
  assert.equal(byId.get('s-bare')?.prompt, '', 'slot without placeholder or data-prompt must not use raw slotId as prompt');
  assert.equal(byId.get('s-user')?.prompt, '', 'data-source="user" slot must not inherit placeholder as AI prompt');
  assert.equal(byId.get('s-video')?.prompt, '', 'video slot must not inherit placeholder as AI prompt');
  assert.equal(byId.get('s-mp4')?.prompt, '', 'mp4 video slot must not inherit placeholder as AI prompt');
});
