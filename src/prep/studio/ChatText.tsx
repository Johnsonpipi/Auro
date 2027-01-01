import { useUiLocale } from '../../shared/useUiLocale';
import { tr } from '../../../electron/i18n';
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api } from '../../api';
import './chat-markdown.css';

export type ChatCitationKind = 'page' | 'raw' | 'qa' | 'conflict';

export interface ChatTextCitation {
  kind: ChatCitationKind;
  label: string;
  slug?: string;
  sourceId?: string;
  qaId?: string;
  conflictId?: string;
  snippet?: string;
}

export interface ChatCitationToken {
  kind: ChatCitationKind;
  id: string;
  label?: string;
}

export interface ChatTextProps {
  text: string;
  streaming?: boolean;
  isTemplateProject?: boolean;
  onJumpSlide?: (idx: number) => void;
  citations?: ChatTextCitation[];
  /** 'pill' (default): full label pill; 'numeric': clean academic superscript [1] badge + quiet advice tags. */
  citationStyle?: 'pill' | 'numeric';
  onClickCitation?: (token: ChatCitationToken) => void;
  /** When set, folds inline `[来源: file.pdf]` annotations into quiet clickable source chips. */
  onClickSourceChip?: (sourceLabel: string) => void;
}

type TableAlign = 'left' | 'center' | 'right' | undefined;

interface ListItemNode {
  content: string;
  checked?: boolean;
  children?: ListBlock;
}

interface ListBlock {
  kind: 'list';
  ordered: boolean;
  start: number;
  items: ListItemNode[];
}

type MdBlock =
  | { kind: 'heading'; level: 1 | 2 | 3 | 4; text: string }
  | { kind: 'paragraph'; lines: string[] }
  | { kind: 'code'; lang: string; code: string }
  | { kind: 'hr' }
  | { kind: 'blockquote'; blocks: MdBlock[] }
  | ListBlock
  | {
      kind: 'table';
      headers: string[];
      aligns: TableAlign[];
      rows: string[][];
    };

const HR_RE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
const HEADING_RE = /^ {0,3}(#{1,4})\s+(.+?)\s*#*$/;
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})([^\n`]*)$/;
const BLOCKQUOTE_RE = /^ {0,3}>\s?(.*)$/;
const UL_ITEM_RE = /^(\s*)[-*+]\s+(.*)$/;
const OL_ITEM_RE = /^(\s*)(\d+)[.)]\s+(.*)$/;
const TASK_PREFIX_RE = /^\[([ xX])\]\s+(.*)$/;
const SLIDE_REF_RE = /(?<![A-Za-z0-9])P0?([1-9]\d?)(?![A-Za-z0-9])|第\s*([1-9]\d?)\s*页/g;
const TEMPLATE_SLIDE_REF_RE =
  /(?<![A-Za-z0-9])[LP]0?([1-9]\d?)(?![A-Za-z0-9])|第\s*([1-9]\d?)\s*(?:页|个?版式)/g;
const WIKI_CITATION_RE = /\[(脉络|资料|真题|冲突)[:：]\s*([^\]\n]+?)\]/g;
const WIKI_CITATION_STRIP_RE = /`?[\[【]\s*(?:脉络|资料|真题|冲突)\s*[:：]\s*[^\]】\n`]+?[\]】]`?/g;
const WIKI_SOURCE_CHIP_RE = /[ \t]*[\[【]\s*(?:来源|source)\s*[:：]\s*([^\]】\n]+?)[\]】]/gi;

const WIKI_CITATION_FAST_RE = /(?:脉络|资料|真题|冲突)\s*[:：]/;

function stripWikiCitationLine(line: string): string {
  const indentMatch = line.match(/^(\s*)/);
  const indent = indentMatch ? indentMatch[1] : '';
  const body = line.slice(indent.length);
  const nextBody = body
    .replace(WIKI_CITATION_STRIP_RE, '')
    .replace(/[ \t]+([。，、；：！？）》」』,.!?;:])/g, '$1')
    .replace(/[ \t]{2,}/g, ' ')
    .trimEnd();
  return nextBody ? `${indent}${nextBody}` : '';
}

function stripWikiCitationLinesWithSplit(raw: string): {
  output: string;
  settledRawLen: number;
  settledStripped: string;
} {
  const rawLines = raw.split('\n');
  const strippedLines = new Array<string>(rawLines.length);
  let lastCompletedNonEmptyIdx = -1;
  for (let i = 0; i < rawLines.length; i += 1) {
    const cleaned = stripWikiCitationLine(rawLines[i]);
    strippedLines[i] = cleaned;
    // Only consider lines terminated by `\n` (i < rawLines.length - 1) so the active tail line
    // is never frozen prematurely, and require non-empty output so `\n{3,}` never crosses the boundary.
    if (i < rawLines.length - 1 && cleaned.length > 0) {
      lastCompletedNonEmptyIdx = i;
    }
  }
  const output = strippedLines.join('\n').replace(/\n{3,}/g, '\n\n');
  if (lastCompletedNonEmptyIdx < 0) {
    return { output, settledRawLen: 0, settledStripped: '' };
  }
  let settledRawLen = 0;
  for (let i = 0; i <= lastCompletedNonEmptyIdx; i += 1) {
    settledRawLen += rawLines[i].length;
    if (i < lastCompletedNonEmptyIdx) settledRawLen += 1; // `\n`
  }
  const settledStripped = strippedLines
    .slice(0, lastCompletedNonEmptyIdx + 1)
    .join('\n')
    .replace(/\n{3,}/g, '\n\n');
  return { output, settledRawLen, settledStripped };
}

/** Remove inline `[脉络:...]` / `[资料:...]` / `[真题:...]` / `[冲突:...]` markers (bare or backtick-wrapped) for clean reading and copying. */
export function stripWikiCitationTokens(raw: string, options?: { trimOuter?: boolean }): string {
  if (!raw) return raw;
  const trimOuter = options?.trimOuter !== false;
  if (!WIKI_CITATION_FAST_RE.test(raw)) {
    return trimOuter ? raw.trim() : raw;
  }
  const cleaned = raw
    .split('\n')
    .map(stripWikiCitationLine)
    .join('\n')
    .replace(/\n{3,}/g, '\n\n');
  return trimOuter ? cleaned.trim() : cleaned;
}

export interface StreamingStripCitationCache {
  prevRaw: string;
  hasCitation: boolean;
  settledRawLen: number;
  settledStripped: string;
  output: string;
}

/**
 * Incrementally strips wiki citation tokens across append-only streaming text deltas (`trimOuter: false`).
 * Produces output bit-for-bit identical to `stripWikiCitationTokens(raw, { trimOuter: false })` while
 * scanning only the active tail lines instead of the full document on every token.
 */
export function stripWikiCitationTokensIncremental(
  cache: StreamingStripCitationCache | null,
  raw: string,
): StreamingStripCitationCache {
  if (!raw) {
    if (cache && cache.prevRaw === '') return cache;
    return { prevRaw: '', hasCitation: false, settledRawLen: 0, settledStripped: '', output: '' };
  }
  if (cache && cache.prevRaw === raw) return cache;

  if (cache && raw.startsWith(cache.prevRaw)) {
    if (!cache.hasCitation) {
      // Backtrack slightly in case a citation marker like `资料:` straddled the chunk boundary.
      const probeStart = Math.max(0, cache.prevRaw.length - 16);
      if (!WIKI_CITATION_FAST_RE.test(raw.slice(probeStart))) {
        return {
          prevRaw: raw,
          hasCitation: false,
          settledRawLen: 0,
          settledStripped: '',
          output: raw,
        };
      }
      // First citation token just arrived: do one full pass to establish the settled prefix.
      const full = stripWikiCitationLinesWithSplit(raw);
      return {
        prevRaw: raw,
        hasCitation: true,
        settledRawLen: full.settledRawLen,
        settledStripped: full.settledStripped,
        output: full.output,
      };
    }

    const tailRaw = raw.slice(cache.settledRawLen);
    const tailRes = stripWikiCitationLinesWithSplit(tailRaw);
    const output = cache.settledStripped + tailRes.output;
    if (tailRes.settledRawLen > 0) {
      return {
        prevRaw: raw,
        hasCitation: true,
        settledRawLen: cache.settledRawLen + tailRes.settledRawLen,
        settledStripped: cache.settledStripped + tailRes.settledStripped,
        output,
      };
    }
    return {
      prevRaw: raw,
      hasCitation: true,
      settledRawLen: cache.settledRawLen,
      settledStripped: cache.settledStripped,
      output,
    };
  }

  if (!WIKI_CITATION_FAST_RE.test(raw)) {
    return { prevRaw: raw, hasCitation: false, settledRawLen: 0, settledStripped: '', output: raw };
  }
  const full = stripWikiCitationLinesWithSplit(raw);
  return {
    prevRaw: raw,
    hasCitation: true,
    settledRawLen: full.settledRawLen,
    settledStripped: full.settledStripped,
    output: full.output,
  };
}

function formatShortSourceLabel(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/\.(?:pdf|docx?|pptx?|md|txt)$/i, '')
    .replace(/\s*[（(]\s*\d{4}[-/.]\d{1,2}(?:[-/.]\d{1,2})?\s*[）)]\s*$/g, '')
    .trim();
  return cleaned.length > 16 ? `${cleaned.slice(0, 15)}…` : cleaned || raw.trim();
}

const WIKI_CITATION_KIND_MAP: Record<string, ChatCitationKind> = {
  脉络: 'page',
  资料: 'raw',
  真题: 'qa',
  冲突: 'conflict',
};

const WIKI_CITATION_PREFIX: Record<ChatCitationKind, string> = {
  get page() { return tr('脉络'); },
  get raw() { return tr('资料'); },
  get qa() { return tr('真题'); },
  get conflict() { return tr('冲突'); },
};

const WIKI_PAGE_FALLBACK_TITLES: Record<string, string> = {
  get 'stance-and-redlines'() { return tr('立场与底线红线'); },
  get 'facts-and-metrics'() { return tr('核心数据与事实'); },
  get 'product-and-tech'() { return tr('产品与技术架构'); },
  get 'objections-and-comp'() { return tr('竞品与异议拆解'); },
};

interface InlineRenderContext {
  onJumpSlide?: (idx: number) => void;
  isTemplateProject: boolean;
  onClickCitation?: (token: ChatCitationToken) => void;
  onClickSourceChip?: (sourceLabel: string) => void;
  citationMap?: Map<string, ChatTextCitation>;
  citationIndexMap?: Map<string, number>;
  citationStyle?: 'pill' | 'numeric';
}

function splitTableCells(line: string): string[] {
  const trimmed = line.trim();
  const inner = trimmed.replace(/^\|/, '').replace(/\|$/, '');
  return inner.split(/(?<!\\)\|/).map((c) => c.replace(/\\\|/g, '|').trim());
}

function parseTableDelimiter(line: string, expectedCols: number): TableAlign[] | null {
  const trimmed = line.trim();
  if (!trimmed.includes('-')) return null;
  const cells = splitTableCells(trimmed);
  if (cells.length < 2 || cells.length !== expectedCols) return null;

  const aligns: TableAlign[] = [];
  for (const cell of cells) {
    if (!/^:?-{2,}:?$/.test(cell)) return null;
    const left = cell.startsWith(':');
    const right = cell.endsWith(':');
    aligns.push(left && right ? 'center' : right ? 'right' : left ? 'left' : undefined);
  }
  return aligns;
}

function isTableStart(lines: string[], idx: number): { aligns: TableAlign[]; headers: string[] } | null {
  if (idx + 1 >= lines.length) return null;
  const headerLine = lines[idx];
  if (!headerLine.includes('|')) return null;
  const headers = splitTableCells(headerLine);
  if (headers.length < 2) return null;
  const aligns = parseTableDelimiter(lines[idx + 1], headers.length);
  if (!aligns) return null;
  return { headers, aligns };
}

function parseList(lines: string[], startIdx: number): { block: ListBlock; nextIdx: number } {
  const firstUl = lines[startIdx].match(UL_ITEM_RE);
  const firstOl = firstUl ? null : lines[startIdx].match(OL_ITEM_RE);
  const ordered = Boolean(firstOl);
  const baseIndent = (firstUl?.[1] ?? firstOl?.[1] ?? '').length;
  const startNum = firstOl ? Math.max(1, Number(firstOl[2]) || 1) : 1;

  const items: ListItemNode[] = [];
  let i = startIdx;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      // Blank line ends list unless next non-empty line continues same list
      if (i + 1 < lines.length) {
        const nextLine = lines[i + 1];
        const nextMatch = ordered ? nextLine.match(OL_ITEM_RE) : nextLine.match(UL_ITEM_RE);
        if (nextMatch && nextMatch[1].length === baseIndent) {
          i += 1;
          continue;
        }
      }
      break;
    }

    if (HR_RE.test(line) || HEADING_RE.test(line) || FENCE_OPEN_RE.test(line)) break;

    const ulMatch = line.match(UL_ITEM_RE);
    const olMatch = ulMatch ? null : line.match(OL_ITEM_RE);
    const anyMatch = ulMatch ?? olMatch;

    if (anyMatch) {
      const indent = anyMatch[1].length;
      if (indent < baseIndent) break;

      if (indent > baseIndent && items.length > 0) {
        const sub = parseList(lines, i);
        const prev = items[items.length - 1];
        if (prev.children && prev.children.ordered === sub.block.ordered) {
          prev.children.items.push(...sub.block.items);
        } else {
          prev.children = sub.block;
        }
        i = sub.nextIdx;
        continue;
      }

      const isSameKind = ordered ? Boolean(olMatch) : Boolean(ulMatch);
      if (!isSameKind) break;

      let rawBody = ordered ? olMatch![3] : ulMatch![2];
      let checked: boolean | undefined;
      if (!ordered) {
        const taskMatch = rawBody.match(TASK_PREFIX_RE);
        if (taskMatch) {
          checked = taskMatch[1].toLowerCase() === 'x';
          rawBody = taskMatch[2];
        }
      }
      items.push({ content: rawBody, checked });
      i += 1;
      continue;
    }

    // Continuation line indented under current item
    const leadingSpaces = (line.match(/^(\s*)/)?.[1] ?? '').length;
    if (leadingSpaces > baseIndent && items.length > 0) {
      items[items.length - 1].content += `\n${line.trim()}`;
      i += 1;
      continue;
    }

    break;
  }

  return {
    block: { kind: 'list', ordered, start: startNum, items },
    nextIdx: i,
  };
}

function parseBlocks(src: string): MdBlock[] {
  const normalized = src.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const blocks: MdBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (!line.trim()) {
      i += 1;
      continue;
    }

    // 1. Fenced code block
    const fence = line.match(FENCE_OPEN_RE);
    if (fence) {
      const marker = fence[1];
      const fenceChar = marker[0];
      const lang = fence[2].trim();
      const codeLines: string[] = [];
      i += 1;
      const closeRe = new RegExp(`^ {0,3}${fenceChar}{${marker.length},}\\s*$`);
      while (i < lines.length && !closeRe.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1; // skip closing fence
      blocks.push({ kind: 'code', lang, code: codeLines.join('\n') });
      continue;
    }

    // 2. Horizontal rule
    if (HR_RE.test(line)) {
      blocks.push({ kind: 'hr' });
      i += 1;
      continue;
    }

    // 3. Heading (h1 - h4)
    const heading = line.match(HEADING_RE);
    if (heading) {
      const level = Math.min(4, Math.max(1, heading[1].length)) as 1 | 2 | 3 | 4;
      blocks.push({ kind: 'heading', level, text: heading[2] });
      i += 1;
      continue;
    }

    // 4. GFM Table
    const tableStart = isTableStart(lines, i);
    if (tableStart) {
      const { headers, aligns } = tableStart;
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        if (HR_RE.test(lines[i]) || HEADING_RE.test(lines[i]) || FENCE_OPEN_RE.test(lines[i])) {
          break;
        }
        const cells = splitTableCells(lines[i]);
        const normalizedRow = headers.map((_, colIdx) => cells[colIdx] ?? '');
        rows.push(normalizedRow);
        i += 1;
      }
      blocks.push({ kind: 'table', headers, aligns, rows });
      continue;
    }

    // 5. Blockquote
    if (BLOCKQUOTE_RE.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length) {
        const m = lines[i].match(BLOCKQUOTE_RE);
        if (!m) break;
        quoteLines.push(m[1]);
        i += 1;
      }
      blocks.push({ kind: 'blockquote', blocks: parseBlocks(quoteLines.join('\n')) });
      continue;
    }

    // 6. Bullet or numbered list
    if (UL_ITEM_RE.test(line) || OL_ITEM_RE.test(line)) {
      const parsed = parseList(lines, i);
      blocks.push(parsed.block);
      i = parsed.nextIdx;
      continue;
    }

    // 7. Paragraph (collect until blank line or block boundary)
    const paraLines: string[] = [line];
    i += 1;
    while (i < lines.length) {
      const next = lines[i];
      if (
        !next.trim() ||
        FENCE_OPEN_RE.test(next) ||
        HR_RE.test(next) ||
        HEADING_RE.test(next) ||
        BLOCKQUOTE_RE.test(next) ||
        UL_ITEM_RE.test(next) ||
        OL_ITEM_RE.test(next) ||
        isTableStart(lines, i) !== null
      ) {
        break;
      }
      paraLines.push(next);
      i += 1;
    }
    blocks.push({ kind: 'paragraph', lines: paraLines });
  }

  return blocks;
}

const GENERAL_ADVICE_TAG_RE = /[（(]\s*通用建议[，,、\s]*非项目实证\s*[）)]/g;

function renderTextWithAdviceTags(
  raw: string,
  ctx: InlineRenderContext,
  keyPrefix: string,
): ReactNode {
  if (ctx.citationStyle !== 'numeric' || !raw || !raw.includes('通用建议')) {
    return raw;
  }
  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  let seq = 0;
  for (const match of raw.matchAll(GENERAL_ADVICE_TAG_RE)) {
    const matchIdx = match.index ?? 0;
    if (matchIdx > lastIndex) {
      nodes.push(raw.slice(lastIndex, matchIdx));
    }
    seq += 1;
    nodes.push(
      <span
        key={`${keyPrefix}-adv-${seq}`}
        className="studio-md__advice-tag"
        title={tr('通用行业建议，非当前项目资料实证')}
      >
        {tr('通用建议')}
      </span>,
    );
    lastIndex = matchIdx + match[0].length;
  }
  if (nodes.length === 0) return raw;
  if (lastIndex < raw.length) {
    nodes.push(raw.slice(lastIndex));
  }
  return nodes;
}

function renderTextWithSourceChips(
  raw: string,
  ctx: InlineRenderContext,
  keyPrefix: string,
): ReactNode {
  if (!ctx.onClickSourceChip || !raw || (!raw.includes('[') && !raw.includes('【'))) {
    return renderTextWithAdviceTags(raw, ctx, keyPrefix);
  }

  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  let seq = 0;

  for (const match of raw.matchAll(WIKI_SOURCE_CHIP_RE)) {
    const matchIdx = match.index ?? 0;
    if (matchIdx > lastIndex) {
      nodes.push(renderTextWithAdviceTags(raw.slice(lastIndex, matchIdx), ctx, `${keyPrefix}-ap${seq}`));
    }
    const items = match[1]
      .split(/\s*[;；、]\s*/)
      .map((s) => s.trim())
      .filter(Boolean);
    for (const item of items) {
      seq += 1;
      nodes.push(
        <button
          key={`${keyPrefix}-src-${seq}`}
          type="button"
          className="studio-md__source-chip"
          title={tr('点击预览来源原文：{0}', item)}
          onClick={(e) => {
            e.stopPropagation();
            ctx.onClickSourceChip?.(item);
          }}
        >
          {formatShortSourceLabel(item)}
        </button>,
      );
    }
    lastIndex = matchIdx + match[0].length;
  }

  if (nodes.length === 0) return renderTextWithAdviceTags(raw, ctx, keyPrefix);
  if (lastIndex < raw.length) {
    nodes.push(renderTextWithAdviceTags(raw.slice(lastIndex), ctx, `${keyPrefix}-atail`));
  }
  return nodes;
}

function renderTextWithCitations(
  raw: string,
  ctx: InlineRenderContext,
  keyPrefix: string,
): ReactNode {
  if (!ctx.onClickCitation || !raw || !raw.includes('[')) {
    return renderTextWithSourceChips(raw, ctx, keyPrefix);
  }

  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  let seq = 0;

  for (const match of raw.matchAll(WIKI_CITATION_RE)) {
    const matchIdx = match.index ?? 0;
    if (matchIdx > lastIndex) {
      nodes.push(renderTextWithSourceChips(raw.slice(lastIndex, matchIdx), ctx, `${keyPrefix}-s${seq}`));
    }
    const prefix = match[1];
    const rawId = match[2].trim();
    const kind = WIKI_CITATION_KIND_MAP[prefix];
    const resolved = kind ? ctx.citationMap?.get(`${kind}:${rawId}`) : undefined;
    const displayLabel =
      resolved?.label ||
      (kind === 'page' ? WIKI_PAGE_FALLBACK_TITLES[rawId] : undefined) ||
      rawId;
    const shortLabel = displayLabel.length > 18 ? `${displayLabel.slice(0, 17)}…` : displayLabel;
    const title = resolved?.snippet
      ? `${tr('{0}：{1}', WIKI_CITATION_PREFIX[kind], displayLabel)}\n${resolved.snippet}`
      : tr('跳转到{0}：{1}', WIKI_CITATION_PREFIX[kind], displayLabel);
    seq += 1;
    if (ctx.citationStyle === 'numeric') {
      const num =
        ctx.citationIndexMap?.get(`${kind}:${rawId}`) ??
        ctx.citationIndexMap?.get(`${kind}:${displayLabel}`) ??
        seq;
      nodes.push(
        <button
          key={`${keyPrefix}-cit-${seq}`}
          type="button"
          className={`studio-md__cite-num studio-md__cite-num--${kind}`}
          title={tr('{0}\n（点击在右侧知识库定位原文）', title)}
          aria-label={`${WIKI_CITATION_PREFIX[kind]} ${displayLabel}`}
          onClick={(e) => {
            e.stopPropagation();
            ctx.onClickCitation?.({ kind, id: rawId, label: displayLabel });
          }}
        >
          {num}
        </button>,
      );
    } else {
      nodes.push(
        <button
          key={`${keyPrefix}-cit-${seq}`}
          type="button"
          className={`studio-md__cite-pill studio-md__cite-pill--${kind}`}
          title={title}
          onClick={(e) => {
            e.stopPropagation();
            ctx.onClickCitation?.({ kind, id: rawId, label: displayLabel });
          }}
        >
          <span className="studio-md__cite-tag">{WIKI_CITATION_PREFIX[kind]}</span>
          <span className="studio-md__cite-name">{shortLabel}</span>
        </button>,
      );
    }
    lastIndex = matchIdx + match[0].length;
  }

  if (nodes.length === 0) return renderTextWithSourceChips(raw, ctx, keyPrefix);
  if (lastIndex < raw.length) {
    nodes.push(renderTextWithSourceChips(raw.slice(lastIndex), ctx, `${keyPrefix}-stail`));
  }
  return nodes;
}

function renderTextWithSlideRefs(
  raw: string,
  ctx: InlineRenderContext,
  keyPrefix: string,
): ReactNode {
  if (!raw) return raw;
  if (!ctx.onJumpSlide) {
    return renderTextWithCitations(raw, ctx, keyPrefix);
  }

  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  let seq = 0;
  const refRe = ctx.isTemplateProject ? TEMPLATE_SLIDE_REF_RE : SLIDE_REF_RE;

  for (const match of raw.matchAll(refRe)) {
    const matchIdx = match.index ?? 0;
    if (matchIdx > lastIndex) {
      nodes.push(renderTextWithCitations(raw.slice(lastIndex, matchIdx), ctx, `${keyPrefix}-p${seq}`));
    }
    const label = match[0];
    const numStr = match[1] ?? match[2];
    const slideNumber = Number(numStr);
    const slideIdx = Math.max(0, slideNumber - 1);
    const padNum = String(slideNumber).padStart(2, '0');
    seq += 1;
    nodes.push(
      <button
        key={`${keyPrefix}-sr-${seq}`}
        type="button"
        className="studio-md__slide-pill"
        title={ctx.isTemplateProject ? tr('跳转到画布 L{0}', padNum) : tr('跳转到画布第 {0} 页', slideNumber)}
        onClick={(e) => {
          e.stopPropagation();
          ctx.onJumpSlide?.(slideIdx);
        }}
      >
        {label}
      </button>,
    );
    lastIndex = matchIdx + label.length;
  }

  if (nodes.length === 0) return renderTextWithCitations(raw, ctx, keyPrefix);
  if (lastIndex < raw.length) {
    nodes.push(renderTextWithCitations(raw.slice(lastIndex), ctx, `${keyPrefix}-tail`));
  }
  return nodes;
}

const MAX_INLINE_DEPTH = 6;
const INLINE_TOKEN_RE =
  /(`[^`\n]+`)|(\[([^\]\n]+)\]\((https?:\/\/[^\s)]+|mailto:[^\s)]+)\))|(\*\*\*([^*\n]+)\*\*\*)|(\*\*([^*\n]+)\*\*)|(~~([^~\n]+)~~)|((?<![A-Za-z0-9*])\*([^*\s][^*\n]*?)\*(?![A-Za-z0-9*]))/g;

function renderInline(
  text: string,
  ctx: InlineRenderContext,
  keyPrefix: string,
  depth = 0,
): ReactNode {
  if (!text) return null;
  if (depth >= MAX_INLINE_DEPTH) {
    return renderTextWithSlideRefs(text, ctx, `${keyPrefix}-cap`);
  }

  const out: ReactNode[] = [];
  let lastIdx = 0;
  let seq = 0;

  for (const m of text.matchAll(INLINE_TOKEN_RE)) {
    const matchIdx = m.index ?? 0;
    if (matchIdx > lastIdx) {
      out.push(renderTextWithSlideRefs(text.slice(lastIdx, matchIdx), ctx, `${keyPrefix}-t${seq}`));
    }
    seq += 1;
    const tokenKey = `${keyPrefix}-k${seq}`;

    if (m[1]) {
      // `inline code` — never auto-link slide or citation pills inside code spans
      out.push(
        <code key={tokenKey} className="studio-md__code">
          {m[1].slice(1, -1)}
        </code>,
      );
    } else if (m[2]) {
      // [label](url)
      const label = m[3];
      const href = m[4];
      out.push(
        <a
          key={tokenKey}
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          className="studio-md__link"
          onClick={(e) => {
            e.preventDefault();
            void api.openExternalUrl(href).catch(() => {});
          }}
        >
          {renderInline(label, { ...ctx, onJumpSlide: undefined, onClickCitation: undefined }, tokenKey, depth + 1)}
        </a>,
      );
    } else if (m[5]) {
      // ***bold italic***
      out.push(
        <strong key={tokenKey} className="studio-md__strong">
          <em>{renderInline(m[6], ctx, tokenKey, depth + 1)}</em>
        </strong>,
      );
    } else if (m[7]) {
      // **bold**
      out.push(
        <strong key={tokenKey} className="studio-md__strong">
          {renderInline(m[8], ctx, tokenKey, depth + 1)}
        </strong>,
      );
    } else if (m[9]) {
      // ~~strikethrough~~
      out.push(
        <del key={tokenKey} className="studio-md__del">
          {renderInline(m[10], ctx, tokenKey, depth + 1)}
        </del>,
      );
    } else if (m[11]) {
      // *italic*
      out.push(
        <em key={tokenKey} className="studio-md__em">
          {renderInline(m[12], ctx, tokenKey, depth + 1)}
        </em>,
      );
    }

    lastIdx = matchIdx + m[0].length;
  }

  if (out.length === 0) {
    return renderTextWithSlideRefs(text, ctx, `${keyPrefix}-plain`);
  }
  if (lastIdx < text.length) {
    out.push(renderTextWithSlideRefs(text.slice(lastIdx), ctx, `${keyPrefix}-tail`));
  }
  return out;
}

function renderMultilineInline(
  lines: string[],
  ctx: InlineRenderContext,
  keyPrefix: string,
): ReactNode {
  return lines.map((line, idx) => (
    <span key={`${keyPrefix}-ln-${idx}`}>
      {idx > 0 && <br />}
      {renderInline(line, ctx, `${keyPrefix}-l${idx}`, 0)}
    </span>
  ));
}

function ScrollableTable({
  headers,
  aligns,
  rows,
  ctx,
  keyPrefix,
}: {
  headers: string[];
  aligns: TableAlign[];
  rows: string[][];
  ctx: InlineRenderContext;
  keyPrefix: string;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [moreRight, setMoreRight] = useState(false);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    let rafId: number | null = null;
    const scheduleUpdate = () => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        const next = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
        setMoreRight((prev) => (prev === next ? prev : next));
      });
    };
    scheduleUpdate();
    el.addEventListener('scroll', scheduleUpdate, { passive: true });
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(scheduleUpdate);
    ro?.observe(el);
    if (el.firstElementChild) ro?.observe(el.firstElementChild);
    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      el.removeEventListener('scroll', scheduleUpdate);
      ro?.disconnect();
    };
  }, []);

  const headerLabels = useMemo(
    () =>
      headers.map((h) =>
        h
          .replace(/[*_`~]/g, '')
          .replace(GENERAL_ADVICE_TAG_RE, '')
          .replace(/\s+/g, ' ')
          .trim(),
      ),
    [headers],
  );

  return (
    <div className="studio-md__table-wrap">
      <div ref={scrollRef} className="studio-md__table-scroll">
        <table className="studio-md__table">
          <thead>
            <tr>
              {headers.map((h, colIdx) => (
                <th
                  key={`${keyPrefix}-th-${colIdx}`}
                  style={aligns[colIdx] ? { textAlign: aligns[colIdx] } : undefined}
                >
                  {renderInline(h, ctx, `${keyPrefix}-th-${colIdx}`, 0)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, rowIdx) => (
              <tr key={`${keyPrefix}-tr-${rowIdx}`}>
                {row.map((cell, colIdx) => (
                  <td
                    key={`${keyPrefix}-td-${rowIdx}-${colIdx}`}
                    data-label={headerLabels[colIdx] || undefined}
                    style={aligns[colIdx] ? { textAlign: aligns[colIdx] } : undefined}
                  >
                    {renderInline(cell, ctx, `${keyPrefix}-td-${rowIdx}-${colIdx}`, 0)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {moreRight && <span aria-hidden="true" className="studio-md__table-shadow" />}
    </div>
  );
}

function renderListBlock(
  block: ListBlock,
  ctx: InlineRenderContext,
  keyPrefix: string,
): ReactNode {
  const TagName = block.ordered ? 'ol' : 'ul';
  return (
    <TagName
      key={keyPrefix}
      className={block.ordered ? 'studio-md__ol' : 'studio-md__ul'}
      start={block.ordered && block.start !== 1 ? block.start : undefined}
    >
      {block.items.map((item, idx) => {
        const itemLines = item.content.split('\n');
        return (
          <li
            key={`${keyPrefix}-li-${idx}`}
            className={`studio-md__li ${typeof item.checked === 'boolean' ? 'is-task' : ''}`}
          >
            {typeof item.checked === 'boolean' && (
              <input
                type="checkbox"
                checked={item.checked}
                disabled
                readOnly
                tabIndex={-1}
                aria-label={item.checked ? tr('已完成项') : tr('未完成项')}
                className="studio-md__task-check"
              />
            )}
            {renderMultilineInline(itemLines, ctx, `${keyPrefix}-li-${idx}`)}
            {item.children && renderListBlock(item.children, ctx, `${keyPrefix}-sub-${idx}`)}
          </li>
        );
      })}
    </TagName>
  );
}

function renderBlocks(blocks: MdBlock[], ctx: InlineRenderContext, prefix: string): ReactNode[] {
  return blocks.map((block, idx) => {
    const key = `${prefix}-b${idx}`;
    switch (block.kind) {
      case 'heading': {
        const HeadingTag = `h${block.level}` as 'h1' | 'h2' | 'h3' | 'h4';
        return (
          <HeadingTag key={key} className={`studio-md__h studio-md__h${block.level}`}>
            {renderInline(block.text, ctx, key, 0)}
          </HeadingTag>
        );
      }
      case 'paragraph':
        return (
          <p key={key} className="studio-md__p">
            {renderMultilineInline(block.lines, ctx, key)}
          </p>
        );
      case 'code':
        return (
          <pre key={key} className="studio-md__pre" data-lang={block.lang || undefined}>
            <code>{block.code}</code>
          </pre>
        );
      case 'hr':
        return <hr key={key} className="studio-md__hr" />;
      case 'blockquote':
        return (
          <blockquote key={key} className="studio-md__quote">
            {renderBlocks(block.blocks, ctx, key)}
          </blockquote>
        );
      case 'list':
        return renderListBlock(block, ctx, key);
      case 'table':
        return (
          <ScrollableTable
            key={key}
            headers={block.headers}
            aligns={block.aligns}
            rows={block.rows}
            ctx={ctx}
            keyPrefix={key}
          />
        );
    }
  });
}

interface ChunkSplitMeta {
  chunks: string[];
  settledCount: number;
  tailStartOffset: number;
}

function splitLinesWithOffsets(src: string): Array<{ text: string; start: number; hasTerminator: boolean }> {
  const out: Array<{ text: string; start: number; hasTerminator: boolean }> = [];
  const len = src.length;
  let lineStart = 0;
  let i = 0;
  while (i < len) {
    const ch = src.charCodeAt(i);
    if (ch === 10 || ch === 13) {
      out.push({ text: src.slice(lineStart, i), start: lineStart, hasTerminator: true });
      if (ch === 13 && i + 1 < len && src.charCodeAt(i + 1) === 10) {
        i += 2;
      } else {
        i += 1;
      }
      lineStart = i;
    } else {
      i += 1;
    }
  }
  out.push({ text: src.slice(lineStart, len), start: lineStart, hasTerminator: false });
  return out;
}

function splitMarkdownChunksWithMeta(src: string): ChunkSplitMeta {
  const lines = splitLinesWithOffsets(src);
  const chunks: string[] = [];
  const chunkRawStarts: number[] = [];
  const chunkEndedInList: boolean[] = [];
  const chunkFirstLineTerminated: boolean[] = [];

  let current: string[] = [];
  let currentStart = 0;
  let currentFirstLineTerminated = false;
  let inFence = false;
  let fenceCloseRe: RegExp | null = null;
  let inList = false;

  const flush = () => {
    if (current.length > 0) {
      chunks.push(current.join('\n'));
      chunkRawStarts.push(currentStart);
      chunkEndedInList.push(inList);
      chunkFirstLineTerminated.push(currentFirstLineTerminated);
      current = [];
      currentFirstLineTerminated = false;
    }
    inList = false;
  };

  const pushLine = (entry: { text: string; start: number; hasTerminator: boolean }) => {
    if (current.length === 0) {
      currentStart = entry.start;
      currentFirstLineTerminated = entry.hasTerminator;
    }
    current.push(entry.text);
  };

  for (let i = 0; i < lines.length; i += 1) {
    const entry = lines[i];
    const line = entry.text;

    if (inFence) {
      pushLine(entry);
      if (fenceCloseRe && fenceCloseRe.test(line)) {
        inFence = false;
        fenceCloseRe = null;
      }
      continue;
    }

    if (!line.trim()) {
      if (current.length === 0) continue;
      if (inList) {
        let nextIdx = i + 1;
        while (nextIdx < lines.length && !lines[nextIdx].text.trim()) nextIdx += 1;
        if (nextIdx >= lines.length) {
          // Trailing blank line after an open list: wait until a non-list block follows
          pushLine(entry);
          continue;
        }
        const nextLine = lines[nextIdx].text;
        if (UL_ITEM_RE.test(nextLine) || OL_ITEM_RE.test(nextLine) || /^\s+/.test(nextLine)) {
          pushLine(entry);
          continue;
        }
      }
      flush();
      continue;
    }

    const fence = line.match(FENCE_OPEN_RE);
    if (fence) {
      const marker = fence[1];
      inFence = true;
      fenceCloseRe = new RegExp(`^ {0,3}${marker[0]}{${marker.length},}\\s*$`);
      inList = false;
      pushLine(entry);
      continue;
    }

    if (UL_ITEM_RE.test(line) || OL_ITEM_RE.test(line)) {
      inList = true;
    } else if (inList && !/^\s+/.test(line)) {
      inList = false;
    }

    pushLine(entry);
  }

  flush();

  if (chunks.length < 2) {
    return { chunks, settledCount: 0, tailStartOffset: 0 };
  }

  // Every chunk strictly before the active tail is immutable unless the chunk right before the
  // tail ended in a list AND the tail's first line is still incomplete (could become `- item`).
  let safeSettled = chunks.length - 1;
  if (chunkEndedInList[safeSettled - 1] && !chunkFirstLineTerminated[safeSettled]) {
    safeSettled -= 1;
  }
  if (safeSettled <= 0) {
    return { chunks, settledCount: 0, tailStartOffset: 0 };
  }
  return {
    chunks,
    settledCount: safeSettled,
    tailStartOffset: chunkRawStarts[safeSettled],
  };
}

/**
 * Splits a Markdown document into independent top-level chunks along safe blank-line boundaries
 * (never splitting inside fenced code blocks or multi-paragraph lists). Completed prefix chunks
 * retain identical string references across streaming deltas so React.memo skips re-parsing them.
 */
export function splitMarkdownChunks(src: string): string[] {
  return splitMarkdownChunksWithMeta(src).chunks;
}

export interface StreamingChunkCache {
  prevText: string;
  settledChunks: string[];
  tailStartOffset: number;
  chunks: string[];
}

/**
 * Incrementally splits streaming Markdown text into top-level chunks by scanning ONLY the active
 * tail when `text` appends onto `cache.prevText`. Guaranteed bit-for-bit identical to
 * `splitMarkdownChunks(text)` across all streaming prefixes and non-append edits.
 */
export function resolveStreamingMarkdownChunks(
  cache: StreamingChunkCache | null,
  text: string,
): StreamingChunkCache {
  if (!text) {
    if (cache && cache.prevText === '') return cache;
    return { prevText: '', settledChunks: [], tailStartOffset: 0, chunks: [] };
  }
  if (cache && cache.prevText === text) return cache;

  if (cache && cache.settledChunks.length > 0 && text.startsWith(cache.prevText)) {
    const tail = text.slice(cache.tailStartOffset);
    const tailMeta = splitMarkdownChunksWithMeta(tail);
    if (tailMeta.settledCount > 0) {
      const nextSettled = [
        ...cache.settledChunks,
        ...tailMeta.chunks.slice(0, tailMeta.settledCount),
      ];
      const remainingTail = tailMeta.chunks.slice(tailMeta.settledCount);
      return {
        prevText: text,
        settledChunks: nextSettled,
        tailStartOffset: cache.tailStartOffset + tailMeta.tailStartOffset,
        chunks: [...nextSettled, ...remainingTail],
      };
    }
    return {
      prevText: text,
      settledChunks: cache.settledChunks,
      tailStartOffset: cache.tailStartOffset,
      chunks: [...cache.settledChunks, ...tailMeta.chunks],
    };
  }

  const full = splitMarkdownChunksWithMeta(text);
  return {
    prevText: text,
    settledChunks: full.settledCount > 0 ? full.chunks.slice(0, full.settledCount) : [],
    tailStartOffset: full.tailStartOffset,
    chunks: full.chunks,
  };
}

const MarkdownChunk = memo(function MarkdownChunk({
  text,
  ctx,
  keyPrefix,
}: {
  text: string;
  ctx: InlineRenderContext;
  keyPrefix: string;
}) {
  const locale = useUiLocale();
  const blocks = useMemo(() => parseBlocks(text), [text]);
  const rendered = useMemo(
    () => (blocks.length > 0 ? renderBlocks(blocks, ctx, keyPrefix) : null),
    [locale, blocks, ctx, keyPrefix],
  );
  return <>{rendered}</>;
});

export interface BaseCitationLookups {
  citationMap: Map<string, ChatTextCitation> | undefined;
  baseIndexMap: Map<string, number> | undefined;
  nextNum: number;
}

export function buildBaseCitationLookups(citations?: ChatTextCitation[]): BaseCitationLookups {
  const map = new Map<string, ChatTextCitation>();
  const idxMap = new Map<string, number>();
  let nextNum = 1;
  if (citations && citations.length > 0) {
    for (const c of citations) {
      const num = nextNum;
      nextNum += 1;
      const id =
        c.kind === 'page'
          ? c.slug
          : c.kind === 'raw'
            ? c.sourceId
            : c.kind === 'qa'
              ? c.qaId
              : c.conflictId;
      if (id) {
        map.set(`${c.kind}:${id}`, c);
        if (!idxMap.has(`${c.kind}:${id}`)) idxMap.set(`${c.kind}:${id}`, num);
      }
      if (c.label) {
        map.set(`${c.kind}:${c.label}`, c);
        if (!idxMap.has(`${c.kind}:${c.label}`)) idxMap.set(`${c.kind}:${c.label}`, num);
      }
    }
  }
  return {
    citationMap: map.size > 0 ? map : undefined,
    baseIndexMap: idxMap.size > 0 ? idxMap : undefined,
    nextNum,
  };
}

export interface StreamingCitationIndexCache {
  base: BaseCitationLookups;
  style: 'pill' | 'numeric';
  prevText: string;
  indexMap: Map<string, number> | undefined;
  nextNum: number;
}

/**
 * Incrementally resolves `citationIndexMap` across streaming text deltas while preserving the
 * exact `Map` object identity whenever no new citation key appears. Never mutates an already
 * published `Map`, so React 18 Concurrent Mode / `React.memo(MarkdownChunk)` stay strictly pure.
 */
export function resolveStreamingCitationIndexMap(
  cache: StreamingCitationIndexCache | null,
  base: BaseCitationLookups,
  citationStyle: 'pill' | 'numeric',
  text: string,
): StreamingCitationIndexCache {
  if (citationStyle !== 'numeric') {
    if (cache && cache.base === base && cache.style === citationStyle) {
      return cache;
    }
    return {
      base,
      style: citationStyle,
      prevText: text,
      indexMap: base.baseIndexMap,
      nextNum: base.nextNum,
    };
  }

  const isAppend = Boolean(
    cache &&
      cache.base === base &&
      cache.style === citationStyle &&
      text.startsWith(cache.prevText),
  );

  if (isAppend && cache) {
    const prevLen = cache.prevText.length;
    if (text.length === prevLen) return cache;
    // Only scan the newly appended tail (backtracking to an unclosed `[` in case a citation token
    // straddled the previous chunk boundary).
    const lastOpen = cache.prevText.lastIndexOf('[');
    const hasUnclosedBracket = lastOpen >= 0 && cache.prevText.indexOf(']', lastOpen) === -1;
    const scanStart = hasUnclosedBracket ? lastOpen : prevLen;
    const slice = text.slice(scanStart);
    if (!slice.includes('[')) {
      return { ...cache, prevText: text };
    }
    let nextMap = cache.indexMap;
    let nextNum = cache.nextNum;
    let cloned = false;
    for (const m of slice.matchAll(WIKI_CITATION_RE)) {
      const kind = WIKI_CITATION_KIND_MAP[m[1]];
      const rawId = m[2].trim();
      if (!kind || !rawId) continue;
      const key = `${kind}:${rawId}`;
      if (!nextMap?.has(key)) {
        if (!cloned) {
          nextMap = new Map(nextMap);
          cloned = true;
        }
        nextMap!.set(key, nextNum);
        nextNum += 1;
      }
    }
    return {
      base,
      style: citationStyle,
      prevText: text,
      indexMap: nextMap,
      nextNum,
    };
  }

  // Fresh scan (initial render, citations prop change, or non-append edit)
  let nextMap: Map<string, number> | undefined = base.baseIndexMap;
  let nextNum = base.nextNum;
  let cloned = false;
  if (text && text.includes('[')) {
    for (const m of text.matchAll(WIKI_CITATION_RE)) {
      const kind = WIKI_CITATION_KIND_MAP[m[1]];
      const rawId = m[2].trim();
      if (!kind || !rawId) continue;
      const key = `${kind}:${rawId}`;
      if (!nextMap?.has(key)) {
        if (!cloned) {
          nextMap = new Map(nextMap);
          cloned = true;
        }
        nextMap!.set(key, nextNum);
        nextNum += 1;
      }
    }
  }

  // If the resulting entries are identical to the previous cache, preserve the prior Map reference.
  if (cache && cache.indexMap && nextMap && cache.indexMap.size === nextMap.size) {
    let same = true;
    for (const [k, v] of nextMap) {
      if (cache.indexMap.get(k) !== v) {
        same = false;
        break;
      }
    }
    if (same) {
      return { base, style: citationStyle, prevText: text, indexMap: cache.indexMap, nextNum };
    }
  }

  return {
    base,
    style: citationStyle,
    prevText: text,
    indexMap: nextMap && nextMap.size > 0 ? nextMap : undefined,
    nextNum,
  };
}

function citationsStructurallyEqual(
  a?: ChatTextCitation[],
  b?: ChatTextCitation[],
): boolean {
  if (a === b) return true;
  const aLen = a?.length ?? 0;
  const bLen = b?.length ?? 0;
  if (aLen === 0 && bLen === 0) return true;
  if (!a || !b || aLen !== bLen) return false;
  for (let i = 0; i < aLen; i += 1) {
    const x = a[i];
    const y = b[i];
    if (x === y) continue;
    if (
      x.kind !== y.kind ||
      x.label !== y.label ||
      x.slug !== y.slug ||
      x.sourceId !== y.sourceId ||
      x.qaId !== y.qaId ||
      x.conflictId !== y.conflictId ||
      x.snippet !== y.snippet
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Compact GFM Markdown renderer tailored for the ~340px Studio & Wiki panels.
 * Supports headings (h1-h4), bullet/ordered/task lists, blockquotes, fenced & inline code,
 * bold/italic/strikethrough, GFM tables with horizontal scroll shadow, interactive P01 / L01 / 第8页
 * slide-jump pills, inline Wiki citation pills ([脉络:...] / [资料:...] / [真题:...] / [冲突:...]),
 * and a blinking `#165DFF` `▍` streaming cursor.
 */
export const ChatText = memo(function ChatText({
  text,
  streaming = false,
  isTemplateProject = false,
  onJumpSlide,
  citations,
  citationStyle = 'pill',
  onClickCitation,
  onClickSourceChip,
}: ChatTextProps) {
  // Preserve `baseLookups` identity when upstream snapshots pass a cloned `citations` array
  // with identical entries, keeping `inlineCtx` stable so React.memo(MarkdownChunk) skips settled chunks.
  const baseLookupCacheRef = useRef<{
    citations?: ChatTextCitation[];
    lookups: BaseCitationLookups;
  } | null>(null);
  const baseLookups = useMemo(() => {
    const prev = baseLookupCacheRef.current;
    if (prev && citationsStructurallyEqual(prev.citations, citations)) {
      return prev.lookups;
    }
    const lookups = buildBaseCitationLookups(citations);
    baseLookupCacheRef.current = { citations, lookups };
    return lookups;
  }, [citations]);

  const streamIndexCacheRef = useRef<StreamingCitationIndexCache | null>(null);
  const resolvedIndexCache = useMemo(() => {
    const next = resolveStreamingCitationIndexMap(
      streamIndexCacheRef.current,
      baseLookups,
      citationStyle,
      text,
    );
    streamIndexCacheRef.current = next;
    return next;
  }, [baseLookups, citationStyle, text]);

  const citationMap = baseLookups.citationMap;
  const citationIndexMap = resolvedIndexCache.indexMap;

  const inlineCtx = useMemo<InlineRenderContext>(
    () => ({
      onJumpSlide,
      isTemplateProject,
      onClickCitation,
      onClickSourceChip,
      citationMap,
      citationIndexMap,
      citationStyle,
    }),
    [onJumpSlide, isTemplateProject, onClickCitation, onClickSourceChip, citationMap, citationIndexMap, citationStyle],
  );

  const chunkCacheRef = useRef<StreamingChunkCache | null>(null);
  const chunks = useMemo(() => {
    const next = resolveStreamingMarkdownChunks(chunkCacheRef.current, text);
    chunkCacheRef.current = next;
    return next.chunks;
  }, [text]);

  if (chunks.length === 0) {
    if (!streaming) return null;
    return (
      <div className="studio-md studio-md-streaming">
        <p className="studio-md__p" />
      </div>
    );
  }

  return (
    <div className={`studio-md ${streaming ? 'studio-md-streaming' : ''}`}>
      {chunks.map((chunk, idx) => (
        <MarkdownChunk key={idx} text={chunk} ctx={inlineCtx} keyPrefix={`md-${idx}`} />
      ))}
    </div>
  );
});
