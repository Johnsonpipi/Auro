import { tr } from './i18n';
import { BrowserWindow, systemPreferences } from 'electron';
import { EventEmitter } from 'events';
import { BeatTracker } from './beat-follow';
import { loadPage, type PageName } from './pages';
import { coachSettings, paceSettings } from './settings';
import { encodeWav, hotwordList, transcribe } from './transcriber';
import type { AudioClip } from './types';

// Moves the script's breath highlight with the speaker's voice during the talk. It has its own hidden recorder, so the
// card stays on screen; 答辩 is another thing entirely. No model is asked anything: only the transcriber is used.

export interface FollowTarget {
  page: string; // changes with the slide
  script: string;
  terms: string[];
}

const TICK_MS = 250;
const SPOKEN_SHARE = 0.9; // the speaking rate counts pauses too short to end the voice
const DEFAULT_BASE_BACKOFF_MS = 1_000;
const DEFAULT_MAX_CONSECUTIVE_FAILURES = 5;
const DEFAULT_STABLE_RESET_MS = 10_000;
const SLIDE_TURN_GRACE_MS = 300; // straddling clip must contain >=300ms of speech after slide turn
const MAX_IN_FLIGHT_CLIPS = 2;
const MAX_QUEUED_CLIPS = 2;

export interface FollowerMicPermissionPrefs {
  getMediaAccessStatus?: (mediaType: 'microphone') => string;
  askForMediaAccess?: (mediaType: 'microphone') => Promise<boolean>;
}

export interface FollowerMicPermissionResult {
  granted: boolean;
  explicitlyDenied: boolean;
  status: string;
}

export function formatFollowerMicPermissionError(platform: NodeJS.Platform = process.platform): string {
  if (platform === 'darwin') {
    return tr('没有麦克风权限：请到「系统设置 → 隐私与安全性 → 麦克风」允许 Auro 后重试');
  }
  if (platform === 'win32') {
    return tr('没有麦克风权限：请到「Windows 设置 → 隐私和安全性 → 麦克风」允许 Auro 后重试');
  }
  return tr('没有麦克风权限：请在系统隐私设置中允许 Auro 访问麦克风后重试');
}

export async function checkFollowerMicrophonePermission(
  prefs: FollowerMicPermissionPrefs = systemPreferences,
  platform: NodeJS.Platform = process.platform,
): Promise<FollowerMicPermissionResult> {
  if (platform === 'darwin') {
    const status = typeof prefs.getMediaAccessStatus === 'function' ? prefs.getMediaAccessStatus('microphone') : 'unknown';
    if (status === 'denied' || status === 'restricted') {
      return { granted: false, explicitlyDenied: true, status };
    }
    if (status === 'granted') {
      return { granted: true, explicitlyDenied: false, status };
    }
    const granted =
      status === 'not-determined' && typeof prefs.askForMediaAccess === 'function'
        ? await prefs.askForMediaAccess('microphone')
        : false;
    return { granted, explicitlyDenied: !granted, status };
  }

  // `askForMediaAccess` is macOS-only in Electron and throws on Windows.
  let status = 'unknown';
  if (typeof prefs.getMediaAccessStatus === 'function') {
    try {
      status = prefs.getMediaAccessStatus('microphone');
    } catch {
      status = 'unknown';
    }
  }
  if (status === 'denied' || status === 'restricted') {
    return { granted: false, explicitlyDenied: true, status };
  }
  return { granted: true, explicitlyDenied: false, status };
}

export interface FollowerOptions {
  baseBackoffMs?: number;
  maxConsecutiveFailures?: number;
  stableResetMs?: number;
  now?: () => number;
}

export class Follower extends EventEmitter {
  private listener: BrowserWindow | null = null;
  private listenerReady = false;
  private teardownCurrentListener: ((isFailure: boolean) => void) | null = null;
  private lastError: string | null = null;
  private activeDeviceId = '';
  private lastAttemptedDeviceId: string | null = null;
  private target: FollowTarget | null = null;
  private tracker: BeatTracker | null = null;
  private beat: number | null = null;
  private previous = '';
  private clipSeq = 0;
  private lastAppliedClipSeq = 0;
  private inFlightClips = new Set<Promise<void>>();
  private queuedClips: Array<{ clip: AudioClip; resolve: () => void }> = [];
  private spoken: { from: number; to: number | null }[] = [];
  private anchor = 0; // when the words last placed in the script were said
  private since = 0; // when this slide came up
  private opening = false;
  private tearingDown = false;
  private consecutiveFailures = 0;
  private nextRetryAt = 0;
  private timer: NodeJS.Timeout | undefined;
  private stableTimer: NodeJS.Timeout | undefined;
  private clipAbort: AbortController | null = null;
  private counts = { heard: 0, placed: 0 };
  private permissionBlocked = false;
  private readonly baseBackoffMs: number;
  private readonly maxConsecutiveFailures: number;
  private readonly stableResetMs: number;
  private readonly now: () => number;

  constructor(
    private readonly window: { preload: string; page: PageName },
    options?: FollowerOptions,
  ) {
    super();
    this.baseBackoffMs = options?.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;
    this.maxConsecutiveFailures = options?.maxConsecutiveFailures ?? DEFAULT_MAX_CONSECUTIVE_FAILURES;
    this.stableResetMs = options?.stableResetMs ?? DEFAULT_STABLE_RESET_MS;
    this.now = options?.now ?? (() => Date.now());
  }

  get active() {
    return Boolean(this.listener && !this.listener.isDestroyed());
  }

  get ready() {
    return Boolean(this.listener && !this.listener.isDestroyed() && this.listenerReady);
  }

  get lastErrorMessage() {
    return this.lastError;
  }

  onListenerReady(): void {
    if (!this.listener || this.listener.isDestroyed()) return;
    const wasReady = this.listenerReady;
    this.listenerReady = true;
    this.lastError = null;
    if (this.consecutiveFailures > 0) this.resetFailureState();
    if (!wasReady) this.emit('changed');
  }

  onListenerError(err: string): void {
    const msg = typeof err === 'string' && err.trim() ? err.trim() : tr('麦克风采集异常');
    this.lastError = msg;
    console.warn(`[follow] listener error: ${msg}`);
    if (this.teardownCurrentListener) {
      this.teardownCurrentListener(true);
    } else if (this.listener) {
      const old = this.listener;
      this.listener = null;
      this.listenerReady = false;
      this.activeDeviceId = '';
      clearInterval(this.timer);
      this.timer = undefined;
      this.clearStableTimer();
      if (!old.isDestroyed()) old.destroy();
      this.recordFailure();
      this.tearingDown = true;
      try {
        this.emit('changed');
      } finally {
        this.tearingDown = false;
      }
    }
  }

  // Called with what should be followed now, or null when nothing should: the microphone is open only in between.
  sync(target: FollowTarget | null) {
    if (!target) return this.close();
    if (target.page !== this.target?.page || target.script !== this.target?.script) this.turnTo(target);
    this.target = target;
    const desiredDeviceId = coachSettings().deviceId;
    if (this.lastAttemptedDeviceId !== null && this.lastAttemptedDeviceId !== desiredDeviceId) {
      this.resetFailureState();
    }
    if (this.listener && !this.listener.isDestroyed() && this.activeDeviceId !== desiredDeviceId) {
      this.reopenListener();
      return;
    }
    if (!this.listener || this.listener.isDestroyed()) {
      if (
        !this.permissionBlocked &&
        !this.tearingDown &&
        this.consecutiveFailures < this.maxConsecutiveFailures &&
        this.now() >= this.nextRetryAt
      ) {
        void this.open();
      }
    }
  }

  isListener(contents: Electron.WebContents) {
    return Boolean(this.listener && !this.listener.isDestroyed() && this.listener.webContents === contents);
  }

  onVoice(speaking: boolean) {
    if (speaking && this.active && this.consecutiveFailures > 0) this.resetFailureState();
    const last = this.spoken.at(-1);
    if (speaking && (!last || last.to !== null)) this.spoken.push({ from: Date.now(), to: null });
    if (!speaking && last && last.to === null) last.to = Date.now();
  }

  onClip(clip: AudioClip): Promise<void> {
    const { page } = this.target ?? {};
    const spokeEnd = clip.spokeUntil ?? clip.endedAt;
    // Allow clips that started slightly before `this.since` due to 384ms VAD preroll or continuous speech
    // across a slide turn, as long as speech continued meaningfully into the new slide.
    if (!this.tracker || page === undefined || (clip.startedAt < this.since && spokeEnd < this.since + SLIDE_TURN_GRACE_MS)) {
      return Promise.resolve();
    }
    if (this.inFlightClips.size >= MAX_IN_FLIGHT_CLIPS) {
      return new Promise<void>((resolve) => {
        if (this.queuedClips.length >= MAX_QUEUED_CLIPS) {
          const dropped = this.queuedClips.shift();
          dropped?.resolve();
        }
        this.queuedClips.push({ clip, resolve });
      });
    }
    return this.dispatchClip(clip);
  }

  private dispatchClip(clip: AudioClip): Promise<void> {
    const task = this.transcribeClip(clip);
    this.inFlightClips.add(task);
    void task.finally(() => {
      this.inFlightClips.delete(task);
      this.drainClipQueue();
    });
    return task;
  }

  private drainClipQueue(): void {
    while (this.inFlightClips.size < MAX_IN_FLIGHT_CLIPS && this.queuedClips.length > 0) {
      const next = this.queuedClips.shift()!;
      const { page } = this.target ?? {};
      const spokeEnd = next.clip.spokeUntil ?? next.clip.endedAt;
      if (!this.tracker || page === undefined || (next.clip.startedAt < this.since && spokeEnd < this.since + SLIDE_TURN_GRACE_MS)) {
        next.resolve();
        continue;
      }
      void this.dispatchClip(next.clip).finally(() => next.resolve());
    }
  }

  private clearQueuedClips(): void {
    if (this.queuedClips.length === 0) return;
    const pending = this.queuedClips;
    this.queuedClips = [];
    for (const item of pending) item.resolve();
  }

  private async transcribeClip(clip: AudioClip): Promise<void> {
    const { page, terms } = this.target ?? {};
    if (!this.tracker || page === undefined) return;
    const tracker = this.tracker;
    const seq = ++this.clipSeq;
    const signal = this.clipAbort?.signal;
    try {
      const text = await transcribe(
        encodeWav(clip.pcm, clip.sampleRate),
        { terms: terms ?? [], previous: this.previous },
        coachSettings(),
        signal,
      );
      if (!text) return;
      if (tracker !== this.tracker || signal?.aborted) return; // the slide moved on while it was being transcribed
      if (seq < this.lastAppliedClipSeq) return; // a newer clip already completed first; drop stale out-of-order result
      this.lastAppliedClipSeq = seq;
      this.previous = text;
      const placed = tracker.heard(text);
      this.counts.heard++;
      if (placed) {
        this.counts.placed++;
        this.anchor = Math.max(this.anchor, clip.spokeUntil ?? clip.endedAt);
      }
      console.log(`[follow] ${page} ${placed ? '对上' : '没对上'} 第 ${(tracker.beat() ?? 0) + 1} 段「${text}」`);
      this.report();
    } catch (err) {
      if (signal?.aborted) return;
      console.warn('[follow] transcribing failed:', err instanceof Error ? err.message : err); // the voice still moves it on
    }
  }

  private turnTo(target: FollowTarget) {
    this.clipAbort?.abort();
    this.clipAbort = new AbortController();
    this.clearQueuedClips();
    this.tracker = new BeatTracker(target.script);
    this.beat = null;
    this.previous = '';
    this.lastAppliedClipSeq = this.clipSeq;
    this.anchor = this.since = Date.now();
    this.spoken = this.spoken.filter((s) => s.to === null).map(() => ({ from: this.since, to: null }));
  }

  private spokenSince(at: number) {
    const now = Date.now();
    return this.spoken.reduce((ms, s) => ms + Math.max(0, (s.to ?? now) - Math.max(s.from, at)), 0);
  }

  private report() {
    if (!this.tracker || this.spoken.length === 0) return; // nothing said on this slide yet
    const charsPerMs = (paceSettings().speechRate * SPOKEN_SHARE) / 60_000;
    const beat = this.tracker.beat(this.spokenSince(this.anchor), charsPerMs);
    if (beat === null || beat === this.beat) return;
    this.beat = beat;
    this.emit('beat', beat);
  }

  private clearStableTimer() {
    if (this.stableTimer) {
      clearTimeout(this.stableTimer);
      this.stableTimer = undefined;
    }
  }

  private resetFailureState() {
    this.consecutiveFailures = 0;
    this.nextRetryAt = 0;
  }

  private recordFailure() {
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= this.maxConsecutiveFailures) {
      this.nextRetryAt = Number.POSITIVE_INFINITY;
      console.warn(
        `[follow] listener failed ${this.consecutiveFailures} times consecutively; pausing auto-reopen until reset`,
      );
      return;
    }
    // First failure blocks synchronous reopen via `tearingDown`; repeated failures back off exponentially.
    const backoffMs =
      this.consecutiveFailures <= 1 ? 0 : this.baseBackoffMs * 2 ** (this.consecutiveFailures - 2);
    this.nextRetryAt = backoffMs > 0 ? this.now() + backoffMs : 0;
  }

  private reopenListener() {
    const old = this.listener;
    this.listener = null;
    this.listenerReady = false;
    this.teardownCurrentListener = null;
    this.activeDeviceId = '';
    clearInterval(this.timer);
    this.timer = undefined;
    this.clearStableTimer();
    this.resetFailureState();
    if (old && !old.isDestroyed()) old.destroy();
    this.tearingDown = true;
    try {
      this.emit('changed');
    } finally {
      this.tearingDown = false;
    }
    if (this.target) void this.open();
  }

  private async open() {
    if (this.opening) return;
    if (this.consecutiveFailures >= this.maxConsecutiveFailures || this.now() < this.nextRetryAt) return;
    this.opening = true;
    let granted = false;
    let explicitlyDenied = false;
    let permissionCheckThrew = false;
    try {
      const res = await checkFollowerMicrophonePermission(systemPreferences);
      granted = res.granted;
      explicitlyDenied = res.explicitlyDenied;
    } catch (err) {
      console.warn('[follow] microphone permission check failed:', err instanceof Error ? err.message : err);
      granted = false;
      permissionCheckThrew = true;
    } finally {
      this.opening = false;
    }
    if (!granted) {
      if (explicitlyDenied) {
        this.permissionBlocked = true;
        this.lastError = formatFollowerMicPermissionError();
      } else if (permissionCheckThrew) {
        this.recordFailure();
      }
      console.warn('[follow] no microphone permission');
    } else {
      this.permissionBlocked = false;
    }
    if (!granted || !this.target || (this.listener && !this.listener.isDestroyed())) return;
    const deviceId = coachSettings().deviceId;
    this.lastAttemptedDeviceId = deviceId;
    const win = new BrowserWindow({
      show: false,
      width: 320,
      height: 200,
      skipTaskbar: true,
      webPreferences: {
        preload: this.window.preload,
        backgroundThrottling: false,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
      },
    });
    this.listener = win;
    this.listenerReady = false;
    this.lastError = null;
    this.activeDeviceId = deviceId;
    const teardownListener = (isFailure: boolean) => {
      const wasCurrent = this.listener === win;
      if (wasCurrent) {
        this.listener = null;
        this.listenerReady = false;
        this.teardownCurrentListener = null;
        this.activeDeviceId = '';
        clearInterval(this.timer);
        this.timer = undefined;
        this.clearStableTimer();
      }
      if (!win.isDestroyed()) win.destroy();
      if (!wasCurrent) return;
      if (isFailure) this.recordFailure();
      this.tearingDown = true;
      try {
        this.emit('changed');
      } finally {
        this.tearingDown = false;
      }
    };
    this.teardownCurrentListener = teardownListener;
    win.on('closed', () => teardownListener(true));
    win.webContents.on('render-process-gone', () => {
      console.warn('[follow] listener renderer crashed; cleaning up');
      teardownListener(true);
    });
    this.clearStableTimer();
    this.stableTimer = setTimeout(() => {
      this.stableTimer = undefined;
      if (this.listener === win && !win.isDestroyed()) {
        this.resetFailureState();
      }
    }, this.stableResetMs);
    this.stableTimer.unref?.();
    void loadPage(win, this.window.page, { device: deviceId, system: '0', follow: '1' }).catch((err) => {
      if (!win.isDestroyed()) console.warn('[follow] loadPage failed:', err);
      teardownListener(true);
    });
    clearInterval(this.timer);
    this.timer = setInterval(() => this.report(), TICK_MS);
    this.emit('changed');
  }

  private close() {
    this.clipAbort?.abort();
    this.clipAbort = null;
    this.clearQueuedClips();
    this.target = this.tracker = null;
    this.permissionBlocked = false;
    this.lastAttemptedDeviceId = null;
    this.lastError = null;
    this.resetFailureState();
    this.previous = '';
    this.lastAppliedClipSeq = this.clipSeq;
    clearInterval(this.timer);
    this.timer = undefined;
    this.clearStableTimer();
    this.spoken = [];
    const listener = this.listener;
    this.listener = null;
    this.listenerReady = false;
    this.teardownCurrentListener = null;
    this.activeDeviceId = '';
    if (!listener) return;
    if (!listener.isDestroyed()) listener.destroy();
    console.log(`[follow] 这次对上 ${this.counts.placed}/${this.counts.heard} 句`);
    this.counts = { heard: 0, placed: 0 };
    this.emit('changed');
  }
}

export const followTerms = (title: string) => [...hotwordList(), ...(title ? [title.replace(/[0-9]/g, '')] : [])];
