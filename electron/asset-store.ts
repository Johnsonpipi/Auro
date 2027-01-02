import { tr } from './i18n';
import { execFile } from 'child_process';
import { createHash, randomBytes } from 'crypto';
import { app, nativeImage, shell } from 'electron';
import { existsSync } from 'fs';
import { copyFile, link, lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'fs/promises';
import * as path from 'path';
import { parseFragment, serialize, type DefaultTreeAdapterTypes } from 'parse5';
import {
  getXmlLocalName,
  isDarkHexColor,
  MAX_SVG_CONTENT_BYTES,
  sanitizeSvgContent,
} from './ppt-styles';
import { readImageDimensionsFromBuffer } from './studio-media-inspect';
import type {
  AssetAiSemanticMeta,
  AssetAiSource,
  AssetExt,
  AssetKind,
  AssetLockedField,
  AssetPixelMeta,
  AssetScope,
  AssetSummary,
  AssetSvgMeta,
  IconColorMode,
  LibraryAssetRecord,
  LogoVariant,
  StudioMediaVisionSummary,
} from './types';
import { isSafeWikiId } from './wiki-store';

export const ASSET_ID_RE = /^ast_[a-f0-9]{12}$/;
export const SHA256_RE = /^[a-f0-9]{64}$/;

export const MAX_ASSET_RASTER_BYTES = 20 * 1024 * 1024;
export const MAX_ASSET_SVG_BYTES = MAX_SVG_CONTENT_BYTES;
export const MAX_ASSET_DIMENSION = 12_000;
export const MAX_ASSET_PIXELS = 64_000_000;
export const THUMB_MAX_EDGE = 320;
export const THUMB_SKIP_MAX_BYTES = 64 * 1024;
export const ORPHAN_MIN_AGE_MS = 10 * 60 * 1000;

export const ALLOWED_ASSET_EXTS: ReadonlySet<AssetExt> = new Set([
  'png',
  'jpg',
  'webp',
  'gif',
  'avif',
  'svg',
]);

export const ASSET_MIME_BY_EXT: Record<AssetExt, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  avif: 'image/avif',
  svg: 'image/svg+xml',
};

export interface AssetLibraryManifest {
  version: 1;
  updatedAt: string;
  items: LibraryAssetRecord[];
}

export function isSafeAssetId(id: string): boolean {
  return typeof id === 'string' && ASSET_ID_RE.test(id);
}

export function isSafeSha256(hash: string): boolean {
  return typeof hash === 'string' && SHA256_RE.test(hash);
}

export function newAssetId(): string {
  return `ast_${randomBytes(6).toString('hex')}`;
}

export function logoVariantSlot(variant?: LogoVariant): 'light' | 'dark' {
  return variant === 'dark-bg' ? 'dark' : 'light';
}

export function assetsRootDir(): string {
  const override = process.env.ASSET_LIB_TEST_ROOT?.trim();
  if (override) return path.resolve(override);
  try {
    if (app && typeof app.getPath === 'function') {
      return path.join(app.getPath('userData'), 'assets');
    }
  } catch {
    // Non-Electron Node test environment
  }
  return path.resolve(process.cwd(), '.assets-test-fallback');
}

export function assetManifestPath(): string {
  return path.join(assetsRootDir(), 'manifest.json');
}

export function assetManifestBackupPath(): string {
  return path.join(assetsRootDir(), 'manifest.json.bak');
}

export function assetBlobsDir(): string {
  return path.join(assetsRootDir(), 'blobs');
}

export function assetThumbsDir(): string {
  return path.join(assetsRootDir(), 'thumbs');
}

/** Reserved directory for M3 async Vision semantic cache (`ai-cache/<sha2>/<sha256>.json`). */
export function assetAiCacheDir(): string {
  return path.join(assetsRootDir(), 'ai-cache');
}

/** Isolated per-record AI metadata directory for non-shareable fallback results (`ai-meta/<assetId>.json`). */
export function assetRecordAiMetaDir(): string {
  return path.join(assetsRootDir(), 'ai-meta');
}

export const ASSET_AI_CACHE_SCHEMA_VERSION = 2 as const;
export const ASSET_RECORD_AI_META_SCHEMA_VERSION = 1 as const;

export function assetBlobRelPath(sha256: string, ext: AssetExt): string {
  if (!isSafeSha256(sha256) || !ALLOWED_ASSET_EXTS.has(ext)) {
    throw new Error(tr('无效的资源哈希或格式'));
  }
  return `blobs/${sha256.slice(0, 2)}/${sha256}.${ext}`;
}

export function assetBlobAbsPath(sha256: string, ext: AssetExt): string {
  return path.join(assetsRootDir(), assetBlobRelPath(sha256, ext));
}

export function assetThumbRelPath(sha256: string, thumbExt: 'png' | 'jpg'): string {
  if (!isSafeSha256(sha256)) {
    throw new Error(tr('无效的资源哈希'));
  }
  return `thumbs/${sha256.slice(0, 2)}/${sha256}.${thumbExt}`;
}

export function assetThumbAbsPath(sha256: string, thumbExt: 'png' | 'jpg'): string {
  return path.join(assetsRootDir(), assetThumbRelPath(sha256, thumbExt));
}

export function assetAiCacheAbsPath(sha256: string): string {
  if (!isSafeSha256(sha256)) {
    throw new Error(tr('无效的资源哈希'));
  }
  return path.join(assetAiCacheDir(), sha256.slice(0, 2), `${sha256}.json`);
}

export function assetRecordAiMetaAbsPath(assetId: string): string {
  if (!isSafeAssetId(assetId)) {
    throw new Error(tr('无效的资源 ID'));
  }
  return path.join(assetRecordAiMetaDir(), `${assetId}.json`);
}

// ── Serialized write queue & atomic file IO ───────────────────────────────────

const assetWriteQueues = new Map<string, Promise<unknown>>();

export function serializeAssetStoreWrite<T>(fn: () => Promise<T>): Promise<T> {
  const key = assetsRootDir();
  const prev = assetWriteQueues.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.catch(() => {});
  assetWriteQueues.set(key, tail);
  void tail.finally(() => {
    if (assetWriteQueues.get(key) === tail) {
      assetWriteQueues.delete(key);
    }
  });
  return next;
}

async function writeAtomicFile(target: string, data: string | Buffer): Promise<void> {
  await mkdir(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}-${randomBytes(4).toString('hex')}.tmp`;
  try {
    if (typeof data === 'string') {
      await writeFile(tmp, data, 'utf8');
    } else {
      await writeFile(tmp, data);
    }
    await rename(tmp, target);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

export async function defaultTrashAssetFile(target: string): Promise<void> {
  if (!existsSync(target)) return;
  if (shell && typeof shell.trashItem === 'function') {
    try {
      await shell.trashItem(target);
      return;
    } catch {
      // Fallback if running in headless test harness
    }
  }
  await rm(target, { recursive: true, force: true });
}

// ── Normalization & DTO conversion ────────────────────────────────────────────

export function normalizeAssetName(raw: string, fallback = tr('未命名素材')): string {
  const cleaned = String(raw ?? '')
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return fallback;
  return cleaned.slice(0, 80);
}

export function deriveAssetDisplayName(fileName: string): string {
  const base = path.basename(String(fileName ?? '').trim());
  const stem = base.replace(/\.(?:png|jpe?g|webp|gif|avif|svg)$/i, '').trim();
  return normalizeAssetName(stem || base, tr('未命名素材'));
}

export function normalizeAssetTags(rawTags?: unknown): string[] {
  if (!Array.isArray(rawTags)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of rawTags) {
    if (typeof item !== 'string') continue;
    const cleaned = item.replace(/[\x00-\x1f\x7f]+/g, '').replace(/\s+/g, ' ').trim().slice(0, 32);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= 20) break;
  }
  return out;
}

export function normalizeAssetDescription(raw?: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(/\r\n/g, '\n').trim().slice(0, 500);
}

export function isValidAssetKind(v: unknown): v is AssetKind {
  return v === 'logo' || v === 'icon' || v === 'product' || v === 'photo' || v === 'illustration';
}

export function isValidAssetScope(v: unknown): v is AssetScope {
  return v === 'global' || v === 'project';
}

export function isValidLogoVariant(v: unknown): v is LogoVariant {
  return v === 'default' || v === 'light-bg' || v === 'dark-bg' || v === 'mark';
}

export function isValidIconColorMode(v: unknown): v is IconColorMode {
  return v === 'monochrome' || v === 'multicolor';
}

export const ASSET_LOCKED_FIELDS: ReadonlySet<AssetLockedField> = new Set([
  'name',
  'kind',
  'description',
  'tags',
  'logoVariant',
  'iconColorMode',
]);

export function isValidAssetLockedField(v: unknown): v is AssetLockedField {
  return typeof v === 'string' && ASSET_LOCKED_FIELDS.has(v as AssetLockedField);
}

export function normalizeLockedFields(raw?: unknown): AssetLockedField[] {
  if (!Array.isArray(raw)) return [];
  const out: AssetLockedField[] = [];
  const seen = new Set<AssetLockedField>();
  for (const item of raw) {
    if (!isValidAssetLockedField(item) || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

const ASSET_AI_SOURCES: ReadonlySet<AssetAiSource> = new Set([
  'vision',
  'svg-text',
  'filename-text',
  'heuristic',
]);

export function sanitizeAssetAiSemanticMeta(
  raw: unknown,
  opts?: { requiredSchemaVersion?: number },
): AssetAiSemanticMeta | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (opts?.requiredSchemaVersion !== undefined) {
    if (o.schemaVersion !== opts.requiredSchemaVersion) return null;
  } else if (o.schemaVersion !== 1 && o.schemaVersion !== ASSET_AI_CACHE_SCHEMA_VERSION) {
    return null;
  }
  const contentHash = typeof o.contentHash === 'string' ? o.contentHash.trim() : '';
  const analyzedAt = typeof o.analyzedAt === 'string' ? o.analyzedAt.trim() : '';
  const source = typeof o.source === 'string' && ASSET_AI_SOURCES.has(o.source as AssetAiSource)
    ? (o.source as AssetAiSource)
    : null;
  if (!contentHash || !analyzedAt || !source) return null;
  const suggestedKind: AssetKind = isValidAssetKind(o.suggestedKind) ? o.suggestedKind : 'photo';
  const recommendedBg: AssetAiSemanticMeta['recommendedBg'] =
    o.recommendedBg === 'light' || o.recommendedBg === 'dark' || o.recommendedBg === 'any'
      ? o.recommendedBg
      : 'any';
  const suggestedLogoVariant = isValidLogoVariant(o.suggestedLogoVariant)
    ? o.suggestedLogoVariant
    : undefined;
  return {
    schemaVersion: 1,
    contentHash: contentHash.slice(0, 64),
    analyzedAt,
    source,
    summaryZh: typeof o.summaryZh === 'string' ? o.summaryZh.replace(/\s+/g, ' ').trim().slice(0, 120) : '',
    summaryEn: typeof o.summaryEn === 'string' ? o.summaryEn.replace(/\s+/g, ' ').trim().slice(0, 180) : '',
    suggestedKind,
    isUiScreenshot: Boolean(o.isUiScreenshot),
    ...(suggestedLogoVariant ? { suggestedLogoVariant } : {}),
    suggestedTags: normalizeAssetTags(o.suggestedTags).slice(0, 12),
    hasEmbeddedText: Boolean(o.hasEmbeddedText),
    recommendedBg,
  };
}

export function computeSvgTintable(record: Pick<LibraryAssetRecord, 'ext' | 'iconColorMode' | 'svgMeta'>): boolean {
  return (
    record.ext === 'svg' &&
    record.iconColorMode === 'monochrome' &&
    Boolean(record.svgMeta?.isSimpleVector)
  );
}

export function toAssetSummary(record: LibraryAssetRecord): AssetSummary {
  const v = record.sha256.slice(0, 8);
  const svgTintable = computeSvgTintable(record);
  const aiDescription = (record.aiDescription || record.aiMeta?.summaryZh || '').trim();
  const aiTags = record.aiMeta?.suggestedTags?.length ? [...record.aiMeta.suggestedTags] : undefined;
  const lockedFields = record.lockedFields?.length ? normalizeLockedFields(record.lockedFields) : undefined;
  const aiSource = record.aiMeta?.source;
  const recommendedBg = record.pixelMeta?.recommendedBg ?? record.aiMeta?.recommendedBg;
  return {
    id: record.id,
    name: record.name,
    originalFileName: record.originalFileName,
    kind: record.kind,
    scope: record.scope,
    wikiId: record.scope === 'project' ? (record.wikiId ?? null) : null,
    tags: [...record.tags],
    ...(aiTags && aiTags.length > 0 ? { aiTags } : {}),
    description: record.description,
    ...(aiDescription ? { aiDescription } : {}),
    ...(record.aiMeta?.summaryEn ? { aiDescriptionEn: record.aiMeta.summaryEn } : {}),
    ...(record.aiStatus ? { aiStatus: record.aiStatus } : {}),
    ...(aiSource ? { aiSource } : {}),
    ...(lockedFields && lockedFields.length > 0 ? { lockedFields } : {}),
    mime: record.mime,
    ext: record.ext,
    ...(record.width !== undefined ? { width: record.width } : {}),
    ...(record.height !== undefined ? { height: record.height } : {}),
    ...(record.aspectRatio !== undefined ? { aspectRatio: record.aspectRatio } : {}),
    sizeBytes: record.sizeBytes,
    sha256: record.sha256,
    ...(record.hasAlpha !== undefined ? { hasAlpha: record.hasAlpha } : {}),
    ...(record.logoVariant ? { logoVariant: record.logoVariant } : {}),
    ...(record.iconColorMode ? { iconColorMode: record.iconColorMode } : {}),
    ...(record.isBrandDefault ? { isBrandDefault: true } : {}),
    ...(record.svgMeta ? { svgMeta: { ...record.svgMeta } } : {}),
    ...(record.pixelMeta ? { pixelMeta: { ...record.pixelMeta } } : {}),
    svgTintable,
    ...(recommendedBg ? { recommendedBg } : {}),
    thumbUrl: `studio://assets/${record.id}/thumb?v=${v}`,
    rawUrl: `studio://assets/${record.id}/file?v=${v}`,
    usageCount: record.usageCount || 0,
    ...(record.lastUsedAt ? { lastUsedAt: record.lastUsedAt } : {}),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

// ── Magic-byte sniffing & raster header inspection ────────────────────────────

export interface SniffedAssetFormat {
  ext: AssetExt;
  mime: string;
}

function sniffAvifMagic(buf: Buffer): boolean {
  if (buf.length < 16) return false;
  const boxSize = buf.readUInt32BE(0);
  if (boxSize < 12 || buf.toString('ascii', 4, 8) !== 'ftyp') return false;
  const end = Math.min(buf.length, boxSize);
  const major = buf.toString('ascii', 8, 12);
  if (major === 'avif' || major === 'avis') return true;
  for (let offset = 16; offset + 4 <= end; offset += 4) {
    const brand = buf.toString('ascii', offset, offset + 4);
    if (brand === 'avif' || brand === 'avis') return true;
  }
  return false;
}

export function sniffAssetFormat(buf: Buffer): SniffedAssetFormat | null {
  if (!buf || buf.length < 4) return null;

  // 1. PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return { ext: 'png', mime: 'image/png' };
  }

  // 2. JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: 'jpg', mime: 'image/jpeg' };
  }

  // 3. GIF: GIF87a / GIF89a
  if (
    buf.length >= 6 &&
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38 &&
    (buf[4] === 0x37 || buf[4] === 0x39) &&
    buf[5] === 0x61
  ) {
    return { ext: 'gif', mime: 'image/gif' };
  }

  // 4. WebP: RIFF....WEBP
  if (
    buf.length >= 12 &&
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return { ext: 'webp', mime: 'image/webp' };
  }

  // 5. AVIF: ISO BMFF ftyp box with avif/avis brand
  if (sniffAvifMagic(buf)) {
    return { ext: 'avif', mime: 'image/avif' };
  }

  // 6. SVG: UTF-8 XML text containing an <svg ...> root element (reject NUL binary bytes)
  const probeLen = Math.min(buf.length, 4096);
  for (let i = 0; i < probeLen; i++) {
    if (buf[i] === 0x00) return null;
  }
  const headText = buf
    .subarray(0, Math.min(buf.length, 16_384))
    .toString('utf8')
    .replace(/^\uFEFF/, '')
    .trimStart();

  // Reject HTML documents explicitly even if they contain an embedded <svg>
  if (/^<!DOCTYPE\s+html\b|^<html\b|^<head\b|^<body\b|^<script\b/i.test(headText)) {
    return null;
  }

  // Strip leading XML declarations, comments, and SVG DOCTYPE to check root tag
  let stripped = headText;
  let guard = 0;
  while (guard < 24) {
    guard += 1;
    const prev = stripped;
    stripped = stripped
      .replace(/^<\?[\s\S]*?\?>\s*/i, '')
      .replace(/^<!--[\s\S]*?-->\s*/i, '')
      .replace(/^<!DOCTYPE\s+svg\b[\s\S]*?(?:\[[\s\S]*?\]\s*)?>\s*/i, '')
      .trimStart();
    if (stripped === prev) break;
  }

  if (/^<(?:[a-z0-9_-]+:)?svg(?:\s|>|\/)/i.test(stripped)) {
    return { ext: 'svg', mime: 'image/svg+xml' };
  }

  return null;
}

/** Parses ISO BMFF `ispe` (Image Spatial Extents) box for AVIF dimensions in pure Node. */
export function readAvifDimensionsFromBuffer(buf: Buffer): { width: number; height: number } | null {
  if (!buf || buf.length < 24) return null;
  const limit = Math.min(buf.length, 256 * 1024);
  for (let i = 4; i + 16 <= limit; i += 1) {
    if (
      buf[i] === 0x69 && // i
      buf[i + 1] === 0x73 && // s
      buf[i + 2] === 0x70 && // p
      buf[i + 3] === 0x65 // e
    ) {
      const boxSize = buf.readUInt32BE(i - 4);
      if (boxSize === 20 && i + 16 <= buf.length) {
        const width = buf.readUInt32BE(i + 8);
        const height = buf.readUInt32BE(i + 12);
        if (width > 0 && height > 0) {
          return { width, height };
        }
      }
    }
  }
  return null;
}

function getNativeImageApi(): typeof nativeImage | null {
  const mod = nativeImage as unknown as { createFromBuffer?: unknown } | undefined;
  if (mod && typeof mod.createFromBuffer === 'function') {
    return nativeImage;
  }
  return null;
}

export function readRasterDimensions(buf: Buffer, ext: Exclude<AssetExt, 'svg'>): { width: number; height: number } | null {
  if (ext === 'avif') {
    const parsed = readAvifDimensionsFromBuffer(buf);
    if (parsed) return parsed;
  } else {
    const parsed = readImageDimensionsFromBuffer(buf);
    if (parsed) return { width: parsed.width, height: parsed.height };
  }

  const ni = getNativeImageApi();
  if (ni) {
    try {
      const img = ni.createFromBuffer(buf);
      if (!img.isEmpty()) {
        const size = img.getSize();
        if (size.width > 0 && size.height > 0) return size;
      }
    } catch {
      // ignore
    }
  }
  return null;
}

export function assertSafePixelDimensions(width: number, height: number): void {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new Error(tr('图片尺寸无效'));
  }
  if (width > MAX_ASSET_DIMENSION || height > MAX_ASSET_DIMENSION || width * height > MAX_ASSET_PIXELS) {
    throw new Error(
      tr('图片分辨率过大（{0}×{1}），超过单边 {2}px / 64MP 安全上限', width, height, MAX_ASSET_DIMENSION),
    );
  }
}

export function detectRasterAlphaFromHeader(buf: Buffer, ext: Exclude<AssetExt, 'svg'>): boolean {
  if (ext === 'jpg') return false;
  if (ext === 'png') {
    if (buf.length >= 26) {
      const colorType = buf[25];
      if (colorType === 4 || colorType === 6) return true;
      // Check for tRNS chunk before IDAT
      let offset = 8;
      while (offset + 12 <= buf.length) {
        const len = buf.readUInt32BE(offset);
        const type = buf.toString('ascii', offset + 4, offset + 8);
        if (type === 'tRNS') return true;
        if (type === 'IDAT' || type === 'IEND') break;
        const next = offset + 12 + len;
        if (next <= offset || next > buf.length) break;
        offset = next;
      }
    }
    return false;
  }
  if (ext === 'webp') {
    if (buf.length >= 21 && buf.toString('ascii', 12, 16) === 'VP8X') {
      return (buf[20] & 0x10) !== 0;
    }
    if (buf.length >= 25 && buf.toString('ascii', 12, 16) === 'VP8L') {
      return (buf[24] & 0x10) !== 0;
    }
    return false;
  }
  if (ext === 'gif') {
    // Scan for Graphic Control Extension (21 F9 04 <packed>) transparent color flag bit 0
    const scanLimit = Math.min(buf.length - 4, 8192);
    for (let i = 13; i < scanLimit; i++) {
      if (buf[i] === 0x21 && buf[i + 1] === 0xf9 && buf[i + 2] === 0x04) {
        return (buf[i + 3] & 0x01) !== 0;
      }
    }
    return true;
  }
  if (ext === 'avif') {
    return buf.subarray(0, Math.min(buf.length, 16_384)).includes('auxiliary:alpha');
  }
  return false;
}

export function computeOrientation(width?: number, height?: number): AssetPixelMeta['orientation'] {
  if (!width || !height || width <= 0 || height <= 0) return 'square';
  const ratio = width / height;
  if (ratio > 1.15) return 'landscape';
  if (ratio < 0.87) return 'portrait';
  return 'square';
}

/**
 * Tier 0 edge-pixel transparency & background luminance analysis.
 * Uses Electron `nativeImage.toBitmap()` when available and degrades cleanly in plain Node tests.
 */
export function analyzeRasterPixelMeta(
  buf: Buffer,
  ext: Exclude<AssetExt, 'svg'>,
  width?: number,
  height?: number,
): AssetPixelMeta {
  const orientation = computeOrientation(width, height);
  let hasAlpha = detectRasterAlphaFromHeader(buf, ext);

  const ni = getNativeImageApi();
  if (ni) {
    try {
      const img = ni.createFromBuffer(buf);
      if (!img.isEmpty()) {
        const size = img.getSize();
        if (size.width > 0 && size.height > 0) {
          const maxEdge = Math.max(size.width, size.height);
          const scale = maxEdge > 64 ? 64 / maxEdge : 1;
          const sw = Math.max(1, Math.round(size.width * scale));
          const sh = Math.max(1, Math.round(size.height * scale));
          const sampled = scale < 1 ? img.resize({ width: sw, height: sh, quality: 'good' }) : img;
          const bmp = sampled.toBitmap();
          if (bmp && bmp.length >= sw * sh * 4) {
            let borderTotal = 0;
            let borderTransparent = 0;
            let borderLight = 0;
            let borderDark = 0;
            let fgLumSum = 0;
            let fgCount = 0;
            let anyTransparent = false;

            for (let y = 0; y < sh; y++) {
              for (let x = 0; x < sw; x++) {
                const idx = (y * sw + x) * 4;
                // Electron nativeImage.toBitmap() is BGRA on macOS/Windows
                const b = bmp[idx];
                const g = bmp[idx + 1];
                const r = bmp[idx + 2];
                const a = bmp[idx + 3];
                const lum = 0.299 * r + 0.587 * g + 0.114 * b;

                if (a < 245) anyTransparent = true;
                if (a >= 128) {
                  fgLumSum += lum;
                  fgCount += 1;
                }
                const isBorder = x === 0 || y === 0 || x === sw - 1 || y === sh - 1;
                if (isBorder) {
                  borderTotal += 1;
                  if (a < 230) {
                    borderTransparent += 1;
                  } else if (lum >= 200) {
                    borderLight += 1;
                  } else if (lum <= 70) {
                    borderDark += 1;
                  }
                }
              }
            }

            if (anyTransparent) hasAlpha = true;
            if (borderTotal > 0 && borderTransparent / borderTotal >= 0.25) {
              let recommendedBg: AssetPixelMeta['recommendedBg'] = 'any';
              if (fgCount > 0) {
                const avgFgLum = fgLumSum / fgCount;
                if (avgFgLum < 105) recommendedBg = 'light';
                else if (avgFgLum > 185) recommendedBg = 'dark';
              }
              return {
                orientation,
                hasAlpha: true,
                backgroundType: 'transparent',
                recommendedBg,
              };
            }
            if (borderTotal > 0 && borderLight / borderTotal >= 0.75) {
              return { orientation, hasAlpha, backgroundType: 'light', recommendedBg: 'light' };
            }
            if (borderTotal > 0 && borderDark / borderTotal >= 0.75) {
              return { orientation, hasAlpha, backgroundType: 'dark', recommendedBg: 'dark' };
            }
            return { orientation, hasAlpha, backgroundType: 'mixed', recommendedBg: 'any' };
          }
        }
      }
    } catch {
      // Safe fallback to pure-Node header analysis
    }
  }

  return {
    orientation,
    hasAlpha,
    backgroundType: hasAlpha ? 'transparent' : 'mixed',
    recommendedBg: 'any',
  };
}

// ── SVG AST analysis, simple <style> expansion & currentColor normalization ───

const SVG_DRAWABLE_TAGS = new Set([
  'path',
  'rect',
  'circle',
  'ellipse',
  'polygon',
  'polyline',
  'line',
  'text',
  'image',
]);

const SVG_SIMPLE_PRESENTATION_PROPS = new Set([
  'fill',
  'stroke',
  'stroke-width',
  'stroke-linecap',
  'stroke-linejoin',
  'stroke-miterlimit',
  'stroke-dasharray',
  'stroke-dashoffset',
  'opacity',
  'fill-opacity',
  'stroke-opacity',
  'fill-rule',
  'clip-rule',
  'color',
]);

const NAMED_SVG_COLORS: Record<string, string> = {
  black: '#000000',
  white: '#ffffff',
  red: '#ff0000',
  green: '#008000',
  blue: '#0000ff',
  yellow: '#ffff00',
  cyan: '#00ffff',
  magenta: '#ff00ff',
  gray: '#808080',
  grey: '#808080',
  silver: '#c0c0c0',
  maroon: '#800000',
  olive: '#808000',
  lime: '#00ff00',
  aqua: '#00ffff',
  teal: '#008080',
  navy: '#000080',
  fuchsia: '#ff00ff',
  purple: '#800080',
  orange: '#ffa500',
};

function normalizePaintColor(raw: string | undefined): string | null {
  if (!raw) return null;
  const v = raw.trim().toLowerCase();
  if (!v || v === 'none' || v === 'transparent' || v === 'inherit' || v === 'initial' || v === 'unset') {
    return null;
  }
  if (v === 'currentcolor') return 'currentcolor';
  if (v.startsWith('url(')) return null;

  const hex3 = v.match(/^#([0-9a-f]{3})$/);
  if (hex3) {
    const h = hex3[1];
    return `#${h[0]}${h[0]}${h[1]}${h[1]}${h[2]}${h[2]}`;
  }
  const hex4 = v.match(/^#([0-9a-f]{4})$/);
  if (hex4) {
    const h = hex4[1];
    if (h[3] === '0') return null;
    return `#${h[0]}${h[0]}${h[1]}${h[1]}${h[2]}${h[2]}`;
  }
  const hex6 = v.match(/^#([0-9a-f]{6})$/);
  if (hex6) return `#${hex6[1]}`;
  const hex8 = v.match(/^#([0-9a-f]{8})$/);
  if (hex8) {
    if (parseInt(hex8[1].slice(6, 8), 16) === 0) return null;
    return `#${hex8[1].slice(0, 6)}`;
  }

  const rgb = v.match(/^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*[,/]\s*([0-9.]+%?))?\s*\)$/);
  if (rgb) {
    if (rgb[4] !== undefined) {
      const alpha = rgb[4].endsWith('%') ? parseFloat(rgb[4]) / 100 : parseFloat(rgb[4]);
      if (Number.isFinite(alpha) && alpha <= 0) return null;
    }
    const toHex = (n: string) => Math.max(0, Math.min(255, Number(n))).toString(16).padStart(2, '0');
    return `#${toHex(rgb[1])}${toHex(rgb[2])}${toHex(rgb[3])}`;
  }

  if (NAMED_SVG_COLORS[v]) return NAMED_SVG_COLORS[v];
  return v;
}

function getElAttr(el: DefaultTreeAdapterTypes.Element, name: string): string | undefined {
  const target = name.toLowerCase();
  const found = el.attrs?.find((a) => a.name.toLowerCase() === target);
  return found?.value;
}

function setElAttr(el: DefaultTreeAdapterTypes.Element, name: string, value: string): void {
  const target = name.toLowerCase();
  const existing = el.attrs?.find((a) => a.name.toLowerCase() === target);
  if (existing) {
    existing.value = value;
  } else {
    el.attrs = [...(el.attrs ?? []), { name, value }];
  }
}

function removeElAttr(el: DefaultTreeAdapterTypes.Element, name: string): void {
  const target = name.toLowerCase();
  el.attrs = (el.attrs ?? []).filter((a) => a.name.toLowerCase() !== target);
}

function parseNumericSvgLength(raw: string | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  const m = trimmed.match(/^([+-]?(?:\d+\.?\d*|\.\d+))(?:px)?$/i);
  if (!m) return null;
  const val = Number(m[1]);
  return Number.isFinite(val) ? val : null;
}

function parseViewBox(raw: string | undefined): { minX: number; minY: number; width: number; height: number } | null {
  if (!raw) return null;
  const parts = raw
    .trim()
    .split(/[\s,]+/)
    .map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return null;
  return { minX: parts[0], minY: parts[1], width: parts[2], height: parts[3] };
}

function parseInlineDecls(styleStr: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of styleStr.split(';')) {
    const idx = part.indexOf(':');
    if (idx <= 0) continue;
    const prop = part.slice(0, idx).trim().toLowerCase();
    const val = part
      .slice(idx + 1)
      .replace(/\s*!important\s*$/i, '')
      .trim();
    if (prop && val) out.set(prop, val);
  }
  return out;
}

interface SimpleCssRule {
  selectors: Array<{ kind: 'class' | 'id' | 'tag'; name: string }>;
  decls: Array<[string, string]>;
}

function parseSimpleSvgStyleSheet(css: string): SimpleCssRule[] | null {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '').trim();
  if (!stripped) return [];
  // Reject @rules (e.g. @media, @keyframes, @font-face)
  if (/@[a-z]/i.test(stripped)) return null;

  const rules: SimpleCssRule[] = [];
  const ruleRe = /([^{}]+)\{([^{}]*)\}/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ruleRe.exec(stripped)) !== null) {
    const between = stripped.slice(lastIndex, match.index).trim();
    if (between) return null;
    lastIndex = ruleRe.lastIndex;

    const rawSelList = match[1].trim();
    const rawBody = match[2].trim();
    if (!rawSelList) return null;

    const selectors: SimpleCssRule['selectors'] = [];
    for (const rawSel of rawSelList.split(',')) {
      const s = rawSel.trim();
      if (!s) return null;
      if (/^\.[A-Za-z_-][A-Za-z0-9_-]*$/.test(s)) {
        selectors.push({ kind: 'class', name: s.slice(1) });
      } else if (/^#[A-Za-z_-][A-Za-z0-9_-]*$/.test(s)) {
        selectors.push({ kind: 'id', name: s.slice(1) });
      } else if (/^[A-Za-z][A-Za-z0-9-]*$/.test(s)) {
        selectors.push({ kind: 'tag', name: s.toLowerCase() });
      } else {
        // Combinators, pseudo-classes, attribute selectors, compound selectors are not simple
        return null;
      }
    }

    const decls: Array<[string, string]> = [];
    for (const declStr of rawBody.split(';')) {
      const trimmed = declStr.trim();
      if (!trimmed) continue;
      const colon = trimmed.indexOf(':');
      if (colon <= 0) return null;
      const prop = trimmed.slice(0, colon).trim().toLowerCase();
      const val = trimmed
        .slice(colon + 1)
        .replace(/\s*!important\s*$/i, '')
        .trim();
      if (!SVG_SIMPLE_PRESENTATION_PROPS.has(prop) || !val) {
        return null;
      }
      decls.push([prop, val]);
    }
    rules.push({ selectors, decls });
  }

  if (stripped.slice(lastIndex).trim()) return null;
  return rules;
}

function elementMatchesSimpleSelector(
  el: DefaultTreeAdapterTypes.Element,
  sel: { kind: 'class' | 'id' | 'tag'; name: string },
): boolean {
  if (sel.kind === 'tag') {
    return getXmlLocalName(el.tagName.toLowerCase()) === sel.name;
  }
  if (sel.kind === 'id') {
    return (getElAttr(el, 'id') || '').trim() === sel.name;
  }
  const cls = (getElAttr(el, 'class') || '').trim();
  if (!cls) return false;
  return cls.split(/\s+/).includes(sel.name);
}

function expandSimpleSvgStylesInAst(svgEl: DefaultTreeAdapterTypes.Element): { hasUnexpandedStyle: boolean } {
  const styleNodes: Array<{ parent: DefaultTreeAdapterTypes.Element; node: DefaultTreeAdapterTypes.Element; css: string }> = [];
  const findStyles = (parent: DefaultTreeAdapterTypes.Element): void => {
    for (const child of parent.childNodes ?? []) {
      if (!('tagName' in child)) continue;
      if (getXmlLocalName(child.tagName.toLowerCase()) === 'style') {
        const css = (child.childNodes ?? [])
          .map((n) => ('value' in n && typeof n.value === 'string' ? n.value : ''))
          .join('');
        styleNodes.push({ parent, node: child, css });
      } else {
        findStyles(child);
      }
    }
  };
  findStyles(svgEl);

  let hasUnexpandedStyle = false;
  const allRules: SimpleCssRule[] = [];
  const removable = new Set<DefaultTreeAdapterTypes.Element>();

  for (const st of styleNodes) {
    const parsed = parseSimpleSvgStyleSheet(st.css);
    if (parsed === null) {
      hasUnexpandedStyle = true;
    } else {
      allRules.push(...parsed);
      removable.add(st.node);
    }
  }

  if (allRules.length > 0) {
    const applyRules = (el: DefaultTreeAdapterTypes.Element): void => {
      const inlineStyle = getElAttr(el, 'style');
      const inlineMap = inlineStyle ? parseInlineDecls(inlineStyle) : null;
      const computedFromCss = new Map<string, string>();
      for (const rule of allRules) {
        if (rule.selectors.some((sel) => elementMatchesSimpleSelector(el, sel))) {
          for (const [prop, val] of rule.decls) {
            computedFromCss.set(prop, val);
          }
        }
      }
      for (const [prop, val] of computedFromCss.entries()) {
        // Inline style overrides stylesheet rules; stylesheet rules override presentation attributes
        if (!inlineMap?.has(prop)) {
          setElAttr(el, prop, val);
        }
      }
      for (const child of el.childNodes ?? []) {
        if ('tagName' in child) applyRules(child);
      }
    };
    applyRules(svgEl);
  }

  // Strip expanded <style> nodes
  if (removable.size > 0) {
    const prune = (parent: DefaultTreeAdapterTypes.Element): void => {
      parent.childNodes = (parent.childNodes ?? []).filter(
        (c) => !('tagName' in c && removable.has(c)),
      );
      for (const child of parent.childNodes) {
        if ('tagName' in child) prune(child);
      }
    };
    prune(svgEl);
  }

  // Also lift simple presentation declarations from inline style="" into explicit attributes when safe
  const liftInlineSimpleStyle = (el: DefaultTreeAdapterTypes.Element): void => {
    const rawStyle = getElAttr(el, 'style');
    if (rawStyle) {
      const decls = parseInlineDecls(rawStyle);
      const remaining: string[] = [];
      for (const [prop, val] of decls.entries()) {
        if (SVG_SIMPLE_PRESENTATION_PROPS.has(prop)) {
          setElAttr(el, prop, val);
        } else {
          remaining.push(`${prop}:${val}`);
        }
      }
      if (remaining.length === 0) removeElAttr(el, 'style');
      else setElAttr(el, 'style', remaining.join(';'));
    }
    for (const child of el.childNodes ?? []) {
      if ('tagName' in child) liftInlineSimpleStyle(child);
    }
  };
  liftInlineSimpleStyle(svgEl);

  return { hasUnexpandedStyle };
}

function isFullCanvasWhiteBgRect(
  el: DefaultTreeAdapterTypes.Element,
  vb: { minX: number; minY: number; width: number; height: number },
  effectiveFill: string | null,
): boolean {
  if (getXmlLocalName(el.tagName.toLowerCase()) !== 'rect') return false;
  if (effectiveFill !== '#ffffff') return false;
  const rawW = getElAttr(el, 'width')?.trim() || '';
  const rawH = getElAttr(el, 'height')?.trim() || '';
  const w = rawW === '100%' ? vb.width : parseNumericSvgLength(rawW);
  const h = rawH === '100%' ? vb.height : parseNumericSvgLength(rawH);
  if (!w || !h || vb.width <= 0 || vb.height <= 0) return false;
  return w >= vb.width * 0.95 && h >= vb.height * 0.95;
}

function hasMultiSubpathD(dAttr: string | undefined): boolean {
  if (!dAttr) return false;
  const matches = dAttr.match(/[Mm]/g);
  return Boolean(matches && matches.length >= 2);
}

export interface AnalyzedSvgResult {
  normalizedSvg: string;
  width: number;
  height: number;
  aspectRatio: number;
  svgMeta: AssetSvgMeta;
  pixelMeta: AssetPixelMeta;
}

export function analyzeAndNormalizeSvg(rawSvg: string): AnalyzedSvgResult {
  const rawStr = String(rawSvg ?? '');
  const rawHasUse = /<(?:[a-z0-9_-]+:)?use(?:\s|>|\/)/i.test(rawStr);
  const sanitized = sanitizeSvgContent(rawStr, {
    maxBytes: MAX_ASSET_SVG_BYTES,
    rejectEntity: true,
  });

  const frag = parseFragment(sanitized);
  const svgEl = frag.childNodes.find(
    (n): n is DefaultTreeAdapterTypes.Element =>
      'tagName' in n && getXmlLocalName(n.tagName.toLowerCase()) === 'svg',
  );
  if (!svgEl) {
    throw new Error(tr('SVG 缺少有效的 <svg> 根节点'));
  }

  // 1. Validate / auto-complete viewBox and dimensions
  const rawViewBox = getElAttr(svgEl, 'viewBox');
  const rawWidth = parseNumericSvgLength(getElAttr(svgEl, 'width'));
  const rawHeight = parseNumericSvgLength(getElAttr(svgEl, 'height'));

  if (
    (rawWidth !== null && rawWidth <= 0) ||
    (rawHeight !== null && rawHeight <= 0)
  ) {
    throw new Error(tr('SVG 尺寸无效（宽或高为 0）'));
  }

  let vb = parseViewBox(rawViewBox);
  if (rawViewBox !== undefined && (!vb || vb.width <= 0 || vb.height <= 0)) {
    throw new Error(tr('SVG viewBox 尺寸无效'));
  }
  if (!vb) {
    if (rawWidth !== null && rawHeight !== null && rawWidth > 0 && rawHeight > 0) {
      vb = { minX: 0, minY: 0, width: rawWidth, height: rawHeight };
      setElAttr(svgEl, 'viewBox', `0 0 ${rawWidth} ${rawHeight}`);
    } else {
      vb = { minX: 0, minY: 0, width: 24, height: 24 };
      setElAttr(svgEl, 'viewBox', '0 0 24 24');
    }
  }

  const width = Math.round(rawWidth && rawWidth > 0 ? rawWidth : vb.width);
  const height = Math.round(rawHeight && rawHeight > 0 ? rawHeight : vb.height);
  assertSafePixelDimensions(width, height);
  const aspectRatio = Number((width / height).toFixed(4));

  // 2. Expand simple <style> rules into element attributes & strip expanded <style>
  const { hasUnexpandedStyle } = expandSimpleSvgStylesInAst(svgEl);

  // 3. Walk AST for vector complexity & strict monochrome detection
  let drawableCount = 0;
  let hasImage = false;
  let hasText = false;
  let hasGradient = false;
  let hasFilter = false;
  let hasMask = false;
  let hasClipPath = false;
  let hasUse = rawHasUse;
  let hasEvenOddMultiPath = false;
  let sawCurrentColor = false;
  const nonBgColors = new Set<string>();

  interface InheritedPaint {
    fill?: string;
    stroke?: string;
    fillRule?: string;
    inDefs: boolean;
  }

  const walk = (el: DefaultTreeAdapterTypes.Element, inherited: InheritedPaint): void => {
    const tag = getXmlLocalName(el.tagName.toLowerCase());
    if (tag === 'defs') {
      for (const child of el.childNodes ?? []) {
        if ('tagName' in child) walk(child, { ...inherited, inDefs: true });
      }
      return;
    }

    if (tag === 'image' || tag === 'feimage') hasImage = true;
    if (tag === 'text' || tag === 'tspan' || tag === 'textpath') hasText = true;
    if (tag === 'lineargradient' || tag === 'radialgradient') hasGradient = true;
    if (tag === 'filter') hasFilter = true;
    if (tag === 'mask') hasMask = true;
    if (tag === 'clippath') hasClipPath = true;
    if (tag === 'use') hasUse = true;

    const fillAttr = getElAttr(el, 'fill');
    const strokeAttr = getElAttr(el, 'stroke');
    const fillRuleAttr = getElAttr(el, 'fill-rule');
    const filterAttr = getElAttr(el, 'filter');
    const maskAttr = getElAttr(el, 'mask');
    const clipPathAttr = getElAttr(el, 'clip-path');
    const styleAttr = getElAttr(el, 'style') || '';

    if (filterAttr && filterAttr.trim() !== 'none') hasFilter = true;
    if (maskAttr && maskAttr.trim() !== 'none') hasMask = true;
    if (clipPathAttr && clipPathAttr.trim() !== 'none') hasClipPath = true;
    if (/\burl\(\s*#/i.test(fillAttr || '') || /\burl\(\s*#/i.test(strokeAttr || '') || /\burl\(\s*#/i.test(styleAttr)) {
      hasGradient = true;
    }

    const nextInherited: InheritedPaint = {
      fill: fillAttr !== undefined ? fillAttr : inherited.fill,
      stroke: strokeAttr !== undefined ? strokeAttr : inherited.stroke,
      fillRule: fillRuleAttr !== undefined ? fillRuleAttr : inherited.fillRule,
      inDefs: inherited.inDefs,
    };

    if (!inherited.inDefs && SVG_DRAWABLE_TAGS.has(tag)) {
      drawableCount += 1;

      const rawFill = nextInherited.fill;
      const rawStroke = nextInherited.stroke;
      const effectiveFill =
        tag === 'line'
          ? null // SVG <line> has no interior fill region
          : rawFill === undefined
            ? '#000000' // SVG spec default fill is black when unspecified
            : normalizePaintColor(rawFill);
      const effectiveStroke = rawStroke === undefined ? null : normalizePaintColor(rawStroke);

      const isBgRect = isFullCanvasWhiteBgRect(el, vb, effectiveFill);
      if (!isBgRect) {
        if (effectiveFill === 'currentcolor') sawCurrentColor = true;
        else if (effectiveFill) nonBgColors.add(effectiveFill);

        if (effectiveStroke === 'currentcolor') sawCurrentColor = true;
        else if (effectiveStroke) nonBgColors.add(effectiveStroke);
      }

      const effectiveFillRule = (nextInherited.fillRule || '').trim().toLowerCase();
      if (effectiveFillRule === 'evenodd' && effectiveFill !== null && tag === 'path') {
        if (hasMultiSubpathD(getElAttr(el, 'd'))) {
          hasEvenOddMultiPath = true;
        }
      }
    }

    for (const child of el.childNodes ?? []) {
      if ('tagName' in child) walk(child, nextInherited);
    }
  };

  walk(svgEl, { inDefs: false });

  if (drawableCount === 0) {
    throw new Error(tr('SVG 未包含有效的可见图形节点'));
  }

  const hasComplexFeatures =
    hasImage ||
    hasText ||
    hasGradient ||
    hasFilter ||
    hasMask ||
    hasClipPath ||
    hasUse ||
    hasUnexpandedStyle ||
    hasEvenOddMultiPath;

  const isSimpleVector = !hasComplexFeatures;
  const detectedColors = [...nonBgColors];
  const isMonochrome =
    !hasImage &&
    !hasGradient &&
    !hasFilter &&
    (nonBgColors.size === 1 || (nonBgColors.size === 0 && sawCurrentColor));

  let recommendedBg: AssetPixelMeta['recommendedBg'] = 'any';
  if (isMonochrome && detectedColors.length === 1) {
    const c = detectedColors[0];
    if (c === '#ffffff' || c === '#fafafa' || c === '#f8fafc') {
      recommendedBg = 'dark';
    } else if (isDarkHexColor(c)) {
      recommendedBg = 'light';
    } else {
      // Very bright colors look best on dark; otherwise any
      const m = c.match(/^#([0-9a-f]{6})$/i);
      if (m) {
        const r = parseInt(m[1].slice(0, 2), 16);
        const g = parseInt(m[1].slice(2, 4), 16);
        const b = parseInt(m[1].slice(4, 6), 16);
        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        if (lum > 195) recommendedBg = 'dark';
      }
    }
  }

  const normalizedSvg = serialize({
    nodeName: '#document-fragment',
    childNodes: [svgEl],
  } as DefaultTreeAdapterTypes.DocumentFragment);

  const svgMeta: AssetSvgMeta = {
    viewBox: getElAttr(svgEl, 'viewBox') || `0 0 ${width} ${height}`,
    isSimpleVector,
    isMonochrome,
    hasComplexFeatures,
    ...(hasText ? { hasText: true } : {}),
    ...(hasEvenOddMultiPath ? { hasEvenOddMultiPath: true } : {}),
    ...(detectedColors.length > 0 ? { detectedColors: detectedColors.slice(0, 8) } : {}),
  };

  const pixelMeta: AssetPixelMeta = {
    orientation: computeOrientation(width, height),
    hasAlpha: true,
    backgroundType: 'transparent',
    recommendedBg,
  };

  return {
    normalizedSvg,
    width,
    height,
    aspectRatio,
    svgMeta,
    pixelMeta,
  };
}

export interface NormalizeInlineSvgOptions {
  colorMode?: IconColorMode;
  stripDimensions?: boolean;
  idPrefix?: string;
}

/**
 * Produces a safe, sanitized inline SVG string for controlled preview / icon embedding.
 * Only converts to `currentColor` when `colorMode === 'monochrome'` AND strictly `isSimpleVector && isMonochrome`.
 */
export function buildNormalizedInlineSvg(
  rawSvg: string,
  opts?: NormalizeInlineSvgOptions,
): { svg: string; viewBox?: string; svgMeta: AssetSvgMeta; svgTintable: boolean } {
  const analyzed = analyzeAndNormalizeSvg(rawSvg);
  const effectiveColorMode: IconColorMode =
    opts?.colorMode ?? (analyzed.svgMeta.isMonochrome ? 'monochrome' : 'multicolor');
  const shouldTint =
    effectiveColorMode === 'monochrome' &&
    analyzed.svgMeta.isSimpleVector &&
    analyzed.svgMeta.isMonochrome;

  const frag = parseFragment(analyzed.normalizedSvg);
  const svgEl = frag.childNodes.find(
    (n): n is DefaultTreeAdapterTypes.Element =>
      'tagName' in n && getXmlLocalName(n.tagName.toLowerCase()) === 'svg',
  );
  if (!svgEl) {
    return {
      svg: analyzed.normalizedSvg,
      viewBox: analyzed.svgMeta.viewBox,
      svgMeta: analyzed.svgMeta,
      svgTintable: shouldTint,
    };
  }

  // Namespace residual <defs> IDs if requested to prevent cross-icon collisions on the same slide
  if (opts?.idPrefix) {
    const idMap = new Map<string, string>();
    const collectIds = (el: DefaultTreeAdapterTypes.Element): void => {
      const id = getElAttr(el, 'id');
      if (id) {
        const nextId = `${opts.idPrefix}_${id}`;
        idMap.set(id, nextId);
        setElAttr(el, 'id', nextId);
      }
      for (const c of el.childNodes ?? []) {
        if ('tagName' in c) collectIds(c);
      }
    };
    collectIds(svgEl);
    if (idMap.size > 0) {
      const rewriteRefs = (el: DefaultTreeAdapterTypes.Element): void => {
        for (const attr of el.attrs ?? []) {
          if (attr.value && attr.value.includes('#')) {
            attr.value = attr.value.replace(/url\(\s*#([A-Za-z0-9_-]+)\s*\)/g, (m, ref: string) =>
              idMap.has(ref) ? `url(#${idMap.get(ref)})` : m,
            );
          }
        }
        for (const c of el.childNodes ?? []) {
          if ('tagName' in c) rewriteRefs(c);
        }
      };
      rewriteRefs(svgEl);
    }
  }

  if (shouldTint) {
    const vb = parseViewBox(analyzed.svgMeta.viewBox) ?? {
      minX: 0,
      minY: 0,
      width: analyzed.width,
      height: analyzed.height,
    };
    let replacedExplicit = false;
    let sawImplicitBlackFill = false;
    const tintWalk = (el: DefaultTreeAdapterTypes.Element, inheritedFill?: string): void => {
      const tag = getXmlLocalName(el.tagName.toLowerCase());
      if (tag === 'defs') return;
      const fillAttr = getElAttr(el, 'fill');
      const strokeAttr = getElAttr(el, 'stroke');
      const nextFill = fillAttr !== undefined ? fillAttr : inheritedFill;

      const normalizedFill =
        tag === 'line'
          ? null
          : nextFill === undefined
            ? '#000000'
            : normalizePaintColor(nextFill);
      const isBgRect = isFullCanvasWhiteBgRect(el, vb, normalizedFill);

      if (!isBgRect) {
        if (tag !== 'line' && SVG_DRAWABLE_TAGS.has(tag) && nextFill === undefined) {
          sawImplicitBlackFill = true;
        }
        if (fillAttr !== undefined && normalizePaintColor(fillAttr) !== null) {
          setElAttr(el, 'fill', 'currentColor');
          replacedExplicit = true;
        }
        if (strokeAttr !== undefined && normalizePaintColor(strokeAttr) !== null) {
          setElAttr(el, 'stroke', 'currentColor');
          replacedExplicit = true;
        }
      }
      for (const child of el.childNodes ?? []) {
        if ('tagName' in child) tintWalk(child, nextFill);
      }
    };
    tintWalk(svgEl);
    if (!replacedExplicit || sawImplicitBlackFill) {
      setElAttr(svgEl, 'fill', 'currentColor');
    }
  }

  if (opts?.stripDimensions) {
    removeElAttr(svgEl, 'width');
    removeElAttr(svgEl, 'height');
  }

  const outSvg = serialize({
    nodeName: '#document-fragment',
    childNodes: [svgEl],
  } as DefaultTreeAdapterTypes.DocumentFragment);

  return {
    svg: outSvg,
    viewBox: analyzed.svgMeta.viewBox,
    svgMeta: analyzed.svgMeta,
    svgTintable: shouldTint,
  };
}

// ── CAS Blob & Thumbnail storage ──────────────────────────────────────────────

export async function writeAssetBlob(bytes: Buffer, ext: AssetExt, sha256: string): Promise<string> {
  const rel = assetBlobRelPath(sha256, ext);
  const abs = path.join(assetsRootDir(), rel);
  try {
    const st = await stat(abs);
    if (st.isFile() && st.size === bytes.length) {
      return rel;
    }
  } catch {
    // does not exist yet
  }
  await writeAtomicFile(abs, bytes);
  return rel;
}

function execSips(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile('/usr/bin/sips', args, { timeout: 15_000 }, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

export async function generateAssetThumbnail(
  bytes: Buffer,
  ext: AssetExt,
  sha256: string,
  dims?: { width?: number; height?: number },
  hasAlpha = false,
): Promise<string | undefined> {
  if (ext === 'svg') return undefined;
  if (
    dims?.width &&
    dims?.height &&
    Math.max(dims.width, dims.height) <= THUMB_MAX_EDGE &&
    bytes.length <= THUMB_SKIP_MAX_BYTES
  ) {
    return undefined;
  }

  const thumbExt: 'png' | 'jpg' = hasAlpha ? 'png' : 'jpg';
  const rel = assetThumbRelPath(sha256, thumbExt);
  const abs = path.join(assetsRootDir(), rel);
  if (existsSync(abs)) return rel;

  // 1. Prefer Electron nativeImage (cross-platform, in-process)
  const ni = getNativeImageApi();
  if (ni) {
    try {
      const img = ni.createFromBuffer(bytes);
      if (!img.isEmpty()) {
        const size = img.getSize();
        if (size.width > 0 && size.height > 0) {
          const maxEdge = Math.max(size.width, size.height);
          const scale = maxEdge > THUMB_MAX_EDGE ? THUMB_MAX_EDGE / maxEdge : 1;
          const tw = Math.max(1, Math.round(size.width * scale));
          const th = Math.max(1, Math.round(size.height * scale));
          const resized = scale < 1 ? img.resize({ width: tw, height: th, quality: 'better' }) : img;
          const outBuf = hasAlpha ? resized.toPNG() : resized.toJPEG(82);
          if (outBuf && outBuf.length > 0) {
            await writeAtomicFile(abs, outBuf);
            return rel;
          }
        }
      }
    } catch {
      // fall through to macOS sips fallback
    }
  }

  // 2. macOS /usr/bin/sips fallback for WebP/AVIF or Node-only runs when blob exists on disk
  if (process.platform === 'darwin' && existsSync('/usr/bin/sips')) {
    const blobAbs = assetBlobAbsPath(sha256, ext);
    if (existsSync(blobAbs)) {
      await mkdir(path.dirname(abs), { recursive: true });
      const tmp = `${abs}.${process.pid}-${randomBytes(4).toString('hex')}.tmp.${thumbExt}`;
      try {
        await execSips([
          '-s',
          'format',
          hasAlpha ? 'png' : 'jpeg',
          '-Z',
          String(THUMB_MAX_EDGE),
          blobAbs,
          '--out',
          tmp,
        ]);
        if (existsSync(tmp)) {
          await rename(tmp, abs);
          return rel;
        }
      } catch {
        await rm(tmp, { force: true }).catch(() => {});
      }
    }
  }

  return undefined;
}

const inFlightAssetThumbs = new Map<string, Promise<string | null>>();

export async function ensureAssetThumb(record: LibraryAssetRecord): Promise<string | null> {
  const blobAbs = assetBlobAbsPath(record.sha256, record.ext);
  if (!existsSync(blobAbs)) return null;
  if (record.ext === 'svg') return blobAbs;

  if (record.thumbRelPath) {
    const existingThumb = path.join(assetsRootDir(), record.thumbRelPath);
    if (existsSync(existingThumb)) return existingThumb;
  }

  // Check if small enough to skip thumbnail
  if (
    record.width &&
    record.height &&
    Math.max(record.width, record.height) <= THUMB_MAX_EDGE &&
    record.sizeBytes <= THUMB_SKIP_MAX_BYTES
  ) {
    return blobAbs;
  }

  // Single-flight deduplication so concurrent thumb requests for the same asset never decode/resize in parallel
  const flightKey = `${assetsRootDir()}:${record.sha256}:${record.ext}:${record.hasAlpha ? '1' : '0'}`;
  const existingFlight = inFlightAssetThumbs.get(flightKey);
  if (existingFlight) return existingFlight;

  const flight = (async (): Promise<string | null> => {
    try {
      const thumbExt: 'png' | 'jpg' = record.hasAlpha ? 'png' : 'jpg';
      const expectedAbs = path.join(assetsRootDir(), assetThumbRelPath(record.sha256, thumbExt));
      if (existsSync(expectedAbs)) return expectedAbs;
      const bytes = await readFile(blobAbs);
      const regeneratedRel = await generateAssetThumbnail(
        bytes,
        record.ext,
        record.sha256,
        { width: record.width, height: record.height },
        Boolean(record.hasAlpha),
      );
      if (regeneratedRel) {
        return path.join(assetsRootDir(), regeneratedRel);
      }
    } catch {
      // fallback to original blob
    }
    return blobAbs;
  })();

  inFlightAssetThumbs.set(flightKey, flight);
  try {
    return await flight;
  } finally {
    if (inFlightAssetThumbs.get(flightKey) === flight) {
      inFlightAssetThumbs.delete(flightKey);
    }
  }
}

// ── Manifest persistence, .bak rollback & blobs/ scan recovery ────────────────

function sanitizeLoadedRecord(raw: unknown): LibraryAssetRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || !isSafeAssetId(r.id)) return null;
  if (typeof r.sha256 !== 'string' || !isSafeSha256(r.sha256)) return null;
  if (typeof r.ext !== 'string' || !ALLOWED_ASSET_EXTS.has(r.ext as AssetExt)) return null;
  const ext = r.ext as AssetExt;
  const kind: AssetKind = isValidAssetKind(r.kind) ? r.kind : ext === 'svg' ? 'icon' : 'photo';
  let scope: AssetScope = isValidAssetScope(r.scope) ? r.scope : 'global';
  let wikiId: string | null = null;
  if (scope === 'project') {
    if (typeof r.wikiId === 'string' && isSafeWikiId(r.wikiId)) {
      wikiId = r.wikiId;
    } else {
      scope = 'global';
      wikiId = null;
    }
  }

  const now = new Date().toISOString();
  return {
    id: r.id,
    name: normalizeAssetName(typeof r.name === 'string' ? r.name : '', tr('未命名素材')),
    originalFileName:
      typeof r.originalFileName === 'string' && r.originalFileName.trim()
        ? r.originalFileName.trim().slice(0, 180)
        : `${r.id}.${ext}`,
    kind,
    scope,
    wikiId,
    tags: normalizeAssetTags(r.tags),
    description: normalizeAssetDescription(r.description),
    ...(typeof r.aiDescription === 'string' && r.aiDescription.trim()
      ? { aiDescription: r.aiDescription.trim().slice(0, 500) }
      : {}),
    ...(r.aiStatus === 'idle' || r.aiStatus === 'done' || r.aiStatus === 'failed'
      ? { aiStatus: r.aiStatus }
      : r.aiStatus === 'pending'
        ? { aiStatus: 'idle' as const }
        : {}),
    ...(Array.isArray(r.lockedFields) && normalizeLockedFields(r.lockedFields).length > 0
      ? { lockedFields: normalizeLockedFields(r.lockedFields) }
      : {}),
    ...(kind === 'logo' && isValidLogoVariant(r.logoVariant) ? { logoVariant: r.logoVariant } : {}),
    ...(isValidIconColorMode(r.iconColorMode) ? { iconColorMode: r.iconColorMode } : {}),
    ...(kind === 'logo' && r.isBrandDefault === true ? { isBrandDefault: true } : {}),
    sha256: r.sha256,
    ext,
    mime: ASSET_MIME_BY_EXT[ext],
    sizeBytes: typeof r.sizeBytes === 'number' && Number.isFinite(r.sizeBytes) && r.sizeBytes >= 0 ? r.sizeBytes : 0,
    ...(typeof r.width === 'number' && Number.isFinite(r.width) && r.width > 0 ? { width: Math.round(r.width) } : {}),
    ...(typeof r.height === 'number' && Number.isFinite(r.height) && r.height > 0 ? { height: Math.round(r.height) } : {}),
    ...(typeof r.aspectRatio === 'number' && Number.isFinite(r.aspectRatio) && r.aspectRatio > 0
      ? { aspectRatio: r.aspectRatio }
      : {}),
    ...(typeof r.hasAlpha === 'boolean' ? { hasAlpha: r.hasAlpha } : {}),
    ...(typeof r.thumbRelPath === 'string' && /^thumbs\/[a-f0-9]{2}\/[a-f0-9]{64}\.(?:png|jpg)$/.test(r.thumbRelPath)
      ? { thumbRelPath: r.thumbRelPath }
      : {}),
    ...(r.svgMeta && typeof r.svgMeta === 'object' && !Array.isArray(r.svgMeta)
      ? { svgMeta: r.svgMeta as AssetSvgMeta }
      : {}),
    ...(r.pixelMeta && typeof r.pixelMeta === 'object' && !Array.isArray(r.pixelMeta)
      ? { pixelMeta: r.pixelMeta as AssetPixelMeta }
      : {}),
    ...(r.visionSummary && typeof r.visionSummary === 'object' && !Array.isArray(r.visionSummary)
      ? { visionSummary: r.visionSummary as LibraryAssetRecord['visionSummary'] }
      : {}),
    usageCount:
      typeof r.usageCount === 'number' && Number.isFinite(r.usageCount) && r.usageCount >= 0
        ? Math.floor(r.usageCount)
        : 0,
    ...(typeof r.lastUsedAt === 'string' && r.lastUsedAt ? { lastUsedAt: r.lastUsedAt } : {}),
    createdAt: typeof r.createdAt === 'string' && r.createdAt ? r.createdAt : now,
    updatedAt: typeof r.updatedAt === 'string' && r.updatedAt ? r.updatedAt : now,
  };
}

function parseManifestJson(raw: string): AssetLibraryManifest | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    if (obj.version !== 1 || !Array.isArray(obj.items)) return null;
    const items: LibraryAssetRecord[] = [];
    const seenIds = new Set<string>();
    for (const entry of obj.items) {
      const rec = sanitizeLoadedRecord(entry);
      if (rec && !seenIds.has(rec.id)) {
        seenIds.add(rec.id);
        items.push(rec);
      }
    }
    return {
      version: 1,
      updatedAt: typeof obj.updatedAt === 'string' && obj.updatedAt ? obj.updatedAt : new Date().toISOString(),
      items,
    };
  } catch {
    return null;
  }
}

async function rebuildManifestFromBlobs(): Promise<AssetLibraryManifest> {
  const blobsDir = assetBlobsDir();
  const now = new Date().toISOString();
  const items: LibraryAssetRecord[] = [];
  if (!existsSync(blobsDir)) {
    return { version: 1, updatedAt: now, items };
  }

  const buckets = await readdir(blobsDir, { withFileTypes: true }).catch(() => []);
  for (const bucket of buckets) {
    if (!bucket.isDirectory() || !/^[a-f0-9]{2}$/.test(bucket.name)) continue;
    const bucketPath = path.join(blobsDir, bucket.name);
    const entries = await readdir(bucketPath, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isFile() || entry.name.endsWith('.tmp')) continue;
      const m = entry.name.match(/^([a-f0-9]{64})\.(png|jpg|webp|gif|avif|svg)$/);
      if (!m) continue;
      const [, expectedSha, rawExt] = m;
      const filePath = path.join(bucketPath, entry.name);
      try {
        const bytes = await readFile(filePath);
        const sniffed = sniffAssetFormat(bytes);
        if (!sniffed) continue;
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        if (sha256 !== expectedSha) continue;
        const st = await stat(filePath);
        const ext = sniffed.ext === (rawExt as AssetExt) ? sniffed.ext : (rawExt as AssetExt);
        const id = `ast_${sha256.slice(0, 12)}`;
        const createdAt = st.mtime.toISOString();

        if (ext === 'svg') {
          const analyzed = analyzeAndNormalizeSvg(bytes.toString('utf8'));
          items.push({
            id,
            name: tr('恢复素材 {0}', sha256.slice(0, 6)),
            originalFileName: `${sha256.slice(0, 12)}.svg`,
            kind: 'icon',
            scope: 'global',
            wikiId: null,
            tags: [tr('已恢复')],
            description: '',
            iconColorMode: analyzed.svgMeta.isMonochrome ? 'monochrome' : 'multicolor',
            sha256,
            ext: 'svg',
            mime: 'image/svg+xml',
            sizeBytes: bytes.length,
            width: analyzed.width,
            height: analyzed.height,
            aspectRatio: analyzed.aspectRatio,
            hasAlpha: true,
            svgMeta: analyzed.svgMeta,
            pixelMeta: analyzed.pixelMeta,
            usageCount: 0,
            createdAt,
            updatedAt: createdAt,
          });
        } else {
          const dims = readRasterDimensions(bytes, ext);
          if (dims) assertSafePixelDimensions(dims.width, dims.height);
          const pixelMeta = analyzeRasterPixelMeta(bytes, ext, dims?.width, dims?.height);
          const aspectRatio = dims ? Number((dims.width / dims.height).toFixed(4)) : undefined;
          const thumbExt: 'png' | 'jpg' = pixelMeta.hasAlpha ? 'png' : 'jpg';
          const candidateThumb = assetThumbRelPath(sha256, thumbExt);
          const thumbRelPath = existsSync(path.join(assetsRootDir(), candidateThumb)) ? candidateThumb : undefined;
          items.push({
            id,
            name: tr('恢复素材 {0}', sha256.slice(0, 6)),
            originalFileName: `${sha256.slice(0, 12)}.${ext}`,
            kind: dims && Math.max(dims.width, dims.height) <= 256 ? 'icon' : 'photo',
            scope: 'global',
            wikiId: null,
            tags: [tr('已恢复')],
            description: '',
            sha256,
            ext,
            mime: ASSET_MIME_BY_EXT[ext],
            sizeBytes: bytes.length,
            ...(dims ? { width: dims.width, height: dims.height, aspectRatio } : {}),
            hasAlpha: pixelMeta.hasAlpha,
            ...(thumbRelPath ? { thumbRelPath } : {}),
            pixelMeta,
            usageCount: 0,
            createdAt,
            updatedAt: createdAt,
          });
        }
      } catch {
        // skip unreadable or invalid blob during recovery
      }
    }
  }

  return { version: 1, updatedAt: now, items };
}

interface CachedManifestIndex {
  manifestPath: string;
  mtimeMs: number;
  size: number;
  manifest: AssetLibraryManifest;
  byId: Map<string, LibraryAssetRecord>;
}

let cachedManifestIndex: CachedManifestIndex | null = null;
const inFlightManifestLoads = new Map<string, Promise<CachedManifestIndex>>();
let manifestCacheDiskParseCount = 0;

export function invalidateAssetManifestCache(): void {
  cachedManifestIndex = null;
}

export function getAssetManifestDiskParseCount(): number {
  return manifestCacheDiskParseCount;
}

function buildManifestCacheEntry(
  manifestPath: string,
  mtimeMs: number,
  size: number,
  manifest: AssetLibraryManifest,
): CachedManifestIndex {
  const byId = new Map<string, LibraryAssetRecord>();
  for (const item of manifest.items) {
    byId.set(item.id, item);
  }
  return { manifestPath, mtimeMs, size, manifest, byId };
}

async function refreshManifestCacheFromDisk(manifestPath: string, manifest: AssetLibraryManifest): Promise<CachedManifestIndex> {
  const st = await stat(manifestPath).catch(() => null);
  const entry = buildManifestCacheEntry(
    manifestPath,
    st?.isFile() ? st.mtimeMs : -1,
    st?.isFile() ? st.size : -1,
    manifest,
  );
  cachedManifestIndex = st?.isFile() ? entry : null;
  return entry;
}

interface ManifestStatFingerprint {
  mtimeNs: bigint;
  size: bigint;
  ino: bigint;
}

const HYDRATE_SEMANTIC_CONCURRENCY = 16;
const lastKnownGoodManifestStat = new Map<string, ManifestStatFingerprint>();

async function manifestStatFingerprint(filePath: string): Promise<ManifestStatFingerprint | null> {
  try {
    const st = await stat(filePath, { bigint: true });
    if (!st.isFile()) return null;
    return { mtimeNs: st.mtimeNs, size: st.size, ino: st.ino };
  } catch {
    return null;
  }
}

function sameManifestStat(a: ManifestStatFingerprint | null | undefined, b: ManifestStatFingerprint | null | undefined): boolean {
  if (!a || !b) return false;
  return a.mtimeNs === b.mtimeNs && a.size === b.size && a.ino === b.ino;
}

async function runAssetBoundedConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let cursor = 0;
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (true) {
        const idx = cursor;
        cursor += 1;
        if (idx >= items.length) return;
        await worker(items[idx]);
      }
    }),
  );
}

async function backupManifestAtomic(srcPath: string, destPath: string): Promise<void> {
  const bakTmp = `${destPath}.${process.pid}-${randomBytes(4).toString('hex')}.tmp`;
  try {
    try {
      await link(srcPath, bakTmp);
    } catch {
      await copyFile(srcPath, bakTmp);
    }
    await rename(bakTmp, destPath);
  } catch {
    await rm(bakTmp, { force: true }).catch(() => {});
  }
}

export async function saveAssetManifestUnlocked(manifest: AssetLibraryManifest): Promise<void> {
  const root = assetsRootDir();
  await mkdir(root, { recursive: true });
  const mainPath = assetManifestPath();
  const bakPath = assetManifestBackupPath();

  // Roll existing valid manifest.json into manifest.json.bak before overwriting.
  // Fast path: if manifest.json still matches our last-known-good stat, hardlink/copy without re-reading or re-parsing.
  try {
    const prevFp = await manifestStatFingerprint(mainPath);
    if (prevFp) {
      const knownGood = lastKnownGoodManifestStat.get(mainPath);
      if (knownGood && sameManifestStat(knownGood, prevFp)) {
        await backupManifestAtomic(mainPath, bakPath);
      } else {
        const existingRaw = await readFile(mainPath, 'utf8');
        if (parseManifestJson(existingRaw)) {
          await backupManifestAtomic(mainPath, bakPath);
        }
      }
    }
  } catch {
    // ignore unreadable previous manifest
  }

  // Persist compact records only:
  // - Keep bulky `aiMeta` out of manifest.json (stored in shared `ai-cache/` or per-record `ai-meta/`).
  // - Never persist transient in-flight `aiStatus: 'pending'` to disk so restarts never stick in "识别中".
  const persistedItems = manifest.items.map((item) => {
    const needsStripAiMeta = Boolean(item.aiMeta);
    const needsResetPending = item.aiStatus === 'pending';
    if (!needsStripAiMeta && !needsResetPending) return item;
    const { aiMeta: _omitAiMeta, ...rest } = item;
    if (needsResetPending) {
      return { ...rest, aiStatus: 'idle' as const };
    }
    return rest;
  });

  const nextOnDisk: AssetLibraryManifest = {
    version: 1,
    updatedAt: new Date().toISOString(),
    items: persistedItems,
  };
  await writeAtomicFile(mainPath, JSON.stringify(nextOnDisk, null, 2));
  const nextFp = await manifestStatFingerprint(mainPath);
  if (nextFp) {
    lastKnownGoodManifestStat.set(mainPath, nextFp);
  } else {
    lastKnownGoodManifestStat.delete(mainPath);
  }
  const nextInMemory: AssetLibraryManifest = {
    version: 1,
    updatedAt: nextOnDisk.updatedAt,
    items: manifest.items,
  };
  await refreshManifestCacheFromDisk(mainPath, nextInMemory);
}

async function hydrateManifestSemanticCache(manifest: AssetLibraryManifest): Promise<void> {
  // 1. Prefer isolated per-record ai-meta (<assetId>.json) for non-shareable results (parallelized with bounded concurrency)
  const candidates = manifest.items.filter((item) => !item.aiMeta && isSafeSha256(item.sha256));
  if (candidates.length === 0) return;

  const fallbackShas = new Set<string>();
  await runAssetBoundedConcurrency(candidates, HYDRATE_SEMANTIC_CONCURRENCY, async (item) => {
    const recordMeta = await readAssetRecordAiMeta(item.id, item.sha256).catch(() => null);
    if (recordMeta) {
      item.aiMeta = recordMeta;
      if (!item.aiDescription && recordMeta.summaryZh) {
        item.aiDescription = recordMeta.summaryZh;
      }
    } else {
      fallbackShas.add(item.sha256);
    }
  });
  if (fallbackShas.size === 0) return;

  // 2. Fallback to shared content-addressed v2 ai-cache (<sha2>/<sha256>.json) in parallel
  const loaded = new Map<string, AssetAiSemanticMeta>();
  await runAssetBoundedConcurrency([...fallbackShas], HYDRATE_SEMANTIC_CONCURRENCY, async (sha) => {
    const meta = await readAssetAiCacheSemanticMeta(sha).catch(() => null);
    if (meta) loaded.set(sha, meta);
  });
  if (loaded.size === 0) return;

  for (const item of manifest.items) {
    if (item.aiMeta) continue;
    const meta = loaded.get(item.sha256);
    if (!meta) continue;
    item.aiMeta = meta;
    if (!item.aiDescription && meta.summaryZh) {
      item.aiDescription = meta.summaryZh;
    }
  }
}

export async function loadAssetManifest(): Promise<AssetLibraryManifest> {
  const mainPath = assetManifestPath();
  const bakPath = assetManifestBackupPath();
  manifestCacheDiskParseCount += 1;

  // 1. Primary manifest.json
  const mainFp = await manifestStatFingerprint(mainPath);
  if (mainFp) {
    const raw = await readFile(mainPath, 'utf8').catch(() => '');
    const parsed = parseManifestJson(raw);
    if (parsed) {
      lastKnownGoodManifestStat.set(mainPath, mainFp);
      await hydrateManifestSemanticCache(parsed);
      await refreshManifestCacheFromDisk(mainPath, parsed);
      return parsed;
    }
  }

  // 2. Fallback to manifest.json.bak
  if (existsSync(bakPath)) {
    const rawBak = await readFile(bakPath, 'utf8').catch(() => '');
    const parsedBak = parseManifestJson(rawBak);
    if (parsedBak) {
      await serializeAssetStoreWrite(async () => {
        await writeAtomicFile(mainPath, JSON.stringify(parsedBak, null, 2));
      }).catch(() => {});
      await hydrateManifestSemanticCache(parsedBak);
      await refreshManifestCacheFromDisk(mainPath, parsedBak);
      return parsedBak;
    }
  }

  // 3. Double-corrupt / missing fallback: reconstruct from blobs/ if present
  const rebuilt = await rebuildManifestFromBlobs();
  if (rebuilt.items.length > 0) {
    await serializeAssetStoreWrite(async () => {
      await writeAtomicFile(mainPath, JSON.stringify(rebuilt, null, 2));
    }).catch(() => {});
  }
  await hydrateManifestSemanticCache(rebuilt);
  await refreshManifestCacheFromDisk(mainPath, rebuilt);
  return rebuilt;
}

async function getCachedManifestIndex(): Promise<CachedManifestIndex> {
  const mainPath = assetManifestPath();
  const st = await stat(mainPath).catch(() => null);
  if (
    cachedManifestIndex &&
    cachedManifestIndex.manifestPath === mainPath &&
    st?.isFile() &&
    cachedManifestIndex.mtimeMs === st.mtimeMs &&
    cachedManifestIndex.size === st.size
  ) {
    return cachedManifestIndex;
  }

  // Single-flight coalescing so concurrent studio://assets/<id>/thumb requests parse manifest.json at most once
  const existingFlight = inFlightManifestLoads.get(mainPath);
  if (existingFlight) return existingFlight;

  const flight = (async () => {
    const manifest = await loadAssetManifest();
    return refreshManifestCacheFromDisk(mainPath, manifest);
  })();
  inFlightManifestLoads.set(mainPath, flight);
  try {
    return await flight;
  } finally {
    if (inFlightManifestLoads.get(mainPath) === flight) {
      inFlightManifestLoads.delete(mainPath);
    }
  }
}

export function isAssetVisibleForWiki(
  record: Pick<LibraryAssetRecord, 'scope' | 'wikiId'>,
  activeWikiId?: string | null,
): boolean {
  if (record.scope === 'global') return true;
  const targetWiki = typeof activeWikiId === 'string' && isSafeWikiId(activeWikiId) ? activeWikiId : null;
  return Boolean(targetWiki && record.scope === 'project' && record.wikiId === targetWiki);
}

export async function getAssetRecordById(id: string): Promise<LibraryAssetRecord | null> {
  if (!isSafeAssetId(id)) return null;
  const idx = await getCachedManifestIndex();
  return idx.byId.get(id) ?? null;
}

export async function listVisibleAssetRecordsForWiki(
  activeWikiId?: string | null,
): Promise<LibraryAssetRecord[]> {
  const idx = await getCachedManifestIndex();
  return idx.manifest.items.filter((item) => isAssetVisibleForWiki(item, activeWikiId));
}

export interface AssetAiCacheEnvelope {
  schemaVersion: typeof ASSET_AI_CACHE_SCHEMA_VERSION;
  sha256: string;
  updatedAt: string;
  visionSummary?: StudioMediaVisionSummary;
  semanticMeta?: AssetAiSemanticMeta;
}

export interface AssetRecordAiMetaEnvelope {
  schemaVersion: typeof ASSET_RECORD_AI_META_SCHEMA_VERSION;
  assetId: string;
  sha256: string;
  updatedAt: string;
  semanticMeta: AssetAiSemanticMeta;
}

const aiCacheWriteQueues = new Map<string, Promise<unknown>>();

function serializeAiCacheWrite<T>(cachePath: string, fn: () => Promise<T>): Promise<T> {
  const prev = aiCacheWriteQueues.get(cachePath) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.catch(() => {});
  aiCacheWriteQueues.set(cachePath, tail);
  void tail.finally(() => {
    if (aiCacheWriteQueues.get(cachePath) === tail) {
      aiCacheWriteQueues.delete(cachePath);
    }
  });
  return next;
}

function serializeSharedCacheSemanticMeta(meta: AssetAiSemanticMeta): Record<string, unknown> {
  return {
    ...meta,
    schemaVersion: ASSET_AI_CACHE_SCHEMA_VERSION,
  };
}

export async function readAssetAiCache(sha256: string): Promise<AssetAiCacheEnvelope | null> {
  if (!isSafeSha256(sha256)) return null;
  const cachePath = assetAiCacheAbsPath(sha256);
  if (!existsSync(cachePath)) return null;
  try {
    const raw = await readFile(cachePath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    // Strictly reject legacy v1 / unversioned cache files so old cross-project data can never leak
    if (obj.schemaVersion !== ASSET_AI_CACHE_SCHEMA_VERSION) return null;
    if (obj.sha256 !== sha256) return null;

    const rawVision =
      obj.visionSummary && typeof obj.visionSummary === 'object' && !Array.isArray(obj.visionSummary)
        ? (obj.visionSummary as StudioMediaVisionSummary)
        : null;
    const visionSummary =
      rawVision && typeof rawVision.contentHash === 'string' && typeof rawVision.screenTitle === 'string'
        ? rawVision
        : undefined;

    const rawSemantic = sanitizeAssetAiSemanticMeta(obj.semanticMeta, {
      requiredSchemaVersion: ASSET_AI_CACHE_SCHEMA_VERSION,
    });
    const semanticMeta =
      rawSemantic &&
      rawSemantic.source !== 'filename-text' &&
      (rawSemantic.contentHash === sha256 || rawSemantic.contentHash === sha256.slice(0, 16))
        ? rawSemantic
        : undefined;

    if (!visionSummary && !semanticMeta) return null;
    return {
      schemaVersion: ASSET_AI_CACHE_SCHEMA_VERSION,
      sha256,
      updatedAt: typeof obj.updatedAt === 'string' && obj.updatedAt ? obj.updatedAt : new Date().toISOString(),
      ...(visionSummary ? { visionSummary } : {}),
      ...(semanticMeta ? { semanticMeta } : {}),
    };
  } catch {
    return null;
  }
}

export async function readAssetAiCacheVisionSummary(
  sha256: string,
): Promise<StudioMediaVisionSummary | null> {
  const cached = await readAssetAiCache(sha256);
  return cached?.visionSummary ?? null;
}

export async function readAssetAiCacheSemanticMeta(
  sha256: string,
): Promise<AssetAiSemanticMeta | null> {
  const cached = await readAssetAiCache(sha256);
  return cached?.semanticMeta ?? null;
}

export async function writeAssetAiCacheVisionSummary(
  sha256: string,
  summary: StudioMediaVisionSummary,
): Promise<void> {
  if (!isSafeSha256(sha256)) {
    throw new Error(tr('无效的资源哈希'));
  }
  const cachePath = assetAiCacheAbsPath(sha256);
  await serializeAiCacheWrite(cachePath, async () => {
    const existing = await readAssetAiCache(sha256).catch(() => null);
    const payload = {
      schemaVersion: ASSET_AI_CACHE_SCHEMA_VERSION,
      sha256,
      updatedAt: new Date().toISOString(),
      visionSummary: summary,
      ...(existing?.semanticMeta
        ? { semanticMeta: serializeSharedCacheSemanticMeta(existing.semanticMeta) }
        : {}),
    };
    await writeAtomicFile(cachePath, JSON.stringify(payload, null, 2));
  });
}

export async function writeAssetAiCacheSemanticMeta(
  sha256: string,
  meta: AssetAiSemanticMeta,
): Promise<void> {
  if (!isSafeSha256(sha256)) {
    throw new Error(tr('无效的资源哈希'));
  }
  const sanitized = sanitizeAssetAiSemanticMeta(meta);
  if (!sanitized || sanitized.source === 'filename-text') {
    throw new Error(tr('无效的 AI 语义标注数据'));
  }
  const cachePath = assetAiCacheAbsPath(sha256);
  await serializeAiCacheWrite(cachePath, async () => {
    const existing = await readAssetAiCache(sha256).catch(() => null);
    const payload = {
      schemaVersion: ASSET_AI_CACHE_SCHEMA_VERSION,
      sha256,
      updatedAt: new Date().toISOString(),
      ...(existing?.visionSummary ? { visionSummary: existing.visionSummary } : {}),
      semanticMeta: serializeSharedCacheSemanticMeta(sanitized),
    };
    await writeAtomicFile(cachePath, JSON.stringify(payload, null, 2));
  });
}

export async function readAssetRecordAiMeta(
  assetId: string,
  expectedSha256: string,
): Promise<AssetAiSemanticMeta | null> {
  if (!isSafeAssetId(assetId) || !isSafeSha256(expectedSha256)) return null;
  const metaPath = assetRecordAiMetaAbsPath(assetId);
  if (!existsSync(metaPath)) return null;
  try {
    const raw = await readFile(metaPath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    if (obj.schemaVersion !== ASSET_RECORD_AI_META_SCHEMA_VERSION) return null;
    if (obj.assetId !== assetId || obj.sha256 !== expectedSha256) return null;
    const semanticMeta = sanitizeAssetAiSemanticMeta(obj.semanticMeta);
    if (!semanticMeta) return null;
    if (
      semanticMeta.contentHash !== expectedSha256 &&
      semanticMeta.contentHash !== expectedSha256.slice(0, 16)
    ) {
      return null;
    }
    return semanticMeta;
  } catch {
    return null;
  }
}

export async function writeAssetRecordAiMeta(
  assetId: string,
  sha256: string,
  meta: AssetAiSemanticMeta,
): Promise<void> {
  if (!isSafeAssetId(assetId) || !isSafeSha256(sha256)) {
    throw new Error(tr('无效的资源 ID 或哈希'));
  }
  const sanitized = sanitizeAssetAiSemanticMeta(meta);
  if (!sanitized) {
    throw new Error(tr('无效的 AI 语义标注数据'));
  }
  const metaPath = assetRecordAiMetaAbsPath(assetId);
  await serializeAiCacheWrite(metaPath, async () => {
    const payload: AssetRecordAiMetaEnvelope = {
      schemaVersion: ASSET_RECORD_AI_META_SCHEMA_VERSION,
      assetId,
      sha256,
      updatedAt: new Date().toISOString(),
      semanticMeta: sanitized,
    };
    await writeAtomicFile(metaPath, JSON.stringify(payload, null, 2));
  });
}

export async function deleteAssetRecordAiMeta(assetId: string): Promise<void> {
  if (!isSafeAssetId(assetId)) return;
  const metaPath = assetRecordAiMetaAbsPath(assetId);
  await serializeAiCacheWrite(metaPath, async () => {
    await rm(metaPath, { force: true }).catch(() => {});
  });
}

// ── Protocol resolution helper (used by studio-protocol.ts) ───────────────────

export async function resolveAssetProtocolFile(
  id: string,
  mode: 'thumb' | 'file',
): Promise<{ filePath: string; ext: string; sha256: string } | null> {
  if (!isSafeAssetId(id)) return null;
  const record = await getAssetRecordById(id);
  if (!record) return null;

  const root = assetsRootDir();
  const targetAbs =
    mode === 'thumb'
      ? await ensureAssetThumb(record)
      : assetBlobAbsPath(record.sha256, record.ext);
  if (!targetAbs || !existsSync(targetAbs)) return null;

  // Verify realpath confinement inside assetsRootDir
  try {
    const [realRoot, realTarget] = await Promise.all([realpath(root), realpath(targetAbs)]);
    if (!(realTarget === realRoot || realTarget.startsWith(realRoot + path.sep))) {
      return null;
    }
    const ext = path.extname(realTarget).toLowerCase();
    return { filePath: realTarget, ext, sha256: record.sha256 };
  } catch {
    return null;
  }
}

// ── Orphan blobs & stale .tmp cleanup ─────────────────────────────────────────

export async function sweepOrphanBlobsAndTemps(opts?: {
  minAgeMs?: number;
  manifest?: AssetLibraryManifest;
}): Promise<{ removedTemps: number; removedBlobs: number; removedThumbs: number }> {
  const minAgeMs = opts?.minAgeMs ?? ORPHAN_MIN_AGE_MS;
  const now = Date.now();
  const root = assetsRootDir();
  if (!existsSync(root)) return { removedTemps: 0, removedBlobs: 0, removedThumbs: 0 };

  const manifest = opts?.manifest ?? (await loadAssetManifest());
  const referencedShas = new Set(manifest.items.map((item) => item.sha256));

  let removedTemps = 0;
  let removedBlobs = 0;
  let removedThumbs = 0;

  const isOldEnough = (mtimeMs: number) => minAgeMs <= 0 || now - mtimeMs >= minAgeMs;

  // 1. Root stale .tmp files (manifest.json.*.tmp etc.)
  const rootEntries = await readdir(root, { withFileTypes: true }).catch(() => []);
  for (const entry of rootEntries) {
    if (!entry.isFile() || !entry.name.endsWith('.tmp')) continue;
    const full = path.join(root, entry.name);
    const st = await lstat(full).catch(() => null);
    if (st && st.isFile() && isOldEnough(st.mtimeMs)) {
      await rm(full, { force: true }).catch(() => {});
      removedTemps += 1;
    }
  }

  // 2. Sweep blobs/<sha2>/*
  const blobsDir = assetBlobsDir();
  if (existsSync(blobsDir)) {
    const buckets = await readdir(blobsDir, { withFileTypes: true }).catch(() => []);
    for (const bucket of buckets) {
      const bucketPath = path.join(blobsDir, bucket.name);
      if (bucket.isFile() && bucket.name.endsWith('.tmp')) {
        const st = await lstat(bucketPath).catch(() => null);
        if (st && isOldEnough(st.mtimeMs)) {
          await rm(bucketPath, { force: true }).catch(() => {});
          removedTemps += 1;
        }
        continue;
      }
      if (!bucket.isDirectory()) continue;
      const files = await readdir(bucketPath, { withFileTypes: true }).catch(() => []);
      for (const f of files) {
        if (!f.isFile()) continue;
        const full = path.join(bucketPath, f.name);
        const st = await lstat(full).catch(() => null);
        if (!st || !isOldEnough(st.mtimeMs)) continue;
        if (f.name.endsWith('.tmp')) {
          await rm(full, { force: true }).catch(() => {});
          removedTemps += 1;
          continue;
        }
        const m = f.name.match(/^([a-f0-9]{64})\.[a-z0-9]+$/i);
        if (m && !referencedShas.has(m[1].toLowerCase())) {
          await rm(full, { force: true }).catch(() => {});
          removedBlobs += 1;
        }
      }
    }
  }

  // 3. Sweep thumbs/<sha2>/*
  const thumbsDir = assetThumbsDir();
  if (existsSync(thumbsDir)) {
    const buckets = await readdir(thumbsDir, { withFileTypes: true }).catch(() => []);
    for (const bucket of buckets) {
      const bucketPath = path.join(thumbsDir, bucket.name);
      if (!bucket.isDirectory()) continue;
      const files = await readdir(bucketPath, { withFileTypes: true }).catch(() => []);
      for (const f of files) {
        if (!f.isFile()) continue;
        const full = path.join(bucketPath, f.name);
        const st = await lstat(full).catch(() => null);
        if (!st) continue;
        if (f.name.endsWith('.tmp')) {
          if (isOldEnough(st.mtimeMs)) {
            await rm(full, { force: true }).catch(() => {});
            removedTemps += 1;
          }
          continue;
        }
        const m = f.name.match(/^([a-f0-9]{64})\.(?:png|jpg)$/i);
        if (m && !referencedShas.has(m[1].toLowerCase())) {
          await rm(full, { force: true }).catch(() => {});
          removedThumbs += 1;
        }
      }
    }
  }

  // 4. Sweep per-record ai-meta/<assetId>.json orphans & stale .tmp files
  const recordAiMetaDir = assetRecordAiMetaDir();
  if (existsSync(recordAiMetaDir)) {
    const referencedIds = new Set(manifest.items.map((item) => item.id));
    const entries = await readdir(recordAiMetaDir, { withFileTypes: true }).catch(() => []);
    for (const f of entries) {
      if (!f.isFile()) continue;
      const full = path.join(recordAiMetaDir, f.name);
      const st = await lstat(full).catch(() => null);
      if (!st || !isOldEnough(st.mtimeMs)) continue;
      if (f.name.endsWith('.tmp')) {
        await rm(full, { force: true }).catch(() => {});
        removedTemps += 1;
        continue;
      }
      const m = f.name.match(/^(ast_[a-f0-9]{12})\.json$/);
      if (m && !referencedIds.has(m[1])) {
        await rm(full, { force: true }).catch(() => {});
      }
    }
  }

  return { removedTemps, removedBlobs, removedThumbs };
}
