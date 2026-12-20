import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import Module from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { resolveMirrorFuseState } from './displays';
import type { PrepToStudioPatch } from './studio-service';
import type { Deck, SlideCards } from './types';

const ROOT = path.resolve(__dirname, '..');

// ── P2-1: Tri-state display mirror probe & active mirrorFused preservation ───

test('P2-1: probeDisplayMirroring returns tri-state mirrored/extended/unknown, coalesces concurrent probes, and preserves active mirrorFused on timeout', async () => {
  type ExecCallback = (err: Error | null, stdout: string, stderr: string) => void;
  let execCalls = 0;
  let nextBehavior: (cb: ExecCallback) => void = (cb) => cb(null, '{}', '');

  const modAny = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = modAny._load;
  const displaysPath = require.resolve('./displays');
  const prevDisplays = require.cache[displaysPath];
  delete require.cache[displaysPath];

  modAny._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === 'child_process') {
      return {
        execFile: (_cmd: string, _args: string[], _opts: unknown, cb: ExecCallback) => {
          execCalls += 1;
          nextBehavior(cb);
        },
      };
    }
    if (request === 'electron') {
      return {
        screen: {
          getAllDisplays: () => [],
          getPrimaryDisplay: () => ({ id: 1, internal: true }),
        },
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    const displays = require('./displays') as typeof import('./displays');

    // 1. Mirrored JSON -> 'mirrored' (and isAnyDisplayMirrored -> true)
    const mirroredJson = JSON.stringify({
      SPDisplaysDataType: [{ spdisplays_ndrvs: [{ spdisplays_mirror: 'spdisplays_on' }] }],
    });
    nextBehavior = (cb) => cb(null, mirroredJson, '');
    assert.equal(await displays.probeDisplayMirroring(), 'mirrored');
    assert.equal(await displays.isAnyDisplayMirrored(), true);

    // 2. Extended JSON -> 'extended' (and isAnyDisplayMirrored -> false)
    const extendedJson = JSON.stringify({
      SPDisplaysDataType: [{ spdisplays_ndrvs: [{ spdisplays_mirror: 'spdisplays_off' }] }],
    });
    nextBehavior = (cb) => cb(null, extendedJson, '');
    assert.equal(await displays.probeDisplayMirroring(), 'extended');
    assert.equal(await displays.isAnyDisplayMirrored(), false);

    // 3. Timeout / execFile error -> 'unknown' (and backwards-compat isAnyDisplayMirrored -> false)
    const timeoutErr = Object.assign(new Error('Command timed out'), { killed: true, signal: 'SIGTERM' });
    nextBehavior = (cb) => cb(timeoutErr, '', '');
    assert.equal(await displays.probeDisplayMirroring(), 'unknown');
    assert.equal(await displays.isAnyDisplayMirrored(), false);

    // 4. Empty stdout without error -> 'unknown'
    nextBehavior = (cb) => cb(null, '   \n', '');
    assert.equal(await displays.probeDisplayMirroring(), 'unknown');

    // 5. Concurrent callers never duplicate/kill the in-flight probe, and post-start callers coalesce onto one follow-up probe
    const beforeCoalesce = execCalls;
    const pendingCbs: ExecCallback[] = [];
    nextBehavior = (cb) => {
      pendingCbs.push(cb);
    };
    const p1 = displays.probeDisplayMirroring();
    const p2 = displays.probeDisplayMirroring();
    const p3 = displays.probeDisplayMirroring();
    assert.equal(execCalls, beforeCoalesce + 1, 'concurrent callers must not spawn parallel system_profiler probes');
    assert.equal(pendingCbs.length, 1);
    pendingCbs[0](timeoutErr, '', '');
    assert.equal(await p1, 'unknown');
    await new Promise((r) => setImmediate(r));
    assert.equal(execCalls, beforeCoalesce + 2, 'post-start callers must coalesce onto exactly one follow-up probe');
    assert.equal(pendingCbs.length, 2);
    pendingCbs[1](timeoutErr, '', '');
    assert.deepEqual(await Promise.all([p2, p3]), ['unknown', 'unknown']);
  } finally {
    modAny._load = origLoad;
    if (prevDisplays) require.cache[displaysPath] = prevDisplays;
    else delete require.cache[displaysPath];
  }

  // Tri-state fuse transition truth table
  assert.equal(resolveMirrorFuseState(true, false, 'mirrored'), true);
  assert.equal(resolveMirrorFuseState(true, true, 'unknown'), true, 'timeout/unknown must preserve active mirrorFused');
  assert.equal(resolveMirrorFuseState(true, false, 'unknown'), false, 'timeout/unknown must preserve inactive mirrorFused');
  assert.equal(resolveMirrorFuseState(true, true, 'extended'), false, 'explicit extended must clear active mirrorFused');
  assert.equal(resolveMirrorFuseState(false, true, 'mirrored'), false, 'disabled fuse must always resolve false');
  assert.equal(resolveMirrorFuseState(false, true, 'unknown'), false, 'disabled fuse must always resolve false');
});

// ── P1-3: PrepService.updateCards deck-switch writeback isolation ────────────

function makeCards(headline: string, script: string): SlideCards {
  return {
    guidance: { headline, flow: ['要点一'], keyFacts: [], transition: '下一张' },
    verbatim: { script },
  };
}

function makeStudioDeck(id: string, studioId: string, slideIds: string[]): Deck {
  return {
    id,
    name: `${id}.html`,
    sourcePath: `/nonexistent/${id}.html`,
    model: 'test-model',
    updatedAt: '',
    studio: { studioId, htmlPath: `/nonexistent/${id}.html`, slideIds, syncedAt: new Date().toISOString() },
    slides: slideIds.map((sid, idx) => ({
      index: idx + 1,
      title: `Slide ${sid}`,
      text: `Body ${sid}`,
      notes: '',
      hidden: false,
      status: 'done' as const,
      cards: makeCards(`Old ${sid}`, `旧稿 ${sid}`),
    })),
  };
}

test('P1-3: PrepService.updateCards snapshots deck/slidePos/slideId before save so deck switch mid-save never writes into another Studio project', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'auro-codex-prep-'));
  const prevDeckRoot = process.env.DECK_TEST_ROOT;
  process.env.DECK_TEST_ROOT = tmpDir;

  let gateSave = false;
  let failSave = false;
  let releaseSave!: () => void;
  let saveStarted!: () => void;
  const savedDeckIds: string[] = [];

  const modAny = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = modAny._load;
  const prepPath = require.resolve('./prep-service');
  const prevPrep = require.cache[prepPath];
  delete require.cache[prepPath];

  modAny._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === './deck-store') {
      const actual = origLoad.call(this, request, parent, isMain) as typeof import('./deck-store');
      return {
        ...actual,
        saveDeck: async (deck: Deck) => {
          savedDeckIds.push(deck.id);
          if (failSave) {
            throw new Error('disk full');
          }
          if (gateSave) {
            saveStarted();
            await new Promise<void>((resolve) => {
              releaseSave = resolve;
            });
          }
          return actual.saveDeck(deck);
        },
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    const { PrepService } = require('./prep-service') as typeof import('./prep-service');
    const prep = new PrepService();

    const writebacks: Array<{ studioId: string; patch: PrepToStudioPatch }> = [];
    prep.setStudioWriteback(async (studioId, patch) => {
      writebacks.push({ studioId, patch });
    });

    const changedEvents: Array<string | null> = [];
    prep.on('changed', (state: { deck: Deck | null }) => {
      changedEvents.push(state.deck?.id ?? null);
    });

    const deckA = makeStudioDeck('deck_a', 'studio-aaa', ['slide-a1', 'slide-a2']);
    const deckB = makeStudioDeck('deck_b', 'studio-bbb', ['slide-b1', 'slide-b2']);
    prep.deck = deckA;

    // 1. Pause saveDeck mid-flight and switch prep.deck to deckB before save resolves
    gateSave = true;
    const startedPromise = new Promise<void>((resolve) => {
      saveStarted = resolve;
    });
    const editedCardsA = makeCards('Deck A Updated', 'Deck A 新口播稿');
    const updatePromise = prep.updateCards(2, editedCardsA);
    await startedPromise;

    // Switch active deck while deckA's save is still pending
    prep.deck = deckB;
    const eventsBeforeRelease = changedEvents.length;
    releaseSave();
    await updatePromise;

    assert.equal(writebacks.length, 1);
    assert.equal(writebacks[0].studioId, 'studio-aaa', 'writeback must target snapshotted Deck A Studio project');
    assert.equal(writebacks[0].patch.slideId, 'slide-a2', 'writeback must use Deck A snapshotted slideId');
    assert.equal(writebacks[0].patch.slideIndex, 1, 'writeback must use Deck A snapshotted slidePos');
    assert.equal(writebacks[0].patch.cards?.guidance.headline, 'Deck A Updated');
    assert.equal(writebacks[0].patch.cardsEdited, true);
    assert.equal(changedEvents.length, eventsBeforeRelease, 'must not emit spurious changed event after switching to Deck B');
    assert.equal(deckB.slides[1].cards?.guidance.headline, 'Old slide-b2', 'Deck B cards must remain untouched');

    // 2. Same-deck edit still emits changed and writes back cleanly
    gateSave = false;
    const editedCardsB = makeCards('Deck B Updated', 'Deck B 新口播稿');
    await prep.updateCards(1, editedCardsB);
    assert.equal(writebacks.length, 2);
    assert.equal(writebacks[1].studioId, 'studio-bbb');
    assert.equal(writebacks[1].patch.slideId, 'slide-b1');
    assert.equal(writebacks[1].patch.slideIndex, 0);
    assert.equal(changedEvents.at(-1), 'deck_b');

    // 3. Save error rolls back slide and does not write back to Studio
    failSave = true;
    await assert.rejects(() => prep.updateCards(1, makeCards('Should Rollback', '不应写入')), /disk full/);
    assert.equal(writebacks.length, 2, 'failed save must not trigger studio writeback');
    assert.equal(deckB.slides[0].cards?.guidance.headline, 'Deck B Updated', 'failed save must roll back slide cards');
    assert.deepEqual(savedDeckIds, ['deck_a', 'deck_b', 'deck_b']);
  } finally {
    modAny._load = origLoad;
    if (prevPrep) require.cache[prepPath] = prevPrep;
    else delete require.cache[prepPath];
    if (prevDeckRoot === undefined) delete process.env.DECK_TEST_ROOT;
    else process.env.DECK_TEST_ROOT = prevDeckRoot;
    await rm(tmpDir, { recursive: true, force: true });
  }
});

// ── P1-2: Follower.sync(null) immediately stops & aborts in-flight cloud ASR ─

test('P1-2: Follower.sync(null) immediately aborts in-flight cloud ASR and tears down listener when offline silent mode starts', async () => {
  let capturedSignal: AbortSignal | undefined;
  let listenerDestroyed = false;

  class FakeFollowerWindow extends EventEmitter {
    webContents = new EventEmitter();
    private destroyed = false;
    isDestroyed() {
      return this.destroyed;
    }
    destroy() {
      this.destroyed = true;
      listenerDestroyed = true;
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
        BrowserWindow: FakeFollowerWindow,
        systemPreferences: {
          getMediaAccessStatus: () => 'granted',
          askForMediaAccess: async () => true,
        },
      };
    }
    if (request === './pages') {
      return { loadPage: async () => {} };
    }
    if (request === './transcriber') {
      const actual = origLoad.call(this, request, parent, isMain) as typeof import('./transcriber');
      return {
        ...actual,
        transcribe: (_wav: Buffer, _opts: unknown, _cfg: unknown, signal?: AbortSignal) => {
          capturedSignal = signal;
          return new Promise<string>((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })));
          });
        },
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    const { Follower } = require('./follower') as typeof import('./follower');
    const follower = new Follower({ preload: '/fake/preload.js', page: 'listen' });
    follower.sync({ page: 'deck1:P1', script: '第一句。/ 第二句。', terms: [] });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(follower.active, true);

    const now = Date.now() + 50;
    const clipPromise = follower.onClip({
      channel: 'mic',
      pcm: new Int16Array(1600).buffer,
      sampleRate: 16000,
      startedAt: now,
      endedAt: now + 100,
    });
    assert.ok(capturedSignal, 'in-flight cloud ASR call should receive AbortSignal');
    assert.equal(capturedSignal.aborted, false);

    // Entering offline silent recording causes followTarget() -> null -> follower.sync(null)
    follower.sync(null);
    await clipPromise;

    assert.equal(capturedSignal.aborted, true, 'offline recording must abort in-flight ASR request immediately');
    assert.equal(follower.active, false);
    assert.equal(listenerDestroyed, true);
  } finally {
    modAny._load = origLoad;
    if (prevFollower) require.cache[followerPath] = prevFollower;
    else delete require.cache[followerPath];
  }
});

// ── P1-1, P1-2, P2-1: main.ts guards & wiring invariants ────────────────────

test('P1-1 / P1-2 / P2-1: main.ts strictly scopes display-capture to online meeting listener, disables follower in offline mode, and uses tri-state mirror fuse', async () => {
  const mainSrc = await readFile(path.join(ROOT, 'electron/main.ts'), 'utf8');

  // P1-1: display-capture helper strictly requires trusted mainFrame + meeting.isListener + online mode (never prepWindow/follower/offline)
  const helperMatch = mainSrc.match(
    /function isDisplayCapturePermittedWebContents\([^)]*\): boolean \{[\s\S]*?\n\}/,
  );
  assert.ok(helperMatch, 'main.ts must define isDisplayCapturePermittedWebContents');
  const helperBody = helperMatch[0];
  assert.match(helperBody, /isTrustedAppFrame\(contents\.mainFrame\)/);
  assert.match(helperBody, /meeting\.isListener\(contents\)/);
  assert.match(helperBody, /meeting\.state\(\)\.recording\?\.mode === 'online'/);
  assert.doesNotMatch(helperBody, /prepWindow/);
  assert.doesNotMatch(helperBody, /follower\.isListener/);

  // P1-1: both setPermissionCheckHandler and setPermissionRequestHandler allow display-capture ONLY via isDisplayCapturePermittedWebContents
  const checkMatch = mainSrc.match(
    /setPermissionCheckHandler\([\s\S]*?\n  \}\);/,
  );
  const reqMatch = mainSrc.match(
    /setPermissionRequestHandler\([\s\S]*?\n  \}\);/,
  );
  assert.ok(checkMatch, 'main.ts must register setPermissionCheckHandler');
  assert.ok(reqMatch, 'main.ts must register setPermissionRequestHandler');
  assert.match(checkMatch[0], /details\?\.isMainFrame === false/);
  assert.match(checkMatch[0], /permission === 'display-capture' && isDisplayCapturePermittedWebContents\(webContents\)/);
  assert.match(reqMatch[0], /details\?\.isMainFrame !== false && isTrustedAppUrl\(frameUrl\)/);
  assert.match(reqMatch[0], /permission === 'display-capture' && isDisplayCapturePermittedWebContents\(webContents\)/);

  // P1-2: followTarget() returns null during offline silent recording, and meeting.on('changed') syncs HUD/follower immediately
  const followMatch = mainSrc.match(/function followTarget\(\): FollowTarget \| null \{[\s\S]*?\n\}/);
  assert.ok(followMatch, 'main.ts must define followTarget');
  assert.match(followMatch[0], /if \(meeting\.state\(\)\.recording\?\.mode === 'offline'\) return null;/);

  const meetingChangedMatch = mainSrc.match(/meeting\.on\('changed',[\s\S]*?\n  \}\);/);
  assert.ok(meetingChangedMatch, 'main.ts must listen to meeting changed events');
  assert.match(meetingChangedMatch[0], /pushHudStatus\(\);/);

  // P2-1: onDisplaysChanged uses tri-state probeDisplayMirroring + resolveMirrorFuseState (not boolean catch(() => false))
  const displayChangedMatch = mainSrc.match(/function onDisplaysChanged\(\) \{[\s\S]*?\n\}/);
  assert.ok(displayChangedMatch, 'main.ts must define onDisplaysChanged');
  assert.match(displayChangedMatch[0], /probeDisplayMirroring\(\)/);
  assert.match(displayChangedMatch[0], /resolveMirrorFuseState\(mirrorFuseEnabled,\s*mirrorFused,\s*probe(?:,\s*suspectMirrored)?\)/);
  assert.doesNotMatch(displayChangedMatch[0], /isAnyDisplayMirrored\(\)\.catch\(\(\) => false\)/);
});

// ── P1-5: Content protection copy accuracy ──────────────────────────────────

test('P1-5: SettingsPage and READMEs accurately describe capture protection and advise sharing only the presentation window', async () => {
  const settingsSrc = await readFile(path.join(ROOT, 'src/prep/SettingsPage.tsx'), 'utf8');
  const readmeEn = await readFile(path.join(ROOT, 'README.md'), 'utf8');
  const readmeZh = await readFile(path.join(ROOT, 'README.zh-CN.md'), 'utf8');

  // SettingsPage must not claim screen sharing never sees the HUD; must advise sharing only the presentation window
  assert.doesNotMatch(settingsSrc, /录屏和共享屏幕仍然看不到浮窗/);
  assert.match(settingsSrc, /已开启防录屏保护/);
  assert.match(settingsSrc, /只共享放映窗口/);

  // README.zh-CN must not make absolute invisibility claims; must advise sharing only the presentation window
  assert.doesNotMatch(readmeZh, /共享屏幕时对方也看不到提词/);
  assert.doesNotMatch(readmeZh, /提词浮窗和放映小窗不会出现在录屏和屏幕共享里/);
  assert.match(readmeZh, /只共享放映窗口/);
  assert.match(readmeZh, /ScreenCaptureKit/);

  // README.md must not make absolute invisibility claims; must advise sharing only the presentation window
  assert.doesNotMatch(readmeEn, /prompter never shows up in a screen share/i);
  assert.doesNotMatch(readmeEn, /don't appear in screen sharing or recordings/i);
  assert.match(readmeEn, /share (?:\*\*)?only the presentation window(?:\*\*)?/i);
  assert.match(readmeEn, /ScreenCaptureKit/);
});
