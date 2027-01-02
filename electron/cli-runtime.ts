import { tr } from './i18n';
import { execFile, spawn, spawnSync, type ChildProcess, type SpawnOptions } from 'child_process';
import { app } from 'electron';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'fs';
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

const CLI_ENV_CACHE_TTL_MS = 5 * 60_000;
const CLI_ENV_CACHE_MAX_ENTRIES = 64;

const nvmBinDirCache = new Map<string, { dirs: string[]; expiresAt: number }>();
const realBinDirCache = new Map<string, { dir: string; expiresAt: number }>();
const builtCliEnvPathCache = new Map<string, { pathValue: string; noProxy: string; expiresAt: number }>();

export function invalidateCliEnvCaches(): void {
  nvmBinDirCache.clear();
  realBinDirCache.clear();
  builtCliEnvPathCache.clear();
}

function discoverNodeVersionManagerBinDirs(home: string): string[] {
  if (!home) return [];
  const now = Date.now();
  const cached = nvmBinDirCache.get(home);
  if (cached && cached.expiresAt > now) {
    return cached.dirs;
  }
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

  if (nvmBinDirCache.size >= CLI_ENV_CACHE_MAX_ENTRIES) {
    const oldest = nvmBinDirCache.keys().next().value;
    if (oldest !== undefined) nvmBinDirCache.delete(oldest);
  }
  nvmBinDirCache.set(home, { dirs: out, expiresAt: now + CLI_ENV_CACHE_TTL_MS });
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

// Accept a path copied from Explorer, a CLI install root, or its bin directory.
export function windowsAgyCandidates(input: string): string[] {
  const raw = input.trim().replace(/^"(.+)"$/, '$1');
  if (!path.win32.isAbsolute(raw)) return [];
  const target = path.win32.normalize(raw);
  if (/\.(exe|cmd|bat)$/i.test(target)) return [target];
  const dirs = [target, path.win32.join(target, 'bin'), path.win32.join(target, 'agy', 'bin')];
  return [
    ...dirs.flatMap(dir => expandCliExecutableNames('agy', 'win32').map(name => path.win32.join(dir, name))),
    ...(!/[\\/]$/.test(raw) && path.win32.basename(target).toLowerCase() === 'agy'
      ? expandCliExecutableNames(target, 'win32') : []),
  ];
}

// A launcher may still have its pre-install PATH. Read only the registered PATH values,
// never scan drive roots or change the user's environment.
export async function readRegisteredWindowsPath(): Promise<string[]> {
  if (process.platform !== 'win32' || !process.env.SystemRoot) return [];
  const reg = path.join(process.env.SystemRoot, 'System32', 'reg.exe');
  const query = (key: string) => new Promise<string>((resolve) => {
    execFile(reg, ['query', key, '/v', 'Path'], { timeout: 1_000, windowsHide: true }, (err, stdout) => {
      resolve(err ? '' : /^\s*Path\s+REG_(?:EXPAND_)?SZ\s+(.+)$/im.exec(stdout)?.[1] ?? '');
    });
  });
  const paths = await Promise.all([
    query('HKCU\\Environment'),
    query('HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment'),
  ]);
  return paths.flatMap(value => value.split(';')).map(dir =>
    dir.trim().replace(/^"(.+)"$/, '$1').replace(/%([^%]+)%/g, (full, key) => process.env[key] || full),
  ).filter(dir => /^[a-z]:[\\/]/i.test(dir) && !/[%\ufffd]/.test(dir));
}

export function buildCliCandidatePaths(
  tool: 'claude' | 'agy' | 'codex',
  opts?: BuildCliEnvOptions & { registeredPath?: string[] },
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

  if (platform === 'win32' && tool === 'agy') {
    for (let i = 0; i < pathDirs.length; i++) pathDirs[i] = pathDirs[i].replace(/^"(.+)"$/, '$1');
    pathDirs.push(...(opts?.registeredPath ?? []));
  }

  const toolDirs: string[] = [];
  if (platform === 'win32') {
    const appData = env.APPDATA || (home ? pathApi.join(home, 'AppData', 'Roaming') : '');
    const localAppData = env.LOCALAPPDATA || (home ? pathApi.join(home, 'AppData', 'Local') : '');
    if (appData) toolDirs.push(pathApi.join(appData, 'npm'));
    if (localAppData) {
      toolDirs.push(pathApi.join(localAppData, 'Programs'));
      if (tool === 'agy') {
        // The standalone installer updates the user PATH, but a running launcher may still inherit the old one.
        toolDirs.push(pathApi.join(localAppData, 'agy', 'bin'));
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

function cachedRealBinDir(binPath: string, platform: NodeJS.Platform, pathApi: typeof path.posix | typeof path.win32): string {
  if (!binPath || platform !== process.platform) return '';
  const now = Date.now();
  const cached = realBinDirCache.get(binPath);
  if (cached && cached.expiresAt > now) {
    return cached.dir;
  }
  let dir = '';
  try {
    dir = pathApi.dirname(realpathSync(binPath));
  } catch {
    dir = '';
  }
  if (realBinDirCache.size >= CLI_ENV_CACHE_MAX_ENTRIES) {
    const oldest = realBinDirCache.keys().next().value;
    if (oldest !== undefined) realBinDirCache.delete(oldest);
  }
  realBinDirCache.set(binPath, { dir, expiresAt: now + CLI_ENV_CACHE_TTL_MS });
  return dir;
}

export function buildCliEnv(binPath: string, opts?: BuildCliEnvOptions): NodeJS.ProcessEnv {
  const platform = opts?.platform ?? process.platform;
  const pathApi = getPlatformPathApi(platform);
  const delimiter = platform === 'win32' ? path.win32.delimiter : path.posix.delimiter;
  const env: NodeJS.ProcessEnv = { ...(opts?.baseEnv ?? process.env) };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;

  const existingRaw = readEnvPathValue(env);
  if (platform === 'win32') {
    for (const k of Object.keys(env)) {
      if (k !== 'PATH' && k.toLowerCase() === 'path') {
        delete env[k];
      }
    }
  }

  const home =
    opts?.homeDir ??
    (platform === 'win32' ? env.USERPROFILE || env.HOME || '' : env.HOME || '');
  const cacheKey = [
    platform,
    binPath,
    home,
    existingRaw,
    env.NO_PROXY ?? '',
    env.no_proxy ?? '',
    platform === 'win32' ? env.APPDATA ?? '' : '',
    platform === 'win32' ? env.LOCALAPPDATA ?? '' : '',
    platform === 'win32' ? env.NVM_SYMLINK ?? '' : '',
    platform === 'win32' ? env.FNM_MULTISHELL_PATH ?? '' : '',
  ].join('\0');

  const now = Date.now();
  const cached = builtCliEnvPathCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    env.PATH = cached.pathValue;
    env.NO_PROXY = cached.noProxy;
    env.no_proxy = cached.noProxy;
    return env;
  }

  const realBinDir = cachedRealBinDir(binPath, platform, pathApi);
  const extraDirs = [
    binPath ? pathApi.dirname(binPath) : '',
    realBinDir,
    ...getCliExtraDirs(platform, env, opts?.homeDir),
  ].filter(Boolean);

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
  const pathValue = merged.join(delimiter);
  const noProxy = mergeNoProxy(env.NO_PROXY, env.no_proxy);

  if (builtCliEnvPathCache.size >= CLI_ENV_CACHE_MAX_ENTRIES) {
    const oldest = builtCliEnvPathCache.keys().next().value;
    if (oldest !== undefined) builtCliEnvPathCache.delete(oldest);
  }
  builtCliEnvPathCache.set(cacheKey, { pathValue, noProxy, expiresAt: now + CLI_ENV_CACHE_TTL_MS });

  env.PATH = pathValue;
  env.NO_PROXY = noProxy;
  env.no_proxy = noProxy;
  return env;
}

const SAFE_CLI_MODEL_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,255}$/;
const SAFE_CLI_SESSION_ID_RE = /^[a-zA-Z0-9._:-]{1,256}$/;
const SAFE_CLI_EFFORT_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

/**
 * Validates a CLI `--model` argument against a strict character whitelist.
 * Rejects leading dashes (flag injection), quotes, control characters, whitespace,
 * and shell metacharacters (`&|<>^%!;`, etc.) while allowing standard model slugs
 * such as `claude-sonnet-4-5`, `o3-mini`, `gemini-2.5-pro`, `provider/model:tag`, and `models/...`.
 */
export function assertSafeCliModelName(raw: string | undefined, label = 'CLI model'): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (!SAFE_CLI_MODEL_RE.test(trimmed)) {
    throw new Error(`Invalid ${label}: ${JSON.stringify(raw)}`);
  }
  return trimmed;
}

/**
 * Validates a CLI `--resume` / thread session ID against `^[a-zA-Z0-9._:-]+$`
 * and forbids leading dashes to prevent flag injection.
 */
export function assertSafeCliSessionId(raw: string | undefined, label = 'CLI sessionId'): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('-') || !SAFE_CLI_SESSION_ID_RE.test(trimmed)) {
    throw new Error(`Invalid ${label}: ${JSON.stringify(raw)}`);
  }
  return trimmed;
}

/**
 * Validates a CLI reasoning effort argument (`low`, `medium`, `high`, `xhigh`, `max`, etc.).
 */
export function assertSafeCliEffort(raw: string | undefined, label = 'CLI effort'): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (!SAFE_CLI_EFFORT_RE.test(trimmed)) {
    throw new Error(`Invalid ${label}: ${JSON.stringify(raw)}`);
  }
  return trimmed;
}

const CMD_EXE_META_RE = /([()!^"<>&|])/g;

/**
 * Returns true if `bin` resolves to a Windows batch script (`.cmd` or `.bat`)
 * after stripping trailing dots and whitespace that Win32 path normalization ignores.
 */
export function isWindowsBatchFilePath(bin: string): boolean {
  const normalized = bin.replace(/[.\s]+$/, '');
  return /\.(cmd|bat)$/i.test(normalized);
}

/**
 * Escapes an argument for Windows `cmd.exe /d /s /c` invoking a `.cmd`/`.bat` file.
 * Applies CRT backslash/quote escaping followed by double-layer `^` escaping for `cmd.exe`
 * metacharacters (preventing BatBadBut / CVE-2024-27980 quote-state flipping across Pass 1
 * `cmd.exe /c` and Pass 2 batch `%*` expansion). `%` is escaped once as `^%` after the double
 * pass so Pass 1 breaks any `%VAR%` lookup (e.g. `%PATH^%`) and strips `^%` -> `%`, while Pass 2
 * `%*` expansion does not re-expand `%VAR%` and treats `%` literally.
 */
export function escapeCmdExeArg(arg: string): string {
  if (/[\r\n\0]/.test(arg)) {
    throw new Error('CLI argument contains disallowed control characters for Windows batch execution');
  }
  let escaped = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1');
  escaped = `"${escaped}"`;
  escaped = escaped.replace(CMD_EXE_META_RE, '^$1');
  escaped = escaped.replace(CMD_EXE_META_RE, '^$1');
  escaped = escaped.replace(/%/g, '^%');
  return escaped;
}

export interface ResolveWindowsBatchShimOptions {
  env?: NodeJS.ProcessEnv;
  existsSyncImpl?: (p: string) => boolean;
  readFileSyncImpl?: (p: string, encoding: BufferEncoding) => string;
}

export interface WindowsBatchShimResolution {
  command: string;
  args: string[];
}

const MAX_BATCH_SHIM_BYTES = 16_384;
const ALLOWED_SHIM_SET_VARS = new Set(['dp0', '_prog', 'pathext']);
const SAFE_NODE_FLAG_RE = /^--?[a-zA-Z0-9._=-]+$/;
const NODE_SHIM_LINE_RE =
  /(?:^|[&|]\s*)@?(?:"(%_prog%|node(?:\.exe)?|(?:%dp0%|%~dp0)[\\/]*node\.exe|[^"\r\n]+[\\/]node\.exe)"|(node(?:\.exe)?))\s+((?:--?[a-zA-Z0-9._=-]+\s+)*)"([^"\r\n]+\.(?:[cm]?js))"\s+%\*\s*$/i;
const EXE_SHIM_LINE_RE =
  /^@?"([^"\r\n]+\.exe)"(?:\s+((?:--?[a-zA-Z0-9._=-]+\s+)*))?\s*%\*\s*$/i;

function isWindowsStylePath(p: string): boolean {
  return process.platform === 'win32' || /^[a-zA-Z]:[\\/]/.test(p) || p.includes('\\');
}

function expandBatchDp0Path(
  rawPath: string,
  shimDir: string,
  useWinPath: boolean,
): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed || /[\r\n\0"]/.test(trimmed)) return null;
  const pathApi = useWinPath ? path.win32 : path.posix;
  const dp0Match = /^(?:%dp0%|%~dp0)[\\/]*(.*)$/i.exec(trimmed);
  let resolved: string;
  if (dp0Match) {
    const rel = useWinPath ? dp0Match[1] : dp0Match[1].replace(/\\/g, '/');
    resolved = rel ? pathApi.resolve(shimDir, rel) : shimDir;
  } else {
    resolved = useWinPath ? trimmed : trimmed.replace(/\\/g, '/');
  }
  // Reject any remaining unexpanded `%VAR%` batch references.
  if (resolved.includes('%')) return null;
  return resolved;
}

function findWindowsNodeExecutable(
  shimDir: string,
  explicitProg: string | undefined,
  useWinPath: boolean,
  env: NodeJS.ProcessEnv,
  existsFn: (p: string) => boolean,
): string | null {
  const pathApi = useWinPath ? path.win32 : path.posix;
  const candidates: string[] = [];
  const seen = new Set<string>();
  const addCandidate = (p: string | null | undefined) => {
    if (!p) return;
    const key = useWinPath ? p.toLowerCase() : p;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(p);
  };

  if (
    explicitProg &&
    explicitProg.toLowerCase() !== '%_prog%' &&
    !/^node(?:\.exe)?$/i.test(explicitProg) &&
    !/^(?:%dp0%|%~dp0)[\\/]*node\.exe$/i.test(explicitProg)
  ) {
    const resolvedExplicit = expandBatchDp0Path(explicitProg, shimDir, useWinPath);
    if (resolvedExplicit && /\.exe$/i.test(resolvedExplicit)) {
      addCandidate(resolvedExplicit);
    }
  }

  // Match npm `cmd-shim` preference: sibling `node.exe` beside the `.cmd` shim first.
  addCandidate(pathApi.join(shimDir, 'node.exe'));

  const delimiter = useWinPath ? path.win32.delimiter : path.posix.delimiter;
  const pathDirs = readEnvPathValue(env)
    .split(delimiter)
    .map((d) => d.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);
  const extraDirs = useWinPath ? getCliExtraDirs('win32', env) : [];
  for (const dir of [...pathDirs, ...extraDirs]) {
    addCandidate(pathApi.join(dir, 'node.exe'));
  }

  if (useWinPath) {
    if (env.ProgramFiles) addCandidate(path.win32.join(env.ProgramFiles, 'nodejs', 'node.exe'));
    if (env['ProgramFiles(x86)']) addCandidate(path.win32.join(env['ProgramFiles(x86)'], 'nodejs', 'node.exe'));
    addCandidate('C:\\Program Files\\nodejs\\node.exe');
    addCandidate('C:\\Program Files (x86)\\nodejs\\node.exe');
  }

  for (const cand of candidates) {
    try {
      if (existsFn(cand)) return cand;
    } catch {
      /* ignore inaccessible path */
    }
  }
  return null;
}

/**
 * Resolves a standard Windows npm/scoop `.cmd`/`.bat` shim to its direct `node.exe` + JS entry
 * (or target native `.exe`), bypassing `cmd.exe %*` second-pass parsing and the 8,191-char limit.
 * Returns `null` on any ambiguity, custom `SET`/`CALL` logic, or missing binary so callers
 * safely fall back to `cmd.exe /d /s /c` with double-layer escaping.
 */
export function resolveWindowsBatchShim(
  bin: string,
  args: string[],
  opts?: ResolveWindowsBatchShimOptions,
): WindowsBatchShimResolution | null {
  const normalizedBin = bin.replace(/[.\s]+$/, '');
  if (!/\.(cmd|bat)$/i.test(normalizedBin) || /[\r\n\0"%]/.test(normalizedBin)) {
    return null;
  }

  const existsFn = opts?.existsSyncImpl ?? existsSync;
  const readFn = opts?.readFileSyncImpl ?? ((p: string, enc: BufferEncoding) => readFileSync(p, enc));
  const env = opts?.env ?? process.env;

  let content: string;
  try {
    content = readFn(normalizedBin, 'utf8');
  } catch {
    return null;
  }
  if (!content || content.length > MAX_BATCH_SHIM_BYTES) return null;

  const lines = content.split(/\r?\n/);

  // Fail closed if the batch file sets custom environment variables or invokes helper batch scripts.
  for (const rawLine of lines) {
    const trimmed = rawLine.trim().replace(/^@+/, '').trim();
    if (!trimmed || /^::/.test(trimmed) || /^rem(?:\s|$)/i.test(trimmed)) continue;
    const setRe = /(?:^|[&|(]\s*)@?SET\s+([^&|)\r\n]+)/gi;
    for (const setMatch of trimmed.matchAll(setRe)) {
      const rest = setMatch[1].trim();
      if (/^\/[ap]\b/i.test(rest)) return null;
      const varMatch = /^"?([a-zA-Z_][a-zA-Z0-9_]*)=/.exec(rest);
      if (!varMatch || !ALLOWED_SHIM_SET_VARS.has(varMatch[1].toLowerCase())) {
        return null;
      }
    }
    const callRe = /(?:^|[&|(]\s*)@?CALL\s+(\S+)/gi;
    for (const callMatch of trimmed.matchAll(callRe)) {
      if (callMatch[1].toLowerCase() !== ':find_dp0') {
        return null;
      }
    }
  }

  const useWinPath = isWindowsStylePath(normalizedBin);
  const pathApi = useWinPath ? path.win32 : path.posix;
  const shimDir = pathApi.dirname(normalizedBin);

  // 1. Standard npm / scoop Node.js `.cmd` shims (`"%_prog%" "%dp0%\node_modules\...\cli.js" %*`)
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || !trimmed.includes('%*')) continue;
    const match = NODE_SHIM_LINE_RE.exec(trimmed);
    if (!match) continue;

    const progToken = match[1] || match[2];
    const rawFlags = (match[3] || '').trim();
    const rawEntry = match[4];

    const extraNodeFlags = rawFlags ? rawFlags.split(/\s+/).filter(Boolean) : [];
    if (extraNodeFlags.some((flag) => !SAFE_NODE_FLAG_RE.test(flag))) {
      return null;
    }

    const resolvedEntry = expandBatchDp0Path(rawEntry, shimDir, useWinPath);
    if (!resolvedEntry || isWindowsBatchFilePath(resolvedEntry)) continue;
    try {
      if (!existsFn(resolvedEntry)) continue;
    } catch {
      continue;
    }

    const nodeExe = findWindowsNodeExecutable(shimDir, progToken, useWinPath, env, existsFn);
    if (!nodeExe || isWindowsBatchFilePath(nodeExe)) continue;

    return {
      command: nodeExe,
      args: [...extraNodeFlags, resolvedEntry, ...args],
    };
  }

  // 2. Simple Scoop native `.exe` forwarding shims (`@"C:\...\tool.exe" %*`)
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || !trimmed.includes('%*')) continue;
    const match = EXE_SHIM_LINE_RE.exec(trimmed);
    if (!match) continue;

    const rawExe = match[1];
    const rawFlags = (match[2] || '').trim();
    const prefixFlags = rawFlags ? rawFlags.split(/\s+/).filter(Boolean) : [];
    if (prefixFlags.some((flag) => !SAFE_NODE_FLAG_RE.test(flag))) {
      return null;
    }

    const resolvedExe = expandBatchDp0Path(rawExe, shimDir, useWinPath);
    if (!resolvedExe || isWindowsBatchFilePath(resolvedExe)) continue;
    try {
      if (!existsFn(resolvedExe)) continue;
    } catch {
      continue;
    }

    return {
      command: resolvedExe,
      args: [...prefixFlags, ...args],
    };
  }

  return null;
}

export interface ResolvedSpawnCommand {
  command: string;
  args: string[];
  windowsVerbatimArguments: boolean;
  windowsHide: boolean;
}

export interface ResolveCliSpawnOptions extends ResolveWindowsBatchShimOptions {
  platform?: NodeJS.Platform;
  comSpec?: string;
  /** Set to `false` to skip direct shim resolution and force the `cmd.exe` fallback path. */
  resolveBatchShim?: boolean;
}

/**
 * Resolves safe spawn arguments for cross-platform CLI execution.
 * On Windows, Node 20.12+/22+ refuses direct spawning of `.cmd`/`.bat` npm shims without a shell (EINVAL).
 * This first strips Windows-ignored trailing dots/spaces to detect batch scripts, attempts direct
 * resolution of standard npm/scoop `.cmd` shims to `node.exe` + JS entrypoint (or native `.exe`)
 * without any shell, and otherwise wraps `.cmd`/`.bat` in `cmd.exe /d /s /c` with double-layer `^`
 * metacharacter escaping and control-character rejection.
 */
export function resolveCliSpawnCommand(
  bin: string,
  args: string[],
  opts?: ResolveCliSpawnOptions,
): ResolvedSpawnCommand {
  const platform = opts?.platform ?? process.platform;
  if (platform !== 'win32') {
    return { command: bin, args, windowsVerbatimArguments: false, windowsHide: false };
  }
  if (!isWindowsBatchFilePath(bin)) {
    return { command: bin, args, windowsVerbatimArguments: false, windowsHide: true };
  }
  if (/[\r\n\0"%]/.test(bin)) {
    throw new Error('CLI binary path contains disallowed characters for Windows batch execution');
  }

  const normalizedBin = bin.replace(/[.\s]+$/, '');
  if (opts?.resolveBatchShim !== false) {
    const direct = resolveWindowsBatchShim(normalizedBin, args, {
      env: opts?.env,
      existsSyncImpl: opts?.existsSyncImpl,
      readFileSyncImpl: opts?.readFileSyncImpl,
    });
    if (direct && !isWindowsBatchFilePath(direct.command)) {
      return {
        command: direct.command,
        args: direct.args,
        windowsVerbatimArguments: false,
        windowsHide: true,
      };
    }
  }

  const escapedArgs = args.map(escapeCmdExeArg);
  const cmdLine = `"${normalizedBin}"${escapedArgs.length > 0 ? ` ${escapedArgs.join(' ')}` : ''}`;
  const comSpec =
    (opts?.comSpec || opts?.env?.ComSpec || opts?.env?.COMSPEC || process.env.ComSpec || process.env.COMSPEC || 'cmd.exe').trim() ||
    'cmd.exe';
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
  resolveBatchShim?: boolean;
  existsSyncImpl?: (p: string) => boolean;
  readFileSyncImpl?: (p: string, encoding: BufferEncoding) => string;
}

/**
 * Unified cross-platform CLI spawner used across `codex-cli`, `claude-cli`, `agy-cli`, and `execCliSimple`.
 * Directly resolves standard npm/scoop `.cmd` shims to `node.exe` when possible, and safely wraps
 * remaining `.cmd`/`.bat` scripts via `resolveCliSpawnCommand` on Windows (`windowsHide: true`,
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
    env: resolvedEnv,
    resolveBatchShim: options.resolveBatchShim,
    existsSyncImpl: options.existsSyncImpl,
    readFileSyncImpl: options.readFileSyncImpl,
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

export interface TerminateChildProcessOptions {
  platform?: NodeJS.Platform;
  execFileImpl?: typeof execFile;
}

export interface ReapActiveCliProcessesOptions {
  platform?: NodeJS.Platform;
  spawnSyncImpl?: typeof spawnSync;
  killPidImpl?: (pid: number, signal: NodeJS.Signals) => void;
  pids?: Iterable<number>;
}

const WINDOWS_TASKKILL_EXIT_TIMEOUT_MS = 2_000;

export function reapActiveCliProcesses(opts?: ReapActiveCliProcessesOptions): void {
  const resolvedOpts = opts && typeof opts === 'object' ? opts : undefined;
  const platform = resolvedOpts?.platform ?? process.platform;
  const useInternalSet = !resolvedOpts?.pids;
  const targetPids = resolvedOpts?.pids ? [...resolvedOpts.pids] : [...activeCliPids];
  const killPid = resolvedOpts?.killPidImpl ?? ((pid: number, sig: NodeJS.Signals) => process.kill(pid, sig));

  for (const pid of targetPids) {
    if (useInternalSet) clearGroupWatcher(pid);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    if (platform === 'win32') {
      let treeKilled = false;
      try {
        const spawnSyncFn = resolvedOpts?.spawnSyncImpl ?? spawnSync;
        const res = spawnSyncFn('taskkill', ['/PID', String(pid), '/T', '/F'], {
          windowsHide: true,
          timeout: WINDOWS_TASKKILL_EXIT_TIMEOUT_MS,
        });
        treeKilled = !res?.error && res?.status === 0;
      } catch {
        treeKilled = false;
      }
      if (!treeKilled) {
        try {
          killPid(pid, 'SIGKILL');
        } catch {
          /* already exited */
        }
      }
      continue;
    }
    try {
      killPid(-pid, 'SIGKILL');
      continue;
    } catch {
      // Process may not be a group leader; fall back to direct PID kill.
    }
    try {
      killPid(pid, 'SIGKILL');
    } catch {
      /* already exited */
    }
  }
  if (useInternalSet) {
    activeCliPids.clear();
  }
}

export function trackActiveCliProcess(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid || pid <= 0) return;
  if (!cliExitReaperInstalled) {
    cliExitReaperInstalled = true;
    process.on('exit', () => {
      reapActiveCliProcesses();
    });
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

export function terminateChildProcess(
  child: ChildProcess,
  graceMs = 1000,
  opts?: TerminateChildProcessOptions,
): void {
  if (terminatingChildren.has(child)) return;
  const platform = opts?.platform ?? process.platform;
  const pid = child.pid;
  const leaderExited = child.exitCode !== null || child.signalCode !== null;
  const groupStillAlive = platform !== 'win32' && pid ? isProcessGroupAlive(pid) : false;
  if (leaderExited && !groupStillAlive) return;

  terminatingChildren.add(child);

  if (platform === 'win32') {
    const fallbackKill = () => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill();
        } catch {
          /* ignore */
        }
      }
    };

    if (pid && pid > 0) {
      const execFileFn = opts?.execFileImpl ?? execFile;
      try {
        execFileFn(
          'taskkill',
          ['/PID', String(pid), '/T', '/F'],
          { windowsHide: true },
          (err) => {
            if (err) {
              fallbackKill();
            }
            if (child.exitCode !== null || child.signalCode !== null) {
              activeCliPids.delete(pid);
            }
          },
        );
      } catch {
        fallbackKill();
      }

      const fallbackTimer = setTimeout(() => {
        fallbackKill();
        if (child.exitCode !== null || child.signalCode !== null) {
          activeCliPids.delete(pid);
        }
      }, Math.max(50, graceMs));
      fallbackTimer.unref?.();

      child.once('exit', () => {
        clearTimeout(fallbackTimer);
        activeCliPids.delete(pid);
      });
    } else {
      fallbackKill();
    }
    return;
  }

  const killGroup = (sig: NodeJS.Signals) => {
    if (pid && pid > 0) {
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
            detail || tr('命令执行超时（超过 {0} 秒）', Math.max(1, Math.round(effectiveTimeoutMs / 1000))),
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
