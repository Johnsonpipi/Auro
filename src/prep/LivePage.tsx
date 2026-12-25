import {
  RiAddLine,
  RiArrowDownLine,
  RiArrowDownSLine,
  RiArrowLeftLine,
  RiArrowRightSLine,
  RiCheckLine,
  RiCheckboxCircleFill,
  RiCloseLine,
  RiComputerLine,
  RiDeleteBinLine,
  RiEditLine,
  RiErrorWarningLine,
  RiFileCopyLine,
  RiFolder3Line,
  RiKey2Line,
  RiLoader4Line,
  RiMicFill,
  RiMicLine,
  RiMoreFill,
  RiPauseFill,
  RiPictureInPicture2Line,
  RiPlayFill,
  RiQuestionLine,
  RiRefreshLine,
  RiSearchLine,
  RiSettings3Line,
  RiSparkling2Line,
  RiStarFill,
  RiStarLine,
  RiStopFill,
  RiUpload2Line,
  RiVoiceprintLine,
} from '@remixicon/react';
import { App, Button, Checkbox, Dropdown, Input, Modal, Popconfirm, Select, Tooltip, type MenuProps } from 'antd';
import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { formatShortcutHint } from '../../electron/shortcuts';
import { copyTextToClipboard } from '../shared/clipboard';
import { ErrorBoundary } from '../shared/ErrorBoundary';
import { formatShortcutLabel, isWindowsChrome } from '../shared/platform';
import { ProjectIcon } from './projects/ProjectIcon';
import { TopbarPageIcon } from './shared/TopbarPageIcon';
import type {
  MeetingListItem,
  MeetingMode,
  MeetingProgress,
  MeetingSession,
  MeetingState,
  MemoryCandidate,
  MemoryQuestionTag,
  SettingsView,
  WikiPageSlug,
  WikiSummary,
} from '../../electron/types';
import { api } from '../api';
import type { SettingsTab } from './SettingsPage';
import {
  clearMeetingPersistence,
  getSession,
  isNullableString,
  PERSIST_KEYS,
  SESSION_KEYS,
  setSession,
  usePersistedState,
  useSessionState,
} from './statePersist';
import './studio/studio-tokens.css';
import './live.css';

interface Props {
  meetingState: MeetingState;
  wikis: WikiSummary[];
  wikisLoaded?: boolean;
  settings: SettingsView;
  hasKey: boolean;
  inShow?: boolean;
  onOpenWiki(wikiId?: string): void;
  onOpenSettings(tab?: SettingsTab): void;
  onCollapseMini?(): void;
}

type DetailTab = 'summary' | 'transcript';
type CandidateFilter = 'pending' | 'committed' | 'dismissed' | 'all';

interface LiveNavSession {
  inDetail: boolean;
  meetingId: string | null;
}

interface LiveOverviewSession {
  searchQuery: string;
  projectFilter: string;
  launchModeOverride: 'online' | 'offline' | null;
  baseDefaultMode?: 'online' | 'offline';
}

interface LiveDetailSession {
  detailTab: DetailTab;
  candFilter: CandidateFilter;
  transcriptQuery: string;
  starredOnly: boolean;
  uncheckedCandidateIds: string[];
  bookmarkDraft: string;
}

const DEFAULT_LIVE_OVERVIEW: LiveOverviewSession = {
  searchQuery: '',
  projectFilter: 'all',
  launchModeOverride: null,
};

function isValidSpeedIdx(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < SPEED_STEPS.length;
}

const SLUG_OPTIONS: { value: WikiPageSlug; label: string; short: string }[] = [
  { value: 'stance-and-redlines', label: '立场与底线红线', short: '立场红线' },
  { value: 'facts-and-metrics', label: '核心数据与事实', short: '数据事实' },
  { value: 'product-and-tech', label: '产品与技术架构', short: '产品技术' },
  { value: 'objections-and-comp', label: '竞品与异议拆解', short: '竞品异议' },
];

const SLUG_LABEL_MAP: Record<WikiPageSlug, string> = {
  'stance-and-redlines': '立场红线',
  'facts-and-metrics': '数据事实',
  'product-and-tech': '产品技术',
  'objections-and-comp': '竞品异议',
};

const TAG_META: Record<MemoryQuestionTag, { label: string; cls: string }> = {
  gap: { label: '待补方案', cls: 'is-gap' },
  frequent: { label: '高频追问', cls: 'is-frequent' },
  objection: { label: '异议防守', cls: 'is-objection' },
};

const SPEED_STEPS = [1, 1.25, 1.5, 2] as const;
const WAVE_WEIGHTS = [0.42, 0.78, 1.0, 0.62, 0.92, 0.48, 0.74];

function formatTs(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${String(h).padStart(2, '0')}:${mm}:${ss}` : `${mm}:${ss}`;
}

function formatDateShort(epochMs: number): string {
  const d = new Date(epochMs);
  const now = new Date();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  if (d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()) {
    return `${hh}:${min}`;
  }
  return `${mm}-${dd} ${hh}:${min}`;
}

function formatDateFull(epochMs: number): string {
  const d = new Date(epochMs);
  const now = new Date();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  if (d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()) {
    return `今天 ${hh}:${min}`;
  }
  return `${mm}月${dd}日 ${hh}:${min}`;
}

function getTimeGroup(epochMs: number): '今天' | '本周' | '更早' {
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (epochMs >= startOfToday) return '今天';
  const sevenDaysAgo = startOfToday - 6 * 24 * 3600 * 1000;
  if (epochMs >= sevenDaysAgo) return '本周';
  return '更早';
}

function isLocalAsrEndpoint(baseUrl: string | undefined): boolean {
  if (!baseUrl) return false;
  try {
    const u = new URL(baseUrl.trim());
    const h = u.hostname.toLowerCase();
    return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]' || h.endsWith('.local');
  } catch {
    return false;
  }
}

export function resolveAsrKeyStatus(settings: SettingsView): { ready: boolean; providerLabel: string } {
  const provider = settings.coach.provider;
  if (provider === 'qwen') {
    return {
      ready: Boolean(settings.coach.qwenKeySet),
      providerLabel: '阿里云百炼（Qwen3-ASR）',
    };
  }
  if (provider === 'openai') {
    return {
      ready: Boolean(settings.coach.openaiKeySet) || isLocalAsrEndpoint(settings.coach.openaiBaseUrl),
      providerLabel: 'OpenAI 兼容语音转写',
    };
  }
  return {
    ready: settings.geminiKeySource !== 'none',
    providerLabel: 'Gemini 语音转写',
  };
}

export function computeRecordingElapsedMs(
  startedAt: number,
  paused: boolean,
  pausedAt: number | null,
  pausedTotalMs: number,
  now = Date.now(),
): number {
  const ref = paused && pausedAt ? pausedAt : now;
  return Math.max(0, ref - startedAt - pausedTotalMs);
}

function modeText(mode: MeetingMode): string {
  return mode === 'online' ? '线上双路' : mode === 'offline' ? '线下静默' : '导入音频';
}

function cleanMeetingError(err: unknown): string {
  return String(err instanceof Error ? err.message : err ?? '操作失败').replace(
    /^Error invoking remote method '[^']+': (\w*Error: )?/,
    '',
  );
}

function hasScrollableUpwardAncestor(target: EventTarget | null, boundary: HTMLElement): boolean {
  let node = target instanceof HTMLElement ? target : null;
  while (node && node !== boundary) {
    if (node.scrollTop > 0 && node.scrollHeight - node.clientHeight > 2) {
      const oy = window.getComputedStyle(node).overflowY;
      if (oy === 'auto' || oy === 'scroll' || oy === 'overlay') {
        return true;
      }
    }
    node = node.parentElement;
  }
  return false;
}

export function LivePage({
  meetingState,
  wikis,
  wikisLoaded = false,
  settings,
  hasKey,
  inShow = false,
  onOpenWiki,
  onOpenSettings,
  onCollapseMini,
}: Props) {
  const { message, modal } = App.useApp();
  const { meetings, activeMeeting, recording, progress } = meetingState;
  const asrKeyStatus = useMemo(() => resolveAsrKeyStatus(settings), [settings]);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const [pausingToggle, setPausingToggle] = useState(false);
  const pausingToggleRef = useRef(false);
  const [stopping, setStopping] = useState(false);
  const stoppingRef = useRef(false);
  const [discarding, setDiscarding] = useState(false);
  const discardingRef = useRef(false);

  const activeMeetingIdRef = useRef<string | null>(activeMeeting?.id ?? null);
  activeMeetingIdRef.current = activeMeeting?.id ?? null;

  // Level navigation: single-column Overview -> full-width Detail / Live Recording
  const [inDetail, setInDetailRaw] = useState<boolean>(() => {
    if (recording && activeMeeting?.id === recording.meetingId) return true;
    const savedNav = getSession<LiveNavSession | null>(SESSION_KEYS.liveNav, null);
    return Boolean(savedNav?.inDetail && savedNav.meetingId && activeMeeting?.id === savedNav.meetingId);
  });
  const setInDetail = useCallback((next: boolean, meetingId?: string | null) => {
    setInDetailRaw(next);
    const targetId = next ? (meetingId ?? activeMeetingIdRef.current) : null;
    setSession<LiveNavSession>(SESSION_KEYS.liveNav, { inDetail: next, meetingId: targetId });
  }, []);

  // Overview filters & quick-capture dock (Tier 2 overview + Tier 1 launchProjectId)
  const [overviewSession, setOverviewSession] = useSessionState<LiveOverviewSession>(
    SESSION_KEYS.liveOverview,
    DEFAULT_LIVE_OVERVIEW,
  );
  const { searchQuery, projectFilter } = overviewSession;
  const setSearchQuery = useCallback(
    (next: string) => {
      setOverviewSession((cur) => (cur.searchQuery === next ? cur : { ...cur, searchQuery: next }));
    },
    [setOverviewSession],
  );
  const setProjectFilter = useCallback(
    (next: string) => {
      setOverviewSession((cur) => (cur.projectFilter === next ? cur : { ...cur, projectFilter: next }));
    },
    [setOverviewSession],
  );
  const currentDefaultMode: 'online' | 'offline' = settings.coach.meetingDefaultMode ?? 'online';
  const launchMode: 'online' | 'offline' =
    overviewSession.launchModeOverride !== null &&
    overviewSession.baseDefaultMode === currentDefaultMode
      ? overviewSession.launchModeOverride
      : currentDefaultMode;
  const setLaunchMode = useCallback(
    (next: 'online' | 'offline') => {
      setOverviewSession((cur) =>
        cur.launchModeOverride === next && cur.baseDefaultMode === currentDefaultMode
          ? cur
          : { ...cur, launchModeOverride: next, baseDefaultMode: currentDefaultMode },
      );
    },
    [setOverviewSession, currentDefaultMode],
  );
  const [launchProjectId, setLaunchProjectId] = usePersistedState<string | null>(
    PERSIST_KEYS.liveLaunchProjectId,
    null,
    { validate: isNullableString },
  );
  const justCreatedWikiIdRef = useRef<string | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [asrConfirmMode, setAsrConfirmMode] = useState<'online' | 'offline' | null>(null);

  const clearDragActive = useCallback(() => {
    setDragActive(false);
  }, []);

  useEffect(() => {
    window.addEventListener('dragend', clearDragActive, true);
    window.addEventListener('drop', clearDragActive, true);
    window.addEventListener('blur', clearDragActive);
    return () => {
      window.removeEventListener('dragend', clearDragActive, true);
      window.removeEventListener('drop', clearDragActive, true);
      window.removeEventListener('blur', clearDragActive);
    };
  }, [clearDragActive]);

  useEffect(() => {
    if (recording) setDragActive(false);
  }, [recording]);

  // Clear any stale launchModeOverride whenever Settings `meetingDefaultMode` changed (even while LivePage was unmounted).
  useEffect(() => {
    if (
      overviewSession.launchModeOverride !== null &&
      overviewSession.baseDefaultMode !== currentDefaultMode
    ) {
      setOverviewSession((cur) =>
        cur.launchModeOverride === null
          ? cur
          : { ...cur, launchModeOverride: null, baseDefaultMode: undefined },
      );
    }
  }, [currentDefaultMode, overviewSession.launchModeOverride, overviewSession.baseDefaultMode, setOverviewSession]);

  // Helper to read/write per-meeting Tier 2 detail session
  const readDetailSession = useCallback(
    (meetingId: string | null): LiveDetailSession | null =>
      meetingId
        ? getSession<LiveDetailSession | null>(`${SESSION_KEYS.liveDetailPrefix}:${meetingId}`, null)
        : null,
    [],
  );
  const initialDetailSession = readDetailSession(activeMeeting?.id ?? null);

  // Active recording UI state (mic level & 1Hz clock isolated in leaf components)
  const [bookmarkInput, setBookmarkInputRaw] = useState(() => initialDetailSession?.bookmarkDraft ?? '');
  const liveScrollRef = useRef<HTMLDivElement>(null);
  const liveStickToBottomRef = useRef(true);
  const liveIsAtBottomRef = useRef(true);
  const liveProgrammaticScrollRef = useRef(false);
  const liveProgrammaticGenRef = useRef(0);
  const liveProgrammaticTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const liveAutoScrollRafRef = useRef<number | null>(null);
  const liveProgrammaticClearRafRef = useRef<number | null>(null);
  const [liveIsAtBottom, setLiveIsAtBottom] = useState(true);
  const docColRef = useRef<HTMLDivElement>(null);

  const cancelLiveAutoScrollRaf = useCallback(() => {
    if (liveAutoScrollRafRef.current !== null) {
      cancelAnimationFrame(liveAutoScrollRafRef.current);
      liveAutoScrollRafRef.current = null;
    }
    if (liveProgrammaticClearRafRef.current !== null) {
      cancelAnimationFrame(liveProgrammaticClearRafRef.current);
      liveProgrammaticClearRafRef.current = null;
    }
  }, []);

  useEffect(
    () => () => {
      cancelLiveAutoScrollRaf();
      if (liveProgrammaticTimerRef.current) {
        clearTimeout(liveProgrammaticTimerRef.current);
        liveProgrammaticTimerRef.current = null;
      }
    },
    [cancelLiveAutoScrollRaf],
  );

  const scrollLiveToBottom = useCallback(
    (behavior: ScrollBehavior = 'smooth') => {
      cancelLiveAutoScrollRaf();
      const el = liveScrollRef.current;
      if (!el) return;
      liveStickToBottomRef.current = true;
      if (!liveIsAtBottomRef.current) {
        liveIsAtBottomRef.current = true;
        setLiveIsAtBottom(true);
      }
      const gen = ++liveProgrammaticGenRef.current;
      liveProgrammaticScrollRef.current = true;
      el.scrollTo({ top: el.scrollHeight, behavior });
      if (liveProgrammaticTimerRef.current) clearTimeout(liveProgrammaticTimerRef.current);
      liveProgrammaticTimerRef.current = setTimeout(
        () => {
          if (liveProgrammaticGenRef.current === gen) {
            liveProgrammaticScrollRef.current = false;
          }
          liveProgrammaticTimerRef.current = null;
        },
        behavior === 'smooth' ? 320 : 60,
      );
    },
    [cancelLiveAutoScrollRaf],
  );

  const scheduleLiveAutoScroll = useCallback(() => {
    if (!liveStickToBottomRef.current) return;
    if (liveAutoScrollRafRef.current !== null) cancelAnimationFrame(liveAutoScrollRafRef.current);
    liveAutoScrollRafRef.current = requestAnimationFrame(() => {
      liveAutoScrollRafRef.current = null;
      if (!liveStickToBottomRef.current) return;
      const el = liveScrollRef.current;
      if (!el) return;
      const target = el.scrollHeight - el.clientHeight;
      if (target - el.scrollTop <= 1) return;
      const gen = ++liveProgrammaticGenRef.current;
      liveProgrammaticScrollRef.current = true;
      el.scrollTop = target;
      if (liveProgrammaticClearRafRef.current !== null) {
        cancelAnimationFrame(liveProgrammaticClearRafRef.current);
      }
      liveProgrammaticClearRafRef.current = requestAnimationFrame(() => {
        liveProgrammaticClearRafRef.current = null;
        if (liveProgrammaticGenRef.current === gen) {
          liveProgrammaticScrollRef.current = false;
        }
      });
    });
  }, []);

  // Detail view state (restored per meeting from Tier 2 session cache)
  const [detailTab, setDetailTabRaw] = useState<DetailTab>(() => initialDetailSession?.detailTab ?? 'summary');
  const [candFilter, setCandFilterRaw] = useState<CandidateFilter>(() => initialDetailSession?.candFilter ?? 'pending');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [editingCandidateId, setEditingCandidateId] = useState<string | null>(null);
  const flushEditingCandidateRef = useRef<(() => Promise<void>) | null>(null);
  const [commitProjectId, setCommitProjectId] = useState<string | null>(null);
  const [committing, setCommitting] = useState(false);
  const committingRef = useRef(false);
  const [transcriptQuery, setTranscriptQueryRaw] = useState(() => initialDetailSession?.transcriptQuery ?? '');
  const [starredOnly, setStarredOnlyRaw] = useState(() => initialDetailSession?.starredOnly ?? false);

  const detailSessionRef = useRef<LiveDetailSession>({
    detailTab: initialDetailSession?.detailTab ?? 'summary',
    candFilter: initialDetailSession?.candFilter ?? 'pending',
    transcriptQuery: initialDetailSession?.transcriptQuery ?? '',
    starredOnly: initialDetailSession?.starredOnly ?? false,
    uncheckedCandidateIds: initialDetailSession?.uncheckedCandidateIds ?? [],
    bookmarkDraft: initialDetailSession?.bookmarkDraft ?? '',
  });

  const saveDetailPatch = useCallback((patch: Partial<LiveDetailSession>, forMeetingId?: string | null) => {
    const id = forMeetingId ?? activeMeetingIdRef.current;
    const next: LiveDetailSession = { ...detailSessionRef.current, ...patch };
    detailSessionRef.current = next;
    if (id) {
      setSession<LiveDetailSession>(`${SESSION_KEYS.liveDetailPrefix}:${id}`, next);
    }
  }, []);

  const setBookmarkInput = useCallback(
    (next: string) => {
      setBookmarkInputRaw(next);
      saveDetailPatch({ bookmarkDraft: next });
    },
    [saveDetailPatch],
  );
  const setDetailTab = useCallback(
    (next: DetailTab) => {
      setDetailTabRaw(next);
      saveDetailPatch({ detailTab: next });
    },
    [saveDetailPatch],
  );
  const setCandFilter = useCallback(
    (next: CandidateFilter) => {
      setCandFilterRaw(next);
      saveDetailPatch({ candFilter: next });
    },
    [saveDetailPatch],
  );
  const setTranscriptQuery = useCallback(
    (next: string) => {
      setTranscriptQueryRaw(next);
      saveDetailPatch({ transcriptQuery: next });
    },
    [saveDetailPatch],
  );
  const setStarredOnly = useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      const resolved = typeof next === 'function' ? next(detailSessionRef.current.starredOnly) : next;
      setStarredOnlyRaw(resolved);
      saveDetailPatch({ starredOnly: resolved });
    },
    [saveDetailPatch],
  );

  // Title inline editing
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');

  // Quick-create project modal & controlled Select popups
  const [createProjOpen, setCreateProjOpen] = useState(false);
  const [newProjName, setNewProjName] = useState('');
  const [creatingProj, setCreatingProj] = useState(false);
  const creatingProjRef = useRef(false);
  const [launchProjSelectOpen, setLaunchProjSelectOpen] = useState(false);
  const [detailProjSelectOpen, setDetailProjSelectOpen] = useState(false);
  const [commitProjSelectOpen, setCommitProjSelectOpen] = useState(false);
  const overviewSearchRef = useRef<HTMLInputElement>(null);

  const openCreateProjectModal = useCallback(() => {
    setLaunchProjSelectOpen(false);
    setDetailProjSelectOpen(false);
    setCommitProjSelectOpen(false);
    setCreateProjOpen(true);
  }, []);

  // Audio player handle (4Hz playback state isolated inside <MeetingAudioPlayer />)
  const audioPlayerRef = useRef<MeetingAudioPlayerHandle | null>(null);

  const wikiMap = useMemo(() => {
    const m = new Map<string, WikiSummary>();
    for (const w of wikis) m.set(w.id, w);
    return m;
  }, [wikis]);

  // Heal stale/deleted/archived launchProjectId & projectFilter ONLY once wikis have hydrated
  useEffect(() => {
    if (!wikisLoaded) return;
    if (launchProjectId) {
      const found = wikis.some((w) => w.id === launchProjectId && !w.archived);
      if (launchProjectId === justCreatedWikiIdRef.current) {
        if (found) justCreatedWikiIdRef.current = null;
      } else if (!found) {
        setLaunchProjectId(null);
      }
    }
    if (projectFilter !== 'all' && projectFilter !== 'unassigned' && !wikiMap.has(projectFilter)) {
      setProjectFilter('all');
    }
  }, [wikisLoaded, wikis, wikiMap, launchProjectId, setLaunchProjectId, projectFilter, setProjectFilter]);

  const effectiveLaunchProjectId = useMemo(
    () => (launchProjectId && wikis.some((w) => w.id === launchProjectId && !w.archived) ? launchProjectId : null),
    [launchProjectId, wikis],
  );

  const buildProjectSelectOptions = useCallback(
    (boundId?: string | null) =>
      wikis
        .filter((w) => !w.archived || w.id === boundId)
        .map((w) => ({
          value: w.id,
          label: `${w.name}${w.archived ? '（已归档）' : ''}`,
        })),
    [wikis],
  );

  const validMeetingProjectId = useMemo(
    () => (activeMeeting?.projectId && wikiMap.has(activeMeeting.projectId) ? activeMeeting.projectId : null),
    [activeMeeting?.projectId, wikiMap],
  );

  // Reconcile commitProjectId whenever wikis load or change (e.g. deleted target project)
  useEffect(() => {
    if (validMeetingProjectId) {
      setCommitProjectId(validMeetingProjectId);
    } else if (!commitProjectId || !wikiMap.has(commitProjectId) || wikiMap.get(commitProjectId)?.archived) {
      setCommitProjectId(wikis.find((w) => !w.archived)?.id ?? null);
    }
  }, [validMeetingProjectId, wikis, wikiMap, commitProjectId]);

  // Auto-enter recording view whenever a new recording starts (e.g. via global shortcut or Mini HUD)
  const prevRecordingIdRef = useRef<string | null>(recording?.meetingId ?? null);
  useEffect(() => {
    const nextRecId = recording?.meetingId ?? null;
    if (nextRecId && nextRecId !== prevRecordingIdRef.current) {
      setInDetail(true, nextRecId);
    }
    prevRecordingIdRef.current = nextRecId;
  }, [recording?.meetingId, setInDetail]);

  // Reset stick-to-bottom when starting or entering a new live recording
  useEffect(() => {
    liveStickToBottomRef.current = true;
    if (!liveIsAtBottomRef.current) {
      liveIsAtBottomRef.current = true;
      setLiveIsAtBottom(true);
    }
  }, [recording?.meetingId]);

  const lastLiveSeg = activeMeeting?.segments[activeMeeting.segments.length - 1];
  const liveStreamTailSig = lastLiveSeg ? `${lastLiveSeg.id}:${lastLiveSeg.text.length}` : '';

  // Auto-scroll live transcript in online mode ONLY while pinned to bottom
  useEffect(() => {
    if (
      !inDetail ||
      !recording ||
      recording.meetingId !== activeMeeting?.id ||
      recording.mode !== 'online' ||
      !liveStickToBottomRef.current
    ) {
      return;
    }
    scheduleLiveAutoScroll();
  }, [
    inDetail,
    recording?.meetingId,
    recording?.mode,
    activeMeeting?.id,
    activeMeeting?.segments.length,
    liveStreamTailSig,
    scheduleLiveAutoScroll,
  ]);

  // Restore per-meeting Tier 2 detail state when switching active meeting
  const prevPendingIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    setEditingTitle(false);
    setEditingCandidateId(null);
    audioPlayerRef.current?.reset();
    if (activeMeeting) {
      const saved = readDetailSession(activeMeeting.id);
      const validProj = activeMeeting.projectId && wikiMap.has(activeMeeting.projectId) ? activeMeeting.projectId : null;
      setCommitProjectId(validProj ?? wikis.find((w) => !w.archived)?.id ?? null);
      const pending = activeMeeting.candidates.filter((c) => c.status === 'pending').map((c) => c.id);
      prevPendingIdsRef.current = new Set(pending);
      const uncheckedSet = new Set(saved?.uncheckedCandidateIds ?? []);
      const restoredSelected = new Set(pending.filter((id) => !uncheckedSet.has(id)));
      setSelectedIds(restoredSelected);

      const defaultCandFilter: CandidateFilter =
        pending.length > 0
          ? 'pending'
          : activeMeeting.candidates.some((c) => c.status === 'committed')
            ? 'committed'
            : 'all';
      const nextCandFilter = saved?.candFilter ?? defaultCandFilter;
      const nextDetailTab = saved?.detailTab ?? 'summary';
      const nextTranscriptQuery = saved?.transcriptQuery ?? '';
      const nextStarredOnly = saved?.starredOnly ?? false;
      const nextBookmarkDraft = saved?.bookmarkDraft ?? '';

      detailSessionRef.current = {
        detailTab: nextDetailTab,
        candFilter: nextCandFilter,
        transcriptQuery: nextTranscriptQuery,
        starredOnly: nextStarredOnly,
        uncheckedCandidateIds: pending.filter((id) => uncheckedSet.has(id)),
        bookmarkDraft: nextBookmarkDraft,
      };
      setDetailTabRaw(nextDetailTab);
      setCandFilterRaw(nextCandFilter);
      setTranscriptQueryRaw(nextTranscriptQuery);
      setStarredOnlyRaw(nextStarredOnly);
      setBookmarkInputRaw(nextBookmarkDraft);
    } else {
      prevPendingIdsRef.current = new Set();
      setSelectedIds(new Set());
      setTranscriptQueryRaw('');
      setStarredOnlyRaw(false);
      setDetailTabRaw('summary');
      setBookmarkInputRaw('');
    }
  }, [activeMeeting?.id, readDetailSession]);

  // Incrementally sync selectedIds when pending candidates change (preserve user's manual unchecks)
  const pendingSig = useMemo(
    () =>
      (activeMeeting?.candidates ?? [])
        .filter((c) => c.status === 'pending')
        .map((c) => c.id)
        .join(','),
    [activeMeeting?.candidates],
  );
  useEffect(() => {
    if (!activeMeeting) return;
    const currentPending = activeMeeting.candidates.filter((c) => c.status === 'pending').map((c) => c.id);
    const currentSet = new Set(currentPending);
    const prevSet = prevPendingIdsRef.current;
    const newlyAdded = currentPending.filter((id) => !prevSet.has(id));
    setSelectedIds((prev) => {
      const next = new Set<string>();
      for (const id of prev) {
        if (currentSet.has(id)) next.add(id);
      }
      for (const id of newlyAdded) {
        next.add(id);
      }
      return next;
    });
    if (prevSet.size === 0 && currentSet.size > 0) {
      setCandFilter('pending');
    }
    prevPendingIdsRef.current = currentSet;
  }, [pendingSig]);

  // Filtered meeting list grouped by time
  const filteredMeetings = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return meetings.filter((m) => {
      const hasValidProj = Boolean(m.projectId && wikiMap.has(m.projectId));
      if (projectFilter === 'unassigned' && hasValidProj) return false;
      if (projectFilter !== 'all' && projectFilter !== 'unassigned' && m.projectId !== projectFilter) return false;
      if (q && !m.title.toLowerCase().includes(q) && !(m.deckName ?? '').toLowerCase().includes(q)) return false;
      return true;
    });
  }, [meetings, projectFilter, searchQuery, wikiMap]);

  const groupedMeetings = useMemo(() => {
    const order: ('今天' | '本周' | '更早')[] = ['今天', '本周', '更早'];
    const map = new Map<'今天' | '本周' | '更早', MeetingListItem[]>();
    for (const m of filteredMeetings) {
      const g = getTimeGroup(m.startedAt);
      const list = map.get(g) ?? [];
      list.push(m);
      map.set(g, list);
    }
    return order
      .map((label) => ({ label, items: map.get(label) ?? [] }))
      .filter((g) => g.items.length > 0);
  }, [filteredMeetings]);

  const hasUnassignedMeetings = useMemo(
    () => meetings.some((m) => !m.projectId || !wikiMap.has(m.projectId)),
    [meetings, wikiMap],
  );

  // Audio playback controls (imperative bridge into isolated <MeetingAudioPlayer />)
  const seekAndPlay = useCallback((ms: number) => {
    audioPlayerRef.current?.seekAndPlay(ms);
  }, []);

  const handleToggleCandidateCheck = useCallback(
    (id: string, checked: boolean) => {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        if (checked) next.add(id);
        else next.delete(id);
        return next;
      });
      const prevUnchecked = new Set(detailSessionRef.current.uncheckedCandidateIds);
      if (checked) prevUnchecked.delete(id);
      else prevUnchecked.add(id);
      saveDetailPatch({ uncheckedCandidateIds: [...prevUnchecked] });
    },
    [saveDetailPatch],
  );

  const handleToggleCandidateEdit = useCallback((id: string) => {
    setEditingCandidateId((prev) => (prev === id ? null : id));
  }, []);

  const handleUpdateCandidate = useCallback((id: string, patch: Partial<MemoryCandidate>) => {
    const meetingId = activeMeetingIdRef.current;
    if (!meetingId) return Promise.resolve();
    if (patch.status === 'dismissed') {
      setEditingCandidateId((prev) => (prev === id ? null : prev));
    }
    return api.updateMeetingCandidate(meetingId, id, patch).then(() => undefined);
  }, []);

  const handleCandidateError = useCallback(
    (err: unknown) => {
      message.error(cleanMeetingError(err));
    },
    [message],
  );

  // Actions
  const openMeetingSeqRef = useRef(0);

  const handleOpenMeeting = async (id: string) => {
    const seq = ++openMeetingSeqRef.current;
    try {
      await api.openMeeting(id);
      if (seq !== openMeetingSeqRef.current) return;
      setInDetail(true, id);
    } catch (err) {
      if (seq === openMeetingSeqRef.current) {
        message.error(cleanMeetingError(err));
      }
    }
  };

  const handleBackToOverview = () => {
    openMeetingSeqRef.current += 1;
    audioPlayerRef.current?.reset();
    setEditingTitle(false);
    setEditingCandidateId(null);
    setTranscriptQuery('');
    setStarredOnly(false);
    setInDetail(false);
  };

  const startRecordingNow = async (mode: 'online' | 'offline') => {
    const seq = ++openMeetingSeqRef.current;
    try {
      const session = await api.startMeetingRecording({
        mode,
        projectId: effectiveLaunchProjectId,
      });
      if (seq !== openMeetingSeqRef.current) return;
      if (session) setInDetail(true, session.id);
    } catch (err) {
      if (seq === openMeetingSeqRef.current) {
        message.error(cleanMeetingError(err));
      }
    }
  };

  const handleStartRecording = async (modeOverride?: 'online' | 'offline') => {
    const mode = modeOverride ?? launchMode;
    if (!asrKeyStatus.ready) {
      setAsrConfirmMode(mode);
      return;
    }
    await startRecordingNow(mode);
  };

  const handleTogglePauseRecording = async () => {
    if (!recording || pausingToggleRef.current || stoppingRef.current || discardingRef.current) return;
    pausingToggleRef.current = true;
    setPausingToggle(true);
    try {
      if (recording.paused) {
        await api.resumeMeetingRecording();
      } else {
        await api.pauseMeetingRecording();
      }
    } catch (err) {
      if (mountedRef.current) message.error(cleanMeetingError(err));
    } finally {
      pausingToggleRef.current = false;
      if (mountedRef.current) setPausingToggle(false);
    }
  };

  const handleStopRecording = async () => {
    if (!recording || stoppingRef.current || discardingRef.current) return;
    stoppingRef.current = true;
    setStopping(true);
    try {
      await api.stopMeetingRecording();
    } catch (err) {
      if (mountedRef.current) message.error(cleanMeetingError(err));
    } finally {
      stoppingRef.current = false;
      if (mountedRef.current) setStopping(false);
    }
  };

  const handleDiscardRecording = async () => {
    if (!recording || discardingRef.current || stoppingRef.current) return;
    const discardedId = recording.meetingId ?? activeMeetingIdRef.current;
    discardingRef.current = true;
    setDiscarding(true);
    try {
      const ok = await api.discardMeetingRecording();
      if (ok) {
        if (mountedRef.current) {
          detailSessionRef.current = {
            ...detailSessionRef.current,
            bookmarkDraft: '',
            transcriptQuery: '',
            starredOnly: false,
          };
          setBookmarkInputRaw('');
          openMeetingSeqRef.current += 1;
          audioPlayerRef.current?.reset();
          setEditingTitle(false);
          setEditingCandidateId(null);
          setTranscriptQueryRaw('');
          setStarredOnlyRaw(false);
          setInDetail(false);
        }
        if (discardedId) {
          clearMeetingPersistence(discardedId);
        }
      }
    } catch (err) {
      if (mountedRef.current) message.error(cleanMeetingError(err));
    } finally {
      discardingRef.current = false;
      if (mountedRef.current) setDiscarding(false);
    }
  };

  const handleImportChoose = async () => {
    if (!asrKeyStatus.ready) {
      modal.confirm({
        title: '请先配置语音转写 API Key',
        content: `当前语音转写服务（${asrKeyStatus.providerLabel}）尚未配置 API Key，导入音频后将无法进行语音转写。`,
        okText: '去配置语音转写',
        cancelText: '取消',
        onOk: () => onOpenSettings('asr'),
      });
      return;
    }
    const seq = ++openMeetingSeqRef.current;
    const proj = projectFilter !== 'all' && projectFilter !== 'unassigned' ? projectFilter : effectiveLaunchProjectId;
    try {
      const session = await api.chooseImportMeetingAudio({ projectId: proj });
      if (seq !== openMeetingSeqRef.current) return;
      if (session) setInDetail(true, session.id);
    } catch (err) {
      if (seq === openMeetingSeqRef.current) {
        message.error(cleanMeetingError(err));
      }
    }
  };

  const handleDropFiles = async (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragActive(false);
    const files = Array.from(e.dataTransfer.files);
    if (files.length === 0) return;
    if (recording) {
      message.info('当前正在录音，请先结束或丢弃本次录音后再导入音频文件');
      return;
    }
    if (!asrKeyStatus.ready) {
      modal.confirm({
        title: '请先配置语音转写 API Key',
        content: `当前语音转写服务（${asrKeyStatus.providerLabel}）尚未配置 API Key，请先配置后再导入音频转写。`,
        okText: '去配置语音转写',
        cancelText: '取消',
        onOk: () => onOpenSettings('asr'),
      });
      return;
    }
    const seq = ++openMeetingSeqRef.current;
    const proj = projectFilter !== 'all' && projectFilter !== 'unassigned' ? projectFilter : effectiveLaunchProjectId;
    let openedId: string | null = null;
    for (const f of files) {
      const fp = api.pathForFile(f);
      if (!fp) continue;
      try {
        const session = await api.importMeetingAudio(fp, { projectId: proj });
        if (session?.id) openedId = session.id;
      } catch (err) {
        if (mountedRef.current) message.error(cleanMeetingError(err));
      }
    }
    if (mountedRef.current && seq === openMeetingSeqRef.current && openedId) setInDetail(true, openedId);
  };

  const handleAddBookmark = async () => {
    const note = bookmarkInput.trim();
    try {
      await api.addMeetingBookmark(note || '重点时刻');
      setBookmarkInput('');
      message.success('已标记重点时刻');
    } catch (err) {
      message.error(cleanMeetingError(err));
    }
  };

  const handleSaveTitle = async () => {
    if (!activeMeeting) return;
    const trimmed = titleDraft.trim();
    setEditingTitle(false);
    if (trimmed && trimmed !== activeMeeting.title) {
      try {
        await api.updateMeetingMeta(activeMeeting.id, { title: trimmed });
      } catch (err) {
        message.error(cleanMeetingError(err));
      }
    }
  };

  const handleAssignProject = async (projectId: string | null) => {
    if (!activeMeeting) return;
    try {
      await api.updateMeetingMeta(activeMeeting.id, { projectId });
      setCommitProjectId(projectId);
    } catch (err) {
      message.error(cleanMeetingError(err));
    }
  };

  const handleCreateProject = async () => {
    if (creatingProjRef.current) return;
    const name = newProjName.trim();
    if (!name) return;
    creatingProjRef.current = true;
    setCreatingProj(true);
    try {
      const created = await api.wikiCreate({ name, open: false });
      setNewProjName('');
      setCreateProjOpen(false);
      justCreatedWikiIdRef.current = created.id;
      setCommitProjectId(created.id);
      setLaunchProjectId(created.id);
      if (inDetail && activeMeeting) {
        await api.updateMeetingMeta(activeMeeting.id, { projectId: created.id });
      }
    } catch (err) {
      message.error(cleanMeetingError(err));
    } finally {
      creatingProjRef.current = false;
      setCreatingProj(false);
    }
  };

  const confirmDeleteMeeting = (meeting: Pick<MeetingSession, 'id' | 'title'>) => {
    const trashName = isWindowsChrome() ? '回收站' : '废纸篓';
    modal.confirm({
      title: '删除这条会议记录？',
      content: `「${meeting.title}」的录音与记录将移至系统${trashName}，已入库到项目知识库的内容不受影响。`,
      okText: `移至${trashName}`,
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: async () => {
        try {
          await api.deleteMeeting(meeting.id);
          clearMeetingPersistence(meeting.id);
          if (activeMeetingIdRef.current === meeting.id) {
            setInDetail(false);
          }
        } catch (err) {
          message.error(cleanMeetingError(err));
        }
      },
    });
  };

  const registerActiveCandidateFlush = useCallback((fn: (() => Promise<void>) | null) => {
    flushEditingCandidateRef.current = fn;
  }, []);

  const handleCommitMemories = async () => {
    if (!activeMeeting || committingRef.current) return;
    const meetingId = activeMeeting.id;
    const targetWikiId =
      validMeetingProjectId || (commitProjectId && wikiMap.has(commitProjectId) ? commitProjectId : null);
    if (!targetWikiId) {
      message.warning('请先在顶栏选择或新建一个归属项目，再确认入库');
      return;
    }
    const ids = [...selectedIds].filter((id) =>
      activeMeeting.candidates.some((c) => c.id === id && c.status === 'pending'),
    );
    if (ids.length === 0) {
      message.info('请先勾选至少一条待确认 Memory 卡片');
      return;
    }
    committingRef.current = true;
    setCommitting(true);
    try {
      if (flushEditingCandidateRef.current) {
        await flushEditingCandidateRef.current();
      }
      const res = await api.commitMeetingMemories(meetingId, {
        projectId: targetWikiId,
        candidateIds: ids,
      });
      const appliedIds = new Set<string>([
        ...(res?.appliedFactIds ?? []),
        ...(res?.appliedQaIds ?? []),
      ]);
      const skippedCount = (res?.skippedFactCount ?? 0) + (res?.skippedQaCount ?? 0);
      const unappliedIds = ids.filter((id) => !appliedIds.has(id));
      const totalSkipped = Math.max(skippedCount, unappliedIds.length);
      if (mountedRef.current && activeMeetingIdRef.current === meetingId) {
        setSelectedIds((prev) => {
          const next = new Set(prev);
          for (const id of appliedIds) next.delete(id);
          return next;
        });
        const remainingPendingSet = new Set(
          (res?.session?.candidates ?? activeMeeting.candidates)
            .filter((c) => c.status === 'pending' && !appliedIds.has(c.id))
            .map((c) => c.id),
        );
        const nextUnchecked = detailSessionRef.current.uncheckedCandidateIds.filter(
          (id) => !appliedIds.has(id) && remainingPendingSet.has(id),
        );
        saveDetailPatch({ uncheckedCandidateIds: nextUnchecked }, meetingId);
      }
      if (mountedRef.current) {
        const parts: string[] = [];
        if (res.factCount > 0) parts.push(`${res.factCount} 条事实脉络`);
        if (res.qaCreated + res.qaMerged > 0) parts.push(`${res.qaCreated + res.qaMerged} 条答辩真题`);
        if (res.conflictCount > 0) parts.push(`发现 ${res.conflictCount} 处口径冲突`);
        if (totalSkipped > 0) {
          const prefix = parts.length > 0 ? `已部分入库（${parts.join('、')}），` : '';
          message.warning(`${prefix}有 ${totalSkipped} 条记忆未写入知识库，已保留勾选态可直接重试`);
        } else if (parts.length > 0) {
          message.success(`已确认入库：${parts.join('、')}`);
        } else {
          message.warning('未产生知识库更新，所选记忆已保留勾选态');
        }
      }
    } catch (err) {
      if (mountedRef.current) {
        message.error(cleanMeetingError(err));
      }
    } finally {
      committingRef.current = false;
      if (mountedRef.current) {
        setCommitting(false);
      }
    }
  };

  const handleCopyMarkdown = async () => {
    if (!activeMeeting) return;
    try {
      const md = await api.exportMeetingMarkdown(activeMeeting.id);
      if (!md) return;
      await copyTextToClipboard(md);
      message.success('已复制完整会议纪要与转写 Markdown');
    } catch (err) {
      message.error(cleanMeetingError(err));
    }
  };

  const recordShortcut = formatShortcutLabel(formatShortcutHint(settings.shortcuts, 'qa.toggle'));
  const showDetail = inDetail && Boolean(activeMeeting);
  const isViewingActiveRecording = Boolean(showDetail && recording && activeMeeting && recording.meetingId === activeMeeting.id);
  const activeProgress: MeetingProgress | undefined = activeMeeting ? progress[activeMeeting.id] : undefined;

  // Candidate counts & filtered list
  const candidateCounts = useMemo(() => {
    const list = activeMeeting?.candidates ?? [];
    let pending = 0;
    let committed = 0;
    let dismissed = 0;
    for (const c of list) {
      if (c.status === 'pending') pending += 1;
      else if (c.status === 'committed') committed += 1;
      else dismissed += 1;
    }
    return { pending, committed, dismissed, total: list.length };
  }, [activeMeeting?.candidates]);

  const visibleCandidates = useMemo(() => {
    const list = activeMeeting?.candidates ?? [];
    if (candFilter === 'all') return list;
    return list.filter((c) => c.status === candFilter);
  }, [activeMeeting?.candidates, candFilter]);

  const selectedStats = useMemo(() => {
    const list = (activeMeeting?.candidates ?? []).filter((c) => c.status === 'pending' && selectedIds.has(c.id));
    let facts = 0;
    let questions = 0;
    for (const c of list) {
      if (c.kind === 'fact') facts += 1;
      else questions += 1;
    }
    return { total: list.length, facts, questions };
  }, [activeMeeting?.candidates, selectedIds]);

  const filteredTranscript = useMemo(() => {
    const segs = activeMeeting?.segments ?? [];
    const q = transcriptQuery.trim().toLowerCase();
    return segs.filter((s) => {
      if (starredOnly && !s.starred) return false;
      if (q && !s.text.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [activeMeeting?.segments, transcriptQuery, starredOnly]);

  const handleRunRetranscribe = useCallback(
    async (meetingId: string, options?: { onlyFailed?: boolean }) => {
      try {
        await api.retranscribeMeeting(meetingId, options);
      } catch (err) {
        message.error(err instanceof Error ? err.message : String(err));
      }
    },
    [message],
  );

  const handleRunReprocess = useCallback(
    async (meetingId: string) => {
      try {
        await api.reprocessMeeting(meetingId);
      } catch (err) {
        message.error(err instanceof Error ? err.message : String(err));
      }
    },
    [message],
  );

  const effectiveTargetWikiId =
    validMeetingProjectId || (commitProjectId && wikiMap.has(commitProjectId) ? commitProjectId : null);
  const effectiveTargetWiki = effectiveTargetWikiId ? wikiMap.get(effectiveTargetWikiId) ?? null : null;

  // Recover candFilter if current bucket disappears (e.g. reprocess discards dismissed candidates)
  useEffect(() => {
    if (candFilter === 'dismissed' && candidateCounts.dismissed === 0) {
      setCandFilter(candidateCounts.pending > 0 ? 'pending' : candidateCounts.committed > 0 ? 'committed' : 'all');
    } else if (candFilter === 'committed' && candidateCounts.committed === 0) {
      setCandFilter(candidateCounts.pending > 0 ? 'pending' : candidateCounts.dismissed > 0 ? 'dismissed' : 'all');
    }
  }, [candFilter, candidateCounts.pending, candidateCounts.committed, candidateCounts.dismissed]);

  const nonEmptyCandBuckets =
    (candidateCounts.pending > 0 ? 1 : 0) +
    (candidateCounts.committed > 0 ? 1 : 0) +
    (candidateCounts.dismissed > 0 ? 1 : 0);

  const isBusyDetail = Boolean(
    activeMeeting && (activeMeeting.status === 'transcribing' || activeMeeting.status === 'processing'),
  );

  const detailOverflowItems = useMemo<NonNullable<MenuProps['items']>>(() => {
    if (!activeMeeting) return [];
    const items: NonNullable<MenuProps['items']> = [];
    if (!isViewingActiveRecording && !isBusyDetail) {
      if (activeMeeting.segments.length > 0) {
        items.push({
          key: 'reprocess',
          icon: <RiSparkling2Line size={14} />,
          label: '结合最新知识库重新提炼',
          onClick: () => void handleRunReprocess(activeMeeting.id),
        });
      }
      if (activeMeeting.hasAudio || activeMeeting.recoveredPcm) {
        items.push({
          key: 'retranscribe',
          icon: <RiRefreshLine size={14} />,
          label: '重新切片转写原声',
          onClick: () => void handleRunRetranscribe(activeMeeting.id),
        });
      }
      items.push({
        key: 'copy',
        icon: <RiFileCopyLine size={14} />,
        label: '复制完整 Markdown',
        onClick: () => void handleCopyMarkdown(),
      });
    }
    if (items.length > 0) {
      items.push({ type: 'divider' });
    }
    const deleteBlocked = isViewingActiveRecording || isBusyDetail;
    items.push({
      key: 'delete',
      danger: true,
      disabled: deleteBlocked,
      icon: <RiDeleteBinLine size={14} />,
      label: isViewingActiveRecording
        ? '录音中不可删除'
        : isBusyDetail
          ? '处理中不可删除'
          : '删除这条会议记录…',
      onClick: () => {
        if (deleteBlocked) return;
        confirmDeleteMeeting(activeMeeting);
      },
    });
    return items;
  }, [activeMeeting, isViewingActiveRecording, isBusyDetail]);

  // `/` shortcut on Level 1 jumps into meeting search (aligned with WikiPage & TemplatesPage)
  useEffect(() => {
    if (showDetail) return;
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
        if (!overviewSearchRef.current) return;
        e.preventDefault();
        overviewSearchRef.current.focus();
        overviewSearchRef.current.select();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [showDetail]);

  const renderProjectPicker = useCallback(
    ({
      value,
      open,
      onOpenChange,
      onChange,
      placeholder,
      disabled = false,
      compact = false,
    }: {
      value: string | null;
      open: boolean;
      onOpenChange(next: boolean): void;
      onChange(next: string | null): void;
      placeholder: string;
      disabled?: boolean;
      compact?: boolean;
    }) => {
      const selectedProj = value ? wikiMap.get(value) ?? null : null;
      const selectableWikis = wikis.filter((w) => !w.archived || w.id === value);
      return (
        <div className="mtg-proj-picker-wrap">
          <Dropdown
            trigger={['click']}
            placement={compact ? 'bottomRight' : 'bottomLeft'}
            open={disabled ? false : open}
            onOpenChange={(next) => {
              if (!disabled) onOpenChange(next);
            }}
            popupRender={() => (
              <div className="mtg-proj-menu mtg-portal-scope" role="listbox" aria-label="选择归属项目">
                {selectableWikis.length === 0 ? (
                  <div className="mtg-proj-menu__empty">暂无项目空间，点下方新建一个</div>
                ) : (
                  selectableWikis.map((w) => {
                    const isSel = w.id === value;
                    return (
                      <button
                        key={w.id}
                        type="button"
                        role="option"
                        aria-selected={isSel}
                        className={`mtg-proj-menu__item ${isSel ? 'is-selected' : ''}`}
                        onClick={() => {
                          onChange(w.id);
                          onOpenChange(false);
                        }}
                      >
                        <span className="mtg-proj-menu__ico" aria-hidden="true">
                          <ProjectIcon icon={w.icon} size={14} />
                        </span>
                        <span className="mtg-proj-menu__name">
                          {w.name}
                          {w.archived ? '（已归档）' : ''}
                        </span>
                        {isSel && <RiCheckLine size={13} className="mtg-proj-menu__check" />}
                      </button>
                    );
                  })
                )}
                <div className="mtg-proj-menu__divider" />
                <button
                  type="button"
                  className="mtg-proj-menu__item mtg-proj-menu__item--create"
                  onClick={openCreateProjectModal}
                >
                  <span className="mtg-proj-menu__ico" aria-hidden="true">
                    <RiAddLine size={14} />
                  </span>
                  <span className="mtg-proj-menu__name">新建项目</span>
                </button>
              </div>
            )}
          >
            <div
              className={`mtg-proj-pill ${selectedProj ? 'is-selected' : ''} ${open ? 'is-open' : ''} ${
                compact ? 'is-compact' : ''
              } ${disabled ? 'is-disabled' : ''}`}
            >
              <button
                type="button"
                className="mtg-proj-pill__btn"
                disabled={disabled}
                aria-haspopup="listbox"
                aria-expanded={open}
              >
                <span className="mtg-proj-pill__ico" aria-hidden="true">
                  {selectedProj ? <ProjectIcon icon={selectedProj.icon} size={13} /> : <RiFolder3Line size={13} />}
                </span>
                <span className="mtg-proj-pill__label">
                  {selectedProj
                    ? `${selectedProj.name}${selectedProj.archived ? '（已归档）' : ''}`
                    : placeholder}
                </span>
                {!selectedProj && (
                  <RiArrowDownSLine size={13} className="mtg-proj-pill__chev" aria-hidden="true" />
                )}
              </button>
              {selectedProj && !disabled && (
                <button
                  type="button"
                  className="mtg-proj-pill__clear"
                  aria-label="取消关联项目"
                  title="取消关联项目"
                  onClick={(e) => {
                    e.stopPropagation();
                    onChange(null);
                    onOpenChange(false);
                  }}
                >
                  <RiCloseLine size={12} />
                </button>
              )}
            </div>
          </Dropdown>
        </div>
      );
    },
    [wikiMap, wikis, openCreateProjectModal],
  );

  return (
    <div
      className={`mtg-page ${!recording && dragActive ? 'is-drag-over' : ''}`}
      onDragOver={(e) => {
        if (!Array.from(e.dataTransfer.types).includes('Files')) return;
        e.preventDefault();
        if (recording) {
          if (dragActive) setDragActive(false);
          return;
        }
        if (!dragActive) setDragActive(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragActive(false);
      }}
      onDrop={(e) => void handleDropFiles(e)}
    >
      {!showDetail ? (
        /* ═══════════════════════════════════════════════════════════════════
           LEVEL 1 · Single-Column Overview & Quick Capture (No Double Sidebar)
           ═══════════════════════════════════════════════════════════════════ */
        <>
          <header className="mtg-topbar drag">
            <div className="mtg-topbar__crumb">
              <span className="mtg-topbar__badge" aria-hidden="true">
                <TopbarPageIcon kind="live" size={16} />
              </span>
              <h1 className="mtg-topbar__title">会议助手</h1>
            </div>
            <span className="mtg-spacer" />
            <div className="mtg-topbar__actions no-drag">
              {!asrKeyStatus.ready && recording ? (
                <button
                  type="button"
                  className="mtg-topbar-warn-btn"
                  onClick={() => onOpenSettings('asr')}
                  title={`当前转写通道（${asrKeyStatus.providerLabel}）未配置 API Key，点击前往配置`}
                >
                  <i className="mtg-status-dot is-warn" aria-hidden="true" />
                  <span>配置语音转写</span>
                </button>
              ) : asrKeyStatus.ready && !hasKey ? (
                <button
                  type="button"
                  className="mtg-topbar-warn-btn"
                  onClick={() => onOpenSettings('ai')}
                  title="前往设置配置模型或 CLI 通道"
                >
                  <i className="mtg-status-dot is-warn" aria-hidden="true" />
                  <span>配置模型</span>
                </button>
              ) : null}
              <Tooltip title="导入手机或录音笔音频（也支持直接拖入页面）">
                <button
                  type="button"
                  className="mtg-btn mtg-btn--ghost mtg-topbar-ghost-btn"
                  onClick={() => void handleImportChoose()}
                >
                  <RiUpload2Line size={14} />
                  <span>导入音频</span>
                </button>
              </Tooltip>
              <Tooltip title="录音与转写设置">
                <button
                  type="button"
                  className="mtg-icon-btn"
                  onClick={() => onOpenSettings('voice')}
                  aria-label="录音与转写设置"
                >
                  <RiSettings3Line size={15} />
                </button>
              </Tooltip>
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

          <div className="mtg-scroll">
            <div className={`mtg-overview ${meetings.length === 0 && !recording ? 'is-solo' : ''}`}>
              {/* Live recording return bar if recording in background */}
              {recording && (
                <div className={`mtg-live-banner ${recording.paused ? 'is-paused' : ''}`}>
                  <div className="mtg-live-banner__left">
                    <span className={`mtg-rec-dot ${recording.paused ? 'is-paused' : 'is-speaking'}`} />
                    <strong>{recording.paused ? '录音已暂停' : '正在录制中'}</strong>
                    <RecordingClock
                      startedAt={recording.startedAt}
                      paused={recording.paused}
                      pausedAt={recording.pausedAt}
                      pausedTotalMs={recording.pausedTotalMs}
                      className="mtg-live-banner__clock mtg-num"
                    />
                    <span className="mtg-live-banner__mode">{modeText(recording.mode)}</span>
                  </div>
                  <div className="mtg-live-banner__actions">
                    <button
                      type="button"
                      className="mtg-btn"
                      onClick={() => void handleOpenMeeting(recording.meetingId)}
                    >
                      回到录制
                    </button>
                    <button
                      type="button"
                      className="mtg-btn"
                      disabled={pausingToggle || stopping || discarding}
                      onClick={() => void handleTogglePauseRecording()}
                    >
                      {recording.paused ? <RiPlayFill size={13} /> : <RiPauseFill size={13} />}
                      <span>{recording.paused ? '继续' : '暂停'}</span>
                    </button>
                    <button
                      type="button"
                      className="mtg-btn mtg-btn--danger"
                      disabled={stopping || discarding}
                      onClick={() => void handleStopRecording()}
                    >
                      <RiCheckLine size={13} />
                      <span>{stopping ? '正在完成…' : '完成'}</span>
                    </button>
                  </div>
                </div>
              )}

              <ErrorBoundary label="会议列表" resetKey={`${projectFilter}:${searchQuery}`}>

              {/* Early ASR Key Reminder Banner */}
              {!asrKeyStatus.ready && !recording && (
                <div className="mtg-asr-banner" role="status">
                  <i className="mtg-status-dot is-warn" aria-hidden="true" />
                  <span className="mtg-asr-banner__text">
                    <strong>尚未配置语音转写 API Key</strong>
                    <span className="mtg-asr-banner__sep" aria-hidden="true">·</span>
                    <span className="mtg-asr-banner__sub">
                      当前为 {asrKeyStatus.providerLabel}，录音结束后需配置才能自动转写
                    </span>
                  </span>
                  <button
                    type="button"
                    className="mtg-asr-banner__btn"
                    onClick={() => onOpenSettings('asr')}
                  >
                    <span>去配置语音转写</span>
                    <RiArrowRightSLine size={14} aria-hidden="true" />
                  </button>
                </div>
              )}

              {/* Tactile Quick-Start Capture Dock (StudioHub-Aligned Surface) */}
              {!recording && (
                <section className="mtg-dock-wrap" aria-label="快速开始会议记录">
                  <div className="mtg-dock">
                    <div className="mtg-dock__top">
                      <div className="mtg-dock__controls">
                        <div className="mtg-seg-toggle" role="tablist" aria-label="录制模式">
                          <button
                            type="button"
                            role="tab"
                            aria-selected={launchMode === 'online'}
                            className={`mtg-seg-toggle__btn ${launchMode === 'online' ? 'is-active' : ''}`}
                            onClick={() => setLaunchMode('online')}
                          >
                            <RiComputerLine size={13} />
                            <span>线上双路</span>
                          </button>
                          <button
                            type="button"
                            role="tab"
                            aria-selected={launchMode === 'offline'}
                            className={`mtg-seg-toggle__btn ${launchMode === 'offline' ? 'is-active' : ''}`}
                            onClick={() => setLaunchMode('offline')}
                          >
                            <RiMicFill size={13} />
                            <span>线下静默</span>
                          </button>
                        </div>

                        {renderProjectPicker({
                          value: effectiveLaunchProjectId,
                          open: launchProjSelectOpen,
                          onOpenChange: setLaunchProjSelectOpen,
                          onChange: (v) => setLaunchProjectId(v),
                          placeholder: '归属项目（可选）',
                        })}
                      </div>

                      <button
                        type="button"
                        className="mtg-dock__start"
                        onClick={() => void handleStartRecording()}
                      >
                        <span className="mtg-dock__rec-pip" aria-hidden="true" />
                        <span>开始记录</span>
                      </button>
                    </div>

                    <p className="mtg-dock__hint">
                      {launchMode === 'online'
                        ? '采集系统音与麦克风实时转写，结束后自动提炼纪要与项目 Memory。'
                        : '仅录制麦克风、场中 0 网络请求，结束按静音谷底长切片精准转写。'}
                      {recordShortcut ? ` 放映时按 ${recordShortcut} 可随时静默开录。` : ' 拖入音频文件也可直接转写。'}
                    </p>
                  </div>
                </section>
              )}

              {/* Quiet Filter & Search Strip */}
              {meetings.length > 0 && (
                <div className="mtg-filter-row">
                  <div className="mtg-filter-pills" role="group" aria-label="按项目筛选会议">
                    <button
                      type="button"
                      aria-pressed={projectFilter === 'all'}
                      className={`mtg-filter-pill ${projectFilter === 'all' ? 'is-active' : ''}`}
                      onClick={() => setProjectFilter('all')}
                    >
                      <span>全部</span>
                      <em className="mtg-num">{meetings.length}</em>
                    </button>
                    {wikis
                      .filter((w) => !w.archived || projectFilter === w.id)
                      .map((w) => (
                        <button
                          key={w.id}
                          type="button"
                          aria-pressed={projectFilter === w.id}
                          className={`mtg-filter-pill ${projectFilter === w.id ? 'is-active' : ''}`}
                          onClick={() => setProjectFilter(w.id)}
                        >
                          <ProjectIcon icon={w.icon} size={12.5} />
                          <span>
                            {w.name}
                            {w.archived ? '（已归档）' : ''}
                          </span>
                        </button>
                      ))}
                    {hasUnassignedMeetings && (
                      <button
                        type="button"
                        aria-pressed={projectFilter === 'unassigned'}
                        className={`mtg-filter-pill ${projectFilter === 'unassigned' ? 'is-active' : ''}`}
                        onClick={() => setProjectFilter('unassigned')}
                      >
                        <span>未归属</span>
                      </button>
                    )}
                  </div>

                  <div className="mtg-search-box">
                    <RiSearchLine size={13} className="mtg-search-box__ico" aria-hidden="true" />
                    <input
                      ref={overviewSearchRef}
                      type="text"
                      aria-label="搜索会议"
                      placeholder="搜索会议…"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                        if (e.key === 'Escape') {
                          if (searchQuery) setSearchQuery('');
                          else overviewSearchRef.current?.blur();
                        }
                      }}
                    />
                    {searchQuery ? (
                      <button
                        type="button"
                        className="mtg-search-clear"
                        aria-label="清空搜索"
                        onClick={() => {
                          setSearchQuery('');
                          overviewSearchRef.current?.focus();
                        }}
                      >
                        <RiCloseLine size={13} />
                      </button>
                    ) : (
                      <kbd className="mtg-search-kbd" aria-hidden="true">/</kbd>
                    )}
                  </div>
                </div>
              )}

              {/* Chronological Minimal Meeting Index */}
              {groupedMeetings.length === 0 ? (
                <div className="mtg-empty-index">
                  <div className="mtg-empty-index__ico" aria-hidden="true">
                    <RiVoiceprintLine size={24} />
                  </div>
                  <strong>{meetings.length === 0 ? '还没有会议记录' : '没有匹配的会议记录'}</strong>
                  <span>
                    {meetings.length === 0
                      ? '点击上方「开始记录」，或直接把手机/录音笔音频拖到这里'
                      : '尝试切换项目筛选或清空搜索关键词'}
                  </span>
                </div>
              ) : (
                <div className="mtg-groups">
                  {groupedMeetings.map((group) => (
                    <section key={group.label} className="mtg-group">
                      <h2 className="mtg-group__label">{group.label}</h2>
                      <div className="mtg-index-list">
                        {group.items.map((item) => {
                          const proj = item.projectId ? wikiMap.get(item.projectId) : null;
                          const isRec = recording?.meetingId === item.id;
                          const isBusy = item.status === 'transcribing' || item.status === 'processing';
                          const cleanDeck = item.deckName?.replace(/\.(pptx?|pdf|html)$/i, '');
                          return (
                            <div
                              key={item.id}
                              role="button"
                              tabIndex={0}
                              className={`mtg-index-row ${isRec ? 'is-live' : ''}`}
                              onClick={() => void handleOpenMeeting(item.id)}
                              onKeyDown={(e) => {
                                if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                                if (e.key === 'Enter' || e.key === ' ') {
                                  e.preventDefault();
                                  void handleOpenMeeting(item.id);
                                }
                              }}
                            >
                              <span
                                className={`mtg-index-row__ico ${isRec ? 'is-live' : ''}`}
                                aria-hidden="true"
                              >
                                {item.mode === 'online' ? (
                                  <RiComputerLine size={15} />
                                ) : item.mode === 'offline' ? (
                                  <RiMicLine size={15} />
                                ) : (
                                  <RiVoiceprintLine size={15} />
                                )}
                              </span>

                              <div className="mtg-index-row__main">
                                <div className="mtg-index-row__title">{item.title}</div>
                                <div className="mtg-index-row__sub">
                                  <span>{modeText(item.mode)}</span>
                                  {proj && (
                                    <>
                                      <i className="mtg-sep" aria-hidden="true">·</i>
                                      <span className="mtg-index-row__proj">
                                        <ProjectIcon icon={proj.icon} size={11.5} />
                                        {proj.name}
                                        {proj.archived ? '（已归档）' : ''}
                                      </span>
                                    </>
                                  )}
                                  {cleanDeck && (
                                    <>
                                      <i className="mtg-sep" aria-hidden="true">·</i>
                                      <span className="mtg-index-row__deck">{cleanDeck}</span>
                                    </>
                                  )}
                                </div>
                              </div>

                              <div className="mtg-index-row__right">
                                {isRec ? (
                                  <span className="mtg-status-chip mtg-status-chip--rec">
                                    <i /> 录制中
                                  </span>
                                ) : isBusy ? (
                                  <span className="mtg-status-chip mtg-status-chip--busy">
                                    <RiLoader4Line size={11} className="spin" />
                                    {item.status === 'transcribing' ? '转写中' : '提炼中'}
                                  </span>
                                ) : item.status === 'failed' ? (
                                  <span className="mtg-status-chip mtg-status-chip--err">待重试</span>
                                ) : item.pendingMemoryCount > 0 ? (
                                  <span className="mtg-status-chip mtg-status-chip--pending">
                                    <i /> {item.pendingMemoryCount} 条待入库
                                  </span>
                                ) : null}

                                {item.durationMs > 0 && (
                                  <span className="mtg-index-row__dur mtg-num">{formatTs(item.durationMs)}</span>
                                )}
                                <span className="mtg-index-row__date mtg-num">{formatDateShort(item.startedAt)}</span>
                                <RiArrowRightSLine size={15} className="mtg-index-row__chev" aria-hidden="true" />
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </section>
                  ))}
                </div>
              )}
              </ErrorBoundary>
            </div>
          </div>
        </>
      ) : activeMeeting ? (
        /* ═══════════════════════════════════════════════════════════════════
           LEVEL 2 · Full-Width Detail / Zen Recording / Progress
           ═══════════════════════════════════════════════════════════════════ */
        <>
          <header className="mtg-topbar drag">
            <button
              type="button"
              className="mtg-back-btn no-drag"
              onClick={handleBackToOverview}
            >
              <RiArrowLeftLine size={14} />
              <span>会议助手</span>
            </button>

            {isViewingActiveRecording && (
              <span className={`mtg-topbar__live-tag ${recording?.paused ? 'is-paused' : ''}`}>
                <i className={`mtg-rec-dot ${recording?.paused ? 'is-paused' : 'is-speaking'}`} />
                {recording?.phase === 'starting'
                  ? '正在接入音频…'
                  : recording?.paused
                    ? `${recording.mode === 'online' ? '线上双路' : '线下静默'} · 已暂停`
                    : recording?.mode === 'online'
                      ? '线上双路 · 实时转写'
                      : '线下静默 · 本地录盘'}
              </span>
            )}

            <span className="mtg-spacer" />

            <div className="mtg-topbar__actions no-drag">
              {renderProjectPicker({
                value: validMeetingProjectId,
                open: detailProjSelectOpen,
                onOpenChange: setDetailProjSelectOpen,
                onChange: (v) => void handleAssignProject(v),
                placeholder: '归属项目…',
                disabled: isBusyDetail,
                compact: true,
              })}

              {!isViewingActiveRecording && !isBusyDetail && (
                <button type="button" className="mtg-btn mtg-btn--ghost" onClick={() => void handleCopyMarkdown()}>
                  <RiFileCopyLine size={13} />
                  <span>复制纪要</span>
                </button>
              )}

              <Dropdown
                trigger={['click']}
                placement="bottomRight"
                menu={{ items: detailOverflowItems }}
              >
                <button type="button" className="mtg-icon-btn" aria-label="更多操作">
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

          {/* STATE A: Zen Live Recording View */}
          {isViewingActiveRecording && recording ? (
            <div className="mtg-zen-wrap">
              <div
                className="mtg-zen-scroll"
                ref={liveScrollRef}
                onWheel={(e) => {
                  if (e.deltaY < 0) {
                    const el = e.currentTarget;
                    if (el.scrollHeight - el.clientHeight <= 2) return;
                    if (hasScrollableUpwardAncestor(e.target, el)) return;
                    cancelLiveAutoScrollRaf();
                    if (liveProgrammaticTimerRef.current) {
                      clearTimeout(liveProgrammaticTimerRef.current);
                      liveProgrammaticTimerRef.current = null;
                    }
                    liveProgrammaticGenRef.current += 1;
                    liveProgrammaticScrollRef.current = false;
                    liveStickToBottomRef.current = false;
                    if (liveIsAtBottomRef.current) {
                      liveIsAtBottomRef.current = false;
                      setLiveIsAtBottom(false);
                    }
                  }
                }}
                onScroll={(e) => {
                  if (liveProgrammaticScrollRef.current) return;
                  const el = e.currentTarget;
                  const atBot = el.scrollHeight - el.scrollTop - el.clientHeight < 44;
                  liveStickToBottomRef.current = atBot;
                  if (atBot !== liveIsAtBottomRef.current) {
                    liveIsAtBottomRef.current = atBot;
                    setLiveIsAtBottom(atBot);
                  }
                }}
              >
                <ErrorBoundary label="实时转写面板" resetKey={activeMeeting.id}>
                  <div className="mtg-zen-col">
                  <div className="mtg-zen-title-row">
                    {editingTitle ? (
                      <Input
                        size="small"
                        autoFocus
                        aria-label="编辑会议标题"
                        className="mtg-title-input"
                        value={titleDraft}
                        onChange={(e) => setTitleDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                          if (e.key === 'Escape') {
                            e.preventDefault();
                            setTitleDraft(activeMeeting.title);
                            setEditingTitle(false);
                          }
                        }}
                        onBlur={() => void handleSaveTitle()}
                        onPressEnter={(e) => {
                          if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                          void handleSaveTitle();
                        }}
                      />
                    ) : (
                      <button
                        type="button"
                        className="mtg-title-btn"
                        title="点击重命名会议"
                        onClick={() => {
                          setTitleDraft(activeMeeting.title);
                          setEditingTitle(true);
                        }}
                      >
                        <h1>{activeMeeting.title}</h1>
                        <RiEditLine size={13} className="mtg-title-edit-icon" />
                      </button>
                    )}
                    <div className="mtg-zen-submeta">
                      <span>{formatDateFull(activeMeeting.startedAt)}</span>
                      {recording.slideIndex && <span>· 联动演示 P{recording.slideIndex}</span>}
                      {recording.pendingClips > 0 && <span>· 转写队列 {recording.pendingClips}</span>}
                    </div>
                  </div>

                  {!asrKeyStatus.ready && (
                    <div className="mtg-alert mtg-alert--warn">
                      <i className="mtg-status-dot is-warn" aria-hidden="true" />
                      <span className="mtg-alert__text">
                        尚未配置 {asrKeyStatus.providerLabel} API Key · 音频会安全写盘，结束前补配即可转写
                      </span>
                      <button
                        type="button"
                        className="mtg-alert__action"
                        onClick={() => onOpenSettings('asr')}
                      >
                        <span>立即配置</span>
                        <RiArrowRightSLine size={14} aria-hidden="true" />
                      </button>
                    </div>
                  )}

                  {(recording.systemAudioError || recording.error) && (
                    <div className="mtg-alert mtg-alert--warn">
                      <RiErrorWarningLine size={15} />
                      <span className="mtg-alert__text">{recording.systemAudioError || recording.error}</span>
                    </div>
                  )}

                  {activeMeeting.bookmarks.length > 0 && (
                    <div className="mtg-bookmarks-strip">
                      {activeMeeting.bookmarks.map((bm) => (
                        <span key={bm.id} className="mtg-bookmark-chip">
                          <RiStarFill size={11} />
                          <em className="mtg-num">{formatTs(bm.atMs)}</em>
                          {bm.slideIndex ? ` P${bm.slideIndex}` : ''}
                          <span>{bm.note}</span>
                        </span>
                      ))}
                    </div>
                  )}

                  {recording.mode === 'online' ? (
                    activeMeeting.segments.length === 0 ? (
                      <div className="mtg-zen-listening">
                        <span className="mtg-zen-listening__pulse" aria-hidden="true">
                          {recording.paused ? <RiPauseFill size={22} /> : <RiVoiceprintLine size={22} />}
                        </span>
                        <p>{recording.paused ? '线上双路录制已暂停' : '正在静静聆听会议对话…'}</p>
                        <span>
                          {recording.paused
                            ? '当前暂停收音与实时转写，点击下方「继续」恢复录制，或点击「完成」/「丢弃」'
                            : '系统音自动标为「对方」，麦克风标为「我方」，结束自动提炼纪要与项目 Memory'}
                        </span>
                      </div>
                    ) : (
                      <VirtualizedTranscriptList
                        meetingId={activeMeeting.id}
                        segments={activeMeeting.segments}
                        scrollContainerRef={liveScrollRef}
                        variant="live"
                        onMeasured={scheduleLiveAutoScroll}
                        footer={
                          <div className="mtg-stream-live-foot">
                            <span className={`mtg-rec-dot ${recording.paused ? 'is-paused' : ''}`} />
                            <span>{recording.paused ? '已暂停录制，点击下方「继续」恢复收音' : '正在聆听…'}</span>
                          </div>
                        }
                      />
                    )
                  ) : (
                    <div className="mtg-offline-zen">
                      <div className={`mtg-offline-zen__orb ${recording.paused ? 'is-paused' : ''}`} aria-hidden="true">
                        <span className="mtg-offline-zen__ring" />
                        <span className="mtg-offline-zen__core">
                          {recording.paused ? <RiPauseFill size={22} /> : <RiMicFill size={24} />}
                        </span>
                      </div>
                      <RecordingClock
                        startedAt={recording.startedAt}
                        paused={recording.paused}
                        pausedAt={recording.pausedAt}
                        pausedTotalMs={recording.pausedTotalMs}
                        className="mtg-offline-zen__timer mtg-num"
                        asDiv
                      />
                      <p>
                        {recording.paused
                          ? '线下录制已暂停 · 当前不采集音频，已录内容已安全落盘'
                          : '线下静默录制中 · 场中 0 网络请求，音频实时写盘防丢失'}
                      </p>
                      <span>
                        {recording.paused
                          ? '点击下方「继续」恢复录制，点击「完成」开始切片转写，或点击「丢弃」放弃本次录音'
                          : '随时在下方输入一句重点标记，结束自动按静音谷底长切片转写并提炼项目 Memory'}
                      </span>
                    </div>
                  )}
                  </div>
                </ErrorBoundary>
              </div>

              {recording.mode === 'online' && activeMeeting.segments.length > 0 && !liveIsAtBottom && (
                <button
                  type="button"
                  className="mtg-btn mtg-zen-scroll-bottom"
                  style={{
                    position: 'absolute',
                    left: '50%',
                    transform: 'translateX(-50%)',
                    bottom: 92,
                    zIndex: 12,
                    borderRadius: 999,
                    boxShadow: '0 4px 16px rgba(0, 0, 0, 0.14)',
                  }}
                  onClick={() => scrollLiveToBottom('smooth')}
                >
                  <RiArrowDownLine size={13} />
                  <span>回到最新转写</span>
                </button>
              )}

              {/* Floating Bottom Zen Control Pill */}
              <div className="mtg-zen-dock-outer">
                <div className={`mtg-zen-dock ${recording.paused ? 'is-paused' : ''}`}>
                  <RecordingMeter
                    meetingId={recording.meetingId}
                    startedAt={recording.startedAt}
                    paused={recording.paused}
                    pausedAt={recording.pausedAt}
                    pausedTotalMs={recording.pausedTotalMs}
                    speaking={recording.speaking}
                  />

                  <div className="mtg-zen-dock__input-wrap">
                    <RiStarFill size={13} className="mtg-zen-dock__star" aria-hidden="true" />
                    <input
                      type="text"
                      placeholder="听到关键数据或追问？输入简短备注回车立即打星标…"
                      value={bookmarkInput}
                      onChange={(e) => setBookmarkInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          void handleAddBookmark();
                        }
                      }}
                    />
                  </div>

                  <div className="mtg-zen-dock__actions">
                    <Tooltip title={recording.paused ? '继续录音' : '暂停录音（暂停期间不采集音频）'}>
                      <button
                        type="button"
                        className={`mtg-btn mtg-zen-dock__ctrl ${recording.paused ? 'is-resume' : ''}`}
                        disabled={pausingToggle || stopping || discarding}
                        onClick={() => void handleTogglePauseRecording()}
                      >
                        {recording.paused ? <RiPlayFill size={13} /> : <RiPauseFill size={13} />}
                        <span>{recording.paused ? '继续' : '暂停'}</span>
                      </button>
                    </Tooltip>

                    <Popconfirm
                      title="丢弃本次录音？"
                      description="本次录音将移入系统废纸篓，不会进行转写。"
                      okText="确认丢弃"
                      cancelText="取消"
                      disabled={discarding || stopping}
                      okButtonProps={{ danger: true, loading: discarding, disabled: stopping }}
                      placement="topRight"
                      onConfirm={() => void handleDiscardRecording()}
                    >
                      <button
                        type="button"
                        className="mtg-btn mtg-btn--ghost mtg-zen-dock__discard"
                        disabled={discarding || stopping}
                        title="放弃本次录音且不保存"
                      >
                        <RiDeleteBinLine size={13} />
                        <span>丢弃</span>
                      </button>
                    </Popconfirm>

                    <Tooltip title={recording.mode === 'offline' ? '结束录制并开始自动转写' : '结束录制并提炼会议纪要'}>
                      <button
                        type="button"
                        className="mtg-btn mtg-btn--danger mtg-zen-dock__stop"
                        disabled={stopping || discarding}
                        onClick={() => void handleStopRecording()}
                      >
                        <RiCheckLine size={14} />
                        <span>{stopping ? '正在完成…' : '完成'}</span>
                      </button>
                    </Tooltip>
                  </div>
                </div>
              </div>
            </div>
          ) : isBusyDetail ? (
            /* STATE B: Calm Progress View */
            <div className="mtg-progress-stage">
              <div className="mtg-progress-card">
                <RiLoader4Line size={24} className="spin mtg-progress-icon" />
                <h2>
                  {activeProgress?.label ||
                    (activeMeeting.status === 'transcribing' ? '正在切片转写录音…' : '正在提炼会议纪要与项目 Memory…')}
                </h2>
                <div className="mtg-progress-steps">
                  <span className={activeProgress?.stage === 'encoding' ? 'is-active' : 'is-done'}>1. 音频归档</span>
                  <span
                    className={
                      activeProgress?.stage === 'transcribing'
                        ? 'is-active'
                        : activeProgress?.stage === 'processing'
                          ? 'is-done'
                          : ''
                    }
                  >
                    2. 语音转写
                    {activeProgress?.stage === 'transcribing' && activeProgress.total > 0
                      ? ` (${activeProgress.done}/${activeProgress.total})`
                      : ''}
                  </span>
                  <span className={activeProgress?.stage === 'processing' ? 'is-active' : ''}>3. 提炼纪要与 Memory</span>
                </div>
                {activeProgress && activeProgress.total > 0 && activeProgress.stage === 'transcribing' && (
                  <div className="mtg-progress-bar">
                    <div style={{ width: `${Math.round((activeProgress.done / activeProgress.total) * 100)}%` }} />
                  </div>
                )}
                <p>原始录音已安全保存到本机，你可以返回列表或切去其他页面继续工作。</p>
              </div>
            </div>
          ) : (
            /* STATE C/D: Spacious Two-Column Editorial Summary & Memory Triage */
            <div className="mtg-detail-split">
              {/* Left Column: Editorial Document + Transcript */}
              <div ref={docColRef} className="mtg-doc-col">
                <ErrorBoundary label="会议纪要与转写" resetKey={`${activeMeeting.id}:${detailTab}`}>
                <div className="mtg-doc-inner">
                  {/* Editorial Title + Quiet Meta */}
                  <div className="mtg-doc-head">
                    {editingTitle ? (
                      <Input
                        size="small"
                        autoFocus
                        aria-label="编辑会议标题"
                        className="mtg-title-input"
                        value={titleDraft}
                        onChange={(e) => setTitleDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                          if (e.key === 'Escape') {
                            e.preventDefault();
                            setTitleDraft(activeMeeting.title);
                            setEditingTitle(false);
                          }
                        }}
                        onBlur={() => void handleSaveTitle()}
                        onPressEnter={(e) => {
                          if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                          void handleSaveTitle();
                        }}
                      />
                    ) : (
                      <button
                        type="button"
                        className="mtg-title-btn"
                        title="点击重命名会议"
                        onClick={() => {
                          setTitleDraft(activeMeeting.title);
                          setEditingTitle(true);
                        }}
                      >
                        <h1>{activeMeeting.title}</h1>
                        <RiEditLine size={14} className="mtg-title-edit-icon" />
                      </button>
                    )}

                    <div className="mtg-doc-meta">
                      <span>{formatDateFull(activeMeeting.startedAt)}</span>
                      {activeMeeting.durationMs > 0 && (
                        <>
                          <i className="mtg-sep">·</i>
                          <span className="mtg-num">{formatTs(activeMeeting.durationMs)}</span>
                        </>
                      )}
                      <i className="mtg-sep">·</i>
                      <span>{modeText(activeMeeting.mode)}</span>
                      {activeMeeting.deckName && (
                        <>
                          <i className="mtg-sep">·</i>
                          <span className="mtg-doc-meta__deck" title={`关联演示文稿：${activeMeeting.deckName}`}>
                            关联：{activeMeeting.deckName.replace(/\.(pptx?|pdf|html)$/i, '')}
                          </span>
                        </>
                      )}
                    </div>
                  </div>

                  {/* Recovery / API Key Alerts */}
                  {activeMeeting.error && (
                    <div className="mtg-alert mtg-alert--err">
                      <RiErrorWarningLine size={15} />
                      <span>{activeMeeting.error}</span>
                      <div className="mtg-alert__actions">
                        {(activeMeeting.hasAudio || activeMeeting.recoveredPcm) &&
                          activeMeeting.failedRanges &&
                          activeMeeting.failedRanges.length > 0 && (
                            <button
                              type="button"
                              className="mtg-btn mtg-btn--primary"
                              onClick={() => void handleRunRetranscribe(activeMeeting.id, { onlyFailed: true })}
                            >
                              补转失败时段（{activeMeeting.failedRanges.length} 段）
                            </button>
                          )}
                        {(activeMeeting.hasAudio || activeMeeting.recoveredPcm) && (
                          <button
                            type="button"
                            className="mtg-btn mtg-btn--ghost"
                            onClick={() => void handleRunRetranscribe(activeMeeting.id)}
                          >
                            {activeMeeting.failedRanges?.length ? '全部重转写' : '重新转写'}
                          </button>
                        )}
                        {activeMeeting.segments.length > 0 && (
                          <button
                            type="button"
                            className={
                              activeMeeting.failedRanges?.length ? 'mtg-btn mtg-btn--ghost' : 'mtg-btn mtg-btn--primary'
                            }
                            onClick={() => void handleRunReprocess(activeMeeting.id)}
                          >
                            {activeMeeting.failedRanges?.length ? '仅用已有片段提炼' : '重新提炼'}
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  {!hasKey && (
                    <div className="mtg-alert mtg-alert--warn">
                      <RiErrorWarningLine size={15} />
                      <span>尚未配置大模型 API Key，配置后可在右上角菜单选择「重新提炼」生成纪要与项目 Memory。</span>
                      <button type="button" className="mtg-btn mtg-btn--ghost" onClick={() => onOpenSettings('ai')}>
                        去配置
                      </button>
                    </div>
                  )}

                  {/* Slim Inline Audio Player (isolated leaf so 4Hz timeupdate never re-renders LivePage) */}
                  {activeMeeting.hasAudio && activeMeeting.audioUrl && (
                    <MeetingAudioPlayer
                      ref={audioPlayerRef}
                      audioUrl={activeMeeting.audioUrl}
                      fallbackDurationSec={activeMeeting.durationMs / 1000}
                    />
                  )}

                  {/* Clean Underline Document Tabs */}
                  <div className="mtg-doc-tabs" role="tablist">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={detailTab === 'summary'}
                      className={`mtg-doc-tab ${detailTab === 'summary' ? 'is-active' : ''}`}
                      onClick={() => setDetailTab('summary')}
                    >
                      会议纪要
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={detailTab === 'transcript'}
                      className={`mtg-doc-tab ${detailTab === 'transcript' ? 'is-active' : ''}`}
                      onClick={() => setDetailTab('transcript')}
                    >
                      完整转写 <em className="mtg-num">{activeMeeting.segments.length}</em>
                    </button>
                  </div>

                  {detailTab === 'summary' ? (
                    activeMeeting.summary ? (
                      <article className="mtg-editorial">
                        {activeMeeting.summary.headline && (
                          <blockquote className="mtg-editorial__lead">{activeMeeting.summary.headline}</blockquote>
                        )}

                        {activeMeeting.summary.keyPoints.length > 0 && (
                          <section className="mtg-editorial__sec">
                            <h3>核心讨论脉络</h3>
                            <ul>
                              {activeMeeting.summary.keyPoints.map((kp, i) => (
                                <li key={i}>{kp}</li>
                              ))}
                            </ul>
                          </section>
                        )}

                        {(activeMeeting.summary.decisions.length > 0 ||
                          activeMeeting.summary.actionItems.length > 0) && (
                          <div className="mtg-editorial__grid">
                            {activeMeeting.summary.decisions.length > 0 && (
                              <section className="mtg-editorial__sec">
                                <h3>拍板与共识</h3>
                                <ul>
                                  {activeMeeting.summary.decisions.map((d, i) => (
                                    <li key={i}>{d}</li>
                                  ))}
                                </ul>
                              </section>
                            )}

                            {activeMeeting.summary.actionItems.length > 0 && (
                              <section className="mtg-editorial__sec">
                                <h3>待办跟进</h3>
                                <ul className="mtg-todos">
                                  {activeMeeting.summary.actionItems.map((a, i) => (
                                    <li key={i}>
                                      {a.owner && <span className="mtg-owner">{a.owner}</span>}
                                      <span>{a.text}</span>
                                    </li>
                                  ))}
                                </ul>
                              </section>
                            )}
                          </div>
                        )}
                      </article>
                    ) : (
                      <div className="mtg-empty-note">
                        <p>本场会议尚未生成结构化纪要。</p>
                        {activeMeeting.segments.length > 0 && hasKey && (
                          <button
                            type="button"
                            className="mtg-btn mtg-btn--primary"
                            onClick={() => void handleRunReprocess(activeMeeting.id)}
                          >
                            <RiSparkling2Line size={13} />
                            <span>立即提炼纪要与 Memory</span>
                          </button>
                        )}
                      </div>
                    )
                  ) : (
                    /* Full Transcript Tab */
                    <div className="mtg-transcript-pane">
                      <div className="mtg-transcript-tools">
                        <div className="mtg-search-box mtg-search-box--wide">
                          <RiSearchLine size={13} />
                          <input
                            type="text"
                            aria-label="在完整转写中搜索发言"
                            placeholder="在完整转写中搜索发言…"
                            value={transcriptQuery}
                            onChange={(e) => setTranscriptQuery(e.target.value)}
                          />
                          {transcriptQuery && (
                            <button
                              type="button"
                              className="mtg-search-clear"
                              aria-label="清空转写搜索"
                              onClick={() => setTranscriptQuery('')}
                            >
                              <RiCloseLine size={12} />
                            </button>
                          )}
                        </div>
                        <button
                          type="button"
                          className={`mtg-btn mtg-btn--ghost ${starredOnly ? 'is-toggled' : ''}`}
                          onClick={() => setStarredOnly((v) => !v)}
                        >
                          {starredOnly ? <RiStarFill size={13} /> : <RiStarLine size={13} />}
                          <span>仅看重点</span>
                        </button>
                      </div>

                      {filteredTranscript.length === 0 ? (
                        <div className="mtg-empty-note">没有符合条件的转写片段。</div>
                      ) : (
                        <VirtualizedTranscriptList
                          meetingId={activeMeeting.id}
                          segments={filteredTranscript}
                          hasAudio={Boolean(activeMeeting.hasAudio)}
                          onSeek={seekAndPlay}
                          scrollContainerRef={docColRef}
                        />
                      )}
                    </div>
                  )}
                </div>
                </ErrorBoundary>
              </div>

              {/* Right Column: Calm Memory Triage Column */}
              <aside className="mtg-mem-col" aria-label="项目知识库 Memory 沉淀">
                <ErrorBoundary label="项目 Memory 审核" resetKey={`${activeMeeting.id}:${candFilter}`}>
                <div className="mtg-mem-col__head">
                  <div className="mtg-mem-col__title">
                    <RiSparkling2Line size={14} className="mtg-mem-col__spark" />
                    <h2>沉淀到项目知识库</h2>
                  </div>

                  {candidateCounts.total > 0 && (
                    <div className="mtg-mem-filters">
                      {candidateCounts.pending > 0 && (
                        <button
                          type="button"
                          className={candFilter === 'pending' ? 'is-active' : ''}
                          onClick={() => setCandFilter('pending')}
                        >
                          待确认 {candidateCounts.pending}
                        </button>
                      )}
                      {candidateCounts.committed > 0 && (
                        <button
                          type="button"
                          className={candFilter === 'committed' ? 'is-active' : ''}
                          onClick={() => setCandFilter('committed')}
                        >
                          已入库 {candidateCounts.committed}
                        </button>
                      )}
                      {candidateCounts.dismissed > 0 && (
                        <button
                          type="button"
                          className={candFilter === 'dismissed' ? 'is-active' : ''}
                          onClick={() => setCandFilter('dismissed')}
                        >
                          已忽略 {candidateCounts.dismissed}
                        </button>
                      )}
                      {nonEmptyCandBuckets >= 2 && (
                          <button
                            type="button"
                            className={candFilter === 'all' ? 'is-active' : ''}
                            onClick={() => setCandFilter('all')}
                          >
                            全部
                          </button>
                        )}
                    </div>
                  )}
                </div>

                <div className="mtg-mem-col__scroll">
                  {visibleCandidates.length === 0 ? (
                    <div className="mtg-mem-empty">
                      {candidateCounts.total === 0 ? (
                        <p>本次会议未提炼出需要跨会话沉淀的长期项目 Memory。</p>
                      ) : candFilter === 'pending' ? (
                        <>
                          <span className="mtg-mem-empty__ok">
                            <RiCheckLine size={16} />
                          </span>
                          <strong>本场 Memory 已全部处理完毕</strong>
                          <p>已入库的内容会在 PPT 创作坊与项目 Chat 中自动引用。</p>
                        </>
                      ) : (
                        <p>当前筛选下没有条目。</p>
                      )}
                    </div>
                  ) : (
                    <div className="mtg-candidate-list">
                      {visibleCandidates.map((cand) => (
                        <MemoryCandidateCard
                          key={cand.id}
                          candidate={cand}
                          checked={selectedIds.has(cand.id)}
                          editing={editingCandidateId === cand.id}
                          hasAudio={Boolean(activeMeeting.hasAudio && activeMeeting.audioUrl)}
                          committedWikiName={cand.committedWikiId ? wikiMap.get(cand.committedWikiId)?.name : undefined}
                          onToggleCheck={handleToggleCandidateCheck}
                          onToggleEdit={handleToggleCandidateEdit}
                          onUpdate={handleUpdateCandidate}
                          onError={handleCandidateError}
                          registerFlush={
                            editingCandidateId === cand.id ? registerActiveCandidateFlush : undefined
                          }
                          onSeek={seekAndPlay}
                          onOpenWiki={onOpenWiki}
                        />
                      ))}
                    </div>
                  )}
                </div>

                {/* Single Clean Commit Footer */}
                {candidateCounts.pending > 0 && (
                  <div className="mtg-mem-col__foot">
                    {!validMeetingProjectId && (
                      <div className="mtg-mem-col__pick-row">
                        <span>入库目标</span>
                        <Select
                          size="small"
                          style={{ flex: 1, minWidth: 0 }}
                          open={commitProjSelectOpen}
                          onOpenChange={setCommitProjSelectOpen}
                          placeholder="选择目标项目"
                          value={commitProjectId && wikiMap.has(commitProjectId) ? commitProjectId : undefined}
                          onChange={(v) => setCommitProjectId(v)}
                          options={buildProjectSelectOptions(commitProjectId)}
                          popupRender={(menu) => (
                            <>
                              {menu}
                              <div className="mtg-select-footer">
                                <button type="button" onClick={openCreateProjectModal}>
                                  <RiAddLine size={13} /> 新建项目
                                </button>
                              </div>
                            </>
                          )}
                        />
                      </div>
                    )}

                    <div className="mtg-mem-col__commit-row">
                      <button
                        type="button"
                        className="mtg-link-btn mtg-link-btn--muted"
                        onClick={() => {
                          const allPending = activeMeeting.candidates
                            .filter((c) => c.status === 'pending')
                            .map((c) => c.id);
                          const allSelected = allPending.every((id) => selectedIds.has(id));
                          setSelectedIds(allSelected ? new Set() : new Set(allPending));
                          saveDetailPatch({ uncheckedCandidateIds: allSelected ? allPending : [] });
                        }}
                      >
                        {selectedStats.total === candidateCounts.pending ? '取消全选' : '全选'}
                      </button>

                      <Button
                        type="primary"
                        loading={committing}
                        disabled={selectedStats.total === 0}
                        icon={<RiCheckLine size={14} />}
                        onClick={() => void handleCommitMemories()}
                      >
                        {effectiveTargetWiki
                          ? `入库到「${effectiveTargetWiki.name}」 (${selectedStats.total})`
                          : `确认入库 (${selectedStats.total})`}
                      </Button>
                    </div>
                  </div>
                )}
                </ErrorBoundary>
              </aside>
            </div>
          )}
        </>
      ) : null}

      {/* Quick Create Project Modal */}
      <Modal
        rootClassName="mtg-portal-scope"
        open={createProjOpen}
        title="新建项目空间"
        okText="创建并关联"
        cancelText="取消"
        confirmLoading={creatingProj}
        onOk={() => void handleCreateProject()}
        onCancel={() => !creatingProj && setCreateProjOpen(false)}
      >
        <Input
          autoFocus
          placeholder="例如：星湾书社春季阅读计划"
          value={newProjName}
          onChange={(e) => setNewProjName(e.target.value)}
          onPressEnter={(e) => {
            if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
            void handleCreateProject();
          }}
        />
      </Modal>

      {!recording && dragActive && (
        <div className="mtg-drop-overlay">
          <div className="mtg-drop-overlay__box">
            <RiUpload2Line size={26} />
            <strong>松手导入会议录音</strong>
            <span>支持 .m4a / .mp3 / .wav / .aac / .mp4 / .flac，导入后自动切片转写并提炼项目 Memory</span>
          </div>
        </div>
      )}

      <Modal
        open={asrConfirmMode !== null}
        title="尚未配置语音转写 API Key"
        onCancel={() => setAsrConfirmMode(null)}
        centered
        width={440}
        footer={[
          <Button key="cancel" onClick={() => setAsrConfirmMode(null)}>
            取消
          </Button>,
          <Button
            key="proceed"
            onClick={() => {
              const mode = asrConfirmMode;
              setAsrConfirmMode(null);
              if (mode) void startRecordingNow(mode);
            }}
          >
            仍然开始录音
          </Button>,
          <Button
            key="settings"
            type="primary"
            onClick={() => {
              setAsrConfirmMode(null);
              onOpenSettings('asr');
            }}
          >
            去配置语音转写
          </Button>,
        ]}
      >
        <p style={{ margin: 0, lineHeight: 1.65 }}>
          {asrConfirmMode === 'online'
            ? `当前语音转写服务（${asrKeyStatus.providerLabel}）未配置 API Key，线上双路模式将无法实时转写文字。建议先前往设置完成配置。`
            : `当前语音转写服务（${asrKeyStatus.providerLabel}）未配置 API Key。线下静默模式仍可纯本地录盘，但录音结束后需要补配 Key 才能转写。`}
        </p>
      </Modal>
    </div>
  );
}

// ── Isolated high-frequency leaf components (never re-render LivePage) ────────

const RecordingClock = memo(function RecordingClock({
  startedAt,
  paused = false,
  pausedAt = null,
  pausedTotalMs = 0,
  className,
  asDiv = false,
}: {
  startedAt: number;
  paused?: boolean;
  pausedAt?: number | null;
  pausedTotalMs?: number;
  className: string;
  asDiv?: boolean;
}) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    setNowMs(Date.now());
    if (paused) return;
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [startedAt, paused, pausedAt, pausedTotalMs]);

  const text = formatTs(computeRecordingElapsedMs(startedAt, paused, pausedAt, pausedTotalMs, nowMs));
  return asDiv ? <div className={className}>{text}</div> : <span className={className}>{text}</span>;
});

const RecordingMeter = memo(function RecordingMeter({
  meetingId,
  startedAt,
  paused = false,
  pausedAt = null,
  pausedTotalMs = 0,
  speaking,
}: {
  meetingId: string;
  startedAt: number;
  paused?: boolean;
  pausedAt?: number | null;
  pausedTotalMs?: number;
  speaking: boolean;
}) {
  const [level, setLevel] = useState(0);

  useEffect(() => {
    setLevel(0);
    const off = api.onMeetingLevel((lv) => setLevel(lv));
    return () => off();
  }, [meetingId]);

  const effectiveLevel = paused ? 0 : level;
  const effectiveSpeaking = paused ? false : speaking;

  return (
    <div className="mtg-zen-dock__meter">
      <div className={`mtg-wave ${paused ? 'is-paused' : ''}`} aria-label={paused ? '录音已暂停' : '实时收音电平'}>
        {WAVE_WEIGHTS.map((w, idx) => {
          const boost = paused
            ? 0.22
            : Math.max(0.22, Math.min(1, effectiveLevel * 1.45 * w + (effectiveSpeaking ? 0.18 : 0)));
          return (
            <span
              key={idx}
              className="mtg-wave__bar"
              style={{ transform: `scaleY(${boost.toFixed(2)})` }}
            />
          );
        })}
      </div>
      <RecordingClock
        startedAt={startedAt}
        paused={paused}
        pausedAt={pausedAt}
        pausedTotalMs={pausedTotalMs}
        className="mtg-zen-dock__clock mtg-num"
      />
    </div>
  );
});

interface MeetingAudioPlayerHandle {
  seekAndPlay(ms: number): void;
  reset(): void;
}

const MeetingAudioPlayer = memo(
  forwardRef<
    MeetingAudioPlayerHandle,
    {
      audioUrl: string;
      fallbackDurationSec: number;
    }
  >(function MeetingAudioPlayer({ audioUrl, fallbackDurationSec }, ref) {
    const audioRef = useRef<HTMLAudioElement | null>(null);
    const pendingSeekSecRef = useRef<number | null>(null);
    const [playing, setPlaying] = useState(false);
    const [audioCurrentSec, setAudioCurrentSec] = useState(0);
    const [audioDurationSec, setAudioDurationSec] = useState(0);
    const [speedIdx, setSpeedIdx] = usePersistedState<number>(PERSIST_KEYS.liveAudioSpeedIdx, 0, {
      validate: isValidSpeedIdx,
    });

    useEffect(() => {
      if (audioRef.current) {
        const rate = SPEED_STEPS[speedIdx];
        audioRef.current.defaultPlaybackRate = rate;
        audioRef.current.playbackRate = rate;
      }
    }, [speedIdx]);

    useEffect(() => {
      setPlaying(false);
      setAudioCurrentSec(0);
      setAudioDurationSec(0);
      pendingSeekSecRef.current = null;
    }, [audioUrl]);

    const seekAudio = useCallback((targetSec: number) => {
      const clamped = Math.max(0, targetSec);
      setAudioCurrentSec(clamped);
      const el = audioRef.current;
      if (!el) return;
      if (el.readyState < 1) {
        pendingSeekSecRef.current = clamped;
        return;
      }
      pendingSeekSecRef.current = null;
      try {
        el.currentTime = clamped;
      } catch {
        pendingSeekSecRef.current = clamped;
      }
    }, []);

    const toggleAudioPlay = useCallback(() => {
      const el = audioRef.current;
      if (!el) return;
      if (el.paused) void el.play().catch(() => {});
      else el.pause();
    }, []);

    const cycleSpeed = useCallback(() => {
      setSpeedIdx((prev) => {
        const nextIdx = (prev + 1) % SPEED_STEPS.length;
        if (audioRef.current) {
          audioRef.current.defaultPlaybackRate = SPEED_STEPS[nextIdx];
          audioRef.current.playbackRate = SPEED_STEPS[nextIdx];
        }
        return nextIdx;
      });
    }, [setSpeedIdx]);

    useImperativeHandle(
      ref,
      () => ({
        seekAndPlay(ms: number) {
          const el = audioRef.current;
          if (!el) return;
          const targetSec = Math.max(0, ms / 1000);
          setAudioCurrentSec(targetSec);
          if (el.readyState < 1) {
            pendingSeekSecRef.current = targetSec;
            void el.play().catch(() => {});
            return;
          }
          pendingSeekSecRef.current = null;
          try {
            el.currentTime = targetSec;
            void el.play().catch(() => {});
          } catch {
            pendingSeekSecRef.current = targetSec;
          }
        },
        reset() {
          setPlaying(false);
          setAudioCurrentSec(0);
          setAudioDurationSec(0);
          pendingSeekSecRef.current = null;
          if (audioRef.current && !audioRef.current.paused) {
            audioRef.current.pause();
          }
        },
      }),
      [],
    );

    const safeMaxSec = Math.max(1, audioDurationSec || fallbackDurationSec);

    return (
      <div className="mtg-player">
        <audio
          ref={audioRef}
          src={audioUrl}
          preload="metadata"
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onEnded={() => setPlaying(false)}
          onTimeUpdate={(e) => setAudioCurrentSec(e.currentTarget.currentTime)}
          onLoadedMetadata={(e) => {
            const rawDur = e.currentTarget.duration;
            const safeDur = Number.isFinite(rawDur) && rawDur > 0 ? rawDur : Math.max(0, fallbackDurationSec);
            setAudioDurationSec(safeDur);
            e.currentTarget.defaultPlaybackRate = SPEED_STEPS[speedIdx];
            e.currentTarget.playbackRate = SPEED_STEPS[speedIdx];
            if (pendingSeekSecRef.current !== null) {
              const target = Math.min(pendingSeekSecRef.current, safeDur || pendingSeekSecRef.current);
              pendingSeekSecRef.current = null;
              try {
                e.currentTarget.currentTime = target;
                setAudioCurrentSec(target);
              } catch {
                /* ignore */
              }
            }
          }}
        />
        <button
          type="button"
          className="mtg-player__play"
          onClick={toggleAudioPlay}
          aria-label={playing ? '暂停' : '播放'}
        >
          {playing ? <RiPauseFill size={14} /> : <RiPlayFill size={14} />}
        </button>
        <span className="mtg-player__time mtg-num">{formatTs(audioCurrentSec * 1000)}</span>
        <input
          type="range"
          className="mtg-player__scrub"
          aria-label="音频播放进度"
          min={0}
          max={safeMaxSec}
          step={0.2}
          value={audioCurrentSec}
          onChange={(e) => seekAudio(Number(e.target.value))}
        />
        <span className="mtg-player__time mtg-num">
          {formatTs((audioDurationSec || fallbackDurationSec) * 1000)}
        </span>
        <button
          type="button"
          className="mtg-player__speed mtg-num"
          onClick={cycleSpeed}
          title="切换播放倍速"
        >
          {SPEED_STEPS[speedIdx]}x
        </button>
      </div>
    );
  }),
);

type TranscriptSegment = MeetingSession['segments'][number];

const TranscriptRow = memo(function TranscriptRow({
  seg,
  hasAudio,
  onSeek,
  onMeasure,
  layoutEpoch = 0,
}: {
  seg: TranscriptSegment;
  hasAudio: boolean;
  onSeek(ms: number): void;
  onMeasure?: (id: string, height: number) => void;
  layoutEpoch?: number;
}) {
  const rowRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (!onMeasure || !rowRef.current) return;
    const el = rowRef.current;
    const h = el.getBoundingClientRect().height;
    if (h > 0) onMeasure(seg.id, h);
  }, [seg.id, seg.text, layoutEpoch, onMeasure]);

  return (
    <div ref={rowRef} className={`mtg-tx-row ${seg.starred ? 'is-starred' : ''}`}>
      <button
        type="button"
        className="mtg-tx-ts mtg-num"
        disabled={!hasAudio}
        title={hasAudio ? '点击从此处回放原声' : undefined}
        onClick={() => onSeek(seg.startMs)}
      >
        {hasAudio && <RiPlayFill size={10} />}
        {formatTs(seg.startMs)}
      </button>
      <div className="mtg-tx-body">
        <div className="mtg-tx-head">
          <span className={`mtg-stream-speaker is-${seg.speaker}`}>
            {seg.speaker === 'other' ? '对方' : seg.speaker === 'self' ? '我方' : '现场'}
          </span>
          {seg.slideIndex && <span className="mtg-stream-slide">P{seg.slideIndex}</span>}
          {seg.starred && <RiStarFill size={11} className="mtg-tx-star" />}
        </div>
        <p>{seg.text}</p>
      </div>
    </div>
  );
});

const LiveStreamRow = memo(function LiveStreamRow({
  seg,
  onMeasure,
  layoutEpoch = 0,
}: {
  seg: TranscriptSegment;
  onMeasure?: (id: string, height: number) => void;
  layoutEpoch?: number;
}) {
  const rowRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (!onMeasure || !rowRef.current) return;
    const el = rowRef.current;
    const h = el.getBoundingClientRect().height;
    if (h > 0) onMeasure(seg.id, h);
  }, [seg.id, seg.text, layoutEpoch, onMeasure]);

  return (
    <div ref={rowRef} className={`mtg-stream-row ${seg.starred ? 'is-starred' : ''}`}>
      <div className="mtg-stream-row__gutter">
        <span className={`mtg-stream-speaker is-${seg.speaker}`}>
          {seg.speaker === 'other' ? '对方' : seg.speaker === 'self' ? '我方' : '现场'}
        </span>
        <span className="mtg-stream-ts mtg-num">{formatTs(seg.startMs)}</span>
      </div>
      <div className="mtg-stream-row__body">
        <p>{seg.text}</p>
        {seg.slideIndex && <span className="mtg-stream-slide">联动 P{seg.slideIndex}</span>}
      </div>
    </div>
  );
});

const VIRTUAL_TRANSCRIPT_THRESHOLD = 80;
const VIRTUAL_TRANSCRIPT_EST_ROW_H = 74;
const VIRTUAL_LIVE_EST_ROW_H = 68;
const VIRTUAL_TRANSCRIPT_OVERSCAN_PX = 600;
const NOOP_SEEK = () => {};

const VirtualizedTranscriptList = memo(function VirtualizedTranscriptList({
  meetingId,
  segments,
  hasAudio = false,
  onSeek = NOOP_SEEK,
  scrollContainerRef,
  variant = 'detail',
  footer,
  onMeasured,
}: {
  meetingId: string;
  segments: TranscriptSegment[];
  hasAudio?: boolean;
  onSeek?(ms: number): void;
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  variant?: 'detail' | 'live';
  footer?: ReactNode;
  onMeasured?: () => void;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const heightsRef = useRef<Map<string, number>>(new Map());
  const lastWidthRef = useRef(0);
  const onMeasuredRef = useRef(onMeasured);
  onMeasuredRef.current = onMeasured;
  const [layoutEpoch, setLayoutEpoch] = useState(0);
  const [measureVersion, setMeasureVersion] = useState(0);
  const [viewport, setViewport] = useState<{ scrollTop: number; height: number }>({
    scrollTop: 0,
    height: 800,
  });

  const shouldVirtualize = segments.length > VIRTUAL_TRANSCRIPT_THRESHOLD;
  const rowGap = variant === 'live' ? 16 : 6;
  const estRowH = variant === 'live' ? VIRTUAL_LIVE_EST_ROW_H : VIRTUAL_TRANSCRIPT_EST_ROW_H;
  const listClassName = variant === 'live' ? 'mtg-zen-stream' : 'mtg-transcript-list';

  // Clear cached row heights when switching meetings or list variants
  useEffect(() => {
    heightsRef.current.clear();
    lastWidthRef.current = 0;
    setLayoutEpoch((e) => e + 1);
    setMeasureVersion((v) => v + 1);
  }, [meetingId, variant]);

  // Prune stale IDs if a meeting is retranscribed in place with fresh segment IDs
  useEffect(() => {
    if (segments.length === 0) {
      if (heightsRef.current.size > 0) heightsRef.current.clear();
      return;
    }
    if (heightsRef.current.size > segments.length + 128) {
      const validIds = new Set(segments.map((s) => s.id));
      for (const id of heightsRef.current.keys()) {
        if (!validIds.has(id)) heightsRef.current.delete(id);
      }
    }
  }, [segments]);

  const handleMeasure = useCallback((id: string, height: number) => {
    const rounded = Math.ceil(height);
    const prev = heightsRef.current.get(id);
    if (prev !== rounded) {
      heightsRef.current.set(id, rounded);
      setMeasureVersion((v) => v + 1);
      onMeasuredRef.current?.();
    }
  }, []);

  useLayoutEffect(() => {
    if (!shouldVirtualize) return;
    const docCol = scrollContainerRef.current;
    if (!docCol) return;
    const parentScroller = variant === 'detail' ? docCol.parentElement : null;
    const listEl = listRef.current;
    let rafId: number | null = null;
    const syncViewport = () => {
      rafId = null;
      // When .mtg-detail-split stacks vertically (<=960px container), .mtg-doc-col switches to
      // overflow:visible and its parent (.mtg-detail-split) becomes the active scroll container.
      const overflowY = window.getComputedStyle(docCol).overflowY;
      const scroller =
        variant === 'detail' && overflowY === 'visible' && parentScroller ? parentScroller : docCol;
      const curListEl = listRef.current;
      const nextWidth = Math.round(curListEl?.clientWidth || scroller.clientWidth);
      if (nextWidth > 0) {
        if (lastWidthRef.current > 0 && Math.abs(lastWidthRef.current - nextWidth) >= 2) {
          heightsRef.current.clear();
          setLayoutEpoch((e) => e + 1);
          setMeasureVersion((v) => v + 1);
        }
        lastWidthRef.current = nextWidth;
      }
      const listTop = curListEl
        ? curListEl.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop
        : 0;
      const relTop = Math.max(0, scroller.scrollTop - listTop);
      const h = scroller.clientHeight || 800;
      setViewport((prev) =>
        Math.abs(prev.scrollTop - relTop) < 8 && prev.height === h ? prev : { scrollTop: relTop, height: h },
      );
    };
    const schedule = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(syncViewport);
    };
    syncViewport();
    docCol.addEventListener('scroll', schedule, { passive: true });
    parentScroller?.addEventListener('scroll', schedule, { passive: true });
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule);
    ro?.observe(docCol);
    if (listEl) ro?.observe(listEl);
    if (parentScroller) ro?.observe(parentScroller);
    return () => {
      docCol.removeEventListener('scroll', schedule);
      parentScroller?.removeEventListener('scroll', schedule);
      ro?.disconnect();
      if (rafId !== null) window.cancelAnimationFrame(rafId);
    };
  }, [shouldVirtualize, scrollContainerRef, segments.length, variant, meetingId]);

  const windowSlice = useMemo(() => {
    if (!shouldVirtualize) return null;
    // Reference measureVersion so recalculated row heights refine offsets
    void measureVersion;
    const n = segments.length;
    const offsets = new Array<number>(n + 1);
    offsets[0] = 0;
    const hMap = heightsRef.current;
    for (let i = 0; i < n; i += 1) {
      const h = hMap.get(segments[i].id) ?? estRowH;
      offsets[i + 1] = offsets[i] + h + (i < n - 1 ? rowGap : 0);
    }
    const minY = Math.max(0, viewport.scrollTop - VIRTUAL_TRANSCRIPT_OVERSCAN_PX);
    const maxY = viewport.scrollTop + viewport.height + VIRTUAL_TRANSCRIPT_OVERSCAN_PX;

    let lo = 0;
    let hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (offsets[mid + 1] <= minY) lo = mid + 1;
      else hi = mid;
    }
    const startIdx = Math.max(0, lo);

    lo = startIdx;
    hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (offsets[mid] < maxY) lo = mid + 1;
      else hi = mid;
    }
    const endIdx = Math.min(n, Math.max(startIdx + 1, lo));

    return {
      startIdx,
      endIdx,
      topPad: startIdx > 0 ? Math.max(0, offsets[startIdx] - rowGap) : 0,
      bottomPad: endIdx < n ? Math.max(0, offsets[n] - offsets[endIdx]) : 0,
    };
  }, [shouldVirtualize, segments, viewport.scrollTop, viewport.height, measureVersion, estRowH, rowGap]);

  if (!windowSlice) {
    return (
      <div ref={listRef} className={listClassName}>
        {segments.map((seg) =>
          variant === 'live' ? (
            <LiveStreamRow key={seg.id} seg={seg} />
          ) : (
            <TranscriptRow key={seg.id} seg={seg} hasAudio={hasAudio} onSeek={onSeek} />
          ),
        )}
        {footer}
      </div>
    );
  }

  return (
    <div ref={listRef} className={listClassName}>
      {windowSlice.topPad > 0 && <div style={{ height: windowSlice.topPad }} aria-hidden="true" />}
      {segments.slice(windowSlice.startIdx, windowSlice.endIdx).map((seg) =>
        variant === 'live' ? (
          <LiveStreamRow
            key={seg.id}
            seg={seg}
            layoutEpoch={layoutEpoch}
            onMeasure={handleMeasure}
          />
        ) : (
          <TranscriptRow
            key={seg.id}
            seg={seg}
            hasAudio={hasAudio}
            onSeek={onSeek}
            layoutEpoch={layoutEpoch}
            onMeasure={handleMeasure}
          />
        ),
      )}
      {windowSlice.bottomPad > 0 && <div style={{ height: windowSlice.bottomPad }} aria-hidden="true" />}
      {footer}
    </div>
  );
});

const MemoryCandidateCard = memo(function MemoryCandidateCard({
  candidate,
  checked,
  editing,
  hasAudio,
  committedWikiName,
  onToggleCheck,
  onToggleEdit,
  onUpdate,
  onError,
  registerFlush,
  onSeek,
  onOpenWiki,
}: {
  candidate: MemoryCandidate;
  checked: boolean;
  editing: boolean;
  hasAudio: boolean;
  committedWikiName?: string;
  onToggleCheck(id: string, checked: boolean): void;
  onToggleEdit(id: string): void;
  onUpdate(id: string, patch: Partial<MemoryCandidate>): Promise<void>;
  onError(err: unknown): void;
  registerFlush?: (fn: (() => Promise<void>) | null) => void;
  onSeek(ms: number): void;
  onOpenWiki(wikiId?: string): void;
}) {
  const isPending = candidate.status === 'pending';
  const isCommitted = candidate.status === 'committed';
  const isDismissed = candidate.status === 'dismissed';

  const [titleDraft, setTitleDraft] = useState(candidate.title ?? '');
  const [contentDraft, setContentDraft] = useState(candidate.content ?? '');
  const [questionDraft, setQuestionDraft] = useState(candidate.question ?? '');
  const [leadDraft, setLeadDraft] = useState(candidate.lead ?? '');
  const [itemsDraft, setItemsDraft] = useState((candidate.items ?? []).join('\n'));
  const [noteDraft, setNoteDraft] = useState(candidate.note ?? '');

  useEffect(() => {
    setTitleDraft(candidate.title ?? '');
    setContentDraft(candidate.content ?? '');
    setQuestionDraft(candidate.question ?? '');
    setLeadDraft(candidate.lead ?? '');
    setItemsDraft((candidate.items ?? []).join('\n'));
    setNoteDraft(candidate.note ?? '');
  }, [candidate.id, editing]);

  const safeUpdate = useCallback(
    (patch: Partial<MemoryCandidate>) => {
      void onUpdate(candidate.id, patch).catch(onError);
    },
    [candidate.id, onUpdate, onError],
  );

  const saveEdit = useCallback(
    async (rethrow = false) => {
      try {
        if (candidate.kind === 'fact') {
          await onUpdate(candidate.id, {
            title: titleDraft.trim() || candidate.title,
            content: contentDraft.trim() || candidate.content,
          });
        } else {
          await onUpdate(candidate.id, {
            question: questionDraft.trim() || candidate.question,
            lead: leadDraft.trim(),
            items: itemsDraft
              .split('\n')
              .map((s) => s.trim())
              .filter(Boolean),
            note: noteDraft.trim(),
          });
        }
        onToggleEdit(candidate.id);
      } catch (err) {
        if (rethrow) throw err;
        onError(err);
      }
    },
    [candidate, titleDraft, contentDraft, questionDraft, leadDraft, itemsDraft, noteDraft, onUpdate, onToggleEdit, onError],
  );

  useEffect(() => {
    if (!editing || !registerFlush) return;
    registerFlush(() => saveEdit(true));
    return () => registerFlush(null);
  }, [editing, registerFlush, saveEdit]);

  return (
    <article
      className={[
        'mtg-mem-card',
        candidate.kind === 'question' ? 'is-question' : 'is-fact',
        isPending && checked && 'is-selected',
        isCommitted && 'is-committed',
        isDismissed && 'is-dismissed',
        candidate.conflictWarning && 'has-conflict',
      ]
        .filter(Boolean)
        .join(' ')}
    >
      <div className="mtg-mem-card__head">
        <div className="mtg-mem-card__left">
          {isPending && <Checkbox checked={checked} onChange={(e) => onToggleCheck(candidate.id, e.target.checked)} />}
          {candidate.kind === 'fact' ? (
            isPending ? (
              <Select
                size="small"
                variant="borderless"
                className="mtg-slug-select"
                value={candidate.targetSlug ?? 'facts-and-metrics'}
                onChange={(v) => safeUpdate({ targetSlug: v })}
                popupMatchSelectWidth={false}
                options={SLUG_OPTIONS.map((o) => ({ value: o.value, label: o.short }))}
              />
            ) : (
              <span className="mtg-dim-badge">{SLUG_LABEL_MAP[candidate.targetSlug ?? 'facts-and-metrics']}</span>
            )
          ) : (
            <span className={`mtg-q-tag ${TAG_META[candidate.tag ?? 'frequent'].cls}`}>
              <RiQuestionLine size={11} />
              {TAG_META[candidate.tag ?? 'frequent'].label}
              {candidate.badge ? ` · ${candidate.badge}` : ''}
            </span>
          )}
        </div>

        <div className="mtg-mem-card__right">
          {typeof candidate.quoteStartMs === 'number' && (
            <button
              type="button"
              className="mtg-ts-pill mtg-num"
              disabled={!hasAudio}
              title={hasAudio ? '点击跳转原声复听' : '原话时间点'}
              onClick={() => onSeek(candidate.quoteStartMs!)}
            >
              {hasAudio && <RiPlayFill size={9} />}
              {formatTs(candidate.quoteStartMs)}
            </button>
          )}

          {isCommitted ? (
            <button
              type="button"
              className="mtg-committed-pill"
              onClick={() => onOpenWiki(candidate.committedWikiId)}
            >
              <RiCheckboxCircleFill size={12} />
              <span>已入库{committedWikiName ? ` · ${committedWikiName}` : ''}</span>
            </button>
          ) : isDismissed ? (
            <button
              type="button"
              className="mtg-link-btn"
              onClick={() => safeUpdate({ status: 'pending' })}
            >
              恢复
            </button>
          ) : (
            <span className="mtg-mem-card__hover-ops">
              <button type="button" className="mtg-link-btn" onClick={() => onToggleEdit(candidate.id)}>
                {editing ? '取消' : '编辑'}
              </button>
              <button
                type="button"
                className="mtg-link-btn mtg-link-btn--muted"
                onClick={() => safeUpdate({ status: 'dismissed' })}
              >
                忽略
              </button>
            </span>
          )}
        </div>
      </div>

      {candidate.conflictWarning && (
        <div className="mtg-conflict-box">
          <RiErrorWarningLine size={13} />
          <div>
            <strong>口径冲突</strong>：{candidate.conflictWarning.reason}
            <div className="mtg-conflict-box__old">现有口径：{candidate.conflictWarning.existingClaim}</div>
          </div>
        </div>
      )}

      {editing ? (
        <div className="mtg-mem-editor">
          {candidate.kind === 'fact' ? (
            <>
              <Input size="small" value={titleDraft} onChange={(e) => setTitleDraft(e.target.value)} placeholder="要点标题" />
              <Input.TextArea
                rows={3}
                value={contentDraft}
                onChange={(e) => setContentDraft(e.target.value)}
                placeholder="精炼事实内容"
              />
            </>
          ) : (
            <>
              <Input size="small" value={questionDraft} onChange={(e) => setQuestionDraft(e.target.value)} placeholder="对方提问或质疑" />
              <Input size="small" value={leadDraft} onChange={(e) => setLeadDraft(e.target.value)} placeholder="推荐开口定调首句" />
              <Input.TextArea
                rows={3}
                value={itemsDraft}
                onChange={(e) => setItemsDraft(e.target.value)}
                placeholder="核心支撑论据（每行一条）"
              />
              <Input size="small" value={noteDraft} onChange={(e) => setNoteDraft(e.target.value)} placeholder="待补材料 / 兜底提醒" />
            </>
          )}
          <div className="mtg-mem-editor__actions">
            <Button size="small" onClick={() => onToggleEdit(candidate.id)}>
              取消
            </Button>
            <Button size="small" type="primary" onClick={() => void saveEdit()}>
              保存修改
            </Button>
          </div>
        </div>
      ) : candidate.kind === 'fact' ? (
        <div className="mtg-mem-card__body">
          <h4>{candidate.title}</h4>
          {candidate.content && <p>{candidate.content}</p>}
        </div>
      ) : (
        <div className="mtg-mem-card__body">
          <h4>{candidate.question}</h4>
          {candidate.lead && <p className="mtg-q-lead">推荐口径：{candidate.lead}</p>}
          {candidate.items && candidate.items.length > 0 && (
            <ul className="mtg-q-items">
              {candidate.items.map((it, i) => (
                <li key={i}>{it}</li>
              ))}
            </ul>
          )}
          {candidate.note && <p className="mtg-q-note">提示：{candidate.note}</p>}
        </div>
      )}

      {candidate.quoteText && <div className="mtg-quote-line">“{candidate.quoteText}”</div>}
    </article>
  );
});
