import { tr } from './i18n';
import { stepStageSlide, visibleSlideNumbers } from './slide-pages';
import type { Deck, PaceState, PresenterSlideSummary, StageState } from './types';

// Pure display assignment, visibility state machine, and timeline math for the
// Dual-Screen Presenter Console ("双屏演讲工作台").
// Zero Electron runtime imports so `node --test` exercises every edge case directly.

export interface PresenterRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const PRESENTER_DEFAULT_MAX = { width: 1020, height: 640 };
export const PRESENTER_MIN_SIZE = { width: 720, height: 460 };

/**
 * Computes comfortable, non-fullscreen Presenter Console bounds inside `workArea`.
 * Defaults to a crisp ~1020×640 window (scaled down proportionally on smaller screens)
 * centered horizontally and positioned slightly toward the upper third (closer to the webcam).
 * Preserves a user-resized `saved` rect when it fits on the same display, or preserves
 * the user's preferred width/height centered on a newly swapped display.
 */
export function resolvePresenterBounds(
  workArea: PresenterRect,
  saved?: PresenterRect | null,
  preservePosition = true,
): PresenterRect & { minWidth: number; minHeight: number } {
  const availW = Math.max(320, Math.floor(workArea.width));
  const availH = Math.max(240, Math.floor(workArea.height));
  const minWidth = Math.min(PRESENTER_MIN_SIZE.width, availW);
  const minHeight = Math.min(PRESENTER_MIN_SIZE.height, availH);

  const defaultW = Math.round(Math.min(PRESENTER_DEFAULT_MAX.width, Math.max(minWidth, availW * 0.74), availW));
  const defaultH = Math.round(Math.min(PRESENTER_DEFAULT_MAX.height, Math.max(minHeight, availH * 0.72), availH));

  const validSaved =
    saved &&
    [saved.x, saved.y, saved.width, saved.height].every((v) => typeof v === 'number' && Number.isFinite(v)) &&
    saved.width > 0 &&
    saved.height > 0
      ? saved
      : null;

  const width = validSaved
    ? Math.min(availW, Math.max(minWidth, Math.round(validSaved.width)))
    : defaultW;
  const height = validSaved
    ? Math.min(availH, Math.max(minHeight, Math.round(validSaved.height)))
    : defaultH;

  const maxX = Math.max(workArea.x, workArea.x + availW - width);
  const maxY = Math.max(workArea.y, workArea.y + availH - height);

  const savedOnSameDisplay =
    validSaved &&
    preservePosition &&
    validSaved.x + validSaved.width > workArea.x + 80 &&
    validSaved.x < workArea.x + availW - 80 &&
    validSaved.y + validSaved.height > workArea.y + 60 &&
    validSaved.y < workArea.y + availH - 60;

  const rawX = savedOnSameDisplay
    ? validSaved.x
    : workArea.x + (availW - width) / 2;
  const rawY = savedOnSameDisplay
    ? validSaved.y
    : workArea.y + (availH - height) * 0.36;

  return {
    x: Math.max(workArea.x, Math.min(maxX, Math.round(rawX))),
    y: Math.max(workArea.y, Math.min(maxY, Math.round(rawY))),
    width,
    height,
    minWidth,
    minHeight,
  };
}

export interface PresenterDisplayInfo {
  id: number;
  internal: boolean;
  bounds: PresenterRect;
  workArea: PresenterRect;
}

export interface PresenterControllerState {
  /** User explicitly chose compact floating HUD over Presenter Console during this show. */
  preferHud: boolean;
  /** User swapped Stage (audience) and Console (speaker) displays. */
  swapped: boolean;
}

export interface PresenterDisplayAssignment {
  hasDualExtended: boolean;
  stageDisplay: PresenterDisplayInfo | null;
  consoleDisplay: PresenterDisplayInfo | null;
}

export interface PresenterVisibilityInput {
  stageActive: boolean;
  hasDualExtended: boolean;
  mirrorFused: boolean;
  optimisticHide: boolean;
  preferHud: boolean;
}

export interface PresenterVisibilityResult {
  consoleVisible: boolean;
  /** Suppress single-screen floating HUD & mini controller while full Presenter Console is shown. */
  suppressFloatingOverlays: boolean;
}

export function createPresenterControllerState(): PresenterControllerState {
  return {
    preferHud: false,
    swapped: false,
  };
}

/**
 * Picks Stage (audience) and Console (speaker) displays deterministically:
 * - Single display or mirrored displays -> no Console (`consoleDisplay: null`), Stage uses internal/first display.
 * - Dual+ extended displays:
 *   - default (`swapped = false`): Stage -> first external display, Console -> internal display.
 *   - swapped (`swapped = true`): Stage -> internal display, Console -> first external display.
 */
export function resolvePresenterDisplays(
  displays: readonly PresenterDisplayInfo[],
  mirrorFused: boolean,
  swapped: boolean,
): PresenterDisplayAssignment {
  if (displays.length === 0) {
    return { hasDualExtended: false, stageDisplay: null, consoleDisplay: null };
  }
  const internal = displays.find((d) => d.internal) ?? displays[0];
  if (displays.length < 2 || mirrorFused) {
    return { hasDualExtended: false, stageDisplay: internal, consoleDisplay: null };
  }
  const external = displays.find((d) => d.id !== internal.id) ?? null;
  if (!external) {
    return { hasDualExtended: false, stageDisplay: internal, consoleDisplay: null };
  }
  return swapped
    ? { hasDualExtended: true, stageDisplay: internal, consoleDisplay: external }
    : { hasDualExtended: true, stageDisplay: external, consoleDisplay: internal };
}

export function computePresenterVisibility(input: PresenterVisibilityInput): PresenterVisibilityResult {
  const consoleVisible =
    input.stageActive &&
    input.hasDualExtended &&
    !input.mirrorFused &&
    !input.optimisticHide &&
    !input.preferHud;
  return {
    consoleVisible,
    suppressFloatingOverlays: consoleVisible,
  };
}

export function applyPresenterStageClosed(state: PresenterControllerState): PresenterControllerState {
  // Reset per-show HUD override and display swap when leaving presentation so the next
  // dual-screen show starts cleanly with audience on external screen and Console on laptop.
  if (!state.preferHud && !state.swapped) return state;
  return { preferHud: false, swapped: false };
}

export function applyPresenterPreferHud(
  state: PresenterControllerState,
  preferHud: boolean,
): PresenterControllerState {
  const next = Boolean(preferHud);
  return state.preferHud === next ? state : { ...state, preferHud: next };
}

export function applyPresenterSwap(state: PresenterControllerState): PresenterControllerState {
  return { ...state, swapped: !state.swapped };
}

/**
 * Builds the ordered list of visible slides with per-slide budget & elapsed seconds for the
 * proportional segmented progress timeline in the Presenter Console.
 */
export function buildPresenterSlides(
  stage: StageState | null,
  deck: Deck | null,
  pace: PaceState | null,
): PresenterSlideSummary[] {
  const total = Math.max(stage?.total ?? 0, deck?.slides.length ?? 0);
  if (total <= 0) return [];

  const hiddenList =
    stage?.hiddenSlides ??
    deck?.slides.filter((s) => s.hidden).map((s) => s.index) ??
    [];
  const visible = visibleSlideNumbers(total, hiddenList);
  const deckByIndex = new Map((deck?.slides ?? []).map((s) => [s.index, s]));
  const paceByIndex = new Map((pace?.rows ?? []).map((r) => [r.index, r]));

  return visible.map((index) => {
    const slide = deckByIndex.get(index);
    const row = paceByIndex.get(index);
    const budgetSec = row?.budgetSec ?? deck?.timing?.slides[index]?.budgetSec ?? 0;
    const spentSec = row?.spentSec ?? 0;
    return {
      index,
      title: slide?.title?.trim() || tr('第 {0} 页', index),
      budgetSec: Math.max(0, Math.round(budgetSec)),
      spentSec: Math.max(0, Math.round(spentSec)),
      ...(slide?.trim?.priority ? { priority: slide.trim.priority } : {}),
    };
  });
}

/**
 * Computes the next visible slide index (or null when at the last visible slide).
 */
export function resolveNextVisibleSlide(stage: StageState | null): number | null {
  if (!stage || stage.total <= 1) return null;
  const next = stepStageSlide(stage.slide, 1, stage.total, stage.hiddenSlides);
  return next > stage.slide ? next : null;
}

/**
 * Computes the proportional position (0..100%) of the clock's planned position needle
 * along the duration-weighted segmented bar.
 */
export function computePlanNeedlePercent(
  slides: readonly PresenterSlideSummary[],
  pace: PaceState | null,
): number | null {
  if (!pace || pace.phase === 'off' || pace.phase === 'ready' || pace.segment !== 'talk') return null;
  if (slides.length === 0) return null;

  const totalBudget = slides.reduce((sum, s) => sum + (s.budgetSec > 0 ? s.budgetSec : 0), 0);
  if (totalBudget > 0 && pace.talkSec > 0) {
    // Elapsed talk seconds relative to the total planned slide budgets maps directly onto
    // the proportional segments (whose flex-grow weights equal `budgetSec`).
    const pct = (pace.talkElapsedSec / totalBudget) * 100;
    return Math.max(0, Math.min(100, pct));
  }

  // Fallback when no per-slide budgets exist: distribute uniformly by `plannedPos`.
  if (pace.plannedPos > 0) {
    const pct = (pace.plannedPos / slides.length) * 100;
    return Math.max(0, Math.min(100, pct));
  }
  return null;
}
