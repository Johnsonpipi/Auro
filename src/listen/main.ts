import { tr, uiLocale } from '../../electron/i18n';
import { api, initUiLocale } from '../api';
import { detectAppPlatform } from '../shared/platform';
import {
  FOLLOW_CUTS,
  meterLevel,
  openMic,
  openSystemAudio,
  SAMPLE_RATE,
  Segmenter,
  systemAudioDenied,
  toPcm16,
  type Mic,
} from '../shared/mic';

// The hidden recorder window → speech clips & raw PCM chunks → main process.
// Modes:
// - ?follow=1       : Script follow-along (microphone only, fast FOLLOW_CUTS, no PCM disk recording)
// - ?mode=online    : Online meeting (system audio [other] + microphone [self], real-time clips + streaming PCM)
// - ?mode=offline   : Offline meeting (microphone only, 0 real-time ASR clips, streaming PCM + level meter)

const params = new URLSearchParams(location.search);
const device = params.get('device') ?? '';
const following = params.get('follow') === '1';
const modeParam = params.get('mode');
const mode: 'follow' | 'online' | 'offline' =
  following ? 'follow' : modeParam === 'online' ? 'online' : modeParam === 'offline' ? 'offline' : params.get('system') === '1' ? 'online' : 'offline';

let micSpeaking = false;
let sysSpeaking = false;
const syncVoice = () => api.listenVoice(micSpeaking, sysSpeaking);

// ── Real-time clip segmenters (used by `follow` and `online`) ──

const micSegmenter =
  mode === 'follow' || mode === 'online'
    ? new Segmenter(
        (pcm, startedAt, endedAt, spokeUntil) =>
          api.listenClip({
            pcm: pcm.buffer as ArrayBuffer,
            sampleRate: SAMPLE_RATE,
            startedAt,
            endedAt,
            spokeUntil,
            channel: 'mic',
          }),
        (speaking) => {
          micSpeaking = speaking;
          syncVoice();
        },
        mode === 'follow' ? FOLLOW_CUTS : undefined,
      )
    : null;

const sysSegmenter =
  mode === 'online'
    ? new Segmenter(
        (pcm, startedAt, endedAt, spokeUntil) =>
          api.listenClip({
            pcm: pcm.buffer as ArrayBuffer,
            sampleRate: SAMPLE_RATE,
            startedAt,
            endedAt,
            spokeUntil,
            channel: 'remote',
          }),
        (speaking) => {
          sysSpeaking = speaking;
          syncVoice();
        },
      )
    : null;

// ── Streaming raw PCM16 spooler (~1s batches → main process disk write) ──

const PCM_FLUSH_FRAMES = 8; // 8 * 128ms ≈ 1.024s per IPC chunk

class PcmSpooler {
  private frames: Float32Array[] = [];
  private batchStartedAt = 0;

  constructor(private readonly channel: 'mic' | 'remote') {}

  push(frame: Float32Array) {
    if (this.frames.length === 0) this.batchStartedAt = Date.now();
    this.frames.push(frame);
    if (this.frames.length >= PCM_FLUSH_FRAMES) this.flush();
  }

  flush() {
    if (this.frames.length === 0) return;
    const pcm = toPcm16(this.frames);
    const startedAt = this.batchStartedAt;
    this.frames = [];
    this.batchStartedAt = 0;
    api.listenPcm?.({
      pcm: pcm.buffer as ArrayBuffer,
      sampleRate: SAMPLE_RATE,
      channel: this.channel,
      startedAt,
    });
  }
}

const micSpooler = mode === 'online' || mode === 'offline' ? new PcmSpooler('mic') : null;
const sysSpooler = mode === 'online' ? new PcmSpooler('remote') : null;

// Simple RMS voice activity flag for offline mode (no ASR segmenter needed)
const OFFLINE_SPEECH_RMS = 0.015;
let offlineQuietCount = 0;

let lastLevel = 0;
let micRms = 0;
let sysRms = 0;

function reportLevel() {
  const now = Date.now();
  if (now - lastLevel > 120) {
    lastLevel = now;
    api.listenLevel(meterLevel(Math.max(micRms, sysRms)));
  }
}

let activeMic: Mic | null = null;
let activeSys: Mic | null = null;
let micTrackPending = false;
let sysTrackPending = false;
let slowTimer: ReturnType<typeof setTimeout> | null = null;
let disposed = false;
let readySent = false;
let paused = false;

api.onListenPaused?.((nextPaused) => {
  const next = Boolean(nextPaused);
  if (next === paused) return;
  paused = next;
  if (paused) {
    micSegmenter?.flush();
    sysSegmenter?.flush();
    micSpooler?.flush();
    sysSpooler?.flush();
    micRms = 0;
    sysRms = 0;
    offlineQuietCount = 0;
    micSpeaking = false;
    sysSpeaking = false;
    syncVoice();
    lastLevel = Date.now();
    api.listenLevel(0);
  }
});

function signalReadyOnce() {
  if (readySent || disposed) return;
  readySent = true;
  api.listenReady();
}

function closeStreams() {
  if (slowTimer !== null) {
    clearTimeout(slowTimer);
    slowTimer = null;
  }
  micSegmenter?.flush();
  sysSegmenter?.flush();
  micSpooler?.flush();
  sysSpooler?.flush();
  activeMic?.close();
  activeMic = null;
  activeSys?.close();
  activeSys = null;
}

function teardown() {
  if (disposed) return;
  disposed = true;
  closeStreams();
}

window.addEventListener('pagehide', teardown);
window.addEventListener('beforeunload', teardown);

function formatMicError(err: unknown): string {
  const name = err instanceof DOMException ? err.name : '';
  if (name === 'NotAllowedError') {
    const platform = detectAppPlatform();
    if (platform === 'win32') {
      return tr('没有麦克风权限：请到「Windows 设置 → 隐私和安全性 → 麦克风」允许 Auro 后重试');
    }
    if (platform === 'darwin') {
      return tr('没有麦克风权限：到「系统设置 → 隐私与安全性 → 麦克风」里允许，然后重启');
    }
    return tr('没有麦克风权限：请在系统隐私设置中允许 Auro 访问麦克风后重试');
  }
  if (name === 'NotFoundError') {
    return tr('找不到麦克风');
  }
  return tr('打开麦克风失败：{0}', err instanceof Error ? err.message : String(err));
}

function formatNoAudioInputError(): string {
  if (uiLocale() === 'en') {
    return tr('未能接入系统声音或麦克风，请检查 macOS 麦克风与系统录音权限');
  }
  const platform = detectAppPlatform();
  if (platform === 'win32') {
    return '未能接入系统声音或麦克风，请检查 Windows 麦克风与系统音频权限';
  }
  if (platform === 'darwin') {
    return tr('未能接入系统声音或麦克风，请检查 macOS 麦克风与系统录音权限');
  }
  return '未能接入系统声音或麦克风，请检查系统麦克风与音频录制权限';
}

function formatSystemAudioFatalError(): string {
  return uiLocale() === 'en'
    ? 'System audio capture stopped and no microphone is connected. Check your audio device or permissions.'
    : '电脑系统音频采集已中断，且未接入麦克风，请检查音频设备连接或系统权限';
}

async function startMicTrack(): Promise<boolean> {
  let lost = false;
  micTrackPending = true;
  try {
    const mic = await openMic(
      device,
      (frame, rms) => {
        if (disposed || lost || paused) return;
        micRms = rms;
        if (micSegmenter) {
          micSegmenter.push(frame, rms);
        } else {
          // Offline mode: lightweight RMS speech indicator
          if (rms >= OFFLINE_SPEECH_RMS) {
            offlineQuietCount = 0;
            if (!micSpeaking) {
              micSpeaking = true;
              syncVoice();
            }
          } else {
            offlineQuietCount += 1;
            if (micSpeaking && offlineQuietCount >= 6) {
              micSpeaking = false;
              syncVoice();
            }
          }
        }
        micSpooler?.push(frame);
        reportLevel();
      },
      () => {
        lost = true;
        if (disposed) return;
        micSegmenter?.flush();
        micSpooler?.flush();
        micRms = 0;
        micSpeaking = false;
        syncVoice();
        lastLevel = Date.now();
        api.listenLevel(meterLevel(Math.max(micRms, sysRms)));
        activeMic?.close();
        activeMic = null;
        const hasSysFallback = mode === 'online' && Boolean(activeSys);
        api.listenError(
          hasSysFallback
            ? tr('麦克风采集已中断（已继续录制系统声音），请检查麦克风连接或权限')
            : tr('麦克风采集已中断，请检查设备连接或系统权限'),
        );
        if (!hasSysFallback && !(mode === 'online' && sysTrackPending)) {
          teardown();
        }
      },
    );
    if (disposed || lost) {
      mic.close();
      return false;
    }
    activeMic = mic;
    if (mode === 'online') signalReadyOnce();
    return true;
  } catch (err) {
    if (!disposed) {
      if (mode === 'online') {
        // In online mode, system audio can still keep recording even if mic failed;
        // defer fatal error reporting until boot() knows whether both tracks failed.
        console.warn('[listen] mic unavailable in online mode:', formatMicError(err));
      } else {
        api.listenError(formatMicError(err));
      }
    }
    return false;
  } finally {
    micTrackPending = false;
  }
}

async function startSystemTrack(): Promise<boolean> {
  let lost = false;
  sysTrackPending = true;
  slowTimer = setTimeout(() => {
    if (!disposed) api.listenSystemAudio(systemAudioDenied());
  }, 10_000);
  try {
    const sys = await openSystemAudio(
      (frame, rms) => {
        if (disposed || lost || paused) return;
        sysRms = rms;
        sysSegmenter?.push(frame, rms);
        sysSpooler?.push(frame);
        reportLevel();
      },
      () => {
        lost = true;
        if (disposed) return;
        sysSegmenter?.flush();
        sysSpooler?.flush();
        sysRms = 0;
        sysSpeaking = false;
        syncVoice();
        lastLevel = Date.now();
        api.listenLevel(meterLevel(Math.max(micRms, sysRms)));
        activeSys?.close();
        activeSys = null;
        if (activeMic) {
          api.listenSystemAudio(tr('电脑系统音频采集已中断（已继续使用麦克风录音）'));
        } else if (!micTrackPending) {
          api.listenError(formatSystemAudioFatalError());
          teardown();
        }
      },
    );
    if (disposed || lost) {
      sys.close();
      return false;
    }
    activeSys = sys;
    api.listenSystemAudio(null);
    if (mode === 'online') signalReadyOnce();
    return true;
  } catch (err) {
    if (!disposed) {
      api.listenSystemAudio(err instanceof Error ? err.message : String(err));
    }
    return false;
  } finally {
    sysTrackPending = false;
    if (slowTimer !== null) {
      clearTimeout(slowTimer);
      slowTimer = null;
    }
  }
}

async function boot() {
  if (mode === 'follow' || mode === 'offline') {
    const ok = await startMicTrack();
    if (ok && activeMic) signalReadyOnce();
    else teardown();
    return;
  }

  // Online mode: open BOTH system audio ([对方]) and microphone ([我方]).
  // Whichever track opens first immediately signals ready so a slow getDisplayMedia prompt
  // never blocks mic recording; only report fatal error if BOTH tracks fail or end during startup.
  const [sysOk, micOk] = await Promise.all([startSystemTrack(), startMicTrack()]);
  const hasSys = sysOk && activeSys !== null;
  const hasMic = micOk && activeMic !== null;
  if (hasSys || hasMic) {
    signalReadyOnce();
    if (hasSys && !hasMic && !disposed) {
      api.listenSystemAudio(tr('麦克风未接入，当前仅录制系统声音（[对方]）'));
    }
  } else if (!disposed) {
    api.listenError(formatNoAudioInputError());
    teardown();
  }
}

void initUiLocale()
  .catch(() => {})
  .then(boot);
