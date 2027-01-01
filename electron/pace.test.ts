// Run with `npm test`. Plain Node, no Electron window: the pacing maths and a simulated talk through the Pacer.
import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { allocate, cleanGeneratedScript, hudClock, isLight, levelOf, makeTiming, normalizeScriptText, paceMetrics, planTrim, plannedTotal, reserveFor, scriptLength, scriptStale, scriptTarget, splitScriptBeats, spoken, trimText, withBudget } from './pace';
import { slideRole } from './script-style';
import { Pacer } from './pacer';
import type { Deck, DeckSlide, PptState, SlideSource } from './types';

const slide = (index: number, text: string, extra: Partial<SlideSource> = {}): SlideSource => ({ index, hidden: false, title: `P${index}`, text, notes: '', ...extra });
const body = (n: number) => '内容'.repeat(n);

const SLIDES: SlideSource[] = [
  slide(1, '封面'), // light
  slide(2, body(200)),
  slide(3, '', { title: 'PART 01', text: '第一部分 产品介绍 这里有一行副标题文字比较长一些超过三十个字符的那种' }), // light by title
  slide(4, body(100)),
  slide(5, body(150), { hidden: true }),
  slide(6, body(150)),
  slide(7, '谢谢'), // light
];

test('the split adds up to the length less the reserve, in 5-second steps', () => {
  const t = makeTiming(SLIDES, 900, 300);
  assert.equal(t.reserveSec, 27);
  assert.equal(plannedTotal(t), 900 - 27);
  assert.equal(t.slides[5], undefined, 'hidden slides get no time');
  const steps = Object.values(t.slides).filter((p) => p.budgetSec % 5 !== 0);
  assert.ok(steps.length <= 1, 'only one slide takes the rounding');
});

test('light slides get 10–20 s; heavier slides more', () => {
  assert.ok(isLight(SLIDES[2]));
  const t = makeTiming(SLIDES, 900, 0);
  for (const i of [1, 3, 7]) assert.ok(t.slides[i].budgetSec >= 10 && t.slides[i].budgetSec <= 20, `P${i} ${t.slides[i].budgetSec}`);
  assert.ok(t.slides[2].budgetSec > t.slides[4].budgetSec);
});

test('a slide set by hand keeps its time and the others make room', () => {
  const t = makeTiming(SLIDES, 900, 0);
  const t2 = withBudget(t, SLIDES, 2, 400);
  assert.deepEqual(t2.slides[2], { budgetSec: 400, locked: true });
  assert.equal(plannedTotal(t2), plannedTotal(t));
  // A new length keeps the lock; a fresh split drops it.
  assert.equal(makeTiming(SLIDES, 600, 0, t2).slides[2].budgetSec, 400);
  assert.equal(makeTiming(SLIDES, 600, 0, t2, false).slides[2].locked, false);
  // Handing it back.
  assert.equal(withBudget(t2, SLIDES, 2, null).slides[2].locked, false);
});

test('locked slides over the length leave the others at the minimum', () => {
  const t = makeTiming(SLIDES, 120, 0);
  const t2 = withBudget(t, SLIDES, 2, 300);
  for (const s of SLIDES) if (!s.hidden && s.index !== 2) assert.equal(t2.slides[s.index].budgetSec, isLight(s) ? 10 : 5, `P${s.index}`);
});

test('reserve: 3%, at least 20 s, never more than a tenth', () => {
  assert.equal(reserveFor(900), 27);
  assert.equal(reserveFor(300), 20);
  assert.equal(reserveFor(120), 12);
  assert.equal(reserveFor(3600), 108);
});

test('drift: on time, late, early, and going back', () => {
  const timing = { talkSec: 300, qaSec: 0, reserveSec: 0, slides: allocate([slide(1, 'a'.repeat(400)), slide(2, 'a'.repeat(400)), slide(3, 'a'.repeat(400))], 300, 0) };
  assert.deepEqual(
    Object.values(timing.slides).map((p) => p.budgetSec),
    [100, 100, 100],
  );
  // 60 s into P1: on plan.
  let m = paceMetrics(timing, 3, [{ slide: 1, from: 0, to: null }], 60_000);
  assert.equal(m.driftSec, 0);
  assert.equal(m.plannedPos, 0.6);
  // 150 s still on P1: 50 s behind.
  m = paceMetrics(timing, 3, [{ slide: 1, from: 0, to: null }], 150_000);
  assert.equal(m.driftSec, 50);
  assert.equal(m.projectedOverSec, 50);
  // P2 at 60 s: 40 s early.
  m = paceMetrics(timing, 3, [{ slide: 1, from: 0, to: 60_000 }, { slide: 2, from: 60_000, to: null }], 60_000);
  assert.equal(m.driftSec, -40);
  // Back to P1 from P2 for 30 s: progress stays at P2, the time still counts.
  m = paceMetrics(
    timing,
    3,
    [
      { slide: 1, from: 0, to: 100_000 },
      { slide: 2, from: 100_000, to: 150_000 },
      { slide: 1, from: 150_000, to: null },
    ],
    180_000,
  );
  assert.equal(m.furthest, 2);
  assert.equal(m.driftSec, 30);
  // Skipping P2 counts as saved.
  m = paceMetrics(timing, 3, [{ slide: 1, from: 0, to: 100_000 }, { slide: 3, from: 100_000, to: null }], 100_000);
  assert.equal(m.driftSec, -100);
});

test('levels', () => {
  assert.equal(levelOf({ driftSec: 30, projectedOverSec: 0 }, 900), 'ok'); // threshold 36 s
  assert.equal(levelOf({ driftSec: 40, projectedOverSec: 13 }, 900), 'behind');
  assert.equal(levelOf({ driftSec: -40, projectedOverSec: -67 }, 900), 'ahead');
  assert.equal(levelOf({ driftSec: 110, projectedOverSec: 80 }, 900), 'critical'); // over 72 s
  assert.equal(levelOf({ driftSec: 40, projectedOverSec: 0 }, 900, 10), 'ok', 'a margin holds back a change');
});

test('wording', () => {
  assert.equal(spoken(43), '45 秒');
  assert.equal(spoken(70), '1 分 10 秒');
  assert.equal(spoken(118), '2 分钟');
  assert.equal(spoken(2), '5 秒');
  assert.equal(hudClock(450), '剩 8 分');
  assert.equal(hudClock(121), '剩 3 分');
  assert.equal(hudClock(105), '剩 1:45');
  assert.equal(hudClock(-30), '超 0:30');
});

test('scripts: how long they read, and when they no longer fit', () => {
  assert.equal(scriptLength('大家好，**今天** / 聊聊 AI 智能体，效率提升 70%。'), 14 + 2 * 2);
  assert.equal(scriptTarget(90, 240), 340); // 360 at 240 字/分, a little under for pauses
  assert.equal(scriptTarget(15, 240), 60);
  assert.equal(scriptTarget(5, 240), 30);
  const cards = (forChars?: number) => ({ hidden: false, cards: { verbatim: { forChars } } });
  const plan = { budgetSec: 90, locked: false };
  assert.equal(scriptStale(cards(), plan, 240), true, 'written before there was a time');
  assert.equal(scriptStale(cards(340), plan, 240), false);
  assert.equal(scriptStale(cards(320), plan, 240), false, 'a few seconds off is fine');
  assert.equal(scriptStale(cards(340), { budgetSec: 60, locked: false }, 240), true);
  assert.equal(scriptStale(cards(400), plan, 200), true, 'written at 280 字/分, read at 200: too long'); // within 15% is close enough
  assert.equal(scriptStale({ hidden: false }, plan, 240), false, 'nothing written yet');
  assert.equal(scriptStale({ ...cards(), edited: true }, plan, 240), false, 'changed by hand: the speaker\'s own');
  assert.equal(scriptStale({ ...cards(340), edited: true }, { budgetSec: 60, locked: false }, 240), true, 'only the guidance card was edited');
});

test('a long script is split the whole way through', () => {
  const sentence = (i: number) => `这是第${i}句话，用来模拟一段比较长的口播内容，大概二十多个字。`;
  const paragraph = Array.from({ length: 22 }, (_, i) => sentence(i + 1)).join('');
  for (const script of [paragraph, `${paragraph}\n${paragraph}`]) {
    const beats = splitScriptBeats(script);
    assert.ok(beats.length > 20);
    assert.ok(beats.every((beat) => beat.length <= 60));
    assert.equal(beats.join(''), script.replace('\n', ''), 'no word lost');
  }
  assert.equal(splitScriptBeats('**很重要的一句。还没完**后面一句。').length, 1, 'a stress mark is not cut in two');
});

test('normalizeScriptText unescapes literal \\n sequences from LLM JSON without breaking beats or length', () => {
  const doubleEscaped = '各位好，今天我们聊聊校园阅读计划。\\n先用 AtlasX 2.0 整理馆藏，让读者“找得到”，再用 OrbitX 分配取书时段，让大家“少排队”。';
  const normalized = normalizeScriptText(doubleEscaped);
  assert.ok(!normalized.includes('\\n'), 'must not retain literal backslash-n');
  assert.deepEqual(splitScriptBeats(doubleEscaped), [
    '各位好，今天我们聊聊校园阅读计划。',
    '先用 AtlasX 2.0 整理馆藏，让读者“找得到”，再用 OrbitX 分配取书时段，让大家“少排队”。',
  ]);
  assert.equal(
    scriptLength(doubleEscaped),
    scriptLength(normalized),
    'literal \\n must not inflate scriptLength word count',
  );
  // Also handles Windows escaped \r\n, double-escaped \\n, and mixed real + literal breaks
  assert.equal(normalizeScriptText('第一句。\\r\\n\\\\n第二句。\\n\\n\\n第三句。'), '第一句。\n\n第二句。\n\n第三句。');
  // Must NOT mangle Windows paths or backslash-prefixed English identifiers like C:\new_folder or \node
  assert.equal(
    normalizeScriptText('把文件放到 C:\\new_folder\\readme.txt 或者 \\node 目录。'),
    '把文件放到 C:\\new_folder\\readme.txt 或者 \\node 目录。',
  );
  // normalizeScriptText must NEVER strip slashes from user-typed URLs or file paths
  assert.equal(
    normalizeScriptText('文档在 https://example.org/docs/ 以及 /项目资料/演示稿/。'),
    '文档在 https://example.org/docs/ 以及 /项目资料/演示稿/。',
  );
  // cleanGeneratedScript strips malformed AI pause slashes while preserving URLs, POSIX/Chinese paths, ratios, and paired labels
  assert.equal(
    cleanGeneratedScript(
      '/ 临时闭馆了谁通知？ / 下雨了要提前收书； / 参考 https://example.org/docs/ 或 /项目资料/演示稿/，把比例改成 138/86，同步回 LMS / CMS。 /',
    ),
    '临时闭馆了谁通知？下雨了要提前收书；参考 https://example.org/docs/ 或 /项目资料/演示稿/，把比例改成 138/86，同步回 LMS / CMS。',
  );
  // cleanGeneratedScript smooths redundant pause slashes inside short Chinese clauses (<= 22 net chars)
  // while keeping short paired nouns ("研发 / 运维") and genuine long-clause breath pauses intact
  assert.equal(
    cleanGeneratedScript('业务人员看不懂 / 也很难直接拿来用。研发 / 运维协同推进。'),
    '业务人员看不懂，也很难直接拿来用。研发 / 运维协同推进。',
  );
  const longClause = '这套业务本体把原有分散在十几个系统里的库存与工单口径全部拉齐 / 再交由统一审批规则把关。';
  assert.equal(cleanGeneratedScript(longClause), longClause, 'long unpunctuated clause (>22 chars) keeps breath slash');
});

test('cleanGeneratedScript caps excessive bold spans while keeping high-signal emphases, and isLight honors structural light hint', () => {
  const overBold =
    '各位好，**校园阅读计划**，重点看 **AtlasX** 如何 **整理馆藏**，再用 **OrbitX** 完成 **3 道借阅检查**，做到 **99.9% 可查询**，实现 **按时取书**。';
  const cleaned = cleanGeneratedScript(overBold, 3);
  const boldCount = [...cleaned.matchAll(/\*\*[^*\n]+\*\*/g)].length;
  assert.equal(boldCount, 3, 'must cap bold emphasis spans to at most 3');
  assert.ok(cleaned.includes('**3 道借阅检查**'), 'numeric emphasis must be prioritized');
  assert.ok(cleaned.includes('**99.9% 可查询**'), 'numeric emphasis must be prioritized');
  assert.ok(cleaned.includes('AtlasX') && cleaned.includes('按时取书'), 'unbolded text must remain intact');

  // Structural cover/toc slide with creative title and >30 chars text still counts as light when flagged
  const creativeToc = slide(2, '今天只讲清四件事：全景定位、数据湖仓、书目溯源与借阅审核安全边界，带大家完整走一遍流程。', {
    title: '今天只讲清四件事',
    light: true,
  });
  assert.equal(isLight(creativeToc), true);
});

test('each slide\'s job in the talk', () => {
  const deck = deckOf(
    [
      slide(1, body(50)),
      slide(2, body(50), { title: '目录' }),
      slide(3, '', { title: 'PART 01' }),
      slide(4, body(200), { title: '客户案例：某示范学校' }),
      slide(5, body(200)),
      slide(6, '谢谢', { hidden: true }),
      slide(7, body(50), { title: '总结' }),
    ],
    600,
    0,
  );
  assert.deepEqual(
    deck.slides.map((s) => slideRole(deck.slides, s)),
    ['opening', 'agenda', 'section', 'case', 'content', 'section', 'closing'],
  );
});

// ── A simulated talk ─────────────────────────────────────────

function deckOf(sources: SlideSource[], talkSec: number, qaSec: number): Deck {
  const slides: DeckSlide[] = sources.map((s) => ({ ...s, status: 'done', cards: { guidance: { headline: `要点${s.index}`, flow: [], keyFacts: [], transition: '' }, verbatim: { script: '' } } }));
  return { id: 'abcdef123456', name: 'test.pptx', sourcePath: '/tmp/test.pptx', model: 'x', updatedAt: '', slides, timing: makeTiming(sources, talkSec, qaSec) };
}

test('a run: auto start, page-turn hints, pause on leaving the show, then questions', () => {
  mock.timers.enable({ apis: ['Date', 'setInterval'], now: 1_000_000 });
  try {
    // Four slides of the same weight, 400 s: 100 s each with 20 s reserve → 95, 95, 95, 95.
    const sources = [1, 2, 3, 4].map((i) => slide(i, 'a'.repeat(400)));
    const deck = deckOf(sources, 400, 120);
    assert.equal(plannedTotal(deck.timing!), 380);
    let ppt: PptState = { kind: 'edit', slide: 1, total: 4, name: 'test.pptx', path: '/tmp/test.pptx' };
    const pacer = new Pacer(() => ({ ppt, deck }));
    const go = (next: PptState) => {
      ppt = next;
      pacer.sync();
    };
    const show = (n: number) => go({ kind: 'show', slide: n, total: 4, name: 'test.pptx', path: '/tmp/test.pptx' });
    // A second at a time, as the real clock ticks.
    const wait = (sec: number) => {
      for (let i = 0; i < sec; i++) mock.timers.tick(1000);
    };

    pacer.sync();
    assert.equal(pacer.state().phase, 'ready');
    assert.equal(pacer.hud()?.remainingSec, 400);

    show(1);
    assert.equal(pacer.state().phase, 'talk');

    // P1 runs 150 s. The slide warning fires once past 95 + 47.5, at 143 s: 48 s over.
    wait(150);
    assert.equal(pacer.state().hint?.kind, 'overrun');
    assert.match(pacer.state().hint!.text, /^这页超了 50 秒，可以往下走了$/);

    // Turning to P2 55 s late: behind (threshold 20 s), not yet critical (projected 35 s over < 60).
    show(2);
    let s = pacer.state();
    assert.equal(s.level, 'behind');
    assert.equal(s.hint?.kind, 'pace');
    assert.match(s.hint!.text, /^慢了 55 秒 · 这页 50 秒讲完$/);

    // Esc out of the show halfway: the clock holds.
    wait(10);
    go({ kind: 'edit', slide: 2, total: 4, name: 'test.pptx', path: '/tmp/test.pptx' });
    assert.equal(pacer.state().phase, 'paused');
    wait(300);
    assert.equal(Math.round(pacer.state().talkElapsedSec), 160);

    // Back in: it carries on. P2 overstays, P3 arrives over a minute late on the projection: time to cut.
    show(2);
    assert.equal(pacer.state().phase, 'talk');
    wait(140);
    show(3);
    s = pacer.state();
    assert.equal(s.level, 'critical');
    assert.equal(s.hint?.kind, 'trim');
    assert.ok(s.hint!.urgent);
    assert.match(s.hint!.text, /^要省 1 分 30 秒 · 这页起每页少讲约 45 秒$/);

    // Past the length on P3: the standing "wrap up" line, with the last slide's point.
    wait(110);
    s = pacer.state();
    assert.equal(s.hint?.kind, 'wrap');
    assert.equal(s.hint?.until, null);
    assert.match(s.hint!.text, /超时了 · 直接收尾：要点4/);
    assert.equal(pacer.hud()?.remainingSec, -10);

    // The last slide, then out of the show: talk finishes cleanly without auto-triggering Q&A;
    // Q&A only begins when explicitly triggered via advance().
    show(4);
    wait(20);
    go({ kind: 'edit', slide: 4, total: 4, name: 'test.pptx', path: '/tmp/test.pptx' });
    s = pacer.state();
    assert.equal(s.phase, 'done');
    assert.equal(s.hint, null);
    assert.equal(pacer.hud(), null);

    // Manually trigger Q&A timing.
    pacer.advance();
    s = pacer.state();
    assert.equal(s.phase, 'qa');
    assert.equal(s.segment, 'qa');
    wait(65);
    assert.equal(pacer.state().hint?.text, '答辩还剩 1 分钟'); // 2-minute mark is too close to the start of a 2-minute Q&A
    assert.equal(Math.round(pacer.state().remainingSec), 55);

    pacer.advance();
    assert.equal(pacer.state().phase, 'done');
    assert.equal(pacer.hud(), null);
  } finally {
    mock.timers.reset();
  }
});

test('a standalone PDF stage closing directly from show to none finishes talk without auto-entering Q&A', () => {
  mock.timers.enable({ apis: ['Date', 'setInterval'], now: 2_000_000 });
  try {
    const deck = {
      ...deckOf([slide(1, 'a'.repeat(200)), slide(2, 'a'.repeat(200))], 180, 60),
      name: 'demo.pdf',
      sourcePath: '/tmp/demo.pdf',
    };
    let ppt: PptState = { kind: 'none' };
    const pacer = new Pacer(() => ({ ppt, deck }));
    const go = (next: PptState) => {
      ppt = next;
      pacer.sync();
    };

    // Jumping straight from none into show auto-starts on slide 1.
    go({ kind: 'show', slide: 1, total: 2, name: 'demo.pdf', path: '/tmp/demo.pdf' });
    assert.equal(pacer.state().phase, 'talk');
    mock.timers.tick(20_000);

    // Reaching the final slide and closing the stage window (show -> none) finishes talk without auto-starting Q&A.
    go({ kind: 'show', slide: 2, total: 2, name: 'demo.pdf', path: '/tmp/demo.pdf' });
    mock.timers.tick(20_000);
    go({ kind: 'none' });
    assert.equal(pacer.state().phase, 'done');
    assert.equal(pacer.hud(), null);
  } finally {
    mock.timers.reset();
  }
});

test('running early, and going back does not repeat the page-turn hint', () => {
  mock.timers.enable({ apis: ['Date', 'setInterval'], now: 1_000_000 });
  try {
    const sources = [1, 2, 3].map((i) => slide(i, 'a'.repeat(400)));
    const deck = deckOf(sources, 300, 0); // 280 split: 95, 95, 90 (rounding on one slide)
    let ppt: PptState = { kind: 'show', slide: 1, total: 3, name: 'test.pptx', path: '/tmp/test.pptx' };
    const pacer = new Pacer(() => ({ ppt, deck }));
    const show = (n: number) => {
      ppt = { kind: 'show', slide: n, total: 3, name: 'test.pptx', path: '/tmp/test.pptx' };
      pacer.sync();
    };
    pacer.sync();
    assert.equal(pacer.state().phase, 'talk');
    for (let i = 0; i < 30; i++) mock.timers.tick(1000);
    show(2);
    assert.match(pacer.state().hint?.text ?? '', /^快了 1 分钟 · 这页可以多讲一点$/);
    for (let i = 0; i < 9; i++) mock.timers.tick(1000);
    assert.equal(pacer.state().hint, null, 'the hint is gone after 8 s');
    show(1);
    show(2);
    assert.equal(pacer.state().hint, null, 'no repeat when coming back');
    // No plan for the deck: nothing to time.
    pacer.reset();
    deck.timing = undefined;
    pacer.sync();
    assert.equal(pacer.state().phase, 'off');
    assert.equal(pacer.hud(), null);
  } finally {
    mock.timers.reset();
  }
});

test('Q&A timing only enters on explicit advance() when qaSec > 0, and finishes once', () => {
  mock.timers.enable({ apis: ['Date', 'setInterval'], now: 1_000_000 });
  try {
    const sources = [slide(1, 'a'.repeat(400))];
    const run = (qaSec: number) => {
      const deck = deckOf(sources, 300, qaSec);
      const pacer = new Pacer(() => ({ ppt: { kind: 'show', slide: 1, total: 1, name: 'test.pptx', path: '/tmp/test.pptx' }, deck }));
      pacer.sync();
      pacer.advance();
      const firstPhase = pacer.state().phase;
      pacer.toggle();
      pacer.toggle();
      pacer.advance();
      const afterSecondAdvance = pacer.state().phase;
      pacer.advance(); // already ran Q&A (or qaSec === 0): stays done
      const afterThirdAdvance = pacer.state().phase;
      pacer.reset();
      return [firstPhase, afterSecondAdvance, afterThirdAdvance];
    };
    assert.deepEqual(run(120), ['qa', 'done', 'done']);
    assert.deepEqual(run(0), ['done', 'done', 'done']);
  } finally {
    mock.timers.reset();
  }
});

const trimDeck = (budgets: number[], priorities: ('must' | 'normal' | 'optional' | null)[]) => ({
  timing: { talkSec: 600, qaSec: 0, reserveSec: 0, slides: Object.fromEntries(budgets.map((budgetSec, i) => [i + 1, { budgetSec, locked: false }])) },
  slides: budgets.map((_, i) => ({ index: i + 1, hidden: false, trim: priorities[i] ? { priority: priorities[i]!, brief: '一句话' } : undefined })),
});

test('trimming takes what can go first, biggest first, and stops once there is enough', () => {
  const { slides, timing } = trimDeck([30, 60, 90, 30, 60], ['must', 'normal', 'optional', 'optional', 'must']);
  const plan = planTrim(slides, timing, 1, 100);
  assert.deepEqual(plan.cuts.map((c) => [c.slide, c.action]), [[3, 'skip'], [4, 'skip']]);
  assert.equal(plan.shortSec, 0);
  assert.equal(trimText(100, plan, 4), '要省 1 分 40 秒 · P3–P4 可跳过');
});

test('slides already passed, must slides and slides without a judgement are left alone', () => {
  const { slides, timing } = trimDeck([60, 60, 60, 60], ['optional', 'must', null, 'normal']);
  const plan = planTrim(slides, timing, 1, 20);
  assert.deepEqual(plan.cuts.map((c) => c.slide), [4]);
  assert.equal(plan.cuts[0].action, 'brief');
});

test('a long run of short slides is named as a range, and what cannot be saved goes on the rest', () => {
  const budgets = [60, 85, ...Array(10).fill(15), 60];
  const { slides, timing } = trimDeck(budgets, ['must', 'must', ...Array(10).fill('optional'), 'must']);
  const plan = planTrim(slides, timing, 2, 150);
  assert.equal(plan.cuts.length, 10);
  assert.equal(plan.shortSec, 50);
  assert.equal(plan.otherSlides, 2); // the current slide and the last one
  assert.equal(trimText(150, plan, 11), '要省 2 分 30 秒 · P3–P12 可跳过，其余每页再少讲约 25 秒');
});

test('scattered pages stop at three ranges', () => {
  const budgets = Array(12).fill(60);
  const { slides, timing } = trimDeck(budgets, budgets.map((_, i) => (i % 2 ? 'optional' : 'must')));
  const plan = planTrim(slides, timing, 1, 240);
  assert.equal(trimText(240, plan, 11), '要省 4 分钟 · P2、P4、P6 等 5 页 可跳过');
});

test('with no judgements the hint stays a plain count', () => {
  const { slides, timing } = trimDeck([60, 60, 60], [null, null, null]);
  assert.equal(trimText(90, planTrim(slides, timing, 1, 90), 3), '要省 1 分 30 秒 · 这页起每页少讲约 30 秒');
});

test('running late, the hint names what to cut, and a cut slide shows its one sentence', () => {
  mock.timers.enable({ apis: ['Date', 'setInterval'], now: 1_000_000 });
  try {
    const sources = [1, 2, 3, 4, 5, 6].map((i) => slide(i, 'a'.repeat(400)));
    const deck = deckOf(sources, 600, 0);
    deck.slides[1].trim = { priority: 'must', brief: '必讲页' };
    deck.slides[2].trim = { priority: 'normal', brief: '常规页这样说' };
    deck.slides[3].trim = { priority: 'normal', brief: '第四页这样说' };
    deck.slides[4].trim = { priority: 'optional', brief: '可略过这样说' };
    deck.slides[5].trim = { priority: 'must', brief: '收尾' };
    let ppt: PptState = { kind: 'show', slide: 1, total: 6, name: 'test.pptx', path: '/tmp/test.pptx' };
    const pacer = new Pacer(() => ({ ppt, deck }));
    const show = (n: number) => {
      ppt = { ...ppt, slide: n } as PptState;
      pacer.sync();
    };
    pacer.sync();
    for (let i = 0; i < 240; i++) mock.timers.tick(1000); // 95 s were planned for this slide
    show(2);
    assert.match(pacer.state().hint?.text ?? '', /^要省 .+ · P5 可跳过，P3 一句带过/);
    show(3);
    assert.equal(pacer.state().hint?.kind, 'brief');
    assert.equal(pacer.state().hint?.text, '这页一句带过：常规页这样说');
    for (let i = 0; i < 200; i++) mock.timers.tick(1000); // skipping P4 buys time back; use it up again
    show(5);
    assert.equal(pacer.state().hint?.text, '这页一句带过：可略过这样说');
    show(6);
    assert.notEqual(pacer.state().hint?.kind, 'brief', 'a must slide is never cut short');
  } finally {
    mock.timers.reset();
  }
});

test('#09: entering Slide Show before async deck load auto-starts once deck arrives, without re-auto-starting after reset/finish', () => {
  mock.timers.enable({ apis: ['Date', 'setInterval'], now: 1_000_000 });
  try {
    const sources = [1, 2, 3].map((i) => slide(i, 'a'.repeat(400)));
    const deckA = { ...deckOf(sources, 300, 0), id: 'deck-a-000001', name: 'a.pptx', sourcePath: '/tmp/a.pptx' };
    let ppt: PptState = { kind: 'show', slide: 1, total: 3, name: 'a.pptx', path: '/tmp/a.pptx' };
    let deck: Deck | null = null;
    const pacer = new Pacer(() => ({ ppt, deck }));

    // Call 1: PowerPoint enters Slide Show before async findDeckFor() resolves -> deck is still null.
    pacer.sync();
    assert.equal(pacer.state().phase, 'off');

    // Call 2: findDeckFor() finishes while still in Slide Show -> must auto-start cleanly!
    deck = deckA;
    pacer.sync();
    assert.equal(pacer.state().phase, 'talk');
    assert.equal(pacer.state().slide, 1);

    // Call 3: User resets mid-show -> stays ready on subsequent sync() while same deck stays in Slide Show.
    mock.timers.tick(5000);
    pacer.reset();
    assert.equal(pacer.state().phase, 'ready');
    ppt = { kind: 'show', slide: 2, total: 3, name: 'a.pptx', path: '/tmp/a.pptx' };
    pacer.sync();
    assert.equal(pacer.state().phase, 'ready', 'reset() during Slide Show must not re-auto-start');

    // Manual start + advance() to finish mid-show -> stays done on subsequent sync() while still showing.
    pacer.toggle();
    assert.equal(pacer.state().phase, 'talk');
    pacer.advance();
    assert.equal(pacer.state().phase, 'done');
    ppt = { kind: 'show', slide: 3, total: 3, name: 'a.pptx', path: '/tmp/a.pptx' };
    pacer.sync();
    assert.equal(pacer.state().phase, 'done', 'finish() during Slide Show must not re-auto-start');

    // Exiting Slide Show and re-entering Slide Show with deckA auto-starts again.
    ppt = { kind: 'edit', slide: 1, total: 3, name: 'a.pptx', path: '/tmp/a.pptx' };
    pacer.sync();
    ppt = { kind: 'show', slide: 1, total: 3, name: 'a.pptx', path: '/tmp/a.pptx' };
    pacer.sync();
    assert.equal(pacer.state().phase, 'talk');
  } finally {
    mock.timers.reset();
  }
});

test('#09: switching from deckA to deckB while remaining in Slide Show auto-starts deckB (direct and async)', () => {
  mock.timers.enable({ apis: ['Date', 'setInterval'], now: 1_000_000 });
  try {
    const sources = [1, 2].map((i) => slide(i, 'a'.repeat(400)));
    const deckA = { ...deckOf(sources, 240, 0), id: 'deck-a-111111', name: 'a.pptx', sourcePath: '/tmp/a.pptx' };
    const deckB = { ...deckOf(sources, 360, 0), id: 'deck-b-222222', name: 'b.pptx', sourcePath: '/tmp/b.pptx' };
    const deckC = { ...deckOf(sources, 180, 0), id: 'deck-c-333333', name: 'c.pptx', sourcePath: '/tmp/c.pptx' };

    let ppt: PptState = { kind: 'show', slide: 1, total: 2, name: 'a.pptx', path: '/tmp/a.pptx' };
    let deck: Deck | null = deckA;
    const pacer = new Pacer(() => ({ ppt, deck }));

    pacer.sync();
    assert.equal(pacer.state().phase, 'talk');
    assert.equal(pacer.state().deckName, 'a.pptx');

    // Direct switch to deckB while still in Slide Show -> auto-starts deckB.
    ppt = { kind: 'show', slide: 1, total: 2, name: 'b.pptx', path: '/tmp/b.pptx' };
    deck = deckB;
    pacer.sync();
    assert.equal(pacer.state().phase, 'talk');
    assert.equal(pacer.state().deckName, 'b.pptx');
    assert.equal(pacer.state().talkSec, 360);

    // Async switch to deckC: PowerPoint switches to c.pptx BEFORE findDeckFor() loads deckC.
    ppt = { kind: 'show', slide: 1, total: 2, name: 'c.pptx', path: '/tmp/c.pptx' };
    // deck is still deckB (showsDeck returns false -> liveDeck() === null)
    pacer.sync();
    assert.equal(pacer.state().phase, 'paused');

    // Now deckC finishes loading asynchronously -> finishes deckB and auto-starts deckC!
    deck = deckC;
    pacer.sync();
    assert.equal(pacer.state().phase, 'talk');
    assert.equal(pacer.state().deckName, 'c.pptx');
    assert.equal(pacer.state().talkSec, 180);
  } finally {
    mock.timers.reset();
  }
});

test('English prompter beats respect sentence breaks, stress marks and slashes in URLs and ratios', () => {
  assert.equal(cleanGeneratedScript('First. / Next! / Last? /'), 'First. Next! Last?');
  assert.deepEqual(splitScriptBeats('/usr/local/bin/'), ['/usr/local/bin/']);
  const link = 'https://example.org/products/software?user=example&v=1.2';
  assert.deepEqual(splitScriptBeats(link), [link]);
  const title = 'A new report from Dr. Kim on the U.S. economy and its outlook.';
  assert.deepEqual(splitScriptBeats(title), [title]);
  assert.deepEqual(splitScriptBeats('One. Two? Three!'), ['One. Two? Three!']);
  const sentences = [
    'Our **first target** is 3.5% annual growth.',
    'Our second target is higher customer retention.',
    'We can reach both in the next quarter.',
  ];
  const beats = splitScriptBeats(sentences.join(' '));
  assert.ok(beats.length > 1);
  assert.equal(beats.join(' '), sentences.join(' '));
  assert.deepEqual(splitScriptBeats('Visit https://example.org/documentation/notes for the 24/7 support plan.'), [
    'Visit https://example.org/documentation/notes for the 24/7 support plan.',
  ]);
});
