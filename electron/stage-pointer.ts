// Pure, zero-Electron-import stage pointer coordinate geometry & payload sanitization.
// Shared cleanly by `electron/`, `src/presenter/main.tsx`, `src/stage/main.tsx`, and `node --test`.

import type { StagePointerPayload, StagePointerStyle } from './types';

export type { StagePointerMode, StagePointerPayload, StagePointerPrefs, StagePointerStyle } from './types';

export interface Rect2D {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface NormalizedPoint {
  nx: number;
  ny: number;
  inside: boolean;
}

export const STAGE_HTML_ASPECT_RATIO = 16 / 9;
export const POINTER_IDLE_FADE_MS = 3000;
export const POINTER_MOVE_EPSILON = 0.0008;

const ASPECT_RATIO_EPSILON = 1e-12;

function clamp01(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

function sanitizeRect(rect: Rect2D): Rect2D {
  const left = Number.isFinite(rect?.left) ? rect.left : 0;
  const top = Number.isFinite(rect?.top) ? rect.top : 0;
  const width = Number.isFinite(rect?.width) && rect.width > 0 ? rect.width : 0;
  const height = Number.isFinite(rect?.height) && rect.height > 0 ? rect.height : 0;
  return { left, top, width, height };
}

/**
 * Computes the exact centered letterbox-inscribed content rectangle inside `container`
 * for a slide with the given `aspectRatio` (width / height).
 * Returns a zero-dimension rect when container dimensions or aspectRatio are invalid/non-positive.
 */
export function computeContainedRect(container: Rect2D, aspectRatio: number): Rect2D {
  const safe = sanitizeRect(container);
  if (safe.width <= 0 || safe.height <= 0 || !Number.isFinite(aspectRatio) || aspectRatio <= 0) {
    return { left: safe.left, top: safe.top, width: 0, height: 0 };
  }

  const containerRatio = safe.width / safe.height;
  if (Math.abs(containerRatio - aspectRatio) <= ASPECT_RATIO_EPSILON) {
    return {
      left: safe.left,
      top: safe.top,
      width: safe.width,
      height: safe.height,
    };
  }

  if (containerRatio > aspectRatio) {
    // Container is wider than content -> left/right pillarboxes
    const width = safe.height * aspectRatio;
    const left = safe.left + (safe.width - width) / 2;
    return {
      left,
      top: safe.top,
      width,
      height: safe.height,
    };
  }

  // Container is taller than content -> top/bottom letterbox bars
  const height = safe.width / aspectRatio;
  const top = safe.top + (safe.height - height) / 2;
  return {
    left: safe.left,
    top,
    width: safe.width,
    height,
  };
}

/**
 * Maps pointer client coordinates relative to `contentRect` into `[0, 1] × [0, 1]`.
 * Returns `inside: false` when the point falls inside letterbox black bars outside `contentRect`,
 * unless `opts.clamp` is true (for drag continuation, where coordinates clamp cleanly to the border).
 */
export function clientPointToNormalized(
  clientX: number,
  clientY: number,
  contentRect: Rect2D,
  opts?: { clamp?: boolean },
): NormalizedPoint {
  const safe = sanitizeRect(contentRect);
  if (
    safe.width <= 0 ||
    safe.height <= 0 ||
    !Number.isFinite(clientX) ||
    !Number.isFinite(clientY)
  ) {
    return { nx: 0, ny: 0, inside: false };
  }

  const rawNx = (clientX - safe.left) / safe.width;
  const rawNy = (clientY - safe.top) / safe.height;
  const rawInside = rawNx >= 0 && rawNx <= 1 && rawNy >= 0 && rawNy <= 1;

  if (!rawInside && !opts?.clamp) {
    return {
      nx: clamp01(rawNx),
      ny: clamp01(rawNy),
      inside: false,
    };
  }

  return {
    nx: clamp01(rawNx),
    ny: clamp01(rawNy),
    inside: true,
  };
}

/**
 * Maps normalized `[0, 1] × [0, 1]` slide coordinates back to pixel coordinates
 * inside Stage's actual content rectangle (`left + nx * width`, `top + ny * height`).
 */
export function normalizedToClientPoint(
  nx: number,
  ny: number,
  contentRect: Rect2D,
): { x: number; y: number } {
  const safe = sanitizeRect(contentRect);
  const clampedNx = clamp01(nx);
  const clampedNy = clamp01(ny);
  return {
    x: safe.left + clampedNx * safe.width,
    y: safe.top + clampedNy * safe.height,
  };
}

/**
 * Strictly validates an untrusted IPC pointer payload, rejecting non-objects, non-boolean `visible`,
 * and non-finite (`NaN`/`Infinity`) coordinates while clamping finite `nx`/`ny` to `[0, 1]`.
 */
export function sanitizeStagePointerPayload(raw: unknown): StagePointerPayload | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.visible !== 'boolean') return null;
  if (typeof rec.nx !== 'number' || !Number.isFinite(rec.nx)) return null;
  if (typeof rec.ny !== 'number' || !Number.isFinite(rec.ny)) return null;

  const pressed = typeof rec.pressed === 'boolean' ? rec.pressed : false;
  const style: StagePointerStyle = rec.style === 'cursor' ? 'cursor' : 'laser';

  return {
    visible: rec.visible,
    nx: clamp01(rec.nx),
    ny: clamp01(rec.ny),
    pressed,
    style,
  };
}

/**
 * Deduplicates sub-pixel jitter while passing `visible`, `pressed`, or `style` transitions immediately.
 */
export function hasMeaningfulPointerChange(
  prev: StagePointerPayload | null,
  next: StagePointerPayload,
  epsilon = POINTER_MOVE_EPSILON,
): boolean {
  if (!prev) return true;
  if (prev.visible !== next.visible) return true;
  if (prev.pressed !== next.pressed) return true;
  if (prev.style !== next.style) return true;
  if (!next.visible) return false;
  if (prev.nx === next.nx && prev.ny === next.ny) return false;

  const threshold =
    typeof epsilon === 'number' && Number.isFinite(epsilon) && epsilon >= 0
      ? epsilon
      : POINTER_MOVE_EPSILON;
  if (threshold === 0) return true;

  return Math.abs(prev.nx - next.nx) >= threshold || Math.abs(prev.ny - next.ny) >= threshold;
}
