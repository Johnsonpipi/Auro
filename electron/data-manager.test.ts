import assert from 'node:assert/strict';
import { existsSync } from 'fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import * as path from 'path';
import { test } from 'node:test';
import { clearStorageCategory, getStorageOverview, type DataManagerOptions } from './data-manager';

async function makeFixtureRoot(): Promise<{ root: string; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(path.join(tmpdir(), 'auro-data-mgr-'));
  await mkdir(path.join(root, 'tts-cache'), { recursive: true });
  await mkdir(path.join(root, 'export'), { recursive: true });
  await mkdir(path.join(root, 'decks', 'deck1', 'rehearsals'), { recursive: true });
  await mkdir(path.join(root, 'meetings', 'mtg_1'), { recursive: true });
  await mkdir(path.join(root, 'studio', 'st_1'), { recursive: true });
  await mkdir(path.join(root, 'wikis', 'wk_1'), { recursive: true });
  await mkdir(path.join(root, 'ppt-styles', 'custom_1'), { recursive: true });

  await writeFile(path.join(root, 'settings.json'), '{"keep":true}');
  await writeFile(path.join(root, 'tts-cache', 'a.wav'), Buffer.alloc(1000, 1));
  await writeFile(path.join(root, 'export', 'temp.pdf'), Buffer.alloc(2000, 2));
  await writeFile(path.join(root, 'decks', 'deck1', 'deck.json'), Buffer.alloc(500, 3));
  await writeFile(path.join(root, 'decks', 'deck1', 'rehearsals', 'r1.json'), Buffer.alloc(300, 4));
  await writeFile(
    path.join(root, 'meetings', 'mtg_1', 'session.json'),
    JSON.stringify({ id: 'mtg_1', hasAudio: true, audioFileName: 'audio.m4a', audioUrl: 'aside-media://meetings/mtg_1/audio.m4a', notes: '保留纪要' }),
  );
  await writeFile(path.join(root, 'meetings', 'mtg_1', 'audio.m4a'), Buffer.alloc(4000, 5));
  await writeFile(path.join(root, 'studio', 'st_1', 'project.json'), Buffer.alloc(1500, 6));
  await writeFile(path.join(root, 'wikis', 'wk_1', 'wiki.json'), Buffer.alloc(800, 7));
  await writeFile(path.join(root, 'ppt-styles', 'custom_1', 'style.md'), Buffer.alloc(600, 8));

  return {
    root,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

test('getStorageOverview counts categories accurately without double-counting nested sub-buckets', async () => {
  const { root, cleanup } = await makeFixtureRoot();
  try {
    let httpCacheBytes = 500;
    const opts: DataManagerOptions = {
      roots: {
        userData: root,
        ttsCache: path.join(root, 'tts-cache'),
        exportDir: path.join(root, 'export'),
        decks: path.join(root, 'decks'),
        studio: path.join(root, 'studio'),
        meetings: path.join(root, 'meetings'),
        wikis: path.join(root, 'wikis'),
        customStyles: path.join(root, 'ppt-styles'),
      },
      getHttpCacheSize: async () => httpCacheBytes,
      clearHttpCache: async () => {
        httpCacheBytes = 0;
      },
    };
    const ov = await getStorageOverview(opts);
    const byId = new Map(ov.categories.map((c) => [c.id, c]));

    assert.equal(byId.get('ttsCache')?.bytes, 1000);
    assert.equal(byId.get('appCache')?.bytes, 2500); // export(2000) + http(500)
    assert.equal(byId.get('rehearsals')?.bytes, 300);
    assert.equal(byId.get('decks')?.bytes, 800); // deck.json(500) + r1.json(300)
    assert.equal(byId.get('meetingAudio')?.bytes, 4000);
    assert.ok((byId.get('meetings')?.bytes ?? 0) > 4000);

    // Total must NOT double-count rehearsals or meetingAudio
    const expectedTotal =
      1000 +
      2500 +
      (byId.get('meetings')?.bytes ?? 0) +
      800 +
      1500 +
      800 +
      600;
    assert.equal(ov.totalBytes, expectedTotal);
    assert.equal(ov.cacheBytes, 1000 + 2500 + 300);
  } finally {
    await cleanup();
  }
});

test('clearStorageCategory clears allCaches safely, slims meetingAudio while keeping notes, and honors busy guards', async () => {
  const { root, cleanup } = await makeFixtureRoot();
  try {
    let httpCacheBytes = 400;
    let meetingsBusy = true;
    let meetingsReloaded = 0;
    const trashed: string[] = [];

    const opts: DataManagerOptions = {
      roots: {
        userData: root,
        ttsCache: path.join(root, 'tts-cache'),
        exportDir: path.join(root, 'export'),
        decks: path.join(root, 'decks'),
        studio: path.join(root, 'studio'),
        meetings: path.join(root, 'meetings'),
        wikis: path.join(root, 'wikis'),
        customStyles: path.join(root, 'ppt-styles'),
      },
      guards: {
        meetingsBusy: () => meetingsBusy,
      },
      hooks: {
        onMeetingsChanged: () => {
          meetingsReloaded += 1;
        },
      },
      trashItem: async (p) => {
        trashed.push(p);
        await rm(p, { recursive: true, force: true });
      },
      getHttpCacheSize: async () => httpCacheBytes,
      clearHttpCache: async () => {
        httpCacheBytes = 0;
      },
    };

    // 1. allCaches clears ttsCache, export, httpCache, rehearsals without touching settings.json or deck.json
    const cacheRes = await clearStorageCategory('allCaches', opts);
    assert.equal(cacheRes.freedBytes, 1000 + 2400 + 300);
    assert.equal(cacheRes.overview.cacheBytes, 0);
    assert.equal(existsSync(path.join(root, 'settings.json')), true, 'settings.json must never be touched');
    assert.equal(existsSync(path.join(root, 'decks', 'deck1', 'deck.json')), true, 'deck.json stays intact');
    assert.equal(existsSync(path.join(root, 'decks', 'deck1', 'rehearsals', 'r1.json')), false);

    // 2. Busy guard blocks meetingAudio cleanup while recording is active
    await assert.rejects(() => clearStorageCategory('meetingAudio', opts), /正在录制或处理中/);
    assert.equal(existsSync(path.join(root, 'meetings', 'mtg_1', 'audio.m4a')), true);

    // 3. Once idle, meetingAudio moves audio.m4a to trash and updates session.json while keeping notes
    meetingsBusy = false;
    const audioRes = await clearStorageCategory('meetingAudio', opts);
    assert.equal(audioRes.removedCount, 1);
    assert.equal(audioRes.freedBytes, 4000);
    assert.equal(trashed.length, 1);
    assert.equal(meetingsReloaded, 1);
    assert.equal(existsSync(path.join(root, 'meetings', 'mtg_1', 'audio.m4a')), false);

    const updatedSession = JSON.parse(await readFile(path.join(root, 'meetings', 'mtg_1', 'session.json'), 'utf8'));
    assert.equal(updatedSession.hasAudio, false);
    assert.equal(updatedSession.audioFileName, null);
    assert.equal(updatedSession.notes, '保留纪要');
  } finally {
    await cleanup();
  }
});

test('meetingAudio cleanup also removes residual recording.*.pcm and custom session audioFileName', async () => {
  const { root, cleanup } = await makeFixtureRoot();
  try {
    const mtg2 = path.join(root, 'meetings', 'mtg_2');
    await mkdir(mtg2, { recursive: true });
    await writeFile(
      path.join(mtg2, 'session.json'),
      JSON.stringify({ id: 'mtg_2', hasAudio: true, audioFileName: 'imported-call.mp3', notes: '客户访谈' }),
    );
    await writeFile(path.join(mtg2, 'imported-call.mp3'), Buffer.alloc(1200, 9));
    await writeFile(path.join(mtg2, 'recording.mix.pcm'), Buffer.alloc(2400, 10));

    const opts: DataManagerOptions = {
      roots: {
        userData: root,
        ttsCache: path.join(root, 'tts-cache'),
        exportDir: path.join(root, 'export'),
        decks: path.join(root, 'decks'),
        studio: path.join(root, 'studio'),
        meetings: path.join(root, 'meetings'),
        wikis: path.join(root, 'wikis'),
        customStyles: path.join(root, 'ppt-styles'),
      },
      trashItem: async (p) => rm(p, { recursive: true, force: true }),
      getHttpCacheSize: async () => 0,
      clearHttpCache: async () => {},
    };

    const res = await clearStorageCategory('meetingAudio', opts);
    assert.equal(res.removedCount, 3, 'should remove mtg_1/audio.m4a, mtg_2/imported-call.mp3, and mtg_2/recording.mix.pcm');
    assert.equal(res.freedBytes, 4000 + 1200 + 2400);
    assert.equal(existsSync(path.join(mtg2, 'imported-call.mp3')), false);
    assert.equal(existsSync(path.join(mtg2, 'recording.mix.pcm')), false);
    const s2 = JSON.parse(await readFile(path.join(mtg2, 'session.json'), 'utf8'));
    assert.equal(s2.hasAudio, false);
    assert.equal(s2.notes, '客户访谈');
  } finally {
    await cleanup();
  }
});
