import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import Module from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import {
  checkFollowerMicrophonePermission,
  formatFollowerMicPermissionError,
} from './follower';
import {
  archiveImportedAudio,
  copyWavAtomically,
  decodeAudioFileToPcm16,
  decodeAudioFileToWavFile,
  decodeWavBufferToPcm16,
  encodePcm16ToM4a,
  MEETING_SAMPLE_RATE,
  parseWavBuffer,
  resamplePcm16,
  resolveAudioTranscoder,
} from './meeting-audio';
import {
  ensureMicrophonePermission,
  formatMicrophonePermissionError,
  MeetingService,
} from './meeting-service';
import {
  createMeeting,
  loadMeeting,
  meetingAudioPath,
  saveMeeting,
} from './meeting-store';
import {
  buildWindowsSapiScript,
  listTtsVoices,
  validateWindowsSapiVoice,
} from './tts-service';
import { encodeWav } from './transcriber';
import type { WikiDetail } from './types';
import {
  applyConflictResolution,
  commitMeetingFactsIntoWiki,
  type WikiLlmCaller,
} from './wiki-compiler';
import { WikiService } from './wiki-service';
import { loadWiki, readWikiRawFile, resolveWikiRawFilePath, STANCE_MAX_CHARS } from './wiki-store';

function buildSyntheticWav(opts: {
  sampleRate: number;
  channels: number;
  bitsPerSample?: number;
  audioFormat?: number;
  data: Buffer;
  extraChunks?: Array<{ id: string; body: Buffer }>;
  extensible?: boolean;
}): Buffer {
  const bits = opts.bitsPerSample ?? 16;
  const audioFormat = opts.audioFormat ?? 1;
  const blockAlign = opts.channels * (bits / 8);
  const byteRate = opts.sampleRate * blockAlign;

  const fmtSize = opts.extensible ? 40 : 16;
  const fmt = Buffer.alloc(fmtSize);
  fmt.writeUInt16LE(opts.extensible ? 0xfffe : audioFormat, 0);
  fmt.writeUInt16LE(opts.channels, 2);
  fmt.writeUInt32LE(opts.sampleRate, 4);
  fmt.writeUInt32LE(byteRate, 8);
  fmt.writeUInt16LE(blockAlign, 12);
  fmt.writeUInt16LE(bits, 14);
  if (opts.extensible) {
    fmt.writeUInt16LE(22, 16); // cbSize
    fmt.writeUInt16LE(bits, 18); // validBitsPerSample
    fmt.writeUInt32LE(opts.channels === 2 ? 3 : 4, 20); // channelMask
    fmt.writeUInt16LE(audioFormat, 24); // SubFormat GUID tag
  }

  const wrapChunk = (id: string, body: Buffer) => {
    const hdr = Buffer.alloc(8);
    hdr.write(id, 0, 4, 'ascii');
    hdr.writeUInt32LE(body.length, 4);
    const pad = body.length % 2 === 1 ? Buffer.alloc(1) : Buffer.alloc(0);
    return Buffer.concat([hdr, body, pad]);
  };

  const parts: Buffer[] = [wrapChunk('fmt ', fmt)];
  for (const extra of opts.extraChunks ?? []) {
    parts.push(wrapChunk(extra.id, extra.body));
  }
  parts.push(wrapChunk('data', opts.data));
  const body = Buffer.concat(parts);
  const riff = Buffer.alloc(12);
  riff.write('RIFF', 0, 4, 'ascii');
  riff.writeUInt32LE(4 + body.length, 4);
  riff.write('WAVE', 8, 4, 'ascii');
  return Buffer.concat([riff, body]);
}

function makeStereoSinePcm16(seconds: number, sampleRate: number, leftFreq: number, rightFreq: number, amp = 0.4): Int16Array {
  const frames = Math.round(seconds * sampleRate);
  const out = new Int16Array(frames * 2);
  for (let i = 0; i < frames; i++) {
    out[i * 2] = Math.round(Math.sin((2 * Math.PI * leftFreq * i) / sampleRate) * amp * 32767);
    out[i * 2 + 1] = Math.round(Math.sin((2 * Math.PI * rightFreq * i) / sampleRate) * amp * 32767);
  }
  return out;
}

function computeRms(samples: Int16Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i] / 32768;
    sum += v * v;
  }
  return Math.sqrt(sum / samples.length);
}

// ── 1. Cross-Platform Transcoder Resolution ───────────────────────────────────

test('resolveAudioTranscoder resolves afconvert on darwin and ffmpeg via env / bundled / PATH on win32', () => {
  // macOS prefers /usr/bin/afconvert when present
  const macRes = resolveAudioTranscoder({
    platform: 'darwin',
    env: { FFMPEG_PATH: '/opt/homebrew/bin/ffmpeg' },
    resourcesPath: '',
    fileExists: (p) => p === '/usr/bin/afconvert' || p === '/opt/homebrew/bin/ffmpeg',
  });
  assert.deepEqual(macRes, { kind: 'afconvert', bin: '/usr/bin/afconvert' });

  // win32 prefers explicit FFMPEG_PATH (stripping surrounding quotes)
  const winEnv = resolveAudioTranscoder({
    platform: 'win32',
    env: { FFMPEG_PATH: '"C:\\Tools\\ffmpeg\\bin\\ffmpeg.exe"', PATH: 'C:\\Windows\\System32' },
    resourcesPath: 'C:\\Program Files\\Auro\\resources',
    fileExists: (p) => p === 'C:\\Tools\\ffmpeg\\bin\\ffmpeg.exe',
  });
  assert.deepEqual(winEnv, { kind: 'ffmpeg', bin: 'C:\\Tools\\ffmpeg\\bin\\ffmpeg.exe' });

  // win32 falls back to bundled resources/bin/ffmpeg.exe
  const winBundled = resolveAudioTranscoder({
    platform: 'win32',
    env: { PATH: 'C:\\Windows\\System32' },
    resourcesPath: 'C:\\Program Files\\Auro\\resources',
    fileExists: (p) => p === 'C:\\Program Files\\Auro\\resources\\bin\\ffmpeg.exe',
  });
  assert.deepEqual(winBundled, {
    kind: 'ffmpeg',
    bin: 'C:\\Program Files\\Auro\\resources\\bin\\ffmpeg.exe',
  });

  // win32 discovers ffmpeg.exe on PATH (handles semicolon-separated & quoted PATH entries)
  const winPath = resolveAudioTranscoder({
    platform: 'win32',
    env: { PATH: 'C:\\Windows\\System32;"D:\\Portable Tools\\ffmpeg\\bin";C:\\Other' },
    resourcesPath: 'C:\\Program Files\\Auro\\resources',
    fileExists: (p) => p === 'D:\\Portable Tools\\ffmpeg\\bin\\ffmpeg.exe',
  });
  assert.deepEqual(winPath, {
    kind: 'ffmpeg',
    bin: 'D:\\Portable Tools\\ffmpeg\\bin\\ffmpeg.exe',
  });

  // win32 returns null cleanly when neither FFMPEG_PATH, bundled, nor PATH has ffmpeg
  const winNone = resolveAudioTranscoder({
    platform: 'win32',
    env: { PATH: 'C:\\Windows\\System32' },
    resourcesPath: 'C:\\Program Files\\Auro\\resources',
    fileExists: () => false,
  });
  assert.equal(winNone, null);
});

// ── 2. Pure-JS WAV Decoding, Resampling & No-FFmpeg Fallbacks ────────────────

test('pure-JS WAV decoder resamples 48kHz stereo WAV to 16kHz mono PCM cleanly and supports preserveStereo', async () => {
  // 1.0 second of 48kHz stereo: L = 440Hz tone, R = 440Hz tone (in-phase)
  const stereoPcm = makeStereoSinePcm16(1.0, 48_000, 440, 440, 0.4);
  const stereoBytes = Buffer.from(stereoPcm.buffer, stereoPcm.byteOffset, stereoPcm.byteLength);
  const wavBuf = buildSyntheticWav({
    sampleRate: 48_000,
    channels: 2,
    bitsPerSample: 16,
    data: stereoBytes,
    extraChunks: [{ id: 'FLLR', body: Buffer.alloc(18, 0x55) }],
  });

  const parsed = parseWavBuffer(wavBuf);
  assert.equal(parsed.sampleRate, 48_000);
  assert.equal(parsed.channels, 2);
  assert.equal(parsed.bitsPerSample, 16);

  // In-memory decode & downsample 48kHz stereo -> 16kHz mono
  const decMono = decodeWavBufferToPcm16(wavBuf);
  assert.equal(decMono.sampleRate, MEETING_SAMPLE_RATE);
  assert.equal(decMono.channels, 1);
  assert.equal(decMono.pcm.length, MEETING_SAMPLE_RATE);
  assert.equal(decMono.durationMs, 1000);
  const rms = computeRms(decMono.pcm);
  assert.ok(rms > 0.24 && rms < 0.32, `expected ~0.28 RMS for 0.4-amp sine, got ${rms}`);

  // Also test stereo channel preservation (L = loud constant +12000, R = quiet constant -4000)
  const asymStereo = new Int16Array(48_000 * 2);
  for (let i = 0; i < 48_000; i++) {
    asymStereo[i * 2] = 12000;
    asymStereo[i * 2 + 1] = -4000;
  }
  const asymWav = buildSyntheticWav({
    sampleRate: 48_000,
    channels: 2,
    data: Buffer.from(asymStereo.buffer),
  });
  const decStereo = decodeWavBufferToPcm16(asymWav, { preserveStereo: true });
  assert.equal(decStereo.channels, 2);
  assert.equal(decStereo.sampleRate, MEETING_SAMPLE_RATE);
  assert.equal(decStereo.pcm.length, MEETING_SAMPLE_RATE * 2);
  // Mid-signal samples preserve L ≈ 12000, R ≈ -4000
  assert.equal(decStereo.pcm[1000 * 2], 12000);
  assert.equal(decStereo.pcm[1000 * 2 + 1], -4000);

  // Mono downmix of L=+12000, R=-4000 should average to +4000
  const decMix = decodeWavBufferToPcm16(asymWav, { preserveStereo: false });
  assert.equal(decMix.channels, 1);
  assert.equal(decMix.pcm[1000], 4000);

  // Upsampling 8kHz mono -> 16kHz mono
  const lowRate = new Int16Array(8000).fill(6000);
  const up = resamplePcm16(lowRate, 8000, 1, MEETING_SAMPLE_RATE, 1);
  assert.equal(up.length, MEETING_SAMPLE_RATE);
  assert.equal(up[500], 6000);

  // WAVE_FORMAT_EXTENSIBLE + IEEE float32 WAV support (common on Windows)
  const floatSamples = Buffer.alloc(16_000 * 4);
  for (let i = 0; i < 16_000; i++) {
    floatSamples.writeFloatLE(0.5, i * 4);
  }
  const floatWav = buildSyntheticWav({
    sampleRate: 16_000,
    channels: 1,
    bitsPerSample: 32,
    audioFormat: 3,
    extensible: true,
    data: floatSamples,
  });
  const decFloat = decodeWavBufferToPcm16(floatWav);
  assert.equal(decFloat.pcm.length, 16_000);
  assert.ok(Math.abs(decFloat.pcm[100] - 16384) <= 1);
});

test('no-transcoder Windows fallback decodes & archives .wav cleanly and rejects non-WAV with actionable Chinese error', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'auro-win-audio-'));
  try {
    const stereoPcm = makeStereoSinePcm16(0.5, 48_000, 440, 440, 0.35);
    const inputWav = path.join(tmp, 'recording-48k.wav');
    await writeFile(
      inputWav,
      buildSyntheticWav({
        sampleRate: 48_000,
        channels: 2,
        data: Buffer.from(stereoPcm.buffer),
      }),
    );

    // 1. decodeAudioFileToPcm16 with transcoder: null (simulating Windows without FFmpeg)
    const pcmRes = await decodeAudioFileToPcm16(inputWav, { transcoder: null });
    assert.equal(pcmRes.sampleRate, MEETING_SAMPLE_RATE);
    assert.equal(pcmRes.pcm.length, MEETING_SAMPLE_RATE / 2);
    assert.equal(pcmRes.durationMs, 500);

    // 2. decodeAudioFileToWavFile with transcoder: null writes a valid 16kHz mono WAV on disk
    const outDecWav = path.join(tmp, 'decoded-16k.wav');
    const wavInfo = await decodeAudioFileToWavFile(inputWav, outDecWav, { transcoder: null });
    assert.equal(wavInfo.sampleRate, MEETING_SAMPLE_RATE);
    assert.equal(wavInfo.channels, 1);
    assert.equal(wavInfo.totalSamples, MEETING_SAMPLE_RATE / 2);
    assert.equal(wavInfo.durationMs, 500);

    // 3. archiveImportedAudio with transcoder: null on .wav archives as audio.wav + keeps decoded WAV
    const archiveDir = path.join(tmp, 'meeting-wav');
    const keepWav = path.join(tmp, 'keep-16k.wav');
    const archived = await archiveImportedAudio(inputWav, path.join(archiveDir, 'audio.m4a'), {
      transcoder: null,
      keepDecodedWavPath: keepWav,
    });
    assert.equal(archived.archivedFileName, 'audio.wav');
    assert.ok(archived.archivedPath && existsSync(archived.archivedPath));
    assert.ok(archived.wavInfo && archived.wavInfo.sampleRate === MEETING_SAMPLE_RATE);
    assert.deepEqual(await readdir(archiveDir), ['audio.wav']);

    // 4. copyWavAtomically leaves zero temporary files behind
    const copyDir = path.join(tmp, 'atomic-copy');
    const copiedPath = path.join(copyDir, 'audio.wav');
    const copyRes = await copyWavAtomically(outDecWav, copiedPath);
    assert.ok(copyRes.sizeBytes > 44);
    assert.deepEqual(await readdir(copyDir), ['audio.wav']);
    const copiedBytes = await readFile(copiedPath);
    assert.equal(copiedBytes.toString('ascii', 0, 4), 'RIFF');

    // 5. Non-WAV (.mp3) with transcoder: null throws clear Chinese error mentioning FFmpeg and .wav
    const fakeMp3 = path.join(tmp, 'clip.mp3');
    await writeFile(fakeMp3, Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00'));
    await assert.rejects(
      () => decodeAudioFileToPcm16(fakeMp3, { transcoder: null }),
      /FFmpeg.*\.wav/,
    );
    await assert.rejects(
      () => decodeAudioFileToWavFile(fakeMp3, path.join(tmp, 'unused.wav'), { transcoder: null }),
      /FFmpeg.*\.wav/,
    );
    await assert.rejects(
      () => archiveImportedAudio(fakeMp3, path.join(tmp, 'unused.m4a'), { transcoder: null }),
      /FFmpeg.*\.wav/,
    );
    await assert.rejects(
      () => encodePcm16ToM4a(new Int16Array(160), path.join(tmp, 'unused-enc.m4a'), MEETING_SAMPLE_RATE, { transcoder: null }),
      /FFmpeg/,
    );
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

// ── 3. Windows Microphone Permission Guard ────────────────────────────────────

test('Windows mic permission guards never call askForMediaAccess, block denied/restricted, and allow unknown/not-determined', async () => {
  const guards = [
    { name: 'meeting-service', fn: ensureMicrophonePermission },
    { name: 'follower', fn: checkFollowerMicrophonePermission },
  ];

  for (const { name, fn } of guards) {
    let askCalled = 0;
    const throwingAsk = async () => {
      askCalled += 1;
      throw new Error('askForMediaAccess is not supported on Windows');
    };

    // win32 + 'not-determined' -> allowed without calling askForMediaAccess
    const rNotDet = await fn(
      { getMediaAccessStatus: () => 'not-determined', askForMediaAccess: throwingAsk },
      'win32',
    );
    assert.equal(rNotDet.granted, true, `${name}: win32 not-determined must allow getUserMedia`);
    assert.equal(rNotDet.explicitlyDenied, false);
    assert.equal(askCalled, 0, `${name}: win32 must NEVER call askForMediaAccess`);

    // win32 + 'unknown' -> allowed without calling askForMediaAccess
    const rUnknown = await fn(
      { getMediaAccessStatus: () => 'unknown', askForMediaAccess: throwingAsk },
      'win32',
    );
    assert.equal(rUnknown.granted, true, `${name}: win32 unknown must allow getUserMedia`);
    assert.equal(askCalled, 0);

    // win32 + getMediaAccessStatus throws -> caught safely and allowed
    const rThrows = await fn(
      {
        getMediaAccessStatus: () => {
          throw new Error('COM access failure');
        },
        askForMediaAccess: throwingAsk,
      },
      'win32',
    );
    assert.equal(rThrows.granted, true, `${name}: win32 getMediaAccessStatus exception must not crash`);
    assert.equal(askCalled, 0);

    // win32 + 'denied' -> blocked explicitly without calling askForMediaAccess
    const rDenied = await fn(
      { getMediaAccessStatus: () => 'denied', askForMediaAccess: throwingAsk },
      'win32',
    );
    assert.equal(rDenied.granted, false, `${name}: win32 denied must block`);
    assert.equal(rDenied.explicitlyDenied, true);
    assert.equal(askCalled, 0);

    // win32 + 'restricted' -> blocked explicitly without calling askForMediaAccess
    const rRestricted = await fn(
      { getMediaAccessStatus: () => 'restricted', askForMediaAccess: throwingAsk },
      'win32',
    );
    assert.equal(rRestricted.granted, false, `${name}: win32 restricted must block`);
    assert.equal(rRestricted.explicitlyDenied, true);
    assert.equal(askCalled, 0);

    // darwin + 'not-determined' -> preserves macOS TCC askForMediaAccess flow
    let darwinAskCalled = 0;
    const rMac = await fn(
      {
        getMediaAccessStatus: () => 'not-determined',
        askForMediaAccess: async () => {
          darwinAskCalled += 1;
          return true;
        },
      },
      'darwin',
    );
    assert.equal(rMac.granted, true, `${name}: darwin not-determined must call askForMediaAccess`);
    assert.equal(darwinAskCalled, 1);
  }

  // Platform-aware microphone error messages
  assert.match(formatMicrophonePermissionError('darwin'), /系统设置 → 隐私与安全性 → 麦克风/);
  assert.match(formatMicrophonePermissionError('win32'), /Windows 设置 → 隐私和安全性 → 麦克风/);
  assert.match(formatFollowerMicPermissionError('darwin'), /系统设置 → 隐私与安全性 → 麦克风/);
  assert.match(formatFollowerMicPermissionError('win32'), /Windows 设置 → 隐私和安全性 → 麦克风/);
});

// ── 4. Windows SAPI PowerShell Script Builder & Safety ────────────────────────

test('buildWindowsSapiScript reads text via UTF-8 temp file, escapes quotes in paths, and rejects unsafe voices', () => {
  // Default voice (empty) omits SelectVoice and escapes single quotes in Windows usernames
  const scriptDefault = buildWindowsSapiScript({
    textFilePath: "C:\\Users\\O'Brien\\AppData\\Local\\Temp\\auro-tts.txt",
    outputWavPath: "C:\\Users\\O'Brien\\AppData\\Local\\Temp\\auro-tts.wav",
    voice: '',
  });
  assert.match(scriptDefault, /Add-Type -AssemblyName System\.Speech/);
  assert.match(scriptDefault, /System\.Speech\.Synthesis\.SpeechSynthesizer/);
  assert.match(
    scriptDefault,
    /\[System\.IO\.File\]::ReadAllText\('C:\\Users\\O''Brien\\AppData\\Local\\Temp\\auro-tts\.txt', \[System\.Text\.Encoding\]::UTF8\)/,
  );
  assert.match(
    scriptDefault,
    /\$synth\.SetOutputToWaveFile\('C:\\Users\\O''Brien\\AppData\\Local\\Temp\\auro-tts\.wav'\)/,
  );
  assert.match(scriptDefault, /\$synth\.Speak\(\$text\)/);
  assert.match(scriptDefault, /\$synth\.Dispose\(\)/);
  assert.ok(!scriptDefault.includes('SelectVoice('), 'empty voice must omit SelectVoice');

  // Valid Windows SAPI voice name generates SelectVoice
  const scriptWithVoice = buildWindowsSapiScript({
    textFilePath: 'C:\\Temp\\in.txt',
    outputWavPath: 'C:\\Temp\\out.wav',
    voice: 'Microsoft Huihui Desktop',
  });
  assert.match(scriptWithVoice, /\$synth\.SelectVoice\('Microsoft Huihui Desktop'\)/);

  // Dangerous / invalid voice names MUST be rejected before script construction
  const dangerousVoices = [
    '-o',
    "'; Start-Process calc.exe; '",
    '$(whoami)',
    'Huihui\nStart-Process calc',
    'Huihui | cmd /c dir',
    '"Microsoft Huihui Desktop"',
    'Huihui`nwhoami',
    'Huihui;Exit',
    'A'.repeat(121),
  ];
  for (const bad of dangerousVoices) {
    assert.throws(
      () => validateWindowsSapiVoice(bad),
      /无效的系统音色名称/,
      `voice "${bad}" must be rejected`,
    );
    assert.throws(
      () =>
        buildWindowsSapiScript({
          textFilePath: 'C:\\Temp\\in.txt',
          outputWavPath: 'C:\\Temp\\out.wav',
          voice: bad,
        }),
      /无效的系统音色名称/,
    );
  }

  // Path with newline injection must also be rejected
  assert.throws(
    () =>
      buildWindowsSapiScript({
        textFilePath: 'C:\\Temp\\in.txt\nStart-Process calc',
        outputWavPath: 'C:\\Temp\\out.wav',
      }),
    /无效的路径参数/,
  );

  // Platform-aware system TTS voice list
  const winVoices = listTtsVoices('system', 'win32');
  assert.ok(winVoices.some((v) => v.id === 'Microsoft Huihui Desktop'));
  const macVoices = listTtsVoices('system', 'darwin');
  assert.ok(macVoices.some((v) => v.id === 'Tingting'));
});

test('MeetingService falls back cleanly to audio.wav when no transcoder is available on Windows', async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'auro-win-mtg-wav-'));
  const prevMeetingRoot = process.env.MEETING_TEST_ROOT;
  const prevWikiRoot = process.env.WIKI_TEST_ROOT;
  const prevSettingsRoot = process.env.SETTINGS_TEST_ROOT;
  process.env.MEETING_TEST_ROOT = path.join(tmpRoot, 'meetings');
  process.env.WIKI_TEST_ROOT = path.join(tmpRoot, 'wikis');
  process.env.SETTINGS_TEST_ROOT = path.join(tmpRoot, 'settings');

  class FakeWindow extends EventEmitter {
    webContents = Object.assign(new EventEmitter(), {
      id: 99,
      mainFrame: {},
      session: { setDisplayMediaRequestHandler: () => {} },
    });
    destroyed = false;
    isDestroyed() {
      return this.destroyed;
    }
    destroy() {
      this.destroyed = true;
      this.emit('closed');
    }
    close() {
      this.destroy();
    }
  }

  const modAny = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = modAny._load;
  const svcPath = require.resolve('./meeting-service');
  const prevSvc = require.cache[svcPath];
  delete require.cache[svcPath];

  modAny._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === 'electron') {
      return {
        BrowserWindow: FakeWindow,
        systemPreferences: {
          getMediaAccessStatus: () => 'granted',
          askForMediaAccess: async () => true,
        },
        app: { getPath: () => tmpRoot },
        shell: { trashItem: async () => {} },
      };
    }
    if (request === './pages') {
      return { loadPage: async () => {} };
    }
    if (request === './meeting-audio') {
      const actual = origLoad.call(this, request, parent, isMain) as typeof import('./meeting-audio');
      return {
        ...actual,
        resolveAudioTranscoder: () => null,
        decodeAudioFileToWavFile: (input: string, out?: string, opts?: Parameters<typeof actual.decodeAudioFileToWavFile>[2]) =>
          actual.decodeAudioFileToWavFile(input, out, { ...opts, transcoder: null }),
        archiveImportedAudio: (input: string, out: string, opts?: Parameters<typeof actual.archiveImportedAudio>[2]) =>
          actual.archiveImportedAudio(input, out, { ...opts, transcoder: null }),
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    const { MeetingService } = require('./meeting-service') as typeof import('./meeting-service');
    const { WikiService } = require('./wiki-service') as typeof import('./wiki-service');
    const { loadMeeting, meetingAudioPath } = require('./meeting-store') as typeof import('./meeting-store');

    const dummyLlm = (async () => ({
      summary: { headline: 'Windows 录音测试纪要', keyPoints: ['验证 WAV 降级'], decisions: [], actionItems: [] },
      facts: [],
      questions: [],
    })) as import('./meeting-processor').MeetingLlmCaller;

    const svc = new MeetingService(
      { preload: '/fake/preload.js', page: 'listen' },
      new WikiService(),
      dummyLlm,
      async () => '这是一段 Windows 离线录音测试语音。',
      5,
    );

    const session = await svc.startRecording({ mode: 'offline', title: 'Windows 无 FFmpeg 录音' });
    assert.ok(session);
    // Feed 1.5s of audible sine wave PCM16 at 16kHz
    const tone = new Int16Array(Math.round(1.5 * MEETING_SAMPLE_RATE));
    for (let i = 0; i < tone.length; i++) {
      tone[i] = Math.round(Math.sin(i * 0.15) * 12000);
    }
    svc.onPcmChunk({ channel: 'mic', pcm: tone.buffer, sampleRate: MEETING_SAMPLE_RATE, startedAt: Date.now() });
    await svc.stopRecording();

    const deadline = Date.now() + 8000;
    let latest = await loadMeeting(session.id);
    while (Date.now() < deadline && latest && latest.status !== 'ready' && latest.status !== 'failed') {
      await new Promise((r) => setTimeout(r, 25));
      latest = await loadMeeting(session.id);
    }

    assert.ok(latest, 'session must exist after finalize');
    assert.equal(latest.status, 'ready', `expected ready, got ${latest.status}: ${latest.error}`);
    assert.equal(latest.hasAudio, true);
    assert.equal(latest.audioFileName, 'audio.wav');
    assert.match(latest.audioUrl ?? '', /audio\.wav$/);
    assert.ok(existsSync(meetingAudioPath(session.id, 'audio.wav')));
    assert.equal(latest.segments.length, 1);
    assert.equal(latest.segments[0].text, '这是一段 Windows 离线录音测试语音。');

    // Retranscribing the saved audio.wav without FFmpeg must also succeed via pure-JS WAV path
    const retried = await svc.retranscribe(session.id);
    assert.ok(retried);
    assert.equal(retried.status, 'ready');
    assert.equal(retried.audioFileName, 'audio.wav');
  } finally {
    modAny._load = origLoad;
    if (prevSvc) require.cache[svcPath] = prevSvc;
    else delete require.cache[svcPath];
    if (prevMeetingRoot === undefined) delete process.env.MEETING_TEST_ROOT;
    else process.env.MEETING_TEST_ROOT = prevMeetingRoot;
    if (prevWikiRoot === undefined) delete process.env.WIKI_TEST_ROOT;
    else process.env.WIKI_TEST_ROOT = prevWikiRoot;
    if (prevSettingsRoot === undefined) delete process.env.SETTINGS_TEST_ROOT;
    else process.env.SETTINGS_TEST_ROOT = prevSettingsRoot;
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

// ── 5. P1 #3: Retranscribe empty-string & partial-failure preservation ───────

function makeMonoSpeechPcm(seconds: number, sampleRate = MEETING_SAMPLE_RATE): Int16Array {
  const n = Math.floor(seconds * sampleRate);
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = Math.round(Math.sin(i * 0.14) * 11000);
  }
  return out;
}

async function withIsolatedMeetingWikiEnv(
  prefix: string,
  fn: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  const keys = [
    'MEETING_TEST_ROOT',
    'WIKI_TEST_ROOT',
    'SETTINGS_TEST_ROOT',
    'GEMINI_API_KEY',
    'OPENAI_API_KEY',
    'ANTHROPIC_API_KEY',
  ] as const;
  const prev = new Map<string, string | undefined>();
  for (const k of keys) prev.set(k, process.env[k]);
  process.env.MEETING_TEST_ROOT = path.join(dir, 'meetings');
  process.env.WIKI_TEST_ROOT = path.join(dir, 'wikis');
  process.env.SETTINGS_TEST_ROOT = path.join(dir, 'settings');
  delete process.env.GEMINI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  try {
    await fn(dir);
  } finally {
    for (const [k, v] of prev.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await rm(dir, { recursive: true, force: true });
  }
}

test('P1 #3: full retranscribe preserves previous transcript & stars on all-empty ASR and on partial failure', async () => {
  await withIsolatedMeetingWikiEnv('auro-p1-3-retrans-', async () => {
    const dummyLlm = (async () => ({
      summary: { headline: '纪要', keyPoints: [], decisions: [], actionItems: [] },
      facts: [],
      questions: [],
    })) as import('./meeting-processor').MeetingLlmCaller;

    // 3a. All-empty ASR output must NOT wipe existing segments or mark status ready
    const emptySvc = new MeetingService(
      { preload: '', page: 'prep' },
      new WikiService(),
      dummyLlm,
      async () => '   ',
      5,
    );
    const sEmpty = await createMeeting({ title: '空识别保护测试', mode: 'offline' });
    const wav3s = encodeWav(makeMonoSpeechPcm(3).buffer as ArrayBuffer, MEETING_SAMPLE_RATE);
    await writeFile(meetingAudioPath(sEmpty.id, 'audio.wav'), wav3s);
    sEmpty.hasAudio = true;
    sEmpty.audioFileName = 'audio.wav';
    sEmpty.durationMs = 3000;
    sEmpty.status = 'ready';
    sEmpty.segments = [
      {
        id: 'seg_orig_empty',
        speaker: 'room',
        startMs: 0,
        endMs: 2900,
        text: '原有完整会议记录绝不可被空转写抹除。',
        starred: true,
      },
    ];
    await saveMeeting(sEmpty);

    const afterEmpty = await emptySvc.retranscribe(sEmpty.id, { onlyFailed: false });
    assert.ok(afterEmpty);
    assert.equal(afterEmpty.status, 'failed');
    assert.equal(afterEmpty.segments.length, 1);
    assert.equal(afterEmpty.segments[0].id, 'seg_orig_empty');
    assert.equal(afterEmpty.segments[0].text, '原有完整会议记录绝不可被空转写抹除。');
    assert.equal(afterEmpty.segments[0].starred, true);
    assert.match(afterEmpty.error ?? '', /已保留原有转写记录/);

    // 3b. Partial failure (slice 1 succeeds, slice 2 fails) must keep new slice 1 + inherited star
    //     AND preserve old slice 2 + its star from previousSegments in chronological order
    const speech1 = makeMonoSpeechPcm(28);
    const gap = new Int16Array(Math.round(1.5 * MEETING_SAMPLE_RATE));
    const speech2 = makeMonoSpeechPcm(26);
    const combined = new Int16Array(speech1.length + gap.length + speech2.length);
    combined.set(speech1, 0);
    combined.set(gap, speech1.length);
    combined.set(speech2, speech1.length + gap.length);

    let callCount = 0;
    const partialSvc = new MeetingService(
      { preload: '', page: 'prep' },
      new WikiService(),
      dummyLlm,
      async () => {
        callCount += 1;
        if (callCount === 1) {
          return '前半段最新转写内容。';
        }
        throw new Error('503 Service Unavailable');
      },
      5,
    );

    const sPartial = await createMeeting({ title: '部分失败保护测试', mode: 'offline' });
    await writeFile(
      meetingAudioPath(sPartial.id, 'audio.wav'),
      encodeWav(combined.buffer as ArrayBuffer, MEETING_SAMPLE_RATE),
    );
    sPartial.hasAudio = true;
    sPartial.audioFileName = 'audio.wav';
    sPartial.durationMs = Math.round((combined.length / MEETING_SAMPLE_RATE) * 1000);
    sPartial.status = 'ready';
    sPartial.segments = [
      {
        id: 'seg_old_1',
        speaker: 'room',
        startMs: 0,
        endMs: 28_000,
        text: '旧前半段内容。',
        starred: true,
      },
      {
        id: 'seg_old_2',
        speaker: 'room',
        startMs: 29_500,
        endMs: 55_500,
        text: '旧后半段重要结论必须保留。',
        starred: true,
      },
    ];
    await saveMeeting(sPartial);

    const afterPartial = await partialSvc.retranscribe(sPartial.id, { onlyFailed: false });
    assert.ok(afterPartial);
    assert.equal(afterPartial.status, 'failed');
    assert.ok(afterPartial.failedRanges && afterPartial.failedRanges.length >= 1);
    assert.equal(afterPartial.segments.length, 2, 'must retain both succeeded first half and preserved second half');
    assert.equal(afterPartial.segments[0].text, '前半段最新转写内容。');
    assert.equal(afterPartial.segments[0].starred, true, 'newly transcribed slice must inherit star from overlapped previous segment');
    assert.equal(afterPartial.segments[1].id, 'seg_old_2');
    assert.equal(afterPartial.segments[1].text, '旧后半段重要结论必须保留。');
    assert.equal(afterPartial.segments[1].starred, true, 'preserved failed-range segment must keep its star');
  });
});

// ── 6. P1 #4: Meeting Archive Read Failure Must Not Wipe History ─────────────

test('P1 #4: commitMeetingMemories aborts cleanly without overwriting or deleting history when existing archive is unreadable', async () => {
  await withIsolatedMeetingWikiEnv('auro-p1-4-archive-', async () => {
    const wikiService = new WikiService();
    const wiki = await wikiService.create({ name: '归档保护专项' });

    const firstRes = await wikiService.commitMeetingMemories(wiki.id, {
      meetingId: 'mtg_hist_001',
      meetingTitle: '核心方案评审',
      meetingDate: '2026-12-22',
      facts: [
        {
          id: 'fact_hist_1',
          targetSlug: 'facts-and-metrics',
          title: '一期验收节点',
          content: '第一批确认记忆：一期验收节点为 Q2 末',
        },
      ],
      questions: [],
    });
    assert.equal(firstRes.factCount, 1);

    const afterFirst = await loadWiki(wiki.id);
    assert.ok(afterFirst);
    const entry = afterFirst.rawSources.find((r) => r.id === 'mtg-mtg_hist_001');
    assert.ok(entry?.relPath);
    const fullArchivePath = resolveWikiRawFilePath(wiki.id, entry.relPath);
    assert.ok(fullArchivePath && existsSync(fullArchivePath));
    const originalContent = await readWikiRawFile(wiki.id, entry.relPath);
    assert.match(originalContent, /第一批确认记忆/);

    // Simulate unreadable archive file on disk (e.g. permission denied / I/O read failure)
    await chmod(fullArchivePath, 0o000);
    try {
      await assert.rejects(
        () =>
          wikiService.commitMeetingMemories(wiki.id, {
            meetingId: 'mtg_hist_001',
            meetingTitle: '核心方案评审',
            meetingDate: '2026-12-22',
            facts: [
              {
                id: 'fact_hist_2',
                targetSlug: 'facts-and-metrics',
                title: '二期预算',
                content: '第二批确认记忆：二期预算 80 万',
              },
            ],
            questions: [],
          }),
        /读取已有会议归档文件失败/,
      );
    } finally {
      await chmod(fullArchivePath, 0o600);
    }

    // Existing archive file MUST still exist on disk with original history intact
    assert.ok(existsSync(fullArchivePath), 'original archive file must not be deleted');
    const intactContent = await readWikiRawFile(wiki.id, entry.relPath);
    assert.equal(intactContent, originalContent, 'original archive history must remain 100% untouched');
    const reloadedWiki = await loadWiki(wiki.id);
    assert.equal(reloadedWiki?.rawSources.filter((r) => r.id === 'mtg-mtg_hist_001').length, 1);
  });
});

// ── 7. P2 #7: Same-Slug Multi-Fact Verification ──────────────────────────────

test('P2 #7: commitMeetingFactsIntoWiki verifies each same-slug fact individually so omitted facts stay pending', async () => {
  await withIsolatedMeetingWikiEnv('auro-p2-7-same-slug-', async () => {
    const makeWiki = (): WikiDetail => ({
      id: 'wiki_p2_7',
      name: '同页多事实校验',
      description: '',
      accentColor: '#1a56c2',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      pages: [
        { slug: 'stance-and-redlines', title: '立场与底线红线', summary: '', updatedAt: new Date().toISOString(), markdown: '' },
        { slug: 'facts-and-metrics', title: '核心数据与事实', summary: '', updatedAt: new Date().toISOString(), markdown: '# 核心数据与事实\n' },
        { slug: 'product-and-tech', title: '产品与技术架构', summary: '', updatedAt: new Date().toISOString(), markdown: '' },
        { slug: 'objections-and-comp', title: '竞品与异议拆解', summary: '', updatedAt: new Date().toISOString(), markdown: '' },
      ],
      rawSources: [],
      qaItems: [],
      conflicts: [],
      chatMessages: [],
      chatSessions: [],
      activeChatSessionId: '',
      logTail: '',
    });

    const partialLlm: WikiLlmCaller = async () =>
      ({
        summary: '仅写入一条并发指标',
        factCount: 1,
        pageUpdates: [
          {
            slug: 'facts-and-metrics',
            markdown: '# 核心数据与事实\n\n- 系统峰值处理能力达 5000 QPS [来源: 会议记录 2026-12-22 架构会]\n',
          },
        ],
        conflicts: [],
      }) as never;

    const wiki = makeWiki();
    const res = await commitMeetingFactsIntoWiki(
      wiki,
      '会议记录 2026-12-22 架构会',
      [
        {
          id: 'f_written',
          targetSlug: 'facts-and-metrics',
          title: '并发峰值',
          content: '系统支持高并发峰值达到 5000 QPS',
        },
        {
          id: 'f_omitted',
          targetSlug: 'facts-and-metrics',
          title: '私有化报价',
          content: '单院私有化标准报价为 120 万元',
        },
      ],
      partialLlm,
    );

    assert.deepEqual(res.appliedFactIds, ['f_written'], 'only the fact actually written into the page may be marked applied');
    assert.equal(res.factCount, 1);
    assert.equal(res.skippedCount, 1);

    // When LLM legitimately paraphrases BOTH same-slug facts, both must be credited
    const bothParaphrasedLlm: WikiLlmCaller = async () =>
      ({
        summary: '写入两条事实',
        factCount: 2,
        pageUpdates: [
          {
            slug: 'facts-and-metrics',
            markdown: [
              '# 核心数据与事实',
              '',
              '- 系统峰值处理能力达 5000 QPS [来源: 会议记录 2026-12-22 架构会]',
              '- 单院私有化部署定价 120 万元 [来源: 会议记录 2026-12-22 架构会]',
            ].join('\n'),
          },
        ],
        conflicts: [],
      }) as never;

    const wiki2 = makeWiki();
    const resBoth = await commitMeetingFactsIntoWiki(
      wiki2,
      '会议记录 2026-12-22 架构会',
      [
        {
          id: 'f_written',
          targetSlug: 'facts-and-metrics',
          title: '并发峰值',
          content: '系统支持高并发峰值达到 5000 QPS',
        },
        {
          id: 'f_second',
          targetSlug: 'facts-and-metrics',
          title: '私有化报价',
          content: '单院私有化标准报价为 120 万元',
        },
      ],
      bothParaphrasedLlm,
    );
    assert.deepEqual(resBoth.appliedFactIds, ['f_written', 'f_second']);
    assert.equal(resBoth.skippedCount, 0);
  });
});

// ── 8. P2 #10: Stance Page Cap Preserves Conflict Instead of Truncating ──────

test('P2 #10: applyConflictResolution refuses to truncate adopted claim on full stance-and-redlines page and keeps conflict intact', async () => {
  await withIsolatedMeetingWikiEnv('auro-p2-10-stance-cap-', async () => {
    const header = '# 立场与底线红线\n\n';
    const fillerLine = '- 核心红线条款：严禁在任何对外场合承诺未经过法务审批的免费定制开发条款 [来源: 商务红线手册]\n';
    let fullStance = header;
    while (fullStance.length + fillerLine.length <= STANCE_MAX_CHARS - 20) {
      fullStance += fillerLine;
    }
    fullStance = fullStance.trimEnd();
    assert.ok(fullStance.length >= STANCE_MAX_CHARS - 100 && fullStance.length <= STANCE_MAX_CHARS);

    const makeFullStanceWiki = (): WikiDetail => ({
      id: 'wiki_stance_cap',
      name: '红线页上限保护测试',
      description: '',
      accentColor: '#1a56c2',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      pages: [
        { slug: 'stance-and-redlines', title: '立场与底线红线', summary: '', updatedAt: new Date().toISOString(), markdown: fullStance },
        { slug: 'facts-and-metrics', title: '核心数据与事实', summary: '', updatedAt: new Date().toISOString(), markdown: '' },
        { slug: 'product-and-tech', title: '产品与技术架构', summary: '', updatedAt: new Date().toISOString(), markdown: '' },
        { slug: 'objections-and-comp', title: '竞品与异议拆解', summary: '', updatedAt: new Date().toISOString(), markdown: '' },
      ],
      rawSources: [],
      qaItems: [],
      conflicts: [
        {
          id: 'cf_stance_full',
          pageSlug: 'stance-and-redlines',
          topic: '最低折扣红线',
          existingClaim: '软件许可最低 8 折',
          existingSource: '旧版商务红线',
          incomingClaim: '战略标杆客户经 VP 审批后最低可至 7.5 折，绝不接受低于 7.5 折',
          incomingSource: '2026 Q4 最新商务授权',
          createdAt: new Date().toISOString(),
        },
      ],
      chatMessages: [],
      chatSessions: [],
      activeChatSessionId: '',
      logTail: '',
    });

    // 1. Offline / deterministic fallback: must reject, keep conflict, leave page intact
    const wikiOffline = makeFullStanceWiki();
    await assert.rejects(
      () => applyConflictResolution(wikiOffline, 'cf_stance_full', 'adopt'),
      /立场与底线红线/,
    );
    assert.equal(wikiOffline.conflicts.length, 1, 'conflict must stay in wiki.conflicts when stance page is full');
    assert.equal(wikiOffline.pages[0].markdown, fullStance, 'stance page must stay untouched');

    // 2. LLM returning overflowing markdown where incomingClaim falls past STANCE_MAX_CHARS: must reject & keep conflict
    const wikiLlmOverflow = makeFullStanceWiki();
    const overflowingLlm: WikiLlmCaller = async () =>
      ({
        markdown: `${fullStance}\n\n- **最低折扣红线**：战略标杆客户经 VP 审批后最低可至 7.5 折，绝不接受低于 7.5 折 [来源: 2026 Q4 最新商务授权]`,
      }) as never;
    await assert.rejects(
      () => applyConflictResolution(wikiLlmOverflow, 'cf_stance_full', 'adopt', overflowingLlm),
      /立场与底线红线/,
    );
    assert.equal(wikiLlmOverflow.conflicts.length, 1, 'conflict must stay in wiki.conflicts when LLM output overflows cap');
    assert.equal(wikiLlmOverflow.pages[0].markdown, fullStance);

    // 3. LLM returning a properly condensed <= STANCE_MAX_CHARS page containing incomingClaim: succeeds & removes conflict
    const wikiLlmFit = makeFullStanceWiki();
    const condensedMarkdown = `${fullStance.slice(0, 1900).trimEnd()}\n- **最低折扣红线**：战略标杆客户经 VP 审批后最低可至 7.5 折，绝不接受低于 7.5 折 [来源: 2026 Q4 最新商务授权]`;
    const fittingLlm: WikiLlmCaller = async () => ({ markdown: condensedMarkdown }) as never;
    const resolved = await applyConflictResolution(wikiLlmFit, 'cf_stance_full', 'adopt', fittingLlm);
    assert.ok(resolved);
    assert.equal(wikiLlmFit.conflicts.length, 0, 'conflict should be removed once adopted claim lands intact');
    assert.match(wikiLlmFit.pages[0].markdown, /7\.5 折/);
  });
});
