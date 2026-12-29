import * as assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import {
  applyPresenterPreferHud,
  applyPresenterStageClosed,
  applyPresenterSwap,
  buildPresenterSlides,
  computePlanNeedlePercent,
  computePresenterVisibility,
  createPresenterControllerState,
  PRESENTER_DEFAULT_MAX,
  resolveNextVisibleSlide,
  resolvePresenterBounds,
  resolvePresenterDisplays,
  type PresenterDisplayInfo,
} from './presenter-state';
import type { Deck, PaceState, StageState } from './types';

const INTERNAL_DISPLAY: PresenterDisplayInfo = {
  id: 1,
  internal: true,
  bounds: { x: 0, y: 0, width: 1512, height: 982 },
  workArea: { x: 0, y: 38, width: 1512, height: 944 },
};

const EXTERNAL_DISPLAY: PresenterDisplayInfo = {
  id: 2,
  internal: false,
  bounds: { x: 1512, y: 0, width: 2560, height: 1440 },
  workArea: { x: 1512, y: 0, width: 2560, height: 1440 },
};

test('resolvePresenterDisplays handles single-screen, dual-extended, swapped, and mirror-fused topologies', () => {
  // Single screen: no Presenter Console
  const single = resolvePresenterDisplays([INTERNAL_DISPLAY], false, false);
  assert.equal(single.hasDualExtended, false);
  assert.equal(single.stageDisplay?.id, 1);
  assert.equal(single.consoleDisplay, null);

  // Dual extended (default): audience Stage on external, Console on internal laptop
  const dual = resolvePresenterDisplays([INTERNAL_DISPLAY, EXTERNAL_DISPLAY], false, false);
  assert.equal(dual.hasDualExtended, true);
  assert.equal(dual.stageDisplay?.id, 2);
  assert.equal(dual.consoleDisplay?.id, 1);

  // Swapped: audience Stage on internal, Console on external
  const swapped = resolvePresenterDisplays([INTERNAL_DISPLAY, EXTERNAL_DISPLAY], false, true);
  assert.equal(swapped.hasDualExtended, true);
  assert.equal(swapped.stageDisplay?.id, 1);
  assert.equal(swapped.consoleDisplay?.id, 2);

  // Mirror fused: Console MUST NOT open even if 2 displays exist
  const mirrored = resolvePresenterDisplays([INTERNAL_DISPLAY, EXTERNAL_DISPLAY], true, false);
  assert.equal(mirrored.hasDualExtended, false);
  assert.equal(mirrored.consoleDisplay, null);
});

test('computePresenterVisibility suppresses floating overlays when Console is active and respects mirror fuse, optimistic hide, and preferHud', () => {
  const active = computePresenterVisibility({
    stageActive: true,
    hasDualExtended: true,
    mirrorFused: false,
    optimisticHide: false,
    preferHud: false,
  });
  assert.deepEqual(active, { consoleVisible: true, suppressFloatingOverlays: true });

  // User switched to floating HUD -> Console hides and overlays return
  const hudMode = computePresenterVisibility({
    stageActive: true,
    hasDualExtended: true,
    mirrorFused: false,
    optimisticHide: false,
    preferHud: true,
  });
  assert.deepEqual(hudMode, { consoleVisible: false, suppressFloatingOverlays: false });

  // Mirror fuse or optimistic hide -> Console immediately hidden
  for (const flags of [
    { mirrorFused: true, optimisticHide: false },
    { mirrorFused: false, optimisticHide: true },
  ]) {
    const safe = computePresenterVisibility({
      stageActive: true,
      hasDualExtended: true,
      preferHud: false,
      ...flags,
    });
    assert.deepEqual(safe, { consoleVisible: false, suppressFloatingOverlays: false });
  }

  // Unplugged to single display -> Console hides, single-screen overlays take over
  const unplugged = computePresenterVisibility({
    stageActive: true,
    hasDualExtended: false,
    mirrorFused: false,
    optimisticHide: false,
    preferHud: false,
  });
  assert.deepEqual(unplugged, { consoleVisible: false, suppressFloatingOverlays: false });
});

test('presenter controller transitions toggle swap/preferHud and cleanly reset on stage close', () => {
  let ctrl = createPresenterControllerState();
  assert.deepEqual(ctrl, { preferHud: false, swapped: false });

  ctrl = applyPresenterPreferHud(ctrl, true);
  assert.equal(ctrl.preferHud, true);

  ctrl = applyPresenterSwap(ctrl);
  assert.equal(ctrl.swapped, true);

  ctrl = applyPresenterStageClosed(ctrl);
  assert.deepEqual(ctrl, { preferHud: false, swapped: false });
});

test('buildPresenterSlides skips hidden slides, merges timing/pace, and computes proportional plan needle', () => {
  const stage: StageState = {
    deckId: 'deck-1',
    kind: 'html',
    htmlUrl: 'studio://project/p1/synced/deck-1/index.html?mode=present',
    name: 'demo.html',
    sourcePath: '/tmp/demo.html',
    slide: 2,
    total: 4,
    pdfVersion: 1,
    hiddenSlides: [3],
  };
  const deck = {
    id: 'deck-1',
    name: 'demo.html',
    sourcePath: '/tmp/demo.html',
    model: 'test',
    updatedAt: '2026-12-28T00:00:00Z',
    timing: {
      talkSec: 300,
      qaSec: 0,
      reserveSec: 0,
      slides: {
        1: { budgetSec: 60, locked: false },
        2: { budgetSec: 180, locked: false },
        4: { budgetSec: 60, locked: false },
      },
    },
    slides: [
      { index: 1, hidden: false, title: '封面', text: '', notes: '', status: 'done' },
      { index: 2, hidden: false, title: '核心架构', text: '', notes: '', status: 'done' },
      { index: 3, hidden: true, title: '草稿隐藏页', text: '', notes: '', status: 'done' },
      {
        index: 4,
        hidden: false,
        title: '附录兼容',
        text: '',
        notes: '',
        status: 'done',
        trim: { priority: 'optional', brief: '' },
      },
    ],
  } as unknown as Deck;
  const pace: PaceState = {
    phase: 'talk',
    deckName: 'demo.html',
    segment: 'talk',
    talkSec: 300,
    qaSec: 0,
    talkElapsedSec: 150,
    qaElapsedSec: 0,
    remainingSec: 150,
    driftSec: 0,
    projectedOverSec: 0,
    level: 'ok',
    slide: 2,
    slideSpentSec: 90,
    slideBudgetSec: 180,
    plannedPos: 1.5,
    hint: null,
    rows: [
      { index: 1, budgetSec: 60, spentSec: 60 },
      { index: 2, budgetSec: 180, spentSec: 90 },
      { index: 4, budgetSec: 60, spentSec: 0 },
    ],
  };

  const slides = buildPresenterSlides(stage, deck, pace);
  assert.deepEqual(
    slides.map((s) => ({ index: s.index, title: s.title, budgetSec: s.budgetSec, spentSec: s.spentSec, priority: s.priority })),
    [
      { index: 1, title: '封面', budgetSec: 60, spentSec: 60, priority: undefined },
      { index: 2, title: '核心架构', budgetSec: 180, spentSec: 90, priority: undefined },
      { index: 4, title: '附录兼容', budgetSec: 60, spentSec: 0, priority: 'optional' },
    ],
  );

  assert.equal(resolveNextVisibleSlide(stage), 4);
  assert.equal(resolveNextVisibleSlide({ ...stage, slide: 4 }), null);
  assert.equal(computePlanNeedlePercent(slides, pace), 50);
  assert.equal(computePlanNeedlePercent(slides, { ...pace, phase: 'ready' }), null);
});

test('resolvePresenterBounds uses compact ~1020x640 defaults, clamps on small screens, and preserves user-resized bounds', () => {
  // Large external display: capped at compact default max (never full-workArea)
  const onLarge = resolvePresenterBounds(EXTERNAL_DISPLAY.workArea);
  assert.equal(onLarge.width, PRESENTER_DEFAULT_MAX.width);
  assert.equal(onLarge.height, PRESENTER_DEFAULT_MAX.height);
  assert.ok(onLarge.x > EXTERNAL_DISPLAY.workArea.x);
  assert.ok(onLarge.y > EXTERNAL_DISPLAY.workArea.y);

  // Small 1280x680 laptop workArea: scales down cleanly within workArea
  const onSmall = resolvePresenterBounds({ x: 0, y: 0, width: 1280, height: 680 });
  assert.ok(onSmall.width <= 1020 && onSmall.width >= 720);
  assert.ok(onSmall.height <= 640 && onSmall.height >= 460);
  assert.ok(onSmall.x >= 0 && onSmall.x + onSmall.width <= 1280);
  assert.ok(onSmall.y >= 0 && onSmall.y + onSmall.height <= 680);

  // Saved user bounds on same display: preserved
  const saved = { x: 120, y: 80, width: 860, height: 540 };
  const restored = resolvePresenterBounds(INTERNAL_DISPLAY.workArea, saved, true);
  assert.equal(restored.x, 120);
  assert.equal(restored.y, 80);
  assert.equal(restored.width, 860);
  assert.equal(restored.height, 540);

  // Swapped onto another display (preservePosition=false): keeps user width/height centered on new display
  const swappedBounds = resolvePresenterBounds(EXTERNAL_DISPLAY.workArea, saved, false);
  assert.equal(swappedBounds.width, 860);
  assert.equal(swappedBounds.height, 540);
  assert.equal(swappedBounds.x, Math.round(EXTERNAL_DISPLAY.workArea.x + (EXTERNAL_DISPLAY.workArea.width - 860) / 2));
});

test('source wiring connects presenter window, mirror fuse, IPC allowlists, and Vite entry', () => {
  const root = path.resolve(__dirname, '..');
  const mainSrc = readFileSync(path.join(root, 'electron/main.ts'), 'utf8');
  const preloadSrc = readFileSync(path.join(root, 'electron/preload.ts'), 'utf8');
  const viteSrc = readFileSync(path.join(root, 'vite.config.mts'), 'utf8');
  const presenterSrc = readFileSync(path.join(root, 'src/presenter/main.tsx'), 'utf8');

  assert.match(viteSrc, /presenter:\s*resolve\(import\.meta\.dirname,\s*'src\/presenter\.html'\)/);
  assert.match(preloadSrc, /getPresenterState:\s*invoke\('presenter:get-state'\)/);
  assert.match(preloadSrc, /stageSetBlackout:/);
  assert.match(mainSrc, /presenterWin\.hide\(\)/);
  assert.match(mainSrc, /presenterWin\.close\(\)/);
  assert.match(mainSrc, /handleIpc\('mini-or-presenter', 'presenter:swap-displays'/);
  assert.match(mainSrc, /handleIpc\('stage-or-presenter', 'stage:read-pdf'/);
  // Calm static reading: verify Presenter renderer strips **stress** rather than injecting focus/highlight dimming
  assert.ok(presenterSrc.includes("text.replace(/\\*\\*([^*\\n]+)\\*\\*/g, '$1')"));
  assert.doesNotMatch(presenterSrc, /allow="autoplay"/);
});
