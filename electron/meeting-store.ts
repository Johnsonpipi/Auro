import { tr, uiLocale } from './i18n';
import { randomBytes } from 'crypto';
import { app, shell } from 'electron';
import { existsSync, statSync } from 'fs';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'fs/promises';
import * as path from 'path';
import type { MeetingListItem, MeetingMode, MeetingSession } from './types';

export const MEETING_MEDIA_SCHEME = 'aside-media';

export function isSafeMeetingId(id: string): boolean {
  return /^[a-z0-9_-]{6,48}$/i.test(id);
}

export function newMeetingId(): string {
  const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
  return `mtg_${stamp}_${randomBytes(3).toString('hex')}`;
}

export function newMeetingItemId(prefix: string): string {
  return `${prefix}_${randomBytes(4).toString('hex')}`;
}

export function meetingsRootDir(): string {
  return process.env.MEETING_TEST_ROOT || path.join(app.getPath('userData'), 'meetings');
}

export function meetingDir(id: string): string {
  if (!isSafeMeetingId(id)) throw new Error(`Invalid meeting id: ${id}`);
  return path.join(meetingsRootDir(), id);
}

export function meetingJsonPath(id: string): string {
  return path.join(meetingDir(id), 'session.json');
}

export function meetingAudioPath(id: string, fileName = 'audio.m4a'): string {
  const safeName = path.basename(fileName);
  if (safeName !== fileName || !/^[a-z0-9._-]+\.(m4a|wav|mp3|aac|mp4|flac|ogg)$/i.test(safeName)) {
    throw new Error(`Invalid audio file name: ${fileName}`);
  }
  return path.join(meetingDir(id), safeName);
}

export function meetingRawPcmPath(id: string, track: 'mix' | 'mic' | 'remote' = 'mix'): string {
  return path.join(meetingDir(id), `recording.${track}.pcm`);
}

export function meetingAudioUrl(id: string, fileName = 'audio.m4a'): string {
  const safeName = path.basename(fileName);
  return `${MEETING_MEDIA_SCHEME}://meetings/${encodeURIComponent(id)}/${encodeURIComponent(safeName)}`;
}

const meetingWriteQueues = new Map<string, Promise<unknown>>();
const deletedMeetingIds = new Set<string>();

export function markMeetingDeleted(id: string): void {
  if (isSafeMeetingId(id)) deletedMeetingIds.add(id);
}

export function clearMeetingDeleted(id: string): void {
  deletedMeetingIds.delete(id);
}

export function isMeetingDeleted(id: string): boolean {
  return deletedMeetingIds.has(id);
}

function serializeMeetingWrite<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const prev = meetingWriteQueues.get(id) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.catch(() => {});
  meetingWriteQueues.set(id, tail);
  void tail.finally(() => {
    if (meetingWriteQueues.get(id) === tail) meetingWriteQueues.delete(id);
  });
  return next;
}

async function writeAtomic(target: string, content: string): Promise<void> {
  await mkdir(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, content, 'utf8');
    await rename(tmp, target);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

export function formatDefaultMeetingTitle(mode: MeetingMode, startedAt: number, deckName?: string | null): string {
  const d = new Date(startedAt);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  const modeLabel = mode === 'online' ? tr('线上会议') : mode === 'offline' ? tr('线下会议') : tr('导入录音');
  const cleanDeck = deckName?.replace(/\.(pptx?|pdf|html)$/i, '').trim();
  return cleanDeck ? `${cleanDeck} · ${mm}-${dd} ${hh}:${min}` : `${modeLabel} ${mm}-${dd} ${hh}:${min}`;
}

export function summarizeMeeting(session: MeetingSession): MeetingListItem {
  let pendingMemoryCount = 0;
  let committedMemoryCount = 0;
  for (const c of session.candidates) {
    if (c.status === 'pending') pendingMemoryCount += 1;
    else if (c.status === 'committed') committedMemoryCount += 1;
  }
  return {
    id: session.id,
    title: session.title,
    mode: session.mode,
    status: session.status,
    projectId: session.projectId ?? null,
    deckName: session.deckName ?? null,
    startedAt: session.startedAt,
    durationMs: session.durationMs,
    hasAudio: session.hasAudio,
    segmentCount: session.segments.length,
    pendingMemoryCount,
    committedMemoryCount,
    error: session.error ?? null,
    updatedAt: session.updatedAt,
  };
}

function hasNonEmptyFileSync(filePath: string): boolean {
  try {
    const st = statSync(filePath);
    return st.isFile() && st.size > 0;
  } catch {
    return false;
  }
}

export function hasRawPcmFilesSync(id: string): boolean {
  if (!isSafeMeetingId(id)) return false;
  return (
    hasNonEmptyFileSync(meetingRawPcmPath(id, 'mic')) ||
    hasNonEmptyFileSync(meetingRawPcmPath(id, 'remote')) ||
    hasNonEmptyFileSync(meetingRawPcmPath(id, 'mix'))
  );
}

function hydrateSession(raw: MeetingSession): MeetingSession {
  const audioFileName = raw.audioFileName || (raw.hasAudio ? 'audio.m4a' : null);
  let hasAudio = false;
  if (audioFileName && isSafeMeetingId(raw.id)) {
    try {
      hasAudio = existsSync(meetingAudioPath(raw.id, audioFileName));
    } catch {
      hasAudio = false;
    }
  }
  const recoveredPcm = !hasAudio && isSafeMeetingId(raw.id) && hasRawPcmFilesSync(raw.id) ? true : undefined;
  return {
    ...raw,
    projectId: raw.projectId ?? null,
    deckId: raw.deckId ?? null,
    deckName: raw.deckName ?? null,
    endedAt: raw.endedAt ?? null,
    durationMs: Number.isFinite(raw.durationMs) ? Math.max(0, Math.round(raw.durationMs)) : 0,
    hasAudio,
    audioFileName: hasAudio ? audioFileName : null,
    audioUrl: hasAudio && audioFileName ? meetingAudioUrl(raw.id, audioFileName) : null,
    recoveredPcm,
    error: raw.error ?? null,
    failedRanges: Array.isArray(raw.failedRanges) && raw.failedRanges.length > 0 ? raw.failedRanges : undefined,
    segments: Array.isArray(raw.segments) ? [...raw.segments] : [],
    bookmarks: Array.isArray(raw.bookmarks) ? [...raw.bookmarks] : [],
    summary: raw.summary ?? null,
    candidates: Array.isArray(raw.candidates) ? [...raw.candidates] : [],
  };
}

export async function createMeeting(input: {
  id?: string;
  title?: string;
  mode: MeetingMode;
  status?: MeetingSession['status'];
  projectId?: string | null;
  deckId?: string | null;
  deckName?: string | null;
  startedAt?: number;
}): Promise<MeetingSession> {
  const id = input.id && isSafeMeetingId(input.id) ? input.id : newMeetingId();
  const startedAt = input.startedAt ?? Date.now();
  const nowIso = new Date().toISOString();
  const session: MeetingSession = {
    id,
    title: input.title?.trim() || formatDefaultMeetingTitle(input.mode, startedAt, input.deckName),
    mode: input.mode,
    status: input.status ?? 'recording',
    projectId: input.projectId ?? null,
    deckId: input.deckId ?? null,
    deckName: input.deckName ?? null,
    startedAt,
    endedAt: null,
    durationMs: 0,
    hasAudio: false,
    audioFileName: null,
    audioUrl: null,
    error: null,
    segments: [],
    bookmarks: [],
    summary: null,
    candidates: [],
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  clearMeetingDeleted(id);
  await mkdir(meetingDir(id), { recursive: true });
  await saveMeeting(session, { allowCreate: true });
  return session;
}

export async function loadMeeting(id: string): Promise<MeetingSession | null> {
  if (!isSafeMeetingId(id) || deletedMeetingIds.has(id)) return null;
  try {
    const raw = JSON.parse(await readFile(meetingJsonPath(id), 'utf8')) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const session = raw as MeetingSession;
    if (typeof session.id !== 'string') return null;
    return hydrateSession(session);
  } catch {
    return null;
  }
}

export async function saveMeeting(
  session: MeetingSession,
  opts?: { allowCreate?: boolean },
): Promise<MeetingSession> {
  if (!isSafeMeetingId(session.id)) throw new Error(`Invalid meeting id: ${session.id}`);
  if (deletedMeetingIds.has(session.id) && !opts?.allowCreate) {
    throw new Error(`Meeting has been deleted: ${session.id}`);
  }
  return serializeMeetingWrite(session.id, async () => {
    if (deletedMeetingIds.has(session.id)) {
      if (opts?.allowCreate) {
        deletedMeetingIds.delete(session.id);
      } else {
        throw new Error(`Meeting has been deleted: ${session.id}`);
      }
    }
    const hydrated = hydrateSession({
      ...session,
      updatedAt: new Date().toISOString(),
    });
    await writeAtomic(meetingJsonPath(hydrated.id), JSON.stringify(hydrated, null, 2));
    return hydrated;
  });
}

/**
 * On startup, detect any sessions that were interrupted mid-recording or mid-processing
 * (e.g. app crash / force-quit). Marks interrupted sessions cleanly so users can retry
 * without losing audio or getting stuck in an eternal "recording" spinner.
 */
export async function recoverInterruptedMeetings(options?: {
  excludeIds?: Iterable<string>;
  shouldSkip?: (id: string) => boolean;
}): Promise<number> {
  const root = meetingsRootDir();
  if (!existsSync(root)) return 0;
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const excluded = options?.excludeIds ? new Set(options.excludeIds) : null;
  const isSkipped = (id: string) =>
    Boolean(deletedMeetingIds.has(id) || excluded?.has(id) || options?.shouldSkip?.(id));
  let recovered = 0;

  for (const entry of entries) {
    if (!entry.isDirectory() || !isSafeMeetingId(entry.name)) continue;
    if (isSkipped(entry.name)) continue;
    const session = await loadMeeting(entry.name);
    if (!session || isSkipped(session.id)) continue;

    if (session.status === 'recording' || session.status === 'transcribing' || session.status === 'processing') {
      const micPath = meetingRawPcmPath(session.id, 'mic');
      const remotePath = meetingRawPcmPath(session.id, 'remote');
      const mixPath = meetingRawPcmPath(session.id, 'mix');
      const [micStat, remoteStat, mixStat] = await Promise.all([
        stat(micPath).catch(() => null),
        stat(remotePath).catch(() => null),
        stat(mixPath).catch(() => null),
      ]);
      if (isSkipped(session.id)) continue;
      const maxPcmBytes = Math.max(micStat?.size ?? 0, remoteStat?.size ?? 0, mixStat?.size ?? 0);
      const hasRaw = maxPcmBytes > 0;

      session.recoveredPcm = hasRaw || undefined;
      if (session.status === 'recording') {
        const pcmDurationMs = maxPcmBytes > 0 ? Math.round((maxPcmBytes / (2 * 16000)) * 1000) : 0;
        const updatedEpoch = Date.parse(session.updatedAt);
        const snapshotDurationMs =
          Number.isFinite(updatedEpoch) && updatedEpoch > session.startedAt
            ? updatedEpoch - session.startedAt
            : 0;
        const estimatedDurationMs = Math.max(session.durationMs, pcmDurationMs, snapshotDurationMs);
        session.durationMs = estimatedDurationMs;
        session.endedAt = session.endedAt ?? (session.startedAt + estimatedDurationMs);
      }

      if (session.segments.length > 0 && !hasRaw && session.status === 'processing') {
        session.status = 'failed';
        session.error = tr('上次 AI 提炼意外中断，可点击「重新提炼」继续生成纪要与 Memory');
      } else if (hasRaw || session.hasAudio) {
        session.status = 'failed';
        session.error = tr('上次处理未完成，原始录音已安全保留，可点击「重试处理」恢复转写与提炼');
      } else if (session.segments.length > 0) {
        session.status = 'ready';
        session.error = null;
      } else {
        session.status = 'failed';
        session.error = tr('上次录音意外中断且未采集到有效音频');
      }

      if (isSkipped(session.id)) continue;
      await saveMeeting(session);
      recovered += 1;
    }
  }

  return recovered;
}

export async function listMeetings(): Promise<MeetingListItem[]> {
  const root = meetingsRootDir();
  if (!existsSync(root)) return [];
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const items: MeetingListItem[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !isSafeMeetingId(entry.name) || deletedMeetingIds.has(entry.name)) continue;
    const session = await loadMeeting(entry.name);
    if (session) items.push(summarizeMeeting(session));
  }
  items.sort((a, b) => b.startedAt - a.startedAt);
  return items;
}

export async function removeMeeting(id: string): Promise<boolean> {
  if (!isSafeMeetingId(id)) return false;
  const dir = meetingDir(id);
  deletedMeetingIds.add(id);
  return serializeMeetingWrite(id, async () => {
    if (!existsSync(dir)) return false;
    try {
      if (process.env.MEETING_TEST_ROOT) {
        await rm(dir, { recursive: true, force: true });
        return true;
      }
      await shell.trashItem(dir);
      return true;
    } catch (err) {
      if (existsSync(dir)) deletedMeetingIds.delete(id);
      throw err;
    }
  });
}

export function formatMeetingTimestamp(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = totalSeconds % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${String(h).padStart(2, '0')}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function renderMeetingMarkdown(session: MeetingSession): string {
  const lines: string[] = [];
  const dateStr = new Date(session.startedAt).toLocaleString(uiLocale(), { hour12: false });
  const modeLabel = session.mode === 'online' ? tr('线上会议') : session.mode === 'offline' ? tr('线下会议') : tr('导入录音');
  lines.push(`# ${session.title}`);
  lines.push('');
  lines.push(tr('- **时间**：{0}', dateStr));
  lines.push(tr('- **类型**：{0}', modeLabel));
  lines.push(tr('- **时长**：{0}', formatMeetingTimestamp(session.durationMs)));
  if (session.deckName) lines.push(tr('- **关联演示文稿**：{0}', session.deckName));
  lines.push('');

  if (session.summary) {
    lines.push(tr('## 会议纪要'));
    lines.push('');
    if (session.summary.headline) {
      lines.push(`> ${session.summary.headline}`);
      lines.push('');
    }
    if (session.summary.keyPoints.length > 0) {
      lines.push(tr('### 核心讨论脉络'));
      for (const kp of session.summary.keyPoints) lines.push(`- ${kp}`);
      lines.push('');
    }
    if (session.summary.decisions.length > 0) {
      lines.push(tr('### 现场拍板与共识'));
      for (const d of session.summary.decisions) lines.push(`- ${d}`);
      lines.push('');
    }
    if (session.summary.actionItems.length > 0) {
      lines.push(tr('### 待办跟进'));
      for (const item of session.summary.actionItems) {
        lines.push(`- [ ] ${item.owner ? `**${item.owner}**${tr('：')}` : ''}${item.text}`);
      }
      lines.push('');
    }
  }

  if (session.bookmarks.length > 0) {
    lines.push(tr('## 场中重点标记'));
    lines.push('');
    for (const bm of session.bookmarks) {
      const slideTag = bm.slideIndex ? ` [P${bm.slideIndex}]` : '';
      lines.push(`- \`${formatMeetingTimestamp(bm.atMs)}\`${slideTag} ${bm.note || tr('重点时刻')}`);
    }
    lines.push('');
  }

  lines.push(tr('## 完整转写'));
  lines.push('');
  if (session.segments.length === 0) {
    lines.push(tr('（无转写文本）'));
  } else {
    for (const seg of session.segments) {
      const sp = seg.speaker === 'self' ? tr('[我方]') : seg.speaker === 'other' ? tr('[对方]') : tr('[现场]');
      const slideTag = seg.slideIndex ? ` [P${seg.slideIndex}]` : '';
      const star = seg.starred ? ' ⭐' : '';
      lines.push(`- \`${formatMeetingTimestamp(seg.startMs)}\` **${sp}**${slideTag}${star} ${seg.text}`);
    }
  }
  lines.push('');
  return lines.join('\n');
}
