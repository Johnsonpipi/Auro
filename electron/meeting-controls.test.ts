import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createWriteStream, existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import Module from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import ts from 'typescript';
import { BeatTracker } from './beat-follow';
import { isEcho, sameWords } from './echo';
import { MEETING_SAMPLE_RATE, mixRawPcmFilesToWav } from './meeting-audio';
import {
  calibrateSessionTimestamps,
  computePausedMsBefore,
  MeetingService,
} from './meeting-service';
import {
  createMeeting,
  listMeetings,
  loadMeeting,
  meetingDir,
  meetingRawPcmPath,
  removeMeeting,
  saveMeeting,
} from './meeting-store';
import { parsePollLine, POLL_SCRIPT, PowerPointBridge } from './ppt-bridge';
import { rendererRequire } from './test-support/renderer-locale';
import { TranscribeError } from './transcriber';
import type { MeetingState } from './types';
import { WikiService } from './wiki-service';

let tmpRoot = '';
let prevMeetingRoot: string | undefined;
let prevWikiRoot: string | undefined;

function makeTone(seconds: number, amplitude = 0.25, freqHz = 440, sampleRate = MEETING_SAMPLE_RATE): Int16Array {
  const n = Math.round(seconds * sampleRate);
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = Math.round(Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * amplitude * 32767);
  }
  return out;
}

async function withIsolatedRoots<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  const prevM = process.env.MEETING_TEST_ROOT;
  const prevW = process.env.WIKI_TEST_ROOT;
  process.env.MEETING_TEST_ROOT = path.join(dir, 'meetings');
  process.env.WIKI_TEST_ROOT = path.join(dir, 'wikis');
  try {
    return await fn(dir);
  } finally {
    if (prevM === undefined) delete process.env.MEETING_TEST_ROOT;
    else process.env.MEETING_TEST_ROOT = prevM;
    if (prevW === undefined) delete process.env.WIKI_TEST_ROOT;
    else process.env.WIKI_TEST_ROOT = prevW;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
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

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'auro-meeting-controls-test-'));
  prevMeetingRoot = process.env.MEETING_TEST_ROOT;
  prevWikiRoot = process.env.WIKI_TEST_ROOT;
  process.env.MEETING_TEST_ROOT = path.join(tmpRoot, 'meetings');
  process.env.WIKI_TEST_ROOT = path.join(tmpRoot, 'wikis');
});

after(async () => {
  if (prevMeetingRoot === undefined) delete process.env.MEETING_TEST_ROOT;
  else process.env.MEETING_TEST_ROOT = prevMeetingRoot;
  if (prevWikiRoot === undefined) delete process.env.WIKI_TEST_ROOT;
  else process.env.WIKI_TEST_ROOT = prevWikiRoot;
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
});

// ── Pause, Resume, Discard & Active Recording Controls ───────────────────────

test('MeetingService pauseRecording / resumeRecording sends listen:set-paused, freezes speaking, and tracks pausedTotalMs', async () => {
  const sentMessages: Array<{ ch: string; payload: unknown }> = [];
  const fakeListener = {
    isDestroyed: () => false,
    close: () => {},
    destroy: () => {},
    webContents: {
      id: 901,
      send: (ch: string, payload: unknown) => {
        sentMessages.push({ ch, payload });
      },
    },
  };

  const svc = new MeetingService({ preload: '/fake/preload.js', page: 'listen' }, new WikiService());
  const session = await createMeeting({ mode: 'offline', status: 'recording', title: '暂停恢复测试', startedAt: Date.now() - 5000 });
  const svcAny = svc as any;
  svcAny.listener = fakeListener;
  svcAny.recordingSession = session;
  svcAny.recording = {
    meetingId: session.id,
    mode: 'offline',
    phase: 'recording',
    startedAt: session.startedAt,
    paused: false,
    pausedAt: null,
    pausedTotalMs: 0,
    speaking: true,
    systemAudioError: null,
    error: null,
    pendingClips: 0,
    slideIndex: null,
    deckName: null,
  };

  const pausedState = svc.pauseRecording();
  assert.equal(pausedState.recording?.paused, true);
  assert.equal(pausedState.recording?.speaking, false);
  assert.ok(typeof pausedState.recording?.pausedAt === 'number');
  assert.deepEqual(sentMessages[sentMessages.length - 1], { ch: 'listen:set-paused', payload: true });

  svc.onVoice(true, false);
  assert.equal(svc.state().recording?.speaking, false);

  svcAny.recording.pausedAt = Date.now() - 2500;

  const resumedState = svc.resumeRecording();
  assert.equal(resumedState.recording?.paused, false);
  assert.equal(resumedState.recording?.pausedAt, null);
  assert.ok((resumedState.recording?.pausedTotalMs ?? 0) >= 2400);
  assert.deepEqual(sentMessages[sentMessages.length - 1], { ch: 'listen:set-paused', payload: false });

  await removeMeeting(session.id);
});

test('MeetingService discardRecording stops capture without finalizing and deletes the meeting cleanly', async () => {
  const notices: Array<{ kind: string; text: string }> = [];
  const svc = new MeetingService({ preload: '/fake/preload.js', page: 'listen' }, new WikiService());
  svc.on('notice', (n: { kind: string; text: string }) => notices.push(n));

  const session = await createMeeting({ mode: 'offline', status: 'recording', title: '丢弃录音测试', startedAt: Date.now() - 3000 });
  const dirPath = meetingDir(session.id);
  assert.equal(existsSync(dirPath), true);

  let closedListener = false;
  const svcAny = svc as any;
  svcAny.listener = {
    isDestroyed: () => closedListener,
    close: () => {
      closedListener = true;
    },
    destroy: () => {
      closedListener = true;
    },
    webContents: { id: 902, send: () => {} },
  };
  svcAny.recordingSession = session;
  svcAny.activeMeeting = session;
  svcAny.recordingRuntime = {
    session,
    heardClips: [],
    lastTranscriptText: '',
    inFlightClips: new Set(),
    inFlightMeta: new Map(),
    queuedClips: [],
    hotwordCache: null,
    abortController: new AbortController(),
  };
  svcAny.recording = {
    meetingId: session.id,
    mode: 'offline',
    phase: 'recording',
    startedAt: session.startedAt,
    paused: false,
    pausedAt: null,
    pausedTotalMs: 0,
    speaking: false,
    systemAudioError: null,
    error: null,
    pendingClips: 0,
    slideIndex: null,
    deckName: null,
  };

  const ok = await svc.discardRecording();
  assert.equal(ok, true);
  assert.equal(closedListener, true);
  assert.equal(svc.state().recording, null);
  assert.equal(await loadMeeting(session.id), null);
  assert.ok(notices.some((n) => /已丢弃本次录音/.test(n.text)));
});

test('MeetingService discardRecording rolls back list/state and reports error when removeMeeting fails or throws', async () => {
  for (const mode of ['returns-false', 'throws'] as const) {
    const notices: Array<{ kind: string; text: string }> = [];
    const failingRemove = async () => {
      if (mode === 'throws') throw new Error('EPERM: trash failed');
      return false;
    };
    const svc = new MeetingService(
      { preload: '/fake/preload.js', page: 'listen' },
      new WikiService(),
      undefined,
      undefined,
      600,
      failingRemove,
    );
    svc.on('notice', (n: { kind: string; text: string }) => notices.push(n));

    const session = await createMeeting({
      mode: 'offline',
      status: 'recording',
      title: `丢弃失败回滚-${mode}`,
      startedAt: Date.now() - 4000,
    });
    const svcAny = svc as any;
    svcAny.listener = {
      isDestroyed: () => false,
      close: () => {},
      destroy: () => {},
      webContents: { id: 903, send: () => {} },
    };
    svcAny.recordingSession = session;
    svcAny.activeMeeting = session;
    svcAny.recordingRuntime = {
      session,
      heardClips: [],
      lastTranscriptText: '',
      inFlightClips: new Set(),
      inFlightMeta: new Map(),
      queuedClips: [],
      hotwordCache: null,
      abortController: new AbortController(),
    };
    svcAny.recording = {
      meetingId: session.id,
      mode: 'offline',
      phase: 'recording',
      startedAt: session.startedAt,
      paused: false,
      pausedAt: null,
      pausedTotalMs: 0,
      speaking: false,
      systemAudioError: null,
      error: null,
      pendingClips: 0,
      slideIndex: null,
      deckName: null,
    };

    const ok = await svc.discardRecording();
    assert.equal(ok, false, `mode=${mode} must return false on delete failure`);
    assert.ok(notices.some((n) => n.kind === 'error' && /丢弃录音失败/.test(n.text)));
    assert.ok(!notices.some((n) => /已丢弃本次录音/.test(n.text)));

    const state = svc.state();
    assert.ok(state.meetings.some((m) => m.id === session.id));
    assert.equal(state.activeMeeting?.id, session.id);
    const persisted = await loadMeeting(session.id);
    assert.ok(persisted);
    assert.equal(persisted.status, 'failed');
    assert.ok(await svc.openMeeting(session.id));

    await removeMeeting(session.id);
  }
});

test('MeetingService updateDeckContext subtracts paused duration so post-pause slide flips align with speech timestamps', async () => {
  const svc = new MeetingService({ preload: '/fake/preload.js', page: 'listen' }, new WikiService());
  const now = Date.now();
  const session = await createMeeting({
    mode: 'online',
    status: 'recording',
    title: '暂停后翻页对齐测试',
    startedAt: now - 65_000,
    deckId: 'deck-pause-1',
    deckName: '汇报.pptx',
  });
  const svcAny = svc as any;
  svcAny.recordingSession = session;
  svcAny.slideTimeline = [{ atMs: 0, slideIndex: 1 }];
  svcAny.ctx = {
    isPresenting: true,
    deckId: 'deck-pause-1',
    deckName: '汇报.pptx',
    slideIndex: 1,
    slideTerms: [],
    projectId: null,
  };
  svcAny.recording = {
    meetingId: session.id,
    mode: 'online',
    phase: 'recording',
    startedAt: now - 65_000,
    paused: false,
    pausedAt: null,
    pausedTotalMs: 60_000,
    speaking: false,
    systemAudioError: null,
    error: null,
    pendingClips: 0,
    slideIndex: 1,
    deckName: '汇报.pptx',
  };

  svc.setPresentationContext({
    isPresenting: true,
    deckId: 'deck-pause-1',
    deckName: '汇报.pptx',
    slideIndex: 2,
    slideTerms: [],
    projectId: null,
  });

  const timeline = (svcAny.slideTimeline ?? []) as Array<{ atMs: number; slideIndex: number }>;
  assert.equal(timeline.length, 2);
  assert.equal(timeline[1].slideIndex, 2);
  assert.ok(timeline[1].atMs >= 4_000 && timeline[1].atMs <= 7_000);

  svcAny.recording.paused = true;
  svcAny.recording.pausedAt = now - 2_000;
  svc.setPresentationContext({
    isPresenting: true,
    deckId: 'deck-pause-1',
    deckName: '汇报.pptx',
    slideIndex: 3,
    slideTerms: [],
    projectId: null,
  });
  assert.equal(timeline.length, 3);
  assert.equal(timeline[2].slideIndex, 3);
  assert.ok(timeline[2].atMs >= 2_000 && timeline[2].atMs <= 4_500);

  await removeMeeting(session.id);
});

// ── Active Timeline Alignment, Stop/Start Races & Live Guards ────────────────

test('P1-17: computePausedMsBefore tracks multiple closed/open intervals accurately', () => {
  const intervals = [
    { start: 10_000, end: 25_000 },
    { start: 40_000, end: 50_000 },
    { start: 70_000, end: null },
  ];
  assert.equal(computePausedMsBefore(intervals, 5_000), 0);
  assert.equal(computePausedMsBefore(intervals, 10_000), 0);
  assert.equal(computePausedMsBefore(intervals, 18_000), 8_000);
  assert.equal(computePausedMsBefore(intervals, 30_000), 15_000);
  assert.equal(computePausedMsBefore(intervals, 45_000), 20_000);
  assert.equal(computePausedMsBefore(intervals, 60_000), 25_000);
  assert.equal(computePausedMsBefore(intervals, 80_000), 35_000);
});

test('P1-17: pause before first PCM chunk does not double-deduct originShiftMs or squash timestamps/durationMs to zero', async () => {
  await withIsolatedRoots('auro-p1-17-prechunk-', async (dir) => {
    const wiki = new WikiService();
    await wiki.init();
    const svc = new MeetingService({ preload: '', page: 'listen' }, wiki);
    await svc.init();

    const now = Date.now();
    const startedAt = now - 50_000;
    const session = await createMeeting({
      mode: 'online',
      status: 'recording',
      title: '首块前暂停校准测试',
      startedAt,
    });
    const svcAny = svc as any;
    const micPath = path.join(dir, 'prechunk.mic.pcm');
    svcAny.recordingSession = session;
    svcAny.activeMeeting = session;
    svcAny.pauseIntervals = [{ start: startedAt + 1_000, end: startedAt + 31_000 }];
    svcAny.recording = {
      meetingId: session.id,
      mode: 'online',
      phase: 'recording',
      startedAt,
      paused: false,
      pausedAt: null,
      pausedTotalMs: 30_000,
      speaking: false,
      systemAudioError: null,
      error: null,
      pendingClips: 0,
      slideIndex: null,
      deckName: null,
    };
    svcAny.recordingRuntime = {
      session,
      heardClips: [],
      lastTranscriptText: '',
      inFlightClips: new Set(),
      inFlightMeta: new Map(),
      queuedClips: [],
      hotwordCache: null,
      abortController: new AbortController(),
    };
    svcAny.micWriter = {
      channel: 'mic',
      stream: createWriteStream(micPath),
      path: micPath,
      firstChunkAt: null,
      firstChunkActiveOffsetMs: null,
      bytesWritten: 0,
      failed: false,
      errorMessage: null,
    };

    svc.onPcmChunk({
      channel: 'mic',
      sampleRate: MEETING_SAMPLE_RATE,
      startedAt: startedAt + 32_000,
      pcm: new ArrayBuffer(3200),
    });
    assert.equal(svcAny.micWriter.firstChunkActiveOffsetMs, 2_000);

    session.segments.push({ id: 'seg_1', speaker: 'self', startMs: 6_000, endMs: 9_000, text: '恢复后的发言内容' });
    session.bookmarks.push({ id: 'bm_1', atMs: 8_000, note: '重点', slideIndex: null });

    const stopped = await svc.stopRecording({ skipFinalize: true });
    assert.ok(stopped);
    assert.equal(stopped.segments[0].startMs, 4_000);
    assert.equal(stopped.segments[0].endMs, 7_000);
    assert.equal(stopped.bookmarks[0].atMs, 6_000);
    assert.ok(stopped.durationMs >= 16_000 && stopped.durationMs <= 21_000);
  });
});

test('P1-17: dual-track chunks straddling a 60s pause align by active offset (not wall-clock) and mixRawPcmFilesToWav supports 0ms offset', async () => {
  await withIsolatedRoots('auro-p1-17-dual-', async (dir) => {
    const wiki = new WikiService();
    await wiki.init();
    const svc = new MeetingService({ preload: '', page: 'listen' }, wiki);
    await svc.init();

    const startedAt = Date.now() - 80_000;
    const session = await createMeeting({
      mode: 'online',
      status: 'recording',
      title: '双轨跨暂停对齐测试',
      startedAt,
    });
    const svcAny = svc as any;
    const micPath = path.join(dir, 'dual.mic.pcm');
    const remPath = path.join(dir, 'dual.remote.pcm');
    svcAny.recordingSession = session;
    svcAny.recording = {
      meetingId: session.id,
      mode: 'online',
      phase: 'recording',
      startedAt,
      paused: false,
      pausedAt: null,
      pausedTotalMs: 0,
      speaking: false,
      systemAudioError: null,
      error: null,
      pendingClips: 0,
      slideIndex: null,
      deckName: null,
    };
    svcAny.micWriter = {
      channel: 'mic',
      stream: createWriteStream(micPath),
      path: micPath,
      firstChunkAt: null,
      firstChunkActiveOffsetMs: null,
      bytesWritten: 0,
      failed: false,
      errorMessage: null,
    };
    svcAny.remoteWriter = {
      channel: 'remote',
      stream: createWriteStream(remPath),
      path: remPath,
      firstChunkAt: null,
      firstChunkActiveOffsetMs: null,
      bytesWritten: 0,
      failed: false,
      errorMessage: null,
    };

    svc.onPcmChunk({
      channel: 'mic',
      sampleRate: MEETING_SAMPLE_RATE,
      startedAt,
      pcm: makeTone(1.0, 0.2).buffer as ArrayBuffer,
    });
    assert.equal(svcAny.micWriter.firstChunkActiveOffsetMs, 0);

    svcAny.pauseIntervals = [{ start: startedAt + 1_000, end: startedAt + 61_000 }];
    svcAny.recording.pausedTotalMs = 60_000;

    svc.onPcmChunk({
      channel: 'remote',
      sampleRate: MEETING_SAMPLE_RATE,
      startedAt: startedAt + 62_000,
      pcm: makeTone(1.0, 0.2, 660).buffer as ArrayBuffer,
    });
    assert.equal(svcAny.remoteWriter.firstChunkActiveOffsetMs, 2_000);

    await new Promise<void>((r) => svcAny.micWriter.stream.end(r));
    await new Promise<void>((r) => svcAny.remoteWriter.stream.end(r));

    const outWav = path.join(dir, 'aligned.wav');
    const wav = await mixRawPcmFilesToWav({
      micPath,
      remotePath: remPath,
      micStartMs: svcAny.micWriter.firstChunkActiveOffsetMs,
      remoteStartMs: svcAny.remoteWriter.firstChunkActiveOffsetMs,
      outWavPath: outWav,
      sampleRate: MEETING_SAMPLE_RATE,
      stereo: true,
    });
    assert.ok(wav);
    assert.ok(wav.durationMs >= 2_950 && wav.durationMs <= 3_050);
  });
});

test('P1-17: late pre-pause clip uses pausedMsBefore(clip.startedAt) and flushRecordingSessionSnapshot deducts pause duration', async () => {
  await withIsolatedRoots('auro-p1-17-clip-flush-', async () => {
    const wiki = new WikiService();
    await wiki.init();
    const svc = new MeetingService({ preload: '', page: 'listen' }, wiki, undefined, async () => '暂停前说的话', 5);
    await svc.init();

    const now = Date.now();
    const startedAt = now - 50_000;
    const session = await createMeeting({
      mode: 'online',
      status: 'recording',
      title: '迟到片段与定时落盘测试',
      startedAt,
    });
    const svcAny = svc as any;
    svcAny.recordingSession = session;
    svcAny.activeMeeting = session;
    svcAny.pauseIntervals = [
      { start: startedAt + 10_000, end: startedAt + 40_000 },
      { start: now - 5_000, end: null },
    ];
    svcAny.recording = {
      meetingId: session.id,
      mode: 'online',
      phase: 'recording',
      startedAt,
      paused: true,
      pausedAt: now - 5_000,
      pausedTotalMs: 30_000,
      speaking: false,
      systemAudioError: null,
      error: null,
      pendingClips: 0,
      slideIndex: null,
      deckName: null,
    };
    svcAny.recordingRuntime = {
      session,
      heardClips: [],
      lastTranscriptText: '',
      inFlightClips: new Set(),
      inFlightMeta: new Map(),
      queuedClips: [],
      hotwordCache: null,
      abortController: new AbortController(),
    };

    svc.onClip({
      channel: 'mic',
      sampleRate: MEETING_SAMPLE_RATE,
      startedAt: startedAt + 5_000,
      endedAt: startedAt + 8_000,
      spokeUntil: startedAt + 8_000,
      pcm: new ArrayBuffer(3200),
    });

    await Promise.all([...svcAny.recordingRuntime.inFlightClips]);
    assert.equal(session.segments.length, 1);
    assert.equal(session.segments[0].startMs, 5_000);
    assert.equal(session.segments[0].endMs, 8_000);

    await svcAny.flushRecordingSessionSnapshot();
    const persisted = await loadMeeting(session.id);
    assert.ok(persisted);
    assert.ok(persisted.durationMs >= 13_500 && persisted.durationMs <= 16_500);
  });
});

test('P1-22: stopRecording({ skipFinalize: true }) preserves inFlightMeta/queuedClips in failedRanges and calibrates durationMs by originShiftMs', async () => {
  await withIsolatedRoots('auro-p1-22-skip-', async (dir) => {
    const wikiService = new WikiService();
    await wikiService.init();
    const svc = new MeetingService({ preload: '', page: 'listen' }, wikiService);
    await svc.init();

    const startedAt = Date.now() - 20_000;
    const session = await createMeeting({
      mode: 'online',
      status: 'recording',
      title: '退出保护测试',
      startedAt,
    });
    session.segments = [{ id: 's1', speaker: 'self', startMs: 6_000, endMs: 9_000, text: '已转写片段' }];
    await saveMeeting(session);

    const fakeTask = new Promise<void>(() => {});
    const inFlightMeta = new Map([[fakeTask, { startMs: 10_000, endMs: 14_000, channel: 'remote' as const }]]);
    const queuedClips = [
      {
        channel: 'mic' as const,
        clip: { pcm: Buffer.alloc(0), sampleRate: 16000, startedAt: startedAt + 14_000, endedAt: startedAt + 18_000 },
        startMs: 14_000,
        endMs: 18_000,
        slideAtClip: null,
      },
    ];

    const svcAny = svc as any;
    svcAny.recording = {
      meetingId: session.id,
      mode: 'online',
      startedAt,
      micSpeaking: false,
      remoteSpeaking: false,
      pendingClips: 2,
      slideIndex: null,
      deckName: null,
      error: null,
    };
    svcAny.recordingSession = session;
    svcAny.recordingRuntime = {
      session,
      abortController: new AbortController(),
      inFlightClips: new Set([fakeTask]),
      inFlightMeta,
      queuedClips,
      heardClips: [],
      lastTranscriptText: '',
      hotwordCache: null,
    };
    const dummyMicPath = path.join(dir, 'dummy-mic.pcm');
    svcAny.micWriter = {
      channel: 'mic',
      stream: createWriteStream(dummyMicPath),
      path: dummyMicPath,
      firstChunkAt: startedAt + 5_000,
      bytesWritten: 32_000,
      failed: false,
      errorMessage: null,
    };

    const stopped = await svc.stopRecording({ skipFinalize: true });
    assert.ok(stopped);
    assert.equal(stopped.recoveredPcm, true);
    assert.ok(stopped.failedRanges && stopped.failedRanges.length >= 2);
    assert.ok(stopped.failedRanges.some((r) => r.startMs === 5_000 && r.endMs === 9_000));
    assert.ok(stopped.failedRanges.some((r) => r.startMs === 9_000 && r.endMs === 13_000));
    assert.ok(stopped.durationMs >= 13_000 && stopped.durationMs < 18_000);
    assert.match(stopped.error ?? '', /补转失败时段/);
  });
});

test('P1-20: retranscribe and reprocess reject active recording without deleting live raw PCM files', async () => {
  await withIsolatedRoots('auro-p1-20-live-guard-', async () => {
    const wiki = new WikiService();
    await wiki.init();
    const notices: Array<{ kind: string; text: string }> = [];
    const svc = new MeetingService({ preload: '', page: 'listen' }, wiki);
    svc.on('notice', (n: { kind: string; text: string }) => notices.push(n));
    await svc.init();

    const rec = await createMeeting({ mode: 'online', status: 'recording', title: '活录音防重转测试' });
    const rawMic = meetingRawPcmPath(rec.id, 'mic');
    const rawRem = meetingRawPcmPath(rec.id, 'remote');
    await writeFile(rawMic, Buffer.from(makeTone(1.0).buffer));
    await writeFile(rawRem, Buffer.from(makeTone(1.0, 0.2, 660).buffer));

    const svcAny = svc as any;
    svcAny.recordingSession = rec;
    svcAny.recording = {
      meetingId: rec.id,
      mode: 'online',
      phase: 'recording',
      startedAt: rec.startedAt,
      paused: false,
      pausedAt: null,
      pausedTotalMs: 0,
      speaking: false,
      systemAudioError: null,
      error: null,
      pendingClips: 0,
      slideIndex: null,
      deckName: null,
    };

    assert.equal(await svc.retranscribe(rec.id), null);
    assert.equal(await svc.reprocess(rec.id), null);
    assert.equal(existsSync(rawMic), true);
    assert.equal(existsSync(rawRem), true);
    assert.ok(notices.some((n) => n.kind === 'warning' && /正在录音中/.test(n.text)));
  });
});

test('P2-20: stopRecording forcibly calls win.destroy() if listener window ignores win.close() after 260ms grace period', async () => {
  await withIsolatedRoots('auro-p2-20-destroy-', async () => {
    const wiki = new WikiService();
    await wiki.init();
    const svc = new MeetingService({ preload: '', page: 'listen' }, wiki);
    await svc.init();

    const session = await createMeeting({ mode: 'offline', status: 'recording', title: '卡顿监听窗强杀测试' });
    let closeCalled = false;
    let destroyCalled = false;
    const svcAny = svc as any;
    svcAny.listener = {
      isDestroyed: () => destroyCalled,
      close: () => {
        closeCalled = true;
      },
      destroy: () => {
        destroyCalled = true;
      },
      webContents: { id: 999, send: () => {} },
    };
    svcAny.recordingSession = session;
    svcAny.activeMeeting = session;
    svcAny.recording = {
      meetingId: session.id,
      mode: 'offline',
      phase: 'recording',
      startedAt: session.startedAt,
      paused: false,
      pausedAt: null,
      pausedTotalMs: 0,
      speaking: false,
      systemAudioError: null,
      error: null,
      pendingClips: 0,
      slideIndex: null,
      deckName: null,
    };

    await svc.stopRecording({ skipFinalize: true });
    assert.equal(closeCalled, true);
    assert.equal(destroyCalled, true);
  });
});

test('meeting-service: stopRecording during startRecording opening aborts cleanly without stranded recording', async () => {
  await withIsolatedRoots('auro-mtg-race-', async (dir) => {
    let resolveAsk!: (granted: boolean) => void;
    let windowsCreated = 0;

    class FakeWindow extends EventEmitter {
      webContents = Object.assign(new EventEmitter(), {
        id: 1,
        mainFrame: {},
        session: { setDisplayMediaRequestHandler: () => {} },
      });
      destroyed = false;
      constructor() {
        super();
        windowsCreated += 1;
      }
      isDestroyed() {
        return this.destroyed;
      }
      destroy() {
        this.destroyed = true;
      }
      close() {
        this.destroyed = true;
        this.emit('closed');
      }
    }

    const modAny = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = modAny._load;
    const msPath = require.resolve('./meeting-service');
    const prevMs = require.cache[msPath];
    delete require.cache[msPath];

    modAny._load = function (request: string, parent: unknown, isMain: boolean) {
      if (request === 'electron') {
        return {
          BrowserWindow: FakeWindow,
          systemPreferences: {
            getMediaAccessStatus: () => 'not-determined',
            askForMediaAccess: () => new Promise<boolean>((r) => (resolveAsk = r)),
          },
          app: { getPath: () => dir },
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
      await wiki.init();
      const svc = new MockedMeetingService({ preload: '', page: 'listen' }, wiki);
      await svc.init();

      const startP = svc.startRecording({ mode: 'offline', title: 'Aborted Start' });
      await new Promise((r) => setTimeout(r, 10));
      const stopP = svc.stopRecording();
      resolveAsk(true);

      const [started, stopped] = await Promise.all([startP, stopP]);
      assert.equal(started, null);
      assert.equal(stopped, null);
      assert.equal(svc.isRecording, false);
      assert.equal(windowsCreated, 0);
      assert.equal((await listMeetings()).length, 0);
    } finally {
      modAny._load = origLoad;
      if (prevMs) require.cache[msPath] = prevMs;
      else delete require.cache[msPath];
    }
  });
});

test('P1-23 & P1-24: MeetingService tears down cleanly on fatal boot error, bounds online ASR, retries, clears error & captures failedRanges', async () => {
  await withIsolatedRoots('live-p1-mtg-', async (dir) => {
    const createdWindows: FakeMeetingWindow[] = [];

    class FakeMeetingWindow extends EventEmitter {
      webContents: EventEmitter & {
        id: number;
        mainFrame: object;
        session: { setDisplayMediaRequestHandler: (fn: unknown) => void };
      };
      destroyed = false;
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
          app: { getPath: () => dir },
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

      const svcBoot = new MockedMeetingService({ preload: '/fake/preload.js', page: 'listen' }, wiki);
      const bootSession = await svcBoot.startRecording({ mode: 'offline', title: '无麦克风启动失败' });
      assert.ok(bootSession);
      assert.equal(svcBoot.state().recording?.phase, 'starting');
      const bootWin = createdWindows[0];

      svcBoot.onListenerError('找不到麦克风');
      assert.equal(svcBoot.state().recording, null);
      assert.equal(bootWin.destroyed, true);

      await new Promise((r) => setTimeout(r, 30));
      const persistedBoot = await loadMeeting(bootSession.id);
      assert.equal(persistedBoot?.status, 'failed');
      assert.equal(persistedBoot?.error, '找不到麦克风');
      assert.equal(existsSync(meetingRawPcmPath(bootSession.id, 'mic')), false);
      svcBoot.shutdown();

      let currentInFlight = 0;
      let maxInFlight = 0;
      let callIndex = 0;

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
            if (id === 1) throw new TranscribeError('upstream 503', 503);
            if (id === 2) throw new TranscribeError('bad audio payload', 400);
            await new Promise<void>((resolve) => setTimeout(resolve, 10));
            if (sig?.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
            return `在线转写片段 ${id}`;
          } finally {
            currentInFlight -= 1;
          }
        },
        5,
      );

      const onlineSession = await svcOnline.startRecording({ mode: 'online', title: '线上容错测试' });
      assert.ok(onlineSession);
      svcOnline.onListenerReady();

      const baseAt = onlineSession.startedAt + 1000;
      const sampleBuf = new Int16Array(1600).fill(500).buffer;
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

      const waitDeadline = Date.now() + 2000;
      while (Date.now() < waitDeadline && (svcOnline.state().recording?.pendingClips ?? 0) > 0) {
        await new Promise((r) => setTimeout(r, 10));
      }

      assert.ok(maxInFlight <= 3);
      assert.equal(svcOnline.state().recording?.error, null);
      const liveStateSession = svcOnline.state().activeMeeting;
      assert.ok(liveStateSession && liveStateSession.segments.length >= 5);
      assert.equal(liveStateSession?.failedRanges?.length, 1);
      assert.match(liveStateSession!.failedRanges![0].error, /bad audio payload/);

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

// ── Live Prompter: PowerPointBridge, Follower, BeatTracker, Echo, Mic & Mini ──

test('P1-22: PowerPointBridge parses ERR|-1743 and ERR|-1712 cleanly and restarts hung osascript via watchdog', async () => {
  const denied = parsePollLine('ERR|-1743|Not authorized to send Apple events to Microsoft PowerPoint');
  assert.equal(denied.kind, 'error');
  assert.match(denied.message, /没有自动化权限/);

  const timedOut = parsePollLine('ERR|-1712|AppleEvent timed out');
  assert.equal(timedOut.kind, 'error');
  assert.match(timedOut.message, /PowerPoint 响应超时/);

  assert.match(POLL_SCRIPT, /with timeout of 3 seconds/);
  assert.match(POLL_SCRIPT, /errNum is -1743/);
  assert.match(POLL_SCRIPT, /errNum is -1712/);

  const spawned: FakeChildProcess[] = [];
  const states: Array<ReturnType<typeof parsePollLine>> = [];
  const bridge = new PowerPointBridge({
    hasPowerPoint: async () => true,
    spawnProcess: () => {
      const p = new FakeChildProcess();
      spawned.push(p);
      return p as unknown as ChildProcess;
    },
    restartDelayMs: 20,
    killEscalationMs: 20,
    watchdogTimeoutMs: 45,
  });
  bridge.on('state', (s) => states.push(s));

  bridge.start();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(spawned.length, 1);

  spawned[0].stderr.emit('data', 'ERR|-1743|Not authorized to send Apple events to Microsoft PowerPoint\n');
  assert.equal(states.length, 1);
  assert.equal(states[0].kind, 'error');
  assert.match((states[0] as { kind: 'error'; message: string }).message, /没有自动化权限/);

  await new Promise((r) => setTimeout(r, 100));
  assert.ok(spawned[0].kills.includes('SIGTERM'));
  assert.ok(spawned.length >= 2);

  bridge.stop();
});

test('follower: loadPage failure and render-process-gone destroy window; turnTo & close abort in-flight ASR', async () => {
  await withIsolatedRoots('auro-follow-p2-', async (dir) => {
    let failLoadPage = true;
    const createdWindows: FakeWin[] = [];
    const seenSignals: Array<AbortSignal | undefined> = [];

    class FakeWin extends EventEmitter {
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
          BrowserWindow: FakeWin,
          systemPreferences: {
            getMediaAccessStatus: () => 'granted',
            askForMediaAccess: async () => true,
          },
          app: { getPath: () => dir },
        };
      }
      if (request === './pages') {
        return {
          loadPage: async () => {
            if (failLoadPage) throw new Error('load failed');
          },
        };
      }
      if (request === './transcriber') {
        return {
          encodeWav: () => Buffer.alloc(0),
          hotwordList: () => [],
          transcribe: (_buf: Buffer, _hints: unknown, _settings: unknown, signal?: AbortSignal) => {
            seenSignals.push(signal);
            return new Promise<string>((_resolve, reject) => {
              signal?.addEventListener('abort', () =>
                reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
              );
            });
          },
        };
      }
      return origLoad.call(this, request, parent, isMain);
    };

    try {
      const { Follower } = require('./follower') as typeof import('./follower');
      const follower = new Follower({ preload: '', page: 'listen' });

      follower.sync({ page: 'd:1', script: '第一句。\n\n第二句。', terms: [] });
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(createdWindows.length, 1);
      assert.equal(createdWindows[0].destroyed, true);
      assert.equal(follower.active, false);

      failLoadPage = false;
      follower.sync({ page: 'd:1', script: '第一句。\n\n第二句。', terms: [] });
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(createdWindows.length, 2);
      assert.equal(follower.active, true);

      const now = Date.now() + 5;
      const clip1 = follower.onClip({ pcm: new Float32Array(8).buffer, sampleRate: 16000, startedAt: now, endedAt: now + 50 });
      assert.equal(seenSignals.length, 1);
      assert.equal(seenSignals[0]?.aborted, false);

      follower.sync({ page: 'd:2', script: '下一页。', terms: [] });
      assert.equal(seenSignals[0]?.aborted, true);
      await clip1;

      const clip2 = follower.onClip({ pcm: new Float32Array(8).buffer, sampleRate: 16000, startedAt: Date.now() + 5, endedAt: Date.now() + 50 });
      assert.equal(seenSignals.length, 2);
      assert.equal(seenSignals[1]?.aborted, false);

      createdWindows[1].webContents.emit('render-process-gone');
      assert.equal(createdWindows[1].destroyed, true);
      assert.equal(follower.active, false);

      follower.sync(null);
      assert.equal(seenSignals[1]?.aborted, true);
      await clip2;
    } finally {
      modAny._load = origLoad;
      if (prevFollower) require.cache[followerPath] = prevFollower;
      else delete require.cache[followerPath];
    }
  });
});

test('P1-25 & P1-26: Follower accepts preroll-straddling opening clip, drops stale clip, caps concurrency <= 2, and tears down on onListenerError', async () => {
  await withIsolatedRoots('live-p1-follow-', async (dir) => {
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
          app: { getPath: () => dir },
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

      follower.onListenerReady();
      assert.equal(follower.ready, true);

      const now = Date.now();
      const buf = new Int16Array(16).buffer;

      await follower.onClip({
        pcm: buf,
        sampleRate: 16000,
        startedAt: now - 2500,
        endedAt: now + 50,
        spokeUntil: now - 100,
      });
      assert.equal(resolvers.length, 0);

      const pOpen = follower.onClip({
        pcm: buf,
        sampleRate: 16000,
        startedAt: now - 380,
        endedAt: now + 1500,
        spokeUntil: now + 1200,
      });
      assert.equal(resolvers.length, 1);

      const others = [
        follower.onClip({ pcm: buf, sampleRate: 16000, startedAt: now + 1600, endedAt: now + 2600 }),
        follower.onClip({ pcm: buf, sampleRate: 16000, startedAt: now + 2700, endedAt: now + 3700 }),
        follower.onClip({ pcm: buf, sampleRate: 16000, startedAt: now + 3800, endedAt: now + 4800 }),
        follower.onClip({ pcm: buf, sampleRate: 16000, startedAt: now + 4900, endedAt: now + 5900 }),
      ];
      assert.equal(maxActiveCalls, 2);
      assert.equal(resolvers.length, 2);

      while (resolvers.length > 0) {
        const fn = resolvers.shift()!;
        fn('第一句开场白');
        await new Promise((r) => setTimeout(r, 5));
      }
      await Promise.all([pOpen, ...others]);

      let changedOnErr = 0;
      follower.on('changed', () => {
        changedOnErr += 1;
      });
      follower.onListenerError('麦克风采集已中断');
      assert.equal(follower.active, false);
      assert.equal(follower.ready, false);
      assert.equal(createdWindows[0].destroyed, true);
      assert.equal(changedOnErr, 1);

      follower.sync(null);
    } finally {
      modAny._load = origLoad;
      if (prevFollower) require.cache[followerPath] = prevFollower;
      else delete require.cache[followerPath];
    }
  });
});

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

  const t1 = new BeatTracker(longScript);
  assert.equal(t1.heard('首先我们可以看到这陶架构在数据安全上的核心设计'), true);
  assert.equal(t1.beat(), 0);

  const t2 = new BeatTracker(longScript);
  assert.equal(t2.heard('我们可以看到这套架构真正做到了低侵入高安全与极速上线'), false);
  assert.equal(t2.beat(), 0);
  assert.equal(t2.heard('真正做到了低侵入高安全与极速上线'), true);
  assert.equal(t2.beat(), 6);

  const engScript = [
    'Welcome everyone to our quarterly architecture review covering distributed storage performance.',
    'Over the last quarter we eliminated synchronous bottlenecks across every regional ingestion pipeline.',
    'As a result p99 write latency dropped by sixty percent while cutting cloud compute expenditure.',
  ].join('\n');
  const te = new BeatTracker(engScript);
  assert.equal(te.heard('this'), false);
  assert.equal(te.heard('eliminated synchronous bottlenecks across every regional ingestion'), true);
  assert.equal(te.beat(), 1);
  assert.equal(te.heard('write latency dropped by sixty percent while cutting cloud compute'), true);
  assert.equal(te.beat(), 2);
});

test('P2-4: echo.ts does not suppress short 2-3 char backchannels overlapping a long remote sentence', () => {
  assert.equal(
    isEcho(
      { channel: 'mic', startedAt: 4000, endedAt: 5000, text: '好的' },
      { channel: 'remote', startedAt: 0, endedAt: 12000, text: '这个方案确实是好的，我们接下来讨论交付周期和预算' },
    ),
    false,
  );
  assert.equal(sameWords('明白', '我刚才已经讲得非常明白了关于部署方式'), false);
  assert.equal(
    isEcho(
      { channel: 'mic', startedAt: 100, endedAt: 900, text: '好的' },
      { channel: 'remote', startedAt: 140, endedAt: 940, text: '好的。' },
    ),
    true,
  );
});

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

  const input8k = new Float32Array([0.2, 0.4, 0.6, 0.8]);
  const up = resamplePcm(input8k, 0.5);
  assert.equal(up.length, 8);
  for (let i = 0; i < up.length; i++) {
    assert.ok(up[i] > 0.15);
  }
  assert.ok(Math.abs(up[1] - 0.3) < 1e-5);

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
  for (let i = 0; i < 200; i++) {
    seg.push(frame, 0.015);
  }
  assert.equal(speakingNow, false);
  assert.ok(clips <= 3);
});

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
  const vStarting = deriveMiniRecordingView(startingClean, false, false, null);
  assert.equal(vStarting.isStartingRec, true);
  assert.equal(vStarting.switchDisabled, true);
  assert.equal(vStarting.systemAudioWarning, null);

  const startingFailed: NonNullable<MeetingState['recording']> = {
    ...startingClean,
    error: '找不到麦克风',
  };
  const vFailed = deriveMiniRecordingView(startingFailed, false, false, null);
  assert.equal(vFailed.isRecording, true);
  assert.equal(vFailed.isStartingRec, false);
  assert.equal(vFailed.switchDisabled, false);
  assert.equal(vFailed.errorBanner, '找不到麦克风');

  const recSysWarn: NonNullable<MeetingState['recording']> = {
    ...startingClean,
    phase: 'recording',
    systemAudioError: '系统音频采集未授权，当前仅录制麦克风',
  };
  const vWarn = deriveMiniRecordingView(recSysWarn, true, false, null);
  assert.equal(vWarn.systemAudioWarning, '系统音频采集未授权，当前仅录制麦克风');
  assert.equal(vWarn.switchDisabled, false);

  assert.equal(sameMiniRecording(recSysWarn, { ...recSysWarn, speaking: true }), true);
  assert.equal(sameMiniRecording(recSysWarn, { ...recSysWarn, systemAudioError: null }), false);
  assert.equal(sameMiniRecording(startingClean, startingFailed), false);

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
  assert.equal(computeMiniElapsedMs(recPaused, 99_000), 10_000);

  const recResumed: NonNullable<MeetingState['recording']> = {
    ...recPaused,
    paused: false,
    pausedAt: null,
    pausedTotalMs: 15_000,
  };
  assert.equal(deriveMiniRecordingView(recResumed, true, false, null).isPaused, false);
  assert.equal(computeMiniElapsedMs(recResumed, 40_000), 15_000);
});
