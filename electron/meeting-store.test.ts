import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import Module from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { MAX_IMPORT_AUDIO_BYTES } from './meeting-audio';
import { parseByteRange } from './meeting-media';
import { MeetingService } from './meeting-service';
import {
  clearMeetingDeleted,
  createMeeting,
  formatMeetingTimestamp,
  isMeetingDeleted,
  isSafeMeetingId,
  listMeetings,
  loadMeeting,
  meetingAudioPath,
  meetingDir,
  meetingJsonPath,
  meetingRawPcmPath,
  recoverInterruptedMeetings,
  removeMeeting,
  renderMeetingMarkdown,
  saveMeeting,
  summarizeMeeting,
} from './meeting-store';
import { WikiService } from './wiki-service';

async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function withTempMeetingRoot(fn: (root: string) => Promise<void>): Promise<void> {
  await withTempDir('aside-mtg-store-', async (dir) => {
    const prevMeeting = process.env.MEETING_TEST_ROOT;
    const prevWiki = process.env.WIKI_TEST_ROOT;
    process.env.MEETING_TEST_ROOT = path.join(dir, 'meetings');
    process.env.WIKI_TEST_ROOT = path.join(dir, 'wikis');
    try {
      await fn(dir);
    } finally {
      if (prevMeeting === undefined) delete process.env.MEETING_TEST_ROOT;
      else process.env.MEETING_TEST_ROOT = prevMeeting;
      if (prevWiki === undefined) delete process.env.WIKI_TEST_ROOT;
      else process.env.WIKI_TEST_ROOT = prevWiki;
    }
  });
}

async function createSparseFile(filePath: string, sizeBytes: number): Promise<void> {
  const fh = await open(filePath, 'w');
  try {
    await fh.truncate(sizeBytes);
  } finally {
    await fh.close();
  }
}

// ── Core MeetingStore CRUD, Recovery & Range Parsing ─────────────────────────

test('isSafeMeetingId rejects path traversal and accepts valid meeting ids', () => {
  assert.equal(isSafeMeetingId('mtg_20261201120000_a1b2c3'), true);
  assert.equal(isSafeMeetingId('../escape'), false);
  assert.equal(isSafeMeetingId('foo/bar'), false);
  assert.equal(isSafeMeetingId('short'), false);
});

test('MeetingStore CRUD, summary counts, audio hydration, and Markdown rendering', async () => {
  await withTempMeetingRoot(async () => {
    const created = await createMeeting({
      mode: 'online',
      title: '星湾书院初访会议',
      projectId: 'proj_001',
      deckName: 'AI图像方案.pptx',
      startedAt: Date.UTC(2026, 11, 1, 2, 0, 0),
    });

    assert.equal(created.status, 'recording');
    assert.equal(created.hasAudio, false);

    await writeFile(meetingAudioPath(created.id, 'audio.m4a'), Buffer.from('fake-m4a'));

    created.status = 'ready';
    created.durationMs = 125_000;
    created.audioFileName = 'audio.m4a';
    created.segments = [
      { id: 'seg_1', speaker: 'other', startMs: 12_000, endMs: 19_000, text: '你们私有化交付周期要多久？', slideIndex: 4, starred: true },
      { id: 'seg_2', speaker: 'self', startMs: 20_000, endMs: 28_000, text: '标准单校交付 3 周上线。', slideIndex: 4 },
    ];
    created.bookmarks = [{ id: 'bm_1', atMs: 12_000, note: '客户关注交付周期', slideIndex: 4 }];
    created.summary = {
      headline: '客户认可产品能力，核心关注 3 周私有化交付周期。',
      keyPoints: ['客户现有 400 张床位'],
      decisions: ['下周二安排技术对接'],
      actionItems: [{ text: '补发安全白皮书', owner: '我方' }],
    };
    created.candidates = [
      { id: 'mem_1', kind: 'fact', status: 'pending', targetSlug: 'facts-and-metrics', title: '床位规模', content: '客户现有 400 张床位' },
      { id: 'mem_2', kind: 'question', status: 'committed', badge: '交付周期', question: '私有化要多久？', lead: '3 周上线', items: ['标准镜像'] },
    ];

    const saved = await saveMeeting(created);
    assert.equal(saved.hasAudio, true);
    assert.match(saved.audioUrl ?? '', /^aside-media:\/\/meetings\//);

    const loaded = await loadMeeting(created.id);
    assert.ok(loaded);
    assert.equal(loaded.segments.length, 2);
    assert.equal(loaded.hasAudio, true);

    const summary = summarizeMeeting(loaded);
    assert.equal(summary.pendingMemoryCount, 1);
    assert.equal(summary.committedMemoryCount, 1);

    const list = await listMeetings();
    assert.equal(list.length, 1);
    assert.equal(list[0].id, created.id);

    const md = renderMeetingMarkdown(loaded);
    assert.match(md, /# 星湾书院初访会议/);
    assert.match(md, /\*\*\[对方\]\*\* \[P4\] ⭐ 你们私有化交付周期要多久？/);
    assert.match(md, /补发安全白皮书/);

    assert.equal(await removeMeeting(created.id), true);
    assert.equal(await loadMeeting(created.id), null);
  });
});

test('recoverInterruptedMeetings recovers crashed recordings with surviving raw PCM', async () => {
  await withTempMeetingRoot(async () => {
    const m = await createMeeting({ mode: 'offline', status: 'recording', title: '意外中断的线下会' });
    await writeFile(meetingRawPcmPath(m.id, 'mic'), Buffer.alloc(6400, 1));

    const recovered = await recoverInterruptedMeetings();
    assert.equal(recovered, 1);

    const loaded = await loadMeeting(m.id);
    assert.ok(loaded);
    assert.equal(loaded.status, 'failed');
    assert.equal(loaded.recoveredPcm, true);
    assert.match(loaded.error ?? '', /原始录音已安全保留/);
  });
});

test('parseByteRange handles standard, open-ended, suffix, and invalid HTTP Range headers', () => {
  assert.deepEqual(parseByteRange('bytes=0-99', 1000), { start: 0, end: 99 });
  assert.deepEqual(parseByteRange('bytes=500-', 1000), { start: 500, end: 999 });
  assert.deepEqual(parseByteRange('bytes=-200', 1000), { start: 800, end: 999 });
  assert.equal(parseByteRange('bytes=1200-1300', 1000), 'invalid');
  assert.equal(parseByteRange('bytes=500-200', 1000), 'invalid');
  assert.equal(parseByteRange(null, 1000), null);
  assert.equal(formatMeetingTimestamp(3_661_000), '01:01:01');
});

// ── Trash Protection, Tombstones, Import Size Guard & Read-Only Peek ─────────

test('P1-4: removeMeeting throws and preserves meeting directory when shell.trashItem fails outside MEETING_TEST_ROOT', async () => {
  await withTempDir('auro-codex-trash-store-', async (userDataDir) => {
    const prevMtgRoot = process.env.MEETING_TEST_ROOT;
    delete process.env.MEETING_TEST_ROOT;

    const trashCalls: string[] = [];
    let shouldFailTrash = true;

    const modAny = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = modAny._load;
    const storePath = require.resolve('./meeting-store');
    const prevStore = require.cache[storePath];
    delete require.cache[storePath];

    modAny._load = function (request: string, parent: unknown, isMain: boolean) {
      if (request === 'electron') {
        return {
          app: { getPath: () => userDataDir },
          shell: {
            trashItem: async (target: string) => {
              trashCalls.push(target);
              if (shouldFailTrash) {
                throw new Error('Failed to move item to trash: permission denied');
              }
              await rm(target, { recursive: true, force: true });
            },
          },
        };
      }
      return origLoad.call(this, request, parent, isMain);
    };

    try {
      const mockedStore = require('./meeting-store') as typeof import('./meeting-store');
      const created = await mockedStore.createMeeting({
        id: 'mtg_20261209_trash1',
        mode: 'offline',
        status: 'ready',
        title: '重要客户复盘会',
      });
      const dir = mockedStore.meetingDir(created.id);
      const audioFile = mockedStore.meetingAudioPath(created.id, 'audio.m4a');
      await writeFile(audioFile, Buffer.from('important-audio-data'));
      assert.equal(existsSync(dir), true);

      await assert.rejects(
        () => mockedStore.removeMeeting(created.id),
        /Failed to move item to trash: permission denied/,
      );
      assert.equal(trashCalls.length, 1);
      assert.equal(trashCalls[0], dir);
      assert.equal(existsSync(dir), true, 'meeting directory must be preserved when trash fails');
      assert.equal(existsSync(audioFile), true, 'meeting audio must NOT be permanently deleted');
      const stillLoaded = await mockedStore.loadMeeting(created.id);
      assert.ok(stillLoaded, 'session.json must still be readable after failed trash');
      assert.equal(stillLoaded.title, '重要客户复盘会');

      shouldFailTrash = false;
      assert.equal(await mockedStore.removeMeeting(created.id), true);
      assert.equal(trashCalls.length, 2);
      assert.equal(existsSync(dir), false);
    } finally {
      modAny._load = origLoad;
      if (prevStore) require.cache[storePath] = prevStore;
      else delete require.cache[storePath];
      if (prevMtgRoot === undefined) delete process.env.MEETING_TEST_ROOT;
      else process.env.MEETING_TEST_ROOT = prevMtgRoot;
    }
  });
});

test('P1-4: MeetingService.deleteMeeting preserves state/list and rethrows when shell.trashItem fails', async () => {
  await withTempDir('auro-codex-trash-svc-', async (userDataDir) => {
    const prevMtgRoot = process.env.MEETING_TEST_ROOT;
    const prevWikiRoot = process.env.WIKI_TEST_ROOT;
    delete process.env.MEETING_TEST_ROOT;
    process.env.WIKI_TEST_ROOT = path.join(userDataDir, 'wikis');

    const modAny = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = modAny._load;
    const storePath = require.resolve('./meeting-store');
    const svcPath = require.resolve('./meeting-service');
    const prevStore = require.cache[storePath];
    const prevSvc = require.cache[svcPath];
    delete require.cache[storePath];
    delete require.cache[svcPath];

    modAny._load = function (request: string, parent: unknown, isMain: boolean) {
      if (request === 'electron') {
        return {
          BrowserWindow: class {},
          systemPreferences: {
            getMediaAccessStatus: () => 'granted',
            askForMediaAccess: async () => true,
          },
          app: { getPath: () => userDataDir },
          shell: {
            trashItem: async () => {
              throw new Error('Trash volume unavailable');
            },
          },
        };
      }
      if (request === './pages') {
        return { loadPage: async () => {} };
      }
      return origLoad.call(this, request, parent, isMain);
    };

    try {
      const mockedStore = require('./meeting-store') as typeof import('./meeting-store');
      const { MeetingService: MockedMeetingService } = require('./meeting-service') as typeof import('./meeting-service');

      const created = await mockedStore.createMeeting({
        id: 'mtg_20261209_trash2',
        mode: 'online',
        status: 'ready',
        title: '不可误删的评审会',
      });

      const wikiSvc = new WikiService();
      await wikiSvc.init();
      const mtgSvc = new MockedMeetingService({ preload: '', page: 'listen' }, wikiSvc);
      await mtgSvc.init();

      assert.equal(mtgSvc.state().meetings.length, 1);
      assert.equal(mtgSvc.state().activeMeeting?.id, created.id);

      await assert.rejects(() => mtgSvc.deleteMeeting(created.id), /Trash volume unavailable/);

      assert.equal(existsSync(mockedStore.meetingDir(created.id)), true);
      assert.equal(mtgSvc.state().meetings.length, 1);
      assert.equal(mtgSvc.state().meetings[0].id, created.id);
      assert.equal(mtgSvc.state().activeMeeting?.id, created.id);

      const reopened = await mtgSvc.openMeeting(created.id);
      assert.ok(reopened);
      assert.equal(reopened.id, created.id);
    } finally {
      modAny._load = origLoad;
      if (prevStore) require.cache[storePath] = prevStore;
      else delete require.cache[storePath];
      if (prevSvc) require.cache[svcPath] = prevSvc;
      else delete require.cache[svcPath];
      if (prevMtgRoot === undefined) delete process.env.MEETING_TEST_ROOT;
      else process.env.MEETING_TEST_ROOT = prevMtgRoot;
      if (prevWikiRoot === undefined) delete process.env.WIKI_TEST_ROOT;
      else process.env.WIKI_TEST_ROOT = prevWikiRoot;
    }
  });
});

test('meeting-service: importAudioFile rejects files exceeding MAX_IMPORT_AUDIO_BYTES', async () => {
  await withTempMeetingRoot(async (dir) => {
    const bigAudio = path.join(dir, 'huge.m4a');
    await createSparseFile(bigAudio, MAX_IMPORT_AUDIO_BYTES + 1024);
    const wiki = new WikiService();
    await wiki.init();
    const svc = new MeetingService({ preload: '', page: 'listen' }, wiki);
    await svc.init();
    await assert.rejects(() => svc.importAudioFile(bigAudio), /音频文件过大/);
  });
});

test('P1-23: refreshList and commitSession never resurrect meetings marked in deletedIds', async () => {
  await withTempMeetingRoot(async () => {
    const wikiService = new WikiService();
    await wikiService.init();
    const svc = new MeetingService({ preload: '', page: 'listen' }, wikiService);
    await svc.init();

    const m = await createMeeting({ mode: 'offline', status: 'ready', title: '待删会议', startedAt: Date.now() });
    const svcAny = svc as any;
    svcAny.deletedIds.add(m.id);

    await svcAny.refreshList();
    assert.equal(svc.state().meetings.some((item) => item.id === m.id), false);

    const updated = { ...m, title: '幽灵复活标题' };
    await svcAny.commitSession(updated);
    assert.equal(svc.state().meetings.some((item) => item.id === m.id), false);
    const disk = await loadMeeting(m.id);
    assert.equal(disk?.title, '待删会议', 'commitSession must not overwrite disk for deletedIds');
  });
});

test('P1-20: meeting-store tombstone prevents resurrecting deleted meetings and addBookmark never revives a deleted recording', async () => {
  await withTempMeetingRoot(async () => {
    const m = await createMeeting({ mode: 'offline', status: 'ready', title: '墓碑防复活测试' });
    assert.equal(await removeMeeting(m.id), true);
    assert.equal(isMeetingDeleted(m.id), true);
    assert.equal(await loadMeeting(m.id), null);
    assert.equal((await listMeetings()).some((x) => x.id === m.id), false);
    await assert.rejects(() => saveMeeting(m), /Meeting has been deleted/);
    assert.equal(existsSync(meetingJsonPath(m.id)), false, 'deleted meeting json must not be recreated');

    const wiki = new WikiService();
    await wiki.init();
    const svc = new MeetingService({ preload: '', page: 'listen' }, wiki);
    await svc.init();

    const rec = await createMeeting({ mode: 'online', status: 'recording', title: '书签竞态测试' });
    const svcAny = svc as any;
    svcAny.recordingSession = rec;
    svcAny.activeMeeting = rec;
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
      slideIndex: 2,
      deckName: null,
    };

    let releaseBlocker!: () => void;
    const blocker = new Promise<void>((r) => {
      releaseBlocker = r;
    });
    const queuedBlocker = svcAny.enqueue(rec.id, () => blocker);
    const bmPromise = svc.addBookmark('并发书签');
    const delPromise = svc.deleteMeeting(rec.id);
    releaseBlocker();
    await queuedBlocker;
    const [bmRes, delRes] = await Promise.all([bmPromise, delPromise]);
    assert.equal(delRes, true);
    assert.equal(bmRes, null);
    assert.equal(existsSync(meetingDir(rec.id)), false, 'addBookmark must not resurrect deleted meeting directory');
    clearMeetingDeleted(m.id);
    clearMeetingDeleted(rec.id);
  });
});

test('P1-20: deleteMeeting awaits abortFailedStartingRecording stopPromise before calling removeMeeting', async () => {
  await withTempMeetingRoot(async () => {
    const wiki = new WikiService();
    await wiki.init();
    const order: string[] = [];
    const svc = new MeetingService(
      { preload: '', page: 'listen' },
      wiki,
      undefined,
      undefined,
      5,
      async (id) => {
        order.push('removeMeeting');
        return removeMeeting(id);
      },
    );
    await svc.init();

    const session = await createMeeting({ mode: 'offline', status: 'recording', title: '启动失败删会议竞态' });
    const svcAny = svc as any;

    const fakeStream = {
      destroyed: false,
      writableFinished: false,
      writableEnded: false,
      once: () => {},
      off: () => {},
      end: (cb?: () => void) => {
        setTimeout(() => {
          fakeStream.writableEnded = true;
          fakeStream.writableFinished = true;
          order.push('writerClosed');
          cb?.();
        }, 20);
      },
    };
    svcAny.recordingSession = session;
    svcAny.activeMeeting = session;
    svcAny.recording = {
      meetingId: session.id,
      mode: 'offline',
      phase: 'starting',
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
    svcAny.micWriter = {
      channel: 'mic',
      stream: fakeStream,
      path: meetingRawPcmPath(session.id, 'mic'),
      firstChunkAt: null,
      firstChunkActiveOffsetMs: null,
      bytesWritten: 6400,
      failed: false,
      errorMessage: null,
    };

    svc.onListenerError('模拟启动期麦克风失败');
    assert.equal(svc.state().recording, null);
    assert.ok(svcAny.stopPromise, 'abortFailedStartingRecording must expose stopPromise');

    const deleted = await svc.deleteMeeting(session.id);
    assert.equal(deleted, true);
    assert.deepEqual(order, ['writerClosed', 'removeMeeting']);
  });
});

test('P1-20: peekMeeting returns read-only snapshots without mutating activeMeeting or emitting changed', async () => {
  await withTempMeetingRoot(async () => {
    const wiki = new WikiService();
    await wiki.init();
    const svc = new MeetingService({ preload: '', page: 'listen' }, wiki);
    await svc.init();

    const m1 = await createMeeting({ mode: 'offline', status: 'ready', title: '会议一', startedAt: Date.now() - 20_000 });
    const m2 = await createMeeting({ mode: 'online', status: 'ready', title: '会议二', startedAt: Date.now() - 10_000 });
    m2.segments = [{ id: 'seg_m2', speaker: 'other', startMs: 1000, endMs: 4000, text: '会议二内容' }];
    await saveMeeting(m2);

    await svc.openMeeting(m1.id);
    assert.equal(svc.state().activeMeeting?.id, m1.id);

    let changedCount = 0;
    svc.on('changed', () => {
      changedCount += 1;
    });

    const peeked2 = await svc.peekMeeting(m2.id);
    assert.ok(peeked2);
    assert.equal(peeked2.id, m2.id);
    assert.equal(peeked2.segments[0].text, '会议二内容');
    assert.equal(svc.state().activeMeeting?.id, m1.id);
    assert.equal(changedCount, 0);

    const peeked1 = await svc.peekMeeting(m1.id);
    assert.ok(peeked1);
    peeked1.title = '外部篡改标题';
    assert.equal(svc.state().activeMeeting?.title, '会议一');
    assert.equal(changedCount, 0);

    const mRec = await createMeeting({ mode: 'online', status: 'recording', title: '录制中会议' });
    (svc as any).recordingSession = mRec;
    const peekedRec = await svc.peekMeeting(mRec.id);
    assert.ok(peekedRec);
    assert.equal(peekedRec.title, '录制中会议');
    peekedRec.title = '篡改录制快照';
    assert.equal((svc as any).recordingSession.title, '录制中会议');
    assert.equal(changedCount, 0);

    assert.equal(await svc.peekMeeting('../bad'), null);
    await svc.deleteMeeting(m2.id);
    assert.equal(await svc.peekMeeting(m2.id), null);
  });
});
