import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import Module from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import * as vm from 'node:vm';
import JSZip from 'jszip';
import {
  disposePdfRenderPool,
  type PdfImageBrowserWindowLike,
  type PdfImageElectronRuntime,
  renderPdfPageJpegCrossPlatform,
} from './pdf-image';
import { extractLayoutSection, sanitizeSectionHtml, sanitizeSvgContent } from './ppt-styles';
import { updateSettings } from './settings';
import {
  buildPptxBuffer,
  crc32,
  decodePng,
  disposePptxExportWorker,
  encodePng,
  matte,
  matteAsync,
  type PptxBuildDeck,
} from './studio-pptx-export';
import { handleStudioRequest } from './studio-protocol';
import { StudioService } from './studio-service';
import { loadStudioProject, saveStudioProject, writeDeckHtmlFromProject } from './studio-store';
import type { StudioProject } from './types';

const REPO_ROOT = path.resolve(__dirname, '..');

let tmpRoot = '';
let prevStudioRoot: string | undefined;
let prevSettingsRoot: string | undefined;

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'review-fixes-studio-'));
  prevStudioRoot = process.env.STUDIO_TEST_ROOT;
  prevSettingsRoot = process.env.SETTINGS_TEST_ROOT;
  process.env.STUDIO_TEST_ROOT = path.join(tmpRoot, 'studio');
  process.env.SETTINGS_TEST_ROOT = path.join(tmpRoot, 'settings');
  await mkdir(process.env.STUDIO_TEST_ROOT, { recursive: true });
  await mkdir(process.env.SETTINGS_TEST_ROOT, { recursive: true });
  await updateSettings({ studioAgent: { engine: 'builtin' } });
});

after(async () => {
  disposePptxExportWorker();
  disposePdfRenderPool();
  if (prevStudioRoot === undefined) delete process.env.STUDIO_TEST_ROOT;
  else process.env.STUDIO_TEST_ROOT = prevStudioRoot;
  if (prevSettingsRoot === undefined) delete process.env.SETTINGS_TEST_ROOT;
  else process.env.SETTINGS_TEST_ROOT = prevSettingsRoot;
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
});

function buildSolidPng(width: number, height: number, r: number, g: number, b: number, a = 255): Buffer {
  const rgba = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    rgba[i * 4] = r;
    rgba[i * 4 + 1] = g;
    rgba[i * 4 + 2] = b;
    rgba[i * 4 + 3] = a;
  }
  return encodePng(width, height, rgba);
}

/** Rewrites a valid PNG's IHDR colorType to indexed (3) with valid CRC so worker throws NeedsNativePngFallbackError. */
function makeIndexedColorTypePng(width: number, height: number): Buffer {
  const base = buildSolidPng(width, height, 10, 20, 30, 255);
  const copy = Buffer.from(base);
  // 8-byte PNG signature + 4-byte len + 4-byte 'IHDR' + 9 bytes offset -> colorType byte at index 25
  copy[25] = 3;
  // Recompute IHDR CRC over 'IHDR' (12..16) + 13-byte IHDR body (16..29)
  const ihdrCrc = crc32(copy.subarray(12, 29));
  copy.writeUInt32BE(ihdrCrc, 29);
  return copy;
}

// ── 1. P1-4 & P2-3: html-deck-inspector pool lifecycle ───────────────────────

interface MockInspectorWebContents extends EventEmitter {
  id: number;
  currentUrl: string;
  crashed: boolean;
  debuggerAttached: boolean;
  debugger: {
    isAttached: () => boolean;
    attach: () => void;
    detach: () => void;
    sendCommand: () => Promise<unknown>;
  };
  setWindowOpenHandler: (fn: unknown) => void;
  getURL: () => string;
  isCrashed: () => boolean;
  executeJavaScript: (code: string) => Promise<unknown>;
}

interface MockInspectorWin extends EventEmitter {
  webContents: MockInspectorWebContents;
  destroyed: boolean;
  loadURL: (url: string) => Promise<void>;
  isDestroyed: () => boolean;
  destroy: () => void;
}

interface InspectorHarnessOptions {
  onLoadUrl?: (win: MockInspectorWin, url: string) => Promise<void>;
}

function loadIsolatedInspector(opts: InspectorHarnessOptions = {}) {
  const createdWindows: MockInspectorWin[] = [];
  const appEmitter = new EventEmitter();
  let beforeRequestHandler:
    | ((details: { url: string; webContentsId?: number }, cb: (res: { cancel: boolean }) => void) => void)
    | null = null;
  let nextWcId = 100;

  class MockBrowserWindow extends EventEmitter implements MockInspectorWin {
    destroyed = false;
    webContents: MockInspectorWebContents;
    private pendingRejects: Array<(err: Error) => void> = [];

    constructor(_options?: Record<string, unknown>) {
      super();
      const wc = new EventEmitter() as MockInspectorWebContents;
      wc.id = nextWcId++;
      wc.currentUrl = '';
      wc.crashed = false;
      wc.debuggerAttached = false;
      wc.debugger = {
        isAttached: () => wc.debuggerAttached,
        attach: () => {
          wc.debuggerAttached = true;
        },
        detach: () => {
          wc.debuggerAttached = false;
        },
        sendCommand: async () => ({}),
      };
      wc.setWindowOpenHandler = () => {};
      wc.getURL = () => wc.currentUrl;
      wc.isCrashed = () => wc.crashed;
      wc.executeJavaScript = async () => false;
      this.webContents = wc;
      createdWindows.push(this);
    }

    async loadURL(url: string): Promise<void> {
      if (this.destroyed) {
        throw new Error('Window destroyed');
      }
      if (opts.onLoadUrl) {
        return new Promise<void>((resolve, reject) => {
          this.pendingRejects.push(reject);
          opts.onLoadUrl!(this, url).then(resolve, reject);
        });
      }
      this.webContents.currentUrl = url;
    }

    isDestroyed(): boolean {
      return this.destroyed;
    }

    destroy(): void {
      if (this.destroyed) return;
      this.destroyed = true;
      const rejects = this.pendingRejects.splice(0);
      for (const r of rejects) {
        setTimeout(() => r(new Error('ERR_ABORTED: window destroyed')), 2);
      }
      this.emit('closed');
    }
  }

  const mockSession = {
    setPermissionRequestHandler: () => {},
    setPermissionCheckHandler: () => {},
    on: () => {},
    protocol: { handle: () => {} },
    webRequest: {
      onBeforeRequest: (
        handler: (details: { url: string; webContentsId?: number }, cb: (res: { cancel: boolean }) => void) => void,
      ) => {
        beforeRequestHandler = handler;
      },
    },
  };

  const modAny = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = modAny._load;
  const inspectorPath = require.resolve('./html-deck-inspector');
  const prevCache = require.cache[inspectorPath];
  delete require.cache[inspectorPath];

  modAny._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === 'electron') {
      return {
        app: appEmitter,
        BrowserWindow: MockBrowserWindow,
        session: { fromPartition: () => mockSession },
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  let inspectorMod: typeof import('./html-deck-inspector');
  try {
    inspectorMod = require('./html-deck-inspector') as typeof import('./html-deck-inspector');
  } finally {
    modAny._load = origLoad;
  }

  const checkRequestAllowed = (url: string, webContentsId?: number): boolean => {
    assert.ok(beforeRequestHandler, 'inspector session webRequest.onBeforeRequest must be registered');
    let cancelled = true;
    beforeRequestHandler({ url, webContentsId }, (res) => {
      cancelled = res.cancel;
    });
    return !cancelled;
  };

  const cleanup = () => {
    inspectorMod.disposePooledInspectorWindow();
    delete require.cache[inspectorPath];
    if (prevCache) require.cache[inspectorPath] = prevCache;
  };

  return { inspectorMod, createdWindows, appEmitter, checkRequestAllowed, cleanup };
}

test('P1-4 & P2-3: html-deck-inspector keeps wcId scoped during about:blank reset, fails closed when unmapped, and reuses clean pooled window', async () => {
  let allowedProjADuringReset: boolean | null = null;
  let allowedProjBDuringReset: boolean | null = null;
  let harness!: ReturnType<typeof loadIsolatedInspector>;

  harness = loadIsolatedInspector({
    onLoadUrl: async (win, url) => {
      if (url === 'about:blank') {
        // Check onBeforeRequest scoping WHILE navigating back to about:blank (before unmapping!)
        allowedProjADuringReset = harness.checkRequestAllowed(
          'studio://project/projA/deck/assets/a.png',
          win.webContents.id,
        );
        allowedProjBDuringReset = harness.checkRequestAllowed(
          'studio://project/projB/deck/assets/b.png',
          win.webContents.id,
        );
        await new Promise((r) => setTimeout(r, 5));
      }
      win.webContents.currentUrl = url;
    },
  });

  try {
    const { inspectorMod, createdWindows, checkRequestAllowed } = harness;

    // Static fail-closed checks on isAllowedInspectorRequestUrl
    assert.equal(inspectorMod.isAllowedInspectorRequestUrl('studio://project/projA/deck/index.html', false), false);
    assert.equal(inspectorMod.isAllowedInspectorRequestUrl('studio://project/projA/deck/index.html', false, ''), false);
    assert.equal(inspectorMod.isAllowedInspectorRequestUrl('studio://project/projA/deck/index.html', false, 'projB'), false);
    assert.equal(inspectorMod.isAllowedInspectorRequestUrl('studio://project/projA/deck/index.html', false, 'projA'), true);
    assert.equal(inspectorMod.isAllowedInspectorRequestUrl('studio://project/projA/synced/d1/index.html', false, 'projA'), false);
    assert.equal(inspectorMod.isAllowedInspectorRequestUrl('studio://runtime/deck-stage.js', false), true);
    assert.equal(inspectorMod.isAllowedInspectorRequestUrl('studio://styles/cobalt-white/cover.html', false), true);
    assert.equal(inspectorMod.isAllowedInspectorRequestUrl('studio://assets/ast_1/file', false, 'projA'), false);

    // Run 1: projA
    let wcId1 = 0;
    const res1 = await inspectorMod.withInspectorWindow('projA', async (win) => {
      wcId1 = win.webContents.id;
      await win.loadURL('studio://project/projA/deck/index.html');
      assert.equal(checkRequestAllowed('studio://project/projA/deck/assets/a.png', wcId1), true);
      assert.equal(checkRequestAllowed('studio://project/projB/deck/assets/b.png', wcId1), false);
      return 'run1-ok';
    });
    assert.equal(res1, 'run1-ok');
    assert.equal(createdWindows.length, 1);
    assert.equal(createdWindows[0].isDestroyed(), false);
    assert.equal(createdWindows[0].webContents.currentUrl, 'about:blank');

    // During about:blank reset, wcId1 was still scoped to projA (never fail-open, never leaking projB)
    assert.equal(allowedProjADuringReset, true);
    assert.equal(allowedProjBDuringReset, false);

    // After pool release completes, wcId1 is unmapped -> BOTH projA and projB fail closed
    assert.equal(checkRequestAllowed('studio://project/projA/deck/assets/a.png', wcId1), false);
    assert.equal(checkRequestAllowed('studio://project/projB/deck/assets/b.png', wcId1), false);
    assert.equal(checkRequestAllowed('studio://project/projA/deck/assets/a.png', undefined), false);
    assert.equal(checkRequestAllowed('about:blank', wcId1), true);

    // Run 2: projB reuses the same cleanly reset window and updates scoping
    const res2 = await inspectorMod.withInspectorWindow('projB', async (win) => {
      assert.equal(win.webContents.id, wcId1, 'cleanly reset window should be reused from pool');
      assert.equal(checkRequestAllowed('studio://project/projA/deck/assets/a.png', wcId1), false);
      assert.equal(checkRequestAllowed('studio://project/projB/deck/assets/b.png', wcId1), true);
      return 'run2-ok';
    });
    assert.equal(res2, 'run2-ok');
    assert.equal(createdWindows.length, 1);
  } finally {
    harness.cleanup();
  }
});

test('P1-4: html-deck-inspector destroys window on about:blank reset timeout or URL mismatch (never pools dirty DOM)', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (err: unknown) => unhandled.push(err);
  process.on('unhandledRejection', onUnhandled);

  let mode: 'hang-blank' | 'stale-url' | 'normal' = 'hang-blank';
  const harness = loadIsolatedInspector({
    onLoadUrl: async (win, url) => {
      if (url === 'about:blank') {
        if (mode === 'hang-blank') {
          // Never resolves on its own; destroy() will reject it asynchronously
          await new Promise<void>(() => {});
        }
        if (mode === 'stale-url') {
          // Resolves without actually committing about:blank (URL remains Project A)
          return;
        }
      }
      win.webContents.currentUrl = url;
    },
  });

  try {
    const { inspectorMod, createdWindows, checkRequestAllowed } = harness;

    // Case 1: about:blank reset hangs past resetTimeoutMs -> fail closed, destroy win1, do NOT pool
    const out1 = await inspectorMod.withInspectorWindow(
      'projA',
      async (win) => {
        await win.loadURL('studio://project/projA/deck/index.html');
        return 'ok-1';
      },
      { resetTimeoutMs: 25 },
    );
    assert.equal(out1, 'ok-1');
    assert.equal(createdWindows.length, 1);
    assert.equal(createdWindows[0].isDestroyed(), true, 'timed-out reset window must be destroyed');
    assert.equal(
      checkRequestAllowed('studio://project/projA/deck/index.html', createdWindows[0].webContents.id),
      false,
      'wcId must be unmapped after failed reset destroy',
    );

    // Case 2: about:blank resolves without changing getURL() to about:blank -> destroy win2, do NOT pool
    mode = 'stale-url';
    const out2 = await inspectorMod.withInspectorWindow(
      'projB',
      async (win) => {
        await win.loadURL('studio://project/projB/deck/index.html');
        return 'ok-2';
      },
      { resetTimeoutMs: 100 },
    );
    assert.equal(out2, 'ok-2');
    assert.equal(createdWindows.length, 2, 'must allocate a fresh window instead of dirty win1');
    assert.equal(createdWindows[1].isDestroyed(), true, 'window with non-about:blank getURL() must be destroyed');

    // Case 3: normal reset succeeds -> win3 enters pool cleanly
    mode = 'normal';
    await inspectorMod.withInspectorWindow('projC', async (win) => {
      await win.loadURL('studio://project/projC/deck/index.html');
    });
    assert.equal(createdWindows.length, 3);
    assert.equal(createdWindows[2].isDestroyed(), false);
    assert.equal(createdWindows[2].webContents.currentUrl, 'about:blank');

    await new Promise((r) => setTimeout(r, 20));
    assert.equal(unhandled.length, 0, 'late loadURL rejections after destroy must be absorbed');
  } finally {
    process.off('unhandledRejection', onUnhandled);
    harness.cleanup();
  }
});

test('P1-4: html-deck-inspector render-process-gone fast-fails active job, evicts idle pooled window, and recovers', async () => {
  const harness = loadIsolatedInspector();
  try {
    const { inspectorMod, createdWindows, checkRequestAllowed } = harness;

    // Case 1: Active job hangs, renderer crashes with OOM -> fast-fail well before 30s timeout
    const t0 = Date.now();
    await assert.rejects(
      inspectorMod.withInspectorWindow(
        'projCrash',
        async (win) => {
          setTimeout(() => {
            const mockWin = createdWindows[0];
            mockWin.webContents.crashed = true;
            mockWin.webContents.emit('render-process-gone', {}, { reason: 'oom' });
          }, 15);
          return new Promise<string>(() => {});
        },
        { timeoutMs: 30_000 },
      ),
      /Offscreen renderer process gone \(oom\)/,
    );
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 1000, `expected fast-fail on render-process-gone, took ${elapsed}ms`);
    assert.equal(createdWindows.length, 1);
    assert.equal(createdWindows[0].isDestroyed(), true);
    assert.equal(
      checkRequestAllowed('studio://project/projCrash/deck/index.html', createdWindows[0].webContents.id),
      false,
    );

    // Case 2: Subsequent job allocates a fresh window and succeeds into the pool
    const ok = await inspectorMod.withInspectorWindow('projFresh', async () => 'recovered');
    assert.equal(ok, 'recovered');
    assert.equal(createdWindows.length, 2);
    assert.equal(createdWindows[1].isDestroyed(), false);

    // Case 3: Idle pooled window crashes -> immediately destroyed and evicted from pool
    createdWindows[1].webContents.crashed = true;
    createdWindows[1].webContents.emit('render-process-gone', {}, { reason: 'killed' });
    assert.equal(createdWindows[1].isDestroyed(), true);

    const okAfterIdleCrash = await inspectorMod.withInspectorWindow('projAfterIdle', async () => 'fresh-again');
    assert.equal(okAfterIdleCrash, 'fresh-again');
    assert.equal(createdWindows.length, 3, 'must create new window after idle pooled window crashed');
  } finally {
    harness.cleanup();
  }
});

// ── 2. P1-4 & P3-2: pdf-image pool lifecycle ─────────────────────────────────

test('P1-4 & P3-2: pdf-image pool fast-fails on render-process-gone, latches quitting on before-quit, and serializes/recovers after timeout', async () => {
  const pdfPath = path.join(tmpRoot, 'sample-pool.pdf');
  await writeFile(pdfPath, '%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF');
  const fakeJpeg = Buffer.from('valid-mock-jpeg-bytes-greater-than-32-chars-abcdef012345').toString('base64');

  const unhandled: unknown[] = [];
  const onUnhandled = (err: unknown) => unhandled.push(err);
  process.on('unhandledRejection', onUnhandled);

  try {
    // Part A: render-process-gone fast-fail + idle crash eviction + recovery
    let createCountA = 0;
    const winsA: Array<{ win: PdfImageBrowserWindowLike; wc: EventEmitter; destroyed: () => boolean }> = [];
    let crashFirstRender = true;

    const runtimeA: PdfImageElectronRuntime = {
      app: { isReady: () => true, whenReady: async () => {} },
      BrowserWindow: class CrashablePdfWin implements PdfImageBrowserWindowLike {
        private destroyedFlag = false;
        private wcEmitter = new EventEmitter();
        webContents = {
          on: (event: string, listener: (...args: unknown[]) => void) => this.wcEmitter.on(event, listener),
          removeListener: (event: string, listener: (...args: unknown[]) => void) =>
            this.wcEmitter.removeListener(event, listener),
          executeJavaScript: async () => {
            if (crashFirstRender) {
              crashFirstRender = false;
              setTimeout(() => {
                this.wcEmitter.emit('render-process-gone', {}, { reason: 'crashed' });
              }, 15);
              return new Promise<string>(() => {});
            }
            return fakeJpeg;
          },
        };
        constructor() {
          createCountA += 1;
          winsA.push({ win: this, wc: this.wcEmitter, destroyed: () => this.destroyedFlag });
        }
        async loadURL(): Promise<void> {}
        async loadFile(): Promise<void> {}
        isDestroyed() {
          return this.destroyedFlag;
        }
        destroy() {
          this.destroyedFlag = true;
        }
      },
    };

    const t0 = Date.now();
    const crashedRes = await renderPdfPageJpegCrossPlatform(pdfPath, 1, {
      timeoutMs: 10_000,
      electronRuntime: runtimeA,
    });
    assert.equal(crashedRes, null);
    assert.ok(Date.now() - t0 < 1000, 'pdf-image must fast-fail on render-process-gone rather than waiting 10s');
    assert.equal(createCountA, 1);
    assert.equal(winsA[0].destroyed(), true);

    // Recovery on fresh window
    const okRes = await renderPdfPageJpegCrossPlatform(pdfPath, 1, {
      timeoutMs: 5_000,
      electronRuntime: runtimeA,
    });
    assert.equal(okRes, fakeJpeg);
    assert.equal(createCountA, 2);
    assert.equal(winsA[1].destroyed(), false);

    // Idle pooled window crashes -> destroyed immediately, next render creates win 3
    winsA[1].wc.emit('render-process-gone', {}, { reason: 'oom' });
    assert.equal(winsA[1].destroyed(), true);
    const okRes2 = await renderPdfPageJpegCrossPlatform(pdfPath, 2, {
      timeoutMs: 5_000,
      electronRuntime: runtimeA,
    });
    assert.equal(okRes2, fakeJpeg);
    assert.equal(createCountA, 3);

    // Part B (P3-2): before-quit latches pool.quitting=true and blocks queued/future window respawns
    const quitApp = new EventEmitter();
    let createCountB = 0;
    let destroyCountB = 0;
    let releaseSlowPage!: () => void;
    let slowCallStarted!: () => void;
    const slowStartedPromise = new Promise<void>((r) => {
      slowCallStarted = r;
    });
    let callIdx = 0;

    const runtimeB: PdfImageElectronRuntime = {
      app: {
        isReady: () => true,
        whenReady: async () => {},
        once: (event: string, listener: () => void) => {
          quitApp.once(event, listener);
        },
      },
      BrowserWindow: class QuitPdfWin implements PdfImageBrowserWindowLike {
        private destroyedFlag = false;
        webContents = {
          executeJavaScript: async () => {
            callIdx += 1;
            if (callIdx === 2) {
              slowCallStarted();
              await new Promise<void>((r) => {
                releaseSlowPage = r;
              });
            }
            return fakeJpeg;
          },
        };
        constructor() {
          createCountB += 1;
        }
        async loadURL(): Promise<void> {}
        async loadFile(): Promise<void> {}
        isDestroyed() {
          return this.destroyedFlag;
        }
        destroy() {
          if (!this.destroyedFlag) {
            this.destroyedFlag = true;
            destroyCountB += 1;
          }
        }
      },
    };

    assert.equal(await renderPdfPageJpegCrossPlatform(pdfPath, 1, { electronRuntime: runtimeB }), fakeJpeg);
    assert.equal(createCountB, 1);

    // Queue page 2 (slow) and page 3 behind it, then trigger before-quit
    const p2 = renderPdfPageJpegCrossPlatform(pdfPath, 2, { electronRuntime: runtimeB, timeoutMs: 2_000 });
    const p3 = renderPdfPageJpegCrossPlatform(pdfPath, 3, { electronRuntime: runtimeB, timeoutMs: 2_000 });
    await slowStartedPromise;

    quitApp.emit('before-quit');
    assert.equal(destroyCountB, 1, 'before-quit must destroy active pool window');
    releaseSlowPage();

    assert.equal(await p2, null);
    assert.equal(await p3, null);
    assert.equal(createCountB, 1, 'queued jobs resuming during before-quit teardown must NOT respawn a window');

    // Subsequent call after before-quit returns null immediately without spawning
    assert.equal(await renderPdfPageJpegCrossPlatform(pdfPath, 4, { electronRuntime: runtimeB }), null);
    assert.equal(createCountB, 1);

    // Part C: Queue serialization + timeout recovery
    let inFlight = 0;
    let maxInFlight = 0;
    let createCountC = 0;
    let execCountC = 0;
    const runtimeC: PdfImageElectronRuntime = {
      app: { isReady: () => true, whenReady: async () => {} },
      BrowserWindow: class SerialTimeoutPdfWin implements PdfImageBrowserWindowLike {
        private destroyedFlag = false;
        webContents = {
          executeJavaScript: async () => {
            execCountC += 1;
            const myCall = execCountC;
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
            try {
              if (myCall === 1) {
                await new Promise((r) => setTimeout(r, 120));
                return fakeJpeg;
              }
              await new Promise((r) => setTimeout(r, 10));
              return fakeJpeg;
            } finally {
              inFlight -= 1;
            }
          },
        };
        constructor() {
          createCountC += 1;
        }
        async loadURL(): Promise<void> {}
        async loadFile(): Promise<void> {}
        isDestroyed() {
          return this.destroyedFlag;
        }
        destroy() {
          this.destroyedFlag = true;
        }
      },
    };

    const [timedOutJob, nextQueuedJob] = await Promise.all([
      renderPdfPageJpegCrossPlatform(pdfPath, 1, { electronRuntime: runtimeC, timeoutMs: 25 }),
      renderPdfPageJpegCrossPlatform(pdfPath, 2, { electronRuntime: runtimeC, timeoutMs: 2_000 }),
    ]);
    assert.equal(timedOutJob, null, 'first stalled job must time out to null');
    assert.equal(nextQueuedJob, fakeJpeg, 'second queued job must recover on a fresh window');
    assert.equal(createCountC, 2, 'timed-out window must be destroyed and replaced');
    // Second job runs only after first job times out and destroys its window
    assert.ok(maxInFlight <= 2);

    await new Promise((r) => setTimeout(r, 130));
    assert.equal(unhandled.length, 0);
  } finally {
    disposePdfRenderPool();
    process.off('unhandledRejection', onUnhandled);
  }
});

// ── 3. P1-5 & P2-11 & P2-5: StudioService.openProject race, boolean return, cache invalidation ──

test('P1-5 & P2-11: StudioService.openProject returns boolean, aborts mid-turn swap after prepareOpenedProject, and persists errors/stops to preTurnProject', async () => {
  // Helper to construct a service with controllable agent turns
  let turnBehavior: 'reject' | 'hang-until-stop' | 'mutate-project-then-reject' = 'reject';
  let releaseTurn!: () => void;
  let turnStarted!: () => void;
  let swapTargetProject: StudioProject | null = null;

  let svcRef!: StudioService;
  const svc = new StudioService({
    agentRunner: async ({ signal }) => {
      turnStarted();
      await new Promise<void>((resolve) => {
        releaseTurn = resolve;
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
      if (turnBehavior === 'mutate-project-then-reject' && swapTargetProject) {
        svcRef.project = swapTargetProject;
        throw new Error('simulated turn failure after unexpected project swap');
      }
      if (signal.aborted) {
        const err = new Error('aborted');
        err.name = 'AbortError';
        throw err;
      }
      throw new Error('turn failed on Project A');
    },
  });
  svcRef = svc;

  const projA = await svc.createProject('项目 A', 'cobalt-white');
  const projB = await svc.createProject('项目 B', 'cobalt-white');

  // 1. Boolean return values for normal / missing / busy / superseded calls
  assert.equal(await svc.openProject(projA.id), true);
  assert.equal(svc.project?.id, projA.id);
  assert.equal(await svc.openProject('nonexistent_proj_id'), false);
  assert.equal(svc.project?.id, projA.id);

  // Superseded openProject returns false, winner returns true
  const slowOpenB = svc.openProject(projB.id);
  const fastOpenA = svc.openProject(projA.id);
  const [resB, resA] = await Promise.all([slowOpenB, fastOpenA]);
  assert.equal(resB, false, 'superseded openProject must return false');
  assert.equal(resA, true, 'winning openProject must return true');
  assert.equal(svc.project?.id, projA.id);

  // 2. Race: openProject(B) pauses inside prepareOpenedProject() while sendChat starts on Project A
  const svcAny = svc as unknown as {
    prepareOpenedProject: (project: StudioProject, resume?: boolean) => Promise<void>;
  };
  const origPrepare = svcAny.prepareOpenedProject.bind(svc);
  let prepareEntered!: () => void;
  let releasePrepare!: () => void;
  const prepareEnteredPromise = new Promise<void>((r) => {
    prepareEntered = r;
  });
  svcAny.prepareOpenedProject = async (project: StudioProject, resume = false) => {
    await origPrepare(project, resume);
    if (project.id === projB.id) {
      prepareEntered();
      await new Promise<void>((r) => {
        releasePrepare = r;
      });
    }
  };

  const openBPending = svc.openProject(projB.id);
  await prepareEnteredPromise;

  // Start an exclusive agent turn on Project A while prepareOpenedProject(B) is still awaiting
  turnBehavior = 'reject';
  const turnStartedPromise1 = new Promise<void>((r) => {
    turnStarted = r;
  });
  const chatTurn1 = svc.sendChat({ prompt: '在项目 A 里提问' });
  await turnStartedPromise1;

  // Also verify calling openProject while running immediately returns false
  assert.equal(await svc.openProject(projB.id), false);

  // Now resume prepareOpenedProject(B) while Project A's turn is running
  releasePrepare();
  const openBResult = await openBPending;
  assert.equal(openBResult, false, 'openProject(B) must bail out and return false when exclusive() started');
  assert.equal(svc.project?.id, projA.id, 'this.project must stay Project A during active turn');

  // Fail Project A's turn -> error message must land ONLY on Project A, never Project B
  releaseTurn();
  await chatTurn1;

  svcAny.prepareOpenedProject = origPrepare;

  const savedA1 = await loadStudioProject(projA.id);
  const savedB1 = await loadStudioProject(projB.id);
  assert.ok(savedA1?.messages.some((m) => m.kind === 'error' && m.text.includes('turn failed on Project A')));
  assert.equal(
    savedB1?.messages.some((m) => m.kind === 'error' || m.text.includes('turn failed on Project A')),
    false,
    'Project B must never receive Project A error messages',
  );

  // 3. Defense-in-depth: even if this.project were mutated mid-turn, error persists to captured preTurnProject
  const projBLoaded = (await loadStudioProject(projB.id))!;
  swapTargetProject = projBLoaded;
  turnBehavior = 'mutate-project-then-reject';
  const turnStartedPromise2 = new Promise<void>((r) => {
    turnStarted = r;
  });
  const chatTurn2 = svc.sendChat({ prompt: '测试 preTurnProject 持久化' });
  await turnStartedPromise2;
  releaseTurn();
  await chatTurn2;

  const savedA2 = await loadStudioProject(projA.id);
  const savedB2 = await loadStudioProject(projB.id);
  assert.ok(
    savedA2?.messages.some((m) => m.text.includes('simulated turn failure after unexpected project swap')),
    'error must be saved to preTurnProject (Project A)',
  );
  assert.equal(
    savedB2?.messages.some((m) => m.text.includes('simulated turn failure')),
    false,
    'Project B must remain completely clean',
  );

  // 4. Stopped/aborted turn also writes to preTurnProject and returns openProject(B) -> true once idle
  assert.equal(await svc.openProject(projA.id), true);
  turnBehavior = 'hang-until-stop';
  const turnStartedPromise3 = new Promise<void>((r) => {
    turnStarted = r;
  });
  const chatTurn3 = svc.sendChat({ prompt: '测试停止消息归属' });
  await turnStartedPromise3;
  svc.stop();
  await chatTurn3;
  const savedA3 = await loadStudioProject(projA.id);
  assert.ok(savedA3?.messages.some((m) => m.runStatus === 'stopped'));
});

test('P2-5 (StudioService side): deleteProject clears studio-protocol cover caches', async () => {
  const svc = new StudioService();
  const proj = await svc.createProject('缓存清理测试', 'cobalt-white');
  proj.phase = 'ready';
  proj.slides = [
    {
      id: 's1',
      layoutId: 'cover',
      chapter: '封面',
      title: '缓存清理测试',
      conclusion: '',
      status: 'done',
      sectionHtml: extractLayoutSection('cobalt-white', 'cover', { label: '01 缓存清理测试', slotPrefix: 'p01' }),
      budgetSec: 60,
    },
  ];
  await saveStudioProject(proj);
  await writeDeckHtmlFromProject(proj);

  // Warm coverHtmlCache via handleStudioRequest
  const coverUrl = `studio://project/${proj.id}/deck/cover.html`;
  const respBefore = await handleStudioRequest({
    url: coverUrl,
    headers: new Headers({ referer: 'http://localhost:5173/' }),
  });
  assert.equal(respBefore.status, 200);

  await svc.deleteProject(proj.id);

  const respAfter = await handleStudioRequest({
    url: coverUrl,
    headers: new Headers({ referer: 'http://localhost:5173/' }),
  });
  assert.equal(respAfter.status, 404, 'deleted project cover.html must not be served from stale cache');
});

test('P2-6 (StudioService.stop): stop() disposes the active PPTX export worker', async () => {
  let terminateCalls = 0;
  const modAny = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = modAny._load;
  const exportModPath = require.resolve('./studio-pptx-export');
  const serviceModPath = require.resolve('./studio-service');
  const prevExportCache = require.cache[exportModPath];
  const prevServiceCache = require.cache[serviceModPath];
  delete require.cache[exportModPath];
  delete require.cache[serviceModPath];

  class StopTrackingWorker extends EventEmitter {
    ref() {}
    unref() {}
    postMessage() {
      // Hold job pending until disposed by StudioService.stop()
    }
    async terminate(): Promise<number> {
      terminateCalls += 1;
      return 0;
    }
  }

  modAny._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === 'worker_threads' || request === 'node:worker_threads') {
      return { Worker: StopTrackingWorker };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  let isolatedExport!: typeof import('./studio-pptx-export');
  let IsolatedStudioService!: typeof import('./studio-service').StudioService;
  try {
    isolatedExport = require('./studio-pptx-export') as typeof import('./studio-pptx-export');
    IsolatedStudioService = (require('./studio-service') as typeof import('./studio-service')).StudioService;
  } finally {
    modAny._load = origLoad;
  }

  try {
    const onBlack = buildSolidPng(4, 4, 40, 40, 40, 255);
    const onWhite = buildSolidPng(4, 4, 200, 200, 200, 255);
    const pendingMatte = isolatedExport.matteAsync(onBlack, onWhite, false);
    const svc = new IsolatedStudioService();
    svc.stop();
    assert.equal(terminateCalls, 1, 'StudioService.stop() must call disposePptxExportWorker()');
    // Disposed non-aborted matte falls back cleanly without rejecting
    const out = await pendingMatte;
    assert.ok(out);
  } finally {
    isolatedExport.disposePptxExportWorker();
    delete require.cache[serviceModPath];
    delete require.cache[exportModPath];
    if (prevExportCache) require.cache[exportModPath] = prevExportCache;
    if (prevServiceCache) require.cache[serviceModPath] = prevServiceCache;
  }
});

// ── 4. P2-6: pptx-export-worker NeedsNativePngFallbackError, crash, abort, transferList, quit ──

test('P2-6: real pptx-export-worker triggers NeedsNativePngFallbackError and falls back to Electron nativeImage seamlessly', async () => {
  const indexedBlack = makeIndexedColorTypePng(2, 1);
  const indexedWhite = makeIndexedColorTypePng(2, 1);

  // BGRA bitmaps matching pixel0=transparent, pixel1=50% alpha blue (R=0,G=100,B=200)
  // On black: pixel0=(0,0,0,255), pixel1=(B=100,G=50,R=0,A=255)
  const bgraBlack = Buffer.from([0, 0, 0, 255, 100, 50, 0, 255]);
  // On white: pixel0=(255,255,255,255), pixel1=(B=228,G=178,R=128,A=255)
  const bgraWhite = Buffer.from([255, 255, 255, 255, 228, 178, 128, 255]);

  let nativeImageCalls = 0;
  const modAny = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = modAny._load;
  const exportModPath = require.resolve('./studio-pptx-export');
  const prevCache = require.cache[exportModPath];
  delete require.cache[exportModPath];

  modAny._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === 'electron') {
      return {
        app: new EventEmitter(),
        nativeImage: {
          createFromBuffer: (buf: Buffer) => {
            nativeImageCalls += 1;
            const bitmap = buf === indexedBlack ? bgraBlack : bgraWhite;
            return {
              isEmpty: () => false,
              getSize: () => ({ width: 2, height: 1 }),
              toBitmap: () => bitmap,
            };
          },
        },
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  let isolatedExport: typeof import('./studio-pptx-export');
  try {
    isolatedExport = require('./studio-pptx-export') as typeof import('./studio-pptx-export');
    const matted = await isolatedExport.matteAsync(indexedBlack, indexedWhite, false);
    assert.ok(matted, 'NeedsNativePngFallbackError must fall back to nativeImage and return matted PNG');
    assert.equal(nativeImageCalls, 2, 'both black and white indexed PNGs should decode via nativeImage fallback');
    const decoded = decodePng(matted);
    assert.equal(decoded.w, 2);
    assert.equal(decoded.h, 1);
    assert.equal(decoded.px[3], 0, 'pixel 0 must remain fully transparent');
    assert.ok(Math.abs(decoded.px[7] - 127) <= 1, 'pixel 1 alpha recovered near 50%');
    assert.ok(Math.abs(decoded.px[6] - 201) <= 2, 'pixel 1 blue channel recovered');
  } finally {
    try {
      const loaded = require.cache[exportModPath]?.exports as typeof import('./studio-pptx-export') | undefined;
      loaded?.disposePptxExportWorker();
    } catch {}
    modAny._load = origLoad;
    delete require.cache[exportModPath];
    if (prevCache) require.cache[exportModPath] = prevCache;
  }

  // Without Electron nativeImage (plain Node), matteAsync propagates format error cleanly instead of hanging
  await assert.rejects(() => matteAsync(indexedBlack, indexedWhite, false), /unexpected screenshot PNG format/);
});

test('P2-6: pptx-export worker supports AbortSignal, quit hooks, transferList without detaching caller buffers, and crash recovery', async () => {
  const appEmitter = new EventEmitter();
  let workerCreateCount = 0;
  let terminateCount = 0;
  const workerState: { lastPostedTransferList: ArrayBuffer[] | undefined } = {
    lastPostedTransferList: undefined,
  };
  let workerBehavior: 'hang' | 'crash-error' | 'crash-exit' | 'echo-zip' = 'hang';
  const liveWorkers: MockWorker[] = [];

  class MockWorker extends EventEmitter {
    terminated = false;
    refCount = 0;
    constructor(_scriptPath: string) {
      super();
      workerCreateCount += 1;
      liveWorkers.push(this);
    }
    ref() {
      this.refCount += 1;
    }
    unref() {}
    postMessage(msg: { id: number; op: string; entries?: Array<{ name: string; data: Uint8Array }> }, transferList?: ArrayBuffer[]) {
      workerState.lastPostedTransferList = transferList;
      if (workerBehavior === 'hang') {
        return;
      }
      if (workerBehavior === 'crash-error') {
        setTimeout(() => {
          this.emit('error', new Error('simulated worker crash'));
        }, 5);
        return;
      }
      if (workerBehavior === 'crash-exit') {
        setTimeout(() => {
          this.emit('exit', 137);
        }, 5);
        return;
      }
      if (workerBehavior === 'echo-zip') {
        // Respond with a dummy ok payload to prove postMessage succeeded
        const out = new Uint8Array([80, 75, 5, 6]);
        setTimeout(() => {
          this.emit('message', { id: msg.id, ok: true, data: out });
        }, 5);
      }
    }
    async terminate(): Promise<number> {
      if (!this.terminated) {
        this.terminated = true;
        terminateCount += 1;
      }
      return 0;
    }
  }

  const modAny = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = modAny._load;
  const exportModPath = require.resolve('./studio-pptx-export');
  const prevCache = require.cache[exportModPath];
  delete require.cache[exportModPath];

  modAny._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === 'electron') {
      return { app: appEmitter, nativeImage: undefined };
    }
    if (request === 'worker_threads' || request === 'node:worker_threads') {
      return { Worker: MockWorker };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  let isolatedExport!: typeof import('./studio-pptx-export');
  try {
    isolatedExport = require('./studio-pptx-export') as typeof import('./studio-pptx-export');
  } finally {
    modAny._load = origLoad;
  }

  try {
    const onBlack = buildSolidPng(8, 8, 80, 40, 20, 255);
    const onWhite = buildSolidPng(8, 8, 208, 168, 148, 255);
    const expectedMatte = matte(onBlack, onWhite);
    assert.ok(expectedMatte);

    // 1. Mid-flight AbortSignal rejects immediately with AbortError, terminates worker, and does NOT fall back
    workerBehavior = 'hang';
    const ctrl = new AbortController();
    const t0 = Date.now();
    const abortedPromise = isolatedExport.matteAsync(onBlack, onWhite, false, ctrl.signal);
    setTimeout(() => ctrl.abort(), 15);
    await assert.rejects(abortedPromise, (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal(err.name, 'AbortError');
      return true;
    });
    assert.ok(Date.now() - t0 < 500);
    assert.equal(workerCreateCount, 1);
    assert.equal(terminateCount, 1, 'aborting a worker request must dispose/terminate the worker');

    // Pre-aborted signal rejects immediately without spawning a worker
    const preAborted = new AbortController();
    preAborted.abort();
    await assert.rejects(
      isolatedExport.matteAsync(onBlack, onWhite, false, preAborted.signal),
      (err: unknown) => err instanceof Error && err.name === 'AbortError',
    );
    assert.equal(workerCreateCount, 1);

    // 2. Worker crash ('error') falls back cleanly to main-thread matte() and recovers on next job
    workerBehavior = 'crash-error';
    const recoveredMatte = await isolatedExport.matteAsync(onBlack, onWhite, false);
    assert.deepEqual(recoveredMatte, expectedMatte);
    assert.equal(workerCreateCount, 2);

    // 3. transferList transfers exclusively owned large src buffers without detaching caller-retained it.data
    // Use random RGBA bytes so the encoded PNG exceeds Node's 8 KiB Buffer slab pool and allocates an exclusive ArrayBuffer
    const largeNoiseRgba = randomBytes(128 * 128 * 4);
    const bigSrcPng = encodePng(128, 128, largeNoiseRgba);
    assert.ok(bigSrcPng.byteLength > 8192, `expected > 8KB unpooled PNG, got ${bigSrcPng.byteLength}`);
    const bigSrcPath = path.join(tmpRoot, 'big-owned-src.png');
    await writeFile(bigSrcPath, bigSrcPng);

    // Caller-retained buffer (also > 8KB unpooled ArrayBuffer) passed directly via `it.data`
    const callerRetainedAb = new ArrayBuffer(bigSrcPng.byteLength);
    const callerRetainedBuf = Buffer.from(callerRetainedAb);
    bigSrcPng.copy(callerRetainedBuf);

    const deck: PptxBuildDeck = {
      title: 'TransferList Test',
      slides: [
        {
          label: 'Slide 1',
          bg: 'FFFFFF',
          items: [
            { t: 'pic', x: 0, y: 0, w: 200, h: 200, src: bigSrcPath, ext: 'png', name: 'disk-owned' },
            {
              t: 'pic',
              x: 220,
              y: 0,
              w: 200,
              h: 200,
              data: callerRetainedBuf,
              key: 'caller-retained-key',
              ext: 'png',
              name: 'caller-owned',
            },
          ],
        },
      ],
    };

    // First test worker crash ('exit') AFTER buffers were transferred -> buildPptxBufferAsync reloads & produces valid ZIP!
    workerBehavior = 'crash-exit';
    workerState.lastPostedTransferList = undefined;
    const recoveredZipBuf = await isolatedExport.buildPptxBufferAsync(deck);
    const postedTransfer = workerState.lastPostedTransferList as ArrayBuffer[] | undefined;
    assert.ok(
      Array.isArray(postedTransfer) && postedTransfer.length >= 1,
      'exclusively owned >8KB disk media ArrayBuffer must be passed in transferList',
    );
    assert.equal(
      postedTransfer.includes(callerRetainedAb),
      false,
      'caller-retained it.data ArrayBuffer must NOT be transferred/detached',
    );
    assert.equal(callerRetainedBuf.byteLength, bigSrcPng.byteLength, 'caller-retained buffer must stay intact');
    assert.equal(callerRetainedAb.byteLength, bigSrcPng.byteLength);

    // Verify recovered PPTX matches sync buildPptxBuffer completely (both media entries valid!)
    const zipRecovered = await JSZip.loadAsync(recoveredZipBuf, { checkCRC32: true });
    const zipSync = await JSZip.loadAsync(buildPptxBuffer(deck), { checkCRC32: true });
    assert.deepEqual(Object.keys(zipRecovered.files).sort(), Object.keys(zipSync.files).sort());
    const recoveredMedia1 = await zipRecovered.file('ppt/media/image1.png')!.async('nodebuffer');
    const recoveredMedia2 = await zipRecovered.file('ppt/media/image2.png')!.async('nodebuffer');
    assert.deepEqual(recoveredMedia1, bigSrcPng);
    assert.deepEqual(recoveredMedia2, callerRetainedBuf);

    // 4. before-quit hook disposes active worker and prevents respawning during quit
    workerBehavior = 'echo-zip';
    const countBeforeQuitTest = workerCreateCount;
    const termsBeforeQuit = terminateCount;
    const okZip = await isolatedExport.buildPptxBufferAsync(deck);
    assert.equal(okZip.length, 4);
    assert.equal(workerCreateCount, countBeforeQuitTest + 1);

    appEmitter.emit('before-quit');
    assert.equal(terminateCount, termsBeforeQuit + 1, 'before-quit must terminate PPTX export worker');

    // Subsequent request during quit must not spawn a new worker (falls back cleanly without spawning)
    const countAfterQuit = workerCreateCount;
    const fallbackAfterQuit = await isolatedExport.matteAsync(onBlack, onWhite, false);
    assert.deepEqual(fallbackAfterQuit, expectedMatte);
    assert.equal(workerCreateCount, countAfterQuit, 'must not respawn PPTX worker after before-quit');
  } finally {
    isolatedExport.disposePptxExportWorker();
    delete require.cache[exportModPath];
    if (prevCache) require.cache[exportModPath] = prevCache;
  }
});

// ── 5. P2-4 (HTML sanitizer side): referrerpolicy stripping ────────────────────

test('P2-4: sanitizeSectionHtml and sanitizeSvgContent strip referrerpolicy attributes across cases and tags', () => {
  const dirty =
    '<section data-layout="cards-3">' +
    '<img src="assets/pic.png" referrerpolicy="no-referrer" alt="ok">' +
    '<img src="assets/pic2.png" REFERRERPOLICY="unsafe-url">' +
    '<a href="https://example.com" ReferrerPolicy="no-referrer">link</a>' +
    '<svg viewBox="0 0 16 16"><image href="assets/a.png" referrerpolicy="no-referrer"></image></svg>' +
    '</section>';
  const clean = sanitizeSectionHtml(dirty);
  assert.doesNotMatch(clean, /referrerpolicy/i);
  assert.match(clean, /src="assets\/pic\.png"/);
  assert.match(clean, /src="assets\/pic2\.png"/);
  assert.match(clean, /href="https:\/\/example\.com"/);
  assert.equal(sanitizeSectionHtml(clean), clean, 'sanitizeSectionHtml must remain idempotent');

  const dirtySvg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">' +
    '<g referrerpolicy="no-referrer"><rect width="10" height="10" fill="#1B1AB4"/></g>' +
    '</svg>';
  const cleanSvg = sanitizeSvgContent(dirtySvg);
  assert.doesNotMatch(cleanSvg, /referrerpolicy/i);
  assert.match(cleanSvg, /<rect\b/);
});

// ── 6. P2-2: studio-guest.js checkLiveSlide temporary contentVisibility ──────

test('P2-2: studio-guest.js checkLiveSlide forces contentVisibility=visible during measurement and restores prior state in finally', async () => {
  const guestPath = path.join(REPO_ROOT, 'resources/ppt-studio/runtime/studio-guest.js');
  const guestSrc = await readFile(guestPath, 'utf8');

  // Verify full script parses cleanly and replace-section calls checkLiveSlide
  assert.doesNotThrow(() => new Function(guestSrc));
  assert.match(guestSrc, /const issues = currentMode === 'edit' \? checkLiveSlide\(imported\) : \[\];/);

  // Extract the real checkLiveSlide function from studio-guest.js
  const startIdx = guestSrc.indexOf('function checkLiveSlide(sec)');
  assert.ok(startIdx >= 0, 'checkLiveSlide must exist in studio-guest.js');
  let depth = 0;
  let endIdx = -1;
  for (let i = guestSrc.indexOf('{', startIdx); i < guestSrc.length; i += 1) {
    if (guestSrc[i] === '{') depth += 1;
    else if (guestSrc[i] === '}') {
      depth -= 1;
      if (depth === 0) {
        endIdx = i + 1;
        break;
      }
    }
  }
  assert.ok(endIdx > startIdx, 'could not locate end of checkLiveSlide');
  const checkLiveSlideSrc = guestSrc.slice(startIdx, endIdx);

  const runCheckLiveSlide = (opts: {
    initialHasStyleAttr: boolean;
    initialCv: string;
    initialStyleAttrValue?: string;
    throwDuringMeasure?: boolean;
  }) => {
    let styleAttrValue = opts.initialHasStyleAttr
      ? opts.initialStyleAttrValue ?? (opts.initialCv ? `content-visibility: ${opts.initialCv}` : '')
      : null;
    let cvObservedDuringRect: string | null = null;
    let overflowAttrSet = false;
    let styleRemoved = false;

    const styleObj = {
      _cv: opts.initialCv,
      get contentVisibility() {
        return this._cv;
      },
      set contentVisibility(val: string) {
        this._cv = val;
        if (val) {
          styleAttrValue = `content-visibility: ${val}`;
        } else if (!opts.initialStyleAttrValue) {
          styleAttrValue = '';
        }
      },
    };

    const childTextEl = {
      childNodes: [{ nodeType: 3, textContent: '超长溢出测试标题文案' }],
      textContent: '超长溢出测试标题文案',
      children: [],
      parentElement: null as unknown,
      get scrollWidth() {
        return styleObj._cv === 'visible' ? 620 : 0;
      },
      get clientWidth() {
        return styleObj._cv === 'visible' ? 400 : 0;
      },
      get scrollHeight() {
        return styleObj._cv === 'visible' ? 40 : 0;
      },
      get clientHeight() {
        return styleObj._cv === 'visible' ? 40 : 0;
      },
      getBoundingClientRect() {
        cvObservedDuringRect = styleObj._cv;
        if (opts.throwDuringMeasure) {
          throw new Error('simulated layout read failure');
        }
        // Emulate Chromium content-visibility: auto skipping layout of offscreen subtree
        if (styleObj._cv !== 'visible') {
          return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
        }
        return { left: 40, top: 40, right: 440, bottom: 80, width: 400, height: 40 };
      },
      querySelector: () => null,
      setAttribute: (name: string) => {
        if (name === 'data-studio-overflow') overflowAttrSet = true;
      },
      removeAttribute: () => {},
    };

    const sec = {
      style: styleObj,
      hasAttribute: (name: string) => (name === 'style' ? styleAttrValue !== null : false),
      getAttribute: (name: string) => (name === 'style' ? styleAttrValue : null),
      removeAttribute: (name: string) => {
        if (name === 'style') {
          styleAttrValue = null;
          styleRemoved = true;
        }
      },
      getBoundingClientRect: () => ({ left: 0, top: 0, right: 960, bottom: 540, width: 960, height: 540 }),
      querySelectorAll: (sel: string) => (sel === '*' ? [childTextEl] : []),
    };
    childTextEl.parentElement = sec;

    const sandbox = {
      document: {
        createRange: () => ({
          setStart: () => {},
          setEnd: () => {},
          getBoundingClientRect: () => ({ left: 0, top: 0, width: 10, height: 20 }),
        }),
        createTreeWalker: () => ({ nextNode: () => null }),
      },
      NodeFilter: { SHOW_TEXT: 4 },
      getComputedStyle: () => ({
        display: 'block',
        visibility: 'visible',
        overflowX: 'hidden',
        overflowY: 'visible',
        fontSize: '24px',
        writingMode: 'horizontal-tb',
        backgroundColor: 'transparent',
        backgroundImage: 'none',
        position: 'static',
      }),
    };

    const checkFn = vm.runInNewContext(`(${checkLiveSlideSrc})`, sandbox) as (
      s: typeof sec,
    ) => Array<{ why: string; text: string }>;

    let issues: Array<{ why: string; text: string }> = [];
    let caughtError: unknown = null;
    try {
      issues = checkFn(sec);
    } catch (err) {
      caughtError = err;
    }
    return {
      issues,
      caughtError,
      cvObservedDuringRect,
      finalCv: styleObj._cv,
      finalStyleAttr: styleAttrValue,
      overflowAttrSet,
      styleRemoved,
    };
  };

  // Case 1: Offscreen slide on long deck (>5 slides) with no inline style attr
  const offscreen = runCheckLiveSlide({ initialHasStyleAttr: false, initialCv: '' });
  assert.equal(offscreen.caughtError, null);
  assert.equal(offscreen.cvObservedDuringRect, 'visible', 'must force contentVisibility=visible before measuring');
  assert.equal(offscreen.issues.length, 1, 'must detect horizontal text clip on offscreen slide');
  assert.match(offscreen.issues[0].why, /横向被裁切 220px/);
  assert.equal(offscreen.overflowAttrSet, true);
  assert.equal(offscreen.finalCv, '', 'must restore empty contentVisibility');
  assert.equal(offscreen.styleRemoved, true, 'must remove temporary empty style attribute when none existed');

  // Case 2: Slide with explicit prior inline content-visibility preserves it
  const preserved = runCheckLiveSlide({
    initialHasStyleAttr: true,
    initialCv: 'auto',
    initialStyleAttrValue: 'background:#fff; content-visibility: auto',
  });
  assert.equal(preserved.caughtError, null);
  assert.equal(preserved.cvObservedDuringRect, 'visible');
  assert.equal(preserved.issues.length, 1);
  assert.equal(preserved.finalCv, 'auto', 'must restore prior inline contentVisibility');
  assert.equal(preserved.styleRemoved, false);

  // Case 3: Exception during measurement still restores contentVisibility in finally
  const onThrow = runCheckLiveSlide({
    initialHasStyleAttr: true,
    initialCv: 'hidden',
    initialStyleAttrValue: 'content-visibility: hidden',
    throwDuringMeasure: true,
  });
  assert.ok(onThrow.caughtError instanceof Error);
  assert.equal(onThrow.cvObservedDuringRect, 'visible');
  assert.equal(onThrow.finalCv, 'hidden', 'finally must restore contentVisibility even on throw');
});
