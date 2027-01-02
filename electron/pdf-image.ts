import { execFile } from 'child_process';
import { loadPage } from './pages';
import { MAX_CROSS_PLATFORM_PDF_BYTES } from './file-formats';
import { readFile, stat } from 'fs/promises';
import * as path from 'path';

// Renders a single 1-based page of a local PDF into a base64 JPEG for OpenAI-compatible vision models
// (which take per-message image_url rather than Gemini's whole-PDF Files API).
// On macOS, uses Quartz PDFKit via JXA.
// On non-darwin (Windows/Linux), falls back to an offscreen hidden Electron BrowserWindow running pdfjs-dist canvas,
// and degrades gracefully to `null` when Electron is unavailable (e.g. headless Node unit tests).

const MAX_CACHE = 64;
export const PDF_PAGE_IMAGE_MAX_EDGE = 960;
export const PDF_PAGE_IMAGE_JPEG_QUALITY = 0.72;
export const PDF_RENDER_POOL_IDLE_TTL_MS = 30_000;
const PDF_POOL_MAX_LOADED_DOCS = 2;
const PDF_DOC_CACHE_MISS = '__PDF_DOC_MISS__';
const cache = new Map<string, Promise<string | null>>();

export interface PdfImageBrowserWindowLike {
  loadURL: (url: string) => Promise<void>;
  loadFile: (file: string) => Promise<void>;
  webContents: {
    executeJavaScript: (code: string, userGesture?: boolean) => Promise<unknown>;
    on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
    removeListener?: (event: string, listener: (...args: unknown[]) => void) => unknown;
    isCrashed?: () => boolean;
  };
  isDestroyed: () => boolean;
  destroy: () => void;
}

export interface PdfImageElectronRuntime {
  app: {
    isReady: () => boolean;
    whenReady: () => Promise<void>;
    once?: (event: string, listener: () => void) => void;
  };
  BrowserWindow: new (options: Record<string, unknown>) => PdfImageBrowserWindowLike;
}

export interface RenderPdfPageJpegOptions {
  maxEdge?: number;
  quality?: number;
  /** Optional render timeout in milliseconds (defaults to 15000). */
  timeoutMs?: number;
  /** Optional pooled offscreen window idle TTL in milliseconds (defaults to 30000). */
  idleTtlMs?: number;
  /** Test-only override to exercise the Electron offscreen renderer or headless fallback on any OS. */
  electronRuntime?: PdfImageElectronRuntime | null;
}

interface PdfRenderPoolState {
  win: PdfImageBrowserWindowLike | null;
  loaded: boolean;
  loadedDocKeys: Set<string>;
  idleTimer: ReturnType<typeof setTimeout> | null;
  queue: Promise<unknown>;
  quitHookRegistered: boolean;
  quitting: boolean;
  activeCrashHandler: ((reason: string) => void) | null;
}

const pdfRenderPools = new WeakMap<PdfImageElectronRuntime, PdfRenderPoolState>();
const activePdfRenderPools = new Set<PdfRenderPoolState>();
let cachedDefaultElectronRuntime: PdfImageElectronRuntime | null | undefined;

function destroyPoolWindow(pool: PdfRenderPoolState): void {
  if (pool.idleTimer) {
    clearTimeout(pool.idleTimer);
    pool.idleTimer = null;
  }
  const win = pool.win;
  pool.win = null;
  pool.loaded = false;
  pool.loadedDocKeys.clear();
  activePdfRenderPools.delete(pool);
  if (win) {
    try {
      if (!win.isDestroyed()) win.destroy();
    } catch {}
  }
}

function schedulePoolIdleDestroy(pool: PdfRenderPoolState, idleTtlMs: number): void {
  if (pool.idleTimer) {
    clearTimeout(pool.idleTimer);
    pool.idleTimer = null;
  }
  if (!pool.win || pool.win.isDestroyed()) return;
  const ttl = Math.max(0, Math.round(idleTtlMs));
  if (ttl === 0) {
    destroyPoolWindow(pool);
    return;
  }
  pool.idleTimer = setTimeout(() => {
    pool.idleTimer = null;
    destroyPoolWindow(pool);
  }, ttl);
  pool.idleTimer.unref?.();
}

export function disposePdfRenderPool(): void {
  for (const pool of [...activePdfRenderPools]) {
    destroyPoolWindow(pool);
  }
}

function getPoolForRuntime(runtime: PdfImageElectronRuntime): PdfRenderPoolState {
  let pool = pdfRenderPools.get(runtime);
  if (!pool) {
    pool = {
      win: null,
      loaded: false,
      loadedDocKeys: new Set<string>(),
      idleTimer: null,
      queue: Promise.resolve(),
      quitHookRegistered: false,
      quitting: false,
      activeCrashHandler: null,
    };
    pdfRenderPools.set(runtime, pool);
  }
  if (!pool.quitHookRegistered && typeof runtime.app.once === 'function') {
    pool.quitHookRegistered = true;
    const onQuit = () => {
      pool!.quitting = true;
      destroyPoolWindow(pool!);
    };
    runtime.app.once('before-quit', onQuit);
    runtime.app.once('will-quit', onQuit);
  }
  return pool;
}

function touchPoolDocKey(pool: PdfRenderPoolState, docKey: string): void {
  if (pool.loadedDocKeys.has(docKey)) {
    pool.loadedDocKeys.delete(docKey);
  }
  pool.loadedDocKeys.add(docKey);
  while (pool.loadedDocKeys.size > PDF_POOL_MAX_LOADED_DOCS) {
    const oldest = pool.loadedDocKeys.values().next().value;
    if (oldest === undefined) break;
    pool.loadedDocKeys.delete(oldest);
  }
}

function resolveElectronRuntime(override?: PdfImageElectronRuntime | null): PdfImageElectronRuntime | null {
  if (override !== undefined) return override;
  if (cachedDefaultElectronRuntime !== undefined) return cachedDefaultElectronRuntime;
  try {
    if (!process.versions?.electron) {
      cachedDefaultElectronRuntime = null;
      return null;
    }
    const mod = require('electron') as Partial<PdfImageElectronRuntime>;
    if (
      !mod ||
      typeof mod.BrowserWindow !== 'function' ||
      !mod.app ||
      typeof mod.app.isReady !== 'function' ||
      typeof mod.app.whenReady !== 'function'
    ) {
      cachedDefaultElectronRuntime = null;
      return null;
    }
    cachedDefaultElectronRuntime = mod as PdfImageElectronRuntime;
    return cachedDefaultElectronRuntime;
  } catch {
    cachedDefaultElectronRuntime = null;
    return null;
  }
}

export async function renderPdfPageJpegCrossPlatform(
  pdfPath: string,
  pageNumber: number,
  opts?: RenderPdfPageJpegOptions,
): Promise<string | null> {
  if (pageNumber < 1) return null;
  const runtime = resolveElectronRuntime(opts?.electronRuntime);
  if (!runtime) return null;

  const resolvedPdfPath = path.resolve(pdfPath);
  const st = await stat(resolvedPdfPath).catch(() => null);
  if (!st || !st.isFile() || st.size === 0 || st.size > MAX_CROSS_PLATFORM_PDF_BYTES) {
    return null;
  }

  const maxEdge = Math.max(320, Math.min(2048, Math.round(opts?.maxEdge ?? PDF_PAGE_IMAGE_MAX_EDGE)));
  const quality = Math.max(0.3, Math.min(0.95, opts?.quality ?? PDF_PAGE_IMAGE_JPEG_QUALITY));
  const timeoutMs = Math.max(10, Math.round(opts?.timeoutMs ?? 15_000));
  const idleTtlMs = opts?.idleTtlMs ?? PDF_RENDER_POOL_IDLE_TTL_MS;
  const docKey = `${resolvedPdfPath}:${st.mtimeMs}:${st.size}`;

  const pool = getPoolForRuntime(runtime);
  if (pool.quitting) return null;

  const runJob = async (): Promise<string | null> => {
    if (pool.quitting) return null;
    if (pool.idleTimer) {
      clearTimeout(pool.idleTimer);
      pool.idleTimer = null;
    }
    let timeoutId: ReturnType<typeof setTimeout> | null = null;
    let timedOut = false;
    let crashed = false;

    const crashPromise = new Promise<never>((_resolve, reject) => {
      pool.activeCrashHandler = (reason: string) => {
        crashed = true;
        reject(new Error(`PDF render process gone (${reason})`));
      };
    });
    // Absorb late rejection if workPromise/timeoutPromise already settled.
    void crashPromise.catch(() => {});

    const workPromise = (async (): Promise<string | null> => {
      if (!runtime.app.isReady()) {
        await runtime.app.whenReady();
      }
      if (timedOut || crashed || pool.quitting) return null;

      let win = pool.win;
      if (!win || win.isDestroyed() || win.webContents.isCrashed?.() || !pool.loaded) {
        destroyPoolWindow(pool);
        if (pool.quitting) return null;
        win = new runtime.BrowserWindow({
          width: maxEdge,
          height: maxEdge,
          show: false,
          webPreferences: {
            offscreen: true,
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            backgroundThrottling: false,
          },
        });
        const createdWin = win;
        createdWin.webContents.on?.('render-process-gone', (_event, details) => {
          const reason =
            details &&
            typeof details === 'object' &&
            'reason' in details &&
            typeof (details as { reason?: unknown }).reason === 'string'
              ? (details as { reason: string }).reason
              : 'crashed';
          if (pool.win === createdWin) {
            destroyPoolWindow(pool);
          } else {
            try {
              if (!createdWin.isDestroyed()) createdWin.destroy();
            } catch {}
          }
          const handler = pool.activeCrashHandler;
          if (handler) {
            pool.activeCrashHandler = null;
            handler(reason);
          }
        });
        pool.win = win;
        pool.loaded = false;
        pool.loadedDocKeys.clear();
        activePdfRenderPools.add(pool);
        await loadPage(win, 'pdf-render');
        if (timedOut || crashed || pool.quitting || win.isDestroyed()) {
          destroyPoolWindow(pool);
          return null;
        }
        pool.loaded = true;
      }

      if (crashed || pool.quitting || win.isDestroyed()) {
        destroyPoolWindow(pool);
        return null;
      }

      const invokeRender = async (base64Payload: string): Promise<string> => {
        const args = JSON.stringify([base64Payload, pageNumber, maxEdge, quality, docKey]);
        const raw = await win!.webContents.executeJavaScript(`window.renderPdfPage(...${args})`, false);
        return typeof raw === 'string' ? raw.trim() : '';
      };

      let result = '';
      if (pool.loadedDocKeys.has(docKey)) {
        result = await invokeRender('');
        if (result === PDF_DOC_CACHE_MISS) {
          pool.loadedDocKeys.delete(docKey);
          result = '';
        }
      }

      if (!result && !pool.loadedDocKeys.has(docKey)) {
        if (timedOut || crashed || pool.quitting || win.isDestroyed()) return null;
        const pdfBuf = await readFile(resolvedPdfPath);
        if (timedOut || crashed || pool.quitting || win.isDestroyed()) return null;
        result = await invokeRender(pdfBuf.toString('base64'));
      }

      if (result === PDF_DOC_CACHE_MISS) return null;
      if (result.length > 32) {
        touchPoolDocKey(pool, docKey);
        return result;
      }
      return null;
    })();
    // Absorb late rejection if timeoutPromise or crashPromise wins and finally destroys the window.
    void workPromise.catch(() => {});

    const timeoutPromise = new Promise<null>((resolve) => {
      timeoutId = setTimeout(() => {
        timedOut = true;
        resolve(null);
      }, timeoutMs);
    });

    try {
      const b64 = await Promise.race([workPromise, timeoutPromise, crashPromise]);
      if (timedOut || crashed || pool.quitting || !pool.win || pool.win.isDestroyed()) {
        destroyPoolWindow(pool);
        return null;
      }
      schedulePoolIdleDestroy(pool, idleTtlMs);
      return b64;
    } catch (err) {
      console.warn(
        `[pdf-image] cross-platform rendering page ${pageNumber} failed:`,
        err instanceof Error ? err.message : String(err),
      );
      destroyPoolWindow(pool);
      return null;
    } finally {
      pool.activeCrashHandler = null;
      if (timeoutId) clearTimeout(timeoutId);
    }
  };

  const queued = pool.queue.then(runJob, runJob);
  pool.queue = queued.catch(() => null);
  return queued;
}

const JXA_SCRIPT = `
ObjC.import("Quartz");
ObjC.import("AppKit");
function run(argv) {
  var pdfPath = argv[0];
  var pageIndex = parseInt(argv[1], 10) - 1;
  var maxEdge = parseInt(argv[2], 10) || ${PDF_PAGE_IMAGE_MAX_EDGE};
  var quality = parseFloat(argv[3]);
  if (!isFinite(quality) || quality <= 0 || quality > 1) quality = ${PDF_PAGE_IMAGE_JPEG_QUALITY};
  var doc = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(pdfPath));
  if (!doc || doc.isNil() || pageIndex < 0 || pageIndex >= doc.pageCount) return "";
  var page = doc.pageAtIndex(pageIndex);
  if (!page || page.isNil()) return "";
  var img = page.thumbnailOfSizeForBox($.NSMakeSize(maxEdge, maxEdge), $.kPDFDisplayBoxMediaBox);
  if (!img || img.isNil()) return "";
  var tiff = img.TIFFRepresentation;
  if (!tiff || tiff.isNil()) return "";
  var rep = $.NSBitmapImageRep.imageRepWithData(tiff);
  if (!rep || rep.isNil()) return "";
  var jpg = rep.representationUsingTypeProperties($.NSBitmapImageFileTypeJPEG, $({ NSImageCompressionFactor: quality }));
  if (!jpg || jpg.isNil()) return "";
  var encoded = jpg.base64EncodedStringWithOptions(0);
  return encoded && !encoded.isNil() ? encoded.js : "";
}
`;

export async function renderPdfPageJpeg(
  pdfPath: string,
  pageNumber: number,
  opts?: RenderPdfPageJpegOptions,
): Promise<string | null> {
  if (pageNumber < 1) return null;
  const resolvedPdfPath = path.resolve(pdfPath);
  const mtime = await stat(resolvedPdfPath).then(
    (s) => s.mtimeMs,
    () => 0,
  );
  if (!mtime) return null;
  const maxEdge = Math.max(320, Math.min(2048, Math.round(opts?.maxEdge ?? PDF_PAGE_IMAGE_MAX_EDGE)));
  const quality = Math.max(0.3, Math.min(0.95, opts?.quality ?? PDF_PAGE_IMAGE_JPEG_QUALITY));
  const key = `${resolvedPdfPath}:${mtime}:${pageNumber}:${maxEdge}:${quality}`;
  const hit = cache.get(key);
  if (hit) return hit;

  let task: Promise<string | null>;
  if (process.platform === 'darwin') {
    const argv = ['-l', 'JavaScript', '-e', JXA_SCRIPT, '--', resolvedPdfPath, String(pageNumber)];
    if (opts?.maxEdge !== undefined || opts?.quality !== undefined) {
      argv.push(String(maxEdge), String(quality));
    }

    task = new Promise<string | null>((resolve) => {
      execFile(
        'osascript',
        argv,
        { timeout: 15_000, maxBuffer: 12 * 1024 * 1024 },
        (err, stdout) => {
          if (err) {
            console.warn(`[pdf-image] rendering page ${pageNumber} failed:`, err.message);
            cache.delete(key);
            resolve(null);
            return;
          }
          const b64 = stdout.trim();
          if (b64.length > 32) {
            resolve(b64);
          } else {
            cache.delete(key);
            resolve(null);
          }
        },
      );
    });
  } else {
    task = renderPdfPageJpegCrossPlatform(resolvedPdfPath, pageNumber, {
      maxEdge,
      quality,
      electronRuntime: opts?.electronRuntime,
    }).then((b64) => {
      if (!b64) cache.delete(key);
      return b64;
    });
  }

  if (cache.size >= MAX_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest) cache.delete(oldest);
  }
  cache.set(key, task);
  return task;
}
