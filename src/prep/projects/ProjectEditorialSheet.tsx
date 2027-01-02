import { displayQaBadge } from '../../../electron/wiki-locale';
import { tr, uiLocale } from '../../../electron/i18n';
import { useUiLocale } from '../../shared/useUiLocale';
import {
  RiAddLine,
  RiArrowGoBackLine,
  RiArrowRightUpLine,
  RiBarChartBoxLine,
  RiChat3Line,
  RiChatQuoteLine,
  RiCheckLine,
  RiCloseLine,
  RiDeleteBinLine,
  RiEditLine,
  RiErrorWarningLine,
  RiEyeLine,
  RiFileCopyLine,
  RiFileTextLine,
  RiFolderOpenLine,
  RiHistoryLine,
  RiLoader4Line,
  RiRefreshLine,
  RiRobot2Line,
  RiSearchLine,
  RiStickyNoteAddLine,
  RiTimeLine,
  RiUploadCloud2Line,
} from '@remixicon/react';
import { App as AntApp, Button, Dropdown, Input, Modal, Popconfirm, Tooltip } from 'antd';
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useFileDrop } from '../shared/useFileDrop';
import { createPortal } from 'react-dom';
import type {
  AssetKind,
  MeetingListItem,
  WikiDetail,
  WikiFactEntry,
  WikiFactLedger,
  WikiPageSlug,
  WikiPageSnapshot,
  WikiPageSnapshotDetail,
  WikiPathTarget,
  WikiQaItem,
  WikiRawSource,
  WikiSummary,
  WikiTaskStatus,
} from '../../../electron/types';
import { api } from '../../api';
import { ErrorBoundary } from '../../shared/ErrorBoundary';
import { isOverlayElementVisible } from '../../shared/overlayGuard';
import { AssetBrowser } from '../assets/AssetBrowser';
import { useOptionalAssetLibraryContext } from '../assets/AssetLibraryContext';
import {
  AssetUploadModal,
  buildStagedUploadItems,
  type StagedUploadItem,
} from '../assets/AssetUploadModal';
import { ChatText } from '../studio/ChatText';
import { formatRelativeTime } from '../studio/StudioHub';
import { isWindowsChrome } from '../../shared/platform';
import { ProjectMeetingsPane } from './ProjectMeetingsPane';
import {
  EDITORIAL_PAGE_META,
  isWikiPagePlaceholder,
  type EditorialSheetTarget,
} from './ProjectMemoryRail';

const t = (zh: string, en: string) => (uiLocale() === 'en' ? en : zh);
const STANCE_SOFT_LIMIT = 4500;

function formatTimestamp(iso: string): string {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '';
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${hh}:${min}`;
}

function describeSnapshotReason(reason?: string): { badge: string; detail?: string; tone: 'neutral' | 'primary' | 'warn' } {
  const raw = (reason ?? '').trim();
  if (!raw) return { badge: t('历史快照', 'Snapshot'), tone: 'neutral' };
  if (raw === 'manual') return { badge: t('手动保存', 'Manual save'), tone: 'neutral' };
  if (raw === 'before-restore') return { badge: t('恢复前备份', 'Pre-restore backup'), tone: 'neutral' };
  if (raw.startsWith('compile:')) {
    return { badge: t('AI 编译', 'AI compile'), detail: raw.slice('compile:'.length).trim() || undefined, tone: 'primary' };
  }
  if (raw.startsWith('meeting:')) {
    return { badge: t('会议入库', 'Meeting commit'), detail: raw.slice('meeting:'.length).trim() || undefined, tone: 'primary' };
  }
  if (raw.startsWith('conflict:')) {
    return { badge: t('冲突裁决', 'Conflict resolution'), detail: raw.slice('conflict:'.length).trim() || undefined, tone: 'warn' };
  }
  if (raw.startsWith('purge:')) {
    return { badge: t('清理资料', 'Source purge'), detail: raw.slice('purge:'.length).trim() || undefined, tone: 'warn' };
  }
  return { badge: raw.slice(0, 24), tone: 'neutral' };
}

function formatFactValue(entry: WikiFactEntry): string {
  const val = entry.value.trim();
  const unit = entry.unit?.trim();
  if (!unit) return val;
  if (val.toLowerCase().endsWith(unit.toLowerCase()) || val.includes(unit)) return val;
  return `${val} ${unit}`;
}

function cleanSheetError(err: unknown): string {
  return String(err instanceof Error ? err.message : err ?? tr('操作失败')).replace(
    /^Error invoking remote method '[^']+': (\w*Error: )?/,
    '',
  );
}

/** Overlays stacked ABOVE ProjectEditorialSheet (excludes `.wk-ed-sheet-backdrop` itself). */
const SHEET_BLOCKING_OVERLAY_SELECTOR = [
  '.settings-modal-backdrop',
  '.tpl-modal-backdrop',
  '.ast-modal-backdrop',
  '.ant-modal-wrap:not([style*="display: none"])',
  '.ant-modal-root .ant-modal',
  '.ant-drawer-open',
  '.ant-popover:not(.ant-popover-hidden)',
  '.ant-dropdown:not(.ant-dropdown-hidden)',
  '.ant-select-dropdown:not(.ant-select-dropdown-hidden)',
  '[role="listbox"]',
].join(', ');

function formatShortDate(iso: string): string {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '';
  return tr('{0} 月 {1} 日', d.getMonth() + 1, d.getDate());
}

export interface ProjectEditorialSheetProps {
  project: WikiDetail;
  allWikis?: WikiSummary[];
  target: EditorialSheetTarget | null;
  meetings: MeetingListItem[];
  recordingActive: boolean;
  stanceChars: number;
  isBusyHere: boolean;
  busy?: WikiTaskStatus | null;
  copiedPathKey: string | null;
  // Wiki editing state (owned by WikiPage so dirty-guard stays unified)
  editingSlug: WikiPageSlug | null;
  editDraft: string;
  editBaseMarkdown: string | null;
  savingEdit: boolean;
  onStartEditPage(slug: WikiPageSlug, currentMarkdown: string, title: string, empty: boolean): void;
  onChangeEditDraft(val: string): void;
  onCancelEditPage(): void;
  onReloadExternalMarkdown(markdown: string): void;
  onSaveEditPage(slug: WikiPageSlug, hasExternalUpdate: boolean): void;
  // Q&A state & actions
  qaBadges: Array<[string, number]>;
  qaBadgeFilter: string;
  qaQuery: string;
  filteredQa: WikiQaItem[];
  highlightedQaId: string | null;
  onQaBadgeFilterChange(badge: string): void;
  onQaQueryChange(q: string): void;
  onOpenQaModal(item?: WikiQaItem): void;
  onDeleteQa(qaId: string): void;
  // Raw sources state & actions
  rawQuery: string;
  filteredRawSources: WikiDetail['rawSources'];
  loadingRawId: string | null;
  checkingDeleteRawId?: string | null;
  onRawQueryChange(q: string): void;
  onOpenRawPreview(sourceId: string, locator?: string): void;
  onRequestDeleteRaw(src: WikiRawSource): void;
  onChooseFiles(): void;
  onOpenNoteModal(): void;
  onDropFiles(paths: string[]): Promise<void>;
  onClickSourceChip(label: string, locator?: string): void;
  // Structured Fact Ledger state & actions
  factLedger?: WikiFactLedger | null;
  factLedgerLoading?: boolean;
  onRefreshFactLedger?(): void;
  onAfterRestoreSnapshot?(): void;
  // Conflicts & Meetings & Navigation
  highlightedConflictId: string | null;
  onResolveConflict(conflictId: string, choice: 'keep' | 'adopt'): void;
  onStartRecording(mode: 'online' | 'offline'): void;
  onImportAudio(): void;
  onOpenMeeting(meetingId: string): void;
  onOpenStudioProject?(studioId: string, wikiId?: string | null): void;
  onOpenGlobalAssets?(wikiId?: string | null): void;
  onGoLive(): void;
  onCopyWikiPath(target: WikiPathTarget, feedbackKey?: string): void;
  onCopyAgentGuide(feedbackKey?: string): void;
  onOpenFinder(): void;
  onAskInChat(prompt: string): void;
  onSelectTarget(next: EditorialSheetTarget): void;
  onClose(): void;
  quickIngestSlot: ReactNode;
}

export const ProjectEditorialSheet = memo(function ProjectEditorialSheet({
  project,
  allWikis = [],
  target,
  meetings,
  recordingActive,
  stanceChars,
  isBusyHere,
  busy = null,
  copiedPathKey,
  editingSlug,
  editDraft,
  editBaseMarkdown,
  savingEdit,
  onStartEditPage,
  onChangeEditDraft,
  onCancelEditPage,
  onReloadExternalMarkdown,
  onSaveEditPage,
  qaBadges,
  qaBadgeFilter,
  qaQuery,
  filteredQa,
  highlightedQaId,
  onQaBadgeFilterChange,
  onQaQueryChange,
  onOpenQaModal,
  onDeleteQa,
  rawQuery,
  filteredRawSources,
  loadingRawId,
  checkingDeleteRawId = null,
  onRawQueryChange,
  onOpenRawPreview,
  onRequestDeleteRaw,
  onChooseFiles,
  onOpenNoteModal,
  onDropFiles,
  onClickSourceChip,
  factLedger = null,
  factLedgerLoading = false,
  onRefreshFactLedger,
  onAfterRestoreSnapshot,
  highlightedConflictId,
  onResolveConflict,
  onStartRecording,
  onImportAudio,
  onOpenMeeting,
  onOpenStudioProject,
  onOpenGlobalAssets,
  onGoLive,
  onCopyWikiPath,
  onCopyAgentGuide,
  onOpenFinder,
  onAskInChat,
  onSelectTarget,
  onClose,
  quickIngestSlot,
}: ProjectEditorialSheetProps) {
  useUiLocale();
  const { message } = AntApp.useApp();
  const [highlightedRawId, setHighlightedRawId] = useState<string | null>(null);
  const rawHighlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const rawQueryRef = useRef(rawQuery);
  rawQueryRef.current = rawQuery;
  const filteredRawSourcesRef = useRef(filteredRawSources);
  filteredRawSourcesRef.current = filteredRawSources;

  // ── Page History Snapshots Modal State ──
  const [historyOpenSlug, setHistoryOpenSlug] = useState<WikiPageSlug | null>(null);
  const [snapshots, setSnapshots] = useState<WikiPageSnapshot[]>([]);
  const [snapshotsLoading, setSnapshotsLoading] = useState(false);
  const [selectedSnapshotId, setSelectedSnapshotId] = useState<string | null>(null);
  const [snapshotDetail, setSnapshotDetail] = useState<WikiPageSnapshotDetail | null>(null);
  const [snapshotDetailLoading, setSnapshotDetailLoading] = useState(false);
  const [snapshotViewMode, setSnapshotViewMode] = useState<'preview' | 'compare'>('preview');
  const [restoringSnapshot, setRestoringSnapshot] = useState(false);
  const mountedRef = useRef(true);
  const projectIdRef = useRef(project.id);
  projectIdRef.current = project.id;
  const listSnapSeqRef = useRef(0);
  const readSnapSeqRef = useRef(0);
  const restoringRef = useRef(false);

  // ── Metrics / Fact Ledger Local Filter State ──
  const [ledgerQuery, setLedgerQuery] = useState('');
  const [ledgerFilter, setLedgerFilter] = useState<'all' | 'conflicted' | 'stale'>('all');

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      listSnapSeqRef.current += 1;
      readSnapSeqRef.current += 1;
      restoringRef.current = false;
    };
  }, []);

  // Reset history modal & ledger filters when switching projects
  useEffect(() => {
    listSnapSeqRef.current += 1;
    readSnapSeqRef.current += 1;
    setHistoryOpenSlug(null);
    setSnapshots([]);
    setSelectedSnapshotId(null);
    setSnapshotDetail(null);
    setLedgerQuery('');
    setLedgerFilter('all');
  }, [project.id]);

  // Close history modal if sheet closes or navigates away from that wiki page
  useEffect(() => {
    if (!target || target.section !== 'wiki' || (historyOpenSlug && target.slug !== historyOpenSlug)) {
      setHistoryOpenSlug(null);
    }
  }, [target, historyOpenSlug]);

  const loadSnapshotContent = useCallback(
    async (wikiId: string, slug: WikiPageSlug, snapshotId: string) => {
      const seq = ++readSnapSeqRef.current;
      setSelectedSnapshotId(snapshotId);
      setSnapshotDetailLoading(true);
      try {
        const detail = await api.wikiReadSnapshot(wikiId, slug, snapshotId);
        if (!mountedRef.current || seq !== readSnapSeqRef.current || projectIdRef.current !== wikiId) return;
        setSnapshotDetail(detail);
      } catch (err) {
        if (mountedRef.current && seq === readSnapSeqRef.current) {
          setSnapshotDetail(null);
          message.error(cleanSheetError(err));
        }
      } finally {
        if (mountedRef.current && seq === readSnapSeqRef.current) {
          setSnapshotDetailLoading(false);
        }
      }
    },
    [message],
  );

  const openPageHistory = useCallback(
    (slug: WikiPageSlug) => {
      const wikiId = projectIdRef.current;
      const seq = ++listSnapSeqRef.current;
      readSnapSeqRef.current += 1;
      setHistoryOpenSlug(slug);
      setSnapshotViewMode('preview');
      setSnapshots([]);
      setSelectedSnapshotId(null);
      setSnapshotDetail(null);
      setSnapshotsLoading(true);
      void api
        .wikiListSnapshots(wikiId, slug)
        .then((list) => {
          if (!mountedRef.current || seq !== listSnapSeqRef.current || projectIdRef.current !== wikiId) return;
          setSnapshots(list);
          if (list.length > 0) {
            void loadSnapshotContent(wikiId, slug, list[0].id);
          }
        })
        .catch((err) => {
          if (mountedRef.current && seq === listSnapSeqRef.current) {
            message.error(cleanSheetError(err));
          }
        })
        .finally(() => {
          if (mountedRef.current && seq === listSnapSeqRef.current) {
            setSnapshotsLoading(false);
          }
        });
    },
    [loadSnapshotContent, message],
  );

  const handleRestoreSnapshot = useCallback(async () => {
    if (!historyOpenSlug || !selectedSnapshotId || restoringRef.current) return;
    const wikiId = projectIdRef.current;
    const slug = historyOpenSlug;
    const snapId = selectedSnapshotId;
    restoringRef.current = true;
    setRestoringSnapshot(true);
    try {
      const restored = await api.wikiRestoreSnapshot(wikiId, slug, snapId);
      if (!mountedRef.current || projectIdRef.current !== wikiId) return;
      if (!restored) {
        message.warning(t('该历史快照已不存在或无法恢复', 'This snapshot is no longer available.'));
        return;
      }
      const title = EDITORIAL_PAGE_META[slug].title;
      message.success(
        t(
          `已恢复「${title}」至所选历史版本（被替换版本已自动备份，随时可撤回）`,
          `Restored "${title}" to the selected version (the replaced version was automatically backed up and can always be reverted).`,
        ),
      );
      setHistoryOpenSlug(null);
      onAfterRestoreSnapshot?.();
    } catch (err) {
      if (mountedRef.current && projectIdRef.current === wikiId) {
        message.error(cleanSheetError(err));
      }
    } finally {
      restoringRef.current = false;
      if (mountedRef.current) setRestoringSnapshot(false);
    }
  }, [historyOpenSlug, message, onAfterRestoreSnapshot, selectedSnapshotId]);

  const ledgerEntries = factLedger?.entries ?? [];
  const ledgerCounts = useMemo(() => {
    let conflicted = 0;
    let stale = 0;
    for (const entry of ledgerEntries) {
      if (entry.status === 'conflicted') conflicted += 1;
      else if (entry.status === 'stale') stale += 1;
    }
    return { total: ledgerEntries.length, conflicted, stale };
  }, [ledgerEntries]);

  const filteredLedgerEntries = useMemo(() => {
    const q = ledgerQuery.trim().toLowerCase();
    return ledgerEntries.filter((entry) => {
      if (ledgerFilter === 'conflicted' && entry.status !== 'conflicted') return false;
      if (ledgerFilter === 'stale' && entry.status !== 'stale') return false;
      if (!q) return true;
      return (
        entry.label.toLowerCase().includes(q) ||
        entry.value.toLowerCase().includes(q) ||
        (entry.unit ?? '').toLowerCase().includes(q) ||
        (entry.scope ?? '').toLowerCase().includes(q) ||
        entry.sourceName.toLowerCase().includes(q) ||
        (entry.locator ?? '').toLowerCase().includes(q) ||
        (entry.quote ?? '').toLowerCase().includes(q)
      );
    });
  }, [ledgerEntries, ledgerFilter, ledgerQuery]);

  useEffect(() => {
    if (rawHighlightTimerRef.current) {
      clearTimeout(rawHighlightTimerRef.current);
      rawHighlightTimerRef.current = null;
    }
    if (target?.section !== 'raw' || !target.sourceId) {
      setHighlightedRawId(null);
      return;
    }
    const targetSourceId = target.sourceId;
    if (rawQueryRef.current && !filteredRawSourcesRef.current.some((s) => s.id === targetSourceId)) {
      onRawQueryChange('');
    }
    setHighlightedRawId(targetSourceId);
    let cancelled = false;
    let raf2 = 0;
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        if (cancelled) return;
        const el = document.querySelector(`[data-raw-id="${CSS.escape(targetSourceId)}"]`);
        if (el instanceof HTMLElement) {
          el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      });
    });
    rawHighlightTimerRef.current = setTimeout(() => {
      setHighlightedRawId((cur) => (cur === targetSourceId ? null : cur));
      rawHighlightTimerRef.current = null;
    }, 2400);
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf1);
      if (raf2) cancelAnimationFrame(raf2);
      if (rawHighlightTimerRef.current) {
        clearTimeout(rawHighlightTimerRef.current);
        rawHighlightTimerRef.current = null;
      }
    };
  }, [target, onRawQueryChange]);

  useEffect(() => {
    if (!target) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
      const blocking = document.querySelectorAll(SHEET_BLOCKING_OVERLAY_SELECTOR);
      for (let i = 0; i < blocking.length; i += 1) {
        if (isOverlayElementVisible(blocking[i])) return;
      }
      const isEditable = (el: Element | null) => {
        if (!el) return false;
        if (el instanceof HTMLElement && el.isContentEditable) return true;
        const tag = el.tagName;
        return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
      };
      if (
        isEditable(e.target instanceof Element ? e.target : null) ||
        isEditable(document.activeElement)
      ) {
        return;
      }
      e.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, target]);

  const pendingMemoryMeetings = useMemo(
    () => meetings.filter((m) => m.pendingMemoryCount > 0),
    [meetings],
  );
  const pendingMemoryCount = useMemo(
    () => pendingMemoryMeetings.reduce((acc, m) => acc + m.pendingMemoryCount, 0),
    [pendingMemoryMeetings],
  );
  const triageTotal = project.conflicts.length + pendingMemoryCount;

  const assetCtx = useOptionalAssetLibraryContext();
  const projectAssetCount = useMemo(
    () => (assetCtx?.assets ?? []).filter((a) => a.scope === 'project' && a.wikiId === project.id).length,
    [assetCtx?.assets, project.id],
  );
  const [assetUploadOpen, setAssetUploadOpen] = useState(false);
  const [assetUploadDefaultKind, setAssetUploadDefaultKind] = useState<AssetKind | 'auto'>('auto');
  const [stagedAssetItems, setStagedAssetItems] = useState<StagedUploadItem[]>([]);

  const { dragCount: docDragCount, dropProps: docDropProps } = useFileDrop({
    target: 'documents',
    disabled: isBusyHere || target?.section === 'assets',
    disabledHint: tr('当前有资料正在编译，请等待本批完成后再拖入'),
    onFiles: ({ paths }) => onDropFiles(paths),
  });

  const { dragCount: assetDragCount, dropProps: assetDropProps } = useFileDrop({
    target: 'asset',
    disabled: target?.section !== 'assets' || assetUploadOpen,
    onFiles: ({ paths, images }) => {
      const staged = buildStagedUploadItems(paths, images);
      if (staged.length === 0) return;
      setStagedAssetItems(staged);
      setAssetUploadDefaultKind('auto');
      setAssetUploadOpen(true);
    },
  });

  const isAssetSection = target?.section === 'assets';
  const dragCount = isAssetSection ? assetDragCount : docDragCount;
  const dropProps = isAssetSection ? assetDropProps : docDropProps;
  const isDragOver = dragCount > 0;
  const dropLabel = isAssetSection
    ? dragCount > 1
      ? tr('松开添加 {0} 个项目素材', dragCount)
      : tr('松开添加项目素材')
    : dragCount > 1
      ? tr('松开导入 {0} 个文件并更新项目记忆', dragCount)
      : tr('松开导入资料并更新项目记忆');
  if (!target) return null;

  const activePage =
    target.section === 'wiki'
      ? project.pages.find((p) => p.slug === target.slug) ?? project.pages[0]
      : null;

  const crumbTitle =
    target.section === 'wiki' && activePage
      ? `${EDITORIAL_PAGE_META[activePage.slug].num} ${EDITORIAL_PAGE_META[activePage.slug].title}`
      : target.section === 'ledger'
        ? t('指标账本', 'Metrics Ledger')
        : target.section === 'triage'
          ? tr('待确认动态')
          : target.section === 'qa'
            ? tr('答辩真题库')
            : target.section === 'raw'
              ? tr('原始资料')
              : target.section === 'assets'
                ? tr('项目素材')
                : tr('关联会议');

  const historyPage = historyOpenSlug
    ? project.pages.find((p) => p.slug === historyOpenSlug) ?? null
    : null;
  const historyPageMeta = historyOpenSlug ? EDITORIAL_PAGE_META[historyOpenSlug] : null;
  const ledgerAlertCount = ledgerCounts.conflicted + ledgerCounts.stale;

  const sheetContent = (
    <div
      className="wk-ed-sheet-backdrop wiki-portal-scope"
      role="dialog"
      aria-modal="true"
      aria-label={`${project.name} · ${crumbTitle}`}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="wk-ed-sheet">
        {/* Left Clean Navigation Rail (template-detail.png parity) */}
        <nav className="wk-ed-sheet__nav" aria-label={tr('项目知识目录')}>
          <div className="wk-ed-sheet__nav-group">
            <div className="wk-ed-sheet__nav-label">{tr('知识脉络')}</div>
            {project.pages.map((p) => {
              const meta = EDITORIAL_PAGE_META[p.slug];
              const isSelected = target.section === 'wiki' && target.slug === p.slug;
              const empty = isWikiPagePlaceholder(p.markdown);
              return (
                <button
                  key={p.slug}
                  type="button"
                  className={`wk-ed-sheet__nav-item ${isSelected ? 'is-active' : ''}`}
                  onClick={() => onSelectTarget({ section: 'wiki', slug: p.slug })}
                >
                  <span className="wk-ed-sheet__nav-num">{meta.num}</span>
                  <span className="wk-ed-sheet__nav-text">{meta.title}</span>
                  <span className={`wk-ed-rail__dot ${empty ? '' : 'is-filled'}`} aria-hidden="true" />
                </button>
              );
            })}
          </div>

          <div className="wk-ed-sheet__nav-group">
            <div className="wk-ed-sheet__nav-label">{tr('项目资产')}</div>
            <button
              type="button"
              className={`wk-ed-sheet__nav-item ${target.section === 'ledger' ? 'is-active' : ''}`}
              onClick={() => onSelectTarget({ section: 'ledger' })}
            >
              <span className="wk-ed-sheet__nav-text">{t('指标账本', 'Metrics Ledger')}</span>
              {ledgerAlertCount > 0 ? (
                <span
                  className="wk-ed-rail__warn-count"
                  title={t(`${ledgerAlertCount} 项指标需关注`, `${ledgerAlertCount} metric(s) need attention`)}
                >
                  {ledgerAlertCount}
                </span>
              ) : (
                <span className="wk-ed-sheet__nav-cnt">{ledgerCounts.total}</span>
              )}
            </button>
            <button
              type="button"
              className={`wk-ed-sheet__nav-item ${target.section === 'triage' ? 'is-active' : ''}`}
              onClick={() => onSelectTarget({ section: 'triage' })}
            >
              <span className="wk-ed-sheet__nav-text">{tr('待确认动态')}</span>
              {triageTotal > 0 && (
                <span className="wk-ed-rail__warn-count">{triageTotal}</span>
              )}
            </button>
            <button
              type="button"
              className={`wk-ed-sheet__nav-item ${target.section === 'qa' ? 'is-active' : ''}`}
              onClick={() => onSelectTarget({ section: 'qa' })}
            >
              <span className="wk-ed-sheet__nav-text">{tr('答辩真题库')}</span>
              <span className="wk-ed-sheet__nav-cnt">{project.qaItems.length}</span>
            </button>
            <button
              type="button"
              className={`wk-ed-sheet__nav-item ${target.section === 'raw' ? 'is-active' : ''}`}
              onClick={() => onSelectTarget({ section: 'raw' })}
            >
              <span className="wk-ed-sheet__nav-text">{tr('原始资料')}</span>
              <span className="wk-ed-sheet__nav-cnt">{project.rawSources.length}</span>
            </button>
            <button
              type="button"
              className={`wk-ed-sheet__nav-item ${target.section === 'meetings' ? 'is-active' : ''}`}
              onClick={() => onSelectTarget({ section: 'meetings' })}
            >
              <span className="wk-ed-sheet__nav-text">{tr('关联会议')}</span>
              <span className="wk-ed-sheet__nav-cnt">{meetings.length}</span>
            </button>
            <button
              type="button"
              className={`wk-ed-sheet__nav-item ${target.section === 'assets' ? 'is-active' : ''}`}
              onClick={() => onSelectTarget({ section: 'assets' })}
            >
              <span className="wk-ed-sheet__nav-text">{tr('项目素材')}</span>
              <span className="wk-ed-sheet__nav-cnt">{projectAssetCount}</span>
            </button>
          </div>
        </nav>

        {/* Right Spacious Editorial Canvas */}
        <div
          className={`wk-ed-sheet__main ${isDragOver ? 'is-drag-over' : ''}`}
          {...dropProps}
        >
          <header className="wk-ed-sheet__head">
            <div className="wk-ed-sheet__crumb">
              <span className="wk-ed-sheet__proj">{project.name}</span>
              <span className="wk-crumb-sep">/</span>
              <strong>{crumbTitle}</strong>
            </div>
            <div className="wk-ed-sheet__head-acts">
              <Dropdown
                trigger={['click']}
                placement="bottomRight"
                menu={{
                  items: [
                    {
                      key: 'copy-dir',
                      icon: <RiFileCopyLine size={14} />,
                      label: tr('复制知识库目录地址'),
                      onClick: () => onCopyWikiPath({ kind: 'dir' }, 'drawer:path'),
                    },
                    {
                      key: 'copy-index',
                      icon: <RiFileTextLine size={14} />,
                      label: tr('复制目录索引地址 (index.md)'),
                      onClick: () => onCopyWikiPath({ kind: 'index' }, 'drawer:path'),
                    },
                    {
                      key: 'copy-agent',
                      icon: <RiRobot2Line size={14} />,
                      label: tr('复制给外部 Agent 的读取指引'),
                      onClick: () => onCopyAgentGuide('drawer:path'),
                    },
                    { type: 'divider' },
                    {
                      key: 'finder',
                      icon: <RiFolderOpenLine size={14} />,
                      label: isWindowsChrome() ? tr('在资源管理器中打开目录') : tr('在 Finder 中打开目录'),
                      onClick: onOpenFinder,
                    },
                  ],
                }}
              >
                <button
                  type="button"
                  className={`wk-drawer-act-btn ${copiedPathKey === 'drawer:path' ? 'is-copied' : ''}`}
                >
                  {copiedPathKey === 'drawer:path' ? <RiCheckLine size={13} /> : <RiFileCopyLine size={13} />}
                  <span>{copiedPathKey === 'drawer:path' ? tr('已复制') : tr('地址')}</span>
                </button>
              </Dropdown>
              {target.section === 'assets' ? (
                <>
                  {onOpenGlobalAssets && (
                    <button
                      type="button"
                      className="wk-drawer-act-btn"
                      onClick={() => {
                        onClose();
                        onOpenGlobalAssets(project.id);
                      }}
                    >
                      <span>{tr('全局资源库')}</span>
                      <RiArrowRightUpLine size={13} />
                    </button>
                  )}
                  <button
                    type="button"
                    className="wk-drawer-act-btn"
                    onClick={() => {
                      setStagedAssetItems([]);
                      setAssetUploadOpen(true);
                    }}
                  >
                    <RiAddLine size={13} />
                    <span>{tr('上传素材')}</span>
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="wk-drawer-act-btn"
                  disabled={isBusyHere}
                  onClick={onOpenNoteModal}
                >
                  <RiAddLine size={13} />
                  <span>{tr('笔记')}</span>
                </button>
              )}
              <button
                type="button"
                className="wk-icon-btn wk-drawer-close-btn"
                aria-label={tr('关闭精读弹层')}
                onClick={onClose}
              >
                <RiCloseLine size={16} />
              </button>
            </div>
          </header>

          {isBusyHere && busy && target.section !== 'raw' && (
            <div className="wk-ed-sheet__busy-bar" role="status">
              <RiLoader4Line size={13} className="spin" aria-hidden="true" />
              <span title={busy.label}>{busy.label}</span>
              {busy.total && busy.total > 1 && (
                <span className="wk-drop-strip__step">
                  {busy.current ?? 1} / {busy.total}
                </span>
              )}
            </div>
          )}

          {isDragOver && target.section !== 'raw' && (
            <div className="wk-ed-sheet__drop-veil" aria-hidden="true">
              <div className="wk-ed-sheet__drop-veil-card">
                <RiUploadCloud2Line size={22} />
                <strong>{dropLabel}</strong>
                <span>
                  {isAssetSection
                    ? tr('支持 PNG、JPG、WebP、GIF、AVIF 与单色 / 多色 SVG')
                    : tr('支持 PDF、Word、PPTX、Markdown、HTML 与纯文本')}
                </span>
              </div>
            </div>
          )}

          <div className="wk-ed-sheet__body">
            <div className="wk-ed-sheet__col">
              <ErrorBoundary
                label={tr('精读内容区')}
                resetKey={`${project.id}:${target.section}:${target.section === 'wiki' ? target.slug : ''}`}
              >
              {/* ── Section 1: Wide Wiki Page Reader / Inline Editor ── */}
              {target.section === 'wiki' && activePage && (() => {
                const info = EDITORIAL_PAGE_META[activePage.slug];
                const editing = editingSlug === activePage.slug;
                const empty = isWikiPagePlaceholder(activePage.markdown);
                const hasExternalUpdate =
                  editing && editBaseMarkdown !== null && activePage.markdown !== editBaseMarkdown;
                const isStancePage = activePage.slug === 'stance-and-redlines';
                const liveStanceChars = isStancePage
                  ? editing
                    ? editDraft.trim().length
                    : stanceChars
                  : 0;
                const isStanceOverLimit =
                  isStancePage &&
                  (liveStanceChars > STANCE_SOFT_LIMIT || (!editing && Boolean(project.stanceOverLimit)));

                return (
                  <div className="wk-ed-doc">
                    <div className="wk-ed-doc__head">
                      <div>
                        <div className="wk-ed-doc__eyebrow">
                          <span>{tr('脉络 {0}', info.num)}</span>
                          {isStancePage && (
                            <span className={`wk-stance-count ${isStanceOverLimit ? 'is-over-limit' : ''}`}>
                              · {liveStanceChars.toLocaleString()} / 4,500 {t('字', 'chars')}
                            </span>
                          )}
                        </div>
                        <h2 className="wk-ed-doc__title">{info.title}</h2>
                        <p className="wk-ed-doc__hint">{info.hint}</p>
                      </div>

                      <div className="wk-ed-doc__acts">
                        {editing ? (
                          <>
                            <button
                              type="button"
                              className="wk-ghost-btn"
                              disabled={savingEdit}
                              onClick={onCancelEditPage}
                            >
                              {tr('取消')}
                            </button>
                            <button
                              type="button"
                              className="wk-btn wk-btn--primary wk-btn--sm"
                              disabled={savingEdit}
                              onClick={() => onSaveEditPage(activePage.slug, hasExternalUpdate)}
                            >
                              {tr('保存')}
                            </button>
                          </>
                        ) : (
                          <>
                            <button
                              type="button"
                              className="wk-ghost-btn"
                              onClick={() => openPageHistory(activePage.slug)}
                            >
                              <RiHistoryLine size={13} />
                              <span>{t('历史版本', 'History')}</span>
                            </button>
                            <button
                              type="button"
                              className="wk-ghost-btn"
                              onClick={() =>
                                onCopyWikiPath({ kind: 'page', slug: activePage.slug }, `page:${activePage.slug}`)
                              }
                            >
                              {copiedPathKey === `page:${activePage.slug}` ? (
                                <RiCheckLine size={13} />
                              ) : (
                                <RiFileCopyLine size={13} />
                              )}
                              <span>{copiedPathKey === `page:${activePage.slug}` ? tr('已复制') : tr('地址')}</span>
                            </button>
                            {!empty && (
                              <button
                                type="button"
                                className="wk-ghost-btn wk-ghost-btn--primary"
                                onClick={() =>
                                  onAskInChat(
                                    tr('结合「{0}」的内容，帮我提炼成一段 30 秒口播要点', info.title),
                                  )
                                }
                              >
                                <RiChat3Line size={13} />
                                <span>{tr('去对话追问')}</span>
                              </button>
                            )}
                            <button
                              type="button"
                              className="wk-btn wk-btn--sm"
                              onClick={() =>
                                onStartEditPage(activePage.slug, activePage.markdown, activePage.title, empty)
                              }
                            >
                              <RiEditLine size={13} />
                              <span>{tr('编辑')}</span>
                            </button>
                          </>
                        )}
                      </div>
                    </div>

                    {isStanceOverLimit && (
                      <div className="wk-stance-soft-notice" role="status">
                        <RiErrorWarningLine size={14} className="wk-stance-soft-notice__ico" aria-hidden="true" />
                        <span>
                          {t(
                            '立场与红线已超过建议长度（4,500 字），保存时不会截断，但精简表达能让 PPT 与讲稿更聚焦核心底线。',
                            'Stance & Redlines exceeds the recommended 4,500-character length. Saving will not truncate it, though keeping it concise helps slides and scripts stay focused on core boundaries.',
                          )}
                        </span>
                      </div>
                    )}

                    {editing ? (
                      <div className="wk-editor-wrap">
                        {hasExternalUpdate && (
                          <div className="wk-editor-conflict" role="alert">
                            <RiErrorWarningLine size={14} />
                            <span>{tr('后台 AI 编译已更新此板块；直接保存将以你的草稿为准。')}</span>
                            <button
                              type="button"
                              className="wk-btn wk-btn--sm"
                              onClick={() => onReloadExternalMarkdown(activePage.markdown)}
                            >
                              {tr('载入新版')}
                            </button>
                          </div>
                        )}
                        <Input.TextArea
                          value={editDraft}
                          onChange={(e) => onChangeEditDraft(e.target.value)}
                          autoSize={{ minRows: 10, maxRows: 24 }}
                          autoFocus
                        />
                      </div>
                    ) : empty ? (
                      <div className="wk-ed-doc__empty">
                        <p>{tr('尚未沉淀内容。可点击右上角「笔记」补充口述背景，或拖入项目文档自动编译填充。')}</p>
                        <button
                          type="button"
                          className="wk-btn wk-btn--sm"
                          disabled={isBusyHere}
                          onClick={onChooseFiles}
                        >
                          <RiUploadCloud2Line size={13.5} />
                          <span>{tr('选择文档投喂')}</span>
                        </button>
                      </div>
                    ) : (
                      <div className="wk-ed-doc__prose">
                        <ChatText
                          text={activePage.markdown}
                          onClickSourceChip={onClickSourceChip}
                        />
                      </div>
                    )}

                    <div className="wk-ed-doc__ingest">{quickIngestSlot}</div>
                  </div>
                );
              })()}

              {/* ── Section 1.5: Structured Metrics / Fact Ledger ── */}
              {target.section === 'ledger' && (
                <div className="wk-ed-ledger">
                  <div className="wk-ledger-head">
                    <div>
                      <h2>{t('指标账本', 'Metrics Ledger')}</h2>
                      <p>
                        {t(
                          '从知识脉络自动提炼的结构化数字、交付周期与时间口径，点击来源可直达原件定位页。',
                          'Structured metrics, delivery commitments, and dated facts extracted from project pages. Click any source pill to inspect provenance.',
                        )}
                      </p>
                    </div>
                    {onRefreshFactLedger && (
                      <button
                        type="button"
                        className="wk-ghost-btn"
                        disabled={factLedgerLoading}
                        onClick={onRefreshFactLedger}
                      >
                        <RiRefreshLine size={13} className={factLedgerLoading ? 'spin' : undefined} />
                        <span>{t('刷新', 'Refresh')}</span>
                      </button>
                    )}
                  </div>

                  <div className="wk-ledger-toolbar">
                    <div className="wk-drawer-search">
                      <RiSearchLine size={13} className="wk-drawer-search__icon" aria-hidden="true" />
                      <input
                        type="text"
                        className="wk-drawer-search__input"
                        aria-label={t('搜索指标或来源', 'Search metrics or sources')}
                        value={ledgerQuery}
                        onChange={(e) => setLedgerQuery(e.target.value)}
                        placeholder={t('筛选指标名称、数值、范围或来源…', 'Filter by metric, value, scope, or source…')}
                      />
                      {ledgerQuery && (
                        <button
                          type="button"
                          className="wk-drawer-search__clear"
                          aria-label={tr('清除搜索')}
                          onClick={() => setLedgerQuery('')}
                        >
                          <RiCloseLine size={13} />
                        </button>
                      )}
                    </div>

                    <div className="wk-ledger-filters" role="group" aria-label={t('按状态筛选指标', 'Filter metrics by status')}>
                      <button
                        type="button"
                        aria-pressed={ledgerFilter === 'all'}
                        className={`wk-subtab ${ledgerFilter === 'all' ? 'is-active' : ''}`}
                        onClick={() => setLedgerFilter('all')}
                      >
                        {t('全部', 'All')} {ledgerCounts.total}
                      </button>
                      <button
                        type="button"
                        aria-pressed={ledgerFilter === 'conflicted'}
                        className={`wk-subtab ${ledgerFilter === 'conflicted' ? 'is-active' : ''}`}
                        onClick={() => setLedgerFilter('conflicted')}
                      >
                        {t('冲突', 'Conflicted')} {ledgerCounts.conflicted}
                      </button>
                      <button
                        type="button"
                        aria-pressed={ledgerFilter === 'stale'}
                        className={`wk-subtab ${ledgerFilter === 'stale' ? 'is-active' : ''}`}
                        onClick={() => setLedgerFilter('stale')}
                      >
                        {t('可能过期', 'Stale')} {ledgerCounts.stale}
                      </button>
                    </div>
                  </div>

                  {factLedgerLoading && ledgerEntries.length === 0 ? (
                    <div className="wk-empty-box wk-empty-box--inset">
                      <RiLoader4Line size={18} className="spin" />
                      <div>{t('正在解析项目指标账本…', 'Loading structured metrics ledger…')}</div>
                    </div>
                  ) : ledgerEntries.length === 0 ? (
                    <div className="wk-empty-box wk-empty-box--inset">
                      <RiBarChartBoxLine size={18} />
                      <div>
                        {t(
                          '尚未抽取到结构化指标。投喂包含核心数据、报价表、SLA 或交付周期的资料并编译后，账本会自动生成。',
                          'No structured metrics extracted yet. Ingest documents with metrics, pricing, SLAs, or delivery timelines to populate the ledger.',
                        )}
                      </div>
                    </div>
                  ) : filteredLedgerEntries.length === 0 ? (
                    <div className="wk-empty-box wk-empty-box--inset">
                      <RiSearchLine size={18} />
                      <div>{t('当前筛选条件下没有匹配的指标记录。', 'No matching metrics for the current filter.')}</div>
                      <button
                        type="button"
                        className="wk-btn wk-btn--sm"
                        onClick={() => {
                          setLedgerQuery('');
                          setLedgerFilter('all');
                        }}
                      >
                        {tr('重置筛选')}
                      </button>
                    </div>
                  ) : (
                    <div className="wk-ledger-list">
                      {filteredLedgerEntries.map((entry) => {
                        const pageMeta = EDITORIAL_PAGE_META[entry.pageSlug];
                        const sourceLabel = entry.sourceName?.trim() || pageMeta.short;
                        const provLabel = entry.locator
                          ? `${sourceLabel} · ${entry.locator}`
                          : sourceLabel;
                        const handleOpenProvenance = () => {
                          if (entry.sourceId) {
                            onOpenRawPreview(entry.sourceId, entry.locator);
                            return;
                          }
                          if (entry.sourceName?.trim()) {
                            const matched = project.rawSources.find((s) => s.name === entry.sourceName);
                            if (matched) {
                              onOpenRawPreview(matched.id, entry.locator);
                              return;
                            }
                            onClickSourceChip(entry.sourceName, entry.locator);
                            return;
                          }
                          onSelectTarget({ section: 'wiki', slug: entry.pageSlug });
                        };

                        return (
                          <article
                            key={entry.id}
                            className={`wk-ledger-row ${
                              entry.status === 'conflicted'
                                ? 'is-conflicted'
                                : entry.status === 'stale'
                                  ? 'is-stale'
                                  : ''
                            }`}
                          >
                            <div className="wk-ledger-row__top">
                              <div className="wk-ledger-row__title-wrap">
                                <strong className="wk-ledger-row__label">{entry.label}</strong>
                                {entry.scope && (
                                  <span className="wk-ledger-row__scope">{entry.scope}</span>
                                )}
                              </div>
                              <span className="wk-ledger-val">{formatFactValue(entry)}</span>
                            </div>

                            {entry.quote && entry.quote.trim() && (
                              <p className="wk-ledger-row__quote" title={entry.quote}>
                                {entry.quote}
                              </p>
                            )}

                            <div className="wk-ledger-row__foot">
                              <div className="wk-ledger-row__tags">
                                {entry.status === 'conflicted' && (
                                  <button
                                    type="button"
                                    className="wk-ledger-badge wk-ledger-badge--conflict"
                                    onClick={() => onSelectTarget({ section: 'triage' })}
                                  >
                                    <RiErrorWarningLine size={11} aria-hidden="true" />
                                    <span>{t('口径冲突', 'Conflict')}</span>
                                  </button>
                                )}
                                {entry.status === 'stale' && (
                                  <span className="wk-ledger-badge wk-ledger-badge--stale">
                                    <RiTimeLine size={11} aria-hidden="true" />
                                    <span>{t('过期提醒', 'Stale')}</span>
                                  </span>
                                )}
                                {entry.asOfDate && (
                                  <span className="wk-ledger-date" title={t('数据口径时间', 'Data as-of date')}>
                                    <RiTimeLine size={11} aria-hidden="true" />
                                    <span>{entry.asOfDate}</span>
                                  </span>
                                )}
                              </div>

                              <div className="wk-ledger-row__links">
                                <button
                                  type="button"
                                  className="wk-ledger-page-link"
                                  title={tr('点击宽屏精读「{0}」', pageMeta.title)}
                                  onClick={() => onSelectTarget({ section: 'wiki', slug: entry.pageSlug })}
                                >
                                  {pageMeta.num} {pageMeta.short}
                                </button>
                                <button
                                  type="button"
                                  className="wk-ledger-prov"
                                  title={t(`点击查看出处：${provLabel}`, `Inspect source: ${provLabel}`)}
                                  onClick={handleOpenProvenance}
                                >
                                  <RiFileTextLine size={11} aria-hidden="true" />
                                  <span className="wk-ledger-prov__text">{provLabel}</span>
                                  <RiArrowRightUpLine size={11} aria-hidden="true" />
                                </button>
                              </div>
                            </div>
                          </article>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {/* ── Section 2: Triage (Conflicts + Pending Meeting Memories) ── */}
              {target.section === 'triage' && (
                <div className="wk-ed-triage">
                  <div className="wk-ed-triage__head">
                    <h2>{tr('待确认动态与口径裁决')}</h2>
                    <p>{tr('确认后的新口径与会议记忆会自动写入对应知识脉络或答辩真题库。')}</p>
                  </div>

                  {triageTotal === 0 ? (
                    <div className="wk-empty-box wk-empty-box--inset">
                      <RiCheckLine size={18} />
                      <div>{tr('当前没有待裁决的口径冲突或待入库会议记忆，项目知识已全部对齐。')}</div>
                    </div>
                  ) : (
                    <>
                      {project.conflicts.map((cf) => (
                        <div
                          key={cf.id}
                          data-conflict-id={cf.id}
                          className={`wk-conflict wk-conflict--hub ${
                            highlightedConflictId === cf.id ? 'is-cite-highlight' : ''
                          }`}
                        >
                          <div className="wk-conflict__head">
                            <span className="wk-conflict__title">
                              <RiErrorWarningLine size={14} />
                              <span>{tr('口径冲突：{0}', cf.topic)}</span>
                            </span>
                            <div className="wk-conflict__acts">
                              <button
                                type="button"
                                className="wk-btn wk-btn--sm wk-conflict-keep-btn"
                                disabled={isBusyHere}
                                onClick={() => onResolveConflict(cf.id, 'keep')}
                              >
                                {tr('保留旧口径')}
                              </button>
                              <button
                                type="button"
                                className="wk-btn wk-btn--primary wk-btn--sm"
                                disabled={isBusyHere}
                                onClick={() => onResolveConflict(cf.id, 'adopt')}
                              >
                                {tr('采纳新文档')}
                              </button>
                            </div>
                          </div>
                          <div className="wk-conflict__vs">
                            <div className="wk-conflict__box">
                              <strong>{tr('原口径：')}</strong>
                              {cf.existingClaim}
                              <small>{tr('来源：{0}', cf.existingSource)}</small>
                            </div>
                            <div className="wk-conflict__box">
                              <strong>{tr('新导入口径：')}</strong>
                              {cf.incomingClaim}
                              <small>{tr('来源：{0}', cf.incomingSource)}</small>
                            </div>
                          </div>
                        </div>
                      ))}

                      {pendingMemoryMeetings.length > 0 && (
                        <ProjectMeetingsPane
                          project={project}
                          meetings={pendingMemoryMeetings}
                          recordingActive={recordingActive}
                          onStartRecording={onStartRecording}
                          onImportAudio={onImportAudio}
                          onOpenMeeting={onOpenMeeting}
                          onGoLive={onGoLive}
                        />
                      )}
                    </>
                  )}
                </div>
              )}

              {/* ── Section 3: Q&A Defense Bank ── */}
              {target.section === 'qa' && (
                <div className="wk-ed-qa">
                  <div className="wk-ed-qa__bar">
                    <div className="wk-drawer-search">
                      <RiSearchLine size={13} className="wk-drawer-search__icon" aria-hidden="true" />
                      <input
                        type="text"
                        className="wk-drawer-search__input"
                        aria-label={tr('搜索真题')}
                        value={qaQuery}
                        onChange={(e) => onQaQueryChange(e.target.value)}
                        placeholder={tr('搜索真题或关键词…')}
                      />
                      {qaQuery && (
                        <button
                          type="button"
                          className="wk-drawer-search__clear"
                          aria-label={tr('清除搜索')}
                          onClick={() => onQaQueryChange('')}
                        >
                          <RiCloseLine size={13} />
                        </button>
                      )}
                    </div>
                    <Tooltip title={tr('复制答辩真题库文件地址 (pages/qa-bank.md)')}>
                      <button
                        type="button"
                        className={`wk-qa-path-btn ${copiedPathKey === 'qa:file' ? 'is-copied' : ''}`}
                        onClick={() => onCopyWikiPath({ kind: 'qa' }, 'qa:file')}
                      >
                        {copiedPathKey === 'qa:file' ? <RiCheckLine size={13} /> : <RiFileCopyLine size={13} />}
                      </button>
                    </Tooltip>
                    <button
                      type="button"
                      className="wk-btn wk-btn--sm wk-btn--primary"
                      onClick={() => onOpenQaModal()}
                    >
                      <RiAddLine size={13} />
                      <span>{tr('新增真题')}</span>
                    </button>
                  </div>

                  {qaBadges.length > 0 && (
                    <div className="wk-ed-qa__tags">
                      <button
                        type="button"
                        className={`wk-subtab ${qaBadgeFilter === 'all' ? 'is-active' : ''}`}
                        onClick={() => onQaBadgeFilterChange('all')}
                      >
                        {tr('全部 {0}', project.qaItems.length)}
                      </button>
                      {qaBadges.map(([badge, count]) => (
                        <button
                          key={badge}
                          type="button"
                          className={`wk-subtab ${qaBadgeFilter === badge ? 'is-active' : ''}`}
                          onClick={() => onQaBadgeFilterChange(badge)}
                        >
                          {displayQaBadge(badge)} {count}
                        </button>
                      ))}
                    </div>
                  )}

                  {filteredQa.length === 0 ? (
                    <div className="wk-empty-box wk-empty-box--inset">
                      <RiChatQuoteLine size={18} />
                      <div>
                        {project.qaItems.length === 0
                          ? tr('还没有沉淀的答辩真题，可在对话后一键转存或手动录入。')
                          : tr('没有匹配的问题记录。')}
                      </div>
                    </div>
                  ) : (
                    <div className="wk-qa-stream">
                      {filteredQa.map((item) => (
                        <article
                          key={item.id}
                          data-qa-id={item.id}
                          className={`wk-qa-row ${
                            highlightedQaId === item.id ||
                            (target.section === 'qa' && target.qaId === item.id)
                              ? 'is-cite-highlight'
                              : ''
                          }`}
                        >
                          <div className="wk-qa-row__head">
                            <div className="wk-qa-row__meta">
                              <span className="wk-qa-badge">{displayQaBadge(item.badge)}</span>
                              <span className="wk-qa-hits">
                                {item.hits > 0 ? tr('实战 {0} 次', item.hits) : tr('待实战')}
                                {item.variants.length > 0 ? (' ' + tr('· {0} 种问法', item.variants.length + 1)) : ''}
                              </span>
                            </div>
                            <div className="wk-qa-row__ops">
                              <button
                                type="button"
                                className="wk-ghost-btn wk-ghost-btn--primary wk-qa-row__op"
                                onClick={() =>
                                  onAskInChat(
                                    tr('针对答辩真题「{0}」，请扮演严厉的客户或评委做一次二轮追问，并给出拆招话术。', item.question),
                                  )
                                }
                              >
                                <RiChat3Line size={12} />
                                <span>{tr('追问演练')}</span>
                              </button>
                              <button
                                type="button"
                                className="wk-ghost-btn wk-qa-row__op"
                                onClick={() => onOpenQaModal(item)}
                              >
                                <RiEditLine size={12} />
                                <span>{tr('编辑')}</span>
                              </button>
                              <Popconfirm
                                title={tr('删除这条答辩真题？')}
                                okText={tr('删除')}
                                cancelText={tr('取消')}
                                okButtonProps={{ danger: true }}
                                onConfirm={() => onDeleteQa(item.id)}
                              >
                                <button
                                  type="button"
                                  className="wk-ghost-btn wk-qa-row__op wk-qa-row__op--danger"
                                  aria-label={tr('删除真题')}
                                >
                                  <RiDeleteBinLine size={12} />
                                </button>
                              </Popconfirm>
                            </div>
                          </div>
                          <h3 className="wk-qa-q">{item.question}</h3>
                          {item.lead && <p className="wk-qa-lead-prose">{item.lead}</p>}
                          {item.items.length > 0 && (
                            <ul className="wk-qa-bullets">
                              {item.items.map((pt, idx) => (
                                <li key={idx}>{pt}</li>
                              ))}
                            </ul>
                          )}
                          {(item.variants.length > 0 || item.note || item.deckName) && (
                            <div className="wk-qa-foot">
                              <span>
                                {item.variants.length > 0
                                  ? tr('相似问法：{0}', item.variants.join(' / '))
                                  : item.deckName
                                    ? tr('来源：《{0}》', item.deckName)
                                    : ''}
                              </span>
                              {item.note && <span>{tr('提醒：{0}', item.note)}</span>}
                            </div>
                          )}
                        </article>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* ── Section 4: Raw Sources Library ── */}
              {target.section === 'raw' && (
                <div className="wk-ed-raw">
                  <div
                    className={`wk-drop-strip ${isDragOver ? 'is-drag' : ''} ${isBusyHere ? 'is-busy' : ''}`}
                  >
                    <div className="wk-drop-strip__row">
                      <div className="wk-drop-strip__copy">
                        {isBusyHere ? (
                          <RiLoader4Line size={14} className="spin" aria-hidden="true" />
                        ) : (
                          <RiUploadCloud2Line size={14} aria-hidden="true" />
                        )}
                        <span title={busy?.label}>
                          {isDragOver
                            ? dropLabel
                            : isBusyHere && busy
                              ? busy.label
                              : tr('拖入 PDF / Word / PPTX / Markdown 留档并增量编译')}
                        </span>
                      </div>
                      <div className="wk-drop-strip__acts">
                        {isBusyHere && busy?.total && busy.total > 0 ? (
                          <span className="wk-drop-strip__step">
                            {busy.current ?? 1} / {busy.total}
                          </span>
                        ) : (
                          <>
                            <button
                              type="button"
                              className="wk-ghost-btn"
                              disabled={isBusyHere}
                              onClick={onOpenNoteModal}
                            >
                              {tr('粘贴笔记')}
                            </button>
                            <button
                              type="button"
                              className="wk-ghost-btn wk-ghost-btn--primary"
                              disabled={isBusyHere}
                              onClick={onChooseFiles}
                            >
                              {tr('选择文件')}
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                    {isBusyHere && (
                      <div className="wk-drop-strip__track" role="progressbar" aria-label={tr('资料编译进度')}>
                        <div
                          className="wk-drop-strip__bar"
                          style={
                            busy?.total && busy.total > 0
                              ? {
                                  width: `${Math.max(
                                    18,
                                    Math.min(94, Math.round((((busy.current ?? 1) - 0.35) / busy.total) * 100)),
                                  )}%`,
                                }
                              : undefined
                          }
                        />
                      </div>
                    )}
                  </div>

                  {(project.rawSources.length >= 2 || rawQuery) && (
                    <div className="wk-drawer-search">
                      <RiSearchLine size={13} className="wk-drawer-search__icon" aria-hidden="true" />
                      <input
                        type="text"
                        className="wk-drawer-search__input"
                        aria-label={tr('搜索原始资料')}
                        value={rawQuery}
                        onChange={(e) => onRawQueryChange(e.target.value)}
                        placeholder={tr('筛选资料名称或摘要…')}
                      />
                      {rawQuery && (
                        <button
                          type="button"
                          className="wk-drawer-search__clear"
                          aria-label={tr('清除搜索')}
                          onClick={() => onRawQueryChange('')}
                        >
                          <RiCloseLine size={13} />
                        </button>
                      )}
                    </div>
                  )}

                  {filteredRawSources.length === 0 ? (
                    <div className="wk-empty-box wk-empty-box--inset">
                      <RiFileTextLine size={18} />
                      <div>
                        {project.rawSources.length === 0
                          ? tr('暂未导入任何原始资料，可直接拖入文件或点击上方「选择文件」。')
                          : tr('未找到与「{0}」匹配的资料', rawQuery.trim())}
                      </div>
                    </div>
                  ) : (
                    <div className="wk-raw-list">
                      {filteredRawSources.map((src) => (
                        <div
                          key={src.id}
                          data-raw-id={src.id}
                          className={`wk-raw-row ${loadingRawId === src.id ? 'is-loading' : ''} ${
                            highlightedRawId === src.id ? 'is-cite-highlight' : ''
                          }`}
                        >
                          <button
                            type="button"
                            className="wk-raw-row__hit"
                            aria-label={tr('预览 {0}', src.name)}
                            disabled={loadingRawId === src.id}
                            onClick={() => onOpenRawPreview(src.id)}
                          />
                          <span className="wk-raw-row__ico" aria-hidden="true">
                            {src.kind === 'session' ? (
                              <RiChatQuoteLine size={14} />
                            ) : src.kind === 'note' ? (
                              <RiStickyNoteAddLine size={14} />
                            ) : (
                              <RiFileTextLine size={14} />
                            )}
                          </span>
                          <div className="wk-raw-row__copy">
                            <div className="wk-raw-row__line1">
                              <div className="wk-raw-row__title-wrap">
                                <strong title={src.name}>{src.name}</strong>
                                {(src.version ?? 1) > 1 && (
                                  <Tooltip
                                    title={t(
                                      `第 ${src.version} 版 · 更新于 ${formatTimestamp(src.updatedAt || src.addedAt)}`,
                                      `Version ${src.version} · Updated ${formatTimestamp(src.updatedAt || src.addedAt)}`,
                                    )}
                                  >
                                    <span className="wk-raw-ver-pill">v{src.version}</span>
                                  </Tooltip>
                                )}
                              </div>
                              <div className="wk-raw-row__ops">
                                <Tooltip title={tr('复制该资料本地 Markdown 地址')}>
                                  <button
                                    type="button"
                                    className="wk-ghost-btn wk-raw-row__op"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      onCopyWikiPath({ kind: 'raw', sourceId: src.id }, `raw:${src.id}`);
                                    }}
                                  >
                                    {copiedPathKey === `raw:${src.id}` ? (
                                      <RiCheckLine size={12} />
                                    ) : (
                                      <RiFileCopyLine size={12} />
                                    )}
                                  </button>
                                </Tooltip>
                                <button
                                  type="button"
                                  className="wk-ghost-btn wk-raw-row__op"
                                  disabled={loadingRawId === src.id}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    onOpenRawPreview(src.id);
                                  }}
                                >
                                  {loadingRawId === src.id ? (
                                    <RiLoader4Line size={12} className="spin" />
                                  ) : (
                                    <RiEyeLine size={12} />
                                  )}
                                  <span>{tr('预览')}</span>
                                </button>
                                <Tooltip title={tr('移除记录')}>
                                  <button
                                    type="button"
                                    className="wk-ghost-btn wk-raw-row__op wk-raw-row__op--danger"
                                    aria-label={tr('移除记录')}
                                    disabled={checkingDeleteRawId === src.id}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      onRequestDeleteRaw(src);
                                    }}
                                  >
                                    {checkingDeleteRawId === src.id ? (
                                      <RiLoader4Line size={12} className="spin" />
                                    ) : (
                                      <RiDeleteBinLine size={12} />
                                    )}
                                  </button>
                                </Tooltip>
                              </div>
                            </div>
                            <div className="wk-raw-row__line2">
                              {src.summary && <span className="wk-raw-row__summary">{src.summary}</span>}
                              <span className="wk-raw-row__meta">
                                {(src.version ?? 1) > 1 && src.updatedAt
                                  ? t(
                                      `${src.chars.toLocaleString()} 字 · 更新于 ${formatShortDate(src.updatedAt)}`,
                                      `${src.chars.toLocaleString()} chars · Updated ${formatShortDate(src.updatedAt)}`,
                                    )
                                  : tr('{0} 字 · {1}', src.chars.toLocaleString(), formatShortDate(src.addedAt))}
                              </span>
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}

                  {project.logTail && (
                    <section className="wk-log-sec">
                      <div className="wk-log-sec__head">
                        <span className="wk-log-sec__title">{tr('最近演进日志')}</span>
                        <div className="wk-log-sec__acts">
                          <button
                            type="button"
                            className="wk-ghost-btn"
                            onClick={onOpenFinder}
                          >
                            <RiFolderOpenLine size={12} />
                            <span>{tr('本地目录')}</span>
                          </button>
                        </div>
                      </div>
                      <pre className="wk-log-pre wk-log-pre--flat">{project.logTail}</pre>
                    </section>
                  )}
                </div>
              )}

              {/* ── Section 5: Project-Linked Meetings ── */}
              {target.section === 'meetings' && (
                <ProjectMeetingsPane
                  project={project}
                  meetings={meetings}
                  recordingActive={recordingActive}
                  focusedMeetingId={target.meetingId}
                  onStartRecording={onStartRecording}
                  onImportAudio={onImportAudio}
                  onOpenMeeting={onOpenMeeting}
                  onGoLive={onGoLive}
                />
              )}

              {/* ── Section 6: Project Visual Assets ── */}
              {target.section === 'assets' && (
                <div className="wk-ed-sheet__assets-pane">
                  <AssetBrowser
                    mode="manage"
                    wikis={allWikis}
                    activeWikiId={project.id}
                    lockScope={{ scope: 'project', wikiId: project.id }}
                    highlightedAssetId={target.assetId ?? null}
                    searchShortcut={false}
                    persistState={false}
                    onUploadClick={(defaultKind) => {
                      setStagedAssetItems([]);
                      setAssetUploadDefaultKind(defaultKind ?? 'auto');
                      setAssetUploadOpen(true);
                    }}
                    onOpenStudioProject={
                      onOpenStudioProject
                        ? (studioId, wikiId) => {
                            onClose();
                            onOpenStudioProject(studioId, wikiId);
                          }
                        : undefined
                    }
                    onOpenFullLibrary={
                      onOpenGlobalAssets
                        ? () => {
                            onClose();
                            onOpenGlobalAssets(project.id);
                          }
                        : undefined
                    }
                  />
                  <AssetUploadModal
                    open={assetUploadOpen}
                    initialItems={stagedAssetItems}
                    wikis={allWikis}
                    defaultScope="project"
                    defaultWikiId={project.id}
                    defaultKind={assetUploadDefaultKind}
                    lockScope={{ scope: 'project', wikiId: project.id }}
                    onClose={() => {
                      setAssetUploadOpen(false);
                      setAssetUploadDefaultKind('auto');
                    }}
                  />
                </div>
              )}
              </ErrorBoundary>
            </div>
          </div>
        </div>
      </div>
    </div>
  );

  const historyModal = (
    <Modal
      rootClassName="wiki-portal-scope"
      open={Boolean(historyOpenSlug)}
      title={
        historyPageMeta
          ? t(`历史版本 · ${historyPageMeta.num} ${historyPageMeta.title}`, `Version History · ${historyPageMeta.num} ${historyPageMeta.title}`)
          : t('历史版本', 'Version History')
      }
      onCancel={() => !restoringSnapshot && setHistoryOpenSlug(null)}
      closable={!restoringSnapshot}
      maskClosable={!restoringSnapshot}
      keyboard={!restoringSnapshot}
      width={880}
      footer={
        snapshots.length > 0 && selectedSnapshotId
          ? [
              <span key="hint" className="wk-hist-footer-hint">
                {t('恢复前会自动备份当前版本，随时可再次撤回', 'Current content is auto-backed up before restoring.')}
              </span>,
              <Button key="close" onClick={() => setHistoryOpenSlug(null)} disabled={restoringSnapshot}>
                {tr('关闭')}
              </Button>,
              <Button
                key="restore"
                type="primary"
                icon={<RiArrowGoBackLine size={13.5} />}
                loading={restoringSnapshot}
                disabled={!snapshotDetail || snapshotDetailLoading}
                onClick={() => void handleRestoreSnapshot()}
              >
                {t('恢复此版本', 'Restore this version')}
              </Button>,
            ]
          : [
              <Button key="close" onClick={() => setHistoryOpenSlug(null)}>
                {tr('关闭')}
              </Button>,
            ]
      }
    >
      {snapshotsLoading ? (
        <div className="wk-hist-empty">
          <RiLoader4Line size={18} className="spin" />
          <span>{t('正在加载历史快照…', 'Loading version snapshots…')}</span>
        </div>
      ) : snapshots.length === 0 ? (
        <div className="wk-hist-empty">
          <RiHistoryLine size={20} />
          <div>
            {t(
              '该板块暂无历史快照。每次手动保存、AI 编译、冲突裁决或清理资料前，系统都会自动留存一份历史版本。',
              'No snapshots yet. A snapshot is automatically saved before every manual edit, AI compile, conflict resolution, or source purge.',
            )}
          </div>
        </div>
      ) : (
        <div className="wk-hist-modal">
          <div className="wk-hist-list" role="listbox" aria-label={t('历史快照列表', 'Snapshot versions')}>
            {snapshots.map((snap) => {
              const isSel = selectedSnapshotId === snap.id;
              const reasonInfo = describeSnapshotReason(snap.reason);
              return (
                <button
                  key={snap.id}
                  type="button"
                  role="option"
                  aria-selected={isSel}
                  className={`wk-hist-item ${isSel ? 'is-active' : ''}`}
                  onClick={() => {
                    if (historyOpenSlug && snap.id !== selectedSnapshotId) {
                      void loadSnapshotContent(project.id, historyOpenSlug, snap.id);
                    }
                  }}
                >
                  <div className="wk-hist-item__top">
                    <span className={`wk-hist-reason wk-hist-reason--${reasonInfo.tone}`}>
                      {reasonInfo.badge}
                    </span>
                    <span className="wk-hist-item__chars">
                      {snap.chars.toLocaleString()} {t('字', 'chars')}
                    </span>
                  </div>
                  <div className="wk-hist-item__time" title={formatTimestamp(snap.createdAt)}>
                    {formatRelativeTime(snap.createdAt)} · {formatTimestamp(snap.createdAt).slice(5)}
                  </div>
                  {reasonInfo.detail && (
                    <div className="wk-hist-item__detail" title={reasonInfo.detail}>
                      {reasonInfo.detail}
                    </div>
                  )}
                  {snap.preview && (
                    <p className="wk-hist-item__preview">{snap.preview}</p>
                  )}
                </button>
              );
            })}
          </div>

          <div className="wk-hist-preview">
            {snapshotDetailLoading ? (
              <div className="wk-hist-empty">
                <RiLoader4Line size={16} className="spin" />
                <span>{t('正在读取快照内容…', 'Loading snapshot content…')}</span>
              </div>
            ) : snapshotDetail ? (
              <>
                <div className="wk-hist-preview__bar">
                  <div className="wk-hist-preview__meta">
                    <strong>{formatTimestamp(snapshotDetail.snapshot.createdAt)}</strong>
                    <span>
                      {snapshotDetail.snapshot.chars.toLocaleString()} {t('字', 'chars')}
                    </span>
                    {describeSnapshotReason(snapshotDetail.snapshot.reason).detail && (
                      <span className="wk-hist-preview__src" title={describeSnapshotReason(snapshotDetail.snapshot.reason).detail}>
                        · {describeSnapshotReason(snapshotDetail.snapshot.reason).detail}
                      </span>
                    )}
                  </div>
                  <div className="wk-hist-preview__modes" role="group" aria-label={t('预览模式', 'Preview mode')}>
                    <button
                      type="button"
                      className={`wk-subtab ${snapshotViewMode === 'preview' ? 'is-active' : ''}`}
                      onClick={() => setSnapshotViewMode('preview')}
                    >
                      {t('完整预览', 'Preview')}
                    </button>
                    <button
                      type="button"
                      className={`wk-subtab ${snapshotViewMode === 'compare' ? 'is-active' : ''}`}
                      onClick={() => setSnapshotViewMode('compare')}
                    >
                      {t('与当前对比', 'Side-by-side')}
                    </button>
                  </div>
                </div>

                {snapshotViewMode === 'preview' ? (
                  <div className="wk-hist-preview__body">
                    <ChatText text={snapshotDetail.markdown} onClickSourceChip={onClickSourceChip} />
                  </div>
                ) : (
                  <div className="wk-hist-compare">
                    <div className="wk-hist-compare__col">
                      <div className="wk-hist-compare__col-head">
                        {t('历史快照', 'Snapshot')} ({snapshotDetail.snapshot.chars.toLocaleString()} {t('字', 'chars')})
                      </div>
                      <pre className="wk-hist-compare__pre">{snapshotDetail.markdown}</pre>
                    </div>
                    <div className="wk-hist-compare__col">
                      <div className="wk-hist-compare__col-head">
                        {t('当前版本', 'Current')} ({(historyPage?.markdown.length ?? 0).toLocaleString()} {t('字', 'chars')})
                      </div>
                      <pre className="wk-hist-compare__pre">{historyPage?.markdown ?? ''}</pre>
                    </div>
                  </div>
                )}
              </>
            ) : (
              <div className="wk-hist-empty">
                <span>{t('点击左侧任意历史快照查看完整内容', 'Select a snapshot on the left to inspect its contents')}</span>
              </div>
            )}
          </div>
        </div>
      )}
    </Modal>
  );

  const portalContainer =
    typeof document !== 'undefined' ? (document.querySelector('.app') ?? document.body) : null;
  return (
    <>
      {portalContainer ? createPortal(sheetContent, portalContainer) : sheetContent}
      {historyModal}
    </>
  );
});
