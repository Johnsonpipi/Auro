import { execFile } from 'child_process';
import { existsSync } from 'fs';
import { readFile, stat } from 'fs/promises';
import * as path from 'path';

// Renders a single 1-based page of a local PDF into a base64 JPEG for OpenAI-compatible vision models
// (which take per-message image_url rather than Gemini's whole-PDF Files API).
// On macOS, uses Quartz PDFKit via JXA.
// On non-darwin (Windows/Linux), falls back to an offscreen hidden Electron BrowserWindow running pdfjs-dist canvas,
// and degrades gracefully to `null` when Electron is unavailable (e.g. headless Node unit tests).

const MAX_CACHE = 64;
const MAX_CROSS_PLATFORM_PDF_BYTES = 80 * 1024 * 1024;
export const PDF_PAGE_IMAGE_MAX_EDGE = 960;
export const PDF_PAGE_IMAGE_JPEG_QUALITY = 0.72;
const cache = new Map<string, Promise<string | null>>();

export interface PdfImageBrowserWindowLike {
  loadURL: (url: string) => Promise<void>;
  webContents: {
    executeJavaScript: (code: string, userGesture?: boolean) => Promise<unknown>;
  };
  isDestroyed?: () => boolean;
  destroy: () => void;
}

export interface PdfImageElectronRuntime {
  app: {
    isReady: () => boolean;
    whenReady: () => Promise<void>;
  };
  BrowserWindow: new (options: Record<string, unknown>) => PdfImageBrowserWindowLike;
}

export interface RenderPdfPageJpegOptions {
  maxEdge?: number;
  quality?: number;
  /** Optional render timeout in milliseconds (defaults to 15000). */
  timeoutMs?: number;
  /** Test-only override to exercise the Electron offscreen renderer or headless fallback on any OS. */
  electronRuntime?: PdfImageElectronRuntime | null;
}

let cachedPdfJsBrowserSources: Promise<{ pdfSrc: string; workerSrc: string }> | null = null;

async function loadPdfJsBrowserSources(): Promise<{ pdfSrc: string; workerSrc: string }> {
  if (!cachedPdfJsBrowserSources) {
    cachedPdfJsBrowserSources = (async () => {
      const pkgDir = path.dirname(require.resolve('pdfjs-dist/package.json'));
      const pdfMin = path.join(pkgDir, 'build', 'pdf.min.mjs');
      const pdfFull = path.join(pkgDir, 'build', 'pdf.mjs');
      const workerMin = path.join(pkgDir, 'build', 'pdf.worker.min.mjs');
      const workerFull = path.join(pkgDir, 'build', 'pdf.worker.mjs');
      const [pdfSrc, workerSrc] = await Promise.all([
        readFile(existsSync(pdfMin) ? pdfMin : pdfFull, 'utf8'),
        readFile(existsSync(workerMin) ? workerMin : workerFull, 'utf8'),
      ]);
      return { pdfSrc, workerSrc };
    })().catch((err) => {
      cachedPdfJsBrowserSources = null;
      throw err;
    });
  }
  return cachedPdfJsBrowserSources;
}

function resolveElectronRuntime(override?: PdfImageElectronRuntime | null): PdfImageElectronRuntime | null {
  if (override !== undefined) return override;
  try {
    if (!process.versions?.electron) return null;
    const mod = require('electron') as Partial<PdfImageElectronRuntime>;
    if (
      !mod ||
      typeof mod.BrowserWindow !== 'function' ||
      !mod.app ||
      typeof mod.app.isReady !== 'function' ||
      typeof mod.app.whenReady !== 'function'
    ) {
      return null;
    }
    return mod as PdfImageElectronRuntime;
  } catch {
    return null;
  }
}

function buildRendererScript(
  pdfJsSrc: string,
  workerSrc: string,
  pdfBase64: string,
  pageNumber: number,
  maxEdge: number,
  quality: number,
): string {
  return `(async () => {
    const pdfJsCode = ${JSON.stringify(pdfJsSrc)};
    const workerCode = ${JSON.stringify(workerSrc)};
    const pdfB64 = ${JSON.stringify(pdfBase64)};
    const pageNum = ${JSON.stringify(pageNumber)};
    const maxEdge = ${JSON.stringify(maxEdge)};
    const quality = ${JSON.stringify(quality)};
    const workerUrl = URL.createObjectURL(new Blob([workerCode], { type: 'text/javascript' }));
    const pdfUrl = URL.createObjectURL(new Blob([pdfJsCode], { type: 'text/javascript' }));
    let doc = null;
    try {
      const workerMod = await import(workerUrl);
      globalThis.pdfjsWorker = workerMod;
      const pdfjs = await import(pdfUrl);
      const bin = atob(pdfB64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const loadingTask = pdfjs.getDocument({
        data: bytes,
        useWorkerFetch: false,
        isEvalSupported: false,
        verbosity: 0,
      });
      doc = await loadingTask.promise;
      if (pageNum < 1 || pageNum > doc.numPages) return '';
      const page = await doc.getPage(pageNum);
      const baseVp = page.getViewport({ scale: 1 });
      const longest = Math.max(baseVp.width, baseVp.height) || 1;
      const scale = maxEdge / longest;
      const vp = page.getViewport({ scale });
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(vp.width));
      canvas.height = Math.max(1, Math.round(vp.height));
      const ctx = canvas.getContext('2d');
      if (!ctx) return '';
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport: vp }).promise;
      const dataUrl = canvas.toDataURL('image/jpeg', quality);
      const prefix = 'data:image/jpeg;base64,';
      return dataUrl.startsWith(prefix) ? dataUrl.slice(prefix.length) : '';
    } finally {
      try { if (doc) await doc.destroy(); } catch {}
      try { URL.revokeObjectURL(workerUrl); } catch {}
      try { URL.revokeObjectURL(pdfUrl); } catch {}
    }
  })()`;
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

  let win: PdfImageBrowserWindowLike | null = null;
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  try {
    if (!runtime.app.isReady()) {
      await runtime.app.whenReady();
    }
    const [{ pdfSrc, workerSrc }, pdfBuf] = await Promise.all([
      loadPdfJsBrowserSources(),
      readFile(resolvedPdfPath),
    ]);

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

    const renderPromise = (async () => {
      await win!.loadURL('about:blank');
      if (win!.isDestroyed?.()) return null;
      const script = buildRendererScript(
        pdfSrc,
        workerSrc,
        pdfBuf.toString('base64'),
        pageNumber,
        maxEdge,
        quality,
      );
      const raw = await win!.webContents.executeJavaScript(script, false);
      const b64 = typeof raw === 'string' ? raw.trim() : '';
      return b64.length > 32 ? b64 : null;
    })();
    // Absorb late rejection if timeoutPromise wins and finally destroys the window.
    void renderPromise.catch(() => {});

    const timeoutMs = Math.max(10, Math.round(opts?.timeoutMs ?? 15_000));
    const timeoutPromise = new Promise<null>((resolve) => {
      timeoutId = setTimeout(() => resolve(null), timeoutMs);
    });

    return await Promise.race([renderPromise, timeoutPromise]);
  } catch (err) {
    console.warn(
      `[pdf-image] cross-platform rendering page ${pageNumber} failed:`,
      err instanceof Error ? err.message : String(err),
    );
    return null;
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
    if (win) {
      try {
        if (!win.isDestroyed?.()) win.destroy();
      } catch {}
    }
  }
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
