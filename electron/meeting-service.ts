import { tr } from './i18n';
import { randomBytes } from 'crypto';
import { BrowserWindow, systemPreferences } from 'electron';
import { EventEmitter } from 'events';
import { createWriteStream, existsSync, type WriteStream } from 'fs';
import { type FileHandle, open, rm, stat } from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { isEcho, type HeardClip } from './echo';
import {
  archiveImportedAudio,
  copyWavAtomically,
  decodeAudioFileToWavFile,
  deinterleaveStereoWavFile,
  encodePcm16ToM4a,
  MAX_IMPORT_AUDIO_BYTES,
  MEETING_SAMPLE_RATE,
  mixRawPcmFilesToWav,
  readPcmSliceRange,
  resolveAudioTranscoder,
  scanPcmFileSliceRanges,
  SUPPORTED_IMPORT_AUDIO_EXTS,
  type AudioSliceRange,
  type PcmSourceSpec,
  type WavFileInfo,
} from './meeting-audio';
import { processMeetingTranscript, type MeetingLlmCaller } from './meeting-processor';
import {
  clearMeetingDeleted,
  createMeeting,
  formatMeetingTimestamp,
  hasRawPcmFilesSync,
  isMeetingDeleted,
  isSafeMeetingId,
  listMeetings,
  loadMeeting,
  markMeetingDeleted,
  meetingAudioPath,
  meetingAudioUrl,
  meetingRawPcmPath,
  newMeetingItemId,
  recoverAndListMeetings,
  removeMeeting,
  renderMeetingMarkdown,
  saveMeeting,
  summarizeMeeting,
} from './meeting-store';
import { loadPage, type PageName } from './pages';
import { coachSettings } from './settings';
import { encodeWav, hotwordList, transcribe, TranscribeError } from './transcriber';
import type {
  AudioClip,
  MeetingActiveRecording,
  MeetingFailedRange,
  MeetingListItem,
  MeetingMode,
  MeetingProgress,
  MeetingSession,
  MeetingState,
  MeetingTranscriptSegment,
  MemoryCandidate,
  PcmChunkPayload,
  WikiDetail,
} from './types';
import { loadWiki } from './wiki-store';
import type { WikiService } from './wiki-service';

export interface MeetingPresentationContext {
  isPresenting: boolean;
  deckId: string | null;
  deckName: string | null;
  slideIndex: number | null;
  slideTerms: string[];
  projectId: string | null;
}

interface ActiveTrackWriter {
  channel: 'mic' | 'remote';
  stream: WriteStream;
  path: string;
  firstChunkAt: number | null;
  firstChunkActiveOffsetMs?: number | null;
  bytesWritten: number;
  failed: boolean;
  errorMessage: string | null;
}

export interface PauseInterval {
  start: number;
  end: number | null;
}

export function computePausedMsBefore(
  intervals: ReadonlyArray<PauseInterval>,
  ts: number,
  fallbackPausedTotalMs = 0,
  fallbackPausedAt: number | null = null,
): number {
  if (intervals.length === 0) {
    const active = fallbackPausedAt !== null && ts > fallbackPausedAt ? Math.max(0, ts - fallbackPausedAt) : 0;
    return Math.max(0, fallbackPausedTotalMs + active);
  }
  let total = 0;
  for (const iv of intervals) {
    if (ts <= iv.start) continue;
    const effectiveEnd = iv.end === null ? ts : Math.min(iv.end, ts);
    if (effectiveEnd > iv.start) {
      total += effectiveEnd - iv.start;
    }
  }
  return total;
}

function resolveWriterActiveOffsetMs(
  writer: ActiveTrackWriter | null,
  startedAt: number,
  pausedBefore: (ts: number) => number,
): number | null {
  if (!writer) return null;
  if (typeof writer.firstChunkActiveOffsetMs === 'number' && Number.isFinite(writer.firstChunkActiveOffsetMs)) {
    return Math.max(0, writer.firstChunkActiveOffsetMs);
  }
  if (typeof writer.firstChunkAt === 'number' && Number.isFinite(writer.firstChunkAt) && writer.firstChunkAt > 0) {
    return Math.max(0, writer.firstChunkAt - startedAt - pausedBefore(writer.firstChunkAt));
  }
  return null;
}

function resolveMixTrackStartMs(
  micWriter: ActiveTrackWriter | null,
  remoteWriter: ActiveTrackWriter | null,
  trackOffsets?: PersistedTrackOffsets,
): { micStartMs?: number; remoteStartMs?: number } {
  const micActive = micWriter?.firstChunkActiveOffsetMs ?? trackOffsets?.micFirstChunkActiveOffsetMs;
  const remoteActive = remoteWriter?.firstChunkActiveOffsetMs ?? trackOffsets?.remoteFirstChunkActiveOffsetMs;
  if (
    typeof micActive === 'number' &&
    Number.isFinite(micActive) &&
    typeof remoteActive === 'number' &&
    Number.isFinite(remoteActive)
  ) {
    return { micStartMs: micActive, remoteStartMs: remoteActive };
  }
  return {
    micStartMs: micWriter?.firstChunkAt ?? trackOffsets?.micFirstChunkAt,
    remoteStartMs: remoteWriter?.firstChunkAt ?? trackOffsets?.remoteFirstChunkAt,
  };
}

function cloneMeetingSessionSnapshot(session: MeetingSession): MeetingSession {
  return structuredClone(session);
}

interface SlideTimelineMark {
  atMs: number;
  slideIndex: number;
}

interface PersistedTrackOffsets {
  micFirstChunkAt?: number;
  remoteFirstChunkAt?: number;
  micFirstChunkActiveOffsetMs?: number;
  remoteFirstChunkActiveOffsetMs?: number;
}

type PersistedMeetingSession = MeetingSession & {
  trackOffsets?: PersistedTrackOffsets;
  slideTimeline?: SlideTimelineMark[];
  deckTerms?: string[];
};

interface OnlineQueuedClip {
  clip: AudioClip;
  channel: 'mic' | 'remote';
  slideAtClip: number | null;
  startMs: number;
  endMs: number;
}

interface ActiveRecordingRuntime {
  transientAsrError?: string;
  session: PersistedMeetingSession;
  heardClips: TrackedHeardClip[];
  lastTranscriptText: string;
  inFlightClips: Set<Promise<void>>;
  inFlightMeta: Map<Promise<void>, { startMs: number; endMs: number; channel: 'mic' | 'remote' }>;
  queuedClips: OnlineQueuedClip[];
  hotwordCache: { key: string; terms: string[]; at: number } | null;
  abortController: AbortController;
}

const ONLINE_ASR_CONCURRENCY = 3;
const ONLINE_ASR_MAX_QUEUED = 24;
const HOTWORD_CACHE_TTL_MS = 30_000;
const CHECKPOINT_EVERY_SLICES = 4;
const CHECKPOINT_MIN_INTERVAL_MS = 15_000;
const RETRYABLE_ASR_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

function isRetryableAsrError(err: unknown): boolean {
  if (err instanceof TranscribeError) {
    return RETRYABLE_ASR_STATUSES.has(err.status);
  }
  if (err && typeof err === 'object' && typeof (err as { status?: unknown }).status === 'number') {
    const status = (err as { status: number }).status;
    return RETRYABLE_ASR_STATUSES.has(status);
  }
  if (err instanceof TypeError) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /(timeout|timed out|ECONNRESET|ETIMEDOUT|ENOTFOUND|network|fetch failed|429|502|503|504)/i.test(msg);
}

export function shouldBindLiveDeckToRecording(
  projectId: string | null,
  ctx: MeetingPresentationContext,
): boolean {
  if (!ctx.deckId && !ctx.deckName) return false;
  if (projectId && ctx.projectId && projectId !== ctx.projectId) return false;
  if (ctx.isPresenting) return true;
  return Boolean(projectId && ctx.projectId && projectId === ctx.projectId);
}

export function shouldIncludeLiveSlideTerms(
  session: Pick<MeetingSession, 'mode' | 'deckId' | 'projectId'>,
  ctx: MeetingPresentationContext,
): boolean {
  if (session.mode === 'import') return false;
  if (!session.deckId || !ctx.deckId || session.deckId !== ctx.deckId) return false;
  if (session.projectId && ctx.projectId && session.projectId !== ctx.projectId) return false;
  return true;
}

function mergeDeckTerms(existing: string[] | undefined, incoming: string[]): string[] | undefined {
  const set = new Set<string>(existing ?? []);
  for (const t of incoming) {
    const clean = t.trim();
    if (clean) set.add(clean);
    if (set.size >= 32) break;
  }
  return set.size > 0 ? [...set] : undefined;
}

export function appendFailedRange(session: MeetingSession, range: MeetingFailedRange): void {
  const normalized: MeetingFailedRange = {
    startMs: range.startMs,
    endMs: range.endMs,
    error: range.error,
    ...(range.channel ? { channel: range.channel } : {}),
  };
  const existing = session.failedRanges ? session.failedRanges.map((r) => ({ ...r })) : [];
  let merged = normalized;
  const kept: MeetingFailedRange[] = [];
  for (const item of existing) {
    const sameChannel = item.channel === merged.channel;
    const overlaps = item.startMs < merged.endMs && item.endMs > merged.startMs;
    if (sameChannel && overlaps) {
      merged = {
        startMs: Math.min(item.startMs, merged.startMs),
        endMs: Math.max(item.endMs, merged.endMs),
        error: merged.error || item.error,
        ...(merged.channel ? { channel: merged.channel } : {}),
      };
    } else {
      kept.push(item);
    }
  }
  kept.push(merged);
  kept.sort(
    (a, b) => a.startMs - b.startMs || a.endMs - b.endMs || (a.channel ?? '').localeCompare(b.channel ?? ''),
  );
  session.failedRanges = kept;
}

export interface RetrySliceDescriptor {
  startMs: number;
  endMs: number;
  channel?: 'mic' | 'remote';
}

function speakerMatchesFailedChannel(
  speaker: MeetingTranscriptSegment['speaker'] | undefined,
  channel: MeetingFailedRange['channel'],
): boolean {
  if (!speaker || speaker === 'room') return true;
  if (channel === 'mic') return speaker === 'self';
  if (channel === 'remote') return speaker === 'other';
  return false;
}

export function isSegmentEligibleForRetryReplacement(
  seg: Pick<MeetingTranscriptSegment, 'speaker' | 'startMs' | 'endMs'>,
  slice: RetrySliceDescriptor,
): boolean {
  const overlapStart = Math.max(seg.startMs, slice.startMs);
  const overlapEnd = Math.min(seg.endMs, slice.endMs);
  const overlapMs = overlapEnd - overlapStart;
  if (overlapMs <= 0) return false;
  if (!speakerMatchesFailedChannel(seg.speaker, slice.channel)) return false;
  const segDuration = Math.max(1, seg.endMs - seg.startMs);
  const mostlyContainedByBounds = seg.startMs >= slice.startMs - 500 && seg.endMs <= slice.endMs + 500;
  const overlapRatio = overlapMs / segDuration;
  return mostlyContainedByBounds || overlapRatio >= 0.6;
}

export function inheritStarredFlagsFromPrevious(
  segments: MeetingTranscriptSegment[],
  previousSegments: MeetingTranscriptSegment[],
): void {
  const starredPrev = previousSegments.filter((s) => s.starred);
  if (starredPrev.length === 0) return;
  for (const seg of segments) {
    if (seg.starred) continue;
    const overlapsStar = starredPrev.some((p) => {
      const speakersCompatible =
        !seg.speaker || !p.speaker || seg.speaker === 'room' || p.speaker === 'room' || seg.speaker === p.speaker;
      return speakersCompatible && Math.min(seg.endMs, p.endMs) > Math.max(seg.startMs, p.startMs);
    });
    if (overlapsStar) seg.starred = true;
  }
}

/**
 * During a full retranscribe (`onlyFailed: false`) that partially fails, keep previously saved
 * segments (and their `starred` highlights) covering failed ranges so the failed half is never
 * wiped while newly transcribed slices still inherit stars from overlapping previous segments.
 */
export function mergePartialFullRetranscribeSegments(
  newSegments: MeetingTranscriptSegment[],
  previousSegments: MeetingTranscriptSegment[],
  failedRanges: MeetingFailedRange[],
): MeetingTranscriptSegment[] {
  const merged = newSegments.map((s) => ({ ...s }));
  inheritStarredFlagsFromPrevious(merged, previousSegments);
  if (previousSegments.length === 0 || failedRanges.length === 0) {
    return merged.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  }

  for (const prev of previousSegments) {
    let failedOverlapMs = 0;
    for (const range of failedRanges) {
      if (!speakerMatchesFailedChannel(prev.speaker, range.channel)) continue;
      const overlap = Math.min(prev.endMs, range.endMs) - Math.max(prev.startMs, range.startMs);
      if (overlap > 0) failedOverlapMs += overlap;
    }
    if (failedOverlapMs <= 0) continue;

    let newOverlapMs = 0;
    for (const seg of merged) {
      const speakersCompatible =
        !seg.speaker || !prev.speaker || seg.speaker === 'room' || prev.speaker === 'room' || seg.speaker === prev.speaker;
      if (!speakersCompatible) continue;
      const overlap = Math.min(prev.endMs, seg.endMs) - Math.max(prev.startMs, seg.startMs);
      if (overlap > 0) newOverlapMs += overlap;
    }

    const prevDuration = Math.max(1, prev.endMs - prev.startMs);
    const coveredByNewRatio = newOverlapMs / prevDuration;
    if (failedOverlapMs >= newOverlapMs || coveredByNewRatio < 0.6) {
      merged.push({ ...prev });
    }
  }

  return merged.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
}

export function mergeRetriedSegments(
  originalSegments: MeetingTranscriptSegment[],
  slices: RetrySliceDescriptor[],
  results: Array<MeetingTranscriptSegment | null>,
): MeetingTranscriptSegment[] {
  const originalIds = new Set(originalSegments.map((s) => s.id));
  let merged = originalSegments.map((s) => ({ ...s }));
  for (let i = 0; i < slices.length; i++) {
    const newSeg = results[i];
    if (!newSeg) continue;
    const slice = slices[i];
    const kept: MeetingTranscriptSegment[] = [];
    let inheritedStar = false;
    for (const seg of merged) {
      if (originalIds.has(seg.id) && isSegmentEligibleForRetryReplacement(seg, slice)) {
        if (seg.starred) inheritedStar = true;
      } else {
        kept.push(seg);
      }
    }
    kept.push(inheritedStar && !newSeg.starred ? { ...newSeg, starred: true } : { ...newSeg });
    merged = kept;
  }
  return merged.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
}

export interface TrackedHeardClip extends Omit<HeardClip, 'line'> {
  segmentId: string;
}

/**
 * Bidirectional speakerphone echo deduplication for online meetings:
 * - If `mic` arrives after a matching `remote` clip, drop the mic echo.
 * - If `remote` arrives after a matching `mic` echo, upgrade that existing segment in-place
 *   to `speaker: 'other'` with the cleaner remote text instead of pushing a duplicate line.
 */
export function mergeOnlineTranscriptClip(
  segments: MeetingTranscriptSegment[],
  heardClips: TrackedHeardClip[],
  incoming: {
    channel: 'mic' | 'remote';
    startedAt: number;
    endedAt: number;
    startMs: number;
    endMs: number;
    text: string;
    slideIndex: number | null;
  },
): 'dropped' | 'upgraded' | 'added' {
  const candidate: Omit<HeardClip, 'line'> = {
    channel: incoming.channel,
    startedAt: incoming.startedAt,
    endedAt: incoming.endedAt,
    text: incoming.text,
  };
  const dup = heardClips.slice(-16).find((prev) => isEcho(candidate, prev));
  if (dup) {
    if (incoming.channel === 'mic' && dup.channel === 'remote') {
      return 'dropped';
    }
    if (incoming.channel === 'remote' && dup.channel === 'mic') {
      const existing = segments.find((s) => s.id === dup.segmentId);
      if (existing) {
        existing.speaker = 'other';
        existing.text = incoming.text;
        existing.startMs = incoming.startMs;
        existing.endMs = incoming.endMs;
        if (incoming.slideIndex !== null && existing.slideIndex == null) {
          existing.slideIndex = incoming.slideIndex;
        }
        dup.channel = 'remote';
        dup.text = incoming.text;
        dup.startedAt = incoming.startedAt;
        dup.endedAt = incoming.endedAt;
        segments.sort((a, b) => a.startMs - b.startMs);
        return 'upgraded';
      }
    }
  }

  const seg: MeetingTranscriptSegment = {
    id: newMeetingItemId('seg'),
    speaker: incoming.channel === 'remote' ? 'other' : 'self',
    startMs: incoming.startMs,
    endMs: incoming.endMs,
    text: incoming.text,
    slideIndex: incoming.slideIndex,
  };
  heardClips.push({ ...candidate, segmentId: seg.id });
  segments.push(seg);
  segments.sort((a, b) => a.startMs - b.startMs);
  return 'added';
}

/**
 * Deduplicate speakerphone acoustic echo across stereo batch-transcribed segments (`self` vs `other`).
 * Whenever a `self` (mic) segment overlaps in time with an `other` (remote) segment and `isEcho()`
 * classifies them as the same utterance, keep `other` and drop the duplicate `self` echo (preserving
 * any `starred` highlight on the retained `other` segment).
 */
export function deduplicateStereoBatchSegments(
  segments: MeetingTranscriptSegment[],
): MeetingTranscriptSegment[] {
  const cloned = segments.map((s) => ({ ...s }));
  const otherSegments = cloned.filter((s) => s.speaker === 'other');
  if (otherSegments.length === 0) return cloned;

  const out: MeetingTranscriptSegment[] = [];
  for (const seg of cloned) {
    if (seg.speaker !== 'self') {
      out.push(seg);
      continue;
    }
    const selfClip: Omit<HeardClip, 'line'> = {
      channel: 'mic',
      startedAt: seg.startMs,
      endedAt: seg.endMs,
      text: seg.text,
    };
    const matchedOther = otherSegments.find((other) => {
      if (other.endMs <= seg.startMs || other.startMs >= seg.endMs) return false;
      return isEcho(selfClip, {
        channel: 'remote',
        startedAt: other.startMs,
        endedAt: other.endMs,
        text: other.text,
      });
    });
    if (matchedOther) {
      if (seg.starred) matchedOther.starred = true;
      continue;
    }
    out.push(seg);
  }
  return out;
}

/**
 * Align recorded segment/bookmark/slide timestamps to the actual 0-second mark of `audio.m4a`
 * (first PCM chunk arrival) so permission dialogs or recorder startup latency do not skew playback seeking.
 */
export function calibrateSessionTimestamps(
  session: Pick<MeetingSession, 'segments' | 'bookmarks' | 'failedRanges'>,
  shiftMs: number,
  slideMarks?: SlideTimelineMark[],
): void {
  if (!Number.isFinite(shiftMs) || shiftMs <= 150) return;
  const delta = Math.round(shiftMs);
  for (const seg of session.segments) {
    const dur = Math.max(200, seg.endMs - seg.startMs);
    seg.startMs = Math.max(0, seg.startMs - delta);
    seg.endMs = Math.max(seg.startMs + 200, Math.max(seg.endMs - delta, seg.startMs + dur));
  }
  for (const bm of session.bookmarks) {
    bm.atMs = Math.max(0, bm.atMs - delta);
  }
  if (session.failedRanges) {
    for (const r of session.failedRanges) {
      const dur = Math.max(200, r.endMs - r.startMs);
      r.startMs = Math.max(0, r.startMs - delta);
      r.endMs = Math.max(r.startMs + 200, Math.max(r.endMs - delta, r.startMs + dur));
    }
  }
  if (slideMarks) {
    for (const mark of slideMarks) {
      mark.atMs = Math.max(0, mark.atMs - delta);
    }
  }
}

export interface MicrophonePermissionPrefs {
  getMediaAccessStatus?: (mediaType: 'microphone') => string;
  askForMediaAccess?: (mediaType: 'microphone') => Promise<boolean>;
}

export interface MicrophonePermissionResult {
  granted: boolean;
  explicitlyDenied: boolean;
  status: string;
}

export function formatMicrophonePermissionError(platform: NodeJS.Platform = process.platform): string {
  if (platform === 'darwin') {
    return tr('没有麦克风权限：请到「系统设置 → 隐私与安全性 → 麦克风」允许 Auro 后重试');
  }
  if (platform === 'win32') {
    return tr('没有麦克风权限：请到「Windows 设置 → 隐私和安全性 → 麦克风」允许 Auro 后重试');
  }
  return tr('没有麦克风权限：请在系统隐私设置中允许 Auro 访问麦克风后重试');
}

/**
 * Cross-platform microphone permission check:
 * - macOS: preserves the native `getMediaAccessStatus` + `askForMediaAccess` TCC flow.
 * - Windows / Linux: `askForMediaAccess` is macOS-only and throws on Windows; safely inspect
 *   `getMediaAccessStatus` inside try/catch, block only on explicit `'denied'`/`'restricted'`,
 *   and otherwise let Chromium's `getUserMedia` proceed.
 */
export async function ensureMicrophonePermission(
  prefs: MicrophonePermissionPrefs = systemPreferences,
  platform: NodeJS.Platform = process.platform,
): Promise<MicrophonePermissionResult> {
  if (platform === 'darwin') {
    const status = typeof prefs.getMediaAccessStatus === 'function' ? prefs.getMediaAccessStatus('microphone') : 'unknown';
    if (status === 'denied' || status === 'restricted') {
      return { granted: false, explicitlyDenied: true, status };
    }
    if (status === 'granted') {
      return { granted: true, explicitlyDenied: false, status };
    }
    const granted =
      status === 'not-determined' && typeof prefs.askForMediaAccess === 'function'
        ? await prefs.askForMediaAccess('microphone')
        : false;
    return { granted, explicitlyDenied: !granted, status };
  }

  let status = 'unknown';
  if (typeof prefs.getMediaAccessStatus === 'function') {
    try {
      status = prefs.getMediaAccessStatus('microphone');
    } catch {
      status = 'unknown';
    }
  }
  if (status === 'denied' || status === 'restricted') {
    return { granted: false, explicitlyDenied: true, status };
  }
  return { granted: true, explicitlyDenied: false, status };
}

// Run offline/import long-slice transcription sequentially so `previous` sentence context
// flows 100% continuously across every 20~45s slice without triggering ASR rate limits.
const OFFLINE_TRANSCRIBE_CONCURRENCY = 1;

export class MeetingService extends EventEmitter {
  private meetings: MeetingListItem[] = [];
  private activeMeeting: MeetingSession | null = null;
  private recording: MeetingActiveRecording | null = null;
  private progress = new Map<string, MeetingProgress>();

  private listener: BrowserWindow | null = null;
  private listenerContentsId: number | null = null;
  private listenerSession: Electron.Session | null = null;
  private opening = false;
  private startingSessionId: string | null = null;
  private startPromise: Promise<MeetingSession | null> | null = null;
  private startAbortRequested = false;
  private stopping = false;
  private stoppingMeetingId: string | null = null;
  private stopPromise: Promise<MeetingSession | null> | null = null;
  private skipFinalizeRequested = false;
  private shuttingDown = false;
  private openSeq = 0;
  private pendingOpenId: string | null = null;
  private deletedIds = new Set<string>();

  // Active recording runtime state (scoped per recording session)
  private recordingSession: MeetingSession | null = null;
  private recordingRuntime: ActiveRecordingRuntime | null = null;
  private micWriter: ActiveTrackWriter | null = null;
  private remoteWriter: ActiveTrackWriter | null = null;
  private slideTimeline: SlideTimelineMark[] = [];
  private pauseIntervals: PauseInterval[] = [];
  private micSpeaking = false;
  private remoteSpeaking = false;
  private saveTimer: NodeJS.Timeout | null = null;

  // Live presentation context synced from main.ts
  private ctx: MeetingPresentationContext = {
    isPresenting: false,
    deckId: null,
    deckName: null,
    slideIndex: null,
    slideTerms: [],
    projectId: null,
  };

  // Per-meeting short RMW metadata queue vs long-running pipeline queue & abort controllers
  private queues = new Map<string, Promise<unknown>>();
  private jobQueues = new Map<string, Promise<unknown>>();
  private jobControllers = new Map<string, AbortController>();

  constructor(
    private readonly window: { preload: string; page: PageName },
    private readonly wikiService: WikiService,
    private readonly llmCaller?: MeetingLlmCaller,
    private readonly transcribeFn: typeof transcribe = transcribe,
    private readonly retryDelayMs = 600,
    private readonly removeMeetingFn: typeof removeMeeting = removeMeeting,
  ) {
    super();
  }

  async init(): Promise<void> {
    const shouldSkip = (id: string) =>
      this.recordingSession?.id === id ||
      this.recording?.meetingId === id ||
      this.startingSessionId === id ||
      this.deletedIds.has(id) ||
      this.jobControllers.has(id);
    const { meetings, newestMeeting } = await recoverAndListMeetings({ shouldSkip });
    // Merge any concurrent startup session entries already in `this.meetings` (or actively recording)
    // instead of overwriting them with the recovered disk snapshot.
    const mergedById = new Map<string, MeetingListItem>();
    for (const item of meetings) {
      if (!this.deletedIds.has(item.id) && !isMeetingDeleted(item.id)) {
        mergedById.set(item.id, item);
      }
    }
    for (const existing of this.meetings) {
      if (!this.deletedIds.has(existing.id) && !isMeetingDeleted(existing.id)) {
        mergedById.set(existing.id, existing);
      }
    }
    if (
      this.recordingSession &&
      !this.deletedIds.has(this.recordingSession.id) &&
      !isMeetingDeleted(this.recordingSession.id)
    ) {
      mergedById.set(this.recordingSession.id, summarizeMeeting(this.recordingSession));
    }
    this.meetings = [...mergedById.values()].sort((a, b) => b.startedAt - a.startedAt);
    if (!this.activeMeeting && !this.recordingSession && this.meetings.length > 0) {
      const firstId = this.meetings[0].id;
      const loaded =
        newestMeeting && newestMeeting.id === firstId
          ? newestMeeting
          : await loadMeeting(firstId);
      if (
        !this.activeMeeting &&
        !this.recordingSession &&
        loaded &&
        !this.deletedIds.has(loaded.id) &&
        !isMeetingDeleted(loaded.id)
      ) {
        this.activeMeeting = loaded;
      }
    }
    this.changed();
  }

  state(): MeetingState {
    const progressObj: Record<string, MeetingProgress> = {};
    for (const [k, v] of this.progress.entries()) progressObj[k] = v;
    return {
      meetings: this.meetings,
      activeMeeting: this.activeMeeting,
      recording: this.recording,
      progress: progressObj,
    };
  }

  get isRecording(): boolean {
    return this.recording !== null;
  }

  get isBusy(): boolean {
    return this.recording !== null || this.recordingSession !== null || this.jobControllers.size > 0;
  }

  async reloadAfterStorageCleanup(): Promise<void> {
    this.meetings = (await listMeetings()).filter((m) => !this.deletedIds.has(m.id));
    if (this.activeMeeting) {
      const reloaded = await loadMeeting(this.activeMeeting.id);
      this.activeMeeting = reloaded && !this.deletedIds.has(reloaded.id) ? reloaded : null;
    }
    if (!this.activeMeeting && !this.recordingSession && this.meetings.length > 0) {
      const loaded = await loadMeeting(this.meetings[0].id);
      if (loaded && !this.deletedIds.has(loaded.id)) {
        this.activeMeeting = loaded;
      }
    }
    this.changed();
  }

  isListener(contents: Electron.WebContents): boolean {
    if (this.listener !== null && !this.listener.isDestroyed() && this.listener.webContents === contents) {
      return true;
    }
    return this.listenerContentsId !== null && contents.id === this.listenerContentsId;
  }

  setPresentationContext(next: Partial<MeetingPresentationContext>): void {
    this.setContext(next);
  }

  setContext(next: Partial<MeetingPresentationContext>): void {
    const prevSlide = this.ctx.slideIndex;
    const prevDeckId = this.ctx.deckId;
    this.ctx = { ...this.ctx, ...next };
    if (this.recording && this.recordingSession) {
      const session = this.recordingSession as PersistedMeetingSession;
      const projectConflict = Boolean(
        session.projectId && this.ctx.projectId && session.projectId !== this.ctx.projectId,
      );
      if (!session.deckId && this.ctx.isPresenting && !projectConflict && (this.ctx.deckId || this.ctx.deckName)) {
        session.deckId = this.ctx.deckId ?? null;
        session.deckName = this.ctx.deckName ?? null;
      }
      const sameBoundDeck = Boolean(
        !projectConflict &&
          ((session.deckId && this.ctx.deckId && session.deckId === this.ctx.deckId) ||
            (!session.deckId && this.ctx.isPresenting && session.deckName && this.ctx.deckName === session.deckName)),
      );
      if (sameBoundDeck) {
        this.recording.slideIndex = this.ctx.slideIndex;
        this.recording.deckName = session.deckName ?? this.ctx.deckName;
        if (this.ctx.slideIndex && (this.ctx.slideIndex !== prevSlide || this.ctx.deckId !== prevDeckId)) {
          const now = Date.now();
          this.slideTimeline.push({
            atMs: Math.max(0, now - this.recording.startedAt - this.currentRecordingPausedMs(now)),
            slideIndex: this.ctx.slideIndex,
          });
          session.slideTimeline = [...this.slideTimeline];
        }
        if (session.deckId && this.ctx.slideTerms.length > 0) {
          session.deckTerms = mergeDeckTerms(session.deckTerms, this.ctx.slideTerms);
        }
        this.changed();
      }
    }
  }

  async openMeeting(id: string | null): Promise<MeetingSession | null> {
    const seq = ++this.openSeq;
    if (!id) {
      this.pendingOpenId = null;
      this.activeMeeting = null;
      this.changed();
      return null;
    }
    if (!isSafeMeetingId(id) || this.deletedIds.has(id) || isMeetingDeleted(id)) {
      this.pendingOpenId = null;
      return null;
    }
    if (this.recordingSession?.id === id) {
      this.pendingOpenId = null;
      this.activeMeeting = this.recordingSession;
      this.changed();
      return this.activeMeeting;
    }
    this.pendingOpenId = id;
    try {
      const loaded = await loadMeeting(id);
      if (seq !== this.openSeq || this.deletedIds.has(id) || isMeetingDeleted(id)) return this.activeMeeting;
      this.activeMeeting = loaded;
      this.changed();
      return loaded;
    } finally {
      if (seq === this.openSeq) {
        this.pendingOpenId = null;
      }
    }
  }

  /**
   * Read-only lookup for a meeting session snapshot.
   * Never mutates `this.activeMeeting`, `this.openSeq`, or emits `changed`.
   */
  async peekMeeting(id: string): Promise<MeetingSession | null> {
    if (!id || !isSafeMeetingId(id) || this.deletedIds.has(id) || isMeetingDeleted(id)) {
      return null;
    }
    if (this.recordingSession?.id === id) {
      return cloneMeetingSessionSnapshot(this.recordingSession);
    }
    if (this.activeMeeting?.id === id) {
      return cloneMeetingSessionSnapshot(this.activeMeeting);
    }
    const loaded = await loadMeeting(id);
    if (!loaded || this.deletedIds.has(id) || isMeetingDeleted(id)) {
      return null;
    }
    return loaded;
  }

  // ── Recording Lifecycle (Online / Offline) ────────────────────────────────

  async toggleRecording(opts?: { mode?: 'online' | 'offline'; projectId?: string | null; title?: string }): Promise<MeetingState> {
    if (this.isRecording) {
      await this.stopRecording();
      return this.state();
    }
    const mode = opts?.mode ?? coachSettings().meetingDefaultMode ?? 'online';
    await this.startRecording({
      mode,
      projectId: opts?.projectId,
      title: opts?.title,
    });
    return this.state();
  }

  async startRecording(opts: {
    mode: 'online' | 'offline';
    projectId?: string | null;
    title?: string;
  }): Promise<MeetingSession | null> {
    if (this.shuttingDown || this.isRecording || this.opening || this.stopping) return this.recordingSession;
    this.opening = true;
    this.startAbortRequested = false;

    const runStart = async (): Promise<MeetingSession | null> => {
      let createdSessionId: string | null = null;
      try {
        // Request/verify microphone permission cleanly upfront (macOS TCC vs Windows privacy check)
        const micPerm = await ensureMicrophonePermission(systemPreferences);
        if (this.shuttingDown || this.startAbortRequested) return null;
        if (!micPerm.granted && opts.mode === 'offline') {
          this.notify('error', formatMicrophonePermissionError());
          return null;
        }

        const startedAt = Date.now();
        const projectId =
          opts.projectId !== undefined
            ? opts.projectId
            : this.ctx.isPresenting
              ? this.ctx.projectId
              : null;
        const bindDeck = shouldBindLiveDeckToRecording(projectId, this.ctx);
        const boundDeckId = bindDeck ? (this.ctx.deckId ?? undefined) : undefined;
        const boundDeckName = bindDeck ? (this.ctx.deckName ?? undefined) : undefined;
        const boundSlideIndex = bindDeck ? this.ctx.slideIndex : null;
        const session = await createMeeting({
          mode: opts.mode,
          status: 'recording',
          title: opts.title,
          projectId,
          deckId: boundDeckId,
          deckName: boundDeckName,
          startedAt,
        });
        createdSessionId = session.id;
        this.startingSessionId = session.id;
        if (this.shuttingDown || this.startAbortRequested || this.deletedIds.has(session.id)) {
          if (!this.deletedIds.has(session.id)) {
            await removeMeeting(session.id).catch(() => {});
          }
          await this.refreshList().catch(() => {});
          return null;
        }

        // Refresh list BEFORE publishing active recording handles/writers so a concurrent stopRecording()
        // during this await cannot race rollbackFailedStart() against runStop().
        await this.refreshList();
        if (this.shuttingDown || this.startAbortRequested || this.deletedIds.has(session.id)) {
          if (!this.deletedIds.has(session.id)) {
            await removeMeeting(session.id).catch(() => {});
          }
          await this.refreshList().catch(() => {});
          return null;
        }

        // No further awaits below: state assignment, writers, and listener setup happen atomically.
        this.openSeq += 1;
        this.pendingOpenId = null;
        this.deletedIds.delete(session.id);
        clearMeetingDeleted(session.id);
        this.recordingSession = session;
        this.slideTimeline = boundSlideIndex ? [{ atMs: 0, slideIndex: boundSlideIndex }] : [];
        this.pauseIntervals = [];
        const persistedSession = session as PersistedMeetingSession;
        persistedSession.slideTimeline = [...this.slideTimeline];
        if (bindDeck && boundDeckId && this.ctx.slideTerms.length > 0) {
          persistedSession.deckTerms = mergeDeckTerms(persistedSession.deckTerms, this.ctx.slideTerms);
        }
        this.recordingRuntime = {
          session: persistedSession,
          heardClips: [],
          lastTranscriptText: '',
          inFlightClips: new Set<Promise<void>>(),
          inFlightMeta: new Map<Promise<void>, { startMs: number; endMs: number; channel: 'mic' | 'remote' }>(),
          queuedClips: [],
          hotwordCache: null,
          abortController: new AbortController(),
        };
        this.activeMeeting = session;
        this.micSpeaking = false;
        this.remoteSpeaking = false;

        // Open streaming PCM write files immediately so every audio frame hits disk
        this.micWriter = this.createTrackWriter(meetingRawPcmPath(session.id, 'mic'), 'mic');
        this.remoteWriter = opts.mode === 'online' ? this.createTrackWriter(meetingRawPcmPath(session.id, 'remote'), 'remote') : null;

        this.recording = {
          meetingId: session.id,
          mode: opts.mode,
          phase: 'starting',
          startedAt,
          paused: false,
          pausedAt: null,
          pausedTotalMs: 0,
          speaking: false,
          systemAudioError: null,
          error: null,
          pendingClips: 0,
          slideIndex: boundSlideIndex,
          deckName: boundDeckName ?? null,
        };

        if (this.listener && !this.listener.isDestroyed()) {
          this.listener.destroy();
        }
        const listener = new BrowserWindow({
          show: false,
          width: 320,
          height: 200,
          skipTaskbar: true,
          webPreferences: {
            preload: this.window.preload,
            contextIsolation: true,
            sandbox: true,
            nodeIntegration: false,
            backgroundThrottling: false,
          },
        });
        this.listener = listener;
        this.listenerContentsId = listener.webContents.id;
        if (opts.mode === 'online') {
          // Loopback system audio strictly for this listener's mainFrame only.
          this.listenerSession = listener.webContents.session;
          listener.webContents.session.setDisplayMediaRequestHandler((request, callback) => {
            if (this.listener !== listener || listener.isDestroyed() || request.frame !== listener.webContents.mainFrame) {
              callback({});
              return;
            }
            callback({ video: request.frame ?? undefined, audio: 'loopback' });
          });
        }
        let exitHandled = false;
        const onUnexpectedListenerExit = () => {
          if (exitHandled) return;
          exitHandled = true;
          if (!listener.isDestroyed()) {
            listener.destroy();
          }
          if (this.listener === listener) {
            this.listener = null;
          }
          if (!this.stopping && !this.shuttingDown && this.recording?.meetingId === session.id) {
            console.warn('[meeting] listener exited unexpectedly; stopping recording cleanly');
            void this.stopRecording().catch((err) => console.warn('[meeting] recovery stop failed:', err));
          }
        };
        listener.on('closed', onUnexpectedListenerExit);
        listener.webContents.on('render-process-gone', onUnexpectedListenerExit);
        void loadPage(listener, this.window.page, {
          device: coachSettings().deviceId,
          mode: opts.mode,
        }).catch((err) => {
          const msg = tr('录音监听页加载失败：{0}', errorMessage(err));
          console.warn('[meeting]', msg);
          if (this.recording?.meetingId === session.id) {
            this.onListenerError(msg);
          }
        });

        // Periodically flush session.json during long recordings (every 8s)
        this.saveTimer = setInterval(() => {
          void this.flushRecordingSessionSnapshot();
        }, 8000);

        this.changed();
        return session;
      } catch (err) {
        await this.rollbackFailedStart();
        if (createdSessionId && !this.deletedIds.has(createdSessionId)) {
          await removeMeeting(createdSessionId).catch(() => {});
          await this.refreshList().catch(() => {});
        }
        throw err;
      } finally {
        if (createdSessionId && this.startingSessionId === createdSessionId) {
          this.startingSessionId = null;
        }
        this.opening = false;
        this.startPromise = null;
      }
    };

    const p = runStart();
    this.startPromise = p;
    return p;
  }

  private clearDisplayMediaHandler(): void {
    const sess = this.listenerSession;
    this.listenerSession = null;
    if (sess && typeof sess.setDisplayMediaRequestHandler === 'function') {
      try {
        sess.setDisplayMediaRequestHandler(null);
      } catch {
        // session may already be destroyed
      }
    }
  }

  private async rollbackFailedStart(): Promise<void> {
    if (this.saveTimer) {
      clearInterval(this.saveTimer);
      this.saveTimer = null;
    }
    this.clearDisplayMediaHandler();
    const win = this.listener;
    this.listener = null;
    this.listenerContentsId = null;
    if (win && !win.isDestroyed()) {
      win.destroy();
    }
    const mic = this.micWriter;
    const remote = this.remoteWriter;
    this.micWriter = null;
    this.remoteWriter = null;
    this.recording = null;
    this.recordingSession = null;
    this.recordingRuntime?.abortController.abort();
    this.recordingRuntime = null;
    this.slideTimeline = [];
    this.pauseIntervals = [];
    await Promise.all([closeWriter(mic), closeWriter(remote)]);
  }

  onListenerReady(): void {
    if (!this.recording) return;
    this.recording.phase = 'recording';
    this.recording.error = null;
    if (this.recording.paused && this.listener && !this.listener.isDestroyed()) {
      this.listener.webContents.send('listen:set-paused', true);
    }
    this.changed();
  }

  onListenerError(message: string): void {
    if (!this.recording) return;
    if (this.recording.phase === 'starting') {
      void this.abortFailedStartingRecording(message).catch((err) => {
        console.warn('[meeting] fatal start abort failed:', errorMessage(err));
      });
      return;
    }
    this.recording.error = message;
    this.notify('error', message);
    this.changed();
  }

  /**
   * Cleanly tears down a recording whose audio capture failed before ever reaching `'recording'`
   * (prevents permanent `'starting'` UI deadlock and leaked BrowserWindow / PCM WriteStreams / saveTimer).
   */
  private abortFailedStartingRecording(message: string): Promise<MeetingSession | null> {
    if (this.stopPromise) return this.stopPromise;
    const session = this.recordingSession;
    const runtime = this.recordingRuntime;
    const win = this.listener;
    const micWriter = this.micWriter;
    const remoteWriter = this.remoteWriter;

    this.stopping = true;
    this.stoppingMeetingId = session?.id ?? null;
    if (this.saveTimer) {
      clearInterval(this.saveTimer);
      this.saveTimer = null;
    }
    this.listener = null;
    this.listenerContentsId = null;
    this.clearDisplayMediaHandler();
    if (win && !win.isDestroyed()) {
      win.destroy();
    }
    this.micWriter = null;
    this.remoteWriter = null;
    this.recording = null;
    this.recordingSession = null;
    runtime?.abortController.abort();
    if (runtime) runtime.queuedClips = [];
    this.recordingRuntime = null;
    this.slideTimeline = [];
    this.pauseIntervals = [];

    this.notify('error', message);
    this.changed();

    let p: Promise<MeetingSession | null> | null = null;
    p = (async (): Promise<MeetingSession | null> => {
      try {
        await Promise.all([closeWriter(micWriter), closeWriter(remoteWriter)]);
        if (!session || this.deletedIds.has(session.id) || isMeetingDeleted(session.id)) return null;
        if ((micWriter?.bytesWritten ?? 0) === 0 && micWriter?.path) {
          await rm(micWriter.path, { force: true }).catch(() => {});
        }
        if ((remoteWriter?.bytesWritten ?? 0) === 0 && remoteWriter?.path) {
          await rm(remoteWriter.path, { force: true }).catch(() => {});
        }
        const hasRaw = (micWriter?.bytesWritten ?? 0) > 0 || (remoteWriter?.bytesWritten ?? 0) > 0;
        session.endedAt = Date.now();
        session.status = 'failed';
        session.error = message;
        session.recoveredPcm = hasRaw || undefined;
        return await this.enqueue(session.id, () => this.commitSession(session));
      } finally {
        this.stopping = false;
        if (this.stopPromise === p) {
          this.stopPromise = null;
          this.stoppingMeetingId = null;
        }
      }
    })();
    this.stopPromise = p;
    return p;
  }

  onSystemAudio(problem: string | null): void {
    if (!this.recording) return;
    this.recording.systemAudioError = problem;
    this.changed();
  }

  private pausedMsBefore(ts: number): number {
    if (!this.recording && this.pauseIntervals.length === 0) return 0;
    const intervals = this.pauseIntervals.map((iv) => ({
      start: iv.end === null && this.recording?.paused && this.recording.pausedAt ? this.recording.pausedAt : iv.start,
      end: iv.end,
    }));
    const fallbackPausedTotalMs = this.recording?.pausedTotalMs ?? 0;
    const fallbackPausedAt = this.recording?.paused ? (this.recording.pausedAt ?? null) : null;
    return computePausedMsBefore(intervals, ts, fallbackPausedTotalMs, fallbackPausedAt);
  }

  private currentRecordingPausedMs(now = Date.now()): number {
    if (!this.recording) return 0;
    return this.pausedMsBefore(now);
  }

  pauseRecording(): MeetingState {
    if (!this.recording || this.recording.paused || this.stopping) return this.state();
    const now = Date.now();
    this.recording.paused = true;
    this.recording.pausedAt = now;
    this.pauseIntervals.push({ start: now, end: null });
    this.recording.speaking = false;
    this.micSpeaking = false;
    this.remoteSpeaking = false;
    if (this.listener && !this.listener.isDestroyed()) {
      this.listener.webContents.send('listen:set-paused', true);
    }
    this.changed();
    return this.state();
  }

  resumeRecording(): MeetingState {
    if (!this.recording || !this.recording.paused || this.stopping) return this.state();
    const now = Date.now();
    const openInterval = this.pauseIntervals.length > 0 ? this.pauseIntervals[this.pauseIntervals.length - 1] : null;
    const pauseStart = this.recording.pausedAt ?? (openInterval && openInterval.end === null ? openInterval.start : null);
    if (pauseStart !== null) {
      this.recording.pausedTotalMs = (this.recording.pausedTotalMs ?? 0) + Math.max(0, now - pauseStart);
      if (openInterval && openInterval.end === null) {
        openInterval.start = pauseStart;
        openInterval.end = Math.max(pauseStart, now);
      } else {
        this.pauseIntervals.push({ start: pauseStart, end: Math.max(pauseStart, now) });
      }
    }
    this.recording.paused = false;
    this.recording.pausedAt = null;
    if (this.listener && !this.listener.isDestroyed()) {
      this.listener.webContents.send('listen:set-paused', false);
    }
    this.changed();
    return this.state();
  }

  async discardRecording(): Promise<boolean> {
    if (this.opening) {
      this.startAbortRequested = true;
      if (this.startPromise) {
        await this.startPromise.catch(() => null);
      }
    }
    const targetId =
      this.recording?.meetingId ?? this.recordingSession?.id ?? this.startingSessionId ?? this.stoppingMeetingId;
    if (!targetId) return false;
    this.deletedIds.add(targetId);
    markMeetingDeleted(targetId);
    this.openSeq += 1;
    this.pendingOpenId = null;
    try {
      if (this.recording?.meetingId === targetId || this.recordingSession?.id === targetId) {
        await this.stopRecording({ skipFinalize: true });
      } else if (this.stopPromise && (!this.stoppingMeetingId || this.stoppingMeetingId === targetId)) {
        this.skipFinalizeRequested = true;
        await this.stopPromise.catch(() => {});
      }
      this.abortMeetingJob(targetId);
      const pendingJob = this.jobQueues.get(targetId);
      if (pendingJob) {
        await pendingJob.catch(() => {});
      }
    } catch (err) {
      this.deletedIds.delete(targetId);
      clearMeetingDeleted(targetId);
      throw err;
    }
    return this.enqueue(targetId, async () => {
      const rollbackDiscardFailure = async (): Promise<false> => {
        this.deletedIds.delete(targetId);
        clearMeetingDeleted(targetId);
        const existing = await loadMeeting(targetId).catch(() => null);
        if (existing && existing.status === 'recording') {
          const hasRaw = hasRawPcmFilesSync(targetId);
          existing.recoveredPcm = hasRaw || undefined;
          existing.status = 'failed';
          existing.endedAt = existing.endedAt ?? Date.now();
          existing.error = tr('丢弃录音失败，录音文件仍保留在本地');
          await saveMeeting(existing).catch(() => {});
        }
        await this.refreshList().catch(() => {});
        this.activeMeeting = existing ?? (await loadMeeting(targetId).catch(() => null));
        this.notify('error', tr('丢弃录音失败，音频文件仍保留在本地，请重试'));
        this.changed();
        return false;
      };

      try {
        const removed = await this.removeMeetingFn(targetId);
        if (!removed) {
          return await rollbackDiscardFailure();
        }
        this.progress.delete(targetId);
        await this.refreshList();
        if (this.activeMeeting?.id === targetId) {
          this.activeMeeting = this.meetings.length > 0 ? await loadMeeting(this.meetings[0].id) : null;
        }
        this.notify('info', tr('已丢弃本次录音'));
        this.changed();
        return true;
      } catch {
        return await rollbackDiscardFailure();
      }
    });
  }

  onVoice(mic: boolean, system: boolean): void {
    if (this.recording?.paused) return;
    this.micSpeaking = mic;
    this.remoteSpeaking = system;
    if (!this.recording) return;
    const speaking = mic || system;
    if (this.recording.speaking !== speaking) {
      this.recording.speaking = speaking;
      this.changed();
    }
  }

  onPcmChunk(payload: PcmChunkPayload): void {
    if (!this.recordingSession || !payload?.pcm) return;
    // Drop chunks started strictly after pause (while still allowing the synchronous pre-pause buffer flush).
    if (this.recording?.paused && this.recording.pausedAt && payload.startedAt > this.recording.pausedAt + 1500) {
      return;
    }
    const writer = payload.channel === 'remote' ? this.remoteWriter : this.micWriter;
    if (!writer || writer.failed || writer.stream.destroyed || writer.stream.writableEnded) return;
    const buf = Buffer.from(payload.pcm);
    if (buf.byteLength === 0) return;
    if (writer.firstChunkAt === null || writer.firstChunkActiveOffsetMs === null || writer.firstChunkActiveOffsetMs === undefined) {
      const chunkTs = payload.startedAt || Date.now();
      const startedAt = this.recording?.startedAt ?? this.recordingSession.startedAt;
      const activeOffsetMs = Math.max(0, chunkTs - startedAt - this.pausedMsBefore(chunkTs));
      writer.firstChunkAt = chunkTs;
      writer.firstChunkActiveOffsetMs = activeOffsetMs;
      const persisted = this.recordingSession as PersistedMeetingSession;
      persisted.trackOffsets = {
        ...persisted.trackOffsets,
        ...(writer.channel === 'remote'
          ? { remoteFirstChunkAt: chunkTs, remoteFirstChunkActiveOffsetMs: activeOffsetMs }
          : { micFirstChunkAt: chunkTs, micFirstChunkActiveOffsetMs: activeOffsetMs }),
      };
    }
    writer.bytesWritten += buf.byteLength;
    writer.stream.write(buf);
  }

  onClip(clip: AudioClip): void {
    if (!this.recording || !this.recordingSession || !this.recordingRuntime) return;
    if (this.recording.mode !== 'online') return; // Offline mode does zero real-time ASR
    if (this.recording.paused && this.recording.pausedAt && clip.startedAt > this.recording.pausedAt + 1500) {
      return;
    }
    const runtime = this.recordingRuntime;
    const session = runtime.session;
    const channel: 'mic' | 'remote' = clip.channel === 'remote' ? 'remote' : 'mic';
    const pausedBeforeStart = this.pausedMsBefore(clip.startedAt);
    const clipEndWall = clip.spokeUntil ?? clip.endedAt;
    const pausedBeforeEnd = this.pausedMsBefore(clipEndWall);
    const startMs = Math.max(0, clip.startedAt - session.startedAt - pausedBeforeStart);
    const endMs = Math.max(startMs + 200, clipEndWall - session.startedAt - pausedBeforeEnd);
    const slideAtClip = this.slideAtTime(startMs);
    const item: OnlineQueuedClip = { clip, channel, slideAtClip, startMs, endMs };

    if (runtime.inFlightClips.size >= ONLINE_ASR_CONCURRENCY) {
      if (runtime.queuedClips.length >= ONLINE_ASR_MAX_QUEUED) {
        const dropped = runtime.queuedClips.shift();
        if (dropped) {
          appendFailedRange(session, {
            startMs: dropped.startMs,
            endMs: dropped.endMs,
            error: tr('实时转写队列拥堵，已跳过该片段'),
            channel: dropped.channel,
          });
        }
      }
      runtime.queuedClips.push(item);
      this.syncPendingClips();
      return;
    }

    this.dispatchOnlineClip(runtime, item);
  }

  private dispatchOnlineClip(runtime: ActiveRecordingRuntime, item: OnlineQueuedClip): void {
    const { clip, channel, slideAtClip, startMs, endMs } = item;
    const session = runtime.session;
    const signal = runtime.abortController.signal;

    const task = (async () => {
      try {
        const terms = await this.collectCachedHotwords(runtime, session);
        if (this.recordingSession !== session || signal.aborted) return;
        const wav = encodeWav(clip.pcm, clip.sampleRate);
        let text = '';
        let lastErr: unknown = null;
        for (let attempt = 0; attempt < 2; attempt++) {
          if (this.recordingSession !== session || signal.aborted) return;
          try {
            text = await this.transcribeFn(
              wav,
              {
                terms,
                previous: runtime.lastTranscriptText,
              },
              coachSettings(),
              signal,
            );
            lastErr = null;
            break;
          } catch (err) {
            if (this.recordingSession !== session || signal.aborted) return;
            lastErr = err;
            if (attempt === 0 && isRetryableAsrError(err)) {
              await delayAbortable(this.retryDelayMs, signal);
              continue;
            }
            throw err;
          }
        }
        if (lastErr !== null) throw lastErr;
        if (this.recordingSession !== session || signal.aborted) return;

        // Clear any earlier transient live-ASR error banner once a subsequent clip succeeds
        if (this.recording && this.recording.meetingId === session.id && runtime.transientAsrError && this.recording.error === runtime.transientAsrError) {
          runtime.transientAsrError = undefined;
          this.recording.error = null;
        }
        if (!text) {
          this.changed();
          return;
        }
        const outcome = mergeOnlineTranscriptClip(session.segments, runtime.heardClips, {
          channel,
          startedAt: clip.startedAt,
          endedAt: clip.endedAt,
          startMs,
          endMs,
          text,
          slideIndex: slideAtClip,
        });
        if (outcome === 'dropped') {
          this.changed();
          return;
        }

        runtime.lastTranscriptText = text;
        session.durationMs = Math.max(session.durationMs, endMs);
        if (this.activeMeeting?.id === session.id) {
          this.activeMeeting = { ...session, segments: [...session.segments] };
        }
        this.changed();
      } catch (err) {
        if (this.recordingSession !== session || signal.aborted) {
          return;
        }
        const msg = errorMessage(err);
        appendFailedRange(session, {
          startMs,
          endMs,
          error: msg,
          channel,
        });
        if (this.activeMeeting?.id === session.id) {
          this.activeMeeting = {
            ...session,
            failedRanges: session.failedRanges ? [...session.failedRanges] : undefined,
          };
        }
        if (this.recording && this.recording.meetingId === session.id) {
          runtime.transientAsrError = tr('实时转写异常：{0}', msg);
          this.recording.error = runtime.transientAsrError;
          this.changed();
        }
      }
    })();

    runtime.inFlightClips.add(task);
    runtime.inFlightMeta.set(task, { startMs, endMs, channel });
    this.syncPendingClips();
    void task.finally(() => {
      runtime.inFlightClips.delete(task);
      runtime.inFlightMeta.delete(task);
      if (this.recordingSession === session && !signal.aborted) {
        while (runtime.inFlightClips.size < ONLINE_ASR_CONCURRENCY && runtime.queuedClips.length > 0) {
          const next = runtime.queuedClips.shift()!;
          this.dispatchOnlineClip(runtime, next);
        }
      }
      this.syncPendingClips();
    });
  }

  async addBookmark(note = ''): Promise<MeetingSession | null> {
    if (!this.recording || !this.recordingSession) return null;
    const now = Date.now();
    const atMs = Math.max(0, now - this.recording.startedAt - this.currentRecordingPausedMs(now));
    const session = this.recordingSession;
    const slideIndex = this.recording.slideIndex ?? null;
    return this.enqueue(session.id, async () => {
      if (this.deletedIds.has(session.id) || isMeetingDeleted(session.id)) {
        return null;
      }
      session.bookmarks.push({
        id: newMeetingItemId('bm'),
        atMs,
        note: note.trim() || tr('重点时刻'),
        slideIndex,
      });
      // Also star the most recent segment within 12s if in online mode
      const recent = [...session.segments].reverse().find((s) => Math.abs(atMs - s.startMs) <= 12_000);
      if (recent) recent.starred = true;
      const saved = await this.commitSession(session);
      if (this.deletedIds.has(session.id) || isMeetingDeleted(session.id)) {
        return null;
      }
      return saved;
    });
  }

  async stopRecording(opts: { skipFinalize?: boolean } = {}): Promise<MeetingSession | null> {
    if (this.opening) {
      this.startAbortRequested = true;
      if (this.startPromise) {
        await this.startPromise.catch(() => null);
      }
    }
    if (this.stopPromise) {
      if (opts.skipFinalize) {
        this.skipFinalizeRequested = true;
        this.recordingRuntime?.abortController.abort();
      }
      return this.stopPromise;
    }
    if (!this.recording || !this.recordingSession) return this.activeMeeting;
    this.stopping = true;
    this.stoppingMeetingId = this.recordingSession.id;
    this.skipFinalizeRequested = Boolean(opts.skipFinalize);

    const runStop = async (): Promise<MeetingSession | null> => {
      const session = this.recordingSession!;
      const runtime = this.recordingRuntime;
      const mode = this.recording!.mode;
      const startedAt = this.recording!.startedAt;
      const pauseIntervalsSnapshot: PauseInterval[] = this.pauseIntervals.map((iv) => ({
        start: iv.end === null && this.recording?.paused && this.recording.pausedAt ? this.recording.pausedAt : iv.start,
        end: iv.end,
      }));
      const fallbackPausedTotalMs = this.recording!.pausedTotalMs ?? 0;
      const fallbackPausedAt = this.recording!.paused ? (this.recording!.pausedAt ?? null) : null;
      const pausedBeforeAtStop = (ts: number) =>
        computePausedMsBefore(pauseIntervalsSnapshot, ts, fallbackPausedTotalMs, fallbackPausedAt);
      const slideMarks = [...this.slideTimeline];
      const micWriter = this.micWriter;
      const remoteWriter = this.remoteWriter;
      let shouldFinalize = false;

      try {
        if (this.saveTimer) {
          clearInterval(this.saveTimer);
          this.saveTimer = null;
        }

        // Keep `listenerContentsId` set across the 260ms grace window so final `pagehide`/`beforeunload`
        // PCM flushes (`listen:pcm`) still pass `isListener()` even after `'closed'` fires.
        const win = this.listener;
        const winContentsId = win && !win.isDestroyed() ? win.webContents.id : this.listenerContentsId;
        if (winContentsId !== null) {
          this.listenerContentsId = winContentsId;
        }
        if (win && !win.isDestroyed()) {
          win.close();
          await delay(260);
          if (!win.isDestroyed()) {
            win.destroy();
          }
        }
        if (this.listener === win) {
          this.listener = null;
        }
        if (this.listenerContentsId === winContentsId) {
          this.listenerContentsId = null;
        }
        this.clearDisplayMediaHandler();

        await Promise.all([closeWriter(micWriter), closeWriter(remoteWriter)]);
        this.micWriter = null;
        this.remoteWriter = null;
        this.recording = null;

        // Wait briefly for any in-flight/queued online ASR clips to land while `this.recordingSession` still matches `session`
        // (skip long wait on app quit or immediate delete).
        if (!this.skipFinalizeRequested && runtime && (runtime.inFlightClips.size > 0 || runtime.queuedClips.length > 0)) {
          const drainDeadline = Date.now() + 6000;
          while (
            !this.skipFinalizeRequested &&
            (runtime.inFlightClips.size > 0 || runtime.queuedClips.length > 0) &&
            Date.now() < drainDeadline
          ) {
            const remainingMs = Math.max(10, drainDeadline - Date.now());
            const batch = [...runtime.inFlightClips];
            if (batch.length === 0) break;
            await Promise.race([Promise.allSettled(batch), delay(remainingMs)]);
          }
        }

        // Preserve any unfinished/aborted live clips as failedRanges (including skipFinalize on app quit)
        // so the user can re-transcribe them from audio.m4a or recovered raw PCM on next launch
        if (runtime) {
          const unfinishedReason = this.skipFinalizeRequested
            ? tr('应用退出时实时转写尚未完成')
            : tr('录音结束时实时转写尚未完成');
          for (const meta of runtime.inFlightMeta.values()) {
            appendFailedRange(session, {
              startMs: meta.startMs,
              endMs: meta.endMs,
              error: unfinishedReason,
              channel: meta.channel,
            });
          }
          for (const queued of runtime.queuedClips) {
            appendFailedRange(session, {
              startMs: queued.startMs,
              endMs: queued.endMs,
              error: unfinishedReason,
              channel: queued.channel,
            });
          }
          runtime.queuedClips = [];
        }

        runtime?.abortController.abort();
        if (this.recordingSession === session) {
          this.recordingSession = null;
        }
        if (this.recordingRuntime === runtime) {
          this.recordingRuntime = null;
        }
        this.slideTimeline = [];
        this.pauseIntervals = [];

        if (this.deletedIds.has(session.id) || isMeetingDeleted(session.id)) {
          return null;
        }

        const endedAt = Date.now();
        const pausedTotalMsAtStop = pausedBeforeAtStop(endedAt);
        session.endedAt = endedAt;

        // Calibrate timestamps to the actual 0-second mark of the captured audio stream on the active timeline
        const micOffsetMs = resolveWriterActiveOffsetMs(micWriter, startedAt, pausedBeforeAtStop);
        const remoteOffsetMs = resolveWriterActiveOffsetMs(remoteWriter, startedAt, pausedBeforeAtStop);
        if (micWriter && micOffsetMs !== null) {
          micWriter.firstChunkActiveOffsetMs = micOffsetMs;
        }
        if (remoteWriter && remoteOffsetMs !== null) {
          remoteWriter.firstChunkActiveOffsetMs = remoteOffsetMs;
        }
        const firstOffsetCandidates = [micOffsetMs, remoteOffsetMs].filter(
          (t): t is number => typeof t === 'number' && Number.isFinite(t) && t >= 0,
        );
        const originShiftMs = firstOffsetCandidates.length > 0 ? Math.min(...firstOffsetCandidates) : 0;
        calibrateSessionTimestamps(session, originShiftMs, slideMarks);
        const effectiveShiftMs = originShiftMs > 150 ? originShiftMs : 0;
        const calibratedWallMs = Math.max(0, endedAt - startedAt - pausedTotalMsAtStop - effectiveShiftMs);
        const maxSegEndMs = session.segments.reduce((m, s) => Math.max(m, s.endMs), 0);
        session.durationMs = Math.max(calibratedWallMs, maxSegEndMs);
        const persisted = session as PersistedMeetingSession;
        persisted.slideTimeline = slideMarks.length > 0 ? slideMarks : undefined;
        if (
          micOffsetMs !== null ||
          remoteOffsetMs !== null ||
          micWriter?.firstChunkAt ||
          remoteWriter?.firstChunkAt
        ) {
          persisted.trackOffsets = {
            ...(micWriter?.firstChunkAt ? { micFirstChunkAt: micWriter.firstChunkAt } : {}),
            ...(remoteWriter?.firstChunkAt ? { remoteFirstChunkAt: remoteWriter.firstChunkAt } : {}),
            ...(micOffsetMs !== null ? { micFirstChunkActiveOffsetMs: micOffsetMs } : {}),
            ...(remoteOffsetMs !== null ? { remoteFirstChunkActiveOffsetMs: remoteOffsetMs } : {}),
          };
        }

        if (this.skipFinalizeRequested) {
          // Quitting mid-recording: leave raw PCM safely flushed on disk without spawning afconvert,
          // so the next app launch can recover and transcode cleanly without corrupting audio.m4a.
          const hasRaw = (micWriter?.bytesWritten ?? 0) > 0 || (remoteWriter?.bytesWritten ?? 0) > 0;
          session.recoveredPcm = hasRaw || undefined;
          session.status = hasRaw ? 'failed' : session.segments.length > 0 ? 'ready' : 'failed';
          session.error = hasRaw
            ? session.segments.length > 0 && session.failedRanges && session.failedRanges.length > 0
              ? tr('上次录音在退出应用前已安全保存原始音频，可点击「补转失败时段」或「重新转写」完成整理')
              : tr('上次录音在退出应用前已安全保存原始音频，可点击「重新转写」完成整理')
            : session.segments.length > 0
              ? null
              : tr('录音未采集到有效音频');
          if (!this.deletedIds.has(session.id) && !isMeetingDeleted(session.id)) {
            await this.enqueue(session.id, () => this.commitSession(session));
          }
          return session;
        }

        // Move to transcribing/processing immediately and release stopping lock
        session.status = mode === 'offline' ? 'transcribing' : 'processing';
        session.error = null;
        if (this.deletedIds.has(session.id) || isMeetingDeleted(session.id)) {
          return null;
        }
        await this.enqueue(session.id, () => this.commitSession(session));
        shouldFinalize = !this.deletedIds.has(session.id) && !isMeetingDeleted(session.id) && !this.skipFinalizeRequested;
        return session;
      } finally {
        this.stopping = false;
        this.stopPromise = null;
        this.stoppingMeetingId = null;
        this.skipFinalizeRequested = false;
        if (shouldFinalize) {
          // Run audio archival + (offline) transcription + LLM post-processing asynchronously
          void this.finalizeRecordedSession(session.id, mode, startedAt, micWriter, remoteWriter, slideMarks);
        }
      }
    };

    this.stopPromise = runStop();
    return this.stopPromise;
  }

  // ── External Audio Import ──────────────────────────────────────────────────

  async importAudioFile(
    filePath: string,
    opts: { projectId?: string | null; title?: string } = {},
  ): Promise<MeetingSession> {
    const resolvedPath = path.resolve(filePath);
    const ext = path.extname(resolvedPath).toLowerCase();
    if (!SUPPORTED_IMPORT_AUDIO_EXTS.has(ext)) {
      throw new Error(tr('暂不支持该音频格式（{0}），支持 m4a / mp3 / wav / aac / mp4 / flac', ext || tr('未知')));
    }
    const st = await stat(resolvedPath);
    if (!st.isFile()) {
      throw new Error(tr('请选择有效的本地音频文件'));
    }
    if (st.size > MAX_IMPORT_AUDIO_BYTES) {
      throw new Error(tr('音频文件过大（上限 {0} MB），建议先压缩或分段后再导入', Math.round(MAX_IMPORT_AUDIO_BYTES / 1048576)));
    }
    const baseName = path.basename(resolvedPath, ext).trim();
    const session = await createMeeting({
      mode: 'import',
      status: 'transcribing',
      title: opts.title?.trim() || baseName || undefined,
      projectId: opts.projectId ?? null,
      startedAt: Date.now(),
    });
    this.openSeq += 1;
    this.pendingOpenId = null;
    this.activeMeeting = session;
    await this.refreshList();
    this.changed();

    void this.runImportPipeline(session.id, resolvedPath);
    return session;
  }

  // ── Post-processing, Retry & Editing ───────────────────────────────────────

  private isActiveRecordingMeeting(meetingId: string): boolean {
    return (
      this.recording?.meetingId === meetingId ||
      this.recordingSession?.id === meetingId ||
      this.startingSessionId === meetingId ||
      this.stoppingMeetingId === meetingId
    );
  }

  async retranscribe(meetingId: string, options?: { onlyFailed?: boolean }): Promise<MeetingSession | null> {
    if (this.isActiveRecordingMeeting(meetingId)) {
      this.notify('warning', tr('该会议正在录音中，请先结束录音后再重新转写'));
      return null;
    }
    return this.runAbortableJob(meetingId, async (signal) => {
      if (this.isActiveRecordingMeeting(meetingId) || signal.aborted) return null;
      const session = (await loadMeeting(meetingId)) as PersistedMeetingSession | null;
      if (!session || signal.aborted) return null;
      const defaultM4aPath = meetingAudioPath(session.id, 'audio.m4a');
      const defaultWavPath = meetingAudioPath(session.id, 'audio.wav');
      const audioPath = session.audioFileName
        ? meetingAudioPath(session.id, session.audioFileName)
        : existsSync(defaultM4aPath)
          ? defaultM4aPath
          : existsSync(defaultWavPath)
            ? defaultWavPath
            : defaultM4aPath;
      const rawMic = meetingRawPcmPath(session.id, 'mic');
      const rawRemote = meetingRawPcmPath(session.id, 'remote');
      const rawMix = meetingRawPcmPath(session.id, 'mix');
      const tmpWav = path.resolve(os.tmpdir(), `aside-retrans-${process.pid}-${randomBytes(4).toString('hex')}.wav`);
      const persistedSlideMarks = Array.isArray(session.slideTimeline) ? session.slideTimeline : [];

      let wavInfo: WavFileInfo | null = null;
      try {
        try {
          if (existsSync(audioPath)) {
            this.setProgress(session.id, { stage: 'encoding', done: 0, total: 1, label: tr('正在解码录音音频…') });
            wavInfo = await decodeAudioFileToWavFile(audioPath, tmpWav, {
              signal,
              preserveStereo: session.mode === 'online',
            });
            if (signal.aborted) {
              this.clearProgress(session.id);
              return null;
            }
            if (wavInfo.durationMs > 0) {
              session.durationMs = wavInfo.durationMs;
            }
          } else if (existsSync(rawMic) || existsSync(rawRemote) || existsSync(rawMix)) {
            this.setProgress(session.id, { stage: 'encoding', done: 0, total: 1, label: tr('正在恢复并封装残留录音…') });
            const trackStarts = resolveMixTrackStartMs(null, null, session.trackOffsets);
            wavInfo = await mixRawPcmFilesToWav({
              micPath: rawMic,
              remotePath: rawRemote,
              mixPath: rawMix,
              micStartMs: trackStarts.micStartMs,
              remoteStartMs: trackStarts.remoteStartMs,
              outWavPath: tmpWav,
              sampleRate: MEETING_SAMPLE_RATE,
              stereo: session.mode === 'online',
              signal,
            });
            if (signal.aborted) {
              this.clearProgress(session.id);
              return null;
            }
            if (wavInfo && wavInfo.totalSamples > 0) {
              const transcoder = resolveAudioTranscoder();
              if (transcoder) {
                const outM4a = meetingAudioPath(session.id, 'audio.m4a');
                const enc = await encodePcm16ToM4a(
                  { wavPath: wavInfo.wavPath, durationMs: wavInfo.durationMs },
                  outM4a,
                  wavInfo.sampleRate,
                  { signal },
                );
                if (signal.aborted) {
                  this.clearProgress(session.id);
                  return null;
                }
                session.hasAudio = true;
                session.audioFileName = 'audio.m4a';
                session.audioUrl = meetingAudioUrl(session.id, 'audio.m4a');
                if (enc.durationMs > 0) {
                  session.durationMs = enc.durationMs;
                }
              } else {
                const outWav = meetingAudioPath(session.id, 'audio.wav');
                await copyWavAtomically(wavInfo.wavPath, outWav, signal);
                if (signal.aborted) {
                  this.clearProgress(session.id);
                  return null;
                }
                session.hasAudio = true;
                session.audioFileName = 'audio.wav';
                session.audioUrl = meetingAudioUrl(session.id, 'audio.wav');
                if (wavInfo.durationMs > 0) {
                  session.durationMs = wavInfo.durationMs;
                }
              }
              session.recoveredPcm = undefined;
              session.trackOffsets = undefined;
              // Persist audio metadata BEFORE deleting raw PCM files so crash/abort cannot lose audio linkage
              await this.commitPipelineSession(session);
              await Promise.all([
                rm(rawMic, { force: true }).catch(() => {}),
                rm(rawRemote, { force: true }).catch(() => {}),
                rm(rawMix, { force: true }).catch(() => {}),
              ]);
            }
          }
        } catch (err) {
          this.clearProgress(session.id);
          if (signal.aborted) {
            return null;
          }
          session.status = 'failed';
          if (!session.hasAudio && hasRawPcmFilesSync(session.id)) {
            session.recoveredPcm = true;
          }
          session.error = tr('音频解码或封装失败：{0}', errorMessage(err));
          await this.commitPipelineSession(session);
          this.notify('error', session.error);
          return session;
        }

        if (signal.aborted) {
          this.clearProgress(session.id);
          return null;
        }

        if (!wavInfo || wavInfo.totalSamples === 0) {
          session.status = 'failed';
          session.error = tr('找不到可用的录音音频文件，无法重新转写');
          this.clearProgress(session.id);
          return this.commitPipelineSession(session);
        }

        const onlyFailed = Boolean(options?.onlyFailed && session.failedRanges && session.failedRanges.length > 0);
        session.status = 'transcribing';
        session.error = null;
        await this.commitPipelineSession(session);

        await this.transcribePcmSourceAndProcess(session, wavInfo, persistedSlideMarks, signal, {
          onlyFailedRanges: onlyFailed,
          allowLiveSlideTerms: false,
        });
        if (signal.aborted) return null;
        return loadMeeting(meetingId);
      } finally {
        await rm(tmpWav, { force: true }).catch(() => {});
      }
    });
  }

  async reprocess(meetingId: string): Promise<MeetingSession | null> {
    if (this.isActiveRecordingMeeting(meetingId)) {
      this.notify('warning', tr('该会议正在录音中，请先结束录音后再重新提炼'));
      return null;
    }
    return this.runAbortableJob(meetingId, async (signal) => {
      if (this.isActiveRecordingMeeting(meetingId) || signal.aborted) return null;
      const session = await loadMeeting(meetingId);
      if (!session || signal.aborted) return null;
      await this.runLlmPostProcessing(session, signal);
      if (signal.aborted) return null;
      return loadMeeting(meetingId);
    });
  }

  async updateMeta(
    meetingId: string,
    patch: { title?: string; projectId?: string | null },
  ): Promise<MeetingSession | null> {
    return this.enqueue(meetingId, async () => {
      const live = this.recordingSession?.id === meetingId ? this.recordingSession : null;
      const session = live ?? (await loadMeeting(meetingId));
      if (!session) return null;
      if (typeof patch.title === 'string' && patch.title.trim()) {
        session.title = patch.title.trim();
      }
      if (patch.projectId !== undefined) {
        session.projectId = patch.projectId || null;
      }
      const saved = await this.commitSession(session);
      if (live && this.recordingSession === live) {
        this.recordingSession.updatedAt = saved.updatedAt;
        if (this.activeMeeting?.id === meetingId) {
          this.activeMeeting = {
            ...this.recordingSession,
            segments: [...this.recordingSession.segments],
            bookmarks: [...this.recordingSession.bookmarks],
          };
          this.changed();
        }
      }
      return saved;
    });
  }

  async updateCandidate(
    meetingId: string,
    candidateId: string,
    patch: Partial<MemoryCandidate>,
  ): Promise<MeetingSession | null> {
    return this.enqueue(meetingId, async () => {
      const session = await loadMeeting(meetingId);
      if (!session) return null;
      const target = session.candidates.find((c) => c.id === candidateId);
      if (!target) return session;
      Object.assign(target, {
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        ...(patch.targetSlug !== undefined ? { targetSlug: patch.targetSlug } : {}),
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.content !== undefined ? { content: patch.content } : {}),
        ...(patch.badge !== undefined ? { badge: patch.badge } : {}),
        ...(patch.tag !== undefined ? { tag: patch.tag } : {}),
        ...(patch.question !== undefined ? { question: patch.question } : {}),
        ...(patch.lead !== undefined ? { lead: patch.lead } : {}),
        ...(patch.items !== undefined ? { items: patch.items } : {}),
        ...(patch.note !== undefined ? { note: patch.note.trim() || undefined } : {}),
      });
      return this.commitSession(session);
    });
  }

  async commitMemories(
    meetingId: string,
    payload: { projectId: string; candidateIds: string[]; includeFullTranscript?: boolean },
  ): Promise<{
    factCount: number;
    qaCreated: number;
    qaMerged: number;
    conflictCount: number;
    appliedFactIds: string[];
    skippedFactCount: number;
    appliedQaIds: string[];
    skippedQaCount: number;
    session: MeetingSession | null;
  }> {
    return this.enqueue(meetingId, async () => {
      const session = await loadMeeting(meetingId);
      if (!session) {
        return {
          factCount: 0,
          qaCreated: 0,
          qaMerged: 0,
          conflictCount: 0,
          appliedFactIds: [],
          skippedFactCount: 0,
          appliedQaIds: [],
          skippedQaCount: 0,
          session: null,
        };
      }
      const idSet = new Set(payload.candidateIds);
      const selected = session.candidates.filter((c) => idSet.has(c.id) && c.status !== 'committed');
      if (selected.length === 0) {
        return {
          factCount: 0,
          qaCreated: 0,
          qaMerged: 0,
          conflictCount: 0,
          appliedFactIds: [],
          skippedFactCount: 0,
          appliedQaIds: [],
          skippedQaCount: 0,
          session,
        };
      }

      const d = new Date(session.startedAt);
      const meetingDate = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

      const facts = selected
        .filter((c) => c.kind === 'fact')
        .map((c) => ({
          id: c.id,
          targetSlug: c.targetSlug ?? 'facts-and-metrics',
          title: c.title?.trim() || tr('会议要点'),
          content: c.content?.trim() || c.title?.trim() || '',
          quoteStartMs: c.quoteStartMs,
        }))
        .filter((f) => f.content.length > 0);

      const questions = selected
        .filter((c) => c.kind === 'question')
        .map((c) => ({
          id: c.id,
          badge: c.badge?.trim() || tr('会议追问'),
          tag: c.tag,
          question: c.question?.trim() || '',
          lead: c.lead?.trim() || '',
          items: c.items ?? [],
          note: c.note?.trim() || undefined,
        }))
        .filter((q) => q.question.length > 0);

      if (facts.length === 0 && questions.length === 0) {
        throw new Error(tr('所选记忆卡片内容为空，未写入项目知识库'));
      }

      const res = await this.wikiService.commitMeetingMemories(payload.projectId, {
        meetingId: session.id,
        meetingTitle: session.title,
        meetingDate,
        facts,
        questions,
        ...(payload.includeFullTranscript
          ? { sessionArchiveMarkdown: renderMeetingMarkdown(session) }
          : {}),
      });

      if (!res.wiki) {
        throw new Error(tr('目标项目空间不存在或已被删除，请重新选择归属项目后再确认入库'));
      }

      const appliedFactIds = new Set<string>(res.appliedFactIds);
      const appliedQaIds = new Set<string>(res.appliedQaIds);
      const now = new Date().toISOString();
      for (const c of selected) {
        const applied =
          c.kind === 'fact'
            ? appliedFactIds.has(c.id)
            : c.kind === 'question'
              ? appliedQaIds.has(c.id)
              : false;
        if (!applied) continue;
        c.status = 'committed';
        c.committedWikiId = payload.projectId;
        c.committedAt = now;
      }
      const skippedFactIds = facts.map((f) => f.id).filter((id) => !appliedFactIds.has(id));
      const skippedQuestionIds = questions.map((q) => q.id).filter((id) => !appliedQaIds.has(id));
      if (!session.projectId || !(await loadWiki(session.projectId))) {
        session.projectId = payload.projectId;
      }
      const saved = await this.commitSession(session);
      if (skippedFactIds.length > 0 || skippedQuestionIds.length > 0) {
        const appliedSummaryParts: string[] = [];
        if (res.factCount > 0) appliedSummaryParts.push(tr('入库 {0} 条事实', res.factCount));
        if (res.qaCreated > 0) appliedSummaryParts.push(tr('新增 {0} 条问题', res.qaCreated));
        if (res.qaMerged > 0) appliedSummaryParts.push(tr('合并 {0} 条相似问题', res.qaMerged));
        const skippedParts: string[] = [];
        if (skippedFactIds.length > 0) skippedParts.push(tr('{0} 条事实', skippedFactIds.length));
        if (skippedQuestionIds.length > 0) skippedParts.push(tr('{0} 条问题', skippedQuestionIds.length));
        const prefix =
          appliedSummaryParts.length > 0
            ? tr('已部分存入「{0}」知识库（{1}），', res.wiki.name, appliedSummaryParts.join(tr('，')))
            : '';
        this.notify(
          'warning',
          tr('{0}有 {1}未归档，已保留为待确认状态，可直接重试入库', prefix, skippedParts.join(tr('、'))),
        );
      }
      return {
        factCount: res.factCount,
        qaCreated: res.qaCreated,
        qaMerged: res.qaMerged,
        conflictCount: res.conflictCount,
        appliedFactIds: res.appliedFactIds,
        skippedFactCount: skippedFactIds.length,
        appliedQaIds: res.appliedQaIds,
        skippedQaCount: skippedQuestionIds.length,
        session: saved,
      };
    });
  }

  async deleteMeeting(meetingId: string): Promise<boolean> {
    this.deletedIds.add(meetingId);
    markMeetingDeleted(meetingId);
    this.openSeq += 1;
    this.pendingOpenId = null;
    try {
      if (this.opening && this.startingSessionId === meetingId) {
        this.startAbortRequested = true;
        if (this.startPromise) {
          await this.startPromise.catch(() => null);
        }
      }
      if (this.recording?.meetingId === meetingId || this.recordingSession?.id === meetingId) {
        await this.stopRecording({ skipFinalize: true });
      } else if (this.stopPromise && (!this.stoppingMeetingId || this.stoppingMeetingId === meetingId)) {
        this.skipFinalizeRequested = true;
        await this.stopPromise.catch(() => {});
      }
      this.abortMeetingJob(meetingId);
      const pendingJob = this.jobQueues.get(meetingId);
      if (pendingJob) {
        await pendingJob.catch(() => {});
      }
    } catch (err) {
      this.deletedIds.delete(meetingId);
      clearMeetingDeleted(meetingId);
      throw err;
    }
    return this.enqueue(meetingId, async () => {
      try {
        const ok = await this.removeMeetingFn(meetingId);
        if (!ok) return false;
        this.progress.delete(meetingId);
        await this.refreshList();
        if (this.activeMeeting?.id === meetingId) {
          this.activeMeeting = this.meetings.length > 0 ? await loadMeeting(this.meetings[0].id) : null;
        }
        this.notify('success', tr('已将会议记录移至废纸篓'));
        this.changed();
        return true;
      } catch (err) {
        this.deletedIds.delete(meetingId);
        clearMeetingDeleted(meetingId);
        await this.refreshList().catch(() => {});
        this.changed();
        throw err;
      }
    });
  }

  exportMarkdown(session: MeetingSession): string {
    return renderMeetingMarkdown(session);
  }

  shutdown(): void {
    this.shuttingDown = true;
    this.recordingRuntime?.abortController.abort();
    for (const ctrl of this.jobControllers.values()) {
      ctrl.abort();
    }
    this.jobControllers.clear();
    if (this.saveTimer) {
      clearInterval(this.saveTimer);
      this.saveTimer = null;
    }
    this.clearDisplayMediaHandler();
    if (this.listener && !this.listener.isDestroyed()) {
      this.listener.destroy();
      this.listener = null;
    }
    void closeWriter(this.micWriter);
    void closeWriter(this.remoteWriter);
    this.micWriter = null;
    this.remoteWriter = null;
    this.pauseIntervals = [];
  }

  // ── Internal Pipelines ─────────────────────────────────────────────────────

  private async finalizeRecordedSession(
    meetingId: string,
    mode: 'online' | 'offline',
    _startedAt: number,
    micWriter: ActiveTrackWriter | null,
    remoteWriter: ActiveTrackWriter | null,
    slideMarks: SlideTimelineMark[],
  ): Promise<void> {
    await this.runAbortableJob(meetingId, async (signal) => {
      const session = (await loadMeeting(meetingId)) as PersistedMeetingSession | null;
      if (!session || signal.aborted) return;

      const rawMic = meetingRawPcmPath(session.id, 'mic');
      const rawRemote = meetingRawPcmPath(session.id, 'remote');
      const rawMix = meetingRawPcmPath(session.id, 'mix');
      const outM4a = meetingAudioPath(session.id, 'audio.m4a');
      const tmpWav = path.resolve(os.tmpdir(), `aside-fin-${process.pid}-${randomBytes(4).toString('hex')}.wav`);

      try {
        this.setProgress(session.id, { stage: 'encoding', done: 0, total: 1, label: tr('正在封装归档录音音频…') });
        const trackStarts = resolveMixTrackStartMs(micWriter, remoteWriter, session.trackOffsets);
        const wavInfo = await mixRawPcmFilesToWav({
          micPath: rawMic,
          remotePath: rawRemote,
          mixPath: rawMix,
          micStartMs: trackStarts.micStartMs,
          remoteStartMs: trackStarts.remoteStartMs,
          outWavPath: tmpWav,
          sampleRate: MEETING_SAMPLE_RATE,
          stereo: mode === 'online',
          signal,
        });
        if (signal.aborted) {
          this.clearProgress(session.id);
          return;
        }

        if (wavInfo && wavInfo.totalSamples > 0) {
          const transcoder = resolveAudioTranscoder();
          if (transcoder) {
            const enc = await encodePcm16ToM4a(
              { wavPath: wavInfo.wavPath, durationMs: wavInfo.durationMs },
              outM4a,
              wavInfo.sampleRate,
              { signal },
            );
            if (signal.aborted) {
              this.clearProgress(session.id);
              return;
            }
            session.hasAudio = true;
            session.audioFileName = 'audio.m4a';
            session.audioUrl = meetingAudioUrl(session.id, 'audio.m4a');
            if (enc.durationMs > 0) {
              session.durationMs = enc.durationMs;
            }
          } else {
            const outWav = meetingAudioPath(session.id, 'audio.wav');
            await copyWavAtomically(wavInfo.wavPath, outWav, signal);
            if (signal.aborted) {
              this.clearProgress(session.id);
              return;
            }
            session.hasAudio = true;
            session.audioFileName = 'audio.wav';
            session.audioUrl = meetingAudioUrl(session.id, 'audio.wav');
            if (wavInfo.durationMs > 0) {
              session.durationMs = wavInfo.durationMs;
            }
          }
          session.recoveredPcm = undefined;
          session.trackOffsets = undefined;
          await this.commitPipelineSession(session);
        }

        // Remove raw PCM scratch tracks once M4A is safely written
        await Promise.all([
          rm(rawMic, { force: true }).catch(() => {}),
          rm(rawRemote, { force: true }).catch(() => {}),
          rm(rawMix, { force: true }).catch(() => {}),
        ]);

        if (signal.aborted) {
          this.clearProgress(session.id);
          return;
        }

        const effectiveMarks = slideMarks.length > 0 ? slideMarks : (session.slideTimeline ?? []);
        if (mode === 'offline') {
          if (!wavInfo || wavInfo.totalSamples === 0) {
            session.status = 'failed';
            session.error = tr('未采集到有效音频，请检查麦克风是否静音或未授权');
            this.clearProgress(session.id);
            await this.commitPipelineSession(session);
            return;
          }
          await this.transcribePcmSourceAndProcess(session, wavInfo, effectiveMarks, signal, {
            allowLiveSlideTerms: true,
          });
        } else {
          // Online mode already ran real-time ASR; if nothing was captured live but audio exists, fall back to batch transcribe!
          if (session.segments.length === 0 && wavInfo && wavInfo.totalSamples > 0) {
            await this.transcribePcmSourceAndProcess(session, wavInfo, effectiveMarks, signal, {
              allowLiveSlideTerms: true,
            });
          } else {
            await this.runLlmPostProcessing(session, signal);
          }
        }
      } catch (err) {
        if (signal.aborted) {
          this.clearProgress(session.id);
          return;
        }
        session.status = 'failed';
        if (!session.hasAudio && hasRawPcmFilesSync(session.id)) {
          session.recoveredPcm = true;
        }
        session.error = tr('处理失败：{0}', errorMessage(err));
        this.clearProgress(session.id);
        await this.commitPipelineSession(session);
      } finally {
        await rm(tmpWav, { force: true }).catch(() => {});
      }
    });
  }

  private async runImportPipeline(meetingId: string, filePath: string): Promise<void> {
    await this.runAbortableJob(meetingId, async (signal) => {
      const session = await loadMeeting(meetingId);
      if (!session || signal.aborted) return;
      const tmpWav = path.resolve(os.tmpdir(), `aside-imp-${process.pid}-${randomBytes(4).toString('hex')}.wav`);
      try {
        this.setProgress(session.id, { stage: 'encoding', done: 0, total: 1, label: tr('正在解码导入的音频文件…') });
        const outM4a = meetingAudioPath(session.id, 'audio.m4a');
        const archived = await archiveImportedAudio(filePath, outM4a, { signal, keepDecodedWavPath: tmpWav });
        if (signal.aborted) {
          this.clearProgress(session.id);
          return;
        }
        const wavInfo = archived.wavInfo ?? (await decodeAudioFileToWavFile(filePath, tmpWav, { signal }));
        if (signal.aborted) {
          this.clearProgress(session.id);
          return;
        }
        const archivedFileName = archived.archivedFileName || 'audio.m4a';
        session.hasAudio = true;
        session.audioFileName = archivedFileName;
        session.audioUrl = meetingAudioUrl(session.id, archivedFileName);
        session.durationMs = wavInfo.durationMs;
        await this.commitPipelineSession(session);

        await this.transcribePcmSourceAndProcess(session, wavInfo, [], signal, {
          allowLiveSlideTerms: false,
        });
      } catch (err) {
        if (signal.aborted) {
          this.clearProgress(session.id);
          return;
        }
        session.status = 'failed';
        session.error = tr('导入音频失败：{0}', errorMessage(err));
        this.clearProgress(session.id);
        await this.commitPipelineSession(session);
      } finally {
        await rm(tmpWav, { force: true }).catch(() => {});
      }
    });
  }

  private async transcribePcmSourceAndProcess(
    session: MeetingSession,
    source: PcmSourceSpec,
    slideMarks: SlideTimelineMark[],
    signal?: AbortSignal,
    options?: { onlyFailedRanges?: boolean; allowLiveSlideTerms?: boolean },
  ): Promise<void> {
    if (signal?.aborted) {
      this.clearProgress(session.id);
      return;
    }

    const sampleRate = source.sampleRate > 0 ? source.sampleRate : MEETING_SAMPLE_RATE;
    const isStereo = source.channels === 2;
    const totalSamples = Math.floor(
      (source.dataByteLength - (source.dataByteLength % (isStereo ? 4 : 2))) / (isStereo ? 4 : 2),
    );
    const retryOnlyFailed = Boolean(options?.onlyFailedRanges && session.failedRanges && session.failedRanges.length > 0);
    interface TranscribeSliceTask extends AudioSliceRange {
      channel?: 'mic' | 'remote';
      originalError?: string;
    }

    let splitTracks: { left: WavFileInfo; right: WavFileInfo } | null = null;
    const splitToken = `${process.pid}-${randomBytes(4).toString('hex')}`;
    const tmpLeftWav = path.resolve(os.tmpdir(), `aside-ch-l-${splitToken}.wav`);
    const tmpRightWav = path.resolve(os.tmpdir(), `aside-ch-r-${splitToken}.wav`);
    try {
      if (isStereo) {
        splitTracks = await deinterleaveStereoWavFile(source, tmpLeftWav, tmpRightWav, signal);
        if (signal?.aborted) {
          this.clearProgress(session.id);
          return;
        }
      }

      let slices: TranscribeSliceTask[];
      if (retryOnlyFailed) {
        slices = (session.failedRanges ?? [])
          .map((range, index) => {
            const startSample = Math.max(0, Math.floor((range.startMs / 1000) * sampleRate));
            const endSample = Math.min(totalSamples, Math.ceil((range.endMs / 1000) * sampleRate));
            return {
              index,
              startMs: range.startMs,
              endMs: range.endMs,
              startSample,
              endSample,
              ...(range.channel ? { channel: range.channel } : {}),
              originalError: range.error,
            };
          })
          .filter((s) => s.endSample > s.startSample);
      } else if (splitTracks) {
        const [micRanges, remoteRanges] = await Promise.all([
          scanPcmFileSliceRanges(splitTracks.left, {}, signal),
          scanPcmFileSliceRanges(splitTracks.right, {}, signal),
        ]);
        slices = [
          ...micRanges.map((r) => ({ ...r, channel: 'mic' as const })),
          ...remoteRanges.map((r) => ({ ...r, channel: 'remote' as const })),
        ]
          .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs)
          .map((s, idx) => ({ ...s, index: idx }));
      } else {
        slices = await scanPcmFileSliceRanges(source, {}, signal);
      }

    if (signal?.aborted) {
      this.clearProgress(session.id);
      return;
    }

    if (slices.length === 0) {
      if (retryOnlyFailed) {
        session.failedRanges = undefined;
        await this.commitPipelineSession(session);
        await this.runLlmPostProcessing(session, signal);
        return;
      }
      session.segments = [];
      session.failedRanges = undefined;
      session.status = 'ready';
      session.error = null;
      session.summary = {
        headline: tr('录音中未检测到清晰人声'),
        keyPoints: [],
        decisions: [],
        actionItems: [],
      };
      session.candidates = [];
      this.clearProgress(session.id);
      await this.commitPipelineSession(session);
      return;
    }

    // Always snapshot existing segments before transcription begins so a failed full retranscribe
    // never wipes out previously saved transcript segments or starred highlights.
    const previousSegments: MeetingTranscriptSegment[] = session.segments.map((seg) => ({ ...seg }));
    const previousFailedRanges: MeetingFailedRange[] | undefined = session.failedRanges
      ? session.failedRanges.map((r) => ({ ...r }))
      : undefined;
    const originalSegments: MeetingTranscriptSegment[] = retryOnlyFailed ? previousSegments : [];

    session.status = 'transcribing';
    await this.commitPipelineSession(session);
    this.setProgress(session.id, {
      stage: 'transcribing',
      done: 0,
      total: slices.length,
      label: retryOnlyFailed
        ? tr('正在补转失败时段（0/{0}）…', slices.length)
        : tr('正在切片转写（0/{0}）…', slices.length),
    });

    const persistedSession = session as PersistedMeetingSession;
    const includeLiveSlideTerms = Boolean(
      options?.allowLiveSlideTerms && shouldIncludeLiveSlideTerms(session, this.ctx),
    );
    const terms = await this.collectHotwords({
      projectId: session.projectId,
      deckId: session.deckId,
      includeLiveSlideTerms,
      savedDeckTerms: session.mode === 'import' ? undefined : persistedSession.deckTerms,
    });
    if (signal?.aborted) {
      this.clearProgress(session.id);
      return;
    }
    const results: Array<MeetingTranscriptSegment | null> = new Array(slices.length).fill(null);
    const failedRanges: MeetingFailedRange[] = [];
    let completed = 0;
    let nextIdx = 0;
    let lastCheckpointAt = Date.now();
    let lastCheckpointDone = 0;

    let fhMain: FileHandle | null = null;
    let fhLeft: FileHandle | null = null;
    let fhRight: FileHandle | null = null;
    try {
      if (splitTracks) {
        fhLeft = await open(splitTracks.left.filePath, 'r');
        fhRight = await open(splitTracks.right.filePath, 'r');
      } else {
        fhMain = await open(source.filePath, 'r');
      }
      const worker = async () => {
        while (nextIdx < slices.length) {
          if (signal?.aborted) return;
          const idx = nextIdx++;
          const slice = slices[idx];
          const activeSource = splitTracks
            ? slice.channel === 'remote'
              ? splitTracks.right
              : splitTracks.left
            : source;
          const activeFh = splitTracks
            ? slice.channel === 'remote'
              ? fhRight!
              : fhLeft!
            : fhMain!;
          const pcmBuf = await readPcmSliceRange(activeSource, slice.startSample, slice.endSample, activeFh);
          if (signal?.aborted) return;
          const wav = encodeWav(
            pcmBuf.buffer.slice(pcmBuf.byteOffset, pcmBuf.byteOffset + pcmBuf.byteLength) as ArrayBuffer,
            sampleRate,
          );
          let prevText = idx > 0 ? results[idx - 1]?.text ?? '' : '';
          if (!prevText && originalSegments.length > 0) {
            for (let i = originalSegments.length - 1; i >= 0; i--) {
              if (originalSegments[i].endMs <= slice.startMs + 2000) {
                prevText = originalSegments[i].text;
                break;
              }
            }
          }
          let text = '';
          let sliceError: string | null = null;
          for (let attempt = 0; attempt < 2; attempt++) {
            if (signal?.aborted) return;
            try {
              text = await this.transcribeFn(wav, { terms, previous: prevText }, coachSettings(), signal);
              sliceError = null;
              break;
            } catch (err) {
              if (signal?.aborted) return;
              if (attempt === 1) {
                sliceError = errorMessage(err);
              } else {
                await delayAbortable(this.retryDelayMs, signal);
              }
            }
          }
          if (signal?.aborted) return;
          if (sliceError !== null) {
            failedRanges.push({
              startMs: slice.startMs,
              endMs: slice.endMs,
              error: sliceError,
              ...(slice.channel ? { channel: slice.channel } : {}),
            });
          } else if (text.trim()) {
            const slideIndex = resolveSlideAt(slideMarks, slice.startMs);
            const starred = session.bookmarks.some(
              (b) => b.atMs >= slice.startMs - 5000 && b.atMs <= slice.endMs + 5000,
            );
            const speaker: MeetingTranscriptSegment['speaker'] =
              slice.channel === 'mic'
                ? 'self'
                : slice.channel === 'remote'
                  ? 'other'
                  : 'room';
            results[idx] = {
              id: newMeetingItemId('seg'),
              speaker,
              startMs: slice.startMs,
              endMs: slice.endMs,
              text: text.trim(),
              slideIndex,
              starred: starred || undefined,
            };
          } else if (retryOnlyFailed) {
            failedRanges.push({
              startMs: slice.startMs,
              endMs: slice.endMs,
              error: slice.originalError || tr('该时段未识别到清晰人声'),
              ...(slice.channel ? { channel: slice.channel } : {}),
            });
          }
          completed += 1;
          this.setProgress(session.id, {
            stage: 'transcribing',
            done: completed,
            total: slices.length,
            label: retryOnlyFailed
              ? tr('正在补转失败时段（{0}/{1}）…', completed, slices.length)
              : tr('正在切片转写（{0}/{1}）…', completed, slices.length),
          });

          // Periodic incremental checkpointing so interrupting a long transcription preserves completed slices
          // and marks remaining untranscribed ranges resumable via targeted retry.
          const now = Date.now();
          const hasMore = completed < slices.length;
          if (
            hasMore &&
            (completed - lastCheckpointDone >= CHECKPOINT_EVERY_SLICES || now - lastCheckpointAt >= CHECKPOINT_MIN_INTERVAL_MS)
          ) {
            lastCheckpointDone = completed;
            lastCheckpointAt = now;
            const remainingRanges: MeetingFailedRange[] = slices.slice(nextIdx).map((s) => ({
              startMs: s.startMs,
              endMs: s.endMs,
              error: retryOnlyFailed && s.originalError ? s.originalError : tr('上次转写意外中断'),
              ...(s.channel ? { channel: s.channel } : {}),
            }));
            const rawCheckpointSegments = mergeRetriedSegments(originalSegments, slices, results);
            const checkpointRanges = [...failedRanges, ...remainingRanges].sort(
              (a, b) => a.startMs - b.startMs || a.endMs - b.endMs || (a.channel ?? '').localeCompare(b.channel ?? ''),
            );
            const mergedCheckpoint =
              !retryOnlyFailed && previousSegments.length > 0 && checkpointRanges.length > 0
                ? mergePartialFullRetranscribeSegments(rawCheckpointSegments, previousSegments, checkpointRanges)
                : rawCheckpointSegments;
            const checkpointSegments = splitTracks
              ? deduplicateStereoBatchSegments(mergedCheckpoint)
              : mergedCheckpoint;
            // Never overwrite existing segments with an empty array during full retranscribe checkpointing
            if (retryOnlyFailed || previousSegments.length === 0 || checkpointSegments.length > 0) {
              session.segments = checkpointSegments;
              session.failedRanges = checkpointRanges.length > 0 ? checkpointRanges : undefined;
              await this.commitPipelineSession(session).catch(() => {});
            }
          }
        }
      };

      const workerCount = Math.min(OFFLINE_TRANSCRIBE_CONCURRENCY, slices.length);
      await Promise.all(Array.from({ length: workerCount }, () => worker()));
    } finally {
      const m = fhMain;
      const l = fhLeft;
      const r = fhRight;
      fhMain = null;
      fhLeft = null;
      fhRight = null;
      await Promise.all([
        m?.close().catch(() => {}),
        l?.close().catch(() => {}),
        r?.close().catch(() => {}),
      ]);
    }

    if (signal?.aborted) {
      this.clearProgress(session.id);
      return;
    }

    const rawSegments = mergeRetriedSegments(originalSegments, slices, results);
    const segments = splitTracks ? deduplicateStereoBatchSegments(rawSegments) : rawSegments;
    failedRanges.sort(
      (a, b) => a.startMs - b.startMs || a.endMs - b.endMs || (a.channel ?? '').localeCompare(b.channel ?? ''),
    );

    if (failedRanges.length > 0) {
      if (!retryOnlyFailed && segments.length === 0 && previousSegments.length > 0) {
        // Full retranscribe failed completely: restore previous transcript & stars intact.
        session.segments = previousSegments;
        session.failedRanges = previousFailedRanges;
        session.status = 'failed';
        session.error = tr('重新转写失败，已保留原有转写记录：{0}', failedRanges[0].error);
      } else {
        const mergedPreserved =
          !retryOnlyFailed && segments.length > 0 && previousSegments.length > 0
            ? mergePartialFullRetranscribeSegments(segments, previousSegments, failedRanges)
            : segments;
        const preservedSegments = splitTracks ? deduplicateStereoBatchSegments(mergedPreserved) : mergedPreserved;
        session.segments = preservedSegments;
        session.failedRanges = failedRanges;
        session.status = 'failed';
        if (preservedSegments.length === 0) {
          session.error = tr('语音转写失败：{0}', failedRanges[0].error);
        } else {
          const rangeLabels = failedRanges
            .slice(0, 3)
            .map((r) => `${formatMeetingTimestamp(r.startMs)}-${formatMeetingTimestamp(r.endMs)}`)
            .join(tr('、'));
          const more = failedRanges.length > 3 ? (' ' + tr('等 {0} 段', failedRanges.length)) : '';
          session.error = tr('部分语音转写失败（缺失 {0}{1}），已保留其余片段；可点击「补转失败时段」重试：{2}', rangeLabels, more, failedRanges[0].error);
        }
      }
      this.clearProgress(session.id);
      await this.commitPipelineSession(session);
      this.notify('warning', session.error);
      return;
    }

    // Full retranscribe returned empty speech across every slice: never wipe an existing transcript
    if (!retryOnlyFailed && segments.length === 0 && previousSegments.length > 0) {
      session.segments = previousSegments;
      session.failedRanges = previousFailedRanges;
      session.status = 'failed';
      session.error = tr('重新转写未识别到有效语音内容，已保留原有转写记录，请检查语音识别配置后重试');
      this.clearProgress(session.id);
      await this.commitPipelineSession(session);
      this.notify('warning', session.error);
      return;
    }

    // Preserve manual star highlights from previous transcript segments on successful full retranscribe
    if (!retryOnlyFailed && previousSegments.length > 0) {
      inheritStarredFlagsFromPrevious(segments, previousSegments);
    }
    session.segments = segments;
    session.failedRanges = undefined;
    await this.commitPipelineSession(session);
    await this.runLlmPostProcessing(session, signal);
    } finally {
      if (splitTracks) {
        await Promise.all([
          rm(tmpLeftWav, { force: true }).catch(() => {}),
          rm(tmpRightWav, { force: true }).catch(() => {}),
        ]);
      }
    }
  }

  private async runLlmPostProcessing(session: MeetingSession, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      this.clearProgress(session.id);
      return;
    }
    // Reload latest user-edited metadata (title / projectId / bookmarks) applied concurrently during transcription
    const latestMeta = await loadMeeting(session.id).catch(() => null);
    if (latestMeta) {
      session.title = latestMeta.title;
      session.projectId = latestMeta.projectId;
      if (latestMeta.bookmarks.length > 0) {
        const seenBm = new Set<string>();
        const mergedBm: MeetingSession['bookmarks'] = [];
        for (const b of latestMeta.bookmarks) {
          seenBm.add(b.id);
          mergedBm.push(b);
        }
        for (const b of session.bookmarks) {
          if (!seenBm.has(b.id)) mergedBm.push(b);
        }
        mergedBm.sort((a, b) => a.atMs - b.atMs);
        session.bookmarks = mergedBm;
      }
    }
    const partialWarning =
      session.failedRanges && session.failedRanges.length > 0
        ? tr('当前纪要基于不完整转写生成（仍有 {0} 段转写失败：{1}），建议先补转失败时段后再重新提炼', session.failedRanges.length, session.failedRanges
            .slice(0, 3)
            .map((r) => `${formatMeetingTimestamp(r.startMs)}-${formatMeetingTimestamp(r.endMs)}`)
            .join(tr('、')))
        : null;
    session.status = 'processing';
    session.error = partialWarning;
    await this.commitPipelineSession(session);
    this.setProgress(session.id, {
      stage: 'processing',
      done: 0,
      total: 1,
      label: tr('正在结合项目知识库提炼会议纪要与 Memory…'),
    });

    try {
      const wiki: WikiDetail | null = session.projectId ? await loadWiki(session.projectId) : null;
      if (signal?.aborted) {
        this.clearProgress(session.id);
        return;
      }
      const result = await processMeetingTranscript(session, wiki, this.llmCaller, signal);
      if (signal?.aborted) {
        this.clearProgress(session.id);
        return;
      }
      // Merge newly extracted candidates with latest committed candidates INSIDE this.queues lock
      // so any concurrent commitMemories/updateCandidate calls during LLM generation are never rolled back.
      session.summary = result.summary;
      session.status = 'ready';
      session.error = partialWarning;
      this.clearProgress(session.id);
      await this.commitPipelineSession(session, { nextCandidates: result.candidates });
      const pendingCount = result.candidates.length;
      this.notify(
        'success',
        pendingCount > 0
          ? tr('已完成《{0}》整理，提炼出 {1} 条待确认项目 Memory', session.title, pendingCount)
          : tr('已完成《{0}》会议纪要整理', session.title),
      );
    } catch (err) {
      if (signal?.aborted) {
        this.clearProgress(session.id);
        return;
      }
      session.status = 'failed';
      session.error = tr('后处理提炼失败：{0}', errorMessage(err));
      this.clearProgress(session.id);
      await this.commitPipelineSession(session);
    }
  }

  private async collectCachedHotwords(
    runtime: ActiveRecordingRuntime,
    session: PersistedMeetingSession,
  ): Promise<string[]> {
    const includeLiveSlideTerms = shouldIncludeLiveSlideTerms(session, this.ctx);
    const liveTerms = includeLiveSlideTerms ? this.ctx.slideTerms : [];
    const savedTerms = session.deckTerms ?? [];
    const key = `${session.projectId ?? ''}|${session.deckId ?? ''}|${includeLiveSlideTerms ? '1' : '0'}|${liveTerms.join(',')}|${savedTerms.join(',')}`;
    const now = Date.now();
    if (runtime.hotwordCache && runtime.hotwordCache.key === key && now - runtime.hotwordCache.at < HOTWORD_CACHE_TTL_MS) {
      return runtime.hotwordCache.terms;
    }
    const terms = await this.collectHotwords({
      projectId: session.projectId,
      deckId: session.deckId,
      includeLiveSlideTerms,
      savedDeckTerms: savedTerms,
    });
    runtime.hotwordCache = { key, terms, at: now };
    return terms;
  }

  private async collectHotwords(opts: {
    projectId: string | null;
    deckId?: string | null;
    includeLiveSlideTerms?: boolean;
    savedDeckTerms?: string[];
  }): Promise<string[]> {
    const set = new Set<string>();
    for (const w of hotwordList()) set.add(w);
    if (opts.savedDeckTerms) {
      for (const t of opts.savedDeckTerms) {
        if (t.trim()) set.add(t.trim());
      }
    }
    if (
      opts.includeLiveSlideTerms &&
      opts.deckId &&
      this.ctx.deckId &&
      opts.deckId === this.ctx.deckId &&
      !(opts.projectId && this.ctx.projectId && opts.projectId !== this.ctx.projectId)
    ) {
      for (const t of this.ctx.slideTerms) {
        if (t.trim()) set.add(t.trim());
      }
    }
    if (opts.projectId) {
      const wiki = await loadWiki(opts.projectId).catch(() => null);
      if (wiki?.name) set.add(wiki.name);
    }
    return [...set].slice(0, 60);
  }

  private slideAtTime(atMs: number): number | null {
    return resolveSlideAt(this.slideTimeline, atMs);
  }

  private createTrackWriter(filePath: string, channel: 'mic' | 'remote'): ActiveTrackWriter {
    const stream = createWriteStream(filePath, { flags: 'a' });
    const writer: ActiveTrackWriter = {
      channel,
      stream,
      path: filePath,
      firstChunkAt: null,
      firstChunkActiveOffsetMs: null,
      bytesWritten: 0,
      failed: false,
      errorMessage: null,
    };
    stream.on('error', (err) => {
      if (writer.failed) return;
      writer.failed = true;
      writer.errorMessage = err.message;
      console.warn(`[meeting] pcm write stream error (${channel}):`, err.message);
      if (this.recording && (this.micWriter === writer || this.remoteWriter === writer)) {
        const msg = tr('录音写入磁盘失败（请检查磁盘空间）：{0}', err.message);
        this.recording.error = msg;
        this.notify('error', msg);
        this.changed();
      }
    });
    return writer;
  }

  private async flushRecordingSessionSnapshot(): Promise<void> {
    const session = this.recordingSession;
    const rec = this.recording;
    if (!session || !rec || this.stopping) return;
    await this.enqueue(session.id, async () => {
      if (
        this.recordingSession !== session ||
        !this.recording ||
        this.stopping ||
        this.deletedIds.has(session.id) ||
        isMeetingDeleted(session.id)
      ) {
        return;
      }
      const now = Date.now();
      const activeDurationMs = Math.max(0, now - rec.startedAt - this.currentRecordingPausedMs(now));
      session.durationMs = Math.max(session.durationMs, activeDurationMs);
      await saveMeeting(session).catch(() => {});
    });
  }

  private syncPendingClips(): void {
    if (!this.recording || !this.recordingRuntime) return;
    const count = this.recordingRuntime.inFlightClips.size + this.recordingRuntime.queuedClips.length;
    if (this.recording.pendingClips !== count) {
      this.recording.pendingClips = count;
      this.changed();
    }
  }

  private abortMeetingJob(meetingId: string): void {
    const ctrl = this.jobControllers.get(meetingId);
    if (ctrl) {
      ctrl.abort();
      this.jobControllers.delete(meetingId);
    }
  }

  private runAbortableJob<T>(
    meetingId: string,
    fn: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    this.abortMeetingJob(meetingId);
    const ctrl = new AbortController();
    this.jobControllers.set(meetingId, ctrl);
    return this.enqueueJob(meetingId, async () => {
      if (ctrl.signal.aborted) {
        return null as unknown as T;
      }
      try {
        return await fn(ctrl.signal);
      } finally {
        if (this.jobControllers.get(meetingId) === ctrl) {
          this.jobControllers.delete(meetingId);
        }
      }
    });
  }

  private async commitPipelineSession(
    session: MeetingSession,
    opts?: { nextCandidates?: MemoryCandidate[] },
  ): Promise<MeetingSession> {
    return this.enqueue(session.id, async () => {
      if (this.deletedIds.has(session.id)) return session;
      const latest = await loadMeeting(session.id).catch(() => null);
      if (latest) {
        session.title = latest.title;
        session.projectId = latest.projectId;

        // Preserve concurrent bookmark edits/additions from disk
        const seenBm = new Set<string>();
        const mergedBookmarks: MeetingSession['bookmarks'] = [];
        for (const b of latest.bookmarks) {
          seenBm.add(b.id);
          mergedBookmarks.push(b);
        }
        for (const b of session.bookmarks) {
          if (!seenBm.has(b.id)) {
            mergedBookmarks.push(b);
          }
        }
        mergedBookmarks.sort((a, b) => a.atMs - b.atMs);
        session.bookmarks = mergedBookmarks;

        if (opts?.nextCandidates) {
          // Preserve all committed candidates from latest disk state alongside newly generated candidates
          const committed = latest.candidates.filter((c) => c.status === 'committed');
          const nextIds = new Set(opts.nextCandidates.map((c) => c.id));
          session.candidates = [
            ...opts.nextCandidates,
            ...committed.filter((c) => !nextIds.has(c.id)),
          ];
        } else {
          // Preserve latest candidate status/committedWikiId/committedAt and user-edited fields by id
          const latestById = new Map(latest.candidates.map((c) => [c.id, c]));
          const seenCand = new Set<string>();
          const mergedCandidates: MemoryCandidate[] = [];
          for (const c of session.candidates) {
            seenCand.add(c.id);
            mergedCandidates.push(latestById.get(c.id) ?? c);
          }
          for (const c of latest.candidates) {
            if (!seenCand.has(c.id)) {
              mergedCandidates.push(c);
            }
          }
          session.candidates = mergedCandidates;
        }
      } else if (opts?.nextCandidates) {
        const committed = session.candidates.filter((c) => c.status === 'committed');
        const nextIds = new Set(opts.nextCandidates.map((c) => c.id));
        session.candidates = [
          ...opts.nextCandidates,
          ...committed.filter((c) => !nextIds.has(c.id)),
        ];
      }
      return this.commitSession(session);
    });
  }

  private setProgress(meetingId: string, prog: MeetingProgress): void {
    this.progress.set(meetingId, prog);
    this.changed();
  }

  private clearProgress(meetingId: string): void {
    if (this.progress.delete(meetingId)) {
      this.changed();
    }
  }

  private async commitSession(session: MeetingSession): Promise<MeetingSession> {
    if (this.deletedIds.has(session.id) || isMeetingDeleted(session.id)) return session;
    let saved: MeetingSession;
    try {
      saved = await saveMeeting(session);
    } catch (err) {
      if (this.deletedIds.has(session.id) || isMeetingDeleted(session.id)) {
        return session;
      }
      throw err;
    }
    if (this.deletedIds.has(saved.id) || isMeetingDeleted(saved.id)) return saved;
    if (this.activeMeeting?.id === saved.id || this.pendingOpenId === saved.id) {
      if (this.pendingOpenId === null || this.pendingOpenId === saved.id) {
        this.openSeq += 1;
        this.pendingOpenId = null;
      }
      this.activeMeeting = saved;
    }
    const item = summarizeMeeting(saved);
    const idx = this.meetings.findIndex((m) => m.id === saved.id);
    if (idx >= 0) {
      this.meetings = this.meetings.map((m) => (m.id === saved.id ? item : m));
    } else {
      this.meetings = [item, ...this.meetings];
    }
    this.meetings.sort((a, b) => b.startedAt - a.startedAt);
    this.changed();
    return saved;
  }

  private async refreshList(): Promise<void> {
    this.meetings = (await listMeetings()).filter((m) => !this.deletedIds.has(m.id) && !isMeetingDeleted(m.id));
  }

  private enqueue<T>(meetingId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(meetingId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => {});
    this.queues.set(meetingId, tail);
    void tail.finally(() => {
      if (this.queues.get(meetingId) === tail) {
        this.queues.delete(meetingId);
      }
    });
    return next;
  }

  private enqueueJob<T>(meetingId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.jobQueues.get(meetingId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => {});
    this.jobQueues.set(meetingId, tail);
    void tail.finally(() => {
      if (this.jobQueues.get(meetingId) === tail) {
        this.jobQueues.delete(meetingId);
      }
    });
    return next;
  }

  private notify(kind: 'success' | 'info' | 'warning' | 'error', text: string): void {
    this.emit('notice', { kind, text });
  }

  private changed(): void {
    this.emit('changed', this.state());
  }
}

function resolveSlideAt(marks: SlideTimelineMark[], atMs: number): number | null {
  let active: number | null = null;
  for (const m of marks) {
    if (m.atMs <= atMs + 1000) active = m.slideIndex;
    else break;
  }
  return active;
}

function closeWriter(writer: ActiveTrackWriter | null): Promise<void> {
  if (!writer) return Promise.resolve();
  const { stream } = writer;
  if (stream.destroyed || stream.writableFinished) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stream.off('close', finish);
      stream.off('error', finish);
      stream.off('finish', finish);
      resolve();
    };
    const timer = setTimeout(finish, 2000);
    timer.unref?.();
    stream.once('close', finish);
    stream.once('error', finish);
    stream.once('finish', finish);
    try {
      if (!stream.writableEnded) {
        stream.end(finish);
      } else {
        finish();
      }
    } catch {
      finish();
    }
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function delayAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return delay(ms);
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export { formatMeetingTimestamp };
