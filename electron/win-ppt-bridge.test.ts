import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import {
  getPollSpawnConfig,
  parsePollLine,
  POLL_SCRIPT,
  PowerPointBridge,
  WIN_POLL_SCRIPT,
} from './ppt-bridge';
import {
  buildPowerShellInvocation,
  buildWinExportPdfInvocation,
  buildWinOpenPresentationInvocation,
  buildWinStartSlideShowInvocation,
  exportPresentationPdf,
  normalizePathForCompare,
  openInPowerPoint,
  parsePresentationsOutput,
  POWERSHELL_BASE_ARGS,
  POWERSHELL_EXE,
  samePath,
  WIN_EXPORT_PDF_SCRIPT,
  WIN_HAS_PPT_SCRIPT,
  WIN_LIST_PRESENTATIONS_SCRIPT,
  WIN_OPEN_PRESENTATION_SCRIPT,
  WIN_START_SLIDESHOW_SCRIPT,
} from './ppt-export';
import type { PptState } from './types';

class FakeChildProcess extends EventEmitter {
  stderr = new EventEmitter() as EventEmitter & { setEncoding: (enc: string) => void };
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  kills: Array<NodeJS.Signals | undefined> = [];

  constructor() {
    super();
    this.stderr.setEncoding = () => {};
  }

  kill(signal?: NodeJS.Signals): boolean {
    this.kills.push(signal);
    if (signal === 'SIGKILL') {
      this.signalCode = 'SIGKILL';
    }
    return true;
  }
}

test('getPollSpawnConfig returns safe PowerShell args on win32 and preserves osascript on darwin', () => {
  const winCfg = getPollSpawnConfig('win32');
  assert.equal(winCfg.command, 'powershell.exe');
  assert.deepEqual(winCfg.args.slice(0, 5), [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-Command',
  ]);
  assert.equal(winCfg.args.length, 6);
  assert.equal(winCfg.args[5], WIN_POLL_SCRIPT);

  const macCfg = getPollSpawnConfig('darwin');
  assert.equal(macCfg.command, 'osascript');
  assert.deepEqual(macCfg.args, ['-e', POLL_SCRIPT]);
});

test('WIN_POLL_SCRIPT attaches via GetActiveObject without launching PowerPoint and emits heartbeat protocol', () => {
  assert.match(WIN_POLL_SCRIPT, /Marshal\]::GetActiveObject\('PowerPoint\.Application'\)/);
  assert.doesNotMatch(WIN_POLL_SCRIPT, /New-Object\s+-ComObject\s+PowerPoint\.Application/i);
  assert.match(WIN_POLL_SCRIPT, /\$stateLine\s*=\s*'NONE'/);
  assert.match(WIN_POLL_SCRIPT, /'SHOW\|'/);
  assert.match(WIN_POLL_SCRIPT, /'EDIT\|'/);
  assert.match(WIN_POLL_SCRIPT, /\$sinceLogMs\s*-ge\s*5000/);
  assert.match(WIN_POLL_SCRIPT, /\$nextDelayMs\s*=\s*150/);
  assert.match(WIN_POLL_SCRIPT, /\$nextDelayMs\s*=\s*500/);
  assert.match(WIN_POLL_SCRIPT, /\$nextDelayMs\s*=\s*1500/);
  assert.match(WIN_POLL_SCRIPT, /OpenStandardError\(\)/);
  assert.match(WIN_POLL_SCRIPT, /ReleaseComObject/);
});

test('PowerPointBridge on win32 spawns powershell.exe, parses show/edit/none CRLF lines, and honors heartbeat', async () => {
  const spawnCalls: Array<{ command: string; args: string[] }> = [];
  const spawned: FakeChildProcess[] = [];
  const states: PptState[] = [];

  const bridge = new PowerPointBridge({
    platform: 'win32',
    hasPowerPoint: async () => true,
    spawnProcess: (command, args) => {
      spawnCalls.push({ command, args });
      const proc = new FakeChildProcess();
      spawned.push(proc);
      return proc as unknown as ChildProcess;
    },
    restartDelayMs: 50,
    killEscalationMs: 50,
    watchdogTimeoutMs: 120,
  });

  bridge.on('state', (state: PptState) => states.push(state));
  bridge.start();

  // Wait for async hasPowerPoint check to spawn child process
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0].command, 'powershell.exe');
  assert.deepEqual(spawnCalls[0].args.slice(0, 5), [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-Command',
  ]);
  assert.equal(spawnCalls[0].args[5], WIN_POLL_SCRIPT);

  const proc = spawned[0];
  // Chunked CRLF SHOW line with Windows path and pipe in filename
  proc.stderr.emit('data', 'SHOW|4|22|Q4|复盘.pptx\tC:\\Users\\Alice\\');
  proc.stderr.emit('data', 'Q4|复盘.pptx\r\n');

  // Identical heartbeat lines should keep watchdog alive without emitting duplicate state events
  await new Promise((r) => setTimeout(r, 70));
  proc.stderr.emit('data', 'SHOW|4|22|Q4|复盘.pptx\tC:\\Users\\Alice\\Q4|复盘.pptx\r\n');
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(spawned.length, 1, 'heartbeat must reset watchdog and prevent premature restart');

  // Transition to EDIT, then NONE (e.g. PowerPoint closed)
  proc.stderr.emit('data', 'EDIT|2|22|Q4|复盘.pptx\tC:\\Users\\Alice\\Q4|复盘.pptx\r\n');
  proc.stderr.emit('data', 'NONE\r\n');

  assert.deepEqual(states, [
    { kind: 'show', slide: 4, total: 22, name: 'Q4|复盘.pptx', path: 'C:\\Users\\Alice\\Q4|复盘.pptx' },
    { kind: 'edit', slide: 2, total: 22, name: 'Q4|复盘.pptx', path: 'C:\\Users\\Alice\\Q4|复盘.pptx' },
    { kind: 'none' },
  ]);

  // Silence beyond watchdogTimeoutMs must restart PowerShell worker
  await new Promise((r) => setTimeout(r, 220));
  assert.ok(proc.kills.length >= 1, 'watchdog should terminate silent powershell worker');
  assert.ok(spawned.length >= 2, 'bridge should respawn powershell worker after watchdog timeout');

  bridge.stop();
});

test('parsePollLine strips Windows CR and parses SHOW, EDIT, NONE cleanly', () => {
  assert.deepEqual(parsePollLine('SHOW|7|15|Demo.pptx\tD:\\Slides\\Demo.pptx\r'), {
    kind: 'show',
    slide: 7,
    total: 15,
    name: 'Demo.pptx',
    path: 'D:\\Slides\\Demo.pptx',
  });
  assert.deepEqual(parsePollLine('EDIT|1|10|Presentation1\tPresentation1\r'), {
    kind: 'edit',
    slide: 1,
    total: 10,
    name: 'Presentation1',
    path: 'Presentation1',
  });
  assert.deepEqual(parsePollLine('NONE\r'), { kind: 'none' });
});

test('parsePresentationsOutput parses Windows CRLF tab-delimited rows matching PresentationInfo shape', () => {
  const raw = [
    'Q4汇报.pptx\tC:\\Users\\Alice\\Desktop\\Q4汇报.pptx\ttrue\t18',
    'Presentation1\t\tfalse\t3',
  ].join('\r\n');

  assert.deepEqual(parsePresentationsOutput(raw), [
    { name: 'Q4汇报.pptx', path: 'C:\\Users\\Alice\\Desktop\\Q4汇报.pptx', saved: true, slideCount: 18 },
    { name: 'Presentation1', path: 'Presentation1', saved: false, slideCount: 3 },
  ]);
  assert.deepEqual(parsePresentationsOutput(''), []);
});

test('samePath and normalizePathForCompare match Windows paths case-insensitively across slash and Unicode forms', () => {
  assert.equal(
    samePath('C:\\Users\\Alice\\Decks\\Demo.pptx', 'c:\\users\\alice\\decks\\demo.pptx', 'win32'),
    true,
  );
  assert.equal(
    samePath('C:/Users/Alice/Sub/../Decks/Demo.pptx', 'c:\\USERS\\alice\\decks\\DEMO.PPTX', 'win32'),
    true,
  );
  assert.equal(
    samePath('C:\\Users\\Alice\\cafe\u0301.pptx', 'c:\\users\\alice\\caf\u00e9.pptx', 'win32'),
    true,
  );
  assert.equal(
    samePath('C:\\Users\\Alice\\Demo1.pptx', 'C:\\Users\\Alice\\Demo2.pptx', 'win32'),
    false,
  );
  assert.equal(
    normalizePathForCompare('C:/Users/Alice/Demo.PPTX', 'win32'),
    'c:\\users\\alice\\demo.pptx',
  );
  // Non-Windows platforms remain case-sensitive for non-existent paths
  assert.equal(
    samePath('/nonexistent/AuroTest/Deck.pptx', '/nonexistent/AuroTest/deck.pptx', 'darwin'),
    false,
  );
});

test('Windows PowerShell invocations pass untrusted file paths strictly via env vars (path injection safe)', () => {
  const maliciousSrc = "C:\\Users\\O'Brien\\$(calc.exe); Remove-Item -Recurse \"C:\\\"; `whoami` | dir\\demo.pptx";
  const maliciousOut = "C:\\Temp\\out'; Start-Process notepad; \"$(1+1)\".pdf";

  const openInv = buildWinOpenPresentationInvocation(maliciousSrc);
  assert.equal(openInv.command, POWERSHELL_EXE);
  assert.deepEqual(openInv.args, [...POWERSHELL_BASE_ARGS, WIN_OPEN_PRESENTATION_SCRIPT]);
  assert.equal(openInv.args.join(' ').includes(maliciousSrc), false);
  assert.equal(openInv.args.join(' ').includes('calc.exe'), false);
  assert.equal(openInv.env.AURO_PPT_FILE, path.win32.resolve(maliciousSrc));

  const showInv = buildWinStartSlideShowInvocation(maliciousSrc, 5.4, true);
  assert.equal(showInv.command, POWERSHELL_EXE);
  assert.deepEqual(showInv.args, [...POWERSHELL_BASE_ARGS, WIN_START_SLIDESHOW_SCRIPT]);
  assert.equal(showInv.args.join(' ').includes('calc.exe'), false);
  assert.equal(showInv.env.AURO_PPT_FILE, path.win32.resolve(maliciousSrc));
  assert.equal(showInv.env.AURO_PPT_SLIDE, '5');
  assert.equal(showInv.env.AURO_PPT_PRESENTER, '1');

  const exportInv = buildWinExportPdfInvocation(maliciousSrc, maliciousOut);
  assert.equal(exportInv.command, POWERSHELL_EXE);
  assert.deepEqual(exportInv.args, [...POWERSHELL_BASE_ARGS, WIN_EXPORT_PDF_SCRIPT]);
  assert.equal(exportInv.args.join(' ').includes('calc.exe'), false);
  assert.equal(exportInv.args.join(' ').includes('notepad'), false);
  assert.equal(exportInv.env.AURO_PPT_SOURCE, path.win32.resolve(maliciousSrc));
  assert.equal(exportInv.env.AURO_PPT_OUT, path.win32.resolve(maliciousOut));

  const baseInv = buildPowerShellInvocation(WIN_LIST_PRESENTATIONS_SCRIPT);
  assert.equal(baseInv.command, POWERSHELL_EXE);
  assert.deepEqual(baseInv.args, [...POWERSHELL_BASE_ARGS, WIN_LIST_PRESENTATIONS_SCRIPT]);
});

test('Windows COM scripts satisfy safety and lifecycle invariants', () => {
  const allScripts = [
    WIN_POLL_SCRIPT,
    WIN_HAS_PPT_SCRIPT,
    WIN_LIST_PRESENTATIONS_SCRIPT,
    WIN_OPEN_PRESENTATION_SCRIPT,
    WIN_START_SLIDESHOW_SCRIPT,
    WIN_EXPORT_PDF_SCRIPT,
  ];
  for (const script of allScripts) {
    assert.doesNotMatch(script, /\bInvoke-Expression\b|\biex\b/i, 'scripts must never eval strings');
  }

  // hasPowerPoint and listPresentations must never spawn PowerPoint
  assert.match(WIN_HAS_PPT_SCRIPT, /GetTypeFromProgID\('PowerPoint\.Application'\)/);
  assert.doesNotMatch(WIN_HAS_PPT_SCRIPT, /New-Object\s+-ComObject/i);
  assert.match(WIN_LIST_PRESENTATIONS_SCRIPT, /GetActiveObject\('PowerPoint\.Application'\)/);
  assert.doesNotMatch(WIN_LIST_PRESENTATIONS_SCRIPT, /New-Object\s+-ComObject/i);

  // startSlideShow runs SlideShowSettings.Run() and GotoSlide()
  assert.match(WIN_START_SLIDESHOW_SCRIPT, /\$env:AURO_PPT_FILE/);
  assert.match(WIN_START_SLIDESHOW_SCRIPT, /\$env:AURO_PPT_SLIDE/);
  assert.match(WIN_START_SLIDESHOW_SCRIPT, /SlideShowSettings/);
  assert.match(WIN_START_SLIDESHOW_SCRIPT, /\.Run\(\)/);
  assert.match(WIN_START_SLIDESHOW_SCRIPT, /\.GotoSlide\(\$wanted\)/);

  // exportPresentationPdf uses SaveAs(..., 32) and closes only if opened by us
  assert.match(WIN_EXPORT_PDF_SCRIPT, /\$env:AURO_PPT_SOURCE/);
  assert.match(WIN_EXPORT_PDF_SCRIPT, /\$env:AURO_PPT_OUT/);
  assert.match(WIN_EXPORT_PDF_SCRIPT, /\.SaveAs\(\$normOut,\s*32\)/);
  assert.match(WIN_EXPORT_PDF_SCRIPT, /\$openedByUs\s*=\s*\$true/);
  assert.match(WIN_EXPORT_PDF_SCRIPT, /if\s*\(\$openedByUs\s*-and\s*\$null\s*-ne\s*\$pres\)\s*\{[\s\S]*?\$pres\.Close\(\)/);
});

test('openInPowerPoint validates path and exportPresentationPdf honors AbortSignal', async () => {
  await assert.rejects(() => openInPowerPoint('-NoProfile'), /只能用 Microsoft PowerPoint 打开本地/);
  await assert.rejects(() => openInPowerPoint('relative\\deck.pptx'), /只能用 Microsoft PowerPoint 打开本地/);

  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () => exportPresentationPdf(path.join(os.tmpdir(), 'missing.pptx'), path.join(os.tmpdir(), 'out.pdf'), os.tmpdir(), ac.signal),
    (err: unknown) => err instanceof Error && err.name === 'AbortError',
  );
});
