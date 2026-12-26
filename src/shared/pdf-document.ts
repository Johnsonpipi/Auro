// Resolve against the HTML entry, not the JS chunk in assets/. Works over both
// Vite's loopback server and file:// (including Windows drive letters and spaces).
type PdfJsModule = typeof import('pdfjs-dist');
let pending: Promise<PdfJsModule> | undefined;

export function loadPdfJs(): Promise<PdfJsModule> {
  return pending ??= Promise.all([
    import('pdfjs-dist'),
    import('pdfjs-dist/build/pdf.worker.min.mjs?url'),
  ]).then(([pdfjs, worker]) => {
    pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
    return pdfjs;
  }).catch((err) => {
    pending = undefined;
    throw err;
  });
}

export function openPdf(pdfjs: PdfJsModule, data: Uint8Array | ArrayBuffer) {
  return pdfjs.getDocument({
    data,
    isEvalSupported: false,
    useWorkerFetch: false,
    cMapUrl: new URL('./pdfjs/cmaps/', document.baseURI).href,
    cMapPacked: true,
    standardFontDataUrl: new URL('./pdfjs/standard_fonts/', document.baseURI).href,
  });
}
