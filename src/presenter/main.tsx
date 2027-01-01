import { tr } from '../../electron/i18n';
import type { PDFDocumentLoadingTask, PDFDocumentProxy, RenderTask } from 'pdfjs-dist';
import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { useDeckLocale, useUiLocale } from '../shared/useUiLocale';
import { hudClock, normalizeScriptText, splitScriptBeats } from '../../electron/pace';
import { computePlanNeedlePercent } from '../../electron/presenter-state';
import { stagePdfPageForSlide } from '../../electron/slide-pages';
import type { CardMode, ConsoleTheme, PresenterPrefsPatch, PresenterSlideSummary, PresenterState, ScriptLayout } from '../../electron/types';
import { api, initUiLocale } from '../api';
import { readGuestMessage } from '../prep/studio/protocol';
import { ErrorBoundary } from '../shared/ErrorBoundary';
import { paceNeedsLook } from '../shared/HudPanel';
import { loadPdfJs, openPdf } from '../shared/pdf-document';
import './presenter.css';

const STORAGE_FONT_KEY = 'auro.presenter.fontSize';
const STORAGE_THEME_KEY = 'auro.presenter.theme';
const STORAGE_SCRIPT_LAYOUT_KEY = 'auro.presenter.scriptLayout';
const STORAGE_MIGRATED_KEY = 'auro.presenter.migrated.v1';
const DEFAULT_STAGE_ORIGIN = 'studio://project';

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

// Renders a single 16:9 slide preview via Studio HTML iframe (silent, paused, non-interactive)
// or shared PDF.js document canvas.
const SlidePreview = memo(function SlidePreview({
  kind,
  htmlUrl,
  pdfDoc,
  slideIndex,
  total,
  hiddenSlides,
  title,
}: {
  kind: 'html' | 'pdf';
  htmlUrl?: string;
  pdfDoc: PDFDocumentProxy | null;
  slideIndex: number;
  total: number;
  hiddenSlides?: number[];
  title: string;
}) {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const readyRef = useRef(false);
  const slideIndexRef = useRef(slideIndex);
  slideIndexRef.current = slideIndex;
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

  // Render PDF slide onto canvas when in PDF mode.
  useEffect(() => {
    if (kind !== 'pdf' || !pdfDoc || !canvasRef.current) return;
    let cancelled = false;
    let task: RenderTask | null = null;
    const pageNum = stagePdfPageForSlide(slideIndex, total, hiddenSlides, pdfDoc.numPages);

    void pdfDoc
      .getPage(pageNum)
      .then(async (page) => {
        if (cancelled || !canvasRef.current) return;
        const base = page.getViewport({ scale: 1 });
        const targetW = Math.max(360, Math.round(canvasRef.current.clientWidth * (window.devicePixelRatio || 1)));
        const scale = targetW / Math.max(1, base.width);
        const vp = page.getViewport({ scale });
        const canvas = canvasRef.current;
        canvas.width = Math.max(1, Math.round(vp.width));
        canvas.height = Math.max(1, Math.round(vp.height));
        const ctx = canvas.getContext('2d', { alpha: false });
        if (!ctx) return;
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        task = page.render({ canvasContext: ctx, viewport: vp });
        await task.promise;
        page.cleanup();
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      try {
        task?.cancel();
      } catch {}
    };
  }, [kind, pdfDoc, slideIndex, total, hiddenSlides]);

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
});

function PresenterConsole() {
  useUiLocale();
  const [state, setState] = useState<PresenterState | null>(null);
  const [pdfDoc, setPdfDoc] = useState<PDFDocumentProxy | null>(null);
  const [fontSize, setFontSize] = useState<number>(20);
  const [theme, setTheme] = useState<ConsoleTheme>('dark');
  const [scriptLayout, setScriptLayout] = useState<ScriptLayout>('beats');
  const [displayMenuOpen, setDisplayMenuOpen] = useState(false);
  const [hoveredSlide, setHoveredSlide] = useState<PresenterSlideSummary | null>(null);
  const [maximized, setMaximized] = useState(false);

  const stageRef = useRef<HTMLElement>(null);
  const displayMenuRef = useRef<HTMLDivElement>(null);
  const displayMenuOpenRef = useRef(false);
  displayMenuOpenRef.current = displayMenuOpen;
  const migratedCheckDoneRef = useRef(false);
  const pendingPrefsRef = useRef({ theme: 0, fontSize: 0, scriptLayout: 0 });
  const fontSizeRef = useRef(fontSize);
  fontSizeRef.current = fontSize;
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const scriptLayoutRef = useRef(scriptLayout);
  scriptLayoutRef.current = scriptLayout;

  const isMac = api.platform === 'darwin';
  const isWin = api.platform === 'win32';

  const applyServerState = useCallback((next: PresenterState) => {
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

  const setMode = useCallback((next: CardMode) => {
    void api.setMode(next).catch(() => {});
  }, []);

  const toggleBlackout = useCallback(() => {
    api.stageSetBlackout?.(!state?.blackout);
  }, [state?.blackout]);

  const slides = state?.slides ?? [];
  const currentSlideNum = state?.stage?.slide ?? state?.slide?.index ?? 1;
  const totalSlides = state?.stage?.total ?? slides.length ?? 1;
  const firstVisible = slides[0]?.index ?? 1;
  const lastVisible = slides[slides.length - 1]?.index ?? totalSlides;
  const currentSummary = slides.find((s) => s.index === currentSlideNum) ?? null;

  // Reset reading scroll to top when changing slides or switching mode.
  useEffect(() => {
    stageRef.current?.scrollTo({ top: 0 });
  }, [currentSlideNum, state?.mode]);

  // Full keyboard & hardware presenter clicker bindings routed straight to StagePlayer.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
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
  }, [adjustFont, firstVisible, lastVisible, setMode, state?.blackout]);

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

  const cards = state?.slide?.cards ?? null;
  const rawScript = cards?.verbatim.script ?? '';
  const cleanScript = useMemo(() => normalizeScriptText(rawScript), [rawScript]);
  const scriptBeats = useMemo(
    () => (scriptLayout === 'paragraph' ? [] : splitScriptBeats(cleanScript)),
    [cleanScript, scriptLayout],
  );

  const curTitle = state?.slide?.title?.trim() || currentSummary?.title || tr('第 {0} 页', currentSlideNum);
  const slideBudgetSec = currentSummary?.budgetSec ?? pace?.slideBudgetSec ?? 0;
  const slideSpentSec = currentSummary?.spentSec ?? pace?.slideSpentSec ?? 0;

  const captionSlide = hoveredSlide ?? currentSummary;
  const footerCaption = captionSlide
    ? `P${captionSlide.index} · ${captionSlide.title}${captionSlide.budgetSec > 0 ? tr('（预算 {0}{1}）', formatMMSS(captionSlide.budgetSec), captionSlide.priority === 'optional' ? (' ' + tr('· 可略过')) : '') : ''}`
    : `P${currentSlideNum} · ${curTitle}`;

  const totalBudget = useMemo(() => slides.reduce((sum, s) => sum + s.budgetSec, 0), [slides]);

  return (
    <div
      className={`pr-app ${isMac ? 'pr-app--mac' : ''} ${isWin ? 'pr-app--win' : ''}`}
      data-theme={theme}
    >
      {/* ── 52px Unified Borderless Topbar ────────────────────────────── */}
      <header className="pr-topbar">
        <div className="pr-topbar__left">
          <span className="pr-page-counter">
            <strong>{currentSlideNum}</strong>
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
                {pace.phase === 'paused' && <span style={{ color: 'var(--p-muted)' }}>{tr('暂停')}</span>}
                {pace.phase === 'talk' && pace.driftSec >= 25 && (
                  <span className={`pr-pace-drift ${paceOver ? 'is-over' : ''}`}>
                    {tr('落后 {0}s', Math.round(pace.driftSec))}
                  </span>
                )}
              </button>
            </>
          )}
        </div>

        <div className="pr-topbar__center">
          <div className="pr-seg pr-no-drag" role="tablist" aria-label={tr('提词模式')}>
            <button
              type="button"
              role="tab"
              aria-selected={state?.mode === 'guidance'}
              onClick={(e) => {
                e.currentTarget.blur();
                setMode('guidance');
              }}
            >
              {tr('指导卡')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={state?.mode !== 'guidance'}
              onClick={(e) => {
                e.currentTarget.blur();
                setMode('verbatim');
              }}
            >
              {tr('口播稿')}
            </button>
          </div>
        </div>

        <div className="pr-topbar__right pr-no-drag">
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
            {state?.blackout ? tr('已黑屏') : tr('黑屏')}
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

                <button
                  type="button"
                  className="pr-popover__action"
                  onClick={(e) => {
                    e.currentTarget.blur();
                    setDisplayMenuOpen(false);
                    void api.presenterSwapDisplays().catch(() => {});
                  }}
                >
                  <span>{tr('互换主副屏')}</span>
                </button>

                <button
                  type="button"
                  className="pr-popover__action"
                  onClick={(e) => {
                    e.currentTarget.blur();
                    setDisplayMenuOpen(false);
                    void api.presenterSetPreferHud(true).catch(() => {});
                  }}
                >
                  <span>{tr('切换为顶部浮窗')}</span>
                </button>
              </div>
            )}
          </div>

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

      {/* ── Main Split Workspace: Left Monitor Rail · Right Calm Teleprompter ── */}
      <main className="pr-main">
        <aside className="pr-rail" aria-label={tr('大屏监看')}>
          {/* Current Audience Screen */}
          <div className="pr-preview-group">
            <div className="pr-preview-meta">
              <span>{state?.blackout ? tr('大屏已黑屏') : tr('大屏正在放映 · P{0}', currentSlideNum)}</span>
              {slideBudgetSec > 0 && (
                <span>
                  {formatMMSS(slideSpentSec)} / {formatMMSS(slideBudgetSec)}
                </span>
              )}
            </div>
            <div className="pr-slide-frame">
              {state?.stage && (
                <SlidePreview
                  kind={stageKind}
                  htmlUrl={state.stage.htmlUrl}
                  pdfDoc={pdfDoc}
                  slideIndex={currentSlideNum}
                  total={totalSlides}
                  hiddenSlides={state.stage.hiddenSlides}
                  title={tr('当前大屏 P{0}', currentSlideNum)}
                />
              )}
              {state?.blackout && (
                <div className="pr-slide-blackout">
                  <span>{tr('大屏已黑屏')}</span>
                  <small>{tr('按 B 恢复放映')}</small>
                </div>
              )}
            </div>
          </div>

          {/* Next Slide Preview */}
          <div className="pr-preview-group">
            <div className="pr-preview-meta">
              <span>
                {state?.nextSlideIndex ? tr('下一页 · P{0}', state.nextSlideIndex) : tr('已是末页')}
              </span>
              {state?.nextSlideBudgetSec ? <span>{formatMMSS(state.nextSlideBudgetSec)}</span> : null}
            </div>
            {state?.nextSlideIndex && state.stage ? (
              <button
                type="button"
                className="pr-next-btn"
                title={tr('翻到下一页：P{0}{1}', state.nextSlideIndex, state.nextSlideTitle ? ` · ${state.nextSlideTitle}` : '')}
                onClick={(e) => {
                  e.currentTarget.blur();
                  api.stageGoTo(state.nextSlideIndex!);
                }}
              >
                <div className="pr-slide-frame">
                  <SlidePreview
                    kind={stageKind}
                    htmlUrl={state.stage.htmlUrl}
                    pdfDoc={pdfDoc}
                    slideIndex={state.nextSlideIndex}
                    total={totalSlides}
                    hiddenSlides={state.stage.hiddenSlides}
                    title={tr('下一页 P{0}', state.nextSlideIndex)}
                  />
                </div>
              </button>
            ) : (
              <div className="pr-slide-frame">
                <div className="pr-next-end">{tr('演示结束')}</div>
              </div>
            )}
          </div>
        </aside>

        {/* Right Full-Page Calm Reading Stage */}
        <section ref={stageRef} className="pr-stage" aria-label={tr('提词内容')}>
          <div className="pr-reading">
            <div className="pr-kicker-row">
              <span className="pr-kicker">
                {String(currentSlideNum).padStart(2, '0')} · {curTitle}
              </span>
            </div>

            {!state?.slide ? (
              <div className="pr-empty">
                <strong>{tr('当前演示文稿尚未生成提词卡')}</strong>
                <span>{tr('可在备战台生成指导卡与口播稿，放映时将自动同步到此处。')}</span>
              </div>
            ) : !cards ? (
              <div className="pr-empty">
                <strong>
                  {state.slide.status === 'error'
                    ? tr('这一页提词卡生成失败')
                    : state.slide.status === 'generating'
                      ? tr('这一页的提词卡还在生成…')
                      : tr('这一页暂无提词卡')}
                </strong>
                {state.slide.error && <span>{state.slide.error}</span>}
                {state.slide.notes?.trim() && (
                  <p className="pr-notes-fallback" style={{ fontSize }}>
                    {state.slide.notes.trim()}
                  </p>
                )}
              </div>
            ) : state.mode === 'guidance' ? (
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

                {(cards.guidance.keyFacts.length > 0 || cards.guidance.transition) && (
                  <div className="pr-sub">
                    {cards.guidance.keyFacts.length > 0 && (
                      <div className="pr-facts">
                        {cards.guidance.keyFacts.map((fact, i) => (
                          <span key={i}>{fact}</span>
                        ))}
                      </div>
                    )}
                    {cards.guidance.transition && (
                      <div className="pr-transition">
                        <span aria-hidden="true" style={{ opacity: 0.72 }}>
                          ↳
                        </span>
                        <span>{cards.guidance.transition}</span>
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

          {pace?.hint && (
            <div className={`pr-pace-whisper ${pace.hint.urgent ? 'is-urgent' : ''}`} role="status">
              <span>{pace.hint.text}</span>
            </div>
          )}
        </section>
      </main>

      {/* ── Bottom Full-Width Proportional Segmented Timeline ─────────── */}
      <footer className="pr-footer" aria-label={tr('演示进度')}>
        <div className="pr-footer__meta">
          <div className="pr-footer__left">
            <button
              type="button"
              className="pr-ghost"
              style={{ height: 24, padding: '0 6px' }}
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
              className="pr-ghost"
              style={{ height: 24, padding: '0 6px' }}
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
            return (
              <button
                key={item.index}
                type="button"
                className={cls}
                style={{ flexGrow: item.budgetSec > 0 ? item.budgetSec : 1 }}
                aria-label={tr('跳至第 {0} 页：{1}', item.index, item.title)}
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
  void initUiLocale().then(() => {
    createRoot(rootEl).render(<PresenterRoot />);
  });
}
