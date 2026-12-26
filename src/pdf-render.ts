import { loadPdfJs, openPdf } from './shared/pdf-document';

// This sandboxed window has no preload or access to the filesystem.
async function renderPdfPage(base64: string, pageNumber: number, maxEdge: number, quality: number) {
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const task = openPdf(await loadPdfJs(), bytes);
  try {
    const doc = await task.promise;
    if (pageNumber < 1 || pageNumber > doc.numPages) return '';
    const page = await doc.getPage(pageNumber);
    const base = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: maxEdge / Math.max(base.width, base.height, 1) });
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(viewport.width));
    canvas.height = Math.max(1, Math.round(viewport.height));
    const ctx = canvas.getContext('2d');
    if (!ctx) return '';
    await page.render({ canvasContext: ctx, viewport, background: '#fff' }).promise;
    const url = canvas.toDataURL('image/jpeg', quality);
    const prefix = 'data:image/jpeg;base64,';
    return url.startsWith(prefix) ? url.slice(prefix.length) : '';
  } finally {
    await task.destroy();
  }
}

Object.assign(window, { renderPdfPage });
