import { tr, uiLocale } from './i18n';
import { execFile, spawn } from 'child_process';
import { randomBytes } from 'crypto';
import { lookup as dnsLookup } from 'dns/promises';
import { nativeImage, net } from 'electron';
import { existsSync, statSync } from 'fs';
import { copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, unlink, writeFile } from 'fs/promises';
import { isIP } from 'net';
import * as os from 'os';
import * as path from 'path';
import { buildCliEnv } from './cli-runtime';
import { terminateChildProcess, trackActiveCliProcess } from './codex-cli';
import { normalizeStyleId, sanitizeSvgContent, styleDir } from './ppt-styles';
import {
  detectCodexCli,
  imageGenApiKey,
  imageGenSettings,
  isDashScopeUrl,
} from './settings';
import { ImageGenProvider, ImageGenSettings, PptStyleId } from './types';

export const MAX_REMOTE_IMAGE_BYTES = 25 * 1024 * 1024;
const MAX_IMAGE_REDIRECTS = 5;

function isPrivateIpv4Octets(a: number, b: number, c: number, d: number): boolean {
  if ([a, b, c, d].some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  if (a === 0 || a === 10 || a === 127) return true; // 0.0.0.0/8, 10.0.0.0/8, 127.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmark
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function isBlockedIpHost(host: string): boolean {
  const family = isIP(host);
  if (family === 4) {
    const parts = host.split('.').map(Number);
    return parts.length !== 4 || isPrivateIpv4Octets(parts[0], parts[1], parts[2], parts[3]);
  }
  if (family === 6) {
    const lower = host.toLowerCase();
    if (lower === '::' || lower === '::1') return true;
    // IPv4-mapped IPv6 in dotted-quad form (::ffff:127.0.0.1)
    const dottedMatch = lower.match(/^::ffff:(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
    if (dottedMatch) {
      return isPrivateIpv4Octets(
        Number(dottedMatch[1]),
        Number(dottedMatch[2]),
        Number(dottedMatch[3]),
        Number(dottedMatch[4]),
      );
    }
    // IPv4-mapped IPv6 in canonical hex form (::ffff:7f00:1 from WHATWG URL parser)
    const hexMappedMatch = lower.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (hexMappedMatch) {
      const hi = parseInt(hexMappedMatch[1], 16);
      const lo = parseInt(hexMappedMatch[2], 16);
      return isPrivateIpv4Octets((hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff);
    }
    const firstHextet = parseInt(lower.split(':')[0] || '0', 16);
    // ULA fc00::/7, link-local fe80::/10, multicast ff00::/8
    if ((firstHextet & 0xfe00) === 0xfc00) return true;
    if ((firstHextet & 0xffc0) === 0xfe80) return true;
    if ((firstHextet & 0xff00) === 0xff00) return true;
  }
  return false;
}

export type DnsLookupFn = (hostname: string) => Promise<Array<{ address: string; family?: number }>>;

const defaultDnsLookup: DnsLookupFn = async (hostname) => {
  const res = await dnsLookup(hostname, { all: true, verbatim: true });
  return Array.isArray(res) ? res : [res];
};

function isLoopbackHost(host: string): boolean {
  const lower = host.replace(/^\[|\]$/g, '').toLowerCase();
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '::1';
}

export function validateImageGenBaseUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL((rawUrl || '').trim());
  } catch {
    throw new Error(tr('配图服务 Base URL 格式无效'));
  }
  if (parsed.username || parsed.password) {
    throw new Error(tr('拒绝包含内嵌凭据的配图服务 Base URL'));
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) {
    throw new Error(tr('配图服务 Base URL 缺少主机名'));
  }
  const loopback = isLoopbackHost(host);
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
    throw new Error(tr('配图服务 Base URL 必须使用 HTTPS（本机地址除外，当前为 {0}）', parsed.protocol));
  }
  if (!loopback && (host.endsWith('.local') || host.endsWith('.internal') || isBlockedIpHost(host))) {
    throw new Error(tr('拒绝访问本机或内网配图服务地址（{0}）', host));
  }
  return parsed;
}

export async function assertHostnameResolvesPublic(
  hostname: string,
  lookupImpl: DnsLookupFn = defaultDnsLookup,
): Promise<void> {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (isIP(host)) {
    if (isBlockedIpHost(host)) {
      throw new Error(tr('拒绝下载指向本机或内网地址的图片链接（{0}）', host));
    }
    return;
  }
  let records: Array<{ address: string; family?: number }>;
  try {
    records = await lookupImpl(host);
  } catch {
    throw new Error(tr('无法解析图片主机地址（{0}）', host));
  }
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error(tr('无法解析图片主机地址（{0}）', host));
  }
  for (const rec of records) {
    const addr = String(rec?.address || '').replace(/^\[|\]$/g, '').toLowerCase();
    if (!addr || isBlockedIpHost(addr)) {
      throw new Error(tr('拒绝下载解析到本机或内网地址的图片链接（{0} -> {1}）', host, addr || 'unknown'));
    }
  }
}

export function validateSafeRemoteImageUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(tr('生成图片返回了无效的 URL'));
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(tr('拒绝下载非 HTTPS 图片链接（{0}）', parsed.protocol));
  }
  if (parsed.username || parsed.password) {
    throw new Error(tr('拒绝下载包含内嵌凭据的图片链接'));
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    isBlockedIpHost(host)
  ) {
    throw new Error(tr('拒绝下载指向本机或内网地址的图片链接（{0}）', host || 'unknown'));
  }
  return parsed;
}

export function decodeBoundedBase64Image(b64: string, maxBytes = MAX_REMOTE_IMAGE_BYTES): Buffer {
  const clean = String(b64 ?? '').replace(/\s+/g, '');
  if (!clean) {
    throw new Error(tr('配图接口返回的图片数据为空'));
  }
  const estimatedBytes = Math.ceil((clean.length * 3) / 4);
  if (estimatedBytes > maxBytes + 3) {
    throw new Error(tr('生成图片体积超过 {0} MB 上限', Math.round(maxBytes / 1048576)));
  }
  const buf = Buffer.from(clean, 'base64');
  if (buf.length > maxBytes) {
    throw new Error(tr('生成图片体积超过 {0} MB 上限', Math.round(maxBytes / 1048576)));
  }
  return buf;
}

export async function fetchBoundedImageBuffer(
  rawUrl: string,
  signal?: AbortSignal,
  maxBytes = MAX_REMOTE_IMAGE_BYTES,
  fetchImpl: (input: string, init?: RequestInit) => Promise<Response> = (input, init) =>
    net.fetch(input, init as Parameters<typeof net.fetch>[1]),
  lookupImpl: DnsLookupFn = defaultDnsLookup,
): Promise<Buffer> {
  let currentUrl = rawUrl;
  let res: Response | null = null;

  for (let redirects = 0; redirects <= MAX_IMAGE_REDIRECTS; redirects++) {
    const safeUrl = validateSafeRemoteImageUrl(currentUrl);
    await assertHostnameResolvesPublic(safeUrl.hostname, lookupImpl);
    res = await fetchImpl(safeUrl.toString(), {
      redirect: 'manual',
      signal: combineTimeoutSignal(signal, 60_000),
    });

    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel?.().catch(() => {});
      const loc = res.headers.get('location');
      if (!loc) {
        throw new Error(tr('下载生成图片重定向缺少 Location（{0}）', res.status));
      }
      if (redirects === MAX_IMAGE_REDIRECTS) {
        throw new Error(tr('下载生成图片重定向次数过多'));
      }
      currentUrl = new URL(loc, safeUrl).toString();
      continue;
    }
    break;
  }

  if (!res || !res.ok) {
    throw new Error(tr('下载生成图片失败（{0}）', res?.status ?? 'unknown'));
  }

  const contentLengthHeader = res.headers.get('content-length');
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel?.().catch(() => {});
      throw new Error(tr('生成图片体积超过 {0} MB 上限', Math.round(maxBytes / 1048576)));
    }
  }

  if (!res.body || typeof res.body.getReader !== 'function') {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) {
      throw new Error(tr('生成图片体积超过 {0} MB 上限', Math.round(maxBytes / 1048576)));
    }
    return buf;
  }

  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(tr('生成图片体积超过 {0} MB 上限', Math.round(maxBytes / 1048576)));
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

const STYLE_REF_ASSET: Record<PptStyleId, string> = {
  'cobalt-white': 'tpl-cover-img-rlwa.jpg',
  'obsidian-editorial': 'tpl-cover-img-e0co.jpg',
  'teal-paper': 'tpl-cover-img-77ls.jpg',
  'ink-grid': 'tpl-cover-img-kcco.jpg',
  'violet-pioneer': 'cover-hero-1x71-b453.jpg',
  'vitality-green': 'tpl-cover-img-hd91-c3be.jpg',
  'soft-glow-editorial': 'tpl-layout-01-bg-x53z-f972.jpg',
  'cobalt-risograph': 'tpl-editorial-intro-editorial-intro-img-r07x-a2b3.jpg',
};

export function defaultStyleRefImage(styleId?: PptStyleId): string | undefined {
  if (!styleId) return undefined;
  const canonical = normalizeStyleId(styleId);
  const asset = STYLE_REF_ASSET[canonical];
  if (!asset) return undefined;
  const p = path.join(styleDir(canonical), 'assets', asset);
  return existsSync(p) ? p : undefined;
}

function execCmd(cmd: string, args: string[], timeoutMs = 20_000, env?: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      cmd,
      args,
      { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, ...(env ? { env } : {}) },
      (err, stdout, stderr) => {
        if (err) reject(new Error((stderr || stdout || err.message).trim()));
        else resolve(stdout);
      },
    );
  });
}

export interface NativeImageInstance {
  isEmpty: () => boolean;
  getSize: () => { width: number; height: number };
  crop: (rect: { x: number; y: number; width: number; height: number }) => NativeImageInstance;
  resize: (opts: { width?: number; height?: number }) => NativeImageInstance;
  toJPEG: (quality: number) => Buffer;
  toPNG: () => Buffer;
}

export interface NativeImageAdapter {
  createFromPath: (imgPath: string) => NativeImageInstance;
}

export interface ImageProcessingDeps {
  hasSips?: () => boolean;
  nativeImage?: NativeImageAdapter | null;
}

export function hasSips(): boolean {
  return process.platform === 'darwin' && existsSync('/usr/bin/sips');
}

function resolveNativeImage(deps?: ImageProcessingDeps): NativeImageAdapter | null {
  const candidate = deps && 'nativeImage' in deps ? deps.nativeImage : (nativeImage as unknown as NativeImageAdapter | undefined);
  return candidate && typeof candidate.createFromPath === 'function' ? candidate : null;
}

export async function getImagePixelSize(
  imgPath: string,
  deps?: ImageProcessingDeps,
): Promise<{ w: number; h: number } | null> {
  const useSips = deps?.hasSips ? deps.hasSips() : hasSips();
  if (useSips) {
    try {
      const out = await execCmd('/usr/bin/sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', imgPath]);
      const w = out.match(/pixelWidth:\s*(\d+)/);
      const h = out.match(/pixelHeight:\s*(\d+)/);
      if (w && h) return { w: Number(w[1]), h: Number(h[1]) };
    } catch {}
  }
  const ni = resolveNativeImage(deps);
  if (ni) {
    try {
      const img = ni.createFromPath(imgPath);
      if (!img.isEmpty()) {
        const sz = img.getSize();
        if (sz.width > 0 && sz.height > 0) return { w: sz.width, h: sz.height };
      }
    } catch {}
  }
  return null;
}

function computeCenterCrop(size: { w: number; h: number } | null, ratio?: number): { w: number; h: number } | null {
  if (!size || !ratio || ratio <= 0) return null;
  const cur = size.w / size.h;
  if (cur > ratio * 1.03) return { w: Math.max(1, Math.round(size.h * ratio)), h: size.h };
  if (cur < ratio / 1.03) return { w: size.w, h: Math.max(1, Math.round(size.w / ratio)) };
  return null;
}

export function aspectHintForRatio(ratio?: number): string {
  if (!ratio || ratio <= 0) return '';
  let shape = 'square (1:1)';
  let canvas = 1.0;
  if (ratio > 1.15) {
    shape = 'landscape (3:2)';
    canvas = 1.5;
  } else if (ratio < 0.87) {
    shape = 'portrait (2:3)';
    canvas = 2 / 3;
  }
  const kept = Math.min(canvas, ratio) / Math.max(canvas, ratio);
  if (kept > 0.95) return `\n\nCanvas: generate a ${shape} image.`;
  const band =
    ratio > canvas
      ? 'horizontal band (the top and bottom will be trimmed)'
      : 'vertical band (the left and right will be trimmed)';
  const outside = kept < 0.75 ? 'leave only plain background outside it' : 'anything outside it may be cut off';
  return `\n\nCanvas: generate a ${shape} image. It will then be centre-cropped to about ${ratio.toFixed(2)}:1 (width:height), so keep every important object inside the central ${Math.round(kept * 100)}% ${band}; ${outside}.`;
}

function combineTimeoutSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!signal) return timeout;
  return AbortSignal.any([signal, timeout]);
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise((r) => setTimeout(r, ms));
  if (signal.aborted) return Promise.reject(new Error(tr('已停止生图')));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error(tr('已停止生图')));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export async function fetchWithTransientRetry(
  requestFn: () => Promise<Response>,
  opts?: { signal?: AbortSignal; maxAttempts?: number; baseDelayMs?: number; sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void> },
): Promise<Response> {
  const maxAttempts = Math.max(1, opts?.maxAttempts ?? 3);
  const baseDelayMs = opts?.baseDelayMs ?? 800;
  const sleep = opts?.sleepFn ?? sleepAbortable;

  let lastRes: Response | null = null;
  let lastErr: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (opts?.signal?.aborted) throw new Error(tr('已停止生图'));
    try {
      const res = await requestFn();
      const isTransient = res.status === 429 || (res.status >= 500 && res.status <= 599);
      if (!isTransient || attempt === maxAttempts) {
        return res;
      }
      lastRes = res;
      const retryAfterRaw = res.headers.get('retry-after');
      await res.body?.cancel?.().catch(() => {});
      let delayMs = baseDelayMs * Math.pow(2, attempt - 1);
      if (retryAfterRaw) {
        const secs = Number(retryAfterRaw);
        if (Number.isFinite(secs) && secs > 0) {
          delayMs = Math.min(8_000, Math.round(secs * 1000));
        }
      }
      await sleep(Math.min(8_000, delayMs), opts?.signal);
    } catch (err) {
      lastErr = err;
      if (opts?.signal?.aborted || attempt === maxAttempts) {
        throw err;
      }
      await sleep(Math.min(8_000, baseDelayMs * Math.pow(2, attempt - 1)), opts?.signal);
    }
  }
  if (lastRes) return lastRes;
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr ?? tr('生图请求失败')));
}

async function centerCropAndSaveWithNativeImage(
  srcImagePath: string,
  tmpOut: string,
  isJpg: boolean,
  crop: { w: number; h: number } | null,
  size: { w: number; h: number } | null,
  deps?: ImageProcessingDeps,
): Promise<boolean> {
  if (!isJpg && !crop) return false;
  const ni = resolveNativeImage(deps);
  if (!ni) return false;
  let img = ni.createFromPath(srcImagePath);
  if (img.isEmpty()) return false;
  const curSize = size ?? (() => {
    const s = img.getSize();
    return s.width > 0 && s.height > 0 ? { w: s.width, h: s.height } : null;
  })();
  if (crop && curSize) {
    const x = Math.max(0, Math.floor((curSize.w - crop.w) / 2));
    const y = Math.max(0, Math.floor((curSize.h - crop.h) / 2));
    img = img.crop({
      x,
      y,
      width: Math.min(crop.w, curSize.w - x),
      height: Math.min(crop.h, curSize.h - y),
    });
  }
  if (isJpg) {
    const afterCrop = img.getSize();
    const maxDim = Math.max(afterCrop.width, afterCrop.height);
    if (maxDim > 1600) {
      const scale = 1600 / maxDim;
      img = img.resize({
        width: Math.max(1, Math.round(afterCrop.width * scale)),
        height: Math.max(1, Math.round(afterCrop.height * scale)),
      });
    }
    await writeFile(tmpOut, img.toJPEG(88));
  } else {
    await writeFile(tmpOut, img.toPNG());
  }
  return true;
}

export async function centerCropAndSave(
  srcImagePath: string,
  outPath: string,
  cropRatio?: number,
  deps?: ImageProcessingDeps,
): Promise<void> {
  await mkdir(path.dirname(outPath), { recursive: true });
  const isJpg = /\.jpe?g$/i.test(outPath);
  const useSips = deps?.hasSips ? deps.hasSips() : hasSips();
  const size = await getImagePixelSize(srcImagePath, deps);
  const crop = computeCenterCrop(size, cropRatio);

  const uniq = `${process.pid}-${randomBytes(4).toString('hex')}`;
  let working = srcImagePath;
  const tmpCrop = `${outPath}.${uniq}.crop.png`;
  const tmpOut = `${outPath}.${uniq}.tmp${isJpg ? '.jpg' : path.extname(outPath)}`;
  try {
    if (useSips) {
      if (crop) {
        await execCmd('/usr/bin/sips', ['-c', String(crop.h), String(crop.w), srcImagePath, '--out', tmpCrop]);
        working = tmpCrop;
      }
      if (isJpg) {
        await execCmd('/usr/bin/sips', [
          '-Z',
          '1600',
          '-s',
          'format',
          'jpeg',
          '-s',
          'formatOptions',
          '86',
          working,
          '--out',
          tmpOut,
        ]);
      } else {
        await copyFile(working, tmpOut);
      }
    } else {
      const handled = await centerCropAndSaveWithNativeImage(srcImagePath, tmpOut, isJpg, crop, size, deps);
      if (!handled) {
        await copyFile(srcImagePath, tmpOut);
      }
    }
    await rename(tmpOut, outPath);
  } catch (err) {
    await unlink(tmpOut).catch(() => {});
    throw err;
  } finally {
    if (crop) {
      await unlink(tmpCrop).catch(() => {});
    }
  }
}

export async function copyLocalImageToAsset(
  srcFilePath: string,
  outPath: string,
  deps?: ImageProcessingDeps,
): Promise<void> {
  const info = await stat(srcFilePath);
  if (!info.isFile()) {
    throw new Error(tr('所选图片不是有效文件'));
  }
  if (info.size > MAX_REMOTE_IMAGE_BYTES) {
    throw new Error(tr('图片文件超过 {0} MB 上限', Math.round(MAX_REMOTE_IMAGE_BYTES / 1048576)));
  }
  await mkdir(path.dirname(outPath), { recursive: true });
  const ext = path.extname(srcFilePath).toLowerCase();
  if (ext === '.svg') {
    const rawSvg = await readFile(srcFilePath, 'utf8');
    const safeSvg = sanitizeSvgContent(rawSvg);
    const tmpSvg = `${outPath}.${process.pid}-${randomBytes(4).toString('hex')}.tmp.svg`;
    try {
      await writeFile(tmpSvg, safeSvg, 'utf8');
      await rename(tmpSvg, outPath);
    } catch (err) {
      await unlink(tmpSvg).catch(() => {});
      throw err;
    }
    return;
  }
  if (
    ext === '.png' ||
    ext === '.webp' ||
    ext === '.jpg' ||
    ext === '.jpeg' ||
    ext === '.gif' ||
    ext === '.avif'
  ) {
    const tmpCopy = `${outPath}.${process.pid}-${randomBytes(4).toString('hex')}.tmp${ext}`;
    try {
      await copyFile(srcFilePath, tmpCopy);
      await rename(tmpCopy, outPath);
    } catch (err) {
      await unlink(tmpCopy).catch(() => {});
      throw err;
    }
    return;
  }
  const useSips = deps?.hasSips ? deps.hasSips() : hasSips();
  const ni = resolveNativeImage(deps);
  const tmpOut = `${outPath}.${process.pid}-${randomBytes(4).toString('hex')}.tmp.jpg`;
  try {
    if (useSips) {
      await execCmd('/usr/bin/sips', ['-Z', '1920', '-s', 'format', 'jpeg', '-s', 'formatOptions', '88', srcFilePath, '--out', tmpOut]);
    } else if (ni) {
      let img = ni.createFromPath(srcFilePath);
      if (img.isEmpty()) throw new Error(tr('无法解码所选图片格式'));
      const sz = img.getSize();
      const maxDim = Math.max(sz.width, sz.height);
      if (maxDim > 1920) {
        const scale = 1920 / maxDim;
        img = img.resize({
          width: Math.max(1, Math.round(sz.width * scale)),
          height: Math.max(1, Math.round(sz.height * scale)),
        });
      }
      await writeFile(tmpOut, img.toJPEG(88));
    } else {
      throw new Error(tr('当前平台缺少图片转码工具，请转换为 PNG / JPG / WebP 后再上传'));
    }
    await rename(tmpOut, outPath);
  } catch (err) {
    await unlink(tmpOut).catch(() => {});
    throw err;
  }
}

export const MAX_REFERENCE_STYLE_IMAGES = 2;
const REFERENCE_BITMAP_MIMES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

/**
 * Filters candidate reference image paths to at most `maxCount` (default 2) existing local raster bitmaps.
 * Explicitly skips missing files, directories, and `.svg` files (which image-gen APIs reject or mishandle).
 */
export function resolveValidReferenceBitmaps(
  paths?: string[],
  maxCount = MAX_REFERENCE_STYLE_IMAGES,
): string[] {
  if (!Array.isArray(paths) || paths.length === 0 || maxCount <= 0) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of paths) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const ext = path.extname(trimmed).toLowerCase();
    if (!REFERENCE_BITMAP_MIMES[ext]) continue; // skips .svg and non-bitmap formats
    const abs = path.resolve(trimmed);
    if (seen.has(abs)) continue;
    try {
      const st = statSync(abs);
      if (!st.isFile() || st.size <= 0 || st.size > MAX_REMOTE_IMAGE_BYTES) continue;
    } catch {
      continue;
    }
    seen.add(abs);
    out.push(abs);
    if (out.length >= maxCount) break;
  }
  return out;
}

export function buildReferenceStylePromptAddendum(refCount: number): string {
  if (refCount <= 0) return '';
  return `\n视觉参考约束：已附加 ${refCount} 张品牌/素材参考图，请仅参考其视觉风格、品牌色调与构图氛围，不要直接生硬拼贴或照搬原图物体。`;
}

export function buildCodexSlotImageArgs(
  prompt: string,
  styleId: PptStyleId | undefined,
  cropRatio?: number,
  referenceAssetPaths?: string[],
): string[] {
  const styleRef = defaultStyleRefImage(styleId);
  const validRefs = resolveValidReferenceBitmaps(referenceAssetPaths, MAX_REFERENCE_STYLE_IMAGES);
  const allRefs: string[] = [];
  const seen = new Set<string>();
  for (const p of [...(styleRef ? [styleRef] : []), ...validRefs]) {
    const abs = path.resolve(p);
    if (seen.has(abs)) continue;
    seen.add(abs);
    allRefs.push(abs);
  }

  const refGuidance =
    validRefs.length > 0
      ? ' Reference images are attached solely as visual style, brand palette, and mood inspiration—do NOT collage or copy literal objects/text from them.'
      : '';
  const instruction =
    'Use the built-in `image_gen` tool immediately to generate ONE image for the following prompt. ' +
    'Do NOT run any shell commands, do NOT read or search any files, and do NOT modify the prompt\'s color palette or style requirements.' +
    refGuidance +
    ' After `image_gen` succeeds, reply only with the generated image path.\n\n' +
    `Prompt:\n${prompt}${aspectHintForRatio(cropRatio)}`;

  const args = [
    'exec',
    '--skip-git-repo-check',
    '--ephemeral',
    '--enable',
    'image_generation',
    '-s',
    'read-only',
    '--json',
  ];
  for (const refImg of allRefs) {
    args.push('-i', refImg);
  }
  args.push('--', instruction);
  return args;
}

export async function buildGeminiSlotImageParts(
  fullPrompt: string,
  styleId?: PptStyleId,
  referenceAssetPaths?: string[],
): Promise<Record<string, unknown>[]> {
  const parts: Record<string, unknown>[] = [];
  const styleRef = defaultStyleRefImage(styleId);
  const validRefs = resolveValidReferenceBitmaps(referenceAssetPaths, MAX_REFERENCE_STYLE_IMAGES);

  if (styleRef) {
    const refBuf = await readFile(styleRef).catch(() => null);
    if (refBuf && refBuf.length > 0) {
      parts.push({
        text: '请参考这张同系列配图的材质、色调与留白风格（只借鉴视觉画风，不要照搬其中物体）：',
      });
      parts.push({
        inlineData: { mimeType: 'image/jpeg', data: refBuf.toString('base64') },
      });
    }
  }

  const loadedBrandRefs: Array<{ mimeType: string; data: string }> = [];
  for (const refPath of validRefs) {
    if (styleRef && path.resolve(refPath) === path.resolve(styleRef)) continue;
    const ext = path.extname(refPath).toLowerCase();
    const mimeType = REFERENCE_BITMAP_MIMES[ext];
    if (!mimeType) continue;
    const buf = await readFile(refPath).catch(() => null);
    if (!buf || buf.length === 0 || buf.length > 8 * 1024 * 1024) continue;
    loadedBrandRefs.push({ mimeType, data: buf.toString('base64') });
  }

  if (loadedBrandRefs.length > 0) {
    parts.push({
      text: '请参考以下品牌/素材参考图的视觉风格、品牌色调与构图氛围（仅作风格借鉴，不要直接生硬拼贴或照搬原图主体）：',
    });
    for (const ref of loadedBrandRefs) {
      parts.push({ inlineData: ref });
    }
  }

  parts.push({ text: fullPrompt });
  return parts;
}

export interface GenerateSlotImageParams {
  prompt: string;
  styleId?: PptStyleId;
  outPath: string;
  cropRatio?: number;
  referenceAssetPaths?: string[];
  signal?: AbortSignal;
  /** Optional fetch override for deterministic unit testing. */
  fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
  /** Optional provider/key override for deterministic unit testing without Electron userData. */
  imageGenOverride?: Partial<ImageGenSettings> & { apiKey?: string };
}

export async function generateSlotImage(params: GenerateSlotImageParams): Promise<void> {
  const baseCfg = imageGenSettings();
  const cfg: ImageGenSettings = params.imageGenOverride
    ? { ...baseCfg, ...params.imageGenOverride }
    : baseCfg;
  if (cfg.provider === 'off') {
    throw new Error(tr('当前已在设置中关闭 AI 生图通道，请上传本地图片或前往「设置 → 模型与服务」开启配图通道'));
  }
  const validRefs = resolveValidReferenceBitmaps(params.referenceAssetPaths, MAX_REFERENCE_STYLE_IMAGES);
  const cleanPrompt =
    `${params.prompt.trim()}\n硬性要求：画面中严禁出现任何中英文文字、字母、数字水印或 Logo。` +
    buildReferenceStylePromptAddendum(validRefs.length);
  if (cfg.provider === 'codex') {
    await generateViaCodexCli(cleanPrompt, params.styleId, params.outPath, params.cropRatio, validRefs, params.signal);
    return;
  }
  if (cfg.provider === 'gemini') {
    await generateViaGemini(
      cleanPrompt,
      params.styleId,
      params.outPath,
      params.cropRatio,
      validRefs,
      params.signal,
      params.fetchImpl,
      params.imageGenOverride,
    );
    return;
  }
  await generateViaOpenAiOrDashScope(
    cleanPrompt,
    params.outPath,
    params.cropRatio,
    params.signal,
    params.fetchImpl,
    params.imageGenOverride,
  );
}

// ── Channel 1: Local Codex CLI (GPT-image-2.6) ─────────────────────────────────

async function listPngsInDir(rootDir: string): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  if (!existsSync(rootDir)) return map;

  const walk = async (dir: string) => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) await walk(full);
      else if (ent.isFile() && ent.name.toLowerCase().endsWith('.png')) {
        const st = await stat(full).catch(() => null);
        if (st) map.set(full, st.mtimeMs);
      }
    }
  };
  await walk(rootDir);
  return map;
}

function isAbsolutePngPath(p: string): boolean {
  return (p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p)) && /\.png$/i.test(p);
}

function collectPngPathsFromText(text: string, out: string[]): void {
  const push = (raw: string) => {
    const cleaned = raw.trim().replace(/^[`"']+|[`"']+$/g, '').trim();
    if (isAbsolutePngPath(cleaned) && !out.includes(cleaned)) {
      out.push(cleaned);
    }
  };

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const stripped = line.replace(/^[-*•]\s*/, '').replace(/^[`"']+|[`"']+$/g, '').trim();
    if (isAbsolutePngPath(stripped)) {
      push(stripped);
      continue;
    }
    // Extract quoted or backticked paths (preserves spaces inside path names)
    for (const m of line.matchAll(/[`"']((?:\/|[A-Za-z]:[\\/])[^`"'<>|\r\n]+?\.png)[`"']/gi)) {
      push(m[1]);
    }
    // Extract unquoted absolute paths (including spaces if terminated by .png)
    for (const m of line.matchAll(/(?:^|[\s:：=(])((?:\/|[A-Za-z]:[\\/])[^`"'<>|\r\n]+?\.png)(?=$|[\s"'`)\],;。，！])/gi)) {
      push(m[1]);
    }
  }
}

function walkJsonStrings(value: unknown, visit: (s: string) => void): void {
  if (typeof value === 'string') {
    visit(value);
  } else if (Array.isArray(value)) {
    for (const item of value) walkJsonStrings(item, visit);
  } else if (value && typeof value === 'object') {
    for (const v of Object.values(value as Record<string, unknown>)) {
      walkJsonStrings(v, visit);
    }
  }
}

export function extractPngPathsFromCodexOutput(stdout: string): string[] {
  const paths: string[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('{') || line.startsWith('[')) {
      try {
        const parsed: unknown = JSON.parse(line);
        walkJsonStrings(parsed, (s) => collectPngPathsFromText(s, paths));
        continue;
      } catch {
        // Not valid JSONL; fall through to plain-text extraction below
      }
    }
    collectPngPathsFromText(line, paths);
  }
  return paths;
}

async function generateViaCodexCli(
  prompt: string,
  styleId: PptStyleId | undefined,
  outPath: string,
  cropRatio?: number,
  referenceAssetPaths?: string[],
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) {
    throw new Error(tr('已停止生图'));
  }
  const cfg = imageGenSettings();
  const bin = detectCodexCli(cfg.codexBin);
  if (!bin) {
    throw new Error(tr('未检测到本机 codex CLI，请确认已安装 codex 或在「设置 → 模型与服务」切换为 Gemini / 百炼 API 生图'));
  }

  const workDir = await mkdtemp(path.join(os.tmpdir(), 'auro-codex-img-'));
  try {
    if (signal?.aborted) {
      throw new Error(tr('已停止生图'));
    }
    const startedAt = Date.now();
    const args = buildCodexSlotImageArgs(prompt, styleId, cropRatio, referenceAssetPaths);

    const { stdout, stderr, code } = await new Promise<{ stdout: string; stderr: string; code: number | null }>(
      (resolve, reject) => {
        if (signal?.aborted) {
          reject(new Error(tr('已停止生图')));
          return;
        }
        const child = spawn(bin, args, {
          cwd: workDir,
          env: { ...buildCliEnv(bin), TMPDIR: workDir, TMP: workDir, TEMP: workDir },
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
        });
        trackActiveCliProcess(child);
        child.stdout?.setEncoding('utf8');
        child.stderr?.setEncoding('utf8');
        let out = '';
        let err = '';
        let settled = false;

        const cleanup = () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
        };

        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          terminateChildProcess(child);
          reject(new Error(tr('Codex CLI 生图超时（超过 240 秒）')));
        }, 240_000);

        const onAbort = () => {
          if (settled) return;
          settled = true;
          cleanup();
          terminateChildProcess(child);
          reject(new Error(tr('已停止生图')));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        if (signal?.aborted) {
          onAbort();
          return;
        }

        const MAX_CODEX_LOG_CHARS = 2 * 1024 * 1024;
        child.stdout?.on('data', (d: string) => {
          out += d;
          if (out.length > MAX_CODEX_LOG_CHARS) out = out.slice(-MAX_CODEX_LOG_CHARS);
        });
        child.stderr?.on('data', (d: string) => {
          err += d;
          if (err.length > 256_000) err = err.slice(-256_000);
        });
        child.on('error', (e) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(e);
        });
        child.on('close', (exitCode) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve({ stdout: out, stderr: err, code: exitCode });
        });
      },
    );

    const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
    const codexGenDir = path.join(codexHome, 'generated_images');
    const realWorkDir = await realpath(workDir).catch(() => path.resolve(workDir));
    const allowedCodexRoots = [
      realWorkDir,
      await realpath(codexGenDir).catch(() => path.resolve(codexGenDir)),
    ];
    const isFreshPng = async (p: string): Promise<string | null> => {
      try {
        const real = await realpath(p);
        if (path.extname(real).toLowerCase() !== '.png') return null;
        const inAllowedRoot = allowedCodexRoots.some(
          (root) => real === root || real.startsWith(root.endsWith(path.sep) ? root : root + path.sep),
        );
        if (!inAllowedRoot) return null;
        const st = await stat(real);
        return st.isFile() && st.mtimeMs >= startedAt - 1000 ? real : null;
      } catch {
        return null;
      }
    };

    // Prefer explicit PNG paths emitted by THIS Codex subprocess; fall back ONLY to this call's
    // isolated mkdtemp workspace (never mtime-harvest shared `~/.codex/generated_images`).
    const candidates: string[] = [];
    for (const p of extractPngPathsFromCodexOutput(stdout)) {
      const resolved = await isFreshPng(p);
      if (resolved && !candidates.includes(resolved)) {
        candidates.push(resolved);
      }
    }

    if (candidates.length === 0) {
      const workPngs = await listPngsInDir(realWorkDir);
      const fresh = [...workPngs.entries()]
        .filter(([, mtime]) => mtime >= startedAt - 1000)
        .sort((a, b) => a[1] - b[1])
        .map(([p]) => p);
      candidates.push(...fresh);
    }

    if (candidates.length === 0) {
      const tail = (stderr || stdout).trim().slice(-400);
      const suffix = tail ? (uiLocale() === 'en' ? `: ${tail}` : `：${tail}`) : '';
      throw new Error(tr('Codex CLI 未返回生成图片（退出码 {0}）{1}', code, suffix));
    }

    await centerCropAndSave(candidates[candidates.length - 1], outPath, cropRatio);
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

// ── Channel 2: Google Gemini Image Generation ──────────────────────────────────

async function generateViaGemini(
  prompt: string,
  styleId: PptStyleId | undefined,
  outPath: string,
  cropRatio?: number,
  referenceAssetPaths?: string[],
  signal?: AbortSignal,
  fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>,
  override?: Partial<ImageGenSettings> & { apiKey?: string },
): Promise<void> {
  const cfg = { ...imageGenSettings(), ...override };
  const key = override?.apiKey?.trim() || imageGenApiKey(cfg);
  if (!key) {
    throw new Error(tr('尚未配置 Gemini API Key，请前往「设置 → 模型与服务」填写'));
  }
  const model = cfg.geminiModel.trim() || 'gemini-2.5-flash-image';
  const fullPrompt = `${prompt}${aspectHintForRatio(cropRatio)}`;
  const doFetch: (input: string, init?: RequestInit) => Promise<Response> =
    fetchImpl ?? ((input, init) => net.fetch(input, init as Parameters<typeof net.fetch>[1]));

  let imgBytes: Buffer | null = null;

  if (/^imagen-/i.test(model)) {
    const aspectRatio = !cropRatio ? '1:1' : cropRatio > 1.5 ? '16:9' : cropRatio > 1.15 ? '4:3' : cropRatio < 0.68 ? '9:16' : cropRatio < 0.88 ? '3:4' : '1:1';
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:predict`;
    const res = await fetchWithTransientRetry(
      () =>
        doFetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
          body: JSON.stringify({
            instances: [{ prompt: fullPrompt }],
            parameters: { sampleCount: 1, aspectRatio },
          }),
          signal: combineTimeoutSignal(signal, 120_000),
        }),
      { signal },
    );
    if (!res.ok) throw new Error(tr('Gemini Imagen 请求失败（{0}）：{1}', res.status, (await res.text()).slice(0, 200)));
    const json = (await res.json()) as { predictions?: { bytesBase64Encoded?: string }[] };
    const b64 = json.predictions?.[0]?.bytesBase64Encoded;
    if (b64) imgBytes = decodeBoundedBase64Image(b64);
  } else {
    const parts = await buildGeminiSlotImageParts(fullPrompt, styleId, referenceAssetPaths);

    const callOnce = async (reqParts: Record<string, unknown>[]) => {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
      return fetchWithTransientRetry(
        () =>
          doFetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
            body: JSON.stringify({
              contents: [{ role: 'user', parts: reqParts }],
              generationConfig: { responseModalities: ['TEXT', 'IMAGE'] },
            }),
            signal: combineTimeoutSignal(signal, 120_000),
          }),
        { signal },
      );
    };

    let res = await callOnce(parts);
    if ((res.status === 400 || res.status === 422) && parts.length > 1) {
      await res.body?.cancel?.().catch(() => {});
      res = await callOnce([{ text: fullPrompt }]);
    }
    if (!res.ok) {
      throw new Error(tr('Gemini 生图请求失败（{0}）：{1}', res.status, (await res.text()).slice(0, 220)));
    }
    const json = (await res.json()) as {
      candidates?: { content?: { parts?: { inlineData?: { data?: string } }[] } }[];
    };
    const inline = json.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data)?.inlineData?.data;
    if (inline) imgBytes = decodeBoundedBase64Image(inline);
  }

  if (!imgBytes) {
    throw new Error(tr('Gemini 模型（{0}）未返回图片数据，请确认所选模型支持图像生成（如 gemini-2.5-flash-image）', model));
  }

  const tmpPng = path.join(os.tmpdir(), `studio-gemini-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.png`);
  try {
    await writeFile(tmpPng, imgBytes);
    await centerCropAndSave(tmpPng, outPath, cropRatio);
  } finally {
    await unlink(tmpPng).catch(() => {});
  }
}

// ── Channel 3: OpenAI /images/generations & Alibaba Cloud DashScope Bailian ────

async function generateViaOpenAiOrDashScope(
  prompt: string,
  outPath: string,
  cropRatio?: number,
  signal?: AbortSignal,
  fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>,
  override?: Partial<ImageGenSettings> & { apiKey?: string },
): Promise<void> {
  const cfg = { ...imageGenSettings(), ...override };
  const baseUrl = validateImageGenBaseUrl(cfg.openaiBaseUrl).toString().replace(/\/+$/, '');
  const key = override?.apiKey?.trim() || imageGenApiKey(cfg);
  const model = cfg.openaiModel.trim();
  const doFetch: (input: string, init?: RequestInit) => Promise<Response> =
    fetchImpl ?? ((input, init) => net.fetch(input, init as Parameters<typeof net.fetch>[1]));

  if (!key) {
    throw new Error(tr('尚未配置配图服务 API Key，请前往「设置 → 模型与服务」填写'));
  }

  const tmpImg = path.join(os.tmpdir(), `studio-img-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.png`);
  try {
    if (isDashScopeUrl(baseUrl)) {
      const imgUrl = await generateDashScopeImageUrl(baseUrl, key, model, prompt, cropRatio, signal);
      const buf = await fetchBoundedImageBuffer(imgUrl, signal);
      await writeFile(tmpImg, buf);
    } else {
      const size = !cropRatio ? '1024x1024' : cropRatio > 1.18 ? '1536x1024' : cropRatio < 0.85 ? '1024x1536' : '1024x1024';
      const requestOpenAi = (reqSize: string) =>
        fetchWithTransientRetry(
          () =>
            doFetch(`${baseUrl}/images/generations`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${key}`,
              },
              body: JSON.stringify({
                model,
                prompt: `${prompt}${aspectHintForRatio(cropRatio)}`,
                n: 1,
                size: reqSize,
              }),
              signal: combineTimeoutSignal(signal, 120_000),
            }),
          { signal },
        );
      const res = await requestOpenAi(size);
      if (!res.ok) {
        // Only retry with universal 1024x1024 if custom size was rejected with 400/422
        let retry = res;
        if ((res.status === 400 || res.status === 422) && size !== '1024x1024') {
          await res.body?.cancel?.().catch(() => {});
          retry = await requestOpenAi('1024x1024');
        }
        if (!retry.ok) {
          throw new Error(tr('配图接口返回错误（{0}）：{1}', retry.status, (await retry.text()).slice(0, 220)));
        }
        await saveOpenAiImageResponse(retry, tmpImg, signal);
      } else {
        await saveOpenAiImageResponse(res, tmpImg, signal);
      }
    }

    await centerCropAndSave(tmpImg, outPath, cropRatio);
  } finally {
    await unlink(tmpImg).catch(() => {});
  }
}

async function saveOpenAiImageResponse(res: Response, tmpImg: string, signal?: AbortSignal): Promise<void> {
  const json = (await res.json()) as { data?: { b64_json?: string; url?: string }[] };
  const item = json.data?.[0];
  if (item?.b64_json) {
    await writeFile(tmpImg, decodeBoundedBase64Image(item.b64_json));
    return;
  }
  if (item?.url) {
    const buf = await fetchBoundedImageBuffer(item.url, signal);
    await writeFile(tmpImg, buf);
    return;
  }
  throw new Error(tr('配图接口未返回有效的图片数据'));
}

async function generateDashScopeImageUrl(
  baseUrl: string,
  key: string,
  model: string,
  prompt: string,
  cropRatio?: number,
  signal?: AbortSignal,
): Promise<string> {
  const origin = new URL(baseUrl).origin;
  const size = !cropRatio ? '1024*1024' : cropRatio > 1.2 ? '1280*720' : cropRatio < 0.85 ? '720*1280' : '1024*1024';

  // qwen-image* uses synchronous multimodal-generation endpoint
  if (/^qwen-image/i.test(model)) {
    const res = await net.fetch(`${origin}/api/v1/services/aigc/multimodal-generation/generation`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model,
        input: { messages: [{ role: 'user', content: [{ text: prompt }] }] },
        parameters: { size, watermark: false },
      }),
      signal: combineTimeoutSignal(signal, 120_000),
    });
    if (!res.ok) throw new Error(tr('百炼配图请求失败（{0}）：{1}', res.status, (await res.text()).slice(0, 220)));
    const json = (await res.json()) as {
      output?: { choices?: { message?: { content?: { image?: string }[] } }[] };
    };
    const imgUrl = json.output?.choices?.[0]?.message?.content?.find((c) => c.image)?.image;
    if (!imgUrl) throw new Error(tr('百炼 qwen-image 未返回图片 URL'));
    return imgUrl;
  }

  // wanx* uses async task submission + polling
  const submit = await net.fetch(`${origin}/api/v1/services/aigc/text2image/image-synthesis`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${key}`,
      'X-DashScope-Async': 'enable',
    },
    body: JSON.stringify({
      model: model || 'wanx2.1-t2i-turbo',
      input: { prompt },
      parameters: { size, n: 1 },
    }),
    signal: combineTimeoutSignal(signal, 60_000),
  });
  if (!submit.ok) {
    throw new Error(tr('百炼万相提交任务失败（{0}）：{1}', submit.status, (await submit.text()).slice(0, 220)));
  }
  const subJson = (await submit.json()) as { output?: { task_id?: string } };
  const taskId = subJson.output?.task_id;
  if (!taskId) throw new Error(tr('百炼万相未返回 task_id'));

  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error(tr('已停止生图'));
    await sleepAbortable(2200, signal);
    const poll = await net.fetch(`${origin}/api/v1/tasks/${encodeURIComponent(taskId)}`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: combineTimeoutSignal(signal, 20_000),
    });
    if (!poll.ok) {
      if (poll.status >= 400 && poll.status < 500 && poll.status !== 429) {
        throw new Error(tr('百炼任务查询失败（{0}）：{1}', poll.status, (await poll.text()).slice(0, 200)));
      }
      continue;
    }
    const pj = (await poll.json()) as {
      output?: { task_status?: string; message?: string; results?: { url?: string }[] };
    };
    const st = pj.output?.task_status;
    if (st === 'SUCCEEDED') {
      const url = pj.output?.results?.[0]?.url;
      if (!url) throw new Error(tr('百炼任务成功但未返回结果 URL'));
      return url;
    }
    if (st === 'FAILED' || st === 'CANCELED') {
      throw new Error(tr('百炼生图失败：{0}', pj.output?.message || st));
    }
  }
  throw new Error(tr('百炼万相生图等待超时'));
}

// ── Connectivity Check for Settings UI ─────────────────────────────────────────

export async function testImageGenChannel(override?: {
  provider?: ImageGenProvider;
  codexBin?: string;
  geminiModel?: string;
  openaiBaseUrl?: string;
  openaiModel?: string;
  apiKey?: string;
}): Promise<{ ok: boolean; detail: string }> {
  const base = imageGenSettings();
  const provider = override?.provider ?? base.provider;
  if (provider === 'off') {
    return { ok: true, detail: tr('AI 配图已关闭（仅使用本地上传图片）') };
  }
  if (provider === 'codex') {
    const bin = detectCodexCli(override?.codexBin ?? base.codexBin);
    if (!bin) {
      throw new Error(tr('未找到本机 codex 可执行文件，请检查 PATH 或手动填写路径'));
    }
    const ver = (await execCmd(bin, ['--version'], 8000, buildCliEnv(bin))).trim();
    return { ok: true, detail: tr('已就绪：{0}（{1}）', bin, ver || 'codex') };
  }
  if (provider === 'gemini') {
    const key = override?.apiKey?.trim() || imageGenApiKey({ ...base, provider: 'gemini' });
    if (!key) throw new Error(tr('尚未配置 Gemini API Key'));
    const model = (override?.geminiModel ?? base.geminiModel).trim() || 'gemini-2.5-flash-image';
    const res = await net.fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}`,
      {
        headers: { 'x-goog-api-key': key },
        signal: AbortSignal.timeout(20_000),
      },
    );
    if (!res.ok) throw new Error(tr('模型检查未通过（{0}）：请确认模型名 {1} 与 API Key 有效', res.status, model));
    return { ok: true, detail: tr('Gemini 生图模型 {0} 连接正常', model) };
  }
  const rawBaseUrl = (override?.openaiBaseUrl ?? base.openaiBaseUrl).trim();
  const parsedBaseUrl = validateImageGenBaseUrl(rawBaseUrl);
  const baseUrl = parsedBaseUrl.toString().replace(/\/+$/, '');
  const model = (override?.openaiModel ?? base.openaiModel).trim();
  const savedOrigin = (() => {
    try {
      return new URL(base.openaiBaseUrl.trim()).origin;
    } catch {
      return '';
    }
  })();
  const sameSavedOrigin = Boolean(savedOrigin && parsedBaseUrl.origin === savedOrigin);
  const key =
    override?.apiKey?.trim() ||
    (base.provider === 'openai' && sameSavedOrigin
      ? imageGenApiKey({ ...base, provider: 'openai', openaiBaseUrl: baseUrl })
      : '');
  if (!key) throw new Error(tr('尚未配置配图服务 API Key'));
  const res = await net.fetch(`${baseUrl}/models`, {
    headers: { Authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(20_000),
  });
  await res.body?.cancel?.().catch(() => {});
  if (res.status === 401 || res.status === 403) {
    throw new Error(tr('API Key 鉴权失败（{0}）', res.status));
  }
  return { ok: true, detail: tr('配图服务已连通（{0}）', model) };
}
