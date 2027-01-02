import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import Module from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  checkFollowerMicrophonePermission,
  formatFollowerMicPermissionError,
} from './follower';
import {
  archiveImportedAudio,
  copyWavAtomically,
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
} from './meeting-service';
import {
  buildWindowsSapiEnvInvocation,
  clearTtsMemoryCache,
  listTtsVoices,
  sniffAudioMimeType,
  synthesizeScriptSpeech,
  validateWindowsSapiVoice,
  WINDOWS_SAPI_ENV_KEYS,
} from './tts-service';

const REPO_ROOT = path.resolve(__dirname, '..');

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
    fmt.writeUInt16LE(22, 16);
    fmt.writeUInt16LE(bits, 18);
    fmt.writeUInt32LE(opts.channels === 2 ? 3 : 4, 20);
    fmt.writeUInt16LE(audioFormat, 24);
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
  const macRes = resolveAudioTranscoder({
    platform: 'darwin',
    env: { FFMPEG_PATH: '/opt/homebrew/bin/ffmpeg' },
    resourcesPath: '',
    fileExists: (p) => p === '/usr/bin/afconvert' || p === '/opt/homebrew/bin/ffmpeg',
  });
  assert.deepEqual(macRes, { kind: 'afconvert', bin: '/usr/bin/afconvert' });

  const winEnv = resolveAudioTranscoder({
    platform: 'win32',
    env: { FFMPEG_PATH: '"C:\\Tools\\ffmpeg\\bin\\ffmpeg.exe"', PATH: 'C:\\Windows\\System32' },
    resourcesPath: 'C:\\Program Files\\Auro\\resources',
    fileExists: (p) => p === 'C:\\Tools\\ffmpeg\\bin\\ffmpeg.exe',
  });
  assert.deepEqual(winEnv, { kind: 'ffmpeg', bin: 'C:\\Tools\\ffmpeg\\bin\\ffmpeg.exe' });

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

  const decMono = decodeWavBufferToPcm16(wavBuf);
  assert.equal(decMono.sampleRate, MEETING_SAMPLE_RATE);
  assert.equal(decMono.channels, 1);
  assert.equal(decMono.pcm.length, MEETING_SAMPLE_RATE);
  assert.equal(decMono.durationMs, 1000);
  const rms = computeRms(decMono.pcm);
  assert.ok(rms > 0.24 && rms < 0.32, `expected ~0.28 RMS for 0.4-amp sine, got ${rms}`);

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
  assert.equal(decStereo.pcm[1000 * 2], 12000);
  assert.equal(decStereo.pcm[1000 * 2 + 1], -4000);

  const decMix = decodeWavBufferToPcm16(asymWav, { preserveStereo: false });
  assert.equal(decMix.channels, 1);
  assert.equal(decMix.pcm[1000], 4000);

  const lowRate = new Int16Array(8000).fill(6000);
  const up = resamplePcm16(lowRate, 8000, 1, MEETING_SAMPLE_RATE, 1);
  assert.equal(up.length, MEETING_SAMPLE_RATE);
  assert.equal(up[500], 6000);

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

    const outDecWav = path.join(tmp, 'decoded-16k.wav');
    const wavInfo = await decodeAudioFileToWavFile(inputWav, outDecWav, { transcoder: null });
    assert.equal(wavInfo.sampleRate, MEETING_SAMPLE_RATE);
    assert.equal(wavInfo.channels, 1);
    assert.equal(wavInfo.totalSamples, MEETING_SAMPLE_RATE / 2);
    assert.equal(wavInfo.durationMs, 500);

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

    const copyDir = path.join(tmp, 'atomic-copy');
    const copiedPath = path.join(copyDir, 'audio.wav');
    const copyRes = await copyWavAtomically(outDecWav, copiedPath);
    assert.ok(copyRes.sizeBytes > 44);
    assert.deepEqual(await readdir(copyDir), ['audio.wav']);
    const copiedBytes = await readFile(copiedPath);
    assert.equal(copiedBytes.toString('ascii', 0, 4), 'RIFF');

    const fakeMp3 = path.join(tmp, 'clip.mp3');
    await writeFile(fakeMp3, Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00'));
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

    const rNotDet = await fn(
      { getMediaAccessStatus: () => 'not-determined', askForMediaAccess: throwingAsk },
      'win32',
    );
    assert.equal(rNotDet.granted, true, `${name}: win32 not-determined must allow getUserMedia`);
    assert.equal(rNotDet.explicitlyDenied, false);
    assert.equal(askCalled, 0, `${name}: win32 must NEVER call askForMediaAccess`);

    const rUnknown = await fn(
      { getMediaAccessStatus: () => 'unknown', askForMediaAccess: throwingAsk },
      'win32',
    );
    assert.equal(rUnknown.granted, true, `${name}: win32 unknown must allow getUserMedia`);
    assert.equal(askCalled, 0);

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

    const rDenied = await fn(
      { getMediaAccessStatus: () => 'denied', askForMediaAccess: throwingAsk },
      'win32',
    );
    assert.equal(rDenied.granted, false, `${name}: win32 denied must block`);
    assert.equal(rDenied.explicitlyDenied, true);
    assert.equal(askCalled, 0);

    const rRestricted = await fn(
      { getMediaAccessStatus: () => 'restricted', askForMediaAccess: throwingAsk },
      'win32',
    );
    assert.equal(rRestricted.granted, false, `${name}: win32 restricted must block`);
    assert.equal(rRestricted.explicitlyDenied, true);
    assert.equal(askCalled, 0);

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

  assert.match(formatMicrophonePermissionError('darwin'), /系统设置 → 隐私与安全性 → 麦克风/);
  assert.match(formatMicrophonePermissionError('win32'), /Windows 设置 → 隐私和安全性 → 麦克风/);
  assert.match(formatFollowerMicPermissionError('darwin'), /系统设置 → 隐私与安全性 → 麦克风/);
  assert.match(formatFollowerMicPermissionError('win32'), /Windows 设置 → 隐私和安全性 → 麦克风/);
});

// ── 4. Windows SAPI Env-Var Invocation, Voice Validation & TTS Chunking ──────

test('buildWindowsSapiEnvInvocation passes paths/voice via env vars without script interpolation and rejects unsafe voices/paths', () => {
  const quotePathTxt = "C:\\Users\\O'Brien\u2019s\\AppData\\Local\\Temp\\auro-tts.txt";
  const quotePathWav = "C:\\Users\\O'Brien\u2019s\\AppData\\Local\\Temp\\auro-tts.wav";
  const invDefault = buildWindowsSapiEnvInvocation({
    textFilePath: quotePathTxt,
    outputWavPath: quotePathWav,
    voice: '',
  });
  assert.match(invDefault.script, /Add-Type -AssemblyName System\.Speech/);
  assert.match(invDefault.script, new RegExp(`\\$env:${WINDOWS_SAPI_ENV_KEYS.textPath}`));
  assert.match(invDefault.script, new RegExp(`\\$env:${WINDOWS_SAPI_ENV_KEYS.wavPath}`));
  assert.ok(!invDefault.script.includes("O'Brien"), 'file paths must never be interpolated into PowerShell script');
  assert.ok(!invDefault.script.includes('SelectVoice('), 'empty voice must omit SelectVoice');
  assert.equal(invDefault.env[WINDOWS_SAPI_ENV_KEYS.textPath], quotePathTxt);
  assert.equal(invDefault.env[WINDOWS_SAPI_ENV_KEYS.wavPath], quotePathWav);
  assert.equal(invDefault.env[WINDOWS_SAPI_ENV_KEYS.voice], '');

  const invWithVoice = buildWindowsSapiEnvInvocation({
    textFilePath: 'C:\\Temp\\in.txt',
    outputWavPath: 'C:\\Temp\\out.wav',
    voice: 'Microsoft Huihui Desktop',
  });
  assert.match(invWithVoice.script, new RegExp(`\\$synth\\.SelectVoice\\(\\$env:${WINDOWS_SAPI_ENV_KEYS.voice}\\)`));
  assert.equal(invWithVoice.env[WINDOWS_SAPI_ENV_KEYS.voice], 'Microsoft Huihui Desktop');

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
    assert.throws(() => validateWindowsSapiVoice(bad), /无效的系统音色名称/, `voice "${bad}" must be rejected`);
    assert.throws(
      () =>
        buildWindowsSapiEnvInvocation({
          textFilePath: 'C:\\Temp\\in.txt',
          outputWavPath: 'C:\\Temp\\out.wav',
          voice: bad,
        }),
      /无效的系统音色名称/,
    );
  }

  assert.throws(
    () =>
      buildWindowsSapiEnvInvocation({
        textFilePath: 'C:\\Temp\\in.txt\nStart-Process calc',
        outputWavPath: 'C:\\Temp\\out.wav',
      }),
    /无效的路径参数/,
  );

  const winVoices = listTtsVoices('system', 'win32');
  assert.ok(winVoices.some((v) => v.id === 'Microsoft Huihui Desktop'));
  const macVoices = listTtsVoices('system', 'darwin');
  assert.ok(macVoices.some((v) => v.id === 'Tingting'));
});

test('P2-17: TTS sniffs magic-byte MIME, enforces 32MB download cap, and chunks OpenAI TTS > 3800 chars', async () => {
  clearTtsMemoryCache();

  const fakeMp3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(128, 0x11)]);
  const fakeWav = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE'), Buffer.alloc(128)]);
  assert.equal(sniffAudioMimeType(fakeMp3, 'application/octet-stream'), 'audio/mpeg');
  assert.equal(sniffAudioMimeType(fakeWav, 'binary/octet-stream'), 'audio/wav');

  const qwenRes = await synthesizeScriptSpeech(
    {
      text: '测试百炼流式音频魔数识别。',
      provider: 'qwen',
      baseUrl: 'https://dashscope.aliyuncs.com',
      model: 'qwen3-tts-flash',
      voice: 'Cherry',
      apiKey: 'sk-qwen-test',
    },
    {
      skipCache: true,
      fetchImpl: (async (url: unknown) => {
        if (String(url).includes('multimodal-generation')) {
          return new Response(JSON.stringify({ output: { audio: { url: 'https://oss.example.test/out.bin' } } }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(fakeMp3, {
          status: 200,
          headers: { 'content-type': 'application/octet-stream' },
        });
      }) as typeof fetch,
    },
  );
  assert.equal(qwenRes.mimeType, 'audio/mpeg');

  await assert.rejects(
    () =>
      synthesizeScriptSpeech(
        {
          text: '测试超限音频拦截。',
          provider: 'qwen',
          baseUrl: 'https://dashscope.aliyuncs.com',
          model: 'qwen3-tts-flash',
          voice: 'Cherry',
          apiKey: 'sk-qwen-test',
        },
        {
          skipCache: true,
          fetchImpl: (async (url: unknown) => {
            if (String(url).includes('multimodal-generation')) {
              return new Response(JSON.stringify({ output: { audio: { url: 'https://oss.example.test/huge.bin' } } }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              });
            }
            return new Response(Buffer.alloc(16), {
              status: 200,
              headers: { 'content-type': 'audio/wav', 'content-length': String(40 * 1024 * 1024) },
            });
          }) as typeof fetch,
        },
      ),
    /32 MB/,
  );

  const longText = '这是一段用于测试 OpenAI 语音合成自动分段的长讲稿内容，包含完整标点。'.repeat(140);
  assert.ok(longText.length > 4000);
  const receivedInputs: string[] = [];
  const openAiRes = await synthesizeScriptSpeech(
    {
      text: longText,
      provider: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini-tts',
      voice: 'coral',
      apiKey: 'sk-openai-test',
    },
    {
      skipCache: true,
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body || '{}')) as { input: string };
        receivedInputs.push(body.input);
        return new Response(fakeMp3, {
          status: 200,
          headers: { 'content-type': 'audio/mpeg' },
        });
      }) as typeof fetch,
    },
  );
  assert.ok(receivedInputs.length >= 2, `expected >= 2 chunks for ${longText.length} chars, got ${receivedInputs.length}`);
  assert.ok(receivedInputs.every((seg) => seg.length <= 3800));
  assert.equal(openAiRes.mimeType, 'audio/mpeg');
  const decodedBytes = Buffer.from(openAiRes.audioDataUrl.split(',')[1] || '', 'base64').length;
  assert.equal(decodedBytes, fakeMp3.length * receivedInputs.length);
});

// ── 5. Windows Meeting WAV Fallback & NSIS Packaging Escaping ────────────────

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

test('P2-5: package-win.mjs escapeNsisStr escapes $ to $$ and renderNsisScript preserves literal $ safely', async () => {
  const importEsm = new Function('u', 'return import(u)') as (u: string) => Promise<unknown>;
  const winPkgMod = (await importEsm(pathToFileURL(path.join(REPO_ROOT, 'scripts/package-win.mjs')).href)) as {
    escapeNsisStr: (value: string) => string;
    renderNsisScript: (opts: {
      productName: string;
      version: string;
      description: string;
      sourceDir: string;
      outputExe: string;
      installedFiles?: string[];
      installedDirs?: string[];
    }) => string;
  };

  assert.equal(winPkgMod.escapeNsisStr('a$b'), 'a$$b');
  assert.equal(winPkgMod.escapeNsisStr('$INSTDIR\\$TEMP'), '$$INSTDIR\\$$TEMP');
  assert.equal(winPkgMod.escapeNsisStr('price "$99"'), 'price $\\"$$99$\\"');

  const nsi = winPkgMod.renderNsisScript({
    productName: 'Auro',
    version: '0.1.1',
    description: 'Costs $0 — "$free"',
    sourceDir: '/tmp/build$dir/Auro-win32-x64',
    outputExe: '/tmp/out$dir/Auro-Setup.exe',
    installedFiles: ['file$1.dll'],
    installedDirs: ['dir$a'],
  });
  assert.match(nsi, /!define APP_DESC "Costs \$\$0 — \$\\"\$\$free\$\\""/);
  assert.match(nsi, /OutFile "\/tmp\/out\$\$dir\/Auro-Setup\.exe"/);
  assert.match(nsi, /File \/r "\/tmp\/build\$\$dir\/Auro-win32-x64\/\*"/);
  assert.match(nsi, /Delete "\$INSTDIR\\file\$\$1\.dll"/);
  assert.match(nsi, /RMDir \/r "\$INSTDIR\\dir\$\$a"/);
});
