import { tr } from './i18n';
import { randomUUID } from 'crypto';
import { existsSync, readdirSync } from 'fs';
import { mkdir, readFile, rm, writeFile } from 'fs/promises';
import JSZip from 'jszip';
import * as path from 'path';
import { sanitizeStyleSheetCss } from './css-sanitize';
import { readBoundedZipEntryBuffer, ZipLimitError } from './pptx-text';
import { commitStagedDirectories, type StagedDirectory } from './staged-directories';
import {
  invalidatePlaybookCache,
  isBuiltinPlaybookId,
  preparePlaybookImport,
  readInstalledPlaybook,
  resolveCustomPlaybookDir,
  sanitizePlaybookMarkdown,
  serializeCustomPlaybookFiles,
  stageCustomDeckPlaybook,
  validateSerializedPlaybookManifest,
} from './studio-playbooks';
import {
  buildCustomLayoutsHtml,
  buildLayoutsMarkdown,
  customStylesRoot,
  getStyleCatalog,
  invalidateStyleCache,
  isBuiltinStyleId,
  isSafeStyleId,
  listStyleCatalogs,
  normalizeStyleId,
  parseLayoutsFromHtml,
  readCustomStyleManifest,
  resolveStyleDir,
  sanitizeCssColorOrBackground,
  sanitizeSectionHtml,
  sanitizeSvgContent,
  sanitizeThemeOverridesRecord,
  slugifyStyleId,
  type CustomStyleManifest,
} from './ppt-styles';
import type { PptStyleId, StyleImportConflictStrategy, StyleImportResult } from './types';

export const STYLE_ARCHIVE_FORMAT_VERSION = 1;
const MAX_ARCHIVE_ENTRIES = 200;
const MAX_ARCHIVE_SINGLE_FILE_BYTES = 15 * 1024 * 1024;
const MAX_ARCHIVE_TOTAL_BYTES = 50 * 1024 * 1024;

const ALLOWED_ROOT_FILES = new Set([
  'manifest.json',
  'style.md',
  'layouts.html',
  'layouts.md',
  'shell.html',
  'preview.jpg',
]);

const ALLOWED_ASSET_EXTS = new Set([
  'png',
  'jpg',
  'jpeg',
  'webp',
  'gif',
  'svg',
  'avif',
  'css',
  'woff',
  'woff2',
  'ttf',
  'otf',
  'eot',
]);

interface ExportedStyleManifest extends CustomStyleManifest {
  formatVersion: number;
  exportedAt: string;
}

function sanitizeExportFileName(name: string): string {
  const cleaned = (name || '')
    .replace(/[\\/:*?"<>|\x00-\x1f]+/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/^-+|-+$/g, '')
    .trim()
    .slice(0, 64);
  return cleaned || tr('自定义模板');
}

function isSafeAssetFileName(name: string): boolean {
  if (!name || name.startsWith('.') || name.includes('/') || name.includes('\\') || name.includes('\0')) {
    return false;
  }
  if (name === '.' || name === '..') return false;
  const ext = path.extname(name).replace(/^\./, '').toLowerCase();
  return ALLOWED_ASSET_EXTS.has(ext);
}

function isIgnoredArchiveEntry(normalized: string): boolean {
  if (!normalized) return true;
  const parts = normalized.split('/');
  if (parts.some((p) => p === '__MACOSX')) return true;
  const base = parts[parts.length - 1];
  return base === '.DS_Store' || base === 'Thumbs.db' || base.startsWith('._');
}

function normalizeAndValidateZipPath(rawName: string): string {
  if (rawName.includes('\0')) {
    throw new Error(tr('模板包包含非法路径：{0}', rawName));
  }
  const normalized = rawName.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normalized) return '';
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error(tr('模板包包含不安全的绝对路径：{0}', rawName));
  }
  const segments = normalized.split('/');
  if (segments.some((seg) => seg === '..' || seg === '.')) {
    throw new Error(tr('模板包包含不安全的路径穿越条目：{0}', rawName));
  }
  return normalized;
}

function allocateUniqueStyleId(name: string): string {
  for (let i = 0; i < 12; i++) {
    const candidate = slugifyStyleId(name, randomUUID().slice(0, 6));
    if (!isBuiltinStyleId(candidate) && !readCustomStyleManifest(candidate)) {
      return candidate;
    }
  }
  return `custom-${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

function allocateUniqueDisplayName(baseName: string, existingNames: Set<string>): string {
  if (!existingNames.has(baseName)) return baseName;
  const first = tr('{0}（导入）', baseName);
  if (!existingNames.has(first)) return first;
  let n = 2;
  while (existingNames.has(tr('{0}（导入 {1}）', baseName, n))) n += 1;
  return tr('{0}（导入 {1}）', baseName, n);
}

export async function exportCustomStyleToZipBuffer(
  styleId: PptStyleId,
): Promise<{ buffer: Buffer; defaultFileName: string; name: string }> {
  if (isBuiltinStyleId(normalizeStyleId(styleId))) {
    throw new Error(tr('暂仅支持导出自定义模板'));
  }
  const resolved = resolveStyleDir(styleId);
  const manifest = readCustomStyleManifest(styleId);
  if (!resolved || resolved.source !== 'custom' || !manifest) {
    throw new Error(tr('未找到指定的自定义模板'));
  }

  const zip = new JSZip();
  const { sourceProjectId: _omitProjectId, ...portableManifest } = manifest;
  const exportedManifest: ExportedStyleManifest = {
    ...portableManifest,
    source: 'custom',
    formatVersion: STYLE_ARCHIVE_FORMAT_VERSION,
    exportedAt: new Date().toISOString(),
  };

  zip.file('manifest.json', JSON.stringify(exportedManifest, null, 2) + '\n');

  for (const fileName of ['layouts.html', 'style.md', 'layouts.md', 'shell.html', 'preview.jpg'] as const) {
    const full = path.join(resolved.dir, fileName);
    if (!existsSync(full)) continue;
    const content = await readFile(full);
    zip.file(fileName, content);
  }

  const assetsDir = path.join(resolved.dir, 'assets');
  if (existsSync(assetsDir)) {
    const assetEntries = readdirSync(assetsDir, { withFileTypes: true });
    for (const ent of assetEntries) {
      if (!ent.isFile() || !isSafeAssetFileName(ent.name)) continue;
      const content = await readFile(path.join(assetsDir, ent.name));
      zip.file(`assets/${ent.name}`, content);
    }
  }

  // Bundle paired custom Playbook automatically so one `.zip` shares both visual template & narrative genre!
  if (
    manifest.defaultPlaybookId &&
    !isBuiltinPlaybookId(manifest.defaultPlaybookId) &&
    resolveCustomPlaybookDir(manifest.defaultPlaybookId)
  ) {
    try {
      const pbFiles = serializeCustomPlaybookFiles(manifest.defaultPlaybookId);
      zip.file('playbook/manifest.json', pbFiles.manifestJson);
      zip.file('playbook/playbook.md', pbFiles.playbookMd);
    } catch {
      // keep visual template export succeeding even if companion playbook was removed
    }
  }

  const buffer = await zip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  });

  return {
    buffer,
    defaultFileName: `${sanitizeExportFileName(manifest.name)}.zip`,
    name: manifest.name,
  };
}

export async function importCustomStyleFromZipBuffer(
  zipBuffer: Buffer,
  opts?: {
    conflictStrategy?: StyleImportConflictStrategy;
    filePath?: string;
  },
): Promise<StyleImportResult> {
  const cRoot = customStylesRoot();
  if (!cRoot) {
    throw new Error(tr('自定义模板目录尚未初始化'));
  }

  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(zipBuffer);
  } catch {
    throw new Error(tr('无法解析 ZIP 文件，请确认选择的是有效的 Auro 模板包'));
  }

  // First pass: validate paths & detect optional single wrapper folder (e.g. re-zipped on macOS)
  const rawFiles: Array<{ path: string; entry: JSZip.JSZipObject }> = [];
  for (const [rawName, entry] of Object.entries(zip.files)) {
    const unsafeName = (entry as JSZip.JSZipObject & { unsafeOriginalName?: string }).unsafeOriginalName;
    if (unsafeName) normalizeAndValidateZipPath(unsafeName);
    const normalized = normalizeAndValidateZipPath(rawName);
    if (!normalized || isIgnoredArchiveEntry(normalized)) continue;
    if (entry.dir) continue;
    rawFiles.push({ path: normalized, entry });
  }

  if (rawFiles.length === 0) {
    throw new Error(tr('模板包为空，未找到任何模板文件'));
  }
  if (rawFiles.length > MAX_ARCHIVE_ENTRIES) {
    throw new Error(tr('模板包内文件数量过多（上限 {0} 个）', MAX_ARCHIVE_ENTRIES));
  }

  // Strip a common single wrapper directory when manifest.json sits one level down
  let stripPrefix = '';
  const hasRootManifest = rawFiles.some((f) => f.path === 'manifest.json');
  if (!hasRootManifest) {
    const firstSegments = new Set(rawFiles.map((f) => f.path.split('/')[0]));
    if (firstSegments.size === 1) {
      const prefix = `${Array.from(firstSegments)[0]}/`;
      if (rawFiles.some((f) => f.path === `${prefix}manifest.json`)) {
        stripPrefix = prefix;
      }
    }
  }

  const rootBuffers = new Map<string, Buffer>();
  const assetBuffers = new Map<string, Buffer>();
  const playbookBuffers = new Map<string, Buffer>();
  const budget = { totalBytes: 0, maxTotalBytes: MAX_ARCHIVE_TOTAL_BYTES };

  for (const { path: fullPath, entry } of rawFiles) {
    const rel = stripPrefix && fullPath.startsWith(stripPrefix) ? fullPath.slice(stripPrefix.length) : fullPath;
    const isRootFile = !rel.includes('/') && ALLOWED_ROOT_FILES.has(rel);
    const isAssetFile = rel.startsWith('assets/') && !rel.slice('assets/'.length).includes('/') && isSafeAssetFileName(rel.slice('assets/'.length));
    const isBundledPlaybookFile = rel === 'playbook/manifest.json' || rel === 'playbook/playbook.md';

    if (!isRootFile && !isAssetFile && !isBundledPlaybookFile) {
      throw new Error(tr('模板包包含不支持或不安全的文件：{0}', rel));
    }

    let buf: Buffer;
    try {
      buf = await readBoundedZipEntryBuffer(entry, {
        maxEntryBytes: MAX_ARCHIVE_SINGLE_FILE_BYTES,
        budget,
        label: tr('模板包'),
      });
    } catch (err) {
      if (err instanceof ZipLimitError) {
        if (err.totalLimit) {
          throw new Error(tr('模板包解压后体积超过 50 MB 上限'));
        }
        throw new Error(tr('模板包内单个文件过大：{0}（上限 15 MB）', rel));
      }
      throw err;
    }

    if (isRootFile) {
      rootBuffers.set(rel, buf);
    } else if (isBundledPlaybookFile) {
      playbookBuffers.set(rel.slice('playbook/'.length), buf);
    } else {
      assetBuffers.set(rel.slice('assets/'.length), buf);
    }
  }

  if (
    playbookBuffers.size > 0 &&
    (!playbookBuffers.has('manifest.json') || !playbookBuffers.has('playbook.md'))
  ) {
    throw new Error(tr('模板包内嵌的 playbook/ 目录不完整：缺少 manifest.json 或 playbook.md'));
  }

  const hasBundledPlaybook = playbookBuffers.has('manifest.json') && playbookBuffers.has('playbook.md');
  if (hasBundledPlaybook) {
    validateSerializedPlaybookManifest(playbookBuffers.get('manifest.json')!.toString('utf8'));
    const pbMdText = sanitizePlaybookMarkdown(playbookBuffers.get('playbook.md')!.toString('utf8'));
    if (pbMdText.length < 40) {
      throw new Error(tr('模板包内嵌的 playbook.md 内容过短或已损坏'));
    }
  }
  const manifestBuf = rootBuffers.get('manifest.json');
  const layoutsBuf = rootBuffers.get('layouts.html');
  if (!manifestBuf || !layoutsBuf) {
    throw new Error(tr('不是有效的 Auro 模板包：缺少 manifest.json 或 layouts.html'));
  }

  let parsedManifest: Record<string, unknown>;
  try {
    const raw = JSON.parse(manifestBuf.toString('utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('manifest must be an object');
    }
    parsedManifest = raw as Record<string, unknown>;
  } catch {
    throw new Error(tr('模板包中的 manifest.json 格式损坏，无法解析'));
  }

  if (
    parsedManifest.formatVersion !== undefined &&
    (typeof parsedManifest.formatVersion !== 'number' || parsedManifest.formatVersion > STYLE_ARCHIVE_FORMAT_VERSION)
  ) {
    throw new Error(tr('不支持的模板包版本（v{0}），请更新应用后重试', String(parsedManifest.formatVersion)));
  }

  const incomingName = String(parsedManifest.name ?? '').trim();
  if (!incomingName) {
    throw new Error(tr('模板包缺少模板名称（manifest.name）'));
  }

  const rawLayoutsHtml = layoutsBuf.toString('utf8');
  const { entries: parsedEntries } = parseLayoutsFromHtml(rawLayoutsHtml);
  if (parsedEntries.length === 0) {
    throw new Error(tr('模板包的 layouts.html 中未解析到有效版式（缺少 @layout 标注或 <section>）'));
  }

  const rawId = typeof parsedManifest.id === 'string' ? parsedManifest.id.trim() : '';
  const preferredId = rawId && isSafeStyleId(rawId) && !isBuiltinStyleId(normalizeStyleId(rawId)) ? rawId : '';
  const existing = preferredId ? readCustomStyleManifest(preferredId) : null;
  const strategy: StyleImportConflictStrategy = opts?.conflictStrategy ?? 'copy';

  if (existing && strategy === 'ask') {
    return {
      status: 'conflict',
      filePath: opts?.filePath ?? '',
      existingStyleId: existing.id,
      existingName: existing.name,
      incomingName,
      layoutCount: parsedEntries.length,
    };
  }

  const existingCustomNames = new Set(
    listStyleCatalogs()
      .filter((c) => c.source === 'custom')
      .map((c) => c.name),
  );

  let targetStyleId: string;
  let finalName = incomingName;
  let createdAt: string;
  let nextVersion: number;
  const now = new Date().toISOString();

  if (existing && strategy === 'overwrite') {
    targetStyleId = existing.id;
    createdAt = existing.createdAt || now;
    nextVersion = (existing.version ?? 1) + 1;
  } else if (existing && strategy === 'copy') {
    targetStyleId = allocateUniqueStyleId(incomingName);
    finalName = allocateUniqueDisplayName(incomingName, existingCustomNames);
    createdAt = now;
    nextVersion = 1;
  } else {
    targetStyleId = preferredId || allocateUniqueStyleId(incomingName);
    createdAt = typeof parsedManifest.createdAt === 'string' && parsedManifest.createdAt.trim() ? parsedManifest.createdAt : now;
    nextVersion = typeof parsedManifest.version === 'number' && parsedManifest.version >= 1 ? parsedManifest.version : 1;
  }

  const accentColor = sanitizeCssColorOrBackground(
    typeof parsedManifest.accentColor === 'string' ? parsedManifest.accentColor : '',
    '#1A56C2',
  );
  const pageBg = sanitizeCssColorOrBackground(
    typeof parsedManifest.pageBg === 'string' ? parsedManifest.pageBg : '',
    '#FFFFFF',
  );
  const safePalette = Array.isArray(parsedManifest.palette)
    ? parsedManifest.palette
        .map((c) => sanitizeCssColorOrBackground(typeof c === 'string' ? c : '', ''))
        .filter(Boolean)
    : [];
  const palette = safePalette.length > 0 ? safePalette : [accentColor, pageBg];
  const sampleTextTokens = Array.isArray(parsedManifest.sampleTextTokens)
    ? parsedManifest.sampleTextTokens.map((s) => String(s).trim()).filter(Boolean)
    : [];
  const keepTextTokens = Array.isArray(parsedManifest.keepTextTokens)
    ? parsedManifest.keepTextTokens.map((s) => String(s).trim()).filter(Boolean)
    : [];
  const themeOverrides = sanitizeThemeOverridesRecord(
    (parsedManifest as Record<string, unknown>).themeOverrides,
  );
  const initialDefaultPlaybookId =
    typeof parsedManifest.defaultPlaybookId === 'string' && parsedManifest.defaultPlaybookId.trim()
      ? parsedManifest.defaultPlaybookId.trim()
      : undefined;

  const finalManifest: CustomStyleManifest = {
    id: targetStyleId,
    name: finalName,
    vibe: String(parsedManifest.vibe ?? '').trim() || tr('自定义设计系统'),
    suitableFor: String(parsedManifest.suitableFor ?? tr('通用汇报与方案展示')).trim() || tr('通用汇报与方案展示'),
    accentColor,
    pageBg,
    palette,
    dnaSummary: String(parsedManifest.dnaSummary ?? '').trim(),
    source: 'custom',
    createdAt,
    updatedAt: now,
    sampleTextTokens,
    keepTextTokens,
    ...(themeOverrides ? { themeOverrides } : {}),
    ...(initialDefaultPlaybookId ? { defaultPlaybookId: initialDefaultPlaybookId } : {}),
    version: nextVersion,
  };

  const sanitizedLayoutsHtml = buildCustomLayoutsHtml({
    styleId: targetStyleId,
    name: finalManifest.name,
    pageBg: finalManifest.pageBg,
    sampleTextTokens,
    keepTextTokens,
    layouts: parsedEntries.map((entry) => ({
      meta: {
        id: entry.meta.id,
        name: entry.meta.name,
        usage: entry.meta.usage,
        capacity: entry.meta.capacity,
        images: entry.meta.images,
      },
      sectionHtml: entry.sectionHtml,
    })),
  });

  const layoutsMd =
    rootBuffers.get('layouts.md')?.toString('utf8')?.trim() ||
    buildLayoutsMarkdown(
      finalManifest.name,
      parsedEntries.map((entry) => ({
        id: entry.meta.id,
        name: entry.meta.name,
        usage: entry.meta.usage,
        capacity: entry.meta.capacity,
        images: entry.meta.images,
      })),
    );

  const styleMd = rootBuffers.get('style.md')?.toString('utf8')?.trim() ?? '';
  const rawShellHtml = rootBuffers.get('shell.html')?.toString('utf8')?.trim() ?? '';
  const sanitizedShellHtml = rawShellHtml ? sanitizeSectionHtml(rawShellHtml).trim() : '';
  const previewJpeg = rootBuffers.get('preview.jpg');

  // Resolve the companion ID before writing the manifest, including copy-on-conflict.
  await mkdir(cRoot, { recursive: true });
  const stageDir = path.join(cRoot, `.import-tmp-${randomUUID().slice(0, 8)}`);
  const targetDir = path.join(cRoot, targetStyleId);
  const staged: StagedDirectory[] = [{ stageDir, targetDir }];

  try {
    if (hasBundledPlaybook) {
      const input = preparePlaybookImport({
        manifestJson: playbookBuffers.get('manifest.json')!.toString('utf8'),
        playbookMd: playbookBuffers.get('playbook.md')!.toString('utf8'),
        conflictStrategy: strategy === 'overwrite' ? 'overwrite' : 'copy',
        pairedStyleIdOverride: targetStyleId,
      });
      if ('status' in input) throw new Error(tr('模板内嵌体裁包 ID 冲突'));
      const playbook = await stageCustomDeckPlaybook(input);
      staged.push(playbook);
      finalManifest.defaultPlaybookId = playbook.id;
    }
    await mkdir(path.join(stageDir, 'assets'), { recursive: true });
    await writeFile(path.join(stageDir, 'manifest.json'), JSON.stringify(finalManifest, null, 2) + '\n', 'utf8');
    await writeFile(path.join(stageDir, 'style.md'), styleMd ? `${styleMd}\n` : '', 'utf8');
    await writeFile(path.join(stageDir, 'layouts.html'), sanitizedLayoutsHtml, 'utf8');
    await writeFile(path.join(stageDir, 'layouts.md'), `${layoutsMd}\n`, 'utf8');
    if (sanitizedShellHtml) {
      await writeFile(path.join(stageDir, 'shell.html'), `${sanitizedShellHtml}\n`, 'utf8');
    }
    if (previewJpeg && previewJpeg.length > 0) {
      await writeFile(path.join(stageDir, 'preview.jpg'), previewJpeg);
    }
    for (const [assetName, buf] of assetBuffers.entries()) {
      const lower = assetName.toLowerCase();
      const data = lower.endsWith('.svg')
        ? Buffer.from(sanitizeSvgContent(buf.toString('utf8')), 'utf8')
        : lower.endsWith('.css')
          ? Buffer.from(sanitizeStyleSheetCss(buf.toString('utf8')), 'utf8')
          : buf;
      await writeFile(path.join(stageDir, 'assets', assetName), data);
    }

    const catalog = await commitStagedDirectories(staged, () => {
      if (hasBundledPlaybook) readInstalledPlaybook(finalManifest.defaultPlaybookId!);
      invalidateStyleCache(targetStyleId);
      const installed = getStyleCatalog(targetStyleId);
      if (!installed || (hasBundledPlaybook && installed.defaultPlaybookId !== finalManifest.defaultPlaybookId)) {
        throw new Error(tr('导入模板 {0} 后读取失败', targetStyleId));
      }
      return installed;
    });
    return { status: 'imported', catalog };
  } catch (err) {
    invalidateStyleCache(targetStyleId);
    if (hasBundledPlaybook) invalidatePlaybookCache();
    await Promise.all(staged.map(({ stageDir }) => rm(stageDir, { recursive: true, force: true }).catch(() => {})));
    throw err;
  }
}
