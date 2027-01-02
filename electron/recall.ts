// Finds the passages of a long document that speak to a question, from the words they share. Chinese has no spaces, so
// the words are pairs of characters; a misheard character only costs the two pairs it is in.

export interface Passage {
  source: string;
  text: string;
  locator?: string;
  heading?: string;
}

export interface PassageIndex {
  passages: Passage[];
  counts: Map<string, number>[]; // per passage
  lengths: number[];
}

export interface LocatedPassageChunk {
  text: string;
  locator?: string;
  heading?: string;
}

const PASSAGE_CHARS = 500;
const K1 = 1.2;
const B = 0.75;
const DEFAULT_RRF_K = 60;

// Gently downweight high-frequency filler terms so domain terminology dominates BM25 scoring
// while still allowing graceful degradation if a query consists only of common words.
const FILLER_ZH_BIGRAMS = new Set([
  '我们', '你们', '他们', '她们', '它们',
  '可以', '需要', '进行', '通过', '相关', '目前', '已经',
  '这个', '那个', '这些', '那些', '以及', '或者', '并且',
  '因为', '所以', '如果', '但是', '然而', '同时', '此外',
  '对于', '关于', '作为', '根据', '按照', '针对', '基于',
  '能够', '应该', '应当', '没有', '不是', '就是', '还是',
  '非常', '比较', '一般', '主要', '基本', '具体', '一定',
]);

const FILLER_EN_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from',
  'are', 'was', 'were', 'will', 'can', 'have', 'has', 'not',
]);

function termWeight(word: string): number {
  if (FILLER_ZH_BIGRAMS.has(word) || FILLER_EN_WORDS.has(word)) return 0.15;
  return 1;
}

// Whole paragraphs where they fit: a passage should read on its own.
export function splitPassages(text: string, size = PASSAGE_CHARS): string[] {
  const passages: string[] = [];
  let current = '';
  const flush = () => {
    if (current.trim()) passages.push(current.trim());
    current = '';
  };
  for (const paragraph of text.split(/\n+/)) {
    for (const piece of sentences(paragraph, size)) {
      if (current.length + piece.length > size) flush();
      current += current ? `\n${piece}` : piece;
    }
  }
  flush();
  return passages;
}

function sentences(paragraph: string, size: number): string[] {
  if (paragraph.length <= size) return [paragraph];
  const pieces: string[] = [];
  let current = '';
  for (const sentence of paragraph.match(/[^。！？；.!?;]+[。！？；.!?;]*/g) ?? [paragraph]) {
    for (let at = 0; at < sentence.length; at += size) {
      const part = sentence.slice(at, at + size);
      if (current.length + part.length > size) {
        pieces.push(current);
        current = '';
      }
      current += part;
    }
  }
  if (current) pieces.push(current);
  return pieces;
}

const PAGE_MARKER_RE = /^\[P(\d+)\](?:\s+(.*))?$/i;
const SHEET_HEADER_RE = /^(?:#{1,6}\s+)?\[Sheet:\s*([^\]]+)\]\s*$/i;
const MD_HEADING_RE = /^(#{1,6})\s+(.+?)\s*$/;
const TABLE_SEP_RE = /^\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?$/;

function isTableSepLine(line: string): boolean {
  const t = line.trim();
  return t.includes('|') && TABLE_SEP_RE.test(t);
}

function isTableRowLine(line: string): boolean {
  const t = line.trim();
  if (!t || !t.includes('|')) return false;
  if (t.startsWith('|') && t.endsWith('|') && t.length >= 3) return true;
  // Pipe-delimited table line with at least two cells
  return (t.match(/\|/g)?.length ?? 0) >= 2;
}

function formatContextPrefix(sourceLabel?: string, locator?: string, heading?: string): string {
  const parts: string[] = [];
  const src = sourceLabel?.trim();
  const loc = locator?.trim();
  const head = heading?.trim();
  if (src) parts.push(src);
  if (loc) parts.push(loc);
  if (head && head !== loc && !(loc && loc.toLowerCase().includes(head.toLowerCase()))) {
    parts.push(head);
  }
  return parts.length > 0 ? `[${parts.join(' · ')}]` : '';
}

function buildLocatedChunk(
  body: string,
  sourceLabel?: string,
  locator?: string,
  heading?: string,
): LocatedPassageChunk {
  const cleanBody = body.trim();
  const prefix = formatContextPrefix(sourceLabel, locator, heading);
  const text = prefix && !cleanBody.startsWith(prefix) ? `${prefix}\n${cleanBody}` : cleanBody;
  return {
    text,
    ...(locator ? { locator } : {}),
    ...(heading ? { heading } : {}),
  };
}

/**
 * Structure-aware passage splitter that preserves `[P12]` PDF page markers,
 * `## [Sheet: ...]` Excel sheet headers, Markdown headings (`#`/`##`/`###`), and
 * Markdown tables, attaching `locator` + `heading` metadata and a compact context
 * prefix so BM25 retrieval retains document provenance across every chunk.
 */
export function splitPassagesWithLocators(
  text: string,
  opts?: { size?: number; sourceLabel?: string },
): LocatedPassageChunk[] {
  const normalized = text.replace(/\r\n?/g, '\n');
  if (!normalized.trim()) return [];

  const size = Math.max(120, Math.floor(opts?.size ?? PASSAGE_CHARS));
  const sourceLabel = opts?.sourceLabel?.trim() || undefined;
  const maxIntactTableChars = Math.max(size * 2, 1600);
  const splitTableChunkChars = Math.max(Math.floor(size * 1.6), 1000);

  const lines = normalized.split('\n');
  const results: LocatedPassageChunk[] = [];

  let activePage: string | undefined;
  let activeSheet: string | undefined;
  let activeHeading: string | undefined;

  let buf = '';
  let bufLocator: string | undefined;
  let bufHeading: string | undefined;

  const currentLocator = () => activeSheet ?? activePage ?? activeHeading;

  const flushBuf = () => {
    if (buf.trim()) {
      results.push(buildLocatedChunk(buf, sourceLabel, bufLocator, bufHeading));
    }
    buf = '';
    bufLocator = undefined;
    bufHeading = undefined;
  };

  const appendParagraph = (paragraph: string) => {
    const trimmed = paragraph.trim();
    if (!trimmed) return;
    const loc = currentLocator();
    const head = activeHeading;
    if (buf && (bufLocator !== loc || bufHeading !== head)) {
      flushBuf();
    }
    for (const piece of sentences(trimmed, size)) {
      if (buf && buf.length + piece.length + 1 > size) {
        flushBuf();
      }
      if (!buf) {
        bufLocator = loc;
        bufHeading = head;
      }
      buf = buf ? `${buf}\n${piece}` : piece;
    }
  };

  const emitTable = (tableLines: string[]) => {
    const loc = currentLocator();
    const head = activeHeading;
    const joined = tableLines.join('\n').trim();
    if (!joined) return;

    // Keep table intact with a small leading heading/intro buffer if they fit cleanly together
    if (buf && bufLocator === loc && bufHeading === head && buf.length + joined.length + 1 <= maxIntactTableChars) {
      buf = `${buf}\n${joined}`;
      flushBuf();
      return;
    }

    flushBuf();
    if (joined.length <= maxIntactTableChars) {
      results.push(buildLocatedChunk(joined, sourceLabel, loc, head));
      return;
    }

    // Large table: split on whole rows while repeating header + separator row so every chunk stays readable
    const hasHeaderSep = tableLines.length >= 2 && isTableSepLine(tableLines[1]);
    const headerBlock = hasHeaderSep ? `${tableLines[0]}\n${tableLines[1]}` : '';
    const dataRows = hasHeaderSep ? tableLines.slice(2) : tableLines;

    let chunkRows: string[] = [];
    let chunkLen = headerBlock.length;
    const flushTableChunk = () => {
      if (chunkRows.length === 0) return;
      const body = headerBlock ? `${headerBlock}\n${chunkRows.join('\n')}` : chunkRows.join('\n');
      results.push(buildLocatedChunk(body, sourceLabel, loc, head));
      chunkRows = [];
      chunkLen = headerBlock.length;
    };

    for (const row of dataRows) {
      if (chunkRows.length > 0 && chunkLen + row.length + 1 > splitTableChunkChars) {
        flushTableChunk();
      }
      chunkRows.push(row);
      chunkLen += row.length + 1;
    }
    flushTableChunk();
  };

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    // 1. Excel sheet header: `## [Sheet: 报价表]` or `[Sheet: 报价表]`
    const sheetMatch = SHEET_HEADER_RE.exec(trimmed);
    if (sheetMatch && sheetMatch[1]?.trim()) {
      flushBuf();
      const sheetName = sheetMatch[1].trim();
      activeSheet = `Sheet: ${sheetName}`;
      activePage = undefined;
      activeHeading = sheetName;
      continue;
    }

    // 2. PDF page marker: `[P12]` or `[P12] inline text`
    const pageMatch = PAGE_MARKER_RE.exec(trimmed);
    if (pageMatch && pageMatch[1]) {
      flushBuf();
      activePage = `P${pageMatch[1]}`;
      activeSheet = undefined;
      const inlineRest = pageMatch[2]?.trim();
      if (inlineRest) {
        appendParagraph(inlineRest);
      }
      continue;
    }

    // 3. Markdown heading: `#` / `##` / `###` ...
    const headingMatch = MD_HEADING_RE.exec(trimmed);
    if (headingMatch && headingMatch[2]?.trim()) {
      flushBuf();
      activeHeading = headingMatch[2].trim();
      // Keep the heading as the opening line of the upcoming section buffer (avoid orphan heading-only chunks)
      bufLocator = currentLocator();
      bufHeading = activeHeading;
      buf = trimmed;
      continue;
    }

    // 4. Markdown table block (detect header + separator OR contiguous `|...|` rows)
    const nextTrimmed = i + 1 < lines.length ? lines[i + 1].trim() : '';
    const startsTable =
      isTableRowLine(trimmed) && (isTableSepLine(nextTrimmed) || (trimmed.startsWith('|') && trimmed.endsWith('|')));
    if (startsTable) {
      const tableLines: string[] = [trimmed];
      let j = i + 1;
      while (j < lines.length) {
        const cand = lines[j].trim();
        if (!cand || !isTableRowLine(cand)) break;
        tableLines.push(cand);
        j += 1;
      }
      if (tableLines.length >= 2) {
        emitTable(tableLines);
        i = j - 1;
        continue;
      }
    }

    // 5. Regular paragraph line
    appendParagraph(trimmed);
  }

  flushBuf();
  return results;
}

function words(text: string): string[] {
  const found: string[] = [];
  for (const run of text.toLowerCase().match(/[\p{Script=Han}]+|[a-z0-9.%]+/gu) ?? []) {
    if (!/\p{Script=Han}/u.test(run)) found.push(run);
    else if (run.length === 1) found.push(run);
    else for (let i = 0; i < run.length - 1; i++) found.push(run.slice(i, i + 2));
  }
  return found;
}

export function indexPassages(passages: Passage[]): PassageIndex {
  const counts = passages.map((p) => {
    const count = new Map<string, number>();
    for (const word of words(p.text)) count.set(word, (count.get(word) ?? 0) + 1);
    return count;
  });
  return { passages, counts, lengths: counts.map((c) => [...c.values()].reduce((sum, n) => sum + n, 0)) };
}

export function mergeIndexes(indexes: PassageIndex[]): PassageIndex {
  return {
    passages: indexes.flatMap((i) => i.passages),
    counts: indexes.flatMap((i) => i.counts),
    lengths: indexes.flatMap((i) => i.lengths),
  };
}

export interface ScoredPassage {
  passage: Passage;
  score: number;
}

function rankBm25Indices(index: PassageIndex, query: string, limit: number): Array<{ i: number; score: number }> {
  const { passages, counts, lengths } = index;
  if (!passages.length || limit <= 0) return [];
  const queryTerms = [...new Set(words(query))];
  if (!queryTerms.length) return [];
  const average = lengths.reduce((sum, n) => sum + n, 0) / passages.length || 1;
  const scores = new Array<number>(passages.length).fill(0);
  for (const word of queryTerms) {
    const having = counts.reduce((n, c) => n + (c.has(word) ? 1 : 0), 0);
    if (!having) continue;
    const rarity = Math.log(1 + (passages.length - having + 0.5) / (having + 0.5)) * termWeight(word);
    counts.forEach((count, i) => {
      const n = count.get(word);
      if (n) scores[i] += (rarity * n * (K1 + 1)) / (n + K1 * (1 - B + (B * lengths[i]) / average));
    });
  }
  return scores
    .map((score, i) => ({ score, i }))
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

// BM25: a word counts for more when few passages have it, and less each time it repeats.
export function topPassagesScored(index: PassageIndex, query: string, top: number): ScoredPassage[] {
  return rankBm25Indices(index, query, top).map((s) => ({
    passage: index.passages[s.i],
    score: Number(s.score.toFixed(3)),
  }));
}

export function topPassages(index: PassageIndex, query: string, top: number): Passage[] {
  return topPassagesScored(index, query, top).map((s) => s.passage);
}

/**
 * Multi-query BM25 retrieval fused via Reciprocal Rank Fusion (RRF, default k = 60).
 * Deduplicates non-empty queries so callers can pass synonym / decomposed queries in one call.
 */
export function topPassagesMultiQuery(
  index: PassageIndex,
  queries: string[],
  top: number,
  opts?: { rrfK?: number },
): ScoredPassage[] {
  if (!index.passages.length || top <= 0 || !Array.isArray(queries) || queries.length === 0) {
    return [];
  }
  const seenQ = new Set<string>();
  const uniqueQueries: string[] = [];
  for (const raw of queries) {
    if (typeof raw !== 'string') continue;
    const norm = raw.replace(/\s+/g, ' ').trim();
    if (!norm) continue;
    const key = norm.toLowerCase();
    if (seenQ.has(key)) continue;
    seenQ.add(key);
    uniqueQueries.push(norm);
  }
  if (uniqueQueries.length === 0) return [];

  const rrfK = typeof opts?.rrfK === 'number' && Number.isFinite(opts.rrfK) && opts.rrfK > 0
    ? opts.rrfK
    : DEFAULT_RRF_K;
  const candidateDepth = Math.min(index.passages.length, Math.max(top * 4, 30));

  const rrfScores = new Map<number, number>();
  const bestBm25 = new Map<number, number>();

  for (const q of uniqueQueries) {
    const ranked = rankBm25Indices(index, q, candidateDepth);
    ranked.forEach((entry, rankIdx) => {
      const rank = rankIdx + 1;
      rrfScores.set(entry.i, (rrfScores.get(entry.i) ?? 0) + 1 / (rrfK + rank));
      const prevBest = bestBm25.get(entry.i) ?? 0;
      if (entry.score > prevBest) bestBm25.set(entry.i, entry.score);
    });
  }

  return [...rrfScores.entries()]
    .sort((a, b) => {
      if (b[1] !== a[1]) return b[1] - a[1];
      return (bestBm25.get(b[0]) ?? 0) - (bestBm25.get(a[0]) ?? 0);
    })
    .slice(0, top)
    .map(([i, score]) => ({
      passage: index.passages[i],
      score: Number(score.toFixed(6)),
    }));
}
