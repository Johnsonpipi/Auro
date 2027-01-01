import { tr } from './i18n';
import { execFile } from 'child_process';
import { randomBytes } from 'crypto';
import { existsSync, realpathSync } from 'fs';
import { copyFile, mkdir, open, rename, rm, stat } from 'fs/promises';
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

// Paths go in through `argv` (macOS) or `env` (Windows) rather than being spliced into the script, so quotes in file names are safe.
function run(
  command: string,
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal,
  env?: NodeJS.ProcessEnv,
): Promise<string> {
  if (signal?.aborted) return Promise.reject(makeAbortError(signal));
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      { timeout: timeoutMs, windowsHide: true, ...(env ? { env } : {}), ...(signal ? { signal } : {}) },
      (err, stdout, stderr) => {
        if (err) {
          if (isAbortError(err, signal)) reject(makeAbortError(signal));
          else reject(new Error(stderr.trim() || err.message));
        } else {
          resolve(stdout.trim());
        }
      },
    );
  });
}

export const POWERSHELL_EXE = 'powershell.exe';
export const POWERSHELL_BASE_ARGS = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command'] as const;

export const WIN_HAS_PPT_SCRIPT = `
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
if ($null -ne [Type]::GetTypeFromProgID('PowerPoint.Application')) {
  [Console]::Out.Write('1')
}
`;

export const WIN_LIST_PRESENTATIONS_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$tab = [char]9

function Release-Com([object]$obj) {
  if ($null -ne $obj -and [System.Runtime.InteropServices.Marshal]::IsComObject($obj)) {
    try { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($obj) } catch {}
  }
}

function Clean-Field([string]$s) {
  if ([string]::IsNullOrEmpty($s)) { return '' }
  return ($s -replace '[\\r\\n\\t]+', ' ').Trim()
}

$app = $null
$presentations = $null
$activePres = $null
try {
  try {
    $app = [System.Runtime.InteropServices.Marshal]::GetActiveObject('PowerPoint.Application')
  } catch {
    $app = $null
  }
  if ($null -eq $app) { exit 0 }

  $activeFull = $null
  try {
    $activePres = $app.ActivePresentation
    if ($null -ne $activePres) { $activeFull = [string]$activePres.FullName }
  } catch {
    $activePres = $null
  }

  $rows = New-Object System.Collections.Generic.List[string]
  $activeRows = New-Object System.Collections.Generic.List[string]
  $presentations = $app.Presentations
  $count = [int]$presentations.Count
  for ($i = 1; $i -le $count; $i++) {
    $p = $null
    $slides = $null
    try {
      $p = $presentations.Item($i)
      $name = Clean-Field ([string]$p.Name)
      $rawFull = [string]$p.FullName
      $fullName = Clean-Field $rawFull
      if ([string]::IsNullOrEmpty($fullName)) { $fullName = $name }
      $saved = if ([int]$p.Saved -eq -1) { 'true' } else { 'false' }
      $slides = $p.Slides
      $slideCount = [int]$slides.Count
      $line = $name + $tab + $fullName + $tab + $saved + $tab + $slideCount
      if ($null -ne $activeFull -and $rawFull -ieq $activeFull -and $activeRows.Count -eq 0) {
        $activeRows.Add($line)
      } else {
        $rows.Add($line)
      }
    } finally {
      Release-Com $slides
      Release-Com $p
    }
  }
  foreach ($r in $activeRows) { [Console]::Out.WriteLine($r) }
  foreach ($r in $rows) { [Console]::Out.WriteLine($r) }
} finally {
  Release-Com $activePres
  Release-Com $presentations
  Release-Com $app
}
`;

export const WIN_OPEN_PRESENTATION_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$tab = [char]9
$targetPath = $env:AURO_PPT_FILE
if ([string]::IsNullOrEmpty($targetPath)) { throw 'Missing AURO_PPT_FILE' }
$normTarget = [System.IO.Path]::GetFullPath($targetPath)

function Release-Com([object]$obj) {
  if ($null -ne $obj -and [System.Runtime.InteropServices.Marshal]::IsComObject($obj)) {
    try { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($obj) } catch {}
  }
}

function Clean-Field([string]$s) {
  if ([string]::IsNullOrEmpty($s)) { return '' }
  return ($s -replace '[\\r\\n\\t]+', ' ').Trim()
}

function Same-WinPath([string]$a, [string]$b) {
  if ([string]::IsNullOrEmpty($a) -or [string]::IsNullOrEmpty($b)) { return $false }
  if ([System.IO.Path]::IsPathRooted($a) -and [System.IO.Path]::IsPathRooted($b)) {
    try { return ([System.IO.Path]::GetFullPath($a) -ieq [System.IO.Path]::GetFullPath($b)) } catch {}
  }
  return ($a -ieq $b)
}

$app = $null
$presentations = $null
$pres = $null
$slides = $null
$wins = $null
$win = $null
try {
  try {
    $app = [System.Runtime.InteropServices.Marshal]::GetActiveObject('PowerPoint.Application')
  } catch {
    $app = $null
  }
  if ($null -eq $app) {
    $app = New-Object -ComObject PowerPoint.Application
  }
  $app.Visible = -1
  try {
    if ([int]$app.WindowState -eq 2) { $app.WindowState = 1 }
  } catch {}

  $presentations = $app.Presentations
  $count = [int]$presentations.Count
  for ($i = 1; $i -le $count; $i++) {
    $candidate = $presentations.Item($i)
    if (Same-WinPath ([string]$candidate.FullName) $normTarget) {
      $pres = $candidate
      break
    } else {
      Release-Com $candidate
    }
  }
  if ($null -eq $pres) {
    $pres = $presentations.Open($normTarget, 0, 0, -1)
  }

  try { $app.Activate() } catch {}
  try {
    $wins = $pres.Windows
    if ($wins.Count -gt 0) {
      $win = $wins.Item(1)
      $win.Activate()
    }
  } catch {}

  $name = Clean-Field ([string]$pres.Name)
  $fullName = Clean-Field ([string]$pres.FullName)
  if ([string]::IsNullOrEmpty($fullName)) { $fullName = $normTarget }
  $saved = if ([int]$pres.Saved -eq -1) { 'true' } else { 'false' }
  $slides = $pres.Slides
  $slideCount = [int]$slides.Count
  [Console]::Out.WriteLine($name + $tab + $fullName + $tab + $saved + $tab + $slideCount)
} finally {
  Release-Com $win
  Release-Com $wins
  Release-Com $slides
  Release-Com $pres
  Release-Com $presentations
  Release-Com $app
}
`;

export const WIN_START_SLIDESHOW_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$targetPath = $env:AURO_PPT_FILE
if ([string]::IsNullOrEmpty($targetPath)) { throw 'Missing AURO_PPT_FILE' }
$normTarget = [System.IO.Path]::GetFullPath($targetPath)
$wanted = 1
if (-not [int]::TryParse($env:AURO_PPT_SLIDE, [ref]$wanted) -or $wanted -lt 1) { $wanted = 1 }
$usePresenter = ($env:AURO_PPT_PRESENTER -eq '1')

function Release-Com([object]$obj) {
  if ($null -ne $obj -and [System.Runtime.InteropServices.Marshal]::IsComObject($obj)) {
    try { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($obj) } catch {}
  }
}

function Same-WinPath([string]$a, [string]$b) {
  if ([string]::IsNullOrEmpty($a) -or [string]::IsNullOrEmpty($b)) { return $false }
  if ([System.IO.Path]::IsPathRooted($a) -and [System.IO.Path]::IsPathRooted($b)) {
    try { return ([System.IO.Path]::GetFullPath($a) -ieq [System.IO.Path]::GetFullPath($b)) } catch {}
  }
  return ($a -ieq $b)
}

$app = $null
$presentations = $null
$deckRef = $null
$showWindows = $null
$showWindow = $null
$ss = $null
$view = $null
$slides = $null
try {
  try {
    $app = [System.Runtime.InteropServices.Marshal]::GetActiveObject('PowerPoint.Application')
  } catch {
    $app = $null
  }
  if ($null -eq $app) {
    $app = New-Object -ComObject PowerPoint.Application
  }
  $app.Visible = -1
  try {
    if ([int]$app.WindowState -eq 2) { $app.WindowState = 1 }
  } catch {}

  $presentations = $app.Presentations
  $count = [int]$presentations.Count
  for ($i = 1; $i -le $count; $i++) {
    $candidate = $presentations.Item($i)
    if (Same-WinPath ([string]$candidate.FullName) $normTarget) {
      $deckRef = $candidate
      break
    } else {
      Release-Com $candidate
    }
  }
  if ($null -eq $deckRef) {
    if (Test-Path -LiteralPath $normTarget) {
      $deckRef = $presentations.Open($normTarget, 0, 0, -1)
    } else {
      [Console]::Out.WriteLine('missing')
      exit 0
    }
  }

  $showWindows = $app.SlideShowWindows
  $swCount = [int]$showWindows.Count
  for ($i = 1; $i -le $swCount; $i++) {
    $w = $showWindows.Item($i)
    $wp = $null
    try {
      $wp = $w.Presentation
      if (Same-WinPath ([string]$wp.FullName) $normTarget) {
        $showWindow = $w
        break
      }
    } finally {
      Release-Com $wp
      if (-not [Object]::ReferenceEquals($showWindow, $w)) { Release-Com $w }
    }
  }

  if ($null -eq $showWindow) {
    try { $app.Activate() } catch {}
    $ss = $deckRef.SlideShowSettings
    $wasSaved = [int]$deckRef.Saved
    $hadPresenter = $null
    $changedPresenter = $false
    if ($usePresenter) {
      try {
        $hadPresenter = $ss.ShowPresenterView
        $ss.ShowPresenterView = -1
        $changedPresenter = $true
      } catch {}
    }
    try {
      $showWindow = $ss.Run()
    } finally {
      if ($changedPresenter) {
        try { $ss.ShowPresenterView = $hadPresenter } catch {}
      }
      if ($wasSaved -eq -1) {
        try { $deckRef.Saved = -1 } catch {}
      }
    }
    if ($null -eq $showWindow) {
      for ($attempt = 0; $attempt -lt 40 -and $null -eq $showWindow; $attempt++) {
        $swCount = [int]$showWindows.Count
        for ($i = 1; $i -le $swCount; $i++) {
          $w = $showWindows.Item($i)
          $wp = $null
          try {
            $wp = $w.Presentation
            if (Same-WinPath ([string]$wp.FullName) $normTarget) {
              $showWindow = $w
              break
            }
          } finally {
            Release-Com $wp
            if (-not [Object]::ReferenceEquals($showWindow, $w)) { Release-Com $w }
          }
        }
        if ($null -eq $showWindow) { Start-Sleep -Milliseconds 50 }
      }
    }
    if ($null -eq $showWindow) {
      [Console]::Out.WriteLine('noshow')
      exit 0
    }
  }

  try { $showWindow.Activate() } catch {}
  $slides = $deckRef.Slides
  $totalSlides = [int]$slides.Count
  if ($totalSlides -gt 0 -and $wanted -gt $totalSlides) { $wanted = $totalSlides }

  for ($attempt = 0; $attempt -lt 20; $attempt++) {
    try {
      $view = $showWindow.View
      if ($null -ne $view) { break }
    } catch {}
    Start-Sleep -Milliseconds 50
  }
  if ($null -eq $view) {
    [Console]::Out.WriteLine('noshow')
    exit 0
  }
  $view.GotoSlide($wanted)
  [Console]::Out.WriteLine('ok')
} finally {
  Release-Com $slides
  Release-Com $view
  Release-Com $ss
  Release-Com $showWindow
  Release-Com $showWindows
  Release-Com $deckRef
  Release-Com $presentations
  Release-Com $app
}
`;

export const WIN_EXPORT_PDF_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$srcPath = $env:AURO_PPT_SOURCE
$outPath = $env:AURO_PPT_OUT
if ([string]::IsNullOrEmpty($srcPath) -or [string]::IsNullOrEmpty($outPath)) {
  throw 'Missing AURO_PPT_SOURCE or AURO_PPT_OUT'
}
$normSrc = [System.IO.Path]::GetFullPath($srcPath)
$normOut = [System.IO.Path]::GetFullPath($outPath)

function Release-Com([object]$obj) {
  if ($null -ne $obj -and [System.Runtime.InteropServices.Marshal]::IsComObject($obj)) {
    try { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($obj) } catch {}
  }
}

function Same-WinPath([string]$a, [string]$b) {
  if ([string]::IsNullOrEmpty($a) -or [string]::IsNullOrEmpty($b)) { return $false }
  if ([System.IO.Path]::IsPathRooted($a) -and [System.IO.Path]::IsPathRooted($b)) {
    try { return ([System.IO.Path]::GetFullPath($a) -ieq [System.IO.Path]::GetFullPath($b)) } catch {}
  }
  return ($a -ieq $b)
}

$app = $null
$presentations = $null
$pres = $null
$createdApp = $false
$openedByUs = $false

try {
  try {
    $app = [System.Runtime.InteropServices.Marshal]::GetActiveObject('PowerPoint.Application')
  } catch {
    $app = $null
  }
  if ($null -eq $app) {
    if (-not (Test-Path -LiteralPath $normSrc)) {
      [Console]::Out.WriteLine('missing')
      exit 0
    }
    $app = New-Object -ComObject PowerPoint.Application
    $createdApp = $true
  }

  $presentations = $app.Presentations
  $count = [int]$presentations.Count
  for ($i = 1; $i -le $count; $i++) {
    $candidate = $presentations.Item($i)
    if (Same-WinPath ([string]$candidate.FullName) $normSrc) {
      $pres = $candidate
      break
    } else {
      Release-Com $candidate
    }
  }

  if ($null -eq $pres) {
    if (-not (Test-Path -LiteralPath $normSrc)) {
      [Console]::Out.WriteLine('missing')
      exit 0
    }
    try {
      $pres = $presentations.Open($normSrc, -1, 0, 0)
    } catch {
      $app.Visible = -1
      $pres = $presentations.Open($normSrc, -1, 0, -1)
    }
    $openedByUs = $true
  }

  $wasSaved = [int]$pres.Saved
  $pres.SaveAs($normOut, 32)
  if (-not $openedByUs -and $wasSaved -eq -1) {
    try { $pres.Saved = -1 } catch {}
  }
  [Console]::Out.WriteLine('ok')
} finally {
  if ($openedByUs -and $null -ne $pres) {
    try { $pres.Close() } catch {}
  }
  Release-Com $pres
  if ($createdApp -and $null -ne $app) {
    $remaining = 0
    try { $remaining = [int]$presentations.Count } catch {}
    if ($remaining -eq 0) {
      try { $app.Quit() } catch {}
    }
  }
  Release-Com $presentations
  Release-Com $app
}
`;

export interface PowerShellInvocation {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

export function buildPowerShellInvocation(
  script: string,
  extraEnv?: Record<string, string>,
): PowerShellInvocation {
  return {
    command: POWERSHELL_EXE,
    args: [...POWERSHELL_BASE_ARGS, script],
    env: extraEnv ? { ...process.env, ...extraEnv } : { ...process.env },
  };
}

export function buildWinOpenPresentationInvocation(file: string): PowerShellInvocation {
  return buildPowerShellInvocation(WIN_OPEN_PRESENTATION_SCRIPT, {
    AURO_PPT_FILE: path.win32.resolve(file),
  });
}

export function buildWinStartSlideShowInvocation(file: string, slide = 1, presenter = false): PowerShellInvocation {
  return buildPowerShellInvocation(WIN_START_SLIDESHOW_SCRIPT, {
    AURO_PPT_FILE: path.win32.resolve(file),
    AURO_PPT_SLIDE: String(Math.max(1, Math.round(slide))),
    AURO_PPT_PRESENTER: presenter ? '1' : '0',
  });
}

export function buildWinExportPdfInvocation(source: string, stagedPdfPath: string): PowerShellInvocation {
  return buildPowerShellInvocation(WIN_EXPORT_PDF_SCRIPT, {
    AURO_PPT_SOURCE: path.win32.resolve(source),
    AURO_PPT_OUT: path.win32.resolve(stagedPdfPath),
  });
}

function runPowerShell(invocation: PowerShellInvocation, timeoutMs: number, signal?: AbortSignal): Promise<string> {
  return run(invocation.command, invocation.args, timeoutMs, signal, invocation.env);
}

export function parsePresentationsOutput(out: string): PresentationInfo[] {
  if (!out) return [];
  return out
    .split(/\r?\n/)
    .filter((row) => row.length > 0)
    .map((row) => {
      const [name, fullName, saved, slideCount] = row.split('\t');
      return { name, path: fullName || name, saved: saved === 'true', slideCount: Number(slideCount) || 0 };
    });
}

let cachedPptCheck: { at: number; ok: boolean } | null = null;

function hasKnownWindowsPowerPointBinary(): boolean {
  const roots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(Boolean) as string[];
  const subpaths = [
    ['Microsoft Office', 'root', 'Office16', 'POWERPNT.EXE'],
    ['Microsoft Office', 'Office16', 'POWERPNT.EXE'],
    ['Microsoft Office', 'Office15', 'POWERPNT.EXE'],
  ];
  for (const root of roots) {
    for (const parts of subpaths) {
      if (existsSync(path.win32.join(root, ...parts))) return true;
    }
  }
  return false;
}

// Checks Launch Services (macOS) or COM ProgID (Windows) before invoking PowerPoint automation.
// On macOS this avoids popping up "Where is Microsoft PowerPoint?" on Macs that only present PDFs.
export async function hasPowerPoint(): Promise<boolean> {
  if (process.platform === 'win32') {
    if (hasKnownWindowsPowerPointBinary()) return true;
    if (cachedPptCheck && Date.now() - cachedPptCheck.at < 60_000) return cachedPptCheck.ok;
    const out = await runPowerShell(buildPowerShellInvocation(WIN_HAS_PPT_SCRIPT), 5_000).catch(() => '');
    const ok = out === '1';
    cachedPptCheck = { at: Date.now(), ok };
    return ok;
  }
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
  if (process.platform === 'win32') {
    const out = await runPowerShell(buildPowerShellInvocation(WIN_LIST_PRESENTATIONS_SCRIPT), 10_000);
    return parsePresentationsOutput(out);
  }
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
  return parsePresentationsOutput(out);
}

// `open -a` goes through Launch Services on macOS (granting sandboxed PowerPoint access to the file);
// on Windows we open directly via PowerPoint COM automation and bring the window to front.
export async function openInPowerPoint(file: string): Promise<PresentationInfo> {
  if (typeof file !== 'string' || !path.isAbsolute(file) || !/\.pptx?$/i.test(file)) {
    throw new Error(tr('只能用 Microsoft PowerPoint 打开本地 .pptx 或 .ppt 文件'));
  }
  const st = await stat(file).catch(() => null);
  if (!st || !st.isFile()) {
    throw new Error(tr('找不到要打开的 PowerPoint 文件'));
  }
  if (!(await hasPowerPoint())) {
    throw new Error(tr('未检测到 Microsoft PowerPoint；你可以将演示文稿导出为 PDF 后直接在本应用内打开和全屏放映'));
  }
  if (process.platform === 'win32') {
    const out = await runPowerShell(buildWinOpenPresentationInvocation(file), 60_000).catch((err) => {
      throw new Error(tr('PowerPoint 没能打开这个文件：{0}', err instanceof Error ? err.message : String(err)));
    });
    const parsed = parsePresentationsOutput(out)[0];
    if (parsed) return parsed;
    const found = (await listPresentations().catch(() => [])).find((p) => samePath(p.path, file));
    if (found) return found;
    throw new Error(tr('PowerPoint 没能打开这个文件，请在 PowerPoint 里手动打开后再试'));
  }
  // `--` terminates option parsing so file paths beginning with `-` can never inject flags into `open(1)`.
  await run('open', ['-a', 'Microsoft PowerPoint', '--', file], 15_000);
  const deadline = Date.now() + 60_000; // a cold start of PowerPoint takes a while
  for (;;) {
    const found = (await listPresentations().catch(() => [])).find((p) => samePath(p.path, file));
    if (found) return found;
    if (Date.now() > deadline) throw new Error(tr('PowerPoint 没能打开这个文件，请在 PowerPoint 里手动打开后再试'));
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
  if (process.platform === 'win32') {
    const out = await runPowerShell(buildWinStartSlideShowInvocation(pptFilePath, slide, presenter), 60_000).catch((err) => {
      throw new Error(tr('PowerPoint 没能开始放映：{0}', err instanceof Error ? err.message : String(err)));
    });
    if (out === 'noshow') throw new Error(tr('PowerPoint 没有开始放映，再试一次'));
    if (out !== 'ok') throw new Error(tr('在 PowerPoint 里找不到这份演示文稿，可能已经被关掉了'));
    return;
  }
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
    throw new Error(tr('PowerPoint 没能开始放映：{0}', err.message.replace(/^\d+:\d+: execution error: /, '')));
  });
  if (out === 'noshow') throw new Error(tr('PowerPoint 没有开始放映，再试一次'));
  if (out !== 'ok') throw new Error(tr('在 PowerPoint 里找不到这份演示文稿，可能已经被关掉了'));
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
    const out =
      process.platform === 'win32'
        ? await runPowerShell(buildWinExportPdfInvocation(source, staged), 620_000, signal).catch((err) => {
            if (isAbortError(err, signal)) throw makeAbortError(signal);
            throw new Error(tr('PowerPoint 导出画面失败：{0}', err instanceof Error ? err.message : String(err)));
          })
        : await runAppleScript(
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
            if (/-1712/.test(err.message)) throw new Error(tr('PowerPoint 导出画面超过 10 分钟还没完成，可能卡住了。请检查 PowerPoint 有没有弹出对话框，然后再试'));
            throw new Error(tr('PowerPoint 导出画面失败：{0}', err.message.replace(/^\d+:\d+: execution error: /, '')));
          });
    if (signal?.aborted) throw makeAbortError(signal);
    if (out !== 'ok') throw new Error(tr('导出画面时在 PowerPoint 里找不到这份演示文稿，可能已经被关掉了'));
    await waitForFinishedFile(staged, signal);
    if (signal?.aborted) throw makeAbortError(signal);
    await mkdir(path.dirname(targetPath), { recursive: true });
    await rename(staged, targetPath).catch(async (err: NodeJS.ErrnoException) => {
      if (err?.code !== 'EXDEV') throw err;
      await copyFile(staged, targetPath);
      await rm(staged, { force: true });
    });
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
    if (Date.now() > deadline) throw new Error(tr('PowerPoint 说导出完了，但没有找到导出的画面文件，请再试一次'));
    lastSize = size;
    await sleepAbortable(700, signal);
  }
}

// PowerPoint may report a path through a symlink (/tmp rather than /private/tmp), and file names can
// come back in a different Unicode normal form. On Windows, paths are matched case-insensitively.
export function normalizePathForCompare(p: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') {
    if (process.platform === 'win32') {
      try {
        return realpathSync(p).normalize('NFC').toLowerCase();
      } catch {
        return path.win32.resolve(p).normalize('NFC').toLowerCase();
      }
    }
    return path.win32.resolve(p).normalize('NFC').toLowerCase();
  }
  try {
    return realpathSync(p).normalize('NFC');
  } catch {
    return path.resolve(p).normalize('NFC');
  }
}

export function samePath(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  return normalizePathForCompare(a, platform) === normalizePathForCompare(b, platform);
}
