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
  /** Inverted posting lists: term -> interleaved [docIdx, tf, docIdx, tf, ...] in ascending docIdx order. */
  postings: Map<string, number[]>;
  lengths: number[];
  /** Cached average passage token length (`totalTokens / passages.length || 1`). */
  avgDocLen: number;
  /**
   * Lazily materialized per-passage term frequency maps for legacy callers (e.g. `asset-search.ts`).
   * Not allocated unless accessed.
   */
  counts: Map<string, number>[];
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
    if (!/\p{Script=Han}/u.test(run)) {
      const clean = run.replace(/^\.+|\.+$/g, '');
      if (clean) found.push(clean);
    } else if (run.length === 1) {
      found.push(run);
    } else {
      for (let i = 0; i < run.length - 1; i++) found.push(run.slice(i, i + 2));
    }
  }
  return found;
}

interface SourceIndexStats {
  count: number;
  totalLen: number;
  totalChars: number;
}

const sourceStatsCache = new WeakMap<PassageIndex, Map<string, SourceIndexStats>>();
const legacyPostingsCache = new WeakMap<PassageIndex, { postings: Map<string, number[]>; avgDocLen: number }>();

function createPassageIndex(
  passages: Passage[],
  postings: Map<string, number[]>,
  lengths: number[],
  totalLen: number,
): PassageIndex {
  const avgDocLen = passages.length > 0 ? totalLen / passages.length || 1 : 1;
  let materializedCounts: Map<string, number>[] | null = null;
  return {
    passages,
    postings,
    lengths,
    avgDocLen,
    get counts(): Map<string, number>[] {
      if (!materializedCounts) {
        materializedCounts = Array.from({ length: passages.length }, () => new Map<string, number>());
        for (const [term, list] of postings) {
          for (let k = 0; k < list.length; k += 2) {
            materializedCounts[list[k]].set(term, list[k + 1]);
          }
        }
      }
      return materializedCounts;
    },
    set counts(val: Map<string, number>[]) {
      materializedCounts = val;
    },
  };
}

function resolvePostingsAndAvg(index: PassageIndex): { postings: Map<string, number[]>; avgDocLen: number } {
  if (index.postings instanceof Map && typeof index.avgDocLen === 'number') {
    return { postings: index.postings, avgDocLen: index.avgDocLen };
  }
  const cached = legacyPostingsCache.get(index);
  if (cached) return cached;
  const postings = new Map<string, number[]>();
  const { counts, lengths, passages } = index;
  let totalLen = 0;
  for (let i = 0; i < passages.length; i++) {
    totalLen += lengths[i] ?? 0;
    const count = counts?.[i];
    if (!count) continue;
    for (const [word, tf] of count) {
      let list = postings.get(word);
      if (!list) {
        list = [];
        postings.set(word, list);
      }
      list.push(i, tf);
    }
  }
  const avgDocLen = passages.length > 0 ? totalLen / passages.length || 1 : 1;
  const built = { postings, avgDocLen };
  legacyPostingsCache.set(index, built);
  return built;
}

function getSourceStatsMap(index: PassageIndex): Map<string, SourceIndexStats> {
  let stats = sourceStatsCache.get(index);
  if (stats) return stats;
  stats = new Map<string, SourceIndexStats>();
  const { passages, lengths } = index;
  for (let i = 0; i < passages.length; i++) {
    const src = passages[i].source;
    const len = lengths[i] ?? 0;
    const chars = passages[i].text.length;
    const entry = stats.get(src);
    if (entry) {
      entry.count += 1;
      entry.totalLen += len;
      entry.totalChars += chars;
    } else {
      stats.set(src, { count: 1, totalLen: len, totalChars: chars });
    }
  }
  sourceStatsCache.set(index, stats);
  return stats;
}

export function indexPassages(passages: Passage[]): PassageIndex {
  const postings = new Map<string, number[]>();
  const lengths = new Array<number>(passages.length);
  const docCounts = new Map<string, number>();
  let totalLen = 0;

  for (let i = 0; i < passages.length; i++) {
    docCounts.clear();
    const tokens = words(passages[i].text);
    const len = tokens.length;
    lengths[i] = len;
    totalLen += len;
    for (let t = 0; t < len; t++) {
      const w = tokens[t];
      docCounts.set(w, (docCounts.get(w) ?? 0) + 1);
    }
    for (const [w, tf] of docCounts) {
      let list = postings.get(w);
      if (!list) {
        list = [];
        postings.set(w, list);
      }
      list.push(i, tf);
    }
  }

  return createPassageIndex(passages, postings, lengths, totalLen);
}

export function mergeIndexes(indexes: PassageIndex[]): PassageIndex {
  if (indexes.length === 0) {
    return createPassageIndex([], new Map(), [], 0);
  }
  let totalDocs = 0;
  for (let idx = 0; idx < indexes.length; idx++) {
    totalDocs += indexes[idx].passages.length;
  }
  const passages = new Array<Passage>(totalDocs);
  const lengths = new Array<number>(totalDocs);
  const postings = new Map<string, number[]>();
  let offset = 0;
  let totalLen = 0;

  for (let idx = 0; idx < indexes.length; idx++) {
    const cur = indexes[idx];
    const n = cur.passages.length;
    for (let i = 0; i < n; i++) {
      passages[offset + i] = cur.passages[i];
      const len = cur.lengths[i] ?? 0;
      lengths[offset + i] = len;
      totalLen += len;
    }
    const { postings: curPostings } = resolvePostingsAndAvg(cur);
    for (const [term, list] of curPostings) {
      let merged = postings.get(term);
      if (!merged) {
        merged = [];
        postings.set(term, merged);
      }
      for (let k = 0; k < list.length; k += 2) {
        merged.push(list[k] + offset, list[k + 1]);
      }
    }
    offset += n;
  }

  return createPassageIndex(passages, postings, lengths, totalLen);
}

export interface ScoredPassage {
  passage: Passage;
  score: number;
}

function rankBm25Indices(index: PassageIndex, query: string, limit: number): Array<{ i: number; score: number }> {
  const { passages, lengths } = index;
  const numDocs = passages.length;
  if (!numDocs || limit <= 0) return [];
  const queryTerms = [...new Set(words(query))];
  if (!queryTerms.length) return [];

  const { postings, avgDocLen } = resolvePostingsAndAvg(index);
  const average = avgDocLen || 1;
  const scores = new Map<number, number>();

  for (let t = 0; t < queryTerms.length; t++) {
    const word = queryTerms[t];
    const list = postings.get(word);
    if (!list || list.length === 0) continue;
    const having = list.length >> 1;
    const rarity = Math.log(1 + (numDocs - having + 0.5) / (having + 0.5)) * termWeight(word);
    for (let k = 0; k < list.length; k += 2) {
      const i = list[k];
      const n = list[k + 1];
      const delta = (rarity * n * (K1 + 1)) / (n + K1 * (1 - B + (B * lengths[i]) / average));
      const prev = scores.get(i);
      scores.set(i, prev !== undefined ? prev + delta : delta);
    }
  }

  if (scores.size === 0) return [];
  const ranked: Array<{ i: number; score: number }> = [];
  for (const [i, score] of scores) {
    if (score > 0) ranked.push({ score, i });
  }
  ranked.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.i - b.i));
  return ranked.length > limit ? ranked.slice(0, limit) : ranked;
}

/** Check whether `index` contains any passages belonging to `source`. */
export function hasPassagesForSource(index: PassageIndex, source: string): boolean {
  const st = getSourceStatsMap(index).get(source);
  return Boolean(st && st.count > 0);
}

/** Total character length across all passages belonging to `source` inside `index`. */
export function sourcePassagesTotalChars(index: PassageIndex, source: string): number {
  return getSourceStatsMap(index).get(source)?.totalChars ?? 0;
}

/**
 * BM25 search scoped strictly to passages with `passage.source === source`, reusing `index.postings`
 * directly without building a throwaway `PassageIndex`.
 */
export function topPassagesScoredForSource(
  index: PassageIndex,
  source: string,
  query: string,
  top: number,
): ScoredPassage[] {
  if (!index.passages.length || top <= 0) return [];
  const stats = getSourceStatsMap(index).get(source);
  if (!stats || stats.count === 0) return [];
  const queryTerms = [...new Set(words(query))];
  if (!queryTerms.length) return [];

  const { passages, lengths } = index;
  const { postings } = resolvePostingsAndAvg(index);
  const numDocs = stats.count;
  const average = stats.totalLen / numDocs || 1;
  const scores = new Map<number, number>();
  const matchedPairs: number[] = [];

  for (let t = 0; t < queryTerms.length; t++) {
    const word = queryTerms[t];
    const list = postings.get(word);
    if (!list || list.length === 0) continue;
    matchedPairs.length = 0;
    for (let k = 0; k < list.length; k += 2) {
      const docIdx = list[k];
      if (passages[docIdx].source === source) {
        matchedPairs.push(docIdx, list[k + 1]);
      }
    }
    const having = matchedPairs.length >> 1;
    if (!having) continue;
    const rarity = Math.log(1 + (numDocs - having + 0.5) / (having + 0.5)) * termWeight(word);
    for (let k = 0; k < matchedPairs.length; k += 2) {
      const i = matchedPairs[k];
      const n = matchedPairs[k + 1];
      const delta = (rarity * n * (K1 + 1)) / (n + K1 * (1 - B + (B * lengths[i]) / average));
      const prev = scores.get(i);
      scores.set(i, prev !== undefined ? prev + delta : delta);
    }
  }

  if (scores.size === 0) return [];
  const ranked: Array<{ i: number; score: number }> = [];
  for (const [i, score] of scores) {
    if (score > 0) ranked.push({ score, i });
  }
  ranked.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.i - b.i));
  return ranked.slice(0, top).map((s) => ({
    passage: passages[s.i],
    score: Number(s.score.toFixed(3)),
  }));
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
