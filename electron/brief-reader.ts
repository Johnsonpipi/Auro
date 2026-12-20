import { execFile } from 'child_process';
import { readFile, stat } from 'fs/promises';
import * as path from 'path';
import { openBoundedZip, readBoundedZipEntryString, readSlides, ZipLimitError } from './pptx-text';
import { indexPassages, mergeIndexes, PassageIndex, splitPassages, topPassages } from './recall';
import { BriefFile, DeckBrief } from './types';

const MAX_FILE_CHARS = 500_000;
const MAX_TOTAL_CHARS = 32_000;
const RECALLED_PASSAGES = 8;

export const MAX_DOCX_FILE_BYTES = 50 * 1024 * 1024;
export const MAX_DOCX_ENTRIES = 500;
export const MAX_DOCX_XML_ENTRY_BYTES = 15 * 1024 * 1024;
export const MAX_PLAIN_BRIEF_BYTES = 50 * 1024 * 1024;

export const BRIEF_EXTENSIONS = [
  'md',
  'markdown',
  'txt',
  'docx',
  'doc',
  'pdf',
  'pptx',
  'csv',
  'tsv',
  'json',
  'yaml',
  'yml',
  'xml',
  'rtf',
  'html',
  'htm',
  'log',
];

function exec(cmd: string, args: string[], timeoutMs = 15_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(stderr.trim() || err.message));
      else resolve(stdout);
    });
  });
}

const BRIEF_EXTENSIONS_SET = new Set(BRIEF_EXTENSIONS);

export async function readBriefFile(filePath: string): Promise<BriefFile> {
  const resolvedPath = path.resolve(filePath);
  const name = path.basename(resolvedPath);
  const ext = path.extname(resolvedPath).slice(1).toLowerCase();
  if (!ext || !BRIEF_EXTENSIONS_SET.has(ext)) {
    throw new Error(`「${name}」暂不支持作为文档资料读取`);
  }
  const st = await stat(resolvedPath);
  if (!st.isFile()) {
    throw new Error(`「${name}」不是有效的普通文件`);
  }
  if (st.size > MAX_PLAIN_BRIEF_BYTES) {
    throw new Error(`「${name}」文件过大（上限 ${Math.round(MAX_PLAIN_BRIEF_BYTES / 1048576)} MB）`);
  }
  let raw = '';

  if (ext === 'pdf') {
    raw = await readPdfText(resolvedPath);
  } else if (ext === 'docx') {
    raw = await readDocxText(resolvedPath).catch((err) => {
      if (err instanceof ZipLimitError) throw err;
      return exec('/usr/bin/textutil', ['-convert', 'txt', '-stdout', resolvedPath]);
    });
  } else if (ext === 'doc' || ext === 'rtf' || ext === 'html' || ext === 'htm') {
    raw = await exec('/usr/bin/textutil', ['-convert', 'txt', '-stdout', resolvedPath]);
  } else if (ext === 'pptx') {
    const slides = await readSlides(resolvedPath);
    raw = slides.map((s) => `[P${s.index}] ${s.title}\n${s.text}${s.notes ? `\n备注：${s.notes}` : ''}`).join('\n\n');
  } else {
    raw = await readFile(resolvedPath, 'utf8');
  }

  const cleaned = cleanText(raw);
  if (!cleaned) {
    throw new Error(`「${name}」没有读出文字内容（如果是扫描版图片 PDF，建议复制文字粘贴到补充说明里）`);
  }
  const text = cleaned.slice(0, MAX_FILE_CHARS);
  return { name, chars: cleaned.length, text };
}

async function readPdfText(filePath: string): Promise<string> {
  const script = `function run(argv) {
    ObjC.import('Quartz');
    var url = $.NSURL.fileURLWithPath(argv[0]);
    var doc = $.PDFDocument.alloc.initWithURL(url);
    if (!doc || doc.isNil()) return '';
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
