import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import {
  DEFAULT_AUTO_EXTEND_ON_FULL_MIRROR,
  DEFAULT_DISPLAY_POLICY,
  DEFAULT_PRESENTATION_DISPLAY_CONFIG,
  DEFAULT_STAGE_POINTER_PREFS,
  MAX_DISPLAY_PROFILES,
  autoExtendOnFullMirrorSettings,
  displayPolicySettings,
  displayProfilesSettings,
  flushSettingsWrites,
  getDisplayProfile,
  loadSettings,
  normalizeAutoExtendOnFullMirror,
  normalizeDisplayProfiles,
  normalizeMirrorPolicy,
  normalizePresentationDisplayConfig,
  normalizeStagePointerPrefs,
  resetDisplayProfile,
  saveDisplayProfile,
  settingsView,
  stagePointerSettings,
  updateSettings,
} from './settings';
import {
  POINTER_IDLE_FADE_MS,
  POINTER_MOVE_EPSILON,
  STAGE_HTML_ASPECT_RATIO,
  clientPointToNormalized,
  computeContainedRect,
  hasMeaningfulPointerChange,
  normalizedToClientPoint,
  sanitizeStagePointerPayload,
  type Rect2D,
} from './stage-pointer';
import type { DisplayTopologyProfile, StagePointerPayload } from './types';

let tmpRoot = '';
let prevSettingsTestRoot: string | undefined;

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'auro-stage-pointer-profiles-'));
  prevSettingsTestRoot = process.env.SETTINGS_TEST_ROOT;
  process.env.SETTINGS_TEST_ROOT = path.join(tmpRoot, 'settings');
  await mkdir(process.env.SETTINGS_TEST_ROOT, { recursive: true });
});

after(async () => {
  await flushSettingsWrites();
  if (prevSettingsTestRoot === undefined) delete process.env.SETTINGS_TEST_ROOT;
  else process.env.SETTINGS_TEST_ROOT = prevSettingsTestRoot;
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
});

async function resetSettings(raw?: Record<string, unknown>) {
  const settingsFile = path.join(process.env.SETTINGS_TEST_ROOT!, 'settings.json');
  if (raw === undefined) {
    await rm(settingsFile, { force: true });
  } else {
    await writeFile(settingsFile, JSON.stringify(raw, null, 2), 'utf8');
  }
  await loadSettings();
}

function assertClose(actual: number, expected: number, maxError = 1e-9, label?: string) {
  assert.ok(
    Math.abs(actual - expected) <= maxError,
    `${label ?? 'value'}: expected ${actual} to be within ${maxError} of ${expected} (diff=${Math.abs(actual - expected)})`,
  );
}

// ── Part 1: Stage Pointer Geometry & Sanitization ────────────────────────────

test('stage-pointer.ts exports constants and stays free of Electron/Node runtime imports', async () => {
  assertClose(STAGE_HTML_ASPECT_RATIO, 16 / 9, 1e-12);
  assert.equal(POINTER_IDLE_FADE_MS, 3000);
  assert.equal(POINTER_MOVE_EPSILON, 0.0008);

  const src = await readFile(path.resolve(__dirname, '../electron/stage-pointer.ts'), 'utf8');
  assert.doesNotMatch(src, /from\s+['"]electron['"]/);
  assert.doesNotMatch(src, /from\s+['"]node:/);
  assert.doesNotMatch(src, /require\s*\(/);
});

test('computeContainedRect inscribes 16:9 content across 16:9, 16:10, 4:3, 21:9, and 9:16 containers', () => {
  // 16:9 inside 16:9 (with non-zero container offset)
  const r169 = computeContainedRect({ left: 100, top: 50, width: 1920, height: 1080 }, STAGE_HTML_ASPECT_RATIO);
  assert.deepEqual(r169, { left: 100, top: 50, width: 1920, height: 1080 });

  // 16:9 inside 16:10 MacBook (horizontal top/bottom letterbox bars)
  const r1610 = computeContainedRect({ left: 10, top: 20, width: 1440, height: 900 }, STAGE_HTML_ASPECT_RATIO);
  assertClose(r1610.left, 10, 1e-9);
  assertClose(r1610.top, 65, 1e-9);
  assertClose(r1610.width, 1440, 1e-9);
  assertClose(r1610.height, 810, 1e-9);

  // 16:9 inside 4:3 projector (top/bottom bars)
  const r43 = computeContainedRect({ left: 0, top: 0, width: 1024, height: 768 }, STAGE_HTML_ASPECT_RATIO);
  assertClose(r43.left, 0, 1e-9);
  assertClose(r43.top, 96, 1e-9);
  assertClose(r43.width, 1024, 1e-9);
  assertClose(r43.height, 576, 1e-9);

  // 16:9 inside 21:9 ultrawide (left/right pillarboxes)
  const r219 = computeContainedRect({ left: 40, top: 10, width: 2560, height: 1080 }, STAGE_HTML_ASPECT_RATIO);
  assertClose(r219.left, 360, 1e-9);
  assertClose(r219.top, 10, 1e-9);
  assertClose(r219.width, 1920, 1e-9);
  assertClose(r219.height, 1080, 1e-9);

  // 16:9 inside 9:16 portrait monitor (tall top/bottom bars)
  const r916 = computeContainedRect({ left: 0, top: 0, width: 1080, height: 1920 }, STAGE_HTML_ASPECT_RATIO);
  assertClose(r916.left, 0, 1e-9);
  assertClose(r916.top, 656.25, 1e-9);
  assertClose(r916.width, 1080, 1e-9);
  assertClose(r916.height, 607.5, 1e-9);
});

test('computeContainedRect safely handles zero, negative, and non-finite inputs', () => {
  assert.deepEqual(computeContainedRect({ left: 12, top: 34, width: 0, height: 900 }, STAGE_HTML_ASPECT_RATIO), {
    left: 12,
    top: 34,
    width: 0,
    height: 0,
  });
  assert.deepEqual(computeContainedRect({ left: 12, top: 34, width: 1440, height: 0 }, STAGE_HTML_ASPECT_RATIO), {
    left: 12,
    top: 34,
    width: 0,
    height: 0,
  });
  assert.deepEqual(computeContainedRect({ left: 0, top: 0, width: -500, height: 500 }, STAGE_HTML_ASPECT_RATIO), {
    left: 0,
    top: 0,
    width: 0,
    height: 0,
  });
  assert.deepEqual(computeContainedRect({ left: Number.NaN, top: Number.POSITIVE_INFINITY, width: 1000, height: 500 }, 0), {
    left: 0,
    top: 0,
    width: 0,
    height: 0,
  });
  assert.deepEqual(computeContainedRect({ left: 5, top: 6, width: 1000, height: 500 }, Number.NaN), {
    left: 5,
    top: 6,
    width: 0,
    height: 0,
  });
  assert.deepEqual(computeContainedRect({ left: 5, top: 6, width: 1000, height: 500 }, -1.5), {
    left: 5,
    top: 6,
    width: 0,
    height: 0,
  });
});

test('clientPointToNormalized & normalizedToClientPoint preserve <0.001px accuracy across mismatched aspect ratios', () => {
  // Presenter preview sitting inside a 16:10 pane with chrome offsets
  const presenterBox: Rect2D = { left: 28, top: 72, width: 640, height: 400 };
  const presenterContent = computeContainedRect(presenterBox, STAGE_HTML_ASPECT_RATIO);
  assertClose(presenterContent.width, 640, 1e-9);
  assertClose(presenterContent.height, 360, 1e-9);
  assertClose(presenterContent.top, 92, 1e-9);

  // Stage displays: 4:3 projector, 21:9 ultrawide, 9:16 portrait
  const stageConfigs: Array<{ name: string; rect: Rect2D }> = [
    { name: '4:3 Stage', rect: computeContainedRect({ left: 0, top: 0, width: 1024, height: 768 }, STAGE_HTML_ASPECT_RATIO) },
    { name: '21:9 Stage', rect: computeContainedRect({ left: 0, top: 0, width: 2560, height: 1080 }, STAGE_HTML_ASPECT_RATIO) },
    { name: '9:16 Stage', rect: computeContainedRect({ left: 0, top: 0, width: 1080, height: 1920 }, STAGE_HTML_ASPECT_RATIO) },
  ];

  const samples: Array<[number, number]> = [
    [0, 0],
    [1, 0],
    [0, 1],
    [1, 1],
    [0.5, 0.5],
    [0.125, 0.875],
    [0.37123, 0.61942],
  ];

  for (const { name, rect: stageContent } of stageConfigs) {
    for (const [u, v] of samples) {
      const presenterX = presenterContent.left + u * presenterContent.width;
      const presenterY = presenterContent.top + v * presenterContent.height;

      const normFromPresenter = clientPointToNormalized(presenterX, presenterY, presenterContent);
      assert.equal(normFromPresenter.inside, true, `${name} (${u},${v}) must be inside`);
      assertClose(normFromPresenter.nx, u, 1e-12);
      assertClose(normFromPresenter.ny, v, 1e-12);

      const stagePt = normalizedToClientPoint(normFromPresenter.nx, normFromPresenter.ny, stageContent);
      const expectedStageX = stageContent.left + u * stageContent.width;
      const expectedStageY = stageContent.top + v * stageContent.height;
      assertClose(stagePt.x, expectedStageX, 0.001, `${name} X`);
      assertClose(stagePt.y, expectedStageY, 0.001, `${name} Y`);

      // Reverse round-trip back from Stage to Presenter
      const normFromStage = clientPointToNormalized(stagePt.x, stagePt.y, stageContent);
      assert.equal(normFromStage.inside, true);
      const roundTripPresenter = normalizedToClientPoint(normFromStage.nx, normFromStage.ny, presenterContent);
      assertClose(roundTripPresenter.x, presenterX, 0.001, `${name} reverse X`);
      assertClose(roundTripPresenter.y, presenterY, 0.001, `${name} reverse Y`);
    }
  }
});

test('clientPointToNormalized flags letterbox black-bar hits as inside=false and supports clamp mode', () => {
  // 16:9 content inside 16:10 box (top/bottom bars: y in [0, 45) and (855, 900])
  const contentH = computeContainedRect({ left: 0, top: 0, width: 1440, height: 900 }, STAGE_HTML_ASPECT_RATIO);
  const topBar = clientPointToNormalized(720, 10, contentH);
  assert.equal(topBar.inside, false);
  assert.equal(topBar.ny, 0);
  assertClose(topBar.nx, 0.5, 1e-9);

  const bottomBar = clientPointToNormalized(720, 890, contentH);
  assert.equal(bottomBar.inside, false);
  assert.equal(bottomBar.ny, 1);

  // Drag continuation with clamp=true keeps inside=true and clamps cleanly to border
  const clampedTop = clientPointToNormalized(720, -25, contentH, { clamp: true });
  assert.equal(clampedTop.inside, true);
  assert.equal(clampedTop.ny, 0);
  assertClose(clampedTop.nx, 0.5, 1e-9);

  const clampedBottom = clientPointToNormalized(1600, 950, contentH, { clamp: true });
  assert.equal(clampedBottom.inside, true);
  assert.equal(clampedBottom.nx, 1);
  assert.equal(clampedBottom.ny, 1);

  // 16:9 content inside 21:9 box (left/right pillarboxes: x in [0, 320) and (2240, 2560])
  const contentP = computeContainedRect({ left: 0, top: 0, width: 2560, height: 1080 }, STAGE_HTML_ASPECT_RATIO);
  assert.equal(clientPointToNormalized(100, 540, contentP).inside, false);
  assert.equal(clientPointToNormalized(2400, 540, contentP).inside, false);
  assert.equal(clientPointToNormalized(320, 540, contentP).inside, true);
  assert.equal(clientPointToNormalized(2240, 540, contentP).inside, true);

  // Invalid/zero contentRect or NaN/Infinity inputs always fail closed even with clamp=true
  assert.deepEqual(clientPointToNormalized(Number.NaN, 100, contentH, { clamp: true }), {
    nx: 0,
    ny: 0,
    inside: false,
  });
  assert.deepEqual(clientPointToNormalized(100, Number.POSITIVE_INFINITY, contentH, { clamp: true }), {
    nx: 0,
    ny: 0,
    inside: false,
  });
  assert.deepEqual(clientPointToNormalized(100, 100, { left: 0, top: 0, width: 0, height: 100 }, { clamp: true }), {
    nx: 0,
    ny: 0,
    inside: false,
  });

  // normalizedToClientPoint clamps out-of-range and NaN coordinates safely
  assert.deepEqual(normalizedToClientPoint(-0.5, 2.5, contentH), { x: 0, y: 45 + 810 });
  assert.deepEqual(normalizedToClientPoint(Number.NaN, Number.POSITIVE_INFINITY, contentH), { x: 0, y: 45 });
});

test('sanitizeStagePointerPayload rejects malformed/non-finite payloads and normalizes valid ones', () => {
  // Rejects non-objects, missing/invalid fields, NaN, Infinity
  for (const bad of [
    null,
    undefined,
    'pointer',
    42,
    [],
    {},
    { visible: 'true', nx: 0.5, ny: 0.5 },
    { visible: true, nx: '0.5', ny: 0.5 },
    { visible: true, nx: 0.5 },
    { visible: true, nx: Number.NaN, ny: 0.5 },
    { visible: true, nx: 0.5, ny: Number.NaN },
    { visible: true, nx: Number.POSITIVE_INFINITY, ny: 0.5 },
    { visible: true, nx: 0.5, ny: Number.NEGATIVE_INFINITY },
    { visible: false, nx: Number.NaN, ny: 0 },
  ]) {
    assert.equal(sanitizeStagePointerPayload(bad), null, `expected null for ${JSON.stringify(bad)}`);
  }

  // Clamps finite out-of-bounds values and defaults pressed=false, style='laser'
  assert.deepEqual(sanitizeStagePointerPayload({ visible: true, nx: -0.25, ny: 1.75 }), {
    visible: true,
    nx: 0,
    ny: 1,
    pressed: false,
    style: 'laser',
  });

  // Preserves valid pressed and style='cursor', normalizes -0 to +0
  const cursor = sanitizeStagePointerPayload({
    visible: true,
    nx: -0,
    ny: 0.42,
    pressed: true,
    style: 'cursor',
  });
  assert.deepEqual(cursor, {
    visible: true,
    nx: 0,
    ny: 0.42,
    pressed: true,
    style: 'cursor',
  });
  assert.equal(Object.is(cursor?.nx, 0), true);

  // Unknown style / non-boolean pressed fall back safely
  assert.deepEqual(
    sanitizeStagePointerPayload({ visible: false, nx: 0.3, ny: 0.4, pressed: 1, style: 'spotlight' }),
    {
      visible: false,
      nx: 0.3,
      ny: 0.4,
      pressed: false,
      style: 'laser',
    },
  );
});

test('hasMeaningfulPointerChange deduplicates jitter and immediately passes state transitions', () => {
  const base: StagePointerPayload = {
    visible: true,
    nx: 0.5,
    ny: 0.5,
    pressed: false,
    style: 'laser',
  };

  assert.equal(hasMeaningfulPointerChange(null, base), true);
  assert.equal(hasMeaningfulPointerChange(base, { ...base }), false);

  // Sub-pixel jitter below POINTER_MOVE_EPSILON (0.0008) is suppressed
  assert.equal(hasMeaningfulPointerChange(base, { ...base, nx: 0.5 + 0.0004, ny: 0.5 - 0.0007 }), false);

  // Movement at or above epsilon passes through
  assert.equal(hasMeaningfulPointerChange(base, { ...base, nx: 0.5 + POINTER_MOVE_EPSILON }), true);
  assert.equal(hasMeaningfulPointerChange(base, { ...base, ny: 0.5 - POINTER_MOVE_EPSILON }), true);

  // Custom epsilon respected (including 0)
  assert.equal(hasMeaningfulPointerChange(base, { ...base, nx: 0.5001 }, 0.01), false);
  assert.equal(hasMeaningfulPointerChange(base, { ...base, nx: 0.500001 }, 0), true);
  assert.equal(hasMeaningfulPointerChange(base, { ...base }, 0), false);

  // Visible / pressed / style transitions always pass immediately even at identical coordinates
  assert.equal(hasMeaningfulPointerChange(base, { ...base, visible: false }), true);
  assert.equal(hasMeaningfulPointerChange({ ...base, visible: false }, base), true);
  assert.equal(hasMeaningfulPointerChange(base, { ...base, pressed: true }), true);
  assert.equal(hasMeaningfulPointerChange(base, { ...base, style: 'cursor' }), true);

  // Hidden-to-hidden coordinate drift without state change does not emit noise
  const hidden: StagePointerPayload = { ...base, visible: false };
  assert.equal(hasMeaningfulPointerChange(hidden, { ...hidden, nx: 0.9, ny: 0.1 }), false);
});

// ── Part 2: Display Policy, Topology Profiles & Pointer Preferences ──────────

test('normalizers validate mirror policy, display config, pointer prefs, and reject invalid profiles', () => {
  // Mirror policy
  assert.equal(normalizeMirrorPolicy('smart-isolate'), 'smart-isolate');
  assert.equal(normalizeMirrorPolicy('strict-all'), 'strict-all');
  assert.equal(normalizeMirrorPolicy('warn-only'), 'warn-only');
  assert.equal(normalizeMirrorPolicy('unknown'), DEFAULT_DISPLAY_POLICY);
  assert.equal(normalizeMirrorPolicy(null), DEFAULT_DISPLAY_POLICY);
  assert.equal(normalizeMirrorPolicy(123), DEFAULT_DISPLAY_POLICY);

  // Presentation display config
  assert.deepEqual(
    normalizePresentationDisplayConfig({
      stageDisplayId: 69733248,
      prompterMode: 'hud',
      prompterDisplayId: 2528732444,
    }),
    {
      stageDisplayId: 69733248,
      prompterMode: 'hud',
      prompterDisplayId: 2528732444,
    },
  );
  assert.deepEqual(
    normalizePresentationDisplayConfig({
      stageDisplayId: 1.5,
      prompterMode: 'bogus',
      prompterDisplayId: Number.NaN,
    }),
    DEFAULT_PRESENTATION_DISPLAY_CONFIG,
  );
  assert.deepEqual(normalizePresentationDisplayConfig(null), DEFAULT_PRESENTATION_DISPLAY_CONFIG);
  assert.deepEqual(normalizePresentationDisplayConfig([]), DEFAULT_PRESENTATION_DISPLAY_CONFIG);

  // Stage pointer prefs
  assert.deepEqual(normalizeStagePointerPrefs({ mode: 'press', style: 'cursor' }), {
    mode: 'press',
    style: 'cursor',
  });
  assert.deepEqual(normalizeStagePointerPrefs({ mode: 'off', style: 'invalid' }), {
    mode: 'off',
    style: 'laser',
  });
  assert.deepEqual(normalizeStagePointerPrefs({ mode: 'invalid', style: 'cursor' }), {
    mode: 'hover',
    style: 'cursor',
  });
  assert.deepEqual(normalizeStagePointerPrefs(undefined), DEFAULT_STAGE_POINTER_PREFS);

  // Display profiles strict validation & rejection
  const validProfile = (fp: string, updatedAt: number): DisplayTopologyProfile => ({
    fingerprint: fp,
    stageDisplayId: 101,
    prompterMode: 'console',
    prompterDisplayId: 202,
    updatedAt,
  });

  const normalized = normalizeDisplayProfiles({
    // Valid 8-char and 64-char hex fingerprints
    'a1b2c3d4': validProfile('a1b2c3d4', 100),
    ['f'.repeat(64)]: validProfile('f'.repeat(64), 200),
    // Missing inner fingerprint is accepted and filled from key
    '0123456789abcdef': {
      stageDisplayId: 'auto',
      prompterMode: 'none',
      prompterDisplayId: 'auto',
      updatedAt: 300,
    },
    // Invalid keys (too short, too long, uppercase, non-hex, prototype/path)
    'abc1234': validProfile('abc1234', 999),
    ['a'.repeat(65)]: validProfile('a'.repeat(65), 999),
    'A1B2C3D4': validProfile('A1B2C3D4', 999),
    'g1b2c3d4': validProfile('g1b2c3d4', 999),
    '../evil12': validProfile('../evil12', 999),
    constructor: validProfile('constructor', 999),
    // Invalid values under valid hex keys
    '11111111': null,
    '22222222': [],
    '33333333': { ...validProfile('99999999', 500) }, // mismatched inner fingerprint
    '44444444': { fingerprint: '44444444', stageDisplayId: 1.5, prompterMode: 'console', prompterDisplayId: 'auto', updatedAt: 500 },
    '55555555': { fingerprint: '55555555', stageDisplayId: 'auto', prompterMode: 'console', prompterDisplayId: Number.POSITIVE_INFINITY, updatedAt: 500 },
    '66666666': { fingerprint: '66666666', stageDisplayId: 'auto', prompterMode: 'invalid', prompterDisplayId: 'auto', updatedAt: 500 },
    '77777777': { fingerprint: '77777777', stageDisplayId: 'auto', prompterMode: 'hud', prompterDisplayId: 'auto', updatedAt: -10 },
    '88888888': { fingerprint: '88888888', stageDisplayId: 'auto', prompterMode: 'hud', prompterDisplayId: 'auto', updatedAt: Number.NaN },
  });

  assert.deepEqual(Object.keys(normalized).sort(), ['0123456789abcdef', 'a1b2c3d4', 'f'.repeat(64)]);
  assert.equal(normalized['0123456789abcdef'].fingerprint, '0123456789abcdef');
  assert.equal(normalized['0123456789abcdef'].prompterMode, 'none');
});

test('settings.ts persists displayPolicy and pointer preferences across reload', async () => {
  await resetSettings();

  // Defaults on fresh install
  assert.equal(displayPolicySettings(), 'smart-isolate');
  assert.deepEqual(stagePointerSettings(), { mode: 'hover', style: 'laser' });
  assert.deepEqual(displayProfilesSettings(), {});

  const initialView = settingsView();
  assert.equal(initialView.displayPolicy, 'smart-isolate');
  assert.deepEqual(initialView.pointer, { mode: 'hover', style: 'laser' });
  assert.deepEqual(initialView.displayProfiles, {});

  // Update displayPolicy & partial pointer patch
  await updateSettings({
    displayPolicy: 'strict-all',
    pointer: { mode: 'press' },
  });
  assert.equal(displayPolicySettings(), 'strict-all');
  assert.deepEqual(stagePointerSettings(), { mode: 'press', style: 'laser' });

  // Update only style — mode must be preserved
  await updateSettings({
    pointer: { style: 'cursor' },
  });
  assert.deepEqual(stagePointerSettings(), { mode: 'press', style: 'cursor' });

  // Malformed runtime patches are safely ignored without clobbering saved values
  await updateSettings({
    displayPolicy: 'not-a-policy' as never,
    pointer: { mode: 'bad-mode' as never, style: 'bad-style' as never },
  });
  assert.equal(displayPolicySettings(), 'strict-all');
  assert.deepEqual(stagePointerSettings(), { mode: 'press', style: 'cursor' });

  // Reload from disk verifies atomic persistence
  await loadSettings();
  assert.equal(displayPolicySettings(), 'strict-all');
  assert.deepEqual(stagePointerSettings(), { mode: 'press', style: 'cursor' });
  assert.equal(settingsView().displayPolicy, 'strict-all');
  assert.deepEqual(settingsView().pointer, { mode: 'press', style: 'cursor' });

  // Switch to warn-only + off
  await updateSettings({
    displayPolicy: 'warn-only',
    pointer: { mode: 'off', style: 'laser' },
  });
  await loadSettings();
  assert.equal(displayPolicySettings(), 'warn-only');
  assert.deepEqual(stagePointerSettings(), { mode: 'off', style: 'laser' });
});

test('saveDisplayProfile, getDisplayProfile, and resetDisplayProfile merge, validate, persist, and serialize cleanly', async () => {
  await resetSettings();

  const fp = 'a1b2c3d4e5f60708';
  assert.equal(getDisplayProfile(fp), null);
  assert.equal(getDisplayProfile('INVALID!'), null);

  // Invalid fingerprint rejected by saveDisplayProfile
  await assert.rejects(() => saveDisplayProfile('INVALID!', { prompterMode: 'hud' }), /Invalid display topology fingerprint/);
  await assert.rejects(() => saveDisplayProfile('abc123', { prompterMode: 'hud' }), /Invalid display topology fingerprint/);

  // Initial save with partial config merges onto defaults
  const first = await saveDisplayProfile(fp, {
    stageDisplayId: 1001,
    prompterDisplayId: 2002,
  });
  assert.equal(first.fingerprint, fp);
  assert.equal(first.stageDisplayId, 1001);
  assert.equal(first.prompterDisplayId, 2002);
  assert.equal(first.prompterMode, 'console');
  assert.ok(first.updatedAt > 0);

  // Second partial save merges onto existing profile and bumps updatedAt
  const second = await saveDisplayProfile(fp, {
    prompterMode: 'none',
  });
  assert.equal(second.stageDisplayId, 1001);
  assert.equal(second.prompterDisplayId, 2002);
  assert.equal(second.prompterMode, 'none');
  assert.ok(second.updatedAt > first.updatedAt);

  // Persists across loadSettings()
  await loadSettings();
  const reloaded = getDisplayProfile(fp);
  assert.deepEqual(reloaded, second);
  assert.deepEqual(settingsView().displayProfiles?.[fp], second);

  // Concurrent updateSettings + saveDisplayProfile must not lose either write
  const fp2 = 'deadbeefcafebabe';
  await Promise.all([
    updateSettings({ displayPolicy: 'strict-all', pointer: { mode: 'press', style: 'cursor' } }),
    saveDisplayProfile(fp2, { stageDisplayId: 3003, prompterMode: 'hud', prompterDisplayId: 4004 }),
  ]);
  await loadSettings();
  assert.equal(displayPolicySettings(), 'strict-all');
  assert.deepEqual(stagePointerSettings(), { mode: 'press', style: 'cursor' });
  assert.equal(getDisplayProfile(fp)?.prompterMode, 'none');
  assert.equal(getDisplayProfile(fp2)?.stageDisplayId, 3003);

  // resetDisplayProfile deletes targeted profile and ignores unknown/invalid fingerprints
  await resetDisplayProfile('not-valid');
  await resetDisplayProfile('00000000');
  await resetDisplayProfile(fp);
  assert.equal(getDisplayProfile(fp), null);
  assert.ok(getDisplayProfile(fp2));

  await loadSettings();
  assert.equal(getDisplayProfile(fp), null);
  assert.ok(getDisplayProfile(fp2));

  // Resetting last profile removes displayProfiles cleanly
  await resetDisplayProfile(fp2);
  await loadSettings();
  assert.deepEqual(displayProfilesSettings(), {});
});

test('displayProfiles enforces 16-entry LRU eviction via both saveDisplayProfile and loadSettings', async () => {
  await resetSettings();

  const fpOf = (i: number) => i.toString(16).padStart(16, '0');

  // Insert 16 profiles: fp(1) oldest ... fp(16) newest
  for (let i = 1; i <= MAX_DISPLAY_PROFILES; i += 1) {
    await saveDisplayProfile(fpOf(i), {
      stageDisplayId: i,
      prompterMode: 'console',
      prompterDisplayId: i + 100,
    });
  }
  assert.equal(Object.keys(displayProfilesSettings()).length, MAX_DISPLAY_PROFILES);

  // Touch fp(1) so it becomes the MOST recently used; fp(2) is now the LRU victim
  await saveDisplayProfile(fpOf(1), { prompterMode: 'hud' });

  // Insert fp(17) and fp(18): should evict fp(2) and fp(3), keeping fp(1) and fp(4)..fp(18)
  await saveDisplayProfile(fpOf(17), { stageDisplayId: 17, prompterMode: 'none', prompterDisplayId: 'auto' });
  await saveDisplayProfile(fpOf(18), { stageDisplayId: 18, prompterMode: 'console', prompterDisplayId: 118 });

  await loadSettings();
  const kept = displayProfilesSettings();
  assert.equal(Object.keys(kept).length, MAX_DISPLAY_PROFILES);
  assert.equal(getDisplayProfile(fpOf(1))?.prompterMode, 'hud', 'recently updated fp(1) must survive eviction');
  assert.equal(getDisplayProfile(fpOf(2)), null, 'LRU fp(2) must be evicted');
  assert.equal(getDisplayProfile(fpOf(3)), null, 'second-oldest fp(3) must be evicted');
  assert.ok(getDisplayProfile(fpOf(4)), 'fp(4) must remain');
  assert.equal(getDisplayProfile(fpOf(17))?.prompterMode, 'none');
  assert.equal(getDisplayProfile(fpOf(18))?.stageDisplayId, 18);

  // Disk JSON containing 20 profiles + invalid entries is sanitized and trimmed to 16 newest on loadSettings()
  const bloated: Record<string, unknown> = {
    'INVALID_KEY': { fingerprint: 'INVALID_KEY', stageDisplayId: 1, prompterMode: 'console', prompterDisplayId: 2, updatedAt: 999999 },
    'deadbeef': { fingerprint: 'deadbeef', stageDisplayId: 'bad', prompterMode: 'console', prompterDisplayId: 2, updatedAt: 999999 },
  };
  for (let i = 1; i <= 20; i += 1) {
    const fp = fpOf(100 + i);
    bloated[fp] = {
      fingerprint: fp,
      stageDisplayId: i,
      prompterMode: 'console',
      prompterDisplayId: 'auto',
      updatedAt: i * 1000,
    };
  }
  await resetSettings({
    displayPolicy: 'invalid-on-disk',
    pointer: { mode: 'invalid-mode', style: 'cursor' },
    displayProfiles: bloated,
  });

  assert.equal(displayPolicySettings(), 'smart-isolate');
  assert.deepEqual(stagePointerSettings(), { mode: 'hover', style: 'cursor' });
  const loadedProfiles = displayProfilesSettings();
  assert.equal(Object.keys(loadedProfiles).length, MAX_DISPLAY_PROFILES);
  assert.equal(getDisplayProfile(fpOf(101)), null);
  assert.equal(getDisplayProfile(fpOf(104)), null);
  assert.ok(getDisplayProfile(fpOf(105)));
  assert.ok(getDisplayProfile(fpOf(120)));

  // Clearing all profiles via updateSettings({ displayProfiles: {} }) works cleanly
  await updateSettings({ displayProfiles: {} });
  await loadSettings();
  assert.deepEqual(displayProfilesSettings(), {});
});

test('autoExtendOnFullMirror defaults to true, persists false/true across reload, and ignores malformed values', async () => {
  // Normalizer strict boolean validation
  assert.equal(DEFAULT_AUTO_EXTEND_ON_FULL_MIRROR, true);
  assert.equal(normalizeAutoExtendOnFullMirror(true), true);
  assert.equal(normalizeAutoExtendOnFullMirror(false), false);
  for (const bad of [undefined, null, 'false', 'true', 0, 1, {}, []]) {
    assert.equal(normalizeAutoExtendOnFullMirror(bad), DEFAULT_AUTO_EXTEND_ON_FULL_MIRROR);
  }

  // Fresh install defaults to true
  await resetSettings();
  assert.equal(autoExtendOnFullMirrorSettings(), true);
  assert.equal(settingsView().autoExtendOnFullMirror, true);

  // Older settings.json without autoExtendOnFullMirror defaults to true
  await resetSettings({ displayPolicy: 'smart-isolate' });
  assert.equal(autoExtendOnFullMirrorSettings(), true);
  assert.equal(settingsView().autoExtendOnFullMirror, true);

  // Persists false via updateSettings and survives reload
  await updateSettings({ autoExtendOnFullMirror: false });
  assert.equal(autoExtendOnFullMirrorSettings(), false);
  assert.equal(settingsView().autoExtendOnFullMirror, false);

  await loadSettings();
  assert.equal(autoExtendOnFullMirrorSettings(), false);
  assert.equal(settingsView().autoExtendOnFullMirror, false);

  // Malformed runtime patches are safely ignored without clobbering saved false
  for (const bad of ['true', 'false', 1, 0, null, {}, []]) {
    await updateSettings({ autoExtendOnFullMirror: bad as never });
    assert.equal(autoExtendOnFullMirrorSettings(), false);
    assert.equal(settingsView().autoExtendOnFullMirror, false);
  }

  // Unrelated updates preserve autoExtendOnFullMirror
  await updateSettings({ displayPolicy: 'strict-all' });
  await loadSettings();
  assert.equal(displayPolicySettings(), 'strict-all');
  assert.equal(autoExtendOnFullMirrorSettings(), false);

  // Persists true via updateSettings and survives reload
  await updateSettings({ autoExtendOnFullMirror: true });
  assert.equal(autoExtendOnFullMirrorSettings(), true);
  assert.equal(settingsView().autoExtendOnFullMirror, true);

  await loadSettings();
  assert.equal(autoExtendOnFullMirrorSettings(), true);
  assert.equal(settingsView().autoExtendOnFullMirror, true);

  // Malformed runtime patches do not clobber saved true
  for (const bad of ['false', '', 0, null, {}, []]) {
    await updateSettings({ autoExtendOnFullMirror: bad as never });
    assert.equal(autoExtendOnFullMirrorSettings(), true);
    assert.equal(settingsView().autoExtendOnFullMirror, true);
  }

  // Malformed on-disk values normalize back to default true on loadSettings()
  for (const bad of ['false', 0, null, {}, []]) {
    await resetSettings({ autoExtendOnFullMirror: bad });
    assert.equal(autoExtendOnFullMirrorSettings(), true);
    assert.equal(settingsView().autoExtendOnFullMirror, true);
  }
});
