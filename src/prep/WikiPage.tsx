import {
  RiAddLine,
  RiArchiveLine,
  RiArrowDownSLine,
  RiArrowLeftLine,
  RiArrowRightLine,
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
  RiKey2Line,
  RiLayoutGridLine,
  RiListUnordered,
  RiLoader4Line,
  RiMicLine,
  RiMoreFill,
  RiPictureInPicture2Line,
  RiPushpin2Line,
  RiRobot2Line,
  RiSearchLine,
  RiSideBarLine,
  RiSlideshow2Line,
  RiSparkling2Line,
  RiStickyNoteAddLine,
  RiUploadCloud2Line,
  RiVoiceprintLine,
} from '@remixicon/react';
import { App as AntApp, Button, Dropdown, Input, Modal, Tooltip } from 'antd';
import { TopbarPageIcon } from './shared/TopbarPageIcon';
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from 'react';
import { isLegacyPptPath, isSupportedDeckPath } from '../../electron/deck-match';
import { countProposalsByProject, mergeProjectProposals, type ProjectProposal } from '../../electron/project-proposals';
import type {
  DeckSummary,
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
  WikiDetail,
  WikiExtractQaResult,
  WikiPageSlug,
  WikiPathTarget,
  WikiQaItem,
  WikiQaSimilarityMatch,
  WikiState,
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
  ProposalCard,
  ProposalThumb,
} from './projects/ProjectProposalsPane';
import { ProjectSpaceCard } from './projects/ProjectSpaceCard';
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
  wikisLoaded?: boolean;
  decks: DeckSummary[] | null;
  apiKeySource: PrepState['settings']['apiKeySource'];
  llmModel?: string;
  llmSettings?: LlmSettingsView;
  llmProfiles?: LlmProfileView[];
  activeLlmProfileId?: string;
  studioAgent?: StudioAgentSettingsView;
  studioProjects: StudioProjectSummary[];
  studioCatalogs: StyleCatalog[];
  studioRunning: boolean;
  studioHasKey: boolean;
  prepRunning: boolean;
  inShow?: boolean;
  createTrigger?: number;
  newPptRequest?: { projectId: string; seq: number } | null;
  onConsumeNewPptRequest?(seq: number): void;
  onGoLive(): void;
  onOpenSettings(): void;
  onOpenStudio(): void;
  onOpenStudioForProject?(projectId: string, initialPrompt?: string): void;
  onOpenStudioProject(studioId: string, fromProjectId: string | null): void;
  onStartedStudioFromProject(projectId: string, studioId: string): void;
  onDropFile(filePath: string, targetProjectId?: string | null): void;
  onRedesignPptx(sourcePath: string): void;
  onOpenDeck(deckId: string): void;
  onStartDeckShow(sourcePath: string): void;
  onImportDeckInProject(projectId: string | null): void;
  onDeleteDeck(deck: DeckSummary): void;
  onRefreshLists(): void;
  onCollapseMini?(): void;
  onEditDirtyChange?(dirty: boolean): void;
}

function isPlaceholder(md: string): boolean {
  const t = md.trim();
  return !t || t.includes('（尚未导入资料，拖入项目文档或补充口述背景后将自动编译生成。）');
}

const RAW_PREVIEW_LIMIT = 40_000;
const EMPTY_PROJECT_PROPOSALS: ProjectProposal[] = [];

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
  wikisLoaded = false,
  decks,
  apiKeySource,
  llmModel,
  llmSettings,
  llmProfiles,
  activeLlmProfileId,
  studioAgent,
  studioProjects,
  studioCatalogs,
  studioRunning,
  studioHasKey,
  prepRunning,
  inShow,
  createTrigger = 0,
  newPptRequest = null,
  onConsumeNewPptRequest,
  onGoLive,
  onOpenSettings,
  onOpenStudio,
  onOpenStudioForProject,
  onOpenStudioProject,
  onStartedStudioFromProject,
  onDropFile,
  onRedesignPptx,
  onOpenDeck,
  onStartDeckShow,
  onImportDeckInProject,
  onDeleteDeck,
  onRefreshLists,
  onCollapseMini,
  onEditDirtyChange,
}: Props) {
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
  const [overviewDragging, setOverviewDragging] = useState(false);
  const [projFilterOpen, setProjFilterOpen] = useState(false);
  const propSearchRef = useRef<HTMLInputElement>(null);
  const overviewTabRefs = useRef<Record<OverviewTab, HTMLButtonElement | null>>({
    spaces: null,
    inbox: null,
    all: null,
  });

  const handleOverviewTabKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLButtonElement>) => {
      const order: OverviewTab[] = ['spaces', 'inbox', 'all'];
      const curIdx = order.indexOf(overviewTab);
      let nextIdx = -1;
      if (e.key === 'ArrowRight') nextIdx = (curIdx + 1) % order.length;
      else if (e.key === 'ArrowLeft') nextIdx = (curIdx - 1 + order.length) % order.length;
      else if (e.key === 'Home') nextIdx = 0;
      else if (e.key === 'End') nextIdx = order.length - 1;
      if (nextIdx < 0) return;
      e.preventDefault();
      const nextTab = order[nextIdx];
      setOverviewTab(nextTab);
      requestAnimationFrame(() => overviewTabRefs.current[nextTab]?.focus());
    },
    [overviewTab, setOverviewTab],
  );

  // AI Smart Grouping & Same-Screen Inbox Shelf Drag-to-Project State
  const [clusterLoading, setClusterLoading] = useState(false);
  const [clusterApplying, setClusterApplying] = useState(false);
  const [clusterSuggestions, setClusterSuggestions] = useState<WikiClusterSuggestion[] | null>(null);
  const [promotingKey, setPromotingKey] = useState<string | null>(null);
  const [inboxShelfExpanded, setInboxShelfExpanded] = useState(false);
  const [draggingProposalKey, setDraggingProposalKey] = useState<string | null>(null);
  const [dragOverProjectId, setDragOverProjectId] = useState<string | null>(null);

  // Project-linked meetings subscription (shares MeetingSession data with 会议助手)
  const [meetingState, setMeetingState] = useState<MeetingState | null>(null);
  useEffect(() => {
    let cancelled = false;
    let gotPush = false;
    const off =
      typeof api.onMeetingState === 'function'
        ? api.onMeetingState((next) => {
            gotPush = true;
            if (!cancelled) setMeetingState(next);
          })
        : () => {};
    if (typeof api.getMeetingState === 'function') {
      api
        .getMeetingState()
        .then((initial) => {
          if (!cancelled && !gotPush) setMeetingState(initial);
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
  const [qaBadgeFilter, setQaBadgeFilterRaw] = useState<string>(initialDrawerFilters.qaBadgeFilter);
  const [qaQuery, setQaQueryRaw] = useState(initialDrawerFilters.qaQuery);
  const drawerFiltersRef = useRef<WikiDrawerFilters>(initialDrawerFilters);
  drawerFiltersRef.current = { pageFilter: 'all', qaBadgeFilter, qaQuery };

  const persistDrawerFilters = useCallback((next: WikiDrawerFilters, forWikiId?: string) => {
    const id = forWikiId ?? activeWikiIdRef.current;
    if (id) {
      setSession<WikiDrawerFilters>(`${SESSION_KEYS.wikiDrawerFiltersPrefix}:${id}`, next);
    }
  }, []);

  const setQaBadgeFilter = useCallback(
    (next: string) => {
      setQaBadgeFilterRaw(next);
      const updated: WikiDrawerFilters = { ...drawerFiltersRef.current, qaBadgeFilter: next };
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
        title: '放弃未保存的知识库修改？',
        content: '当前正文编辑尚未保存，离开后修改内容将会丢失。',
        okText: '放弃并离开',
        okButtonProps: { danger: true },
        cancelText: '继续编辑',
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
  const [qaBadge, setQaBadge] = useState('答辩真题');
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
  const [rawPreviewExpanded, setRawPreviewExpanded] = useState(false);
  const [loadingRawId, setLoadingRawId] = useState<string | null>(null);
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
      savingEditRef.current = false;
      overwriteConfirmOpenRef.current = false;
      if (copyPathTimerRef.current !== null) {
        window.clearTimeout(copyPathTimerRef.current);
      }
    };
  }, []);

  // Global fallback listeners clear stuck Level 1 drag-over veil when drags end/cancel outside window
  useEffect(() => {
    const resetOverviewDrag = () => setOverviewDragging(false);
    window.addEventListener('dragend', resetOverviewDrag, true);
    window.addEventListener('drop', resetOverviewDrag, true);
    window.addEventListener('blur', resetOverviewDrag);
    return () => {
      window.removeEventListener('dragend', resetOverviewDrag, true);
      window.removeEventListener('drop', resetOverviewDrag, true);
      window.removeEventListener('blur', resetOverviewDrag);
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
          message.warning('未找到对应的本地知识库文件路径');
          return;
        }
        await copyTextToClipboard(resolved.path);
        flashCopiedPathKey(feedbackKey);
        const displayPath =
          resolved.path.length > 64 ? `…${resolved.path.slice(-60)}` : resolved.path;
        message.success(`已复制${resolved.label}地址：${displayPath}`);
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
          message.warning('未找到对应的知识库目录');
          return;
        }
        await copyTextToClipboard(info.agentPrompt);
        flashCopiedPathKey(feedbackKey);
        message.success('已复制外部 Agent 读取指引（含目录与全部 Markdown 文件路径）');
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
    [studioProjects, decks, wikis],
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

  // Clear stale cluster suggestions if inbox empties
  useEffect(() => {
    if (uncategorizedProposals.length === 0 && clusterSuggestions) {
      setClusterSuggestions(null);
    }
  }, [uncategorizedProposals.length, clusterSuggestions]);

  // `/` shortcut on Level 1 jumps into search
  useEffect(() => {
    if (activeWiki) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
      if (hasBlockingOverlayOpen()) return;
      if (e.key === '/' && !e.metaKey && !e.ctrlKey && !e.altKey) {
        const target = e.target instanceof Element ? e.target : null;
        if (target?.closest('input, textarea, [contenteditable]')) return;
        e.preventDefault();
        propSearchRef.current?.focus();
        propSearchRef.current?.select();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeWiki]);

  const handleAssignProposalToProject = useCallback(
    async (proposal: ProjectProposal, targetProjectId: string) => {
      if (proposal.projectId === targetProjectId) return;
      try {
        let ok = false;
        if (proposal.studio) {
          ok = await api.studioAssignProjectWiki(proposal.studio.id, targetProjectId);
        } else if (proposal.deck) {
          ok = await api.assignDeckWiki(proposal.deck.id, targetProjectId);
        } else {
          return;
        }
        onRefreshLists();
        if (!ok) {
          message.warning(`「${proposal.title}」正在生成中或已不存在，暂无法更改项目归属`);
          return;
        }
        const targetName = projectById.get(targetProjectId)?.name;
        message.success(targetName ? `已将「${proposal.title}」归入项目「${targetName}」` : '已更新项目归属');
      } catch (err) {
        message.error(cleanWikiError(err));
      }
    },
    [message, onRefreshLists, projectById],
  );

  const handlePromoteProposalToProject = useCallback(
    async (proposal: ProjectProposal) => {
      if (promotingKey) return;
      setPromotingKey(proposal.key);
      try {
        const projectName = proposal.title.trim().slice(0, 22) || '新项目空间';
        const created = await api.wikiCreate({
          name: projectName,
          description: `由文稿「${proposal.title}」升格创建的项目空间。`,
          open: false,
        });
        let ok = false;
        if (proposal.studio) {
          ok = await api.studioAssignProjectWiki(proposal.studio.id, created.id);
        } else if (proposal.deck) {
          ok = await api.assignDeckWiki(proposal.deck.id, created.id);
        }
        onRefreshLists();
        setOverviewTab('spaces');
        if (ok) {
          message.success(`已创建项目空间「${created.name}」并归入文稿`);
        } else {
          message.warning(`已创建项目空间「${created.name}」，但「${proposal.title}」正在生成中，暂未能归入`);
        }
      } catch (err) {
        message.error(cleanWikiError(err));
      } finally {
        setPromotingKey(null);
      }
    },
    [message, onRefreshLists, promotingKey],
  );

  const handleRequestClusters = useCallback(async () => {
    if (clusterLoading || uncategorizedProposals.length === 0) return;
    setClusterLoading(true);
    try {
      const payload = uncategorizedProposals.map((p) => ({
        key: p.key,
        title: p.title,
        sourceKind: p.sourceKind,
        slideCount: p.slideCount,
      }));
      const suggestions = await api.wikiSuggestClusters(payload);
      if (suggestions.length === 0) {
        message.info('当前未归类文稿主题较分散，建议直接点击单张卡片手动归入或转为新项目');
        setClusterSuggestions(null);
      } else {
        setClusterSuggestions(suggestions);
      }
    } catch (err) {
      message.error(cleanWikiError(err));
    } finally {
      setClusterLoading(false);
    }
  }, [clusterLoading, message, uncategorizedProposals]);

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

  const handleApplyClusters = useCallback(async () => {
    if (visibleClusterSuggestions.length === 0 || clusterApplying) return;
    setClusterApplying(true);
    let createdCount = 0;
    let assignedCount = 0;
    let skippedCount = 0;
    try {
      for (const cl of visibleClusterSuggestions) {
        const validProps = cl.proposalKeys
          .map((key) => proposalByKey.get(key))
          .filter((prop): prop is ProjectProposal => Boolean(prop && prop.projectId === null));
        if (validProps.length === 0) continue;

        let targetId = cl.targetProjectId;
        if (cl.action === 'create' || !targetId) {
          const created = await api.wikiCreate({
            name: cl.projectName,
            description: cl.description,
            open: false,
          });
          targetId = created.id;
          createdCount += 1;
        }
        for (const prop of validProps) {
          if (!targetId) continue;
          let ok = false;
          if (prop.studio) {
            ok = await api.studioAssignProjectWiki(prop.studio.id, targetId);
          } else if (prop.deck) {
            ok = await api.assignDeckWiki(prop.deck.id, targetId);
          } else {
            continue;
          }
          if (ok) assignedCount += 1;
          else skippedCount += 1;
        }
      }
      onRefreshLists();
      setClusterSuggestions(null);
      setOverviewTab('spaces');
      if (skippedCount > 0 && assignedCount === 0) {
        message.warning(
          createdCount > 0
            ? `已新建 ${createdCount} 个项目空间，但 ${skippedCount} 份文稿正在生成中，未能归档`
            : `${skippedCount} 份文稿正在生成中，未能完成归档`,
        );
      } else if (skippedCount > 0) {
        message.warning(
          createdCount > 0
            ? `智能整理部分完成：新建 ${createdCount} 个项目空间、归档 ${assignedCount} 份文稿，另有 ${skippedCount} 份正在生成中已跳过`
            : `智能整理部分完成：归档 ${assignedCount} 份文稿，另有 ${skippedCount} 份正在生成中已跳过`,
        );
      } else {
        message.success(
          createdCount > 0
            ? `已完成智能整理：新建 ${createdCount} 个项目空间并归档 ${assignedCount} 份文稿`
            : `已完成智能整理：归档 ${assignedCount} 份文稿`,
        );
      }
    } catch (err) {
      message.error(cleanWikiError(err));
    } finally {
      setClusterApplying(false);
    }
  }, [clusterApplying, visibleClusterSuggestions, message, onRefreshLists, proposalByKey]);

  const handleDropDeckFiles = (e: React.DragEvent, targetProjectId: string | null) => {
    e.preventDefault();
    setOverviewDragging(false);
    if (prepRunning) return;
    const files = Array.from(e.dataTransfer.files);
    for (const f of files) {
      const p = api.pathForFile(f);
      if (p && isSupportedDeckPath(p)) {
        onDropFile(p, targetProjectId);
        return;
      }
      if (p && isLegacyPptPath(p)) {
        message.warning('暂不支持旧版 .ppt 格式，请在 PowerPoint 中另存为 .pptx 后再导入');
        return;
      }
    }
  };

  // Reset Editorial Space stage & restore per-project sheet filters when switching projects
  const prevActiveIdRef = useRef<string | null>(activeWiki?.id ?? null);
  const pendingStageModeRef = useRef<{ id: string; mode: 'home' | 'chat' } | null>(null);
  const pendingSheetTargetRef = useRef<{ id: string; target: EditorialSheetTarget | null } | null>(null);
  useEffect(() => {
    const nextId = activeWiki?.id ?? null;
    if (nextId !== prevActiveIdRef.current) {
      startChatReqSeqRef.current += 1;
      sessionOpenSeqRef.current += 1;
      setOverviewDragging(false);
      rawReqSeqRef.current += 1;
      setRawPreview(null);
      setRawPreviewExpanded(false);
      setLoadingRawId(null);
      setPendingChatPrompt(null);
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
      drawerFiltersRef.current = restoredFilters;
      setQaBadgeFilterRaw(restoredFilters.qaBadgeFilter);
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
      message.warning('请输入项目名称');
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
            drawerFiltersRef.current = restoredFilters;
            setQaBadgeFilterRaw(restoredFilters.qaBadgeFilter);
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

  const openRawPreview = useCallback(
    async (srcId: string) => {
      if (!activeWiki) return;
      const targetWikiId = activeWiki.id;
      const seq = ++rawReqSeqRef.current;
      setLoadingRawId(srcId);
      try {
        const res = await api.wikiReadRaw(targetWikiId, srcId);
        if (seq !== rawReqSeqRef.current) return;
        if (res) {
          setRawPreviewExpanded(false);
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

  const handleClickSourceChip = useCallback(
    (sourceLabel: string) => {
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
        void openRawPreview(matched.id);
      } else {
        message.info(`来源文档：${sourceLabel}（当前原始资料库中未找到对应留档）`);
      }
    },
    [activeWiki, openRawPreview, message],
  );

  const handleDropFilesOnDetail = async (e: React.DragEvent) => {
    e.preventDefault();
    if (!activeWiki) return;
    if (isBusyHere) {
      message.info('当前有资料正在编译，请等待本批完成后再拖入');
      return;
    }
    const paths = Array.from(e.dataTransfer.files)
      .map((f) => api.pathForFile(f))
      .filter(Boolean);
    if (paths.length === 0) return;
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
        await api.wikiIngestNote(activeWiki.id, `口述补充 · ${text.slice(0, 14)}`, text);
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
      message.warning('请粘贴或输入背景资料内容');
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
      setQaBadge(item.badge || '答辩真题');
      setQaQuestion(item.question);
      setQaLead(item.lead);
      setQaItemsText(item.items.join('\n'));
      setQaNote(item.note ?? '');
      setQaVariantsText(item.variants.join('\n'));
    } else {
      setQaEditId(undefined);
      setQaBadge('高频真题');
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
          return prevUser?.role === 'user' ? prevUser.text.trim().slice(0, 48) : `${activeWiki.name}口径要点`;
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
        '项目核心口径摘要';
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
      setQaBadge(draft?.badge?.trim() || sq?.badge || 'Chat 沉淀');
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
      message.warning('请填写问题标题');
      return;
    }
    savingQaRef.current = true;
    setSavingQa(true);
    try {
      await api.wikiUpsertQa(targetProjectId, {
        id: qaEditId,
        badge: qaBadge.trim() || '答辩真题',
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
        message.success(qaEditId ? '已更新本项目「答辩真题」' : '已存入本项目「答辩真题」');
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
      const trashName = isWindowsChrome() ? '回收站' : '废纸篓';
      modal.confirm({
        title: `删除项目「${w.name}」？`,
        content: `该项目的知识库与原始资料目录将移入${trashName}；项目下的 PPT 方案与提词卡不会被删除，会自动转入「未归类收件箱」。`,
        okText: `移入${trashName}`,
        cancelText: '取消',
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
          title: '确认覆盖后台新编译内容？',
          content: '编辑期间 AI 编译更新了该板块。继续保存将以你的草稿为准。',
          okText: '以我的草稿保存',
          cancelText: '返回检查',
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
        if (citation.sourceId) void openRawPreview(citation.sourceId);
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
        message.info('当前项目有正在进行的研判对话，请先查看或停止后再发起新提问');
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
        message.info('当前项目对话正在生成中，请先停止后再切换其他会话');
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
      const b = q.badge || '答辩真题';
      counts.set(b, (counts.get(b) ?? 0) + 1);
    }
    return [...counts.entries()];
  }, [activeWiki]);

  const filteredQa = useMemo(() => {
    if (!activeWiki) return [];
    const q = debouncedQaQuery.trim().toLowerCase();
    return activeWiki.qaItems.filter((item) => {
      if (qaBadgeFilter !== 'all' && (item.badge || '答辩真题') !== qaBadgeFilter) return false;
      if (!q) return true;
      return (
        item.question.toLowerCase().includes(q) ||
        item.lead.toLowerCase().includes(q) ||
        item.items.some((b) => b.toLowerCase().includes(q)) ||
        item.variants.some((v) => v.toLowerCase().includes(q))
      );
    });
  }, [activeWiki, qaBadgeFilter, debouncedQaQuery]);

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

  const clusterCoveredCount = useMemo(
    () => visibleClusterSuggestions.reduce((s, c) => s + c.proposalKeys.length, 0),
    [visibleClusterSuggestions],
  );

  return (
    <div className="wk-shell">
      {!activeWiki ? (
        /* ── Level 1: Project Spaces Center + Uncategorized Inbox + All Decks ── */
        <>
          <header className={`wk-topbar wk-topbar--workspace${sheetTarget ? '' : ' drag'}`}>
            <div className="wk-topbar__crumb">
              <span className="wk-topbar__badge" aria-hidden="true">
                <TopbarPageIcon kind="projects" size={16} />
              </span>
              <h1 className="wk-topbar__title">项目空间</h1>
            </div>
            <span className="wk-spacer" />
            <div className="wk-topbar__actions no-drag">
              {apiKeySource === 'none' && (
                <button
                  type="button"
                  className="wk-topbar-warn-btn"
                  onClick={onOpenSettings}
                  title="前往设置配置模型或 CLI 通道"
                >
                  <RiKey2Line size={13} />
                  <span>配置模型</span>
                </button>
              )}
              <Tooltip title="导入已有 .pptx / .pdf 准备提词卡">
                <button
                  type="button"
                  className="wk-btn wk-btn--ghost wk-topbar-ghost-btn"
                  disabled={prepRunning}
                  onClick={() => onImportDeckInProject(null)}
                >
                  <RiUploadCloud2Line size={14} />
                  <span>导入文稿</span>
                </button>
              </Tooltip>
              <button type="button" className="wk-btn wk-topbar-create-btn" onClick={openCreateModal}>
                <RiAddLine size={14} className="wk-topbar-create-btn__ico" aria-hidden="true" />
                <span>新建项目空间</span>
              </button>
              {onCollapseMini && (
                <Tooltip title={inShow ? '正在放映 · 收起回到放映小窗' : '收起主窗口，切换为悬浮放映小窗'}>
                  <button
                    type="button"
                    className={`topbar-mini-btn ${inShow ? 'is-live' : ''}`}
                    onClick={onCollapseMini}
                    aria-label="收起为放映小窗"
                  >
                    <RiPictureInPicture2Line size={16} />
                  </button>
                </Tooltip>
              )}
            </div>
          </header>

          <div
            className={`wk-scroll wk-scroll--overview ${overviewDragging ? 'is-drag' : ''}`}
            onDragOver={(e) => {
              if (e.dataTransfer.types.includes('Files')) {
                e.preventDefault();
                if (!overviewDragging) setOverviewDragging(true);
              }
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                setOverviewDragging(false);
              }
            }}
            onDrop={(e) => handleDropDeckFiles(e, null)}
          >
            <div className="wk-col wk-col--overview">
              {/* First-time onboarding card when completely empty (preserve archived toggle if archived projects exist) */}
              {wikis.length === 0 && allProposals.length === 0 ? (
                <section className="wk-onboard-hero">
                  <h2 className="wk-onboard-hero__title">按项目沉淀资料与演示方案</h2>
                  <p className="wk-onboard-hero__sub">
                    集中管理项目资料、四维知识脉络与答辩真题，生成 PPT 与现场答辩时自动调用。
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
                        <h3>创建第一个项目空间</h3>
                        <p>按客户或产品线集中沉淀原始资料、知识脉络与答辩真题，并开启项目专属 AI 对话。</p>
                      </div>
                      <div className="wk-action-row__control">
                        <span className="wk-btn wk-btn--primary">新建项目空间</span>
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
                        <h3>{overviewDragging ? '松手即可导入演示文稿' : '导入本地演示文稿'}</h3>
                        <p>PDF 可在应用内直接全屏放映，PPTX 自动联动 PowerPoint 翻页。</p>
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
                        <span className="wk-btn">导入文件</span>
                      </div>
                    </div>
                  </div>
                </section>
              ) : (
                <>
                  {/* Level 1 Sub-Navigation Bar */}
                  <div className="wk-overview-bar wk-overview-bar--top">
                    <div className="wk-overview-bar__left">
                      <div className="wk-seg" role="tablist" aria-label="项目空间视图切换">
                        <button
                          ref={(el) => {
                            overviewTabRefs.current.spaces = el;
                          }}
                          id="wk-tab-spaces"
                          type="button"
                          role="tab"
                          tabIndex={overviewTab === 'spaces' ? 0 : -1}
                          aria-selected={overviewTab === 'spaces'}
                          aria-controls="wk-tabpanel-spaces"
                          className={`wk-seg__btn ${overviewTab === 'spaces' ? 'is-active' : ''}`}
                          onClick={() => setOverviewTab('spaces')}
                          onKeyDown={handleOverviewTabKeyDown}
                        >
                          <span>项目空间</span>
                          <span className="wk-seg__count">{activeProjects.length}</span>
                        </button>
                        <button
                          ref={(el) => {
                            overviewTabRefs.current.inbox = el;
                          }}
                          id="wk-tab-inbox"
                          type="button"
                          role="tab"
                          tabIndex={overviewTab === 'inbox' ? 0 : -1}
                          aria-selected={overviewTab === 'inbox'}
                          aria-controls="wk-tabpanel-inbox"
                          className={`wk-seg__btn ${overviewTab === 'inbox' ? 'is-active' : ''}`}
                          onClick={() => setOverviewTab('inbox')}
                          onKeyDown={handleOverviewTabKeyDown}
                        >
                          <span>未归类收件箱</span>
                          <span className="wk-seg__count">{uncategorizedProposals.length}</span>
                        </button>
                        <button
                          ref={(el) => {
                            overviewTabRefs.current.all = el;
                          }}
                          id="wk-tab-all"
                          type="button"
                          role="tab"
                          tabIndex={overviewTab === 'all' ? 0 : -1}
                          aria-selected={overviewTab === 'all'}
                          aria-controls="wk-tabpanel-all"
                          className={`wk-seg__btn ${overviewTab === 'all' ? 'is-active' : ''}`}
                          onClick={() => setOverviewTab('all')}
                          onKeyDown={handleOverviewTabKeyDown}
                        >
                          <span>全部文稿</span>
                          <span className="wk-seg__count">{allProposals.length}</span>
                        </button>
                      </div>

                      {overviewTab === 'spaces' && activeProjects.some((w) => w.pinned) && (
                        <div className="wk-pills wk-pills--compact" role="group" aria-label="筛选项目空间">
                          <button
                            type="button"
                            aria-pressed={spaceFilter === 'all'}
                            className={`wk-pill ${spaceFilter === 'all' ? 'is-active' : ''}`}
                            onClick={() => setSpaceFilter('all')}
                          >
                            全部
                          </button>
                          <button
                            type="button"
                            aria-pressed={spaceFilter === 'pinned'}
                            className={`wk-pill ${spaceFilter === 'pinned' ? 'is-active' : ''}`}
                            onClick={() => setSpaceFilter('pinned')}
                          >
                            已置顶
                          </button>
                        </div>
                      )}

                      {overviewTab === 'all' && activeSourceKinds.length > 1 && (
                        <div className="wk-pills wk-pills--compact" role="group" aria-label="按来源筛选">
                          {(
                            [
                              ['all', '全部来源'],
                              ...(sourceCounts.studio > 0 ? [['studio', '创作坊'] as const] : []),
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

                    <div className="wk-overview-bar__right">
                      {overviewTab === 'spaces' && archivedProjects.length > 0 && (
                        <button
                          type="button"
                          className="wk-archive-toggle"
                          onClick={() => setShowArchived((v) => !v)}
                        >
                          <RiArchiveLine size={13} />
                          <span>{showArchived ? '收起已归档' : `已归档 ${archivedProjects.length}`}</span>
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
                            ? '未归类'
                            : selectedFilterProject
                              ? selectedFilterProject.name
                              : '全部项目';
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
                                  aria-label="按项目筛选"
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
                                    <span className="wk-proj-filter-item__name">全部项目</span>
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
                                        <span className="wk-proj-filter-item__name">未归类</span>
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
                                    aria-label="重置项目筛选"
                                    title="查看全部项目"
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

                      <div className="wk-search">
                        <RiSearchLine size={13} className="wk-search__icon" aria-hidden="true" />
                        <input
                          ref={propSearchRef}
                          type="text"
                          className="wk-search__input"
                          placeholder={
                            overviewTab === 'spaces'
                              ? '搜索项目空间…'
                              : overviewTab === 'inbox'
                                ? '搜索未归类文稿…'
                                : '搜索全部文稿…'
                          }
                          aria-label="搜索项目空间或文稿"
                          value={propQuery}
                          onChange={(e) => setPropQuery(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                            if (e.key === 'Escape') {
                              e.preventDefault();
                              if (propQuery) setPropQuery('');
                              else propSearchRef.current?.blur();
                            }
                          }}
                        />
                        {propQuery ? (
                          <button
                            type="button"
                            className="wk-search__clear"
                            aria-label="清除搜索"
                            onClick={() => {
                              setPropQuery('');
                              propSearchRef.current?.focus();
                            }}
                          >
                            <RiCloseLine size={13} />
                          </button>
                        ) : (
                          <kbd className="wk-search__kbd" aria-hidden="true">/</kbd>
                        )}
                      </div>

                      <div className="wk-view-toggle" role="group" aria-label="视图切换">
                        <Tooltip title="卡片视图">
                          <button
                            type="button"
                            className={`wk-view-toggle__btn ${overviewViewMode === 'grid' ? 'is-active' : ''}`}
                            aria-label="卡片视图"
                            aria-pressed={overviewViewMode === 'grid'}
                            onClick={() => setOverviewViewMode('grid')}
                          >
                            <RiLayoutGridLine size={14} />
                          </button>
                        </Tooltip>
                        <Tooltip title="列表视图">
                          <button
                            type="button"
                            className={`wk-view-toggle__btn ${overviewViewMode === 'list' ? 'is-active' : ''}`}
                            aria-label="列表视图"
                            aria-pressed={overviewViewMode === 'list'}
                            onClick={() => setOverviewViewMode('list')}
                          >
                            <RiListUnordered size={14} />
                          </button>
                        </Tooltip>
                      </div>
                    </div>
                  </div>

                  <ErrorBoundary
                    label="项目空间列表"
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
                          <div>未找到与「{debouncedPropQuery.trim()}」匹配的项目空间</div>
                          <div style={{ display: 'flex', gap: 8 }}>
                            <button type="button" className="wk-btn" onClick={() => setPropQuery('')}>
                              清除搜索
                            </button>
                            {filteredUncategorized.length > 0 && (
                              <button
                                type="button"
                                className="wk-btn wk-btn--ghost"
                                onClick={() => setOverviewTab('inbox')}
                              >
                                查看收件箱中的 {filteredUncategorized.length} 份匹配文稿
                              </button>
                            )}
                          </div>
                        </div>
                      ) : (
                        <div className={`wk-spaces-grid ${overviewViewMode === 'list' ? 'is-list' : ''}`}>
                          {filteredProjects.map((w) => (
                            <ProjectSpaceCard
                              key={w.id}
                              project={w}
                              proposals={proposalsByProject.get(w.id) ?? EMPTY_PROJECT_PROPOSALS}
                              pendingMemoryCount={pendingMemoriesByProject.get(w.id) ?? 0}
                              viewMode={overviewViewMode}
                              canAcceptDrop={Boolean(draggingProposalKey)}
                              isDragOver={dragOverProjectId === w.id}
                              onDragEnterProject={() => setDragOverProjectId(w.id)}
                              onDragLeaveProject={() =>
                                setDragOverProjectId((cur) => (cur === w.id ? null : cur))
                              }
                              onDropProposal={() => {
                                const dragged = draggingProposalKey
                                  ? proposalByKey.get(draggingProposalKey)
                                  : undefined;
                                setDraggingProposalKey(null);
                                setDragOverProjectId(null);
                                if (dragged) {
                                  void handleAssignProposalToProject(dragged, w.id);
                                }
                              }}
                              onOpen={handleOpenProjectCard}
                              onOpenChat={handleOpenProjectChat}
                              onNewPpt={handleNewPptInProjectCard}
                              onTogglePin={handleTogglePinProject}
                              onEdit={openEditMetaModal}
                              onCopyPath={(proj) => void handleCopyWikiPath(proj.id, { kind: 'dir' })}
                              onCopyAgentGuide={(proj) => void handleCopyAgentGuide(proj.id)}
                              onArchive={handleArchiveProject}
                              onDelete={confirmDeleteProject}
                            />
                          ))}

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
                                <strong>新建项目空间</strong>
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
                                <strong>未归类文稿</strong>
                                <span className="wk-inbox-shelf__count">{shelfProposals.length}</span>
                                <span className="wk-inbox-shelf__hint">
                                  {draggingProposalKey
                                    ? '拖放到上方任意项目卡片即可归类'
                                    : debouncedPropQuery.trim()
                                      ? `匹配到 ${shelfProposals.length} 份暂存文稿`
                                      : '拖入上方项目归类，或由 AI 自动分组'}
                                </span>
                              </button>

                              <div className="wk-inbox-shelf__acts">
                                <button
                                  type="button"
                                  className="wk-inbox-ai-pill"
                                  disabled={clusterLoading || clusterApplying}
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
                                  <span>{clusterLoading ? '分析中…' : 'AI 智能分组'}</span>
                                </button>
                                <button
                                  type="button"
                                  className="wk-ghost-btn"
                                  onClick={() => setOverviewTab('inbox')}
                                >
                                  <span>收件箱</span>
                                  <RiArrowRightLine size={12} />
                                </button>
                              </div>
                            </div>

                            {inboxShelfExpanded && (
                              <div className="wk-inbox-shelf__body">
                                {visibleClusterSuggestions.length > 0 && (
                                  <div className="wk-cluster-panel wk-cluster-panel--inline">
                                    <div className="wk-cluster-panel__head">
                                      <div className="wk-cluster-panel__title">
                                        <span className="wk-cluster-badge">AI 整理方案</span>
                                        <strong>
                                          已识别 {visibleClusterSuggestions.length} 组主题（覆盖 {clusterCoveredCount} 份文稿）
                                        </strong>
                                      </div>
                                      <div className="wk-cluster-panel__actions">
                                        <button
                                          type="button"
                                          className="wk-btn wk-btn--sm"
                                          disabled={clusterApplying}
                                          onClick={() => setClusterSuggestions(null)}
                                        >
                                          先不整理
                                        </button>
                                        <button
                                          type="button"
                                          className="wk-btn wk-btn--primary wk-btn--sm"
                                          disabled={clusterApplying}
                                          onClick={() => void handleApplyClusters()}
                                        >
                                          {clusterApplying ? (
                                            <RiLoader4Line size={12.5} className="spin" />
                                          ) : (
                                            <RiCheckLine size={13} />
                                          )}
                                          <span>{clusterApplying ? '归档中…' : '一键采纳'}</span>
                                        </button>
                                      </div>
                                    </div>
                                    <div className="wk-cluster-grid">
                                      {visibleClusterSuggestions.map((cl) => (
                                        <div key={cl.id} className="wk-cluster-card">
                                          <div className="wk-cluster-card__head">
                                            <strong>{cl.projectName}</strong>
                                            <span
                                              className={`wk-cluster-tag ${
                                                cl.action === 'assign'
                                                  ? 'wk-cluster-tag--assign'
                                                  : 'wk-cluster-tag--create'
                                              }`}
                                            >
                                              {cl.action === 'assign' ? '归入已有' : '新建项目'}
                                            </span>
                                          </div>
                                          <p className="wk-cluster-card__reason">{cl.reason}</p>
                                          <ul className="wk-cluster-card__list">
                                            {cl.proposalKeys.map((k) => {
                                              const p = proposalByKey.get(k);
                                              return <li key={k}>{p ? `${p.title}（${p.slideCount}p）` : k}</li>;
                                            })}
                                          </ul>
                                        </div>
                                      ))}
                                    </div>
                                  </div>
                                )}

                                <div className="wk-inbox-mini-row">
                                  {shelfProposals.slice(0, 6).map((prop) => (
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
                                      <div className="wk-inbox-mini__thumb">
                                        <ProposalThumb proposal={prop} inView compact />
                                      </div>
                                      <div className="wk-inbox-mini__copy">
                                        <button
                                          type="button"
                                          className="wk-inbox-mini__title"
                                          title={prop.title}
                                          onClick={() => {
                                            if (prop.studio) onOpenStudioProject(prop.studio.id, null);
                                            else if (prop.deck) onOpenDeck(prop.deck.id);
                                          }}
                                        >
                                          {prop.title}
                                        </button>
                                        <div className="wk-inbox-mini__meta">
                                          {prop.sourceKind === 'studio'
                                            ? '创作坊'
                                            : prop.sourceKind === 'ppt'
                                              ? 'PPTX'
                                              : 'PDF'}
                                          {prop.slideCount > 0 ? ` · ${prop.slideCount} 页` : ''}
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
                                            <span>归入</span>
                                            <RiArrowDownSLine size={12} />
                                          </button>
                                        </Dropdown>
                                      )}
                                    </div>
                                  ))}
                                </div>

                                {shelfProposals.length > 6 && (
                                  <div className="wk-inbox-shelf__foot">
                                    <button
                                      type="button"
                                      className="wk-inbox-shelf__more"
                                      onClick={() => setOverviewTab('inbox')}
                                    >
                                      <span>查看其余 {shelfProposals.length - 6} 份未归类文稿</span>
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
                                  {proposalCounts.byProject.get(w.id) ?? 0} 份 PPT · {w.rawCount} 份资料 · {w.qaCount} 条真题
                                </span>
                              </div>
                              <button
                                type="button"
                                className="wk-btn wk-btn--ghost"
                                onClick={() => void openProjectDetail(w.id)}
                              >
                                查看
                              </button>
                              <button
                                type="button"
                                className="wk-btn"
                                onClick={() => void runWikiAction(() => api.wikiUpdateMeta(w.id, { archived: false }))}
                              >
                                <RiInboxUnarchiveLine size={13} />
                                <span>恢复</span>
                              </button>
                            </div>
                          ))}
                        </div>
                      )}
                    </section>
                  )}

                  {/* ── Tab 2: Uncategorized Inbox + AI Smart Grouping ── */}
                  {overviewTab === 'inbox' && (
                    <section
                      id="wk-tabpanel-inbox"
                      role="tabpanel"
                      aria-labelledby="wk-tab-inbox"
                      className="wk-ov-section"
                    >
                      <div className="wk-inbox-bar">
                        <span className="wk-inbox-bar__hint">
                          首页随手新建或导入的文稿暂存于此，可单份归入项目、转为新项目，或由 AI 按主题自动分组
                        </span>
                        <button
                          type="button"
                          className="wk-inbox-ai-pill wk-inbox-bar__ai"
                          disabled={clusterLoading || clusterApplying || uncategorizedProposals.length === 0}
                          onClick={() => void handleRequestClusters()}
                        >
                          {clusterLoading ? (
                            <RiLoader4Line size={13} className="spin" />
                          ) : (
                            <RiSparkling2Line size={13} className="wk-inbox-ai-pill__ico" />
                          )}
                          <span>{clusterLoading ? '正在分析主题…' : 'AI 智能分组'}</span>
                        </button>
                      </div>

                      {visibleClusterSuggestions.length > 0 && (
                        <div className="wk-cluster-panel">
                          <div className="wk-cluster-panel__head">
                            <div className="wk-cluster-panel__title">
                              <span className="wk-cluster-badge">AI 整理方案</span>
                              <strong>
                                已识别 {visibleClusterSuggestions.length} 组高相关主题（覆盖 {clusterCoveredCount} 份文稿）
                              </strong>
                            </div>
                            <div className="wk-cluster-panel__actions">
                              <button
                                type="button"
                                className="wk-btn"
                                disabled={clusterApplying}
                                onClick={() => setClusterSuggestions(null)}
                              >
                                先不整理
                              </button>
                              <button
                                type="button"
                                className="wk-btn wk-btn--primary"
                                disabled={clusterApplying}
                                onClick={() => void handleApplyClusters()}
                              >
                                {clusterApplying ? (
                                  <RiLoader4Line size={13} className="spin" />
                                ) : (
                                  <RiCheckLine size={14} />
                                )}
                                <span>{clusterApplying ? '正在归档…' : '一键采纳全部建议'}</span>
                              </button>
                            </div>
                          </div>

                          <div className="wk-cluster-grid">
                            {visibleClusterSuggestions.map((cl) => (
                              <div key={cl.id} className="wk-cluster-card">
                                <div className="wk-cluster-card__head">
                                  <strong>{cl.projectName}</strong>
                                  <span
                                    className={`wk-cluster-tag ${
                                      cl.action === 'assign' ? 'wk-cluster-tag--assign' : 'wk-cluster-tag--create'
                                    }`}
                                  >
                                    {cl.action === 'assign' ? '归入已有' : '新建项目'}
                                  </span>
                                </div>
                                <p className="wk-cluster-card__reason">{cl.reason}</p>
                                <ul className="wk-cluster-card__list">
                                  {cl.proposalKeys.map((k) => {
                                    const p = proposalByKey.get(k);
                                    return <li key={k}>{p ? `${p.title}（${p.slideCount}p）` : k}</li>;
                                  })}
                                </ul>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}

                      {uncategorizedProposals.length === 0 ? (
                        <div className="wk-empty-box">
                          <RiCheckLine size={20} />
                          <div>收件箱已清空，所有文稿都已井然有序地归入项目空间。</div>
                          <button type="button" className="wk-btn" onClick={() => setOverviewTab('spaces')}>
                            返回项目空间
                          </button>
                        </div>
                      ) : filteredUncategorized.length === 0 ? (
                        <div className="wk-empty-box">
                          <RiSearchLine size={18} />
                          <div>未找到与「{propQuery}」匹配的未归类文稿</div>
                          <button type="button" className="wk-btn" onClick={() => setPropQuery('')}>
                            清除搜索
                          </button>
                        </div>
                      ) : (
                        <div className={`wk-prop-grid wk-prop-grid--overview ${overviewViewMode === 'list' ? 'is-list' : ''}`}>
                          {filteredUncategorized.map((prop) => {
                            const inboxActions = (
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
                                      <span>归入项目</span>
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
                                  <span>转为新项目</span>
                                </button>
                              </div>
                            );
                            return (
                              <div key={prop.key} className={`wk-inbox-item ${overviewViewMode === 'list' ? 'is-list' : ''}`}>
                                <ProposalCard
                                  proposal={prop}
                                  projects={wikis}
                                  projectBadge={null}
                                  viewMode={overviewViewMode}
                                  listActions={overviewViewMode === 'list' ? inboxActions : undefined}
                                  busy={anyBusy}
                                  studioHasKey={studioHasKey}
                                  currentProjectId={null}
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
                            还没有任何文稿。你可以拖入本地 PPTX / PDF，或在 PPT 创作坊从零生成。
                          </p>
                          <div style={{ display: 'flex', gap: 8 }}>
                            <button
                              type="button"
                              className="wk-btn"
                              disabled={prepRunning}
                              onClick={() => onImportDeckInProject(null)}
                            >
                              <RiUploadCloud2Line size={14} />
                              <span>导入文稿</span>
                            </button>
                            <button type="button" className="wk-btn wk-btn--primary" onClick={onOpenStudio}>
                              <RiSparkling2Line size={14} />
                              <span>去 PPT 创作坊</span>
                            </button>
                          </div>
                        </div>
                      ) : filteredAllProposals.length === 0 ? (
                        <div className="wk-empty-box">
                          <RiSearchLine size={18} />
                          <p style={{ margin: 0 }}>
                            {propQuery.trim()
                              ? `未找到与「${propQuery.trim()}」匹配的文稿`
                              : '当前筛选条件下暂无文稿'}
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
                            重置筛选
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
          <header className={`wk-topbar wk-topbar--workspace${sheetTarget ? '' : ' drag'}`}>
            {stageMode === 'chat' ? (
              <button
                type="button"
                className="wk-crumb-btn no-drag"
                onClick={() => setStageMode('home')}
              >
                <RiArrowLeftLine size={13} />
                <span>返回项目主页</span>
              </button>
            ) : (
              <button type="button" className="wk-crumb-btn no-drag" onClick={() => void backToOverview()}>
                <RiArrowLeftLine size={13} />
                <span>项目空间</span>
              </button>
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
                    label: '新建项目空间…',
                    onClick: openCreateModal,
                  },
                ],
              }}
            >
              <button type="button" className="wk-wiki-switch no-drag" aria-label="切换项目空间">
                <ProjectIcon icon={activeWiki.icon} size={14} className="wk-proj-icon" />
                <span className="wk-wiki-switch__name">{activeWiki.name}</span>
                <RiArrowDownSLine size={14} />
              </button>
            </Dropdown>

            {stageMode === 'chat' && (
              <>
                <span className="wk-crumb-sep" aria-hidden="true">
                  /
                </span>
                <span className="wk-ed-crumb-cur no-drag">对话研判</span>
              </>
            )}

            {isBusyHere && busy ? (
              <span
                className="wk-space-status wk-space-status--busy no-drag"
                role="status"
                title={busy.label}
              >
                <RiLoader4Line size={11} className="spin" />
                <span>
                  {busy.total && busy.total > 1
                    ? `编译中 ${busy.current ?? 1}/${busy.total}`
                    : busy.kind === 'ingest'
                      ? '编译资料中'
                      : busy.kind === 'note'
                        ? '编译笔记中'
                        : '处理中'}
                </span>
              </span>
            ) : activeWiki.conflicts.length > 0 ? (
              <button
                type="button"
                className="wk-space-status wk-space-status--warn no-drag"
                onClick={() => handleSelectSheetTarget({ section: 'triage' })}
              >
                <RiErrorWarningLine size={11} />
                <span>{activeWiki.conflicts.length} 处冲突</span>
              </button>
            ) : activeProjectPendingMemories > 0 ? (
              <button
                type="button"
                className="wk-space-status wk-space-status--warn no-drag"
                onClick={() => handleSelectSheetTarget({ section: 'triage' })}
              >
                <RiVoiceprintLine size={11} />
                <span>{activeProjectPendingMemories} 条待入库</span>
              </button>
            ) : activePagesCount > 0 ? (
              <span className="wk-space-status wk-space-status--ok no-drag">
                <i aria-hidden="true" />
                <span>已编译</span>
              </span>
            ) : (
              <span className="wk-space-status wk-space-status--idle no-drag">待投喂资料</span>
            )}

            <span className="wk-spacer" />

            <div className="wk-topbar__actions no-drag">
              <button
                type="button"
                className="wk-btn wk-btn--ghost wk-topbar-ghost-btn"
                onClick={() => jumpToStudioNewPpt(activeWiki.id)}
              >
                <RiSlideshow2Line size={14} />
                <span>制作 PPT</span>
              </button>

              <Dropdown
                trigger={['click']}
                placement="bottomRight"
                menu={{
                  items: [
                    {
                      key: 'rec-online',
                      icon: <RiVoiceprintLine size={14} />,
                      label: '发起线上双路录音',
                      disabled: Boolean(meetingState?.recording),
                      onClick: () => void handleStartProjectMeeting('online'),
                    },
                    {
                      key: 'rec-offline',
                      icon: <RiMicLine size={14} />,
                      label: '发起线下静默录音',
                      disabled: Boolean(meetingState?.recording),
                      onClick: () => void handleStartProjectMeeting('offline'),
                    },
                    {
                      key: 'import-audio',
                      icon: <RiUploadCloud2Line size={14} />,
                      label: '导入历史会议录音…',
                      onClick: () => void handleImportProjectMeetingAudio(),
                    },
                  ],
                }}
              >
                <button type="button" className="wk-btn wk-btn--ghost wk-topbar-ghost-btn">
                  <RiVoiceprintLine size={14} />
                  <span>录新会议</span>
                </button>
              </Dropdown>

              <Tooltip
                title={
                  memoryRailOpen
                    ? `收起右侧项目记忆索引栏 (${formatShortcutLabel('⌘J')})`
                    : `展开右侧项目记忆索引栏 (${formatShortcutLabel('⌘J')})`
                }
                placement="bottomRight"
              >
                <button
                  type="button"
                  className={`wk-btn wk-btn--ghost wk-kb-toggle-btn ${memoryRailOpen ? 'is-active' : ''}`}
                  aria-expanded={memoryRailOpen}
                  onClick={toggleMemoryRail}
                >
                  <RiSideBarLine size={14} />
                  <span>项目记忆</span>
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
                      label: '上传项目资料…',
                      disabled: isBusyHere,
                      onClick: () => void runWikiAction(() => api.wikiChooseFiles(activeWiki.id)),
                    },
                    {
                      key: 'note',
                      icon: <RiStickyNoteAddLine size={14} />,
                      label: '粘贴口述笔记 / 背景…',
                      onClick: () => setNoteModalOpen(true),
                    },
                    {
                      key: 'import-deck',
                      icon: <RiFilePpt2Line size={14} />,
                      label: '导入 PPTX / PDF 到本项目…',
                      onClick: () => onImportDeckInProject(activeWiki.id),
                    },
                    { type: 'divider' },
                    {
                      key: 'meta',
                      icon: <RiEditLine size={14} />,
                      label: '编辑项目名称与简介…',
                      onClick: () => openEditMetaModal(activeWiki),
                    },
                    ...(!activeWiki.archived
                      ? [
                          {
                            key: 'pin',
                            icon: <RiPushpin2Line size={14} />,
                            label: activeWiki.pinned ? '取消置顶' : '置顶项目',
                            onClick: () =>
                              void runWikiAction(() => api.wikiUpdateMeta(activeWiki.id, { pinned: !activeWiki.pinned })),
                          },
                        ]
                      : []),
                    {
                      key: 'archive',
                      icon: activeWiki.archived ? <RiInboxUnarchiveLine size={14} /> : <RiArchiveLine size={14} />,
                      label: activeWiki.archived ? '从归档恢复' : '归档项目',
                      onClick: () =>
                        void runWikiAction(() => api.wikiUpdateMeta(activeWiki.id, { archived: !activeWiki.archived })),
                    },
                    {
                      key: 'copy-dir-path',
                      icon: <RiFileCopyLine size={14} />,
                      label: '复制知识库目录地址',
                      onClick: () => void handleCopyWikiPath(activeWiki.id, { kind: 'dir' }, 'drawer:path'),
                    },
                    {
                      key: 'copy-agent-guide',
                      icon: <RiRobot2Line size={14} />,
                      label: '复制给外部 Agent 的读取指引',
                      onClick: () => void handleCopyAgentGuide(activeWiki.id, 'drawer:path'),
                    },
                    {
                      key: 'finder',
                      icon: <RiFolderOpenLine size={14} />,
                      label: isWindowsChrome() ? '在资源管理器中打开资料目录' : '在 Finder 中打开资料目录',
                      onClick: () => void runWikiAction(() => api.wikiOpenInFinder(activeWiki.id)),
                    },
                    { type: 'divider' },
                    {
                      key: 'delete',
                      danger: true,
                      icon: <RiDeleteBinLine size={14} />,
                      label: '删除项目…',
                      onClick: () => confirmDeleteProject(activeWiki),
                    },
                  ],
                }}
              >
                <button type="button" className="wk-icon-btn" aria-label="更多项目操作">
                  <RiMoreFill size={16} />
                </button>
              </Dropdown>

              {onCollapseMini && (
                <Tooltip title={inShow ? '正在放映 · 收起回到放映小窗' : '收起主窗口，切换为悬浮放映小窗'}>
                  <button
                    type="button"
                    className={`topbar-mini-btn ${inShow ? 'is-live' : ''}`}
                    onClick={onCollapseMini}
                    aria-label="收起为放映小窗"
                  >
                    <RiPictureInPicture2Line size={16} />
                  </button>
                </Tooltip>
              )}
            </div>
          </header>

          <div className={`wk-workspace wk-workspace--editorial ${memoryRailOpen ? 'has-rail' : ''}`}>
            {/* Center Primary Editorial Stage: Home ⇄ Focused Conversation */}
            <section className="wk-ed-stage" aria-label="项目空间主画布">
              {isBusyHere && busy && (
                <div className="wk-ed-busy-bar" role="status">
                  <RiLoader4Line size={13} className="spin" />
                  <span>{busy.label}</span>
                </div>
              )}

              {stageMode === 'home' ? (
                <ErrorBoundary label="项目主页" resetKey={`${activeWiki.id}:home`}>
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
                  label="项目研判对话"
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
              <ErrorBoundary label="项目记忆索引" compact resetKey={`${activeWiki.id}:rail`}>
                <ProjectMemoryRail
                  project={activeWiki}
                  meetings={activeProjectMeetings}
                  isBusyHere={isBusyHere}
                  recordingActive={Boolean(meetingState?.recording)}
                  onOpenSheet={handleSelectSheetTarget}
                  onChooseFiles={() => void runWikiAction(() => api.wikiChooseFiles(activeWiki.id))}
                  onOpenNoteModal={() => setNoteModalOpen(true)}
                  onStartMeeting={(mode) => void handleStartProjectMeeting(mode)}
                  onDropFiles={(e) => void handleDropFilesOnDetail(e)}
                />
              </ErrorBoundary>
            )}
          </div>

          {/* Frosted-Backdrop Full-Width Editorial Reader & Triage Sheet */}
          <ErrorBoundary
            label="项目精读面板"
            resetKey={`${activeWiki.id}:${sheetTarget?.section ?? 'closed'}:${sheetTarget?.section === 'wiki' ? sheetTarget.slug : ''}`}
          >
            <ProjectEditorialSheet
              project={activeWiki}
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
              onRawQueryChange={setRawQuery}
              onOpenRawPreview={(sid) => void openRawPreview(sid)}
              onDeleteRaw={(sid) => void runWikiAction(() => api.wikiDeleteRaw(activeWiki.id, sid))}
              onChooseFiles={() => void runWikiAction(() => api.wikiChooseFiles(activeWiki.id))}
              onOpenNoteModal={() => setNoteModalOpen(true)}
              onDropFiles={(e) => void handleDropFilesOnDetail(e)}
              onClickSourceChip={handleClickSourceChip}
              highlightedConflictId={highlightedConflictId}
              onResolveConflict={(cfId, choice) =>
                void runWikiAction(() => api.wikiResolveConflict(activeWiki.id, cfId, choice))
              }
              onStartRecording={(mode) => void handleStartProjectMeeting(mode)}
              onImportAudio={() => void handleImportProjectMeetingAudio()}
              onOpenMeeting={(mid) => void handleOpenProjectMeeting(mid)}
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
        title={metaEditId ? '编辑项目空间信息' : '新建项目空间'}
        onCancel={() => !savingMeta && setMetaModalOpen(false)}
        closable={!savingMeta}
        maskClosable={!savingMeta}
        keyboard={!savingMeta}
        width={460}
        footer={[
          <Button key="cancel" onClick={() => setMetaModalOpen(false)} disabled={savingMeta}>
            取消
          </Button>,
          <Button key="ok" type="primary" loading={savingMeta} onClick={() => void submitMeta()}>
            {metaEditId ? '保存' : '创建项目空间'}
          </Button>,
        ]}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14, paddingTop: 6 }}>
          <label className="field">
            <span className="field__label">项目名称</span>
            <Input
              value={metaName}
              onChange={(e) => setMetaName(e.target.value)}
              onPressEnter={(e) => {
                if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                void submitMeta();
              }}
              placeholder="例如：校园阅读计划、社区花园改造、产品发布会"
              autoFocus
            />
          </label>
          <label className="field">
            <span className="field__label">项目简介 / 客户背景（可选）</span>
            <Input.TextArea
              value={metaDesc}
              onChange={(e) => setMetaDesc(e.target.value)}
              placeholder="说明这个项目的客户对象、核心目标或交付范围…"
              autoSize={{ minRows: 2, maxRows: 4 }}
            />
          </label>
          <div className="field">
            <span className="field__label">项目图标</span>
            <div className="wk-icon-grid" role="radiogroup" aria-label="选择项目图标">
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
        title="粘贴背景资料或口述纪要"
        onCancel={() => !savingNote && setNoteModalOpen(false)}
        closable={!savingNote}
        maskClosable={!savingNote}
        keyboard={!savingNote}
        width={540}
        footer={[
          <Button key="cancel" onClick={() => setNoteModalOpen(false)} disabled={savingNote}>
            取消
          </Button>,
          <Button key="ok" type="primary" loading={savingNote} onClick={() => void handleNoteModalSubmit()}>
            提交并编译入库
          </Button>,
        ]}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12, paddingTop: 6 }}>
          <label className="field">
            <span className="field__label">资料标题（可选）</span>
            <Input
              value={noteTitle}
              onChange={(e) => setNoteTitle(e.target.value)}
              placeholder="例如：2026 Q4 商务底线对齐纪要"
            />
          </label>
          <label className="field">
            <span className="field__label">正文内容</span>
            <Input.TextArea
              value={noteBody}
              onChange={(e) => setNoteBody(e.target.value)}
              placeholder="直接粘贴产品数据、客户案例、安全红线或会议纪要，AI 将自动提炼并供本项目 Chat、PPT 创作与答辩使用…"
              autoSize={{ minRows: 6, maxRows: 14 }}
            />
          </label>
        </div>
      </Modal>

      {/* Create / Edit Q&A Item Modal */}
      <Modal
        rootClassName="wiki-portal-scope"
        open={qaModalOpen}
        title={qaEditId ? '编辑答辩真题' : '手动录入答辩真题'}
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
            取消
          </Button>,
          <Button key="ok" type="primary" loading={savingQa} onClick={() => void submitQaModal()}>
            保存真题
          </Button>,
        ]}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12, paddingTop: 6 }}>
          {qaSimilarMatches.length > 0 && !qaEditId && (
            <div className="wk-qa-similar-warn" role="status">
              <RiErrorWarningLine size={15} />
              <div className="wk-qa-similar-warn__copy">
                <strong>检测到已有相似真题：</strong>
                <span>「{qaSimilarMatches[0].matchedQuestion}」</span>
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
                      message.info('已切换为更新该已有真题，确认后将合并保存');
                    }
                  }}
                >
                  改为更新该真题
                </button>
              )}
            </div>
          )}
          <div style={{ display: 'grid', gridTemplateColumns: '120px 1fr', gap: 10 }}>
            <label className="field">
              <span className="field__label">分类标签</span>
              <Input value={qaBadge} onChange={(e) => setQaBadge(e.target.value)} placeholder="如 数据安全" />
            </label>
            <label className="field">
              <span className="field__label">标准提问</span>
              <Input
                value={qaQuestion}
                onChange={(e) => setQaQuestion(e.target.value)}
                placeholder="评委或客户最常见的问法"
              />
            </label>
          </div>
          <label className="field">
            <span className="field__label">开口定调首句</span>
            <Input.TextArea
              value={qaLead}
              onChange={(e) => setQaLead(e.target.value)}
              placeholder="台上第一句就能脱口而出的稳场定调话术…"
              autoSize={{ minRows: 2, maxRows: 4 }}
            />
          </label>
          <label className="field">
            <span className="field__label">核心支撑要点（每行一条，建议 2～3 条）</span>
            <Input.TextArea
              value={qaItemsText}
              onChange={(e) => setQaItemsText(e.target.value)}
              placeholder={'馆藏目录可在校内网络使用\n支持分馆管理和借阅记录查询'}
              autoSize={{ minRows: 3, maxRows: 6 }}
            />
          </label>
          <label className="field">
            <span className="field__label">配合翻页或红线提醒（可选）</span>
            <Input value={qaNote} onChange={(e) => setQaNote(e.target.value)} placeholder="例如：可翻到架构页展示隔离边界" />
          </label>
          <label className="field">
            <span className="field__label">相似问法变体（可选，每行一条）</span>
            <Input.TextArea
              value={qaVariantsText}
              onChange={(e) => setQaVariantsText(e.target.value)}
              placeholder={'支持本地私有化部署吗\n大模型会不会调外部 API'}
              autoSize={{ minRows: 2, maxRows: 4 }}
            />
          </label>
        </div>
      </Modal>

      {/* Raw Source Content Preview Modal */}
      <Modal
        rootClassName="wiki-portal-scope"
        open={Boolean(rawPreview)}
        title={rawPreview?.name ?? '原文预览'}
        onCancel={() => {
          rawReqSeqRef.current += 1;
          setRawPreview(null);
          setRawPreviewExpanded(false);
        }}
        width={640}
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
              {copiedPathKey === `raw-modal:${rawPreview.sourceId}` ? '已复制地址' : '复制文件地址'}
            </Button>
          ) : null,
          rawPreview && rawPreview.content.length > RAW_PREVIEW_LIMIT && !rawPreviewExpanded ? (
            <Button key="expand" onClick={() => setRawPreviewExpanded(true)}>
              展开全部（{rawPreview.content.length.toLocaleString()} 字）
            </Button>
          ) : null,
          <Button
            key="close"
            type="primary"
            onClick={() => {
              rawReqSeqRef.current += 1;
              setRawPreview(null);
              setRawPreviewExpanded(false);
            }}
          >
            关闭
          </Button>,
        ]}
      >
        <pre className="wk-raw-preview-pre">
          {!rawPreview?.content
            ? '（空）'
            : rawPreviewExpanded || rawPreview.content.length <= RAW_PREVIEW_LIMIT
              ? rawPreview.content
              : `${rawPreview.content.slice(0, RAW_PREVIEW_LIMIT)}\n\n……（已截断，共 ${rawPreview.content.length.toLocaleString()} 字，点击下方「展开全部」查看完整原文）`}
        </pre>
      </Modal>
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
          <span>+ 补充一段最新背景、底线口径或客户案例，自动编译进知识脉络…</span>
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
          placeholder="口述或粘贴一段最新背景、底线口径或客户案例，提交后由 AI 自动增量编译进对应脉络…"
        />
        <div className="wk-ingest-inline__foot">
          <span>自动归类至 01–04 板块并同步给项目 AI 对话 · {formatShortcutLabel('⌘↩')} 提交</span>
          <div className="wk-ingest-inline__acts">
            <button
              type="button"
              className="wk-ghost-btn"
              disabled={submitting}
              onClick={() => setExpanded(false)}
            >
              收起
            </button>
            <button
              type="submit"
              className="wk-btn wk-btn--primary wk-btn--sm"
              disabled={!input.trim() || submitting || disabled}
            >
              {submitting ? <RiLoader4Line size={13} className="spin" /> : null}
              <span>编译入库</span>
            </button>
          </div>
        </div>
      </div>
    </form>
  );
});
