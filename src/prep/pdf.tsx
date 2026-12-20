import type { PDFDocumentLoadingTask, PDFDocumentProxy } from 'pdfjs-dist';
import { memo, useEffect, useRef, useState } from 'react';
import { api } from '../api';

type PdfJsModule = typeof import('pdfjs-dist');
let pdfJsPromise: Promise<PdfJsModule> | null = null;

function loadPdfJs(): Promise<PdfJsModule> {
  if (!pdfJsPromise) {
    pdfJsPromise = Promise.all([
      import('pdfjs-dist'),
      import('pdfjs-dist/build/pdf.worker.min.mjs?url'),
    ])
      .then(([pdfjs, workerMod]) => {
        pdfjs.GlobalWorkerOptions.workerSrc = workerMod.default;
        return pdfjs;
      })
      .catch((err) => {
        pdfJsPromise = null;
        throw err;
      });
  }
  return pdfJsPromise;
}

// ── Cover thumbnail cache (renders page 1 to a lightweight dataURL then destroys the PDF doc) ──

const COVER_CACHE_MAX = 64;
const coverCache = new Map<string, string>();
const coverInFlight = new Map<string, Promise<string | null>>();
let coverCacheEpoch = 0;

export function clearPdfCoverCache(): void {
  coverCacheEpoch += 1;
  coverCache.clear();
  coverInFlight.clear();
}

const COVER_MAX_CONCURRENT = 3;
let coverActive = 0;
const coverQueue: Array<() => void> = [];

function runCoverTask<T>(fn: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const start = () => {
      coverActive++;
      fn()
        .then(resolve, reject)
        .finally(() => {
          coverActive--;
          const next = coverQueue.shift();
          if (next) next();
        });
    };
    if (coverActive < COVER_MAX_CONCURRENT) start();
    else coverQueue.push(start);
  });
}

function setCoverCache(key: string, url: string) {
  if (coverCache.has(key)) coverCache.delete(key);
  coverCache.set(key, url);
  if (coverCache.size > COVER_CACHE_MAX) {
    const oldest = coverCache.keys().next().value;
    if (oldest !== undefined) coverCache.delete(oldest);
  }
}

async function renderCoverDataUrl(deckId: string, width: number): Promise<string | null> {
  let loadingTask: PDFDocumentLoadingTask | null = null;
  let doc: PDFDocumentProxy | null = null;
  const offscreen = document.createElement('canvas');
  try {
    const [data, pdfjs] = await Promise.all([api.readPdf(deckId), loadPdfJs()]);
    if (!data) return null;
    loadingTask = pdfjs.getDocument({ data, isEvalSupported: false });
    doc = await loadingTask.promise;
    if (!doc || doc.numPages < 1) return null;
    const page = await doc.getPage(1);
    try {
      const base = page.getViewport({ scale: 1 });
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const viewport = page.getViewport({ scale: (width / base.width) * dpr });
      offscreen.width = Math.max(1, Math.round(viewport.width));
      offscreen.height = Math.max(1, Math.round(viewport.height));
      const ctx = offscreen.getContext('2d');
      if (!ctx) return null;
      await page.render({ canvasContext: ctx, viewport }).promise;
      const webp = offscreen.toDataURL('image/webp', 0.86);
      return webp.startsWith('data:image/webp') ? webp : offscreen.toDataURL('image/png');
    } finally {
      page.cleanup();
    }
  } catch {
    return null;
  } finally {
    offscreen.width = 0;
    offscreen.height = 0;
    if (doc) void doc.destroy();
    else if (loadingTask) void loadingTask.destroy();
  }
}

export function usePdfCoverUrl(
  version: number | undefined,
  deckId: string | undefined,
  enabled = true,
  width = 280,
): string | null {
  const key = version && deckId ? `${deckId}:${version}:${width}` : null;
  const [url, setUrl] = useState<string | null>(() => (key ? coverCache.get(key) ?? null : null));

  useEffect(() => {
    if (!key || !deckId || !enabled) {
      setUrl(key ? coverCache.get(key) ?? null : null);
      return;
    }
    const cached = coverCache.get(key);
    if (cached) {
      // Refresh LRU recency
      setCoverCache(key, cached);
      setUrl(cached);
      return;
    }
    setUrl(null);
    let cancelled = false;
    const epoch = coverCacheEpoch;
    let promise = coverInFlight.get(key);
    if (!promise) {
      promise = runCoverTask(() => renderCoverDataUrl(deckId, width))
        .then((result) => {
          if (result && coverCacheEpoch === epoch) setCoverCache(key, result);
          return coverCacheEpoch === epoch ? result : null;
        })
        .finally(() => {
          if (coverInFlight.get(key) === promise) {
            coverInFlight.delete(key);
          }
        });
      coverInFlight.set(key, promise);
    }
    promise.then((result) => {
      if (!cancelled && coverCacheEpoch === epoch && result) setUrl(result);
    });
    return () => {
      cancelled = true;
    };
  }, [key, deckId, enabled, width]);

  return url;
}

// The slides.pdf exported during generation, reloaded whenever `version` (deck.pdfExportedAt) changes.
// Without `deckId` it is the deck on screen; with one, an earlier deck's (home page covers).
export function useSlidesPdf(version: number | undefined, deckId?: string): PDFDocumentProxy | null {
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  useEffect(() => {
    setDoc(null);
    if (!version) return;
    let cancelled = false;
    let loadingTask: PDFDocumentLoadingTask | null = null;
    let loaded: PDFDocumentProxy | null = null;
    Promise.all([api.readPdf(deckId), loadPdfJs()])
      .then(([data, pdfjs]) => {
        if (cancelled || !data) return null;
        loadingTask = pdfjs.getDocument({ data, isEvalSupported: false });
        return loadingTask.promise;
      })
      .then((d) => {
        if (!d) return;
        loaded = d;
        if (cancelled) void d.destroy();
        else setDoc(d);
      })
      .catch(() => {
        if (!cancelled) setDoc(null);
      });
    return () => {
      cancelled = true;
      if (loaded) void loaded.destroy();
      else if (loadingTask) void loadingTask.destroy();
    };
  }, [version, deckId]);
  return doc;
}

// Quantize render width slightly so minor layout changes don't constantly re-rasterize.
function quantizeWidth(w: number): number {
  return Math.max(64, Math.ceil(w / 32) * 32);
}

// One PDF page drawn at the element's width. `page` is null for hidden slides, which have no page.
export const SlideImage = memo(function SlideImage({
  doc,
  page,
  width,
  label,
  fluid,
}: {
  doc: PDFDocumentProxy | null;
  page: number | null;
  width: number;
  label?: string;
  fluid?: boolean;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [ratio, setRatio] = useState(9 / 16);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const renderedTargetRef = useRef<{ doc: PDFDocumentProxy | null; page: number | null }>({ doc: null, page: null });
  const [renderWidth, setRenderWidth] = useState(() => quantizeWidth(width));

  // Debounce width-only changes so dragging window edge or toggling sidebar never flashes or re-renders at 60Hz.
  useEffect(() => {
    const target = quantizeWidth(width);
    const samePage = renderedTargetRef.current.doc === doc && renderedTargetRef.current.page === page;
    if (!samePage) {
      setRenderWidth(target);
      return;
    }
    if (target === renderWidth) return;
    const timer = window.setTimeout(() => setRenderWidth(target), 150);
    return () => window.clearTimeout(timer);
  }, [width, doc, page, renderWidth]);

  // Release canvas GPU backing store on unmount.
  useEffect(() => {
    const el = canvas.current;
    return () => {
      if (el) {
        el.width = 0;
        el.height = 0;
      }
    };
  }, []);

  useEffect(() => {
    const samePage = renderedTargetRef.current.doc === doc && renderedTargetRef.current.page === page;
    if (!samePage) {
      setReady(false);
      setFailed(false);
    }
    if (!doc || !page || page > doc.numPages || !canvas.current) {
      renderedTargetRef.current = { doc: null, page: null };
      setReady(false);
      return;
    }

    let cancelled = false;
    let task: ReturnType<Awaited<ReturnType<PDFDocumentProxy['getPage']>>['render']> | null = null;
    let offscreen: HTMLCanvasElement | null = null;

    doc
      .getPage(page)
      .then((p) => {
        if (cancelled || !canvas.current) {
          p.cleanup();
          return;
        }
        const base = p.getViewport({ scale: 1 });
        setRatio(base.height / base.width);
        const dpr = window.devicePixelRatio || 1;
        const viewport = p.getViewport({ scale: (renderWidth / base.width) * dpr });
        const targetW = Math.max(1, Math.round(viewport.width));
        const targetH = Math.max(1, Math.round(viewport.height));

        // Double-buffer via an offscreen canvas when re-rendering the same page at a new width
        // so the visible canvas never flickers blank mid-render.
        const useBuffer = samePage && canvas.current.width > 0 && canvas.current.height > 0;
        const paintEl = useBuffer ? (offscreen = document.createElement('canvas')) : canvas.current;
        paintEl.width = targetW;
        paintEl.height = targetH;
        const ctx = paintEl.getContext('2d');
        if (!ctx) {
          p.cleanup();
          if (!cancelled) setFailed(true);
          return;
        }
        task = p.render({ canvasContext: ctx, viewport });
        task.promise
          .then(() => {
            if (cancelled || !canvas.current) return;
            if (offscreen) {
              const dest = canvas.current;
              dest.width = targetW;
              dest.height = targetH;
              const destCtx = dest.getContext('2d');
              destCtx?.drawImage(offscreen, 0, 0);
            }
            renderedTargetRef.current = { doc, page };
            setFailed(false);
            setReady(true);
          })
          .catch((err) => {
            if (cancelled) return;
            if (err && typeof err === 'object' && 'name' in err && (err as { name?: string }).name === 'RenderingCancelledException') return;
            setFailed(true);
          })
          .finally(() => {
            p.cleanup();
            if (offscreen) {
              offscreen.width = 0;
              offscreen.height = 0;
              offscreen = null;
            }
          });
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });

    return () => {
      cancelled = true;
      task?.cancel();
      if (offscreen) {
        offscreen.width = 0;
        offscreen.height = 0;
        offscreen = null;
      }
    };
  }, [doc, page, renderWidth]);

  const placeholderText = failed
    ? label || '预览加载失败'
    : (label ?? (page === null ? '隐藏页' : ''));

  return (
    <div className="slide-image" style={fluid ? { width: '100%', aspectRatio: `${1 / ratio}` } : { width, height: Math.round(width * ratio) }}>
      <canvas ref={canvas} style={{ opacity: ready ? 1 : 0 }} />
      {!ready && <span className="slide-image__placeholder">{placeholderText}</span>}
    </div>
  );
});
