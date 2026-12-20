import { execFile } from 'child_process';
import { randomBytes } from 'crypto';
import { existsSync } from 'fs';
import { copyFile, type FileHandle, mkdir, open, readFile, rename, rm, stat } from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

export const MEETING_SAMPLE_RATE = 16000;
export const AFCONVERT_TIMEOUT_MS = 120_000;
export const MAX_IMPORT_AUDIO_BYTES = 500 * 1024 * 1024;
const AFCONVERT_BIN = '/usr/bin/afconvert';
const STREAM_CHUNK_SAMPLES = 512 * 1024; // 1 MB per PCM16 chunk (~32s at 16 kHz)
const MAX_TRACK_ALIGN_PAD_MS = 4 * 60 * 60 * 1000; // cap track-offset padding at 4 hours

export interface AfconvertOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

function makeAbortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason;
  return Object.assign(new Error('Aborted'), { name: 'AbortError' });
}

export const SUPPORTED_IMPORT_AUDIO_EXTS = new Set(['.m4a', '.mp3', '.wav', '.aac', '.mp4', '.flac', '.ogg', '.caf', '.aiff', '.aif']);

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
    throw new Error('无效的 WAV 音频头');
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
  throw new Error('WAV 文件中未找到音频数据块');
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
    throw new Error('无效的 WAV 音频头');
  }
  const fh = await open(resolved, 'r');
  try {
    const riffHdr = Buffer.alloc(12);
    const { bytesRead: riffRead } = await fh.read(riffHdr, 0, 12, 0);
    if (riffRead < 12 || riffHdr.toString('ascii', 0, 4) !== 'RIFF' || riffHdr.toString('ascii', 8, 12) !== 'WAVE') {
      throw new Error('无效的 WAV 音频头');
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
    throw new Error('WAV 文件中未找到音频数据块');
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
    if (bytesWritten <= 0) throw new Error('写入临时音频文件失败');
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
    const micStart = opts.micStartMs ?? 0;
    const remStart = opts.remoteStartMs ?? 0;
    if (micStart > 0 && remStart > 0 && Math.abs(micStart - remStart) > 150) {
      const deltaMs = Math.min(MAX_TRACK_ALIGN_PAD_MS, Math.abs(micStart - remStart));
      const padSamples = Math.round((deltaMs / 1000) * sampleRate);
      if (micStart > remStart) trackAPad = padSamples;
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

  const fhA = trackAPath ? await open(trackAPath, 'r') : null;
  const fhB = trackBPath ? await open(trackBPath, 'r') : null;
  const outFh = await open(resolvedOut, 'w');
  try {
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
    await outFh.close().catch(() => {});
    await rm(resolvedOut, { force: true }).catch(() => {});
    throw err;
  } finally {
    await Promise.all([
      fhA?.close().catch(() => {}),
      fhB?.close().catch(() => {}),
      outFh.close().catch(() => {}),
    ]);
  }
}

export async function runAfconvert(args: string[], opts?: AfconvertOptions): Promise<void> {
  if (opts?.signal?.aborted) {
    throw makeAbortError(opts.signal);
  }
  if (!existsSync(AFCONVERT_BIN)) {
    throw new Error('系统缺少 /usr/bin/afconvert 音频转码工具（仅支持 macOS）');
  }
  await execFileAsync(AFCONVERT_BIN, args, {
    maxBuffer: 4 * 1024 * 1024,
    timeout: opts?.timeoutMs ?? AFCONVERT_TIMEOUT_MS,
    signal: opts?.signal,
  });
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

  const inFh = await open(stereo.filePath, 'r');
  const leftFh = await open(resolvedLeft, 'w');
  const rightFh = await open(resolvedRight, 'w');
  try {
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
    await Promise.all([
      rm(resolvedLeft, { force: true }).catch(() => {}),
      rm(resolvedRight, { force: true }).catch(() => {}),
    ]);
    throw err;
  } finally {
    await Promise.all([
      inFh.close().catch(() => {}),
      leftFh.close().catch(() => {}),
      rightFh.close().catch(() => {}),
    ]);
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
 * file using macOS `afconvert`. Writes to a sibling temporary file first and atomically renames
 * into place so an interrupted process can never leave behind a corrupt `audio.m4a`.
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
    await runAfconvert(['-f', 'm4af', '-d', 'aac', '-b', bitrate, inputWav, tmpM4a], opts);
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
 * Streaming decode of any macOS-supported audio/video file into a 16kHz 16-bit mono WAV file on disk.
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
  await mkdir(path.dirname(tmpWav), { recursive: true });
  try {
    const args = opts?.preserveStereo
      ? ['-f', 'WAVE', '-d', `LEI16@${MEETING_SAMPLE_RATE}`, resolvedInput, tmpWav]
      : ['-f', 'WAVE', '-d', `LEI16@${MEETING_SAMPLE_RATE}`, '-c', '1', resolvedInput, tmpWav];
    await runAfconvert(args, opts);
    return await inspectWavFile(tmpWav);
  } catch (err) {
    await rm(tmpWav, { force: true }).catch(() => {});
    throw err;
  }
}

/**
 * Decode any macOS-supported audio/video file (`.m4a`, `.mp3`, `.wav`, `.aac`, `.mp4`, `.flac`, etc.)
 * into 16kHz 16-bit mono PCM using `/usr/bin/afconvert`.
 */
export async function decodeAudioFileToPcm16(
  inputPath: string,
  opts?: AfconvertOptions,
): Promise<DecodedPcmAudio> {
  if (opts?.signal?.aborted) {
    throw makeAbortError(opts.signal);
  }
  const resolvedInput = path.resolve(inputPath);
  const tmpWav = path.resolve(os.tmpdir(), `aside-dec-${process.pid}-${randomBytes(4).toString('hex')}.wav`);
  try {
    await runAfconvert(['-f', 'WAVE', '-d', `LEI16@${MEETING_SAMPLE_RATE}`, '-c', '1', resolvedInput, tmpWav], opts);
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
 * Archive an imported external audio file into `audio.m4a` for playback atomically.
 * Copies directly if already `.m4a`, otherwise transcodes cleanly via `afconvert`.
 * When the fallback decode path runs, streams via temp WAV so large files never spike RAM,
 * and optionally preserves the decoded WAV at `opts.keepDecodedWavPath` so callers do not decode twice.
 */
export async function archiveImportedAudio(
  inputPath: string,
  outM4aPath: string,
  opts?: AfconvertOptions & { keepDecodedWavPath?: string },
): Promise<{ decoded?: DecodedPcmAudio; wavInfo?: WavFileInfo }> {
  if (opts?.signal?.aborted) {
    throw makeAbortError(opts.signal);
  }
  const resolvedInput = path.resolve(inputPath);
  const resolvedOut = path.resolve(outM4aPath);
  await mkdir(path.dirname(resolvedOut), { recursive: true });
  const tmpM4a = `${resolvedOut}.${process.pid}-${randomBytes(4).toString('hex')}.tmp.m4a`;
  const ext = path.extname(resolvedInput).toLowerCase();
  try {
    if (ext === '.m4a') {
      await copyFile(resolvedInput, tmpM4a);
      await rename(tmpM4a, resolvedOut);
      return {};
    }
    try {
      await runAfconvert(['-f', 'm4af', '-d', 'aac', '-b', '64000', resolvedInput, tmpM4a], opts);
      await rename(tmpM4a, resolvedOut);
      return {};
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
          return { wavInfo };
        }
        return {};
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
