import { tr } from '../../electron/i18n';
// Microphone capture at 16 kHz mono, in ~128 ms frames, and a pause detector that cuts the stream
// into speech clips. Used by the hidden recorder window and the settings page's test.

export const SAMPLE_RATE = 16000;
const FRAME = 2048; // samples per frame: 128 ms at 16 kHz
export const FRAME_MS = (FRAME / SAMPLE_RATE) * 1000;

export interface Mic {
  close(): void;
}

// Calls onFrame with 16 kHz samples and their loudness (RMS). Falls back to the default microphone
// when the saved one has been unplugged. onLost fires if the microphone track ends mid-capture.
export async function openMic(
  deviceId: string,
  onFrame: (samples: Float32Array, rms: number) => void,
  onLost?: () => void,
): Promise<Mic> {
  const audio = (id?: string): MediaTrackConstraints => ({
    ...(id && { deviceId: { exact: id } }),
    channelCount: 1,
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
  });
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: audio(deviceId || undefined) });
  } catch (err) {
    if (!deviceId || !(err instanceof DOMException) || !['NotFoundError', 'OverconstrainedError'].includes(err.name)) throw err;
    stream = await navigator.mediaDevices.getUserMedia({ audio: audio() });
  }
  const [track] = stream.getAudioTracks();
  if (!track) {
    stream.getTracks().forEach((t) => t.stop());
    throw new Error(tr('找不到可用的麦克风音轨'));
  }
  if (track.readyState === 'ended') {
    stream.getTracks().forEach((t) => t.stop());
    throw new Error(tr('麦克风采集已中断'));
  }
  if (onLost) {
    track.addEventListener('ended', onLost, { once: true });
    return pipeStream(stream, onFrame, () => track.removeEventListener('ended', onLost));
  }
  return pipeStream(stream, onFrame);
}

// Captures desktop/system audio loopback (via Electron's setDisplayMediaRequestHandler with audio: 'loopback')
// so online meeting participants (Tencent Meeting, Feishu, Zoom) can be heard even when wearing headphones.
// macOS hands back a dead track when System Audio Recording is denied. onLost fires if the capture dies later.
export const systemAudioDenied = () => tr('没有系统录音权限，听不到线上对方的声音：到「系统设置 → 隐私与安全性 → 录屏与系统录音」里允许「Auro」，然后重启');

export async function openSystemAudio(onFrame: (samples: Float32Array, rms: number) => void, onLost: () => void): Promise<Mic> {
  const stream = await navigator.mediaDevices.getDisplayMedia({ audio: true, video: true });
  for (const track of stream.getVideoTracks()) {
    track.stop();
    stream.removeTrack(track);
  }
  const [track] = stream.getAudioTracks();
  if (!track) throw new Error(tr('电脑声音没接入，听不到线上会议'));
  if (track.readyState === 'ended') {
    track.stop();
    throw new Error(systemAudioDenied());
  }
  track.addEventListener('ended', onLost, { once: true });
  return pipeStream(stream, onFrame, () => track.removeEventListener('ended', onLost));
}

async function pipeStream(
  stream: MediaStream,
  onFrame: (samples: Float32Array, rms: number) => void,
  onClose?: () => void,
): Promise<Mic> {
  // Chromium resamples the stream into a 16 kHz context; if it can't, downsample by hand.
  let ctx: AudioContext | null = null;
  let source: MediaStreamAudioSourceNode | null = null;
  let processor: ScriptProcessorNode | null = null;
  let mute: GainNode | null = null;
  let closed = false;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    onClose?.();
    if (processor) {
      processor.onaudioprocess = null;
      try {
        processor.disconnect();
      } catch {
        /* already disconnected */
      }
    }
    if (mute) {
      try {
        mute.disconnect();
      } catch {
        /* already disconnected */
      }
    }
    if (source) {
      try {
        source.disconnect();
      } catch {
        /* already disconnected */
      }
    }
    stream.getTracks().forEach((t) => t.stop());
    if (ctx) {
      ctx.onstatechange = null;
      if (ctx.state !== 'closed') {
        void ctx.close().catch(() => {});
      }
    }
  };

  try {
    try {
      ctx = new AudioContext({ sampleRate: SAMPLE_RATE });
    } catch {
      ctx = new AudioContext();
    }
    const activeCtx = ctx;
    activeCtx.onstatechange = () => {
      if (closed) return;
      const state = activeCtx.state as string;
      if (state === 'suspended' || state === 'interrupted') {
        void activeCtx.resume().catch(() => {});
      }
    };
    const ratio = ctx.sampleRate / SAMPLE_RATE;
    source = ctx.createMediaStreamSource(stream);
    processor = ctx.createScriptProcessor(4096, 1, 1); // re-chunked into frames below
    mute = ctx.createGain();
    mute.gain.value = 0; // the processor only runs when connected to the output; keep it silent
    let pending = new Float32Array(0);
    processor.onaudioprocess = (e) => {
      if (closed) return;
      const input = e.inputBuffer.getChannelData(0);
      const samples = ratio === 1 ? new Float32Array(input) : resamplePcm(input, ratio);
      // Re-chunk to exact frames so the pause detector's timing holds at any device rate.
      const joined = new Float32Array(pending.length + samples.length);
      joined.set(pending);
      joined.set(samples, pending.length);
      let at = 0;
      for (; at + FRAME <= joined.length; at += FRAME) {
        const frame = joined.slice(at, at + FRAME);
        onFrame(frame, rms(frame));
      }
      pending = joined.slice(at);
    };
    source.connect(processor);
    processor.connect(mute);
    mute.connect(ctx.destination);
    if (ctx.state === 'suspended') await ctx.resume();
  } catch (err) {
    cleanup();
    throw err;
  }

  return { close: cleanup };
}

export function resamplePcm(input: Float32Array, ratio: number): Float32Array {
  if (input.length === 0 || !Number.isFinite(ratio) || ratio <= 0) return new Float32Array(0);
  if (ratio === 1) return new Float32Array(input);
  if (ratio < 1) {
    // Linear interpolation when upsampling (e.g. 8 kHz Bluetooth HFP headset → 16 kHz)
    const outLen = Math.max(1, Math.round(input.length / ratio));
    const out = new Float32Array(outLen);
    const lastIdx = input.length - 1;
    for (let i = 0; i < outLen; i++) {
      const pos = i * ratio;
      const idx = Math.min(lastIdx, Math.floor(pos));
      const next = Math.min(lastIdx, idx + 1);
      const frac = pos - idx;
      out[i] = input[idx] * (1 - frac) + input[next] * frac;
    }
    return out;
  }
  const out = new Float32Array(Math.floor(input.length / ratio));
  for (let i = 0; i < out.length; i++) {
    const from = Math.floor(i * ratio);
    const to = Math.min(input.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    for (let j = from; j < to; j++) sum += input[j];
    out[i] = sum / Math.max(1, to - from);
  }
  return out;
}

function rms(frame: Float32Array) {
  let sum = 0;
  for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i];
  return Math.sqrt(sum / frame.length);
}

export function toPcm16(frames: Float32Array[]): Int16Array {
  const total = frames.reduce((n, f) => n + f.length, 0);
  const out = new Int16Array(total);
  let at = 0;
  for (const f of frames) {
    for (let i = 0; i < f.length; i++) {
      const s = Math.max(-1, Math.min(1, f[i]));
      out[at++] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
  }
  return out;
}

// 0–1 for a level meter: speech sits around the middle.
export function meterLevel(value: number) {
  return Math.min(1, Math.sqrt(value * 12));
}

export interface ClipCuts {
  pauseFrames: number; // quiet frames that end a sentence
  softMs: number; // past this, the next short dip ends the clip
  hardMs: number; // and past this, it ends regardless
}

const NATURAL_CUTS: ClipCuts = { pauseFrames: 6, softMs: 8000, hardMs: 14000 };
// Following a script: a breath is enough, so the highlight isn't a whole line late. Short clips cost more requests.
export const FOLLOW_CUTS: ClipCuts = { pauseFrames: 3, softMs: 3000, hardMs: 6000 };

// Cuts speech into clips at natural pauses. A clip ends after ~0.8 s of quiet; long stretches without a
// real pause are cut at the next short dip after 8 s, and in any case at 14 s, so text keeps flowing.
export class Segmenter {
  private frames: Float32Array[] = [];
  private preroll: Float32Array[] = [];
  private inSpeech = false;
  private voicedRun = 0;
  private silentRun = 0;
  private voicedInClip = 0;
  private clipStart = 0;
  private noise = 0.004;
  private consecutiveHardCuts = 0;
  private recentLevels: number[] = [];

  constructor(
    private readonly onClip: (pcm: Int16Array, startedAt: number, endedAt: number, spokeUntil: number) => void,
    private readonly onVoice: (speaking: boolean) => void,
    private readonly cuts: ClipCuts = NATURAL_CUTS,
  ) {}

  push(frame: Float32Array, level: number) {
    const now = Date.now();
    if (!this.inSpeech) {
      this.noise = level < this.noise ? this.noise * 0.7 + level * 0.3 : this.noise * 0.995 + level * 0.005;
    } else {
      this.recentLevels.push(level);
      if (this.recentLevels.length > 64) this.recentLevels.shift();
    }
    const voiced = level > Math.max(0.008, this.noise * 3);
    if (voiced) {
      this.voicedRun++;
      this.silentRun = 0;
    } else {
      this.silentRun++;
      this.voicedRun = 0;
    }

    if (!this.inSpeech) {
      this.preroll.push(frame);
      if (this.preroll.length > 3) this.preroll.shift();
      if (this.voicedRun >= 2) {
        this.inSpeech = true;
        this.consecutiveHardCuts = 0;
        this.recentLevels = [];
        this.frames = [...this.preroll];
        this.clipStart = now - this.frames.length * FRAME_MS;
        this.voicedInClip = this.voicedRun;
        this.onVoice(true);
      }
      return;
    }

    this.frames.push(frame);
    if (voiced) this.voicedInClip++;
    const length = this.frames.length * FRAME_MS;
    const paused = this.silentRun >= this.cuts.pauseFrames;
    if (paused || (length > this.cuts.softMs && this.silentRun >= 2) || length > this.cuts.hardMs) {
      if (this.voicedInClip * FRAME_MS >= 400) this.onClip(toPcm16(this.frames), this.clipStart, now, now - this.silentRun * FRAME_MS);
      this.frames = [];
      this.voicedInClip = 0;
      this.clipStart = now;
      if (paused) {
        this.inSpeech = false;
        this.consecutiveHardCuts = 0;
        this.recentLevels = [];
        this.preroll = [];
        this.onVoice(false);
      } else {
        // Prevent noise-floor freeze during sustained elevated ambient noise (HVAC / loopback hum):
        // after consecutive hard cuts without a pause, adapt the noise floor from minimum statistics.
        this.consecutiveHardCuts += 1;
        if (this.consecutiveHardCuts >= 2 && this.recentLevels.length >= 16) {
          const sorted = Float32Array.from(this.recentLevels).sort();
          const p15 = sorted[Math.floor(sorted.length * 0.15)] ?? 0;
          const p85 = sorted[Math.floor(sorted.length * 0.85)] ?? 0;
          if (p15 > this.noise * 1.4) {
            const steadyNoise = p85 / Math.max(1e-6, p15) < 1.8;
            if (steadyNoise) {
              this.noise = Math.min(0.06, Math.max(this.noise, p15 * 1.15));
              if (level <= Math.max(0.008, this.noise * 3)) {
                this.inSpeech = false;
                this.consecutiveHardCuts = 0;
                this.recentLevels = [];
                this.preroll = [];
                this.onVoice(false);
              }
            } else {
              this.noise = Math.min(0.04, this.noise * 0.75 + p15 * 0.25);
            }
          }
        }
      }
    }
  }

  flush() {
    if (!this.inSpeech) {
      this.preroll = [];
      this.voicedRun = 0;
      this.silentRun = 0;
      this.consecutiveHardCuts = 0;
      this.recentLevels = [];
      return;
    }
    const now = Date.now();
    const shouldEmit = this.frames.length > 0 && this.voicedInClip * FRAME_MS >= 400;
    const frames = this.frames;
    const clipStart = this.clipStart;
    const spokeUntil = Math.max(clipStart, now - this.silentRun * FRAME_MS);

    this.frames = [];
    this.preroll = [];
    this.inSpeech = false;
    this.voicedRun = 0;
    this.silentRun = 0;
    this.voicedInClip = 0;
    this.clipStart = 0;
    this.consecutiveHardCuts = 0;
    this.recentLevels = [];

    if (shouldEmit) {
      this.onClip(toPcm16(frames), clipStart, now, spokeUntil);
    }
    this.onVoice(false);
  }
}
