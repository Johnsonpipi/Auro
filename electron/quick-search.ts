// Shared between the renderer and local wiki search. Treat full-width and ASCII
// characters alike, and match space-separated terms across title and context.
export interface HighlightSegment {
  text: string;
  hit: boolean;
}

export function searchTerms(input: string): string[] {
  return input.normalize('NFKC').trim().toLowerCase().split(/\s+/).filter(Boolean);
}

export function searchScore(terms: string[], title: string, context = ''): number {
  if (!terms.length) return 0;
  const joined = terms.join(' ');
  const name = title.normalize('NFKC').toLowerCase();
  if (name === joined) return 5;
  if (name.startsWith(joined)) return 4;
  if (terms.every((term) => name.includes(term))) return 3;
  const extra = context.normalize('NFKC').toLowerCase();
  if (!terms.every((term) => name.includes(term) || extra.includes(term))) return 0;
  return terms.some((term) => name.includes(term)) ? 2 : 1;
}

function normalizeWithCharMap(text: string): { chars: string[]; norm: string; normToChar: number[] } {
  const chars = Array.from(text);
  const normToChar: number[] = [];
  let norm = '';
  for (let i = 0; i < chars.length; i++) {
    const piece = chars[i].normalize('NFKC').toLowerCase();
    for (let k = 0; k < piece.length; k++) normToChar.push(i);
    norm += piece;
  }
  return { chars, norm, normToChar };
}

/**
 * Splits `text` into matched and unmatched segments using NFKC-normalized,
 * case-insensitive matching so full-width and ASCII queries highlight cleanly.
 */
export function highlightSegments(text: string, terms: string[]): HighlightSegment[] {
  if (!text) return [];
  const cleanTerms = terms.filter(Boolean);
  if (!cleanTerms.length) return [{ text, hit: false }];

  const { chars, norm, normToChar } = normalizeWithCharMap(text);
  const hits = new Uint8Array(chars.length);
  let matchedAny = false;

  for (const term of cleanTerms) {
    let from = 0;
    while (from < norm.length) {
      const idx = norm.indexOf(term, from);
      if (idx < 0) break;
      const startChar = normToChar[idx];
      const endChar = normToChar[Math.min(normToChar.length - 1, idx + term.length - 1)];
      for (let c = startChar; c <= endChar; c++) hits[c] = 1;
      matchedAny = true;
      from = idx + term.length;
    }
  }

  if (!matchedAny) return [{ text, hit: false }];

  const segments: HighlightSegment[] = [];
  let curHit = hits[0] === 1;
  let buf = chars[0];
  for (let i = 1; i < chars.length; i++) {
    const isHit = hits[i] === 1;
    if (isHit === curHit) {
      buf += chars[i];
    } else {
      segments.push({ text: buf, hit: curHit });
      curHit = isHit;
      buf = chars[i];
    }
  }
  segments.push({ text: buf, hit: curHit });
  return segments;
}

/**
 * Produces a clean plain-text excerpt centered around the first matching NFKC term.
 */
export function cleanSnippet(raw: string, terms: string[], maxChars = 96): string {
  const plain = raw
    .replace(/```[^\n]*\n?/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, '')
    .replace(/^[ \t]*>[ \t]?/gm, '')
    .replace(/^[ \t]*(?:[-*+]|\d+\.)[ \t]+/gm, '')
    .replace(/(\*\*|__|~~|`)/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!plain) return '';
  const { chars, norm, normToChar } = normalizeWithCharMap(plain);

  let matchChar = -1;
  for (const term of terms) {
    if (!term) continue;
    const idx = norm.indexOf(term);
    if (idx >= 0) {
      const charIdx = normToChar[idx];
      if (matchChar < 0 || charIdx < matchChar) matchChar = charIdx;
    }
  }

  const start = matchChar > 20 ? matchChar - 18 : 0;
  const end = Math.min(chars.length, start + maxChars);
  const body = chars.slice(start, end).join('').trim();
  const prefix = start > 0 ? '…' : '';
  const suffix = end < chars.length ? '…' : '';
  return `${prefix}${body}${suffix}`;
}
