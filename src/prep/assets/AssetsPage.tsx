import { tr, uiLocale } from '../../../electron/i18n';
import { useUiLocale } from '../../shared/useUiLocale';
import {
  RiAddLine,
  RiCheckboxMultipleLine,
  RiDownload2Line,
  RiFolderOpenLine,
  RiFolderZipLine,
  RiLoader4Line,
  RiMoreFill,
  RiUploadCloud2Line,
} from '@remixicon/react';
import { App as AntApp, Dropdown, Tooltip } from 'antd';
import type { MenuProps } from 'antd';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { AssetKind, AssetSummary, WikiSummary } from '../../../electron/types';
import { api } from '../../api';
import { hasBlockingOverlayOpen } from '../../shared/overlayGuard';
import { isWindowsChrome } from '../../shared/platform';
import { TopbarPageIcon } from '../shared/TopbarPageIcon';
import { useFileDrop } from '../shared/useFileDrop';
import { getSession, SESSION_KEYS, setSession } from '../statePersist';
import { useStudioTheme } from '../studio/studioTheme';
import { TopbarMiniButton } from '../TopbarMiniButton';
import { AssetBrowser, DEFAULT_ASSETS_UI, type AssetsUiSession } from './AssetBrowser';
import { AssetDetailModal } from './AssetDetailModal';
import { useAssetLibraryContext } from './AssetLibraryContext';
import {
  AssetUploadModal,
  buildStagedUploadItems,
  type StagedUploadItem,
} from './AssetUploadModal';
import { cleanAssetRpcError, formatAssetBytes } from './assetUrl';
import type { AssetScopeFilter } from './useAssetLibrary';
import './assets.css';

export interface AssetsFocusRequest {
  assetId?: string;
  wikiId?: string | null;
  seq: number;
}

export interface AssetsPageProps {
  wikis: WikiSummary[];
  inShow?: boolean;
  sidebarCollapsed?: boolean;
  focusRequest?: AssetsFocusRequest | null;
  onConsumeFocusRequest?(seq: number): void;
  onCollapseMini?(): void;
  onOpenStudioProject?(studioId: string, wikiId?: string | null): void;
  /** Optional unified topbar left slot provided by DesignLibraryPage (Scheme A). */
  headerLeft?: ReactNode;
  /** Optional cross-tab dropped images/SVG routed from Templates tab. */
  incomingDrop?: { paths: string[]; images: File[]; seq: number } | null;
  onConsumeIncomingDrop?(seq: number): void;
  /** Optional cross-tab drop handoff when PDF/HTML/PPTX design docs are dropped onto Assets tab. */
  onCrossTabDropTemplates?(paths: string[]): void;
}

const TEMPLATE_DOC_RE = /\.(pdf|html?|pptx)$/i;

export const AssetsPage = memo(function AssetsPage({
  wikis,
  inShow,
  sidebarCollapsed = false,
  focusRequest = null,
  onConsumeFocusRequest,
  onCollapseMini,
  onOpenStudioProject,
  headerLeft,
  incomingDrop = null,
  onConsumeIncomingDrop,
  onCrossTabDropTemplates,
}: AssetsPageProps) {
  useUiLocale();
  const { message } = AntApp.useApp();
  const studioTheme = useStudioTheme();
  const { assets, busy, assetById } = useAssetLibraryContext();

  const scrollRef = useRef<HTMLDivElement>(null);
  const scrollTopRef = useRef<number>(
    getSession<AssetsUiSession>(SESSION_KEYS.assetsUi, DEFAULT_ASSETS_UI).scrollTop,
  );

  const [detailAssetId, setDetailAssetId] = useState<string | null>(null);
  const [highlightedAssetId, setHighlightedAssetId] = useState<string | null>(null);
  const [requestedScopeFilter, setRequestedScopeFilter] = useState<AssetScopeFilter | undefined>(
    undefined,
  );
  const [activeScopeFilter, setActiveScopeFilter] = useState<AssetScopeFilter>('all');
  const [batchMode, setBatchMode] = useState(false);
  const [zipBusy, setZipBusy] = useState(false);
  const [uploadModalOpen, setUploadModalOpen] = useState(false);
  const [uploadDefaultKind, setUploadDefaultKind] = useState<AssetKind | 'auto'>('auto');
  const [stagedUploadItems, setStagedUploadItems] = useState<StagedUploadItem[]>([]);

  // Restore scrollTop on remount and flush on unmount
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && scrollTopRef.current > 0) {
      el.scrollTop = scrollTopRef.current;
    }
    return () => {
      const latest = getSession<AssetsUiSession>(SESSION_KEYS.assetsUi, DEFAULT_ASSETS_UI);
      if (latest.scrollTop !== scrollTopRef.current) {
        setSession<AssetsUiSession>(SESSION_KEYS.assetsUi, {
          ...latest,
          scrollTop: scrollTopRef.current,
        });
      }
    };
  }, []);

  // Handle cross-page navigation requests (from GlobalSearch or ProjectMemoryRail)
  useEffect(() => {
    if (!focusRequest) return;
    if (focusRequest.wikiId) {
      const nextScope: AssetScopeFilter = `wiki:${focusRequest.wikiId}`;
      setRequestedScopeFilter(nextScope);
      setActiveScopeFilter(nextScope);
    } else if (focusRequest.wikiId === null) {
      setRequestedScopeFilter('all');
      setActiveScopeFilter('all');
    }
    if (focusRequest.assetId) {
      setHighlightedAssetId(focusRequest.assetId);
      if (assetById.has(focusRequest.assetId)) {
        setDetailAssetId(focusRequest.assetId);
      }
    }
    onConsumeFocusRequest?.(focusRequest.seq);
  }, [focusRequest, assetById, onConsumeFocusRequest]);

  // Clear highlight halo after brief feedback window
  useEffect(() => {
    if (!highlightedAssetId) return;
    const timer = window.setTimeout(() => setHighlightedAssetId(null), 2600);
    return () => window.clearTimeout(timer);
  }, [highlightedAssetId]);

  const activeDefaultWikiId = useMemo(
    () => (activeScopeFilter.startsWith('wiki:') ? activeScopeFilter.slice(5) : null),
    [activeScopeFilter],
  );

  const reportZipImportSummary = useCallback(
    (counts: { added: number; duplicates: number; skipped: number; failed?: number }) => {
      const parts: string[] = [];
      if (counts.added > 0) parts.push(tr('新增 {0} 项', counts.added));
      if (counts.duplicates > 0) parts.push(tr('去重 {0} 项', counts.duplicates));
      if (counts.skipped > 0) parts.push(tr('跳过 {0} 项', counts.skipped));
      if (counts.failed && counts.failed > 0) parts.push(tr('{0} 个压缩包导入失败', counts.failed));
      if (parts.length === 0) {
        message.info(tr('素材包中未发现可导入的新素材'));
      } else if (counts.added > 0) {
        message.success(tr('素材包导入完成：{0}', parts.join(tr('，'))));
      } else if (counts.failed && counts.failed > 0) {
        message.warning(tr('素材包导入结束：{0}', parts.join(tr('，'))));
      } else {
        message.info(tr('素材包导入完成：{0}', parts.join(tr('，'))));
      }
    },
    [message],
  );

  // Consume cross-tab asset drops handed off from DesignLibraryPage
  useEffect(() => {
    if (!incomingDrop) return;
    const { paths, images, seq } = incomingDrop;
    onConsumeIncomingDrop?.(seq);
    const staged = buildStagedUploadItems(paths, images);
    if (staged.length === 0) return;
    setStagedUploadItems(staged);
    setUploadDefaultKind('auto');
    setUploadModalOpen(true);
  }, [incomingDrop, onConsumeIncomingDrop]);

  // Full-page drag & drop using unified useFileDrop, routing `.zip` to archive importer
  // and design docs (PDF/HTML/PPTX) to Templates when inside DesignLibraryPage.
  const { dragCount, dropProps } = useFileDrop({
    target: onCrossTabDropTemplates ? 'library' : 'asset',
    disabled: uploadModalOpen,
    onFiles: async ({ paths, images }) => {
      const templatePaths = paths.filter((p) => TEMPLATE_DOC_RE.test(p));
      const zipPaths = paths.filter((p) => /\.zip$/i.test(p));
      const mediaPaths = paths.filter((p) => !/\.zip$/i.test(p) && !TEMPLATE_DOC_RE.test(p));

      if (
        onCrossTabDropTemplates &&
        templatePaths.length > 0 &&
        zipPaths.length === 0 &&
        mediaPaths.length === 0 &&
        images.length === 0
      ) {
        onCrossTabDropTemplates(templatePaths);
        return;
      }

      if (zipPaths.length > 0) {
        const importOpts = activeDefaultWikiId
          ? { scope: 'project' as const, wikiId: activeDefaultWikiId }
          : { scope: 'global' as const, wikiId: null };
        let added = 0;
        let duplicates = 0;
        let skipped = 0;
        let failed = 0;
        setZipBusy(true);
        try {
          for (const zipPath of zipPaths) {
            try {
              const res = await api.assetImportZipPath(zipPath, importOpts);
              added += res.added.length;
              duplicates += res.duplicates.length;
              skipped += res.skipped.length;
            } catch (err) {
              failed += 1;
              if (zipPaths.length === 1) {
                message.error(cleanAssetRpcError(err));
              }
            }
          }
          if (!(zipPaths.length === 1 && failed === 1)) {
            reportZipImportSummary({ added, duplicates, skipped, failed });
          }
        } finally {
          setZipBusy(false);
        }
      }

      if (mediaPaths.length > 0 || images.length > 0) {
        const staged = buildStagedUploadItems(mediaPaths, images);
        if (staged.length === 0) return;
        setStagedUploadItems(staged);
        setUploadDefaultKind('auto');
        setUploadModalOpen(true);
      }
    },
  });

  // Page-level ⌘V / Ctrl+V clipboard image or raw <svg> paste-to-ingest
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      if (uploadModalOpen || detailAssetId) return;
      if (hasBlockingOverlayOpen()) return;
      const target = e.target instanceof HTMLElement ? e.target : null;
      if (
        target &&
        (target.matches('input, textarea, select') || target.isContentEditable)
      ) {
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
      const staged = buildStagedUploadItems([], pastedFiles, svgTexts);
      if (staged.length > 0) {
        setStagedUploadItems(staged);
        setUploadDefaultKind('auto');
        setUploadModalOpen(true);
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [uploadModalOpen, detailAssetId]);

  const handleOpenUpload = useCallback((defaultKind?: AssetKind) => {
    setStagedUploadItems([]);
    setUploadDefaultKind(defaultKind ?? 'auto');
    setUploadModalOpen(true);
  }, []);

  const handleOpenLibraryFolder = useCallback(() => {
    void api.assetOpenInFinder().catch((err) => message.error(cleanAssetRpcError(err)));
  }, [message]);

  const handleChooseImportZip = useCallback(async () => {
    if (zipBusy) return;
    setZipBusy(true);
    try {
      const importOpts = activeDefaultWikiId
        ? { scope: 'project' as const, wikiId: activeDefaultWikiId }
        : { scope: 'global' as const, wikiId: null };
      const res = await api.assetChooseImportZip(importOpts);
      if (!res) return;
      reportZipImportSummary({
        added: res.added.length,
        duplicates: res.duplicates.length,
        skipped: res.skipped.length,
      });
    } catch (err) {
      message.error(cleanAssetRpcError(err));
    } finally {
      setZipBusy(false);
    }
  }, [zipBusy, activeDefaultWikiId, reportZipImportSummary, message]);

  const handleExportAllZip = useCallback(async () => {
    if (zipBusy || assets.length === 0) return;
    setZipBusy(true);
    try {
      const res = await api.assetExportZip();
      if (!res) return;
      if (res.ok) {
        message.success(
          tr('已导出 {0} 项素材（{1}）', res.exportedCount, formatAssetBytes(res.sizeBytes)),
        );
      }
    } catch (err) {
      message.error(cleanAssetRpcError(err));
    } finally {
      setZipBusy(false);
    }
  }, [zipBusy, assets.length, message]);

  const moreMenuItems = useMemo<MenuProps['items']>(
    () => [
      {
        key: 'import-zip',
        icon: <RiFolderZipLine size={14} />,
        label: tr('导入素材包 (.zip)'),
        disabled: zipBusy,
        onClick: () => void handleChooseImportZip(),
      },
      {
        key: 'export-zip',
        icon: <RiDownload2Line size={14} />,
        label: tr('导出全部为素材包 (.zip)'),
        disabled: zipBusy || assets.length === 0,
        onClick: () => void handleExportAllZip(),
      },
      { type: 'divider' as const },
      {
        key: 'batch-mode',
        icon: <RiCheckboxMultipleLine size={14} />,
        label: batchMode ? tr('退出批量管理') : tr('批量管理'),
        disabled: !batchMode && assets.length === 0,
        onClick: () => setBatchMode((cur) => !cur),
      },
    ],
    [uiLocale(), zipBusy, assets.length, batchMode, handleChooseImportZip, handleExportAllZip],
  );

  const detailAsset = useMemo(
    () => (detailAssetId ? assetById.get(detailAssetId) ?? null : null),
    [detailAssetId, assetById],
  );

  const handleLocateAsset = useCallback((asset: AssetSummary) => {
    setHighlightedAssetId(asset.id);
    setDetailAssetId(asset.id);
  }, []);

  return (
    <div
      className="ast-page"
      data-appearance={studioTheme.appearance}
      data-theme-id={studioTheme.themeId}
      style={studioTheme.contrastStyle}
      {...dropProps}
    >
      {/* 56px Borderless Topbar — 1:1 parity with TemplatesPage */}
      <header className="topbar ast-topbar drag">
        <div className="ast-topbar__crumb">
          {headerLeft ?? (
            <>
              <span className="ast-topbar__badge" aria-hidden="true">
                <TopbarPageIcon kind="assets" />
              </span>
              <h1 className="ast-topbar__title">{tr('资源库')}</h1>
            </>
          )}
          {busy && (busy.importing > 0 || busy.analyzing > 0) && (
            <span className="ast-topbar__busy" role="status">
              <RiLoader4Line size={13} className="spin" aria-hidden="true" />
              <span>{busy.importing > 0 ? tr('正在导入 {0} 项', busy.importing) : tr('分析中')}</span>
            </span>
          )}
        </div>
        <span className="topbar__spacer" />
        <div className="ast-topbar__actions no-drag">
          <Dropdown
            trigger={['click']}
            placement="bottomRight"
            menu={{ items: moreMenuItems }}
          >
            <Tooltip title={tr('导入导出素材包 (.zip) 与批量管理')}>
              <button
                type="button"
                className={`ast-topbar-btn ast-topbar-btn--icon${batchMode ? ' is-active' : ''}`}
                aria-label={tr('更多操作')}
                aria-haspopup="menu"
              >
                {zipBusy ? (
                  <RiLoader4Line size={15} className="spin" aria-hidden="true" />
                ) : (
                  <RiMoreFill size={17} aria-hidden="true" />
                )}
              </button>
            </Tooltip>
          </Dropdown>
          <Tooltip title={isWindowsChrome() ? tr('在资源管理器中打开资源库目录') : tr('在访达中打开资源库目录')}>
            <button
              type="button"
              className="ast-topbar-btn ast-topbar-btn--ghost"
              aria-label={tr('打开目录')}
              onClick={handleOpenLibraryFolder}
            >
              <RiFolderOpenLine size={15} aria-hidden="true" />
              <span className="ast-topbar__btn-label">{tr('打开目录')}</span>
            </button>
          </Tooltip>
          <Tooltip
            title={tr('上传图片或 SVG 矢量图标（也可直接拖入页面或按 {0} 粘贴）', isWindowsChrome() ? 'Ctrl+V' : '⌘V')}
          >
            <button
              type="button"
              className="ast-topbar-btn ast-topbar-btn--create"
              onClick={() => handleOpenUpload()}
            >
              <RiAddLine size={15} className="ast-topbar-btn__ico" aria-hidden="true" />
              <span>{tr('上传素材')}</span>
            </button>
          </Tooltip>
          <TopbarMiniButton
            sidebarCollapsed={sidebarCollapsed}
            inShow={inShow}
            onCollapseMini={onCollapseMini}
          />
        </div>
      </header>

      {/* Main Scrollable Asset Gallery */}
      <div
        ref={scrollRef}
        className="ast-scroll"
        onScroll={(e) => {
          scrollTopRef.current = e.currentTarget.scrollTop;
        }}
      >
        <div className="ast-inner">
          <AssetBrowser
            mode="manage"
            wikis={wikis}
            initialScopeFilter={requestedScopeFilter}
            highlightedAssetId={highlightedAssetId}
            searchShortcut={!uploadModalOpen && !detailAsset}
            persistState
            batchMode={batchMode}
            onBatchModeChange={setBatchMode}
            onScopeFilterChange={setActiveScopeFilter}
            onUploadClick={handleOpenUpload}
            onOpenDetail={(asset) => setDetailAssetId(asset.id)}
            onOpenStudioProject={onOpenStudioProject}
          />
        </div>
      </div>

      {/* Full-Page Drag & Drop Veil (1:1 isomorphic to .tpl-drop-veil) */}
      {dragCount > 0 && (
        <div className="ast-drop-veil" role="status" aria-live="polite">
          <div className="ast-drop-veil__box">
            <span className="ast-drop-veil__ico" aria-hidden="true">
              <RiUploadCloud2Line size={24} />
            </span>
            <strong>
              {onCrossTabDropTemplates
                ? dragCount > 1
                  ? tr('松开添加 {0} 个设计资产', dragCount)
                  : tr('松开添加到设计资产')
                : dragCount > 1
                  ? tr('松开添加 {0} 个素材到资源库', dragCount)
                  : tr('松开添加素材到资源库')}
            </strong>
            <span>
              {onCrossTabDropTemplates
                ? tr('PNG / SVG / .zip 导入素材 · PDF / HTML / PPTX 自动切至「模板」提取')
                : tr('支持 PNG、JPG、WebP、GIF、AVIF、SVG 与 .zip 素材包')}
            </span>
          </div>
        </div>
      )}

      {/* Upload Batch Confirmation Modal */}
      <AssetUploadModal
        open={uploadModalOpen}
        initialItems={stagedUploadItems}
        wikis={wikis}
        defaultScope={activeDefaultWikiId ? 'project' : 'global'}
        defaultWikiId={activeDefaultWikiId}
        defaultKind={uploadDefaultKind}
        onClose={() => {
          setUploadModalOpen(false);
          setUploadDefaultKind('auto');
        }}
        onLocateAsset={handleLocateAsset}
      />

      {/* Asset Detail & Inline Meta Editor Modal */}
      <AssetDetailModal
        asset={detailAsset}
        wikis={wikis}
        onClose={() => setDetailAssetId(null)}
        onOpenStudioProject={onOpenStudioProject}
      />
    </div>
  );
});
