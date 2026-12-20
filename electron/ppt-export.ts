import { execFile } from 'child_process';
import { randomBytes } from 'crypto';
import { existsSync, realpathSync } from 'fs';
import { mkdir, open, rename, rm, stat } from 'fs/promises';
import * as path from 'path';
import { PresentationInfo } from './types';

function makeAbortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason;
  return Object.assign(new Error('Aborted'), { name: 'AbortError' });
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; code?: string };
  return e.name === 'AbortError' || e.code === 'ABORT_ERR';
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise((r) => setTimeout(r, ms));
  if (signal.aborted) return Promise.reject(makeAbortError(signal));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(makeAbortError(signal));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

// Paths go in through `argv` rather than being spliced into the script, so quotes in file names are safe.
function run(command: string, args: string[], timeoutMs: number, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) return Promise.reject(makeAbortError(signal));
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: timeoutMs, ...(signal ? { signal } : {}) }, (err, stdout, stderr) => {
      if (err) {
        if (isAbortError(err, signal)) reject(makeAbortError(signal));
        else reject(new Error(stderr.trim() || err.message));
      } else {
        resolve(stdout.trim());
      }
    });
  });
}

let cachedPptCheck: { at: number; ok: boolean } | null = null;

// Checks Launch Services before compiling `tell application "Microsoft PowerPoint"`, which would otherwise
// pop up macOS's "Where is Microsoft PowerPoint?" dialog on Macs that only present PDFs.
export async function hasPowerPoint(): Promise<boolean> {
  if (existsSync('/Applications/Microsoft PowerPoint.app')) return true;
  if (cachedPptCheck && Date.now() - cachedPptCheck.at < 60_000) return cachedPptCheck.ok;
  const out = await run(
    'osascript',
    [
      '-l',
      'JavaScript',
      '-e',
      'ObjC.import("AppKit"); var u = $.NSWorkspace.sharedWorkspace.URLForApplicationWithBundleIdentifier($("com.microsoft.Powerpoint")); u && !u.isNil() ? "1" : ""',
    ],
    5_000,
  ).catch(() => '');
  const ok = out === '1';
  cachedPptCheck = { at: Date.now(), ok };
  return ok;
}

const runAppleScript = (script: string, args: string[], timeoutMs: number, signal?: AbortSignal) =>
  run('osascript', args.length > 0 ? ['-e', script, '--', ...args] : ['-e', script], timeoutMs, signal);

// Every presentation open in PowerPoint, front-most first. Never launches PowerPoint by itself.
// Variable names avoid PowerPoint's dictionary words (`rows`, `out`…), which break the script.
export async function listPresentations(): Promise<PresentationInfo[]> {
  if (!(await hasPowerPoint())) return [];
  const out = await runAppleScript(
    `if application "Microsoft PowerPoint" is not running then return ""
tell application "Microsoft PowerPoint"
  set infoLines to {}
  repeat with i from 1 to (count of presentations)
    set p to presentation i
    set end of infoLines to (name of p) & tab & (full name of p) & tab & (saved of p) & tab & (count of slides of p)
  end repeat
  set AppleScript's text item delimiters to linefeed
  return infoLines as text
end tell`,
    [],
    10_000,
  );
  if (!out) return [];
  return out.split('\n').map((row) => {
    const [name, fullName, saved, slideCount] = row.split('\t');
    return { name, path: fullName, saved: saved === 'true', slideCount: Number(slideCount) || 0 };
  });
}

// `open -a` goes through Launch Services, which also grants sandboxed PowerPoint access to the file.
export async function openInPowerPoint(file: string): Promise<PresentationInfo> {
  if (typeof file !== 'string' || !path.isAbsolute(file) || !/\.pptx?$/i.test(file)) {
    throw new Error('只能用 Microsoft PowerPoint 打开本地 .pptx 或 .ppt 文件');
  }
  const st = await stat(file).catch(() => null);
  if (!st || !st.isFile()) {
    throw new Error('找不到要打开的 PowerPoint 文件');
  }
  if (!(await hasPowerPoint())) {
    throw new Error('未检测到 Microsoft PowerPoint；你可以将演示文稿导出为 PDF 后直接在本应用内打开和全屏放映');
  }
  // `--` terminates option parsing so file paths beginning with `-` can never inject flags into `open(1)`.
  await run('open', ['-a', 'Microsoft PowerPoint', '--', file], 15_000);
  const deadline = Date.now() + 60_000; // a cold start of PowerPoint takes a while
  for (;;) {
    const found = (await listPresentations().catch(() => [])).find((p) => samePath(p.path, file));
    if (found) return found;
    if (Date.now() > deadline) throw new Error('PowerPoint 没能打开这个文件，请在 PowerPoint 里手动打开后再试');
    await new Promise((r) => setTimeout(r, 1000));
  }
}

// Opens the file in PowerPoint if need be and starts the slide show at `slide` (1-based), or moves an
// already running show of that deck there. PowerPoint for Mac refuses `go to slide … number` (error -50),
// and starting from a slide through the show settings both marks the deck modified and locks the show to
// that range (no going back), so the show starts as the deck sets it up and steps to the slide; that takes
// about 60 ms a step. Hidden slides are skipped, so a hidden target lands on the next shown slide.
// presenter: put presenter view on this screen and the slides on the other, as PowerPoint's own Play does with two displays.
export async function startSlideShow(file: string, slide = 1, presenter = false): Promise<void> {
  const info = (await findPresentation(file).catch(() => null)) ?? (await openInPowerPoint(file));
  const pptFilePath = info.path || file;
  const out = await runAppleScript(
    `on run argv
  set filePath to (item 1 of argv)
  set wanted to (item 2 of argv) as integer
  set usePresenter to (item 3 of argv) is "1"
  tell application "Microsoft PowerPoint"
    set deckRef to missing value
    repeat with i from 1 to (count of presentations)
      if (full name of presentation i) is filePath then set deckRef to presentation i
    end repeat
    if deckRef is missing value then return "missing"
    set showWindow to missing value
    repeat with i from 1 to (count of slide show windows)
      if (full name of presentation of slide show window i) is filePath then set showWindow to slide show window i
    end repeat
    if showWindow is missing value then
      -- Frontmost first: a show started while PowerPoint is in the background opens as a plain window, not full screen.
      activate
      delay 0.3
      set ss to slide show settings of deckRef
      set wasSaved to saved of deckRef
      set hadPresenter to show with presenter of ss
      if usePresenter then set show with presenter of ss to true
      run slide show ss
      -- Put the setting back and keep the file unmodified; the running show keeps presenter view.
      if usePresenter then set show with presenter of ss to hadPresenter
      if wasSaved then set saved of deckRef to true
      -- What run slide show returns is unusable with presenter view on, so find the window again.
      repeat 40 times
        repeat with i from 1 to (count of slide show windows)
          if (full name of presentation of slide show window i) is filePath then set showWindow to slide show window i
        end repeat
        if showWindow is not missing value then exit repeat
        delay 0.05
      end repeat
      if showWindow is missing value then return "noshow"
    end if
    activate
    set v to slide show view of showWindow
    repeat 40 times
      try
        if (slide index of slide of v) is not missing value then exit repeat
      end try
      delay 0.05
    end repeat
    if wanted is 1 then
      go to first slide v
      return "ok"
    end if
    set stepCount to 0
    repeat while stepCount < 600
      set stepCount to stepCount + 1
      if (slide state of v) is slide show state done then
        go to previous slide v
        exit repeat
      end if
      set here to slide index of slide of v
      if here < wanted then
        go to next slide v
      else if here > wanted then
        go to previous slide v
        if (slide index of slide of v) < wanted then
          go to next slide v
          exit repeat
        end if
      else
        exit repeat
      end if
    end repeat
    return "ok"
  end tell
end run`,
    [pptFilePath, String(Math.max(1, Math.round(slide))), presenter ? '1' : '0'],
    60_000,
  ).catch((err) => {
    throw new Error(`PowerPoint 没能开始放映：${err.message.replace(/^\d+:\d+: execution error: /, '')}`);
  });
  if (out === 'noshow') throw new Error('PowerPoint 没有开始放映，再试一次');
  if (out !== 'ok') throw new Error('在 PowerPoint 里找不到这份演示文稿，可能已经被关掉了');
}

export async function findPresentation(file: string): Promise<PresentationInfo | null> {
  return (await listPresentations()).find((p) => samePath(p.path, file)) ?? null;
}

// A big deck can take minutes, longer than the 2-minute default wait for an Apple event.
// PowerPoint is sandboxed: AppleScript saves only land in folders it may write to, and our app data
// folder is one of them (Downloads and Office's own containers are not). PNG export silently writes
// nothing, which is why this goes through PDF. Hidden slides are left out of the PDF.
// PowerPoint asks for access to each new folder it saves into, and every deck has a folder of its own,
// so the PDF is always saved into the same `stagingDir` and moved from there: one grant covers all decks.
export async function exportPresentationPdf(
  source: string,
  targetPath: string,
  stagingDir: string,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) throw makeAbortError(signal);
  const staged = path.join(stagingDir, `slides-${process.pid}-${randomBytes(4).toString('hex')}.pdf`);
  await mkdir(stagingDir, { recursive: true });
  await rm(staged, { force: true });
  try {
    const out = await runAppleScript(
      `on run argv
  tell application "Microsoft PowerPoint"
    repeat with i from 1 to (count of presentations)
      if (full name of presentation i) is (item 1 of argv) then
        with timeout of 600 seconds
          save presentation i in (POSIX file (item 2 of argv)) as save as PDF
        end timeout
        return "ok"
      end if
    end repeat
  end tell
  return ""
end run`,
      [source, staged],
      620_000,
      signal,
    ).catch((err) => {
      if (isAbortError(err, signal)) throw makeAbortError(signal);
      if (/-1712/.test(err.message)) throw new Error('PowerPoint 导出画面超过 10 分钟还没完成，可能卡住了。请检查 PowerPoint 有没有弹出对话框，然后再试');
      throw new Error(`PowerPoint 导出画面失败：${err.message.replace(/^\d+:\d+: execution error: /, '')}`);
    });
    if (signal?.aborted) throw makeAbortError(signal);
    if (out !== 'ok') throw new Error('导出画面时在 PowerPoint 里找不到这份演示文稿，可能已经被关掉了');
    await waitForFinishedFile(staged, signal);
    if (signal?.aborted) throw makeAbortError(signal);
    await mkdir(path.dirname(targetPath), { recursive: true });
    await rename(staged, targetPath);
  } catch (err) {
    await rm(staged, { force: true }).catch(() => {});
    throw err;
  }
}

async function hasPdfEofMarker(file: string, size: number): Promise<boolean> {
  if (size < 16) return false;
  const tailLen = Math.min(size, 1024);
  const fh = await open(file, 'r').catch(() => null);
  if (!fh) return false;
  try {
    const buf = Buffer.allocUnsafe(tailLen);
    const { bytesRead } = await fh.read(buf, 0, tailLen, size - tailLen);
    return buf.subarray(0, bytesRead).includes('%%EOF');
  } finally {
    await fh.close().catch(() => {});
  }
}

// PowerPoint answers the save before the PDF is fully on disk; wait until it stops growing and ends with %%EOF.
export async function waitForFinishedFile(file: string, signal?: AbortSignal) {
  const deadline = Date.now() + 120_000;
  let lastSize = -1;
  let stableCount = 0;
  for (;;) {
    if (signal?.aborted) throw makeAbortError(signal);
    const size = await stat(file).then((s) => s.size, () => -1);
    if (size > 0 && size === lastSize) {
      stableCount++;
      if (stableCount >= 2 && (await hasPdfEofMarker(file, size))) return;
    } else {
      stableCount = 0;
    }
    if (Date.now() > deadline) throw new Error('PowerPoint 说导出完了，但没有找到导出的画面文件，请再试一次');
    lastSize = size;
    await sleepAbortable(700, signal);
  }
}

// PowerPoint may report a path through a symlink (/tmp rather than /private/tmp), and file names can
// come back in a different Unicode normal form.
export function samePath(a: string, b: string) {
  const canonical = (p: string) => {
    try {
      return realpathSync(p).normalize('NFC');
    } catch {
      return path.resolve(p).normalize('NFC');
    }
  };
  return canonical(a) === canonical(b);
}
