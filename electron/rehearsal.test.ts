// Run with `npm test`. Looking back at rehearsals, and splitting the time the way one went.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeTiming, plannedTotal, withBudget, withLearned } from './pace';
import { habits, isRehearsal, isRehearsalId, learnedFrom, measuredRate, rehearsalId, reviewOf } from './rehearsal';
import type { Rehearsal, SlideSource } from './types';

const slide = (index: number, chars: number, extra: Partial<SlideSource> = {}): SlideSource => ({ index, hidden: false, title: `P${index}`, text: '内容'.repeat(chars / 2), notes: '', ...extra });
const SLIDES: SlideSource[] = [slide(1, 400), slide(2, 400), slide(3, 400), slide(4, 400)];

// [planned, actual] for P1, P2, …; a slide that was never shown has no visit.
function run(pairs: [number, number][], startedAt = 1_000_000, talkSec = 600): Rehearsal {
  const slides = pairs.map(([plannedSec, actualSec], i) => ({ index: i + 1, plannedSec, actualSec, visits: actualSec > 0 ? 1 : 0 }));
  return { startedAt, deckName: 'demo.pptx', talkSec, qaSec: 0, talkElapsedSec: slides.reduce((n, s) => n + s.actualSec, 0), qaElapsedSec: 0, slides };
}

test('review: long, short, turned past, and on time', () => {
  const r = reviewOf(run([[60, 100], [120, 80], [60, 2], [60, 70]]));
  assert.deepEqual(
    r.rows.map((row) => row.tone),
    ['over', 'under', 'skipped', 'ok'],
  );
  assert.ok(r.complete);
  assert.equal(r.reached, 4);
  assert.equal(r.overSec, 252 - 600);
  assert.deepEqual([r.over, r.under, r.skipped], [1, 1, 1]);
});

test('review: a few seconds over a short slide is still on time', () => {
  // 15 s planned, 28 s taken: inside the 15-second allowance.
  assert.equal(reviewOf(run([[15, 28], [60, 60]])).rows[0].tone, 'ok');
  assert.equal(reviewOf(run([[15, 31], [60, 60]])).rows[0].tone, 'over');
});

test('review: a run that stopped early is not complete, and the rest is unreached', () => {
  const r = reviewOf(run([[60, 95], [60, 0], [60, 0]]));
  assert.equal(r.complete, false);
  assert.equal(r.reached, 1);
  assert.deepEqual(
    r.rows.map((row) => row.tone),
    ['over', 'unreached', 'unreached'],
  );
  assert.equal(r.skipped, 0);
});

test('review: a hidden slide shown anyway does not move where the plan ends', () => {
  // P4 has no time in the plan; reaching P3 is reaching the end.
  assert.ok(reviewOf(run([[60, 60], [60, 60], [60, 60], [0, 0]])).complete);
});

test('splitting by a rehearsal: the slides share the same total in the proportions they took', () => {
  const timing = makeTiming(SLIDES, 600, 0);
  const total = plannedTotal(timing);
  const record = run(Object.values(timing.slides).map((p, i) => [p.budgetSec, [300, 100, 100, 100][i]] as [number, number]));
  const next = withLearned(timing, SLIDES, { at: record.startedAt, secs: learnedFrom(record, timing) });
  assert.equal(plannedTotal(next), total, 'the total does not move');
  assert.ok(Math.abs(next.slides[1].budgetSec - total / 2) <= 5, `P1 took half the talk: ${next.slides[1].budgetSec}`);
  assert.equal(next.slides[2].budgetSec, next.slides[3].budgetSec);
  assert.equal(next.learned?.at, record.startedAt);
});

test('splitting by a rehearsal: a slide turned past keeps the time it had', () => {
  const timing = makeTiming(SLIDES, 600, 0);
  const before = timing.slides[3].budgetSec;
  const secs = learnedFrom(run([[before, before], [before, before], [before, 1], [before, before]]), timing);
  assert.equal(secs[3], before);
  assert.equal(withLearned(timing, SLIDES, { at: 1, secs }).slides[3].budgetSec, before);
});

test('splitting by a rehearsal: slides set by hand stay, and the split survives a new length and a nudge', () => {
  const locked = withBudget(makeTiming(SLIDES, 600, 0), SLIDES, 4, 200);
  const record = run([[100, 200], [100, 100], [100, 100], [200, 30]]);
  const learned = withLearned(locked, SLIDES, { at: 1, secs: learnedFrom(record, locked) });
  assert.deepEqual(learned.slides[4], { budgetSec: 200, locked: true });
  assert.ok(learned.slides[1].budgetSec > learned.slides[2].budgetSec * 1.8);

  // Twice the length: P1 is still about twice P2.
  const longer = makeTiming(SLIDES, 1200, 0, learned);
  assert.ok(longer.learned);
  assert.ok(longer.slides[1].budgetSec > longer.slides[2].budgetSec * 1.8);
  // Nudging one slide leaves the others in the rehearsal's proportions.
  const nudged = withBudget(learned, SLIDES, 3, 60);
  assert.ok(nudged.slides[1].budgetSec > nudged.slides[2].budgetSec * 1.8);
  // A fresh split, or handing it back, goes by content again: equal slides, one of them taking the rounding.
  assert.equal(makeTiming(SLIDES, 600, 0, learned, false).learned, undefined);
  const back = withLearned(learned, SLIDES, null);
  assert.equal(back.learned, undefined);
  assert.ok(Math.abs(back.slides[1].budgetSec - back.slides[2].budgetSec) <= 5);
  assert.deepEqual(back.slides[4], { budgetSec: 200, locked: true });
});

test('splitting by a rehearsal: a slide added since takes the average', () => {
  const timing = makeTiming(SLIDES, 600, 0);
  const learned = withLearned(timing, SLIDES, { at: 1, secs: { 1: 200, 2: 100, 3: 100 } });
  assert.ok(Math.abs(learned.slides[4].budgetSec - plannedTotal(learned) * (400 / 3 / (400 + 400 / 3))) <= 5);
});

test('habits: long in most of the recent runs that reached the slide', () => {
  const runs = [
    run([[60, 100], [60, 60], [60, 90]], 3),
    run([[60, 110], [60, 60], [60, 60]], 2),
    run([[60, 60], [60, 100], [60, 0]], 1), // stopped at P2
  ];
  const found = habits(runs);
  assert.deepEqual(
    found.map((h) => h.index),
    [1],
  );
  assert.deepEqual([found[0].times, found[0].of, found[0].avgOverSec], [2, 3, 45]);
  assert.deepEqual(habits(runs.slice(0, 1)), [], 'one run is not a habit');
});

test('habits: only the last five runs count', () => {
  const old = [1, 2].map((at) => run([[60, 120], [60, 60]], at));
  const recent = [3, 4, 5, 6, 7].map((at) => run([[60, 60], [60, 60]], at));
  assert.deepEqual(habits([...old, ...recent]), []);
});

test('measured rate: script characters over the time the slides took', () => {
  const cards = (chars: number) => ({ guidance: { headline: '', flow: [], keyFacts: [], transition: '' }, verbatim: { script: '字'.repeat(chars) } });
  const slides = [1, 2, 3].map((index) => ({ index, cards: cards(300) })) as Parameters<typeof measuredRate>[1];
  // 600 characters in 180 s; P3 was turned past and does not count.
  const rate = measuredRate(run([[75, 90], [75, 90], [75, 2]]), slides);
  assert.deepEqual(rate, { charsPerMin: 200, nearest: 200 });
  assert.equal(measuredRate(run([[75, 30], [75, 0], [75, 0]]), slides), null, 'too little to go by');
});

test('record names and what counts as a record', () => {
  const id = rehearsalId(new Date(2026, 10, 6, 16, 32, 23).getTime());
  assert.equal(id, '20261106-163223');
  assert.ok(isRehearsalId(id));
  assert.ok(!isRehearsalId('../deck'));
  assert.ok(isRehearsal(run([[60, 60]])));
  assert.ok(!isRehearsal(null));
  assert.ok(!isRehearsal({ startedAt: 1 }));
});
