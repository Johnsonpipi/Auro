import { splitScriptBeats } from './pace';

// No Electron and no model here: where the speaker is in the script, worked out from what was heard. Comparing text
// costs nothing, so a page's breath lines can follow the voice without a request per sentence.

const MIN_HEARD = 4; // shorter than this matches anywhere
const MIN_HEARD_LATIN = 8; // a single 4-letter English word matches everywhere once spaces are stripped
const NEAR_MATCH = 0.5; // of what was heard is found around where they were
const FAR_MATCH = 0.75; // a jump further on has to be clearer
const LOOK_BACK = 12;
const LOOK_AHEAD = 60;
const BASE_MAX_SINGLE_JUMP = 120;

// The recogniser writes 3,000 where the script may say 三千, so numbers are left out of the comparison on both sides.
export function spokenKey(text: string): string {
  return text
    .replace(/\*\*|\//g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]|[0-9零一二两三四五六七八九十百千万亿]/gu, '');
}

function pairs(text: string): Set<string> {
  const found = new Set<string>();
  for (let i = 0; i < text.length - 1; i++) found.add(text.slice(i, i + 2));
  return found;
}

function overlap(heard: Set<string>, text: string): number {
  const inText = pairs(text);
  let shared = 0;
  for (const p of heard) if (inText.has(p)) shared++;
  return shared / heard.size;
}

// English words carry ~3.5x more characters per spoken syllable than CJK ideographs; scale char windows accordingly.
function windowScale(slice: string): number {
  if (!slice) return 1;
  let latin = 0;
  for (let i = 0; i < slice.length; i++) {
    const c = slice.charCodeAt(i);
    if (c >= 97 && c <= 122) latin++;
  }
  return 1 + (latin / slice.length) * 2.5;
}

export class BeatTracker {
  private readonly key: string;
  private readonly ends: number[] = []; // where each breath line ends in `key`
  private at = 0; // how far the speaker has been heard
  private pendingJump: number | null = null; // candidate far jump awaiting a confirming second clip

  constructor(script: string) {
    let total = 0;
    const beats = splitScriptBeats(script).map(spokenKey);
    for (const beat of beats) this.ends.push((total += beat.length));
    this.key = beats.join('');
  }

  // Moves on if the words are found in the script; never moves back, since speakers repeat themselves.
  heard(text: string): boolean {
    const words = spokenKey(text);
    const minHeard = /^[a-z]+$/.test(words) ? MIN_HEARD_LATIN : MIN_HEARD;
    if (words.length < minHeard || !this.key) return false;
    const wanted = pairs(words);
    if (wanted.size === 0) return false;

    const scale = windowScale(this.key.slice(this.at, this.at + 200));
    const lookBack = Math.round(LOOK_BACK * scale);
    const lookAhead = Math.round(LOOK_AHEAD * scale);
    const maxSingleJump = Math.max(Math.round(BASE_MAX_SINGLE_JUMP * scale), words.length * 4);

    // If a prior clip proposed a large skip, check whether this clip confirms continuing right after it.
    if (this.pendingJump !== null) {
      const confirmStart = Math.max(this.at, this.pendingJump - lookBack);
      const confirmEnd = Math.min(this.key.length - 1, this.pendingJump + lookAhead);
      let confirmBest = -1;
      let confirmScore = 0;
      for (let from = confirmStart; from < confirmEnd; from++) {
        const score = overlap(wanted, this.key.slice(from, from + words.length));
        if (score > confirmScore && score >= NEAR_MATCH) {
          confirmBest = from;
          confirmScore = score;
        }
      }
      if (confirmBest >= 0) {
        this.at = Math.max(this.at, Math.min(this.key.length, confirmBest + words.length));
        this.pendingJump = null;
        return true;
      }
    }

    let best = -1;
    let bestRank = -Infinity;
    let bestRawScore = 0;
    const start = Math.max(0, this.at - lookBack);
    for (let from = start; from < this.key.length - 1; from++) {
      const score = overlap(wanted, this.key.slice(from, from + words.length));
      const isNear = from <= this.at + lookAhead;
      const threshold = isNear ? NEAR_MATCH : FAR_MATCH;
      if (score < threshold) continue;
      // Distance-decay penalty ensures a nearby match with a minor ASR slip beats a far-away repeated phrase.
      const dist = Math.max(0, from - this.at);
      const penalty = isNear
        ? (dist / Math.max(1, lookAhead)) * 0.08
        : 0.08 + Math.min(0.35, ((dist - lookAhead) / (400 * scale)) * 0.35);
      const rank = score - penalty;
      if (rank > bestRank) {
        best = from;
        bestRank = rank;
        bestRawScore = score;
      }
    }
    if (best < 0) return false;

    const candidateEnd = Math.min(this.key.length, best + words.length);
    if (best > this.at + maxSingleJump) {
      // Hold unconfirmed huge jumps until a second clip lands nearby, preventing irreversible false jumps.
      if (bestRawScore >= FAR_MATCH) {
        this.pendingJump = candidateEnd;
      }
      return false;
    }

    this.pendingJump = null;
    this.at = Math.max(this.at, candidateEnd);
    return true;
  }

  // The breath line being spoken. Between sentences the position runs on with the voice, so the highlight needn't wait
  // for a transcript; it can run one line past what was heard, then waits, so going off script can't race it to the end.
  beat(spokenMs = 0, charsPerMs = 0): number | null {
    if (this.ends.length === 0) return null;
    const line = (position: number) => {
      const found = this.ends.findIndex((end) => position < end);
      return found < 0 ? this.ends.length - 1 : found;
    };
    const limit = this.ends[Math.min(line(Math.max(0, this.at - 1)) + 1, this.ends.length - 1)] - 1;
    return line(Math.min(this.at + spokenMs * charsPerMs, limit));
  }
}
