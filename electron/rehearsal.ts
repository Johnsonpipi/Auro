// Looking back at a rehearsal: which slides ran long, what the split would be if it followed how the talk really
// went, and what keeps going wrong across runs. Pure functions with no Electron imports, so the prep window uses them too.

import { scriptLength, SPEECH_RATES } from './pace';
import type { DeckSlide, DeckTiming, Rehearsal, Renumbering } from './types';

const BARELY_SEC = 3; // less than this on a slide is turning past it
const LEARN_MIN_SEC = 5; // and less than this says nothing about how long it takes
const RECENT_RUNS = 5;
const RATE_MIN_SEC = 60; // a measured speaking rate needs this much talk
const RATE_MIN_CHARS = 300; // and this much script

// A record as the slides are numbered now: every renumbering since the run is applied in turn, and slides that were
// removed drop out of the rows (the totals still count the time spent on them).
export function renumbered<T extends Rehearsal>(record: T, moves: Renumbering[] | undefined): T {
  const later = (moves ?? []).filter((m) => m.at > record.startedAt);
  if (!later.length) return record;
  const slides = record.slides
    .flatMap((row) => {
      let index: number | undefined = row.index;
      for (const move of later) index = index === undefined ? undefined : move.to[index];
      return index === undefined ? [] : [{ ...row, index }];
    })
    .sort((a, b) => a.index - b.index);
  return { ...record, slides };
}

// over / under: clearly off the slide's time. skipped: turned past. unreached: the run stopped before it.
export type RowTone = 'over' | 'under' | 'ok' | 'skipped' | 'unreached';

export interface ReviewRow {
  index: number;
  plannedSec: number;
  actualSec: number;
  diffSec: number; // positive: longer than planned
  visits: number;
  tone: RowTone;
}

export interface Review {
  complete: boolean; // reached the last slide with time in the plan
  reached: number; // the furthest slide shown; 0 when none
  overSec: number; // the whole talk against its length; positive: over
  rows: ReviewRow[];
  over: number;
  under: number;
  skipped: number;
}

// A quarter off, at least 15 s: the same line the live panel draws.
const slack = (plannedSec: number) => Math.max(15, plannedSec * 0.25);

export function reviewOf(r: Rehearsal): Review {
  const lastPlanned = Math.max(0, ...r.slides.filter((s) => s.plannedSec > 0).map((s) => s.index));
  const reached = Math.max(0, ...r.slides.filter((s) => s.visits > 0).map((s) => s.index));
  const rows = [...r.slides]
    .sort((a, b) => a.index - b.index)
    .map((s): ReviewRow => {
      const diffSec = s.actualSec - s.plannedSec;
      const tone: RowTone =
        s.index > reached ? 'unreached' : s.actualSec < BARELY_SEC ? 'skipped' : s.plannedSec <= 0 ? 'ok' : diffSec > slack(s.plannedSec) ? 'over' : diffSec < -slack(s.plannedSec) ? 'under' : 'ok';
      return { ...s, diffSec, tone };
    });
  const count = (tone: RowTone) => rows.filter((row) => row.tone === tone).length;
  return { complete: lastPlanned > 0 && reached >= lastPlanned, reached, overSec: r.talkElapsedSec - r.talkSec, rows, over: count('over'), under: count('under'), skipped: count('skipped') };
}

// The seconds to split the time by, for every slide in the plan: what the slide took in the rehearsal, or its time
// now where the rehearsal turned past it.
export function learnedFrom(r: Rehearsal, timing: DeckTiming): Record<number, number> {
  const took = new Map(r.slides.map((s) => [s.index, s.actualSec]));
  const secs: Record<number, number> = {};
  for (const [index, plan] of Object.entries(timing.slides)) {
    const actual = took.get(Number(index)) ?? 0;
    secs[Number(index)] = actual >= LEARN_MIN_SEC ? actual : plan.budgetSec;
  }
  return secs;
}

export interface Habit {
  index: number;
  times: number; // runs it ran long in
  of: number; // out of the recent runs that reached it
  avgOverSec: number; // over its time, on those runs
}

// Slides that ran long in at least two of the last few runs, and in more than half of those that reached them.
export function habits(runs: Rehearsal[]): Habit[] {
  const recent = [...runs].sort((a, b) => b.startedAt - a.startedAt).slice(0, RECENT_RUNS);
  const seen = new Map<number, { of: number; over: number[] }>();
  for (const run of recent) {
    for (const row of reviewOf(run).rows) {
      if (row.plannedSec <= 0 || row.tone === 'unreached' || row.tone === 'skipped') continue;
      const entry = seen.get(row.index) ?? { of: 0, over: [] };
      entry.of++;
      if (row.tone === 'over') entry.over.push(row.diffSec);
      seen.set(row.index, entry);
    }
  }
  return [...seen]
    .filter(([, e]) => e.over.length >= 2 && e.over.length * 2 > e.of)
    .map(([index, e]) => ({ index, times: e.over.length, of: e.of, avgOverSec: e.over.reduce((a, b) => a + b, 0) / e.over.length }))
    .sort((a, b) => b.avgOverSec - a.avgOverSec || a.index - b.index);
}

export interface MeasuredRate {
  charsPerMin: number; // of script got through a minute, pauses and asides included
  nearest: number; // the setting closest to it
}

// How fast the scripts really went by: the characters of the scripts on the slides that were talked over, against the
// time those slides took. The scripts are today's, so a run from before a rewrite reads a little off.
export function measuredRate(r: Rehearsal, slides: Pick<DeckSlide, 'index' | 'cards'>[]): MeasuredRate | null {
  let chars = 0;
  let sec = 0;
  for (const row of r.slides) {
    const script = slides.find((s) => s.index === row.index)?.cards?.verbatim.script ?? '';
    if (row.actualSec < LEARN_MIN_SEC || !script.trim()) continue;
    chars += scriptLength(script);
    sec += row.actualSec;
  }
  if (sec < RATE_MIN_SEC || chars < RATE_MIN_CHARS) return null;
  const charsPerMin = Math.round((chars / sec) * 60);
  // Scripts are written a little under the setting (see scriptTarget), so the setting that fits is a little above.
  const fits = charsPerMin / 0.95;
  const nearest = SPEECH_RATES.reduce((a, b) => (Math.abs(b - fits) < Math.abs(a - fits) ? b : a));
  return { charsPerMin, nearest };
}

// The file name of a run's record, and its id: 20261106-163223.
export function rehearsalId(startedAt: number): string {
  const d = new Date(startedAt);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

export const isRehearsalId = (id: unknown): id is string => typeof id === 'string' && /^\d{8}-\d{6}$/.test(id);

// What was read from a record file is a run: an empty or cut-off file is not.
export function isRehearsal(value: unknown): value is Rehearsal {
  const r = value as Rehearsal | null;
  return Boolean(r && typeof r.startedAt === 'number' && typeof r.talkSec === 'number' && typeof r.talkElapsedSec === 'number' && Array.isArray(r.slides));
}
