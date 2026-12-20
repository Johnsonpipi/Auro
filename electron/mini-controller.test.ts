import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  applyManualCollapse,
  applyManualExpand,
  applyPanicToggleHuds,
  applyPptKindTransition,
  applySetCardsHidden,
  clampMiniHeight,
  computeHudVisibility,
  createMiniControllerState,
  dragMiniBounds,
  MINI_DEFAULT_HEIGHT,
  MINI_MARGIN,
  MINI_MAX_HEIGHT,
  MINI_MIN_HEIGHT,
  MINI_WIDTH,
  resolveMiniBounds,
} from './mini-controller';

test('startup defaults keep prompt floating HUD and mini window closed', () => {
  const s = createMiniControllerState();
  assert.deepEqual(s, {
    cardsHidden: true,
    miniOpen: false,
    miniAutoCollapsed: false,
  });
  assert.deepEqual(computeHudVisibility(s, { mirrorFused: false }), {
    cardsVisible: false,
    miniVisible: false,
  });
});

test('cards HUD switch toggles prompt visibility cleanly', () => {
  let s = createMiniControllerState();

  s = applySetCardsHidden(s, false);
  assert.equal(s.cardsHidden, false);
  assert.deepEqual(computeHudVisibility(s, { mirrorFused: false }), {
    cardsVisible: true,
    miniVisible: false,
  });

  s = applySetCardsHidden(s, true);
  assert.equal(s.cardsHidden, true);
  assert.deepEqual(computeHudVisibility(s, { mirrorFused: false }), {
    cardsVisible: false,
    miniVisible: false,
  });
});

test('mirrorFused suppresses both prompt HUD and mini window, and blocks auto-collapse during show', () => {
  let s = createMiniControllerState();
  s = applySetCardsHidden(s, false);
  s = applyManualCollapse(s, 'show');
  assert.deepEqual(computeHudVisibility(s, { mirrorFused: true }), {
    cardsVisible: false,
    miniVisible: false,
  });

  // Entering show while mirrorFused must NOT auto-collapse prepWindow into a suppressed mini window
  const blocked = applyPptKindTransition(createMiniControllerState(), 'edit', 'show', true, true);
  assert.equal(blocked.action, 'none');
  assert.equal(blocked.state.miniOpen, false);
  assert.equal(blocked.state.miniAutoCollapsed, false);
});

test('Alt+Command+H panic-hides prompt HUD when visible, and opens it when closed', () => {
  let s = createMiniControllerState();
  s = applyPanicToggleHuds(s);
  assert.equal(s.cardsHidden, false);

  s = applyPanicToggleHuds(s);
  assert.equal(s.cardsHidden, true);
});

test('auto-collapses into mini window on entering show and auto-restores on leaving show', () => {
  let s = createMiniControllerState();

  // If prepWindow is not visible, entering show does not auto-collapse
  const hiddenPrep = applyPptKindTransition(s, 'edit', 'show', false);
  assert.equal(hiddenPrep.action, 'none');
  assert.equal(hiddenPrep.state.miniOpen, false);

  // Entering show with prepWindow visible auto-collapses
  const entered = applyPptKindTransition(s, 'edit', 'show', true);
  assert.equal(entered.action, 'collapse');
  assert.equal(entered.state.miniOpen, true);
  assert.equal(entered.state.miniAutoCollapsed, true);
  s = entered.state;

  // Turning slides within show keeps mini window open without re-triggering collapse
  const nextSlide = applyPptKindTransition(s, 'show', 'show', false);
  assert.equal(nextSlide.action, 'none');
  assert.equal(nextSlide.state.miniOpen, true);

  // Leaving show auto-restores prepWindow
  const exited = applyPptKindTransition(s, 'show', 'edit', false);
  assert.equal(exited.action, 'restore');
  assert.equal(exited.state.miniOpen, false);
  assert.equal(exited.state.miniAutoCollapsed, false);
});

test('manual expand mid-show does NOT re-collapse until the next show entry', () => {
  let s = createMiniControllerState();
  s = applyPptKindTransition(s, 'none', 'show', true).state;
  assert.equal(s.miniOpen, true);

  // Presenter clicks "展开" mid-show
  s = applyManualExpand(s);
  assert.equal(s.miniOpen, false);
  assert.equal(s.miniAutoCollapsed, false);

  // Subsequent slide turns during the same show ('show' -> 'show') do NOT re-collapse
  const turn = applyPptKindTransition(s, 'show', 'show', true);
  assert.equal(turn.action, 'none');
  assert.equal(turn.state.miniOpen, false);

  // Leaving show does nothing since prepWindow is already open
  const left = applyPptKindTransition(turn.state, 'show', 'edit', true);
  assert.equal(left.action, 'none');
  assert.equal(left.state.miniOpen, false);

  // Entering a NEW show later auto-collapses again
  const nextShow = applyPptKindTransition(left.state, 'edit', 'show', true);
  assert.equal(nextShow.action, 'collapse');
  assert.equal(nextShow.state.miniOpen, true);
  assert.equal(nextShow.state.miniAutoCollapsed, true);
});

test('manual collapse outside show stays collapsed across show exit, while manual collapse mid-show auto-restores', () => {
  // Outside show: manual collapse sets miniAutoCollapsed = false
  let outside = applyManualCollapse(createMiniControllerState(), 'edit');
  assert.equal(outside.miniOpen, true);
  assert.equal(outside.miniAutoCollapsed, false);

  // Entering and leaving show preserves manual collapse
  outside = applyPptKindTransition(outside, 'edit', 'show', false).state;
  const afterShow = applyPptKindTransition(outside, 'show', 'edit', false);
  assert.equal(afterShow.action, 'none');
  assert.equal(afterShow.state.miniOpen, true);

  // Mid-show: manual collapse sets miniAutoCollapsed = true so leaving show restores prepWindow
  const midShow = applyManualCollapse(createMiniControllerState(), 'show');
  assert.equal(midShow.miniOpen, true);
  assert.equal(midShow.miniAutoCollapsed, true);
  const restored = applyPptKindTransition(midShow, 'show', 'none', false);
  assert.equal(restored.action, 'restore');
  assert.equal(restored.state.miniOpen, false);
});

test('mini window height clamping, bottom-right placement, and drag clamping stay within workArea', () => {
  assert.equal(clampMiniHeight(80), MINI_MIN_HEIGHT);
  assert.equal(clampMiniHeight(480), MINI_MAX_HEIGHT);
  assert.equal(clampMiniHeight(195.2), 196);
  assert.equal(clampMiniHeight(Number.NaN, 180), 180);

  const workArea = { x: 0, y: 25, width: 1440, height: 875 };
  const initial = resolveMiniBounds(null, MINI_DEFAULT_HEIGHT, workArea);
  assert.deepEqual(initial, {
    x: 1440 - MINI_WIDTH - MINI_MARGIN,
    y: 25 + 875 - MINI_DEFAULT_HEIGHT - MINI_MARGIN,
    width: MINI_WIDTH,
    height: MINI_DEFAULT_HEIGHT,
  });

  // Dragging beyond top-left and bottom-right clamps cleanly to workArea
  const topLeft = dragMiniBounds(
    { pointer: { x: 500, y: 500 }, window: { x: initial.x, y: initial.y } },
    { x: -2000, y: -2000 },
    MINI_DEFAULT_HEIGHT,
    workArea,
  );
  assert.equal(topLeft.x, workArea.x);
  assert.equal(topLeft.y, workArea.y);

  const bottomRight = dragMiniBounds(
    { pointer: { x: 100, y: 100 }, window: { x: initial.x, y: initial.y } },
    { x: 3000, y: 3000 },
    240,
    workArea,
  );
  assert.equal(bottomRight.x, workArea.x + workArea.width - MINI_WIDTH);
  assert.equal(bottomRight.y, workArea.y + workArea.height - 240);

  // Resizing taller near bottom edge re-clamps y upward so the bottom never clips off-screen
  const resized = resolveMiniBounds({ x: 600, y: 760 }, 220, workArea);
  assert.equal(resized.x, 600);
  assert.equal(resized.y, workArea.y + workArea.height - 220);
  assert.equal(resized.height, 220);
});
