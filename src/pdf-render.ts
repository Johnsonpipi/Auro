import { loadPdfJs, openPdf } from './shared/pdf-document';
import type { PDFDocumentLoadingTask, PDFDocumentProxy } from 'pdfjs-dist';

// This sandboxed window has no preload or access to the filesystem.
const MAX_CACHED_DOCS = 2;
const PDF_DOC_CACHE_MISS = '__PDF_DOC_MISS__';

interface CachedPdfDocEntry {
  task: PDFDocumentLoadingTask;
  doc: PDFDocumentProxy;
}

const cachedDocs = new Map<string, CachedPdfDocEntry>();

function decodeBase64Bytes(base64: string): Uint8Array {
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function renderPageFromDoc(
  doc: PDFDocumentProxy,
  pageNumber: number,
  maxEdge: number,
  quality: number,
): Promise<string> {
  if (pageNumber < 1 || pageNumber > doc.numPages) return '';
  const page = await doc.getPage(pageNumber);
  let canvas: HTMLCanvasElement | null = null;
  try {
    const base = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: maxEdge / Math.max(base.width, base.height, 1) });
    canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(viewport.width));
    canvas.height = Math.max(1, Math.round(viewport.height));
    const ctx = canvas.getContext('2d');
    if (!ctx) return '';
    await page.render({ canvasContext: ctx, viewport, background: '#fff' }).promise;
    const url = canvas.toDataURL('image/jpeg', quality);
    const prefix = 'data:image/jpeg;base64,';
    return url.startsWith(prefix) ? url.slice(prefix.length) : '';
  } finally {
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
      canvas = null;
    }
    try {
      page.cleanup();
    } catch {}
  }
}

async function ensureCachedDoc(docKey: string, base64: string): Promise<PDFDocumentProxy | null> {
  const existing = cachedDocs.get(docKey);
  if (existing) {
    // Touch LRU order
    cachedDocs.delete(docKey);
    cachedDocs.set(docKey, existing);
    return existing.doc;
  }
  if (!base64) return null;
  const bytes = decodeBase64Bytes(base64);
  const task = openPdf(await loadPdfJs(), bytes);
  try {
    const doc = await task.promise;
    while (cachedDocs.size >= MAX_CACHED_DOCS) {
      const oldestKey = cachedDocs.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = cachedDocs.get(oldestKey);
      cachedDocs.delete(oldestKey);
      if (oldest) {
        void oldest.task.destroy().catch(() => {});
      }
    }
    cachedDocs.set(docKey, { task, doc });
    return doc;
  } catch (err) {
    void task.destroy().catch(() => {});
    throw err;
  }
}

async function renderPdfPage(
  base64: string,
  pageNumber: number,
  maxEdge: number,
  quality: number,
  docKey?: string,
) {
  if (docKey) {
    const doc = await ensureCachedDoc(docKey, base64);
    if (!doc) return PDF_DOC_CACHE_MISS;
    return renderPageFromDoc(doc, pageNumber, maxEdge, quality);
  }
  const bytes = decodeBase64Bytes(base64);
  const task = openPdf(await loadPdfJs(), bytes);
  try {
    const doc = await task.promise;
    return await renderPageFromDoc(doc, pageNumber, maxEdge, quality);
  } finally {
    await task.destroy();
  }
}

async function releasePdfDocuments(docKey?: string) {
  if (docKey) {
    const entry = cachedDocs.get(docKey);
    if (entry) {
      cachedDocs.delete(docKey);
      await entry.task.destroy().catch(() => {});
    }
    return;
  }
  const entries = [...cachedDocs.values()];
  cachedDocs.clear();
  await Promise.all(entries.map((entry) => entry.task.destroy().catch(() => {})));
}

Object.assign(window, { renderPdfPage, releasePdfDocuments });
