import assert from 'node:assert/strict';
import { test } from 'node:test';
import { landingDock, nextScreen } from './hud-move';

const screen = (id: number, x: number, y = 0) => ({ id, bounds: { x, y, width: 1000, height: 800 } });

test('the next screen goes left to right and comes round again', () => {
  const screens = [screen(3, 1000), screen(1, -1000), screen(2, 0)];
  assert.equal(nextScreen(screens, 1)?.id, 2);
  assert.equal(nextScreen(screens, 2)?.id, 3);
  assert.equal(nextScreen(screens, 3)?.id, 1);
});

test('with one screen there is nowhere to go', () => {
  assert.equal(nextScreen([screen(1, 0)], 1), null);
});

test('a screen that has gone away still leads somewhere', () => {
  assert.equal(nextScreen([screen(1, 0), screen(2, 1000)], 9)?.id, 1);
});

const area = { x: 0, y: 0, width: 1000, height: 800 };
const at = (x: number, y: number) => ({ x, y, width: 400, height: 200 });

test('on the same screen the window lands on the nearest edge', () => {
  assert.equal(landingDock(at(300, 20), area, false), 'top');
  assert.equal(landingDock(at(300, 590), area, false), 'bottom');
  assert.equal(landingDock(at(10, 300), area, false), 'left');
  assert.equal(landingDock(at(590, 300), area, false), 'right');
});

test('from another screen it goes to the top, even when it has only just crossed the border', () => {
  assert.equal(landingDock(at(-250, 300), area, true), 'top');
  assert.equal(landingDock(at(300, 590), area, true), 'top');
});
