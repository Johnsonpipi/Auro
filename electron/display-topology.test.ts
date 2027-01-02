import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { promisify } from 'node:util';
import type { BrowserWindow, BrowserWindowConstructorOptions, Display } from 'electron';
import {
  buildIdentifyOverlayHtml,
  DisplayIdentifier,
  escapeHtml,
} from './display-identify';
import {
  buildFailClosedTopologySnapshot,
  buildTopologyFingerprint,
  createPlatformTopologyProbeRunner,
  createTopologyProbeScheduler,
  getMacTopologyProbeCommand,
  MAC_CG_TOPOLOGY_PROBE_SCRIPT,
  OSASCRIPT_BIN,
  parseMacTopologyProbeOutput,
  parseWindowsMirrorProbeOutput,
  parseWindowsTopologyProbeOutput,
  SYSTEM_PROFILER_BIN,
  WINDOWS_MIRROR_PROBE_SCRIPT,
  WINDOWS_POWERSHELL_BIN,
  type DisplayTopologySnapshot,
} from './displays';
import { setUiLocale } from './i18n';

const execFileAsync = promisify(execFile);

function makeDisplay(overrides: {
  id: number;
  label?: string;
  bounds: { x: number; y: number; width: number; height: number };
  workArea?: { x: number; y: number; width: number; height: number };
  scaleFactor?: number;
  internal?: boolean;
}): Display {
  return {
    id: overrides.id,
    label: overrides.label ?? '',
    bounds: overrides.bounds,
    workArea: overrides.workArea ?? overrides.bounds,
    scaleFactor: overrides.scaleFactor ?? 1,
    internal: overrides.internal ?? false,
  } as unknown as Display;
}

// ── 1. macOS CoreGraphics topology parsing ──────────────────────────────────

test('display-topology (macOS): parses 3-screen partial mirror [A(mirrored,2), C(safe,1)]', () => {
  const macPrimary = makeDisplay({
    id: 1,
    label: 'Built-in Retina Display',
    bounds: { x: 0, y: 0, width: 1512, height: 982 },
    workArea: { x: 0, y: 38, width: 1512, height: 944 },
    scaleFactor: 2,
    internal: true,
  });
  const extSafe = makeDisplay({
    id: 3,
    label: 'DELL U2723QE',
    bounds: { x: 1512, y: 0, width: 2560, height: 1440 },
    workArea: { x: 1512, y: 25, width: 2560, height: 1415 },
    scaleFactor: 2,
    internal: false,
  });

  const cgOut = JSON.stringify({
    ok: true,
    displays: [
      { id: 1, isMirrored: true, mirrorCount: 2, primaryId: 1, builtin: true },
      { id: 3, isMirrored: false, mirrorCount: 1, primaryId: 3, builtin: false },
    ],
  });

  const snap = parseMacTopologyProbeOutput(cgOut, [macPrimary, extSafe]);
  assert.ok(snap);
  assert.equal(snap.probeStatus, 'ok');
  assert.deepEqual(snap.mirroredDisplayIds, [1]);
  assert.deepEqual(snap.safeDisplayIds, [3]);
  assert.equal(snap.displays.length, 2);

  assert.equal(snap.displays[0].id, 1);
  assert.equal(snap.displays[0].primary, true);
  assert.equal(snap.displays[0].internal, true);
  assert.equal(snap.displays[0].isMirrored, true);
  assert.equal(snap.displays[0].mirrorCount, 2);
  assert.equal(snap.displays[0].label, 'Built-in Retina Display');

  assert.equal(snap.displays[1].id, 3);
  assert.equal(snap.displays[1].primary, false);
  assert.equal(snap.displays[1].internal, false);
  assert.equal(snap.displays[1].isMirrored, false);
  assert.equal(snap.displays[1].mirrorCount, 1);
  assert.equal(snap.displays[1].label, 'DELL U2723QE');
  assert.match(snap.fingerprint, /^[a-f0-9]{16}$/);
});

test('display-topology (macOS): parses 2-screen full mirror, 3-way mirror, and 2/3-screen extended', () => {
  const d1 = makeDisplay({ id: 10, label: 'MacBook Pro', bounds: { x: 0, y: 0, width: 1728, height: 1117 }, scaleFactor: 2, internal: true });
  const d2 = makeDisplay({ id: 20, label: 'Projector', bounds: { x: 1728, y: 0, width: 1920, height: 1080 }, scaleFactor: 1, internal: false });
  const d3 = makeDisplay({ id: 30, label: 'Sidecar iPad', bounds: { x: -1180, y: 0, width: 1180, height: 820 }, scaleFactor: 2, internal: false });

  // 2-screen full mirror (collapsed into 1 logical Electron display)
  const fullMirror = parseMacTopologyProbeOutput(
    JSON.stringify({ ok: true, displays: [{ id: 10, isMirrored: true, mirrorCount: 2, primaryId: 10, builtin: true }] }),
    [d1],
  );
  assert.ok(fullMirror);
  assert.equal(fullMirror.probeStatus, 'ok');
  assert.deepEqual(fullMirror.mirroredDisplayIds, [10]);
  assert.deepEqual(fullMirror.safeDisplayIds, []);
  assert.equal(fullMirror.displays[0].mirrorCount, 2);

  // 3-way mirror set
  const tripleMirror = parseMacTopologyProbeOutput(
    JSON.stringify({ ok: true, displays: [{ id: 10, isMirrored: true, mirrorCount: 3, primaryId: 10, builtin: true }] }),
    [d1],
  );
  assert.ok(tripleMirror);
  assert.equal(tripleMirror.displays[0].mirrorCount, 3);

  // 2-screen extended
  const ext2 = parseMacTopologyProbeOutput(
    JSON.stringify({
      ok: true,
      displays: [
        { id: 10, isMirrored: false, mirrorCount: 1, primaryId: 10, builtin: true },
        { id: 20, isMirrored: false, mirrorCount: 1, primaryId: 20, builtin: false },
      ],
    }),
    [d1, d2],
  );
  assert.ok(ext2);
  assert.equal(ext2.probeStatus, 'ok');
  assert.deepEqual(ext2.mirroredDisplayIds, []);
  assert.deepEqual(ext2.safeDisplayIds, [10, 20]);

  // 3-screen extended (with diagnostic prelude line before JSON)
  const ext3 = parseMacTopologyProbeOutput(
    `warning: non-json diagnostic\n${JSON.stringify({
      ok: true,
      displays: [
        { id: 10, isMirrored: false, mirrorCount: 1, primaryId: 10, builtin: true },
        { id: 20, isMirrored: false, mirrorCount: 1, primaryId: 20, builtin: false },
        { id: 30, isMirrored: false, mirrorCount: 1, primaryId: 30, builtin: false },
      ],
    })}\n`,
    [d1, d2, d3],
  );
  assert.ok(ext3);
  assert.equal(ext3.probeStatus, 'ok');
  assert.deepEqual(ext3.mirroredDisplayIds, []);
  assert.deepEqual(ext3.safeDisplayIds, [10, 20, 30]);
});

test('display-topology (macOS): corrupt/empty/incomplete outputs return null and overlapping bounds fail closed', () => {
  const d1 = makeDisplay({ id: 1, label: 'Main', bounds: { x: 0, y: 0, width: 1440, height: 900 }, internal: true });
  const d2 = makeDisplay({ id: 2, label: 'Ext', bounds: { x: 1440, y: 0, width: 1920, height: 1080 }, internal: false });

  assert.equal(parseMacTopologyProbeOutput('', [d1]), null);
  assert.equal(parseMacTopologyProbeOutput('   \n', [d1]), null);
  assert.equal(parseMacTopologyProbeOutput('not-json', [d1]), null);
  assert.equal(parseMacTopologyProbeOutput(JSON.stringify({ ok: false, error: 'CG failed' }), [d1]), null);
  assert.equal(parseMacTopologyProbeOutput(JSON.stringify({ ok: true, displays: [{ id: 1 }] }), [d1]), null);
  // Missing display 2 attribution -> null (triggers fallback / fail-closed)
  assert.equal(
    parseMacTopologyProbeOutput(
      JSON.stringify({ ok: true, displays: [{ id: 1, isMirrored: true, mirrorCount: 2, primaryId: 1, builtin: true }] }),
      [d1, d2],
    ),
    null,
  );

  // Overlapping display bounds -> fail-closed unknown even if CG claims unmirrored
  const overlap1 = makeDisplay({ id: 1, label: 'A', bounds: { x: 0, y: 0, width: 1920, height: 1080 }, internal: true });
  const overlap2 = makeDisplay({ id: 2, label: 'B', bounds: { x: 0, y: 0, width: 1920, height: 1080 }, internal: false });
  const failClosed = parseMacTopologyProbeOutput(
    JSON.stringify({
      ok: true,
      displays: [
        { id: 1, isMirrored: false, mirrorCount: 1, primaryId: 1, builtin: true },
        { id: 2, isMirrored: false, mirrorCount: 1, primaryId: 2, builtin: false },
      ],
    }),
    [overlap1, overlap2],
  );
  assert.ok(failClosed);
  assert.equal(failClosed.probeStatus, 'unknown');
  assert.deepEqual(failClosed.safeDisplayIds, []);
  assert.deepEqual(failClosed.mirroredDisplayIds, [1, 2]);
  assert.equal(failClosed.displays.every((d) => d.isMirrored), true);
});

test('display-topology (macOS): platform runner falls back cleanly to system_profiler and fails closed when mirrored', async () => {
  const d1 = makeDisplay({ id: 1, label: 'Built-in', bounds: { x: 0, y: 0, width: 1512, height: 982 }, internal: true });
  const d2 = makeDisplay({ id: 2, label: 'External', bounds: { x: 1512, y: 0, width: 2560, height: 1440 }, internal: false });

  // 1. CG succeeds -> never calls system_profiler
  const calls1: string[] = [];
  const runnerOk = createPlatformTopologyProbeRunner('darwin', (file, _args, _opts, cb) => {
    calls1.push(file);
    cb(
      null,
      JSON.stringify({
        ok: true,
        displays: [
          { id: 1, isMirrored: true, mirrorCount: 2, primaryId: 1, builtin: true },
          { id: 2, isMirrored: false, mirrorCount: 1, primaryId: 2, builtin: false },
        ],
      }),
      '',
    );
  });
  const res1 = await runnerOk([d1, d2]);
  assert.deepEqual(calls1, [OSASCRIPT_BIN]);
  assert.equal(res1.probeStatus, 'ok');
  assert.deepEqual(res1.mirroredDisplayIds, [1]);
  assert.deepEqual(res1.safeDisplayIds, [2]);

  // 2. CG fails, system_profiler reports extended -> all safe ok
  const calls2: string[] = [];
  const runnerFallbackExtended = createPlatformTopologyProbeRunner('darwin', (file, _args, _opts, cb) => {
    calls2.push(file);
    if (file === OSASCRIPT_BIN) {
      cb(new Error('osascript timeout'), '', '');
      return;
    }
    cb(null, JSON.stringify({ SPDisplaysDataType: [{ spdisplays_ndrvs: [{ spdisplays_mirror: 'spdisplays_off' }] }] }), '');
  });
  const res2 = await runnerFallbackExtended([d1, d2]);
  assert.deepEqual(calls2, [OSASCRIPT_BIN, SYSTEM_PROFILER_BIN]);
  assert.equal(res2.probeStatus, 'ok');
  assert.deepEqual(res2.mirroredDisplayIds, []);
  assert.deepEqual(res2.safeDisplayIds, [1, 2]);

  // 3. CG fails, system_profiler reports mirrored -> fail-closed unknown (ALL mirrored, zero safe!)
  const runnerFallbackMirrored = createPlatformTopologyProbeRunner('darwin', (file, _args, _opts, cb) => {
    if (file === OSASCRIPT_BIN) {
      cb(new Error('osascript failed'), '', '');
      return;
    }
    cb(null, JSON.stringify({ SPDisplaysDataType: [{ spdisplays_ndrvs: [{ spdisplays_mirror: 'spdisplays_on' }] }] }), '');
  });
  const res3 = await runnerFallbackMirrored([d1, d2]);
  assert.equal(res3.probeStatus, 'unknown');
  assert.deepEqual(res3.mirroredDisplayIds, [1, 2]);
  assert.deepEqual(res3.safeDisplayIds, []);
  assert.equal(res3.displays.every((d) => d.isMirrored), true);

  // 4. Both CG and system_profiler fail -> fail-closed unknown
  const runnerBothFail = createPlatformTopologyProbeRunner('darwin', (_file, _args, _opts, cb) => {
    cb(new Error('boom'), '', '');
  });
  const res4 = await runnerBothFail([d1, d2]);
  assert.equal(res4.probeStatus, 'unknown');
  assert.deepEqual(res4.safeDisplayIds, []);

  // 5. CG fails and system_profiler exits 0 with corrupt JSON, plain error text, {}, or empty display list -> fail-closed!
  for (const badStdout of [
    '{"SPDisplaysDataType": [{"spdisplays_ndrvs": [', // truncated / corrupt JSON
    'system_profiler: error querying display subsystem\n', // plain warning / error text
    '{}', // missing SPDisplaysDataType
    JSON.stringify({ SPDisplaysDataType: [] }), // empty SPDisplaysDataType
    JSON.stringify({ SPDisplaysDataType: [{ _name: 'Apple M4', spdisplays_ndrvs: [] }] }), // no displays reported
  ]) {
    const badSpRunner = createPlatformTopologyProbeRunner('darwin', (file, _args, _opts, cb) => {
      if (file === OSASCRIPT_BIN) {
        cb(new Error('osascript failed'), '', '');
        return;
      }
      cb(null, badStdout, '');
    });
    const res = await badSpRunner([d1, d2]);
    assert.equal(res.probeStatus, 'unknown', `expected fail-closed unknown for stdout: ${badStdout}`);
    assert.deepEqual(res.mirroredDisplayIds, [1, 2]);
    assert.deepEqual(res.safeDisplayIds, []);
    assert.equal(res.displays.every((d) => d.isMirrored), true);
  }
});

test('display-topology (macOS live smoke): JXA CoreGraphics probe executes cleanly on darwin host', async (t) => {
  if (process.platform !== 'darwin') {
    t.skip('macOS-only live CoreGraphics JXA smoke test');
    return;
  }

  assert.match(MAC_CG_TOPOLOGY_PROBE_SCRIPT, /CGDisplayIsInMirrorSet/);
  assert.match(MAC_CG_TOPOLOGY_PROBE_SCRIPT, /CGDisplayMirrorsDisplay/);

  const cmd = getMacTopologyProbeCommand();
  assert.equal(cmd.bin, OSASCRIPT_BIN);
  const { stdout } = await execFileAsync(cmd.bin, cmd.args, { timeout: 5000, maxBuffer: 1024 * 1024 });
  const parsed = JSON.parse(stdout.trim()) as {
    ok: boolean;
    displays: Array<{ id: number; isMirrored: boolean; mirrorCount: number; primaryId: number; builtin: boolean }>;
  };

  assert.equal(parsed.ok, true, `expected ok:true from live CG probe, got: ${stdout}`);
  assert.ok(Array.isArray(parsed.displays));
  assert.ok(parsed.displays.length >= 1, 'expected at least 1 active display on macOS host');
  for (const d of parsed.displays) {
    assert.equal(typeof d.id, 'number');
    assert.ok(d.id > 0);
    assert.equal(typeof d.isMirrored, 'boolean');
    assert.equal(typeof d.mirrorCount, 'number');
    assert.ok(d.mirrorCount >= 1);
    assert.equal(typeof d.primaryId, 'number');
    assert.equal(typeof d.builtin, 'boolean');
  }

  // Also test passing explicit display IDs via argv and parsing end-to-end
  const explicitIds = parsed.displays.map((d) => d.id);
  const cmdWithArgs = getMacTopologyProbeCommand(explicitIds);
  const { stdout: stdoutWithArgs } = await execFileAsync(cmdWithArgs.bin, cmdWithArgs.args, {
    timeout: 5000,
    maxBuffer: 1024 * 1024,
  });
  const syntheticDisplays = parsed.displays.map((d, idx) =>
    makeDisplay({
      id: d.id,
      label: d.builtin ? 'Built-in Retina Display' : `External ${idx + 1}`,
      bounds: { x: idx * 1920, y: 0, width: 1920, height: 1080 },
      scaleFactor: 2,
      internal: d.builtin,
    }),
  );
  const snap = parseMacTopologyProbeOutput(stdoutWithArgs, syntheticDisplays);
  assert.ok(snap);
  assert.equal(snap.probeStatus, 'ok');
  assert.equal(snap.displays.length, parsed.displays.length);
  assert.match(snap.fingerprint, /^[a-f0-9]{16}$/);
});

// ── 2. Windows QueryDisplayConfig per-source topology parsing ───────────────

test('display-topology (Windows): C# probe source emits source modes and preserves parseWindowsMirrorProbeOutput', () => {
  assert.match(WINDOWS_MIRROR_PROBE_SCRIPT, /DISPLAYCONFIG_MODE_INFO_TYPE_SOURCE/);
  assert.match(WINDOWS_MIRROR_PROBE_SCRIPT, /sourcePosX/);
  assert.match(WINDOWS_MIRROR_PROBE_SCRIPT, /sourcePosY/);
  assert.match(WINDOWS_MIRROR_PROBE_SCRIPT, /sourceWidth/);
  assert.match(WINDOWS_MIRROR_PROBE_SCRIPT, /sourceHeight/);
  assert.match(WINDOWS_MIRROR_PROBE_SCRIPT, /CultureInfo\.InvariantCulture/);

  const partialCloneJson = JSON.stringify({
    mirrored: true,
    topology: 4,
    activePaths: 3,
    duplicateSources: 1,
    sources: [
      { x: 0, y: 0, width: 1920, height: 1080, pathCount: 2 },
      { x: 1920, y: 0, width: 2560, height: 1440, pathCount: 1 },
    ],
  });
  assert.equal(parseWindowsMirrorProbeOutput(partialCloneJson), 'mirrored');

  const extendedJson = JSON.stringify({
    mirrored: false,
    topology: 4,
    activePaths: 2,
    duplicateSources: 0,
    sources: [
      { x: 0, y: 0, width: 1920, height: 1080, pathCount: 1 },
      { x: 1920, y: 0, width: 2560, height: 1440, pathCount: 1 },
    ],
  });
  assert.equal(parseWindowsMirrorProbeOutput(extendedJson), 'extended');
});

test('display-topology (Windows): parses 3-screen partial clone with DIP and HiDPI (scaleFactor 1.5 / 2.0)', () => {
  // 1. Exact DIP (scaleFactor = 1.0)
  const dipA = makeDisplay({ id: 101, label: 'Laptop', bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1, internal: true });
  const dipC = makeDisplay({ id: 102, label: 'Dell 27', bounds: { x: 1920, y: 0, width: 2560, height: 1440 }, scaleFactor: 1, internal: false });

  const dipOut = JSON.stringify({
    mirrored: true,
    topology: 4,
    activePaths: 3,
    duplicateSources: 1,
    sources: [
      { x: 0, y: 0, width: 1920, height: 1080, pathCount: 2 },
      { x: 1920, y: 0, width: 2560, height: 1440, pathCount: 1 },
    ],
  });
  const dipSnap = parseWindowsTopologyProbeOutput(dipOut, [dipA, dipC]);
  assert.ok(dipSnap);
  assert.equal(dipSnap.probeStatus, 'ok');
  assert.deepEqual(dipSnap.mirroredDisplayIds, [101]);
  assert.deepEqual(dipSnap.safeDisplayIds, [102]);
  assert.equal(dipSnap.displays[0].isMirrored, true);
  assert.equal(dipSnap.displays[0].mirrorCount, 2);
  assert.equal(dipSnap.displays[1].isMirrored, false);
  assert.equal(dipSnap.displays[1].mirrorCount, 1);

  // 2. Uniform HiDPI (scaleFactor = 2.0) with ±2px rounding tolerance
  const hi2A = makeDisplay({ id: 201, label: '4K Primary', bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 2, internal: true });
  const hi2C = makeDisplay({ id: 202, label: '4K Extended', bounds: { x: 1920, y: 0, width: 1920, height: 1080 }, scaleFactor: 2, internal: false });
  const hi2Out = JSON.stringify({
    mirrored: true,
    topology: 4,
    activePaths: 3,
    duplicateSources: 1,
    sources: [
      { x: 0, y: 0, width: 3840, height: 2160, pathCount: 2 },
      { x: 3842, y: 0, width: 3840, height: 2160, pathCount: 1 },
    ],
  });
  const hi2Snap = parseWindowsTopologyProbeOutput(hi2Out, [hi2A, hi2C]);
  assert.ok(hi2Snap);
  assert.equal(hi2Snap.probeStatus, 'ok');
  assert.deepEqual(hi2Snap.mirroredDisplayIds, [201]);
  assert.deepEqual(hi2Snap.safeDisplayIds, [202]);

  // 3. Mixed HiDPI (primary 2880x1800 @ 1.5x cloned, external 3840x2160 @ 2.0x safe at Win32 physical x=2880 while Electron DIP x=1920)
  const mixA = makeDisplay({ id: 301, label: 'Surface Laptop', bounds: { x: 0, y: 0, width: 1920, height: 1200 }, scaleFactor: 1.5, internal: true });
  const mixC = makeDisplay({ id: 302, label: 'LG 4K', bounds: { x: 1920, y: 0, width: 1920, height: 1080 }, scaleFactor: 2, internal: false });
  const mixOut = JSON.stringify({
    mirrored: true,
    topology: 4,
    activePaths: 3,
    duplicateSources: 1,
    sources: [
      { x: 0, y: 0, width: 2880, height: 1800, pathCount: 2 },
      { x: 2880, y: 0, width: 3840, height: 2160, pathCount: 1 },
    ],
  });
  const mixSnap = parseWindowsTopologyProbeOutput(mixOut, [mixA, mixC]);
  assert.ok(mixSnap);
  assert.equal(mixSnap.probeStatus, 'ok');
  assert.deepEqual(mixSnap.mirroredDisplayIds, [301]);
  assert.deepEqual(mixSnap.safeDisplayIds, [302]);
  assert.equal(mixSnap.displays[0].mirrorCount, 2);
  assert.equal(mixSnap.displays[1].mirrorCount, 1);
});

test('display-topology (Windows): full clone, unattributed clone fail-closed, and overlapping bounds fail-closed', async () => {
  const d1 = makeDisplay({ id: 1, label: 'Primary', bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1.5, internal: true });
  const d2 = makeDisplay({ id: 2, label: 'Secondary', bounds: { x: 1920, y: 0, width: 2560, height: 1440 }, scaleFactor: 1, internal: false });

  // 1. Full clone (1 logical display <-> 1 source, even with fractional scaling difference)
  const fullClone = parseWindowsTopologyProbeOutput(
    JSON.stringify({
      mirrored: true,
      topology: 2,
      activePaths: 2,
      duplicateSources: 1,
      sources: [{ x: 0, y: 0, width: 1920, height: 1080, pathCount: 2 }],
    }),
    [d1],
  );
  assert.ok(fullClone);
  assert.equal(fullClone.probeStatus, 'ok');
  assert.deepEqual(fullClone.mirroredDisplayIds, [1]);
  assert.deepEqual(fullClone.safeDisplayIds, []);
  assert.equal(fullClone.displays[0].mirrorCount, 2);

  // 2. Unattributed clone: fewer sources than displays -> fail-closed unknown
  const tooFewSources = parseWindowsTopologyProbeOutput(
    JSON.stringify({
      mirrored: true,
      topology: 2,
      activePaths: 2,
      duplicateSources: 1,
      sources: [{ x: 0, y: 0, width: 1920, height: 1080, pathCount: 2 }],
    }),
    [d1, d2],
  );
  assert.ok(tooFewSources);
  assert.equal(tooFewSources.probeStatus, 'unknown');
  assert.deepEqual(tooFewSources.safeDisplayIds, []);
  assert.deepEqual(tooFewSources.mirroredDisplayIds, [1, 2]);

  // 3. Unattributed clone: mismatched source geometry -> fail-closed unknown
  const mismatchedSources = parseWindowsTopologyProbeOutput(
    JSON.stringify({
      mirrored: true,
      topology: 4,
      activePaths: 3,
      duplicateSources: 1,
      sources: [
        { x: 0, y: 0, width: 1024, height: 768, pathCount: 2 },
        { x: 5000, y: 5000, width: 800, height: 600, pathCount: 1 },
      ],
    }),
    [d1, d2],
  );
  assert.ok(mismatchedSources);
  assert.equal(mismatchedSources.probeStatus, 'unknown');
  assert.deepEqual(mismatchedSources.safeDisplayIds, []);

  // 4. Unattributed clone: topology=2 says cloned, but sources all have pathCount=1 -> fail-closed unknown
  const inconsistentClone = parseWindowsTopologyProbeOutput(
    JSON.stringify({
      mirrored: true,
      topology: 2,
      activePaths: 2,
      duplicateSources: 0,
      sources: [
        { x: 0, y: 0, width: 2880, height: 1620, pathCount: 1 },
        { x: 2880, y: 0, width: 2560, height: 1440, pathCount: 1 },
      ],
    }),
    [d1, d2],
  );
  assert.ok(inconsistentClone);
  assert.equal(inconsistentClone.probeStatus, 'unknown');
  assert.deepEqual(inconsistentClone.safeDisplayIds, []);

  // 5. Overlapping bounds -> fail-closed unknown even if probe claims extended
  const overlap1 = makeDisplay({ id: 1, label: 'A', bounds: { x: 0, y: 0, width: 1920, height: 1080 }, internal: true });
  const overlap2 = makeDisplay({ id: 2, label: 'B', bounds: { x: 0, y: 0, width: 1920, height: 1080 }, internal: false });
  const overlapSnap = parseWindowsTopologyProbeOutput(
    JSON.stringify({
      mirrored: false,
      topology: 4,
      activePaths: 2,
      duplicateSources: 0,
      sources: [
        { x: 0, y: 0, width: 1920, height: 1080, pathCount: 1 },
        { x: 0, y: 0, width: 1920, height: 1080, pathCount: 1 },
      ],
    }),
    [overlap1, overlap2],
  );
  assert.ok(overlapSnap);
  assert.equal(overlapSnap.probeStatus, 'unknown');
  assert.deepEqual(overlapSnap.safeDisplayIds, []);

  // 6. Error / empty / malformed sources -> null in parser, fail-closed unknown in runner
  assert.equal(parseWindowsTopologyProbeOutput('', [d1]), null);
  assert.equal(parseWindowsTopologyProbeOutput(JSON.stringify({ error: 'QueryDisplayConfig failed: 87' }), [d1]), null);
  assert.equal(parseWindowsTopologyProbeOutput(JSON.stringify({ mirrored: false, sources: 'bad' }), [d1]), null);

  let seenBin = '';
  let seenHide: boolean | undefined;
  const winRunner = createPlatformTopologyProbeRunner('win32', (file, _args, opts, cb) => {
    seenBin = file;
    seenHide = opts.windowsHide;
    cb(new Error('powershell error'), '', '');
  });
  const runnerSnap = await winRunner([d1, d2]);
  assert.equal(seenBin, WINDOWS_POWERSHELL_BIN);
  assert.equal(seenHide, true);
  assert.equal(runnerSnap.probeStatus, 'unknown');
  assert.deepEqual(runnerSnap.safeDisplayIds, []);
});

// ── 3. Topology Probe Scheduler ─────────────────────────────────────────────

test('display-topology: createTopologyProbeScheduler chains one fresh follow-up with latest displays and fails closed on throw', async () => {
  const d1 = makeDisplay({ id: 1, label: 'A', bounds: { x: 0, y: 0, width: 1920, height: 1080 }, internal: true });
  const d2 = makeDisplay({ id: 2, label: 'B', bounds: { x: 1920, y: 0, width: 1920, height: 1080 }, internal: false });

  const startedRuns: Array<{ ids: number[]; resolve: (snap: DisplayTopologySnapshot) => void }> = [];
  const scheduler = createTopologyProbeScheduler((displays) => {
    return new Promise<DisplayTopologySnapshot>((resolve) => {
      startedRuns.push({ ids: displays.map((d) => d.id), resolve });
    });
  });

  const p1 = scheduler([d1, d2]);
  assert.equal(startedRuns.length, 1);
  assert.deepEqual(startedRuns[0].ids, [1, 2]);

  // Two callers arrive mid-probe: must coalesce into ONE follow-up using the latest display list [d1]
  const p2 = scheduler([d1, d2]);
  const p3 = scheduler([d1]);
  assert.equal(p2, p3);
  assert.equal(startedRuns.length, 1);

  startedRuns[0].resolve(buildFailClosedTopologySnapshot([d1, d2]));
  const snap1 = await p1;
  assert.equal(snap1.displays.length, 2);

  // Follow-up should now have started with latest [d1]
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(startedRuns.length, 2);
  assert.deepEqual(startedRuns[1].ids, [1]);

  const snap2Expected: DisplayTopologySnapshot = {
    probeStatus: 'ok',
    displays: [
      {
        id: 1,
        label: 'A',
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
        workArea: { x: 0, y: 0, width: 1920, height: 1080 },
        scaleFactor: 1,
        internal: true,
        primary: true,
        isMirrored: false,
        mirrorCount: 1,
      },
    ],
    mirroredDisplayIds: [],
    safeDisplayIds: [1],
    fingerprint: '0123456789abcdef',
  };
  startedRuns[1].resolve(snap2Expected);
  assert.deepEqual(await p2, snap2Expected);

  // Throwing runner fails closed instead of rejecting
  const failingScheduler = createTopologyProbeScheduler(() => {
    throw new Error('unexpected crash');
  });
  const failedSnap = await failingScheduler([d1]);
  assert.equal(failedSnap.probeStatus, 'unknown');
  assert.deepEqual(failedSnap.safeDisplayIds, []);
  assert.deepEqual(failedSnap.mirroredDisplayIds, [1]);
});

// ── 4. buildTopologyFingerprint stability & sensitivity ─────────────────────

test('display-topology: buildTopologyFingerprint is deterministic across reconnect/order and sensitive to topology changes', () => {
  const base = [
    {
      id: 10,
      label: 'Built-in Retina Display',
      bounds: { x: 0, y: 0, width: 1512, height: 982 },
      internal: true,
      isMirrored: true,
      mirrorCount: 2,
    },
    {
      id: 42,
      label: 'DELL U2723QE',
      bounds: { x: 1512, y: 0, width: 2560, height: 1440 },
      internal: false,
      isMirrored: false,
      mirrorCount: 1,
    },
  ];

  const fpBase = buildTopologyFingerprint(base);
  assert.match(fpBase, /^[a-f0-9]{16}$/);

  // Reordered + different transient OS IDs + whitespace/casing differences -> identical fingerprint
  const fpReconnected = buildTopologyFingerprint([
    { ...base[1], id: 999, label: '  dell   u2723qe ' },
    { ...base[0], id: 777, label: 'BUILT-IN RETINA DISPLAY' },
  ]);
  assert.equal(fpReconnected, fpBase);

  // Changing resolution changes fingerprint
  const fpDiffRes = buildTopologyFingerprint([
    base[0],
    { ...base[1], bounds: { x: 1512, y: 0, width: 1920, height: 1080 } },
  ]);
  assert.notEqual(fpDiffRes, fpBase);

  // Changing mirror state changes fingerprint
  const fpUnmirrored = buildTopologyFingerprint([
    { ...base[0], isMirrored: false, mirrorCount: 1 },
    base[1],
  ]);
  assert.notEqual(fpUnmirrored, fpBase);

  // Changing mirrorCount changes fingerprint
  const fpTripleMirror = buildTopologyFingerprint([
    { ...base[0], mirrorCount: 3 },
    base[1],
  ]);
  assert.notEqual(fpTripleMirror, fpBase);

  // Changing internal role changes fingerprint
  const fpInternalFlip = buildTopologyFingerprint([
    { ...base[0], internal: false },
    base[1],
  ]);
  assert.notEqual(fpInternalFlip, fpBase);

  // Removing a display changes fingerprint
  assert.notEqual(buildTopologyFingerprint([base[0]]), fpBase);
});

// ── 5. Screen Identification Overlay HTML & DisplayIdentifier lifecycle ─────

test('display-identify: buildIdentifyOverlayHtml escapes XSS strictly and renders zh/en mirror & role badges', () => {
  assert.equal(escapeHtml(`<img src=x onerror="alert('xss')">&\``), '&lt;img src=x onerror=&quot;alert(&#39;xss&#39;)&quot;&gt;&amp;&#96;');

  const xssDisplay = {
    id: 1,
    label: `Evil <script>alert(1)</script><img src=x onerror="pwn()"> & "Proj"`,
    bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    internal: false,
    primary: true,
    isMirrored: true,
    mirrorCount: 2,
  };

  const zhHtml = buildIdentifyOverlayHtml({
    index: 1,
    display: xssDisplay,
    probeStatus: 'ok',
    roles: ['stage'],
    locale: 'zh-CN',
  });
  assert.doesNotMatch(zhHtml, /<script>/i);
  assert.doesNotMatch(zhHtml, /<img\b/i);
  assert.ok(zhHtml.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(zhHtml.includes('script-src &#39;none&#39;') || zhHtml.includes("script-src 'none'"));
  assert.ok(zhHtml.includes('镜像屏组 ×2 · 观众可见'));
  assert.ok(zhHtml.includes('放映'));
  assert.ok(zhHtml.includes('1920 × 1080'));
  assert.ok(zhHtml.includes('<div class="index-badge">1</div>'));

  const zhSafeHtml = buildIdentifyOverlayHtml({
    index: 2,
    display: {
      id: 2,
      label: 'DELL U2723QE',
      bounds: { x: 1920, y: 0, width: 2560, height: 1440 },
      internal: false,
      primary: false,
      isMirrored: false,
      mirrorCount: 1,
    },
    probeStatus: 'ok',
    roles: ['prompter'],
    locale: 'zh-CN',
  });
  assert.ok(zhSafeHtml.includes('独立扩展 · 安全'));
  assert.ok(zhSafeHtml.includes('提词'));
  assert.ok(zhSafeHtml.includes('<div class="index-badge">2</div>'));

  const enMirroredHtml = buildIdentifyOverlayHtml({
    index: 1,
    display: { ...xssDisplay, label: 'Conference Projector' },
    probeStatus: 'ok',
    roles: ['stage', 'prompter'],
    locale: 'en',
  });
  assert.ok(enMirroredHtml.includes('<html lang="en">'));
  assert.ok(enMirroredHtml.includes('Mirrored ×2 · Audience Visible'));
  assert.ok(enMirroredHtml.includes('Stage'));
  assert.ok(enMirroredHtml.includes('Prompter'));

  const enUnknownHtml = buildIdentifyOverlayHtml({
    index: 3,
    display: { ...xssDisplay, label: '', internal: true },
    probeStatus: 'unknown',
    roles: [],
    locale: 'en',
  });
  assert.ok(enUnknownHtml.includes('Built-in Display'));
  assert.ok(enUnknownHtml.includes('Mirror status unknown'));

  // Respects live uiLocale() when opts.locale is omitted
  try {
    setUiLocale('en');
    const liveEnHtml = buildIdentifyOverlayHtml({
      index: 2,
      display: {
        id: 2,
        label: 'Safe Monitor',
        bounds: { x: 1920, y: 0, width: 2560, height: 1440 },
        internal: false,
        primary: false,
        isMirrored: false,
        mirrorCount: 1,
      },
      probeStatus: 'ok',
    });
    assert.ok(liveEnHtml.includes('Extended · Safe'));
  } finally {
    setUiLocale('zh-CN');
  }
});

test('display-identify: DisplayIdentifier configures hardened click-through windows, resets on re-identify, and cleans up on dismiss/timeout', async () => {
  class FakeIdentifyWindow extends EventEmitter {
    destroyed = false;
    shownInactive = 0;
    contentProtectionCalls: boolean[] = [];
    alwaysOnTopCalls: Array<{ flag: boolean; level?: string }> = [];
    ignoreMouseCalls: boolean[] = [];
    visibleAllWorkspacesCalls: Array<{ visible: boolean; opts?: unknown }> = [];
    loadedUrls: string[] = [];
    windowOpenHandler: (() => { action: string }) | null = null;
    webContents = Object.assign(new EventEmitter(), {
      setWindowOpenHandler: (fn: () => { action: string }) => {
        this.windowOpenHandler = fn;
      },
    });

    constructor(public readonly options: BrowserWindowConstructorOptions) {
      super();
    }

    isDestroyed(): boolean {
      return this.destroyed;
    }
    setContentProtection(enable: boolean): void {
      this.contentProtectionCalls.push(enable);
    }
    setAlwaysOnTop(flag: boolean, level?: string): void {
      this.alwaysOnTopCalls.push({ flag, level });
    }
    setIgnoreMouseEvents(ignore: boolean): void {
      this.ignoreMouseCalls.push(ignore);
    }
    setVisibleOnAllWorkspaces(visible: boolean, opts?: unknown): void {
      this.visibleAllWorkspacesCalls.push({ visible, opts });
    }
    showInactive(): void {
      this.shownInactive += 1;
    }
    show(): void {
      this.shownInactive += 1;
    }
    loadURL(url: string): Promise<void> {
      this.loadedUrls.push(url);
      this.emit('ready-to-show');
      return Promise.resolve();
    }
    destroy(): void {
      if (this.destroyed) return;
      this.destroyed = true;
      this.emit('closed');
    }
    close(): void {
      this.destroy();
    }
  }

  const created: FakeIdentifyWindow[] = [];
  const identifier = new DisplayIdentifier({
    createWindow: (opts) => {
      const win = new FakeIdentifyWindow(opts);
      created.push(win);
      return win as unknown as BrowserWindow;
    },
    platform: 'darwin',
    getLocale: () => 'zh-CN',
  });

  const snapshot: DisplayTopologySnapshot = {
    probeStatus: 'ok',
    displays: [
      {
        id: 1,
        label: 'Built-in Retina',
        bounds: { x: 0, y: 0, width: 1512, height: 982 },
        workArea: { x: 0, y: 38, width: 1512, height: 944 },
        scaleFactor: 2,
        internal: true,
        primary: true,
        isMirrored: true,
        mirrorCount: 2,
      },
      {
        id: 3,
        label: 'DELL U2723QE',
        bounds: { x: 1512, y: 0, width: 2560, height: 1440 },
        workArea: { x: 1512, y: 25, width: 2560, height: 1415 },
        scaleFactor: 2,
        internal: false,
        primary: false,
        isMirrored: false,
        mirrorCount: 1,
      },
    ],
    mirroredDisplayIds: [1],
    safeDisplayIds: [3],
    fingerprint: 'abcdef0123456789',
  };

  identifier.identify(snapshot, { durationMs: 320, stageDisplayId: 1, prompterDisplayId: 3 });
  assert.equal(identifier.activeCount, 2);
  assert.equal(created.length, 2);

  for (const win of created) {
    assert.equal(win.options.frame, false);
    assert.equal(win.options.transparent, true);
    assert.equal(win.options.focusable, false);
    assert.equal(win.options.skipTaskbar, true);
    assert.equal(win.options.fullscreenable, false);
    assert.equal(win.options.webPreferences?.contextIsolation, true);
    assert.equal(win.options.webPreferences?.sandbox, true);
    assert.equal(win.options.webPreferences?.nodeIntegration, false);
    assert.deepEqual(win.contentProtectionCalls, [false]);
    assert.deepEqual(win.alwaysOnTopCalls, [{ flag: true, level: 'screen-saver' }]);
    assert.deepEqual(win.ignoreMouseCalls, [true]);
    assert.equal(win.visibleAllWorkspacesCalls.length, 1);
    assert.equal(win.windowOpenHandler?.().action, 'deny');
    assert.match(win.loadedUrls[0] ?? '', /^data:text\/html;charset=utf-8,/);
    assert.equal(win.shownInactive, 1);
  }

  // Verify centered placement on display 1's workArea (0, 38, 1512, 944)
  assert.equal(created[0].options.width, 340);
  assert.equal(created[0].options.height, 170);
  assert.equal(created[0].options.x, Math.round(0 + (1512 - 340) / 2));
  assert.equal(created[0].options.y, Math.round(38 + (944 - 170) / 2));

  // Verify role labels rendered in data URLs
  const html0 = decodeURIComponent(created[0].loadedUrls[0].replace(/^data:text\/html;charset=utf-8,/, ''));
  const html1 = decodeURIComponent(created[1].loadedUrls[0].replace(/^data:text\/html;charset=utf-8,/, ''));
  assert.ok(html0.includes('放映'));
  assert.ok(html0.includes('镜像屏组 ×2 · 观众可见'));
  assert.ok(html1.includes('提词'));
  assert.ok(html1.includes('独立扩展 · 安全'));

  // Re-identifying while open destroys old windows cleanly and replaces timer
  identifier.identify(snapshot, { durationMs: 320, stageDisplayId: 1, prompterDisplayId: 3 });
  assert.equal(created[0].destroyed, true);
  assert.equal(created[1].destroyed, true);
  assert.equal(created.length, 4);
  assert.equal(identifier.activeCount, 2);

  // Auto-dismiss after durationMs
  await new Promise((r) => setTimeout(r, 380));
  assert.equal(identifier.activeCount, 0);
  assert.equal(created[2].destroyed, true);
  assert.equal(created[3].destroyed, true);

  // Explicit dismiss() cleans up immediately and is idempotent
  identifier.identify(snapshot, { durationMs: 5000 });
  assert.equal(identifier.activeCount, 2);
  identifier.dismiss();
  assert.equal(identifier.activeCount, 0);
  assert.equal(created[4].destroyed, true);
  assert.equal(created[5].destroyed, true);
  identifier.dismiss();
  assert.equal(identifier.activeCount, 0);
});
