import { countNoun, tr, uiLocale } from '../../../electron/i18n';
import { useUiLocale } from '../../shared/useUiLocale';
import {
  RiAddLine,
  RiCheckLine,
  RiCloseLine,
  RiComputerLine,
  RiDeleteBinLine,
  RiDownload2Line,
  RiFolder3Line,
  RiFolderTransferLine,
  RiGridLine,
  RiImageLine,
  RiLoader4Line,
  RiMoonLine,
  RiPriceTag3Line,
  RiSearchLine,
  RiShapesLine,
  RiSparkling2Line,
  RiStarFill,
  RiStarLine,
  RiSunLine,
} from '@remixicon/react';
import { App as AntApp, Tooltip } from 'antd';
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { AssetKind, AssetScope, AssetSummary, WikiSummary } from '../../../electron/types';
import { api } from '../../api';
import { hasBlockingOverlayOpen, isOverlayElementVisible } from '../../shared/overlayGuard';
import { isWindowsChrome } from '../../shared/platform';
import { OverviewSearch, SegmentedTabs, ViewToggle } from '../shared/OverviewControls';
import { TopbarPageIcon } from '../shared/TopbarPageIcon';
import {
  isNonEmptyString,
  oneOf,
  PERSIST_KEYS,
  SESSION_KEYS,
  usePersistedState,
  useSessionState,
} from '../statePersist';
import { useStudioTheme } from '../studio/studioTheme';
import { AssetCard } from './AssetCard';
import { AssetDetailModal } from './AssetDetailModal';
import { AssetSelect, type AssetSelectOption } from './AssetSelect';
import {
  assetKindToTab,
  cleanAssetRpcError,
  formatAssetBytes,
  isLogoDarkSlot,
  resolveSafeAssetUrl,
  type AssetKindTab,
  type AssetPreviewBg,
} from './assetUrl';
import { useAssetLibrary, type AssetScopeFilter } from './useAssetLibrary';
import './assets.css';

const BATCH_TOP_OVERLAY_SELECTOR = [
  '.ast-select-menu',
  '.ast-modal-backdrop',
  '.ant-modal-wrap:not([style*="display: none"])',
  '.ant-modal-root .ant-modal',
  '.ant-popover:not(.ant-popover-hidden)',
  '.ant-dropdown:not(.ant-dropdown-hidden)',
  '.ant-select-dropdown:not(.ant-select-dropdown-hidden)',
].join(', ');

function getBatchOverlayZIndex(el: Element): number {
  let cur: Element | null = el;
  while (cur && cur !== document.body && cur !== document.documentElement) {
    const z = Number.parseInt(window.getComputedStyle(cur).zIndex || '', 10);
    if (Number.isFinite(z)) return z;
    cur = cur.parentElement;
  }
  return 0;
}

export type AssetBrowserMode = 'manage' | 'pick-single' | 'pick-multi';
export type AssetViewMode = 'grid' | 'list';
export type AssetEmptyStateScenario =
  | 'loading'
  | 'compact-filtered'
  | 'compact-empty'
  | 'first-run'
  | 'project-empty'
  | 'category-empty'
  | 'filter-empty'
  | 'library-empty';

export function resolveAssetEmptyStateScenario(params: {
  loaded: boolean;
  compact: boolean;
  mode: AssetBrowserMode;
  lockScope?: { scope: AssetScope; wikiId?: string | null };
  totalAssetCount: number;
  scopedAssetCount: number;
  kindTab: AssetKindTab;
  scopeFilter: AssetScopeFilter;
  selectedTag: string | null;
  searchQuery: string;
}): { scenario: AssetEmptyStateScenario; hideControls: boolean } {
  const {
    loaded,
    compact,
    mode,
    lockScope,
    totalAssetCount,
    scopedAssetCount,
    kindTab,
    scopeFilter,
    selectedTag,
    searchQuery,
  } = params;

  const isFirstRunLibraryEmpty =
    mode === 'manage' && !lockScope && !compact && loaded && totalAssetCount === 0;
  const isProjectScopeEmpty =
    mode === 'manage' &&
    lockScope?.scope === 'project' &&
    !compact &&
    loaded &&
    scopedAssetCount === 0;
  const hideControls = isFirstRunLibraryEmpty || isProjectScopeEmpty;

  if (!loaded) {
    return { scenario: 'loading', hideControls: false };
  }

  const hasAnyAssetsInLibrary = lockScope ? scopedAssetCount > 0 : totalAssetCount > 0;
  const hasScopeFilterActive = !lockScope && scopeFilter !== 'all';
  const hasSearchOrTagFilter = Boolean(searchQuery.trim() || selectedTag);
  const hasFilters = Boolean(hasSearchOrTagFilter || kindTab !== 'all' || hasScopeFilterActive);

  if (compact) {
    return {
      scenario: hasAnyAssetsInLibrary && hasFilters ? 'compact-filtered' : 'compact-empty',
      hideControls: false,
    };
  }

  if (isFirstRunLibraryEmpty) {
    return { scenario: 'first-run', hideControls: true };
  }

  if (lockScope?.scope === 'project' && !hasAnyAssetsInLibrary) {
    return { scenario: 'project-empty', hideControls };
  }

  if (hasAnyAssetsInLibrary && scopedAssetCount > 0 && kindTab !== 'all' && !hasSearchOrTagFilter) {
    return { scenario: 'category-empty', hideControls: false };
  }

  if (hasAnyAssetsInLibrary) {
    return { scenario: 'filter-empty', hideControls: false };
  }

  return { scenario: 'library-empty', hideControls: false };
}

export interface AssetsUiSession {
  searchQuery: string;
  selectedTag: string | null;
  scrollTop: number;
}

export const DEFAULT_ASSETS_UI: AssetsUiSession = {
  searchQuery: '',
  selectedTag: null,
  scrollTop: 0,
};

const KIND_TABS = ['all', 'logo', 'icon', 'product', 'media'] as const satisfies readonly AssetKindTab[];
const VIEW_MODES = ['grid', 'list'] as const satisfies readonly AssetViewMode[];
const PREVIEW_BGS = ['checker', 'light', 'dark'] as const satisfies readonly AssetPreviewBg[];
const isKindTab = oneOf(KIND_TABS);
const isViewMode = oneOf(VIEW_MODES);
const isPreviewBg = oneOf(PREVIEW_BGS);

const NEXT_PREVIEW_BG: Record<AssetPreviewBg, AssetPreviewBg> = {
  checker: 'light',
  light: 'dark',
  dark: 'checker',
};

const PREVIEW_BG_META: Record<AssetPreviewBg, { label: string; nextLabel: string }> = {
  checker: { get label() { return tr('棋盘底'); }, get nextLabel() { return tr('亮面底'); } },
  light: { get label() { return tr('亮面底'); }, get nextLabel() { return tr('暗面底'); } },
  dark: { get label() { return tr('暗面底'); }, get nextLabel() { return tr('棋盘底'); } },
};

const EMPTY_CATEGORY_META: Record<
  Exclude<AssetKindTab, 'all'>,
  { emptyTitle: string; uploadLabel: string; uploadKind: AssetKind }
> = {
  logo: { get emptyTitle() { return tr('暂无 Logo'); }, get uploadLabel() { return tr('上传 Logo'); }, uploadKind: 'logo' },
  icon: { get emptyTitle() { return tr('暂无图标'); }, get uploadLabel() { return tr('上传图标'); }, uploadKind: 'icon' },
  product: { get emptyTitle() { return tr('暂无产品'); }, get uploadLabel() { return tr('上传产品'); }, uploadKind: 'product' },
  media: { get emptyTitle() { return tr('暂无配图'); }, get uploadLabel() { return tr('上传配图'); }, uploadKind: 'photo' },
};

function renderEmptyCategoryIcon(tab: Exclude<AssetKindTab, 'all'>, size = 24) {
  switch (tab) {
    case 'logo':
      return <RiStarLine size={size} />;
    case 'icon':
      return <RiShapesLine size={size} />;
    case 'product':
      return <RiComputerLine size={size} />;
    case 'media':
      return <RiImageLine size={size} />;
  }
}

export interface AssetBrowserProps {
  mode: AssetBrowserMode;
  wikis?: WikiSummary[];
  activeWikiId?: string | null;
  initialKind?: AssetKind | 'all' | 'media';
  initialScopeFilter?: AssetScopeFilter;
  lockScope?: { scope: AssetScope; wikiId?: string | null };
  compact?: boolean;
  /** Controlled or initial multi-selection IDs when `mode === 'pick-multi'`. */
  selectedIds?: string[];
  /** Controlled multi-selection change callback when `mode === 'pick-multi'`. */
  onSelectedIdsChange?: (ids: string[]) => void;
  /** Hide the embedded `.ast-pickbar` confirmation bar when a parent modal renders its own footer. */
  hidePickBar?: boolean;
  /** Asset ID to highlight & scroll into view briefly. */
  highlightedAssetId?: string | null;
  /** Enable `/` search shortcut (default: true when non-compact and no modal open). */
  searchShortcut?: boolean;
  /** Persist filter/view/query state to Tier 1/Tier 2 storage (use true on AssetsPage). */
  persistState?: boolean;
  /** Show brand defaults summary bar when available (default: !compact). */
  showBrandStrip?: boolean;
  /** Optional z-index for the internal AssetDetailModal when embedded inside an AntD Drawer/Modal. */
  modalZIndex?: number;
  /** Controlled batch multi-select mode toggle in `manage` mode. */
  batchMode?: boolean;
  onBatchModeChange?: (active: boolean) => void;
  /** Notify parent whenever the active scope filter changes. */
  onScopeFilterChange?: (scopeFilter: AssetScopeFilter) => void;
  /** Enable HTML5 drag-to-canvas-slot on rendered asset cards (used in ImageCenter). */
  draggableCards?: boolean;
  onCardDragStart?: (asset: AssetSummary) => void;
  onCardDragEnd?: () => void;
  onPick?: (asset: AssetSummary) => void;
  onPickMulti?: (assets: AssetSummary[]) => void;
  onMentionInChat?: (asset: AssetSummary) => void;
  onUploadClick?: (defaultKind?: AssetKind) => void;
  onOpenDetail?: (asset: AssetSummary) => void;
  onOpenStudioProject?: (studioId: string, wikiId?: string | null) => void;
  onOpenFullLibrary?: () => void;
}

export const AssetBrowser = memo(function AssetBrowser({
  mode,
  wikis = [],
  activeWikiId = null,
  initialKind = 'all',
  initialScopeFilter,
  lockScope,
  compact = false,
  selectedIds,
  onSelectedIdsChange,
  hidePickBar = false,
  highlightedAssetId = null,
  searchShortcut = !compact,
  persistState = false,
  showBrandStrip = !compact,
  modalZIndex,
  batchMode,
  onBatchModeChange,
  onScopeFilterChange,
  draggableCards = false,
  onCardDragStart,
  onCardDragEnd,
  onPick,
  onPickMulti,
  onMentionInChat,
  onUploadClick,
  onOpenDetail,
  onOpenStudioProject,
  onOpenFullLibrary,
}: AssetBrowserProps) {
  useUiLocale();
  const { message, modal } = AntApp.useApp();

  // Persisted state (for AssetsPage) vs local state (for compact drawers, pickers, project sheets)
  const [persistedKind, setPersistedKind] = usePersistedState<AssetKindTab>(
    PERSIST_KEYS.assetsFilterKind,
    assetKindToTab(initialKind),
    { validate: isKindTab },
  );
  const [localKind, setLocalKind] = useState<AssetKindTab>(() => assetKindToTab(initialKind));
  const kindTab = persistState ? persistedKind : localKind;
  const setKindTab = persistState ? setPersistedKind : setLocalKind;

  const defaultScope: AssetScopeFilter =
    initialScopeFilter ?? (activeWikiId && mode !== 'manage' ? 'context' : 'all');
  const [persistedScope, setPersistedScope] = usePersistedState<string>(
    PERSIST_KEYS.assetsScopeFilter,
    defaultScope,
    { validate: isNonEmptyString },
  );
  const [localScope, setLocalScope] = useState<AssetScopeFilter>(defaultScope);
  const scopeFilter = (persistState ? persistedScope : localScope) as AssetScopeFilter;
  const setScopeFilter = useCallback(
    (next: AssetScopeFilter) => {
      if (persistState) setPersistedScope(next);
      else setLocalScope(next);
    },
    [persistState, setPersistedScope],
  );

  const [persistedView, setPersistedView] = usePersistedState<AssetViewMode>(
    PERSIST_KEYS.assetsViewMode,
    'grid',
    { validate: isViewMode },
  );
  const [localView, setLocalView] = useState<AssetViewMode>('grid');
  const viewMode = compact ? 'grid' : persistState ? persistedView : localView;
  const setViewMode = persistState ? setPersistedView : setLocalView;

  const [previewBg, setPreviewBg] = usePersistedState<AssetPreviewBg>(
    PERSIST_KEYS.assetsPreviewBg,
    'checker',
    { validate: isPreviewBg },
  );

  const [sessionUi, setSessionUi] = useSessionState<AssetsUiSession>(
    SESSION_KEYS.assetsUi,
    DEFAULT_ASSETS_UI,
  );
  const [localQuery, setLocalQuery] = useState('');
  const [localTag, setLocalTag] = useState<string | null>(null);

  const searchQuery = persistState ? sessionUi.searchQuery : localQuery;
  const selectedTag = persistState ? sessionUi.selectedTag : localTag;

  const setSearchQuery = useCallback(
    (next: string) => {
      if (persistState) {
        setSessionUi((cur) => (cur.searchQuery === next ? cur : { ...cur, searchQuery: next }));
      } else {
        setLocalQuery(next);
      }
    },
    [persistState, setSessionUi],
  );

  const setSelectedTag = useCallback(
    (next: string | null) => {
      if (persistState) {
        setSessionUi((cur) => (cur.selectedTag === next ? cur : { ...cur, selectedTag: next }));
      } else {
        setLocalTag(next);
      }
    },
    [persistState, setSessionUi],
  );

  // Sync external initialScopeFilter / initialKind when caller changes them (e.g. jump from ProjectMemoryRail)
  useEffect(() => {
    if (initialScopeFilter) {
      setScopeFilter(initialScopeFilter);
    }
  }, [initialScopeFilter, setScopeFilter]);

  useEffect(() => {
    onScopeFilterChange?.(scopeFilter);
  }, [scopeFilter, onScopeFilterChange]);

  // Multi-selection set for pick-multi mode (controlled when `selectedIds` + `onSelectedIdsChange` provided)
  const isPickControlled = selectedIds !== undefined && typeof onSelectedIdsChange === 'function';
  const [internalPickedIds, setInternalPickedIds] = useState<string[]>(() => selectedIds ?? []);
  useEffect(() => {
    if (!isPickControlled && selectedIds !== undefined) {
      setInternalPickedIds(selectedIds);
    }
  }, [isPickControlled, selectedIds]);

  const effectivePickedIds = isPickControlled ? selectedIds : internalPickedIds;
  const effectivePickedSet = useMemo(() => new Set(effectivePickedIds), [effectivePickedIds]);
  const selectedIdsRef = useRef(selectedIds);
  selectedIdsRef.current = selectedIds;
  const onSelectedIdsChangeRef = useRef(onSelectedIdsChange);
  onSelectedIdsChangeRef.current = onSelectedIdsChange;
  const internalPickedIdsRef = useRef(internalPickedIds);
  internalPickedIdsRef.current = internalPickedIds;

  const updatePickedIds = useCallback(
    (updater: (prev: string[]) => string[]) => {
      if (isPickControlled) {
        onSelectedIdsChangeRef.current?.(updater(selectedIdsRef.current ?? []));
      } else {
        const next = updater(internalPickedIdsRef.current);
        internalPickedIdsRef.current = next;
        setInternalPickedIds(next);
        onSelectedIdsChangeRef.current?.(next);
      }
    },
    [isPickControlled],
  );

  // Batch multi-selection management state (for `mode === 'manage'`)
  const [internalBatchMode, setInternalBatchMode] = useState(false);
  const [batchSelectedIds, setBatchSelectedIds] = useState<string[]>([]);
  const [batchBusy, setBatchBusy] = useState<'tag' | 'move' | 'analyze' | 'export' | 'delete' | null>(null);
  const [batchTagModalOpen, setBatchTagModalOpen] = useState(false);
  const [batchMoveModalOpen, setBatchMoveModalOpen] = useState(false);
  const enteredBatchViaCardRef = useRef(false);

  const isBatchModeActive = mode === 'manage' && (batchMode !== undefined ? batchMode : internalBatchMode);
  const isBatchModeActiveRef = useRef(isBatchModeActive);
  isBatchModeActiveRef.current = isBatchModeActive;
  const setBatchModeActive = useCallback(
    (next: boolean) => {
      if (onBatchModeChange) onBatchModeChange(next);
      else setInternalBatchMode(next);
    },
    [onBatchModeChange],
  );
  const isManageSelecting = mode === 'manage' && (isBatchModeActive || batchSelectedIds.length > 0);
  const isManageSelectingRef = useRef(isManageSelecting);
  isManageSelectingRef.current = isManageSelecting;

  // Clear batch selection when parent explicitly exits batch mode
  const prevExternalBatchModeRef = useRef<boolean | undefined>(batchMode);
  useEffect(() => {
    if (prevExternalBatchModeRef.current === true && batchMode === false) {
      setBatchSelectedIds([]);
      setBatchTagModalOpen(false);
      setBatchMoveModalOpen(false);
      enteredBatchViaCardRef.current = false;
    } else if (prevExternalBatchModeRef.current === false && batchMode === true) {
      enteredBatchViaCardRef.current = false;
    }
    prevExternalBatchModeRef.current = batchMode;
  }, [batchMode]);

  // Internal detail modal when parent doesn't supply onOpenDetail
  const [internalDetailId, setInternalDetailId] = useState<string | null>(null);

  const activeWikis = useMemo(() => wikis.filter((w) => !w.archived), [wikis]);

  // Guard stale wiki:* scope filter if that wiki no longer exists
  useEffect(() => {
    if (lockScope || wikis.length === 0) return;
    if (scopeFilter.startsWith('wiki:')) {
      const targetWiki = scopeFilter.slice(5);
      if (!wikis.some((w) => w.id === targetWiki)) {
        setScopeFilter('all');
      }
    }
  }, [lockScope, wikis, scopeFilter, setScopeFilter]);

  const effectiveActiveWikiId = useMemo(() => {
    if (lockScope?.scope === 'project') return lockScope.wikiId ?? null;
    if (scopeFilter.startsWith('wiki:')) return scopeFilter.slice(5);
    return activeWikiId ?? null;
  }, [lockScope, scopeFilter, activeWikiId]);

  const {
    assets,
    filteredAssets,
    tabCounts,
    topTags,
    brandDefaults,
    wikiNameMap,
    assetById,
    loaded,
  } = useAssetLibrary({
    activeWikiId: effectiveActiveWikiId,
    wikis,
    kind: kindTab,
    scopeFilter,
    lockScope,
    tag: selectedTag,
    query: searchQuery,
  });

  // Clear stale selectedTag if no matching assets in current kind/scope
  useEffect(() => {
    if (selectedTag && topTags.length > 0 && !topTags.some((t) => t.tag === selectedTag)) {
      setSelectedTag(null);
    }
  }, [selectedTag, topTags, setSelectedTag]);

  // Prune stale IDs from batch selection when assets are deleted or replaced
  useEffect(() => {
    setBatchSelectedIds((prev) => {
      if (prev.length === 0) return prev;
      const next = prev.filter((id) => assetById.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [assetById]);

  const handleExitBatchMode = useCallback(() => {
    enteredBatchViaCardRef.current = false;
    setBatchSelectedIds([]);
    setBatchTagModalOpen(false);
    setBatchMoveModalOpen(false);
    setBatchModeActive(false);
  }, [setBatchModeActive]);

  const handleToggleManageSelect = useCallback(
    (asset: AssetSummary) => {
      setBatchSelectedIds((prev) => {
        const exists = prev.includes(asset.id);
        const next = exists ? prev.filter((id) => id !== asset.id) : [...prev, asset.id];
        if (!exists && !isBatchModeActiveRef.current) {
          enteredBatchViaCardRef.current = true;
          setBatchModeActive(true);
        } else if (exists && next.length === 0 && enteredBatchViaCardRef.current) {
          enteredBatchViaCardRef.current = false;
          setBatchModeActive(false);
        }
        return next;
      });
    },
    [setBatchModeActive],
  );

  // Escape exits batch selection mode when no modal or popup is stacked above it
  useEffect(() => {
    if (!isManageSelecting || batchTagModalOpen || batchMoveModalOpen || internalDetailId) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
      if (hasBlockingOverlayOpen()) return;
      e.preventDefault();
      handleExitBatchMode();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isManageSelecting, batchTagModalOpen, batchMoveModalOpen, internalDetailId, handleExitBatchMode]);

  // Ensure highlighted target asset is visible by clearing blocking filters if needed, then scroll into view
  useEffect(() => {
    if (!highlightedAssetId) return;
    if (assetById.has(highlightedAssetId) && !filteredAssets.some((a) => a.id === highlightedAssetId)) {
      if (kindTab !== 'all') setKindTab('all');
      if (selectedTag) setSelectedTag(null);
      if (searchQuery) setSearchQuery('');
    }
    const raf = requestAnimationFrame(() => {
      const el = document.querySelector(`[data-asset-card-id="${CSS.escape(highlightedAssetId)}"]`);
      if (el instanceof HTMLElement) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [highlightedAssetId, assetById, filteredAssets, kindTab, selectedTag, searchQuery, setKindTab, setSelectedTag, setSearchQuery]);

  const openDetail = useCallback(
    (asset: AssetSummary) => {
      if (onOpenDetail) onOpenDetail(asset);
      else setInternalDetailId(asset.id);
    },
    [onOpenDetail],
  );

  const handlePrimaryClick = useCallback(
    (asset: AssetSummary) => {
      if (mode === 'pick-single') {
        onPick?.(asset);
        return;
      }
      if (mode === 'pick-multi') {
        updatePickedIds((prev) =>
          prev.includes(asset.id) ? prev.filter((id) => id !== asset.id) : [...prev, asset.id],
        );
        return;
      }
      if (isManageSelectingRef.current) {
        handleToggleManageSelect(asset);
        return;
      }
      openDetail(asset);
    },
    [mode, onPick, updatePickedIds, handleToggleManageSelect, openDetail],
  );

  const batchSelectedAssets = useMemo(
    () => batchSelectedIds.map((id) => assetById.get(id)).filter((a): a is AssetSummary => Boolean(a)),
    [batchSelectedIds, assetById],
  );

  const batchSelectedSet = useMemo(() => new Set(batchSelectedIds), [batchSelectedIds]);

  const allFilteredSelected = useMemo(
    () => filteredAssets.length > 0 && filteredAssets.every((a) => batchSelectedSet.has(a.id)),
    [filteredAssets, batchSelectedSet],
  );

  const handleToggleSelectAllVisible = useCallback(() => {
    if (filteredAssets.length === 0) return;
    if (allFilteredSelected) {
      const visibleSet = new Set(filteredAssets.map((a) => a.id));
      setBatchSelectedIds((prev) => prev.filter((id) => !visibleSet.has(id)));
    } else {
      setBatchSelectedIds((prev) => {
        const next = new Set(prev);
        for (const a of filteredAssets) next.add(a.id);
        return [...next];
      });
      if (!isBatchModeActive) {
        setBatchModeActive(true);
      }
    }
  }, [filteredAssets, allFilteredSelected, isBatchModeActive, setBatchModeActive]);

  const handleBatchApplyTags = useCallback(
    async (patch: { addTags: string[]; removeTags: string[] }) => {
      if (batchSelectedIds.length === 0 || batchBusy) return;
      setBatchBusy('tag');
      try {
        const updated = await api.assetBatchUpdateMeta(batchSelectedIds, {
          ...(patch.addTags.length > 0 ? { addTags: patch.addTags } : {}),
          ...(patch.removeTags.length > 0 ? { removeTags: patch.removeTags } : {}),
        });
        setBatchTagModalOpen(false);
        message.success(tr('已更新 {0} 项素材标签', updated.length || batchSelectedIds.length));
      } catch (err) {
        message.error(cleanAssetRpcError(err));
      } finally {
        setBatchBusy(null);
      }
    },
    [batchSelectedIds, batchBusy, message],
  );

  const handleBatchMoveScope = useCallback(
    async (dest: { scope: AssetScope; wikiId: string | null }) => {
      if (batchSelectedIds.length === 0 || batchBusy) return;
      setBatchBusy('move');
      try {
        const updated = await api.assetBatchUpdateMeta(batchSelectedIds, {
          scope: dest.scope,
          wikiId: dest.scope === 'project' ? dest.wikiId : null,
        });
        setBatchMoveModalOpen(false);
        const destLabel =
          dest.scope === 'project' && dest.wikiId
            ? wikiNameMap.get(dest.wikiId) ?? tr('目标项目')
            : tr('全局通用');
        message.success(tr('已将 {0} 项素材移至「{1}」', updated.length || batchSelectedIds.length, destLabel));
      } catch (err) {
        message.error(cleanAssetRpcError(err));
      } finally {
        setBatchBusy(null);
      }
    },
    [batchSelectedIds, batchBusy, wikiNameMap, message],
  );

  const handleBatchAnalyze = useCallback(async () => {
    if (batchSelectedIds.length === 0 || batchBusy) return;
    setBatchBusy('analyze');
    try {
      const updated = await api.assetAnalyze(batchSelectedIds, { force: true });
      const failedCount = updated.filter((a) => a.aiStatus === 'failed').length;
      if (failedCount > 0 && failedCount === updated.length) {
        message.warning(tr('AI 识别未完成，请检查模型服务配置'));
      } else {
        message.success(tr('已完成 {0} 项素材 AI 语义识别', updated.length));
      }
    } catch (err) {
      message.error(cleanAssetRpcError(err));
    } finally {
      setBatchBusy(null);
    }
  }, [batchSelectedIds, batchBusy, message]);

  const handleBatchExportZip = useCallback(async () => {
    if (batchSelectedIds.length === 0 || batchBusy) return;
    setBatchBusy('export');
    try {
      const res = await api.assetExportZip(batchSelectedIds);
      if (res?.ok) {
        message.success(tr('已导出 {0} 项素材（{1}）', res.exportedCount, formatAssetBytes(res.sizeBytes)));
      }
    } catch (err) {
      message.error(cleanAssetRpcError(err));
    } finally {
      setBatchBusy(null);
    }
  }, [batchSelectedIds, batchBusy, message]);

  const handleBatchDelete = useCallback(() => {
    if (batchSelectedIds.length === 0 || batchBusy) return;
    const targetIds = [...batchSelectedIds];
    const osTrash = isWindowsChrome() ? tr('Windows 回收站') : tr('macOS 废纸篓');
    const shortTrash = isWindowsChrome() ? tr('回收站') : tr('废纸篓');
    const hasBrandDefault = batchSelectedAssets.some((a) => a.isBrandDefault);
    modal.confirm({
      ...(modalZIndex !== undefined ? { zIndex: modalZIndex + 20 } : {}),
      title: tr('将已选 {0} 项素材移至{1}？', targetIds.length, shortTrash),
      content: tr('{0}仅从资源库移除，已生成的历史 PPT 画面通过快照保留不受影响（原文件将移至{1}，误删可恢复）。', hasBrandDefault ? (tr('所选素材包含默认品牌 Logo，删除后将同时取消默认绑定。') + ' ') : '', osTrash),
      okText: tr('移至{0}', shortTrash),
      okButtonProps: { danger: true },
      cancelText: tr('取消'),
      onOk: async () => {
        setBatchBusy('delete');
        try {
          const res = await api.assetDelete(targetIds);
          if (res.deleted.length > 0) {
            message.success(tr('已将 {0} 项素材移至{1}', res.deleted.length, shortTrash));
            const deletedSet = new Set(res.deleted);
            setBatchSelectedIds((prev) => prev.filter((id) => !deletedSet.has(id)));
            if (deletedSet.size >= targetIds.length) {
              handleExitBatchMode();
            }
          }
        } catch (err) {
          message.error(cleanAssetRpcError(err));
        } finally {
          setBatchBusy(null);
        }
      },
    });
  }, [batchSelectedIds, batchSelectedAssets, batchBusy, modal, modalZIndex, message, handleExitBatchMode]);

  const handleToggleBrandDefault = useCallback(
    async (asset: AssetSummary) => {
      try {
        const nextEnabled = !asset.isBrandDefault;
        const updated = await api.assetSetBrandDefault(asset.id, nextEnabled);
        if (updated) {
          const slotLabel = isLogoDarkSlot(updated.logoVariant) ? tr('深底默认 Logo') : tr('浅底默认 Logo');
          message.success(
            nextEnabled
              ? tr('已设为{0}{1}', updated.scope === 'project' ? tr('当前项目') : tr('全局'), slotLabel)
              : tr('已取消默认品牌 Logo'),
          );
        }
      } catch (err) {
        message.error(cleanAssetRpcError(err));
      }
    },
    [message],
  );

  const handleOpenInFinder = useCallback(
    (asset: AssetSummary) => {
      void api.assetOpenInFinder(asset.id).catch((err) => message.error(cleanAssetRpcError(err)));
    },
    [message],
  );

  const handleDeleteAsset = useCallback(
    (asset: AssetSummary) => {
      const osTrash = isWindowsChrome() ? tr('Windows 回收站') : tr('macOS 废纸篓');
      const shortTrash = isWindowsChrome() ? tr('回收站') : tr('废纸篓');
      const brandNote = asset.isBrandDefault
        ? tr('该素材当前为默认品牌 Logo，删除后将同时取消默认绑定。')
        : '';
      modal.confirm({
        title: tr('将「{0}」移至{1}？', asset.name, shortTrash),
        content: tr('{0}{1}仅从资源库移除，已生成的历史 PPT 画面通过快照保留不受影响（原文件将移至{2}，误删可恢复）。', brandNote, brandNote ? ' ' : '', osTrash),
        okText: tr('移至{0}', shortTrash),
        okButtonProps: { danger: true },
        cancelText: tr('取消'),
        onOk: async () => {
          try {
            const res = await api.assetDelete([asset.id]);
            if (res.deleted.length > 0) {
              message.success(tr('已移至{0}', shortTrash));
              setInternalDetailId((cur) => (cur === asset.id ? null : cur));
            }
          } catch (err) {
            message.error(cleanAssetRpcError(err));
          }
        },
      });
    },
    [modal, message],
  );

  const scopeOptions = useMemo<AssetSelectOption<AssetScopeFilter>[]>(() => {
    const list: AssetSelectOption<AssetScopeFilter>[] = [{ value: 'all', label: tr('全部范围') }];
    if (activeWikiId) {
      list.push({ value: 'context', label: tr('当前项目 + 全局') });
    }
    list.push({ value: 'global', label: tr('全局通用') });
    if (activeWikis.length > 0) {
      list.push({ value: 'project', label: tr('全部项目素材') });
      for (const w of activeWikis) {
        list.push({
          value: `wiki:${w.id}`,
          label: w.name,
          group: tr('项目空间'),
        });
      }
    }
    return list;
  }, [uiLocale(), activeWikiId, activeWikis]);

  const kindTabItems = useMemo(
    () => [
      { value: 'all' as const, label: tr('全部'), count: tabCounts.all > 0 ? tabCounts.all : undefined },
      { value: 'logo' as const, label: 'Logo', count: tabCounts.logo > 0 ? tabCounts.logo : undefined },
      { value: 'icon' as const, label: tr('图标'), count: tabCounts.icon > 0 ? tabCounts.icon : undefined },
      { value: 'product' as const, label: tr('产品'), count: tabCounts.product > 0 ? tabCounts.product : undefined },
      { value: 'media' as const, label: tr('配图'), count: tabCounts.media > 0 ? tabCounts.media : undefined },
    ],
    [uiLocale(), tabCounts],
  );

  const pickedAssets = useMemo(
    () => effectivePickedIds.map((id) => assetById.get(id)).filter((a): a is AssetSummary => Boolean(a)),
    [effectivePickedIds, assetById],
  );

  const internalDetailAsset = useMemo(
    () => (internalDetailId ? assetById.get(internalDetailId) ?? null : null),
    [internalDetailId, assetById],
  );

  const isIconWall = kindTab === 'icon' && viewMode === 'grid';
  const hasScopeFilterActive = !lockScope && scopeFilter !== 'all';
  const { scenario: emptyScenario, hideControls } = resolveAssetEmptyStateScenario({
    loaded,
    compact,
    mode,
    lockScope,
    totalAssetCount: assets.length,
    scopedAssetCount: tabCounts.all,
    kindTab,
    scopeFilter,
    selectedTag,
    searchQuery,
  });
  const bgMeta = PREVIEW_BG_META[previewBg];
  const pasteShortcut = isWindowsChrome() ? 'Ctrl+V' : '⌘V';

  const handleResetFilters = useCallback(() => {
    setKindTab('all');
    setSelectedTag(null);
    setSearchQuery('');
    if (!lockScope) {
      setScopeFilter('all');
    }
  }, [setKindTab, setSelectedTag, setSearchQuery, lockScope, setScopeFilter]);

  const handleViewAllCategories = useCallback(() => {
    setKindTab('all');
    setSelectedTag(null);
  }, [setKindTab, setSelectedTag]);

  const handleCyclePreviewBg = useCallback(() => {
    setPreviewBg(NEXT_PREVIEW_BG[previewBg]);
  }, [previewBg, setPreviewBg]);

  const renderEmptyState = () => {
    const isTightEmpty = compact || lockScope?.scope === 'project';
    const rootClass = `ast-empty-minimal${isTightEmpty ? ' ast-empty-minimal--compact' : ''}`;

    const renderMinimal = (cfg: {
      icon: ReactNode;
      title: string;
      desc?: string;
      actions?: ReactNode;
      isStatus?: boolean;
    }) => (
      <div className={rootClass} role={cfg.isStatus ? 'status' : undefined}>
        <span className="ast-empty-minimal__ico" aria-hidden="true">
          {cfg.icon}
        </span>
        <h3 className="ast-empty-minimal__title">{cfg.title}</h3>
        {cfg.desc && <p className="ast-empty-minimal__desc">{cfg.desc}</p>}
        {cfg.actions && <div className="ast-empty-minimal__acts">{cfg.actions}</div>}
      </div>
    );

    if (emptyScenario === 'loading') {
      return renderMinimal({
        icon: <TopbarPageIcon kind="assets" size={compact ? 22 : 28} />,
        title: tr('正在加载…'),
        isStatus: true,
      });
    }

    if (emptyScenario === 'compact-filtered') {
      return renderMinimal({
        icon: <RiSearchLine size={22} />,
        title: tr('无匹配素材'),
        desc: tr('试试其他关键词，或清空筛选'),
        actions: (
          <button type="button" className="ast-action-btn" onClick={handleResetFilters}>
            <span>{tr('重置筛选')}</span>
          </button>
        ),
      });
    }

    if (emptyScenario === 'compact-empty') {
      const compactUploadKind =
        kindTab !== 'all' ? EMPTY_CATEGORY_META[kindTab].uploadKind : undefined;

      return renderMinimal({
        icon: <TopbarPageIcon kind="assets" size={22} />,
        title: lockScope?.scope === 'project' ? tr('暂无项目素材') : tr('暂无素材'),
        desc: tr('上传后即可在此直接选用'),
        actions:
          onUploadClick || onOpenFullLibrary ? (
            <>
              {onUploadClick && (
                <button
                  type="button"
                  className="ast-action-btn"
                  onClick={() => onUploadClick(compactUploadKind)}
                >
                  <RiAddLine size={13} aria-hidden="true" />
                  <span>{tr('上传素材')}</span>
                </button>
              )}
              {onOpenFullLibrary && (
                <button
                  type="button"
                  className="ast-empty-minimal__link"
                  onClick={onOpenFullLibrary}
                >
                  {tr('查看全局素材')}
                </button>
              )}
            </>
          ) : null,
      });
    }

    if (emptyScenario === 'first-run') {
      return renderMinimal({
        icon: <TopbarPageIcon kind="assets" size={28} />,
        title: tr('暂无素材'),
        desc: tr('拖入图片或 SVG，或按 {0} 粘贴', pasteShortcut),
        actions: onUploadClick ? (
          <button type="button" className="ast-action-btn" onClick={() => onUploadClick()}>
            <RiAddLine size={13} aria-hidden="true" />
            <span>{tr('上传素材')}</span>
          </button>
        ) : null,
      });
    }

    if (emptyScenario === 'project-empty') {
      return renderMinimal({
        icon: <TopbarPageIcon kind="assets" size={28} />,
        title: tr('暂无项目素材'),
        desc: tr('拖入图片或 SVG，当前项目优先调用'),
        actions:
          onUploadClick || onOpenFullLibrary ? (
            <>
              {onUploadClick && (
                <button type="button" className="ast-action-btn" onClick={() => onUploadClick()}>
                  <RiAddLine size={13} aria-hidden="true" />
                  <span>{tr('上传素材')}</span>
                </button>
              )}
              {onOpenFullLibrary && (
                <button
                  type="button"
                  className="ast-empty-minimal__link"
                  onClick={onOpenFullLibrary}
                >
                  {tr('查看全局素材')}
                </button>
              )}
            </>
          ) : null,
      });
    }

    if (emptyScenario === 'category-empty' && kindTab !== 'all') {
      const meta = EMPTY_CATEGORY_META[kindTab];
      return renderMinimal({
        icon: renderEmptyCategoryIcon(kindTab, 24),
        title: meta.emptyTitle,
        desc: onUploadClick ? tr('拖入文件，或点击下方直接上传') : tr('当前分类下暂无素材'),
        actions: (
          <>
            {onUploadClick && (
              <button
                type="button"
                className="ast-action-btn"
                onClick={() => onUploadClick(meta.uploadKind)}
              >
                <RiAddLine size={13} aria-hidden="true" />
                <span>{meta.uploadLabel}</span>
              </button>
            )}
            <button
              type="button"
              className={onUploadClick ? 'ast-empty-minimal__link' : 'ast-action-btn'}
              onClick={handleViewAllCategories}
            >
              {tr('查看全部')}
            </button>
          </>
        ),
      });
    }

    if (emptyScenario === 'filter-empty') {
      return renderMinimal({
        icon: <RiSearchLine size={24} />,
        title: tr('无匹配素材'),
        desc: tr('试试其他关键词，或清空筛选'),
        actions: (
          <button type="button" className="ast-action-btn" onClick={handleResetFilters}>
            <span>{tr('重置筛选')}</span>
          </button>
        ),
      });
    }

    return renderMinimal({
      icon: <TopbarPageIcon kind="assets" size={28} />,
      title: tr('暂无素材'),
      desc:
        mode === 'manage'
          ? tr('拖入图片或 SVG，或按 {0} 粘贴', pasteShortcut)
          : tr('上传后即可在此直接选用'),
      actions:
        onUploadClick || onOpenFullLibrary ? (
          <>
            {onUploadClick && (
              <button type="button" className="ast-action-btn" onClick={() => onUploadClick()}>
                <RiAddLine size={13} aria-hidden="true" />
                <span>{tr('上传素材')}</span>
              </button>
            )}
            {onOpenFullLibrary && (
              <button
                type="button"
                className="ast-empty-minimal__link"
                onClick={onOpenFullLibrary}
              >
                {tr('查看全局素材')}
              </button>
            )}
          </>
        ) : null,
    });
  };

  return (
    <div className={`ast-browser ${compact ? 'is-compact' : ''}`}>
      {!hideControls && (
      <div className="ast-browser__controls">
        <div className="overview-toolbar">
          <div className="overview-toolbar__group">
            <SegmentedTabs
              label={tr('素材分类筛选')}
              items={kindTabItems}
              value={kindTab}
              onChange={(next) => {
                setKindTab(next);
                setSelectedTag(null);
              }}
            />
          </div>

          <div className="overview-toolbar__group overview-toolbar__group--end">
            {!lockScope && (
              <AssetSelect<AssetScopeFilter>
                size="sm"
                variant="toolbar"
                className="ast-scope-select"
                ariaLabel={tr('作用域筛选')}
                leadingIcon={<RiFolder3Line size={13} />}
                active={hasScopeFilterActive}
                menuMinWidth={184}
                value={scopeFilter}
                options={scopeOptions}
                onChange={setScopeFilter}
              />
            )}

            <OverviewSearch
              label={tr('搜索素材')}
              placeholder={compact ? tr('搜索素材…') : tr('搜索素材或标签…')}
              value={searchQuery}
              onChange={setSearchQuery}
              shortcut={searchShortcut && !internalDetailAsset && !batchTagModalOpen && !batchMoveModalOpen}
            />
          </div>

          {!compact && (
            <div className="overview-toolbar__view">
              <Tooltip title={tr('缩略图底色：当前为{0}（点击切换为{1}）', bgMeta.label, bgMeta.nextLabel)}>
                <button
                  type="button"
                  className={`ast-bg-cycle-btn${previewBg !== 'checker' ? ' is-active' : ''}`}
                  aria-label={tr('切换缩略图底色，当前为{0}', bgMeta.label)}
                  onClick={handleCyclePreviewBg}
                >
                  {previewBg === 'light' ? (
                    <RiSunLine size={14} aria-hidden="true" />
                  ) : previewBg === 'dark' ? (
                    <RiMoonLine size={14} aria-hidden="true" />
                  ) : (
                    <RiGridLine size={14} aria-hidden="true" />
                  )}
                </button>
              </Tooltip>

              <ViewToggle value={viewMode} onChange={setViewMode} />
            </div>
          )}
        </div>

        {/* High-frequency tag filter strip */}
        {topTags.length > 0 && (
          <div className="ast-tag-bar" role="group" aria-label={tr('按标签筛选')}>
            {selectedTag && (
              <button
                type="button"
                className="ast-tag-pill is-active"
                onClick={() => setSelectedTag(null)}
              >
                <span>{tr('全部标签')}</span>
              </button>
            )}
            {topTags.map(({ tag, count }) => {
              const active = selectedTag === tag;
              return (
                <button
                  key={tag}
                  type="button"
                  className={`ast-tag-pill ${active ? 'is-active' : ''}`}
                  aria-pressed={active}
                  onClick={() => setSelectedTag(active ? null : tag)}
                >
                  <span>#{tag}</span>
                  <span className="ast-tag-pill__cnt">{count}</span>
                </button>
              );
            })}
          </div>
        )}

        {/* Default Brand Logos summary strip (when Logos exist) */}
        {showBrandStrip && (brandDefaults.light || brandDefaults.dark) && (kindTab === 'all' || kindTab === 'logo') && (
          <div className="ast-brand-strip">
            <span className="ast-brand-strip__label">
              <RiStarFill size={12} style={{ color: 'var(--primary)' }} aria-hidden="true" />
              <span>
                {effectiveActiveWikiId
                  ? tr('{0}生效默认 Logo', wikiNameMap.get(effectiveActiveWikiId) ?? tr('当前项目'))
                  : tr('全局默认品牌 Logo')}
              </span>
            </span>
            {brandDefaults.light && (
              <button
                type="button"
                className="ast-brand-strip__chip"
                onClick={() => openDetail(brandDefaults.light!)}
              >
                <span className="ast-brand-strip__thumb ast-stage-bg--light">
                  {resolveSafeAssetUrl(brandDefaults.light.thumbUrl || brandDefaults.light.rawUrl) && (
                    <img
                      src={resolveSafeAssetUrl(brandDefaults.light.thumbUrl || brandDefaults.light.rawUrl)}
                      alt=""
                    />
                  )}
                </span>
                <span>{tr('浅底 · {0}', brandDefaults.light.name)}</span>
              </button>
            )}
            {brandDefaults.dark && (
              <button
                type="button"
                className="ast-brand-strip__chip"
                onClick={() => openDetail(brandDefaults.dark!)}
              >
                <span className="ast-brand-strip__thumb ast-stage-bg--dark">
                  {resolveSafeAssetUrl(brandDefaults.dark.thumbUrl || brandDefaults.dark.rawUrl) && (
                    <img
                      src={resolveSafeAssetUrl(brandDefaults.dark.thumbUrl || brandDefaults.dark.rawUrl)}
                      alt=""
                    />
                  )}
                </span>
                <span>{tr('深底 · {0}', brandDefaults.dark.name)}</span>
              </button>
            )}
          </div>
        )}
      </div>
      )}

      {/* Main Gallery / List / Empty State */}
      {filteredAssets.length > 0 ? (
        <div
          className={`ast-grid ${viewMode === 'list' ? 'is-list' : ''} ${isIconWall ? 'is-icon-wall' : ''}`}
          aria-label={tr('素材列表')}
        >
          {filteredAssets.map((asset) => (
            <AssetCard
              key={asset.id}
              asset={asset}
              viewMode={viewMode}
              iconWall={isIconWall}
              compact={compact}
              mode={mode}
              previewBg={previewBg}
              wikiName={asset.wikiId ? wikiNameMap.get(asset.wikiId) : undefined}
              selected={
                mode === 'pick-multi'
                  ? effectivePickedSet.has(asset.id)
                  : mode === 'manage' && batchSelectedSet.has(asset.id)
              }
              selectable={mode === 'manage'}
              selecting={isManageSelecting}
              draggableAsset={draggableCards}
              highlighted={highlightedAssetId === asset.id}
              onPrimaryClick={handlePrimaryClick}
              onToggleSelect={mode === 'manage' ? handleToggleManageSelect : undefined}
              onOpenDetail={openDetail}
              onMentionInChat={onMentionInChat}
              onToggleBrandDefault={mode === 'manage' ? handleToggleBrandDefault : undefined}
              onOpenInFinder={mode === 'manage' ? handleOpenInFinder : undefined}
              onDelete={mode === 'manage' ? handleDeleteAsset : undefined}
              onAssetDragStart={onCardDragStart}
              onAssetDragEnd={onCardDragEnd}
            />
          ))}
        </div>
      ) : (
        renderEmptyState()
      )}

      {/* Manage Mode Floating Single-Row Batch Action Bar */}
      {mode === 'manage' && (batchSelectedIds.length > 0 || isBatchModeActive) && (
        <div className="ast-batchbar" role="region" aria-label={tr('批量管理操作栏')}>
          <div className="ast-batchbar__left">
            <span className="ast-batchbar__count">
              {tr('已选')} <strong>{batchSelectedIds.length}</strong> {countNoun('项', batchSelectedIds.length)}
            </span>
            <button
              type="button"
              className="ast-batchbar__link"
              disabled={filteredAssets.length === 0 || batchBusy !== null}
              onClick={handleToggleSelectAllVisible}
            >
              {allFilteredSelected ? tr('取消全选') : tr('全选当前')}
            </button>
          </div>
          <div className="ast-batchbar__acts">
            <button
              type="button"
              className="ast-batchbar__btn"
              disabled={batchSelectedIds.length === 0 || batchBusy !== null}
              onClick={() => setBatchTagModalOpen(true)}
            >
              {batchBusy === 'tag' ? (
                <RiLoader4Line size={13} className="spin" aria-hidden="true" />
              ) : (
                <RiPriceTag3Line size={13} aria-hidden="true" />
              )}
              <span>{tr('批量打标')}</span>
            </button>
            <button
              type="button"
              className="ast-batchbar__btn"
              disabled={batchSelectedIds.length === 0 || batchBusy !== null}
              onClick={() => setBatchMoveModalOpen(true)}
            >
              {batchBusy === 'move' ? (
                <RiLoader4Line size={13} className="spin" aria-hidden="true" />
              ) : (
                <RiFolderTransferLine size={13} aria-hidden="true" />
              )}
              <span>{tr('移动归属')}</span>
            </button>
            <button
              type="button"
              className="ast-batchbar__btn"
              disabled={batchSelectedIds.length === 0 || batchBusy !== null}
              onClick={() => void handleBatchAnalyze()}
            >
              {batchBusy === 'analyze' ? (
                <RiLoader4Line size={13} className="spin" aria-hidden="true" />
              ) : (
                <RiSparkling2Line size={13} aria-hidden="true" />
              )}
              <span>{tr('AI 识别')}</span>
            </button>
            <button
              type="button"
              className="ast-batchbar__btn"
              disabled={batchSelectedIds.length === 0 || batchBusy !== null}
              onClick={() => void handleBatchExportZip()}
            >
              {batchBusy === 'export' ? (
                <RiLoader4Line size={13} className="spin" aria-hidden="true" />
              ) : (
                <RiDownload2Line size={13} aria-hidden="true" />
              )}
              <span>{tr('导出 .zip')}</span>
            </button>
            <button
              type="button"
              className="ast-batchbar__btn ast-batchbar__btn--danger"
              disabled={batchSelectedIds.length === 0 || batchBusy !== null}
              onClick={handleBatchDelete}
            >
              {batchBusy === 'delete' ? (
                <RiLoader4Line size={13} className="spin" aria-hidden="true" />
              ) : (
                <RiDeleteBinLine size={13} aria-hidden="true" />
              )}
              <span>{tr('移至{0}', isWindowsChrome() ? tr('回收站') : tr('废纸篓'))}</span>
            </button>
            <span className="ast-batchbar__sep" aria-hidden="true" />
            <button
              type="button"
              className="ast-batchbar__exit"
              disabled={batchBusy !== null}
              onClick={handleExitBatchMode}
            >
              {tr('退出')}
            </button>
          </div>
        </div>
      )}

      {/* Batch Tagging Lightweight Modal */}
      {batchTagModalOpen && (
        <AssetBatchTagModal
          selectedAssets={batchSelectedAssets}
          busy={batchBusy === 'tag'}
          zIndex={modalZIndex}
          onSubmit={(patch) => void handleBatchApplyTags(patch)}
          onClose={() => setBatchTagModalOpen(false)}
        />
      )}

      {/* Batch Move Scope Lightweight Modal (reusing AssetSelect) */}
      {batchMoveModalOpen && (
        <AssetBatchMoveModal
          selectedCount={batchSelectedIds.length}
          wikis={activeWikis}
          defaultWikiId={effectiveActiveWikiId}
          busy={batchBusy === 'move'}
          zIndex={modalZIndex}
          onSubmit={(dest) => void handleBatchMoveScope(dest)}
          onClose={() => setBatchMoveModalOpen(false)}
        />
      )}

      {/* Multi-Pick Sticky Confirmation Footer (hidden when parent modal renders its own bottom footer) */}
      {mode === 'pick-multi' && !hidePickBar && (
        <div className="ast-pickbar">
          <span className="ast-pickbar__info" aria-live="polite">
            {tr('已选择')} <strong>{pickedAssets.length}</strong> {countNoun('项素材', pickedAssets.length)}
          </span>
          <div className="ast-pickbar__acts">
            {pickedAssets.length > 0 && (
              <button
                type="button"
                className="ast-action-btn"
                onClick={() => updatePickedIds(() => [])}
              >
                {tr('清空选择')}
              </button>
            )}
            <button
              type="button"
              className="ast-action-btn ast-action-btn--ink"
              disabled={pickedAssets.length === 0}
              onClick={() => onPickMulti?.(pickedAssets)}
            >
              <RiCheckLine size={14} aria-hidden="true" />
              <span>{tr('确认选用')}{pickedAssets.length > 0 ? ` (${pickedAssets.length})` : ''}</span>
            </button>
          </div>
        </div>
      )}

      {/* Internal Detail Modal Fallback when parent doesn't supply onOpenDetail */}
      {!onOpenDetail && (
        <AssetDetailModal
          asset={internalDetailAsset}
          wikis={wikis}
          zIndex={modalZIndex}
          onClose={() => setInternalDetailId(null)}
          onMentionInChat={onMentionInChat}
          onOpenStudioProject={onOpenStudioProject}
        />
      )}
    </div>
  );
});

const AssetBatchTagModal = memo(function AssetBatchTagModal({
  selectedAssets,
  busy,
  zIndex,
  onSubmit,
  onClose,
}: {
  selectedAssets: AssetSummary[];
  busy: boolean;
  zIndex?: number;
  onSubmit(patch: { addTags: string[]; removeTags: string[] }): void;
  onClose(): void;
}) {
  useUiLocale();
  const studioTheme = useStudioTheme();
  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [addTags, setAddTags] = useState<string[]>([]);
  const [tagDraft, setTagDraft] = useState('');
  const [removeTags, setRemoveTags] = useState<string[]>([]);

  const existingTags = useMemo(() => {
    const counts = new Map<string, { label: string; count: number }>();
    for (const asset of selectedAssets) {
      for (const raw of asset.tags) {
        const key = raw.toLowerCase();
        const cur = counts.get(key);
        if (cur) cur.count += 1;
        else counts.set(key, { label: raw, count: 1 });
      }
    }
    return [...counts.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label)).slice(0, 16);
  }, [selectedAssets]);

  useEffect(() => {
    requestAnimationFrame(() => inputRef.current?.focus() ?? dialogRef.current?.focus());
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || busy || e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
      const selfZ = zIndex ?? 58;
      const stacked = document.querySelectorAll(BATCH_TOP_OVERLAY_SELECTOR);
      for (let i = 0; i < stacked.length; i += 1) {
        const node = stacked[i];
        if (!isOverlayElementVisible(node)) continue;
        if (getBatchOverlayZIndex(node) > selfZ) return;
      }
      e.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [busy, zIndex, onClose]);

  const commitDraft = useCallback((raw: string) => {
    const pieces = raw
      .split(/[,，\n]/)
      .map((s) => s.trim().slice(0, 32))
      .filter(Boolean);
    if (pieces.length === 0) return;
    setAddTags((prev) => {
      const next = [...prev];
      const lower = new Set(prev.map((t) => t.toLowerCase()));
      for (const p of pieces) {
        if (next.length >= 20) break;
        if (!lower.has(p.toLowerCase())) {
          lower.add(p.toLowerCase());
          next.push(p);
        }
      }
      return next;
    });
    setTagDraft('');
  }, []);

  const handleConfirm = () => {
    const mergedAdd = [...addTags];
    if (tagDraft.trim()) {
      const lower = new Set(mergedAdd.map((t) => t.toLowerCase()));
      for (const p of tagDraft.split(/[,，\n]/).map((s) => s.trim().slice(0, 32)).filter(Boolean)) {
        if (mergedAdd.length < 20 && !lower.has(p.toLowerCase())) {
          lower.add(p.toLowerCase());
          mergedAdd.push(p);
        }
      }
    }
    if (mergedAdd.length === 0 && removeTags.length === 0) return;
    onSubmit({ addTags: mergedAdd, removeTags });
  };

  const canConfirm = !busy && (addTags.length > 0 || tagDraft.trim().length > 0 || removeTags.length > 0);

  const node = (
    <div
      className="ast-modal-backdrop studio-theme-scope studio-theme-portal"
      data-appearance={studioTheme.appearance}
      data-theme-id={studioTheme.themeId}
      style={zIndex !== undefined ? { ...studioTheme.contrastStyle, zIndex } : studioTheme.contrastStyle}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy && !document.querySelector('.ast-select-menu')) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="ast-modal ast-modal--compact"
        data-appearance={studioTheme.appearance}
        data-theme-id={studioTheme.themeId}
        style={studioTheme.contrastStyle}
        role="dialog"
        aria-modal="true"
        aria-label={tr('批量打标')}
        tabIndex={-1}
      >
        <header className="ast-modal__head">
          <div className="ast-modal__title-wrap">
            <h2 className="ast-modal__title">{tr('批量打标')}</h2>
            <span className="ast-modal__sub">{tr('已选 {0} 项素材', selectedAssets.length)}</span>
          </div>
          <button
            type="button"
            className="ast-modal__close"
            aria-label={tr('关闭批量打标')}
            disabled={busy}
            onClick={onClose}
          >
            <RiCloseLine size={17} />
          </button>
        </header>

        <div className="ast-batch-modal-body">
          <div className="ast-field">
            <label className="ast-field__label" htmlFor="ast-batch-add-tags">
              <span>{tr('追加标签')}</span>
              <span className="ast-field__hint">{tr('回车或逗号分隔')}</span>
            </label>
            <div className="ast-tags-editor">
              {addTags.map((tag) => (
                <span key={tag} className="ast-tag-chip">
                  <span>#{tag}</span>
                  <button
                    type="button"
                    aria-label={tr('取消追加标签 {0}', tag)}
                    onClick={() => setAddTags((prev) => prev.filter((t) => t !== tag))}
                  >
                    <RiCloseLine size={11} />
                  </button>
                </span>
              ))}
              <input
                ref={inputRef}
                id="ast-batch-add-tags"
                type="text"
                value={tagDraft}
                placeholder={tr('输入要批量添加的标签…')}
                onChange={(e) => setTagDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === 'Enter' || e.key === ',') {
                    e.preventDefault();
                    commitDraft(tagDraft);
                  } else if (e.key === 'Backspace' && !tagDraft && addTags.length > 0) {
                    setAddTags((prev) => prev.slice(0, -1));
                  }
                }}
              />
            </div>
          </div>

          {existingTags.length > 0 && (
            <div className="ast-field">
              <div className="ast-field__label">
                <span>{tr('已有标签（点击标记移除）')}</span>
                {removeTags.length > 0 && (
                  <span className="ast-field__hint">{tr('将移除 {0} 个', removeTags.length)}</span>
                )}
              </div>
              <div className="ast-tag-bar">
                {existingTags.map(({ label, count }) => {
                  const marked = removeTags.includes(label);
                  return (
                    <button
                      key={label}
                      type="button"
                      className={`ast-tag-pill ${marked ? 'is-remove' : ''}`}
                      aria-pressed={marked}
                      onClick={() =>
                        setRemoveTags((prev) =>
                          prev.includes(label) ? prev.filter((t) => t !== label) : [...prev, label],
                        )
                      }
                    >
                      <span>{marked ? `× #${label}` : `#${label}`}</span>
                      <span className="ast-tag-pill__cnt">{count}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        <footer className="ast-modal__foot">
          <span className="ast-field__hint">{tr('手动设置的标签将被锁定，AI 识别不会覆盖')}</span>
          <div className="ast-modal__foot-group">
            <button type="button" className="ast-modal-btn" disabled={busy} onClick={onClose}>
              {tr('取消')}
            </button>
            <button
              type="button"
              className="ast-modal-btn ast-modal-btn--primary"
              disabled={!canConfirm}
              onClick={handleConfirm}
            >
              {busy ? (
                <RiLoader4Line size={14} className="spin" aria-hidden="true" />
              ) : (
                <RiCheckLine size={14} aria-hidden="true" />
              )}
              <span>{tr('应用标签')}</span>
            </button>
          </div>
        </footer>
      </div>
    </div>
  );

  const portalRoot =
    typeof document !== 'undefined' ? (document.querySelector('.app') ?? document.body) : null;
  return portalRoot ? createPortal(node, portalRoot) : node;
});

const AssetBatchMoveModal = memo(function AssetBatchMoveModal({
  selectedCount,
  wikis,
  defaultWikiId,
  busy,
  zIndex,
  onSubmit,
  onClose,
}: {
  selectedCount: number;
  wikis: WikiSummary[];
  defaultWikiId: string | null;
  busy: boolean;
  zIndex?: number;
  onSubmit(dest: { scope: AssetScope; wikiId: string | null }): void;
  onClose(): void;
}) {
  useUiLocale();
  const studioTheme = useStudioTheme();
  const dialogRef = useRef<HTMLDivElement>(null);
  const [targetValue, setTargetValue] = useState<string>(() =>
    defaultWikiId && wikis.some((w) => w.id === defaultWikiId) ? `wiki:${defaultWikiId}` : 'global',
  );

  const targetOptions = useMemo<AssetSelectOption<string>[]>(() => {
    const list: AssetSelectOption<string>[] = [{ value: 'global', label: tr('全局通用（所有 PPT 可用）') }];
    for (const w of wikis) {
      list.push({ value: `wiki:${w.id}`, label: w.name, group: tr('项目空间') });
    }
    return list;
  }, [uiLocale(), wikis]);

  useEffect(() => {
    requestAnimationFrame(() => dialogRef.current?.focus());
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || busy || e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
      const selfZ = zIndex ?? 58;
      const stacked = document.querySelectorAll(BATCH_TOP_OVERLAY_SELECTOR);
      for (let i = 0; i < stacked.length; i += 1) {
        const node = stacked[i];
        if (!isOverlayElementVisible(node)) continue;
        if (getBatchOverlayZIndex(node) > selfZ) return;
      }
      e.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [busy, zIndex, onClose]);

  const handleConfirm = () => {
    if (busy) return;
    if (targetValue.startsWith('wiki:')) {
      onSubmit({ scope: 'project', wikiId: targetValue.slice(5) });
    } else {
      onSubmit({ scope: 'global', wikiId: null });
    }
  };

  const node = (
    <div
      className="ast-modal-backdrop studio-theme-scope studio-theme-portal"
      data-appearance={studioTheme.appearance}
      data-theme-id={studioTheme.themeId}
      style={zIndex !== undefined ? { ...studioTheme.contrastStyle, zIndex } : studioTheme.contrastStyle}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy && !document.querySelector('.ast-select-menu')) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="ast-modal ast-modal--compact"
        data-appearance={studioTheme.appearance}
        data-theme-id={studioTheme.themeId}
        style={studioTheme.contrastStyle}
        role="dialog"
        aria-modal="true"
        aria-label={tr('移动素材归属')}
        tabIndex={-1}
      >
        <header className="ast-modal__head">
          <div className="ast-modal__title-wrap">
            <h2 className="ast-modal__title">{tr('移动归属')}</h2>
            <span className="ast-modal__sub">{tr('已选 {0} 项素材', selectedCount)}</span>
          </div>
          <button
            type="button"
            className="ast-modal__close"
            aria-label={tr('关闭移动归属')}
            disabled={busy}
            onClick={onClose}
          >
            <RiCloseLine size={17} />
          </button>
        </header>

        <div className="ast-batch-modal-body">
          <div className="ast-field">
            <label className="ast-field__label" htmlFor="ast-batch-move-scope">
              {tr('目标可见范围')}
            </label>
            <AssetSelect
              id="ast-batch-move-scope"
              size="md"
              ariaLabel={tr('目标可见范围')}
              value={targetValue}
              options={targetOptions}
              disabled={busy}
              onChange={setTargetValue}
            />
            <span className="ast-field__hint">
              {tr('设为项目空间后，该素材仅在对应项目及所属 PPT 中优先展示与调用。')}
            </span>
          </div>
        </div>

        <footer className="ast-modal__foot">
          <span />
          <div className="ast-modal__foot-group">
            <button type="button" className="ast-modal-btn" disabled={busy} onClick={onClose}>
              {tr('取消')}
            </button>
            <button
              type="button"
              className="ast-modal-btn ast-modal-btn--primary"
              disabled={busy}
              onClick={handleConfirm}
            >
              {busy ? (
                <RiLoader4Line size={14} className="spin" aria-hidden="true" />
              ) : (
                <RiCheckLine size={14} aria-hidden="true" />
              )}
              <span>{tr('确认移动')}</span>
            </button>
          </div>
        </footer>
      </div>
    </div>
  );

  const portalRoot =
    typeof document !== 'undefined' ? (document.querySelector('.app') ?? document.body) : null;
  return portalRoot ? createPortal(node, portalRoot) : node;
});
