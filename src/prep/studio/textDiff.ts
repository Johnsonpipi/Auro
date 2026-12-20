import { diffArrays } from 'diff';

export type DiffOp = 'equal' | 'delete' | 'insert';
export type DiffSegment = { text: string; op: DiffOp };
export const MAX_INLINE_DIFF_CHARS = 900;

// Keep ASCII labels and decimal percentages together. Match other Unicode
// code points individually so a Chinese edit can highlight one character.
export function tokenize(value: string): string[] {
  return value.match(/[A-Za-z0-9_.%×+⁰¹²³⁴⁵⁶⁷⁸⁹°/-]+|./gsu) ?? [];
}

export function diffText(before: string, after: string): DiffSegment[] {
  if (before === after) return before.length ? [{ text: before, op: 'equal' }] : [];
  const replacement: DiffSegment[] = [];
  if (before) replacement.push({ text: before, op: 'delete' });
  if (after) replacement.push({ text: after, op: 'insert' });
  // Avoid expensive comparisons of entire revisions in the renderer.
  if (replacement.length < 2 || before.length + after.length > 32_000) return replacement;
  const edits = diffArrays(tokenize(before), tokenize(after), { maxEditLength: 600 });
  if (!edits) return replacement;
  return edits.map(({ added, removed, value }) => ({
    text: value.join(''),
    op: added ? 'insert' : removed ? 'delete' : 'equal',
  }));
}

export function isInlineDiffReadable(spans: DiffSegment[], before?: string): boolean {
  const lengths: Record<DiffOp, number> = { equal: 0, insert: 0, delete: 0 };
  for (const { text, op } of spans) lengths[op] += text.length;
  const source = before?.length ?? (lengths.equal + lengths.delete);
  const target = lengths.equal + lengths.insert;
  if (source + target > MAX_INLINE_DIFF_CHARS) return false;
  return source ? lengths.equal >= source * 0.4 : target <= 360;
}
