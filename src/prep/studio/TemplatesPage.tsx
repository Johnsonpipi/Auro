import { tr } from '../../../electron/i18n';
import { displayStyleDetail } from '../../../electron/studio-locale';
import { useDeckLocale, useUiLocale } from '../../shared/useUiLocale';
import {
  RiAddLine,
  RiArrowLeftSLine,
  RiArrowRightSLine,
  RiChat3Line,
  RiCheckLine,
  RiCloseLine,
  RiDeleteBinLine,
  RiDownload2Line,
  RiEditLine,
  RiEyeLine,
  RiFileCopyLine,
  RiFileUploadLine,
  RiFolderZipLine,
  RiGridLine,
  RiImageLine,
  RiLayoutGridLine,
  RiLoader4Line,
  RiMoreFill,
  RiPaletteLine,
  RiSearchLine,
  RiSparkling2Line,
} from '@remixicon/react';
import { App as AntApp, Button, Dropdown, Input, Modal, Tooltip } from 'antd';
import type { MenuProps } from 'antd';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useFileDrop } from '../shared/useFileDrop';
import { createPortal } from 'react-dom';
import { copyTextToClipboard } from '../../shared/clipboard';
import { ApiKeyChip, describeMissingEngine } from '../shared/ApiKeyNotice';
import { cleanRpcError } from '../shared/cleanRpcError';
import { OverviewSearch, SegmentedTabs, ViewToggle } from '../shared/OverviewControls';
import { TopbarPageIcon } from '../shared/TopbarPageIcon';
import { TopbarMiniButton } from '../TopbarMiniButton';
import type {
  PlaybookImportResult,
  PptStyleId,
  StudioAgentSettingsView,
  StudioProjectSummary,
  StyleCatalog,
  StyleDetail,
  StyleImportConflictStrategy,
  StyleImportResult,
} from '../../../electron/types';
import { api } from '../../api';
import {
  clearCustomStylePersistence,
  clearStudioProjectPersistence,
  getSession,
  oneOf,
  PERSIST_KEYS,
  SESSION_KEYS,
  setSession,
  usePersistedState,
  useSessionState,
} from '../statePersist';
import { ChatText } from './ChatText';
import { formatRelativeTime } from './StudioHub';
import { useStudioTheme } from './studioTheme';
import './templates.css';

type FilterTab = 'all' | 'custom' | 'builtin' | 'draft';
type TemplateViewMode = 'grid' | 'list';
type DetailViewTab = 'stage' | 'sheet' | 'spec';

const FILTER_TABS = ['all', 'custom', 'builtin', 'draft'] as const satisfies readonly FilterTab[];
const TEMPLATE_VIEW_MODES = ['grid', 'list'] as const satisfies readonly TemplateViewMode[];
const isFilterTab = oneOf(FILTER_TABS);
const isTemplateViewMode = oneOf(TEMPLATE_VIEW_MODES);

interface TemplatesUiSession {
  searchQuery: string;
  sheetPreviewIds: Record<string, boolean>;
  scrollTop: number;
  detailTab: DetailViewTab;
}

const DEFAULT_TEMPLATES_UI: TemplatesUiSession = {
  searchQuery: '',
  sheetPreviewIds: {},
  scrollTop: 0,
  detailTab: 'stage',
};

const SUPPORTED_SOURCE_RE = /\.(pdf|html?|pptx)$/i;
const SUPPORTED_ARCHIVE_RE = /\.zip$/i;
const SUPPORTED_ASSET_MEDIA_RE = /\.(png|jpe?g|webp|gif|avif|svg)$/i;

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

function getFocusableElements(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => el.offsetParent !== null && !el.hasAttribute('aria-hidden'),
  );
}

interface TemplatesPageProps {
  catalogs: StyleCatalog[];
  projects: StudioProjectSummary[];
  hasKey: boolean;
  studioAgent?: StudioAgentSettingsView;
  extractPlaybookWithTemplate?: boolean;
  running: boolean;
  inShow?: boolean;
  sidebarCollapsed?: boolean;
  onCollapseMini?(): void;
  onOpenSettings(): void;
  onPlaybooksChanged?(): void;
  onUseStyleForNewPpt(styleId: PptStyleId): void;
  onOpenTemplateWorkbench(projectId: string, autoStarted?: boolean): void;
  /** Optional unified topbar left slot provided by DesignLibraryPage (Scheme A). */
  headerLeft?: ReactNode;
  /** Optional cross-tab dropped design-doc paths routed from Assets tab. */
  incomingDrop?: { paths: string[]; seq: number } | null;
  onConsumeIncomingDrop?(seq: number): void;
  /** Optional cross-tab drop handoff when images/SVG are dropped onto Templates tab. */
  onCrossTabDropAssets?(batch: { paths: string[]; images: File[] }): void;
}

function previewSlideUrl(rawUrl: string, slideIndex: number): string {
  const [base] = rawUrl.split('#');
  const sep = base.includes('?') ? '&' : '?';
  // The stage reads a 1-based hash before broadcasting its first slide.
  // Keep the selected slide when a language change reloads the iframe.
  return `${base}${sep}_snthumb=1#${slideIndex + 1}`;
}

const DEFAULT_STYLE_ORIGIN = 'studio://styles';

function resolveStudioOrigin(url?: string, fallback = DEFAULT_STYLE_ORIGIN): string {
  if (!url) return fallback;
  try {
    const parsed = new URL(url);
    if (parsed.origin && parsed.origin !== 'null' && parsed.origin.startsWith('studio://')) {
      return parsed.origin;
    }
    if (parsed.protocol === 'studio:') {
      const host = parsed.host || parsed.pathname.match(/^\/\/([^/]+)/)?.[1];
      if (host) return `studio://${host}`;
    }
  } catch {
    /* ignore malformed url */
  }
  return fallback;
}

export const TemplatesPage = memo(function TemplatesPage({
  catalogs,
  projects,
  hasKey,
  studioAgent,
  extractPlaybookWithTemplate = false,
  running,
  inShow,
  sidebarCollapsed = false,
  onCollapseMini,
  onOpenSettings,
  onPlaybooksChanged,
  onUseStyleForNewPpt,
  onOpenTemplateWorkbench,
  headerLeft,
  incomingDrop = null,
  onConsumeIncomingDrop,
  onCrossTabDropAssets,
}: TemplatesPageProps) {
  const language = useUiLocale();
  const { message, modal } = AntApp.useApp();
  const studioTheme = useStudioTheme();

  const pageRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const scrollTopRef = useRef<number>(
    getSession<TemplatesUiSession>(SESSION_KEYS.templatesUi, DEFAULT_TEMPLATES_UI).scrollTop,
  );
  const detailDialogRef = useRef<HTMLDivElement>(null);
  const detailSearchRef = useRef<HTMLInputElement>(null);
  const detailBodyRef = useRef<HTMLDivElement>(null);
  const detailIframeRef = useRef<HTMLIFrameElement>(null);
  const railListRef = useRef<HTMLDivElement>(null);
  const prevFocusRef = useRef<HTMLElement | null>(null);

  const [busy, setBusy] = useState(false);
  const [filterTab, setFilterTab] = usePersistedState<FilterTab>(
    PERSIST_KEYS.templatesFilterTab,
    'all',
    { validate: isFilterTab },
  );
  const [viewMode, setViewMode] = usePersistedState<TemplateViewMode>(
    PERSIST_KEYS.templatesViewMode,
    'grid',
    { validate: isTemplateViewMode },
  );
  const [uiSession, setUiSession] = useSessionState<TemplatesUiSession>(
    SESSION_KEYS.templatesUi,
    DEFAULT_TEMPLATES_UI,
  );
  const { searchQuery, sheetPreviewIds, detailTab } = uiSession;
  const setSearchQuery = useCallback(
    (next: string) => {
      setUiSession((cur) => (cur.searchQuery === next ? cur : { ...cur, searchQuery: next }));
    },
    [setUiSession],
  );
  const setSheetPreviewIds = useCallback(
    (next: Record<string, boolean> | ((prev: Record<string, boolean>) => Record<string, boolean>)) => {
      setUiSession((cur) => {
        const val = typeof next === 'function' ? next(cur.sheetPreviewIds) : next;
        return val === cur.sheetPreviewIds ? cur : { ...cur, sheetPreviewIds: val };
      });
    },
    [setUiSession],
  );
  const setDetailTab = useCallback(
    (next: DetailViewTab) => {
      setUiSession((cur) => (cur.detailTab === next ? cur : { ...cur, detailTab: next }));
    },
    [setUiSession],
  );
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [playbookConflict, setPlaybookConflict] = useState<
    Extract<PlaybookImportResult, { status: 'conflict' }> | null
  >(null);

  // Restore page scrollTop on remount and flush latest scrollTop on unmount without per-scroll re-renders
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && scrollTopRef.current > 0) {
      el.scrollTop = scrollTopRef.current;
    }
    return () => {
      const latest = getSession<TemplatesUiSession>(SESSION_KEYS.templatesUi, DEFAULT_TEMPLATES_UI);
      if (latest.scrollTop !== scrollTopRef.current) {
        setSession<TemplatesUiSession>(SESSION_KEYS.templatesUi, {
          ...latest,
          scrollTop: scrollTopRef.current,
        });
      }
    };
  }, []);

  // Prune deleted catalog IDs from sheetPreviewIds once catalogs have hydrated
  useEffect(() => {
    if (catalogs.length === 0) return;
    const validIds = new Set(catalogs.map((c) => c.id));
    setSheetPreviewIds((prev) => {
      const keys = Object.keys(prev);
      if (keys.every((k) => validIds.has(k))) return prev;
      const next: Record<string, boolean> = {};
      for (const k of keys) {
        if (validIds.has(k)) next[k] = prev[k];
      }
      return next;
    });
  }, [catalogs, setSheetPreviewIds]);

  // Detail Browser Modal state
  const [detailStyleId, setDetailStyleId] = useState<PptStyleId | null>(null);
  const [rawDetail, setDetail] = useState<StyleDetail | null>(null);
  const detail = useMemo(() => displayStyleDetail(rawDetail, language), [rawDetail, language]);
  const [detailLoadState, setDetailLoadState] = useState<'idle' | 'loading' | 'loaded' | 'not-found' | 'error'>('idle');
  const [detailLoadError, setDetailLoadError] = useState<string>('');
  const [detailReloadTick, setDetailReloadTick] = useState(0);
  const [detailLayoutQuery, setDetailLayoutQuery] = useState('');
  const [activeSlideIdx, setActiveSlideIdx] = useState(0);
  const [iframeSlideTotal, setIframeSlideTotal] = useState<number | null>(null);
  const [copiedHex, setCopiedHex] = useState<string | null>(null);

  // Rename Modal state
  const [renameTarget, setRenameTarget] = useState<{ id: PptStyleId; name: string } | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [renaming, setRenaming] = useState(false);

  // Template ZIP import conflict state
  const [importConflict, setImportConflict] = useState<
    Extract<StyleImportResult, { status: 'conflict' }> | null
  >(null);

  const customCatalogs = useMemo(
    () => catalogs.filter((c) => c.source === 'custom'),
    [catalogs],
  );
  const builtinCatalogs = useMemo(
    () => catalogs.filter((c) => c.source !== 'custom'),
    [catalogs],
  );
  const draftProjects = useMemo(
    () => projects.filter((p) => p.kind === 'template' && !p.templatePublished),
    [projects],
  );

  // If user was on 'draft' tab and deleted the last draft, return to 'all' (only after catalogs hydrate)
  useEffect(() => {
    if (catalogs.length === 0) return;
    if (filterTab === 'draft' && draftProjects.length === 0) {
      setFilterTab('all');
    }
  }, [catalogs.length, filterTab, draftProjects.length, setFilterTab]);

  const normalizedQuery = searchQuery.trim().toLowerCase();

  const matchesStyle = useCallback(
    (s: StyleCatalog) => {
      if (!normalizedQuery) return true;
      const haystack = [
        s.name,
        s.id,
        s.vibe,
        s.suitableFor,
        ...s.layouts.map((l) => `${l.name} ${l.id} ${l.usage}`),
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(normalizedQuery);
    },
    [normalizedQuery],
  );

  const matchesDraft = useCallback(
    (d: StudioProjectSummary) => {
      if (!normalizedQuery) return true;
      const haystack = `${d.title} ${d.templateVibe || ''}`.toLowerCase();
      return haystack.includes(normalizedQuery);
    },
    [normalizedQuery],
  );

  const filteredDrafts = useMemo(() => draftProjects.filter(matchesDraft), [draftProjects, matchesDraft]);
  const filteredCustom = useMemo(() => customCatalogs.filter(matchesStyle), [customCatalogs, matchesStyle]);
  const filteredBuiltin = useMemo(() => builtinCatalogs.filter(matchesStyle), [builtinCatalogs, matchesStyle]);

  const activeStyleSummary = useMemo(
    () => (detailStyleId ? catalogs.find((c) => c.id === detailStyleId) ?? null : null),
    [catalogs, detailStyleId],
  );

  const closeDetailModal = useCallback(() => {
    setDetailStyleId(null);
  }, []);

  // Manage focus restoration & view reset when opening/closing detail browser
  useEffect(() => {
    if (!detailStyleId) {
      setDetail(null);
      setDetailLoadState('idle');
      setDetailLoadError('');
      setDetailLayoutQuery('');
      const prev = prevFocusRef.current;
      prevFocusRef.current = null;
      if (prev && prev.isConnected) {
        window.requestAnimationFrame(() => prev.focus());
      }
      return;
    }
    if (!prevFocusRef.current) {
      prevFocusRef.current = document.activeElement as HTMLElement | null;
    }
    window.requestAnimationFrame(() => detailDialogRef.current?.focus());
    setDetailLayoutQuery('');
    setActiveSlideIdx(0);
    setIframeSlideTotal(null);
  }, [detailStyleId]);

  // Load style detail (re-triggered on manual retry without resetting active tab)
  useEffect(() => {
    if (!detailStyleId) return;
    let cancelled = false;
    setDetail(null);
    setDetailLoadState('loading');
    setDetailLoadError('');
    api
      .studioGetStyleDetail(detailStyleId)
      .then((res) => {
        if (cancelled) return;
        if (res) {
          setDetail(res);
          setDetailLoadState('loaded');
        } else {
          setDetail(null);
          setDetailLoadState('not-found');
        }
      })
      .catch((err) => {
        if (cancelled) return;
        setDetail(null);
        setDetailLoadState('error');
        setDetailLoadError(cleanRpcError(err));
      });
    return () => {
      cancelled = true;
    };
  }, [detailStyleId, detailReloadTick]);

  const detailMeta = detail ?? activeStyleSummary;
  const detailModalOpen = Boolean(detailStyleId && detailMeta);
  const [visitedStageStyleId, setVisitedStageStyleId] = useState<string | null>(null);
  const detailStageMounted =
    detailModalOpen && (detailTab === 'stage' || visitedStageStyleId === detailStyleId);

  useEffect(() => {
    if (!detailStyleId) {
      setVisitedStageStyleId(null);
    } else if (detailTab === 'stage' && visitedStageStyleId !== detailStyleId) {
      setVisitedStageStyleId(detailStyleId);
    }
  }, [detailStyleId, detailTab, visitedStageStyleId]);

  // Fall back from 'sheet' to 'stage' if the opened style has no contact-sheet preview
  useEffect(() => {
    if (!detailStyleId || detailTab !== 'sheet' || detailLoadState === 'loading') return;
    if (detailMeta && !(detail?.previewUrl || detailMeta.previewUrl)) {
      setDetailTab('stage');
    }
  }, [detailStyleId, detailTab, detailLoadState, detail?.previewUrl, detailMeta, setDetailTab]);

  const detailStageSrc = useMemo(() => {
    if (!detailMeta) return '';
    const raw =
      detail?.layoutsUrl ||
      detailMeta.layoutsUrl ||
      `studio://styles/${encodeURIComponent(detailMeta.id)}/layouts.html`;
    return previewSlideUrl(raw, activeSlideIdx);
  }, [detail, detailMeta, activeSlideIdx]);

  const detailStageOrigin = useMemo(
    () => resolveStudioOrigin(detailStageSrc, DEFAULT_STYLE_ORIGIN),
    [detailStageSrc],
  );

  const syncDeckLocale = useDeckLocale(detailIframeRef, detailStageOrigin);
  const totalDetailSlides = Math.max(
    iframeSlideTotal ?? 0,
    detailMeta?.layouts.length ?? 0,
  );

  const filteredDetailLayouts = useMemo(() => {
    const layouts = detailMeta?.layouts ?? [];
    const q = detailLayoutQuery.trim().toLowerCase();
    return layouts
      .map((layout, index) => ({ layout, index }))
      .filter(({ layout, index }) => {
        if (!q) return true;
        const num = String(index + 1).padStart(2, '0');
        return `${num} ${layout.name} ${layout.id} ${layout.usage || ''} ${layout.capacity || ''}`
          .toLowerCase()
          .includes(q);
      });
  }, [detailMeta?.layouts, detailLayoutQuery]);

  const jumpDetailSlide = useCallback(
    (nextIndex: number) => {
      const maxIdx = Math.max(0, totalDetailSlides - 1);
      const clamped = Math.max(0, Math.min(nextIndex, maxIdx));
      setActiveSlideIdx(clamped);
      try {
        detailIframeRef.current?.contentWindow?.postMessage(
          { type: '__studio_go_slide', index: clamped },
          detailStageOrigin,
        );
      } catch {
        /* ignore cross-window post errors */
      }
    },
    [totalDetailSlides, detailStageOrigin],
  );

  // Listen to slide index updates posted from deck-stage.js inside the detail iframe
  useEffect(() => {
    if (!detailStyleId) return;
    const onMessage = (e: MessageEvent) => {
      if (!detailIframeRef.current || e.source !== detailIframeRef.current.contentWindow) return;
      if (e.origin !== detailStageOrigin) return;
      const d = e.data;
      if (d && d.__studio_deck_slide && typeof d.index === 'number') {
        setActiveSlideIdx(d.index);
        if (typeof d.total === 'number' && d.total > 0) {
          setIframeSlideTotal(d.total);
        }
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [detailStyleId, detailStageOrigin]);

  // Keyboard navigation + Focus Trap inside Template Detail modal (matching Settings modal):
  // `Tab`/`Shift+Tab` stay inside modal, `Escape` clears layout search then closes,
  // `/` focuses layout search, and Arrow keys step slides in `单页精览`.
  useEffect(() => {
    if (!detailStyleId) return;
    const onKeyDown = (e: KeyboardEvent) => {
      // Let Settings modal or Ant Design confirm modals / dropdowns on top handle their own keyboard events first.
      if (
        document.querySelector(
          '.settings-modal-backdrop, .ant-modal-root .ant-modal-wrap:not([style*="display: none"])',
        )
      ) {
        return;
      }

      if (e.key === 'Tab') {
        const dialog = detailDialogRef.current;
        if (!dialog) return;
        const focusables = getFocusableElements(dialog);
        if (focusables.length === 0) {
          e.preventDefault();
          dialog.focus();
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement as HTMLElement | null;
        if (!active || !dialog.contains(active)) {
          e.preventDefault();
          (e.shiftKey ? last : first).focus();
        } else if (e.shiftKey && (active === first || active === dialog)) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && active === last) {
          e.preventDefault();
          first.focus();
        }
        return;
      }

      if (e.key === 'Escape') {
        if (e.isComposing || e.keyCode === 229) return;
        e.preventDefault();
        if (detailLayoutQuery) {
          setDetailLayoutQuery('');
          detailSearchRef.current?.blur();
        } else {
          closeDetailModal();
        }
        return;
      }

      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      const inEditable = Boolean(
        target &&
          (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable),
      );
      if (inEditable) return;

      if (e.key === '/') {
        e.preventDefault();
        detailSearchRef.current?.focus();
        detailSearchRef.current?.select();
        return;
      }

      if (detailTab === 'stage') {
        if (e.key === 'ArrowRight' || e.key === 'ArrowDown' || e.key === 'PageDown') {
          e.preventDefault();
          jumpDetailSlide(activeSlideIdx + 1);
        } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp' || e.key === 'PageUp') {
          e.preventDefault();
          jumpDetailSlide(activeSlideIdx - 1);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [detailStyleId, detailTab, detailLayoutQuery, activeSlideIdx, jumpDetailSlide, closeDetailModal]);

  // Reset detail body scroll position on tab switch
  useEffect(() => {
    if (!detailStyleId) return;
    detailBodyRef.current?.scrollTo({ top: 0 });
  }, [detailStyleId, detailTab]);

  // Keep active layout rail item scrolled into view
  useEffect(() => {
    if (!detailStyleId || detailTab !== 'stage') return;
    const activeEl = railListRef.current?.querySelector<HTMLElement>('.tpl-layout-item.is-active');
    activeEl?.scrollIntoView({ block: 'nearest' });
  }, [detailStyleId, detailTab, activeSlideIdx]);

  const copyHexTimerRef = useRef<number | null>(null);
  useEffect(() => {
    return () => {
      if (copyHexTimerRef.current !== null) {
        window.clearTimeout(copyHexTimerRef.current);
        copyHexTimerRef.current = null;
      }
    };
  }, []);

  const handleCopyHex = useCallback(
    (hex: string) => {
      void copyTextToClipboard(hex)
        .then(() => {
          setCopiedHex(hex);
          message.success(tr('已复制色值 {0}', hex));
          if (copyHexTimerRef.current !== null) {
            window.clearTimeout(copyHexTimerRef.current);
          }
          copyHexTimerRef.current = window.setTimeout(() => {
            copyHexTimerRef.current = null;
            setCopiedHex((prev) => (prev === hex ? null : prev));
          }, 1400);
        })
        .catch(() => {
          message.error(tr('复制失败，请检查剪贴板权限'));
        });
    },
    [message],
  );

  const handleImportDesignDoc = useCallback(async () => {
    if (busy || running) return;
    if (!hasKey) {
      message.warning(describeMissingEngine(studioAgent).toastText);
      onOpenSettings();
      return;
    }
    setBusy(true);
    try {
      const res = await api.studioChooseTemplateSources({
        autoRunAgent: true,
        extractPlaybook: extractPlaybookWithTemplate,
      });
      if (res?.projectId) {
        onOpenTemplateWorkbench(res.projectId, true);
      }
    } catch (err) {
      message.error(cleanRpcError(err));
    } finally {
      setBusy(false);
    }
  }, [
    busy,
    running,
    hasKey,
    studioAgent,
    extractPlaybookWithTemplate,
    message,
    onOpenSettings,
    onOpenTemplateWorkbench,
  ]);

  const handlePlaybookImportResult = useCallback(
    (res: PlaybookImportResult | null) => {
      if (!res) return;
      if (res.status === 'conflict') {
        setPlaybookConflict(res);
        return;
      }
      setPlaybookConflict(null);
      onPlaybooksChanged?.();
    },
    [onPlaybooksChanged],
  );

  const handleImportPlaybookZipPath = useCallback(
    async (filePath: string, strategy: StyleImportConflictStrategy = 'ask') => {
      if (busy || running) return;
      setBusy(true);
      try {
        const res = await api.studioImportCustomPlaybook(filePath, strategy);
        handlePlaybookImportResult(res);
      } catch (err) {
        message.error(cleanRpcError(err));
      } finally {
        setBusy(false);
      }
    },
    [busy, running, handlePlaybookImportResult, message],
  );

  const handleImportArchiveResult = useCallback(
    (res: StyleImportResult | null) => {
      if (!res) return;
      if (res.status === 'conflict') {
        setImportConflict(res);
        return;
      }
      setImportConflict(null);
      if (filterTab === 'builtin' || filterTab === 'draft') {
        setFilterTab('custom');
      }
      if (detailStyleId === res.catalog.id) {
        setDetailReloadTick((n) => n + 1);
      }
    },
    [filterTab, detailStyleId],
  );

  const handleChooseImportStyleZip = useCallback(async () => {
    if (busy || running) return;
    setBusy(true);
    try {
      const res = await api.studioChooseImportCustomStyle();
      handleImportArchiveResult(res);
    } catch (err) {
      message.error(cleanRpcError(err));
    } finally {
      setBusy(false);
    }
  }, [busy, running, handleImportArchiveResult, message]);

  const handleImportStyleZipPath = useCallback(
    async (filePath: string, strategy: StyleImportConflictStrategy = 'ask') => {
      if (busy || running) return;
      setBusy(true);
      try {
        const res = await api.studioImportCustomStyle(filePath, strategy);
        handleImportArchiveResult(res);
      } catch (err) {
        message.error(cleanRpcError(err));
      } finally {
        setBusy(false);
      }
    },
    [busy, running, handleImportArchiveResult, message],
  );

  const handleExportCustomStyle = useCallback(
    async (styleId: PptStyleId) => {
      if (busy) return;
      setBusy(true);
      try {
        await api.studioExportCustomStyle(styleId);
      } catch (err) {
        message.error(cleanRpcError(err));
      } finally {
        setBusy(false);
      }
    },
    [busy, message],
  );

  const startTemplateExtractionFromPaths = useCallback(
    async (supportedPaths: string[]) => {
      if (supportedPaths.length === 0) return;
      if (!hasKey) {
        message.warning(describeMissingEngine(studioAgent).toastText);
        onOpenSettings();
        return;
      }

      setBusy(true);
      try {
        const res = await api.studioStartTemplateProject({
          filePaths: supportedPaths,
          autoRunAgent: true,
          extractPlaybook: extractPlaybookWithTemplate,
        });
        if (res?.projectId) {
          onOpenTemplateWorkbench(res.projectId, true);
        }
      } catch (err) {
        message.error(cleanRpcError(err));
      } finally {
        setBusy(false);
      }
    },
    [extractPlaybookWithTemplate, hasKey, message, onOpenSettings, onOpenTemplateWorkbench, studioAgent],
  );

  // Consume cross-tab template drops handed off from DesignLibraryPage
  useEffect(() => {
    if (!incomingDrop || incomingDrop.paths.length === 0) return;
    const { paths, seq } = incomingDrop;
    onConsumeIncomingDrop?.(seq);
    void startTemplateExtractionFromPaths(paths);
  }, [incomingDrop, onConsumeIncomingDrop, startTemplateExtractionFromPaths]);

  const { dragCount, dropProps } = useFileDrop({
    target: onCrossTabDropAssets ? 'library' : 'template',
    disabled: busy || running,
    rootRef: pageRef,
    async onFiles({ paths, images }) {
      const zipPaths = paths.filter((path) => SUPPORTED_ARCHIVE_RE.test(path));
      const supportedPaths = paths.filter((path) => SUPPORTED_SOURCE_RE.test(path));
      const assetMediaPaths = paths.filter((path) => SUPPORTED_ASSET_MEDIA_RE.test(path));

      if (
        onCrossTabDropAssets &&
        zipPaths.length === 0 &&
        supportedPaths.length === 0 &&
        (assetMediaPaths.length > 0 || images.length > 0)
      ) {
        onCrossTabDropAssets({ paths: assetMediaPaths, images });
        return;
      }

      if (zipPaths.length > 0 && supportedPaths.length > 0) {
        message.warning(tr('请分开拖入 .zip 模板包或 PDF / HTML 设计文档'));
        return;
      }

      if (zipPaths.length > 0) {
        if (zipPaths.length > 1) {
          message.info(tr('当前每次支持导入 1 个压缩包，将导入第一个 .zip 文件'));
        }
        const kind = await api.studioDetectZipArchiveKind(zipPaths[0]).catch(() => 'style' as const);
        if (kind === 'playbook') {
          await handleImportPlaybookZipPath(zipPaths[0], 'ask');
        } else {
          await handleImportStyleZipPath(zipPaths[0], 'ask');
        }
        return;
      }

      if (supportedPaths.length === 0) {
        message.warning(tr('请拖入 .zip 模板/体裁包，或 PDF / HTML / PPTX 设计样稿'));
        return;
      }

      await startTemplateExtractionFromPaths(supportedPaths);
    },
  });

  const handleEditCustomStyle = useCallback(
    async (styleId: PptStyleId) => {
      if (busy || running) return;
      setBusy(true);
      try {
        const res = await api.studioOpenTemplateWorkspace(styleId);
        if (res?.projectId) {
          setDetailStyleId(null);
          onOpenTemplateWorkbench(res.projectId, false);
        }
      } catch (err) {
        message.error(cleanRpcError(err));
      } finally {
        setBusy(false);
      }
    },
    [busy, running, message, onOpenTemplateWorkbench],
  );

  const handleForkStyle = useCallback(
    async (style: StyleCatalog) => {
      if (busy || running) return;
      setBusy(true);
      try {
        const res = await api.studioForkStyleToTemplate(style.id, tr('{0} · 定制版', style.name));
        if (res?.projectId) {
          setDetailStyleId(null);
          onOpenTemplateWorkbench(res.projectId, false);
        }
      } catch (err) {
        message.error(cleanRpcError(err));
      } finally {
        setBusy(false);
      }
    },
    [busy, running, message, onOpenTemplateWorkbench],
  );

  const handleDeleteCustomStyle = useCallback(
    (style: StyleCatalog) => {
      modal.confirm({
        title: tr('删除自定义模板「{0}」？', style.name),
        content:
          tr('删除后该模板将从模板库移除，下次新建 PPT 时不再可选；此前已用它生成的 PPT 方案不受影响。'),
        okText: tr('确认删除'),
        okButtonProps: { danger: true },
        cancelText: tr('取消'),
        onOk: async () => {
          try {
            await api.studioDeleteCustomStyle(style.id);
            clearCustomStylePersistence(style.id);
            if (detailStyleId === style.id) setDetailStyleId(null);
          } catch (err) {
            message.error(cleanRpcError(err));
          }
        },
      });
    },
    [modal, detailStyleId, message],
  );

  const handleConfirmRename = async () => {
    if (!renameTarget || renaming) return;
    const trimmed = renameValue.trim();
    if (!trimmed) {
      message.warning(tr('请输入模板名称'));
      return;
    }
    setRenaming(true);
    try {
      await api.studioRenameCustomStyle(renameTarget.id, trimmed);
      setRenameTarget(null);
    } catch (err) {
      message.error(cleanRpcError(err));
    } finally {
      setRenaming(false);
    }
  };

  const handleOpenDraft = async (projectId: string) => {
    if (busy || running) return;
    setBusy(true);
    try {
      await api.studioOpenProject(projectId);
      onOpenTemplateWorkbench(projectId, false);
    } catch (err) {
      message.error(cleanRpcError(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteDraft = (draft: StudioProjectSummary) => {
    modal.confirm({
      title: tr('删除未发布模板草稿「{0}」？', draft.title),
      content: tr('该模板草稿的对话记录与版式预览文件将移入废纸篓。'),
      okText: tr('删除草稿'),
      okButtonProps: { danger: true },
      cancelText: tr('取消'),
      onOk: async () => {
        try {
          await api.studioDeleteProject(draft.id);
          clearStudioProjectPersistence(draft.id);
        } catch (err) {
          message.error(cleanRpcError(err));
        }
      },
    });
  };

  const renderStyleCard = (style: StyleCatalog) => {
    const isCustom = style.source === 'custom';
    const showSheet = Boolean(sheetPreviewIds[style.id] && style.previewUrl);
    const swatches = (
      style.palette && style.palette.length > 0 ? style.palette : [style.accentColor, style.pageBg]
    ).slice(0, 5);

    const menuItems: MenuProps['items'] = [
      {
        key: 'use',
        icon: <RiSparkling2Line size={14} />,
        label: tr('用此模板新建 PPT'),
        disabled: running,
        onClick: () => onUseStyleForNewPpt(style.id),
      },
      {
        key: 'preview',
        icon: <RiEyeLine size={14} />,
        label: tr('浏览全部版式与规范'),
        onClick: () => setDetailStyleId(style.id),
      },
      ...(isCustom
        ? [
            {
              key: 'edit',
              icon: <RiChat3Line size={14} />,
              label: tr('进入对话继续调整'),
              onClick: () => void handleEditCustomStyle(style.id),
            },
            {
              key: 'rename',
              icon: <RiEditLine size={14} />,
              label: tr('重命名模板…'),
              onClick: () => {
                setRenameTarget({ id: style.id, name: style.name });
                setRenameValue(style.name);
              },
            },
            {
              key: 'export',
              icon: <RiDownload2Line size={14} />,
              label: tr('导出模板包 (.zip)…'),
              onClick: () => void handleExportCustomStyle(style.id),
            },
          ]
        : []),
      {
        key: 'fork',
        icon: <RiFileCopyLine size={14} />,
        label: tr('基于此模板复制定制'),
        onClick: () => void handleForkStyle(style),
      },
      ...(isCustom
        ? [
            { type: 'divider' as const },
            {
              key: 'delete',
              danger: true,
              icon: <RiDeleteBinLine size={14} />,
              label: tr('删除模板'),
              onClick: () => handleDeleteCustomStyle(style),
            },
          ]
        : []),
    ];

    const isMenuOpen = openMenuId === style.id;
    const isList = viewMode === 'list';
    const stackDepth = !isList && !showSheet ? (style.layouts.length >= 3 ? 3 : style.layouts.length === 2 ? 2 : 1) : 1;

    const moreDropdown = (
      <Dropdown
        trigger={['click']}
        placement="bottomRight"
        open={isMenuOpen}
        onOpenChange={(open) => setOpenMenuId(open ? style.id : null)}
        menu={{ items: menuItems }}
      >
        <button
          type="button"
          className="overview-more"
          aria-label={tr('「{0}」更多操作', style.name)}
          onClick={(e) => e.stopPropagation()}
        >
          <RiMoreFill size={15} />
        </button>
      </Dropdown>
    );

    return (
      <Dropdown
        key={style.id}
        trigger={['contextMenu']}
        menu={{ items: menuItems }}
      >
        <article className={`tpl-card ${isList ? 'is-list' : ''} ${isMenuOpen ? 'is-menu-open' : ''}`}>
          <div
            className={`tpl-card__thumb ${showSheet ? 'tpl-card__thumb--sheet' : ''}`}
            role="button"
            tabIndex={0}
            aria-label={tr('预览模板「{0}」', style.name)}
            onClick={() => setDetailStyleId(style.id)}
            onKeyDown={(e) => {
              if (e.target !== e.currentTarget || e.nativeEvent.isComposing) return;
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                setDetailStyleId(style.id);
              }
            }}
            title={tr('点击浏览全部版式与设计规范')}
          >
            <div
              className={`tpl-card__deck ${
                stackDepth === 3 ? 'is-stack-3' : stackDepth === 2 ? 'is-stack-2' : ''
              }`}
            >
              {stackDepth >= 3 && (
                <span className="tpl-card__layer tpl-card__layer--back" aria-hidden="true" />
              )}
              {stackDepth >= 2 && (
                <span className="tpl-card__layer tpl-card__layer--mid" aria-hidden="true" />
              )}
              <div className="tpl-card__sheet">
                <TemplateCardThumb style={style} showSheet={isList ? false : showSheet} paused={detailModalOpen} />
              </div>
            </div>

            {!isList && style.previewUrl && (
              <Tooltip title={showSheet ? tr('切回封面单页') : tr('查看多页全景图')}>
                <button
                  type="button"
                  className={`tpl-card__sheet-toggle ${showSheet ? 'is-on' : ''}`}
                  aria-label={showSheet ? tr('切回封面单页') : tr('查看多页全景图')}
                  onClick={(e) => {
                    e.stopPropagation();
                    setSheetPreviewIds((prev) => ({ ...prev, [style.id]: !prev[style.id] }));
                  }}
                >
                  {showSheet ? <RiImageLine size={11} /> : <RiGridLine size={11} />}
                  <span>{showSheet ? tr('封面') : tr('全景')}</span>
                </button>
              </Tooltip>
            )}

            {!isList && (
              <div className="tpl-card__hoverbar" onClick={(e) => e.stopPropagation()}>
                <button
                  type="button"
                  className="tpl-card__qbtn"
                  onClick={() => setDetailStyleId(style.id)}
                >
                  <RiEyeLine size={12.5} />
                  <span>{tr('预览')}</span>
                </button>
                {isCustom && (
                  <button
                    type="button"
                    className="tpl-card__qbtn"
                    disabled={busy || running}
                    onClick={() => void handleEditCustomStyle(style.id)}
                  >
                    <RiChat3Line size={12.5} />
                    <span>{tr('调整')}</span>
                  </button>
                )}
                <button
                  type="button"
                  className="tpl-card__qbtn tpl-card__qbtn--primary"
                  disabled={running}
                  onClick={() => onUseStyleForNewPpt(style.id)}
                >
                  <RiSparkling2Line size={12.5} />
                  <span>{tr('做 PPT')}</span>
                </button>
              </div>
            )}
          </div>

          <div className="tpl-card__body">
            <div className="tpl-card__row">
              <div
                className="tpl-card__title-wrap"
                role="button"
                tabIndex={0}
                aria-label={tr('查看模板「{0}」详情', style.name)}
                onClick={() => setDetailStyleId(style.id)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing) return;
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    setDetailStyleId(style.id);
                  }
                }}
                title={style.name}
              >
                <span className="tpl-card__dot" style={{ background: style.accentColor }} />
                <h3 className="tpl-card__title">{style.name}</h3>
                {isCustom && <span className="tpl-card__tag">{tr('自定义')}</span>}
              </div>
              {!isList && moreDropdown}
            </div>

            <p className="tpl-card__vibe" title={style.vibe || style.suitableFor}>
              {style.vibe || style.suitableFor}
            </p>

            <div className="tpl-card__meta">
              <div className="tpl-palette-strip" aria-label={tr('主色板')}>
                {swatches.map((hex, i) => (
                  <Tooltip key={`${hex}-${i}`} title={hex}>
                    <span className="tpl-palette-strip__chip" style={{ background: hex }} />
                  </Tooltip>
                ))}
              </div>
              <span className="tpl-card__stat">
                {tr('{0} 版式', style.layouts.length)}
                {style.updatedAt ? ` · ${formatRelativeTime(style.updatedAt)}` : ''}
              </span>
            </div>
          </div>

          {isList && (
            <div className="tpl-card__list-end" onClick={(e) => e.stopPropagation()}>
              <button
                type="button"
                className="tpl-list-act-btn"
                disabled={running}
                onClick={() => onUseStyleForNewPpt(style.id)}
              >
                <RiSparkling2Line size={12.5} className="tpl-list-act-btn__ico" />
                <span>{tr('做 PPT')}</span>
              </button>
              {moreDropdown}
            </div>
          )}
        </article>
      </Dropdown>
    );
  };

  const renderDraftCard = (d: StudioProjectSummary) => {
    const swatches = (d.templatePalette ?? [d.templateAccentColor || '#1A56C2']).slice(0, 5);
    const isList = viewMode === 'list';
    const deleteDraftBtn = (
      <Tooltip title={tr('删除草稿')}>
        <button
          type="button"
          className="overview-more"
          aria-label={tr('删除草稿「{0}」', d.title)}
          onClick={(e) => {
            e.stopPropagation();
            handleDeleteDraft(d);
          }}
        >
          <RiDeleteBinLine size={14} />
        </button>
      </Tooltip>
    );
    return (
      <article key={d.id} className={`tpl-card tpl-card--draft ${isList ? 'is-list' : ''}`}>
        <div
          className="tpl-card__thumb"
          role="button"
          tabIndex={0}
          aria-label={tr('继续制作草稿「{0}」', d.title)}
          onClick={() => void handleOpenDraft(d.id)}
          onKeyDown={(e) => {
            if (e.target !== e.currentTarget || e.nativeEvent.isComposing) return;
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              void handleOpenDraft(d.id);
            }
          }}
          title={tr('点击继续对话制作')}
        >
          <div className="tpl-card__deck">
            <div className="tpl-card__sheet">
              <LazyDraftCover project={d} paused={detailModalOpen} />
            </div>
          </div>
          {!isList && (
            <div className="tpl-card__hoverbar" onClick={(e) => e.stopPropagation()}>
              <button
                type="button"
                className="tpl-card__qbtn tpl-card__qbtn--primary"
                disabled={busy || running}
                onClick={() => void handleOpenDraft(d.id)}
              >
                <RiChat3Line size={12.5} />
                <span>{tr('继续制作')}</span>
              </button>
            </div>
          )}
        </div>
        <div className="tpl-card__body">
          <div className="tpl-card__row">
            <div
              className="tpl-card__title-wrap"
              role="button"
              tabIndex={0}
              aria-label={tr('继续制作草稿「{0}」', d.title)}
              onClick={() => void handleOpenDraft(d.id)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  void handleOpenDraft(d.id);
                }
              }}
              title={d.title}
            >
              <span
                className="tpl-card__dot"
                style={{ background: d.templateAccentColor || 'var(--primary)' }}
              />
              <h3 className="tpl-card__title">{d.title}</h3>
              <span className="tpl-card__tag tpl-card__tag--draft">{tr('草稿')}</span>
            </div>
            {!isList && deleteDraftBtn}
          </div>
          <p className="tpl-card__vibe">{d.templateVibe || tr('继续和 Agent 对话完善版式并发布')}</p>
          <div className="tpl-card__meta">
            <div className="tpl-palette-strip">
              {swatches.map((hex, idx) => (
                <span key={`${hex}-${idx}`} className="tpl-palette-strip__chip" style={{ background: hex }} />
              ))}
            </div>
            <span className="tpl-card__stat">
              {tr('{0} 版式 · {1}', d.slideCount, formatRelativeTime(d.updatedAt))}
            </span>
          </div>
        </div>
        {isList && (
          <div className="tpl-card__list-end" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              className="tpl-list-act-btn"
              disabled={busy || running}
              onClick={() => void handleOpenDraft(d.id)}
            >
              <RiChat3Line size={12.5} />
              <span>{tr('继续制作')}</span>
            </button>
            {deleteDraftBtn}
          </div>
        )}
      </article>
    );
  };

  const renderCustomEmptyState = () => (
    <button
      type="button"
      className="tpl-import-card tpl-import-card--wide"
      disabled={busy || running}
      onClick={() => void handleImportDesignDoc()}
    >
      <span className="tpl-import-card__icon" aria-hidden="true">
        <RiAddLine size={20} />
      </span>
      <h3>{tr('还没有自定义模板')}</h3>
      <p>
        {tr('点击导入或直接将 PDF / HTML（含 Claude Design）拖到此页面，也可在首页输入')} <code>/template</code> {tr('提取专属版式库')}
      </p>
    </button>
  );

  const showDraftSection = (filterTab === 'all' || filterTab === 'draft') && filteredDrafts.length > 0;
  const showCustomSection =
    (filterTab === 'all' && filteredCustom.length > 0) ||
    (filterTab === 'custom' && (filteredCustom.length > 0 || !normalizedQuery));
  const showBuiltinSection =
    (filterTab === 'all' || filterTab === 'builtin') && filteredBuiltin.length > 0;
  const hasAnyVisible = showDraftSection || showCustomSection || showBuiltinSection;
  const multipleSectionsVisible =
    [showDraftSection, showCustomSection, showBuiltinSection].filter(Boolean).length > 1;

  const activeDetailLayout = detailMeta?.layouts[activeSlideIdx] ?? null;
  const detailPalette = useMemo(() => {
    if (!detailMeta) return [];
    return detailMeta.palette && detailMeta.palette.length > 0
      ? detailMeta.palette
      : [detailMeta.accentColor, detailMeta.pageBg];
  }, [detailMeta]);

  const detailTabLabel =
    detailTab === 'stage' ? tr('单页精览') : detailTab === 'sheet' ? tr('全景总览') : tr('设计规范');

  return (
    <div
      className="tpl-page"
      data-appearance={studioTheme.appearance}
      data-theme-id={studioTheme.themeId}
      style={studioTheme.contrastStyle}
      {...dropProps}
    >
      {/* Borderless 56px Topbar — 1:1 parity with StudioHub & Project Space */}
      <header className="topbar tpl-topbar drag">
        <div className="tpl-topbar__crumb">
          {headerLeft ?? (
            <>
              <span className="tpl-topbar__badge" aria-hidden="true">
                <TopbarPageIcon kind="templates" />
              </span>
              <h1 className="tpl-topbar__title">{tr('模板库')}</h1>
            </>
          )}
        </div>
        <span className="topbar__spacer" />
        <div className="tpl-topbar__actions no-drag">
          {!hasKey && <ApiKeyChip onClick={onOpenSettings} />}
          <Tooltip title={tr('直接导入本应用导出的 .zip 模板包（离线秒装，若含配套体裁包将自动同步载入）')}>
            <button
              type="button"
              className="tpl-topbar-btn tpl-topbar-btn--ghost"
              aria-label={tr('导入模板包')}
              disabled={busy || running}
              onClick={() => void handleChooseImportStyleZip()}
            >
              {busy ? (
                <RiLoader4Line size={15} className="spin" aria-hidden="true" />
              ) : (
                <RiFolderZipLine size={15} aria-hidden="true" />
              )}
              <span className="tpl-topbar__btn-label">{tr('导入模板包')}</span>
            </button>
          </Tooltip>
          <Tooltip
            title={
              extractPlaybookWithTemplate
                ? tr('双提模式已开启：导入 PDF / HTML / PPTX 样稿时将同步提取「视觉模板 + 配套叙事体裁」（可在「设置 → 叙事体裁」调整）')
                : tr('上传 PDF / HTML / PPTX 由 AI 提取为模板（可在「设置 → 叙事体裁」开启视觉+体裁双提）')
            }
          >
            <button
              type="button"
              className="tpl-topbar-btn tpl-topbar-btn--create"
              disabled={busy || running}
              onClick={() => void handleImportDesignDoc()}
            >
              {busy ? (
                <RiLoader4Line size={15} className="spin" aria-hidden="true" />
              ) : (
                <RiFileUploadLine size={15} className="tpl-topbar-btn__ico" aria-hidden="true" />
              )}
              <span>{extractPlaybookWithTemplate ? tr('AI 双提模板+体裁') : tr('AI 提取模板')}</span>
            </button>
          </Tooltip>
          <TopbarMiniButton
            sidebarCollapsed={sidebarCollapsed}
            inShow={inShow}
            onCollapseMini={onCollapseMini}
          />
        </div>
      </header>

      <div
        ref={scrollRef}
        className="tpl-scroll"
        onScroll={(e) => {
          scrollTopRef.current = e.currentTarget.scrollTop;
        }}
      >
        <div className="tpl-inner">
          {/* Unified Filter, Search & View-Mode Toolbar */}
          <div className="overview-toolbar tpl-toolbar">
            <div className="overview-toolbar__group">
              <SegmentedTabs<FilterTab>
                label={tr('模板分类筛选')}
                value={filterTab}
                onChange={setFilterTab}
                items={[
                  { value: 'all', label: tr('全部'), count: catalogs.length + draftProjects.length },
                  { value: 'custom', label: tr('自定义'), count: customCatalogs.length },
                  { value: 'builtin', label: tr('内置精选'), count: builtinCatalogs.length },
                  ...(draftProjects.length
                    ? [{ value: 'draft' as const, label: tr('制作中草稿'), count: draftProjects.length }]
                    : []),
                ]}
              />
            </div>
            <div className="overview-toolbar__group overview-toolbar__group--end">
              <OverviewSearch
                label={tr('搜索模板')}
                placeholder={tr('搜索模板名、风格或版式…')}
                value={searchQuery}
                onChange={setSearchQuery}
                shortcut={!detailStyleId && !renameTarget && !importConflict && !playbookConflict}
              />
            </div>
            <div className="overview-toolbar__view">
              <ViewToggle value={viewMode} onChange={setViewMode} />
            </div>
          </div>

          {!hasAnyVisible ? (
            <div className="tpl-empty-state">
              <RiSearchLine size={20} />
              <h3>{tr('没有找到匹配的模板')}</h3>
              <p>{tr('试试更换关键词，或清空筛选查看全部模板。')}</p>
              <button
                type="button"
                className="tpl-empty-reset-btn"
                onClick={() => {
                  setSearchQuery('');
                  setFilterTab('all');
                }}
              >
                {tr('重置筛选')}
              </button>
            </div>
          ) : (
            <>
              {/* Unpublished Drafts */}
              {showDraftSection && (
                <section className="tpl-section" aria-label={tr('制作中的草稿')}>
                  {multipleSectionsVisible && (
                    <div className="tpl-section__head">
                      <div className="tpl-section__title-wrap">
                        <h2>{tr('制作中的草稿')}</h2>
                        <span className="tpl-section__count">{filteredDrafts.length}</span>
                      </div>
                    </div>
                  )}
                  <div className={`tpl-grid ${viewMode === 'list' ? 'is-list' : ''}`}>
                    {filteredDrafts.map(renderDraftCard)}
                  </div>
                </section>
              )}

              {/* My Custom Templates */}
              {showCustomSection && (
                <section className="tpl-section" aria-label={tr('我的自定义模板')}>
                  {multipleSectionsVisible && (
                    <div className="tpl-section__head">
                      <div className="tpl-section__title-wrap">
                        <h2>{tr('我的自定义模板')}</h2>
                        <span className="tpl-section__count">{filteredCustom.length}</span>
                      </div>
                    </div>
                  )}
                  {filteredCustom.length === 0 && !normalizedQuery ? (
                    renderCustomEmptyState()
                  ) : (
                    <div className={`tpl-grid ${viewMode === 'list' ? 'is-list' : ''}`}>
                      {filteredCustom.map(renderStyleCard)}
                    </div>
                  )}
                </section>
              )}

              {/* Built-in Templates */}
              {showBuiltinSection && (
                <section className="tpl-section" aria-label={tr('内置精选模板')}>
                  {multipleSectionsVisible && (
                    <div className="tpl-section__head">
                      <div className="tpl-section__title-wrap">
                        <h2>{tr('内置精选模板')}</h2>
                        <span className="tpl-section__count">{filteredBuiltin.length}</span>
                      </div>
                    </div>
                  )}
                  <div className={`tpl-grid ${viewMode === 'list' ? 'is-list' : ''}`}>
                    {filteredBuiltin.map(renderStyleCard)}
                  </div>
                </section>
              )}
            </>
          )}
        </div>
      </div>

      {/* Full-page Drag & Drop Overlay */}
      {dragCount > 0 && (
        <div className="tpl-drop-veil" aria-hidden="true">
          <div className="tpl-drop-veil__box">
            <span className="tpl-drop-veil__ico">
              <RiFileUploadLine size={24} />
            </span>
            <strong>
              {onCrossTabDropAssets
                ? tr('松开导入模板或素材')
                : tr('松开导入模板或体裁包')}
              {dragCount > 1 ? (' ' + tr('· {0} 个文件', dragCount)) : ''}
            </strong>
            <span>
              {onCrossTabDropAssets
                ? tr('.zip / PDF / HTML / PPTX 走模板提取 · PNG / SVG 自动切至「素材」导入')
                : tr('.zip 模板包 / 体裁包将直接安装到本地库 · PDF / HTML / PPTX 将由 AI 提取')}
            </span>
          </div>
        </div>
      )}

      {/* Template Detail Browser Modal — Aligned with Settings Modal Design Spec */}
      {detailStyleId &&
        detailMeta &&
        createPortal(
          <div
            className="tpl-modal-backdrop"
            data-appearance={studioTheme.appearance}
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) closeDetailModal();
            }}
          >
            <div
              ref={detailDialogRef}
              tabIndex={-1}
              className="tpl-modal studio-theme-scope"
              role="dialog"
              aria-modal="true"
              aria-label={tr('{0} 模板详情', detailMeta.name)}
              data-appearance={studioTheme.appearance}
              data-theme-id={studioTheme.themeId}
              style={studioTheme.contrastStyle}
            >
              {/* Left Navigation & Layout Rail */}
              <aside className="tpl-rail" aria-label={tr('模板导航与版式目录')}>
                <div className="tpl-rail-search">
                  <RiSearchLine size={15} className="tpl-rail-search__icon" aria-hidden="true" />
                  <input
                    ref={detailSearchRef}
                    type="text"
                    className="tpl-rail-search__input"
                    placeholder={tr('筛选版式')}
                    aria-label={tr('筛选模板版式')}
                    value={detailLayoutQuery}
                    onChange={(e) => setDetailLayoutQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if (e.key === 'Enter' && filteredDetailLayouts.length > 0) {
                        e.preventDefault();
                        const first = filteredDetailLayouts[0];
                        setDetailTab('stage');
                        jumpDetailSlide(first.index);
                      }
                    }}
                  />
                  {detailLayoutQuery ? (
                    <button
                      type="button"
                      className="tpl-rail-search__clear"
                      aria-label={tr('清除筛选')}
                      onClick={() => {
                        setDetailLayoutQuery('');
                        detailSearchRef.current?.focus();
                      }}
                    >
                      <RiCloseLine size={13} />
                    </button>
                  ) : (
                    <kbd className="tpl-rail-search__kbd" aria-hidden="true">/</kbd>
                  )}
                </div>

                <nav className="tpl-rail__nav" ref={railListRef}>
                  <div className="tpl-rail__group">
                    <div className="tpl-rail__heading">{tr('视图')}</div>
                    <ul className="tpl-rail__list" role="tablist" aria-label={tr('模板详情视图')}>
                      <li>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={detailTab === 'stage'}
                          className={`tpl-rail-nav__item ${detailTab === 'stage' ? 'is-active' : ''}`}
                          onClick={() => setDetailTab('stage')}
                        >
                          <RiLayoutGridLine size={15} />
                          <span className="tpl-rail-nav__label">{tr('单页精览')}</span>
                        </button>
                      </li>
                      {(detail?.previewUrl || detailMeta.previewUrl) && (
                        <li>
                          <button
                            type="button"
                            role="tab"
                            aria-selected={detailTab === 'sheet'}
                            className={`tpl-rail-nav__item ${detailTab === 'sheet' ? 'is-active' : ''}`}
                            onClick={() => setDetailTab('sheet')}
                          >
                            <RiGridLine size={15} />
                            <span className="tpl-rail-nav__label">{tr('全景总览')}</span>
                          </button>
                        </li>
                      )}
                      <li>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={detailTab === 'spec'}
                          className={`tpl-rail-nav__item ${detailTab === 'spec' ? 'is-active' : ''}`}
                          onClick={() => setDetailTab('spec')}
                        >
                          <RiPaletteLine size={15} />
                          <span className="tpl-rail-nav__label">{tr('设计规范')}</span>
                        </button>
                      </li>
                    </ul>
                  </div>

                  <div className="tpl-rail__group tpl-rail__group--layouts">
                    <div className="tpl-rail__heading tpl-rail__heading--row">
                      <span>{tr('全部版式')}</span>
                      <span className="tpl-rail__count">
                        {detailLayoutQuery.trim()
                          ? `${filteredDetailLayouts.length} / ${detailMeta.layouts.length}`
                          : tr('{0} 页', detailMeta.layouts.length)}
                      </span>
                    </div>
                    {filteredDetailLayouts.length > 0 ? (
                      <ul className="tpl-rail__list" aria-label={tr('版式目录')}>
                        {filteredDetailLayouts.map(({ layout, index }) => {
                          const isActive = detailTab === 'stage' && index === activeSlideIdx;
                          return (
                            <li key={`${layout.id}-${index}`}>
                              <button
                                type="button"
                                className={`tpl-layout-item ${isActive ? 'is-active' : ''}`}
                                aria-current={isActive ? 'true' : undefined}
                                onClick={() => {
                                  setDetailTab('stage');
                                  jumpDetailSlide(index);
                                }}
                              >
                                <span className="tpl-layout-item__num">
                                  {String(index + 1).padStart(2, '0')}
                                </span>
                                <span className="tpl-layout-item__body">
                                  <span className="tpl-layout-item__name">{layout.name}</span>
                                  <span className="tpl-layout-item__sub">
                                    {layout.usage || layout.id}
                                  </span>
                                </span>
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                    ) : (
                      <div className="tpl-rail__empty">{tr('未找到匹配的版式')}</div>
                    )}
                  </div>
                </nav>

                <div className="tpl-rail__foot">
                  <div className="tpl-rail__swatches" aria-label={tr('主色板')}>
                    {detailPalette.slice(0, 5).map((hex, i) => (
                      <span
                        key={`${hex}-${i}`}
                        className="tpl-rail__swatch"
                        style={{ background: hex }}
                        title={hex}
                      />
                    ))}
                  </div>
                  <span className="tpl-rail__source">
                    {detailMeta.source === 'custom' ? tr('自定义模板') : tr('内置模板')}
                  </span>
                </div>
              </aside>

              {/* Right Content Pane */}
              <section className="tpl-pane">
                <header className="tpl-pane__head">
                  <div className="tpl-breadcrumb">
                    <span className="tpl-breadcrumb__root">{tr('模板库')}</span>
                    <span className="tpl-breadcrumb__sep" aria-hidden="true">/</span>
                    <span
                      className="tpl-breadcrumb__dot"
                      style={{ background: detailMeta.accentColor }}
                      aria-hidden="true"
                    />
                    <span className="tpl-breadcrumb__current" title={detailMeta.name}>
                      {detailMeta.name}
                    </span>
                    <span className="tpl-breadcrumb__sep" aria-hidden="true">/</span>
                    <span className="tpl-breadcrumb__sub">{detailTabLabel}</span>
                    <span className="tpl-breadcrumb__count">{tr('{0} 版式', detailMeta.layouts.length)}</span>
                  </div>

                  <div className="tpl-pane__actions">
                    <button
                      type="button"
                      className="tpl-close-btn"
                      aria-label={tr('关闭模板详情')}
                      onClick={closeDetailModal}
                    >
                      <RiCloseLine size={17} />
                    </button>
                  </div>
                </header>

                <div ref={detailBodyRef} className={`tpl-pane__body ${detailTab === 'stage' ? 'is-stage' : ''}`}>
                  {detailStageMounted && (
                    <div
                      className="tpl-stage-view"
                      style={detailTab === 'stage' ? undefined : { display: 'none' }}
                      aria-hidden={detailTab !== 'stage' || undefined}
                    >
                      <div
                        className="tpl-stage-frame"
                        onClick={() => {
                          if (!detailDialogRef.current?.contains(document.activeElement)) {
                            detailDialogRef.current?.focus();
                          }
                        }}
                      >
                        <iframe
                          ref={detailIframeRef}
                          src={detailStageSrc}
                          title={tr('{0} 版式预览', detailMeta.name)}
                          sandbox="allow-scripts allow-same-origin"
                          tabIndex={-1}
                          onLoad={() => {
                            syncDeckLocale();
                            if (activeSlideIdx > 0) {
                              try {
                                detailIframeRef.current?.contentWindow?.postMessage(
                                  { type: '__studio_go_slide', index: activeSlideIdx },
                                  detailStageOrigin,
                                );
                              } catch {
                                /* ignore */
                              }
                            }
                          }}
                        />
                        <button
                          type="button"
                          className="tpl-stage-nav tpl-stage-nav--prev"
                          aria-label={tr('上一版式')}
                          disabled={activeSlideIdx <= 0}
                          onClick={() => jumpDetailSlide(activeSlideIdx - 1)}
                        >
                          <RiArrowLeftSLine size={20} />
                        </button>
                        <button
                          type="button"
                          className="tpl-stage-nav tpl-stage-nav--next"
                          aria-label={tr('下一版式')}
                          disabled={activeSlideIdx >= totalDetailSlides - 1}
                          onClick={() => jumpDetailSlide(activeSlideIdx + 1)}
                        >
                          <RiArrowRightSLine size={20} />
                        </button>
                      </div>

                      <div className="tpl-stage-meta">
                        <div className="tpl-stage-meta__info">
                          <div className="tpl-stage-meta__title">
                            <span>{activeDetailLayout?.name || tr('版式 {0}', activeSlideIdx + 1)}</span>
                            {activeDetailLayout?.id && <code>@{activeDetailLayout.id}</code>}
                          </div>
                          <div className="tpl-stage-meta__desc" title={activeDetailLayout?.usage}>
                            {activeDetailLayout?.usage || detailMeta.vibe}
                            {activeDetailLayout?.capacity ? (' ' + tr('· 容量：{0}', activeDetailLayout.capacity)) : ''}
                          </div>
                        </div>

                        <div className="tpl-stage-pager">
                          <button
                            type="button"
                            className="tpl-stage-pager__btn"
                            aria-label={tr('上一页')}
                            disabled={activeSlideIdx <= 0}
                            onClick={() => jumpDetailSlide(activeSlideIdx - 1)}
                          >
                            <RiArrowLeftSLine size={15} />
                          </button>
                          <span className="tpl-stage-pager__num">
                            {String(activeSlideIdx + 1).padStart(2, '0')} /{' '}
                            {String(Math.max(1, totalDetailSlides)).padStart(2, '0')}
                          </span>
                          <button
                            type="button"
                            className="tpl-stage-pager__btn"
                            aria-label={tr('下一页')}
                            disabled={activeSlideIdx >= totalDetailSlides - 1}
                            onClick={() => jumpDetailSlide(activeSlideIdx + 1)}
                          >
                            <RiArrowRightSLine size={15} />
                          </button>
                          <kbd className="tpl-kbd-cap" title={tr('支持键盘左右方向键翻页')}>
                            ←/→
                          </kbd>
                        </div>
                      </div>
                    </div>
                  )}

                  {detailTab === 'sheet' && (
                    <div className="tpl-pane-canvas">
                      <section className="tpl-group">
                        <h2>{tr('全部版式全景')}</h2>
                        <div className="tpl-group__body tpl-group__body--sheet">
                          {detail?.previewUrl || detailMeta.previewUrl ? (
                            <img
                              src={detail?.previewUrl || detailMeta.previewUrl}
                              alt={tr('{0} 全部版式全景预览', detailMeta.name)}
                              className="tpl-sheet-img"
                            />
                          ) : (
                            <div className="tpl-modal-empty">{tr('该模板尚未生成全景联系表')}</div>
                          )}
                        </div>
                      </section>

                      <section className="tpl-group">
                        <h2>{tr('主题色板')}</h2>
                        <div className="tpl-group__body tpl-group__body--pad">
                          <div className="tpl-swatch-grid">
                            {detailPalette.map((hex, i) => (
                              <button
                                key={`${hex}-${i}`}
                                type="button"
                                className="tpl-swatch-chip"
                                title={tr('点击复制色值')}
                                onClick={() => handleCopyHex(hex)}
                              >
                                <span className="tpl-swatch-chip__box" style={{ background: hex }} />
                                <span className="tpl-swatch-chip__hex">{hex}</span>
                                <span className="tpl-swatch-chip__ico">
                                  {copiedHex === hex ? (
                                    <RiCheckLine size={12} />
                                  ) : (
                                    <RiFileCopyLine size={11} />
                                  )}
                                </span>
                              </button>
                            ))}
                          </div>
                        </div>
                      </section>
                    </div>
                  )}

                  {detailTab === 'spec' && (
                    <div className="tpl-pane-canvas">
                      <section className="tpl-group">
                        <h2>{tr('主题色板')}</h2>
                        <div className="tpl-group__body tpl-group__body--pad">
                          <div className="tpl-swatch-grid">
                            {detailPalette.map((hex, i) => (
                              <button
                                key={`${hex}-${i}`}
                                type="button"
                                className="tpl-swatch-chip"
                                title={tr('点击复制色值')}
                                onClick={() => handleCopyHex(hex)}
                              >
                                <span className="tpl-swatch-chip__box" style={{ background: hex }} />
                                <span className="tpl-swatch-chip__hex">{hex}</span>
                                <span className="tpl-swatch-chip__ico">
                                  {copiedHex === hex ? (
                                    <RiCheckLine size={12} />
                                  ) : (
                                    <RiFileCopyLine size={11} />
                                  )}
                                </span>
                              </button>
                            ))}
                          </div>
                        </div>
                      </section>

                      {detail?.dnaSummary && (
                        <section className="tpl-group">
                          <h2>{tr('视觉基因（DNA）')}</h2>
                          <div className="tpl-group__body tpl-group__body--pad">
                            <p className="tpl-dna-text">{detail.dnaSummary}</p>
                          </div>
                        </section>
                      )}

                      <section className="tpl-group">
                        <h2>{tr('完整设计规范')}</h2>
                        <div className="tpl-group__body tpl-group__body--md">
                          {detailLoadState === 'loaded' && detail ? (
                            detail.styleMd?.trim() ? (
                              <ChatText text={detail.styleMd} />
                            ) : (
                              <span className="tpl-modal-muted">{tr('（暂无 style.md 说明）')}</span>
                            )
                          ) : detailLoadState === 'not-found' ? (
                            <div className="tpl-spec-status">
                              <span className="tpl-modal-muted">{tr('未找到该模板的设计规范文件（可能已被移除）。')}</span>
                              <button
                                type="button"
                                className="tpl-modal-btn"
                                onClick={() => setDetailReloadTick((n) => n + 1)}
                              >
                                {tr('重新加载')}
                              </button>
                            </div>
                          ) : detailLoadState === 'error' ? (
                            <div className="tpl-spec-status">
                              <span className="tpl-modal-muted">
                                {tr('加载设计规范失败')}{detailLoadError ? tr('：{0}', detailLoadError) : tr('，请重试')}
                              </span>
                              <button
                                type="button"
                                className="tpl-modal-btn"
                                onClick={() => setDetailReloadTick((n) => n + 1)}
                              >
                                {tr('重试')}
                              </button>
                            </div>
                          ) : (
                            <span className="tpl-modal-muted">{tr('正在加载设计规范…')}</span>
                          )}
                        </div>
                      </section>
                    </div>
                  )}
                </div>

                <footer className="tpl-pane__foot">
                  <div className="tpl-pane__foot-group">
                    {detailMeta.source === 'custom' ? (
                      <>
                        <button
                          type="button"
                          className="tpl-modal-btn"
                          disabled={busy || running}
                          onClick={() => void handleEditCustomStyle(detailMeta.id)}
                        >
                          <RiChat3Line size={14} />
                          <span>{tr('进入对话微调')}</span>
                        </button>
                        <button
                          type="button"
                          className="tpl-modal-btn"
                          disabled={busy}
                          onClick={() => void handleExportCustomStyle(detailMeta.id)}
                        >
                          <RiDownload2Line size={14} />
                          <span>{tr('导出 (.zip)')}</span>
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="tpl-modal-btn"
                        disabled={busy || running}
                        onClick={() => void handleForkStyle(detailMeta)}
                      >
                        <RiFileCopyLine size={14} />
                        <span>{tr('复制为自定义模板')}</span>
                      </button>
                    )}
                  </div>

                  <div className="tpl-pane__foot-group">
                    <button
                      type="button"
                      className="tpl-modal-btn tpl-modal-btn--ghost"
                      onClick={closeDetailModal}
                    >
                      {tr('关闭')}
                    </button>
                    <button
                      type="button"
                      className="tpl-modal-btn tpl-modal-btn--primary"
                      disabled={running}
                      onClick={() => {
                        const id = detailMeta.id;
                        closeDetailModal();
                        onUseStyleForNewPpt(id);
                      }}
                    >
                      <RiSparkling2Line size={14} />
                      <span>{tr('用此模板新建 PPT')}</span>
                    </button>
                  </div>
                </footer>
              </section>
            </div>
          </div>,
          pageRef.current?.closest('.app') ?? document.body,
        )}

      {/* Import Conflict Resolution Modal */}
      <Modal
        title={tr('本机已存在相同模板')}
        open={Boolean(importConflict)}
        centered
        onCancel={() => !busy && setImportConflict(null)}
        width={440}
        getContainer={() => pageRef.current || document.body}
        destroyOnHidden
        footer={
          importConflict ? (
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <Button disabled={busy} onClick={() => setImportConflict(null)}>
                {tr('取消')}
              </Button>
              <Button
                danger
                loading={busy}
                onClick={() => void handleImportStyleZipPath(importConflict.filePath, 'overwrite')}
              >
                {tr('覆盖原模板')}
              </Button>
              <Button
                type="primary"
                loading={busy}
                onClick={() => void handleImportStyleZipPath(importConflict.filePath, 'copy')}
              >
                {tr('保留两者（新建副本）')}
              </Button>
            </div>
          ) : null
        }
      >
        {importConflict && (
          <p style={{ margin: '8px 0 0', lineHeight: 1.65 }}>
            {tr('模板库中已有相同标识的自定义模板「')}<strong>{importConflict.existingName}</strong>{tr('」。即将导入的模板包为「')}
            <strong>{importConflict.incomingName}</strong>{tr('」（共 {0} 个版式），请选择处理方式：', importConflict.layoutCount)}
          </p>
        )}
      </Modal>

      {/* Rename Modal */}
      <Modal
        title={tr('重命名自定义模板')}
        open={Boolean(renameTarget)}
        centered
        onCancel={() => !renaming && setRenameTarget(null)}
        onOk={() => void handleConfirmRename()}
        okText={tr('保存')}
        cancelText={tr('取消')}
        confirmLoading={renaming}
        width={400}
        getContainer={() => pageRef.current || document.body}
        destroyOnHidden
      >
        <div style={{ paddingTop: 8 }}>
          <Input
            value={renameValue}
            onChange={(e) => setRenameValue(e.target.value)}
            onPressEnter={(e) => {
              if (!e.nativeEvent.isComposing) void handleConfirmRename();
            }}
            placeholder={tr('请输入模板名称')}
            maxLength={40}
            autoFocus
          />
        </div>
      </Modal>

      {/* Playbook Import Conflict Modal (for drag-and-drop .playbook.zip) */}
      <Modal
        title={tr('本机已存在相同体裁包')}
        open={Boolean(playbookConflict)}
        centered
        onCancel={() => !busy && setPlaybookConflict(null)}
        width={440}
        getContainer={() => pageRef.current || document.body}
        destroyOnHidden
        footer={
          playbookConflict ? (
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <Button disabled={busy} onClick={() => setPlaybookConflict(null)}>
                {tr('取消')}
              </Button>
              <Button
                danger
                loading={busy}
                onClick={() => void handleImportPlaybookZipPath(playbookConflict.filePath, 'overwrite')}
              >
                {tr('覆盖原体裁包')}
              </Button>
              <Button
                type="primary"
                loading={busy}
                onClick={() => void handleImportPlaybookZipPath(playbookConflict.filePath, 'copy')}
              >
                {tr('保留两者（新建副本）')}
              </Button>
            </div>
          ) : null
        }
      >
        {playbookConflict && (
          <p style={{ margin: '8px 0 0', lineHeight: 1.65 }}>
            {tr('本地已有相同标识的自定义体裁包「')}<strong>{playbookConflict.existingName}</strong>{tr('」。即将导入「')}
            <strong>{playbookConflict.incomingName}</strong>{tr('」，请选择处理方式：')}
          </p>
        )}
      </Modal>
    </div>
  );
});

const TEMPLATE_THUMB_MARGIN = '160px 0px';
let sharedTemplateThumbObserver: IntersectionObserver | null = null;
const templateThumbListeners = new Map<Element, (inView: boolean) => void>();

function observeTemplateThumb(el: Element, cb: (inView: boolean) => void): () => void {
  if (typeof IntersectionObserver === 'undefined') {
    cb(true);
    return () => {};
  }
  if (!sharedTemplateThumbObserver) {
    sharedTemplateThumbObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const listener = templateThumbListeners.get(entry.target);
          if (listener) listener(entry.isIntersecting);
        }
      },
      { rootMargin: TEMPLATE_THUMB_MARGIN },
    );
  }
  templateThumbListeners.set(el, cb);
  sharedTemplateThumbObserver.observe(el);
  return () => {
    templateThumbListeners.delete(el);
    sharedTemplateThumbObserver?.unobserve(el);
    if (templateThumbListeners.size === 0 && sharedTemplateThumbObserver) {
      sharedTemplateThumbObserver.disconnect();
      sharedTemplateThumbObserver = null;
    }
  };
}

const TemplateCardThumb = memo(function TemplateCardThumb({
  style,
  showSheet,
  paused = false,
}: {
  style: StyleCatalog;
  showSheet: boolean;
  paused?: boolean;
}) {
  useUiLocale();
  const hostRef = useRef<HTMLDivElement>(null);
  const [inView, setInView] = useState(() => typeof IntersectionObserver === 'undefined');
  const [sheetFailed, setSheetFailed] = useState(false);

  useEffect(() => {
    setSheetFailed(false);
  }, [style.previewUrl]);

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    return observeTemplateThumb(el, setInView);
  }, []);

  if (showSheet && style.previewUrl && !sheetFailed) {
    return (
      <div ref={hostRef} style={{ width: '100%', height: '100%' }}>
        <img
          src={style.previewUrl}
          alt={tr('{0} 全部版式全景', style.name)}
          loading="lazy"
          onError={() => setSheetFailed(true)}
        />
      </div>
    );
  }

  return (
    <div ref={hostRef} style={{ width: '100%', height: '100%' }}>
      {inView && !paused ? (
        <iframe
          src={style.coverUrl || `studio://styles/${encodeURIComponent(style.id)}/cover.html`}
          title={tr('{0} 封面预览', style.name)}
          sandbox="allow-scripts allow-same-origin"
          tabIndex={-1}
          loading="lazy"
        />
      ) : (
        <div className="tpl-card__thumb-placeholder">
          <RiPaletteLine size={20} />
        </div>
      )}
    </div>
  );
});

const LazyDraftCover = memo(function LazyDraftCover({
  project,
  paused = false,
}: {
  project: StudioProjectSummary;
  paused?: boolean;
}) {
  useUiLocale();
  const hostRef = useRef<HTMLDivElement>(null);
  const [inView, setInView] = useState(() => typeof IntersectionObserver === 'undefined');

  useEffect(() => {
    if (!project.hasDeckHtml) return;
    const el = hostRef.current;
    if (!el) return;
    return observeTemplateThumb(el, setInView);
  }, [project.hasDeckHtml]);

  if (!project.hasDeckHtml) {
    return (
      <div className="tpl-card__thumb-placeholder">
        <RiPaletteLine size={22} />
        <span>{tr('模板设计草稿')}</span>
      </div>
    );
  }

  return (
    <div ref={hostRef} style={{ width: '100%', height: '100%' }}>
      {inView && !paused ? (
        <iframe
          src={`studio://project/${encodeURIComponent(project.id)}/deck/cover.html?v=${project.deckVersion || 1}`}
          title={project.title}
          sandbox="allow-scripts allow-same-origin"
          tabIndex={-1}
          loading="lazy"
        />
      ) : (
        <div className="tpl-card__thumb-placeholder">
          <RiPaletteLine size={20} />
        </div>
      )}
    </div>
  );
});
