import { tr, uiLocale } from './i18n';
import { execFile } from 'child_process';
import { createHash } from 'crypto';
import { readFile, stat } from 'fs/promises';
import { parse as parseHtml, type DefaultTreeAdapterTypes } from 'parse5';
import * as path from 'path';
import { BRIEF_EXTENSIONS } from './file-formats';
import { readPdfTextWithPdfJs } from './pdf-slides';
import { openBoundedZip, readBoundedZipEntryString, readSlides, ZipLimitError } from './pptx-text';
import { indexPassages, mergeIndexes, PassageIndex, splitPassages, topPassages } from './recall';
import { BriefFile, DeckBrief } from './types';

export { BRIEF_EXTENSIONS, readPdfTextWithPdfJs };

const MAX_FILE_CHARS = 500_000;
const MAX_TOTAL_CHARS = 32_000;
const RECALLED_PASSAGES = 8;

export const MAX_DOCX_FILE_BYTES = 50 * 1024 * 1024;
export const MAX_DOCX_ENTRIES = 500;
export const MAX_DOCX_XML_ENTRY_BYTES = 15 * 1024 * 1024;
export const MAX_PLAIN_BRIEF_BYTES = 50 * 1024 * 1024;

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
    ObjC.import('Quartz');
    var url = $.NSURL.fileURLWithPath(argv[0]);
    var doc = $.PDFDocument.alloc.initWithURL(url);
    if (!doc || doc.isNil()) throw new Error(${JSON.stringify(tr('无法打开这份 PDF 文件，请检查文件是否损坏'))});
    if (doc.isLocked) throw new Error(${JSON.stringify(tr('这份 PDF 设了密码保护，请先解除密码后再导入'))});
    var s = doc.string;
    return s && !s.isNil() ? s.js : '';
  }`;
  return exec('osascript', ['-l', 'JavaScript', '-e', script, '--', path.resolve(filePath)], 20_000);
}

async function readDocxText(filePath: string): Promise<string> {
  const zip = await openBoundedZip(filePath, {
    maxFileBytes: MAX_DOCX_FILE_BYTES,
    maxEntries: MAX_DOCX_ENTRIES,
    label: 'DOCX',
  });
  const budget = { totalBytes: 0, maxTotalBytes: MAX_DOCX_XML_ENTRY_BYTES };
  const xml = await readBoundedZipEntryString(zip, 'word/document.xml', {
    maxEntryBytes: MAX_DOCX_XML_ENTRY_BYTES,
    budget,
    label: 'DOCX',
  });
  if (!xml) throw new Error('empty docx');
  const paragraphs = xml.match(/<w:p\b[\s\S]*?<\/w:p>/g) ?? [];
  return paragraphs
    .map((p) =>
      [...p.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g)]
        .map((m) => decodeXml(m[1]))
        .join('')
        .trim(),
    )
    .filter(Boolean)
    .join('\n');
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
