// With the meeting on the speakers, one sentence arrives twice: through system audio and through the microphone.

export interface HeardClip {
  channel: 'mic' | 'remote';
  startedAt: number;
  endedAt: number;
  text: string;
  line: number; // the transcript line it ended up in
}

const MIN_OVERLAP = 0.5; // of the shorter clip: someone repeating a question speaks after it, not over it
const MIN_SHARED = 0.6; // of the shorter text's word pairs: the two transcripts rarely match exactly
const SHORT_BACKCHANNEL_MAX_CHARS = 3; // 2-3 char backchannels ("好的", "明白") need length/time agreement
const SHORT_MIN_LENGTH_RATIO = 0.5;
const SHORT_MAX_BOUNDARY_DRIFT_MS = 1500;

const plain = (text: string) => text.replace(/[\p{P}\p{S}\s]/gu, '').toLowerCase();

function pairs(text: string) {
  const found = new Set<string>();
  for (let i = 0; i < text.length - 1; i++) found.add(text.slice(i, i + 2));
  return found;
}

// A clip may hold only part of the other, since the two channels are cut at their own pauses.
export function sameWords(a: string, b: string): boolean {
  const x = plain(a);
  const y = plain(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const shortLen = Math.min(x.length, y.length);
  const longLen = Math.max(x.length, y.length);
  // Guard short 2-3 char backchannels ("好的", "可以") from matching inside a long remote sentence.
  if (shortLen <= SHORT_BACKCHANNEL_MAX_CHARS && shortLen / longLen < SHORT_MIN_LENGTH_RATIO) {
    return false;
  }
  const [shorter, longer] = x.length <= y.length ? [pairs(x), pairs(y)] : [pairs(y), pairs(x)];
  if (!shorter.size) return false;
  const shared = [...shorter].filter((pair) => longer.has(pair)).length;
  return shared / shorter.size >= MIN_SHARED;
}

export function isEcho(a: Omit<HeardClip, 'line'>, b: Omit<HeardClip, 'line'>): boolean {
  if (a.channel === b.channel) return false;
  const overlap = Math.min(a.endedAt, b.endedAt) - Math.max(a.startedAt, b.startedAt);
  const shorter = Math.min(a.endedAt - a.startedAt, b.endedAt - b.startedAt);
  if (shorter <= 0 || overlap / shorter < MIN_OVERLAP) return false;
  const x = plain(a.text);
  const y = plain(b.text);
  if (!x || !y) return false;
  const shortLen = Math.min(x.length, y.length);
  if (
    shortLen <= SHORT_BACKCHANNEL_MAX_CHARS &&
    x !== y &&
    (Math.abs(a.startedAt - b.startedAt) > SHORT_MAX_BOUNDARY_DRIFT_MS ||
      Math.abs(a.endedAt - b.endedAt) > SHORT_MAX_BOUNDARY_DRIFT_MS)
  ) {
    return false;
  }
  return sameWords(a.text, b.text);
}
