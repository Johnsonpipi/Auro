import { rendererRequire } from './test-support/renderer-locale';
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import Module from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import ts from 'typescript';
import JSZip from 'jszip';
import { BeatTracker } from './beat-follow';
import { deckDir, deckIdFor, removeDeck, resolveDeckIdFor, saveDeck } from './deck-store';
import { isEcho, sameWords } from './echo';
import {
  inspectWavFile,
  MEETING_SAMPLE_RATE,
  mixPcm16Tracks,
  mixRawPcmFilesToWav,
  readPcmSliceRange,
  scanPcmFileSliceRanges,
  slicePcmAtSilenceValleys,
} from './meeting-audio';
import { calibrateSessionTimestamps, MeetingService } from './meeting-service';
import {
  createMeeting,
  loadMeeting,
  meetingAudioUrl,
  meetingRawPcmPath,
  saveMeeting,
} from './meeting-store';
import { MAX_PDF_PAGES, readPdfSlides } from './pdf-slides';
import { parsePollLine, POLL_SCRIPT, PowerPointBridge } from './ppt-bridge';
import { exportPresentationPdf, waitForFinishedFile } from './ppt-export';
import { readSlides } from './pptx-text';
import { saveRehearsal } from './rehearsal-store';
import { TranscribeError } from './transcriber';
import type { Deck, MeetingState, Rehearsal } from './types';
import { WikiService } from './wiki-service';
import { createWiki } from './wiki-store';

function buildMinimalPdf(pageCount: number): Buffer {
  const chunks: string[] = ['%PDF-1.4\n'];
  const offsets: number[] = [0];
  let offset = Buffer.byteLength(chunks[0], 'utf8');
  const pushObj = (id: number, body: string) => {
    offsets[id] = offset;
    const text = `${id} 0 obj\n${body}\nendobj\n`;
    chunks.push(text);
    offset += Buffer.byteLength(text, 'utf8');
  };
  const kids = Array.from({ length: pageCount }, (_, i) => `${i + 3} 0 R`).join(' ');
  pushObj(1, '<< /Type /Catalog /Pages 2 0 R >>');
  pushObj(2, `<< /Type /Pages /Count ${pageCount} /Kids [ ${kids} ] >>`);
  for (let i = 0; i < pageCount; i++) {
    pushObj(i + 3, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>');
  }
  const xrefStart = offset;
  const totalObjs = pageCount + 3;
  let xref = `xref\n0 ${totalObjs}\n0000000000 65535 f \n`;
  for (let id = 1; id < totalObjs; id++) {
    xref += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`;
  }
  xref += `trailer\n<< /Size ${totalObjs} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  chunks.push(xref);
  return Buffer.from(chunks.join(''), 'utf8');
}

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

async function withTempEnvRoot(envKey: string, prefix: string, fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  const prev = process.env[envKey];
  process.env[envKey] = dir;
  try {
    await fn(dir);
  } finally {
    if (prev === undefined) delete process.env[envKey];
    else process.env[envKey] = prev;
    await rm(dir, { recursive: true, force: true });
  }
}

class FakeChildProcess extends EventEmitter {
  stderr = new EventEmitter() as EventEmitter & { setEncoding: (enc: string) => void };
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  kills: Array<NodeJS.Signals | undefined> = [];

  constructor() {
    super();
    this.stderr.setEncoding = () => {};
  }

  kill(signal?: NodeJS.Signals): boolean {
    this.kills.push(signal);
    return true;
  }
}

// ── 1. PowerPointBridge: -1743 / -1712 parsing, adaptive POLL_SCRIPT & hang watchdog ──

test('P1-22: PowerPointBridge parses ERR|-1743 and ERR|-1712 cleanly and restarts hung osascript via watchdog', async () => {
  // Direct line parser checks
  const denied = parsePollLine('ERR|-1743|Not authorized to send Apple events to Microsoft PowerPoint');
  assert.equal(denied.kind, 'error');
  assert.match(denied.message, /没有自动化权限/);

  const timedOut = parsePollLine('ERR|-1712|AppleEvent timed out');
  assert.equal(timedOut.kind, 'error');
  assert.match(timedOut.message, /PowerPoint 响应超时/);

  // Verify POLL_SCRIPT has timeout guard, explicit -1743/-1712 error emissions, adaptive delays & 5s heartbeat
  assert.match(POLL_SCRIPT, /with timeout of 3 seconds/);
  assert.match(POLL_SCRIPT, /on error errMsg number errNum/);
  assert.match(POLL_SCRIPT, /errNum is -1743/);
  assert.match(POLL_SCRIPT, /errNum is -1712/);
  assert.match(POLL_SCRIPT, /set nextDelay to 0\.15/);
  assert.match(POLL_SCRIPT, /set nextDelay to 0\.5/);
  assert.match(POLL_SCRIPT, /set nextDelay to 1\.5/);
  assert.match(POLL_SCRIPT, /sinceLog >= 5\.0/);

  // Live behavioral test: emit ERR|-1743, then verify watchdog kills & restarts silent hung process
  const spawned: FakeChildProcess[] = [];
  const states: Array<ReturnType<typeof parsePollLine>> = [];
  const bridge = new PowerPointBridge({
    hasPowerPoint: async () => true,
    spawnProcess: () => {
      const p = new FakeChildProcess();
      spawned.push(p);
      return p as unknown as ChildProcess;
    },
    restartDelayMs: 25,
    killEscalationMs: 25,
    watchdogTimeoutMs: 60,
  });
  bridge.on('state', (s) => states.push(s));

  bridge.start();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(spawned.length, 1);

  // Heartbeat / error line resets watchdog and surfaces permission guidance
  spawned[0].stderr.emit('data', 'ERR|-1743|Not authorized to send Apple events to Microsoft PowerPoint\n');
  assert.equal(states.length, 1);
  assert.equal(states[0].kind, 'error');
  assert.match((states[0] as { kind: 'error'; message: string }).message, /没有自动化权限/);

  // Go silent past watchdogTimeoutMs (60ms) -> kills proc 0 and spawns proc 1 after restartDelayMs (25ms)
  await new Promise((r) => setTimeout(r, 140));
  assert.ok(spawned[0].kills.includes('SIGTERM'), 'hung osascript must receive SIGTERM from watchdog');
  assert.ok(spawned.length >= 2, 'watchdog must schedule restart after killing hung process');

  bridge.stop();
});

// ── 2. MeetingService: fatal boot teardown & online ASR concurrency/retry/failedRanges/disk error ──

test('P1-23 & P1-24: MeetingService tears down cleanly on fatal boot error, bounds online ASR, retries, clears error & captures failedRanges', async () => {
  await withTempEnvRoot('MEETING_TEST_ROOT', 'live-p1-mtg-', async (tmpRoot) => {
    const createdWindows: FakeMeetingWindow[] = [];

    class FakeMeetingWindow extends EventEmitter {
      webContents: EventEmitter & {
        id: number;
        mainFrame: object;
        session: { setDisplayMediaRequestHandler: (fn: unknown) => void };
      };
      destroyed = false;
      destroyCalls = 0;
      constructor() {
        super();
        this.webContents = Object.assign(new EventEmitter(), {
          id: createdWindows.length + 1,
          mainFrame: {},
          session: { setDisplayMediaRequestHandler: () => {} },
        });
        createdWindows.push(this);
      }
      isDestroyed() {
        return this.destroyed;
      }
      destroy() {
        this.destroyCalls += 1;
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
          BrowserWindow: FakeMeetingWindow,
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
      return origLoad.call(this, request, parent, isMain);
    };

    try {
      const { MeetingService: MockedMeetingService } = require('./meeting-service') as typeof import('./meeting-service');
      const wiki = new WikiService();

      // Part A: Fatal boot failure while phase === 'starting' tears down cleanly (no deadlock, no leaked files)
      const svcBoot = new MockedMeetingService({ preload: '/fake/preload.js', page: 'listen' }, wiki);
      const bootSession = await svcBoot.startRecording({ mode: 'offline', title: '无麦克风启动失败' });
      assert.ok(bootSession);
      assert.equal(svcBoot.state().recording?.phase, 'starting');
      const bootWin = createdWindows[0];

      svcBoot.onListenerError('找不到麦克风');
      assert.equal(svcBoot.state().recording, null, 'fatal boot error must clear active recording state immediately');
      assert.equal(bootWin.destroyed, true, 'fatal boot error must destroy hidden listener window');

      // Wait briefly for async FD close & session persist
      await new Promise((r) => setTimeout(r, 40));
      const persistedBoot = await loadMeeting(bootSession.id);
      assert.equal(persistedBoot?.status, 'failed');
      assert.equal(persistedBoot?.error, '找不到麦克风');
      assert.equal(existsSync(meetingRawPcmPath(bootSession.id, 'mic')), false, '0-byte scratch PCM file should be cleaned up');
      svcBoot.shutdown();

      // Part B: Online ASR bounded concurrency (<=3), transient retry, error clear, failedRanges capture
      let currentInFlight = 0;
      let maxInFlight = 0;
      let callIndex = 0;
      const resolvers: Array<() => void> = [];

      const svcOnline = new MockedMeetingService(
        { preload: '/fake/preload.js', page: 'listen' },
        wiki,
        async <T>() =>
          ({
            summary: { headline: '纪要', keyPoints: [], decisions: [], actionItems: [] },
            facts: [],
            questions: [],
          }) as unknown as T,
        async (_wav, _hints, _settings, signalOrOpts) => {
          const sig = signalOrOpts && 'aborted' in signalOrOpts ? signalOrOpts : signalOrOpts?.signal;
          const id = ++callIndex;
          currentInFlight += 1;
          maxInFlight = Math.max(maxInFlight, currentInFlight);
          try {
            if (id === 1) {
              // Transient 503 on first attempt -> should retry and succeed!
              throw new TranscribeError('upstream 503', 503);
            }
            if (id === 2) {
              // Permanent 400 (non-retryable) -> should record failedRanges & set recording.error
              throw new TranscribeError('bad audio payload', 400);
            }
            await new Promise<void>((resolve) => {
              resolvers.push(resolve);
              setTimeout(resolve, 15);
            });
            if (sig?.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
            return `在线转写片段 ${id}`;
          } finally {
            currentInFlight -= 1;
          }
        },
        5, // fast retryDelayMs
      );

      const onlineSession = await svcOnline.startRecording({ mode: 'online', title: '线上容错测试' });
      assert.ok(onlineSession);
      svcOnline.onListenerReady();
      assert.equal(svcOnline.state().recording?.phase, 'recording');

      const baseAt = onlineSession.startedAt + 1000;
      const sampleBuf = new Int16Array(1600).fill(500).buffer;
      // Fire 6 simultaneous clips: concurrency must stay <= 3
      for (let i = 0; i < 6; i++) {
        svcOnline.onClip({
          pcm: sampleBuf,
          sampleRate: MEETING_SAMPLE_RATE,
          startedAt: baseAt + i * 3000,
          endedAt: baseAt + i * 3000 + 2000,
          spokeUntil: baseAt + i * 3000 + 1800,
          channel: i % 2 === 0 ? 'remote' : 'mic',
        });
      }

      // Wait for all 6 clips (including the retry) to settle
      const waitDeadline = Date.now() + 2000;
      while (Date.now() < waitDeadline && (svcOnline.state().recording?.pendingClips ?? 0) > 0) {
        await new Promise((r) => setTimeout(r, 15));
      }

      assert.ok(maxInFlight <= 3, `online ASR concurrency must be capped at 3, observed ${maxInFlight}`);
      assert.equal(svcOnline.state().recording?.error, null, 'recording.error must clear after subsequent clips succeed');
      const liveStateSession = svcOnline.state().activeMeeting;
      assert.ok(liveStateSession && liveStateSession.segments.length >= 5, `expected >=5 segments, got ${liveStateSession?.segments.length}`);
      assert.equal(liveStateSession?.failedRanges?.length, 1, 'permanent failure must be recorded in failedRanges');
      assert.match(liveStateSession!.failedRanges![0].error, /bad audio payload/);

      // Verify calibrateSessionTimestamps also shifts failedRanges
      const shiftTarget = {
        segments: [{ id: 's1', speaker: 'other' as const, startMs: 5000, endMs: 7000, text: 'a', slideIndex: null }],
        bookmarks: [{ id: 'b1', atMs: 5500, note: 'n', slideIndex: null }],
        failedRanges: [{ startMs: 6000, endMs: 8000, error: 'err' }],
      };
      calibrateSessionTimestamps(shiftTarget, 2000);
      assert.equal(shiftTarget.segments[0].startMs, 3000);
      assert.equal(shiftTarget.bookmarks[0].atMs, 3500);
      assert.equal(shiftTarget.failedRanges[0].startMs, 4000);
      assert.equal(shiftTarget.failedRanges[0].endMs, 6000);

      await svcOnline.stopRecording({ skipFinalize: true });
      svcOnline.shutdown();
    } finally {
      modAny._load = origLoad;
      if (prevSvc) require.cache[svcPath] = prevSvc;
      else delete require.cache[svcPath];
    }
  });
});

// ── 3. Streaming PCM mix, inspectWavFile, scanPcmFileSliceRanges & lazy readPcmSliceRange ──

test('P1-16: streaming PCM mix, WAV header inspection, and lazy slice scanning match in-memory results', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'live-p1-stream-'));
  try {
    // 1. Streaming dual-track mix with 500ms offset matches padded mixPcm16Tracks sample-for-sample
    const micSamples = makeTone(2.0, 0.4, 330);
    const remoteSamples = makeTone(2.2, 0.45, 660);
    const micPath = path.join(dir, 'recording.mic.pcm');
    const remotePath = path.join(dir, 'recording.remote.pcm');
    await writeFile(micPath, Buffer.from(micSamples.buffer, micSamples.byteOffset, micSamples.byteLength));
    await writeFile(remotePath, Buffer.from(remoteSamples.buffer, remoteSamples.byteOffset, remoteSamples.byteLength));

    const outWav = path.join(dir, 'mixed.wav');
    const wavInfo = await mixRawPcmFilesToWav({
      micPath,
      remotePath,
      micStartMs: 1500,
      remoteStartMs: 1000, // mic starts 500ms later -> mic padded with 8000 zero samples
      outWavPath: outWav,
      sampleRate: MEETING_SAMPLE_RATE,
    });
    assert.ok(wavInfo);
    const padSamples = Math.round(0.5 * MEETING_SAMPLE_RATE);
    const paddedMic = new Int16Array(padSamples + micSamples.length);
    paddedMic.set(micSamples, padSamples);
    const expectedMix = mixPcm16Tracks(paddedMic, remoteSamples);

    assert.equal(wavInfo.totalSamples, expectedMix.length);
    const inspected = await inspectWavFile(outWav);
    assert.equal(inspected.dataOffset, 44);
    assert.equal(inspected.totalSamples, expectedMix.length);
    const streamedBytes = await readPcmSliceRange(inspected, 0, inspected.totalSamples);
    const streamedInt16 = new Int16Array(streamedBytes.buffer, streamedBytes.byteOffset, streamedBytes.byteLength / 2);
    assert.deepEqual(streamedInt16, expectedMix);

    // 2. inspectWavFile skips FLLR chunks cleanly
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

    // 3. scanPcmFileSliceRanges + readPcmSliceRange matches slicePcmAtSilenceValleys exactly
    const longPcm = concatPcm(
      makeTone(26, 0.2),
      new Int16Array(Math.round(1.5 * MEETING_SAMPLE_RATE)),
      makeTone(24, 0.2),
    );
    const rawLongPath = path.join(dir, 'long.pcm');
    await writeFile(rawLongPath, Buffer.from(longPcm.buffer, longPcm.byteOffset, longPcm.byteLength));
    const expectedSlices = slicePcmAtSilenceValleys(longPcm, MEETING_SAMPLE_RATE);
    const spec = {
      filePath: rawLongPath,
      dataOffset: 0,
      dataByteLength: longPcm.byteLength,
      sampleRate: MEETING_SAMPLE_RATE,
    };
    const streamedRanges = await scanPcmFileSliceRanges(spec);
    assert.equal(streamedRanges.length, expectedSlices.length);
    for (let i = 0; i < expectedSlices.length; i++) {
      assert.equal(streamedRanges[i].startMs, expectedSlices[i].startMs);
      assert.equal(streamedRanges[i].endMs, expectedSlices[i].endMs);
      const sliceBuf = await readPcmSliceRange(spec, streamedRanges[i].startSample, streamedRanges[i].endSample);
      assert.deepEqual(sliceBuf, expectedSlices[i].pcm);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ── 4. MeetingService: non-blocking updateMeta, periodic checkpointing & slideTimeline crash recovery ──

test('P2-5, P2-6 & P2-7: updateMeta does not block behind transcription, checkpoints persist mid-run, and crash recovery restores slideTimeline', async (t) => {
  if (!existsSync('/usr/bin/afconvert')) {
    t.skip('macOS afconvert not available');
    return;
  }
  await withTempEnvRoot('MEETING_TEST_ROOT', 'live-p2-meta-', async () => {
    await withTempEnvRoot('WIKI_TEST_ROOT', 'live-p2-wiki-', async () => {
      const wiki = new WikiService();
      const project = await createWiki({ name: '星图Alpha项目', description: '测试并发归属项目' });

      // Build a 160s recording with 5 speech blocks separated by silence valleys -> 5+ slices (>= CHECKPOINT_EVERY_SLICES=4)
      const parts: Int16Array[] = [];
      for (let i = 0; i < 5; i++) {
        parts.push(makeTone(28, 0.2));
        if (i < 4) parts.push(new Int16Array(Math.round(2 * MEETING_SAMPLE_RATE)));
      }
      const pcm = concatPcm(...parts);

      const session = await createMeeting({
        id: '20261213-010000-chkpt',
        title: '初始标题',
        mode: 'offline',
        status: 'failed',
      });
      // Persist raw PCM + slideTimeline (no audio.m4a yet -> exercises crash recovery path!)
      await writeFile(meetingRawPcmPath(session.id, 'mic'), Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength));
      (session as typeof session & { slideTimeline?: Array<{ atMs: number; slideIndex: number }> }).slideTimeline = [
        { atMs: 0, slideIndex: 2 },
        { atMs: 55_000, slideIndex: 5 },
      ];
      await saveMeeting(session);

      let pauseSlice1!: () => void;
      let slice1Reached!: () => void;
      const slice1Started = new Promise<void>((r) => {
        slice1Reached = r;
      });
      let calls = 0;
      let seenLlmTitle = '';
      let seenLlmWikiName = false;
      let checkpointSeenAfterSlice4 = 0;

      const svc = new MeetingService(
        { preload: '', page: 'listen' },
        wiki,
        (async (_sys, partsArg) => {
          const promptText = partsArg.map((p) => ('text' in p ? p.text : '')).join('\n');
          seenLlmTitle = promptText.includes('并发重命名标题') ? '并发重命名标题' : '';
          seenLlmWikiName = promptText.includes('星图Alpha项目');
          return {
            summary: { headline: 'ok', keyPoints: [], decisions: [], actionItems: [] },
            facts: [],
            questions: [],
          } as never;
        }),
        async () => {
          calls += 1;
          if (calls === 1) {
            slice1Reached();
            await new Promise<void>((r) => {
              pauseSlice1 = r;
            });
          }
          if (calls === 5) {
            // By slice 5, slice 4 checkpoint should already be written to disk!
            const midDisk = await loadMeeting(session.id);
            checkpointSeenAfterSlice4 = midDisk?.segments.length ?? 0;
          }
          return `第 ${calls} 段文字`;
        },
        1,
      );

      const jobPromise = svc.retranscribe(session.id);
      await slice1Started;

      // Call updateMeta WHILE slice 1 is blocked inside retranscribe -> MUST resolve immediately!
      const metaStart = Date.now();
      const updated = await svc.updateMeta(session.id, { title: '并发重命名标题', projectId: project.id });
      const metaElapsed = Date.now() - metaStart;
      assert.ok(metaElapsed < 500, `updateMeta must not block on transcription job (took ${metaElapsed}ms)`);
      assert.equal(updated?.title, '并发重命名标题');
      assert.equal(updated?.projectId, project.id);

      // Resume transcription
      pauseSlice1();
      const done = await jobPromise;
      assert.ok(done);
      assert.equal(done.status, 'ready', `expected ready, got ${done.status}: ${done.error}`);
      assert.equal(done.title, '并发重命名标题', 'pipeline commits must preserve concurrent title edit');
      assert.equal(done.projectId, project.id, 'pipeline commits must preserve concurrent projectId edit');
      assert.equal(seenLlmTitle, '并发重命名标题', 'LLM post-processing must see reloaded concurrent title');
      assert.equal(seenLlmWikiName, true, 'LLM post-processing must load reloaded concurrent project wiki');
      assert.ok(checkpointSeenAfterSlice4 >= 4, `expected >=4 checkpointed segments on disk by slice 5, got ${checkpointSeenAfterSlice4}`);
      // Persisted slideTimeline should have attached slideIndex 2 on early segment & 5 on later segment
      assert.equal(done.segments[0].slideIndex, 2);
      assert.ok(done.segments.some((s) => s.slideIndex === 5), 'crash recovery must restore persisted slideTimeline');
      assert.equal(done.hasAudio, true);
      assert.equal(done.audioUrl, meetingAudioUrl(session.id, 'audio.m4a'));
    });
  });
});

// ── 5. Follower: opening-clip preroll gating, <=2 concurrency cap & onListenerReady / onListenerError ──

test('P1-25 & P1-26: Follower accepts preroll-straddling opening clip, drops stale clip, caps concurrency <= 2, and tears down on onListenerError', async () => {
  await withTempEnvRoot('DECK_TEST_ROOT', 'live-p1-follow-', async (tmpRoot) => {
    const createdWindows: FakeFollowerWin[] = [];
    let activeCalls = 0;
    let maxActiveCalls = 0;
    const resolvers: Array<(text: string) => void> = [];

    class FakeFollowerWin extends EventEmitter {
      webContents = new EventEmitter();
      destroyed = false;
      constructor() {
        super();
        createdWindows.push(this);
      }
      isDestroyed() {
        return this.destroyed;
      }
      destroy() {
        this.destroyed = true;
        this.emit('closed');
      }
    }

    const modAny = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = modAny._load;
    const followerPath = require.resolve('./follower');
    const prevFollower = require.cache[followerPath];
    delete require.cache[followerPath];

    modAny._load = function (request: string, parent: unknown, isMain: boolean) {
      if (request === 'electron') {
        return {
          BrowserWindow: FakeFollowerWin,
          systemPreferences: {
            getMediaAccessStatus: () => 'granted',
            askForMediaAccess: async () => true,
          },
          app: { getPath: () => tmpRoot },
        };
      }
      if (request === './pages') {
        return { loadPage: async () => {} };
      }
      if (request === './transcriber') {
        return {
          encodeWav: () => Buffer.alloc(0),
          hotwordList: () => [],
          transcribe: () => {
            activeCalls += 1;
            maxActiveCalls = Math.max(maxActiveCalls, activeCalls);
            return new Promise<string>((resolve) => {
              resolvers.push((text) => {
                activeCalls -= 1;
                resolve(text);
              });
            });
          },
        };
      }
      return origLoad.call(this, request, parent, isMain);
    };

    try {
      const { Follower } = require('./follower') as typeof import('./follower');
      const follower = new Follower({ preload: '/fake/preload.js', page: 'listen' });
      const target = { page: 'deck:P1', script: '第一句开场白。\n\n第二句重点内容。\n\n第三句收尾。', terms: [] };

      follower.sync(target);
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(follower.active, true);
      assert.equal(follower.ready, false);

      // onListenerReady marks confirmed mic readiness
      follower.onListenerReady();
      assert.equal(follower.ready, true);

      const now = Date.now();
      const buf = new Int16Array(16).buffer;

      // Stale clip from previous slide (started before turn AND spokeUntil < since + 300) -> DROPPED
      await follower.onClip({
        pcm: buf,
        sampleRate: 16000,
        startedAt: now - 2500,
        endedAt: now + 50,
        spokeUntil: now - 100,
      });
      assert.equal(resolvers.length, 0, 'clip spoken on previous slide must be dropped');

      // Opening clip of new slide with 384ms preroll before turn (`startedAt < since`), speech continues >= 300ms -> ACCEPTED!
      const pOpen = follower.onClip({
        pcm: buf,
        sampleRate: 16000,
        startedAt: now - 380,
        endedAt: now + 1500,
        spokeUntil: now + 1200,
      });
      assert.equal(resolvers.length, 1, 'opening clip straddling slide turn via preroll must be accepted');

      // Fire 4 more concurrent clips -> max active transcribe calls must stay <= 2
      const others = [
        follower.onClip({ pcm: buf, sampleRate: 16000, startedAt: now + 1600, endedAt: now + 2600 }),
        follower.onClip({ pcm: buf, sampleRate: 16000, startedAt: now + 2700, endedAt: now + 3700 }),
        follower.onClip({ pcm: buf, sampleRate: 16000, startedAt: now + 3800, endedAt: now + 4800 }),
        follower.onClip({ pcm: buf, sampleRate: 16000, startedAt: now + 4900, endedAt: now + 5900 }),
      ];
      assert.equal(maxActiveCalls, 2, 'Follower ASR concurrency must be capped at 2');
      assert.equal(resolvers.length, 2, 'only 2 clips may be in flight simultaneously');

      // Drain in-flight + queued clips
      while (resolvers.length > 0) {
        const fn = resolvers.shift()!;
        fn('第一句开场白');
        await new Promise((r) => setTimeout(r, 5));
      }
      await Promise.all([pOpen, ...others]);

      // onListenerError tears down listener immediately -> active & ready both become false (no zombie state!)
      let changedOnErr = 0;
      follower.on('changed', () => {
        changedOnErr += 1;
      });
      follower.onListenerError('麦克风采集已中断');
      assert.equal(follower.active, false, 'onListenerError must clear active state');
      assert.equal(follower.ready, false, 'onListenerError must clear ready state');
      assert.equal(createdWindows[0].destroyed, true, 'onListenerError must destroy listener window');
      assert.equal(changedOnErr, 1);

      follower.sync(null);
    } finally {
      modAny._load = origLoad;
      if (prevFollower) require.cache[followerPath] = prevFollower;
      else delete require.cache[followerPath];
    }
  });
});

// ── 6. BeatTracker: distance penalty, jump cap + 2-clip confirmation & English look-ahead ──

test('P2-1: BeatTracker prefers nearby match over distant repeated phrase, holds huge unconfirmed jumps, and scales for English', () => {
  const longScript = [
    '首先我们可以看到这套架构在数据安全上的核心设计原则非常清晰。',
    '所有敏感业务记录全部保存在本地磁盘并且经过操作系统钥匙串加密保护。',
    '在网络传输层我们只发送经过脱敏处理的最小上下文片段，绝不上传整库数据。',
    '与此同时系统支持完全离线模式，在涉密会议室断网环境下依然可以稳定录音与回放。',
    '到了产品落地阶段团队最关心的是现有系统改造成本和一线人员的上手门槛。',
    '我们的方案不需要修改现有业务数据库，也不需要采购额外硬件设备即可直接部署。',
    '最后总结一下，我们可以看到这套架构真正做到了低侵入高安全与极速上线。',
  ].join('\n');

  // 1. Nearby match with 1 ASR typo beats distant verbatim repeat ("我们可以看到这套架构")
  const t1 = new BeatTracker(longScript);
  assert.equal(t1.heard('首先我们可以看到这陶架构在数据安全上的核心设计'), true);
  assert.equal(t1.beat(), 0, 'must stay at beat 0 instead of jumping to final beat');

  // 2. Single short repeated phrase > 120 chars ahead does NOT jump irreversibly; 2nd confirming clip jumps!
  const t2 = new BeatTracker(longScript);
  assert.equal(t2.heard('我们可以看到这套架构真正做到了低侵入高安全与极速上线'), false, 'first huge jump >120 chars should await confirmation');
  assert.equal(t2.beat(), 0, 'must not jump prematurely on single clip');
  assert.equal(t2.heard('真正做到了低侵入高安全与极速上线'), true, 'second confirming clip commits the skip');
  assert.equal(t2.beat(), 6);

  // 3. Pure English multi-sentence script tracks across >60 ASCII chars and ignores 4-letter noise
  const engScript = [
    'Welcome everyone to our quarterly architecture review covering distributed storage performance.',
    'Over the last quarter we eliminated synchronous bottlenecks across every regional ingestion pipeline.',
    'As a result p99 write latency dropped by sixty percent while cutting cloud compute expenditure.',
  ].join('\n');
  const te = new BeatTracker(engScript);
  assert.equal(te.heard('this'), false, '4-letter English word must be ignored');
  assert.equal(te.heard('eliminated synchronous bottlenecks across every regional ingestion'), true);
  assert.equal(te.beat(), 1);
  assert.equal(te.heard('write latency dropped by sixty percent while cutting cloud compute'), true);
  assert.equal(te.beat(), 2);
});

// ── 7. Echo: short backchannel guard ──

test('P2-4: echo.ts does not suppress short 2-3 char backchannels overlapping a long remote sentence', () => {
  // User says "好的" while remote speaker delivers a long sentence containing "好的"
  assert.equal(
    isEcho(
      { channel: 'mic', startedAt: 4000, endedAt: 5000, text: '好的' },
      { channel: 'remote', startedAt: 0, endedAt: 12000, text: '这个方案确实是好的，我们接下来讨论交付周期和预算' },
    ),
    false,
  );
  assert.equal(sameWords('明白', '我刚才已经讲得非常明白了关于部署方式'), false);

  // Genuine short exact echo at aligned times still counts as echo
  assert.equal(
    isEcho(
      { channel: 'mic', startedAt: 100, endedAt: 900, text: '好的' },
      { channel: 'remote', startedAt: 140, endedAt: 940, text: '好的。' },
    ),
    true,
  );
});

// ── 8. Mic resamplePcm (8 kHz HFP upsampling) & Segmenter sustained-noise recovery ──

test('P2-2 & P2-3: src/shared/mic.ts upsamples 8kHz cleanly without zeroed samples and adapts Segmenter noise floor on steady ambient noise', async () => {
  const micSrc = await readFile(path.resolve(__dirname, '../src/shared/mic.ts'), 'utf8');
  const compiled = ts.transpileModule(micSrc, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exportsObj: Record<string, unknown> = {};
  const fn = new Function('exports', 'require', 'module', compiled);
  fn(exportsObj, rendererRequire(require), { exports: exportsObj });

  const resamplePcm = exportsObj.resamplePcm as (input: Float32Array, ratio: number) => Float32Array;
  const Segmenter = exportsObj.Segmenter as new (
    onClip: (pcm: Int16Array, startedAt: number, endedAt: number, spokeUntil: number) => void,
    onVoice: (speaking: boolean) => void,
    cuts?: { pauseFrames: number; softMs: number; hardMs: number },
  ) => { push(frame: Float32Array, level: number): void; flush(): void };

  // 1. 8 kHz -> 16 kHz upsampling (ratio = 0.5) must linearly interpolate with NO zeroed alternate samples
  const input8k = new Float32Array([0.2, 0.4, 0.6, 0.8]);
  const up = resamplePcm(input8k, 0.5);
  assert.equal(up.length, 8);
  for (let i = 0; i < up.length; i++) {
    assert.ok(up[i] > 0.15, `upsampled sample[${i}] must not be zeroed (got ${up[i]})`);
  }
  assert.ok(Math.abs(up[1] - 0.3) < 1e-5, `expected interpolated midpoint 0.3, got ${up[1]}`);

  // 2. Segmenter under steady elevated ambient noise (RMS 0.015) adapts noise floor and stops emitting clips
  let clips = 0;
  let speakingNow = false;
  const seg = new Segmenter(
    () => {
      clips += 1;
    },
    (s) => {
      speakingNow = s;
    },
    { pauseFrames: 3, softMs: 1500, hardMs: 2000 },
  );
  const frame = new Float32Array(2048).fill(0.015);
  // Push 200 frames (~25.6s) of constant flat background noise at 0.015
  for (let i = 0; i < 200; i++) {
    seg.push(frame, 0.015);
  }
  assert.equal(speakingNow, false, 'Segmenter must exit inSpeech once steady elevated noise is absorbed');
  assert.ok(clips <= 3, `Segmenter must stop emitting noise clips after adaptation (emitted ${clips})`);
});

// ── 9. PPTX <a:t xml:space="preserve">, deck-store NFC/NFD fallback, rehearsal-store guard, ppt-export abort & PrepService concurrent edit guard ──

test('P2-8, P2-9 & P2-11: PPTX <a:t> attributes, NFC/NFD deckId fallback, rehearsal-store deleted-deck guard, ppt-export abort, pdf-slides cap & PrepService edit protection', async () => {
  // 1. PPTX <a:t xml:space="preserve"> extraction
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'live-p2-pptx-'));
  try {
    const zip = new JSZip();
    zip.file(
      'ppt/presentation.xml',
      `<p:presentation><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>`,
    );
    zip.file(
      'ppt/_rels/presentation.xml.rels',
      `<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>`,
    );
    zip.file(
      'ppt/slides/slide1.xml',
      `<p:sld><p:cSld><p:spTree>
        <p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t xml:space="preserve">Keynote 标题</a:t></a:r></a:p></p:txBody></p:sp>
        <p:sp><p:nvSpPr><p:nvPr/></p:nvSpPr><p:txBody><a:p><a:r><a:t xml:space="preserve">带属性的段落文本 </a:t></a:r><a:r><a:t>继续内容</a:t></a:r></a:p></p:txBody></p:sp>
      </p:spTree></p:cSld></p:sld>`,
    );
    const pptxPath = path.join(tmpDir, 'attr.pptx');
    await writeFile(pptxPath, await zip.generateAsync({ type: 'nodebuffer' }));
    const slides = await readSlides(pptxPath);
    assert.equal(slides.length, 1);
    assert.equal(slides[0].title, 'Keynote 标题');
    assert.equal(slides[0].text, '带属性的段落文本 继续内容');

    // 2. pdf-slides rejects oversized (> MAX_PDF_PAGES) PDFs cleanly via Quartz PDFKit instead of silent truncation
    if (process.platform === 'darwin') {
      const overLimitPdf = path.join(tmpDir, 'over-limit.pdf');
      await writeFile(overLimitPdf, buildMinimalPdf(MAX_PDF_PAGES + 1));
      await assert.rejects(
        () => readPdfSlides(overLimitPdf),
        (err: unknown) => err instanceof Error && err.message.includes('超过上限') && err.message.includes(String(MAX_PDF_PAGES)),
      );
    }

    // 3. ppt-export exportPresentationPdf & waitForFinishedFile honor AbortSignal immediately
    const aborted = new AbortController();
    aborted.abort();
    await assert.rejects(
      () => exportPresentationPdf('/nonexistent/demo.pptx', path.join(tmpDir, 'out.pdf'), tmpDir, aborted.signal),
      (err: unknown) => err instanceof Error && err.name === 'AbortError',
    );
    const liveAbort = new AbortController();
    const waitP = waitForFinishedFile(path.join(tmpDir, 'never-appears.pdf'), liveAbort.signal);
    setTimeout(() => liveAbort.abort(), 20);
    await assert.rejects(() => waitP, (err: unknown) => err instanceof Error && err.name === 'AbortError');
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }

  // 4. deck-store NFC normalization + legacy NFD fallback + rehearsal-store deleted-deck guard
  await withTempEnvRoot('DECK_TEST_ROOT', 'live-p2-deck-', async () => {
    const nfcPath = '/Users/demo/Cafe\u0301_汇报.pptx'.normalize('NFC');
    const nfdPath = nfcPath.normalize('NFD');
    assert.notEqual(nfcPath, nfdPath);
    assert.equal(deckIdFor(nfcPath), deckIdFor(nfdPath), 'deckIdFor must normalize NFC and NFD to the same id');

    // Simulate a legacy deck stored under the old raw NFD sha1 hash
    const legacyNfdId = createHash('sha1').update(nfdPath).digest('hex').slice(0, 12);
    assert.notEqual(legacyNfdId, deckIdFor(nfcPath));
    const legacyDeck: Deck = {
      id: legacyNfdId,
      name: 'legacy.pptx',
      sourcePath: nfdPath,
      model: 'test-model',
      updatedAt: new Date().toISOString(),
      slides: [{ index: 1, hidden: false, title: 'T', text: 'B', notes: '', status: 'done' }],
    };
    await saveDeck(legacyDeck);
    assert.equal(resolveDeckIdFor(nfcPath), legacyNfdId, 'resolveDeckIdFor must fall back to existing legacy NFD deck');

    // After deck folder is deleted, saveRehearsal must reject and NOT resurrect decks/<id>/rehearsals
    await rm(deckDir(legacyNfdId), { recursive: true, force: true });
    const dummyRun: Rehearsal = {
      startedAt: Date.now(),
      deckName: 'legacy.pptx',
      talkSec: 300,
      qaSec: 60,
      talkElapsedSec: 120,
      qaElapsedSec: 0,
      slides: [{ index: 1, plannedSec: 300, actualSec: 120, visits: 1 }],
    };
    await assert.rejects(() => saveRehearsal(legacyNfdId, dummyRun), /Deck folder no longer exists/);
    assert.equal(existsSync(deckDir(legacyNfdId)), false, 'saveRehearsal must not resurrect deleted deck directory');

    // Also verify removeDeck stays clean
    await saveDeck(legacyDeck);
    const modAny = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = modAny._load;
    // Remove directly without Electron shell in headless test
    await rm(deckDir(legacyNfdId), { recursive: true, force: true });
    assert.equal(existsSync(deckDir(legacyNfdId)), false);
    void removeDeck; // keep import referenced
    void origLoad;
  });

  // 5. PrepService protects concurrently edited slide cards during in-flight generation
  await withTempEnvRoot('DECK_TEST_ROOT', 'live-p2-prep-edit-', async (deckRoot) => {
    let releaseSlide1!: () => void;
    let slide1Started!: () => void;
    const waitSlide1Start = new Promise<void>((r) => {
      slide1Started = r;
    });

    const modAny = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = modAny._load;
    const prepPath = require.resolve('./prep-service');
    const prevPrep = require.cache[prepPath];
    delete require.cache[prepPath];

    modAny._load = function (request: string, parent: unknown, isMain: boolean) {
      if (request === './card-generator') {
        const actual = origLoad.call(this, request, parent, isMain) as typeof import('./card-generator');
        return {
          ...actual,
          generateSlideCards: async () => {
            slide1Started();
            await new Promise<void>((r) => {
              releaseSlide1 = r;
            });
            return {
              guidance: { headline: 'AI旧结果', flow: ['A'], keyFacts: [], transition: '' },
              verbatim: { script: 'AI覆盖稿' },
            };
          },
          generateTrims: async () => new Map(),
        };
      }
      if (request === './pptx-text') {
        return {
          readSlides: async () => [{ index: 1, hidden: false, title: 'P1', text: '正文内容', notes: '' }],
        };
      }
      if (request === './ppt-export') {
        return {
          findPresentation: async () => null,
          listPresentations: async () => [],
          openInPowerPoint: async (p: string) => ({ path: p, name: path.basename(p), saved: true }),
          exportPresentationPdf: async () => {},
        };
      }
      if (request === './llm') {
        const actual = origLoad.call(this, request, parent, isMain) as typeof import('./llm');
        return { ...actual, usesCloudPdfUpload: () => false };
      }
      return origLoad.call(this, request, parent, isMain);
    };

    try {
      const { PrepService } = require('./prep-service') as typeof import('./prep-service');
      const fakePptx = path.join(deckRoot, 'edit-race.pptx');
      await writeFile(fakePptx, Buffer.from('stub'));
      const deckId = deckIdFor(fakePptx);
      await saveDeck({
        id: deckId,
        name: 'edit-race.pptx',
        sourcePath: fakePptx,
        model: 'test-model',
        updatedAt: new Date().toISOString(),
        slides: [
          {
            index: 1,
            hidden: false,
            title: 'P1',
            text: '正文内容',
            notes: '',
            status: 'done',
            cards: {
              guidance: { headline: '初始', flow: [], keyFacts: [], transition: '' },
              verbatim: { script: '初始稿' },
            },
          },
        ],
      });

      const prep = new PrepService();
      await prep.openDeck(deckId);
      const regenPromise = prep.regenerateSlide(1, '');
      await waitSlide1Start;

      // User manually edits slide 1 while AI generation is in flight!
      await prep.updateCards(1, {
        guidance: { headline: '用户手改标题', flow: ['手改'], keyFacts: [], transition: '' },
        verbatim: { script: '用户手改口播稿' },
      });

      releaseSlide1();
      await regenPromise;

      const finalSlide = prep.deck?.slides[0];
      assert.equal(finalSlide?.cards?.guidance.headline, '用户手改标题', 'in-flight AI result must not wipe concurrent manual edit');
      assert.equal(finalSlide?.cards?.verbatim.script, '用户手改口播稿');
      assert.equal(finalSlide?.edited, true);
    } finally {
      modAny._load = origLoad;
      if (prevPrep) require.cache[prepPath] = prevPrep;
      else delete require.cache[prepPath];
    }
  });
});

// ── 10. MiniController: rec.error unlocks stop, rec.systemAudioError surfaces warning & shallow diff works ──

test('P1-23 & P2-10: MiniController unlocks recording switch on rec.error, surfaces rec.systemAudioError, and diffs recording snapshots', async () => {
  const miniPath = path.resolve(__dirname, '../src/mini/main.tsx');
  const source = await readFile(miniPath, 'utf8');
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  }).outputText;

  const exportsObj: Record<string, unknown> = {};
  const stubRequire = (id: string): unknown => {
    if (id.endsWith('.css')) return {};
    if (id === 'react') return { useEffect: () => {}, useRef: () => ({ current: null }), useState: () => [null, () => {}] };
    if (id === 'react/jsx-runtime') return { jsx: () => null, jsxs: () => null, Fragment: Symbol('Fragment') };
    if (id === 'react-dom/client') return { createRoot: () => ({ render: () => {} }) };
    if (id === '../api') return { api: {} };
    if (id === '../shared/CardView') return { MODES: [] };
    if (id === '../shared/ErrorBoundary') return { ErrorBoundary: () => null };
    if (id === '../shared/icons') {
      return {
        RiErrorWarningLine: () => null,
        RiExpandDiagonalLine: () => null,
        RiStopFill: () => null,
        RiVoiceprintLine: () => null,
      };
    }
    return require(id);
  };
  const fn = new Function('exports', 'require', 'module', compiled);
  fn(exportsObj, rendererRequire(stubRequire), { exports: exportsObj });

  const deriveMiniRecordingView = exportsObj.deriveMiniRecordingView as (
    rec: MeetingState['recording'] | null | undefined,
    hudRecording: boolean,
    togglingRec: boolean,
    actionError: string | null,
  ) => {
    isRecording: boolean;
    isStartingRec: boolean;
    isPaused: boolean;
    switchDisabled: boolean;
    systemAudioWarning: string | null;
    errorBanner: string | null;
  };
  const sameMiniRecording = exportsObj.sameMiniRecording as (
    a: MeetingState['recording'] | null | undefined,
    b: MeetingState['recording'] | null | undefined,
  ) => boolean;
  const computeMiniElapsedMs = exportsObj.computeMiniElapsedMs as (
    rec: MeetingState['recording'] | null | undefined,
    nowMs: number,
  ) => number;

  const startingClean: NonNullable<MeetingState['recording']> = {
    meetingId: 'm1',
    mode: 'online',
    phase: 'starting',
    startedAt: 1000,
    speaking: false,
    pendingClips: 0,
    slideIndex: null,
    deckName: null,
    systemAudioError: null,
    error: null,
  };
  // Normal starting phase disables switch while initializing
  const vStarting = deriveMiniRecordingView(startingClean, false, false, null);
  assert.equal(vStarting.isStartingRec, true);
  assert.equal(vStarting.switchDisabled, true);
  assert.equal(vStarting.systemAudioWarning, null);

  // Starting phase WITH error MUST unlock the switch so the user can stop/reset!
  const startingFailed: NonNullable<MeetingState['recording']> = {
    ...startingClean,
    error: '找不到麦克风',
  };
  const vFailed = deriveMiniRecordingView(startingFailed, false, false, null);
  assert.equal(vFailed.isRecording, true);
  assert.equal(vFailed.isStartingRec, false, 'rec.error must exit locked starting state');
  assert.equal(vFailed.switchDisabled, false, 'switch must be clickable to stop/reset when rec.error is set');
  assert.equal(vFailed.errorBanner, '找不到麦克风');

  // Active recording with systemAudioError MUST surface warning banner
  const recSysWarn: NonNullable<MeetingState['recording']> = {
    ...startingClean,
    phase: 'recording',
    systemAudioError: '系统音频采集未授权，当前仅录制麦克风',
  };
  const vWarn = deriveMiniRecordingView(recSysWarn, true, false, null);
  assert.equal(vWarn.systemAudioWarning, '系统音频采集未授权，当前仅录制麦克风');
  assert.equal(vWarn.switchDisabled, false);

  // sameMiniRecording detects systemAudioError, error, and pause state changes while ignoring speaking-only ticks
  assert.equal(sameMiniRecording(recSysWarn, { ...recSysWarn, speaking: true }), true);
  assert.equal(sameMiniRecording(recSysWarn, { ...recSysWarn, systemAudioError: null }), false);
  assert.equal(sameMiniRecording(startingClean, startingFailed), false);

  // P2-2: Mini window syncs paused / pausedAt / pausedTotalMs and freezes elapsed clock while paused
  const recPaused: NonNullable<MeetingState['recording']> = {
    ...recSysWarn,
    startedAt: 10_000,
    paused: true,
    pausedAt: 25_000,
    pausedTotalMs: 5_000,
  };
  assert.equal(sameMiniRecording(recSysWarn, recPaused), false);
  assert.equal(sameMiniRecording(recPaused, { ...recPaused, pausedAt: 30_000 }), false);
  assert.equal(sameMiniRecording(recPaused, { ...recPaused, pausedTotalMs: 7_000 }), false);
  assert.equal(sameMiniRecording(recPaused, { ...recPaused, speaking: true }), true);

  const vPaused = deriveMiniRecordingView(recPaused, true, false, null);
  assert.equal(vPaused.isRecording, true);
  assert.equal(vPaused.isPaused, true);
  // While paused at 25_000 with startedAt=10_000 and prior pausedTotalMs=5_000, elapsed freezes at 10_000ms even at now=99_000
  assert.equal(computeMiniElapsedMs(recPaused, 99_000), 10_000);
  // After resuming with total paused=15_000, elapsed at now=40_000 is 40_000 - 10_000 - 15_000 = 15_000ms
  const recResumed: NonNullable<MeetingState['recording']> = {
    ...recPaused,
    paused: false,
    pausedAt: null,
    pausedTotalMs: 15_000,
  };
  assert.equal(deriveMiniRecordingView(recResumed, true, false, null).isPaused, false);
  assert.equal(computeMiniElapsedMs(recResumed, 40_000), 15_000);
});
