// Run with `npm test`. Telling which slide is which after the presentation was edited, and carrying things across.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { carrySlides, carryTiming, driftOf, matchSlides, renumbers, slidesToRedo } from './deck-sync';
import { makeTiming, plannedTotal, withBudget } from './pace';
import { renumbered } from './rehearsal';
import type { DeckSlide, Rehearsal, Renumbering, SlideSource } from './types';

const TOPICS = ['项目背景与现状', '用户访谈里听到的三个问题', '方案总览：一个入口三条链路', '技术架构和数据流向', '上线计划与里程碑', '投入产出测算', '风险与应对措施', '需要各位支持的事项'];

// A deck as PowerPoint saved it: every slide has its own id and its pictures' fingerprint.
const deck = (n = TOPICS.length): SlideSource[] =>
  TOPICS.slice(0, n).map((title, i) => ({ index: i + 1, hidden: false, title, text: `${title}的要点：第一条说明，第二条说明，第三条说明。`, notes: '', sid: 256 + i, media: `a${i}` }));
// The same slides numbered afresh, as a file reads after pages were added, removed or moved.
const file = (slides: SlideSource[]): SlideSource[] => slides.map((s, i) => ({ ...s, index: i + 1 }));
// What was stored before slide ids and picture fingerprints were read.
const legacy = (slides: SlideSource[]): SlideSource[] => slides.map(({ sid: _sid, media: _media, ...s }) => s);
const added = (title: string, sid = 900): SlideSource => ({ index: 0, hidden: false, title, text: `${title}：这是后来补的一页，讲补充材料。`, notes: '', sid, media: 'new' });
const from = (before: SlideSource[], after: SlideSource[]) => matchSlides(before, after).rows.map((r) => r.from);

test('nothing changed: no drift, every slide where it was', () => {
  const plan = matchSlides(deck(), deck());
  assert.equal(driftOf(plan, deck()), null);
  assert.equal(renumbers(plan), false);
  assert.deepEqual(plan.to, { 1: 1, 2: 2, 3: 3, 4: 4, 5: 5, 6: 6, 7: 7, 8: 8 });
});

test('a slide added in the middle: the ones after it keep their cards under new numbers', () => {
  const before = deck(5);
  const after = file([before[0], before[1], added('补充：竞品对比'), before[2], before[3], before[4]]);
  const plan = matchSlides(before, after);
  assert.deepEqual(plan.rows.map((r) => r.from), [1, 2, null, 3, 4, 5]);
  assert.deepEqual(plan.to, { 1: 1, 2: 2, 3: 4, 4: 5, 5: 6 });
  const drift = driftOf(plan, before)!;
  assert.deepEqual([drift.added, drift.changed, drift.removed, drift.moved], [[3], [], [], 3]);
  assert.deepEqual(drift.seams, [2]); // P2 used to lead into what is now P4
  assert.deepEqual(slidesToRedo(drift, true), [3]);
  assert.ok(renumbers(plan));
});

test('a slide removed: reported by its old number', () => {
  const before = deck(5);
  const after = file([before[0], before[1], before[3], before[4]]);
  const plan = matchSlides(before, after);
  const drift = driftOf(plan, before)!;
  assert.deepEqual(plan.removed, [3]);
  assert.deepEqual([drift.removed, drift.moved, drift.seams, slidesToRedo(drift, true)], [[3], 2, [2], []]);
});

test('the last slide removed: the one before it now ends the talk', () => {
  const before = deck(4);
  const drift = driftOf(matchSlides(before, file(before.slice(0, 3))), before)!;
  assert.deepEqual([drift.removed, drift.moved, drift.seams], [[4], 0, [3]]);
});

test('a slide moved keeps its cards; nothing is written again', () => {
  const before = deck(5);
  const after = file([before[0], before[3], before[1], before[2], before[4]]);
  const plan = matchSlides(before, after);
  assert.deepEqual(plan.rows.map((r) => r.from), [1, 4, 2, 3, 5]);
  const drift = driftOf(plan, before)!;
  assert.deepEqual([drift.moved, slidesToRedo(drift, true)], [3, []]);
  assert.deepEqual(drift.seams, [1, 2, 4]); // P1→(old 4), (old 4)→(old 2), (old 3)→P5
});

test('reworded and moved at once: the id says which slide it is', () => {
  const before = deck(5);
  const rewritten = { ...before[3], title: '完全换了一个标题', text: '里面的字也全都重写过了，和原来没有一句相同。' };
  const plan = matchSlides(before, file([rewritten, before[0], before[1], before[2], before[4]]));
  assert.deepEqual(plan.rows[0], { index: 1, from: 4, change: 'text', hid: false });
  assert.deepEqual(driftOf(plan, before)!.changed, [1]);
});

test('notes changed count as words changed', () => {
  const before = deck(3);
  const after = file([before[0], { ...before[1], notes: '这里要提一下上周的事故' }, before[2]]);
  assert.deepEqual(driftOf(matchSlides(before, after), before)!.changed, [2]);
});

test('a swapped picture is its own kind of change, and optional', () => {
  const before = deck(4);
  const after = file([before[0], { ...before[1], media: 'zz' }, before[2], before[3]]);
  const drift = driftOf(matchSlides(before, after), before)!;
  assert.deepEqual([drift.changed, drift.pictures, drift.seams], [[], [2], []]);
  assert.deepEqual(slidesToRedo(drift, true), [2]);
  assert.deepEqual(slidesToRedo(drift, false), []);
});

test('cards made before pictures were fingerprinted: a picture never counts as changed', () => {
  const before = legacy(deck(4));
  assert.equal(driftOf(matchSlides(before, deck(4)), before), null);
});

test('without ids: added, removed and reworded slides are told apart by what they say', () => {
  const before = legacy(deck(6));
  const reworded = { ...before[4], text: `${before[4].text}另外补了一句新的说明。` };
  const after = legacy(file([before[0], added('补充：竞品对比'), before[1], before[3], reworded, before[5]]));
  const plan = matchSlides(before, after);
  assert.deepEqual(plan.rows.map((r) => r.from), [1, null, 2, 4, 5, 6]);
  assert.deepEqual(plan.removed, [3]);
  const drift = driftOf(plan, before)!;
  assert.deepEqual([drift.added, drift.changed, drift.removed], [[2], [5], [3]]);
});

test('without ids: a slide rewritten where it stood is still that slide', () => {
  const before = legacy(deck(4));
  const after = [...before];
  after[2] = { ...before[2], title: '换了个讲法', text: '从头写过，一个词都没留。' };
  const plan = matchSlides(before, after);
  assert.deepEqual(plan.rows[2], { index: 3, from: 3, change: 'text', hid: false });
  assert.deepEqual(plan.removed, []);
});

test('without ids: a moved slide is found again', () => {
  const before = legacy(deck(5));
  assert.deepEqual(from(before, file([before[0], before[3], before[1], before[2], before[4]])), [1, 4, 2, 3, 5]);
});

test('ids handed out afresh by another tool are not believed', () => {
  const before = deck(5);
  // Same slides in the same order, but every id now belongs to the slide after it.
  const after = before.map((s, i) => ({ ...s, sid: before[(i + 1) % 5].sid }));
  const plan = matchSlides(before, after);
  assert.deepEqual(plan.rows.map((r) => r.from), [1, 2, 3, 4, 5]);
  assert.equal(driftOf(plan, before), null);
});

test('picture-only slides with no words: order and picture tell them apart', () => {
  const blank = (index: number, media: string): SlideSource => ({ index, hidden: false, title: '', text: '', notes: '', media });
  const before = [blank(1, 'x'), blank(2, 'y'), blank(3, 'z')];
  const plan = matchSlides(before, [blank(1, 'y'), blank(2, 'z')]);
  assert.deepEqual(plan.rows.map((r) => r.from), [2, 3]);
  assert.deepEqual(plan.removed, [1]);
});

test('hidden or shown again: noted, cards kept', () => {
  const before = deck(3);
  const after = file([before[0], { ...before[1], hidden: true }, before[2]]);
  const drift = driftOf(matchSlides(before, after), before)!;
  assert.deepEqual([drift.hidden, slidesToRedo(drift, true)], [[2], []]);
});

test('cards edited by hand are left alone and said so', () => {
  const before: (SlideSource & { edited?: boolean })[] = deck(4);
  before[1].edited = true;
  const after = file([before[0], { ...before[1], text: '改了正文' }, { ...before[2], text: '也改了正文' }, before[3]]);
  const drift = driftOf(matchSlides(before, after), before)!;
  assert.deepEqual([drift.changed, drift.byHand], [[3], [2]]);
  assert.deepEqual(slidesToRedo(drift, true), [3]);
});

test('carrySlides: cards, edits and advice follow the slide', () => {
  const cards = (label: string) => ({ label }) as unknown as DeckSlide['cards'];
  const before: DeckSlide[] = deck(3).map((s) => ({ ...s, status: 'done', cards: cards(`c${s.index}`), trim: { priority: 'must', brief: `t${s.index}` } }));
  before[2].edited = true;
  const after = file([added('新的开场'), before[0], before[2]]);
  const slides = carrySlides(before, after, matchSlides(before, after));
  assert.deepEqual(slides.map((s) => [s.index, s.status, (s.cards as unknown as { label: string } | undefined)?.label, s.trim?.brief, s.edited]), [
    [1, 'pending', undefined, undefined, undefined],
    [2, 'done', 'c1', 't1', undefined],
    [3, 'done', 'c3', 't3', true],
  ]);
  assert.equal(slides[0].title, '新的开场');
});

test('carryTiming: locks and rehearsal seconds follow the slide, and the total holds', () => {
  const before = deck(5);
  let timing = makeTiming(before, 600, 0);
  timing = withBudget(timing, before, 4, 200);
  timing = { ...timing, learned: { at: 1, secs: { 1: 50, 2: 60, 3: 70, 4: 190, 5: 80 } } };
  // P2 removed, a new slide put first: 1→2, 3 and 4 stay, 5 stays; the locked slide is still P4.
  const after = file([added('新的开场'), before[0], before[2], before[3], before[4]]);
  const plan = matchSlides(before, after);
  const carried = carryTiming(timing, plan.to);
  assert.deepEqual(plan.to, { 1: 2, 3: 3, 4: 4, 5: 5 });
  assert.deepEqual(carried.slides[4], { budgetSec: 200, locked: true });
  assert.equal(carried.slides[2].budgetSec, timing.slides[1].budgetSec);
  assert.deepEqual(carried.learned, { at: 1, secs: { 2: 50, 3: 70, 4: 190, 5: 80 } });
  const next = makeTiming(after, 600, 0, carried);
  assert.deepEqual(next.slides[4], { budgetSec: 200, locked: true });
  assert.equal(Object.keys(next.slides).length, 5);
  assert.equal(plannedTotal(next), 600 - next.reserveSec);
  assert.ok(next.slides[1].budgetSec > 0); // the new slide takes the average of the rehearsed ones
  assert.deepEqual(next.learned, carried.learned);
});

test('renumbered: an earlier rehearsal reads in today’s numbers', () => {
  const row = (index: number, actualSec: number) => ({ index, plannedSec: 60, actualSec, visits: 1 });
  const record: Rehearsal = { startedAt: 1000, deckName: 'demo.pptx', talkSec: 300, qaSec: 0, talkElapsedSec: 290, qaElapsedSec: 0, slides: [row(1, 50), row(2, 60), row(3, 70), row(4, 110)] };
  assert.equal(renumbered(record, undefined), record);
  assert.equal(renumbered(record, [{ at: 500, to: { 1: 2, 2: 1 } }]), record); // renumbered before this run
  // After the run: P2 removed and a slide put first, then old P4 moved to the front.
  const moves: Renumbering[] = [
    { at: 2000, to: { 1: 2, 3: 3, 4: 4 } },
    { at: 3000, to: { 1: 2, 2: 3, 3: 4, 4: 1 } },
  ];
  const now = renumbered(record, moves);
  assert.deepEqual(now.slides.map((s) => [s.index, s.actualSec]), [[1, 110], [3, 50], [4, 70]]);
  assert.equal(now.talkElapsedSec, 290);
  assert.deepEqual(renumbered({ ...record, startedAt: 2500 }, moves).slides.map((s) => [s.index, s.actualSec]), [[1, 110], [2, 50], [3, 60], [4, 70]]);
});
