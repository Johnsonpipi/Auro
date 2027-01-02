import assert from 'node:assert/strict';
import { test } from 'node:test';
import { landingDock } from './hud-move';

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
