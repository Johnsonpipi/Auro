import { canonicalQaBadge, isWikiPagePlaceholder as isPlaceholder } from '../../electron/wiki-locale';
import { tr, uiLocale } from '../../electron/i18n';
import { useUiLocale } from '../shared/useUiLocale';
import {
  RiAddLine,
  RiArchiveLine,
  RiArrowDownSLine,
  RiArrowGoBackLine,
  RiArrowLeftLine,
  RiArrowRightLine,
  RiCheckboxMultipleLine,
  RiCheckLine,
  RiCloseLine,
  RiDeleteBinLine,
  RiEditLine,
  RiErrorWarningLine,
  RiFileCopyLine,
  RiFilePdf2Line,
  RiFilePpt2Line,
  RiFileTextLine,
  RiFolder3Line,
  RiFolderAddLine,
  RiFolderOpenLine,
  RiFolderTransferLine,
  RiInboxLine,
  RiInboxUnarchiveLine,
  RiLoader4Line,
  RiMicLine,
  RiMoreFill,
  RiPushpin2Line,
  RiRobot2Line,
  RiSearchLine,
  RiSettings3Line,
  RiSideBarLine,
  RiSlideshow2Line,
  RiSparkling2Line,
  RiStickyNoteAddLine,
  RiUploadCloud2Line,
  RiVoiceprintLine,
} from '@remixicon/react';
import { App as AntApp, Button, Dropdown, Input, Modal, Tooltip } from 'antd';
import { ApiKeyChip } from './shared/ApiKeyNotice';
import { OverviewSearch, SegmentedTabs, ViewToggle } from './shared/OverviewControls';
import { TopbarPageIcon } from './shared/TopbarPageIcon';
import { TopbarMiniButton } from './TopbarMiniButton';
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from 'react';
import { useFileDrop } from './shared/useFileDrop';
import { countProposalsByProject, mergeProjectProposals, type ProjectProposal } from '../../electron/project-proposals';
import type {
  DeckSummary,
  FactImpactHit,
  FactImpactReport,
  FactImpactTarget,
  FactSurface,
  LlmProfileView,
  LlmSettingsView,
  MeetingListItem,
  MeetingState,
  PrepState,
  StudioAgentSettingsView,
  StudioProjectSummary,
  StyleCatalog,
  WikiChatCitation,
  WikiChatMessage,
  WikiClusterSuggestion,
  WikiCompilerModelSelection,
  WikiDetail,
  WikiExtractQaResult,
  WikiFactLedger,
  WikiPageSlug,
  WikiPathTarget,
  WikiQaItem,
  WikiQaSimilarityMatch,
  WikiRawSource,
  WikiSourceCitationCount,
  WikiState,
  WikiSearchHit,
  WikiSummary,
} from '../../electron/types';
import { api } from '../api';
import { copyTextToClipboard } from '../shared/clipboard';
import { ErrorBoundary } from '../shared/ErrorBoundary';
import { hasBlockingOverlayOpen } from '../shared/overlayGuard';
import { formatShortcutLabel, isWindowsChrome } from '../shared/platform';
import { ProjectChatPane, type PendingWikiChatPrompt } from './projects/ProjectChatPane';
import { ProjectEditorialHome } from './projects/ProjectEditorialHome';
import { ProjectEditorialSheet } from './projects/ProjectEditorialSheet';
import { DEFAULT_PROJECT_ICON, PROJECT_ICON_OPTIONS, ProjectIcon, type ProjectIconId } from './projects/ProjectIcon';
import { ProjectMemoryRail, type EditorialSheetTarget } from './projects/ProjectMemoryRail';
import {
  folderOf,
  ProposalCard,
  ProposalThumb,
  useInView,
} from './projects/ProjectProposalsPane';
import { ProjectSpaceCard } from './projects/ProjectSpaceCard';
import { formatRelativeTime } from './studio/StudioHub';
import {
  clearWikiPersistence,
  getSession,
  oneOf,
  PERSIST_KEYS,
  SESSION_KEYS,
  setSession,
  studioHubDraftKey,
  usePersistedState,
  useSessionState,
  writeLocal,
} from './statePersist';
import './studio/studio-tokens.css';
import './shared/chat-shared.css';
import './wiki.css';

const WIKI_MEMORY_RAIL_OPEN_KEY = 'auro.wiki.memoryRailOpen';

function readSavedMemoryRailOpen(): boolean {
  try {
    const raw = localStorage.getItem(WIKI_MEMORY_RAIL_OPEN_KEY);
    if (raw === '1') return true;
    if (raw === '0') return false;
  } catch {
    /* ignore storage errors */
  }
  return typeof window === 'undefined' ? true : window.innerWidth >= 1024;
}

type OverviewTab = 'spaces' | 'inbox' | 'all';
type SpaceFilter = 'all' | 'pinned';
type OverviewViewMode = 'grid' | 'list';
type ProposalSourceFilter = 'all' | 'studio' | 'ppt' | 'pdf';

const OVERVIEW_TABS = ['spaces', 'inbox', 'all'] as const satisfies readonly OverviewTab[];
const SPACE_FILTERS = ['all', 'pinned'] as const satisfies readonly SpaceFilter[];
const OVERVIEW_VIEW_MODES = ['grid', 'list'] as const satisfies readonly OverviewViewMode[];
const isOverviewTab = oneOf(OVERVIEW_TABS);
const isSpaceFilter = oneOf(SPACE_FILTERS);
const isOverviewViewMode = oneOf(OVERVIEW_VIEW_MODES);

interface WikiOverviewPrefs {
  overviewTab: OverviewTab;
  spaceFilter: SpaceFilter;
  showArchived: boolean;
  viewMode?: OverviewViewMode;
}

interface WikiOverviewFilters {
  propSourceFilter: ProposalSourceFilter;
  propProjectFilter: string;
  propQuery: string;
}

interface WikiDrawerFilters {
  pageFilter: 'all' | WikiPageSlug;
  qaBadgeFilter: string;
  qaQuery: string;
}

const DEFAULT_WIKI_OVERVIEW_PREFS: WikiOverviewPrefs = {
  overviewTab: 'spaces',
  spaceFilter: 'all',
  showArchived: false,
  viewMode: 'grid',
};

const DEFAULT_WIKI_OVERVIEW_FILTERS: WikiOverviewFilters = {
  propSourceFilter: 'all',
  propProjectFilter: 'all',
  propQuery: '',
};

const DEFAULT_WIKI_DRAWER_FILTERS: WikiDrawerFilters = {
  pageFilter: 'all',
  qaBadgeFilter: 'all',
  qaQuery: '',
};

function isWikiOverviewPrefs(v: unknown): v is WikiOverviewPrefs {
  if (typeof v !== 'object' || v === null) return false;
  const obj = v as Record<string, unknown>;
  return (
    isOverviewTab(obj.overviewTab) &&
    isSpaceFilter(obj.spaceFilter) &&
    typeof obj.showArchived === 'boolean' &&
    (obj.viewMode === undefined || isOverviewViewMode(obj.viewMode))
  );
}

interface Props {
  wikiState: WikiState;
  searchTarget?: WikiSearchHit | null;
  onSearchHandled?(): void;
  wikisLoaded?: boolean;
  decks: DeckSummary[] | null;
  apiKeySource: PrepState['settings']['apiKeySource'];
  llmModel?: string;
  llmSettings?: LlmSettingsView;
  llmProfiles?: LlmProfileView[];
  activeLlmProfileId?: string;
  studioAgent?: StudioAgentSettingsView;
  wikiCompilerModel?: WikiCompilerModelSelection | null;
  studioProjects: StudioProjectSummary[];
  studioCatalogs: StyleCatalog[];
  studioRunning: boolean;
  studioHasKey: boolean;
  prepRunning: boolean;
  inShow?: boolean;
  sidebarCollapsed?: boolean;
  createTrigger?: number;
  newPptRequest?: { projectId: string; seq: number } | null;
  onConsumeNewPptRequest?(seq: number): void;
  onGoLive(): void;
  onOpenSettings(): void;
  onOpenStudio(): void;
  onOpenStudioForProject?(projectId: string, initialPrompt?: string): void;
  onOpenStudioProject(studioId: string, fromProjectId: string | null): void;
  onOpenStudioProjectAtSlide?(
    studioId: string,
    fromProjectId: string | null,
    opts?: { slideIndex?: number; surface?: FactSurface; editPrompt?: string },
  ): void;
  onOpenAssetLibrary?(wikiId?: string | null, assetId?: string): void;
  onStartedStudioFromProject(projectId: string, studioId: string): void;
  onDropFile(filePath: string, targetProjectId?: string | null): void;
  onRedesignPptx(sourcePath: string): void;
  onOpenDeck(deckId: string): void;
  onOpenDeckAtSlide?(deckId: string, opts?: { slideIndex?: number; editPrompt?: string }): void;
  onStartDeckShow(sourcePath: string): void;
  onImportDeckInProject(projectId: string | null): void;
  onDeleteDeck(deck: DeckSummary): void;
  onRefreshLists(): void;
  onCollapseMini?(): void;
  onEditDirtyChange?(dirty: boolean): void;
}

const RAW_PREVIEW_LIMIT = 40_000;
const EMPTY_PROJECT_PROPOSALS: ProjectProposal[] = [];
const UNDO_TOAST_DURATION_MS = 8_000;

interface ProposalMoveSnapshot {
  key: string;
  title: string;
  studioId?: string;
  deckId?: string;
  prevStudioWikiId: string | null;
  prevDeckWikiId: string | null;
}

interface MoveUndoState {
  id: number;
  summary: string;
  tone: 'success' | 'warning';
  snapshots: ProposalMoveSnapshot[];
  createdProjectIds: string[];
  restoreTab?: OverviewTab;
}

const t = (zh: string, en: string) => (uiLocale() === 'en' ? en : zh);

function sameWikiMeetingState(a: MeetingState | null, b: MeetingState | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (Boolean(a.recording) !== Boolean(b.recording)) return false;
  const am = a.meetings ?? [];
  const bm = b.meetings ?? [];
  if (am.length !== bm.length) return false;
  for (let i = 0; i < am.length; i += 1) {
    const x = am[i];
    const y = bm[i];
    if (
      x.id !== y.id ||
      x.title !== y.title ||
      x.mode !== y.mode ||
      x.status !== y.status ||
      x.projectId !== y.projectId ||
      x.deckName !== y.deckName ||
      x.startedAt !== y.startedAt ||
      x.durationMs !== y.durationMs ||
      x.hasAudio !== y.hasAudio ||
      x.segmentCount !== y.segmentCount ||
      x.pendingMemoryCount !== y.pendingMemoryCount ||
      x.committedMemoryCount !== y.committedMemoryCount ||
      x.error !== y.error ||
      x.updatedAt !== y.updatedAt
    ) {
      return false;
    }
  }
  return true;
}

const LazyInboxMiniThumb = memo(function LazyInboxMiniThumb({
  proposal,
}: {
  proposal: ProjectProposal;
}) {
  useUiLocale();
  const hostRef = useRef<HTMLDivElement>(null);
  const inView = useInView(hostRef, '160px 0px');
  return (
    <div ref={hostRef} className="wk-inbox-mini__thumb">
      <ProposalThumb proposal={proposal} inView={inView} compact />
    </div>
  );
});

function isLocalOpenAiUrl(url?: string): boolean {
  if (!url) return false;
  return /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(:\d+)?(\/|$)/i.test(url.trim());
}

function formatShortDateTime(iso: string): string {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '';
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  return `${mm}/${dd} ${hh}:${min}`;
}

function proposalSourceLabel(sourceKind: ProjectProposal['sourceKind']): string {
  return sourceKind === 'studio' ? tr('创作坊') : sourceKind === 'pdf' ? 'PDF' : 'PPTX';
}

function buildDuplicateSuffixMap(proposals: ReadonlyArray<ProjectProposal>): Map<string, string> {
  const groups = new Map<string, ProjectProposal[]>();
  for (const p of proposals) {
    const norm = p.title.trim().toLowerCase();
    const list = groups.get(norm);
    if (list) list.push(p);
    else groups.set(norm, [p]);
  }
  const suffixes = new Map<string, string>();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const hasMixedSources = new Set(group.map((p) => p.sourceKind)).size > 1;
    const relCounts = new Map<string, number>();
    for (const p of group) {
      const rel = formatRelativeTime(p.updatedAt);
      relCounts.set(rel, (relCounts.get(rel) ?? 0) + 1);
    }
    for (const p of group) {
      const rel = formatRelativeTime(p.updatedAt);
      const timeCollides = (relCounts.get(rel) ?? 0) > 1;
      const timeLabel = timeCollides ? formatShortDateTime(p.updatedAt) || rel : rel;
      const folderHint = !hasMixedSources && timeCollides && p.deck?.sourcePath ? folderOf(p.deck.sourcePath) : '';
      const parts: string[] = [];
      if (hasMixedSources) parts.push(proposalSourceLabel(p.sourceKind));
      if (timeLabel) parts.push(timeLabel);
      if (folderHint) parts.push(folderHint);
      if (parts.length > 0) suffixes.set(p.key, parts.join(' · '));
    }
  }
  return suffixes;
}

function suggestCommonProjectName(proposals: ReadonlyArray<ProjectProposal>): string {
  const titles = proposals.map((p) => p.title.trim()).filter(Boolean);
  if (titles.length === 0) return '';
  if (titles.length === 1) return titles[0].slice(0, 24);
  let prefix = titles[0];
  for (let i = 1; i < titles.length && prefix.length > 0; i++) {
    const cur = titles[i];
    let k = 0;
    const maxLen = Math.min(prefix.length, cur.length);
    while (k < maxLen && prefix[k] === cur[k]) k++;
    prefix = prefix.slice(0, k);
  }
  const cleaned = prefix.replace(/[\s\-_·—–:：/\\(（【\[]+$/u, '').trim();
  return cleaned.length >= 4 ? cleaned.slice(0, 32) : '';
}

function useDebouncedValue<T>(value: T, delayMs: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    if (!value) {
      setDebounced(value);
      return;
    }
    const timer = window.setTimeout(() => setDebounced(value), delayMs);
    return () => window.clearTimeout(timer);
  }, [value, delayMs]);
  return debounced;
}

function cleanWikiError(err: unknown): string {
  return String(err instanceof Error ? err.message : err).replace(/^Error invoking remote method '[^']+': (\w*Error: )?/, '');
}

export function WikiPage({
  wikiState,
  searchTarget,
  onSearchHandled,
  wikisLoaded = false,
  decks,
  apiKeySource,
  llmModel,
  llmSettings,
  llmProfiles,
  activeLlmProfileId,
  studioAgent,
  wikiCompilerModel = null,
  studioProjects,
  studioCatalogs,
  studioRunning,
  studioHasKey,
  prepRunning,
  inShow,
  sidebarCollapsed = false,
  createTrigger = 0,
  newPptRequest = null,
  onConsumeNewPptRequest,
  onGoLive,
  onOpenSettings,
  onOpenStudio,
  onOpenStudioForProject,
  onOpenStudioProject,
  onOpenStudioProjectAtSlide,
  onOpenAssetLibrary,
  onStartedStudioFromProject,
  onDropFile,
  onRedesignPptx,
  onOpenDeck,
  onOpenDeckAtSlide,
  onStartDeckShow,
  onImportDeckInProject,
  onDeleteDeck,
  onRefreshLists,
  onCollapseMini,
  onEditDirtyChange,
}: Props) {
  useUiLocale();
  const { message, modal } = AntApp.useApp();
  const { wikis, activeWiki, busy } = wikiState;

  // ── Level 1 State (Project Spaces / Uncategorized Inbox / All Decks) ──
  const [overviewPrefs, setOverviewPrefs] = usePersistedState<WikiOverviewPrefs>(
    PERSIST_KEYS.wikiOverviewPrefs,
    DEFAULT_WIKI_OVERVIEW_PREFS,
    { validate: isWikiOverviewPrefs },
  );
  const { overviewTab, spaceFilter, showArchived } = overviewPrefs;
  const overviewViewMode: OverviewViewMode = overviewPrefs.viewMode ?? 'grid';
  const setOverviewTab = useCallback(
    (next: OverviewTab) => {
      setOverviewPrefs((cur) => (cur.overviewTab === next ? cur : { ...cur, overviewTab: next }));
    },
    [setOverviewPrefs],
  );
  const setOverviewViewMode = useCallback(
    (next: OverviewViewMode) => {
      setOverviewPrefs((cur) => ((cur.viewMode ?? 'grid') === next ? cur : { ...cur, viewMode: next }));
    },
    [setOverviewPrefs],
  );
  const setSpaceFilter = useCallback(
    (next: SpaceFilter) => {
      setOverviewPrefs((cur) => (cur.spaceFilter === next ? cur : { ...cur, spaceFilter: next }));
    },
    [setOverviewPrefs],
  );
  const setShowArchived = useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      setOverviewPrefs((cur) => {
        const val = typeof next === 'function' ? next(cur.showArchived) : next;
        return val === cur.showArchived ? cur : { ...cur, showArchived: val };
      });
    },
    [setOverviewPrefs],
  );

  const [overviewFilters, setOverviewFilters] = useSessionState<WikiOverviewFilters>(
    SESSION_KEYS.wikiOverviewFilters,
    DEFAULT_WIKI_OVERVIEW_FILTERS,
  );
  const { propSourceFilter, propProjectFilter, propQuery } = overviewFilters;
  const setPropSourceFilter = useCallback(
    (next: ProposalSourceFilter) => {
      setOverviewFilters((cur) => (cur.propSourceFilter === next ? cur : { ...cur, propSourceFilter: next }));
    },
    [setOverviewFilters],
  );
  const setPropProjectFilter = useCallback(
    (next: string) => {
      setOverviewFilters((cur) => (cur.propProjectFilter === next ? cur : { ...cur, propProjectFilter: next }));
    },
    [setOverviewFilters],
  );
  const setPropQuery = useCallback(
    (next: string) => {
      setOverviewFilters((cur) => (cur.propQuery === next ? cur : { ...cur, propQuery: next }));
    },
    [setOverviewFilters],
  );
  const debouncedPropQuery = useDebouncedValue(propQuery, 150);
  const [projFilterOpen, setProjFilterOpen] = useState(false);

  // AI Smart Grouping, Manual Inbox Batch Categorization, Undo Toast & Same-Screen Shelf Drag State
  const [clusterLoading, setClusterLoading] = useState(false);
  const [clusterApplying, setClusterApplying] = useState(false);
  const [clusterSuggestions, setClusterSuggestions] = useState<WikiClusterSuggestion[] | null>(null);
  const [checkedClusterIds, setCheckedClusterIds] = useState<Set<string>>(() => new Set());
  const [clusterNameOverrides, setClusterNameOverrides] = useState<Record<string, string>>({});
  const [editingClusterId, setEditingClusterId] = useState<string | null>(null);
  const [promotingKey, setPromotingKey] = useState<string | null>(null);
  const [inboxShelfExpanded, setInboxShelfExpanded] = useState(false);
  const [draggingProposalKey, setDraggingProposalKey] = useState<string | null>(null);
  const [dragOverProjectId, setDragOverProjectId] = useState<string | null>(null);

  const [selectedProposalKeys, setSelectedProposalKeys] = useState<Set<string>>(() => new Set());
  const [inboxBatchMode, setInboxBatchMode] = useState(false);
  const [inboxBatchBusy, setInboxBatchBusy] = useState<'assign' | 'merge' | null>(null);
  const inboxBatchBusyRef = useRef(false);
  const [batchAssignMenuOpen, setBatchAssignMenuOpen] = useState(false);

  const [mergeModalOpen, setMergeModalOpen] = useState(false);
  const [mergeName, setMergeName] = useState('');
  const [mergeDesc, setMergeDesc] = useState('');
  const [mergeIcon, setMergeIcon] = useState<ProjectIconId>(DEFAULT_PROJECT_ICON);
  const [mergeSubmitting, setMergeSubmitting] = useState(false);
  const mergeSubmittingRef = useRef(false);

  const [undoToast, setUndoToast] = useState<MoveUndoState | null>(null);
  const [undoing, setUndoing] = useState(false);
  const undoingRef = useRef(false);
  const undoSeqRef = useRef(0);
  const undoTimerRef = useRef<number | null>(null);
  const undoRemainingRef = useRef<number>(UNDO_TOAST_DURATION_MS);
  const undoStartedAtRef = useRef<number>(0);

  // Project-linked meetings subscription (shares MeetingSession data with 会议助手)
  // Ignore high-frequency speaking/live-recording ticks; only update when fields used by WikiPage change.
  const [meetingState, setMeetingState] = useState<MeetingState | null>(null);
  useEffect(() => {
    let cancelled = false;
    let gotPush = false;
    const applyMeeting = (next: MeetingState | null) => {
      setMeetingState((prev) => (sameWikiMeetingState(prev, next) ? prev : next));
    };
    const off =
      typeof api.onMeetingState === 'function'
        ? api.onMeetingState((next) => {
            gotPush = true;
            if (!cancelled) applyMeeting(next);
          })
        : () => {};
    if (typeof api.getMeetingState === 'function') {
      api
        .getMeetingState()
        .then((initial) => {
          if (!cancelled && !gotPush) applyMeeting(initial);
        })
        .catch(() => {
          /* meeting service optional in isolated render tests */
        });
    }
    return () => {
      cancelled = true;
      off();
    };
  }, []);

  // ── Level 2 State (Editorial Space: Centered Home / Focused Chat + Right Quiet Memory Rail + Editorial Sheet) ──
  const activeWikiIdRef = useRef<string | null>(activeWiki?.id ?? null);
  activeWikiIdRef.current = activeWiki?.id ?? null;

  const [stageMode, setStageMode] = useState<'home' | 'chat'>('home');
  const [sheetTarget, setSheetTarget] = useState<EditorialSheetTarget | null>(null);
  const [memoryRailOpen, setMemoryRailOpen] = useState<boolean>(readSavedMemoryRailOpen);
  const [pendingChatPrompt, setPendingChatPrompt] = useState<PendingWikiChatPrompt | null>(null);
  const chatPromptSeqRef = useRef(0);
  const startChatReqSeqRef = useRef(0);

  const initialDrawerFilters = activeWiki?.id
    ? getSession<WikiDrawerFilters>(
        `${SESSION_KEYS.wikiDrawerFiltersPrefix}:${activeWiki.id}`,
        DEFAULT_WIKI_DRAWER_FILTERS,
      )
    : DEFAULT_WIKI_DRAWER_FILTERS;
  const normalizeBadgeFilter = (value: string) => (value === 'all' ? 'all' : canonicalQaBadge(value));
  const [qaBadgeFilter, setQaBadgeFilterRaw] = useState<string>(() =>
    normalizeBadgeFilter(initialDrawerFilters.qaBadgeFilter),
  );
  const [qaQuery, setQaQueryRaw] = useState(initialDrawerFilters.qaQuery);
  const drawerFiltersRef = useRef<WikiDrawerFilters>({
    ...initialDrawerFilters,
    qaBadgeFilter: normalizeBadgeFilter(initialDrawerFilters.qaBadgeFilter),
  });
  drawerFiltersRef.current = { pageFilter: 'all', qaBadgeFilter, qaQuery };

  const persistDrawerFilters = useCallback((next: WikiDrawerFilters, forWikiId?: string) => {
    const id = forWikiId ?? activeWikiIdRef.current;
    if (id) {
      setSession<WikiDrawerFilters>(`${SESSION_KEYS.wikiDrawerFiltersPrefix}:${id}`, next);
    }
  }, []);

  const setQaBadgeFilter = useCallback(
    (next: string) => {
      const normalized = next === 'all' ? 'all' : canonicalQaBadge(next);
      setQaBadgeFilterRaw(normalized);
      const updated: WikiDrawerFilters = { ...drawerFiltersRef.current, qaBadgeFilter: normalized };
      drawerFiltersRef.current = updated;
      persistDrawerFilters(updated);
    },
    [persistDrawerFilters],
  );
  const setQaQuery = useCallback(
    (next: string) => {
      setQaQueryRaw(next);
      const updated: WikiDrawerFilters = { ...drawerFiltersRef.current, qaQuery: next };
      drawerFiltersRef.current = updated;
      persistDrawerFilters(updated);
    },
    [persistDrawerFilters],
  );

  const [editingSlug, setEditingSlug] = useState<WikiPageSlug | null>(null);
  const [editDraft, setEditDraft] = useState('');
  const [editInitialDraft, setEditInitialDraft] = useState('');
  const [editBaseMarkdown, setEditBaseMarkdown] = useState<string | null>(null);
  const [savingEdit, setSavingEdit] = useState(false);

  const isWikiEditDirty = editingSlug !== null && editDraft !== editInitialDraft;
  useEffect(() => {
    onEditDirtyChange?.(isWikiEditDirty);
    return () => {
      onEditDirtyChange?.(false);
    };
  }, [isWikiEditDirty, onEditDirtyChange]);

  const confirmDiscardWikiEdit = useCallback(
    (go: () => void) => {
      if (!isWikiEditDirty) {
        go();
        return;
      }
      modal.confirm({
        title: tr('放弃未保存的知识库修改？'),
        content: tr('当前正文编辑尚未保存，离开后修改内容将会丢失。'),
        okText: tr('放弃并离开'),
        okButtonProps: { danger: true },
        cancelText: tr('继续编辑'),
        onOk: () => {
          setEditingSlug(null);
          setEditBaseMarkdown(null);
          setEditInitialDraft('');
          go();
        },
      });
    },
    [isWikiEditDirty, modal],
  );

  const debouncedQaQuery = useDebouncedValue(qaQuery, 150);
  const [rawQuery, setRawQuery] = useState('');
  const debouncedRawQuery = useDebouncedValue(rawQuery, 150);
  const [qaModalOpen, setQaModalOpen] = useState(false);
  const [qaTargetProjectId, setQaTargetProjectId] = useState<string | null>(null);
  const [qaEditId, setQaEditId] = useState<string | undefined>(undefined);
  const [qaBadge, setQaBadge] = useState(tr('答辩真题'));
  const [qaQuestion, setQaQuestion] = useState('');
  const [qaLead, setQaLead] = useState('');
  const [qaItemsText, setQaItemsText] = useState('');
  const [qaNote, setQaNote] = useState('');
  const [qaVariantsText, setQaVariantsText] = useState('');
  const [qaSourceChatMsgId, setQaSourceChatMsgId] = useState<string | null>(null);
  const [qaSimilarMatches, setQaSimilarMatches] = useState<WikiQaSimilarityMatch[]>([]);
  const [savingQa, setSavingQa] = useState(false);
  const savingQaRef = useRef(false);

  const [highlightedQaId, setHighlightedQaId] = useState<string | null>(null);
  const [highlightedConflictId, setHighlightedConflictId] = useState<string | null>(null);
  const citeHighlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [metaModalOpen, setMetaModalOpen] = useState(false);
  const [metaEditId, setMetaEditId] = useState<string | null>(null);
  const [metaName, setMetaName] = useState('');
  const [metaDesc, setMetaDesc] = useState('');
  const [metaIcon, setMetaIcon] = useState<ProjectIconId>(DEFAULT_PROJECT_ICON);
  const [savingMeta, setSavingMeta] = useState(false);
  const savingMetaRef = useRef(false);

  const [noteModalOpen, setNoteModalOpen] = useState(false);
  const [noteTitle, setNoteTitle] = useState('');
  const [noteBody, setNoteBody] = useState('');
  const [savingNote, setSavingNote] = useState(false);
  const savingNoteRef = useRef(false);

  const [rawPreview, setRawPreview] = useState<{ wikiId: string; sourceId: string; name: string; content: string } | null>(null);
  const [rawPreviewLocator, setRawPreviewLocator] = useState<string | null>(null);
  const [rawPreviewExpanded, setRawPreviewExpanded] = useState(false);
  const [loadingRawId, setLoadingRawId] = useState<string | null>(null);
  const rawPreviewPreRef = useRef<HTMLPreElement>(null);

  // ── Delete-with-Purge Raw Source Modal State ──
  const [checkingDeleteRawId, setCheckingDeleteRawId] = useState<string | null>(null);
  const [deleteRawModal, setDeleteRawModal] = useState<{
    wikiId: string;
    source: WikiRawSource;
    counts: WikiSourceCitationCount;
  } | null>(null);
  const [deletingRawMode, setDeletingRawMode] = useState<'keep' | 'purge' | null>(null);
  const deleteCheckSeqRef = useRef(0);
  const deletingRawRef = useRef(false);

  // ── Structured Fact Ledger & Change-Impact Alert State ──
  const [factLedger, setFactLedger] = useState<WikiFactLedger | null>(null);
  const [factLedgerLoading, setFactLedgerLoading] = useState(false);
  const ledgerReqSeqRef = useRef(0);

  const [fetchedImpact, setFetchedImpact] = useState<{ wikiId: string; report: FactImpactReport | null } | null>(null);
  const [impactExpanded, setImpactExpanded] = useState(false);
  const [dismissingImpact, setDismissingImpact] = useState(false);
  const [refreshingImpact, setRefreshingImpact] = useState(false);
  const impactReqSeqRef = useRef(0);
  const dismissingImpactRef = useRef(false);
  const refreshingImpactRef = useRef(false);

  const mountedRef = useRef(true);
  const rawReqSeqRef = useRef(0);
  const openReqSeqRef = useRef(0);
  const sessionOpenSeqRef = useRef(0);
  const savingEditRef = useRef(false);
  const overwriteConfirmOpenRef = useRef(false);
  const [copiedPathKey, setCopiedPathKey] = useState<string | null>(null);
  const copyPathTimerRef = useRef<number | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      rawReqSeqRef.current += 1;
      openReqSeqRef.current += 1;
      sessionOpenSeqRef.current += 1;
      startChatReqSeqRef.current += 1;
      deleteCheckSeqRef.current += 1;
      ledgerReqSeqRef.current += 1;
      impactReqSeqRef.current += 1;
      savingEditRef.current = false;
      deletingRawRef.current = false;
      dismissingImpactRef.current = false;
      refreshingImpactRef.current = false;
      overwriteConfirmOpenRef.current = false;
      if (copyPathTimerRef.current !== null) {
        window.clearTimeout(copyPathTimerRef.current);
      }
      if (undoTimerRef.current !== null) {
        window.clearTimeout(undoTimerRef.current);
      }
    };
  }, []);

  const flashCopiedPathKey = useCallback((feedbackKey?: string) => {
    if (!feedbackKey) return;
    setCopiedPathKey(feedbackKey);
    if (copyPathTimerRef.current !== null) {
      window.clearTimeout(copyPathTimerRef.current);
    }
    copyPathTimerRef.current = window.setTimeout(() => {
      setCopiedPathKey((prev) => (prev === feedbackKey ? null : prev));
      copyPathTimerRef.current = null;
    }, 1800);
  }, []);

  const handleCopyWikiPath = useCallback(
    async (wikiId: string, target: WikiPathTarget, feedbackKey?: string) => {
      try {
        const resolved = await api.wikiGetPath(wikiId, target);
        if (!resolved?.path) {
          message.warning(tr('未找到对应的本地知识库文件路径'));
          return;
        }
        await copyTextToClipboard(resolved.path);
        flashCopiedPathKey(feedbackKey);
        const displayPath =
          resolved.path.length > 64 ? `…${resolved.path.slice(-60)}` : resolved.path;
        message.success(tr('已复制{0}地址：{1}', resolved.label, displayPath));
      } catch (err) {
        message.error(cleanWikiError(err));
      }
    },
    [flashCopiedPathKey, message],
  );

  const handleCopyAgentGuide = useCallback(
    async (wikiId: string, feedbackKey?: string) => {
      try {
        const info = await api.wikiGetAgentAccess(wikiId);
        if (!info?.agentPrompt) {
          message.warning(tr('未找到对应的知识库目录'));
          return;
        }
        await copyTextToClipboard(info.agentPrompt);
        flashCopiedPathKey(feedbackKey);
        message.success(tr('已复制外部 Agent 读取指引（含目录与全部 Markdown 文件路径）'));
      } catch (err) {
        message.error(cleanWikiError(err));
      }
    },
    [flashCopiedPathKey, message],
  );

  const runWikiAction = useCallback(
    async (task: () => Promise<unknown>) => {
      try {
        await task();
      } catch (err) {
        message.error(cleanWikiError(err));
      }
    },
    [message],
  );

  const allProposals = useMemo(
    () => mergeProjectProposals(studioProjects, decks ?? [], wikis),
    [uiLocale(), studioProjects, decks, wikis],
  );
  const proposalByKey = useMemo(() => new Map(allProposals.map((p) => [p.key, p])), [allProposals]);
  const proposalsByProject = useMemo(() => {
    const map = new Map<string, ProjectProposal[]>();
    for (const p of allProposals) {
      if (!p.projectId) continue;
      const list = map.get(p.projectId);
      if (list) list.push(p);
      else map.set(p.projectId, [p]);
    }
    return map;
  }, [allProposals]);
  const proposalCounts = useMemo(() => countProposalsByProject(allProposals), [allProposals]);
  const projectById = useMemo(() => new Map(wikis.map((w) => [w.id, w])), [wikis]);

  const activeProjects = useMemo(() => wikis.filter((w) => !w.archived), [wikis]);
  const activeProjectById = useMemo(() => new Map(activeProjects.map((w) => [w.id, w])), [activeProjects]);
  const archivedProjects = useMemo(() => wikis.filter((w) => w.archived), [wikis]);
  const uncategorizedProposals = useMemo(
    () => allProposals.filter((p) => p.projectId === null),
    [allProposals],
  );

  const meetingsByProject = useMemo(() => {
    const map = new Map<string, MeetingListItem[]>();
    for (const m of meetingState?.meetings ?? []) {
      if (!m.projectId) continue;
      const list = map.get(m.projectId);
      if (list) list.push(m);
      else map.set(m.projectId, [m]);
    }
    return map;
  }, [meetingState?.meetings]);

  const pendingMemoriesByProject = useMemo(() => {
    const map = new Map<string, number>();
    for (const [pid, list] of meetingsByProject.entries()) {
      const sum = list.reduce((acc, m) => acc + (m.pendingMemoryCount || 0), 0);
      if (sum > 0) map.set(pid, sum);
    }
    return map;
  }, [meetingsByProject]);

  const activeProjectProposals = useMemo(
    () => (activeWiki ? proposalsByProject.get(activeWiki.id) ?? EMPTY_PROJECT_PROPOSALS : EMPTY_PROJECT_PROPOSALS),
    [activeWiki, proposalsByProject],
  );

  const activeProjectMeetings = useMemo(
    () => (activeWiki ? meetingsByProject.get(activeWiki.id) ?? [] : []),
    [activeWiki, meetingsByProject],
  );

  const activeProjectPendingMemories = useMemo(
    () => (activeWiki ? pendingMemoriesByProject.get(activeWiki.id) ?? 0 : 0),
    [activeWiki, pendingMemoriesByProject],
  );

  // Auto-reset pinned filter ONLY after wikis hydrate and no pinned projects remain
  useEffect(() => {
    if (!wikisLoaded) return;
    if (spaceFilter === 'pinned' && !activeProjects.some((w) => w.pinned)) {
      setSpaceFilter('all');
    }
  }, [wikisLoaded, spaceFilter, activeProjects, setSpaceFilter]);

  // Filtered project spaces on Level 1 `spaces` tab
  const filteredProjects = useMemo(() => {
    const q = debouncedPropQuery.trim().toLowerCase();
    return activeProjects.filter((w) => {
      if (spaceFilter === 'pinned' && !w.pinned) return false;
      if (!q) return true;
      const decksInProj = proposalsByProject.get(w.id) ?? EMPTY_PROJECT_PROPOSALS;
      return (
        w.name.toLowerCase().includes(q) ||
        w.description.toLowerCase().includes(q) ||
        decksInProj.some((d) => d.title.toLowerCase().includes(q))
      );
    });
  }, [activeProjects, spaceFilter, debouncedPropQuery, proposalsByProject]);

  // Filtered uncategorized proposals on Level 1 `inbox` tab
  const filteredUncategorized = useMemo(() => {
    const q = debouncedPropQuery.trim().toLowerCase();
    if (!q) return uncategorizedProposals;
    return uncategorizedProposals.filter(
      (p) => p.title.toLowerCase().includes(q) || (p.deck?.sourcePath ?? '').toLowerCase().includes(q),
    );
  }, [uncategorizedProposals, debouncedPropQuery]);

  // Source counts across all proposals for the "全部文稿" tab
  const sourceCounts = useMemo(() => {
    const counts = { studio: 0, ppt: 0, pdf: 0 };
    for (const p of allProposals) counts[p.sourceKind] += 1;
    return counts;
  }, [allProposals]);

  const activeSourceKinds = useMemo(
    () => (['studio', 'ppt', 'pdf'] as const).filter((k) => sourceCounts[k] > 0),
    [sourceCounts],
  );

  useEffect(() => {
    if (!wikisLoaded || decks === null) return;
    if (propSourceFilter !== 'all' && sourceCounts[propSourceFilter] === 0) {
      setPropSourceFilter('all');
    }
  }, [wikisLoaded, decks, propSourceFilter, sourceCounts, setPropSourceFilter]);

  useEffect(() => {
    if (!wikisLoaded) return;
    if (
      propProjectFilter !== 'all' &&
      propProjectFilter !== '__uncategorized__' &&
      !activeProjectById.has(propProjectFilter)
    ) {
      setPropProjectFilter('all');
    }
  }, [wikisLoaded, propProjectFilter, activeProjectById, setPropProjectFilter]);

  const filteredAllProposals = useMemo(() => {
    const q = debouncedPropQuery.trim().toLowerCase();
    return allProposals.filter((p) => {
      if (propSourceFilter !== 'all' && p.sourceKind !== propSourceFilter) return false;
      if (propProjectFilter === '__uncategorized__' && p.projectId !== null) return false;
      if (
        propProjectFilter !== 'all' &&
        propProjectFilter !== '__uncategorized__' &&
        p.projectId !== propProjectFilter
      ) {
        return false;
      }
      if (!q) return true;
      const projName = p.projectId ? (projectById.get(p.projectId)?.name ?? '').toLowerCase() : '';
      return (
        p.title.toLowerCase().includes(q) ||
        projName.includes(q) ||
        (p.deck?.sourcePath ?? '').toLowerCase().includes(q)
      );
    });
  }, [allProposals, propSourceFilter, propProjectFilter, debouncedPropQuery, projectById]);

  const hasClusterAiConfig = useMemo(() => {
    if (apiKeySource !== 'none' || studioHasKey) return true;
    if (wikiCompilerModel) {
      if (wikiCompilerModel.engine === 'codex-cli' && studioAgent?.codexDetected) return true;
      if (wikiCompilerModel.engine === 'claude-cli' && studioAgent?.claudeDetected) return true;
      if (wikiCompilerModel.engine === 'antigravity-cli' && studioAgent?.agyDetected) return true;
      if (wikiCompilerModel.engine === 'builtin' && wikiCompilerModel.profileId) {
        const prof = llmProfiles?.find((p) => p.id === wikiCompilerModel.profileId);
        if (
          prof &&
          (prof.keySource !== 'none' ||
            (prof.provider === 'openai' && isLocalOpenAiUrl(prof.baseUrl)))
        ) {
          return true;
        }
      }
    }
    if (llmSettings?.provider === 'openai' && isLocalOpenAiUrl(llmSettings.baseUrl)) return true;
    if (
      llmProfiles?.some(
        (p) =>
          p.keySource !== 'none' ||
          (p.provider === 'openai' && isLocalOpenAiUrl(p.baseUrl)),
      )
    ) {
      return true;
    }
    return false;
  }, [apiKeySource, studioHasKey, wikiCompilerModel, studioAgent, llmSettings, llmProfiles]);

  const inboxDuplicateSuffixes = useMemo(
    () => buildDuplicateSuffixMap(uncategorizedProposals),
    [uiLocale(), uncategorizedProposals],
  );

  const allDuplicateSuffixes = useMemo(
    () => buildDuplicateSuffixMap(allProposals),
    [uiLocale(), allProposals],
  );

  // Clear stale cluster suggestions if inbox empties
  useEffect(() => {
    if (uncategorizedProposals.length === 0 && clusterSuggestions) {
      setClusterSuggestions(null);
      setCheckedClusterIds(new Set());
      setClusterNameOverrides({});
      setEditingClusterId(null);
    }
  }, [uncategorizedProposals.length, clusterSuggestions]);

  // Auto-clear inbox multi-selection when switching tabs or opening a project detail
  useEffect(() => {
    if (overviewTab !== 'inbox' || activeWiki) {
      setSelectedProposalKeys((prev) => (prev.size === 0 ? prev : new Set()));
      setInboxBatchMode(false);
      setBatchAssignMenuOpen(false);
      setMergeModalOpen(false);
    }
  }, [overviewTab, activeWiki]);

  // Prune disappeared uncategorized proposals from selection automatically
  useEffect(() => {
    const validKeys = new Set(uncategorizedProposals.map((p) => p.key));
    setSelectedProposalKeys((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set<string>();
      for (const k of prev) {
        if (validKeys.has(k)) next.add(k);
        else changed = true;
      }
      return changed ? next : prev;
    });
    if (uncategorizedProposals.length === 0) {
      setInboxBatchMode(false);
      setBatchAssignMenuOpen(false);
    }
  }, [uncategorizedProposals]);

  const isInboxSelecting = overviewTab === 'inbox' && !activeWiki && (inboxBatchMode || selectedProposalKeys.size > 0);

  // Escape exits inbox batch selection when no modal/popup is open above it
  useEffect(() => {
    if (!isInboxSelecting || mergeModalOpen || metaModalOpen || batchAssignMenuOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
      if (hasBlockingOverlayOpen()) return;
      e.preventDefault();
      setSelectedProposalKeys(new Set());
      setInboxBatchMode(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isInboxSelecting, mergeModalOpen, metaModalOpen, batchAssignMenuOpen]);

  const clearUndoTimer = useCallback(() => {
    if (undoTimerRef.current !== null) {
      window.clearTimeout(undoTimerRef.current);
      undoTimerRef.current = null;
    }
  }, []);

  const scheduleUndoDismiss = useCallback(
    (toastId: number, delayMs: number) => {
      clearUndoTimer();
      undoRemainingRef.current = delayMs;
      undoStartedAtRef.current = Date.now();
      undoTimerRef.current = window.setTimeout(() => {
        undoTimerRef.current = null;
        if (!mountedRef.current) return;
        setUndoToast((cur) => (cur && cur.id === toastId ? null : cur));
      }, delayMs);
    },
    [clearUndoTimer],
  );

  const dismissUndoToast = useCallback(() => {
    clearUndoTimer();
    setUndoToast(null);
  }, [clearUndoTimer]);

  const showMoveUndoToast = useCallback(
    (payload: Omit<MoveUndoState, 'id'>) => {
      const id = ++undoSeqRef.current;
      setUndoToast({ id, ...payload });
      scheduleUndoDismiss(id, UNDO_TOAST_DURATION_MS);
    },
    [scheduleUndoDismiss],
  );

  const handlePauseUndoTimer = useCallback(() => {
    if (!undoToast || undoingRef.current) return;
    if (undoTimerRef.current !== null) {
      const elapsed = Date.now() - undoStartedAtRef.current;
      undoRemainingRef.current = Math.max(2000, undoRemainingRef.current - elapsed);
      clearUndoTimer();
    }
  }, [clearUndoTimer, undoToast]);

  const handleResumeUndoTimer = useCallback(() => {
    if (!undoToast || undoingRef.current) return;
    scheduleUndoDismiss(undoToast.id, undoRemainingRef.current);
  }, [scheduleUndoDismiss, undoToast]);

  const assignSingleProposal = useCallback(
    async (
      prop: ProjectProposal,
      targetProjectId: string | null,
    ): Promise<{ ok: boolean; snapshot: ProposalMoveSnapshot }> => {
      const snapshot: ProposalMoveSnapshot = {
        key: prop.key,
        title: prop.title,
        studioId: prop.studio?.id,
        deckId: prop.deck?.id,
        prevStudioWikiId: prop.studio?.wikiId ?? null,
        prevDeckWikiId: prop.deck?.wikiId ?? null,
      };
      let ok = false;
      if (prop.studio) {
        ok = await api.studioAssignProjectWiki(prop.studio.id, targetProjectId);
        if (ok && prop.deck && prop.deck.id !== prop.studio.linkedDeckId) {
          await api.assignDeckWiki(prop.deck.id, targetProjectId).catch(() => false);
        }
      } else if (prop.deck) {
        ok = await api.assignDeckWiki(prop.deck.id, targetProjectId);
      }
      return { ok, snapshot };
    },
    [],
  );

  const handleUndoMove = useCallback(async () => {
    if (!undoToast || undoingRef.current) return;
    const activeUndo = undoToast;
    undoingRef.current = true;
    setUndoing(true);
    clearUndoTimer();
    try {
      let restoredCount = 0;
      for (const snap of activeUndo.snapshots) {
        let restored = false;
        if (snap.studioId) {
          const ok = await api.studioAssignProjectWiki(snap.studioId, snap.prevStudioWikiId).catch(() => false);
          if (ok) restored = true;
        }
        if (snap.deckId) {
          const ok = await api.assignDeckWiki(snap.deckId, snap.prevDeckWikiId).catch(() => false);
          if (ok) restored = true;
        }
        if (restored) restoredCount += 1;
      }
      for (const createdId of activeUndo.createdProjectIds) {
        await api.wikiDelete(createdId).catch(() => false);
        clearWikiPersistence(createdId);
      }
      onRefreshLists();
      if (activeUndo.restoreTab) {
        setOverviewTab(activeUndo.restoreTab);
      }
      if (mountedRef.current) {
        setUndoToast((cur) => (cur && cur.id === activeUndo.id ? null : cur));
        message.success(
          uiLocale() === 'en'
            ? `Undid move and restored ${restoredCount} deck${restoredCount === 1 ? '' : 's'}.`
            : `已撤销操作，恢复 ${restoredCount} 份文稿`,
        );
      }
    } catch (err) {
      if (mountedRef.current) {
        message.error(cleanWikiError(err));
      }
    } finally {
      undoingRef.current = false;
      if (mountedRef.current) {
        setUndoing(false);
      }
    }
  }, [clearUndoTimer, message, onRefreshLists, setOverviewTab, undoToast]);

  const handleAssignProposalToProject = useCallback(
    async (proposal: ProjectProposal, targetProjectId: string) => {
      if (proposal.projectId === targetProjectId) return;
      try {
        const { ok, snapshot } = await assignSingleProposal(proposal, targetProjectId);
        onRefreshLists();
        if (!ok) {
          message.warning(tr('「{0}」正在生成中或已不存在，暂无法更改项目归属', proposal.title));
          return;
        }
        const targetName = projectById.get(targetProjectId)?.name;
        const summary = targetName
          ? tr('已将「{0}」归入项目「{1}」', proposal.title, targetName)
          : tr('已更新项目归属');
        showMoveUndoToast({
          summary,
          tone: 'success',
          snapshots: [snapshot],
          createdProjectIds: [],
        });
      } catch (err) {
        message.error(cleanWikiError(err));
      }
    },
    [assignSingleProposal, message, onRefreshLists, projectById, showMoveUndoToast],
  );

  const handlePromoteProposalToProject = useCallback(
    async (proposal: ProjectProposal) => {
      if (promotingKey) return;
      setPromotingKey(proposal.key);
      const prevTab = overviewTab;
      try {
        const projectName = proposal.title.trim().slice(0, 22) || tr('新项目空间');
        const created = await api.wikiCreate({
          name: projectName,
          description: tr('由文稿「{0}」升格创建的项目空间。', proposal.title),
          open: false,
        });
        const { ok, snapshot } = await assignSingleProposal(proposal, created.id);
        onRefreshLists();
        setOverviewTab('spaces');
        if (ok) {
          showMoveUndoToast({
            summary: tr('已创建项目空间「{0}」并归入文稿', created.name),
            tone: 'success',
            snapshots: [snapshot],
            createdProjectIds: [created.id],
            restoreTab: prevTab,
          });
        } else {
          showMoveUndoToast({
            summary: tr('已创建项目空间「{0}」，但「{1}」正在生成中，暂未能归入', created.name, proposal.title),
            tone: 'warning',
            snapshots: [],
            createdProjectIds: [created.id],
            restoreTab: prevTab,
          });
        }
      } catch (err) {
        message.error(cleanWikiError(err));
      } finally {
        setPromotingKey(null);
      }
    },
    [assignSingleProposal, message, onRefreshLists, overviewTab, promotingKey, setOverviewTab, showMoveUndoToast],
  );

  const selectedInboxProposals = useMemo(
    () => uncategorizedProposals.filter((p) => selectedProposalKeys.has(p.key)),
    [uncategorizedProposals, selectedProposalKeys],
  );

  const allFilteredInboxSelected = useMemo(
    () =>
      filteredUncategorized.length > 0 &&
      filteredUncategorized.every((p) => selectedProposalKeys.has(p.key)),
    [filteredUncategorized, selectedProposalKeys],
  );

  const handleToggleSelectProposal = useCallback((proposal: ProjectProposal) => {
    setSelectedProposalKeys((prev) => {
      const next = new Set(prev);
      if (next.has(proposal.key)) next.delete(proposal.key);
      else next.add(proposal.key);
      return next;
    });
  }, []);

  const handleToggleSelectAllInbox = useCallback(() => {
    if (filteredUncategorized.length === 0) return;
    setSelectedProposalKeys((prev) => {
      const next = new Set(prev);
      if (allFilteredInboxSelected) {
        for (const p of filteredUncategorized) next.delete(p.key);
      } else {
        for (const p of filteredUncategorized) next.add(p.key);
      }
      return next;
    });
  }, [allFilteredInboxSelected, filteredUncategorized]);

  const handleClearInboxSelection = useCallback(() => {
    setSelectedProposalKeys(new Set());
  }, []);

  const handleExitInboxBatch = useCallback(() => {
    setSelectedProposalKeys(new Set());
    setInboxBatchMode(false);
    setBatchAssignMenuOpen(false);
  }, []);

  const handleBatchAssignToProject = useCallback(
    async (targetProjectId: string) => {
      if (inboxBatchBusyRef.current || selectedInboxProposals.length === 0) return;
      const targets = [...selectedInboxProposals];
      const targetName = projectById.get(targetProjectId)?.name ?? tr('项目空间');
      inboxBatchBusyRef.current = true;
      setInboxBatchBusy('assign');
      setBatchAssignMenuOpen(false);
      const movedSnapshots: ProposalMoveSnapshot[] = [];
      let skippedCount = 0;
      try {
        for (const prop of targets) {
          const { ok, snapshot } = await assignSingleProposal(prop, targetProjectId);
          if (ok) movedSnapshots.push(snapshot);
          else skippedCount += 1;
        }
        onRefreshLists();
        setSelectedProposalKeys(new Set());
        setInboxBatchMode(false);
        if (movedSnapshots.length === 0) {
          message.warning(
            uiLocale() === 'en'
              ? `${skippedCount} deck${skippedCount === 1 ? '' : 's'} could not be moved while generating.`
              : `${skippedCount} 份文稿正在生成中，暂未能归入项目`,
          );
        } else {
          const summary =
            skippedCount > 0
              ? uiLocale() === 'en'
                ? `Moved ${movedSnapshots.length} deck${movedSnapshots.length === 1 ? '' : 's'} to “${targetName}” (${skippedCount} skipped)`
                : `已将 ${movedSnapshots.length} 份文稿归入「${targetName}」（${skippedCount} 份生成中已跳过）`
              : uiLocale() === 'en'
                ? `Moved ${movedSnapshots.length} deck${movedSnapshots.length === 1 ? '' : 's'} to “${targetName}”`
                : `已将 ${movedSnapshots.length} 份文稿归入「${targetName}」`;
          showMoveUndoToast({
            summary,
            tone: skippedCount > 0 ? 'warning' : 'success',
            snapshots: movedSnapshots,
            createdProjectIds: [],
          });
        }
      } catch (err) {
        message.error(cleanWikiError(err));
      } finally {
        inboxBatchBusyRef.current = false;
        if (mountedRef.current) setInboxBatchBusy(null);
      }
    },
    [assignSingleProposal, message, onRefreshLists, projectById, selectedInboxProposals, showMoveUndoToast],
  );

  const openMergeModal = useCallback(() => {
    if (selectedInboxProposals.length === 0 || inboxBatchBusyRef.current) return;
    setMergeName(suggestCommonProjectName(selectedInboxProposals));
    setMergeDesc('');
    setMergeIcon(DEFAULT_PROJECT_ICON);
    setMergeModalOpen(true);
  }, [selectedInboxProposals]);

  const handleConfirmMergeCreate = useCallback(async () => {
    if (mergeSubmittingRef.current || inboxBatchBusyRef.current) return;
    const name = mergeName.trim();
    if (!name) {
      message.warning(tr('请输入项目名称'));
      return;
    }
    const targets = [...selectedInboxProposals];
    if (targets.length === 0) {
      setMergeModalOpen(false);
      return;
    }
    mergeSubmittingRef.current = true;
    inboxBatchBusyRef.current = true;
    setMergeSubmitting(true);
    setInboxBatchBusy('merge');
    try {
      const created = await api.wikiCreate({
        name,
        description: mergeDesc.trim(),
        icon: mergeIcon,
        open: false,
      });
      const movedSnapshots: ProposalMoveSnapshot[] = [];
      let skippedCount = 0;
      for (const prop of targets) {
        const { ok, snapshot } = await assignSingleProposal(prop, created.id);
        if (ok) movedSnapshots.push(snapshot);
        else skippedCount += 1;
      }
      onRefreshLists();
      if (mountedRef.current) {
        setMergeModalOpen(false);
        setSelectedProposalKeys(new Set());
        setInboxBatchMode(false);
        const summary =
          skippedCount > 0
            ? uiLocale() === 'en'
              ? `Created “${created.name}” and moved ${movedSnapshots.length} deck${movedSnapshots.length === 1 ? '' : 's'} (${skippedCount} skipped)`
              : `已新建项目「${created.name}」并归入 ${movedSnapshots.length} 份文稿（${skippedCount} 份生成中已跳过）`
            : uiLocale() === 'en'
              ? `Created “${created.name}” and moved ${movedSnapshots.length} deck${movedSnapshots.length === 1 ? '' : 's'}`
              : `已新建项目「${created.name}」并归入 ${movedSnapshots.length} 份文稿`;
        showMoveUndoToast({
          summary,
          tone: skippedCount > 0 ? 'warning' : 'success',
          snapshots: movedSnapshots,
          createdProjectIds: [created.id],
        });
      }
    } catch (err) {
      if (mountedRef.current) message.error(cleanWikiError(err));
    } finally {
      mergeSubmittingRef.current = false;
      inboxBatchBusyRef.current = false;
      if (mountedRef.current) {
        setMergeSubmitting(false);
        setInboxBatchBusy(null);
      }
    }
  }, [
    assignSingleProposal,
    mergeDesc,
    mergeIcon,
    mergeName,
    message,
    onRefreshLists,
    selectedInboxProposals,
    showMoveUndoToast,
  ]);

  const handleRequestClusters = useCallback(async () => {
    if (clusterLoading || uncategorizedProposals.length === 0) return;
    if (!hasClusterAiConfig) {
      message.warning(
        t(
          '请先在设置中配置模型 API Key 或 CLI 通道，再使用 AI 智能分组',
          'Configure an API key or CLI engine in Settings before using AI smart grouping.',
        ),
      );
      onOpenSettings();
      return;
    }
    setClusterLoading(true);
    try {
      const payload = uncategorizedProposals.map((p) => ({
        key: p.key,
        title: p.title,
        sourceKind: p.sourceKind,
        slideCount: p.slideCount,
      }));
      const suggestions = await api.wikiSuggestClusters(payload);
      if (!mountedRef.current) return;
      if (suggestions.length === 0) {
        message.info(tr('当前未归类文稿主题较分散，建议直接点击单张卡片手动归入或转为新项目'));
        setClusterSuggestions(null);
        setCheckedClusterIds(new Set());
        setClusterNameOverrides({});
        setEditingClusterId(null);
      } else {
        setClusterSuggestions(suggestions);
        setCheckedClusterIds(new Set(suggestions.map((c) => c.id)));
        setClusterNameOverrides({});
        setEditingClusterId(null);
      }
    } catch (err) {
      if (mountedRef.current) message.error(cleanWikiError(err));
    } finally {
      if (mountedRef.current) setClusterLoading(false);
    }
  }, [clusterLoading, hasClusterAiConfig, message, onOpenSettings, uncategorizedProposals]);

  const visibleClusterSuggestions = useMemo(() => {
    if (!clusterSuggestions || clusterSuggestions.length === 0) return [];
    return clusterSuggestions
      .map((cl) => ({
        ...cl,
        proposalKeys: cl.proposalKeys.filter((key) => {
          const prop = proposalByKey.get(key);
          return Boolean(prop && prop.projectId === null);
        }),
      }))
      .filter((cl) => cl.proposalKeys.length > 0);
  }, [clusterSuggestions, proposalByKey]);

  const selectedClusterSuggestions = useMemo(
    () => visibleClusterSuggestions.filter((cl) => checkedClusterIds.has(cl.id)),
    [visibleClusterSuggestions, checkedClusterIds],
  );

  const selectedClusterDocCount = useMemo(
    () => selectedClusterSuggestions.reduce((s, c) => s + c.proposalKeys.length, 0),
    [selectedClusterSuggestions],
  );

  const handleToggleCluster = useCallback((clusterId: string) => {
    setCheckedClusterIds((prev) => {
      const next = new Set(prev);
      if (next.has(clusterId)) next.delete(clusterId);
      else next.add(clusterId);
      return next;
    });
  }, []);

  const handleToggleAllClusters = useCallback(() => {
    setCheckedClusterIds((prev) => {
      const allSelected =
        visibleClusterSuggestions.length > 0 &&
        visibleClusterSuggestions.every((cl) => prev.has(cl.id));
      if (allSelected) return new Set();
      return new Set(visibleClusterSuggestions.map((cl) => cl.id));
    });
  }, [visibleClusterSuggestions]);

  const handleDismissClusters = useCallback(() => {
    setClusterSuggestions(null);
    setCheckedClusterIds(new Set());
    setClusterNameOverrides({});
    setEditingClusterId(null);
  }, []);

  const handleApplyClusters = useCallback(async () => {
    if (selectedClusterSuggestions.length === 0 || clusterApplying) return;
    setClusterApplying(true);
    const prevTab = overviewTab;
    let createdCount = 0;
    let assignedCount = 0;
    let skippedCount = 0;
    const movedSnapshots: ProposalMoveSnapshot[] = [];
    const createdProjectIds: string[] = [];
    const appliedClusterIds = new Set<string>();
    const appliedProposalKeys = new Set<string>();
    try {
      for (const cl of selectedClusterSuggestions) {
        const validProps = cl.proposalKeys
          .map((key) => proposalByKey.get(key))
          .filter((prop): prop is ProjectProposal => Boolean(prop && prop.projectId === null));
        if (validProps.length === 0) continue;

        appliedClusterIds.add(cl.id);
        let targetId = cl.targetProjectId;
        if (cl.action === 'create' || !targetId) {
          const finalName = (clusterNameOverrides[cl.id] ?? cl.projectName).trim() || cl.projectName;
          const created = await api.wikiCreate({
            name: finalName,
            description: cl.description,
            open: false,
          });
          targetId = created.id;
          createdProjectIds.push(created.id);
          createdCount += 1;
        }
        for (const prop of validProps) {
          if (!targetId) continue;
          const { ok, snapshot } = await assignSingleProposal(prop, targetId);
          if (ok) {
            assignedCount += 1;
            movedSnapshots.push(snapshot);
            appliedProposalKeys.add(prop.key);
          } else {
            skippedCount += 1;
          }
        }
      }
      onRefreshLists();
      if (!mountedRef.current) return;
      setEditingClusterId(null);
      setSelectedProposalKeys((prev) => {
        if (prev.size === 0) return prev;
        const next = new Set(prev);
        for (const k of appliedProposalKeys) next.delete(k);
        return next;
      });

      const remainingClusters = visibleClusterSuggestions.filter((cl) => !appliedClusterIds.has(cl.id));
      if (remainingClusters.length === 0) {
        setClusterSuggestions(null);
        setCheckedClusterIds(new Set());
        setClusterNameOverrides({});
      } else {
        setClusterSuggestions(remainingClusters);
        setCheckedClusterIds(new Set(remainingClusters.map((c) => c.id)));
      }

      const willEmptyInbox = uncategorizedProposals.length - assignedCount <= 0;
      const switchedToSpaces = remainingClusters.length === 0 && (prevTab === 'spaces' || willEmptyInbox);
      if (switchedToSpaces && prevTab !== 'spaces') {
        setOverviewTab('spaces');
      }

      let summary: string;
      let tone: 'success' | 'warning' = 'success';
      if (skippedCount > 0 && assignedCount === 0) {
        tone = 'warning';
        summary =
          createdCount > 0
            ? tr('已新建 {0} 个项目空间，但 {1} 份文稿正在生成中，未能归档', createdCount, skippedCount)
            : tr('{0} 份文稿正在生成中，未能完成归档', skippedCount);
      } else if (skippedCount > 0) {
        tone = 'warning';
        summary =
          createdCount > 0
            ? tr('智能整理部分完成：新建 {0} 个项目空间、归档 {1} 份文稿，另有 {2} 份正在生成中已跳过', createdCount, assignedCount, skippedCount)
            : tr('智能整理部分完成：归档 {0} 份文稿，另有 {1} 份正在生成中已跳过', assignedCount, skippedCount);
      } else {
        summary =
          createdCount > 0
            ? tr('已完成智能整理：新建 {0} 个项目空间并归档 {1} 份文稿', createdCount, assignedCount)
            : tr('已完成智能整理：归档 {0} 份文稿', assignedCount);
      }

      if (movedSnapshots.length > 0 || createdProjectIds.length > 0) {
        showMoveUndoToast({
          summary,
          tone,
          snapshots: movedSnapshots,
          createdProjectIds,
          restoreTab: switchedToSpaces ? prevTab : undefined,
        });
      } else {
        message.warning(summary);
      }
    } catch (err) {
      if (mountedRef.current) message.error(cleanWikiError(err));
    } finally {
      if (mountedRef.current) setClusterApplying(false);
    }
  }, [
    assignSingleProposal,
    clusterApplying,
    clusterNameOverrides,
    message,
    onRefreshLists,
    overviewTab,
    proposalByKey,
    selectedClusterSuggestions,
    setOverviewTab,
    showMoveUndoToast,
    uncategorizedProposals.length,
    visibleClusterSuggestions,
  ]);

  const { dragCount: overviewDragging, dropProps: overviewDropProps } = useFileDrop({
    target: 'deck',
    disabled: prepRunning || Boolean(activeWiki),
    onFiles({ paths }) {
      if (paths.length > 1) message.info(tr('每次导入一份演示文稿，已选择第一份'));
      onDropFile(paths[0], null);
    },
  });

  // Reset Editorial Space stage & restore per-project sheet filters when switching projects
  const prevActiveIdRef = useRef<string | null>(activeWiki?.id ?? null);
  const pendingStageModeRef = useRef<{ id: string; mode: 'home' | 'chat' } | null>(null);
  const pendingSheetTargetRef = useRef<{ id: string; target: EditorialSheetTarget | null } | null>(null);
  useEffect(() => {
    const nextId = activeWiki?.id ?? null;
    if (nextId !== prevActiveIdRef.current) {
      startChatReqSeqRef.current += 1;
      sessionOpenSeqRef.current += 1;
      rawReqSeqRef.current += 1;
      setRawPreview(null);
      setRawPreviewExpanded(false);
      setLoadingRawId(null);
      setRawPreviewLocator(null);
      setPendingChatPrompt(null);
      deleteCheckSeqRef.current += 1;
      setCheckingDeleteRawId(null);
      setDeleteRawModal(null);
      setDeletingRawMode(null);
      setFactLedger(null);
      setFetchedImpact(null);
      setImpactExpanded(false);
    }
    if (nextId && nextId !== prevActiveIdRef.current) {
      const explicitStage =
        pendingStageModeRef.current?.id === nextId ? pendingStageModeRef.current.mode : 'home';
      pendingStageModeRef.current = null;
      const explicitSheet =
        pendingSheetTargetRef.current?.id === nextId ? pendingSheetTargetRef.current.target : null;
      pendingSheetTargetRef.current = null;

      setStageMode(explicitStage);
      setSheetTarget(explicitSheet);

      const restoredFilters = getSession<WikiDrawerFilters>(
        `${SESSION_KEYS.wikiDrawerFiltersPrefix}:${nextId}`,
        DEFAULT_WIKI_DRAWER_FILTERS,
      );
      const normalizedBadge =
        restoredFilters.qaBadgeFilter === 'all' ? 'all' : canonicalQaBadge(restoredFilters.qaBadgeFilter);
      drawerFiltersRef.current = { ...restoredFilters, qaBadgeFilter: normalizedBadge };
      setQaBadgeFilterRaw(normalizedBadge);
      setQaQueryRaw(restoredFilters.qaQuery);
      setRawQuery('');

      setEditingSlug(null);
      setEditBaseMarkdown(null);
      setEditInitialDraft('');
    }
    prevActiveIdRef.current = nextId;
  }, [activeWiki?.id]);

  const openCreateModal = useCallback(() => {
    confirmDiscardWikiEdit(() => {
      setMetaEditId(null);
      setMetaName('');
      setMetaDesc('');
      setMetaIcon(DEFAULT_PROJECT_ICON);
      setMetaModalOpen(true);
    });
  }, [confirmDiscardWikiEdit]);

  // Open create-project modal when triggered from Sidebar "+"
  const prevCreateTriggerRef = useRef(createTrigger);
  useEffect(() => {
    if (createTrigger > prevCreateTriggerRef.current) {
      prevCreateTriggerRef.current = createTrigger;
      openCreateModal();
    }
  }, [createTrigger, openCreateModal]);

  const openEditMetaModal = useCallback((w: WikiSummary | WikiDetail) => {
    setMetaEditId(w.id);
    setMetaName(w.name);
    setMetaDesc(w.description);
    setMetaIcon((w.icon as ProjectIconId) || DEFAULT_PROJECT_ICON);
    setMetaModalOpen(true);
  }, []);

  const submitMeta = async () => {
    if (savingMetaRef.current) return;
    const name = metaName.trim();
    if (!name) {
      message.warning(tr('请输入项目名称'));
      return;
    }
    savingMetaRef.current = true;
    setSavingMeta(true);
    try {
      if (metaEditId) {
        await api.wikiUpdateMeta(metaEditId, { name, description: metaDesc.trim(), icon: metaIcon });
      } else {
        await api.wikiCreate({ name, description: metaDesc.trim(), icon: metaIcon });
        setStageMode('home');
        setSheetTarget(null);
      }
      setMetaModalOpen(false);
    } catch (err) {
      message.error(cleanWikiError(err));
    } finally {
      savingMetaRef.current = false;
      setSavingMeta(false);
    }
  };

  const toggleMemoryRail = useCallback(() => {
    setMemoryRailOpen((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(WIKI_MEMORY_RAIL_OPEN_KEY, next ? '1' : '0');
      } catch {
        /* ignore */
      }
      return next;
    });
  }, []);

  // ⌘J / Ctrl+J shortcut inside Level 2 toggles the right quiet Project Memory Rail
  useEffect(() => {
    if (!activeWiki) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== 'j') return;
      if (hasBlockingOverlayOpen()) return;
      e.preventDefault();
      toggleMemoryRail();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeWiki, toggleMemoryRail]);

  const jumpToStudioNewPpt = useCallback(
    (projectId: string, initialPrompt?: string) => {
      if (onOpenStudioForProject) {
        onOpenStudioForProject(projectId, initialPrompt);
      } else {
        writeLocal(PERSIST_KEYS.studioHubWikiId, projectId);
        setSession(SESSION_KEYS.studioHubMode, 'deck');
        if (initialPrompt && initialPrompt.trim()) {
          setSession(studioHubDraftKey(projectId), { prompt: initialPrompt.trim(), attachments: [] });
        }
        onOpenStudio();
      }
    },
    [onOpenStudio, onOpenStudioForProject],
  );

  const openProjectDetail = useCallback(
    (id: string, opts?: { openChat?: boolean; sheet?: EditorialSheetTarget }) => {
      const switchingAway = activeWikiIdRef.current !== id;
      const proceed = async () => {
        const seq = ++openReqSeqRef.current;
        startChatReqSeqRef.current += 1;
        sessionOpenSeqRef.current += 1;
        const targetStage: 'home' | 'chat' = opts?.openChat ? 'chat' : 'home';
        pendingStageModeRef.current = { id, mode: targetStage };
        pendingSheetTargetRef.current = { id, target: opts?.sheet ?? null };
        try {
          const opened = await api.wikiOpen(id);
          if (!mountedRef.current || seq !== openReqSeqRef.current) return;
          if (!opened) {
            if (pendingStageModeRef.current?.id === id) pendingStageModeRef.current = null;
            if (pendingSheetTargetRef.current?.id === id) pendingSheetTargetRef.current = null;
            return;
          }
          // Commit target UI state only after `wikiOpen` succeeds so failed opens never corrupt the current view.
          // If `wiki-state` has not yet propagated the new `activeWiki.id`, keep `pendingStageModeRef` /
          // `pendingSheetTargetRef` intact so the `[activeWiki?.id]` effect applies them atomically on arrival.
          if (activeWikiIdRef.current === opened.id) {
            pendingStageModeRef.current = null;
            pendingSheetTargetRef.current = null;
            setPendingChatPrompt(null);
            setEditingSlug(null);
            setEditBaseMarkdown(null);
            setEditInitialDraft('');
            setStageMode(targetStage);
            setSheetTarget(opts?.sheet ?? null);
            const restoredFilters = getSession<WikiDrawerFilters>(
              `${SESSION_KEYS.wikiDrawerFiltersPrefix}:${opened.id}`,
              DEFAULT_WIKI_DRAWER_FILTERS,
            );
            const normalizedBadge =
              restoredFilters.qaBadgeFilter === 'all' ? 'all' : canonicalQaBadge(restoredFilters.qaBadgeFilter);
            drawerFiltersRef.current = { ...restoredFilters, qaBadgeFilter: normalizedBadge };
            setQaBadgeFilterRaw(normalizedBadge);
            setQaQueryRaw(restoredFilters.qaQuery);
            if (switchingAway) {
              setRawQuery('');
            }
          }
        } catch (err) {
          if (seq === openReqSeqRef.current) {
            if (pendingStageModeRef.current?.id === id) pendingStageModeRef.current = null;
            if (pendingSheetTargetRef.current?.id === id) pendingSheetTargetRef.current = null;
            if (mountedRef.current) {
              message.error(cleanWikiError(err));
            }
          }
        }
      };
      if (switchingAway) {
        confirmDiscardWikiEdit(() => {
          void proceed();
        });
      } else {
        void proceed();
      }
    },
    [confirmDiscardWikiEdit, message],
  );

  // Jump to Studio Hub bound to the requested project if triggered via legacy newPptRequest prop.
  const prevNewPptSeqRef = useRef(0);
  useEffect(() => {
    if (!newPptRequest || newPptRequest.seq === prevNewPptSeqRef.current) return;
    prevNewPptSeqRef.current = newPptRequest.seq;
    onConsumeNewPptRequest?.(newPptRequest.seq);
    jumpToStudioNewPpt(newPptRequest.projectId);
  }, [newPptRequest, onConsumeNewPptRequest, jumpToStudioNewPpt]);

  const backToOverview = () => {
    confirmDiscardWikiEdit(() => {
      void (async () => {
        const seq = ++openReqSeqRef.current;
        sessionOpenSeqRef.current += 1;
        rawReqSeqRef.current += 1;
        try {
          await api.wikiOpen(null);
          if (!mountedRef.current || seq !== openReqSeqRef.current) return;
          setRawPreview(null);
          setRawPreviewExpanded(false);
          setLoadingRawId(null);
          setPendingChatPrompt(null);
          setEditingSlug(null);
          setEditBaseMarkdown(null);
          setEditInitialDraft('');
          setStageMode('home');
          setSheetTarget(null);
        } catch (err) {
          if (mountedRef.current && seq === openReqSeqRef.current) {
            message.error(cleanWikiError(err));
          }
        }
      })();
    });
  };

  // Fetch Structured Fact Ledger whenever the active wiki opens or updates
  const loadFactLedger = useCallback((wikiId: string) => {
    if (typeof api.wikiGetFactLedger !== 'function') return;
    const seq = ++ledgerReqSeqRef.current;
    setFactLedgerLoading(true);
    void api
      .wikiGetFactLedger(wikiId)
      .then((ledger) => {
        if (!mountedRef.current || seq !== ledgerReqSeqRef.current || activeWikiIdRef.current !== wikiId) return;
        setFactLedger(ledger);
      })
      .catch(() => {
        if (mountedRef.current && seq === ledgerReqSeqRef.current && activeWikiIdRef.current === wikiId) {
          setFactLedger((prev) => (prev?.wikiId === wikiId ? prev : null));
        }
      })
      .finally(() => {
        if (mountedRef.current && seq === ledgerReqSeqRef.current) {
          setFactLedgerLoading(false);
        }
      });
  }, []);

  useEffect(() => {
    if (!activeWiki?.id) {
      ledgerReqSeqRef.current += 1;
      setFactLedger(null);
      setFactLedgerLoading(false);
      return;
    }
    loadFactLedger(activeWiki.id);
  }, [activeWiki?.id, activeWiki?.updatedAt, loadFactLedger]);

  // Subscribe to wikiState.impactReports and hydrate via api.wikiGetImpactReport when absent
  const stateImpactReport = activeWiki ? wikiState.impactReports?.[activeWiki.id] ?? null : null;

  useEffect(() => {
    setFetchedImpact(null);
  }, [wikiState]);

  useEffect(() => {
    const wikiId = activeWiki?.id;
    if (!wikiId || stateImpactReport || typeof api.wikiGetImpactReport !== 'function') return;
    const seq = ++impactReqSeqRef.current;
    void api
      .wikiGetImpactReport(wikiId)
      .then((report) => {
        if (!mountedRef.current || seq !== impactReqSeqRef.current || activeWikiIdRef.current !== wikiId) return;
        if (report && report.impactedTargets.length > 0) {
          setFetchedImpact({ wikiId, report });
        }
      })
      .catch(() => {});
  }, [activeWiki?.id, stateImpactReport]);

  const activeImpactReport = useMemo<FactImpactReport | null>(() => {
    if (!activeWiki) return null;
    if (stateImpactReport) return stateImpactReport;
    if (fetchedImpact && fetchedImpact.wikiId === activeWiki.id) return fetchedImpact.report;
    return null;
  }, [activeWiki, stateImpactReport, fetchedImpact]);

  const handleDismissImpact = useCallback(async () => {
    const wikiId = activeWikiIdRef.current;
    if (!wikiId || dismissingImpactRef.current) return;
    dismissingImpactRef.current = true;
    setDismissingImpact(true);
    try {
      await api.wikiDismissImpactReport(wikiId);
      if (!mountedRef.current || activeWikiIdRef.current !== wikiId) return;
      setFetchedImpact(null);
      setImpactExpanded(false);
      message.success(t('已标记口径变更影响为已处理', 'Impact alert dismissed.'));
    } catch (err) {
      if (mountedRef.current) message.error(cleanWikiError(err));
    } finally {
      dismissingImpactRef.current = false;
      if (mountedRef.current) setDismissingImpact(false);
    }
  }, [message]);

  const handleRefreshImpact = useCallback(async () => {
    const wikiId = activeWikiIdRef.current;
    if (!wikiId || refreshingImpactRef.current) return;
    refreshingImpactRef.current = true;
    setRefreshingImpact(true);
    try {
      const refreshed = await api.wikiRefreshImpactReport(wikiId);
      if (!mountedRef.current || activeWikiIdRef.current !== wikiId) return;
      setFetchedImpact({ wikiId, report: refreshed });
      if (!refreshed || refreshed.impactedTargets.length === 0) {
        setImpactExpanded(false);
        message.info(t('当前关联文稿均未发现过时口径引用', 'No impacted slides or scripts found.'));
      }
    } catch (err) {
      if (mountedRef.current) message.error(cleanWikiError(err));
    } finally {
      refreshingImpactRef.current = false;
      if (mountedRef.current) setRefreshingImpact(false);
    }
  }, [message]);

  const handleOpenImpactFromRail = useCallback(() => {
    setSheetTarget(null);
    setStageMode('home');
    setImpactExpanded(true);
  }, []);

  const handleFixImpactHit = useCallback(
    (target: FactImpactTarget, hit: FactImpactHit) => {
      const wikiId = activeWikiIdRef.current;
      const prompt = hit.suggestedEditPrompt?.trim() || '';
      if (prompt) {
        void copyTextToClipboard(prompt).catch(() => {});
      }
      setSheetTarget(null);
      if (target.targetKind === 'studio') {
        if (onOpenStudioProjectAtSlide) {
          onOpenStudioProjectAtSlide(target.targetId, wikiId, {
            slideIndex: hit.slideIndex,
            surface: hit.surface,
            editPrompt: prompt || undefined,
          });
        } else {
          onOpenStudioProject(target.targetId, wikiId);
        }
      } else {
        if (onOpenDeckAtSlide) {
          onOpenDeckAtSlide(target.targetId, {
            slideIndex: hit.slideIndex,
            editPrompt: prompt || undefined,
          });
        } else {
          onOpenDeck(target.targetId);
        }
      }
      if (prompt) {
        message.info(
          t(
            `已定位至「${target.targetTitle}」P${hit.slideIndex}，修改指令已填入输入框并复制到剪贴板`,
            `Opened "${target.targetTitle}" P${hit.slideIndex}; edit prompt prefilled and copied to clipboard.`,
          ),
        );
      }
    },
    [message, onOpenDeck, onOpenDeckAtSlide, onOpenStudioProject, onOpenStudioProjectAtSlide],
  );

  const handleRequestDeleteRaw = useCallback(
    async (src: WikiRawSource) => {
      const wikiId = activeWikiIdRef.current;
      if (!wikiId || deletingRawRef.current) return;
      const seq = ++deleteCheckSeqRef.current;
      setCheckingDeleteRawId(src.id);
      try {
        const counts = await api.wikiCountSourceCitations(wikiId, src.id);
        if (!mountedRef.current || seq !== deleteCheckSeqRef.current || activeWikiIdRef.current !== wikiId) return;
        setDeleteRawModal({ wikiId, source: src, counts });
      } catch (err) {
        if (mountedRef.current && seq === deleteCheckSeqRef.current) {
          message.error(cleanWikiError(err));
        }
      } finally {
        if (mountedRef.current && seq === deleteCheckSeqRef.current) {
          setCheckingDeleteRawId((cur) => (cur === src.id ? null : cur));
        }
      }
    },
    [message],
  );

  const handleConfirmDeleteRaw = useCallback(
    async (purgeFacts: boolean) => {
      if (!deleteRawModal || deletingRawRef.current) return;
      const { wikiId, source, counts } = deleteRawModal;
      deletingRawRef.current = true;
      setDeletingRawMode(purgeFacts ? 'purge' : 'keep');
      try {
        const result = await api.wikiDeleteRawSourceDetailed(wikiId, source.id, { purgeFacts });
        if (!mountedRef.current) return;
        setDeleteRawModal(null);
        setRawPreview((cur) => {
          if (cur && cur.wikiId === wikiId && cur.sourceId === source.id) {
            setRawPreviewLocator(null);
            setRawPreviewExpanded(false);
            return null;
          }
          return cur;
        });
        if (purgeFacts) {
          if (result.removedFactLines > 0) {
            message.success(
              t(
                `已删除原件并清理 ${result.removedFactLines} 条关联事实（历史快照已自动备份）`,
                `Deleted source and purged ${result.removedFactLines} linked fact(s) (history snapshots auto-backed up).`,
              ),
            );
          } else if (result.updatedCitationLines > 0 || result.removedConflicts > 0) {
            message.success(
              t(
                '已删除原件并清理关联引用标注与冲突（历史快照已自动备份）',
                'Deleted source and cleaned up linked citations/conflicts (history snapshots auto-backed up).',
              ),
            );
          } else {
            message.success(
              t(`已移除原始资料「${source.name}」`, `Removed source "${source.name}".`),
            );
          }
        } else if (counts.totalCitations > 0 || counts.conflictCount > 0) {
          message.success(
            t(
              `已删除原件「${source.name}」，知识脉络中的相关内容已保留`,
              `Deleted source "${source.name}"; compiled knowledge pages were kept.`,
            ),
          );
        } else {
          message.success(
            t(`已移除原始资料「${source.name}」`, `Removed source "${source.name}".`),
          );
        }
        if (activeWikiIdRef.current === wikiId) {
          loadFactLedger(wikiId);
        }
      } catch (err) {
        if (mountedRef.current) message.error(cleanWikiError(err));
      } finally {
        deletingRawRef.current = false;
        if (mountedRef.current) setDeletingRawMode(null);
      }
    },
    [deleteRawModal, loadFactLedger, message],
  );

  const openRawPreview = useCallback(
    async (srcId: string, locator?: string) => {
      if (!activeWiki) return;
      const targetWikiId = activeWiki.id;
      const seq = ++rawReqSeqRef.current;
      setLoadingRawId(srcId);
      try {
        const res = await api.wikiReadRaw(targetWikiId, srcId);
        if (seq !== rawReqSeqRef.current) return;
        if (res) {
          const cleanLoc = locator?.trim() || null;
          setRawPreviewLocator(cleanLoc);
          // Auto-expand when a locator points past the default preview truncation boundary
          let shouldExpand = false;
          if (cleanLoc && res.content.length > RAW_PREVIEW_LIMIT) {
            const locIdx = res.content.toLowerCase().indexOf(cleanLoc.toLowerCase());
            if (locIdx >= RAW_PREVIEW_LIMIT - 200) shouldExpand = true;
          }
          setRawPreviewExpanded(shouldExpand);
          setRawPreview({ wikiId: targetWikiId, sourceId: srcId, ...res });
        }
      } catch (err) {
        if (seq === rawReqSeqRef.current) message.error(cleanWikiError(err));
      } finally {
        setLoadingRawId((cur) => (cur === srcId ? null : cur));
      }
    },
    [activeWiki, message],
  );

  useEffect(() => {
    if (!rawPreview || !rawPreviewLocator) return;
    const raf = requestAnimationFrame(() => {
      const container = rawPreviewPreRef.current;
      if (!container) return;
      const mark = container.querySelector('mark[data-locator-hit="1"]');
      if (mark instanceof HTMLElement) {
        mark.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [rawPreview, rawPreviewLocator, rawPreviewExpanded]);

  const handleClickSourceChip = useCallback(
    (sourceLabel: string, locator?: string) => {
      if (!activeWiki) return;
      const norm = (s: string) =>
        s
          .trim()
          .toLowerCase()
          .replace(/\.(?:pdf|docx?|pptx?|md|txt)$/i, '')
          .replace(/[\s_-]+/g, '');
      const needle = norm(sourceLabel);
      const matched =
        activeWiki.rawSources.find((src) => src.name === sourceLabel) ??
        activeWiki.rawSources.find((src) => norm(src.name) === needle) ??
        activeWiki.rawSources.find(
          (src) => needle.length >= 3 && (norm(src.name).includes(needle) || needle.includes(norm(src.name))),
        );
      if (matched) {
        void openRawPreview(matched.id, locator);
      } else {
        message.info(tr('来源文档：{0}（当前原始资料库中未找到对应留档）', sourceLabel));
      }
    },
    [activeWiki, openRawPreview, message],
  );

  const handleDropFilesOnDetail = async (paths: string[]) => {
    if (!activeWiki || isBusyHere || !paths.length) return;
    setSheetTarget({ section: 'raw' });
    try {
      await api.wikiIngestPaths(activeWiki.id, paths);
    } catch (err) {
      message.error(cleanWikiError(err));
    }
  };

  const handleQuickIngestText = useCallback(
    async (text: string): Promise<boolean> => {
      if (!activeWiki) return false;
      try {
        await api.wikiIngestNote(activeWiki.id, tr('口述补充 · {0}', text.slice(0, 14)), text);
        return true;
      } catch (err) {
        message.error(cleanWikiError(err));
        return false;
      }
    },
    [activeWiki, message],
  );

  const handleNoteModalSubmit = async () => {
    if (!activeWiki || savingNoteRef.current) return;
    if (!noteBody.trim()) {
      message.warning(tr('请粘贴或输入背景资料内容'));
      return;
    }
    savingNoteRef.current = true;
    setSavingNote(true);
    try {
      await api.wikiIngestNote(activeWiki.id, noteTitle.trim(), noteBody.trim());
      setNoteModalOpen(false);
      setNoteTitle('');
      setNoteBody('');
    } catch (err) {
      message.error(cleanWikiError(err));
    } finally {
      savingNoteRef.current = false;
      setSavingNote(false);
    }
  };

  const openQaModal = (item?: WikiQaItem) => {
    setQaTargetProjectId(activeWiki?.id ?? null);
    setQaSourceChatMsgId(null);
    setQaSimilarMatches([]);
    if (item) {
      setQaEditId(item.id);
      setQaBadge(item.badge || tr('答辩真题'));
      setQaQuestion(item.question);
      setQaLead(item.lead);
      setQaItemsText(item.items.join('\n'));
      setQaNote(item.note ?? '');
      setQaVariantsText(item.variants.join('\n'));
    } else {
      setQaEditId(undefined);
      setQaBadge(tr('高频真题'));
      setQaQuestion('');
      setQaLead('');
      setQaItemsText('');
      setQaNote('');
      setQaVariantsText('');
    }
    setQaModalOpen(true);
  };

  const handleOpenExtractQa = useCallback(
    (sourceProjectId: string, msg: WikiChatMessage, extracted: WikiExtractQaResult | null) => {
      if (!activeWiki || activeWikiIdRef.current !== sourceProjectId || activeWiki.id !== sourceProjectId) {
        return;
      }
      const draft = extracted?.draft;
      const sq = msg.suggestedQa;
      const messages = activeWiki.chatMessages ?? [];
      const fallbackQuestion =
        draft?.question?.trim() ||
        sq?.question?.trim() ||
        (() => {
          const idx = messages.findIndex((m) => m.id === msg.id);
          const prevUser = idx > 0 ? messages[idx - 1] : null;
          return prevUser?.role === 'user' ? prevUser.text.trim().slice(0, 48) : tr('{0}口径要点', activeWiki.name);
        })();
      const fallbackLead =
        draft?.lead?.trim() ||
        sq?.lead?.trim() ||
        msg.text
          .replace(/[#*`>-]/g, '')
          .split('\n')
          .map((l) => l.trim())
          .find(Boolean)
          ?.slice(0, 80) ||
        tr('项目核心口径摘要');
      const fallbackItems =
        draft?.items && draft.items.length > 0
          ? draft.items
          : sq?.items && sq.items.length > 0
            ? sq.items
            : msg.text
                .split('\n')
                .map((l) => l.replace(/^[-•*\d.\s]+/, '').trim())
                .filter((l) => l.length > 4)
                .slice(0, 3);

      setQaTargetProjectId(sourceProjectId);
      setQaEditId(undefined);
      setQaBadge(draft?.badge?.trim() || sq?.badge || tr('Chat 沉淀'));
      setQaQuestion(fallbackQuestion);
      setQaLead(fallbackLead);
      setQaItemsText((fallbackItems.length > 0 ? fallbackItems : [fallbackLead]).join('\n'));
      setQaNote(draft?.note?.trim() || sq?.note || '');
      setQaVariantsText('');
      setQaSourceChatMsgId(msg.id);
      setQaSimilarMatches((extracted?.similar ?? []).filter((m) => Boolean(m.matchedId)));
      setQaModalOpen(true);
    },
    [activeWiki],
  );

  const handleOpenSaveToWiki = useCallback((title: string, body: string) => {
    setNoteTitle(title);
    setNoteBody(body);
    setNoteModalOpen(true);
  }, []);

  const submitQaModal = async () => {
    const targetProjectId = qaTargetProjectId ?? activeWiki?.id;
    if (!targetProjectId || savingQaRef.current) return;
    if (!qaQuestion.trim()) {
      message.warning(tr('请填写问题标题'));
      return;
    }
    savingQaRef.current = true;
    setSavingQa(true);
    try {
      await api.wikiUpsertQa(targetProjectId, {
        id: qaEditId,
        badge: qaBadge.trim() || tr('答辩真题'),
        question: qaQuestion.trim(),
        lead: qaLead.trim(),
        items: qaItemsText
          .split('\n')
          .map((s) => s.trim())
          .filter(Boolean),
        note: qaNote.trim() || undefined,
        variants: qaVariantsText
          .split('\n')
          .map((s) => s.trim())
          .filter(Boolean),
      });
      if (qaSourceChatMsgId) {
        await api.wikiMarkChatSavedQa(targetProjectId, qaSourceChatMsgId);
        message.success(qaEditId ? tr('已更新本项目「答辩真题」') : tr('已存入本项目「答辩真题」'));
      }
      setQaTargetProjectId(null);
      setQaSourceChatMsgId(null);
      setQaSimilarMatches([]);
      setQaModalOpen(false);
    } catch (err) {
      message.error(cleanWikiError(err));
    } finally {
      savingQaRef.current = false;
      setSavingQa(false);
    }
  };

  const confirmDeleteProject = useCallback(
    (w: { id: string; name: string }) => {
      const trashName = isWindowsChrome() ? tr('回收站') : tr('废纸篓');
      modal.confirm({
        title: tr('删除项目「{0}」？', w.name),
        content: tr('该项目的知识库与原始资料目录将移入{0}；项目下的 PPT 方案与提词卡不会被删除，会自动转入「未归类文稿」。', trashName),
        okText: tr('移入{0}', trashName),
        cancelText: tr('取消'),
        okButtonProps: { danger: true },
        onOk: async () => {
          try {
            await api.wikiDelete(w.id);
            clearWikiPersistence(w.id);
            onRefreshLists();
          } catch (err) {
            message.error(cleanWikiError(err));
          }
        },
      });
    },
    [message, modal, onRefreshLists],
  );

  const handleOpenProjectCard = useCallback(
    (id: string) => {
      void openProjectDetail(id);
    },
    [openProjectDetail],
  );

  const handleOpenProjectChat = useCallback(
    (id: string) => {
      void openProjectDetail(id, { openChat: true });
    },
    [openProjectDetail],
  );

  const handleNewPptInProjectCard = useCallback(
    (id: string) => {
      jumpToStudioNewPpt(id);
    },
    [jumpToStudioNewPpt],
  );

  const handleTogglePinProject = useCallback(
    (item: WikiSummary) => {
      void runWikiAction(() => api.wikiUpdateMeta(item.id, { pinned: !item.pinned }));
    },
    [runWikiAction],
  );

  const handleArchiveProject = useCallback(
    (item: WikiSummary) => {
      void runWikiAction(() => api.wikiUpdateMeta(item.id, { archived: true }));
    },
    [runWikiAction],
  );

  const handleCopyProjectPath = useCallback(
    (proj: WikiSummary) => {
      void handleCopyWikiPath(proj.id, { kind: 'dir' });
    },
    [handleCopyWikiPath],
  );

  const handleCopyProjectAgentGuide = useCallback(
    (proj: WikiSummary) => {
      void handleCopyAgentGuide(proj.id);
    },
    [handleCopyAgentGuide],
  );

  const draggingProposalKeyRef = useRef<string | null>(draggingProposalKey);
  draggingProposalKeyRef.current = draggingProposalKey;
  const proposalByKeyRef = useRef(proposalByKey);
  proposalByKeyRef.current = proposalByKey;
  const handleAssignProposalToProjectRef = useRef(handleAssignProposalToProject);
  handleAssignProposalToProjectRef.current = handleAssignProposalToProject;
  const projectDragHandlersRef = useRef<
    Map<string, { enter: () => void; leave: () => void; drop: () => void }>
  >(new Map());

  const getProjectDragHandlers = useCallback((projectId: string) => {
    let entry = projectDragHandlersRef.current.get(projectId);
    if (!entry) {
      entry = {
        enter: () => setDragOverProjectId(projectId),
        leave: () => setDragOverProjectId((cur) => (cur === projectId ? null : cur)),
        drop: () => {
          const key = draggingProposalKeyRef.current;
          const dragged = key ? proposalByKeyRef.current.get(key) : undefined;
          setDraggingProposalKey(null);
          setDragOverProjectId(null);
          if (dragged) {
            void handleAssignProposalToProjectRef.current(dragged, projectId);
          }
        },
      };
      projectDragHandlersRef.current.set(projectId, entry);
    }
    return entry;
  }, []);

  useEffect(
    () => () => {
      if (citeHighlightTimerRef.current) clearTimeout(citeHighlightTimerRef.current);
    },
    [],
  );

  const scheduleHighlightScroll = useCallback((selector: string) => {
    if (citeHighlightTimerRef.current) clearTimeout(citeHighlightTimerRef.current);
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        const el = document.querySelector(selector);
        if (el instanceof HTMLElement) {
          el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      });
    });
    citeHighlightTimerRef.current = setTimeout(() => {
      setHighlightedQaId(null);
      setHighlightedConflictId(null);
      citeHighlightTimerRef.current = null;
    }, 2400);
  }, []);

  const handleSelectSheetTarget = useCallback(
    (next: EditorialSheetTarget) => {
      const changingWikiPage =
        editingSlug !== null && (next.section !== 'wiki' || next.slug !== editingSlug);
      if (changingWikiPage) {
        confirmDiscardWikiEdit(() => setSheetTarget(next));
      } else {
        setSheetTarget(next);
      }
    },
    [confirmDiscardWikiEdit, editingSlug],
  );

  const handleCloseSheet = useCallback(() => {
    confirmDiscardWikiEdit(() => {
      setEditingSlug(null);
      setEditBaseMarkdown(null);
      setEditInitialDraft('');
      setSheetTarget(null);
    });
  }, [confirmDiscardWikiEdit]);

  const handleStartEditPage = useCallback(
    (slug: WikiPageSlug, currentMarkdown: string, title: string, empty: boolean) => {
      const startEdit = () => {
        const initial = empty ? `# ${title}\n\n- ` : currentMarkdown;
        setEditingSlug(slug);
        setEditBaseMarkdown(currentMarkdown);
        setEditInitialDraft(initial);
        setEditDraft(initial);
      };
      if (editingSlug && editingSlug !== slug) {
        confirmDiscardWikiEdit(startEdit);
      } else {
        startEdit();
      }
    },
    [confirmDiscardWikiEdit, editingSlug],
  );

  const handleCancelEditPage = useCallback(() => {
    confirmDiscardWikiEdit(() => {
      setEditingSlug(null);
      setEditBaseMarkdown(null);
      setEditInitialDraft('');
    });
  }, [confirmDiscardWikiEdit]);

  const handleSaveEditPage = useCallback(
    (slug: WikiPageSlug, hasExternalUpdate: boolean) => {
      const wikiId = activeWikiIdRef.current;
      if (!wikiId || savingEditRef.current) return;
      const commitPageSave = async () => {
        if (savingEditRef.current) return;
        if (activeWikiIdRef.current !== wikiId) return;
        savingEditRef.current = true;
        setSavingEdit(true);
        try {
          await api.wikiUpdatePage(wikiId, slug, editDraft);
          if (!mountedRef.current || activeWikiIdRef.current !== wikiId) return;
          setEditingSlug(null);
          setEditBaseMarkdown(null);
          setEditInitialDraft('');
        } catch (err) {
          if (mountedRef.current && activeWikiIdRef.current === wikiId) {
            message.error(cleanWikiError(err));
          }
        } finally {
          savingEditRef.current = false;
          if (mountedRef.current) {
            setSavingEdit(false);
          }
        }
      };
      if (hasExternalUpdate) {
        if (overwriteConfirmOpenRef.current) return;
        overwriteConfirmOpenRef.current = true;
        modal.confirm({
          title: tr('确认覆盖后台新编译内容？'),
          content: tr('编辑期间 AI 编译更新了该板块。继续保存将以你的草稿为准。'),
          okText: tr('以我的草稿保存'),
          cancelText: tr('返回检查'),
          onOk: async () => {
            overwriteConfirmOpenRef.current = false;
            await commitPageSave();
          },
          onCancel: () => {
            overwriteConfirmOpenRef.current = false;
          },
          afterClose: () => {
            overwriteConfirmOpenRef.current = false;
          },
        });
      } else {
        void commitPageSave();
      }
    },
    [editDraft, message, modal],
  );

  const handleNavigateCitation = useCallback(
    (citation: WikiChatCitation) => {
      if (citation.kind === 'page' && citation.slug) {
        setHighlightedQaId(null);
        setHighlightedConflictId(null);
        handleSelectSheetTarget({ section: 'wiki', slug: citation.slug });
      } else if (citation.kind === 'raw') {
        setRawQuery('');
        handleSelectSheetTarget({ section: 'raw', sourceId: citation.sourceId });
        if (citation.sourceId) void openRawPreview(citation.sourceId, citation.locator);
      } else if (citation.kind === 'qa') {
        setQaBadgeFilter('all');
        setQaQuery('');
        setHighlightedConflictId(null);
        handleSelectSheetTarget({ section: 'qa', qaId: citation.qaId });
        if (citation.qaId) {
          setHighlightedQaId(citation.qaId);
          scheduleHighlightScroll(`[data-qa-id="${CSS.escape(citation.qaId)}"]`);
        }
      } else if (citation.kind === 'conflict') {
        setHighlightedQaId(null);
        handleSelectSheetTarget({ section: 'triage' });
        if (citation.conflictId) {
          setHighlightedConflictId(citation.conflictId);
          scheduleHighlightScroll(`[data-conflict-id="${CSS.escape(citation.conflictId)}"]`);
        }
      }
    },
    [handleSelectSheetTarget, openRawPreview, scheduleHighlightScroll, setQaBadgeFilter, setQaQuery],
  );

  useEffect(() => {
    if (!searchTarget || activeWiki?.id !== searchTarget.wikiId) return;
    handleNavigateCitation(searchTarget.citation);
    onSearchHandled?.();
  }, [activeWiki?.id, searchTarget, handleNavigateCitation, onSearchHandled]);

  const handleAskInChat = useCallback((text: string, expectedWikiId?: string): boolean => {
    const wikiId = expectedWikiId ?? activeWikiIdRef.current;
    if (!wikiId || activeWikiIdRef.current !== wikiId) return false;
    setSheetTarget(null);
    setStageMode('chat');
    const seq = ++chatPromptSeqRef.current;
    setPendingChatPrompt({ seq, wikiId, text });
    return true;
  }, []);

  const activeChatTurns = wikiState.activeChatTurns ?? {};
  const activeChatTurn = activeWiki ? activeChatTurns[activeWiki.id] ?? null : null;

  const handleResumeRunningChat = useCallback(() => {
    setSheetTarget(null);
    setStageMode('chat');
  }, []);

  const handleStartChatFromHome = useCallback(
    async (text: string): Promise<boolean> => {
      if (!activeWiki) return false;
      const runningTurn = activeChatTurns[activeWiki.id];
      if (
        runningTurn &&
        (runningTurn.status === 'running' ||
          runningTurn.message?.streaming ||
          runningTurn.message?.runStatus === 'running')
      ) {
        message.info(tr('当前项目有正在进行的研判对话，请先查看或停止后再发起新提问'));
        return false;
      }
      const targetWikiId = activeWiki.id;
      const reqSeq = ++startChatReqSeqRef.current;
      try {
        if ((activeWiki.chatMessages?.length ?? 0) > 0) {
          await api.wikiNewChatSession(targetWikiId);
        }
      } catch (err) {
        message.error(cleanWikiError(err));
        return false;
      }
      if (activeWikiIdRef.current !== targetWikiId || reqSeq !== startChatReqSeqRef.current) {
        return false;
      }
      return handleAskInChat(text, targetWikiId);
    },
    [activeChatTurns, activeWiki, handleAskInChat, message],
  );

  const handleOpenSession = useCallback(
    async (sessionId: string) => {
      if (!activeWiki) return;
      const targetWikiId = activeWiki.id;
      const runningTurn = activeChatTurns[targetWikiId];
      const isTurnRunning = Boolean(
        runningTurn &&
          (runningTurn.status === 'running' ||
            runningTurn.message?.streaming ||
            runningTurn.message?.runStatus === 'running'),
      );
      if (isTurnRunning) {
        if (
          sessionId === runningTurn?.sessionId ||
          sessionId === activeWiki.activeChatSessionId
        ) {
          setSheetTarget(null);
          setStageMode('chat');
          return;
        }
        message.info(tr('当前项目对话正在生成中，请先停止后再切换其他会话'));
        return;
      }
      const seq = ++sessionOpenSeqRef.current;
      try {
        if (activeWiki.activeChatSessionId !== sessionId) {
          await api.wikiSwitchChatSession(targetWikiId, sessionId);
        }
        if (
          !mountedRef.current ||
          activeWikiIdRef.current !== targetWikiId ||
          seq !== sessionOpenSeqRef.current
        ) {
          return;
        }
        setSheetTarget(null);
        setStageMode('chat');
      } catch (err) {
        if (
          mountedRef.current &&
          activeWikiIdRef.current === targetWikiId &&
          seq === sessionOpenSeqRef.current
        ) {
          message.error(cleanWikiError(err));
        }
      }
    },
    [activeChatTurns, activeWiki, message],
  );

  const handleConsumePendingPrompt = useCallback((seq: number) => {
    setPendingChatPrompt((prev) => (prev && prev.seq === seq ? null : prev));
  }, []);

  const handleCreatePptWithIdea = useCallback(
    (ideaPrompt: string) => {
      const wikiId = activeWikiIdRef.current;
      if (!wikiId) return;
      setSheetTarget(null);
      jumpToStudioNewPpt(wikiId, ideaPrompt);
    },
    [jumpToStudioNewPpt],
  );

  const handleOpenProjectMeeting = useCallback(
    async (meetingId: string) => {
      try {
        await api.openMeeting(meetingId);
        setSession(SESSION_KEYS.liveNav, { inDetail: true, meetingId });
        onGoLive();
      } catch (err) {
        message.error(cleanWikiError(err));
      }
    },
    [message, onGoLive],
  );

  const handleStartProjectMeeting = useCallback(
    async (mode: 'online' | 'offline') => {
      if (!activeWiki) return;
      try {
        writeLocal(PERSIST_KEYS.liveLaunchProjectId, activeWiki.id);
        const session = await api.startMeetingRecording({ mode, projectId: activeWiki.id });
        if (session) {
          setSession(SESSION_KEYS.liveNav, { inDetail: true, meetingId: session.id });
        }
        onGoLive();
      } catch (err) {
        message.error(cleanWikiError(err));
      }
    },
    [activeWiki, message, onGoLive],
  );

  const handleImportProjectMeetingAudio = useCallback(async () => {
    if (!activeWiki) return;
    try {
      writeLocal(PERSIST_KEYS.liveLaunchProjectId, activeWiki.id);
      const session = await api.chooseImportMeetingAudio({ projectId: activeWiki.id });
      if (session) {
        setSession(SESSION_KEYS.liveNav, { inDetail: true, meetingId: session.id });
        onGoLive();
      }
    } catch (err) {
      message.error(cleanWikiError(err));
    }
  }, [activeWiki, message, onGoLive]);

  const isBusyHere = Boolean(busy && activeWiki && busy.wikiId === activeWiki.id);
  const anyBusy = studioRunning || prepRunning;

  const qaBadges = useMemo(() => {
    if (!activeWiki) return [];
    const counts = new Map<string, number>();
    for (const q of activeWiki.qaItems) {
      const b = canonicalQaBadge(q.badge);
      counts.set(b, (counts.get(b) ?? 0) + 1);
    }
    return [...counts.entries()];
  }, [uiLocale(), activeWiki]);

  const filteredQa = useMemo(() => {
    if (!activeWiki) return [];
    const q = debouncedQaQuery.trim().toLowerCase();
    return activeWiki.qaItems.filter((item) => {
      if (qaBadgeFilter !== 'all' && canonicalQaBadge(item.badge) !== qaBadgeFilter) return false;
      if (!q) return true;
      return (
        item.question.toLowerCase().includes(q) ||
        item.lead.toLowerCase().includes(q) ||
        item.items.some((b) => b.toLowerCase().includes(q)) ||
        item.variants.some((v) => v.toLowerCase().includes(q))
      );
    });
  }, [uiLocale(), activeWiki, qaBadgeFilter, debouncedQaQuery]);

  const filteredRawSources = useMemo(() => {
    if (!activeWiki) return [];
    const q = debouncedRawQuery.trim().toLowerCase();
    if (!q) return activeWiki.rawSources;
    return activeWiki.rawSources.filter(
      (src) => src.name.toLowerCase().includes(q) || src.summary.toLowerCase().includes(q),
    );
  }, [activeWiki, debouncedRawQuery]);

  const stanceChars = useMemo(() => {
    const p = activeWiki?.pages.find((x) => x.slug === 'stance-and-redlines');
    return p && !isPlaceholder(p.markdown) ? p.markdown.trim().length : 0;
  }, [activeWiki]);

  const activePagesCount = useMemo(
    () => (activeWiki ? activeWiki.pages.filter((p) => !isPlaceholder(p.markdown)).length : 0),
    [activeWiki],
  );

  const renderClusterPanel = (inline: boolean) => {
    if (visibleClusterSuggestions.length === 0) return null;
    const totalGroups = visibleClusterSuggestions.length;
    const selectedGroups = selectedClusterSuggestions.length;
    const allChecked = totalGroups > 0 && selectedGroups === totalGroups;
    const applyLabel = clusterApplying
      ? inline
        ? tr('归档中…')
        : tr('正在归档…')
      : selectedGroups === 0
        ? t('请先勾选分组', 'Select groups')
        : allChecked
          ? uiLocale() === 'en'
            ? `Apply all (${selectedClusterDocCount})`
            : `采纳全部 (${selectedClusterDocCount} 份)`
          : uiLocale() === 'en'
            ? `Apply ${selectedGroups} selected (${selectedClusterDocCount})`
            : `采纳已选 ${selectedGroups} 组 (${selectedClusterDocCount} 份)`;

    return (
      <div className={`wk-cluster-panel ${inline ? 'wk-cluster-panel--inline' : ''}`}>
        <div className="wk-cluster-panel__head">
          <div className="wk-cluster-panel__title">
            <span className="wk-cluster-badge">{tr('AI 整理方案')}</span>
            <strong>
              {uiLocale() === 'en'
                ? `${selectedGroups}/${totalGroups} group${totalGroups === 1 ? '' : 's'} selected (${selectedClusterDocCount} deck${selectedClusterDocCount === 1 ? '' : 's'})`
                : `已选 ${selectedGroups}/${totalGroups} 组（共 ${selectedClusterDocCount} 份文稿）`}
            </strong>
            {totalGroups > 1 && (
              <button
                type="button"
                className="wk-cluster-panel__toggle-all"
                disabled={clusterApplying}
                onClick={handleToggleAllClusters}
              >
                {allChecked ? t('取消全选', 'Deselect all') : t('全选', 'Select all')}
              </button>
            )}
          </div>
          <div className="wk-cluster-panel__actions">
            <button
              type="button"
              className={`wk-btn ${inline ? 'wk-btn--sm' : ''}`}
              disabled={clusterApplying}
              onClick={handleDismissClusters}
            >
              {tr('先不整理')}
            </button>
            <button
              type="button"
              className={`wk-btn wk-btn--primary ${inline ? 'wk-btn--sm' : ''}`}
              disabled={clusterApplying || selectedGroups === 0}
              onClick={() => void handleApplyClusters()}
            >
              {clusterApplying ? (
                <RiLoader4Line size={inline ? 12.5 : 13} className="spin" />
              ) : (
                <RiCheckLine size={inline ? 13 : 14} />
              )}
              <span>{applyLabel}</span>
            </button>
          </div>
        </div>

        <div className="wk-cluster-grid">
          {visibleClusterSuggestions.map((cl) => {
            const isChecked = checkedClusterIds.has(cl.id);
            const displayName = clusterNameOverrides[cl.id] ?? cl.projectName;
            const isEditingName = editingClusterId === cl.id && cl.action === 'create';
            return (
              <div
                key={cl.id}
                className={`wk-cluster-card ${isChecked ? 'is-checked' : 'is-unchecked'}`}
              >
                <div className="wk-cluster-card__head">
                  <button
                    type="button"
                    role="checkbox"
                    aria-checked={isChecked}
                    aria-label={
                      isChecked
                        ? t(`取消勾选分组「${displayName}」`, `Uncheck group "${displayName}"`)
                        : t(`勾选分组「${displayName}」`, `Check group "${displayName}"`)
                    }
                    className={`wk-cluster-card__check ${isChecked ? 'is-checked' : ''}`}
                    disabled={clusterApplying}
                    onClick={() => handleToggleCluster(cl.id)}
                  >
                    <RiCheckLine size={10} aria-hidden="true" />
                  </button>

                  {isEditingName ? (
                    <input
                      type="text"
                      className="wk-cluster-card__name-input"
                      value={displayName}
                      maxLength={60}
                      autoFocus
                      aria-label={t('编辑新建项目名称', 'Edit suggested project name')}
                      onChange={(e) =>
                        setClusterNameOverrides((prev) => ({ ...prev, [cl.id]: e.target.value }))
                      }
                      onBlur={() => setEditingClusterId(null)}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                        if (e.key === 'Enter' || e.key === 'Escape') {
                          e.preventDefault();
                          setEditingClusterId(null);
                        }
                      }}
                    />
                  ) : (
                    <button
                      type="button"
                      className="wk-cluster-card__title-btn"
                      title={displayName}
                      disabled={clusterApplying}
                      onClick={() => handleToggleCluster(cl.id)}
                    >
                      <strong>{displayName}</strong>
                    </button>
                  )}

                  {cl.action === 'create' && !isEditingName && (
                    <Tooltip title={t('修改建议项目名称', 'Rename suggested project')}>
                      <button
                        type="button"
                        className="wk-cluster-card__rename-btn"
                        aria-label={t('修改建议项目名称', 'Rename suggested project')}
                        disabled={clusterApplying}
                        onClick={() => setEditingClusterId(cl.id)}
                      >
                        <RiEditLine size={12} />
                      </button>
                    </Tooltip>
                  )}

                  <span
                    className={`wk-cluster-tag ${
                      cl.action === 'assign' ? 'wk-cluster-tag--assign' : 'wk-cluster-tag--create'
                    }`}
                  >
                    {cl.action === 'assign' ? tr('归入已有') : tr('新建项目')}
                  </span>
                </div>

                {cl.reason && <p className="wk-cluster-card__reason">{cl.reason}</p>}

                <ul className="wk-cluster-card__list" aria-label={t('包含文稿', 'Included decks')}>
                  {cl.proposalKeys.map((k) => {
                    const p = proposalByKey.get(k);
                    if (!p) {
                      return (
                        <li key={k} className="wk-cluster-card__item">
                          <span className="wk-cluster-card__item-title">{k}</span>
                        </li>
                      );
                    }
                    const dupHint = inboxDuplicateSuffixes.get(p.key);
                    const metaPieces = [
                      proposalSourceLabel(p.sourceKind),
                      ...(p.slideCount > 0 ? [tr('{0} 页', p.slideCount)] : []),
                      dupHint || formatRelativeTime(p.updatedAt),
                    ];
                    return (
                      <li key={k} className="wk-cluster-card__item">
                        <span className="wk-cluster-card__item-title" title={p.title}>
                          {p.title}
                        </span>
                        <span className="wk-cluster-card__item-meta">{metaPieces.join(' · ')}</span>
                      </li>
                    );
                  })}
                </ul>
              </div>
            );
          })}
        </div>
      </div>
    );
  };

  const showInboxBatchBar =
    overviewTab === 'inbox' &&
    !activeWiki &&
    uncategorizedProposals.length > 0 &&
    (selectedProposalKeys.size > 0 || inboxBatchMode);

  const aiNoKeyTooltip = !hasClusterAiConfig
    ? t(
        '需先配置模型 API Key 或 CLI 通道，方可使用 AI 智能分组',
        'Configure an API key or CLI engine in Settings to use AI smart grouping',
      )
    : undefined;

  return (
    <div className="wk-shell">
      {!activeWiki ? (
        /* ── Level 1: Project Spaces Center + Uncategorized Inbox + All Decks ── */
        <>
          <header className={`wk-topbar wk-topbar--workspace wk-topbar--overview${sheetTarget ? '' : ' drag'}`}>
            <div className="wk-topbar__crumb">
              <span className="wk-topbar__badge" aria-hidden="true">
                <TopbarPageIcon kind="projects" />
              </span>
              <h1 className="wk-topbar__title">{tr('项目空间')}</h1>
            </div>
            <span className="wk-spacer" />
            <div className="wk-topbar__actions no-drag">
              {apiKeySource === 'none' && <ApiKeyChip onClick={onOpenSettings} />}
              <Tooltip title={tr('导入已有 .pptx / .pdf 准备提词卡')}>
                <button
                  type="button"
                  className="wk-btn wk-btn--ghost wk-topbar-ghost-btn"
                  aria-label={tr('导入文稿')}
                  disabled={prepRunning}
                  onClick={() => onImportDeckInProject(null)}
                >
                  <RiUploadCloud2Line size={15} aria-hidden="true" />
                  <span className="wk-topbar__btn-label">{tr('导入文稿')}</span>
                </button>
              </Tooltip>
              <button type="button" className="wk-btn wk-topbar-create-btn" onClick={openCreateModal}>
                <RiAddLine size={15} className="wk-topbar-create-btn__ico" aria-hidden="true" />
                <span>{tr('新建项目空间')}</span>
              </button>
              <TopbarMiniButton
                sidebarCollapsed={sidebarCollapsed}
                inShow={inShow}
                onCollapseMini={onCollapseMini}
              />
            </div>
          </header>

          <div
            className={`wk-scroll wk-scroll--overview ${overviewDragging ? 'is-drag' : ''}`}
            {...overviewDropProps}
          >
            <div className="wk-col wk-col--overview">
              {/* First-time onboarding card when completely empty (preserve archived toggle if archived projects exist) */}
              {wikis.length === 0 && allProposals.length === 0 ? (
                <section className="wk-onboard-hero">
                  <h2 className="wk-onboard-hero__title">{tr('按项目沉淀资料与演示方案')}</h2>
                  <p className="wk-onboard-hero__sub">
                    {tr('集中管理项目资料、四维知识脉络与答辩真题，生成 PPT 与现场答辩时自动调用。')}
                  </p>
                  <div className={`wk-group-card wk-onboard-card ${overviewDragging ? 'is-drag' : ''}`}>
                    <div
                      role="button"
                      tabIndex={0}
                      className="wk-action-row"
                      onClick={openCreateModal}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          openCreateModal();
                        }
                      }}
                    >
                      <span className="wk-action-row__icon wk-action-row__icon--primary" aria-hidden="true">
                        <RiFolderAddLine size={17} />
                      </span>
                      <div className="wk-action-row__text">
                        <h3>{tr('创建第一个项目空间')}</h3>
                        <p>{tr('按客户或产品线集中沉淀原始资料、知识脉络与答辩真题，并开启项目专属 AI 对话。')}</p>
                      </div>
                      <div className="wk-action-row__control">
                        <span className="wk-btn wk-btn--primary">{tr('新建项目空间')}</span>
                      </div>
                    </div>
                    <div
                      role="button"
                      tabIndex={prepRunning ? -1 : 0}
                      aria-disabled={prepRunning || undefined}
                      className={`wk-action-row ${overviewDragging ? 'is-drag' : ''} ${prepRunning ? 'is-disabled' : ''}`}
                      onClick={() => !prepRunning && onImportDeckInProject(null)}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                        if (!prepRunning && (e.key === 'Enter' || e.key === ' ')) {
                          e.preventDefault();
                          onImportDeckInProject(null);
                        }
                      }}
                    >
                      <span className="wk-action-row__icon" aria-hidden="true">
                        <RiUploadCloud2Line size={17} />
                      </span>
                      <div className="wk-action-row__text">
                        <h3>{overviewDragging ? tr('松手即可导入演示文稿') : tr('导入本地演示文稿')}</h3>
                        <p>{tr('PDF 可在应用内直接全屏放映，PPTX 自动联动 PowerPoint 翻页。')}</p>
                      </div>
                      <div className="wk-action-row__control">
                        <span className="wk-format-chips" aria-hidden="true">
                          <span className="wk-format-chip wk-format-chip--ppt">
                            <RiFilePpt2Line size={13} />
                            PPTX
                          </span>
                          <span className="wk-format-chip wk-format-chip--pdf">
                            <RiFilePdf2Line size={13} />
                            PDF
                          </span>
                        </span>
                        <span className="wk-btn">{tr('导入文件')}</span>
                      </div>
                    </div>
                  </div>
                </section>
              ) : (
                <>
                  {/* Level 1 Sub-Navigation Bar */}
                  <div
                    className={`overview-toolbar wk-overview-toolbar${
                      (overviewTab === 'spaces' &&
                        (activeProjects.some((w) => w.pinned) || archivedProjects.length > 0)) ||
                      (overviewTab === 'all' &&
                        (activeSourceKinds.length > 1 ||
                          activeProjects.length >= 1 ||
                          uncategorizedProposals.length > 0))
                        ? ' is-dense'
                        : ''
                    }`}
                  >
                    <div className="overview-toolbar__group">
                      <SegmentedTabs<OverviewTab>
                        label={tr('项目空间视图切换')}
                        idPrefix="wk"
                        value={overviewTab}
                        onChange={setOverviewTab}
                        items={[
                          { value: 'spaces', label: tr('项目空间'), count: activeProjects.length },
                          { value: 'inbox', label: tr('未归类文稿'), count: uncategorizedProposals.length },
                          { value: 'all', label: tr('全部文稿'), count: allProposals.length },
                        ]}
                      />

                      {overviewTab === 'spaces' && activeProjects.some((w) => w.pinned) && (
                        <div className="wk-pills wk-pills--compact" role="group" aria-label={tr('筛选项目空间')}>
                          <button
                            type="button"
                            aria-pressed={spaceFilter === 'all'}
                            className={`wk-pill ${spaceFilter === 'all' ? 'is-active' : ''}`}
                            onClick={() => setSpaceFilter('all')}
                          >
                            {tr('全部')}
                          </button>
                          <button
                            type="button"
                            aria-pressed={spaceFilter === 'pinned'}
                            className={`wk-pill ${spaceFilter === 'pinned' ? 'is-active' : ''}`}
                            onClick={() => setSpaceFilter('pinned')}
                          >
                            {tr('已置顶')}
                          </button>
                        </div>
                      )}

                      {overviewTab === 'all' && activeSourceKinds.length > 1 && (
                        <div className="wk-pills wk-pills--compact" role="group" aria-label={tr('按来源筛选')}>
                          {(
                            [
                              ['all', tr('全部来源')],
                              ...(sourceCounts.studio > 0 ? [['studio', tr('创作坊')] as const] : []),
                              ...(sourceCounts.ppt > 0 ? [['ppt', 'PPTX'] as const] : []),
                              ...(sourceCounts.pdf > 0 ? [['pdf', 'PDF'] as const] : []),
                            ] as Array<[ProposalSourceFilter, string]>
                          ).map(([id, label]) => (
                            <button
                              key={id}
                              type="button"
                              aria-pressed={propSourceFilter === id}
                              className={`wk-pill ${propSourceFilter === id ? 'is-active' : ''}`}
                              onClick={() => setPropSourceFilter(id)}
                            >
                              {label}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>

                    <div className="overview-toolbar__group overview-toolbar__group--end">
                      {overviewTab === 'spaces' && archivedProjects.length > 0 && (
                        <button
                          type="button"
                          className="wk-archive-toggle"
                          onClick={() => setShowArchived((v) => !v)}
                        >
                          <RiArchiveLine size={13} />
                          <span>{showArchived ? tr('收起已归档') : tr('已归档 {0}', archivedProjects.length)}</span>
                        </button>
                      )}

                      {overviewTab === 'all' && (activeProjects.length >= 1 || uncategorizedProposals.length > 0) && (() => {
                        const selectedFilterProject =
                          propProjectFilter !== 'all' && propProjectFilter !== '__uncategorized__'
                            ? activeProjects.find((w) => w.id === propProjectFilter) ?? null
                            : null;
                        const isFiltered = propProjectFilter !== 'all';
                        const triggerLabel =
                          propProjectFilter === '__uncategorized__'
                            ? tr('未归类')
                            : selectedFilterProject
                              ? selectedFilterProject.name
                              : tr('全部项目');
                        return (
                          <div className="wk-proj-filter-wrap">
                            <Dropdown
                              trigger={['click']}
                              placement="bottomLeft"
                              open={projFilterOpen}
                              onOpenChange={setProjFilterOpen}
                              popupRender={() => (
                                <div
                                  className="wk-proj-filter-menu wiki-portal-scope"
                                  role="listbox"
                                  aria-label={tr('按项目筛选')}
                                >
                                  <button
                                    type="button"
                                    role="option"
                                    aria-selected={propProjectFilter === 'all'}
                                    className={`wk-proj-filter-item ${propProjectFilter === 'all' ? 'is-selected' : ''}`}
                                    onClick={() => {
                                      setPropProjectFilter('all');
                                      setProjFilterOpen(false);
                                    }}
                                  >
                                    <span className="wk-proj-filter-item__ico" aria-hidden="true">
                                      <RiFolder3Line size={14} />
                                    </span>
                                    <span className="wk-proj-filter-item__name">{tr('全部项目')}</span>
                                    <span className="wk-proj-filter-item__meta">{allProposals.length}</span>
                                    {propProjectFilter === 'all' && (
                                      <RiCheckLine size={13} className="wk-proj-filter-item__check" />
                                    )}
                                  </button>

                                  {activeProjects.length > 0 && <div className="wk-proj-filter-divider" />}

                                  {activeProjects.map((w) => {
                                    const isSel = propProjectFilter === w.id;
                                    const count = proposalsByProject.get(w.id)?.length ?? 0;
                                    return (
                                      <button
                                        key={w.id}
                                        type="button"
                                        role="option"
                                        aria-selected={isSel}
                                        className={`wk-proj-filter-item ${isSel ? 'is-selected' : ''}`}
                                        onClick={() => {
                                          setPropProjectFilter(w.id);
                                          setProjFilterOpen(false);
                                        }}
                                      >
                                        <span className="wk-proj-filter-item__ico" aria-hidden="true">
                                          <ProjectIcon icon={w.icon} size={14} />
                                        </span>
                                        <span className="wk-proj-filter-item__name">{w.name}</span>
                                        <span className="wk-proj-filter-item__meta">{count}</span>
                                        {isSel && <RiCheckLine size={13} className="wk-proj-filter-item__check" />}
                                      </button>
                                    );
                                  })}

                                  {uncategorizedProposals.length > 0 && (
                                    <>
                                      <div className="wk-proj-filter-divider" />
                                      <button
                                        type="button"
                                        role="option"
                                        aria-selected={propProjectFilter === '__uncategorized__'}
                                        className={`wk-proj-filter-item ${
                                          propProjectFilter === '__uncategorized__' ? 'is-selected' : ''
                                        }`}
                                        onClick={() => {
                                          setPropProjectFilter('__uncategorized__');
                                          setProjFilterOpen(false);
                                        }}
                                      >
                                        <span className="wk-proj-filter-item__ico" aria-hidden="true">
                                          <RiInboxLine size={14} />
                                        </span>
                                        <span className="wk-proj-filter-item__name">{tr('未归类')}</span>
                                        <span className="wk-proj-filter-item__meta">
                                          {uncategorizedProposals.length}
                                        </span>
                                        {propProjectFilter === '__uncategorized__' && (
                                          <RiCheckLine size={13} className="wk-proj-filter-item__check" />
                                        )}
                                      </button>
                                    </>
                                  )}
                                </div>
                              )}
                            >
                              <div
                                className={`wk-proj-filter-pill ${isFiltered ? 'is-selected' : ''} ${
                                  projFilterOpen ? 'is-open' : ''
                                }`}
                              >
                                <button
                                  type="button"
                                  className="wk-proj-filter-pill__btn"
                                  aria-haspopup="listbox"
                                  aria-expanded={projFilterOpen}
                                >
                                  <span className="wk-proj-filter-pill__ico" aria-hidden="true">
                                    {selectedFilterProject ? (
                                      <ProjectIcon icon={selectedFilterProject.icon} size={13} />
                                    ) : propProjectFilter === '__uncategorized__' ? (
                                      <RiInboxLine size={13} />
                                    ) : (
                                      <RiFolder3Line size={13} />
                                    )}
                                  </span>
                                  <span className="wk-proj-filter-pill__label">{triggerLabel}</span>
                                  {!isFiltered && (
                                    <RiArrowDownSLine
                                      size={13}
                                      className="wk-proj-filter-pill__chev"
                                      aria-hidden="true"
                                    />
                                  )}
                                </button>
                                {isFiltered && (
                                  <button
                                    type="button"
                                    className="wk-proj-filter-pill__clear"
                                    aria-label={tr('重置项目筛选')}
                                    title={tr('查看全部项目')}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setPropProjectFilter('all');
                                      setProjFilterOpen(false);
                                    }}
                                  >
                                    <RiCloseLine size={12} />
                                  </button>
                                )}
                              </div>
                            </Dropdown>
                          </div>
                        );
                      })()}

                      <OverviewSearch
                        label={tr('搜索项目空间或文稿')}
                        placeholder={
                          overviewTab === 'spaces'
                            ? tr('搜索项目空间…')
                            : overviewTab === 'inbox'
                              ? tr('搜索未归类文稿…')
                              : tr('搜索全部文稿…')
                        }
                        value={propQuery}
                        onChange={setPropQuery}
                      />
                    </div>
                    <div className="overview-toolbar__view">
                      <ViewToggle value={overviewViewMode} onChange={setOverviewViewMode} />
                    </div>
                  </div>

                  <ErrorBoundary
                    label={tr('项目空间列表')}
                    resetKey={`${overviewTab}:${spaceFilter}:${showArchived}:${overviewViewMode}`}
                  >
                  {/* ── Tab 1: Pure Project Spaces Gallery FIRST + Quiet Collapsible Uncategorized Inbox Strip Below ── */}
                  {overviewTab === 'spaces' && (
                    <section
                      id="wk-tabpanel-spaces"
                      role="tabpanel"
                      aria-labelledby="wk-tab-spaces"
                      className="wk-ov-section"
                    >
                      {debouncedPropQuery.trim() && filteredProjects.length === 0 ? (
                        <div className="wk-empty-box">
                          <RiSearchLine size={18} />
                          <div>{tr('未找到与「{0}」匹配的项目空间', debouncedPropQuery.trim())}</div>
                          <div style={{ display: 'flex', gap: 8 }}>
                            <button type="button" className="wk-btn" onClick={() => setPropQuery('')}>
                              {tr('清除搜索')}
                            </button>
                            {filteredUncategorized.length > 0 && (
                              <button
                                type="button"
                                className="wk-btn wk-btn--ghost"
                                onClick={() => setOverviewTab('inbox')}
                              >
                                {tr('查看 {0} 份匹配的未归类文稿', filteredUncategorized.length)}
                              </button>
                            )}
                          </div>
                        </div>
                      ) : (
                        <div className={`wk-spaces-grid ${overviewViewMode === 'list' ? 'is-list' : ''}`}>
                          {filteredProjects.map((w) => {
                            const dragHandlers = getProjectDragHandlers(w.id);
                            return (
                              <ProjectSpaceCard
                                key={w.id}
                                project={w}
                                proposals={proposalsByProject.get(w.id) ?? EMPTY_PROJECT_PROPOSALS}
                                pendingMemoryCount={pendingMemoriesByProject.get(w.id) ?? 0}
                                viewMode={overviewViewMode}
                                canAcceptDrop={Boolean(draggingProposalKey)}
                                isDragOver={dragOverProjectId === w.id}
                                onDragEnterProject={dragHandlers.enter}
                                onDragLeaveProject={dragHandlers.leave}
                                onDropProposal={dragHandlers.drop}
                                onOpen={handleOpenProjectCard}
                                onOpenChat={handleOpenProjectChat}
                                onNewPpt={handleNewPptInProjectCard}
                                onTogglePin={handleTogglePinProject}
                                onEdit={openEditMetaModal}
                                onCopyPath={handleCopyProjectPath}
                                onCopyAgentGuide={handleCopyProjectAgentGuide}
                                onArchive={handleArchiveProject}
                                onDelete={confirmDeleteProject}
                              />
                            );
                          })}

                          {!debouncedPropQuery.trim() && (
                            <button
                              type="button"
                              className={`wk-space-new-card ${overviewViewMode === 'list' ? 'is-list' : ''}`}
                              onClick={openCreateModal}
                            >
                              <span className="wk-space-new-card__stage">
                                <span className="wk-space-new-card__ico" aria-hidden="true">
                                  <RiAddLine size={18} />
                                </span>
                                <strong>{tr('新建项目空间')}</strong>
                              </span>
                            </button>
                          )}
                        </div>
                      )}

                      {(debouncedPropQuery.trim() ? filteredUncategorized : uncategorizedProposals).length > 0 && (() => {
                        const shelfProposals = debouncedPropQuery.trim()
                          ? filteredUncategorized
                          : uncategorizedProposals;
                        return (
                          <div className={`wk-inbox-shelf ${inboxShelfExpanded ? 'is-open' : 'is-collapsed'}`}>
                            <div className="wk-inbox-shelf__head">
                              <button
                                type="button"
                                className="wk-inbox-shelf__toggle"
                                aria-expanded={inboxShelfExpanded}
                                onClick={() => setInboxShelfExpanded((v) => !v)}
                              >
                                <RiArrowDownSLine
                                  size={14}
                                  className="wk-inbox-shelf__chev"
                                  aria-hidden="true"
                                />
                                <strong>{tr('未归类文稿')}</strong>
                                <span className="wk-inbox-shelf__count">{shelfProposals.length}</span>
                                <span className="wk-inbox-shelf__hint">
                                  {draggingProposalKey
                                    ? tr('拖放到上方任意项目卡片即可归类')
                                    : debouncedPropQuery.trim()
                                      ? tr('匹配到 {0} 份暂存文稿', shelfProposals.length)
                                      : tr('拖入上方项目归类，或由 AI 自动分组')}
                                </span>
                              </button>

                              <div className="wk-inbox-shelf__acts">
                                {!hasClusterAiConfig && (
                                  <span className="wk-ai-config-hint wk-ai-config-hint--compact">
                                    <RiSettings3Line size={12} aria-hidden="true" />
                                    <span>{t('未配置模型', 'No model')}</span>
                                    <button
                                      type="button"
                                      className="wk-ai-config-hint__btn"
                                      onClick={onOpenSettings}
                                    >
                                      {t('去配置', 'Configure')}
                                    </button>
                                  </span>
                                )}
                                <Tooltip title={aiNoKeyTooltip}>
                                  <span className="wk-tooltip-wrap">
                                    <button
                                      type="button"
                                      className="wk-inbox-ai-pill"
                                      disabled={!hasClusterAiConfig || clusterLoading || clusterApplying}
                                      onClick={() => {
                                        setInboxShelfExpanded(true);
                                        void handleRequestClusters();
                                      }}
                                    >
                                      {clusterLoading ? (
                                        <RiLoader4Line size={13} className="spin" />
                                      ) : (
                                        <RiSparkling2Line size={13} className="wk-inbox-ai-pill__ico" />
                                      )}
                                      <span>{clusterLoading ? tr('分析中…') : tr('AI 智能分组')}</span>
                                    </button>
                                  </span>
                                </Tooltip>
                                <button
                                  type="button"
                                  className="wk-ghost-btn"
                                  onClick={() => setOverviewTab('inbox')}
                                >
                                  <span>{tr('查看未归类文稿')}</span>
                                  <RiArrowRightLine size={12} />
                                </button>
                              </div>
                            </div>

                            {inboxShelfExpanded && (
                              <div className="wk-inbox-shelf__body">
                                {renderClusterPanel(true)}

                                <div className="wk-inbox-mini-row">
                                  {shelfProposals.slice(0, 6).map((prop) => {
                                    const dupSuffix = inboxDuplicateSuffixes.get(prop.key);
                                    return (
                                    <div
                                      key={prop.key}
                                      draggable
                                      className={`wk-inbox-mini ${
                                        draggingProposalKey === prop.key ? 'is-dragging' : ''
                                      }`}
                                      onDragStart={(e) => {
                                        setDraggingProposalKey(prop.key);
                                        e.dataTransfer.effectAllowed = 'move';
                                        e.dataTransfer.setData('text/aside-proposal', prop.key);
                                      }}
                                      onDragEnd={() => {
                                        setDraggingProposalKey(null);
                                        setDragOverProjectId(null);
                                      }}
                                    >
                                      <LazyInboxMiniThumb proposal={prop} />
                                      <div className="wk-inbox-mini__copy">
                                        <div className="wk-inbox-mini__title-row">
                                          <button
                                            type="button"
                                            className="wk-inbox-mini__title"
                                            title={dupSuffix ? `${prop.title} · ${dupSuffix}` : prop.title}
                                            onClick={() => {
                                              if (prop.studio) onOpenStudioProject(prop.studio.id, null);
                                              else if (prop.deck) onOpenDeck(prop.deck.id);
                                            }}
                                          >
                                            {prop.title}
                                          </button>
                                          {dupSuffix && (
                                            <span className="wk-inbox-mini__dup" title={dupSuffix}>
                                              {dupSuffix}
                                            </span>
                                          )}
                                        </div>
                                        <div className="wk-inbox-mini__meta">
                                          {prop.sourceKind === 'studio'
                                            ? tr('创作坊')
                                            : prop.sourceKind === 'ppt'
                                              ? 'PPTX'
                                              : 'PDF'}
                                          {prop.slideCount > 0 ? (' ' + tr('· {0} 页', prop.slideCount)) : ''}
                                        </div>
                                      </div>
                                      {activeProjects.length > 0 && (
                                        <Dropdown
                                          trigger={['click']}
                                          placement="bottomRight"
                                          menu={{
                                            items: activeProjects.map((w) => ({
                                              key: w.id,
                                              icon: <ProjectIcon icon={w.icon} size={13} />,
                                              label: w.name,
                                              onClick: () => void handleAssignProposalToProject(prop, w.id),
                                            })),
                                          }}
                                        >
                                          <button type="button" className="wk-inbox-mini__assign">
                                            <span>{tr('归入')}</span>
                                            <RiArrowDownSLine size={12} />
                                          </button>
                                        </Dropdown>
                                      )}
                                    </div>
                                    );
                                  })}
                                </div>

                                {shelfProposals.length > 6 && (
                                  <div className="wk-inbox-shelf__foot">
                                    <button
                                      type="button"
                                      className="wk-inbox-shelf__more"
                                      onClick={() => setOverviewTab('inbox')}
                                    >
                                      <span>{tr('查看其余 {0} 份未归类文稿', shelfProposals.length - 6)}</span>
                                      <RiArrowRightLine size={13} />
                                    </button>
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        );
                      })()}

                      {showArchived && archivedProjects.length > 0 && (
                        <div className="wk-group-card">
                          {archivedProjects.map((w) => (
                            <div key={w.id} className="wk-group-row">
                              <ProjectIcon icon={w.icon} size={15} className="wk-proj-icon" />
                              <div className="wk-row-copy">
                                <strong>{w.name}</strong>
                                <span>
                                  {tr('{0} 份 PPT · {1} 份资料 · {2} 条真题', proposalCounts.byProject.get(w.id) ?? 0, w.rawCount, w.qaCount)}
                                </span>
                              </div>
                              <button
                                type="button"
                                className="wk-btn wk-btn--ghost"
                                onClick={() => void openProjectDetail(w.id)}
                              >
                                {tr('查看')}
                              </button>
                              <button
                                type="button"
                                className="wk-btn"
                                onClick={() => void runWikiAction(() => api.wikiUpdateMeta(w.id, { archived: false }))}
                              >
                                <RiInboxUnarchiveLine size={13} />
                                <span>{tr('恢复')}</span>
                              </button>
                            </div>
                          ))}
                        </div>
                      )}
                    </section>
                  )}

                  {/* ── Tab 2: Uncategorized Inbox + Manual Batch Categorization + AI Smart Grouping ── */}
                  {overviewTab === 'inbox' && (
                    <section
                      id="wk-tabpanel-inbox"
                      role="tabpanel"
                      aria-labelledby="wk-tab-inbox"
                      className="wk-ov-section"
                    >
                      <div className="wk-inbox-bar">
                        <span className="wk-inbox-bar__hint">
                          {isInboxSelecting
                            ? t(
                                '点击卡片或勾选框批量选择文稿，在底部操作栏一键归入已有项目或合并新建项目',
                                'Click cards or checkboxes to select decks, then move or merge them from the bar below',
                              )
                            : tr('首页随手新建或导入的文稿暂存于此，可单份归入项目、转为新项目，或由 AI 按主题自动分组')}
                        </span>
                        <div className="wk-inbox-bar__acts">
                          {uncategorizedProposals.length > 0 && (
                            <button
                              type="button"
                              className={`wk-inbox-batch-toggle ${isInboxSelecting ? 'is-active' : ''}`}
                              aria-pressed={isInboxSelecting}
                              disabled={Boolean(inboxBatchBusy)}
                              onClick={() => {
                                if (isInboxSelecting) {
                                  handleExitInboxBatch();
                                } else {
                                  setInboxBatchMode(true);
                                }
                              }}
                            >
                              <RiCheckboxMultipleLine size={13} aria-hidden="true" />
                              <span>
                                {isInboxSelecting
                                  ? t('退出批量整理', 'Done')
                                  : t('批量整理', 'Batch organize')}
                              </span>
                            </button>
                          )}

                          {!hasClusterAiConfig && uncategorizedProposals.length > 0 && (
                            <span className="wk-ai-config-hint" role="note">
                              <RiSettings3Line size={12} aria-hidden="true" />
                              <span>{t('未配置模型服务', 'No model configured')}</span>
                              <button
                                type="button"
                                className="wk-ai-config-hint__btn"
                                onClick={onOpenSettings}
                              >
                                {t('去配置', 'Configure')}
                              </button>
                            </span>
                          )}

                          <Tooltip title={aiNoKeyTooltip}>
                            <span className="wk-tooltip-wrap">
                              <button
                                type="button"
                                className="wk-inbox-ai-pill wk-inbox-bar__ai"
                                disabled={
                                  !hasClusterAiConfig ||
                                  clusterLoading ||
                                  clusterApplying ||
                                  uncategorizedProposals.length === 0
                                }
                                onClick={() => void handleRequestClusters()}
                              >
                                {clusterLoading ? (
                                  <RiLoader4Line size={13} className="spin" />
                                ) : (
                                  <RiSparkling2Line size={13} className="wk-inbox-ai-pill__ico" />
                                )}
                                <span>{clusterLoading ? tr('正在分析主题…') : tr('AI 智能分组')}</span>
                              </button>
                            </span>
                          </Tooltip>
                        </div>
                      </div>

                      {renderClusterPanel(false)}

                      {uncategorizedProposals.length === 0 ? (
                        <div className="wk-empty-box">
                          <RiCheckLine size={20} />
                          <div>{tr('暂无未归类文稿，所有文稿都已归入项目空间。')}</div>
                          <button type="button" className="wk-btn" onClick={() => setOverviewTab('spaces')}>
                            {tr('返回项目空间')}
                          </button>
                        </div>
                      ) : filteredUncategorized.length === 0 ? (
                        <div className="wk-empty-box">
                          <RiSearchLine size={18} />
                          <div>{tr('未找到与「{0}」匹配的未归类文稿', propQuery)}</div>
                          <button type="button" className="wk-btn" onClick={() => setPropQuery('')}>
                            {tr('清除搜索')}
                          </button>
                        </div>
                      ) : (
                        <div
                          className={`wk-prop-grid wk-prop-grid--overview ${overviewViewMode === 'list' ? 'is-list' : ''} ${
                            showInboxBatchBar ? 'has-batchbar' : ''
                          }`}
                        >
                          {filteredUncategorized.map((prop) => {
                            const isSelected = selectedProposalKeys.has(prop.key);
                            const dupSuffix = inboxDuplicateSuffixes.get(prop.key) ?? null;
                            const inboxActions = !isInboxSelecting ? (
                              <div className="wk-inbox-item__bar">
                                {activeProjects.length > 0 ? (
                                  <Dropdown
                                    trigger={['click']}
                                    menu={{
                                      items: activeProjects.map((w) => ({
                                        key: w.id,
                                        icon: <ProjectIcon icon={w.icon} size={13} />,
                                        label: w.name,
                                        onClick: () => void handleAssignProposalToProject(prop, w.id),
                                      })),
                                    }}
                                  >
                                    <button type="button" className="wk-inbox-act-btn">
                                      <RiFolderTransferLine size={12} />
                                      <span>{tr('归入项目')}</span>
                                      <RiArrowDownSLine size={12} />
                                    </button>
                                  </Dropdown>
                                ) : null}
                                <button
                                  type="button"
                                  className="wk-inbox-act-btn wk-inbox-act-btn--promote"
                                  disabled={promotingKey === prop.key}
                                  onClick={() => void handlePromoteProposalToProject(prop)}
                                >
                                  {promotingKey === prop.key ? (
                                    <RiLoader4Line size={12} className="spin" />
                                  ) : (
                                    <RiFolderAddLine size={12} />
                                  )}
                                  <span>{tr('转为新项目')}</span>
                                </button>
                              </div>
                            ) : null;
                            return (
                              <div
                                key={prop.key}
                                className={`wk-inbox-item ${overviewViewMode === 'list' ? 'is-list' : ''}`}
                              >
                                <ProposalCard
                                  proposal={prop}
                                  projects={wikis}
                                  projectBadge={null}
                                  viewMode={overviewViewMode}
                                  listActions={overviewViewMode === 'list' ? inboxActions : undefined}
                                  busy={anyBusy}
                                  studioHasKey={studioHasKey}
                                  currentProjectId={null}
                                  selectable
                                  selecting={isInboxSelecting}
                                  selected={isSelected}
                                  onToggleSelect={handleToggleSelectProposal}
                                  duplicateMetaSuffix={dupSuffix}
                                  onOpenStudio={(sid) => onOpenStudioProject(sid, null)}
                                  onOpenDeck={onOpenDeck}
                                  onStartDeckShow={onStartDeckShow}
                                  onDeleteDeck={onDeleteDeck}
                                  onStartedStudio={(sid) => onOpenStudioProject(sid, null)}
                                  onRefresh={onRefreshLists}
                                />
                                {overviewViewMode !== 'list' && inboxActions}
                              </div>
                            );
                          })}
                        </div>
                      )}

                      {showInboxBatchBar && (
                        <div
                          className="wk-batchbar"
                          role="region"
                          aria-label={t('批量整理操作栏', 'Batch organize bar')}
                        >
                          <div className="wk-batchbar__left">
                            <span className="wk-batchbar__count">
                              {uiLocale() === 'en' ? (
                                <>
                                  <strong>{selectedProposalKeys.size}</strong> selected
                                </>
                              ) : (
                                <>
                                  已选 <strong>{selectedProposalKeys.size}</strong> 份
                                </>
                              )}
                            </span>
                            <button
                              type="button"
                              className="wk-batchbar__link"
                              disabled={filteredUncategorized.length === 0 || inboxBatchBusy !== null}
                              onClick={handleToggleSelectAllInbox}
                            >
                              {allFilteredInboxSelected
                                ? t('取消全选', 'Deselect all')
                                : t('全选当前', 'Select all')}
                            </button>
                            {selectedProposalKeys.size > 0 && (
                              <button
                                type="button"
                                className="wk-batchbar__link"
                                disabled={inboxBatchBusy !== null}
                                onClick={handleClearInboxSelection}
                              >
                                {t('清空选择', 'Clear')}
                              </button>
                            )}
                          </div>

                          <div className="wk-batchbar__acts">
                            <Tooltip
                              title={
                                activeProjects.length === 0
                                  ? t(
                                      '暂无已有项目空间，可点击右侧「合并新建项目」',
                                      'No existing projects yet — use “Merge into new project”',
                                    )
                                  : undefined
                              }
                            >
                              <span className="wk-tooltip-wrap">
                                <Dropdown
                                  trigger={['click']}
                                  placement="topLeft"
                                  open={batchAssignMenuOpen}
                                  onOpenChange={(open) => {
                                    if (
                                      open &&
                                      (selectedProposalKeys.size === 0 ||
                                        activeProjects.length === 0 ||
                                        inboxBatchBusy !== null)
                                    ) {
                                      return;
                                    }
                                    setBatchAssignMenuOpen(open);
                                  }}
                                  popupRender={() => (
                                    <div
                                      className="wk-proj-filter-menu wk-batch-assign-menu wiki-portal-scope"
                                      role="listbox"
                                      aria-label={t('选择归入的目标项目', 'Choose destination project')}
                                    >
                                      {activeProjects.map((w) => {
                                        const count = proposalsByProject.get(w.id)?.length ?? 0;
                                        return (
                                          <button
                                            key={w.id}
                                            type="button"
                                            role="option"
                                            aria-selected={false}
                                            className="wk-proj-filter-item"
                                            onClick={() => void handleBatchAssignToProject(w.id)}
                                          >
                                            <span className="wk-proj-filter-item__ico" aria-hidden="true">
                                              <ProjectIcon icon={w.icon} size={14} />
                                            </span>
                                            <span className="wk-proj-filter-item__name">{w.name}</span>
                                            <span className="wk-proj-filter-item__meta">{count}</span>
                                          </button>
                                        );
                                      })}
                                    </div>
                                  )}
                                >
                                  <button
                                    type="button"
                                    className="wk-batchbar__btn"
                                    aria-haspopup="listbox"
                                    aria-expanded={batchAssignMenuOpen}
                                    disabled={
                                      selectedProposalKeys.size === 0 ||
                                      activeProjects.length === 0 ||
                                      inboxBatchBusy !== null
                                    }
                                  >
                                    {inboxBatchBusy === 'assign' ? (
                                      <RiLoader4Line size={13} className="spin" aria-hidden="true" />
                                    ) : (
                                      <RiFolderTransferLine size={13} aria-hidden="true" />
                                    )}
                                    <span>{tr('归入项目')}</span>
                                    <RiArrowDownSLine size={13} aria-hidden="true" />
                                  </button>
                                </Dropdown>
                              </span>
                            </Tooltip>

                            <button
                              type="button"
                              className="wk-batchbar__btn wk-batchbar__btn--primary"
                              disabled={selectedProposalKeys.size === 0 || inboxBatchBusy !== null}
                              onClick={openMergeModal}
                            >
                              {inboxBatchBusy === 'merge' ? (
                                <RiLoader4Line size={13} className="spin" aria-hidden="true" />
                              ) : (
                                <RiFolderAddLine size={13} aria-hidden="true" />
                              )}
                              <span>{t('合并新建项目', 'Merge into new project')}</span>
                            </button>

                            <span className="wk-batchbar__sep" aria-hidden="true" />
                            <button
                              type="button"
                              className="wk-batchbar__exit"
                              disabled={inboxBatchBusy !== null}
                              onClick={handleExitInboxBatch}
                            >
                              {t('退出', 'Done')}
                            </button>
                          </div>
                        </div>
                      )}
                    </section>
                  )}

                  {/* ── Tab 3: All Decks Fallback Gallery ── */}
                  {overviewTab === 'all' && (
                    <section
                      id="wk-tabpanel-all"
                      role="tabpanel"
                      aria-labelledby="wk-tab-all"
                      className="wk-ov-section"
                    >
                      {allProposals.length === 0 ? (
                        <div className="wk-empty-box">
                          <p style={{ margin: 0 }}>
                            {tr('还没有任何文稿。你可以拖入本地 PPTX / PDF，或在 PPT 创作坊从零生成。')}
                          </p>
                          <div style={{ display: 'flex', gap: 8 }}>
                            <button
                              type="button"
                              className="wk-btn"
                              disabled={prepRunning}
                              onClick={() => onImportDeckInProject(null)}
                            >
                              <RiUploadCloud2Line size={14} />
                              <span>{tr('导入文稿')}</span>
                            </button>
                            <button type="button" className="wk-btn wk-btn--primary" onClick={onOpenStudio}>
                              <RiSparkling2Line size={14} />
                              <span>{tr('去 PPT 创作坊')}</span>
                            </button>
                          </div>
                        </div>
                      ) : filteredAllProposals.length === 0 ? (
                        <div className="wk-empty-box">
                          <RiSearchLine size={18} />
                          <p style={{ margin: 0 }}>
                            {propQuery.trim()
                              ? tr('未找到与「{0}」匹配的文稿', propQuery.trim())
                              : tr('当前筛选条件下暂无文稿')}
                          </p>
                          <button
                            type="button"
                            className="wk-btn"
                            onClick={() => {
                              setPropQuery('');
                              setPropSourceFilter('all');
                              setPropProjectFilter('all');
                            }}
                          >
                            {tr('重置筛选')}
                          </button>
                        </div>
                      ) : (
                        <div className={`wk-prop-grid wk-prop-grid--overview ${overviewViewMode === 'list' ? 'is-list' : ''}`}>
                          {filteredAllProposals.map((prop) => (
                            <ProposalCard
                              key={prop.key}
                              proposal={prop}
                              projects={wikis}
                              projectBadge={prop.projectId ? projectById.get(prop.projectId) ?? null : null}
                              viewMode={overviewViewMode}
                              busy={anyBusy}
                              studioHasKey={studioHasKey}
                              currentProjectId={prop.projectId}
                              duplicateMetaSuffix={allDuplicateSuffixes.get(prop.key) ?? null}
                              onOpenStudio={(sid) => onOpenStudioProject(sid, prop.projectId)}
                              onOpenDeck={onOpenDeck}
                              onOpenProject={(pid) => void openProjectDetail(pid)}
                              onStartDeckShow={onStartDeckShow}
                              onDeleteDeck={onDeleteDeck}
                              onStartedStudio={(sid) => onOpenStudioProject(sid, prop.projectId)}
                              onRefresh={onRefreshLists}
                            />
                          ))}
                        </div>
                      )}
                    </section>
                  )}
                  </ErrorBoundary>
                </>
              )}
            </div>
          </div>
        </>
      ) : (
        /* ── Level 2: Editorial Space (Centered Home / Focused Chat + Right Quiet Memory Rail + Editorial Sheet) ── */
        <>
          <header className={`wk-topbar wk-topbar--workspace wk-topbar--detail${sheetTarget ? '' : ' drag'}`}>
            <div className="wk-topbar__crumb wk-topbar__crumb--detail">
              {stageMode === 'chat' ? (
                <Tooltip title={tr('返回项目主页')}>
                  <button
                    type="button"
                    className="wk-crumb-btn no-drag"
                    aria-label={tr('返回项目主页')}
                    onClick={() => setStageMode('home')}
                  >
                    <RiArrowLeftLine size={15} aria-hidden="true" />
                    <span className="wk-topbar__btn-label">{tr('返回项目主页')}</span>
                  </button>
                </Tooltip>
              ) : (
                <Tooltip title={tr('项目空间')}>
                  <button
                    type="button"
                    className="wk-crumb-btn no-drag"
                    aria-label={tr('项目空间')}
                    onClick={() => void backToOverview()}
                  >
                    <RiArrowLeftLine size={15} aria-hidden="true" />
                    <span className="wk-topbar__btn-label">{tr('项目空间')}</span>
                  </button>
                </Tooltip>
              )}
              <span className="wk-crumb-sep" aria-hidden="true">
                /
              </span>
              <Dropdown
                trigger={['click']}
                menu={{
                  items: [
                    ...activeProjects.map((w) => ({
                      key: w.id,
                      label: (
                        <span className="wk-style-opt">
                          <ProjectIcon icon={w.icon} size={14} className="wk-proj-icon" />
                          <span>{w.name}</span>
                        </span>
                      ),
                      onClick: () => void openProjectDetail(w.id),
                    })),
                    { type: 'divider' as const },
                    {
                      key: '__new__',
                      icon: <RiAddLine size={14} />,
                      label: tr('新建项目空间…'),
                      onClick: openCreateModal,
                    },
                  ],
                }}
              >
                <button type="button" className="wk-wiki-switch no-drag" aria-label={tr('切换项目空间')}>
                  <ProjectIcon icon={activeWiki.icon} size={16} className="wk-proj-icon" />
                  <span className="wk-wiki-switch__name">{activeWiki.name}</span>
                  <RiArrowDownSLine size={15} className="wk-wiki-switch__chev" aria-hidden="true" />
                </button>
              </Dropdown>

              {stageMode === 'chat' && (
                <>
                  <span className="wk-crumb-sep wk-ed-crumb-sep" aria-hidden="true">
                    /
                  </span>
                  <span className="wk-ed-crumb-cur no-drag">{tr('对话研判')}</span>
                </>
              )}

              {isBusyHere && busy ? (
                <span
                  className="wk-space-status wk-space-status--busy no-drag"
                  role="status"
                  title={busy.label}
                >
                  <RiLoader4Line size={12} className="spin" />
                  <span>
                    {busy.total && busy.total > 1
                      ? tr('编译中 {0}/{1}', busy.current ?? 1, busy.total)
                      : busy.kind === 'ingest'
                        ? tr('编译资料中')
                        : busy.kind === 'note'
                          ? tr('编译笔记中')
                          : tr('处理中')}
                  </span>
                </span>
              ) : activeWiki.conflicts.length > 0 ? (
                <button
                  type="button"
                  className="wk-space-status wk-space-status--warn no-drag"
                  onClick={() => handleSelectSheetTarget({ section: 'triage' })}
                >
                  <RiErrorWarningLine size={12} />
                  <span>{tr('{0} 处冲突', activeWiki.conflicts.length)}</span>
                </button>
              ) : activeProjectPendingMemories > 0 ? (
                <button
                  type="button"
                  className="wk-space-status wk-space-status--warn no-drag"
                  onClick={() => handleSelectSheetTarget({ section: 'triage' })}
                >
                  <RiVoiceprintLine size={12} />
                  <span>{tr('{0} 条待入库', activeProjectPendingMemories)}</span>
                </button>
              ) : activePagesCount > 0 ? (
                <span className="wk-space-status wk-space-status--ok no-drag">
                  <i aria-hidden="true" />
                  <span>{tr('已编译')}</span>
                </span>
              ) : (
                <span className="wk-space-status wk-space-status--idle no-drag">{tr('待投喂资料')}</span>
              )}
            </div>

            <span className="wk-spacer" />

            <div className="wk-topbar__actions no-drag">
              <Tooltip title={tr('制作 PPT')}>
                <button
                  type="button"
                  className="wk-btn wk-btn--ghost wk-topbar-ghost-btn"
                  aria-label={tr('制作 PPT')}
                  onClick={() => jumpToStudioNewPpt(activeWiki.id)}
                >
                  <RiSlideshow2Line size={15} aria-hidden="true" />
                  <span className="wk-topbar__btn-label">{tr('制作 PPT')}</span>
                </button>
              </Tooltip>

              <Dropdown
                trigger={['click']}
                placement="bottomRight"
                menu={{
                  items: [
                    {
                      key: 'rec-online',
                      icon: <RiVoiceprintLine size={14} />,
                      label: tr('发起线上双路录音'),
                      disabled: Boolean(meetingState?.recording),
                      onClick: () => void handleStartProjectMeeting('online'),
                    },
                    {
                      key: 'rec-offline',
                      icon: <RiMicLine size={14} />,
                      label: tr('发起线下静默录音'),
                      disabled: Boolean(meetingState?.recording),
                      onClick: () => void handleStartProjectMeeting('offline'),
                    },
                    {
                      key: 'import-audio',
                      icon: <RiUploadCloud2Line size={14} />,
                      label: tr('导入历史会议录音…'),
                      onClick: () => void handleImportProjectMeetingAudio(),
                    },
                  ],
                }}
              >
                <Tooltip title={tr('录新会议')}>
                  <button
                    type="button"
                    className="wk-btn wk-btn--ghost wk-topbar-ghost-btn"
                    aria-label={tr('录新会议')}
                  >
                    <RiVoiceprintLine size={15} aria-hidden="true" />
                    <span className="wk-topbar__btn-label">{tr('录新会议')}</span>
                  </button>
                </Tooltip>
              </Dropdown>

              <Tooltip
                title={
                  memoryRailOpen
                    ? tr('收起右侧项目记忆索引栏 ({0})', formatShortcutLabel('⌘J'))
                    : tr('展开右侧项目记忆索引栏 ({0})', formatShortcutLabel('⌘J'))
                }
                placement="bottomRight"
              >
                <button
                  type="button"
                  className={`wk-btn wk-btn--ghost wk-kb-toggle-btn ${memoryRailOpen ? 'is-active' : ''}`}
                  aria-label={tr('项目记忆')}
                  aria-expanded={memoryRailOpen}
                  onClick={toggleMemoryRail}
                >
                  <RiSideBarLine size={15} aria-hidden="true" />
                  <span className="wk-topbar__btn-label">{tr('项目记忆')}</span>
                  {(activeWiki.conflicts.length > 0 || activeProjectPendingMemories > 0) && (
                    <span className="wk-kb-toggle-btn__dot" aria-hidden="true" />
                  )}
                  <kbd className="studio-kbd wk-copilot-kbd">{formatShortcutLabel('⌘J')}</kbd>
                </button>
              </Tooltip>

              <Dropdown
                trigger={['click']}
                placement="bottomRight"
                menu={{
                  items: [
                    {
                      key: 'choose-files',
                      icon: <RiUploadCloud2Line size={14} />,
                      label: tr('上传项目资料…'),
                      disabled: isBusyHere,
                      onClick: () => void runWikiAction(() => api.wikiChooseFiles(activeWiki.id)),
                    },
                    {
                      key: 'note',
                      icon: <RiStickyNoteAddLine size={14} />,
                      label: tr('粘贴口述笔记 / 背景…'),
                      onClick: () => setNoteModalOpen(true),
                    },
                    {
                      key: 'import-deck',
                      icon: <RiFilePpt2Line size={14} />,
                      label: tr('导入 PPTX / PDF 到本项目…'),
                      onClick: () => onImportDeckInProject(activeWiki.id),
                    },
                    { type: 'divider' },
                    {
                      key: 'meta',
                      icon: <RiEditLine size={14} />,
                      label: tr('编辑项目名称与简介…'),
                      onClick: () => openEditMetaModal(activeWiki),
                    },
                    ...(!activeWiki.archived
                      ? [
                          {
                            key: 'pin',
                            icon: <RiPushpin2Line size={14} />,
                            label: activeWiki.pinned ? tr('取消置顶') : tr('置顶项目'),
                            onClick: () =>
                              void runWikiAction(() => api.wikiUpdateMeta(activeWiki.id, { pinned: !activeWiki.pinned })),
                          },
                        ]
                      : []),
                    {
                      key: 'archive',
                      icon: activeWiki.archived ? <RiInboxUnarchiveLine size={14} /> : <RiArchiveLine size={14} />,
                      label: activeWiki.archived ? tr('从归档恢复') : tr('归档项目'),
                      onClick: () =>
                        void runWikiAction(() => api.wikiUpdateMeta(activeWiki.id, { archived: !activeWiki.archived })),
                    },
                    {
                      key: 'copy-dir-path',
                      icon: <RiFileCopyLine size={14} />,
                      label: tr('复制知识库目录地址'),
                      onClick: () => void handleCopyWikiPath(activeWiki.id, { kind: 'dir' }, 'drawer:path'),
                    },
                    {
                      key: 'copy-agent-guide',
                      icon: <RiRobot2Line size={14} />,
                      label: tr('复制给外部 Agent 的读取指引'),
                      onClick: () => void handleCopyAgentGuide(activeWiki.id, 'drawer:path'),
                    },
                    {
                      key: 'finder',
                      icon: <RiFolderOpenLine size={14} />,
                      label: isWindowsChrome() ? tr('在资源管理器中打开资料目录') : tr('在 Finder 中打开资料目录'),
                      onClick: () => void runWikiAction(() => api.wikiOpenInFinder(activeWiki.id)),
                    },
                    { type: 'divider' },
                    {
                      key: 'delete',
                      danger: true,
                      icon: <RiDeleteBinLine size={14} />,
                      label: tr('删除项目…'),
                      onClick: () => confirmDeleteProject(activeWiki),
                    },
                  ],
                }}
              >
                <button type="button" className="wk-icon-btn" aria-label={tr('更多项目操作')}>
                  <RiMoreFill size={16} />
                </button>
              </Dropdown>

              <TopbarMiniButton
                sidebarCollapsed={sidebarCollapsed}
                inShow={inShow}
                onCollapseMini={onCollapseMini}
              />
            </div>
          </header>

          <div className={`wk-workspace wk-workspace--editorial ${memoryRailOpen ? 'has-rail' : ''}`}>
            {/* Center Primary Editorial Stage: Home ⇄ Focused Conversation */}
            <section className="wk-ed-stage" aria-label={tr('项目空间主画布')}>
              {isBusyHere && busy && (
                <div className="wk-ed-busy-bar" role="status">
                  <RiLoader4Line size={13} className="spin" />
                  <span>{busy.label}</span>
                </div>
              )}

              {stageMode === 'home' ? (
                <ErrorBoundary label={tr('项目主页')} resetKey={`${activeWiki.id}:home`}>
                  <ProjectEditorialHome
                    project={activeWiki}
                    allProjects={wikis}
                    proposals={activeProjectProposals}
                    meetings={activeProjectMeetings}
                    activePagesCount={activePagesCount}
                    hasKey={apiKeySource !== 'none'}
                    llmModel={llmModel}
                    llmSettings={llmSettings}
                    llmProfiles={llmProfiles}
                    activeLlmProfileId={activeLlmProfileId}
                    studioAgent={studioAgent}
                    studioHasKey={studioHasKey}
                    prepRunning={prepRunning}
                    anyBusy={anyBusy}
                    activeChatTurn={activeChatTurn}
                    impactReport={activeImpactReport}
                    impactExpanded={impactExpanded}
                    dismissingImpact={dismissingImpact}
                    refreshingImpact={refreshingImpact}
                    onImpactExpandedChange={setImpactExpanded}
                    onDismissImpact={() => void handleDismissImpact()}
                    onRefreshImpact={() => void handleRefreshImpact()}
                    onFixImpactHit={handleFixImpactHit}
                    onEditMeta={() => openEditMetaModal(activeWiki)}
                    onOpenSettings={onOpenSettings}
                    onStartChatWithPrompt={(prompt) => handleStartChatFromHome(prompt)}
                    onOpenSession={(sid) => void handleOpenSession(sid)}
                    onResumeRunningChat={handleResumeRunningChat}
                    onOpenSheet={handleSelectSheetTarget}
                    onCreatePpt={(prompt) => jumpToStudioNewPpt(activeWiki.id, prompt)}
                    onImportDeck={() => onImportDeckInProject(activeWiki.id)}
                    onOpenStudio={(sid) => onOpenStudioProject(sid, activeWiki.id)}
                    onOpenDeck={onOpenDeck}
                    onStartDeckShow={onStartDeckShow}
                    onDeleteDeck={onDeleteDeck}
                    onStartedStudio={(sid) => onStartedStudioFromProject(activeWiki.id, sid)}
                    onRefreshLists={onRefreshLists}
                  />
                </ErrorBoundary>
              ) : (
                <ErrorBoundary
                  label={tr('项目研判对话')}
                  resetKey={`${activeWiki.id}:chat:${activeWiki.activeChatSessionId ?? ''}`}
                >
                  <ProjectChatPane
                    key={activeWiki.id}
                    project={activeWiki}
                    activePagesCount={activePagesCount}
                    hasKey={apiKeySource !== 'none'}
                    llmModel={llmModel}
                    llmSettings={llmSettings}
                    llmProfiles={llmProfiles}
                    activeLlmProfileId={activeLlmProfileId}
                    studioAgent={studioAgent}
                    activeChatTurn={activeChatTurn}
                    pendingPrompt={pendingChatPrompt && pendingChatPrompt.wikiId === activeWiki.id ? pendingChatPrompt : null}
                    onConsumePendingPrompt={handleConsumePendingPrompt}
                    knowledgeDrawerOpen={Boolean(sheetTarget)}
                    copilotMode
                    onOpenSettings={onOpenSettings}
                    onNavigateCitation={handleNavigateCitation}
                    onCreatePptWithIdea={handleCreatePptWithIdea}
                    onOpenExtractQa={handleOpenExtractQa}
                    onOpenSaveToWiki={handleOpenSaveToWiki}
                  />
                </ErrorBoundary>
              )}
            </section>

            {/* Right Quiet Project Memory Index Rail (288px, toggleable via ⌘J) */}
            {memoryRailOpen && (
              <ErrorBoundary label={tr('项目记忆索引')} compact resetKey={`${activeWiki.id}:rail`}>
                <ProjectMemoryRail
                  project={activeWiki}
                  meetings={activeProjectMeetings}
                  factLedger={factLedger}
                  impactReport={activeImpactReport}
                  isBusyHere={isBusyHere}
                  recordingActive={Boolean(meetingState?.recording)}
                  onOpenSheet={handleSelectSheetTarget}
                  onOpenImpact={handleOpenImpactFromRail}
                  onChooseFiles={() => void runWikiAction(() => api.wikiChooseFiles(activeWiki.id))}
                  onOpenNoteModal={() => setNoteModalOpen(true)}
                  onStartMeeting={(mode) => void handleStartProjectMeeting(mode)}
                  onDropFiles={handleDropFilesOnDetail}
                  onOpenGlobalAssets={
                    onOpenAssetLibrary ? (wikiId) => onOpenAssetLibrary(wikiId) : undefined
                  }
                />
              </ErrorBoundary>
            )}
          </div>

          {/* Frosted-Backdrop Full-Width Editorial Reader & Triage Sheet */}
          <ErrorBoundary
            label={tr('项目精读面板')}
            resetKey={`${activeWiki.id}:${sheetTarget?.section ?? 'closed'}:${sheetTarget?.section === 'wiki' ? sheetTarget.slug : ''}`}
          >
            <ProjectEditorialSheet
              project={activeWiki}
              allWikis={wikis}
              target={sheetTarget}
              meetings={activeProjectMeetings}
              recordingActive={Boolean(meetingState?.recording)}
              stanceChars={stanceChars}
              isBusyHere={isBusyHere}
              busy={isBusyHere ? busy : null}
              copiedPathKey={copiedPathKey}
              editingSlug={editingSlug}
              editDraft={editDraft}
              editBaseMarkdown={editBaseMarkdown}
              savingEdit={savingEdit}
              onStartEditPage={handleStartEditPage}
              onChangeEditDraft={setEditDraft}
              onCancelEditPage={handleCancelEditPage}
              onReloadExternalMarkdown={(md) => {
                setEditBaseMarkdown(md);
                setEditInitialDraft(md);
                setEditDraft(md);
              }}
              onSaveEditPage={handleSaveEditPage}
              qaBadges={qaBadges}
              qaBadgeFilter={qaBadgeFilter}
              qaQuery={qaQuery}
              filteredQa={filteredQa}
              highlightedQaId={highlightedQaId}
              onQaBadgeFilterChange={setQaBadgeFilter}
              onQaQueryChange={setQaQuery}
              onOpenQaModal={openQaModal}
              onDeleteQa={(qaId) => void runWikiAction(() => api.wikiDeleteQa(activeWiki.id, qaId))}
              rawQuery={rawQuery}
              filteredRawSources={filteredRawSources}
              loadingRawId={loadingRawId}
              checkingDeleteRawId={checkingDeleteRawId}
              onRawQueryChange={setRawQuery}
              onOpenRawPreview={(sid, loc) => void openRawPreview(sid, loc)}
              onRequestDeleteRaw={(src) => void handleRequestDeleteRaw(src)}
              onChooseFiles={() => void runWikiAction(() => api.wikiChooseFiles(activeWiki.id))}
              onOpenNoteModal={() => setNoteModalOpen(true)}
              onDropFiles={handleDropFilesOnDetail}
              onClickSourceChip={handleClickSourceChip}
              factLedger={factLedger}
              factLedgerLoading={factLedgerLoading}
              onRefreshFactLedger={() => loadFactLedger(activeWiki.id)}
              onAfterRestoreSnapshot={() => loadFactLedger(activeWiki.id)}
              highlightedConflictId={highlightedConflictId}
              onResolveConflict={(cfId, choice) =>
                void runWikiAction(() => api.wikiResolveConflict(activeWiki.id, cfId, choice))
              }
              onStartRecording={(mode) => void handleStartProjectMeeting(mode)}
              onImportAudio={() => void handleImportProjectMeetingAudio()}
              onOpenMeeting={(mid) => void handleOpenProjectMeeting(mid)}
              onOpenStudioProject={(sid, wid) => onOpenStudioProject(sid, wid ?? activeWiki.id)}
              onOpenGlobalAssets={
                onOpenAssetLibrary ? (wid) => onOpenAssetLibrary(wid ?? activeWiki.id) : undefined
              }
              onGoLive={onGoLive}
              onCopyWikiPath={(t, key) => void handleCopyWikiPath(activeWiki.id, t, key)}
              onCopyAgentGuide={(key) => void handleCopyAgentGuide(activeWiki.id, key)}
              onOpenFinder={() => void runWikiAction(() => api.wikiOpenInFinder(activeWiki.id))}
              onAskInChat={handleAskInChat}
              onSelectTarget={handleSelectSheetTarget}
              onClose={handleCloseSheet}
              quickIngestSlot={
                <WikiQuickIngestDock disabled={isBusyHere} onSubmitText={handleQuickIngestText} />
              }
            />
          </ErrorBoundary>
        </>
      )}

      {/* Create / Edit Project Modal */}
      <Modal
        rootClassName="wiki-portal-scope"
        open={metaModalOpen}
        title={metaEditId ? tr('编辑项目空间信息') : tr('新建项目空间')}
        onCancel={() => !savingMeta && setMetaModalOpen(false)}
        closable={!savingMeta}
        maskClosable={!savingMeta}
        keyboard={!savingMeta}
        width={460}
        footer={[
          <Button key="cancel" onClick={() => setMetaModalOpen(false)} disabled={savingMeta}>
            {tr('取消')}
          </Button>,
          <Button key="ok" type="primary" loading={savingMeta} onClick={() => void submitMeta()}>
            {metaEditId ? tr('保存') : tr('创建项目空间')}
          </Button>,
        ]}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14, paddingTop: 6 }}>
          <label className="field">
            <span className="field__label">{tr('项目名称')}</span>
            <Input
              value={metaName}
              onChange={(e) => setMetaName(e.target.value)}
              onPressEnter={(e) => {
                if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                void submitMeta();
              }}
              placeholder={tr('例如：校园阅读计划、社区花园改造、产品发布会')}
              autoFocus
            />
          </label>
          <label className="field">
            <span className="field__label">{tr('项目简介 / 客户背景（可选）')}</span>
            <Input.TextArea
              value={metaDesc}
              onChange={(e) => setMetaDesc(e.target.value)}
              placeholder={tr('说明这个项目的客户对象、核心目标或交付范围…')}
              autoSize={{ minRows: 2, maxRows: 4 }}
            />
          </label>
          <div className="field">
            <span className="field__label">{tr('项目图标')}</span>
            <div className="wk-icon-grid" role="radiogroup" aria-label={tr('选择项目图标')}>
              {PROJECT_ICON_OPTIONS.map(({ id, label, Icon }) => (
                <Tooltip key={id} title={label}>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={metaIcon === id}
                    aria-label={label}
                    className={`wk-icon-choice ${metaIcon === id ? 'is-selected' : ''}`}
                    onClick={() => setMetaIcon(id)}
                  >
                    <Icon size={16} />
                  </button>
                </Tooltip>
              ))}
            </div>
          </div>
        </div>
      </Modal>

      {/* Paste Note Modal */}
      <Modal
        rootClassName="wiki-portal-scope"
        open={noteModalOpen}
        title={tr('粘贴背景资料或口述纪要')}
        onCancel={() => !savingNote && setNoteModalOpen(false)}
        closable={!savingNote}
        maskClosable={!savingNote}
        keyboard={!savingNote}
        width={540}
        footer={[
          <Button key="cancel" onClick={() => setNoteModalOpen(false)} disabled={savingNote}>
            {tr('取消')}
          </Button>,
          <Button key="ok" type="primary" loading={savingNote} onClick={() => void handleNoteModalSubmit()}>
            {tr('提交并编译入库')}
          </Button>,
        ]}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12, paddingTop: 6 }}>
          <label className="field">
            <span className="field__label">{tr('资料标题（可选）')}</span>
            <Input
              value={noteTitle}
              onChange={(e) => setNoteTitle(e.target.value)}
              placeholder={tr('例如：2026 Q4 商务底线对齐纪要')}
            />
          </label>
          <label className="field">
            <span className="field__label">{tr('正文内容')}</span>
            <Input.TextArea
              value={noteBody}
              onChange={(e) => setNoteBody(e.target.value)}
              placeholder={tr('直接粘贴产品数据、客户案例、安全红线或会议纪要，AI 将自动提炼并供本项目 Chat、PPT 创作与答辩使用…')}
              autoSize={{ minRows: 6, maxRows: 14 }}
            />
          </label>
        </div>
      </Modal>

      {/* Create / Edit Q&A Item Modal */}
      <Modal
        rootClassName="wiki-portal-scope"
        open={qaModalOpen}
        title={qaEditId ? tr('编辑答辩真题') : tr('手动录入答辩真题')}
        onCancel={() => {
          if (savingQa) return;
          setQaTargetProjectId(null);
          setQaModalOpen(false);
        }}
        closable={!savingQa}
        maskClosable={!savingQa}
        keyboard={!savingQa}
        width={540}
        footer={[
          <Button
            key="cancel"
            onClick={() => {
              setQaTargetProjectId(null);
              setQaModalOpen(false);
            }}
            disabled={savingQa}
          >
            {tr('取消')}
          </Button>,
          <Button key="ok" type="primary" loading={savingQa} onClick={() => void submitQaModal()}>
            {tr('保存真题')}
          </Button>,
        ]}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12, paddingTop: 6 }}>
          {qaSimilarMatches.length > 0 && !qaEditId && (
            <div className="wk-qa-similar-warn" role="status">
              <RiErrorWarningLine size={15} />
              <div className="wk-qa-similar-warn__copy">
                <strong>{tr('检测到已有相似真题：')}</strong>
                <span>{tr('「{0}」', qaSimilarMatches[0].matchedQuestion)}</span>
              </div>
              {qaSimilarMatches[0].matchedId && (
                <button
                  type="button"
                  className="wk-btn"
                  onClick={() => {
                    const targetPid = qaTargetProjectId ?? activeWiki?.id;
                    const existing =
                      activeWiki && activeWiki.id === targetPid
                        ? activeWiki.qaItems.find((q) => q.id === qaSimilarMatches[0].matchedId)
                        : undefined;
                    if (existing) {
                      setQaEditId(existing.id);
                      const mergedVariants = Array.from(
                        new Set([
                          ...existing.variants,
                          ...(qaQuestion.trim() && qaQuestion.trim() !== existing.question
                            ? [qaQuestion.trim()]
                            : []),
                        ]),
                      );
                      setQaVariantsText(mergedVariants.join('\n'));
                      message.info(tr('已切换为更新该已有真题，确认后将合并保存'));
                    }
                  }}
                >
                  {tr('改为更新该真题')}
                </button>
              )}
            </div>
          )}
          <div style={{ display: 'grid', gridTemplateColumns: '120px 1fr', gap: 10 }}>
            <label className="field">
              <span className="field__label">{tr('分类标签')}</span>
              <Input value={qaBadge} onChange={(e) => setQaBadge(e.target.value)} placeholder={tr('如 数据安全')} />
            </label>
            <label className="field">
              <span className="field__label">{tr('标准提问')}</span>
              <Input
                value={qaQuestion}
                onChange={(e) => setQaQuestion(e.target.value)}
                placeholder={tr('评委或客户最常见的问法')}
              />
            </label>
          </div>
          <label className="field">
            <span className="field__label">{tr('开口定调首句')}</span>
            <Input.TextArea
              value={qaLead}
              onChange={(e) => setQaLead(e.target.value)}
              placeholder={tr('台上第一句就能脱口而出的稳场定调话术…')}
              autoSize={{ minRows: 2, maxRows: 4 }}
            />
          </label>
          <label className="field">
            <span className="field__label">{tr('核心支撑要点（每行一条，建议 2～3 条）')}</span>
            <Input.TextArea
              value={qaItemsText}
              onChange={(e) => setQaItemsText(e.target.value)}
              placeholder={tr('馆藏目录可在校内网络使用\n支持分馆管理和借阅记录查询')}
              autoSize={{ minRows: 3, maxRows: 6 }}
            />
          </label>
          <label className="field">
            <span className="field__label">{tr('配合翻页或红线提醒（可选）')}</span>
            <Input value={qaNote} onChange={(e) => setQaNote(e.target.value)} placeholder={tr('例如：可翻到架构页展示隔离边界')} />
          </label>
          <label className="field">
            <span className="field__label">{tr('相似问法变体（可选，每行一条）')}</span>
            <Input.TextArea
              value={qaVariantsText}
              onChange={(e) => setQaVariantsText(e.target.value)}
              placeholder={tr('支持本地私有化部署吗\n大模型会不会调外部 API')}
              autoSize={{ minRows: 2, maxRows: 4 }}
            />
          </label>
        </div>
      </Modal>

      {/* Raw Source Content Preview Modal */}
      <Modal
        rootClassName="wiki-portal-scope"
        open={Boolean(rawPreview)}
        title={
          <div className="wk-raw-preview-head">
            <span>{rawPreview?.name ?? tr('原文预览')}</span>
            {rawPreviewLocator && (
              <span className="wk-raw-preview-loc">{rawPreviewLocator}</span>
            )}
          </div>
        }
        onCancel={() => {
          rawReqSeqRef.current += 1;
          setRawPreview(null);
          setRawPreviewLocator(null);
          setRawPreviewExpanded(false);
        }}
        width={680}
        footer={[
          rawPreview ? (
            <Button
              key="copy-path"
              icon={
                copiedPathKey === `raw-modal:${rawPreview.sourceId}` ? (
                  <RiCheckLine size={14} />
                ) : (
                  <RiFileCopyLine size={14} />
                )
              }
              onClick={() =>
                void handleCopyWikiPath(
                  rawPreview.wikiId,
                  { kind: 'raw', sourceId: rawPreview.sourceId },
                  `raw-modal:${rawPreview.sourceId}`,
                )
              }
            >
              {copiedPathKey === `raw-modal:${rawPreview.sourceId}` ? tr('已复制地址') : tr('复制文件地址')}
            </Button>
          ) : null,
          rawPreview && rawPreview.content.length > RAW_PREVIEW_LIMIT && !rawPreviewExpanded ? (
            <Button key="expand" onClick={() => setRawPreviewExpanded(true)}>
              {tr('展开全部（{0} 字）', rawPreview.content.length.toLocaleString())}
            </Button>
          ) : null,
          <Button
            key="close"
            type="primary"
            onClick={() => {
              rawReqSeqRef.current += 1;
              setRawPreview(null);
              setRawPreviewLocator(null);
              setRawPreviewExpanded(false);
            }}
          >
            {tr('关闭')}
          </Button>,
        ]}
      >
        <pre ref={rawPreviewPreRef} className="wk-raw-preview-pre">
          {(() => {
            if (!rawPreview?.content) return tr('（空）');
            const shown =
              rawPreviewExpanded || rawPreview.content.length <= RAW_PREVIEW_LIMIT
                ? rawPreview.content
                : tr('{0}\n\n……（已截断，共 {1} 字，点击下方「展开全部」查看完整原文）', rawPreview.content.slice(0, RAW_PREVIEW_LIMIT), rawPreview.content.length.toLocaleString());
            if (!rawPreviewLocator) return shown;
            const candidates = [`[${rawPreviewLocator}]`, rawPreviewLocator];
            let matchIdx = -1;
            let matchLen = 0;
            const lowerShown = shown.toLowerCase();
            for (const cand of candidates) {
              const idx = lowerShown.indexOf(cand.toLowerCase());
              if (idx >= 0) {
                matchIdx = idx;
                matchLen = cand.length;
                break;
              }
            }
            if (matchIdx < 0) return shown;
            return (
              <>
                {shown.slice(0, matchIdx)}
                <mark data-locator-hit="1" className="wk-raw-preview-mark">
                  {shown.slice(matchIdx, matchIdx + matchLen)}
                </mark>
                {shown.slice(matchIdx + matchLen)}
              </>
            );
          })()}
        </pre>
      </Modal>

      {/* Delete Raw Source with Optional Linked-Fact Purge Confirmation Modal */}
      <Modal
        rootClassName="wiki-portal-scope"
        open={Boolean(deleteRawModal)}
        title={
          deleteRawModal
            ? t(`移除原始资料「${deleteRawModal.source.name}」`, `Remove Source "${deleteRawModal.source.name}"`)
            : t('移除原始资料', 'Remove Source')
        }
        onCancel={() => !deletingRawMode && setDeleteRawModal(null)}
        closable={!deletingRawMode}
        maskClosable={!deletingRawMode}
        keyboard={!deletingRawMode}
        width={520}
        footer={
          deleteRawModal
            ? (() => {
                const { counts } = deleteRawModal;
                const hasLinks = counts.totalCitations > 0 || counts.conflictCount > 0;
                if (!hasLinks) {
                  return [
                    <Button key="cancel" disabled={Boolean(deletingRawMode)} onClick={() => setDeleteRawModal(null)}>
                      {tr('取消')}
                    </Button>,
                    <Button
                      key="delete"
                      type="primary"
                      danger
                      loading={deletingRawMode === 'keep'}
                      onClick={() => void handleConfirmDeleteRaw(false)}
                    >
                      {t('移除原件', 'Remove source')}
                    </Button>,
                  ];
                }
                const purgeBtnLabel =
                  counts.removableLines > 0
                    ? t(
                        `删原件并清理 ${counts.removableLines} 处关联事实`,
                        `Delete & purge ${counts.removableLines} fact${counts.removableLines === 1 ? '' : 's'}`,
                      )
                    : counts.conflictCount > 0
                      ? t('删原件并清理关联引用与冲突', 'Delete & clean citations/conflicts')
                      : t('删原件并移除引用标注', 'Delete & strip citation tags');
                return [
                  <Button key="cancel" disabled={Boolean(deletingRawMode)} onClick={() => setDeleteRawModal(null)}>
                    {tr('取消')}
                  </Button>,
                  <Button
                    key="keep"
                    loading={deletingRawMode === 'keep'}
                    disabled={deletingRawMode === 'purge'}
                    onClick={() => void handleConfirmDeleteRaw(false)}
                  >
                    {t('仅删原件（保留知识）', 'Delete file only (keep knowledge)')}
                  </Button>,
                  <Button
                    key="purge"
                    type="primary"
                    danger
                    loading={deletingRawMode === 'purge'}
                    disabled={deletingRawMode === 'keep'}
                    onClick={() => void handleConfirmDeleteRaw(true)}
                  >
                    {purgeBtnLabel}
                  </Button>,
                ];
              })()
            : null
        }
      >
        {deleteRawModal && (() => {
          const { counts } = deleteRawModal;
          const hasLinks = counts.totalCitations > 0 || counts.conflictCount > 0;
          if (!hasLinks) {
            return (
              <p className="wk-purge-plain">
                {t(
                  '该资料当前未被知识脉络或待裁决冲突引用，移除后将删除项目本地留档原件。',
                  'This source is not currently cited by any knowledge page or pending conflict. Removing it deletes the archived local copy.',
                )}
              </p>
            );
          }
          return (
            <div className="wk-purge-body">
              <div className="wk-purge-summary">
                <RiErrorWarningLine size={15} className="wk-purge-summary__ico" aria-hidden="true" />
                <div className="wk-purge-summary__copy">
                  <p>
                    {counts.totalCitations > 0
                      ? counts.removableLines > 0
                        ? t(
                            `该资料被知识脉络引用了 ${counts.totalCitations} 处（其中 ${counts.removableLines} 处仅由该资料支撑）。`,
                            `This source is cited ${counts.totalCitations} time(s) in knowledge pages (${counts.removableLines} solely supported by this source).`,
                          )
                        : t(
                            `该资料被知识脉络引用了 ${counts.totalCitations} 处（均同时有其他资料共同支撑）。`,
                            `This source is cited ${counts.totalCitations} time(s) in knowledge pages (all shared with other sources).`,
                          )
                      : t('该资料暂未被知识脉络正文引用。', 'This source is not cited in knowledge page text.')}
                  </p>
                  {counts.conflictCount > 0 && (
                    <p className="wk-purge-summary__sub">
                      {t(
                        `另有 ${counts.conflictCount} 处待裁决口径冲突涉及该资料。`,
                        `${counts.conflictCount} pending conflict(s) also reference this source.`,
                      )}
                    </p>
                  )}
                </div>
              </div>

              {counts.byPage.length > 0 && (
                <div className="wk-purge-pages">
                  {counts.byPage.map((pg) => (
                    <span key={pg.slug} className="wk-purge-page-chip">
                      <span>{pg.title}</span>
                      <strong>{pg.count}</strong>
                    </span>
                  ))}
                </div>
              )}

              <p className="wk-purge-note">
                {t(
                  '选择清理关联事实时，系统会在修改前自动为受影响页面留存历史快照，随时可在「历史版本」中一键恢复。',
                  'Purging linked facts automatically snapshots every affected page beforehand so you can restore anytime from Version History.',
                )}
              </p>
            </div>
          );
        })()}
      </Modal>

      {/* Merge Selected Inbox Proposals into New Project Modal */}
      <Modal
        rootClassName="wiki-portal-scope"
        open={mergeModalOpen}
        title={t('合并新建项目空间', 'Merge into New Project')}
        onCancel={() => !mergeSubmitting && setMergeModalOpen(false)}
        closable={!mergeSubmitting}
        maskClosable={!mergeSubmitting}
        keyboard={!mergeSubmitting}
        width={480}
        footer={[
          <Button key="cancel" onClick={() => setMergeModalOpen(false)} disabled={mergeSubmitting}>
            {tr('取消')}
          </Button>,
          <Button
            key="ok"
            type="primary"
            loading={mergeSubmitting}
            disabled={!mergeName.trim() || selectedInboxProposals.length === 0}
            onClick={() => void handleConfirmMergeCreate()}
          >
            {uiLocale() === 'en'
              ? `Create & Move (${selectedInboxProposals.length})`
              : `创建并归入 (${selectedInboxProposals.length})`}
          </Button>,
        ]}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14, paddingTop: 6 }}>
          <div className="wk-merge-preview">
            <div className="wk-merge-preview__head">
              {uiLocale() === 'en'
                ? `${selectedInboxProposals.length} deck${selectedInboxProposals.length === 1 ? '' : 's'} will be moved into this project:`
                : `将把以下 ${selectedInboxProposals.length} 份文稿一并归入新建项目：`}
            </div>
            <ul className="wk-merge-preview__list">
              {selectedInboxProposals.map((p) => {
                const dup = inboxDuplicateSuffixes.get(p.key);
                return (
                  <li key={p.key}>
                    <span className="wk-merge-preview__title" title={p.title}>
                      {p.title}
                    </span>
                    <span className="wk-merge-preview__meta">
                      {proposalSourceLabel(p.sourceKind)}
                      {p.slideCount > 0 ? ` · ${tr('{0} 页', p.slideCount)}` : ''}
                      {dup ? ` · ${dup}` : ''}
                    </span>
                  </li>
                );
              })}
            </ul>
          </div>

          <label className="field">
            <span className="field__label">{tr('项目名称')}</span>
            <Input
              value={mergeName}
              maxLength={60}
              onChange={(e) => setMergeName(e.target.value)}
              onPressEnter={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                void handleConfirmMergeCreate();
              }}
              placeholder={
                selectedInboxProposals[0]?.title
                  ? selectedInboxProposals[0].title.slice(0, 32)
                  : tr('例如：校园阅读计划、社区花园改造、产品发布会')
              }
              autoFocus
            />
          </label>
          <label className="field">
            <span className="field__label">{tr('项目简介 / 客户背景（可选）')}</span>
            <Input.TextArea
              value={mergeDesc}
              onChange={(e) => setMergeDesc(e.target.value)}
              placeholder={tr('说明这个项目的客户对象、核心目标或交付范围…')}
              autoSize={{ minRows: 2, maxRows: 3 }}
            />
          </label>
          <div className="field">
            <span className="field__label">{tr('项目图标')}</span>
            <div className="wk-icon-grid" role="radiogroup" aria-label={tr('选择项目图标')}>
              {PROJECT_ICON_OPTIONS.map(({ id, label, Icon }) => (
                <Tooltip key={id} title={label}>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={mergeIcon === id}
                    aria-label={label}
                    className={`wk-icon-choice ${mergeIcon === id ? 'is-selected' : ''}`}
                    onClick={() => setMergeIcon(id)}
                  >
                    <Icon size={16} />
                  </button>
                </Tooltip>
              ))}
            </div>
          </div>
        </div>
      </Modal>

      {/* 8-Second Floating Undo Toast for Manual Batch & AI Cluster Categorization */}
      {undoToast && (
        <div
          key={undoToast.id}
          className={`wk-undo-toast ${undoToast.tone === 'warning' ? 'is-warning' : ''} ${
            showInboxBatchBar ? 'has-batchbar' : ''
          }`}
          role="status"
          aria-live="polite"
          onMouseEnter={handlePauseUndoTimer}
          onMouseLeave={handleResumeUndoTimer}
        >
          <span className="wk-undo-toast__ico" aria-hidden="true">
            {undoToast.tone === 'warning' ? <RiErrorWarningLine size={15} /> : <RiCheckLine size={15} />}
          </span>
          <span className="wk-undo-toast__text">{undoToast.summary}</span>
          <button
            type="button"
            className="wk-undo-toast__btn"
            disabled={undoing}
            onClick={() => void handleUndoMove()}
          >
            {undoing ? (
              <RiLoader4Line size={12.5} className="spin" aria-hidden="true" />
            ) : (
              <RiArrowGoBackLine size={12.5} aria-hidden="true" />
            )}
            <span>{undoing ? t('撤销中…', 'Undoing…') : t('撤销', 'Undo')}</span>
          </button>
          <button
            type="button"
            className="wk-undo-toast__close"
            aria-label={t('关闭提示', 'Dismiss')}
            disabled={undoing}
            onClick={dismissUndoToast}
          >
            <RiCloseLine size={14} aria-hidden="true" />
          </button>
          {!undoing && <span className="wk-undo-toast__bar" aria-hidden="true" />}
        </div>
      )}
    </div>
  );
}

const WikiQuickIngestDock = memo(function WikiQuickIngestDock({
  disabled,
  onSubmitText,
}: {
  disabled: boolean;
  onSubmitText: (text: string) => Promise<boolean>;
}) {
  useUiLocale();
  const [expanded, setExpanded] = useState(false);
  const [input, setInput] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (e?: FormEvent) => {
    e?.preventDefault();
    const text = input.trim();
    if (!text || submitting || disabled) return;
    setSubmitting(true);
    try {
      const ok = await onSubmitText(text);
      if (ok) {
        setInput('');
        setExpanded(false);
      }
    } finally {
      setSubmitting(false);
    }
  };

  if (!expanded) {
    return (
      <div className="wk-ingest-inline">
        <button
          type="button"
          className="wk-ingest-inline__trigger"
          disabled={disabled}
          onClick={() => setExpanded(true)}
        >
          <span>{tr('+ 补充一段最新背景、底线口径或客户案例，自动编译进知识脉络…')}</span>
        </button>
      </div>
    );
  }

  return (
    <form className="wk-ingest-inline" onSubmit={(e) => void handleSubmit(e)}>
      <div className="wk-ingest-inline__box">
        <textarea
          rows={2}
          autoFocus
          value={input}
          disabled={submitting || disabled}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
              e.preventDefault();
              void handleSubmit();
            } else if (e.key === 'Escape' && !submitting) {
              e.preventDefault();
              e.stopPropagation();
              e.nativeEvent.stopImmediatePropagation?.();
              setExpanded(false);
            }
          }}
          placeholder={tr('口述或粘贴一段最新背景、底线口径或客户案例，提交后由 AI 自动增量编译进对应脉络…')}
        />
        <div className="wk-ingest-inline__foot">
          <span>{tr('自动归类至 01–04 板块并同步给项目 AI 对话 · {0} 提交', formatShortcutLabel('⌘↩'))}</span>
          <div className="wk-ingest-inline__acts">
            <button
              type="button"
              className="wk-ghost-btn"
              disabled={submitting}
              onClick={() => setExpanded(false)}
            >
              {tr('收起')}
            </button>
            <button
              type="submit"
              className="wk-btn wk-btn--primary wk-btn--sm"
              disabled={!input.trim() || submitting || disabled}
            >
              {submitting ? <RiLoader4Line size={13} className="spin" /> : null}
              <span>{tr('编译入库')}</span>
            </button>
          </div>
        </div>
      </div>
    </form>
  );
});
