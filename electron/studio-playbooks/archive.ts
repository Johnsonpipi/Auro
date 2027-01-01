/**
 * Cross-machine `.zip` export & import for custom `DeckPlaybook` packages.
 * Supports both standalone `.playbook.zip` archives and embedded `playbook/` subtrees
 * inside custom visual template `.zip` archives.
 */

import { tr } from '../i18n';
import JSZip from 'jszip';
import { readBoundedZipEntryBuffer } from '../pptx-text';
import type {
  DeckPlaybookId,
  PlaybookImportResult,
  StyleImportConflictStrategy,
} from '../types';
import { allocateUniquePlaybookId, saveCustomDeckPlaybook, type SaveCustomPlaybookInput } from './extractor';
import {
  customPlaybooksRoot,
  DeckPlaybookManifest,
  isBuiltinPlaybookId,
  isSafePlaybookId,
  listDeckPlaybooks,
  toPlaybookCatalogItem,
} from './registry';

export const PLAYBOOK_ARCHIVE_FORMAT_VERSION = 1;
const MAX_PLAYBOOK_ZIP_ENTRIES = 24;
const MAX_PLAYBOOK_FILE_BYTES = 1024 * 1024; // 1 MB per file is more than enough for manifest + markdown

interface ExportedPlaybookManifest extends DeckPlaybookManifest {
  archiveKind: 'auro-playbook';
  formatVersion: number;
  exportedAt: string;
}

function sanitizeExportName(name: string): string {
  const cleaned = String(name || '')
    .replace(/[\\/:*?"<>|\x00-\x1f]+/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/^-+|-+$/g, '')
    .trim()
    .slice(0, 64);
  return cleaned || tr('自定义体裁包');
}

function validateZipEntryPath(rawName: string): string {
  if (rawName.includes('\0')) {
    throw new Error(tr('体裁包包含非法路径：{0}', rawName));
  }
  const normalized = rawName.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normalized) return '';
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error(tr('体裁包包含不安全的绝对路径：{0}', rawName));
  }
  const segments = normalized.split('/');
  if (segments.some((seg) => seg === '..' || seg === '.')) {
    throw new Error(tr('体裁包包含不安全的路径穿越条目：{0}', rawName));
  }
  return normalized;
}

function isIgnoredZipEntry(normalized: string): boolean {
  if (!normalized) return true;
  const parts = normalized.split('/');
  if (parts.some((p) => p === '__MACOSX')) return true;
  const base = parts[parts.length - 1];
  return base === '.DS_Store' || base === 'Thumbs.db' || base.startsWith('._');
}

function allocateUniquePlaybookDisplayName(baseName: string, existingNames: Set<string>): string {
  if (!existingNames.has(baseName)) return baseName;
  const first = tr('{0}（导入）', baseName);
  if (!existingNames.has(first)) return first;
  let n = 2;
  while (existingNames.has(tr('{0}（导入 {1}）', baseName, n))) n += 1;
  return tr('{0}（导入 {1}）', baseName, n);
}

export function serializeCustomPlaybookFiles(
  playbookId: DeckPlaybookId,
): { manifestJson: string; playbookMd: string; name: string } {
  if (isBuiltinPlaybookId(playbookId)) {
    throw new Error(tr('暂仅支持导出自定义体裁包'));
  }
  const loaded = listDeckPlaybooks().find((pb) => pb.id === playbookId && pb.source === 'custom');
  if (!loaded) {
    throw new Error(tr('未找到指定的自定义体裁包'));
  }
  const exported: ExportedPlaybookManifest = {
    id: loaded.id,
    version: loaded.version,
    name: loaded.name,
    summary: loaded.summary,
    defaultDeliveryMode: loaded.defaultDeliveryMode,
    defaultChromeMode: loaded.defaultChromeMode,
    defaultProjectTitleFallback: loaded.defaultProjectTitleFallback,
    defaultChapterFallback: loaded.defaultChapterFallback,
    recommendedArchetypes: loaded.recommendedArchetypes,
    copyPolicy: loaded.copyPolicy,
    ...(loaded.triggerKeywords?.length ? { triggerKeywords: loaded.triggerKeywords } : {}),
    ...(loaded.pairedStyleId ? { pairedStyleId: loaded.pairedStyleId } : {}),
    ...(loaded.createdAt ? { createdAt: loaded.createdAt } : {}),
    ...(loaded.updatedAt ? { updatedAt: loaded.updatedAt } : {}),
    archiveKind: 'auro-playbook',
    formatVersion: PLAYBOOK_ARCHIVE_FORMAT_VERSION,
    exportedAt: new Date().toISOString(),
  };

  return {
    manifestJson: JSON.stringify(exported, null, 2) + '\n',
    playbookMd: `${loaded.playbookMd.trim()}\n`,
    name: loaded.name,
  };
}

export async function exportCustomPlaybookToZipBuffer(
  playbookId: DeckPlaybookId,
): Promise<{ buffer: Buffer; defaultFileName: string; name: string }> {
  const { manifestJson, playbookMd, name } = serializeCustomPlaybookFiles(playbookId);
  const zip = new JSZip();
  zip.file('manifest.json', manifestJson);
  zip.file('playbook.md', playbookMd);

  const buffer = await zip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  });

  return {
    buffer,
    defaultFileName: `${sanitizeExportName(name)}.playbook.zip`,
    name,
  };
}

export function validateSerializedPlaybookManifest(manifestJson: string): {
  parsed: Record<string, unknown>;
  incomingName: string;
  summary: string;
} {
  let parsed: Record<string, unknown>;
  try {
    const raw = JSON.parse(manifestJson) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid');
    parsed = raw as Record<string, unknown>;
  } catch {
    throw new Error(tr('体裁包 manifest.json 格式无效'));
  }

  if (
    parsed.formatVersion !== undefined &&
    (typeof parsed.formatVersion !== 'number' ||
      !Number.isFinite(parsed.formatVersion) ||
      parsed.formatVersion < 1 ||
      parsed.formatVersion > PLAYBOOK_ARCHIVE_FORMAT_VERSION)
  ) {
    throw new Error(tr('不支持的体裁包版本（v{0}），请更新应用后重试', String(parsed.formatVersion)));
  }

  const incomingName = String(parsed.name || '').trim().slice(0, 48);
  const summary = String(parsed.summary || '').trim().slice(0, 240);
  if (!incomingName || !summary) {
    throw new Error(tr('体裁包 manifest.json 缺少有效的 name 或 summary'));
  }
  return { parsed, incomingName, summary };
}

interface SerializedPlaybookImport {
  manifestJson: string;
  playbookMd: string;
  conflictStrategy?: StyleImportConflictStrategy;
  filePath?: string;
  pairedStyleIdOverride?: string;
}

export function preparePlaybookImport(
  params: SerializedPlaybookImport,
): SaveCustomPlaybookInput | Extract<PlaybookImportResult, { status: 'conflict' }> {
  if (!customPlaybooksRoot()) {
    throw new Error(tr('自定义体裁包目录尚未初始化'));
  }

  const { parsed, incomingName, summary } = validateSerializedPlaybookManifest(params.manifestJson);

  const rawId = typeof parsed.id === 'string' ? parsed.id.trim().toLowerCase() : '';
  const candidateId =
    isSafePlaybookId(rawId) && !isBuiltinPlaybookId(rawId)
      ? rawId
      : allocateUniquePlaybookId(incomingName);

  const existingCustom = listDeckPlaybooks().find((pb) => pb.id === candidateId && pb.source === 'custom');
  const strategy = params.conflictStrategy ?? 'ask';

  if (existingCustom && strategy === 'ask') {
    return {
      status: 'conflict',
      filePath: params.filePath || '',
      existingPlaybookId: existingCustom.id,
      existingName: existingCustom.name,
      incomingName,
    };
  }

  let targetId = candidateId;
  let finalName = incomingName;
  if (existingCustom && strategy === 'copy') {
    targetId = allocateUniquePlaybookId(candidateId);
    const existingNames = new Set(listDeckPlaybooks().map((pb) => pb.name));
    finalName = allocateUniquePlaybookDisplayName(incomingName, existingNames);
  }

  const rawPolicy =
    parsed.copyPolicy && typeof parsed.copyPolicy === 'object' && !Array.isArray(parsed.copyPolicy)
      ? (parsed.copyPolicy as Record<string, unknown>)
      : {};

  return {
    id: targetId,
    name: finalName,
    summary,
    defaultDeliveryMode: parsed.defaultDeliveryMode as never,
    defaultChromeMode: parsed.defaultChromeMode as never,
    defaultProjectTitleFallback:
      typeof parsed.defaultProjectTitleFallback === 'string' ? parsed.defaultProjectTitleFallback : undefined,
    defaultChapterFallback:
      typeof parsed.defaultChapterFallback === 'string' ? parsed.defaultChapterFallback : undefined,
    recommendedArchetypes: Array.isArray(parsed.recommendedArchetypes)
      ? (parsed.recommendedArchetypes as never[])
      : undefined,
    copyPolicy: {
      ...(typeof rawPolicy.requireConclusion === 'boolean'
        ? { requireConclusion: rawPolicy.requireConclusion }
        : {}),
      ...(typeof rawPolicy.allowActionStepList === 'boolean'
        ? { allowActionStepList: rawPolicy.allowActionStepList }
        : {}),
      ...(typeof rawPolicy.allowBreadcrumbArrows === 'boolean'
        ? { allowBreadcrumbArrows: rawPolicy.allowBreadcrumbArrows }
        : {}),
      ...(typeof rawPolicy.titleMaxChars === 'number' ? { titleMaxChars: rawPolicy.titleMaxChars } : {}),
    },
    triggerKeywords: Array.isArray(parsed.triggerKeywords)
      ? parsed.triggerKeywords.map((k) => String(k || ''))
      : undefined,
    pairedStyleId:
      params.pairedStyleIdOverride ??
      (typeof parsed.pairedStyleId === 'string' ? parsed.pairedStyleId : undefined),
    playbookMd: params.playbookMd,
    overwrite: true,
  };
}

export async function installPlaybookFromSerializedFiles(params: SerializedPlaybookImport): Promise<PlaybookImportResult> {
  const input = preparePlaybookImport(params);
  if ('status' in input) return input;
  const saved = await saveCustomDeckPlaybook(input);
  return {
    status: 'imported',
    playbook: toPlaybookCatalogItem(saved),
  };
}

/**
 * Inspect whether a `.zip` buffer is a standalone Auro Playbook archive (vs a visual style template archive).
 */
export async function isStandalonePlaybookZipBuffer(zipBuffer: Buffer): Promise<boolean> {
  try {
    const zip = await JSZip.loadAsync(zipBuffer);
    const names = Object.entries(zip.files)
      .filter(([, e]) => !e.dir)
      .map(([n]) => n.replace(/\\/g, '/'))
      .filter((n) => !isIgnoredZipEntry(n));
    const hasPlaybookMd = names.some((n) => n === 'playbook.md' || /^[^/]+\/playbook\.md$/.test(n));
    const hasLayoutsHtml = names.some((n) => n === 'layouts.html' || /^[^/]+\/layouts\.html$/.test(n));
    return hasPlaybookMd && !hasLayoutsHtml;
  } catch {
    return false;
  }
}

export async function importCustomPlaybookFromZipBuffer(
  zipBuffer: Buffer,
  opts?: {
    conflictStrategy?: StyleImportConflictStrategy;
    filePath?: string;
  },
): Promise<PlaybookImportResult> {
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(zipBuffer);
  } catch {
    throw new Error(tr('无法解析 ZIP 文件，请确认选择的是有效的 Auro 体裁包'));
  }

  const entries: Array<{ path: string; entry: JSZip.JSZipObject }> = [];
  for (const [rawName, entry] of Object.entries(zip.files)) {
    const unsafeName = (entry as JSZip.JSZipObject & { unsafeOriginalName?: string }).unsafeOriginalName;
    if (unsafeName) validateZipEntryPath(unsafeName);
    const normalized = validateZipEntryPath(rawName);
    if (!normalized || isIgnoredZipEntry(normalized) || entry.dir) continue;
    entries.push({ path: normalized, entry });
  }

  if (entries.length === 0) {
    throw new Error(tr('体裁包为空'));
  }
  if (entries.length > MAX_PLAYBOOK_ZIP_ENTRIES) {
    throw new Error(tr('体裁包文件数量超出限制（上限 {0} 个）', MAX_PLAYBOOK_ZIP_ENTRIES));
  }

  let prefix = '';
  if (!entries.some((e) => e.path === 'manifest.json')) {
    const roots = new Set(entries.map((e) => e.path.split('/')[0]));
    if (roots.size === 1) {
      const candidate = `${[...roots][0]}/`;
      if (entries.some((e) => e.path === `${candidate}manifest.json`)) {
        prefix = candidate;
      }
    }
  }

  const manifestEntry = entries.find((e) => e.path === `${prefix}manifest.json`);
  const mdEntry = entries.find((e) => e.path === `${prefix}playbook.md`);
  if (!manifestEntry || !mdEntry) {
    throw new Error(tr('体裁包缺少必需的 manifest.json 或 playbook.md'));
  }

  for (const e of entries) {
    const rel = prefix && e.path.startsWith(prefix) ? e.path.slice(prefix.length) : e.path;
    if (rel !== 'manifest.json' && rel !== 'playbook.md') {
      throw new Error(tr('体裁包包含不允许的文件条目：{0}', rel));
    }
  }

  const budget = { totalBytes: 0, maxTotalBytes: MAX_PLAYBOOK_FILE_BYTES * 2 };
  const manifestBuf = await readBoundedZipEntryBuffer(manifestEntry.entry, {
    maxEntryBytes: MAX_PLAYBOOK_FILE_BYTES,
    budget,
    label: tr('体裁包 manifest.json'),
  });
  const mdBuf = await readBoundedZipEntryBuffer(mdEntry.entry, {
    maxEntryBytes: MAX_PLAYBOOK_FILE_BYTES,
    budget,
    label: tr('体裁包 playbook.md'),
  });

  return installPlaybookFromSerializedFiles({
    manifestJson: manifestBuf.toString('utf8'),
    playbookMd: mdBuf.toString('utf8'),
    conflictStrategy: opts?.conflictStrategy,
    filePath: opts?.filePath,
  });
}
