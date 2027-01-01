import { tr, uiLocale } from './i18n';
import { app } from 'electron';
import { EventEmitter } from 'events';
import { showsDeck } from './deck-match';
import { LEVEL_RANK, levelOf, paceMetrics, PaceMetrics, planTrim, spentBySlide, spoken, STEP_SEC, trimText, Visit } from './pace';
import { saveRehearsal } from './rehearsal-store';
import { paceSettings } from './settings';
import type { Deck, DeckTiming, PaceHint, PaceHud, PaceLevel, PacePhase, PaceState, PptState, Rehearsal } from './types';

// Times the talk against the deck's plan. Everything is worked out here on the laptop, from PowerPoint's slide number and
// the clock: no network, no microphone. It speaks only at a page turn, at a few minutes left, or when a slide runs long.

export interface PaceContext {
  ppt: PptState;
  deck: Deck | null; // the prepared deck for what PowerPoint shows
}

const TICK_MS = 1000;
const HOLD_MS = 5000; // mid-slide, a worse level has to hold this long (and clear its line by MARGIN_SEC) to show
const MARGIN_SEC = 10;
const MIN_SAVE_SEC = 30; // shorter runs are not worth a rehearsal record
const QUIET_START_SEC = 10; // no page-turn hints while still clicking past the cover
const SHORT_MS = 6000;
const HINT_MS = 8000;
const TRIM_MS = 12000;

export class Pacer extends EventEmitter {
  private phase: PacePhase = 'off';
  private segment: 'talk' | 'qa' = 'talk';
  private deck: Deck | null = null;
  private timing: DeckTiming | null = null;
  private talkMs = 0;
  private talkSince: number | null = null;
  private qaMs = 0;
  private qaSince: number | null = null;
  private pausedFor: 'show' | 'manual' | 'away' | null = null;
  private startedAt = 0;
  private visits: Visit[] = [];
  private level: PaceLevel = 'ok';
  private rising: { level: PaceLevel; since: number } | null = null;
  private hint: PaceHint | null = null; // goes away at `until`
  private standing: PaceHint | null = null; // stays until the phase changes: wrapping up, over time
  private seq = 0;
  private warnedVisit = -1;
  private cuts = new Set<number>(); // slides the last 要取舍 hint named
  private said = new Set<string>();
  private savedToast = false;
  private wasShowing = false;
  private showingDeckId: string | null = null;
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly context: () => PaceContext) {
    super();
  }

  get running() {
    return this.talkSince !== null || this.qaSince !== null;
  }

  private get active() {
    return this.phase === 'talk' || this.phase === 'paused' || this.phase === 'qa';
  }

  // The plan is in use, so the coach leaves "this slide is taking long" to the clock.
  get paced() {
    return this.phase !== 'off';
  }

  // ── Following PowerPoint and the deck ─────────────────────

  // Called whenever PowerPoint's state or the deck changes.
  sync() {
    const { ppt } = this.context();
    const deck = this.liveDeck();
    const showing = ppt.kind === 'show';
    const slide = ppt.kind === 'show' || ppt.kind === 'edit' ? ppt.slide : null;
    const entered = showing && deck !== null && this.showingDeckId !== deck.id;
    const left = !showing && this.wasShowing;
    this.wasShowing = showing;
    this.showingDeckId = showing && deck ? deck.id : null;

    if (deck && this.deck && deck.id !== this.deck.id) {
      // Another prepared deck came to the front: close the run of the old one.
      if (this.active) this.finish();
      this.bind(deck);
    } else if (deck) {
      this.deck = deck;
      if (!deck.timing) {
        if (this.active) this.finish(false);
        this.bind(deck);
      } else {
        this.timing = deck.timing;
        if (this.phase === 'off') this.bind(deck);
      }
    } else if (this.active) {
      // PowerPoint closed the deck, moved to an unprepared one, or the built-in PDF stage window closed.
      if (this.phase === 'talk') {
        if (left && this.reachedEnd()) this.finish();
        else this.pause(left ? 'show' : 'away');
      }
    } else if (this.phase !== 'off') {
      // Nothing running and PowerPoint shows no prepared deck: nothing to time.
      this.phase = 'off';
      this.deck = this.timing = null;
      this.clearRun();
    }

    if (this.timing && deck) {
      if (entered) {
        if (this.phase === 'paused' && this.pausedFor !== 'manual') this.resume();
        else if ((this.phase === 'ready' || this.phase === 'done') && paceSettings().autoStart) this.start(slide);
      } else if (this.phase === 'paused' && this.pausedFor === 'away' && slide !== null) {
        this.resume();
      }
      if (left && this.phase === 'talk') {
        if (this.reachedEnd()) this.finish();
        else this.pause('show');
      }
      if (this.phase === 'talk' && slide !== null && slide !== this.visits.at(-1)?.slide) this.turnTo(slide);
    }
    this.changed();
  }

  get boundDeckId(): string | null {
    return this.deck?.id ?? null;
  }

  // The deck was deleted: drop its run without saving a record, which would write its folder back.
  forget(deckId: string) {
    if (this.showingDeckId === deckId) this.showingDeckId = null;
    if (this.deck?.id !== deckId) return;
    if (this.active) this.finish(false);
    this.phase = 'off';
    this.deck = this.timing = null;
    this.clearRun();
    this.changed();
  }

  private liveDeck(): Deck | null {
    const { ppt, deck } = this.context();
    return showsDeck(ppt, deck) ? deck : null;
  }

  private bind(deck: Deck) {
    this.deck = deck;
    this.timing = deck.timing ?? null;
    this.phase = this.timing ? 'ready' : 'off';
    this.clearRun();
  }

  // ── Controls (⌥⌘T, ⌥⌘⇧T and the live page) ────────────────

  toggle() {
    if (this.phase === 'ready' || this.phase === 'done') this.start(this.pptSlide());
    else if (this.phase === 'talk' || this.phase === 'qa') this.pause('manual');
    else if (this.phase === 'paused') this.resume();
    this.changed();
  }

  // Talk → questions (only on explicit manual trigger) → done.
  advance() {
    if (this.phase === 'talk' || (this.phase === 'paused' && this.segment === 'talk')) this.endTalk();
    else if (this.phase === 'done' && this.segment === 'talk' && this.timing && this.timing.qaSec > 0) this.startQa();
    else if (this.phase === 'qa' || (this.phase === 'paused' && this.segment === 'qa')) this.finish();
    this.changed();
  }

  reset() {
    if (this.active) this.finish();
    if (this.deck) this.bind(this.deck);
    this.changed();
  }

  // Quitting: keep the record of a run in progress, and synchronously deactivate so
  // concurrent sync() callbacks during window teardown cannot trigger a duplicate save().
  async close() {
    clearInterval(this.timer);
    this.timer = undefined;
    const shouldSave = this.active;
    if (shouldSave) {
      if (this.talkSince !== null) this.talkMs = this.talkElapsed();
      if (this.qaSince !== null) this.qaMs = this.qaElapsed();
      this.talkSince = this.qaSince = null;
      const last = this.visits.at(-1);
      if (last && last.to === null) last.to = this.talkMs;
      this.phase = 'done';
      await this.save().catch((err) => console.error('[pace] save failed', err));
    } else {
      this.talkSince = this.qaSince = null;
    }
  }

  // ── Clock ──────────────────────────────────────────────────

  private start(slide: number | null) {
    this.clearRun();
    this.phase = 'talk';
    this.segment = 'talk';
    this.startedAt = Date.now();
    this.talkSince = Date.now();
    if (slide !== null) this.visits.push({ slide, from: 0, to: null });
    this.startTimer();
  }

  private pause(reason: 'show' | 'manual' | 'away') {
    const now = Date.now();
    if (this.talkSince !== null) this.talkMs += now - this.talkSince;
    if (this.qaSince !== null) this.qaMs += now - this.qaSince;
    this.talkSince = this.qaSince = null;
    this.phase = 'paused';
    this.pausedFor = reason;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  private resume() {
    this.pausedFor = null;
    if (this.segment === 'qa') {
      this.phase = 'qa';
      this.qaSince = Date.now();
    } else {
      this.phase = 'talk';
      this.talkSince = Date.now();
      const slide = this.pptSlide();
      if (slide !== null && slide !== this.visits.at(-1)?.slide) this.turnTo(slide);
    }
    this.startTimer();
  }

  private endTalk() {
    const t = this.talkElapsed();
    const last = this.visits.at(-1);
    if (last && last.to === null) last.to = t;
    this.talkMs = t;
    this.talkSince = null;
    this.hint = this.standing = null;
    if (this.timing && this.timing.qaSec > 0) this.startQa();
    else this.finish();
  }

  private startQa() {
    this.phase = 'qa';
    this.segment = 'qa';
    this.pausedFor = null;
    this.hint = this.standing = null;
    this.qaSince = Date.now();
    this.startTimer();
  }

  private finish(keep = true) {
    if (this.talkSince !== null) this.talkMs = this.talkElapsed();
    if (this.qaSince !== null) this.qaMs = this.qaElapsed();
    this.talkSince = this.qaSince = null;
    const last = this.visits.at(-1);
    if (last && last.to === null) last.to = this.talkMs;
    this.phase = 'done';
    this.hint = this.standing = null;
    clearInterval(this.timer);
    this.timer = undefined;
    if (keep) this.save().catch((err) => console.error('[pace] save failed', err));
  }

  private clearRun() {
    this.talkMs = this.qaMs = 0;
    this.talkSince = this.qaSince = null;
    this.startedAt = 0;
    this.pausedFor = null;
    this.segment = 'talk';
    this.visits = [];
    this.level = 'ok';
    this.rising = null;
    this.hint = this.standing = null;
    this.warnedVisit = -1;
    this.cuts.clear();
    this.said.clear();
    this.savedToast = false;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  private startTimer() {
    clearInterval(this.timer);
    this.timer = setInterval(() => this.tick(), TICK_MS);
  }

  private talkElapsed() {
    return this.talkMs + (this.talkSince !== null ? Date.now() - this.talkSince : 0);
  }

  private qaElapsed() {
    return this.qaMs + (this.qaSince !== null ? Date.now() - this.qaSince : 0);
  }

  private pptSlide(): number | null {
    const { ppt } = this.context();
    return ppt.kind === 'show' || ppt.kind === 'edit' ? ppt.slide : null;
  }

  // The last slide with time in the plan has been reached.
  private reachedEnd() {
    const last = this.lastPlanned();
    return last > 0 && this.visits.some((v) => v.slide >= last);
  }

  private lastPlanned() {
    return Math.max(0, ...Object.keys(this.timing?.slides ?? {}).map(Number));
  }

  private metrics(): PaceMetrics | null {
    if (!this.timing || !this.deck) return null;
    return paceMetrics(this.timing, this.deck.slides.length, this.visits, this.talkElapsed());
  }

  // ── What to say ───────────────────────────────────────────

  private turnTo(slide: number) {
    const t = this.talkElapsed();
    const furthestBefore = this.visits.reduce((n, v) => Math.max(n, v.slide), 0);
    const seen = this.visits.some((v) => v.slide === slide);
    const last = this.visits.at(-1);
    if (last && last.to === null) last.to = t;
    this.visits.push({ slide, from: t, to: null });

    const m = this.metrics();
    if (!m || !this.timing) return;
    this.level = levelOf(m, this.timing.talkSec);
    this.rising = null;
    // Only moving on to a new slide gets a word; going back to show something again does not.
    if (seen || slide <= furthestBefore || m.elapsedSec < QUIET_START_SEC || m.slideBudgetSec === 0 || this.standing) return;

    const b = m.slideBudgetSec;
    const trim = this.deck?.slides.find((s) => s.index === slide)?.trim;
    const late = this.level === 'critical' || this.level === 'behind';
    if (late && trim?.brief && trim.priority !== 'must' && (this.cuts.has(slide) || trim.priority === 'optional')) {
      this.say('brief', tr('这页一句带过：{0}', trim.brief), HINT_MS, true);
    } else if (this.level === 'critical') {
      const need = m.projectedOverSec;
      const plan = planTrim(this.deck?.slides ?? [], this.timing, slide, need);
      this.cuts = new Set(plan.cuts.map((c) => c.slide));
      this.say('trim', trimText(need, plan, m.slidesLeft + 1), TRIM_MS, true);
    } else if (this.level === 'behind') {
      const target = Math.max(STEP_SEC * 3, Math.round((b - Math.min(m.driftSec, b / 2)) / STEP_SEC) * STEP_SEC);
      this.say('pace', tr('慢了 {0} · 这页 {1}讲完', spoken(m.driftSec), spoken(target)), HINT_MS);
    } else if (this.level === 'ahead' && paceSettings().aheadHints) {
      this.say('pace', tr('快了 {0} · 这页可以多讲一点', spoken(-m.driftSec)), HINT_MS);
    } else if (this.hint?.kind === 'pace' || this.hint?.kind === 'trim' || this.hint?.kind === 'brief' || this.hint?.kind === 'overrun') {
      this.hint = null; // back on track: the last slide's warning no longer applies
    }
  }

  private tick() {
    if (!this.running || !this.timing) return;
    const now = Date.now();
    if (this.segment === 'qa') this.tickQa();
    else this.tickTalk();
    if (this.hint?.until && this.hint.until <= now) this.hint = null;
    this.changed();
  }

  private tickTalk() {
    const m = this.metrics();
    if (!m || !this.timing) return;
    const { talkSec } = this.timing;

    // Mid-slide the talk can only fall further behind; a worse level shows once it has clearly held
    // (measured on speaking elapsed time rather than wall clock so manual pauses do not count toward HOLD_MS).
    const talkNow = this.talkElapsed();
    const raw = levelOf(m, talkSec, MARGIN_SEC);
    if (LEVEL_RANK[raw] > LEVEL_RANK[this.level]) {
      if (this.rising?.level !== raw) this.rising = { level: raw, since: talkNow };
      else if (talkNow - this.rising.since >= HOLD_MS) {
        this.level = raw;
        this.rising = null;
      }
    } else this.rising = null;

    // A slide well past its time, once per visit, and only at the front of the talk.
    const b = m.slideBudgetSec;
    const visit = this.visits.length - 1;
    if (b > 0 && m.current === m.furthest && visit !== this.warnedVisit && m.slideSpentSec > b + Math.max(30, b * 0.5) && !this.standing) {
      this.warnedVisit = visit;
      this.say('overrun', tr('这页超了 {0}，可以往下走了', spoken(m.slideSpentSec - b)), HINT_MS);
    }

    const left = talkSec - m.elapsedSec;
    const closing = this.closingLine();
    if (left < 0) {
      if (!this.said.has('talk-over')) {
        this.said.add('talk-over');
        this.standing = this.make('wrap', tr('超时了 · 直接收尾{0}', closing ? (uiLocale() === 'en' ? ' · ' : '：') + closing : ''), null, true);
        this.hint = null;
      }
      return;
    }
    // Several marks passed at once (after a pause): say only the latest.
    let mark: number | null = null;
    for (const min of paceSettings().milestones) {
      const key = `talk-${min}`;
      if (this.said.has(key) || talkSec <= min * 60 + 30 || left > min * 60) continue;
      this.said.add(key);
      if (mark === null || min < mark) mark = min;
    }
    if (mark === null) return;
    if (mark === 1 && m.slidesLeft >= 2) {
      this.standing = this.make('wrap', tr('剩 1 分钟 · 后面还有 {0} 页，准备收尾{1}', m.slidesLeft, closing ? (uiLocale() === 'en' ? ' · ' : '：') + closing : ''), null, true);
      this.hint = null;
    } else if (!this.standing) {
      this.say('milestone', tr('还剩 {0} 分钟 · {1}', mark, m.slidesLeft ? tr('后面还有 {0} 页', m.slidesLeft) : tr('已经到最后一页')), SHORT_MS);
    }
  }

  private tickQa() {
    if (!this.timing) return;
    const left = this.timing.qaSec - this.qaElapsed() / 1000;
    if (left < 0) {
      if (!this.said.has('qa-over')) {
        this.said.add('qa-over');
        this.say('wrap', tr('答辩时间到了'), HINT_MS * 1.25, true);
      }
      return;
    }
    for (const min of paceSettings().milestones) {
      const key = `qa-${min}`;
      if (this.said.has(key) || this.timing.qaSec <= min * 60 + 30 || left > min * 60) continue;
      this.said.add(key);
      this.say('milestone', tr('答辩还剩 {0} 分钟', min), SHORT_MS);
    }
  }

  // The last planned slide's point: what to land on when time runs out.
  private closingLine(): string {
    const last = this.lastPlanned();
    return this.deck?.slides.find((s) => s.index === last)?.cards?.guidance.headline ?? '';
  }

  private make(kind: PaceHint['kind'], text: string, ms: number | null, urgent = false): PaceHint {
    return { id: ++this.seq, kind, text, until: ms === null ? null : Date.now() + ms, urgent };
  }

  private say(kind: PaceHint['kind'], text: string, ms: number, urgent = false) {
    this.hint = this.make(kind, text, ms, urgent);
    console.log(`[pace] ${Date.now()} ${kind} ${text}`);
  }

  // ── Views ──────────────────────────────────────────────────

  private visibleHint(): PaceHint | null {
    if (this.standing) return this.standing;
    return this.hint && (!this.hint.until || this.hint.until > Date.now()) ? this.hint : null;
  }

  state(): PaceState {
    const timing = this.timing;
    const m = this.phase === 'off' ? null : this.metrics();
    const talkE = this.talkElapsed() / 1000;
    const qaE = this.qaElapsed() / 1000;
    const spent = spentBySlide(this.visits, this.talkElapsed());
    const talkSec = timing?.talkSec ?? 0;
    const qaSec = timing?.qaSec ?? 0;
    return {
      phase: this.phase,
      deckName: this.deck?.name ?? null,
      segment: this.segment,
      talkSec,
      qaSec,
      talkElapsedSec: talkE,
      qaElapsedSec: qaE,
      remainingSec: this.segment === 'qa' ? qaSec - qaE : talkSec - talkE,
      driftSec: m?.driftSec ?? 0,
      projectedOverSec: m?.projectedOverSec ?? 0,
      level: this.segment === 'qa' ? 'ok' : this.level,
      slide: m?.current ?? null,
      slideSpentSec: m?.slideSpentSec ?? 0,
      slideBudgetSec: m?.slideBudgetSec ?? 0,
      plannedPos: m?.plannedPos ?? 0,
      hint: this.visibleHint(),
      rows: Object.entries(timing?.slides ?? {})
        .map(([i, p]) => ({ index: Number(i), budgetSec: p.budgetSec, spentSec: (spent.get(Number(i)) ?? 0) / 1000 }))
        .sort((a, b) => a.index - b.index),
    };
  }

  hud(): PaceHud | null {
    if (this.phase === 'off' || this.phase === 'done' || !this.timing) return null;
    const s = this.state();
    return {
      phase: s.phase,
      segment: s.segment,
      remainingSec: s.remainingSec,
      totalSec: s.segment === 'qa' ? s.qaSec : s.talkSec,
      level: s.level,
      plannedPos: s.plannedPos,
      hint: s.hint,
    };
  }

  // ── Record ─────────────────────────────────────────────────

  private async save() {
    const talkElapsedSec = this.talkElapsed() / 1000;
    if (!app?.isReady() || !this.deck || !this.timing || talkElapsedSec < MIN_SAVE_SEC) return; // no app in the unit tests
    const spent = spentBySlide(this.visits, this.talkElapsed());
    const visits = new Map<number, number>();
    for (const v of this.visits) visits.set(v.slide, (visits.get(v.slide) ?? 0) + 1);
    const indexes = new Set([...Object.keys(this.timing.slides).map(Number), ...spent.keys()]);
    const record: Rehearsal = {
      startedAt: this.startedAt,
      deckName: this.deck.name,
      talkSec: this.timing.talkSec,
      qaSec: this.timing.qaSec,
      talkElapsedSec: Math.round(talkElapsedSec),
      qaElapsedSec: Math.round(this.qaElapsed() / 1000),
      slides: [...indexes]
        .sort((a, b) => a - b)
        .map((index) => ({
          index,
          plannedSec: this.timing?.slides[index]?.budgetSec ?? 0,
          actualSec: Math.round((spent.get(index) ?? 0) / 1000),
          visits: visits.get(index) ?? 0,
        })),
    };
    const deckId = this.deck.id;
    const runStartedAt = record.startedAt;
    const toastedBefore = this.savedToast;
    const id = await saveRehearsal(deckId, record);
    console.log(`[pace] saved rehearsal ${deckId}/${id}`);
    if (!toastedBefore) {
      if (this.startedAt === runStartedAt) {
        if (this.savedToast) return;
        this.savedToast = true;
      }
      this.emit('saved', deckId, id);
    }
  }

  private changed() {
    this.emit('changed', this.state());
  }
}
