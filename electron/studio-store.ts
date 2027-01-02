import { matchesMessage, tr } from './i18n';
import { validateComposition, stale } from './studio-charts/snapshot';
import { mutationKey } from './studio-charts/edit';
import { showcaseMutationKey } from './studio-showcase/edit';
import { validateShowcaseComposition } from './studio-showcase/snapshot';
import { createHash, randomBytes } from 'crypto';
import { app, shell } from 'electron';
import { existsSync } from 'fs';
import { copyFile, link, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'fs/promises';
import * as path from 'path';
import { normalizeScriptText } from './pace';
import {
  assembleDeckHtml,
  buildDeckThemeStyleTag,
  deckTextLanguage,
  extractSlidePlainText,
  extractSlotsFromSections,
  hasTagAttr,
  isDarkHexColor,
  LEGACY_BUILTIN_STYLE_ALIASES,
  normalizeStyleId,
  parseSrcsetCandidates,
  pickSurfaceColorForPageBg,
  reconcileDeckChrome,
  reconcileTemplateSections,
  removeTagAttr,
  runtimeDir,
  sanitizeCssColorOrBackground,
  sanitizeSectionHtml,
  setTagAttr,
  styleDir,
} from './ppt-styles';
import {
  PptStyleId,
  StudioChatChannel,
  StudioChatMessage,
  StudioChatSession,
  StudioChatSessionSummary,
  StudioOutline,
  StudioProject,
  StudioProjectCover,
  StudioProjectSummary,
  StudioSlide,
  StudioSlotSummary,
  StudioTemplateDraft,
} from './types';

const RUNTIME_FILES = ['deck-stage.js', 'image-slot.js', 'studio-guest.js'];

const studioWriteQueues = new Map<string, Promise<unknown>>();
const deletedStudioProjectKeys = new Set<string>();

interface FileStatFingerprint {
  mtimeNs: bigint;
  size: bigint;
  ino: bigint;
}

interface CachedStudioSummaryEntry {
  stat: FileStatFingerprint;
  hasSlides: boolean;
  summary: StudioProjectSummary;
}

interface CachedSidecarEntry {
  stat: FileStatFingerprint;
  slotUrls: Map<string, string>;
}

interface CachedProjectSlotsEntry {
  deckVersion: number;
  sectionHtmls: string[];
  sidecarPresent: boolean;
  sidecarStat: FileStatFingerprint | null;
  slots: StudioSlotSummary[];
}

const STUDIO_SUMMARY_CACHE_MAX = 256;
const STUDIO_LAST_GOOD_STAT_MAX = 256;
const SIDECAR_DATA_CACHE_MAX = 8;
const PROJECT_SLOTS_CACHE_MAX = 24;
const STUDIO_LIST_CONCURRENCY = 12;

const lastKnownGoodProjectStat = new Map<string, FileStatFingerprint>();
const studioSummaryCache = new Map<string, CachedStudioSummaryEntry>();
const sidecarDataCache = new Map<string, CachedSidecarEntry>();
const projectSlotsCache = new Map<string, CachedProjectSlotsEntry>();

function sameStatFingerprint(a: FileStatFingerprint | null | undefined, b: FileStatFingerprint | null | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.mtimeNs === b.mtimeNs && a.size === b.size && a.ino === b.ino;
}

async function statFingerprint(filePath: string): Promise<FileStatFingerprint | null> {
  try {
    const st = await stat(filePath, { bigint: true });
    if (!st.isFile()) return null;
    return { mtimeNs: st.mtimeNs, size: st.size, ino: st.ino };
  } catch {
    return null;
  }
}

function lruSet<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function lruGet<K, V>(map: Map<K, V>, key: K): V | undefined {
  const val = map.get(key);
  if (val !== undefined) {
    map.delete(key);
    map.set(key, val);
  }
  return val;
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let cursor = 0;
  const runners = Array.from({ length: limit }, async () => {
    while (true) {
      const idx = cursor;
      cursor += 1;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
  return results;
}

function invalidateStudioProjectCaches(id: string): void {
  const dir = studioProjectDir(id);
  const projectJsonPath = path.join(dir, 'project.json');
  const sidecarPath = path.join(dir, 'deck', '.image-slots.state.json');
  lastKnownGoodProjectStat.delete(projectJsonPath);
  studioSummaryCache.delete(projectJsonPath);
  sidecarDataCache.delete(sidecarPath);
  projectSlotsCache.delete(`${studioRootDir()}:${id}`);
}

function isValidStudioProjectJson(raw: string): boolean {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    const project = parsed as Partial<StudioProject>;
    return typeof project.id === 'string' && Array.isArray(project.slides) && Array.isArray(project.messages);
  } catch {
    return false;
  }
}

async function backupFileAtomic(srcPath: string, destPath: string): Promise<void> {
  const tmp = `${destPath}.${process.pid}-${randomBytes(4).toString('hex')}.tmp`;
  try {
    try {
      await link(srcPath, tmp);
    } catch {
      await copyFile(srcPath, tmp);
    }
    await rename(tmp, destPath);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

function summarizeStudioProjectForList(p: StudioProject, hasDeckHtml: boolean): StudioProjectSummary {
  const effectivePhase =
    p.phase === 'generating' && !['generating', 'checking'].includes(p.slideJob?.phase ?? '')
      ? (p.slides?.length ?? 0) > 0
        ? 'ready'
        : 'outline'
      : p.phase;
  const base = summarizeStudioProject(effectivePhase === p.phase ? p : { ...p, phase: effectivePhase });
  return { ...base, hasDeckHtml };
}

function deletedProjectKey(id: string): string {
  return `${studioRootDir()}:${id}`;
}

export function markStudioProjectDeleted(id: string): void {
  if (!isSafeStudioId(id)) return;
  deletedStudioProjectKeys.add(deletedProjectKey(id));
}

export function clearStudioProjectDeleted(id: string): void {
  if (!isSafeStudioId(id)) return;
  deletedStudioProjectKeys.delete(deletedProjectKey(id));
}

export function isStudioProjectDeleted(id: string): boolean {
  if (!isSafeStudioId(id)) return false;
  return deletedStudioProjectKeys.has(deletedProjectKey(id));
}

function serializeStudioWrite<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
  const prev = studioWriteQueues.get(projectId) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.catch(() => {});
  studioWriteQueues.set(projectId, tail);
  void tail.finally(() => {
    if (studioWriteQueues.get(projectId) === tail) {
      studioWriteQueues.delete(projectId);
    }
  });
  return next;
}

// Writes go through a temp file then rename. Each write gets its own temp name, because slides
// generated in parallel can save the same file at the same moment.
async function writeAtomic(target: string, content: string): Promise<void> {
  const tmp = `${target}.${process.pid}-${randomBytes(4).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, content, 'utf8');
    await rename(tmp, target);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

// The attribute that ties a <section> in deck/index.html back to its StudioSlide, so rail
// reorders, duplicates and deletes made inside the canvas can be matched by id.
export const SLIDE_ID_ATTR = 'data-slide-id';

export function newStudioId(): string {
  return randomBytes(6).toString('hex');
}

export function isSafeStudioId(id: string): boolean {
  return /^[a-z0-9_-]{6,32}$/i.test(id);
}

export function studioRootDir(): string {
  return process.env.STUDIO_TEST_ROOT || path.join(app.getPath('userData'), 'studio');
}

export function studioProjectDir(id: string): string {
  if (!isSafeStudioId(id)) throw new Error(`Invalid studio project id: ${id}`);
  return path.join(studioRootDir(), id);
}

export function studioDeckDir(id: string): string {
  return path.join(studioProjectDir(id), 'deck');
}

export function studioDeckHtmlPath(id: string): string {
  return path.join(studioDeckDir(id), 'index.html');
}

export function studioAssetsDir(id: string): string {
  return path.join(studioDeckDir(id), 'assets');
}

export function studioOutlineMdPath(id: string): string {
  return path.join(studioProjectDir(id), 'outline.md');
}

export function slideFingerprint(sectionHtml: string, cardsJson = ''): string {
  return createHash('sha1').update(sectionHtml).update('\n---\n').update(cardsJson).digest('hex').slice(0, 16);
}

// Hash of visible slide text only (ignores style/attribute tweaks), used to detect when cards go stale.
export function slideTextHash(sectionHtml: string): string {
  const { title, text } = extractSlidePlainText(sectionHtml || '');
  const normalized = `${title}\n${text}`.replace(/\s+/g, ' ').trim();
  const hash = createHash('sha1').update(normalized);
  // SVG values count toward narration freshness. Ticks, theme and highlight do not.
  for (const match of sectionHtml.matchAll(/ data-chart-values="([a-f0-9]{24})"/g)) hash.update(match[1]);
  return hash.digest('hex').slice(0, 16);
}

// Hash of the complete rendered section markup, used to skip redundant PDF re-renders when only scripts changed.
export function slideHtmlHash(sectionHtml: string): string {
  return createHash('sha1').update(sectionHtml || '').digest('hex').slice(0, 16);
}

// Hash of the full assembled deck HTML (including <head> theme/style CSS and all sections).
export function deckHtmlHash(fullHtml: string): string {
  return createHash('sha256').update(fullHtml || '').digest('hex').slice(0, 24);
}

export function slideCardsHash(cards?: unknown): string {
  return createHash('sha1').update(JSON.stringify(cards ?? {})).digest('hex').slice(0, 16);
}

export function packSyncFingerprint(htmlHash: string, cardsHash: string): string {
  return `${htmlHash}:${cardsHash}`;
}

export function parseSyncFingerprint(raw?: string): { htmlHash: string; cardsHash: string } | null {
  if (!raw || !raw.includes(':')) return null;
  const [htmlHash, cardsHash] = raw.split(':');
  if (!htmlHash || !cardsHash) return null;
  return { htmlHash, cardsHash };
}

// Marks a slide's speaker cards as aligned with its current canvas text.
export function stampSlideCardsAligned(slide: StudioSlide): void {
  slide.cardsHtmlHash = slideTextHash(slide.sectionHtml);
  slide.cardsStale = false;
}

// Updates a slide's HTML and marks cardsStale=true if visible text diverged while cards were not updated.
export function updateSlideHtmlAndCheckStale(
  slide: StudioSlide,
  nextSectionHtml: string,
  cardsAlsoUpdated = false,
): boolean {
  const baseline = slide.cardsHtmlHash ?? (slide.cards ? slideTextHash(slide.sectionHtml) : undefined);
  slide.sectionHtml = nextSectionHtml;
  const nextTextHash = slideTextHash(nextSectionHtml);
  if (cardsAlsoUpdated) {
    slide.cardsHtmlHash = nextTextHash;
    slide.cardsStale = false;
    return false;
  }
  if (slide.cards && baseline) {
    slide.cardsHtmlHash = baseline;
    slide.cardsStale = nextTextHash !== baseline;
    return slide.cardsStale;
  }
  slide.cardsStale = false;
  return false;
}

export function summarizeStudioProject(p: StudioProject): StudioProjectSummary {
  const slides = p.slides ?? [];
  const visibleSlides = slides.filter((s) => !s.skip);
  const firstSlide = visibleSlides[0] ?? slides[0];
  const outlineSlides = p.outline?.slides ?? [];
  const visibleOutline = outlineSlides.filter((s) => !s.skip);
  const firstOutline = visibleOutline[0] ?? outlineSlides[0];

  const kicker = (firstSlide?.chapter || firstOutline?.chapter || p.outline?.positioning || '').trim().slice(0, 48);
  const headline = (firstSlide?.title || firstOutline?.title || p.title || '').trim().slice(0, 80);
  const conclusion = (firstSlide?.conclusion || firstOutline?.conclusion || '').trim().slice(0, 100);
  const outlineTitles = (visibleOutline.length > 0 ? visibleOutline : visibleSlides)
    .slice(0, 4)
    .map((s) => (s.title || '').trim())
    .filter(Boolean);

  const cover: StudioProjectCover = {
    ...(kicker ? { kicker } : {}),
    headline,
    ...(conclusion ? { conclusion } : {}),
    outlineTitles,
  };

  return {
    id: p.id,
    ...(p.kind ? { kind: p.kind } : {}),
    title: p.title,
    phase: p.phase,
    styleId: p.outline?.styleId,
    ...(p.outline?.playbookId ? { playbookId: p.outline.playbookId } : {}),
    slideCount: slides.length || outlineSlides.length || 0,
    deckVersion: p.deckVersion || 0,
    hasDeckHtml: slides.length > 0 && isSafeStudioId(p.id) && existsSync(studioDeckHtmlPath(p.id)),
    cover,
    updatedAt: p.updatedAt,
    wikiId: p.wikiId,
    linkedDeckId: p.linkedDeckId,
    ...(p.kind === 'template' && p.templateDraft
      ? {
          templateStyleId: p.templateDraft.styleId,
          templatePublished: Boolean(p.templateDraft.publishedAt),
          templatePalette: p.templateDraft.palette,
          templateAccentColor: p.templateDraft.accentColor,
          templateVibe: p.templateDraft.vibe,
        }
      : {}),
  };
}

function parseAndHydrateStudioProject(raw: string, forEditing = false): StudioProject | null {
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const project = parsed as Partial<StudioProject>;
  if (typeof project.id !== 'string' || !Array.isArray(project.slides) || !Array.isArray(project.messages)) {
    return null;
  }
  if (typeof project.updatedAt !== 'string') project.updatedAt = '';
  if (typeof project.createdAt !== 'string') project.createdAt = project.updatedAt;
  if (typeof project.title !== 'string') project.title = project.id;
  const hydrated = project as StudioProject;
  if (hydrated.outline?.styleId) {
    hydrated.outline.styleId = normalizeStyleId(hydrated.outline.styleId);
  }
  if (hydrated.templateDraft?.styleId && hydrated.templateDraft.styleId in LEGACY_BUILTIN_STYLE_ALIASES) {
    delete hydrated.templateDraft.styleId;
  }
  // Auto-heal any double-escaped "\\n" sequences stored in saved verbatim scripts
  if (Array.isArray(hydrated.slides)) {
    for (const slide of hydrated.slides) {
      if (slide.cards?.verbatim && typeof slide.cards.verbatim.script === 'string') {
        const cleaned = normalizeScriptText(slide.cards.verbatim.script);
        if (cleaned !== slide.cards.verbatim.script) {
          slide.cards.verbatim.script = cleaned;
        }
      }
    }
  }
  // Hydrate deduplicated active deck session messages (saved as [] on disk to avoid writing project.messages twice)
  if (hydrated.sessions && hydrated.sessions.length > 0) {
    for (const s of hydrated.sessions) {
      if (!Array.isArray(s.messages)) s.messages = [];
    }
    const deckSessions = hydrated.sessions.filter((s) => normalizeChatChannel(s.channel) === 'deck');
    const activeDeck = hydrated.activeSessionId
      ? deckSessions.find((s) => s.id === hydrated.activeSessionId) ?? deckSessions[0]
      : deckSessions[0];
    if (activeDeck) {
      hydrated.activeSessionId = activeDeck.id;
      if (activeDeck.messages.length === 0 && hydrated.messages.length > 0) {
        activeDeck.messages = hydrated.messages;
      }
    }
    const scriptSessions = hydrated.sessions.filter((s) => normalizeChatChannel(s.channel) === 'script');
    if (scriptSessions.length > 0) {
      const activeScript = hydrated.activeScriptSessionId
        ? scriptSessions.find((s) => s.id === hydrated.activeScriptSessionId) ?? scriptSessions[0]
        : scriptSessions[0];
      hydrated.activeScriptSessionId = activeScript.id;
    } else if (hydrated.activeScriptSessionId) {
      hydrated.activeScriptSessionId = undefined;
    }
  } else if (hydrated.activeScriptSessionId) {
    hydrated.activeScriptSessionId = undefined;
  }
  // The editor restores preceding revisions and refreshes deck.html before displaying a project.
  if (!forEditing && hydrated.phase === 'generating' && !['generating', 'checking'].includes(hydrated.slideJob?.phase ?? '')) {
    hydrated.slides = hydrated.slides.map((s) =>
      s.status === 'generating' ? { ...s, status: 'error', error: tr('上次生成没有完成，可按大纲重新生成') } : s,
    );
    hydrated.phase = hydrated.slides.length > 0 ? 'ready' : 'outline';
  }
  return hydrated;
}

export async function loadStudioProject(id: string, { forEditing = false } = {}): Promise<StudioProject | null> {
  if (!isSafeStudioId(id)) return null;
  const dir = studioProjectDir(id);
  const primaryPath = path.join(dir, 'project.json');
  const backupPath = path.join(dir, 'project.json.bak');

  let primaryErr: unknown = null;
  let primaryInvalidStructure = false;
  try {
    const [fp, raw] = await Promise.all([
      statFingerprint(primaryPath),
      readFile(primaryPath, 'utf8'),
    ]);
    const hydrated = parseAndHydrateStudioProject(raw, forEditing);
    if (hydrated) {
      if (fp) {
        lruSet(lastKnownGoodProjectStat, primaryPath, fp, STUDIO_LAST_GOOD_STAT_MAX);
        const hasSlides = (hydrated.slides?.length ?? 0) > 0;
        const deckHtmlPresent = hasSlides && (await statFingerprint(studioDeckHtmlPath(id))) !== null;
        lruSet(
          studioSummaryCache,
          primaryPath,
          {
            stat: fp,
            hasSlides,
            summary: summarizeStudioProjectForList(hydrated, deckHtmlPresent),
          },
          STUDIO_SUMMARY_CACHE_MAX,
        );
      }
      return hydrated;
    }
    primaryInvalidStructure = true;
  } catch (err) {
    primaryErr = err;
  }

  // Automatic fallback to rolling backup project.json.bak when primary JSON is corrupted or invalid.
  const isMissingPrimary =
    primaryErr !== null &&
    typeof primaryErr === 'object' &&
    'code' in primaryErr &&
    (primaryErr as NodeJS.ErrnoException).code === 'ENOENT';

  try {
    const bakRaw = await readFile(backupPath, 'utf8');
    const recovered = parseAndHydrateStudioProject(bakRaw, forEditing);
    if (recovered) {
      const reason = primaryInvalidStructure
        ? 'invalid project structure'
        : primaryErr instanceof Error
          ? primaryErr.message
          : String(primaryErr);
      console.warn(`[studio-store] project.json corrupted for ${id} (${reason}); recovered from project.json.bak`);
      return recovered;
    }
  } catch {
    // No usable backup
  }

  if (primaryErr && !isMissingPrimary) {
    console.warn(
      `[studio-store] failed to load project.json for ${id} and no valid project.json.bak backup was available:`,
      primaryErr instanceof Error ? primaryErr.message : String(primaryErr),
    );
  }
  return null;
}

export function normalizeChatChannel(channel?: StudioChatChannel): StudioChatChannel {
  return channel === 'script' ? 'script' : 'deck';
}

export function getChannelSessions(project: StudioProject, channel: StudioChatChannel): StudioChatSession[] {
  if (!project.sessions || project.sessions.length === 0) return [];
  const target = normalizeChatChannel(channel);
  return project.sessions.filter((s) => normalizeChatChannel(s.channel) === target);
}

export function getActiveChannelSessionId(project: StudioProject, channel: StudioChatChannel): string | undefined {
  return normalizeChatChannel(channel) === 'script' ? project.activeScriptSessionId : project.activeSessionId;
}

export function getActiveChannelSession(
  project: StudioProject,
  channel: StudioChatChannel,
): StudioChatSession | undefined {
  const list = getChannelSessions(project, channel);
  if (list.length === 0) return undefined;
  const activeId = getActiveChannelSessionId(project, channel);
  return (activeId ? list.find((s) => s.id === activeId) : undefined) ?? list[0];
}

export function getChannelMessages(project: StudioProject, channel: StudioChatChannel): StudioChatMessage[] {
  if (normalizeChatChannel(channel) === 'script') {
    return getActiveChannelSession(project, 'script')?.messages ?? [];
  }
  return project.messages;
}

export function deriveChatSessionTitle(messages: StudioChatMessage[], fallback = tr('新对话')): string {
  const firstUser = messages.find((m) => m.role === 'user' && m.text.trim());
  if (!firstUser) return fallback;
  const compact = firstUser.text.replace(/\s+/g, ' ').trim();
  return compact.length > 22 ? `${compact.slice(0, 22)}…` : compact;
}

export function syncActiveChatSession(project: StudioProject): void {
  if (!project.sessions || project.sessions.length === 0) {
    if (project.activeScriptSessionId) project.activeScriptSessionId = undefined;
    return;
  }

  const deckSessions = getChannelSessions(project, 'deck');
  if (deckSessions.length > 0) {
    let activeDeck = project.activeSessionId
      ? deckSessions.find((s) => s.id === project.activeSessionId)
      : undefined;
    if (!activeDeck) {
      activeDeck = deckSessions[0];
      project.activeSessionId = activeDeck.id;
    }
    activeDeck.messages = project.messages;
    if (project.messages.length > 0) {
      const lastDeckMsgAt = project.messages[project.messages.length - 1]?.createdAt;
      if (lastDeckMsgAt && (!activeDeck.updatedAt || lastDeckMsgAt > activeDeck.updatedAt)) {
        activeDeck.updatedAt = lastDeckMsgAt;
      }
      if (!activeDeck.title.trim() || matchesMessage(activeDeck.title, '新对话')) {
        activeDeck.title = deriveChatSessionTitle(project.messages, tr('新对话'));
      }
    }
  }

  const scriptSessions = getChannelSessions(project, 'script');
  if (scriptSessions.length > 0) {
    let activeScript = project.activeScriptSessionId
      ? scriptSessions.find((s) => s.id === project.activeScriptSessionId)
      : undefined;
    if (!activeScript) {
      activeScript = scriptSessions[0];
      project.activeScriptSessionId = activeScript.id;
    }
    if (!Array.isArray(activeScript.messages)) activeScript.messages = [];
    if (activeScript.messages.length > 0) {
      const lastScriptMsgAt = activeScript.messages[activeScript.messages.length - 1]?.createdAt;
      if (lastScriptMsgAt && (!activeScript.updatedAt || lastScriptMsgAt > activeScript.updatedAt)) {
        activeScript.updatedAt = lastScriptMsgAt;
      }
      if (!activeScript.title.trim() || matchesMessage(activeScript.title, '新对话') || matchesMessage(activeScript.title, '讲稿对话')) {
        activeScript.title = deriveChatSessionTitle(activeScript.messages, tr('新对话'));
      }
    }
  } else if (project.activeScriptSessionId) {
    project.activeScriptSessionId = undefined;
  }
}

export function summarizeChatSessions(project: StudioProject): StudioChatSessionSummary[] | undefined {
  if (!project.sessions || project.sessions.length === 0) return undefined;
  syncActiveChatSession(project);
  return project.sessions
    .map((s) => {
      const channel = normalizeChatChannel(s.channel);
      const msgs = Array.isArray(s.messages) ? s.messages : [];
      const totalTokens = msgs.reduce((sum, m) => sum + (m.usage?.totalTokens ?? 0), 0);
      return {
        id: s.id,
        channel,
        title: s.title || deriveChatSessionTitle(msgs),
        messageCount: msgs.length,
        updatedAt: s.updatedAt,
        ...(totalTokens > 0 ? { totalTokens } : {}),
      };
    })
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/**
 * Prune orphaned revision entries whose slideId no longer exists in either `project.slides`
 * or `project.outline.slides` so `project.json` does not grow monotonically across deletions.
 */
export function pruneOrphanedProjectRevisions(project: StudioProject): number {
  const liveIds = new Set<string>();
  for (const slide of project.slides ?? []) {
    if (slide?.id) liveIds.add(slide.id);
  }
  for (const spec of project.outline?.slides ?? []) {
    if (spec?.id) liveIds.add(spec.id);
  }

  let removed = 0;
  if (project.revisions && typeof project.revisions === 'object') {
    for (const slideId of Object.keys(project.revisions)) {
      if (!liveIds.has(slideId)) {
        delete project.revisions[slideId];
        removed += 1;
      }
    }
  }
  if (project.scriptRevisions && typeof project.scriptRevisions === 'object') {
    for (const slideId of Object.keys(project.scriptRevisions)) {
      if (!liveIds.has(slideId)) {
        delete project.scriptRevisions[slideId];
        removed += 1;
      }
    }
  }
  return removed;
}

async function saveStudioProjectUnlocked(project: StudioProject): Promise<void> {
  if (isStudioProjectDeleted(project.id)) return;
  const dir = studioProjectDir(project.id);
  await mkdir(dir, { recursive: true });
  pruneOrphanedProjectRevisions(project);
  project.stateRevision = (project.stateRevision || 0) + 1;
  project.updatedAt = new Date().toISOString();
  syncActiveChatSession(project);
  // Deduplicate active deck session's messages on disk (top-level `project.messages` is the canonical
  // deck copy; `loadStudioProject` re-hydrates `activeDeck.messages = project.messages` on load).
  // Script sessions stay single-source-of-truth inside `sessions[i].messages`.
  const activeSessId = project.activeSessionId;
  const serializedProject =
    activeSessId && project.sessions && project.sessions.length > 0
      ? {
          ...project,
          sessions: project.sessions.map((s) =>
            s.id === activeSessId && normalizeChatChannel(s.channel) === 'deck'
              ? { ...s, messages: [] }
              : s,
          ),
        }
      : project;
  const projectJsonPath = path.join(dir, 'project.json');
  const backupJsonPath = path.join(dir, 'project.json.bak');
  // Roll the previous valid project.json into project.json.bak before overwriting so disk corruption can auto-recover.
  // Fast path: if project.json still matches our last-known-good stat, hardlink/copy directly without re-reading or re-parsing.
  try {
    const prevFp = await statFingerprint(projectJsonPath);
    if (prevFp) {
      const knownGood = lastKnownGoodProjectStat.get(projectJsonPath);
      if (knownGood && sameStatFingerprint(knownGood, prevFp)) {
        await backupFileAtomic(projectJsonPath, backupJsonPath);
      } else {
        const prevRaw = await readFile(projectJsonPath, 'utf8');
        if (isValidStudioProjectJson(prevRaw)) {
          await writeAtomic(backupJsonPath, prevRaw);
        }
      }
    }
  } catch {
    // No existing valid project.json to back up
  }
  if (project.outline) {
    await writeAtomic(studioOutlineMdPath(project.id), formatOutlineMarkdown(project.outline));
  }
  // The JSON snapshot is the final commit point. All other files are derived from it.
  await writeAtomic(projectJsonPath, JSON.stringify(serializedProject, null, 2));
  const nextFp = await statFingerprint(projectJsonPath);
  if (nextFp) {
    lruSet(lastKnownGoodProjectStat, projectJsonPath, nextFp, STUDIO_LAST_GOOD_STAT_MAX);
    const hasSlides = (project.slides?.length ?? 0) > 0;
    const hasDeckHtml = hasSlides && existsSync(studioDeckHtmlPath(project.id));
    lruSet(
      studioSummaryCache,
      projectJsonPath,
      {
        stat: nextFp,
        hasSlides,
        summary: summarizeStudioProjectForList(project, hasDeckHtml),
      },
      STUDIO_SUMMARY_CACHE_MAX,
    );
  } else {
    lastKnownGoodProjectStat.delete(projectJsonPath);
    studioSummaryCache.delete(projectJsonPath);
  }
}

export async function saveStudioProject(project: StudioProject): Promise<void> {
  await serializeStudioWrite(project.id, () => saveStudioProjectUnlocked(project));
}

async function listStudioProjectsInternal(loadFirstForEditing: boolean): Promise<{
  summaries: StudioProjectSummary[];
  firstProject: StudioProject | null;
}> {
  const root = studioRootDir();
  let ids: string[] = [];
  try {
    ids = await readdir(root);
  } catch {
    return { summaries: [], firstProject: null };
  }
  const safeIds = ids.filter(isSafeStudioId);
  const freshLoaded = new Map<string, StudioProject>();

  const maybeSummaries = await mapWithConcurrency(safeIds, STUDIO_LIST_CONCURRENCY, async (id) => {
    const projectJsonPath = path.join(studioProjectDir(id), 'project.json');
    const deckHtmlPath = studioDeckHtmlPath(id);
    const [fp, deckHtmlFp] = await Promise.all([
      statFingerprint(projectJsonPath),
      statFingerprint(deckHtmlPath),
    ]);
    const deckHtmlExists = deckHtmlFp !== null;
    if (fp) {
      const cached = lruGet(studioSummaryCache, projectJsonPath);
      if (cached && sameStatFingerprint(cached.stat, fp)) {
        const hasDeckHtml = cached.hasSlides && deckHtmlExists;
        if (cached.summary.hasDeckHtml === hasDeckHtml) {
          return { ...cached.summary };
        }
        const updated: StudioProjectSummary = { ...cached.summary, hasDeckHtml };
        cached.summary = updated;
        return { ...updated };
      }
    }
    const loaded = await loadStudioProject(id, { forEditing: loadFirstForEditing });
    if (!loaded) {
      studioSummaryCache.delete(projectJsonPath);
      return null;
    }
    if (loadFirstForEditing) {
      freshLoaded.set(id, loaded);
    }
    const hasSlides = (loaded.slides?.length ?? 0) > 0;
    return summarizeStudioProjectForList(loaded, hasSlides && deckHtmlExists);
  });

  const summaries = maybeSummaries
    .filter((s): s is StudioProjectSummary => s !== null)
    .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));

  let firstProject: StudioProject | null = null;
  if (loadFirstForEditing && summaries.length > 0) {
    const newestId = summaries[0].id;
    firstProject = freshLoaded.get(newestId) ?? (await loadStudioProject(newestId, { forEditing: true }));
  }

  return { summaries, firstProject };
}

export async function listStudioProjects(): Promise<StudioProjectSummary[]> {
  const { summaries } = await listStudioProjectsInternal(false);
  return summaries;
}

export async function listStudioProjectsWithNewestForEditing(): Promise<{
  summaries: StudioProjectSummary[];
  firstProject: StudioProject | null;
}> {
  return listStudioProjectsInternal(true);
}

export async function loadAllStudioProjects(): Promise<StudioProject[]> {
  let ids: string[] = [];
  try {
    ids = await readdir(studioRootDir());
  } catch {
    return [];
  }
  const safeIds = ids.filter(isSafeStudioId);
  const loaded = await mapWithConcurrency(safeIds, STUDIO_LIST_CONCURRENCY, (id) =>
    loadStudioProject(id).catch(() => null),
  );
  return loaded.filter((p): p is StudioProject => p !== null);
}

const scaffoldedDecks = new Set<string>();

// An aborted first import only has generated files. Never discard a saved project.
export async function discardStudioDraft(id: string): Promise<void> {
  await serializeStudioWrite(id, async () => {
    const dir = studioProjectDir(id);
    if (existsSync(path.join(dir, 'project.json')) || existsSync(path.join(dir, 'project.json.bak'))) return;
    await rm(dir, { recursive: true, force: true });
    invalidateStudioProjectCaches(id);
    for (const key of scaffoldedDecks) {
      if (key.startsWith(`${id}:`)) scaffoldedDecks.delete(key);
    }
  });
}

export async function removeStudioProject(id: string): Promise<void> {
  if (!isSafeStudioId(id)) return;
  await serializeStudioWrite(id, async () => {
    const dir = studioProjectDir(id);
    invalidateStudioProjectCaches(id);
    if (!existsSync(dir)) {
      for (const key of scaffoldedDecks) {
        if (key.startsWith(`${id}:`)) scaffoldedDecks.delete(key);
      }
      return;
    }
    if (process.env.STUDIO_TEST_ROOT) {
      await rm(dir, { recursive: true, force: true });
    } else {
      await shell.trashItem(dir);
    }
    for (const key of scaffoldedDecks) {
      if (key.startsWith(`${id}:`)) scaffoldedDecks.delete(key);
    }
  });
}

async function ensureDeckScaffoldUnlocked(
  id: string,
  styleId: PptStyleId,
  opts?: { skipStyleAssets?: boolean },
): Promise<void> {
  if (isStudioProjectDeleted(id)) return;
  const deck = studioDeckDir(id);
  const assets = studioAssetsDir(id);
  const scaffoldKey = `${id}:${styleId}:${opts?.skipStyleAssets ? '1' : '0'}`;
  const sidecarPath = path.join(deck, '.image-slots.state.json');
  if (
    scaffoldedDecks.has(scaffoldKey) &&
    existsSync(assets) &&
    existsSync(sidecarPath) &&
    existsSync(path.join(deck, RUNTIME_FILES[0]))
  ) {
    return;
  }
  await mkdir(assets, { recursive: true });

  const rt = runtimeDir();
  for (const name of RUNTIME_FILES) {
    const src = path.join(rt, name);
    if (existsSync(src)) {
      const dest = path.join(deck, name);
      const [srcStat, destStat] = await Promise.all([
        stat(src).catch(() => null),
        stat(dest).catch(() => null),
      ]);
      if (srcStat && destStat && srcStat.size === destStat.size && destStat.mtimeMs >= srcStat.mtimeMs) {
        continue;
      }
      const tmp = `${dest}.${process.pid}-${randomBytes(4).toString('hex')}.tmp`;
      try {
        await copyFile(src, tmp);
        await rename(tmp, dest);
      } catch (err) {
        await rm(tmp, { force: true }).catch(() => {});
        throw err;
      }
    }
  }

  // Ensure an empty sidecar exists so fetch('.image-slots.state.json') returns 200 JSON cleanly
  if (!existsSync(sidecarPath)) {
    await writeAtomic(sidecarPath, '{}');
  }

  if (!opts?.skipStyleAssets) {
    const tplAssetsDir = path.join(styleDir(styleId), 'assets');
    if (existsSync(tplAssetsDir)) {
      const files = await readdir(tplAssetsDir).catch(() => [] as string[]);
      for (const f of files) {
        if (f.startsWith('.')) continue;
        const dest = path.join(assets, f);
        if (!existsSync(dest)) {
          await copyFile(path.join(tplAssetsDir, f), dest);
        }
      }
    }
  }
  scaffoldedDecks.add(scaffoldKey);
}

// Prepares deck/ runtime scripts and copies shared decorative style assets without overwriting custom files.
export async function ensureDeckScaffold(
  id: string,
  styleId: PptStyleId,
  opts?: { skipStyleAssets?: boolean },
): Promise<void> {
  await serializeStudioWrite(id, () => ensureDeckScaffoldUnlocked(id, styleId, opts));
}

// Derives effective CSS `:root` theme token overrides for a template project without misreading
// 2-element `[accent, pageBg]` palettes as `--accent-deep` or dark ink colors as light `--surface`,
// while preserving all persisted explicit `themeOverrides`.
export function extractTemplateThemeOverrides(draft?: StudioTemplateDraft): Record<string, string> {
  if (!draft) return {};
  const pal = Array.isArray(draft.palette) ? draft.palette.filter(Boolean) : [];
  const isTwoSlotPalette = pal.length <= 2;
  const effectiveBg = draft.pageBg || '#FFFFFF';
  const derivedSurface = !isTwoSlotPalette
    ? pickSurfaceColorForPageBg(
        effectiveBg,
        pal,
        draft.accentColor,
        isDarkHexColor(effectiveBg) ? '#181C24' : '#F4F5F7',
      )
    : undefined;
  const derivedAccentDeep =
    !isTwoSlotPalette && pal[1] && pal[1].trim().toLowerCase() !== effectiveBg.trim().toLowerCase()
      ? pal[1]
      : undefined;
  const derived: Record<string, string> = {
    ...(draft.pageBg ? { '--bg': draft.pageBg } : {}),
    ...(draft.accentColor ? { '--accent': draft.accentColor } : {}),
    ...(derivedAccentDeep ? { '--accent-deep': derivedAccentDeep } : {}),
    ...(derivedSurface ? { '--surface': derivedSurface } : {}),
  };
  return {
    ...derived,
    ...(draft.themeOverrides ?? {}),
  };
}

// Purely assembles the expected deck/index.html and reconciled section list without mutating disk or project state.
export function renderDeckHtmlFromProject(project: StudioProject): { fullHtml: string; sections: string[] } {
  if (project.slides.length === 0) {
    return { fullHtml: '', sections: [] };
  }

  const isTemplate = project.kind === 'template';
  const styleId: PptStyleId = project.outline?.styleId ?? 'cobalt-white';
  const language = deckTextLanguage(project.slides.map(s => s.title).join(' ').trim() || project.title);
  const sanitizedSections = project.slides.map((s) => sanitizeSectionHtml(s.sectionHtml));

  if (isTemplate) {
    const labeledSections = project.slides.map((s, idx) => {
      const pad = String(idx + 1).padStart(2, '0');
      const lid = (s.templateMeta?.id || s.layoutId || `layout-${pad}`).trim();
      const lname = (s.templateMeta?.name || s.title || lid).trim();
      let html = setTagAttr(sanitizedSections[idx], 'section', 'data-layout', lid);
      html = setTagAttr(html, 'section', 'data-label', `L${pad} ${lname.slice(0, 24)}`);
      html = setTagAttr(html, 'section', SLIDE_ID_ATTR, s.id);
      return html;
    });
    const sections = reconcileTemplateSections(
      labeledSections,
      project.slides.map((s) => ({
        id: (s.templateMeta?.id || s.layoutId || '').trim(),
        name: (s.templateMeta?.name || s.title || '').trim(),
        skip: Boolean(s.skip),
      })),
    );
    const tplOverrides = extractTemplateThemeOverrides(project.templateDraft);
    const bg = sanitizeCssColorOrBackground(tplOverrides['--bg'] || project.templateDraft?.pageBg, '#FFFFFF');
    const title = project.templateDraft?.name || project.title || tr('自定义模板预览');
    const tplThemeTag = buildDeckThemeStyleTag(styleId, tplOverrides);
    const fullHtml = `<!DOCTYPE html>
<html lang="${language}">
<head>
<meta charset="utf-8">
<title>${title.replace(/</g, '&lt;').replace(/>/g, '&gt;')}</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
${tplThemeTag}
<style data-studio-fonts>
html,body{margin:0;padding:0;background:${bg};font-family:'Noto Sans SC','PingFang SC','Hiragino Sans GB','Microsoft YaHei',sans-serif;}
section,body{font-family:'Noto Sans SC','PingFang SC','Hiragino Sans GB','Microsoft YaHei',sans-serif;}
deck-stage:not(:defined){visibility:hidden}
</style>
</head>
<body>
<deck-stage width="1920" height="1080">

${sections.join('\n\n')}

</deck-stage>
<script src="deck-stage.js"></script>
<script src="image-slot.js"></script>
<script src="studio-guest.js"></script>
</body>
</html>
`;
    return { fullHtml, sections };
  }

  const rawSections = project.slides.map((s, idx) => {
    const sec = sanitizedSections[idx];
    const hasSkip = hasTagAttr(sec, 'section', 'data-deck-skip');
    if (s.skip && !hasSkip) {
      return setTagAttr(sec, 'section', 'data-deck-skip', '');
    }
    if (!s.skip && hasSkip) {
      return removeTagAttr(sec, 'section', 'data-deck-skip');
    }
    return sec;
  });

  const reconciled = reconcileDeckChrome(rawSections, styleId, {
    language,
    brandName: project.outline?.brandName,
    projectName: project.outline?.projectName || project.title,
    logoAsset: project.outline?.logoAsset,
    logoAssetDark: project.outline?.logoAssetDark,
    themeOverrides: project.outline?.themeOverrides,
    slideTitles: project.slides.map((s) => s.title),
  });

  const sections = reconciled.map((html, idx) => setTagAttr(html, 'section', SLIDE_ID_ATTR, project.slides[idx].id));

  const deckTitle =
    project.outline?.brandName && project.outline?.projectName
      ? `${project.outline.brandName} · ${project.outline.projectName}`
      : project.outline?.projectName || project.title;

  const fullHtml = assembleDeckHtml(
    styleId,
    {
      title: deckTitle,
      language,
      brandName: project.outline?.brandName,
      projectName: project.outline?.projectName,
      themeOverrides: project.outline?.themeOverrides,
    },
    sections,
  );

  return { fullHtml, sections };
}

// Reconciles chrome across all slides, writes deck/index.html atomically, bumps deckVersion, and saves project.json.
export async function writeDeckHtmlFromProject(project: StudioProject): Promise<string> {
  return serializeStudioWrite(project.id, async () => {
    if (isStudioProjectDeleted(project.id)) return '';
    const isTemplate = project.kind === 'template';
    const styleId: PptStyleId = project.outline?.styleId ?? 'cobalt-white';
    await ensureDeckScaffoldUnlocked(project.id, styleId, { skipStyleAssets: isTemplate });

    if (project.slides.length === 0) {
      await saveStudioProjectUnlocked(project);
      return '';
    }

    return writeDeckHtmlBodyUnlocked(project);
  });
}

async function writeDeckHtmlBodyUnlocked(
  project: StudioProject,
  component?: { kind: 'chart' | 'showcase'; index: number },
  signal?: AbortSignal,
): Promise<string> {
  const { fullHtml, sections } = renderDeckHtmlFromProject(project);
  sections.forEach((html, idx) => {
    project.slides[idx].sectionHtml = html;
  });

  if (component?.kind === 'chart') validateComposition(project.slides[component.index]);
  if (component?.kind === 'showcase' &&
      validateShowcaseComposition(project.slides[component.index], project)?.status !== 'ready') {
    throw stale();
  }
  const htmlPath = studioDeckHtmlPath(project.id);
  await writeAtomic(htmlPath, fullHtml);
  signal?.throwIfAborted();
  project.deckVersion = (project.deckVersion || 0) + 1;
  await saveStudioProjectUnlocked(project);
  return htmlPath;
}

// Prepare outside the queue, then revalidate and commit against a private draft. Never publish
// candidate HTML, revisions or redo changes to the live project before the JSON rename succeeds.
export async function commitChartChange(
  project: StudioProject, index: number, expected: string | { inlineSlideId: string },
  apply: (draft: StudioProject, slide: StudioSlide) => void,
  signal?: AbortSignal,
): Promise<void> {
  return serializeStudioWrite(project.id, async () => {
    signal?.throwIfAborted();
    if (isStudioProjectDeleted(project.id)) throw stale();
    await ensureDeckScaffoldUnlocked(project.id, project.outline!.styleId);
    const slide = project.slides[index];
    // A blur carries the full current DOM. Previous blurs may already have saved the
    // shell while the chart itself must still match the one visible in that DOM.
    const inline = typeof expected !== 'string';
    if (!slide || (inline ? slide.id !== expected.inlineSlideId || !slide.composition : mutationKey(project, slide) !== expected)) throw stale();
    const draft = structuredClone(project);
    apply(draft, draft.slides[index]);
    try {
      await writeDeckHtmlBodyUnlocked(draft, inline ? undefined : { kind: 'chart', index }, signal);
    } catch (err) {
      await writeAtomic(studioDeckHtmlPath(project.id), renderDeckHtmlFromProject(project).fullHtml);
      if (project.outline) await writeAtomic(studioOutlineMdPath(project.id), formatOutlineMarkdown(project.outline));
      throw err;
    }
    Object.assign(project, { outline: draft.outline, slides: draft.slides, revisions: draft.revisions,
      stateRevision: draft.stateRevision, updatedAt: draft.updatedAt, deckVersion: draft.deckVersion });
  });
}

export async function commitShowcaseChange(
  project: StudioProject,
  index: number,
  expected: string | { inlineSlideId: string },
  apply: (draft: StudioProject, slide: StudioSlide) => void,
  signal?: AbortSignal,
): Promise<void> {
  return serializeStudioWrite(project.id, async () => {
    signal?.throwIfAborted();
    if (isStudioProjectDeleted(project.id)) throw stale();
    await ensureDeckScaffoldUnlocked(project.id, project.outline!.styleId);
    const slide = project.slides[index];
    const inline = typeof expected !== 'string';
    if (
      !slide ||
      (inline
        ? slide.id !== expected.inlineSlideId || !slide.showcase
        : showcaseMutationKey(project, slide) !== expected)
    ) {
      throw stale();
    }
    const draft = structuredClone(project);
    apply(draft, draft.slides[index]);
    try {
      await writeDeckHtmlBodyUnlocked(draft, { kind: 'showcase', index }, signal);
    } catch (err) {
      await writeAtomic(studioDeckHtmlPath(project.id), renderDeckHtmlFromProject(project).fullHtml);
      if (project.outline) await writeAtomic(studioOutlineMdPath(project.id), formatOutlineMarkdown(project.outline));
      throw err;
    }
    Object.assign(project, {
      outline: draft.outline,
      slides: draft.slides,
      revisions: draft.revisions,
      stateRevision: draft.stateRevision,
      updatedAt: draft.updatedAt,
      deckVersion: draft.deckVersion,
    });
  });
}

export const MAX_DECK_SIDECAR_BYTES = 50 * 1024 * 1024;

// Allowlisted sidecar writer for <image-slot> (*.state.json only).
export async function writeDeckSidecar(id: string, fileName: string, content: string): Promise<void> {
  const base = path.basename(fileName);
  if (base !== fileName || !/^[.\w-]+\.state\.json$/i.test(base)) {
    throw new Error(`Disallowed sidecar file name: ${fileName}`);
  }
  if (typeof content !== 'string') {
    throw new Error('Sidecar content must be a string');
  }
  if (Buffer.byteLength(content, 'utf8') > MAX_DECK_SIDECAR_BYTES) {
    throw new Error('Sidecar state exceeds 50 MB size limit');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new Error('Sidecar content must be valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Sidecar JSON root must be an object');
  }
  await serializeStudioWrite(id, async () => {
    if (isStudioProjectDeleted(id)) return;
    const deck = studioDeckDir(id);
    await mkdir(deck, { recursive: true });
    const targetPath = path.join(deck, base);
    await writeAtomic(targetPath, content);
    if (base === '.image-slots.state.json') {
      sidecarDataCache.delete(targetPath);
      projectSlotsCache.delete(`${studioRootDir()}:${id}`);
    }
  });
}

async function readParsedSidecarSlotUrls(
  sidecarPath: string,
  fp: FileStatFingerprint,
): Promise<Map<string, string>> {
  const cached = lruGet(sidecarDataCache, sidecarPath);
  if (cached && sameStatFingerprint(cached.stat, fp)) {
    return cached.slotUrls;
  }
  const slotUrls = new Map<string, string>();
  try {
    const raw = await readFile(sidecarPath, 'utf8');
    const state = JSON.parse(raw) as Record<string, string | { u?: string }>;
    if (state && typeof state === 'object' && !Array.isArray(state)) {
      for (const [slotId, entry] of Object.entries(state)) {
        const dataUrl = typeof entry === 'string' ? entry : entry?.u;
        if (typeof dataUrl === 'string' && dataUrl.startsWith('data:image/')) {
          slotUrls.set(slotId, dataUrl);
        }
      }
    }
    lruSet(sidecarDataCache, sidecarPath, { stat: fp, slotUrls }, SIDECAR_DATA_CACHE_MAX);
  } catch {
    // ignore invalid or unreadable sidecar
  }
  return slotUrls;
}

export async function readSlotsWithSidecar(project: StudioProject): Promise<StudioSlotSummary[]> {
  if (!project.slides.length) return [];
  const deckVersion = project.deckVersion || 0;
  const cacheKey = `${studioRootDir()}:${project.id}`;
  const sidecarPath = path.join(studioDeckDir(project.id), '.image-slots.state.json');
  const sidecarFp = await statFingerprint(sidecarPath);
  const sidecarPresent = sidecarFp !== null;

  const cached = lruGet(projectSlotsCache, cacheKey);
  if (
    cached &&
    cached.deckVersion === deckVersion &&
    cached.sidecarPresent === sidecarPresent &&
    sameStatFingerprint(cached.sidecarStat, sidecarFp) &&
    cached.sectionHtmls.length === project.slides.length &&
    cached.sectionHtmls.every((html, i) => html === project.slides[i].sectionHtml)
  ) {
    return cached.slots.map((s) => ({ ...s }));
  }

  const sectionHtmls = project.slides.map((s) => s.sectionHtml);
  const slots = extractSlotsFromSections(sectionHtmls);
  if (sidecarFp) {
    const slotUrls = await readParsedSidecarSlotUrls(sidecarPath, sidecarFp);
    if (slotUrls.size > 0) {
      for (const slot of slots) {
        if (!slot.src) {
          const dataUrl = slotUrls.get(slot.slotId);
          if (dataUrl) slot.src = dataUrl;
        }
      }
    }
  }
  lruSet(
    projectSlotsCache,
    cacheKey,
    {
      deckVersion,
      sectionHtmls,
      sidecarPresent,
      sidecarStat: sidecarFp,
      slots,
    },
    PROJECT_SLOTS_CACHE_MAX,
  );
  return slots.map((s) => ({ ...s }));
}

const SYNCED_STAGE_RESERVED_PATHS = new Set([
  'index.html',
  '.image-slots.state.json',
  'deck-stage.js',
  'image-slot.js',
  'studio-guest.js',
]);

function decodeBasicHtmlEntities(raw: string): string {
  return raw
    .replace(/&quot;/gi, '"')
    .replace(/&#(?:39|x27);|&apos;/gi, "'")
    .replace(/&amp;/gi, '&');
}

export function normalizeSyncedMediaRelPath(raw: string): string | null {
  let s = decodeBasicHtmlEntities((raw || '').trim());
  if (!s) return null;
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }
  if (!s) return null;
  if (s.startsWith('#') || s.startsWith('/') || s.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(s)) {
    return null;
  }
  s = s.split('#')[0].split('?')[0].trim();
  if (!s) return null;
  try {
    s = decodeURIComponent(s);
  } catch {
    // keep raw path when percent-encoding is malformed
  }
  if (s.includes('\0')) return null;
  s = s.replace(/\\/g, '/');
  while (s.startsWith('./')) s = s.slice(2);
  const normalized = path.posix.normalize(s).replace(/\/+$/, '');
  if (
    !normalized ||
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    normalized.startsWith('/')
  ) {
    return null;
  }
  if (SYNCED_STAGE_RESERVED_PATHS.has(normalized.toLowerCase())) {
    return null;
  }
  return normalized;
}

export function extractRelativeLocalMediaPaths(
  html: string,
  sidecarRaw: string,
  extraPaths: Array<string | undefined> = [],
): string[] {
  const found = new Set<string>();
  const add = (candidate?: string) => {
    if (!candidate) return;
    const norm = normalizeSyncedMediaRelPath(candidate);
    if (norm) found.add(norm);
  };

  // HTML attributes: src, poster, href, xlink:href, data-src
  const attrRe = /\b(?:src|poster|data-src|(?:xlink:)?href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;
  for (const m of html.matchAll(attrRe)) {
    add(m[1] ?? m[2] ?? m[3]);
  }

  // Responsive image attributes: srcset, imagesrcset
  const srcsetRe = /\b(?:srcset|imagesrcset)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;
  for (const m of html.matchAll(srcsetRe)) {
    const raw = m[1] ?? m[2] ?? m[3] ?? '';
    for (const cand of parseSrcsetCandidates(decodeBasicHtmlEntities(raw))) {
      add(cand.url);
    }
  }

  // CSS url(...) in <style> blocks and inline style attributes
  const cssUrlRe = /url\(\s*([^)]+?)\s*\)/gi;
  for (const m of html.matchAll(cssUrlRe)) {
    add(m[1]);
  }

  // .image-slots.state.json sidecar entries
  if (sidecarRaw.trim()) {
    try {
      const parsed = JSON.parse(sidecarRaw) as unknown;
      const visit = (node: unknown) => {
        if (typeof node === 'string') {
          add(node);
          return;
        }
        if (Array.isArray(node)) {
          for (const item of node) visit(item);
          return;
        }
        if (node && typeof node === 'object') {
          for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
            if (typeof v === 'string') {
              if (k === 'u' || k === 'src' || k === 'url' || k === 'poster' || k === 'href' || v.includes('/')) {
                add(v);
              }
            } else if (v && typeof v === 'object') {
              visit(v);
            }
          }
        }
      };
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const val of Object.values(parsed as Record<string, unknown>)) {
          visit(val);
        }
      }
    } catch {
      // ignore malformed sidecar JSON
    }
  }

  for (const p of extraPaths) add(p);

  return [...found].sort();
}

export function formatOutlineMarkdown(outline: StudioOutline): string {
  const lines: string[] = [];
  lines.push(tr('# 《{0}》（版式就绪优化版）', outline.projectName || tr('PPT 解决方案大纲')));
  lines.push('');
  lines.push(tr('## 一、全局策略与边界'));
  lines.push(tr('- **汇报对象**：{0}', outline.audience || tr('业务与技术决策层')));
  lines.push(tr('- **一句话定位**：{0}', outline.positioning || '—'));
  lines.push(tr('- **核心底座**：{0}', outline.coreBase || '—'));
  lines.push(tr('- **视觉风格**：`{0}` ｜ **品牌署名**：{1}', outline.styleId, outline.brandName || tr('（未填）')));
  lines.push(
    tr('- **时间预算**：主讲 {0} 分钟 + 答辩 {1} 分钟（共 {2} 页）', Math.round((outline.talkSec || 1200) / 60), Math.round((outline.qaSec || 600) / 60), outline.slides.length),
  );
  if (outline.boundaries.length > 0) {
    lines.push(tr('- **安全与责任边界**：'));
    for (const b of outline.boundaries) {
      lines.push(`  - ${b}`);
    }
  }
  lines.push('');
  lines.push('---');
  lines.push('');
  lines.push(tr('## 二、逐页大纲（可直接映射版式填充）'));
  lines.push('');

  outline.slides.forEach((s, idx) => {
    const pNum = String(idx + 1).padStart(2, '0');
    const skipMark = s.skip ? tr('（跳过）') : '';
    lines.push(`### P${pNum}${skipMark}｜${s.title} \`@layout ${s.layoutId}\``);
    lines.push(tr('- **章节**：{0} ｜ **建议时长**：{1} 秒', s.chapter || '—', s.budgetSec || 60));
    if (s.conclusion) lines.push(tr('- **页面核心结论**：{0}', s.conclusion));
    if (s.pointsMarkdown.trim()) {
      lines.push(tr('- **版面结构化要点**：'));
      for (const ln of s.pointsMarkdown.trim().split('\n')) {
        lines.push(`  ${ln}`);
      }
    }
    if (s.visualBrief.trim()) lines.push(tr('- **配图/视觉建议**：{0}', s.visualBrief.trim()));
    if (s.speakerIntent.trim()) lines.push(tr('- **转入提词器口播要点**：{0}', s.speakerIntent.trim()));
    lines.push('');
  });

  return lines.join('\n');
}
