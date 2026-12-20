import { app, protocol } from 'electron';
import { createReadStream, existsSync, realpathSync } from 'fs';
import { stat } from 'fs/promises';
import * as path from 'path';
import { Readable } from 'stream';
import { isSafeMeetingId, MEETING_MEDIA_SCHEME, meetingAudioPath, meetingDir } from './meeting-store';
import { resolveTrustedDevUrl } from './pages';

const AUDIO_MIME: Record<string, string> = {
  '.m4a': 'audio/mp4',
  '.mp4': 'audio/mp4',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
};

export const MEETING_MEDIA_SCHEME_SPEC = {
  scheme: MEETING_MEDIA_SCHEME,
  privileges: {
    standard: true,
    secure: true,
    supportFetchAPI: false,
    corsEnabled: false,
    stream: true,
  },
} as const;

// Must be called synchronously BEFORE app.whenReady().
export function registerMeetingMediaSchemePrivileges(): void {
  protocol.registerSchemesAsPrivileged([MEETING_MEDIA_SCHEME_SPEC]);
}

function isTrustedMediaSourceUrl(raw: string, devOrigin: string | null): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === 'about:client') return true;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol === 'file:' || parsed.protocol === `${MEETING_MEDIA_SCHEME}:`) {
    return true;
  }
  if (devOrigin && parsed.origin === devOrigin) {
    return true;
  }
  return false;
}

export function isAllowedMeetingMediaRequest(
  request: { method?: string; headers: Pick<Headers, 'get'>; referrer?: string },
  devUrl = process.env.PROMPTER_DEV_URL,
  isPackaged = Boolean(app?.isPackaged),
): boolean {
  const method = (request.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') return false;

  const devOrigin = resolveTrustedDevUrl(devUrl, isPackaged)?.origin ?? null;

  const secFetchMode = (request.headers.get('sec-fetch-mode') || '').trim().toLowerCase();
  if (secFetchMode === 'cors' || secFetchMode === 'navigate') return false;

  const secFetchDest = (request.headers.get('sec-fetch-dest') || '').trim().toLowerCase();
  if (secFetchDest && secFetchDest !== 'audio' && secFetchDest !== 'video' && secFetchDest !== 'media') {
    return false;
  }

  const origin = (request.headers.get('origin') || '').trim();
  if (origin && origin !== 'null' && !isTrustedMediaSourceUrl(origin, devOrigin)) {
    return false;
  }

  const refererHeader = (request.headers.get('referer') || '').trim();
  if (refererHeader && !isTrustedMediaSourceUrl(refererHeader, devOrigin)) {
    return false;
  }

  const referrerProp = (request.referrer || '').trim();
  if (referrerProp && !isTrustedMediaSourceUrl(referrerProp, devOrigin)) {
    return false;
  }

  const secFetchSite = (request.headers.get('sec-fetch-site') || '').trim().toLowerCase();
  if (
    secFetchSite === 'cross-site' &&
    !origin &&
    !refererHeader &&
    (!referrerProp || referrerProp === 'about:client') &&
    secFetchDest !== 'audio' &&
    secFetchDest !== 'video' &&
    secFetchDest !== 'media'
  ) {
    return false;
  }

  return true;
}

export function resolveMeetingMediaPath(urlString: string): string | null {
  try {
    const url = new URL(urlString);
    if (url.protocol !== `${MEETING_MEDIA_SCHEME}:`) return null;
    if (url.hostname.toLowerCase() !== 'meetings') return null;
    const segs = url.pathname
      .split('/')
      .filter(Boolean)
      .map((s) => decodeURIComponent(s));
    if (segs.length !== 2) return null;
    const [meetingId, fileName] = segs;
    if (!isSafeMeetingId(meetingId)) return null;
    const candidate = meetingAudioPath(meetingId, fileName);
    if (!existsSync(candidate)) return null;
    const realRoot = realpathSync(meetingDir(meetingId));
    const realFile = realpathSync(candidate);
    return realFile.startsWith(realRoot + path.sep) ? realFile : null;
  } catch {
    return null;
  }
}

export function parseByteRange(rangeHeader: string | null, totalSize: number): { start: number; end: number } | 'invalid' | null {
  if (!rangeHeader) return null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) return 'invalid';
  const [, startStr, endStr] = match;
  if (!startStr && !endStr) return 'invalid';

  let start: number;
  let end: number;
  if (!startStr) {
    // Suffix byte range: bytes=-500
    const suffix = Number.parseInt(endStr, 10);
    if (!Number.isFinite(suffix) || suffix <= 0) return 'invalid';
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else {
    start = Number.parseInt(startStr, 10);
    end = endStr ? Number.parseInt(endStr, 10) : totalSize - 1;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= totalSize) return 'invalid';
    end = Math.min(end, totalSize - 1);
  }
  if (end < start) return 'invalid';
  return { start, end };
}

// Must be called AFTER app.whenReady().
export function installMeetingMediaProtocolHandler(): void {
  protocol.handle(MEETING_MEDIA_SCHEME, async (request) => {
    if (!isAllowedMeetingMediaRequest(request)) {
      return new Response('Forbidden', { status: 403 });
    }
    const filePath = resolveMeetingMediaPath(request.url);
    if (!filePath) return new Response('Not Found', { status: 404 });

    try {
      const st = await stat(filePath);
      if (!st.isFile()) return new Response('Not Found', { status: 404 });
      const totalSize = st.size;
      const ext = path.extname(filePath).toLowerCase();
      const contentType = AUDIO_MIME[ext] ?? 'application/octet-stream';

      const range = parseByteRange(request.headers.get('range'), totalSize);
      if (range === 'invalid') {
        return new Response('Range Not Satisfiable', {
          status: 416,
          headers: { 'Content-Range': `bytes */${totalSize}` },
        });
      }

      const isHead = request.method.toUpperCase() === 'HEAD';
      if (range) {
        const chunkLen = range.end - range.start + 1;
        const headers = {
          'Content-Type': contentType,
          'Content-Length': String(chunkLen),
          'Content-Range': `bytes ${range.start}-${range.end}/${totalSize}`,
          'Accept-Ranges': 'bytes',
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'no-store',
        };
        if (isHead) return new Response(null, { status: 206, headers });
        const stream = createReadStream(filePath, { start: range.start, end: range.end });
        const webStream = Readable.toWeb(stream) as ReadableStream<Uint8Array>;
        return new Response(webStream, { status: 206, headers });
      }

      const headers = {
        'Content-Type': contentType,
        'Content-Length': String(totalSize),
        'Accept-Ranges': 'bytes',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      };
      if (isHead) return new Response(null, { status: 200, headers });
      const stream = createReadStream(filePath);
      const webStream = Readable.toWeb(stream) as ReadableStream<Uint8Array>;
      return new Response(webStream, { status: 200, headers });
    } catch {
      return new Response('Not Found', { status: 404 });
    }
  });
}
