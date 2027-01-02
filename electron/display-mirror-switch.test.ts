import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import * as vm from 'node:vm';
import {
  clearTempUnmirrorJournal,
  createDisplayMirrorSwitcher,
  getMacRestoreMirrorCommand,
  getMacUnmirrorCommand,
  getWinRestoreMirrorCommand,
  getWinUnmirrorCommand,
  loadTempUnmirrorJournal,
  MAC_RESTORE_MIRROR_SCRIPT,
  MAC_UNMIRROR_SCRIPT,
  parseMacRestoreOutput,
  parseMacUnmirrorOutput,
  parseWinRestoreOutput,
  parseWinUnmirrorOutput,
  recoverStaleTempUnmirrorOnStartup,
  resolveTempUnmirrorJournalPath,
  resolveWindowsMirrorSwitchDllPath,
  restoreTemporarilyUnmirroredDisplays,
  saveTempUnmirrorJournal,
  TEMP_UNMIRROR_JOURNAL_FILENAME,
  unmirrorDisplaysTemporarily,
  validateTempUnmirrorSession,
  WINDOWS_MIRROR_SWITCH_CSHARP,
  WINDOWS_MIRROR_SWITCH_HASH,
  WINDOWS_RESTORE_MIRROR_SCRIPT,
  WINDOWS_UNMIRROR_SCRIPT,
  type MacMirrorPair,
  type TempUnmirrorSession,
} from './display-mirror-switch';
import {
  getMacTopologyProbeCommand,
  OSASCRIPT_BIN,
  WINDOWS_POWERSHELL_BIN,
  type ExecFileLike,
} from './displays';

const execFileAsync = promisify(execFile);

function withTempDir(fn: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), 'auro-mirror-switch-test-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      rmSync(dir, { recursive: true, force: true });
    });
}

// ── 1. macOS Script Safety & Command Builders ────────────────────────────────

test('display-mirror-switch (macOS): JXA scripts enforce kCGConfigureForSession, cancel on error, and check online displays on restore', () => {
  assert.match(MAC_UNMIRROR_SCRIPT, /ObjC\.import\("CoreGraphics"\)/);
  assert.match(MAC_UNMIRROR_SCRIPT, /CGGetOnlineDisplayList/);
  assert.match(MAC_UNMIRROR_SCRIPT, /CGDisplayMirrorsDisplay/);
  assert.match(MAC_UNMIRROR_SCRIPT, /CGDisplayBounds/);
  assert.match(MAC_UNMIRROR_SCRIPT, /CGDisplayIsBuiltin/);
  assert.match(MAC_UNMIRROR_SCRIPT, /CGMainDisplayID/);
  assert.match(MAC_UNMIRROR_SCRIPT, /CGBeginDisplayConfiguration/);
  assert.match(MAC_UNMIRROR_SCRIPT, /CGConfigureDisplayMirrorOfDisplay/);
  assert.match(MAC_UNMIRROR_SCRIPT, /CGConfigureDisplayOrigin/);
  assert.match(MAC_UNMIRROR_SCRIPT, /CGCancelDisplayConfiguration/);
  assert.match(MAC_UNMIRROR_SCRIPT, /var kCGConfigureForSession = 1;/);
  assert.match(MAC_UNMIRROR_SCRIPT, /CGCompleteDisplayConfiguration\(cfg,\s*kCGConfigureForSession\)/);
  assert.match(MAC_UNMIRROR_SCRIPT, /CGCompleteDisplayConfiguration\(originCfg,\s*kCGConfigureForSession\)/);
  // Primary un-mirror transaction MUST NOT call CGConfigureDisplayOrigin (preserves user's macOS
  // arrangement such as vertical top/bottom); CGConfigureDisplayOrigin must appear ONLY after
  // primary CGCompleteDisplayConfiguration inside the post-completion defensive overlap fallback.
  const primaryCompleteIdx = MAC_UNMIRROR_SCRIPT.indexOf('CGCompleteDisplayConfiguration(cfg, kCGConfigureForSession)');
  const firstOriginIdx = MAC_UNMIRROR_SCRIPT.indexOf('CGConfigureDisplayOrigin(');
  assert.ok(primaryCompleteIdx > 0, 'expected primary CGCompleteDisplayConfiguration');
  assert.ok(firstOriginIdx > primaryCompleteIdx, 'CGConfigureDisplayOrigin must only run post-completion in defensive overlap fallback');
  assert.match(
    MAC_UNMIRROR_SCRIPT,
    /!Boolean\(\$\.CGDisplayIsBuiltin\(pairs\[st1\]\.secondaryId\)\)\s*&&\s*pairs\[st1\]\.secondaryId\s*!==\s*preferredSpeakerDisplayId/,
  );
  // Must NEVER use kCGConfigureForAppOnly (0), which reverts as soon as osascript exits!
  assert.doesNotMatch(MAC_UNMIRROR_SCRIPT, /CGCompleteDisplayConfiguration\([^)]*,\s*0\s*\)/);
  assert.doesNotMatch(MAC_UNMIRROR_SCRIPT, /kCGConfigureForAppOnly/);
  assert.doesNotMatch(MAC_UNMIRROR_SCRIPT, /kCGConfigurePermanently/);

  assert.match(MAC_RESTORE_MIRROR_SCRIPT, /ObjC\.import\("CoreGraphics"\)/);
  assert.match(MAC_RESTORE_MIRROR_SCRIPT, /CGGetOnlineDisplayList/);
  assert.match(MAC_RESTORE_MIRROR_SCRIPT, /external-unplugged/);
  assert.match(MAC_RESTORE_MIRROR_SCRIPT, /CGBeginDisplayConfiguration/);
  assert.match(MAC_RESTORE_MIRROR_SCRIPT, /CGConfigureDisplayMirrorOfDisplay/);
  assert.match(MAC_RESTORE_MIRROR_SCRIPT, /CGCancelDisplayConfiguration/);
  assert.match(MAC_RESTORE_MIRROR_SCRIPT, /var kCGConfigureForSession = 1;/);
  assert.match(MAC_RESTORE_MIRROR_SCRIPT, /CGCompleteDisplayConfiguration\(cfg,\s*kCGConfigureForSession\)/);
  assert.doesNotMatch(MAC_RESTORE_MIRROR_SCRIPT, /CGCompleteDisplayConfiguration\([^)]*,\s*0\s*\)/);

  const unmirrorCmd = getMacUnmirrorCommand();
  assert.equal(unmirrorCmd.bin, OSASCRIPT_BIN);
  assert.deepEqual(unmirrorCmd.args.slice(0, 3), ['-l', 'JavaScript', '-e']);
  assert.equal(unmirrorCmd.args[3], MAC_UNMIRROR_SCRIPT);

  const pairs: MacMirrorPair[] = [{ secondaryId: 3, primaryId: 1 }];
  const restoreCmd = getMacRestoreMirrorCommand(pairs);
  assert.equal(restoreCmd.bin, OSASCRIPT_BIN);
  assert.deepEqual(restoreCmd.args.slice(0, 3), ['-l', 'JavaScript', '-e']);
  assert.equal(restoreCmd.args[3], MAC_RESTORE_MIRROR_SCRIPT);
  assert.equal(restoreCmd.args[4], '--');
  assert.equal(restoreCmd.args[5], JSON.stringify(pairs));
});

interface MockCGRect {
  origin: { x: number; y: number };
  size: { width: number; height: number };
}

interface MockMacDisplaySpec {
  id: number;
  builtin: boolean;
  mirrorsDisplay: number;
  boundsWhileMirrored: MockCGRect;
  boundsAfterUnmirror: MockCGRect;
}

function runMacUnmirrorScriptInMockCG(opts: {
  displays: MockMacDisplaySpec[];
  mainDisplayId?: number;
  argv?: string[];
  originErr?: number;
}) {
  const mirrorMap = new Map<number, number>();
  const boundsMap = new Map<number, MockCGRect>();
  const afterUnmirrorMap = new Map<number, MockCGRect>();
  const builtinMap = new Map<number, boolean>();
  for (const d of opts.displays) {
    mirrorMap.set(d.id, d.mirrorsDisplay);
    boundsMap.set(d.id, {
      origin: { ...d.boundsWhileMirrored.origin },
      size: { ...d.boundsWhileMirrored.size },
    });
    afterUnmirrorMap.set(d.id, {
      origin: { ...d.boundsAfterUnmirror.origin },
      size: { ...d.boundsAfterUnmirror.size },
    });
    builtinMap.set(d.id, d.builtin);
  }

  let nextCfgId = 1;
  const pendingMirror = new Map<number, Array<{ displayId: number; masterId: number }>>();
  const pendingOrigin = new Map<number, Array<{ displayId: number; x: number; y: number }>>();

  const events: Array<
    | { op: 'begin'; cfg: number }
    | { op: 'mirror'; cfg: number; displayId: number; masterId: number }
    | { op: 'origin'; cfg: number; displayId: number; x: number; y: number }
    | { op: 'complete'; cfg: number; option: number }
    | { op: 'cancel'; cfg: number }
  > = [];

  const $ = {
    NSMutableData: {
      dataWithLength: (len: number) => {
        const buf = Buffer.alloc(len);
        return {
          mutableBytes: buf,
          base64EncodedStringWithOptions: () => buf.toString('base64'),
        };
      },
    },
    CGGetOnlineDisplayList: (maxDisplays: number, displaysBuf: Buffer | null, countBuf: Buffer) => {
      if (maxDisplays === 0 || !displaysBuf) {
        countBuf.writeUInt32LE(opts.displays.length >>> 0, 0);
        return 0;
      }
      const n = Math.min(maxDisplays, opts.displays.length);
      for (let i = 0; i < n; i += 1) {
        displaysBuf.writeUInt32LE(opts.displays[i].id >>> 0, i * 4);
      }
      countBuf.writeUInt32LE(n >>> 0, 0);
      return 0;
    },
    CGDisplayMirrorsDisplay: (id: number) => mirrorMap.get(id) ?? 0,
    CGDisplayBounds: (id: number) => {
      const b = boundsMap.get(id);
      return b ? { origin: { ...b.origin }, size: { ...b.size } } : null;
    },
    CGDisplayIsBuiltin: (id: number) => Boolean(builtinMap.get(id)),
    CGMainDisplayID: () => opts.mainDisplayId ?? opts.displays[0]?.id ?? 0,
    CGBeginDisplayConfiguration: (cfgRef: unknown[]) => {
      const id = nextCfgId++;
      cfgRef[0] = id;
      pendingMirror.set(id, []);
      pendingOrigin.set(id, []);
      events.push({ op: 'begin', cfg: id });
      return 0;
    },
    CGConfigureDisplayMirrorOfDisplay: (cfg: number, displayId: number, masterId: number) => {
      events.push({ op: 'mirror', cfg, displayId, masterId });
      pendingMirror.get(cfg)?.push({ displayId, masterId });
      return 0;
    },
    CGConfigureDisplayOrigin: (cfg: number, displayId: number, x: number, y: number) => {
      events.push({ op: 'origin', cfg, displayId, x, y });
      if (opts.originErr && opts.originErr !== 0) {
        return opts.originErr;
      }
      pendingOrigin.get(cfg)?.push({ displayId, x, y });
      return 0;
    },
    CGCompleteDisplayConfiguration: (cfg: number, option: number) => {
      events.push({ op: 'complete', cfg, option });
      const mirrors = pendingMirror.get(cfg) ?? [];
      for (const m of mirrors) {
        mirrorMap.set(m.displayId, m.masterId);
        if (m.masterId === 0) {
          const restored = afterUnmirrorMap.get(m.displayId);
          if (restored) {
            boundsMap.set(m.displayId, {
              origin: { ...restored.origin },
              size: { ...restored.size },
            });
          }
        }
      }
      const origins = pendingOrigin.get(cfg) ?? [];
      for (const o of origins) {
        const prev = boundsMap.get(o.displayId);
        if (prev) {
          boundsMap.set(o.displayId, {
            origin: { x: o.x, y: o.y },
            size: { ...prev.size },
          });
        }
      }
      pendingMirror.delete(cfg);
      pendingOrigin.delete(cfg);
      return 0;
    },
    CGCancelDisplayConfiguration: (cfg: number) => {
      events.push({ op: 'cancel', cfg });
      pendingMirror.delete(cfg);
      pendingOrigin.delete(cfg);
      return 0;
    },
  };

  const sandbox = {
    $,
    ObjC: {
      import: () => {},
      bindFunction: () => {},
      unwrap: (x: unknown) => x,
    },
    Ref: () => [] as unknown[],
    __argv: opts.argv ?? [],
  };

  const rawOut = vm.runInNewContext(`${MAC_UNMIRROR_SCRIPT}\nrun(__argv);`, sandbox) as string;
  return { rawOut, parsed: JSON.parse(rawOut) as Record<string, unknown>, events, finalBounds: boundsMap };
}

test('display-mirror-switch (macOS arrangement preservation): primary un-mirror never forces CGConfigureDisplayOrigin; defensive exact-overlap fallback triggers only on identical bounds', () => {
  // 1. Vertical top/bottom desk layout (external monitor above MacBook):
  //    WindowServer restores saved extended bounds -> ZERO CGConfigureDisplayOrigin calls!
  const verticalTopBottom = runMacUnmirrorScriptInMockCG({
    displays: [
      {
        id: 1,
        builtin: true,
        mirrorsDisplay: 0,
        boundsWhileMirrored: { origin: { x: 0, y: 0 }, size: { width: 1512, height: 982 } },
        boundsAfterUnmirror: { origin: { x: 0, y: 0 }, size: { width: 1512, height: 982 } },
      },
      {
        id: 2,
        builtin: false,
        mirrorsDisplay: 1,
        boundsWhileMirrored: { origin: { x: 0, y: 0 }, size: { width: 1512, height: 982 } },
        boundsAfterUnmirror: { origin: { x: -204, y: -1080 }, size: { width: 1920, height: 1080 } },
      },
    ],
  });
  assert.deepEqual(verticalTopBottom.parsed, {
    ok: true,
    pairs: [{ secondaryId: 2, primaryId: 1 }],
    preferredSpeakerDisplayId: 1,
    preferredStageDisplayId: 2,
  });
  assert.deepEqual(verticalTopBottom.events, [
    { op: 'begin', cfg: 1 },
    { op: 'mirror', cfg: 1, displayId: 2, masterId: 0 },
    { op: 'complete', cfg: 1, option: 1 },
  ]);
  assert.deepEqual(verticalTopBottom.finalBounds.get(2), {
    origin: { x: -204, y: -1080 },
    size: { width: 1920, height: 1080 },
  });

  // 2. Same-resolution vertical top/bottom layout (same width/height, different y):
  //    ZERO CGConfigureDisplayOrigin calls!
  const sameResVertical = runMacUnmirrorScriptInMockCG({
    displays: [
      {
        id: 1,
        builtin: true,
        mirrorsDisplay: 0,
        boundsWhileMirrored: { origin: { x: 0, y: 0 }, size: { width: 1920, height: 1080 } },
        boundsAfterUnmirror: { origin: { x: 0, y: 0 }, size: { width: 1920, height: 1080 } },
      },
      {
        id: 2,
        builtin: false,
        mirrorsDisplay: 1,
        boundsWhileMirrored: { origin: { x: 0, y: 0 }, size: { width: 1920, height: 1080 } },
        boundsAfterUnmirror: { origin: { x: 0, y: -1080 }, size: { width: 1920, height: 1080 } },
      },
    ],
  });
  assert.equal(sameResVertical.events.filter((e) => e.op === 'origin').length, 0);
  assert.equal(sameResVertical.parsed.ok, true);

  // 3. Left-of-primary with vertical offset: ZERO CGConfigureDisplayOrigin calls!
  const leftOffset = runMacUnmirrorScriptInMockCG({
    displays: [
      {
        id: 1,
        builtin: true,
        mirrorsDisplay: 0,
        boundsWhileMirrored: { origin: { x: 0, y: 0 }, size: { width: 1512, height: 982 } },
        boundsAfterUnmirror: { origin: { x: 0, y: 0 }, size: { width: 1512, height: 982 } },
      },
      {
        id: 2,
        builtin: false,
        mirrorsDisplay: 1,
        boundsWhileMirrored: { origin: { x: 0, y: 0 }, size: { width: 1512, height: 982 } },
        boundsAfterUnmirror: { origin: { x: -1920, y: -98 }, size: { width: 1920, height: 1080 } },
      },
    ],
  });
  assert.equal(leftOffset.events.filter((e) => e.op === 'origin').length, 0);
  assert.equal(leftOffset.parsed.ok, true);

  // 4. Degenerate exact-overlap safety net:
  //    Primary transaction STILL calls only CGConfigureDisplayMirrorOfDisplay (cfg 1);
  //    after completion, secondary still has exact identical bounds (x, y, w, h) as primary, so
  //    secondary transaction (cfg 2) places it non-overlapping to the right of existing display 3.
  const exactOverlap = runMacUnmirrorScriptInMockCG({
    displays: [
      {
        id: 1,
        builtin: true,
        mirrorsDisplay: 0,
        boundsWhileMirrored: { origin: { x: 0, y: 0 }, size: { width: 1920, height: 1080 } },
        boundsAfterUnmirror: { origin: { x: 0, y: 0 }, size: { width: 1920, height: 1080 } },
      },
      {
        id: 2,
        builtin: false,
        mirrorsDisplay: 1,
        boundsWhileMirrored: { origin: { x: 0, y: 0 }, size: { width: 1920, height: 1080 } },
        boundsAfterUnmirror: { origin: { x: 0, y: 0 }, size: { width: 1920, height: 1080 } },
      },
      {
        id: 3,
        builtin: false,
        mirrorsDisplay: 0,
        boundsWhileMirrored: { origin: { x: 1920, y: 0 }, size: { width: 1280, height: 720 } },
        boundsAfterUnmirror: { origin: { x: 1920, y: 0 }, size: { width: 1280, height: 720 } },
      },
    ],
  });
  assert.equal(exactOverlap.parsed.ok, true);
  assert.deepEqual(exactOverlap.events, [
    { op: 'begin', cfg: 1 },
    { op: 'mirror', cfg: 1, displayId: 2, masterId: 0 },
    { op: 'complete', cfg: 1, option: 1 },
    { op: 'begin', cfg: 2 },
    { op: 'origin', cfg: 2, displayId: 2, x: 3200, y: 0 },
    { op: 'complete', cfg: 2, option: 1 },
  ]);
  assert.deepEqual(exactOverlap.finalBounds.get(2), {
    origin: { x: 3200, y: 0 },
    size: { width: 1920, height: 1080 },
  });

  // 5. --dry-run must NEVER trigger post-completion overlap fallback even when bounds match
  const dryRunOverlap = runMacUnmirrorScriptInMockCG({
    argv: ['--dry-run'],
    displays: [
      {
        id: 1,
        builtin: true,
        mirrorsDisplay: 0,
        boundsWhileMirrored: { origin: { x: 0, y: 0 }, size: { width: 1920, height: 1080 } },
        boundsAfterUnmirror: { origin: { x: 0, y: 0 }, size: { width: 1920, height: 1080 } },
      },
      {
        id: 2,
        builtin: false,
        mirrorsDisplay: 1,
        boundsWhileMirrored: { origin: { x: 0, y: 0 }, size: { width: 1920, height: 1080 } },
        boundsAfterUnmirror: { origin: { x: 0, y: 0 }, size: { width: 1920, height: 1080 } },
      },
    ],
  });
  assert.equal(dryRunOverlap.parsed.ok, true);
  assert.equal(dryRunOverlap.parsed.dryRun, true);
  assert.deepEqual(dryRunOverlap.events, [
    { op: 'begin', cfg: 1 },
    { op: 'mirror', cfg: 1, displayId: 2, masterId: 0 },
    { op: 'cancel', cfg: 1 },
  ]);

  // 6. If defensive secondary CGConfigureDisplayOrigin fails, it cancels cfg 2 cleanly and still
  //    returns ok: true (primary un-mirror already succeeded so session journal/restore stay intact)
  const fallbackErr = runMacUnmirrorScriptInMockCG({
    originErr: 1004,
    displays: [
      {
        id: 1,
        builtin: true,
        mirrorsDisplay: 0,
        boundsWhileMirrored: { origin: { x: 0, y: 0 }, size: { width: 1920, height: 1080 } },
        boundsAfterUnmirror: { origin: { x: 0, y: 0 }, size: { width: 1920, height: 1080 } },
      },
      {
        id: 2,
        builtin: false,
        mirrorsDisplay: 1,
        boundsWhileMirrored: { origin: { x: 0, y: 0 }, size: { width: 1920, height: 1080 } },
        boundsAfterUnmirror: { origin: { x: 0, y: 0 }, size: { width: 1920, height: 1080 } },
      },
    ],
  });
  assert.equal(fallbackErr.parsed.ok, true);
  assert.deepEqual(fallbackErr.events, [
    { op: 'begin', cfg: 1 },
    { op: 'mirror', cfg: 1, displayId: 2, masterId: 0 },
    { op: 'complete', cfg: 1, option: 1 },
    { op: 'begin', cfg: 2 },
    { op: 'origin', cfg: 2, displayId: 2, x: 1920, y: 0 },
    { op: 'cancel', cfg: 2 },
  ]);
});

// ── 2. macOS Pure Output Parsers ─────────────────────────────────────────────

test('display-mirror-switch (macOS): parseMacUnmirrorOutput handles success, not-mirrored, apply-failed, prelude lines, and malformed output', () => {
  const okSingle = parseMacUnmirrorOutput(
    JSON.stringify({
      ok: true,
      pairs: [{ secondaryId: 3, primaryId: 1 }],
      preferredSpeakerDisplayId: 1,
      preferredStageDisplayId: 3,
    }),
  );
  assert.deepEqual(okSingle, {
    ok: true,
    pairs: [{ secondaryId: 3, primaryId: 1 }],
    preferredSpeakerDisplayId: 1,
    preferredStageDisplayId: 3,
  });

  // With diagnostic warning line before JSON + multi-pair
  const okMultiWithPrelude = parseMacUnmirrorOutput(
    `2027-01-01 osascript warning: harmless log\n${JSON.stringify({
      ok: true,
      pairs: [
        { secondaryId: 3, primaryId: 1 },
        { secondaryId: 5, primaryId: 1 },
      ],
      preferredSpeakerDisplayId: 1,
      preferredStageDisplayId: 3,
    })}\n`,
  );
  assert.equal(okMultiWithPrelude.ok, true);
  assert.deepEqual(okMultiWithPrelude.pairs, [
    { secondaryId: 3, primaryId: 1 },
    { secondaryId: 5, primaryId: 1 },
  ]);

  assert.deepEqual(
    parseMacUnmirrorOutput(JSON.stringify({ ok: false, reason: 'not-mirrored' })),
    { ok: false, reason: 'not-mirrored' },
  );

  assert.deepEqual(
    parseMacUnmirrorOutput(
      JSON.stringify({ ok: false, reason: 'apply-failed', error: 'CGCompleteDisplayConfiguration failed: 1000' }),
    ),
    { ok: false, reason: 'apply-failed', error: 'CGCompleteDisplayConfiguration failed: 1000' },
  );

  assert.deepEqual(
    parseMacUnmirrorOutput(
      JSON.stringify({ ok: false, reason: 'probe-failed', error: 'CGGetOnlineDisplayList failed: 1001' }),
    ),
    { ok: false, reason: 'probe-failed', error: 'CGGetOnlineDisplayList failed: 1001' },
  );

  // Corrupt / empty / invalid pairs / dry-run outputs must fail safely as probe-failed
  for (const bad of [
    '',
    '   \n',
    'not-json',
    '[]',
    JSON.stringify({ ok: true, pairs: [] }),
    JSON.stringify({ ok: true, pairs: [{ secondaryId: 1, primaryId: 1 }] }),
    JSON.stringify({ ok: true, pairs: [{ secondaryId: -2, primaryId: 1 }] }),
    JSON.stringify({
      ok: true,
      pairs: [
        { secondaryId: 3, primaryId: 1 },
        { secondaryId: 3, primaryId: 2 },
      ],
    }),
    JSON.stringify({ ok: true, dryRun: true, pairs: [{ secondaryId: 3, primaryId: 1 }] }),
  ]) {
    const res = parseMacUnmirrorOutput(bad);
    assert.equal(res.ok, false, `expected failure for: ${bad}`);
    assert.equal(res.reason, 'probe-failed', `expected probe-failed for: ${bad}`);
  }
});

test('display-mirror-switch (macOS): parseMacRestoreOutput handles restored, external-unplugged, apply-failed, and malformed output', () => {
  assert.deepEqual(parseMacRestoreOutput(JSON.stringify({ ok: true, restored: true })), {
    ok: true,
    restored: true,
  });

  assert.deepEqual(
    parseMacRestoreOutput(
      `noise line\n${JSON.stringify({ ok: true, restored: false, reason: 'external-unplugged' })}`,
    ),
    {
      ok: true,
      restored: false,
      reason: 'external-unplugged',
    },
  );

  assert.deepEqual(
    parseMacRestoreOutput(
      JSON.stringify({ ok: false, restored: false, reason: 'apply-failed', error: 'CGError 1004' }),
    ),
    {
      ok: false,
      restored: false,
      reason: 'apply-failed',
      error: 'CGError 1004',
    },
  );

  for (const bad of [
    '',
    'corrupt',
    JSON.stringify({ ok: true, restored: false }),
    JSON.stringify({ ok: true, restored: false, dryRun: true, activePairs: [{ secondaryId: 3, primaryId: 1 }] }),
  ]) {
    const res = parseMacRestoreOutput(bad);
    assert.equal(res.ok, false);
    assert.equal(res.restored, false);
    assert.equal(res.reason, 'apply-failed');
  }
});

// ── 3. Windows SetDisplayConfig C# Sanity, DLL Cache & Parsers ───────────────

test('display-mirror-switch (Windows): C# source has exact Win32 constants, C# 5.0 compatibility, unplugged guard, and cached DLL wrapper', () => {
  // Exact Win32 constants
  assert.match(WINDOWS_MIRROR_SWITCH_CSHARP, /QDC_ONLY_ACTIVE_PATHS\s*=\s*0x00000002/);
  assert.match(WINDOWS_MIRROR_SWITCH_CSHARP, /QDC_DATABASE_CURRENT\s*=\s*0x00000004/);
  assert.match(WINDOWS_MIRROR_SWITCH_CSHARP, /DISPLAYCONFIG_PATH_ACTIVE\s*=\s*0x00000001/);
  assert.match(WINDOWS_MIRROR_SWITCH_CSHARP, /DISPLAYCONFIG_TOPOLOGY_CLONE\s*=\s*0x00000002/);
  assert.match(WINDOWS_MIRROR_SWITCH_CSHARP, /SDC_APPLY\s*=\s*0x00000080/);
  assert.match(WINDOWS_MIRROR_SWITCH_CSHARP, /SDC_TOPOLOGY_CLONE\s*=\s*0x00000002/);
  assert.match(WINDOWS_MIRROR_SWITCH_CSHARP, /SDC_TOPOLOGY_EXTEND\s*=\s*0x00000004/);

  // SetDisplayConfig calls and unplugged / not-mirrored guards
  assert.match(WINDOWS_MIRROR_SWITCH_CSHARP, /SetDisplayConfig\(0,\s*IntPtr\.Zero,\s*0,\s*IntPtr\.Zero,\s*SDC_APPLY\s*\|\s*SDC_TOPOLOGY_EXTEND\)/);
  assert.match(WINDOWS_MIRROR_SWITCH_CSHARP, /SetDisplayConfig\(0,\s*IntPtr\.Zero,\s*0,\s*IntPtr\.Zero,\s*SDC_APPLY\s*\|\s*SDC_TOPOLOGY_CLONE\)/);
  assert.match(WINDOWS_MIRROR_SWITCH_CSHARP, /if\s*\(!mirrored\s*\|\|\s*activePaths\s*<\s*2\)/);
  assert.match(WINDOWS_MIRROR_SWITCH_CSHARP, /if\s*\(activePaths\s*<\s*2\)/);
  assert.match(WINDOWS_MIRROR_SWITCH_CSHARP, /external-unplugged/);
  assert.match(WINDOWS_MIRROR_SWITCH_CSHARP, /CultureInfo\.InvariantCulture/);

  // Strict C# 5.0 syntax compatibility (Windows PowerShell 5.1 Add-Type / csc.exe)
  assert.doesNotMatch(WINDOWS_MIRROR_SWITCH_CSHARP, /\$"/);
  assert.doesNotMatch(WINDOWS_MIRROR_SWITCH_CSHARP, /\bout\s+var\b/);
  assert.doesNotMatch(WINDOWS_MIRROR_SWITCH_CSHARP, /\?\./);
  assert.doesNotMatch(WINDOWS_MIRROR_SWITCH_CSHARP, /\bnameof\s*\(/);
  assert.doesNotMatch(WINDOWS_MIRROR_SWITCH_CSHARP, /=>/);

  // PowerShell cached DLL atomic swap + fallback wrapper
  assert.match(WINDOWS_MIRROR_SWITCH_HASH, /^[a-f0-9]{12}$/);
  assert.match(WINDOWS_UNMIRROR_SCRIPT, /\$env:AURO_DISPLAY_SWITCH_DLL/);
  assert.match(WINDOWS_UNMIRROR_SCRIPT, /-LiteralPath/);
  assert.match(WINDOWS_UNMIRROR_SCRIPT, /\[System\.IO\.File\]::Move\(\$tmp,\s*\$dllPath\)/);
  assert.match(WINDOWS_UNMIRROR_SCRIPT, /\[AuroDisplaySwitch\]::SwitchToExtendJson\(\)/);
  assert.match(WINDOWS_RESTORE_MIRROR_SCRIPT, /\[AuroDisplaySwitch\]::RestoreCloneJson\(\)/);

  // DLL cache path resolution (Windows + POSIX + invalid control char rejection)
  const winDll = resolveWindowsMirrorSwitchDllPath('C:\\Users\\Alice\\AppData\\Roaming\\Auro\\cache\\display-probe');
  assert.equal(
    winDll,
    `C:\\Users\\Alice\\AppData\\Roaming\\Auro\\cache\\display-probe\\auro-display-switch-${WINDOWS_MIRROR_SWITCH_HASH}.dll`,
  );
  const posixDll = resolveWindowsMirrorSwitchDllPath('/tmp/auro-cache');
  assert.equal(posixDll, `/tmp/auro-cache/auro-display-switch-${WINDOWS_MIRROR_SWITCH_HASH}.dll`);
  assert.equal(resolveWindowsMirrorSwitchDllPath('C:\\bad\npath'), null);
  assert.equal(resolveWindowsMirrorSwitchDllPath('C:\\bad\0path'), null);

  // Command builders
  const winUnmirrorCmd = getWinUnmirrorCommand('C:\\AuroCache');
  assert.equal(winUnmirrorCmd.bin, WINDOWS_POWERSHELL_BIN);
  assert.equal(winUnmirrorCmd.windowsHide, true);
  assert.deepEqual(winUnmirrorCmd.args.slice(0, 5), [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-Command',
  ]);
  assert.equal(winUnmirrorCmd.args[5], WINDOWS_UNMIRROR_SCRIPT);
  assert.equal(
    winUnmirrorCmd.env?.AURO_DISPLAY_SWITCH_DLL,
    `C:\\AuroCache\\auro-display-switch-${WINDOWS_MIRROR_SWITCH_HASH}.dll`,
  );

  const winRestoreCmd = getWinRestoreMirrorCommand('C:\\AuroCache');
  assert.equal(winRestoreCmd.bin, WINDOWS_POWERSHELL_BIN);
  assert.equal(winRestoreCmd.windowsHide, true);
  assert.equal(winRestoreCmd.args[5], WINDOWS_RESTORE_MIRROR_SCRIPT);
  assert.equal(
    winRestoreCmd.env?.AURO_DISPLAY_SWITCH_DLL,
    `C:\\AuroCache\\auro-display-switch-${WINDOWS_MIRROR_SWITCH_HASH}.dll`,
  );
});

test('display-mirror-switch (Windows): parseWinUnmirrorOutput and parseWinRestoreOutput handle all valid and error states', () => {
  assert.deepEqual(parseWinUnmirrorOutput(JSON.stringify({ ok: true, activePaths: 2 })), {
    ok: true,
    activePaths: 2,
  });
  assert.deepEqual(
    parseWinUnmirrorOutput(`PS warning\r\n${JSON.stringify({ ok: false, reason: 'not-mirrored', activePaths: 1 })}\r\n`),
    { ok: false, reason: 'not-mirrored' },
  );
  assert.deepEqual(
    parseWinUnmirrorOutput(
      JSON.stringify({ ok: false, reason: 'apply-failed', error: 'SetDisplayConfig(EXTEND) failed: 87' }),
    ),
    { ok: false, reason: 'apply-failed', error: 'SetDisplayConfig(EXTEND) failed: 87' },
  );
  assert.deepEqual(
    parseWinUnmirrorOutput(
      JSON.stringify({ ok: false, reason: 'probe-failed', error: 'QueryDisplayConfig failed: 5' }),
    ),
    { ok: false, reason: 'probe-failed', error: 'QueryDisplayConfig failed: 5' },
  );
  assert.equal(parseWinUnmirrorOutput('').reason, 'probe-failed');
  assert.equal(parseWinUnmirrorOutput('not-json').reason, 'probe-failed');

  assert.deepEqual(parseWinRestoreOutput(JSON.stringify({ ok: true, restored: true, activePaths: 2 })), {
    ok: true,
    restored: true,
  });
  assert.deepEqual(
    parseWinRestoreOutput(
      JSON.stringify({ ok: true, restored: false, reason: 'external-unplugged', activePaths: 1 }),
    ),
    { ok: true, restored: false, reason: 'external-unplugged' },
  );
  assert.deepEqual(
    parseWinRestoreOutput(
      JSON.stringify({ ok: false, restored: false, reason: 'apply-failed', error: 'SetDisplayConfig(CLONE) failed: 31' }),
    ),
    { ok: false, restored: false, reason: 'apply-failed', error: 'SetDisplayConfig(CLONE) failed: 31' },
  );
  assert.equal(parseWinRestoreOutput('').reason, 'apply-failed');
  assert.equal(parseWinRestoreOutput('{"unexpected":1}').reason, 'apply-failed');
});

// ── 4. Atomic Crash-Recovery Journal ─────────────────────────────────────────

test('display-mirror-switch (journal): atomic save, strict validation, corrupt resilience, and clear', async () => {
  assert.equal(TEMP_UNMIRROR_JOURNAL_FILENAME, 'temp-unmirror-state.json');
  assert.equal(resolveTempUnmirrorJournalPath('/tmp/test-journal.json'), '/tmp/test-journal.json');
  assert.equal(resolveTempUnmirrorJournalPath('   '), null);
  assert.equal(resolveTempUnmirrorJournalPath('/tmp/bad\nname.json'), null);

  await withTempDir((dir) => {
    const journalPath = path.join(dir, 'nested', TEMP_UNMIRROR_JOURNAL_FILENAME);

    // Missing file -> null
    assert.equal(loadTempUnmirrorJournal(journalPath), null);

    // Save macOS session atomically (creating nested parent dirs) & verify no leftover .tmp files
    const macSession: TempUnmirrorSession = {
      version: 1,
      platform: 'darwin',
      createdAt: 1_770_000_000_000,
      macPairs: [{ secondaryId: 3, primaryId: 1 }],
      preferredStageDisplayId: 3,
      preferredSpeakerDisplayId: 1,
    };
    saveTempUnmirrorJournal(macSession, journalPath);
    assert.equal(existsSync(journalPath), true);
    const filesAfterMac = readdirSync(path.dirname(journalPath));
    assert.deepEqual(filesAfterMac, [TEMP_UNMIRROR_JOURNAL_FILENAME]);
    assert.deepEqual(loadTempUnmirrorJournal(journalPath), macSession);

    // Overwrite atomically with Windows session
    const winSession: TempUnmirrorSession = {
      version: 1,
      platform: 'win32',
      createdAt: 1_770_000_005_000,
      winPreviousTopology: 'clone',
    };
    saveTempUnmirrorJournal(winSession, journalPath);
    assert.deepEqual(loadTempUnmirrorJournal(journalPath), winSession);
    assert.deepEqual(readdirSync(path.dirname(journalPath)), [TEMP_UNMIRROR_JOURNAL_FILENAME]);

    // Corrupt JSON / wrong schema / empty file -> load returns null safely
    for (const rawContent of [
      '',
      '{not valid json',
      '[]',
      JSON.stringify({ version: 2, platform: 'win32', createdAt: 1, winPreviousTopology: 'clone' }),
      JSON.stringify({ version: 1, platform: 'linux', createdAt: 1 }),
      JSON.stringify({ version: 1, platform: 'darwin', createdAt: 1, macPairs: [] }),
      JSON.stringify({ version: 1, platform: 'darwin', createdAt: 1, macPairs: [{ secondaryId: 1, primaryId: 1 }] }),
      JSON.stringify({ version: 1, platform: 'win32', createdAt: 1, winPreviousTopology: 'extend' }),
      JSON.stringify({ version: 1, platform: 'win32', createdAt: 0, winPreviousTopology: 'clone' }),
      JSON.stringify({
        version: 1,
        platform: 'darwin',
        createdAt: 1,
        macPairs: [{ secondaryId: 3, primaryId: 1 }],
        preferredStageDisplayId: 'not-a-number',
      }),
    ]) {
      writeFileSync(journalPath, rawContent, 'utf8');
      assert.equal(loadTempUnmirrorJournal(journalPath), null, `expected null for corrupt journal: ${rawContent}`);
    }

    // Oversized file -> rejected safely
    writeFileSync(journalPath, 'x'.repeat(70 * 1024), 'utf8');
    assert.equal(loadTempUnmirrorJournal(journalPath), null);

    // Invalid payload passed to saveTempUnmirrorJournal throws and does not create tmp files
    assert.throws(() => {
      saveTempUnmirrorJournal(
        { version: 1, platform: 'darwin', createdAt: 100, macPairs: [] },
        journalPath,
      );
    });

    // Clear removes file and is idempotent
    clearTempUnmirrorJournal(journalPath);
    assert.equal(existsSync(journalPath), false);
    clearTempUnmirrorJournal(journalPath);
    assert.equal(existsSync(journalPath), false);
  });

  // Direct validateTempUnmirrorSession checks (strips unknown keys)
  const validated = validateTempUnmirrorSession({
    version: 1,
    platform: 'darwin',
    createdAt: 12345,
    macPairs: [{ secondaryId: 4, primaryId: 1 }],
    preferredSpeakerDisplayId: 1,
    preferredStageDisplayId: null,
    unexpectedExtra: 'drop-me',
  });
  assert.deepEqual(validated, {
    version: 1,
    platform: 'darwin',
    createdAt: 12345,
    macPairs: [{ secondaryId: 4, primaryId: 1 }],
    preferredSpeakerDisplayId: 1,
    preferredStageDisplayId: null,
  });
});

// ── 5. Full createDisplayMirrorSwitcher Lifecycle ────────────────────────────

test('display-mirror-switch (lifecycle macOS): unmirror writes journal -> restore passes exact pairs & clears journal -> startup crash recovery', async () => {
  await withTempDir(async (dir) => {
    const journalPath = path.join(dir, TEMP_UNMIRROR_JOURNAL_FILENAME);
    const calls: Array<{ file: string; args: readonly string[] }> = [];
    let restoreReply = JSON.stringify({ ok: true, restored: true });

    const fakeExec: ExecFileLike = (file, args, _opts, cb) => {
      calls.push({ file, args: [...args] });
      if (args[3] === MAC_UNMIRROR_SCRIPT) {
        cb(
          null,
          JSON.stringify({
            ok: true,
            pairs: [{ secondaryId: 7, primaryId: 1 }],
            preferredSpeakerDisplayId: 1,
            preferredStageDisplayId: 7,
          }),
          '',
        );
        return;
      }
      if (args[3] === MAC_RESTORE_MIRROR_SCRIPT) {
        cb(null, restoreReply, '');
        return;
      }
      cb(new Error('unexpected script'), '', '');
    };

    const switcher = createDisplayMirrorSwitcher({
      platform: 'darwin',
      execFileImpl: fakeExec,
      journalPath,
      now: () => 1_770_000_123_456,
    });

    // 1. Un-mirror writes journal atomically
    const unmirrorRes = await switcher.unmirrorTemporarily();
    assert.equal(unmirrorRes.ok, true);
    assert.deepEqual(unmirrorRes.session, {
      version: 1,
      platform: 'darwin',
      createdAt: 1_770_000_123_456,
      macPairs: [{ secondaryId: 7, primaryId: 1 }],
      preferredStageDisplayId: 7,
      preferredSpeakerDisplayId: 1,
    });
    assert.deepEqual(loadTempUnmirrorJournal(journalPath), unmirrorRes.session);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].file, OSASCRIPT_BIN);

    // 2. Restore with no explicit session loads journal, passes exact pairs via argv, and clears journal
    const restoreRes = await switcher.restoreMirrored();
    assert.deepEqual(restoreRes, { ok: true, restored: true });
    assert.equal(loadTempUnmirrorJournal(journalPath), null);
    assert.equal(existsSync(journalPath), false);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].args[4], '--');
    assert.equal(calls[1].args[5], JSON.stringify([{ secondaryId: 7, primaryId: 1 }]));

    // 3. Subsequent restore with no journal is a clean no-session no-op (no subprocess spawned!)
    const noSessionRes = await switcher.restoreMirrored();
    assert.deepEqual(noSessionRes, { ok: true, restored: false, reason: 'no-session' });
    assert.equal(calls.length, 2);

    // 4. Startup recovery when no journal exists returns null without spawning anything
    assert.equal(await switcher.recoverStaleSessionOnStartup(), null);
    assert.equal(calls.length, 2);

    // 5. Simulate crash after un-mirror: journal remains on disk -> startup recovery restores & clears
    const staleSession: TempUnmirrorSession = {
      version: 1,
      platform: 'darwin',
      createdAt: 1_770_000_200_000,
      macPairs: [{ secondaryId: 9, primaryId: 1 }],
    };
    saveTempUnmirrorJournal(staleSession, journalPath);
    restoreReply = JSON.stringify({ ok: true, restored: false, reason: 'external-unplugged' });
    const recoveredUnplugged = await switcher.recoverStaleSessionOnStartup();
    assert.deepEqual(recoveredUnplugged, { ok: true, restored: false, reason: 'external-unplugged' });
    assert.equal(existsSync(journalPath), false);
    assert.equal(calls.length, 3);
    assert.equal(calls[2].args[5], JSON.stringify([{ secondaryId: 9, primaryId: 1 }]));

    // 6. Startup recovery ALWAYS clears stale journal even when restore fails (no infinite crash loop!)
    saveTempUnmirrorJournal(staleSession, journalPath);
    restoreReply = JSON.stringify({ ok: false, restored: false, reason: 'apply-failed', error: 'CGError 1002' });
    const recoveredFailed = await switcher.recoverStaleSessionOnStartup();
    assert.deepEqual(recoveredFailed, {
      ok: false,
      restored: false,
      reason: 'apply-failed',
      error: 'CGError 1002',
    });
    assert.equal(existsSync(journalPath), false);

    // 7. Corrupt stale journal file on startup is cleaned up without spawning any subprocess
    const callsBeforeCorrupt = calls.length;
    writeFileSync(journalPath, '{broken json', 'utf8');
    assert.equal(await switcher.recoverStaleSessionOnStartup(), null);
    assert.equal(existsSync(journalPath), false);
    assert.equal(calls.length, callsBeforeCorrupt);

    // 8. Live restoreMirrored failure MUST preserve the journal on disk so retry & next-startup recovery retain pairs!
    const liveFailSession: TempUnmirrorSession = {
      version: 1,
      platform: 'darwin',
      createdAt: 1_770_000_300_000,
      macPairs: [{ secondaryId: 11, primaryId: 1 }],
      preferredStageDisplayId: 11,
      preferredSpeakerDisplayId: 1,
    };
    saveTempUnmirrorJournal(liveFailSession, journalPath);
    restoreReply = JSON.stringify({ ok: false, restored: false, reason: 'apply-failed', error: 'CGError 1004' });
    const liveFailedRes = await switcher.restoreMirrored(liveFailSession);
    assert.deepEqual(liveFailedRes, {
      ok: false,
      restored: false,
      reason: 'apply-failed',
      error: 'CGError 1004',
    });
    assert.equal(existsSync(journalPath), true, 'live restoreMirrored failure MUST preserve journal on disk');
    assert.deepEqual(loadTempUnmirrorJournal(journalPath), liveFailSession);

    // Retrying live restoreMirrored (loading from preserved journal) succeeds and clears the journal
    restoreReply = JSON.stringify({ ok: true, restored: true });
    const retryRes = await switcher.restoreMirrored();
    assert.deepEqual(retryRes, { ok: true, restored: true });
    assert.equal(existsSync(journalPath), false, 'successful retry restoreMirrored must clear journal');
  });
});

test('display-mirror-switch (lifecycle Windows & errors): extend -> clone restore, unplugged skip, not-mirrored no-journal, unsupported platform', async () => {
  await withTempDir(async (dir) => {
    const journalPath = path.join(dir, TEMP_UNMIRROR_JOURNAL_FILENAME);
    const cacheDir = 'C:\\Users\\Speaker\\AppData\\Roaming\\Auro\\cache\\display-probe';
    const calls: Array<{ file: string; args: readonly string[]; env?: NodeJS.ProcessEnv; windowsHide?: boolean }> = [];
    let unmirrorOut = JSON.stringify({ ok: true, activePaths: 2 });
    let restoreOut = JSON.stringify({ ok: true, restored: true, activePaths: 2 });

    const fakeExec: ExecFileLike = (file, args, opts, cb) => {
      calls.push({ file, args: [...args], env: opts.env, windowsHide: opts.windowsHide });
      if (args[5] === WINDOWS_UNMIRROR_SCRIPT) {
        cb(null, unmirrorOut, '');
        return;
      }
      if (args[5] === WINDOWS_RESTORE_MIRROR_SCRIPT) {
        cb(null, restoreOut, '');
        return;
      }
      cb(new Error('unexpected command'), '', '');
    };

    const winSwitcher = createDisplayMirrorSwitcher({
      platform: 'win32',
      execFileImpl: fakeExec,
      journalPath,
      cacheDir,
      now: () => 1_770_000_500_000,
    });

    // 1. Not mirrored -> returns not-mirrored and does NOT write journal
    unmirrorOut = JSON.stringify({ ok: false, reason: 'not-mirrored', activePaths: 2 });
    const notMirrored = await winSwitcher.unmirrorTemporarily();
    assert.deepEqual(notMirrored, { ok: false, reason: 'not-mirrored' });
    assert.equal(existsSync(journalPath), false);

    // 2. Extend succeeds -> writes win32 clone journal & passes AURO_DISPLAY_SWITCH_DLL + windowsHide
    unmirrorOut = JSON.stringify({ ok: true, activePaths: 2 });
    const extended = await winSwitcher.unmirrorTemporarily();
    assert.equal(extended.ok, true);
    assert.deepEqual(extended.session, {
      version: 1,
      platform: 'win32',
      createdAt: 1_770_000_500_000,
      winPreviousTopology: 'clone',
    });
    assert.deepEqual(loadTempUnmirrorJournal(journalPath), extended.session);
    assert.equal(calls[1].file, WINDOWS_POWERSHELL_BIN);
    assert.equal(calls[1].windowsHide, true);
    assert.equal(
      calls[1].env?.AURO_DISPLAY_SWITCH_DLL,
      `${cacheDir}\\auro-display-switch-${WINDOWS_MIRROR_SWITCH_HASH}.dll`,
    );

    // 3. Restore clone -> succeeds & clears journal
    const restored = await winSwitcher.restoreMirrored();
    assert.deepEqual(restored, { ok: true, restored: true });
    assert.equal(existsSync(journalPath), false);

    // 4. External unplugged during presentation -> safe skip & clears journal
    saveTempUnmirrorJournal(extended.session!, journalPath);
    restoreOut = JSON.stringify({ ok: true, restored: false, reason: 'external-unplugged', activePaths: 1 });
    const unplugged = await winSwitcher.restoreMirrored();
    assert.deepEqual(unplugged, { ok: true, restored: false, reason: 'external-unplugged' });
    assert.equal(existsSync(journalPath), false);

    // 5. Cross-platform stale journal on Windows (written on darwin) -> clears journal, spawns nothing
    saveTempUnmirrorJournal(
      {
        version: 1,
        platform: 'darwin',
        createdAt: 1_770_000_600_000,
        macPairs: [{ secondaryId: 3, primaryId: 1 }],
      },
      journalPath,
    );
    const callsBeforeMismatch = calls.length;
    const mismatchRes = await winSwitcher.recoverStaleSessionOnStartup();
    assert.equal(mismatchRes?.ok, false);
    assert.equal(mismatchRes?.restored, false);
    assert.equal(mismatchRes?.reason, 'unsupported-platform');
    assert.equal(existsSync(journalPath), false);
    assert.equal(calls.length, callsBeforeMismatch);

    // 6. Unsupported platform ('linux') -> returns unsupported-platform without spawning
    let linuxSpawned = false;
    const linuxSwitcher = createDisplayMirrorSwitcher({
      platform: 'linux',
      execFileImpl: (_f, _a, _o, cb) => {
        linuxSpawned = true;
        cb(null, '', '');
      },
      journalPath,
    });
    assert.deepEqual(await linuxSwitcher.unmirrorTemporarily(), { ok: false, reason: 'unsupported-platform' });
    assert.deepEqual(await linuxSwitcher.restoreMirrored(), {
      ok: false,
      restored: false,
      reason: 'unsupported-platform',
    });
    assert.equal(linuxSpawned, false);

    // 7. Subprocess spawn/timeout error -> probe-failed on unmirror, apply-failed on restore
    const errSwitcher = createDisplayMirrorSwitcher({
      platform: 'win32',
      execFileImpl: (_f, _a, _o, cb) => {
        cb(new Error('ETIMEDOUT'), '', 'timed out');
      },
      journalPath,
    });
    const unmirrorErr = await errSwitcher.unmirrorTemporarily();
    assert.equal(unmirrorErr.ok, false);
    assert.equal(unmirrorErr.reason, 'probe-failed');
    assert.match(unmirrorErr.error ?? '', /ETIMEDOUT/);

    const restoreErr = await errSwitcher.restoreMirrored({
      version: 1,
      platform: 'win32',
      createdAt: 1_770_000_700_000,
      winPreviousTopology: 'clone',
    });
    assert.equal(restoreErr.ok, false);
    assert.equal(restoreErr.restored, false);
    assert.equal(restoreErr.reason, 'apply-failed');
    assert.match(restoreErr.error ?? '', /ETIMEDOUT/);

    // Live Windows restore failure (both apply-failed JSON and exec timeout) MUST preserve journal on disk
    const winFailSession: TempUnmirrorSession = {
      version: 1,
      platform: 'win32',
      createdAt: 1_770_000_720_000,
      winPreviousTopology: 'clone',
    };
    saveTempUnmirrorJournal(winFailSession, journalPath);
    restoreOut = JSON.stringify({
      ok: false,
      restored: false,
      reason: 'apply-failed',
      error: 'SetDisplayConfig(CLONE) failed: 31',
    });
    const winLiveFail = await winSwitcher.restoreMirrored(winFailSession);
    assert.equal(winLiveFail.ok, false);
    assert.equal(winLiveFail.reason, 'apply-failed');
    assert.equal(existsSync(journalPath), true, 'Windows live restore apply-failed must preserve journal');
    assert.deepEqual(loadTempUnmirrorJournal(journalPath), winFailSession);

    const winTimeoutFail = await errSwitcher.restoreMirrored(winFailSession);
    assert.equal(winTimeoutFail.ok, false);
    assert.equal(existsSync(journalPath), true, 'Windows live restore exec error must preserve journal');
    clearTempUnmirrorJournal(journalPath);

    // 8. Non-zero exit accompanied by non-JSON stdout banner MUST preserve real err/stderr across all 4 paths!
    const macNoisyErrSwitcher = createDisplayMirrorSwitcher({
      platform: 'darwin',
      execFileImpl: (_f, _a, _o, cb) => {
        cb(new Error('osascript exit 1'), 'osascript warning: CoreGraphics bridge notice\n', 'real macOS stderr');
      },
      journalPath,
    });
    const macUnmirrorNoisy = await macNoisyErrSwitcher.unmirrorTemporarily();
    assert.equal(macUnmirrorNoisy.ok, false);
    assert.equal(macUnmirrorNoisy.reason, 'probe-failed');
    assert.match(macUnmirrorNoisy.error ?? '', /osascript exit 1/);
    assert.match(macUnmirrorNoisy.error ?? '', /real macOS stderr/);
    assert.doesNotMatch(macUnmirrorNoisy.error ?? '', /Empty or non-JSON/);

    const macRestoreNoisy = await macNoisyErrSwitcher.restoreMirrored({
      version: 1,
      platform: 'darwin',
      createdAt: 1_770_000_750_000,
      macPairs: [{ secondaryId: 3, primaryId: 1 }],
    });
    assert.equal(macRestoreNoisy.ok, false);
    assert.equal(macRestoreNoisy.restored, false);
    assert.equal(macRestoreNoisy.reason, 'apply-failed');
    assert.match(macRestoreNoisy.error ?? '', /osascript exit 1/);
    assert.match(macRestoreNoisy.error ?? '', /real macOS stderr/);
    assert.doesNotMatch(macRestoreNoisy.error ?? '', /Empty or non-JSON/);

    const winNoisyErrSwitcher = createDisplayMirrorSwitcher({
      platform: 'win32',
      execFileImpl: (_f, _a, _o, cb) => {
        cb(new Error('powershell exit 1'), 'Microsoft (R) Visual C# Compiler banner\r\n', 'csc.exe access denied');
      },
      journalPath,
    });
    const winUnmirrorNoisy = await winNoisyErrSwitcher.unmirrorTemporarily();
    assert.equal(winUnmirrorNoisy.ok, false);
    assert.equal(winUnmirrorNoisy.reason, 'probe-failed');
    assert.match(winUnmirrorNoisy.error ?? '', /powershell exit 1/);
    assert.match(winUnmirrorNoisy.error ?? '', /csc\.exe access denied/);
    assert.doesNotMatch(winUnmirrorNoisy.error ?? '', /Empty or non-JSON/);

    const winRestoreNoisy = await winNoisyErrSwitcher.restoreMirrored({
      version: 1,
      platform: 'win32',
      createdAt: 1_770_000_800_000,
      winPreviousTopology: 'clone',
    });
    assert.equal(winRestoreNoisy.ok, false);
    assert.equal(winRestoreNoisy.restored, false);
    assert.equal(winRestoreNoisy.reason, 'apply-failed');
    assert.match(winRestoreNoisy.error ?? '', /powershell exit 1/);
    assert.match(winRestoreNoisy.error ?? '', /csc\.exe access denied/);
    assert.doesNotMatch(winRestoreNoisy.error ?? '', /Empty or non-JSON/);

    // 9. Structured failure JSON emitted before non-zero exit still preserves the script's reason & error
    const structuredErrSwitcher = createDisplayMirrorSwitcher({
      platform: 'win32',
      execFileImpl: (_f, _a, _o, cb) => {
        cb(
          new Error('exit 1'),
          `warning prelude\r\n${JSON.stringify({ ok: false, reason: 'apply-failed', error: 'SetDisplayConfig(EXTEND) failed: 87' })}\r\n`,
          'stderr',
        );
      },
      journalPath,
    });
    const structuredRes = await structuredErrSwitcher.unmirrorTemporarily();
    assert.deepEqual(structuredRes, {
      ok: false,
      reason: 'apply-failed',
      error: 'SetDisplayConfig(EXTEND) failed: 87',
    });
  });
});

// ── 6. LIVE macOS CoreGraphics JXA Smoke Test ────────────────────────────────

test('display-mirror-switch (macOS live smoke): MAC_UNMIRROR_SCRIPT and MAC_RESTORE_MIRROR_SCRIPT execute cleanly on darwin host', async (t) => {
  if (process.platform !== 'darwin') {
    t.skip('macOS-only live CoreGraphics JXA smoke test');
    return;
  }

  // 1. Always run --dry-run first so even a mirrored developer Mac is never mutated during `npm test`.
  const dryUnmirrorCmd = getMacUnmirrorCommand({ dryRun: true });
  const { stdout: dryStdout } = await execFileAsync(dryUnmirrorCmd.bin, dryUnmirrorCmd.args, {
    timeout: 8000,
    maxBuffer: 1024 * 1024,
  });
  const dryParsed = JSON.parse(dryStdout.trim()) as {
    ok: boolean;
    reason?: string;
    dryRun?: boolean;
    pairs?: MacMirrorPair[];
    error?: string;
  };
  assert.equal(dryParsed.error, undefined, `unexpected JXA error in dry-run unmirror: ${dryStdout}`);

  if (dryParsed.ok === false && dryParsed.reason === 'not-mirrored') {
    // 2. Host is not currently mirrored: run exact production MAC_UNMIRROR_SCRIPT end-to-end!
    const liveUnmirrorCmd = getMacUnmirrorCommand();
    const { stdout: liveStdout } = await execFileAsync(liveUnmirrorCmd.bin, liveUnmirrorCmd.args, {
      timeout: 8000,
      maxBuffer: 1024 * 1024,
    });
    assert.deepEqual(parseMacUnmirrorOutput(liveStdout), {
      ok: false,
      reason: 'not-mirrored',
    });
  } else {
    // Host happens to have mirroring active right now: verify dry-run exercised CGBegin/CGConfigure/CGCancel cleanly.
    assert.equal(dryParsed.ok, true);
    assert.equal(dryParsed.dryRun, true);
    assert.ok(Array.isArray(dryParsed.pairs) && dryParsed.pairs.length >= 1);
  }

  // 3. Run exact production MAC_RESTORE_MIRROR_SCRIPT with a synthetic unplugged display ID -> safe skip!
  const unpluggedCmd = getMacRestoreMirrorCommand([{ secondaryId: 999_999_999, primaryId: 1 }]);
  const { stdout: unpluggedStdout } = await execFileAsync(unpluggedCmd.bin, unpluggedCmd.args, {
    timeout: 8000,
    maxBuffer: 1024 * 1024,
  });
  assert.deepEqual(parseMacRestoreOutput(unpluggedStdout), {
    ok: true,
    restored: false,
    reason: 'external-unplugged',
  });

  // 4. If 2+ displays are online on this Mac, also verify live CGBeginDisplayConfiguration ->
  //    CGConfigureDisplayMirrorOfDisplay -> CGCancelDisplayConfiguration in --dry-run (zero screen mutation!).
  const probeCmd = getMacTopologyProbeCommand();
  const { stdout: probeStdout } = await execFileAsync(probeCmd.bin, probeCmd.args, {
    timeout: 5000,
    maxBuffer: 1024 * 1024,
  });
  const probe = JSON.parse(probeStdout.trim()) as { ok: boolean; displays?: Array<{ id: number }> };
  if (probe.ok && Array.isArray(probe.displays) && probe.displays.length >= 2) {
    const dryRestoreCmd = getMacRestoreMirrorCommand(
      [{ secondaryId: probe.displays[1].id, primaryId: probe.displays[0].id }],
      { dryRun: true },
    );
    const { stdout: dryRestoreStdout } = await execFileAsync(dryRestoreCmd.bin, dryRestoreCmd.args, {
      timeout: 8000,
      maxBuffer: 1024 * 1024,
    });
    const dryRestore = JSON.parse(dryRestoreStdout.trim()) as {
      ok: boolean;
      restored: boolean;
      dryRun?: boolean;
      activePairs?: MacMirrorPair[];
    };
    assert.equal(dryRestore.ok, true, `unexpected dry-run restore failure: ${dryRestoreStdout}`);
    assert.equal(dryRestore.restored, false);
    assert.equal(dryRestore.dryRun, true);
    assert.deepEqual(dryRestore.activePairs, [{ secondaryId: probe.displays[1].id, primaryId: probe.displays[0].id }]);
  }

  // Verify singleton helper exports exist
  assert.equal(typeof unmirrorDisplaysTemporarily, 'function');
  assert.equal(typeof restoreTemporarilyUnmirroredDisplays, 'function');
  assert.equal(typeof recoverStaleTempUnmirrorOnStartup, 'function');
});
