import { tr, uiLocale } from '../../electron/i18n';
import type { PDFDocumentLoadingTask, PDFDocumentProxy, RenderTask } from 'pdfjs-dist';
import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { useDeckLocale, useUiLocale } from '../shared/useUiLocale';
import { hudClock, normalizeScriptText, splitScriptBeats } from '../../electron/pace';
import {
  PRESENTER_SPLIT_RATIO_DEFAULT,
  PRESENTER_SPLIT_RATIO_MAX,
  PRESENTER_SPLIT_RATIO_MIN,
  clampPresenterSplitRatio,
  computePlanNeedlePercent,
} from '../../electron/presenter-state';
import { stagePdfPageForSlide } from '../../electron/slide-pages';
import {
  POINTER_IDLE_FADE_MS,
  STAGE_HTML_ASPECT_RATIO,
  clientPointToNormalized,
  computeContainedRect,
  hasMeaningfulPointerChange,
  normalizedToClientPoint,
  type Rect2D,
} from '../../electron/stage-pointer';
import type {
  CardMode,
  ConsoleTheme,
  DisplayTopologyItem,
  PresenterPrefsPatch,
  PresenterSlideSummary,
  PresenterState,
  ScriptLayout,
  StagePointerMode,
  StagePointerPayload,
  StagePointerStyle,
} from '../../electron/types';
import { api, initUiLocale } from '../api';
import { readGuestMessage } from '../prep/studio/protocol';
import { ErrorBoundary } from '../shared/ErrorBoundary';
import { paceNeedsLook } from '../shared/HudPanel';
import { loadPdfJs, openPdf } from '../shared/pdf-document';
import { SlideStripDrawer } from './SlideStripDrawer';
import './presenter.css';

const STORAGE_FONT_KEY = 'auro.presenter.fontSize';
const STORAGE_THEME_KEY = 'auro.presenter.theme';
const STORAGE_SCRIPT_LAYOUT_KEY = 'auro.presenter.scriptLayout';
const STORAGE_MIGRATED_KEY = 'auro.presenter.migrated.v1';
const DEFAULT_STAGE_ORIGIN = 'studio://project';
const EMPTY_KEY_FACTS: string[] = [];

const FOCUS_PRESETS = [
  { ratio: 58, labelKey: '平衡', titleKey: '平衡视图（左 58% · 右 42%）' },
  { ratio: 70, labelKey: '精讲', titleKey: '精讲视图（左 70% · 放大画布）' },
  { ratio: 38, labelKey: '提词', titleKey: '提词视图（右 62% · 专注讲稿）' },
] as const;

type InlineNoticeState = {
  kind: 'mirror' | 'recording' | 'window';
  message: string;
  detail?: string;
};

const t = (zh: string, en: string) => (uiLocale() === 'en' ? en : zh);

function cleanRpcError(err: unknown): string {
  return String(err instanceof Error ? err.message : err ?? '')
    .replace(/^Error invoking remote method '[^']+': (\w*Error: )?/, '')
    .trim();
}

function formatDisplayTitle(display: DisplayTopologyItem, index: number): string {
  const raw = display.label?.trim();
  const base = raw || (display.internal ? tr('内置屏幕') : tr('屏幕 {0}', index + 1));
  return `${index + 1} · ${base}`;
}

function clampFontSize(n: number): number {
  if (!Number.isFinite(n)) return 20;
  return Math.max(16, Math.min(30, Math.round(n)));
}

function readLegacyConsolePrefs(): PresenterPrefsPatch | null {
  const patch: PresenterPrefsPatch = {};
  try {
    const rawTheme = localStorage.getItem(STORAGE_THEME_KEY);
    if (rawTheme === 'dark' || rawTheme === 'light') {
      patch.console = { ...(patch.console ?? {}), theme: rawTheme };
    }
    const rawFont = localStorage.getItem(STORAGE_FONT_KEY);
    if (rawFont !== null && rawFont.trim() !== '') {
      const n = Number(rawFont);
      if (Number.isFinite(n) && n >= 16 && n <= 30) {
        patch.console = { ...(patch.console ?? {}), fontSize: Math.round(n) };
      }
    }
    const rawLayout = localStorage.getItem(STORAGE_SCRIPT_LAYOUT_KEY);
    if (rawLayout === 'beats' || rawLayout === 'paragraph') {
      patch.prompter = { scriptLayout: rawLayout };
    }
  } catch {
    return null;
  }
  return patch.console || patch.prompter ? patch : null;
}

function clearLegacyConsolePrefs(): void {
  try {
    localStorage.removeItem(STORAGE_THEME_KEY);
    localStorage.removeItem(STORAGE_FONT_KEY);
    localStorage.removeItem(STORAGE_SCRIPT_LAYOUT_KEY);
    localStorage.setItem(STORAGE_MIGRATED_KEY, '1');
  } catch {}
}

function formatMMSS(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

function resolveStageOrigin(url?: string): string {
  if (!url) return DEFAULT_STAGE_ORIGIN;
  try {
    const parsed = new URL(url);
    if (parsed.origin && parsed.origin !== 'null' && parsed.origin.startsWith('studio://')) {
      return parsed.origin;
    }
    if (parsed.protocol === 'studio:') {
      const host = parsed.host || parsed.pathname.match(/^\/\/([^/]+)/)?.[1];
      if (host) return `studio://${host}`;
    }
  } catch {}
  return DEFAULT_STAGE_ORIGIN;
}

// Strips **stress** markers to keep calm uniform text and turns "/" into subtle pause hairlines.
function renderCalmTokens(text: string) {
  const clean = text.replace(/\*\*([^*\n]+)\*\*/g, '$1');
  const parts = clean.split(/((?<![A-Za-z0-9:/])\/(?![A-Za-z0-9/]))/);
  return parts.map((part, i) =>
    part === '/' ? (
      <span key={i} className="pr-pause" aria-hidden="true" />
    ) : (
      <Fragment key={i}>{part}</Fragment>
    ),
  );
}

function sameNumberArray(a?: number[], b?: number[]): boolean {
  if (a === b) return true;
  if (!a?.length && !b?.length) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function samePresenterSlide(a: PresenterState['slide'], b: PresenterState['slide']): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (
    a.index !== b.index ||
    a.status !== b.status ||
    a.error !== b.error ||
    a.title !== b.title ||
    a.notes !== b.notes ||
    a.trim?.priority !== b.trim?.priority
  ) {
    return false;
  }
  if (a.cards === b.cards) return true;
  if (!a.cards || !b.cards) return false;
  return (
    a.cards.guidance.headline === b.cards.guidance.headline &&
    a.cards.guidance.transition === b.cards.guidance.transition &&
    a.cards.verbatim.script === b.cards.verbatim.script &&
    a.cards.guidance.flow.length === b.cards.guidance.flow.length &&
    a.cards.guidance.flow.every((v, i) => v === b.cards!.guidance.flow[i]) &&
    a.cards.guidance.keyFacts.length === b.cards.guidance.keyFacts.length &&
    a.cards.guidance.keyFacts.every((v, i) => v === b.cards!.guidance.keyFacts[i])
  );
}

// Renders a single 16:9 slide preview via Studio HTML iframe (silent, paused, non-interactive)
// or shared PDF.js document canvas.
interface SlidePreviewProps {
  kind: 'html' | 'pdf';
  htmlUrl?: string;
  pdfDoc: PDFDocumentProxy | null;
  slideIndex: number;
  total: number;
  hiddenSlides?: number[];
  title: string;
  highRes?: boolean;
  onCanvasRendered?: () => void;
}

function quantizePreviewWidth(rawWidth: number): number {
  if (!Number.isFinite(rawWidth) || rawWidth <= 0) return 0;
  return Math.max(64, Math.ceil(rawWidth / 64) * 64);
}

const SlidePreview = memo(
  function SlidePreview({
    kind,
    htmlUrl,
    pdfDoc,
    slideIndex,
    total,
    hiddenSlides,
    title,
    highRes = false,
    onCanvasRendered,
  }: SlidePreviewProps) {
    const iframeRef = useRef<HTMLIFrameElement>(null);
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const readyRef = useRef(false);
    const slideIndexRef = useRef(slideIndex);
    slideIndexRef.current = slideIndex;
    const hiddenSlidesKey = hiddenSlides?.length ? hiddenSlides.join(',') : '';
    const hiddenSlidesRef = useRef(hiddenSlides);
    hiddenSlidesRef.current = hiddenSlides;
    const onCanvasRenderedRef = useRef(onCanvasRendered);
    onCanvasRenderedRef.current = onCanvasRendered;
    const renderedPageRef = useRef<{ doc: PDFDocumentProxy | null; page: number | null }>({
      doc: null,
      page: null,
    });
    const [renderWidth, setRenderWidth] = useState(0);
    const renderWidthRef = useRef(0);
    renderWidthRef.current = renderWidth;
    const origin = useMemo(() => resolveStageOrigin(htmlUrl), [htmlUrl]);

    const syncDeckLocale = useDeckLocale(iframeRef, origin);
    const syncIframeSlide = useCallback(
      (idx: number) => {
        try {
          const win = iframeRef.current?.contentWindow;
          if (!win) return;
          win.postMessage({ __studioCmd: 'goto', index: Math.max(0, idx - 1) }, origin);
          win.postMessage({ __studioCmd: 'pause-all-videos', reset: false }, origin);
        } catch {}
      },
      [origin],
    );

    // Listen for guest ready message on this specific iframe.
    useEffect(() => {
      if (kind !== 'html' || !htmlUrl) return;
      readyRef.current = false;
      const onMsg = (e: MessageEvent) => {
        if (e.source !== iframeRef.current?.contentWindow) return;
        if (e.origin !== origin) return;
        const d = readGuestMessage(e.data);
        if (d?.type === 'ready') {
          readyRef.current = true;
          try {
            iframeRef.current?.contentWindow?.postMessage({ __studioCmd: 'set-mode', mode: 'present' }, origin);
          } catch {}
          syncIframeSlide(slideIndexRef.current);
        }
      };
      window.addEventListener('message', onMsg);
      return () => window.removeEventListener('message', onMsg);
    }, [kind, htmlUrl, origin, syncIframeSlide]);

    useEffect(() => {
      if (kind !== 'html' || !readyRef.current) return;
      syncIframeSlide(slideIndex);
    }, [kind, slideIndex, syncIframeSlide]);

    // Observe quantized preview container width so split-pane resizing / fullscreen changes re-rasterize crisply.
    useEffect(() => {
      if (kind !== 'pdf') return;
      const canvas = canvasRef.current;
      const target = canvas?.parentElement ?? canvas;
      if (!target) return;
      const initialW = quantizePreviewWidth(target.clientWidth);
      if (initialW > 0 && initialW !== renderWidthRef.current) {
        setRenderWidth(initialW);
      }
      if (typeof ResizeObserver === 'undefined') return;
      let timer: number | null = null;
      const observer = new ResizeObserver((entries) => {
        const measured = entries[0]?.contentRect?.width ?? target.clientWidth;
        const nextW = quantizePreviewWidth(measured);
        if (nextW <= 0 || nextW === renderWidthRef.current) return;
        if (timer !== null) window.clearTimeout(timer);
        timer = window.setTimeout(() => {
          timer = null;
          setRenderWidth(nextW);
        }, 150);
      });
      observer.observe(target);
      return () => {
        if (timer !== null) window.clearTimeout(timer);
        observer.disconnect();
      };
    }, [kind]);

    // Release canvas GPU backing store on unmount or when switching out of PDF mode.
    useEffect(() => {
      const el = canvasRef.current;
      return () => {
        renderedPageRef.current = { doc: null, page: null };
        if (el) {
          delete el.dataset.rendered;
          el.width = 0;
          el.height = 0;
        }
      };
    }, [kind]);

    // Render PDF slide onto canvas when in PDF mode.
    useEffect(() => {
      if (kind !== 'pdf' || !canvasRef.current) return;
      if (!pdfDoc) {
        renderedPageRef.current = { doc: null, page: null };
        delete canvasRef.current.dataset.rendered;
        canvasRef.current.width = 0;
        canvasRef.current.height = 0;
        return;
      }
      let cancelled = false;
      let task: RenderTask | null = null;
      let offscreen: HTMLCanvasElement | null = null;
      const pageNum = stagePdfPageForSlide(slideIndex, total, hiddenSlidesRef.current, pdfDoc.numPages);

      void pdfDoc
        .getPage(pageNum)
        .then(async (page) => {
          try {
            if (cancelled || !canvasRef.current) return;
            const base = page.getViewport({ scale: 1 });
            const dpr = Math.min(2, window.devicePixelRatio || 1);
            const minW = highRes ? 960 : 320;
            const cssW = renderWidth > 0 ? renderWidth : canvasRef.current.clientWidth;
            const targetW = Math.max(minW, Math.round(cssW * dpr));
            const scale = targetW / Math.max(1, base.width);
            const vp = page.getViewport({ scale });
            const canvas = canvasRef.current;
            const nextW = Math.max(1, Math.round(vp.width));
            const nextH = Math.max(1, Math.round(vp.height));
            const samePage =
              renderedPageRef.current.doc === pdfDoc &&
              renderedPageRef.current.page === pageNum &&
              canvas.width > 0 &&
              canvas.height > 0;
            const paintEl = samePage ? (offscreen = document.createElement('canvas')) : canvas;
            paintEl.width = nextW;
            paintEl.height = nextH;
            const ctx = paintEl.getContext('2d', { alpha: false });
            if (!ctx) return;
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, nextW, nextH);
            task = page.render({ canvasContext: ctx, viewport: vp });
            await task.promise;
            if (cancelled || !canvasRef.current) return;
            if (offscreen) {
              const dest = canvasRef.current;
              dest.width = nextW;
              dest.height = nextH;
              const destCtx = dest.getContext('2d', { alpha: false });
              destCtx?.drawImage(offscreen, 0, 0);
            }
            canvasRef.current.dataset.rendered = '1';
            renderedPageRef.current = { doc: pdfDoc, page: pageNum };
            onCanvasRenderedRef.current?.();
          } finally {
            try {
              page.cleanup();
            } catch {}
            if (offscreen) {
              offscreen.width = 0;
              offscreen.height = 0;
              offscreen = null;
            }
          }
        })
        .catch(() => {});

      return () => {
        cancelled = true;
        try {
          task?.cancel();
        } catch {}
      };
    }, [kind, pdfDoc, slideIndex, total, hiddenSlidesKey, highRes, renderWidth]);

    if (kind === 'html' && htmlUrl) {
      return (
        <iframe
          ref={iframeRef}
          onLoad={syncDeckLocale}
          className="pr-slide-iframe"
          src={htmlUrl}
          title={title}
          tabIndex={-1}
          sandbox="allow-scripts allow-same-origin"
        />
      );
    }
    return <canvas ref={canvasRef} className="pr-slide-canvas" />;
  },
  (prev, next) =>
    prev.kind === next.kind &&
    prev.htmlUrl === next.htmlUrl &&
    prev.pdfDoc === next.pdfDoc &&
    prev.slideIndex === next.slideIndex &&
    prev.total === next.total &&
    prev.title === next.title &&
    prev.highRes === next.highRes &&
    prev.onCanvasRendered === next.onCanvasRendered &&
    sameNumberArray(prev.hiddenSlides, next.hiddenSlides),
);

const PresenterWatchOutCard = memo(function PresenterWatchOutCard({
  keyFacts,
  transitionCue,
}: {
  keyFacts: string[];
  transitionCue: string;
}) {
  useUiLocale();
  const hasWatchOutContent = keyFacts.length > 0 || Boolean(transitionCue);
  return (
    <div className={`pr-watchout-card ${hasWatchOutContent ? '' : 'is-empty'}`}>
      <div className="pr-watchout-card__head">
        <span className="pr-watchout-card__dot" aria-hidden="true" />
        <span>{tr('本页易错数字与红线')}</span>
      </div>

      {hasWatchOutContent ? (
        <div className="pr-watchout-card__body">
          {keyFacts.length > 0 && (
            <div className="pr-watchout-facts">
              {keyFacts.map((fact, idx) => (
                <span key={idx} className="pr-watchout-chip">
                  {fact}
                </span>
              ))}
            </div>
          )}
          {transitionCue && (
            <div className="pr-watchout-transition">
              <span className="pr-watchout-transition__label">{tr('翻页过渡语')}</span>
              <span className="pr-watchout-transition__text">{transitionCue}</span>
            </div>
          )}
        </div>
      ) : (
        <div className="pr-watchout-card__empty">{tr('本页暂无易错数字或过渡语')}</div>
      )}
    </div>
  );
});

const PresenterReadingPane = memo(function PresenterReadingPane({
  slide,
  isGuidance,
  currentSlideNum,
  curTitle,
  slidePriority,
  scriptLayout,
  fontSize,
  paceHintText,
  paceHintUrgent,
  onSelectScriptLayout,
}: {
  slide: PresenterState['slide'];
  isGuidance: boolean;
  currentSlideNum: number;
  curTitle: string;
  slidePriority: 'must' | 'normal' | 'optional' | undefined;
  scriptLayout: ScriptLayout;
  fontSize: number;
  paceHintText: string | null;
  paceHintUrgent: boolean;
  onSelectScriptLayout: (next: ScriptLayout) => void;
}) {
  useUiLocale();
  const cards = slide?.cards ?? null;
  const keyFacts = cards?.guidance.keyFacts ?? [];
  const transitionCue = cards?.guidance.transition?.trim() ?? '';
  const hasWatchOutContent = keyFacts.length > 0 || Boolean(transitionCue);
  const rawScript = cards?.verbatim.script ?? '';
  const cleanScript = useMemo(() => normalizeScriptText(rawScript), [rawScript]);
  const scriptBeats = useMemo(
    () => (scriptLayout === 'paragraph' ? [] : splitScriptBeats(cleanScript)),
    [cleanScript, scriptLayout],
  );

  return (
    <>
      <div className="pr-reading">
        <div className="pr-stage-head">
          <div className="pr-stage-head__left">
            <span className="pr-mode-kicker">
              {isGuidance ? tr('指导卡') : tr('口播稿')}
            </span>
            <span className="pr-kicker">
              {String(currentSlideNum).padStart(2, '0')} · {curTitle}
            </span>
            {slidePriority === 'must' && (
              <span className="pr-priority-badge pr-priority-badge--must">{tr('必讲')}</span>
            )}
            {slidePriority === 'optional' && (
              <span className="pr-priority-badge pr-priority-badge--optional">{tr('可略过')}</span>
            )}
          </div>

          {!isGuidance && (
            <div className="pr-inline-seg" role="group" aria-label={tr('口播稿排版')}>
              <button
                type="button"
                className={scriptLayout === 'beats' ? 'is-on' : ''}
                aria-pressed={scriptLayout === 'beats'}
                onClick={(e) => {
                  e.currentTarget.blur();
                  onSelectScriptLayout('beats');
                }}
              >
                {tr('分句')}
              </button>
              <button
                type="button"
                className={scriptLayout === 'paragraph' ? 'is-on' : ''}
                aria-pressed={scriptLayout === 'paragraph'}
                onClick={(e) => {
                  e.currentTarget.blur();
                  onSelectScriptLayout('paragraph');
                }}
              >
                {tr('整段')}
              </button>
            </div>
          )}
        </div>

        {!slide ? (
          <div className="pr-empty">
            <strong>{tr('当前演示文稿尚未生成提词卡')}</strong>
            <span>{tr('可在备战台生成指导卡与口播稿，放映时将自动同步到此处。')}</span>
          </div>
        ) : !cards ? (
          <div className="pr-empty">
            <strong>
              {slide.status === 'error'
                ? tr('这一页提词卡生成失败')
                : slide.status === 'generating'
                  ? tr('这一页的提词卡还在生成…')
                  : tr('这一页暂无提词卡')}
            </strong>
            {slide.error && <span>{slide.error}</span>}
            {slide.notes?.trim() && (
              <p className="pr-notes-fallback" style={{ fontSize }}>
                {slide.notes.trim()}
              </p>
            )}
          </div>
        ) : isGuidance ? (
          <div className="pr-guidance">
            <h1 className="pr-headline" style={{ fontSize: fontSize + 5 }}>
              {cards.guidance.headline}
            </h1>

            {cards.guidance.flow.length > 0 && (
              <ol className="pr-flow">
                {cards.guidance.flow.map((step, i) => (
                  <li key={i} style={{ fontSize: Math.max(15, fontSize - 2) }}>
                    <span className="pr-idx">{String(i + 1).padStart(2, '0')}</span>
                    <span>{step}</span>
                  </li>
                ))}
              </ol>
            )}

            {/* Fallback watch-out & transition inside reading column only when ultra-narrow collapses left secondary row */}
            {hasWatchOutContent && (
              <div className="pr-sub pr-sub--compact-only">
                {keyFacts.length > 0 && (
                  <div className="pr-facts">
                    {keyFacts.map((fact, i) => (
                      <span key={i}>{fact}</span>
                    ))}
                  </div>
                )}
                {transitionCue && (
                  <div className="pr-transition">
                    <span aria-hidden="true" style={{ opacity: 0.72 }}>
                      ↳
                    </span>
                    <span>{transitionCue}</span>
                  </div>
                )}
              </div>
            )}
          </div>
        ) : scriptLayout === 'beats' && scriptBeats.length > 1 ? (
          <ol className="pr-beats">
            {scriptBeats.map((beat, i) => (
              <li key={i} style={{ fontSize }}>
                <span className="pr-idx">{String(i + 1).padStart(2, '0')}</span>
                <span>{renderCalmTokens(beat)}</span>
              </li>
            ))}
          </ol>
        ) : (
          <p className="pr-paragraph" style={{ fontSize }}>
            {renderCalmTokens(cleanScript)}
          </p>
        )}
      </div>

      {paceHintText && (
        <div className={`pr-pace-whisper ${paceHintUrgent ? 'is-urgent' : ''}`} role="status">
          <span>{paceHintText}</span>
        </div>
      )}
    </>
  );
});

function PresenterConsole() {
  useUiLocale();
  const [state, setState] = useState<PresenterState | null>(null);
  const [pdfDoc, setPdfDoc] = useState<PDFDocumentProxy | null>(null);
  const [fontSize, setFontSize] = useState<number>(20);
  const [theme, setTheme] = useState<ConsoleTheme>('dark');
  const [scriptLayout, setScriptLayout] = useState<ScriptLayout>('beats');
  const [pointerMode, setPointerMode] = useState<StagePointerMode>('hover');
  const [pointerStyle, setPointerStyle] = useState<StagePointerStyle>('laser');
  const [splitRatio, setSplitRatio] = useState<number>(PRESENTER_SPLIT_RATIO_DEFAULT);
  const [isDraggingSplit, setIsDraggingSplit] = useState(false);
  const [slideStripOpen, setSlideStripOpen] = useState(false);
  const [windowFilled, setWindowFilled] = useState(true);
  const [togglingFill, setTogglingFill] = useState(false);
  const [recordingPending, setRecordingPending] = useState(false);
  const [recDisplaySec, setRecDisplaySec] = useState(0);
  const [displayMenuOpen, setDisplayMenuOpen] = useState(false);
  const [restoringMirror, setRestoringMirror] = useState(false);
  const [inlineNotice, setInlineNotice] = useState<InlineNoticeState | null>(null);
  const [hoveredSlide, setHoveredSlide] = useState<PresenterSlideSummary | null>(null);
  const [maximized, setMaximized] = useState(false);

  const workspaceRef = useRef<HTMLElement>(null);
  const splitHandleRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLElement>(null);
  const displayMenuRef = useRef<HTMLDivElement>(null);
  const currentFrameRef = useRef<HTMLDivElement>(null);
  const echoRef = useRef<HTMLDivElement>(null);
  const headerPtrPillRef = useRef<HTMLButtonElement>(null);
  const headerPtrTextRef = useRef<HTMLSpanElement>(null);
  const canvasSyncPillRef = useRef<HTMLDivElement>(null);
  const canvasSyncTextRef = useRef<HTMLSpanElement>(null);
  const canvasSyncCoordsRef = useRef<HTMLSpanElement>(null);
  const lastServerSigRef = useRef<string | null>(null);
  const cachedSlideRectsRef = useRef<{ frameRect: Rect2D; contentRect: Rect2D } | null>(null);
  const slideRectsDirtyRef = useRef(true);
  const splitDragRafRef = useRef<number | null>(null);

  const mountedRef = useRef(true);
  const restoringMirrorRef = useRef(false);
  const recordingPendingRef = useRef(false);
  const togglingFillRef = useRef(false);
  const prevTempUnmirrorRef = useRef(false);
  const displayMenuOpenRef = useRef(false);
  displayMenuOpenRef.current = displayMenuOpen;
  const migratedCheckDoneRef = useRef(false);
  const pendingPrefsRef = useRef({
    theme: 0,
    fontSize: 0,
    scriptLayout: 0,
    pointerMode: 0,
    pointerStyle: 0,
    splitRatio: 0,
    slideStripOpen: 0,
    fillScreen: 0,
  });

  const fontSizeRef = useRef(fontSize);
  fontSizeRef.current = fontSize;
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const scriptLayoutRef = useRef(scriptLayout);
  scriptLayoutRef.current = scriptLayout;
  const pointerModeRef = useRef<StagePointerMode>(pointerMode);
  pointerModeRef.current = pointerMode;
  const pointerStyleRef = useRef<StagePointerStyle>(pointerStyle);
  pointerStyleRef.current = pointerStyle;
  const lastActivePointerModeRef = useRef<'hover' | 'press'>('hover');
  const splitRatioRef = useRef(splitRatio);
  splitRatioRef.current = splitRatio;
  const slideStripOpenRef = useRef(slideStripOpen);
  slideStripOpenRef.current = slideStripOpen;
  const windowFilledRef = useRef(windowFilled);
  windowFilledRef.current = windowFilled;

  const splitDragRef = useRef<{
    pointerId: number;
    startRatio: number;
    latestRatio: number;
    wsLeft: number;
    wsWidth: number;
  } | null>(null);

  const recAnchorRef = useRef<{ elapsedSec: number; receivedAt: number }>({
    elapsedSec: 0,
    receivedAt: Date.now(),
  });

  // Live pointer capture refs (zero React re-renders during 60fps mouse motion).
  const lastSentPointerRef = useRef<StagePointerPayload | null>(null);
  const pendingPointerRef = useRef<{ payload: StagePointerPayload; localX: number; localY: number } | null>(null);
  const pointerRafRef = useRef<number | null>(null);
  const pointerIdleTimerRef = useRef<number | null>(null);
  const activeDragPointerIdRef = useRef<number | null>(null);

  const isMac = api.platform === 'darwin';
  const isWin = api.platform === 'win32';

  const applyServerState = useCallback((next: PresenterState) => {
    const nextSig = JSON.stringify(next);
    if (nextSig === lastServerSigRef.current) return;
    lastServerSigRef.current = nextSig;
    setState(next);

    const serverTheme: ConsoleTheme =
      next.console?.theme ?? (next.appearance.style === 'light' ? 'light' : 'dark');
    const serverFontSize = clampFontSize(next.console?.fontSize ?? 20);
    const serverLayout: ScriptLayout =
      next.prompter?.scriptLayout ?? next.appearance.scriptLayout ?? 'beats';

    let migratedPatch: PresenterPrefsPatch | null = null;
    if (!migratedCheckDoneRef.current) {
      migratedCheckDoneRef.current = true;
      let alreadyMigrated = false;
      try {
        alreadyMigrated = localStorage.getItem(STORAGE_MIGRATED_KEY) === '1';
      } catch {
        alreadyMigrated = true;
      }
      if (!alreadyMigrated) {
        const legacy = readLegacyConsolePrefs();
        if (!next.hasStoredConsolePrefs && legacy) {
          migratedPatch = legacy;
          if (legacy.console?.theme) {
            pendingPrefsRef.current.theme += 1;
            themeRef.current = legacy.console.theme;
            setTheme(legacy.console.theme);
          }
          if (typeof legacy.console?.fontSize === 'number') {
            pendingPrefsRef.current.fontSize += 1;
            fontSizeRef.current = legacy.console.fontSize;
            setFontSize(legacy.console.fontSize);
          }
          if (legacy.prompter?.scriptLayout) {
            pendingPrefsRef.current.scriptLayout += 1;
            scriptLayoutRef.current = legacy.prompter.scriptLayout;
            setScriptLayout(legacy.prompter.scriptLayout);
          }
          void api
            .presenterUpdatePrefs(legacy)
            .catch(() => {})
            .finally(() => {
              if (legacy.console?.theme) {
                pendingPrefsRef.current.theme = Math.max(0, pendingPrefsRef.current.theme - 1);
              }
              if (typeof legacy.console?.fontSize === 'number') {
                pendingPrefsRef.current.fontSize = Math.max(0, pendingPrefsRef.current.fontSize - 1);
              }
              if (legacy.prompter?.scriptLayout) {
                pendingPrefsRef.current.scriptLayout = Math.max(0, pendingPrefsRef.current.scriptLayout - 1);
              }
            });
        }
        clearLegacyConsolePrefs();
      }
    }

    if (!migratedPatch?.console?.theme && pendingPrefsRef.current.theme === 0) {
      themeRef.current = serverTheme;
      setTheme(serverTheme);
    }
    if (typeof migratedPatch?.console?.fontSize !== 'number' && pendingPrefsRef.current.fontSize === 0) {
      fontSizeRef.current = serverFontSize;
      setFontSize(serverFontSize);
    }
    if (!migratedPatch?.prompter?.scriptLayout && pendingPrefsRef.current.scriptLayout === 0) {
      scriptLayoutRef.current = serverLayout;
      setScriptLayout(serverLayout);
    }

    const serverPointerMode: StagePointerMode = next.pointer?.mode ?? 'hover';
    const serverPointerStyle: StagePointerStyle = next.pointer?.style ?? 'laser';
    if (pendingPrefsRef.current.pointerMode === 0) {
      pointerModeRef.current = serverPointerMode;
      setPointerMode(serverPointerMode);
      if (serverPointerMode !== 'off') {
        lastActivePointerModeRef.current = serverPointerMode;
      }
    }
    if (pendingPrefsRef.current.pointerStyle === 0) {
      pointerStyleRef.current = serverPointerStyle;
      setPointerStyle(serverPointerStyle);
    }

    const serverSplitRatio = clampPresenterSplitRatio(
      next.console?.splitRatio,
      PRESENTER_SPLIT_RATIO_DEFAULT,
    );
    if (pendingPrefsRef.current.splitRatio === 0 && !splitDragRef.current) {
      splitRatioRef.current = serverSplitRatio;
      setSplitRatio(serverSplitRatio);
    }

    const serverSlideStripOpen = Boolean(next.console?.slideStripOpen);
    if (pendingPrefsRef.current.slideStripOpen === 0) {
      slideStripOpenRef.current = serverSlideStripOpen;
      setSlideStripOpen(serverSlideStripOpen);
    }

    const serverWindowFilled =
      typeof next.windowFilled === 'boolean'
        ? next.windowFilled
        : (next.console?.fillScreen ?? true);
    if (pendingPrefsRef.current.fillScreen === 0) {
      windowFilledRef.current = serverWindowFilled;
      setWindowFilled(serverWindowFilled);
    }
  }, []);

  useEffect(() => {
    let disposed = false;
    let receivedPush = false;
    api
      .getPresenterState()
      .then((initial) => {
        if (!disposed && !receivedPush && initial) applyServerState(initial);
      })
      .catch(() => {});
    const off = api.onPresenterState((next) => {
      receivedPush = true;
      applyServerState(next);
    });
    return () => {
      disposed = true;
      off();
    };
  }, [applyServerState]);

  useEffect(() => {
    return api.onPresenterScroll?.((deltaPx) => {
      const el = stageRef.current;
      if (!el || typeof deltaPx !== 'number' || !Number.isFinite(deltaPx)) return;
      el.scrollBy({ top: deltaPx, behavior: 'smooth' });
    });
  }, []);

  useEffect(() => {
    if (!displayMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (displayMenuRef.current && !displayMenuRef.current.contains(e.target as Node)) {
        setDisplayMenuOpen(false);
      }
    };
    const onBlur = () => setDisplayMenuOpen(false);
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('blur', onBlur);
    };
  }, [displayMenuOpen]);

  useEffect(() => {
    if (!isWin) return;
    void api.getWindowMaximized?.().then((v) => setMaximized(Boolean(v))).catch(() => {});
    return api.onWindowMaximized?.((v) => setMaximized(Boolean(v)));
  }, [isWin]);

  // Live 1s ticking recording timer anchored to server `recording.elapsedSec`.
  const recordingActive = Boolean(state?.recording?.active);
  const recordingBusy = Boolean(state?.recording?.busy);
  const recordingElapsedServer = state?.recording?.elapsedSec ?? 0;

  useEffect(() => {
    if (!recordingActive) {
      recAnchorRef.current = { elapsedSec: 0, receivedAt: Date.now() };
      setRecDisplaySec(0);
      return;
    }
    const safeElapsed = Math.max(0, Math.floor(recordingElapsedServer));
    recAnchorRef.current = { elapsedSec: safeElapsed, receivedAt: Date.now() };
    setRecDisplaySec(safeElapsed);
    if (recordingBusy) return;
    const timer = window.setInterval(() => {
      const { elapsedSec, receivedAt } = recAnchorRef.current;
      setRecDisplaySec(Math.max(0, elapsedSec + Math.floor((Date.now() - receivedAt) / 1000)));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [recordingActive, recordingBusy, recordingElapsedServer]);

  // Load PDF once when presenting a PDF or synced external PPTX deck.
  const stageKind: 'html' | 'pdf' = state?.stage?.kind === 'html' && state.stage.htmlUrl ? 'html' : 'pdf';
  const pdfSourceKey = stageKind === 'pdf' && state?.stage ? `${state.stage.sourcePath}:${state.stage.pdfVersion}` : '';

  useEffect(() => {
    setPdfDoc(null);
    if (!pdfSourceKey) return;
    let cancelled = false;
    let loadingTask: PDFDocumentLoadingTask | null = null;
    let loaded: PDFDocumentProxy | null = null;

    Promise.all([api.readStagePdf(), loadPdfJs()])
      .then(([data, pdfjs]) => {
        if (cancelled || !data) return null;
        loadingTask = openPdf(pdfjs, data);
        return loadingTask.promise;
      })
      .then((doc) => {
        if (!doc) return;
        loaded = doc;
        if (cancelled) void doc.destroy();
        else setPdfDoc(doc);
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      if (loaded) void loaded.destroy();
      else if (loadingTask) void loadingTask.destroy();
    };
  }, [pdfSourceKey]);

  const adjustFont = useCallback((delta: number) => {
    const next = clampFontSize(fontSizeRef.current + delta);
    if (next === fontSizeRef.current) return;
    fontSizeRef.current = next;
    setFontSize(next);
    pendingPrefsRef.current.fontSize += 1;
    void api
      .presenterUpdatePrefs({ console: { fontSize: next } })
      .catch(() => {})
      .finally(() => {
        pendingPrefsRef.current.fontSize = Math.max(0, pendingPrefsRef.current.fontSize - 1);
      });
  }, []);

  const selectTheme = useCallback((next: ConsoleTheme) => {
    if (next === themeRef.current) return;
    themeRef.current = next;
    setTheme(next);
    pendingPrefsRef.current.theme += 1;
    void api
      .presenterUpdatePrefs({ console: { theme: next } })
      .catch(() => {})
      .finally(() => {
        pendingPrefsRef.current.theme = Math.max(0, pendingPrefsRef.current.theme - 1);
      });
  }, []);

  const selectScriptLayout = useCallback((next: ScriptLayout) => {
    if (next === scriptLayoutRef.current) return;
    scriptLayoutRef.current = next;
    setScriptLayout(next);
    pendingPrefsRef.current.scriptLayout += 1;
    void api
      .presenterUpdatePrefs({ prompter: { scriptLayout: next } })
      .catch(() => {})
      .finally(() => {
        pendingPrefsRef.current.scriptLayout = Math.max(0, pendingPrefsRef.current.scriptLayout - 1);
      });
  }, []);

  const persistSplitRatio = useCallback((rawRatio: number) => {
    const clamped = clampPresenterSplitRatio(rawRatio, PRESENTER_SPLIT_RATIO_DEFAULT);
    splitRatioRef.current = clamped;
    setSplitRatio(clamped);
    pendingPrefsRef.current.splitRatio += 1;
    void api
      .presenterUpdatePrefs({ console: { splitRatio: clamped } })
      .catch(() => {})
      .finally(() => {
        pendingPrefsRef.current.splitRatio = Math.max(0, pendingPrefsRef.current.splitRatio - 1);
      });
  }, []);

  const toggleSlideStrip = useCallback(() => {
    const next = !slideStripOpenRef.current;
    slideStripOpenRef.current = next;
    setSlideStripOpen(next);
    pendingPrefsRef.current.slideStripOpen += 1;
    void api
      .presenterUpdatePrefs({ console: { slideStripOpen: next } })
      .catch(() => {})
      .finally(() => {
        pendingPrefsRef.current.slideStripOpen = Math.max(0, pendingPrefsRef.current.slideStripOpen - 1);
      });
  }, []);

  const setMode = useCallback((next: CardMode) => {
    void api.setMode(next).catch(() => {});
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const active = Boolean(state?.tempUnmirrorActive);
    if (prevTempUnmirrorRef.current && !active) {
      setInlineNotice((cur) => (cur?.kind === 'mirror' ? null : cur));
    }
    prevTempUnmirrorRef.current = active;
  }, [state?.tempUnmirrorActive]);

  const handleRestoreTempMirror = useCallback(async () => {
    if (restoringMirrorRef.current) return;
    restoringMirrorRef.current = true;
    setRestoringMirror(true);
    setInlineNotice((cur) => (cur?.kind === 'mirror' ? null : cur));
    setDisplayMenuOpen(false);
    try {
      const res = await api.restoreTempMirrorMode();
      if (!mountedRef.current) return;
      if (!res || !res.ok) {
        const detail =
          typeof res?.error === 'string' && res.error.trim() ? res.error.trim() : undefined;
        setInlineNotice({
          kind: 'mirror',
          message: tr('恢复屏幕镜像失败，请在系统显示设置中手动开启镜像'),
          detail,
        });
      }
    } catch (err) {
      if (mountedRef.current) {
        const detail = cleanRpcError(err) || undefined;
        setInlineNotice({
          kind: 'mirror',
          message: tr('恢复屏幕镜像失败，请在系统显示设置中手动开启镜像'),
          detail,
        });
      }
    } finally {
      restoringMirrorRef.current = false;
      if (mountedRef.current) setRestoringMirror(false);
    }
  }, []);

  const handleToggleRecording = useCallback(async () => {
    if (recordingPendingRef.current || state?.recording?.busy) return;
    recordingPendingRef.current = true;
    setRecordingPending(true);
    setInlineNotice((cur) => (cur?.kind === 'recording' ? null : cur));
    try {
      if (state?.recording?.active) {
        await api.stopMeetingRecording();
      } else {
        const res = await api.startMeetingRecording({
          mode: state?.recording?.mode || 'offline',
          title: state?.deckName || undefined,
        });
        if (res === null && mountedRef.current) {
          setInlineNotice({
            kind: 'recording',
            message: tr('录音操作失败'),
          });
        }
      }
    } catch (err) {
      if (mountedRef.current) {
        const detail = cleanRpcError(err) || undefined;
        setInlineNotice({
          kind: 'recording',
          message: tr('录音操作失败'),
          detail,
        });
      }
    } finally {
      recordingPendingRef.current = false;
      if (mountedRef.current) setRecordingPending(false);
    }
  }, [state?.deckName, state?.recording?.active, state?.recording?.busy, state?.recording?.mode]);

  const toggleBlackout = useCallback(() => {
    api.stageSetBlackout?.(!state?.blackout);
  }, [state?.blackout]);

  const pointerSyncEligible = Boolean(state && state.pointerSyncEligible !== false);
  const pointerActive = pointerSyncEligible && !state?.blackout && pointerMode !== 'off';
  const pointerSyncEligibleRef = useRef(pointerSyncEligible);
  pointerSyncEligibleRef.current = pointerSyncEligible;
  const pointerActiveRef = useRef(pointerActive);
  pointerActiveRef.current = pointerActive;

  const cancelPendingPointerRaf = useCallback(() => {
    if (pointerRafRef.current !== null) {
      window.cancelAnimationFrame(pointerRafRef.current);
      pointerRafRef.current = null;
    }
    pendingPointerRef.current = null;
  }, []);

  const clearPointerIdleTimer = useCallback(() => {
    if (pointerIdleTimerRef.current !== null) {
      window.clearTimeout(pointerIdleTimerRef.current);
      pointerIdleTimerRef.current = null;
    }
  }, []);

  // Direct-DOM update for both the canvas header status pill and bottom-right glass pill (zero React re-renders).
  const updatePointerStatusDom = useCallback(
    (visible: boolean, pressed: boolean, nx?: number, ny?: number) => {
      const eligible = pointerSyncEligibleRef.current;
      const mode = pointerModeRef.current;
      const style = pointerStyleRef.current;
      const isOff = !eligible || mode === 'off';

      let statusLabel: string;
      if (isOff) {
        statusLabel = tr('指针已关闭 (L)');
      } else if (visible && pressed) {
        statusLabel = tr('按住高亮强调');
      } else if (visible) {
        statusLabel = tr('大屏实时同步中');
      } else if (mode === 'press') {
        statusLabel = tr('按住画布同步指针');
      } else {
        statusLabel = tr('激光笔就绪');
      }

      const headerBtn = headerPtrPillRef.current;
      const headerText = headerPtrTextRef.current;
      if (headerBtn) {
        headerBtn.classList.toggle('is-off', isOff);
        headerBtn.classList.toggle('is-on', !isOff);
        headerBtn.classList.toggle('is-live', !isOff && visible);
        headerBtn.classList.toggle('is-pressed', !isOff && visible && pressed);
        headerBtn.classList.toggle('is-cursor', style === 'cursor');
        headerBtn.classList.toggle('is-laser', style !== 'cursor');
      }
      if (headerText && headerText.textContent !== statusLabel) {
        headerText.textContent = statusLabel;
      }

      const syncBadge = canvasSyncPillRef.current;
      const syncText = canvasSyncTextRef.current;
      const syncCoords = canvasSyncCoordsRef.current;
      if (syncBadge) {
        syncBadge.classList.toggle('is-off', isOff);
        syncBadge.classList.toggle('is-live', !isOff && visible);
        syncBadge.classList.toggle('is-pressed', !isOff && visible && pressed);
        syncBadge.classList.toggle('is-cursor', style === 'cursor');
      }
      if (syncText && syncText.textContent !== statusLabel) {
        syncText.textContent = statusLabel;
      }
      if (syncCoords) {
        if (!isOff && visible && typeof nx === 'number' && typeof ny === 'number') {
          syncCoords.textContent = `${Math.round(nx * 100)}%, ${Math.round(ny * 100)}%`;
          syncCoords.hidden = false;
        } else {
          syncCoords.textContent = '';
          syncCoords.hidden = true;
        }
      }
    },
    [],
  );

  const updateEchoDom = useCallback(
    (
      visible: boolean,
      localX: number,
      localY: number,
      pressed: boolean,
      style: StagePointerStyle,
      nx?: number,
      ny?: number,
    ) => {
      const el = echoRef.current;
      if (el) {
        if (visible) {
          el.style.transform = `translate3d(${localX.toFixed(2)}px, ${localY.toFixed(2)}px, 0)`;
        }
        el.classList.toggle('is-visible', visible);
        el.classList.toggle('is-pressed', visible && pressed);
        el.dataset.style = style;
      }
      updatePointerStatusDom(visible, pressed, nx, ny);
    },
    [updatePointerStatusDom],
  );

  const emitPointerNow = useCallback(
    (payload: StagePointerPayload, localPos?: { x: number; y: number }, force = false) => {
      if (!force && !hasMeaningfulPointerChange(lastSentPointerRef.current, payload)) {
        return;
      }
      lastSentPointerRef.current = payload;
      api.sendPresenterPointer?.(payload);
      if (payload.visible && localPos) {
        updateEchoDom(true, localPos.x, localPos.y, payload.pressed, payload.style, payload.nx, payload.ny);
      } else if (!payload.visible) {
        updateEchoDom(false, 0, 0, false, payload.style);
      }

      clearPointerIdleTimer();
      if (payload.visible && !payload.pressed) {
        pointerIdleTimerRef.current = window.setTimeout(() => {
          pointerIdleTimerRef.current = null;
          const prev = lastSentPointerRef.current;
          if (!prev || !prev.visible || prev.pressed) return;
          const hiddenPayload: StagePointerPayload = {
            visible: false,
            nx: prev.nx,
            ny: prev.ny,
            pressed: false,
            style: prev.style,
          };
          lastSentPointerRef.current = hiddenPayload;
          api.sendPresenterPointer?.(hiddenPayload);
          updateEchoDom(false, 0, 0, false, prev.style);
        }, POINTER_IDLE_FADE_MS);
      }
    },
    [clearPointerIdleTimer, updateEchoDom],
  );

  const hidePointerNow = useCallback(
    (opts?: { nx?: number; ny?: number; force?: boolean }) => {
      cancelPendingPointerRaf();
      clearPointerIdleTimer();
      activeDragPointerIdRef.current = null;
      const prev = lastSentPointerRef.current;
      const style = pointerStyleRef.current;
      const payload: StagePointerPayload = {
        visible: false,
        nx: opts?.nx ?? prev?.nx ?? 0,
        ny: opts?.ny ?? prev?.ny ?? 0,
        pressed: false,
        style,
      };
      updateEchoDom(false, 0, 0, false, style);
      if (opts?.force || prev?.visible || hasMeaningfulPointerChange(prev, payload)) {
        lastSentPointerRef.current = payload;
        api.sendPresenterPointer?.(payload);
      }
    },
    [cancelPendingPointerRaf, clearPointerIdleTimer, updateEchoDom],
  );

  const schedulePointerEmit = useCallback(
    (payload: StagePointerPayload, localX: number, localY: number) => {
      if (!payload.visible) {
        hidePointerNow({ nx: payload.nx, ny: payload.ny });
        return;
      }
      const prev = lastSentPointerRef.current;
      const isStateTransition =
        !prev || !prev.visible || prev.pressed !== payload.pressed || prev.style !== payload.style;
      if (isStateTransition) {
        cancelPendingPointerRaf();
        emitPointerNow(payload, { x: localX, y: localY });
        return;
      }
      pendingPointerRef.current = { payload, localX, localY };
      if (pointerRafRef.current === null) {
        pointerRafRef.current = window.requestAnimationFrame(() => {
          pointerRafRef.current = null;
          const pending = pendingPointerRef.current;
          pendingPointerRef.current = null;
          if (!pending || !pointerActiveRef.current) return;
          emitPointerNow(pending.payload, { x: pending.localX, y: pending.localY });
        });
      }
    },
    [cancelPendingPointerRaf, emitPointerNow, hidePointerNow],
  );

  const invalidateSlideRects = useCallback(() => {
    slideRectsDirtyRef.current = true;
  }, []);

  const measureCurrentSlideRects = useCallback((): { frameRect: Rect2D; contentRect: Rect2D } | null => {
    const frameEl = currentFrameRef.current;
    if (!frameEl) return null;
    const rawFrameRect = frameEl.getBoundingClientRect();
    if (rawFrameRect.width <= 0 || rawFrameRect.height <= 0) return null;
    const frameRect: Rect2D = {
      left: rawFrameRect.left,
      top: rawFrameRect.top,
      width: rawFrameRect.width,
      height: rawFrameRect.height,
    };

    if (stageKind === 'pdf') {
      const canvasEl = frameEl.querySelector<HTMLCanvasElement>('.pr-slide-canvas');
      if (canvasEl) {
        const cRect = canvasEl.getBoundingClientRect();
        if (cRect.width > 0 && cRect.height > 0) {
          const baseRect: Rect2D = {
            left: cRect.left,
            top: cRect.top,
            width: cRect.width,
            height: cRect.height,
          };
          const result = {
            frameRect,
            contentRect:
              canvasEl.dataset.rendered === '1' && canvasEl.width > 0 && canvasEl.height > 0
                ? computeContainedRect(baseRect, canvasEl.width / canvasEl.height)
                : baseRect,
          };
          cachedSlideRectsRef.current = result;
          slideRectsDirtyRef.current = false;
          return result;
        }
      }
    }

    const result = {
      frameRect,
      contentRect: computeContainedRect(frameRect, STAGE_HTML_ASPECT_RATIO),
    };
    cachedSlideRectsRef.current = result;
    slideRectsDirtyRef.current = false;
    return result;
  }, [stageKind]);

  const getCurrentSlideRects = useCallback(
    (forceMeasure = false): { frameRect: Rect2D; contentRect: Rect2D } | null => {
      if (!forceMeasure && !slideRectsDirtyRef.current && cachedSlideRectsRef.current) {
        return cachedSlideRectsRef.current;
      }
      return measureCurrentSlideRects();
    },
    [measureCurrentSlideRects],
  );

  // Cache hero slide frame & content rects via ResizeObserver so raw pointermove never forces layout reflow.
  useEffect(() => {
    const frameEl = currentFrameRef.current;
    invalidateSlideRects();
    if (!frameEl || typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', invalidateSlideRects);
      return () => window.removeEventListener('resize', invalidateSlideRects);
    }
    const ro = new ResizeObserver(invalidateSlideRects);
    ro.observe(frameEl);
    window.addEventListener('resize', invalidateSlideRects);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', invalidateSlideRects);
    };
  }, [invalidateSlideRects]);

  useEffect(() => {
    invalidateSlideRects();
  }, [stageKind, pdfDoc, splitRatio, slideStripOpen, inlineNotice, windowFilled, state?.stage?.slide, invalidateSlideRects]);

  useEffect(() => {
    return () => {
      if (splitDragRafRef.current !== null) {
        window.cancelAnimationFrame(splitDragRafRef.current);
        splitDragRafRef.current = null;
      }
    };
  }, []);

  // Keep pointer status badges synchronized when mode/style/eligibility/locale changes.
  const activeUiLocale = uiLocale();
  useEffect(() => {
    const prev = lastSentPointerRef.current;
    updatePointerStatusDom(
      Boolean(pointerActive && prev?.visible),
      Boolean(pointerActive && prev?.visible && prev.pressed),
      prev?.nx,
      prev?.ny,
    );
  }, [pointerActive, pointerMode, pointerStyle, pointerSyncEligible, activeUiLocale, updatePointerStatusDom]);

  // Anti-ghosting guards: blackout, ineligible display topology, mode switched off, popover open, blur, hidden, unmount.
  useEffect(() => {
    if (!pointerActive || displayMenuOpen) {
      hidePointerNow({ force: true });
    }
  }, [pointerActive, displayMenuOpen, hidePointerNow]);

  useEffect(() => {
    const onBlur = () => hidePointerNow({ force: true });
    const onVisibilityChange = () => {
      if (document.hidden) hidePointerNow({ force: true });
    };
    window.addEventListener('blur', onBlur);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('blur', onBlur);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      hidePointerNow({ force: true });
    };
  }, [hidePointerNow]);

  const toggleFillScreen = useCallback(async () => {
    if (togglingFillRef.current) return;
    togglingFillRef.current = true;
    setTogglingFill(true);
    setInlineNotice((cur) => (cur?.kind === 'window' ? null : cur));
    hidePointerNow({ force: true });
    const prevFilled = windowFilledRef.current;
    const targetFilled = !prevFilled;
    windowFilledRef.current = targetFilled;
    setWindowFilled(targetFilled);
    pendingPrefsRef.current.fillScreen += 1;
    try {
      const resolved = await api.presenterSetFillScreen(targetFilled);
      if (mountedRef.current && typeof resolved === 'boolean') {
        windowFilledRef.current = resolved;
        setWindowFilled(resolved);
      }
    } catch (err) {
      if (mountedRef.current) {
        windowFilledRef.current = prevFilled;
        setWindowFilled(prevFilled);
        const detail = cleanRpcError(err) || undefined;
        setInlineNotice({
          kind: 'window',
          message: tr('切换窗口模式失败'),
          detail,
        });
      }
    } finally {
      pendingPrefsRef.current.fillScreen = Math.max(0, pendingPrefsRef.current.fillScreen - 1);
      togglingFillRef.current = false;
      if (mountedRef.current) setTogglingFill(false);
    }
  }, [hidePointerNow]);

  const selectPointerMode = useCallback(
    (next: StagePointerMode) => {
      if (next !== 'off') {
        lastActivePointerModeRef.current = next;
      }
      if (next === pointerModeRef.current) return;
      pointerModeRef.current = next;
      setPointerMode(next);
      if (next === 'off') {
        hidePointerNow({ force: true });
      }
      pendingPrefsRef.current.pointerMode += 1;
      void api
        .setStagePointerPrefs({ mode: next })
        .catch(() => {})
        .finally(() => {
          pendingPrefsRef.current.pointerMode = Math.max(0, pendingPrefsRef.current.pointerMode - 1);
        });
    },
    [hidePointerNow],
  );

  const selectPointerStyle = useCallback((next: StagePointerStyle) => {
    if (next === pointerStyleRef.current) return;
    pointerStyleRef.current = next;
    setPointerStyle(next);
    pendingPrefsRef.current.pointerStyle += 1;
    void api
      .setStagePointerPrefs({ style: next })
      .catch(() => {})
      .finally(() => {
        pendingPrefsRef.current.pointerStyle = Math.max(0, pendingPrefsRef.current.pointerStyle - 1);
      });
  }, []);

  const activatePointerStyle = useCallback(
    (style: StagePointerStyle) => {
      const wasOff = pointerModeRef.current === 'off';
      const nextMode = wasOff
        ? lastActivePointerModeRef.current === 'press'
          ? 'press'
          : 'hover'
        : pointerModeRef.current;
      const styleChanged = style !== pointerStyleRef.current;
      if (!wasOff && !styleChanged) return;

      pointerStyleRef.current = style;
      setPointerStyle(style);
      if (wasOff) {
        pointerModeRef.current = nextMode;
        setPointerMode(nextMode);
      }

      const patch: Partial<{ mode: StagePointerMode; style: StagePointerStyle }> = {};
      if (styleChanged) {
        patch.style = style;
        pendingPrefsRef.current.pointerStyle += 1;
      }
      if (wasOff) {
        patch.mode = nextMode;
        pendingPrefsRef.current.pointerMode += 1;
      }

      void api
        .setStagePointerPrefs(patch)
        .catch(() => {})
        .finally(() => {
          if (styleChanged) {
            pendingPrefsRef.current.pointerStyle = Math.max(0, pendingPrefsRef.current.pointerStyle - 1);
          }
          if (wasOff) {
            pendingPrefsRef.current.pointerMode = Math.max(0, pendingPrefsRef.current.pointerMode - 1);
          }
        });
    },
    [],
  );

  const togglePointerQuick = useCallback(() => {
    if (pointerModeRef.current === 'off') {
      const resumeMode = lastActivePointerModeRef.current === 'press' ? 'press' : 'hover';
      selectPointerMode(resumeMode);
    } else {
      lastActivePointerModeRef.current = pointerModeRef.current;
      selectPointerMode('off');
    }
  }, [selectPointerMode]);

  // ── Resizable Split Handle Handlers (CSS Var + rAF Drag, Commit on pointerup) ──
  const handleSplitPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      const ws = workspaceRef.current;
      if (!ws) return;
      const rect = ws.getBoundingClientRect();
      if (rect.width <= 0) return;
      e.preventDefault();
      hidePointerNow({ force: true });
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {}
      splitDragRef.current = {
        pointerId: e.pointerId,
        startRatio: splitRatioRef.current,
        latestRatio: splitRatioRef.current,
        wsLeft: rect.left,
        wsWidth: rect.width,
      };
      setIsDraggingSplit(true);
    },
    [hidePointerNow],
  );

  const handleSplitPointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const drag = splitDragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    if (drag.wsWidth <= 0) return;
    const rawPct = ((e.clientX - drag.wsLeft) / drag.wsWidth) * 100;
    const clamped = clampPresenterSplitRatio(rawPct, drag.latestRatio);
    if (clamped !== drag.latestRatio) {
      drag.latestRatio = clamped;
      splitRatioRef.current = clamped;
      if (splitDragRafRef.current === null) {
        splitDragRafRef.current = window.requestAnimationFrame(() => {
          splitDragRafRef.current = null;
          const active = splitDragRef.current;
          if (!active) return;
          workspaceRef.current?.style.setProperty('--pr-split-pct', `${active.latestRatio}%`);
          splitHandleRef.current?.setAttribute('aria-valuenow', String(active.latestRatio));
        });
      }
    }
  }, []);

  const finishSplitDrag = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const drag = splitDragRef.current;
      if (!drag || drag.pointerId !== e.pointerId) return;
      splitDragRef.current = null;
      if (splitDragRafRef.current !== null) {
        window.cancelAnimationFrame(splitDragRafRef.current);
        splitDragRafRef.current = null;
      }
      workspaceRef.current?.style.setProperty('--pr-split-pct', `${drag.latestRatio}%`);
      invalidateSlideRects();
      setIsDraggingSplit(false);
      try {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      } catch {}
      if (drag.latestRatio !== drag.startRatio) {
        persistSplitRatio(drag.latestRatio);
      }
    },
    [invalidateSlideRects, persistSplitRatio],
  );

  const handleSplitDoubleClick = useCallback(() => {
    hidePointerNow({ force: true });
    persistSplitRatio(PRESENTER_SPLIT_RATIO_DEFAULT);
  }, [hidePointerNow, persistSplitRatio]);

  const handleSplitKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        e.stopPropagation();
        hidePointerNow({ force: true });
        persistSplitRatio(splitRatioRef.current - 2);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        e.stopPropagation();
        hidePointerNow({ force: true });
        persistSplitRatio(splitRatioRef.current + 2);
      } else if (e.key === 'Home') {
        e.preventDefault();
        e.stopPropagation();
        hidePointerNow({ force: true });
        persistSplitRatio(PRESENTER_SPLIT_RATIO_DEFAULT);
      }
    },
    [hidePointerNow, persistSplitRatio],
  );

  const handleSelectFocusPreset = useCallback(
    (targetRatio: number) => {
      hidePointerNow({ force: true });
      persistSplitRatio(targetRatio);
    },
    [hidePointerNow, persistSplitRatio],
  );

  // ── Live Stage Canvas Pointer Handlers ─────────────────────────────────────
  const handleOverlayPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!pointerActiveRef.current || displayMenuOpenRef.current) return;
      if (e.button !== 0) return;
      e.preventDefault();
      const rects = getCurrentSlideRects(true);
      if (!rects) return;
      const pt = clientPointToNormalized(e.clientX, e.clientY, rects.contentRect);
      if (!pt.inside) {
        hidePointerNow({ nx: pt.nx, ny: pt.ny });
        return;
      }
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
        activeDragPointerIdRef.current = e.pointerId;
      } catch {}
      const clientPt = normalizedToClientPoint(pt.nx, pt.ny, rects.contentRect);
      const localX = clientPt.x - rects.frameRect.left;
      const localY = clientPt.y - rects.frameRect.top;
      cancelPendingPointerRaf();
      emitPointerNow(
        {
          visible: true,
          nx: pt.nx,
          ny: pt.ny,
          pressed: true,
          style: pointerStyleRef.current,
        },
        { x: localX, y: localY },
      );
    },
    [cancelPendingPointerRaf, emitPointerNow, getCurrentSlideRects, hidePointerNow],
  );

  const handleOverlayPointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!pointerActiveRef.current || displayMenuOpenRef.current) return;
      const mode = pointerModeRef.current;
      const isCapturingThis = activeDragPointerIdRef.current === e.pointerId;
      const primaryDown = (e.buttons & 1) === 1;

      if (mode === 'press') {
        if (!isCapturingThis && !primaryDown) return;
        if (!primaryDown) {
          hidePointerNow();
          return;
        }
        const rects = getCurrentSlideRects();
        if (!rects) {
          hidePointerNow();
          return;
        }
        const pt = clientPointToNormalized(e.clientX, e.clientY, rects.contentRect, { clamp: true });
        if (!pt.inside) {
          hidePointerNow();
          return;
        }
        const clientPt = normalizedToClientPoint(pt.nx, pt.ny, rects.contentRect);
        schedulePointerEmit(
          {
            visible: true,
            nx: pt.nx,
            ny: pt.ny,
            pressed: true,
            style: pointerStyleRef.current,
          },
          clientPt.x - rects.frameRect.left,
          clientPt.y - rects.frameRect.top,
        );
        return;
      }

      // Hover mode
      const rects = getCurrentSlideRects();
      if (!rects) {
        hidePointerNow();
        return;
      }
      if (isCapturingThis && !primaryDown) {
        activeDragPointerIdRef.current = null;
      }
      const clamp = primaryDown && isCapturingThis;
      const pt = clientPointToNormalized(e.clientX, e.clientY, rects.contentRect, { clamp });
      if (!pt.inside) {
        hidePointerNow({ nx: pt.nx, ny: pt.ny });
        return;
      }
      const clientPt = normalizedToClientPoint(pt.nx, pt.ny, rects.contentRect);
      schedulePointerEmit(
        {
          visible: true,
          nx: pt.nx,
          ny: pt.ny,
          pressed: primaryDown,
          style: pointerStyleRef.current,
        },
        clientPt.x - rects.frameRect.left,
        clientPt.y - rects.frameRect.top,
      );
    },
    [getCurrentSlideRects, hidePointerNow, schedulePointerEmit],
  );

  const handleOverlayPointerUp = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (activeDragPointerIdRef.current === e.pointerId) {
        activeDragPointerIdRef.current = null;
        try {
          if (e.currentTarget.hasPointerCapture(e.pointerId)) {
            e.currentTarget.releasePointerCapture(e.pointerId);
          }
        } catch {}
      }
      if (!pointerActiveRef.current || pointerModeRef.current === 'press') {
        hidePointerNow();
        return;
      }
      const rects = getCurrentSlideRects();
      if (!rects) {
        hidePointerNow();
        return;
      }
      const pt = clientPointToNormalized(e.clientX, e.clientY, rects.contentRect);
      if (!pt.inside) {
        hidePointerNow({ nx: pt.nx, ny: pt.ny });
        return;
      }
      const clientPt = normalizedToClientPoint(pt.nx, pt.ny, rects.contentRect);
      cancelPendingPointerRaf();
      emitPointerNow(
        {
          visible: true,
          nx: pt.nx,
          ny: pt.ny,
          pressed: false,
          style: pointerStyleRef.current,
        },
        { x: clientPt.x - rects.frameRect.left, y: clientPt.y - rects.frameRect.top },
      );
    },
    [cancelPendingPointerRaf, emitPointerNow, getCurrentSlideRects, hidePointerNow],
  );

  const handleOverlayPointerCancel = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (activeDragPointerIdRef.current === e.pointerId) {
        activeDragPointerIdRef.current = null;
      }
      hidePointerNow();
    },
    [hidePointerNow],
  );

  const handleOverlayLostCapture = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (activeDragPointerIdRef.current === e.pointerId) {
        activeDragPointerIdRef.current = null;
        hidePointerNow();
      }
    },
    [hidePointerNow],
  );

  const handleOverlayPointerLeave = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (activeDragPointerIdRef.current === e.pointerId && (e.buttons & 1) === 1) {
        return;
      }
      hidePointerNow();
    },
    [hidePointerNow],
  );

  const slides = state?.slides ?? [];
  const currentSlideNum = state?.stage?.slide ?? state?.slide?.index ?? 1;
  const totalSlides = state?.stage?.total ?? slides.length ?? 1;
  const firstVisible = slides[0]?.index ?? 1;
  const lastVisible = slides[slides.length - 1]?.index ?? totalSlides;
  const currentSummary = slides.find((s) => s.index === currentSlideNum) ?? null;

  // Anti-ghosting: clear live pointer echo on slide transitions.
  useEffect(() => {
    hidePointerNow({ force: true });
  }, [currentSlideNum, hidePointerNow]);

  // Reset reading scroll to top when changing slides or switching mode.
  useEffect(() => {
    stageRef.current?.scrollTo({ top: 0 });
  }, [currentSlideNum, state?.mode]);

  // Full keyboard & hardware presenter clicker bindings routed straight to StagePlayer.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (
        (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') &&
        target?.closest(
          'button, a, [role="button"], [role="menuitem"], [role="switch"], [role="tab"], [role="radio"], [role="separator"]',
        )
      ) {
        return;
      }
      if (
        (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home') &&
        target?.closest('[role="separator"]')
      ) {
        return;
      }
      if (e.key === 'Escape') {
        if (displayMenuOpenRef.current) {
          e.preventDefault();
          e.stopPropagation();
          setDisplayMenuOpen(false);
          return;
        }
        e.preventDefault();
        api.closeStage();
        return;
      }
      if (e.key === 'b' || e.key === 'B' || e.key === '.') {
        e.preventDefault();
        api.stageSetBlackout?.(!state?.blackout);
        return;
      }
      if (e.key === 'l' || e.key === 'L') {
        if (pointerSyncEligibleRef.current) {
          e.preventDefault();
          togglePointerQuick();
        }
        return;
      }
      if (e.key === 'f' || e.key === 'F') {
        e.preventDefault();
        void toggleFillScreen();
        return;
      }
      if (e.key === 'g' || e.key === 'G') {
        e.preventDefault();
        toggleSlideStrip();
        return;
      }
      if (e.key === '1') {
        e.preventDefault();
        setMode('guidance');
        return;
      }
      if (e.key === '2') {
        e.preventDefault();
        setMode('verbatim');
        return;
      }
      if (e.key === '=' || e.key === '+') {
        e.preventDefault();
        adjustFont(2);
        return;
      }
      if (e.key === '-') {
        e.preventDefault();
        adjustFont(-2);
        return;
      }
      if (state?.blackout) {
        e.preventDefault();
        api.stageSetBlackout?.(false);
        return;
      }
      switch (e.key) {
        case 'ArrowRight':
        case 'ArrowDown':
        case 'PageDown':
        case ' ':
        case 'Enter':
        case 'n':
        case 'N':
        case 'j':
        case 'J':
          e.preventDefault();
          api.stageStep(1);
          break;
        case 'ArrowLeft':
        case 'ArrowUp':
        case 'PageUp':
        case 'Backspace':
        case 'p':
        case 'P':
        case 'k':
        case 'K':
          e.preventDefault();
          api.stageStep(-1);
          break;
        case 'Home':
          e.preventDefault();
          api.stageGoTo(firstVisible);
          break;
        case 'End':
          e.preventDefault();
          api.stageGoTo(lastVisible);
          break;
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    adjustFont,
    firstVisible,
    lastVisible,
    setMode,
    state?.blackout,
    toggleFillScreen,
    togglePointerQuick,
    toggleSlideStrip,
  ]);

  const pace = state?.pace ?? null;
  const showClock = state?.paceSettings?.showClock !== false;
  const shouldShowClock = Boolean(pace && (showClock || paceNeedsLook(pace)));
  const paceOver = Boolean(pace && pace.remainingSec < 0);
  const paceBehind = Boolean(pace && pace.segment === 'talk' && (pace.level === 'behind' || pace.level === 'critical'));
  const paceClockText = !pace
    ? null
    : pace.phase === 'ready'
      ? tr('{0} 分钟', Math.max(1, Math.round(pace.talkSec / 60)))
      : hudClock(pace.remainingSec);

  const planNeedlePct = useMemo(() => computePlanNeedlePercent(slides, pace), [slides, pace]);

  const hiddenSlidesKey = state?.stage?.hiddenSlides?.length ? state.stage.hiddenSlides.join(',') : '';
  const stableHiddenSlides = useMemo(
    () => state?.stage?.hiddenSlides,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [hiddenSlidesKey],
  );

  // Stabilize slide reference across 1Hz pace/recording ticks so memoized reading & watch-out panes skip re-renders.
  const stableSlideRef = useRef<PresenterState['slide']>(null);
  const rawSlide = state?.slide ?? null;
  if (!samePresenterSlide(stableSlideRef.current, rawSlide)) {
    stableSlideRef.current = rawSlide;
  }
  const stableSlide = stableSlideRef.current;

  const cards = stableSlide?.cards ?? null;
  const keyFacts = cards?.guidance.keyFacts ?? EMPTY_KEY_FACTS;
  const transitionCue = cards?.guidance.transition?.trim() ?? '';

  const curTitle = stableSlide?.title?.trim() || currentSummary?.title || tr('第 {0} 页', currentSlideNum);
  const slideBudgetSec = currentSummary?.budgetSec ?? pace?.slideBudgetSec ?? 0;
  const slideSpentSec = currentSummary?.spentSec ?? pace?.slideSpentSec ?? 0;
  const slideOverBudget = slideBudgetSec > 0 && slideSpentSec > slideBudgetSec;
  const slidePriority = stableSlide?.trim?.priority ?? currentSummary?.priority;
  const paceHintText = pace?.hint?.text ?? null;
  const paceHintUrgent = Boolean(pace?.hint?.urgent);

  const captionSlide = hoveredSlide ?? currentSummary;
  const footerCaption = captionSlide
    ? `P${captionSlide.index} · ${captionSlide.title}${captionSlide.budgetSec > 0 ? tr('（预算 {0}{1}）', formatMMSS(captionSlide.budgetSec), captionSlide.priority === 'optional' ? (' ' + tr('· 可略过')) : '') : ''}`
    : `P${currentSlideNum} · ${curTitle}`;

  const totalBudget = useMemo(() => slides.reduce((sum, s) => sum + s.budgetSec, 0), [slides]);

  const displays = state?.topology?.displays ?? [];
  const safeDisplayIds = state?.topology?.safeDisplayIds ?? [];
  const hasMirroredDisplay =
    (state?.topology?.mirroredDisplayIds?.length ?? 0) > 0 ||
    displays.some((d) => d.isMirrored) ||
    state?.topology?.probeStatus === 'unknown';
  const canSwapDisplays =
    displays.length === 2 &&
    !hasMirroredDisplay &&
    safeDisplayIds.length === 2 &&
    state?.resolvedStageDisplayId != null &&
    state?.resolvedPrompterDisplayId != null &&
    state.resolvedStageDisplayId !== state.resolvedPrompterDisplayId;
  const swapDisabledTooltip = hasMirroredDisplay
    ? tr('目标屏幕处于镜像状态，为防投屏泄露已阻止互换主副屏')
    : displays.length > 2
      ? t('多屏环境下请从上方直接选择放映屏与提词屏', 'Select Stage and Prompter displays directly above')
      : t('需要 2 块独立扩展屏幕才能互换', 'Requires 2 unmirrored extended displays');
  const activeStageDisplayId =
    state?.resolvedStageDisplayId ??
    (typeof state?.displayConfig?.stageDisplayId === 'number' ? state.displayConfig.stageDisplayId : null);
  const activePrompterDisplayId =
    state?.resolvedPrompterDisplayId ??
    (typeof state?.displayConfig?.prompterDisplayId === 'number' ? state.displayConfig.prompterDisplayId : null);
  const showMirrorWarnPill = Boolean(state?.prompterSafety?.warnOnly || state?.statusCode === 'mirror-override');

  const handleStripJump = useCallback((slideIndex: number) => {
    api.stageGoTo(slideIndex);
  }, []);

  const recDisabled = recordingPending || recordingBusy;
  const recTitle = recordingActive ? tr('停止录音') : tr('开始录音');
  const isGuidance = state?.mode === 'guidance';

  return (
    <div
      className={[
        'pr-app',
        isMac ? 'pr-app--mac platform-mac' : '',
        isWin ? 'pr-app--win platform-win' : '',
        isDraggingSplit ? 'is-dragging-split' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      data-theme={theme}
    >
      {/* ── 48px Calm Fullscreen Topbar ───────────────────────────────── */}
      <header className="pr-topbar">
        <div className="pr-topbar__left">
          <span className="pr-page-counter">
            <strong>P{String(currentSlideNum).padStart(2, '0')}</strong>
            <span>/ {totalSlides}</span>
          </span>

          {shouldShowClock && pace && paceClockText && (
            <>
              <span className="pr-vsep" aria-hidden="true" />
              <button
                type="button"
                className={`pr-pace-btn pr-no-drag ${pace.phase === 'paused' ? 'is-paused' : ''} ${paceOver ? 'is-over' : ''}`}
                title={pace.phase === 'paused' ? tr('继续计时') : pace.phase === 'ready' ? tr('开始计时') : tr('暂停计时')}
                onClick={(e) => {
                  e.currentTarget.blur();
                  void api.togglePace().catch(() => {});
                }}
              >
                <span
                  className={`pr-pace-dot ${
                    paceOver
                      ? 'is-over'
                      : pace.phase === 'ready'
                        ? 'is-ready'
                        : pace.phase === 'paused'
                          ? 'is-paused'
                          : `is-${pace.level}`
                  }`}
                  aria-hidden="true"
                />
                <span>{paceClockText}</span>
                {pace.phase === 'paused' && <span className="pr-pace-paused">{tr('暂停')}</span>}
                {pace.phase === 'talk' && pace.driftSec >= 25 && (
                  <span className={`pr-pace-drift ${paceOver ? 'is-over' : ''}`}>
                    {tr('落后 {0}s', Math.round(pace.driftSec))}
                  </span>
                )}
              </button>
            </>
          )}

          {/* Meeting Recording Toggle Pill (Scheme C) */}
          <span className="pr-vsep pr-rec-sep" aria-hidden="true" />
          <button
            type="button"
            className={`pr-rec-pill pr-no-drag ${recordingActive ? 'is-recording' : ''} ${recDisabled ? 'is-busy' : ''}`}
            disabled={recDisabled}
            aria-pressed={recordingActive}
            aria-label={recTitle}
            title={recTitle}
            onClick={(e) => {
              e.currentTarget.blur();
              void handleToggleRecording();
            }}
          >
            <span className="pr-rec-pill__dot" aria-hidden="true" />
            {recordingActive ? (
              <span className="pr-rec-pill__time">
                {recordingBusy ? tr('接入中…') : formatMMSS(recDisplaySec)}
              </span>
            ) : (
              <span className="pr-rec-pill__label">
                {recordingPending ? tr('接入中…') : tr('开始录音')}
              </span>
            )}
          </button>

          {state?.tempUnmirrorActive && (
            <button
              type="button"
              className="pr-temp-extend-pill pr-no-drag"
              role="status"
              disabled={restoringMirror}
              title={tr('已临时切扩展 · 结束放映自动还原镜像')}
              aria-label={tr('已临时切扩展 · 结束放映自动还原镜像')}
              onClick={(e) => {
                e.currentTarget.blur();
                setDisplayMenuOpen(true);
              }}
            >
              <span className="pr-temp-extend-pill__dot" aria-hidden="true" />
              <span className="pr-temp-extend-pill__label">{tr('已临时切扩展')}</span>
            </button>
          )}

          {showMirrorWarnPill && (
            <button
              type="button"
              className="pr-mirror-warn-pill pr-no-drag"
              role="status"
              title={tr('已临时允许在镜像屏显示提词（仅本次会话生效，屏幕变化将自动撤销）')}
              aria-label={tr('已临时允许在镜像屏显示提词（仅本次会话生效，屏幕变化将自动撤销）')}
              onClick={(e) => {
                e.currentTarget.blur();
                setDisplayMenuOpen(true);
              }}
            >
              <span className="pr-mirror-warn-pill__dot" aria-hidden="true" />
              <span className="pr-mirror-warn-pill__label">
                {t('镜像屏临时显示中', 'Mirrored display')}
              </span>
            </button>
          )}
        </div>

        {/* Center: Mode Switcher + Scheme C Focus Ratio Presets */}
        <div className="pr-topbar__center pr-no-drag">
          <div className="pr-seg" role="tablist" aria-label={tr('提词模式')}>
            <button
              type="button"
              role="tab"
              aria-selected={isGuidance}
              onClick={(e) => {
                e.currentTarget.blur();
                setMode('guidance');
              }}
            >
              <span>{tr('指导卡')}</span>
              <span className="pr-kbd-hint" aria-hidden="true">1</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={!isGuidance}
              onClick={(e) => {
                e.currentTarget.blur();
                setMode('verbatim');
              }}
            >
              <span>{tr('口播稿')}</span>
              <span className="pr-kbd-hint" aria-hidden="true">2</span>
            </button>
          </div>

          <div
            className="pr-seg pr-focus-presets"
            role="group"
            aria-label={tr('视图比例')}
          >
            {FOCUS_PRESETS.map((preset) => {
              const isActive = Math.abs(splitRatio - preset.ratio) <= 2;
              return (
                <button
                  key={preset.ratio}
                  type="button"
                  className={isActive ? 'is-on' : ''}
                  aria-pressed={isActive}
                  title={tr(preset.titleKey)}
                  onClick={(e) => {
                    e.currentTarget.blur();
                    handleSelectFocusPreset(preset.ratio);
                  }}
                >
                  {tr(preset.labelKey)}
                </button>
              );
            })}
          </div>
        </div>

        {/* Right: Compact Font + Blackout + Slide Strip + Display Popover + Fill Screen + End */}
        <div className="pr-topbar__right pr-no-drag">
          <div className="pr-topbar-font" role="group" aria-label={tr('正文字号')}>
            <button
              type="button"
              className="pr-topbar-font__btn"
              disabled={fontSize <= 16}
              title={tr('缩小字号 (-)')}
              aria-label={tr('缩小字号 (-)')}
              onClick={(e) => {
                e.currentTarget.blur();
                adjustFont(-2);
              }}
            >
              A-
            </button>
            <span className="pr-topbar-font__val">{fontSize}</span>
            <button
              type="button"
              className="pr-topbar-font__btn"
              disabled={fontSize >= 30}
              title={tr('放大字号 (+)')}
              aria-label={tr('放大字号 (+)')}
              onClick={(e) => {
                e.currentTarget.blur();
                adjustFont(2);
              }}
            >
              A+
            </button>
          </div>

          <button
            type="button"
            className={`pr-ghost pr-blackout-btn ${state?.blackout ? 'is-active' : ''}`}
            aria-pressed={Boolean(state?.blackout)}
            title={tr('观众大屏黑屏 / 恢复 (B)')}
            onClick={(e) => {
              e.currentTarget.blur();
              toggleBlackout();
            }}
          >
            <span>{state?.blackout ? tr('已黑屏') : tr('黑屏')}</span>
            <span className="pr-kbd-hint" aria-hidden="true">B</span>
          </button>

          <button
            type="button"
            className={`pr-ghost pr-strip-btn ${slideStripOpen ? 'is-active' : ''}`}
            aria-pressed={slideStripOpen}
            aria-label={slideStripOpen ? tr('收起跳页带 (G)') : tr('展开跳页带 (G)')}
            title={slideStripOpen ? tr('收起跳页带 (G)') : tr('展开跳页带 (G)')}
            onClick={(e) => {
              e.currentTarget.blur();
              toggleSlideStrip();
            }}
          >
            <svg className="pr-btn-icon" width="13" height="13" viewBox="0 0 14 14" aria-hidden="true">
              <rect x="1.2" y="2.2" width="3.2" height="9.6" rx="0.9" fill="none" stroke="currentColor" strokeWidth="1.25" />
              <rect x="5.4" y="2.2" width="3.2" height="9.6" rx="0.9" fill="none" stroke="currentColor" strokeWidth="1.25" />
              <rect x="9.6" y="2.2" width="3.2" height="9.6" rx="0.9" fill="none" stroke="currentColor" strokeWidth="1.25" />
            </svg>
            <span className="pr-collapsible-label">{tr('跳页带')}</span>
          </button>

          <div className="pr-menu-anchor" ref={displayMenuRef}>
            <button
              type="button"
              className={`pr-ghost pr-display-btn ${displayMenuOpen ? 'is-open' : ''}`}
              aria-haspopup="true"
              aria-expanded={displayMenuOpen}
              title={tr('字号、主题、排版与屏显设置')}
              onClick={(e) => {
                e.currentTarget.blur();
                setDisplayMenuOpen((open) => !open);
              }}
            >
              <span>{tr('显示')}</span>
              <svg className="pr-chevron" width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
                <path
                  d="M2.2 3.6L5 6.6L7.8 3.6"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.35"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>

            {displayMenuOpen && (
              <div className="pr-popover" role="dialog" aria-label={tr('显示与屏显设置')}>
                <div className="pr-popover__row">
                  <span className="pr-popover__label">{tr('字号')}</span>
                  <div className="pr-stepper" role="group" aria-label={tr('正文字号')}>
                    <button
                      type="button"
                      className="pr-stepper__btn"
                      disabled={fontSize <= 16}
                      title={tr('缩小字号 (-)')}
                      onClick={(e) => {
                        e.currentTarget.blur();
                        adjustFont(-2);
                      }}
                    >
                      A-
                    </button>
                    <span className="pr-stepper__val">{fontSize}px</span>
                    <button
                      type="button"
                      className="pr-stepper__btn"
                      disabled={fontSize >= 30}
                      title={tr('放大字号 (+)')}
                      onClick={(e) => {
                        e.currentTarget.blur();
                        adjustFont(2);
                      }}
                    >
                      A+
                    </button>
                  </div>
                </div>

                <div className="pr-popover__row">
                  <span className="pr-popover__label">{tr('主题')}</span>
                  <div className="pr-popover__seg" role="group" aria-label={tr('工作台主题')}>
                    <button
                      type="button"
                      className={theme === 'dark' ? 'is-on' : ''}
                      aria-pressed={theme === 'dark'}
                      onClick={(e) => {
                        e.currentTarget.blur();
                        selectTheme('dark');
                      }}
                    >
                      {tr('深色')}
                    </button>
                    <button
                      type="button"
                      className={theme === 'light' ? 'is-on' : ''}
                      aria-pressed={theme === 'light'}
                      onClick={(e) => {
                        e.currentTarget.blur();
                        selectTheme('light');
                      }}
                    >
                      {tr('浅色')}
                    </button>
                  </div>
                </div>

                <div className="pr-popover__row">
                  <span className="pr-popover__label">{tr('排版')}</span>
                  <div className="pr-popover__seg" role="group" aria-label={tr('口播稿排版')}>
                    <button
                      type="button"
                      className={scriptLayout === 'beats' ? 'is-on' : ''}
                      aria-pressed={scriptLayout === 'beats'}
                      onClick={(e) => {
                        e.currentTarget.blur();
                        selectScriptLayout('beats');
                      }}
                    >
                      {tr('分句排版')}
                    </button>
                    <button
                      type="button"
                      className={scriptLayout === 'paragraph' ? 'is-on' : ''}
                      aria-pressed={scriptLayout === 'paragraph'}
                      onClick={(e) => {
                        e.currentTarget.blur();
                        selectScriptLayout('paragraph');
                      }}
                    >
                      {tr('整段排版')}
                    </button>
                  </div>
                </div>

                <div className="pr-popover__sep" role="separator" />

                <div className="pr-popover__section-head">
                  <span>{t('同步指针', 'Live pointer')}</span>
                  {!pointerSyncEligible && (
                    <span className="pr-popover__section-hint">{t('仅独立双屏生效', 'Separate displays only')}</span>
                  )}
                </div>

                <div className="pr-popover__row">
                  <span className="pr-popover__label">{t('触发', 'Trigger')}</span>
                  <div className="pr-popover__seg pr-popover__seg--tri" role="group" aria-label={t('同步指针触发方式', 'Live pointer trigger')}>
                    <button
                      type="button"
                      className={pointerMode === 'hover' ? 'is-on' : ''}
                      aria-pressed={pointerMode === 'hover'}
                      onClick={(e) => {
                        e.currentTarget.blur();
                        selectPointerMode('hover');
                      }}
                    >
                      {t('移入', 'Hover')}
                    </button>
                    <button
                      type="button"
                      className={pointerMode === 'press' ? 'is-on' : ''}
                      aria-pressed={pointerMode === 'press'}
                      onClick={(e) => {
                        e.currentTarget.blur();
                        selectPointerMode('press');
                      }}
                    >
                      {t('按住', 'Hold')}
                    </button>
                    <button
                      type="button"
                      className={pointerMode === 'off' ? 'is-on' : ''}
                      aria-pressed={pointerMode === 'off'}
                      onClick={(e) => {
                        e.currentTarget.blur();
                        selectPointerMode('off');
                      }}
                    >
                      {tr('关闭')}
                    </button>
                  </div>
                </div>

                <div className="pr-popover__row">
                  <span className="pr-popover__label">{tr('样式')}</span>
                  <div className="pr-popover__seg" role="group" aria-label={t('同步指针样式', 'Live pointer style')}>
                    <button
                      type="button"
                      className={pointerStyle === 'laser' ? 'is-on' : ''}
                      aria-pressed={pointerStyle === 'laser'}
                      onClick={(e) => {
                        e.currentTarget.blur();
                        selectPointerStyle('laser');
                      }}
                    >
                      {t('红点', 'Laser')}
                    </button>
                    <button
                      type="button"
                      className={pointerStyle === 'cursor' ? 'is-on' : ''}
                      aria-pressed={pointerStyle === 'cursor'}
                      onClick={(e) => {
                        e.currentTarget.blur();
                        selectPointerStyle('cursor');
                      }}
                    >
                      {t('光标', 'Cursor')}
                    </button>
                  </div>
                </div>

                <div className="pr-popover__sep" role="separator" />

                {displays.length >= 2 && (
                  <div className="pr-popover__displays">
                    <div className="pr-display-role">
                      <span className="pr-popover__label">{t('放映屏', 'Stage')}</span>
                      <div className="pr-display-list" role="radiogroup" aria-label={tr('放映屏幕')}>
                        {displays.map((d, idx) => {
                          const isSelected = d.id === activeStageDisplayId;
                          const mirrorText = d.isMirrored
                            ? d.mirrorCount >= 2
                              ? t(`镜像×${d.mirrorCount}`, `Mirror ×${d.mirrorCount}`)
                              : t('镜像', 'Mirror')
                            : null;
                          return (
                            <button
                              key={`stage-${d.id}`}
                              type="button"
                              role="radio"
                              aria-checked={isSelected}
                              className={`pr-display-item ${isSelected ? 'is-on' : ''}`}
                              onClick={(e) => {
                                e.currentTarget.blur();
                                void api.setDisplayConfig({ stageDisplayId: d.id }).catch(() => {});
                              }}
                            >
                              <span className="pr-display-item__name">
                                {formatDisplayTitle(d, idx)}
                                {mirrorText ? ` (${mirrorText})` : ''}
                              </span>
                              {isSelected && <span className="pr-display-item__check" aria-hidden="true">✓</span>}
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    <div className="pr-display-role">
                      <span className="pr-popover__label">{t('提词屏', 'Prompter')}</span>
                      <div className="pr-display-list" role="radiogroup" aria-label={tr('提词屏幕')}>
                        {displays.map((d, idx) => {
                          const isSelected = d.id === activePrompterDisplayId;
                          return (
                            <button
                              key={`prompter-${d.id}`}
                              type="button"
                              role="radio"
                              aria-checked={isSelected}
                              className={`pr-display-item ${isSelected ? 'is-on' : ''} ${d.isMirrored ? 'is-mirrored' : ''}`}
                              onClick={(e) => {
                                e.currentTarget.blur();
                                void api.setDisplayConfig({ prompterDisplayId: d.id }).catch(() => {});
                              }}
                            >
                              <span className="pr-display-item__name">{formatDisplayTitle(d, idx)}</span>
                              <span className="pr-display-item__meta">
                                {d.isMirrored && (
                                  <span className="pr-mirror-tag">{t('镜像', 'Mirror')}</span>
                                )}
                                {isSelected && <span className="pr-display-item__check" aria-hidden="true">✓</span>}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                )}

                <div className="pr-popover__actions-grid">
                  {displays.length >= 2 && (
                    <>
                      <button
                        type="button"
                        className="pr-popover__action-btn"
                        onClick={(e) => {
                          e.currentTarget.blur();
                          void api.identifyDisplays().catch(() => {});
                        }}
                      >
                        <span>{tr('识别屏幕')}</span>
                      </button>

                      <button
                        type="button"
                        className="pr-popover__action-btn"
                        disabled={!canSwapDisplays}
                        title={canSwapDisplays ? tr('互换主副屏') : swapDisabledTooltip}
                        onClick={(e) => {
                          e.currentTarget.blur();
                          setDisplayMenuOpen(false);
                          void api.presenterSwapDisplays().catch(() => {});
                        }}
                      >
                        <span>{tr('互换主副屏')}</span>
                      </button>
                    </>
                  )}

                  <button
                    type="button"
                    className="pr-popover__action-btn"
                    onClick={(e) => {
                      e.currentTarget.blur();
                      setDisplayMenuOpen(false);
                      void api.setDisplayConfig({ prompterMode: 'hud' }).catch(() => {});
                    }}
                  >
                    <span>{t('切换为悬浮窗', 'Floating HUD')}</span>
                  </button>

                  <button
                    type="button"
                    className="pr-popover__action-btn"
                    onClick={(e) => {
                      e.currentTarget.blur();
                      setDisplayMenuOpen(false);
                      void api.setDisplayConfig({ prompterMode: 'none' }).catch(() => {});
                    }}
                  >
                    <span>{t('隐藏提词', 'Hide prompter')}</span>
                  </button>
                </div>

                {state?.tempUnmirrorActive && (
                  <>
                    <div className="pr-popover__sep" role="separator" />
                    <div className="pr-popover__temp-extend">
                      <span className="pr-popover__temp-extend-hint">
                        {tr('已临时切扩展 · 结束放映自动还原镜像')}
                      </span>
                      <button
                        type="button"
                        className="pr-popover__action-btn pr-popover__action-btn--full"
                        disabled={restoringMirror}
                        onClick={(e) => {
                          e.currentTarget.blur();
                          void handleRestoreTempMirror();
                        }}
                      >
                        <span>{tr('立即恢复镜像')}</span>
                      </button>
                    </div>
                  </>
                )}
              </div>
            )}
          </div>

          <button
            type="button"
            className="pr-ghost pr-fill-btn"
            disabled={togglingFill}
            aria-pressed={windowFilled}
            aria-label={tr('切换窗口化 / 铺满屏 (F)')}
            title={tr('切换窗口化 / 铺满屏 (F)')}
            onClick={(e) => {
              e.currentTarget.blur();
              void toggleFillScreen();
            }}
          >
            {windowFilled ? (
              <svg className="pr-btn-icon" width="13" height="13" viewBox="0 0 14 14" aria-hidden="true">
                <path
                  d="M5.2 2v3.2H2M8.8 2v3.2H12M5.2 12V8.8H2M8.8 12V8.8H12"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.25"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            ) : (
              <svg className="pr-btn-icon" width="13" height="13" viewBox="0 0 14 14" aria-hidden="true">
                <path
                  d="M2 5.2V2h3.2M12 5.2V2H8.8M2 8.8V12h3.2M12 8.8V12H8.8"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.25"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            )}
            <span className="pr-collapsible-label">
              {windowFilled ? tr('窗口化') : tr('铺满屏')}
            </span>
          </button>

          <span className="pr-vsep pr-end-sep" aria-hidden="true" />

          <button
            type="button"
            className="pr-ghost pr-end-btn"
            title={tr('结束放映 (Esc)')}
            onClick={(e) => {
              e.currentTarget.blur();
              api.closeStage();
            }}
          >
            {tr('结束')}
          </button>

          {isWin && (
            <div className="pr-win-controls">
              <button
                type="button"
                className="pr-win-btn"
                aria-label={tr('最小化')}
                onClick={(e) => {
                  e.currentTarget.blur();
                  void api.minimizeWindow?.();
                }}
              >
                <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
                  <line x1="1" y1="5" x2="9" y2="5" stroke="currentColor" strokeWidth="1.2" />
                </svg>
              </button>
              <button
                type="button"
                className="pr-win-btn"
                aria-label={maximized ? tr('还原') : tr('最大化')}
                onClick={(e) => {
                  e.currentTarget.blur();
                  void api.toggleMaximizeWindow?.();
                }}
              >
                <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
                  <rect x="1.5" y="1.5" width="7" height="7" fill="none" stroke="currentColor" strokeWidth="1.2" />
                </svg>
              </button>
              <button
                type="button"
                className="pr-win-btn pr-win-btn--close"
                aria-label={tr('隐藏演讲工作台')}
                onClick={(e) => {
                  e.currentTarget.blur();
                  void api.closeWindow?.();
                }}
              >
                <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
                  <line x1="1.5" y1="1.5" x2="8.5" y2="8.5" stroke="currentColor" strokeWidth="1.2" />
                  <line x1="8.5" y1="1.5" x2="1.5" y2="8.5" stroke="currentColor" strokeWidth="1.2" />
                </svg>
              </button>
            </div>
          )}
        </div>
      </header>

      {/* ── Dismissible Inline Notice Banner (Mirror / Recording / Window Errors) ── */}
      {inlineNotice && (
        <div
          className="pr-inline-notice"
          role="alert"
          title={inlineNotice.detail || inlineNotice.message}
        >
          <div className="pr-inline-notice__body">
            <span className="pr-inline-notice__dot" aria-hidden="true" />
            <span className="pr-inline-notice__msg">{inlineNotice.message}</span>
            {inlineNotice.detail && (
              <span className="pr-inline-notice__detail" title={inlineNotice.detail}>
                ({inlineNotice.detail})
              </span>
            )}
          </div>
          <div className="pr-inline-notice__actions">
            {inlineNotice.kind === 'mirror' && state?.tempUnmirrorActive && (
              <button
                type="button"
                className="pr-inline-notice__retry"
                disabled={restoringMirror}
                onClick={(e) => {
                  e.currentTarget.blur();
                  void handleRestoreTempMirror();
                }}
              >
                {tr('重试')}
              </button>
            )}
            <button
              type="button"
              className="pr-inline-notice__close"
              aria-label={tr('关闭提示')}
              title={tr('关闭提示')}
              onClick={(e) => {
                e.currentTarget.blur();
                setInlineNotice(null);
              }}
            >
              ×
            </button>
          </div>
        </div>
      )}

      {/* ── Resizable Golden Split Workspace (Scheme A: Left Canvas · Split Handle · Right Script) ── */}
      <main
        ref={workspaceRef}
        className="pr-main"
        style={{ '--pr-split-pct': `${splitRatio}%` } as React.CSSProperties}
      >
        {/* Left Stage Canvas Zone (default 58%, container-query responsive) */}
        <aside className="pr-canvas-zone" aria-label={tr('大屏监看')}>
          {/* 1. Canvas Header */}
          <div className="pr-canvas-head">
            <div className="pr-canvas-head__left">
              <span
                className={`pr-live-tag ${state?.blackout ? 'is-blackout' : ''}`}
              >
                <span className="pr-live-tag__dot" aria-hidden="true" />
                <span>{state?.blackout ? tr('大屏已黑屏') : tr('正在放映')}</span>
              </span>
              <span className="pr-canvas-head__title" title={`P${currentSlideNum} · ${curTitle}`}>
                P{String(currentSlideNum).padStart(2, '0')} · {curTitle}
              </span>
            </div>

            <div className="pr-canvas-head__right">
              {slideBudgetSec > 0 && (
                <span className={`pr-canvas-budget ${slideOverBudget ? 'is-over' : ''}`}>
                  {formatMMSS(slideSpentSec)} / {formatMMSS(slideBudgetSec)}
                </span>
              )}
              <button
                ref={headerPtrPillRef}
                type="button"
                className={`pr-pointer-pill ${!pointerSyncEligible || pointerMode === 'off' ? 'is-off' : 'is-on'} ${pointerStyle === 'cursor' ? 'is-cursor' : 'is-laser'}`}
                disabled={!pointerSyncEligible}
                aria-pressed={pointerSyncEligible && pointerMode !== 'off'}
                title={
                  !pointerSyncEligible
                    ? t('仅独立双屏生效', 'Separate displays only')
                    : pointerMode === 'off'
                      ? t('开启同步指针 (L)', 'Enable live pointer (L)')
                      : t('点击或按 L 开关同步指针', 'Click or press L to toggle live pointer')
                }
                onClick={(e) => {
                  e.currentTarget.blur();
                  if (pointerSyncEligible) togglePointerQuick();
                }}
              >
                <span className="pr-pointer-pill__dot" aria-hidden="true" />
                <span ref={headerPtrTextRef}>
                  {!pointerSyncEligible || pointerMode === 'off'
                    ? tr('指针已关闭 (L)')
                    : pointerMode === 'press'
                      ? tr('按住画布同步指针')
                      : tr('激光笔就绪')}
                </span>
              </button>
            </div>
          </div>

          {/* 2. Enlarged 16:9 Interactive Stage Canvas */}
          <div className="pr-hero-stage">
            <div ref={currentFrameRef} className="pr-slide-frame pr-slide-frame--hero">
              {state?.stage && (
                <SlidePreview
                  kind={stageKind}
                  htmlUrl={state.stage.htmlUrl}
                  pdfDoc={pdfDoc}
                  slideIndex={currentSlideNum}
                  total={totalSlides}
                  hiddenSlides={stableHiddenSlides}
                  title={tr('当前大屏 P{0}', currentSlideNum)}
                  onCanvasRendered={invalidateSlideRects}
                  highRes
                />
              )}
              <div
                className={`pr-pointer-overlay ${pointerActive ? 'is-active' : 'is-disabled'} ${pointerMode === 'press' ? 'is-press-mode' : ''}`}
                aria-hidden={!pointerActive}
                onPointerDown={handleOverlayPointerDown}
                onPointerMove={handleOverlayPointerMove}
                onPointerUp={handleOverlayPointerUp}
                onPointerCancel={handleOverlayPointerCancel}
                onLostPointerCapture={handleOverlayLostCapture}
                onPointerLeave={handleOverlayPointerLeave}
              />
              <div ref={echoRef} className="pr-pointer-echo" data-style={pointerStyle} aria-hidden="true">
                <span className="pr-pointer-echo__laser" />
                <svg
                  className="pr-pointer-echo__cursor"
                  width="20"
                  height="20"
                  viewBox="0 0 24 24"
                  fill="none"
                  aria-hidden="true"
                >
                  <path
                    d="M3 2.5L3 19.5L7.6 15.2L10.8 21.6L13.4 20.3L10.2 14L16.5 14L3 2.5Z"
                    fill="#ffffff"
                    stroke="#0b0d11"
                    strokeWidth="1.9"
                    strokeLinejoin="round"
                  />
                </svg>
              </div>
              {!state?.blackout && (
                <div
                  ref={canvasSyncPillRef}
                  className={`pr-canvas-sync-pill ${!pointerSyncEligible || pointerMode === 'off' ? 'is-off' : ''}`}
                  aria-hidden="true"
                >
                  <span className="pr-canvas-sync-pill__dot" />
                  <span ref={canvasSyncTextRef}>
                    {!pointerSyncEligible || pointerMode === 'off'
                      ? tr('指针已关闭 (L)')
                      : pointerMode === 'press'
                        ? tr('按住画布同步指针')
                        : tr('激光笔就绪')}
                  </span>
                  <span ref={canvasSyncCoordsRef} className="pr-canvas-sync-pill__coords" hidden />
                </div>
              )}
              {state?.blackout && (
                <div className="pr-slide-blackout">
                  <span>{tr('大屏已黑屏')}</span>
                  <small>{tr('按 B 恢复放映')}</small>
                </div>
              )}
            </div>
          </div>

          {/* 3. Unified Pointer & Slide Micro-Dock */}
          <div className="pr-micro-dock">
            <div className="pr-micro-dock__pointer">
              <div
                className="pr-dock-seg"
                role="group"
                aria-label={tr('同步激光笔')}
                title={!pointerSyncEligible ? t('仅独立双屏生效', 'Separate displays only') : undefined}
              >
                <button
                  type="button"
                  className={pointerSyncEligible && pointerMode !== 'off' && pointerStyle === 'laser' ? 'is-on' : ''}
                  disabled={!pointerSyncEligible}
                  aria-pressed={pointerSyncEligible && pointerMode !== 'off' && pointerStyle === 'laser'}
                  onClick={(e) => {
                    e.currentTarget.blur();
                    activatePointerStyle('laser');
                  }}
                >
                  <span className="pr-dock-laser-dot" aria-hidden="true" />
                  <span>{tr('激光红点')}</span>
                </button>
                <button
                  type="button"
                  className={pointerSyncEligible && pointerMode !== 'off' && pointerStyle === 'cursor' ? 'is-on' : ''}
                  disabled={!pointerSyncEligible}
                  aria-pressed={pointerSyncEligible && pointerMode !== 'off' && pointerStyle === 'cursor'}
                  onClick={(e) => {
                    e.currentTarget.blur();
                    activatePointerStyle('cursor');
                  }}
                >
                  <svg className="pr-dock-cursor-icon" width="11" height="11" viewBox="0 0 14 14" aria-hidden="true">
                    <path
                      d="M2.2 1.8L2.2 11.4L5 8.8L7 12.6L8.6 11.8L6.6 8.1L10.3 8.1L2.2 1.8Z"
                      fill="currentColor"
                    />
                  </svg>
                  <span>{tr('经典光标')}</span>
                </button>
                <button
                  type="button"
                  className={!pointerSyncEligible || pointerMode === 'off' ? 'is-on' : ''}
                  disabled={!pointerSyncEligible}
                  aria-pressed={!pointerSyncEligible || pointerMode === 'off'}
                  onClick={(e) => {
                    e.currentTarget.blur();
                    selectPointerMode('off');
                  }}
                >
                  <span>{tr('关闭')}</span>
                  <span className="pr-dock-kbd" aria-hidden="true">L</span>
                </button>
              </div>

              <div
                className="pr-dock-seg pr-dock-seg--trigger"
                role="group"
                aria-label={t('同步指针触发方式', 'Live pointer trigger')}
              >
                <button
                  type="button"
                  className={pointerMode === 'hover' ? 'is-on' : ''}
                  disabled={!pointerSyncEligible || pointerMode === 'off'}
                  aria-pressed={pointerMode === 'hover'}
                  onClick={(e) => {
                    e.currentTarget.blur();
                    selectPointerMode('hover');
                  }}
                >
                  {tr('移入即显')}
                </button>
                <button
                  type="button"
                  className={pointerMode === 'press' ? 'is-on' : ''}
                  disabled={!pointerSyncEligible || pointerMode === 'off'}
                  aria-pressed={pointerMode === 'press'}
                  onClick={(e) => {
                    e.currentTarget.blur();
                    selectPointerMode('press');
                  }}
                >
                  {tr('按住显示')}
                </button>
              </div>
            </div>

            <div className="pr-micro-dock__nav">
              <button
                type="button"
                className="pr-dock-nav-btn"
                disabled={currentSlideNum <= firstVisible}
                aria-label={tr('上一页')}
                title={tr('上一页')}
                onClick={(e) => {
                  e.currentTarget.blur();
                  api.stageStep(-1);
                }}
              >
                <span aria-hidden="true">◀</span>
                <span className="pr-dock-nav-label">{tr('上一页')}</span>
              </button>
              <button
                type="button"
                className="pr-dock-nav-btn"
                disabled={currentSlideNum >= lastVisible}
                aria-label={tr('下一页')}
                title={tr('下一页')}
                onClick={(e) => {
                  e.currentTarget.blur();
                  api.stageStep(1);
                }}
              >
                <span className="pr-dock-nav-label">{tr('下一页')}</span>
                <span aria-hidden="true">▶</span>
              </button>
            </div>
          </div>

          {/* 4. Secondary Row: Next Slide Preview + Persistent Watch-Out & Transition Card */}
          <div className="pr-secondary-row">
            {state?.nextSlideIndex && state.stage ? (
              <button
                type="button"
                className="pr-next-card"
                title={tr(
                  '翻到下一页：P{0}{1}',
                  state.nextSlideIndex,
                  state.nextSlideTitle ? ` · ${state.nextSlideTitle}` : '',
                )}
                onClick={(e) => {
                  e.currentTarget.blur();
                  api.stageStep(1);
                }}
              >
                <div className="pr-next-card__thumb">
                  <div className="pr-slide-frame pr-slide-frame--mini">
                    <SlidePreview
                      kind={stageKind}
                      htmlUrl={state.stage.htmlUrl}
                      pdfDoc={pdfDoc}
                      slideIndex={state.nextSlideIndex}
                      total={totalSlides}
                      hiddenSlides={stableHiddenSlides}
                      title={tr('下一页 P{0}', state.nextSlideIndex)}
                    />
                  </div>
                </div>
                <div className="pr-next-card__info">
                  <div className="pr-next-card__kicker">
                    <span>{tr('下一页 · P{0}', state.nextSlideIndex)}</span>
                    {state.nextSlideBudgetSec > 0 && (
                      <span className="pr-next-card__budget">
                        {formatMMSS(state.nextSlideBudgetSec)}
                      </span>
                    )}
                  </div>
                  <div className="pr-next-card__title">
                    {state.nextSlideTitle || tr('第 {0} 页', state.nextSlideIndex)}
                  </div>
                  <div className="pr-next-card__hint">{tr('点击翻页')}</div>
                </div>
              </button>
            ) : (
              <div className="pr-next-card pr-next-card--end">
                <div className="pr-next-card__end-badge">{tr('已是末页')}</div>
                <div className="pr-next-card__end-sub">{tr('演示结束')}</div>
              </div>
            )}

            <PresenterWatchOutCard keyFacts={keyFacts} transitionCue={transitionCue} />
          </div>
        </aside>

        {/* Draggable Split Handle */}
        <div
          ref={splitHandleRef}
          className={`pr-split-handle ${isDraggingSplit ? 'is-dragging' : ''}`}
          role="separator"
          aria-orientation="vertical"
          aria-label={tr('拖动调整画布与提词比例（双击恢复默认）')}
          aria-valuenow={splitRatio}
          aria-valuemin={PRESENTER_SPLIT_RATIO_MIN}
          aria-valuemax={PRESENTER_SPLIT_RATIO_MAX}
          tabIndex={0}
          title={tr('拖动调整画布与提词比例（双击恢复默认）')}
          onPointerDown={handleSplitPointerDown}
          onPointerMove={handleSplitPointerMove}
          onPointerUp={finishSplitDrag}
          onPointerCancel={finishSplitDrag}
          onLostPointerCapture={finishSplitDrag}
          onDoubleClick={handleSplitDoubleClick}
          onKeyDown={handleSplitKeyDown}
        />

        {/* Right Calm Teleprompter Zone (default 42%) */}
        <section ref={stageRef} className="pr-stage" aria-label={tr('提词内容')}>
          <PresenterReadingPane
            slide={stableSlide}
            isGuidance={isGuidance}
            currentSlideNum={currentSlideNum}
            curTitle={curTitle}
            slidePriority={slidePriority}
            scriptLayout={scriptLayout}
            fontSize={fontSize}
            paceHintText={paceHintText}
            paceHintUrgent={paceHintUrgent}
            onSelectScriptLayout={selectScriptLayout}
          />
        </section>
      </main>

      {/* ── Collapsible Bottom Slide Strip Drawer (Scheme C, G) ─────────── */}
      {slideStripOpen && (
        <SlideStripDrawer
          slides={slides}
          currentSlideNum={currentSlideNum}
          paceBehind={paceBehind}
          onSelectSlide={handleStripJump}
        />
      )}

      {/* ── 44px Proportional Pace Timeline Footer ────────────────────── */}
      <footer className="pr-footer" aria-label={tr('演示进度')}>
        <div className="pr-footer__meta">
          <div className="pr-footer__left">
            <button
              type="button"
              className="pr-footer__nav-btn"
              disabled={currentSlideNum <= firstVisible}
              aria-label={tr('上一页')}
              onClick={(e) => {
                e.currentTarget.blur();
                api.stageStep(-1);
              }}
            >
              ←
            </button>
            <button
              type="button"
              className="pr-footer__nav-btn"
              disabled={currentSlideNum >= lastVisible}
              aria-label={tr('下一页')}
              onClick={(e) => {
                e.currentTarget.blur();
                api.stageStep(1);
              }}
            >
              →
            </button>
            <span className="pr-footer__caption">{footerCaption}</span>
          </div>

          <span className="pr-footer__time">
            {shouldShowClock && pace && totalBudget > 0
              ? `${formatMMSS(pace.talkElapsedSec)} / ${formatMMSS(totalBudget)}`
              : tr('第 {0} 页 · 共 {1} 页', currentSlideNum, totalSlides)}
          </span>
        </div>

        <div className="pr-seg-bar" role="navigation" aria-label={tr('幻灯片比例进度条')}>
          {slides.map((item) => {
            const isCur = item.index === currentSlideNum;
            const isDone = item.index < currentSlideNum;
            const skipHint = paceBehind && item.priority === 'optional' && item.index > currentSlideNum;
            const curPct =
              isCur && item.budgetSec > 0
                ? Math.max(8, Math.min(100, Math.round((item.spentSec / item.budgetSec) * 100)))
                : 100;
            const cls = [
              'pr-seg-item',
              isCur ? 'is-cur' : isDone ? 'is-done' : '',
              skipHint ? 'is-skip-hint' : '',
            ]
              .filter(Boolean)
              .join(' ');
            const tooltip = tr('跳至第 {0} 页：{1}', item.index, item.title);
            return (
              <button
                key={item.index}
                type="button"
                className={cls}
                style={{ flexGrow: item.budgetSec > 0 ? item.budgetSec : 1 }}
                aria-label={tooltip}
                title={tooltip}
                aria-current={isCur ? 'page' : undefined}
                onMouseEnter={() => setHoveredSlide(item)}
                onMouseLeave={() => setHoveredSlide(null)}
                onClick={(e) => {
                  e.currentTarget.blur();
                  api.stageGoTo(item.index);
                }}
              >
                {isCur && <span className="pr-seg-fill" style={{ width: `${curPct}%` }} />}
              </button>
            );
          })}

          {planNeedlePct !== null && (
            <span
              className={`pr-plan-needle ${
                pace?.level === 'critical' || paceOver
                  ? 'is-critical'
                  : pace?.level === 'behind'
                    ? 'is-behind'
                    : ''
              }`}
              style={{ left: `${planNeedlePct}%` }}
              aria-hidden="true"
            />
          )}
        </div>
      </footer>
    </div>
  );
}

function PresenterRoot() {
  useUiLocale();
  return (
    <ErrorBoundary compact label={tr('演讲工作台')}>
      <PresenterConsole />
    </ErrorBoundary>
  );
}

const rootEl = typeof document !== 'undefined' ? document.getElementById('root') : null;
if (rootEl) {
  void initUiLocale()
    .catch(() => {})
    .then(() => {
      createRoot(rootEl).render(<PresenterRoot />);
    });
}
