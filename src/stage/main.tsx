import { tr } from '../../electron/i18n';
import type { PDFDocumentLoadingTask, PDFDocumentProxy, RenderTask } from 'pdfjs-dist';
import { useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { useDeckLocale, useUiLocale } from '../shared/useUiLocale';
import {
  resolveVisibleStageSlide,
  stagePdfPageForSlide,
  stepStageSlide,
  visibleSlideNumbers,
} from '../../electron/slide-pages';
import type { StageState } from '../../electron/types';
import { api, initUiLocale } from '../api';
import { loadPdfJs, openPdf } from '../shared/pdf-document';
import { readGuestMessage } from '../prep/studio/protocol';
import { ErrorBoundary } from '../shared/ErrorBoundary';
import './stage.css';

interface CachedFrame {
  canvas: HTMLCanvasElement;
  cssWidth: number;
  cssHeight: number;
}

const MAX_FRAME_CACHE = 8;
const CURSOR_HIDE_MS = 2200;
const BOTTOM_REVEAL_PX = 88;
const RESIZE_DEBOUNCE_MS = 120;
const DEFAULT_STAGE_ORIGIN = 'studio://project';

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
  } catch {
    /* ignore malformed url */
  }
  return DEFAULT_STAGE_ORIGIN;
}

function releaseFramePromise(job: Promise<CachedFrame | null>) {
  void job.then((frame) => {
    if (!frame) return;
    frame.canvas.width = 0;
    frame.canvas.height = 0;
  });
}

function Stage() {
  useUiLocale();
  const [state, setState] = useState<StageState | null>(null);
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [blackout, setBlackout] = useState(false);
  const [cursorVisible, setCursorVisible] = useState(false);
  const [barVisible, setBarVisible] = useState(false);
  const [viewportSize, setViewportSize] = useState(() => ({
    width: window.innerWidth,
    height: window.innerHeight,
    dpr: window.devicePixelRatio || 1,
  }));

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const blackoutRef = useRef<HTMLDivElement>(null);
  const prevBlackoutRef = useRef(false);
  const cacheRef = useRef<Map<string, Promise<CachedFrame | null>>>(new Map());
  const renderTasksRef = useRef<Set<RenderTask>>(new Set());
  const cursorTimer = useRef<number | undefined>(undefined);
  const barHoverRef = useRef(false);
  const lastIframeSlideRef = useRef<number>(1);
  const currentSlideRef = useRef<number>(1);
  const totalSlidesRef = useRef<number>(1);
  const htmlOriginRef = useRef<string>(DEFAULT_STAGE_ORIGIN);

  currentSlideRef.current = state?.slide ?? 1;
  totalSlidesRef.current = state?.total ?? doc?.numPages ?? 1;

  const isHtmlMode = state?.kind === 'html' && Boolean(state.htmlUrl);
  const htmlOrigin = resolveStageOrigin(state?.htmlUrl);
  htmlOriginRef.current = htmlOrigin;

  const syncDeckLocale = useDeckLocale(iframeRef, htmlOrigin);
  const clearFrameCache = useCallback(() => {
    for (const task of renderTasksRef.current) {
      try {
        task.cancel();
      } catch {
        /* already finished */
      }
    }
    renderTasksRef.current.clear();
    for (const job of cacheRef.current.values()) {
      releaseFramePromise(job);
    }
    cacheRef.current.clear();
  }, []);

  useEffect(() => clearFrameCache, [clearFrameCache]);

  const postToHtmlStage = useCallback((cmd: Record<string, unknown>, targetOrigin?: string) => {
    try {
      iframeRef.current?.contentWindow?.postMessage(cmd, targetOrigin ?? htmlOriginRef.current);
    } catch {}
  }, []);

  // Sync stage state from main process.
  useEffect(() => {
    let disposed = false;
    let receivedPush = false;
    api
      .getStageState()
      .then((initial) => {
        if (!disposed && !receivedPush && initial) {
          htmlOriginRef.current = resolveStageOrigin(initial.htmlUrl);
          setState(initial);
          setBlackout(Boolean(initial.blackout));
        }
      })
      .catch(() => {});
    const off = api.onStageState((next) => {
      receivedPush = true;
      const nextOrigin = resolveStageOrigin(next.htmlUrl);
      htmlOriginRef.current = nextOrigin;
      setState(next);
      setBlackout(Boolean(next.blackout));
      if (next.kind === 'html' && next.slide !== lastIframeSlideRef.current) {
        lastIframeSlideRef.current = next.slide;
        postToHtmlStage({ __studioCmd: 'goto', index: next.slide - 1 }, nextOrigin);
      }
    });
    return () => {
      disposed = true;
      off();
    };
  }, [postToHtmlStage]);

  // Listen to guest HTML deck events (slidechange, present-exit, present-blackout, ready).
  useEffect(() => {
    if (!isHtmlMode) return;
    const onMessage = (e: MessageEvent) => {
      if (e.source !== iframeRef.current?.contentWindow) return;
      if (e.origin !== htmlOrigin) return;
      const d = readGuestMessage(e.data);
      if (!d) return;
      if (d.type === 'ready') {
        const target = Math.max(1, currentSlideRef.current);
        lastIframeSlideRef.current = target;
        postToHtmlStage({ __studioCmd: 'set-mode', mode: 'present' }, htmlOrigin);
        if (target > 1) postToHtmlStage({ __studioCmd: 'goto', index: target - 1 }, htmlOrigin);
        iframeRef.current?.focus();
      } else if (d.type === 'slidechange') {
        const nextSlide = d.index + 1;
        lastIframeSlideRef.current = nextSlide;
        setState((prev) => (prev ? { ...prev, slide: nextSlide } : prev));
        api.stageGoTo(nextSlide);
      } else if (d.type === 'present-exit') {
        api.closeStage();
      } else if (d.type === 'present-blackout') {
        setBlackout((b) => {
          const next = !b;
          api.stageSetBlackout?.(next);
          return next;
        });
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [isHtmlMode, htmlOrigin, postToHtmlStage]);

  // Reload PDF document whenever sourcePath or pdfVersion changes (PDF mode only).
  useEffect(() => {
    setDoc(null);
    clearFrameCache();
    if (!state || state.kind === 'html') {
      return;
    }
    let cancelled = false;
    let loadingTask: PDFDocumentLoadingTask | null = null;
    let loaded: PDFDocumentProxy | null = null;
    setError(null);

    Promise.all([api.readStagePdf(), loadPdfJs()])
      .then(([data, pdfjs]) => {
        if (cancelled) return null;
        if (!data) throw new Error(tr('找不到 PDF 文件'));
        loadingTask = openPdf(pdfjs, data);
        return loadingTask.promise;
      })
      .then((d) => {
        if (!d) return;
        loaded = d;
        if (cancelled) void d.destroy();
        else setDoc(d);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : tr('加载 PDF 失败'));
      });

    return () => {
      cancelled = true;
      clearFrameCache();
      if (loaded) {
        void loaded.destroy();
      } else if (loadingTask) {
        void loadingTask.destroy();
      }
    };
  }, [state?.sourcePath, state?.pdfVersion, state?.kind, clearFrameCache]);

  // Watch window size & HiDPI changes (debounced to avoid thrashing PDF renders during live resize).
  useEffect(() => {
    let resizeTimer: number | undefined;
    const onResize = () => {
      window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        const next = {
          width: window.innerWidth,
          height: window.innerHeight,
          dpr: window.devicePixelRatio || 1,
        };
        setViewportSize((prev) => {
          if (prev.width === next.width && prev.height === next.height && prev.dpr === next.dpr) {
            return prev;
          }
          clearFrameCache();
          return next;
        });
      }, RESIZE_DEBOUNCE_MS);
    };
    window.addEventListener('resize', onResize);
    return () => {
      window.clearTimeout(resizeTimer);
      window.removeEventListener('resize', onResize);
    };
  }, [clearFrameCache]);

  const renderFrame = useCallback(
    (pdfDoc: PDFDocumentProxy, pageNum: number, w: number, h: number, dpr: number): Promise<CachedFrame | null> => {
      if (pageNum < 1 || pageNum > pdfDoc.numPages || w <= 0 || h <= 0) return Promise.resolve(null);
      const key = `${pageNum}:${w}x${h}@${dpr}`;
      const hit = cacheRef.current.get(key);
      if (hit) {
        // Refresh LRU position on hit.
        cacheRef.current.delete(key);
        cacheRef.current.set(key, hit);
        return hit;
      }

      const job: Promise<CachedFrame | null> = pdfDoc
        .getPage(pageNum)
        .then(async (page) => {
          const base = page.getViewport({ scale: 1 });
          const fit = Math.min(w / base.width, h / base.height);
          const cssWidth = Math.max(1, Math.round(base.width * fit));
          const cssHeight = Math.max(1, Math.round(base.height * fit));
          const vp = page.getViewport({ scale: fit * dpr });
          const offscreen = document.createElement('canvas');
          offscreen.width = Math.max(1, Math.round(vp.width));
          offscreen.height = Math.max(1, Math.round(vp.height));
          const ctx = offscreen.getContext('2d', { alpha: false });
          if (!ctx) {
            offscreen.width = 0;
            offscreen.height = 0;
            page.cleanup();
            return null;
          }
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, offscreen.width, offscreen.height);
          const task = page.render({ canvasContext: ctx, viewport: vp });
          renderTasksRef.current.add(task);
          try {
            await task.promise;
            return { canvas: offscreen, cssWidth, cssHeight };
          } catch (err) {
            offscreen.width = 0;
            offscreen.height = 0;
            throw err;
          } finally {
            renderTasksRef.current.delete(task);
            page.cleanup();
          }
        })
        .catch(() => {
          if (cacheRef.current.get(key) === job) cacheRef.current.delete(key);
          return null;
        });

      if (cacheRef.current.size >= MAX_FRAME_CACHE) {
        const oldestKey = cacheRef.current.keys().next().value;
        if (oldestKey) {
          const oldestJob = cacheRef.current.get(oldestKey);
          cacheRef.current.delete(oldestKey);
          if (oldestJob) releaseFramePromise(oldestJob);
        }
      }
      cacheRef.current.set(key, job);
      return job;
    },
    [],
  );

  // Paint current slide cleanly via double-buffered blit, then pre-render neighboring pages (PDF mode).
  useEffect(() => {
    if (!doc || !state || state.kind === 'html') return;
    const pageNum = stagePdfPageForSlide(state.slide, state.total, state.hiddenSlides, doc.numPages);
    const { width, height, dpr } = viewportSize;
    let cancelled = false;

    renderFrame(doc, pageNum, width, height, dpr).then((frame) => {
      if (cancelled || !frame || !canvasRef.current) return;
      const target = canvasRef.current;
      target.style.width = `${frame.cssWidth}px`;
      target.style.height = `${frame.cssHeight}px`;
      if (target.width !== frame.canvas.width || target.height !== frame.canvas.height) {
        target.width = frame.canvas.width;
        target.height = frame.canvas.height;
      }
      const ctx = target.getContext('2d', { alpha: false });
      ctx?.drawImage(frame.canvas, 0, 0);

      for (const neighbor of [pageNum + 1, pageNum - 1, pageNum + 2]) {
        if (neighbor >= 1 && neighbor <= doc.numPages) {
          void renderFrame(doc, neighbor, width, height, dpr);
        }
      }
    });

    return () => {
      cancelled = true;
    };
  }, [doc, state?.slide, state?.total, state?.hiddenSlides, state?.kind, viewportSize, renderFrame]);

  const goTo = useCallback(
    (targetSlide: number) => {
      setBlackout(false);
      if (isHtmlMode) {
        const dir: 1 | -1 = targetSlide < currentSlideRef.current ? -1 : 1;
        const resolved = resolveVisibleStageSlide(targetSlide, totalSlidesRef.current, state?.hiddenSlides, dir);
        lastIframeSlideRef.current = resolved;
        postToHtmlStage({ __studioCmd: 'goto', index: resolved - 1 });
        setState((prev) => {
          if (!prev) return prev;
          const next = resolveVisibleStageSlide(
            targetSlide,
            prev.total,
            prev.hiddenSlides,
            targetSlide < prev.slide ? -1 : 1,
          );
          if (next === prev.slide) return prev;
          return { ...prev, slide: next };
        });
        api.stageGoTo(resolved);
        return;
      }
      const dir: 1 | -1 = targetSlide < currentSlideRef.current ? -1 : 1;
      const resolved = resolveVisibleStageSlide(targetSlide, totalSlidesRef.current, state?.hiddenSlides, dir);
      setState((prev) => {
        if (!prev) return prev;
        const next = resolveVisibleStageSlide(targetSlide, prev.total, prev.hiddenSlides, targetSlide < prev.slide ? -1 : 1);
        if (next === prev.slide) return prev;
        return { ...prev, slide: next };
      });
      api.stageGoTo(resolved);
    },
    [isHtmlMode, postToHtmlStage, state?.hiddenSlides],
  );

  const step = useCallback(
    (delta: number) => {
      setBlackout(false);
      if (isHtmlMode) {
        postToHtmlStage({ __studioCmd: 'step', delta });
        return; // <deck-stage> skips hidden slides and posts slidechange back with exact index
      }
      setState((prev) => {
        if (!prev) return prev;
        const next = stepStageSlide(prev.slide, delta, prev.total, prev.hiddenSlides);
        if (next === prev.slide) return prev;
        return { ...prev, slide: next };
      });
      api.stageStep(delta);
    },
    [isHtmlMode, postToHtmlStage],
  );

  const applyBlackout = useCallback((next: boolean) => {
    setBlackout(next);
    api.stageSetBlackout?.(next);
  }, []);

  // Keyboard & hardware presentation clicker bindings when outer stage window holds focus.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        api.closeStage();
        return;
      }
      if (e.key === 'b' || e.key === 'B' || e.key === '.') {
        e.preventDefault();
        applyBlackout(!blackout);
        return;
      }
      if (e.key === '1') {
        e.preventDefault();
        void api.setMode('guidance').catch(() => {});
        return;
      }
      if (e.key === '2') {
        e.preventDefault();
        void api.setMode('verbatim').catch(() => {});
        return;
      }
      if (blackout) {
        e.preventDefault();
        applyBlackout(false);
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
          step(1);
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
          step(-1);
          break;
        case 'Home':
          e.preventDefault();
          goTo(1);
          break;
        case 'End':
          e.preventDefault();
          if (state) goTo(state.total);
          break;
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [applyBlackout, blackout, goTo, step, state?.total]);

  // Keep keyboard focus synchronized across blackout transitions in HTML stage mode:
  // entering blackout moves focus out of the studio:// iframe so any key press exits blackout
  // instead of advancing slides behind the veil; exiting blackout returns focus to the iframe.
  useEffect(() => {
    const wasBlackout = prevBlackoutRef.current;
    prevBlackoutRef.current = blackout;
    if (blackout) {
      blackoutRef.current?.focus();
    } else if (wasBlackout && isHtmlMode) {
      iframeRef.current?.focus();
    }
  }, [blackout, isHtmlMode]);

  const scheduleHideCursor = useCallback(() => {
    window.clearTimeout(cursorTimer.current);
    cursorTimer.current = window.setTimeout(() => {
      if (!barHoverRef.current) {
        setCursorVisible(false);
        setBarVisible(false);
      }
    }, CURSOR_HIDE_MS);
  }, []);

  const revealBottomBar = useCallback(() => {
    setCursorVisible(true);
    setBarVisible(true);
    scheduleHideCursor();
  }, [scheduleHideCursor]);

  const onMouseMove = useCallback(
    (e: React.MouseEvent) => {
      setCursorVisible(true);
      const nearBottom = e.clientY >= window.innerHeight - BOTTOM_REVEAL_PX;
      setBarVisible(nearBottom || barHoverRef.current);
      scheduleHideCursor();
    },
    [scheduleHideCursor],
  );

  useEffect(() => () => window.clearTimeout(cursorTimer.current), []);

  const slide = state?.slide ?? 1;
  const total = state?.total ?? doc?.numPages ?? 1;
  const visibleSlides = state?.hiddenSlides?.length ? visibleSlideNumbers(total, state.hiddenSlides) : null;
  const firstVisible = visibleSlides?.length ? visibleSlides[0] : 1;
  const lastVisible = visibleSlides?.length ? visibleSlides[visibleSlides.length - 1] : total;

  return (
    <div
      className={`stage ${cursorVisible ? 'stage--cursor' : ''}`}
      onMouseMove={onMouseMove}
      onClick={() => {
        if (blackout) applyBlackout(false);
        else if (!isHtmlMode) step(1);
      }}
      onContextMenu={(e) => {
        if (isHtmlMode) return;
        e.preventDefault();
        if (blackout) applyBlackout(false);
        else step(-1);
      }}
    >
      {isHtmlMode ? (
        <iframe
          ref={iframeRef}
          className="stage__iframe"
          src={state!.htmlUrl}
          title={state!.name}
          allow="autoplay"
          sandbox="allow-scripts allow-same-origin"
          onLoad={() => {
            syncDeckLocale();
            iframeRef.current?.focus();
          }}
        />
      ) : error ? (
        <span className="stage__status">{tr('{0} · 按 Esc 退出', error)}</span>
      ) : (
        <canvas ref={canvasRef} className="stage__canvas" style={{ opacity: doc ? 1 : 0 }} />
      )}

      {/* Transparent bottom-edge sensor so moving to the bottom edge reveals .stage__bar over the cross-origin iframe. */}
      {isHtmlMode && !blackout && (
        <div
          className="stage__hotzone"
          aria-hidden="true"
          onMouseEnter={revealBottomBar}
          onMouseMove={revealBottomBar}
          onMouseLeave={scheduleHideCursor}
        />
      )}

      {blackout && (
        <div
          ref={blackoutRef}
          tabIndex={-1}
          style={{ outline: 'none' }}
          className="stage__blackout"
          onClick={(e) => {
            e.stopPropagation();
            applyBlackout(false);
            iframeRef.current?.focus();
          }}
        />
      )}

      <div
        className={`stage__bar ${barVisible ? 'stage__bar--visible' : ''}`}
        onMouseEnter={() => {
          barHoverRef.current = true;
          window.clearTimeout(cursorTimer.current);
          setBarVisible(true);
        }}
        onMouseLeave={() => {
          barHoverRef.current = false;
          scheduleHideCursor();
        }}
        onClick={(e) => e.stopPropagation()}
        onContextMenu={(e) => e.stopPropagation()}
      >
        <button type="button" className="stage__btn" onClick={() => step(-1)} disabled={slide <= firstVisible} aria-label={tr('上一页')}>
          ‹
        </button>
        <span className="stage__page">
          {slide} / {total}
        </span>
        <button type="button" className="stage__btn" onClick={() => step(1)} disabled={slide >= lastVisible} aria-label={tr('下一页')}>
          ›
        </button>
        <span className="stage__sep" />
        <button type="button" className="stage__btn" onClick={() => api.closeStage()} aria-label={tr('退出全屏放映')}>
          {tr('结束放映 Esc')}
        </button>
      </div>
    </div>
  );
}

function StageRoot() {
  useUiLocale();
  return (
    <ErrorBoundary label={tr('全屏放映')}>
      <Stage />
    </ErrorBoundary>
  );
}

void initUiLocale().then(() => {
  createRoot(document.getElementById('root')!).render(<StageRoot />);
});
