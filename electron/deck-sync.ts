// Bringing prepared cards up to a presentation that has been edited since: which slide is which after pages were
// added, removed, moved or reworded, so cards, times and rehearsals follow their slide instead of its old number.
// Pure functions with no Electron imports, so the prep window uses them too.

import { tr } from './i18n';
import { pageRuns } from './pace';
import type { DeckDrift, DeckSlide, DeckTiming, SlideSource } from './types';

export type SlideChange = 'same' | 'text' | 'look' | 'added';

export interface SlideMatch {
  index: number; // as the file numbers it now
  from: number | null; // the number it had; null for a new slide
  change: SlideChange; // text: words or notes differ. look: only a picture or chart does
  hid: boolean; // hidden ↔ shown
}

export interface SyncPlan {
  rows: SlideMatch[];
  removed: number[]; // old numbers with no slide any more
  to: Record<number, number>; // old number → new, for every slide that is still there
}

const ALIKE = 0.5; // reworded slides this alike are still the same slide
const MIN_COMPARE = 4; // too little text to say anything by likeness

const words = (s: SlideSource) => `${s.title}\n${s.text}\n${s.notes}`;
// A deck read before pictures were fingerprinted has none; then the picture can't count either way.
const sameLook = (a: SlideSource, b: SlideSource) => a.media === undefined || b.media === undefined || a.media === b.media;
const sameWords = (a: SlideSource, b: SlideSource) => words(a) === words(b);
const identical = (a: SlideSource, b: SlideSource) => sameWords(a, b) && sameLook(a, b);

// Pairs every slide of the file with the slide it was, by the surest sign first.
export function matchSlides(before: SlideSource[], after: SlideSource[]): SyncPlan {
  const from = new Map<number, number>();
  const taken = new Set<number>();
  const pair = (n: SlideSource, o: SlideSource) => {
    from.set(n.index, o.index);
    taken.add(o.index);
  };
  const oldLeft = () => before.filter((s) => !taken.has(s.index));
  const newLeft = () => after.filter((s) => !from.has(s.index));

  // 1. PowerPoint's own id, which a slide keeps through edits and moves. Another tool may hand the ids out afresh,
  //    so they only count while most of the slides they pair still read the same.
  const bySid = new Map(before.filter((s) => s.sid !== undefined).map((s) => [s.sid, s]));
  const ids = after.flatMap((n) => {
    const o = n.sid === undefined ? undefined : bySid.get(n.sid);
    return o ? [[n, o] as const] : [];
  });
  if (ids.length > 0 && ids.filter(([n, o]) => sameWords(n, o)).length * 2 >= ids.length) {
    for (const [n, o] of ids) {
      if (!taken.has(o.index)) pair(n, o);
    }
  }

  // 2. Unchanged and still in order; the order is what tells two picture-only slides apart.
  for (const [o, n] of inOrder(oldLeft(), newLeft(), identical)) pair(n, o);
  // 3. Unchanged but moved: the nearest one that reads the same.
  for (const n of newLeft()) {
    const o = nearest(oldLeft().filter((s) => identical(s, n)), n.index);
    if (o) pair(n, o);
  }
  // 4. The same words around a new picture.
  for (const [o, n] of inOrder(oldLeft(), newLeft(), sameWords)) pair(n, o);
  // 5. Reworded: the most alike of what is left.
  for (const n of newLeft()) {
    const scored = oldLeft()
      .map((o) => ({ o, score: likeness(o, n) }))
      .filter((c) => c.score >= ALIKE)
      .sort((a, b) => b.score - a.score || Math.abs(a.o.index - n.index) - Math.abs(b.o.index - n.index));
    if (scored[0]) pair(n, scored[0].o);
  }
  // 6. Rewritten where it stood: one slide gone and one new between the same two neighbours.
  for (const n of newLeft()) {
    const at = after.indexOf(n);
    const prev = at === 0 ? 0 : from.get(after[at - 1].index);
    const next = at === after.length - 1 ? Infinity : from.get(after[at + 1].index);
    if (prev === undefined || next === undefined || prev >= next) continue;
    const between = oldLeft().filter((o) => o.index > prev && o.index < next);
    if (between.length === 1) pair(n, between[0]);
  }

  const rows = after.map((n): SlideMatch => {
    const o = before.find((s) => s.index === from.get(n.index));
    if (!o) return { index: n.index, from: null, change: 'added', hid: false };
    return { index: n.index, from: o.index, change: !sameWords(o, n) ? 'text' : !sameLook(o, n) ? 'look' : 'same', hid: o.hidden !== n.hidden };
  });
  return {
    rows,
    removed: oldLeft().map((s) => s.index),
    to: Object.fromEntries(rows.filter((r) => r.from !== null).map((r) => [r.from, r.index])),
  };
}

// What the plan comes to, for telling the user before anything is done; null when the cards already match the file.
export function driftOf(plan: SyncPlan, before: (SlideSource & { edited?: boolean })[]): DeckDrift | null {
  const old = (index: number | null) => before.find((s) => s.index === index);
  const touched = plan.rows.filter((r) => r.change === 'text' || r.change === 'look');
  const byHand = touched.filter((r) => old(r.from)?.edited).map((r) => r.index);
  const pick = (change: SlideChange) => plan.rows.filter((r) => r.change === change && !byHand.includes(r.index)).map((r) => r.index);
  const drift: DeckDrift = {
    changed: pick('text'),
    pictures: pick('look'),
    added: pick('added'),
    removed: plan.removed,
    moved: plan.rows.filter((r) => r.from !== null && r.from !== r.index).length,
    hidden: plan.rows.filter((r) => r.hid).map((r) => r.index),
    byHand,
    seams: seams(plan, before),
  };
  const any = drift.changed.length + drift.pictures.length + drift.added.length + drift.removed.length + drift.moved + drift.hidden.length + byHand.length;
  return any > 0 ? drift : null;
}

// What changed, in a line: 「改了 P3、P7，新增 P12，删了 1 页，5 页换了页码」.
export function driftText(drift: DeckDrift): string {
  const parts = [
    drift.changed.length ? tr('改了 {0}', pageRuns(drift.changed)) : '',
    drift.pictures.length ? tr('{0} 换了图', pageRuns(drift.pictures)) : '',
    drift.added.length ? tr('新增 {0}', pageRuns(drift.added)) : '',
    drift.removed.length ? tr('删了 {0} 页', drift.removed.length) : '',
    drift.moved ? tr('{0} 页换了页码', drift.moved) : '',
    drift.hidden.length ? tr('{0} 隐藏或取消了隐藏', pageRuns(drift.hidden)) : '',
    drift.byHand.length && !drift.changed.length && !drift.pictures.length ? tr('改了 {0}', pageRuns(drift.byHand)) : '',
  ];
  return parts.filter(Boolean).join(tr('，'));
}

// What a sync did, once it is done.
export function syncedText(drift: DeckDrift, written: number): string {
  const parts = [
    written ? tr('重新生成了 {0} 页', written) : '',
    drift.removed.length ? tr('删掉 {0} 页的提词卡', drift.removed.length) : '',
    drift.moved ? tr('{0} 页的提词卡、时间和排练记录跟着换了页码', drift.moved) : '',
    drift.byHand.length ? tr('{0} 的提词卡是手改的，没有动', pageRuns(drift.byHand)) : '',
  ];
  return tr('已同步：{0}', parts.filter(Boolean).join(tr('，')) || tr('提词卡不用改'));
}

// The slides that get new cards: new ones, and changed ones whose cards weren't edited by hand.
export function slidesToRedo(drift: DeckDrift, withPictures: boolean): number[] {
  return [...drift.added, ...drift.changed, ...(withPictures ? drift.pictures : [])].sort((a, b) => a - b);
}

// Slides that keep their cards but are now followed by a different slide: what they say to lead into the next page
// may no longer fit.
function seams(plan: SyncPlan, before: SlideSource[]): number[] {
  const out: number[] = [];
  plan.rows.forEach((row, at) => {
    if (row.from === null || row.change === 'text') return;
    const wasNext = before[before.findIndex((s) => s.index === row.from) + 1]?.index ?? null;
    const isNext = plan.rows[at + 1]?.from ?? null;
    const last = at === plan.rows.length - 1;
    if (last ? wasNext !== null : isNext !== wasNext) out.push(row.index);
  });
  return out;
}

let deckSlideIdSeq = 0;

// Generates a stable per-slide id for external decks (pure JS, no Electron/Node crypto imports).
// Prefers PowerPoint's own `sid` when present and unused so ids stay deterministic across reloads.
export function makeDeckSlideId(slide?: Pick<SlideSource, 'sid'>, used?: ReadonlySet<string>): string {
  if (typeof slide?.sid === 'number' && Number.isFinite(slide.sid) && slide.sid > 0) {
    const base = `ds-sid-${Math.round(slide.sid)}`;
    if (!used?.has(base)) return base;
  }
  for (let attempt = 0; attempt < 16; attempt++) {
    deckSlideIdSeq = (deckSlideIdSeq + 1) % 1_000_000;
    const candidate = `ds-${Date.now().toString(36)}-${deckSlideIdSeq.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    if (!used?.has(candidate)) return candidate;
  }
  return `ds-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

// Lazily ensures every slide in a deck has a unique, non-empty stable `id`.
export function ensureDeckSlideIds(slides: DeckSlide[]): boolean {
  const used = new Set<string>();
  let changed = false;
  for (const s of slides) {
    const existing = typeof s.id === 'string' ? s.id.trim() : '';
    if (existing && !used.has(existing)) {
      if (s.id !== existing) s.id = existing;
      used.add(existing);
    } else {
      const next = makeDeckSlideId(s, used);
      s.id = next;
      used.add(next);
      changed = true;
    }
  }
  return changed;
}

// The slides as the file has them now, each with the stable id, cards, edits and keep-or-skip advice of the slide it was.
export function carrySlides(before: DeckSlide[], after: SlideSource[], plan: SyncPlan): DeckSlide[] {
  const used = new Set<string>();
  return after.map((source, at): DeckSlide => {
    const old = before.find((s) => s.index === plan.rows[at].from);
    const oldId = typeof old?.id === 'string' ? old.id.trim() : '';
    const carriedId = oldId && !used.has(oldId) ? oldId : makeDeckSlideId(source, used);
    used.add(carriedId);
    return {
      ...source,
      id: carriedId,
      status: old?.cards ? 'done' : 'pending',
      cards: old?.cards,
      edited: old?.cards ? old.edited : undefined,
      trim: old?.trim,
    };
  });
}

// The plan with every slide's time and rehearsal seconds under its new number; slides that are gone drop out.
// Splitting again over the new slides is the caller's (makeTiming keeps what was set by hand).
export function carryTiming(timing: DeckTiming, to: Record<number, number>): DeckTiming {
  const carry = <T>(by: Record<number, T>) => Object.fromEntries(Object.entries(by).flatMap(([index, value]) => (to[Number(index)] ? [[to[Number(index)], value]] : [])));
  return { ...timing, slides: carry(timing.slides), ...(timing.learned ? { learned: { at: timing.learned.at, secs: carry(timing.learned.secs) } } : {}) };
}

// Whether any slide that is still there has a new number, or one is gone: only then do old records need renumbering.
export function renumbers(plan: SyncPlan): boolean {
  return plan.removed.length > 0 || plan.rows.some((r) => r.from !== null && r.from !== r.index);
}

// The longest run of pairs that keeps both lists in order.
function inOrder<T>(a: T[], b: T[], same: (x: T, y: T) => boolean): [T, T][] {
  const len = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) len[i][j] = same(a[i], b[j]) ? len[i + 1][j + 1] + 1 : Math.max(len[i + 1][j], len[i][j + 1]);
  const pairs: [T, T][] = [];
  for (let i = 0, j = 0; i < a.length && j < b.length; ) {
    if (same(a[i], b[j])) pairs.push([a[i++], b[j++]]);
    else if (len[i + 1][j] >= len[i][j + 1]) i++;
    else j++;
  }
  return pairs;
}

function nearest(slides: SlideSource[], index: number): SlideSource | undefined {
  return [...slides].sort((a, b) => Math.abs(a.index - index) - Math.abs(b.index - index))[0];
}

// How alike two slides read, 0–1, by the pairs of characters they share.
function likeness(a: SlideSource, b: SlideSource): number {
  const grams = (s: SlideSource) => {
    const text = `${s.title}${s.text}`.replace(/\s+/g, '');
    const counts = new Map<string, number>();
    for (let i = 0; i < text.length - 1; i++) counts.set(text.slice(i, i + 2), (counts.get(text.slice(i, i + 2)) ?? 0) + 1);
    return { counts, size: Math.max(0, text.length - 1) };
  };
  const x = grams(a);
  const y = grams(b);
  if (x.size < MIN_COMPARE || y.size < MIN_COMPARE) return 0;
  let shared = 0;
  for (const [gram, n] of x.counts) shared += Math.min(n, y.counts.get(gram) ?? 0);
  return (2 * shared) / (x.size + y.size);
}
