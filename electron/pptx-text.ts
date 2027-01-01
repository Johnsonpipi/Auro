import { tr } from './i18n';
import { createHash } from 'crypto';
import { readFile, stat } from 'fs/promises';
import JSZip from 'jszip';
import * as path from 'path';
import { promisify } from 'util';
import { inflateRaw } from 'zlib';
import { SlideSource } from './types';

const inflateRawAsync = promisify(inflateRaw);

// Text per slide is only a hint for the model (it also sees the rendered PDF page), so this reads
// the XML with a few regexes instead of a full parser.

const MAX_TEXT_CHARS = 1500;
const MAX_STUDIO_TEXT_CHARS = 4000;
const MIN_STUDIO_IMAGE_BYTES = 3072;
const MAX_STUDIO_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_STUDIO_IMAGES = 16;

export const MAX_PPTX_FILE_BYTES = 150 * 1024 * 1024;
export const MAX_PPTX_ENTRIES = 2000;
export const MAX_PPTX_XML_ENTRY_BYTES = 10 * 1024 * 1024;
export const MAX_PPTX_TOTAL_UNCOMPRESSED_BYTES = 80 * 1024 * 1024;

export class ZipLimitError extends Error {
  constructor(message: string, readonly totalLimit = false) {
    super(message);
    this.name = 'ZipLimitError';
  }
}

export interface ZipDecompressBudget {
  totalBytes: number;
  maxTotalBytes: number;
}

export async function openBoundedZip(
  filePath: string,
  limits: { maxFileBytes: number; maxEntries: number; label: string },
): Promise<JSZip> {
  const st = await stat(filePath);
  if (st.size > limits.maxFileBytes) {
    throw new ZipLimitError(
      tr('{0}文件过大（{1} MB，上限 {2} MB）', limits.label, (st.size / 1048576).toFixed(1), Math.round(limits.maxFileBytes / 1048576)),
    );
  }
  const zip = await JSZip.loadAsync(await readFile(filePath));
  const entryCount = Object.keys(zip.files).length;
  if (entryCount > limits.maxEntries) {
    throw new ZipLimitError(tr('{0}压缩包条目数量过多（{1} 个，上限 {2} 个）', limits.label, entryCount, limits.maxEntries));
  }
  return zip;
}

export async function readBoundedZipEntryBuffer(
  entry: JSZip.JSZipObject,
  opts: { maxEntryBytes: number; budget: ZipDecompressBudget; label: string },
): Promise<Buffer> {
  const remainingBudget = opts.budget.maxTotalBytes - opts.budget.totalBytes;
  if (remainingBudget < 0) {
    throw new ZipLimitError(
      tr('{0}解压总大小超过上限（{1} MB）', opts.label, Math.round(opts.budget.maxTotalBytes / 1048576)),
      true,
    );
  }

  const rawData = (
    entry as unknown as {
      _data?: {
        uncompressedSize?: number;
        compressedContent?: Uint8Array | Buffer;
        compression?: { magic?: string };
      };
    }
  )._data;

  const declared = rawData?.uncompressedSize;
  if (typeof declared === 'number' && declared > 0) {
    if (declared > opts.maxEntryBytes) {
      throw new ZipLimitError(
        tr('{0}单个解压条目过大：{1}（上限 {2} MB）', opts.label, entry.name, Math.round(opts.maxEntryBytes / 1048576)),
      );
    }
    if (opts.budget.totalBytes + declared > opts.budget.maxTotalBytes) {
      throw new ZipLimitError(
        tr('{0}解压总大小超过上限（{1} MB）', opts.label, Math.round(opts.budget.maxTotalBytes / 1048576)),
        true,
      );
    }
  }

  const makeLimitError = (exceededSingleEntry: boolean) =>
    exceededSingleEntry
      ? new ZipLimitError(
          tr('{0}单个解压条目过大：{1}（上限 {2} MB）', opts.label, entry.name, Math.round(opts.maxEntryBytes / 1048576)),
        )
      : new ZipLimitError(
          tr('{0}解压总大小超过上限（{1} MB）', opts.label, Math.round(opts.budget.maxTotalBytes / 1048576)),
          true,
        );

  // Hard-bounded native decompression: JSZip's pure-JS pako stream ignores destroy() on forged headers
  // (e.g. uncompressedSize === 0 zip bombs). Decompress raw stored/deflate payloads via Node's native zlib
  // with maxOutputLength so C++ aborts immediately at the byte cap.
  const rawCompressed = rawData?.compressedContent;
  const magic = rawData?.compression?.magic;
  if (rawCompressed && (Buffer.isBuffer(rawCompressed) || rawCompressed instanceof Uint8Array)) {
    const compressedBuf = Buffer.isBuffer(rawCompressed)
      ? rawCompressed
      : Buffer.from(rawCompressed.buffer, rawCompressed.byteOffset, rawCompressed.byteLength);
    const effectiveMax = Math.min(opts.maxEntryBytes, remainingBudget);

    if (magic === '\x00\x00') {
      if (compressedBuf.length > opts.maxEntryBytes) {
        throw makeLimitError(true);
      }
      if (compressedBuf.length > remainingBudget) {
        throw makeLimitError(false);
      }
      const out = Buffer.from(compressedBuf);
      opts.budget.totalBytes += out.length;
      return out;
    }

    if (magic === '\x08\x00') {
      let out: Buffer;
      try {
        out = await inflateRawAsync(compressedBuf, {
          maxOutputLength: Math.max(1, effectiveMax),
        });
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ERR_BUFFER_TOO_LARGE') {
          throw makeLimitError(remainingBudget >= opts.maxEntryBytes);
        }
        throw err;
      }
      if (out.length > effectiveMax) {
        throw makeLimitError(out.length > opts.maxEntryBytes);
      }
      opts.budget.totalBytes += out.length;
      return out;
    }
  }

  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let entryBytes = 0;
    let settled = false;
    const stream = entry.nodeStream('nodebuffer') as NodeJS.ReadableStream & { destroy?: () => void };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      try {
        stream.pause?.();
        stream.destroy?.();
      } catch {}
      reject(err);
    };

    stream.on('data', (chunk: Buffer | Uint8Array) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      entryBytes += buf.length;
      if (entryBytes > opts.maxEntryBytes) {
        fail(makeLimitError(true));
        return;
      }
      if (opts.budget.totalBytes + entryBytes > opts.budget.maxTotalBytes) {
        fail(makeLimitError(false));
        return;
      }
      chunks.push(buf);
    });

    stream.on('error', (err) => fail(err instanceof Error ? err : new Error(String(err))));
    stream.on('end', () => {
      if (settled) return;
      settled = true;
      opts.budget.totalBytes += entryBytes;
      resolve(Buffer.concat(chunks, entryBytes));
    });
  });
}

export async function readBoundedZipEntryString(
  zip: JSZip,
  entryPath: string,
  opts: { maxEntryBytes: number; budget: ZipDecompressBudget; label: string },
): Promise<string> {
  const entry = zip.file(entryPath);
  if (!entry) return '';
  const buf = await readBoundedZipEntryBuffer(entry, opts);
  return buf.toString('utf8');
}

export interface PptxExtractedMedia {
  ext: 'png' | 'jpg' | 'webp';
  data: Buffer;
  slideNumbers: number[];
}

export interface PptxStudioExtract {
  slides: SlideSource[];
  media: PptxExtractedMedia[];
}

export async function readSlides(pptxPath: string): Promise<SlideSource[]> {
  const { slides } = await parsePptx(pptxPath, false);
  return slides;
}

export async function readPptxForStudio(pptxPath: string): Promise<PptxStudioExtract> {
  return parsePptx(pptxPath, true);
}

async function parsePptx(pptxPath: string, extractMedia: boolean): Promise<PptxStudioExtract> {
  const zip = await openBoundedZip(pptxPath, {
    maxFileBytes: MAX_PPTX_FILE_BYTES,
    maxEntries: MAX_PPTX_ENTRIES,
    label: 'PPTX',
  });
  const xmlBudget: ZipDecompressBudget = {
    totalBytes: 0,
    maxTotalBytes: MAX_PPTX_TOTAL_UNCOMPRESSED_BYTES,
  };
  const mediaBudget: ZipDecompressBudget = {
    totalBytes: 0,
    maxTotalBytes: MAX_PPTX_TOTAL_UNCOMPRESSED_BYTES,
  };
  const mediaPrintBudget: ZipDecompressBudget = {
    totalBytes: 0,
    maxTotalBytes: MAX_PPTX_TOTAL_UNCOMPRESSED_BYTES,
  };
  const presentation = await readEntry(zip, 'ppt/presentation.xml', xmlBudget);
  const presentationRels = await readRels(zip, 'ppt/presentation.xml', xmlBudget);
  // <p:sldIdLst> lists slides in presentation order.
  const slideIds = [...presentation.matchAll(/<p:sldId\b([^>]*)>/g)].flatMap(([, attrs]) => {
    const relId = attr(attrs, 'r:id');
    return relId ? [{ relId, sid: Number(attr(attrs, 'id')) || undefined }] : [];
  });

  const textLimit = extractMedia ? MAX_STUDIO_TEXT_CHARS : MAX_TEXT_CHARS;
  const slides: SlideSource[] = [];
  const mediaByHash = new Map<string, PptxExtractedMedia>();
  const hashByTarget = new Map<string, string | null>();
  const knownImageCrcs = new Set<number>();
  let mediaBudgetExhausted = false;

  for (const [i, { relId, sid }] of slideIds.entries()) {
    const slidePath = presentationRels.get(relId)?.target;
    if (!slidePath) continue;
    const xml = await readEntry(zip, slidePath, xmlBudget);
    const rels = [...(await readRels(zip, slidePath, xmlBudget)).values()];
    const notesPath = rels.find((r) => r.type.endsWith('/notesSlide'))?.target;
    const notesXml = notesPath ? await readEntry(zip, notesPath, xmlBudget) : '';

    const shapes = xml.match(/<p:sp\b[\s\S]*?<\/p:sp>/g) ?? [];
    const title = shapes.filter(isTitleShape).map(shapeText).join(' ').trim();
    const body = [...shapes.filter((s) => !isTitleShape(s)).map(shapeText), ...(xml.match(/<a:tbl\b[\s\S]*?<\/a:tbl>/g) ?? []).map(tableText)]
      .filter(Boolean)
      .join('\n');
    const notesShapes = notesXml.match(/<p:sp\b[\s\S]*?<\/p:sp>/g) ?? [];
    const notes = notesShapes.filter((s) => /<p:ph\b[^>]*type="body"/.test(s)).map(shapeText).join('\n');
    const slideNumber = i + 1;

    if (extractMedia) {
      for (const rel of rels) {
        if (!rel.type.endsWith('/image')) continue;
        // Fast-path: reuse already-hashed zip target without redundant decompression
        if (hashByTarget.has(rel.target)) {
          const cachedHash = hashByTarget.get(rel.target);
          if (cachedHash) {
            const existing = mediaByHash.get(cachedHash);
            if (existing && !existing.slideNumbers.includes(slideNumber)) {
              existing.slideNumbers.push(slideNumber);
            }
          }
          continue;
        }
        const rawExt = path.posix.extname(rel.target).replace(/^\./, '').toLowerCase();
        const ext: PptxExtractedMedia['ext'] | null =
          rawExt === 'png'
            ? 'png'
            : rawExt === 'jpg' || rawExt === 'jpeg'
              ? 'jpg'
              : rawExt === 'webp'
                ? 'webp'
                : null;
        if (!ext) {
          hashByTarget.set(rel.target, null);
          continue;
        }
        const entry = zip.file(rel.target);
        if (!entry) continue;
        const entryMeta = (entry as unknown as { _data?: { uncompressedSize?: number; crc32?: number } })._data;
        const declared = entryMeta?.uncompressedSize;
        if (typeof declared === 'number' && declared > MAX_STUDIO_IMAGE_BYTES) {
          hashByTarget.set(rel.target, null);
          continue;
        }
        const crc = typeof entryMeta?.crc32 === 'number' ? entryMeta.crc32 >>> 0 : null;
        // Once MAX_STUDIO_IMAGES is reached, never decompress brand-new images;
        // only allow decompression when CRC matches an already-kept image for cross-slide hash reuse.
        if (mediaByHash.size >= MAX_STUDIO_IMAGES && (crc === null || !knownImageCrcs.has(crc))) {
          hashByTarget.set(rel.target, null);
          continue;
        }
        if (mediaBudgetExhausted) {
          continue;
        }
        let data: Buffer;
        try {
          data = await readBoundedZipEntryBuffer(entry, {
            maxEntryBytes: MAX_STUDIO_IMAGE_BYTES,
            budget: mediaBudget,
            label: tr('PPTX 图片'),
          });
        } catch (err) {
          if (err instanceof ZipLimitError) {
            if (mediaBudget.totalBytes >= mediaBudget.maxTotalBytes || err.totalLimit) {
              mediaBudgetExhausted = true;
              continue;
            }
            hashByTarget.set(rel.target, null);
            continue;
          }
          throw err;
        }
        if (data.length < MIN_STUDIO_IMAGE_BYTES || data.length > MAX_STUDIO_IMAGE_BYTES) {
          hashByTarget.set(rel.target, null);
          continue;
        }
        const hash = createHash('sha1').update(data).digest('hex');
        const existing = mediaByHash.get(hash);
        if (existing) {
          hashByTarget.set(rel.target, hash);
          if (!existing.slideNumbers.includes(slideNumber)) existing.slideNumbers.push(slideNumber);
        } else if (mediaByHash.size < MAX_STUDIO_IMAGES) {
          mediaByHash.set(hash, { ext, data, slideNumbers: [slideNumber] });
          hashByTarget.set(rel.target, hash);
          if (crc !== null) knownImageCrcs.add(crc);
        } else {
          hashByTarget.set(rel.target, null);
        }
      }
    }

    slides.push({
      index: slideNumber,
      hidden: /<p:sld\b[^>]*\bshow="0"/.test(xml),
      title: title || fallbackTitle(body),
      text: body.slice(0, textLimit),
      notes: notes.slice(0, textLimit),
      sid,
      media: await mediaPrint(zip, rels, mediaPrintBudget),
    });
  }
  return { slides, media: [...mediaByHash.values()] };
}

// What the slide shows besides its words: its pictures, charts and diagrams, by content rather than by file name,
// which PowerPoint is free to change. Moving a box about leaves this alone; swapping an image does not.
const MEDIA_TYPES = /\/(image|chart|chartEx|diagramData|oleObject|video|audio|media)$/;

async function mediaPrint(
  zip: JSZip,
  rels: { target: string; type: string }[],
  budget: ZipDecompressBudget,
): Promise<string> {
  const prints: string[] = [];
  for (const rel of rels) {
    const entry = MEDIA_TYPES.test(rel.type) ? zip.file(rel.target) : null;
    if (!entry) continue;
    // The archive already carries a checksum of every part; reading it saves unpacking each image.
    const crc = (entry as unknown as { _data?: { crc32?: number } })._data?.crc32;
    if (typeof crc === 'number') {
      prints.push((crc >>> 0).toString(16));
    } else {
      try {
        const buf = await readBoundedZipEntryBuffer(entry, {
          maxEntryBytes: MAX_STUDIO_IMAGE_BYTES,
          budget,
          label: tr('PPTX 媒体'),
        });
        prints.push(createHash('sha1').update(buf).digest('hex').slice(0, 8));
      } catch (err) {
        if (err instanceof ZipLimitError) {
          const declared = (entry as unknown as { _data?: { uncompressedSize?: number } })._data?.uncompressedSize;
          prints.push(`lim:${rel.target}:${typeof declared === 'number' ? declared : 0}`);
          continue;
        }
        throw err;
      }
    }
  }
  return prints.sort().join(' ');
}

// Designed decks often use plain text boxes instead of a title placeholder: take the first line
// that isn't just a page number like "02".
function fallbackTitle(body: string): string {
  const line = body.split('\n').find((l) => l.trim().length > 3 && !/^[\d\s/|.·-]+$/.test(l));
  return (line ?? '').trim().slice(0, 40);
}

function isTitleShape(shapeXml: string) {
  return /<p:ph\b[^>]*type="(title|ctrTitle)"/.test(shapeXml);
}

function shapeText(shapeXml: string): string {
  const paragraphs = shapeXml.match(/<a:p\b[\s\S]*?<\/a:p>/g) ?? [];
  return paragraphs.map(runsText).filter(Boolean).join('\n');
}

function tableText(tableXml: string): string {
  const rows = tableXml.match(/<a:tr\b[\s\S]*?<\/a:tr>/g) ?? [];
  return rows.map((row) => (row.match(/<a:tc\b[\s\S]*?<\/a:tc>/g) ?? []).map(shapeText).join(' | ')).join('\n');
}

function runsText(xml: string): string {
  return [...xml.matchAll(/<a:t(?:\s[^>]*)?>([^<]*)<\/a:t>/g)].map((m) => decodeXml(m[1])).join('').trim();
}

function decodeXml(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (m, hex: string) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    })
    .replace(/&#(\d+);/g, (m, dec: string) => {
      const cp = Number(dec);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    })
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

async function readEntry(zip: JSZip, entryPath: string, budget: ZipDecompressBudget): Promise<string> {
  return readBoundedZipEntryString(zip, entryPath, {
    maxEntryBytes: MAX_PPTX_XML_ENTRY_BYTES,
    budget,
    label: 'PPTX',
  });
}

// Relationship targets are relative to the part that owns the .rels file.
async function readRels(zip: JSZip, partPath: string, budget: ZipDecompressBudget) {
  const dir = path.posix.dirname(partPath);
  const relsXml = await readEntry(zip, `${dir}/_rels/${path.posix.basename(partPath)}.rels`, budget);
  const rels = new Map<string, { target: string; type: string }>();
  for (const [, attrs] of relsXml.matchAll(/<Relationship\b([^>]*)>/g)) {
    const id = attr(attrs, 'Id');
    const target = attr(attrs, 'Target');
    if (!id || !target) continue;
    const resolved = target.startsWith('/') ? target.slice(1) : path.posix.normalize(path.posix.join(dir, target));
    rels.set(id, { target: resolved, type: attr(attrs, 'Type') ?? '' });
  }
  return rels;
}

function attr(attrs: string, name: string): string | undefined {
  return attrs.match(new RegExp(`\\b${name}="([^"]*)"`))?.[1];
}
