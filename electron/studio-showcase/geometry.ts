/**
 * Deterministic 1920×1080 geometry & `object-fit: contain` coordinate projection
 * for Studio Showcase visual primitives.
 */

import type { SlideChromeMode } from '../types';
import {
  TALL_ASSET_MAX_ASPECT,
  type CalloutBadgeAnchor,
  type NormalizedBox,
  type ShowcaseCalloutMarker,
  type ShowcaseLayout,
  type WindowChromeKind,
} from './types';

export interface PixelRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface ContainedImageRect extends PixelRect {
  scale: number;
}

export interface PlacedCalloutMarker {
  num: number;
  label: string;
  anchor: CalloutBadgeAnchor;
  /** Highlight rectangle in stage pixel coordinates. */
  highlight: PixelRect;
  /** Circular badge (`32×32`) top-left & size in stage pixel coordinates. */
  badge: PixelRect;
}

export interface CalloutPlacementResult {
  placed: PlacedCalloutMarker[];
  /** Markers degraded to boxless mode (no `box`, invalid `box`, or unknown image dimensions). */
  boxless: ShowcaseCalloutMarker[];
  /** True when at least one badge had to shift anchor corner to avoid colliding with another badge. */
  reanchoredCount: number;
}

export interface ShowcaseViewportMetrics {
  bodyWidth: number;
  bodyHeight: number;
  gap: number;
  columnWidths: number[];
}

export const CALLOUT_BADGE_SIZE = 32;
const MIN_HIGHLIGHT_W = 28;
const MIN_HIGHLIGHT_H = 22;
const STAGE_EDGE_PAD = 4;
const BADGE_COLLISION_PAD = 6;

const ALL_ANCHORS: readonly CalloutBadgeAnchor[] = [
  'top-left',
  'top-right',
  'bottom-left',
  'bottom-right',
];

/**
 * Compute deterministic 1920×1080 content area width, height, and column pixel widths
 * based on `ShowcaseLayout` and `SlideChromeMode`.
 */
export function resolveShowcaseViewport(
  layout: ShowcaseLayout,
  chromeMode: SlideChromeMode = 'no-conclusion',
): ShowcaseViewportMetrics {
  // Standard 1920px canvas minus 80px horizontal shell padding on left & right = 1760px
  const bodyWidth = 1760;
  const bodyHeight =
    chromeMode === 'compact'
      ? 820
      : chromeMode === 'no-conclusion'
        ? 768
        : 684;
  const gap = 32;

  if (layout === 'full') {
    return { bodyWidth, bodyHeight, gap, columnWidths: [bodyWidth] };
  }

  const avail = bodyWidth - gap;
  if (layout === 'split-7-5') {
    const left = Math.round((avail * 7) / 12);
    return { bodyWidth, bodyHeight, gap, columnWidths: [left, avail - left] };
  }
  if (layout === 'split-8-4') {
    const left = Math.round((avail * 8) / 12);
    return { bodyWidth, bodyHeight, gap, columnWidths: [left, avail - left] };
  }
  // split-6-6
  const half = Math.floor(avail / 2);
  return { bodyWidth, bodyHeight, gap, columnWidths: [half, avail - half] };
}

export function windowChromeHeaderHeight(chrome: WindowChromeKind): number {
  if (chrome === 'clean') return 0;
  if (chrome === 'browser') return 46;
  return 40;
}

/**
 * Compute exact inner stage pixel dimensions `(stageW, stageH)` inside a `window-frame` or `ui-callout` card.
 */
export function resolveWindowStageSize(params: {
  slotWidth: number;
  slotHeight: number;
  chrome: WindowChromeKind;
  hasCaption?: boolean;
  hasBoxlessLegend?: boolean;
  innerPad?: number;
}): { stageW: number; stageH: number; innerPad: number } {
  const innerPad = params.innerPad ?? 12;
  const borderTotal = 2; // 1px outer border on each side
  const headerH = windowChromeHeaderHeight(params.chrome);
  const captionH = params.hasCaption ? 36 : 0;
  const legendH = params.hasBoxlessLegend ? 42 : 0;

  const stageW = Math.max(160, Math.round(params.slotWidth - borderTotal - innerPad * 2));
  const stageH = Math.max(
    120,
    Math.round(params.slotHeight - borderTotal - headerH - captionH - legendH - innerPad * 2),
  );
  return { stageW, stageH, innerPad };
}

/**
 * Check whether an image/video frame exceeds the tall-screenshot aspect ratio threshold (`H / W > 1.8`).
 */
export function inspectAssetAspectRatio(
  assetWidth?: number,
  assetHeight?: number,
): { isTall: boolean; ratio: number | null } {
  if (
    typeof assetWidth !== 'number' ||
    typeof assetHeight !== 'number' ||
    !Number.isFinite(assetWidth) ||
    !Number.isFinite(assetHeight) ||
    assetWidth <= 0 ||
    assetHeight <= 0
  ) {
    return { isTall: false, ratio: null };
  }
  const ratio = Number((assetHeight / assetWidth).toFixed(3));
  return { isTall: ratio > TALL_ASSET_MAX_ASPECT, ratio };
}

/**
 * Exact `object-fit: contain` (centered `50% 50%`) rendered image rectangle within `(slotW, slotH)`.
 */
export function computeContainRect(
  imgW: number,
  imgH: number,
  slotW: number,
  slotH: number,
): ContainedImageRect {
  if (!(imgW > 0) || !(imgH > 0) || !(slotW > 0) || !(slotH > 0)) {
    throw new Error(`Invalid dimensions for contain rect: img=(${imgW}x${imgH}), slot=(${slotW}x${slotH})`);
  }
  const scale = Math.min(slotW / imgW, slotH / imgH);
  const w = Number((imgW * scale).toFixed(2));
  const h = Number((imgH * scale).toFixed(2));
  const x = Number(((slotW - w) / 2).toFixed(2));
  const y = Number(((slotH - h) / 2).toFixed(2));
  return { x, y, w, h, scale };
}

/**
 * Validate whether a candidate normalized box `[nx, ny, nw, nh]` has usable `[0, 1]` coordinates.
 */
export function isValidNormalizedBox(box: unknown): box is NormalizedBox {
  if (!Array.isArray(box) || box.length !== 4) return false;
  const [nx, ny, nw, nh] = box;
  if (![nx, ny, nw, nh].every((v) => typeof v === 'number' && Number.isFinite(v))) return false;
  if (nw <= 0.002 || nh <= 0.002) return false;
  if (nx < -0.02 || ny < -0.02 || nx >= 0.995 || ny >= 0.995) return false;
  if (nw > 1.02 || nh > 1.02) return false;
  return true;
}

/**
 * Map a normalized `[nx, ny, nw, nh]` box onto the contained image pixel rectangle `(x0, y0, wr, hr)`.
 * Ensures small icons/buttons get at least `28×22px` highlight visibility without drifting outside the image.
 */
export function projectNormalizedBox(
  box: NormalizedBox,
  containRect: PixelRect,
): PixelRect {
  const nx = Math.max(0, Math.min(0.99, box[0]));
  const ny = Math.max(0, Math.min(0.99, box[1]));
  const nw = Math.max(0.005, Math.min(1 - nx, box[2]));
  const nh = Math.max(0.005, Math.min(1 - ny, box[3]));

  const rawX = containRect.x + nx * containRect.w;
  const rawY = containRect.y + ny * containRect.h;
  const rawW = nw * containRect.w;
  const rawH = nh * containRect.h;

  const cx = rawX + rawW / 2;
  const cy = rawY + rawH / 2;
  const w = Math.min(containRect.w, Math.max(MIN_HIGHLIGHT_W, rawW));
  const h = Math.min(containRect.h, Math.max(MIN_HIGHLIGHT_H, rawH));

  const minX = containRect.x;
  const maxX = containRect.x + containRect.w - w;
  const minY = containRect.y;
  const maxY = containRect.y + containRect.h - h;

  const x = Math.round(Math.max(minX, Math.min(maxX, cx - w / 2)));
  const y = Math.round(Math.max(minY, Math.min(maxY, cy - h / 2)));
  return {
    x,
    y,
    w: Math.round(w),
    h: Math.round(h),
  };
}

function candidateBadgeRect(
  highlight: PixelRect,
  anchor: CalloutBadgeAnchor,
  stageW: number,
  stageH: number,
  overlap = 14,
): PixelRect {
  const s = CALLOUT_BADGE_SIZE;
  let rawX = highlight.x - overlap;
  let rawY = highlight.y - overlap;

  if (anchor === 'top-right') {
    rawX = highlight.x + highlight.w - (s - overlap);
    rawY = highlight.y - overlap;
  } else if (anchor === 'bottom-left') {
    rawX = highlight.x - overlap;
    rawY = highlight.y + highlight.h - (s - overlap);
  } else if (anchor === 'bottom-right') {
    rawX = highlight.x + highlight.w - (s - overlap);
    rawY = highlight.y + highlight.h - (s - overlap);
  }

  const x = Math.round(Math.max(STAGE_EDGE_PAD, Math.min(stageW - s - STAGE_EDGE_PAD, rawX)));
  const y = Math.round(Math.max(STAGE_EDGE_PAD, Math.min(stageH - s - STAGE_EDGE_PAD, rawY)));
  return { x, y, w: s, h: s };
}

function rectIntersectionArea(a: PixelRect, b: PixelRect, pad = 0): number {
  const ax1 = a.x - pad;
  const ay1 = a.y - pad;
  const ax2 = a.x + a.w + pad;
  const ay2 = a.y + a.h + pad;

  const bx1 = b.x;
  const by1 = b.y;
  const bx2 = b.x + b.w;
  const by2 = b.y + b.h;

  const ix = Math.max(0, Math.min(ax2, bx2) - Math.max(ax1, bx1));
  const iy = Math.max(0, Math.min(ay2, by2) - Math.max(ay1, by1));
  return ix * iy;
}

/**
 * Project valid markers onto `(stageW, stageH)` and place numbered circular badges
 * using 4-direction collision avoidance (`top-left`, `top-right`, `bottom-left`, `bottom-right`).
 * Markers without reliable coordinates or when image dimensions are unknown safely degrade to `boxless`.
 */
export function placeCalloutBadges(params: {
  markers: ShowcaseCalloutMarker[];
  assetWidth?: number;
  assetHeight?: number;
  stageW: number;
  stageH: number;
  keepTargetsClear?: boolean;
}): CalloutPlacementResult {
  const { markers, assetWidth, assetHeight, stageW, stageH } = params;
  const hasImageDims =
    typeof assetWidth === 'number' &&
    typeof assetHeight === 'number' &&
    Number.isFinite(assetWidth) &&
    Number.isFinite(assetHeight) &&
    assetWidth > 0 &&
    assetHeight > 0;

  if (!hasImageDims) {
    return {
      placed: [],
      boxless: [...markers],
      reanchoredCount: 0,
    };
  }

  const containRect = computeContainRect(assetWidth!, assetHeight!, stageW, stageH);
  const validItems: { marker: ShowcaseCalloutMarker; highlight: PixelRect }[] = [];
  const boxless: ShowcaseCalloutMarker[] = [];

  for (const marker of markers) {
    if (!isValidNormalizedBox(marker.box)) {
      boxless.push(marker);
      continue;
    }
    validItems.push({
      marker,
      highlight: projectNormalizedBox(marker.box, containRect),
    });
  }

  const placed: PlacedCalloutMarker[] = [];
  let reanchoredCount = 0;

  for (let i = 0; i < validItems.length; i += 1) {
    const { marker, highlight } = validItems[i];
    const preferred: CalloutBadgeAnchor = ALL_ANCHORS.includes(marker.anchor as CalloutBadgeAnchor)
      ? (marker.anchor as CalloutBadgeAnchor)
      : 'top-left';
    const orderedAnchors: CalloutBadgeAnchor[] = [
      preferred,
      ...ALL_ANCHORS.filter((a) => a !== preferred),
    ];

    let bestAnchor = preferred;
    let bestBadge = candidateBadgeRect(highlight, preferred, stageW, stageH);
    let bestPenalty = Number.POSITIVE_INFINITY;

    // Small screenshot controls should not disappear underneath their own number.
    const choices = params.keepTargetsClear
      ? [27, CALLOUT_BADGE_SIZE + 2].flatMap(overlap => orderedAnchors.map(anchor => ({ anchor, overlap })))
      : orderedAnchors.map(anchor => ({ anchor, overlap: 14 }));
    for (const { anchor, overlap } of choices) {
      const cand = candidateBadgeRect(highlight, anchor, stageW, stageH, overlap);
      let penalty = anchor === preferred ? 0 : 1;
      if (params.keepTargetsClear) {
        penalty += rectIntersectionArea(cand, highlight) * 4 + (overlap > 27 ? 120 : 0);
      }

      // Heavy penalty for overlapping any already placed badge
      for (const prev of placed) {
        const badgeOverlap = rectIntersectionArea(cand, prev.badge, BADGE_COLLISION_PAD);
        if (badgeOverlap > 0) {
          penalty += 10000 + badgeOverlap * 10;
        }
      }

      // Moderate penalty for covering the center of ANOTHER marker's highlight box
      for (let j = 0; j < validItems.length; j += 1) {
        if (j === i) continue;
        const other = validItems[j].highlight;
        const otherCenter: PixelRect = {
          x: other.x + other.w * 0.25,
          y: other.y + other.h * 0.25,
          w: Math.max(8, other.w * 0.5),
          h: Math.max(8, other.h * 0.5),
        };
        const centerOverlap = rectIntersectionArea(cand, otherCenter, 2);
        if (centerOverlap > 0) {
          penalty += 500 + centerOverlap;
        }
      }

      if (penalty < bestPenalty) {
        bestPenalty = penalty;
        bestAnchor = anchor;
        bestBadge = cand;
        if (penalty <= 1) break;
      }
    }

    // Final deterministic nudge if all 4 corners still collide (e.g. identical boxes)
    let guard = 0;
    while (
      guard < 6 &&
      placed.some((prev) => rectIntersectionArea(bestBadge, prev.badge, 4) > 0)
    ) {
      const shiftX = ((guard % 2 === 0 ? 1 : -1) * (CALLOUT_BADGE_SIZE + 6)) * Math.ceil((guard + 1) / 2);
      const nx = Math.round(
        Math.max(STAGE_EDGE_PAD, Math.min(stageW - CALLOUT_BADGE_SIZE - STAGE_EDGE_PAD, bestBadge.x + shiftX)),
      );
      if (nx !== bestBadge.x) {
        bestBadge = { ...bestBadge, x: nx };
      } else {
        const ny = Math.round(
          Math.max(
            STAGE_EDGE_PAD,
            Math.min(stageH - CALLOUT_BADGE_SIZE - STAGE_EDGE_PAD, bestBadge.y + CALLOUT_BADGE_SIZE + 6),
          ),
        );
        bestBadge = { ...bestBadge, y: ny };
      }
      guard += 1;
    }

    if (bestAnchor !== preferred) {
      reanchoredCount += 1;
    }

    placed.push({
      num: marker.num,
      label: marker.label,
      anchor: bestAnchor,
      highlight,
      badge: bestBadge,
    });
  }

  return { placed, boxless, reanchoredCount };
}
