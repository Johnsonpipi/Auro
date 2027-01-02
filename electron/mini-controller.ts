// Pure bounds math for the Presentation Mini Controller Window ("放映小窗").
// No Electron runtime imports here, so `node --test build/*.test.js` runs directly.

export const MINI_WIDTH = 280;
export const MINI_DEFAULT_HEIGHT = 132;
export const MINI_MIN_HEIGHT = 104;
export const MINI_MAX_HEIGHT = 320;
export const MINI_MARGIN = 16;

export interface MiniRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface MiniPoint {
  x: number;
  y: number;
}

// Clamps dynamic mini-window height between 120 and 320.
export function clampMiniHeight(height: number, fallback = MINI_DEFAULT_HEIGHT): number {
  if (typeof height !== 'number' || !Number.isFinite(height)) return fallback;
  return Math.max(MINI_MIN_HEIGHT, Math.min(MINI_MAX_HEIGHT, Math.ceil(height)));
}

// Clamps a `{ x, y }` position + height inside a display's `workArea`.
export function clampMiniBounds(
  pos: MiniPoint,
  height: number,
  workArea: MiniRect,
  width = MINI_WIDTH,
): MiniRect {
  const h = clampMiniHeight(height);
  const maxX = Math.max(workArea.x, workArea.x + workArea.width - width);
  const maxY = Math.max(workArea.y, workArea.y + workArea.height - h);
  const x = Math.max(workArea.x, Math.min(maxX, Math.round(pos.x)));
  const y = Math.max(workArea.y, Math.min(maxY, Math.round(pos.y)));
  return { x, y, width, height: h };
}

// Default bottom-right placement inside `workArea` with 16px margin, or clamped custom position when dragged.
export function resolveMiniBounds(
  customPos: MiniPoint | null,
  height: number,
  workArea: MiniRect,
  width = MINI_WIDTH,
  margin = MINI_MARGIN,
): MiniRect {
  const h = clampMiniHeight(height);
  if (customPos) {
    return clampMiniBounds(customPos, h, workArea, width);
  }
  return clampMiniBounds(
    {
      x: workArea.x + workArea.width - width - margin,
      y: workArea.y + workArea.height - h - margin,
    },
    h,
    workArea,
    width,
  );
}

// Computes dragged `{ x, y }` clamped inside the target display's `workArea`.
export function dragMiniBounds(
  dragStart: { pointer: MiniPoint; window: MiniPoint },
  cursor: MiniPoint,
  height: number,
  workArea: MiniRect,
  width = MINI_WIDTH,
): MiniRect {
  return clampMiniBounds(
    {
      x: dragStart.window.x + cursor.x - dragStart.pointer.x,
      y: dragStart.window.y + cursor.y - dragStart.pointer.y,
    },
    height,
    workArea,
    width,
  );
}
