import { execFile } from 'child_process';
import { stat } from 'fs/promises';
import * as path from 'path';

// Renders a single 1-based page of a local PDF into a base64 JPEG for OpenAI-compatible vision models
// (which take per-message image_url rather than Gemini's whole-PDF Files API).
// Uses macOS Quartz PDFKit via JXA, so no native Node addons are needed.

const MAX_CACHE = 64;
export const PDF_PAGE_IMAGE_MAX_EDGE = 960;
export const PDF_PAGE_IMAGE_JPEG_QUALITY = 0.72;
const cache = new Map<string, Promise<string | null>>();

const JXA_SCRIPT = `
ObjC.import("Quartz");
ObjC.import("AppKit");
function run(argv) {
  var pdfPath = argv[0];
  var pageIndex = parseInt(argv[1], 10) - 1;
  var maxEdge = parseInt(argv[2], 10) || ${PDF_PAGE_IMAGE_MAX_EDGE};
  var quality = parseFloat(argv[3]);
  if (!isFinite(quality) || quality <= 0 || quality > 1) quality = ${PDF_PAGE_IMAGE_JPEG_QUALITY};
  var doc = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(pdfPath));
  if (!doc || doc.isNil() || pageIndex < 0 || pageIndex >= doc.pageCount) return "";
  var page = doc.pageAtIndex(pageIndex);
  if (!page || page.isNil()) return "";
  var img = page.thumbnailOfSizeForBox($.NSMakeSize(maxEdge, maxEdge), $.kPDFDisplayBoxMediaBox);
  if (!img || img.isNil()) return "";
  var tiff = img.TIFFRepresentation;
  if (!tiff || tiff.isNil()) return "";
  var rep = $.NSBitmapImageRep.imageRepWithData(tiff);
  if (!rep || rep.isNil()) return "";
  var jpg = rep.representationUsingTypeProperties($.NSBitmapImageFileTypeJPEG, $({ NSImageCompressionFactor: quality }));
  if (!jpg || jpg.isNil()) return "";
  var encoded = jpg.base64EncodedStringWithOptions(0);
  return encoded && !encoded.isNil() ? encoded.js : "";
}
`;

export async function renderPdfPageJpeg(
  pdfPath: string,
  pageNumber: number,
  opts?: { maxEdge?: number; quality?: number },
): Promise<string | null> {
  if (pageNumber < 1) return null;
  const resolvedPdfPath = path.resolve(pdfPath);
  const mtime = await stat(resolvedPdfPath).then(
    (s) => s.mtimeMs,
    () => 0,
  );
  if (!mtime) return null;
  const maxEdge = Math.max(320, Math.min(2048, Math.round(opts?.maxEdge ?? PDF_PAGE_IMAGE_MAX_EDGE)));
  const quality = Math.max(0.3, Math.min(0.95, opts?.quality ?? PDF_PAGE_IMAGE_JPEG_QUALITY));
  const key = `${resolvedPdfPath}:${mtime}:${pageNumber}:${maxEdge}:${quality}`;
  const hit = cache.get(key);
  if (hit) return hit;

  const argv = ['-l', 'JavaScript', '-e', JXA_SCRIPT, '--', resolvedPdfPath, String(pageNumber)];
  if (opts?.maxEdge !== undefined || opts?.quality !== undefined) {
    argv.push(String(maxEdge), String(quality));
  }

  const task = new Promise<string | null>((resolve) => {
    execFile(
      'osascript',
      argv,
      { timeout: 15_000, maxBuffer: 12 * 1024 * 1024 },
      (err, stdout) => {
        if (err) {
          console.warn(`[pdf-image] rendering page ${pageNumber} failed:`, err.message);
          cache.delete(key);
          resolve(null);
          return;
        }
        const b64 = stdout.trim();
        if (b64.length > 32) {
          resolve(b64);
        } else {
          cache.delete(key);
          resolve(null);
        }
      },
    );
  });

  if (cache.size >= MAX_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest) cache.delete(oldest);
  }
  cache.set(key, task);
  return task;
}
