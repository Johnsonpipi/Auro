import { spawn, type ChildProcess } from 'child_process';
import { existsSync, readdirSync, realpathSync } from 'fs';
import * as os from 'os';
import * as path from 'path';

export function makeAbortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason;
  return Object.assign(new Error('Aborted'), { name: 'AbortError' });
}

export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.reject(makeAbortError(signal));
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(makeAbortError(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function parseSemverParts(name: string): [number, number, number] | null {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(name.trim());
  if (!match) return null;
  return [Number(match[1]) || 0, Number(match[2]) || 0, Number(match[3]) || 0];
}

function compareVersionDesc(a: string, b: string): number {
  const va = parseSemverParts(a);
  const vb = parseSemverParts(b);
  if (va && vb) {
    for (let i = 0; i < 3; i += 1) {
      if (va[i] !== vb[i]) return vb[i] - va[i];
    }
  }
  return b.localeCompare(a);
}

function discoverNodeVersionManagerBinDirs(home: string): string[] {
  if (!home) return [];
  const out: string[] = [];

  const scanVersioned = (root: string, subpath: string) => {
    try {
      if (!existsSync(root)) return;
      const entries = readdirSync(root).sort(compareVersionDesc);
      // Include top newest installed versions so `#!/usr/bin/env node` resolves cleanly in packaged .app launches.
      for (const entry of entries.slice(0, 4)) {
        const candidate = path.join(root, entry, subpath);
        if (existsSync(candidate)) out.push(candidate);
      }
    } catch {
      /* ignore unreadable dirs */
    }
  };

  for (const staticDir of [
    path.join(home, '.volta/bin'),
    path.join(home, '.bun/bin'),
    path.join(home, '.local/share/mise/shims'),
    path.join(home, '.asdf/shims'),
  ]) {
    if (existsSync(staticDir)) out.push(staticDir);
  }
  scanVersioned(path.join(home, '.nvm/versions/node'), 'bin');
  scanVersioned(path.join(home, '.fnm/node-versions'), 'installation/bin');
  scanVersioned(path.join(home, '.local/share/fnm/node-versions'), 'installation/bin');

  return out;
}

const LOOPBACK_NO_PROXY_HOSTS = ['127.0.0.1', 'localhost', '::1'] as const;

function mergeNoProxy(existingUpper?: string, existingLower?: string): string {
  const rawEntries = [existingUpper ?? '', existingLower ?? '']
    .join(',')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const merged: string[] = [];
  const seen = new Set<string>();
  const add = (entry: string) => {
    const norm = entry.toLowerCase();
    if (!seen.has(norm)) {
      seen.add(norm);
      merged.push(entry);
    }
  };
  for (const item of rawEntries) add(item);
  for (const host of LOOPBACK_NO_PROXY_HOSTS) add(host);
  return merged.join(',');
}

export function buildCliEnv(binPath: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;

  const home = env.HOME || os.homedir();
  let realBinDir = '';
  if (binPath) {
    try {
      realBinDir = path.dirname(realpathSync(binPath));
    } catch {
      realBinDir = '';
    }
  }
  const extraDirs = [
    binPath ? path.dirname(binPath) : '',
    realBinDir,
    '/opt/homebrew/bin',
    '/usr/local/bin',
    ...(home ? [path.join(home, '.local/bin'), path.join(home, '.npm-global/bin')] : []),
    ...discoverNodeVersionManagerBinDirs(home),
  ].filter(Boolean);

  const existing = (env.PATH || '').split(path.delimiter).filter(Boolean);
  const merged: string[] = [];
  const seen = new Set<string>();
  for (const dir of [...extraDirs, ...existing]) {
    if (!seen.has(dir)) {
      seen.add(dir);
      merged.push(dir);
    }
  }
  env.PATH = merged.join(path.delimiter);

  const noProxy = mergeNoProxy(env.NO_PROXY, env.no_proxy);
  env.NO_PROXY = noProxy;
  env.no_proxy = noProxy;
  return env;
}

// ── Strict JSON Schema Conversion (for `codex exec --output-schema` / `claude --json-schema` / `agy --json-schema`) ──

export function normalizeSchemaType(raw: unknown): string {
  const upper = String(raw || 'string').toUpperCase();
  if (upper === 'OBJECT') return 'object';
  if (upper === 'ARRAY') return 'array';
  if (upper === 'INTEGER') return 'integer';
  if (upper === 'NUMBER') return 'number';
  if (upper === 'BOOLEAN') return 'boolean';
  return 'string';
}

export function toStrictJsonSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const type = normalizeSchemaType(schema.type ?? (schema.properties ? 'object' : 'string'));
  out.type = type;

  if (typeof schema.description === 'string' && schema.description.trim()) {
    out.description = schema.description;
  }
  if (Array.isArray(schema.enum)) {
    out.enum = [...schema.enum];
  }

  if (type === 'object') {
    const rawProps =
      schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)
        ? (schema.properties as Record<string, Record<string, unknown>>)
        : {};
    const props: Record<string, Record<string, unknown>> = {};
    for (const [k, v] of Object.entries(rawProps)) {
      props[k] = toStrictJsonSchema(v && typeof v === 'object' ? v : { type: 'string' });
    }
    out.properties = props;
    out.required = Object.keys(props);
    out.additionalProperties = false;
  } else if (type === 'array') {
    const rawItems =
      schema.items && typeof schema.items === 'object' && !Array.isArray(schema.items)
        ? (schema.items as Record<string, unknown>)
        : { type: 'string' };
    out.items = toStrictJsonSchema(rawItems);
  }

  return out;
}

// ── Child Process Lifecycle & POSIX Process-Group Reaping ─────────────────────

const activeCliPids = new Set<number>();
const activeGroupWatchers = new Map<number, NodeJS.Timeout>();
const terminatingChildren = new WeakSet<ChildProcess>();
let cliExitReaperInstalled = false;

export function isProcessGroupAlive(pid: number): boolean {
  if (process.platform === 'win32' || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process group exists even if signalling is restricted; ESRCH means empty/gone.
    return (err as NodeJS.ErrnoException | null)?.code === 'EPERM';
  }
}

function clearGroupWatcher(pid: number): void {
  const existing = activeGroupWatchers.get(pid);
  if (existing) {
    clearInterval(existing);
    activeGroupWatchers.delete(pid);
  }
}

export function reapActiveCliProcesses(): void {
  for (const pid of [...activeCliPids]) {
    clearGroupWatcher(pid);
    if (process.platform !== 'win32') {
      try {
        process.kill(-pid, 'SIGKILL');
        continue;
      } catch {
        // Process may not be a group leader; fall back to direct PID kill.
      }
    }
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* already exited */
    }
  }
  activeCliPids.clear();
}

export function trackActiveCliProcess(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid || pid <= 0) return;
  if (!cliExitReaperInstalled) {
    cliExitReaperInstalled = true;
    process.on('exit', reapActiveCliProcesses);
  }
  activeCliPids.add(pid);

  const untrackIfGroupGone = () => {
    if (!activeCliPids.has(pid)) return;
    if (process.platform !== 'win32' && isProcessGroupAlive(pid)) {
      // Leader exited while detached descendants (e.g. `agy acp --worker`) remain in group `-pid`.
      // Keep `pid` in `activeCliPids` until the process group is empty so `reapActiveCliProcesses` still reaps them.
      if (!activeGroupWatchers.has(pid)) {
        const started = Date.now();
        const poll = setInterval(() => {
          if (!isProcessGroupAlive(pid) || Date.now() - started > 60_000) {
            clearGroupWatcher(pid);
            if (!isProcessGroupAlive(pid)) activeCliPids.delete(pid);
          }
        }, 250);
        poll.unref?.();
        activeGroupWatchers.set(pid, poll);
      }
      return;
    }
    clearGroupWatcher(pid);
    activeCliPids.delete(pid);
  };

  child.once('exit', untrackIfGroupGone);
  child.once('close', untrackIfGroupGone);
  child.once('error', () => {
    clearGroupWatcher(pid);
    activeCliPids.delete(pid);
  });
}

export function terminateChildProcess(child: ChildProcess, graceMs = 1000): void {
  if (terminatingChildren.has(child)) return;
  const pid = child.pid;
  const leaderExited = child.exitCode !== null || child.signalCode !== null;
  const groupStillAlive = pid ? isProcessGroupAlive(pid) : false;
  if (leaderExited && !groupStillAlive) return;

  terminatingChildren.add(child);

  const killGroup = (sig: NodeJS.Signals) => {
    if (process.platform !== 'win32' && pid && pid > 0) {
      try {
        process.kill(-pid, sig);
        return;
      } catch {
        // Process may not be a group leader (e.g. detached was false); fall back to direct child kill.
      }
    }
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill(sig);
      } catch {
        /* ignore */
      }
    }
  };

  killGroup('SIGTERM');

  const killTimer = setTimeout(() => {
    const needsKill =
      child.exitCode === null && child.signalCode === null
        ? true
        : Boolean(pid && isProcessGroupAlive(pid));
    if (needsKill) {
      killGroup('SIGKILL');
    }
    if (pid && !isProcessGroupAlive(pid)) {
      clearGroupWatcher(pid);
      activeCliPids.delete(pid);
    }
  }, Math.max(50, graceMs));
  killTimer.unref?.();

  child.once('exit', () => {
    // Only cancel the SIGKILL escalation timer if the entire POSIX process group is gone.
    // If descendants remain in `-pid` after the leader exits, keep the timer armed so they receive SIGKILL.
    if (!pid || !isProcessGroupAlive(pid)) {
      clearTimeout(killTimer);
    }
  });
}

export function execCliSimple(
  bin: string,
  args: string[],
  timeoutMs = 8000,
  env?: NodeJS.ProcessEnv,
): Promise<{ stdout: string; stderr: string }> {
  const MAX_BUFFER_BYTES = 4 * 1024 * 1024;
  const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.round(timeoutMs) : 8000;
  return new Promise((resolve, reject) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;

    const child = spawn(bin, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      env: env ?? buildCliEnv(bin),
    });
    trackActiveCliProcess(child);
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };

    const timer = setTimeout(() => {
      terminateChildProcess(child);
      finish(() => {
        const detail = (stderr || stdout).trim();
        reject(
          new Error(
            detail || `命令执行超时（超过 ${Math.max(1, Math.round(effectiveTimeoutMs / 1000))} 秒）`,
          ),
        );
      });
    }, effectiveTimeoutMs);
    timer.unref?.();

    child.stdout?.on('data', (chunk: string) => {
      if (settled) return;
      const text = String(chunk);
      stdoutBytes += Buffer.byteLength(text, 'utf8');
      if (stdoutBytes > MAX_BUFFER_BYTES) {
        terminateChildProcess(child);
        finish(() => reject(new Error('stdout maxBuffer length exceeded')));
        return;
      }
      stdout += text;
    });

    child.stderr?.on('data', (chunk: string) => {
      if (settled) return;
      const text = String(chunk);
      stderrBytes += Buffer.byteLength(text, 'utf8');
      if (stderrBytes > MAX_BUFFER_BYTES) {
        terminateChildProcess(child);
        finish(() => reject(new Error('stderr maxBuffer length exceeded')));
        return;
      }
      stderr += text;
    });

    child.once('error', (err) => {
      finish(() => reject(new Error((stderr || stdout || err.message).trim())));
    });

    child.once('close', (code, signal) => {
      if (code === 0 && !signal) {
        finish(() => resolve({ stdout: stdout.trim(), stderr: stderr.trim() }));
      } else {
        const fallback = signal
          ? `Process terminated by signal ${signal}`
          : `Command failed with exit code ${code ?? 'null'}`;
        const msg = (stderr || stdout || fallback).trim();
        finish(() => reject(new Error(msg)));
      }
    });
  });
}

export function getActiveCliPidCountForTest(): number {
  return activeCliPids.size;
}
