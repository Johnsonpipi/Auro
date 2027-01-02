import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import type { StorageCleanupCategory } from '../../electron/types';

/**
 * Unified, type-safe UI state persistence layer for Auro.
 *
 * Tier 1 (`localStorage`, prefixed `auro.ui.v1.`):
 *   Durable user preferences & per-entity bounded LRU maps (max 30 entries)
 *   that survive page switches and app restarts, with in-page pub/sub sync.
 *
 * Tier 2 (module-level in-memory `Map`):
 *   Page-switch drafts, search queries, filters, and scroll state that survive
 *   component unmount/remount across sidebar tabs and reset on app restart.
 *   Enforces a per-group LRU cap (max 30) and a 25 MB aggregate cap on cached
 *   pasted-image `dataUrl` payloads so memory stays bounded without touching
 *   `sessionStorage`'s 5 MB quota or blocking the UI thread on JSON stringify.
 *
 * Tier 3 (ephemeral component state — NEVER persisted here):
 *   Modals, loading/running flags, error banners, secrets/API keys, shortcuts
 *   recording state, and active drag/popover state.
 */

export const STORAGE_PREFIX = 'auro.ui.v1.';
export const DEFAULT_LRU_MAX = 30;
export const SESSION_DEFAULT_MAX_ENTRIES = 30;
export const SESSION_MAX_IMAGE_BYTES = 25 * 1024 * 1024; // 25 MB aggregate cap

export const PERSIST_KEYS = {
  studioPreferredStyle: 'studio.preferredStyle',
  studioHubWikiId: 'studioHub.wikiId',
  studioWebSearch: 'studio.webSearch',
  studioWorkbenchCollapsed: 'studio.workbenchCollapsed',
  studioStoryboardViewMode: 'studio.storyboardViewMode',
  studioProjectState: 'studio.projectState',
  wikiOverviewPrefs: 'wiki.overviewPrefs',
  wikiChatGrounding: 'wiki.chatGrounding',
  wikiKnowledgeTab: 'wiki.knowledgeTab',
  designLibraryTab: 'designLibrary.tab',
  templatesFilterTab: 'templates.filterTab',
  templatesViewMode: 'templates.viewMode',
  assetsFilterKind: 'assets.filterKind',
  assetsScopeFilter: 'assets.scopeFilter',
  assetsViewMode: 'assets.viewMode',
  assetsPreviewBg: 'assets.previewBg',
  liveLaunchProjectId: 'live.launchProjectId',
  liveAudioSpeedIdx: 'live.audioSpeedIdx',
  deskLastSlideByDeck: 'desk.lastSlideByDeck',
  deckWorkbenchState: 'deck.workbenchState',
  settingsLastTab: 'settings.lastTab',
} as const;

export const SESSION_KEYS = {
  studioHubMode: 'studioHub.mode',
  studioHubDraft: 'studioHub.draft',
  studioHubDraftPrefix: 'studioHub.draft',
  studioComposerDraftPrefix: 'studio.composerDraft',
  studioProjectUiPrefix: 'studio.projectUi',
  deckComposerDraftPrefix: 'deck.composerDraft',
  deckWorkbenchUiPrefix: 'deck.workbenchUi',
  wikiChatDraftPrefix: 'wiki.chatDraft',
  wikiOverviewFilters: 'wiki.overviewFilters',
  wikiDrawerFiltersPrefix: 'wiki.drawerFilters',
  wikiPptComposerDraftPrefix: 'wiki.pptComposerDraft',
  templatesUi: 'templates.ui',
  assetsUi: 'assets.ui',
  liveNav: 'live.nav',
  liveOverview: 'live.overview',
  liveDetailPrefix: 'live.detail',
} as const;

export const STUDIO_HUB_NO_PROJECT_SCOPE = '__none__';

export function studioHubDraftKey(wikiId: string | null | undefined): string {
  const scope = typeof wikiId === 'string' && wikiId.trim() ? wikiId.trim() : STUDIO_HUB_NO_PROJECT_SCOPE;
  return `${SESSION_KEYS.studioHubDraftPrefix}:${scope}`;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

let customStorage: StorageLike | null = null;
let monotonicTick = 0;

function nextTick(): number {
  const now = Date.now();
  monotonicTick = now > monotonicTick ? now : monotonicTick + 1;
  return monotonicTick;
}

function getStorage(): StorageLike | null {
  if (customStorage) return customStorage;
  try {
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis && globalThis.localStorage) {
      return globalThis.localStorage;
    }
  } catch {
    /* storage access may throw in restricted contexts */
  }
  return null;
}

function prefixed(key: string): string {
  return `${STORAGE_PREFIX}${key}`;
}

/** Test hook: inject a mock or throwing StorageLike, or pass `null` to restore default. */
export function setStorageForTests(storage: StorageLike | null): void {
  customStorage = storage;
}

// ── Tier 1: Safe JSON `localStorage` + In-Page Pub/Sub ───────────────────────

const UNSET = Symbol('statePersist.unset');
type LocalListener = (next: unknown) => void;
const localListeners = new Map<string, Set<LocalListener>>();

function notifyLocal(key: string, next: unknown): void {
  const set = localListeners.get(key);
  if (!set || set.size === 0) return;
  for (const listener of [...set]) {
    try {
      listener(next);
    } catch {
      /* isolate subscriber errors */
    }
  }
}

export function subscribeLocal(key: string, listener: LocalListener): () => void {
  let set = localListeners.get(key);
  if (!set) {
    set = new Set();
    localListeners.set(key, set);
  }
  set.add(listener);
  return () => {
    const cur = localListeners.get(key);
    if (!cur) return;
    cur.delete(listener);
    if (cur.size === 0) localListeners.delete(key);
  };
}

export function readLocal<T>(
  key: string,
  fallback: T,
  validate?: (raw: unknown) => raw is T,
): T {
  const storage = getStorage();
  if (!storage) return fallback;
  try {
    const raw = storage.getItem(prefixed(key));
    if (raw === null) return fallback;
    const parsed: unknown = JSON.parse(raw);
    if (validate && !validate(parsed)) return fallback;
    return parsed as T;
  } catch {
    return fallback;
  }
}

export function writeLocal<T>(key: string, value: T): void {
  if (value === undefined) {
    removeLocal(key);
    return;
  }
  const storage = getStorage();
  if (storage) {
    try {
      storage.setItem(prefixed(key), JSON.stringify(value));
    } catch {
      /* quota exceeded or restricted storage — still keep in-page subscribers consistent */
    }
  }
  notifyLocal(key, value);
}

export function removeLocal(key: string): void {
  const storage = getStorage();
  if (storage) {
    try {
      storage.removeItem(prefixed(key));
    } catch {
      /* ignore storage errors */
    }
  }
  notifyLocal(key, UNSET);
}

export function usePersistedState<T>(
  key: string,
  initial: T | (() => T),
  opts?: { validate?: (raw: unknown) => raw is T },
): [T, Dispatch<SetStateAction<T>>] {
  const initialRef = useRef(initial);
  initialRef.current = initial;
  const validateRef = useRef(opts?.validate);
  validateRef.current = opts?.validate;

  const resolveInitial = useCallback((): T => {
    const init = initialRef.current;
    return typeof init === 'function' ? (init as () => T)() : init;
  }, []);

  const [value, setValue] = useState<T>(() => readLocal(key, resolveInitial(), validateRef.current));
  const valueRef = useRef<T>(value);
  valueRef.current = value;

  const prevKeyRef = useRef(key);
  useEffect(() => {
    if (prevKeyRef.current !== key) {
      prevKeyRef.current = key;
      const loaded = readLocal(key, resolveInitial(), validateRef.current);
      valueRef.current = loaded;
      setValue(loaded);
    }
  }, [key, resolveInitial]);

  useEffect(() => {
    return subscribeLocal(key, (next) => {
      if (next === UNSET) {
        const fb = resolveInitial();
        if (!Object.is(valueRef.current, fb)) {
          valueRef.current = fb;
          setValue(fb);
        }
        return;
      }
      const validator = validateRef.current;
      if (validator && !validator(next)) return;
      const typed = next as T;
      if (!Object.is(valueRef.current, typed)) {
        valueRef.current = typed;
        setValue(typed);
      }
    });
  }, [key, resolveInitial]);

  const setPersisted = useCallback<Dispatch<SetStateAction<T>>>(
    (action) => {
      const next =
        typeof action === 'function'
          ? (action as (prev: T) => T)(valueRef.current)
          : action;
      valueRef.current = next;
      setValue(next);
      writeLocal(key, next);
    },
    [key],
  );

  return [value, setPersisted];
}

// ── Tier 1: Bounded Per-Entity LRU Map (`localStorage`) ──────────────────────

interface LruRecord {
  v: unknown;
  t: number;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function readRawLruMap(mapKey: string): Record<string, LruRecord> {
  const storage = getStorage();
  if (!storage) return {};
  try {
    const raw = storage.getItem(prefixed(mapKey));
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed)) return {};
    const out: Record<string, LruRecord> = {};
    for (const [id, entry] of Object.entries(parsed)) {
      if (isPlainObject(entry) && 'v' in entry && typeof entry.t === 'number' && Number.isFinite(entry.t)) {
        out[id] = { v: entry.v, t: entry.t };
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function readLru<T>(
  mapKey: string,
  entityId: string,
  validate?: (raw: unknown) => raw is T,
): T | undefined {
  if (!entityId) return undefined;
  const map = readRawLruMap(mapKey);
  const entry = map[entityId];
  if (!entry) return undefined;
  if (validate && !validate(entry.v)) return undefined;
  return entry.v as T;
}

export function writeLru<T>(
  mapKey: string,
  entityId: string,
  value: T,
  maxEntries = DEFAULT_LRU_MAX,
): void {
  if (!entityId) return;
  const map = readRawLruMap(mapKey);
  map[entityId] = { v: value, t: nextTick() };
  const cap = Math.max(1, Math.floor(maxEntries));
  const entries = Object.entries(map);
  if (entries.length > cap) {
    entries.sort((a, b) => a[1].t - b[1].t);
    const dropCount = entries.length - cap;
    for (let i = 0; i < dropCount; i += 1) {
      delete map[entries[i][0]];
    }
  }
  writeLocal(mapKey, map);
}

export function deleteLru(mapKey: string, entityId: string): void {
  if (!entityId) return;
  const map = readRawLruMap(mapKey);
  if (!(entityId in map)) return;
  delete map[entityId];
  if (Object.keys(map).length === 0) {
    removeLocal(mapKey);
  } else {
    writeLocal(mapKey, map);
  }
}

export function pruneLru(mapKey: string, validIds: ReadonlySet<string>): void {
  const map = readRawLruMap(mapKey);
  let changed = false;
  for (const id of Object.keys(map)) {
    if (!validIds.has(id)) {
      delete map[id];
      changed = true;
    }
  }
  if (!changed) return;
  if (Object.keys(map).length === 0) {
    removeLocal(mapKey);
  } else {
    writeLocal(mapKey, map);
  }
}

// ── Tier 2: In-Memory Page-Switch Cache (LRU + 25 MB Image DataURL Cap) ──────

interface SessionEntry {
  value: unknown;
  updatedAt: number;
  group?: string;
  maxEntries: number;
  imageBytes: number;
}

const sessionStore = new Map<string, SessionEntry>();
const sessionListeners = new Map<string, Set<LocalListener>>();

function notifySession(key: string, next: unknown): void {
  const set = sessionListeners.get(key);
  if (!set || set.size === 0) return;
  for (const listener of [...set]) {
    try {
      listener(next);
    } catch {
      /* isolate subscriber errors */
    }
  }
}

export function subscribeSession(key: string, listener: LocalListener): () => void {
  let set = sessionListeners.get(key);
  if (!set) {
    set = new Set();
    sessionListeners.set(key, set);
  }
  set.add(listener);
  return () => {
    const cur = sessionListeners.get(key);
    if (!cur) return;
    cur.delete(listener);
    if (cur.size === 0) sessionListeners.delete(key);
  };
}

function estimateDataUrlBytes(value: unknown, depth = 0): number {
  if (depth > 4 || value === null || value === undefined) return 0;
  if (typeof value === 'string') {
    return value.startsWith('data:') ? value.length : 0;
  }
  if (Array.isArray(value)) {
    let sum = 0;
    for (let i = 0; i < value.length; i += 1) {
      sum += estimateDataUrlBytes(value[i], depth + 1);
    }
    return sum;
  }
  if (typeof value === 'object') {
    let sum = 0;
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === 'dataUrl' && typeof v === 'string') {
        sum += v.length;
      } else {
        sum += estimateDataUrlBytes(v, depth + 1);
      }
    }
    return sum;
  }
  return 0;
}

/**
 * Return a shallow-cloned copy of `value` with pasted-image `dataUrl` items removed
 * (preserving text prompts and disk-backed attachments that carry `filePath` / `path`).
 * When `keepTailWithinBytes` is provided, drops oldest `dataUrl` items in arrays until
 * remaining bytes <= target.
 */
function evictDataUrlsFromValue(value: unknown, keepTailWithinBytes = 0): unknown {
  if (!isPlainObject(value) && !Array.isArray(value)) {
    if (typeof value === 'string' && value.startsWith('data:')) {
      return keepTailWithinBytes >= value.length ? value : '';
    }
    return value;
  }
  if (Array.isArray(value)) {
    if (keepTailWithinBytes <= 0) {
      return value
        .map((item) => {
          if (isPlainObject(item) && typeof item.dataUrl === 'string' && item.dataUrl.length > 0) {
            const hasDiskPath = typeof item.filePath === 'string' || typeof item.path === 'string';
            if (!hasDiskPath) return null;
            const copy = { ...item };
            delete copy.dataUrl;
            return copy;
          }
          return item;
        })
        .filter((x) => x !== null);
    }
    // Keep newest items within budget, dropping oldest `dataUrl`-bearing items first
    let current = estimateDataUrlBytes(value);
    const out: unknown[] = [];
    for (let i = 0; i < value.length; i += 1) {
      const item = value[i];
      if (current > keepTailWithinBytes && isPlainObject(item) && typeof item.dataUrl === 'string' && item.dataUrl.length > 0) {
        current -= item.dataUrl.length;
        const hasDiskPath = typeof item.filePath === 'string' || typeof item.path === 'string';
        if (hasDiskPath) {
          const copy = { ...item };
          delete copy.dataUrl;
          out.push(copy);
        }
        continue;
      }
      out.push(item);
    }
    return out;
  }
  const obj = value as Record<string, unknown>;
  const copy: Record<string, unknown> = { ...obj };
  for (const [k, v] of Object.entries(copy)) {
    if (k === 'dataUrl' && typeof v === 'string') {
      if (keepTailWithinBytes < v.length) delete copy[k];
    } else if (Array.isArray(v) && estimateDataUrlBytes(v) > 0) {
      copy[k] = evictDataUrlsFromValue(v, keepTailWithinBytes);
    } else if (isPlainObject(v) && estimateDataUrlBytes(v) > 0) {
      copy[k] = evictDataUrlsFromValue(v, keepTailWithinBytes);
    }
  }
  return copy;
}

function deriveGroup(key: string, explicitGroup?: string): string | undefined {
  if (explicitGroup) return explicitGroup;
  const colon = key.indexOf(':');
  return colon > 0 ? key.slice(0, colon) : undefined;
}

function enforceSessionImageBudget(protectedKey: string, maxImageBytes: number): void {
  let total = 0;
  for (const entry of sessionStore.values()) total += entry.imageBytes;
  if (total <= maxImageBytes) return;

  // First evict `dataUrl` payloads from the oldest *other* entries (preserving text + disk paths)
  const others = [...sessionStore.entries()]
    .filter(([k, e]) => k !== protectedKey && e.imageBytes > 0)
    .sort((a, b) => a[1].updatedAt - b[1].updatedAt);

  for (const [k, entry] of others) {
    if (total <= maxImageBytes) break;
    const stripped = evictDataUrlsFromValue(entry.value, 0);
    const nextBytes = estimateDataUrlBytes(stripped);
    total -= entry.imageBytes - nextBytes;
    entry.value = stripped;
    entry.imageBytes = nextBytes;
    notifySession(k, stripped);
  }

  // If the newly written entry *alone* exceeds the global image cap, trim its oldest dataUrls
  if (total > maxImageBytes) {
    const cur = sessionStore.get(protectedKey);
    if (cur && cur.imageBytes > 0) {
      const stripped = evictDataUrlsFromValue(cur.value, maxImageBytes);
      cur.value = stripped;
      cur.imageBytes = estimateDataUrlBytes(stripped);
    }
  }
}

export function hasSession(key: string): boolean {
  return sessionStore.has(key);
}

export function getSession<T>(key: string, fallback: T): T {
  const entry = sessionStore.get(key);
  return entry ? (entry.value as T) : fallback;
}

export function setSession<T>(
  key: string,
  value: T,
  opts?: { group?: string; maxEntries?: number; maxImageBytes?: number },
): void {
  const group = deriveGroup(key, opts?.group);
  const maxEntries = Math.max(1, Math.floor(opts?.maxEntries ?? SESSION_DEFAULT_MAX_ENTRIES));
  const maxImageBytes = Math.max(0, Math.floor(opts?.maxImageBytes ?? SESSION_MAX_IMAGE_BYTES));
  const imageBytes = estimateDataUrlBytes(value);

  sessionStore.set(key, {
    value,
    updatedAt: nextTick(),
    group,
    maxEntries,
    imageBytes,
  });

  if (group) {
    const groupEntries = [...sessionStore.entries()].filter(([, e]) => e.group === group);
    if (groupEntries.length > maxEntries) {
      groupEntries.sort((a, b) => a[1].updatedAt - b[1].updatedAt);
      const dropCount = groupEntries.length - maxEntries;
      for (let i = 0; i < dropCount; i += 1) {
        const dropKey = groupEntries[i][0];
        if (dropKey !== key) {
          sessionStore.delete(dropKey);
          notifySession(dropKey, UNSET);
        }
      }
    }
  }

  enforceSessionImageBudget(key, maxImageBytes);
  notifySession(key, sessionStore.get(key)?.value ?? value);
}

export function deleteSession(key: string): void {
  if (!sessionStore.delete(key)) return;
  notifySession(key, UNSET);
}

export function clearEntitySession(prefix: string, entityId: string): void {
  if (!entityId) return;
  const exact = `${prefix}:${entityId}`;
  const nested = `${exact}:`;
  for (const k of [...sessionStore.keys()]) {
    if (k === exact || k.startsWith(nested)) {
      sessionStore.delete(k);
      notifySession(k, UNSET);
    }
  }
}

export function clearSessionPrefix(prefix: string): void {
  if (!prefix) return;
  const nested = `${prefix}:`;
  for (const k of [...sessionStore.keys()]) {
    if (k === prefix || k.startsWith(nested)) {
      sessionStore.delete(k);
      notifySession(k, UNSET);
    }
  }
}

export function getSessionImageBytesForTests(): number {
  let total = 0;
  for (const e of sessionStore.values()) total += e.imageBytes;
  return total;
}

export function resetSessionCacheForTests(): void {
  sessionStore.clear();
  sessionListeners.clear();
  localListeners.clear();
  monotonicTick = 0;
}

export function useSessionState<T>(
  key: string,
  initial: T | (() => T),
  opts?: { group?: string; maxEntries?: number },
): [T, Dispatch<SetStateAction<T>>] {
  const initialRef = useRef(initial);
  initialRef.current = initial;
  const optsRef = useRef(opts);
  optsRef.current = opts;

  const resolveInitial = useCallback((): T => {
    const init = initialRef.current;
    return typeof init === 'function' ? (init as () => T)() : init;
  }, []);

  const [value, setValue] = useState<T>(() =>
    hasSession(key) ? getSession<T>(key, resolveInitial()) : resolveInitial(),
  );
  const valueRef = useRef<T>(value);
  valueRef.current = value;

  const prevKeyRef = useRef(key);
  useEffect(() => {
    if (prevKeyRef.current !== key) {
      prevKeyRef.current = key;
      const loaded = hasSession(key) ? getSession<T>(key, resolveInitial()) : resolveInitial();
      valueRef.current = loaded;
      setValue(loaded);
    }
  }, [key, resolveInitial]);

  useEffect(() => {
    return subscribeSession(key, (next) => {
      if (next === UNSET) {
        const fb = resolveInitial();
        if (!Object.is(valueRef.current, fb)) {
          valueRef.current = fb;
          setValue(fb);
        }
        return;
      }
      const typed = next as T;
      if (!Object.is(valueRef.current, typed)) {
        valueRef.current = typed;
        setValue(typed);
      }
    });
  }, [key, resolveInitial]);

  const setVal = useCallback<Dispatch<SetStateAction<T>>>(
    (action) => {
      const next =
        typeof action === 'function'
          ? (action as (prev: T) => T)(valueRef.current)
          : action;
      valueRef.current = next;
      setValue(next);
      setSession(key, next, optsRef.current);
    },
    [key],
  );

  return [value, setVal];
}

// ── Domain Validation Helpers & Deletion Cleanup ─────────────────────────────

export function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

export function isNullableString(v: unknown): v is string | null {
  return v === null || typeof v === 'string';
}

export function isBoolean(v: unknown): v is boolean {
  return typeof v === 'boolean';
}

export function oneOf<const T extends readonly string[]>(allowed: T): (v: unknown) => v is T[number] {
  return (v: unknown): v is T[number] => typeof v === 'string' && (allowed as readonly string[]).includes(v);
}

export function clearStudioProjectPersistence(projectId: string): void {
  if (!projectId) return;
  deleteLru(PERSIST_KEYS.studioProjectState, projectId);
  clearEntitySession(SESSION_KEYS.studioComposerDraftPrefix, projectId);
  clearEntitySession(SESSION_KEYS.studioProjectUiPrefix, projectId);
}

export function clearWikiPersistence(wikiId: string): void {
  if (!wikiId) return;
  deleteLru(PERSIST_KEYS.wikiChatGrounding, wikiId);
  deleteLru(PERSIST_KEYS.wikiKnowledgeTab, wikiId);
  clearEntitySession(SESSION_KEYS.wikiChatDraftPrefix, wikiId);
  clearEntitySession(SESSION_KEYS.wikiDrawerFiltersPrefix, wikiId);
  clearEntitySession(SESSION_KEYS.wikiPptComposerDraftPrefix, wikiId);
  clearEntitySession(SESSION_KEYS.studioHubDraftPrefix, wikiId);
  if (readLocal<string | null>(PERSIST_KEYS.studioHubWikiId, null, isNullableString) === wikiId) {
    writeLocal<string | null>(PERSIST_KEYS.studioHubWikiId, null);
  }
  if (readLocal<string | null>(PERSIST_KEYS.liveLaunchProjectId, null, isNullableString) === wikiId) {
    writeLocal<string | null>(PERSIST_KEYS.liveLaunchProjectId, null);
  }
  if (readLocal<string>(PERSIST_KEYS.assetsScopeFilter, 'all', isNonEmptyString) === `wiki:${wikiId}`) {
    writeLocal<string>(PERSIST_KEYS.assetsScopeFilter, 'all');
  }
}

export function clearDeckPersistence(deckId: string): void {
  if (!deckId) return;
  deleteLru(PERSIST_KEYS.deskLastSlideByDeck, deckId);
  deleteLru(PERSIST_KEYS.deckWorkbenchState, deckId);
  clearEntitySession(SESSION_KEYS.deckComposerDraftPrefix, deckId);
  clearEntitySession(SESSION_KEYS.deckWorkbenchUiPrefix, deckId);
  clearEntitySession(SESSION_KEYS.studioComposerDraftPrefix, `deck:${deckId}`);
}

export function clearMeetingPersistence(meetingId: string): void {
  if (!meetingId) return;
  clearEntitySession(SESSION_KEYS.liveDetailPrefix, meetingId);
  const nav = getSession<{ inDetail: boolean; meetingId: string | null } | null>(SESSION_KEYS.liveNav, null);
  if (nav && nav.meetingId === meetingId) {
    setSession(SESSION_KEYS.liveNav, { inDetail: false, meetingId: null });
  }
}

const BUILTIN_STYLE_IDS: ReadonlySet<string> = new Set([
  'cobalt-white',
  'obsidian-editorial',
  'teal-paper',
  'ink-grid',
  'violet-pioneer',
  'vitality-green',
  'soft-glow-editorial',
  'cobalt-risograph',
]);

export function clearCustomStylePersistence(styleId: string): void {
  if (!styleId) return;
  if (readLocal<string>(PERSIST_KEYS.studioPreferredStyle, 'cobalt-white', isNonEmptyString) === styleId) {
    writeLocal(PERSIST_KEYS.studioPreferredStyle, 'cobalt-white');
  }
  const tplUi = getSession<{
    searchQuery: string;
    sheetPreviewIds: Record<string, boolean>;
    scrollTop: number;
    detailTab: string;
  } | null>(SESSION_KEYS.templatesUi, null);
  if (tplUi && tplUi.sheetPreviewIds && styleId in tplUi.sheetPreviewIds) {
    const nextSheets = { ...tplUi.sheetPreviewIds };
    delete nextSheets[styleId];
    setSession(SESSION_KEYS.templatesUi, { ...tplUi, sheetPreviewIds: nextSheets });
  }
}

export function clearAllDecksPersistence(): void {
  removeLocal(PERSIST_KEYS.deskLastSlideByDeck);
  removeLocal(PERSIST_KEYS.deckWorkbenchState);
  clearSessionPrefix(SESSION_KEYS.deckComposerDraftPrefix);
  clearSessionPrefix(SESSION_KEYS.deckWorkbenchUiPrefix);
  clearSessionPrefix(`${SESSION_KEYS.studioComposerDraftPrefix}:deck`);
}

export function clearAllStudioPersistence(): void {
  removeLocal(PERSIST_KEYS.studioProjectState);
  clearSessionPrefix(SESSION_KEYS.studioComposerDraftPrefix);
  clearSessionPrefix(SESSION_KEYS.studioProjectUiPrefix);
  clearSessionPrefix(SESSION_KEYS.studioHubDraftPrefix);
  deleteSession(SESSION_KEYS.studioHubMode);
}

export function clearAllWikisPersistence(): void {
  removeLocal(PERSIST_KEYS.wikiChatGrounding);
  removeLocal(PERSIST_KEYS.wikiKnowledgeTab);
  writeLocal<string | null>(PERSIST_KEYS.studioHubWikiId, null);
  writeLocal<string | null>(PERSIST_KEYS.liveLaunchProjectId, null);
  clearSessionPrefix(SESSION_KEYS.wikiChatDraftPrefix);
  clearSessionPrefix(SESSION_KEYS.wikiDrawerFiltersPrefix);
  clearSessionPrefix(SESSION_KEYS.wikiPptComposerDraftPrefix);
  const draftPrefix = `${SESSION_KEYS.studioHubDraftPrefix}:`;
  const noneKey = studioHubDraftKey(null);
  for (const k of [...sessionStore.keys()]) {
    if (k.startsWith(draftPrefix) && k !== noneKey) {
      sessionStore.delete(k);
      notifySession(k, UNSET);
    }
  }
  deleteSession(SESSION_KEYS.wikiOverviewFilters);
  const assetScope = readLocal<string>(PERSIST_KEYS.assetsScopeFilter, 'all', isNonEmptyString);
  if (assetScope.startsWith('wiki:')) {
    writeLocal<string>(PERSIST_KEYS.assetsScopeFilter, 'all');
  }
}

export function clearAllMeetingsPersistence(): void {
  clearSessionPrefix(SESSION_KEYS.liveDetailPrefix);
  setSession(SESSION_KEYS.liveNav, { inDetail: false, meetingId: null });
  deleteSession(SESSION_KEYS.liveOverview);
}

export function clearAllCustomStylesPersistence(): void {
  const curStyle = readLocal<string>(PERSIST_KEYS.studioPreferredStyle, 'cobalt-white', isNonEmptyString);
  if (!BUILTIN_STYLE_IDS.has(curStyle)) {
    writeLocal(PERSIST_KEYS.studioPreferredStyle, 'cobalt-white');
  }
  const tplUi = getSession<{
    searchQuery: string;
    sheetPreviewIds: Record<string, boolean>;
    scrollTop: number;
    detailTab: string;
  } | null>(SESSION_KEYS.templatesUi, null);
  if (tplUi && tplUi.sheetPreviewIds && Object.keys(tplUi.sheetPreviewIds).length > 0) {
    const nextSheets: Record<string, boolean> = {};
    for (const [id, v] of Object.entries(tplUi.sheetPreviewIds)) {
      if (BUILTIN_STYLE_IDS.has(id)) nextSheets[id] = v;
    }
    setSession(SESSION_KEYS.templatesUi, { ...tplUi, sheetPreviewIds: nextSheets });
  }
}

export function clearAllAssetsPersistence(): void {
  deleteSession(SESSION_KEYS.assetsUi);
  const curScope = readLocal<string>(PERSIST_KEYS.assetsScopeFilter, 'all', isNonEmptyString);
  if (curScope.startsWith('wiki:')) {
    writeLocal<string>(PERSIST_KEYS.assetsScopeFilter, 'all');
  }
}

export function clearPersistenceForStorageCategory(
  category: StorageCleanupCategory | 'allCaches',
): void {
  switch (category) {
    case 'decks':
      clearAllDecksPersistence();
      break;
    case 'studio':
      clearAllStudioPersistence();
      break;
    case 'wikis':
      clearAllWikisPersistence();
      break;
    case 'meetings':
      clearAllMeetingsPersistence();
      break;
    case 'customStyles':
      clearAllCustomStylesPersistence();
      break;
    case 'assetLibrary':
      clearAllAssetsPersistence();
      break;
    default:
      break;
  }
}
