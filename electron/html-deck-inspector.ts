import { tr } from './i18n';
import * as crypto from 'crypto';
import { app, BrowserWindow, session } from 'electron';
import { readFile, rename, rm, stat, writeFile } from 'fs/promises';
import * as path from 'path';
import { checkSampleResidue, runtimeDir, translateCheckWhy } from './ppt-styles';
import {
  type DeckExportData,
  type DeckExportPatch,
  type PptxPatchItem,
  matteAsync,
  PATCH_SCALE,
  type PatchShot,
  type PptxExportResult,
  pptxLeaves,
  TEXT_MODEL,
  writeDeckPptxFile,
  type WritePptxOptions,
} from './studio-pptx-export';
import { studioDeckHtmlPath } from './studio-store';
import {
  DESIGN_PREVIEW_PARTITION,
  isAllowedStudioReferrer,
  openDesignPreview,
  resolveStudioUrlToFilePath,
  serveStudioMediaFile,
  STUDIO_SCHEME,
  studioResponseHeaders,
} from './studio-protocol';
import { DeckCheckIssue, DeckCheckReport, StudioDesignSource } from './types';

export interface MeasuredSlotSize {
  w: number;
  h: number;
  fit: string;
}

export interface DeckInspectionResult {
  report: DeckCheckReport;
  slotSizes: Record<string, MeasuredSlotSize>;
}

interface RawDeckChecksOutput {
  total: number;
  problems: DeckCheckIssue[];
  warnings: DeckCheckIssue[];
  texts: { slide: number; label: string; texts: string[] }[];
}

let cachedChecksScript: string | null = null;
let cachedDeckExportScript: string | null = null;

async function getDeckChecksScript(): Promise<string> {
  if (cachedChecksScript) return cachedChecksScript;
  cachedChecksScript = await readFile(path.join(runtimeDir(), 'deck_checks.js'), 'utf8');
  return cachedChecksScript;
}

async function getDeckExportScript(): Promise<string> {
  if (cachedDeckExportScript) return cachedDeckExportScript;
  cachedDeckExportScript = await readFile(path.join(runtimeDir(), 'deck_export.js'), 'utf8');
  return cachedDeckExportScript;
}

const DEFAULT_DECK_WINDOW_TIMEOUT_MS = 120_000;
const MAX_DECK_EXPORT_TIMEOUT_MS = 600_000;
const DEFAULT_DESIGN_PREVIEW_TIMEOUT_MS = 30_000;
const LOAD_URL_TIMEOUT_MS = 6_000;
const INSPECTOR_POOL_IDLE_TTL_MS = 30_000;
const INSPECTOR_RESET_TIMEOUT_MS = 2_000;
const GOOGLE_FONTS_OFFLINE_TTL_MS = 10 * 60_000;
const INSPECTOR_PARTITION = 'studio-inspector';
const INSPECTOR_MEDIA_EXTS = new Set(['.mp4', '.webm', '.mov', '.m4v', '.ogv']);
const ALLOWED_INSPECTOR_STUDIO_HOSTS = new Set(['project', 'styles', 'runtime']);
export const TRANSCODE_MAX_WIDTH = 3840;
export const TRANSCODE_MAX_HEIGHT = 2160;
export const TRANSCODE_SVG_SCALE = 3;

let googleFontsOfflineUntilMs = 0;
let inspectorSessionInitialized = false;
const inspectorStudioByWebContentsId = new Map<number, string>();
let pooledInspectorWindow: BrowserWindow | null = null;
let pooledInspectorIdleTimer: ReturnType<typeof setTimeout> | null = null;
let inspectorQuitHookRegistered = false;
let inspectorAppQuitting = false;
const crashedInspectorWindows = new WeakSet<BrowserWindow>();
const activeInspectorCrashHandlers = new WeakMap<BrowserWindow, (reason: string) => void>();

export function isSvgTranscodeRequest(req: {
  url?: string;
  filePath?: string;
  ext?: string;
}): boolean {
  const ext = (req.ext || '').trim().toLowerCase().replace(/^\./, '');
  if (ext === 'svg' || ext === 'svg+xml') return true;
  if (req.url) {
    if (/^data:image\/svg(?:\+xml)?[;,]/i.test(req.url)) return true;
    const cleanUrl = req.url.split(/[?#]/)[0];
    if (/\.svg$/i.test(cleanUrl)) return true;
  }
  if (req.filePath && /\.svg$/i.test(req.filePath)) return true;
  return false;
}

export function buildTranscodeImageScript(req: {
  url: string;
  filePath?: string;
  ext?: string;
  widthPx?: number;
  heightPx?: number;
}): string {
  const isSvg = isSvgTranscodeRequest(req);
  const reqW =
    typeof req.widthPx === 'number' && Number.isFinite(req.widthPx) && req.widthPx > 0 ? req.widthPx : 0;
  const reqH =
    typeof req.heightPx === 'number' && Number.isFinite(req.heightPx) && req.heightPx > 0 ? req.heightPx : 0;
  return `(async () => {
            try {
              const img = new Image();
              img.decoding = 'async';
              const loaded = new Promise((resolve, reject) => {
                img.onload = () => resolve(true);
                img.onerror = () => reject(new Error('load failed'));
              });
              img.src = ${JSON.stringify(req.url)};
              await Promise.race([loaded, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 6000))]);
              const maxW = ${TRANSCODE_MAX_WIDTH};
              const maxH = ${TRANSCODE_MAX_HEIGHT};
              const reqW = ${reqW};
              const reqH = ${reqH};
              const rawNatW = img.naturalWidth > 0 ? img.naturalWidth : 0;
              const rawNatH = img.naturalHeight > 0 ? img.naturalHeight : 0;
              let cw, ch;
              if (${isSvg ? 'true' : 'false'}) {
                const baseW = rawNatW || reqW || 128;
                const baseH = rawNatH || reqH || baseW;
                const targetW = reqW > 0 ? Math.max(baseW, Math.round(reqW * ${TRANSCODE_SVG_SCALE})) : 0;
                const targetH = reqH > 0 ? Math.max(baseH, Math.round(reqH * ${TRANSCODE_SVG_SCALE})) : 0;
                const desiredScale = (targetW > 0 || targetH > 0)
                  ? Math.max(1, targetW > 0 ? targetW / baseW : 1, targetH > 0 ? targetH / baseH : 1)
                  : Math.max(1, Math.round(128 * ${TRANSCODE_SVG_SCALE}) / baseW);
                const maxScale = Math.min(maxW / baseW, maxH / baseH);
                const scale = Math.min(desiredScale, maxScale);
                cw = Math.max(1, Math.min(maxW, Math.round(baseW * scale)));
                ch = Math.max(1, Math.min(maxH, Math.round(baseH * scale)));
              } else {
                const wHint = Math.max(1, Math.min(maxW, Math.round((reqW || 960) * 2)));
                const hHint = Math.max(1, Math.min(maxH, Math.round((reqH || 540) * 2)));
                const natW = rawNatW || wHint;
                const natH = rawNatH || hHint;
                const scale = Math.min(1, maxW / Math.max(1, natW), maxH / Math.max(1, natH));
                cw = Math.max(1, Math.round(natW * scale));
                ch = Math.max(1, Math.round(natH * scale));
              }
              const canvas = document.createElement('canvas');
              canvas.width = cw;
              canvas.height = ch;
              const ctx = canvas.getContext('2d');
              if (!ctx) return '';
              ctx.clearRect(0, 0, cw, ch);
              ctx.drawImage(img, 0, 0, cw, ch);
              return canvas.toDataURL('image/png');
            } catch {
              return '';
            }
          })()`;
}

export function isAllowedInspectorRequestUrl(
  rawUrl: string,
  googleFontsOffline = false,
  allowedStudioId?: string,
): boolean {
  try {
    const u = new URL(rawUrl);
    if (u.protocol === `${STUDIO_SCHEME}:`) {
      const host = u.hostname.toLowerCase();
      if (!ALLOWED_INSPECTOR_STUDIO_HOSTS.has(host)) {
        return false;
      }
      if (host === 'project') {
        const segs = u.pathname.split('/').filter(Boolean).map((seg) => {
          try {
            return decodeURIComponent(seg.replace(/%(?![\da-f]{2})/gi, '%25'));
          } catch {
            return seg;
          }
        });
        if (!segs[0]) return false;
        if (!allowedStudioId || segs[0] !== allowedStudioId) return false;
        if (segs[1]?.toLowerCase() === 'synced') return false;
      }
      return true;
    }
    if (
      u.protocol === 'data:' ||
      u.protocol === 'blob:' ||
      u.protocol === 'about:' ||
      u.protocol === 'devtools:'
    ) {
      return true;
    }
    if (
      !googleFontsOffline &&
      u.protocol === 'https:' &&
      (u.hostname === 'fonts.googleapis.com' || u.hostname === 'fonts.gstatic.com')
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function computeExportTimeoutMs(slideCount?: number, explicitTimeoutMs?: number): number {
  if (typeof explicitTimeoutMs === 'number' && Number.isFinite(explicitTimeoutMs) && explicitTimeoutMs > 0) {
    return explicitTimeoutMs;
  }
  const count = typeof slideCount === 'number' && Number.isFinite(slideCount) && slideCount > 0 ? slideCount : 0;
  return Math.max(DEFAULT_DECK_WINDOW_TIMEOUT_MS, Math.min(MAX_DECK_EXPORT_TIMEOUT_MS, 60_000 + count * 8_000));
}

function ensureInspectorSession(): void {
  if (inspectorSessionInitialized) return;
  inspectorSessionInitialized = true;
  const sess = session.fromPartition(INSPECTOR_PARTITION);
  sess.setPermissionRequestHandler((_contents, _permission, respond) => respond(false));
  sess.setPermissionCheckHandler(() => false);
  sess.on('will-download', (event) => event.preventDefault());
  sess.protocol.handle(STUDIO_SCHEME, async (request) => {
    try {
      const targetUrl = new URL(request.url);
      if (!ALLOWED_INSPECTOR_STUDIO_HOSTS.has(targetUrl.hostname.toLowerCase())) {
        return new Response('Forbidden', { status: 403 });
      }
      const rawReferrer =
        (typeof request.referrer === 'string' && request.referrer.trim()) ||
        (request.headers.get('referer') || request.headers.get('referrer') || '').trim();
      if (!isAllowedStudioReferrer(targetUrl, rawReferrer)) {
        return new Response('Forbidden', { status: 403 });
      }
      const filePath = resolveStudioUrlToFilePath(request.url);
      if (!filePath) {
        return new Response('Not Found', { status: 404 });
      }
      const st = await stat(filePath).catch(() => null);
      if (!st?.isFile()) {
        return new Response('Not Found', { status: 404 });
      }
      const ext = path.extname(filePath).toLowerCase();
      if (INSPECTOR_MEDIA_EXTS.has(ext)) {
        return await serveStudioMediaFile(filePath, request);
      }
      const bytes = await readFile(filePath);
      return new Response(new Uint8Array(bytes), {
        status: 200,
        headers: studioResponseHeaders(ext),
      });
    } catch (err) {
      console.error('[html-deck-inspector] protocol error:', request.url, err);
      return new Response('Internal Error', { status: 500 });
    }
  });
  // Default-deny network allowlist on the isolated inspector partition (matching DESIGN_PREVIEW_PARTITION):
  // permit studio:// (scoped to the active inspected project), data:, blob:, about:, and (when online) Google Fonts only.
  sess.webRequest.onBeforeRequest((details, callback) => {
    const allowedStudioId =
      typeof details.webContentsId === 'number'
        ? inspectorStudioByWebContentsId.get(details.webContentsId)
        : undefined;
    const allowed = isAllowedInspectorRequestUrl(
      details.url,
      Date.now() < googleFontsOfflineUntilMs,
      allowedStudioId,
    );
    callback({ cancel: !allowed });
  });
}

export interface HiddenWindowOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Optional override for the pool `about:blank` reset timeout in milliseconds (defaults to 2000). */
  resetTimeoutMs?: number;
}

export interface InspectDeckOptions extends HiddenWindowOptions {
  /** Optional 1-based visible slide numbers to inspect in deck_checks.js (skips untouched slides). */
  onlyVisibleSlides?: number[];
  /** Skip sample-text residue checks (used for template authoring projects whose copy is intentionally sample text). */
  skipResidue?: boolean;
}

function attachHiddenWindowGuards(win: BrowserWindow): void {
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  win.webContents.on('will-attach-webview', (event) => event.preventDefault());
}

function destroyHiddenWindow(win: BrowserWindow): void {
  try {
    if (!win.isDestroyed() && win.webContents.debugger.isAttached()) {
      win.webContents.debugger.detach();
    }
  } catch {}
  try {
    if (!win.isDestroyed()) {
      win.destroy();
    }
  } catch {}
}

async function loadUrlWithTimeout(win: BrowserWindow, url: string, timeoutMs = LOAD_URL_TIMEOUT_MS): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const loadPromise = win.loadURL(url);
  // Prevent unhandledRejection if the timeout wins the race and win.destroy() rejects loadURL().
  void loadPromise.catch(() => {});
  try {
    await Promise.race([
      loadPromise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function resetWindowToBlank(
  win: BrowserWindow,
  timeoutMs = INSPECTOR_RESET_TIMEOUT_MS,
): Promise<void> {
  if (win.isDestroyed()) {
    throw new Error('Inspector window already destroyed');
  }
  if (crashedInspectorWindows.has(win) || (typeof win.webContents.isCrashed === 'function' && win.webContents.isCrashed())) {
    throw new Error('Inspector renderer process crashed');
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onGone: ((_event: unknown, details?: { reason?: string }) => void) | undefined;
  const loadPromise = win.loadURL('about:blank');
  // Prevent unhandledRejection if timeout or crash wins the race and caller destroys the window.
  void loadPromise.catch(() => {});
  try {
    await Promise.race([
      loadPromise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Inspector window reset to about:blank timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        onGone = (_event: unknown, details?: { reason?: string }) => {
          reject(new Error(`Inspector renderer process gone during reset (${details?.reason || 'crashed'})`));
        };
        if (typeof win.webContents.on === 'function') {
          win.webContents.on('render-process-gone', onGone);
        }
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onGone && typeof win.webContents.removeListener === 'function') {
      win.webContents.removeListener('render-process-gone', onGone);
    }
  }
  if (win.isDestroyed()) {
    throw new Error('Inspector window destroyed during about:blank reset');
  }
  if (crashedInspectorWindows.has(win) || (typeof win.webContents.isCrashed === 'function' && win.webContents.isCrashed())) {
    throw new Error('Inspector renderer process crashed during about:blank reset');
  }
  const currentUrl = typeof win.webContents.getURL === 'function' ? win.webContents.getURL() : '';
  if (currentUrl !== 'about:blank') {
    throw new Error(`Inspector window did not reset to about:blank (url=${currentUrl || '<empty>'})`);
  }
}

async function runWithWindowDeadline<T>(
  win: BrowserWindow,
  timeoutMs: number,
  timeoutLabel: string,
  signal: AbortSignal | undefined,
  work: (effectiveSignal: AbortSignal) => Promise<T>,
  onTeardown?: () => void,
): Promise<T> {
  if (signal?.aborted) {
    onTeardown?.();
    destroyHiddenWindow(win);
    throw new Error(tr('操作已取消'));
  }

  const deadlineCtrl = new AbortController();
  let overallTimer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  let onRenderGone: ((_event: unknown, details?: { reason?: string }) => void) | undefined;

  const deadlinePromise = new Promise<never>((_resolve, reject) => {
    overallTimer = setTimeout(() => {
      if (!deadlineCtrl.signal.aborted) deadlineCtrl.abort(new Error(timeoutLabel));
      onTeardown?.();
      destroyHiddenWindow(win);
      reject(new Error(timeoutLabel));
    }, timeoutMs);

    onRenderGone = (_event: unknown, details?: { reason?: string }) => {
      if (overallTimer !== undefined) clearTimeout(overallTimer);
      const err = new Error(`Offscreen renderer process gone (${details?.reason || 'crashed'})`);
      if (!deadlineCtrl.signal.aborted) deadlineCtrl.abort(err);
      onTeardown?.();
      destroyHiddenWindow(win);
      reject(err);
    };
    if (typeof win.webContents.on === 'function') {
      win.webContents.on('render-process-gone', onRenderGone);
    }

    if (signal) {
      onAbort = () => {
        if (overallTimer !== undefined) clearTimeout(overallTimer);
        if (!deadlineCtrl.signal.aborted) deadlineCtrl.abort(new Error(tr('操作已取消')));
        onTeardown?.();
        destroyHiddenWindow(win);
        reject(new Error(tr('操作已取消')));
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });

  const effectiveSignal = signal ? AbortSignal.any([signal, deadlineCtrl.signal]) : deadlineCtrl.signal;
  const workPromise = work(effectiveSignal);
  // Prevent unhandledRejection when deadlinePromise wins and destroying the window rejects work().
  void workPromise.catch(() => {});

  try {
    return await Promise.race([workPromise, deadlinePromise]);
  } finally {
    if (overallTimer !== undefined) clearTimeout(overallTimer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    if (onRenderGone && typeof win.webContents.removeListener === 'function') {
      win.webContents.removeListener('render-process-gone', onRenderGone);
    }
    onTeardown?.();
    destroyHiddenWindow(win);
  }
}

function clearPooledInspectorTimer(): void {
  if (pooledInspectorIdleTimer) {
    clearTimeout(pooledInspectorIdleTimer);
    pooledInspectorIdleTimer = null;
  }
}

export function disposePooledInspectorWindow(): void {
  clearPooledInspectorTimer();
  const win = pooledInspectorWindow;
  pooledInspectorWindow = null;
  if (win) {
    destroyHiddenWindow(win);
  }
}

function registerInspectorQuitHook(): void {
  if (inspectorQuitHookRegistered) return;
  inspectorQuitHookRegistered = true;
  if (app && typeof app.once === 'function') {
    const onQuit = () => {
      inspectorAppQuitting = true;
      disposePooledInspectorWindow();
    };
    app.once('before-quit', onQuit);
    app.once('will-quit', onQuit);
  }
}

function acquireInspectorWindow(): BrowserWindow {
  registerInspectorQuitHook();
  if (
    pooledInspectorWindow &&
    !pooledInspectorWindow.isDestroyed() &&
    !crashedInspectorWindows.has(pooledInspectorWindow) &&
    !(typeof pooledInspectorWindow.webContents.isCrashed === 'function' && pooledInspectorWindow.webContents.isCrashed())
  ) {
    const win = pooledInspectorWindow;
    pooledInspectorWindow = null;
    clearPooledInspectorTimer();
    return win;
  }
  if (pooledInspectorWindow) {
    const stale = pooledInspectorWindow;
    pooledInspectorWindow = null;
    clearPooledInspectorTimer();
    destroyHiddenWindow(stale);
  } else {
    pooledInspectorWindow = null;
    clearPooledInspectorTimer();
  }
  const win = new BrowserWindow({
    width: 1920,
    height: 1080,
    show: false,
    enableLargerThanScreen: true,
    webPreferences: {
      partition: INSPECTOR_PARTITION,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });
  attachHiddenWindowGuards(win);
  const wcId = win.webContents.id;
  if (typeof win.webContents.on === 'function') {
    win.webContents.on('render-process-gone', (_event, details) => {
      const reason = details?.reason || 'crashed';
      crashedInspectorWindows.add(win);
      if (pooledInspectorWindow === win) {
        pooledInspectorWindow = null;
        clearPooledInspectorTimer();
      }
      destroyHiddenWindow(win);
      const handler = activeInspectorCrashHandlers.get(win);
      if (handler) {
        activeInspectorCrashHandlers.delete(win);
        handler(reason);
      }
    });
  }
  win.once('closed', () => {
    inspectorStudioByWebContentsId.delete(wcId);
    if (pooledInspectorWindow === win) {
      pooledInspectorWindow = null;
      clearPooledInspectorTimer();
    }
  });
  return win;
}

async function releaseInspectorWindowToPool(
  win: BrowserWindow,
  resetTimeoutMs = INSPECTOR_RESET_TIMEOUT_MS,
): Promise<void> {
  if (
    inspectorAppQuitting ||
    win.isDestroyed() ||
    crashedInspectorWindows.has(win) ||
    pooledInspectorWindow
  ) {
    destroyHiddenWindow(win);
    return;
  }
  try {
    if (win.webContents.debugger.isAttached()) {
      win.webContents.debugger.detach();
    }
    await resetWindowToBlank(win, resetTimeoutMs);
  } catch {
    destroyHiddenWindow(win);
    return;
  }
  if (
    inspectorAppQuitting ||
    win.isDestroyed() ||
    crashedInspectorWindows.has(win) ||
    pooledInspectorWindow
  ) {
    destroyHiddenWindow(win);
    return;
  }
  pooledInspectorWindow = win;
  clearPooledInspectorTimer();
  pooledInspectorIdleTimer = setTimeout(() => {
    pooledInspectorIdleTimer = null;
    if (pooledInspectorWindow === win) {
      pooledInspectorWindow = null;
      destroyHiddenWindow(win);
    }
  }, INSPECTOR_POOL_IDLE_TTL_MS);
  pooledInspectorIdleTimer.unref?.();
}

export async function withInspectorWindow<T>(
  studioId: string,
  fn: (win: BrowserWindow, effectiveSignal: AbortSignal) => Promise<T>,
  opts?: HiddenWindowOptions,
): Promise<T> {
  if (opts?.signal?.aborted) {
    throw new Error(tr('操作已取消'));
  }
  ensureInspectorSession();
  const win = acquireInspectorWindow();
  const wcId = win.webContents.id;
  inspectorStudioByWebContentsId.set(wcId, studioId);

  const timeoutMs = opts?.timeoutMs ?? DEFAULT_DECK_WINDOW_TIMEOUT_MS;
  const timeoutLabel = tr('离屏页面渲染超时，已终止任务');
  const signal = opts?.signal;

  const deadlineCtrl = new AbortController();
  let overallTimer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  let terminatedByDeadline = false;

  const deadlinePromise = new Promise<never>((_resolve, reject) => {
    overallTimer = setTimeout(() => {
      terminatedByDeadline = true;
      if (!deadlineCtrl.signal.aborted) deadlineCtrl.abort(new Error(timeoutLabel));
      destroyHiddenWindow(win);
      reject(new Error(timeoutLabel));
    }, timeoutMs);

    activeInspectorCrashHandlers.set(win, (reason) => {
      terminatedByDeadline = true;
      if (overallTimer !== undefined) clearTimeout(overallTimer);
      const err = new Error(`Offscreen renderer process gone (${reason})`);
      if (!deadlineCtrl.signal.aborted) deadlineCtrl.abort(err);
      destroyHiddenWindow(win);
      reject(err);
    });

    if (signal) {
      onAbort = () => {
        terminatedByDeadline = true;
        if (overallTimer !== undefined) clearTimeout(overallTimer);
        if (!deadlineCtrl.signal.aborted) deadlineCtrl.abort(new Error(tr('操作已取消')));
        destroyHiddenWindow(win);
        reject(new Error(tr('操作已取消')));
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });

  const effectiveSignal = signal ? AbortSignal.any([signal, deadlineCtrl.signal]) : deadlineCtrl.signal;
  const workPromise = fn(win, effectiveSignal);
  void workPromise.catch(() => {});

  let succeeded = false;
  try {
    const result = await Promise.race([workPromise, deadlinePromise]);
    succeeded = true;
    return result;
  } finally {
    try {
      if (overallTimer !== undefined) clearTimeout(overallTimer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      activeInspectorCrashHandlers.delete(win);
      if (
        succeeded &&
        !terminatedByDeadline &&
        !effectiveSignal.aborted &&
        !crashedInspectorWindows.has(win)
      ) {
        await releaseInspectorWindowToPool(win, opts?.resetTimeoutMs);
      } else {
        destroyHiddenWindow(win);
      }
    } finally {
      inspectorStudioByWebContentsId.delete(wcId);
    }
  }
}

async function withHiddenDeckWindow<T>(
  studioId: string,
  fn: (win: BrowserWindow, effectiveSignal: AbortSignal) => Promise<T>,
  opts?: HiddenWindowOptions,
): Promise<T> {
  return withInspectorWindow(studioId, async (win, effectiveSignal) => {
      const fontsKnownOffline = Date.now() < googleFontsOfflineUntilMs;
      const fontsWaitCapMs = fontsKnownOffline ? 150 : 2500;
      const url = `studio://project/${encodeURIComponent(studioId)}/deck/index.html?mode=preview&inspect=${Date.now()}`;
      await loadUrlWithTimeout(win, url, LOAD_URL_TIMEOUT_MS);
      if (effectiveSignal.aborted) throw new Error(tr('操作已取消'));

      // Wait for <deck-stage>, fonts (capped so offline environments never stall), and images (capped at 5s).
      const fontsTimedOut = (await win.webContents.executeJavaScript(
        `(async () => {
          const t0 = Date.now();
          while (!(customElements.get('deck-stage') && document.querySelector('deck-stage > section')) && Date.now() - t0 < 5000) {
            await new Promise(r => setTimeout(r, 80));
          }
          let fontTimedOut = false;
          if (document.fonts) {
            const ft0 = Date.now();
            await Promise.race([
              document.fonts.ready,
              new Promise(r => setTimeout(() => { fontTimedOut = true; r(); }, ${fontsWaitCapMs})),
            ]);
            if (Date.now() - ft0 >= ${fontsWaitCapMs} - 40 && fontTimedOut) {
              fontTimedOut = true;
            }
          }
          await new Promise(r => setTimeout(r, 120));
          const allImgs = () => [
            ...document.images,
            ...[...document.querySelectorAll('*')].flatMap(el => el.shadowRoot ? [...el.shadowRoot.querySelectorAll('img')] : []),
          ];
          await Promise.race([
            Promise.all(allImgs().map(i => (i.complete && i.naturalWidth) || !i.getAttribute('src')
              ? 0
              : new Promise(r => { i.addEventListener('load', r, { once: true }); i.addEventListener('error', r, { once: true }); }))),
            new Promise(r => setTimeout(r, 5000)),
          ]);
          await new Promise(r => setTimeout(r, 160));
          return fontTimedOut;
        })()`,
        true,
      )) as boolean;
      if (fontsTimedOut && !fontsKnownOffline) {
        googleFontsOfflineUntilMs = Date.now() + GOOGLE_FONTS_OFFLINE_TTL_MS;
      }

      return await fn(win, effectiveSignal);
  }, opts);
}

export async function inspectStudioDeck(
  studioId: string,
  opts?: InspectDeckOptions,
): Promise<DeckInspectionResult> {
  const [checksSrc, deckHtml] = await Promise.all([
    getDeckChecksScript(),
    readFile(studioDeckHtmlPath(studioId), 'utf8'),
  ]);
  const checkOptsJson = JSON.stringify(
    opts?.onlyVisibleSlides && opts.onlyVisibleSlides.length > 0
      ? { onlyVisibleSlides: opts.onlyVisibleSlides }
      : {},
  );

  return withHiddenDeckWindow(
    studioId,
    async (win) => {
    const dbg = win.webContents.debugger;
    try {
      dbg.attach('1.3');
      await dbg.sendCommand('Emulation.setDeviceMetricsOverride', {
        width: 1920,
        height: 1080,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await dbg.sendCommand('Emulation.setEmulatedMedia', { media: 'print' });
    } catch (err) {
      console.warn('[html-deck-inspector] debugger emulation warning:', err);
    }

    await new Promise((r) => setTimeout(r, 200));

    const { raw, pageTitle, slotSizes } = (await win.webContents.executeJavaScript(
      `(() => {
        const raw = (${checksSrc})(${checkOptsJson});
        const slotSizes = Object.fromEntries(
          [...document.querySelectorAll('deck-stage > section image-slot')]
            .filter(e => e.id)
            .map(e => {
              const r = e.getBoundingClientRect();
              return [e.id, { w: Math.round(r.width), h: Math.round(r.height), fit: e.getAttribute('fit') || 'cover' }];
            })
        );
        return { raw, pageTitle: document.title || '', slotSizes };
      })()`,
      true,
    )) as {
      raw: RawDeckChecksOutput;
      pageTitle: string;
      slotSizes: Record<string, MeasuredSlotSize>;
    };

    const residue = opts?.skipResidue
      ? { fatal: [] as DeckCheckIssue[], minor: [] as DeckCheckIssue[] }
      : checkSampleResidue(raw.texts || [], pageTitle, deckHtml);
    const problems: DeckCheckIssue[] = (raw.problems || []).map((p) => ({
      ...p,
      why: translateCheckWhy(p.why),
    }));
    const warnings: DeckCheckIssue[] = [
      ...(raw.warnings || []).map((w) => ({
        ...w,
        why: translateCheckWhy(w.why),
      })),
      ...residue.minor,
    ];

    const report: DeckCheckReport = {
      checkedAt: new Date().toISOString(),
      total: raw.total || 0,
      ok: problems.length === 0 && residue.fatal.length === 0,
      problems,
      residue: residue.fatal,
      warnings,
    };

    return { report, slotSizes };
    },
    opts,
  );
}

export async function exportStudioDeckPdf(
  studioId: string,
  outPdfPath: string,
  opts?: HiddenWindowOptions & { slideCount?: number },
): Promise<void> {
  return withHiddenDeckWindow(
    studioId,
    async (win, effectiveSignal) => {
      if (effectiveSignal.aborted) throw new Error(tr('操作已取消'));
      const pdfBytes = await win.webContents.printToPDF({
        printBackground: true,
        preferCSSPageSize: true,
        displayHeaderFooter: false,
      });
      if (effectiveSignal.aborted) throw new Error(tr('操作已取消'));
      const tmp = `${outPdfPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      try {
        await writeFile(tmp, pdfBytes);
        if (effectiveSignal.aborted) throw new Error(tr('操作已取消'));
        await rename(tmp, outPdfPath);
      } catch (err) {
        await rm(tmp, { force: true }).catch(() => {});
        throw err;
      }
    },
    {
      signal: opts?.signal,
      timeoutMs: computeExportTimeoutMs(opts?.slideCount, opts?.timeoutMs),
    },
  );
}

// CSS pseudo-elements aren't DOM children. CDP exposes their real, possibly disjoint
// boxes in viewport coordinates. Fall back to the full allowed clip if unavailable.
async function measureGeneratedPatch(
  dbg: Electron.Debugger,
  rootId: number,
  patch: DeckExportPatch,
): Promise<DeckExportPatch> {
  if (!patch.generated || !rootId) return patch;
  const { parts, pad, scrollX, scrollY } = patch.generated;
  const { nodeId } = await dbg.sendCommand('DOM.querySelector', {
    nodeId: rootId, selector: `[data-pptx-generated="${patch.id}"]`,
  });
  if (!nodeId) return patch;
  const { node } = await dbg.sendCommand('DOM.describeNode', { nodeId, depth: 1 });
  const pseudos: { pseudoType: string; backendNodeId: number }[] = node.pseudoElements ?? [];
  const xs: number[] = [], ys: number[] = [];
  for (const part of parts) {
    const pseudo = pseudos.find(p => p.pseudoType === part);
    if (!pseudo) return patch;
    const { quads } = await dbg.sendCommand('DOM.getContentQuads', { backendNodeId: pseudo.backendNodeId });
    if (!quads?.length) return patch;
    for (const quad of quads) {
      for (let i = 0; i < quad.length; i += 2) {
        xs.push(quad[i] + scrollX);
        ys.push(quad[i + 1] + scrollY);
      }
    }
  }
  const x = Math.max(patch.x, Math.floor(Math.min(...xs) - pad));
  const y = Math.max(patch.y, Math.floor(Math.min(...ys) - pad));
  const w = Math.min(patch.x + patch.w, Math.ceil(Math.max(...xs) + pad)) - x;
  const h = Math.min(patch.y + patch.h, Math.ceil(Math.max(...ys) + pad)) - y;
  return w > 0 && h > 0 && (w < patch.w || h < patch.h) ? { ...patch, x, y, w, h } : patch;
}

// High-fidelity editable PPTX export (ported from solution-ppt):
// 1. Preloads exact web-font subsets used across all slides in <deck-stage>.
// 2. Emulates print media (1920x1080 authored coordinates) and runs deck_export.js.
// 3. Captures complex CSS/SVG patches on #000 and #fff via CDP Page.captureScreenshot at 2x and mattes alpha.
// 4. Writes pure OOXML PPTX with native editable text/shapes/vector SVG icons/cropped pictures + Speaker Notes.
export async function exportStudioDeckPptx(
  studioId: string,
  outPptxPath: string,
  opts: WritePptxOptions & HiddenWindowOptions & { fallbackFont?: string } = {},
): Promise<PptxExportResult> {
  const exportSrc = await getDeckExportScript();
  const fallbackFont =
    opts.fallbackFont || (process.platform === 'win32' ? 'Microsoft YaHei' : 'PingFang SC');

  return withHiddenDeckWindow(
    studioId,
    async (win, effectiveSignal) => {
      if (effectiveSignal.aborted) throw new Error(tr('操作已取消'));
      const dbg = win.webContents.debugger;
      dbg.attach('1.3');
      await dbg.sendCommand('Emulation.setDeviceMetricsOverride', {
        width: 1920,
        height: 1080,
        deviceScaleFactor: 1,
        mobile: false,
      });

    // Explicitly request every web-font unicode-range subset used across all slides (including hidden ones),
    // matching solution-ppt's render.mjs so Noto Sans SC weights (500/700/900) are loaded before measurement.
    await win.webContents.executeJavaScript(
      `(async () => {
        document.documentElement.setAttribute('data-om-exporting', '');
        const stage = document.querySelector('deck-stage');
        if (stage) {
          const combos = new Map();
          const tw = document.createTreeWalker(stage, NodeFilter.SHOW_TEXT);
          for (let n; (n = tw.nextNode());) {
            const t = n.nodeValue && n.nodeValue.trim();
            if (!t || !n.parentElement) continue;
            const cs = getComputedStyle(n.parentElement);
            const key = cs.fontStyle + ' ' + cs.fontWeight + ' 16px ' + cs.fontFamily;
            combos.set(key, (combos.get(key) || '') + t);
          }
          const deadline = Date.now() + 6000;
          const left = () => Math.max(0, deadline - Date.now());
          await Promise.race([
            Promise.all([...combos].map(([font, text]) =>
              document.fonts.load(font, [...new Set(text)].join('')).catch(() => [])
            )),
            new Promise(r => setTimeout(r, left())),
          ]);
          await Promise.race([document.fonts.ready, new Promise(r => setTimeout(r, left()))]);
        }
      })()`,
      true,
    );

    await dbg.sendCommand('Emulation.setEmulatedMedia', { media: 'print' });
    await new Promise((r) => setTimeout(r, 340));

    const data = (await win.webContents.executeJavaScript(
      `(${exportSrc})(${JSON.stringify({ textModel: TEXT_MODEL, fallbackFont })})`,
      true,
    )) as DeckExportData;

    // Pieces PowerPoint cannot represent natively (patterned/layered backgrounds, complex SVGs, filters, etc.):
    // isolate each piece and shoot once on #000 and once on #fff at 2x, then recover alpha transparency.
    const shots = new Map<number, PatchShot>();
    if (data.patches && data.patches.length > 0) {
      await win.webContents.executeJavaScript(
        `(() => {
          const st = document.createElement('style');
          st.id = 'pptx-cap-style';
          document.head.appendChild(st);
          const bd = document.createElement('div');
          bd.id = 'pptx-cap-backdrop';
          document.body.appendChild(bd);
          document.documentElement.classList.add('pptx-cap');
        })()`,
        true,
      );

      const patchItems = new Map<number, PptxPatchItem>();
      for (const slide of data.slides) {
        for (const item of pptxLeaves(slide.items)) {
          if (item.t === 'patch') patchItems.set(item.id, item);
        }
      }
      const rootId = data.patches.some(p => p.generated)
        ? await dbg.sendCommand('DOM.getDocument', { depth: 0 }).then(r => r.root.nodeId).catch(() => 0)
        : 0;
      const shoot = async (
        p: DeckExportData['patches'][number],
        bg: '#000' | '#fff',
      ): Promise<Buffer> => {
        const attr = p.generated ? 'data-pptx-generated' : 'data-pptx-patch';
        const sel = `html.pptx-cap [${attr}="${p.id}"]`;
        let visible: string;
        if (p.generated) {
          const marker = p.generated.parts.includes('marker');
          visible = 'html.pptx-cap *::before,html.pptx-cap *::after,html.pptx-cap *::marker{visibility:hidden !important}';
          if (marker) {
            visible += `${sel}{visibility:visible !important;background:none !important;border-color:transparent !important;box-shadow:none !important;text-shadow:none !important;color:transparent !important}`;
          }
          for (const part of p.generated.parts) {
            const color = marker ? `color:var(--pptx-${part}) !important` : '';
            visible += `${sel}::${part}{visibility:visible !important;${color}}`;
          }
        } else if (p.deep) {
          visible = `${sel},${sel} *{visibility:visible !important}`;
        } else {
          visible = `${sel}{visibility:visible !important;color:transparent !important;-webkit-text-fill-color:transparent !important;text-shadow:none !important}` +
            `${sel}::before,${sel}::after,${sel}::marker{visibility:hidden !important}`;
        }
        const css =
          'html.pptx-cap *{visibility:hidden !important}' +
          `html.pptx-cap deck-stage>section:not([data-pptx-patch="${p.id}"]){background:none !important;border-color:transparent !important;box-shadow:none !important;outline:none !important}` +
          `#pptx-cap-backdrop{position:absolute;left:${p.x - 2}px;top:${p.y - 2}px;width:${p.w + 4}px;height:${p.h + 4}px;z-index:-2147483647;background:${bg};visibility:visible !important}` +
          visible;

        await win.webContents.executeJavaScript(
          `(async () => {
            const st = document.getElementById('pptx-cap-style');
            if (st) st.textContent = ${JSON.stringify(css)};
            void document.body.offsetHeight;
            await Promise.race([
              new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))),
              new Promise(r => setTimeout(r, 90)),
            ]);
          })()`,
          true,
        );

        const r = (await dbg.sendCommand('Page.captureScreenshot', {
          format: 'png',
          captureBeyondViewport: true,
          clip: {
            x: p.x,
            y: p.y,
            width: p.w,
            height: p.h,
            scale: PATCH_SCALE,
          },
        })) as { data: string };
        return Buffer.from(r.data, 'base64');
      };

      try {
        for (const p of data.patches) {
          if (effectiveSignal.aborted) throw new Error(tr('操作已取消'));
          if (!(p.w > 0 && p.h > 0)) continue;
          let onWhite: Buffer | null = null;
          try {
            let frame = await measureGeneratedPatch(dbg, rootId, p).catch(() => p);
            let png: Buffer | null;
            for (;;) {
              if (effectiveSignal.aborted) throw new Error(tr('操作已取消'));
              const onBlack = await shoot(frame, '#000');
              if (effectiveSignal.aborted) throw new Error(tr('操作已取消'));
              onWhite = await shoot(frame, '#fff');
              png = await matteAsync(onBlack, onWhite, frame !== p, effectiveSignal);
              if (png || frame === p) break;
              frame = p;
            }
            if (png) {
              const item = patchItems.get(p.id);
              if (item && frame !== p) {
                item.x += frame.x - p.x;
                item.y += frame.y - p.y;
                item.w = frame.w;
                item.h = frame.h;
              }
              shots.set(p.id, {
                data: png,
                key: `patch-${crypto.createHash('sha1').update(png).digest('hex')}`,
              });
            }
          } catch (err) {
            if (effectiveSignal.aborted) throw err;
            const msg = err instanceof Error ? err.message : String(err);
            console.warn(`[pptx-export] patch matte failed for ${p.id}, falling back:`, msg);
            const ownerIdx = data.slides.findIndex((s) => {
              for (const item of pptxLeaves(s.items)) {
                if (item.t === 'patch' && item.id === p.id) return true;
              }
              return false;
            });
            data.warnings.push({
              slide: ownerIdx >= 0 ? ownerIdx + 1 : 0,
              label: ownerIdx >= 0 ? (data.slides[ownerIdx].label ?? '') : '',
              why: tr('Patch 透明抠图失败，已降级处理'),
              text: `patch#${p.id}: ${msg}`,
            });
            if (!p.generated && onWhite && onWhite.length > 0) {
              shots.set(p.id, {
                data: onWhite,
                key: `patch-fb-${crypto.createHash('sha1').update(onWhite).digest('hex')}`,
              });
            }
          }
        }
      } finally {
        await win.webContents
          .executeJavaScript(
            `(() => {
              document.getElementById('pptx-cap-style')?.remove();
              document.getElementById('pptx-cap-backdrop')?.remove();
              document.documentElement.classList.remove('pptx-cap');
              for (const attr of ['data-pptx-patch', 'data-pptx-generated']) {
                document.querySelectorAll('[' + attr + ']').forEach(e => e.removeAttribute(attr));
              }
            })()`,
            true,
          )
          .catch(() => {});
      }
    }

    if (effectiveSignal.aborted) throw new Error(tr('操作已取消'));

    // Transcode unsupported OOXML image formats (.webp, .svg, .avif, or non-PNG/JPG data URIs)
    // to PNG inside the active Chromium window so PPTX packages never embed application/octet-stream.
    // SVGs are vector-upscaled at 3x rendered dimensions (capped at 3840x2160) with full alpha preserved.
    const transcodeImageToPngAsync = async (req: {
      url: string;
      filePath?: string;
      ext?: string;
      widthPx?: number;
      heightPx?: number;
    }): Promise<Buffer | null> => {
      if (effectiveSignal.aborted || win.isDestroyed()) return null;
      const dataUrl = (await win.webContents
        .executeJavaScript(buildTranscodeImageScript(req), true)
        .catch(() => '')) as string;
      const match = typeof dataUrl === 'string' ? dataUrl.match(/^data:image\/png;base64,(.+)$/) : null;
      return match ? Buffer.from(match[1], 'base64') : null;
    };

    const result = await writeDeckPptxFile(data, shots, outPptxPath, {
      ...opts,
      signal: effectiveSignal,
      resolveUrlToFile: (url) => resolveStudioUrlToFilePath(url, { studioId }),
      transcodeImageToPngAsync,
    });

    const c = result.counts;
    console.info(
      `[pptx-export] ${path.basename(outPptxPath)}: ${result.slides} slides (${(result.bytes / 1048576).toFixed(2)} MB) — ` +
        `text:${c.text} shapes:${c.rect + c.line} vectors:${c.path + c.group} pics:${c.pic} patches:${c.patch} fonts:[${result.fonts.join(', ')}]`,
    );
    return result;
    },
    {
      signal: opts.signal,
      timeoutMs: computeExportTimeoutMs(opts.slidesMeta?.length, opts.timeoutMs),
    },
  );
}

export interface SlideScreenshotResult {
  base64Jpeg: string;
  mimeType: 'image/jpeg';
  width: number;
  height: number;
  slideLabel: string;
}

// Renders one or more 1920x1080 slides in a single hidden BrowserWindow (rail & overlay hidden)
// and captures compact JPEGs so the Studio Agent can visually inspect multiple pages at 3-5x speed.
export async function captureStudioSlideScreenshots(
  studioId: string,
  slideIndices: number[],
  opts?: HiddenWindowOptions,
): Promise<SlideScreenshotResult[]> {
  if (slideIndices.length === 0) return [];
  return withHiddenDeckWindow(
    studioId,
    async (win) => {
      const dbg = win.webContents.debugger;
      try {
        dbg.attach('1.3');
        await dbg.sendCommand('Emulation.setDeviceMetricsOverride', {
          width: 1920,
          height: 1080,
          deviceScaleFactor: 1,
          mobile: false,
        });
        await dbg.sendCommand('Emulation.setEmulatedMedia', { media: 'screen' });
      } catch (err) {
        console.warn('[html-deck-inspector] screenshot emulation warning:', err);
      }

      const results: SlideScreenshotResult[] = [];
      for (let i = 0; i < slideIndices.length; i += 1) {
        if (opts?.signal?.aborted) {
          throw new Error(tr('操作已取消'));
        }
        const slideIndex = Math.max(0, Math.floor(slideIndices[i]));
        const settleMs = i === 0 ? 180 : 90;
        const slideLabel = (await win.webContents.executeJavaScript(
          `(async () => {
            const stage = document.querySelector('deck-stage');
            const secs = [...document.querySelectorAll('deck-stage > section')];
            const bounded = Math.max(0, Math.min(secs.length - 1, ${slideIndex}));
            if (stage) {
              stage.setAttribute('no-rail', '');
              stage.removeAttribute('data-studio-light');
              if (typeof stage.goTo === 'function') stage.goTo(bounded);
              if (stage.shadowRoot) {
                const ov = stage.shadowRoot.querySelector('.overlay');
                if (ov) ov.style.display = 'none';
              }
            }
            document.documentElement.style.background = '#000';
            await new Promise(r => setTimeout(r, ${settleMs}));
            const sec = secs[bounded];
            return (sec && sec.getAttribute('data-label')) || ('Slide ' + (bounded + 1));
          })()`,
          true,
        )) as string;

        const img = await win.webContents.capturePage({ x: 0, y: 0, width: 1920, height: 1080 });
        const resized = img.resize({ width: 1280, height: 720, quality: 'good' });
        const jpeg = resized.toJPEG(82);
        results.push({
          base64Jpeg: jpeg.toString('base64'),
          mimeType: 'image/jpeg',
          width: 1280,
          height: 720,
          slideLabel,
        });
      }
      return results;
    },
    opts,
  );
}

export async function captureStudioSlideScreenshot(
  studioId: string,
  slideIndex: number,
  opts?: HiddenWindowOptions,
): Promise<SlideScreenshotResult> {
  const [shot] = await captureStudioSlideScreenshots(studioId, [slideIndex], opts);
  return shot;
}

export async function captureHtmlDesignSourceScreenshot(
  studioId: string,
  source: StudioDesignSource,
  pageNumber: number,
  opts?: HiddenWindowOptions,
): Promise<SlideScreenshotResult> {
  if (opts?.signal?.aborted) {
    throw new Error(tr('操作已取消'));
  }
  const win = new BrowserWindow({
    width: 1920,
    height: 1080,
    show: false,
    enableLargerThanScreen: true,
    webPreferences: {
      partition: DESIGN_PREVIEW_PARTITION,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });

  let preview: ReturnType<typeof openDesignPreview> | undefined;
  return runWithWindowDeadline(
    win,
    opts?.timeoutMs ?? DEFAULT_DESIGN_PREVIEW_TIMEOUT_MS,
    tr('设计稿截图超时，已终止任务'),
    opts?.signal,
    async () => {
      preview = openDesignPreview(studioId, source);
      attachHiddenWindowGuards(win);
      await loadUrlWithTimeout(win, preview.url, LOAD_URL_TIMEOUT_MS);

      const dbg = win.webContents.debugger;
      try {
        dbg.attach('1.3');
        await dbg.sendCommand('Emulation.setDeviceMetricsOverride', {
          width: 1920,
          height: 1080,
          deviceScaleFactor: 1,
          mobile: false,
        });
        await dbg.sendCommand('Emulation.setEmulatedMedia', { media: 'screen' });
      } catch (err) {
        console.warn('[html-deck-inspector] design source screenshot emulation warning:', err);
      }

      const slideLabel = (await win.webContents.executeJavaScript(
        `(async () => {
          await Promise.race([
            document.fonts ? document.fonts.ready : Promise.resolve(),
            new Promise(r => setTimeout(r, 2500)),
          ]);
          const stage = document.querySelector('deck-stage');
          const secs = [...document.querySelectorAll('deck-stage > section, section')];
          const idx = Math.max(0, Math.min(Math.max(0, secs.length - 1), ${Math.max(0, Math.floor(pageNumber) - 1)}));
          if (stage) {
            stage.setAttribute('no-rail', '');
            if (typeof stage.goTo === 'function') stage.goTo(idx);
            if (stage.shadowRoot) {
              const ov = stage.shadowRoot.querySelector('.overlay');
              if (ov) ov.style.display = 'none';
            }
          } else if (secs.length > 1 && secs[idx]) {
            secs[idx].scrollIntoView({ behavior: 'instant', block: 'start' });
          }
          await new Promise(r => setTimeout(r, 260));
          const sec = secs[idx];
          return (sec && sec.getAttribute('data-label')) || ('Page ' + (idx + 1));
        })()`,
        true,
      )) as string;

      const img = await win.webContents.capturePage({ x: 0, y: 0, width: 1920, height: 1080 });
      const resized = img.resize({ width: 1280, height: 720, quality: 'good' });
      const jpeg = resized.toJPEG(82);
      return {
        base64Jpeg: jpeg.toString('base64'),
        mimeType: 'image/jpeg',
        width: 1280,
        height: 720,
        slideLabel,
      };
    },
    () => {
      preview?.close();
      preview = undefined;
    },
  );
}

// Captures up to 15 slides of a Studio deck and composites them into a crisp 3-column contact sheet JPEG
// (`preview.jpg`) using an offscreen BrowserWindow + Canvas (zero external ImageMagick dependency).
export async function captureDeckContactSheetJpeg(
  studioId: string,
  maxSlides = 15,
  opts?: HiddenWindowOptions,
): Promise<Buffer | null> {
  return withHiddenDeckWindow(
    studioId,
    async (win, effectiveSignal) => {
    const dbg = win.webContents.debugger;
    try {
      dbg.attach('1.3');
      await dbg.sendCommand('Emulation.setDeviceMetricsOverride', {
        width: 1920,
        height: 1080,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await dbg.sendCommand('Emulation.setEmulatedMedia', { media: 'screen' });
    } catch {
      // continue without debugger override
    }

    const total = (await win.webContents.executeJavaScript(
      `(() => {
        const stage = document.querySelector('deck-stage');
        if (stage) {
          stage.setAttribute('no-rail', '');
          if (stage.shadowRoot) {
            const ov = stage.shadowRoot.querySelector('.overlay');
            if (ov) ov.style.display = 'none';
          }
        }
        return document.querySelectorAll('deck-stage > section').length;
      })()`,
      true,
    )) as number;

    const count = Math.min(Math.max(0, total), maxSlides);
    if (count === 0) return null;

    const thumbs: string[] = [];
    const tileW = 480;
    const tileH = 270;

    for (let i = 0; i < count; i++) {
      if (effectiveSignal.aborted) throw new Error(tr('操作已取消'));
      await win.webContents.executeJavaScript(
        `(async () => {
          const stage = document.querySelector('deck-stage');
          if (stage && typeof stage.goTo === 'function') stage.goTo(${i});
          await new Promise(r => setTimeout(r, 90));
        })()`,
        true,
      );
      const cap = await win.webContents.capturePage({ x: 0, y: 0, width: 1920, height: 1080 });
      const small = cap.resize({ width: tileW, height: tileH, quality: 'good' });
      thumbs.push(`data:image/jpeg;base64,${small.toJPEG(84).toString('base64')}`);
    }

    const cols = count === 1 ? 1 : count <= 4 ? 2 : 3;
    const rows = Math.ceil(count / cols);
    const gap = 16;
    const pad = 20;
    const sheetW = pad * 2 + cols * tileW + (cols - 1) * gap;
    const sheetH = pad * 2 + rows * tileH + (rows - 1) * gap;

    const dataUrl = (await win.webContents.executeJavaScript(
      `(async () => {
        const urls = ${JSON.stringify(thumbs)};
        const canvas = document.createElement('canvas');
        canvas.width = ${sheetW};
        canvas.height = ${sheetH};
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ECEEF2';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        const load = (u) => new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = rej; im.src = u; });
        for (let i = 0; i < urls.length; i++) {
          const im = await load(urls[i]);
          const r = Math.floor(i / ${cols});
          const c = i % ${cols};
          const x = ${pad} + c * (${tileW} + ${gap});
          const y = ${pad} + r * (${tileH} + ${gap});
          ctx.fillStyle = '#FFFFFF';
          ctx.fillRect(x - 1, y - 1, ${tileW} + 2, ${tileH} + 2);
          ctx.drawImage(im, x, y, ${tileW}, ${tileH});
        }
        return canvas.toDataURL('image/jpeg', 0.84);
      })()`,
      true,
    )) as string;

    const m = typeof dataUrl === 'string' ? dataUrl.match(/^data:image\/jpeg;base64,(.+)$/) : null;
    return m ? Buffer.from(m[1], 'base64') : null;
    },
    opts,
  );
}
