import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import Module from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import {
  decodeAudioFileToWavFile,
  encodePcm16ToM4a,
  inspectWavFile,
  MEETING_SAMPLE_RATE,
  mixRawPcmFilesToWav,
  parseWavPcmData,
  readPcmSliceRange,
  scanPcmFileSliceRanges,
} from './meeting-audio';
import { encodeWav } from './transcriber';

function makeTone(seconds: number, amplitude = 0.25, freqHz = 440, sampleRate = MEETING_SAMPLE_RATE): Int16Array {
  const n = Math.round(seconds * sampleRate);
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = Math.round(Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * amplitude * 32767);
  }
  return out;
}

function concatPcm(...parts: Int16Array[]): Int16Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Int16Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

test('parseWavPcmData skips macOS afconvert FLLR chunks cleanly and falls back to MEETING_SAMPLE_RATE when sampleRate is 0', () => {
  const fmt = Buffer.alloc(16);
  fmt.writeUInt16LE(1, 0); // PCM
  fmt.writeUInt16LE(1, 2); // mono
  fmt.writeUInt32LE(16000, 4); // sampleRate
  const fllr = Buffer.alloc(24, 0xaa);
  const pcmBytes = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);

  const chunk = (id: string, body: Buffer) => {
    const hdr = Buffer.alloc(8);
    hdr.write(id, 0, 'ascii');
    hdr.writeUInt32LE(body.length, 4);
    return Buffer.concat([hdr, body]);
  };
  const body = Buffer.concat([chunk('fmt ', fmt), chunk('FLLR', fllr), chunk('data', pcmBytes)]);
  const riff = Buffer.alloc(12);
  riff.write('RIFF', 0, 'ascii');
  riff.writeUInt32LE(4 + body.length, 4);
  riff.write('WAVE', 8, 'ascii');
  const wav = Buffer.concat([riff, body]);

  const parsed = parseWavPcmData(wav);
  assert.equal(parsed.sampleRate, 16000);
  assert.deepEqual(parsed.data, pcmBytes);

  // Corrupt fmt sampleRate at offset 24 to 0 -> falls back to MEETING_SAMPLE_RATE
  const zeroRateWav = encodeWav(new Int16Array([100, -100, 200, -200]).buffer, 16000);
  zeroRateWav.writeUInt32LE(0, 24);
  const parsedFallback = parseWavPcmData(zeroRateWav);
  assert.equal(parsedFallback.sampleRate, MEETING_SAMPLE_RATE);
  assert.equal(parsedFallback.data.byteLength, 8);
});

test('mixRawPcmFilesToWav soft-clips uneven tracks without overflow, pads timing offsets, and aligns tracks > 2 minutes apart', async () => {
  await withTempDir('aside-mtg-mix-', async (dir) => {
    // 1. Uneven tracks with loud clipping zone & quiet tail
    const loudA = new Int16Array(100).fill(30000);
    const loudB = new Int16Array(150).fill(30000);
    loudB.fill(15000, 100);
    const micClip = path.join(dir, 'clip-mic.pcm');
    const remClip = path.join(dir, 'clip-rem.pcm');
    const outClip = path.join(dir, 'clip-out.wav');
    await writeFile(micClip, Buffer.from(loudA.buffer));
    await writeFile(remClip, Buffer.from(loudB.buffer));

    const clipInfo = await mixRawPcmFilesToWav({
      micPath: micClip,
      remotePath: remClip,
      outWavPath: outClip,
      sampleRate: MEETING_SAMPLE_RATE,
    });
    assert.ok(clipInfo);
    assert.equal(clipInfo.totalSamples, 150);
    const clipBytes = await readPcmSliceRange(clipInfo, 0, clipInfo.totalSamples);
    const clipSamples = new Int16Array(clipBytes.buffer, clipBytes.byteOffset, clipBytes.byteLength / 2);
    assert.ok(clipSamples[0] > 28000 && clipSamples[0] <= 32767, 'loud sum must soft-clip without wrapping negative');
    assert.equal(clipSamples[120], 15000, 'tail below soft-clip knee preserves track cleanly');

    // 2. 500ms track start offset pads delayed track cleanly
    const micTone = makeTone(1.0, 0.3, 330);
    const remTone = makeTone(1.2, 0.3, 660);
    const micOff = path.join(dir, 'off-mic.pcm');
    const remOff = path.join(dir, 'off-rem.pcm');
    const outOff = path.join(dir, 'off-out.wav');
    await writeFile(micOff, Buffer.from(micTone.buffer));
    await writeFile(remOff, Buffer.from(remTone.buffer));

    const offInfo = await mixRawPcmFilesToWav({
      micPath: micOff,
      remotePath: remOff,
      micStartMs: 1500,
      remoteStartMs: 1000,
      outWavPath: outOff,
      sampleRate: MEETING_SAMPLE_RATE,
    });
    assert.ok(offInfo);
    const expectedSamples = Math.max(Math.round(0.5 * MEETING_SAMPLE_RATE) + micTone.length, remTone.length);
    assert.equal(offInfo.totalSamples, expectedSamples);
    const inspected = await inspectWavFile(outOff);
    assert.equal(inspected.dataOffset, 44);
    assert.equal(inspected.totalSamples, expectedSamples);
    const firstChunk = await readPcmSliceRange(inspected, 0, 100);
    const firstInt16 = new Int16Array(firstChunk.buffer, firstChunk.byteOffset, firstChunk.byteLength / 2);
    assert.deepEqual(firstInt16, remTone.subarray(0, 100), 'first 500ms before mic starts must contain pure remote track');

    // 3. P1-22: 3-minute (180s > old 120s cap) track alignment padding up to 4h
    const shortTrack = Buffer.alloc(1600 * 2);
    shortTrack.writeInt16LE(1000, 0);
    const alignMic = path.join(dir, 'align-mic.pcm');
    const alignRem = path.join(dir, 'align-rem.pcm');
    const alignWav = path.join(dir, 'align-out.wav');
    await writeFile(alignMic, shortTrack);
    await writeFile(alignRem, shortTrack);

    const t0 = 1_700_000_000_000;
    const alignInfo = await mixRawPcmFilesToWav({
      micPath: alignMic,
      remotePath: alignRem,
      micStartMs: t0,
      remoteStartMs: t0 + 180_000,
      outWavPath: alignWav,
      sampleRate: MEETING_SAMPLE_RATE,
    });
    assert.ok(alignInfo);
    assert.ok(
      alignInfo.durationMs >= 180_050 && alignInfo.durationMs <= 180_200,
      `expected ~180100ms duration, got ${alignInfo.durationMs}ms`,
    );
  });
});

test('inspectWavFile skips FLLR chunks and scanPcmFileSliceRanges cuts at silence valleys, skips silence, and caps continuous speech', async () => {
  await withTempDir('aside-mtg-scan-', async (dir) => {
    // 1. inspectWavFile skips FLLR chunks cleanly
    const fllrWav = path.join(dir, 'with-fllr.wav');
    const fmt = Buffer.alloc(16);
    fmt.writeUInt16LE(1, 0);
    fmt.writeUInt16LE(1, 2);
    fmt.writeUInt32LE(16000, 4);
    const fllr = Buffer.alloc(24, 0x55);
    const pcmData = Buffer.from([10, 0, 20, 0, 30, 0, 40, 0]);
    const mkChunk = (id: string, body: Buffer) => {
      const h = Buffer.alloc(8);
      h.write(id, 0, 'ascii');
      h.writeUInt32LE(body.length, 4);
      return Buffer.concat([h, body]);
    };
    const body = Buffer.concat([mkChunk('fmt ', fmt), mkChunk('FLLR', fllr), mkChunk('data', pcmData)]);
    const riff = Buffer.alloc(12);
    riff.write('RIFF', 0, 'ascii');
    riff.writeUInt32LE(4 + body.length, 4);
    riff.write('WAVE', 8, 'ascii');
    await writeFile(fllrWav, Buffer.concat([riff, body]));
    const fllrInfo = await inspectWavFile(fllrWav);
    assert.equal(fllrInfo.sampleRate, 16000);
    assert.equal(fllrInfo.dataByteLength, pcmData.length);
    assert.deepEqual(await readPcmSliceRange(fllrInfo, 0, 4), pcmData);

    // 2. Silence-valley slicing + long silence skip: 28s speech -> 1.5s valley -> 26s speech -> 6s silence -> 10s speech
    const valleyPcm = concatPcm(
      makeTone(28, 0.2),
      new Int16Array(Math.round(1.5 * MEETING_SAMPLE_RATE)),
      makeTone(26, 0.2),
      new Int16Array(Math.round(6 * MEETING_SAMPLE_RATE)),
      makeTone(10, 0.2),
    );
    const valleyPath = path.join(dir, 'valley.pcm');
    await writeFile(valleyPath, Buffer.from(valleyPcm.buffer));
    const valleySpec = {
      filePath: valleyPath,
      dataOffset: 0,
      dataByteLength: valleyPcm.byteLength,
      sampleRate: MEETING_SAMPLE_RATE,
    };
    const valleyRanges = await scanPcmFileSliceRanges(valleySpec);
    assert.ok(valleyRanges.length >= 2 && valleyRanges.length <= 4, `expected 2-4 slices, got ${valleyRanges.length}`);
    assert.ok(
      valleyRanges[0].endMs >= 27_500 && valleyRanges[0].endMs <= 30_200,
      `first slice ended at ${valleyRanges[0].endMs}ms`,
    );
    for (const r of valleyRanges) {
      assert.ok(r.endMs - r.startMs <= 46_000, `slice too long: ${r.endMs - r.startMs}ms`);
      const buf = await readPcmSliceRange(valleySpec, r.startSample, r.endSample);
      assert.equal(buf.byteLength, (r.endSample - r.startSample) * 2);
    }

    // 3. Pure silence drops to 0 slices
    const silentPcm = new Int16Array(MEETING_SAMPLE_RATE * 10);
    const silentPath = path.join(dir, 'silent.pcm');
    await writeFile(silentPath, Buffer.from(silentPcm.buffer));
    const silentRanges = await scanPcmFileSliceRanges({
      filePath: silentPath,
      dataOffset: 0,
      dataByteLength: silentPcm.byteLength,
      sampleRate: MEETING_SAMPLE_RATE,
    });
    assert.equal(silentRanges.length, 0);

    // 4. 95s continuous speech without silence is split into <= 45s chunks
    const continuousPcm = makeTone(95, 0.25);
    const contPath = path.join(dir, 'continuous.pcm');
    await writeFile(contPath, Buffer.from(continuousPcm.buffer));
    const contRanges = await scanPcmFileSliceRanges({
      filePath: contPath,
      dataOffset: 0,
      dataByteLength: continuousPcm.byteLength,
      sampleRate: MEETING_SAMPLE_RATE,
    });
    assert.ok(contRanges.length >= 3, `expected >=3 slices for 95s speech, got ${contRanges.length}`);
    for (const r of contRanges) {
      assert.ok(r.endMs - r.startMs <= 46_000);
    }
  });
});

test('encodePcm16ToM4a and decodeAudioFileToWavFile round-trip via macOS afconvert', async (t) => {
  if (!existsSync('/usr/bin/afconvert')) {
    t.skip('macOS afconvert not available');
    return;
  }
  await withTempDir('aside-mtg-audio-', async (tmp) => {
    const outM4a = path.join(tmp, 'audio.m4a');
    const pcm = makeTone(2.5, 0.25, 440);
    const enc = await encodePcm16ToM4a(pcm, outM4a, MEETING_SAMPLE_RATE);
    assert.ok(enc.sizeBytes > 500);
    assert.ok(enc.durationMs >= 2400 && enc.durationMs <= 2600);
    const files = await readdir(tmp);
    assert.deepEqual(files, ['audio.m4a']);

    const decodedWav = path.join(tmp, 'decoded.wav');
    const dec = await decodeAudioFileToWavFile(outM4a, decodedWav);
    assert.equal(dec.sampleRate, MEETING_SAMPLE_RATE);
    assert.ok(dec.totalSamples > MEETING_SAMPLE_RATE * 2);
    assert.ok(dec.durationMs >= 2300);
  });
});

test('P1-19: deinterleaveStereoWavFile closes all handles strictly BEFORE rm() on abort or open failure, and mixRawPcmFilesToWav/decodeWavFilePureJs leak zero handles', async () => {
  await withTempDir('auro-p1-19-handles-', async (dir) => {
    const micPath = path.join(dir, 'mic.pcm');
    const remPath = path.join(dir, 'rem.pcm');
    const stereoWavPath = path.join(dir, 'stereo.wav');
    const pcmData = Buffer.from(makeTone(0.2, 0.25).buffer);
    await writeFile(micPath, pcmData);
    await writeFile(remPath, pcmData);
    const stereoInfo = await mixRawPcmFilesToWav({
      micPath,
      remotePath: remPath,
      outWavPath: stereoWavPath,
      sampleRate: MEETING_SAMPLE_RATE,
      stereo: true,
    });
    assert.ok(stereoInfo);

    const modAny = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = modAny._load;
    const audioPath = require.resolve('./meeting-audio');
    const prevAudio = require.cache[audioPath];
    delete require.cache[audioPath];

    const realFsPromises = require('fs/promises') as typeof import('fs/promises');
    const events: string[] = [];
    const openHandles = new Set<string>();
    let failOnOpenTarget: string | null = null;
    let abortOnFirstRead: AbortController | null = null;

    modAny._load = function (request: string, parent: unknown, isMain: boolean) {
      if (request === 'fs/promises') {
        return {
          ...realFsPromises,
          open: async (filePath: string, flags?: string) => {
            const name = path.basename(String(filePath));
            if (failOnOpenTarget && name === failOnOpenTarget) {
              events.push(`open-fail:${name}`);
              throw Object.assign(new Error(`Injected ENOSPC on ${name}`), { code: 'ENOSPC' });
            }
            const realFh = await realFsPromises.open(filePath, flags as never);
            const tag = `${name}:${flags ?? 'r'}`;
            openHandles.add(tag);
            events.push(`open:${name}`);
            return new Proxy(realFh, {
              get(target, prop, receiver) {
                if (prop === 'close') {
                  return async () => {
                    openHandles.delete(tag);
                    events.push(`close:${name}`);
                    return target.close();
                  };
                }
                if (prop === 'write') {
                  return async (...args: unknown[]) => {
                    const res = await (target.write as (...a: unknown[]) => Promise<unknown>)(...args);
                    if (abortOnFirstRead) {
                      const ctrl = abortOnFirstRead;
                      abortOnFirstRead = null;
                      ctrl.abort();
                    }
                    return res;
                  };
                }
                const val = Reflect.get(target, prop, receiver);
                return typeof val === 'function' ? val.bind(target) : val;
              },
            });
          },
          rm: async (filePath: string, opts?: Parameters<typeof realFsPromises.rm>[1]) => {
            const name = path.basename(String(filePath));
            const stillOpen = [...openHandles].some((h) => h.startsWith(`${name}:`));
            events.push(`rm:${name}:stillOpen=${stillOpen}`);
            if (stillOpen) {
              throw Object.assign(new Error(`EBUSY: resource busy or locked, unlink '${name}'`), { code: 'EBUSY' });
            }
            return realFsPromises.rm(filePath, opts);
          },
        };
      }
      return origLoad.call(this, request, parent, isMain);
    };

    try {
      const mockedAudio = require('./meeting-audio') as typeof import('./meeting-audio');

      events.length = 0;
      openHandles.clear();
      const ctrl = new AbortController();
      abortOnFirstRead = ctrl;
      const leftAbort = path.join(dir, 'left-abort.wav');
      const rightAbort = path.join(dir, 'right-abort.wav');
      await assert.rejects(
        () => mockedAudio.deinterleaveStereoWavFile(stereoInfo, leftAbort, rightAbort, ctrl.signal),
        (err: unknown) => err instanceof Error && err.name === 'AbortError',
      );
      assert.equal(openHandles.size, 0, 'zero handles may remain open after abort');
      const closeLeftIdx = events.indexOf('close:left-abort.wav');
      const closeRightIdx = events.indexOf('close:right-abort.wav');
      const rmLeftIdx = events.findIndex((e) => e.startsWith('rm:left-abort.wav:'));
      const rmRightIdx = events.findIndex((e) => e.startsWith('rm:right-abort.wav:'));
      assert.ok(closeLeftIdx >= 0 && rmLeftIdx > closeLeftIdx, `left must close before rm: ${events.join(', ')}`);
      assert.ok(closeRightIdx >= 0 && rmRightIdx > closeRightIdx, `right must close before rm: ${events.join(', ')}`);
      assert.ok(!events.some((e) => e.includes('stillOpen=true')), `no rm while handle open: ${events.join(', ')}`);
      assert.equal(existsSync(leftAbort), false);
      assert.equal(existsSync(rightAbort), false);

      events.length = 0;
      openHandles.clear();
      failOnOpenTarget = 'right-fail.wav';
      const leftFail = path.join(dir, 'left-fail.wav');
      const rightFail = path.join(dir, 'right-fail.wav');
      await assert.rejects(
        () => mockedAudio.deinterleaveStereoWavFile(stereoInfo, leftFail, rightFail),
        /ENOSPC/,
      );
      failOnOpenTarget = null;
      assert.equal(openHandles.size, 0, 'inFh and leftFh must be closed when right open throws');
      assert.ok(!events.some((e) => e.includes('stillOpen=true')));
      assert.equal(existsSync(leftFail), false);

      events.length = 0;
      openHandles.clear();
      failOnOpenTarget = 'mix-fail.wav';
      await assert.rejects(
        () =>
          mockedAudio.mixRawPcmFilesToWav({
            micPath,
            remotePath: remPath,
            outWavPath: path.join(dir, 'mix-fail.wav'),
            sampleRate: MEETING_SAMPLE_RATE,
          }),
        /ENOSPC/,
      );
      failOnOpenTarget = null;
      assert.equal(openHandles.size, 0, 'fhA and fhB must be closed when outWav open throws');

      events.length = 0;
      openHandles.clear();
      failOnOpenTarget = 'decode-fail.wav';
      await assert.rejects(
        () => mockedAudio.decodeWavFilePureJs(stereoWavPath, path.join(dir, 'decode-fail.wav')),
        /ENOSPC/,
      );
      failOnOpenTarget = null;
      assert.equal(openHandles.size, 0, 'inFh must be closed when outWav open throws');
    } finally {
      modAny._load = origLoad;
      if (prevAudio) require.cache[audioPath] = prevAudio;
      else delete require.cache[audioPath];
    }
  });
});
