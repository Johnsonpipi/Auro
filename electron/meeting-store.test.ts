import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import {
  createMeeting,
  formatMeetingTimestamp,
  isSafeMeetingId,
  listMeetings,
  loadMeeting,
  meetingAudioPath,
  meetingRawPcmPath,
  recoverInterruptedMeetings,
  removeMeeting,
  renderMeetingMarkdown,
  saveMeeting,
  summarizeMeeting,
} from './meeting-store';
import { parseByteRange } from './meeting-media';

async function withTempMeetingRoot(fn: (root: string) => Promise<void>) {
  const prev = process.env.MEETING_TEST_ROOT;
  const dir = await mkdtemp(path.join(os.tmpdir(), 'aside-mtg-store-'));
  process.env.MEETING_TEST_ROOT = dir;
  try {
    await fn(dir);
  } finally {
    if (prev === undefined) delete process.env.MEETING_TEST_ROOT;
    else process.env.MEETING_TEST_ROOT = prev;
    await rm(dir, { recursive: true, force: true });
  }
}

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

    // Write a dummy audio.m4a so hydration detects hasAudio + audioUrl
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
