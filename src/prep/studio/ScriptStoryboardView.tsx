// Dedicated full-stage Tab 3 ("讲稿"): storyboard script view pairing every slide's real 16:9
// PPT thumbnail on the left with its cohesive verbatim script, guidance card, timing controls,
// and inter-slide transition bridges on the right.
import { tr, uiLocale } from '../../../electron/i18n';
import { formatShortcutLabel } from '../../shared/platform';
import { useUiLocale } from '../../shared/useUiLocale';
import {
  RiArrowDownSLine,
  RiArrowLeftSLine,
  RiArrowRightSLine,
  RiArrowUpLine,
  RiChatNewLine,
  RiCheckLine,
  RiCloseLine,
  RiEyeLine,
  RiFileCopyLine,
  RiHistoryLine,
  RiLoader4Line,
  RiPlayLine,
  RiRefreshLine,
  RiSettings3Line,
  RiSlideshowLine,
  RiSparkling2Line,
  RiStickyNoteLine,
  RiStopCircleLine,
  RiVolumeUpLine,
} from '@remixicon/react';
import { App as AntApp, Button, Input, InputNumber, Modal, Popover, Tooltip } from 'antd';
import { forwardRef, memo, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { FocusEvent, KeyboardEvent, MouseEvent as ReactMouseEvent, MutableRefObject, ReactNode } from 'react';
import { clock, displaySpeechUnits, normalizeScriptText, scriptCounts, scriptSize, scriptLength } from '../../../electron/pace';
import { getPlaybookGuidanceLabels } from '../../../electron/studio-playbooks/policies';
import { copyTextToClipboard } from '../../shared/clipboard';
import { FlowClock, FlowNumber } from '../shared/FlowNumber';
import {
  activeSpeakingStyleName,
  resolveActiveCustomStyle,
  TONE_DEFAULT_TRAITS,
  TONE_DESCRIPTIONS,
  TONE_LABELS,
} from '../../../electron/script-style';
import type {
  ScriptStyleSettings,
  SettingsPatch,
  SlideCards,
  SlidePriority,
  SlideScriptRevisionMeta,
  SlideTrim,
  SpeakingTone,
  StudioGenerateScriptsOptions,
  StudioGenerateScriptsResult,
  StudioProgress,
  StudioScriptRewriteAction,
  StudioSlide,
  TtsSettingsView,
} from '../../../electron/types';
import { ScriptTtsPlayerBar } from './ScriptTtsPlayerBar';
import { useScriptTts } from './useScriptTts';
import {
  oneOf,
  PERSIST_KEYS,
  SESSION_KEYS,
  usePersistedState,
  useSessionState,
} from '../statePersist';
import { ScriptRevisionList, type ScriptRevisionDetailLoader } from './ScriptHistoryPanel';
import type { StudioThemeState } from './studioTheme';

type StoryboardViewMode = 'script' | 'guidance';
type StoryboardFilter = 'all' | 'stale' | 'edited' | 'missing';
type GuidanceFieldKey = 'headline' | 'flow' | 'keyFacts' | 'transition';

const STORYBOARD_VIEW_MODES = ['script', 'guidance'] as const satisfies readonly StoryboardViewMode[];
const isStoryboardViewMode = oneOf(STORYBOARD_VIEW_MODES);

const QUICK_REWRITE_ACTIONS: Array<{
  action: Exclude<StudioScriptRewriteAction, 'custom'>;
  label: string;
  deckLabel?: string;
  desc: string;
  deckDesc?: string;
}> = [
  {
    action: 'align',
    get label() { return tr('对齐画布'); },
    get deckLabel() { return tr('重读画面'); },
    get desc() { return tr('对照最新画面校准'); },
    get deckDesc() { return tr('结合本页画面与备注重写'); },
  },
  { action: 'shorten', get label() { return tr('精简 25%'); }, get desc() { return tr('压短本页口播字数'); } },
  { action: 'expand', get label() { return tr('充实论据'); }, get desc() { return tr('补足因果与场景细节'); } },
  { action: 'punchy', get label() { return tr('结论先行'); }, get desc() { return tr('高管干练汇报节奏'); } },
  { action: 'transition', get label() { return tr('打磨过渡'); }, get desc() { return tr('优化下页翻页衔接'); } },
];

const TRIM_PRIORITY_OPTIONS: Array<{ value: SlidePriority; label: string }> = [
  { value: 'must', get label() { return tr('必讲'); } },
  { value: 'normal', get label() { return tr('常规'); } },
  { value: 'optional', get label() { return tr('可略过'); } },
];

const TrimInlineControl = memo(function TrimInlineControl({
  trim,
  disabled,
  onChange,
}: {
  trim: SlideTrim;
  disabled: boolean;
  onChange(next: SlideTrim): void;
}) {
  useUiLocale();
  const [brief, setBrief] = useState(trim.brief);
  const briefRef = useRef(trim.brief);
  briefRef.current = brief;

  useEffect(() => {
    setBrief(trim.brief);
    briefRef.current = trim.brief;
  }, [trim.brief]);

  const commitBrief = useCallback(() => {
    const cleaned = briefRef.current.trim();
    if (cleaned && cleaned !== trim.brief) {
      setBrief(cleaned);
      onChange({ ...trim, brief: cleaned, edited: true });
    } else if (!cleaned) {
      setBrief(trim.brief);
    }
  }, [trim, onChange]);

  return (
    <div className="studio-sb-trim" onClick={(e) => e.stopPropagation()}>
      <div className="studio-sb-trim__seg" role="radiogroup" aria-label={tr('时间紧张时的取舍优先级')}>
        {TRIM_PRIORITY_OPTIONS.map((opt) => {
          const isOn = trim.priority === opt.value;
          return (
            <button
              key={opt.value}
              type="button"
              role="radio"
              aria-checked={isOn}
              disabled={disabled}
              className={`studio-sb-trim__btn is-${opt.value} ${isOn ? 'is-on' : ''}`}
              onClick={() => {
                if (isOn) return;
                const nextBrief = briefRef.current.trim() || trim.brief;
                onChange({ ...trim, priority: opt.value, brief: nextBrief, edited: true });
              }}
            >
              {opt.label}
            </button>
          );
        })}
      </div>
      <label className="studio-sb-trim__brief">
        <span className="studio-sb-trim__brief-label">{tr('一句带过')}</span>
        <input
          type="text"
          value={brief}
          maxLength={60}
          disabled={disabled}
          placeholder={tr('时间紧张时只说这一句…')}
          aria-label={tr('一句话带过版')}
          onChange={(e) => setBrief(e.target.value)}
          onBlur={commitBrief}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === 'Enter') {
              e.preventDefault();
              commitBrief();
              e.currentTarget.blur();
            } else if (e.key === 'Escape') {
              e.preventDefault();
              setBrief(trim.brief);
              e.currentTarget.blur();
            }
          }}
        />
      </label>
    </div>
  );
});

const TONE_SHORT_TAGS: Record<SpeakingTone, string> = {
  get demo() { return tr('售前带看'); },
  get natural() { return tr('自然口语'); },
  get executive() { return tr('结论先行'); },
  get keynote() { return tr('有感染力'); },
  get concise() { return tr('精简留白'); },
};

function roleLabelForSlide(slide: StudioSlide, visiblePos: number, visibleCount: number): string {
  const lid = (slide.layoutId || '').trim().toLowerCase();
  if (lid === 'cover' || visiblePos === 0) return tr('开场白');
  if (lid === 'closing' || visiblePos === visibleCount - 1) return tr('结束语');
  if (lid === 'toc' || /^\s*(目\s*录|contents|agenda|议程|大纲|提纲)/i.test(slide.title)) return tr('目录页');
  if (lid === 'chapter') return tr('章节过渡');
  if (/案例|实践|标杆|客户故事|case\s*stud/i.test(`${slide.title} ${slide.conclusion}`)) return tr('案例页');
  return tr('正文页');
}

function slideThumbUrl(projectId: string, slideIndex: number, deckVersion: number): string {
  return `studio://project/${encodeURIComponent(projectId)}/deck/cover.html?slide=${slideIndex}&v=${deckVersion}`;
}

// Renders normalized script text inside a single pre-wrap flow so read mode and edit mode
// share identical line wrapping & height (0px layout jump), while tagging every token with its
// exact character offset in the raw script so the very first click places the caret accurately.
function renderRichScript(normalizedScript: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const tokenRe = /\*\*[^*\n]+\*\*|[ \t]*\/[ \t]*/g;
  let cursor = 0;
  let key = 0;
  let match: RegExpExecArray | null;

  while ((match = tokenRe.exec(normalizedScript)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (start > cursor) {
      nodes.push(
        <span key={key++} data-raw-start={cursor} data-raw-end={start}>
          {normalizedScript.slice(cursor, start)}
        </span>,
      );
    }
    const tok = match[0];
    if (tok.startsWith('**') && tok.endsWith('**') && tok.length > 4) {
      nodes.push(
        <strong
          key={key++}
          className="studio-sb-stress"
          data-raw-start={start + 2}
          data-raw-end={end - 2}
        >
          {tok.slice(2, -2)}
        </strong>,
      );
    } else {
      nodes.push(
        <span
          key={key++}
          className="studio-sb-pause"
          data-raw-start={start}
          data-raw-end={end}
          data-raw-pause="1"
          aria-hidden="true"
        >
          /
        </span>,
      );
    }
    cursor = end;
  }

  if (cursor < normalizedScript.length) {
    nodes.push(
      <span key={key++} data-raw-start={cursor} data-raw-end={normalizedScript.length}>
        {normalizedScript.slice(cursor)}
      </span>,
    );
  }

  return nodes;
}

function resolveClickCaretOffset(e: ReactMouseEvent<HTMLDivElement>, fallbackLen: number): number {
  const doc = document as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
  };
  let node: Node | null = null;
  let offset = 0;
  if (typeof doc.caretRangeFromPoint === 'function') {
    const range = doc.caretRangeFromPoint(e.clientX, e.clientY);
    if (range) {
      node = range.startContainer;
      offset = range.startOffset;
    }
  } else if (typeof doc.caretPositionFromPoint === 'function') {
    const pos = doc.caretPositionFromPoint(e.clientX, e.clientY);
    if (pos) {
      node = pos.offsetNode;
      offset = pos.offset;
    }
  }
  if (!node || !e.currentTarget.contains(node)) return fallbackLen;

  if (node === e.currentTarget) {
    const children = e.currentTarget.children;
    if (children.length === 0) return fallbackLen;
    const idx = Math.min(children.length - 1, Math.max(0, offset > 0 ? offset - 1 : 0));
    const el = children[idx] as HTMLElement | undefined;
    const rawEnd = el?.dataset.rawEnd !== undefined ? Number(el.dataset.rawEnd) : NaN;
    if (Number.isFinite(rawEnd)) return Math.min(fallbackLen, Math.max(0, rawEnd));
    return fallbackLen;
  }

  let el: HTMLElement | null =
    node.nodeType === Node.ELEMENT_NODE ? (node as HTMLElement) : node.parentElement;
  while (el && el !== e.currentTarget && el.dataset.rawStart === undefined) {
    el = el.parentElement;
  }
  if (el && el.dataset.rawStart !== undefined) {
    if (el.dataset.rawPause === '1' && el.dataset.rawEnd !== undefined) {
      const start = Number(el.dataset.rawStart);
      const end = Number(el.dataset.rawEnd);
      return offset === 0 ? start : end;
    }
    const rawStart = Number(el.dataset.rawStart);
    if (Number.isFinite(rawStart)) {
      return Math.min(fallbackLen, Math.max(0, rawStart + offset));
    }
  }
  return fallbackLen;
}

// Shared bidirectional IntersectionObserver for 16:9 PPT thumbnail iframes so off-screen slides recycle cleanly.
const STORYBOARD_THUMB_MARGIN = '160px 0px';
let sharedStoryboardThumbObserver: IntersectionObserver | null = null;
const storyboardThumbListeners = new Map<Element, (inView: boolean) => void>();

function observeStoryboardThumb(el: Element, cb: (inView: boolean) => void): () => void {
  if (typeof IntersectionObserver === 'undefined') {
    cb(true);
    return () => {};
  }
  if (!sharedStoryboardThumbObserver) {
    sharedStoryboardThumbObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const listener = storyboardThumbListeners.get(entry.target);
          if (listener) listener(entry.isIntersecting);
        }
      },
      { rootMargin: STORYBOARD_THUMB_MARGIN },
    );
  }
  storyboardThumbListeners.set(el, cb);
  sharedStoryboardThumbObserver.observe(el);
  return () => {
    storyboardThumbListeners.delete(el);
    sharedStoryboardThumbObserver?.unobserve(el);
    if (storyboardThumbListeners.size === 0 && sharedStoryboardThumbObserver) {
      sharedStoryboardThumbObserver.disconnect();
      sharedStoryboardThumbObserver = null;
    }
  };
}

// Lazy-mounted & recycled real 16:9 PPT thumbnail iframe using studio://project/:id/deck/cover.html?slide=N
const SlideThumbFrame = memo(function SlideThumbFrame({
  projectId,
  slideIndex,
  deckVersion,
  title,
  chapter,
  keepMounted = false,
}: {
  projectId: string;
  slideIndex: number;
  deckVersion: number;
  title: string;
  chapter: string;
  keepMounted?: boolean;
}) {
  useUiLocale();
  const hostRef = useRef<HTMLDivElement>(null);
  const [inView, setInView] = useState(false);
  const [loaded, setLoaded] = useState(false);

  const src = useMemo(
    () => slideThumbUrl(projectId, slideIndex, deckVersion),
    [projectId, slideIndex, deckVersion],
  );

  const mounted = inView || keepMounted;

  useEffect(() => {
    setLoaded(false);
  }, [src]);

  useEffect(() => {
    if (!mounted) setLoaded(false);
  }, [mounted]);

  useEffect(() => {
    const node = hostRef.current;
    if (!node) return;
    return observeStoryboardThumb(node, setInView);
  }, []);

  return (
    <div ref={hostRef} className="studio-sb-thumb__viewport">
      {(!loaded || !mounted) && (
        <div className="studio-sb-thumb__fallback" aria-hidden="true">
          <span className="studio-sb-thumb__fallback-ch">{chapter || `P${String(slideIndex + 1).padStart(2, '0')}`}</span>
          <strong className="studio-sb-thumb__fallback-title">{title || tr('第 {0} 页', slideIndex + 1)}</strong>
        </div>
      )}
      {mounted && (
        <iframe
          src={src}
          title={tr('第 {0} 页缩略图：{1}', slideIndex + 1, title)}
          className={`studio-sb-thumb__iframe ${loaded ? 'is-loaded' : ''}`}
          sandbox="allow-scripts allow-same-origin"
          loading="lazy"
          tabIndex={-1}
          onLoad={() => setLoaded(true)}
        />
      )}
    </div>
  );
});

export interface StoryboardSlideExtra {
  notes?: string;
  trim?: SlideTrim;
  budgetLocked?: boolean;
  generating?: boolean;
  error?: string;
}

interface ActiveStoryboardDraft {
  slideId: string | null;
  kind: 'script' | 'guidance';
  script: string;
  guidance: SlideCards['guidance'] | null;
}

const EMPTY_SCRIPT_REVISIONS: SlideScriptRevisionMeta[] = [];

interface LiveScriptDraftSnapshot {
  slideId: string | null;
  script: string;
}

interface LiveScriptDraftStore {
  subscribe(listener: () => void): () => void;
  getSnapshot(): LiveScriptDraftSnapshot;
  set(next: LiveScriptDraftSnapshot): void;
}

const EMPTY_LIVE_DRAFT: LiveScriptDraftSnapshot = { slideId: null, script: '' };

function createLiveScriptDraftStore(): LiveScriptDraftStore {
  let snapshot: LiveScriptDraftSnapshot = EMPTY_LIVE_DRAFT;
  const listeners = new Set<() => void>();
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot() {
      return snapshot;
    },
    set(next) {
      if (snapshot.slideId === next.slideId && snapshot.script === next.script) return;
      snapshot = next.slideId === null ? EMPTY_LIVE_DRAFT : next;
      for (const listener of listeners) listener();
    },
  };
}

// Isolated live readout subscribed to the active editing row's script draft so typing updates
// the header duration & word count immediately without re-rendering StoryboardSlideRow siblings.
const StoryboardPaceSummary = memo(function StoryboardPaceSummary({
  slides,
  optimisticCards,
  safeRate,
  baseEstSec,
  baseSize,
  liveDraftStore,
  targetControl,
}: {
  slides: StudioSlide[];
  optimisticCards: Record<string, { cards: SlideCards; prevRef: SlideCards | undefined }>;
  safeRate: number;
  baseEstSec: number;
  baseSize: ReturnType<typeof scriptSize>;
  liveDraftStore: LiveScriptDraftStore;
  targetControl: ReactNode;
}) {
  const locale = useUiLocale();
  const liveDraft = useSyncExternalStore(liveDraftStore.subscribe, liveDraftStore.getSnapshot);

  const { estSec, size } = useMemo(() => {
    if (!liveDraft.slideId) {
      return { estSec: baseEstSec, size: baseSize };
    }
    let sec = 0;
    const scripts: string[] = [];
    for (const s of slides) {
      if (s.skip) continue;
      const effCards = optimisticCards[s.id]?.cards ?? s.cards;
      const raw = s.id === liveDraft.slideId ? liveDraft.script : (effCards?.verbatim.script ?? '');
      const trimmed = raw.trim();
      if (trimmed) {
        scripts.push(trimmed);
        sec += Math.round((scriptLength(trimmed) / safeRate) * 60);
      }
    }
    return {
      estSec: sec,
      size: scriptSize(scriptCounts(scripts.join('\n'))),
    };
  }, [locale, liveDraft, slides, optimisticCards, safeRate, baseEstSec, baseSize]);

  return (
    <div className="studio-sb-pace-summary">
      <strong><FlowClock seconds={estSec} /></strong>
      {targetControl}
      {size.count > 0 && (
        <>
          <span className="studio-sb-sep">·</span>
          <span className="studio-sb-chars"><FlowNumber value={size.count} grouped /> {size.unit}</span>
        </>
      )}
    </div>
  );
});

interface StoryboardSlideRowProps {
  projectId: string;
  deckVersion: number;
  slide: StudioSlide;
  idx: number;
  extra?: StoryboardSlideExtra;
  effCards?: SlideCards;
  hasOptimisticCard: boolean;
  isSelected: boolean;
  isLiveRow: boolean;
  liveBadgeLabel: string;
  role: string;
  safeRate: number;
  hasTiming: boolean;
  isExternalDeck: boolean;
  running: boolean;
  viewMode: StoryboardViewMode;
  studioTheme?: StudioThemeState;
  guidanceLabels: ReturnType<typeof getPlaybookGuidanceLabels>;
  isEditingThis: boolean;
  editingKind: 'script' | 'guidance';
  editSessionGen: number;
  guidanceFocusField: GuidanceFieldKey;
  activeDraftRef: MutableRefObject<ActiveStoryboardDraft>;
  pendingCaretRef: MutableRefObject<{ slideId: string; start: number; end: number } | null>;
  isSavingThis: boolean;
  isSavedFlash: boolean;
  isEditingBudget: boolean;
  isAiPopOpen: boolean;
  isHistoryPopOpen: boolean;
  notesExpanded: boolean;
  ttsStatus: ReturnType<typeof useScriptTts>['status'] | null;
  slideScriptRevs: SlideScriptRevisionMeta[];
  renderSlideThumb?: (
    slideIndex: number,
    opts: { variant: 'row' | 'modal'; active: boolean },
  ) => ReactNode;
  loadRevisionDetail?: ScriptRevisionDetailLoader;
  onRegisterRowEl(slideId: string, el: HTMLDivElement | null): void;
  onRowClick(idx: number, slideId: string): void;
  onOpenPreview(idx: number): void;
  onStartEditScript(slide: StudioSlide, idx: number, opts?: { caretOffset?: number }): void;
  onStartEditGuidance(slide: StudioSlide, idx: number, focusField?: GuidanceFieldKey): void;
  onLiveScriptDraftChange(slideId: string, script: string): void;
  onCommitEdit(slide: StudioSlide, idx: number): Promise<SlideCards | null>;
  onCancelEdit(): void;
  onEditorBlur(e: FocusEvent<HTMLDivElement>, slide: StudioSlide, idx: number): void;
  onJumpEditRelative(slide: StudioSlide, idx: number, dir: 1 | -1): void;
  onStepBudget(idx: number, currentSec: number, delta: number): void;
  onUnlockBudget?(idx: number): Promise<void> | void;
  onSetEditingBudgetSlideId(slideId: string | null): void;
  onDismissStale(idx: number): Promise<void>;
  onToggleTtsSlide(idx: number): void;
  onToggleAiPop(slideId: string, open: boolean): void;
  onToggleHistoryPop(slideId: string, open: boolean): void;
  onRunSlideRewrite(idx: number, action: StudioScriptRewriteAction, instruction?: string): Promise<void>;
  onBringSlideToChat?: (idx: number) => Promise<void>;
  onRestoreRevision(slideId: string, revId: string): Promise<boolean>;
  onEditSlideInCanvas?(idx: number): void;
  onToggleNotes(slideId: string): void;
  onChangeTrim?(idx: number, trim: SlideTrim): Promise<void> | void;
  onRetrySlide?(idx: number): Promise<void> | void;
}

const StoryboardSlideRow = memo(function StoryboardSlideRow({
  projectId,
  deckVersion,
  slide,
  idx,
  extra,
  effCards,
  hasOptimisticCard,
  isSelected,
  isLiveRow,
  liveBadgeLabel,
  role,
  safeRate,
  hasTiming,
  isExternalDeck,
  running,
  viewMode,
  studioTheme,
  guidanceLabels,
  isEditingThis,
  editingKind,
  editSessionGen,
  guidanceFocusField,
  activeDraftRef,
  pendingCaretRef,
  isSavingThis,
  isSavedFlash,
  isEditingBudget,
  isAiPopOpen,
  isHistoryPopOpen,
  notesExpanded,
  ttsStatus,
  slideScriptRevs,
  renderSlideThumb,
  loadRevisionDetail,
  onRegisterRowEl,
  onRowClick,
  onOpenPreview,
  onStartEditScript,
  onStartEditGuidance,
  onLiveScriptDraftChange,
  onCommitEdit,
  onCancelEdit,
  onEditorBlur,
  onJumpEditRelative,
  onStepBudget,
  onUnlockBudget,
  onSetEditingBudgetSlideId,
  onDismissStale,
  onToggleTtsSlide,
  onToggleAiPop,
  onToggleHistoryPop,
  onRunSlideRewrite,
  onBringSlideToChat,
  onRestoreRevision,
  onEditSlideInCanvas,
  onToggleNotes,
  onChangeTrim,
  onRetrySlide,
}: StoryboardSlideRowProps) {
  useUiLocale();
  const isRowGenerating = Boolean(extra?.generating || slide.status === 'generating');
  const rowError = extra?.error ?? (slide.status === 'error' ? slide.error : undefined);
  const notesText = extra?.notes?.trim() ?? '';
  const isEditingScript = isEditingThis && editingKind === 'script';
  const isEditingGuidance = isEditingThis && editingKind === 'guidance';
  const rawScript = normalizeScriptText(effCards?.verbatim.script ?? '');
  const hasScript = Boolean(rawScript);

  // Local editing drafts stay isolated inside this memoized row so typing never re-renders sibling rows or Popovers.
  const [scriptDraftState, setScriptDraftState] = useState<{ gen: number; value: string }>({
    gen: -1,
    value: '',
  });
  const [guidanceDraftState, setGuidanceDraftState] = useState<{
    gen: number;
    value: SlideCards['guidance'] | null;
  }>({ gen: -1, value: null });
  const [customAiPrompt, setCustomAiPrompt] = useState('');
  const scriptTextareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (!isAiPopOpen) setCustomAiPrompt('');
  }, [isAiPopOpen]);

  const scriptDraft = isEditingScript
    ? scriptDraftState.gen === editSessionGen
      ? scriptDraftState.value
      : activeDraftRef.current.slideId === slide.id
        ? activeDraftRef.current.script
        : rawScript
    : '';

  const guidanceDraft = isEditingGuidance
    ? guidanceDraftState.gen === editSessionGen
      ? guidanceDraftState.value
      : activeDraftRef.current.slideId === slide.id
        ? activeDraftRef.current.guidance
        : null
    : null;

  const updateLocalScriptDraft = useCallback(
    (nextValue: string) => {
      setScriptDraftState({ gen: editSessionGen, value: nextValue });
      if (activeDraftRef.current.slideId === slide.id) {
        activeDraftRef.current.script = nextValue;
        onLiveScriptDraftChange(slide.id, nextValue);
      }
    },
    [activeDraftRef, editSessionGen, onLiveScriptDraftChange, slide.id],
  );

  const updateLocalGuidanceDraft = useCallback(
    (nextValue: SlideCards['guidance']) => {
      setGuidanceDraftState({ gen: editSessionGen, value: nextValue });
      if (activeDraftRef.current.slideId === slide.id) {
        activeDraftRef.current.guidance = nextValue;
      }
    },
    [activeDraftRef, editSessionGen, slide.id],
  );

  useLayoutEffect(() => {
    if (!isEditingScript) return;
    const el = scriptTextareaRef.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    const pending = pendingCaretRef.current;
    if (pending && pending.slideId === slide.id) {
      el.setSelectionRange(pending.start, pending.end);
      pendingCaretRef.current = null;
    } else {
      const len = el.value.length;
      el.setSelectionRange(len, len);
    }
  }, [isEditingScript, editSessionGen, slide.id, pendingCaretRef]);

  const insertScriptMarkup = useCallback(
    (kind: 'stress' | 'pause') => {
      const el = scriptTextareaRef.current;
      const cur =
        activeDraftRef.current.slideId === slide.id ? activeDraftRef.current.script : scriptDraft;
      const start = el?.selectionStart ?? cur.length;
      const end = el?.selectionEnd ?? cur.length;
      const before = cur.slice(0, start);
      const selected = cur.slice(start, end);
      const after = cur.slice(end);
      let nextValue: string;
      let nextStart: number;
      let nextEnd: number;
      if (kind === 'stress') {
        if (selected.startsWith('**') && selected.endsWith('**') && selected.length > 4) {
          const unwrapped = selected.slice(2, -2);
          nextValue = `${before}${unwrapped}${after}`;
          nextStart = start;
          nextEnd = start + unwrapped.length;
        } else if (before.endsWith('**') && after.startsWith('**') && selected.length > 0) {
          nextValue = `${before.slice(0, -2)}${selected}${after.slice(2)}`;
          nextStart = start - 2;
          nextEnd = end - 2;
        } else {
          const core = selected || tr('重读词');
          nextValue = `${before}**${core}**${after}`;
          nextStart = start + 2;
          nextEnd = start + 2 + core.length;
        }
      } else {
        const prefix = before.length > 0 && !/\s$/.test(before) ? ' ' : '';
        const suffix = after.length > 0 && !/^\s/.test(after) ? ' ' : '';
        const token = `${prefix}/${suffix}`;
        nextValue = `${before}${token}${after}`;
        nextStart = start + token.length;
        nextEnd = nextStart;
      }
      updateLocalScriptDraft(nextValue);
      requestAnimationFrame(() => {
        const target = scriptTextareaRef.current;
        if (!target) return;
        target.focus({ preventScroll: true });
        target.setSelectionRange(nextStart, nextEnd);
      });
    },
    [activeDraftRef, scriptDraft, slide.id, updateLocalScriptDraft],
  );

  const displayScript = isEditingScript ? scriptDraft : rawScript;
  const counts = scriptCounts(displayScript);
  const size = scriptSize(counts);
  const chars = counts.scriptChars;
  const estSec = chars > 0 ? Math.round((chars / safeRate) * 60) : 0;
  const budgetSec = Math.max(10, Math.round(slide.budgetSec || 60));
  const isOverBudget =
    hasTiming && chars > 0 && estSec - budgetSec > Math.max(6, budgetSec * 0.12);
  const hasOpenRowPop = isAiPopOpen || isHistoryPopOpen;

  const aiPopoverContent = isAiPopOpen ? (
    <div
      className="studio-script-pop studio-script-pop--ai studio-theme-scope studio-theme-portal"
      data-appearance={studioTheme?.appearance}
      data-theme-id={studioTheme?.themeId}
      style={studioTheme?.contrastStyle}
    >
      <div className="studio-script-ai-input">
        <input
          type="text"
          value={customAiPrompt}
          disabled={running}
          placeholder={tr('输入本页改稿要求，回车执行…')}
          onChange={(e) => setCustomAiPrompt(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing && customAiPrompt.trim()) {
              e.preventDefault();
              void onRunSlideRewrite(idx, 'custom', customAiPrompt.trim());
            }
          }}
          autoFocus
        />
        <button
          type="button"
          className="studio-script-ai-input__go"
          disabled={running || !customAiPrompt.trim()}
          aria-label={tr('发送改稿指令')}
          onClick={() => void onRunSlideRewrite(idx, 'custom', customAiPrompt.trim())}
        >
          <RiArrowUpLine size={13} />
        </button>
      </div>
      <div className="studio-script-pop__divider" />
      <div className="studio-script-ai-list" role="menu">
        {QUICK_REWRITE_ACTIONS.map((item) => (
          <button
            key={item.action}
            type="button"
            role="menuitem"
            className="studio-script-ai-item"
            disabled={running}
            onClick={() => void onRunSlideRewrite(idx, item.action)}
          >
            <span>{isExternalDeck && item.deckLabel ? item.deckLabel : item.label}</span>
            <small>{isExternalDeck && item.deckDesc ? item.deckDesc : item.desc}</small>
          </button>
        ))}
      </div>
      {onBringSlideToChat && (
        <>
          <div className="studio-script-pop__divider" />
          <div className="studio-script-ai-list" role="menu">
            <button
              type="button"
              role="menuitem"
              className="studio-script-ai-item"
              onClick={() => void onBringSlideToChat(idx)}
            >
              <span>{tr('@带入讲稿对话细改')}</span>
              <small>{tr('转至右侧讲稿助手多轮打磨')}</small>
            </button>
          </div>
        </>
      )}
    </div>
  ) : null;

  const historyPopoverContent = isHistoryPopOpen ? (
    <div
      className="studio-script-pop studio-script-history-pop studio-theme-scope studio-theme-portal"
      data-appearance={studioTheme?.appearance}
      data-theme-id={studioTheme?.themeId}
      style={studioTheme?.contrastStyle}
    >
      <div className="studio-script-pop__head">
        <strong>{tr('P{0} 讲稿修改历史', String(idx + 1).padStart(2, '0'))}</strong>
        <span>{slideScriptRevs.length > 0 ? tr('共 {0} 版', slideScriptRevs.length) : tr('暂无记录')}</span>
      </div>
      <ScriptRevisionList
        slideId={slide.id}
        revisions={slideScriptRevs}
        currentScript={rawScript}
        speechRate={safeRate}
        running={running}
        compact
        loadRevisionDetail={loadRevisionDetail}
        scopeFooter={
          isExternalDeck
            ? tr('仅恢复本页讲稿与提词卡，不影响原 PPT/PDF 页面')
            : tr('仅恢复本页讲稿与提词卡，不影响 PPT 页面排版')
        }
        onRestore={(revId) => onRestoreRevision(slide.id, revId)}
      />
    </div>
  ) : null;

  const renderGuidanceBlock = () => {
    if (isEditingGuidance && guidanceDraft) {
      const onGuidanceKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
        if (e.nativeEvent.isComposing) return;
        if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
          e.preventDefault();
          void onCommitEdit(slide, idx);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          onCancelEdit();
        }
      };
      return (
        <div
          className="studio-sb-edit-guidance"
          onClick={(e) => e.stopPropagation()}
          onBlur={(e) => onEditorBlur(e, slide, idx)}
          onKeyDown={onGuidanceKeyDown}
        >
          <label className="studio-sb-field">
            <span>{guidanceLabels.headlineLabel}</span>
            <Input
              size="small"
              autoFocus={guidanceFocusField === 'headline'}
              value={guidanceDraft.headline}
              onChange={(e) =>
                updateLocalGuidanceDraft({ ...guidanceDraft, headline: e.target.value })
              }
              placeholder={guidanceLabels.headlinePlaceholder}
            />
          </label>
          <label className="studio-sb-field">
            <span>{guidanceLabels.flowEditLabel}</span>
            <Input.TextArea
              autoSize={{ minRows: 2, maxRows: 8 }}
              autoFocus={guidanceFocusField === 'flow'}
              value={guidanceDraft.flow.join('\n')}
              onChange={(e) =>
                updateLocalGuidanceDraft({
                  ...guidanceDraft,
                  flow: e.target.value.split('\n'),
                })
              }
            />
          </label>
          <label className="studio-sb-field">
            <span>{guidanceLabels.keyFactsEditLabel}</span>
            <Input.TextArea
              autoSize={{ minRows: 2, maxRows: 6 }}
              autoFocus={guidanceFocusField === 'keyFacts'}
              value={guidanceDraft.keyFacts.join('\n')}
              onChange={(e) =>
                updateLocalGuidanceDraft({
                  ...guidanceDraft,
                  keyFacts: e.target.value.split('\n'),
                })
              }
            />
          </label>
          <label className="studio-sb-field">
            <span>{guidanceLabels.transitionLabel}</span>
            <Input
              size="small"
              autoFocus={guidanceFocusField === 'transition'}
              value={guidanceDraft.transition}
              onChange={(e) =>
                updateLocalGuidanceDraft({ ...guidanceDraft, transition: e.target.value })
              }
              placeholder={guidanceLabels.transitionPlaceholder}
            />
          </label>
        </div>
      );
    }

    const g = effCards?.guidance;
    if (isRowGenerating && !g) {
      return (
        <div className="studio-sb-row-generating" aria-label={tr('正在生成本页提词卡')}>
          <span className="studio-sb-row-generating__label">
            <RiLoader4Line size={13} className="studio-spin" />
            <span>{tr('正在结合本页画面生成指导卡…')}</span>
          </span>
          <i style={{ width: '82%' }} />
          <i style={{ width: '64%' }} />
          <i style={{ width: '74%' }} />
        </div>
      );
    }
    if (!g) {
      return (
        <div className="studio-sb-row-empty">
          <p className={rowError ? 'is-error' : ''}>
            {rowError ? tr('生成失败：{0}', rowError) : tr('本页指导卡尚未生成。')}
          </p>
          <div className="studio-sb-row-empty__btns">
            <button
              type="button"
              className="studio-sb-empty-btn"
              onClick={() => onStartEditGuidance(slide, idx, 'headline')}
            >
              {tr('手动填写指导卡')}
            </button>
            {rowError && (
              <button
                type="button"
                className="studio-sb-empty-btn studio-sb-empty-btn--ai"
                disabled={running}
                onClick={() =>
                  void (onRetrySlide ? onRetrySlide(idx) : onRunSlideRewrite(idx, 'align'))
                }
              >
                <RiRefreshLine size={12.5} aria-hidden="true" />
                <span>{tr('重试')}</span>
              </button>
            )}
          </div>
        </div>
      );
    }

    return (
      <div
        className="studio-sb-guidance"
        onClick={(e) => {
          e.stopPropagation();
          if (!running) onStartEditGuidance(slide, idx, 'headline');
        }}
        title={tr('点击直接编辑本页指导卡')}
      >
        <div
          className="studio-sb-guidance__headline"
          role="button"
          tabIndex={running ? -1 : 0}
          aria-label={tr('编辑本页{0}', guidanceLabels.headlineLabel)}
          onClick={(e) => {
            e.stopPropagation();
            if (!running) onStartEditGuidance(slide, idx, 'headline');
          }}
          onKeyDown={(e) => {
            if (running || e.nativeEvent.isComposing) return;
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              e.stopPropagation();
              onStartEditGuidance(slide, idx, 'headline');
            }
          }}
        >
          <span className="studio-sb-guidance__label">{guidanceLabels.headlineLabel}</span>
          <strong>{g.headline || slide.conclusion || slide.title}</strong>
        </div>
        <div className="studio-sb-guidance__grid">
          <div
            className="studio-sb-guidance__box"
            role="button"
            tabIndex={running ? -1 : 0}
            aria-label={tr('编辑本页{0}', guidanceLabels.flowLabel)}
            onClick={(e) => {
              e.stopPropagation();
              if (!running) onStartEditGuidance(slide, idx, 'flow');
            }}
            onKeyDown={(e) => {
              if (running || e.nativeEvent.isComposing) return;
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                e.stopPropagation();
                onStartEditGuidance(slide, idx, 'flow');
              }
            }}
          >
            <span className="studio-sb-guidance__label">{guidanceLabels.flowLabel}</span>
            {g.flow.length > 0 ? (
              <ol>
                {g.flow.map((f, i) => (
                  <li key={i}>{f}</li>
                ))}
              </ol>
            ) : (
              <span className="studio-sb-muted">{tr('（未填写）')}</span>
            )}
          </div>
          <div
            className="studio-sb-guidance__box"
            role="button"
            tabIndex={running ? -1 : 0}
            aria-label={tr('编辑本页{0}', guidanceLabels.keyFactsLabel)}
            onClick={(e) => {
              e.stopPropagation();
              if (!running) onStartEditGuidance(slide, idx, 'keyFacts');
            }}
            onKeyDown={(e) => {
              if (running || e.nativeEvent.isComposing) return;
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                e.stopPropagation();
                onStartEditGuidance(slide, idx, 'keyFacts');
              }
            }}
          >
            <span className="studio-sb-guidance__label">{guidanceLabels.keyFactsLabel}</span>
            {g.keyFacts.length > 0 ? (
              <div className="studio-sb-facts">
                {g.keyFacts.map((k, i) => (
                  <span key={i} className="studio-sb-fact-chip">
                    {k}
                  </span>
                ))}
              </div>
            ) : (
              <span className="studio-sb-muted">{guidanceLabels.keyFactsEmpty}</span>
            )}
          </div>
        </div>
        {g.transition && (
          <div
            className="studio-sb-guidance__box"
            role="button"
            tabIndex={running ? -1 : 0}
            aria-label={tr('编辑本页{0}', guidanceLabels.transitionLabel)}
            onClick={(e) => {
              e.stopPropagation();
              if (!running) onStartEditGuidance(slide, idx, 'transition');
            }}
            onKeyDown={(e) => {
              if (running || e.nativeEvent.isComposing) return;
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                e.stopPropagation();
                onStartEditGuidance(slide, idx, 'transition');
              }
            }}
          >
            <span className="studio-sb-guidance__label">{guidanceLabels.transitionLabel}</span>
            <span>{g.transition}</span>
          </div>
        )}
      </div>
    );
  };

  const renderScriptBlock = () => {
    if (isEditingScript) {
      return (
        <div
          className="studio-sb-edit-inline"
          onClick={(e) => e.stopPropagation()}
          onBlur={(e) => onEditorBlur(e, slide, idx)}
        >
          <div
            className="studio-sb-autogrow"
            data-replicated-value={`${scriptDraft}\u200b`}
          >
            <textarea
              ref={scriptTextareaRef}
              className="studio-sb-textarea"
              rows={1}
              spellCheck={false}
              value={scriptDraft}
              placeholder={tr('输入本页口播逐字稿（按气口换行，{0} 加重读，Alt+/ 插停顿，Tab 切下一页）…', formatShortcutLabel('⌘B'))}
              onChange={(e) => updateLocalScriptDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'b') {
                  e.preventDefault();
                  insertScriptMarkup('stress');
                } else if ((e.altKey || e.metaKey || e.ctrlKey) && e.key === '/') {
                  e.preventDefault();
                  insertScriptMarkup('pause');
                } else if (e.key === 'Tab') {
                  e.preventDefault();
                  onJumpEditRelative(slide, idx, e.shiftKey ? -1 : 1);
                } else if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                  e.preventDefault();
                  void onCommitEdit(slide, idx);
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  onCancelEdit();
                }
              }}
            />
          </div>
        </div>
      );
    }

    if (isRowGenerating && !hasScript) {
      return (
        <div className="studio-sb-row-generating" aria-label={tr('正在生成本页口播稿')}>
          <span className="studio-sb-row-generating__label">
            <RiLoader4Line size={13} className="studio-spin" />
            <span>{tr('正在结合本页画面与备注生成口播稿…')}</span>
          </span>
          <i style={{ width: '88%' }} />
          <i style={{ width: '72%' }} />
          <i style={{ width: '79%' }} />
          <i style={{ width: '56%' }} />
        </div>
      );
    }

    if (!hasScript) {
      return (
        <div className="studio-sb-row-empty" onClick={(e) => e.stopPropagation()}>
          <p className={rowError ? 'is-error' : ''}>
            {rowError
              ? tr('生成失败：{0}', rowError)
              : tr('本页口播稿尚未生成，可点顶部一键生成全篇，或单独处理本页。')}
          </p>
          <div className="studio-sb-row-empty__btns">
            <button
              type="button"
              className="studio-sb-empty-btn"
              disabled={running}
              onClick={() => onStartEditScript(slide, idx)}
            >
              {tr('手动填写本页口播')}
            </button>
            <button
              type="button"
              className="studio-sb-empty-btn studio-sb-empty-btn--ai"
              disabled={running}
              onClick={() =>
                void (rowError && onRetrySlide ? onRetrySlide(idx) : onRunSlideRewrite(idx, 'align'))
              }
            >
              {rowError ? (
                <RiRefreshLine size={12.5} aria-hidden="true" />
              ) : (
                <RiSparkling2Line size={12.5} aria-hidden="true" />
              )}
              <span>{rowError ? tr('重试生成') : tr('仅生成此页')}</span>
            </button>
          </div>
        </div>
      );
    }

    return (
      <>
        <div
          className={`studio-sb-script-read ${isRowGenerating ? 'is-regenerating' : ''}`}
          role="button"
          tabIndex={running || isRowGenerating ? -1 : 0}
          aria-label={tr('编辑本页口播逐字稿')}
          onClick={(e) => {
            e.stopPropagation();
            if (running || isRowGenerating) return;
            // Preserve text selection if user dragged to copy a phrase
            if (window.getSelection()?.toString()) return;
            const caretOffset = resolveClickCaretOffset(e, rawScript.length);
            onStartEditScript(slide, idx, { caretOffset });
          }}
          onKeyDown={(e) => {
            if (running || isRowGenerating || e.nativeEvent.isComposing) return;
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              e.stopPropagation();
              onStartEditScript(slide, idx);
            }
          }}
          title={isRowGenerating ? tr('正在重新生成本页讲稿…') : tr('点击任意位置直接编辑')}
        >
          {renderRichScript(rawScript)}
        </div>
        {isRowGenerating && (
          <div className="studio-sb-row-state-hint">
            <RiLoader4Line size={12} className="studio-spin" />
            <span>{tr('正在重新生成，完成后自动替换…')}</span>
          </div>
        )}
        {!isRowGenerating && rowError && (
          <div className="studio-sb-row-state-hint is-error" onClick={(e) => e.stopPropagation()}>
            <span>{tr('重新生成失败：{0}', rowError)}</span>
            <button
              type="button"
              className="studio-sb-stale-inline__act"
              disabled={running}
              onClick={() =>
                void (onRetrySlide ? onRetrySlide(idx) : onRunSlideRewrite(idx, 'align'))
              }
            >
              {tr('重试')}
            </button>
          </div>
        )}
      </>
    );
  };

  return (
    <div
      className="studio-sb-item-wrap"
      ref={(el) => onRegisterRowEl(slide.id, el)}
    >
      <article
        className={[
          'studio-sb-row',
          isSelected ? 'is-selected' : '',
          isEditingThis ? 'is-editing' : '',
          hasOpenRowPop ? 'has-open-pop' : '',
          ttsStatus !== null ? 'is-tts-active' : '',
          slide.skip ? 'is-skipped' : '',
        ]
          .filter(Boolean)
          .join(' ')}
        onClick={() => onRowClick(idx, slide.id)}
      >
        {/* Left Column: Clean 16:9 PPT Thumbnail (Zero Overlay Pills) + Minimal Caption */}
        <div className="studio-sb-thumb-col">
          <div
            className="studio-sb-thumb"
            role="button"
            tabIndex={0}
            title={tr('点击放大核对本页 PPT 画面')}
            onClick={(e) => {
              e.stopPropagation();
              onOpenPreview(idx);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onOpenPreview(idx);
              }
            }}
          >
            {renderSlideThumb ? (
              renderSlideThumb(idx, { variant: 'row', active: isSelected })
            ) : (
              <SlideThumbFrame
                projectId={projectId}
                slideIndex={idx}
                deckVersion={deckVersion}
                title={slide.title}
                chapter={slide.chapter}
                keepMounted={isSelected}
              />
            )}
            <div className="studio-sb-thumb__hover">
              <span>
                <RiEyeLine size={12} />
                {tr('放大核对')}
              </span>
            </div>
          </div>

          <div className="studio-sb-thumb__caption">
            <div className="studio-sb-thumb__id-row">
              <span className="studio-sb-thumb__num-text">
                P{String(idx + 1).padStart(2, '0')}
              </span>
              <span className="studio-sb-sep">·</span>
              <span className="studio-sb-thumb__role-text">{role}</span>
              {isLiveRow && (
                <span className="studio-sb-live-badge" title={liveBadgeLabel}>
                  {liveBadgeLabel}
                </span>
              )}
            </div>
            <div className="studio-sb-thumb__title" title={slide.title}>
              {slide.title || tr('第 {0} 页', idx + 1)}
            </div>
          </div>
        </div>

        {/* Right Column: Whisper Meta Line + Progressive Ghost Actions + Direct Script Prose */}
        <div className="studio-sb-body-col">
          <div className="studio-sb-meta-bar" onClick={(e) => e.stopPropagation()}>
            <div className="studio-sb-meta-bar__left">
              {slide.skip ? (
                <span className="studio-sb-muted-tag">{tr('已跳过放映')}</span>
              ) : (
                <>
                  {hasScript || isEditingScript ? (
                    <>
                      <span className="studio-sb-len">
                        {isEditingScript ? <FlowNumber value={size.count} /> : size.count} {size.unit}
                      </span>
                      <span className="studio-sb-sep">·</span>
                      <span className={`studio-sb-len ${isOverBudget ? 'is-over' : ''}`}>
                        {tr('约')} {isEditingScript ? <FlowClock seconds={estSec} /> : clock(estSec)}
                      </span>
                      {hasTiming && <span className="studio-sb-sep">/</span>}
                    </>
                  ) : isRowGenerating ? (
                    <span className="studio-sb-row-gen-tag">
                      <RiLoader4Line size={11} className="studio-spin" />
                      <span>{tr('正在生成…')}</span>
                    </span>
                  ) : (
                    <span className="studio-sb-muted-tag">
                      {tr('待生成')}{hasTiming ? ' ·' : ''}
                    </span>
                  )}

                  {hasTiming &&
                    (isEditingBudget ? (
                      <span className="studio-sb-budget-inline">
                        <button
                          type="button"
                          disabled={running || budgetSec <= 10}
                          onClick={() => onStepBudget(idx, budgetSec, -5)}
                          aria-label={tr('减少 5 秒预算')}
                        >
                          −
                        </button>
                        <span className={isOverBudget ? 'is-over' : ''}>{budgetSec}s</span>
                        <button
                          type="button"
                          disabled={running || budgetSec >= 600}
                          onClick={() => onStepBudget(idx, budgetSec, 5)}
                          aria-label={tr('增加 5 秒预算')}
                        >
                          +
                        </button>
                        {extra?.budgetLocked && onUnlockBudget && (
                          <Tooltip title={tr('取消手调锁定，交回自动分配')}>
                            <button
                              type="button"
                              className="studio-sb-budget-inline__unlock"
                              disabled={running}
                              onClick={() => {
                                onSetEditingBudgetSlideId(null);
                                void onUnlockBudget(idx);
                              }}
                            >
                              {tr('自动')}
                            </button>
                          </Tooltip>
                        )}
                        <button
                          type="button"
                          className="studio-sb-budget-inline__done"
                          onClick={() => onSetEditingBudgetSlideId(null)}
                        >
                          {tr('好')}
                        </button>
                      </span>
                    ) : (
                      <>
                        <button
                          type="button"
                          className={`studio-sb-budget-trigger ${isOverBudget ? 'is-over' : ''} ${extra?.budgetLocked ? 'is-locked' : ''}`}
                          disabled={running}
                          title={
                            extra?.budgetLocked
                              ? tr('此页时长为手调锁定，点击调整预算')
                              : tr('点击调整本页讲演时长预算')
                          }
                          onClick={() => onSetEditingBudgetSlideId(slide.id)}
                        >
                          {tr('预算 {0}s', budgetSec)}
                        </button>
                        {extra?.budgetLocked && onUnlockBudget && (
                          <Tooltip title={tr('此页时长已手调锁定，点击交回自动分配')}>
                            <button
                              type="button"
                              className="studio-sb-lock-chip"
                              disabled={running}
                              onClick={() => void onUnlockBudget(idx)}
                            >
                              {tr('手调')}
                            </button>
                          </Tooltip>
                        )}
                      </>
                    ))}

                  {extra?.trim && extra.trim.priority !== 'normal' && (
                    <span
                      className={`studio-sb-trim-pill is-${extra.trim.priority}`}
                      title={
                        extra.trim.priority === 'must'
                          ? tr('必讲页：时间紧张时优先保留')
                          : tr('可略过页：时间紧张时可一句带过')
                      }
                    >
                      {extra.trim.priority === 'must' ? tr('必讲') : tr('可略过')}
                    </span>
                  )}

                  {!isEditingThis && slide.cardsStale && hasScript ? (
                    <span className="studio-sb-stale-inline">
                      <i className="studio-sb-dot-warn" aria-hidden="true" />
                      <span>{tr('画布已改')}</span>
                      <button
                        type="button"
                        className="studio-sb-stale-inline__act"
                        disabled={running}
                        onClick={() => void onRunSlideRewrite(idx, 'align')}
                      >
                        {tr('对齐')}
                      </button>
                      <Tooltip title={tr('忽略不同步提示')}>
                        <button
                          type="button"
                          className="studio-sb-stale-inline__close"
                          disabled={running}
                          onClick={() => void onDismissStale(idx)}
                          aria-label={tr('忽略提示')}
                        >
                          <RiCloseLine size={12} />
                        </button>
                      </Tooltip>
                    </span>
                  ) : !isEditingThis && (slide.cardsEdited || hasOptimisticCard) && hasScript ? (
                    <span className="studio-sb-muted-tag">{tr('· 已手改')}</span>
                  ) : null}

                  {isSavingThis ? (
                    <span className="studio-sb-save-whisper is-saving">{tr('保存中…')}</span>
                  ) : isSavedFlash ? (
                    <span className="studio-sb-save-whisper is-saved">
                      <RiCheckLine size={11} />
                      {tr('已保存')}
                    </span>
                  ) : null}
                </>
              )}
            </div>

            {!slide.skip && (
              isEditingScript ? (
                <div
                  className="studio-sb-edit-tools"
                  onMouseDown={(e) => e.preventDefault()}
                >
                  <Tooltip title={tr('选中词设为提词器重读高亮（{0}）', formatShortcutLabel('⌘B'))}>
                    <button
                      type="button"
                      className="studio-sb-fmt-btn"
                      onClick={() => insertScriptMarkup('stress')}
                    >
                      {tr('**重读**')}
                    </button>
                  </Tooltip>
                  <Tooltip title={tr('光标处插入句中气口停顿（Alt+/）')}>
                    <button
                      type="button"
                      className="studio-sb-fmt-btn"
                      onClick={() => insertScriptMarkup('pause')}
                    >
                      {tr('/ 停顿')}
                    </button>
                  </Tooltip>
                  <span className="studio-sb-edit-bar__sep" aria-hidden="true" />
                  <Tooltip title={tr('完成保存（{0} 或失焦，Esc 放弃）', formatShortcutLabel('⌘↩'))}>
                    <button
                      type="button"
                      className="studio-sb-fmt-btn studio-sb-fmt-btn--done"
                      onClick={() => void onCommitEdit(slide, idx)}
                    >
                      <RiCheckLine size={12} />
                      {tr('完成')}
                    </button>
                  </Tooltip>
                </div>
              ) : isEditingGuidance ? (
                <div
                  className="studio-sb-edit-tools"
                  onMouseDown={(e) => e.preventDefault()}
                >
                  <span className="studio-sb-edit-hint">{tr('Esc 放弃')}</span>
                  <button
                    type="button"
                    className="studio-sb-fmt-btn studio-sb-fmt-btn--done"
                    onClick={() => void onCommitEdit(slide, idx)}
                  >
                    <RiCheckLine size={12} />
                    {tr('完成')}
                  </button>
                </div>
              ) : (
                <div className="studio-sb-row-actions">
                  {hasScript && (
                    <Tooltip
                      title={
                        ttsStatus === 'playing'
                          ? tr('停止本页语音试听')
                          : ttsStatus === 'loading'
                            ? tr('正在合成语音，点击取消')
                            : ttsStatus === 'paused'
                              ? tr('继续播放本页语音试听')
                              : tr('朗读本页口播稿，听通顺程度')
                      }
                    >
                      <button
                        type="button"
                        className={`studio-sb-ghost-btn ${ttsStatus !== null ? 'is-active' : ''}`}
                        aria-label={
                          ttsStatus === 'playing'
                            ? tr('停止本页试听')
                            : tr('试听本页口播稿')
                        }
                        onClick={(e) => {
                          e.stopPropagation();
                          onToggleTtsSlide(idx);
                        }}
                      >
                        {ttsStatus === 'loading' ? (
                          <>
                            <RiLoader4Line size={13} className="spin" />
                            <span>{tr('合成中')}</span>
                          </>
                        ) : ttsStatus === 'playing' ? (
                          <>
                            <RiStopCircleLine size={13} />
                            <span>{tr('停止')}</span>
                          </>
                        ) : ttsStatus === 'paused' ? (
                          <>
                            <RiPlayLine size={13} />
                            <span>{tr('继续')}</span>
                          </>
                        ) : (
                          <>
                            <RiVolumeUpLine size={13} />
                            <span>{tr('试听')}</span>
                          </>
                        )}
                      </button>
                    </Tooltip>
                  )}

                  <Popover
                    open={isAiPopOpen}
                    onOpenChange={(open) => onToggleAiPop(slide.id, open)}
                    trigger="click"
                    placement="bottomRight"
                    arrow={false}
                    content={aiPopoverContent}
                  >
                    <button
                      type="button"
                      className={`studio-sb-ghost-btn ${isAiPopOpen ? 'is-active' : ''}`}
                      disabled={running}
                      title={tr('AI 快捷改写本页讲稿')}
                    >
                      <RiSparkling2Line size={13} />
                      <span>{tr('改稿')}</span>
                    </button>
                  </Popover>

                  {onBringSlideToChat && (
                    <Tooltip title={tr('将本页带入右侧「讲稿助手」对话细改')}>
                      <button
                        type="button"
                        className="studio-sb-ghost-btn"
                        aria-label={tr('将本页带入讲稿对话')}
                        onClick={() => void onBringSlideToChat(idx)}
                      >
                        <RiChatNewLine size={13} />
                        <span>{tr('@对话')}</span>
                      </button>
                    </Tooltip>
                  )}

                  <Popover
                    open={isHistoryPopOpen}
                    onOpenChange={(open) => onToggleHistoryPop(slide.id, open)}
                    trigger="click"
                    placement="bottomRight"
                    arrow={false}
                    content={historyPopoverContent}
                  >
                    <button
                      type="button"
                      className={`studio-sb-ghost-btn ${isHistoryPopOpen ? 'is-active' : ''}`}
                      title={
                        slideScriptRevs.length > 0
                          ? tr('查看本页讲稿的 {0} 条历史修订记录', slideScriptRevs.length)
                          : tr('查看本页讲稿修改历史')
                      }
                    >
                      <RiHistoryLine size={13} />
                      {slideScriptRevs.length > 0 && (
                        <span className="studio-sb-ghost-btn__num">{slideScriptRevs.length}</span>
                      )}
                    </button>
                  </Popover>

                  {onEditSlideInCanvas && (
                    <Tooltip title={tr('去「页面」画布编辑此页')}>
                      <button
                        type="button"
                        className="studio-sb-ghost-btn studio-sb-ghost-btn--icon"
                        aria-label={tr('去页面画布编辑此页')}
                        onClick={() => onEditSlideInCanvas(idx)}
                      >
                        <RiSlideshowLine size={13} />
                      </button>
                    </Tooltip>
                  )}
                </div>
              )
            )}
          </div>

          {viewMode === 'guidance' ? renderGuidanceBlock() : renderScriptBlock()}

          {/* Optional collapsible quiet PPT Speaker Notes */}
          {notesText && (
            <div
              className={`studio-sb-notes ${notesExpanded ? 'is-open' : ''}`}
              onClick={(e) => e.stopPropagation()}
            >
              <button
                type="button"
                className="studio-sb-notes__head"
                aria-expanded={notesExpanded}
                onClick={() => onToggleNotes(slide.id)}
              >
                <RiArrowRightSLine size={13} className="studio-sb-notes__chev" />
                <RiStickyNoteLine size={12} className="studio-sb-notes__ico" />
                <span className="studio-sb-notes__label">{tr('PPT 备注')}</span>
                {!notesExpanded && (
                  <span className="studio-sb-notes__preview">
                    {notesText.replace(/\s+/g, ' ')}
                  </span>
                )}
              </button>
              {notesExpanded && <div className="studio-sb-notes__body">{notesText}</div>}
            </div>
          )}

          {/* Optional compact inline Trim priority & one-liner control */}
          {extra?.trim && !slide.skip && onChangeTrim && (
            <TrimInlineControl
              trim={extra.trim}
              disabled={running}
              onChange={(nextTrim) => void onChangeTrim(idx, nextTrim)}
            />
          )}
        </div>
      </article>
    </div>
  );
});

export interface ScriptStoryboardViewProps {
  projectId: string;
  projectTitle: string;
  playbookId?: import('../../../electron/types').DeckPlaybookId;
  deliveryMode?: import('../../../electron/types').DeckDeliveryMode;
  deckVersion: number;
  slides: StudioSlide[];
  activeIndex: number;
  talkSec: number;
  hasTiming?: boolean;
  speechRate: number;
  speakingTone: SpeakingTone;
  scriptStyle?: ScriptStyleSettings;
  ttsSettings?: TtsSettingsView;
  inShow?: boolean;
  running: boolean;
  progress?: StudioProgress | null;
  studioTheme?: StudioThemeState;
  scriptRevisions?: Record<string, SlideScriptRevisionMeta[]>;
  sourceKind?: 'studio' | 'deck';
  hideTargetDuration?: boolean;
  filterSessionPrefix?: string;
  driftBanner?: ReactNode;
  liveSlideIndex?: number | null;
  liveBadgeLabel?: string;
  slideExtras?: ReadonlyArray<StoryboardSlideExtra | undefined>;
  renderSlideThumb?: (
    slideIndex: number,
    opts: { variant: 'row' | 'modal'; active: boolean },
  ) => ReactNode;
  loadRevisionDetail?: ScriptRevisionDetailLoader;
  onSelectSlide(idx: number): void;
  onEditSlideInCanvas?(idx: number): void;
  onBringSlideToChat?(idx: number, freshScript?: string): void;
  onOpenStyleSettings(): void;
  onOpenTtsSettings?(): void;
  onChangeSpeakingStyle(patch: SettingsPatch): Promise<void>;
  onSaveCards(idx: number, cards: SlideCards, opts?: { silent?: boolean }): Promise<boolean>;
  onDismissStale(idx: number): Promise<void>;
  onUpdateBudget(idx: number, budgetSec: number): Promise<void>;
  onUnlockBudget?(idx: number): Promise<void> | void;
  onChangeTrim?(idx: number, trim: SlideTrim): Promise<void> | void;
  onRetrySlide?(idx: number): Promise<void> | void;
  onEditingChange?(editing: boolean): void;
  onRewriteSlideCards(
    idx: number,
    action: StudioScriptRewriteAction,
    customInstruction?: string,
  ): Promise<boolean>;
  onRestoreScriptRevision(slideId: string, revId: string): Promise<boolean>;
  onRebalanceScripts(talkSec: number, rewriteStaleScripts: boolean): Promise<void>;
  onGenerateDeckScripts(opts?: StudioGenerateScriptsOptions): Promise<StudioGenerateScriptsResult>;
}

export interface ScriptStoryboardHandle {
  flushDirtyScripts(): Promise<void>;
}

export const ScriptStoryboardView = memo(
  forwardRef<ScriptStoryboardHandle, ScriptStoryboardViewProps>(function ScriptStoryboardView(
    {
      projectId,
      projectTitle,
      playbookId,
      deliveryMode,
      deckVersion,
      slides,
      activeIndex,
      talkSec,
      hasTiming = true,
      speechRate,
      speakingTone,
      scriptStyle,
      ttsSettings,
      inShow = false,
      running,
      progress,
      studioTheme,
      scriptRevisions,
      sourceKind = 'studio',
      hideTargetDuration = false,
      filterSessionPrefix,
      driftBanner,
      liveSlideIndex = null,
      liveBadgeLabel = tr('正在放映'),
      slideExtras,
      renderSlideThumb,
      loadRevisionDetail,
      onSelectSlide,
      onEditSlideInCanvas,
      onBringSlideToChat,
      onOpenStyleSettings,
      onOpenTtsSettings,
      onChangeSpeakingStyle,
      onSaveCards,
      onDismissStale,
      onUpdateBudget,
      onUnlockBudget,
      onChangeTrim,
      onRetrySlide,
      onEditingChange,
      onRewriteSlideCards,
      onRestoreScriptRevision,
      onRebalanceScripts,
      onGenerateDeckScripts,
    },
    ref,
  ) {
    useUiLocale();
  const { message, modal } = AntApp.useApp();
  const isExternalDeck = sourceKind === 'deck';
  const guidanceLabels = useMemo(
    () => getPlaybookGuidanceLabels(playbookId, deliveryMode),
    [playbookId, deliveryMode],
  );

  const [viewMode, setViewMode] = usePersistedState<StoryboardViewMode>(
    PERSIST_KEYS.studioStoryboardViewMode,
    'script',
    { validate: isStoryboardViewMode },
  );
  const [filter, setFilter] = useSessionState<StoryboardFilter>(
    `${filterSessionPrefix ?? SESSION_KEYS.studioProjectUiPrefix}:${projectId}:storyboardFilter`,
    'all',
  );
  const [talkMinDraft, setTalkMinDraft] = useState(() => Math.max(1, Math.round((talkSec || 900) / 60)));
  const [talkMinDirty, setTalkMinDirty] = useState(false);
  const [targetPopOpen, setTargetPopOpen] = useState(false);
  const [stylePopOpen, setStylePopOpen] = useState(false);

  // Per-row inline editing coordination (local drafts live inside memoized StoryboardSlideRow)
  const [editingSlideId, setEditingSlideId] = useState<string | null>(null);
  const [editingKind, setEditingKind] = useState<'script' | 'guidance'>('script');
  const [editSessionGen, setEditSessionGen] = useState(0);
  const [guidanceFocusField, setGuidanceFocusField] = useState<GuidanceFieldKey>('headline');
  const [savingSlideId, setSavingSlideId] = useState<string | null>(null);
  const [savedFlashSlideId, setSavedFlashSlideId] = useState<string | null>(null);
  const [optimisticCards, setOptimisticCards] = useState<
    Record<string, { cards: SlideCards; prevRef: SlideCards | undefined }>
  >({});
  const [editingBudgetSlideId, setEditingBudgetSlideId] = useState<string | null>(null);

  // Per-row AI & history popover state
  const [openAiSlideId, setOpenAiSlideId] = useState<string | null>(null);
  const [openHistorySlideId, setOpenHistorySlideId] = useState<string | null>(null);
  const rowRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const prevActiveIndexRef = useRef<number>(activeIndex);
  const savedFlashTimerRef = useRef<number | null>(null);
  const optimisticClearTimersRef = useRef<Map<string, number>>(new Map());
  const pendingCaretRef = useRef<{ slideId: string; start: number; end: number } | null>(null);
  const activeDraftRef = useRef<ActiveStoryboardDraft>({
    slideId: null,
    kind: 'script',
    script: '',
    guidance: null,
  });
  const liveDraftStoreRef = useRef<LiveScriptDraftStore | null>(null);
  if (!liveDraftStoreRef.current) {
    liveDraftStoreRef.current = createLiveScriptDraftStore();
  }
  const liveDraftStore = liveDraftStoreRef.current;
  const handleLiveScriptDraftChange = useCallback(
    (slideId: string, script: string) => {
      liveDraftStore.set({ slideId, script });
    },
    [liveDraftStore],
  );

  const playableTtsSlides = useMemo(
    () =>
      slides.map((s, idx) => {
        const effCards = optimisticCards[s.id]?.cards ?? s.cards;
        const script = effCards?.verbatim.script || '';
        return {
          id: s.id,
          index: idx,
          title: s.title || tr('第 {0} 页', idx + 1),
          script: s.skip ? '' : script,
        };
      }),
    [uiLocale(), optimisticCards, slides],
  );

  const jumpToSlideRow = useCallback(
    (idx: number) => {
      onSelectSlide(idx);
      const target = slides[idx];
      if (!target) return;
      const el = rowRefs.current.get(target.id);
      el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    },
    [onSelectSlide, slides],
  );

  const tts = useScriptTts({
    projectId,
    slides: playableTtsSlides,
    ttsSettings,
    inShow,
    onFocusSlide: jumpToSlideRow,
    onOpenTtsSettings,
  });
  const ttsRef = useRef(tts);
  ttsRef.current = tts;

  // Enlarged slide preview modal & collapsible per-slide PPT notes
  const [previewIdx, setPreviewIdx] = useState<number | null>(null);
  const [expandedNotesIds, setExpandedNotesIds] = useState<Record<string, boolean>>({});

  // Last narrative arc returned during this session
  const [narrativeArc, setNarrativeArc] = useState<string>('');

  const onEditingChangeRef = useRef(onEditingChange);
  onEditingChangeRef.current = onEditingChange;
  useEffect(() => {
    onEditingChangeRef.current?.(editingSlideId !== null);
  }, [editingSlideId]);
  useEffect(
    () => () => {
      onEditingChangeRef.current?.(false);
    },
    [],
  );

  useEffect(() => {
    setTalkMinDraft(Math.max(1, Math.round((talkSec || 900) / 60)));
    setTalkMinDirty(false);
  }, [talkSec]);

  // Reset local transient state on project switch
  useEffect(() => {
    for (const timer of optimisticClearTimersRef.current.values()) {
      window.clearTimeout(timer);
    }
    optimisticClearTimersRef.current.clear();
    liveDraftStore.set(EMPTY_LIVE_DRAFT);
    setEditingSlideId(null);
    setEditingBudgetSlideId(null);
    setOpenAiSlideId(null);
    setOpenHistorySlideId(null);
    setTargetPopOpen(false);
    setPreviewIdx(null);
    setExpandedNotesIds({});
    setNarrativeArc('');
    setTalkMinDirty(false);
    setOptimisticCards({});
    setSavedFlashSlideId(null);
  }, [projectId]);

  // Keyboard ← / → stepping while the enlarged slide preview modal is open
  useEffect(() => {
    if (previewIdx === null || slides.length <= 1) return;
    const onModalKey = (e: globalThis.KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target instanceof Element ? e.target : null;
      if (target?.closest('input, textarea, [contenteditable]')) return;
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        e.stopPropagation();
        const delta = e.key === 'ArrowRight' ? 1 : -1;
        setPreviewIdx((cur) => {
          if (cur === null) return null;
          const next = Math.max(0, Math.min(slides.length - 1, cur + delta));
          if (next !== cur) onSelectSlide(next);
          return next;
        });
      }
    };
    window.addEventListener('keydown', onModalKey, true);
    return () => window.removeEventListener('keydown', onModalKey, true);
  }, [previewIdx !== null, slides.length, onSelectSlide]);

  // Reconcile optimistic cards once the persisted slide update arrives from main process
  useEffect(() => {
    setOptimisticCards((prev) => {
      const keys = Object.keys(prev);
      if (keys.length === 0) return prev;
      let changed = false;
      const next = { ...prev };
      for (const slideId of keys) {
        const slide = slides.find((s) => s.id === slideId);
        if (!slide || slide.cards !== prev[slideId].prevRef) {
          const timer = optimisticClearTimersRef.current.get(slideId);
          if (timer !== undefined) {
            window.clearTimeout(timer);
            optimisticClearTimersRef.current.delete(slideId);
          }
          delete next[slideId];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [slides]);

  useEffect(() => {
    return () => {
      if (savedFlashTimerRef.current !== null) {
        window.clearTimeout(savedFlashTimerRef.current);
      }
      for (const timer of optimisticClearTimersRef.current.values()) {
        window.clearTimeout(timer);
      }
      optimisticClearTimersRef.current.clear();
    };
  }, []);

  // Smoothly scroll focused slide row into view when activeIndex changes (e.g. from Agent focus or chat pill jump)
  useEffect(() => {
    if (prevActiveIndexRef.current === activeIndex) return;
    prevActiveIndexRef.current = activeIndex;
    const targetSlide = slides[activeIndex];
    if (!targetSlide) return;
    const node = rowRefs.current.get(targetSlide.id);
    if (node && typeof node.scrollIntoView === 'function') {
      node.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }, [activeIndex, slides]);

  const safeRate = Math.max(120, speechRate || 240);

  const visibleIndices = useMemo(
    () => slides.map((s, i) => (s.skip ? -1 : i)).filter((i) => i >= 0),
    [slides],
  );
  const visiblePosByIndex = useMemo(() => {
    const m = new Map<number, number>();
    visibleIndices.forEach((idx, pos) => m.set(idx, pos));
    return m;
  }, [visibleIndices]);

  const totals = useMemo(() => {
    let estSec = 0;
    const scripts: string[] = [];
    let ready = 0;
    let staleCount = 0;
    let editedCount = 0;
    let visibleCount = 0;
    for (const s of slides) {
      if (s.skip) continue;
      visibleCount += 1;
      const effCards = optimisticCards[s.id]?.cards ?? s.cards;
      const script = effCards?.verbatim.script?.trim() ?? '';
      if (script) {
        ready += 1;
        const len = scriptLength(script);
        scripts.push(script);
        estSec += Math.round((len / safeRate) * 60);
      }
      if (s.cardsStale) staleCount += 1;
      if ((s.cardsEdited || Boolean(optimisticCards[s.id])) && script) editedCount += 1;
    }
    return {
      estSec,
      size: scriptSize(scriptCounts(scripts.join('\n'))),
      ready,
      visibleCount,
      missingCount: Math.max(0, visibleCount - ready),
      staleCount,
      editedCount,
    };
  }, [uiLocale(), slides, safeRate, optimisticCards]);

  const filteredEntries = useMemo(() => {
    return slides
      .map((slide, idx) => ({ slide, idx }))
      .filter(({ slide }) => {
        if (slide.skip && filter !== 'all') return false;
        const effCards = optimisticCards[slide.id]?.cards ?? slide.cards;
        const hasScript = Boolean(effCards?.verbatim.script?.trim());
        if (filter === 'stale') return Boolean(slide.cardsStale);
        if (filter === 'edited') return Boolean((slide.cardsEdited || Boolean(optimisticCards[slide.id])) && hasScript);
        if (filter === 'missing') return !slide.skip && !hasScript;
        return true;
      });
  }, [slides, filter, optimisticCards]);

  const editingSlideIdRef = useRef<string | null>(null);
  editingSlideIdRef.current = editingSlideId;
  const editingKindRef = useRef<'script' | 'guidance'>(editingKind);
  editingKindRef.current = editingKind;
  const slidesRef = useRef(slides);
  slidesRef.current = slides;
  const filteredEntriesRef = useRef(filteredEntries);
  filteredEntriesRef.current = filteredEntries;
  const optimisticCardsRef = useRef(optimisticCards);
  optimisticCardsRef.current = optimisticCards;
  const onSaveCardsRef = useRef(onSaveCards);
  onSaveCardsRef.current = onSaveCards;
  const inFlightCommitRef = useRef<{ slideId: string; promise: Promise<SlideCards | null> } | null>(null);
  const skipBlurSaveRef = useRef(false);

  const effectiveCardsFor = useCallback((slide: StudioSlide): SlideCards | undefined => {
    return optimisticCardsRef.current[slide.id]?.cards ?? slide.cards;
  }, []);

  const isDraftDirtyFromRefs = useCallback(
    (slide: StudioSlide): boolean => {
      const active = activeDraftRef.current;
      if (active.slideId !== slide.id) return false;
      const currentCards = effectiveCardsFor(slide);
      if (active.kind === 'script') {
        return (
          normalizeScriptText(active.script) !==
          normalizeScriptText(currentCards?.verbatim.script ?? '')
        );
      }
      const gDraft = active.guidance;
      if (!gDraft) return false;
      return (
        JSON.stringify({
          headline: gDraft.headline.trim(),
          flow: gDraft.flow.map((s) => s.trim()).filter(Boolean),
          keyFacts: gDraft.keyFacts.map((s) => s.trim()).filter(Boolean),
          transition: gDraft.transition.trim(),
        }) !==
        JSON.stringify({
          headline: (currentCards?.guidance.headline ?? '').trim(),
          flow: (currentCards?.guidance.flow ?? []).map((s) => s.trim()).filter(Boolean),
          keyFacts: (currentCards?.guidance.keyFacts ?? []).map((s) => s.trim()).filter(Boolean),
          transition: (currentCards?.guidance.transition ?? '').trim(),
        })
      );
    },
    [effectiveCardsFor],
  );

  const cancelEdit = useCallback(() => {
    skipBlurSaveRef.current = true;
    editingSlideIdRef.current = null;
    activeDraftRef.current = { slideId: null, kind: 'script', script: '', guidance: null };
    liveDraftStore.set(EMPTY_LIVE_DRAFT);
    setEditingSlideId(null);
  }, [liveDraftStore]);

  const flashSavedIndicator = useCallback((slideId: string) => {
    setSavedFlashSlideId(slideId);
    if (savedFlashTimerRef.current !== null) {
      window.clearTimeout(savedFlashTimerRef.current);
    }
    savedFlashTimerRef.current = window.setTimeout(() => {
      setSavedFlashSlideId((cur) => (cur === slideId ? null : cur));
      savedFlashTimerRef.current = null;
    }, 1800);
  }, []);

  const commitEdit = useCallback(
    async (slide: StudioSlide, idx: number, opts?: { keepOpen?: boolean }): Promise<SlideCards | null> => {
      const currentCards = effectiveCardsFor(slide);
      if (!isDraftDirtyFromRefs(slide)) {
        if (!opts?.keepOpen && editingSlideIdRef.current === slide.id) {
          editingSlideIdRef.current = null;
          activeDraftRef.current = { slideId: null, kind: 'script', script: '', guidance: null };
          liveDraftStore.set(EMPTY_LIVE_DRAFT);
          setEditingSlideId(null);
        }
        return null;
      }
      const baseCards: SlideCards = currentCards ?? {
        guidance: {
          headline: slide.conclusion || slide.title || '',
          flow: [],
          keyFacts: [],
          transition: '',
        },
        verbatim: { script: '' },
      };
      const active = activeDraftRef.current;
      const gDraft = active.guidance;
      const nextCards: SlideCards =
        active.kind === 'script'
          ? {
              ...baseCards,
              verbatim: {
                script: normalizeScriptText(active.script),
              },
            }
          : {
              ...baseCards,
              guidance: {
                headline: (gDraft?.headline ?? '').trim(),
                flow: (gDraft?.flow ?? []).map((s) => s.trim()).filter(Boolean),
                keyFacts: (gDraft?.keyFacts ?? []).map((s) => s.trim()).filter(Boolean),
                transition: (gDraft?.transition ?? '').trim(),
              },
            };

      // Optimistically show the saved copy and update refs synchronously so immediate
      // Tab/Shift+Tab switches never see stale dirty state and double-fire onSaveCards
      const nextOptimistic = {
        ...optimisticCardsRef.current,
        [slide.id]: { cards: nextCards, prevRef: slide.cards },
      };
      optimisticCardsRef.current = nextOptimistic;
      setOptimisticCards(nextOptimistic);
      if (!opts?.keepOpen && editingSlideIdRef.current === slide.id) {
        editingSlideIdRef.current = null;
        activeDraftRef.current = { slideId: null, kind: 'script', script: '', guidance: null };
        liveDraftStore.set(EMPTY_LIVE_DRAFT);
        setEditingSlideId(null);
      }

      setSavingSlideId(slide.id);
      const promise = (async (): Promise<SlideCards | null> => {
        try {
          const ok = await onSaveCardsRef.current(idx, nextCards, { silent: true });
          if (ok) {
            flashSavedIndicator(slide.id);
            const prevTimer = optimisticClearTimersRef.current.get(slide.id);
            if (prevTimer !== undefined) {
              window.clearTimeout(prevTimer);
            }
            const clearTimer = window.setTimeout(() => {
              optimisticClearTimersRef.current.delete(slide.id);
              setOptimisticCards((prev) => {
                if (!prev[slide.id] || prev[slide.id].cards !== nextCards) return prev;
                const copy = { ...prev };
                delete copy[slide.id];
                return copy;
              });
            }, 2500);
            optimisticClearTimersRef.current.set(slide.id, clearTimer);
            return nextCards;
          }
          // Roll back optimistic preview if persistence rejected
          setOptimisticCards((prev) => {
            if (!prev[slide.id] || prev[slide.id].cards !== nextCards) return prev;
            const copy = { ...prev };
            delete copy[slide.id];
            return copy;
          });
          return null;
        } finally {
          if (inFlightCommitRef.current?.slideId === slide.id) {
            inFlightCommitRef.current = null;
          }
          setSavingSlideId((cur) => (cur === slide.id ? null : cur));
        }
      })();
      inFlightCommitRef.current = { slideId: slide.id, promise };
      return promise;
    },
    [effectiveCardsFor, isDraftDirtyFromRefs, flashSavedIndicator],
  );

  const handleEditorBlur = useCallback(
    (e: FocusEvent<HTMLDivElement>, slide: StudioSlide, idx: number) => {
      if (skipBlurSaveRef.current) {
        skipBlurSaveRef.current = false;
        return;
      }
      if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
      void commitEdit(slide, idx);
    },
    [commitEdit],
  );

  const startEditScript = useCallback(
    (slide: StudioSlide, idx: number, opts?: { caretOffset?: number; skipPrevCommit?: boolean }) => {
      if (!opts?.skipPrevCommit && editingSlideIdRef.current && editingSlideIdRef.current !== slide.id) {
        const prevIdx = slidesRef.current.findIndex((s) => s.id === editingSlideIdRef.current);
        if (prevIdx >= 0) {
          skipBlurSaveRef.current = true;
          void commitEdit(slidesRef.current[prevIdx], prevIdx);
        }
      }
      const normalized = normalizeScriptText(effectiveCardsFor(slide)?.verbatim.script ?? '');
      const caret =
        opts?.caretOffset !== undefined
          ? Math.min(normalized.length, Math.max(0, opts.caretOffset))
          : normalized.length;
      pendingCaretRef.current = { slideId: slide.id, start: caret, end: caret };
      editingSlideIdRef.current = slide.id;
      editingKindRef.current = 'script';
      activeDraftRef.current = {
        slideId: slide.id,
        kind: 'script',
        script: normalized,
        guidance: null,
      };
      liveDraftStore.set({ slideId: slide.id, script: normalized });
      onSelectSlide(idx);
      setEditSessionGen((g) => g + 1);
      setEditingSlideId(slide.id);
      setEditingKind('script');
    },
    [commitEdit, effectiveCardsFor, onSelectSlide],
  );

  const startEditGuidance = useCallback(
    (slide: StudioSlide, idx: number, focusField: GuidanceFieldKey = 'headline') => {
      if (editingSlideIdRef.current && editingSlideIdRef.current !== slide.id) {
        const prevIdx = slidesRef.current.findIndex((s) => s.id === editingSlideIdRef.current);
        if (prevIdx >= 0) {
          skipBlurSaveRef.current = true;
          void commitEdit(slidesRef.current[prevIdx], prevIdx);
        }
      }
      const eff = effectiveCardsFor(slide);
      const nextGuidanceDraft = {
        headline: eff?.guidance.headline ?? slide.conclusion ?? slide.title ?? '',
        flow: [...(eff?.guidance.flow ?? [])],
        keyFacts: [...(eff?.guidance.keyFacts ?? [])],
        transition: eff?.guidance.transition ?? '',
      };
      editingSlideIdRef.current = slide.id;
      editingKindRef.current = 'guidance';
      activeDraftRef.current = {
        slideId: slide.id,
        kind: 'guidance',
        script: '',
        guidance: nextGuidanceDraft,
      };
      liveDraftStore.set(EMPTY_LIVE_DRAFT);
      onSelectSlide(idx);
      setGuidanceFocusField(focusField);
      setEditSessionGen((g) => g + 1);
      setEditingSlideId(slide.id);
      setEditingKind('guidance');
    },
    [commitEdit, effectiveCardsFor, onSelectSlide],
  );

  const jumpEditRelative = useCallback(
    (currentSlide: StudioSlide, currentIdx: number, dir: 1 | -1) => {
      const editable = filteredEntriesRef.current.filter(({ slide }) => !slide.skip);
      const pos = editable.findIndex(({ slide }) => slide.id === currentSlide.id);
      const nextEntry = pos >= 0 ? editable[pos + dir] : undefined;
      if (!nextEntry) {
        skipBlurSaveRef.current = true;
        void commitEdit(currentSlide, currentIdx);
        return;
      }
      skipBlurSaveRef.current = true;
      void commitEdit(currentSlide, currentIdx);
      const targetLen = normalizeScriptText(
        effectiveCardsFor(nextEntry.slide)?.verbatim.script ?? '',
      ).length;
      startEditScript(nextEntry.slide, nextEntry.idx, {
        caretOffset: dir === 1 ? 0 : targetLen,
        skipPrevCommit: true,
      });
      requestAnimationFrame(() => {
        rowRefs.current.get(nextEntry.slide.id)?.scrollIntoView({
          behavior: 'smooth',
          block: 'nearest',
        });
      });
    },
    [commitEdit, effectiveCardsFor, startEditScript],
  );

  // Clear skipBlurSaveRef after child StoryboardSlideRow's focus/caret layout effect settles.
  useLayoutEffect(() => {
    skipBlurSaveRef.current = false;
  }, [editingSlideId, editingKind, editSessionGen]);

  const flushEditingDraft = useCallback(async (): Promise<{ slideId: string; cards: SlideCards } | null> => {
    if (inFlightCommitRef.current) {
      const { slideId, promise } = inFlightCommitRef.current;
      const saved = await promise;
      if (saved) return { slideId, cards: saved };
    }
    const activeId = editingSlideIdRef.current;
    if (!activeId) return null;
    const currentSlides = slidesRef.current;
    const idx = currentSlides.findIndex((s) => s.id === activeId);
    if (idx < 0) {
      editingSlideIdRef.current = null;
      activeDraftRef.current = { slideId: null, kind: 'script', script: '', guidance: null };
      liveDraftStore.set(EMPTY_LIVE_DRAFT);
      setEditingSlideId(null);
      return null;
    }
    const saved = await commitEdit(currentSlides[idx], idx);
    return saved ? { slideId: activeId, cards: saved } : null;
  }, [commitEdit]);

  useImperativeHandle(
    ref,
    () => ({
      async flushDirtyScripts() {
        await flushEditingDraft();
      },
    }),
    [flushEditingDraft],
  );

  // Flush any dirty inline edit on unmount or window close
  useEffect(() => {
    const onBeforeUnload = () => {
      void flushEditingDraft();
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      void flushEditingDraft();
    };
  }, [flushEditingDraft]);

  const runDeckGenerate = useCallback(
    async (opts?: StudioGenerateScriptsOptions) => {
      if (running) return;
      await flushEditingDraft();
      const effectiveOpts: StudioGenerateScriptsOptions = {
        ...opts,
        ...(talkMinDirty && opts?.talkSec === undefined ? { talkSec: talkMinDraft * 60 } : {}),
      };
      if (effectiveOpts.talkSec !== undefined) {
        setTalkMinDirty(false);
      }
      const res = await onGenerateDeckScripts(effectiveOpts);
      if (res?.narrativeArc) {
        setNarrativeArc(res.narrativeArc);
      }
    },
    [running, flushEditingDraft, talkMinDirty, talkMinDraft, onGenerateDeckScripts],
  );

  const handleRegenerateAllScripts = useCallback(() => {
    if (running) return;
    if (totals.editedCount > 0) {
      modal.confirm({
        title: tr('重新生成全部口播稿？'),
        content: tr('当前有 {0} 页已手改，全部重新生成会覆盖这些修改（旧稿仍保留在单页历史版本中）。', totals.editedCount),
        okText: tr('全部重新生成'),
        okButtonProps: { danger: true },
        cancelText: tr('取消'),
        centered: true,
        onOk: () => void runDeckGenerate({ mode: 'all', preserveEdited: false }),
      });
      return;
    }
    void runDeckGenerate({ mode: 'all', preserveEdited: false });
  }, [modal, runDeckGenerate, running, totals.editedCount]);

  const runSlideRewrite = useCallback(
    async (idx: number, action: StudioScriptRewriteAction, instruction?: string) => {
      if (running) return;
      setOpenAiSlideId(null);
      await flushEditingDraft();
      await onRewriteSlideCards(idx, action, instruction);
    },
    [running, flushEditingDraft, onRewriteSlideCards],
  );

  const handleBringSlideToChat = useCallback(
    async (idx: number) => {
      setOpenAiSlideId(null);
      setOpenHistorySlideId(null);
      const flushed = await flushEditingDraft();
      const targetSlide = slidesRef.current[idx];
      const freshCards =
        flushed && targetSlide && flushed.slideId === targetSlide.id
          ? flushed.cards
          : targetSlide
            ? optimisticCardsRef.current[targetSlide.id]?.cards ?? targetSlide.cards
            : undefined;
      onBringSlideToChat?.(idx, freshCards?.verbatim.script);
    },
    [flushEditingDraft, onBringSlideToChat],
  );

  const registerRowEl = useCallback((slideId: string, el: HTMLDivElement | null) => {
    if (el) rowRefs.current.set(slideId, el);
    else rowRefs.current.delete(slideId);
  }, []);

  const handleRowClick = useCallback(
    (idx: number, slideId: string) => {
      onSelectSlide(idx);
      setEditingBudgetSlideId((cur) => (cur && cur !== slideId ? null : cur));
    },
    [onSelectSlide],
  );

  const handleOpenPreview = useCallback(
    (idx: number) => {
      onSelectSlide(idx);
      setPreviewIdx(idx);
    },
    [onSelectSlide],
  );

  const handleToggleTtsSlide = useCallback((idx: number) => {
    ttsRef.current.toggleSlide(idx);
  }, []);

  const handleToggleAiPop = useCallback((slideId: string, open: boolean) => {
    setOpenAiSlideId(open ? slideId : null);
    if (open) setOpenHistorySlideId(null);
  }, []);

  const handleToggleHistoryPop = useCallback((slideId: string, open: boolean) => {
    setOpenHistorySlideId(open ? slideId : null);
    if (open) setOpenAiSlideId(null);
  }, []);

  const handleToggleNotes = useCallback((slideId: string) => {
    setExpandedNotesIds((prev) => ({
      ...prev,
      [slideId]: !prev[slideId],
    }));
  }, []);

  const handleRestoreRowRevision = useCallback(
    async (slideId: string, revId: string) => {
      const ok = await onRestoreScriptRevision(slideId, revId);
      if (ok) {
        setOpenHistorySlideId(null);
        if (editingSlideIdRef.current === slideId) {
          editingSlideIdRef.current = null;
          activeDraftRef.current = { slideId: null, kind: 'script', script: '', guidance: null };
          liveDraftStore.set(EMPTY_LIVE_DRAFT);
          setEditingSlideId(null);
        }
      }
      return ok;
    },
    [onRestoreScriptRevision],
  );

  const handleCopyAllMarkdown = useCallback(async () => {
    const flushed = await flushEditingDraft();
    const latestSlides = slidesRef.current;
    const lines: string[] = [`# ${projectTitle || tr('演示口播稿')}`, ''];
    latestSlides.forEach((s, idx) => {
      if (s.skip) return;
      const cards =
        flushed && flushed.slideId === s.id
          ? flushed.cards
          : optimisticCardsRef.current[s.id]?.cards ?? s.cards;
      const script = cards?.verbatim.script?.trim();
      const budgetSuffix = hasTiming ? tr('（{0}s）', s.budgetSec || 60) : '';
      lines.push(`## P${String(idx + 1).padStart(2, '0')} ${s.title || tr('第 {0} 页', idx + 1)}${budgetSuffix}`);
      if (cards?.guidance.headline) {
        lines.push(tr('> 核心观点：{0}', cards.guidance.headline));
      }
      lines.push('');
      lines.push(script || tr('（尚未生成口播稿）'));
      lines.push('');
    });
    try {
      await copyTextToClipboard(lines.join('\n'));
      message.success(tr('已复制全篇口播稿（Markdown 格式）'));
    } catch {
      message.error(tr('复制失败，请检查剪贴板权限'));
    }
  }, [flushEditingDraft, projectTitle, hasTiming, message]);

  const stepBudget = useCallback(
    (idx: number, currentSec: number, delta: number) => {
      if (running) return;
      const next = Math.max(10, Math.min(600, Math.round((currentSec + delta) / 5) * 5));
      if (next !== currentSec) {
        void onUpdateBudget(idx, next);
      }
    },
    [running, onUpdateBudget],
  );

  const isGeneratingScripts = running && progress?.stage === 'scripts';
  const anyRowGenerating = useMemo(
    () => slides.some((s, i) => Boolean(slideExtras?.[i]?.generating || s.status === 'generating')),
    [slides, slideExtras],
  );
  const progressPct =
    isGeneratingScripts && progress && progress.total > 0
      ? Math.min(100, Math.round((progress.done / progress.total) * 100))
      : null;

  const activeStyleLabel = activeSpeakingStyleName(speakingTone, scriptStyle);
  const activeCustomStyle = resolveActiveCustomStyle(scriptStyle);
  const customStyleList = scriptStyle?.customStyles ?? [];
  const builtinToneList: SpeakingTone[] = ['demo', 'natural', 'executive', 'keynote', 'concise'];

  const stylePickerContent = (
    <div
      className="studio-script-pop studio-script-pop--style studio-theme-scope studio-theme-portal"
      data-appearance={studioTheme?.appearance}
      data-theme-id={studioTheme?.themeId}
      style={studioTheme?.contrastStyle}
    >
      <div className="studio-script-ai-list" role="menu" aria-label={tr('切换说话风格')}>
        {builtinToneList.map((t) => {
          const isOn = !activeCustomStyle && speakingTone === t;
          return (
            <button
              key={t}
              type="button"
              role="menuitem"
              className={`studio-script-ai-item studio-script-style-item ${isOn ? 'is-on' : ''}`}
              disabled={running}
              title={TONE_DESCRIPTIONS[t]}
              onClick={() => {
                setStylePopOpen(false);
                void onChangeSpeakingStyle({
                  tone: t,
                  scriptStyle: {
                    ...(scriptStyle ?? {}),
                    activeCustomStyleId: '',
                    traits: [...(TONE_DEFAULT_TRAITS[t] ?? [])],
                  },
                });
              }}
            >
              <span className="studio-script-style-item__left">
                <span className="studio-script-style-item__check" aria-hidden="true">
                  {isOn ? <RiCheckLine size={13} /> : null}
                </span>
                <span>{TONE_LABELS[t]}</span>
              </span>
              <small>{TONE_SHORT_TAGS[t]}</small>
            </button>
          );
        })}
        {customStyleList.length > 0 && <div className="studio-script-pop__divider" />}
        {customStyleList.map((cs) => {
          const isOn = activeCustomStyle?.id === cs.id;
          return (
            <button
              key={cs.id}
              type="button"
              role="menuitem"
              className={`studio-script-ai-item studio-script-style-item ${isOn ? 'is-on' : ''}`}
              disabled={running}
              title={cs.description || cs.name}
              onClick={() => {
                setStylePopOpen(false);
                void onChangeSpeakingStyle({
                  scriptStyle: {
                    ...(scriptStyle ?? {}),
                    activeCustomStyleId: cs.id,
                    ...(cs.traits ? { traits: [...cs.traits] } : {}),
                  },
                });
              }}
            >
              <span className="studio-script-style-item__left">
                <span className="studio-script-style-item__check" aria-hidden="true">
                  {isOn ? <RiCheckLine size={13} /> : null}
                </span>
                <span>{cs.name}</span>
              </span>
              <small>{tr('自定义')}</small>
            </button>
          );
        })}
        <div className="studio-script-pop__divider" />
        <button
          type="button"
          role="menuitem"
          className="studio-script-ai-item studio-script-style-item"
          onClick={() => {
            setStylePopOpen(false);
            onOpenStyleSettings();
          }}
        >
          <span className="studio-script-style-item__left">
            <span className="studio-script-style-item__check" aria-hidden="true">
              <RiSettings3Line size={13} />
            </span>
            <span>{tr('管理与自定义风格…')}</span>
          </span>
        </button>
      </div>
    </div>
  );

  const previewSlide = previewIdx !== null ? slides[previewIdx] ?? null : null;

  const targetDurationContent = (
    <div
      className="studio-script-pop studio-sb-target-pop studio-theme-scope studio-theme-portal"
      data-appearance={studioTheme?.appearance}
      data-theme-id={studioTheme?.themeId}
      style={studioTheme?.contrastStyle}
    >
      <div className="studio-script-pop__head">
        <strong>{tr('目标主讲时长')}</strong>
        <span>{tr('按 {0} 字/分', displaySpeechUnits(safeRate))}</span>
      </div>
      <div className="studio-sb-target-pop__row">
        <InputNumber
          size="small"
          min={1}
          max={120}
          disabled={running}
          value={talkMinDraft}
          onChange={(v) => {
            if (typeof v === 'number' && v >= 1) {
              setTalkMinDraft(v);
              setTalkMinDirty(v !== Math.max(1, Math.round((talkSec || 900) / 60)));
            }
          }}
          onPressEnter={() => {
            setTalkMinDirty(false);
            setTargetPopOpen(false);
            void onRebalanceScripts(talkMinDraft * 60, false);
          }}
          suffix={tr('分钟')}
          style={{ width: 96 }}
        />
        <Button
          size="small"
          type="primary"
          disabled={running}
          onClick={() => {
            setTalkMinDirty(false);
            setTargetPopOpen(false);
            void onRebalanceScripts(talkMinDraft * 60, false);
          }}
        >
          {tr('应用配速')}
        </Button>
      </div>
      <p className="studio-sb-target-pop__hint">
        {tr('按新总时长自动重算每页预算，之后可一键重顺超长段落。')}
      </p>
    </div>
  );

  return (
    <div className={`studio-sb-scroll ${tts.activeSlideIndex !== null ? 'has-tts-bar' : ''}`}>
      <div className="studio-sb-page">
        {/* ── Minimalist Sticky Top Toolbar (Borderless Flush) ── */}
        <header className="studio-sb-header">
          <div className="studio-sb-toolbar">
            <div className="studio-sb-toolbar__left">
              <div className="studio-sb-segmented" role="tablist" aria-label={tr('讲稿展示模式')}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={viewMode === 'script'}
                  className={viewMode === 'script' ? 'is-on' : ''}
                  onClick={() => setViewMode('script')}
                >
                  {tr('口播稿')}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={viewMode === 'guidance'}
                  className={viewMode === 'guidance' ? 'is-on' : ''}
                  onClick={() => setViewMode('guidance')}
                >
                  {tr('指导卡')}
                </button>
              </div>

              <StoryboardPaceSummary
                slides={slides}
                optimisticCards={optimisticCards}
                safeRate={safeRate}
                baseEstSec={totals.estSec}
                baseSize={totals.size}
                liveDraftStore={liveDraftStore}
                targetControl={
                  !hideTargetDuration && !isExternalDeck ? (
                    <>
                      <span className="studio-sb-sep">/</span>
                      <Popover
                        open={targetPopOpen}
                        onOpenChange={setTargetPopOpen}
                        trigger="click"
                        placement="bottomLeft"
                        arrow={false}
                        content={targetDurationContent}
                      >
                        <button
                          type="button"
                          className="studio-sb-ghost-btn studio-sb-target-trigger"
                          disabled={running}
                          title={hasTiming ? tr('点击调整目标主讲总时长') : tr('当前为不计时模式，点击可设定目标主讲总时长')}
                        >
                          <span>{hasTiming ? tr('目标 {0} 分钟', talkMinDraft) : tr('不计时')}</span>
                          <RiArrowDownSLine size={12} />
                        </button>
                      </Popover>
                    </>
                  ) : null
                }
              />
            </div>

            <div className="studio-sb-toolbar__right">
              <Popover
                open={stylePopOpen}
                onOpenChange={setStylePopOpen}
                trigger="click"
                placement="bottomRight"
                arrow={false}
                content={stylePickerContent}
              >
                <Tooltip title={tr('切换口播说话风格（切换后点右侧「重新生成」生效）')}>
                  <button
                    type="button"
                    className={`studio-sb-ghost-btn ${stylePopOpen ? 'is-active' : ''}`}
                    disabled={running}
                  >
                    <span>{activeStyleLabel}</span>
                    <RiArrowDownSLine size={12} />
                  </button>
                </Tooltip>
              </Popover>

              {totals.ready > 0 && (
                <Tooltip title={tr('复制全篇口播稿（Markdown）')}>
                  <button
                    type="button"
                    className="studio-sb-ghost-btn"
                    onClick={() => void handleCopyAllMarkdown()}
                  >
                    <RiFileCopyLine size={13} />
                    <span>{tr('复制')}</span>
                  </button>
                </Tooltip>
              )}

              {totals.ready > 0 && (
                <Tooltip title={tr('按最新画布与当前风格全篇重新生成口播稿（旧稿保留在单页历史版本中）')}>
                  <Button
                    type="primary"
                    size="small"
                    className="studio-sb-toolbar-cta"
                    icon={<RiSparkling2Line size={13} />}
                    loading={isGeneratingScripts}
                    disabled={running && !isGeneratingScripts}
                    onClick={handleRegenerateAllScripts}
                  >
                    {tr('重新生成')}
                  </Button>
                </Tooltip>
              )}
            </div>
          </div>

          {/* Whisper-Quiet Filter Strip: only appears when there are actual subset filters to toggle */}
          {totals.ready > 0 &&
            (totals.missingCount > 0 || totals.staleCount > 0 || totals.editedCount > 0) && (
            <div className="studio-sb-subbar">
              <div className="studio-sb-filters" role="group" aria-label={tr('筛选页面')}>
                <button
                  type="button"
                  className={`studio-sb-filter ${filter === 'all' ? 'is-on' : ''}`}
                  onClick={() => setFilter('all')}
                >
                  <span>{tr('全部')}</span>
                  <span className="studio-sb-filter__num">{slides.length}</span>
                </button>
                {totals.missingCount > 0 && (
                  <button
                    type="button"
                    className={`studio-sb-filter ${filter === 'missing' ? 'is-on' : ''}`}
                    onClick={() => setFilter('missing')}
                  >
                    <span>{tr('待生成')}</span>
                    <span className="studio-sb-filter__num">{totals.missingCount}</span>
                  </button>
                )}
                {totals.staleCount > 0 && (
                  <button
                    type="button"
                    className={`studio-sb-filter studio-sb-filter--warn ${filter === 'stale' ? 'is-on' : ''}`}
                    onClick={() => setFilter((cur) => (cur === 'stale' ? 'all' : 'stale'))}
                  >
                    <i className="studio-sb-dot-warn" aria-hidden="true" />
                    <span>{tr('画布已改')}</span>
                    <span className="studio-sb-filter__num">{totals.staleCount}</span>
                  </button>
                )}
                {totals.editedCount > 0 && (
                  <button
                    type="button"
                    className={`studio-sb-filter ${filter === 'edited' ? 'is-on' : ''}`}
                    onClick={() => setFilter('edited')}
                  >
                    <span>{tr('已手改')}</span>
                    <span className="studio-sb-filter__num">{totals.editedCount}</span>
                  </button>
                )}
              </div>

              {narrativeArc && (
                <div className="studio-sb-arc" title={narrativeArc}>
                  <span className="studio-sb-arc__tag">{tr('主线')}</span>
                  <span className="studio-sb-arc__text">{narrativeArc}</span>
                </div>
              )}
            </div>
          )}

          {/* Live Script Generation Progress Strip */}
          {isGeneratingScripts && (
            <div className="studio-sb-progress" role="status">
              <span className="studio-sb-progress__dot" aria-hidden="true" />
              <span className="studio-sb-progress__label">
                {progress?.label || tr('正在通读全篇并生成连贯口播稿…')}
              </span>
              {progressPct !== null && (
                <span className="studio-sb-progress__pct"><FlowNumber value={progressPct} />%</span>
              )}
            </div>
          )}
        </header>

        {/* ── External Drift / Key Notice Slot ── */}
        {driftBanner && <div className="studio-sb-drift-slot">{driftBanner}</div>}

        {/* ── Empty CTA Banner (never contradict active slide/script generation) ── */}
        {totals.ready === 0 && !isGeneratingScripts && !anyRowGenerating && (
          !isExternalDeck && running ? (
            <div className="studio-sb-empty-banner" role="status">
              <div className="studio-sb-empty-banner__copy">
                <div className="studio-sb-empty-banner__head">
                  <span className="studio-sb-empty-banner__icon" aria-hidden="true">
                    <RiLoader4Line size={15} className="spin" />
                  </span>
                  <strong>{tr('幻灯片仍在生成中（当前已出 {0} 页）', totals.visibleCount)}</strong>
                </div>
                <p>
                  {tr('待全部页面生成并定稿后，可在此一键通读全篇生成上下咬合的连贯口播稿。')}
                </p>
              </div>
            </div>
          ) : (
            <div className="studio-sb-empty-banner">
              <div className="studio-sb-empty-banner__copy">
                <div className="studio-sb-empty-banner__head">
                  <span className="studio-sb-empty-banner__icon" aria-hidden="true">
                    <RiSparkling2Line size={15} />
                  </span>
                  <strong>
                    {isExternalDeck
                      ? tr('已导入演示文稿（共 {0} 页），口播稿尚未生成', totals.visibleCount)
                      : tr('画布已定稿（共 {0} 页），口播稿尚未生成', totals.visibleCount)}
                  </strong>
                </div>
                <p>
                  {isExternalDeck
                    ? tr('可先补充背景资料或切换说话风格，核对下方各页画面无误后一键生成上下咬合的全篇口播稿，也可直接点任意一栏手动填写。')
                    : tr('生页阶段已自动跳过口播稿，避免边改画面边失效。核对下方各页缩略图无误后，一键通读全篇生成上下咬合的连贯口播稿，也可直接点任意一栏手动填写。')}
                </p>
              </div>
              <Button
                type="primary"
                className="studio-sb-banner-cta"
                icon={<RiSparkling2Line size={14} />}
                loading={isGeneratingScripts}
                disabled={running && !isGeneratingScripts}
                onClick={() => void runDeckGenerate({ mode: 'all', preserveEdited: true })}
              >
                {tr('一键生成全篇连贯口播稿')}
              </Button>
            </div>
          )
        )}

        {/* ── Partial Missing Notice (e.g. after incremental new slides) ── */}
        {totals.ready > 0 && totals.missingCount > 0 && !isGeneratingScripts && !anyRowGenerating && (
          <div className="studio-sb-missing-bar" role="status">
            <span>{tr('还有 {0} 页尚未生成口播稿，可参照相邻已定稿自动衔接补齐。', totals.missingCount)}</span>
            <button
              type="button"
              className="studio-sb-pill-cta"
              disabled={running}
              onClick={() => void runDeckGenerate({ mode: 'missing', preserveEdited: true })}
            >
              <RiSparkling2Line size={13} aria-hidden="true" />
              <span>{tr('一键补齐缺失页')}</span>
            </button>
          </div>
        )}

        {/* ── Storyboard Rows: Left 16:9 PPT Thumbnail × Right Cohesive Script ── */}
        <div className="studio-sb-list">
          {filteredEntries.length === 0 ? (
            <div className="studio-sb-filter-empty">
              <p>{tr('当前筛选条件下没有匹配页面。')}</p>
              <Button size="small" onClick={() => setFilter('all')}>
                {tr('查看全部 {0} 页', slides.length)}
              </Button>
            </div>
          ) : (
            filteredEntries.map(({ slide, idx }) => {
              const visPos = visiblePosByIndex.get(idx) ?? 0;
              const role = slide.skip ? tr('已跳过') : roleLabelForSlide(slide, visPos, visibleIndices.length);
              const optimistic = optimisticCards[slide.id];
              const isSavingThis = savingSlideId === slide.id;
              return (
                <StoryboardSlideRow
                  key={slide.id}
                  projectId={projectId}
                  deckVersion={deckVersion}
                  slide={slide}
                  idx={idx}
                  extra={slideExtras?.[idx]}
                  effCards={optimistic?.cards ?? slide.cards}
                  hasOptimisticCard={Boolean(optimistic)}
                  isSelected={idx === activeIndex}
                  isLiveRow={liveSlideIndex !== null && liveSlideIndex === idx}
                  liveBadgeLabel={liveBadgeLabel}
                  role={role}
                  safeRate={safeRate}
                  hasTiming={hasTiming}
                  isExternalDeck={isExternalDeck}
                  running={running}
                  viewMode={viewMode}
                  studioTheme={studioTheme}
                  guidanceLabels={guidanceLabels}
                  isEditingThis={editingSlideId === slide.id}
                  editingKind={editingKind}
                  editSessionGen={editSessionGen}
                  guidanceFocusField={guidanceFocusField}
                  activeDraftRef={activeDraftRef}
                  pendingCaretRef={pendingCaretRef}
                  isSavingThis={isSavingThis}
                  isSavedFlash={savedFlashSlideId === slide.id && !isSavingThis}
                  isEditingBudget={editingBudgetSlideId === slide.id}
                  isAiPopOpen={openAiSlideId === slide.id}
                  isHistoryPopOpen={openHistorySlideId === slide.id}
                  notesExpanded={Boolean(expandedNotesIds[slide.id])}
                  ttsStatus={tts.activeSlideId === slide.id ? tts.status : null}
                  slideScriptRevs={scriptRevisions?.[slide.id] ?? EMPTY_SCRIPT_REVISIONS}
                  renderSlideThumb={renderSlideThumb}
                  loadRevisionDetail={loadRevisionDetail}
                  onRegisterRowEl={registerRowEl}
                  onRowClick={handleRowClick}
                  onOpenPreview={handleOpenPreview}
                  onStartEditScript={startEditScript}
                  onStartEditGuidance={startEditGuidance}
                  onLiveScriptDraftChange={handleLiveScriptDraftChange}
                  onCommitEdit={commitEdit}
                  onCancelEdit={cancelEdit}
                  onEditorBlur={handleEditorBlur}
                  onJumpEditRelative={jumpEditRelative}
                  onStepBudget={stepBudget}
                  onUnlockBudget={onUnlockBudget}
                  onSetEditingBudgetSlideId={setEditingBudgetSlideId}
                  onDismissStale={onDismissStale}
                  onToggleTtsSlide={handleToggleTtsSlide}
                  onToggleAiPop={handleToggleAiPop}
                  onToggleHistoryPop={handleToggleHistoryPop}
                  onRunSlideRewrite={runSlideRewrite}
                  onBringSlideToChat={onBringSlideToChat ? handleBringSlideToChat : undefined}
                  onRestoreRevision={handleRestoreRowRevision}
                  onEditSlideInCanvas={onEditSlideInCanvas}
                  onToggleNotes={handleToggleNotes}
                  onChangeTrim={onChangeTrim}
                  onRetrySlide={onRetrySlide}
                />
              );
            })
          )}
        </div>
      </div>

      {/* ── Enlarged 16:9 Slide Preview Modal ── */}
      <Modal
        open={previewSlide !== null}
        onCancel={() => setPreviewIdx(null)}
        width={880}
        footer={null}
        centered
        destroyOnHidden
        title={
          previewSlide && previewIdx !== null ? (
            <div
              className="studio-sb-modal-head studio-theme-scope studio-theme-portal"
              data-appearance={studioTheme?.appearance}
              data-theme-id={studioTheme?.themeId}
              style={studioTheme?.contrastStyle}
            >
              <span className="studio-sb-modal-num">P{String(previewIdx + 1).padStart(2, '0')}</span>
              <span className="studio-sb-modal-title">{previewSlide.title || tr('第 {0} 页', previewIdx + 1)}</span>
              {slides.length > 1 && (
                <span className="studio-sb-modal-nav" role="group" aria-label={tr('切换预览页面')}>
                  <button
                    type="button"
                    className="studio-sb-modal-nav__btn"
                    aria-label={tr('上一页')}
                    title={tr('上一页（←）')}
                    disabled={previewIdx <= 0}
                    onClick={() => {
                      const next = Math.max(0, previewIdx - 1);
                      setPreviewIdx(next);
                      onSelectSlide(next);
                    }}
                  >
                    <RiArrowLeftSLine size={15} />
                  </button>
                  <span className="studio-sb-modal-nav__count">
                    {previewIdx + 1} / {slides.length}
                  </span>
                  <button
                    type="button"
                    className="studio-sb-modal-nav__btn"
                    aria-label={tr('下一页')}
                    title={tr('下一页（→）')}
                    disabled={previewIdx >= slides.length - 1}
                    onClick={() => {
                      const next = Math.min(slides.length - 1, previewIdx + 1);
                      setPreviewIdx(next);
                      onSelectSlide(next);
                    }}
                  >
                    <RiArrowRightSLine size={15} />
                  </button>
                </span>
              )}
              {onEditSlideInCanvas && (
                <Button
                  size="small"
                  icon={<RiSlideshowLine size={13} />}
                  onClick={() => {
                    const target = previewIdx;
                    setPreviewIdx(null);
                    onEditSlideInCanvas(target);
                  }}
                >
                  {tr('去「页面」编辑此页')}
                </Button>
              )}
            </div>
          ) : null
        }
      >
        {previewSlide && previewIdx !== null && (
          <div
            className="studio-theme-scope studio-theme-portal"
            data-appearance={studioTheme?.appearance}
            data-theme-id={studioTheme?.themeId}
            style={studioTheme?.contrastStyle}
          >
            <div className="studio-sb-modal-frame">
              {renderSlideThumb ? (
                renderSlideThumb(previewIdx, { variant: 'modal', active: true })
              ) : (
                <SlideThumbFrame
                  projectId={projectId}
                  slideIndex={previewIdx}
                  deckVersion={deckVersion}
                  title={previewSlide.title}
                  chapter={previewSlide.chapter}
                  keepMounted
                />
              )}
            </div>
          </div>
        )}
      </Modal>
      <ScriptTtsPlayerBar
        tts={tts}
        studioTheme={studioTheme}
        onJumpToActiveSlide={jumpToSlideRow}
        onOpenTtsSettings={onOpenTtsSettings}
      />
    </div>
  );
  }),
);
