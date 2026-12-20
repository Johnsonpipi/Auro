import { ChildProcess, spawn } from 'child_process';
import { EventEmitter } from 'events';
import { hasPowerPoint } from './ppt-export';
import { PptState } from './types';

// One long-lived osascript that polls PowerPoint and `log`s state transitions (plus a 5s heartbeat)
// to stderr. Spawning osascript per query costs tens of ms each time; this keeps the cost inside one process.
// `is running` is checked first so polling never launches PowerPoint by itself.
// Don't name variables `out`: it's a reserved word in PowerPoint's dictionary and breaks compilation.
export const POLL_SCRIPT = `
set lastLogged to ""
set sinceLog to 99
repeat
  set stateLine to "NONE"
  set nextDelay to 1.5
  if application "Microsoft PowerPoint" is running then
    tell application "Microsoft PowerPoint"
      try
        with timeout of 3 seconds
          if (count of slide show windows) > 0 then
            set showPres to presentation of slide show window 1
            set totalSlides to count of slides of showPres
            set slideIdx to totalSlides
            try
              set slideIdx to slide index of slide of slide show view of slide show window 1
            on error
              set slideIdx to totalSlides
            end try
            set stateLine to "SHOW|" & slideIdx & "|" & totalSlides & "|" & (name of showPres) & tab & (full name of showPres)
            set nextDelay to 0.15
          else if (count of presentations) > 0 then
            set docPres to active presentation
            try
              set docPres to presentation of document window 1
            end try
            set totalSlides to count of slides of docPres
            set slideIdx to 1
            try
              set slideIdx to slide index of slide range of selection of document window 1
            on error
              set slideIdx to 1
            end try
            set stateLine to "EDIT|" & slideIdx & "|" & totalSlides & "|" & (name of docPres) & tab & (full name of docPres)
            set nextDelay to 0.5
          end if
        end timeout
      on error errMsg number errNum
        if errNum is -1743 then
          set stateLine to "ERR|-1743|Not authorized to send Apple events to Microsoft PowerPoint"
          set nextDelay to 1.5
        else if errNum is -1712 then
          set stateLine to "ERR|-1712|AppleEvent timed out"
          set nextDelay to 1.5
        end if
      end try
    end tell
  end if
  if stateLine is not lastLogged or sinceLog >= 5.0 then
    log stateLine
    set lastLogged to stateLine
    set sinceLog to 0
  end if
  delay nextDelay
  set sinceLog to sinceLog + nextDelay
end repeat
`;

const RESTART_DELAY_MS = 3000;
const MAX_ERROR_BACKOFF_MS = 60_000;
const KILL_ESCALATION_MS = 1000;
const WATCHDOG_TIMEOUT_MS = 15_000;
const AUTOMATION_DENIED_MESSAGE = '没有自动化权限：系统设置 → 隐私与安全性 → 自动化，允许控制 Microsoft PowerPoint';
const APPLE_EVENT_TIMEOUT_MESSAGE = 'PowerPoint 响应超时（可能有弹窗阻塞），请检查 PowerPoint 窗口';

export interface PowerPointBridgeDeps {
  hasPowerPoint?: () => Promise<boolean>;
  spawnProcess?: (command: string, args: string[]) => ChildProcess;
  restartDelayMs?: number;
  killEscalationMs?: number;
  watchdogTimeoutMs?: number;
}

// `SHOW|3|28|name<tab>full name`, or `ERR|-1743|...`. A file name can hold a | but not a tab.
export function parsePollLine(line: string): PptState {
  if (line.startsWith('ERR|')) {
    const [, errNum, ...rest] = line.split('|');
    const detail = rest.join('|').trim();
    if (errNum === '-1743' || line.includes('-1743')) {
      return { kind: 'error', message: AUTOMATION_DENIED_MESSAGE };
    }
    if (errNum === '-1712' || line.includes('-1712')) {
      return { kind: 'error', message: APPLE_EVENT_TIMEOUT_MESSAGE };
    }
    return { kind: 'error', message: detail || line };
  }
  const [fields, fullName] = line.split('\t');
  const [kind, slide, total, ...rest] = fields.split('|');
  if (kind !== 'SHOW' && kind !== 'EDIT') return { kind: 'none' };
  const name = rest.join('|');
  return { kind: kind === 'SHOW' ? 'show' : 'edit', slide: Number(slide) || 1, total: Number(total) || 0, name, path: fullName ?? name };
}

export class PowerPointBridge extends EventEmitter {
  private proc: ChildProcess | null = null;
  private timer: NodeJS.Timeout | null = null;
  private terminatingProcs = new Set<ChildProcess>();
  private killTimers = new Map<ChildProcess, NodeJS.Timeout>();
  private watchdogTimer: NodeJS.Timeout | null = null;
  private launching = false;
  private stopped = false;
  private lastLine = '';
  private errorBackoffMs: number;
  private readonly checkPowerPoint: () => Promise<boolean>;
  private readonly spawnProcess: (command: string, args: string[]) => ChildProcess;
  private readonly restartDelayMs: number;
  private readonly killEscalationMs: number;
  private readonly watchdogTimeoutMs: number;

  constructor(deps: PowerPointBridgeDeps = {}) {
    super();
    this.checkPowerPoint = deps.hasPowerPoint ?? hasPowerPoint;
    this.spawnProcess = deps.spawnProcess ?? ((cmd, args) => spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] }));
    this.restartDelayMs = deps.restartDelayMs ?? RESTART_DELAY_MS;
    this.killEscalationMs = deps.killEscalationMs ?? KILL_ESCALATION_MS;
    this.watchdogTimeoutMs = deps.watchdogTimeoutMs ?? WATCHDOG_TIMEOUT_MS;
    this.errorBackoffMs = this.restartDelayMs;
  }

  start() {
    this.stopped = false;
    this.errorBackoffMs = this.restartDelayMs;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    void this.launch();
  }

  private scheduleRestart(delayMs: number) {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.launch();
    }, delayMs);
  }

  private clearWatchdog() {
    if (this.watchdogTimer) {
      clearTimeout(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  private terminateProcess(proc: ChildProcess, immediateKill = false) {
    const existingTimer = this.killTimers.get(proc);
    if (existingTimer) {
      clearTimeout(existingTimer);
      this.killTimers.delete(proc);
    }
    if (proc.exitCode !== null || proc.signalCode !== null) {
      this.terminatingProcs.delete(proc);
      return;
    }
    this.terminatingProcs.add(proc);
    if (immediateKill) {
      try {
        proc.kill('SIGKILL');
      } catch {
        // already exited
      }
      this.terminatingProcs.delete(proc);
      return;
    }
    try {
      proc.kill('SIGTERM');
    } catch {
      this.terminatingProcs.delete(proc);
      return;
    }
    if (proc.exitCode !== null || proc.signalCode !== null) {
      this.terminatingProcs.delete(proc);
      return;
    }
    const killTimer = setTimeout(() => {
      this.killTimers.delete(proc);
      this.terminatingProcs.delete(proc);
      if (proc.exitCode === null && proc.signalCode === null) {
        try {
          proc.kill('SIGKILL');
        } catch {
          // already exited
        }
      }
    }, this.killEscalationMs);
    killTimer.unref?.();
    this.killTimers.set(proc, killTimer);
    proc.once('exit', () => {
      const t = this.killTimers.get(proc);
      if (t) {
        clearTimeout(t);
        this.killTimers.delete(proc);
      }
      this.terminatingProcs.delete(proc);
    });
  }

  private async launch() {
    if (this.stopped || this.launching || this.proc) return;
    this.launching = true;
    try {
      if (!(await this.checkPowerPoint())) {
        this.emitIfChanged('NONE', { kind: 'none' });
        if (!this.stopped) this.scheduleRestart(60_000);
        return;
      }
      if (this.stopped) return;
      const proc = this.spawnProcess('osascript', ['-e', POLL_SCRIPT]);
      this.proc = proc;
      const startedAt = Date.now();
      let buffer = '';
      let settled = false;

      const armWatchdog = () => {
        if (this.watchdogTimeoutMs <= 0 || this.proc !== proc || this.stopped || settled) return;
        this.clearWatchdog();
        const timer = setTimeout(() => {
          if (this.watchdogTimer === timer) this.watchdogTimer = null;
          if (this.proc !== proc || this.stopped || settled) return;
          settled = true;
          this.proc = null;
          console.warn('[ppt-bridge] osascript heartbeat watchdog timed out; restarting');
          this.terminateProcess(proc);
          const delay = this.errorBackoffMs;
          this.errorBackoffMs = Math.min(this.errorBackoffMs * 2, MAX_ERROR_BACKOFF_MS);
          this.scheduleRestart(delay);
        }, this.watchdogTimeoutMs);
        timer.unref?.();
        this.watchdogTimer = timer;
      };
      armWatchdog();

      proc.stderr?.setEncoding('utf8');
      proc.stderr?.on('data', (chunk: string) => {
        if (this.proc !== proc) return;
        buffer += chunk;
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const rawLine of lines) {
          const trimmed = rawLine.trim();
          if (trimmed) {
            armWatchdog();
            this.handleLine(trimmed);
          }
        }
      });
      proc.on('error', (err) => {
        console.warn('[ppt-bridge] osascript spawn error:', err instanceof Error ? err.message : err);
        if (this.proc === proc) {
          this.proc = null;
          this.clearWatchdog();
        }
        if (settled) return;
        settled = true;
        if (!this.stopped) {
          const delay = this.errorBackoffMs;
          this.errorBackoffMs = Math.min(this.errorBackoffMs * 2, MAX_ERROR_BACKOFF_MS);
          this.scheduleRestart(delay);
        }
      });
      proc.on('exit', (code) => {
        if (this.proc === proc) {
          this.proc = null;
          this.clearWatchdog();
        }
        if (settled) return;
        settled = true;
        if (!this.stopped) {
          const exitedFastOrFailed = (code !== null && code !== 0) || Date.now() - startedAt < 5000;
          if (exitedFastOrFailed) {
            const delay = this.errorBackoffMs;
            this.errorBackoffMs = Math.min(this.errorBackoffMs * 2, MAX_ERROR_BACKOFF_MS);
            this.scheduleRestart(delay);
          } else {
            this.errorBackoffMs = this.restartDelayMs;
            this.scheduleRestart(this.restartDelayMs);
          }
        }
      });
    } finally {
      this.launching = false;
    }
  }

  stop() {
    this.stopped = true;
    this.clearWatchdog();
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    // Escalate any previously watchdog-terminated process directly to SIGKILL so a hung osascript never leaks.
    for (const stale of [...this.terminatingProcs]) {
      this.terminateProcess(stale, true);
    }
    const proc = this.proc;
    this.proc = null;
    if (!proc) return;
    this.terminateProcess(proc);
  }

  private handleLine(line: string) {
    if (!line) return;
    if (line.includes('execution error')) {
      // -1743: the user hasn't allowed this app to control PowerPoint (System Settings → Automation).
      const message = line.includes('-1743')
        ? AUTOMATION_DENIED_MESSAGE
        : line.includes('-1712')
          ? APPLE_EVENT_TIMEOUT_MESSAGE
          : line;
      this.emitIfChanged(`ERR|${message}`, { kind: 'error', message });
      return;
    }

    const parsed = parsePollLine(line);
    if (parsed.kind === 'error') {
      this.emitIfChanged(`ERR|${parsed.message}`, parsed);
      return;
    }

    this.errorBackoffMs = this.restartDelayMs;
    this.emitIfChanged(line, parsed);
  }

  private emitIfChanged(line: string, state: PptState) {
    if (line === this.lastLine) return;
    this.lastLine = line;
    this.emit('state', state);
  }
}
