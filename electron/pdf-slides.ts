import { execFile } from 'child_process';
import { stat } from 'fs/promises';
import * as path from 'path';
import { SlideSource } from './types';

// Reads a PDF presentation page by page through macOS Quartz PDFKit (no PowerPoint needed).
// Each page gets both its extracted text and a tiny rendered-thumbnail fingerprint (`media`),
// so `deck-sync` can detect swapped charts or modified image-only slides just like `.pptx`.

const MAX_TEXT_CHARS = 1500;
const MAX_TITLE_CHARS = 52;
const MAX_CACHE = 16;
export const MAX_PDF_PAGES = 300;

const cache = new Map<string, Promise<SlideSource[]>>();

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
  if (!info || !info.isFile()) throw new Error('找不到这份 PDF 文件，可能已被移动或删除');

  const key = `${resolvedPdfPath}:${info.mtimeMs}`;
  const hit = cache.get(key);
  if (hit) return hit.then(cloneSlides);

  const task = new Promise<SlideSource[]>((resolve, reject) => {
    execFile(
      'osascript',
      ['-l', 'JavaScript', '-e', JXA_READ_PDF, '--', resolvedPdfPath],
      { timeout: 45_000, maxBuffer: 24 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          cache.delete(key);
          reject(new Error(`读取 PDF 失败：${stderr.trim() || err.message}`));
          return;
        }
        let parsed: JxaPdfResult;
        try {
          parsed = JSON.parse(stdout.trim()) as JxaPdfResult;
        } catch {
          cache.delete(key);
          reject(new Error('读取 PDF 失败：返回格式异常'));
          return;
        }
        if (parsed.error === 'locked') {
          cache.delete(key);
          reject(new Error('这份 PDF 设了密码保护，请先解除密码后再导入'));
          return;
        }
        if (parsed.error === 'empty') {
          cache.delete(key);
          reject(new Error('这份 PDF 没有任何页面'));
          return;
        }
        if (parsed.error === 'too_many_pages') {
          cache.delete(key);
          const count = parsed.pageCount ?? MAX_PDF_PAGES + 1;
          const cap = parsed.maxPages ?? MAX_PDF_PAGES;
          reject(new Error(`这份 PDF 共 ${count} 页，超过上限（${cap} 页），请拆分后再导入`));
          return;
        }
        if (parsed.error || !parsed.pages?.length) {
          cache.delete(key);
          reject(new Error('无法打开这份 PDF 文件，请检查文件是否损坏'));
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
