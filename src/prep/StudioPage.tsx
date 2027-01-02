import { useDeckLocale, useUiLocale } from '../shared/useUiLocale';
import { displayElementRole } from '../../electron/studio-locale';
import { tr, uiLocale } from '../../electron/i18n';
import {
  RiAddLine,
  RiBookMarkedLine,
  RiBookmarkLine,
  RiErrorWarningLine,
  RiArrowDownLine,
  RiArrowDownSLine,
  RiArrowGoBackLine,
  RiArrowGoForwardLine,
  RiArrowLeftLine,
  RiAttachment2,
  RiChatNewLine,
  RiCheckDoubleLine,
  RiCheckLine,
  RiCloseLine,
  RiCropLine,
  RiDeleteBinLine,
  RiDownload2Line,
  RiEqualizerLine,
  RiFileList2Line,
  RiFileTextLine,
  RiFilmLine,
  RiHistoryLine,
  RiHtml5Line,
  RiImage2Line,
  RiLayoutMasonryLine,
  RiLoader4Line,
  RiMagicLine,
  RiMicLine,
  RiMoreFill,
  RiPauseFill,
  RiPlayFill,
  RiRefreshLine,
  RiSettings3Line,
  RiShieldCheckLine,
  RiSlideshowLine,
  RiSparkling2Line,
  RiUpload2Line,
  RiUploadCloud2Line,
} from '@remixicon/react';
import {
  App as AntApp,
  Button,
  Checkbox,
  Drawer,
  Dropdown,
  Input,
  Modal,
  Popconfirm,
  Popover,
  Space,
  Switch,
  Tag,
  Tooltip,
} from 'antd';
import type { MenuProps } from 'antd';
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react';
import { ApiKeyBanner, describeMissingEngine } from './shared/ApiKeyNotice';
import { DisplayLayoutPicker } from './shared/DisplayLayoutPicker';
import { isChannelModelReady } from './studio/channelModel';
import { cleanRpcError } from './shared/cleanRpcError';
import { useStudioFileDrop } from './studio/useStudioFileDrop';
import type {
  AssetKind,
  AssetScope,
  AssetSummary,
  ImageGenSettingsView,
  LlmProfileView,
  LlmSettingsView,
  PptStyleId,
  ScriptStyleSettings,
  SettingsPatch,
  SlideCards,
  SlideRevisionMeta,
  SlideScriptRevisionMeta,
  SpeakingTone,
  StudioAgentSettingsView,
  StudioAnswerAskPayload,
  StudioAssetRef,
  StudioChatChannel,
  StudioChatMessage,
  StudioEditScope,
  StudioGenerateScriptsOptions,
  DeckFactCheckItem,
  DeckFactCheckReport,
  DeckPlaybookId,
  StudioBackflowBriefCandidate,
  StudioHubAttachment,
  StudioMessageAttachment,
  StudioScriptRewriteAction,
  StyleCatalog,
  StudioOutline,
  StudioOutdatedAssetRef,
  ShortcutBindings,
  StudioRefTarget,
  StudioSlide,
  StudioState,
  StudioSyncPreview,
  TtsSettingsView,
  WikiSummary,
} from '../../electron/types';
import { api } from '../api';
import { useOptionalAssetLibraryContext } from './assets/AssetLibraryContext';
import { AssetSelect, type AssetSelectOption } from './assets/AssetSelect';
import {
  ASSET_KIND_META,
  ASSET_KIND_ORDER,
  assetToHubAttachment,
  deriveDisplayNameFromFilename,
  inferAssetKindFromFileName,
} from './assets/assetUrl';
import { LazyAssetPickerModal as AssetPickerModal } from './studio/LazyAssetPickerModal';
import { copyTextToClipboard } from '../shared/clipboard';
import { formatShortcutLabel } from '../shared/platform';
import { ProjectIcon } from './projects/ProjectIcon';
import { hasBlockingOverlayOpen } from '../shared/overlayGuard';
import { createCanvasSync, createPointProgress } from '../../electron/studio-canvas-sync';
import { pointCommand, resolveStudioRefTarget } from '../../electron/studio-ref-target';
import { SidebarIcon } from './SidebarIcon';
import { TopbarMiniButton } from './TopbarMiniButton';
import {
  clearStudioProjectPersistence,
  getSession,
  isBoolean,
  isNonEmptyString,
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
import { CheckPopover, type CheckPopoverTab } from './studio/CheckPopover';
import {
  buildFactCheckFixPrompt,
  countAttentionFactIssues,
  countUrgentFactIssues,
} from './studio/FactCheckPanel';
import { ElapsedClock } from './studio/ElapsedClock';
import {
  ImageCenterDrawerBody,
  resolveSlotDefaultKind,
  type ImageCenterDrawerHandle,
} from './studio/ImageCenter';
import { LayoutSwitcherPopover } from './studio/LayoutSwitcher';
import { LivePrepAuraStage } from './studio/LivePrepAuraStage';
import { OutlineEditor } from './studio/OutlineEditor';
import { FlowNumber } from './shared/FlowNumber';
import { CanvasFloat } from './studio/CanvasFloat';
import {
  PointEditCapsule,
  type PointPickState,
} from './studio/PointEditCapsule';
import {
  issuesOf,
  readGuestMessage,
  sanitizeRect,
  type CanvasCommand,
  type LiveIssue,
  type SelectedCanvasBlock,
} from './studio/protocol';
import { ScriptHistoryPanel } from './studio/ScriptHistoryPanel';
import { ScriptStoryboardView, type ScriptStoryboardHandle } from './studio/ScriptStoryboardView';
import { SlideInspectorPanel } from './studio/SlideInspectorPanel';
import { StudioComposer, type StudioComposerHandle } from './studio/StudioComposer';
import { StudioHubRoute, type StudioPageProps } from './studio/StudioHubRoute';
import {
  extractVideoPosterAndMeta,
  formatVideoDuration,
  verifyAndCommitStagedVideo,
} from './studio/videoPoster';
import { TemplateSpecView } from './studio/TemplateSpecView';
import { TimelineMinimap } from './studio/TimelineMinimap';
import { TweaksPanel } from './studio/TweaksPanel';
import { type StudioThemeState } from './studio/studioTheme';
import { useStudioActiveTurn } from './studio/useStudioState';
import './studio/studio-tokens.css';
import './studio.css';
import './studio/studio-theme.css';
import './shared/chat-shared.css';

const STUDIO_CANVAS_ORIGIN = 'studio://project';
const t = (zh: string, en: string) => (uiLocale() === 'en' ? en : zh);
const EMPTY_SLIDES: StudioSlide[] = [];
const EMPTY_MESSAGES: StudioChatMessage[] = [];
const EMPTY_REVISIONS: SlideRevisionMeta[] = [];
const EMPTY_SCRIPT_REVISIONS: SlideScriptRevisionMeta[] = [];
const WORKBENCH_WIDTH_STORAGE_KEY = 'auro.studio.workbenchWidth';
const WORKBENCH_DEFAULT_WIDTH = 368;
const WORKBENCH_MIN_WIDTH = 320;
const WORKBENCH_MAX_WIDTH = 560;
const WORKBENCH_MIN_STAGE_WIDTH = 440;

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

function clampSlideIndex(value: unknown, fallback: number, slideCount: number): number {
  const maxIdx = Math.max(0, slideCount - 1);
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    return Math.max(0, Math.min(maxIdx, fallback));
  }
  return Math.max(0, Math.min(maxIdx, value));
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

export type StudioStep = 'outline' | 'slides' | 'script';
export type StudioRightTab = 'chat' | 'inspector' | 'script-history';

const STUDIO_STEPS = ['outline', 'slides', 'script'] as const satisfies readonly StudioStep[];
const STUDIO_RIGHT_TABS = ['chat', 'inspector', 'script-history'] as const satisfies readonly StudioRightTab[];
const STUDIO_EDIT_SCOPES = ['active-slide', 'all-slides'] as const satisfies readonly StudioEditScope[];
const isStudioStep = oneOf(STUDIO_STEPS);
const isStudioRightTab = oneOf(STUDIO_RIGHT_TABS);
const isStudioEditScope = oneOf(STUDIO_EDIT_SCOPES);

interface PersistedStudioProjectState {
  activeSlideIndex: number;
  step: StudioStep;
}

interface StudioProjectUiSession {
  rightTab: StudioRightTab;
  editScope: StudioEditScope;
  scriptEditScope?: StudioEditScope;
  expandedOutlineId: string | null;
}

function isPersistedStudioProjectState(v: unknown): v is PersistedStudioProjectState {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as PersistedStudioProjectState).activeSlideIndex === 'number' &&
    Number.isInteger((v as PersistedStudioProjectState).activeSlideIndex) &&
    isStudioStep((v as PersistedStudioProjectState).step)
  );
}

type Props = StudioPageProps;
export type { StudioPageProps };

// Sentence frames for the empty chat: clicking one fills the composer (never sends) and selects
// the first "…" so the user types straight over it.
const COMPOSER_STARTERS: Array<{ label: string; text: string }> = [
  {
    get label() { return tr('主题 · 听众 · 时长'); },
    get text() { return tr('帮我规划一份《…》汇报 PPT，听众是…，讲演约 15 分钟、答辩 10 分钟。'); },
  },
  {
    get label() { return tr('按已导入的资料出大纲'); },
    get text() { return tr('根据我导入的参考资料，梳理一份约 12 页的方案汇报大纲，重点突出…。'); },
  },
  {
    get label() { return tr('强调指标与落地路线'); },
    get text() { return tr('汇报主题是…，请重点讲清业务痛点、量化收益指标和分阶段落地路线，约 12 页。'); },
  },
];

function visibleNumberToSlideIndex(slides: StudioSlide[], visibleOneBased: number): number {
  if (visibleOneBased <= 0) return 0;
  let count = 0;
  for (let i = 0; i < slides.length; i++) {
    if (!slides[i].skip) {
      count += 1;
      if (count === visibleOneBased) return i;
    }
  }
  return Math.max(0, Math.min(slides.length - 1, visibleOneBased - 1));
}

function formatBriefChars(chars: number): string {
  if (chars >= 10000) return tr('{0} 万字', (chars / 10000).toFixed(1));
  if (chars >= 1000) return tr('{0}k 字', (chars / 1000).toFixed(1));
  return tr('{0} 字', chars);
}

export function StudioPage(props: Props) {
  return <StudioHubRoute {...props} />;
}

const LiveRunHeadline = memo(function LiveRunHeadline({
  projectId,
  fallbackTurn,
  fallbackChannel,
  progress,
  className,
  ellipsis = false,
}: {
  projectId: string | undefined;
  fallbackTurn: StudioChatMessage | null | undefined;
  fallbackChannel: StudioChatChannel | null | undefined;
  progress: StudioState['progress'];
  className: string;
  ellipsis?: boolean;
}) {
  useUiLocale();
  const { activeTurn } = useStudioActiveTurn(projectId, fallbackTurn, fallbackChannel);
  const raw = deriveActiveRunHeadline(activeTurn, progress);
  const text = ellipsis ? `${raw.replace(/[…。.]+$/, '')}…` : raw;
  return (
    <span className={className} title={ellipsis ? text : undefined}>
      {text}
    </span>
  );
});

const LivePrepAuraStageHost = memo(function LivePrepAuraStageHost(
  props: Omit<ComponentProps<typeof LivePrepAuraStage>, 'activeShortStatus'> & {
    projectId: string | undefined;
    fallbackChannel: StudioChatChannel | null | undefined;
  },
) {
  useUiLocale();
  const { projectId, fallbackChannel, activeTurn: fallbackTurn, progress, ...rest } = props;
  const { activeTurn } = useStudioActiveTurn(projectId, fallbackTurn, fallbackChannel);
  const activeShortStatus = deriveActiveRunHeadline(activeTurn, progress);
  return (
    <LivePrepAuraStage
      {...rest}
      progress={progress}
      activeTurn={activeTurn}
      activeShortStatus={activeShortStatus}
    />
  );
});

const StudioChatMessageItem = memo(function StudioChatMessageItem(
  props: ComponentProps<typeof ChatMessageRow> & {
    isLiveTurn: boolean;
    liveChannel: StudioChatChannel | null | undefined;
    onLiveDelta?: () => void;
  },
) {
  const { isLiveTurn, liveChannel, onLiveDelta, message, projectId, ...rest } = props;
  const { activeTurn } = useStudioActiveTurn(projectId, message, liveChannel, isLiveTurn);
  const liveMsg = isLiveTurn && activeTurn && activeTurn.id === message.id ? activeTurn : message;
  useEffect(() => {
    if (isLiveTurn && liveMsg) onLiveDelta?.();
  }, [isLiveTurn, liveMsg, onLiveDelta]);
  return <ChatMessageRow {...rest} projectId={projectId} message={liveMsg} />;
});

const StudioComposerWithLiveStatus = memo(function StudioComposerWithLiveStatus(
  props: ComponentProps<typeof StudioComposer> & {
    composerRef: RefObject<StudioComposerHandle>;
    liveProjectId: string | undefined;
    fallbackTurn: StudioChatMessage | null | undefined;
    fallbackChannel: StudioChatChannel | null | undefined;
    progress: StudioState['progress'];
    showOtherChannelStatus: boolean;
  },
) {
  useUiLocale();
  const {
    composerRef,
    liveProjectId,
    fallbackTurn,
    fallbackChannel,
    progress,
    showOtherChannelStatus,
    ...rest
  } = props;
  const { activeTurn } = useStudioActiveTurn(
    liveProjectId,
    fallbackTurn,
    fallbackChannel,
    showOtherChannelStatus,
  );
  const otherChannelStatus = showOtherChannelStatus
    ? deriveActiveRunHeadline(activeTurn, progress)
    : undefined;
  return <StudioComposer ref={composerRef} {...rest} otherChannelStatus={otherChannelStatus} />;
});

export function StudioWorkspace({
  studio,
  preferredStyle,
  launchTokenKey,
  onConsumeLaunchToken,
  studioTheme,
  returnProject,
  onPreferredStyleChange: setPreferredStyle,
  onOpenTemplates,
  onOpenSearch,
  onBackToHub,
  hasKey,
  wikis = [],
  llmModel,
  llmSettings,
  llmProfiles,
  activeLlmProfileId,
  studioAgent,
  speechRate,
  speakingTone,
  scriptStyle,
  ttsSettings,
  imageGen,
  shortcuts,
  inShow,
  sidebarCollapsed = false,
  onCollapseMini,
  onOpenSettings,
  onOpenEngineSettings,
  onOpenTtsSettings,
  onSyncedToPrep,
}: Omit<Props, 'hubTrigger' | 'openInWorkbench' | 'launchRequest' | 'onConsumeLaunchRequest' | 'onReturnToProject'> & {
  studio: StudioState;
  preferredStyle: PptStyleId;
  launchTokenKey: string | null;
  onConsumeLaunchToken(key: string): void;
  studioTheme: StudioThemeState;
  onPreferredStyleChange(next: PptStyleId): void;
  onBackToHub(): void;
}) {
  const { message, modal } = AntApp.useApp();
  const { project, catalogs, running, canInterject, progress, activeTurn, activeTurnChannel, deckUrl, slots } = studio;
  const isTemplateProject = project?.kind === 'template';
  const assetLib = useOptionalAssetLibraryContext();
  const assetLibraryVersionKey = useMemo(() => {
    const list = assetLib?.assets;
    if (!list || list.length === 0) return '';
    return list.map((a) => `${a.id}:${a.updatedAt}`).join('|');
  }, [assetLib?.assets]);
  const [outdatedAssets, setOutdatedAssets] = useState<StudioOutdatedAssetRef[]>([]);
  const [syncingOutdatedAssets, setSyncingOutdatedAssets] = useState(false);
  const [draggingLibraryAsset, setDraggingLibraryAsset] = useState(false);
  const outdatedCheckSeqRef = useRef(0);

  const initialSavedProjectState = useMemo(
    () =>
      project?.id
        ? readLru<PersistedStudioProjectState>(
            PERSIST_KEYS.studioProjectState,
            project.id,
            isPersistedStudioProjectState,
          )
        : undefined,
    // StudioWorkspace is keyed by project?.id, so read once on mount for this project
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [project?.id],
  );

  const projectUiSessionKey = project?.id
    ? `${SESSION_KEYS.studioProjectUiPrefix}:${project.id}`
    : null;
  const initialProjectUi = useMemo(
    () =>
      projectUiSessionKey
        ? getSession<Partial<StudioProjectUiSession> | null>(projectUiSessionKey, null)
        : null,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [projectUiSessionKey],
  );

  const [step, setStep] = useState<StudioStep>(() => {
    const hasSlidesInit = Boolean(project && project.slides.length > 0 && deckUrl);
    const hasOutlineInit = Boolean(project?.outline && project.outline.slides.length > 0);
    const isTplInit = project?.kind === 'template';
    if (launchTokenKey !== null) {
      return 'slides';
    }
    if (running) {
      if (
        !isTplInit &&
        hasSlidesInit &&
        (activeTurnChannel === 'script' || progress?.stage === 'scripts')
      ) {
        return 'script';
      }
      return 'slides';
    }
    const savedStep = initialSavedProjectState?.step;
    if (savedStep === 'script' && hasSlidesInit && !isTplInit) return 'script';
    if (savedStep === 'slides' && hasSlidesInit) return 'slides';
    if (savedStep === 'outline' && (hasOutlineInit || !hasSlidesInit)) return 'outline';
    if (project && project.slides.length > 0) {
      return 'slides';
    }
    return 'outline';
  });
  const stepRef = useRef<StudioStep>(step);
  stepRef.current = step;
  const chatChannel: StudioChatChannel = !isTemplateProject && step === 'script' ? 'script' : 'deck';
  const chatChannelRef = useRef<StudioChatChannel>(chatChannel);
  chatChannelRef.current = chatChannel;
  const [rightTab, setRightTab] = useState<StudioRightTab>(() =>
    isStudioRightTab(initialProjectUi?.rightTab) ? initialProjectUi.rightTab : 'chat',
  );
  const [workbenchCollapsed, setWorkbenchCollapsed] = usePersistedState<boolean>(
    PERSIST_KEYS.studioWorkbenchCollapsed,
    false,
    { validate: isBoolean },
  );
  const [workbenchWidth, setWorkbenchWidth] = useState<number>(readSavedWorkbenchWidth);
  const [resizingWorkbench, setResizingWorkbench] = useState(false);
  const workbenchWidthRef = useRef(workbenchWidth);
  workbenchWidthRef.current = workbenchWidth;
  const studioBodyRef = useRef<HTMLDivElement>(null);
  const workbenchAsideRef = useRef<HTMLElement>(null);
  const workbenchResizerRef = useRef<HTMLDivElement>(null);
  const resizeRafRef = useRef<number | null>(null);
  const resizeDragRef = useRef<{
    startX: number;
    startWidth: number;
    currentWidth: number;
    bodyWidth?: number;
    pointerId: number;
  } | null>(null);
  const [purePreview, setPurePreview] = useState(false);
  const [presentPopOpen, setPresentPopOpen] = useState(false);

  useEffect(() => {
    if (running) setPresentPopOpen(false);
  }, [running]);

  useEffect(
    () => () => {
      if (resizeRafRef.current !== null) {
        cancelAnimationFrame(resizeRafRef.current);
        resizeRafRef.current = null;
      }
    },
    [],
  );

  // Re-clamp dragged workbench width whenever the Studio body resizes so the main stage always keeps breathing room
  useEffect(() => {
    const el = studioBodyRef.current;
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

  const applyWorkbenchWidthDom = useCallback((width: number) => {
    const aside = workbenchAsideRef.current ?? studioBodyRef.current?.querySelector<HTMLElement>('.studio-workbench');
    aside?.style.setProperty('--studio-wb-w', `${width}px`);
    workbenchResizerRef.current?.setAttribute('aria-valuenow', String(width));
  }, []);

  const handleWorkbenchResizePointerDown = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    resizeDragRef.current = {
      startX: e.clientX,
      startWidth: workbenchWidthRef.current,
      currentWidth: workbenchWidthRef.current,
      bodyWidth: studioBodyRef.current?.clientWidth,
      pointerId: e.pointerId,
    };
    setResizingWorkbench(true);
  }, []);

  const handleWorkbenchResizePointerMove = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      const drag = resizeDragRef.current;
      if (!drag || drag.pointerId !== e.pointerId) return;
      const bodyWidth = drag.bodyWidth ?? studioBodyRef.current?.clientWidth;
      const next = clampWorkbenchWidth(drag.startWidth + (drag.startX - e.clientX), bodyWidth);
      if (next === drag.currentWidth) return;
      drag.currentWidth = next;
      if (resizeRafRef.current === null) {
        resizeRafRef.current = requestAnimationFrame(() => {
          resizeRafRef.current = null;
          const active = resizeDragRef.current;
          if (!active) return;
          applyWorkbenchWidthDom(active.currentWidth);
        });
      }
    },
    [applyWorkbenchWidthDom],
  );

  const finishWorkbenchResize = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      const drag = resizeDragRef.current;
      if (!drag || drag.pointerId !== e.pointerId) return;
      resizeDragRef.current = null;
      if (resizeRafRef.current !== null) {
        cancelAnimationFrame(resizeRafRef.current);
        resizeRafRef.current = null;
      }
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
      const finalWidth = drag.currentWidth;
      workbenchWidthRef.current = finalWidth;
      applyWorkbenchWidthDom(finalWidth);
      setWorkbenchWidth(finalWidth);
      setResizingWorkbench(false);
      try {
        localStorage.setItem(WORKBENCH_WIDTH_STORAGE_KEY, String(finalWidth));
      } catch {
        /* ignore storage errors */
      }
    },
    [applyWorkbenchWidthDom],
  );

  const handleResetWorkbenchWidth = useCallback(() => {
    const bodyWidth = studioBodyRef.current?.clientWidth;
    const next = clampWorkbenchWidth(WORKBENCH_DEFAULT_WIDTH, bodyWidth);
    workbenchWidthRef.current = next;
    applyWorkbenchWidthDom(next);
    setWorkbenchWidth(next);
    try {
      localStorage.setItem(WORKBENCH_WIDTH_STORAGE_KEY, String(next));
    } catch {
      /* ignore storage errors */
    }
  }, [applyWorkbenchWidthDom]);

  useEffect(() => {
    if (launchTokenKey !== null) {
      setStep('slides');
      setWorkbenchCollapsed(false);
      setRightTab('chat');
      onConsumeLaunchToken(launchTokenKey);
    }
  }, [launchTokenKey, onConsumeLaunchToken, setWorkbenchCollapsed]);

  const [bgDraft, setBgDraft] = useState(() => project?.brief.background ?? '');
  const bgDraftRef = useRef(bgDraft);
  const bgServerRef = useRef(project?.brief.background ?? '');
  const bgDirtyRef = useRef(false);
  const bgProjectIdRef = useRef<string | null>(project?.id ?? null);
  bgDraftRef.current = bgDraft;

  const [activeSlideIndex, setActiveSlideIndex] = useState(() =>
    clampSlideIndex(initialSavedProjectState?.activeSlideIndex, 0, project?.slides.length ?? 0),
  );
  // An outline reorder changes the active page's number, not its identity.
  const previousSlides = useRef(project?.slides);
  useLayoutEffect(() => {
    const before = previousSlides.current;
    const after = project?.slides;
    previousSlides.current = after;
    if (step !== 'outline' || !before || !after || before === after || before.length !== after.length) return;
    const id = before[activeSlideIndex]?.id;
    if (!id || after[activeSlideIndex]?.id === id) return;
    const index = after.findIndex((slide) => slide.id === id);
    if (index >= 0) setActiveSlideIndex(index);
  }, [step, project?.slides, activeSlideIndex]);
  const [selectedBlock, setSelectedBlock] = useState<SelectedCanvasBlock | null>(null);
  const selectedBlockRef = useRef(selectedBlock);
  selectedBlockRef.current = selectedBlock;
  const [pointMode, setPointMode] = useState(false);
  const pointModeRef = useRef(pointMode);
  pointModeRef.current = pointMode;
  const [pointPick, setPointPick] = useState<PointPickState | null>(null);
  const pointPickRef = useRef(pointPick);
  pointPickRef.current = pointPick;
  const [suppressCanvasProgress, setSuppressCanvasProgress] = useState(false);
  const [pointProgress] = useState(() => createPointProgress(setSuppressCanvasProgress));
  const [liveSlideIssues, setLiveSlideIssues] = useState<LiveIssue[]>([]);

  // Keep activeSlideIndex within bounds whenever slide count shrinks
  const slideCount = project?.slides.length ?? 0;
  useEffect(() => {
    setActiveSlideIndex((cur) => {
      const maxIdx = Math.max(0, slideCount - 1);
      return cur > maxIdx ? maxIdx : cur;
    });
  }, [slideCount]);

  // Persist per-project active slide & step (Tier 1 bounded LRU)
  useEffect(() => {
    if (!project?.id) return;
    writeLru<PersistedStudioProjectState>(PERSIST_KEYS.studioProjectState, project.id, {
      activeSlideIndex,
      step,
    });
  }, [project?.id, activeSlideIndex, step]);

  const [refTargetByChannel, setRefTargetByChannel] = useState<Record<StudioChatChannel, StudioRefTarget | null>>({
    deck: null,
    script: null,
  });
  const refTarget = refTargetByChannel[chatChannel];
  const refTargetRef = useRef(refTarget);
  refTargetRef.current = refTarget;
  const setRefTarget = useCallback(
    (next: StudioRefTarget | null, targetChannel?: StudioChatChannel) => {
      const ch = targetChannel ?? chatChannelRef.current;
      setRefTargetByChannel((prev) => (prev[ch] === next ? prev : { ...prev, [ch]: next }));
    },
    [],
  );
  const [editScopeByChannel, setEditScopeByChannel] = useState<Record<StudioChatChannel, StudioEditScope>>(() => ({
    deck: isStudioEditScope(initialProjectUi?.editScope) ? initialProjectUi.editScope : 'active-slide',
    script: isStudioEditScope(initialProjectUi?.scriptEditScope) ? initialProjectUi.scriptEditScope : 'active-slide',
  }));
  const editScope = editScopeByChannel[chatChannel];
  const editScopeRef = useRef<StudioEditScope>(editScope);
  editScopeRef.current = editScope;
  const setEditScope = useCallback(
    (
      next: StudioEditScope | ((prev: StudioEditScope) => StudioEditScope),
      targetChannel?: StudioChatChannel,
    ) => {
      const ch = targetChannel ?? chatChannelRef.current;
      setEditScopeByChannel((prev) => {
        const resolved = typeof next === 'function' ? next(prev[ch]) : next;
        return prev[ch] === resolved ? prev : { ...prev, [ch]: resolved };
      });
    },
    [],
  );
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);
  const editingMessageIdRef = useRef(editingMessageId);
  editingMessageIdRef.current = editingMessageId;
  const [editingMessageAttachments, setEditingMessageAttachments] = useState<StudioMessageAttachment[] | null>(null);
  const editingMessageAttachmentsRef = useRef<StudioMessageAttachment[] | null>(editingMessageAttachments);
  editingMessageAttachmentsRef.current = editingMessageAttachments;
  const [sessionMenuOpen, setSessionMenuOpen] = useState(false);
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const [isAtBottom, setIsAtBottom] = useState(true);
  const isAtBottomRef = useRef(true);
  isAtBottomRef.current = isAtBottom;
  const sendingChatRef = useRef(false);
  const interjectingRef = useRef(false);
  const syncingRef = useRef(false);
  const exportingRef = useRef(false);

  // Stop-landed click guard (500ms) + pending stop timeout (10000ms)
  const [stopPhase, setStopPhase] = useState<'idle' | 'pending' | 'timedOut' | 'landed'>('idle');
  const stopPhaseRef = useRef(stopPhase);
  stopPhaseRef.current = stopPhase;
  const stopPendingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stopLandedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevRunningForStopRef = useRef(running);

  useEffect(() => {
    const wasRunning = prevRunningForStopRef.current;
    prevRunningForStopRef.current = running;
    if (running) {
      if (stopLandedTimerRef.current) {
        clearTimeout(stopLandedTimerRef.current);
        stopLandedTimerRef.current = null;
      }
      if (stopPhaseRef.current === 'landed') {
        setStopPhase('idle');
      }
      return;
    }
    if (wasRunning && !running) {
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
  }, [running]);

  useEffect(
    () => () => {
      if (stopPendingTimerRef.current) clearTimeout(stopPendingTimerRef.current);
      if (stopLandedTimerRef.current) clearTimeout(stopLandedTimerRef.current);
    },
    [],
  );

  const requestStudioStop = useCallback(() => {
    if (!running || stopPhaseRef.current === 'pending') return;
    setStopPhase('pending');
    if (stopPendingTimerRef.current) clearTimeout(stopPendingTimerRef.current);
    stopPendingTimerRef.current = setTimeout(() => {
      stopPendingTimerRef.current = null;
      if (stopPhaseRef.current === 'pending') {
        setStopPhase('timedOut');
      }
    }, 10000);
    void api.studioStop();
  }, [running]);

  // Global Escape hotkey to stop an active run from anywhere outside overlays/inputs/IME/canvas editing
  useEffect(() => {
    if (!running) return;
    const onEscStop = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
      if (hasBlockingOverlayOpen()) return;
      const isFormOrEditable = (el: HTMLElement | null) => {
        if (!el) return false;
        if (el.isContentEditable) return true;
        const tag = el.tagName;
        return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
      };
      if (
        isFormOrEditable(e.target as HTMLElement | null) ||
        isFormOrEditable(document.activeElement as HTMLElement | null)
      ) {
        return;
      }
      e.preventDefault();
      requestStudioStop();
    };
    window.addEventListener('keydown', onEscStop);
    return () => window.removeEventListener('keydown', onEscStop);
  }, [running, requestStudioStop]);

  const [expandedOutlineId, setExpandedOutlineId] = useState<string | null>(() => {
    const savedId = initialProjectUi?.expandedOutlineId;
    if (savedId && project?.outline?.slides.some((s) => s.id === savedId)) {
      return savedId;
    }
    return project?.outline?.slides[0]?.id ?? null;
  });
  const outlineAutoExpandedRef = useRef(Boolean(expandedOutlineId));

  // Persist per-project Tier 2 session UI state across tab/project switches
  useEffect(() => {
    if (!projectUiSessionKey) return;
    setSession<StudioProjectUiSession>(projectUiSessionKey, {
      rightTab,
      editScope: editScopeByChannel.deck,
      scriptEditScope: editScopeByChannel.script,
      expandedOutlineId,
    });
  }, [projectUiSessionKey, rightTab, editScopeByChannel.deck, editScopeByChannel.script, expandedOutlineId]);
  const [outlineDraft, setOutlineDraft] = useState<StudioOutline | null>(() =>
    project?.outline ? (JSON.parse(JSON.stringify(project.outline)) as StudioOutline) : null,
  );

  const [tweaksOpen, setTweaksOpen] = useState(false);
  const [webSearch, setWebSearch] = usePersistedState<boolean>(
    PERSIST_KEYS.studioWebSearch,
    false,
    { validate: isBoolean },
  );
  const webSearchRef = useRef(webSearch);
  webSearchRef.current = webSearch;
  const handleToggleWebSearch = useCallback(() => {
    setWebSearch((v) => {
      const next = !v;
      webSearchRef.current = next;
      return next;
    });
  }, [setWebSearch]);
  const [layoutPickerOpen, setLayoutPickerOpen] = useState(false);
  const [checkOpen, setCheckOpen] = useState(false);
  const [checkTab, setCheckTab] = useState<CheckPopoverTab>('layout');
  const [checkingLayout, setCheckingLayout] = useState(false);
  const checkingLayoutRef = useRef(false);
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
  const [backflowCandidates, setBackflowCandidates] = useState<StudioBackflowBriefCandidate[]>([]);
  const [backflowLoading, setBackflowLoading] = useState(false);
  const [backflowModalOpen, setBackflowModalOpen] = useState(false);
  const [backflowSelectedNames, setBackflowSelectedNames] = useState<string[]>([]);
  const [backflowSubmitting, setBackflowSubmitting] = useState(false);
  const backflowListSeqRef = useRef(0);
  const backflowSubmittingRef = useRef(false);
  const unarchivedBackflowCount = useMemo(
    () => backflowCandidates.filter((c) => !c.alreadyInWiki).length,
    [backflowCandidates],
  );
  const [imagesOpen, setImagesOpen] = useState(false);
  const [slotPickerTarget, setSlotPickerTarget] = useState<{
    slotId: string;
    userSource: boolean;
    label: string;
    slideLabel?: string;
  } | null>(null);
  const [pendingMentionAssets, setPendingMentionAssets] = useState<StudioHubAttachment[]>([]);
  const [briefPopOpen, setBriefPopOpen] = useState(false);
  const [saveImgDraft, setSaveImgDraft] = useState<{
    imageId: string;
    scope: AssetScope;
    wikiId: string | null;
    kind: AssetKind;
  } | null>(null);
  const [savingImageId, setSavingImageId] = useState<string | null>(null);

  const [syncPreview, setSyncPreview] = useState<StudioSyncPreview | null>(null);
  const [syncModalOpen, setSyncModalOpen] = useState(false);
  const syncTargetProjectIdRef = useRef<string | null>(null);
  const [publishingTemplate, setPublishingTemplate] = useState(false);

  const handlePublishTemplate = useCallback(async () => {
    if (!project || project.kind !== 'template' || publishingTemplate || running) return;
    setPublishingTemplate(true);
    try {
      await api.studioPublishTemplate(project.id);
    } catch (err) {
      message.error(cleanRpcError(err));
    } finally {
      setPublishingTemplate(false);
    }
  }, [project, publishingTemplate, running, message]);

  const [reloadSeq, setReloadSeq] = useState(0);

  const iframeRef = useRef<HTMLIFrameElement>(null);
  const syncDeckLocale = useDeckLocale(iframeRef, STUDIO_CANVAS_ORIGIN);
  const iframeWrapRef = useRef<HTMLDivElement>(null);
  const streamRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  const scrollPosByChannelRef = useRef<Record<StudioChatChannel, { top: number; atBottom: boolean } | null>>({
    deck: null,
    script: null,
  });
  const programmaticScrollRef = useRef(false);
  const programmaticScrollGenRef = useRef(0);
  const programmaticScrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autoScrollRafRef = useRef<number | null>(null);
  const programmaticClearRafRef = useRef<number | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reframeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const chatEndRef = useRef<HTMLDivElement>(null);
  const composerHandleRef = useRef<StudioComposerHandle>(null);
  const storyboardHandleRef = useRef<ScriptStoryboardHandle>(null);
  const imageCenterHandleRef = useRef<ImageCenterDrawerHandle>(null);
  const activeSlideIndexRef = useRef(activeSlideIndex);
  activeSlideIndexRef.current = activeSlideIndex;

  const flushDirtyScripts = useCallback(async () => {
    await storyboardHandleRef.current?.flushDirtyScripts();
  }, []);

  const hasSlides = Boolean(project && project.slides.length > 0 && deckUrl);
  const hasOutline = Boolean(outlineDraft && outlineDraft.slides.length > 0);
  const showCanvas = hasSlides && step === 'slides';

  // Right workbench tab depends on the active top-level step:
  // - "大纲" (or before slides exist): AI 助手 only
  // - "页面": AI 助手 + 版式·历史
  // - "讲稿": AI 助手 + 讲稿历史
  const effectiveRightTab: StudioRightTab = !hasSlides || step === 'outline'
    ? 'chat'
    : step === 'script'
      ? rightTab === 'script-history'
        ? 'script-history'
        : 'chat'
      : rightTab === 'inspector'
        ? 'inspector'
        : 'chat';

  useEffect(() => {
    if (pendingMentionAssets.length === 0 || effectiveRightTab !== 'chat' || chatChannel !== 'deck') return;
    if (!composerHandleRef.current) return;
    composerHandleRef.current.addAttachments(pendingMentionAssets);
    setPendingMentionAssets([]);
  }, [pendingMentionAssets, effectiveRightTab, chatChannel]);

  const handleMentionAssetInComposer = useCallback(
    (asset: AssetSummary) => {
      const att = assetToHubAttachment(asset);
      setWorkbenchCollapsed(false);
      if (stepRef.current === 'script') {
        setStep('slides');
      }
      setRightTab('chat');
      if (effectiveRightTab === 'chat' && chatChannelRef.current === 'deck' && composerHandleRef.current) {
        composerHandleRef.current.addAttachments([att]);
      } else {
        setPendingMentionAssets((prev) => {
          const exists = prev.some((x) => x.assetId === att.assetId);
          return exists ? prev.map((x) => (x.assetId === att.assetId ? att : x)) : [...prev, att];
        });
      }
      message.success(tr('已将「{0}」带入对话', asset.name));
    },
    [setWorkbenchCollapsed, effectiveRightTab, message],
  );

  // While a task runs or pure preview is enabled, hold the guest canvas in read-only preview mode.
  const guestMode: 'edit' | 'preview' = running || purePreview ? 'preview' : 'edit';
  const guestModeRef = useRef(guestMode);
  guestModeRef.current = guestMode;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const projectIdRef = useRef<string | null>(project?.id ?? null);
  projectIdRef.current = project?.id ?? null;
  const latestSlidesRef = useRef<StudioSlide[] | undefined>(project?.slides);
  latestSlidesRef.current = project?.slides;
  const runningRef = useRef(running);
  runningRef.current = running;

  // Debounced outline draft persistence (guards IME composition against out-of-order state echoes
  // and pins expectedProjectId so unmount flushes can never overwrite a newly switched/deleted project)
  const outlineTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const outlineQueued = useRef<StudioOutline | null>(null);
  const outlineQueuedProjectId = useRef<string | null>(null);
  const outlineInFlight = useRef(0);
  const [outlineSettledSeq, setOutlineSettledSeq] = useState(0);
  const draftProjectId = useRef<string | null>(null);

  const discardPendingOutline = useCallback(() => {
    if (outlineTimer.current) {
      clearTimeout(outlineTimer.current);
      outlineTimer.current = null;
    }
    outlineQueued.current = null;
    outlineQueuedProjectId.current = null;
  }, []);

  const flushOutlineSave = useCallback(async () => {
    if (outlineTimer.current) {
      clearTimeout(outlineTimer.current);
      outlineTimer.current = null;
    }
    const next = outlineQueued.current;
    const expectedProjectId = outlineQueuedProjectId.current;
    if (!next) return;
    outlineQueued.current = null;
    outlineQueuedProjectId.current = null;
    outlineInFlight.current += 1;
    try {
      await api.studioSaveOutline(next, expectedProjectId ?? undefined);
    } catch (err) {
      if (!outlineQueued.current && projectIdRef.current === expectedProjectId) {
        outlineQueued.current = next;
        outlineQueuedProjectId.current = expectedProjectId;
      }
      message.error(cleanRpcError(err));
    } finally {
      outlineInFlight.current -= 1;
      if (outlineInFlight.current === 0) {
        setOutlineSettledSeq((n) => n + 1);
      }
    }
  }, [message]);

  useEffect(() => () => void flushOutlineSave(), [flushOutlineSave]);

  const serverOutlineJson = useMemo(
    () => (project?.outline ? JSON.stringify(project.outline) : ''),
    [project?.outline],
  );
  useEffect(() => {
    const projectId = project?.id ?? null;
    const switched = draftProjectId.current !== projectId;
    draftProjectId.current = projectId;
    if (switched) {
      void flushOutlineSave();
    } else if (outlineQueued.current || outlineInFlight.current > 0) {
      return;
    }
    setOutlineDraft((prev) =>
      !switched && prev && JSON.stringify(prev) === serverOutlineJson
        ? prev
        : serverOutlineJson
          ? (JSON.parse(serverOutlineJson) as StudioOutline)
          : null,
    );
    if (project?.outline?.styleId) {
      setPreferredStyle(project.outline.styleId);
    }
  }, [project?.id, serverOutlineJson, outlineSettledSeq, flushOutlineSave]);

  const flushBgDraft = useCallback((explicitProjectId?: string | null) => {
    const pid = explicitProjectId ?? bgProjectIdRef.current ?? projectIdRef.current;
    if (!bgDirtyRef.current || !pid) return;
    const next = bgDraftRef.current;
    bgDirtyRef.current = false;
    if (next !== bgServerRef.current) {
      bgServerRef.current = next;
      void api.studioUpdateBrief({ background: next }, pid).catch((err) => {
        message.error(cleanRpcError(err));
      });
    }
  }, [message]);

  useEffect(() => {
    const onBeforeUnload = () => {
      flushBgDraft();
      void flushOutlineSave();
      void flushDirtyScripts();
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      flushBgDraft();
    };
  }, [flushBgDraft, flushOutlineSave, flushDirtyScripts]);

  useEffect(() => {
    const nextProjectId = project?.id ?? null;
    if (bgProjectIdRef.current !== nextProjectId) {
      if (bgDirtyRef.current && bgProjectIdRef.current) {
        flushBgDraft(bgProjectIdRef.current);
      }
      bgProjectIdRef.current = nextProjectId;
      bgDirtyRef.current = false;
    }
    const nextBg = project?.brief.background ?? '';
    bgServerRef.current = nextBg;
    if (!bgDirtyRef.current) {
      setBgDraft(nextBg);
    }
  }, [project?.id, project?.brief.background, flushBgDraft]);

  // Expand the first outline slide ONCE when an outline first becomes available; never fight manual collapse.
  useEffect(() => {
    const firstId = project?.outline?.slides[0]?.id;
    if (!firstId) {
      outlineAutoExpandedRef.current = false;
      return;
    }
    if (!outlineAutoExpandedRef.current) {
      outlineAutoExpandedRef.current = true;
      setExpandedOutlineId(firstId);
    }
  }, [project?.outline]);

  const { pendingOutlineIds, pendingOutlineCount, firstPendingOutlineId } = useMemo(() => {
    if (!project || project.kind === 'template' || !outlineDraft || project.slides.length === 0) {
      return {
        pendingOutlineIds: new Set<string>(),
        pendingOutlineCount: 0,
        firstPendingOutlineId: null as string | null,
      };
    }
    const hasDoneSlide = project.slides.some((s) => s.status === 'done');
    if (!hasDoneSlide) {
      return {
        pendingOutlineIds: new Set<string>(),
        pendingOutlineCount: 0,
        firstPendingOutlineId: null as string | null,
      };
    }
    const slideById = new Map(project.slides.map((s) => [s.id, s]));
    const ids = new Set<string>();
    let firstId: string | null = null;
    for (const spec of outlineDraft.slides) {
      const existing = slideById.get(spec.id);
      if (!existing || (existing.status !== 'done' && existing.status !== 'generating') || existing.error || existing.componentInfo?.sourceChanged) {
        ids.add(spec.id);
        if (!firstId) firstId = spec.id;
      }
    }
    return { pendingOutlineIds: ids, pendingOutlineCount: ids.size, firstPendingOutlineId: firstId };
  }, [project, outlineDraft]);

  // Smart step transitions: NEVER switch away from 'slides' while running;
  // switch to 'outline' when an initial outline finishes OR when an incremental deck outline-ready turn finishes with pending pages.
  const prevRunning = useRef(running);
  const prevRunningChannelRef = useRef<StudioChatChannel | null>(
    running ? (activeTurnChannel ?? (activeTurn ? 'deck' : null)) : null,
  );
  const prevHasSlides = useRef(hasSlides);
  const lastAutoOpenedOutlineMsgIdRef = useRef<string | null>(
    (() => {
      const persisted = project?.messages ?? [];
      const latest = persisted[persisted.length - 1];
      return latest?.role === 'assistant' && latest.kind === 'outline-ready' ? latest.id : null;
    })(),
  );
  useEffect(() => {
    const finishedChannel = prevRunningChannelRef.current;
    if (!prevHasSlides.current && hasSlides) {
      setStep('slides');
      setRightTab('chat');
    } else if (prevRunning.current && !running && !hasSlides && hasOutline && finishedChannel !== 'script') {
      setStep('outline');
      if (project?.outline?.slides[0]) {
        setExpandedOutlineId(project.outline.slides[0].id);
      }
    } else if (
      prevRunning.current &&
      !running &&
      finishedChannel !== 'script' &&
      hasSlides &&
      pendingOutlineCount > 0 &&
      firstPendingOutlineId
    ) {
      const persisted = project?.messages ?? [];
      const latestPersisted = persisted[persisted.length - 1];
      if (
        latestPersisted?.role === 'assistant' &&
        latestPersisted.kind === 'outline-ready' &&
        latestPersisted.id !== lastAutoOpenedOutlineMsgIdRef.current
      ) {
        lastAutoOpenedOutlineMsgIdRef.current = latestPersisted.id;
        setStep('outline');
        setExpandedOutlineId(firstPendingOutlineId);
      }
    }
    prevHasSlides.current = hasSlides;
    prevRunning.current = running;
    prevRunningChannelRef.current = running
      ? (activeTurnChannel ?? (activeTurn ? 'deck' : prevRunningChannelRef.current))
      : null;
  }, [
    running,
    activeTurnChannel,
    activeTurn,
    hasSlides,
    hasOutline,
    project?.outline,
    project?.messages,
    pendingOutlineCount,
    firstPendingOutlineId,
  ]);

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

  const scrollChatToBottom = useCallback((behavior: ScrollBehavior = 'smooth') => {
    cancelAutoScrollRaf();
    stickToBottomRef.current = true;
    if (!isAtBottomRef.current) {
      isAtBottomRef.current = true;
      setIsAtBottom(true);
    }
    const gen = ++programmaticScrollGenRef.current;
    programmaticScrollRef.current = true;
    if (programmaticScrollTimerRef.current) {
      clearTimeout(programmaticScrollTimerRef.current);
    }
    programmaticScrollTimerRef.current = setTimeout(
      () => {
        if (programmaticScrollGenRef.current === gen) {
          programmaticScrollRef.current = false;
        }
        programmaticScrollTimerRef.current = null;
      },
      behavior === 'smooth' ? 420 : 60,
    );
    const el = streamRef.current;
    if (el) {
      el.scrollTo({ top: el.scrollHeight, behavior });
    }
  }, [cancelAutoScrollRaf]);

  useEffect(
    () => () => {
      cancelAutoScrollRaf();
      if (programmaticScrollTimerRef.current) clearTimeout(programmaticScrollTimerRef.current);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      if (reframeTimerRef.current) clearTimeout(reframeTimerRef.current);
    },
    [cancelAutoScrollRaf],
  );

  const runFallbackStartRef = useRef<number>(Date.now());
  const wasRunningTimerRef = useRef<boolean>(running);
  if (running && !wasRunningTimerRef.current) {
    runFallbackStartRef.current = Date.now();
  }
  wasRunningTimerRef.current = running;

  const effectiveRunStartMs = useMemo(() => {
    if (typeof activeTurn?.startedAt === 'number') return activeTurn.startedAt;
    if (activeTurn?.createdAt) {
      const parsed = Date.parse(activeTurn.createdAt);
      if (Number.isFinite(parsed)) return parsed;
    }
    return runFallbackStartRef.current;
  }, [activeTurn?.startedAt, activeTurn?.createdAt]);

  // Channel-scoped messages, sessions, and streaming turn visibility (never bleed across Deck ↔ Script)
  const channelMessages = useMemo(
    () =>
      chatChannel === 'script'
        ? (project?.scriptMessages ?? EMPTY_MESSAGES)
        : (project?.messages ?? EMPTY_MESSAGES),
    [chatChannel, project?.scriptMessages, project?.messages],
  );
  const channelSessions = useMemo(
    () => (project?.sessions ?? []).filter((s) => (s.channel ?? 'deck') === chatChannel),
    [project?.sessions, chatChannel],
  );
  const activeChannelSessionId =
    chatChannel === 'script' ? project?.activeScriptSessionId : project?.activeSessionId;

  const runningTurnChannel: StudioChatChannel | null = running
    ? (activeTurnChannel ?? (activeTurn ? 'deck' : null))
    : null;
  const isRunningInOtherChannel = Boolean(
    running && runningTurnChannel !== null && runningTurnChannel !== chatChannel,
  );
  const visibleActiveTurn =
    activeTurn && (activeTurnChannel ?? 'deck') === chatChannel ? activeTurn : null;

  // Auto-scroll chat stream ONLY when pinned at bottom (`stickToBottomRef.current === true`)
  const prevMessagesCountRef = useRef(channelMessages.length);
  const prevScrollChannelRef = useRef<StudioChatChannel>(chatChannel);
  const prevScrollSessionIdRef = useRef<string | undefined>(activeChannelSessionId);

  useEffect(() => {
    const channelChanged = prevScrollChannelRef.current !== chatChannel;
    const sessionChanged = prevScrollSessionIdRef.current !== activeChannelSessionId;
    if (!channelChanged && !sessionChanged) return;
    prevScrollChannelRef.current = chatChannel;
    prevScrollSessionIdRef.current = activeChannelSessionId;
    prevMessagesCountRef.current = channelMessages.length;

    if (channelChanged) {
      setEditingMessageId(null);
      setEditingMessageAttachments(null);
      setSessionMenuOpen(false);
    }

    if (effectiveRightTab !== 'chat' || workbenchCollapsed) return;
    const el = streamRef.current;
    if (!el) return;

    if (channelChanged) {
      const saved = scrollPosByChannelRef.current[chatChannel];
      if (saved && !saved.atBottom) {
        stickToBottomRef.current = false;
        setIsAtBottom(false);
        programmaticScrollRef.current = true;
        if (programmaticScrollTimerRef.current) clearTimeout(programmaticScrollTimerRef.current);
        programmaticScrollTimerRef.current = setTimeout(() => {
          programmaticScrollRef.current = false;
          programmaticScrollTimerRef.current = null;
        }, 60);
        el.scrollTop = Math.min(saved.top, Math.max(0, el.scrollHeight - el.clientHeight));
        return;
      }
    } else if (sessionChanged) {
      scrollPosByChannelRef.current[chatChannel] = null;
    }

    scrollChatToBottom('auto');
  }, [
    chatChannel,
    activeChannelSessionId,
    channelMessages.length,
    effectiveRightTab,
    workbenchCollapsed,
    scrollChatToBottom,
  ]);

  useEffect(() => {
    const nextCount = channelMessages.length;
    const grew = nextCount > prevMessagesCountRef.current;
    prevMessagesCountRef.current = nextCount;
    if (effectiveRightTab !== 'chat' || workbenchCollapsed) return;
    if (!stickToBottomRef.current) return;
    scrollChatToBottom(grew ? 'smooth' : 'auto');
  }, [channelMessages.length, effectiveRightTab, workbenchCollapsed, scrollChatToBottom]);

  const scheduleStreamingAutoScroll = useCallback(() => {
    if (effectiveRightTab !== 'chat' || workbenchCollapsed) return;
    if (!stickToBottomRef.current) return;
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
  }, [effectiveRightTab, workbenchCollapsed]);

  useEffect(() => {
    if (!visibleActiveTurn) return;
    scheduleStreamingAutoScroll();
  }, [visibleActiveTurn, scheduleStreamingAutoScroll]);

  const postToCanvas = useCallback((cmd: CanvasCommand) => {
    iframeRef.current?.contentWindow?.postMessage(cmd, STUDIO_CANVAS_ORIGIN);
  }, []);

  const handleUndoSlide = useCallback(async (slideIndex: number) => {
    const ok = await api.studioUndoSlide(slideIndex);
    if (ok) {
      setSelectedBlock(null);
    }
  }, []);

  const handleRedoSlide = useCallback(async (slideIndex: number) => {
    const ok = await api.studioRedoSlide(slideIndex);
    if (ok) {
      setSelectedBlock(null);
    }
  }, []);

  const handleUndoAgentTurn = useCallback(async (messageId: string) => {
    const ok = await api.studioUndoAgentTurn(messageId, chatChannelRef.current);
    if (ok) {
      setSelectedBlock(null);
    }
  }, []);

  // Host-side ⌘Z / ⇧⌘Z shortcut when canvas is active and focus is outside text inputs/overlays
  useEffect(() => {
    if (!showCanvas || guestMode !== 'edit') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
      const key = e.key.toLowerCase();
      if (key !== 'z' && !(key === 'y' && !e.shiftKey)) return;
      if (hasBlockingOverlayOpen()) return;
      const target = e.target instanceof Element ? e.target : null;
      const active = document.activeElement instanceof Element ? document.activeElement : null;
      if (
        target?.closest('input, textarea, [contenteditable], .ant-modal') ||
        active?.closest('input, textarea, [contenteditable], .ant-modal')
      ) {
        return;
      }
      e.preventDefault();
      if (key === 'y' || e.shiftKey) {
        void handleRedoSlide(activeSlideIndexRef.current);
      } else {
        void handleUndoSlide(activeSlideIndexRef.current);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [showCanvas, guestMode, handleUndoSlide, handleRedoSlide]);

  const [canvasSync] = useState(() => createCanvasSync(postToCanvas, () => setReloadSeq(n => n + 1)));
  useLayoutEffect(() => canvasSync.open(project?.id), [canvasSync, project?.id, hasSlides]);
  useLayoutEffect(() => canvasSync.mounted(), [canvasSync, reloadSeq]);

  useEffect(() => {
    const offSection = api.onStudioSectionUpdated(canvasSync.sectionUpdated);
    const offRail = api.onStudioRailReconciled(canvasSync.railReconciled);
    const offFocus =
      typeof api.onStudioFocusSlide === 'function'
        ? api.onStudioFocusSlide((payload) => {
            if (payload.studioId !== projectIdRef.current) return;
            const total = Math.max(latestSlidesRef.current?.length ?? 1, payload.slideIndex + 1);
            const bounded = clampSlideIndex(payload.slideIndex, activeSlideIndexRef.current, total);
            setActiveSlideIndex(bounded);
            if (stepRef.current === 'outline' && runningRef.current) {
              setPurePreview(false);
              setStep('slides');
            }
            postToCanvas({ __studioCmd: 'goto', index: bounded });
          })
        : () => {};
    return () => {
      offSection();
      offRail();
      offFocus();
    };
  }, [canvasSync, postToCanvas]);

  useEffect(() => pointProgress.runningChanged(running), [pointProgress, running]);

  // Sync mode & slide position into guest runtime
  useEffect(() => {
    if (running || purePreview || !showCanvas) {
      setSelectedBlock(null);
      if (pointModeRef.current || pointPickRef.current) {
        setPointMode(false);
        setPointPick(null);
      }
    }
    if (running || !showCanvas) {
      postToCanvas({ __studioCmd: 'pause-all-videos' });
    }
    if (showCanvas) {
      postToCanvas({ __studioCmd: 'set-mode', mode: guestMode });
      postToCanvas({ __studioCmd: 'set-point-mode', active: pointModeRef.current && guestMode === 'edit' });
      postToCanvas({ __studioCmd: 'goto', index: activeSlideIndex });
    }
  }, [showCanvas, guestMode, running, purePreview, postToCanvas]);

  // Reset point-and-edit transient UI when switching projects
  useEffect(() => {
    setPointMode(false);
    setPointPick(null);
    pointProgress.reset();
  }, [project?.id, pointProgress]);

  // Sync pointMode toggle into guest runtime
  useEffect(() => {
    if (!showCanvas || guestMode !== 'edit') return;
    postToCanvas({ __studioCmd: 'set-point-mode', active: pointMode });
    if (pointMode) {
      setSelectedBlock(null);
    } else {
      setPointPick(null);
    }
  }, [pointMode, showCanvas, guestMode, postToCanvas]);

  const handleClosePointPick = useCallback(() => {
    setPointPick(null);
    postToCanvas({ __studioCmd: 'clear-point-target' });
  }, [postToCanvas]);

  const handleExpandPointParent = useCallback(() => {
    const pick = pointPickRef.current;
    if (!pick || !pick.parentPath?.length) return;
    postToCanvas({ __studioCmd: 'expand-point-target', anchorId: pick.anchorId });
  }, [postToCanvas]);

  const handlePointEscape = useCallback((e: KeyboardEvent) => {
    if (e.key !== 'Escape' || e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
    if (hasBlockingOverlayOpen()) return;
    e.preventDefault();
    if (pointPickRef.current) handleClosePointPick();
    else setPointMode(false);
  }, [handleClosePointPick]);

  useEffect(() => {
    if (!pointMode) return;
    window.addEventListener('keydown', handlePointEscape);
    return () => window.removeEventListener('keydown', handlePointEscape);
  }, [pointMode, handlePointEscape]);

  const handleStartPreviewShow = useCallback(
    async (fromSlide: number) => {
      await flushDirtyScripts();
      postToCanvas({ __studioCmd: 'pause-all-videos' });
      try {
        await api.studioStartPreviewShow(fromSlide);
      } catch (err) {
        message.error(cleanRpcError(err));
      }
    },
    [flushDirtyScripts, postToCanvas, message],
  );

  // ⌘↩ shows from the active slide and ⇧⌘↩ from slide 1 (matching DeckWorkbenchPage).
  useEffect(() => {
    if (isTemplateProject || !hasSlides || running) return;
    const onShowKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.key !== 'Enter') return;
      if (hasBlockingOverlayOpen()) return;
      const target = e.target instanceof Element ? e.target : null;
      const active = document.activeElement instanceof Element ? document.activeElement : null;
      if (
        target?.closest('input, textarea, [contenteditable], .ant-select, .ant-popover, .ant-modal, .ant-dropdown, .ant-drawer') ||
        active?.closest('input, textarea, [contenteditable], .ant-select, .ant-popover, .ant-modal, .ant-dropdown, .ant-drawer')
      ) {
        return;
      }
      e.preventDefault();
      void handleStartPreviewShow(e.shiftKey ? 1 : activeSlideIndexRef.current + 1);
    };
    window.addEventListener('keydown', onShowKey);
    return () => window.removeEventListener('keydown', onShowKey);
  }, [isTemplateProject, hasSlides, running, handleStartPreviewShow]);

  const handleChooseSlotVideo = useCallback(
    async (slotId: string) => {
      if (!slotId) return;
      if (isTemplateProject) {
        message.warning(tr('模板设计项目暂不支持置入视频，请在具体演示方案中插入视频'));
        return;
      }
      try {
        const staged = await api.studioChooseSlotVideo(slotId);
        if (!staged) return;
        await verifyAndCommitStagedVideo(staged, {
          commit: (sid, pid, rel, poster, dur) => api.studioCommitSlotVideo(sid, pid, rel, poster, dur),
          discard: (pid, rel, fresh) => api.studioDiscardStagedSlotVideo(pid, rel, fresh),
          onError: (msg) => message.warning(msg, 6),
        });
      } catch (err) {
        message.error(cleanRpcError(err));
      }
    },
    [message, isTemplateProject],
  );

  const handleDropSlotVideo = useCallback(
    async (slotId: string, file?: File) => {
      if (!slotId) return;
      if (isTemplateProject) {
        message.warning(tr('模板设计项目暂不支持置入视频，请在具体演示方案中插入视频'));
        return;
      }
      try {
        const filePath = file instanceof File ? api.pathForFile(file) : '';
        let staged = filePath ? await api.studioStageSlotVideo(slotId, filePath) : null;
        if (!staged && file instanceof File && file.size > 0) {
          if (file.size <= 150 * 1024 * 1024) {
            const bytes = new Uint8Array(await file.arrayBuffer());
            staged = await api.studioStageSlotVideoBytes(slotId, file.name || 'video.mp4', bytes);
          } else {
            message.info(tr('大体积拖拽文件需通过文件选择器读取，已为你打开选择器'));
            await handleChooseSlotVideo(slotId);
            return;
          }
        }
        if (!staged) {
          await handleChooseSlotVideo(slotId);
          return;
        }
        await verifyAndCommitStagedVideo(staged, {
          commit: (sid, pid, rel, poster, dur) => api.studioCommitSlotVideo(sid, pid, rel, poster, dur),
          discard: (pid, rel, fresh) => api.studioDiscardStagedSlotVideo(pid, rel, fresh),
          onError: (msg) => message.warning(msg, 6),
        });
      } catch (err) {
        message.error(cleanRpcError(err));
      }
    },
    [message, isTemplateProject, handleChooseSlotVideo],
  );

  // Listen to guest postMessage events from studio-guest.js
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (!iframeRef.current || e.source !== iframeRef.current.contentWindow) return;
      if (e.origin !== STUDIO_CANVAS_ORIGIN) return;
      const d = readGuestMessage(e.data);
      if (!d) return;
      switch (d.type) {
        case 'open-search':
          if (document.activeElement === iframeRef.current) onOpenSearch?.();
          break;
        case 'ready': {
          if (canvasSync.ready(guestModeRef.current, pointModeRef.current, activeSlideIndexRef.current)) {
            setPointPick(null);
          }
          break;
        }
        case 'slidechange': {
          const total = latestSlidesRef.current?.length ?? 1;
          if (typeof d.index === 'number' && Number.isInteger(d.index)) {
            setActiveSlideIndex(clampSlideIndex(d.index, activeSlideIndexRef.current, total));
          }
          setSelectedBlock(null);
          setPointPick(null);
          setLiveSlideIssues(issuesOf(d.issues));
          break;
        }
        case 'chart-hint':
          message.info(tr('请开启「指哪改哪」，再点击要调整的图表、窗口标注或步骤组件。'));
          break;
        case 'point-geometry':
        case 'point-pick': {
          if (!pointModeRef.current || guestModeRef.current !== 'edit') break;
          const iframeEl = iframeRef.current;
          const wrapEl = iframeWrapRef.current;
          const offX = iframeEl && wrapEl ? iframeEl.getBoundingClientRect().left - wrapEl.getBoundingClientRect().left : 0;
          const offY = iframeEl && wrapEl ? iframeEl.getBoundingClientRect().top - wrapEl.getBoundingClientRect().top : 0;
          const geometry = {
            clickX: Math.round(d.clickX + offX),
            clickY: Math.round(d.clickY + offY),
            rect: {
              left: Math.round(d.rect.left + offX),
              top: Math.round(d.rect.top + offY),
              width: d.rect.width,
              height: d.rect.height,
            },
          };
          if (d.type === 'point-geometry') {
            setPointPick((prev) => prev?.anchorId === d.anchorId ? { ...prev, ...geometry } : prev);
            break;
          }
          // Older sections may lack the stamp. Bind once at pick time, never clamp a stale index.
          const slides = latestSlidesRef.current;
          const index = d.slideId ? slides?.findIndex((s) => s.id === d.slideId) ?? -1 : d.slideIndex;
          const slide = slides?.[index];
          if (!slide?.id) {
            setPointPick(null);
            postToCanvas({ __studioCmd: 'clear-point-target' });
            break;
          }
          setSelectedBlock(null);
          setPointPick({ ...d, ...geometry, slideIndex: index, slideId: slide.id });
          break;
        }
        case 'point-clear': {
          setPointPick(null);
          break;
        }
        case 'point-escape': {
          if (hasBlockingOverlayOpen()) break;
          if (pointPickRef.current) {
            setPointPick(null);
            postToCanvas({ __studioCmd: 'clear-point-target' });
          } else {
            setPointMode(false);
          }
          break;
        }
        case 'block-geometry':
          setSelectedBlock((prev) => {
            if (!prev) return null;
            const { left, top, width, height } = prev.rect;
            if (d.rect.left === left && d.rect.top === top && d.rect.width === width && d.rect.height === height) {
              return prev;
            }
            return { ...prev, rect: d.rect };
          });
          break;
        case 'block-selected': {
          const total = latestSlidesRef.current?.length ?? 1;
          const issues = issuesOf(d.issues);
          setSelectedBlock({
            kind: d.kind === 'image-slot' ? 'image-slot' : 'element',
            slideIndex: clampSlideIndex(d.slideIndex, activeSlideIndexRef.current, total),
            label: typeof d.label === 'string' && d.label.trim() ? d.label : tr('页面元素'),
            text: typeof d.text === 'string' ? d.text : '',
            slotId: typeof d.slotId === 'string' && d.slotId ? d.slotId : undefined,
            tagName: typeof d.tagName === 'string' && d.tagName ? d.tagName : undefined,
            domPath: typeof d.domPath === 'string' && d.domPath ? d.domPath : undefined,
            inlineStyle: typeof d.inlineStyle === 'string' && d.inlineStyle ? d.inlineStyle : undefined,
            outerHtmlSnippet:
              typeof d.outerHtmlSnippet === 'string' && d.outerHtmlSnippet ? d.outerHtmlSnippet : undefined,
            src: typeof d.src === 'string' ? d.src : '',
            media: d.media === 'video' ? 'video' : 'image',
            poster: typeof d.poster === 'string' ? d.poster : '',
            autoplay: typeof d.autoplay === 'boolean' ? d.autoplay : undefined,
            loop: typeof d.loop === 'boolean' ? d.loop : undefined,
            muted: typeof d.muted === 'boolean' ? d.muted : undefined,
            fit: d.fit === 'cover' || d.fit === 'contain' ? d.fit : undefined,
            durationSec: typeof d.durationSec === 'number' && Number.isFinite(d.durationSec) ? d.durationSec : undefined,
            playing: Boolean(d.playing),
            userSource: Boolean(d.userSource),
            placeholder: typeof d.placeholder === 'string' ? d.placeholder : '',
            canEditText: Boolean(d.canEditText),
            canStepGroup: Boolean(d.canStepGroup),
            canDelete: d.canDelete !== false,
            fontSize: typeof d.fontSize === 'number' && Number.isFinite(d.fontSize) ? d.fontSize : undefined,
            hasOverflow: Boolean(d.hasOverflow),
            issues,
            rect: sanitizeRect(d.rect),
          });
          setLiveSlideIssues(issues);
          break;
        }
        case 'selection-cleared': {
          setSelectedBlock(null);
          break;
        }
        case 'section-edited': {
          const total = latestSlidesRef.current?.length ?? 0;
          if (
            typeof d.slideIndex === 'number' &&
            Number.isInteger(d.slideIndex) &&
            d.slideIndex >= 0 &&
            d.slideIndex < total &&
            typeof d.sectionHtml === 'string'
          ) {
            setLiveSlideIssues(issuesOf(d.issues));
            const reason = typeof d.reason === 'string' && d.reason.trim() ? displayElementRole(d.reason) : tr('画布内联改字');
            void api
              .studioUpdateSection(
                d.slideIndex,
                d.sectionHtml,
                reason,
                projectIdRef.current ?? undefined,
              )
              .catch((err) => message.error(cleanRpcError(err)));
          }
          break;
        }
        case 'undo-slide': {
          const total = latestSlidesRef.current?.length ?? 0;
          if (typeof d.slideIndex === 'number' && Number.isInteger(d.slideIndex) && d.slideIndex >= 0 && d.slideIndex < total) {
            void handleUndoSlide(d.slideIndex);
          }
          break;
        }
        case 'redo-slide': {
          const total = latestSlidesRef.current?.length ?? 0;
          if (typeof d.slideIndex === 'number' && Number.isInteger(d.slideIndex) && d.slideIndex >= 0 && d.slideIndex < total) {
            void handleRedoSlide(d.slideIndex);
          }
          break;
        }
        case 'section-replaced': {
          if (d.index === activeSlideIndexRef.current && Array.isArray(d.issues)) {
            setLiveSlideIssues(issuesOf(d.issues));
          }
          if (selectedBlockRef.current?.slideIndex === d.index) {
            setSelectedBlock(null);
          }
          break;
        }
        case 'deck-mutated': {
          if (Array.isArray(d.sections) && d.sections.every((x) => typeof x === 'string')) {
            if (typeof d.activeIndex === 'number' && Number.isInteger(d.activeIndex)) {
              setActiveSlideIndex(clampSlideIndex(d.activeIndex, activeSlideIndexRef.current, Math.max(1, d.sections.length)));
            }
            const { sections, op } = d;
            const targetProjectId = projectIdRef.current ?? undefined;
            void flushOutlineSave()
              .then(() => api.studioRailMutate(sections, op, targetProjectId))
              .catch((err) => message.error(cleanRpcError(err)));
          }
          break;
        }
        case 'pick-slot': {
          if (typeof d.slotId === 'string' && d.slotId) {
            if (d.media === 'video') {
              void handleChooseSlotVideo(d.slotId);
            } else {
              setImagesOpen(true);
            }
          }
          break;
        }
        case 'drop-slot-video': {
          if (typeof d.slotId === 'string' && d.slotId) {
            void handleDropSlotVideo(d.slotId, d.file instanceof File ? d.file : undefined);
          }
          break;
        }
        case 'slot-asset-drop': {
          const targetProjectId = projectIdRef.current;
          if (!targetProjectId || runningRef.current) break;
          setDraggingLibraryAsset(false);
          void api
            .studioApplyAssetToSlot(d.slotId, d.assetId, targetProjectId)
            .catch((err) => message.error(cleanRpcError(err)));
          break;
        }
        case 'write-sidecar': {
          if (typeof d.file === 'string' && typeof d.content === 'string') {
            void api
              .studioWriteSidecar(d.file, d.content, projectIdRef.current ?? undefined)
              .catch((err) => message.error(cleanRpcError(err)));
          }
          break;
        }
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [canvasSync, postToCanvas, flushOutlineSave, handleUndoSlide, handleRedoSlide, handleChooseSlotVideo, handleDropSlotVideo, message, onOpenSearch]);

  const activeStyleId: PptStyleId = outlineDraft?.styleId ?? project?.outline?.styleId ?? preferredStyle;
  const activeCatalog: StyleCatalog | undefined = useMemo(
    () => catalogs.find((c) => c.id === activeStyleId) ?? catalogs[0],
    [catalogs, activeStyleId],
  );

  // Stable iframe URL so inline typing & hot section-updated messages never reload the whole iframe
  const mountedDeckUrl = useMemo(() => {
    if (!project || !hasSlides) return null;
    return `studio://project/${encodeURIComponent(project.id)}/deck/index.html?mode=edit&r=${reloadSeq}`;
  }, [project?.id, hasSlides, reloadSeq]);

  const currentSlide = project?.slides[activeSlideIndex] ?? project?.slides[0] ?? null;
  const currentSlideIdRef = useRef<string | null>(currentSlide?.id ?? null);
  currentSlideIdRef.current = currentSlide?.id ?? null;
  const liveSlideIssuesRef = useRef<LiveIssue[]>(liveSlideIssues);
  liveSlideIssuesRef.current = liveSlideIssues;
  const selectedSlide = selectedBlock ? project?.slides[selectedBlock.slideIndex] ?? null : null;
  const currentRevisions = (project && currentSlide ? project.revisions[currentSlide.id] : undefined) ?? EMPTY_REVISIONS;
  const currentScriptRevisions =
    (project && currentSlide ? project.scriptRevisions?.[currentSlide.id] : undefined) ?? EMPTY_SCRIPT_REVISIONS;
  const currentRedoDepth = currentSlide ? project?.redoCounts?.[currentSlide.id] ?? 0 : 0;

  const selectStep = useCallback(
    (next: StudioStep) => {
      setStep(next);
      setRightTab((prev) => {
        if (next === 'slides' && prev === 'script-history') return 'chat';
        if (next === 'script' && prev === 'inspector') return 'chat';
        return prev;
      });
    },
    [],
  );

  const selectRightTab = useCallback((next: StudioRightTab) => {
    setWorkbenchCollapsed(false);
    setRightTab(next);
  }, []);

  const jumpToSlide = useCallback(
    (idx: number, openCanvas = false) => {
      const slides = latestSlidesRef.current;
      if (!slides || slides.length === 0) return;
      const bounded = Math.max(0, Math.min(slides.length - 1, idx));
      setActiveSlideIndex(bounded);
      setSelectedBlock(null);
      if (openCanvas) {
        setPurePreview(false);
        setStep('slides');
      }
      postToCanvas({ __studioCmd: 'goto', index: bounded });
    },
    [postToCanvas],
  );

  const deckHasKey = useMemo(
    () =>
      isChannelModelReady('deck', {
        studioAgent,
        llmSettings,
        llmModel,
        llmProfiles,
        activeLlmProfileId,
        fallbackHasKey: hasKey,
      }),
    [studioAgent, llmSettings, llmModel, llmProfiles, activeLlmProfileId, hasKey],
  );

  const scriptHasKey = useMemo(
    () =>
      isChannelModelReady('script', {
        studioAgent,
        llmSettings,
        llmModel,
        llmProfiles,
        activeLlmProfileId,
        fallbackHasKey: hasKey,
      }),
    [studioAgent, llmSettings, llmModel, llmProfiles, activeLlmProfileId, hasKey],
  );

  const activeChannelHasKey = chatChannel === 'script' ? scriptHasKey : deckHasKey;

  const guardKey = useCallback(
    (channel: StudioChatChannel = 'deck') => {
      const ready = channel === 'script' ? scriptHasKey : deckHasKey;
      if (ready) return true;
      const missing = describeMissingEngine(studioAgent, {
        channel,
        llmProfiles,
        activeLlmProfileId,
      });
      message.warning(missing.toastText);
      onOpenEngineSettings(missing.isCli ? 'agent' : 'ai');
      return false;
    },
    [
      deckHasKey,
      scriptHasKey,
      message,
      studioAgent,
      llmProfiles,
      activeLlmProfileId,
      onOpenEngineSettings,
    ],
  );

  const openActiveChannelSettings = useCallback(() => {
    const missing = describeMissingEngine(studioAgent, {
      channel: chatChannelRef.current,
      llmProfiles,
      activeLlmProfileId,
    });
    onOpenEngineSettings(missing.isCli ? 'agent' : 'ai');
  }, [studioAgent, llmProfiles, activeLlmProfileId, onOpenEngineSettings]);

  const handleSendChat = useCallback(
    async (
      promptText: string,
      overrideStyle?: PptStyleId,
      extra?: {
        fromComposer?: boolean;
        playbookId?: DeckPlaybookId | null;
        refTarget?: StudioRefTarget;
        attachments?: StudioHubAttachment[];
        assetRefs?: StudioAssetRef[];
        messageAttachments?: StudioMessageAttachment[];
        editScope?: StudioEditScope;
        overrideSlideIndex?: number;
        truncateFromMessageId?: string;
        answerAsk?: StudioAnswerAskPayload;
      },
    ): Promise<boolean> => {
      const text = promptText.trim();
      const attachments = extra?.attachments;
      const hasAttachments = Boolean(attachments && attachments.length > 0);
      const resolvedAssetRefs: StudioAssetRef[] = [];
      const seenAssetRefIds = new Set<string>();
      for (const refItem of extra?.assetRefs ?? []) {
        if (!refItem?.assetId || seenAssetRefIds.has(refItem.assetId)) continue;
        seenAssetRefIds.add(refItem.assetId);
        resolvedAssetRefs.push(refItem);
      }
      for (const att of attachments ?? []) {
        if (!att.assetId || seenAssetRefIds.has(att.assetId)) continue;
        seenAssetRefIds.add(att.assetId);
        resolvedAssetRefs.push({
          assetId: att.assetId,
          name: att.name,
          kind: att.assetKind ?? 'product',
          scope: att.assetScope ?? 'global',
          wikiId: att.assetScope === 'project' ? (project?.wikiId ?? null) : null,
        });
      }
      if ((!text && !hasAttachments && resolvedAssetRefs.length === 0) || running || stopPhaseRef.current === 'landed' || sendingChatRef.current) {
        return false;
      }
      const target = extra?.fromComposer ? refTargetRef.current : extra?.refTarget;
      if (!(target?.blockId && !hasAttachments && pointCommand(text, target)) && !guardKey(chatChannelRef.current)) return false;
      sendingChatRef.current = true;
      const sendStep = stepRef.current;
      const sendChannel = chatChannelRef.current;
      const sendSlideIndex =
        typeof extra?.overrideSlideIndex === 'number' ? extra.overrideSlideIndex : activeSlideIndexRef.current;
      const usingComposer = Boolean(extra?.fromComposer);
      const prevRef = refTargetRef.current;
      const prevEditId = editingMessageIdRef.current;
      const prevEditAtts = editingMessageAttachmentsRef.current;
      const prevScope = editScopeRef.current;
      const ref = usingComposer ? prevRef ?? undefined : extra?.refTarget;
      const expectedProjectId = ref?.elementPath?.length ? projectIdRef.current : undefined;
      const pointProjectChanged = () =>
        expectedProjectId !== undefined &&
        (!mountedRef.current || !expectedProjectId || projectIdRef.current !== expectedProjectId);
      const scopeToUse = usingComposer ? (ref ? 'active-slide' : prevScope) : extra?.editScope;
      const truncateFromMessageId = usingComposer
        ? prevEditId ?? undefined
        : extra?.truncateFromMessageId;
      const carriedMessageAttachments =
        extra?.messageAttachments ?? (usingComposer && prevEditId ? prevEditAtts ?? undefined : undefined);
      if (usingComposer) {
        setRefTarget(null, sendChannel);
        setEditingMessageId(null);
        setEditingMessageAttachments(null);
        if (prevScope !== 'active-slide') setEditScope('active-slide', sendChannel);
      }
      try {
        await flushOutlineSave();
        if (pointProjectChanged()) return false;
        await flushDirtyScripts();
        if (pointProjectChanged()) return false;
        const styleToUse = overrideStyle ?? activeStyleId;
        setWorkbenchCollapsed(false);
        setRightTab('chat');
        scrollChatToBottom('smooth');
        // New picks, edits of a previous prompt and retries share this dispatch path.
        if (ref?.elementPath?.length) pointProgress.start();
        await api.studioSendChat({
          prompt: text,
          ...(extra?.playbookId !== undefined ? { playbookId: extra.playbookId } : {}),
          ...(expectedProjectId ? { expectedProjectId } : {}),
          refTarget: ref,
          ...(hasAttachments ? { attachments } : {}),
          ...(resolvedAssetRefs.length > 0 ? { assetRefs: resolvedAssetRefs } : {}),
          ...(carriedMessageAttachments?.length ? { messageAttachments: carriedMessageAttachments } : {}),
          ...(scopeToUse ? { editScope: scopeToUse } : {}),
          activeStep: sendStep,
          channel: sendChannel,
          activeSlideIndex: sendSlideIndex,
          preferredStyleId: styleToUse,
          truncateFromMessageId,
          answerAsk: extra?.answerAsk,
          ...(webSearchRef.current ? { webSearch: true } : {}),
        });
        return true;
      } catch (err) {
        if (usingComposer) {
          setRefTarget(prevRef, sendChannel);
          if (chatChannelRef.current === sendChannel) {
            setEditingMessageId(prevEditId);
            setEditingMessageAttachments(prevEditAtts);
          }
          setEditScope(prevScope, sendChannel);
        }
        message.error(cleanRpcError(err));
        return false;
      } finally {
        if (ref?.elementPath?.length) pointProgress.settled();
        sendingChatRef.current = false;
      }
    },
    [
      running,
      pointProgress,
      guardKey,
      flushOutlineSave,
      flushDirtyScripts,
      activeStyleId,
      scrollChatToBottom,
      setRefTarget,
      setEditScope,
      webSearch,
      project?.wikiId,
      message,
    ],
  );

  const handleSubmitPointPatch = useCallback(
    async (instruction: string, assetRefs?: StudioAssetRef[]) => {
      const pick = pointPickRef.current;
      if (!pick || sendingChatRef.current) return;
      const trimmed = instruction.trim();
      const hasAssetRefs = Boolean(assetRefs && assetRefs.length > 0);
      if (!trimmed && !hasAssetRefs) return;

      const slideIndex = latestSlidesRef.current?.findIndex((slide) => slide.id === pick.slideId) ?? -1;
      if (slideIndex < 0) {
        message.warning(tr('选中的页面已不存在，请重新选择要修改的元素'));
        return;
      }
      const pad = String(slideIndex + 1).padStart(2, '0');
      const codePrefix = isTemplateProject ? 'L' : 'P';
      const snippet = pick.text.trim() || displayElementRole(pick.role);
      const refTarget: StudioRefTarget = {
        slideIndex,
        slideId: pick.slideId,
        label: `${codePrefix}${pad} · ${displayElementRole(pick.role)}`,
        snippet: snippet.slice(0, 180),
        ...(pick.slotId ? { slotId: pick.slotId } : {}),
        ...(pick.assetId ? { assetId: pick.assetId } : {}),
        ...(pick.iconId ? { iconId: pick.iconId } : {}),
        ...(pick.tagName ? { tagName: pick.tagName } : {}),
        ...(pick.domPath ? { domPath: pick.domPath } : {}),
        elementPath: pick.elementPath,
        ...(pick.blockId ? { blockId: pick.blockId, partId: pick.partId,
          compositionRevision: pick.compositionRevision, compositionKey: pick.compositionKey } : {}),
        ...(pick.inlineStyle ? { inlineStyle: pick.inlineStyle } : {}),
        ...(pick.outerHtmlSnippet ? { outerHtmlSnippet: pick.outerHtmlSnippet } : {}),
        ...(pick.boxMetrics ? { boxMetrics: pick.boxMetrics } : {}),
      };

      // Keep the draft mounted through validation, saves and IPC. The running effect closes it
      // when the turn starts. A preflight rejection must leave the same selection editable.
      const sent = await handleSendChat(trimmed || tr('替换为该素材'), undefined, {
        refTarget,
        ...(hasAssetRefs ? { assetRefs } : {}),
        editScope: 'active-slide',
        overrideSlideIndex: slideIndex,
      });
      if (sent && pointPickRef.current?.anchorId === pick.anchorId) {
        setPointPick(null);
        setPointMode(false);
      }
    },
    [isTemplateProject, handleSendChat, message],
  );

  const handleQuickApplySlotAsset = useCallback(
    async (slotId: string, asset: AssetSummary): Promise<boolean> => {
      const targetProjectId = projectIdRef.current;
      if (!slotId || !asset?.id || !targetProjectId || running || sendingChatRef.current) return false;
      const anchorId = pointPickRef.current?.anchorId;
      try {
        await api.studioApplyAssetToSlot(slotId, asset.id, targetProjectId);
        if (mountedRef.current && anchorId !== undefined && pointPickRef.current?.anchorId === anchorId) {
          handleClosePointPick();
        }
        return true;
      } catch (err) {
        message.error(cleanRpcError(err));
        return false;
      }
    },
    [running, handleClosePointPick, message],
  );

  const handleQuickReplaceIcon = useCallback(
    async (pick: PointPickState, asset: Pick<AssetSummary, 'id' | 'name'>): Promise<boolean> => {
      const targetProjectId = projectIdRef.current;
      if (!pick || !asset?.id || !targetProjectId || running || sendingChatRef.current) return false;
      const slideIndex = latestSlidesRef.current?.findIndex((slide) => slide.id === pick.slideId) ?? -1;
      if (slideIndex < 0) {
        message.warning(tr('选中的页面已不存在，请重新选择要修改的元素'));
        return false;
      }
      const anchorId = pick.anchorId;
      try {
        await api.studioReplaceSlideIcon(
          slideIndex,
          {
            elementPath: pick.elementPath,
            ...(pick.iconId ? { iconId: pick.iconId } : {}),
            ...(pick.assetId ? { assetId: pick.assetId } : {}),
          },
          asset.id,
          targetProjectId,
        );
        if (mountedRef.current && pointPickRef.current?.anchorId === anchorId) {
          handleClosePointPick();
        }
        return true;
      } catch (err) {
        message.error(cleanRpcError(err));
        return false;
      }
    },
    [running, handleClosePointPick, message],
  );

  // Silently check for outdated library assets whenever project or AssetLibrary updatedAt changes
  const refreshOutdatedAssets = useCallback(
    async (expectedProjectId?: string) => {
      const targetId = expectedProjectId ?? projectIdRef.current;
      if (
        !targetId ||
        isTemplateProject ||
        typeof api.studioCheckOutdatedAssets !== 'function'
      ) {
        setOutdatedAssets([]);
        return;
      }
      const seq = ++outdatedCheckSeqRef.current;
      try {
        const refs = await api.studioCheckOutdatedAssets(targetId);
        if (
          !mountedRef.current ||
          outdatedCheckSeqRef.current !== seq ||
          projectIdRef.current !== targetId
        ) {
          return;
        }
        setOutdatedAssets(Array.isArray(refs) ? refs : []);
      } catch {
        if (
          mountedRef.current &&
          outdatedCheckSeqRef.current === seq &&
          projectIdRef.current === targetId
        ) {
          setOutdatedAssets([]);
        }
      }
    },
    [isTemplateProject],
  );

  useEffect(() => {
    if (!project?.id || isTemplateProject) {
      setOutdatedAssets([]);
      return;
    }
    if (running) return;
    void refreshOutdatedAssets(project.id);
  }, [project?.id, project?.updatedAt, assetLibraryVersionKey, isTemplateProject, running, refreshOutdatedAssets]);

  const handleSyncOutdatedAssets = useCallback(async () => {
    const targetId = projectIdRef.current;
    if (!targetId || running || syncingOutdatedAssets) return;
    setSyncingOutdatedAssets(true);
    try {
      const res = await api.studioSyncOutdatedAssets(undefined, targetId);
      if (!mountedRef.current || projectIdRef.current !== targetId) return;
      if (res && res.syncedAssetIds.length > 0) {
        const updatedSlideCount = Array.isArray(res.updatedSlides) ? res.updatedSlides.length : 0;
        const undoKey = formatShortcutLabel('⌘Z');
        if (updatedSlideCount > 0 && res.updatedLogos) {
          message.success(
            tr('已同步 {0} 页素材与最新品牌 Logo（页面改动可按 {1} 撤回）', updatedSlideCount, undoKey),
          );
        } else if (updatedSlideCount > 0) {
          message.success(tr('已同步 {0} 页最新素材，可按 {1} 撤回', updatedSlideCount, undoKey));
        } else if (res.updatedLogos) {
          message.success(tr('已同步最新品牌 Logo'));
        } else {
          message.success(tr('已同步最新素材'));
        }
      } else {
        message.info(tr('当前素材已是最新版本'));
      }
      await refreshOutdatedAssets(targetId);
    } catch (err) {
      message.error(cleanRpcError(err));
    } finally {
      if (mountedRef.current) setSyncingOutdatedAssets(false);
    }
  }, [running, syncingOutdatedAssets, refreshOutdatedAssets, message]);

  const handleLibraryAssetDragStateChange = useCallback((dragging: boolean) => {
    if (dragging) {
      requestAnimationFrame(() => {
        if (mountedRef.current) setDraggingLibraryAsset(true);
      });
    } else {
      setDraggingLibraryAsset(false);
    }
  }, []);

  // Ensure ImageCenter Drawer mask always restores if drag finishes outside the card
  useEffect(() => {
    if (!draggingLibraryAsset) return;
    const clear = () => setDraggingLibraryAsset(false);
    window.addEventListener('dragend', clear, true);
    window.addEventListener('drop', clear, true);
    window.addEventListener('blur', clear);
    return () => {
      window.removeEventListener('dragend', clear, true);
      window.removeEventListener('drop', clear, true);
      window.removeEventListener('blur', clear);
    };
  }, [draggingLibraryAsset]);

  const handleComposerSend = useCallback(
    (
      text: string,
      attachments?: StudioHubAttachment[],
      playbookId?: DeckPlaybookId | null,
      assetRefs?: StudioAssetRef[],
    ) => handleSendChat(text, undefined, { fromComposer: true, attachments, playbookId, assetRefs }),
    [handleSendChat],
  );

  const handleInterjectChat = useCallback(
    async (promptText: string): Promise<boolean> => {
      const text = promptText.trim();
      if (!text || !running || !canInterject || isRunningInOtherChannel || interjectingRef.current) return false;
      interjectingRef.current = true;
      const sendStep = stepRef.current;
      const sendChannel = chatChannelRef.current;
      const sendSlideIndex = activeSlideIndexRef.current;
      const prevRef = refTargetRef.current;
      setRefTarget(null, sendChannel);
      scrollChatToBottom('smooth');
      try {
        await api.studioInterject({
          text,
          refTarget: prevRef ?? undefined,
          activeStep: sendStep,
          channel: sendChannel,
          activeSlideIndex: sendSlideIndex,
          preferredStyleId: activeStyleId,
        });
        return true;
      } catch (err) {
        setRefTarget(prevRef, sendChannel);
        message.error(cleanRpcError(err));
        return false;
      } finally {
        interjectingRef.current = false;
      }
    },
    [running, canInterject, isRunningInOtherChannel, activeStyleId, scrollChatToBottom, setRefTarget, message],
  );

  const handleNewChatSession = useCallback(async () => {
    if (running) return;
    setSessionMenuOpen(false);
    try {
      const ch = chatChannelRef.current;
      await api.studioNewSession(undefined, ch);
      scrollPosByChannelRef.current[ch] = null;
      setEditingMessageId(null);
      setEditingMessageAttachments(null);
      setRefTarget(null, ch);
      composerHandleRef.current?.focus();
    } catch (err) {
      message.error(cleanRpcError(err));
    }
  }, [running, setRefTarget, message]);

  const handleSwitchChatSession = useCallback(
    async (sessionId: string) => {
      if (running) return;
      setSessionMenuOpen(false);
      try {
        const ch = chatChannelRef.current;
        await api.studioSwitchSession(sessionId, ch);
        scrollPosByChannelRef.current[ch] = null;
        setEditingMessageId(null);
        setEditingMessageAttachments(null);
        setRefTarget(null, ch);
        setEditScope('active-slide', ch);
        scrollChatToBottom('auto');
      } catch (err) {
        message.error(cleanRpcError(err));
      }
    },
    [running, setRefTarget, setEditScope, message, scrollChatToBottom],
  );

  const handleDeleteChatSession = useCallback(
    async (sessionId: string) => {
      if (running) return;
      try {
        await api.studioDeleteSession(sessionId, chatChannelRef.current);
        setEditingMessageId(null);
        setEditingMessageAttachments(null);
      } catch (err) {
        message.error(cleanRpcError(err));
      }
    },
    [running, message],
  );

  const handleJumpToRunningChannel = useCallback(() => {
    if (!runningTurnChannel) return;
    setWorkbenchCollapsed(false);
    selectStep(runningTurnChannel === 'script' ? 'script' : hasSlides ? 'slides' : 'outline');
    setRightTab('chat');
  }, [runningTurnChannel, setWorkbenchCollapsed, selectStep, hasSlides]);

  const handleBringScriptSlideToChat = useCallback(
    (idx: number, freshScript?: string) => {
      const slide = latestSlidesRef.current?.[idx];
      if (!slide) return;
      setActiveSlideIndex(idx);
      const pad = String(idx + 1).padStart(2, '0');
      const rawScript = (freshScript ?? slide.cards?.verbatim.script ?? '')
        .replace(/\*\*/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      const snippet = rawScript
        ? rawScript.length > 90
          ? `${rawScript.slice(0, 90)}…`
          : rawScript
        : slide.conclusion || slide.title || '';
      setRefTarget(
        {
          slideIndex: idx,
          slideId: slide.id,
          label: tr('P{0} 讲稿 · {1}', pad, slide.title || tr('第 {0} 页', idx + 1)),
          snippet,
        },
        'script',
      );
      setWorkbenchCollapsed(false);
      selectStep('script');
      setRightTab('chat');
      setTimeout(() => {
        composerHandleRef.current?.focus();
      }, 40);
    },
    [setRefTarget, setWorkbenchCollapsed, selectStep],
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
      if (running) return;
      setRefTarget(m.refTarget ?? null);
      setEditingMessageId(m.id);
      setEditingMessageAttachments(m.attachments ?? null);
      composerHandleRef.current?.fill(m.text, false);
    },
    [running],
  );

  const latestMessagesRef = useRef<StudioChatMessage[]>(channelMessages);
  latestMessagesRef.current = channelMessages;

  const handleRegenerateFromAssistant = useCallback(
    async (assistantMsgId: string) => {
      if (running || sendingChatRef.current) return;
      const list = latestMessagesRef.current ?? [];
      const idx = list.findIndex((item) => item.id === assistantMsgId);
      const targetMsg = idx >= 0 ? list[idx] : undefined;

      // Button-triggered deck builds have no preceding user prompt; re-run generateDeck directly
      // without walking backward and truncating unrelated earlier user turns!
      if (targetMsg?.trigger === 'generate-deck') {
        if (!hasOutline || !guardKey()) return;
        if (pendingOutlineCount > 0) {
          sendingChatRef.current = true;
          try {
            await flushOutlineSave();
            scrollChatToBottom('smooth');
            setPurePreview(false);
            setStep('slides');
            setRightTab('chat');
            await api.studioGenerateDeck({ onlyPending: true });
          } catch (err) {
            message.error(cleanRpcError(err));
          } finally {
            sendingChatRef.current = false;
          }
          return;
        }
        if (hasSlides) {
          modal.confirm({
            title: tr('按大纲重新生成整套幻灯片？'),
            content: tr('将根据当前大纲重新生成全部 {0} 页画面（各页历史版本仍会保留在回退列表里；口播稿可在定稿后统一生成）。', outlineDraft?.slides.length ?? project?.slides.length ?? 0),
            okText: tr('重新生成'),
            cancelText: tr('取消'),
            onOk: async () => {
              if (running || sendingChatRef.current) return;
              sendingChatRef.current = true;
              try {
                await flushOutlineSave();
                scrollChatToBottom('smooth');
                await api.studioGenerateDeck();
              } catch (err) {
                message.error(cleanRpcError(err));
              } finally {
                sendingChatRef.current = false;
              }
            },
          });
          return;
        }
        sendingChatRef.current = true;
        try {
          await flushOutlineSave();
          scrollChatToBottom('smooth');
          await api.studioGenerateDeck();
        } catch (err) {
          message.error(cleanRpcError(err));
        } finally {
          sendingChatRef.current = false;
        }
        return;
      }

      // Only pair with the immediately preceding user message (never walk past earlier assistant milestones).
      const immediatePrev = idx > 0 ? list[idx - 1] : idx < 0 ? list[list.length - 1] : undefined;
      if (immediatePrev && immediatePrev.role === 'user' && (immediatePrev.text.trim() || immediatePrev.attachments?.length)) {
        await handleSendChat(immediatePrev.text, undefined, {
          refTarget: immediatePrev.refTarget,
          messageAttachments: immediatePrev.attachments,
          truncateFromMessageId: immediatePrev.id,
        });
        return;
      }

      if (chatChannelRef.current === 'deck' && hasOutline && targetMsg?.trigger !== 'system') {
        if (!guardKey()) return;
        sendingChatRef.current = true;
        try {
          await flushOutlineSave();
          scrollChatToBottom('smooth');
          await api.studioGenerateDeck();
        } catch (err) {
          message.error(cleanRpcError(err));
        } finally {
          sendingChatRef.current = false;
        }
      }
    },
    [
      running,
      handleSendChat,
      hasOutline,
      hasSlides,
      pendingOutlineCount,
      outlineDraft?.slides.length,
      project?.slides.length,
      guardKey,
      flushOutlineSave,
      scrollChatToBottom,
      modal,
      message,
    ],
  );

  const handleAnswerAsk = useCallback(
    (messageId: string, stepId: string, answer: string, skipped?: boolean): Promise<boolean> =>
      handleSendChat(answer, undefined, {
        answerAsk: { messageId, stepId, answer, skipped },
      }),
    [handleSendChat],
  );

  const { dragCount, dropProps } = useStudioFileDrop({
    scope: `${project?.id}:${chatChannel}:${activeChannelSessionId}`,
    disabled: running || workbenchCollapsed,
    openChat: () => setRightTab('chat'),
    addAttachments: (items) => composerHandleRef.current?.addAttachments(items),
  });

  const persistOutlineDraft = useCallback(
    (next: StudioOutline, immediate = false) => {
      setOutlineDraft(next);
      outlineQueued.current = next;
      outlineQueuedProjectId.current = projectIdRef.current;
      if (outlineTimer.current) clearTimeout(outlineTimer.current);
      if (immediate) void flushOutlineSave();
      else outlineTimer.current = setTimeout(() => void flushOutlineSave(), 600);
    },
    [flushOutlineSave],
  );

  const handleCreateBlankOutline = useCallback(() => {
    const firstId = `s-${Date.now().toString(36)}-1`;
    const blank: StudioOutline = {
      projectName: project?.title || tr('新建演示方案'),
      audience: tr('业务与信息化评审团队'),
      positioning: tr('一句话概括本方案的核心价值主张与交付目标'),
      coreBase: '',
      boundaries: [],
      styleId: activeStyleId,
      brandName: '',
      talkSec: 900,
      qaSec: 600,
      slides: [
        {
          id: firstId,
          chapter: tr('开场'),
          title: project?.title || tr('新建演示方案'),
          layoutId: 'cover',
          conclusion: tr('副标题或汇报单位署名'),
          pointsMarkdown: '',
          visualBrief: '',
          speakerIntent: '',
          budgetSec: 45,
        },
        {
          id: `s-${Date.now().toString(36)}-2`,
          chapter: tr('核心方案'),
          title: tr('在这里填写结论式页面主标题'),
          layoutId: 'auto',
          conclusion: tr('一句话点明本页要传达的核心判断'),
          pointsMarkdown: tr('关键举措一：核心做法与量化成效\n关键举措二：架构支撑与运行机制\n关键举措三：落地周期与安全保障'),
          visualBrief: '',
          speakerIntent: '',
          budgetSec: 90,
        },
        {
          id: `s-${Date.now().toString(36)}-3`,
          chapter: tr('总结'),
          title: tr('总结与下一步合作建议'),
          layoutId: 'closing',
          conclusion: tr('携手推进分阶段落地，确保业务成效可衡量'),
          pointsMarkdown: '',
          visualBrief: '',
          speakerIntent: '',
          budgetSec: 45,
        },
      ],
    };
    persistOutlineDraft(blank);
    setExpandedOutlineId(firstId);
  }, [project?.title, activeStyleId, persistOutlineDraft]);

  const handleSelectStyle = useCallback(
    async (styleId: PptStyleId) => {
      if (!outlineDraft) {
        setPreferredStyle(styleId);
        return;
      }
      if (styleId === outlineDraft.styleId) {
        setPreferredStyle(styleId);
        return;
      }
      await flushOutlineSave();
      if (!hasSlides) {
        try {
          await api.studioApplyTweaks({ styleId });
          setPreferredStyle(styleId);
        } catch (err) {
          message.error(cleanRpcError(err));
        }
        return;
      }
      const local = project?.slides.every(s => s.componentInfo?.status === 'ready');
      if (!local && !guardKey()) return;
      modal.confirm({
        title: tr('切换整套视觉风格？'),
        content: local ? tr('将按新风格重新排版组件，保留现有数据和高亮。') : tr('将用 AI 把已生成的 {0} 页逐页迁移到新风格（各页旧版本仍可回退）。', latestSlidesRef.current?.length ?? 0),
        okText: tr('迁移整套风格'),
        cancelText: tr('取消'),
        onOk: () => {
          void api
            .studioApplyTweaks({ styleId })
            .then(() => {
              if (mountedRef.current) setPreferredStyle(styleId);
            })
            .catch((err) => {
              message.error(cleanRpcError(err));
            });
        },
      });
    },
    [project, outlineDraft, setPreferredStyle, flushOutlineSave, hasSlides, guardKey, message, modal],
  );

  const handleGeneratePendingSlides = useCallback(async () => {
    if (running || sendingChatRef.current) return;
    if (!guardKey()) return;
    sendingChatRef.current = true;
    try {
      await flushOutlineSave();
      setPurePreview(false);
      setStep('slides');
      setRightTab('chat');
      await api.studioGenerateDeck({ onlyPending: true });
    } catch (err) {
      message.error(cleanRpcError(err));
    } finally {
      sendingChatRef.current = false;
    }
  }, [running, guardKey, flushOutlineSave, message]);

  const handleOpenOutlineReview = useCallback(
    (targetStep: StudioStep) => {
      if (targetStep === 'outline' && firstPendingOutlineId) {
        setExpandedOutlineId(firstPendingOutlineId);
      }
      selectStep(targetStep);
    },
    [firstPendingOutlineId, selectStep],
  );

  const handleGenerateDeck = useCallback(async () => {
    if (running || sendingChatRef.current) return;
    if (!guardKey()) return;
    const runGenerate = async () => {
      sendingChatRef.current = true;
      try {
        await flushOutlineSave();
        setPurePreview(false);
        setStep('slides');
        setRightTab('chat');
        await api.studioGenerateDeck();
      } catch (err) {
        message.error(cleanRpcError(err));
      } finally {
        sendingChatRef.current = false;
      }
    };
    if (project && project.slides.length > 0) {
      modal.confirm({
        title: tr('按大纲重新生成整套幻灯片？'),
        content: tr('将根据当前大纲重新生成全部 {0} 页画面（各页历史版本仍会保留在回退列表里；口播稿可在定稿后统一生成）。', outlineDraft?.slides.length ?? project.slides.length),
        okText: tr('重新生成'),
        cancelText: tr('取消'),
        onOk: runGenerate,
      });
      return;
    }
    await runGenerate();
  }, [running, guardKey, flushOutlineSave, project, outlineDraft?.slides.length, modal, message]);

  const executeSyncToPrep = useCallback(
    async (explicitProjectId?: string) => {
      const targetProjectId = explicitProjectId ?? projectIdRef.current;
      if (!targetProjectId || !project || project.slides.length === 0 || syncingRef.current) return;
      if (!mountedRef.current || projectIdRef.current !== targetProjectId) return;
      syncingRef.current = true;
      try {
        await flushDirtyScripts();
        if (!mountedRef.current || projectIdRef.current !== targetProjectId) return;
        const preview = await api.studioPreviewSync(targetProjectId);
        if (!mountedRef.current || projectIdRef.current !== targetProjectId) return;
        if (preview.protectedSlides.length > 0) {
          syncTargetProjectIdRef.current = targetProjectId;
          setSyncPreview(preview);
          setSyncModalOpen(true);
          return;
        }
        const deckId = await api.studioSyncToPrep(true, targetProjectId);
        if (deckId && mountedRef.current && projectIdRef.current === targetProjectId) {
          onSyncedToPrep(deckId);
        }
      } catch (err) {
        if (mountedRef.current && projectIdRef.current === targetProjectId) {
          message.error(cleanRpcError(err));
        }
      } finally {
        syncingRef.current = false;
      }
    },
    [project, flushDirtyScripts, onSyncedToPrep, message],
  );

  const handleClickSyncToPrep = useCallback(async () => {
    const targetProjectId = projectIdRef.current;
    if (!targetProjectId || !project || project.slides.length === 0 || syncingRef.current) return;
    await flushDirtyScripts();
    if (!mountedRef.current || projectIdRef.current !== targetProjectId) return;
    const currentSlides = latestSlidesRef.current ?? project.slides;
    const missingCount = currentSlides.filter(
      (s) => !s.skip && !s.cards?.verbatim.script?.trim(),
    ).length;
    if (missingCount > 0) {
      const instance = modal.confirm({
        title: tr('还有 {0} 页未生成口播稿', missingCount),
        content: tr('建议先通读最终画布一次性生成全篇连贯口播稿，再转入提词器；也可以先直接同步当前画布。'),
        footer: (
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
            <Button onClick={() => instance.destroy()}>{tr('取消')}</Button>
            <Button
              onClick={() => {
                instance.destroy();
                if (!mountedRef.current || projectIdRef.current !== targetProjectId) return;
                void executeSyncToPrep(targetProjectId);
              }}
            >
              {tr('直接同步')}
            </Button>
            <Button
              type="primary"
              onClick={async () => {
                instance.destroy();
                if (!mountedRef.current || projectIdRef.current !== targetProjectId) return;
                if (!guardKey('script')) return;
                try {
                  const res = await api.studioGenerateDeckScripts({ mode: 'missing', preserveEdited: true });
                  if (
                    !mountedRef.current ||
                    projectIdRef.current !== targetProjectId ||
                    res.aborted ||
                    res.failed ||
                    res.partial ||
                    (res.projectId && res.projectId !== targetProjectId)
                  ) {
                    return;
                  }
                  await executeSyncToPrep(targetProjectId);
                } catch (err) {
                  if (mountedRef.current && projectIdRef.current === targetProjectId) {
                    message.error(cleanRpcError(err));
                  }
                }
              }}
            >
              {tr('生成口播稿并转入')}
            </Button>
          </div>
        ),
      });
      return;
    }
    await executeSyncToPrep(targetProjectId);
  }, [project, flushDirtyScripts, modal, guardKey, executeSyncToPrep, message]);

  const confirmSyncWithChoice = useCallback(
    async (keepEditedCards: boolean) => {
      const targetProjectId = syncTargetProjectIdRef.current ?? projectIdRef.current;
      if (!targetProjectId || syncingRef.current) return;
      if (!mountedRef.current || projectIdRef.current !== targetProjectId) {
        setSyncModalOpen(false);
        return;
      }
      syncingRef.current = true;
      setSyncModalOpen(false);
      try {
        await flushDirtyScripts();
        if (!mountedRef.current || projectIdRef.current !== targetProjectId) return;
        const deckId = await api.studioSyncToPrep(keepEditedCards, targetProjectId);
        if (deckId && mountedRef.current && projectIdRef.current === targetProjectId) {
          onSyncedToPrep(deckId);
        }
      } catch (err) {
        if (mountedRef.current && projectIdRef.current === targetProjectId) {
          message.error(cleanRpcError(err));
        }
      } finally {
        syncingRef.current = false;
      }
    },
    [flushDirtyScripts, onSyncedToPrep, message],
  );

  const jumpToSlideStayInStep = useCallback(
    (idx: number) => jumpToSlide(idx, false),
    [jumpToSlide],
  );

  const jumpToSlideOpenCanvas = useCallback(
    (idx: number) => jumpToSlide(idx, true),
    [jumpToSlide],
  );

  const jumpToSlideInCurrentView = useCallback(
    (idx: number) => jumpToSlide(idx, stepRef.current !== 'script'),
    [jumpToSlide],
  );

  const handleOutlinePickStyle = useCallback(
    (styleId: PptStyleId) => {
      void handleSelectStyle(styleId);
    },
    [handleSelectStyle],
  );

  const handleOutlineChooseLogo = useCallback(async () => {
    await flushOutlineSave();
    try {
      await api.studioChooseLogo();
    } catch (err) {
      message.error(cleanRpcError(err));
    }
  }, [flushOutlineSave, message]);

  const handleOutlineChooseLibraryLogo = useCallback(
    async (assetId: string) => {
      await flushOutlineSave();
      try {
        await api.studioApplyAssetAsLogo(assetId, projectIdRef.current ?? undefined);
      } catch (err) {
        message.error(cleanRpcError(err));
      }
    },
    [flushOutlineSave, message],
  );

  const handleOutlineExport = useCallback(async () => {
    await flushOutlineSave();
    try {
      await api.studioExportOutline();
    } catch (err) {
      message.error(cleanRpcError(err));
    }
  }, [flushOutlineSave, message]);

  const handleGoSlidesStep = useCallback(() => selectStep('slides'), [selectStep]);

  const handleOutlineJumpSlide = useCallback(
    (slideId: string) => {
      const slides = latestSlidesRef.current;
      if (!slides || slides.length === 0) return;
      const realIdx = slides.findIndex((sl) => sl.id === slideId);
      if (realIdx >= 0) jumpToSlide(realIdx, false);
    },
    [jumpToSlide],
  );

  const handleAddDesignSources = useCallback(() => {
    void api.studioChooseDesignSources().catch((err) => message.error(cleanRpcError(err)));
  }, [message]);

  const handleTemplateJumpSlide = useCallback(
    (idx: number) => {
      if ((latestSlidesRef.current?.length ?? 0) > 0) jumpToSlide(idx, true);
    },
    [jumpToSlide],
  );

  const handleChangeSpeakingStyle = useCallback(async (patch: SettingsPatch) => {
    await api.updateSettings(patch);
  }, []);

  const handleDismissStale = useCallback((idx: number) => api.studioDismissCardsStale(idx), []);

  const handleUpdateBudget = useCallback((idx: number, sec: number) => api.studioUpdateSlideBudget(idx, sec), []);

  const handleRewriteSlideCards = useCallback(
    async (idx: number, action: StudioScriptRewriteAction, instruction?: string) => {
      if (!guardKey('script')) return false;
      setRightTab('chat');
      return api.studioRewriteSlideCards(idx, action, instruction);
    },
    [guardKey],
  );

  const handleRebalanceScripts = useCallback(
    async (talkSec: number, rewriteStale: boolean) => {
      if (rewriteStale && !guardKey('script')) return;
      await api.studioRebalanceScripts(talkSec, rewriteStale);
    },
    [guardKey],
  );

  const handleGenerateDeckScripts = useCallback(
    async (opts?: StudioGenerateScriptsOptions) => {
      if (!guardKey('script')) return { generated: 0, skippedEdited: 0 };
      setRightTab('chat');
      return api.studioGenerateDeckScripts(opts);
    },
    [guardKey],
  );

  const handleInspectorSwitchLayout = useCallback(
    (layoutId: string) => {
      if (!guardKey()) return;
      void api
        .studioSwitchLayout(activeSlideIndexRef.current, layoutId)
        .catch((err) => message.error(cleanRpcError(err)));
    },
    [guardKey, message],
  );

  const handleInspectorRestoreRevision = useCallback(
    (revId: string) => {
      const slideId = currentSlideIdRef.current;
      if (!slideId) return;
      return api.studioRestoreRevision(slideId, revId).catch((err) => {
        message.error(cleanRpcError(err));
      });
    },
    [message],
  );

  const handleInspectorFixLiveOverflow = useCallback(() => {
    if (!guardKey()) return;
    void api
      .studioShortenOverflow(activeSlideIndexRef.current, undefined, liveSlideIssuesRef.current)
      .catch((err) => message.error(cleanRpcError(err)));
  }, [guardKey, message]);

  const handleOpenCheckModal = useCallback(() => {
    setCheckTab('layout');
    setCheckOpen(true);
  }, []);
  const handleOpenFactCheckModal = useCallback(() => {
    setCheckTab('fact');
    setCheckOpen(true);
  }, []);
  const handleOpenImagesDrawer = useCallback(() => setImagesOpen(true), []);

  const handleRestoreScriptRevision = useCallback(
    async (slideId: string, revId: string): Promise<boolean> => {
      try {
        return await api.studioRestoreScriptRevision(slideId, revId);
      } catch (err) {
        message.error(cleanRpcError(err));
        return false;
      }
    },
    [message],
  );

  const handleRestoreCurrentScriptRevision = useCallback(
    (revId: string) => {
      const slideId = currentSlideIdRef.current;
      return slideId ? handleRestoreScriptRevision(slideId, revId) : Promise.resolve(false);
    },
    [handleRestoreScriptRevision],
  );

  const handleGeneratePendingImages = useCallback(() => {
    void api.studioGenerateImages(undefined, false).catch((err) => {
      message.error(cleanRpcError(err));
    });
  }, [message]);

  const handleOpenImageCenter = useCallback(() => {
    setImagesOpen(true);
  }, []);

  const handleExportPptx = useCallback(async () => {
    if (exportingRef.current) return;
    exportingRef.current = true;
    try {
      await flushDirtyScripts();
      await api.studioExportPptx();
    } catch (err) {
      message.error(cleanRpcError(err));
    } finally {
      exportingRef.current = false;
    }
  }, [flushDirtyScripts, message]);

  const handleExportPdf = useCallback(async () => {
    if (exportingRef.current) return;
    exportingRef.current = true;
    try {
      await flushDirtyScripts();
      await api.studioExportPdf();
    } catch (err) {
      message.error(cleanRpcError(err));
    } finally {
      exportingRef.current = false;
    }
  }, [flushDirtyScripts, message]);

  const handleDismissEditing = useCallback(() => {
    setEditingMessageId(null);
    setEditingMessageAttachments(null);
  }, []);
  const handleToggleEditScope = useCallback(() => {
    setEditScope((cur) => (cur === 'all-slides' ? 'active-slide' : 'all-slides'));
  }, []);
  const handleDismissRefTarget = useCallback(() => setRefTarget(null), []);

  const handleSaveCards = useCallback(
    async (idx: number, cards: SlideCards, opts?: { silent?: boolean }): Promise<boolean> => {
      const targetProjectId = projectIdRef.current ?? undefined;
      try {
        const saved = await api.studioUpdateCards(idx, cards, targetProjectId);
        if (saved && !opts?.silent) message.success(tr('P{0} 讲稿与提词卡已保存', idx + 1));
        return saved;
      } catch (err) {
        message.error(cleanRpcError(err));
        return false;
      }
    },
    [message],
  );

  const totalCheckIssues =
    (project?.checkReport?.problems.length ?? 0) + (project?.checkReport?.residue.length ?? 0);
  const pendingAiSlots = slots.filter((s) => s.media !== 'video' && !s.userSource && !s.src && s.prompt.trim()).length;
  const pendingPromptlessAiSlots = slots.filter((s) => s.media !== 'video' && !s.userSource && !s.src && !s.prompt.trim()).length;
  const pendingUserSlots = slots.filter((s) => s.media !== 'video' && s.userSource && !s.src).length;
  const pendingSlotsTotal = pendingAiSlots + pendingPromptlessAiSlots + pendingUserSlots;

  // Unified rendered messages (merges live visibleActiveTurn cleanly by stable message ID so settling never unmounts/flickers),
  // plus hoisted O(N) memoized IDs so the message loop avoids O(N²) scans on 60ms streaming ticks.
  const { renderedMessages, lastOutlineReadyId, firstDeckReadyId, lastDeckReadyId, lastAskMsgId, lastAssistantId } =
    useMemo(() => {
      let outlineId: string | null = null;
      let firstDeckId: string | null = null;
      let deckId: string | null = null;
      let assistantId: string | null = null;
      const persisted = channelMessages;
      for (const m of persisted) {
        if (m.kind === 'outline-ready') outlineId = m.id;
        if (m.kind === 'deck-ready') {
          if (!firstDeckId) firstDeckId = m.id;
          deckId = m.id;
        }
        if (m.role === 'assistant') assistantId = m.id;
      }

      const combined = visibleActiveTurn
        ? persisted.some((m) => m.id === visibleActiveTurn.id)
          ? persisted.map((m) => (m.id === visibleActiveTurn.id ? visibleActiveTurn : m))
          : [...persisted, visibleActiveTurn]
        : persisted;
      if (visibleActiveTurn?.role === 'assistant') {
        assistantId = visibleActiveTurn.id;
      }
      if (visibleActiveTurn && !visibleActiveTurn.streaming) {
        if (visibleActiveTurn.kind === 'outline-ready') outlineId = visibleActiveTurn.id;
        if (visibleActiveTurn.kind === 'deck-ready') {
          if (!firstDeckId) firstDeckId = visibleActiveTurn.id;
          deckId = visibleActiveTurn.id;
        }
      }

      // Strictly check only the very last message so historical unanswered ClarifyCards never stay armed
      // with global 1-9 hotkeys after subsequent user/assistant turns.
      const latestMsg = combined.length > 0 ? combined[combined.length - 1] : undefined;
      const askId =
        latestMsg &&
        latestMsg.role === 'assistant' &&
        (latestMsg.steps ?? []).some((s) => s.kind === 'ask' && !s.answered && !s.skipped)
          ? latestMsg.id
          : null;
      return {
        renderedMessages: combined,
        lastOutlineReadyId: outlineId,
        firstDeckReadyId: firstDeckId,
        lastDeckReadyId: deckId,
        lastAskMsgId: askId,
        lastAssistantId: assistantId,
      };
    }, [channelMessages, visibleActiveTurn]);

  const outlineStyleName = useMemo(
    () =>
      outlineDraft
        ? catalogs.find((c) => c.id === outlineDraft.styleId)?.name ?? outlineDraft.styleId
        : '',
    [outlineDraft, catalogs],
  );

  // Top-right overflow menu items (memoized so streaming activeTurn deltas never rebuild AntD menu JSX)
  const hasOutlineObj = Boolean(project?.outline);
  const hasProjectObj = Boolean(project);
  const overflowMenuItems = useMemo<MenuProps['items']>(
    () => [
      ...(hasSlides
        ? [
            {
              key: 'images',
              icon: <RiImage2Line size={14} />,
              label:
                pendingSlotsTotal > 0 ? tr('配图中心（{0} 处待补齐）', pendingSlotsTotal) : tr('配图中心'),
            },
            {
              key: 'check',
              icon: <RiShieldCheckLine size={14} />,
              label:
                totalCheckIssues > 0
                  ? tr('全篇版面检查（{0} 处待处理）', totalCheckIssues)
                  : tr('全篇版面检查'),
            },
          ]
        : []),
      ...(hasOutlineObj
        ? [
            {
              key: 'tweaks',
              icon: <RiEqualizerLine size={14} />,
              label: tr('全局风格与品牌微调'),
            },
          ]
        : []),
      ...(hasSlides || hasOutline ? [{ type: 'divider' as const }] : []),
      ...(hasSlides && !isTemplateProject && project?.wikiId
        ? [
            {
              key: 'fact-check',
              icon: <RiShieldCheckLine size={14} />,
              label:
                urgentFactIssues > 0
                  ? t(
                      `导出前口径核验（${urgentFactIssues} 处待关注）`,
                      `Pre-export fact check (${urgentFactIssues} issues)`,
                    )
                  : factCheckClean
                    ? t('导出前口径核验（已核验）', 'Pre-export fact check (Verified)')
                    : t('导出前口径核验', 'Pre-export fact check'),
            },
          ]
        : []),
      ...(hasSlides
        ? [
            {
              key: 'export-pptx',
              icon: <RiSlideshowLine size={14} />,
              label: tr('导出可编辑 PPTX（含演讲者备注）'),
            },
            {
              key: 'export-pdf',
              icon: <RiDownload2Line size={14} />,
              label: tr('导出矢量 PDF'),
            },
            {
              key: 'export-html',
              icon: <RiHtml5Line size={14} />,
              label: tr('导出独立演示 HTML (.html)'),
            },
          ]
        : []),
      ...(hasOutline
        ? [
            {
              key: 'export-md',
              icon: <RiFileTextLine size={14} />,
              label: tr('导出大纲文档 (.md)'),
            },
          ]
        : []),
      ...(hasProjectObj
        ? [
            { type: 'divider' as const },
            {
              key: 'delete-project',
              danger: true,
              icon: <RiDeleteBinLine size={14} />,
              label: tr('删除当前方案'),
            },
          ]
        : []),
    ],
    [
      uiLocale(),
      hasSlides,
      isTemplateProject,
      project?.wikiId,
      urgentFactIssues,
      factCheckClean,
      pendingSlotsTotal,
      totalCheckIssues,
      hasOutlineObj,
      hasOutline,
      hasProjectObj,
    ],
  );

  const handleOverflowMenuClick: MenuProps['onClick'] = async ({ key }) => {
    switch (key) {
      case 'images':
        setImagesOpen(true);
        break;
      case 'check':
        setCheckTab('layout');
        setCheckOpen(true);
        break;
      case 'fact-check':
        setCheckTab('fact');
        setCheckOpen(true);
        break;
      case 'tweaks':
        setTweaksOpen(true);
        break;
      case 'export-pptx':
        await handleExportPptx();
        break;
      case 'export-pdf':
        await handleExportPdf();
        break;
      case 'export-html':
        if (exportingRef.current) break;
        exportingRef.current = true;
        try {
          await api.studioExportHtml();
        } catch (err) {
          message.error(cleanRpcError(err));
        } finally {
          exportingRef.current = false;
        }
        break;
      case 'export-md':
        if (exportingRef.current) break;
        exportingRef.current = true;
        try {
          await flushOutlineSave();
          await api.studioExportOutline();
        } catch (err) {
          message.error(cleanRpcError(err));
        } finally {
          exportingRef.current = false;
        }
        break;
      case 'delete-project':
        if (!project) break;
        modal.confirm({
          title: tr('删除创作坊方案「{0}」？', project.title),
          content:
            tr('该方案的大纲与 HTML 画布文件将移入废纸篓；如果之前已同步到项目，项目里的提词卡不受影响。'),
          okText: tr('删除方案'),
          okButtonProps: { danger: true },
          cancelText: tr('取消'),
          onOk: async () => {
            discardPendingOutline();
            try {
              await api.studioDeleteProject(project.id);
              clearStudioProjectPersistence(project.id);
              onBackToHub();
            } catch (err) {
              message.error(cleanRpcError(err));
            }
          },
        });
        break;
    }
  };

  const briefFiles = project?.brief.files ?? [];
  const briefFilesCount = briefFiles.length;
  const uploadedImages = project?.uploadedImages ?? [];
  const uploadedImagesCount = uploadedImages.length;
  const uploadedVideos = project?.uploadedVideos ?? [];
  const uploadedVideosCount = uploadedVideos.length;
  const activeProjectIdRef = useRef<string | undefined>(project?.id);
  activeProjectIdRef.current = project?.id;
  const inFlightUploadedVideosRef = useRef<Set<string>>(new Set());
  const doneUploadedVideosRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    const pid = project?.id;
    const list = project?.uploadedVideos;
    if (!pid || !list || list.length === 0) return;
    for (const vid of list) {
      if (vid.posterRelPath) continue;
      const key = `${pid}:${vid.id}`;
      if (inFlightUploadedVideosRef.current.has(key) || doneUploadedVideosRef.current.has(key)) continue;
      inFlightUploadedVideosRef.current.add(key);
      void (async () => {
        try {
          const videoUrl = `studio://project/${encodeURIComponent(pid)}/deck/${vid.assetRelPath}?v=${Date.now()}`;
          const extracted = await extractVideoPosterAndMeta(videoUrl);
          if (extracted.ok) {
            const saved = await api.studioSaveUploadedVideoPoster(
              vid.id,
              extracted.posterDataUrl,
              extracted.durationSec,
              pid,
            );
            if (saved) {
              doneUploadedVideosRef.current.add(key);
            }
          } else {
            doneUploadedVideosRef.current.add(key);
            if (mountedRef.current && activeProjectIdRef.current === pid) {
              message.warning(
                extracted.reason === 'codec-unsupported'
                  ? tr('视频「{0}」编码暂不被内置播放器支持（常见于 HEVC/H.265 .mov），建议转为 H.264 .mp4 后再使用', vid.name)
                  : tr('无法读取视频「{0}」的首帧，请确认文件未损坏', vid.name),
                6,
              );
            }
          }
        } catch (err) {
          console.warn('[studio] failed to probe uploaded video:', vid.name, err);
        } finally {
          inFlightUploadedVideosRef.current.delete(key);
        }
      })();
    }
  }, [project?.id, project?.uploadedVideos, message]);
  const outlineCount = outlineDraft?.slides.length ?? 0;
  const slidesCount = project?.slides.length ?? 0;
  const doneSlidesCount = project?.slides.filter((s) => s.status === 'done').length ?? 0;
  const allSlidesDone = slidesCount > 0 && doneSlidesCount >= slidesCount;
  // A stale `progress.stage === 'slides'` must not keep the per-page bar alive once every page is done
  // (e.g. the agent is now refining one page) — that produced the contradictory "19 / 19 · P17" pill.
  const isGeneratingSlides = Boolean(
    running &&
      (project?.slides.some((s) => s.status === 'generating') ||
        (progress?.stage === 'slides' && !allSlidesDone)),
  );
  // The page actually being generated (not the page the user happens to be viewing).
  const generatingSlideIndex = useMemo(() => {
    const slides = project?.slides ?? [];
    const gen = slides.findIndex((s) => s.status === 'generating');
    if (gen >= 0) return gen;
    const pending = slides.findIndex((s) => s.status !== 'done');
    return pending >= 0 ? pending : Math.max(0, slides.length - 1);
  }, [project?.slides]);
  const generatingSlide = project?.slides[generatingSlideIndex] ?? null;
  // Rolling per-page duration → remaining-time estimate for the live generation ring.
  const genPaceRef = useRef<{ lastDone: number; lastAt: number; samples: number[] }>({
    lastDone: -1,
    lastAt: 0,
    samples: [],
  });
  const [genEtaSec, setGenEtaSec] = useState<number | null>(null);
  useEffect(() => {
    const pace = genPaceRef.current;
    if (!isGeneratingSlides) {
      pace.lastDone = -1;
      pace.samples = [];
      setGenEtaSec(null);
      return;
    }
    const now = Date.now();
    if (pace.lastDone >= 0 && doneSlidesCount > pace.lastDone) {
      const per = (now - pace.lastAt) / (doneSlidesCount - pace.lastDone);
      pace.samples = [...pace.samples, per].slice(-5);
    }
    if (pace.lastDone !== doneSlidesCount) {
      pace.lastDone = doneSlidesCount;
      pace.lastAt = now;
    }
    if (pace.samples.length === 0) {
      setGenEtaSec(null);
      return;
    }
    const avg = pace.samples.reduce((a, b) => a + b, 0) / pace.samples.length;
    setGenEtaSec(Math.max(1, Math.round(((slidesCount - doneSlidesCount) * avg) / 1000)));
  }, [isGeneratingSlides, doneSlidesCount, slidesCount]);
  const genEtaLabel =
    genEtaSec == null
      ? null
      : genEtaSec >= 60
        ? tr('约剩 {0} 分钟', Math.round(genEtaSec / 60))
        : tr('约剩 {0} 秒', genEtaSec);

  const outlineDone = hasOutline || hasSlides;
  const slidesDone = hasSlides;
  const { scriptReadyCount, missingScriptSlideNumbers, slideIds } = useMemo(() => {
    let ready = 0;
    const missing: number[] = [];
    const ids: string[] = [];
    (project?.slides ?? []).forEach((s, idx) => {
      ids.push(s.id);
      if (s.skip) return;
      if (s.cards?.verbatim.script?.trim()) {
        ready += 1;
      } else {
        missing.push(idx + 1);
      }
    });
    return { scriptReadyCount: ready, missingScriptSlideNumbers: missing, slideIds: ids };
  }, [project?.slides]);
  const scriptsDone = hasSlides && scriptReadyCount > 0 && missingScriptSlideNumbers.length === 0;
  // Preserve a deleted reference until explicitly dismissed. Silently dropping it would send
  // the edited prompt as an ordinary chat request against a different slide.
  const composerTarget = refTarget && resolveStudioRefTarget(refTarget, slideIds, isTemplateProject);

  const stepItems: Array<{
    key: StudioStep;
    num: string;
    label: string;
    count: number;
    done: boolean;
  }> = isTemplateProject
    ? [
        {
          key: 'outline',
          num: '1',
          label: tr('设计规范'),
          count: project?.designSources?.length ?? 0,
          done: Boolean(project?.templateDraft?.styleMd?.trim()),
        },
        {
          key: 'slides',
          num: '2',
          label: tr('版式画布'),
          count: slidesCount,
          done: slidesDone,
        },
      ]
    : [
        { key: 'outline', num: '1', label: tr('大纲'), count: outlineCount, done: outlineDone },
        { key: 'slides', num: '2', label: tr('页面'), count: slidesCount, done: slidesDone },
        { key: 'script', num: '3', label: tr('讲稿'), count: scriptReadyCount, done: scriptsDone },
      ];

  const activeImagingProgress = useMemo(
    () =>
      running && progress?.stage === 'imaging'
        ? { done: progress.done, total: progress.total, label: progress.label }
        : null,
    [running, progress?.stage, progress?.done, progress?.total, progress?.label],
  );
  const activeDeliveryMode = outlineDraft?.deliveryMode ?? project?.outline?.deliveryMode;

  const activeWikis = useMemo(() => wikis.filter((w) => !w.archived), [wikis]);
  const assignedWiki = wikis.find((wiki) => wiki.id === project?.wikiId);
  const displayTitle = project?.title || (isTemplateProject ? tr('未命名模板') : tr('未命名演示方案'));

  const libraryUploadedImages = useMemo(
    () => uploadedImages.filter((img) => img.origin === 'library'),
    [uploadedImages],
  );
  const sessionUploadedImages = useMemo(
    () => uploadedImages.filter((img) => img.origin !== 'library'),
    [uploadedImages],
  );

  // Close materials popover, inline save form, fact-check & backflow state when switching Studio projects
  useEffect(() => {
    setBriefPopOpen(false);
    setSaveImgDraft(null);
    setBackflowModalOpen(false);
    setBackflowSelectedNames([]);
  }, [project?.id]);

  // ── Knowledge Base Fact-Check (cached by slide revision + wiki updatedAt) ──
  const factCheckVersionKey =
    project && project.wikiId && !isTemplateProject
      ? `${project.id}:${project.wikiId}:${project.slides.length}:${project.deckVersion}:${project.stateRevision ?? 0}:${assignedWiki?.updatedAt ?? ''}`
      : null;

  useEffect(() => {
    factCheckSeqRef.current += 1;
    factCheckAttemptedKeyRef.current = null;
    setFactCheckReport(null);
    setFactCheckCacheKey(null);
    setFactCheckLoading(false);
  }, [project?.id, project?.wikiId]);

  const runStudioFactCheck = useCallback(
    async (opts?: { flush?: boolean }) => {
      const targetProjectId = projectIdRef.current;
      if (!targetProjectId || !project?.wikiId || isTemplateProject) return;
      const seq = ++factCheckSeqRef.current;
      factCheckAttemptedKeyRef.current = factCheckVersionKey;
      setFactCheckLoading(true);
      try {
        if (opts?.flush) {
          await flushDirtyScripts();
          if (
            !mountedRef.current ||
            projectIdRef.current !== targetProjectId ||
            factCheckSeqRef.current !== seq
          ) {
            return;
          }
        }
        const report = await api.studioRunFactCheck(targetProjectId);
        if (
          !mountedRef.current ||
          projectIdRef.current !== targetProjectId ||
          factCheckSeqRef.current !== seq
        ) {
          return;
        }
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
    [project?.wikiId, isTemplateProject, flushDirtyScripts, factCheckVersionKey, message],
  );

  useEffect(() => {
    if (!checkOpen || !project?.id || !project.wikiId || isTemplateProject) return;
    if (!factCheckVersionKey) return;
    if (factCheckCacheKey === factCheckVersionKey && factCheckReport) return;
    if (factCheckAttemptedKeyRef.current === factCheckVersionKey) return;
    if (factCheckLoading) return;
    void runStudioFactCheck();
  }, [
    checkOpen,
    checkTab,
    project?.id,
    project?.wikiId,
    isTemplateProject,
    factCheckVersionKey,
    factCheckCacheKey,
    factCheckReport,
    factCheckLoading,
    runStudioFactCheck,
  ]);

  const handleResolveFactConflict = useCallback(
    async (wikiId: string, conflictId: string, choice: 'keep' | 'adopt') => {
      await api.wikiResolveConflict(wikiId, conflictId, choice);
      if (!mountedRef.current) return;
      message.success(
        choice === 'adopt'
          ? t('已采纳新口径，正在重新核验…', 'Adopted incoming value; re-running fact check…')
          : t('已保留原口径，正在重新核验…', 'Kept existing value; re-running fact check…'),
      );
      factCheckAttemptedKeyRef.current = null;
      setFactCheckCacheKey(null);
      await runStudioFactCheck();
    },
    [message, runStudioFactCheck],
  );

  const handleAskFixFactSlide = useCallback(
    (item: DeckFactCheckItem) => {
      if (!project) return;
      const slideIdx = Math.max(0, Math.min(project.slides.length - 1, item.claim.slideIndex - 1));
      const targetStep: StudioStep = item.claim.surface === 'script' ? 'script' : 'slides';
      const targetChannel: StudioChatChannel = targetStep === 'script' ? 'script' : 'deck';
      const prompt = buildFactCheckFixPrompt(item);

      setCheckOpen(false);
      setWorkbenchCollapsed(false);
      setRightTab('chat');
      stepRef.current = targetStep;
      chatChannelRef.current = targetChannel;
      setStep(targetStep);
      jumpToSlide(slideIdx, targetStep === 'slides');

      if (running) {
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

      void handleSendChat(prompt, undefined, {
        editScope: 'active-slide',
        overrideSlideIndex: slideIdx,
      });
    },
    [project, running, setWorkbenchCollapsed, jumpToSlide, handleSendChat, message],
  );

  // ── One-Click Reference Files Backflow to Project Knowledge Base ──
  const briefFilesSig = useMemo(
    () => briefFiles.map((f) => `${f.name}:${f.chars}`).join('|'),
    [briefFiles],
  );

  const refreshBackflowCandidates = useCallback(
    async (opts?: { selectDefault?: boolean }) => {
      const targetProjectId = projectIdRef.current;
      if (!targetProjectId || !project?.wikiId || isTemplateProject || briefFilesCount === 0) {
        backflowListSeqRef.current += 1;
        setBackflowCandidates([]);
        setBackflowLoading(false);
        return;
      }
      const seq = ++backflowListSeqRef.current;
      setBackflowLoading(true);
      try {
        const list = await api.studioListBackflowBriefFiles(targetProjectId);
        if (
          !mountedRef.current ||
          projectIdRef.current !== targetProjectId ||
          backflowListSeqRef.current !== seq
        ) {
          return;
        }
        const safeList = Array.isArray(list) ? list : [];
        setBackflowCandidates(safeList);
        if (opts?.selectDefault) {
          const unarchived = safeList.filter((c) => !c.alreadyInWiki).map((c) => c.name);
          setBackflowSelectedNames(unarchived);
        }
      } catch {
        if (mountedRef.current && backflowListSeqRef.current === seq) {
          setBackflowCandidates([]);
        }
      } finally {
        if (mountedRef.current && backflowListSeqRef.current === seq) {
          setBackflowLoading(false);
        }
      }
    },
    [project?.wikiId, isTemplateProject, briefFilesCount],
  );

  useEffect(() => {
    void refreshBackflowCandidates();
  }, [project?.id, project?.wikiId, briefFilesSig, assignedWiki?.updatedAt, refreshBackflowCandidates]);

  const handleOpenBackflowModal = useCallback(() => {
    if (!project?.wikiId || briefFilesCount === 0) return;
    setBriefPopOpen(false);
    setBackflowModalOpen(true);
    const initialSelected = backflowCandidates.filter((c) => !c.alreadyInWiki).map((c) => c.name);
    setBackflowSelectedNames(initialSelected);
    void refreshBackflowCandidates({ selectDefault: true });
  }, [project?.wikiId, briefFilesCount, backflowCandidates, refreshBackflowCandidates]);

  const handleConfirmBackflow = useCallback(async () => {
    const targetProjectId = projectIdRef.current;
    if (!targetProjectId || !project?.wikiId || backflowSubmittingRef.current) return;
    if (backflowSelectedNames.length === 0) return;
    backflowSubmittingRef.current = true;
    setBackflowSubmitting(true);
    try {
      const res = await api.studioBackflowBriefToWiki(targetProjectId, {
        fileNames: backflowSelectedNames,
      });
      if (!mountedRef.current || projectIdRef.current !== targetProjectId) return;
      const ingestedCount = res.ingestedNames.length;
      const skippedCount = res.skippedNames.length;
      const wikiLabel = res.wikiName || assignedWiki?.name || t('项目知识库', 'Knowledge Base');

      if (ingestedCount > 0) {
        const parts = [
          t(`已沉淀 ${ingestedCount} 份资料到「${wikiLabel}」`, `Saved ${ingestedCount} file(s) to "${wikiLabel}"`),
        ];
        if (skippedCount > 0) {
          parts.push(t(`跳过 ${skippedCount} 份无变化文件`, `${skippedCount} unchanged skipped`));
        }
        if (res.conflictCount > 0) {
          parts.push(t(`发现 ${res.conflictCount} 处口径冲突待裁决`, `${res.conflictCount} conflict(s) detected`));
          message.warning(parts.join(' · '));
        } else {
          message.success(parts.join(' · '));
        }
      } else if (skippedCount > 0) {
        message.info(
          t(
            `选中的 ${skippedCount} 份资料与知识库内容一致，无需重复沉淀`,
            `${skippedCount} selected file(s) are already up to date in the knowledge base.`,
          ),
        );
      }
      if (res.warnings.length > 0) {
        message.warning(res.warnings[0]);
      }

      factCheckAttemptedKeyRef.current = null;
      setFactCheckCacheKey(null);
      setBackflowModalOpen(false);
      await refreshBackflowCandidates();
    } catch (err) {
      if (mountedRef.current) message.error(cleanRpcError(err));
    } finally {
      backflowSubmittingRef.current = false;
      if (mountedRef.current) setBackflowSubmitting(false);
    }
  }, [
    project?.wikiId,
    backflowSelectedNames,
    assignedWiki?.name,
    message,
    refreshBackflowCandidates,
  ]);

  // Close inline save form if target image was removed or already promoted to library
  useEffect(() => {
    if (!saveImgDraft) return;
    const stillSession = sessionUploadedImages.some((img) => img.id === saveImgDraft.imageId);
    if (!stillSession) setSaveImgDraft(null);
  }, [saveImgDraft, sessionUploadedImages]);

  const handleOpenSaveImageDraft = useCallback(
    (img: (typeof uploadedImages)[number]) => {
      setSaveImgDraft((cur) => {
        if (cur?.imageId === img.id) return null;
        const defaultScope: AssetScope = assignedWiki ? 'project' : 'global';
        return {
          imageId: img.id,
          scope: defaultScope,
          wikiId: defaultScope === 'project' ? assignedWiki?.id ?? null : null,
          kind: img.isLogo ? 'logo' : inferAssetKindFromFileName(img.name),
        };
      });
    },
    [assignedWiki],
  );

  const handleConfirmSaveImageToAssets = useCallback(async () => {
    if (!saveImgDraft || savingImageId) return;
    const img = sessionUploadedImages.find((u) => u.id === saveImgDraft.imageId);
    if (!img) {
      setSaveImgDraft(null);
      return;
    }
    const targetScope: AssetScope =
      saveImgDraft.scope === 'project' && saveImgDraft.wikiId ? 'project' : 'global';
    setSavingImageId(img.id);
    try {
      await api.studioSaveUploadedImageToAssets(
        img.id,
        {
          scope: targetScope,
          wikiId: targetScope === 'project' ? saveImgDraft.wikiId : null,
          kind: saveImgDraft.kind,
          name: deriveDisplayNameFromFilename(img.name),
        },
        project?.id,
      );
      if (mountedRef.current) setSaveImgDraft(null);
    } catch (err) {
      message.error(cleanRpcError(err));
    } finally {
      if (mountedRef.current) setSavingImageId(null);
    }
  }, [saveImgDraft, savingImageId, sessionUploadedImages, project?.id, message]);

  const handlePublishTemplateClick = useCallback(() => {
    void handlePublishTemplate();
  }, [handlePublishTemplate]);

  const handleGenerateScriptsFromChat = useCallback(
    (slideNumbers?: number[]) => {
      if (running || !guardKey('script')) return;
      selectStep('script');
      if (slideNumbers && slideNumbers.length > 0) {
        void handleGenerateDeckScripts({ mode: 'missing', slideNumbers });
      } else if (scriptReadyCount > 0 && missingScriptSlideNumbers.length > 0) {
        void handleGenerateDeckScripts({ mode: 'missing' });
      } else {
        void handleGenerateDeckScripts({ mode: 'all' });
      }
    },
    [
      running,
      guardKey,
      selectStep,
      handleGenerateDeckScripts,
      scriptReadyCount,
      missingScriptSlideNumbers.length,
    ],
  );

  const handleComposerSlashCommand = useCallback(
    async (cmdId: string, argsText: string) => {
      if (cmdId === 'new') {
        await handleNewChatSession();
        return true;
      }
      if (cmdId === 'publish') {
        await handlePublishTemplate();
        return true;
      }
      if (cmdId === 'check') {
        setCheckTab('layout');
        setCheckOpen(true);
        void api.studioRunCheck().catch((err) => message.error(cleanRpcError(err)));
        return true;
      }
      if (cmdId === 'source') {
        try {
          await api.studioChooseDesignSources();
        } catch (err) {
          message.error(cleanRpcError(err));
        }
        return true;
      }
      if (cmdId === 'template') {
        if (!guardKey()) return false;
        try {
          const res = await api.studioChooseTemplateSources({
            prompt: argsText || undefined,
            autoRunAgent: true,
          });
          if (res?.projectId) {
            setStep('slides');
          }
        } catch (err) {
          message.error(cleanRpcError(err));
        }
        return true;
      }
      return false;
    },
    [guardKey, handleNewChatSession, handlePublishTemplate, message, setStep],
  );

  const saveImgWikiOptions = useMemo<AssetSelectOption<string>[]>(
    () => activeWikis.map((w) => ({ value: w.id, label: w.name })),
    [activeWikis],
  );

  const saveImgKindOptions = useMemo<AssetSelectOption<AssetKind>[]>(
    () => ASSET_KIND_ORDER.map((k) => ({ value: k, label: ASSET_KIND_META[k].label })),
    [uiLocale()],
  );

  const briefPopoverContent = useMemo(
    () => (
      <div
        className="studio-brief-pop studio-theme-scope studio-theme-portal"
        data-appearance={studioTheme.appearance}
        data-theme-id={studioTheme.themeId}
        style={studioTheme.contrastStyle}
      >
        {outdatedAssets.length > 0 && (
          <div className="studio-brief-pop__outdated" role="status">
            <span className="studio-brief-pop__outdated-dot" aria-hidden="true" />
            <span
              className="studio-brief-pop__outdated-text"
              title={outdatedAssets.map((a) => a.assetName).join(tr('、'))}
            >
              <strong>{outdatedAssets.length}</strong> {tr('项资源库素材有新版本')}
            </span>
            <button
              type="button"
              className="studio-brief-pop__outdated-btn"
              disabled={running || syncingOutdatedAssets}
              onClick={() => void handleSyncOutdatedAssets()}
            >
              {syncingOutdatedAssets ? (
                <RiLoader4Line size={12} className="studio-spin" aria-hidden="true" />
              ) : (
                <RiRefreshLine size={12} aria-hidden="true" />
              )}
              <span>{tr('同步最新')}</span>
            </button>
          </div>
        )}
        {!isTemplateProject && assignedWiki && briefFilesCount > 0 && (
          <div
            className={`studio-backflow-banner${unarchivedBackflowCount > 0 ? ' is-pending' : ' is-synced'}`}
            role="status"
          >
            <div className="studio-backflow-banner__copy">
              <RiBookMarkedLine size={13} aria-hidden="true" />
              <span className="studio-backflow-banner__text">
                {unarchivedBackflowCount > 0
                  ? t(
                      `${unarchivedBackflowCount} 份资料可沉淀至「${assignedWiki.name}」`,
                      `${unarchivedBackflowCount} ref(s) ready to archive to "${assignedWiki.name}"`,
                    )
                  : t(
                      `参考资料已沉淀至「${assignedWiki.name}」`,
                      `Reference files archived to "${assignedWiki.name}"`,
                    )}
              </span>
            </div>
            <button
              type="button"
              className="studio-backflow-banner__btn"
              disabled={running || backflowSubmitting}
              onClick={handleOpenBackflowModal}
            >
              {unarchivedBackflowCount > 0
                ? t(`沉淀到知识库 (${unarchivedBackflowCount})`, `Save (${unarchivedBackflowCount})`)
                : t('管理', 'Manage')}
            </button>
          </div>
        )}
        <div className="studio-brief-pop__section">
          <div className="studio-brief-pop__head">
            <strong>{tr('已添加的文件与图片')}</strong>
            <button
              type="button"
              className="studio-brief-pop__add"
              disabled={running}
              onClick={() => void api.studioChooseBriefFiles().catch((err) => message.error(cleanRpcError(err)))}
            >
              <RiAddLine size={13} />
              <span>{tr('添加文件')}</span>
            </button>
          </div>

          {briefFiles.length === 0 && uploadedImagesCount === 0 && uploadedVideosCount === 0 ? (
            <p className="studio-brief-pop__empty">
              {tr('暂无已添加的参考文件或图片，可直接在下方聊天栏点击回形针、从资源库选图、拖入或粘贴图片。')}
            </p>
          ) : (
            <div className="studio-brief-pop__files">
              {briefFiles.map((f, idx) => (
                <div key={`${f.name}-${idx}`} className="studio-brief-pop__file" title={f.name}>
                  <RiFileTextLine size={13} className="studio-brief-pop__file-icon" />
                  <span className="studio-brief-pop__file-name">{f.name}</span>
                  <span className="studio-brief-pop__file-chars">
                    {f.chars > 0 ? formatBriefChars(f.chars) : tr('0 字')}
                  </span>
                  {!running && (
                    <button
                      type="button"
                      className="studio-brief-pop__file-rm"
                      onClick={() => void api.studioRemoveBriefFile(idx).catch((err) => message.error(cleanRpcError(err)))}
                      aria-label={tr('移除 {0}', f.name)}
                    >
                      <RiCloseLine size={13} />
                    </button>
                  )}
                </div>
              ))}

              {libraryUploadedImages.length > 0 && (
                <div className="studio-brief-pop__group">
                  <div className="studio-brief-pop__group-head">
                    <span>{tr('来自资源库')}</span>
                    <span className="studio-brief-pop__group-cnt">{libraryUploadedImages.length}</span>
                  </div>
                  {libraryUploadedImages.map((img) => {
                    const kindShort = img.assetKind
                      ? ASSET_KIND_META[img.assetKind]?.shortLabel
                      : img.isLogo
                        ? 'Logo'
                        : undefined;
                    return (
                      <div key={img.id} className="studio-brief-pop__file" title={`${img.name} (${img.assetRelPath})`}>
                        <RiImage2Line size={13} className="studio-brief-pop__file-icon" />
                        <span className="studio-brief-pop__file-name">{img.name}</span>
                        <span className="studio-brief-pop__badge studio-brief-pop__badge--lib">{tr('资源库')}</span>
                        {kindShort && (
                          <span className="studio-brief-pop__file-chars">{kindShort}</span>
                        )}
                        {!running && (
                          <button
                            type="button"
                            className="studio-brief-pop__file-rm"
                            onClick={() =>
                              void api.studioRemoveUploadedImage(img.id).catch((err) => message.error(cleanRpcError(err)))
                            }
                            aria-label={tr('移除 {0}', img.name)}
                          >
                            <RiCloseLine size={13} />
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {sessionUploadedImages.length > 0 && (
                <div className="studio-brief-pop__group">
                  {libraryUploadedImages.length > 0 && (
                    <div className="studio-brief-pop__group-head">
                      <span>{tr('本次临时图片')}</span>
                      <span className="studio-brief-pop__group-cnt">{sessionUploadedImages.length}</span>
                    </div>
                  )}
                  {sessionUploadedImages.map((img) => {
                    const isSavingThis = savingImageId === img.id;
                    const isDraftOpen = saveImgDraft?.imageId === img.id;
                    return (
                      <div key={img.id} className="studio-brief-pop__item-wrap">
                        <div className="studio-brief-pop__file" title={`${img.name} (${img.assetRelPath})`}>
                          <RiImage2Line size={13} className="studio-brief-pop__file-icon" />
                          <span className="studio-brief-pop__file-name">{img.name}</span>
                          <span className="studio-brief-pop__file-chars">
                            {img.isLogo ? 'Logo' : tr('图片')}
                          </span>
                          <button
                            type="button"
                            className={`studio-brief-pop__save-btn ${isDraftOpen ? 'is-active' : ''}`}
                            disabled={running || savingImageId !== null}
                            title={tr('将该临时图片沉淀保存到资源库，后续 PPT 可随时复用')}
                            onClick={() => handleOpenSaveImageDraft(img)}
                          >
                            <RiBookmarkLine size={11} aria-hidden="true" />
                            <span>{tr('存到资源库')}</span>
                          </button>
                          {!running && (
                            <button
                              type="button"
                              className="studio-brief-pop__file-rm"
                              onClick={() =>
                                void api.studioRemoveUploadedImage(img.id).catch((err) => message.error(cleanRpcError(err)))
                              }
                              aria-label={tr('移除 {0}', img.name)}
                            >
                              <RiCloseLine size={13} />
                            </button>
                          )}
                        </div>

                        {isDraftOpen && saveImgDraft && (
                          <div className="studio-brief-pop__save-box">
                            <div className="studio-brief-pop__save-row">
                              <span className="studio-brief-pop__save-k">{tr('归属')}</span>
                              <div className="studio-brief-pop__save-scopes" role="group" aria-label={tr('归属作用域')}>
                                {assignedWiki && (
                                  <button
                                    type="button"
                                    className={`studio-brief-pop__scope-btn ${
                                      saveImgDraft.scope === 'project' ? 'is-active' : ''
                                    }`}
                                    aria-pressed={saveImgDraft.scope === 'project'}
                                    disabled={isSavingThis}
                                    onClick={() =>
                                      setSaveImgDraft((cur) =>
                                        cur ? { ...cur, scope: 'project', wikiId: assignedWiki.id } : null,
                                      )
                                    }
                                  >
                                    {tr('当前项目')}
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className={`studio-brief-pop__scope-btn ${
                                    saveImgDraft.scope === 'global' ? 'is-active' : ''
                                  }`}
                                  aria-pressed={saveImgDraft.scope === 'global'}
                                  disabled={isSavingThis}
                                  onClick={() =>
                                    setSaveImgDraft((cur) =>
                                      cur ? { ...cur, scope: 'global', wikiId: null } : null,
                                    )
                                  }
                                >
                                  {tr('全局')}
                                </button>
                                {!assignedWiki && activeWikis.length > 0 && (
                                  <button
                                    type="button"
                                    className={`studio-brief-pop__scope-btn ${
                                      saveImgDraft.scope === 'project' ? 'is-active' : ''
                                    }`}
                                    aria-pressed={saveImgDraft.scope === 'project'}
                                    disabled={isSavingThis}
                                    onClick={() =>
                                      setSaveImgDraft((cur) =>
                                        cur
                                          ? {
                                              ...cur,
                                              scope: 'project',
                                              wikiId: cur.wikiId ?? activeWikis[0]?.id ?? null,
                                            }
                                          : null,
                                      )
                                    }
                                  >
                                    {tr('指定项目')}
                                  </button>
                                )}
                              </div>
                            </div>

                            {!assignedWiki && saveImgDraft.scope === 'project' && activeWikis.length > 0 && (
                              <div className="studio-brief-pop__save-row">
                                <span className="studio-brief-pop__save-k">{tr('项目')}</span>
                                <AssetSelect
                                  size="sm"
                                  className="studio-brief-pop__save-select"
                                  ariaLabel={tr('选择归属项目')}
                                  value={saveImgDraft.wikiId ?? activeWikis[0]?.id ?? ''}
                                  options={saveImgWikiOptions}
                                  disabled={isSavingThis}
                                  onChange={(val) =>
                                    setSaveImgDraft((cur) =>
                                      cur ? { ...cur, wikiId: val || null } : null,
                                    )
                                  }
                                />
                              </div>
                            )}

                            <div className="studio-brief-pop__save-row">
                              <span className="studio-brief-pop__save-k">{tr('分类')}</span>
                              <AssetSelect<AssetKind>
                                size="sm"
                                className="studio-brief-pop__save-select"
                                ariaLabel={tr('选择素材分类')}
                                value={saveImgDraft.kind}
                                options={saveImgKindOptions}
                                disabled={isSavingThis}
                                onChange={(val) =>
                                  setSaveImgDraft((cur) =>
                                    cur ? { ...cur, kind: val } : null,
                                  )
                                }
                              />
                            </div>

                            <div className="studio-brief-pop__save-acts">
                              <button
                                type="button"
                                className="studio-brief-pop__save-cancel"
                                disabled={isSavingThis}
                                onClick={() => setSaveImgDraft(null)}
                              >
                                {tr('取消')}
                              </button>
                              <button
                                type="button"
                                className="studio-brief-pop__save-ok"
                                disabled={isSavingThis}
                                onClick={() => void handleConfirmSaveImageToAssets()}
                              >
                                {isSavingThis ? (
                                  <RiLoader4Line size={12} className="studio-spin" aria-hidden="true" />
                                ) : (
                                  <RiCheckLine size={12} aria-hidden="true" />
                                )}
                                <span>{isSavingThis ? tr('保存中…') : tr('确认存入')}</span>
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {uploadedVideos.map((vid) => (
                <div key={vid.id} className="studio-brief-pop__file" title={`${vid.name} (${vid.assetRelPath})`}>
                  <RiFilmLine size={13} className="studio-brief-pop__file-icon" />
                  <span className="studio-brief-pop__file-name">{vid.name}</span>
                  <span className="studio-brief-pop__file-chars">
                    {vid.durationSec ? formatVideoDuration(vid.durationSec) : tr('视频')}
                  </span>
                  {!running && (
                    <button
                      type="button"
                      className="studio-brief-pop__file-rm"
                      onClick={() => void api.studioRemoveUploadedVideo(vid.id).catch((err) => message.error(cleanRpcError(err)))}
                      aria-label={tr('移除 {0}', vid.name)}
                    >
                      <RiCloseLine size={13} />
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="studio-brief-pop__section">
          <label className="studio-brief-pop__label">{tr('听众与补充口径')}</label>
          <Input.TextArea
            rows={2}
            disabled={running}
            value={bgDraft}
            onChange={(e) => {
              bgDirtyRef.current = true;
              setBgDraft(e.target.value);
            }}
            onBlur={() => flushBgDraft()}
            placeholder={tr('例如：面向评审专家，突出量化收益，不现场承诺报价…')}
          />
        </div>
      </div>
    ),
    [uiLocale(),
      studioTheme.appearance,
      studioTheme.themeId,
      studioTheme.contrastStyle,
      outdatedAssets,
      syncingOutdatedAssets,
      handleSyncOutdatedAssets,
      running,
      briefFiles,
      uploadedImagesCount,
      uploadedVideosCount,
      libraryUploadedImages,
      sessionUploadedImages,
      uploadedVideos,
      assignedWiki,
      activeWikis,
      saveImgWikiOptions,
      saveImgKindOptions,
      saveImgDraft,
      savingImageId,
      handleOpenSaveImageDraft,
      handleConfirmSaveImageToAssets,
      bgDraft,
      flushBgDraft,
      message,
      isTemplateProject,
      briefFilesCount,
      unarchivedBackflowCount,
      backflowSubmitting,
      handleOpenBackflowModal,
    ],
  );

  return (
    <div
      className="studio-shell studio-theme-scope"
      data-appearance={studioTheme.appearance}
      data-theme-id={studioTheme.themeId}
      style={studioTheme.contrastStyle}
    >
      {/* ── Top Bar: Minimalist Back Breadcrumb · Centered 3-Step Flow · Primary Action ── */}
      <header className={`topbar drag studio-topbar${isTemplateProject ? ' studio-topbar--template' : ''}`}>
        <div className="studio-topbar__crumb studio-editor-crumb studio-no-drag">
          <button
            type="button"
            className="studio-back-btn"
            onClick={() => {
              flushBgDraft();
              void Promise.all([flushOutlineSave(), flushDirtyScripts()]).finally(() => onBackToHub());
            }}
            aria-label={
              isTemplateProject
                ? tr('返回模板库')
                : returnProject
                  ? tr('返回项目「{0}」', returnProject.name)
                  : tr('返回创作坊首页')
            }
            title={
              isTemplateProject
                ? tr('返回模板库')
                : returnProject
                  ? tr('返回项目「{0}」', returnProject.name)
                  : tr('返回创作坊首页')
            }
          >
            <RiArrowLeftLine size={15} />
            <span>{isTemplateProject ? tr('模板库') : tr('返回')}</span>
          </button>
          <span className="studio-topbar__sep" aria-hidden="true">
            /
          </span>
          <strong className="studio-topbar__title" title={displayTitle}>
            {displayTitle}
          </strong>
          {isTemplateProject && (
            <Tag
              color={project?.templateDraft?.publishedAt ? (project.templateDraft.dirtySincePublish ? 'orange' : 'green') : 'blue'}
              bordered={false}
              style={{ marginLeft: 4, flexShrink: 0 }}
            >
              {project?.templateDraft?.publishedAt
                ? project.templateDraft.dirtySincePublish
                  ? tr('模板 · 有改动')
                  : tr('已发布 v{0}', project.templateDraft.publishedVersion ?? 1)
                : tr('模板设计')}
            </Tag>
          )}
          {!isTemplateProject && wikis.filter((w) => !w.archived).length > 0 && project && (
            <Dropdown
              trigger={['click']}
              disabled={running}
              menu={{
                selectedKeys: project.wikiId ? [project.wikiId] : [],
                items: [
                  ...wikis
                    .filter((w) => !w.archived)
                    .map((w) => ({
                      key: w.id,
                      icon: <ProjectIcon icon={w.icon} size={13} />,
                      label: (
                        <span className="auro-menu-row">
                          <span className="auro-menu-row__label">{w.name}</span>
                          <span className="auro-menu-row__meta">
                            {tr('{0} 资料 · {1} 题', w.rawCount, w.qaCount)}
                          </span>
                          {project.wikiId === w.id && (
                            <RiCheckLine size={13} className="auro-menu-row__check" aria-hidden="true" />
                          )}
                        </span>
                      ),
                      onClick: () => void api.studioAssignProjectWiki(project.id, w.id),
                    })),
                  ...(project.wikiId
                    ? [
                        { type: 'divider' as const },
                        {
                          key: '__none__',
                          label: tr('移至未归类文稿'),
                          onClick: () => void api.studioAssignProjectWiki(project.id, null),
                        },
                      ]
                    : []),
                ],
              }}
            >
              <button
                type="button"
                className="studio-pill-btn studio-project-picker"
                aria-label={assignedWiki ? tr('归属项目：{0}，点击更改', assignedWiki.name) : tr('设置归属项目')}
                title={assignedWiki ? tr('归属项目：{0}', assignedWiki.name) : tr('设置当前方案所属项目（自动读取该项目资料与真题）')}
              >
                {assignedWiki ? <ProjectIcon icon={assignedWiki.icon} size={14} /> : <RiBookMarkedLine size={14} />}
                <span>{assignedWiki?.name ?? tr('归属项目')}</span>
                <RiArrowDownSLine size={13} />
              </button>
            </Dropdown>
          )}
        </div>

        <nav className="studio-steps overview-segments studio-no-drag" aria-label={tr('创作流程步骤')}>
          {stepItems.map((s) => {
            const isActive = step === s.key;
            const showLiveDot =
              isRunningInOtherChannel &&
              ((runningTurnChannel === 'script' && s.key === 'script') ||
                (runningTurnChannel === 'deck' && (hasSlides ? s.key === 'slides' : s.key === 'outline')));
            const StepIcon =
              s.key === 'outline'
                ? RiFileList2Line
                : s.key === 'slides'
                  ? RiSlideshowLine
                  : RiMicLine;
            return (
              <button
                key={s.key}
                type="button"
                className={`studio-step-btn ${isActive ? 'on' : ''} ${s.done ? 'is-done' : 'is-pending'}`}
                title={s.count > 0 ? tr('{0}（{1}）', s.label, s.count) : s.label}
                aria-current={isActive ? 'step' : undefined}
                onClick={() => selectStep(s.key)}
              >
                <StepIcon size={14} className="studio-step-icon" aria-hidden="true" />
                <span className="studio-step-label">{s.label}</span>
                {s.count > 0 ? (
                  <span className="studio-step-count">{s.count}</span>
                ) : (
                  s.done && !showLiveDot && <span className="studio-step-done-dot" aria-hidden="true" />
                )}
                {showLiveDot && (
                  <span
                    className="studio-step-live-dot"
                    title={runningTurnChannel === 'script' ? tr('讲稿助手正在执行任务') : tr('PPT 助手正在执行任务')}
                    aria-label={runningTurnChannel === 'script' ? tr('讲稿助手运行中') : tr('PPT 助手运行中')}
                  />
                )}
              </button>
            );
          })}
        </nav>

        <div className="studio-topbar__actions studio-no-drag">
          {hasSlides && !isTemplateProject && project?.wikiId && (
            <Tooltip
              title={
                urgentFactIssues > 0
                  ? t(
                      `口径核验：${urgentFactIssues} 处口径冲突、数值不符或红线风险`,
                      `Fact Check: ${urgentFactIssues} conflict, mismatch, or redline issue(s)`,
                    )
                  : factCheckClean
                    ? t('口径核验已通过，点击查看溯源详情', 'Fact check verified — click to inspect provenance')
                    : t('对照项目知识库核验全篇数字口径与底线红线', 'Verify deck metrics and redlines against the project knowledge base')
              }
            >
              <button
                type="button"
                className={`studio-pill-btn studio-pill-btn--collapsible${urgentFactIssues > 0 ? ' studio-pill-btn--warn studio-pill-btn--has-count' : factCheckClean ? ' studio-pill-btn--ok' : ''}`}
                disabled={running}
                onClick={handleOpenFactCheckModal}
                aria-label={t('口径核验', 'Fact Check')}
              >
                <RiShieldCheckLine size={15} />
                <span className="studio-compact-hide">{t('口径核验', 'Fact Check')}</span>
                {urgentFactIssues > 0 && (
                  <span className="studio-pill-count">{urgentFactIssues}</span>
                )}
              </button>
            </Tooltip>
          )}

          {hasSlides && project?.checkReport && totalCheckIssues > 0 && (
            <Tooltip title={tr('全篇版面检查：{0} 处待处理', totalCheckIssues)}>
              <button
                type="button"
                className="studio-pill-btn studio-pill-btn--warn studio-pill-btn--has-count"
                onClick={handleOpenCheckModal}
                aria-label={tr('全篇版面检查：{0} 处待处理', totalCheckIssues)}
              >
                <RiErrorWarningLine size={15} />
                <span className="studio-compact-hide">{tr('待收口')}</span>
                <span className="studio-pill-count">{totalCheckIssues}</span>
              </button>
            </Tooltip>
          )}

          {isTemplateProject ? (
            <>
              {onOpenTemplates && (
                <Tooltip title={tr('查看模板库')}>
                  <Button
                    size="small"
                    className="studio-secondary-action"
                    icon={<RiLayoutMasonryLine size={15} />}
                    aria-label={tr('查看模板库')}
                    disabled={running}
                    onClick={onOpenTemplates}
                  >
                    <span className="studio-action-label">{tr('查看模板库')}</span>
                  </Button>
                </Tooltip>
              )}
              <Button
                size="small"
                type="primary"
                icon={<RiCheckDoubleLine size={15} />}
                loading={publishingTemplate}
                disabled={running || !hasSlides}
                onClick={() => void handlePublishTemplate()}
              >
                {project?.templateDraft?.publishedAt ? tr('更新到模板库') : tr('发布到模板库')}
              </Button>
            </>
          ) : hasSlides ? (
            <>
              <Space.Compact size="small">
                <Tooltip title={tr('从第 1 页开始放映 · {0}', formatShortcutLabel('⇧⌘↩'))}>
                  <Button
                    className="studio-present-btn"
                    icon={<RiPlayFill size={15} />}
                    aria-label={tr('放映')}
                    disabled={running}
                    onClick={() => handleStartPreviewShow(1)}
                  >
                    <span className="studio-present-label">{tr('放映')}</span>
                  </Button>
                </Tooltip>
                <Popover
                  trigger="click"
                  placement="bottomRight"
                  arrow={false}
                  destroyOnHidden
                  open={presentPopOpen && !running}
                  onOpenChange={(nextOpen) => {
                    if (!running) setPresentPopOpen(nextOpen);
                  }}
                  content={
                    <div className="dlp-present-pop">
                      <div className="dlp-present-menu">
                        <button
                          type="button"
                          className="dlp-present-item"
                          disabled={running}
                          onClick={() => {
                            setPresentPopOpen(false);
                            void handleStartPreviewShow(1);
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
                          disabled={running}
                          onClick={() => {
                            setPresentPopOpen(false);
                            void handleStartPreviewShow(activeSlideIndex + 1);
                          }}
                        >
                          <span className="dlp-present-item__left">
                            <RiSlideshowLine size={13} />
                            <span>{tr('从当前页（P{0}）放映', activeSlideIndex + 1)}</span>
                          </span>
                          <span className="dlp-present-item__extra">{formatShortcutLabel('⌘↩')}</span>
                        </button>
                        <button
                          type="button"
                          className="dlp-present-item"
                          disabled={running}
                          onClick={() => {
                            setPresentPopOpen(false);
                            setStep('slides');
                            setPurePreview((v) => !v);
                          }}
                        >
                          <span className="dlp-present-item__left">
                            <RiCropLine size={13} />
                            <span>
                              {purePreview
                                ? tr('退出画布内纯享预览')
                                : tr('画布内纯享预览（收起缩略图）')}
                            </span>
                          </span>
                        </button>
                      </div>

                      <div className="dlp-present-divider" />

                      <DisplayLayoutPicker compact />

                      <div className="dlp-present-cta">
                        <Button
                          type="primary"
                          size="small"
                          block
                          icon={<RiPlayFill size={13} />}
                          disabled={running}
                          onClick={() => {
                            setPresentPopOpen(false);
                            void handleStartPreviewShow(1);
                          }}
                        >
                          {t('立即按此配置放映', 'Present with this setup')}
                        </Button>
                      </div>
                    </div>
                  }
                >
                  <Button
                    icon={<RiArrowDownSLine size={15} />}
                    aria-label={tr('放映选项')}
                    disabled={running}
                  />
                </Popover>
              </Space.Compact>

              {pendingOutlineCount > 0 && step !== 'outline' && (
                <Tooltip title={tr('仅生成新增、出错或资料有变的 {0} 页幻灯片与提词卡，保留其他页', pendingOutlineCount)}>
                  <Button
                    size="small"
                    type="primary"
                    className="studio-secondary-action"
                    icon={<RiSparkling2Line size={15} />}
                    aria-label={tr('仅生成这 {0} 页', pendingOutlineCount)}
                    disabled={running}
                    onClick={() => void handleGeneratePendingSlides()}
                  >
                    <span className="studio-action-label">{tr('仅生成这 {0} 页', pendingOutlineCount)}</span>
                  </Button>
                </Tooltip>
              )}

              <Tooltip
                title={
                  project?.wikiId
                    ? tr('导出 PDF 与提词卡同步到所属项目，并进入提词演练页')
                    : tr('导出 PDF 与提词卡同步到项目方案库，并进入提词演练页')
                }
              >
                <Button
                  size="small"
                  className="studio-secondary-action"
                  type={pendingOutlineCount > 0 || step === 'outline' ? 'default' : 'primary'}
                  icon={<RiCheckDoubleLine size={15} />}
                  aria-label={tr('同步到项目')}
                  disabled={running}
                  onClick={handleClickSyncToPrep}
                >
                  <span className="studio-action-label">
                    <span className="studio-compact-hide">{tr('同步到项目')}</span>
                    <span className="studio-compact-only">{tr('同步')}</span>
                  </span>
                </Button>
              </Tooltip>
            </>
          ) : (
            hasOutline &&
            step !== 'outline' && (
              <Button
                size="small"
                type="primary"
                icon={<RiSparkling2Line size={15} />}
                disabled={running}
                onClick={handleGenerateDeck}
              >
                {tr('生成幻灯片')}
              </Button>
            )
          )}

          {overflowMenuItems && overflowMenuItems.length > 0 && (
            <Dropdown
              trigger={['click']}
              disabled={running}
              placement="bottomRight"
              menu={{ items: overflowMenuItems, onClick: handleOverflowMenuClick }}
            >
              <button
                type="button"
                className="icon-button studio-more-btn"
                disabled={running}
                aria-label={tr('更多操作')}
                title={tr('配图中心、版面检查、导出与方案管理')}
              >
                <RiMoreFill size={18} />
                {pendingSlotsTotal > 0 && <i className="studio-more-btn__dot" />}
              </button>
            </Dropdown>
          )}

          <Tooltip
            title={workbenchCollapsed ? tr('展开右侧工作台') : tr('收起右侧工作台以放大画面')}
            placement="bottomRight"
          >
            <button
              type="button"
              className={`icon-button studio-wb-toggle-btn ${!workbenchCollapsed ? 'is-active' : ''}`}
              onClick={() => setWorkbenchCollapsed((v) => !v)}
              aria-label={workbenchCollapsed ? tr('展开右侧工作台') : tr('收起右侧工作台')}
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

      {/* ── Main Body: Left/Center Stage + Resizer + Right Collapsible Workbench ── */}
      <div
        ref={studioBodyRef}
        className={`studio-body ${resizingWorkbench ? 'is-resizing-wb' : ''}`}
      >
        {/* Main Canvas / Stage */}
        <main className="studio-stage" aria-label={tr('PPT 主舞台')}>
          {/* Keep live deck iframe mounted once slides exist so switching steps never reloads */}
          {hasSlides && (
            <div
              ref={iframeWrapRef}
              className={`studio-iframe-wrap ${showCanvas ? '' : 'is-hidden'}`}
            >
              {mountedDeckUrl && (
                <iframe
                  key={mountedDeckUrl}
                  ref={iframeRef}
                  onLoad={syncDeckLocale}
                  src={mountedDeckUrl}
                  className="studio-iframe"
                  sandbox="allow-scripts allow-same-origin"
                  title={tr('PPT 创作坊画布')}
                />
              )}

              {running && !suppressCanvasProgress && (
                <div
                  className={`studio-live-gen-bar ${
                    isGeneratingSlides ? 'studio-live-gen-bar--ring' : 'studio-live-gen-bar--compact'
                  }`}
                  role="status"
                  aria-live="polite"
                >
                  {isGeneratingSlides ? (
                    (() => {
                      const R = 13;
                      const C = 2 * Math.PI * R;
                      const ratio = Math.min(1, doneSlidesCount / Math.max(1, slidesCount));
                      const genNo = generatingSlideIndex + 1;
                      const genTag = `P${String(genNo).padStart(2, '0')}`;
                      return (
                        <button
                          type="button"
                          className="studio-live-gen-ring"
                          title={tr('已完成 {0} / {1} 页 · 点击查看正在生成的 {2}', doneSlidesCount, slidesCount, genTag)}
                          aria-label={tr('已完成 {0} / {1} 页，正在生成第 {2} 页，点击跳转', doneSlidesCount, slidesCount, genNo)}
                          onClick={() => jumpToSlide(generatingSlideIndex, false)}
                        >
                          <span className="studio-live-gen-ring__dial" aria-hidden="true">
                            <svg viewBox="0 0 32 32">
                              <circle className="studio-live-gen-ring__bg" cx="16" cy="16" r={R} />
                              <circle
                                className="studio-live-gen-ring__fg"
                                cx="16"
                                cy="16"
                                r={R}
                                strokeDasharray={C}
                                strokeDashoffset={C * (1 - ratio)}
                              />
                            </svg>
                            <span className="studio-live-gen-ring__num">
                              <FlowNumber value={doneSlidesCount} />
                            </span>
                          </span>
                          <span className="studio-live-gen-ring__text">
                            <span className="studio-live-gen-ring__meta">
                              {tr('正在生成第')} <FlowNumber value={genNo} /> {tr('/ {0} 页', slidesCount)}
                              {genEtaLabel ? ` · ${genEtaLabel}` : ''}
                            </span>
                            <span
                              key={generatingSlide?.id || generatingSlideIndex}
                              className="studio-live-gen-ring__title"
                            >
                              {genTag}
                              {generatingSlide?.title ? ` · ${generatingSlide.title}` : ''}
                            </span>
                          </span>
                        </button>
                      );
                    })()
                  ) : (
                    <div className="studio-live-gen-bar__top">
                      <span className="studio-live-gen-bar__status studio-live-gen-bar__status--fluid">
                        {allSlidesDone ? (
                          <span className="studio-live-gen-bar__done">
                            <RiCheckLine size={12} />
                          </span>
                        ) : (
                          <RiLoader4Line size={14} className="studio-spin studio-live-gen-bar__spin" />
                        )}
                        {allSlidesDone && (
                          <strong className="studio-live-gen-bar__done-label">
                            {tr('{0} 页已生成 ·', slidesCount)}
                          </strong>
                        )}
                        <LiveRunHeadline
                          projectId={project?.id}
                          fallbackTurn={activeTurn}
                          fallbackChannel={activeTurnChannel}
                          progress={progress}
                          className="studio-live-gen-bar__activity"
                          ellipsis
                        />
                        <span className="studio-live-gen-bar__clock">
                          ·{' '}
                          <ElapsedClock
                            startedAtMs={effectiveRunStartMs}
                            active={running}
                            className="studio-tabular-clock"
                          />
                        </span>
                      </span>
                    </div>
                  )}
                </div>
              )}

              {/* Top-right non-colliding canvas status & panel reopen controls */}
              <div className="studio-canvas-top-actions">
                {!running && !purePreview && hasSlides && (
                  <Tooltip
                    title={
                      pointMode
                        ? tr('正在「指哪改哪」模式：点画布任意处直接输入指令（Esc 退出）')
                        : tr('进入「指哪改哪」模式：点击页面任意位置，直接在鼠标旁输入局部修改指令')
                    }
                    placement="bottom"
                  >
                    <button
                      type="button"
                      className={`studio-point-btn ${pointMode ? 'is-active' : ''}`}
                      aria-label={pointMode ? tr('退出指哪改哪模式') : tr('指哪改哪')}
                      aria-pressed={pointMode}
                      onClick={() => setPointMode((v) => !v)}
                    >
                      <svg
                        width="14"
                        height="14"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2.1"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        aria-hidden="true"
                      >
                        <circle cx="12" cy="12" r="9" />
                        <circle cx="12" cy="12" r="2.5" />
                        <line x1="12" y1="2" x2="12" y2="5" />
                        <line x1="12" y1="19" x2="12" y2="22" />
                        <line x1="2" y1="12" x2="5" y2="12" />
                        <line x1="19" y1="12" x2="22" y2="12" />
                      </svg>
                    </button>
                  </Tooltip>
                )}

                {!running && !purePreview && (currentRevisions.length > 0 || currentRedoDepth > 0) && (
                  <div className="studio-undo-group" role="group" aria-label={tr('单页撤销与重做')}>
                    <Tooltip title={tr('撤销本页上一步修改（{0}）', formatShortcutLabel('⌘Z'))} placement="bottom">
                      <button
                        type="button"
                        className="studio-undo-btn"
                        disabled={currentRevisions.length === 0}
                        aria-label={tr('撤销本页上一步修改')}
                        onClick={() => void handleUndoSlide(activeSlideIndex)}
                      >
                        <RiArrowGoBackLine size={13} />
                      </button>
                    </Tooltip>
                    <Tooltip title={tr('重做本页修改（{0}）', formatShortcutLabel('⇧⌘Z'))} placement="bottom">
                      <button
                        type="button"
                        className="studio-undo-btn"
                        disabled={currentRedoDepth === 0}
                        aria-label={tr('重做本页修改')}
                        onClick={() => void handleRedoSlide(activeSlideIndex)}
                      >
                        <RiArrowGoForwardLine size={13} />
                      </button>
                    </Tooltip>
                  </div>
                )}

                {!running && !purePreview && !selectedBlock && liveSlideIssues.length > 0 && (
                  <button
                    type="button"
                    className="studio-overflow-pill"
                    onClick={() => {
                      if (!guardKey()) return;
                      void api
                        .studioShortenOverflow(activeSlideIndex, undefined, liveSlideIssues)
                        .catch((err) => message.error(cleanRpcError(err)));
                    }}
                  >
                    <RiErrorWarningLine size={13} />
                    <span>{tr('本页有 {0} 处文字超限 · AI 收口', liveSlideIssues.length)}</span>
                  </button>
                )}

                {purePreview && !running && (
                  <div className="studio-canvas-banner">
                    <span>{tr('纯享预览中')}</span>
                    <button type="button" onClick={() => setPurePreview(false)}>
                      {tr('退出预览')}
                    </button>
                  </div>
                )}
              </div>

              {/* Floating Element Context Toolbar in Edit Mode */}
              {!purePreview && !running && !pointMode && selectedBlock && (
                <CanvasFloat
                  className="studio-float-bar"
                  wrapRef={iframeWrapRef}
                  rect={selectedBlock.rect}
                  placement="top-start"
                  gap={8}
                >
                  <span className="studio-float-bar__label" title={displayElementRole(selectedBlock.label)}>
                    {displayElementRole(selectedBlock.label)}
                  </span>

                  {selectedBlock.hasOverflow && (
                    <span className="studio-float-bar__warn">
                      <RiErrorWarningLine size={12} />
                      {tr('溢出/孤字')}
                    </span>
                  )}

                  {selectedBlock.kind === 'element' ? (
                    <>
                      <button
                        type="button"
                        className="studio-float-btn studio-float-btn--primary"
                        onClick={() => {
                          const pad = String(selectedBlock.slideIndex + 1).padStart(2, '0');
                          const codePrefix = isTemplateProject ? 'L' : 'P';
                          setRefTarget(
                            {
                              slideIndex: selectedBlock.slideIndex,
                              slideId: selectedSlide?.id ?? `s-${selectedBlock.slideIndex}`,
                              label: `${codePrefix}${pad} · ${displayElementRole(selectedBlock.label)}`,
                              snippet: selectedBlock.text,
                              ...(selectedBlock.slotId ? { slotId: selectedBlock.slotId } : {}),
                              ...(selectedBlock.tagName ? { tagName: selectedBlock.tagName } : {}),
                              ...(selectedBlock.domPath ? { domPath: selectedBlock.domPath } : {}),
                              ...(selectedBlock.inlineStyle ? { inlineStyle: selectedBlock.inlineStyle } : {}),
                              ...(selectedBlock.outerHtmlSnippet ? { outerHtmlSnippet: selectedBlock.outerHtmlSnippet } : {}),
                            },
                            'deck',
                          );
                          setWorkbenchCollapsed(false);
                          setStep('slides');
                          setRightTab('chat');
                          composerHandleRef.current?.focus();
                        }}
                      >
                        {tr('@带入对话')}
                      </button>

                      <button
                        type="button"
                        className={`studio-float-btn ${
                          selectedBlock.hasOverflow ? 'studio-float-btn--amber' : ''
                        }`}
                        disabled={running}
                        onClick={() => {
                          if (!guardKey()) return;
                          void api
                            .studioShortenOverflow(
                              selectedBlock.slideIndex,
                              selectedBlock.text,
                              selectedBlock.issues,
                            )
                            .catch((err) => message.error(cleanRpcError(err)));
                        }}
                      >
                        <RiMagicLine size={13} />
                        {tr('AI 缩句')}
                      </button>

                      {selectedBlock.canStepGroup && (
                        <>
                          <button
                            type="button"
                            className="studio-float-btn"
                            disabled={running}
                            onClick={() =>
                              void api
                                .studioStepDelta(selectedBlock.slideIndex, -1, selectedBlock.text)
                                .catch((err) => message.error(cleanRpcError(err)))
                            }
                          >
                            {tr('-1 步')}
                          </button>
                          <button
                            type="button"
                            className="studio-float-btn"
                            disabled={running}
                            onClick={() =>
                              void api
                                .studioStepDelta(selectedBlock.slideIndex, 1, selectedBlock.text)
                                .catch((err) => message.error(cleanRpcError(err)))
                            }
                          >
                            {tr('+1 步')}
                          </button>
                        </>
                      )}

                      <Tooltip title={selectedBlock.fontSize ? tr('调小字号（当前 {0}px）', selectedBlock.fontSize) : tr('调小字号 -2px')}>
                        <button
                          type="button"
                          className="studio-float-btn studio-float-btn--mono"
                          disabled={running}
                          aria-label={tr('调小字号')}
                          onClick={() => postToCanvas({ __studioCmd: 'adjust-font-size', deltaPx: -2 })}
                        >
                          A-
                        </button>
                      </Tooltip>
                      <Tooltip title={selectedBlock.fontSize ? tr('调大字号（当前 {0}px）', selectedBlock.fontSize) : tr('调大字号 +2px')}>
                        <button
                          type="button"
                          className="studio-float-btn studio-float-btn--mono"
                          disabled={running}
                          aria-label={tr('调大字号')}
                          onClick={() => postToCanvas({ __studioCmd: 'adjust-font-size', deltaPx: 2 })}
                        >
                          A+
                        </button>
                      </Tooltip>

                      <Popover
                        open={layoutPickerOpen}
                        onOpenChange={setLayoutPickerOpen}
                        trigger="click"
                        placement="bottom"
                        arrow={false}
                        content={
                          <div
                            className="studio-theme-scope studio-theme-portal"
                            data-appearance={studioTheme.appearance}
                            data-theme-id={studioTheme.themeId}
                            style={studioTheme.contrastStyle}
                          >
                            <LayoutSwitcherPopover
                              catalog={activeCatalog}
                              currentLayoutId={selectedSlide?.layoutId ?? ''}
                              busy={running}
                              onPick={(layoutId) => {
                                if (!guardKey()) return;
                                setLayoutPickerOpen(false);
                                void api
                                  .studioSwitchLayout(selectedBlock.slideIndex, layoutId)
                                  .catch((err) => message.error(cleanRpcError(err)));
                              }}
                            />
                          </div>
                        }
                      >
                        <button type="button" className="studio-float-btn" disabled={running}>
                          <RiLayoutMasonryLine size={13} />
                          {tr('换版式')}
                        </button>
                      </Popover>

                      {selectedBlock.canDelete !== false && (
                        <Tooltip title={tr('删除所选元素（{0} 可撤销）', formatShortcutLabel('⌘Z'))}>
                          <button
                            type="button"
                            className="studio-float-btn studio-float-btn--danger"
                            disabled={running}
                            aria-label={tr('删除所选元素')}
                            onClick={() => postToCanvas({ __studioCmd: 'delete-selected' })}
                          >
                            <RiDeleteBinLine size={13} />
                          </button>
                        </Tooltip>
                      )}
                    </>
                  ) : selectedBlock.media === 'video' && selectedBlock.slotId ? (
                    /* Selected video <image-slot> toolbar */
                    <>
                      {selectedBlock.durationSec ? (
                        <span className="studio-float-bar__meta">
                          {formatVideoDuration(selectedBlock.durationSec)}
                        </span>
                      ) : null}
                      <button
                        type="button"
                        className="studio-float-btn studio-float-btn--primary"
                        onClick={() =>
                          selectedBlock.slotId &&
                          postToCanvas({ __studioCmd: 'toggle-slot-video', slotId: selectedBlock.slotId })
                        }
                      >
                        {selectedBlock.playing ? <RiPauseFill size={13} /> : <RiPlayFill size={13} />}
                        {selectedBlock.playing ? tr('暂停') : tr('试播')}
                      </button>
                      <button
                        type="button"
                        className="studio-float-btn"
                        onClick={() => {
                          const pad = String(selectedBlock.slideIndex + 1).padStart(2, '0');
                          const codePrefix = isTemplateProject ? 'L' : 'P';
                          setRefTarget(
                            {
                              slideIndex: selectedBlock.slideIndex,
                              slideId: selectedSlide?.id ?? `s-${selectedBlock.slideIndex}`,
                              label: `${codePrefix}${pad} · ${displayElementRole(selectedBlock.label)}`,
                              snippet: selectedBlock.text,
                              ...(selectedBlock.slotId ? { slotId: selectedBlock.slotId } : {}),
                              ...(selectedBlock.tagName ? { tagName: selectedBlock.tagName } : {}),
                              ...(selectedBlock.domPath ? { domPath: selectedBlock.domPath } : {}),
                              ...(selectedBlock.inlineStyle ? { inlineStyle: selectedBlock.inlineStyle } : {}),
                              ...(selectedBlock.outerHtmlSnippet ? { outerHtmlSnippet: selectedBlock.outerHtmlSnippet } : {}),
                            },
                            'deck',
                          );
                          setWorkbenchCollapsed(false);
                          setStep('slides');
                          setRightTab('chat');
                          composerHandleRef.current?.focus();
                        }}
                      >
                        {tr('@带入对话')}
                      </button>
                      <button
                        type="button"
                        className="studio-float-btn"
                        disabled={running}
                        onClick={() => selectedBlock.slotId && void handleChooseSlotVideo(selectedBlock.slotId)}
                      >
                        <RiFilmLine size={13} />
                        {tr('替换视频')}
                      </button>
                      <Popover
                        trigger="click"
                        placement="bottom"
                        content={
                          <div
                            className="studio-video-pop studio-theme-scope studio-theme-portal"
                            data-appearance={studioTheme.appearance}
                            data-theme-id={studioTheme.themeId}
                            style={studioTheme.contrastStyle}
                          >
                            <div className="studio-video-pop__row">
                              <span>{tr('翻页自动播放')}</span>
                              <Switch
                                size="small"
                                checked={selectedBlock.autoplay !== false}
                                onChange={(checked) => {
                                  const slotId = selectedBlock.slotId;
                                  if (!slotId) return;
                                  const prevAutoplay = selectedBlock.autoplay;
                                  setSelectedBlock((prev) => (prev ? { ...prev, autoplay: checked } : prev));
                                  void api
                                    .studioUpdateSlotVideoOptions(slotId, { autoplay: checked })
                                    .catch((err) => {
                                      setSelectedBlock((prev) =>
                                        prev && prev.slotId === slotId ? { ...prev, autoplay: prevAutoplay } : prev,
                                      );
                                      message.error(cleanRpcError(err));
                                    });
                                }}
                              />
                            </div>
                            <div className="studio-video-pop__row">
                              <span>{tr('静音播放')}</span>
                              <Switch
                                size="small"
                                checked={Boolean(selectedBlock.muted)}
                                onChange={(checked) => {
                                  const slotId = selectedBlock.slotId;
                                  if (!slotId) return;
                                  const prevMuted = selectedBlock.muted;
                                  setSelectedBlock((prev) => (prev ? { ...prev, muted: checked } : prev));
                                  void api
                                    .studioUpdateSlotVideoOptions(slotId, { muted: checked })
                                    .catch((err) => {
                                      setSelectedBlock((prev) =>
                                        prev && prev.slotId === slotId ? { ...prev, muted: prevMuted } : prev,
                                      );
                                      message.error(cleanRpcError(err));
                                    });
                                }}
                              />
                            </div>
                            <div className="studio-video-pop__row">
                              <span>{tr('循环播放')}</span>
                              <Switch
                                size="small"
                                checked={Boolean(selectedBlock.loop)}
                                onChange={(checked) => {
                                  const slotId = selectedBlock.slotId;
                                  if (!slotId) return;
                                  const prevLoop = selectedBlock.loop;
                                  setSelectedBlock((prev) => (prev ? { ...prev, loop: checked } : prev));
                                  void api
                                    .studioUpdateSlotVideoOptions(slotId, { loop: checked })
                                    .catch((err) => {
                                      setSelectedBlock((prev) =>
                                        prev && prev.slotId === slotId ? { ...prev, loop: prevLoop } : prev,
                                      );
                                      message.error(cleanRpcError(err));
                                    });
                                }}
                              />
                            </div>
                            <div className="studio-video-pop__row">
                              <span>{tr('画面填充')}</span>
                              <div className="studio-video-pop__seg">
                                <button
                                  type="button"
                                  className={(selectedBlock.fit ?? 'contain') === 'contain' ? 'is-on' : ''}
                                  onClick={() => {
                                    const slotId = selectedBlock.slotId;
                                    if (!slotId) return;
                                    const prevFit = selectedBlock.fit;
                                    setSelectedBlock((prev) => (prev ? { ...prev, fit: 'contain' } : prev));
                                    void api
                                      .studioUpdateSlotVideoOptions(slotId, { fit: 'contain' })
                                      .catch((err) => {
                                        setSelectedBlock((prev) =>
                                          prev && prev.slotId === slotId ? { ...prev, fit: prevFit } : prev,
                                        );
                                        message.error(cleanRpcError(err));
                                      });
                                  }}
                                >
                                  {tr('完整')}
                                </button>
                                <button
                                  type="button"
                                  className={selectedBlock.fit === 'cover' ? 'is-on' : ''}
                                  onClick={() => {
                                    const slotId = selectedBlock.slotId;
                                    if (!slotId) return;
                                    const prevFit = selectedBlock.fit;
                                    setSelectedBlock((prev) => (prev ? { ...prev, fit: 'cover' } : prev));
                                    void api
                                      .studioUpdateSlotVideoOptions(slotId, { fit: 'cover' })
                                      .catch((err) => {
                                        setSelectedBlock((prev) =>
                                          prev && prev.slotId === slotId ? { ...prev, fit: prevFit } : prev,
                                        );
                                        message.error(cleanRpcError(err));
                                      });
                                  }}
                                >
                                  {tr('铺满')}
                                </button>
                              </div>
                            </div>
                            <div className="studio-video-pop__foot">
                              <Button
                                size="small"
                                block
                                icon={<RiUpload2Line size={12} />}
                                onClick={() =>
                                  selectedBlock.slotId &&
                                  void api
                                    .studioChooseSlotImage(selectedBlock.slotId)
                                    .catch((err) => message.error(cleanRpcError(err)))
                                }
                              >
                                {tr('改回本地图片')}
                              </Button>
                            </div>
                          </div>
                        }
                      >
                        <button type="button" className="studio-float-btn" disabled={running}>
                          <RiSettings3Line size={13} />
                          {tr('播放设置')}
                        </button>
                      </Popover>
                      {selectedBlock.canDelete !== false && (
                        <Tooltip title={tr('删除此视频槽位（{0} 可撤销）', formatShortcutLabel('⌘Z'))}>
                          <button
                            type="button"
                            className="studio-float-btn studio-float-btn--danger"
                            disabled={running}
                            aria-label={tr('删除视频槽位')}
                            onClick={() => postToCanvas({ __studioCmd: 'delete-selected' })}
                          >
                            <RiDeleteBinLine size={13} />
                          </button>
                        </Tooltip>
                      )}
                    </>
                  ) : (
                    /* Selected <image-slot> toolbar */
                    <>
                      {selectedBlock.userSource && (
                        <span className="studio-float-bar__warn">{tr('真实截图槽位')}</span>
                      )}
                      <button
                        type="button"
                        className="studio-float-btn"
                        onClick={() => {
                          const pad = String(selectedBlock.slideIndex + 1).padStart(2, '0');
                          const codePrefix = isTemplateProject ? 'L' : 'P';
                          setRefTarget(
                            {
                              slideIndex: selectedBlock.slideIndex,
                              slideId: selectedSlide?.id ?? `s-${selectedBlock.slideIndex}`,
                              label: `${codePrefix}${pad} · ${displayElementRole(selectedBlock.label)}`,
                              snippet: selectedBlock.text,
                              ...(selectedBlock.slotId ? { slotId: selectedBlock.slotId } : {}),
                              ...(selectedBlock.tagName ? { tagName: selectedBlock.tagName } : {}),
                              ...(selectedBlock.domPath ? { domPath: selectedBlock.domPath } : {}),
                              ...(selectedBlock.inlineStyle ? { inlineStyle: selectedBlock.inlineStyle } : {}),
                              ...(selectedBlock.outerHtmlSnippet ? { outerHtmlSnippet: selectedBlock.outerHtmlSnippet } : {}),
                            },
                            'deck',
                          );
                          setWorkbenchCollapsed(false);
                          setStep('slides');
                          setRightTab('chat');
                          composerHandleRef.current?.focus();
                        }}
                      >
                        {tr('@带入对话')}
                      </button>
                      <button
                        type="button"
                        className="studio-float-btn studio-float-btn--primary"
                        disabled={running}
                        onClick={() => {
                          if (selectedBlock.slotId) {
                            void api
                              .studioChooseSlotImage(selectedBlock.slotId)
                              .catch((err) => message.error(cleanRpcError(err)));
                          }
                        }}
                      >
                        <RiUpload2Line size={13} />
                        {tr('上传本地图')}
                      </button>
                      <button
                        type="button"
                        className="studio-float-btn"
                        disabled={running}
                        onClick={() => {
                          if (selectedBlock.slotId) {
                            const matchedSlot = slots.find((s) => s.slotId === selectedBlock.slotId);
                            setSlotPickerTarget({
                              slotId: selectedBlock.slotId,
                              userSource: Boolean(selectedBlock.userSource || matchedSlot?.userSource),
                              label: matchedSlot?.placeholder || displayElementRole(selectedBlock.label),
                              slideLabel: matchedSlot?.slideLabel,
                            });
                          }
                        }}
                      >
                        <RiImage2Line size={13} />
                        {tr('资源库选图')}
                      </button>
                      {!isTemplateProject && (
                        <button
                          type="button"
                          className="studio-float-btn"
                          disabled={running}
                          onClick={() => {
                            if (selectedBlock.slotId) {
                              void handleChooseSlotVideo(selectedBlock.slotId);
                            }
                          }}
                        >
                          <RiFilmLine size={13} />
                          {tr('插入视频')}
                        </button>
                      )}
                      <button
                        type="button"
                        className="studio-float-btn"
                        disabled={running}
                        onClick={() => {
                          if (!selectedBlock.slotId) return;
                          if (imageGen.provider === 'off') {
                            message.info(
                              tr('当前配图通道设为「仅本地上传」，可在「设置 → 模型与服务」开启 AI 生图'),
                            );
                            return;
                          }
                          void api
                            .studioGenerateImages([selectedBlock.slotId], true)
                            .catch((err) => message.error(cleanRpcError(err)));
                        }}
                      >
                        <RiSparkling2Line size={13} />
                        {tr('AI 生成此图')}
                      </button>
                      {selectedBlock.src && selectedBlock.slotId && (
                        <button
                          type="button"
                          className="studio-float-btn"
                          onClick={() =>
                            selectedBlock.slotId &&
                            postToCanvas({ __studioCmd: 'enter-reframe', slotId: selectedBlock.slotId })
                          }
                        >
                          <RiCropLine size={13} />
                          {tr('拖拽裁剪')}
                        </button>
                      )}
                      {selectedBlock.canDelete !== false && (
                        <Tooltip title={tr('删除此配图槽位（{0} 可撤销）', formatShortcutLabel('⌘Z'))}>
                          <button
                            type="button"
                            className="studio-float-btn studio-float-btn--danger"
                            disabled={running}
                            aria-label={tr('删除配图槽位')}
                            onClick={() => postToCanvas({ __studioCmd: 'delete-selected' })}
                          >
                            <RiDeleteBinLine size={13} />
                          </button>
                        </Tooltip>
                      )}
                    </>
                  )}

                  <button
                    type="button"
                    className="studio-float-btn"
                    onClick={() => {
                      setSelectedBlock(null);
                      postToCanvas({ __studioCmd: 'clear-selection' });
                    }}
                    aria-label={tr('关闭工具条')}
                  >
                    <RiCloseLine size={13} />
                  </button>
                </CanvasFloat>
              )}

              {/* Dedicated Point-and-Edit Ultra-Minimal Input Capsule */}
              {!purePreview && !running && pointMode && pointPick && (
                <PointEditCapsule
                  key={pointPick.anchorId}
                  pick={pointPick}
                  wrapRef={iframeWrapRef}
                  wikis={wikis}
                  activeWikiId={project?.wikiId ?? null}
                  slotMeta={pointPick.slotId ? slots.find((s) => s.slotId === pointPick.slotId) : undefined}
                  onSubmit={(instruction, assetRefs) => void handleSubmitPointPatch(instruction, assetRefs)}
                  onQuickApplySlotAsset={handleQuickApplySlotAsset}
                  onQuickReplaceIcon={handleQuickReplaceIcon}
                  onClose={handleClosePointPick}
                  onExpandParent={handleExpandPointParent}
                />
              )}
            </div>
          )}

          {/* Step 1: Full-Stage Structured Outline Editor (or Template Design Spec View) */}
          {step === 'outline' &&
            (isTemplateProject ? (
              <TemplateSpecView
                draft={project?.templateDraft}
                designSources={project?.designSources}
                slides={project?.slides ?? EMPTY_SLIDES}
                running={running}
                onAddDesignSources={handleAddDesignSources}
                onJumpSlide={handleTemplateJumpSlide}
                onPublish={handlePublishTemplateClick}
              />
            ) : (
              <OutlineEditor
                projectId={project?.id}
                outline={outlineDraft}
                catalogs={catalogs}
                activeCatalog={activeCatalog}
                wikis={wikis}
                activeWikiId={project?.wikiId ?? null}
                hasSlides={hasSlides}
                pendingSlideIds={pendingOutlineIds}
                expandedId={expandedOutlineId}
                disabled={running}
                onExpand={setExpandedOutlineId}
                onChange={persistOutlineDraft}
                onCreateBlank={handleCreateBlankOutline}
                onPickStyle={handleOutlinePickStyle}
                onChooseLogo={handleOutlineChooseLogo}
                onChooseLibraryLogo={handleOutlineChooseLibraryLogo}
                onExportOutline={handleOutlineExport}
                onGenerateDeck={handleGenerateDeck}
                onGeneratePendingSlides={handleGeneratePendingSlides}
                onGoSlides={handleGoSlidesStep}
                onJumpSlide={handleOutlineJumpSlide}
              />
            ))}

          {/* Step 2 before <deck-stage> slides are seeded: Full-bleed Aura Bloom Progress Stage (C1) or Minimalist Empty Card */}
          {step === 'slides' && !hasSlides && (
            running ? (
              <LivePrepAuraStageHost
                projectId={project?.id}
                fallbackChannel={activeTurnChannel}
                running={running}
                isTemplateProject={Boolean(isTemplateProject)}
                effectiveRunStartMs={effectiveRunStartMs}
                activeCatalog={activeCatalog}
                outlineDraft={outlineDraft}
                hasTemplateSpec={Boolean(project?.templateDraft?.styleMd?.trim())}
                designSourcesCount={project?.designSources?.length ?? 0}
                isGeneratingSlides={isGeneratingSlides}
                progress={progress}
                activeTurn={activeTurn}
                briefFilesCount={briefFilesCount}
                uploadedImagesCount={uploadedImagesCount}
                uploadedVideosCount={uploadedVideosCount}
              />
            ) : (
              <div className="studio-canvas-empty-wrap">
                <div className="studio-canvas-empty">
                  {hasOutline && outlineDraft ? (
                    <>
                      {activeCatalog && (
                        <span className="studio-canvas-empty__badge">
                          <i style={{ background: activeCatalog.accentColor }} aria-hidden="true" />
                          {activeCatalog.name}
                        </span>
                      )}
                      <h3>{outlineDraft.projectName || displayTitle}</h3>
                      <p>
                        {tr('{0} 页结构化大纲已就绪 · 讲演约 {1} 分钟', outlineCount, Math.round(outlineDraft.talkSec / 60))}
                      </p>
                      <div className="studio-canvas-empty__actions">
                        <Button
                          type="primary"
                          icon={<RiSparkling2Line size={15} />}
                          onClick={handleGenerateDeck}
                        >
                          {tr('开始逐页生成幻灯片')}
                        </Button>
                        <Button onClick={() => selectStep('outline')}>{tr('查看/微调大纲')}</Button>
                      </div>
                    </>
                  ) : (
                    <>
                      <h3>{tr('尚未生成幻灯片画面')}</h3>
                      <p>
                        {tr('在右侧「AI 助手」描述汇报主题、听众与时长即可开始生成，或返回创作坊首页发起新方案。')}
                      </p>
                      <div className="studio-canvas-empty__actions">
                        <Button
                          onClick={() => {
                            flushBgDraft();
                            void Promise.all([flushOutlineSave(), flushDirtyScripts()]).finally(() => onBackToHub());
                          }}
                        >
                          {tr('返回创作坊首页')}
                        </Button>
                      </div>
                    </>
                  )}
                </div>
              </div>
            )
          )}

          {/* Step 3: Dedicated Full-Stage Script Storyboard View (Thumbnail × Cohesive Script) */}
          {step === 'script' && hasSlides && project && (
            <ScriptStoryboardView
              ref={storyboardHandleRef}
              projectId={project.id}
              projectTitle={displayTitle}
              playbookId={project.outline?.playbookId}
              deliveryMode={project.outline?.deliveryMode}
              deckVersion={project.deckVersion || 1}
              slides={project.slides}
              activeIndex={activeSlideIndex}
              talkSec={project.outline?.talkSec ?? 900}
              speechRate={speechRate}
              speakingTone={speakingTone ?? 'natural'}
              scriptStyle={scriptStyle}
              ttsSettings={ttsSettings}
              inShow={Boolean(inShow)}
              running={running}
              progress={progress}
              studioTheme={studioTheme}
              scriptRevisions={project.scriptRevisions}
              onSelectSlide={jumpToSlideStayInStep}
              onEditSlideInCanvas={jumpToSlideOpenCanvas}
              onBringSlideToChat={handleBringScriptSlideToChat}
              onOpenStyleSettings={onOpenSettings}
              onOpenTtsSettings={onOpenTtsSettings}
              onChangeSpeakingStyle={handleChangeSpeakingStyle}
              onSaveCards={handleSaveCards}
              onDismissStale={handleDismissStale}
              onUpdateBudget={handleUpdateBudget}
              onRewriteSlideCards={handleRewriteSlideCards}
              onRestoreScriptRevision={handleRestoreScriptRevision}
              onRebalanceScripts={handleRebalanceScripts}
              onGenerateDeckScripts={handleGenerateDeckScripts}
            />
          )}

          {/* Step 3 when slides haven't been generated yet */}
          {step === 'script' && !hasSlides && (
            <div className="studio-stage-scroll">
              <div className="studio-stage-page">
                <div className="studio-empty-state">
                  <h3>{tr('请先生成幻灯片画面')}</h3>
                  <p>
                    {tr('生页阶段已与口播稿解耦：请先在「页面」生成并确认全部 1920×1080 画面，随后在此页对照每页缩略图一键生成上下连贯的全篇口播稿。')}
                  </p>
                  {hasOutline ? (
                    <Button
                      type="primary"
                      icon={<RiSparkling2Line size={15} />}
                      disabled={running}
                      onClick={handleGenerateDeck}
                    >
                      {tr('生成 {0} 页幻灯片', outlineCount)}
                    </Button>
                  ) : (
                    <Button onClick={() => selectStep('outline')}>{tr('先去规划演示大纲')}</Button>
                  )}
                </div>
              </div>
            </div>
          )}
        </main>

        {/* ── Drag-to-Resize Handle for Right Workbench ── */}
        {!workbenchCollapsed && (
          <div
            ref={workbenchResizerRef}
            className={`studio-wb-resizer ${resizingWorkbench ? 'is-dragging' : ''}`}
            role="separator"
            aria-orientation="vertical"
            aria-label={tr('拖拽调整右侧对话栏宽度（双击恢复默认）')}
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

        {/* ── Right Collapsible Workbench (AI 助手 · 版式·历史 / 讲稿历史) ── */}
        <aside
          style={{ '--studio-wb-w': `${workbenchWidth}px` } as CSSProperties}
          className={[
            'studio-workbench',
            workbenchCollapsed ? 'studio-workbench--collapsed' : '',
            dragCount ? 'is-drag' : '',
            resizingWorkbench ? 'is-resizing' : '',
          ]
            .filter(Boolean)
            .join(' ')}
          aria-label={tr('创作工作台')}
          aria-hidden={workbenchCollapsed || undefined}
          {...dropProps}
          ref={(node) => {
            (workbenchAsideRef as { current: HTMLElement | null }).current = node;
            const dropRef = (dropProps as { ref?: unknown }).ref;
            if (typeof dropRef === 'function') dropRef(node);
            else if (dropRef && typeof dropRef === 'object' && 'current' in dropRef) {
              (dropRef as { current: HTMLElement | null }).current = node;
            }
          }}
        >
          <div className="studio-workbench__head">
            {step === 'slides' || (!isTemplateProject && step === 'script') ? (
              <div className="studio-subtabs" role="tablist" aria-label={tr('工作台面板')}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={effectiveRightTab === 'chat'}
                  className={effectiveRightTab === 'chat' ? 'is-on' : ''}
                  onClick={() => selectRightTab('chat')}
                >
                  <span>{chatChannel === 'script' ? tr('讲稿助手') : tr('AI 助手')}</span>
                </button>
                {step === 'slides' && (
                  <button
                    type="button"
                    role="tab"
                    disabled={!hasSlides}
                    title={!hasSlides ? tr('生成幻灯片后可切换版式与恢复历史版本') : undefined}
                    aria-selected={effectiveRightTab === 'inspector'}
                    className={effectiveRightTab === 'inspector' ? 'is-on' : ''}
                    onClick={() => selectRightTab('inspector')}
                  >
                    <span>{tr('版式·历史')}</span>
                    {currentRevisions.length > 0 && (
                      <span className="studio-subtab-badge studio-subtab-badge--neutral">
                        {currentRevisions.length}
                      </span>
                    )}
                  </button>
                )}
                {!isTemplateProject && step === 'script' && (
                  <button
                    type="button"
                    role="tab"
                    disabled={!hasSlides}
                    title={!hasSlides ? tr('生成幻灯片后可查看本页讲稿修订历史') : tr('查看并恢复当前选中页的讲稿修订记录')}
                    aria-selected={effectiveRightTab === 'script-history'}
                    className={effectiveRightTab === 'script-history' ? 'is-on' : ''}
                    onClick={() => selectRightTab('script-history')}
                  >
                    <span>{tr('讲稿历史')}</span>
                    {currentScriptRevisions.length > 0 && (
                      <span className="studio-subtab-badge studio-subtab-badge--neutral">
                        {currentScriptRevisions.length}
                      </span>
                    )}
                  </button>
                )}
              </div>
            ) : (
              <span className="studio-wb-title">
                {chatChannel === 'script' ? tr('讲稿助手') : tr('AI 助手')}
              </span>
            )}

            {effectiveRightTab === 'chat' && (
              <div className="studio-workbench__head-actions">
                {!isTemplateProject && assignedWiki && unarchivedBackflowCount > 0 && (
                  <Tooltip
                    placement="bottomRight"
                    title={t(
                      `将 ${unarchivedBackflowCount} 份参考文件沉淀到「${assignedWiki.name}」项目知识库`,
                      `Save ${unarchivedBackflowCount} reference file(s) to "${assignedWiki.name}" Knowledge Base`,
                    )}
                  >
                    <button
                      type="button"
                      className="studio-chat-bar__btn studio-wb-head-btn studio-backflow-chip"
                      disabled={running || backflowSubmitting}
                      onClick={handleOpenBackflowModal}
                      aria-label={t(
                        `沉淀到知识库 (${unarchivedBackflowCount})`,
                        `Save ${unarchivedBackflowCount} refs to Knowledge Base`,
                      )}
                    >
                      <RiUploadCloud2Line size={13} aria-hidden="true" />
                      <span className="studio-wb-head-btn__label">
                        {t('沉淀到知识库', 'Save to KB')}
                      </span>
                      <span className="studio-backflow-chip__count">{unarchivedBackflowCount}</span>
                    </button>
                  </Tooltip>
                )}

                <Popover
                  trigger="click"
                  placement="bottomRight"
                  arrow={false}
                  open={briefPopOpen}
                  content={briefPopoverContent}
                  onOpenChange={(open) => {
                    if (!open && document.querySelector('.ast-select-menu')) return;
                    setBriefPopOpen(open);
                    if (!open) {
                      flushBgDraft();
                      setSaveImgDraft(null);
                    }
                  }}
                >
                  <Tooltip
                    placement="bottomRight"
                    title={(() => {
                      const parts = [
                        briefFilesCount > 0 ? tr('{0} 份文档', briefFilesCount) : '',
                        uploadedImagesCount > 0 ? tr('{0} 张图', uploadedImagesCount) : '',
                        uploadedVideosCount > 0 ? tr('{0} 个视频', uploadedVideosCount) : '',
                        outdatedAssets.length > 0 ? tr('{0} 项素材有新版本', outdatedAssets.length) : '',
                      ].filter(Boolean);
                      if (parts.length > 0) return tr('背景与资料（{0}）', parts.join(' · '));
                      return bgDraft.trim() ? tr('查看背景口径与已添加文件') : tr('补充背景口径与管理文件');
                    })()}
                  >
                    <button
                      type="button"
                      className={`studio-chat-bar__btn studio-wb-head-btn${outdatedAssets.length > 0 ? ' has-outdated-assets' : ''}`}
                      aria-label={
                        outdatedAssets.length > 0
                          ? tr('背景与资料（{0} 项素材有新版本）', outdatedAssets.length)
                          : tr('背景与资料')
                      }
                    >
                      <RiFileTextLine size={14} aria-hidden="true" />
                      <span className="studio-wb-head-btn__label">{tr('资料')}</span>
                      {briefFilesCount + uploadedImagesCount + uploadedVideosCount > 0 ? (
                        <span className="studio-chat-bar__count">
                          {briefFilesCount + uploadedImagesCount + uploadedVideosCount}
                        </span>
                      ) : bgDraft.trim() ? (
                        <span className="studio-chat-bar__dot" aria-hidden="true" />
                      ) : null}
                      {outdatedAssets.length > 0 && (
                        <span className="studio-wb-head-btn__update-dot" aria-hidden="true" />
                      )}
                    </button>
                  </Tooltip>
                </Popover>

                {channelSessions.length > 1 && (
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
                          <span>{chatChannel === 'script' ? tr('讲稿历史会话') : tr('历史会话')}</span>
                          <span>{tr('{0} 个', channelSessions.length)}</span>
                        </div>
                        <div
                          className="studio-session-pop__list"
                          role="listbox"
                          aria-label={chatChannel === 'script' ? tr('切换讲稿对话会话') : tr('切换对话会话')}
                        >
                          {channelSessions.map((sess) => {
                            const isCurrent = sess.id === activeChannelSessionId;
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
                                  disabled={running}
                                  className="studio-session-pop__btn"
                                  onClick={() => void handleSwitchChatSession(sess.id)}
                                >
                                  <span className="studio-session-pop__title" title={sess.title}>
                                    {sess.title}
                                  </span>
                                  <span className="studio-session-pop__meta">
                                    {tr('{0} 条', sess.messageCount)}{tokenLabel ? ` · ${tokenLabel}` : ''}
                                  </span>
                                </button>
                                {isCurrent && (
                                  <RiCheckLine size={13} className="studio-session-pop__check" aria-hidden="true" />
                                )}
                                {channelSessions.length > 1 &&
                                  (sess.messageCount > 0 ? (
                                    <Popconfirm
                                      title={tr('删除会话「{0}」？', sess.title)}
                                      description={
                                        chatChannel === 'script'
                                          ? tr('当前各页讲稿内容与修订历史会保留，仅删除该对话记录。')
                                          : tr('当前 PPT 页面与资料会保留，仅删除该对话记录。')
                                      }
                                      okText={tr('删除')}
                                      cancelText={tr('取消')}
                                      okButtonProps={{ danger: true }}
                                      onConfirm={() => void handleDeleteChatSession(sess.id)}
                                    >
                                      <button
                                        type="button"
                                        className="studio-session-pop__del"
                                        disabled={running}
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
                                      disabled={running}
                                      aria-label={tr('删除会话「{0}」', sess.title)}
                                      title={tr('删除此会话记录')}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        void handleDeleteChatSession(sess.id);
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
                            disabled={running || (channelMessages.length === 0 && !visibleActiveTurn)}
                            onClick={() => void handleNewChatSession()}
                          >
                            <RiChatNewLine size={13} />
                            <span>{chatChannel === 'script' ? tr('新建讲稿对话') : tr('新建对话会话')}</span>
                          </button>
                        </div>
                      </div>
                    }
                  >
                    <Tooltip
                      title={
                        chatChannel === 'script'
                          ? tr('切换讲稿历史会话（共 {0} 个）', channelSessions.length)
                          : tr('切换历史会话（共 {0} 个）', channelSessions.length)
                      }
                      placement="bottomRight"
                    >
                      <button
                        type="button"
                        className="studio-chat-bar__btn studio-wb-head-btn"
                        disabled={running}
                        aria-label={chatChannel === 'script' ? tr('切换讲稿历史会话') : tr('切换历史会话')}
                      >
                        <RiHistoryLine size={14} aria-hidden="true" />
                        <span className="studio-wb-head-btn__label">{tr('历史')}</span>
                        <span className="studio-chat-bar__count">{channelSessions.length}</span>
                      </button>
                    </Tooltip>
                  </Popover>
                )}

                <Tooltip
                  placement="bottomRight"
                  title={
                    channelMessages.length === 0 && !visibleActiveTurn
                      ? tr('当前已是全新空白会话')
                      : chatChannel === 'script'
                        ? tr('新建讲稿对话会话（清空上下文降低 Token 消耗，已生成的讲稿内容完整保留）')
                        : tr('新建对话会话（清空上下文降低 Token 消耗，当前 PPT 与资料保留）')
                  }
                >
                  <button
                    type="button"
                    className="studio-chat-bar__btn studio-wb-head-btn"
                    disabled={running || (channelMessages.length === 0 && !visibleActiveTurn)}
                    onClick={() => void handleNewChatSession()}
                    aria-label={chatChannel === 'script' ? tr('新建讲稿对话会话') : tr('新建对话会话')}
                  >
                    <RiChatNewLine size={14} aria-hidden="true" />
                    <span className="studio-wb-head-btn__label">{tr('新对话')}</span>
                  </button>
                </Tooltip>
              </div>
            )}
          </div>

          {!activeChannelHasKey && (() => {
            const missing = describeMissingEngine(studioAgent, {
              channel: chatChannel,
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

          {/* Tab 1: AI Copilot Stream + Composer */}
          {effectiveRightTab === 'chat' && (
            <ClarifyHotkeyContext.Provider value={!workbenchCollapsed && effectiveRightTab === 'chat'}>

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
                    scrollPosByChannelRef.current[chatChannelRef.current] = {
                      top: el.scrollTop,
                      atBottom: atBot,
                    };
                  }}
                >
                  {channelMessages.length === 0 && !visibleActiveTurn ? (
                    chatChannel === 'script' ? (
                      hasSlides ? (
                        <div className="studio-chat-welcome">
                          <span className="studio-chat-welcome__icon" aria-hidden="true">
                            {channelSessions.length > 1 ? <RiChatNewLine size={16} /> : <RiSparkling2Line size={16} />}
                          </span>
                          <strong>
                            {channelSessions.length > 1 ? tr('新的讲稿对话') : tr('和 AI 一起打磨讲稿')}
                          </strong>
                          <p>
                            {tr('独立讲稿对话，默认不改动幻灯片画面，可逐页或全篇润色口播稿。')}
                          </p>
                          <div className="studio-chat-welcome__chips">
                            {(scriptReadyCount === 0
                              ? [
                                  {
                                    label: tr('全篇生成连贯口播稿'),
                                    text: tr('请结合全部页面画面与参考资料，生成一套上下连贯的全篇口播稿与提词卡。'),
                                    scope: 'all-slides' as StudioEditScope,
                                  },
                                  {
                                    label: tr('按目标时长规划讲稿'),
                                    text: tr('请按 {0} 分钟总时长，为全篇生成节奏紧凑的口播稿，封面和目录页简洁带过。', Math.round((project?.outline?.talkSec ?? 900) / 60)),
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
                                    text: tr('请结合当前页画面与上下页衔接，把这一页的口播稿改得更自然、有重点。'),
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
                                disabled={running}
                                onClick={() => {
                                  if (starter.scope) setEditScope(starter.scope, 'script');
                                  composerHandleRef.current?.fill(starter.text, false);
                                }}
                              >
                                {starter.label}
                              </button>
                            ))}
                          </div>
                        </div>
                      ) : (
                        <div className="studio-chat-welcome">
                          <span className="studio-chat-welcome__icon" aria-hidden="true">
                            <RiFileTextLine size={16} />
                          </span>
                          <strong>{tr('生成幻灯片后即可打磨讲稿')}</strong>
                          <p>
                            {tr('讲稿对话与排版互不干扰，完成幻灯片画面后即可逐页或全篇润色口播稿。')}
                          </p>
                          <div className="studio-chat-welcome__chips">
                            <button
                              type="button"
                              className="studio-chat-chip"
                              onClick={() => selectStep(hasOutline ? 'slides' : 'outline')}
                            >
                              {tr('前往「{0}」', hasOutline ? tr('页面') : tr('大纲'))}
                            </button>
                          </div>
                        </div>
                      )
                    ) : hasSlides || hasOutline ? (
                      <div className="studio-chat-welcome">
                        <span className="studio-chat-welcome__icon" aria-hidden="true">
                          <RiChatNewLine size={16} />
                        </span>
                        <strong>{tr('已开启新对话')}</strong>
                        <p>
                          {tr('上下文已清空，当前{0}与资料完整保留，直接说修改方向即可。',
                                (isTemplateProject ? tr('模板版式') : hasSlides ? tr('幻灯片') : tr('大纲')).toLowerCase())}
                        </p>
                        <div className="studio-chat-welcome__chips">
                          {(isTemplateProject
                            ? [
                                { label: tr('执行版面自检'), text: tr('请对整套模板执行一次 1920×1080 版面自检，并修复发现的问题。') },
                                { label: tr('优化当前版式'), text: tr('请优化当前版式的视觉层次与留白节奏，保持色板和网格规范一致。') },
                                { label: tr('补充新内容版式'), text: tr('请基于当前设计规范，再补充 1 页适合对比/架构展示的新版式。') },
                              ]
                            : [
                                { label: tr('全套版面自检'), text: tr('请检查整套 PPT 的版面排版与文字溢出问题，并直接修复。') },
                                { label: tr('优化当前页排版'), text: tr('请优化当前页的视觉层次与信息结构，让重点更突出。') },
                                { label: tr('精简当前页文字'), text: tr('请精简当前页的文字密度，更适合现场口头汇报展示。') },
                              ]
                          ).map((starter) => (
                            <button
                              key={starter.label}
                              type="button"
                              className="studio-chat-chip"
                              disabled={running}
                              onClick={() => {
                                composerHandleRef.current?.fill(starter.text, false);
                              }}
                            >
                              {starter.label}
                            </button>
                          ))}
                        </div>
                      </div>
                    ) : (
                      <div className="studio-chat-welcome">
                        <span className="studio-chat-welcome__icon" aria-hidden="true">
                          <RiSparkling2Line size={16} />
                        </span>
                        <strong>{tr('和 AI 一起打磨汇报方案')}</strong>
                        <p>{tr('说清主题、听众和时长，AI 会先梳理出逐页大纲。')}</p>
                        <div className="studio-chat-welcome__chips">
                          {COMPOSER_STARTERS.map((starter) => (
                            <button
                              key={starter.label}
                              type="button"
                              className="studio-chat-chip"
                              disabled={running}
                              onClick={() => {
                                composerHandleRef.current?.fill(starter.text, true);
                              }}
                            >
                              {starter.label}
                            </button>
                          ))}
                        </div>
                      </div>
                    )
                  ) : (
                    <>
                      {renderedMessages.map((m, msgIdx, msgList) => {
                        const prevMsg = msgIdx > 0 ? msgList[msgIdx - 1] : undefined;
                        const isLatestOutlineReady =
                          m.kind === 'outline-ready' &&
                          m.id === lastOutlineReadyId &&
                          hasOutline &&
                          (!hasSlides || pendingOutlineCount > 0);
                        const isCompletedOutlineReady =
                          m.kind === 'outline-ready' && !isLatestOutlineReady;
                        const isLatestDeckReady =
                          m.kind === 'deck-ready' && m.id === lastDeckReadyId && hasSlides;
                        const isSupersededDeckReady =
                          m.kind === 'deck-ready' && !isLatestDeckReady;

                        return (
                          <StudioChatMessageItem
                            key={m.id}
                            isLiveTurn={Boolean(visibleActiveTurn && m.id === visibleActiveTurn.id)}
                            liveChannel={activeTurnChannel}
                            onLiveDelta={scheduleStreamingAutoScroll}
                            projectId={project?.id}
                            message={m}
                            prevCreatedAt={prevMsg?.createdAt}
                            hasSlides={hasSlides}
                            isTemplateProject={isTemplateProject}
                            templateVibe={project?.templateDraft?.vibe}
                            running={running}
                            isLatestAskMessage={m.id === lastAskMsgId}
                            isLatestOutlineReady={isLatestOutlineReady}
                            isCompletedOutlineReady={isCompletedOutlineReady}
                            isLatestDeckReady={isLatestDeckReady}
                            isSupersededDeckReady={isSupersededDeckReady}
                            isFirstDeckReady={m.id === firstDeckReadyId}
                            isEditing={editingMessageId === m.id}
                            isCopied={copiedMsgId === m.id}
                            isLatestAssistant={m.id === lastAssistantId}
                            undoTurnMeta={project?.undoableTurns?.[m.id]}
                            outlineProjectName={outlineDraft?.projectName}
                            outlineSlidesCount={outlineCount}
                            pendingOutlineCount={pendingOutlineCount}
                            outlineTalkSec={outlineDraft?.talkSec ?? 900}
                            outlineStyleName={outlineStyleName}
                            displayTitle={displayTitle}
                            slidesCount={slidesCount}
                            slideIds={slideIds}
                            scriptReadyCount={scriptReadyCount}
                            missingScriptSlideNumbers={missingScriptSlideNumbers}
                            activeCatalogName={activeCatalog?.name}
                            deliveryMode={activeDeliveryMode}
                            imagingProgress={isLatestDeckReady ? activeImagingProgress : null}
                            pendingAiSlots={pendingAiSlots}
                            pendingUserSlots={pendingUserSlots}
                            pendingSlotsTotal={pendingSlotsTotal}
                            onJumpSlide={jumpToSlideInCurrentView}
                            onAnswerAsk={handleAnswerAsk}
                            onRegenerate={handleRegenerateFromAssistant}
                            onUndoTurn={handleUndoAgentTurn}
                            onCopy={handleCopyMessage}
                            onEditUserMessage={handleEditUserMessage}
                            onSelectStep={handleOpenOutlineReview}
                            onGenerateDeck={handleGenerateDeck}
                            onGeneratePendingSlides={handleGeneratePendingSlides}
                            onGenerateScripts={handleGenerateScriptsFromChat}
                            onGeneratePendingImages={handleGeneratePendingImages}
                            onOpenImageCenter={handleOpenImageCenter}
                            onExportPptx={handleExportPptx}
                          />
                        );
                      })}
                    </>
                  )}
                  <div ref={chatEndRef} />
                </div>

                <TimelineMinimap messages={channelMessages} streamRef={streamRef} />

                {!isAtBottom && (
                  <button
                    type="button"
                    className={`studio-scroll-pill ${running && !isRunningInOtherChannel ? 'is-running' : ''}`}
                    onClick={() => scrollChatToBottom('smooth')}
                  >
                    {running && !isRunningInOtherChannel ? (
                      <>
                        <RiLoader4Line size={13} className="studio-spin studio-scroll-pill__spin" />
                        <LiveRunHeadline
                          projectId={project?.id}
                          fallbackTurn={activeTurn}
                          fallbackChannel={activeTurnChannel}
                          progress={progress}
                          className="studio-scroll-pill__status"
                        />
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

              <StudioComposerWithLiveStatus
                key={chatChannel}
                composerRef={composerHandleRef}
                liveProjectId={project?.id}
                fallbackTurn={activeTurn}
                fallbackChannel={activeTurnChannel}
                progress={progress}
                showOtherChannelStatus={isRunningInOtherChannel}
                projectId={project?.id ?? null}
                activeWikiId={project?.wikiId ?? null}
                wikis={wikis}
                playbooks={studio.playbooks}
                pinnedPlaybookId={project?.outline?.playbookPinned ? project.outline.playbookId : undefined}
                chatChannel={chatChannel}
                running={running}
                runningInOtherChannel={isRunningInOtherChannel ? runningTurnChannel : null}
                onJumpToRunningChannel={isRunningInOtherChannel ? handleJumpToRunningChannel : undefined}
                canInterject={Boolean(canInterject && !isRunningInOtherChannel)}
                stopPhase={stopPhase}
                editingMessageId={editingMessageId}
                refTarget={composerTarget ?? (refTarget && { ...refTarget, label: tr('页面已删除') })}
                hasSlides={hasSlides}
                slidesCount={slidesCount}
                isTemplateProject={isTemplateProject}
                activeStep={step}
                activeSlideIndex={activeSlideIndex}
                editScope={editScope}
                webSearch={webSearch}
                onToggleWebSearch={handleToggleWebSearch}
                onToggleEditScope={handleToggleEditScope}
                hasPendingAsk={Boolean(lastAskMsgId && !running)}
                hasMessages={channelMessages.length > 0}
                llmModel={llmModel}
                llmSettings={llmSettings}
                llmProfiles={llmProfiles}
                activeLlmProfileId={activeLlmProfileId}
                studioAgent={studioAgent}
                onOpenSettings={openActiveChannelSettings}
                onDismissEditing={handleDismissEditing}
                onDismissRefTarget={handleDismissRefTarget}
                onClickRefTarget={!composerTarget ? undefined : chatChannel === 'script' ? jumpToSlideStayInStep : jumpToSlideOpenCanvas}
                onRequestStop={requestStudioStop}
                onSend={handleComposerSend}
                onInterject={handleInterjectChat}
                onSlashCommand={handleComposerSlashCommand}
                dragCount={dragCount}
              />
            </ClarifyHotkeyContext.Provider>
          )}

          {/* Tab 2 (Script Step): Current Slide Script Revision History */}
          {effectiveRightTab === 'script-history' && project && (
            <ScriptHistoryPanel
              slide={currentSlide}
              slideIndex={activeSlideIndex}
              totalSlides={project.slides.length}
              speechRate={speechRate}
              revisions={currentScriptRevisions}
              running={running}
              onRestoreScriptRevision={handleRestoreCurrentScriptRevision}
            />
          )}

          {/* Tab 2 (Slides Step): Current Slide Layout Switcher & Revision History */}
          {effectiveRightTab === 'inspector' && project && (
            <SlideInspectorPanel
              projectId={project.id}
              slide={currentSlide}
              slideIndex={activeSlideIndex}
              totalSlides={project.slides.length}
              activeCatalog={activeCatalog}
              catalogs={catalogs}
              revisions={currentRevisions}
              liveIssues={liveSlideIssues}
              totalCheckIssues={totalCheckIssues}
              hasCheckReport={Boolean(project.checkReport)}
              pendingSlotsCount={pendingSlotsTotal}
              running={running}
              onSwitchLayout={handleInspectorSwitchLayout}
              onRestoreRevision={handleInspectorRestoreRevision}
              onFixLiveOverflow={handleInspectorFixLiveOverflow}
              onOpenCheckModal={handleOpenCheckModal}
              onOpenImagesDrawer={handleOpenImagesDrawer}
            />
          )}
        </aside>
      </div>

      {/* ── Global Style & Brand Tweaks Modal ──────────────────── */}
      <Modal
        open={tweaksOpen && Boolean(project?.outline)}
        onCancel={() => {
          if (document.querySelector('.ast-modal-backdrop, .ast-select-menu')) return;
          setTweaksOpen(false);
        }}
        footer={null}
        width={420}
        destroyOnHidden
      >
        {project?.outline && (
          <div
            className="studio-theme-scope studio-theme-portal"
            data-appearance={studioTheme.appearance}
            data-theme-id={studioTheme.themeId}
            style={studioTheme.contrastStyle}
          >
            <TweaksPanel
              projectId={project?.id}
              outline={project.outline}
              catalogs={catalogs}
              wikis={wikis}
              activeWikiId={project?.wikiId ?? null}
              hasSlides={hasSlides}
              hasKey={hasKey}
              busy={running}
              pickerZIndex={1005}
              onGuardKey={guardKey}
              onOpenSettings={onOpenSettings}
              onBeforeApply={flushOutlineSave}
              onClose={() => setTweaksOpen(false)}
            />
          </div>
        )}
      </Modal>

      {/* ── 1920×1080 Layout & Knowledge Base Fact-Check Modal ──── */}
      <Modal
        open={checkOpen && Boolean(project)}
        onCancel={() => setCheckOpen(false)}
        footer={null}
        width={640}
      >
        {project && (
          <div
            className="studio-theme-scope studio-theme-portal"
            data-appearance={studioTheme.appearance}
            data-theme-id={studioTheme.themeId}
            style={studioTheme.contrastStyle}
          >
            <CheckPopover
              project={project}
              busy={running || checkingLayout}
              activeTab={checkTab}
              onTabChange={setCheckTab}
              wikiLinked={Boolean(project.wikiId)}
              wikiName={assignedWiki?.name}
              factReport={factCheckReport}
              factLoading={factCheckLoading}
              studioTheme={studioTheme}
              onRunCheck={() => {
                if (running || checkingLayoutRef.current) return;
                checkingLayoutRef.current = true;
                setCheckingLayout(true);
                void api
                  .studioRunCheck()
                  .catch((err) => message.error(cleanRpcError(err)))
                  .finally(() => {
                    checkingLayoutRef.current = false;
                    setCheckingLayout(false);
                  });
              }}
              onJump={(vSlide) => {
                const idx = visibleNumberToSlideIndex(project.slides, vSlide);
                jumpToSlide(idx, true);
                setCheckOpen(false);
              }}
              onFixSlide={(vSlide, issue) => {
                if (!guardKey()) return;
                const idx = visibleNumberToSlideIndex(project.slides, vSlide);
                jumpToSlide(idx, true);
                setCheckOpen(false);
                void api
                  .studioShortenOverflow(idx, issue.text, [issue])
                  .catch((err) => message.error(cleanRpcError(err)));
              }}
              onRunFactCheck={() => void runStudioFactCheck({ flush: true })}
              onJumpFactSlide={(slideIndex) => {
                const idx = Math.max(0, Math.min(project.slides.length - 1, slideIndex - 1));
                jumpToSlide(idx, true);
                setCheckOpen(false);
              }}
              onResolveConflict={handleResolveFactConflict}
              onAskFixFactSlide={handleAskFixFactSlide}
              onExportPptx={
                hasSlides && !isTemplateProject
                  ? () => {
                      setCheckOpen(false);
                      void handleExportPptx();
                    }
                  : undefined
              }
              onExportPdf={
                hasSlides && !isTemplateProject
                  ? () => {
                      setCheckOpen(false);
                      void handleExportPdf();
                    }
                  : undefined
              }
            />
          </div>
        )}
      </Modal>

      {/* ── One-Click Reference Files Backflow to Knowledge Base Modal ── */}
      <Modal
        open={backflowModalOpen && Boolean(project?.wikiId)}
        onCancel={() => {
          if (!backflowSubmitting) setBackflowModalOpen(false);
        }}
        footer={null}
        width={500}
        destroyOnHidden
      >
        {project && assignedWiki && (
          <div
            className="studio-backflow-modal studio-theme-scope studio-theme-portal"
            data-appearance={studioTheme.appearance}
            data-theme-id={studioTheme.themeId}
            style={studioTheme.contrastStyle}
          >
            <div className="studio-backflow-modal__head">
              <div className="studio-backflow-modal__title-row">
                <strong>{t('沉淀参考资料到项目知识库', 'Save Reference Files to Knowledge Base')}</strong>
                <span className="studio-backflow-modal__wiki">
                  <ProjectIcon icon={assignedWiki.icon} size={13} />
                  <span>{assignedWiki.name}</span>
                </span>
              </div>
              <p className="studio-backflow-modal__sub">
                {t(
                  '选中的参考文档将编译入项目知识库，支持后续口径核验、答辩检索与跨文稿复用。',
                  'Selected reference documents will be compiled into the project knowledge base for fact-checking and cross-deck reuse.',
                )}
              </p>
            </div>

            {backflowLoading && backflowCandidates.length === 0 ? (
              <div className="studio-backflow-modal__empty">
                <RiLoader4Line size={16} className="studio-spin" aria-hidden="true" />
                <span>{t('正在比对知识库已有文档…', 'Checking existing knowledge base sources…')}</span>
              </div>
            ) : backflowCandidates.length === 0 ? (
              <div className="studio-backflow-modal__empty">
                <span>{t('当前方案暂无可沉淀的参考文档。', 'No reference files available to save.')}</span>
              </div>
            ) : (
              <>
                <div className="studio-backflow-modal__bar">
                  <span className="studio-backflow-modal__count">
                    {t(
                      `已选 ${backflowSelectedNames.length} / ${backflowCandidates.length} 份`,
                      `${backflowSelectedNames.length} of ${backflowCandidates.length} selected`,
                    )}
                  </span>
                  <div className="studio-backflow-modal__bar-acts">
                    {unarchivedBackflowCount > 0 && (
                      <button
                        type="button"
                        className="studio-backflow-modal__link"
                        disabled={backflowSubmitting}
                        onClick={() =>
                          setBackflowSelectedNames(
                            backflowCandidates.filter((c) => !c.alreadyInWiki).map((c) => c.name),
                          )
                        }
                      >
                        {t('仅选新增', 'New only')}
                      </button>
                    )}
                    <button
                      type="button"
                      className="studio-backflow-modal__link"
                      disabled={backflowSubmitting}
                      onClick={() =>
                        setBackflowSelectedNames(
                          backflowSelectedNames.length === backflowCandidates.length
                            ? []
                            : backflowCandidates.map((c) => c.name),
                        )
                      }
                    >
                      {backflowSelectedNames.length === backflowCandidates.length
                        ? t('全不选', 'Clear')
                        : t('全选', 'Select all')}
                    </button>
                  </div>
                </div>

                <div className="studio-backflow-list">
                  {backflowCandidates.map((cand, idx) => {
                    const checked = backflowSelectedNames.includes(cand.name);
                    const toggle = () => {
                      if (backflowSubmitting) return;
                      setBackflowSelectedNames((prev) =>
                        prev.includes(cand.name)
                          ? prev.filter((n) => n !== cand.name)
                          : [...prev, cand.name],
                      );
                    };
                    return (
                      <div
                        key={`${cand.name}-${cand.contentHash}-${idx}`}
                        role="checkbox"
                        aria-checked={checked}
                        tabIndex={0}
                        className={`studio-backflow-item${checked ? ' is-checked' : ''}`}
                        onClick={toggle}
                        onKeyDown={(e) => {
                          if (e.key === ' ' || e.key === 'Enter') {
                            e.preventDefault();
                            toggle();
                          }
                        }}
                      >
                        <Checkbox
                          checked={checked}
                          disabled={backflowSubmitting}
                          onClick={(e) => e.stopPropagation()}
                          onChange={toggle}
                        />
                        <RiFileTextLine size={14} className="studio-backflow-item__ico" aria-hidden="true" />
                        <div className="studio-backflow-item__main">
                          <span className="studio-backflow-item__name" title={cand.name}>
                            {cand.name}
                          </span>
                          {cand.alreadyInWiki &&
                            cand.matchedSourceName &&
                            cand.matchedSourceName !== cand.name && (
                              <span className="studio-backflow-item__sub">
                                {t(`对应知识库：${cand.matchedSourceName}`, `Matches: ${cand.matchedSourceName}`)}
                              </span>
                            )}
                        </div>
                        <span
                          className={`studio-backflow-badge ${
                            !cand.alreadyInWiki
                              ? 'is-new'
                              : checked
                                ? 'is-update'
                                : 'is-synced'
                          }`}
                        >
                          {!cand.alreadyInWiki
                            ? t('新增', 'New')
                            : checked
                              ? t('更新版本', 'Update')
                              : t('已在知识库', 'In KB')}
                        </span>
                        <span className="studio-backflow-item__chars">
                          {formatBriefChars(cand.chars)}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </>
            )}

            <div className="studio-backflow-modal__foot">
              <Button
                size="small"
                disabled={backflowSubmitting}
                onClick={() => setBackflowModalOpen(false)}
              >
                {tr('取消')}
              </Button>
              <Button
                size="small"
                type="primary"
                loading={backflowSubmitting}
                disabled={backflowSubmitting || backflowSelectedNames.length === 0}
                onClick={() => void handleConfirmBackflow()}
              >
                {t(
                  `沉淀到知识库 (${backflowSelectedNames.length})`,
                  `Save ${backflowSelectedNames.length} to KB`,
                )}
              </Button>
            </div>
          </div>
        )}
      </Modal>

      {/* ── Image Center Drawer ─────────────────────────────────── */}
      <Drawer
        rootClassName={draggingLibraryAsset ? 'studio-img-drawer--dragging' : undefined}
        title={
          <span
            className="studio-img-drawer-title studio-theme-scope studio-theme-portal"
            data-appearance={studioTheme.appearance}
            data-theme-id={studioTheme.themeId}
            style={studioTheme.contrastStyle}
          >
            <span>{tr('配图中心')}</span>
            {slots.length > 0 && <span className="studio-img-drawer-title__meta">{tr('{0} 处槽位', slots.length)}</span>}
          </span>
        }
        open={imagesOpen}
        onClose={() => {
          if (document.querySelector('.ast-modal-backdrop, .ast-select-menu')) return;
          setImagesOpen(false);
        }}
        width={480}
        extra={(() => {
          const aiSlots = slots.filter((s) => s.media !== 'video' && !s.userSource);
          const pendingAiCount = aiSlots.filter((s) => !s.src).length;
          return (
            <span
              className="studio-theme-scope studio-theme-portal"
              data-appearance={studioTheme.appearance}
              data-theme-id={studioTheme.themeId}
              style={studioTheme.contrastStyle}
            >
              {running && progress?.stage === 'imaging' ? (
                <span className="studio-img-header-status">
                  <span className="studio-img-header-status__dot" aria-hidden="true" />
                  <span>
                    {tr('生成中')}{progress.total > 0 ? ` ${progress.done}/${progress.total}` : '…'}
                  </span>
                </span>
              ) : (
                <button
                  type="button"
                  className="studio-img-batch-btn"
                  disabled={running || aiSlots.length === 0}
                  onClick={async () => {
                    if (imageGen.provider === 'off') {
                      message.warning(tr('请先在「设置 → 模型与服务」开启生图通道'));
                      return;
                    }
                    try {
                      await imageCenterHandleRef.current?.flushAllPrompts();
                      await api.studioGenerateImages(undefined, false);
                    } catch (err) {
                      message.error(cleanRpcError(err));
                    }
                  }}
                >
                  <RiSparkling2Line size={13} aria-hidden="true" />
                  <span>{pendingAiCount > 0 ? tr('一键补齐 {0} 张', pendingAiCount) : tr('一键生成待补齐插画')}</span>
                </button>
              )}
            </span>
          );
        })()}
      >
        <div
          className="studio-theme-scope studio-theme-portal"
          data-appearance={studioTheme.appearance}
          data-theme-id={studioTheme.themeId}
          style={studioTheme.contrastStyle}
        >
          <ImageCenterDrawerBody
            ref={imageCenterHandleRef}
            projectId={project?.id ?? ''}
            slots={slots}
            imageGen={imageGen}
            running={running}
            progress={progress}
            isTemplateProject={isTemplateProject}
            wikis={wikis}
            activeWikiId={project?.wikiId ?? null}
            selectedSlotId={selectedBlock?.kind === 'image-slot' ? selectedBlock.slotId ?? null : null}
            pickerZIndex={1005}
            onStop={() => void api.studioStop()}
            onOpenSettings={() => {
              setImagesOpen(false);
              onOpenSettings();
            }}
            onJumpToSlot={(slot) => {
              setImagesOpen(false);
              jumpToSlide(slot.slideIndex, true);
            }}
            onReframeSlot={(slot) => {
              setImagesOpen(false);
              jumpToSlide(slot.slideIndex, true);
              if (reframeTimerRef.current) clearTimeout(reframeTimerRef.current);
              reframeTimerRef.current = setTimeout(() => {
                reframeTimerRef.current = null;
                postToCanvas({ __studioCmd: 'enter-reframe', slotId: slot.slotId });
              }, 120);
            }}
            onMentionAssetInComposer={handleMentionAssetInComposer}
            onAssetDragStateChange={handleLibraryAssetDragStateChange}
          />
        </div>
      </Drawer>

      {/* ── Canvas <image-slot> Asset Library Picker Modal ─────────── */}
      <CanvasSlotAssetPickerModal
        target={slotPickerTarget}
        wikis={wikis}
        activeWikiId={project?.wikiId ?? null}
        onSelect={(asset) => {
          const target = slotPickerTarget;
          setSlotPickerTarget(null);
          if (target && asset) {
            void api
              .studioApplyAssetToSlot(target.slotId, asset.id, project?.id)
              .catch((err) => message.error(cleanRpcError(err)));
          }
        }}
        onClose={() => setSlotPickerTarget(null)}
      />

      {/* ── Sync to Project Protected Edits Modal ─────────────────── */}
      <Modal
        title={tr('同步到项目')}
        centered
        open={syncModalOpen}
        onCancel={() => setSyncModalOpen(false)}
        footer={null}
      >
        <div
          className="studio-modal-stack studio-theme-scope studio-theme-portal"
          data-appearance={studioTheme.appearance}
          data-theme-id={studioTheme.themeId}
          style={studioTheme.contrastStyle}
        >
          <p className="studio-flush">
            {tr('检测到你在项目提词演练中手改过以下')} <strong>{tr('{0} 页', syncPreview?.protectedSlides.length ?? 0)}</strong>
            {uiLocale() === 'en' && ' '}{tr('的提词卡：')}
          </p>
          <div className="studio-chip-row">
            {(syncPreview?.protectedSlides ?? []).map((p) => (
              <Tag key={p.slideNumber}>
                P{p.slideNumber} · {p.title}
              </Tag>
            ))}
          </div>
          <p className="hint">
            {tr('建议保留已精心打磨过的手改口播词，仅更新最新幻灯片画面与其他未手改页讲稿。')}
          </p>
          <div className="studio-actions-end studio-actions-end--spaced">
            <Button onClick={() => setSyncModalOpen(false)}>{tr('取消')}</Button>
            <Button danger onClick={() => confirmSyncWithChoice(false)}>
              {tr('用创作坊讲稿全部覆盖')}
            </Button>
            <Button type="primary" onClick={() => confirmSyncWithChoice(true)}>
              {tr('保留手改讲稿并同步')}
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}

const EMPTY_LIBRARY_ASSETS: readonly AssetSummary[] = [];

function CanvasSlotAssetPickerModal({
  target,
  wikis,
  activeWikiId,
  onSelect,
  onClose,
}: {
  target: { slotId: string; userSource: boolean; label: string; slideLabel?: string } | null;
  wikis: WikiSummary[];
  activeWikiId: string | null;
  onSelect: (asset: AssetSummary) => void;
  onClose: () => void;
}) {
  const assetLib = useOptionalAssetLibraryContext();
  const defaultKind = useMemo(
    () =>
      target
        ? resolveSlotDefaultKind(
            {
              placeholder: target.label,
              slideLabel: target.slideLabel,
              userSource: target.userSource,
            },
            assetLib?.assets ?? EMPTY_LIBRARY_ASSETS,
          )
        : 'all',
    [target, assetLib?.assets],
  );
  return (
    <AssetPickerModal
      open={Boolean(target)}
      mode="single"
      title={tr('从资源库替换配图')}
      subtitle={target?.label ? tr('目标槽位：{0}', target.label) : undefined}
      wikis={wikis}
      activeWikiId={activeWikiId}
      defaultKind={defaultKind}
      onSelect={(picked) => {
        if (picked[0]) onSelect(picked[0]);
      }}
      onClose={onClose}
    />
  );
}
