// Finds the passages of a long document that speak to a question, from the words they share. Chinese has no spaces, so
// the words are pairs of characters; a misheard character only costs the two pairs it is in.

export interface Passage {
  source: string;
  text: string;
}

export interface PassageIndex {
  passages: Passage[];
  counts: Map<string, number>[]; // per passage
  lengths: number[];
}

const PASSAGE_CHARS = 500;
const K1 = 1.2;
const B = 0.75;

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

// BM25: a word counts for more when few passages have it, and less each time it repeats.
export function topPassagesScored(index: PassageIndex, query: string, top: number): ScoredPassage[] {
  const { passages, counts, lengths } = index;
  if (!passages.length || top <= 0) return [];
  const average = lengths.reduce((sum, n) => sum + n, 0) / passages.length || 1;
  const scores = new Array<number>(passages.length).fill(0);
  for (const word of new Set(words(query))) {
    const having = counts.reduce((n, c) => n + (c.has(word) ? 1 : 0), 0);
    if (!having) continue;
    const rarity = Math.log(1 + (passages.length - having + 0.5) / (having + 0.5));
    counts.forEach((count, i) => {
      const n = count.get(word);
      if (n) scores[i] += (rarity * n * (K1 + 1)) / (n + K1 * (1 - B + (B * lengths[i]) / average));
    });
  }
  return scores
    .map((score, i) => ({ score, i }))
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, top)
    .map((s) => ({ passage: passages[s.i], score: Number(s.score.toFixed(3)) }));
}

export function topPassages(index: PassageIndex, query: string, top: number): Passage[] {
  return topPassagesScored(index, query, top).map((s) => s.passage);
}
