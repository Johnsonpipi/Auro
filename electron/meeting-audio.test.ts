import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import {
  decodeAudioFileToPcm16,
  encodePcm16ToM4a,
  MEETING_SAMPLE_RATE,
  mixPcm16Tracks,
  parseWavPcmData,
  slicePcmAtSilenceValleys,
} from './meeting-audio';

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

test('mixPcm16Tracks combines uneven tracks with soft-clipping and no integer overflow', () => {
  const loudA = new Int16Array(100).fill(30000);
  const loudB = new Int16Array(150).fill(30000);
  loudB.fill(15000, 100); // below 0.85 soft-clip knee in tail
  const mixed = mixPcm16Tracks(loudA, loudB);
  assert.equal(mixed.length, 150);
  // First 100 samples are soft-clipped below 32767 without wrapping negative
  assert.ok(mixed[0] > 28000 && mixed[0] <= 32767);
  // Tail below knee preserves track B cleanly
  assert.equal(mixed[120], 15000);
});

test('slicePcmAtSilenceValleys cuts inside silence valleys and skips long pure silence', () => {
  // 28s speech -> 1.5s valley silence -> 26s speech -> 6s long silence -> 10s speech
  const pcm = concatPcm(
    makeTone(28, 0.2),
    new Int16Array(Math.round(1.5 * MEETING_SAMPLE_RATE)),
    makeTone(26, 0.2),
    new Int16Array(Math.round(6 * MEETING_SAMPLE_RATE)),
    makeTone(10, 0.2),
  );

  const slices = slicePcmAtSilenceValleys(pcm, MEETING_SAMPLE_RATE);
  assert.ok(slices.length >= 2 && slices.length <= 4, `expected 2-4 slices, got ${slices.length}`);
  // First cut should land cleanly near the 28s~29.5s valley rather than mid-speech
  assert.ok(slices[0].endMs >= 27_500 && slices[0].endMs <= 30_200, `first slice ended at ${slices[0].endMs}ms`);
  // Every slice stays within max ceiling (45s + small pad)
  for (const s of slices) {
    assert.ok(s.endMs - s.startMs <= 46_000, `slice too long: ${s.endMs - s.startMs}ms`);
    assert.ok(s.pcm.byteLength > 0);
  }
});

test('slicePcmAtSilenceValleys enforces ceiling on continuous speech and drops pure silence', () => {
  const silent = new Int16Array(MEETING_SAMPLE_RATE * 10);
  assert.equal(slicePcmAtSilenceValleys(silent, MEETING_SAMPLE_RATE).length, 0);

  // 95s continuous speech without any silence should be cleanly split into <=45s chunks
  const continuous = makeTone(95, 0.25);
  const slices = slicePcmAtSilenceValleys(continuous, MEETING_SAMPLE_RATE);
  assert.ok(slices.length >= 3, `expected >=3 slices for 95s speech, got ${slices.length}`);
  for (const s of slices) {
    assert.ok(s.endMs - s.startMs <= 46_000);
  }
});

test('parseWavPcmData skips macOS afconvert FLLR chunks cleanly', () => {
  // Build synthetic RIFF WAVE with an extra FLLR chunk between fmt and data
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
});

test('encodePcm16ToM4a and decodeAudioFileToPcm16 round-trip via macOS afconvert', async (t) => {
  if (!existsSync('/usr/bin/afconvert')) {
    t.skip('macOS afconvert not available');
    return;
  }
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'aside-mtg-audio-'));
  try {
    const outM4a = path.join(tmp, 'audio.m4a');
    const pcm = makeTone(2.5, 0.25, 440);
    const enc = await encodePcm16ToM4a(pcm, outM4a, MEETING_SAMPLE_RATE);
    assert.ok(enc.sizeBytes > 500);
    assert.ok(enc.durationMs >= 2400 && enc.durationMs <= 2600);
    // Atomic rename should leave zero temporary `.tmp.m4a` artifacts behind
    const files = await readdir(tmp);
    assert.deepEqual(files, ['audio.m4a']);

    const dec = await decodeAudioFileToPcm16(outM4a);
    assert.equal(dec.sampleRate, MEETING_SAMPLE_RATE);
    assert.ok(dec.pcm.length > MEETING_SAMPLE_RATE * 2);
    assert.ok(dec.durationMs >= 2300);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
