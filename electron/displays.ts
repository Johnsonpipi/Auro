import { execFile } from 'child_process';
import { Display, screen } from 'electron';

export type DisplayMirrorProbe = 'mirrored' | 'extended' | 'unknown';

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
export const WINDOWS_POWERSHELL_BIN = 'powershell.exe';

// Win32 QueryDisplayConfig probe:
// 1. Queries QDC_DATABASE_CURRENT (0x4) to check DISPLAYCONFIG_TOPOLOGY_CLONE (0x2).
// 2. Queries QDC_ONLY_ACTIVE_PATHS (0x2, currentTopologyId = IntPtr.Zero) and detects any
//    two active paths sharing the same (sourceInfo.adapterId, sourceInfo.id), which catches
//    clone/duplicate displays even in mixed 3-monitor setups.
export const WINDOWS_MIRROR_PROBE_SCRIPT = `$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class AuroDisplayProbe {
  private const uint QDC_ONLY_ACTIVE_PATHS = 0x00000002;
  private const uint QDC_DATABASE_CURRENT = 0x00000004;
  private const uint DISPLAYCONFIG_PATH_ACTIVE = 0x00000001;
  private const uint DISPLAYCONFIG_TOPOLOGY_CLONE = 0x00000002;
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
    uint activeCount = 0;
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
        activeCount = pCount;
        break;
      }
      if (lastErr != ERROR_INSUFFICIENT_BUFFER) break;
    }

    if (lastErr != ERROR_SUCCESS || activeArr == null) {
      if (topology == DISPLAYCONFIG_TOPOLOGY_CLONE) {
        return "{\\"mirrored\\":true,\\"topology\\":2,\\"activePaths\\":0,\\"duplicateSources\\":0}";
      }
      return "{\\"error\\":\\"QueryDisplayConfig failed: " + lastErr + "\\"}";
    }

    var counts = new Dictionary<string, int>();
    int activePaths = 0;
    for (int i = 0; i < activeCount && i < activeArr.Length; i++) {
      var p = activeArr[i];
      if ((p.flags & DISPLAYCONFIG_PATH_ACTIVE) == 0) continue;
      activePaths++;
      string key = p.sourceInfo.adapterId.HighPart + ":" + p.sourceInfo.adapterId.LowPart + ":" + p.sourceInfo.id;
      int cur;
      counts.TryGetValue(key, out cur);
      counts[key] = cur + 1;
    }

    int dupSources = 0;
    foreach (var kv in counts) {
      if (kv.Value > 1) dupSources++;
    }
    bool mirrored = (topology == DISPLAYCONFIG_TOPOLOGY_CLONE) || (dupSources > 0);
    return "{\\"mirrored\\":" + (mirrored ? "true" : "false") +
      ",\\"topology\\":" + topology +
      ",\\"activePaths\\":" + activePaths +
      ",\\"duplicateSources\\":" + dupSources + "}";
  }
}
"@
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
[AuroDisplayProbe]::ProbeJson()
`;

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
}

export function getMirrorProbeCommand(platform: NodeJS.Platform = process.platform): MirrorProbeCommand | null {
  if (platform === 'darwin') {
    return {
      bin: SYSTEM_PROFILER_BIN,
      args: ['SPDisplaysDataType', '-json'],
    };
  }
  if (platform === 'win32') {
    return {
      bin: WINDOWS_POWERSHELL_BIN,
      args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WINDOWS_MIRROR_PROBE_SCRIPT],
      windowsHide: true,
    };
  }
  return null;
}

export type MirrorProbeRunner = () => Promise<DisplayMirrorProbe>;

export type ExecFileLike = (
  file: string,
  args: readonly string[],
  options: { timeout: number; maxBuffer: number; windowsHide?: boolean },
  callback: (err: Error | null, stdout: string, stderr: string) => void,
) => unknown;

export function createPlatformMirrorProbeRunner(
  platform: NodeJS.Platform = process.platform,
  execFileImpl: ExecFileLike = execFile as unknown as ExecFileLike,
): MirrorProbeRunner {
  return () => {
    const cmd = getMirrorProbeCommand(platform);
    if (!cmd) return Promise.resolve('unknown');
    return new Promise<DisplayMirrorProbe>((resolve) => {
      execFileImpl(
        cmd.bin,
        cmd.args,
        {
          timeout: platform === 'win32' ? 8000 : 5000,
          maxBuffer: 4 * 1024 * 1024,
          ...(cmd.windowsHide ? { windowsHide: true } : {}),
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
