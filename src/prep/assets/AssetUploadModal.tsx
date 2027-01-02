import { tr, uiLocale } from '../../../electron/i18n';
import { useUiLocale } from '../../shared/useUiLocale';
import {
  RiAddLine,
  RiCheckLine,
  RiCloseLine,
  RiDeleteBinLine,
  RiImageLine,
  RiLoader4Line,
  RiUploadCloud2Line,
} from '@remixicon/react';
import { App as AntApp } from 'antd';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type {
  AssetImportResult,
  AssetKind,
  AssetScope,
  AssetSummary,
  WikiSummary,
} from '../../../electron/types';
import { api } from '../../api';
import { isOverlayElementVisible } from '../../shared/overlayGuard';
import { isWindowsChrome } from '../../shared/platform';
import { useStudioTheme } from '../studio/studioTheme';
import { AssetSelect, type AssetSelectOption } from './AssetSelect';
import {
  ASSET_FILE_INPUT_ACCEPT,
  ASSET_KIND_META,
  ASSET_KIND_ORDER,
  cleanAssetRpcError,
  deriveDisplayNameFromFilename,
  formatAssetBytes,
  inferAssetKindFromFileName,
} from './assetUrl';

const UPLOAD_TOP_OVERLAY_SELECTOR = [
  '.ast-select-menu',
  '.ast-modal-backdrop',
  '.ant-modal-wrap:not([style*="display: none"])',
  '.ant-modal-root .ant-modal',
  '.ant-popover:not(.ant-popover-hidden)',
  '.ant-dropdown:not(.ant-dropdown-hidden)',
  '.ant-select-dropdown:not(.ant-select-dropdown-hidden)',
].join(', ');

function getOverlayStackZIndex(el: Element): number {
  let cur: Element | null = el;
  while (cur && cur !== document.body && cur !== document.documentElement) {
    const z = Number.parseInt(window.getComputedStyle(cur).zIndex || '', 10);
    if (Number.isFinite(z)) return z;
    cur = cur.parentElement;
  }
  return 0;
}

export interface StagedUploadItem {
  id: string;
  source: 'path' | 'file' | 'svg-text';
  filePath?: string;
  file?: File;
  svgText?: string;
  originalName: string;
  name: string;
  kind: AssetKind | 'auto';
  description: string;
  sizeBytes?: number;
  previewObjectUrl?: string;
}

let stagedSeq = 0;
function nextStagedId(): string {
  stagedSeq += 1;
  return `stg_${Date.now()}_${stagedSeq}`;
}

export function buildStagedUploadItems(
  paths: string[],
  files: File[] = [],
  svgTexts: Array<{ name: string; svgText: string }> = [],
): StagedUploadItem[] {
  const out: StagedUploadItem[] = [];
  const seenPaths = new Set<string>();

  for (const fp of paths) {
    const clean = fp.trim();
    if (!clean || seenPaths.has(clean)) continue;
    seenPaths.add(clean);
    const originalName = clean.replace(/^.*[/\\]/, '') || 'asset';
    out.push({
      id: nextStagedId(),
      source: 'path',
      filePath: clean,
      originalName,
      name: deriveDisplayNameFromFilename(originalName),
      kind: 'auto',
      description: '',
    });
  }

  for (const file of files) {
    let nativePath = '';
    try {
      nativePath = api.pathForFile?.(file) || '';
    } catch {
      nativePath = '';
    }
    const previewObjectUrl =
      typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
        ? URL.createObjectURL(file)
        : undefined;
    if (nativePath && !seenPaths.has(nativePath)) {
      seenPaths.add(nativePath);
      out.push({
        id: nextStagedId(),
        source: 'path',
        filePath: nativePath,
        file,
        originalName: file.name || 'image',
        name: deriveDisplayNameFromFilename(file.name || 'image'),
        kind: 'auto',
        description: '',
        sizeBytes: file.size,
        previewObjectUrl,
      });
    } else if (!nativePath) {
      out.push({
        id: nextStagedId(),
        source: 'file',
        file,
        originalName: file.name || 'clipboard-image.png',
        name: deriveDisplayNameFromFilename(file.name || tr('剪贴板图片')),
        kind: 'auto',
        description: '',
        sizeBytes: file.size,
        previewObjectUrl,
      });
    } else if (previewObjectUrl) {
      URL.revokeObjectURL(previewObjectUrl);
    }
  }

  for (const entry of svgTexts) {
    const cleanSvg = entry.svgText.trim();
    if (!cleanSvg) continue;
    out.push({
      id: nextStagedId(),
      source: 'svg-text',
      svgText: cleanSvg,
      originalName: entry.name || 'pasted-icon.svg',
      name: deriveDisplayNameFromFilename(entry.name || tr('粘贴矢量图标')),
      kind: 'auto',
      description: '',
      sizeBytes: new Blob([cleanSvg]).size,
    });
  }

  return out;
}

export interface AssetUploadModalProps {
  open: boolean;
  initialItems: StagedUploadItem[];
  wikis?: WikiSummary[];
  defaultScope?: AssetScope;
  defaultWikiId?: string | null;
  defaultKind?: AssetKind | 'auto';
  lockScope?: { scope: AssetScope; wikiId?: string | null };
  zIndex?: number;
  onClose(): void;
  onImported?(result: AssetImportResult): void;
  onLocateAsset?(asset: AssetSummary): void;
}

export const AssetUploadModal = memo(function AssetUploadModal({
  open,
  initialItems,
  wikis = [],
  defaultScope = 'global',
  defaultWikiId = null,
  defaultKind = 'auto',
  lockScope,
  zIndex,
  onClose,
  onImported,
  onLocateAsset,
}: AssetUploadModalProps) {
  useUiLocale();
  const { message } = AntApp.useApp();
  const studioTheme = useStudioTheme();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  const activeWikis = useMemo(() => wikis.filter((w) => !w.archived), [wikis]);
  const firstActiveWikiIdRef = useRef(activeWikis[0]?.id ?? '');
  firstActiveWikiIdRef.current = activeWikis[0]?.id ?? '';
  const [items, setItems] = useState<StagedUploadItem[]>([]);
  const [scope, setScope] = useState<AssetScope>(lockScope?.scope ?? defaultScope);
  const [wikiId, setWikiId] = useState<string>(
    lockScope?.wikiId ?? defaultWikiId ?? activeWikis[0]?.id ?? '',
  );
  const [batchKind, setBatchKind] = useState<AssetKind | 'auto'>(defaultKind);
  const [tagsText, setTagsText] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [report, setReport] = useState<AssetImportResult | null>(null);

  const itemsRef = useRef<StagedUploadItem[]>([]);
  itemsRef.current = items;
  const wasOpenRef = useRef(false);
  const prevInitialItemsRef = useRef<StagedUploadItem[]>(initialItems);

  const revokeUrls = useCallback((list: StagedUploadItem[]) => {
    for (const item of list) {
      if (item.previewObjectUrl) {
        try {
          URL.revokeObjectURL(item.previewObjectUrl);
        } catch {
          /* ignore */
        }
      }
    }
  }, []);

  const revokeDisplacedUrls = useCallback((prevList: StagedUploadItem[], nextList: StagedUploadItem[]) => {
    const retained = new Set<string>();
    for (const item of nextList) {
      if (item.previewObjectUrl) retained.add(item.previewObjectUrl);
    }
    for (const item of prevList) {
      if (item.previewObjectUrl && !retained.has(item.previewObjectUrl)) {
        try {
          URL.revokeObjectURL(item.previewObjectUrl);
        } catch {
          /* ignore */
        }
      }
    }
  }, []);

  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      prevInitialItemsRef.current = initialItems;
      revokeUrls(itemsRef.current);
      setItems([]);
      setReport(null);
      setSubmitting(false);
      setDragOver(false);
      return;
    }
    const justOpened = !wasOpenRef.current;
    const initialItemsChanged = initialItems !== prevInitialItemsRef.current;
    wasOpenRef.current = true;
    prevInitialItemsRef.current = initialItems;
    if (justOpened) {
      revokeDisplacedUrls(itemsRef.current, initialItems);
      setItems(initialItems);
      setScope(lockScope?.scope ?? defaultScope);
      setWikiId(lockScope?.wikiId ?? defaultWikiId ?? firstActiveWikiIdRef.current);
      setBatchKind(defaultKind);
      setTagsText('');
      setDragOver(false);
      setReport(null);
      requestAnimationFrame(() => dialogRef.current?.focus());
    } else if (initialItemsChanged && initialItems.length > 0) {
      const existingIds = new Set(itemsRef.current.map((it) => it.id));
      const fresh = initialItems.filter((it) => !existingIds.has(it.id));
      if (fresh.length > 0) {
        setItems((prev) => [...prev, ...fresh]);
        setReport(null);
      }
    }
  }, [
    open,
    initialItems,
    lockScope?.scope,
    lockScope?.wikiId,
    defaultScope,
    defaultWikiId,
    defaultKind,
    revokeUrls,
    revokeDisplacedUrls,
  ]);

  useEffect(() => {
    return () => {
      revokeUrls(itemsRef.current);
    };
  }, [revokeUrls]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || submitting || e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
      const selfZ = zIndex ?? 58;
      const stacked = document.querySelectorAll(UPLOAD_TOP_OVERLAY_SELECTOR);
      for (let i = 0; i < stacked.length; i += 1) {
        const node = stacked[i];
        if (!isOverlayElementVisible(node)) continue;
        if (getOverlayStackZIndex(node) > selfZ) return;
      }
      e.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, submitting, zIndex, onClose]);

  // Support direct ⌘V / Ctrl+V clipboard image or <svg> paste while upload modal is open
  useEffect(() => {
    if (!open || submitting) return;
    const onPaste = (e: ClipboardEvent) => {
      const target = e.target instanceof HTMLElement ? e.target : null;
      if (target && (target.matches('input, textarea') || target.isContentEditable)) {
        return;
      }
      const cd = e.clipboardData;
      if (!cd) return;
      const pastedFiles: File[] = [];
      for (const item of Array.from(cd.items)) {
        if (item.kind === 'file') {
          const f = item.getAsFile();
          if (f && (f.type.startsWith('image/') || /\.svg$/i.test(f.name))) {
            pastedFiles.push(f);
          }
        }
      }
      if (pastedFiles.length === 0 && cd.files.length > 0) {
        for (const f of Array.from(cd.files)) {
          if (f.type.startsWith('image/') || /\.svg$/i.test(f.name)) {
            pastedFiles.push(f);
          }
        }
      }
      const svgTexts: Array<{ name: string; svgText: string }> = [];
      if (pastedFiles.length === 0) {
        const plain = cd.getData('text/plain')?.trim() || '';
        if (/^<svg\b[\s\S]*<\/svg>$/i.test(plain)) {
          svgTexts.push({ name: 'pasted-icon.svg', svgText: plain });
        }
      }
      if (pastedFiles.length === 0 && svgTexts.length === 0) return;
      e.preventDefault();
      const next = buildStagedUploadItems([], pastedFiles, svgTexts);
      if (next.length > 0) {
        setItems((prev) => [...prev, ...next]);
        setReport(null);
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [open, submitting]);

  const scopeOptions = useMemo<AssetSelectOption<string>[]>(
    () => [
      { value: 'global', label: tr('全局通用资源库') },
      ...activeWikis.map((w) => ({
        value: `wiki:${w.id}`,
        label: w.name,
        group: tr('项目空间'),
      })),
    ],
    [uiLocale(), activeWikis],
  );

  const batchKindOptions = useMemo<AssetSelectOption<AssetKind | 'auto'>[]>(
    () => [
      { value: 'auto', label: tr('自动识别分类') },
      ...ASSET_KIND_ORDER.map((k) => ({
        value: k,
        label: ASSET_KIND_META[k].label,
        group: tr('指定分类'),
      })),
    ],
    [uiLocale()],
  );

  const handleAddLocalFiles = useCallback((fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    const next = buildStagedUploadItems([], Array.from(fileList));
    setItems((prev) => [...prev, ...next]);
    setReport(null);
  }, []);

  const handleRemoveItem = useCallback((id: string) => {
    setItems((prev) => {
      const target = prev.find((i) => i.id === id);
      if (target?.previewObjectUrl) {
        try {
          URL.revokeObjectURL(target.previewObjectUrl);
        } catch {
          /* ignore */
        }
      }
      return prev.filter((i) => i.id !== id);
    });
  }, []);

  const handleQuickNativePick = useCallback(async () => {
    if (submitting) return;
    const effectiveScope = lockScope?.scope ?? scope;
    const effectiveWiki = effectiveScope === 'project' ? (lockScope?.wikiId ?? wikiId) : null;
    if (effectiveScope === 'project' && !effectiveWiki) {
      message.warning(tr('请先选择归属项目空间'));
      return;
    }
    const parsedTags = tagsText
      .split(/[,，\s]+/)
      .map((t) => t.trim())
      .filter(Boolean);
    setSubmitting(true);
    try {
      const res = await api.assetChooseFiles({
        scope: effectiveScope,
        wikiId: effectiveWiki,
        defaultKind: batchKind === 'auto' ? undefined : batchKind,
        tags: parsedTags.length ? parsedTags : undefined,
      });
      if (res.added.length === 0 && res.duplicates.length === 0 && res.skipped.length === 0) {
        return;
      }
      onImported?.(res);
      if (res.duplicates.length === 0 && res.skipped.length === 0) {
        message.success(tr('已入库 {0} 项素材', res.added.length));
        onClose();
      } else {
        setReport(res);
      }
    } catch (err) {
      message.error(cleanAssetRpcError(err));
    } finally {
      setSubmitting(false);
    }
  }, [submitting, lockScope, scope, wikiId, tagsText, batchKind, message, onImported, onClose]);

  const handleSubmit = useCallback(async () => {
    if (submitting || items.length === 0) return;
    const effectiveScope = lockScope?.scope ?? scope;
    const effectiveWiki = effectiveScope === 'project' ? (lockScope?.wikiId ?? wikiId) : null;
    if (effectiveScope === 'project' && !effectiveWiki) {
      message.warning(tr('请选择归属的项目空间，或切换为全局通用'));
      return;
    }
    const sharedTags = tagsText
      .split(/[,，]+/)
      .map((t) => t.trim().slice(0, 32))
      .filter(Boolean);

    setSubmitting(true);
    const added: AssetSummary[] = [];
    const duplicates: AssetSummary[] = [];
    const skipped: Array<{ name: string; reason: string }> = [];

    try {
      for (const item of items) {
        const resolvedKind: AssetKind | undefined =
          item.kind !== 'auto'
            ? item.kind
            : batchKind !== 'auto'
              ? batchKind
              : undefined;
        const cleanDisplayName = item.name.trim();
        const defaultAutoName = deriveDisplayNameFromFilename(item.originalName);

        try {
          if (item.source === 'path' && item.filePath) {
            const res = await api.assetIngestPaths([item.filePath], {
              scope: effectiveScope,
              wikiId: effectiveWiki,
              kind: resolvedKind,
              tags: sharedTags.length ? sharedTags : undefined,
              description: item.description.trim() || undefined,
            });
            for (const a of res.added) {
              let finalAsset = a;
              if (cleanDisplayName && cleanDisplayName !== a.name && cleanDisplayName !== defaultAutoName) {
                const renamed = await api.assetUpdateMeta(a.id, { name: cleanDisplayName }).catch(() => null);
                if (renamed) finalAsset = renamed;
              }
              added.push(finalAsset);
            }
            duplicates.push(...res.duplicates);
            skipped.push(...res.skipped);
          } else if (item.source === 'svg-text' && item.svgText) {
            const res = await api.assetIngestBytes({
              name: cleanDisplayName || item.originalName,
              svgText: item.svgText,
              scope: effectiveScope,
              wikiId: effectiveWiki,
              kind: resolvedKind ?? 'icon',
              tags: sharedTags.length ? sharedTags : undefined,
              description: item.description.trim() || undefined,
            });
            if (res.duplicated) duplicates.push(res.asset);
            else added.push(res.asset);
          } else if (item.source === 'file' && item.file) {
            const buf = new Uint8Array(await item.file.arrayBuffer());
            const res = await api.assetIngestBytes({
              name: cleanDisplayName || item.originalName,
              bytes: buf,
              scope: effectiveScope,
              wikiId: effectiveWiki,
              kind: resolvedKind,
              tags: sharedTags.length ? sharedTags : undefined,
              description: item.description.trim() || undefined,
            });
            if (res.duplicated) duplicates.push(res.asset);
            else added.push(res.asset);
          }
        } catch (err) {
          skipped.push({
            name: cleanDisplayName || item.originalName,
            reason: cleanAssetRpcError(err),
          });
        }
      }

      const result: AssetImportResult = { added, duplicates, skipped };
      onImported?.(result);

      if (duplicates.length === 0 && skipped.length === 0 && added.length > 0) {
        message.success(tr('已入库 {0} 项素材', added.length));
        onClose();
      } else {
        setReport(result);
        revokeUrls(itemsRef.current);
        setItems([]);
      }
    } finally {
      setSubmitting(false);
    }
  }, [submitting, items, lockScope, scope, wikiId, tagsText, batchKind, message, onImported, onClose, revokeUrls]);

  if (!open) return null;

  const effectiveScope = lockScope?.scope ?? scope;
  const scopeSelectValue =
    effectiveScope === 'project' ? `wiki:${lockScope?.wikiId ?? wikiId}` : 'global';
  const pasteShortcut = isWindowsChrome() ? 'Ctrl+V' : '⌘V';
  const handleScopeSelectChange = (val: string) => {
    if (val === 'global') {
      setScope('global');
    } else if (val.startsWith('wiki:')) {
      setScope('project');
      setWikiId(val.slice(5));
    }
  };

  const content = (
    <div
      className="ast-modal-backdrop studio-theme-scope studio-theme-portal"
      data-appearance={studioTheme.appearance}
      data-theme-id={studioTheme.themeId}
      style={zIndex !== undefined ? { ...studioTheme.contrastStyle, zIndex } : studioTheme.contrastStyle}
      onMouseDown={(e) => {
        if (
          e.target === e.currentTarget &&
          !submitting &&
          !document.querySelector('.ast-select-menu')
        ) {
          onClose();
        }
      }}
    >
      <div
        ref={dialogRef}
        className={`ast-modal ast-modal--upload${items.length === 0 ? ' is-empty' : ''}`}
        data-appearance={studioTheme.appearance}
        data-theme-id={studioTheme.themeId}
        style={studioTheme.contrastStyle}
        role="dialog"
        aria-modal="true"
        aria-label={tr('上传素材入库')}
        tabIndex={-1}
      >
        <header className="ast-modal__head ast-modal__head--upload">
          <div className="ast-modal__title-stack">
            <div className="ast-modal__title-wrap">
              <h2 className="ast-modal__title">{tr('上传素材入库')}</h2>
              {items.length > 0 && (
                <span className="ast-modal__sub ast-card__num">{tr('待确认 {0} 项', items.length)}</span>
              )}
            </div>
            {items.length === 0 && (
              <p className="ast-modal__desc">{tr('所有 PPT 会话可复用，同作用域内自动去重')}</p>
            )}
          </div>
          <div className="ast-modal__head-acts">
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept={ASSET_FILE_INPUT_ACCEPT}
              style={{ display: 'none' }}
              onChange={(e) => {
                handleAddLocalFiles(e.target.files);
                e.currentTarget.value = '';
              }}
            />
            {items.length > 0 && (
              <button
                type="button"
                className="ast-modal-btn"
                disabled={submitting}
                onClick={() => fileInputRef.current?.click()}
              >
                <RiAddLine size={14} aria-hidden="true" />
                <span>{tr('继续添加')}</span>
              </button>
            )}
            <button
              type="button"
              className="ast-modal__close"
              aria-label={tr('关闭上传弹窗')}
              disabled={submitting}
              onClick={onClose}
            >
              <RiCloseLine size={17} />
            </button>
          </div>
        </header>

        <div className="ast-upload-body">
          {/* Result feedback for duplicates / skipped items */}
          {report && (
            <div className="ast-upload-report" role="status">
              {report.added.length > 0 && (
                <div className="ast-upload-report__ok">
                  {tr('已成功入库 {0} 项新素材。', report.added.length)}
                </div>
              )}
              {report.duplicates.length > 0 && (
                <>
                  <div className="ast-upload-report__warn">
                    {tr('已跳过 {0} 项重复素材（当前作用域已存在相同内容）：', report.duplicates.length)}
                  </div>
                  {report.duplicates.map((dup) => (
                    <div key={dup.id} className="ast-upload-report__line">
                      <span>· {dup.name}</span>
                      {onLocateAsset && (
                        <button
                          type="button"
                          className="ast-action-btn"
                          onClick={() => {
                            onLocateAsset(dup);
                            onClose();
                          }}
                        >
                          {tr('定位查看')}
                        </button>
                      )}
                    </div>
                  ))}
                </>
              )}
              {report.skipped.length > 0 && (
                <>
                  <div className="ast-upload-report__err">
                    {tr('有 {0} 个文件未能入库：', report.skipped.length)}
                  </div>
                  {report.skipped.map((sk, idx) => (
                    <div key={`${sk.name}-${idx}`} className="ast-upload-report__line">
                      <span>
                        · {tr('{0}：{1}', sk.name, sk.reason)}
                      </span>
                    </div>
                  ))}
                </>
              )}
            </div>
          )}

          {/* Empty State: Prominent Drop Zone First + Quiet Single-Row Defaults Bar Below */}
          {items.length === 0 ? (
            <>
              <div
                className={`ast-upload-dropzone${dragOver ? ' is-dragover' : ''}`}
                onDragOver={(e) => {
                  e.preventDefault();
                  if (!submitting) setDragOver(true);
                }}
                onDragLeave={(e) => {
                  if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
                  setDragOver(false);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragOver(false);
                  if (submitting) return;
                  handleAddLocalFiles(e.dataTransfer.files);
                }}
              >
                <span className="ast-upload-dropzone__icon" aria-hidden="true">
                  <RiUploadCloud2Line size={18} />
                </span>
                <div className="ast-upload-dropzone__copy">
                  <h3>
                    {report
                      ? tr('本批处理完成，可继续拖入更多素材')
                      : tr('拖入图片或 SVG 图标，或按 {0} 直接粘贴', pasteShortcut)}
                  </h3>
                  <p>{tr('支持 PNG · JPG · WebP · GIF · AVIF（≤ 20 MB）及 SVG 矢量（≤ 2 MB）')}</p>
                </div>
                <div className="ast-upload-dropzone__acts">
                  <button
                    type="button"
                    className="ast-modal-btn ast-modal-btn--ink"
                    disabled={submitting}
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <span>{tr('选择文件并预览')}</span>
                  </button>
                  <button
                    type="button"
                    className="ast-modal-btn"
                    disabled={submitting}
                    onClick={() => void handleQuickNativePick()}
                  >
                    <span>{tr('快速直接入库')}</span>
                  </button>
                </div>
              </div>

              <div className="ast-upload-defaults" aria-label={tr('默认归属设置')}>
                <span className="ast-upload-defaults__label">{tr('默认归属')}</span>
                <AssetSelect
                  id="ast-up-scope"
                  size="sm"
                  variant="toolbar"
                  className="ast-upload-defaults__select"
                  menuMinWidth={200}
                  ariaLabel={tr('归属范围')}
                  value={scopeSelectValue}
                  options={scopeOptions}
                  disabled={Boolean(lockScope) || submitting}
                  onChange={handleScopeSelectChange}
                />
                <AssetSelect<AssetKind | 'auto'>
                  id="ast-up-kind"
                  size="sm"
                  variant="toolbar"
                  className="ast-upload-defaults__select"
                  menuMinWidth={184}
                  ariaLabel={tr('统一分类')}
                  value={batchKind}
                  options={batchKindOptions}
                  disabled={submitting}
                  onChange={setBatchKind}
                />
                <input
                  id="ast-up-tags"
                  type="text"
                  className="ast-input ast-upload-defaults__tags"
                  aria-label={tr('公共标签')}
                  placeholder={tr('添加标签（逗号分隔）')}
                  value={tagsText}
                  disabled={submitting}
                  onChange={(e) => setTagsText(e.target.value)}
                />
              </div>
            </>
          ) : (
            <>
              {/* Compact Batch Defaults Bar when staged items exist */}
              <div className="ast-upload-batch-bar">
                <div className="ast-field">
                  <label className="ast-field__label" htmlFor="ast-up-scope">
                    {tr('归属范围')}
                  </label>
                  <AssetSelect
                    id="ast-up-scope"
                    size="sm"
                    ariaLabel={tr('归属范围')}
                    menuMinWidth={200}
                    value={scopeSelectValue}
                    options={scopeOptions}
                    disabled={Boolean(lockScope) || submitting}
                    onChange={handleScopeSelectChange}
                  />
                </div>

                <div className="ast-field">
                  <label className="ast-field__label" htmlFor="ast-up-kind">
                    {tr('统一分类')}
                  </label>
                  <AssetSelect<AssetKind | 'auto'>
                    id="ast-up-kind"
                    size="sm"
                    ariaLabel={tr('统一分类')}
                    menuMinWidth={184}
                    value={batchKind}
                    options={batchKindOptions}
                    disabled={submitting}
                    onChange={setBatchKind}
                  />
                </div>

                <div className="ast-field">
                  <label className="ast-field__label" htmlFor="ast-up-tags">
                    {tr('公共标签')}
                  </label>
                  <input
                    id="ast-up-tags"
                    type="text"
                    className="ast-input ast-input--sm"
                    placeholder={tr('逗号分隔，如：品牌, 封面')}
                    value={tagsText}
                    disabled={submitting}
                    onChange={(e) => setTagsText(e.target.value)}
                  />
                </div>
              </div>

              <div className="ast-upload-list">
                {items.map((item) => {
                  const suggestedKind =
                    item.kind !== 'auto'
                      ? item.kind
                      : batchKind !== 'auto'
                        ? batchKind
                        : inferAssetKindFromFileName(item.originalName);
                  return (
                    <div key={item.id} className="ast-upload-item">
                      <div className="ast-upload-item__thumb ast-stage-bg--checker-sm">
                        {item.previewObjectUrl ? (
                          <img src={item.previewObjectUrl} alt={item.name} />
                        ) : (
                          <RiImageLine
                            size={18}
                            style={{ color: 'var(--ast-muted)' }}
                            aria-hidden="true"
                          />
                        )}
                      </div>
                      <div className="ast-upload-item__fields">
                        <div className="ast-upload-item__row">
                          <input
                            type="text"
                            className="ast-input"
                            aria-label={tr('素材名称')}
                            value={item.name}
                            maxLength={80}
                            disabled={submitting}
                            onChange={(e) => {
                              const val = e.target.value;
                              setItems((prev) =>
                                prev.map((x) => (x.id === item.id ? { ...x, name: val } : x)),
                              );
                            }}
                          />
                          <AssetSelect<AssetKind | 'auto'>
                            size="md"
                            ariaLabel={tr('单条素材分类')}
                            value={item.kind}
                            disabled={submitting}
                            options={[
                              {
                                value: 'auto',
                                label: tr('自动 ({0})', ASSET_KIND_META[suggestedKind].shortLabel),
                              },
                              ...ASSET_KIND_ORDER.map((k, idx) => ({
                                value: k,
                                label: ASSET_KIND_META[k].label,
                                dividerBefore: idx === 0,
                              })),
                            ]}
                            onChange={(val) => {
                              setItems((prev) =>
                                prev.map((x) => (x.id === item.id ? { ...x, kind: val } : x)),
                              );
                            }}
                          />
                        </div>
                        <input
                          type="text"
                          className="ast-input"
                          aria-label={tr('用途备注')}
                          placeholder={tr('用途备注（可选）· {0}{1}', item.originalName, item.sizeBytes ? ` · ${formatAssetBytes(item.sizeBytes)}` : '')}
                          value={item.description}
                          maxLength={500}
                          disabled={submitting}
                          onChange={(e) => {
                            const val = e.target.value;
                            setItems((prev) =>
                              prev.map((x) => (x.id === item.id ? { ...x, description: val } : x)),
                            );
                          }}
                        />
                      </div>
                      <button
                        type="button"
                        className="ast-modal__close"
                        aria-label={tr('移除「{0}」', item.name)}
                        disabled={submitting}
                        onClick={() => handleRemoveItem(item.id)}
                      >
                        <RiDeleteBinLine size={14} />
                      </button>
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </div>

        <footer className="ast-modal__foot">
          <span className="ast-field__hint">
            {items.length > 0
              ? tr('即将入库 {0} 项素材，自动检测格式与安全清洗 SVG', items.length)
              : tr('支持随时拖拽或 {0} 粘贴截图批量入库', pasteShortcut)}
          </span>
          <div className="ast-modal__foot-group">
            <button type="button" className="ast-modal-btn" disabled={submitting} onClick={onClose}>
              {items.length === 0 ? (report ? tr('完成') : tr('关闭')) : tr('取消')}
            </button>
            {items.length > 0 && (
              <button
                type="button"
                className="ast-modal-btn ast-modal-btn--ink"
                disabled={submitting}
                onClick={() => void handleSubmit()}
              >
                {submitting ? (
                  <RiLoader4Line size={14} className="spin" aria-hidden="true" />
                ) : (
                  <RiCheckLine size={14} aria-hidden="true" />
                )}
                <span>{tr('确认入库 ({0})', items.length)}</span>
              </button>
            )}
          </div>
        </footer>
      </div>
    </div>
  );

  const portalRoot =
    typeof document !== 'undefined' ? (document.querySelector('.app') ?? document.body) : null;
  return portalRoot ? createPortal(content, portalRoot) : content;
});
