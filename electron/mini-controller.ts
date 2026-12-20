import type { PptState } from './types';

// Pure state machine and bounds math for the Presentation Mini Controller Window ("放映小窗")
// and independent Prompt (`cards`) / Q&A (`qa`) floating HUD switches.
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

export interface MiniControllerState {
  cardsHidden: boolean; // Prompt HUD user toggle: true = closed, false = open
  miniOpen: boolean; // Whether collapsed into the mini controller window
  miniAutoCollapsed: boolean; // Whether the current miniOpen state should auto-restore on leaving 'show'
}

export interface VisibilityContext {
  mirrorFused: boolean;
}

export interface ComputedVisibility {
  cardsVisible: boolean;
  miniVisible: boolean;
}

export type PptTransitionAction = 'none' | 'collapse' | 'restore';

export function createMiniControllerState(): MiniControllerState {
  return {
    cardsHidden: true,
    miniOpen: false,
    miniAutoCollapsed: false,
  };
}

export function computeHudVisibility(
  state: MiniControllerState,
  ctx: VisibilityContext,
): ComputedVisibility {
  return {
    cardsVisible: !state.cardsHidden && !ctx.mirrorFused,
    miniVisible: state.miniOpen && !ctx.mirrorFused,
  };
}

// `live:set-hud-hidden`: updates `cardsHidden`.
export function applySetCardsHidden(
  state: MiniControllerState,
  hidden: boolean,
): MiniControllerState {
  return { ...state, cardsHidden: Boolean(hidden) };
}

// `Alt+Command+H` panic-hide / toggle:
// If the prompt HUD is visible, close it; otherwise open it.
export function applyPanicToggleHuds(state: MiniControllerState): MiniControllerState {
  return { ...state, cardsHidden: !state.cardsHidden };
}

// Effective `ppt.kind` transitions in `syncEffectivePpt()`:
// - `!== 'show'` -> `'show'`: auto-collapse when `!miniOpen && prepVisible && !mirrorFused`
// - `'show'` -> `!== 'show'`: auto-restore when `miniOpen && miniAutoCollapsed`
export function applyPptKindTransition(
  state: MiniControllerState,
  prevKind: PptState['kind'],
  nextKind: PptState['kind'],
  prepVisible: boolean,
  mirrorFused = false,
): { state: MiniControllerState; action: PptTransitionAction } {
  if (prevKind !== 'show' && nextKind === 'show') {
    if (!state.miniOpen && prepVisible && !mirrorFused) {
      return {
        state: { ...state, miniOpen: true, miniAutoCollapsed: true },
        action: 'collapse',
      };
    }
    return { state, action: 'none' };
  }
  if (prevKind === 'show' && nextKind !== 'show') {
    if (state.miniOpen && state.miniAutoCollapsed) {
      return {
        state: { ...state, miniOpen: false, miniAutoCollapsed: false },
        action: 'restore',
      };
    }
    return { state, action: 'none' };
  }
  return { state, action: 'none' };
}

// Manual `collapseToMini()` (`live:collapse-mini`):
// `miniAutoCollapsed = (pptKind === 'show')` so collapsing manually mid-show still auto-restores when the show ends,
// whereas collapsing manually outside a show stays collapsed until expanded manually.
export function applyManualCollapse(
  state: MiniControllerState,
  pptKind: PptState['kind'],
): MiniControllerState {
  return {
    ...state,
    miniOpen: true,
    miniAutoCollapsed: pptKind === 'show',
  };
}

// Manual `expandFromMini()` (`live:expand-mini`), `Alt+Command+P`, and `app.on('activate')`.
export function applyManualExpand(state: MiniControllerState): MiniControllerState {
  return {
    ...state,
    miniOpen: false,
    miniAutoCollapsed: false,
  };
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
