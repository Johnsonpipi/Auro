// `npm run dev`: the windows load from Vite's dev server, so edits under src/ show up at once.
// electron/ is compiled in watch mode, and the app restarts after each clean compile.
import { execFileSync, spawn } from 'node:child_process';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createServer } from 'vite';
import { mainElectronProcessPattern } from './start.mjs';

export function devRunningProcessPatterns(root) {
  return [
    mainElectronProcessPattern(join(root, 'node_modules', '.cache', 'auro-dev', 'Auro.app'), 'Electron'),
    mainElectronProcessPattern(join(root, 'node_modules', 'electron', 'dist', 'Electron.app'), 'Electron'),
  ];
}

async function main() {
const root = resolve(import.meta.dirname, '..');
const args = process.argv.slice(2); // passed on to the app, e.g. --no-stealth

// On macOS, `open` would only bring a running copy to the front, and it would keep loading build/renderer.
if (process.platform === 'darwin') {
  for (const pattern of devRunningProcessPatterns(root)) {
    try {
      execFileSync('pgrep', ['-f', pattern], { stdio: 'ignore' });
      console.error('[dev] Auro Dev 已经在运行，先退出开发版，再 npm run dev');
      process.exit(1);
    } catch {
      // not running
    }
  }
}

const server = await createServer({ configFile: join(root, 'vite.config.mts'), root: join(root, 'src'), server: { host: '127.0.0.1' } });
await server.listen();
const url = server.resolvedUrls.local[0];
console.log(`[dev] 页面从 ${url} 加载，改 src/ 会立刻刷新`);

let app = null;
let restarting = false;
let stopping = false;

function signalAppShutdown(proc) {
  if (!proc) return;
  if (process.platform === 'win32') {
    if (proc.connected) {
      try {
        proc.send('shutdown');
        const forceTimer = setTimeout(() => {
          try {
            if (proc.exitCode === null && !proc.killed) proc.kill();
          } catch {
            // already exited
          }
        }, 3000);
        forceTimer.unref?.();
        proc.once('exit', () => clearTimeout(forceTimer));
        return;
      } catch {
        // fall through to kill
      }
    }
    proc.kill();
    return;
  }
  proc.kill('SIGINT'); // start.mjs quits the app, then exits itself
}

function launch() {
  app = spawn(process.execPath, [join(root, 'scripts', 'start.mjs'), ...args], {
    cwd: root,
    stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
    env: { ...process.env, PROMPTER_DEV_URL: url },
  });
  app.on('exit', () => {
    app = null;
    if (restarting && !stopping) {
      restarting = false;
      launch();
    } else {
      if (!stopping) console.log('[dev] 应用已退出');
      stop();
    }
  });
}

function restart() {
  if (!app) return launch();
  if (restarting) return;
  restarting = true;
  console.log('[dev] electron/ 改了，重启应用');
  signalAppShutdown(app);
}

// tsc prints "Found N errors" after every compile; only a clean one (re)starts the app.
const tsc = spawn(process.execPath, [join(root, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', 'tsconfig.build.json', '-w', '--preserveWatchOutput'], { cwd: root });
tsc.on('error', (err) => {
  console.error('[dev] tsc 启动失败:', err.message);
  stop();
});
tsc.on('exit', (code) => {
  if (!stopping) {
    console.error(`[dev] tsc 意外退出 (code=${code})`);
    stop();
  }
});
tsc.stderr.on('data', (chunk) => process.stderr.write(chunk));
let output = '';
tsc.stdout.on('data', (chunk) => {
  output += chunk;
  const lines = output.split('\n');
  output = lines.pop();
  for (const line of lines) {
    const found = /Found (\d+) errors?/.exec(line);
    if (!found) {
      if (/error TS/.test(line)) console.log(line);
      continue;
    }
    if (found[1] === '0') restart();
    else console.log(`[dev] electron/ 有 ${found[1]} 个类型错误，修好后再重启应用`);
  }
});

let stopSentToApp = false;
function stop() {
  if (stopping && !app) return finish();
  stopping = true;
  tsc.kill();
  if (app) {
    if (!stopSentToApp) {
      stopSentToApp = true;
      signalAppShutdown(app);
    }
  } else {
    finish();
  }
}

async function finish() {
  await server.close();
  process.exit(0);
}

process.on('SIGINT', stop);
process.on('SIGTERM', stop);
}

const isDirectRun = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isDirectRun) {
  await main();
}
