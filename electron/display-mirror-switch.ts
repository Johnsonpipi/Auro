import { execFile } from 'child_process';
import { createHash } from 'crypto';
import { app } from 'electron';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'fs';
import * as path from 'path';
import { OSASCRIPT_BIN, WINDOWS_POWERSHELL_BIN, type ExecFileLike } from './displays';

// ── Exported Data Structures ─────────────────────────────────────────────────

export interface MacMirrorPair {
  secondaryId: number; // mirrored slave display CGDirectDisplayID
  primaryId: number; // mirror master display CGDirectDisplayID
}

export interface TempUnmirrorSession {
  version: 1;
  platform: 'darwin' | 'win32';
  createdAt: number;
  /** macOS: exact secondary -> primary mirror pairs broken so we can restore them precisely */
  macPairs?: MacMirrorPair[];
  /** Windows: previous clone topology flag */
  winPreviousTopology?: 'clone';
  /** Preferred external display ID for Stage after unmirroring (if known on macOS) */
  preferredStageDisplayId?: number | null;
  /** Preferred speaker display ID for Presenter Console after unmirroring (if known on macOS) */
  preferredSpeakerDisplayId?: number | null;
}

export interface TempUnmirrorResult {
  ok: boolean;
  session?: TempUnmirrorSession;
  reason?: 'unsupported-platform' | 'not-mirrored' | 'probe-failed' | 'apply-failed';
  error?: string;
}

export interface TempRestoreResult {
  ok: boolean;
  restored: boolean; // false if skipped safely because secondary monitor was already unplugged
  reason?: 'unsupported-platform' | 'no-session' | 'external-unplugged' | 'apply-failed';
  error?: string;
}

export interface DisplayMirrorSwitchCommand {
  bin: string;
  args: string[];
  windowsHide?: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface MacUnmirrorParsed {
  ok: boolean;
  pairs?: MacMirrorPair[];
  preferredStageDisplayId?: number | null;
  preferredSpeakerDisplayId?: number | null;
  reason?: 'not-mirrored' | 'probe-failed' | 'apply-failed';
  error?: string;
}

export interface WinUnmirrorParsed {
  ok: boolean;
  activePaths?: number;
  reason?: 'not-mirrored' | 'probe-failed' | 'apply-failed';
  error?: string;
}

export interface DisplayMirrorSwitcherOptions {
  platform?: NodeJS.Platform;
  execFileImpl?: ExecFileLike;
  journalPath?: string;
  cacheDir?: string;
  now?: () => number;
}

export interface DisplayMirrorSwitcher {
  unmirrorTemporarily(): Promise<TempUnmirrorResult>;
  restoreMirrored(session?: TempUnmirrorSession | null): Promise<TempRestoreResult>;
  recoverStaleSessionOnStartup(): Promise<TempRestoreResult | null>;
}

export const TEMP_UNMIRROR_JOURNAL_FILENAME = 'temp-unmirror-state.json';

const MAX_JOURNAL_BYTES = 64 * 1024;
const MAC_SWITCH_TIMEOUT_MS = 8000;
const WIN_SWITCH_TIMEOUT_MS = 15000;

// ── Shared Helpers ───────────────────────────────────────────────────────────

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function normalizeMacMirrorPairs(raw: unknown): MacMirrorPair[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const pairs: MacMirrorPair[] = [];
  const seenSecondary = new Set<number>();
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const rec = item as Record<string, unknown>;
    if (!isPositiveSafeInt(rec.secondaryId) || !isPositiveSafeInt(rec.primaryId)) return null;
    if (rec.secondaryId === rec.primaryId) return null;
    if (seenSecondary.has(rec.secondaryId)) return null;
    seenSecondary.add(rec.secondaryId);
    pairs.push({
      secondaryId: rec.secondaryId,
      primaryId: rec.primaryId,
    });
  }
  return pairs;
}

function extractLastJsonObject(stdout: string): Record<string, unknown> | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // fall through to line scan
    }
  }

  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (!line.startsWith('{') || !line.endsWith('}')) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // keep scanning upward
    }
  }

  return null;
}

function joinPlatformPath(baseDir: string, ...segments: string[]): string {
  const joinFn = baseDir.includes('\\') || /^[a-zA-Z]:/.test(baseDir) ? path.win32.join : path.join;
  return joinFn(baseDir, ...segments);
}

function readElectronUserDataDir(): string {
  try {
    if (app && typeof app.getPath === 'function') {
      const userData = app.getPath('userData');
      if (typeof userData === 'string' && userData.trim()) {
        return userData.trim();
      }
    }
  } catch {
    // app unavailable outside Electron or before ready
  }
  return '';
}

// ── macOS CoreGraphics JXA Scripts ───────────────────────────────────────────

const MAC_ONLINE_DISPLAY_HELPERS_JXA = `
    function decodeU32LE(b64, maxCount) {
      var chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
      var bytes = [];
      var acc = 0, bits = 0;
      for (var i = 0; i < b64.length; i++) {
        var ch = b64.charAt(i);
        if (ch === "=") break;
        var v = chars.indexOf(ch);
        if (v < 0) continue;
        acc = (acc << 6) | v;
        bits += 6;
        if (bits >= 8) {
          bits -= 8;
          bytes.push((acc >> bits) & 255);
        }
      }
      var res = [];
      for (var j = 0; j + 3 < bytes.length && res.length < maxCount; j += 4) {
        res.push((bytes[j] | (bytes[j + 1] << 8) | (bytes[j + 2] << 16) | (bytes[j + 3] << 24)) >>> 0);
      }
      return res;
    }

    function getOnlineDisplayIds() {
      var countData = $.NSMutableData.dataWithLength(4);
      var err = Number($.CGGetOnlineDisplayList(0, null, countData.mutableBytes));
      if (err !== 0) return { err: err, ids: [] };
      var total = decodeU32LE(ObjC.unwrap(countData.base64EncodedStringWithOptions(0)), 1)[0] || 0;
      if (total === 0) return { err: 0, ids: [] };
      var cap = Math.max(total + 4, 32);
      var idsData = $.NSMutableData.dataWithLength(cap * 4);
      var actualData = $.NSMutableData.dataWithLength(4);
      err = Number($.CGGetOnlineDisplayList(cap, idsData.mutableBytes, actualData.mutableBytes));
      if (err !== 0) return { err: err, ids: [] };
      var actual = decodeU32LE(ObjC.unwrap(actualData.base64EncodedStringWithOptions(0)), 1)[0] || 0;
      return { err: 0, ids: decodeU32LE(ObjC.unwrap(idsData.base64EncodedStringWithOptions(0)), actual) };
    }`;

// macOS CoreGraphics temporary un-mirror script executed via `/usr/bin/osascript -l JavaScript`.
// MUST use kCGConfigureForSession (1) — never kCGConfigureForAppOnly (0), which reverts as soon as
// osascript exits, and never kCGConfigurePermanently (2), so session logout always restores permanent
// settings even in the worst-case crash scenario.
export const MAC_UNMIRROR_SCRIPT = `function run(argv) {
  try {
    ObjC.import("CoreGraphics");
    ObjC.import("Foundation");
    ObjC.bindFunction("CGGetOnlineDisplayList", ["int", ["unsigned int", "void *", "void *"]]);
    var kCGNullDirectDisplay = 0;
    var kCGConfigureForSession = 1;
    var dryRun = Boolean(argv && argv.length > 0 && String(argv[0]) === "--dry-run");
${MAC_ONLINE_DISPLAY_HELPERS_JXA}

    function readBounds(displayId) {
      var b = $.CGDisplayBounds(displayId);
      if (!b || !b.origin || !b.size) return null;
      if (!Number.isFinite(b.origin.x) || !Number.isFinite(b.origin.y) || !Number.isFinite(b.size.width) || !Number.isFinite(b.size.height)) {
        return null;
      }
      var w = Math.round(b.size.width);
      var h = Math.round(b.size.height);
      if (w <= 0 || h <= 0) return null;
      return {
        x: Math.round(b.origin.x),
        y: Math.round(b.origin.y),
        width: w,
        height: h
      };
    }

    var online = getOnlineDisplayIds();
    if (online.err !== 0) {
      return JSON.stringify({ ok: false, reason: "probe-failed", error: "CGGetOnlineDisplayList failed: " + online.err });
    }

    var pairs = [];
    var secondarySet = {};
    for (var i = 0; i < online.ids.length; i++) {
      var id = online.ids[i];
      var primaryId = Number($.CGDisplayMirrorsDisplay(id)) >>> 0;
      if (primaryId !== 0 && primaryId !== id && !secondarySet[id]) {
        secondarySet[id] = true;
        pairs.push({ secondaryId: id, primaryId: primaryId });
      }
    }

    if (pairs.length === 0) {
      return JSON.stringify({ ok: false, reason: "not-mirrored" });
    }

    // Primary transaction: ONLY clear mirroring so macOS WindowServer automatically restores the
    // user's saved extended-mode monitor arrangement (top/bottom, left/right, vertical offset, etc.).
    var cfgRef = Ref();
    var beginErr = Number($.CGBeginDisplayConfiguration(cfgRef));
    if (beginErr !== 0) {
      return JSON.stringify({ ok: false, reason: "apply-failed", error: "CGBeginDisplayConfiguration failed: " + beginErr });
    }
    var cfg = cfgRef[0];
    var cfgActive = true;
    try {
      for (var p = 0; p < pairs.length; p++) {
        var pair = pairs[p];
        var mirrorErr = Number($.CGConfigureDisplayMirrorOfDisplay(cfg, pair.secondaryId, kCGNullDirectDisplay));
        if (mirrorErr !== 0) {
          cfgActive = false;
          $.CGCancelDisplayConfiguration(cfg);
          return JSON.stringify({ ok: false, reason: "apply-failed", error: "CGConfigureDisplayMirrorOfDisplay failed: " + mirrorErr });
        }
      }

      if (dryRun) {
        cfgActive = false;
        $.CGCancelDisplayConfiguration(cfg);
      } else {
        // Per Apple CGDisplayConfiguration.h, CGCompleteDisplayConfiguration invalidates cfg on return.
        cfgActive = false;
        var completeErr = Number($.CGCompleteDisplayConfiguration(cfg, kCGConfigureForSession));
        if (completeErr !== 0) {
          return JSON.stringify({ ok: false, reason: "apply-failed", error: "CGCompleteDisplayConfiguration failed: " + completeErr });
        }
      }
    } catch (txErr) {
      if (cfgActive) {
        cfgActive = false;
        try { $.CGCancelDisplayConfiguration(cfg); } catch (_cancelErr) {}
      }
      return JSON.stringify({ ok: false, reason: "apply-failed", error: String(txErr) });
    }

    // Defensive overlap safety net ONLY (post-completion, never on dryRun):
    // In all normal cases macOS WindowServer restores the user's saved extended arrangement and
    // zero CGConfigureDisplayOrigin calls happen. ONLY if an un-mirrored secondary display still
    // has exact identical overlapping bounds (x, y, width, height) with its primaryId do we run a
    // clean secondary transaction to place it non-overlapping to the right.
    if (!dryRun) {
      var overlappingPairs = [];
      var overlappingSecondarySet = {};
      for (var ov = 0; ov < pairs.length; ov++) {
        var ovPair = pairs[ov];
        var priB = readBounds(ovPair.primaryId);
        var secB = readBounds(ovPair.secondaryId);
        if (
          priB &&
          secB &&
          secB.x === priB.x &&
          secB.y === priB.y &&
          secB.width === priB.width &&
          secB.height === priB.height
        ) {
          overlappingSecondarySet[ovPair.secondaryId] = true;
          overlappingPairs.push({
            secondaryId: ovPair.secondaryId,
            primaryId: ovPair.primaryId,
            priBounds: priB,
            secBounds: secB
          });
        }
      }

      if (overlappingPairs.length > 0) {
        var postOnline = getOnlineDisplayIds();
        var postIds = (postOnline.err === 0 && postOnline.ids.length > 0) ? postOnline.ids : online.ids;
        var occupiedRects = [];
        for (var k = 0; k < postIds.length; k++) {
          var oid = postIds[k];
          if (overlappingSecondarySet[oid]) continue;
          var ob = readBounds(oid);
          if (ob) occupiedRects.push(ob);
        }

        var originCfgRef = Ref();
        var originBeginErr = Number($.CGBeginDisplayConfiguration(originCfgRef));
        if (originBeginErr === 0) {
          var originCfg = originCfgRef[0];
          var originCfgActive = true;
          try {
            var originFailed = false;
            for (var op = 0; op < overlappingPairs.length; op++) {
              var item = overlappingPairs[op];
              var targetY = item.priBounds.y;
              var targetH = item.secBounds.height;
              var targetW = item.secBounds.width;
              var targetX = item.priBounds.x + item.priBounds.width;
              for (var r = 0; r < occupiedRects.length; r++) {
                var rect = occupiedRects[r];
                var rBottom = rect.y + rect.height;
                if (rBottom > targetY && rect.y < targetY + targetH) {
                  var rRight = rect.x + rect.width;
                  if (rRight > targetX) targetX = rRight;
                }
              }
              var originErr = Number($.CGConfigureDisplayOrigin(originCfg, item.secondaryId, targetX | 0, targetY | 0));
              if (originErr !== 0) {
                originFailed = true;
                originCfgActive = false;
                $.CGCancelDisplayConfiguration(originCfg);
                break;
              }
              occupiedRects.push({ x: targetX, y: targetY, width: targetW, height: targetH });
            }
            if (!originFailed) {
              // Per Apple CGDisplayConfiguration.h, CGCompleteDisplayConfiguration invalidates originCfg on return.
              originCfgActive = false;
              $.CGCompleteDisplayConfiguration(originCfg, kCGConfigureForSession);
            }
          } catch (_originTxErr) {
            if (originCfgActive) {
              originCfgActive = false;
              try { $.CGCancelDisplayConfiguration(originCfg); } catch (_originCancelErr) {}
            }
          }
        }
      }
    }

    var preferredSpeakerDisplayId = null;
    for (var s1 = 0; s1 < pairs.length; s1++) {
      if (Boolean($.CGDisplayIsBuiltin(pairs[s1].primaryId))) {
        preferredSpeakerDisplayId = pairs[s1].primaryId;
        break;
      }
    }
    if (preferredSpeakerDisplayId === null) {
      for (var s2 = 0; s2 < pairs.length; s2++) {
        if (Boolean($.CGDisplayIsBuiltin(pairs[s2].secondaryId))) {
          preferredSpeakerDisplayId = pairs[s2].secondaryId;
          break;
        }
      }
    }
    if (preferredSpeakerDisplayId === null) {
      var mainId = Number($.CGMainDisplayID()) >>> 0;
      preferredSpeakerDisplayId = mainId > 0 ? mainId : pairs[0].primaryId;
    }

    var preferredStageDisplayId = null;
    for (var st1 = 0; st1 < pairs.length; st1++) {
      if (!Boolean($.CGDisplayIsBuiltin(pairs[st1].secondaryId)) && pairs[st1].secondaryId !== preferredSpeakerDisplayId) {
        preferredStageDisplayId = pairs[st1].secondaryId;
        break;
      }
    }
    if (preferredStageDisplayId === null) {
      for (var st2 = 0; st2 < pairs.length; st2++) {
        if (!Boolean($.CGDisplayIsBuiltin(pairs[st2].primaryId)) && pairs[st2].primaryId !== preferredSpeakerDisplayId) {
          preferredStageDisplayId = pairs[st2].primaryId;
          break;
        }
      }
    }
    if (preferredStageDisplayId === null) {
      for (var st3 = 0; st3 < pairs.length; st3++) {
        if (pairs[st3].secondaryId !== preferredSpeakerDisplayId) {
          preferredStageDisplayId = pairs[st3].secondaryId;
          break;
        }
      }
    }

    var out = {
      ok: true,
      pairs: pairs,
      preferredSpeakerDisplayId: preferredSpeakerDisplayId,
      preferredStageDisplayId: preferredStageDisplayId
    };
    if (dryRun) out.dryRun = true;
    return JSON.stringify(out);
  } catch (e) {
    return JSON.stringify({ ok: false, reason: "apply-failed", error: String(e) });
  }
}`;

// macOS CoreGraphics restore-mirror script executed via `/usr/bin/osascript -l JavaScript`.
// Receives JSON array of `{ secondaryId, primaryId }` pairs via argv[0].
// Checks CGGetOnlineDisplayList first and skips cleanly if none of the pairs remain online
// (e.g., projector was unplugged before presentation exited).
export const MAC_RESTORE_MIRROR_SCRIPT = `function run(argv) {
  try {
    ObjC.import("CoreGraphics");
    ObjC.import("Foundation");
    ObjC.bindFunction("CGGetOnlineDisplayList", ["int", ["unsigned int", "void *", "void *"]]);
    var kCGConfigureForSession = 1;
${MAC_ONLINE_DISPLAY_HELPERS_JXA}

    if (!argv || argv.length === 0) {
      return JSON.stringify({ ok: false, restored: false, reason: "apply-failed", error: "Missing pairs argument" });
    }
    var dryRun = Boolean(argv.length > 1 && String(argv[1]) === "--dry-run");

    var rawPairs;
    try {
      rawPairs = JSON.parse(String(argv[0]));
    } catch (parseErr) {
      return JSON.stringify({ ok: false, restored: false, reason: "apply-failed", error: "Invalid pairs JSON: " + String(parseErr) });
    }
    if (!Array.isArray(rawPairs) || rawPairs.length === 0) {
      return JSON.stringify({ ok: false, restored: false, reason: "apply-failed", error: "Empty pairs list" });
    }

    var online = getOnlineDisplayIds();
    if (online.err !== 0) {
      return JSON.stringify({ ok: false, restored: false, reason: "apply-failed", error: "CGGetOnlineDisplayList failed: " + online.err });
    }

    var onlineSet = {};
    for (var i = 0; i < online.ids.length; i++) {
      onlineSet[online.ids[i]] = true;
    }

    var activePairs = [];
    for (var j = 0; j < rawPairs.length; j++) {
      var item = rawPairs[j];
      if (!item || typeof item !== "object") continue;
      var sec = Number(item.secondaryId);
      var pri = Number(item.primaryId);
      if (!Number.isSafeInteger(sec) || !Number.isSafeInteger(pri) || sec <= 0 || pri <= 0 || sec === pri) continue;
      sec = sec >>> 0;
      pri = pri >>> 0;
      if (onlineSet[sec] && onlineSet[pri]) {
        activePairs.push({ secondaryId: sec, primaryId: pri });
      }
    }

    if (activePairs.length === 0) {
      return JSON.stringify({ ok: true, restored: false, reason: "external-unplugged" });
    }

    var alreadyMirrored = true;
    for (var c = 0; c < activePairs.length; c++) {
      var currentMaster = Number($.CGDisplayMirrorsDisplay(activePairs[c].secondaryId)) >>> 0;
      if (currentMaster !== activePairs[c].primaryId) {
        alreadyMirrored = false;
        break;
      }
    }
    if (alreadyMirrored && !dryRun) {
      return JSON.stringify({ ok: true, restored: true });
    }

    var cfgRef = Ref();
    var beginErr = Number($.CGBeginDisplayConfiguration(cfgRef));
    if (beginErr !== 0) {
      return JSON.stringify({ ok: false, restored: false, reason: "apply-failed", error: "CGBeginDisplayConfiguration failed: " + beginErr });
    }
    var cfg = cfgRef[0];
    var cfgActive = true;
    try {
      for (var p = 0; p < activePairs.length; p++) {
        var pair = activePairs[p];
        var mirrorErr = Number($.CGConfigureDisplayMirrorOfDisplay(cfg, pair.secondaryId, pair.primaryId));
        if (mirrorErr !== 0) {
          cfgActive = false;
          $.CGCancelDisplayConfiguration(cfg);
          return JSON.stringify({ ok: false, restored: false, reason: "apply-failed", error: "CGConfigureDisplayMirrorOfDisplay failed: " + mirrorErr });
        }
      }

      if (dryRun) {
        cfgActive = false;
        $.CGCancelDisplayConfiguration(cfg);
        return JSON.stringify({ ok: true, restored: false, dryRun: true, activePairs: activePairs });
      }

      // Per Apple CGDisplayConfiguration.h, CGCompleteDisplayConfiguration invalidates cfg on return.
      cfgActive = false;
      var completeErr = Number($.CGCompleteDisplayConfiguration(cfg, kCGConfigureForSession));
      if (completeErr !== 0) {
        return JSON.stringify({ ok: false, restored: false, reason: "apply-failed", error: "CGCompleteDisplayConfiguration failed: " + completeErr });
      }
    } catch (txErr) {
      if (cfgActive) {
        cfgActive = false;
        try { $.CGCancelDisplayConfiguration(cfg); } catch (_cancelErr) {}
      }
      return JSON.stringify({ ok: false, restored: false, reason: "apply-failed", error: String(txErr) });
    }

    return JSON.stringify({ ok: true, restored: true });
  } catch (e) {
    return JSON.stringify({ ok: false, restored: false, reason: "apply-failed", error: String(e) });
  }
}`;

export function getMacUnmirrorCommand(opts?: { dryRun?: boolean }): DisplayMirrorSwitchCommand {
  return {
    bin: OSASCRIPT_BIN,
    args: opts?.dryRun
      ? ['-l', 'JavaScript', '-e', MAC_UNMIRROR_SCRIPT, '--', '--dry-run']
      : ['-l', 'JavaScript', '-e', MAC_UNMIRROR_SCRIPT],
  };
}

export function getMacRestoreMirrorCommand(
  pairs: readonly MacMirrorPair[],
  opts?: { dryRun?: boolean },
): DisplayMirrorSwitchCommand {
  const args = ['-l', 'JavaScript', '-e', MAC_RESTORE_MIRROR_SCRIPT, '--', JSON.stringify(pairs)];
  if (opts?.dryRun) args.push('--dry-run');
  return {
    bin: OSASCRIPT_BIN,
    args,
  };
}

// ── Windows Win32 SetDisplayConfig C# Switcher ───────────────────────────────

// Strictly C# 5.0 compatible for Windows PowerShell 5.1 Add-Type / csc.exe.
// Uses QueryDisplayConfig to verify clone/active path state before calling SetDisplayConfig with
// SDC_APPLY | SDC_TOPOLOGY_EXTEND (un-mirror) or SDC_APPLY | SDC_TOPOLOGY_CLONE (restore).
export const WINDOWS_MIRROR_SWITCH_CSHARP = `using System;
using System.Collections.Generic;
using System.Globalization;
using System.Runtime.InteropServices;

public static class AuroDisplaySwitch {
  private const uint QDC_ONLY_ACTIVE_PATHS = 0x00000002;
  private const uint QDC_DATABASE_CURRENT = 0x00000004;
  private const uint DISPLAYCONFIG_PATH_ACTIVE = 0x00000001;
  private const uint DISPLAYCONFIG_TOPOLOGY_CLONE = 0x00000002;
  private const uint SDC_APPLY = 0x00000080;
  private const uint SDC_TOPOLOGY_CLONE = 0x00000002;
  private const uint SDC_TOPOLOGY_EXTEND = 0x00000004;
  private const int ERROR_SUCCESS = 0;
  private const int ERROR_INSUFFICIENT_BUFFER = 122;

  [StructLayout(LayoutKind.Sequential)]
  private struct LUID {
    public uint LowPart;
    public int HighPart;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct DISPLAYCONFIG_RATIONAL {
    public uint Numerator;
    public uint Denominator;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct DISPLAYCONFIG_PATH_SOURCE_INFO {
    public LUID adapterId;
    public uint id;
    public uint modeInfoIdx;
    public uint statusFlags;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct DISPLAYCONFIG_PATH_TARGET_INFO {
    public LUID adapterId;
    public uint id;
    public uint modeInfoIdx;
    public uint outputTechnology;
    public uint rotation;
    public uint scaling;
    public DISPLAYCONFIG_RATIONAL refreshRate;
    public uint scanLineOrdering;
    public int targetAvailable;
    public uint statusFlags;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct DISPLAYCONFIG_PATH_INFO {
    public DISPLAYCONFIG_PATH_SOURCE_INFO sourceInfo;
    public DISPLAYCONFIG_PATH_TARGET_INFO targetInfo;
    public uint flags;
  }

  [StructLayout(LayoutKind.Explicit, Size = 64)]
  private struct DISPLAYCONFIG_MODE_INFO {
    [FieldOffset(0)] public uint infoType;
    [FieldOffset(4)] public uint id;
    [FieldOffset(8)] public LUID adapterId;
  }

  [DllImport("user32.dll")]
  private static extern int GetDisplayConfigBufferSizes(
    uint flags,
    out uint numPathArrayElements,
    out uint numModeInfoArrayElements
  );

  [DllImport("user32.dll")]
  private static extern int QueryDisplayConfig(
    uint flags,
    ref uint numPathArrayElements,
    [Out] DISPLAYCONFIG_PATH_INFO[] pathArray,
    ref uint numModeInfoArrayElements,
    [Out] DISPLAYCONFIG_MODE_INFO[] modeInfoArray,
    IntPtr currentTopologyId
  );

  [DllImport("user32.dll", EntryPoint = "QueryDisplayConfig")]
  private static extern int QueryDisplayConfigWithTopology(
    uint flags,
    ref uint numPathArrayElements,
    [Out] DISPLAYCONFIG_PATH_INFO[] pathArray,
    ref uint numModeInfoArrayElements,
    [Out] DISPLAYCONFIG_MODE_INFO[] modeInfoArray,
    out uint currentTopologyId
  );

  [DllImport("user32.dll")]
  private static extern int SetDisplayConfig(
    uint numPathArrayElements,
    IntPtr pathArray,
    uint numModeInfoArrayElements,
    IntPtr modeInfoArray,
    uint flags
  );

  private static bool QueryState(out int activePaths, out int dupSources, out uint topology, out int lastErr) {
    activePaths = 0;
    dupSources = 0;
    topology = 0;
    lastErr = ERROR_SUCCESS;

    for (int attempt = 0; attempt < 3; attempt++) {
      uint dbPaths = 0;
      uint dbModes = 0;
      int sz = GetDisplayConfigBufferSizes(QDC_DATABASE_CURRENT, out dbPaths, out dbModes);
      if (sz != ERROR_SUCCESS) break;
      var pArr = new DISPLAYCONFIG_PATH_INFO[Math.Max(1u, dbPaths)];
      var mArr = new DISPLAYCONFIG_MODE_INFO[Math.Max(1u, dbModes)];
      int qr = QueryDisplayConfigWithTopology(QDC_DATABASE_CURRENT, ref dbPaths, pArr, ref dbModes, mArr, out topology);
      if (qr == ERROR_SUCCESS) break;
      if (qr != ERROR_INSUFFICIENT_BUFFER) { topology = 0; break; }
    }

    DISPLAYCONFIG_PATH_INFO[] activeArr = null;
    uint activeCount = 0;
    for (int attempt = 0; attempt < 3; attempt++) {
      uint pCount = 0;
      uint mCount = 0;
      lastErr = GetDisplayConfigBufferSizes(QDC_ONLY_ACTIVE_PATHS, out pCount, out mCount);
      if (lastErr != ERROR_SUCCESS) break;
      var pArr = new DISPLAYCONFIG_PATH_INFO[Math.Max(1u, pCount)];
      var mArr = new DISPLAYCONFIG_MODE_INFO[Math.Max(1u, mCount)];
      lastErr = QueryDisplayConfig(QDC_ONLY_ACTIVE_PATHS, ref pCount, pArr, ref mCount, mArr, IntPtr.Zero);
      if (lastErr == ERROR_SUCCESS) {
        activeArr = pArr;
        activeCount = pCount;
        break;
      }
      if (lastErr != ERROR_INSUFFICIENT_BUFFER) break;
    }

    if (lastErr != ERROR_SUCCESS || activeArr == null) {
      return false;
    }

    var counts = new Dictionary<string, int>();
    for (int i = 0; i < activeCount && i < activeArr.Length; i++) {
      var p = activeArr[i];
      if ((p.flags & DISPLAYCONFIG_PATH_ACTIVE) == 0) continue;
      activePaths++;
      string key = p.sourceInfo.adapterId.HighPart.ToString(CultureInfo.InvariantCulture) + ":" +
        p.sourceInfo.adapterId.LowPart.ToString(CultureInfo.InvariantCulture) + ":" +
        p.sourceInfo.id.ToString(CultureInfo.InvariantCulture);
      int cur;
      counts.TryGetValue(key, out cur);
      counts[key] = cur + 1;
    }

    foreach (var kv in counts) {
      if (kv.Value > 1) dupSources++;
    }
    return true;
  }

  public static string SwitchToExtendJson() {
    int activePaths;
    int dupSources;
    uint topology;
    int lastErr;
    if (!QueryState(out activePaths, out dupSources, out topology, out lastErr)) {
      return "{\\"ok\\":false,\\"reason\\":\\"probe-failed\\",\\"error\\":\\"QueryDisplayConfig failed: " +
        lastErr.ToString(CultureInfo.InvariantCulture) + "\\"}";
    }

    bool mirrored = (topology == DISPLAYCONFIG_TOPOLOGY_CLONE) || (dupSources > 0);
    if (!mirrored || activePaths < 2) {
      return "{\\"ok\\":false,\\"reason\\":\\"not-mirrored\\",\\"activePaths\\":" +
        activePaths.ToString(CultureInfo.InvariantCulture) + "}";
    }

    int rc = SetDisplayConfig(0, IntPtr.Zero, 0, IntPtr.Zero, SDC_APPLY | SDC_TOPOLOGY_EXTEND);
    if (rc != ERROR_SUCCESS) {
      return "{\\"ok\\":false,\\"reason\\":\\"apply-failed\\",\\"error\\":\\"SetDisplayConfig(EXTEND) failed: " +
        rc.ToString(CultureInfo.InvariantCulture) + "\\"}";
    }

    return "{\\"ok\\":true,\\"activePaths\\":" + activePaths.ToString(CultureInfo.InvariantCulture) + "}";
  }

  public static string RestoreCloneJson() {
    int activePaths;
    int dupSources;
    uint topology;
    int lastErr;
    if (!QueryState(out activePaths, out dupSources, out topology, out lastErr)) {
      return "{\\"ok\\":false,\\"restored\\":false,\\"reason\\":\\"apply-failed\\",\\"error\\":\\"QueryDisplayConfig failed: " +
        lastErr.ToString(CultureInfo.InvariantCulture) + "\\"}";
    }

    if (activePaths < 2) {
      return "{\\"ok\\":true,\\"restored\\":false,\\"reason\\":\\"external-unplugged\\",\\"activePaths\\":" +
        activePaths.ToString(CultureInfo.InvariantCulture) + "}";
    }

    if (topology == DISPLAYCONFIG_TOPOLOGY_CLONE && dupSources > 0) {
      return "{\\"ok\\":true,\\"restored\\":true,\\"activePaths\\":" +
        activePaths.ToString(CultureInfo.InvariantCulture) + "}";
    }

    int rc = SetDisplayConfig(0, IntPtr.Zero, 0, IntPtr.Zero, SDC_APPLY | SDC_TOPOLOGY_CLONE);
    if (rc != ERROR_SUCCESS) {
      return "{\\"ok\\":false,\\"restored\\":false,\\"reason\\":\\"apply-failed\\",\\"error\\":\\"SetDisplayConfig(CLONE) failed: " +
        rc.ToString(CultureInfo.InvariantCulture) + "\\"}";
    }

    return "{\\"ok\\":true,\\"restored\\":true,\\"activePaths\\":" +
      activePaths.ToString(CultureInfo.InvariantCulture) + "}";
  }
}`;

export const WINDOWS_MIRROR_SWITCH_HASH = createHash('sha256')
  .update(WINDOWS_MIRROR_SWITCH_CSHARP)
  .digest('hex')
  .slice(0, 12);

function buildWindowsMirrorSwitchScript(methodInvocation: string): string {
  return `$ErrorActionPreference = 'Stop'
$dllPath = $env:AURO_DISPLAY_SWITCH_DLL
$loaded = $false
if ($dllPath -and (Test-Path -LiteralPath $dllPath -PathType Leaf)) {
  try {
    Add-Type -Path $dllPath -ErrorAction Stop
    $loaded = $true
  } catch {
    $loaded = $false
    Remove-Item -LiteralPath $dllPath -Force -ErrorAction SilentlyContinue
  }
}
if (-not $loaded) {
  $src = @'
${WINDOWS_MIRROR_SWITCH_CSHARP}
'@
  if ($dllPath) {
    $tmp = $dllPath + '.' + $PID + '.tmp.dll'
    try {
      $dir = [System.IO.Path]::GetDirectoryName($dllPath)
      if ($dir -and -not (Test-Path -LiteralPath $dir -PathType Container)) {
        [System.IO.Directory]::CreateDirectory($dir) | Out-Null
      }
      Add-Type -TypeDefinition $src -OutputAssembly $tmp -OutputType Library -ErrorAction Stop
      try {
        [System.IO.File]::Move($tmp, $dllPath)
      } catch {
        Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
      }
      if ('AuroDisplaySwitch' -as [type]) {
        $loaded = $true
      } elseif (Test-Path -LiteralPath $dllPath -PathType Leaf) {
        Add-Type -Path $dllPath -ErrorAction Stop
        $loaded = $true
      }
    } catch {
      $loaded = $false
    } finally {
      if (Test-Path -LiteralPath $tmp -PathType Leaf) {
        Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
      }
    }
  }
  if (-not $loaded -and -not ('AuroDisplaySwitch' -as [type])) {
    Add-Type -TypeDefinition $src -ErrorAction Stop
  }
}
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
${methodInvocation}
`;
}

export const WINDOWS_UNMIRROR_SCRIPT = buildWindowsMirrorSwitchScript('[AuroDisplaySwitch]::SwitchToExtendJson()');
export const WINDOWS_RESTORE_MIRROR_SCRIPT = buildWindowsMirrorSwitchScript('[AuroDisplaySwitch]::RestoreCloneJson()');

export function resolveWindowsMirrorSwitchDllPath(cacheDir?: string): string | null {
  let baseDir = typeof cacheDir === 'string' && cacheDir.trim() ? cacheDir.trim() : '';
  if (!baseDir) {
    const userData = readElectronUserDataDir();
    if (userData) {
      baseDir = joinPlatformPath(userData, 'cache', 'display-probe');
    }
  }
  if (!baseDir || /[\x00-\x1f]/.test(baseDir)) return null;
  return joinPlatformPath(baseDir, `auro-display-switch-${WINDOWS_MIRROR_SWITCH_HASH}.dll`);
}

function buildWinSwitchCommand(script: string, cacheDir?: string): DisplayMirrorSwitchCommand {
  const dllPath = resolveWindowsMirrorSwitchDllPath(cacheDir);
  return {
    bin: WINDOWS_POWERSHELL_BIN,
    args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    windowsHide: true,
    ...(dllPath ? { env: { ...process.env, AURO_DISPLAY_SWITCH_DLL: dllPath } } : {}),
  };
}

export function getWinUnmirrorCommand(cacheDir?: string): DisplayMirrorSwitchCommand {
  return buildWinSwitchCommand(WINDOWS_UNMIRROR_SCRIPT, cacheDir);
}

export function getWinRestoreMirrorCommand(cacheDir?: string): DisplayMirrorSwitchCommand {
  return buildWinSwitchCommand(WINDOWS_RESTORE_MIRROR_SCRIPT, cacheDir);
}

// ── Pure Output Parsers ──────────────────────────────────────────────────────

export function parseMacUnmirrorOutput(stdout: string): MacUnmirrorParsed {
  const rec = extractLastJsonObject(stdout);
  if (!rec) {
    return { ok: false, reason: 'probe-failed', error: 'Empty or non-JSON macOS unmirror output' };
  }
  if (rec.dryRun === true) {
    return { ok: false, reason: 'probe-failed', error: 'Unexpected dry-run macOS unmirror output' };
  }
  if (rec.ok === true) {
    const pairs = normalizeMacMirrorPairs(rec.pairs);
    if (!pairs) {
      return { ok: false, reason: 'probe-failed', error: 'Invalid macOS mirror pairs payload' };
    }
    const preferredSpeakerDisplayId = isPositiveSafeInt(rec.preferredSpeakerDisplayId)
      ? rec.preferredSpeakerDisplayId
      : null;
    const preferredStageDisplayId = isPositiveSafeInt(rec.preferredStageDisplayId)
      ? rec.preferredStageDisplayId
      : null;
    return {
      ok: true,
      pairs,
      preferredSpeakerDisplayId,
      preferredStageDisplayId,
    };
  }

  const error = typeof rec.error === 'string' && rec.error.trim() ? rec.error.trim() : undefined;
  if (rec.reason === 'not-mirrored') {
    return { ok: false, reason: 'not-mirrored' };
  }
  if (rec.reason === 'apply-failed') {
    return { ok: false, reason: 'apply-failed', ...(error ? { error } : {}) };
  }
  if (rec.reason === 'probe-failed') {
    return { ok: false, reason: 'probe-failed', ...(error ? { error } : {}) };
  }
  return { ok: false, reason: 'probe-failed', error: error ?? 'Unexpected macOS unmirror response' };
}

export function parseMacRestoreOutput(stdout: string): TempRestoreResult {
  const rec = extractLastJsonObject(stdout);
  if (!rec) {
    return { ok: false, restored: false, reason: 'apply-failed', error: 'Empty or non-JSON macOS restore output' };
  }
  if (rec.dryRun === true) {
    return { ok: false, restored: false, reason: 'apply-failed', error: 'Unexpected dry-run macOS restore output' };
  }
  if (rec.ok === true) {
    if (rec.restored === true) {
      return { ok: true, restored: true };
    }
    if (rec.restored === false && rec.reason === 'external-unplugged') {
      return { ok: true, restored: false, reason: 'external-unplugged' };
    }
  }
  const error = typeof rec.error === 'string' && rec.error.trim() ? rec.error.trim() : undefined;
  return {
    ok: false,
    restored: false,
    reason: 'apply-failed',
    error: error ?? 'Unexpected macOS restore response',
  };
}

export function parseWinUnmirrorOutput(stdout: string): WinUnmirrorParsed {
  const rec = extractLastJsonObject(stdout);
  if (!rec) {
    return { ok: false, reason: 'probe-failed', error: 'Empty or non-JSON Windows unmirror output' };
  }
  if (rec.ok === true) {
    const activePaths = isPositiveSafeInt(rec.activePaths) ? rec.activePaths : undefined;
    return { ok: true, ...(activePaths !== undefined ? { activePaths } : {}) };
  }
  const error = typeof rec.error === 'string' && rec.error.trim() ? rec.error.trim() : undefined;
  if (rec.reason === 'not-mirrored') {
    return { ok: false, reason: 'not-mirrored' };
  }
  if (rec.reason === 'apply-failed') {
    return { ok: false, reason: 'apply-failed', ...(error ? { error } : {}) };
  }
  if (rec.reason === 'probe-failed') {
    return { ok: false, reason: 'probe-failed', ...(error ? { error } : {}) };
  }
  return { ok: false, reason: 'probe-failed', error: error ?? 'Unexpected Windows unmirror response' };
}

export function parseWinRestoreOutput(stdout: string): TempRestoreResult {
  const rec = extractLastJsonObject(stdout);
  if (!rec) {
    return { ok: false, restored: false, reason: 'apply-failed', error: 'Empty or non-JSON Windows restore output' };
  }
  if (rec.ok === true) {
    if (rec.restored === true) {
      return { ok: true, restored: true };
    }
    if (rec.restored === false && rec.reason === 'external-unplugged') {
      return { ok: true, restored: false, reason: 'external-unplugged' };
    }
  }
  const error = typeof rec.error === 'string' && rec.error.trim() ? rec.error.trim() : undefined;
  return {
    ok: false,
    restored: false,
    reason: 'apply-failed',
    error: error ?? 'Unexpected Windows restore response',
  };
}

// ── Atomic Crash-Recovery Journal ────────────────────────────────────────────

export function resolveTempUnmirrorJournalPath(filePath?: string): string | null {
  if (typeof filePath === 'string') {
    const trimmed = filePath.trim();
    if (!trimmed || /[\x00-\x1f]/.test(trimmed)) return null;
    return trimmed;
  }
  const userData = readElectronUserDataDir();
  if (!userData || /[\x00-\x1f]/.test(userData)) return null;
  return joinPlatformPath(userData, TEMP_UNMIRROR_JOURNAL_FILENAME);
}

export function validateTempUnmirrorSession(raw: unknown): TempUnmirrorSession | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (rec.version !== 1) return null;
  if (rec.platform !== 'darwin' && rec.platform !== 'win32') return null;
  if (typeof rec.createdAt !== 'number' || !Number.isFinite(rec.createdAt) || rec.createdAt <= 0) {
    return null;
  }

  let preferredStageDisplayId: number | null | undefined;
  if (rec.preferredStageDisplayId !== undefined) {
    if (rec.preferredStageDisplayId === null) {
      preferredStageDisplayId = null;
    } else if (isPositiveSafeInt(rec.preferredStageDisplayId)) {
      preferredStageDisplayId = rec.preferredStageDisplayId;
    } else {
      return null;
    }
  }

  let preferredSpeakerDisplayId: number | null | undefined;
  if (rec.preferredSpeakerDisplayId !== undefined) {
    if (rec.preferredSpeakerDisplayId === null) {
      preferredSpeakerDisplayId = null;
    } else if (isPositiveSafeInt(rec.preferredSpeakerDisplayId)) {
      preferredSpeakerDisplayId = rec.preferredSpeakerDisplayId;
    } else {
      return null;
    }
  }

  if (rec.platform === 'darwin') {
    const macPairs = normalizeMacMirrorPairs(rec.macPairs);
    if (!macPairs) return null;
    return {
      version: 1,
      platform: 'darwin',
      createdAt: rec.createdAt,
      macPairs,
      ...(preferredStageDisplayId !== undefined ? { preferredStageDisplayId } : {}),
      ...(preferredSpeakerDisplayId !== undefined ? { preferredSpeakerDisplayId } : {}),
    };
  }

  if (rec.winPreviousTopology !== 'clone') return null;
  return {
    version: 1,
    platform: 'win32',
    createdAt: rec.createdAt,
    winPreviousTopology: 'clone',
    ...(preferredStageDisplayId !== undefined ? { preferredStageDisplayId } : {}),
    ...(preferredSpeakerDisplayId !== undefined ? { preferredSpeakerDisplayId } : {}),
  };
}

export function saveTempUnmirrorJournal(session: TempUnmirrorSession, filePath?: string): void {
  const validated = validateTempUnmirrorSession(session);
  if (!validated) {
    throw new Error('Cannot save invalid TempUnmirrorSession');
  }
  const target = resolveTempUnmirrorJournalPath(filePath);
  if (!target) return;

  const dir = path.dirname(target);
  if (dir && dir !== '.') {
    mkdirSync(dir, { recursive: true });
  }
  const tmp = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(validated, null, 2), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, target);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // ignore temp cleanup failure
    }
    throw err;
  }
}

export function loadTempUnmirrorJournal(filePath?: string): TempUnmirrorSession | null {
  const target = resolveTempUnmirrorJournalPath(filePath);
  if (!target) return null;
  try {
    const stat = statSync(target);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_JOURNAL_BYTES) {
      return null;
    }
    const rawText = readFileSync(target, 'utf8');
    const parsed = JSON.parse(rawText) as unknown;
    return validateTempUnmirrorSession(parsed);
  } catch {
    return null;
  }
}

export function clearTempUnmirrorJournal(filePath?: string): void {
  const target = resolveTempUnmirrorJournalPath(filePath);
  if (!target) return;
  try {
    unlinkSync(target);
  } catch {
    // ignore ENOENT or cleanup errors
  }
}

// ── High-Level Switcher & Singletons ─────────────────────────────────────────

function execSwitchCommand(
  execFileImpl: ExecFileLike,
  cmd: DisplayMirrorSwitchCommand,
  timeout: number,
): Promise<{ err: Error | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    try {
      execFileImpl(
        cmd.bin,
        cmd.args,
        {
          timeout,
          maxBuffer: 4 * 1024 * 1024,
          ...(cmd.windowsHide ? { windowsHide: true } : {}),
          ...(cmd.env ? { env: cmd.env } : {}),
        },
        (err, stdout, stderr) => {
          resolve({
            err: err ?? null,
            stdout: typeof stdout === 'string' ? stdout : '',
            stderr: typeof stderr === 'string' ? stderr : '',
          });
        },
      );
    } catch (syncErr) {
      resolve({
        err: syncErr instanceof Error ? syncErr : new Error(String(syncErr)),
        stdout: '',
        stderr: '',
      });
    }
  });
}

function formatExecFailure(err: Error, stderr: string): string {
  const detail = stderr.trim();
  if (detail) return `${err.message}: ${detail}`;
  return err.message || String(err);
}

export function createDisplayMirrorSwitcher(opts?: DisplayMirrorSwitcherOptions): DisplayMirrorSwitcher {
  const execFileImpl: ExecFileLike = opts?.execFileImpl ?? (execFile as unknown as ExecFileLike);
  const journalPath = opts?.journalPath;
  const cacheDir = opts?.cacheDir;
  const now = opts?.now ?? (() => Date.now());
  const getPlatform = (): NodeJS.Platform => opts?.platform ?? process.platform;

  const unmirrorTemporarily = async (): Promise<TempUnmirrorResult> => {
    const platform = getPlatform();
    if (platform !== 'darwin' && platform !== 'win32') {
      return { ok: false, reason: 'unsupported-platform' };
    }

    if (platform === 'darwin') {
      const cmd = getMacUnmirrorCommand();
      const { err, stdout, stderr } = await execSwitchCommand(execFileImpl, cmd, MAC_SWITCH_TIMEOUT_MS);
      if (err) {
        // Preserve structured failure JSON if the script emitted one before exiting non-zero;
        // ignore non-JSON banners/warnings so the real err/stderr is never swallowed.
        const jsonRec = extractLastJsonObject(stdout);
        if (jsonRec && jsonRec.ok === false) {
          const parsed = parseMacUnmirrorOutput(stdout);
          const scriptError =
            typeof jsonRec.error === 'string' && jsonRec.error.trim() ? jsonRec.error.trim() : undefined;
          return {
            ok: false,
            reason: parsed.reason ?? 'probe-failed',
            error: scriptError ?? formatExecFailure(err, stderr),
          };
        }
        return { ok: false, reason: 'probe-failed', error: formatExecFailure(err, stderr) };
      }

      const parsed = parseMacUnmirrorOutput(stdout);
      if (!parsed.ok || !parsed.pairs || parsed.pairs.length === 0) {
        return {
          ok: false,
          reason: parsed.reason ?? 'probe-failed',
          ...(parsed.error ? { error: parsed.error } : {}),
        };
      }

      const session: TempUnmirrorSession = {
        version: 1,
        platform: 'darwin',
        createdAt: now(),
        macPairs: parsed.pairs,
        preferredStageDisplayId: parsed.preferredStageDisplayId ?? null,
        preferredSpeakerDisplayId: parsed.preferredSpeakerDisplayId ?? null,
      };
      try {
        saveTempUnmirrorJournal(session, journalPath);
      } catch {
        // Do not lose the in-memory session if the journal directory is temporarily unwritable.
      }
      return { ok: true, session };
    }

    const cmd = getWinUnmirrorCommand(cacheDir);
    const { err, stdout, stderr } = await execSwitchCommand(execFileImpl, cmd, WIN_SWITCH_TIMEOUT_MS);
    if (err) {
      const jsonRec = extractLastJsonObject(stdout);
      if (jsonRec && jsonRec.ok === false) {
        const parsed = parseWinUnmirrorOutput(stdout);
        const scriptError =
          typeof jsonRec.error === 'string' && jsonRec.error.trim() ? jsonRec.error.trim() : undefined;
        return {
          ok: false,
          reason: parsed.reason ?? 'probe-failed',
          error: scriptError ?? formatExecFailure(err, stderr),
        };
      }
      return { ok: false, reason: 'probe-failed', error: formatExecFailure(err, stderr) };
    }

    const parsed = parseWinUnmirrorOutput(stdout);
    if (!parsed.ok) {
      return {
        ok: false,
        reason: parsed.reason ?? 'probe-failed',
        ...(parsed.error ? { error: parsed.error } : {}),
      };
    }

    const session: TempUnmirrorSession = {
      version: 1,
      platform: 'win32',
      createdAt: now(),
      winPreviousTopology: 'clone',
    };
    try {
      saveTempUnmirrorJournal(session, journalPath);
    } catch {
      // Keep the in-memory session so normal exit can still restore mirroring.
    }
    return { ok: true, session };
  };

  const restoreMirrored = async (session?: TempUnmirrorSession | null): Promise<TempRestoreResult> => {
    const platform = getPlatform();
    if (platform !== 'darwin' && platform !== 'win32') {
      return { ok: false, restored: false, reason: 'unsupported-platform' };
    }

    const activeSession = session ? validateTempUnmirrorSession(session) : loadTempUnmirrorJournal(journalPath);
    if (!activeSession) {
      return { ok: true, restored: false, reason: 'no-session' };
    }

    if (activeSession.platform !== platform) {
      clearTempUnmirrorJournal(journalPath);
      return {
        ok: false,
        restored: false,
        reason: 'unsupported-platform',
        error: `Session platform ${activeSession.platform} does not match current platform ${platform}`,
      };
    }

    let res: TempRestoreResult;
    if (platform === 'darwin') {
      const pairs = activeSession.macPairs;
      if (!pairs || pairs.length === 0) {
        res = { ok: true, restored: false, reason: 'no-session' };
      } else {
        const cmd = getMacRestoreMirrorCommand(pairs);
        const { err, stdout, stderr } = await execSwitchCommand(execFileImpl, cmd, MAC_SWITCH_TIMEOUT_MS);
        if (err) {
          const jsonRec = extractLastJsonObject(stdout);
          if (jsonRec && jsonRec.ok === false) {
            const scriptError =
              typeof jsonRec.error === 'string' && jsonRec.error.trim() ? jsonRec.error.trim() : undefined;
            res = {
              ok: false,
              restored: false,
              reason: 'apply-failed',
              error: scriptError ?? formatExecFailure(err, stderr),
            };
          } else {
            res = {
              ok: false,
              restored: false,
              reason: 'apply-failed',
              error: formatExecFailure(err, stderr),
            };
          }
        } else {
          res = parseMacRestoreOutput(stdout);
        }
      }
    } else {
      const cmd = getWinRestoreMirrorCommand(cacheDir);
      const { err, stdout, stderr } = await execSwitchCommand(execFileImpl, cmd, WIN_SWITCH_TIMEOUT_MS);
      if (err) {
        const jsonRec = extractLastJsonObject(stdout);
        if (jsonRec && jsonRec.ok === false) {
          const scriptError =
            typeof jsonRec.error === 'string' && jsonRec.error.trim() ? jsonRec.error.trim() : undefined;
          res = {
            ok: false,
            restored: false,
            reason: 'apply-failed',
            error: scriptError ?? formatExecFailure(err, stderr),
          };
        } else {
          res = {
            ok: false,
            restored: false,
            reason: 'apply-failed',
            error: formatExecFailure(err, stderr),
          };
        }
      } else {
        res = parseWinRestoreOutput(stdout);
      }
    }

    // Only clear the crash-recovery journal when restore succeeded (restored / external-unplugged /
    // no-session). On live apply-failed, preserve the journal on disk so retry or next-startup
    // recovery still has the exact mirror pairs. (`recoverStaleSessionOnStartup` still clears the
    // journal unconditionally in its own `finally` block so startup never loops.)
    if (res.ok) {
      clearTempUnmirrorJournal(journalPath);
    }
    return res;
  };

  const recoverStaleSessionOnStartup = async (): Promise<TempRestoreResult | null> => {
    const target = resolveTempUnmirrorJournalPath(journalPath);
    const staleSession = loadTempUnmirrorJournal(journalPath);
    if (!staleSession) {
      // Remove any lingering corrupt/empty journal file so it cannot persist across launches.
      if (target && existsSync(target)) {
        clearTempUnmirrorJournal(journalPath);
      }
      return null;
    }

    try {
      return await restoreMirrored(staleSession);
    } finally {
      clearTempUnmirrorJournal(journalPath);
    }
  };

  return {
    unmirrorTemporarily,
    restoreMirrored,
    recoverStaleSessionOnStartup,
  };
}

const defaultDisplayMirrorSwitcher = createDisplayMirrorSwitcher();

export function unmirrorDisplaysTemporarily(): Promise<TempUnmirrorResult> {
  return defaultDisplayMirrorSwitcher.unmirrorTemporarily();
}

export function restoreTemporarilyUnmirroredDisplays(
  session?: TempUnmirrorSession | null,
): Promise<TempRestoreResult> {
  return defaultDisplayMirrorSwitcher.restoreMirrored(session);
}

export function recoverStaleTempUnmirrorOnStartup(): Promise<TempRestoreResult | null> {
  return defaultDisplayMirrorSwitcher.recoverStaleSessionOnStartup();
}
