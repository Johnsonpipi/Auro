import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { MeetingService } from './meeting-service';
import { createMeeting, loadMeeting, meetingDir, removeMeeting } from './meeting-store';
import { WikiService } from './wiki-service';

let tmpRoot = '';
let prevMeetingRoot: string | undefined;

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'auro-meeting-controls-test-'));
  prevMeetingRoot = process.env.MEETING_TEST_ROOT;
  process.env.MEETING_TEST_ROOT = tmpRoot;
});

after(async () => {
  if (prevMeetingRoot === undefined) delete process.env.MEETING_TEST_ROOT;
  else process.env.MEETING_TEST_ROOT = prevMeetingRoot;
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
});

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

  // Pause
  const pausedState = svc.pauseRecording();
  assert.equal(pausedState.recording?.paused, true);
  assert.equal(pausedState.recording?.speaking, false);
  assert.ok(typeof pausedState.recording?.pausedAt === 'number');
  assert.deepEqual(sentMessages[sentMessages.length - 1], { ch: 'listen:set-paused', payload: true });

  // Voice events while paused are ignored
  svc.onVoice(true, false);
  assert.equal(svc.state().recording?.speaking, false);

  // Simulate 2500ms paused elapsed
  svcAny.recording.pausedAt = Date.now() - 2500;

  // Resume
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
    assert.ok(
      notices.some((n) => n.kind === 'error' && /丢弃录音失败/.test(n.text)),
      `mode=${mode} must emit error notice`,
    );
    assert.ok(
      !notices.some((n) => /已丢弃本次录音/.test(n.text)),
      `mode=${mode} must NOT report discard success`,
    );

    // Meeting remains visible in list, reopenable, and no longer stuck in 'recording' status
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
  // Recording started 65s ago, was paused for 60s, so effective recording time is ~5s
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
  // Effective recording time is ~5,000ms (65,000 - 60,000), NOT raw wall-clock 65,000ms
  assert.ok(timeline[1].atMs >= 4_000 && timeline[1].atMs <= 7_000, `expected ~5000ms, got ${timeline[1].atMs}`);

  // While actively paused, flipping to P3 should also freeze at the paused timestamp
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
  // Active pause of 2s reduces effective time from ~5s to ~3s
  assert.ok(timeline[2].atMs >= 2_000 && timeline[2].atMs <= 4_500, `expected ~3000ms, got ${timeline[2].atMs}`);

  await removeMeeting(session.id);
});

test('LivePage ASR modal separates cancel/Esc from startRecording, routes ASR actions to asr tab, and describes trash discard accurately', async () => {
  const liveSrc = await readFile(path.resolve(__dirname, '../src/prep/LivePage.tsx'), 'utf8');
  // P1-2: Never trigger startRecordingNow inside onCancel
  assert.doesNotMatch(liveSrc, /onCancel:\s*\(\)\s*=>\s*\{[\s\S]{0,120}startRecordingNow/);
  assert.match(liveSrc, /open=\{asrConfirmMode !== null\}/);
  assert.match(liveSrc, /onCancel=\{\(\) => setAsrConfirmMode\(null\)\}/);
  // P3-1: All ASR config CTAs open the 'asr' settings tab
  assert.match(liveSrc, /onOpenSettings\('asr'\)/);
  // P1-3: Discard description states system Trash instead of unrecoverable permanent delete
  assert.match(liveSrc, /本次录音将移入系统废纸篓，不会进行转写/);
  assert.doesNotMatch(liveSrc, /将被直接删除，无法恢复/);
});
