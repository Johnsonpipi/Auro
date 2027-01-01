import { tr } from './i18n';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import JSZip from 'jszip';
import {
  assetBlobAbsPath,
  isValidAssetKind,
  isValidIconColorMode,
  isValidLogoVariant,
  MAX_ASSET_RASTER_BYTES,
  MAX_ASSET_SVG_BYTES,
  normalizeAssetDescription,
  normalizeAssetName,
  normalizeAssetTags,
} from './asset-store';
import { readBoundedZipEntryBuffer, ZipLimitError } from './pptx-text';
import type {
  AssetImportSkippedItem,
  AssetKind,
  AssetScope,
  AssetSummary,
  AssetZipExportResult,
  AssetZipImportResult,
  IconColorMode,
  LibraryAssetRecord,
  LogoVariant,
} from './types';

export const ASSET_ZIP_MANIFEST_FILE = 'assets-manifest.json';
export const ASSET_ZIP_FORMAT_VERSION = 1;
export const MAX_ASSET_ZIP_ENTRIES = 500;
export const MAX_ASSET_ZIP_SINGLE_FILE_BYTES = MAX_ASSET_RASTER_BYTES; // 20 MB
export const MAX_ASSET_ZIP_SINGLE_SVG_BYTES = MAX_ASSET_SVG_BYTES; // 2 MB
export const MAX_ASSET_ZIP_MANIFEST_BYTES = 5 * 1024 * 1024; // 5 MB
export const MAX_ASSET_ZIP_TOTAL_BYTES = 200 * 1024 * 1024; // 200 MB
export const MAX_ASSET_ZIP_ARCHIVE_BYTES = 220 * 1024 * 1024; // 220 MB raw .zip file cap

const SUPPORTED_ZIP_IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'avif', 'svg']);

const GENERIC_DIR_SEGMENTS = new Set([
  'icons',
  'icon',
  'assets',
  'asset',
  'files',
  'file',
  'images',
  'image',
  'img',
  'media',
  'svg',
  'png',
  'jpg',
  'jpeg',
  'webp',
  'gif',
  'avif',
  'vectors',
  'vector',
  'graphics',
  'exports',
  'export',
  'pack',
  'package',
  'bundle',
  'kit',
  'logos',
  'logo',
  'products',
  'product',
  'photos',
  'photo',
  'illustrations',
  'illustration',
]);

export interface AssetZipManifestEntry {
  name: string;
  originalFileName?: string;
  kind: AssetKind;
  tags: string[];
  description: string;
  logoVariant?: LogoVariant;
  iconColorMode?: IconColorMode;
  isBrandDefault?: boolean;
  relativeFilePath: string;
  sha256?: string;
}

export interface AssetZipManifest {
  version: 1;
  exportedAt: string;
  app: 'auro-asset-library';
  packName?: string;
  items: AssetZipManifestEntry[];
}

export interface ExportAssetsToZipOptions {
  packName?: string;
  resolveBlobPath?: (record: LibraryAssetRecord) => string;
}

export interface AssetZipIngestBufferInput {
  bytes: Buffer;
  fileName: string;
  displayName?: string;
  scope?: AssetScope;
  wikiId?: string | null;
  kind?: AssetKind;
  tags?: string[];
  description?: string;
  logoVariant?: LogoVariant;
  iconColorMode?: IconColorMode;
  isBrandDefault?: boolean;
}

export interface ImportAssetsFromZipContext {
  ingestBuffer: (
    input: AssetZipIngestBufferInput,
  ) => Promise<{ asset: AssetSummary; duplicated: boolean }>;
}

export interface ImportAssetsFromZipOptions {
  scope?: AssetScope;
  wikiId?: string | null;
  kind?: AssetKind;
  tags?: string[];
}

function makeSafeSlug(raw: string, fallback: string): string {
  const cleaned = String(raw || '')
    .replace(/[\\/:*?"<>|\x00-\x1f]+/g, '-')
    .replace(/\.+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return cleaned || fallback;
}

function isIgnoredZipEntry(normalizedPath: string): boolean {
  if (!normalizedPath) return true;
  const parts = normalizedPath.split('/');
  if (parts.some((p) => p === '__MACOSX')) return true;
  const base = parts[parts.length - 1];
  return base === '.DS_Store' || base === 'Thumbs.db' || base.startsWith('._');
}

function isZipSymlinkEntry(entry: JSZip.JSZipObject): boolean {
  const perms = (entry as JSZip.JSZipObject & { unixPermissions?: number | string | null }).unixPermissions;
  if (typeof perms === 'number') {
    // Unix S_IFMT (0o170000), S_IFLNK (0o120000) in upper 16 bits or direct 16-bit mode
    const mode16 = perms > 0xffff ? (perms >>> 16) & 0xffff : perms & 0xffff;
    if ((mode16 & 0o170000) === 0o120000) return true;
  }
  return false;
}

export function normalizeAndValidateAssetZipPath(rawName: string): string {
  if (rawName.includes('\0')) {
    throw new Error(tr('资源包包含非法路径（空字节）：{0}', rawName));
  }
  const normalized = rawName.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normalized) return '';
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error(tr('资源包包含不安全的绝对路径：{0}', rawName));
  }
  const segments = normalized.split('/');
  if (segments.some((seg) => seg === '..' || seg === '.')) {
    throw new Error(tr('资源包包含不安全的路径穿越条目（Zip Slip）：{0}', rawName));
  }
  return normalized;
}

function inferKindFromDirectorySegments(dirSegments: string[]): AssetKind | undefined {
  for (let i = dirSegments.length - 1; i >= 0; i -= 1) {
    const seg = dirSegments[i].toLowerCase();
    if (seg === 'logo' || seg === 'logos' || seg === 'brand') return 'logo';
    if (seg === 'icon' || seg === 'icons') return 'icon';
    if (seg === 'product' || seg === 'products' || seg === 'screenshots') return 'product';
    if (seg === 'photo' || seg === 'photos') return 'photo';
    if (seg === 'illustration' || seg === 'illustrations') return 'illustration';
  }
  return undefined;
}

function extractDirectoryTags(relPath: string): string[] {
  const parts = relPath.split('/').slice(0, -1); // parent directory segments only
  const tags: string[] = [];
  for (const seg of parts) {
    const cleaned = seg.trim();
    if (!cleaned) continue;
    if (GENERIC_DIR_SEGMENTS.has(cleaned.toLowerCase())) continue;
    tags.push(cleaned);
  }
  return normalizeAssetTags(tags);
}

async function writeAtomicBuffer(outPath: string, buf: Buffer): Promise<void> {
  await mkdir(path.dirname(outPath), { recursive: true });
  const tmp = `${outPath}.${process.pid}-${randomBytes(4).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, buf);
    await rename(tmp, outPath);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

export async function exportAssetsToZip(
  records: LibraryAssetRecord[],
  outPath: string,
  opts?: ExportAssetsToZipOptions,
): Promise<AssetZipExportResult> {
  if (!outPath || !outPath.trim()) {
    throw new Error(tr('导出目标路径不能为空'));
  }
  const list = Array.isArray(records) ? records : [];
  const zip = new JSZip();
  const usedPaths = new Set<string>();
  const manifestItems: AssetZipManifestEntry[] = [];
  let skippedCount = 0;
  let totalRawBytes = 0;

  for (let i = 0; i < list.length; i += 1) {
    const rec = list[i];
    const blobPath = opts?.resolveBlobPath
      ? opts.resolveBlobPath(rec)
      : assetBlobAbsPath(rec.sha256, rec.ext);
    if (!blobPath || !existsSync(blobPath)) {
      skippedCount += 1;
      continue;
    }

    const st = await stat(blobPath).catch(() => null);
    if (!st || !st.isFile() || st.size <= 0) {
      skippedCount += 1;
      continue;
    }

    if (manifestItems.length >= MAX_ASSET_ZIP_ENTRIES) {
      throw new Error(
        tr('单次导出素材数量超过上限（最多 {0} 项），请分批勾选后导出', MAX_ASSET_ZIP_ENTRIES),
      );
    }
    if (totalRawBytes + st.size > MAX_ASSET_ZIP_TOTAL_BYTES) {
      throw new Error(
        tr('导出素材总大小超过 {0} MB 上限，请分批勾选后导出', Math.round(MAX_ASSET_ZIP_TOTAL_BYTES / 1048576)),
      );
    }

    let bytes: Buffer;
    try {
      bytes = await readFile(blobPath);
    } catch {
      skippedCount += 1;
      continue;
    }
    if (bytes.length === 0) {
      skippedCount += 1;
      continue;
    }
    if (totalRawBytes + bytes.length > MAX_ASSET_ZIP_TOTAL_BYTES) {
      throw new Error(
        tr('导出素材总大小超过 {0} MB 上限，请分批勾选后导出', Math.round(MAX_ASSET_ZIP_TOTAL_BYTES / 1048576)),
      );
    }
    totalRawBytes += bytes.length;

    const baseSlug = makeSafeSlug(rec.name || rec.originalFileName, `asset-${i + 1}`);
    let candidate = `files/${baseSlug}.${rec.ext}`;
    let suffix = 2;
    while (usedPaths.has(candidate.toLowerCase())) {
      candidate = `files/${baseSlug}-${suffix}.${rec.ext}`;
      suffix += 1;
    }
    usedPaths.add(candidate.toLowerCase());

    zip.file(candidate, bytes);
    manifestItems.push({
      name: rec.name,
      originalFileName: rec.originalFileName,
      kind: rec.kind,
      tags: [...rec.tags],
      description: rec.description,
      ...(rec.logoVariant ? { logoVariant: rec.logoVariant } : {}),
      ...(rec.iconColorMode ? { iconColorMode: rec.iconColorMode } : {}),
      ...(rec.isBrandDefault ? { isBrandDefault: true } : {}),
      relativeFilePath: candidate,
      sha256: rec.sha256,
    });
  }

  if (manifestItems.length === 0) {
    throw new Error(tr('没有可导出的有效素材文件'));
  }

  const manifest: AssetZipManifest = {
    version: ASSET_ZIP_FORMAT_VERSION,
    exportedAt: new Date().toISOString(),
    app: 'auro-asset-library',
    ...(opts?.packName ? { packName: opts.packName } : {}),
    items: manifestItems,
  };
  const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;
  if (Buffer.byteLength(manifestJson, 'utf8') > MAX_ASSET_ZIP_MANIFEST_BYTES) {
    throw new Error(
      tr('导出资源包清单体积超过 {0} MB 上限，请分批勾选后导出', Math.round(MAX_ASSET_ZIP_MANIFEST_BYTES / 1048576)),
    );
  }
  zip.file(ASSET_ZIP_MANIFEST_FILE, manifestJson);

  const buffer = await zip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  });

  if (buffer.length > MAX_ASSET_ZIP_ARCHIVE_BYTES) {
    throw new Error(
      tr('导出的压缩包体积超过 {0} MB 上限，请分批勾选后导出', Math.round(MAX_ASSET_ZIP_ARCHIVE_BYTES / 1048576)),
    );
  }

  await writeAtomicBuffer(outPath, buffer);

  return {
    ok: true,
    filePath: outPath,
    exportedCount: manifestItems.length,
    ...(skippedCount > 0 ? { skippedCount } : {}),
    sizeBytes: buffer.length,
  };
}

export async function importAssetsFromZip(
  zipPath: string,
  ctx: ImportAssetsFromZipContext,
  opts?: ImportAssetsFromZipOptions,
): Promise<AssetZipImportResult> {
  const st = await stat(zipPath).catch(() => null);
  if (!st || !st.isFile()) {
    throw new Error(tr('找不到指定的 .zip 资源包文件'));
  }
  if (st.size === 0) {
    throw new Error(tr('所选 .zip 文件为空'));
  }
  if (st.size > MAX_ASSET_ZIP_ARCHIVE_BYTES) {
    throw new Error(tr('压缩包体积超过 {0} MB 上限', Math.round(MAX_ASSET_ZIP_ARCHIVE_BYTES / 1048576)));
  }

  const zipBuf = await readFile(zipPath);
  return importAssetsFromZipBuffer(zipBuf, ctx, opts);
}

export async function importAssetsFromZipBuffer(
  zipBuffer: Buffer,
  ctx: ImportAssetsFromZipContext,
  opts?: ImportAssetsFromZipOptions,
): Promise<AssetZipImportResult> {
  if (!zipBuffer || zipBuffer.length === 0) {
    throw new Error(tr('所选 .zip 文件为空'));
  }
  if (zipBuffer.length > MAX_ASSET_ZIP_ARCHIVE_BYTES) {
    throw new Error(tr('压缩包体积超过 {0} MB 上限', Math.round(MAX_ASSET_ZIP_ARCHIVE_BYTES / 1048576)));
  }

  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(zipBuffer);
  } catch {
    throw new Error(tr('无法解析 ZIP 文件，请确认是有效的 .zip 压缩包'));
  }

  // Pass 1: strict security validation (Zip Slip, absolute path, symlinks, entry cap)
  const files: Array<{ path: string; entry: JSZip.JSZipObject }> = [];
  for (const [rawName, entry] of Object.entries(zip.files)) {
    const unsafeOrig = (entry as JSZip.JSZipObject & { unsafeOriginalName?: string }).unsafeOriginalName;
    if (unsafeOrig) {
      normalizeAndValidateAssetZipPath(unsafeOrig);
    }
    const normalized = normalizeAndValidateAssetZipPath(rawName);
    if (!normalized || isIgnoredZipEntry(normalized)) continue;
    if (isZipSymlinkEntry(entry)) {
      throw new Error(tr('资源包包含不安全的符号链接条目：{0}', normalized));
    }
    if (entry.dir) continue;
    files.push({ path: normalized, entry });
  }

  if (files.length === 0) {
    return { added: [], duplicates: [], skipped: [], totalEntries: 0 };
  }
  // Coarse anti-DoS cap allowing at most MAX_ASSET_ZIP_ENTRIES asset files + 1 assets-manifest.json
  if (files.length > MAX_ASSET_ZIP_ENTRIES + 1) {
    throw new Error(tr('资源包内文件数量过多（{0} 个，安全上限 {1} 个）', files.length, MAX_ASSET_ZIP_ENTRIES));
  }

  // Detect optional single wrapper directory containing assets-manifest.json BEFORE checking asset entry cap
  let stripPrefix = '';
  let manifestFileEntry = files.find((f) => f.path === ASSET_ZIP_MANIFEST_FILE) ?? null;
  if (!manifestFileEntry) {
    const topDirs = new Set(files.map((f) => f.path.split('/')[0]));
    if (topDirs.size === 1) {
      const prefix = `${Array.from(topDirs)[0]}/`;
      const nested = files.find((f) => f.path === `${prefix}${ASSET_ZIP_MANIFEST_FILE}`);
      if (nested) {
        stripPrefix = prefix;
        manifestFileEntry = nested;
      }
    }
  }

  const assetEntryCount = manifestFileEntry ? files.length - 1 : files.length;
  if (assetEntryCount > MAX_ASSET_ZIP_ENTRIES) {
    throw new Error(tr('资源包内文件数量过多（{0} 个，安全上限 {1} 个）', assetEntryCount, MAX_ASSET_ZIP_ENTRIES));
  }

  const byRelPath = new Map<string, JSZip.JSZipObject>();
  for (const f of files) {
    const rel = stripPrefix && f.path.startsWith(stripPrefix) ? f.path.slice(stripPrefix.length) : f.path;
    byRelPath.set(rel, f.entry);
  }

  const budget = { totalBytes: 0, maxTotalBytes: MAX_ASSET_ZIP_TOTAL_BYTES };
  const added: AssetSummary[] = [];
  const duplicates: AssetSummary[] = [];
  const skipped: AssetImportSkippedItem[] = [];
  const baseTags = normalizeAssetTags(opts?.tags);

  const readEntryBounded = async (relPath: string, entry: JSZip.JSZipObject): Promise<Buffer> => {
    const ext = path.posix.extname(relPath).replace(/^\./, '').toLowerCase();
    const maxEntryBytes = ext === 'svg' ? MAX_ASSET_ZIP_SINGLE_SVG_BYTES : MAX_ASSET_ZIP_SINGLE_FILE_BYTES;
    try {
      return await readBoundedZipEntryBuffer(entry, {
        maxEntryBytes,
        budget,
        label: tr('资源包'),
      });
    } catch (err) {
      if (err instanceof ZipLimitError) {
        throw err;
      }
      throw new Error(tr('解压条目失败（{0}）：{1}', relPath, err instanceof Error ? err.message : String(err)));
    }
  };

  // Mode 1: Manifest-driven brand/icon pack
  if (manifestFileEntry) {
    // Manifest uses an independent 5 MB budget so it never deducts from the 200 MB asset payload budget
    const manifestBudget = { totalBytes: 0, maxTotalBytes: MAX_ASSET_ZIP_MANIFEST_BYTES };
    const manifestBuf = await readBoundedZipEntryBuffer(manifestFileEntry.entry, {
      maxEntryBytes: MAX_ASSET_ZIP_MANIFEST_BYTES,
      budget: manifestBudget,
      label: tr('资源包清单'),
    });
    let parsed: unknown;
    try {
      parsed = JSON.parse(manifestBuf.toString('utf8'));
    } catch {
      throw new Error(tr('资源包中的 assets-manifest.json 格式损坏，无法解析'));
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(tr('资源包中的 assets-manifest.json 结构无效'));
    }
    const mf = parsed as Record<string, unknown>;
    if (mf.version !== 1 || !Array.isArray(mf.items)) {
      throw new Error(tr('不支持的资源包清单版本或缺少 items 列表'));
    }
    if (mf.items.length > MAX_ASSET_ZIP_ENTRIES) {
      throw new Error(tr('资源包清单条目数超过上限（{0} 个）', MAX_ASSET_ZIP_ENTRIES));
    }

    const totalEntries = mf.items.length;
    for (const rawItem of mf.items) {
      if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
        skipped.push({ name: tr('(无效清单条目)'), reason: tr('清单条目格式无效') });
        continue;
      }
      const item = rawItem as Record<string, unknown>;
      const rawRel = typeof item.relativeFilePath === 'string' ? item.relativeFilePath : '';
      let safeRel: string;
      try {
        safeRel = normalizeAndValidateAssetZipPath(rawRel);
      } catch (err) {
        throw err;
      }
      const itemName = normalizeAssetName(
        typeof item.name === 'string' ? item.name : path.posix.basename(safeRel),
        tr('未命名素材'),
      );
      if (!safeRel) {
        skipped.push({ name: itemName, reason: tr('清单缺少 relativeFilePath') });
        continue;
      }
      const entry = byRelPath.get(safeRel);
      if (!entry) {
        skipped.push({ name: itemName, reason: tr('压缩包中缺少文件：{0}', safeRel) });
        continue;
      }

      const bytes = await readEntryBounded(safeRel, entry);
      const manifestTags = normalizeAssetTags(item.tags);
      const mergedTags = normalizeAssetTags([...manifestTags, ...baseTags]);
      const originalFileName =
        typeof item.originalFileName === 'string' && item.originalFileName.trim()
          ? path.posix.basename(item.originalFileName.trim())
          : path.posix.basename(safeRel);

      try {
        const res = await ctx.ingestBuffer({
          bytes,
          fileName: originalFileName,
          displayName: itemName,
          scope: opts?.scope,
          wikiId: opts?.wikiId,
          kind: opts?.kind ?? (isValidAssetKind(item.kind) ? item.kind : undefined),
          tags: mergedTags,
          description: normalizeAssetDescription(item.description),
          logoVariant: isValidLogoVariant(item.logoVariant) ? item.logoVariant : undefined,
          iconColorMode: isValidIconColorMode(item.iconColorMode) ? item.iconColorMode : undefined,
          isBrandDefault: item.isBrandDefault === true,
        });
        if (res.duplicated) duplicates.push(res.asset);
        else added.push(res.asset);
      } catch (err) {
        skipped.push({ name: itemName, reason: err instanceof Error ? err.message : String(err) });
      }
    }

    return { added, duplicates, skipped, totalEntries };
  }

  // Mode 2: Third-party icon/asset pack without manifest (scan supported image/SVG files, auto-tag from folders)
  const imageFiles = files.filter((f) => {
    const ext = path.posix.extname(f.path).replace(/^\./, '').toLowerCase();
    return SUPPORTED_ZIP_IMAGE_EXTS.has(ext);
  });

  const totalEntries = imageFiles.length;
  for (const { path: relPath, entry } of imageFiles) {
    const baseName = path.posix.basename(relPath);
    const bytes = await readEntryBounded(relPath, entry);
    const dirSegments = relPath.split('/').slice(0, -1);
    const autoDirTags = extractDirectoryTags(relPath);
    const inferredDirKind = inferKindFromDirectorySegments(dirSegments);
    const mergedTags = normalizeAssetTags([...autoDirTags, ...baseTags]);

    try {
      const res = await ctx.ingestBuffer({
        bytes,
        fileName: baseName,
        scope: opts?.scope,
        wikiId: opts?.wikiId,
        kind: opts?.kind ?? inferredDirKind,
        tags: mergedTags,
      });
      if (res.duplicated) duplicates.push(res.asset);
      else added.push(res.asset);
    } catch (err) {
      skipped.push({ name: relPath, reason: err instanceof Error ? err.message : String(err) });
    }
  }

  return { added, duplicates, skipped, totalEntries };
}
