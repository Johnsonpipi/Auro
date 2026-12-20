import type { SlideSource } from './types';

// Shared by the main process, the prep window, and the fullscreen stage player.
// Hidden slides are left out of the exported PDF, so page numbers shift after each one.
export function pdfPageFor(slides: SlideSource[], slide: SlideSource): number | null {
  if (slide.hidden) return null;
  return slides.filter((s) => s.index <= slide.index && !s.hidden).length;
}

export function visibleSlideNumbers(total: number, hiddenSlides?: readonly number[]): number[] {
  const safeTotal = Math.max(1, Math.round(total || 1));
  const hidden = new Set(hiddenSlides ?? []);
  const out: number[] = [];
  for (let i = 1; i <= safeTotal; i++) {
    if (!hidden.has(i)) out.push(i);
  }
  return out;
}

// Resolves a 1-based original slide number to the nearest visible slide (searching `direction`
// first, then the opposite direction). Falls back to the clamped number if all slides are hidden.
export function resolveVisibleStageSlide(
  target: number,
  total: number,
  hiddenSlides?: readonly number[],
  direction: 1 | -1 = 1,
): number {
  const safeTotal = Math.max(1, Math.round(total || 1));
  const clamped = Math.max(1, Math.min(safeTotal, Math.round(target || 1)));
  if (!hiddenSlides?.length) return clamped;
  const hidden = new Set(hiddenSlides);
  if (!hidden.has(clamped)) return clamped;

  const stepDir = direction >= 0 ? 1 : -1;
  for (let i = clamped + stepDir; i >= 1 && i <= safeTotal; i += stepDir) {
    if (!hidden.has(i)) return i;
  }
  for (let i = clamped - stepDir; i >= 1 && i <= safeTotal; i -= stepDir) {
    if (!hidden.has(i)) return i;
  }
  return clamped;
}

// Steps forward or backward across visible slides only.
export function stepStageSlide(
  current: number,
  delta: number,
  total: number,
  hiddenSlides?: readonly number[],
): number {
  const safeTotal = Math.max(1, Math.round(total || 1));
  const safeDelta = Math.trunc(delta || 0);
  if (safeDelta === 0) return resolveVisibleStageSlide(current, safeTotal, hiddenSlides, 1);
  if (!hiddenSlides?.length) {
    return Math.max(1, Math.min(safeTotal, Math.round(current || 1) + safeDelta));
  }
  const visible = visibleSlideNumbers(safeTotal, hiddenSlides);
  if (visible.length === 0) {
    return Math.max(1, Math.min(safeTotal, Math.round(current || 1) + safeDelta));
  }
  const dir = safeDelta > 0 ? 1 : -1;
  let steps = Math.abs(safeDelta);
  let pos = visible.indexOf(current);
  if (pos === -1) {
    if (dir > 0) {
      pos = visible.findIndex((n) => n > current);
      if (pos === -1) return visible[visible.length - 1];
      steps -= 1;
    } else {
      for (let i = visible.length - 1; i >= 0; i--) {
        if (visible[i] < current) {
          pos = i;
          break;
        }
      }
      if (pos === -1) return visible[0];
      steps -= 1;
    }
  }
  const nextPos = Math.max(0, Math.min(visible.length - 1, pos + dir * steps));
  return visible[nextPos];
}

// Maps a 1-based original slide index to its 1-based page number inside the cached PDF
// (which omits hidden slides). If `pdfPageCount` equals `total`, the PDF includes every slide
// so the original index is preserved.
export function stagePdfPageForSlide(
  slide: number,
  total: number,
  hiddenSlides?: readonly number[],
  pdfPageCount?: number,
): number {
  const safeTotal = Math.max(1, Math.round(total || 1));
  const resolved = resolveVisibleStageSlide(slide, safeTotal, hiddenSlides, 1);
  let page = resolved;
  if (hiddenSlides?.length && (pdfPageCount === undefined || pdfPageCount < safeTotal)) {
    const hidden = new Set(hiddenSlides);
    let visibleCount = 0;
    for (let i = 1; i <= resolved; i++) {
      if (!hidden.has(i)) visibleCount += 1;
    }
    page = Math.max(1, visibleCount);
  }
  if (typeof pdfPageCount === 'number' && pdfPageCount > 0) {
    return Math.max(1, Math.min(pdfPageCount, page));
  }
  return Math.max(1, page);
}
