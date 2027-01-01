/**
 * Deterministic HTML/CSS compiler for Studio Showcase primitives:
 * - `window-frame`: macOS / Windows / Browser / Clean window chrome wrapping `<image-slot fit="contain">`
 * - `ui-callout`: contained-screenshot dual-stroke highlight boxes + collision-free circular numbered badges
 * - `step-rail`: numbered step cards + `▸` menu breadcrumb chips + physical `<kbd>` keycaps + tip/warn notice
 * - `bento-showcase`: 12-column Bento grid (`hero-left-3`, `top-2-bottom-3`, `mosaic-4`) with embedded window frame
 *
 * Strictly adheres to `deck_export.js` zero-raster-patch constraints:
 * - Uniform 4-corner `border-radius` and uniform 4-side `border` on every rounded shape
 * - Zero `backdrop-filter`, zero CSS `clip-path`/`mask`, zero SVG `<text>`/`<filter>`
 * - Inherits active template dark/light palette and sharp (`0px`) vs rounded corner tokens
 */

import { tr, translateFor, type UiLocale } from '../i18n';
import { parseFragment, type DefaultTreeAdapterTypes } from 'parse5';
import {
  applySlideChromeModeToHtml,
  buildStandardPageShell,
  isDarkHexColor,
  isValidStyleId,
  resolveDeckThemeTokens,
  sanitizeSectionHtml,
} from '../ppt-styles';
import type { SlideChromeMode } from '../types';
import {
  CALLOUT_BADGE_SIZE,
  computeContainRect,
  projectNormalizedBox,
  inspectAssetAspectRatio,
  placeCalloutBadges,
  resolveShowcaseViewport,
  resolveWindowStageSize,
  windowChromeHeaderHeight,
} from './geometry';
import { DETAIL_HEADER, isVideoAsset, planScreenshotFocus, usableTarget, type ScreenshotFocus } from './focus';
import { showcaseDigest, showcaseEditKey, showcaseThemeKey, snapshotShowcase } from './snapshot';
import {
  SHOWCASE_BLOCK_NAMES,
  SHOWCASE_RENDERER_VERSION,
  ShowcaseError,
  TALL_ASSET_MAX_ASPECT,
  type BentoShowcaseBlock,
  type NormalizedBox,
  type ShowcaseBlock,
  type ShowcaseBentoCell,
  type ShowcasePage,
  type ShowcaseSpec,
  type StepRailBlock,
  type StudioShowcaseComposition,
  type UiCalloutBlock,
  type WindowChromeKind,
  type WindowFrameBlock,
} from './types';

const esc = (s: string) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

interface ShowcaseThemePalette {
  locale: UiLocale;
  isDark: boolean;
  bg: string;
  surface: string;
  ink: string;
  body: string;
  muted: string;
  line: string;
  accent: string;
  accentDeep: string;
  fontHeading: string;
  fontBody: string;
  radiusCard: number;
  radiusSm: number;
  radiusKbd: number;
  chromeBarBg: string;
  chromeStageBg: string;
  calloutFill: string;
  kbdFaceBg: string;
  kbdBorder: string;
  kbdBaseBg: string;
  chipBg: string;
  tipAccent: string;
  tipBg: string;
  tipBorder: string;
  warnAccent: string;
  warnBg: string;
  warnBorder: string;
}

function hexToRgba(hex: string, alpha: number): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return `rgba(37, 99, 235, ${alpha})`;
  const n = parseInt(m[1], 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function buildThemePalette(page: ShowcasePage): ShowcaseThemePalette {
  const tokens = resolveDeckThemeTokens(page.styleId, page.themeOverrides);
  const isDark = isDarkHexColor(tokens['--bg']);
  const rawRadius = parseInt(String(tokens['--radius-card'] ?? '12'), 10);
  const zeroRadius = Number.isFinite(rawRadius) && rawRadius <= 0;
  const radiusCard = zeroRadius ? 0 : Math.max(8, Math.min(24, Number.isFinite(rawRadius) ? rawRadius : 14));
  const radiusSm = zeroRadius ? 0 : Math.max(6, Math.round(radiusCard * 0.65));
  const radiusKbd = zeroRadius ? 0 : 6;
  const accent = tokens['--accent'] || '#2563EB';

  return {
    locale: page.spec.locale ?? 'zh-CN',
    isDark,
    bg: tokens['--bg'],
    surface: tokens['--surface'],
    ink: tokens['--ink'],
    body: tokens['--body'],
    muted: tokens['--muted'],
    line: tokens['--line'],
    accent,
    accentDeep: tokens['--accent-deep'] || accent,
    fontHeading: tokens['--font-heading'],
    fontBody: tokens['--font-body'],
    radiusCard,
    radiusSm,
    radiusKbd,
    chromeBarBg: isDark ? '#182030' : '#F1F5F9',
    chromeStageBg: isDark ? '#0D131F' : '#F8FAFC',
    calloutFill: hexToRgba(accent, isDark ? 0.18 : 0.11),
    kbdFaceBg: isDark ? '#1E293B' : '#FFFFFF',
    kbdBorder: isDark ? '#475569' : '#CBD5E1',
    kbdBaseBg: isDark ? '#0F172A' : '#94A3B8',
    chipBg: hexToRgba(accent, isDark ? 0.2 : 0.1),
    tipAccent: accent,
    tipBg: hexToRgba(accent, isDark ? 0.14 : 0.07),
    tipBorder: hexToRgba(accent, isDark ? 0.42 : 0.28),
    warnAccent: isDark ? '#F59E0B' : '#D97706',
    warnBg: isDark ? 'rgba(245, 158, 11, 0.15)' : 'rgba(217, 119, 6, 0.08)',
    warnBorder: isDark ? 'rgba(245, 158, 11, 0.45)' : 'rgba(217, 119, 6, 0.30)',
  };
}

function locateContentSlot(shellHtml: string): { startOffset: number; endOffset: number } {
  const fragment = parseFragment(shellHtml, { sourceCodeLocationInfo: true });
  const elements = fragment.childNodes.filter((n) => 'tagName' in n);
  const locations: { startOffset: number; endOffset: number }[] = [];
  function walk(node: DefaultTreeAdapterTypes.Node) {
    if ('tagName' in node && ['svg', 'template', 'style', 'script'].includes(node.tagName)) return;
    if ('attrs' in node && node.attrs.some((a) => a.name.startsWith('data-primitive-'))) {
      throw new ShowcaseError('SHELL', tr('页框模板中不能预置保留属性 data-primitive-*。'));
    }
    if ('data' in node && node.data.trim() === 'CONTENT_AREA' && node.sourceCodeLocation) {
      locations.push(node.sourceCodeLocation);
    }
    if ('childNodes' in node) node.childNodes.forEach(walk);
  }
  if (elements.length !== 1 || elements[0].tagName !== 'section') {
    throw new ShowcaseError('SHELL', tr('无效的页框 <section> 结构。'));
  }
  walk(elements[0]);
  if (locations.length !== 1) {
    throw new ShowcaseError('SHELL', tr('页框缺少唯一的 <!-- CONTENT_AREA --> 槽位。'));
  }
  return locations[0];
}

function assertNotExtremeTallAsset(params: {
  asset: string;
  assetWidth?: number;
  assetHeight?: number;
  allowTallAsset?: boolean;
  where: string;
}): void {
  if (params.allowTallAsset) return;
  const check = inspectAssetAspectRatio(params.assetWidth, params.assetHeight);
  if (check.isTall && check.ratio !== null) {
    throw new ShowcaseError(
      'TALL_ASSET',
      tr('{0}引用的截图（{1}，{2}×{3}，高宽比 {4} > {5}）属于超长纵向截图。整张塞入单页会缩成不可读细条，请拆分为 2～3 页按上下功能区域分段展示，或裁切局部区域后再放入窗口框。', params.where, params.asset, params.assetWidth, params.assetHeight, check.ratio, TALL_ASSET_MAX_ASPECT),
    );
  }
}

export function validateShowcaseSpec(spec: ShowcaseSpec): void {
  if (!spec || spec.version !== SHOWCASE_RENDERER_VERSION) {
    throw new ShowcaseError('SPEC', tr('无效的展示原语版本（期望 {0}）。', SHOWCASE_RENDERER_VERSION));
  }
  if (!['full', 'split-7-5', 'split-8-4', 'split-6-6'].includes(spec.layout)) {
    throw new ShowcaseError('SPEC', tr('不支持的展示原语布局：{0}。', String(spec.layout)));
  }
  if (!Array.isArray(spec.blocks) || spec.blocks.length === 0 || spec.blocks.length > 2) {
    throw new ShowcaseError('SPEC', tr('展示原语每页须包含 1～2 个顶层组件区块。'));
  }
  if (spec.layout === 'full' && spec.blocks.length !== 1) {
    throw new ShowcaseError('SPEC', tr('full 单栏布局仅允许包含 1 个顶层组件区块。'));
  }
  if (spec.layout !== 'full' && spec.blocks.length !== 2) {
    throw new ShowcaseError('SPEC', tr('{0} 双栏布局需要包含 2 个并列组件区块（如左侧窗口/打点 + 右侧步骤轨）。', spec.layout));
  }

  const seenIds = new Set<string>();
  for (const block of spec.blocks) {
    if (!block?.id || !/^[a-zA-Z][\w-]{0,31}$/.test(block.id)) {
      throw new ShowcaseError('SPEC', tr('组件 blockId "{0}" 格式无效。', String(block?.id)));
    }
    if (seenIds.has(block.id)) {
      throw new ShowcaseError('SPEC', tr('组件 blockId "{0}" 重复。', block.id));
    }
    seenIds.add(block.id);

    if (block.kind === 'window-frame' || block.kind === 'ui-callout') {
      if (!block.asset || typeof block.asset !== 'string' || !block.asset.trim()) {
        throw new ShowcaseError('SPEC', tr('{0}（{1}）缺少有效 asset 路径。', block.id, block.kind));
      }
      if (!['macos', 'windows', 'browser', 'clean'].includes(block.chrome)) {
        throw new ShowcaseError('SPEC', tr('{0} 的窗口外壳类型 "{1}" 不受支持。', block.id, String(block.chrome)));
      }
      if (block.kind === 'ui-callout') {
        if (!Array.isArray(block.markers) || block.markers.length > 8) {
          throw new ShowcaseError('SPEC', tr('{0}（ui-callout）序号锚点数量须在 0～8 之间。', block.id));
        }
        const nums = new Set<number>();
        for (const m of block.markers) {
          if (!Number.isInteger(m.num) || m.num < 1 || m.num > 12) {
            throw new ShowcaseError('SPEC', tr('ui-callout 序号 num={0} 须为 1..12 的整数。', String(m.num)));
          }
          if (nums.has(m.num)) {
            throw new ShowcaseError('SPEC', tr('ui-callout 存在重复序号 #{0}。', m.num));
          }
          nums.add(m.num);
        }
      }
      const boxes = block.kind === 'ui-callout' && block.autoFocus && !isVideoAsset(block.asset, block.mediaType)
        ? block.markers.map(m => m.box).filter(usableTarget) : [];
      // Long scroll captures are safe only when the entire task fits in a readable slice.
      const span = boxes.length
        ? Math.max(...boxes.map(b => b[1] + b[3])) - Math.min(...boxes.map(b => b[1])) : 1;
      const fitsSlice = !!block.assetWidth && !!block.assetHeight && span * block.assetHeight <= block.assetWidth * 1.4;
      assertNotExtremeTallAsset({
        asset: block.asset,
        assetWidth: block.assetWidth,
        assetHeight: block.assetHeight,
        allowTallAsset: block.allowTallAsset || fitsSlice,
        where: tr('组件 {0}', block.id),
      });
    } else if (block.kind === 'step-rail') {
      if (!Array.isArray(block.steps) || block.steps.length === 0 || block.steps.length > 6) {
        throw new ShowcaseError('SPEC', tr('{0}（step-rail）单页步骤条数须控制在 1～6 步以内，超出请拆页。', block.id));
      }
      for (const s of block.steps) {
        if (!Number.isInteger(s.num) || s.num < 1 || !String(s.action || '').trim()) {
          throw new ShowcaseError('SPEC', tr('{0} 存在缺少有效编号或操作描述的步骤项。', block.id));
        }
      }
    } else if (block.kind === 'bento-showcase') {
      if (!['hero-left-3', 'top-2-bottom-3', 'mosaic-4'].includes(block.preset)) {
        throw new ShowcaseError('SPEC', tr('不支持的 Bento 预设 "{0}"。', String(block.preset)));
      }
      if (!Array.isArray(block.cells) || block.cells.length < 2 || block.cells.length > 6) {
        throw new ShowcaseError('SPEC', tr('bento-showcase 单元格数量须在 2～6 之间。'));
      }
      block.cells.forEach((cell, idx) => {
        if (!String(cell.title || '').trim()) {
          throw new ShowcaseError('SPEC', tr('bento-showcase 第 {0} 格缺少标题。', idx + 1));
        }
        if (cell.asset) {
          assertNotExtremeTallAsset({
            asset: cell.asset,
            assetWidth: cell.assetWidth,
            assetHeight: cell.assetHeight,
            allowTallAsset: cell.allowTallAsset,
            where: tr('Bento 第 {0} 格', idx + 1),
          });
        }
      });
    } else {
      throw new ShowcaseError('SPEC', tr('未知的展示原语类型。'));
    }
  }
}

function renderWindowChromeHeader(params: {
  chrome: WindowChromeKind;
  windowTitle?: string;
  urlText?: string;
  palette: ShowcaseThemePalette;
}): string {
  const { chrome, windowTitle, urlText, palette } = params;
  if (chrome === 'clean') return '';
  const h = windowChromeHeaderHeight(chrome);
  // The exporter clips this solid fill to the window and keeps the separator as a native line.
  const barBase = `height:${h}px;padding:0 16px;display:flex;align-items:center;justify-content:space-between;background:${palette.chromeBarBg};border-bottom:1px solid ${palette.line};border-radius:0;box-sizing:border-box;flex-shrink:0;`;

  const dotsMac =
    `<div style="display:flex;align-items:center;gap:8px;flex-shrink:0;">` +
    `<div style="width:12px;height:12px;border-radius:999px;background:#FF5F56;"></div>` +
    `<div style="width:12px;height:12px;border-radius:999px;background:#FFBD2E;"></div>` +
    `<div style="width:12px;height:12px;border-radius:999px;background:#27C93F;"></div>` +
    `</div>`;

  if (chrome === 'browser') {
    const address = (urlText || windowTitle || 'app.workspace.local').trim();
    const pillBg = palette.isDark ? '#0F172A' : '#FFFFFF';
    return (
      `<div data-primitive-part="window-chrome" data-label="${translateFor(palette.locale, '浏览器窗口顶栏')}" style="${barBase}gap:16px;">` +
      dotsMac +
      `<div style="flex:1;max-width:560px;height:28px;padding:0 14px;display:flex;align-items:center;justify-content:center;background:${pillBg};border:1px solid ${palette.line};border-radius:${palette.radiusSm}px;box-sizing:border-box;overflow:hidden;">` +
      `<div data-showcase-text style="font:500 14px/1.2 ${palette.fontBody};color:${palette.muted};white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(address)}</div>` +
      `</div>` +
      `<div style="width:52px;flex-shrink:0;"></div>` +
      `</div>`
    );
  }

  if (chrome === 'windows') {
    const title = (windowTitle || '').trim();
    return (
      `<div data-primitive-part="window-chrome" data-label="${translateFor(palette.locale, 'Windows 窗口顶栏')}" style="${barBase}">` +
      `<div data-showcase-text style="font:600 15px/1.2 ${palette.fontBody};color:${palette.muted};white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(title || 'Application')}</div>` +
      `<div style="display:flex;align-items:center;gap:14px;flex-shrink:0;">` +
      `<div style="width:12px;height:2px;background:${palette.muted};"></div>` +
      `<div style="width:10px;height:10px;border:1.5px solid ${palette.muted};box-sizing:border-box;"></div>` +
      `<div style="font:600 15px/1 ${palette.fontBody};color:${palette.muted};">×</div>` +
      `</div>` +
      `</div>`
    );
  }

  // macOS default
  const title = (windowTitle || '').trim();
  return (
    `<div data-primitive-part="window-chrome" data-label="${translateFor(palette.locale, 'macOS 窗口顶栏')}" style="${barBase}">` +
    dotsMac +
    (title
      ? `<div data-showcase-text style="font:600 15px/1.2 ${palette.fontBody};color:${palette.muted};white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(title)}</div>`
      : `<div></div>`) +
    `<div style="width:52px;flex-shrink:0;"></div>` +
    `</div>`
  );
}

function renderMediaSlotHtml(params: {
  slotId: string;
  asset: string;
  mediaType?: 'image' | 'video';
  poster?: string;
  stageW: number;
  stageH: number;
  altLabel: string;
  crop?: NormalizedBox;
}): string {
  const { slotId, asset, mediaType, poster, stageW, stageH, altLabel } = params;
  const isVideo = isVideoAsset(asset, mediaType);
  const videoAttrs = isVideo
    ? ` media="video" autoplay="true" loop="true" muted="true"${poster ? ` poster="${esc(poster)}"` : ''}`
    : '';
  const cropAttr = params.crop ? ` data-showcase-crop="${params.crop.map(n => n.toFixed(8)).join(',')}" shape="rect"` : '';
  return `<image-slot id="${esc(slotId)}" src="${esc(asset)}" data-source="user" fit="contain" placeholder="${esc(altLabel)}"${videoAttrs}${cropAttr} style="width:${stageW}px;height:${stageH}px;display:block;border-radius:0;background:transparent;"></image-slot>`;
}

function renderFocusDetails(
  focus: ScreenshotFocus,
  block: WindowFrameBlock | UiCalloutBlock,
  slotId: string,
  palette: ShowcaseThemePalette,
): string {
  return focus.details.map(({ marker, panel, view, magnification }) => {
    const { x, y, w, h } = panel;
    const { crop } = view;
    const image = renderMediaSlotHtml({
      slotId: `${slotId}-zoom-${marker.num}`, asset: block.asset, stageW: view.w, stageH: view.h, crop,
      altLabel: translateFor(palette.locale, '局部放大 · {0}', marker.label),
    });
    const rect = projectNormalizedBox(marker.box,
      computeContainRect(block.assetWidth! * crop[2], block.assetHeight! * crop[3], view.w, view.h));
    const label = esc(marker.label);
    return (
      `<div data-primitive-part="marker-${marker.num}" data-label="${translateFor(palette.locale, '局部放大')} #${marker.num} · ${label}" style="position:absolute;left:${x}px;top:${y - DETAIL_HEADER}px;width:${w}px;height:${h + DETAIL_HEADER}px;background:${palette.surface};">` +
      `<div style="height:${DETAIL_HEADER}px;display:flex;align-items:center;gap:10px;padding:0 12px;background:${palette.surface};">` +
      `<div data-showcase-text style="width:28px;height:28px;flex:none;border-radius:999px;background:${palette.accent};color:#FFFFFF;text-align:center;font:700 17px/28px ${palette.fontHeading};">${marker.num}</div>` +
      `<div data-showcase-text style="flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:${palette.ink};font:700 20px/1.25 ${palette.fontHeading};">${label}</div>` +
      `<div data-showcase-text style="flex:none;white-space:nowrap;font:600 17px/1.25 ${palette.fontBody};color:${palette.body};">${translateFor(palette.locale, '局部放大')} ${magnification.toFixed(1)}×</div></div>` +
      `<div style="position:absolute;left:${view.x}px;top:${DETAIL_HEADER + view.y}px;">` + image +
      `<div style="position:absolute;left:${rect.x}px;top:${rect.y}px;width:${rect.w}px;height:${rect.h}px;border:3px solid ${palette.accent};box-sizing:border-box;border-radius:${palette.radiusSm ? 6 : 0}px;"></div></div></div>`
    );
  }).join('');
}

function renderWindowOrCalloutBlock(params: {
  block: WindowFrameBlock | UiCalloutBlock;
  slideIndex: number;
  slotWidth: number;
  slotHeight: number;
  hasCompanionStepRail: boolean;
  palette: ShowcaseThemePalette;
  warnings: string[];
}): string {
  const { block, slideIndex, slotWidth, slotHeight, hasCompanionStepRail, palette, warnings } = params;
  const hasCaption = Boolean(block.caption && block.caption.trim());

  const rawMarkers = block.kind === 'ui-callout' ? block.markers : [];
  const compose = (hasBoxlessLegend: boolean) => {
    const stage = resolveWindowStageSize({ slotWidth, slotHeight, chrome: block.chrome, hasCaption, hasBoxlessLegend });
    const focus = block.kind === 'ui-callout' ? planScreenshotFocus(block, stage.stageW, stage.stageH) : undefined;
    const view = focus?.overview;
    const mediaW = view?.w ?? stage.stageW;
    const mediaH = view?.h ?? stage.stageH;
    const placement = placeCalloutBadges({
      markers: focus?.markers ?? rawMarkers,
      assetWidth: view ? block.assetWidth! * view.crop[2] : block.assetWidth,
      assetHeight: view ? block.assetHeight! * view.crop[3] : block.assetHeight,
      stageW: mediaW, stageH: mediaH, keepTargetsClear: !!focus,
    });
    return { ...stage, focus, mediaW, mediaH, placement };
  };
  const first = compose(false);
  const showBoxlessLegend = first.placement.boxless.length > 0 && !hasCompanionStepRail;
  const { stageW, stageH, innerPad, focus, mediaW, mediaH, placement } = showBoxlessLegend ? compose(true) : first;

  if (placement.boxless.length > 0) {
    warnings.push(
      tr('组件 {0} 中序号 {1} 缺少可靠归一化坐标或原图尺寸，已安全降级为无框纯净截图模式。', block.id, placement.boxless.map((m) => `#${m.num}`).join(tr('、'))),
    );
  }

  const shadowCss =
    block.shadow !== false && !palette.isDark
      ? 'box-shadow:0 12px 28px rgba(15, 23, 42, 0.08);'
      : '';

  const outerStyle =
    `width:${slotWidth}px;height:${slotHeight}px;display:flex;flex-direction:column;background:${palette.surface};` +
    `border:1px solid ${palette.line};border-radius:${palette.radiusCard}px;overflow:hidden;box-sizing:border-box;${shadowCss}`;

  const headerHtml = renderWindowChromeHeader({
    chrome: block.chrome,
    windowTitle: block.windowTitle,
    urlText: block.urlText,
    palette,
  });

  const padNum = String(slideIndex + 1).padStart(2, '0');
  const slotId = `p${padNum}-${block.id}-media`;
  const mediaHtml = renderMediaSlotHtml({
    slotId,
    asset: block.asset,
    mediaType: block.mediaType,
    poster: block.poster,
    stageW: mediaW,
    stageH: mediaH,
    crop: focus?.overview.crop,
    altLabel: block.windowTitle || block.caption || translateFor(palette.locale, SHOWCASE_BLOCK_NAMES[block.kind]),
  });

  // Render dual-stroke high-contrast highlight boxes + circular numbered badges
  // Note: NO box-shadow on unfilled highlight boxes so deck_export.js exports 100% native PPTX rects + ellipses!
  const hlOuterRadius = palette.radiusSm === 0 ? 0 : 8;
  const hlInnerRadius = palette.radiusSm === 0 ? 0 : 6;

  const overlaysHtml = placement.placed
    .map((m) => {
      const partAttr = `data-primitive-part="marker-${m.num}" data-label="${esc(translateFor(palette.locale, '序号标注 #{0} · {1}', m.num, m.label))}"`;
      const outerBox =
        `<div ${partAttr} style="position:absolute;left:${m.highlight.x - 2}px;top:${m.highlight.y - 2}px;` +
        `width:${m.highlight.w + 4}px;height:${m.highlight.h + 4}px;border:2px solid #FFFFFF;` +
        `border-radius:${hlOuterRadius}px;box-sizing:border-box;">` +
        `<div style="width:100%;height:100%;border:2.5px solid ${palette.accent};background:${palette.calloutFill};` +
        `border-radius:${hlInnerRadius}px;box-sizing:border-box;"></div>` +
        `</div>`;

      const badgeBox =
        `<div ${partAttr} style="position:absolute;left:${m.badge.x}px;top:${m.badge.y}px;` +
        `width:${CALLOUT_BADGE_SIZE}px;height:${CALLOUT_BADGE_SIZE}px;border-radius:999px;` +
        `background:${palette.accent};border:2px solid #FFFFFF;display:flex;align-items:center;justify-content:center;box-sizing:border-box;">` +
        `<div data-showcase-text style="font:700 16px/1 ${palette.fontHeading};color:#FFFFFF;">${m.num}</div>` +
        `</div>`;

      return outerBox + badgeBox;
    })
    .join('');

  const stageWrapHtml =
    `<div style="flex:1;min-height:0;padding:${innerPad}px;display:flex;align-items:center;justify-content:center;background:${palette.chromeStageBg};box-sizing:border-box;">` +
    `<div data-showcase-stage="${esc(block.id)}" style="position:relative;width:${stageW}px;height:${stageH}px;flex-shrink:0;">` +
    mediaHtml +
    overlaysHtml +
    (focus ? renderFocusDetails(focus, block, slotId, palette) : '') +
    `</div>` +
    `</div>`;

  const legendHtml = showBoxlessLegend
    ? `<div style="height:42px;padding:0 16px;display:flex;align-items:center;gap:16px;background:${palette.surface};border-top:1px solid ${palette.line};border-radius:0;box-sizing:border-box;overflow:hidden;">` +
      placement.boxless
        .slice(0, 4)
        .map(
          (m) =>
            `<div data-primitive-part="marker-${m.num}" data-label="${esc(translateFor(palette.locale, '序号标注 #{0} · {1}', m.num, m.label))}" style="display:flex;align-items:center;gap:6px;flex-shrink:0;">` +
            `<div style="width:22px;height:22px;border-radius:999px;background:${palette.accent};display:flex;align-items:center;justify-content:center;">` +
            `<div data-showcase-text style="font:700 13px/1 ${palette.fontHeading};color:#FFFFFF;">${m.num}</div>` +
            `</div>` +
            `<div data-showcase-text style="font:600 14px/1.2 ${palette.fontBody};color:${palette.body};">${esc(m.label)}</div>` +
            `</div>`,
        )
        .join('') +
      `</div>`
    : '';

  const captionHtml = hasCaption
    ? `<div style="height:36px;padding:0 16px;display:flex;align-items:center;justify-content:center;background:${palette.surface};border-top:1px solid ${palette.line};border-radius:0;box-sizing:border-box;">` +
      `<div data-showcase-text style="font:500 14px/1.2 ${palette.fontBody};color:${palette.muted};white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(block.caption!.trim())}</div>` +
      `</div>`
    : '';

  return (
    `<div data-primitive-id="${esc(block.id)}" data-primitive-kind="${block.kind}" data-label="${esc(translateFor(palette.locale, SHOWCASE_BLOCK_NAMES[block.kind]))}" style="${outerStyle}">` +
    headerHtml +
    stageWrapHtml +
    legendHtml +
    captionHtml +
    `</div>`
  );
}

function renderKbdKeycap(keyLabel: string, palette: ShowcaseThemePalette): string {
  // Stacked uniform rounded boxes: outer base gives authentic 2px mechanical bottom rim while keeping
  // 100% uniform 4-corner radius & uniform 4-side border -> native PowerPoint shapes (`patch === 0`)!
  return (
    `<div style="display:inline-flex;padding-bottom:2px;background:${palette.kbdBaseBg};border-radius:${palette.radiusKbd}px;">` +
    `<div style="padding:3px 9px;background:${palette.kbdFaceBg};border:1px solid ${palette.kbdBorder};border-radius:${palette.radiusKbd}px;display:flex;align-items:center;justify-content:center;box-sizing:border-box;">` +
    `<div data-showcase-text style="font:700 14px/1.1 'SFMono-Regular',Consolas,'Liberation Mono',Menlo,monospace;color:${palette.ink};">${esc(keyLabel)}</div>` +
    `</div>` +
    `</div>`
  );
}

function renderStepRailBlock(params: {
  block: StepRailBlock;
  manualFocus: boolean;
  slotWidth: number;
  slotHeight: number;
  palette: ShowcaseThemePalette;
}): string {
  const { block, slotWidth, slotHeight, palette } = params;
  const dense = block.steps.length >= 5;
  const noticeText = block.notice?.text?.trim() ?? '';
  const hasMetaCount = block.steps.filter(
    (s) =>
      (Array.isArray(s.menuPath) && s.menuPath.some((p) => p.trim())) ||
      (Array.isArray(s.keys) && s.keys.some((k) => k.trim())),
  ).length;
  const roomy =
    params.manualFocus &&
    !block.title?.trim() &&
    block.steps.length <= 3 &&
    slotHeight >= 760 &&
    slotWidth >= 680 &&
    noticeText.length <= 48 &&
    (block.steps.length < 3 || !noticeText || hasMetaCount === 0) &&
    block.steps.every(
      (s) =>
        s.action.length <= 38 &&
        (s.expected?.length ?? 0) <= 27 &&
        (s.menuPath?.join(' ▸ ').length ?? 0) <= 24 &&
        (s.keys?.join('').length ?? 0) <= 12,
    );
  const badgeSize = roomy ? 40 : 30;
  const cardPad = roomy ? '23px 24px' : dense ? '12px 16px' : '16px 20px';
  const stepGap = roomy ? 22 : dense ? 10 : 14;
  const actionFontSize = roomy ? 27 : dense ? 18 : 20;

  const titleHtml = block.title?.trim()
    ? `<div data-showcase-text style="font:700 24px/1.25 ${palette.fontHeading};color:${palette.ink};margin-bottom:2px;">${esc(block.title.trim())}</div>`
    : '';

  const stepsHtml = block.steps
    .map((step) => {
      const hasMenu = Array.isArray(step.menuPath) && step.menuPath.some((p) => p.trim());
      const hasKeys = Array.isArray(step.keys) && step.keys.some((k) => k.trim());
      const hasMetaRow = hasMenu || hasKeys;

      const menuHtml = hasMenu
        ? `<div style="padding:4px 10px;background:${palette.chipBg};border-radius:${palette.radiusSm}px;display:inline-flex;align-items:center;">` +
          `<div data-showcase-text style="font:600 14px/1.2 ${palette.fontBody};color:${palette.accent};">${esc(
            step.menuPath!.map((s) => s.trim()).filter(Boolean).join(' ▸ '),
          )}</div>` +
          `</div>`
        : '';

      const keysHtml = hasKeys
        ? `<div style="display:inline-flex;align-items:center;gap:6px;">` +
          step
            .keys!.map((k) => k.trim())
            .filter(Boolean)
            .map((k, idx) =>
              (idx > 0
                ? `<div style="font:600 13px/1 ${palette.fontBody};color:${palette.muted};">+</div>`
                : '') + renderKbdKeycap(k, palette),
            )
            .join('') +
          `</div>`
        : '';

      const metaRowHtml = hasMetaRow
        ? `<div style="display:flex;flex-wrap:wrap;align-items:center;gap:10px;margin-top:6px;">${menuHtml}${keysHtml}</div>`
        : '';

      const expectedHtml = step.expected?.trim()
        ? `<div data-showcase-text style="font:400 ${roomy ? 21 : 15}px/1.35 ${palette.fontBody};color:${roomy ? palette.body : palette.muted};margin-top:${roomy ? 12 : 6}px;">${esc(translateFor(palette.locale, '预期结果：{0}', step.expected.trim()))}</div>`
        : '';

      return (
        `<div data-primitive-part="step-${step.num}" data-label="${esc(translateFor(palette.locale, '步骤 {0}', step.num))}" style="padding:${cardPad};background:${palette.surface};border:1px solid ${palette.line};border-radius:${palette.radiusCard}px;display:flex;align-items:flex-start;gap:14px;box-sizing:border-box;">` +
        `<div style="width:${badgeSize}px;height:${badgeSize}px;border-radius:999px;background:${palette.accent};display:flex;align-items:center;justify-content:center;flex-shrink:0;margin-top:2px;">` +
        `<div data-showcase-text style="font:700 ${roomy ? 21 : 15}px/1 ${palette.fontHeading};color:#FFFFFF;">${step.num}</div>` +
        `</div>` +
        `<div style="flex:1;min-width:0;display:flex;flex-direction:column;">` +
        `<div data-showcase-text style="font:600 ${actionFontSize}px/1.35 ${palette.fontBody};color:${palette.ink};">${esc(step.action.trim())}</div>` +
        metaRowHtml +
        expectedHtml +
        `</div>` +
        `</div>`
      );
    })
    .join('');

  // Keep the accent a solid child so it can follow the outer corners as an editable shape.
  const noticeHtml = block.notice?.text?.trim()
    ? (() => {
        const isWarn = block.notice!.tone === 'warn';
        const stripColor = isWarn ? palette.warnAccent : palette.tipAccent;
        const bgColor = isWarn ? palette.warnBg : palette.tipBg;
        const borderColor = isWarn ? palette.warnBorder : palette.tipBorder;
        const notice = translateFor(palette.locale, isWarn ? '注意：{0}' : '提示：{0}', block.notice!.text.trim());
        return (
          `<div data-primitive-part="notice" data-label="${isWarn ? translateFor(palette.locale, '防坑警告条') : translateFor(palette.locale, '操作提示条')}" style="margin-top:${roomy ? '10px' : 'auto'};background:${bgColor};border:1px solid ${borderColor};border-radius:${palette.radiusSm}px;display:flex;align-items:stretch;overflow:hidden;box-sizing:border-box;">` +
          `<div style="width:6px;background:${stripColor};border-radius:0;flex-shrink:0;"></div>` +
          `<div style="padding:12px 16px;flex:1;min-width:0;">` +
          `<div data-showcase-text style="font:600 ${roomy ? 19 : 15}px/1.4 ${palette.fontBody};color:${palette.ink};">${esc(notice)}</div>` +
          `</div>` +
          `</div>`
        );
      })()
    : '';

  return (
    `<div data-primitive-id="${esc(block.id)}" data-primitive-kind="step-rail" data-label="${esc(translateFor(palette.locale, SHOWCASE_BLOCK_NAMES['step-rail']))}" style="width:${slotWidth}px;height:${slotHeight}px;display:flex;flex-direction:column;${roomy ? 'justify-content:safe center;' : ''}gap:${stepGap}px;min-width:0;min-height:0;box-sizing:border-box;">` +
    titleHtml +
    stepsHtml +
    noticeHtml +
    `</div>`
  );
}

interface BentoCellBox {
  colSpan: number;
  rowSpan: number;
  width: number;
  height: number;
}

function resolveBentoCellBoxes(
  block: BentoShowcaseBlock,
  totalW: number,
  totalH: number,
): BentoCellBox[] {
  const gap = 24;
  const colUnit = (totalW - gap * 11) / 12;
  const spanW = (cols: number) => Math.round(colUnit * cols + gap * (cols - 1));
  const count = block.cells.length;

  if (block.preset === 'hero-left-3') {
    const rightRows = Math.max(1, count - 1);
    const heroW = spanW(7);
    const sideW = totalW - gap - heroW;
    const sideH = Math.floor((totalH - gap * (rightRows - 1)) / rightRows);
    const boxes: BentoCellBox[] = [{ colSpan: 7, rowSpan: rightRows, width: heroW, height: totalH }];
    for (let i = 1; i < count; i += 1) {
      boxes.push({
        colSpan: 5,
        rowSpan: 1,
        width: sideW,
        height: i === count - 1 ? totalH - (sideH + gap) * (rightRows - 1) : sideH,
      });
    }
    return boxes;
  }

  if (block.preset === 'top-2-bottom-3' && count >= 5) {
    const topH = Math.round((totalH - gap) * 0.54);
    const botH = totalH - gap - topH;
    const topLeftW = spanW(7);
    const topRightW = totalW - gap - topLeftW;
    const botW = Math.floor((totalW - gap * 2) / 3);
    return [
      { colSpan: 7, rowSpan: 1, width: topLeftW, height: topH },
      { colSpan: 5, rowSpan: 1, width: topRightW, height: topH },
      { colSpan: 4, rowSpan: 1, width: botW, height: botH },
      { colSpan: 4, rowSpan: 1, width: botW, height: botH },
      { colSpan: 4, rowSpan: 1, width: totalW - (botW + gap) * 2, height: botH },
      ...block.cells.slice(5).map(() => ({ colSpan: 4, rowSpan: 1, width: botW, height: botH })),
    ];
  }

  // mosaic-4 (or generic 2-row balanced grid)
  const topCount = Math.ceil(count / 2);
  const botCount = count - topCount;
  const rowCount = botCount > 0 ? 2 : 1;
  const topH = rowCount === 2 ? Math.floor((totalH - gap) / 2) : totalH;
  const botH = totalH - gap - topH;
  const boxes: BentoCellBox[] = [];

  if (count === 4 && block.preset === 'mosaic-4') {
    const w7 = spanW(7);
    const w5 = totalW - gap - w7;
    return [
      { colSpan: 7, rowSpan: 1, width: w7, height: topH },
      { colSpan: 5, rowSpan: 1, width: w5, height: topH },
      { colSpan: 5, rowSpan: 1, width: w5, height: botH },
      { colSpan: 7, rowSpan: 1, width: w7, height: botH },
    ];
  }

  for (let i = 0; i < topCount; i += 1) {
    const cols = Math.floor(12 / topCount);
    const w = Math.floor((totalW - gap * (topCount - 1)) / topCount);
    boxes.push({ colSpan: cols, rowSpan: 1, width: w, height: topH });
  }
  for (let i = 0; i < botCount; i += 1) {
    const cols = Math.floor(12 / botCount);
    const w = Math.floor((totalW - gap * (botCount - 1)) / botCount);
    boxes.push({ colSpan: cols, rowSpan: 1, width: w, height: botH });
  }
  return boxes;
}

function renderBentoCell(params: {
  cell: ShowcaseBentoCell;
  cellIndex: number;
  box: BentoCellBox;
  blockId: string;
  slideIndex: number;
  palette: ShowcaseThemePalette;
}): string {
  const { cell, cellIndex, box, blockId, slideIndex, palette } = params;
  const partAttr = `data-primitive-part="cell-${cellIndex + 1}" data-label="${esc(translateFor(palette.locale, '特性卡片 {0} · {1}', cellIndex + 1, cell.title))}"`;
  const hasMedia = Boolean(cell.asset && cell.asset.trim());
  const pad = hasMedia ? 20 : 26;

  const tagHtml = cell.tag?.trim()
    ? `<div style="align-self:flex-start;padding:4px 10px;background:${palette.chipBg};border-radius:${palette.radiusSm}px;margin-bottom:8px;">` +
      `<div data-showcase-text style="font:700 13px/1.1 ${palette.fontBody};color:${palette.accent};">${esc(cell.tag.trim())}</div>` +
      `</div>`
    : '';

  const metricHtml = cell.metric?.trim()
    ? `<div data-showcase-text style="font:800 ${box.height >= 340 ? 48 : 38}px/1.1 ${palette.fontHeading};color:${palette.accent};margin-bottom:8px;">${esc(cell.metric.trim())}</div>`
    : '';

  const titleSize = hasMedia && box.height >= 420 ? 26 : 22;
  const headHtml =
    `<div style="display:flex;flex-direction:column;flex-shrink:0;">` +
    tagHtml +
    metricHtml +
    `<div data-showcase-text style="font:700 ${titleSize}px/1.25 ${palette.fontHeading};color:${palette.ink};">${esc(cell.title.trim())}</div>` +
    (cell.caption?.trim()
      ? `<div data-showcase-text style="font:400 16px/1.4 ${palette.fontBody};color:${palette.muted};margin-top:6px;">${esc(cell.caption.trim())}</div>`
      : '') +
    `</div>`;

  let embeddedWindowHtml = '';
  if (hasMedia) {
    const chrome: WindowChromeKind = cell.chrome ?? 'macos';
    const headerReserve = cell.tag ? 128 : 102;
    const winW = Math.max(180, box.width - pad * 2 - 2);
    const winH = Math.max(140, box.height - pad * 2 - headerReserve);
    const chromeH = windowChromeHeaderHeight(chrome);
    const innerPad = 8;
    const stageW = Math.max(140, winW - 2 - innerPad * 2);
    const stageH = Math.max(100, winH - 2 - chromeH - innerPad * 2);
    const padNum = String(slideIndex + 1).padStart(2, '0');
    const slotId = `p${padNum}-${blockId}-c${cellIndex + 1}`;

    embeddedWindowHtml =
      `<div style="margin-top:auto;width:${winW}px;height:${winH}px;display:flex;flex-direction:column;background:${palette.chromeStageBg};border:1px solid ${palette.line};border-radius:${palette.radiusSm}px;overflow:hidden;box-sizing:border-box;">` +
      renderWindowChromeHeader({
        chrome,
        windowTitle: cell.windowTitle,
        urlText: cell.urlText,
        palette,
      }) +
      `<div style="flex:1;min-height:0;padding:${innerPad}px;display:flex;align-items:center;justify-content:center;box-sizing:border-box;">` +
      renderMediaSlotHtml({
        slotId,
        asset: cell.asset!.trim(),
        mediaType: cell.mediaType,
        poster: cell.poster,
        stageW,
        stageH,
        altLabel: cell.title,
      }) +
      `</div>` +
      `</div>`;
  }

  const gridPlacement =
    box.rowSpan > 1
      ? `grid-column:span ${box.colSpan};grid-row:span ${box.rowSpan};`
      : `grid-column:span ${box.colSpan};`;

  return (
    `<div ${partAttr} style="${gridPlacement}padding:${pad}px;background:${palette.surface};border:1px solid ${palette.line};border-radius:${palette.radiusCard}px;display:flex;flex-direction:column;gap:12px;min-width:0;min-height:0;overflow:hidden;box-sizing:border-box;">` +
    headHtml +
    embeddedWindowHtml +
    `</div>`
  );
}

function renderBentoShowcaseBlock(params: {
  block: BentoShowcaseBlock;
  slideIndex: number;
  slotWidth: number;
  slotHeight: number;
  palette: ShowcaseThemePalette;
}): string {
  const { block, slideIndex, slotWidth, slotHeight, palette } = params;
  const boxes = resolveBentoCellBoxes(block, slotWidth, slotHeight);
  const rightRows =
    block.preset === 'hero-left-3'
      ? Math.max(1, block.cells.length - 1)
      : block.cells.length > Math.ceil(block.cells.length / 2)
        ? 2
        : 1;
  const rowTemplate =
    block.preset === 'top-2-bottom-3' && block.cells.length >= 5
      ? '54fr 46fr'
      : `repeat(${rightRows}, minmax(0, 1fr))`;

  return (
    `<div data-primitive-id="${esc(block.id)}" data-primitive-kind="bento-showcase" data-label="${esc(translateFor(palette.locale, SHOWCASE_BLOCK_NAMES['bento-showcase']))}" style="width:${slotWidth}px;height:${slotHeight}px;display:grid;grid-template-columns:repeat(12, minmax(0, 1fr));grid-template-rows:${rowTemplate};gap:24px;min-width:0;min-height:0;box-sizing:border-box;">` +
    block.cells
      .map((cell, idx) =>
        renderBentoCell({
          cell,
          cellIndex: idx,
          box: boxes[idx] ?? boxes[boxes.length - 1],
          blockId: block.id,
          slideIndex,
          palette,
        }),
      )
      .join('') +
    `</div>`
  );
}

export function resolveShowcaseChromeMode(page: Pick<ShowcasePage, 'chromeMode' | 'conclusion'>): SlideChromeMode {
  if (page.chromeMode) return page.chromeMode;
  return (page.conclusion || '').trim() ? 'standard' : 'no-conclusion';
}

export function compileShowcasePage(page: ShowcasePage): {
  sectionHtml: string;
  showcase: StudioShowcaseComposition;
} {
  if (!isValidStyleId(page.styleId)) {
    throw new ShowcaseError('SHELL', tr('无效的模板风格 ID：{0}', page.styleId));
  }
  validateShowcaseSpec(page.spec);

  const effectiveChromeMode = resolveShowcaseChromeMode(page);
  const effectiveConclusion = effectiveChromeMode === 'standard' ? page.conclusion : '';
  const palette = buildThemePalette(page);
  const viewport = resolveShowcaseViewport(page.spec.layout, effectiveChromeMode);
  const warnings: string[] = [];

  const hasCompanionStepRail = page.spec.blocks.some((b) => b.kind === 'step-rail');

  const blocksHtml = page.spec.blocks
    .map((block: ShowcaseBlock, idx: number) => {
      const colW = viewport.columnWidths[idx] ?? viewport.columnWidths[0];
      const colH = viewport.bodyHeight;
      if (block.kind === 'window-frame' || block.kind === 'ui-callout') {
        return renderWindowOrCalloutBlock({
          block,
          slideIndex: page.slideIndex,
          slotWidth: colW,
          slotHeight: colH,
          hasCompanionStepRail,
          palette,
          warnings,
        });
      }
      if (block.kind === 'step-rail') {
        return renderStepRailBlock({
          block,
          manualFocus: page.spec.blocks.some(b => b.kind === 'ui-callout' && b.autoFocus),
          slotWidth: colW,
          slotHeight: colH,
          palette,
        });
      }
      return renderBentoShowcaseBlock({
        block,
        slideIndex: page.slideIndex,
        slotWidth: colW,
        slotHeight: colH,
        palette,
      });
    })
    .join('');

  const revision = page.revision ?? 1;
  const key = showcaseEditKey(revision, showcaseDigest(page.spec), showcaseThemeKey(page));

  const gridColumnsCss = viewport.columnWidths.map((w) => `${w}px`).join(' ');
  const rootHtml =
    `<div data-primitive-root="showcase" data-primitive-layout="${page.spec.layout}" data-primitive-revision="${revision}" data-primitive-key="${key}" ` +
    `style="display:grid;grid-template-columns:${gridColumnsCss};grid-template-rows:${viewport.bodyHeight}px;gap:${viewport.gap}px;width:${viewport.bodyWidth}px;height:${viewport.bodyHeight}px;align-self:center;min-width:0;min-height:0;box-sizing:border-box;color:${palette.ink};font-family:${palette.fontBody};">` +
    blocksHtml +
    `</div>`;

  const rawShell =
    page.shellHtml ??
    buildStandardPageShell(page.styleId, page.slideIndex, page.totalSlides, {
      chapter: page.chapter,
      title: page.title,
      conclusion: effectiveConclusion,
      brandName: page.brandName,
      projectName: page.projectName,
      chromeMode: effectiveChromeMode,
      language: palette.locale,
    });
  const shell = applySlideChromeModeToHtml(rawShell, {
    chromeMode: effectiveChromeMode,
    hasConclusion: Boolean(effectiveConclusion.trim()),
  });
  const slot = locateContentSlot(shell);
  const sectionHtml = sanitizeSectionHtml(
    shell.slice(0, slot.startOffset) + rootHtml + shell.slice(slot.endOffset),
  );
  const showcase = snapshotShowcase({ ...page, revision }, sectionHtml, warnings);
  return { sectionHtml, showcase };
}
