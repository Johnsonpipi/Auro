// Starts the app as its own macOS app rather than as a child of the terminal.
//
// macOS charges system audio recording, the microphone and PowerPoint control to whichever app
// launched the process, and refuses system audio to any app that doesn't declare it. Terminal
// doesn't, so `electron .` from there can never hear the other side of an online meeting.
import { execFile, execFileSync, spawn } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { permissionStringsUpdate } from './mac-permissions.mjs';

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Builds an anchored pgrep/pkill `-f` pattern matching ONLY the main Electron process executable
 * (excluding Helper / GPU / Renderer / Plugin child processes so `before-quit` flushes cleanly).
 */
export function mainElectronProcessPattern(appPath, executableName = 'Electron') {
  const mainBin = join(appPath, 'Contents', 'MacOS', executableName);
  return `^${escapeRegex(mainBin)}( |$)`;
}

export function resolveElectronBinary(root, platform = process.platform) {
  const electronDir = join(root, 'node_modules', 'electron');
  const pathTxt = join(electronDir, 'path.txt');
  if (existsSync(pathTxt)) {
    const rel = readFileSync(pathTxt, 'utf8').trim();
    if (rel) {
      const candidate = join(electronDir, 'dist', rel);
      if (existsSync(candidate)) return candidate;
    }
  }
  if (platform === 'darwin') {
    return join(electronDir, 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron');
  }
  return join(electronDir, 'dist', platform === 'win32' ? 'electron.exe' : 'electron');
}

function runDirectElectron(root) {
  const electronDir = join(root, 'node_modules', 'electron');
  const launchEnv = join(root, 'build', 'launch-env.json');
  try {
    rmSync(launchEnv, { force: true });
  } catch {
    // best-effort cleanup
  }

  let electronBin = resolveElectronBinary(root, process.platform);
  if (!existsSync(electronBin)) {
    execFileSync(process.execPath, [join(electronDir, 'cli.js'), '--version'], { stdio: 'inherit' });
    electronBin = resolveElectronBinary(root, process.platform);
  }
  if (!existsSync(electronBin)) {
    console.error(`[start] 未找到 Electron 可执行文件：${electronBin}`);
    process.exit(1);
  }

  const child = spawn(electronBin, [root, ...process.argv.slice(2)], {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env },
  });
  console.log('Auro Dev 已启动');

  let terminated = false;
  const terminateChild = () => {
    if (terminated) return;
    terminated = true;
    if (child.exitCode !== null || child.signalCode !== null) return;
    if (process.platform === 'win32') {
      try {
        child.kill();
      } catch {
        // ignore
      }
      if (child.pid) {
        const forceTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null && child.pid) {
            execFile('taskkill', ['/pid', String(child.pid), '/t', '/f'], () => {});
          }
        }, 1500);
        forceTimer.unref?.();
        child.once('exit', () => clearTimeout(forceTimer));
      }
      return;
    }
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
  };

  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, terminateChild);
  }
  process.on('message', (msg) => {
    if (msg === 'shutdown') terminateChild();
  });

  child.on('error', (err) => {
    console.error('[start] 无法启动 Auro:', err.message);
    process.exit(1);
  });
  child.on('exit', (code) => {
    process.exit(code ?? 0);
  });
}

export function prepareMacDevBundle(root) {
  const electron = join(root, 'node_modules', 'electron');
  const pristineApp = join(electron, 'dist', 'Electron.app');
  // Clone into a cached dev bundle inside node_modules/.cache so we never mutate pristine Electron.app
  // (which scripts/package-mac.mjs copies for release) while preserving stable path/signature across `rm -rf build`.
  const devCacheDir = join(root, 'node_modules', '.cache', 'auro-dev');
  const app = join(devCacheDir, 'Auro.app');
  const stampFile = join(devCacheDir, '.electron-version');
  const plist = join(app, 'Contents', 'Info.plist');
  const iconName = 'auro.icns';
  const sourceIcon = join(root, 'assets', 'icon', iconName);
  const bundleIcon = join(app, 'Contents', 'Resources', iconName);
  const IDENTITY = {
    CFBundleIdentifier: 'local.prompter.app.dev',
    CFBundleName: 'Auro Dev',
    CFBundleDisplayName: 'Auro Dev',
    CFBundleDevelopmentRegion: 'en',
    CFBundleIconFile: iconName,
    NSMicrophoneUsageDescription: '听取你的讲解语音以驱动提词跟随与会议转写',
    NSAudioCaptureUsageDescription: '在你启动线上会议录音后采集系统音频，用于录音和转写',
    NSScreenCaptureUsageDescription: '用于获取线上会议的系统音频，请在录制前征得参会者同意',
    NSAppleEventsUsageDescription: '读取并控制 PowerPoint 的放映',
  };
  const mainBinaryPattern = mainElectronProcessPattern(app, 'Electron');

  function isAppRunning() {
    try {
      execFileSync('pgrep', ['-f', mainBinaryPattern], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  }

  function plistValue(key) {
    try {
      // plutil ends its output with a newline.
      return execFileSync('plutil', ['-extract', key, 'raw', '-o', '-', plist], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trimEnd();
    } catch {
      return null;
    }
  }

  // Electron downloads its binary on first run.
  if (!existsSync(pristineApp)) {
    execFileSync(process.execPath, [join(electron, 'cli.js'), '--version'], { stdio: 'inherit' });
  }

  const electronVersion = (() => {
    try {
      return JSON.parse(readFileSync(join(electron, 'package.json'), 'utf8')).version || '';
    } catch {
      return '';
    }
  })();
  const cachedVersion = existsSync(stampFile) ? readFileSync(stampFile, 'utf8').trim() : '';

  if (!existsSync(app) || (electronVersion && cachedVersion !== electronVersion)) {
    if (isAppRunning()) {
      console.warn('[start] Auro Dev 正在运行，跳过缓存 Electron 副本更新（退出后再次启动将自动应用）');
    } else {
      mkdirSync(devCacheDir, { recursive: true });
      rmSync(app, { recursive: true, force: true });
      execFileSync('ditto', [pristineApp, app], { stdio: 'inherit' });
      if (electronVersion) writeFileSync(stampFile, `${electronVersion}\n`, 'utf8');
    }
  }

  const stale = Object.entries(IDENTITY).filter(([key, value]) => plistValue(key) !== value);
  const hasSourceIcon = existsSync(sourceIcon);
  const iconChanged =
    hasSourceIcon && (!existsSync(bundleIcon) || !readFileSync(bundleIcon).equals(readFileSync(sourceIcon)));

  const updatePermissions = permissionStringsUpdate(root, dirname(bundleIcon));
  if (stale.length || iconChanged || updatePermissions) {
    if (isAppRunning()) {
      throw new Error('[start] 请退出正在运行的开发版，再更新 Auro Dev 的应用标识或签名。');
    }
    if (iconChanged) copyFileSync(sourceIcon, bundleIcon);
    updatePermissions?.();
    for (const [key, value] of stale) execFileSync('plutil', ['-replace', key, '-string', value, plist]);
    // Only when something changed: macOS ties granted permissions to the signature.
    execFileSync('codesign', ['--force', '--deep', '--sign', '-', app], { stdio: ['ignore', 'ignore', 'inherit'] });
  }

  return { app, mainBinaryPattern, isAppRunning };
}

function main() {
  const root = resolve(import.meta.dirname, '..');
  if (process.platform !== 'darwin') {
    runDirectElectron(root);
    return;
  }
  const { app, mainBinaryPattern, isAppRunning } = prepareMacDevBundle(root);
  const log = join(root, 'build', 'app.log');
  const launchEnv = join(root, 'build', 'launch-env.json');

  // `open` doesn't pass the shell's environment on, and its --env would show these in `ps` for as
  // long as the app runs, so they go in a private file that the app deletes as soon as it starts.
  // PROMPTER_DEV_URL comes from scripts/dev.mjs: load the pages from Vite instead of build/renderer.
  const KEPT_ENV = [
    'GEMINI_API_KEY',
    'GEMINI_MODEL',
    'OPENAI_API_KEY',
    'DASHSCOPE_API_KEY',
    'DEEPSEEK_API_KEY',
    'SILICONFLOW_API_KEY',
    'PROMPTER_DEV_URL',
  ];

  function cleanupLaunchEnv() {
    try {
      rmSync(launchEnv, { force: true });
    } catch {
      // best-effort cleanup
    }
  }

  mkdirSync(dirname(launchEnv), { recursive: true });
  cleanupLaunchEnv();
  if (!isAppRunning()) {
    const kept = Object.fromEntries(KEPT_ENV.filter((name) => process.env[name]).map((name) => [name, process.env[name]]));
    writeFileSync(launchEnv, JSON.stringify(kept), { mode: 0o600 });
    chmodSync(launchEnv, 0o600);
  }

  const opened = spawn('open', ['-W', '--stdout', log, '--stderr', log, app, '--args', root, ...process.argv.slice(2)], {
    stdio: 'inherit',
  });
  console.log(`Auro Dev 已启动，日志在 ${log}`);

  let terminated = false;
  const terminateApp = () => {
    cleanupLaunchEnv();
    if (terminated) return;
    terminated = true;
    // Signal ONLY the main Electron process so Helper/Renderer windows stay alive through `before-quit` teardown.
    execFile('pkill', ['-TERM', '-f', mainBinaryPattern], () => {});
  };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, terminateApp);
  }
  opened.on('error', (err) => {
    cleanupLaunchEnv();
    console.error('[start] 无法启动 Auro:', err.message);
    process.exit(1);
  });
  opened.on('exit', (code) => {
    cleanupLaunchEnv();
    process.exit(code ?? 0);
  });
}

const isDirectRun = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isDirectRun) {
  main();
}
