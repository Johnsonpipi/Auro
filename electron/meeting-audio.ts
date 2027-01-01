import { tr } from './i18n';
import { execFile } from 'child_process';
import { randomBytes } from 'crypto';
import { existsSync } from 'fs';
import { copyFile, type FileHandle, mkdir, open, readFile, rename, rm, stat } from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';

export { SUPPORTED_IMPORT_AUDIO_EXTS, MAX_IMPORT_AUDIO_BYTES } from './file-formats';

const execFileAsync = promisify(execFile);

export const MEETING_SAMPLE_RATE = 16000;
export const AFCONVERT_TIMEOUT_MS = 120_000;
const AFCONVERT_BIN = '/usr/bin/afconvert';
const STREAM_CHUNK_SAMPLES = 512 * 1024; // 1 MB per PCM16 chunk (~32s at 16 kHz)
const MAX_TRACK_ALIGN_PAD_MS = 4 * 60 * 60 * 1000; // cap track-offset padding at 4 hours

export function missingFfmpegError(): string {
  return tr('当前系统未检测到 FFmpeg 音频转码工具，暂无法解码非 WAV 格式音频。请安装 FFmpeg 并将其加入系统 PATH（或设置 FFMPEG_PATH 环境变量），或先将音频转换为 .wav 格式后重试。');
}

export type AudioTranscoder =
  | { kind: 'afconvert'; bin: string }
  | { kind: 'ffmpeg'; bin: string }
  | null;

export interface ResolveTranscoderOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  resourcesPath?: string;
  fileExists?: (filePath: string) => boolean;
  afconvertPath?: string;
}

export interface AfconvertOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Optional transcoder override for testing cross-platform code paths. */
  transcoder?: AudioTranscoder;
}

/**
 * Resolve the platform audio transcoder:
 * - macOS: prefer `/usr/bin/afconvert` (native zero-dependency tool), falling back to `ffmpeg` if missing.
 * - Windows / Linux: search `FFMPEG_PATH`, bundled `resources/bin/ffmpeg(.exe)`, then system `PATH`.
 * Returns `null` when no external transcoder is installed (callers can fall back to pure-JS WAV handling).
 */
export function resolveAudioTranscoder(options?: ResolveTranscoderOptions): AudioTranscoder {
  const platform = options?.platform ?? process.platform;
  const env = options?.env ?? process.env;
  const fileExists = options?.fileExists ?? existsSync;
  const afconvertPath = options?.afconvertPath ?? AFCONVERT_BIN;
  const pathMod = platform === 'win32' ? path.win32 : path.posix;

  if (platform === 'darwin' && fileExists(afconvertPath)) {
    return { kind: 'afconvert', bin: afconvertPath };
  }

  // 1. Explicit env override: FFMPEG_PATH
  const envFfmpeg = (env.FFMPEG_PATH ?? '').trim().replace(/^"(.*)"$/, '$1');
  if (envFfmpeg && fileExists(envFfmpeg)) {
    return { kind: 'ffmpeg', bin: envFfmpeg };
  }

  // 2. Bundled Electron extraResources binary (resources/bin/ffmpeg.exe or resources/bin/ffmpeg)
  const exeNames = platform === 'win32' ? ['ffmpeg.exe', 'ffmpeg'] : ['ffmpeg'];
  const procResourcesPath =
    typeof (process as { resourcesPath?: unknown }).resourcesPath === 'string'
      ? (process as { resourcesPath: string }).resourcesPath
      : undefined;
  const resourcesPath = options?.resourcesPath !== undefined ? options.resourcesPath : procResourcesPath;

  const bundledDirs: string[] = [];
  if (resourcesPath && resourcesPath.trim()) {
    bundledDirs.push(pathMod.join(resourcesPath, 'bin'));
    bundledDirs.push(resourcesPath);
  } else if (options?.resourcesPath === undefined) {
    bundledDirs.push(pathMod.join(process.cwd(), 'resources', 'bin'));
  }

  for (const dir of bundledDirs) {
    for (const exe of exeNames) {
      const candidate = pathMod.join(dir, exe);
      if (fileExists(candidate)) {
        return { kind: 'ffmpeg', bin: candidate };
      }
    }
  }

  // 3. System PATH lookup
  const rawPath = env.PATH ?? env.Path ?? '';
  if (rawPath) {
    const sep = platform === 'win32' ? ';' : ':';
    const dirs = rawPath
      .split(sep)
      .map((entry) => entry.trim().replace(/^"(.*)"$/, '$1'))
      .filter(Boolean);
    for (const dir of dirs) {
      for (const exe of exeNames) {
        const candidate = pathMod.join(dir, exe);
        if (fileExists(candidate)) {
          return { kind: 'ffmpeg', bin: candidate };
        }
      }
    }
  }

  return null;
}

function makeAbortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason;
  return Object.assign(new Error('Aborted'), { name: 'AbortError' });
}

export interface AudioSlice {
  index: number;
  startMs: number;
  endMs: number;
  pcm: Buffer;
}

export interface AudioSliceRange {
  index: number;
  startMs: number;
  endMs: number;
  startSample: number;
  endSample: number;
}

export interface PcmSourceSpec {
  filePath: string;
  dataOffset: number;
  dataByteLength: number;
  sampleRate: number;
  /** Number of interleaved PCM16 channels (1 = mono, 2 = stereo L=mic / R=remote). Defaults to 1. */
  channels?: 1 | 2;
}

export interface WavFileInfo extends PcmSourceSpec {
  wavPath: string;
  totalSamples: number;
  durationMs: number;
}

export interface SliceOptions {
  minSliceSec?: number; // earliest point to look for a silence valley (default 20s)
  targetSliceSec?: number; // preferred valley window center (default 32s)
  maxSliceSec?: number; // forced cut ceiling (default 45s)
  frameMs?: number; // RMS analysis frame duration (default 128ms)
  minSilenceRms?: number; // absolute floor below which frames are considered quiet (default 0.008)
  minSpeechFrames?: number; // skip segments with fewer voiced frames than this (default 3)
}

function softClipMixSample(a: number, b: number): number {
  const va = a / 32768;
  const vb = b / 32768;
  const sum = va + vb;
  // Soft knee when sum exceeds +/- 0.85 to avoid harsh digital clipping
  let mixed = sum;
  const abs = Math.abs(sum);
  if (abs > 0.85) {
    mixed = Math.sign(sum) * (0.85 + 0.15 * Math.tanh((abs - 0.85) / 0.3));
  }
  const clamped = Math.max(-1, Math.min(1, mixed));
  return clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
}

/**
 * Mix two 16-bit signed mono PCM tracks with gentle soft-clipping so neither voice distorts.
 */
export function mixPcm16Tracks(a: Int16Array, b: Int16Array): Int16Array {
  const len = Math.max(a.length, b.length);
  const out = new Int16Array(len);
  for (let i = 0; i < len; i++) {
    out[i] = softClipMixSample(i < a.length ? a[i] : 0, i < b.length ? b[i] : 0);
  }
  return out;
}

/**
 * Parse a RIFF WAVE buffer to locate the exact `data` subchunk (macOS `afconvert`
 * commonly writes a `FLLR` padding chunk before `data`, so assuming 44 bytes fails).
 */
export function parseWavPcmData(wav: Buffer): { data: Buffer; sampleRate: number } {
  if (wav.length < 44 || wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error(tr('无效的 WAV 音频头'));
  }
  let offset = 12;
  let sampleRate = MEETING_SAMPLE_RATE;
  while (offset + 8 <= wav.length) {
    const chunkId = wav.toString('ascii', offset, offset + 4);
    const chunkSize = wav.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;
    const bodyEnd = Math.min(wav.length, bodyStart + chunkSize);
    if (chunkId === 'fmt ' && chunkSize >= 16 && bodyStart + 16 <= wav.length) {
      const parsedRate = wav.readUInt32LE(bodyStart + 4);
      if (parsedRate > 0) {
        sampleRate = parsedRate;
      }
    } else if (chunkId === 'data') {
      return { data: wav.subarray(bodyStart, bodyEnd), sampleRate };
    }
    // Chunks are 2-byte aligned in RIFF
    offset = bodyStart + chunkSize + (chunkSize % 2);
  }
  throw new Error(tr('WAV 文件中未找到音频数据块'));
}

function frameRms(pcm: Int16Array, startSample: number, endSample: number): number {
  const count = endSample - startSample;
  if (count <= 0) return 0;
  let sum = 0;
  for (let i = startSample; i < endSample; i++) {
    const v = pcm[i] / 32768;
    sum += v * v;
  }
  return Math.sqrt(sum / count);
}

/**
 * Streaming RIFF WAVE header inspector: locates the `data` subchunk offset and `fmt ` sampleRate
 * without reading the uncompressed PCM body into RAM (safe for >2 GiB WAV files).
 */
export async function inspectWavFile(wavPath: string): Promise<WavFileInfo> {
  const resolved = path.resolve(wavPath);
  const st = await stat(resolved);
  if (st.size < 44) {
    throw new Error(tr('无效的 WAV 音频头'));
  }
  const fh = await open(resolved, 'r');
  try {
    const riffHdr = Buffer.alloc(12);
    const { bytesRead: riffRead } = await fh.read(riffHdr, 0, 12, 0);
    if (riffRead < 12 || riffHdr.toString('ascii', 0, 4) !== 'RIFF' || riffHdr.toString('ascii', 8, 12) !== 'WAVE') {
      throw new Error(tr('无效的 WAV 音频头'));
    }
    let offset = 12;
    let sampleRate = MEETING_SAMPLE_RATE;
    let channels: 1 | 2 = 1;
    const chunkHdr = Buffer.alloc(8);
    const fmtBuf = Buffer.alloc(16);
    while (offset + 8 <= st.size) {
      const { bytesRead } = await fh.read(chunkHdr, 0, 8, offset);
      if (bytesRead < 8) break;
      const chunkId = chunkHdr.toString('ascii', 0, 4);
      const chunkSize = chunkHdr.readUInt32LE(4);
      const bodyStart = offset + 8;
      if (chunkId === 'fmt ' && chunkSize >= 16 && bodyStart + 16 <= st.size) {
        const { bytesRead: fmtRead } = await fh.read(fmtBuf, 0, 16, bodyStart);
        if (fmtRead >= 16) {
          const parsedChannels = fmtBuf.readUInt16LE(2);
          if (parsedChannels === 2) channels = 2;
          const parsedRate = fmtBuf.readUInt32LE(4);
          if (parsedRate > 0) sampleRate = parsedRate;
        }
      } else if (chunkId === 'data') {
        const available = Math.max(0, st.size - bodyStart);
        const frameBytes = channels * 2;
        // Handle both standard 32-bit RIFF sizes and >4GiB/0xFFFFFFFF streaming lengths cleanly.
        const rawBytes = chunkSize === 0xffffffff || chunkSize === 0 ? available : Math.min(available, chunkSize);
        const dataByteLength = rawBytes - (rawBytes % frameBytes);
        const totalSamples = dataByteLength / frameBytes;
        return {
          wavPath: resolved,
          filePath: resolved,
          dataOffset: bodyStart,
          dataByteLength,
          sampleRate,
          channels,
          totalSamples,
          durationMs: Math.round((totalSamples / sampleRate) * 1000),
        };
      }
      offset = bodyStart + chunkSize + (chunkSize % 2);
    }
    throw new Error(tr('WAV 文件中未找到音频数据块'));
  } finally {
    await fh.close();
  }
}

export function computeSilenceValleyRanges(
  rms: Float32Array,
  totalSamples: number,
  sampleRate = MEETING_SAMPLE_RATE,
  opts: SliceOptions = {},
): AudioSliceRange[] {
  if (totalSamples <= 0 || rms.length === 0) return [];

  const minSliceSec = opts.minSliceSec ?? 20;
  const targetSliceSec = opts.targetSliceSec ?? 32;
  const maxSliceSec = opts.maxSliceSec ?? 45;
  const frameMs = opts.frameMs ?? 128;
  const minSilenceRms = opts.minSilenceRms ?? 0.008;
  const minSpeechFrames = opts.minSpeechFrames ?? 3;

  const samplesPerFrame = Math.max(1, Math.round((sampleRate * frameMs) / 1000));
  const totalFrames = rms.length;

  // Adaptive speech threshold from 15th-percentile noise floor using native Float32Array numeric sort.
  const sorted = new Float32Array(rms).sort();
  const noiseFloor = sorted[Math.floor(sorted.length * 0.15)] ?? 0;
  const speechThreshold = Math.min(0.035, Math.max(minSilenceRms, noiseFloor * 2.4));

  const minFrames = Math.max(1, Math.round((minSliceSec * 1000) / frameMs));
  const targetFrames = Math.max(minFrames, Math.round((targetSliceSec * 1000) / frameMs));
  const maxFrames = Math.max(targetFrames, Math.round((maxSliceSec * 1000) / frameMs));
  const leadPadFrames = Math.max(1, Math.round(300 / frameMs)); // ~300ms context before speech starts
  const longSilenceSkipFrames = Math.max(4, Math.round(2500 / frameMs)); // skip >2.5s pure silence gaps

  const ranges: AudioSliceRange[] = [];
  let cursor = 0;

  while (cursor < totalFrames) {
    // Advance past pure silence before starting a new slice
    let speechStart = cursor;
    while (speechStart < totalFrames && rms[speechStart] < speechThreshold) {
      speechStart += 1;
    }
    if (speechStart >= totalFrames) break;

    const sliceStartFrame = Math.max(cursor, speechStart - leadPadFrames);
    const remaining = totalFrames - sliceStartFrame;

    let sliceEndFrame: number;
    if (remaining <= maxFrames) {
      // Trim long trailing silence at EOF
      let lastSpeech = totalFrames - 1;
      while (lastSpeech > sliceStartFrame && rms[lastSpeech] < speechThreshold) {
        lastSpeech -= 1;
      }
      sliceEndFrame = Math.min(totalFrames, lastSpeech + leadPadFrames + 1);
    } else {
      const searchStart = sliceStartFrame + minFrames;
      const searchEnd = Math.min(totalFrames, sliceStartFrame + maxFrames);
      // Score each candidate cut point by local energy (3-frame smoothed) + gentle preference near targetSliceSec
      let bestFrame = Math.min(searchEnd, sliceStartFrame + targetFrames);
      let bestScore = Number.POSITIVE_INFINITY;
      for (let f = searchStart; f < searchEnd; f++) {
        const localEnergy =
          ((f > 0 ? rms[f - 1] : rms[f]) + rms[f] * 1.5 + (f + 1 < totalFrames ? rms[f + 1] : rms[f])) / 3.5;
        const distPenalty = Math.abs(f - (sliceStartFrame + targetFrames)) / Math.max(1, maxFrames - minFrames);
        // Strongly prefer true quiet valleys; bias gently toward target length when energies tie
        const quietBonus = localEnergy < speechThreshold ? 0 : 0.05;
        const score = localEnergy + quietBonus + distPenalty * 0.004;
        if (score < bestScore) {
          bestScore = score;
          bestFrame = f;
        }
      }
      sliceEndFrame = Math.max(sliceStartFrame + 1, bestFrame);
    }

    // Count voiced frames in this slice to drop pure noise blips
    let voicedCount = 0;
    for (let f = sliceStartFrame; f < sliceEndFrame; f++) {
      if (rms[f] >= speechThreshold) voicedCount += 1;
    }

    if (voicedCount >= minSpeechFrames) {
      const startSample = sliceStartFrame * samplesPerFrame;
      const endSample = Math.min(totalSamples, sliceEndFrame * samplesPerFrame);
      if (endSample > startSample) {
        ranges.push({
          index: ranges.length,
          startMs: Math.round((startSample / sampleRate) * 1000),
          endMs: Math.round((endSample / sampleRate) * 1000),
          startSample,
          endSample,
        });
      }
    }

    // Advance cursor; if followed by a long silence gap, jump forward cleanly
    cursor = sliceEndFrame;
    let quietRun = 0;
    while (cursor + quietRun < totalFrames && rms[cursor + quietRun] < speechThreshold) {
      quietRun += 1;
    }
    if (quietRun >= longSilenceSkipFrames) {
      cursor += quietRun;
    }
  }

  return ranges;
}

/**
 * Split a 16-bit mono PCM buffer into 20~45s transcription chunks cut cleanly at silence valleys,
 * automatically skipping long stretches of pure silence while preserving exact millisecond offsets.
 */
export function slicePcmAtSilenceValleys(
  pcm: Int16Array,
  sampleRate = MEETING_SAMPLE_RATE,
  opts: SliceOptions = {},
): AudioSlice[] {
  if (pcm.length === 0) return [];
  const frameMs = opts.frameMs ?? 128;
  const samplesPerFrame = Math.max(1, Math.round((sampleRate * frameMs) / 1000));
  const totalFrames = Math.ceil(pcm.length / samplesPerFrame);
  const rms = new Float32Array(totalFrames);
  for (let f = 0; f < totalFrames; f++) {
    const s = f * samplesPerFrame;
    const e = Math.min(pcm.length, s + samplesPerFrame);
    rms[f] = frameRms(pcm, s, e);
  }
  const ranges = computeSilenceValleyRanges(rms, pcm.length, sampleRate, opts);
  return ranges.map((r) => {
    const byteOffset = pcm.byteOffset + r.startSample * 2;
    const byteLength = (r.endSample - r.startSample) * 2;
    const pcmBuf = Buffer.from(pcm.buffer, byteOffset, byteLength);
    return {
      index: r.index,
      startMs: r.startMs,
      endMs: r.endMs,
      pcm: Buffer.from(pcmBuf), // detached copy safe for async workers
    };
  });
}

/**
 * Streaming silence-valley scanner over a PCM/WAV file on disk: reads fixed ~1 MB chunks via
 * `FileHandle.read` so peak RAM stays O(frames) (~30 KB/hour) regardless of recording length.
 */
export async function scanPcmFileSliceRanges(
  source: PcmSourceSpec,
  opts: SliceOptions = {},
  signal?: AbortSignal,
): Promise<AudioSliceRange[]> {
  if (signal?.aborted) throw makeAbortError(signal);
  const evenBytes = source.dataByteLength - (source.dataByteLength % 2);
  const totalSamples = Math.floor(evenBytes / 2);
  if (totalSamples <= 0) return [];
  const sampleRate = source.sampleRate > 0 ? source.sampleRate : MEETING_SAMPLE_RATE;
  const frameMs = opts.frameMs ?? 128;
  const samplesPerFrame = Math.max(1, Math.round((sampleRate * frameMs) / 1000));
  const totalFrames = Math.ceil(totalSamples / samplesPerFrame);
  const rms = new Float32Array(totalFrames);

  // Align read chunk to an exact multiple of frame bytes (~1 MB per read)
  const framesPerChunk = Math.max(1, Math.floor(STREAM_CHUNK_SAMPLES / samplesPerFrame));
  const chunkBytes = framesPerChunk * samplesPerFrame * 2;
  const rawBuf = Buffer.allocUnsafe(chunkBytes);

  const fh = await open(source.filePath, 'r');
  try {
    let frameIdx = 0;
    let remainingBytes = evenBytes;
    let filePos = source.dataOffset;
    while (remainingBytes > 0 && frameIdx < totalFrames) {
      if (signal?.aborted) throw makeAbortError(signal);
      const want = Math.min(chunkBytes, remainingBytes);
      let got = 0;
      while (got < want) {
        const { bytesRead } = await fh.read(rawBuf, got, want - got, filePos + got);
        if (bytesRead <= 0) break;
        got += bytesRead;
      }
      if (got < 2) break;
      const gotEven = got - (got % 2);
      const chunkSamples = gotEven / 2;
      const samples = new Int16Array(rawBuf.buffer, rawBuf.byteOffset, chunkSamples);
      for (let s = 0; s < chunkSamples && frameIdx < totalFrames; s += samplesPerFrame) {
        const e = Math.min(chunkSamples, s + samplesPerFrame);
        rms[frameIdx++] = frameRms(samples, s, e);
      }
      filePos += gotEven;
      remainingBytes -= gotEven;
    }
  } finally {
    await fh.close();
  }

  return computeSilenceValleyRanges(rms, totalSamples, sampleRate, opts);
}

/**
 * Lazily read a single PCM16 slice range from disk (only ~1 MB per 32s slice).
 */
export async function readPcmSliceRange(
  source: PcmSourceSpec,
  startSample: number,
  endSample: number,
  existingFh?: FileHandle,
): Promise<Buffer> {
  const maxSamples = Math.floor((source.dataByteLength - (source.dataByteLength % 2)) / 2);
  const clampedStart = Math.max(0, Math.min(maxSamples, Math.floor(startSample)));
  const clampedEnd = Math.max(clampedStart, Math.min(maxSamples, Math.ceil(endSample)));
  const byteLength = (clampedEnd - clampedStart) * 2;
  if (byteLength <= 0) return Buffer.alloc(0);

  const out = Buffer.allocUnsafe(byteLength);
  const fh = existingFh ?? (await open(source.filePath, 'r'));
  try {
    let offset = 0;
    const basePos = source.dataOffset + clampedStart * 2;
    while (offset < byteLength) {
      const { bytesRead } = await fh.read(out, offset, byteLength - offset, basePos + offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    return offset === byteLength ? out : out.subarray(0, offset - (offset % 2));
  } finally {
    if (!existingFh) await fh.close();
  }
}

async function writeFullBuffer(fh: FileHandle, buf: Buffer): Promise<void> {
  let offset = 0;
  while (offset < buf.length) {
    const { bytesWritten } = await fh.write(buf, offset, buf.length - offset);
    if (bytesWritten <= 0) throw new Error(tr('写入临时音频文件失败'));
    offset += bytesWritten;
  }
}

async function readTrackSamplesInto(
  fh: FileHandle | null,
  trackTotalSamples: number,
  padSamples: number,
  globalSamplePos: number,
  count: number,
  byteScratch: Buffer,
  dest: Int16Array,
): Promise<void> {
  dest.fill(0, 0, count);
  if (!fh || trackTotalSamples <= 0) return;
  const trackEndGlobal = padSamples + trackTotalSamples;
  const overlapStart = Math.max(globalSamplePos, padSamples);
  const overlapEnd = Math.min(globalSamplePos + count, trackEndGlobal);
  if (overlapEnd <= overlapStart) return;

  const fileSampleOffset = overlapStart - padSamples;
  const sampleCount = overlapEnd - overlapStart;
  const byteLen = sampleCount * 2;
  let got = 0;
  while (got < byteLen) {
    const { bytesRead } = await fh.read(byteScratch, got, byteLen - got, fileSampleOffset * 2 + got);
    if (bytesRead <= 0) break;
    got += bytesRead;
  }
  const gotSamples = Math.floor(got / 2);
  if (gotSamples <= 0) return;
  const srcView = new Int16Array(byteScratch.buffer, byteScratch.byteOffset, gotSamples);
  dest.set(srcView, overlapStart - globalSamplePos);
}

async function safeFileSampleCount(filePath?: string): Promise<number> {
  if (!filePath) return 0;
  try {
    const st = await stat(filePath);
    if (!st.isFile() || st.size < 2) return 0;
    return Math.floor(st.size / 2);
  } catch {
    return 0;
  }
}

/**
 * Streaming dual/single-track raw PCM16 mixer directly into a RIFF WAVE file on disk.
 * Never loads whole tracks into RAM (~4 MB fixed buffers regardless of meeting length).
 */
export async function mixRawPcmFilesToWav(opts: {
  micPath?: string;
  remotePath?: string;
  mixPath?: string;
  micStartMs?: number;
  remoteStartMs?: number;
  outWavPath: string;
  sampleRate?: number;
  /** When true and both mic & remote tracks exist, preserve dual-channel stereo (L=mic, R=remote). */
  stereo?: boolean;
  signal?: AbortSignal;
}): Promise<WavFileInfo | null> {
  if (opts.signal?.aborted) throw makeAbortError(opts.signal);
  const sampleRate = opts.sampleRate && opts.sampleRate > 0 ? opts.sampleRate : MEETING_SAMPLE_RATE;
  const micSamples = await safeFileSampleCount(opts.micPath);
  const remoteSamples = await safeFileSampleCount(opts.remotePath);
  const mixSamples = micSamples === 0 && remoteSamples === 0 ? await safeFileSampleCount(opts.mixPath) : 0;

  let trackAPath: string | undefined;
  let trackASamples = 0;
  let trackAPad = 0;
  let trackBPath: string | undefined;
  let trackBSamples = 0;
  let trackBPad = 0;

  if (micSamples > 0 && remoteSamples > 0) {
    trackAPath = opts.micPath;
    trackASamples = micSamples;
    trackBPath = opts.remotePath;
    trackBSamples = remoteSamples;
    const hasMicStart =
      typeof opts.micStartMs === 'number' && Number.isFinite(opts.micStartMs) && opts.micStartMs >= 0;
    const hasRemStart =
      typeof opts.remoteStartMs === 'number' && Number.isFinite(opts.remoteStartMs) && opts.remoteStartMs >= 0;
    if (hasMicStart && hasRemStart && Math.abs(opts.micStartMs! - opts.remoteStartMs!) > 150) {
      const deltaMs = Math.min(MAX_TRACK_ALIGN_PAD_MS, Math.abs(opts.micStartMs! - opts.remoteStartMs!));
      const padSamples = Math.round((deltaMs / 1000) * sampleRate);
      if (opts.micStartMs! > opts.remoteStartMs!) trackAPad = padSamples;
      else trackBPad = padSamples;
    }
  } else if (micSamples > 0) {
    trackAPath = opts.micPath;
    trackASamples = micSamples;
  } else if (remoteSamples > 0) {
    trackAPath = opts.remotePath;
    trackASamples = remoteSamples;
  } else if (mixSamples > 0) {
    trackAPath = opts.mixPath;
    trackASamples = mixSamples;
  } else {
    return null;
  }

  const totalSamples = Math.max(trackAPad + trackASamples, trackBPad + trackBSamples);
  if (totalSamples <= 0) return null;

  const resolvedOut = path.resolve(opts.outWavPath);
  await mkdir(path.dirname(resolvedOut), { recursive: true });

  let fhA: FileHandle | null = null;
  let fhB: FileHandle | null = null;
  let outFh: FileHandle | null = null;
  let outOpened = false;
  const closeHandles = async () => {
    const a = fhA;
    const b = fhB;
    const o = outFh;
    fhA = null;
    fhB = null;
    outFh = null;
    await Promise.all([
      a?.close().catch(() => {}),
      b?.close().catch(() => {}),
      o?.close().catch(() => {}),
    ]);
  };
  try {
    fhA = trackAPath ? await open(trackAPath, 'r') : null;
    fhB = trackBPath ? await open(trackBPath, 'r') : null;
    outFh = await open(resolvedOut, 'w');
    outOpened = true;
    const channels: 1 | 2 = opts.stereo && fhA && fhB ? 2 : 1;
    const dataByteLength = totalSamples * channels * 2;
    await writeFullBuffer(outFh, buildWavHeader(dataByteLength, sampleRate, channels));

    const chunkSamples = Math.min(STREAM_CHUNK_SAMPLES, totalSamples);
    const scratchA = Buffer.allocUnsafe(chunkSamples * 2);
    const bufA = new Int16Array(chunkSamples);
    const scratchB = fhB ? Buffer.allocUnsafe(chunkSamples * 2) : null;
    const bufB = fhB ? new Int16Array(chunkSamples) : null;
    const outSamples = channels === 2 ? new Int16Array(chunkSamples * 2) : fhB ? new Int16Array(chunkSamples) : bufA;

    for (let pos = 0; pos < totalSamples; pos += chunkSamples) {
      if (opts.signal?.aborted) throw makeAbortError(opts.signal);
      const count = Math.min(chunkSamples, totalSamples - pos);
      await readTrackSamplesInto(fhA, trackASamples, trackAPad, pos, count, scratchA, bufA);
      if (fhB && scratchB && bufB) {
        await readTrackSamplesInto(fhB, trackBSamples, trackBPad, pos, count, scratchB, bufB);
        if (channels === 2) {
          for (let i = 0; i < count; i++) {
            outSamples[i * 2] = bufA[i];
            outSamples[i * 2 + 1] = bufB[i];
          }
        } else {
          for (let i = 0; i < count; i++) {
            outSamples[i] = softClipMixSample(bufA[i], bufB[i]);
          }
        }
      }
      const outView = Buffer.from(outSamples.buffer, outSamples.byteOffset, count * channels * 2);
      await writeFullBuffer(outFh, outView);
    }

    return {
      wavPath: resolvedOut,
      filePath: resolvedOut,
      dataOffset: 44,
      dataByteLength,
      sampleRate,
      channels,
      totalSamples,
      durationMs: Math.round((totalSamples / sampleRate) * 1000),
    };
  } catch (err) {
    await closeHandles();
    if (outOpened) {
      await rm(resolvedOut, { force: true }).catch(() => {});
    }
    throw err;
  } finally {
    await closeHandles();
  }
}

export async function runAfconvert(args: string[], opts?: AfconvertOptions): Promise<void> {
  if (opts?.signal?.aborted) {
    throw makeAbortError(opts.signal);
  }
  if (!existsSync(AFCONVERT_BIN)) {
    throw new Error(tr('系统缺少 /usr/bin/afconvert 音频转码工具（仅支持 macOS）'));
  }
  await execFileAsync(AFCONVERT_BIN, args, {
    maxBuffer: 4 * 1024 * 1024,
    timeout: opts?.timeoutMs ?? AFCONVERT_TIMEOUT_MS,
    signal: opts?.signal,
  });
}

export async function runFfmpeg(bin: string, args: string[], opts?: AfconvertOptions): Promise<void> {
  if (opts?.signal?.aborted) {
    throw makeAbortError(opts.signal);
  }
  await execFileAsync(bin, args, {
    maxBuffer: 4 * 1024 * 1024,
    timeout: opts?.timeoutMs ?? AFCONVERT_TIMEOUT_MS,
    signal: opts?.signal,
    windowsHide: true,
  });
}

export interface ParsedWavHeader {
  audioFormat: number; // 1 = PCM, 3 = IEEE float
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
  dataOffset: number;
  dataByteLength: number;
}

export interface ParsedWavBuffer {
  audioFormat: number;
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
  data: Buffer;
}

function resolveWavSubFormat(fmtBuf: Buffer, chunkSize: number): number {
  const audioFormat = fmtBuf.readUInt16LE(0);
  // WAVE_FORMAT_EXTENSIBLE (0xFFFE): subformat tag lives in first 2 bytes of SubFormat GUID at offset 24
  if (audioFormat === 0xfffe && chunkSize >= 40 && fmtBuf.length >= 26) {
    return fmtBuf.readUInt16LE(24);
  }
  return audioFormat;
}

function validateSupportedWavFormat(audioFormat: number, channels: number, sampleRate: number, bitsPerSample: number): void {
  if (channels <= 0 || channels > 32) {
    throw new Error(tr('不支持的 WAV 声道数：{0}', channels));
  }
  if (sampleRate <= 0 || sampleRate > 384_000) {
    throw new Error(tr('不支持的 WAV 采样率：{0}', sampleRate));
  }
  const supportedPcm = audioFormat === 1 && (bitsPerSample === 8 || bitsPerSample === 16 || bitsPerSample === 24 || bitsPerSample === 32);
  const supportedFloat = audioFormat === 3 && bitsPerSample === 32;
  if (!supportedPcm && !supportedFloat) {
    throw new Error(tr('暂不支持该 WAV 编码格式（format={0}, bits={1}），请使用标准 16-bit PCM WAV 或安装 FFmpeg', audioFormat, bitsPerSample));
  }
}

/**
 * Parse a complete RIFF WAVE buffer including format metadata (`channels`, `sampleRate`,
 * `bitsPerSample`, `audioFormat`) and locate its `data` payload while skipping auxiliary chunks.
 */
export function parseWavBuffer(wav: Buffer): ParsedWavBuffer {
  if (wav.length < 44 || wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error(tr('无效的 WAV 音频头'));
  }
  let offset = 12;
  let fmtFound = false;
  let audioFormat = 1;
  let channels = 1;
  let sampleRate = MEETING_SAMPLE_RATE;
  let bitsPerSample = 16;

  while (offset + 8 <= wav.length) {
    const chunkId = wav.toString('ascii', offset, offset + 4);
    const chunkSize = wav.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;
    const bodyEnd = Math.min(wav.length, bodyStart + chunkSize);

    if (chunkId === 'fmt ' && chunkSize >= 16 && bodyStart + 16 <= wav.length) {
      const fmtSlice = wav.subarray(bodyStart, Math.min(bodyEnd, bodyStart + 40));
      audioFormat = resolveWavSubFormat(fmtSlice, chunkSize);
      channels = fmtSlice.readUInt16LE(2);
      sampleRate = fmtSlice.readUInt32LE(4);
      bitsPerSample = fmtSlice.readUInt16LE(14);
      fmtFound = true;
    } else if (chunkId === 'data') {
      if (!fmtFound) {
        throw new Error(tr('WAV 文件缺少 fmt 格式描述块'));
      }
      validateSupportedWavFormat(audioFormat, channels, sampleRate, bitsPerSample);
      const available = Math.max(0, wav.length - bodyStart);
      const rawBytes = chunkSize === 0xffffffff || chunkSize === 0 ? available : Math.min(available, chunkSize);
      const bytesPerFrame = channels * (bitsPerSample / 8);
      const alignedBytes = rawBytes - (rawBytes % bytesPerFrame);
      return {
        audioFormat,
        channels,
        sampleRate,
        bitsPerSample,
        data: wav.subarray(bodyStart, bodyStart + alignedBytes),
      };
    }

    offset = bodyStart + chunkSize + (chunkSize % 2);
  }
  throw new Error(tr('WAV 文件中未找到音频数据块'));
}

async function inspectWavHeaderFull(wavPath: string): Promise<ParsedWavHeader> {
  const resolved = path.resolve(wavPath);
  const st = await stat(resolved);
  if (st.size < 44) {
    throw new Error(tr('无效的 WAV 音频头'));
  }
  const fh = await open(resolved, 'r');
  try {
    const riffHdr = Buffer.alloc(12);
    const { bytesRead: riffRead } = await fh.read(riffHdr, 0, 12, 0);
    if (riffRead < 12 || riffHdr.toString('ascii', 0, 4) !== 'RIFF' || riffHdr.toString('ascii', 8, 12) !== 'WAVE') {
      throw new Error(tr('无效的 WAV 音频头'));
    }
    let offset = 12;
    let fmtFound = false;
    let audioFormat = 1;
    let channels = 1;
    let sampleRate = MEETING_SAMPLE_RATE;
    let bitsPerSample = 16;
    const chunkHdr = Buffer.alloc(8);
    const fmtBuf = Buffer.alloc(40);

    while (offset + 8 <= st.size) {
      const { bytesRead } = await fh.read(chunkHdr, 0, 8, offset);
      if (bytesRead < 8) break;
      const chunkId = chunkHdr.toString('ascii', 0, 4);
      const chunkSize = chunkHdr.readUInt32LE(4);
      const bodyStart = offset + 8;

      if (chunkId === 'fmt ' && chunkSize >= 16 && bodyStart + 16 <= st.size) {
        const readLen = Math.min(40, chunkSize, st.size - bodyStart);
        const { bytesRead: fmtRead } = await fh.read(fmtBuf, 0, readLen, bodyStart);
        if (fmtRead >= 16) {
          audioFormat = resolveWavSubFormat(fmtBuf.subarray(0, fmtRead), chunkSize);
          channels = fmtBuf.readUInt16LE(2);
          sampleRate = fmtBuf.readUInt32LE(4);
          bitsPerSample = fmtBuf.readUInt16LE(14);
          fmtFound = true;
        }
      } else if (chunkId === 'data') {
        if (!fmtFound) {
          throw new Error(tr('WAV 文件缺少 fmt 格式描述块'));
        }
        validateSupportedWavFormat(audioFormat, channels, sampleRate, bitsPerSample);
        const available = Math.max(0, st.size - bodyStart);
        const rawBytes = chunkSize === 0xffffffff || chunkSize === 0 ? available : Math.min(available, chunkSize);
        const bytesPerFrame = channels * (bitsPerSample / 8);
        const dataByteLength = rawBytes - (rawBytes % bytesPerFrame);
        return {
          audioFormat,
          channels,
          sampleRate,
          bitsPerSample,
          dataOffset: bodyStart,
          dataByteLength,
        };
      }
      offset = bodyStart + chunkSize + (chunkSize % 2);
    }
    throw new Error(tr('WAV 文件中未找到音频数据块'));
  } finally {
    await fh.close();
  }
}

function clampInt16(value: number): number {
  const rounded = Math.round(value);
  if (rounded < -32768) return -32768;
  if (rounded > 32767) return 32767;
  return rounded;
}

function decodeRawWavBytesToInt16(
  raw: Buffer,
  audioFormat: number,
  bitsPerSample: number,
): Int16Array {
  if (audioFormat === 1 && bitsPerSample === 16) {
    const evenBytes = raw.byteLength - (raw.byteLength % 2);
    if (evenBytes <= 0) return new Int16Array(0);
    if (raw.byteOffset % 2 === 0) {
      return new Int16Array(raw.buffer, raw.byteOffset, evenBytes / 2);
    }
    const aligned = new Uint8Array(evenBytes);
    aligned.set(raw.subarray(0, evenBytes));
    return new Int16Array(aligned.buffer);
  }
  const bytesPerSample = bitsPerSample / 8;
  const sampleCount = Math.floor(raw.byteLength / bytesPerSample);
  const out = new Int16Array(sampleCount);
  if (audioFormat === 1 && bitsPerSample === 8) {
    for (let i = 0; i < sampleCount; i++) {
      out[i] = (raw[i] - 128) << 8;
    }
  } else if (audioFormat === 1 && bitsPerSample === 24) {
    for (let i = 0; i < sampleCount; i++) {
      const o = i * 3;
      const s24 = raw[o] | (raw[o + 1] << 8) | ((raw[o + 2] << 24) >> 8);
      out[i] = clampInt16(s24 / 256);
    }
  } else if (audioFormat === 1 && bitsPerSample === 32) {
    for (let i = 0; i < sampleCount; i++) {
      out[i] = clampInt16(raw.readInt32LE(i * 4) / 65536);
    }
  } else if (audioFormat === 3 && bitsPerSample === 32) {
    for (let i = 0; i < sampleCount; i++) {
      const f = raw.readFloatLE(i * 4);
      const clamped = Number.isFinite(f) ? Math.max(-1, Math.min(1, f)) : 0;
      out[i] = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
    }
  }
  return out;
}

function readChannelValue(
  interleaved: Int16Array,
  frameIdx: number,
  inputChannels: number,
  targetChannels: 1 | 2,
  outCh: number,
): number {
  const base = frameIdx * inputChannels;
  if (targetChannels === 1) {
    if (inputChannels === 1) return interleaved[base];
    if (inputChannels === 2) return (interleaved[base] + interleaved[base + 1]) * 0.5;
    let sum = 0;
    for (let c = 0; c < inputChannels; c++) sum += interleaved[base + c];
    return sum / inputChannels;
  }
  // targetChannels === 2
  if (inputChannels >= 2) return interleaved[base + outCh];
  return interleaved[base];
}

function resampleWindowInto(
  input: Int16Array,
  windowStartFrame: number,
  inputChannels: number,
  inputRate: number,
  targetRate: number,
  targetChannels: 1 | 2,
  outStartFrame: number,
  outFrameCount: number,
  dest: Int16Array,
): void {
  const windowFrames = Math.floor(input.length / inputChannels);
  if (windowFrames <= 0 || outFrameCount <= 0) return;

  if (inputRate === targetRate) {
    for (let i = 0; i < outFrameCount; i++) {
      const localFrame = Math.min(windowFrames - 1, Math.max(0, outStartFrame + i - windowStartFrame));
      if (targetChannels === 1) {
        dest[i] = clampInt16(readChannelValue(input, localFrame, inputChannels, 1, 0));
      } else {
        dest[i * 2] = clampInt16(readChannelValue(input, localFrame, inputChannels, 2, 0));
        dest[i * 2 + 1] = clampInt16(readChannelValue(input, localFrame, inputChannels, 2, 1));
      }
    }
    return;
  }

  const ratio = inputRate / targetRate;
  if (ratio > 1) {
    // Downsampling with tent (triangle) low-pass filter to avoid aliasing artifacts
    const radius = ratio;
    for (let i = 0; i < outFrameCount; i++) {
      const globalOut = outStartFrame + i;
      const center = (globalOut + 0.5) * ratio - 0.5 - windowStartFrame;
      const first = Math.max(0, Math.ceil(center - radius));
      const last = Math.min(windowFrames - 1, Math.floor(center + radius));
      if (first > last) {
        const nearest = Math.min(windowFrames - 1, Math.max(0, Math.round(center)));
        for (let ch = 0; ch < targetChannels; ch++) {
          dest[i * targetChannels + ch] = clampInt16(readChannelValue(input, nearest, inputChannels, targetChannels, ch));
        }
        continue;
      }
      for (let ch = 0; ch < targetChannels; ch++) {
        let weightedSum = 0;
        let weightTotal = 0;
        for (let k = first; k <= last; k++) {
          const w = 1 - Math.abs(k - center) / radius;
          if (w > 0) {
            weightedSum += readChannelValue(input, k, inputChannels, targetChannels, ch) * w;
            weightTotal += w;
          }
        }
        dest[i * targetChannels + ch] = weightTotal > 0 ? clampInt16(weightedSum / weightTotal) : 0;
      }
    }
    return;
  }

  // Upsampling with linear interpolation
  for (let i = 0; i < outFrameCount; i++) {
    const globalOut = outStartFrame + i;
    const pos = globalOut * ratio - windowStartFrame;
    const idx0 = Math.min(windowFrames - 1, Math.max(0, Math.floor(pos)));
    const idx1 = Math.min(windowFrames - 1, idx0 + 1);
    const frac = Math.max(0, Math.min(1, pos - idx0));
    for (let ch = 0; ch < targetChannels; ch++) {
      const v0 = readChannelValue(input, idx0, inputChannels, targetChannels, ch);
      const v1 = readChannelValue(input, idx1, inputChannels, targetChannels, ch);
      dest[i * targetChannels + ch] = clampInt16(v0 + (v1 - v0) * frac);
    }
  }
}

/**
 * Pure TypeScript PCM16 resampler & channel converter (mono/stereo/multi-channel, any sample rate).
 * Uses a triangle anti-aliasing filter when downsampling and linear interpolation when upsampling.
 */
export function resamplePcm16(
  input: Int16Array,
  inputRate: number,
  inputChannels: number,
  targetRate = MEETING_SAMPLE_RATE,
  targetChannels: 1 | 2 = 1,
): Int16Array {
  const safeInCh = Math.max(1, Math.floor(inputChannels));
  const inFrames = Math.floor(input.length / safeInCh);
  if (inFrames <= 0 || inputRate <= 0 || targetRate <= 0) {
    return new Int16Array(0);
  }
  const outFrames = inputRate === targetRate ? inFrames : Math.max(1, Math.round((inFrames * targetRate) / inputRate));
  const out = new Int16Array(outFrames * targetChannels);
  resampleWindowInto(input, 0, safeInCh, inputRate, targetRate, targetChannels, 0, outFrames, out);
  return out;
}

/**
 * Pure TypeScript WAV buffer decoder: parses RIFF/WAVE (PCM 8/16/24/32-bit & float32, mono/stereo)
 * and resamples cleanly to 16kHz PCM16 without external `afconvert` or `ffmpeg`.
 */
export function decodeWavBufferToPcm16(
  wav: Buffer,
  opts?: { targetSampleRate?: number; preserveStereo?: boolean },
): { pcm: Int16Array; sampleRate: number; channels: 1 | 2; durationMs: number } {
  const parsed = parseWavBuffer(wav);
  const targetRate = opts?.targetSampleRate && opts.targetSampleRate > 0 ? opts.targetSampleRate : MEETING_SAMPLE_RATE;
  const targetChannels: 1 | 2 = opts?.preserveStereo && parsed.channels >= 2 ? 2 : 1;
  const interleaved = decodeRawWavBytesToInt16(parsed.data, parsed.audioFormat, parsed.bitsPerSample);
  const resampled = resamplePcm16(interleaved, parsed.sampleRate, parsed.channels, targetRate, targetChannels);
  const outFrames = Math.floor(resampled.length / targetChannels);
  return {
    pcm: resampled,
    sampleRate: targetRate,
    channels: targetChannels,
    durationMs: Math.round((outFrames / targetRate) * 1000),
  };
}

/**
 * Streaming pure-JS WAV file decoder/resampler writing a normalized 16-bit PCM WAV to disk
 * with bounded (~4 MB) RAM usage so Windows works out-of-the-box for `.wav` files even without FFmpeg.
 */
export async function decodeWavFilePureJs(
  inputPath: string,
  outWavPath: string,
  opts?: { targetSampleRate?: number; preserveStereo?: boolean; signal?: AbortSignal },
): Promise<WavFileInfo> {
  if (opts?.signal?.aborted) {
    throw makeAbortError(opts.signal);
  }
  const resolvedInput = path.resolve(inputPath);
  const resolvedOut = path.resolve(outWavPath);
  const header = await inspectWavHeaderFull(resolvedInput);
  const targetRate = opts?.targetSampleRate && opts.targetSampleRate > 0 ? opts.targetSampleRate : MEETING_SAMPLE_RATE;
  const targetChannels: 1 | 2 = opts?.preserveStereo && header.channels >= 2 ? 2 : 1;
  const bytesPerInFrame = header.channels * (header.bitsPerSample / 8);
  const totalInFrames = Math.floor(header.dataByteLength / bytesPerInFrame);
  const totalOutFrames =
    totalInFrames <= 0
      ? 0
      : header.sampleRate === targetRate
        ? totalInFrames
        : Math.max(1, Math.round((totalInFrames * targetRate) / header.sampleRate));

  await mkdir(path.dirname(resolvedOut), { recursive: true });
  const sameFile = resolvedInput === resolvedOut;
  const writeTarget = sameFile
    ? `${resolvedOut}.${process.pid}-${randomBytes(4).toString('hex')}.tmp.wav`
    : resolvedOut;

  let inFh: FileHandle | null = null;
  let outFh: FileHandle | null = null;
  let outOpened = false;
  const closeHandles = async () => {
    const i = inFh;
    const o = outFh;
    inFh = null;
    outFh = null;
    await Promise.all([i?.close().catch(() => {}), o?.close().catch(() => {})]);
  };
  try {
    inFh = await open(resolvedInput, 'r');
    outFh = await open(writeTarget, 'w');
    outOpened = true;
    const outDataBytes = totalOutFrames * targetChannels * 2;
    await writeFullBuffer(outFh, buildWavHeader(outDataBytes, targetRate, targetChannels));

    if (totalOutFrames > 0) {
      // Fast passthrough when already 16-bit PCM at the exact target sample rate & channel count
      if (
        header.audioFormat === 1 &&
        header.bitsPerSample === 16 &&
        header.sampleRate === targetRate &&
        header.channels === targetChannels
      ) {
        const bufSize = Math.min(1024 * 1024, outDataBytes);
        const scratch = Buffer.allocUnsafe(bufSize);
        let remaining = outDataBytes;
        let inPos = header.dataOffset;
        while (remaining > 0) {
          if (opts?.signal?.aborted) throw makeAbortError(opts.signal);
          const want = Math.min(bufSize, remaining);
          let got = 0;
          while (got < want) {
            const { bytesRead } = await inFh.read(scratch, got, want - got, inPos + got);
            if (bytesRead <= 0) break;
            got += bytesRead;
          }
          if (got <= 0) break;
          await writeFullBuffer(outFh, got === scratch.length ? scratch : scratch.subarray(0, got));
          inPos += got;
          remaining -= got;
        }
      } else {
        const ratio = header.sampleRate / targetRate;
        const batchOutFrames = Math.min(65_536, totalOutFrames);
        const outBuf = new Int16Array(batchOutFrames * targetChannels);
        for (let outStart = 0; outStart < totalOutFrames; outStart += batchOutFrames) {
          if (opts?.signal?.aborted) throw makeAbortError(opts.signal);
          const count = Math.min(batchOutFrames, totalOutFrames - outStart);
          const outEnd = outStart + count;

          let inStart: number;
          let inEnd: number;
          if (header.sampleRate === targetRate) {
            inStart = outStart;
            inEnd = Math.min(totalInFrames, outEnd);
          } else if (ratio > 1) {
            const radius = ratio;
            inStart = Math.max(0, Math.floor((outStart + 0.5) * ratio - 0.5 - radius));
            inEnd = Math.min(totalInFrames, Math.ceil((outEnd - 0.5) * ratio - 0.5 + radius) + 1);
          } else {
            inStart = Math.max(0, Math.floor(outStart * ratio));
            inEnd = Math.min(totalInFrames, Math.ceil((outEnd - 1) * ratio) + 2);
          }

          const inFramesNeeded = Math.max(1, inEnd - inStart);
          const rawBytesNeeded = inFramesNeeded * bytesPerInFrame;
          const rawBuf = Buffer.allocUnsafe(rawBytesNeeded);
          let got = 0;
          const basePos = header.dataOffset + inStart * bytesPerInFrame;
          while (got < rawBytesNeeded) {
            const { bytesRead } = await inFh.read(rawBuf, got, rawBytesNeeded - got, basePos + got);
            if (bytesRead <= 0) break;
            got += bytesRead;
          }
          const alignedGot = got - (got % bytesPerInFrame);
          const decodedWindow = decodeRawWavBytesToInt16(
            alignedGot === rawBuf.length ? rawBuf : rawBuf.subarray(0, alignedGot),
            header.audioFormat,
            header.bitsPerSample,
          );
          resampleWindowInto(
            decodedWindow,
            inStart,
            header.channels,
            header.sampleRate,
            targetRate,
            targetChannels,
            outStart,
            count,
            outBuf,
          );
          const outView = Buffer.from(outBuf.buffer, outBuf.byteOffset, count * targetChannels * 2);
          await writeFullBuffer(outFh, outView);
        }
      }
    }
  } catch (err) {
    await closeHandles();
    if (outOpened) {
      await rm(writeTarget, { force: true }).catch(() => {});
    }
    throw err;
  } finally {
    await closeHandles();
  }

  if (sameFile) {
    await rename(writeTarget, resolvedOut);
  }
  return {
    wavPath: resolvedOut,
    filePath: resolvedOut,
    dataOffset: 44,
    dataByteLength: totalOutFrames * targetChannels * 2,
    sampleRate: targetRate,
    channels: targetChannels,
    totalSamples: totalOutFrames,
    durationMs: Math.round((totalOutFrames / targetRate) * 1000),
  };
}

async function isWavFilePathOrHeader(filePath: string): Promise<boolean> {
  if (path.extname(filePath).toLowerCase() === '.wav') return true;
  try {
    const fh = await open(filePath, 'r');
    try {
      const hdr = Buffer.alloc(12);
      const { bytesRead } = await fh.read(hdr, 0, 12, 0);
      return bytesRead >= 12 && hdr.toString('ascii', 0, 4) === 'RIFF' && hdr.toString('ascii', 8, 12) === 'WAVE';
    } finally {
      await fh.close();
    }
  } catch {
    return false;
  }
}

/**
 * Atomically copy a WAV file to its destination (write to sibling temp file, then rename).
 * Used as the clean Windows fallback when no external M4A encoder (`afconvert` / `ffmpeg`) is installed.
 */
export async function copyWavAtomically(
  srcWavPath: string,
  destWavPath: string,
  signal?: AbortSignal,
): Promise<{ sizeBytes: number }> {
  if (signal?.aborted) {
    throw makeAbortError(signal);
  }
  const resolvedSrc = path.resolve(srcWavPath);
  const resolvedDest = path.resolve(destWavPath);
  await mkdir(path.dirname(resolvedDest), { recursive: true });
  const tmpDest = `${resolvedDest}.${process.pid}-${randomBytes(4).toString('hex')}.tmp.wav`;
  try {
    await copyFile(resolvedSrc, tmpDest);
    if (signal?.aborted) {
      throw makeAbortError(signal);
    }
    await rename(tmpDest, resolvedDest);
    const st = await stat(resolvedDest);
    return { sizeBytes: st.size };
  } catch (err) {
    await rm(tmpDest, { force: true }).catch(() => {});
    throw err;
  }
}

function buildWavHeader(dataByteLength: number, sampleRate: number, channels: 1 | 2 = 1): Buffer {
  const header = Buffer.alloc(44);
  const blockAlign = channels * 2;
  header.write('RIFF', 0);
  header.writeUInt32LE((36 + dataByteLength) >>> 0, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * blockAlign, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(dataByteLength >>> 0, 40);
  return header;
}

/**
 * Streaming de-interleave of a 2-channel PCM16 stereo WAV into two 1-channel mono WAV files
 * (L = mic / self, R = remote / other) with constant ~2 MB memory footprint.
 */
export async function deinterleaveStereoWavFile(
  stereo: PcmSourceSpec,
  leftWavPath: string,
  rightWavPath: string,
  signal?: AbortSignal,
): Promise<{ left: WavFileInfo; right: WavFileInfo }> {
  if (signal?.aborted) throw makeAbortError(signal);
  const sampleRate = stereo.sampleRate > 0 ? stereo.sampleRate : MEETING_SAMPLE_RATE;
  const totalFrames = Math.floor(stereo.dataByteLength / 4);
  const monoBytes = totalFrames * 2;
  const resolvedLeft = path.resolve(leftWavPath);
  const resolvedRight = path.resolve(rightWavPath);
  await mkdir(path.dirname(resolvedLeft), { recursive: true });
  await mkdir(path.dirname(resolvedRight), { recursive: true });

  let inFh: FileHandle | null = null;
  let leftFh: FileHandle | null = null;
  let rightFh: FileHandle | null = null;
  let leftOpened = false;
  let rightOpened = false;
  const closeHandles = async () => {
    const i = inFh;
    const l = leftFh;
    const r = rightFh;
    inFh = null;
    leftFh = null;
    rightFh = null;
    await Promise.all([
      i?.close().catch(() => {}),
      l?.close().catch(() => {}),
      r?.close().catch(() => {}),
    ]);
  };
  try {
    inFh = await open(stereo.filePath, 'r');
    leftFh = await open(resolvedLeft, 'w');
    leftOpened = true;
    rightFh = await open(resolvedRight, 'w');
    rightOpened = true;
    await writeFullBuffer(leftFh, buildWavHeader(monoBytes, sampleRate, 1));
    await writeFullBuffer(rightFh, buildWavHeader(monoBytes, sampleRate, 1));
    const chunkFrames = Math.min(STREAM_CHUNK_SAMPLES, Math.max(1, totalFrames));
    const inScratch = Buffer.allocUnsafe(chunkFrames * 4);
    const leftOut = new Int16Array(chunkFrames);
    const rightOut = new Int16Array(chunkFrames);
    let frameOffset = 0;
    while (frameOffset < totalFrames) {
      if (signal?.aborted) throw makeAbortError(signal);
      const count = Math.min(chunkFrames, totalFrames - frameOffset);
      const wantBytes = count * 4;
      let got = 0;
      const basePos = stereo.dataOffset + frameOffset * 4;
      while (got < wantBytes) {
        const { bytesRead } = await inFh.read(inScratch, got, wantBytes - got, basePos + got);
        if (bytesRead <= 0) break;
        got += bytesRead;
      }
      const gotFrames = Math.floor(got / 4);
      if (gotFrames <= 0) break;
      const interleaved = new Int16Array(inScratch.buffer, inScratch.byteOffset, gotFrames * 2);
      for (let i = 0; i < gotFrames; i++) {
        leftOut[i] = interleaved[i * 2];
        rightOut[i] = interleaved[i * 2 + 1];
      }
      await writeFullBuffer(leftFh, Buffer.from(leftOut.buffer, leftOut.byteOffset, gotFrames * 2));
      await writeFullBuffer(rightFh, Buffer.from(rightOut.buffer, rightOut.byteOffset, gotFrames * 2));
      frameOffset += gotFrames;
    }
    const durationMs = Math.round((totalFrames / sampleRate) * 1000);
    return {
      left: {
        wavPath: resolvedLeft,
        filePath: resolvedLeft,
        dataOffset: 44,
        dataByteLength: monoBytes,
        sampleRate,
        channels: 1,
        totalSamples: totalFrames,
        durationMs,
      },
      right: {
        wavPath: resolvedRight,
        filePath: resolvedRight,
        dataOffset: 44,
        dataByteLength: monoBytes,
        sampleRate,
        channels: 1,
        totalSamples: totalFrames,
        durationMs,
      },
    };
  } catch (err) {
    // Close all handles BEFORE unlinking partial outputs to avoid Windows EBUSY/EPERM
    await closeHandles();
    await Promise.all([
      leftOpened ? rm(resolvedLeft, { force: true }).catch(() => {}) : Promise.resolve(),
      rightOpened ? rm(resolvedRight, { force: true }).catch(() => {}) : Promise.resolve(),
    ]);
    throw err;
  } finally {
    await closeHandles();
  }
}

async function writePcm16WavFile(tmpWav: string, pcm: Int16Array, sampleRate: number): Promise<void> {
  const header = buildWavHeader(pcm.byteLength, sampleRate);
  const pcmView = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const fh = await open(tmpWav, 'w');
  try {
    let offset = 0;
    while (offset < header.length) {
      const { bytesWritten } = await fh.write(header, offset, header.length - offset);
      offset += bytesWritten;
    }
    offset = 0;
    while (offset < pcmView.byteLength) {
      const chunkLen = Math.min(8 * 1024 * 1024, pcmView.byteLength - offset);
      const { bytesWritten } = await fh.write(pcmView, offset, chunkLen);
      offset += bytesWritten;
    }
  } finally {
    await fh.close();
  }
}

export async function readPcm16File(filePath: string): Promise<Int16Array> {
  const buf = await readFile(filePath);
  const evenBytes = buf.byteLength - (buf.byteLength % 2);
  if (evenBytes <= 0) return new Int16Array(0);
  if (buf.byteOffset % 2 === 0) {
    return new Int16Array(buf.buffer, buf.byteOffset, evenBytes / 2);
  }
  // Copy into aligned ArrayBuffer only when byteOffset is odd
  const aligned = new Uint8Array(evenBytes);
  aligned.set(buf.subarray(0, evenBytes));
  return new Int16Array(aligned.buffer);
}

/**
 * Encode a 16kHz mono PCM16 Int16Array OR an existing WAV file on disk into a compact AAC `.m4a`
 * file using macOS `afconvert` or cross-platform `ffmpeg`. Writes to a sibling temporary file first
 * and atomically renames into place so an interrupted process can never leave behind a corrupt `audio.m4a`.
 */
export async function encodePcm16ToM4a(
  pcmOrWav: Int16Array | { wavPath: string; durationMs?: number },
  outM4aPath: string,
  sampleRate = MEETING_SAMPLE_RATE,
  opts?: AfconvertOptions,
): Promise<{ durationMs: number; sizeBytes: number }> {
  if (opts?.signal?.aborted) {
    throw makeAbortError(opts.signal);
  }
  const transcoder = opts?.transcoder !== undefined ? opts.transcoder : resolveAudioTranscoder();
  if (!transcoder) {
    throw new Error(missingFfmpegError());
  }
  const safeRate = sampleRate > 0 ? sampleRate : MEETING_SAMPLE_RATE;
  const resolvedOut = path.resolve(outM4aPath);
  await mkdir(path.dirname(resolvedOut), { recursive: true });
  const token = `${process.pid}-${randomBytes(4).toString('hex')}`;
  const isWavRef = !(pcmOrWav instanceof Int16Array);
  const inputWav = isWavRef ? path.resolve(pcmOrWav.wavPath) : path.resolve(os.tmpdir(), `aside-enc-${token}.wav`);
  const tmpM4a = `${resolvedOut}.${token}.tmp.m4a`;
  try {
    if (!isWavRef) {
      await writePcm16WavFile(inputWav, pcmOrWav, safeRate);
    }
    const inspected = isWavRef ? await inspectWavFile(inputWav).catch(() => null) : null;
    const bitrate = inspected?.channels === 2 ? '64000' : '48000';
    if (transcoder.kind === 'afconvert') {
      await runAfconvert(['-f', 'm4af', '-d', 'aac', '-b', bitrate, inputWav, tmpM4a], opts);
    } else {
      await runFfmpeg(
        transcoder.bin,
        ['-y', '-hide_banner', '-loglevel', 'error', '-i', inputWav, '-vn', '-c:a', 'aac', '-b:a', bitrate, '-movflags', '+faststart', '-f', 'mp4', tmpM4a],
        opts,
      );
    }
    await rename(tmpM4a, resolvedOut);
    const st = await stat(resolvedOut);
    const durationMs = isWavRef
      ? pcmOrWav.durationMs ?? inspected?.durationMs ?? (await inspectWavFile(inputWav)).durationMs
      : Math.round((pcmOrWav.length / safeRate) * 1000);
    return {
      durationMs,
      sizeBytes: st.size,
    };
  } catch (err) {
    await rm(tmpM4a, { force: true }).catch(() => {});
    throw err;
  } finally {
    if (!isWavRef) {
      await rm(inputWav, { force: true }).catch(() => {});
    }
  }
}

export interface DecodedPcmAudio {
  pcm: Int16Array;
  sampleRate: number;
  durationMs: number;
}

/**
 * Streaming decode of any supported audio/video file into a 16kHz 16-bit WAV file on disk.
 * Uses `/usr/bin/afconvert` on macOS, `ffmpeg` on Windows/Linux when available, and falls back
 * to pure-JS RIFF WAV parsing & resampling for `.wav` files when no external transcoder exists.
 * Never reads the decoded PCM body into RAM (caller cleans up `outWavPath` in `finally`).
 */
export async function decodeAudioFileToWavFile(
  inputPath: string,
  outWavPath?: string,
  opts?: AfconvertOptions & { preserveStereo?: boolean },
): Promise<WavFileInfo> {
  if (opts?.signal?.aborted) {
    throw makeAbortError(opts.signal);
  }
  const resolvedInput = path.resolve(inputPath);
  const tmpWav = outWavPath
    ? path.resolve(outWavPath)
    : path.resolve(os.tmpdir(), `aside-dec-${process.pid}-${randomBytes(4).toString('hex')}.wav`);
  const transcoder = opts?.transcoder !== undefined ? opts.transcoder : resolveAudioTranscoder();

  if (!transcoder) {
    if (await isWavFilePathOrHeader(resolvedInput)) {
      return decodeWavFilePureJs(resolvedInput, tmpWav, {
        targetSampleRate: MEETING_SAMPLE_RATE,
        preserveStereo: opts?.preserveStereo,
        signal: opts?.signal,
      });
    }
    throw new Error(missingFfmpegError());
  }

  await mkdir(path.dirname(tmpWav), { recursive: true });
  try {
    if (transcoder.kind === 'afconvert') {
      const args = opts?.preserveStereo
        ? ['-f', 'WAVE', '-d', `LEI16@${MEETING_SAMPLE_RATE}`, resolvedInput, tmpWav]
        : ['-f', 'WAVE', '-d', `LEI16@${MEETING_SAMPLE_RATE}`, '-c', '1', resolvedInput, tmpWav];
      await runAfconvert(args, opts);
    } else {
      const args = [
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        resolvedInput,
        '-vn',
        '-ar',
        String(MEETING_SAMPLE_RATE),
        ...(opts?.preserveStereo ? [] : ['-ac', '1']),
        '-c:a',
        'pcm_s16le',
        '-f',
        'wav',
        tmpWav,
      ];
      await runFfmpeg(transcoder.bin, args, opts);
    }
    return await inspectWavFile(tmpWav);
  } catch (err) {
    await rm(tmpWav, { force: true }).catch(() => {});
    throw err;
  }
}

/**
 * Decode any supported audio/video file (`.m4a`, `.mp3`, `.wav`, `.aac`, `.mp4`, `.flac`, etc.)
 * into 16kHz 16-bit mono PCM using `/usr/bin/afconvert`, `ffmpeg`, or pure-JS WAV decoding.
 */
export async function decodeAudioFileToPcm16(
  inputPath: string,
  opts?: AfconvertOptions,
): Promise<DecodedPcmAudio> {
  if (opts?.signal?.aborted) {
    throw makeAbortError(opts.signal);
  }
  const resolvedInput = path.resolve(inputPath);
  const transcoder = opts?.transcoder !== undefined ? opts.transcoder : resolveAudioTranscoder();

  if (!transcoder) {
    if (await isWavFilePathOrHeader(resolvedInput)) {
      const wavBuf = await readFile(resolvedInput);
      if (opts?.signal?.aborted) throw makeAbortError(opts.signal);
      const decoded = decodeWavBufferToPcm16(wavBuf, { targetSampleRate: MEETING_SAMPLE_RATE, preserveStereo: false });
      return {
        pcm: decoded.pcm,
        sampleRate: decoded.sampleRate,
        durationMs: decoded.durationMs,
      };
    }
    throw new Error(missingFfmpegError());
  }

  const tmpWav = path.resolve(os.tmpdir(), `aside-dec-${process.pid}-${randomBytes(4).toString('hex')}.wav`);
  try {
    if (transcoder.kind === 'afconvert') {
      await runAfconvert(['-f', 'WAVE', '-d', `LEI16@${MEETING_SAMPLE_RATE}`, '-c', '1', resolvedInput, tmpWav], opts);
    } else {
      await runFfmpeg(
        transcoder.bin,
        ['-y', '-hide_banner', '-loglevel', 'error', '-i', resolvedInput, '-vn', '-ar', String(MEETING_SAMPLE_RATE), '-ac', '1', '-c:a', 'pcm_s16le', '-f', 'wav', tmpWav],
        opts,
      );
    }
    const wavBuf = await readFile(tmpWav);
    const { data, sampleRate } = parseWavPcmData(wavBuf);
    const safeRate = sampleRate > 0 ? sampleRate : MEETING_SAMPLE_RATE;
    const evenBytes = data.byteLength - (data.byteLength % 2);
    let pcm: Int16Array;
    if (evenBytes <= 0) {
      pcm = new Int16Array(0);
    } else if (data.byteOffset % 2 === 0) {
      pcm = new Int16Array(data.buffer, data.byteOffset, evenBytes / 2);
    } else {
      const aligned = new Uint8Array(evenBytes);
      aligned.set(data.subarray(0, evenBytes));
      pcm = new Int16Array(aligned.buffer);
    }
    return {
      pcm,
      sampleRate: safeRate,
      durationMs: Math.round((pcm.length / safeRate) * 1000),
    };
  } finally {
    await rm(tmpWav, { force: true }).catch(() => {});
  }
}

/**
 * Archive an imported external audio file into `audio.m4a` (or `audio.wav` on Windows when FFmpeg
 * is unavailable and the input is `.wav`) atomically.
 * Copies directly if already `.m4a` (when a transcoder is available to decode it), otherwise transcodes
 * cleanly via `afconvert` / `ffmpeg`.
 * When the fallback decode path runs, streams via temp WAV so large files never spike RAM,
 * and optionally preserves the decoded WAV at `opts.keepDecodedWavPath` so callers do not decode twice.
 */
export async function archiveImportedAudio(
  inputPath: string,
  outM4aPath: string,
  opts?: AfconvertOptions & { keepDecodedWavPath?: string },
): Promise<{ decoded?: DecodedPcmAudio; wavInfo?: WavFileInfo; archivedPath?: string; archivedFileName?: string }> {
  if (opts?.signal?.aborted) {
    throw makeAbortError(opts.signal);
  }
  const resolvedInput = path.resolve(inputPath);
  const resolvedOut = path.resolve(outM4aPath);
  const ext = path.extname(resolvedInput).toLowerCase();
  const transcoder = opts?.transcoder !== undefined ? opts.transcoder : resolveAudioTranscoder();

  if (!transcoder) {
    if (ext !== '.wav' && !(await isWavFilePathOrHeader(resolvedInput))) {
      throw new Error(missingFfmpegError());
    }
    const outWav =
      path.extname(resolvedOut).toLowerCase() === '.wav'
        ? resolvedOut
        : path.join(path.dirname(resolvedOut), 'audio.wav');
    const wavInfo = await decodeWavFilePureJs(
      resolvedInput,
      opts?.keepDecodedWavPath ?? outWav,
      { targetSampleRate: MEETING_SAMPLE_RATE, preserveStereo: false, signal: opts?.signal },
    );
    if (opts?.keepDecodedWavPath) {
      await copyWavAtomically(wavInfo.wavPath, outWav, opts?.signal);
      return {
        wavInfo,
        archivedPath: outWav,
        archivedFileName: path.basename(outWav),
      };
    }
    return {
      archivedPath: outWav,
      archivedFileName: path.basename(outWav),
    };
  }

  await mkdir(path.dirname(resolvedOut), { recursive: true });
  const tmpM4a = `${resolvedOut}.${process.pid}-${randomBytes(4).toString('hex')}.tmp.m4a`;
  try {
    if (ext === '.m4a') {
      await copyFile(resolvedInput, tmpM4a);
      await rename(tmpM4a, resolvedOut);
      return {
        archivedPath: resolvedOut,
        archivedFileName: path.basename(resolvedOut),
      };
    }
    try {
      if (transcoder.kind === 'afconvert') {
        await runAfconvert(['-f', 'm4af', '-d', 'aac', '-b', '64000', resolvedInput, tmpM4a], opts);
      } else {
        await runFfmpeg(
          transcoder.bin,
          ['-y', '-hide_banner', '-loglevel', 'error', '-i', resolvedInput, '-vn', '-c:a', 'aac', '-b:a', '64000', '-movflags', '+faststart', '-f', 'mp4', tmpM4a],
          opts,
        );
      }
      await rename(tmpM4a, resolvedOut);
      return {
        archivedPath: resolvedOut,
        archivedFileName: path.basename(resolvedOut),
      };
    } catch (err) {
      await rm(tmpM4a, { force: true }).catch(() => {});
      if (opts?.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
        throw err;
      }
      // Fallback: decode to 16kHz WAV on disk first, then encode M4A atomically without buffering PCM in RAM
      const wavInfo = await decodeAudioFileToWavFile(resolvedInput, opts?.keepDecodedWavPath, opts);
      try {
        await encodePcm16ToM4a({ wavPath: wavInfo.wavPath, durationMs: wavInfo.durationMs }, resolvedOut, wavInfo.sampleRate, opts);
        if (opts?.keepDecodedWavPath) {
          return {
            wavInfo,
            archivedPath: resolvedOut,
            archivedFileName: path.basename(resolvedOut),
          };
        }
        return {
          archivedPath: resolvedOut,
          archivedFileName: path.basename(resolvedOut),
        };
      } finally {
        if (!opts?.keepDecodedWavPath) {
          await rm(wavInfo.wavPath, { force: true }).catch(() => {});
        }
      }
    }
  } catch (err) {
    await rm(tmpM4a, { force: true }).catch(() => {});
    throw err;
  }
}
