import * as assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import {
  buildPresenterSlides,
  clampPresenterSplitRatio,
  computePlanNeedlePercent,
  PRESENTER_DEFAULT_MAX,
  resolveNextVisibleSlide,
  resolvePresenterBounds,
  resolvePresenterFilledBounds,
} from './presenter-state';
import type { Deck, PaceState, StageState } from './types';

const INTERNAL_WORK_AREA = { x: 0, y: 38, width: 1512, height: 944 };
const EXTERNAL_WORK_AREA = { x: 1512, y: 0, width: 2560, height: 1440 };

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
  const onLarge = resolvePresenterBounds(EXTERNAL_WORK_AREA);
  assert.equal(onLarge.width, PRESENTER_DEFAULT_MAX.width);
  assert.equal(onLarge.height, PRESENTER_DEFAULT_MAX.height);
  assert.ok(onLarge.x > EXTERNAL_WORK_AREA.x);
  assert.ok(onLarge.y > EXTERNAL_WORK_AREA.y);

  // Small 1280x680 laptop workArea: scales down cleanly within workArea
  const onSmall = resolvePresenterBounds({ x: 0, y: 0, width: 1280, height: 680 });
  assert.ok(onSmall.width <= 1020 && onSmall.width >= 720);
  assert.ok(onSmall.height <= 640 && onSmall.height >= 460);
  assert.ok(onSmall.x >= 0 && onSmall.x + onSmall.width <= 1280);
  assert.ok(onSmall.y >= 0 && onSmall.y + onSmall.height <= 680);

  // Saved user bounds on same display: preserved
  const saved = { x: 120, y: 80, width: 860, height: 540 };
  const restored = resolvePresenterBounds(INTERNAL_WORK_AREA, saved, true);
  assert.equal(restored.x, 120);
  assert.equal(restored.y, 80);
  assert.equal(restored.width, 860);
  assert.equal(restored.height, 540);

  // Swapped onto another display (preservePosition=false): keeps user width/height centered on new display
  const swappedBounds = resolvePresenterBounds(EXTERNAL_WORK_AREA, saved, false);
  assert.equal(swappedBounds.width, 860);
  assert.equal(swappedBounds.height, 540);
  assert.equal(swappedBounds.x, Math.round(EXTERNAL_WORK_AREA.x + (EXTERNAL_WORK_AREA.width - 860) / 2));
});

test('resolvePresenterFilledBounds covers exact integer workArea with safe minWidth/minHeight, and clampPresenterSplitRatio clamps 34..72', () => {
  const macFilled = resolvePresenterFilledBounds(INTERNAL_WORK_AREA);
  assert.deepEqual(macFilled, {
    x: 0,
    y: 38,
    width: 1512,
    height: 944,
    minWidth: 720,
    minHeight: 480,
  });

  const extFilled = resolvePresenterFilledBounds(EXTERNAL_WORK_AREA);
  assert.deepEqual(extFilled, {
    x: 1512,
    y: 0,
    width: 2560,
    height: 1440,
    minWidth: 720,
    minHeight: 480,
  });

  // Fractional coordinates and small screens stay integer and never set min > size
  const smallFilled = resolvePresenterFilledBounds({ x: 10.4, y: 24.6, width: 640.9, height: 420.7 });
  assert.deepEqual(smallFilled, {
    x: 10,
    y: 25,
    width: 640,
    height: 420,
    minWidth: 640,
    minHeight: 420,
  });

  const tinyFilled = resolvePresenterFilledBounds({ x: 0, y: 0, width: 360, height: 280 });
  assert.ok(tinyFilled.minWidth <= tinyFilled.width && tinyFilled.minHeight <= tinyFilled.height);

  // Split ratio clamping & validation
  assert.equal(clampPresenterSplitRatio(58), 58);
  assert.equal(clampPresenterSplitRatio(70), 70);
  assert.equal(clampPresenterSplitRatio(38), 38);
  assert.equal(clampPresenterSplitRatio(20), 34);
  assert.equal(clampPresenterSplitRatio(95), 72);
  assert.equal(clampPresenterSplitRatio(57.6), 58);
  assert.equal(clampPresenterSplitRatio(Number.NaN), 58);
  assert.equal(clampPresenterSplitRatio(Number.POSITIVE_INFINITY, 60), 60);
  assert.equal(clampPresenterSplitRatio('70'), 58);
  assert.equal(clampPresenterSplitRatio(undefined, 99), 72);
});

test('settings.ts persists ConsoleSettings fillScreen/splitRatio/slideStripOpen defaults & clamps cleanly with backward compatibility', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'auro-console-settings-'));
  const prevRoot = process.env.SETTINGS_TEST_ROOT;
  process.env.SETTINGS_TEST_ROOT = dir;
  try {
    const settings = await import('./settings');
    assert.equal(settings.DEFAULT_CONSOLE_FILL_SCREEN, true);
    assert.equal(settings.DEFAULT_CONSOLE_SPLIT_RATIO, 58);
    assert.equal(settings.MIN_CONSOLE_SPLIT_RATIO, 34);
    assert.equal(settings.MAX_CONSOLE_SPLIT_RATIO, 72);
    assert.equal(settings.clampConsoleSplitRatio(10), 34);
    assert.equal(settings.clampConsoleSplitRatio(90), 72);
    assert.equal(settings.clampConsoleSplitRatio(Number.NaN), 58);

    // Legacy settings.json with only theme/fontSize loads with Scheme A+C defaults
    await writeFile(
      path.join(dir, 'settings.json'),
      JSON.stringify({ console: { theme: 'light', fontSize: 22 } }),
      'utf8',
    );
    await settings.loadSettings();
    assert.deepEqual(settings.consoleSettings(), {
      theme: 'light',
      fontSize: 22,
      fillScreen: true,
      splitRatio: 58,
      slideStripOpen: false,
    });
    assert.deepEqual(settings.settingsView().console, {
      theme: 'light',
      fontSize: 22,
      fillScreen: true,
      splitRatio: 58,
      slideStripOpen: false,
    });

    // Update & clamp new layout preferences, persist to disk, and reload
    await settings.updateSettings({
      console: { fillScreen: false, splitRatio: 99, slideStripOpen: true },
    });
    assert.deepEqual(settings.consoleSettings(), {
      theme: 'light',
      fontSize: 22,
      fillScreen: false,
      splitRatio: 72,
      slideStripOpen: true,
    });

    await settings.updateSettings({
      console: { splitRatio: 12 },
    });
    assert.equal(settings.consoleSettings().splitRatio, 34);

    const onDisk = JSON.parse(await readFile(path.join(dir, 'settings.json'), 'utf8')) as {
      console?: Record<string, unknown>;
    };
    assert.deepEqual(onDisk.console, {
      theme: 'light',
      fontSize: 22,
      fillScreen: false,
      splitRatio: 34,
      slideStripOpen: true,
    });

    // Corrupt splitRatio/fillScreen on disk falls back safely on loadSettings()
    await writeFile(
      path.join(dir, 'settings.json'),
      JSON.stringify({
        console: { theme: 'dark', fontSize: 24, fillScreen: 'invalid', splitRatio: 500, slideStripOpen: 1 },
      }),
      'utf8',
    );
    await settings.loadSettings();
    assert.deepEqual(settings.consoleSettings(), {
      theme: 'dark',
      fontSize: 24,
      fillScreen: true,
      splitRatio: 72,
      slideStripOpen: false,
    });
  } finally {
    if (prevRoot === undefined) delete process.env.SETTINGS_TEST_ROOT;
    else process.env.SETTINGS_TEST_ROOT = prevRoot;
    await rm(dir, { recursive: true, force: true });
  }
});

test('source wiring connects presenter window, mirror fuse, IPC allowlists, and Vite entry', () => {
  const root = path.resolve(__dirname, '..');
  const mainSrc = readFileSync(path.join(root, 'electron/main.ts'), 'utf8');
  const preloadSrc = readFileSync(path.join(root, 'electron/preload.ts'), 'utf8');
  const apiSrc = readFileSync(path.join(root, 'src/api.ts'), 'utf8');
  const viteSrc = readFileSync(path.join(root, 'vite.config.mts'), 'utf8');
  const presenterSrc = readFileSync(path.join(root, 'src/presenter/main.tsx'), 'utf8');

  assert.match(viteSrc, /presenter:\s*resolve\(import\.meta\.dirname,\s*'src\/presenter\.html'\)/);
  assert.match(preloadSrc, /getPresenterState:\s*invoke\('presenter:get-state'\)/);
  assert.match(preloadSrc, /presenterSetFillScreen:\s*invoke\('presenter:set-fill-screen'\)/);
  assert.match(preloadSrc, /stageSetBlackout:/);
  assert.match(apiSrc, /presenterSetFillScreen\(fill:\s*boolean\):\s*Promise<boolean>/);
  assert.match(mainSrc, /presenterWin\.hide\(\)/);
  assert.match(mainSrc, /presenterWin\.close\(\)/);
  assert.match(mainSrc, /handleIpc\('mini-or-presenter', 'presenter:swap-displays'/);
  assert.match(mainSrc, /handleIpc\('prep-mini-presenter', 'presenter:set-fill-screen'/);
  assert.match(mainSrc, /handleIpc\('prep-mini-presenter', 'meeting:start'/);
  assert.match(mainSrc, /handleIpc\('prep-mini-presenter', 'meeting:stop'/);
  assert.match(mainSrc, /handleIpc\('stage-or-presenter', 'stage:read-pdf'/);
  // Calm static reading: verify Presenter renderer strips **stress** rather than injecting focus/highlight dimming
  assert.ok(presenterSrc.includes("text.replace(/\\*\\*([^*\\n]+)\\*\\*/g, '$1')"));
  assert.doesNotMatch(presenterSrc, /allow="autoplay"/);

  // GPU & Presenter 1Hz / pointer hot-path regressions
  const deckStageSrc = readFileSync(path.join(root, 'resources/ppt-studio/runtime/deck-stage.js'), 'utf8');
  const stageSrc = readFileSync(path.join(root, 'src/stage/main.tsx'), 'utf8');
  assert.match(presenterSrc, /hiddenSlidesKey/);
  assert.match(presenterSrc, /new ResizeObserver\(invalidateSlideRects\)/);
  assert.match(presenterSrc, /style\.setProperty\('--pr-split-pct'/);
  assert.match(stageSrc, /const MAX_FRAME_CACHE = 5;/);
  assert.match(stageSrc, /dpr: Math\.min\(2, window\.devicePixelRatio \|\| 1\)/);
  assert.match(deckStageSrc, /mode=present/);
  assert.match(deckStageSrc, /content-visibility:\s*auto;/);
  assert.match(deckStageSrc, /_dematerialize\(entry\)/);
});
