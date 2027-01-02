import { tr, uiLocale } from './i18n';
import { execFile } from 'child_process';
import { createHash } from 'crypto';
import { readFile, stat } from 'fs/promises';
import type JSZip from 'jszip';
import { parse as parseHtml, type DefaultTreeAdapterTypes } from 'parse5';
import * as path from 'path';
import { BRIEF_EXTENSIONS } from './file-formats';
import { formatPdfPageBlock, formatPdfPages, readPdfTextWithPdfJs } from './pdf-slides';
import {
  openBoundedZip,
  readBoundedZipEntryString,
  readSlides,
  type ZipDecompressBudget,
  ZipLimitError,
} from './pptx-text';
import { indexPassages, mergeIndexes, PassageIndex, splitPassages, topPassages } from './recall';
import { BriefFile, DeckBrief } from './types';

export { BRIEF_EXTENSIONS, formatPdfPageBlock, formatPdfPages, readPdfTextWithPdfJs };

const MAX_FILE_CHARS = 500_000;
const MAX_TOTAL_CHARS = 32_000;
const RECALLED_PASSAGES = 8;

export const MAX_DOCX_FILE_BYTES = 50 * 1024 * 1024;
export const MAX_DOCX_ENTRIES = 500;
export const MAX_DOCX_XML_ENTRY_BYTES = 15 * 1024 * 1024;
export const MAX_XLSX_FILE_BYTES = MAX_DOCX_FILE_BYTES;
export const MAX_XLSX_ENTRIES = MAX_DOCX_ENTRIES;
export const MAX_XLSX_XML_ENTRY_BYTES = MAX_DOCX_XML_ENTRY_BYTES;
export const MAX_XLSX_TOTAL_UNCOMPRESSED_BYTES = MAX_DOCX_XML_ENTRY_BYTES * 2;
export const MAX_PLAIN_BRIEF_BYTES = 50 * 1024 * 1024;

const MAX_DOCX_STYLES_XML_BYTES = 4 * 1024 * 1024;
const MAX_TABLE_COLS = 256;
const MAX_TABLE_GRID_SPAN = 64;
const MAX_PDF_TEXT_CHARS = 600_000;

function exec(cmd: string, args: string[], timeoutMs = 15_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(stderr.trim() || err.message));
      else resolve(stdout);
    });
  });
}

const BRIEF_EXTENSIONS_SET = new Set(BRIEF_EXTENSIONS);

export function briefSourceId(filePath: string): string {
  return createHash('sha256').update(path.resolve(filePath)).digest('hex');
}

export async function readBriefFile(
  filePath: string,
  opts?: { platform?: NodeJS.Platform },
): Promise<BriefFile> {
  const platform = opts?.platform ?? process.platform;
  const resolvedPath = path.resolve(filePath);
  const name = path.basename(resolvedPath);
  const ext = path.extname(resolvedPath).slice(1).toLowerCase();
  if (!ext || !BRIEF_EXTENSIONS_SET.has(ext)) {
    throw new Error(tr('「{0}」暂不支持作为文档资料读取', name));
  }
  const st = await stat(resolvedPath);
  if (!st.isFile()) {
    throw new Error(tr('「{0}」不是有效的普通文件', name));
  }
  if (st.size > MAX_PLAIN_BRIEF_BYTES) {
    throw new Error(tr('「{0}」文件过大（上限 {1} MB）', name, Math.round(MAX_PLAIN_BRIEF_BYTES / 1048576)));
  }
  let raw = '';

  if (ext === 'pdf') {
    try {
      raw = platform === 'darwin' ? await readPdfText(resolvedPath) : await readPdfTextWithPdfJs(resolvedPath);
    } catch (err) {
      const reason = err instanceof Error ? err.message : tr('无法读取 PDF');
      throw new Error(`${tr('「{0}」', name)}${uiLocale() === 'en' ? ' ' : ''}${reason}`, { cause: err });
    }
  } else if (ext === 'docx') {
    raw = await readDocxText(resolvedPath).catch((err) => {
      if (err instanceof ZipLimitError) throw err;
      if (platform === 'darwin') {
        return exec('/usr/bin/textutil', ['-convert', 'txt', '-stdout', resolvedPath]);
      }
      throw new Error(tr('无法解析「{0}」（DOCX 文件可能已损坏或受密码保护）', name));
    });
  } else if (ext === 'doc') {
    if (platform === 'darwin') {
      raw = await exec('/usr/bin/textutil', ['-convert', 'txt', '-stdout', resolvedPath]);
    } else {
      throw new Error(tr('「{0}」为旧版 .doc 格式，Windows 暂不支持直接读取，请先另存为 .docx 或 .pdf 后再导入', name));
    }
  } else if (ext === 'rtf') {
    if (platform === 'darwin') {
      raw = await exec('/usr/bin/textutil', ['-convert', 'txt', '-stdout', resolvedPath]);
    } else {
      raw = extractRtfText(await readFile(resolvedPath, 'latin1'));
    }
  } else if (ext === 'html' || ext === 'htm') {
    if (platform === 'darwin') {
      raw = await exec('/usr/bin/textutil', ['-convert', 'txt', '-stdout', resolvedPath]);
    } else {
      raw = extractHtmlText(await readFile(resolvedPath, 'utf8'));
    }
  } else if (ext === 'pptx') {
    const slides = await readSlides(resolvedPath);
    raw = slides.map((s) => `[P${s.index}] ${s.title}\n${s.text}${s.notes ? ('\n' + tr('备注：{0}', s.notes)) : ''}`).join('\n\n');
  } else if (ext === 'xlsx') {
    raw = await readXlsxText(resolvedPath, name);
  } else {
    raw = await readFile(resolvedPath, 'utf8');
  }

  const cleaned = cleanText(raw);
  if (!cleaned) {
    throw new Error(tr('「{0}」没有读出文字内容（如果是扫描版图片 PDF，建议复制文字粘贴到补充说明里）', name));
  }
  const text = cleaned.slice(0, MAX_FILE_CHARS);
  return { name, sourceId: briefSourceId(resolvedPath), chars: cleaned.length, text };
}

const HTML_SKIP_TAGS = new Set([
  'head',
  'script',
  'style',
  'noscript',
  'template',
  'svg',
  'iframe',
  'object',
  'embed',
]);

const HTML_BLOCK_TAGS = new Set([
  'p',
  'div',
  'section',
  'article',
  'header',
  'footer',
  'main',
  'aside',
  'nav',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'li',
  'ul',
  'ol',
  'tr',
  'table',
  'blockquote',
  'pre',
  'hr',
  'dt',
  'dd',
  'figcaption',
  'figure',
]);

const HTML_CELL_TAGS = new Set(['td', 'th']);

export function extractHtmlText(html: string): string {
  if (!html) return '';
  const doc = parseHtml(html);
  const parts: string[] = [];

  const walk = (node: DefaultTreeAdapterTypes.Node) => {
    if (node.nodeName === '#text') {
      const textNode = node as DefaultTreeAdapterTypes.TextNode;
      if (textNode.value) parts.push(textNode.value);
      return;
    }
    if (!('childNodes' in node) || !Array.isArray(node.childNodes)) return;

    const tag = 'tagName' in node ? String(node.tagName).toLowerCase() : '';
    if (tag && HTML_SKIP_TAGS.has(tag)) return;
    if (tag === 'br') {
      parts.push('\n');
      return;
    }

    const isBlock = Boolean(tag && HTML_BLOCK_TAGS.has(tag));
    const isCell = Boolean(tag && HTML_CELL_TAGS.has(tag));
    if (isBlock) parts.push('\n');
    for (const child of node.childNodes) {
      walk(child);
    }
    if (isBlock) parts.push('\n');
    else if (isCell) parts.push('\t');
  };

  walk(doc);
  return cleanText(
    parts
      .join('')
      .replace(/[ \t]*\n[ \t]*/g, '\n')
      .replace(/[ \t]{2,}/g, ' '),
  );
}

const RTF_SKIP_DESTINATIONS = new Set([
  'fonttbl',
  'colortbl',
  'stylesheet',
  'info',
  'pict',
  'object',
  'header',
  'footer',
  'headerl',
  'headerr',
  'headerf',
  'footerl',
  'footerr',
  'footerf',
  'listtable',
  'listoverridetable',
  'revtbl',
  'rsidtbl',
  'generator',
  'mmathpr',
  'themedata',
  'colorschememapping',
  'datastore',
  'latentstyles',
  'xmlnstbl',
  'pnseclvl',
]);

function rtfCodePageToEncoding(cpg: number): string {
  switch (cpg) {
    case 936:
    case 54936:
      return 'gb18030';
    case 950:
      return 'big5';
    case 932:
      return 'shift_jis';
    case 949:
      return 'euc-kr';
    case 65001:
      return 'utf-8';
    default:
      return 'windows-1252';
  }
}

export function extractRtfText(rtf: string): string {
  if (!rtf) return '';
  const out: string[] = [];
  const stack: Array<{ uc: number; skip: boolean }> = [];
  let uc = 1;
  let skip = false;
  let codePage = 1252;
  let hexBytes: number[] = [];

  const flushHex = () => {
    if (hexBytes.length === 0) return;
    if (!skip) {
      try {
        const enc = rtfCodePageToEncoding(codePage);
        out.push(new TextDecoder(enc, { fatal: false }).decode(Uint8Array.from(hexBytes)));
      } catch {
        out.push(Buffer.from(hexBytes).toString('latin1'));
      }
    }
    hexBytes = [];
  };

  let i = 0;
  const len = rtf.length;
  while (i < len) {
    const ch = rtf[i];

    if (ch === '{') {
      flushHex();
      stack.push({ uc, skip });
      i += 1;
      continue;
    }

    if (ch === '}') {
      flushHex();
      const prev = stack.pop();
      if (prev) {
        uc = prev.uc;
        skip = prev.skip;
      }
      i += 1;
      continue;
    }

    if (ch === '\r' || ch === '\n') {
      i += 1;
      continue;
    }

    if (ch === '\\') {
      const next = rtf[i + 1];
      if (next === undefined) break;

      if (next === "'") {
        const hex = rtf.slice(i + 2, i + 4);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          hexBytes.push(parseInt(hex, 16));
          i += 4;
          continue;
        }
      }

      flushHex();

      if (next === '\\' || next === '{' || next === '}') {
        if (!skip) out.push(next);
        i += 2;
        continue;
      }
      if (next === '~') {
        if (!skip) out.push(' ');
        i += 2;
        continue;
      }
      if (next === '_') {
        if (!skip) out.push('-');
        i += 2;
        continue;
      }
      if (next === '-') {
        i += 2;
        continue;
      }
      if (next === '*') {
        skip = true;
        i += 2;
        continue;
      }
      if (next === '\r' || next === '\n') {
        if (!skip) out.push('\n');
        i += next === '\r' && rtf[i + 2] === '\n' ? 3 : 2;
        continue;
      }

      // Control word: \[a-zA-Z]+(-?\d+)?[ ]?
      if (/[a-zA-Z]/.test(next)) {
        let j = i + 1;
        while (j < len && /[a-zA-Z]/.test(rtf[j])) j += 1;
        const word = rtf.slice(i + 1, j).toLowerCase();
        let paramStr = '';
        if (j < len && (rtf[j] === '-' || /[0-9]/.test(rtf[j]))) {
          const pStart = j;
          if (rtf[j] === '-') j += 1;
          while (j < len && /[0-9]/.test(rtf[j])) j += 1;
          paramStr = rtf.slice(pStart, j);
        }
        if (j < len && rtf[j] === ' ') j += 1;
        i = j;

        const param = paramStr ? parseInt(paramStr, 10) : null;

        if (word === 'ansicpg' && param !== null && Number.isFinite(param)) {
          codePage = param;
          continue;
        }
        if (word === 'uc' && param !== null && Number.isFinite(param) && param >= 0) {
          uc = param;
          continue;
        }
        if (RTF_SKIP_DESTINATIONS.has(word)) {
          skip = true;
          continue;
        }
        if (word === 'u' && param !== null && Number.isFinite(param)) {
          const codeUnit = param < 0 ? param + 65536 : param;
          if (!skip && codeUnit >= 0 && codeUnit <= 0xffff) {
            out.push(String.fromCharCode(codeUnit));
          }
          // Skip `uc` replacement characters (each may be a \'hh hex escape or a single char)
          let toSkip = uc;
          while (toSkip > 0 && i < len) {
            if (rtf[i] === '{' || rtf[i] === '}') break;
            if (rtf[i] === '\\' && rtf[i + 1] === "'" && /^[0-9a-fA-F]{2}$/.test(rtf.slice(i + 2, i + 4))) {
              i += 4;
            } else if (rtf[i] === '\r' || rtf[i] === '\n') {
              i += 1;
              continue;
            } else {
              i += 1;
            }
            toSkip -= 1;
          }
          continue;
        }
        if (!skip) {
          if (word === 'par' || word === 'line' || word === 'row') out.push('\n');
          else if (word === 'tab' || word === 'cell') out.push('\t');
          else if (word === 'emdash') out.push('—');
          else if (word === 'endash') out.push('–');
          else if (word === 'lquote' || word === 'rquote') out.push("'");
          else if (word === 'ldblquote' || word === 'rdblquote') out.push('"');
          else if (word === 'bullet') out.push('•');
        }
        continue;
      }

      i += 2;
      continue;
    }

    flushHex();
    if (!skip) out.push(ch);
    i += 1;
  }

  flushHex();
  return cleanText(out.join(''));
}

async function readPdfText(filePath: string): Promise<string> {
  const script = `function run(argv) {
    ObjC.import('Foundation');
    ObjC.import('Quartz');
    var url = $.NSURL.fileURLWithPath(argv[0]);
    var doc = $.PDFDocument.alloc.initWithURL(url);
    if (!doc || doc.isNil()) throw new Error(${JSON.stringify(tr('无法打开这份 PDF 文件，请检查文件是否损坏'))});
    if (doc.isLocked) throw new Error(${JSON.stringify(tr('这份 PDF 设了密码保护，请先解除密码后再导入'))});
    var count = Number(doc.pageCount);
    if (!count || count < 1) return '';
    var pages = [];
    var total = 0;
    var maxChars = ${MAX_PDF_TEXT_CHARS};
    var runLoop = $.NSRunLoop.currentRunLoop;
    for (var i = 0; i < count; i++) {
      var page = doc.pageAtIndex(i);
      if (page && !page.isNil()) {
        var s = page.string;
        var raw = s && !s.isNil() ? s.js.replace(/\\r\\n?/g, '\\n').trim() : '';
        s = null;
        if (raw) {
          var block = '[P' + (i + 1) + ']\\n' + raw;
          pages.push(block);
          total += block.length + 2;
          if (total >= maxChars) break;
        }
      }
      page = null;
      if ((i + 1) % 32 === 0) {
        runLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0));
      }
    }
    return pages.join('\\n\\n').slice(0, maxChars);
  }`;
  return exec('osascript', ['-l', 'JavaScript', '-e', script, '--', path.resolve(filePath)], 20_000);
}

// ── Lightweight linear XML helpers (DOCX & XLSX, zero extra deps) ────────────

interface XmlElementSpan {
  tagName: string;
  localName: string;
  attrs: string;
  inner: string;
  selfClosing: boolean;
  start: number;
  end: number;
}

function isXmlTagStart(code: number): boolean {
  return (
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    code === 95 || // _
    code === 58 // :
  );
}

function isXmlTagNameChar(code: number): boolean {
  return (
    isXmlTagStart(code) ||
    (code >= 48 && code <= 57) || // 0-9
    code === 45 || // -
    code === 46 // .
  );
}

function isXmlTagBoundary(ch: string | undefined): boolean {
  return ch === undefined || ch === '>' || ch === '/' || ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n';
}

function xmlLocalName(tagName: string): string {
  const colon = tagName.indexOf(':');
  return colon >= 0 ? tagName.slice(colon + 1) : tagName;
}

function findTagClose(xml: string, start: number): number {
  let quote = '';
  for (let i = start; i < xml.length; i++) {
    const ch = xml[i];
    if (quote) {
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
  }
  return -1;
}

function readBalancedElement(
  xml: string,
  tagName: string,
  openClose: number,
): { inner: string; end: number; selfClosing: boolean } {
  if (xml[openClose - 1] === '/') {
    return { inner: '', end: openClose + 1, selfClosing: true };
  }
  let depth = 1;
  let pos = openClose + 1;
  const len = xml.length;
  const tagLen = tagName.length;
  while (pos < len) {
    const lt = xml.indexOf('<', pos);
    if (lt < 0) break;
    if (xml.startsWith('<!--', lt)) {
      const commentEnd = xml.indexOf('-->', lt + 4);
      if (commentEnd < 0) return { inner: xml.slice(openClose + 1), end: len, selfClosing: false };
      pos = commentEnd + 3;
      continue;
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      const cdEnd = xml.indexOf(']]>', lt + 9);
      if (cdEnd < 0) return { inner: xml.slice(openClose + 1), end: len, selfClosing: false };
      pos = cdEnd + 3;
      continue;
    }
    const nextCh = xml[lt + 1];
    if (nextCh === '/') {
      if (xml.startsWith(tagName, lt + 2) && isXmlTagBoundary(xml[lt + 2 + tagLen])) {
        const gt = xml.indexOf('>', lt + 2 + tagLen);
        if (gt < 0) return { inner: xml.slice(openClose + 1, lt), end: len, selfClosing: false };
        depth -= 1;
        if (depth === 0) {
          return { inner: xml.slice(openClose + 1, lt), end: gt + 1, selfClosing: false };
        }
        pos = gt + 1;
        continue;
      }
      const gt = xml.indexOf('>', lt + 2);
      if (gt < 0) break;
      pos = gt + 1;
      continue;
    }
    if (nextCh === '?' || nextCh === '!') {
      const gt = xml.indexOf('>', lt + 2);
      if (gt < 0) break;
      pos = gt + 1;
      continue;
    }
    if (lt + 1 >= len || !isXmlTagStart(xml.charCodeAt(lt + 1))) {
      pos = lt + 1;
      continue;
    }
    if (xml.startsWith(tagName, lt + 1) && isXmlTagBoundary(xml[lt + 1 + tagLen])) {
      const gt = findTagClose(xml, lt + 1 + tagLen);
      if (gt < 0) break;
      if (xml[gt - 1] !== '/') depth += 1;
      pos = gt + 1;
      continue;
    }
    const gt = findTagClose(xml, lt + 1);
    if (gt < 0) break;
    pos = gt + 1;
  }
  return { inner: xml.slice(openClose + 1), end: len, selfClosing: false };
}

function iterTopLevelElements(
  xml: string,
  targetLocalNames: ReadonlySet<string>,
  opts?: { requiredPrefix?: string },
): XmlElementSpan[] {
  const out: XmlElementSpan[] = [];
  const len = xml.length;
  let pos = 0;
  while (pos < len) {
    const lt = xml.indexOf('<', pos);
    if (lt < 0) break;
    if (xml.startsWith('<!--', lt)) {
      const commentEnd = xml.indexOf('-->', lt + 4);
      if (commentEnd < 0) break;
      pos = commentEnd + 3;
      continue;
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      const cdEnd = xml.indexOf(']]>', lt + 9);
      if (cdEnd < 0) break;
      pos = cdEnd + 3;
      continue;
    }
    const nextCh = xml[lt + 1];
    if (nextCh === '/' || nextCh === '?' || nextCh === '!') {
      const gt = xml.indexOf('>', lt + 2);
      if (gt < 0) break;
      pos = gt + 1;
      continue;
    }
    if (lt + 1 >= len || !isXmlTagStart(xml.charCodeAt(lt + 1))) {
      pos = lt + 1;
      continue;
    }
    let nameEnd = lt + 2;
    while (nameEnd < len && isXmlTagNameChar(xml.charCodeAt(nameEnd))) {
      nameEnd += 1;
    }
    const gt = findTagClose(xml, nameEnd);
    if (gt < 0) break;
    const tagName = xml.slice(lt + 1, nameEnd);
    const localName = xmlLocalName(tagName);
    const prefixOk = !opts?.requiredPrefix || tagName.startsWith(opts.requiredPrefix);
    if (prefixOk && targetLocalNames.has(localName)) {
      const selfClosing = xml[gt - 1] === '/';
      const attrs = xml.slice(nameEnd, selfClosing ? gt - 1 : gt);
      const { inner, end } = readBalancedElement(xml, tagName, gt);
      out.push({ tagName, localName, attrs, inner, selfClosing, start: lt, end });
      pos = end;
      continue;
    }
    pos = gt + 1;
  }
  return out;
}

const xmlAttrRegexCache = new Map<string, RegExp>();
const xmlAttrLocalRegexCache = new Map<string, RegExp>();

const XML_TAGS_STYLE = new Set(['style']);
const XML_TAGS_NAME = new Set(['name']);
const XML_TAGS_PPR = new Set(['pPr']);
const XML_TAGS_OUTLINE_LVL = new Set(['outlineLvl']);
const XML_TAGS_PPR_OR_P = new Set(['pPr', 'p']);
const XML_TAGS_PSTYLE = new Set(['pStyle']);
const XML_TAGS_DOCX_PARA_TOKENS = new Set(['t', 'br', 'cr', 'tab', 'Fallback']);
const XML_TAGS_TR = new Set(['tr']);
const XML_TAGS_TRPR_OR_TC = new Set(['trPr', 'tc']);
const XML_TAGS_GRID_BEFORE = new Set(['gridBefore']);
const XML_TAGS_TC = new Set(['tc']);
const XML_TAGS_TCPR_P_TBL = new Set(['tcPr', 'p', 'tbl']);
const XML_TAGS_GRID_SPAN = new Set(['gridSpan']);
const XML_TAGS_P = new Set(['p']);
const XML_TAGS_BODY = new Set(['body']);
const XML_TAGS_P_OR_TBL = new Set(['p', 'tbl']);
const XML_TAGS_T_OR_RPH = new Set(['t', 'rPh']);
const XML_TAGS_SI = new Set(['si']);
const XML_TAGS_RELATIONSHIP = new Set(['Relationship']);
const XML_TAGS_SHEET_DATA = new Set(['sheetData']);
const XML_TAGS_ROW = new Set(['row']);
const XML_TAGS_CELL = new Set(['c']);
const XML_TAGS_VAL = new Set(['v']);
const XML_TAGS_INLINE_STR = new Set(['is']);
const XML_TAGS_SHEET = new Set(['sheet']);

function getXmlAttr(attrs: string, name: string): string | undefined {
  if (!attrs) return undefined;
  let re = xmlAttrRegexCache.get(name);
  if (!re) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    re = new RegExp(`(?:^|\\s)${escaped}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`);
    xmlAttrRegexCache.set(name, re);
  }
  const m = re.exec(attrs);
  if (!m) return undefined;
  return decodeXml(m[1] ?? m[2] ?? '');
}

function getXmlAttrByLocalName(attrs: string, localName: string): string | undefined {
  if (!attrs) return undefined;
  let re = xmlAttrLocalRegexCache.get(localName);
  if (!re) {
    const escaped = localName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    re = new RegExp(`(?:^|\\s)(?:[A-Za-z0-9_.-]+:)?${escaped}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`);
    xmlAttrLocalRegexCache.set(localName, re);
  }
  const m = re.exec(attrs);
  if (!m) return undefined;
  return decodeXml(m[1] ?? m[2] ?? '');
}

function extractXmlTextContent(raw: string): string {
  if (!raw) return '';
  if (!raw.includes('<![CDATA[')) return decodeXml(raw);
  let out = '';
  let pos = 0;
  while (pos < raw.length) {
    const cdStart = raw.indexOf('<![CDATA[', pos);
    if (cdStart < 0) {
      out += decodeXml(raw.slice(pos));
      break;
    }
    if (cdStart > pos) out += decodeXml(raw.slice(pos, cdStart));
    const cdEnd = raw.indexOf(']]>', cdStart + 9);
    if (cdEnd < 0) {
      out += raw.slice(cdStart + 9);
      break;
    }
    out += raw.slice(cdStart + 9, cdEnd);
    pos = cdEnd + 3;
  }
  return out;
}

function sanitizeMarkdownTableCell(raw: string): string {
  return raw
    .replace(/[\r\n]+/g, ' ')
    .replace(/\t+/g, ' ')
    .replace(/\|/g, '\\|')
    .trim();
}

function renderMarkdownTable(rows: string[][]): string {
  if (rows.length === 0) return '';
  let colCount = 0;
  for (const row of rows) {
    if (row.length > colCount) colCount = row.length;
  }
  colCount = Math.min(colCount, MAX_TABLE_COLS);
  if (colCount === 0) return '';

  const formatRow = (row: string[]): string => {
    const cells: string[] = [];
    for (let i = 0; i < colCount; i++) {
      cells.push(row[i] ?? '');
    }
    return `| ${cells.join(' | ')} |`;
  };

  const lines: string[] = [
    formatRow(rows[0]),
    `| ${Array.from({ length: colCount }, () => '---').join(' | ')} |`,
  ];
  for (let i = 1; i < rows.length; i++) {
    lines.push(formatRow(rows[i]));
  }
  return lines.join('\n');
}

function resolveZipPartPath(baseDir: string, rawTarget: string): string | null {
  const normalizedTarget = rawTarget.replace(/\\/g, '/').trim();
  if (!normalizedTarget || normalizedTarget.includes('\0')) return null;
  const joined = normalizedTarget.startsWith('/')
    ? path.posix.normalize(normalizedTarget.slice(1))
    : path.posix.normalize(path.posix.join(baseDir, normalizedTarget));
  if (!joined || joined === '.' || joined.startsWith('../') || joined === '..') return null;
  return joined.replace(/^\/+/, '');
}

function resolveZipEntryName(zip: JSZip, wantedPath: string): string | null {
  const direct = zip.file(wantedPath);
  if (direct && !direct.dir) return wantedPath;
  const lower = wantedPath.toLowerCase();
  for (const entryName of Object.keys(zip.files)) {
    if (!zip.files[entryName].dir && entryName.toLowerCase() === lower) {
      return entryName;
    }
  }
  return null;
}

// ── DOCX structured parser (headings + Markdown tables in document order) ────

const CHINESE_NUMERAL_TO_LEVEL: Record<string, number> = {
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
};

function parseHeadingLevelFromStyleName(styleName: string): number | null {
  const s = styleName.trim();
  if (!s) return null;
  const enMatch = /^(?:heading|h)\s*[-_ ]?\s*([1-6])$/i.exec(s);
  if (enMatch) return Number(enMatch[1]);
  const zhNumMatch = /^标题\s*[-_ ]?\s*([1-6])$/.exec(s);
  if (zhNumMatch) return Number(zhNumMatch[1]);
  const zhOrdMatch = /^([一二三四五六])级标题$/.exec(s);
  if (zhOrdMatch) return CHINESE_NUMERAL_TO_LEVEL[zhOrdMatch[1]] ?? null;
  if (/^(?:title|toc\s*heading|主标题|文档标题)$/i.test(s)) return 1;
  if (/^(?:subtitle|副标题)$/i.test(s)) return 2;
  return null;
}

function parseDocxStylesHeadingMap(stylesXml: string): Map<string, number> {
  const map = new Map<string, number>();
  if (!stylesXml) return map;
  const styles = iterTopLevelElements(stylesXml, XML_TAGS_STYLE, { requiredPrefix: 'w:' });
  for (const style of styles) {
    const type = getXmlAttr(style.attrs, 'w:type') ?? getXmlAttrByLocalName(style.attrs, 'type');
    if (type && type !== 'paragraph') continue;
    const styleId = getXmlAttr(style.attrs, 'w:styleId') ?? getXmlAttrByLocalName(style.attrs, 'styleId');
    if (!styleId) continue;

    let level = parseHeadingLevelFromStyleName(styleId);
    if (!level) {
      const nameTag = iterTopLevelElements(style.inner, XML_TAGS_NAME, { requiredPrefix: 'w:' })[0];
      const displayName = nameTag ? getXmlAttrByLocalName(nameTag.attrs, 'val') : undefined;
      if (displayName) level = parseHeadingLevelFromStyleName(displayName);
    }
    if (!level) {
      const pPr = iterTopLevelElements(style.inner, XML_TAGS_PPR, { requiredPrefix: 'w:' })[0];
      if (pPr) {
        const outlineLvl = iterTopLevelElements(pPr.inner, XML_TAGS_OUTLINE_LVL, { requiredPrefix: 'w:' })[0];
        const valStr = outlineLvl ? getXmlAttrByLocalName(outlineLvl.attrs, 'val') : undefined;
        const val = valStr !== undefined ? Number.parseInt(valStr, 10) : NaN;
        if (Number.isInteger(val) && val >= 0 && val <= 5) {
          level = val + 1;
        }
      }
    }
    if (level) {
      map.set(styleId, level);
      map.set(styleId.toLowerCase(), level);
    }
  }
  return map;
}

function detectDocxParagraphHeadingLevel(pInner: string, stylesHeadingMap?: ReadonlyMap<string, number>): number | null {
  const leading = iterTopLevelElements(pInner, XML_TAGS_PPR_OR_P, { requiredPrefix: 'w:' });
  const pPr = leading[0]?.localName === 'pPr' ? leading[0] : undefined;
  if (!pPr) return null;

  const pStyle = iterTopLevelElements(pPr.inner, XML_TAGS_PSTYLE, { requiredPrefix: 'w:' })[0];
  if (pStyle) {
    const styleVal = getXmlAttrByLocalName(pStyle.attrs, 'val');
    if (styleVal) {
      const direct = parseHeadingLevelFromStyleName(styleVal);
      if (direct) return direct;
      const mapped = stylesHeadingMap?.get(styleVal) ?? stylesHeadingMap?.get(styleVal.toLowerCase());
      if (mapped) return mapped;
    }
  }

  const outlineLvl = iterTopLevelElements(pPr.inner, XML_TAGS_OUTLINE_LVL, { requiredPrefix: 'w:' })[0];
  if (outlineLvl) {
    const valStr = getXmlAttrByLocalName(outlineLvl.attrs, 'val');
    const val = valStr !== undefined ? Number.parseInt(valStr, 10) : NaN;
    if (Number.isInteger(val) && val >= 0 && val <= 5) {
      return val + 1;
    }
  }
  return null;
}

function extractDocxParagraphText(pInner: string, inlineBreaks: boolean): string {
  const tokens = iterTopLevelElements(pInner, XML_TAGS_DOCX_PARA_TOKENS);
  const parts: string[] = [];
  for (const tok of tokens) {
    if (tok.localName === 'Fallback') continue;
    if (tok.tagName === 'w:t') {
      parts.push(extractXmlTextContent(tok.inner));
    } else if (tok.tagName === 'w:br' || tok.tagName === 'w:cr') {
      parts.push(inlineBreaks ? ' ' : '\n');
    } else if (tok.tagName === 'w:tab') {
      parts.push(' ');
    }
  }
  return parts.join('').trim();
}

function parseDocxTableMarkdown(tblInner: string): string {
  const trElements = iterTopLevelElements(tblInner, XML_TAGS_TR, { requiredPrefix: 'w:' });
  const rows: string[][] = [];
  for (const trEl of trElements) {
    const rowCells: string[] = [];

    const trPr = iterTopLevelElements(trEl.inner, XML_TAGS_TRPR_OR_TC, { requiredPrefix: 'w:' })[0];
    if (trPr?.localName === 'trPr') {
      const gridBefore = iterTopLevelElements(trPr.inner, XML_TAGS_GRID_BEFORE, { requiredPrefix: 'w:' })[0];
      const beforeCount = gridBefore ? Number.parseInt(getXmlAttrByLocalName(gridBefore.attrs, 'val') ?? '', 10) : 0;
      if (Number.isInteger(beforeCount) && beforeCount > 0) {
        const capped = Math.min(beforeCount, MAX_TABLE_GRID_SPAN);
        for (let i = 0; i < capped && rowCells.length < MAX_TABLE_COLS; i++) {
          rowCells.push('');
        }
      }
    }

    const tcElements = iterTopLevelElements(trEl.inner, XML_TAGS_TC, { requiredPrefix: 'w:' });
    for (const tcEl of tcElements) {
      if (rowCells.length >= MAX_TABLE_COLS) break;
      let gridSpan = 1;
      const tcLeading = iterTopLevelElements(tcEl.inner, XML_TAGS_TCPR_P_TBL, { requiredPrefix: 'w:' })[0];
      if (tcLeading?.localName === 'tcPr') {
        const spanEl = iterTopLevelElements(tcLeading.inner, XML_TAGS_GRID_SPAN, { requiredPrefix: 'w:' })[0];
        const spanVal = spanEl ? Number.parseInt(getXmlAttrByLocalName(spanEl.attrs, 'val') ?? '', 10) : 1;
        if (Number.isInteger(spanVal) && spanVal > 1) {
          gridSpan = Math.min(spanVal, MAX_TABLE_GRID_SPAN);
        }
      }

      const cellParagraphs = iterTopLevelElements(tcEl.inner, XML_TAGS_P, { requiredPrefix: 'w:' });
      const cellTexts = (
        cellParagraphs.length > 0
          ? cellParagraphs.map((p) => extractDocxParagraphText(p.inner, true))
          : [extractDocxParagraphText(tcEl.inner, true)]
      ).filter(Boolean);
      const cellValue = sanitizeMarkdownTableCell(cellTexts.join(' '));
      rowCells.push(cellValue);
      for (let s = 1; s < gridSpan && rowCells.length < MAX_TABLE_COLS; s++) {
        rowCells.push('');
      }
    }

    if (rowCells.some((c) => c.length > 0)) {
      rows.push(rowCells);
    }
  }
  return renderMarkdownTable(rows);
}

export function extractDocxXmlText(documentXml: string, stylesXml = ''): string {
  if (!documentXml) return '';
  const stylesHeadingMap = parseDocxStylesHeadingMap(stylesXml);
  const bodyEl = iterTopLevelElements(documentXml, XML_TAGS_BODY, { requiredPrefix: 'w:' })[0];
  const scopeXml = bodyEl ? bodyEl.inner : documentXml;
  const topBlocks = iterTopLevelElements(scopeXml, XML_TAGS_P_OR_TBL, { requiredPrefix: 'w:' });

  const out: Array<{ kind: 'heading' | 'paragraph' | 'table'; text: string }> = [];
  for (const block of topBlocks) {
    if (block.localName === 'tbl') {
      const tableMd = parseDocxTableMarkdown(block.inner);
      if (tableMd) out.push({ kind: 'table', text: tableMd });
    } else {
      const headingLevel = detectDocxParagraphHeadingLevel(block.inner, stylesHeadingMap);
      const text = extractDocxParagraphText(block.inner, headingLevel !== null);
      if (!text) continue;
      if (headingLevel) {
        const singleLine = text.replace(/[\r\n]+/g, ' ').trim();
        const headingText = /^#{1,6}\s+/.test(singleLine) ? singleLine : `${'#'.repeat(headingLevel)} ${singleLine}`;
        out.push({ kind: 'heading', text: headingText });
      } else {
        out.push({ kind: 'paragraph', text });
      }
    }
  }

  let result = '';
  for (let i = 0; i < out.length; i++) {
    const item = out[i];
    if (i === 0) {
      result = item.text;
      continue;
    }
    const prev = out[i - 1];
    const sep = item.kind === 'table' || prev.kind === 'table' || item.kind === 'heading' || prev.kind === 'heading'
      ? '\n\n'
      : '\n';
    result += sep + item.text;
  }
  return result;
}

async function readDocxText(filePath: string): Promise<string> {
  const zip = await openBoundedZip(filePath, {
    maxFileBytes: MAX_DOCX_FILE_BYTES,
    maxEntries: MAX_DOCX_ENTRIES,
    label: 'DOCX',
  });
  const budget: ZipDecompressBudget = {
    totalBytes: 0,
    maxTotalBytes: MAX_DOCX_XML_ENTRY_BYTES + MAX_DOCX_STYLES_XML_BYTES,
  };
  const docEntry = resolveZipEntryName(zip, 'word/document.xml') ?? 'word/document.xml';
  const xml = await readBoundedZipEntryString(zip, docEntry, {
    maxEntryBytes: MAX_DOCX_XML_ENTRY_BYTES,
    budget,
    label: 'DOCX',
  });
  if (!xml) throw new Error('empty docx');
  const stylesEntry = resolveZipEntryName(zip, 'word/styles.xml');
  let stylesXml = '';
  if (stylesEntry) {
    try {
      stylesXml = await readBoundedZipEntryString(zip, stylesEntry, {
        maxEntryBytes: MAX_DOCX_STYLES_XML_BYTES,
        budget,
        label: 'DOCX',
      });
    } catch (err) {
      if (err instanceof ZipLimitError) throw err;
    }
  }
  return extractDocxXmlText(xml, stylesXml);
}

// ── Native bounded XLSX parser (zero extra npm dependencies) ─────────────────

function excelColToIndex(colLetters: string): number {
  if (!colLetters || colLetters.length > 4) return -1;
  let idx = 0;
  const upper = colLetters.toUpperCase();
  for (let i = 0; i < upper.length; i++) {
    const code = upper.charCodeAt(i) - 64;
    if (code < 1 || code > 26) return -1;
    idx = idx * 26 + code;
  }
  return idx - 1;
}

function extractSpreadsheetRichText(innerXml: string): string {
  const spans = iterTopLevelElements(innerXml, XML_TAGS_T_OR_RPH);
  const parts: string[] = [];
  for (const span of spans) {
    if (span.localName === 'rPh') continue;
    parts.push(extractXmlTextContent(span.inner));
  }
  return parts.join('');
}

function parseXlsxSharedStrings(sharedStringsXml: string): string[] {
  if (!sharedStringsXml) return [];
  const items = iterTopLevelElements(sharedStringsXml, XML_TAGS_SI);
  return items.map((si) => (si.selfClosing ? '' : extractSpreadsheetRichText(si.inner)));
}

function parseXlsxWorkbookRels(relsXml: string): Map<string, { target: string; type: string }> {
  const rels = new Map<string, { target: string; type: string }>();
  if (!relsXml) return rels;
  const relElements = iterTopLevelElements(relsXml, XML_TAGS_RELATIONSHIP);
  for (const rel of relElements) {
    const id = getXmlAttr(rel.attrs, 'Id');
    const target = getXmlAttr(rel.attrs, 'Target');
    const targetMode = getXmlAttr(rel.attrs, 'TargetMode');
    if (!id || !target || targetMode?.toLowerCase() === 'external') continue;
    const resolved = resolveZipPartPath('xl', target);
    if (!resolved) continue;
    rels.set(id, { target: resolved, type: getXmlAttr(rel.attrs, 'Type') ?? '' });
  }
  return rels;
}

function parseXlsxSheetToMarkdown(sheetName: string, sheetXml: string, sharedStrings: readonly string[]): string {
  if (!sheetXml) return '';
  const sheetDataEl = iterTopLevelElements(sheetXml, XML_TAGS_SHEET_DATA)[0];
  const dataXml = sheetDataEl ? sheetDataEl.inner : sheetXml;
  const rowElements = iterTopLevelElements(dataXml, XML_TAGS_ROW);

  const parsedRows: Map<number, string>[] = [];
  let minCol = Number.POSITIVE_INFINITY;
  let maxCol = -1;

  for (const rowEl of rowElements) {
    if (rowEl.selfClosing || !rowEl.inner) continue;
    const cellElements = iterTopLevelElements(rowEl.inner, XML_TAGS_CELL);
    const rowMap = new Map<number, string>();
    let lastCol = -1;

    for (const cellEl of cellElements) {
      const ref = getXmlAttr(cellEl.attrs, 'r');
      let colIdx = -1;
      if (ref) {
        const colMatch = /^([A-Za-z]+)/.exec(ref);
        if (colMatch) colIdx = excelColToIndex(colMatch[1]);
      }
      if (colIdx < 0) colIdx = lastCol + 1;
      lastCol = colIdx;

      if (cellEl.selfClosing || !cellEl.inner) continue;
      const cellType = getXmlAttr(cellEl.attrs, 't');
      let rawValue = '';

      if (cellType === 's') {
        const vEl = iterTopLevelElements(cellEl.inner, XML_TAGS_VAL)[0];
        const idx = vEl ? Number.parseInt(extractXmlTextContent(vEl.inner).trim(), 10) : NaN;
        if (Number.isInteger(idx) && idx >= 0 && idx < sharedStrings.length) {
          rawValue = sharedStrings[idx];
        }
      } else if (cellType === 'inlineStr') {
        const isEl = iterTopLevelElements(cellEl.inner, XML_TAGS_INLINE_STR)[0];
        if (isEl) {
          rawValue = extractSpreadsheetRichText(isEl.inner);
        } else {
          const vEl = iterTopLevelElements(cellEl.inner, XML_TAGS_VAL)[0];
          if (vEl) rawValue = extractXmlTextContent(vEl.inner);
        }
      } else if (cellType === 'b') {
        const vEl = iterTopLevelElements(cellEl.inner, XML_TAGS_VAL)[0];
        if (vEl) {
          const rawBool = extractXmlTextContent(vEl.inner).trim().toLowerCase();
          rawValue = rawBool === '1' || rawBool === 'true'
            ? 'TRUE'
            : rawBool === '0' || rawBool === 'false'
              ? 'FALSE'
              : rawBool;
        }
      } else {
        // Covers numeric (`n` or omitted), formula string (`str`), error (`e`), ISO date (`d`)
        const vEl = iterTopLevelElements(cellEl.inner, XML_TAGS_VAL)[0];
        if (vEl) rawValue = extractXmlTextContent(vEl.inner);
      }

      const cleanCell = sanitizeMarkdownTableCell(rawValue);
      if (cleanCell) {
        rowMap.set(colIdx, cleanCell);
        if (colIdx < minCol) minCol = colIdx;
        if (colIdx > maxCol) maxCol = colIdx;
      }
    }

    if (rowMap.size > 0) {
      parsedRows.push(rowMap);
    }
  }

  if (parsedRows.length === 0 || !Number.isFinite(minCol) || maxCol < minCol) {
    return '';
  }

  const effectiveMaxCol = Math.min(maxCol, minCol + MAX_TABLE_COLS - 1);
  const denseRows: string[][] = [];
  for (const rowMap of parsedRows) {
    const denseRow: string[] = [];
    let hasValue = false;
    for (let c = minCol; c <= effectiveMaxCol; c++) {
      const val = rowMap.get(c) ?? '';
      if (val) hasValue = true;
      denseRow.push(val);
    }
    if (hasValue) denseRows.push(denseRow);
  }
  if (denseRows.length === 0) return '';

  const safeSheetName = sheetName.replace(/[\r\n]+/g, ' ').trim() || 'Sheet';
  return `## [Sheet: ${safeSheetName}]\n${renderMarkdownTable(denseRows)}`;
}

async function readXlsxText(filePath: string, displayName: string): Promise<string> {
  const corruptError = (cause?: unknown) =>
    new Error(
      tr('无法解析「{0}」（XLSX 文件可能已损坏或受密码保护）', displayName),
      cause !== undefined ? { cause } : undefined,
    );

  let zip: JSZip;
  try {
    zip = await openBoundedZip(filePath, {
      maxFileBytes: MAX_XLSX_FILE_BYTES,
      maxEntries: MAX_XLSX_ENTRIES,
      label: 'XLSX',
    });
  } catch (err) {
    if (err instanceof ZipLimitError) throw err;
    throw corruptError(err);
  }

  if (resolveZipEntryName(zip, 'EncryptedPackage') || resolveZipEntryName(zip, 'EncryptionInfo')) {
    throw corruptError();
  }

  const budget: ZipDecompressBudget = {
    totalBytes: 0,
    maxTotalBytes: MAX_XLSX_TOTAL_UNCOMPRESSED_BYTES,
  };
  const readXmlPart = async (wantedPath: string): Promise<string> => {
    const actualName = resolveZipEntryName(zip, wantedPath);
    if (!actualName) return '';
    return readBoundedZipEntryString(zip, actualName, {
      maxEntryBytes: MAX_XLSX_XML_ENTRY_BYTES,
      budget,
      label: 'XLSX',
    });
  };

  let workbookXml = '';
  try {
    workbookXml = await readXmlPart('xl/workbook.xml');
  } catch (err) {
    if (err instanceof ZipLimitError) throw err;
    throw corruptError(err);
  }
  if (!workbookXml.trim()) {
    throw corruptError();
  }

  let relsXml = '';
  try {
    relsXml = await readXmlPart('xl/_rels/workbook.xml.rels');
  } catch (err) {
    if (err instanceof ZipLimitError) throw err;
    throw corruptError(err);
  }
  const rels = parseXlsxWorkbookRels(relsXml);

  let sharedStringsPath = 'xl/sharedStrings.xml';
  for (const rel of rels.values()) {
    if (rel.type.toLowerCase().endsWith('/sharedstrings')) {
      sharedStringsPath = rel.target;
      break;
    }
  }
  let sharedStringsXml = '';
  try {
    sharedStringsXml = await readXmlPart(sharedStringsPath);
  } catch (err) {
    if (err instanceof ZipLimitError) throw err;
    throw corruptError(err);
  }
  const sharedStrings = parseXlsxSharedStrings(sharedStringsXml);

  const sheetElements = iterTopLevelElements(workbookXml, XML_TAGS_SHEET);
  const renderedSheets: string[] = [];
  let totalChars = 0;

  for (let i = 0; i < sheetElements.length; i++) {
    const sheetEl = sheetElements[i];
    const sheetName = getXmlAttr(sheetEl.attrs, 'name') || `Sheet${i + 1}`;
    const relId = getXmlAttr(sheetEl.attrs, 'r:id') ?? getXmlAttrByLocalName(sheetEl.attrs, 'id');
    const rel = relId ? rels.get(relId) : undefined;
    if (relsXml.trim() && relId && !rel) {
      continue;
    }
    if (rel?.type && /\/(chartsheet|dialogsheet|macrosheet)$/i.test(rel.type)) {
      continue;
    }
    const targetPath = rel?.target ?? `xl/worksheets/sheet${i + 1}.xml`;

    let sheetXml = '';
    try {
      sheetXml = await readXmlPart(targetPath);
    } catch (err) {
      if (err instanceof ZipLimitError) throw err;
      throw corruptError(err);
    }
    const section = parseXlsxSheetToMarkdown(sheetName, sheetXml, sharedStrings);
    if (section) {
      renderedSheets.push(section);
      totalChars += section.length + 2;
      if (totalChars >= MAX_FILE_CHARS + 16_384) break;
    }
  }

  if (renderedSheets.length === 0) {
    throw new Error(tr('「{0}」没有读出有效的表格内容（所有工作表均为空）', displayName));
  }

  return renderedSheets.join('\n\n');
}

export function decodeXml(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (match, hex) => {
      const cp = parseInt(hex, 16);
      return Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
    })
    .replace(/&#(\d+);/g, (match, dec) => {
      const cp = Number(dec);
      return Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
    })
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function cleanText(raw: string): string {
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function hasBriefContent(brief?: DeckBrief): boolean {
  if (!brief) return false;
  return Boolean(brief.background.trim() || brief.notes.trim() || brief.files.length > 0);
}

const indexes = new WeakMap<BriefFile, PassageIndex>(); // cut up once: the coach searches at every sentence

function fileIndex(file: BriefFile) {
  let index = indexes.get(file);
  if (!index) {
    index = indexPassages(splitPassages(file.text).map((text) => ({ source: file.name, text })));
    indexes.set(file, index);
  }
  return index;
}

function bestPassages(files: BriefFile[], query: string) {
  const merged = mergeIndexes(files.map(fileIndex));
  return topPassages(merged, query, RECALLED_PASSAGES).map((p) => `### 《${p.source}》节选\n${p.text}`);
}

// Formats the deck's background and attached project documents for the coach and card prompts.
// Too much to send whole, a `query` keeps the stance and the passages that answer it, wherever they are in the files.
export function formatBriefContext(brief?: DeckBrief, maxChars = MAX_TOTAL_CHARS, query = ''): string {
  if (!hasBriefContent(brief) || !brief) return '';
  const sections: string[] = [];
  if (brief.background.trim()) {
    sections.push(`### 汇报背景与我方立场（回答问题时优先遵守）\n${brief.background.trim()}`);
  }
  if (brief.notes.trim()) {
    sections.push(`### 补充背景与数据说明\n${brief.notes.trim()}`);
  }
  const stance = sections.length;
  for (const f of brief.files) {
    if (f.text.trim()) {
      sections.push(`### 项目资料《${f.name}》\n${f.text.trim()}`);
    }
  }
  if (!sections.length) return '';
  const body = sections.join('\n\n');
  if (body.length > maxChars && query.trim()) {
    return `## 项目背景与补充资料\n${[...sections.slice(0, stance), ...bestPassages(brief.files, query)].join('\n\n').slice(0, maxChars)}`;
  }
  const clipped = body.length > maxChars ? `${body.slice(0, maxChars)}\n…（后续资料已省略）` : body;
  return `## 项目背景与补充资料\n${clipped}`;
}
