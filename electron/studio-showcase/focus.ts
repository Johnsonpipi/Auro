/** Screenshot framing is always derived from the original pixels, including after edits and retheming. */
import { isValidNormalizedBox, type PixelRect } from './geometry';
import type { NormalizedBox, ShowcaseCalloutMarker, UiCalloutBlock } from './types';

type Target = ShowcaseCalloutMarker & { box: NormalizedBox };

interface View extends PixelRect {
  crop: NormalizedBox;
  scale: number;
}

export interface ScreenshotFocus {
  overview: View;
  markers: ShowcaseCalloutMarker[];
  details: Array<{ panel: PixelRect; view: View; marker: Target; magnification: number }>;
}

export function isVideoAsset(asset: string, mediaType?: 'image' | 'video'): boolean {
  return mediaType === 'video' || /\.(mp4|webm|mov)(\?|$)/i.test(asset);
}

export function usableTarget(box: unknown): box is NormalizedBox {
  return isValidNormalizedBox(box) && box[0] >= 0 && box[1] >= 0 &&
    box[0] + box[2] <= 1.00001 && box[1] + box[3] <= 1.00001;
}

function bounds(targets: Target[], width: number, height: number): PixelRect {
  const x = Math.min(...targets.map(m => m.box[0]));
  const y = Math.min(...targets.map(m => m.box[1]));
  const right = Math.max(...targets.map(m => m.box[0] + m.box[2]));
  const bottom = Math.max(...targets.map(m => m.box[1] + m.box[3]));
  return { x: x * width, y: y * height, w: (right - x) * width, h: (bottom - y) * height };
}

// Fit the requested scale around the target, sliding the viewport back inside the image at an edge.
// If one axis is letterboxed, it must cover the entire source on that axis.
function frame(slot: PixelRect, width: number, height: number, target: PixelRect, scale: number): View {
  const w = Math.min(1, slot.w / (width * scale));
  const h = Math.min(1, slot.h / (height * scale));
  const x = Math.max(0, Math.min(1 - w, (target.x + target.w / 2) / width - w / 2));
  const y = Math.max(0, Math.min(1 - h, (target.y + target.h / 2) / height - h / 2));
  return { ...slot, crop: [x, y, w, h], scale };
}

function relativeMarker(m: Target, view: View): Target {
  const [x, y, w, h] = view.crop;
  const [mx, my, mw, mh] = m.box;
  return { ...m, box: [(mx - x) / w, (my - y) / h, mw / w, mh / h] };
}

export const DETAIL_HEADER = 42;

export function planScreenshotFocus(block: UiCalloutBlock, stageW: number, stageH: number): ScreenshotFocus | undefined {
  const { assetWidth: width, assetHeight: height } = block;
  if (!block.autoFocus || isVideoAsset(block.asset, block.mediaType) ||
      !width || !height || !Number.isFinite(width + height) || width <= 0 || height <= 0) return;
  const targets = block.markers.filter((m): m is Target => usableTarget(m.box));
  if (!targets.length) return;

  const area = bounds(targets, width, height);
  const main = (w: number, h: number) => {
    const fit = Math.min(w / width, h / height);
    // Retain nearby menus/context, even on a page explaining just one tiny control.
    const limit = Math.max(fit * 1.8, Math.min(w / width, h / (width * 0.8)));
    const scale = Math.max(fit, Math.min(limit, (w - 128) / area.w, (h - 104) / area.h));
    return frame({ x: 0, y: 0, w, h }, width, height, area, scale);
  };
  let overview = main(stageW, stageH);
  const details: ScreenshotFocus['details'] = [];
  const candidates = targets
    .map(marker => ({ marker, rect: bounds([marker], width, height) }))
    .filter(({ rect }) => rect.h * overview.scale < 54 || rect.w * overview.scale < 76)
    .sort((a, b) => Math.min(a.rect.h, a.rect.w) - Math.min(b.rect.h, b.rect.w) || a.marker.num - b.marker.num);
  const gap = 16;
  const side = width / height < 0.9;
  const strip = Math.round(side ? stageW * 0.42 : stageH * 0.31);
  const reduced = side ? main(stageW - gap - strip, stageH) : main(stageW, stageH - gap - strip);
  // A detail is useful only if it is noticeably larger than the control on the main screenshot.
  // Retry with one wider view when a two-up strip cannot fit both controls.
  for (let count = Math.min(2, candidates.length); count > 0; count--) {
    const span = Math.floor(((side ? stageH : stageW) - gap * (count - 1)) / count);
    const w = side ? strip : span;
    const h = (side ? span : strip) - DETAIL_HEADER;
    const picks = candidates.map(item => ({
      ...item,
      scale: Math.min(reduced.scale * 4, (w - 48) / item.rect.w, (h - 36) / item.rect.h,
        Math.max(2, reduced.scale * 2.5, 84 / Math.min(item.rect.w, item.rect.h))),
    })).filter(item => item.scale >= reduced.scale * 1.5).slice(0, count);
    if (picks.length < count) continue;
    overview = reduced;
    picks.sort((a, b) => a.marker.num - b.marker.num).forEach(({ marker, rect, scale }, i) => {
      const x = side ? overview.w + gap : i * (span + gap);
      const y = (side ? i * (span + gap) : overview.h + gap) + DETAIL_HEADER;
      // Keep the detail tight so adjacent menu labels don't appear as clipped words.
      const pictureW = Math.ceil(rect.w * scale) + 24;
      const pictureH = Math.ceil(rect.h * scale) + 24;
      const view = frame({
        x: Math.round((w - pictureW) / 2), y: Math.round((h - pictureH) / 2),
        w: pictureW, h: pictureH,
      }, width, height, rect, scale);
      details.push({ panel: { x, y, w, h }, view, marker: relativeMarker(marker, view), magnification: scale / overview.scale });
    });
    break;
  }
  return {
    overview,
    markers: block.markers.map(m => usableTarget(m.box) ? relativeMarker({ ...m, box: m.box }, overview) : { ...m, box: undefined }),
    details,
  };
}
