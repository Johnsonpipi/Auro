import { tr, uiLocale } from '../../electron/i18n';
import { useUiLocale } from '../shared/useUiLocale';
import {
  RiArrowDownLine,
  RiArrowDownSLine,
  RiArrowLeftSLine,
  RiArrowRightSLine,
  RiBookMarkedLine,
  RiBookOpenLine,
  RiChatNewLine,
  RiCheckLine,
  RiCloseLine,
  RiCompass3Line,
  RiDeleteBinLine,
  RiExternalLinkLine,
  RiFileTextLine,
  RiHistoryLine,
  RiInformationLine,
  RiLoader4Line,
  RiLoopLeftLine,
  RiMoreFill,
  RiPlayFill,
  RiShieldCheckLine,
  RiSlideshowLine,
  RiSparkling2Line,
  RiStickyNoteLine,
} from '@remixicon/react';
import {
  App as AntApp,
  Button,
  Drawer,
  Dropdown,
  Input,
  Popconfirm,
  Popover,
  Segmented,
  Space,
  Tooltip,
} from 'antd';
import type { MenuProps } from 'antd';
import type { PDFDocumentProxy } from 'pdfjs-dist';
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
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { useStudioFileDrop } from './studio/useStudioFileDrop';
import { deckTitle, isPdfPath } from '../../electron/deck-match';
import { driftText } from '../../electron/deck-sync';
import { pdfPageFor } from '../../electron/slide-pages';
import type {
  Deck,
  DeckDrift,
  DeckFactCheckItem,
  DeckFactCheckReport,
  DeckScriptWorkspaceView,
  DeckSlide,
  LlmProfileView,
  LlmSettingsView,
  PrepProgress,
  PresentationInfo,
  ScriptStyleSettings,
  SettingsPatch,
  ShortcutBindings,
  SlideCards,
  SlidePriority,
  SlideScriptRevisionMeta,
  SlideTrim,
  SpeakingTone,
  StudioAgentSettingsView,
  StudioAnswerAskPayload,
  StudioChatMessage,
  StudioEditScope,
  StudioGenerateScriptsOptions,
  StudioGenerateScriptsResult,
  StudioHubAttachment,
  StudioMessageAttachment,
  StudioProgress,
  StudioRefTarget,
  StudioScriptRewriteAction,
  StudioSlide,
  TtsSettingsView,
  WikiSummary,
} from '../../electron/types';
import { ApiKeyBanner, describeMissingEngine } from './shared/ApiKeyNotice';
import { DisplayLayoutPicker } from './shared/DisplayLayoutPicker';
import { isChannelModelReady } from './studio/channelModel';
import { api } from '../api';
import { copyTextToClipboard } from '../shared/clipboard';
import { ErrorBoundary } from '../shared/ErrorBoundary';
import { formatShortcutLabel } from '../shared/platform';
import { BriefDialog, briefSummaryText, hasBrief } from './Brief';
import { SlideImage, useSlidesPdf } from './pdf';
import { ProjectIcon } from './projects/ProjectIcon';
import { RehearsalButton } from './Rehearsals';
import { SidebarIcon } from './SidebarIcon';
import { TopbarMiniButton } from './TopbarMiniButton';
import {
  getSession,
  isBoolean,
  oneOf,
  PERSIST_KEYS,
  readLru,
  SESSION_KEYS,
  setSession,
  usePersistedState,
  writeLru,
} from './statePersist';
import { deriveActiveRunHeadline } from './studio/agentTimeline';
import { ClarifyHotkeyContext } from './studio/AgentTurnView';
import { ChatMessageRow } from './studio/ChatMessageRow';
import {
  buildFactCheckFixPrompt,
  countAttentionFactIssues,
  countUrgentFactIssues,
  FactCheckPanel,
} from './studio/FactCheckPanel';
import { ScriptHistoryPanel } from './studio/ScriptHistoryPanel';
import {
  ScriptStoryboardView,
  type ScriptStoryboardHandle,
  type StoryboardSlideExtra,
} from './studio/ScriptStoryboardView';
import { StudioComposer, type StudioComposerHandle } from './studio/StudioComposer';
import { useStudioTheme } from './studio/studioTheme';
import { TimelineMinimap } from './studio/TimelineMinimap';
import { SyncDialog } from './Sync';
import { BudgetControl, type ScriptOps, TimingButton } from './Timing';
import './studio/studio-tokens.css';
import './studio.css';
import './studio/studio-theme.css';
import './shared/chat-shared.css';

const WORKBENCH_WIDTH_STORAGE_KEY = 'auro.studio.workbenchWidth';
const WORKBENCH_DEFAULT_WIDTH = 368;
const WORKBENCH_MIN_WIDTH = 320;
const WORKBENCH_MAX_WIDTH = 560;
const WORKBENCH_MIN_STAGE_WIDTH = 440;
const EMPTY_MESSAGES: StudioChatMessage[] = [];
const EMPTY_SCRIPT_REVISIONS: SlideScriptRevisionMeta[] = [];
const t = (zh: string, en: string) => (uiLocale() === 'en' ? en : zh);

type DeckViewTab = 'script' | 'browse';
type DeckRightTab = 'chat' | 'script-history';

const DECK_VIEW_TABS = ['script', 'browse'] as const satisfies readonly DeckViewTab[];
const DECK_RIGHT_TABS = ['chat', 'script-history'] as const satisfies readonly DeckRightTab[];
const DECK_EDIT_SCOPES = ['active-slide', 'all-slides'] as const satisfies readonly StudioEditScope[];
const isDeckViewTab = oneOf(DECK_VIEW_TABS);
const isDeckRightTab = oneOf(DECK_RIGHT_TABS);
const isDeckEditScope = oneOf(DECK_EDIT_SCOPES);

interface PersistedDeckWorkbenchState {
  viewTab: DeckViewTab;
  rightTab?: DeckRightTab;
}

interface DeckWorkbenchUiSession {
  rightTab: DeckRightTab;
  editScope: StudioEditScope;
}

function isPersistedDeckWorkbenchState(v: unknown): v is PersistedDeckWorkbenchState {
  if (typeof v !== 'object' || v === null) return false;
  const obj = v as PersistedDeckWorkbenchState;
  if (!isDeckViewTab(obj.viewTab)) return false;
  if (obj.rightTab !== undefined && !isDeckRightTab(obj.rightTab)) return false;
  return true;
}

function clampWorkbenchWidth(raw: number, bodyWidth?: number): number {
  const safeRaw = Number.isFinite(raw) ? raw : WORKBENCH_DEFAULT_WIDTH;
  const maxByContainer =
    typeof bodyWidth === 'number' && bodyWidth > 0
      ? Math.max(
          WORKBENCH_MIN_WIDTH,
          Math.min(WORKBENCH_MAX_WIDTH, Math.floor(bodyWidth * 0.48), bodyWidth - WORKBENCH_MIN_STAGE_WIDTH),
        )
      : WORKBENCH_MAX_WIDTH;
  return Math.max(WORKBENCH_MIN_WIDTH, Math.min(maxByContainer, Math.round(safeRaw)));
}

function readSavedWorkbenchWidth(): number {
  try {
    const raw = localStorage.getItem(WORKBENCH_WIDTH_STORAGE_KEY);
    if (raw) {
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed > 0) {
        return clampWorkbenchWidth(parsed);
      }
    }
  } catch {
    /* ignore storage errors */
  }
  return WORKBENCH_DEFAULT_WIDTH;
}

function cleanRpcError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? tr('操作失败'));
  return raw.replace(/^Error invoking remote method '[^']+': (\w*Error: )?/, '');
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

// ── Shared bidirectional IntersectionObserver for PDF thumbnails (recycles off-screen canvases) ──

const PDF_THUMB_MARGIN = '160px 0px';
let sharedPdfThumbObserver: IntersectionObserver | null = null;
const pdfThumbListeners = new Map<Element, (inView: boolean) => void>();

function observePdfThumbVisibility(el: Element, cb: (inView: boolean) => void): () => void {
  if (typeof IntersectionObserver === 'undefined') {
    cb(true);
    return () => {};
  }
  if (!sharedPdfThumbObserver) {
    sharedPdfThumbObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const listener = pdfThumbListeners.get(entry.target);
          if (listener) listener(entry.isIntersecting);
        }
      },
      { rootMargin: PDF_THUMB_MARGIN },
    );
  }
  pdfThumbListeners.set(el, cb);
  sharedPdfThumbObserver.observe(el);
  return () => {
    pdfThumbListeners.delete(el);
    sharedPdfThumbObserver?.unobserve(el);
    if (pdfThumbListeners.size === 0 && sharedPdfThumbObserver) {
      sharedPdfThumbObserver.disconnect();
      sharedPdfThumbObserver = null;
    }
  };
}

const LazyPdfSlideThumb = memo(function LazyPdfSlideThumb({
  pdf,
  page,
  slideIndex,
  title,
  hidden,
  variant,
  active,
}: {
  pdf: PDFDocumentProxy | null;
  page: number | null;
  slideIndex: number;
  title: string;
  hidden: boolean;
  variant: 'row' | 'modal';
  active: boolean;
}) {
  useUiLocale();
  const hostRef = useRef<HTMLDivElement>(null);
  const [inView, setInView] = useState(variant === 'modal');

  useEffect(() => {
    if (variant === 'modal') {
      setInView(true);
      return;
    }
    const node = hostRef.current;
    if (!node) return;
    return observePdfThumbVisibility(node, setInView);
  }, [variant]);

  const mounted = variant === 'modal' || inView || active;
  const renderWidth = variant === 'modal' ? 840 : 220;

  return (
    <div ref={hostRef} className="studio-sb-thumb__viewport deck-wb-pdf-thumb">
      {mounted && pdf && !hidden ? (
        <SlideImage doc={pdf} page={page} width={renderWidth} fluid label="" />
      ) : (
        <div className="studio-sb-thumb__fallback" aria-hidden="true">
          <span className="studio-sb-thumb__fallback-ch">
            {hidden ? tr('隐藏页') : `P${String(slideIndex + 1).padStart(2, '0')}`}
          </span>
          <strong className="studio-sb-thumb__fallback-title">
            {title || tr('第 {0} 页', slideIndex + 1)}
          </strong>
        </div>
      )}
    </div>
  );
});

// ── Deck Script State Subscription Hook ──────────────────────────────────────

function useDeckScriptState(
  deckId: string,
  onFocusSlide: (slideIndex: number) => void,
): DeckScriptWorkspaceView | null {
  const [scriptState, setScriptState] = useState<DeckScriptWorkspaceView | null>(null);
  const fetchSeqRef = useRef(0);
  const onFocusRef = useRef(onFocusSlide);
  onFocusRef.current = onFocusSlide;

  useEffect(() => {
    let cancelled = false;
    let pushedDuringFetch = false;
    let pendingTurn: { hasValue: boolean; message: StudioChatMessage | null } = {
      hasValue: false,
      message: null,
    };
    let turnRafId: number | null = null;
    let rafTurnPayload: { hasValue: boolean; message: StudioChatMessage | null } = {
      hasValue: false,
      message: null,
    };
    const cancelTurnRaf = () => {
      if (turnRafId !== null) {
        window.cancelAnimationFrame(turnRafId);
        turnRafId = null;
      }
      rafTurnPayload = { hasValue: false, message: null };
    };
    const applyTurnMessage = (msg: StudioChatMessage | null) => {
      pendingTurn = { hasValue: true, message: msg };
      setScriptState((prev) => {
        if (!prev) return prev;
        pendingTurn = { hasValue: false, message: null };
        if (prev.activeTurn === msg) return prev;
        return {
          ...prev,
          activeTurn: msg,
          running: msg ? true : prev.running,
        };
      });
    };
    const seq = ++fetchSeqRef.current;
    setScriptState(null);

    const offState =
      typeof api.onPrepScriptState === 'function'
        ? api.onPrepScriptState((next) => {
            if (cancelled) return;
            if (next.deckId && next.deckId !== deckId) return;
            pushedDuringFetch = true;
            cancelTurnRaf();
            pendingTurn = { hasValue: false, message: null };
            setScriptState(next);
          })
        : () => {};

    const offTurn =
      typeof api.onPrepScriptTurn === 'function'
        ? api.onPrepScriptTurn((payload) => {
            if (cancelled || payload.deckId !== deckId) return;
            if (payload.message === null) {
              cancelTurnRaf();
              applyTurnMessage(null);
              return;
            }
            pendingTurn = { hasValue: true, message: payload.message };
            rafTurnPayload = { hasValue: true, message: payload.message };
            if (turnRafId === null) {
              turnRafId = window.requestAnimationFrame(() => {
                turnRafId = null;
                if (cancelled || !rafTurnPayload.hasValue) return;
                const latest = rafTurnPayload.message;
                rafTurnPayload = { hasValue: false, message: null };
                applyTurnMessage(latest);
              });
            }
          })
        : () => {};

    const offFocus =
      typeof api.onPrepFocusSlide === 'function'
        ? api.onPrepFocusSlide((payload) => {
            if (cancelled || payload.deckId !== deckId) return;
            onFocusRef.current(payload.slideIndex);
          })
        : () => {};

    if (typeof api.prepGetScriptState === 'function') {
      void api
        .prepGetScriptState()
        .then((initial) => {
          if (cancelled || fetchSeqRef.current !== seq || pushedDuringFetch) return;
          if (!initial.deckId || initial.deckId === deckId) {
            const buffered = pendingTurn.hasValue ? pendingTurn.message : undefined;
            pendingTurn = { hasValue: false, message: null };
            if (buffered !== undefined) {
              const alreadyCommitted =
                buffered !== null && initial.messages.some((m) => m.id === buffered.id);
              setScriptState(
                alreadyCommitted
                  ? initial
                  : {
                      ...initial,
                      activeTurn: buffered,
                      running: buffered ? true : initial.running,
                    },
              );
            } else {
              setScriptState(initial);
            }
          }
        })
        .catch(() => {});
    }

    return () => {
      cancelled = true;
      cancelTurnRaf();
      offState();
      offTurn();
      offFocus();
    };
  }, [deckId]);

  return scriptState;
}

// ── Public Interface ─────────────────────────────────────────────────────────

export interface DeckWorkbenchHandle {
  flushDirtyScripts(): Promise<void>;
}

export interface DeckWorkbenchPageProps {
  deck: Deck;
  selected: DeckSlide;
  pptSlide: number | null;
  showing: boolean;
  inShow: boolean;
  stageActive?: boolean;
  running: boolean;
  progress: PrepProgress | null;
  scripts: ScriptOps;
  hasKey: boolean;
  studioHasKey: boolean;
  open?: PresentationInfo;
  drift: DeckDrift | null;
  wikis: WikiSummary[];
  llmModel?: string;
  llmSettings?: LlmSettingsView;
  llmProfiles?: LlmProfileView[];
  activeLlmProfileId?: string;
  studioAgent?: StudioAgentSettingsView;
  speechRate: number;
  speakingTone: SpeakingTone;
  scriptStyle?: ScriptStyleSettings;
  ttsSettings?: TtsSettingsView;
  shortcuts?: ShortcutBindings;
  sidebarCollapsed: boolean;
  onCollapseMini?(): void;
  onSelectSlide(slideIndexOneBased: number): void;
  onStartShow(sourcePath: string, from?: number, player?: 'stage' | 'powerpoint'): void;
  onGenerateAll(): void;
  onDeleteDeck(deck: { id: string; name: string }): void;
  onRedesignPptx?(sourcePath: string): void;
  onOpenSettings(): void;
  onOpenEngineSettings(preferredTab?: 'agent' | 'ai'): void;
  onOpenStyleSettings(): void;
  onOpenTtsSettings?(): void;
  onOpenInStudio?(studioId: string): void;
  onRefreshLists(): void;
  onEditingChange?(editing: boolean): void;
}

export const DeckWorkbenchPage = memo(
  forwardRef<DeckWorkbenchHandle, DeckWorkbenchPageProps>(function DeckWorkbenchPage(
    {
      deck,
      selected,
      pptSlide,
      showing,
      inShow,
      stageActive = false,
      running: prepRunning,
      progress: prepProgress,
      scripts,
      hasKey,
      studioHasKey,
      open,
      drift,
      wikis,
      llmModel,
      llmSettings,
      llmProfiles,
      activeLlmProfileId,
      studioAgent,
      speechRate,
      speakingTone,
      scriptStyle,
      ttsSettings,
      shortcuts,
      sidebarCollapsed,
      onCollapseMini,
      onSelectSlide,
      onStartShow,
      onGenerateAll,
      onDeleteDeck,
      onRedesignPptx,
      onOpenSettings,
      onOpenEngineSettings,
      onOpenStyleSettings,
      onOpenTtsSettings,
      onOpenInStudio,
      onRefreshLists,
      onEditingChange,
    },
    ref,
  ) {
    useUiLocale();
    const { message } = AntApp.useApp();
    const studioTheme = useStudioTheme();
    const isPdf = isPdfPath(deck.sourcePath);
    const pdf = useSlidesPdf(deck.pdfExportedAt ?? deck.pdf?.uploadedAt, deck.id);
    const displayTitle = deckTitle(deck.name);
    const hasTiming = Boolean(deck.timing && deck.timing.talkSec > 0);
    const liveSlideNum = isPdf ? (showing ? pptSlide : null) : pptSlide;
    const liveBadgeLabel = showing ? tr('正在放映') : tr('PPT 当前页');

    const deckSlidesRef = useRef(deck.slides);
    deckSlidesRef.current = deck.slides;

    const handleAgentFocusSlide = useCallback(
      (zeroBasedIdx: number) => {
        const target = deckSlidesRef.current[zeroBasedIdx];
        if (target) onSelectSlide(target.index);
      },
      [onSelectSlide],
    );

    const scriptState = useDeckScriptState(deck.id, handleAgentFocusSlide);
    const chatRunning = Boolean(scriptState?.running);
    const effectiveRunning = prepRunning || chatRunning;
    const canInterject = Boolean(scriptState?.canInterject);

    const activeSlideIdx = useMemo(() => {
      const idx = deck.slides.findIndex((s) => s.index === selected.index);
      return idx >= 0 ? idx : 0;
    }, [deck.slides, selected.index]);
    const activeSlideIdxRef = useRef(activeSlideIdx);
    activeSlideIdxRef.current = activeSlideIdx;

    const liveSlideIdx = useMemo(() => {
      if (liveSlideNum === null) return null;
      const idx = deck.slides.findIndex((s) => s.index === liveSlideNum);
      return idx >= 0 ? idx : null;
    }, [deck.slides, liveSlideNum]);

    // ── Per-deck persisted viewTab ('script' | 'browse') & rightTab ('chat' | 'script-history') ──
    const initialPersisted = useMemo(
      () =>
        readLru<PersistedDeckWorkbenchState>(
          PERSIST_KEYS.deckWorkbenchState,
          deck.id,
          isPersistedDeckWorkbenchState,
        ),
      // Keyed by deck.id at parent mount
      // eslint-disable-next-line react-hooks/exhaustive-deps
      [deck.id],
    );
    const deckUiSessionKey = `${SESSION_KEYS.deckWorkbenchUiPrefix}:${deck.id}`;
    const initialSessionUi = useMemo(
      () => getSession<Partial<DeckWorkbenchUiSession> | null>(deckUiSessionKey, null),
      // eslint-disable-next-line react-hooks/exhaustive-deps
      [deckUiSessionKey],
    );

    const [viewTab, setViewTab] = useState<DeckViewTab>(() =>
      isDeckViewTab(initialPersisted?.viewTab) ? initialPersisted.viewTab : 'script',
    );
    const [rightTab, setRightTab] = useState<DeckRightTab>(() =>
      isDeckRightTab(initialSessionUi?.rightTab)
        ? initialSessionUi.rightTab
        : isDeckRightTab(initialPersisted?.rightTab)
          ? initialPersisted.rightTab
          : 'chat',
    );
    const [editScope, setEditScope] = useState<StudioEditScope>(() =>
      isDeckEditScope(initialSessionUi?.editScope) ? initialSessionUi.editScope : 'active-slide',
    );
    const editScopeRef = useRef(editScope);
    editScopeRef.current = editScope;

    useEffect(() => {
      writeLru<PersistedDeckWorkbenchState>(PERSIST_KEYS.deckWorkbenchState, deck.id, {
        viewTab,
        rightTab,
      });
    }, [deck.id, viewTab, rightTab]);

    useEffect(() => {
      setSession<DeckWorkbenchUiSession>(deckUiSessionKey, { rightTab, editScope });
    }, [deckUiSessionKey, rightTab, editScope]);

    // ── Collapsible & Drag-Resizable Right Workbench (matches StudioPage 1:1) ──
    const [workbenchCollapsed, setWorkbenchCollapsed] = usePersistedState<boolean>(
      PERSIST_KEYS.studioWorkbenchCollapsed,
      false,
      { validate: isBoolean },
    );
    const [workbenchWidth, setWorkbenchWidth] = useState<number>(readSavedWorkbenchWidth);
    const [resizingWorkbench, setResizingWorkbench] = useState(false);
    const workbenchWidthRef = useRef(workbenchWidth);
    workbenchWidthRef.current = workbenchWidth;
    const bodyRef = useRef<HTMLDivElement>(null);
    const workbenchAsideRef = useRef<HTMLElement | null>(null);
    const workbenchResizerRef = useRef<HTMLDivElement>(null);
    const resizeDragRef = useRef<{
      startX: number;
      startWidth: number;
      latestWidth: number;
      bodyWidth: number | undefined;
      pointerId: number;
    } | null>(null);
    const resizeRafRef = useRef<number | null>(null);

    useEffect(() => {
      return () => {
        if (resizeRafRef.current !== null) {
          window.cancelAnimationFrame(resizeRafRef.current);
          resizeRafRef.current = null;
        }
      };
    }, []);

    useEffect(() => {
      const el = bodyRef.current;
      if (!el || typeof ResizeObserver === 'undefined') return;
      const obs = new ResizeObserver((entries) => {
        const w = entries[0]?.contentRect.width;
        if (typeof w === 'number' && w > 0) {
          setWorkbenchWidth((cur) => {
            const clamped = clampWorkbenchWidth(cur, w);
            return clamped === cur ? cur : clamped;
          });
        }
      });
      obs.observe(el);
      return () => obs.disconnect();
    }, []);

    const handleWorkbenchResizePointerDown = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);
      const startWidth = workbenchWidthRef.current;
      resizeDragRef.current = {
        startX: e.clientX,
        startWidth,
        latestWidth: startWidth,
        bodyWidth: bodyRef.current?.clientWidth,
        pointerId: e.pointerId,
      };
      setResizingWorkbench(true);
    }, []);

    const handleWorkbenchResizePointerMove = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
      const drag = resizeDragRef.current;
      if (!drag || drag.pointerId !== e.pointerId) return;
      const nextWidth = clampWorkbenchWidth(drag.startWidth + (drag.startX - e.clientX), drag.bodyWidth);
      if (nextWidth === drag.latestWidth) return;
      drag.latestWidth = nextWidth;
      workbenchWidthRef.current = nextWidth;
      if (resizeRafRef.current === null) {
        resizeRafRef.current = window.requestAnimationFrame(() => {
          resizeRafRef.current = null;
          const active = resizeDragRef.current;
          if (!active) return;
          workbenchAsideRef.current?.style.setProperty('--studio-wb-w', `${active.latestWidth}px`);
          workbenchResizerRef.current?.setAttribute('aria-valuenow', String(active.latestWidth));
        });
      }
    }, []);

    const finishWorkbenchResize = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
      const drag = resizeDragRef.current;
      if (!drag || drag.pointerId !== e.pointerId) return;
      resizeDragRef.current = null;
      if (resizeRafRef.current !== null) {
        window.cancelAnimationFrame(resizeRafRef.current);
        resizeRafRef.current = null;
      }
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
      const finalWidth = drag.latestWidth;
      workbenchWidthRef.current = finalWidth;
      workbenchAsideRef.current?.style.setProperty('--studio-wb-w', `${finalWidth}px`);
      setWorkbenchWidth(finalWidth);
      setResizingWorkbench(false);
      try {
        localStorage.setItem(WORKBENCH_WIDTH_STORAGE_KEY, String(finalWidth));
      } catch {
        /* ignore storage errors */
      }
    }, []);

    const handleResetWorkbenchWidth = useCallback(() => {
      const bodyWidth = bodyRef.current?.clientWidth;
      const next = clampWorkbenchWidth(WORKBENCH_DEFAULT_WIDTH, bodyWidth);
      setWorkbenchWidth(next);
      try {
        localStorage.setItem(WORKBENCH_WIDTH_STORAGE_KEY, String(next));
      } catch {
        /* ignore storage errors */
      }
    }, []);

    // ── Modals & Workbench Drag-Drop State ──
    const [briefOpen, setBriefOpen] = useState(false);
    const [syncOpen, setSyncOpen] = useState(false);
    const [sessionMenuOpen, setSessionMenuOpen] = useState(false);
    const [presentPopOpen, setPresentPopOpen] = useState(false);
    const [factCheckOpen, setFactCheckOpen] = useState(false);

    useEffect(() => {
      if (effectiveRunning) setPresentPopOpen(false);
    }, [effectiveRunning]);
    const [factCheckReport, setFactCheckReport] = useState<DeckFactCheckReport | null>(null);
    const [factCheckLoading, setFactCheckLoading] = useState(false);
    const [factCheckCacheKey, setFactCheckCacheKey] = useState<string | null>(null);
    const factCheckAttemptedKeyRef = useRef<string | null>(null);
    const factCheckSeqRef = useRef(0);
    const urgentFactIssues = countUrgentFactIssues(factCheckReport);
    const attentionFactIssues = countAttentionFactIssues(factCheckReport);
    const factCheckClean = Boolean(
      factCheckReport && factCheckReport.summary.total > 0 && attentionFactIssues === 0,
    );
    const mountedRef = useRef(true);
    useEffect(() => {
      mountedRef.current = true;
      return () => { mountedRef.current = false; };
    }, []);

    // ── Storyboard & Composer Refs ──
    const storyboardHandleRef = useRef<ScriptStoryboardHandle>(null);
    const composerHandleRef = useRef<StudioComposerHandle>(null);
    const streamRef = useRef<HTMLDivElement>(null);
    const chatEndRef = useRef<HTMLDivElement>(null);
    const stickToBottomRef = useRef(true);
    const isAtBottomRef = useRef(true);
    const programmaticScrollRef = useRef(false);
    const programmaticScrollGenRef = useRef(0);
    const programmaticScrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const autoScrollRafRef = useRef<number | null>(null);
    const programmaticClearRafRef = useRef<number | null>(null);
    const [isAtBottom, setIsAtBottom] = useState(true);

    const flushDirtyScripts = useCallback(async () => {
      await storyboardHandleRef.current?.flushDirtyScripts();
    }, []);

    useImperativeHandle(
      ref,
      () => ({
        flushDirtyScripts,
      }),
      [flushDirtyScripts],
    );

    const cancelAutoScrollRaf = useCallback(() => {
      if (autoScrollRafRef.current !== null) {
        cancelAnimationFrame(autoScrollRafRef.current);
        autoScrollRafRef.current = null;
      }
      if (programmaticClearRafRef.current !== null) {
        cancelAnimationFrame(programmaticClearRafRef.current);
        programmaticClearRafRef.current = null;
      }
    }, []);

    useEffect(
      () => () => {
        cancelAutoScrollRaf();
        if (programmaticScrollTimerRef.current) {
          clearTimeout(programmaticScrollTimerRef.current);
          programmaticScrollTimerRef.current = null;
        }
      },
      [cancelAutoScrollRaf],
    );

    const scrollChatToBottom = useCallback(
      (behavior: ScrollBehavior = 'auto') => {
        cancelAutoScrollRaf();
        const el = streamRef.current;
        if (!el) return;
        stickToBottomRef.current = true;
        if (!isAtBottomRef.current) {
          isAtBottomRef.current = true;
          setIsAtBottom(true);
        }
        const gen = ++programmaticScrollGenRef.current;
        programmaticScrollRef.current = true;
        el.scrollTo({ top: el.scrollHeight, behavior });
        if (programmaticScrollTimerRef.current) clearTimeout(programmaticScrollTimerRef.current);
        programmaticScrollTimerRef.current = setTimeout(
          () => {
            if (programmaticScrollGenRef.current === gen) {
              programmaticScrollRef.current = false;
            }
            programmaticScrollTimerRef.current = null;
          },
          behavior === 'smooth' ? 320 : 60,
        );
      },
      [cancelAutoScrollRaf],
    );

    // ── Stop State Machine (mirrors StudioPage) ──
    const [stopPhase, setStopPhase] = useState<'idle' | 'pending' | 'timedOut' | 'landed'>('idle');
    const stopPhaseRef = useRef(stopPhase);
    stopPhaseRef.current = stopPhase;
    const stopPendingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const stopLandedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const prevRunningRef = useRef(effectiveRunning);

    useEffect(() => {
      const wasRunning = prevRunningRef.current;
      prevRunningRef.current = effectiveRunning;
      if (effectiveRunning) {
        if (stopLandedTimerRef.current) {
          clearTimeout(stopLandedTimerRef.current);
          stopLandedTimerRef.current = null;
        }
        if (stopPhaseRef.current === 'landed') setStopPhase('idle');
        return;
      }
      if (wasRunning && !effectiveRunning) {
        if (stopPendingTimerRef.current) {
          clearTimeout(stopPendingTimerRef.current);
          stopPendingTimerRef.current = null;
        }
        if (stopPhaseRef.current === 'pending' || stopPhaseRef.current === 'timedOut') {
          setStopPhase('landed');
          if (stopLandedTimerRef.current) clearTimeout(stopLandedTimerRef.current);
          stopLandedTimerRef.current = setTimeout(() => {
            stopLandedTimerRef.current = null;
            setStopPhase('idle');
          }, 500);
        } else {
          setStopPhase('idle');
        }
      }
    }, [effectiveRunning]);

    useEffect(
      () => () => {
        if (stopPendingTimerRef.current) clearTimeout(stopPendingTimerRef.current);
        if (stopLandedTimerRef.current) clearTimeout(stopLandedTimerRef.current);
      },
      [],
    );

    const requestStop = useCallback(() => {
      if (!effectiveRunning || stopPhaseRef.current === 'pending') return;
      setStopPhase('pending');
      if (stopPendingTimerRef.current) clearTimeout(stopPendingTimerRef.current);
      stopPendingTimerRef.current = setTimeout(() => {
        stopPendingTimerRef.current = null;
        if (stopPhaseRef.current === 'pending') setStopPhase('timedOut');
      }, 10000);
      if (chatRunning) {
        void api.prepStopScriptChat().catch(() => {});
      }
      if (prepRunning) {
        void api.stop().catch(() => {});
      }
    }, [effectiveRunning, chatRunning, prepRunning]);

    // Escape stops active generation/chat when no modal/drawer/popover/Stage is open
    useEffect(() => {
      if (!effectiveRunning || stageActive) return;
      const onEscStop = (e: globalThis.KeyboardEvent) => {
        if (e.key !== 'Escape' || e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
        if (
          document.querySelector(
            '.ant-modal-wrap:not([style*="display: none"]), .ant-drawer-open, .ant-popover:not(.ant-popover-hidden), .ant-dropdown:not(.ant-dropdown-hidden), .tpl-modal-backdrop, .settings-modal-backdrop, .wk-ed-sheet-backdrop',
          )
        ) {
          return;
        }
        const target = e.target as HTMLElement | null;
        if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) {
          return;
        }
        e.preventDefault();
        requestStop();
      };
      window.addEventListener('keydown', onEscStop);
      return () => window.removeEventListener('keydown', onEscStop);
    }, [effectiveRunning, stageActive, requestStop]);

    // ── Chat State & Refs ──
    const [refTarget, setRefTarget] = useState<StudioRefTarget | null>(null);
    const refTargetRef = useRef(refTarget);
    refTargetRef.current = refTarget;
    const [editingMessageId, setEditingMessageId] = useState<string | null>(null);
    const editingMessageIdRef = useRef(editingMessageId);
    editingMessageIdRef.current = editingMessageId;
    const [editingMessageAttachments, setEditingMessageAttachments] = useState<StudioMessageAttachment[] | null>(
      null,
    );
    const editingMessageAttachmentsRef = useRef(editingMessageAttachments);
    editingMessageAttachmentsRef.current = editingMessageAttachments;
    const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
    const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const sendingChatRef = useRef(false);
    const interjectingRef = useRef(false);
    const sessionActionBusyRef = useRef(false);
    const undoTurnBusyRef = useRef(false);
    const restoreRevBusyRef = useRef(false);

    useEffect(
      () => () => {
        if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      },
      [],
    );

    const messages = scriptState?.messages ?? EMPTY_MESSAGES;
    const latestMessagesRef = useRef(messages);
    latestMessagesRef.current = messages;
    const sessions = scriptState?.sessions ?? [];
    const activeSessionId = scriptState?.activeSessionId;
    const visibleActiveTurn = scriptState?.activeTurn ?? null;

    const { renderedMessages, lastAskMsgId, lastAssistantId } = useMemo(() => {
      let assistantId: string | null = null;
      for (const m of messages) {
        if (m.role === 'assistant') assistantId = m.id;
      }
      const combined = visibleActiveTurn
        ? messages.some((m) => m.id === visibleActiveTurn.id)
          ? messages.map((m) => (m.id === visibleActiveTurn.id ? visibleActiveTurn : m))
          : [...messages, visibleActiveTurn]
        : messages;
      if (visibleActiveTurn?.role === 'assistant') assistantId = visibleActiveTurn.id;

      const latestMsg = combined.length > 0 ? combined[combined.length - 1] : undefined;
      const askId =
        latestMsg &&
        latestMsg.role === 'assistant' &&
        (latestMsg.steps ?? []).some((s) => s.kind === 'ask' && !s.answered && !s.skipped)
          ? latestMsg.id
          : null;
      return {
        renderedMessages: combined,
        lastAskMsgId: askId,
        lastAssistantId: assistantId,
      };
    }, [messages, visibleActiveTurn]);

    // Auto-scroll when new messages or streaming chunks arrive ONLY while pinned to bottom (rAF-batched)
    useEffect(() => {
      if (rightTab !== 'chat' || workbenchCollapsed || !stickToBottomRef.current) return;
      if (autoScrollRafRef.current !== null) cancelAnimationFrame(autoScrollRafRef.current);
      autoScrollRafRef.current = requestAnimationFrame(() => {
        autoScrollRafRef.current = null;
        if (!stickToBottomRef.current) return;
        const el = streamRef.current;
        if (!el) return;
        const target = el.scrollHeight - el.clientHeight;
        if (target - el.scrollTop <= 1) return;
        const gen = ++programmaticScrollGenRef.current;
        programmaticScrollRef.current = true;
        el.scrollTop = target;
        if (programmaticClearRafRef.current !== null) {
          cancelAnimationFrame(programmaticClearRafRef.current);
        }
        programmaticClearRafRef.current = requestAnimationFrame(() => {
          programmaticClearRafRef.current = null;
          if (programmaticScrollGenRef.current === gen) {
            programmaticScrollRef.current = false;
          }
        });
      });
    }, [renderedMessages.length, visibleActiveTurn, rightTab, workbenchCollapsed]);

    // ── Adapted Slides & Extras for Shared Studio Components ──
    const adaptedSlides = useMemo<StudioSlide[]>(() => {
      return deck.slides.map((ds) => ({
        id: ds.id || `ds-idx-${ds.index}`,
        layoutId: ds.light ? 'chapter' : 'external',
        chapter: '',
        title: ds.title || tr('第 {0} 页', ds.index),
        conclusion: '',
        skip: Boolean(ds.hidden),
        status: ds.status,
        error: ds.error,
        sectionHtml: '',
        cards: ds.cards,
        cardsEdited: ds.edited,
        cardsStale: false,
        budgetSec: deck.timing?.slides[ds.index]?.budgetSec ?? 60,
      }));
    }, [uiLocale(), deck.slides, deck.timing]);

    const slideExtras = useMemo<StoryboardSlideExtra[]>(() => {
      return deck.slides.map((ds) => ({
        notes: ds.notes,
        trim: ds.trim,
        budgetLocked: Boolean(deck.timing?.slides[ds.index]?.locked),
        generating: ds.status === 'generating',
        error: ds.status === 'error' ? ds.error : undefined,
      }));
    }, [deck.slides, deck.timing]);

    const currentAdaptedSlide = adaptedSlides[activeSlideIdx] ?? null;
    const currentSlideId = currentAdaptedSlide?.id ?? null;
    const currentSlideIdRef = useRef(currentSlideId);
    currentSlideIdRef.current = currentSlideId;
    const currentScriptRevisions =
      (currentSlideId ? scriptState?.scriptRevisions?.[currentSlideId] : undefined) ??
      EMPTY_SCRIPT_REVISIONS;

    const { scriptReadyCount, missingScriptSlideNumbers, slideIds } = useMemo(() => {
      let ready = 0;
      const missing: number[] = [];
      const ids: string[] = [];
      adaptedSlides.forEach((s, idx) => {
        ids.push(s.id);
        if (s.skip) return;
        if (s.cards?.verbatim.script?.trim()) ready += 1;
        else missing.push(idx + 1);
      });
      return { scriptReadyCount: ready, missingScriptSlideNumbers: missing, slideIds: ids };
    }, [adaptedSlides]);

    const storyboardProgress = useMemo<StudioProgress | null>(() => {
      if (prepRunning && prepProgress) {
        const label =
          prepProgress.stage === 'reading'
            ? tr('正在读取演示文稿页面…')
            : prepProgress.stage === 'exporting'
              ? tr('正在导出幻灯片画面…')
              : prepProgress.stage === 'uploading'
                ? tr('正在上传页面画面…')
                : prepProgress.total > 0
                  ? tr('正在逐页生成口播稿（{0} / {1}）…', prepProgress.done, prepProgress.total)
                  : tr('正在生成口播稿…');
        return { stage: 'scripts', label, done: prepProgress.done, total: prepProgress.total };
      }
      if (chatRunning && scriptState?.progress) {
        return {
          stage: 'scripts',
          label: scriptState.progress.text || tr('讲稿助手正在处理…'),
          done: scriptState.progress.done ?? 0,
          total: scriptState.progress.total ?? 0,
        };
      }
      return null;
    }, [uiLocale(), prepRunning, prepProgress, chatRunning, scriptState?.progress]);

    const activeShortStatus = useMemo(
      () => deriveActiveRunHeadline(visibleActiveTurn, storyboardProgress),
      [uiLocale(), visibleActiveTurn, storyboardProgress],
    );

    // ── Guard Helpers ──
    const scriptHasKey = useMemo(
      () =>
        isChannelModelReady('script', {
          studioAgent,
          llmSettings,
          llmModel,
          llmProfiles,
          activeLlmProfileId,
          fallbackHasKey: studioHasKey,
        }),
      [studioAgent, llmSettings, llmModel, llmProfiles, activeLlmProfileId, studioHasKey],
    );

    const openScriptChannelSettings = useCallback(() => {
      const missing = describeMissingEngine(studioAgent, {
        channel: 'script',
        llmProfiles,
        activeLlmProfileId,
      });
      onOpenEngineSettings(missing.isCli ? 'agent' : 'ai');
    }, [studioAgent, llmProfiles, activeLlmProfileId, onOpenEngineSettings]);

    const guardScriptKey = useCallback(() => {
      if (scriptHasKey) return true;
      const missing = describeMissingEngine(studioAgent, {
        channel: 'script',
        llmProfiles,
        activeLlmProfileId,
      });
      message.warning(missing.toastText);
      onOpenEngineSettings(missing.isCli ? 'agent' : 'ai');
      return false;
    }, [scriptHasKey, message, studioAgent, llmProfiles, activeLlmProfileId, onOpenEngineSettings]);

    // ── Storyboard Callbacks ──
    const handleSelectSlideByZeroBased = useCallback(
      (zeroIdx: number) => {
        const s = deckSlidesRef.current[zeroIdx];
        if (s) onSelectSlide(s.index);
      },
      [onSelectSlide],
    );

    const handleSaveCards = useCallback(
      async (zeroIdx: number, cards: SlideCards, opts?: { silent?: boolean }): Promise<boolean> => {
        const target = deckSlidesRef.current[zeroIdx];
        if (!target) return false;
        try {
          await api.updateCards(target.index, cards, deck.id);
          if (!opts?.silent) message.success(tr('P{0} 讲稿已保存', target.index));
          return true;
        } catch (err) {
          message.error(cleanRpcError(err));
          return false;
        }
      },
      [deck.id, message],
    );

    const handleDismissStale = useCallback(async () => {}, []);

    const handleUpdateBudget = useCallback(
      async (zeroIdx: number, budgetSec: number) => {
        const target = deckSlidesRef.current[zeroIdx];
        if (!target) return;
        try {
          await api.setBudget(target.index, budgetSec, deck.id);
        } catch (err) {
          message.error(cleanRpcError(err));
        }
      },
      [deck.id, message],
    );

    const handleUnlockBudget = useCallback(
      async (zeroIdx: number) => {
        const target = deckSlidesRef.current[zeroIdx];
        if (!target) return;
        try {
          await api.setBudget(target.index, null, deck.id);
        } catch (err) {
          message.error(cleanRpcError(err));
        }
      },
      [deck.id, message],
    );

    const handleChangeTrim = useCallback(
      async (zeroIdx: number, trim: SlideTrim) => {
        const target = deckSlidesRef.current[zeroIdx];
        if (!target) return;
        try {
          await api.setTrim(target.index, trim, deck.id);
        } catch (err) {
          message.error(cleanRpcError(err));
        }
      },
      [deck.id, message],
    );

    const handleRewriteSlideCards = useCallback(
      async (zeroIdx: number, action: StudioScriptRewriteAction, instruction?: string): Promise<boolean> => {
        if (!guardScriptKey()) return false;
        setRightTab('chat');
        try {
          await flushDirtyScripts();
          return await api.prepRewriteSlideCards(zeroIdx, action, instruction);
        } catch (err) {
          message.error(cleanRpcError(err));
          return false;
        }
      },
      [guardScriptKey, flushDirtyScripts, message],
    );

    const handleRetrySlide = useCallback(
      async (zeroIdx: number) => {
        await handleRewriteSlideCards(zeroIdx, 'align');
      },
      [handleRewriteSlideCards],
    );

    const handleRestoreScriptRevision = useCallback(
      async (slideId: string, revId: string): Promise<boolean> => {
        if (restoreRevBusyRef.current) return false;
        restoreRevBusyRef.current = true;
        try {
          return await api.prepRestoreScriptRevision(slideId, revId);
        } catch (err) {
          if (mountedRef.current) message.error(cleanRpcError(err));
          return false;
        } finally {
          restoreRevBusyRef.current = false;
        }
      },
      [message],
    );

    const handleRestoreCurrentScriptRevision = useCallback(
      (revId: string) => {
        const sid = currentSlideIdRef.current;
        return sid ? handleRestoreScriptRevision(sid, revId) : Promise.resolve(false);
      },
      [handleRestoreScriptRevision],
    );

    const handleRebalanceScripts = useCallback(
      async (nextTalkSec: number, rewriteStale: boolean) => {
        if (rewriteStale && !guardScriptKey()) return;
        try {
          await flushDirtyScripts();
          await api.setTiming(nextTalkSec, deck.timing?.qaSec ?? 0);
          if (rewriteStale) {
            await api.rewriteScripts();
          }
        } catch (err) {
          message.error(cleanRpcError(err));
        }
      },
      [deck.timing?.qaSec, guardScriptKey, flushDirtyScripts, message],
    );

    const handleGenerateDeckScripts = useCallback(
      async (opts?: StudioGenerateScriptsOptions): Promise<StudioGenerateScriptsResult> => {
        if (!guardScriptKey()) return { generated: 0, skippedEdited: 0 };
        setRightTab('chat');
        try {
          await flushDirtyScripts();
          return await api.prepGenerateDeckScripts(opts);
        } catch (err) {
          message.error(cleanRpcError(err));
          return { generated: 0, skippedEdited: 0 };
        }
      },
      [guardScriptKey, flushDirtyScripts, message],
    );

    const handleChangeSpeakingStyle = useCallback(
      async (patch: SettingsPatch) => {
        try {
          await api.updateSettings(patch);
        } catch (err) {
          message.error(cleanRpcError(err));
        }
      },
      [message],
    );

    const handleBringSlideToChat = useCallback(
      (zeroIdx: number, freshScript?: string) => {
        const ds = deckSlidesRef.current[zeroIdx];
        if (!ds) return;
        onSelectSlide(ds.index);
        const pad = String(zeroIdx + 1).padStart(2, '0');
        const rawScript = (freshScript ?? ds.cards?.verbatim.script ?? '')
          .replace(/\*\*/g, '')
          .replace(/\s+/g, ' ')
          .trim();
        const snippet = rawScript
          ? rawScript.length > 90
            ? `${rawScript.slice(0, 90)}…`
            : rawScript
          : ds.title || '';
        setRefTarget({
          slideIndex: zeroIdx,
          slideId: ds.id || `ds-idx-${ds.index}`,
          label: tr('P{0} 讲稿 · {1}', pad, ds.title || tr('第 {0} 页', zeroIdx + 1)),
          snippet,
        });
        setWorkbenchCollapsed(false);
        setRightTab('chat');
        setTimeout(() => {
          composerHandleRef.current?.focus();
        }, 40);
      },
      [onSelectSlide, setWorkbenchCollapsed],
    );

    const renderSlideThumb = useCallback(
      (slideIndex: number, opts: { variant: 'row' | 'modal'; active: boolean }) => {
        const ds = deckSlidesRef.current[slideIndex];
        if (!ds) return null;
        return (
          <LazyPdfSlideThumb
            pdf={pdf}
            page={pdfPageFor(deckSlidesRef.current, ds)}
            slideIndex={slideIndex}
            title={ds.title}
            hidden={ds.hidden}
            variant={opts.variant}
            active={opts.active}
          />
        );
      },
      [pdf],
    );

    // ── Script Chat Callbacks ──
    const handleSendChat = useCallback(
      async (
        promptText: string,
        extra?: {
          fromComposer?: boolean;
          attachments?: StudioHubAttachment[];
          messageAttachments?: StudioMessageAttachment[];
          refTarget?: StudioRefTarget;
          editScope?: StudioEditScope;
          truncateFromMessageId?: string;
          answerAsk?: StudioAnswerAskPayload;
        },
      ): Promise<boolean> => {
        const text = promptText.trim();
        const attachments = extra?.attachments ?? [];
        const hasAttachments = attachments.length > 0;
        if ((!text && !hasAttachments) || effectiveRunning || sendingChatRef.current) return false;
        if (!guardScriptKey()) return false;

        sendingChatRef.current = true;
        const usingComposer = Boolean(extra?.fromComposer);
        const prevRef = refTargetRef.current;
        const prevEditId = editingMessageIdRef.current;
        const prevEditAtts = editingMessageAttachmentsRef.current;
        const prevScope = editScopeRef.current;
        const ref = usingComposer ? prevRef ?? undefined : extra?.refTarget;
        const scopeToUse = usingComposer ? (ref ? 'active-slide' : prevScope) : extra?.editScope;
        const truncateFromMessageId = usingComposer
          ? prevEditId ?? undefined
          : extra?.truncateFromMessageId;
        const carriedMessageAttachments =
          extra?.messageAttachments ??
          (usingComposer && prevEditId ? prevEditAtts ?? undefined : undefined);

        if (usingComposer) {
          setRefTarget(null);
          setEditingMessageId(null);
          setEditingMessageAttachments(null);
          if (prevScope !== 'active-slide') setEditScope('active-slide');
        }

        try {
          await flushDirtyScripts();
          setWorkbenchCollapsed(false);
          setRightTab('chat');
          scrollChatToBottom('smooth');
          await api.prepSendScriptChat({
            prompt: text,
            refTarget: ref,
            ...(hasAttachments ? { attachments } : {}),
            ...(carriedMessageAttachments?.length
              ? { messageAttachments: carriedMessageAttachments }
              : {}),
            ...(scopeToUse ? { editScope: scopeToUse } : {}),
            activeSlideIndex: activeSlideIdxRef.current,
            truncateFromMessageId,
            answerAsk: extra?.answerAsk,
          });
          return true;
        } catch (err) {
          if (usingComposer) {
            setRefTarget(prevRef);
            setEditingMessageId(prevEditId);
            setEditingMessageAttachments(prevEditAtts);
            setEditScope(prevScope);
          }
          message.error(cleanRpcError(err));
          return false;
        } finally {
          sendingChatRef.current = false;
        }
      },
      [effectiveRunning, guardScriptKey, flushDirtyScripts, setWorkbenchCollapsed, scrollChatToBottom, message],
    );

    const handleComposerSend = useCallback(
      (text: string, attachments?: StudioHubAttachment[]) =>
        handleSendChat(text, { fromComposer: true, attachments }),
      [handleSendChat],
    );

    const handleInterject = useCallback(
      async (promptText: string): Promise<boolean> => {
        const text = promptText.trim();
        if (!text || !effectiveRunning || !canInterject || interjectingRef.current) return false;
        interjectingRef.current = true;
        const prevRef = refTargetRef.current;
        setRefTarget(null);
        scrollChatToBottom('smooth');
        try {
          await api.prepInterjectScriptChat({
            text,
            refTarget: prevRef ?? undefined,
            activeSlideIndex: activeSlideIdxRef.current,
            editScope: editScopeRef.current,
          });
          return true;
        } catch (err) {
          setRefTarget(prevRef);
          message.error(cleanRpcError(err));
          return false;
        } finally {
          interjectingRef.current = false;
        }
      },
      [effectiveRunning, canInterject, scrollChatToBottom, message],
    );

    const handleNewSession = useCallback(async () => {
      if (effectiveRunning || sessionActionBusyRef.current) return;
      sessionActionBusyRef.current = true;
      setSessionMenuOpen(false);
      try {
        await api.prepNewScriptSession();
        if (!mountedRef.current) return;
        setEditingMessageId(null);
        setEditingMessageAttachments(null);
        setRefTarget(null);
        composerHandleRef.current?.focus();
      } catch (err) {
        if (mountedRef.current) message.error(cleanRpcError(err));
      } finally {
        sessionActionBusyRef.current = false;
      }
    }, [effectiveRunning, message]);

    const handleSwitchSession = useCallback(
      async (sessionId: string) => {
        if (effectiveRunning || sessionActionBusyRef.current) return;
        sessionActionBusyRef.current = true;
        setSessionMenuOpen(false);
        try {
          await api.prepSwitchScriptSession(sessionId);
          if (!mountedRef.current) return;
          setEditingMessageId(null);
          setEditingMessageAttachments(null);
          setRefTarget(null);
          setEditScope('active-slide');
          scrollChatToBottom('auto');
        } catch (err) {
          if (mountedRef.current) message.error(cleanRpcError(err));
        } finally {
          sessionActionBusyRef.current = false;
        }
      },
      [effectiveRunning, message, scrollChatToBottom],
    );

    const handleDeleteSession = useCallback(
      async (sessionId: string) => {
        if (effectiveRunning || sessionActionBusyRef.current) return;
        sessionActionBusyRef.current = true;
        try {
          await api.prepDeleteScriptSession(sessionId);
          if (!mountedRef.current) return;
          setEditingMessageId(null);
          setEditingMessageAttachments(null);
        } catch (err) {
          if (mountedRef.current) message.error(cleanRpcError(err));
        } finally {
          sessionActionBusyRef.current = false;
        }
      },
      [effectiveRunning, message],
    );

    const handleSlashCommand = useCallback(
      async (cmdId: string) => {
        if (cmdId === 'new') {
          await handleNewSession();
          return true;
        }
        return false;
      },
      [handleNewSession],
    );

    const handleUndoTurn = useCallback(
      async (msgId: string) => {
        if (effectiveRunning || undoTurnBusyRef.current) return;
        undoTurnBusyRef.current = true;
        try {
          await api.prepUndoScriptTurn(msgId);
        } catch (err) {
          if (mountedRef.current) message.error(cleanRpcError(err));
        } finally {
          undoTurnBusyRef.current = false;
        }
      },
      [effectiveRunning, message],
    );

    const handleCopyMessage = useCallback(
      (msgId: string, rawText: string) => {
        const clean = rawText.trim();
        if (!clean) return;
        void copyTextToClipboard(clean)
          .then(() => {
            setCopiedMsgId(msgId);
            if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
            copyTimerRef.current = setTimeout(() => {
              setCopiedMsgId((prev) => (prev === msgId ? null : prev));
              copyTimerRef.current = null;
            }, 1800);
          })
          .catch(() => {
            message.error(tr('复制失败，请手动选中复制'));
          });
      },
      [message],
    );

    const handleEditUserMessage = useCallback(
      (m: StudioChatMessage) => {
        if (effectiveRunning) return;
        setRefTarget(m.refTarget ?? null);
        setEditingMessageId(m.id);
        setEditingMessageAttachments(m.attachments ?? null);
        composerHandleRef.current?.fill(m.text, false);
      },
      [effectiveRunning],
    );

    const handleRegenerateFromAssistant = useCallback(
      async (assistantMsgId: string) => {
        if (effectiveRunning || sendingChatRef.current) return;
        const list = latestMessagesRef.current;
        const idx = list.findIndex((item) => item.id === assistantMsgId);
        const immediatePrev = idx > 0 ? list[idx - 1] : idx < 0 ? list[list.length - 1] : undefined;
        if (
          immediatePrev &&
          immediatePrev.role === 'user' &&
          (immediatePrev.text.trim() || immediatePrev.attachments?.length)
        ) {
          await handleSendChat(immediatePrev.text, {
            refTarget: immediatePrev.refTarget,
            messageAttachments: immediatePrev.attachments,
            truncateFromMessageId: immediatePrev.id,
          });
        }
      },
      [effectiveRunning, handleSendChat],
    );

    const handleAnswerAsk = useCallback(
      (messageId: string, stepId: string, answer: string, skipped?: boolean) =>
        handleSendChat(answer, { answerAsk: { messageId, stepId, answer, skipped } }),
      [handleSendChat],
    );

    const handleGenerateScriptsFromChat = useCallback(
      (slideNumbers?: number[]) => {
        if (effectiveRunning) return;
        setViewTab('script');
        if (slideNumbers && slideNumbers.length > 0) {
          void handleGenerateDeckScripts({ mode: 'missing', slideNumbers });
        } else if (scriptReadyCount > 0 && missingScriptSlideNumbers.length > 0) {
          void handleGenerateDeckScripts({ mode: 'missing' });
        } else {
          void handleGenerateDeckScripts({ mode: 'all' });
        }
      },
      [effectiveRunning, handleGenerateDeckScripts, scriptReadyCount, missingScriptSlideNumbers.length],
    );

    const handleDismissEditing = useCallback(() => {
      setEditingMessageId(null);
      setEditingMessageAttachments(null);
    }, []);
    const handleDismissRefTarget = useCallback(() => setRefTarget(null), []);
    const handleToggleEditScope = useCallback(() => {
      setEditScope((cur) => (cur === 'all-slides' ? 'active-slide' : 'all-slides'));
    }, []);
    const handleNoop = useCallback(() => {}, []);

    const { dragCount, dropProps } = useStudioFileDrop({
      scope: `${deck.id}:${activeSessionId}`,
      disabled: effectiveRunning || workbenchCollapsed,
      openChat: () => setRightTab('chat'),
      addAttachments: (items) => composerHandleRef.current?.addAttachments(items),
    });
    const { ref: dropAsideRef, ...restDropProps } = dropProps;
    const setWorkbenchAsideEl = useCallback(
      (el: HTMLElement | null) => {
        workbenchAsideRef.current = el;
        if (typeof dropAsideRef === 'function') {
          dropAsideRef(el);
        } else if (dropAsideRef && 'current' in dropAsideRef) {
          (dropAsideRef as { current: HTMLElement | null }).current = el;
        }
      },
      [dropAsideRef],
    );

    // ── Notices Banner (External Drift / Unsaved PPT / Missing Script Channel Engine) ──
    const noticesNode = useMemo<ReactNode>(() => {
      const items: ReactNode[] = [];
      if (!scriptHasKey) {
        const missing = describeMissingEngine(studioAgent, {
          channel: 'script',
          llmProfiles,
          activeLlmProfileId,
        });
        items.push(
          <ApiKeyBanner
            key="key"
            layout="inline"
            iconKind={missing.isCli ? 'cli' : 'key'}
            title={missing.title}
            description={missing.description}
            actionLabel={missing.actionLabel}
            onAction={() => onOpenEngineSettings(missing.isCli ? 'agent' : 'ai')}
          />,
        );
      }
      if (drift) {
        items.push(
          <div key="drift" className="desk__notice desk__notice--accent" role="status">
            <RiInformationLine size={14} className="desk__notice-ico" />
            <span className="desk__notice-text">{tr('原演示文稿改过了：{0}。', driftText(drift))}</span>
            <button
              type="button"
              className="desk__notice-btn desk__notice-btn--primary"
              disabled={effectiveRunning}
              onClick={() => {
                void flushDirtyScripts().finally(() => setSyncOpen(true));
              }}
            >
              {tr('同步改动')}
            </button>
          </div>,
        );
      } else if (open && !effectiveRunning && open.slideCount !== deck.slides.length) {
        items.push(
          <div key="count" className="desk__notice" role="status">
            <RiInformationLine size={14} className="desk__notice-ico" />
            <span className="desk__notice-text">
              {tr('PowerPoint 里现在是 {0} 页，工作台里是 {1} 页。在 PowerPoint 里保存（{2}）后即可同步。', open.slideCount, deck.slides.length, formatShortcutLabel('⌘S'))}
            </span>
          </div>,
        );
      }
      if (items.length === 0) return null;
      return <div className="desk__notices">{items}</div>;
    }, [uiLocale(),
      scriptHasKey,
      studioAgent,
      llmProfiles,
      activeLlmProfileId,
      onOpenEngineSettings,
      drift,
      effectiveRunning,
      flushDirtyScripts,
      open,
      deck.slides.length,
    ]);

    // ── Topbar Overflow Menu ──
    const activeWikis = useMemo(() => wikis.filter((w) => !w.archived), [wikis]);
    const boundWiki = useMemo(
      () => (deck.wikiId ? wikis.find((w) => w.id === deck.wikiId) ?? null : null),
      [wikis, deck.wikiId],
    );
    const briefFilesCount = deck.brief?.files.length ?? 0;
    const deckHasBrief = hasBrief(deck.brief);

    // ── Knowledge Base Fact-Check for Imported PPTX / PDF Decks ──
    const factCheckVersionKey = deck.wikiId
      ? `${deck.id}:${deck.wikiId}:${deck.slides.length}:${deck.stateRevision ?? 0}:${boundWiki?.updatedAt ?? ''}`
      : null;

    useEffect(() => {
      factCheckSeqRef.current += 1;
      factCheckAttemptedKeyRef.current = null;
      setFactCheckReport(null);
      setFactCheckCacheKey(null);
      setFactCheckLoading(false);
    }, [deck.id, deck.wikiId]);

    const runDeckFactCheck = useCallback(
      async (opts?: { flush?: boolean }) => {
        if (!deck.wikiId) return;
        const targetDeckId = deck.id;
        const seq = ++factCheckSeqRef.current;
        factCheckAttemptedKeyRef.current = factCheckVersionKey;
        setFactCheckLoading(true);
        try {
          if (opts?.flush) {
            await flushDirtyScripts();
            if (!mountedRef.current || factCheckSeqRef.current !== seq) return;
          }
          const report = await api.prepRunFactCheck(targetDeckId);
          if (!mountedRef.current || factCheckSeqRef.current !== seq) return;
          setFactCheckReport(report);
          setFactCheckCacheKey(factCheckVersionKey);
        } catch (err) {
          if (mountedRef.current && factCheckSeqRef.current === seq) {
            message.error(cleanRpcError(err));
          }
        } finally {
          if (mountedRef.current && factCheckSeqRef.current === seq) {
            setFactCheckLoading(false);
          }
        }
      },
      [deck.id, deck.wikiId, flushDirtyScripts, factCheckVersionKey, message],
    );

    useEffect(() => {
      if (!factCheckOpen || !deck.wikiId || !factCheckVersionKey) return;
      if (factCheckCacheKey === factCheckVersionKey && factCheckReport) return;
      if (factCheckAttemptedKeyRef.current === factCheckVersionKey) return;
      if (factCheckLoading) return;
      void runDeckFactCheck({ flush: true });
    }, [
      factCheckOpen,
      deck.wikiId,
      factCheckVersionKey,
      factCheckCacheKey,
      factCheckReport,
      factCheckLoading,
      runDeckFactCheck,
    ]);

    const handleResolveFactConflict = useCallback(
      async (wikiId: string, conflictId: string, choice: 'keep' | 'adopt') => {
        await api.wikiResolveConflict(wikiId, conflictId, choice);
        if (!mountedRef.current) return;
        onRefreshLists();
        message.success(
          choice === 'adopt'
            ? t('已采纳新口径，正在重新核验…', 'Adopted incoming value; re-running fact check…')
            : t('已保留原口径，正在重新核验…', 'Kept existing value; re-running fact check…'),
        );
        factCheckAttemptedKeyRef.current = null;
        setFactCheckCacheKey(null);
        await runDeckFactCheck({ flush: true });
      },
      [onRefreshLists, message, runDeckFactCheck],
    );

    const handleJumpFactSlide = useCallback(
      (slideIndexOneBased: number) => {
        const matched =
          deckSlidesRef.current.find((s) => s.index === slideIndexOneBased) ??
          deckSlidesRef.current[Math.max(0, Math.min(deckSlidesRef.current.length - 1, slideIndexOneBased - 1))];
        if (matched) {
          onSelectSlide(matched.index);
        }
        setFactCheckOpen(false);
      },
      [onSelectSlide],
    );

    const handleAskFixFactSlide = useCallback(
      (item: DeckFactCheckItem) => {
        if (item.claim.surface !== 'script') return;
        const zeroIdx = deckSlidesRef.current.findIndex((s) => s.index === item.claim.slideIndex);
        const resolvedIdx =
          zeroIdx >= 0
            ? zeroIdx
            : Math.max(0, Math.min(deckSlidesRef.current.length - 1, item.claim.slideIndex - 1));
        const targetSlide = deckSlidesRef.current[resolvedIdx];
        if (!targetSlide) return;

        const prompt = buildFactCheckFixPrompt(item);
        setFactCheckOpen(false);
        setViewTab('script');
        onSelectSlide(targetSlide.index);
        activeSlideIdxRef.current = resolvedIdx;
        setWorkbenchCollapsed(false);
        setRightTab('chat');

        if (effectiveRunning) {
          composerHandleRef.current?.fill(prompt, false);
          composerHandleRef.current?.focus();
          message.info(
            t(
              '当前助手忙碌中，已将修正指令填入输入框',
              'Assistant is busy; fix instruction has been prefilled.',
            ),
          );
          return;
        }
        void handleSendChat(prompt, { editScope: 'active-slide' });
      },
      [effectiveRunning, onSelectSlide, setWorkbenchCollapsed, handleSendChat, message],
    );

    const overflowMenuItems = useMemo<MenuProps['items']>(
      () => [
        {
          key: 'fact-check',
          icon: <RiShieldCheckLine size={14} />,
          label: t('口径核验', 'Fact Check'),
          extra: !deck.wikiId
            ? t('未绑定项目', 'Unlinked')
            : urgentFactIssues > 0
              ? t(`${urgentFactIssues} 处待关注`, `${urgentFactIssues} issues`)
              : factCheckClean
                ? t('已核验', 'Verified')
                : undefined,
        },
        {
          key: 'brief',
          icon: <RiBookOpenLine size={14} />,
          label: tr('背景资料'),
          extra: deckHasBrief ? briefSummaryText(deck.brief) : tr('未填'),
        },
        ...(deck.timing && deck.slides.some((s) => s.cards)
          ? [
              {
                key: 'trims',
                icon: <RiCompass3Line size={14} />,
                label: tr('AI 取舍建议'),
                extra: deck.slides.some((s) => s.trim) ? tr('重新生成') : tr('未生成'),
                disabled: effectiveRunning,
              },
            ]
          : []),
        {
          key: 'sync',
          icon: <RiLoopLeftLine size={14} />,
          label: tr('同步外部修改'),
          extra: drift ? tr('有改动') : tr('已是最新'),
          disabled: effectiveRunning || !drift,
        },
        ...(!isPdf
          ? [
              { type: 'divider' as const },
              {
                key: 'open-ppt',
                icon: <RiExternalLinkLine size={14} />,
                label: tr('在 PowerPoint 中打开'),
              },
              ...(onRedesignPptx
                ? [
                    {
                      key: 'redesign',
                      icon: <RiSparkling2Line size={14} />,
                      label: tr('导入创作坊翻新排版'),
                      disabled: effectiveRunning,
                    },
                  ]
                : []),
            ]
          : []),
        { type: 'divider' as const },
        {
          key: 'regenerate',
          icon: <RiSparkling2Line size={14} />,
          label: tr('重新生成全部'),
          disabled: effectiveRunning,
        },
        { type: 'divider' as const },
        {
          key: 'delete',
          icon: <RiDeleteBinLine size={14} />,
          label: tr('删除这份文稿…'),
          danger: true,
          disabled: effectiveRunning,
        },
      ],
      [uiLocale(),
        deck.wikiId,
        urgentFactIssues,
        factCheckClean,
        deckHasBrief,
        deck.brief,
        deck.timing,
        deck.slides,
        effectiveRunning,
        drift,
        isPdf,
        onRedesignPptx,
      ],
    );

    const handleOverflowMenuClick: MenuProps['onClick'] = ({ key }) => {
      switch (key) {
        case 'fact-check':
          setFactCheckOpen(true);
          break;
        case 'brief':
          setBriefOpen(true);
          break;
        case 'trims':
          if (guardScriptKey()) {
            void flushDirtyScripts().finally(() => {
              void api.generateTrims().catch((err) => message.error(cleanRpcError(err)));
            });
          }
          break;
        case 'sync':
          void flushDirtyScripts().finally(() => setSyncOpen(true));
          break;
        case 'open-ppt':
          void api.openInPowerPoint(deck.sourcePath).catch((err) => message.error(cleanRpcError(err)));
          break;
        case 'redesign':
          void flushDirtyScripts().finally(() => onRedesignPptx?.(deck.sourcePath));
          break;
        case 'regenerate':
          void flushDirtyScripts().finally(() => onGenerateAll());
          break;
        case 'delete':
          onDeleteDeck(deck);
          break;
      }
    };

    const handleAssignWiki = useCallback(
      async (wikiId: string | null) => {
        try {
          await api.assignDeckWiki(deck.id, wikiId);
          onRefreshLists();
        } catch (err) {
          message.error(cleanRpcError(err));
        }
      },
      [deck.id, onRefreshLists, message],
    );

    const handleSwitchViewTab = useCallback(
      (next: DeckViewTab) => {
        if (next === viewTab) return;
        void flushDirtyScripts().finally(() => setViewTab(next));
      },
      [viewTab, flushDirtyScripts],
    );

    return (
      <div
        className="studio-shell deck-wb-shell studio-theme-scope"
        data-appearance={studioTheme.appearance}
        data-theme-id={studioTheme.themeId}
        style={studioTheme.contrastStyle}
      >
        {/* ── Unified Studio Topbar: Title + Source Pill + Project · 2-Tab Switcher · Show + Timing + Rehearsal + More + Rail ── */}
        <header className="topbar drag studio-topbar deck-wb-topbar">
          <div className="studio-topbar__crumb studio-editor-crumb studio-no-drag">
            <strong className="studio-topbar__title" title={deck.sourcePath}>
              {displayTitle}
            </strong>
            <span
              className={`deck-wb-source-pill ${showing ? 'is-showing' : open ? 'is-open' : ''}`}
              title={
                showing
                  ? tr('正在放映')
                  : open
                    ? tr('PowerPoint 已打开此演示文稿')
                    : isPdf
                      ? tr('导入的 PDF 演示文稿')
                      : tr('导入的 PowerPoint 演示文稿')
              }
            >
              {(showing || open) && <i className="deck-wb-source-pill__dot" aria-hidden="true" />}
              <span>{isPdf ? 'PDF' : 'PPTX'}</span>
            </span>

            {activeWikis.length > 0 && (
              <Dropdown
                trigger={['click']}
                disabled={effectiveRunning}
                menu={{
                  selectedKeys: deck.wikiId ? [deck.wikiId] : [],
                  items: [
                    ...activeWikis.map((w) => ({
                      key: w.id,
                      icon: <ProjectIcon icon={w.icon} size={13} />,
                      label: (
                        <span className="auro-menu-row">
                          <span className="auro-menu-row__label">{w.name}</span>
                          <span className="auro-menu-row__meta">
                            {tr('{0} 资料 · {1} 题', w.rawCount, w.qaCount)}
                          </span>
                          {deck.wikiId === w.id && (
                            <RiCheckLine size={13} className="auro-menu-row__check" aria-hidden="true" />
                          )}
                        </span>
                      ),
                      onClick: () => void handleAssignWiki(w.id),
                    })),
                    ...(deck.wikiId
                      ? [
                          { type: 'divider' as const },
                          {
                            key: '__none__',
                            label: tr('移至未归类文稿'),
                            onClick: () => void handleAssignWiki(null),
                          },
                        ]
                      : []),
                  ],
                }}
              >
                <button
                  type="button"
                  className="studio-pill-btn studio-project-picker studio-no-drag"
                  aria-label={boundWiki ? tr('归属项目：{0}，点击更改', boundWiki.name) : tr('设置归属项目')}
                  title={tr('设置当前文稿所属项目空间（自动读取项目资料与答辩真题）')}
                >
                  {boundWiki ? (
                    <ProjectIcon icon={boundWiki.icon} size={14} />
                  ) : (
                    <RiBookMarkedLine size={14} />
                  )}
                  <span className="deck-wb-wiki-label">{boundWiki?.name ?? tr('归属项目')}</span>
                  <RiArrowDownSLine size={13} />
                </button>
              </Dropdown>
            )}

            {deck.studio?.studioId && onOpenInStudio && (
              <Tooltip title={tr('回到 PPT 创作坊修改幻灯片版面或文字')}>
                <button
                  type="button"
                  className="studio-pill-btn studio-pill-btn--collapsible studio-no-drag"
                  aria-label={tr('改幻灯片')}
                  onClick={() => {
                    void flushDirtyScripts().finally(() => onOpenInStudio(deck.studio!.studioId));
                  }}
                >
                  <RiSparkling2Line size={14} />
                  <span className="studio-compact-hide">{tr('改幻灯片')}</span>
                </button>
              </Tooltip>
            )}
          </div>

          <nav className="studio-steps overview-segments studio-no-drag" aria-label={tr('外部文稿工作视图')}>
            <button
              type="button"
              className={`studio-step-btn ${viewTab === 'script' ? 'on' : ''}`}
              aria-current={viewTab === 'script' ? 'page' : undefined}
              onClick={() => handleSwitchViewTab('script')}
            >
              <RiFileTextLine size={14} className="studio-step-icon" aria-hidden="true" />
              <span className="studio-step-label">{tr('讲稿')}</span>
              {scriptReadyCount > 0 && <span className="studio-step-count">{scriptReadyCount}</span>}
              {effectiveRunning && viewTab !== 'script' && (
                <span className="studio-step-live-dot" title={tr('讲稿任务运行中')} aria-label={tr('运行中')} />
              )}
            </button>
            <button
              type="button"
              className={`studio-step-btn ${viewTab === 'browse' ? 'on' : ''}`}
              aria-current={viewTab === 'browse' ? 'page' : undefined}
              onClick={() => handleSwitchViewTab('browse')}
            >
              <RiSlideshowLine size={14} className="studio-step-icon" aria-hidden="true" />
              <span className="studio-step-label">{tr('浏览')}</span>
              <span className="studio-step-count">{deck.slides.length}</span>
            </button>
          </nav>

          <div className="studio-topbar__actions studio-no-drag">
            <Space.Compact size="small">
              <Tooltip title={tr('从第 1 页开始放映 · {0}', formatShortcutLabel('⇧⌘↩'))}>
                <Button
                  type="primary"
                  className="studio-present-btn"
                  icon={<RiPlayFill size={15} />}
                  aria-label={tr('放映')}
                  disabled={effectiveRunning}
                  onClick={() => {
                    void flushDirtyScripts().finally(() => onStartShow(deck.sourcePath, 1, 'stage'));
                  }}
                >
                  <span className="studio-present-label">{tr('放映')}</span>
                </Button>
              </Tooltip>
              <Popover
                trigger="click"
                placement="bottomRight"
                arrow={false}
                destroyOnHidden
                open={presentPopOpen && !effectiveRunning}
                onOpenChange={(nextOpen) => {
                  if (!effectiveRunning) setPresentPopOpen(nextOpen);
                }}
                content={
                  <div className="dlp-present-pop">
                    <div className="dlp-present-menu">
                      <button
                        type="button"
                        className="dlp-present-item"
                        disabled={effectiveRunning}
                        onClick={() => {
                          setPresentPopOpen(false);
                          void flushDirtyScripts().finally(() => onStartShow(deck.sourcePath, 1, 'stage'));
                        }}
                      >
                        <span className="dlp-present-item__left">
                          <RiPlayFill size={13} />
                          <span>{tr('从第 1 页放映')}</span>
                        </span>
                        <span className="dlp-present-item__extra">{formatShortcutLabel('⇧⌘↩')}</span>
                      </button>
                      <button
                        type="button"
                        className="dlp-present-item"
                        disabled={effectiveRunning}
                        onClick={() => {
                          setPresentPopOpen(false);
                          void flushDirtyScripts().finally(() =>
                            onStartShow(deck.sourcePath, selected.index, 'stage'),
                          );
                        }}
                      >
                        <span className="dlp-present-item__left">
                          <RiSlideshowLine size={13} />
                          <span>{tr('从当前页（P{0}）放映', selected.index)}</span>
                        </span>
                        <span className="dlp-present-item__extra">{formatShortcutLabel('⌘↩')}</span>
                      </button>
                      {!isPdf && (
                        <button
                          type="button"
                          className="dlp-present-item"
                          disabled={effectiveRunning}
                          onClick={() => {
                            setPresentPopOpen(false);
                            void flushDirtyScripts().finally(() =>
                              onStartShow(deck.sourcePath, selected.index, 'powerpoint'),
                            );
                          }}
                        >
                          <span className="dlp-present-item__left">
                            <RiExternalLinkLine size={13} />
                            <span>{tr('在 PowerPoint 中放映（保留原动画/视频）')}</span>
                          </span>
                        </button>
                      )}
                    </div>

                    <div className="dlp-present-divider" />

                    <DisplayLayoutPicker compact />

                    <div className="dlp-present-cta">
                      <Button
                        type="primary"
                        size="small"
                        block
                        icon={<RiPlayFill size={13} />}
                        disabled={effectiveRunning}
                        onClick={() => {
                          setPresentPopOpen(false);
                          void flushDirtyScripts().finally(() => onStartShow(deck.sourcePath, 1, 'stage'));
                        }}
                      >
                        {t('立即按此配置放映', 'Present with this setup')}
                      </Button>
                    </div>
                  </div>
                }
              >
                <Button
                  type="primary"
                  icon={<RiArrowDownSLine size={15} />}
                  aria-label={tr('放映选项')}
                  disabled={effectiveRunning}
                />
              </Popover>
            </Space.Compact>

            <TimingButton deck={deck} scripts={scripts} shortcuts={shortcuts} />
            <RehearsalButton
              deck={deck}
              scripts={scripts}
              shortcuts={shortcuts}
              onSelect={onSelectSlide}
            />

            <Tooltip
              title={
                !deck.wikiId
                  ? t(
                      '绑定项目知识库后，可一键核验 PPT 与讲稿中的数字口径与红线风险',
                      'Link a project knowledge base to fact-check numbers and redlines',
                    )
                  : urgentFactIssues > 0
                    ? t(
                        `口径核验：${urgentFactIssues} 处口径冲突、数值不符或红线风险`,
                        `Fact Check: ${urgentFactIssues} conflict, mismatch, or redline issue(s)`,
                      )
                    : factCheckClean
                      ? t('口径核验已通过，点击查看溯源详情', 'Fact check verified — click to view sources')
                      : t('对照项目知识库核验 PPT 与讲稿中的数字口径和底线红线', 'Fact-check slides and scripts against the knowledge base')
              }
            >
              <button
                type="button"
                className={`studio-pill-btn studio-pill-btn--collapsible${urgentFactIssues > 0 ? ' studio-pill-btn--warn studio-pill-btn--has-count' : factCheckClean ? ' studio-pill-btn--ok' : ''}`}
                onClick={() => setFactCheckOpen(true)}
                aria-label={t('口径核验', 'Fact Check')}
              >
                <RiShieldCheckLine size={15} />
                <span className="studio-compact-hide">{t('口径核验', 'Fact Check')}</span>
                {urgentFactIssues > 0 && (
                  <span className="studio-pill-count">{urgentFactIssues}</span>
                )}
              </button>
            </Tooltip>

            <Dropdown
              trigger={['click']}
              placement="bottomRight"
              menu={{ style: { minWidth: 236 }, items: overflowMenuItems, onClick: handleOverflowMenuClick }}
            >
              <button
                type="button"
                className="icon-button studio-more-btn"
                aria-label={tr('更多操作')}
                title={drift ? tr('更多操作（检测到外部演示文稿有改动）') : tr('背景资料、取舍建议、同步与文稿管理')}
              >
                <RiMoreFill size={18} />
                {drift && <i className="studio-more-btn__dot" />}
              </button>
            </Dropdown>

            <Tooltip
              title={workbenchCollapsed ? tr('展开右侧讲稿工作台') : tr('收起右侧讲稿工作台')}
              placement="bottomRight"
            >
              <button
                type="button"
                className={`icon-button studio-wb-toggle-btn ${!workbenchCollapsed ? 'is-active' : ''}`}
                onClick={() => setWorkbenchCollapsed((v) => !v)}
                aria-label={workbenchCollapsed ? tr('展开右侧讲稿工作台') : tr('收起右侧讲稿工作台')}
                aria-pressed={!workbenchCollapsed}
              >
                <SidebarIcon size={17} side="right" />
              </button>
            </Tooltip>

            <TopbarMiniButton
              sidebarCollapsed={sidebarCollapsed}
              inShow={inShow}
              onCollapseMini={onCollapseMini}
            />
          </div>
        </header>

        {/* ── Split Body: Main Stage (讲稿 | 浏览) + Resizer + Right Collapsible Workbench ── */}
        <div
          ref={bodyRef}
          className={`studio-body ${resizingWorkbench ? 'is-resizing-wb' : ''}`}
        >
          <main className="studio-stage" aria-label={viewTab === 'script' ? tr('讲稿分镜台') : tr('只读幻灯片浏览')}>
            <ErrorBoundary
              label={viewTab === 'script' ? tr('讲稿分镜台') : tr('幻灯片浏览')}
              resetKey={`${deck.id}:${viewTab}`}
            >
              {viewTab === 'script' ? (
                <ScriptStoryboardView
                  ref={storyboardHandleRef}
                  projectId={deck.id}
                  projectTitle={displayTitle}
                  playbookId={deck.playbookId ?? deck.studio?.playbookId}
                  deliveryMode={deck.deliveryMode ?? deck.studio?.deliveryMode}
                  deckVersion={deck.pdfExportedAt ?? deck.pdf?.uploadedAt ?? 1}
                  slides={adaptedSlides}
                  activeIndex={activeSlideIdx}
                  talkSec={deck.timing?.talkSec ?? 900}
                  hasTiming={hasTiming}
                  speechRate={speechRate}
                  speakingTone={speakingTone}
                  scriptStyle={scriptStyle}
                  ttsSettings={ttsSettings}
                  inShow={Boolean(inShow || stageActive)}
                  running={effectiveRunning}
                  progress={storyboardProgress}
                  studioTheme={studioTheme}
                  scriptRevisions={scriptState?.scriptRevisions}
                  sourceKind="deck"
                  hideTargetDuration
                  filterSessionPrefix={SESSION_KEYS.deckWorkbenchUiPrefix}
                  driftBanner={noticesNode}
                  liveSlideIndex={liveSlideIdx}
                  liveBadgeLabel={liveBadgeLabel}
                  slideExtras={slideExtras}
                  renderSlideThumb={renderSlideThumb}
                  loadRevisionDetail={api.prepGetScriptRevision}
                  onSelectSlide={handleSelectSlideByZeroBased}
                  onBringSlideToChat={handleBringSlideToChat}
                  onOpenStyleSettings={onOpenStyleSettings}
                  onOpenTtsSettings={onOpenTtsSettings}
                  onChangeSpeakingStyle={handleChangeSpeakingStyle}
                  onSaveCards={handleSaveCards}
                  onDismissStale={handleDismissStale}
                  onUpdateBudget={handleUpdateBudget}
                  onUnlockBudget={handleUnlockBudget}
                  onChangeTrim={handleChangeTrim}
                  onRetrySlide={handleRetrySlide}
                  onEditingChange={onEditingChange}
                  onRewriteSlideCards={handleRewriteSlideCards}
                  onRestoreScriptRevision={handleRestoreScriptRevision}
                  onRebalanceScripts={handleRebalanceScripts}
                  onGenerateDeckScripts={handleGenerateDeckScripts}
                />
              ) : (
                <DeckBrowseView
                  deck={deck}
                  pdf={pdf}
                  selected={selected}
                  liveSlideNum={liveSlideNum}
                  showing={showing}
                  scripts={scripts}
                  notices={noticesNode}
                  running={effectiveRunning}
                  studioTheme={studioTheme}
                  onSelectSlide={onSelectSlide}
                  onOpenScriptForSlide={(slideIdx) => {
                    onSelectSlide(slideIdx);
                    setViewTab('script');
                  }}
                  onBringSlideToChat={handleBringSlideToChat}
                />
              )}
            </ErrorBoundary>
          </main>

          {/* ── Drag-to-Resize Handle for Right Workbench ── */}
          {!workbenchCollapsed && (
            <div
              ref={workbenchResizerRef}
              className={`studio-wb-resizer ${resizingWorkbench ? 'is-dragging' : ''}`}
              role="separator"
              aria-orientation="vertical"
              aria-label={tr('拖拽调整右侧讲稿工作台宽度（双击恢复默认）')}
              aria-valuemin={WORKBENCH_MIN_WIDTH}
              aria-valuemax={WORKBENCH_MAX_WIDTH}
              aria-valuenow={workbenchWidth}
              title={tr('拖拽调整宽度（双击恢复默认）')}
              onPointerDown={handleWorkbenchResizePointerDown}
              onPointerMove={handleWorkbenchResizePointerMove}
              onPointerUp={finishWorkbenchResize}
              onPointerCancel={finishWorkbenchResize}
              onDoubleClick={handleResetWorkbenchWidth}
            />
          )}

          {/* ── Right Collapsible Workbench (讲稿助手 | 讲稿历史) ── */}
          <aside
            ref={setWorkbenchAsideEl}
            style={{ '--studio-wb-w': `${workbenchWidth}px` } as CSSProperties}
            className={[
              'studio-workbench',
              workbenchCollapsed ? 'studio-workbench--collapsed' : '',
              dragCount ? 'is-drag' : '',
              resizingWorkbench ? 'is-resizing' : '',
            ]
              .filter(Boolean)
              .join(' ')}
            aria-label={tr('讲稿工作台')}
            aria-hidden={workbenchCollapsed || undefined}
            {...restDropProps}
          >
            <div className="studio-workbench__head">
              <div className="studio-subtabs" role="tablist" aria-label={tr('右侧讲稿面板')}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={rightTab === 'chat'}
                  className={rightTab === 'chat' ? 'is-on' : ''}
                  onClick={() => setRightTab('chat')}
                >
                  <span>{tr('讲稿助手')}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={rightTab === 'script-history'}
                  className={rightTab === 'script-history' ? 'is-on' : ''}
                  title={tr('查看并恢复当前选中页的讲稿修订记录')}
                  onClick={() => setRightTab('script-history')}
                >
                  <span>{tr('讲稿历史')}</span>
                  {currentScriptRevisions.length > 0 && (
                    <span className="studio-subtab-badge studio-subtab-badge--neutral">
                      {currentScriptRevisions.length}
                    </span>
                  )}
                </button>
              </div>

              {rightTab === 'chat' && (
                <div className="studio-workbench__head-actions">
                  <Tooltip
                    placement="bottomRight"
                    title={
                      deckHasBrief
                        ? tr('背景资料（{0}）', briefSummaryText(deck.brief))
                        : tr('补充汇报背景、立场边界与参考文档')
                    }
                  >
                    <button
                      type="button"
                      className="studio-chat-bar__btn studio-wb-head-btn"
                      aria-label={tr('背景资料')}
                      onClick={() => setBriefOpen(true)}
                    >
                      <RiFileTextLine size={14} aria-hidden="true" />
                      <span className="studio-wb-head-btn__label">{tr('资料')}</span>
                      {briefFilesCount > 0 ? (
                        <span className="studio-chat-bar__count">{briefFilesCount}</span>
                      ) : deckHasBrief ? (
                        <span className="studio-chat-bar__dot" aria-hidden="true" />
                      ) : null}
                    </button>
                  </Tooltip>

                  {sessions.length > 1 && (
                    <Popover
                      trigger="click"
                      placement="bottomRight"
                      arrow={false}
                      open={sessionMenuOpen}
                      onOpenChange={setSessionMenuOpen}
                      content={
                        <div
                          className="studio-session-pop studio-theme-scope studio-theme-portal"
                          data-appearance={studioTheme.appearance}
                          data-theme-id={studioTheme.themeId}
                          style={studioTheme.contrastStyle}
                        >
                          <div className="studio-session-pop__head">
                            <span>{tr('讲稿历史会话')}</span>
                            <span>{tr('{0} 个', sessions.length)}</span>
                          </div>
                          <div
                            className="studio-session-pop__list"
                            role="listbox"
                            aria-label={tr('切换讲稿对话会话')}
                          >
                            {sessions.map((sess) => {
                              const isCurrent = sess.id === activeSessionId;
                              const tokenLabel = sess.totalTokens
                                ? sess.totalTokens >= 1000
                                  ? `${(sess.totalTokens / 1000).toFixed(1)}k tokens`
                                  : `${sess.totalTokens} tokens`
                                : '';
                              return (
                                <div
                                  key={sess.id}
                                  className={`studio-session-pop__item ${isCurrent ? 'is-active' : ''}`}
                                >
                                  <button
                                    type="button"
                                    role="option"
                                    aria-selected={isCurrent}
                                    disabled={effectiveRunning}
                                    className="studio-session-pop__btn"
                                    onClick={() => void handleSwitchSession(sess.id)}
                                  >
                                    <span className="studio-session-pop__title" title={sess.title}>
                                      {sess.title}
                                    </span>
                                    <span className="studio-session-pop__meta">
                                      {tr('{0} 条', sess.messageCount)}{tokenLabel ? ` · ${tokenLabel}` : ''}
                                    </span>
                                  </button>
                                  {isCurrent && (
                                    <RiCheckLine
                                      size={13}
                                      className="studio-session-pop__check"
                                      aria-hidden="true"
                                    />
                                  )}
                                  {sessions.length > 1 &&
                                    (sess.messageCount > 0 ? (
                                      <Popconfirm
                                        title={tr('删除会话「{0}」？', sess.title)}
                                        description={tr('当前各页讲稿内容与修订历史会保留，仅删除该对话记录。')}
                                        okText={tr('删除')}
                                        cancelText={tr('取消')}
                                        okButtonProps={{ danger: true }}
                                        onConfirm={() => void handleDeleteSession(sess.id)}
                                      >
                                        <button
                                          type="button"
                                          className="studio-session-pop__del"
                                          disabled={effectiveRunning}
                                          aria-label={tr('删除会话「{0}」', sess.title)}
                                          title={tr('删除此会话记录')}
                                          onClick={(e) => e.stopPropagation()}
                                        >
                                          <RiCloseLine size={12} />
                                        </button>
                                      </Popconfirm>
                                    ) : (
                                      <button
                                        type="button"
                                        className="studio-session-pop__del"
                                        disabled={effectiveRunning}
                                        aria-label={tr('删除会话「{0}」', sess.title)}
                                        title={tr('删除此会话记录')}
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          void handleDeleteSession(sess.id);
                                        }}
                                      >
                                        <RiCloseLine size={12} />
                                      </button>
                                    ))}
                                </div>
                              );
                            })}
                          </div>
                          <div className="studio-session-pop__foot">
                            <button
                              type="button"
                              className="studio-session-pop__new"
                              disabled={
                                effectiveRunning || (messages.length === 0 && !visibleActiveTurn)
                              }
                              onClick={() => void handleNewSession()}
                            >
                              <RiChatNewLine size={13} />
                              <span>{tr('新建讲稿对话')}</span>
                            </button>
                          </div>
                        </div>
                      }
                    >
                      <Tooltip
                        title={tr('切换讲稿历史会话（共 {0} 个）', sessions.length)}
                        placement="bottomRight"
                      >
                        <button
                          type="button"
                          className="studio-chat-bar__btn studio-wb-head-btn"
                          disabled={effectiveRunning}
                          aria-label={tr('切换讲稿历史会话')}
                        >
                          <RiHistoryLine size={14} aria-hidden="true" />
                          <span className="studio-wb-head-btn__label">{tr('历史')}</span>
                          <span className="studio-chat-bar__count">{sessions.length}</span>
                        </button>
                      </Tooltip>
                    </Popover>
                  )}

                  <Tooltip
                    placement="bottomRight"
                    title={
                      messages.length === 0 && !visibleActiveTurn
                        ? tr('当前已是全新空白会话')
                        : tr('新建讲稿对话会话（清空上下文降低 Token 消耗，已生成的讲稿完整保留）')
                    }
                  >
                    <button
                      type="button"
                      className="studio-chat-bar__btn studio-wb-head-btn"
                      disabled={effectiveRunning || (messages.length === 0 && !visibleActiveTurn)}
                      onClick={() => void handleNewSession()}
                      aria-label={tr('新建讲稿对话会话')}
                    >
                      <RiChatNewLine size={14} aria-hidden="true" />
                      <span className="studio-wb-head-btn__label">{tr('新对话')}</span>
                    </button>
                  </Tooltip>
                </div>
              )}
            </div>

            <ErrorBoundary
              label={rightTab === 'chat' ? tr('讲稿助手') : tr('讲稿历史')}
              resetKey={`${deck.id}:${rightTab}:${activeSessionId ?? ''}:${currentSlideId ?? ''}`}
            >
              {!scriptHasKey && (() => {
                const missing = describeMissingEngine(studioAgent, {
                  channel: 'script',
                  llmProfiles,
                  activeLlmProfileId,
                });
                return (
                  <div className="studio-workbench__alert">
                    <ApiKeyBanner
                      layout="compact"
                      iconKind={missing.isCli ? 'cli' : 'key'}
                      title={missing.title}
                      description={missing.description}
                      actionLabel={missing.actionLabel}
                      onAction={() => onOpenEngineSettings(missing.isCli ? 'agent' : 'ai')}
                    />
                  </div>
                );
              })()}

              {/* Tab 1: Script Copilot Stream + Composer */}
              {rightTab === 'chat' && (
                <ClarifyHotkeyContext.Provider value={!workbenchCollapsed && rightTab === 'chat'}>
                  <div className="studio-stream-wrap">
                    <div
                      ref={streamRef}
                      className="studio-stream"
                      onWheel={(e) => {
                        if (e.deltaY < 0) {
                          const el = e.currentTarget;
                          if (el.scrollHeight - el.clientHeight <= 2) return;
                          if (hasScrollableUpwardAncestor(e.target, el)) return;
                          cancelAutoScrollRaf();
                          if (programmaticScrollTimerRef.current) {
                            clearTimeout(programmaticScrollTimerRef.current);
                            programmaticScrollTimerRef.current = null;
                          }
                          programmaticScrollGenRef.current += 1;
                          programmaticScrollRef.current = false;
                          stickToBottomRef.current = false;
                          if (isAtBottomRef.current) {
                            isAtBottomRef.current = false;
                            setIsAtBottom(false);
                          }
                        }
                      }}
                      onScroll={(e) => {
                        if (programmaticScrollRef.current) return;
                        const el = e.currentTarget;
                        const atBot = el.scrollHeight - el.scrollTop - el.clientHeight < 44;
                        stickToBottomRef.current = atBot;
                        if (atBot !== isAtBottomRef.current) {
                          isAtBottomRef.current = atBot;
                          setIsAtBottom(atBot);
                        }
                      }}
                    >
                    {messages.length === 0 && !visibleActiveTurn ? (
                      <div className="studio-chat-welcome">
                        <span className="studio-chat-welcome__icon" aria-hidden="true">
                          {sessions.length > 1 ? (
                            <RiChatNewLine size={16} />
                          ) : (
                            <RiSparkling2Line size={16} />
                          )}
                        </span>
                        <strong>
                          {sessions.length > 1 ? tr('新的讲稿对话') : tr('和 AI 一起打磨讲稿')}
                        </strong>
                        <p>
                          {scriptReadyCount === 0
                            ? tr('结合每页画面、备注与背景资料，按目标时长起草或逐页打磨口播稿。')
                            : tr('结合每页画面、备注与资料，逐页或全篇润色口播稿。')}
                        </p>
                        <div className="studio-chat-welcome__chips">
                          {(scriptReadyCount === 0
                            ? [
                                {
                                  label: tr('全篇生成连贯口播稿'),
                                  text: tr('请结合每页画面、演讲者备注与背景资料，生成一套上下连贯的全篇口播稿与提词卡。'),
                                  scope: 'all-slides' as StudioEditScope,
                                },
                                {
                                  label: hasTiming
                                    ? tr('按 {0} 分钟节奏出稿', Math.round((deck.timing?.talkSec ?? 900) / 60))
                                    : tr('按 15 分钟节奏规划讲稿'),
                                  text: tr('请按 {0} 分钟总时长，为全篇生成节奏紧凑的口播稿，封面和目录页简洁带过。', Math.round((deck.timing?.talkSec ?? 900) / 60)),
                                  scope: 'all-slides' as StudioEditScope,
                                },
                                {
                                  label: tr('高管汇报风格出稿'),
                                  text: tr('请用高管汇报口吻（结论先行、突出业务价值与关键数据），为全篇生成口播稿。'),
                                  scope: 'all-slides' as StudioEditScope,
                                },
                              ]
                            : [
                                {
                                  label: tr('打磨当前页口播稿'),
                                  text: tr('请查看当前页画面与备注，结合上下页衔接，把这一页的口播稿改得更自然、有重点。'),
                                },
                                {
                                  label: tr('精简当前页并提炼金句'),
                                  text: tr('请精简当前页口播稿字数，保留核心数据与 1 句好记的总结金句。'),
                                },
                                {
                                  label: tr('顺畅当前页翻页过渡语'),
                                  text: tr('请优化当前页到下一页的翻页过渡语，承上启下、避免生硬报幕。'),
                                },
                                {
                                  label: tr('统一全篇口吻与节奏'),
                                  text: tr('请通读全篇口播稿，统一口吻并消除重复车轱辘话，让节奏更紧凑。'),
                                  scope: 'all-slides' as StudioEditScope,
                                },
                              ]
                          ).map((starter) => (
                            <button
                              key={starter.label}
                              type="button"
                              className="studio-chat-chip"
                              disabled={effectiveRunning}
                              onClick={() => {
                                if (starter.scope) setEditScope(starter.scope);
                                composerHandleRef.current?.fill(starter.text, false);
                              }}
                            >
                              {starter.label}
                            </button>
                          ))}
                        </div>
                      </div>
                    ) : (
                      renderedMessages.map((m, msgIdx, msgList) => {
                        const prevMsg = msgIdx > 0 ? msgList[msgIdx - 1] : undefined;
                        return (
                          <ChatMessageRow
                            key={m.id}
                            projectId={deck.id}
                            message={m}
                            prevCreatedAt={prevMsg?.createdAt}
                            hasSlides={deck.slides.length > 0}
                            isTemplateProject={false}
                            running={effectiveRunning}
                            isLatestAskMessage={m.id === lastAskMsgId}
                            isLatestOutlineReady={false}
                            isCompletedOutlineReady={false}
                            isLatestDeckReady={false}
                            isSupersededDeckReady={false}
                            isFirstDeckReady={false}
                            isEditing={editingMessageId === m.id}
                            isCopied={copiedMsgId === m.id}
                            isLatestAssistant={m.id === lastAssistantId}
                            undoTurnMeta={scriptState?.undoableTurns?.[m.id]}
                            outlineSlidesCount={0}
                            outlineTalkSec={deck.timing?.talkSec ?? 900}
                            outlineStyleName=""
                            displayTitle={displayTitle}
                            slidesCount={deck.slides.length}
                            slideIds={slideIds}
                            scriptReadyCount={scriptReadyCount}
                            missingScriptSlideNumbers={missingScriptSlideNumbers}
                            pendingAiSlots={0}
                            onJumpSlide={handleSelectSlideByZeroBased}
                            onAnswerAsk={handleAnswerAsk}
                            onRegenerate={handleRegenerateFromAssistant}
                            onUndoTurn={handleUndoTurn}
                            onCopy={handleCopyMessage}
                            onEditUserMessage={handleEditUserMessage}
                            onSelectStep={handleNoop}
                            onGenerateDeck={handleNoop}
                            onGenerateScripts={handleGenerateScriptsFromChat}
                            onGeneratePendingImages={handleNoop}
                          />
                        );
                      })
                    )}
                    <div ref={chatEndRef} />
                  </div>

                  <TimelineMinimap messages={renderedMessages} streamRef={streamRef} />

                  {!isAtBottom && (
                    <button
                      type="button"
                      className={`studio-scroll-pill ${effectiveRunning ? 'is-running' : ''}`}
                      onClick={() => scrollChatToBottom('smooth')}
                    >
                      {effectiveRunning ? (
                        <>
                          <RiLoader4Line size={13} className="studio-spin studio-scroll-pill__spin" />
                          <span className="studio-scroll-pill__status">{activeShortStatus}</span>
                          <span className="studio-scroll-pill__sep" aria-hidden="true">
                            ·
                          </span>
                          <span className="studio-scroll-pill__cta">
                            <RiArrowDownLine size={12} />
                            {tr('回到底部')}
                          </span>
                        </>
                      ) : (
                        <span className="studio-scroll-pill__cta">
                          <RiArrowDownLine size={13} />
                          {tr('回到底部')}
                        </span>
                      )}
                    </button>
                  )}
                </div>

                <StudioComposer
                  ref={composerHandleRef}
                  projectId={deck.id}
                  draftScopePrefix={SESSION_KEYS.deckComposerDraftPrefix}
                  chatChannel="script"
                  running={effectiveRunning}
                  canInterject={canInterject}
                  stopPhase={stopPhase}
                  editingMessageId={editingMessageId}
                  refTarget={refTarget}
                  hasSlides={deck.slides.length > 0}
                  slidesCount={deck.slides.length}
                  isTemplateProject={false}
                  activeStep="script"
                  activeSlideIndex={activeSlideIdx}
                  editScope={editScope}
                  onToggleEditScope={handleToggleEditScope}
                  hasPendingAsk={Boolean(lastAskMsgId && !effectiveRunning)}
                  hasMessages={messages.length > 0}
                  llmModel={llmModel}
                  llmSettings={llmSettings}
                  llmProfiles={llmProfiles}
                  activeLlmProfileId={activeLlmProfileId}
                  studioAgent={studioAgent}
                  onOpenSettings={openScriptChannelSettings}
                  onDismissEditing={handleDismissEditing}
                  onDismissRefTarget={handleDismissRefTarget}
                  onClickRefTarget={handleSelectSlideByZeroBased}
                  onRequestStop={requestStop}
                  onSend={handleComposerSend}
                  onInterject={handleInterject}
                  onSlashCommand={handleSlashCommand}
                  dragCount={dragCount}
                />
              </ClarifyHotkeyContext.Provider>
            )}

            {/* Tab 2: Current Slide Script Revision History */}
            {rightTab === 'script-history' && (
              <ScriptHistoryPanel
                slide={currentAdaptedSlide}
                slideIndex={activeSlideIdx}
                totalSlides={deck.slides.length}
                speechRate={speechRate}
                revisions={currentScriptRevisions}
                running={effectiveRunning}
                hasTiming={hasTiming}
                loadRevisionDetail={api.prepGetScriptRevision}
                onRestoreScriptRevision={handleRestoreCurrentScriptRevision}
              />
            )}
            </ErrorBoundary>
          </aside>
        </div>

        {/* ── Dialogs (Brief, External Sync & Knowledge Base Fact-Check Drawer) ── */}
        <BriefDialog deck={deck} wikis={wikis} open={briefOpen} onClose={() => setBriefOpen(false)} />
        <SyncDialog
          deck={deck}
          drift={drift}
          open={syncOpen && !effectiveRunning}
          onClose={() => setSyncOpen(false)}
          onStart={(pictures) => {
            if (guardScriptKey()) {
              void api.syncDeck(pictures).catch((err) => message.error(cleanRpcError(err)));
            }
          }}
        />
        <Drawer
          open={factCheckOpen}
          onClose={() => setFactCheckOpen(false)}
          width={520}
          title={
            <span
              className="studio-img-drawer-title studio-theme-scope studio-theme-portal"
              data-appearance={studioTheme.appearance}
              data-theme-id={studioTheme.themeId}
              style={studioTheme.contrastStyle}
            >
              <span>{t('口径核验与数字溯源', 'Fact Check & Provenance')}</span>
              {boundWiki && (
                <span className="studio-img-drawer-title__meta">{boundWiki.name}</span>
              )}
            </span>
          }
        >
          <div
            className="studio-theme-scope studio-theme-portal"
            data-appearance={studioTheme.appearance}
            data-theme-id={studioTheme.themeId}
            style={studioTheme.contrastStyle}
          >
            <FactCheckPanel
              report={factCheckReport}
              loading={factCheckLoading}
              wikiLinked={Boolean(deck.wikiId)}
              wikiName={boundWiki?.name}
              disabled={effectiveRunning}
              studioTheme={studioTheme}
              unlinkedAction={
                activeWikis.length > 0 ? (
                  <Dropdown
                    trigger={['click']}
                    disabled={effectiveRunning}
                    menu={{
                      items: activeWikis.map((w) => ({
                        key: w.id,
                        icon: <ProjectIcon icon={w.icon} size={13} />,
                        label: (
                          <span className="auro-menu-row">
                            <span className="auro-menu-row__label">{w.name}</span>
                            <span className="auro-menu-row__meta">
                              {tr('{0} 资料 · {1} 题', w.rawCount, w.qaCount)}
                            </span>
                          </span>
                        ),
                        onClick: () => void handleAssignWiki(w.id),
                      })),
                    }}
                  >
                    <Button size="small" type="primary" icon={<RiBookMarkedLine size={13} />}>
                      {t('绑定项目知识库', 'Link Project Knowledge Base')}
                    </Button>
                  </Dropdown>
                ) : undefined
              }
              onRunCheck={() => void runDeckFactCheck({ flush: true })}
              onJumpSlide={handleJumpFactSlide}
              onResolveConflict={handleResolveFactConflict}
              onAskFixSlide={handleAskFixFactSlide}
              canAskFixItem={(item) => item.claim.surface === 'script'}
            />
          </div>
        </Drawer>
      </div>
    );
  }),
);

// ── Read-Only Continuous-Scroll Slide Viewer ("浏览" Tab) ────────────────────
// Aligned with PPT Studio's `页面` continuous vertical scroll stage:
// warm stage canvas, full-width 16:9 paper slides, shared IntersectionObserver
// PDF canvas recycling, scroll-synced active slide, slim per-slide meta bar,
// and minimal floating canvas page HUD with quick-jump popover.

type BrowseVisibilityListener = (inView: boolean) => void;
type ObserveBrowseVisibility = (el: Element, cb: BrowseVisibilityListener) => () => void;

const BROWSE_PRIORITY_OPTIONS: { label: string; value: SlidePriority }[] = [
  { get label() { return tr('必讲'); }, value: 'must' },
  { get label() { return tr('常规'); }, value: 'normal' },
  { get label() { return tr('可略过'); }, value: 'optional' },
];

const BROWSE_PRIORITY_LABELS: Record<SlidePriority, string> = {
  get must() { return tr('必讲'); },
  get normal() { return tr('常规'); },
  get optional() { return tr('可略过'); },
};

function padSlideNum(num: number): string {
  return String(num).padStart(2, '0');
}

type StudioThemeHandle = ReturnType<typeof useStudioTheme>;

const BrowseTrimPill = memo(function BrowseTrimPill({
  deckId,
  index,
  trim,
  disabled,
  studioTheme,
}: {
  deckId: string;
  index: number;
  trim: SlideTrim;
  disabled: boolean;
  studioTheme: StudioThemeHandle;
}) {
  const locale = useUiLocale();
  const { message } = AntApp.useApp();
  const priorityOptions = useMemo(
    () => BROWSE_PRIORITY_OPTIONS.map((o) => ({ ...o })),
    [locale],
  );
  const [open, setOpen] = useState(false);
  const [brief, setBrief] = useState(trim.brief);
  const briefRef = useRef(trim.brief);
  briefRef.current = brief;

  useEffect(() => {
    setBrief(trim.brief);
    briefRef.current = trim.brief;
  }, [deckId, index, trim.brief]);

  const saveBrief = useCallback(() => {
    const trimmed = briefRef.current.trim();
    if (trimmed && trimmed !== trim.brief) {
      setBrief(trimmed);
      void api
        .setTrim(index, { ...trim, brief: trimmed, edited: true }, deckId)
        .catch((err) => message.error(cleanRpcError(err)));
    } else {
      setBrief(trim.brief);
    }
  }, [deckId, index, trim, message]);

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) saveBrief();
        setOpen(nextOpen);
      }}
      trigger="click"
      placement="bottomRight"
      arrow={false}
      content={
        <div
          className="deck-browse-trim-pop studio-theme-scope studio-theme-portal"
          data-appearance={studioTheme.appearance}
          data-theme-id={studioTheme.themeId}
          style={studioTheme.contrastStyle}
          onClick={(e) => e.stopPropagation()}
        >
          <Segmented
            size="small"
            disabled={disabled}
            options={priorityOptions}
            value={trim.priority}
            onChange={(priority) => {
              const nextBrief = briefRef.current.trim() || trim.brief;
              if (nextBrief !== briefRef.current) setBrief(nextBrief);
              void api
                .setTrim(
                  index,
                  { ...trim, brief: nextBrief, priority: priority as SlidePriority, edited: true },
                  deckId,
                )
                .catch((err) => message.error(cleanRpcError(err)));
            }}
          />
          <Input
            size="small"
            disabled={disabled}
            prefix={<span className="deck-browse-trim-pop__lbl">{tr('一句带过')}</span>}
            value={brief}
            maxLength={60}
            placeholder={tr('时间紧张时一句话带过')}
            onChange={(e) => setBrief(e.target.value)}
            onBlur={saveBrief}
            onPressEnter={(e) => {
              if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
              saveBrief();
              setOpen(false);
            }}
            aria-label={tr('一句话带过版')}
          />
        </div>
      }
    >
      <button
        type="button"
        className={`deck-browse__pill deck-browse__pill--trim is-${trim.priority}`}
        title={trim.brief ? tr('取舍：{0} · 一句带过：{1}', BROWSE_PRIORITY_LABELS[trim.priority], trim.brief) : tr('设置本页取舍优先级')}
        onClick={(e) => e.stopPropagation()}
      >
        {BROWSE_PRIORITY_LABELS[trim.priority]}
      </button>
    </Popover>
  );
});

const DeckBrowseRailItem = memo(function DeckBrowseRailItem({
  slide,
  pdf,
  page,
  active,
  live,
  liveLabel,
  observeVisibility,
  onSelect,
}: {
  slide: DeckSlide;
  pdf: PDFDocumentProxy | null;
  page: number | null;
  active: boolean;
  live: boolean;
  liveLabel: string;
  observeVisibility: ObserveBrowseVisibility;
  onSelect(slideIndex: number): void;
}) {
  useUiLocale();
  const ref = useRef<HTMLButtonElement>(null);
  const [inView, setInView] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    return observeVisibility(el, setInView);
  }, [observeVisibility]);

  useEffect(() => {
    if (active) {
      ref.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }, [active]);

  return (
    <button
      ref={ref}
      type="button"
      className={`deck-browse__thumb ${active ? 'is-active' : ''} ${slide.hidden ? 'is-hidden' : ''}`}
      aria-current={active ? 'true' : undefined}
      aria-label={tr('第 {0} 页：{1}', slide.index, slide.title || tr('无标题'))}
      title={slide.title || tr('第 {0} 页', slide.index)}
      onClick={() => onSelect(slide.index)}
    >
      <span className="deck-browse__thumb-num">
        {slide.index}
        {live && <i className="deck-browse__thumb-live" title={liveLabel} aria-hidden="true" />}
      </span>
      <span className="deck-browse__thumb-frame">
        {inView || active ? (
          <SlideImage
            doc={pdf}
            page={page}
            width={112}
            fluid
            label={slide.hidden ? tr('隐藏页') : ''}
          />
        ) : (
          <div className="slide-image deck-browse__thumb-placeholder" />
        )}
      </span>
    </button>
  );
});

const DeckBrowseRail = memo(function DeckBrowseRail({
  deck,
  pdf,
  selectedIndex,
  liveSlideNum,
  liveLabel,
  onSelect,
}: {
  deck: Deck;
  pdf: PDFDocumentProxy | null;
  selectedIndex: number;
  liveSlideNum: number | null;
  liveLabel: string;
  onSelect(slideIndex: number): void;
}) {
  useUiLocale();
  const railRef = useRef<HTMLElement>(null);
  const observerRef = useRef<IntersectionObserver | null>(null);
  const listenersRef = useRef<Map<Element, BrowseVisibilityListener>>(new Map());

  useEffect(() => {
    const rootEl = railRef.current;
    if (!rootEl || typeof IntersectionObserver === 'undefined') {
      for (const listener of listenersRef.current.values()) listener(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const listener = listenersRef.current.get(entry.target);
          if (listener) listener(entry.isIntersecting);
        }
      },
      { root: rootEl, rootMargin: '400px 0px' },
    );
    observerRef.current = observer;
    for (const el of listenersRef.current.keys()) observer.observe(el);
    return () => {
      observer.disconnect();
      observerRef.current = null;
    };
  }, []);

  const observeVisibility = useCallback<ObserveBrowseVisibility>((el, cb) => {
    if (typeof IntersectionObserver === 'undefined') {
      cb(true);
      return () => {};
    }
    listenersRef.current.set(el, cb);
    observerRef.current?.observe(el);
    return () => {
      listenersRef.current.delete(el);
      observerRef.current?.unobserve(el);
    };
  }, []);

  return (
    <nav ref={railRef} className="deck-browse__rail" aria-label={tr('页面缩略图')}>
      {deck.slides.map((slide) => (
        <DeckBrowseRailItem
          key={slide.id ?? slide.index}
          slide={slide}
          pdf={pdf}
          page={pdfPageFor(deck.slides, slide)}
          active={slide.index === selectedIndex}
          live={slide.index === liveSlideNum}
          liveLabel={liveLabel}
          observeVisibility={observeVisibility}
          onSelect={onSelect}
        />
      ))}
    </nav>
  );
});

const DeckBrowseSlideCard = memo(function DeckBrowseSlideCard({
  slide,
  pdf,
  page,
  slideWidth,
  active,
  observeVisibility,
  registerSlideEl,
  onClickSlide,
}: {
  slide: DeckSlide;
  pdf: PDFDocumentProxy | null;
  page: number | null;
  slideWidth: number;
  active: boolean;
  observeVisibility: ObserveBrowseVisibility;
  registerSlideEl(slideIndex: number, el: HTMLElement | null): void;
  onClickSlide(slideIndex: number): void;
}) {
  useUiLocale();
  const cardRef = useRef<HTMLDivElement>(null);
  const [inView, setInView] = useState(false);

  useEffect(() => {
    const el = cardRef.current;
    registerSlideEl(slide.index, el);
    if (!el) return () => registerSlideEl(slide.index, null);
    const unobserve = observeVisibility(el, setInView);
    return () => {
      unobserve();
      registerSlideEl(slide.index, null);
    };
  }, [slide.index, observeVisibility, registerSlideEl]);

  return (
    <div
      ref={cardRef}
      data-browse-slide={slide.index}
      className={`deck-browse__paper ${active ? 'is-active' : ''} ${slide.hidden ? 'is-hidden' : ''}`}
      role="button"
      tabIndex={0}
      aria-current={active ? 'true' : undefined}
      aria-label={tr('第 {0} 页：{1}', slide.index, slide.title || tr('无标题'))}
      onClick={() => onClickSlide(slide.index)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onClickSlide(slide.index);
        }
      }}
    >
      {inView || active ? (
        <SlideImage
          doc={pdf}
          page={page}
          width={slideWidth}
          fluid
          label={slide.hidden ? tr('隐藏页不会导出画面') : ''}
        />
      ) : (
        <div
          className="slide-image deck-browse__placeholder"
          style={{ width: '100%', aspectRatio: '16 / 9' }}
        />
      )}
    </div>
  );
});

const DeckBrowseView = memo(function DeckBrowseView({
  deck,
  pdf,
  selected,
  liveSlideNum,
  showing,
  scripts,
  notices,
  running,
  studioTheme,
  onSelectSlide,
  onOpenScriptForSlide,
  onBringSlideToChat,
}: {
  deck: Deck;
  pdf: PDFDocumentProxy | null;
  selected: DeckSlide;
  liveSlideNum: number | null;
  showing: boolean;
  scripts: ScriptOps;
  notices: ReactNode;
  running: boolean;
  studioTheme: StudioThemeHandle;
  onSelectSlide(index: number): void;
  onOpenScriptForSlide(index: number): void;
  onBringSlideToChat(zeroIdx: number): void;
}) {
  useUiLocale();
  const scrollRef = useRef<HTMLDivElement>(null);
  const observerRef = useRef<IntersectionObserver | null>(null);
  const listenersRef = useRef<Map<Element, BrowseVisibilityListener>>(new Map());
  const slideElsRef = useRef<Map<number, HTMLElement>>(new Map());

  const [slideWidth, setSlideWidth] = useState(860);
  const [widthMeasured, setWidthMeasured] = useState(false);
  const [notesOpen, setNotesOpen] = useState(false);
  const [jumpOpen, setJumpOpen] = useState(false);

  // Guard refs so scroll-sync and programmatic scroll never fight each other.
  const scrollLockUntilRef = useRef(0);
  const lastScrollSelectedRef = useRef<number | null>(null);
  const skipScrollForSelectedRef = useRef<number | null>(null);
  const hasInitialScrolledRef = useRef(false);
  const scrollRafRef = useRef<number | null>(null);

  const selectedIndexRef = useRef(selected.index);
  selectedIndexRef.current = selected.index;
  const slidesRef = useRef(deck.slides);
  slidesRef.current = deck.slides;
  const onSelectSlideRef = useRef(onSelectSlide);
  onSelectSlideRef.current = onSelectSlide;

  const indexes = useMemo(() => deck.slides.map((s) => s.index), [deck.slides]);
  const at = Math.max(0, indexes.indexOf(selected.index));
  const liveLabel = showing ? tr('放映中') : tr('PPT 当前页');
  const hasTiming = Boolean(deck.timing);
  const learned = Boolean(deck.timing?.learned);
  const selectedPlan = deck.timing?.slides[selected.index];
  const selectedNotes = selected.notes?.trim() ?? '';
  const selectedIsLive = selected.index === liveSlideNum;
  const hasTopMetaControls =
    selectedIsLive ||
    (hasTiming && !selected.hidden && Boolean(selectedPlan)) ||
    (Boolean(selected.trim) && !selected.hidden) ||
    selectedNotes.length > 0;

  // Reset initial-scroll flag & popovers on deck switch.
  useEffect(() => {
    hasInitialScrolledRef.current = false;
    setNotesOpen(false);
    setJumpOpen(false);
  }, [deck.id]);

  // Close active-slide notes popover when switching slides.
  useEffect(() => {
    setNotesOpen(false);
  }, [selected.index]);

  // Shared IntersectionObserver (800px overscan) recycles off-screen PDF canvases cleanly.
  useEffect(() => {
    const rootEl = scrollRef.current;
    if (!rootEl || typeof IntersectionObserver === 'undefined') {
      for (const listener of listenersRef.current.values()) listener(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const listener = listenersRef.current.get(entry.target);
          if (listener) listener(entry.isIntersecting);
        }
      },
      { root: rootEl, rootMargin: '800px 0px' },
    );
    observerRef.current = observer;
    for (const el of listenersRef.current.keys()) observer.observe(el);
    return () => {
      observer.disconnect();
      observerRef.current = null;
    };
  }, []);

  const observeVisibility = useCallback<ObserveBrowseVisibility>((el, cb) => {
    if (typeof IntersectionObserver === 'undefined') {
      cb(true);
      return () => {};
    }
    listenersRef.current.set(el, cb);
    observerRef.current?.observe(el);
    return () => {
      listenersRef.current.delete(el);
      observerRef.current?.unobserve(el);
    };
  }, []);

  const registerSlideEl = useCallback((slideIndex: number, el: HTMLElement | null) => {
    if (el) slideElsRef.current.set(slideIndex, el);
    else slideElsRef.current.delete(slideIndex);
  }, []);

  // Measure available stage width using Studio deck-stage.js continuous-scroll sizing formula.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    let rafId: number | null = null;
    const measure = () => {
      const vw = el.clientWidth;
      const vh = el.clientHeight;
      if (!vw || !vh) return;
      const padX = Math.min(36, Math.max(18, Math.round(vw * 0.04)));
      const availW = Math.max(240, vw - padX * 2);
      const maxWForHeight = Math.max(
        Math.round(availW * 0.76),
        Math.round(Math.max(360, vh - 56) * (16 / 9) * 0.94),
      );
      const displayW = Math.round(Math.min(availW, Math.max(760, maxWForHeight), 1280));
      const clamped = Math.max(240, Math.min(availW, displayW));
      setSlideWidth((prev) => (prev === clamped ? prev : clamped));
      setWidthMeasured(true);
    };
    const schedule = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        measure();
      });
    };
    const observer = new ResizeObserver(schedule);
    observer.observe(el);
    measure();
    return () => {
      observer.disconnect();
      if (rafId !== null) window.cancelAnimationFrame(rafId);
    };
  }, []);

  const scrollToSlide = useCallback((slideIndex: number, smooth: boolean) => {
    const scrollEl = scrollRef.current;
    const itemEl = slideElsRef.current.get(slideIndex);
    if (!scrollEl || !itemEl) return;
    const stageRect = scrollEl.getBoundingClientRect();
    const itemRect = itemEl.getBoundingClientRect();
    const slideTop = itemRect.top - stageRect.top + scrollEl.scrollTop;
    const viewH = scrollEl.clientHeight || window.innerHeight;
    const itemH = itemRect.height;
    const offset =
      itemH < viewH * 0.78
        ? Math.min(44, Math.max(18, Math.round((viewH - itemH) * 0.18)))
        : 18;
    const targetTop = Math.max(0, Math.round(slideTop - offset));
    scrollLockUntilRef.current = performance.now() + (smooth ? 420 : 140);
    scrollEl.scrollTo({ top: targetTop, behavior: smooth ? 'smooth' : 'auto' });
  }, []);

  // Land immediately on the active slide when entering the "浏览" tab (zero animation flash).
  useLayoutEffect(() => {
    if (!widthMeasured || hasInitialScrolledRef.current) return;
    hasInitialScrolledRef.current = true;
    if (selected.index !== deck.slides[0]?.index) {
      scrollToSlide(selected.index, false);
    }
  }, [widthMeasured, deck.id, deck.slides, selected.index, scrollToSlide]);

  // Smoothly scroll when `selected.index` changes externally (rail click, keyboard, HUD, PowerPoint, AI).
  useEffect(() => {
    if (!hasInitialScrolledRef.current) return;
    if (lastScrollSelectedRef.current === selected.index) {
      lastScrollSelectedRef.current = null;
      return;
    }
    if (skipScrollForSelectedRef.current === selected.index) {
      skipScrollForSelectedRef.current = null;
      return;
    }
    scrollToSlide(selected.index, true);
  }, [selected.index, scrollToSlide]);

  // User scroll -> update active slide smoothly (matching Studio deck-stage.js anchor heuristic).
  const syncActiveFromScroll = useCallback(() => {
    const scrollEl = scrollRef.current;
    if (!scrollEl) return;
    if (performance.now() < scrollLockUntilRef.current) return;
    const slides = slidesRef.current;
    if (slides.length === 0) return;

    const stageRect = scrollEl.getBoundingClientRect();
    if (!stageRect.height) return;

    let bestIndex = selectedIndexRef.current;
    const atTop = scrollEl.scrollTop <= 8;
    const atBottom = scrollEl.scrollTop + scrollEl.clientHeight >= scrollEl.scrollHeight - 10;

    if (atTop) {
      bestIndex = slides[0].index;
    } else if (atBottom) {
      bestIndex = slides[slides.length - 1].index;
    } else {
      const anchorY = stageRect.top + Math.min(stageRect.height * 0.36, 260);
      let bestDist = Infinity;
      for (const s of slides) {
        const el = slideElsRef.current.get(s.index);
        if (!el) continue;
        const r = el.getBoundingClientRect();
        if (!r.height) continue;
        const focalY = r.top + r.height * 0.45;
        const dist = Math.abs(focalY - anchorY);
        if (dist < bestDist) {
          bestDist = dist;
          bestIndex = s.index;
        }
      }
    }

    if (bestIndex !== selectedIndexRef.current) {
      skipScrollForSelectedRef.current = null;
      lastScrollSelectedRef.current = bestIndex;
      onSelectSlideRef.current(bestIndex);
    }
  }, []);

  const handleScroll = useCallback(() => {
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = window.requestAnimationFrame(() => {
      scrollRafRef.current = null;
      syncActiveFromScroll();
    });
  }, [syncActiveFromScroll]);

  useEffect(
    () => () => {
      if (scrollRafRef.current !== null) {
        window.cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = null;
      }
    },
    [],
  );

  // Clicking a slide card on the stage selects it; skip jarring scroll if already comfortably framed.
  const handleClickSlide = useCallback((slideIndex: number) => {
    if (slideIndex === selectedIndexRef.current) return;
    const scrollEl = scrollRef.current;
    const itemEl = slideElsRef.current.get(slideIndex);
    if (scrollEl && itemEl) {
      const stageRect = scrollEl.getBoundingClientRect();
      const itemRect = itemEl.getBoundingClientRect();
      const visibleTop = Math.max(stageRect.top, itemRect.top);
      const visibleBot = Math.min(stageRect.bottom, itemRect.bottom);
      const visibleFrac = itemRect.height > 0 ? Math.max(0, visibleBot - visibleTop) / itemRect.height : 0;
      if (visibleFrac >= 0.72) {
        skipScrollForSelectedRef.current = slideIndex;
      }
    }
    onSelectSlideRef.current(slideIndex);
  }, []);

  // Clicking a thumbnail in the left rail always selects & smoothly scrolls to that slide.
  const handleRailSelect = useCallback(
    (slideIndex: number) => {
      skipScrollForSelectedRef.current = null;
      if (slideIndex === selectedIndexRef.current) {
        scrollToSlide(slideIndex, true);
      } else {
        onSelectSlideRef.current(slideIndex);
      }
    },
    [scrollToSlide],
  );

  const handleStep = useCallback(
    (delta: -1 | 1) => {
      const nextPos = Math.max(0, Math.min(indexes.length - 1, at + delta));
      const target = indexes[nextPos];
      if (target !== undefined) onSelectSlideRef.current(target);
    },
    [indexes, at],
  );

  const jumpToFirstSlide = useCallback(() => {
    const first = slidesRef.current[0];
    if (!first) return;
    skipScrollForSelectedRef.current = null;
    if (first.index === selectedIndexRef.current) {
      scrollToSlide(first.index, true);
    } else {
      onSelectSlideRef.current(first.index);
    }
  }, [scrollToSlide]);

  // Shortcut `R` -> jump back to slide 1 (matches Studio `deck-stage.js` 首页 R).
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key !== 'r' && e.key !== 'R') return;
      if (
        document.querySelector(
          '.settings-modal-backdrop, .tpl-modal-backdrop, .wk-ed-sheet-backdrop, .ant-modal-wrap:not([style*="display: none"]), .ant-drawer-open, .ant-popover:not(.ant-popover-hidden), .ant-dropdown:not(.ant-dropdown-hidden)',
        )
      ) {
        return;
      }
      const target = e.target instanceof Element ? e.target : null;
      if (
        target?.closest(
          'input, textarea, [contenteditable], .ant-select, .ant-popover, .ant-modal, .ant-dropdown, .ant-drawer, .settings-modal-backdrop',
        )
      ) {
        return;
      }
      e.preventDefault();
      jumpToFirstSlide();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [jumpToFirstSlide]);

  return (
    <div className="deck-browse">
      {/* Left Thumbnail Rail (1-to-1 match with Studio deck-stage.js rail) */}
      <DeckBrowseRail
        deck={deck}
        pdf={pdf}
        selectedIndex={selected.index}
        liveSlideNum={liveSlideNum}
        liveLabel={liveLabel}
        onSelect={handleRailSelect}
      />

      {/* Right Stage Column: pure continuous slide canvas + top-right & bottom-center pills */}
      <div className="deck-browse__stage-wrap">
        <div
          ref={scrollRef}
          className="deck-browse__scroll"
          onScroll={handleScroll}
          onWheel={() => {
            // User wheel immediately supersedes any in-flight programmatic smooth scroll.
            scrollLockUntilRef.current = 0;
          }}
          onPointerDown={(e) => {
            // Dragging the scrollbar directly immediately supersedes programmatic scroll.
            if (e.target === scrollRef.current) scrollLockUntilRef.current = 0;
          }}
        >
          {notices && (
            <div className="deck-browse__notices" style={{ maxWidth: slideWidth }}>
              {notices}
            </div>
          )}

          <div className="deck-browse__list" style={{ width: slideWidth }}>
            {deck.slides.map((slide) => (
              <DeckBrowseSlideCard
                key={slide.id ?? slide.index}
                slide={slide}
                pdf={pdf}
                page={pdfPageFor(deck.slides, slide)}
                slideWidth={slideWidth}
                active={slide.index === selected.index}
                observeVisibility={observeVisibility}
                registerSlideEl={registerSlideEl}
                onClickSlide={handleClickSlide}
              />
            ))}
          </div>
        </div>

        {/* Unobtrusive Top-Right Floating Pill (matches Studio canvas top-right action pill) */}
        <div className="deck-browse__top-actions" role="toolbar" aria-label={tr('当前页快捷操作')}>
          {selectedIsLive && (
            <span className="deck-browse__top-live">
              <i aria-hidden="true" />
              {liveLabel}
            </span>
          )}

          {hasTiming && !selected.hidden && selectedPlan && (
            <BudgetControl
              deckId={deck.id}
              slide={selected}
              plan={selectedPlan}
              scripts={scripts}
              learned={learned}
            />
          )}

          {selected.trim && !selected.hidden && (
            <BrowseTrimPill
              deckId={deck.id}
              index={selected.index}
              trim={selected.trim}
              disabled={running}
              studioTheme={studioTheme}
            />
          )}

          {selectedNotes.length > 0 && (
            <Popover
              open={notesOpen}
              onOpenChange={setNotesOpen}
              trigger="click"
              placement="bottomRight"
              arrow={false}
              content={
                <div
                  className="deck-browse__notes-pop studio-theme-scope studio-theme-portal"
                  data-appearance={studioTheme.appearance}
                  data-theme-id={studioTheme.themeId}
                  style={studioTheme.contrastStyle}
                >
                  <div className="deck-browse__notes-pop-head">
                    <RiStickyNoteLine size={13} />
                    <span>{tr('P{0} · PPT 备注', padSlideNum(selected.index))}</span>
                  </div>
                  <p>{selectedNotes}</p>
                </div>
              }
            >
              <button
                type="button"
                className={`deck-browse__top-btn ${notesOpen ? 'is-active' : ''}`}
                aria-expanded={notesOpen}
                title={tr('查看当前页 PPT 演讲者备注')}
              >
                <RiStickyNoteLine size={13} />
                <span>{tr('备注')}</span>
              </button>
            </Popover>
          )}

          {hasTopMetaControls && <span className="deck-browse__top-sep" aria-hidden="true" />}

          <Tooltip title={tr('切到讲稿分镜台编辑当前页口播稿')} placement="bottom">
            <button
              type="button"
              className="deck-browse__top-btn"
              onClick={() => onOpenScriptForSlide(selected.index)}
            >
              <RiFileTextLine size={13} />
              <span>{tr('看讲稿')}</span>
            </button>
          </Tooltip>

          <Tooltip title={tr('引用当前页到右侧讲稿助手')} placement="bottom">
            <button
              type="button"
              className="deck-browse__top-btn"
              onClick={() => onBringSlideToChat(at)}
            >
              <RiChatNewLine size={13} />
              <span>{tr('@对话')}</span>
            </button>
          </Tooltip>
        </div>

        {/* Bottom-Center Floating Pill Dock (exact 1-to-1 Studio deck-stage.js overlay) */}
        {deck.slides.length > 0 && (
          <div className="deck-browse__hud" role="toolbar" aria-label={tr('页面导航')}>
            <button
              type="button"
              className="deck-browse__hud-btn"
              aria-label={tr('上一页')}
              title={tr('上一页 (←)')}
              disabled={at <= 0}
              onClick={() => handleStep(-1)}
            >
              <RiArrowLeftSLine size={15} />
            </button>

            <Popover
              open={jumpOpen}
              onOpenChange={setJumpOpen}
              trigger="click"
              placement="top"
              arrow={false}
              content={
                <div
                  className="deck-browse__jump-list studio-theme-scope studio-theme-portal"
                  data-appearance={studioTheme.appearance}
                  data-theme-id={studioTheme.themeId}
                  style={studioTheme.contrastStyle}
                  role="listbox"
                  aria-label={tr('快速跳转到页面')}
                >
                  {deck.slides.map((s) => {
                    const isCurrent = s.index === selected.index;
                    const isLive = s.index === liveSlideNum;
                    return (
                      <button
                        key={s.id ?? s.index}
                        type="button"
                        role="option"
                        aria-selected={isCurrent}
                        className={`deck-browse__jump-row ${isCurrent ? 'is-active' : ''}`}
                        onClick={() => {
                          setJumpOpen(false);
                          handleRailSelect(s.index);
                        }}
                      >
                        <span className="deck-browse__jump-no">{s.index}</span>
                        <span className="deck-browse__jump-title">{s.title || tr('（无标题）')}</span>
                        {isLive && <span className="deck-browse__jump-live" title={liveLabel} />}
                        {isCurrent && <RiCheckLine size={13} className="deck-browse__jump-check" />}
                      </button>
                    );
                  })}
                </div>
              }
            >
              <button
                type="button"
                className="deck-browse__hud-count"
                title={tr('点击快速跳转页面')}
              >
                <span className="deck-browse__hud-cur">{at + 1}</span>
                <span className="deck-browse__hud-sep">/</span>
                <span className="deck-browse__hud-total">{deck.slides.length}</span>
              </button>
            </Popover>

            <button
              type="button"
              className="deck-browse__hud-btn"
              aria-label={tr('下一页')}
              title={tr('下一页 (→)')}
              disabled={at >= deck.slides.length - 1}
              onClick={() => handleStep(1)}
            >
              <RiArrowRightSLine size={15} />
            </button>

            <span className="deck-browse__hud-div" aria-hidden="true" />

            <button
              type="button"
              className="deck-browse__hud-reset"
              aria-label={tr('回到首页')}
              title={tr('回到第 1 页 (R)')}
              onClick={jumpToFirstSlide}
            >
              <span>{tr('首页')}</span>
              <kbd className="deck-browse__hud-kbd">R</kbd>
            </button>
          </div>
        )}
      </div>
    </div>
  );
});
