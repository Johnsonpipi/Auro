import { tr } from './i18n';
import { englishTemplateHtml } from './template-preview';
import { app, protocol, session } from 'electron';
import { randomUUID } from 'crypto';
import type { StudioDesignSource } from './types';
import { createReadStream, existsSync, realpathSync, statSync } from 'fs';
import { readFile, stat } from 'fs/promises';
import * as path from 'path';
import { Readable } from 'stream';
import { deckDir, isSafeDeckId } from './deck-store';
import { assetsRootDir, isSafeAssetId, resolveAssetProtocolFile } from './asset-store';
import { parseByteRange } from './meeting-media';
import { resolveTrustedDevUrl } from './pages';
import {
  buildStudioCoverHtml,
  buildStudioSectionCoverHtml,
  COVER_FIT_SCRIPT_CSP_HASH,
  isBuiltinStyleId,
  isValidStyleId,
  resolveStyleDir,
  runtimeDir,
} from './ppt-styles';
import { isSafeStudioId, loadStudioProject, studioDeckHtmlPath, studioProjectDir } from './studio-store';

export { buildStudioCoverHtml };
export const STUDIO_SCHEME = 'studio';

// Must be called synchronously BEFORE app.whenReady().
export function registerStudioSchemePrivileges(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: STUDIO_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
        stream: true,
      },
    },
  ]);
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.m4v': 'video/x-m4v',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.ogv': 'video/ogg',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf',
  '.md': 'text/markdown; charset=utf-8',
};

const STREAMABLE_MEDIA_EXTS = new Set(['.mp4', '.m4v', '.webm', '.mov', '.ogv']);
const FONT_EXTS = new Set(['.woff', '.woff2', '.ttf', '.otf']);
const MAX_COVER_SIDECAR_BYTES = 50 * 1024 * 1024;

export type StudioCoverCspScope =
  | { kind: 'project'; studioId: string }
  | { kind: 'style'; styleId: string };

export function safeResolveInside(baseDir: string, relSegments: string[]): string | null {
  const root = path.resolve(baseDir);
  const decoded = relSegments.map(decodeStudioSeg);
  if (decoded.some((s) => s.includes('\0'))) return null;
  const candidate = path.resolve(root, ...decoded);
  if (!(candidate === root || candidate.startsWith(root + path.sep))) {
    return null;
  }
  let realRoot: string;
  try {
    realRoot = realpathSync(root);
  } catch {
    return null;
  }
  try {
    const realCandidate = realpathSync(candidate);
    if (realCandidate === realRoot || realCandidate.startsWith(realRoot + path.sep)) {
      return realCandidate;
    }
    return null;
  } catch {
    return null;
  }
}

export function studioResponseHeaders(
  ext: string,
  opts?: { isCoverHtml?: boolean; cacheControl?: string; coverScope?: StudioCoverCspScope },
): Record<string, string> {
  const lower = ext.toLowerCase();
  const contentType = MIME_TYPES[lower] || 'application/octet-stream';
  const headers: Record<string, string> = {
    'Content-Type': contentType,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': opts?.cacheControl ?? 'no-store, no-cache, must-revalidate',
  };
  if (lower === '.svg') {
    headers['Content-Security-Policy'] = 'sandbox';
  } else if (lower === '.html' || lower === '.htm') {
    // Opaque-origin sandboxed cover iframes (sandbox="allow-scripts" without allow-same-origin)
    // cannot match CSP `'self'`, so scope static cover subresources explicitly to their own deck/style prefix.
    let scriptAllow = '';
    let assetAllow = '';
    if (opts?.isCoverHtml && opts.coverScope) {
      if (opts.coverScope.kind === 'project' && isSafeStudioId(opts.coverScope.studioId)) {
        const deckBase = `${STUDIO_SCHEME}://project/${encodeURIComponent(opts.coverScope.studioId)}/deck/`;
        scriptAllow = ` ${deckBase}image-slot.js`;
        assetAllow = ` ${deckBase}`;
      } else if (opts.coverScope.kind === 'style' && isValidStyleId(opts.coverScope.styleId)) {
        const styleBase = `${STUDIO_SCHEME}://styles/${encodeURIComponent(opts.coverScope.styleId)}/`;
        scriptAllow = ` ${STUDIO_SCHEME}://styles/runtime/image-slot.js`;
        assetAllow = ` ${styleBase}`;
      }
    }
    const scriptSrc = opts?.isCoverHtml
      ? `script-src 'self'${scriptAllow} '${COVER_FIT_SCRIPT_CSP_HASH}'`
      : `script-src 'self'`;
    headers['Content-Security-Policy'] = [
      `default-src 'self'`,
      scriptSrc,
      `style-src 'self'${assetAllow} 'unsafe-inline' data: https://fonts.googleapis.com`,
      `img-src 'self'${assetAllow} data: blob:`,
      `media-src 'self'${assetAllow} data: blob:`,
      `font-src 'self'${assetAllow} data: https://fonts.gstatic.com`,
      `connect-src 'self' data: blob:`,
      `object-src 'none'`,
      `base-uri 'none'`,
      `form-action 'none'`,
    ].join('; ');
  }
  return headers;
}

async function readCoverSlotState(deckRoot: string): Promise<Record<string, unknown> | null> {
  const sidecarPath = safeResolveInside(deckRoot, ['.image-slots.state.json']);
  if (!sidecarPath) return null;
  try {
    const st = await stat(sidecarPath);
    if (!st.isFile() || st.size === 0 || st.size > MAX_COVER_SIDECAR_BYTES) return null;
    const raw = await readFile(sidecarPath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

const LIVE_RUNTIME_SCRIPTS = new Set(['deck-stage.js', 'image-slot.js', 'studio-guest.js']);
const SCRIPT_EXTS = new Set(['.js', '.mjs', '.cjs']);
const ASSET_SERVABLE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif', '.svg']);
const SYNCED_ONLY_DECK_FILES = new Set(['index.html', '.image-slots.state.json']);

function isExistingFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isInsideDir(baseDir: string, targetFile: string): boolean {
  try {
    const realBase = realpathSync(path.resolve(baseDir));
    const realTarget = realpathSync(path.resolve(targetFile));
    return realTarget.startsWith(realBase + path.sep);
  } catch {
    return false;
  }
}

// Only serve JavaScript files from the trusted bundled runtime directory, never from project, style, or asset dirs.
// Inside the Asset Library root, strictly restrict to allowlisted image/SVG extensions (never .js/.html/.json).
export function isAllowedStudioFile(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  if (isInsideDir(assetsRootDir(), filePath)) {
    return ASSET_SERVABLE_EXTS.has(ext);
  }
  if (SCRIPT_EXTS.has(ext)) {
    return isInsideDir(runtimeDir(), filePath);
  }
  return true;
}

function isSyncedOnlyFallbackTarget(deckRoot: string, resolvedPath: string): boolean {
  try {
    const realDeckRoot = realpathSync(path.resolve(deckRoot));
    const rel = path.relative(realDeckRoot, resolvedPath).split(path.sep).join('/');
    return SYNCED_ONLY_DECK_FILES.has(rel);
  } catch {
    return true;
  }
}

// Only this in-memory session may serve imported markup. Each capture gets a fresh
// origin and an exact list of the static files belonging to that source.
export const DESIGN_PREVIEW_PARTITION = 'studio-design-preview';
type PreviewFile = { path: string; type: string };
const previewOrigins = new Map<string, Map<string, PreviewFile>>();

export function openDesignPreview(projectId: string, source: StudioDesignSource) {
  if (!/^design-sources\/[\w.-]+\.html$/i.test(source.relPath) || !isSafeStudioId(projectId)) {
    throw new Error(tr('设计预览路径无效'));
  }
  const host = randomUUID();
  const files = new Map<string, PreviewFile>();
  const entry = '/' + source.relPath;
  const dir = studioProjectDir(projectId);
  const resolvedEntry = safeResolveInside(dir, source.relPath.split('/'));
  if (!resolvedEntry) {
    throw new Error(tr('设计预览路径无效'));
  }
  files.set(entry, { path: resolvedEntry, type: 'mainFrame' });
  for (const name of ['deck-stage.js', 'image-slot.js']) {
    files.set('/deck/' + name, { path: path.join(runtimeDir(), name), type: 'script' });
  }
  const deckRoot = path.join(dir, 'deck');
  for (const asset of source.extractedAssets ?? []) {
    if (!/^assets\/[\w.-]+\.(?:png|jpe?g|webp|gif|svg|avif|bmp|css|woff2?|ttf|otf)$/i.test(asset)) continue;
    const resolvedAsset = safeResolveInside(deckRoot, asset.split('/'));
    if (!resolvedAsset) continue;
    const lowerExt = path.extname(asset).toLowerCase();
    const mime = MIME_TYPES[lowerExt] || 'application/octet-stream';
    const type = mime.startsWith('font/') ? 'font' : lowerExt === '.css' ? 'stylesheet' : 'image';
    files.set('/deck/' + asset, { path: resolvedAsset, type });
  }
  previewOrigins.set(host, files);
  return { url: `studio://${host}${entry}`, close: () => previewOrigins.delete(host) };
}

function installDesignPreviewProtocol(): void {
  const preview = session.fromPartition(DESIGN_PREVIEW_PARTITION);
  preview.setPermissionRequestHandler((_contents, _permission, respond) => respond(false));
  preview.setPermissionCheckHandler(() => false);
  preview.on('will-download', event => event.preventDefault());
  preview.webRequest.onBeforeRequest((details, respond) => {
    try {
      const url = new URL(details.url);
      const file = previewOrigins.get(url.hostname)?.get(url.pathname);
      const embedded = url.protocol === 'data:' && ['image', 'font'].includes(details.resourceType);
      respond({ cancel: !embedded && !(url.protocol === 'studio:' && file?.type === details.resourceType) });
    } catch {
      respond({ cancel: true });
    }
  });
  preview.protocol.handle(STUDIO_SCHEME, async request => {
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return new Response(null, { status: 400 });
    }
    const file = previewOrigins.get(url.hostname)?.get(url.pathname);
    if (!file) return new Response(null, { status: 404 });
    const runtime = `studio://${url.host}/deck/`;
    try {
      return new Response(new Uint8Array(await readFile(file.path)), { headers: {
        'Content-Type': MIME_TYPES[path.extname(file.path).toLowerCase()] || 'application/octet-stream',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
        'Content-Security-Policy': `default-src 'none'; script-src ${runtime}deck-stage.js ${runtime}image-slot.js; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      } });
    } catch {
      return new Response(null, { status: 404 });
    }
  });
}

export interface StudioUrlScope {
  studioId?: string;
  deckId?: string;
}

function decodeStudioSeg(seg: string): string {
  try {
    // A literal percent in a file name must not prevent decoding the other UTF-8 escapes.
    return decodeURIComponent(seg.replace(/%(?![\da-f]{2})/gi, '%25'));
  } catch {
    return seg;
  }
}

// Enforces same-project / same-synced-deck isolation when a studio:// document fetches another studio:// resource.
export function isAllowedStudioReferrer(
  targetUrl: URL,
  rawReferrer: string | null | undefined,
): boolean {
  const refStr = (rawReferrer || '').trim();
  if (!refStr) return true;
  let refUrl: URL;
  try {
    refUrl = new URL(refStr);
  } catch {
    return targetUrl.hostname.toLowerCase() !== 'assets';
  }
  if (refUrl.protocol !== `${STUDIO_SCHEME}:`) return true;

  const refHost = refUrl.hostname.toLowerCase();
  const targetHost = targetUrl.hostname.toLowerCase();

  // Strictly block all studio:// documents (project slides, custom styles, etc.) from probing studio://assets/*.
  if (targetHost === 'assets') {
    return false;
  }

  if (refHost === 'styles' && targetHost === 'project') {
    return false;
  }

  if (refHost === 'project' && targetHost === 'project') {
    const refSegs = refUrl.pathname.split('/').filter(Boolean).map(decodeStudioSeg);
    const targetSegs = targetUrl.pathname.split('/').filter(Boolean).map(decodeStudioSeg);
    const refStudioId = refSegs[0];
    const targetStudioId = targetSegs[0];
    if (!refStudioId || !targetStudioId || refStudioId !== targetStudioId) {
      return false;
    }
    const refIsSynced = refSegs[1] === 'synced' && refSegs.length >= 3;
    const targetIsSynced = targetSegs[1] === 'synced' && targetSegs.length >= 3;
    if (refIsSynced) {
      if (!targetIsSynced || targetSegs[2] !== refSegs[2]) {
        return false;
      }
    } else if (targetIsSynced) {
      return false;
    }
  }

  return true;
}

// Resolves a studio:// URL (project deck assets, style assets, runtime) to its local file path, or null if not a file.
export function resolveStudioUrlToFilePath(urlString: string, scope?: StudioUrlScope): string | null {
  try {
    const url = new URL(urlString);
    if (url.protocol !== `${STUDIO_SCHEME}:`) return null;
    const host = url.hostname.toLowerCase();
    // Never resolve global Asset Library URLs to local file paths for deck/export consumers.
    if (host === 'assets') return null;
    const segs = url.pathname.split('/').filter(Boolean);

    const accept = (candidate: string | null): string | null =>
      candidate && isExistingFile(candidate) && isAllowedStudioFile(candidate) ? candidate : null;

    if (host === 'project' && segs.length >= 2) {
      const [rawStudioId, ...rest] = segs;
      const studioId = decodeStudioSeg(rawStudioId);
      if (!isSafeStudioId(studioId)) return null;
      if (scope?.studioId && studioId !== scope.studioId) return null;
      if (rest[0] === 'synced' && rest.length >= 3 && isSafeDeckId(rest[1])) {
        const deckId = decodeStudioSeg(rest[1]);
        if (scope?.deckId && deckId !== scope.deckId) return null;
        const sub = rest.slice(2);
        if (sub.length === 1 && LIVE_RUNTIME_SCRIPTS.has(sub[0])) {
          const liveRuntime = accept(safeResolveInside(runtimeDir(), [sub[0]]));
          if (liveRuntime) return liveRuntime;
        }
        const snapped = accept(safeResolveInside(path.join(deckDir(deckId), 'synced-stage'), sub));
        if (snapped) return snapped;
        const deckRoot = path.join(studioProjectDir(studioId), 'deck');
        const fallbackAsset = accept(safeResolveInside(deckRoot, sub));
        if (!fallbackAsset || isSyncedOnlyFallbackTarget(deckRoot, fallbackAsset)) {
          return null;
        }
        return fallbackAsset;
      }
      if (scope?.deckId) return null;
      if (rest.length === 2 && rest[0] === 'deck' && LIVE_RUNTIME_SCRIPTS.has(rest[1])) {
        const liveRuntime = accept(safeResolveInside(runtimeDir(), [rest[1]]));
        if (liveRuntime) return liveRuntime;
      }
      if (rest[0] === 'deck') {
        return accept(safeResolveInside(path.join(studioProjectDir(studioId), 'deck'), rest.slice(1)));
      }
      return null;
    }

    if (host === 'styles' && segs.length >= 1) {
      if (segs[0] === 'runtime' && segs.length >= 2) {
        return accept(safeResolveInside(runtimeDir(), segs.slice(1)));
      }
      if (isValidStyleId(segs[0]) && segs.length >= 2) {
        const resolved = resolveStyleDir(segs[0]);
        if (!resolved) return null;
        if (segs.length === 2 && LIVE_RUNTIME_SCRIPTS.has(segs[1])) {
          const liveRuntime = accept(safeResolveInside(runtimeDir(), [segs[1]]));
          if (liveRuntime) return liveRuntime;
        }
        return accept(safeResolveInside(resolved.dir, segs.slice(1)));
      }
      return null;
    }

    if (host === 'runtime' && segs.length >= 1) {
      return accept(safeResolveInside(runtimeDir(), segs));
    }

    return null;
  } catch {
    return null;
  }
}

export function resolveStudioMediaCorsOrigin(
  originHeader: string | null,
  devUrl = process.env.PROMPTER_DEV_URL,
  isPackaged = Boolean(app?.isPackaged),
): string | null {
  const origin = (originHeader || '').trim();
  if (!origin) return null;
  // Packaged Electron renderers load from file:// and send Origin: null on anonymous CORS requests.
  if (origin === 'null') return '*';
  if (origin.startsWith(`${STUDIO_SCHEME}://`)) return origin;
  const parsed = resolveTrustedDevUrl(devUrl, isPackaged);
  if (parsed && parsed.origin === origin) {
    return origin;
  }
  return null;
}

export async function serveStudioMediaFile(
  filePath: string,
  request: { method?: string; headers: Pick<Headers, 'get'> },
  devUrl = process.env.PROMPTER_DEV_URL,
  isPackaged = Boolean(app?.isPackaged),
): Promise<Response> {
  const method = (request.method || 'GET').toUpperCase();
  const corsOrigin = resolveStudioMediaCorsOrigin(request.headers.get('origin'), devUrl, isPackaged);
  const corsHeaders: Record<string, string> = corsOrigin
    ? {
        'Access-Control-Allow-Origin': corsOrigin,
        'Access-Control-Expose-Headers': 'Accept-Ranges, Content-Length, Content-Range',
        Vary: 'Origin',
      }
    : {};

  if (method === 'OPTIONS') {
    if (!corsOrigin) return new Response(null, { status: 403 });
    return new Response(null, {
      status: 204,
      headers: {
        ...corsHeaders,
        'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
        'Access-Control-Allow-Headers': 'Range',
      },
    });
  }

  const st = await stat(filePath);
  if (!st.isFile()) return new Response('Not Found', { status: 404 });
  const totalSize = st.size;
  const ext = path.extname(filePath).toLowerCase();
  const baseHeaders = {
    ...studioResponseHeaders(ext, { cacheControl: 'no-cache' }),
    ...corsHeaders,
  };

  const range = parseByteRange(request.headers.get('range'), totalSize);
  if (range === 'invalid') {
    return new Response('Range Not Satisfiable', {
      status: 416,
      headers: {
        ...baseHeaders,
        'Content-Range': `bytes */${totalSize}`,
        'Accept-Ranges': 'bytes',
      },
    });
  }

  if (range) {
    const chunkLen = range.end - range.start + 1;
    const headers = {
      ...baseHeaders,
      'Content-Length': String(chunkLen),
      'Content-Range': `bytes ${range.start}-${range.end}/${totalSize}`,
      'Accept-Ranges': 'bytes',
    };
    if (method === 'HEAD') return new Response(null, { status: 206, headers });
    const stream = createReadStream(filePath, { start: range.start, end: range.end });
    return new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>, { status: 206, headers });
  }

  const headers = {
    ...baseHeaders,
    'Content-Length': String(totalSize),
    'Accept-Ranges': 'bytes',
  };
  if (method === 'HEAD') return new Response(null, { status: 200, headers });
  const stream = createReadStream(filePath);
  return new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>, { status: 200, headers });
}

export async function handleStudioRequest(
  request: { url: string; method?: string; referrer?: string; headers: Pick<Headers, 'get'> },
): Promise<Response> {
  try {
    const url = new URL(request.url);
    const rawReferrer =
      (typeof request.referrer === 'string' && request.referrer.trim()) ||
      (request.headers.get('referer') || request.headers.get('referrer') || '').trim();
    if (!isAllowedStudioReferrer(url, rawReferrer)) {
      return new Response('Forbidden', { status: 403 });
    }
    const host = url.hostname.toLowerCase();
    const segs = url.pathname.split('/').filter(Boolean);

    let filePath: string | null = null;

    if (host === 'project' && segs.length >= 2) {
      const [studioId, ...rest] = segs;
      if (isSafeStudioId(studioId)) {
        if (rest[0] === 'synced' && rest.length >= 3 && isSafeDeckId(rest[1])) {
          const deckId = rest[1];
          const sub = rest.slice(2);
          if (sub.length === 1 && LIVE_RUNTIME_SCRIPTS.has(sub[0])) {
            const liveRuntime = safeResolveInside(runtimeDir(), [sub[0]]);
            if (liveRuntime && isExistingFile(liveRuntime)) {
              filePath = liveRuntime;
            }
          }
          if (!filePath) {
            const snapped = safeResolveInside(path.join(deckDir(deckId), 'synced-stage'), sub);
            if (snapped && isExistingFile(snapped)) {
              filePath = snapped;
            } else {
              const deckRoot = path.join(studioProjectDir(studioId), 'deck');
              const fallback = safeResolveInside(deckRoot, sub);
              if (fallback && !isSyncedOnlyFallbackTarget(deckRoot, fallback)) {
                filePath = fallback;
              }
            }
          }
        } else if (rest.length === 2 && rest[0] === 'deck' && rest[1] === 'cover.html') {
          const deckPath = studioDeckHtmlPath(studioId);
          if (!existsSync(deckPath)) {
            return new Response('Not Found', { status: 404 });
          }
          const rawSlide = url.searchParams.get('slide');
          const slideIdx = rawSlide !== null && /^\d+$/.test(rawSlide) ? Number(rawSlide) : undefined;
          const deckRoot = path.join(studioProjectDir(studioId), 'deck');
          const [deckHtml, slotState] = await Promise.all([
            readFile(deckPath, 'utf8'),
            readCoverSlotState(deckRoot),
          ]);
          const html = buildStudioCoverHtml(deckHtml, slideIdx, { slotState });
          return new Response(html, {
            status: 200,
            headers: studioResponseHeaders('.html', {
              isCoverHtml: true,
              cacheControl: 'no-cache',
              coverScope: { kind: 'project', studioId },
            }),
          });
        } else if (rest.length === 2 && rest[0] === 'deck' && rest[1] === 'revision.html') {
          const deckPath = studioDeckHtmlPath(studioId);
          const slideId = url.searchParams.get('slideId') || '';
          const revId = url.searchParams.get('revId') || '';
          if (!existsSync(deckPath) || !slideId || !revId) {
            return new Response('Not Found', { status: 404 });
          }
          const project = await loadStudioProject(studioId);
          const rev = project?.revisions?.[slideId]?.find((r) => r.revId === revId);
          if (!rev?.sectionHtml) {
            return new Response('Not Found', { status: 404 });
          }
          const deckRoot = path.join(studioProjectDir(studioId), 'deck');
          const [deckHtml, slotState] = await Promise.all([
            readFile(deckPath, 'utf8'),
            readCoverSlotState(deckRoot),
          ]);
          const html = buildStudioSectionCoverHtml(deckHtml, rev.sectionHtml, { slotState });
          return new Response(html, {
            status: 200,
            headers: studioResponseHeaders('.html', {
              isCoverHtml: true,
              cacheControl: 'no-cache',
              coverScope: { kind: 'project', studioId },
            }),
          });
        } else {
          if (rest.length === 2 && rest[0] === 'deck' && LIVE_RUNTIME_SCRIPTS.has(rest[1])) {
            const liveRuntime = safeResolveInside(runtimeDir(), [rest[1]]);
            if (liveRuntime && existsSync(liveRuntime)) {
              filePath = liveRuntime;
            }
          }
          if (!filePath) {
            if (rest[0] === 'deck') {
              filePath = safeResolveInside(path.join(studioProjectDir(studioId), 'deck'), rest.slice(1));
            }
          }
        }
      }
    } else if (host === 'styles' && segs.length >= 1) {
      if (segs[0] === 'runtime' && segs.length >= 2) {
        filePath = safeResolveInside(runtimeDir(), segs.slice(1));
      } else if (isValidStyleId(segs[0]) && segs.length >= 2) {
        const resolved = resolveStyleDir(segs[0]);
        if (resolved) {
          const english = resolved.source === 'builtin' && isBuiltinStyleId(segs[0]) &&
            url.searchParams.get('lang') === 'en' ? segs[0] : undefined;
          if (segs.length === 2 && (segs[1] === 'cover.html' || (english && segs[1] === 'layouts.html'))) {
            const layoutsPath = path.join(resolved.dir, 'layouts.html');
            if (!existsSync(layoutsPath)) {
              return new Response('Not Found', { status: 404 });
            }
            const source = await readFile(layoutsPath, 'utf8');
            const layoutsHtml = english ? englishTemplateHtml(english, source) : source;
            if (segs[1] === 'layouts.html') {
              return new Response(layoutsHtml, { headers: studioResponseHeaders('.html') });
            }
            const html = buildStudioCoverHtml(layoutsHtml).replace(
              '<script src="./image-slot.js"></script>',
              '<script src="../runtime/image-slot.js"></script>',
            );
            return new Response(html, {
              status: 200,
              headers: studioResponseHeaders('.html', {
                isCoverHtml: true,
                cacheControl: 'no-cache',
                coverScope: { kind: 'style', styleId: segs[0] },
              }),
            });
          }
          if (segs.length === 2 && LIVE_RUNTIME_SCRIPTS.has(segs[1])) {
            const liveRuntime = safeResolveInside(runtimeDir(), [segs[1]]);
            if (liveRuntime && existsSync(liveRuntime)) {
              filePath = liveRuntime;
            }
          }
          if (!filePath) {
            filePath = safeResolveInside(resolved.dir, segs.slice(1));
          }
        }
      }
    } else if (host === 'assets') {
      if (segs.length !== 2) {
        return new Response('Not Found', { status: 404 });
      }
      const id = decodeStudioSeg(segs[0]);
      const mode = decodeStudioSeg(segs[1]);
      if (!isSafeAssetId(id) || (mode !== 'thumb' && mode !== 'file')) {
        return new Response('Not Found', { status: 404 });
      }
      const resolved = await resolveAssetProtocolFile(id, mode);
      if (!resolved) {
        return new Response('Not Found', { status: 404 });
      }
      const root = assetsRootDir();
      let realRoot: string;
      try {
        realRoot = realpathSync(root);
      } catch {
        return new Response('Not Found', { status: 404 });
      }
      const relFromRealRoot = path.relative(realRoot, resolved.filePath);
      if (!relFromRealRoot || relFromRealRoot.startsWith('..') || path.isAbsolute(relFromRealRoot)) {
        return new Response('Not Found', { status: 404 });
      }
      const relParts = relFromRealRoot.split(path.sep).filter(Boolean).map(encodeURIComponent);
      const confined = safeResolveInside(root, relParts);
      if (!confined || !existsSync(confined)) {
        return new Response('Not Found', { status: 404 });
      }
      const assetExt = path.extname(confined).toLowerCase();
      if (!ASSET_SERVABLE_EXTS.has(assetExt) || !isAllowedStudioFile(confined)) {
        return new Response('Forbidden', { status: 403 });
      }
      const assetStat = await stat(confined).catch(() => null);
      if (!assetStat || !assetStat.isFile()) {
        return new Response('Not Found', { status: 404 });
      }
      const bytes = await readFile(confined);
      const versionParam = url.searchParams.get('v') || '';
      const cacheControl =
        versionParam && versionParam === resolved.sha256.slice(0, 8)
          ? 'public, max-age=31536000, immutable'
          : 'no-store, no-cache, must-revalidate';
      return new Response(new Uint8Array(bytes), {
        status: 200,
        headers: studioResponseHeaders(assetExt, { cacheControl }),
      });
    } else if (host === 'runtime' && segs.length >= 1) {
      filePath = safeResolveInside(runtimeDir(), segs);
    }

    if (!filePath || !existsSync(filePath)) {
      return new Response('Not Found', { status: 404 });
    }
    if (!isAllowedStudioFile(filePath)) {
      return new Response('Forbidden', { status: 403 });
    }

    let st;
    try {
      st = await stat(filePath);
    } catch {
      return new Response('Not Found', { status: 404 });
    }
    if (!st.isFile()) {
      return new Response('Not Found', { status: 404 });
    }

    const ext = path.extname(filePath).toLowerCase();
    if (STREAMABLE_MEDIA_EXTS.has(ext)) {
      return await serveStudioMediaFile(filePath, request);
    }
    const bytes = await readFile(filePath);
    const headers = studioResponseHeaders(ext);
    if (FONT_EXTS.has(ext)) {
      const corsOrigin = resolveStudioMediaCorsOrigin(request.headers.get('origin'));
      if (corsOrigin) {
        headers['Access-Control-Allow-Origin'] = corsOrigin;
        headers.Vary = 'Origin';
      }
    }
    return new Response(new Uint8Array(bytes), {
      status: 200,
      headers,
    });
  } catch (err) {
    console.error('[studio-protocol] error handling', request.url, err);
    return new Response('Internal Error', { status: 500 });
  }
}

// Must be called AFTER app.whenReady().
export function installStudioProtocolHandler(): void {
  installDesignPreviewProtocol();
  protocol.handle(STUDIO_SCHEME, handleStudioRequest);
}
