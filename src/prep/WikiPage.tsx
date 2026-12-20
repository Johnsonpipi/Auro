import {
  RiAddLine,
  RiArchiveLine,
  RiArrowDownSLine,
  RiArrowLeftLine,
  RiArrowRightLine,
  RiBookOpenLine,
  RiChat3Line,
  RiChatQuoteLine,
  RiCheckLine,
  RiCloseLine,
  RiDeleteBinLine,
  RiEditLine,
  RiErrorWarningLine,
  RiEyeLine,
  RiFileCopyLine,
  RiFilePdf2Line,
  RiFilePpt2Line,
  RiFileTextLine,
  RiFolderAddLine,
  RiFolderOpenLine,
  RiFolderTransferLine,
  RiInboxUnarchiveLine,
  RiKey2Line,
  RiLoader4Line,
  RiMoreFill,
  RiPictureInPicture2Line,
  RiPushpin2Line,
  RiRobot2Line,
  RiSearchLine,
  RiSparkling2Line,
  RiStickyNoteAddLine,
  RiUploadCloud2Line,
} from '@remixicon/react';
import { App as AntApp, Button, Dropdown, Input, Modal, Popconfirm, Select, Tooltip } from 'antd';
import { TopbarPageIcon } from './shared/TopbarPageIcon';
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { isLegacyPptPath, isSupportedDeckPath } from '../../electron/deck-match';
import { countProposalsByProject, mergeProjectProposals, type ProjectProposal } from '../../electron/project-proposals';
import type {
  DeckSummary,
  LlmProfileView,
  LlmSettingsView,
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
import { ProjectChatPane, type PendingWikiChatPrompt } from './projects/ProjectChatPane';
import { DEFAULT_PROJECT_ICON, PROJECT_ICON_OPTIONS, ProjectIcon, type ProjectIconId } from './projects/ProjectIcon';
import {
  ProjectPptComposer,
  ProposalCard,
} from './projects/ProjectProposalsPane';
import { ProjectSpaceCard } from './projects/ProjectSpaceCard';
import {
  clearWikiPersistence,
  getSession,
  oneOf,
  PERSIST_KEYS,
  readLru,
  SESSION_KEYS,
  setSession,
  usePersistedState,
  useSessionState,
  writeLru,
} from './statePersist';
import { ChatText } from './studio/ChatText';
import './studio/studio-tokens.css';
import './shared/chat-shared.css';
import './wiki.css';

const WIKI_DRAWER_WIDTH_STORAGE_KEY = 'auro.wiki.knowledgeDrawerWidth';
const WIKI_DRAWER_OPEN_STORAGE_KEY = 'auro.wiki.knowledgeDrawerOpen';
const WIKI_DRAWER_DEFAULT_WIDTH = 440;
const WIKI_DRAWER_MIN_WIDTH = 360;
const WIKI_DRAWER_MAX_WIDTH = 680;
const WIKI_CHAT_MIN_STAGE_WIDTH = 440;

function clampWikiDrawerWidth(raw: number, workspaceWidth?: number): number {
  const safeRaw = Number.isFinite(raw) ? raw : WIKI_DRAWER_DEFAULT_WIDTH;
  const maxByContainer =
    typeof workspaceWidth === 'number' && workspaceWidth > 0
      ? Math.max(
          WIKI_DRAWER_MIN_WIDTH,
          Math.min(
            WIKI_DRAWER_MAX_WIDTH,
            Math.floor(workspaceWidth * 0.56),
            workspaceWidth - WIKI_CHAT_MIN_STAGE_WIDTH,
          ),
        )
      : WIKI_DRAWER_MAX_WIDTH;
  return Math.max(WIKI_DRAWER_MIN_WIDTH, Math.min(maxByContainer, Math.round(safeRaw)));
}

function readSavedWikiDrawerWidth(): number {
  try {
    const raw = localStorage.getItem(WIKI_DRAWER_WIDTH_STORAGE_KEY);
    if (raw) {
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed > 0) {
        return clampWikiDrawerWidth(parsed);
      }
    }
  } catch {
    /* ignore storage errors */
  }
  return WIKI_DRAWER_DEFAULT_WIDTH;
}

const PAGE_LABELS: Record<WikiPageSlug, { num: string; short: string; title: string; hint: string }> = {
  'stance-and-redlines': {
    num: '01',
    short: '立场与红线',
    title: '立场与底线红线',
    hint: '常驻答辩缓存 · 定位主张与绝不松口的商务/安全底线',
  },
  'facts-and-metrics': {
    num: '02',
    short: '核心数据',
    title: '核心数据与事实',
    hint: '已验证的指标、客户案例与数字口径',
  },
  'product-and-tech': {
    num: '03',
    short: '产品与架构',
    title: '产品与技术架构',
    hint: '功能边界、私有化部署形态、集成方式与交付周期',
  },
  'objections-and-comp': {
    num: '04',
    short: '竞品与异议',
    title: '竞品与异议拆解',
    hint: '竞品差异化口径与常见质疑防守框架',
  },
};

type OverviewTab = 'spaces' | 'inbox' | 'all';
type SpaceFilter = 'all' | 'pinned';
type KnowledgeTab = 'wiki' | 'raw' | 'qa';
type ProposalSourceFilter = 'all' | 'studio' | 'ppt' | 'pdf';

const OVERVIEW_TABS = ['spaces', 'inbox', 'all'] as const satisfies readonly OverviewTab[];
const SPACE_FILTERS = ['all', 'pinned'] as const satisfies readonly SpaceFilter[];
const KNOWLEDGE_TABS = ['wiki', 'raw', 'qa'] as const satisfies readonly KnowledgeTab[];
const isOverviewTab = oneOf(OVERVIEW_TABS);
const isSpaceFilter = oneOf(SPACE_FILTERS);
const isKnowledgeTab = oneOf(KNOWLEDGE_TABS);

interface WikiOverviewPrefs {
  overviewTab: OverviewTab;
  spaceFilter: SpaceFilter;
  showArchived: boolean;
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
    typeof obj.showArchived === 'boolean'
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

function formatShortDate(iso: string): string {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '';
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日`;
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
  const setOverviewTab = useCallback(
    (next: OverviewTab) => {
      setOverviewPrefs((cur) => (cur.overviewTab === next ? cur : { ...cur, overviewTab: next }));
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
  const propSearchRef = useRef<HTMLInputElement>(null);

  // AI Smart Grouping State (Uncategorized Inbox)
  const [clusterLoading, setClusterLoading] = useState(false);
  const [clusterApplying, setClusterApplying] = useState(false);
  const [clusterSuggestions, setClusterSuggestions] = useState<WikiClusterSuggestion[] | null>(null);
  const [promotingKey, setPromotingKey] = useState<string | null>(null);

  // ── Level 2 State (Wide Primary AI Conversation + Collapsible Right Knowledge Drawer, Closed by Default) ──
  const activeWikiIdRef = useRef<string | null>(activeWiki?.id ?? null);
  activeWikiIdRef.current = activeWiki?.id ?? null;
  const explicitKnowledgeTabRef = useRef<{ id: string; tab: KnowledgeTab } | null>(null);

  const [knowledgeTab, setKnowledgeTabRaw] = useState<KnowledgeTab>(() =>
    activeWiki?.id
      ? readLru<KnowledgeTab>(PERSIST_KEYS.wikiKnowledgeTab, activeWiki.id, isKnowledgeTab) ?? 'wiki'
      : 'wiki',
  );
  const setKnowledgeTab = useCallback((next: KnowledgeTab, forWikiId?: string) => {
    setKnowledgeTabRaw(next);
    const id = forWikiId ?? activeWikiIdRef.current;
    if (id) writeLru(PERSIST_KEYS.wikiKnowledgeTab, id, next);
  }, []);
  const [knowledgeDrawerOpen, setKnowledgeDrawerOpen] = useState<boolean>(() => {
    try {
      return localStorage.getItem(WIKI_DRAWER_OPEN_STORAGE_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [drawerWidth, setDrawerWidth] = useState<number>(readSavedWikiDrawerWidth);
  const [resizingDrawer, setResizingDrawer] = useState(false);
  const drawerWidthRef = useRef(drawerWidth);
  drawerWidthRef.current = drawerWidth;
  const workspaceRef = useRef<HTMLDivElement>(null);
  const drawerResizeDragRef = useRef<{ startX: number; startWidth: number; pointerId: number } | null>(null);

  useEffect(() => {
    const el = workspaceRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const obs = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width;
      if (typeof w === 'number' && w > 0) {
        setDrawerWidth((cur) => {
          const clamped = clampWikiDrawerWidth(cur, w);
          return clamped === cur ? cur : clamped;
        });
      }
    });
    obs.observe(el);
    return () => obs.disconnect();
  }, [activeWiki?.id]);

  const handleDrawerResizePointerDown = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    drawerResizeDragRef.current = {
      startX: e.clientX,
      startWidth: drawerWidthRef.current,
      pointerId: e.pointerId,
    };
    setResizingDrawer(true);
  }, []);

  const handleDrawerResizePointerMove = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = drawerResizeDragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const workspaceWidth = workspaceRef.current?.clientWidth;
    const next = clampWikiDrawerWidth(drag.startWidth + (drag.startX - e.clientX), workspaceWidth);
    setDrawerWidth(next);
  }, []);

  const finishDrawerResize = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = drawerResizeDragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    drawerResizeDragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    setResizingDrawer(false);
    try {
      localStorage.setItem(WIKI_DRAWER_WIDTH_STORAGE_KEY, String(drawerWidthRef.current));
    } catch {
      /* ignore storage errors */
    }
  }, []);

  const handleResetDrawerWidth = useCallback(() => {
    const workspaceWidth = workspaceRef.current?.clientWidth;
    const next = clampWikiDrawerWidth(WIKI_DRAWER_DEFAULT_WIDTH, workspaceWidth);
    setDrawerWidth(next);
    try {
      localStorage.setItem(WIKI_DRAWER_WIDTH_STORAGE_KEY, String(next));
    } catch {
      /* ignore storage errors */
    }
  }, []);
  const [pendingChatPrompt, setPendingChatPrompt] = useState<PendingWikiChatPrompt | null>(null);
  const chatPromptSeqRef = useRef(0);
  const [newPptModalOpen, setNewPptModalOpen] = useState(false);
  const [newPptInitialPrompt, setNewPptInitialPrompt] = useState<string | undefined>(undefined);

  const initialDrawerFilters = activeWiki?.id
    ? getSession<WikiDrawerFilters>(
        `${SESSION_KEYS.wikiDrawerFiltersPrefix}:${activeWiki.id}`,
        DEFAULT_WIKI_DRAWER_FILTERS,
      )
    : DEFAULT_WIKI_DRAWER_FILTERS;
  const [pageFilter, setPageFilterRaw] = useState<'all' | WikiPageSlug>(initialDrawerFilters.pageFilter);
  const [qaBadgeFilter, setQaBadgeFilterRaw] = useState<string>(initialDrawerFilters.qaBadgeFilter);
  const [qaQuery, setQaQueryRaw] = useState(initialDrawerFilters.qaQuery);
  const drawerFiltersRef = useRef<WikiDrawerFilters>(initialDrawerFilters);
  drawerFiltersRef.current = { pageFilter, qaBadgeFilter, qaQuery };

  const persistDrawerFilters = useCallback((next: WikiDrawerFilters, forWikiId?: string) => {
    const id = forWikiId ?? activeWikiIdRef.current;
    if (id) {
      setSession<WikiDrawerFilters>(`${SESSION_KEYS.wikiDrawerFiltersPrefix}:${id}`, next);
    }
  }, []);

  const setPageFilter = useCallback(
    (next: 'all' | WikiPageSlug) => {
      setPageFilterRaw(next);
      const updated: WikiDrawerFilters = { ...drawerFiltersRef.current, pageFilter: next };
      drawerFiltersRef.current = updated;
      persistDrawerFilters(updated);
    },
    [persistDrawerFilters],
  );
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
  const [dragging, setDragging] = useState(false);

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
  const qaSearchRef = useRef<HTMLInputElement>(null);
  const [rawQuery, setRawQuery] = useState('');
  const debouncedRawQuery = useDebouncedValue(rawQuery, 150);
  const rawSearchRef = useRef<HTMLInputElement>(null);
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

  const [highlightedPageSlug, setHighlightedPageSlug] = useState<WikiPageSlug | null>(null);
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
  const rawReqSeqRef = useRef(0);
  const openReqSeqRef = useRef(0);
  const [copiedPathKey, setCopiedPathKey] = useState<string | null>(null);
  const copyPathTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyPathTimerRef.current !== null) {
        window.clearTimeout(copyPathTimerRef.current);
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
      if (e.isComposing || e.keyCode === 229) return;
      if (
        document.querySelector(
          '.settings-modal-backdrop, .ant-modal-root .ant-modal-wrap:not([style*="display: none"])',
        )
      ) {
        return;
      }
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
    setDragging(false);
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

  // Restore per-project Level 2 tab & drawer filters when switching projects
  const prevActiveIdRef = useRef<string | null>(activeWiki?.id ?? null);
  const pendingNewPptProjectIdRef = useRef<string | null>(null);
  useEffect(() => {
    const nextId = activeWiki?.id ?? null;
    if (nextId !== prevActiveIdRef.current) {
      rawReqSeqRef.current += 1;
      setRawPreview(null);
      setRawPreviewExpanded(false);
      setLoadingRawId(null);
      setPendingChatPrompt(null);
    }
    if (nextId && nextId !== prevActiveIdRef.current) {
      const explicitTab =
        explicitKnowledgeTabRef.current?.id === nextId ? explicitKnowledgeTabRef.current.tab : null;
      explicitKnowledgeTabRef.current = null;
      const restoredTab =
        explicitTab ?? readLru<KnowledgeTab>(PERSIST_KEYS.wikiKnowledgeTab, nextId, isKnowledgeTab) ?? 'wiki';
      setKnowledgeTabRaw(restoredTab);

      const restoredFilters = getSession<WikiDrawerFilters>(
        `${SESSION_KEYS.wikiDrawerFiltersPrefix}:${nextId}`,
        DEFAULT_WIKI_DRAWER_FILTERS,
      );
      drawerFiltersRef.current = restoredFilters;
      setPageFilterRaw(restoredFilters.pageFilter);
      setQaBadgeFilterRaw(restoredFilters.qaBadgeFilter);
      setQaQueryRaw(restoredFilters.qaQuery);
      setRawQuery('');

      setEditingSlug(null);
      setEditBaseMarkdown(null);
      setEditInitialDraft('');
      if (pendingNewPptProjectIdRef.current === nextId) {
        pendingNewPptProjectIdRef.current = null;
        setNewPptInitialPrompt(undefined);
        setNewPptModalOpen(true);
      } else {
        setNewPptModalOpen(false);
        setNewPptInitialPrompt(undefined);
      }
    }
    prevActiveIdRef.current = nextId;
  }, [activeWiki?.id]);

  // Open create-project modal when triggered from Sidebar "+"
  const prevCreateTriggerRef = useRef(createTrigger);
  useEffect(() => {
    if (createTrigger > prevCreateTriggerRef.current) {
      prevCreateTriggerRef.current = createTrigger;
      openCreateModal();
    }
  }, [createTrigger]);

  const openCreateModal = () => {
    setMetaEditId(null);
    setMetaName('');
    setMetaDesc('');
    setMetaIcon(DEFAULT_PROJECT_ICON);
    setMetaModalOpen(true);
  };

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
        setKnowledgeTab('wiki');
      }
      setMetaModalOpen(false);
    } catch (err) {
      message.error(cleanWikiError(err));
    } finally {
      savingMetaRef.current = false;
      setSavingMeta(false);
    }
  };

  const setKnowledgeOpenPersist = useCallback((next: boolean) => {
    setKnowledgeDrawerOpen(next);
    try {
      localStorage.setItem(WIKI_DRAWER_OPEN_STORAGE_KEY, next ? '1' : '0');
    } catch {
      /* ignore */
    }
  }, []);

  const toggleKnowledgeDrawer = useCallback(() => {
    setKnowledgeDrawerOpen((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(WIKI_DRAWER_OPEN_STORAGE_KEY, next ? '1' : '0');
      } catch {
        /* ignore */
      }
      return next;
    });
  }, []);

  const openProjectDetail = useCallback(
    (id: string, opts?: { tab?: KnowledgeTab; openChat?: boolean; openNewPpt?: boolean }) => {
      const targetTab =
        opts?.tab ?? readLru<KnowledgeTab>(PERSIST_KEYS.wikiKnowledgeTab, id, isKnowledgeTab) ?? 'wiki';
      const switchingAway = activeWikiIdRef.current !== id || (opts?.tab !== undefined && opts.tab !== 'wiki');
      const proceed = async () => {
        const seq = ++openReqSeqRef.current;
        pendingNewPptProjectIdRef.current = opts?.openNewPpt ? id : null;
        explicitKnowledgeTabRef.current = opts?.tab !== undefined ? { id, tab: opts.tab } : null;
        setPendingChatPrompt(null);
        setEditingSlug(null);
        setEditBaseMarkdown(null);
        setEditInitialDraft('');
        if (opts?.tab !== undefined) {
          setKnowledgeTab(opts.tab, id);
        } else {
          setKnowledgeTabRaw(targetTab);
        }
        const restoredFilters = getSession<WikiDrawerFilters>(
          `${SESSION_KEYS.wikiDrawerFiltersPrefix}:${id}`,
          DEFAULT_WIKI_DRAWER_FILTERS,
        );
        drawerFiltersRef.current = restoredFilters;
        setPageFilterRaw(restoredFilters.pageFilter);
        setQaBadgeFilterRaw(restoredFilters.qaBadgeFilter);
        setQaQueryRaw(restoredFilters.qaQuery);
        if (opts?.tab === 'raw' || opts?.tab === 'qa') {
          setKnowledgeOpenPersist(true);
        } else if (opts?.openChat) {
          setKnowledgeOpenPersist(false);
        }
        try {
          await api.wikiOpen(id);
          if (seq !== openReqSeqRef.current) return;
          if (opts?.openNewPpt && activeWikiIdRef.current === id) {
            pendingNewPptProjectIdRef.current = null;
            setNewPptInitialPrompt(undefined);
            setNewPptModalOpen(true);
          }
        } catch (err) {
          if (seq === openReqSeqRef.current) {
            pendingNewPptProjectIdRef.current = null;
            message.error(cleanWikiError(err));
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
    [confirmDiscardWikiEdit, message, setKnowledgeOpenPersist, setKnowledgeTab],
  );

  // Open project space + New PPT composer when triggered from Sidebar "+" / context menu.
  const prevNewPptSeqRef = useRef(0);
  useEffect(() => {
    if (!newPptRequest || newPptRequest.seq === prevNewPptSeqRef.current) return;
    prevNewPptSeqRef.current = newPptRequest.seq;
    onConsumeNewPptRequest?.(newPptRequest.seq);
    void openProjectDetail(newPptRequest.projectId, { openNewPpt: true });
  }, [newPptRequest, onConsumeNewPptRequest, openProjectDetail]);

  const backToOverview = () => {
    confirmDiscardWikiEdit(() => {
      void (async () => {
        const seq = ++openReqSeqRef.current;
        rawReqSeqRef.current += 1;
        setRawPreview(null);
        setRawPreviewExpanded(false);
        setLoadingRawId(null);
        pendingNewPptProjectIdRef.current = null;
        setPendingChatPrompt(null);
        setEditingSlug(null);
        setEditBaseMarkdown(null);
        setEditInitialDraft('');
        setNewPptModalOpen(false);
        try {
          await api.wikiOpen(null);
          if (seq !== openReqSeqRef.current) return;
        } catch (err) {
          if (seq === openReqSeqRef.current) message.error(cleanWikiError(err));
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
    setDragging(false);
    if (!activeWiki || isBusyHere) return;
    const paths = Array.from(e.dataTransfer.files)
      .map((f) => api.pathForFile(f))
      .filter(Boolean);
    if (paths.length === 0) return;
    setKnowledgeTab('raw');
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
      modal.confirm({
        title: `删除项目「${w.name}」？`,
        content: '该项目的知识库与原始资料目录将移入废纸篓；项目下的 PPT 方案与提词卡不会被删除，会自动转入「未归类收件箱」。',
        okText: '移入废纸篓',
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
      void openProjectDetail(id, { openNewPpt: true });
    },
    [openProjectDetail],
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
      setHighlightedPageSlug(null);
      setHighlightedQaId(null);
      setHighlightedConflictId(null);
      citeHighlightTimerRef.current = null;
    }, 2400);
  }, []);

  const handleNavigateCitation = useCallback(
    (citation: WikiChatCitation) => {
      setKnowledgeOpenPersist(true);
      if (citation.kind === 'page' && citation.slug) {
        setKnowledgeTab('wiki');
        setPageFilter(citation.slug);
        setHighlightedQaId(null);
        setHighlightedConflictId(null);
        setHighlightedPageSlug(citation.slug);
        scheduleHighlightScroll(`[data-page-slug="${CSS.escape(citation.slug)}"]`);
      } else if (citation.kind === 'raw') {
        setKnowledgeTab('raw');
        setRawQuery('');
        if (citation.sourceId) void openRawPreview(citation.sourceId);
      } else if (citation.kind === 'qa') {
        setKnowledgeTab('qa');
        setQaBadgeFilter('all');
        setQaQuery('');
        setHighlightedPageSlug(null);
        setHighlightedConflictId(null);
        if (citation.qaId) {
          setHighlightedQaId(citation.qaId);
          scheduleHighlightScroll(`[data-qa-id="${CSS.escape(citation.qaId)}"]`);
        }
      } else if (citation.kind === 'conflict') {
        setKnowledgeTab('wiki');
        setPageFilter('all');
        setHighlightedPageSlug(null);
        setHighlightedQaId(null);
        if (citation.conflictId) {
          setHighlightedConflictId(citation.conflictId);
          scheduleHighlightScroll(`[data-conflict-id="${CSS.escape(citation.conflictId)}"]`);
        }
      }
    },
    [openRawPreview, scheduleHighlightScroll, setKnowledgeOpenPersist],
  );

  const handleAskInChat = useCallback((text: string) => {
    const wikiId = activeWikiIdRef.current;
    if (!wikiId) return;
    const seq = ++chatPromptSeqRef.current;
    setPendingChatPrompt({ seq, wikiId, text });
  }, []);

  const handleConsumePendingPrompt = useCallback((seq: number) => {
    setPendingChatPrompt((prev) => (prev && prev.seq === seq ? null : prev));
  }, []);

  const handleCreatePptWithIdea = useCallback((ideaPrompt: string) => {
    setNewPptInitialPrompt(ideaPrompt);
    setNewPptModalOpen(true);
  }, []);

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
          <header className="wk-topbar wk-topbar--workspace drag">
            <div className="wk-topbar__crumb">
              <span className="wk-topbar__badge" aria-hidden="true">
                <TopbarPageIcon kind="projects" size={16} />
              </span>
              <h1 className="wk-topbar__title">项目空间</h1>
            </div>
            <span className="wk-spacer" />
            <div className="wk-topbar__actions no-drag">
              <Tooltip title="导入已有 .pptx / .pdf 准备提词卡">
                <button
                  type="button"
                  className="wk-btn"
                  disabled={prepRunning}
                  onClick={() => onImportDeckInProject(null)}
                >
                  <RiUploadCloud2Line size={14} />
                  <span>导入文稿</span>
                </button>
              </Tooltip>
              <button type="button" className="wk-btn wk-btn--primary" onClick={openCreateModal}>
                <RiAddLine size={15} />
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
              {/* Missing API Key Banner */}
              {apiKeySource === 'none' && (
                <div className="wk-notice" role="status">
                  <span className="wk-notice__icon" aria-hidden="true">
                    <RiKey2Line size={16} />
                  </span>
                  <div className="wk-notice__text">
                    <strong>尚未配置模型服务的 API Key</strong>
                    <span>填写密钥后即可自动生成 PPT 方案、编译项目知识库与使用项目 AI 对话。</span>
                  </div>
                  <Button size="small" type="primary" onClick={onOpenSettings}>
                    去设置
                  </Button>
                </div>
              )}

              {/* First-time onboarding card when completely empty (preserve archived toggle if archived projects exist) */}
              {wikis.length === 0 && allProposals.length === 0 ? (
                <section>
                  <div className="wk-sec-head">
                    <span className="wk-sec-title">快速开始</span>
                  </div>
                  <div className={`wk-group-card ${overviewDragging ? 'is-drag' : ''}`}>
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
                          type="button"
                          role="tab"
                          aria-selected={overviewTab === 'spaces'}
                          className={`wk-seg__btn ${overviewTab === 'spaces' ? 'is-active' : ''}`}
                          onClick={() => setOverviewTab('spaces')}
                        >
                          <span>项目空间</span>
                          <span className="wk-seg__count">{activeProjects.length}</span>
                        </button>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={overviewTab === 'inbox'}
                          className={`wk-seg__btn ${overviewTab === 'inbox' ? 'is-active' : ''}`}
                          onClick={() => setOverviewTab('inbox')}
                        >
                          <span>未归类收件箱</span>
                          <span
                            className={`wk-seg__count ${
                              uncategorizedProposals.length > 0 ? 'wk-seg__count--accent' : ''
                            }`}
                          >
                            {uncategorizedProposals.length}
                          </span>
                        </button>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={overviewTab === 'all'}
                          className={`wk-seg__btn ${overviewTab === 'all' ? 'is-active' : ''}`}
                          onClick={() => setOverviewTab('all')}
                        >
                          <span>全部文稿</span>
                          <span className="wk-seg__count">{allProposals.length}</span>
                        </button>
                      </div>

                      {overviewTab === 'spaces' && activeProjects.some((w) => w.pinned) && (
                        <div className="wk-pills wk-pills--compact" role="tablist" aria-label="筛选项目空间">
                          <button
                            type="button"
                            role="tab"
                            aria-selected={spaceFilter === 'all'}
                            className={`wk-pill ${spaceFilter === 'all' ? 'is-active' : ''}`}
                            onClick={() => setSpaceFilter('all')}
                          >
                            全部
                          </button>
                          <button
                            type="button"
                            role="tab"
                            aria-selected={spaceFilter === 'pinned'}
                            className={`wk-pill ${spaceFilter === 'pinned' ? 'is-active' : ''}`}
                            onClick={() => setSpaceFilter('pinned')}
                          >
                            已置顶
                          </button>
                        </div>
                      )}

                      {overviewTab === 'all' && activeSourceKinds.length > 1 && (
                        <div className="wk-pills wk-pills--compact" role="tablist" aria-label="按来源筛选">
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
                              role="tab"
                              aria-selected={propSourceFilter === id}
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

                      {overviewTab === 'all' && (activeProjects.length >= 1 || uncategorizedProposals.length > 0) && (
                        <Select
                          size="small"
                          className="wk-proj-filter"
                          value={propProjectFilter}
                          onChange={setPropProjectFilter}
                          popupMatchSelectWidth={false}
                          options={[
                            { value: 'all', label: '全部项目' },
                            ...activeProjects.map((w) => ({ value: w.id, label: w.name })),
                            ...(uncategorizedProposals.length > 0
                              ? [{ value: '__uncategorized__', label: '未归类' }]
                              : []),
                          ]}
                        />
                      )}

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
                          <kbd className="studio-kbd wk-search__kbd" aria-hidden="true">/</kbd>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* ── Tab 1: Rich Project Spaces Grid ── */}
                  {overviewTab === 'spaces' && (
                    <section className="wk-ov-section">
                      <div className="wk-spaces-grid">
                        {filteredProjects.map((w) => (
                          <ProjectSpaceCard
                            key={w.id}
                            project={w}
                            proposals={proposalsByProject.get(w.id) ?? EMPTY_PROJECT_PROPOSALS}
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

                        <button
                          type="button"
                          className="wk-space-new-card"
                          onClick={openCreateModal}
                        >
                          <span className="wk-space-new-card__ico" aria-hidden="true">
                            <RiAddLine size={17} />
                          </span>
                          <strong>新建项目空间</strong>
                        </button>
                      </div>

                      {uncategorizedProposals.length > 0 && (
                        <div className="wk-inbox-nudge">
                          <span className="wk-inbox-nudge__lead">
                            <RiSparkling2Line size={13} className="wk-inbox-nudge__ico" aria-hidden="true" />
                            <span className="wk-inbox-nudge__text">
                              <strong>{uncategorizedProposals.length}</strong> 份未归类文稿可由 AI 自动分组
                            </span>
                          </span>
                          <button
                            type="button"
                            className="wk-inbox-nudge__link"
                            onClick={() => setOverviewTab('inbox')}
                          >
                            <span>去收件箱整理</span>
                            <RiArrowRightLine size={12} />
                          </button>
                        </div>
                      )}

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
                    <section className="wk-ov-section">
                      <div className="wk-inbox-bar">
                        <span className="wk-inbox-bar__hint">
                          首页随手新建或导入的文稿暂存于此，可单份归入项目、转为新项目，或由 AI 按主题自动分组
                        </span>
                        <button
                          type="button"
                          className="wk-btn wk-btn--soft-primary wk-inbox-bar__ai"
                          disabled={clusterLoading || clusterApplying || uncategorizedProposals.length === 0}
                          onClick={() => void handleRequestClusters()}
                        >
                          {clusterLoading ? (
                            <RiLoader4Line size={13} className="spin" />
                          ) : (
                            <RiSparkling2Line size={13} />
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
                        <div className="wk-prop-grid wk-prop-grid--overview">
                          {filteredUncategorized.map((prop) => (
                            <div key={prop.key} className="wk-inbox-item">
                              <ProposalCard
                                proposal={prop}
                                projects={wikis}
                                projectBadge={null}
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
                            </div>
                          ))}
                        </div>
                      )}
                    </section>
                  )}

                  {/* ── Tab 3: All Decks Fallback Gallery ── */}
                  {overviewTab === 'all' && (
                    <section className="wk-ov-section">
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
                        <div className="wk-prop-grid wk-prop-grid--overview">
                          {filteredAllProposals.map((prop) => (
                            <ProposalCard
                              key={prop.key}
                              proposal={prop}
                              projects={wikis}
                              projectBadge={prop.projectId ? projectById.get(prop.projectId) ?? null : null}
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
                </>
              )}
            </div>
          </div>
        </>
      ) : (
        /* ── Level 2: Project Knowledge Workspace (Left) + Collapsible Context Chat (Right) ── */
        <>
          <header className="wk-topbar wk-topbar--workspace drag">
            <button type="button" className="wk-crumb-btn no-drag" onClick={() => void backToOverview()}>
              <RiArrowLeftLine size={13} />
              <span>项目空间</span>
            </button>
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

            {isBusyHere && busy ? (
              <span className="wk-space-status wk-space-status--busy no-drag" role="status">
                <RiLoader4Line size={11} className="spin" />
                <span>{busy.label}</span>
              </span>
            ) : activeWiki.conflicts.length > 0 ? (
              <button
                type="button"
                className="wk-space-status wk-space-status--warn no-drag"
                onClick={() => {
                  setKnowledgeTab('wiki');
                  setKnowledgeOpenPersist(true);
                }}
              >
                <RiErrorWarningLine size={11} />
                <span>{activeWiki.conflicts.length} 处冲突</span>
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
                disabled={isBusyHere}
                onClick={() => void runWikiAction(() => api.wikiChooseFiles(activeWiki.id))}
              >
                <RiUploadCloud2Line size={14} />
                <span>投喂资料</span>
              </button>

              <Tooltip
                title={
                  knowledgeDrawerOpen
                    ? '收起右侧知识库，回到宽屏 AI 对话'
                    : `展开项目知识库（${activePagesCount}/4 脉络 · ${activeWiki.rawSources.length} 原始资料 · ${activeWiki.qaItems.length} 真题）`
                }
                placement="bottomRight"
              >
                <button
                  type="button"
                  className={`wk-btn wk-btn--ghost wk-kb-toggle-btn ${knowledgeDrawerOpen ? 'is-active' : ''}`}
                  aria-expanded={knowledgeDrawerOpen}
                  onClick={toggleKnowledgeDrawer}
                >
                  <RiBookOpenLine size={14} />
                  <span>知识库</span>
                  <span className="wk-kb-toggle-btn__count">
                    {activePagesCount + activeWiki.rawSources.length + activeWiki.qaItems.length}
                  </span>
                  {activeWiki.conflicts.length > 0 && (
                    <span className="wk-kb-toggle-btn__dot" aria-hidden="true" />
                  )}
                </button>
              </Tooltip>

              <button
                type="button"
                className="wk-btn wk-btn--primary"
                onClick={() => {
                  setNewPptInitialPrompt(undefined);
                  setNewPptModalOpen(true);
                }}
              >
                <RiSparkling2Line size={14} />
                <span>基于项目建 PPT</span>
              </button>

              <Dropdown
                trigger={['click']}
                placement="bottomRight"
                menu={{
                  items: [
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
                      label: '在 Finder 中打开资料目录',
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

          <div
            ref={workspaceRef}
            className={`wk-workspace ${knowledgeDrawerOpen ? 'has-kb-drawer' : ''} ${resizingDrawer ? 'is-resizing-chat' : ''}`}
          >
            {/* Primary Stage: Wide Centered AI Conversation (Default 100% Width) */}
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
              pendingPrompt={pendingChatPrompt && pendingChatPrompt.wikiId === activeWiki.id ? pendingChatPrompt : null}
              onConsumePendingPrompt={handleConsumePendingPrompt}
              knowledgeDrawerOpen={knowledgeDrawerOpen}
              resizing={resizingDrawer}
              onOpenSettings={onOpenSettings}
              onNavigateCitation={handleNavigateCitation}
              onCreatePptWithIdea={handleCreatePptWithIdea}
              onOpenExtractQa={handleOpenExtractQa}
              onOpenSaveToWiki={handleOpenSaveToWiki}
            />

            {/* Drag-to-Resize Handle for Right Collapsible Knowledge Drawer */}
            {knowledgeDrawerOpen && (
              <div
                className={`wk-chat-resizer ${resizingDrawer ? 'is-dragging' : ''}`}
                role="separator"
                aria-orientation="vertical"
                aria-label="拖拽调整右侧知识库宽度（双击恢复默认）"
                aria-valuemin={WIKI_DRAWER_MIN_WIDTH}
                aria-valuemax={WIKI_DRAWER_MAX_WIDTH}
                aria-valuenow={drawerWidth}
                title="拖拽调整宽度（双击恢复默认）"
                onPointerDown={handleDrawerResizePointerDown}
                onPointerMove={handleDrawerResizePointerMove}
                onPointerUp={finishDrawerResize}
                onPointerCancel={finishDrawerResize}
                onDoubleClick={handleResetDrawerWidth}
              />
            )}

            {/* Right Collapsible Drawer: Project Knowledge Workspace (知识脉络 / 原始资料 / 答辩真题) */}
            <aside
              style={{ '--wk-drawer-w': `${drawerWidth}px` } as CSSProperties}
              className={[
                'wk-kb-drawer',
                knowledgeDrawerOpen ? '' : 'wk-kb-drawer--collapsed',
                resizingDrawer ? 'is-resizing' : '',
              ]
                .filter(Boolean)
                .join(' ')}
              aria-label="项目知识库抽屉"
              aria-hidden={!knowledgeDrawerOpen || undefined}
            >
              <div className="wk-main-col">
                <div
                  className={`wk-scroll wk-main-pane ${dragging ? 'is-drag' : ''}`}
                  onDragOver={(e) => {
                    if (e.dataTransfer.types.includes('Files')) {
                      e.preventDefault();
                      if (!dragging) setDragging(true);
                    }
                  }}
                  onDragLeave={(e) => {
                    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                      setDragging(false);
                    }
                  }}
                  onDrop={(e) => void handleDropFilesOnDetail(e)}
                >
                  <div className="wk-col wk-col--workspace">
                    {/* Level 1: Crisp 42px Underline Primary Tab Bar */}
                    <div className="wk-drawer-bar">
                      <div className="wk-drawer-tabs" role="tablist" aria-label="项目知识板块">
                        <button
                          type="button"
                          role="tab"
                          aria-selected={knowledgeTab === 'wiki'}
                          title={`已编译 ${activePagesCount}/4 个脉络 · 常驻红线缓存 ${stanceChars.toLocaleString()} / 2,500 字`}
                          className={`wk-drawer-tab ${knowledgeTab === 'wiki' ? 'is-active' : ''}`}
                          onClick={() => setKnowledgeTab('wiki')}
                        >
                          <span>知识脉络</span>
                          <span className="wk-drawer-tab__count">{activePagesCount}</span>
                        </button>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={knowledgeTab === 'raw'}
                          className={`wk-drawer-tab ${knowledgeTab === 'raw' ? 'is-active' : ''}`}
                          onClick={() => confirmDiscardWikiEdit(() => setKnowledgeTab('raw'))}
                        >
                          <span>原始资料</span>
                          <span className="wk-drawer-tab__count">{activeWiki.rawSources.length}</span>
                        </button>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={knowledgeTab === 'qa'}
                          className={`wk-drawer-tab ${knowledgeTab === 'qa' ? 'is-active' : ''}`}
                          onClick={() => confirmDiscardWikiEdit(() => setKnowledgeTab('qa'))}
                        >
                          <span>答辩真题</span>
                          <span className="wk-drawer-tab__count">{activeWiki.qaItems.length}</span>
                        </button>
                      </div>

                      <div className="wk-drawer-bar__actions">
                        <Dropdown
                          trigger={['click']}
                          placement="bottomRight"
                          menu={{
                            items: [
                              {
                                key: 'copy-dir',
                                icon: <RiFileCopyLine size={14} />,
                                label: '复制知识库目录地址',
                                onClick: () => void handleCopyWikiPath(activeWiki.id, { kind: 'dir' }, 'drawer:path'),
                              },
                              {
                                key: 'copy-index',
                                icon: <RiFileTextLine size={14} />,
                                label: '复制目录索引地址 (index.md)',
                                onClick: () => void handleCopyWikiPath(activeWiki.id, { kind: 'index' }, 'drawer:path'),
                              },
                              {
                                key: 'copy-agent-guide',
                                icon: <RiRobot2Line size={14} />,
                                label: '复制给外部 Agent 的读取指引',
                                onClick: () => void handleCopyAgentGuide(activeWiki.id, 'drawer:path'),
                              },
                              { type: 'divider' },
                              {
                                key: 'open-finder',
                                icon: <RiFolderOpenLine size={14} />,
                                label: '在 Finder 中打开目录',
                                onClick: () => void runWikiAction(() => api.wikiOpenInFinder(activeWiki.id)),
                              },
                            ],
                          }}
                        >
                          <Tooltip title="复制知识库本地文件地址，供外部 Agent 读取" placement="bottom">
                            <button
                              type="button"
                              className={`wk-drawer-act-btn ${copiedPathKey === 'drawer:path' ? 'is-copied' : ''}`}
                              aria-label="复制知识库文件地址"
                            >
                              {copiedPathKey === 'drawer:path' ? (
                                <RiCheckLine size={13} aria-hidden="true" />
                              ) : (
                                <RiFileCopyLine size={13} aria-hidden="true" />
                              )}
                              <span>{copiedPathKey === 'drawer:path' ? '已复制' : '地址'}</span>
                            </button>
                          </Tooltip>
                        </Dropdown>
                        <Tooltip title="补充口述笔记" placement="bottom">
                          <button
                            type="button"
                            className="wk-drawer-act-btn"
                            disabled={isBusyHere}
                            onClick={() => setNoteModalOpen(true)}
                          >
                            <RiAddLine size={13} aria-hidden="true" />
                            <span>笔记</span>
                          </button>
                        </Tooltip>
                        <Tooltip title="收起知识库，回到宽屏对话" placement="bottomRight">
                          <button
                            type="button"
                            className="wk-icon-btn wk-drawer-close-btn"
                            aria-label="关闭知识库"
                            onClick={() => setKnowledgeOpenPersist(false)}
                          >
                            <RiCloseLine size={15} />
                          </button>
                        </Tooltip>
                      </div>
                    </div>

                    {/* Level 2 (Sticky): Subordinate Sub-Filter Strip Directly Below Level 1 */}
                    {knowledgeTab === 'wiki' && (
                      <div className="wk-subbar" role="group" aria-label="筛选知识脉络板块">
                        <div className="wk-subbar__scroller">
                          <button
                            type="button"
                            className={`wk-subtab ${pageFilter === 'all' ? 'is-active' : ''}`}
                            onClick={() => setPageFilter('all')}
                          >
                            全部
                          </button>
                          {activeWiki.pages.map((p) => {
                            const meta = PAGE_LABELS[p.slug];
                            return (
                              <button
                                key={p.slug}
                                type="button"
                                className={`wk-subtab ${pageFilter === p.slug ? 'is-active' : ''}`}
                                onClick={() => {
                                  if (editingSlug && editingSlug !== p.slug) {
                                    confirmDiscardWikiEdit(() => setPageFilter(p.slug));
                                  } else {
                                    setPageFilter(p.slug);
                                  }
                                }}
                              >
                                {meta ? `${meta.num} ${meta.short}` : p.title}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    {isBusyHere && busy && (
                      <div className="wk-busy-bar" role="status">
                        <RiLoader4Line size={14} className="spin" />
                        <span>{busy.label}</span>
                      </div>
                    )}

                  {/* ── Knowledge Tab 1: Compiled Knowledge (Editorial Document Stream) ── */}
                  {knowledgeTab === 'wiki' && (
                    <div className="wk-doc-stream">
                      {activeWiki.description && (
                        <div className="wk-drawer-desc-strip">
                          <button
                            type="button"
                            className="wk-drawer-desc"
                            title={`${activeWiki.description}（点击编辑项目简介）`}
                            onClick={() => openEditMetaModal(activeWiki)}
                          >
                            <span className="wk-drawer-desc__text">{activeWiki.description}</span>
                            <RiEditLine size={11} className="wk-drawer-desc__edit" aria-hidden="true" />
                          </button>
                        </div>
                      )}
                      {activeWiki.conflicts.map((cf) => (
                        <div
                          key={cf.id}
                          data-conflict-id={cf.id}
                          className={`wk-conflict ${highlightedConflictId === cf.id ? 'is-cite-highlight' : ''}`}
                        >
                          <div className="wk-conflict__head">
                            <span className="wk-conflict__title">
                              <RiErrorWarningLine size={14} />
                              <span>口径冲突待确认：{cf.topic}</span>
                            </span>
                            <div className="wk-conflict__acts">
                              <button
                                type="button"
                                className="wk-btn wk-btn--sm wk-conflict-keep-btn"
                                disabled={isBusyHere}
                                onClick={() =>
                                  void runWikiAction(() => api.wikiResolveConflict(activeWiki.id, cf.id, 'keep'))
                                }
                              >
                                保留旧口径
                              </button>
                              <button
                                type="button"
                                className="wk-btn wk-btn--primary wk-btn--sm"
                                disabled={isBusyHere}
                                onClick={() =>
                                  void runWikiAction(() => api.wikiResolveConflict(activeWiki.id, cf.id, 'adopt'))
                                }
                              >
                                采纳新文档
                              </button>
                            </div>
                          </div>
                          <div className="wk-conflict__vs">
                            <div className="wk-conflict__box">
                              <strong>原口径：</strong>
                              {cf.existingClaim}
                              <small>来源：{cf.existingSource}</small>
                            </div>
                            <div className="wk-conflict__box">
                              <strong>新导入口径：</strong>
                              {cf.incomingClaim}
                              <small>来源：{cf.incomingSource}</small>
                            </div>
                          </div>
                        </div>
                      ))}

                      {activeWiki.pages
                        .filter((p) => pageFilter === 'all' || p.slug === pageFilter)
                        .map((page) => {
                          const info = PAGE_LABELS[page.slug];
                          const editing = editingSlug === page.slug;
                          const empty = isPlaceholder(page.markdown);
                          const hasExternalUpdate =
                            editing && editBaseMarkdown !== null && page.markdown !== editBaseMarkdown;

                          const commitPageSave = async () => {
                            setSavingEdit(true);
                            try {
                              await api.wikiUpdatePage(activeWiki.id, page.slug, editDraft);
                              setEditingSlug(null);
                              setEditBaseMarkdown(null);
                              setEditInitialDraft('');
                            } catch (err) {
                              message.error(cleanWikiError(err));
                            } finally {
                              setSavingEdit(false);
                            }
                          };

                          return (
                            <section
                              key={page.slug}
                              data-page-slug={page.slug}
                              className={`wk-doc-sec ${highlightedPageSlug === page.slug ? 'is-cite-highlight' : ''} ${editing ? 'is-editing' : ''}`}
                            >
                              <div className="wk-doc-sec__head">
                                <div className="wk-doc-sec__top">
                                  <div className="wk-doc-sec__title-row">
                                    {info?.num && <span className="wk-doc-sec__num">{info.num}</span>}
                                    <h3>{info?.title ?? page.title}</h3>
                                  </div>

                                  {editing ? (
                                    <div className="wk-doc-sec__edit-btns">
                                      <button
                                        type="button"
                                        className="wk-ghost-btn"
                                        disabled={savingEdit}
                                        onClick={() => {
                                          confirmDiscardWikiEdit(() => {
                                            setEditingSlug(null);
                                            setEditBaseMarkdown(null);
                                            setEditInitialDraft('');
                                          });
                                        }}
                                      >
                                        取消
                                      </button>
                                      <button
                                        type="button"
                                        className="wk-btn wk-btn--primary wk-btn--sm"
                                        disabled={savingEdit}
                                        onClick={() => {
                                          if (hasExternalUpdate) {
                                            modal.confirm({
                                              title: '确认覆盖后台新编译内容？',
                                              content: '编辑期间 AI 编译更新了该板块。继续保存将以你的草稿为准。',
                                              okText: '以我的草稿保存',
                                              cancelText: '返回检查',
                                              onOk: commitPageSave,
                                            });
                                          } else {
                                            void commitPageSave();
                                          }
                                        }}
                                      >
                                        保存
                                      </button>
                                    </div>
                                  ) : (
                                    <div className="wk-doc-sec__aside">
                                      {page.slug === 'stance-and-redlines' && (
                                        <span
                                          className="wk-doc-sec__cache"
                                          title="立场与底线红线会常驻到 AI 答辩与 PPT 创作缓存中（上限 2,500 字）"
                                        >
                                          {stanceChars.toLocaleString()}/2,500 字
                                        </span>
                                      )}
                                      <div className="wk-doc-sec__actions">
                                        <button
                                          type="button"
                                          className="wk-ghost-btn"
                                          title={`复制「${info?.title ?? page.title}」的本地 Markdown 文件地址`}
                                          aria-label={`复制「${info?.title ?? page.title}」文件地址`}
                                          onClick={() =>
                                            void handleCopyWikiPath(
                                              activeWiki.id,
                                              { kind: 'page', slug: page.slug },
                                              `page:${page.slug}`,
                                            )
                                          }
                                        >
                                          {copiedPathKey === `page:${page.slug}` ? (
                                            <RiCheckLine size={13} />
                                          ) : (
                                            <RiFileCopyLine size={13} />
                                          )}
                                          <span>{copiedPathKey === `page:${page.slug}` ? '已复制' : '地址'}</span>
                                        </button>
                                        {!empty && (
                                          <button
                                            type="button"
                                            className="wk-ghost-btn wk-ghost-btn--primary"
                                            title="结合此页内容向 AI 追问"
                                            onClick={() =>
                                              handleAskInChat(
                                                `结合「${info?.title ?? page.title}」的内容，帮我提炼成一段 30 秒口播要点`,
                                              )
                                            }
                                          >
                                            <RiChat3Line size={13} />
                                            <span>追问</span>
                                          </button>
                                        )}
                                        <button
                                          type="button"
                                          className="wk-ghost-btn"
                                          onClick={() => {
                                            const startEdit = () => {
                                              const initial = empty ? `# ${page.title}\n\n- ` : page.markdown;
                                              setEditingSlug(page.slug);
                                              setEditBaseMarkdown(page.markdown);
                                              setEditInitialDraft(initial);
                                              setEditDraft(initial);
                                            };
                                            if (editingSlug && editingSlug !== page.slug) {
                                              confirmDiscardWikiEdit(startEdit);
                                            } else {
                                              startEdit();
                                            }
                                          }}
                                        >
                                          <RiEditLine size={13} />
                                          <span>编辑</span>
                                        </button>
                                      </div>
                                    </div>
                                  )}
                                </div>
                                {info?.hint && <span className="wk-doc-sec__hint">{info.hint}</span>}
                              </div>

                              {editing ? (
                                <div className="wk-editor-wrap">
                                  {hasExternalUpdate && (
                                    <div className="wk-editor-conflict" role="alert">
                                      <RiErrorWarningLine size={14} />
                                      <span>
                                        后台 AI 编译已更新此板块内容；你的本地草稿已保留，直接保存将覆盖新编译结果。
                                      </span>
                                      <button
                                        type="button"
                                        className="wk-btn wk-btn--sm"
                                        onClick={() => {
                                          setEditBaseMarkdown(page.markdown);
                                          setEditInitialDraft(page.markdown);
                                          setEditDraft(page.markdown);
                                        }}
                                      >
                                        载入新版
                                      </button>
                                    </div>
                                  )}
                                  <Input.TextArea
                                    value={editDraft}
                                    onChange={(e) => setEditDraft(e.target.value)}
                                    autoSize={{ minRows: 6, maxRows: 20 }}
                                    autoFocus
                                  />
                                </div>
                              ) : empty ? (
                                <p className="wk-doc-sec__empty">
                                  尚未沉淀内容。点击右上角「投喂资料」导入项目文档，或在文末补充口述背景自动编译填充。
                                </p>
                              ) : (
                                <div className="wk-doc-sec__body">
                                  <ChatText
                                    text={page.markdown}
                                    onClickSourceChip={handleClickSourceChip}
                                  />
                                </div>
                              )}
                            </section>
                          );
                        })}

                      <WikiQuickIngestDock disabled={isBusyHere} onSubmitText={handleQuickIngestText} />
                    </div>
                  )}

                  {/* ── Knowledge Tab 2: Raw Sources (Flat Minimal Borderless Rows) ── */}
                  {knowledgeTab === 'raw' && (
                    <div className="wk-raw-pane">
                      {activeWiki.description && (
                        <div className="wk-drawer-desc-strip">
                          <button
                            type="button"
                            className="wk-drawer-desc"
                            title={`${activeWiki.description}（点击编辑项目简介）`}
                            onClick={() => openEditMetaModal(activeWiki)}
                          >
                            <span className="wk-drawer-desc__text">{activeWiki.description}</span>
                            <RiEditLine size={11} className="wk-drawer-desc__edit" aria-hidden="true" />
                          </button>
                        </div>
                      )}
                      <div
                        className={`wk-drop-strip ${dragging ? 'is-drag' : ''}`}
                        title="支持 PDF / Word / PPTX / Markdown，原文只读留档并自动同步到 AI 对话与 PPT 创作"
                      >
                        <div className="wk-drop-strip__copy">
                          <RiUploadCloud2Line size={14} aria-hidden="true" />
                          <span>
                            {dragging
                              ? '松手立即导入并自动增量编译'
                              : '拖入 PDF / Word / PPTX / Markdown 留档并增量编译'}
                          </span>
                        </div>
                        <div className="wk-drop-strip__acts">
                          <button
                            type="button"
                            className="wk-ghost-btn"
                            disabled={isBusyHere}
                            onClick={() => setNoteModalOpen(true)}
                          >
                            粘贴笔记
                          </button>
                          <button
                            type="button"
                            className="wk-ghost-btn wk-ghost-btn--primary"
                            disabled={isBusyHere}
                            onClick={() => void runWikiAction(() => api.wikiChooseFiles(activeWiki.id))}
                          >
                            选择文件
                          </button>
                        </div>
                      </div>

                      {(activeWiki.rawSources.length >= 2 || rawQuery) && (
                        <div className="wk-drawer-search">
                          <RiSearchLine size={13} className="wk-drawer-search__icon" aria-hidden="true" />
                          <input
                            ref={rawSearchRef}
                            type="text"
                            className="wk-drawer-search__input"
                            aria-label="搜索原始资料"
                            value={rawQuery}
                            onChange={(e) => setRawQuery(e.target.value)}
                            placeholder="筛选资料名称或摘要…"
                            onKeyDown={(e) => {
                              if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                              if (e.key === 'Escape') {
                                e.preventDefault();
                                if (rawQuery) setRawQuery('');
                                else rawSearchRef.current?.blur();
                              }
                            }}
                          />
                          {rawQuery && (
                            <button
                              type="button"
                              className="wk-drawer-search__clear"
                              aria-label="清除搜索"
                              onClick={() => {
                                setRawQuery('');
                                rawSearchRef.current?.focus();
                              }}
                            >
                              <RiCloseLine size={13} />
                            </button>
                          )}
                        </div>
                      )}

                      {activeWiki.rawSources.length === 0 ? (
                        <div className="wk-empty-box">
                          <span className="wk-empty-box__ico" aria-hidden="true">
                            <RiFileTextLine size={18} />
                          </span>
                          <div>暂未导入任何原始资料，可直接拖拽文件到此抽屉或点击上方「选择文件」。</div>
                        </div>
                      ) : filteredRawSources.length === 0 ? (
                        <div className="wk-empty-box">
                          <span className="wk-empty-box__ico" aria-hidden="true">
                            <RiSearchLine size={16} />
                          </span>
                          <div>未找到与「{rawQuery.trim()}」匹配的原始资料</div>
                          <button
                            type="button"
                            className="wk-ghost-btn wk-ghost-btn--primary"
                            onClick={() => setRawQuery('')}
                          >
                            清除筛选
                          </button>
                        </div>
                      ) : (
                        <div className="wk-raw-list">
                          {filteredRawSources.map((src) => (
                            <div
                              key={src.id}
                              className={`wk-raw-row ${loadingRawId === src.id ? 'is-loading' : ''}`}
                            >
                              <button
                                type="button"
                                className="wk-raw-row__hit"
                                aria-label={`预览 ${src.name}`}
                                title={src.summary ? `${src.name}\n${src.summary}` : src.name}
                                disabled={loadingRawId === src.id}
                                onClick={() => void openRawPreview(src.id)}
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
                                  <strong title={src.name}>{src.name}</strong>
                                  <div className="wk-raw-row__ops">
                                    <Tooltip title="复制该资料的本地 Markdown 文件地址">
                                      <button
                                        type="button"
                                        className="wk-ghost-btn wk-raw-row__op"
                                        aria-label={`复制 ${src.name} 文件地址`}
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          void handleCopyWikiPath(
                                            activeWiki.id,
                                            { kind: 'raw', sourceId: src.id },
                                            `raw:${src.id}`,
                                          );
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
                                        void openRawPreview(src.id);
                                      }}
                                    >
                                      {loadingRawId === src.id ? (
                                        <RiLoader4Line size={12} className="spin" />
                                      ) : (
                                        <RiEyeLine size={12} />
                                      )}
                                      <span>预览</span>
                                    </button>
                                    <Popconfirm
                                      title="移除这条原始资料记录？"
                                      description="已编译进知识脉络的内容会保留。"
                                      okText="移除"
                                      cancelText="取消"
                                      onConfirm={() =>
                                        void runWikiAction(() => api.wikiDeleteRaw(activeWiki.id, src.id))
                                      }
                                    >
                                      <button
                                        type="button"
                                        className="wk-ghost-btn wk-raw-row__op wk-raw-row__op--danger"
                                        aria-label="移除记录"
                                        onClick={(e) => e.stopPropagation()}
                                      >
                                        <RiDeleteBinLine size={12} />
                                      </button>
                                    </Popconfirm>
                                  </div>
                                </div>
                                <div className="wk-raw-row__line2">
                                  {src.summary && (
                                    <span className="wk-raw-row__summary" title={src.summary}>
                                      {src.summary}
                                    </span>
                                  )}
                                  <span className="wk-raw-row__meta">
                                    {src.chars.toLocaleString()} 字 · {formatShortDate(src.addedAt)}
                                  </span>
                                </div>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}

                      {activeWiki.logTail && (
                        <section className="wk-log-sec">
                          <div className="wk-log-sec__head">
                            <span className="wk-log-sec__title">最近演进日志</span>
                            <div className="wk-log-sec__acts">
                              <button
                                type="button"
                                className="wk-ghost-btn"
                                title="复制知识库根目录本地地址，供外部 Agent 读取"
                                onClick={() =>
                                  void handleCopyWikiPath(activeWiki.id, { kind: 'dir' }, 'log:dir')
                                }
                              >
                                {copiedPathKey === 'log:dir' ? (
                                  <RiCheckLine size={12} />
                                ) : (
                                  <RiFileCopyLine size={12} />
                                )}
                                <span>{copiedPathKey === 'log:dir' ? '已复制' : '复制地址'}</span>
                              </button>
                              <button
                                type="button"
                                className="wk-ghost-btn"
                                onClick={() => void runWikiAction(() => api.wikiOpenInFinder(activeWiki.id))}
                              >
                                <RiFolderOpenLine size={12} />
                                <span>本地目录</span>
                              </button>
                            </div>
                          </div>
                          <pre className="wk-log-pre wk-log-pre--flat">{activeWiki.logTail}</pre>
                        </section>
                      )}
                    </div>
                  )}

                  {/* ── Knowledge Tab 3: Q&A Knowledge Bank (Flat Minimal Stream) ── */}
                  {knowledgeTab === 'qa' && (
                    <div className="wk-qa-pane">
                      <div className="wk-subbar wk-subbar--qa">
                        <div className="wk-qa-toolbar">
                          <div className="wk-drawer-search">
                            <RiSearchLine size={13} className="wk-drawer-search__icon" aria-hidden="true" />
                            <input
                              ref={qaSearchRef}
                              type="text"
                              className="wk-drawer-search__input"
                              aria-label="搜索真题"
                              value={qaQuery}
                              onChange={(e) => setQaQuery(e.target.value)}
                              placeholder="搜索真题或关键词…"
                              onKeyDown={(e) => {
                                if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                                if (e.key === 'Escape') {
                                  e.preventDefault();
                                  if (qaQuery) setQaQuery('');
                                  else qaSearchRef.current?.blur();
                                }
                              }}
                            />
                            {qaQuery && (
                              <button
                                type="button"
                                className="wk-drawer-search__clear"
                                aria-label="清除搜索"
                                onClick={() => {
                                  setQaQuery('');
                                  qaSearchRef.current?.focus();
                                }}
                              >
                                <RiCloseLine size={13} />
                              </button>
                            )}
                          </div>
                          <Tooltip title="复制答辩真题库文件地址 (pages/qa-bank.md)" placement="bottom">
                            <button
                              type="button"
                              className={`wk-qa-path-btn ${copiedPathKey === 'qa:file' ? 'is-copied' : ''}`}
                              aria-label="复制答辩真题库文件地址"
                              onClick={() =>
                                void handleCopyWikiPath(activeWiki.id, { kind: 'qa' }, 'qa:file')
                              }
                            >
                              {copiedPathKey === 'qa:file' ? (
                                <RiCheckLine size={13} aria-hidden="true" />
                              ) : (
                                <RiFileCopyLine size={13} aria-hidden="true" />
                              )}
                            </button>
                          </Tooltip>
                          <Tooltip title="手动录入答辩真题" placement="bottomRight">
                            <button
                              type="button"
                              className="wk-qa-add-btn"
                              onClick={() => openQaModal()}
                            >
                              <RiAddLine size={13} aria-hidden="true" />
                              <span>新增</span>
                            </button>
                          </Tooltip>
                        </div>

                        {qaBadges.length > 0 && (
                          <div className="wk-subbar__scroller" role="group" aria-label="按标签筛选真题">
                            <button
                              type="button"
                              className={`wk-subtab ${qaBadgeFilter === 'all' ? 'is-active' : ''}`}
                              onClick={() => setQaBadgeFilter('all')}
                            >
                              全部 {activeWiki.qaItems.length}
                            </button>
                            {qaBadges.map(([badge, count]) => (
                              <button
                                key={badge}
                                type="button"
                                className={`wk-subtab ${qaBadgeFilter === badge ? 'is-active' : ''}`}
                                onClick={() => setQaBadgeFilter(badge)}
                              >
                                {badge} {count}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>

                      {activeWiki.description && (
                        <div className="wk-drawer-desc-strip">
                          <button
                            type="button"
                            className="wk-drawer-desc"
                            title={`${activeWiki.description}（点击编辑项目简介）`}
                            onClick={() => openEditMetaModal(activeWiki)}
                          >
                            <span className="wk-drawer-desc__text">{activeWiki.description}</span>
                            <RiEditLine size={11} className="wk-drawer-desc__edit" aria-hidden="true" />
                          </button>
                        </div>
                      )}

                      {filteredQa.length === 0 ? (
                        <div className="wk-empty-box wk-empty-box--inset">
                          <span className="wk-empty-box__ico" aria-hidden="true">
                            <RiChatQuoteLine size={18} />
                          </span>
                          <div>
                            {activeWiki.qaItems.length === 0
                              ? '还没有沉淀的问题与口径。可在左侧 AI 助手对话后一键「存为答辩真题」，或在「会议助手」自动沉淀。'
                              : '没有匹配的问题记录。'}
                          </div>
                          {activeWiki.qaItems.length === 0 ? (
                            <div className="wk-empty-box__acts">
                              <button
                                type="button"
                                className="wk-btn wk-btn--sm wk-drawer-tonal-btn"
                                onClick={() => openQaModal()}
                              >
                                手动记一题
                              </button>
                              <button
                                type="button"
                                className="wk-btn wk-btn--primary wk-btn--sm"
                                onClick={onGoLive}
                              >
                                去会议助手
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              className="wk-ghost-btn wk-ghost-btn--primary"
                              onClick={() => {
                                setQaQuery('');
                                setQaBadgeFilter('all');
                              }}
                            >
                              重置筛选
                            </button>
                          )}
                        </div>
                      ) : (
                        <div className="wk-qa-stream">
                          {filteredQa.map((item) => (
                            <article
                              key={item.id}
                              data-qa-id={item.id}
                              className={`wk-qa-row ${highlightedQaId === item.id ? 'is-cite-highlight' : ''}`}
                            >
                              <div className="wk-qa-row__head">
                                <div className="wk-qa-row__meta">
                                  <span className="wk-qa-badge">{item.badge}</span>
                                  <span className="wk-qa-hits">
                                    实战 {item.hits} 次
                                    {item.variants.length > 0 ? ` · ${item.variants.length + 1} 种问法` : ''}
                                  </span>
                                </div>
                                <div className="wk-qa-row__ops">
                                  <button
                                    type="button"
                                    className="wk-ghost-btn wk-qa-row__op"
                                    title="编辑真题"
                                    onClick={() => openQaModal(item)}
                                  >
                                    <RiEditLine size={12} />
                                    <span>编辑</span>
                                  </button>
                                  <Popconfirm
                                    title="删除这条答辩真题？"
                                    okText="删除"
                                    cancelText="取消"
                                    okButtonProps={{ danger: true }}
                                    onConfirm={() =>
                                      void runWikiAction(() => api.wikiDeleteQa(activeWiki.id, item.id))
                                    }
                                  >
                                    <button
                                      type="button"
                                      className="wk-ghost-btn wk-qa-row__op wk-qa-row__op--danger"
                                      title="删除真题"
                                      aria-label="删除真题"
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
                                      ? `相似问法：${item.variants.join(' / ')}`
                                      : item.deckName
                                        ? `来源：《${item.deckName}》`
                                        : ''}
                                  </span>
                                  {item.note && <span>提醒：{item.note}</span>}
                                </div>
                              )}
                            </article>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                  </div>
                </div>
              </div>
            </aside>
          </div>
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

      {/* Create PPT From Project Modal */}
      {activeWiki && (
        <Modal
          rootClassName="wiki-portal-scope"
          open={newPptModalOpen}
          title={`基于「${activeWiki.name}」新建 PPT`}
          onCancel={() => setNewPptModalOpen(false)}
          footer={null}
          width={640}
          destroyOnHidden
        >
          <div style={{ paddingTop: 6 }}>
            <ProjectPptComposer
              key={`${activeWiki.id}-${newPptModalOpen ? 'open' : 'closed'}`}
              project={activeWiki}
              activePagesCount={activePagesCount}
              catalogs={studioCatalogs}
              hasKey={studioHasKey}
              running={studioRunning}
              autoFocus
              initialPrompt={newPptInitialPrompt}
              onOpenSettings={() => {
                setNewPptModalOpen(false);
                onOpenSettings();
              }}
              onGoRawTab={() => {
                setNewPptModalOpen(false);
                setKnowledgeTab('raw');
                void runWikiAction(() => api.wikiChooseFiles(activeWiki.id));
              }}
              onStartedStudio={(sid) => {
                setNewPptModalOpen(false);
                onStartedStudioFromProject(activeWiki.id, sid);
              }}
              onOpenedStudio={(sid) => {
                setNewPptModalOpen(false);
                onOpenStudioProject(sid, activeWiki.id);
              }}
            />
          </div>
        </Modal>
      )}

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
              setExpanded(false);
            }
          }}
          placeholder="口述或粘贴一段最新背景、底线口径或客户案例，提交后由 AI 自动增量编译进对应脉络…"
        />
        <div className="wk-ingest-inline__foot">
          <span>自动归类至 01–04 板块并同步给项目 AI 对话 · ⌘↩ 提交</span>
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
