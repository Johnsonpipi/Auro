import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  clampMiniHeight,
  dragMiniBounds,
  MINI_DEFAULT_HEIGHT,
  MINI_MARGIN,
  MINI_MAX_HEIGHT,
  MINI_MIN_HEIGHT,
  MINI_WIDTH,
  resolveMiniBounds,
} from './mini-controller';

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
