import { tr } from './i18n';
import { createHash, randomBytes } from 'crypto';
import { app, shell } from 'electron';
import { existsSync } from 'fs';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'fs/promises';
import * as path from 'path';
import { hasBriefContent } from './brief-reader';
import { samePresentation } from './deck-match';
import { ensureDeckSlideIds } from './deck-sync';
import { normalizeScriptText, scriptCounts } from './pace';
import {
  Deck,
  DeckSummary,
  SlideCards,
  SlideScriptRevision,
  SlideScriptRevisionMeta,
  StudioChatSession,
} from './types';

// One folder per source .pptx under the app data folder: deck.json, slides.pdf, rehearsals/, and script-workspace.json.

export const MAX_DECK_SCRIPT_REVISIONS_PER_SLIDE = 20;

export interface DeckScriptWorkspaceDisk {
  activeSessionId?: string;
  sessions: StudioChatSession[];
  scriptRevisions: Record<string, SlideScriptRevision[]>;
}

const SAFE_DECK_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const deckWriteQueues = new Map<string, Promise<unknown>>();
const deletedDeckIds = new Set<string>();

interface DeckStatFingerprint {
  mtimeNs: bigint;
  size: bigint;
  ino: bigint;
}

interface CachedDeckSummary {
  stat: DeckStatFingerprint;
  summary: DeckSummary;
}

const DECK_SUMMARY_CACHE_MAX = 256;
const DECK_LIST_CONCURRENCY = 12;
const deckSummaryCache = new Map<string, CachedDeckSummary>();

function sameDeckStat(a: DeckStatFingerprint | null, b: DeckStatFingerprint | null): boolean {
  if (!a || !b) return false;
  return a.mtimeNs === b.mtimeNs && a.size === b.size && a.ino === b.ino;
}

async function deckJsonStat(filePath: string): Promise<DeckStatFingerprint | null> {
  try {
    const st = await stat(filePath, { bigint: true });
    if (!st.isFile()) return null;
    return { mtimeNs: st.mtimeNs, size: st.size, ino: st.ino };
  } catch {
    return null;
  }
}

function setDeckSummaryCache(deckJsonPath: string, fp: DeckStatFingerprint, summary: DeckSummary): void {
  if (deckSummaryCache.has(deckJsonPath)) deckSummaryCache.delete(deckJsonPath);
  deckSummaryCache.set(deckJsonPath, { stat: fp, summary });
  while (deckSummaryCache.size > DECK_SUMMARY_CACHE_MAX) {
    const oldest = deckSummaryCache.keys().next().value;
    if (oldest === undefined) break;
    deckSummaryCache.delete(oldest);
  }
}

async function mapDeckConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let cursor = 0;
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (true) {
        const idx = cursor;
        cursor += 1;
        if (idx >= items.length) return;
        results[idx] = await worker(items[idx]);
      }
    }),
  );
  return results;
}

export function markDeckDeleted(id: string): void {
  if (isSafeDeckId(id)) deletedDeckIds.add(id);
}

export function clearDeckDeleted(id: string): void {
  deletedDeckIds.delete(id);
}

export function isDeckDeleted(id: string): boolean {
  return deletedDeckIds.has(id);
}

export function isSafeDeckId(id: string): boolean {
  return typeof id === 'string' && SAFE_DECK_ID_RE.test(id);
}

export function deckIdFor(sourcePath: string): string {
  return createHash('sha1').update(sourcePath.normalize('NFC')).digest('hex').slice(0, 12);
}

/**
 * Resolves the deck id for `sourcePath`, preferring the canonical NFC hash while falling back
 * to legacy NFD / unnormalized hashes if a prepared deck folder already exists on disk.
 */
export function resolveDeckIdFor(sourcePath: string): string {
  const nfcId = deckIdFor(sourcePath);
  if (existsSync(path.join(deckDir(nfcId), 'deck.json'))) return nfcId;

  const nfd = sourcePath.normalize('NFD');
  const nfdId = createHash('sha1').update(nfd).digest('hex').slice(0, 12);
  if (nfdId !== nfcId && existsSync(path.join(deckDir(nfdId), 'deck.json'))) return nfdId;

  const rawId = createHash('sha1').update(sourcePath).digest('hex').slice(0, 12);
  if (rawId !== nfcId && rawId !== nfdId && existsSync(path.join(deckDir(rawId), 'deck.json'))) return rawId;

  return nfcId;
}

export function decksRoot(): string {
  return path.resolve(process.env.DECK_TEST_ROOT || path.join(app.getPath('userData'), 'decks'));
}

export function deckDir(id: string): string {
  if (!isSafeDeckId(id)) {
    throw new Error(`Invalid deck id: ${id}`);
  }
  const root = decksRoot();
  const resolved = path.resolve(root, id);
  if (!resolved.startsWith(root + path.sep)) {
    throw new Error(`Invalid deck id path escape: ${id}`);
  }
  return resolved;
}

export function serializeDeckWrite<T>(deckId: string, fn: () => Promise<T>): Promise<T> {
  const prev = deckWriteQueues.get(deckId) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  const tail = next.catch(() => undefined);
  deckWriteQueues.set(deckId, tail);
  void tail.finally(() => {
    if (deckWriteQueues.get(deckId) === tail) {
      deckWriteQueues.delete(deckId);
    }
  });
  return next;
}

// Where PowerPoint saves every PDF before it is moved into a deck's folder (see exportPresentationPdf).
export function exportStagingDir(): string {
  if (process.env.DECK_TEST_ROOT) {
    return path.join(path.dirname(path.resolve(process.env.DECK_TEST_ROOT)), 'export');
  }
  return path.join(app.getPath('userData'), 'export');
}

export async function loadDeck(id: string): Promise<Deck | null> {
  if (!isSafeDeckId(id) || deletedDeckIds.has(id)) return null;
  const jsonPath = path.join(deckDir(id), 'deck.json');
  try {
    const [fp, rawText] = await Promise.all([
      deckJsonStat(jsonPath),
      readFile(jsonPath, 'utf8'),
    ]);
    const raw = JSON.parse(rawText) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const deck = raw as Partial<Deck>;
    if (typeof deck.id !== 'string' || !Array.isArray(deck.slides)) return null;
    if (typeof deck.updatedAt !== 'string') deck.updatedAt = '';
    if (typeof deck.name !== 'string') deck.name = deck.id;
    if (typeof deck.sourcePath !== 'string') deck.sourcePath = '';
    for (const slide of deck.slides) {
      if (slide?.cards?.verbatim && typeof slide.cards.verbatim.script === 'string') {
        const cleaned = normalizeScriptText(slide.cards.verbatim.script);
        if (cleaned !== slide.cards.verbatim.script) {
          slide.cards.verbatim.script = cleaned;
        }
      }
    }
    ensureDeckSlideIds(deck.slides);
    const hydrated = deck as Deck;
    if (fp) {
      setDeckSummaryCache(jsonPath, fp, summarize(hydrated));
    }
    return hydrated;
  } catch {
    deckSummaryCache.delete(jsonPath);
    return null;
  }
}

export async function saveDeck(
  deck: Deck,
  opts?: { bumpRevision?: boolean; allowCreate?: boolean },
): Promise<void> {
  const dir = deckDir(deck.id);
  if (deletedDeckIds.has(deck.id) && !opts?.allowCreate) {
    throw new Error(`Deck has been deleted: ${deck.id}`);
  }
  await serializeDeckWrite(deck.id, async () => {
    if (deletedDeckIds.has(deck.id)) {
      if (opts?.allowCreate) {
        deletedDeckIds.delete(deck.id);
      } else {
        throw new Error(`Deck has been deleted: ${deck.id}`);
      }
    }
    await mkdir(dir, { recursive: true });
    const prevRevision = deck.stateRevision;
    const prevUpdatedAt = deck.updatedAt;
    if (opts?.bumpRevision !== false) {
      deck.stateRevision = (deck.stateRevision || 0) + 1;
    }
    deck.updatedAt = new Date().toISOString();
    // Write to a unique temp file then rename, so crashes or concurrent writers never collide or truncate deck.json.
    const tmp = path.join(
      dir,
      `deck.json.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`,
    );
    const payload = JSON.stringify(deck, null, 2);
    const jsonPath = path.join(dir, 'deck.json');
    try {
      await writeFile(tmp, payload, 'utf8');
      await rename(tmp, jsonPath);
    } catch (err) {
      deck.stateRevision = prevRevision;
      deck.updatedAt = prevUpdatedAt;
      await rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
    const fp = await deckJsonStat(jsonPath);
    if (fp) {
      setDeckSummaryCache(jsonPath, fp, summarize(deck));
    } else {
      deckSummaryCache.delete(jsonPath);
    }
  });
}

export function summarize(deck: Deck): DeckSummary {
  return {
    id: deck.id,
    name: deck.name,
    sourcePath: deck.sourcePath,
    slideCount: deck.slides.length,
    readyCount: deck.slides.filter((s) => s.cards).length,
    failedCount: deck.slides.filter((s) => s.status === 'error').length,
    updatedAt: deck.updatedAt,
    pdfExportedAt: deck.pdfExportedAt ?? deck.pdf?.uploadedAt,
    timing: deck.timing && { talkSec: deck.timing.talkSec, qaSec: deck.timing.qaSec },
    hasBrief: hasBriefContent(deck.brief),
    wikiId: deck.wikiId,
    studioId: deck.studio?.studioId,
  };
}

// Moves the deck's folder (cards, PDF, rehearsals, transcripts) to the Trash, so it can still be put back.
// The .pptx itself lives elsewhere and is never touched.
export async function removeDeck(id: string): Promise<void> {
  const dir = deckDir(id);
  deletedDeckIds.add(id);
  deckSummaryCache.delete(path.join(dir, 'deck.json'));
  try {
    await serializeDeckWrite(id, () => shell.trashItem(dir));
  } catch (err) {
    if (existsSync(dir)) deletedDeckIds.delete(id);
    throw err;
  }
}

async function listDecksInternal(collectLoaded: boolean): Promise<{
  summaries: DeckSummary[];
  loadedDecks: Map<string, Deck>;
}> {
  let ids: string[] = [];
  try {
    ids = await readdir(decksRoot());
  } catch {
    return { summaries: [], loadedDecks: new Map() };
  }
  const safeIds = ids.filter((id) => isSafeDeckId(id) && !deletedDeckIds.has(id));
  const loadedDecks = new Map<string, Deck>();

  const entries = await mapDeckConcurrency(safeIds, DECK_LIST_CONCURRENCY, async (id) => {
    const jsonPath = path.join(deckDir(id), 'deck.json');
    const fp = await deckJsonStat(jsonPath);
    if (!fp) {
      deckSummaryCache.delete(jsonPath);
      return null;
    }
    const cached = deckSummaryCache.get(jsonPath);
    if (cached && sameDeckStat(cached.stat, fp)) {
      // Touch LRU position
      deckSummaryCache.delete(jsonPath);
      deckSummaryCache.set(jsonPath, cached);
      return { ...cached.summary };
    }
    const loaded = await loadDeck(id);
    if (!loaded) return null;
    if (collectLoaded) {
      loadedDecks.set(loaded.id, loaded);
    }
    return summarize(loaded);
  });

  const summaries = entries
    .filter((d): d is DeckSummary => d !== null)
    .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
  return { summaries, loadedDecks };
}

// Every deck prepared so far, most recently touched first.
export async function listDecks(): Promise<DeckSummary[]> {
  const { summaries } = await listDecksInternal(false);
  return summaries;
}

// The deck prepared for this file. One whose file is gone from where it was is taken for this file moved or
// put in another folder, when the name is the same; it keeps working here without being saved under the new path.
// While its old file still exists, a same-named file elsewhere is a different presentation.
export async function findDeckFor(name: string, file: string): Promise<Deck | null> {
  const { summaries: decks, loadedDecks } = await listDecksInternal(true);
  const exact = decks.find((d) => samePresentation(d.sourcePath, file));
  if (exact) return loadedDecks.get(exact.id) ?? loadDeck(exact.id);
  if (!path.isAbsolute(file)) return null; // not saved yet
  const moved = decks.find((d) => samePresentation(d.name, name) && !existsSync(d.sourcePath));
  const deck = moved ? (loadedDecks.get(moved.id) ?? (await loadDeck(moved.id))) : null;
  return deck && { ...deck, sourcePath: file };
}

// ── External Deck Script Workspace Sidecar (decks/<id>/script-workspace.json) ──

export function deckScriptWorkspacePath(deckId: string): string {
  return path.join(deckDir(deckId), 'script-workspace.json');
}

export function emptyDeckScriptWorkspace(): DeckScriptWorkspaceDisk {
  return { sessions: [], scriptRevisions: {} };
}

export function hasNonEmptyDeckScriptCards(cards?: SlideCards | null): boolean {
  if (!cards) return false;
  if ((cards.verbatim?.script ?? '').trim().length > 0) return true;
  if ((cards.guidance?.headline ?? '').trim().length > 0) return true;
  if (Array.isArray(cards.guidance?.flow) && cards.guidance.flow.some((s) => s.trim().length > 0)) return true;
  if (Array.isArray(cards.guidance?.keyFacts) && cards.guidance.keyFacts.some((s) => s.trim().length > 0)) return true;
  if ((cards.guidance?.transition ?? '').trim().length > 0) return true;
  return false;
}

function buildDeckScriptPreview(cards: SlideCards): string {
  const raw = normalizeScriptText(cards.verbatim?.script || '')
    .replace(/\*\*/g, '')
    .replace(/\s*\/\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!raw) return (cards.guidance?.headline || '').trim().slice(0, 120);
  return raw.length > 120 ? `${raw.slice(0, 120)}…` : raw;
}

export async function loadDeckScriptWorkspace(deckId: string): Promise<DeckScriptWorkspaceDisk> {
  if (!isSafeDeckId(deckId) || deletedDeckIds.has(deckId)) return emptyDeckScriptWorkspace();
  try {
    const raw = JSON.parse(await readFile(deckScriptWorkspacePath(deckId), 'utf8')) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyDeckScriptWorkspace();
    const parsed = raw as Partial<DeckScriptWorkspaceDisk>;
    const sessions: StudioChatSession[] = Array.isArray(parsed.sessions)
      ? parsed.sessions
          .filter((s): s is StudioChatSession => Boolean(s && typeof s === 'object' && typeof s.id === 'string'))
          .map((s) => ({
            ...s,
            channel: 'script',
            title: typeof s.title === 'string' && s.title.trim() ? s.title : tr('讲稿对话'),
            createdAt: typeof s.createdAt === 'string' ? s.createdAt : new Date().toISOString(),
            updatedAt: typeof s.updatedAt === 'string' ? s.updatedAt : new Date().toISOString(),
            messages: Array.isArray(s.messages) ? s.messages : [],
          }))
      : [];
    const scriptRevisions: Record<string, SlideScriptRevision[]> = {};
    if (parsed.scriptRevisions && typeof parsed.scriptRevisions === 'object' && !Array.isArray(parsed.scriptRevisions)) {
      for (const [slideId, list] of Object.entries(parsed.scriptRevisions)) {
        if (!Array.isArray(list)) continue;
        const cleaned = list
          .filter(
            (r): r is SlideScriptRevision =>
              Boolean(r && typeof r === 'object' && typeof r.revId === 'string' && r.cards && typeof r.cards === 'object'),
          )
          .map((r) => ({
            ...r,
            cards: {
              ...r.cards,
              verbatim: {
                ...r.cards.verbatim,
                script: normalizeScriptText(r.cards.verbatim?.script ?? ''),
              },
            },
          }));
        if (cleaned.length > 0) {
          scriptRevisions[slideId] = cleaned.slice(-MAX_DECK_SCRIPT_REVISIONS_PER_SLIDE);
        }
      }
    }
    const activeSessionId =
      typeof parsed.activeSessionId === 'string' && sessions.some((s) => s.id === parsed.activeSessionId)
        ? parsed.activeSessionId
        : sessions[0]?.id;
    return {
      ...(activeSessionId ? { activeSessionId } : {}),
      sessions,
      scriptRevisions,
    };
  } catch {
    return emptyDeckScriptWorkspace();
  }
}

export async function saveDeckScriptWorkspace(
  deckId: string,
  data: DeckScriptWorkspaceDisk,
  opts?: { requireDeckDir?: boolean },
): Promise<void> {
  const dir = deckDir(deckId);
  await serializeDeckWrite(deckId, async () => {
    if (deletedDeckIds.has(deckId)) return;
    if (opts?.requireDeckDir && !existsSync(dir)) {
      return;
    }
    await mkdir(dir, { recursive: true });
    const target = path.join(dir, 'script-workspace.json');
    const tmp = path.join(
      dir,
      `script-workspace.json.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`,
    );
    const payload = JSON.stringify(data, null, 2);
    try {
      await writeFile(tmp, payload, 'utf8');
      await rename(tmp, target);
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
  });
}

export function pushDeckScriptRevision(
  ws: DeckScriptWorkspaceDisk,
  slideId: string,
  rev: Omit<SlideScriptRevision, 'revId' | 'createdAt'> & { revId?: string; createdAt?: string },
): SlideScriptRevision | null {
  if (!slideId || !hasNonEmptyDeckScriptCards(rev.cards)) return null;
  if (!ws.scriptRevisions) ws.scriptRevisions = {};
  const list = ws.scriptRevisions[slideId] ?? [];
  const normalizedCards: SlideCards = {
    ...rev.cards,
    verbatim: {
      ...rev.cards.verbatim,
      script: normalizeScriptText(rev.cards.verbatim?.script ?? ''),
    },
  };
  const serialized = JSON.stringify(normalizedCards);
  const last = list[list.length - 1];
  if (last && JSON.stringify(last.cards) === serialized) return null;
  const entry: SlideScriptRevision = {
    revId: rev.revId || `sr-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
    createdAt: rev.createdAt || new Date().toISOString(),
    reason: (rev.reason || tr('讲稿修订')).trim().slice(0, 40) || tr('讲稿修订'),
    source: rev.source ?? 'manual',
    cards: JSON.parse(serialized) as SlideCards,
    ...(rev.cardsEdited !== undefined ? { cardsEdited: rev.cardsEdited } : {}),
  };
  list.push(entry);
  if (list.length > MAX_DECK_SCRIPT_REVISIONS_PER_SLIDE) {
    list.splice(0, list.length - MAX_DECK_SCRIPT_REVISIONS_PER_SLIDE);
  }
  ws.scriptRevisions[slideId] = list;
  return entry;
}

export function summarizeDeckScriptRevisions(
  ws: DeckScriptWorkspaceDisk,
): Record<string, SlideScriptRevisionMeta[]> {
  const out: Record<string, SlideScriptRevisionMeta[]> = {};
  for (const [slideId, list] of Object.entries(ws.scriptRevisions ?? {})) {
    if (!Array.isArray(list) || list.length === 0) continue;
    out[slideId] = list.map((rev) => ({
      revId: rev.revId,
      createdAt: rev.createdAt,
      reason: rev.reason,
      ...(rev.source ? { source: rev.source } : {}),
      scriptPreview: buildDeckScriptPreview(rev.cards),
      ...scriptCounts(rev.cards.verbatim?.script || ''),
      ...(rev.cards.guidance?.headline ? { headline: rev.cards.guidance.headline } : {}),
    }));
  }
  return out;
}

export async function getDeckScriptRevision(
  deckId: string,
  slideId: string,
  revisionId: string,
): Promise<SlideScriptRevision | null> {
  if (!isSafeDeckId(deckId) || !slideId || !revisionId) return null;
  const ws = await loadDeckScriptWorkspace(deckId);
  const found = (ws.scriptRevisions[slideId] ?? []).find((r) => r.revId === revisionId);
  return found ? (JSON.parse(JSON.stringify(found)) as SlideScriptRevision) : null;
}
