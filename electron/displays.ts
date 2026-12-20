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

export type MirrorProbeRunner = () => Promise<DisplayMirrorProbe>;

function runSystemProfilerProbe(): Promise<DisplayMirrorProbe> {
  return new Promise<DisplayMirrorProbe>((resolve) => {
    execFile(
      SYSTEM_PROFILER_BIN,
      ['SPDisplaysDataType', '-json'],
      { timeout: 5000, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => {
        if (err || !stdout.trim()) {
          resolve('unknown');
          return;
        }
        resolve(parseSystemProfilerMirrored(stdout) ? 'mirrored' : 'extended');
      },
    );
  });
}

// In mirror mode the projector receives the same pixels as the laptop screen, so no capture API can
// hide the HUD there. Electron does not expose mirroring, so ask system_profiler (takes ~0.5s).
// Never SIGTERM an in-flight probe; instead, when a new caller arrives after a probe is already
// running (e.g. a display-change event fired mid-handshake), chain ONE fresh follow-up probe after
// the in-flight probe settles and return that fresh promise so post-change callers never receive a
// stale pre-change snapshot.
export function createMirrorProbeScheduler(runner: MirrorProbeRunner = runSystemProfilerProbe): MirrorProbeRunner {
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
