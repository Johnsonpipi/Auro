import { execFile } from 'child_process';
import { createHash } from 'crypto';
import { app, Display, screen } from 'electron';
import * as path from 'path';

export type DisplayMirrorProbe = 'mirrored' | 'extended' | 'unknown';
export type DisplayChangeKind = 'startup' | 'display-added' | 'display-removed' | 'display-metrics-changed';
export type MirrorProbeStatus = 'ok' | 'unknown';

export interface DisplayTopologyItem {
  id: number;
  label: string;
  bounds: { x: number; y: number; width: number; height: number };
  workArea: { x: number; y: number; width: number; height: number };
  scaleFactor: number;
  internal: boolean;
  primary: boolean;
  isMirrored: boolean;
  mirrorCount: number; // 1 = unmirrored independent screen; >=2 = mirror set
}

export interface DisplayTopologySnapshot {
  probeStatus: MirrorProbeStatus;
  displays: DisplayTopologyItem[];
  mirroredDisplayIds: number[];
  safeDisplayIds: number[];
  fingerprint: string;
}

export type TopologyFingerprintInput = Pick<
  DisplayTopologyItem,
  'id' | 'label' | 'bounds' | 'internal' | 'isMirrored' | 'mirrorCount'
>;

export function buildTopologyFingerprint(displays: readonly TopologyFingerprintInput[]): string {
  const descriptors = displays
    .map((d) => {
      const label = (typeof d.label === 'string' ? d.label : '')
        .trim()
        .replace(/\s+/g, ' ')
        .toLowerCase();
      const width = Math.round(Number.isFinite(d.bounds?.width) ? d.bounds.width : 0);
      const height = Math.round(Number.isFinite(d.bounds?.height) ? d.bounds.height : 0);
      const internal = d.internal ? '1' : '0';
      const mirrored = d.isMirrored ? '1' : '0';
      const mirrorCount = d.isMirrored
        ? Math.max(2, Math.round(Number.isFinite(d.mirrorCount) ? d.mirrorCount : 2))
        : 1;
      return `${label}|${width}x${height}|${internal}|${mirrored}|${mirrorCount}`;
    })
    .sort();
  return createHash('sha256')
    .update(`auro-topology-v1:${descriptors.join('||')}`)
    .digest('hex')
    .slice(0, 16);
}

export interface DisplayChangeAction {
  optimisticHide: boolean;
  debounceMs: number;
}

export function classifyDisplayChange(
  kind: DisplayChangeKind,
  changedMetrics?: readonly string[],
): DisplayChangeAction {
  if (kind === 'display-added' || kind === 'display-removed') {
    return { optimisticHide: true, debounceMs: 0 };
  }
  if (kind === 'display-metrics-changed') {
    const metrics = Array.isArray(changedMetrics) ? changedMetrics : [];
    const hasTopologyRisk =
      metrics.length === 0 ||
      metrics.includes('bounds') ||
      metrics.includes('scaleFactor');
    return hasTopologyRisk
      ? { optimisticHide: true, debounceMs: 0 }
      : { optimisticHide: false, debounceMs: 300 };
  }
  return { optimisticHide: false, debounceMs: 0 };
}

export function resolveMirrorFuseState(
  enabled: boolean,
  currentFused: boolean,
  probe: DisplayMirrorProbe,
  suspectMirrored = false,
): boolean {
  if (!enabled) return false;
  if (probe === 'mirrored') return true;
  if (probe === 'extended') return false;
  if (suspectMirrored) return true;
  return currentFused;
}

export function hasOverlappingDisplayBounds(displays: readonly Display[]): boolean {
  if (displays.length < 2) return false;
  for (let i = 0; i < displays.length; i += 1) {
    const a = displays[i]?.bounds;
    if (!a) continue;
    for (let j = i + 1; j < displays.length; j += 1) {
      const b = displays[j]?.bounds;
      if (!b) continue;
      if (a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height) {
        return true;
      }
    }
  }
  return false;
}

// The built-in screen is where the webcam is, and the one the audience never sees in extended mode.
export function findInternalDisplay(): Display {
  return screen.getAllDisplays().find((d) => d.internal) ?? screen.getPrimaryDisplay();
}

function hasMirroredNode(node: unknown): boolean {
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some((item) => hasMirroredNode(item));
  const rec = node as Record<string, unknown>;
  const mirrorVal = rec.spdisplays_mirror;
  if (typeof mirrorVal === 'string' && /spdisplays_on|^on$/i.test(mirrorVal.trim())) {
    return true;
  }
  return Object.values(rec).some((v) => hasMirroredNode(v));
}

// Locale-independent parser for `system_profiler SPDisplaysDataType -json` (with plain-text fallback).
export function parseSystemProfilerMirrored(stdout: string): boolean {
  const trimmed = stdout.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return hasMirroredNode(JSON.parse(trimmed));
    } catch {
      // fall through to text regex
    }
  }
  return /Mirror:\s*On/i.test(trimmed);
}

export const SYSTEM_PROFILER_BIN = '/usr/sbin/system_profiler';
export const OSASCRIPT_BIN = '/usr/bin/osascript';
export const WINDOWS_POWERSHELL_BIN = 'powershell.exe';

// macOS CoreGraphics per-display mirror topology probe executed via built-in `/usr/bin/osascript -l JavaScript`.
// Queries online & active display lists and checks CGDisplayIsInMirrorSet / CGDisplayMirrorsDisplay /
// CGDisplayPrimaryDisplay / CGDisplayIsBuiltin so Auro knows exactly which logical display is in a
// mirror set (and how many physical displays share that set) vs which extended displays are safe.
export const MAC_CG_TOPOLOGY_PROBE_SCRIPT = `function run(argv) {
  try {
    ObjC.import("CoreGraphics");
    ObjC.import("Foundation");
    ObjC.bindFunction("CGGetOnlineDisplayList", ["int", ["unsigned int", "void *", "void *"]]);
    ObjC.bindFunction("CGGetActiveDisplayList", ["int", ["unsigned int", "void *", "void *"]]);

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

    function getDisplayList(fn) {
      var countData = $.NSMutableData.dataWithLength(4);
      var err = fn(0, null, countData.mutableBytes);
      if (err !== 0) return { err: err, ids: [] };
      var total = decodeU32LE(ObjC.unwrap(countData.base64EncodedStringWithOptions(0)), 1)[0] || 0;
      if (total === 0) return { err: 0, ids: [] };
      var cap = Math.max(total + 4, 32);
      var idsData = $.NSMutableData.dataWithLength(cap * 4);
      var actualData = $.NSMutableData.dataWithLength(4);
      err = fn(cap, idsData.mutableBytes, actualData.mutableBytes);
      if (err !== 0) return { err: err, ids: [] };
      var actual = decodeU32LE(ObjC.unwrap(actualData.base64EncodedStringWithOptions(0)), 1)[0] || 0;
      return { err: 0, ids: decodeU32LE(ObjC.unwrap(idsData.base64EncodedStringWithOptions(0)), actual) };
    }

    var online = getDisplayList($.CGGetOnlineDisplayList);
    if (online.err !== 0) {
      return JSON.stringify({ ok: false, error: "CGGetOnlineDisplayList failed: " + online.err });
    }
    var active = getDisplayList($.CGGetActiveDisplayList);
    if (active.err !== 0) {
      return JSON.stringify({ ok: false, error: "CGGetActiveDisplayList failed: " + active.err });
    }

    var onlineSet = {};
    var membersByPrimary = {};
    for (var i = 0; i < online.ids.length; i++) {
      var oid = online.ids[i];
      onlineSet[oid] = true;
      var mirrors = Number($.CGDisplayMirrorsDisplay(oid)) >>> 0;
      var prim = Number($.CGDisplayPrimaryDisplay(oid)) >>> 0;
      var groupPrimary = mirrors !== 0 ? mirrors : (prim !== 0 ? prim : oid);
      if (!membersByPrimary[groupPrimary]) membersByPrimary[groupPrimary] = {};
      membersByPrimary[groupPrimary][oid] = true;
      membersByPrimary[groupPrimary][groupPrimary] = true;
    }

    var targetIds = [];
    var seen = {};
    if (argv && argv.length > 0) {
      for (var a = 0; a < argv.length; a++) {
        var parsed = Number(argv[a]);
        if (Number.isFinite(parsed) && parsed > 0 && Math.floor(parsed) === parsed && !seen[parsed]) {
          seen[parsed] = true;
          targetIds.push(parsed >>> 0);
        }
      }
    }
    if (targetIds.length === 0) {
      for (var k = 0; k < active.ids.length; k++) {
        var aid = active.ids[k];
        if (!seen[aid]) {
          seen[aid] = true;
          targetIds.push(aid);
        }
      }
    }
    if (targetIds.length === 0) {
      ObjC.import("AppKit");
      var screens = $.NSScreen.screens;
      var sCount = screens.count;
      for (var s = 0; s < sCount; s++) {
        var num = screens.objectAtIndex(s).deviceDescription.objectForKey($("NSScreenNumber"));
        var sid = Number(ObjC.unwrap(num)) >>> 0;
        if (sid > 0 && !seen[sid]) {
          seen[sid] = true;
          targetIds.push(sid);
        }
      }
    }

    var displays = [];
    for (var t = 0; t < targetIds.length; t++) {
      var id = targetIds[t];
      if (!onlineSet[id]) continue;
      var inMirror = Boolean($.CGDisplayIsInMirrorSet(id));
      var mirrorsId = Number($.CGDisplayMirrorsDisplay(id)) >>> 0;
      var primId = Number($.CGDisplayPrimaryDisplay(id)) >>> 0;
      var primaryId = mirrorsId !== 0 ? mirrorsId : (primId !== 0 ? primId : id);
      var builtin = Boolean($.CGDisplayIsBuiltin(id));
      var groupMap = membersByPrimary[primaryId];
      var groupSize = groupMap ? Object.keys(groupMap).length : 1;
      var isMirrored = inMirror || mirrorsId !== 0 || groupSize > 1;
      var mirrorCount = isMirrored ? Math.max(2, groupSize) : 1;
      displays.push({
        id: id,
        isMirrored: isMirrored,
        mirrorCount: mirrorCount,
        primaryId: primaryId,
        builtin: builtin
      });
    }

    return JSON.stringify({ ok: true, displays: displays });
  } catch (e) {
    return JSON.stringify({ ok: false, error: String(e) });
  }
}`;

export function getMacTopologyProbeCommand(displayIds?: readonly number[]): MirrorProbeCommand {
  const idArgs = (displayIds ?? [])
    .filter((id) => typeof id === 'number' && Number.isSafeInteger(id) && id > 0)
    .map((id) => String(id));
  return {
    bin: OSASCRIPT_BIN,
    args: idArgs.length > 0
      ? ['-l', 'JavaScript', '-e', MAC_CG_TOPOLOGY_PROBE_SCRIPT, '--', ...idArgs]
      : ['-l', 'JavaScript', '-e', MAC_CG_TOPOLOGY_PROBE_SCRIPT],
  };
}

// Win32 QueryDisplayConfig C# probe source.
// 1. Queries QDC_DATABASE_CURRENT (0x4) to check DISPLAYCONFIG_TOPOLOGY_CLONE (0x2).
// 2. Queries QDC_ONLY_ACTIVE_PATHS (0x2, currentTopologyId = IntPtr.Zero), detects any two active
//    paths sharing the same (sourceInfo.adapterId, sourceInfo.id), and extracts each source's
//    DISPLAYCONFIG_SOURCE_MODE (x, y, width, height, pathCount) for per-display attribution.
const WINDOWS_MIRROR_PROBE_CSHARP = `using System;
using System.Collections.Generic;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;

public static class AuroDisplayProbe {
  private const uint QDC_ONLY_ACTIVE_PATHS = 0x00000002;
  private const uint QDC_DATABASE_CURRENT = 0x00000004;
  private const uint DISPLAYCONFIG_PATH_ACTIVE = 0x00000001;
  private const uint DISPLAYCONFIG_TOPOLOGY_CLONE = 0x00000002;
  private const uint DISPLAYCONFIG_MODE_INFO_TYPE_SOURCE = 1;
  private const uint DISPLAYCONFIG_PATH_MODE_IDX_INVALID = 0xffffffff;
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
    [FieldOffset(16)] public uint sourceWidth;
    [FieldOffset(20)] public uint sourceHeight;
    [FieldOffset(24)] public uint sourcePixelFormat;
    [FieldOffset(28)] public int sourcePosX;
    [FieldOffset(32)] public int sourcePosY;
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

  public static string ProbeJson() {
    uint topology = 0;
    for (int attempt = 0; attempt < 3; attempt++) {
      uint dbPaths = 0, dbModes = 0;
      int sz = GetDisplayConfigBufferSizes(QDC_DATABASE_CURRENT, out dbPaths, out dbModes);
      if (sz != ERROR_SUCCESS) break;
      var pArr = new DISPLAYCONFIG_PATH_INFO[Math.Max(1u, dbPaths)];
      var mArr = new DISPLAYCONFIG_MODE_INFO[Math.Max(1u, dbModes)];
      int qr = QueryDisplayConfigWithTopology(QDC_DATABASE_CURRENT, ref dbPaths, pArr, ref dbModes, mArr, out topology);
      if (qr == ERROR_SUCCESS) break;
      if (qr != ERROR_INSUFFICIENT_BUFFER) { topology = 0; break; }
    }

    DISPLAYCONFIG_PATH_INFO[] activeArr = null;
    DISPLAYCONFIG_MODE_INFO[] activeModes = null;
    uint activeCount = 0;
    uint activeModeCount = 0;
    int lastErr = ERROR_SUCCESS;
    for (int attempt = 0; attempt < 3; attempt++) {
      uint pCount = 0, mCount = 0;
      lastErr = GetDisplayConfigBufferSizes(QDC_ONLY_ACTIVE_PATHS, out pCount, out mCount);
      if (lastErr != ERROR_SUCCESS) break;
      var pArr = new DISPLAYCONFIG_PATH_INFO[Math.Max(1u, pCount)];
      var mArr = new DISPLAYCONFIG_MODE_INFO[Math.Max(1u, mCount)];
      lastErr = QueryDisplayConfig(QDC_ONLY_ACTIVE_PATHS, ref pCount, pArr, ref mCount, mArr, IntPtr.Zero);
      if (lastErr == ERROR_SUCCESS) {
        activeArr = pArr;
        activeModes = mArr;
        activeCount = pCount;
        activeModeCount = mCount;
        break;
      }
      if (lastErr != ERROR_INSUFFICIENT_BUFFER) break;
    }

    if (lastErr != ERROR_SUCCESS || activeArr == null) {
      if (topology == DISPLAYCONFIG_TOPOLOGY_CLONE) {
        return "{\\"mirrored\\":true,\\"topology\\":2,\\"activePaths\\":0,\\"duplicateSources\\":0,\\"sources\\":[]}";
      }
      return "{\\"error\\":\\"QueryDisplayConfig failed: " + lastErr.ToString(CultureInfo.InvariantCulture) + "\\"}";
    }

    var counts = new Dictionary<string, int>();
    var sourceOrder = new List<string>();
    var sourceModes = new Dictionary<string, DISPLAYCONFIG_MODE_INFO>();
    int activePaths = 0;
    for (int i = 0; i < activeCount && i < activeArr.Length; i++) {
      var p = activeArr[i];
      if ((p.flags & DISPLAYCONFIG_PATH_ACTIVE) == 0) continue;
      activePaths++;
      string key = p.sourceInfo.adapterId.HighPart.ToString(CultureInfo.InvariantCulture) + ":" +
        p.sourceInfo.adapterId.LowPart.ToString(CultureInfo.InvariantCulture) + ":" +
        p.sourceInfo.id.ToString(CultureInfo.InvariantCulture);
      int cur;
      if (!counts.TryGetValue(key, out cur)) {
        sourceOrder.Add(key);
      }
      counts[key] = cur + 1;
      if (!sourceModes.ContainsKey(key) && activeModes != null) {
        uint idx = p.sourceInfo.modeInfoIdx;
        if (idx != DISPLAYCONFIG_PATH_MODE_IDX_INVALID && idx < activeModeCount && idx < (uint)activeModes.Length) {
          var mode = activeModes[idx];
          if (mode.infoType == DISPLAYCONFIG_MODE_INFO_TYPE_SOURCE) {
            sourceModes[key] = mode;
          }
        }
        if (!sourceModes.ContainsKey(key)) {
          for (uint j = 0; j < activeModeCount && j < (uint)activeModes.Length; j++) {
            var mode = activeModes[j];
            if (mode.infoType == DISPLAYCONFIG_MODE_INFO_TYPE_SOURCE &&
                mode.id == p.sourceInfo.id &&
                mode.adapterId.LowPart == p.sourceInfo.adapterId.LowPart &&
                mode.adapterId.HighPart == p.sourceInfo.adapterId.HighPart) {
              sourceModes[key] = mode;
              break;
            }
          }
        }
      }
    }

    int dupSources = 0;
    foreach (var kv in counts) {
      if (kv.Value > 1) dupSources++;
    }
    bool mirrored = (topology == DISPLAYCONFIG_TOPOLOGY_CLONE) || (dupSources > 0);
    var sb = new StringBuilder();
    sb.Append("{\\"mirrored\\":");
    sb.Append(mirrored ? "true" : "false");
    sb.Append(",\\"topology\\":");
    sb.Append(topology.ToString(CultureInfo.InvariantCulture));
    sb.Append(",\\"activePaths\\":");
    sb.Append(activePaths.ToString(CultureInfo.InvariantCulture));
    sb.Append(",\\"duplicateSources\\":");
    sb.Append(dupSources.ToString(CultureInfo.InvariantCulture));
    sb.Append(",\\"sources\\":[");
    bool firstSrc = true;
    for (int i = 0; i < sourceOrder.Count; i++) {
      string key = sourceOrder[i];
      DISPLAYCONFIG_MODE_INFO m;
      if (!sourceModes.TryGetValue(key, out m)) continue;
      if (m.sourceWidth == 0 || m.sourceHeight == 0) continue;
      if (!firstSrc) sb.Append(",");
      firstSrc = false;
      sb.Append("{\\"x\\":");
      sb.Append(m.sourcePosX.ToString(CultureInfo.InvariantCulture));
      sb.Append(",\\"y\\":");
      sb.Append(m.sourcePosY.ToString(CultureInfo.InvariantCulture));
      sb.Append(",\\"width\\":");
      sb.Append(m.sourceWidth.ToString(CultureInfo.InvariantCulture));
      sb.Append(",\\"height\\":");
      sb.Append(m.sourceHeight.ToString(CultureInfo.InvariantCulture));
      sb.Append(",\\"pathCount\\":");
      sb.Append(counts[key].ToString(CultureInfo.InvariantCulture));
      sb.Append("}");
    }
    sb.Append("]}");
    return sb.ToString();
  }
}`;

export const WINDOWS_MIRROR_PROBE_HASH = createHash('sha256')
  .update(WINDOWS_MIRROR_PROBE_CSHARP)
  .digest('hex')
  .slice(0, 12);

// Reuses a content-hashed precompiled probe assembly inside the user's private userData cache
// directory so Windows probes skip invoking csc.exe (1.5-4s) after the first compile, with safe
// fallback to in-memory compilation if the cache path is unavailable or unreadable.
export const WINDOWS_MIRROR_PROBE_SCRIPT = `$ErrorActionPreference = 'Stop'
$dllPath = $env:AURO_DISPLAY_PROBE_DLL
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
${WINDOWS_MIRROR_PROBE_CSHARP}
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
      if ('AuroDisplayProbe' -as [type]) {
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
  if (-not $loaded -and -not ('AuroDisplayProbe' -as [type])) {
    Add-Type -TypeDefinition $src -ErrorAction Stop
  }
}
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
[AuroDisplayProbe]::ProbeJson()
`;

export function resolveWindowsMirrorProbeDllPath(cacheDir?: string): string | null {
  let baseDir = typeof cacheDir === 'string' && cacheDir.trim() ? cacheDir.trim() : '';
  if (!baseDir) {
    try {
      if (app && typeof app.getPath === 'function') {
        const userData = app.getPath('userData');
        if (typeof userData === 'string' && userData.trim()) {
          const joinUser = userData.includes('\\') || /^[a-zA-Z]:/.test(userData) ? path.win32.join : path.join;
          baseDir = joinUser(userData.trim(), 'cache', 'display-probe');
        }
      }
    } catch {
      baseDir = '';
    }
  }
  if (!baseDir || /[\x00-\x1f]/.test(baseDir)) return null;
  const joinFn = baseDir.includes('\\') || /^[a-zA-Z]:/.test(baseDir) ? path.win32.join : path.join;
  return joinFn(baseDir, `auro-display-probe-${WINDOWS_MIRROR_PROBE_HASH}.dll`);
}

export function parseWindowsMirrorProbeOutput(stdout: string): DisplayMirrorProbe {
  const trimmed = stdout.trim();
  if (!trimmed) return 'unknown';

  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const candidate = lines.length > 0 ? lines[lines.length - 1] : trimmed;

  if (candidate.startsWith('{') && candidate.endsWith('}')) {
    try {
      const parsed = JSON.parse(candidate) as Record<string, unknown>;
      if (parsed.error) return 'unknown';
      if (parsed.mirrored === true) return 'mirrored';
      if (parsed.topology === 2) return 'mirrored';
      if (typeof parsed.duplicateSources === 'number' && parsed.duplicateSources > 0) {
        return 'mirrored';
      }
      if (Array.isArray(parsed.paths)) {
        const seen = new Set<string>();
        for (const item of parsed.paths) {
          if (!item || typeof item !== 'object') continue;
          const rec = item as Record<string, unknown>;
          const key = `${String(rec.adapterId ?? '')}:${String(rec.sourceId ?? '')}`;
          if (seen.has(key)) return 'mirrored';
          seen.add(key);
        }
        return 'extended';
      }
      if (parsed.mirrored === false) return 'extended';
      return 'unknown';
    } catch {
      return 'unknown';
    }
  }

  if (/^mirrored$/i.test(candidate)) return 'mirrored';
  if (/^extended$/i.test(candidate)) return 'extended';
  return 'unknown';
}

export interface MirrorProbeCommand {
  bin: string;
  args: string[];
  windowsHide?: boolean;
  env?: NodeJS.ProcessEnv;
}

export function getMirrorProbeCommand(
  platform: NodeJS.Platform = process.platform,
  opts?: { cacheDir?: string },
): MirrorProbeCommand | null {
  if (platform === 'darwin') {
    return {
      bin: SYSTEM_PROFILER_BIN,
      args: ['SPDisplaysDataType', '-json'],
    };
  }
  if (platform === 'win32') {
    const dllPath = resolveWindowsMirrorProbeDllPath(opts?.cacheDir);
    return {
      bin: WINDOWS_POWERSHELL_BIN,
      args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WINDOWS_MIRROR_PROBE_SCRIPT],
      windowsHide: true,
      ...(dllPath ? { env: { ...process.env, AURO_DISPLAY_PROBE_DLL: dllPath } } : {}),
    };
  }
  return null;
}

export type MirrorProbeRunner = () => Promise<DisplayMirrorProbe>;

export type ExecFileLike = (
  file: string,
  args: readonly string[],
  options: { timeout: number; maxBuffer: number; windowsHide?: boolean; env?: NodeJS.ProcessEnv },
  callback: (err: Error | null, stdout: string, stderr: string) => void,
) => unknown;

export function createPlatformMirrorProbeRunner(
  platform: NodeJS.Platform = process.platform,
  execFileImpl: ExecFileLike = execFile as unknown as ExecFileLike,
  opts?: { cacheDir?: string },
): MirrorProbeRunner {
  return () => {
    const cmd = getMirrorProbeCommand(platform, opts);
    if (!cmd) return Promise.resolve('unknown');
    return new Promise<DisplayMirrorProbe>((resolve) => {
      execFileImpl(
        cmd.bin,
        cmd.args,
        {
          timeout: platform === 'win32' ? 8000 : 5000,
          maxBuffer: 4 * 1024 * 1024,
          ...(cmd.windowsHide ? { windowsHide: true } : {}),
          ...(cmd.env ? { env: cmd.env } : {}),
        },
        (err, stdout) => {
          if (err || !stdout || !stdout.trim()) {
            resolve('unknown');
            return;
          }
          if (platform === 'win32') {
            resolve(parseWindowsMirrorProbeOutput(stdout));
            return;
          }
          resolve(parseSystemProfilerMirrored(stdout) ? 'mirrored' : 'extended');
        },
      );
    });
  };
}

const runDefaultPlatformMirrorProbe: MirrorProbeRunner = createPlatformMirrorProbeRunner();

// In mirror mode the projector receives the same pixels as the laptop screen, so no capture API can
// hide the HUD there. Electron does not expose mirroring, so ask system_profiler on macOS (~0.5s)
// or Win32 QueryDisplayConfig via PowerShell on Windows.
// Never SIGTERM an in-flight probe; instead, when a new caller arrives after a probe is already
// running (e.g. a display-change event fired mid-handshake), chain ONE fresh follow-up probe after
// the in-flight probe settles and return that fresh promise so post-change callers never receive a
// stale pre-change snapshot.
export function createMirrorProbeScheduler(runner: MirrorProbeRunner = runDefaultPlatformMirrorProbe): MirrorProbeRunner {
  let inFlight: Promise<DisplayMirrorProbe> | null = null;
  let followUp: Promise<DisplayMirrorProbe> | null = null;

  const startRun = (): Promise<DisplayMirrorProbe> => {
    let settled = false;
    let raw: Promise<DisplayMirrorProbe>;
    try {
      raw = Promise.resolve(runner());
    } catch {
      raw = Promise.resolve('unknown');
    }
    const p = raw
      .catch((): DisplayMirrorProbe => 'unknown')
      .finally(() => {
        settled = true;
        if (inFlight === p) inFlight = null;
      });
    if (!settled) inFlight = p;
    return p;
  };

  return () => {
    if (!inFlight) {
      return startRun();
    }
    if (!followUp) {
      const current = inFlight;
      const next = current.then(() => {
        if (followUp === next) followUp = null;
        return startRun();
      });
      followUp = next;
    }
    return followUp;
  };
}

const defaultMirrorProbe = createMirrorProbeScheduler();

export function probeDisplayMirroring(): Promise<DisplayMirrorProbe> {
  return defaultMirrorProbe();
}

export async function isAnyDisplayMirrored(): Promise<boolean> {
  return (await probeDisplayMirroring()) === 'mirrored';
}

// ── Per-display mirror topology parsing & probing ────────────────────────────

const WINDOWS_BOUNDS_TOLERANCE_PX = 4;

interface ParsedJsonLine {
  record: Record<string, unknown>;
}

function extractLastJsonObject(stdout: string): ParsedJsonLine | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { record: parsed as Record<string, unknown> };
      }
    } catch {
      // fall through to last-line check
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
        return { record: parsed as Record<string, unknown> };
      }
    } catch {
      // keep scanning upward
    }
  }
  return null;
}

function resolvePrimaryDisplayId(
  displays: readonly Display[],
  explicitPrimaryId?: number | null,
): number | null {
  if (typeof explicitPrimaryId === 'number' && displays.some((d) => d.id === explicitPrimaryId)) {
    return explicitPrimaryId;
  }
  const origin = displays.find((d) => d.bounds && d.bounds.x === 0 && d.bounds.y === 0);
  if (origin) return origin.id;
  return displays[0]?.id ?? null;
}

function normalizeRect(
  rect: { x: number; y: number; width: number; height: number } | undefined,
  fallback?: { x: number; y: number; width: number; height: number },
): { x: number; y: number; width: number; height: number } {
  const src = rect ?? fallback;
  return {
    x: typeof src?.x === 'number' && Number.isFinite(src.x) ? src.x : 0,
    y: typeof src?.y === 'number' && Number.isFinite(src.y) ? src.y : 0,
    width: typeof src?.width === 'number' && Number.isFinite(src.width) ? src.width : 0,
    height: typeof src?.height === 'number' && Number.isFinite(src.height) ? src.height : 0,
  };
}

function normalizeScaleFactor(scaleFactor: unknown): number {
  return typeof scaleFactor === 'number' && Number.isFinite(scaleFactor) && scaleFactor > 0
    ? scaleFactor
    : 1;
}

function normalizeDisplayLabel(display: Display, internal: boolean): string {
  const raw = typeof display.label === 'string' ? display.label.trim() : '';
  if (raw) return raw;
  return internal ? 'Built-in Display' : 'External Display';
}

function buildTopologySnapshotFromItems(
  probeStatus: MirrorProbeStatus,
  items: DisplayTopologyItem[],
): DisplayTopologySnapshot {
  const mirroredDisplayIds: number[] = [];
  const safeDisplayIds: number[] = [];
  for (const item of items) {
    if (probeStatus === 'unknown' || item.isMirrored) {
      mirroredDisplayIds.push(item.id);
    } else {
      safeDisplayIds.push(item.id);
    }
  }
  return {
    probeStatus,
    displays: items,
    mirroredDisplayIds,
    safeDisplayIds,
    fingerprint: buildTopologyFingerprint(items),
  };
}

export function buildFailClosedTopologySnapshot(
  displays: readonly Display[],
  opts?: { primaryDisplayId?: number | null },
): DisplayTopologySnapshot {
  const primaryId = resolvePrimaryDisplayId(displays, opts?.primaryDisplayId);
  const items: DisplayTopologyItem[] = displays.map((d) => {
    const internal = Boolean(d.internal);
    const bounds = normalizeRect(d.bounds);
    const workArea = normalizeRect(d.workArea, bounds);
    return {
      id: d.id,
      label: normalizeDisplayLabel(d, internal),
      bounds,
      workArea,
      scaleFactor: normalizeScaleFactor(d.scaleFactor),
      internal,
      primary: primaryId !== null && d.id === primaryId,
      isMirrored: true,
      mirrorCount: 2,
    };
  });
  return buildTopologySnapshotFromItems('unknown', items);
}

function buildExtendedTopologySnapshot(
  displays: readonly Display[],
  opts?: { primaryDisplayId?: number | null },
): DisplayTopologySnapshot {
  const primaryId = resolvePrimaryDisplayId(displays, opts?.primaryDisplayId);
  const items: DisplayTopologyItem[] = displays.map((d) => {
    const internal = Boolean(d.internal);
    const bounds = normalizeRect(d.bounds);
    const workArea = normalizeRect(d.workArea, bounds);
    return {
      id: d.id,
      label: normalizeDisplayLabel(d, internal),
      bounds,
      workArea,
      scaleFactor: normalizeScaleFactor(d.scaleFactor),
      internal,
      primary: primaryId !== null && d.id === primaryId,
      isMirrored: false,
      mirrorCount: 1,
    };
  });
  return buildTopologySnapshotFromItems('ok', items);
}

interface MacCgProbeEntry {
  id: number;
  isMirrored: boolean;
  mirrorCount: number;
  primaryId?: number;
  builtin?: boolean;
}

export function parseMacTopologyProbeOutput(
  stdout: string,
  displays: readonly Display[],
  opts?: { primaryDisplayId?: number | null },
): DisplayTopologySnapshot | null {
  const extracted = extractLastJsonObject(stdout);
  if (!extracted) return null;
  const parsed = extracted.record;
  if (parsed.ok !== true || !Array.isArray(parsed.displays)) return null;

  const byId = new Map<number, MacCgProbeEntry>();
  for (const rawEntry of parsed.displays) {
    if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) return null;
    const rec = rawEntry as Record<string, unknown>;
    if (
      typeof rec.id !== 'number' ||
      !Number.isFinite(rec.id) ||
      typeof rec.isMirrored !== 'boolean' ||
      typeof rec.mirrorCount !== 'number' ||
      !Number.isFinite(rec.mirrorCount)
    ) {
      return null;
    }
    byId.set(rec.id, {
      id: rec.id,
      isMirrored: rec.isMirrored,
      mirrorCount: rec.mirrorCount,
      primaryId: typeof rec.primaryId === 'number' && Number.isFinite(rec.primaryId) ? rec.primaryId : undefined,
      builtin: typeof rec.builtin === 'boolean' ? rec.builtin : undefined,
    });
  }

  if (displays.length === 0) {
    return buildTopologySnapshotFromItems('ok', []);
  }

  if (hasOverlappingDisplayBounds(displays)) {
    return buildFailClosedTopologySnapshot(displays, opts);
  }

  const primaryId = resolvePrimaryDisplayId(displays, opts?.primaryDisplayId);
  const items: DisplayTopologyItem[] = [];
  for (const d of displays) {
    const cg = byId.get(d.id);
    if (!cg) {
      // Missing display attribution (e.g. display topology changed mid-probe): caller should fall back / fail closed.
      return null;
    }
    const isMirrored = cg.isMirrored || cg.mirrorCount > 1;
    const mirrorCount = isMirrored ? Math.max(2, Math.round(cg.mirrorCount)) : 1;
    const internal = typeof d.internal === 'boolean' ? d.internal : Boolean(cg.builtin);
    const bounds = normalizeRect(d.bounds);
    const workArea = normalizeRect(d.workArea, bounds);
    items.push({
      id: d.id,
      label: normalizeDisplayLabel(d, internal),
      bounds,
      workArea,
      scaleFactor: normalizeScaleFactor(d.scaleFactor),
      internal,
      primary: primaryId !== null && d.id === primaryId,
      isMirrored,
      mirrorCount,
    });
  }

  return buildTopologySnapshotFromItems('ok', items);
}

interface WindowsSourceModeEntry {
  x: number;
  y: number;
  width: number;
  height: number;
  pathCount: number;
}

function parseWindowsSources(raw: unknown): { valid: boolean; sources: WindowsSourceModeEntry[] } {
  if (!Array.isArray(raw)) return { valid: false, sources: [] };
  const sources: WindowsSourceModeEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { valid: false, sources: [] };
    }
    const rec = item as Record<string, unknown>;
    const x = rec.x;
    const y = rec.y;
    const width = rec.width;
    const height = rec.height;
    const pathCount = rec.pathCount;
    if (
      typeof x !== 'number' || !Number.isFinite(x) ||
      typeof y !== 'number' || !Number.isFinite(y) ||
      typeof width !== 'number' || !Number.isFinite(width) || width <= 0 ||
      typeof height !== 'number' || !Number.isFinite(height) || height <= 0 ||
      typeof pathCount !== 'number' || !Number.isFinite(pathCount) || pathCount < 1
    ) {
      return { valid: false, sources: [] };
    }
    sources.push({
      x,
      y,
      width,
      height,
      pathCount: Math.max(1, Math.round(pathCount)),
    });
  }
  return { valid: true, sources };
}

function rectMatchScore(
  display: Display,
  source: WindowsSourceModeEntry,
  tolerance = WINDOWS_BOUNDS_TOLERANCE_PX,
): number | null {
  const b = display.bounds;
  if (!b) return null;
  const sf = normalizeScaleFactor(display.scaleFactor);

  const scaledDx = Math.abs(source.x - b.x * sf);
  const scaledDy = Math.abs(source.y - b.y * sf);
  const scaledDw = Math.abs(source.width - b.width * sf);
  const scaledDh = Math.abs(source.height - b.height * sf);
  const scaledOk =
    scaledDx <= tolerance && scaledDy <= tolerance && scaledDw <= tolerance && scaledDh <= tolerance;

  const dipDx = Math.abs(source.x - b.x);
  const dipDy = Math.abs(source.y - b.y);
  const dipDw = Math.abs(source.width - b.width);
  const dipDh = Math.abs(source.height - b.height);
  const dipOk = dipDx <= tolerance && dipDy <= tolerance && dipDw <= tolerance && dipDh <= tolerance;

  if (!scaledOk && !dipOk) return null;
  const scaledScore = scaledOk ? scaledDx + scaledDy + scaledDw + scaledDh : Number.POSITIVE_INFINITY;
  const dipScore = dipOk ? dipDx + dipDy + dipDw + dipDh + 0.01 : Number.POSITIVE_INFINITY;
  return Math.min(scaledScore, dipScore);
}

function sizeMatchesSource(
  display: Display,
  source: WindowsSourceModeEntry,
  tolerance = WINDOWS_BOUNDS_TOLERANCE_PX,
): boolean {
  const b = display.bounds;
  if (!b) return false;
  const sf = normalizeScaleFactor(display.scaleFactor);
  const scaledOk =
    Math.abs(source.width - b.width * sf) <= tolerance &&
    Math.abs(source.height - b.height * sf) <= tolerance;
  const dipOk =
    Math.abs(source.width - b.width) <= tolerance &&
    Math.abs(source.height - b.height) <= tolerance;
  return scaledOk || dipOk;
}

function matchWindowsDisplaysToSources(
  displays: readonly Display[],
  sources: readonly WindowsSourceModeEntry[],
): Map<number, WindowsSourceModeEntry> | null {
  const matched = new Map<number, WindowsSourceModeEntry>();
  if (displays.length === 0) return matched;
  if (sources.length < displays.length) return null;

  // Fallback when 1 logical display matches 1 source unambiguously.
  if (displays.length === 1 && sources.length === 1) {
    matched.set(0, sources[0]);
    return matched;
  }

  const usedSource = new Set<number>();

  // Pass 1: exact physical-scaled or DIP rect matches (within ±4px tolerance).
  for (let di = 0; di < displays.length; di += 1) {
    const candidates: Array<{ si: number; score: number }> = [];
    for (let si = 0; si < sources.length; si += 1) {
      if (usedSource.has(si)) continue;
      const score = rectMatchScore(displays[di], sources[si]);
      if (score !== null) {
        candidates.push({ si, score });
      }
    }
    if (candidates.length === 0) continue;
    candidates.sort((a, b) => a.score - b.score);
    const best = candidates[0];
    // Reject ambiguous overlapping sources with differing clone states.
    const tiedConflict = candidates.some(
      (c) =>
        c.si !== best.si &&
        Math.abs(c.score - best.score) <= 1 &&
        (sources[c.si].pathCount > 1) !== (sources[best.si].pathCount > 1),
    );
    if (tiedConflict) return null;
    matched.set(di, sources[best.si]);
    usedSource.add(best.si);
  }

  // Pass 2: mixed-DPI fallback for remaining unmatched displays (Win32 physical x/y offsets can differ
  // from Chromium DIP x/y offsets when monitors use heterogeneous DPI scale factors, while dimensions match).
  let progress = true;
  while (progress && matched.size < displays.length) {
    progress = false;
    const unmatchedDisplayIndices: number[] = [];
    for (let di = 0; di < displays.length; di += 1) {
      if (!matched.has(di)) unmatchedDisplayIndices.push(di);
    }
    const unmatchedSourceIndices: number[] = [];
    for (let si = 0; si < sources.length; si += 1) {
      if (!usedSource.has(si)) unmatchedSourceIndices.push(si);
    }

    if (unmatchedDisplayIndices.length === 1 && unmatchedSourceIndices.length === 1) {
      const di = unmatchedDisplayIndices[0];
      const si = unmatchedSourceIndices[0];
      if (sizeMatchesSource(displays[di], sources[si])) {
        matched.set(di, sources[si]);
        usedSource.add(si);
        progress = true;
      }
      break;
    }

    const candidatesByDisplay = new Map<number, number[]>();
    for (const di of unmatchedDisplayIndices) {
      const d = displays[di];
      const bySize = unmatchedSourceIndices.filter((si) => sizeMatchesSource(d, sources[si]));
      if (bySize.length === 1) {
        candidatesByDisplay.set(di, bySize);
      } else if (bySize.length > 1) {
        const b = d.bounds;
        const byQuadrant = bySize.filter(
          (si) => Math.sign(sources[si].x) === Math.sign(b.x) && Math.sign(sources[si].y) === Math.sign(b.y),
        );
        if (byQuadrant.length === 1) {
          candidatesByDisplay.set(di, byQuadrant);
        }
      }
    }

    const claimedCounts = new Map<number, number>();
    for (const list of candidatesByDisplay.values()) {
      for (const si of list) {
        claimedCounts.set(si, (claimedCounts.get(si) ?? 0) + 1);
      }
    }

    for (const [di, list] of candidatesByDisplay.entries()) {
      if (list.length !== 1) continue;
      const si = list[0];
      if ((claimedCounts.get(si) ?? 0) !== 1 || usedSource.has(si)) continue;
      matched.set(di, sources[si]);
      usedSource.add(si);
      progress = true;
    }
  }

  if (matched.size !== displays.length) return null;

  // Fail closed if any unattributed extra source claims to be cloned (pathCount > 1).
  for (let si = 0; si < sources.length; si += 1) {
    if (!usedSource.has(si) && sources[si].pathCount > 1) {
      return null;
    }
  }

  return matched;
}

export function parseWindowsTopologyProbeOutput(
  stdout: string,
  displays: readonly Display[],
  opts?: { primaryDisplayId?: number | null },
): DisplayTopologySnapshot | null {
  const extracted = extractLastJsonObject(stdout);
  if (!extracted) return null;
  const parsed = extracted.record;
  if (parsed.error) return null;

  const hasKnownSchema =
    typeof parsed.mirrored === 'boolean' ||
    typeof parsed.topology === 'number' ||
    typeof parsed.duplicateSources === 'number' ||
    Array.isArray(parsed.sources);
  if (!hasKnownSchema) return null;

  if (displays.length === 0) {
    return buildTopologySnapshotFromItems('ok', []);
  }

  if (hasOverlappingDisplayBounds(displays)) {
    return buildFailClosedTopologySnapshot(displays, opts);
  }

  const hasExplicitSources = parsed.sources !== undefined;
  const parsedSources = hasExplicitSources ? parseWindowsSources(parsed.sources) : { valid: false, sources: [] };
  if (hasExplicitSources && !parsedSources.valid) {
    return null;
  }
  const anySourceCloned = parsedSources.valid && parsedSources.sources.some((s) => s.pathCount > 1);
  const hasMirroredSignal =
    parsed.mirrored === true ||
    parsed.topology === 2 ||
    (typeof parsed.duplicateSources === 'number' && parsed.duplicateSources > 0) ||
    anySourceCloned;

  if (!hasMirroredSignal) {
    if (parsed.mirrored === false || (parsedSources.valid && parsedSources.sources.length >= displays.length)) {
      return buildExtendedTopologySnapshot(displays, opts);
    }
    return null;
  }

  // Mirrored/clone detected: require valid per-source attribution covering every logical display.
  if (!parsedSources.valid || parsedSources.sources.length < displays.length || !anySourceCloned) {
    return buildFailClosedTopologySnapshot(displays, opts);
  }

  const matched = matchWindowsDisplaysToSources(displays, parsedSources.sources);
  if (!matched) {
    return buildFailClosedTopologySnapshot(displays, opts);
  }

  const primaryId = resolvePrimaryDisplayId(displays, opts?.primaryDisplayId);
  let attributedMirroredCount = 0;
  const items: DisplayTopologyItem[] = displays.map((d, index) => {
    const src = matched.get(index)!;
    const isMirrored = src.pathCount > 1;
    if (isMirrored) attributedMirroredCount += 1;
    const mirrorCount = isMirrored ? Math.max(2, src.pathCount) : 1;
    const internal = Boolean(d.internal);
    const bounds = normalizeRect(d.bounds);
    const workArea = normalizeRect(d.workArea, bounds);
    return {
      id: d.id,
      label: normalizeDisplayLabel(d, internal),
      bounds,
      workArea,
      scaleFactor: normalizeScaleFactor(d.scaleFactor),
      internal,
      primary: primaryId !== null && d.id === primaryId,
      isMirrored,
      mirrorCount,
    };
  });

  if (attributedMirroredCount === 0) {
    return buildFailClosedTopologySnapshot(displays, opts);
  }

  return buildTopologySnapshotFromItems('ok', items);
}

export type TopologyProbeRunner = (
  displays: readonly Display[],
  opts?: { primaryDisplayId?: number | null },
) => Promise<DisplayTopologySnapshot>;

export type ScheduledTopologyProbe = (
  displays?: readonly Display[],
  opts?: { primaryDisplayId?: number | null },
) => Promise<DisplayTopologySnapshot>;

function execCommandOutput(
  execFileImpl: ExecFileLike,
  cmd: MirrorProbeCommand,
  timeout: number,
): Promise<{ err: Error | null; stdout: string }> {
  return new Promise((resolve) => {
    execFileImpl(
      cmd.bin,
      cmd.args,
      {
        timeout,
        maxBuffer: 4 * 1024 * 1024,
        ...(cmd.windowsHide ? { windowsHide: true } : {}),
        ...(cmd.env ? { env: cmd.env } : {}),
      },
      (err, stdout) => {
        resolve({ err, stdout: typeof stdout === 'string' ? stdout : '' });
      },
    );
  });
}

function parseSystemProfilerTopologyFallback(stdout: string): DisplayMirrorProbe {
  const trimmed = stdout.trim();
  if (!trimmed || !trimmed.startsWith('{')) return 'unknown';
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 'unknown';
    const data = (parsed as Record<string, unknown>).SPDisplaysDataType;
    if (!Array.isArray(data) || data.length === 0) return 'unknown';
    if (hasMirroredNode(data)) return 'mirrored';
    const hasDisplays = data.some(
      (gpu) =>
        gpu &&
        typeof gpu === 'object' &&
        !Array.isArray(gpu) &&
        Array.isArray((gpu as Record<string, unknown>).spdisplays_ndrvs) &&
        ((gpu as Record<string, unknown>).spdisplays_ndrvs as unknown[]).length > 0,
    );
    return hasDisplays ? 'extended' : 'unknown';
  } catch {
    return 'unknown';
  }
}

export function createPlatformTopologyProbeRunner(
  platform: NodeJS.Platform = process.platform,
  execFileImpl: ExecFileLike = execFile as unknown as ExecFileLike,
  opts?: { cacheDir?: string },
): TopologyProbeRunner {
  return async (displays: readonly Display[], runOpts?: { primaryDisplayId?: number | null }) => {
    if (displays.length === 0) {
      return buildTopologySnapshotFromItems('ok', []);
    }
    if (hasOverlappingDisplayBounds(displays)) {
      return buildFailClosedTopologySnapshot(displays, runOpts);
    }

    if (platform === 'darwin') {
      const cgCmd = getMacTopologyProbeCommand(displays.map((d) => d.id));
      const cgResult = await execCommandOutput(execFileImpl, cgCmd, 5000);
      if (!cgResult.err && cgResult.stdout.trim()) {
        const parsed = parseMacTopologyProbeOutput(cgResult.stdout, displays, runOpts);
        if (parsed) return parsed;
      }

      // Graceful fallback to system_profiler -json: strictly require valid SPDisplaysDataType JSON
      // with zero mirrored nodes to report extended; malformed/empty/mirrored/error all fail closed.
      const spCmd = getMirrorProbeCommand('darwin');
      if (!spCmd) return buildFailClosedTopologySnapshot(displays, runOpts);
      const spResult = await execCommandOutput(execFileImpl, spCmd, 5000);
      if (spResult.err || !spResult.stdout.trim()) {
        return buildFailClosedTopologySnapshot(displays, runOpts);
      }
      if (parseSystemProfilerTopologyFallback(spResult.stdout) === 'extended') {
        return buildExtendedTopologySnapshot(displays, runOpts);
      }
      return buildFailClosedTopologySnapshot(displays, runOpts);
    }

    if (platform === 'win32') {
      const winCmd = getMirrorProbeCommand('win32', opts);
      if (!winCmd) return buildFailClosedTopologySnapshot(displays, runOpts);
      const winResult = await execCommandOutput(execFileImpl, winCmd, 8000);
      if (winResult.err || !winResult.stdout.trim()) {
        return buildFailClosedTopologySnapshot(displays, runOpts);
      }
      return (
        parseWindowsTopologyProbeOutput(winResult.stdout, displays, runOpts) ??
        buildFailClosedTopologySnapshot(displays, runOpts)
      );
    }

    return buildFailClosedTopologySnapshot(displays, runOpts);
  };
}

function readScreenDisplays(): { displays: readonly Display[]; primaryDisplayId: number | null } {
  try {
    if (screen && typeof screen.getAllDisplays === 'function') {
      const displays = screen.getAllDisplays();
      const primaryDisplayId =
        typeof screen.getPrimaryDisplay === 'function' ? (screen.getPrimaryDisplay()?.id ?? null) : null;
      return { displays, primaryDisplayId };
    }
  } catch {
    // screen unavailable before app ready or outside Electron
  }
  return { displays: [], primaryDisplayId: null };
}

const runDefaultPlatformTopologyProbe: TopologyProbeRunner = createPlatformTopologyProbeRunner();

// Chains at most one fresh follow-up topology probe if display events fire mid-probe,
// never sending SIGTERM to an in-flight probe and always using the latest display list for follow-up.
export function createTopologyProbeScheduler(
  runner: TopologyProbeRunner = runDefaultPlatformTopologyProbe,
  getDefaultDisplays: () => { displays: readonly Display[]; primaryDisplayId: number | null } = readScreenDisplays,
): ScheduledTopologyProbe {
  let inFlight: Promise<DisplayTopologySnapshot> | null = null;
  let followUp: Promise<DisplayTopologySnapshot> | null = null;
  let pendingRequest: { displays?: readonly Display[]; opts?: { primaryDisplayId?: number | null } } | null = null;

  const resolveArgs = (
    explicitDisplays?: readonly Display[],
    explicitOpts?: { primaryDisplayId?: number | null },
  ): { displays: readonly Display[]; primaryDisplayId: number | null } => {
    if (explicitDisplays) {
      return {
        displays: explicitDisplays,
        primaryDisplayId: explicitOpts?.primaryDisplayId ?? null,
      };
    }
    const current = getDefaultDisplays();
    return {
      displays: current.displays,
      primaryDisplayId: explicitOpts?.primaryDisplayId ?? current.primaryDisplayId,
    };
  };

  const startRun = (
    explicitDisplays?: readonly Display[],
    explicitOpts?: { primaryDisplayId?: number | null },
  ): Promise<DisplayTopologySnapshot> => {
    const resolved = resolveArgs(explicitDisplays, explicitOpts);
    let settled = false;
    let raw: Promise<DisplayTopologySnapshot>;
    try {
      raw = Promise.resolve(runner(resolved.displays, { primaryDisplayId: resolved.primaryDisplayId }));
    } catch {
      raw = Promise.resolve(
        buildFailClosedTopologySnapshot(resolved.displays, { primaryDisplayId: resolved.primaryDisplayId }),
      );
    }
    const p = raw
      .catch(() =>
        buildFailClosedTopologySnapshot(resolved.displays, { primaryDisplayId: resolved.primaryDisplayId }),
      )
      .finally(() => {
        settled = true;
        if (inFlight === p) inFlight = null;
      });
    if (!settled) inFlight = p;
    return p;
  };

  return (displays?: readonly Display[], opts?: { primaryDisplayId?: number | null }) => {
    if (!inFlight) {
      return startRun(displays, opts);
    }
    pendingRequest = { displays, opts };
    if (!followUp) {
      const current = inFlight;
      const next = current.then(() => {
        if (followUp === next) followUp = null;
        const req = pendingRequest;
        pendingRequest = null;
        return startRun(req?.displays, req?.opts);
      });
      followUp = next;
    }
    return followUp;
  };
}

const defaultTopologyProbe = createTopologyProbeScheduler();

export function probeDisplayTopology(displays?: readonly Display[]): Promise<DisplayTopologySnapshot> {
  return defaultTopologyProbe(displays);
}
