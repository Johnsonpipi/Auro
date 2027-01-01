import { rendererRequire } from './test-support/renderer-locale';
import assert from 'node:assert/strict';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import {
  buildCliCandidatePaths,
  windowsAgyCandidates,
  buildCliEnv,
  expandCliExecutableNames,
  resolveCliSpawnCommand,
  spawnCliProcess,
} from './cli-runtime';
import {
  createMirrorProbeScheduler,
  createPlatformMirrorProbeRunner,
  getMirrorProbeCommand,
  parseWindowsMirrorProbeOutput,
  resolveMirrorFuseState,
  SYSTEM_PROFILER_BIN,
  WINDOWS_MIRROR_PROBE_SCRIPT,
  WINDOWS_POWERSHELL_BIN,
} from './displays';

const REPO_ROOT = path.resolve(__dirname, '..');

interface PlatformModule {
  detectAppPlatform(): 'darwin' | 'win32' | 'linux';
  isMacPlatform(platform?: 'darwin' | 'win32' | 'linux'): boolean;
  isWindowsChrome(platform?: 'darwin' | 'win32' | 'linux'): boolean;
  formatShortcutLabel(macLabel: string, platform?: 'darwin' | 'win32' | 'linux'): string;
}

async function loadPlatformModule(mockPlatform?: 'darwin' | 'win32' | 'linux'): Promise<PlatformModule> {
  const src = await readFile(path.join(REPO_ROOT, 'src/shared/platform.ts'), 'utf8');
  const compiled = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  const exportsObj: Record<string, unknown> = {};
  const modObj = { exports: exportsObj };
  const stubRequire = (id: string) => {
    if (id === '../api') return { api: { platform: mockPlatform } };
    return require(id);
  };
  const fn = new Function('exports', 'require', 'module', compiled);
  fn(exportsObj, rendererRequire(stubRequire), modObj);
  return modObj.exports as unknown as PlatformModule;
}

// ── 1. cli-runtime.ts Windows PATH delimiter, candidate discovery & safe `.cmd` spawn ──

test('win-platform-shell: buildCliEnv uses Windows ";" delimiter, includes Windows candidate dirs, normalizes Path casing, and omits macOS homebrew dirs', () => {
  const binPath = 'C:\\Users\\Alice\\AppData\\Roaming\\npm\\codex.cmd';
  const env = buildCliEnv(binPath, {
    platform: 'win32',
    homeDir: 'C:\\Users\\Alice',
    baseEnv: {
      Path: 'C:\\Windows\\System32;C:\\Tools\\Bin;c:\\users\\alice\\appdata\\roaming\\npm',
      APPDATA: 'C:\\Users\\Alice\\AppData\\Roaming',
      LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local',
      USERPROFILE: 'C:\\Users\\Alice',
      ELECTRON_RUN_AS_NODE: '1',
      NODE_OPTIONS: '--inspect=0',
      NO_PROXY: 'internal.corp',
    },
  });

  assert.equal(env.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(env.NODE_OPTIONS, undefined);
  assert.equal('Path' in env, false, 'should collapse mixed-case Windows Path key into PATH');

  const pathStr = env.PATH ?? '';
  assert.equal(pathStr.includes(';'), true, 'Windows PATH must be joined with ";" delimiter');
  const parts = pathStr.split(path.win32.delimiter);
  assert.ok(parts.includes('C:\\Users\\Alice\\AppData\\Roaming\\npm'), 'includes %APPDATA%\\npm');
  assert.ok(parts.includes('C:\\Users\\Alice\\AppData\\Local\\Programs'), 'includes %LOCALAPPDATA%\\Programs');
  assert.ok(parts.includes('C:\\Users\\Alice\\.local\\bin'), 'includes %USERPROFILE%\\.local\\bin');
  assert.ok(parts.includes('C:\\Users\\Alice\\scoop\\shims'), 'includes %USERPROFILE%\\scoop\\shims');
  assert.ok(parts.includes('C:\\Windows\\System32'), 'preserves existing Windows Path entries');
  assert.ok(parts.includes('C:\\Tools\\Bin'), 'preserves existing custom Windows Path entries');
  assert.equal(
    parts.filter((p) => p.toLowerCase() === 'c:\\users\\alice\\appdata\\roaming\\npm').length,
    1,
    'deduplicates Windows PATH entries case-insensitively',
  );
  assert.equal(parts.includes('/opt/homebrew/bin'), false, 'must not inject macOS /opt/homebrew/bin on win32');
  assert.equal(parts.includes('/usr/local/bin'), false, 'must not inject POSIX /usr/local/bin on win32');

  const noProxy = (env.NO_PROXY ?? '').split(',');
  assert.ok(noProxy.includes('127.0.0.1'));
  assert.ok(noProxy.includes('localhost'));
  assert.ok(noProxy.includes('::1'));
  assert.equal(env.NO_PROXY, env.no_proxy);
});

test('win-platform-shell: buildCliCandidatePaths expands .exe/.cmd/.bat suffixes across Windows search dirs for claude, codex, and agy', () => {
  assert.deepEqual(expandCliExecutableNames('claude', 'win32'), ['claude.exe', 'claude.cmd', 'claude.bat']);
  assert.deepEqual(expandCliExecutableNames('claude.cmd', 'win32'), ['claude.cmd']);
  assert.deepEqual(expandCliExecutableNames('claude', 'darwin'), ['claude']);

  const baseEnv: NodeJS.ProcessEnv = {
    Path: 'C:\\Custom\\CliBin;C:\\Tools',
    APPDATA: 'C:\\Users\\Bob\\AppData\\Roaming',
    LOCALAPPDATA: 'C:\\Users\\Bob\\AppData\\Local',
    USERPROFILE: 'C:\\Users\\Bob',
  };

  for (const tool of ['claude', 'codex', 'agy'] as const) {
    const candidates = buildCliCandidatePaths(tool, {
      platform: 'win32',
      baseEnv,
      homeDir: 'C:\\Users\\Bob',
    });
    assert.ok(candidates.includes(`C:\\Custom\\CliBin\\${tool}.exe`), `${tool} checks PATH .exe`);
    assert.ok(candidates.includes(`C:\\Custom\\CliBin\\${tool}.cmd`), `${tool} checks PATH .cmd`);
    assert.ok(candidates.includes(`C:\\Custom\\CliBin\\${tool}.bat`), `${tool} checks PATH .bat`);
    assert.ok(
      candidates.includes(`C:\\Users\\Bob\\AppData\\Roaming\\npm\\${tool}.cmd`),
      `${tool} checks %APPDATA%\\npm`,
    );
    assert.ok(
      candidates.includes(`C:\\Users\\Bob\\AppData\\Local\\Programs\\${tool}.exe`),
      `${tool} checks %LOCALAPPDATA%\\Programs`,
    );
    assert.ok(candidates.includes(`C:\\Users\\Bob\\.local\\bin\\${tool}.exe`), `${tool} checks %USERPROFILE%\\.local\\bin`);
    assert.ok(candidates.includes(`C:\\Users\\Bob\\scoop\\shims\\${tool}.cmd`), `${tool} checks %USERPROFILE%\\scoop\\shims`);
    // Must not prefer extensionless POSIX sh shims on Windows
    assert.equal(
      candidates.includes(`C:\\Users\\Bob\\AppData\\Roaming\\npm\\${tool}`),
      false,
      `${tool} must not pick extensionless POSIX sh shim on Windows`,
    );
  }
});

test('win-platform-shell: resolveCliSpawnCommand safely wraps .cmd/.bat shims on Windows, runs .exe directly, and blocks control-char injection', () => {
  // Windows .exe runs directly without cmd.exe
  const exeSpec = resolveCliSpawnCommand('C:\\Tools\\claude.exe', ['--version'], { platform: 'win32' });
  assert.equal(exeSpec.command, 'C:\\Tools\\claude.exe');
  assert.deepEqual(exeSpec.args, ['--version']);
  assert.equal(exeSpec.windowsVerbatimArguments, false);
  assert.equal(exeSpec.windowsHide, true);

  // Windows .cmd runs through cmd.exe /d /s /c with metacharacters escaped
  const cmdSpec = resolveCliSpawnCommand(
    'C:\\Users\\Alice Smith\\AppData\\Roaming\\npm\\codex.cmd',
    ['exec', 'hello&calc.exe', '%PATH%'],
    { platform: 'win32', comSpec: 'C:\\Windows\\System32\\cmd.exe' },
  );
  assert.equal(cmdSpec.command, 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(cmdSpec.args[0], '/d');
  assert.equal(cmdSpec.args[1], '/s');
  assert.equal(cmdSpec.args[2], '/c');
  assert.equal(cmdSpec.windowsVerbatimArguments, true);
  assert.equal(cmdSpec.windowsHide, true);
  assert.ok(cmdSpec.args[3].includes('^&calc.exe'), 'escapes & metacharacter');
  assert.ok(cmdSpec.args[3].includes('^%PATH^%'), 'escapes % env expansion');

  // Rejects CRLF / NUL / % injection in .cmd path or args
  assert.throws(
    () => resolveCliSpawnCommand('C:\\Tools\\codex.cmd', ['--prompt', 'ok\r\ncalc.exe'], { platform: 'win32' }),
    /disallowed control characters/i,
  );
  assert.throws(
    () => resolveCliSpawnCommand('C:\\Tools\\bad%PATH%.cmd', ['--version'], { platform: 'win32' }),
    /disallowed characters/i,
  );

  // macOS passes through verbatim
  const macSpec = resolveCliSpawnCommand('/opt/homebrew/bin/codex', ['--version'], { platform: 'darwin' });
  assert.equal(macSpec.command, '/opt/homebrew/bin/codex');
  assert.deepEqual(macSpec.args, ['--version']);
  assert.equal(macSpec.windowsVerbatimArguments, false);
});

// ── 2. src/shared/platform.ts formatShortcutLabel & platform predicates ──

test('win-platform-shell: src/shared/platform.ts maps macOS shortcut glyphs to Windows labels and preserves macOS passthrough', async () => {
  const plat = await loadPlatformModule('win32');

  assert.equal(plat.detectAppPlatform(), 'win32');
  assert.equal(plat.isMacPlatform('win32'), false);
  assert.equal(plat.isWindowsChrome('win32'), true);
  assert.equal(plat.isWindowsChrome('linux'), true);
  assert.equal(plat.isWindowsChrome('darwin'), false);

  // Required Windows shortcut mappings
  assert.equal(plat.formatShortcutLabel('⌘J', 'win32'), 'Ctrl+J');
  assert.equal(plat.formatShortcutLabel('⇧⌘Z', 'win32'), 'Ctrl+Shift+Z');
  assert.equal(plat.formatShortcutLabel('⌘↩', 'win32'), 'Ctrl+Enter');
  assert.equal(plat.formatShortcutLabel('⌥⌘Q', 'win32'), 'Ctrl+Alt+Q');
  assert.equal(plat.formatShortcutLabel('⇧⌘↩', 'win32'), 'Ctrl+Shift+Enter');
  assert.equal(plat.formatShortcutLabel('⌘,', 'win32'), 'Ctrl+,');
  assert.equal(plat.formatShortcutLabel('⌥⌘H', 'win32'), 'Ctrl+Alt+H');

  // macOS passthrough preserved verbatim
  assert.equal(plat.formatShortcutLabel('⌘J', 'darwin'), '⌘J');
  assert.equal(plat.formatShortcutLabel('⇧⌘Z', 'darwin'), '⇧⌘Z');
  assert.equal(plat.formatShortcutLabel('⌘↩', 'darwin'), '⌘↩');
  assert.equal(plat.formatShortcutLabel('⌥⌘Q', 'darwin'), '⌥⌘Q');
});

// ── 3. package.json, scripts/package-win.mjs, main.ts, stage.ts & UI copy hygiene ──

test('win-platform-shell: package.json uses cross-platform fs.rmSync (zero rm -rf) and declares package:win', async () => {
  const pkg = JSON.parse(await readFile(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
    scripts: Record<string, string>;
  };

  for (const [name, cmd] of Object.entries(pkg.scripts)) {
    assert.equal(cmd.includes('rm -rf'), false, `package.json script "${name}" must not contain Unix-only "rm -rf"`);
  }
  assert.match(pkg.scripts.build, /rmSync\(['"]build['"]/);
  assert.match(pkg.scripts.test, /rmSync\(['"]build-test['"]/);
  assert.equal(pkg.scripts['package:win'], 'node scripts/package-win.mjs');
});

test('win-platform-shell: scripts/package-win.mjs resolves Windows runtime cleanly and patches Electron Fuses in .exe', async () => {
  const importEsm = new Function('u', 'return import(u)') as (u: string) => Promise<unknown>;
  const winPkgMod = (await importEsm(pathToFileURL(path.join(REPO_ROOT, 'scripts/package-win.mjs')).href)) as {
    WIN_RUNTIME_DEPS: string[];
    shouldBundleWinDep: (pkgName: string) => boolean;
    parseVersionTuple: (version: string) => number[];
    renderNsisScript: (opts: {
      productName: string;
      version: string;
      description: string;
      sourceDir: string;
      outputExe: string;
      estimatedSizeKb?: number;
      installedFiles?: string[];
      installedDirs?: string[];
    }) => string;
    resolveWindowsElectronDist: (
      root: string,
      opts?: { platform?: string; env?: NodeJS.ProcessEnv; arch?: string; homeDir?: string },
    ) => { kind: string; path?: string; reason?: string };
    patchWindowsExeFuses: (exePath: string) => { exePath: string; patchedSlices: number; before: string; after: string };
  };
  assert.ok(
    winPkgMod.WIN_RUNTIME_DEPS.includes('pdfjs-dist'),
    'WIN_RUNTIME_DEPS must include pdfjs-dist for Windows PDF parsing & rendering',
  );
  assert.ok(winPkgMod.WIN_RUNTIME_DEPS.includes('parse5'));
  assert.ok(winPkgMod.WIN_RUNTIME_DEPS.includes('jszip'));
  assert.ok(winPkgMod.WIN_RUNTIME_DEPS.includes('echarts'));
  assert.equal(winPkgMod.shouldBundleWinDep('pdfjs-dist'), true);
  assert.equal(winPkgMod.shouldBundleWinDep('@napi-rs/canvas'), false);
  assert.equal(winPkgMod.shouldBundleWinDep('@napi-rs/canvas-darwin-arm64'), false);
  assert.equal(winPkgMod.shouldBundleWinDep('foo-linux-x64'), false);
  assert.deepEqual(winPkgMod.parseVersionTuple('0.1.1'), [0, 1, 1, 0]);

  const nsi = winPkgMod.renderNsisScript({
    productName: 'Auro',
    version: '0.1.1',
    description: 'Auro — 汇报与答辩隐身搭档',
    sourceDir: '/tmp/Auro-win32-x64',
    outputExe: '/tmp/Auro-0.1.1-Setup-x64.exe',
    estimatedSizeKb: 420000,
    installedFiles: ['Auro.exe', 'ffmpeg.dll'],
    installedDirs: ['resources', 'locales'],
  });
  assert.match(nsi, /Unicode true/);
  assert.match(nsi, /SetCompressor \/SOLID lzma/);
  assert.match(nsi, /RequestExecutionLevel user/);
  assert.match(nsi, /MUI_PAGE_DIRECTORY/);
  for (const name of ['AuroCore', 'AuroShortcut', 'AuroUninstall']) {
    assert.ok(nsi.includes('LangString ' + name + ' ${LANG_ENGLISH}'));
    assert.ok(nsi.includes('LangString ' + name + ' ${LANG_SIMPCHINESE}'));
    assert.ok(nsi.includes('$(' + name + ')'));
  }
  assert.doesNotMatch(nsi, /!define MUI_FINISHPAGE_RUN_TEXT/, 'use the local language provided by NSIS');
  assert.match(nsi, /MUI_FINISHPAGE_RUN "\$INSTDIR\\\$\{APP_EXE\}"/);
  assert.match(nsi, /Uninstall\\Auro/);
  assert.match(nsi, /RMDir \/r "\$INSTDIR\\resources"/);
  assert.match(nsi, /Delete "\$INSTDIR\\Auro\.exe"/);
  assert.doesNotMatch(nsi, /RMDir \/r "\$INSTDIR"\s*$/m, 'uninstaller must not recursively wipe an arbitrary $INSTDIR');

  const macPkgMod = (await importEsm(pathToFileURL(path.join(REPO_ROOT, 'scripts/package-mac.mjs')).href)) as {
    ELECTRON_FUSE_SENTINEL: string;
  };

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'auro-pkg-win-test-'));
  try {
    // Missing dist on macOS (isolated homeDir without cached zip) returns actionable error instructions
    const missing = winPkgMod.resolveWindowsElectronDist(tmpDir, {
      platform: 'darwin',
      env: {},
      homeDir: tmpDir,
    });
    assert.equal(missing.kind, 'missing');
    assert.match(missing.reason ?? '', /ELECTRON_WIN_ZIP|ELECTRON_WIN_DIST/);

    // Explicit ELECTRON_WIN_DIST containing electron.exe resolves as 'dir'
    const fakeDist = path.join(tmpDir, 'win-electron');
    await mkdir(fakeDist, { recursive: true });
    const fakeExe = path.join(fakeDist, 'electron.exe');
    const fuseBuf = Buffer.concat([
      Buffer.from('MZ\x90\x00'),
      Buffer.from(macPkgMod.ELECTRON_FUSE_SENTINEL, 'ascii'),
      Buffer.from([1, 9]),
      Buffer.from('101100011', 'ascii'),
    ]);
    await writeFile(fakeExe, fuseBuf);

    const found = winPkgMod.resolveWindowsElectronDist(tmpDir, {
      platform: 'darwin',
      env: { ELECTRON_WIN_DIST: fakeDist },
    });
    assert.equal(found.kind, 'dir');
    assert.equal(found.path, fakeDist);

    // Patching fuses in Windows exe updates bytes deterministically
    const patched = winPkgMod.patchWindowsExeFuses(fakeExe);
    assert.equal(patched.patchedSlices, 1);
    assert.equal(patched.before, '101100011');
    assert.equal(patched.after, '010000011');
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('win-platform-shell: main.ts, stage.ts, dev.mjs, start.mjs and UI files guard macOS-only APIs and strings', async () => {
  const [mainSrc, stageSrc, devSrc, startSrc, wikiSrc, sheetSrc] = await Promise.all([
    readFile(path.join(REPO_ROOT, 'electron/main.ts'), 'utf8'),
    readFile(path.join(REPO_ROOT, 'electron/stage.ts'), 'utf8'),
    readFile(path.join(REPO_ROOT, 'scripts/dev.mjs'), 'utf8'),
    readFile(path.join(REPO_ROOT, 'scripts/start.mjs'), 'utf8'),
    readFile(path.join(REPO_ROOT, 'src/prep/WikiPage.tsx'), 'utf8'),
    readFile(path.join(REPO_ROOT, 'src/prep/projects/ProjectEditorialSheet.tsx'), 'utf8'),
  ]);

  // main.ts gates macOS-only setVisibleOnAllWorkspaces options and quits on window-all-closed on non-darwin
  assert.match(mainSrc, /if \(process\.platform === 'darwin'\)[\s\S]*?skipTransformProcessType:\s*true/);
  assert.match(mainSrc, /win\.setVisibleOnAllWorkspaces\(true\);/);
  assert.match(mainSrc, /app\.on\(\s*'window-all-closed'[\s\S]*?process\.platform !== 'darwin'[\s\S]*?app\.quit\(\)/);

  // stage.ts gates macOS-only simpleFullScreen and uses setFullScreen on Windows/Linux
  assert.match(stageSrc, /if \(process\.platform === 'darwin'\)[\s\S]*?setSimpleFullScreen\(true\)/);
  assert.match(stageSrc, /win\.setFullScreen\(true\)/);
  assert.match(stageSrc, /win\.setFullScreen\(false\)/);

  // dev.mjs gates pgrep on darwin; start.mjs supports direct Electron spawn on non-darwin
  assert.match(devSrc, /if \(process\.platform === 'darwin'\)[\s\S]*?pgrep/);
  assert.match(startSrc, /if \(process\.platform !== 'darwin'\)[\s\S]*?runDirectElectron/);

  // WikiPage & ProjectEditorialSheet gate Finder copy behind isWindowsChrome()
  assert.match(wikiSrc, /isWindowsChrome\(\)\s*\?\s*tr\('在资源管理器中打开资料目录'\)\s*:\s*tr\('在 Finder 中打开资料目录'\)/);
  assert.match(sheetSrc, /isWindowsChrome\(\)\s*\?\s*tr\('在资源管理器中打开目录'\)\s*:\s*tr\('在 Finder 中打开目录'\)/);
});

// ── 4. P1 #1: Windows Display Mirror Probe (QueryDisplayConfig via PowerShell) ──

test('win-platform-shell (P1 #1): parseWindowsMirrorProbeOutput detects mirrored, extended, and unknown states accurately', () => {
  // Explicit clone topology (DISPLAYCONFIG_TOPOLOGY_CLONE = 0x2) + duplicate source
  assert.equal(
    parseWindowsMirrorProbeOutput(JSON.stringify({ mirrored: true, topology: 2, activePaths: 2, duplicateSources: 1 })),
    'mirrored',
  );
  // Clone topology even if mirrored flag omitted
  assert.equal(
    parseWindowsMirrorProbeOutput(JSON.stringify({ mirrored: false, topology: 2, activePaths: 2, duplicateSources: 0 })),
    'mirrored',
  );
  // Hybrid 3-monitor setup where 2 outputs clone one source while topology != CLONE
  assert.equal(
    parseWindowsMirrorProbeOutput(JSON.stringify({ mirrored: false, topology: 4, activePaths: 3, duplicateSources: 1 })),
    'mirrored',
  );
  // Raw active paths array with duplicate (adapterId, sourceId)
  assert.equal(
    parseWindowsMirrorProbeOutput(
      JSON.stringify({
        paths: [
          { adapterId: '0:1234', sourceId: 0 },
          { adapterId: '0:1234', sourceId: 0 },
        ],
      }),
    ),
    'mirrored',
  );

  // Extended desktop (distinct sources, non-clone topology)
  assert.equal(
    parseWindowsMirrorProbeOutput(JSON.stringify({ mirrored: false, topology: 4, activePaths: 2, duplicateSources: 0 })),
    'extended',
  );
  // Single monitor (1 active path, 0 duplicate sources)
  assert.equal(
    parseWindowsMirrorProbeOutput(JSON.stringify({ mirrored: false, topology: 1, activePaths: 1, duplicateSources: 0 })),
    'extended',
  );
  // Raw active paths array with distinct sources
  assert.equal(
    parseWindowsMirrorProbeOutput(
      JSON.stringify({
        paths: [
          { adapterId: '0:1234', sourceId: 0 },
          { adapterId: '0:1234', sourceId: 1 },
        ],
      }),
    ),
    'extended',
  );

  // Multiline output with trailing JSON line
  assert.equal(
    parseWindowsMirrorProbeOutput(
      `some diagnostic warning\r\n${JSON.stringify({ mirrored: true, topology: 2, activePaths: 2, duplicateSources: 1 })}\r\n`,
    ),
    'mirrored',
  );

  // Errors, empty, or malformed output -> 'unknown'
  assert.equal(parseWindowsMirrorProbeOutput(JSON.stringify({ error: 'QueryDisplayConfig failed: 87' })), 'unknown');
  assert.equal(parseWindowsMirrorProbeOutput(''), 'unknown');
  assert.equal(parseWindowsMirrorProbeOutput('   \r\n'), 'unknown');
  assert.equal(parseWindowsMirrorProbeOutput('not-json'), 'unknown');
});

test('win-platform-shell (P1 #1): Windows mirror probe runner uses hidden PowerShell QueryDisplayConfig and drives mirrorFused state', async () => {
  const winCmd = getMirrorProbeCommand('win32');
  assert.ok(winCmd);
  assert.equal(winCmd.bin, WINDOWS_POWERSHELL_BIN);
  assert.equal(winCmd.windowsHide, true);
  assert.ok(winCmd.args.includes('-NoProfile'));
  assert.ok(winCmd.args.includes('-NonInteractive'));
  assert.match(WINDOWS_MIRROR_PROBE_SCRIPT, /user32\.dll/);
  assert.match(WINDOWS_MIRROR_PROBE_SCRIPT, /QueryDisplayConfig/);
  assert.match(WINDOWS_MIRROR_PROBE_SCRIPT, /QDC_ONLY_ACTIVE_PATHS/);
  assert.match(WINDOWS_MIRROR_PROBE_SCRIPT, /DISPLAYCONFIG_TOPOLOGY_CLONE/);

  const macCmd = getMirrorProbeCommand('darwin');
  assert.ok(macCmd);
  assert.equal(macCmd.bin, SYSTEM_PROFILER_BIN);
  assert.equal(getMirrorProbeCommand('linux'), null);

  const calls: Array<{ file: string; windowsHide?: boolean }> = [];
  let nextResult: { err: Error | null; stdout: string } = {
    err: null,
    stdout: JSON.stringify({ mirrored: true, topology: 2, activePaths: 2, duplicateSources: 1 }),
  };
  const runner = createPlatformMirrorProbeRunner('win32', (file, _args, opts, cb) => {
    calls.push({ file, windowsHide: opts.windowsHide });
    cb(nextResult.err, nextResult.stdout, '');
  });
  const scheduled = createMirrorProbeScheduler(runner);

  // Mirrored Windows projector triggers mirrorFused
  const probe1 = await scheduled();
  assert.equal(probe1, 'mirrored');
  assert.equal(resolveMirrorFuseState(true, false, probe1), true);
  assert.equal(calls[0]?.file, WINDOWS_POWERSHELL_BIN);
  assert.equal(calls[0]?.windowsHide, true);

  // Extended desktop clears mirrorFused
  nextResult = {
    err: null,
    stdout: JSON.stringify({ mirrored: false, topology: 4, activePaths: 2, duplicateSources: 0 }),
  };
  const probe2 = await scheduled();
  assert.equal(probe2, 'extended');
  assert.equal(resolveMirrorFuseState(true, true, probe2), false);

  // PowerShell error returns 'unknown' and preserves active mirrorFused
  nextResult = { err: new Error('timeout'), stdout: '' };
  const probe3 = await scheduled();
  assert.equal(probe3, 'unknown');
  assert.equal(resolveMirrorFuseState(true, true, probe3), true);
});

// ── 5. P1 #5: Unified spawnCliProcess across codex-cli, claude-cli, and agy-cli ──

test('win-platform-shell (P1 #5): spawnCliProcess routes Windows .cmd shims through cmd.exe and runs .exe / macOS directly', () => {
  const captured: Array<{ command: string; args: readonly string[]; options: SpawnOptions }> = [];
  const fakeSpawn = ((command: string, args: readonly string[], options: SpawnOptions) => {
    captured.push({ command, args, options });
    return new EventEmitter() as unknown as ChildProcess;
  }) as unknown as typeof import('child_process').spawn;

  // 1. Windows .cmd shim -> cmd.exe /d /s /c with verbatim args & hidden window, not detached
  spawnCliProcess('C:\\Users\\Alice\\AppData\\Roaming\\npm\\codex.cmd', ['exec', '--json', '-'], {
    platform: 'win32',
    cwd: 'C:\\Temp',
    env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe', PATH: 'C:\\Windows\\System32' },
    spawnImpl: fakeSpawn,
  });
  assert.equal(captured.length, 1);
  assert.equal(captured[0].command, 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(captured[0].args[0], '/d');
  assert.equal(captured[0].args[1], '/s');
  assert.equal(captured[0].args[2], '/c');
  assert.ok(captured[0].args[3].includes('codex.cmd'));
  assert.equal(captured[0].options.windowsVerbatimArguments, true);
  assert.equal(captured[0].options.windowsHide, true);
  assert.equal(captured[0].options.detached, false);
  assert.equal(captured[0].options.cwd, 'C:\\Temp');

  // 2. Windows .exe -> spawned directly with windowsHide: true, no cmd.exe wrapper
  spawnCliProcess('C:\\Tools\\claude.exe', ['-p', '--output-format', 'stream-json'], {
    platform: 'win32',
    env: { PATH: 'C:\\Tools' },
    spawnImpl: fakeSpawn,
  });
  assert.equal(captured.length, 2);
  assert.equal(captured[1].command, 'C:\\Tools\\claude.exe');
  assert.deepEqual(captured[1].args, ['-p', '--output-format', 'stream-json']);
  assert.equal(captured[1].options.windowsVerbatimArguments, false);
  assert.equal(captured[1].options.windowsHide, true);
  assert.equal(captured[1].options.detached, false);

  // 3. macOS binary -> spawned directly, detached: true
  spawnCliProcess('/opt/homebrew/bin/agy', ['acp', '--sandbox'], {
    platform: 'darwin',
    env: { PATH: '/opt/homebrew/bin:/usr/bin' },
    spawnImpl: fakeSpawn,
  });
  assert.equal(captured.length, 3);
  assert.equal(captured[2].command, '/opt/homebrew/bin/agy');
  assert.deepEqual(captured[2].args, ['acp', '--sandbox']);
  assert.equal(captured[2].options.windowsVerbatimArguments, false);
  assert.equal(captured[2].options.windowsHide, false);
  assert.equal(captured[2].options.detached, true);
});

test('win-platform-shell (P1 #5): codex-cli.ts, claude-cli.ts, and agy-cli.ts route ALL process spawns through spawnCliProcess', async () => {
  const [codexSrc, claudeSrc, agySrc] = await Promise.all([
    readFile(path.join(REPO_ROOT, 'electron/codex-cli.ts'), 'utf8'),
    readFile(path.join(REPO_ROOT, 'electron/claude-cli.ts'), 'utf8'),
    readFile(path.join(REPO_ROOT, 'electron/agy-cli.ts'), 'utf8'),
  ]);

  for (const [name, src, expectedCalls] of [
    ['codex-cli.ts', codexSrc, 2],
    ['claude-cli.ts', claudeSrc, 2],
    ['agy-cli.ts', agySrc, 4],
  ] as const) {
    assert.doesNotMatch(src, /\bspawn\s*\(/, `${name} must not call child_process.spawn() directly`);
    assert.doesNotMatch(
      src,
      /from\s+['"](?:node:)?child_process['"]/,
      `${name} must route all spawns through cli-runtime.spawnCliProcess`,
    );
    const calls = src.match(/\bspawnCliProcess\s*\(/g) ?? [];
    assert.equal(calls.length, expectedCalls, `${name} expected ${expectedCalls} spawnCliProcess() calls, got ${calls.length}`);
  }
});

test('win-platform-shell: Plan B1 custom Windows controls and API Key clear dialog / atomic write hardening', async () => {
  const [mainSrc, prepCss, winCtrlSrc, settingsPageSrc, settingsSvcSrc] = await Promise.all([
    readFile(path.join(REPO_ROOT, 'electron/main.ts'), 'utf8'),
    readFile(path.join(REPO_ROOT, 'src/prep/prep.css'), 'utf8'),
    readFile(path.join(REPO_ROOT, 'src/prep/WindowControls.tsx'), 'utf8'),
    readFile(path.join(REPO_ROOT, 'src/prep/SettingsPage.tsx'), 'utf8'),
    readFile(path.join(REPO_ROOT, 'electron/settings.ts'), 'utf8'),
  ]);

  // Plan B1: hidden titlebar without bulky native titleBarOverlay + custom window IPC handlers
  assert.doesNotMatch(mainSrc, /titleBarOverlay:\s*\{/);
  assert.match(mainSrc, /'window:minimize'/);
  assert.match(mainSrc, /'window:toggle-maximize'/);
  assert.match(mainSrc, /'window:close'/);
  assert.match(mainSrc, /'window:is-maximized'/);
  assert.match(prepCss, /--win-controls-inset:\s*112px/);
  assert.match(prepCss, /\.win-controls__btn\s*\{[\s\S]*?width:\s*28px;[\s\S]*?height:\s*28px;/);
  assert.match(winCtrlSrc, /minimizeWindow/);
  assert.match(winCtrlSrc, /toggleMaximizeWindow/);
  assert.match(winCtrlSrc, /closeWindow/);

  // API Key clear uses direct modal.confirm (not Popconfirm) and does not swallow clear errors
  assert.match(settingsPageSrc, /const confirmClear = \(\) => \{[\s\S]*?modal\.confirm\(/);
  assert.doesNotMatch(settingsPageSrc, /await patchSelected\(\{ apiKey: null \}\)\.catch\(\(\) => \{\}\)/);
  assert.match(settingsSvcSrc, /RETRYABLE_WIN_RENAME_CODES/);
});

test('standalone agy resolves without PATH and follows relocated Windows user profiles', () => {
  for (const local of ['C:/Users/Bob/AppData/Local', 'E:/Profiles/Test User/Local']) {
    const candidates = buildCliCandidatePaths('agy', {
      platform: 'win32', baseEnv: { Path: 'D:/ppt_app', LOCALAPPDATA: local },
    });
    const exe = path.win32.join(local, 'agy', 'bin', 'agy.exe');
    assert.ok(candidates.includes(exe));
    assert.ok(candidates.indexOf(path.win32.join('D:/ppt_app', 'agy.exe')) < candidates.indexOf(exe));
  }
  const fallback = buildCliCandidatePaths('agy', { platform: 'win32', baseEnv: { USERPROFILE: 'E:/User' } });
  assert.ok(fallback.includes(path.win32.join('E:/User', 'AppData', 'Local', 'agy', 'bin', 'agy.exe')));
});

test('Windows agy accepts a custom install folder, file or PATH on a different drive', () => {
  const exe = path.win32.normalize('D:/ppt_app/agy.exe');
  assert.equal(windowsAgyCandidates('D:/ppt_app/')[0], exe);
  assert.deepEqual(windowsAgyCandidates('"D:/ppt_app/agy.exe"'), [exe]);
  assert.ok(windowsAgyCandidates('D:/Apps With Spaces/').includes(path.win32.normalize('D:/Apps With Spaces/bin/agy.exe')));
  assert.ok(windowsAgyCandidates('E:/我的工具').includes(path.win32.normalize('E:/我的工具/agy/bin/agy.exe')));
  assert.deepEqual(windowsAgyCandidates('relative/path'), []);
  const registered = buildCliCandidatePaths('agy', {
    platform: 'win32', baseEnv: { Path: 'C:/Windows', LOCALAPPDATA: 'C:/Local' }, registeredPath: ['D:/ppt_app'],
  });
  assert.ok(registered.indexOf(exe) >= 0);
  assert.ok(registered.indexOf(exe) < registered.indexOf(path.win32.normalize('C:/Local/agy/bin/agy.exe')));
  assert.equal(buildCliCandidatePaths('agy', { platform: 'win32', baseEnv: { Path: '"D:/ppt_app"' } })[0], exe);
});
