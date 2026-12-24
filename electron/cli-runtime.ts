import { spawn, type ChildProcess, type SpawnOptions } from 'child_process';
import { app } from 'electron';
import { existsSync, readdirSync, realpathSync } from 'fs';
import * as os from 'os';
import * as path from 'path';

// CLI tools can key their history by working directory. A development snapshot
// has the same project IDs, so scope stable workspaces by environment too.
export function cliWorkspacePath(name: string): string {
  return path.join(os.tmpdir(), app?.isPackaged === false ? `${name}-dev` : name);
}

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

export interface BuildCliEnvOptions {
  platform?: NodeJS.Platform;
  baseEnv?: NodeJS.ProcessEnv;
  homeDir?: string;
}

export const WINDOWS_CLI_EXTENSIONS = ['.exe', '.cmd', '.bat'] as const;

export function readEnvPathValue(env: NodeJS.ProcessEnv = process.env): string {
  if (typeof env.PATH === 'string' && env.PATH.length > 0) return env.PATH;
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === 'path' && typeof v === 'string' && v.length > 0) {
      return v;
    }
  }
  return '';
}

function getPlatformPathApi(platform: NodeJS.Platform) {
  return platform === 'win32' ? path.win32 : path.posix;
}

export function getCliExtraDirs(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  homeOverride?: string,
): string[] {
  const pathApi = getPlatformPathApi(platform);
  const home =
    homeOverride ??
    (platform === 'win32' ? env.USERPROFILE || env.HOME || os.homedir() : env.HOME || os.homedir());

  if (platform === 'win32') {
    const appData = env.APPDATA || (home ? pathApi.join(home, 'AppData', 'Roaming') : '');
    const localAppData = env.LOCALAPPDATA || (home ? pathApi.join(home, 'AppData', 'Local') : '');
    return [
      appData ? pathApi.join(appData, 'npm') : '',
      localAppData ? pathApi.join(localAppData, 'Programs') : '',
      ...(home
        ? [
            pathApi.join(home, '.local', 'bin'),
            pathApi.join(home, 'scoop', 'shims'),
            pathApi.join(home, '.volta', 'bin'),
            pathApi.join(home, '.bun', 'bin'),
          ]
        : []),
      env.NVM_SYMLINK || '',
      env.FNM_MULTISHELL_PATH || '',
    ].filter(Boolean);
  }

  return [
    '/opt/homebrew/bin',
    '/usr/local/bin',
    ...(home ? [pathApi.join(home, '.local/bin'), pathApi.join(home, '.npm-global/bin')] : []),
    ...(platform === process.platform ? discoverNodeVersionManagerBinDirs(home) : []),
  ].filter(Boolean);
}

export function expandCliExecutableNames(
  exeName: string,
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (platform !== 'win32') return [exeName];
  if (/\.(exe|cmd|bat)$/i.test(exeName)) return [exeName];
  return WINDOWS_CLI_EXTENSIONS.map((ext) => `${exeName}${ext}`);
}

export function buildCliCandidatePaths(
  tool: 'claude' | 'agy' | 'codex',
  opts?: BuildCliEnvOptions,
): string[] {
  const platform = opts?.platform ?? process.platform;
  const env = opts?.baseEnv ?? process.env;
  const pathApi = getPlatformPathApi(platform);
  const delimiter = platform === 'win32' ? path.win32.delimiter : path.posix.delimiter;
  const home =
    opts?.homeDir ??
    (platform === 'win32' ? env.USERPROFILE || env.HOME || '' : env.HOME || '');

  const pathDirs = readEnvPathValue(env)
    .split(delimiter)
    .map((d) => d.trim())
    .filter(Boolean);

  const toolDirs: string[] = [];
  if (platform === 'win32') {
    const appData = env.APPDATA || (home ? pathApi.join(home, 'AppData', 'Roaming') : '');
    const localAppData = env.LOCALAPPDATA || (home ? pathApi.join(home, 'AppData', 'Local') : '');
    if (appData) toolDirs.push(pathApi.join(appData, 'npm'));
    if (localAppData) {
      toolDirs.push(pathApi.join(localAppData, 'Programs'));
      if (tool === 'agy') {
        toolDirs.push(pathApi.join(localAppData, 'Programs', 'antigravity', 'bin'));
      }
      if (tool === 'claude') {
        toolDirs.push(pathApi.join(localAppData, 'Programs', 'claude'));
      }
    }
    if (home) {
      toolDirs.push(pathApi.join(home, '.local', 'bin'));
      toolDirs.push(pathApi.join(home, 'scoop', 'shims'));
      if (tool === 'claude') {
        toolDirs.push(pathApi.join(home, '.claude', 'local'));
      } else if (tool === 'agy') {
        toolDirs.push(
          pathApi.join(home, '.antigravity', 'bin'),
          pathApi.join(home, '.gemini', 'antigravity-cli', 'bin'),
          pathApi.join(home, 'bin'),
        );
      }
      toolDirs.push(
        pathApi.join(home, '.npm-global'),
        pathApi.join(home, '.volta', 'bin'),
        pathApi.join(home, '.bun', 'bin'),
      );
    }
    if (env.NVM_SYMLINK) toolDirs.push(env.NVM_SYMLINK);
    if (env.FNM_MULTISHELL_PATH) toolDirs.push(env.FNM_MULTISHELL_PATH);
  } else {
    toolDirs.push('/opt/homebrew/bin', '/usr/local/bin');
    if (home) {
      toolDirs.push(pathApi.join(home, '.local/bin'));
      if (tool === 'claude') {
        toolDirs.push(pathApi.join(home, '.claude/local'));
      } else if (tool === 'agy') {
        toolDirs.push(
          pathApi.join(home, '.antigravity/bin'),
          pathApi.join(home, '.gemini/antigravity-cli/bin'),
          pathApi.join(home, 'bin'),
        );
      }
      toolDirs.push(pathApi.join(home, '.npm-global/bin'));
    }
    if (platform === process.platform) {
      toolDirs.push(...discoverNodeVersionManagerBinDirs(home));
    }
  }

  const dirs: string[] = [];
  const seenDirs = new Set<string>();
  for (const dir of [...pathDirs, ...toolDirs]) {
    if (!dir) continue;
    const key = platform === 'win32' ? dir.toLowerCase() : dir;
    if (seenDirs.has(key)) continue;
    seenDirs.add(key);
    dirs.push(dir);
  }

  const exeNames = expandCliExecutableNames(tool, platform);
  const candidates: string[] = [];
  for (const dir of dirs) {
    for (const exe of exeNames) {
      candidates.push(pathApi.join(dir, exe));
    }
  }
  return candidates;
}

export function buildCliEnv(binPath: string, opts?: BuildCliEnvOptions): NodeJS.ProcessEnv {
  const platform = opts?.platform ?? process.platform;
  const pathApi = getPlatformPathApi(platform);
  const delimiter = platform === 'win32' ? path.win32.delimiter : path.posix.delimiter;
  const env: NodeJS.ProcessEnv = { ...(opts?.baseEnv ?? process.env) };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;

  let realBinDir = '';
  if (binPath && platform === process.platform) {
    try {
      realBinDir = pathApi.dirname(realpathSync(binPath));
    } catch {
      realBinDir = '';
    }
  }
  const extraDirs = [
    binPath ? pathApi.dirname(binPath) : '',
    realBinDir,
    ...getCliExtraDirs(platform, env, opts?.homeDir),
  ].filter(Boolean);

  const existingRaw = readEnvPathValue(env);
  if (platform === 'win32') {
    for (const k of Object.keys(env)) {
      if (k !== 'PATH' && k.toLowerCase() === 'path') {
        delete env[k];
      }
    }
  }
  const existing = existingRaw.split(delimiter).filter(Boolean);
  const merged: string[] = [];
  const seen = new Set<string>();
  for (const dir of [...extraDirs, ...existing]) {
    const key = platform === 'win32' ? dir.toLowerCase() : dir;
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(dir);
    }
  }
  env.PATH = merged.join(delimiter);

  const noProxy = mergeNoProxy(env.NO_PROXY, env.no_proxy);
  env.NO_PROXY = noProxy;
  env.no_proxy = noProxy;
  return env;
}

function escapeCmdExeArg(arg: string): string {
  if (/[\r\n\0]/.test(arg)) {
    throw new Error('CLI argument contains disallowed control characters for Windows batch execution');
  }
  // Standard Windows CRT argv quoting followed by cmd.exe metacharacter caret-escaping.
  let escaped = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1');
  escaped = `"${escaped}"`;
  return escaped.replace(/([()!^"<>&|%])/g, '^$1');
}

export interface ResolvedSpawnCommand {
  command: string;
  args: string[];
  windowsVerbatimArguments: boolean;
  windowsHide: boolean;
}

/**
 * Resolves safe spawn arguments for cross-platform CLI execution.
 * On Windows, Node 20.12+/22+ refuses direct spawning of `.cmd`/`.bat` npm shims without a shell (EINVAL).
 * Instead of enabling `shell: true`, this wraps only `.cmd`/`.bat` executables in `cmd.exe /d /s /c`
 * with strict metacharacter escaping and control-character rejection.
 */
export function resolveCliSpawnCommand(
  bin: string,
  args: string[],
  opts?: { platform?: NodeJS.Platform; comSpec?: string },
): ResolvedSpawnCommand {
  const platform = opts?.platform ?? process.platform;
  if (platform !== 'win32') {
    return { command: bin, args, windowsVerbatimArguments: false, windowsHide: false };
  }
  if (!/\.(cmd|bat)$/i.test(bin)) {
    return { command: bin, args, windowsVerbatimArguments: false, windowsHide: true };
  }
  if (/[\r\n\0"%]/.test(bin)) {
    throw new Error('CLI binary path contains disallowed characters for Windows batch execution');
  }
  const escapedArgs = args.map(escapeCmdExeArg);
  const cmdLine = `"${bin}"${escapedArgs.length > 0 ? ` ${escapedArgs.join(' ')}` : ''}`;
  const comSpec = (opts?.comSpec || process.env.ComSpec || process.env.COMSPEC || 'cmd.exe').trim() || 'cmd.exe';
  return {
    command: comSpec,
    args: ['/d', '/s', '/c', `"${cmdLine}"`],
    windowsVerbatimArguments: true,
    windowsHide: true,
  };
}

export interface SpawnCliProcessOptions {
  cwd?: string;
  stdio?: SpawnOptions['stdio'];
  env?: NodeJS.ProcessEnv;
  detached?: boolean;
  platform?: NodeJS.Platform;
  spawnImpl?: typeof spawn;
}

/**
 * Unified cross-platform CLI spawner used across `codex-cli`, `claude-cli`, `agy-cli`, and `execCliSimple`.
 * Safely wraps `.cmd`/`.bat` npm shims via `resolveCliSpawnCommand` on Windows (`windowsHide: true`,
 * `windowsVerbatimArguments: true`, `detached: false`) while preserving POSIX detached process groups.
 */
export function spawnCliProcess(
  bin: string,
  args: string[],
  options: SpawnCliProcessOptions = {},
): ChildProcess {
  const platform = options.platform ?? process.platform;
  const resolvedEnv = options.env ?? buildCliEnv(bin, { platform });
  const spec = resolveCliSpawnCommand(bin, args, {
    platform,
    comSpec: resolvedEnv.ComSpec || resolvedEnv.COMSPEC,
  });
  const spawnFn = options.spawnImpl ?? spawn;
  return spawnFn(spec.command, spec.args, {
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    stdio: options.stdio ?? ['pipe', 'pipe', 'pipe'],
    detached: options.detached ?? platform !== 'win32',
    windowsVerbatimArguments: spec.windowsVerbatimArguments,
    windowsHide: spec.windowsHide,
    env: resolvedEnv,
  });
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

    let child: ChildProcess;
    try {
      child = spawnCliProcess(bin, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: env ?? buildCliEnv(bin),
      });
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }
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

/**
 * Cursor-based line buffer for NDJSON CLI stdout streams.
 * Extracts all complete `\n`-delimited lines in a single linear pass per incoming pipe chunk
 * (at most one remainder slice per chunk instead of O(lines) slices), while enforcing `maxLineBytes`
 * and honoring `shouldContinue` immediately on abort/error.
 */
export class LineStreamBuffer {
  private buf = '';

  constructor(private readonly maxLineBytes: number) {}

  push(chunk: string, onLine: (line: string) => void, shouldContinue?: () => boolean): boolean {
    if (!chunk) return true;
    this.buf = this.buf ? this.buf + chunk : chunk;
    let start = 0;
    let nl = this.buf.indexOf('\n', start);
    while (nl >= 0) {
      if (shouldContinue && !shouldContinue()) {
        this.buf = '';
        return true;
      }
      const line = this.buf.slice(start, nl);
      start = nl + 1;
      onLine(line);
      if (shouldContinue && !shouldContinue()) {
        this.buf = '';
        return true;
      }
      nl = this.buf.indexOf('\n', start);
    }
    if (start > 0) {
      this.buf = start < this.buf.length ? this.buf.slice(start) : '';
    }
    if (this.buf.length > this.maxLineBytes) {
      this.buf = '';
      return false;
    }
    return true;
  }

  flush(onLine: (line: string) => void): void {
    const rest = this.buf;
    this.buf = '';
    if (rest.trim()) {
      onLine(rest);
    }
  }

  clear(): void {
    this.buf = '';
  }
}

/**
 * Lazy-rearm inactivity watchdog for streaming CLI subprocesses.
 * `touch()` is an O(1) timestamp update with zero `clearTimeout`/`setTimeout` churn per token;
 * the single timer only re-arms itself on expiry if activity occurred since it was scheduled.
 */
export class IdleActivityWatchdog {
  private lastActivityAt = Date.now();
  private timer: NodeJS.Timeout | null = null;
  private disposed = false;

  constructor(
    private readonly idleMs: number,
    private readonly onTimeout: () => void,
  ) {
    this.arm(Math.max(1, idleMs));
  }

  private arm(delayMs: number): void {
    if (this.disposed) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.disposed) return;
      const elapsed = Date.now() - this.lastActivityAt;
      if (elapsed < this.idleMs) {
        this.arm(Math.max(1, this.idleMs - elapsed));
        return;
      }
      this.disposed = true;
      this.onTimeout();
    }, delayMs);
  }

  touch(): void {
    this.lastActivityAt = Date.now();
  }

  cancel(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
