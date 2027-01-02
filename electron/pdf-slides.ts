import { tr } from './i18n';
import { execFile } from 'child_process';
import { existsSync } from 'fs';
import { readFile, stat } from 'fs/promises';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { SlideSource } from './types';

// Reads a PDF presentation page by page.
// On macOS, uses Quartz PDFKit via JXA (fast native rendering + thumbnail fingerprint).
// On Windows/Linux (non-darwin), uses pdfjs-dist so no OS-specific tools or PowerPoint are needed.
// Each page gets both its extracted text and a deterministic visual/content fingerprint (`media`),
// so `deck-sync` can detect swapped charts or modified image-only slides just like `.pptx`.

const MAX_TEXT_CHARS = 1500;
const MAX_TITLE_CHARS = 52;
const MAX_CACHE = 16;
export const MAX_PDF_PAGES = 300;

const cache = new Map<string, Promise<SlideSource[]>>();

// Native ESM dynamic import helper so TypeScript (module: commonjs) does not downlevel `import()`
// to `require()`, allowing ESM-only `pdfjs-dist` v4 to load cleanly in Node and Electron CJS.
const importEsm = new Function('specifier', 'return import(specifier)') as <T>(specifier: string) => Promise<T>;

interface PdfJsTextItem {
  str?: string;
  hasEOL?: boolean;
  width?: number;
  height?: number;
  transform?: number[];
}

interface PdfJsPage {
  view?: number[];
  getTextContent: () => Promise<{ items: PdfJsTextItem[] }>;
  getOperatorList: () => Promise<{ fnArray: number[]; argsArray: unknown[] }>;
  cleanup?: () => void;
}

interface PdfJsDocument {
  numPages: number;
  getPage: (pageNumber: number) => Promise<PdfJsPage>;
  destroy: () => Promise<void>;
}

interface PdfJsLoadingTask {
  promise: Promise<PdfJsDocument>;
  destroy: () => Promise<void>;
}

interface PdfJsModule {
  GlobalWorkerOptions: { workerSrc: string };
  PasswordResponses?: { NEED_PASSWORD?: number; INCORRECT_PASSWORD?: number };
  getDocument: (params: Record<string, unknown>) => PdfJsLoadingTask;
}

interface PdfJsRuntime {
  pdfjs: PdfJsModule;
  cMapUrl?: string;
  standardFontDataUrl?: string;
}

let cachedPdfJsRuntime: Promise<PdfJsRuntime> | null = null;

async function loadPdfJsRuntime(): Promise<PdfJsRuntime> {
  if (!cachedPdfJsRuntime) {
    cachedPdfJsRuntime = (async () => {
      const pkgJsonPath = require.resolve('pdfjs-dist/package.json');
      const pkgDir = path.dirname(pkgJsonPath);
      const legacyPdfPath = path.join(pkgDir, 'legacy', 'build', 'pdf.mjs');
      const legacyWorkerPath = path.join(pkgDir, 'legacy', 'build', 'pdf.worker.mjs');
      const pdfPath = existsSync(legacyPdfPath) ? legacyPdfPath : path.join(pkgDir, 'build', 'pdf.mjs');
      const workerPath = existsSync(legacyWorkerPath)
        ? legacyWorkerPath
        : path.join(pkgDir, 'build', 'pdf.worker.mjs');

      const pdfjs = await importEsm<PdfJsModule>(pathToFileURL(pdfPath).href);
      if (existsSync(workerPath)) {
        pdfjs.GlobalWorkerOptions.workerSrc = pathToFileURL(workerPath).href;
      }
      const cmapsDir = path.join(pkgDir, 'cmaps');
      const standardFontsDir = path.join(pkgDir, 'standard_fonts');
      return {
        pdfjs,
        // Node's pdfjs-dist fetchData uses fs.promises.readFile(url), which expects filesystem paths.
        cMapUrl: existsSync(cmapsDir) ? `${cmapsDir}${path.sep}` : undefined,
        standardFontDataUrl: existsSync(standardFontsDir) ? `${standardFontsDir}${path.sep}` : undefined,
      };
    })().catch((err) => {
      cachedPdfJsRuntime = null;
      throw err;
    });
  }
  return cachedPdfJsRuntime;
}

function fnvHex(str: string): string {
  let h1 = 0x811c9dc5 >>> 0;
  let h2 = 0x01000193 >>> 0;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ ((c << 1) | 1), 0x85ebca6b) >>> 0;
  }
  return `00000000${h1.toString(16)}`.slice(-8) + `00000000${h2.toString(16)}`.slice(-8);
}

function isPasswordError(err: unknown, pdfjs: PdfJsModule): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; code?: number; message?: string };
  if (e.name === 'PasswordException') return true;
  const need = pdfjs.PasswordResponses?.NEED_PASSWORD ?? 1;
  const wrong = pdfjs.PasswordResponses?.INCORRECT_PASSWORD ?? 2;
  if (e.code === need || e.code === wrong) return true;
  return /password/i.test(String(e.message ?? ''));
}

function textContentToRawString(items: PdfJsTextItem[]): string {
  const lines: string[] = [];
  let currentLine = '';
  let lastY: number | null = null;
  let lastEndX: number | null = null;
  let lastLineHeight = 12;

  const flush = () => {
    if (currentLine.length > 0) {
      lines.push(currentLine);
      currentLine = '';
    }
    lastEndX = null;
  };

  for (const item of items) {
    if (typeof item.str !== 'string') continue;
    const text = item.str;
    const transform = Array.isArray(item.transform) ? item.transform : null;
    const x = transform && typeof transform[4] === 'number' ? transform[4] : null;
    const y = transform && typeof transform[5] === 'number' ? transform[5] : null;
    const height =
      (typeof item.height === 'number' && item.height > 0 ? item.height : 0) ||
      (transform && typeof transform[3] === 'number' ? Math.abs(transform[3]) : 0) ||
      lastLineHeight;

    if (currentLine.length > 0 && y !== null && lastY !== null) {
      const yDelta = Math.abs(y - lastY);
      if (yDelta > Math.max(2, Math.min(height, lastLineHeight) * 0.45)) {
        flush();
      }
    }

    if (text.length > 0) {
      if (currentLine.length > 0 && !/\s$/.test(currentLine) && !/^\s/.test(text)) {
        const gap = x !== null && lastEndX !== null ? x - lastEndX : 0;
        const spaceThreshold = Math.max(1.5, height * 0.18);
        if (gap > spaceThreshold) {
          currentLine += ' ';
        }
      }
      currentLine += text;
      if (x !== null) {
        const w = typeof item.width === 'number' && Number.isFinite(item.width) ? item.width : 0;
        lastEndX = x + w;
      }
      if (y !== null) lastY = y;
      lastLineHeight = height;
    }

    if (item.hasEOL) {
      flush();
      lastY = null;
    }
  }
  flush();
  return lines.join('\n');
}

const VOLATILE_PDFJS_ID_RE = /^(g|img|p|sh|smask)_d\d+_/i;
const VOLATILE_IMG_PAGE_ID_RE = /^img_p\d+_\d+$/i;

function normalizePdfJsResourceId(raw: string): string {
  if (VOLATILE_IMG_PAGE_ID_RE.test(raw)) return 'img_ref';
  if (VOLATILE_PDFJS_ID_RE.test(raw)) {
    return raw.replace(VOLATILE_PDFJS_ID_RE, '$1_d_');
  }
  return raw;
}

function isNumericTypedArray(val: unknown): val is ArrayLike<number> & ArrayBufferView {
  return ArrayBuffer.isView(val) && !(val instanceof DataView) && 'length' in val;
}

function serializeOpValue(val: unknown, depth = 0): string {
  if (val === null || val === undefined) return '';
  if (typeof val === 'number') {
    return Number.isFinite(val) ? String(Math.round(val * 100)) : 'NaN';
  }
  if (typeof val === 'string') {
    return normalizePdfJsResourceId(val).slice(0, 64);
  }
  if (typeof val === 'boolean') {
    return val ? '1' : '0';
  }
  if (depth >= 3) return '';

  if (isNumericTypedArray(val)) {
    const len = val.length;
    if (len === 0) return '[]';
    const maxSamples = 256;
    const step = len > maxSamples ? len / maxSamples : 1;
    const nums: string[] = [];
    for (let k = 0; k < Math.min(len, maxSamples); k++) {
      const idx = step === 1 ? k : Math.floor(k * step);
      const n = val[idx];
      nums.push(Number.isFinite(n) ? String(Math.round(n * 100)) : 'NaN');
    }
    return `t${len}[${nums.join(',')}]`;
  }

  if (Array.isArray(val)) {
    const len = val.length;
    if (len === 0) return '[]';
    const maxItems = 256;
    const items: string[] = [];
    for (let k = 0; k < Math.min(len, maxItems); k++) {
      items.push(serializeOpValue(val[k], depth + 1));
    }
    const suffix = len > maxItems ? `,..${len}` : '';
    return `[${items.join(',')}${suffix}]`;
  }

  if (typeof val === 'object') {
    const obj = val as Record<string, unknown>;
    // Inline image descriptor: { width, height, kind, data }
    if (typeof obj.width === 'number' && typeof obj.height === 'number') {
      const dataSig = obj.data ? serializeOpValue(obj.data, depth + 1) : '';
      const kindSig = typeof obj.kind === 'number' ? `,k=${obj.kind}` : '';
      return `img(${Math.round(obj.width)}x${Math.round(obj.height)}${kindSig}${dataSig ? `,${dataSig}` : ''})`;
    }
    // Text glyph object from OPS.showText: { unicode, fontChar, width, ... }
    if (typeof obj.unicode === 'string' || typeof obj.fontChar === 'string') {
      const ch = typeof obj.unicode === 'string' ? obj.unicode : String(obj.fontChar);
      const w = typeof obj.width === 'number' && Number.isFinite(obj.width) ? Math.round(obj.width) : '';
      return `g(${ch.slice(0, 8)}${w !== '' ? `:${w}` : ''})`;
    }
  }

  return '';
}

async function fingerprintPdfJsPage(page: PdfJsPage): Promise<string | undefined> {
  try {
    const ops = await page.getOperatorList();
    const parts: string[] = [];
    if (Array.isArray(page.view)) {
      parts.push(page.view.map((n) => Math.round(n * 10)).join(','));
    }
    const maxOps = Math.min(ops.fnArray.length, 4000);
    parts.push(`n:${ops.fnArray.length}`);
    for (let i = 0; i < maxOps; i++) {
      const fn = ops.fnArray[i];
      // OPS.dependency (1) only lists volatile internal font/image loader IDs; skip it so
      // cross-load object counter differences never perturb the visual fingerprint.
      if (fn === 1) continue;
      const args = ops.argsArray?.[i];
      const argSig = serializeOpValue(args, 0);
      parts.push(argSig ? `${fn}:${argSig}` : String(fn));
    }
    return fnvHex(parts.join('|'));
  } catch {
    return undefined;
  }
}

export async function readPdfSlidesWithPdfJs(
  pdfPath: string,
  opts?: { maxPages?: number },
): Promise<SlideSource[]> {
  const resolvedPdfPath = path.resolve(pdfPath);
  const info = await stat(resolvedPdfPath).catch(() => null);
  if (!info || !info.isFile()) throw new Error(tr('找不到这份 PDF 文件，可能已被移动或删除'));

  const maxPages = opts?.maxPages ?? MAX_PDF_PAGES;
  const runtime = await loadPdfJsRuntime();
  const buf = await readFile(resolvedPdfPath);
  const data = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);

  const loadingTask = runtime.pdfjs.getDocument({
    data,
    useWorkerFetch: false,
    isEvalSupported: false,
    disableFontFace: true,
    verbosity: 0,
    ...(runtime.cMapUrl ? { cMapUrl: runtime.cMapUrl, cMapPacked: true } : {}),
    ...(runtime.standardFontDataUrl ? { standardFontDataUrl: runtime.standardFontDataUrl } : {}),
  });

  let doc: PdfJsDocument | null = null;
  try {
    try {
      doc = await loadingTask.promise;
    } catch (err) {
      if (isPasswordError(err, runtime.pdfjs)) {
        throw new Error(tr('这份 PDF 设了密码保护，请先解除密码后再导入'));
      }
      throw new Error(tr('无法打开这份 PDF 文件，请检查文件是否损坏'));
    }

    const count = Number(doc.numPages);
    if (!Number.isFinite(count) || count < 1) {
      throw new Error(tr('这份 PDF 没有任何页面'));
    }
    if (count > maxPages) {
      throw new Error(tr('这份 PDF 共 {0} 页，超过上限（{1} 页），请拆分后再导入', count, maxPages));
    }

    const slides: SlideSource[] = [];
    for (let i = 1; i <= count; i++) {
      const page = await doc.getPage(i);
      try {
        const tc = await page.getTextContent();
        let raw = textContentToRawString(tc.items);
        if (raw.length > 4000) raw = raw.slice(0, 4000);
        const { title, text } = extractPdfPageText(raw);
        const media = await fingerprintPdfJsPage(page);
        slides.push({
          index: i,
          hidden: false,
          title,
          text,
          notes: '',
          media,
        });
      } finally {
        try {
          page.cleanup?.();
        } catch {}
      }
    }
    return slides;
  } finally {
    if (doc) {
      await doc.destroy().catch(() => {});
    }
    await loadingTask.destroy().catch(() => {});
  }
}

export function formatPdfPageBlock(pageNumber: number, rawText: string): string {
  const cleaned = rawText.replace(/\r\n?/g, '\n').trim();
  if (!cleaned) return '';
  return `[P${pageNumber}]\n${cleaned}`;
}

export function formatPdfPages(
  pages: ReadonlyArray<{ pageNumber: number; text: string }>,
  maxChars = 600_000,
): string {
  const blocks: string[] = [];
  let total = 0;
  for (const page of pages) {
    const marked = formatPdfPageBlock(page.pageNumber, page.text);
    if (!marked) continue;
    blocks.push(marked);
    total += marked.length + 2;
    if (total >= maxChars) break;
  }
  return blocks.join('\n\n').slice(0, maxChars);
}

export async function readPdfTextWithPdfJs(
  pdfPath: string,
  opts?: { maxChars?: number },
): Promise<string> {
  const resolvedPdfPath = path.resolve(pdfPath);
  const info = await stat(resolvedPdfPath).catch(() => null);
  if (!info || !info.isFile()) throw new Error(tr('找不到这份 PDF 文件，可能已被移动或删除'));

  const maxChars = opts?.maxChars ?? 600_000;
  const runtime = await loadPdfJsRuntime();
  const buf = await readFile(resolvedPdfPath);
  const data = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);

  const loadingTask = runtime.pdfjs.getDocument({
    data,
    useWorkerFetch: false,
    isEvalSupported: false,
    disableFontFace: true,
    verbosity: 0,
    ...(runtime.cMapUrl ? { cMapUrl: runtime.cMapUrl, cMapPacked: true } : {}),
    ...(runtime.standardFontDataUrl ? { standardFontDataUrl: runtime.standardFontDataUrl } : {}),
  });

  let doc: PdfJsDocument | null = null;
  try {
    try {
      doc = await loadingTask.promise;
    } catch (err) {
      if (isPasswordError(err, runtime.pdfjs)) {
        throw new Error(tr('这份 PDF 设了密码保护，请先解除密码后再导入'));
      }
      throw new Error(tr('无法打开这份 PDF 文件，请检查文件是否损坏'), { cause: err });
    }

    const pages: string[] = [];
    let total = 0;
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      try {
        const tc = await page.getTextContent();
        const marked = formatPdfPageBlock(i, textContentToRawString(tc.items));
        if (marked) {
          pages.push(marked);
          total += marked.length + 2;
          if (total >= maxChars) break;
        }
      } finally {
        try {
          page.cleanup?.();
        } catch {}
      }
    }
    return pages.join('\n\n').slice(0, maxChars);
  } finally {
    if (doc) {
      await doc.destroy().catch(() => {});
    }
    await loadingTask.destroy().catch(() => {});
  }
}

export const JXA_READ_PDF = `
ObjC.import("Foundation");
ObjC.import("Quartz");
ObjC.import("AppKit");

function fnvHex(str) {
  var h1 = 0x811c9dc5 >>> 0;
  var h2 = 0x01000193 >>> 0;
  for (var i = 0; i < str.length; i++) {
    var c = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ ((c << 1) | 1), 0x85ebca6b) >>> 0;
  }
  return ("00000000" + h1.toString(16)).slice(-8) + ("00000000" + h2.toString(16)).slice(-8);
}

function readOnePage(doc, idx, thumbSize) {
  var page = doc.pageAtIndex(idx);
  if (!page || page.isNil()) {
    return { raw: "", media: "" };
  }
  var s = page.string;
  var raw = s && !s.isNil() ? s.js : "";
  s = null;
  if (raw.length > 4000) raw = raw.slice(0, 4000);
  var media = "";
  var img = page.thumbnailOfSizeForBox(thumbSize, $.kPDFDisplayBoxMediaBox);
  if (img && !img.isNil()) {
    var tiff = img.TIFFRepresentation;
    if (tiff && !tiff.isNil()) {
      var b64 = tiff.base64EncodedStringWithOptions(0);
      if (b64 && !b64.isNil()) media = fnvHex(b64.js);
      b64 = null;
    }
    tiff = null;
  }
  img = null;
  page = null;
  return { raw: raw, media: media };
}

function run(argv) {
  var url = $.NSURL.fileURLWithPath(argv[0]);
  var doc = $.PDFDocument.alloc.initWithURL(url);
  if (!doc || doc.isNil()) return JSON.stringify({ error: "open" });
  if (doc.isLocked) return JSON.stringify({ error: "locked" });
  var count = Number(doc.pageCount);
  if (!count || count < 1) return JSON.stringify({ error: "empty" });
  var maxPages = ${MAX_PDF_PAGES};
  if (count > maxPages) return JSON.stringify({ error: "too_many_pages", pageCount: count, maxPages: maxPages });
  var pages = [];
  var thumbSize = $.NSMakeSize(160, 160);
  var runLoop = $.NSRunLoop.currentRunLoop;
  for (var i = 0; i < count; i++) {
    pages.push(readOnePage(doc, i, thumbSize));
    if ((i + 1) % 8 === 0) {
      // Drain runloop autorelease pool periodically without retaining NSAutoreleasePool (which JXA forbids).
      runLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0));
    }
  }
  return JSON.stringify({ pages: pages });
}
`;

const PAGE_NUMBER_LINE = /^(\d+|p\.?\s*\d+|page\s*\d+(\s*of\s*\d+)?|第\s*\d+\s*页|[\d\s/|.·—–-]+)$/i;

export function extractPdfPageText(raw: string): { title: string; text: string } {
  const cleanedLines = raw
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000\f\v]+/g, '')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim());

  const nonEmpty = cleanedLines.filter(Boolean);
  const candidate = nonEmpty.find((line) => line.length >= 2 && !PAGE_NUMBER_LINE.test(line)) ?? '';
  let title = candidate;
  if (title.length > MAX_TITLE_CHARS) {
    const cut = title.slice(0, MAX_TITLE_CHARS).search(/[。！？；：.!?;:]/);
    title = (cut >= 6 ? title.slice(0, cut) : title.slice(0, 44)).trim();
  }

  const text = cleanedLines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, MAX_TEXT_CHARS);

  return { title, text };
}

interface JxaPdfResult {
  error?: 'open' | 'locked' | 'empty' | 'too_many_pages';
  pageCount?: number;
  maxPages?: number;
  pages?: { raw: string; media: string }[];
}

export async function readPdfSlides(pdfPath: string): Promise<SlideSource[]> {
  const resolvedPdfPath = path.resolve(pdfPath);
  const info = await stat(resolvedPdfPath).catch(() => null);
  if (!info || !info.isFile()) throw new Error(tr('找不到这份 PDF 文件，可能已被移动或删除'));

  const key = `${resolvedPdfPath}:${info.mtimeMs}`;
  const hit = cache.get(key);
  if (hit) return hit.then(cloneSlides);

  let task: Promise<SlideSource[]>;
  if (process.platform === 'darwin') {
    task = new Promise<SlideSource[]>((resolve, reject) => {
      execFile(
        'osascript',
        ['-l', 'JavaScript', '-e', JXA_READ_PDF, '--', resolvedPdfPath],
        { timeout: 45_000, maxBuffer: 24 * 1024 * 1024 },
        (err, stdout, stderr) => {
          if (err) {
            cache.delete(key);
            reject(new Error(tr('读取 PDF 失败：{0}', stderr.trim() || err.message)));
            return;
          }
          let parsed: JxaPdfResult;
          try {
            parsed = JSON.parse(stdout.trim()) as JxaPdfResult;
          } catch {
            cache.delete(key);
            reject(new Error(tr('读取 PDF 失败：返回格式异常')));
            return;
          }
          if (parsed.error === 'locked') {
            cache.delete(key);
            reject(new Error(tr('这份 PDF 设了密码保护，请先解除密码后再导入')));
            return;
          }
          if (parsed.error === 'empty') {
            cache.delete(key);
            reject(new Error(tr('这份 PDF 没有任何页面')));
            return;
          }
          if (parsed.error === 'too_many_pages') {
            cache.delete(key);
            const count = parsed.pageCount ?? MAX_PDF_PAGES + 1;
            const cap = parsed.maxPages ?? MAX_PDF_PAGES;
            reject(new Error(tr('这份 PDF 共 {0} 页，超过上限（{1} 页），请拆分后再导入', count, cap)));
            return;
          }
          if (parsed.error || !parsed.pages?.length) {
            cache.delete(key);
            reject(new Error(tr('无法打开这份 PDF 文件，请检查文件是否损坏')));
            return;
          }
          const slides: SlideSource[] = parsed.pages.map((p, i) => {
            const { title, text } = extractPdfPageText(p.raw ?? '');
            return {
              index: i + 1,
              hidden: false,
              title,
              text,
              notes: '',
              media: p.media || undefined,
            };
          });
          resolve(slides);
        },
      );
    });
  } else {
    task = readPdfSlidesWithPdfJs(resolvedPdfPath).catch((err) => {
      cache.delete(key);
      throw err;
    });
  }

  if (cache.size >= MAX_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest) cache.delete(oldest);
  }
  cache.set(key, task);
  return task.then(cloneSlides);
}

function cloneSlides(slides: SlideSource[]): SlideSource[] {
  return slides.map((s) => ({ ...s }));
}
