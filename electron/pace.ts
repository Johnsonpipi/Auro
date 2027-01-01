// Pacing arithmetic: splitting a set length over the slides, and how far the talk is from that plan.
// Pure functions with no Electron imports, so the prep window can use them too and they are easy to test.

import { countNoun, tr, uiLocale } from './i18n';
import type { DeckSlide, DeckTiming, PaceLevel, SlidePlan, SlideSource } from './types';

export const STEP_SEC = 5; // budgets move in 5-second steps
export const SPEECH_RATES = [200, 240, 280]; // characters a minute the scripts can be written for
const LIGHT_MIN_SEC = 10;
const LIGHT_MAX_SEC = 20;

// A little is kept back so that keeping to the plan ends just before time: 3%, at least 20 s, never over a tenth.
export function reserveFor(talkSec: number): number {
  if (talkSec <= 0) return 0;
  return Math.round(Math.min(talkSec * 0.1, Math.max(20, talkSec * 0.03)));
}

const compact = (text: string) => text.replace(/\s+/g, '');

// Section dividers, agendas and closing slides go by their titles; they often carry a subtitle or two, so length alone misses them.
const LIGHT_TITLE = /^\s*((part|chapter|section)\b|第[一二三四五六七八九十\d]+(部分|章|节|篇)|目\s*录|contents|agenda|议程|谢谢|感谢|thanks|thank\s*you|q\s*&\s*a|问答)/i;

// A divider, an agenda, a "thank you", or a structural cover/toc/chapter/closing slide: concise timing.
export function isLight(slide: SlideSource): boolean {
  return Boolean(slide.light) || LIGHT_TITLE.test(slide.title) || (compact(slide.text).length < 30 && compact(slide.notes).length < 30);
}

// How much talking a slide needs, relative to the others. Taken from the slide itself, not its cards,
// so the split does not move when the cards are written or rewritten.
export function contentWeight(slide: SlideSource): number {
  if (slide.hidden) return 0;
  if (isLight(slide)) return 0.35;
  return 1 + Math.min(1.5, compact(slide.text).length / 400) + Math.min(0.5, compact(slide.notes).length / 600);
}

// Splits the time over the visible slides. Slides set by hand keep their time; the rest share what is left by weight,
// light slides getting 10–20 s. Budgets are whole 5-second steps, except one slide that takes the rounding.
// With `learned` (seconds each slide took in a rehearsal) the rest share it in those proportions instead.
export function allocate(slides: SlideSource[], talkSec: number, reserveSec: number, previous?: Record<number, SlidePlan>, learned?: Record<number, number>): Record<number, SlidePlan> {
  const out: Record<number, SlidePlan> = {};
  const free: SlideSource[] = [];
  let available = talkSec - reserveSec;
  for (const s of slides) {
    if (s.hidden) continue;
    const old = previous?.[s.index];
    if (old?.locked) {
      out[s.index] = { budgetSec: old.budgetSec, locked: true };
      available -= old.budgetSec;
    } else free.push(s);
  }
  if (!free.length) return out;
  available = Math.max(0, available);

  const raw = new Map<number, number>();
  const totalWeight = free.reduce((n, s) => n + contentWeight(s), 0);
  const heavy = free.filter((s) => !isLight(s));
  if (learned) {
    // A slide the rehearsal says nothing about (added since) takes the average.
    const known = free.map((s) => learned[s.index]).filter((n) => n > 0);
    const mean = known.length ? known.reduce((a, b) => a + b, 0) / known.length : 1;
    const took = (s: SlideSource) => (learned[s.index] > 0 ? learned[s.index] : mean);
    const all = free.reduce((n, s) => n + took(s), 0);
    for (const s of free) raw.set(s.index, (available * took(s)) / all);
  } else if (!heavy.length) {
    for (const s of free) raw.set(s.index, (available * contentWeight(s)) / totalWeight);
  } else {
    let rest = available;
    for (const s of free.filter(isLight)) {
      const share = Math.max(LIGHT_MIN_SEC, Math.min(LIGHT_MAX_SEC, (available * contentWeight(s)) / totalWeight));
      raw.set(s.index, share);
      rest -= share;
    }
    const heavyWeight = heavy.reduce((n, s) => n + contentWeight(s), 0);
    for (const s of heavy) raw.set(s.index, (Math.max(0, rest) * contentWeight(s)) / heavyWeight);
  }

  for (const [index, sec] of raw) out[index] = { budgetSec: Math.max(STEP_SEC, Math.round(sec / STEP_SEC) * STEP_SEC), locked: false };
  // The rounding goes to the slide with the most time, so the free slides add up to exactly what was left.
  const largest = [...raw.keys()].reduce((a, b) => (out[b].budgetSec > out[a].budgetSec ? b : a));
  const drift = available - [...raw.keys()].reduce((n, i) => n + out[i].budgetSec, 0);
  if (out[largest].budgetSec + drift >= STEP_SEC) out[largest].budgetSec += drift;
  return out;
}

// A new plan for a length. Slides set by hand keep their time, and a split taken from a rehearsal keeps its
// proportions, unless `keepLocks` is false.
export function makeTiming(slides: SlideSource[], talkSec: number, qaSec: number, previous?: DeckTiming, keepLocks = true): DeckTiming {
  const reserveSec = reserveFor(talkSec);
  const learned = keepLocks ? previous?.learned : undefined;
  return { talkSec, qaSec, reserveSec, slides: allocate(slides, talkSec, reserveSec, keepLocks ? previous?.slides : undefined, learned?.secs), ...(learned ? { learned } : {}) };
}

// Splits the time the way a rehearsal went (or, with null, by content again). Slides set by hand keep their time.
export function withLearned(timing: DeckTiming, slides: SlideSource[], learned: DeckTiming['learned'] | null): DeckTiming {
  const { learned: _old, ...rest } = timing;
  return { ...rest, slides: allocate(slides, timing.talkSec, timing.reserveSec, timing.slides, learned?.secs), ...(learned ? { learned } : {}) };
}

// One slide set by hand (or, with null, handed back to the automatic split); the others make room.
export function withBudget(timing: DeckTiming, slides: SlideSource[], index: number, budgetSec: number | null): DeckTiming {
  const previous = { ...timing.slides };
  if (budgetSec === null) previous[index] = { budgetSec: previous[index]?.budgetSec ?? 0, locked: false };
  else previous[index] = { budgetSec: Math.max(STEP_SEC, Math.round(budgetSec)), locked: true };
  return { ...timing, slides: allocate(slides, timing.talkSec, timing.reserveSec, previous, timing.learned?.secs) };
}

export function plannedTotal(timing: DeckTiming): number {
  return Object.values(timing.slides).reduce((n, p) => n + p.budgetSec, 0);
}

// ── Scripts written to the time ─────────────────────────────

// Models occasionally double-escape newline sequences ("\\n", "\\r\\n") inside JSON/tool strings.
// Keep normalizeScriptText strictly safe for both reading persisted scripts and saving hand edits:
// NEVER strip "/" here so user-typed URLs (https://example.org/docs/) and paths (/项目资料/演示稿/) stay untouched.
export function normalizeScriptText(text: string): string {
  if (!text) return '';
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/\\+(?:r\\+n|n|r)(?![a-zA-Z])/g, '\n')
    .replace(/[ \t]*\n[ \t]*/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// A breath mark after punctuation already has a pause. Preserve one space
// after English punctuation and the slash in a URL, file path or ratio.
function stripRedundantPauses(text: string): string {
  return text
    .replace(/^[ \t]*\/(?:[ \t]+|$)|[ \t]+\/[ \t]*$/gm, '')
    .replace(/([.!?,;:…][”"’)]?(?:\*\*)?)[ \t]+\/[ \t]+/g, '$1 ')
    .replace(/[ \t]+\/[ \t]+(?=[.!?,;:])/g, '');
}

// Render the same pauses in speaker notes and the audio preview. Only a
// space-padded slash is a pause in English. Keep labels like LMS / CMS.
export function readableEnglishScript(text: string): string {
  return stripRedundantPauses(text.replace(/\*\*([^*\n]+)\*\*/g, '$1'))
    .replace(/[ \t]+\/[ \t]+/g, (mark, offset: number, input: string) => {
      const left = input.slice(Math.max(0, offset - 14), offset);
      const right = input.slice(offset + mark.length, offset + mark.length + 14);
      if (/\b[A-Z]{2,10}$/.test(left) && /^[A-Z]{2,10}\b/.test(right)) return mark;
      if (/\d$/.test(left) && /^\d/.test(right)) return mark;
      return ', ';
    })
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

// Keep leading whitespace on each sentence so adjacent sentences can be
// rejoined without inserting spaces into Chinese or losing them in English.
export function splitSpeechSentences(text: string): string[] {
  const parts: string[] = [];
  for (const part of text.split(/(?<=[。！？；])|(?<=[.!?;])(?=\s)|(?<=[!?;])(?=\p{Script=Han})/u)) {
    const last = parts.at(-1);
    if (last && /\b(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|e\.g|i\.e|(?:[a-z]\.)+[a-z])\.$/i.test(last)) {
      parts[parts.length - 1] += part;
    } else {
      parts.push(part);
    }
  }
  return parts;
}

// Strips objectively malformed AI-generated pause slashes ("/" adjacent to terminal punctuation or line edges)
// while protecting real URLs (https://example.org/docs/), POSIX/Chinese file paths (/项目资料/演示稿/),
// ratios (138/86), and paired labels (LMS / CMS).
function stripMalformedAiPauseSlashes(text: string): string {
  const URL_OR_PATH_RE = /https?:\/\/[^\s，。！？；：、）】》」"'`]+|(?<=^|[\s（([【《「"'])\/[^\s，。！？；：、）】》」"'`]+\/[^\s，。！？；：、）】》」"'`]*/g;
  const saved: string[] = [];
  const masked = text.replace(URL_OR_PATH_RE, (m) => {
    const token = `\uE000${saved.length}\uE001`;
    saved.push(m);
    return token;
  });

  const cleaned = masked
    .replace(/([。！？!?；;：:])[ \t]*\/(?![A-Za-z0-9/])[ \t]*/g, '$1')
    .replace(/[ \t]*\/[ \t]*([。！？!?；;：:])/g, '$1')
    .replace(/(^|\n)[ \t]*\/(?![A-Za-z0-9/])[ \t]*/g, '$1')
    .replace(/(?:[ \t]+\/|(?<=[。！？!?；;：:])\/)[ \t]*(?=\n|$)/g, '')
    .replace(/(?<!:)[ \t]*\/(?:[ \t]+\/)+[ \t]*/g, ' / ')
    .replace(/[ \t]*\n[ \t]*/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  // Remove redundant breath slashes that chop up short Chinese clauses (<= 22 net chars),
  // while strictly preserving paired terms ("研发 / 运维", "LMS / CMS"), ratios, paths, and long-clause pauses.
  const smoothed = cleaned
    .split(/([，,。！？!?；;：:、\n]+)/)
    .map((seg, i) => {
      if (i % 2 === 1 || !/[ \t]+\/[ \t]+/.test(seg)) return seg;
      const parts = seg.split(/[ \t]+\/[ \t]+/);
      const netLen = seg.replace(/\*\*|\/|\s+/g, '').length;
      if (netLen > 22) return seg;
      const allChineseClauses = parts.every((p) => (p.replace(/\*\*/g, '').match(/[\u4e00-\u9fff]/g) ?? []).length >= 4);
      return allChineseClauses ? parts.join('，') : seg;
    })
    .join('');

  return smoothed.replace(/\uE000(\d+)\uE001/g, (_m, i) => saved[Number(i)] ?? '');
}

// Post-processor for LLM-generated scripts: strips malformed AI pause slashes and enforces calm,
// readable emphasis by capping excessive `**bold**` spans (never touches user manual edits).
export function cleanGeneratedScript(text: string, maxBoldMarks = 3): string {
  const normalized = stripMalformedAiPauseSlashes(stripRedundantPauses(normalizeScriptText(text)));
  if (!normalized || maxBoldMarks < 0) return normalized;
  const matches = [...normalized.matchAll(/\*\*([^*\n]+)\*\*/g)];
  if (matches.length <= maxBoldMarks) return normalized;
  // Rank bold spans to keep: prioritize substantive key phrases/numbers (4–26 chars) over tiny 1–2 char fillers.
  const scored = matches.map((m, order) => {
    const inner = m[1].trim();
    const len = inner.length;
    const hasDigit = /\d/.test(inner);
    const idealLen = len >= 4 && len <= 28 ? 3 : len >= 2 && len <= 36 ? 1 : 0;
    return { order, score: idealLen + (hasDigit ? 2 : 0) + (order === 0 ? 1 : 0) };
  });
  const keepOrders = new Set(
    scored
      .sort((a, b) => b.score - a.score || a.order - b.order)
      .slice(0, maxBoldMarks)
      .map((item) => item.order),
  );
  let idx = 0;
  return normalized.replace(/\*\*([^*\n]+)\*\*/g, (full, inner: string) => {
    const cur = idx++;
    return keepOrders.has(cur) ? full : inner;
  });
}

// How long a script reads aloud, in characters: markup and punctuation are silent; a Latin word or a number takes about two.
export function scriptLength(script: string): number {
  const bare = normalizeScriptText(script).replace(/\*\*|\//g, ' ');
  const cjk = bare.match(/[\u3400-\u9fff]/g)?.length ?? 0;
  // Count contractions, hyphenated words, accents and formatted figures once.
  const words = bare.normalize('NFC').match(/[\p{Script=Latin}0-9]+(?:(?:[.’'‑-]|(?<=\d),(?=\d))[\p{Script=Latin}0-9]+)*/gu)?.length ?? 0;
  return cjk + words * 2;
}

// Persist timing in the original units. English rates and script estimates
// are expressed in words, using the same weight as scriptLength above.
export function displaySpeechUnits(units: number): number {
  return uiLocale() === 'en' ? Math.round(units / 2) : units;
}

// Reading-time units are not text counts. A script that contains Han text
// gets a character count in English, even when the surrounding UI uses wpm.
export function scriptCounts(script: string) {
  const scriptChars = scriptLength(script);
  const scriptTextChars = /\p{Script=Han}/u.test(script)
    ? normalizeScriptText(script).match(/[\p{L}\p{N}]/gu)?.length ?? 0
    : undefined;
  return { scriptChars, scriptTextChars };
}

export function scriptSize({ scriptChars, scriptTextChars }: { scriptChars: number; scriptTextChars?: number }) {
  const characters = uiLocale() === 'en' && scriptTextChars !== undefined;
  const count = characters ? scriptTextChars : displaySpeechUnits(scriptChars);
  const unit = countNoun(characters ? '字符' : '字', count);
  return { count, unit, label: count + ' ' + unit, characters };
}

// What a slide's script should come to for its time: a little under, since a live talk adds pauses and asides.
export function scriptTarget(budgetSec: number, charsPerMin: number): number {
  return Math.max(30, Math.round(((budgetSec * charsPerMin) / 60) * 0.95 / 10) * 10);
}

// The script was written for another time (or before there was one) and would now run clearly long or short.
// A script changed by hand has no length asked for: it is the speaker's own, and never flagged for rewriting.
export function scriptStale(slide: { hidden: boolean; edited?: boolean; cards?: { verbatim: { forChars?: number } } }, plan: SlidePlan | undefined, charsPerMin: number): boolean {
  if (slide.hidden || !plan || !slide.cards) return false;
  const was = slide.cards.verbatim.forChars;
  if (!was) return !slide.edited;
  const now = scriptTarget(plan.budgetSec, charsPerMin);
  return Math.abs(now - was) > Math.max(20, was * 0.15);
}

// Splits a script into breath beats (气口段) so the speaker's eye can lock onto each thought without
// scanning a dense wall of text. Respects explicit \n breaks first; falls back to sentence boundaries.
// Every word of the script ends up in a beat: a long one is a longer list, never a shorter script.
export function splitScriptBeats(text: string): string[] {
  const raw = normalizeScriptText(text)
    .split(/\n+/)
    .map((s) => s.trim().replace(/^\/(?:\s+|$)|\s+\/$/g, '').trim())
    .filter(Boolean);
  if (raw.length === 0) return [];
  if (raw.length >= 2) {
    const expanded: string[] = [];
    for (const chunk of raw) {
      if (chunk.length > 90) expanded.push(...splitParagraphIntoBeats(chunk, 45));
      else expanded.push(chunk);
    }
    return expanded;
  }
  return splitParagraphIntoBeats(raw[0], 42);
}

function splitParagraphIntoBeats(paragraph: string, targetChars: number): string[] {
  // Split after sentence-ending punctuation, keeping the punctuation attached.
  const sentences = keepBoldWhole(
    splitSpeechSentences(paragraph)
      .map((s) => s.replace(/^\s*\/\s+/, ' '))
      .filter(Boolean),
  );
  if (sentences.length <= 1) {
    // If a single long sentence uses '/' pause marks, split along '/' instead.
    const clauses = paragraph
      .split(/\s+\/\s+|(?<=[\u3400-\u9fff])\/(?=[\u3400-\u9fff])/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (clauses.length <= 1) return [paragraph];
    return groupSegments(clauses, targetChars, ' / ');
  }
  return groupSegments(sentences, targetChars, '');
}

// A **stress mark** that runs across a sentence end stays in one piece, or both halves would show raw asterisks.
function keepBoldWhole(sentences: string[]): string[] {
  const whole: string[] = [];
  for (const sentence of sentences) {
    const last = whole[whole.length - 1];
    if (last !== undefined && (last.split('**').length - 1) % 2 === 1) whole[whole.length - 1] = last + sentence;
    else whole.push(sentence);
  }
  return whole;
}

function groupSegments(segments: string[], targetChars: number, joiner: string): string[] {
  const beats: string[] = [];
  let current = '';
  for (const seg of segments) {
    const plainLen = current.replace(/\*\*|\//g, '').length;
    const segLen = seg.replace(/\*\*|\//g, '').length;
    if (current && plainLen + segLen > targetChars) {
      beats.push(current.trim());
      current = seg;
    } else {
      current = current ? `${current}${joiner}${seg}` : seg;
    }
  }
  if (current.trim()) beats.push(current.trim());
  return beats;
}

// ── During the talk ─────────────────────────────────────────

// A stretch of time on one slide, on the talk clock (ms of talking, pauses left out). `to` is null while still there.
export interface Visit {
  slide: number;
  from: number;
  to: number | null;
}

export function spentBySlide(visits: Visit[], nowMs: number): Map<number, number> {
  const spent = new Map<number, number>();
  for (const v of visits) spent.set(v.slide, (spent.get(v.slide) ?? 0) + Math.max(0, (v.to ?? nowMs) - v.from));
  return spent;
}

export interface PaceMetrics {
  elapsedSec: number;
  driftSec: number; // positive: behind
  projectedOverSec: number; // past the length at the end, if the rest goes to plan
  plannedPos: number; // slides the plan says should be done by now
  furthest: number; // the furthest slide reached; 0 before the first
  current: number | null;
  slideSpentSec: number; // on the current slide, all visits together
  slideBudgetSec: number;
  slidesLeft: number; // planned slides after the furthest one
}

export function paceMetrics(timing: DeckTiming, slideCount: number, visits: Visit[], elapsedMs: number): PaceMetrics {
  const spent = spentBySlide(visits, elapsedMs);
  const plans = Object.entries(timing.slides).map(([i, p]) => ({ index: Number(i), budget: p.budgetSec }));
  const budget = (i: number) => timing.slides[i]?.budgetSec ?? 0;
  const before = (i: number) => plans.reduce((n, p) => (p.index < i ? n + p.budget : n), 0);
  const after = (i: number) => plans.reduce((n, p) => (p.index > i ? n + p.budget : n), 0);

  const elapsedSec = elapsedMs / 1000;
  // Going back to an earlier slide costs time but does not undo progress; skipping ahead counts as saved.
  const furthest = visits.reduce((n, v) => Math.max(n, v.slide), 0);
  const current = visits.at(-1)?.slide ?? null;
  const onFurthest = (spent.get(furthest) ?? 0) / 1000;
  const expected = furthest ? before(furthest) + Math.min(onFurthest, budget(furthest)) : 0;
  const remainingPlan = after(furthest) + Math.max(0, budget(furthest) - onFurthest);

  let plannedPos = slideCount;
  let acc = 0;
  for (let i = 1; i <= slideCount; i++) {
    const b = budget(i);
    if (b > 0 && acc + b > elapsedSec) {
      plannedPos = i - 1 + (elapsedSec - acc) / b;
      break;
    }
    acc += b;
  }

  return {
    elapsedSec,
    driftSec: elapsedSec - expected,
    projectedOverSec: elapsedSec + remainingPlan - timing.talkSec,
    plannedPos,
    furthest,
    current,
    slideSpentSec: current === null ? 0 : (spent.get(current) ?? 0) / 1000,
    slideBudgetSec: current === null ? 0 : budget(current),
    slidesLeft: plans.filter((p) => p.index > furthest).length,
  };
}

// Off by more than 4% (at least 20 s) is early or late; heading past the end by 8% (at least a minute) means cutting.
export function paceThresholds(talkSec: number) {
  return { drift: Math.max(20, talkSec * 0.04), critical: Math.max(60, talkSec * 0.08) };
}

export function levelOf(m: Pick<PaceMetrics, 'driftSec' | 'projectedOverSec'>, talkSec: number, margin = 0): PaceLevel {
  const t = paceThresholds(talkSec);
  if (m.projectedOverSec > t.critical + margin) return 'critical';
  if (m.driftSec > t.drift + margin) return 'behind';
  if (m.driftSec < -(t.drift + margin)) return 'ahead';
  return 'ok';
}

export const LEVEL_RANK: Record<PaceLevel, number> = { ahead: 0, ok: 1, behind: 2, critical: 3 };

// ── What to cut when time runs short ────────────────────────

const SKIP_KEEPS_SEC = 5; // a skipped slide still gets a line to bridge it
const BRIEF_SAVES = 0.6; // of the slide's time, when it is only one sentence
const MAX_RUNS = 3; // page ranges a hint can name before it says "等 N 页"
const MIN_SQUEEZE_SEC = 3; // less than this a slide isn't worth saying

export interface TrimCut {
  slide: number;
  action: 'skip' | 'brief';
  saveSec: number;
}

export interface TrimPlan {
  cuts: TrimCut[];
  shortSec: number; // still to save once every cut is made
  otherSlides: number; // slides left that keep their time, the current one among them
}

type Trimmable = Pick<DeckSlide, 'index' | 'hidden' | 'trim'>;

// Works through the slides after `from`: whatever can go first, biggest first, then whatever can shrink to a sentence,
// until enough is saved. Slides marked 必讲 stay, and so do slides without a judgement.
export function planTrim(slides: Trimmable[], timing: DeckTiming, from: number, needSec: number): TrimPlan {
  const ahead = slides.filter((s) => s.index > from && !s.hidden && (timing.slides[s.index]?.budgetSec ?? 0) > 0);
  const budget = (s: Trimmable) => timing.slides[s.index].budgetSec;
  const biggest = (a: Trimmable, b: Trimmable) => budget(b) - budget(a) || a.index - b.index;
  const candidates: TrimCut[] = [
    ...ahead
      .filter((s) => s.trim?.priority === 'optional')
      .sort(biggest)
      .map((s) => ({ slide: s.index, action: 'skip' as const, saveSec: Math.max(0, budget(s) - SKIP_KEEPS_SEC) })),
    ...ahead
      .filter((s) => s.trim?.priority === 'normal')
      .sort(biggest)
      .map((s) => ({ slide: s.index, action: 'brief' as const, saveSec: budget(s) * BRIEF_SAVES })),
  ];
  const cuts: TrimCut[] = [];
  let left = needSec;
  for (const cut of candidates) {
    if (left <= 0) break;
    cuts.push(cut);
    left -= cut.saveSec;
  }
  return { cuts, shortSec: Math.max(0, left), otherSlides: ahead.length - cuts.length + 1 };
}

// P12–P15、P18, in page order. A long list stops at a few ranges and says how many pages it covers.
export function pageRuns(slides: number[], maxRuns = MAX_RUNS): string {
  const sorted = [...slides].sort((a, b) => a - b);
  const runs: number[][] = [];
  for (const n of sorted) {
    const run = runs.at(-1);
    if (run && run.at(-1) === n - 1) run.push(n);
    else runs.push([n]);
  }
  const named = runs.slice(0, maxRuns).map((r) => (r.length > 1 ? `P${r[0]}–P${r.at(-1)}` : `P${r[0]}`));
  return `${named.join(uiLocale() === 'en' ? ', ' : '、')}${runs.length > maxRuns ? (' ' + tr('等 {0} 页', sorted.length)) : ''}`;
}

export function trimText(needSec: number, plan: TrimPlan, slidesLeft: number): string {
  if (plan.cuts.length === 0) return tr('要省 {0} · 这页起每页少讲约 {1}', spoken(needSec), spoken(needSec / slidesLeft));
  const pages = (action: TrimCut['action']) => plan.cuts.filter((c) => c.action === action).map((c) => c.slide);
  const skip = pages('skip');
  const brief = pages('brief');
  const parts = [skip.length ? tr('{0} 可跳过', pageRuns(skip)) : '', brief.length ? tr('{0} 一句带过', pageRuns(brief)) : ''];
  const squeeze = plan.shortSec / plan.otherSlides;
  if (squeeze >= MIN_SQUEEZE_SEC) parts.push(tr('其余每页再少讲约 {0}', spoken(squeeze)));
  return tr('要省 {0} · {1}', spoken(needSec), parts.filter(Boolean).join(uiLocale() === 'en' ? ' · ' : '，'));
}

// ── Saying it ───────────────────────────────────────────────

// For a hint: "50 秒", "1 分 10 秒", "2 分钟". Rounded to 5 s under a minute, 10 s above.
export function spoken(sec: number): string {
  const s = Math.abs(sec);
  if (s < 57.5) return tr('{0} 秒', Math.max(STEP_SEC, Math.round(s / 5) * 5));
  const r = Math.round(s / 10) * 10;
  const m = Math.floor(r / 60);
  const rest = r % 60;
  return rest ? tr('{0} 分 {1} 秒', m, rest) : tr('{0} 分钟', m);
}

export function clock(sec: number): string {
  const s = Math.round(Math.abs(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

// The top line of the floating window: whole minutes while there is time, seconds for the last two, then how far over.
export function hudClock(remainingSec: number): string {
  if (remainingSec > 120) return tr('剩 {0} 分', Math.ceil(remainingSec / 60));
  if (remainingSec >= 0) return tr('剩 {0}', clock(remainingSec));
  return tr('超 {0}', clock(-remainingSec));
}
