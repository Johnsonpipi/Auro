import { matchesMessage, subscribeUiLocale, tr, uiLocale, type UiLocale } from './i18n';
import { createHash, randomBytes } from 'crypto';
import { shell } from 'electron';
import { EventEmitter } from 'events';
import { mkdir, writeFile } from 'fs/promises';
import * as path from 'path';
import { readBriefFile } from './brief-reader';
import { MAX_WIKI_CHAT_IMAGES, MAX_WIKI_CHAT_PICK_FILES } from './file-formats';
import { cleanSnippet, searchScore, searchTerms } from './quick-search';
import {
  hasPassagesForSource,
  indexPassages,
  sourcePassagesTotalChars,
  splitPassagesWithLocators,
  topPassagesScored,
  topPassagesScoredForSource,
} from './recall';
import type {
  CommitMeetingMemoriesInput,
  FactImpactReport,
  RawDocumentInput,
  StudioRunStatus,
  WikiActiveChatTurn,
  WikiAgentAccessInfo,
  WikiAgentRawReadResult,
  WikiChatAttachment,
  WikiChatCliSession,
  WikiChatMessage,
  WikiChatModelSelection,
  WikiChatScope,
  WikiChatSendParams,
  WikiChatTurnPayload,
  WikiClusterProposalInput,
  WikiClusterSuggestion,
  WikiConflictItem,
  WikiDeleteSourceDetailedResult,
  WikiDeleteSourceOptions,
  WikiDetail,
  WikiExtractQaResult,
  WikiFactChange,
  WikiFactLedger,
  WikiIngestOptions,
  WikiPageSlug,
  WikiPageSnapshot,
  WikiPathTarget,
  WikiQaDraft,
  WikiQaItem,
  WikiQaSimilarityMatch,
  WikiRawSource,
  WikiResolvedPath,
  WikiSearchHit,
  WikiSourceCitationCount,
  WikiState,
  WikiSummary,
  WikiTaskStatus,
} from './types';
import {
  analyzeFactChangeImpact,
  detectStaleFacts,
  diffFactLedgers,
  extractWikiFactLedger,
  type DeckLike,
  type FactImpactInput,
  type StudioProjectLike,
} from './wiki-fact-ledger';
import { formatMeetingTimestamp } from './meeting-store';
import {
  extractQaDraftFromAnswer,
  inspectWikiChatAttachments,
  runWikiChatTurn,
  wrapUntrustedDocument,
  type WikiChatTurnRunner,
  type WikiCliTurnRunner,
} from './wiki-chat-agent';
import {
  applyConflictResolution,
  captureQaDraftsIntoWiki,
  commitMeetingFactsIntoWiki,
  compileSourceIntoWiki,
  suggestProposalClusters,
  type WikiLlmCaller,
  type WikiQaCaptureDraft,
} from './wiki-compiler';
import {
  buildWikiAgentAccessInfo,
  buildWikiRecallBundle,
  compareWikiSummaries,
  computeWikiDiskStamp,
  computeWikiPagesFingerprint,
  countSourceCitationsInWiki,
  createEmptyChatSession,
  createWiki,
  DEFAULT_WIKI_HISTORY_RETENTION,
  deriveChatSessionTitle,
  detectSimilarQaItems,
  hydrateWikiRecallRawIndex,
  isPlaceholderPage,
  isSafeWikiId,
  listWikiPageSnapshots,
  listWikis,
  listWikisForIndex,
  loadWiki,
  loadWikiChatStore,
  loadWikiForIndex,
  MAX_RAW_INDEX_CHARS_PER_SOURCE,
  newItemId,
  normalizeSourceCitationBase,
  normalizeWikiChatModelSelection,
  purgeSourceCitationsFromMarkdown,
  readWikiPageSnapshot,
  readWikiRawFile,
  recallFromWikiBundle,
  removeWiki,
  removeWikiRawFile,
  renderQaBankMarkdown,
  resolveWikiTargetPath,
  saveWikiChatStore,
  saveWikiDetail,
  saveWikiPageHistorySnapshot,
  searchWikiUnified,
  STANCE_SOFT_LIMIT_CHARS,
  statFileStamp,
  summarizePageMarkdown,
  summarizeWiki,
  summarizeWikiChatSession,
  WIKI_PAGE_SPECS,
  wikiChatSessionsPath,
  wikiDir,
  type WikiChatStoreData,
  type WikiRecallBundle,
  writeWikiRawFile,
} from './wiki-store';

const MAX_PERSISTED_CHAT_IMAGE_BYTES = 10 * 1024 * 1024;
const INLINE_CHAT_IMAGE_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

async function persistInlineChatImage(
  wikiId: string,
  att: WikiChatAttachment,
): Promise<{ path: string; sizeBytes: number } | null> {
  if (att.kind !== 'image' || att.path || !att.dataUrl) return null;
  const match = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i.exec(att.dataUrl);
  if (!match || !match[1] || !match[2]) return null;
  const ext = INLINE_CHAT_IMAGE_EXT[match[1].toLowerCase()];
  if (!ext) return null;
  const approxBytes = Math.floor((match[2].length * 3) / 4);
  if (approxBytes <= 0 || approxBytes > MAX_PERSISTED_CHAT_IMAGE_BYTES) return null;
  const buf = Buffer.from(match[2], 'base64');
  if (buf.length === 0 || buf.length > MAX_PERSISTED_CHAT_IMAGE_BYTES) return null;
  const dir = path.join(wikiDir(wikiId), 'chat-attachments');
  await mkdir(dir, { recursive: true });
  const filePath = path.join(dir, `${Date.now()}-${randomBytes(4).toString('hex')}${ext}`);
  await writeFile(filePath, buf);
  return { path: filePath, sizeBytes: buf.length };
}

function cloneWikiChatMessageSnapshot(msg: WikiChatMessage): WikiChatMessage {
  try {
    return structuredClone(msg);
  } catch {
    return {
      ...msg,
      ...(msg.citations ? { citations: msg.citations.map((c) => ({ ...c })) } : {}),
      ...(msg.steps ? { steps: msg.steps.map((s) => ({ ...s })) } : {}),
      ...(msg.retrievalHits ? { retrievalHits: msg.retrievalHits.map((h) => ({ ...h })) } : {}),
      ...(msg.attachments ? { attachments: msg.attachments.map((a) => ({ ...a })) } : {}),
    };
  }
}

interface ActiveChatTurnRecord {
  ctrl: AbortController;
  superseded: boolean;
  sessionId: string;
  turnId: string;
  startedAt: number;
  status: StudioRunStatus;
  latestMessage: WikiChatMessage | null;
}

export type WikiImpactTargetsProvider = (
  wikiId: string,
) => Promise<{ studioProjects?: StudioProjectLike[]; decks?: DeckLike[] }>;

export const MAX_HYDRATED_RAW_INDEXES = 5;
const MAX_CACHED_WIKI_DETAILS = 24;

export class WikiService extends EventEmitter {
  private wikis: WikiSummary[] = [];
  private activeWiki: WikiDetail | null = null;
  private busyByWiki = new Map<string, WikiTaskStatus>();
  private bundles = new Map<string, WikiRecallBundle>();
  private hydratedRawLru = new Set<string>();
  private detailCache = new Map<string, { detail: WikiDetail; diskStamp: string; locale: UiLocale }>();
  private queues = new Map<string, Promise<unknown>>();
  private chatQueues = new Map<string, Promise<unknown>>();
  private chatTurns = new Map<string, ActiveChatTurnRecord>();
  private taskControllers = new Map<string, AbortController>();
  private openSeq = 0;
  private pendingOpenId: string | null = null;
  private deletedIds = new Set<string>();
  private wikiDeletedListeners = new Set<(wikiId: string, wikiName: string) => Promise<unknown> | unknown>();
  private impactTargetsProvider: WikiImpactTargetsProvider | null = null;
  private impactReports = new Map<string, FactImpactReport>();
  private recentFactChanges = new Map<string, WikiFactChange[]>();
  private unsubscribeLocale: (() => void) | null = null;

  constructor(
    private readonly llmCaller?: WikiLlmCaller,
    private readonly chatTurnRunner?: WikiChatTurnRunner,
    private readonly removeWikiFn: (id: string) => Promise<void> = removeWiki,
    private readonly cliTurnRunner?: WikiCliTurnRunner,
    private readonly maxHydratedRawIndexes: number = MAX_HYDRATED_RAW_INDEXES,
  ) {
    super();
    this.unsubscribeLocale = subscribeUiLocale(() => this.refreshLocale());
  }

  private localizeDetailPages(detail: WikiDetail): WikiDetail {
    const specBySlug = new Map(WIKI_PAGE_SPECS.map((spec) => [spec.slug, spec]));
    return {
      ...detail,
      pages: detail.pages.map((page) => {
        const spec = specBySlug.get(page.slug);
        return {
          ...page,
          title: spec ? spec.title : page.title,
          summary: summarizePageMarkdown(page.markdown),
        };
      }),
    };
  }

  private detachLocaleListener(): void {
    if (this.unsubscribeLocale) {
      this.unsubscribeLocale();
      this.unsubscribeLocale = null;
    }
  }

  refreshLocale(): void {
    this.detailCache.clear();
    this.bundles.clear();
    this.hydratedRawLru.clear();
    if (this.activeWiki) {
      this.activeWiki = this.localizeDetailPages(this.activeWiki);
    }
    this.changed();
  }

  /** Ordered list (oldest -> newest) of wiki IDs currently retaining a hydrated in-memory `rawIndex`. */
  getHydratedRawIndexIds(): string[] {
    return [...this.hydratedRawLru];
  }

  private touchHydratedRawIndex(wikiId: string): void {
    const bundle = this.bundles.get(wikiId);
    if (!bundle?.rawIndex) {
      this.hydratedRawLru.delete(wikiId);
      return;
    }
    this.hydratedRawLru.delete(wikiId);
    this.hydratedRawLru.add(wikiId);
    const cap = Math.max(1, Math.floor(this.maxHydratedRawIndexes));
    while (this.hydratedRawLru.size > cap) {
      const oldestId = this.hydratedRawLru.values().next().value as string | undefined;
      if (!oldestId || oldestId === wikiId) break;
      this.hydratedRawLru.delete(oldestId);
      const oldestBundle = this.bundles.get(oldestId);
      if (oldestBundle) {
        delete oldestBundle.rawIndex;
        delete oldestBundle.rawHydratedAt;
        delete oldestBundle.rawHydratedFingerprint;
      }
    }
  }

  private async hydrateBundleRawIndex(
    wikiId: string,
    bundle: WikiRecallBundle,
    detail: WikiDetail,
  ): Promise<void> {
    if (detail.rawSources.length === 0) return;
    if (bundle.rawIndex && bundle.rawHydratedFingerprint === bundle.rawSourcesFingerprint) {
      this.touchHydratedRawIndex(wikiId);
      return;
    }
    await hydrateWikiRecallRawIndex(bundle, detail);
    this.touchHydratedRawIndex(wikiId);
  }

  private setDetailCacheEntry(
    wikiId: string,
    detail: WikiDetail,
    diskStamp: string,
    locale: UiLocale = uiLocale(),
  ): void {
    this.detailCache.delete(wikiId);
    this.detailCache.set(wikiId, { detail, diskStamp, locale });
    while (this.detailCache.size > MAX_CACHED_WIKI_DETAILS) {
      const oldestId = this.detailCache.keys().next().value as string | undefined;
      if (!oldestId || oldestId === wikiId) break;
      this.detailCache.delete(oldestId);
    }
  }

  private async updateDetailCache(
    detail: WikiDetail,
    knownStamp?: string | null,
    locale: UiLocale = uiLocale(),
  ): Promise<void> {
    const stamp = knownStamp !== undefined ? knownStamp : await computeWikiDiskStamp(detail.id);
    if (stamp && !this.deletedIds.has(detail.id) && uiLocale() === locale) {
      this.setDetailCacheEntry(detail.id, detail, stamp, locale);
    } else {
      this.detailCache.delete(detail.id);
    }
  }

  private async getHotDetailForIndex(wikiId: string): Promise<WikiDetail | null> {
    if (!isSafeWikiId(wikiId) || this.deletedIds.has(wikiId)) return null;
    const currentLocale = uiLocale();
    const stamp = await computeWikiDiskStamp(wikiId);
    if (!stamp || this.deletedIds.has(wikiId)) {
      this.detailCache.delete(wikiId);
      this.bundles.delete(wikiId);
      this.hydratedRawLru.delete(wikiId);
      return null;
    }
    const cached = this.detailCache.get(wikiId);
    if (cached && cached.diskStamp === stamp && cached.locale === currentLocale && uiLocale() === currentLocale) {
      this.setDetailCacheEntry(wikiId, cached.detail, stamp, currentLocale);
      return cached.detail;
    }
    const loadLocale = uiLocale();
    const loaded = await loadWikiForIndex(wikiId);
    if (!loaded || this.deletedIds.has(wikiId)) {
      this.detailCache.delete(wikiId);
      return null;
    }
    const activeLocale = uiLocale();
    const resolved = activeLocale === loadLocale ? loaded : this.localizeDetailPages(loaded);
    this.setDetailCacheEntry(wikiId, resolved, stamp, activeLocale);
    return resolved;
  }

  private async getHotDetailAndBundle(
    wikiId: string,
  ): Promise<{ detail: WikiDetail; bundle: WikiRecallBundle } | null> {
    if (!isSafeWikiId(wikiId) || this.deletedIds.has(wikiId)) return null;
    const currentLocale = uiLocale();
    const stamp = await computeWikiDiskStamp(wikiId);
    if (!stamp || this.deletedIds.has(wikiId)) {
      this.detailCache.delete(wikiId);
      this.bundles.delete(wikiId);
      this.hydratedRawLru.delete(wikiId);
      return null;
    }
    const cachedDetail = this.detailCache.get(wikiId);
    const cachedBundle = this.bundles.get(wikiId);
    if (
      cachedDetail &&
      cachedDetail.diskStamp === stamp &&
      cachedDetail.locale === currentLocale &&
      cachedBundle &&
      cachedBundle.locale === currentLocale &&
      uiLocale() === currentLocale
    ) {
      this.setDetailCacheEntry(wikiId, cachedDetail.detail, stamp, currentLocale);
      return { detail: cachedDetail.detail, bundle: cachedBundle };
    }
    const loadLocale = uiLocale();
    const loaded =
      cachedDetail && cachedDetail.diskStamp === stamp && cachedDetail.locale === loadLocale
        ? cachedDetail.detail
        : await loadWikiForIndex(wikiId);
    if (!loaded || this.deletedIds.has(wikiId)) {
      this.detailCache.delete(wikiId);
      this.bundles.delete(wikiId);
      this.hydratedRawLru.delete(wikiId);
      return null;
    }
    const activeLocale = uiLocale();
    const detail = activeLocale === loadLocale ? loaded : this.localizeDetailPages(loaded);
    this.setDetailCacheEntry(wikiId, detail, stamp, activeLocale);
    const bundle = await this.ensureBundle(wikiId, detail);
    if (!bundle) return null;
    return { detail, bundle };
  }

  setImpactTargetsProvider(provider: WikiImpactTargetsProvider | null): void {
    this.impactTargetsProvider = provider;
  }

  onWikiDeleted(listener: (wikiId: string, wikiName: string) => Promise<unknown> | unknown): () => void {
    this.wikiDeletedListeners.add(listener);
    return () => {
      this.wikiDeletedListeners.delete(listener);
    };
  }

  async init(): Promise<void> {
    // Single-pass startup load: reads `wiki.json` + 4 pages once (skipping `chat-sessions.json` and `log.md`)
    // to populate both `this.wikis` summaries and in-memory recall bundles without double disk I/O.
    const details = (await listWikisForIndex()).filter((w) => !this.deletedIds.has(w.id));
    const mergedById = new Map<string, WikiSummary>();
    for (const detail of details) {
      mergedById.set(detail.id, summarizeWiki(detail));
      if (!this.deletedIds.has(detail.id) && !this.bundles.has(detail.id)) {
        this.bundles.set(detail.id, buildWikiRecallBundle(detail));
      }
    }
    for (const existing of this.wikis) {
      if (this.deletedIds.has(existing.id)) continue;
      const prev = mergedById.get(existing.id);
      if (!prev || (existing.updatedAt || '') >= (prev.updatedAt || '')) {
        mergedById.set(existing.id, existing);
      }
    }
    this.wikis = [...mergedById.values()].sort(compareWikiSummaries);
    this.changed();
  }

  state(): WikiState {
    const busy =
      (this.activeWiki ? this.busyByWiki.get(this.activeWiki.id) : undefined) ??
      this.busyByWiki.values().next().value ??
      null;
    const activeChatTurns: Record<string, WikiActiveChatTurn> = {};
    for (const [wikiId, turn] of this.chatTurns.entries()) {
      if (turn.superseded || this.deletedIds.has(wikiId)) continue;
      activeChatTurns[wikiId] = {
        wikiId,
        sessionId: turn.sessionId,
        turnId: turn.turnId,
        startedAt: turn.startedAt,
        status: turn.status,
        message: turn.latestMessage ? cloneWikiChatMessageSnapshot(turn.latestMessage) : null,
      };
    }
    const impactReports: Record<string, FactImpactReport> = {};
    for (const [wikiId, report] of this.impactReports.entries()) {
      if (this.deletedIds.has(wikiId)) continue;
      impactReports[wikiId] = report;
    }
    return {
      wikis: this.wikis,
      activeWiki: this.activeWiki,
      busy,
      activeChatTurns,
      ...(Object.keys(impactReports).length > 0 ? { impactReports } : {}),
    };
  }

  async refreshList(): Promise<WikiSummary[]> {
    this.wikis = (await listWikis()).filter((w) => !this.deletedIds.has(w.id));
    this.changed();
    return this.wikis;
  }

  get isBusy(): boolean {
    return (
      this.busyByWiki.size > 0 ||
      this.chatTurns.size > 0 ||
      this.queues.size > 0 ||
      this.chatQueues.size > 0
    );
  }

  async reloadAfterStorageCleanup(): Promise<void> {
    if (this.busyByWiki.size > 0 || this.chatTurns.size > 0) return;
    if (this.queues.size > 0 || this.chatQueues.size > 0) {
      await Promise.allSettled([...this.queues.values(), ...this.chatQueues.values()]);
    }
    if (this.isBusy) return;
    this.bundles.clear();
    this.hydratedRawLru.clear();
    this.detailCache.clear();
    this.impactReports.clear();
    this.recentFactChanges.clear();
    this.wikis = (await listWikis()).filter((w) => !this.deletedIds.has(w.id));
    if (this.activeWiki) {
      const stillThere = await loadWiki(this.activeWiki.id);
      this.activeWiki = stillThere && !this.deletedIds.has(stillThere.id) ? stillThere : null;
    }
    this.changed();
  }

  async openWiki(id: string | null): Promise<WikiDetail | null> {
    const seq = ++this.openSeq;
    if (!id) {
      this.pendingOpenId = null;
      this.activeWiki = null;
      this.changed();
      return null;
    }
    if (!isSafeWikiId(id) || this.deletedIds.has(id)) {
      this.pendingOpenId = null;
      return null;
    }
    this.pendingOpenId = id;
    try {
      const loadLocale = uiLocale();
      const loaded = await loadWiki(id);
      if (seq !== this.openSeq || this.deletedIds.has(id)) return this.activeWiki;
      const activeLocale = uiLocale();
      const finalLoaded = loaded && activeLocale !== loadLocale ? this.localizeDetailPages(loaded) : loaded;
      this.activeWiki = finalLoaded;
      if (finalLoaded) {
        const nextBundle = buildWikiRecallBundle(finalLoaded, this.bundles.get(finalLoaded.id));
        this.bundles.set(finalLoaded.id, nextBundle);
        if (nextBundle.rawIndex) this.touchHydratedRawIndex(finalLoaded.id);
        await this.updateDetailCache(finalLoaded, undefined, activeLocale);
      }
      this.changed();
      return finalLoaded;
    } finally {
      if (seq === this.openSeq) {
        this.pendingOpenId = null;
      }
    }
  }

  async create(input: {
    name: string;
    description?: string;
    accentColor?: string;
    icon?: string;
    open?: boolean;
  }): Promise<WikiDetail> {
    const created = await createWiki(input);
    this.deletedIds.delete(created.id);
    if (input.open !== false) {
      this.openSeq += 1;
      this.pendingOpenId = null;
      this.activeWiki = created;
    }
    this.bundles.set(created.id, buildWikiRecallBundle(created));
    await this.updateDetailCache(created);
    this.wikis = (await listWikis()).filter((w) => !this.deletedIds.has(w.id));
    this.notify('success', tr('已创建项目「{0}」', created.name));
    this.changed();
    return created;
  }

  async updateMeta(
    id: string,
    patch: { name?: string; description?: string; accentColor?: string; icon?: string; pinned?: boolean; archived?: boolean },
  ): Promise<WikiDetail | null> {
    return this.enqueue(id, async () => {
      const wiki = await loadWiki(id);
      if (!wiki) return null;
      if (typeof patch.name === 'string' && patch.name.trim()) wiki.name = patch.name.trim();
      if (typeof patch.description === 'string') wiki.description = patch.description.trim();
      if (typeof patch.accentColor === 'string' && patch.accentColor.trim()) {
        wiki.accentColor = patch.accentColor.trim();
      }
      if (typeof patch.icon === 'string') {
        wiki.icon = patch.icon.trim() || undefined;
      }
      if (typeof patch.archived === 'boolean') {
        wiki.archived = patch.archived || undefined;
        if (patch.archived) wiki.pinned = undefined;
      }
      if (typeof patch.pinned === 'boolean') {
        wiki.pinned = !wiki.archived && patch.pinned ? true : undefined;
      }
      const saved = await this.commit(wiki);
      if (typeof patch.archived === 'boolean') {
        this.notify('success', patch.archived ? tr('已归档项目「{0}」', saved.name) : tr('已恢复项目「{0}」', saved.name));
      } else if (typeof patch.pinned === 'boolean') {
        this.notify('info', patch.pinned ? tr('已置顶项目「{0}」', saved.name) : tr('已取消置顶「{0}」', saved.name));
      } else {
        this.notify('success', tr('已更新项目「{0}」', saved.name));
      }
      return saved;
    });
  }

  async delete(id: string): Promise<boolean> {
    if (!isSafeWikiId(id)) return false;
    this.deletedIds.add(id);
    this.abortTask(id);
    this.abortChat(id, true);
    const prevBundle = this.bundles.get(id);
    this.bundles.delete(id);
    this.hydratedRawLru.delete(id);
    this.detailCache.delete(id);
    this.impactReports.delete(id);
    this.recentFactChanges.delete(id);
    if (this.activeWiki?.id === id || this.pendingOpenId === id) {
      this.openSeq += 1;
      if (this.pendingOpenId === id) this.pendingOpenId = null;
    }
    return this.enqueue(id, async () => {
      try {
        const existing = await loadWiki(id);
        if (!existing) {
          this.deletedIds.delete(id);
          if (prevBundle) {
            this.bundles.set(id, prevBundle);
            if (prevBundle.rawIndex) this.touchHydratedRawIndex(id);
          }
          return false;
        }
        await this.enqueueChat(id, () => this.removeWikiFn(id));
        this.bundles.delete(id);
        this.hydratedRawLru.delete(id);
        this.detailCache.delete(id);
        if (this.activeWiki?.id === id) this.activeWiki = null;
        this.wikis = (await listWikis()).filter((w) => !this.deletedIds.has(w.id));
        for (const listener of [...this.wikiDeletedListeners]) {
          try {
            await listener(id, existing.name);
          } catch (cbErr) {
            console.warn('[wiki] onWikiDeleted callback failed:', cbErr);
          }
        }
        this.emit('wiki-deleted', { wikiId: id, wikiName: existing.name });
        this.notify('success', tr('已删除项目「{0}」', existing.name));
        this.changed();
        return true;
      } catch (err) {
        this.deletedIds.delete(id);
        if (prevBundle) this.bundles.set(id, prevBundle);
        this.wikis = (await listWikis().catch(() => this.wikis)).filter((w) => !this.deletedIds.has(w.id));
        this.changed();
        throw err;
      }
    });
  }

  async updatePage(id: string, slug: WikiPageSlug, markdown: string): Promise<WikiDetail | null> {
    return this.enqueue(id, async () => {
      if (this.deletedIds.has(id)) return null;
      const wiki = await loadWiki(id);
      if (!wiki || this.deletedIds.has(id)) return null;
      const page = wiki.pages.find((p) => p.slug === slug);
      if (!page) return null;
      const beforeWiki = cloneWikiForLedgerDiff(wiki);
      if (!isPlaceholderPage(page.markdown) && page.markdown.trim() !== markdown.trim()) {
        await saveWikiPageHistorySnapshot(id, slug, page.markdown, DEFAULT_WIKI_HISTORY_RETENTION, 'manual').catch(
          () => {},
        );
      }
      page.markdown = markdown;
      const saved = await this.commitWithLog(wiki, tr('手动修订页面《{0}》', page.title));
      if (this.deletedIds.has(id)) return null;
      await this.trackFactChangesAndImpact(id, beforeWiki, saved).catch((err) => {
        console.warn('[wiki] change-impact tracking after updatePage failed:', err);
      });
      if (slug === 'stance-and-redlines' && saved.stanceOverLimit) {
        const chars = markdown.trim().length;
        this.notify(
          'warning',
          tr(
            '已保存《{0}》（当前 {1} 字，建议精简至 {2} 字以内以保持答辩缓存高效，已完整保留未截断）',
            page.title,
            chars,
            STANCE_SOFT_LIMIT_CHARS,
          ),
        );
      } else {
        this.notify('success', tr('已保存《{0}》', page.title));
      }
      return saved;
    });
  }

  async listPageSnapshots(id: string, slug: WikiPageSlug): Promise<WikiPageSnapshot[]> {
    if (!isSafeWikiId(id) || this.deletedIds.has(id)) return [];
    return listWikiPageSnapshots(id, slug);
  }

  async readPageSnapshot(
    id: string,
    slug: WikiPageSlug,
    snapshotId: string,
  ): Promise<{ snapshot: WikiPageSnapshot; markdown: string } | null> {
    if (!isSafeWikiId(id) || this.deletedIds.has(id)) return null;
    return readWikiPageSnapshot(id, slug, snapshotId);
  }

  async restorePageSnapshot(id: string, slug: WikiPageSlug, snapshotId: string): Promise<WikiDetail | null> {
    return this.enqueue(id, async () => {
      if (this.deletedIds.has(id)) return null;
      const snap = await readWikiPageSnapshot(id, slug, snapshotId);
      if (!snap || this.deletedIds.has(id)) return null;
      const wiki = await loadWiki(id);
      if (!wiki || this.deletedIds.has(id)) return null;
      const page = wiki.pages.find((p) => p.slug === slug);
      if (!page) return null;
      const beforeWiki = cloneWikiForLedgerDiff(wiki);
      if (!isPlaceholderPage(page.markdown) && page.markdown.trim() !== snap.markdown.trim()) {
        await saveWikiPageHistorySnapshot(
          id,
          slug,
          page.markdown,
          DEFAULT_WIKI_HISTORY_RETENTION,
          'before-restore',
        ).catch(() => {});
      }
      page.markdown = snap.markdown;
      const stamp = snap.snapshot.createdAt.slice(0, 16).replace('T', ' ');
      const logEntry = tr('恢复页面《{0}》至历史快照（{1}）', page.title, stamp);
      const saved = await this.commitWithLog(wiki, logEntry);
      if (this.deletedIds.has(id)) return null;
      await this.trackFactChangesAndImpact(id, beforeWiki, saved).catch((err) => {
        console.warn('[wiki] change-impact tracking after restorePageSnapshot failed:', err);
      });
      this.notify('success', tr('已将《{0}》恢复至历史版本（{1}）', page.title, stamp));
      return saved;
    });
  }

  async ingestFiles(id: string, filePaths: string[], opts?: WikiIngestOptions): Promise<WikiDetail | null> {
    if (filePaths.length === 0) return this.activeWiki;
    const mode = opts?.mode ?? 'auto';
    const force = Boolean(opts?.force);

    return this.enqueue(id, async () => {
      let latestWiki = await loadWiki(id);
      if (!latestWiki) return null;

      let compiledCount = 0;
      let updatedCount = 0;
      let skippedCount = 0;
      let totalConflicts = 0;

      const taskCtrl = new AbortController();
      this.taskControllers.set(id, taskCtrl);
      try {
        for (let i = 0; i < filePaths.length; i++) {
          if (taskCtrl.signal.aborted || this.deletedIds.has(id)) break;
          const fp = filePaths[i];
          const baseName = path.basename(fp);
          // Reload clean state from disk on each iteration so a failed iteration never leaks mutations to the next file.
          const wiki = await loadWiki(id);
          if (!wiki) break;
          latestWiki = wiki;
          this.setBusy({
            wikiId: id,
            kind: 'ingest',
            label: tr('正在解析资料（{0}/{1}）：{2}', i + 1, filePaths.length, baseName),
            startedAt: Date.now(),
            current: i + 1,
            total: filePaths.length,
            itemName: baseName,
          });
          let writtenRawPath: string | null = null;
          try {
            const parsed = await readBriefFile(fp);
            const contentHash = sha256Hex(parsed.text.trim());
            const sourcePathHash = sha256Hex(path.resolve(fp).toLowerCase());

            // Match existing doc source by normalized path hash first, then case-insensitive file name.
            const normalizedName = parsed.name.trim().toLowerCase();
            const existingIdx = wiki.rawSources.findIndex(
              (r) =>
                r.kind === 'doc' &&
                ((r.sourcePathHash && r.sourcePathHash === sourcePathHash) ||
                  r.name.trim().toLowerCase() === normalizedName),
            );
            const existingSource = existingIdx >= 0 ? wiki.rawSources[existingIdx] : undefined;

            let prevRawText: string | undefined;
            if (existingSource && mode !== 'duplicate') {
              let prevHash = existingSource.contentHash;
              if (!prevHash && existingSource.relPath) {
                prevRawText = await readWikiRawFile(id, existingSource.relPath).catch(() => '');
                if (prevRawText) prevHash = sha256Hex(prevRawText.trim());
              }
              if (mode === 'auto' && !force && prevHash && prevHash === contentHash) {
                skippedCount += 1;
                this.notify('info', tr('《{0}》内容未变化，已跳过重复编译', parsed.name));
                continue;
              }
            }

            const isInPlaceUpdate = Boolean(existingSource && mode !== 'duplicate');
            const beforeWiki = cloneWikiForLedgerDiff(wiki);
            let previousContext: string | undefined;
            if (isInPlaceUpdate && existingSource) {
              if (prevRawText === undefined && existingSource.relPath) {
                prevRawText = await readWikiRawFile(id, existingSource.relPath).catch(() => '');
              }
              previousContext = buildVersionDiffContext(existingSource, prevRawText ?? '', parsed.text);
            }

            this.setBusy({
              wikiId: id,
              kind: 'ingest',
              label: tr('正在编译资料（{0}/{1}）：{2}', i + 1, filePaths.length, baseName),
              startedAt: Date.now(),
              current: i + 1,
              total: filePaths.length,
              itemName: baseName,
            });
            const result = await compileSourceIntoWiki(wiki, parsed.name, parsed.text, this.llmCaller, {
              signal: taskCtrl.signal,
              ...(previousContext ? { previousContext } : {}),
            });
            writtenRawPath = await writeWikiRawFile(id, 'docs', parsed.name, parsed.text);
            const now = new Date().toISOString();

            if (isInPlaceUpdate && existingSource) {
              const prevRelPath = existingSource.relPath;
              const prevChars = existingSource.chars;
              const nextVersion = (existingSource.version ?? 1) + 1;
              const updatedEntry: WikiRawSource = {
                ...existingSource,
                name: parsed.name,
                relPath: writtenRawPath,
                chars: parsed.chars,
                summary: result.summary,
                compiledAt: now,
                updatedAt: now,
                factCount: result.factCount,
                contentHash,
                sourcePathHash,
                version: nextVersion,
              };
              wiki.rawSources.splice(existingIdx, 1);
              wiki.rawSources.unshift(updatedEntry);
              const conflictPart = result.newConflicts.length
                ? tr('，检出 {0} 处口径冲突', result.newConflicts.length)
                : '';
              const logMsg = tr(
                '更新文档《{0}》至 v{1}（{2} → {3} 字）：{4}{5}',
                parsed.name,
                nextVersion,
                prevChars,
                parsed.chars,
                result.summary,
                conflictPart,
              );
              latestWiki = await this.commitWithLog(wiki, logMsg);
              if (prevRelPath && prevRelPath !== writtenRawPath) {
                await removeWikiRawFile(id, prevRelPath);
              }
              updatedCount += 1;
              compiledCount += 1;
            } else {
              const rawEntry: WikiRawSource = {
                id: newItemId('raw'),
                kind: 'doc',
                name: parsed.name,
                relPath: writtenRawPath,
                chars: parsed.chars,
                summary: result.summary,
                addedAt: now,
                compiledAt: now,
                updatedAt: now,
                factCount: result.factCount,
                contentHash,
                sourcePathHash,
                version: 1,
              };
              wiki.rawSources.unshift(rawEntry);
              latestWiki = await this.commitWithLog(
                wiki,
                tr('导入文档《{0}》（{1} 字）：{2}{3}', parsed.name, parsed.chars, result.summary, result.newConflicts.length ? tr('，检出 {0} 处口径冲突', result.newConflicts.length) : ''),
              );
              compiledCount += 1;
            }

            if (latestWiki) {
              await this.trackFactChangesAndImpact(id, beforeWiki, latestWiki).catch((err) => {
                console.warn('[wiki] change-impact tracking after ingestFiles failed:', err);
              });
            }

            totalConflicts += result.newConflicts.length;
            if (result.warnings?.length) {
              this.notify('warning', result.warnings[0]);
            }
          } catch (err) {
            if (writtenRawPath) {
              await removeWikiRawFile(id, writtenRawPath);
            }
            if (taskCtrl.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
              break;
            }
            this.notify('error', tr('编译《{0}》失败：{1}', baseName, errorMessage(err)));
          }
        }
      } finally {
        if (this.taskControllers.get(id) === taskCtrl) {
          this.taskControllers.delete(id);
        }
        this.clearBusy(id);
      }

      if (compiledCount > 0) {
        const conflictHint = totalConflicts > 0 ? tr('，发现 {0} 处口径冲突待确认', totalConflicts) : '';
        if (updatedCount > 0 && updatedCount === compiledCount && skippedCount === 0) {
          this.notify('success', tr('已完成 {0} 份资料版本更新入库{1}', updatedCount, conflictHint));
        } else {
          this.notify('success', tr('已完成 {0} 份资料编译入库{1}', compiledCount, conflictHint));
        }
      }
      return latestWiki;
    });
  }

  /**
   * Ingest already-parsed brief text items (e.g. from StudioProject.brief.files backflow)
   * without re-reading external disk paths. Deduplicates by `contentHash`, `sourcePathHash`,
   * or case-insensitive document name.
   */
  async ingestBriefTexts(
    id: string,
    items: Array<{ name: string; text: string; sourcePathHash?: string }>,
    opts?: WikiIngestOptions,
  ): Promise<{
    wiki: WikiDetail | null;
    ingestedNames: string[];
    updatedNames: string[];
    skippedNames: string[];
    conflictCount: number;
    warnings: string[];
  }> {
    const validItems = items
      .map((it) => ({
        name: String(it?.name || '').trim(),
        text: String(it?.text || '').trim(),
        ...(it?.sourcePathHash ? { sourcePathHash: it.sourcePathHash } : {}),
      }))
      .filter((it) => Boolean(it.name && it.text));

    if (validItems.length === 0 || !isSafeWikiId(id) || this.deletedIds.has(id)) {
      return {
        wiki: this.activeWiki?.id === id ? this.activeWiki : null,
        ingestedNames: [],
        updatedNames: [],
        skippedNames: [],
        conflictCount: 0,
        warnings: [],
      };
    }

    const mode = opts?.mode ?? 'auto';
    const force = Boolean(opts?.force);

    return this.enqueue(id, async () => {
      let latestWiki = await loadWiki(id);
      if (!latestWiki) {
        return {
          wiki: null,
          ingestedNames: [],
          updatedNames: [],
          skippedNames: [],
          conflictCount: 0,
          warnings: [],
        };
      }

      const ingestedNames: string[] = [];
      const updatedNames: string[] = [];
      const skippedNames: string[] = [];
      const warnings: string[] = [];
      let conflictCount = 0;

      const taskCtrl = new AbortController();
      this.taskControllers.set(id, taskCtrl);
      try {
        for (let i = 0; i < validItems.length; i++) {
          if (taskCtrl.signal.aborted || this.deletedIds.has(id)) break;
          const item = validItems[i];
          const wiki = await loadWiki(id);
          if (!wiki) break;
          latestWiki = wiki;

          const contentHash = sha256Hex(item.text);
          const normalizedName = item.name.toLowerCase();

          // 1. Check exact content hash across all existing doc sources (catches renamed duplicates too).
          if (mode === 'auto' && !force) {
            let exactHashMatch = wiki.rawSources.some(
              (r) => r.kind === 'doc' && r.contentHash && r.contentHash === contentHash,
            );
            if (!exactHashMatch) {
              const nameMatch = wiki.rawSources.find(
                (r) =>
                  r.kind === 'doc' &&
                  ((item.sourcePathHash && r.sourcePathHash === item.sourcePathHash) ||
                    r.name.trim().toLowerCase() === normalizedName),
              );
              if (nameMatch && !nameMatch.contentHash && nameMatch.relPath) {
                const prevText = await readWikiRawFile(id, nameMatch.relPath).catch(() => '');
                if (prevText && sha256Hex(prevText.trim()) === contentHash) {
                  exactHashMatch = true;
                }
              }
            }
            if (exactHashMatch) {
              skippedNames.push(item.name);
              continue;
            }
          }

          const existingIdx = wiki.rawSources.findIndex(
            (r) =>
              r.kind === 'doc' &&
              ((item.sourcePathHash && r.sourcePathHash === item.sourcePathHash) ||
                r.name.trim().toLowerCase() === normalizedName),
          );
          const existingSource = existingIdx >= 0 ? wiki.rawSources[existingIdx] : undefined;
          const isInPlaceUpdate = Boolean(existingSource && mode !== 'duplicate');
          const beforeWiki = cloneWikiForLedgerDiff(wiki);

          let previousContext: string | undefined;
          if (isInPlaceUpdate && existingSource) {
            const prevRawText = existingSource.relPath
              ? await readWikiRawFile(id, existingSource.relPath).catch(() => '')
              : '';
            previousContext = buildVersionDiffContext(existingSource, prevRawText, item.text);
          }

          this.setBusy({
            wikiId: id,
            kind: 'ingest',
            label: tr('正在回流资料（{0}/{1}）：{2}', i + 1, validItems.length, item.name),
            startedAt: Date.now(),
            current: i + 1,
            total: validItems.length,
            itemName: item.name,
          });

          let writtenRawPath: string | null = null;
          try {
            const result = await compileSourceIntoWiki(wiki, item.name, item.text, this.llmCaller, {
              signal: taskCtrl.signal,
              ...(previousContext ? { previousContext } : {}),
            });
            writtenRawPath = await writeWikiRawFile(id, 'docs', item.name, item.text);
            const now = new Date().toISOString();

            if (isInPlaceUpdate && existingSource) {
              const prevRelPath = existingSource.relPath;
              const prevChars = existingSource.chars;
              const nextVersion = (existingSource.version ?? 1) + 1;
              const updatedEntry: WikiRawSource = {
                ...existingSource,
                name: item.name,
                relPath: writtenRawPath,
                chars: item.text.length,
                summary: result.summary,
                compiledAt: now,
                updatedAt: now,
                factCount: result.factCount,
                contentHash,
                ...(item.sourcePathHash ? { sourcePathHash: item.sourcePathHash } : {}),
                version: nextVersion,
              };
              wiki.rawSources.splice(existingIdx, 1);
              wiki.rawSources.unshift(updatedEntry);
              const conflictPart = result.newConflicts.length
                ? tr('，检出 {0} 处口径冲突', result.newConflicts.length)
                : '';
              latestWiki = await this.commitWithLog(
                wiki,
                tr(
                  '更新文档《{0}》至 v{1}（{2} → {3} 字）：{4}{5}',
                  item.name,
                  nextVersion,
                  prevChars,
                  item.text.length,
                  result.summary,
                  conflictPart,
                ),
              );
              if (prevRelPath && prevRelPath !== writtenRawPath) {
                await removeWikiRawFile(id, prevRelPath);
              }
              updatedNames.push(item.name);
              ingestedNames.push(item.name);
            } else {
              const rawEntry: WikiRawSource = {
                id: newItemId('raw'),
                kind: 'doc',
                name: item.name,
                relPath: writtenRawPath,
                chars: item.text.length,
                summary: result.summary,
                addedAt: now,
                compiledAt: now,
                updatedAt: now,
                factCount: result.factCount,
                contentHash,
                ...(item.sourcePathHash ? { sourcePathHash: item.sourcePathHash } : {}),
                version: 1,
              };
              wiki.rawSources.unshift(rawEntry);
              latestWiki = await this.commitWithLog(
                wiki,
                tr(
                  '从方案回流资料《{0}》（{1} 字）：{2}{3}',
                  item.name,
                  item.text.length,
                  result.summary,
                  result.newConflicts.length ? tr('，检出 {0} 处口径冲突', result.newConflicts.length) : '',
                ),
              );
              ingestedNames.push(item.name);
            }

            if (latestWiki) {
              await this.trackFactChangesAndImpact(id, beforeWiki, latestWiki).catch((err) => {
                console.warn('[wiki] change-impact tracking after ingestBriefTexts failed:', err);
              });
            }

            conflictCount += result.newConflicts.length;
            if (result.warnings?.length) {
              warnings.push(...result.warnings);
            }
          } catch (err) {
            if (writtenRawPath) {
              await removeWikiRawFile(id, writtenRawPath);
            }
            if (taskCtrl.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
              break;
            }
            const errMsg = tr('编译《{0}》失败：{1}', item.name, errorMessage(err));
            warnings.push(errMsg);
            this.notify('error', errMsg);
          }
        }
      } finally {
        if (this.taskControllers.get(id) === taskCtrl) {
          this.taskControllers.delete(id);
        }
        this.clearBusy(id);
      }

      if (ingestedNames.length > 0) {
        const conflictHint = conflictCount > 0 ? tr('，发现 {0} 处口径冲突待确认', conflictCount) : '';
        this.notify('success', tr('已完成 {0} 份参考资料回流至项目知识库{1}', ingestedNames.length, conflictHint));
      }

      return {
        wiki: latestWiki,
        ingestedNames,
        updatedNames,
        skippedNames,
        conflictCount,
        warnings,
      };
    });
  }

  async ingestNote(id: string, title: string, text: string): Promise<WikiDetail | null> {
    const cleanText = text.trim();
    if (!cleanText) return this.activeWiki;
    const noteTitle = title.trim() || tr('口述补充 {0}', new Date().toLocaleDateString(uiLocale()));

    return this.enqueue(id, async () => {
      const wiki = await loadWiki(id);
      if (!wiki) return null;
      this.setBusy({
        wikiId: id,
        kind: 'note',
        label: tr('正在编译笔记「{0}」…', noteTitle),
        startedAt: Date.now(),
        current: 1,
        total: 1,
        itemName: noteTitle,
      });
      const taskCtrl = new AbortController();
      this.taskControllers.set(id, taskCtrl);
      const beforeWiki = cloneWikiForLedgerDiff(wiki);
      let writtenRawPath: string | null = null;
      try {
        const result = await compileSourceIntoWiki(wiki, noteTitle, cleanText, this.llmCaller, {
          signal: taskCtrl.signal,
        });
        writtenRawPath = await writeWikiRawFile(id, 'notes', noteTitle, cleanText);
        const now = new Date().toISOString();
        wiki.rawSources.unshift({
          id: newItemId('raw'),
          kind: 'note',
          name: noteTitle,
          relPath: writtenRawPath,
          chars: cleanText.length,
          summary: result.summary,
          addedAt: now,
          compiledAt: now,
          factCount: result.factCount,
        });
        const saved = await this.commitWithLog(
          wiki,
          tr('录入笔记《{0}》：{1}{2}', noteTitle, result.summary, result.newConflicts.length ? tr('，检出 {0} 处冲突', result.newConflicts.length) : ''),
        );
        await this.trackFactChangesAndImpact(id, beforeWiki, saved).catch((err) => {
          console.warn('[wiki] change-impact tracking after ingestNote failed:', err);
        });
        if (result.warnings?.length) {
          this.notify('warning', result.warnings[0]);
        }
        const conflictHint =
          result.newConflicts.length > 0 ? tr('（检出 {0} 处口径冲突）', result.newConflicts.length) : '';
        this.notify('success', `${result.summary}${conflictHint}`);
        return saved;
      } catch (err) {
        if (writtenRawPath) {
          await removeWikiRawFile(id, writtenRawPath);
        }
        if (!(taskCtrl.signal.aborted || (err instanceof Error && err.name === 'AbortError'))) {
          this.notify('error', tr('整理失败：{0}', errorMessage(err)));
        }
        throw err;
      } finally {
        if (this.taskControllers.get(id) === taskCtrl) {
          this.taskControllers.delete(id);
        }
        this.clearBusy(id);
      }
    });
  }

  async countSourceCitations(id: string, sourceId: string): Promise<WikiSourceCitationCount> {
    if (!isSafeWikiId(id) || this.deletedIds.has(id)) {
      return {
        sourceId,
        sourceName: '',
        totalCitations: 0,
        removableLines: 0,
        sharedLines: 0,
        conflictCount: 0,
        byPage: [],
      };
    }
    const wiki = await loadWikiForIndex(id);
    if (!wiki) {
      return {
        sourceId,
        sourceName: '',
        totalCitations: 0,
        removableLines: 0,
        sharedLines: 0,
        conflictCount: 0,
        byPage: [],
      };
    }
    return countSourceCitationsInWiki(wiki, sourceId);
  }

  async deleteRawSourceDetailed(
    id: string,
    sourceId: string,
    opts?: WikiDeleteSourceOptions,
  ): Promise<WikiDeleteSourceDetailedResult> {
    return this.enqueue(id, async () => {
      const wiki = await loadWiki(id);
      if (!wiki) {
        return {
          wiki: null,
          removedFactLines: 0,
          updatedCitationLines: 0,
          removedConflicts: 0,
          affectedSlugs: [],
        };
      }
      const target = wiki.rawSources.find((r) => r.id === sourceId);
      if (!target) {
        return {
          wiki,
          removedFactLines: 0,
          updatedCitationLines: 0,
          removedConflicts: 0,
          affectedSlugs: [],
        };
      }

      wiki.rawSources = wiki.rawSources.filter((r) => r.id !== sourceId);
      let removedFactLines = 0;
      let updatedCitationLines = 0;
      let removedConflicts = 0;
      const affectedSlugs: WikiPageSlug[] = [];

      if (opts?.purgeFacts) {
        const targetBase = normalizeSourceCitationBase(target.name);
        for (const page of wiki.pages) {
          const purged = purgeSourceCitationsFromMarkdown(page.markdown, target.name, page.title);
          if (purged.removedLines > 0 || purged.updatedLines > 0) {
            await saveWikiPageHistorySnapshot(
              id,
              page.slug,
              page.markdown,
              DEFAULT_WIKI_HISTORY_RETENTION,
              `purge:${target.name.slice(0, 36)}`,
            ).catch(() => {});
            page.markdown = purged.markdown;
            removedFactLines += purged.removedLines;
            updatedCitationLines += purged.updatedLines;
            affectedSlugs.push(page.slug);
          }
        }
        if (targetBase) {
          const beforeConflicts = wiki.conflicts.length;
          wiki.conflicts = wiki.conflicts.filter(
            (c) => normalizeSourceCitationBase(c.incomingSource) !== targetBase,
          );
          removedConflicts = beforeConflicts - wiki.conflicts.length;
        }
      }

      const logEntry =
        opts?.purgeFacts && (removedFactLines > 0 || updatedCitationLines > 0 || removedConflicts > 0)
          ? tr(
              '移除原始资料《{0}》并连带清理：删除 {1} 条独占事实、精简 {2} 条多源引用、关闭 {3} 处关联冲突',
              target.name,
              removedFactLines,
              updatedCitationLines,
              removedConflicts,
            )
          : tr('移除原始资料记录《{0}》', target.name);

      const saved = await this.commitWithLog(wiki, logEntry);
      if (target.relPath) {
        await removeWikiRawFile(id, target.relPath);
      }
      return {
        wiki: saved,
        removedFactLines,
        updatedCitationLines,
        removedConflicts,
        affectedSlugs,
      };
    });
  }

  async deleteRawSource(
    id: string,
    sourceId: string,
    opts?: WikiDeleteSourceOptions,
  ): Promise<WikiDetail | null> {
    const res = await this.deleteRawSourceDetailed(id, sourceId, opts);
    return res.wiki;
  }

  async readRawSource(id: string, sourceId: string): Promise<{ name: string; content: string } | null> {
    const wiki = await loadWiki(id);
    if (!wiki) return null;
    const target = wiki.rawSources.find((r) => r.id === sourceId);
    if (!target) return null;
    const content = await readWikiRawFile(id, target.relPath).catch(() => '');
    return { name: target.name, content };
  }

  async captureQa(
    id: string,
    drafts: WikiQaCaptureDraft[],
    sessionArchive?: { title: string; markdown: string },
  ): Promise<{
    created: number;
    merged: number;
    appliedDraftIds: string[];
    appliedDraftIndices: number[];
    skippedCount: number;
    wiki: WikiDetail | null;
  }> {
    if (drafts.length === 0) {
      return {
        created: 0,
        merged: 0,
        appliedDraftIds: [],
        appliedDraftIndices: [],
        skippedCount: 0,
        wiki: this.activeWiki,
      };
    }
    return this.enqueue(id, async () => {
      const wiki = await loadWiki(id);
      if (!wiki) {
        return {
          created: 0,
          merged: 0,
          appliedDraftIds: [],
          appliedDraftIndices: [],
          skippedCount: drafts.length,
          wiki: null,
        };
      }
      this.setBusy({
        wikiId: id,
        kind: 'qa-capture',
        label: tr('正在去重归档 {0} 条答辩真题…', drafts.length),
        startedAt: Date.now(),
      });
      const taskCtrl = new AbortController();
      this.taskControllers.set(id, taskCtrl);
      let writtenRawPath: string | null = null;
      try {
        const res = await captureQaDraftsIntoWiki(wiki, drafts, this.llmCaller, {
          signal: taskCtrl.signal,
        });
        const now = new Date().toISOString();
        if (sessionArchive && sessionArchive.markdown.trim()) {
          writtenRawPath = await writeWikiRawFile(
            id,
            'sessions',
            sessionArchive.title || tr('答辩实录'),
            sessionArchive.markdown,
          );
          wiki.rawSources.unshift({
            id: newItemId('raw'),
            kind: 'session',
            name: sessionArchive.title || tr('现场答辩实录'),
            relPath: writtenRawPath,
            chars: sessionArchive.markdown.length,
            summary: tr('归档答辩实录 · 新增 {0} 条、合并 {1} 条真题', res.created, res.merged),
            addedAt: now,
            compiledAt: now,
            qaCount: res.created + res.merged,
          });
        }
        const parts: string[] = [];
        if (res.created > 0) parts.push(tr('新增 {0} 条', res.created));
        if (res.merged > 0) parts.push(tr('合并相似问法 {0} 条', res.merged));
        const saved = await this.commitWithLog(wiki, tr('沉淀答辩真题：{0}', parts.join(tr('，')) || tr('无新增')));
        if (res.skippedCount > 0) {
          this.notify(
            'warning',
            tr('已部分存入「{0}」真题库（{1}），另有 {2} 条未归档', saved.name, parts.join(tr('，')) || tr('无新增'), res.skippedCount),
          );
        } else {
          this.notify('success', tr('已存入「{0}」真题库（{1}）', saved.name, parts.join(tr('，'))));
        }
        return {
          created: res.created,
          merged: res.merged,
          appliedDraftIds: res.appliedDraftIds,
          appliedDraftIndices: res.appliedDraftIndices,
          skippedCount: res.skippedCount,
          wiki: saved,
        };
      } catch (err) {
        if (writtenRawPath) {
          await removeWikiRawFile(id, writtenRawPath);
        }
        if (!(taskCtrl.signal.aborted || (err instanceof Error && err.name === 'AbortError'))) {
          this.notify('error', tr('答辩真题入库失败：{0}', errorMessage(err)));
        }
        throw err;
      } finally {
        if (this.taskControllers.get(id) === taskCtrl) {
          this.taskControllers.delete(id);
        }
        this.clearBusy(id);
      }
    });
  }

  /**
   * Commit user-approved Meeting Memory candidates (facts + questions + session transcript archive)
   * into the target project's Wiki knowledge base.
   */
  async commitMeetingMemories(
    id: string,
    input: CommitMeetingMemoriesInput,
  ): Promise<{
    factCount: number;
    qaCreated: number;
    qaMerged: number;
    conflictCount: number;
    appliedFactIds: string[];
    skippedFactCount: number;
    appliedQaIds: string[];
    appliedDraftIndices: number[];
    skippedQaCount: number;
    wiki: WikiDetail | null;
  }> {
    if (input.facts.length === 0 && input.questions.length === 0) {
      return {
        factCount: 0,
        qaCreated: 0,
        qaMerged: 0,
        conflictCount: 0,
        appliedFactIds: [],
        skippedFactCount: 0,
        appliedQaIds: [],
        appliedDraftIndices: [],
        skippedQaCount: 0,
        wiki: this.activeWiki,
      };
    }
    return this.enqueue(id, async () => {
      const wiki = await loadWiki(id);
      if (!wiki) {
        return {
          factCount: 0,
          qaCreated: 0,
          qaMerged: 0,
          conflictCount: 0,
          appliedFactIds: [],
          skippedFactCount: input.facts.length,
          appliedQaIds: [],
          appliedDraftIndices: [],
          skippedQaCount: input.questions.length,
          wiki: null,
        };
      }

      const sourceLabel = tr('会议记录 {0} {1}', input.meetingDate, input.meetingTitle).trim();
      const totalItems = input.facts.length + input.questions.length;
      this.setBusy({
        wikiId: id,
        kind: 'ingest',
        label: tr('正在将 {0} 条会议记忆写入「{1}」…', totalItems, wiki.name),
        startedAt: Date.now(),
      });

      const taskCtrl = new AbortController();
      this.taskControllers.set(id, taskCtrl);
      const beforeWiki = cloneWikiForLedgerDiff(wiki);
      let writtenRawPath: string | null = null;
      let replacedRawPath: string | null = null;
      try {
        let factCount = 0;
        let conflictCount = 0;
        let appliedFactIds: string[] = [];
        let skippedFactCount = 0;
        let qaCreated = 0;
        let qaMerged = 0;
        let appliedQaIds: string[] = [];
        let appliedDraftIndices: number[] = [];
        let skippedQaCount = 0;

        // 1. Compile approved fact candidates into the 4 structured Markdown pages
        if (input.facts.length > 0) {
          const res = await commitMeetingFactsIntoWiki(wiki, sourceLabel, input.facts, this.llmCaller, {
            signal: taskCtrl.signal,
          });
          factCount = res.factCount;
          appliedFactIds = res.appliedFactIds;
          skippedFactCount = res.skippedCount;
          conflictCount = res.newConflicts.length;
        }

        // 2. Deduplicate & merge approved question candidates into qa-bank.md
        if (input.questions.length > 0) {
          const drafts: WikiQaCaptureDraft[] = input.questions.map((q) => ({
            sourceId: q.id,
            badge: q.tag === 'gap' ? tr('待补方案') : q.badge || (q.tag === 'objection' ? tr('异议防守') : tr('高频追问')),
            question: q.question,
            lead: q.lead,
            items: q.items,
            note: q.note,
            deckName: sourceLabel,
          }));
          const qaRes = await captureQaDraftsIntoWiki(wiki, drafts, this.llmCaller, {
            signal: taskCtrl.signal,
          });
          qaCreated = qaRes.created;
          qaMerged = qaRes.merged;
          appliedQaIds = qaRes.appliedDraftIds;
          appliedDraftIndices = qaRes.appliedDraftIndices;
          skippedQaCount = qaRes.skippedCount;
        }

        const totalApplied = appliedFactIds.length + appliedQaIds.length + conflictCount;

        // 3. Archive into raw/sessions/ (idempotent per meetingId):
        //    - If caller explicitly provided `sessionArchiveMarkdown`, archive that full markdown.
        //    - Otherwise archive ONLY the approved & applied memory items (never unchecked transcript!).
        const now = new Date().toISOString();
        const archiveId = `mtg-${input.meetingId}`;
        const existingIdx = wiki.rawSources.findIndex((r) => r.id === archiveId);
        let archiveMarkdown = input.sessionArchiveMarkdown?.trim() || '';
        if (!archiveMarkdown && (appliedFactIds.length > 0 || appliedQaIds.length > 0)) {
          const appliedFactSet = new Set(appliedFactIds);
          const appliedQaSet = new Set(appliedQaIds);
          const batchLines: string[] = [];
          const appliedFacts = input.facts.filter((f) => appliedFactSet.has(f.id));
          const appliedQuestions = input.questions.filter((q) => appliedQaSet.has(q.id));
          if (appliedFacts.length > 0) {
            batchLines.push(tr('### 已确认事实要点'));
            for (const f of appliedFacts) {
              const ts = typeof f.quoteStartMs === 'number' ? `（${formatMeetingTimestamp(f.quoteStartMs)}）` : '';
              batchLines.push(`- **${f.title}**${ts}：${f.content}`);
            }
          }
          if (appliedQuestions.length > 0) {
            if (batchLines.length > 0) batchLines.push('');
            batchLines.push(tr('### 已确认追问与答辩要点'));
            for (const q of appliedQuestions) {
              batchLines.push(`- **${q.question}**${q.lead ? `：${q.lead}` : ''}`);
              for (const item of q.items) {
                if (item.trim()) batchLines.push(`  - ${item.trim()}`);
              }
            }
          }
          const batchBlock = batchLines.join('\n').trim();
          let priorContent = '';
          if (existingIdx >= 0 && wiki.rawSources[existingIdx].relPath) {
            try {
              priorContent = await readWikiRawFile(id, wiki.rawSources[existingIdx].relPath);
            } catch (readErr) {
              throw new Error(
                tr('读取已有会议归档文件失败（已中止本次入库以保护历史记录，请检查文件状态后重试）：{0}', errorMessage(readErr)),
              );
            }
          }
          if (priorContent.trim()) {
            archiveMarkdown = `${priorContent.trimEnd()}\n\n${batchBlock}\n`;
          } else {
            archiveMarkdown = (tr('# {0}\n\n- 会议日期：{1}\n- 归档范围：仅已勾选确认的会议记忆\n\n{2}', input.meetingTitle, input.meetingDate, batchBlock) + '\n');
          }
        }

        if (archiveMarkdown && (totalApplied > 0 || Boolean(input.sessionArchiveMarkdown?.trim()))) {
          replacedRawPath = existingIdx >= 0 ? wiki.rawSources[existingIdx].relPath : null;
          writtenRawPath = await writeWikiRawFile(id, 'sessions', sourceLabel, archiveMarkdown);
          const summaryBits: string[] = [];
          if (factCount > 0) summaryBits.push(tr('沉淀 {0} 条事实', factCount));
          if (qaCreated + qaMerged > 0) summaryBits.push(tr('归档 {0} 条问题', qaCreated + qaMerged));
          const rawEntry: WikiRawSource = {
            id: archiveId,
            kind: 'session',
            name: sourceLabel,
            relPath: writtenRawPath,
            chars: archiveMarkdown.length,
            summary: summaryBits.join(' · ') || tr('会议记忆归档'),
            addedAt: existingIdx >= 0 ? wiki.rawSources[existingIdx].addedAt : now,
            compiledAt: now,
            factCount: (existingIdx >= 0 ? wiki.rawSources[existingIdx].factCount ?? 0 : 0) + factCount,
            qaCount: (existingIdx >= 0 ? wiki.rawSources[existingIdx].qaCount ?? 0 : 0) + qaCreated + qaMerged,
          };
          if (existingIdx >= 0) {
            wiki.rawSources.splice(existingIdx, 1);
          }
          wiki.rawSources.unshift(rawEntry);
        }

        const logParts: string[] = [];
        if (factCount > 0) logParts.push(tr('入库 {0} 条事实记忆', factCount));
        if (qaCreated > 0) logParts.push(tr('新增 {0} 条问题', qaCreated));
        if (qaMerged > 0) logParts.push(tr('合并 {0} 条相似问题', qaMerged));
        if (conflictCount > 0) logParts.push(tr('检出 {0} 处口径冲突', conflictCount));
        if (skippedFactCount > 0) logParts.push(tr('{0} 条事实未写入', skippedFactCount));
        if (skippedQaCount > 0) logParts.push(tr('{0} 条问题未归档', skippedQaCount));

        let saved: WikiDetail = wiki;
        if (totalApplied > 0 || Boolean(writtenRawPath)) {
          saved = await this.commitWithLog(
            wiki,
            tr('会议记忆入库《{0}》：{1}', input.meetingTitle, logParts.join(tr('，')) || tr('已归档')),
          );
          if (replacedRawPath && replacedRawPath !== writtenRawPath) {
            await removeWikiRawFile(id, replacedRawPath);
          }
          if (factCount > 0) {
            await this.trackFactChangesAndImpact(id, beforeWiki, saved).catch((err) => {
              console.warn('[wiki] change-impact tracking after commitMeetingMemories failed:', err);
            });
          }
        }
        if (skippedFactCount === 0 && skippedQaCount === 0 && totalApplied > 0) {
          this.notify('success', tr('已存入「{0}」知识库（{1}）', saved.name, logParts.join(tr('，'))));
        }
        return {
          factCount,
          qaCreated,
          qaMerged,
          conflictCount,
          appliedFactIds,
          skippedFactCount,
          appliedQaIds,
          appliedDraftIndices,
          skippedQaCount,
          wiki: saved,
        };
      } catch (err) {
        if (writtenRawPath) {
          await removeWikiRawFile(id, writtenRawPath);
        }
        if (!(taskCtrl.signal.aborted || (err instanceof Error && err.name === 'AbortError'))) {
          this.notify('error', tr('会议记忆入库失败：{0}', errorMessage(err)));
        }
        throw err;
      } finally {
        if (this.taskControllers.get(id) === taskCtrl) {
          this.taskControllers.delete(id);
        }
        this.clearBusy(id);
      }
    });
  }

  async upsertQaItem(
    id: string,
    payload: {
      id?: string;
      badge?: string;
      question: string;
      variants?: string[];
      lead: string;
      items: string[];
      note?: string;
      deckName?: string;
    },
  ): Promise<WikiDetail | null> {
    return this.enqueue(id, async () => {
      const wiki = await loadWiki(id);
      if (!wiki) return null;
      const now = new Date().toISOString();
      const cleanQuestion = payload.question.trim();
      const cleanLead = payload.lead.trim();
      const cleanItems = payload.items.map((x) => x.trim()).filter(Boolean).slice(0, 4);
      if (!cleanQuestion) return wiki;

      let logEntry = '';
      const existing = payload.id ? wiki.qaItems.find((q) => q.id === payload.id) : undefined;
      if (existing) {
        existing.badge = (payload.badge ?? existing.badge).trim().slice(0, 28) || tr('答辩真题');
        existing.question = cleanQuestion;
        if (payload.variants) {
          existing.variants = payload.variants.map((v) => v.trim()).filter(Boolean).slice(0, 6);
        }
        existing.lead = cleanLead;
        existing.items = cleanItems;
        existing.note = payload.note?.trim() || undefined;
        existing.updatedAt = now;
        logEntry = tr('编辑真题《{0}》', cleanQuestion.slice(0, 24));
      } else {
        const created: WikiQaItem = {
          id: newItemId('qa'),
          badge: (payload.badge || tr('答辩真题')).trim().slice(0, 28),
          question: cleanQuestion,
          variants: (payload.variants ?? []).map((v) => v.trim()).filter(Boolean).slice(0, 6),
          lead: cleanLead,
          items: cleanItems,
          ...(payload.note?.trim() ? { note: payload.note.trim() } : {}),
          ...(payload.deckName ? { deckName: payload.deckName } : {}),
          hits: 0,
          createdAt: now,
          updatedAt: now,
        };
        wiki.qaItems.unshift(created);
        logEntry = tr('手动录入真题《{0}》', cleanQuestion.slice(0, 24));
      }
      const saved = await this.commitWithLog(wiki, logEntry);
      this.notify('success', existing ? tr('已更新真题') : tr('已添加到真题库'));
      return saved;
    });
  }

  async deleteQaItem(id: string, qaId: string): Promise<WikiDetail | null> {
    return this.enqueue(id, async () => {
      const wiki = await loadWiki(id);
      if (!wiki) return null;
      const target = wiki.qaItems.find((q) => q.id === qaId);
      if (!target) return wiki;
      wiki.qaItems = wiki.qaItems.filter((q) => q.id !== qaId);
      return this.commitWithLog(wiki, tr('删除真题《{0}》', target.question.slice(0, 24)));
    });
  }

  async resolveConflict(
    id: string,
    conflictId: string,
    choice: 'keep' | 'adopt',
  ): Promise<WikiDetail | null> {
    return this.enqueue(id, async () => {
      const wiki = await loadWiki(id);
      if (!wiki) return null;
      this.setBusy({
        wikiId: id,
        kind: 'conflict',
        label: choice === 'adopt' ? tr('正在按新口径更新知识页…') : tr('正在保留原口径…'),
        startedAt: Date.now(),
      });
      const taskCtrl = new AbortController();
      this.taskControllers.set(id, taskCtrl);
      const beforeWiki = choice === 'adopt' ? cloneWikiForLedgerDiff(wiki) : null;
      try {
        const resolved = await applyConflictResolution(wiki, conflictId, choice, this.llmCaller, {
          signal: taskCtrl.signal,
        });
        if (!resolved) return wiki;
        const saved = await this.commitWithLog(
          wiki,
          choice === 'adopt'
            ? tr('口径冲突「{0}」已采纳新值（{1}）', resolved.topic, resolved.incomingSource)
            : tr('口径冲突「{0}」保留原口径（{1}）', resolved.topic, resolved.existingSource),
        );
        if (choice === 'adopt' && beforeWiki) {
          await this.trackFactChangesAndImpact(id, beforeWiki, saved, resolved).catch((err) => {
            console.warn('[wiki] change-impact tracking after resolveConflict failed:', err);
          });
        }
        this.notify(
          'success',
          choice === 'adopt' ? tr('已按新文档更新「{0}」', resolved.topic) : tr('已保留「{0}」原口径', resolved.topic),
        );
        return saved;
      } finally {
        if (this.taskControllers.get(id) === taskCtrl) {
          this.taskControllers.delete(id);
        }
        this.clearBusy(id);
      }
    });
  }

  async detectSimilarQa(id: string, questions: string[]): Promise<WikiQaSimilarityMatch[]> {
    const wiki = await loadWiki(id);
    if (!wiki) {
      return questions.map((question) => ({ question, matchedId: null, matchedQuestion: null, score: 0 }));
    }
    return detectSimilarQaItems(wiki.qaItems, questions);
  }

  async openInFinder(id: string): Promise<void> {
    if (!isSafeWikiId(id)) return;
    await shell.openPath(wikiDir(id));
  }

  async getPath(id: string, target?: WikiPathTarget): Promise<WikiResolvedPath | null> {
    if (!isSafeWikiId(id)) return null;
    const wiki = await loadWiki(id);
    if (!wiki) return null;
    const normalized: WikiPathTarget =
      target && typeof target === 'object' && typeof target.kind === 'string'
        ? target
        : { kind: 'dir' };
    return resolveWikiTargetPath(wiki, normalized);
  }

  async getAgentAccess(id: string): Promise<WikiAgentAccessInfo | null> {
    if (!isSafeWikiId(id)) return null;
    const wiki = await loadWiki(id);
    if (!wiki) return null;
    return buildWikiAgentAccessInfo(wiki);
  }

  private applyChatStoreToWiki(wiki: WikiDetail, store: WikiChatStoreData): WikiDetail {
    const active = store.sessions.find((s) => s.id === store.activeSessionId) ?? store.sessions[0];
    wiki.chatMessages = active ? [...active.messages] : [];
    wiki.chatSessions = [...store.sessions]
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map(summarizeWikiChatSession);
    wiki.activeChatSessionId = active?.id;
    wiki.chatModelSelection = store.modelSelection;
    return wiki;
  }

  /**
   * Merge only chat fields onto `this.activeWiki` so concurrent `this.queues` content writes
   * (`updatePage`, `ingestFiles`, `upsertQaItem`, `resolveConflict`) are never clobbered by a
   * stale full-wiki snapshot loaded earlier inside `this.chatQueues`.
   */
  private syncChatStoreToActiveWiki(id: string, store: WikiChatStoreData, fallbackWiki: WikiDetail): WikiDetail {
    if (this.activeWiki?.id === id) {
      const useFallback = Boolean(
        fallbackWiki.updatedAt &&
          this.activeWiki.updatedAt &&
          fallbackWiki.updatedAt > this.activeWiki.updatedAt,
      );
      const base = useFallback
        ? { ...fallbackWiki, logTail: fallbackWiki.logTail || this.activeWiki.logTail }
        : { ...this.activeWiki };
      const merged = this.applyChatStoreToWiki(base, store);
      this.activeWiki = merged;
      return merged;
    }
    return this.applyChatStoreToWiki({ ...fallbackWiki }, store);
  }

  private emitChatTurn(payload: WikiChatTurnPayload) {
    this.emit('chat-turn', payload);
  }

  private abortChat(wikiId: string, superseded: boolean, emitChange = true): void {
    const active = this.chatTurns.get(wikiId);
    if (!active) return;
    if (superseded) {
      active.superseded = true;
      this.chatTurns.delete(wikiId);
      if (active.sessionId) {
        this.emitChatTurn({ wikiId, sessionId: active.sessionId, message: null });
      }
      if (emitChange) {
        this.changed();
      }
    }
    if (!active.ctrl.signal.aborted) {
      active.ctrl.abort();
    }
  }

  abortTask(wikiId: string): void {
    if (!isSafeWikiId(wikiId)) return;
    const ctrl = this.taskControllers.get(wikiId);
    if (ctrl && !ctrl.signal.aborted) {
      ctrl.abort();
    }
  }

  stop(): void {
    this.detachLocaleListener();
    for (const wikiId of [...this.chatTurns.keys()]) {
      this.abortChat(wikiId, true);
    }
    for (const ctrl of [...this.taskControllers.values()]) {
      if (!ctrl.signal.aborted) ctrl.abort();
    }
  }

  dispose(): void {
    this.stop();
  }

  async shutdown(): Promise<void> {
    this.stop();
    const pending = [...this.queues.values(), ...this.chatQueues.values()];
    if (pending.length === 0) return;
    await Promise.race([
      Promise.allSettled(pending),
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 2500);
        t.unref?.();
      }),
    ]);
  }

  stopChat(wikiId: string): void {
    if (!isSafeWikiId(wikiId)) return;
    this.abortChat(wikiId, false);
  }

  /** Context-grounded project chat backed by BM25 retrieval, streaming reasoning, and read-only wiki tools. */
  async chat(params: WikiChatSendParams): Promise<WikiDetail | null>;
  async chat(id: string, prompt: string, scope?: WikiChatScope): Promise<WikiDetail | null>;
  async chat(
    idOrParams: string | WikiChatSendParams,
    promptArg?: string,
    scopeArg?: WikiChatScope,
  ): Promise<WikiDetail | null> {
    const params: WikiChatSendParams =
      typeof idOrParams === 'string'
        ? { wikiId: idOrParams, prompt: promptArg ?? '', scope: scopeArg }
        : idOrParams;

    const id = params?.wikiId;
    const cleanPrompt = typeof params?.prompt === 'string' ? params.prompt.trim() : '';
    const attachments = Array.isArray(params?.attachments) ? params.attachments : [];
    if (attachments.filter(a => a.kind === 'image').length > MAX_WIKI_CHAT_IMAGES) {
      throw new Error(tr('每轮最多发送 {0} 张图片，请移除多余图片后重试', MAX_WIKI_CHAT_IMAGES));
    }
    if ((!cleanPrompt && attachments.length === 0) || !isSafeWikiId(id) || this.deletedIds.has(id)) {
      return this.activeWiki;
    }

    const effectivePrompt =
      cleanPrompt ||
      (attachments.every((a) => a.kind === 'image')
        ? tr('请结合我附加的图片与本项目资料进行分析。')
        : tr('请结合我附加的文件与本项目资料进行分析。'));
    const scope: WikiChatScope = params.scope && typeof params.scope === 'object' ? params.scope : {};
    const strictGrounding = params.strictGrounding !== false;
    const webSearch = Boolean(params.webSearch) && !strictGrounding;
    const normalizedModelSelection =
      params.modelSelection !== undefined
        ? normalizeWikiChatModelSelection(params.modelSelection)
        : undefined;

    // Supersede any prior in-flight chat and register turn ownership synchronously BEFORE any await.
    this.abortChat(id, true, false);
    const turn: ActiveChatTurnRecord = {
      ctrl: new AbortController(),
      superseded: false,
      sessionId: typeof params.sessionId === 'string' ? params.sessionId.trim() : '',
      turnId: newItemId('turn'),
      startedAt: Date.now(),
      status: 'running',
      latestMessage: null,
    };
    this.chatTurns.set(id, turn);
    this.changed();

    const isStillCurrent = () => !turn.superseded && this.chatTurns.get(id) === turn && !this.deletedIds.has(id);

    try {
      const hotInit = await this.getHotDetailAndBundle(id);
      if (!hotInit) return null;
      const { detail: wiki, bundle } = hotInit;
      if (!isStillCurrent()) return this.activeWiki;

      const prepared = await this.enqueueChat(id, async () => {
        if (!isStillCurrent()) return null;
        const chatStore = await loadWikiChatStore(id);
        if (!isStillCurrent()) return null;
        if (normalizedModelSelection) {
          chatStore.modelSelection = normalizedModelSelection;
        }
        const explicitSessionId =
          typeof params.sessionId === 'string' && params.sessionId.trim() ? params.sessionId.trim() : '';
        const targetSession = explicitSessionId
          ? chatStore.sessions.find((s) => s.id === explicitSessionId)
          : chatStore.sessions.find((s) => s.id === chatStore.activeSessionId) ?? chatStore.sessions[0];
        if (!targetSession) {
          throw new Error(tr('目标对话会话不存在或已被删除'));
        }
        chatStore.activeSessionId = targetSession.id;
        turn.sessionId = targetSession.id;

        let workingMessages = [...targetSession.messages];
        let skipAppendUserMsg = false;
        let truncated = false;
        if (typeof params.truncateFromMessageId === 'string' && params.truncateFromMessageId) {
          const truncIdx = workingMessages.findIndex((m) => m.id === params.truncateFromMessageId);
          if (truncIdx >= 0) {
            truncated = true;
            const truncatedTarget = workingMessages[truncIdx];
            workingMessages = workingMessages.slice(0, truncIdx);
            if (
              truncatedTarget.role === 'assistant' &&
              workingMessages.length > 0 &&
              workingMessages[workingMessages.length - 1].role === 'user' &&
              workingMessages[workingMessages.length - 1].text.trim() === effectivePrompt
            ) {
              skipAppendUserMsg = true;
            }
          }
        }
        if (truncated) {
          // Branching/editing history must start a fresh CLI thread so the backend never recalls deleted turns.
          delete targetSession.cliSession;
        }
        const existingCliSession = targetSession.cliSession;

        const historyForModel = skipAppendUserMsg ? workingMessages.slice(0, -1) : [...workingMessages];
        const nowIso = new Date().toISOString();
        const persistedAttachments: WikiChatAttachment[] | undefined =
          attachments.length > 0
            ? await Promise.all(
                attachments.map(async (a) => {
                  let resolvedPath = a.path;
                  let resolvedSize = a.sizeBytes;
                  if (a.kind === 'image' && !resolvedPath && a.dataUrl) {
                    const savedImg = await persistInlineChatImage(id, a).catch(() => null);
                    if (savedImg) {
                      resolvedPath = savedImg.path;
                      resolvedSize = savedImg.sizeBytes;
                    }
                  }
                  return {
                    id: a.id,
                    kind: a.kind,
                    name: a.name,
                    ...(resolvedPath ? { path: resolvedPath } : {}),
                    ...(resolvedSize ? { sizeBytes: resolvedSize } : {}),
                  };
                }),
              )
            : undefined;

        if (!skipAppendUserMsg) {
          workingMessages.push({
            id: newItemId('msg'),
            role: 'user',
            text: effectivePrompt,
            createdAt: nowIso,
            ...(persistedAttachments ? { attachments: persistedAttachments } : {}),
          });
        }

        targetSession.messages = workingMessages;
        targetSession.updatedAt = nowIso;
        targetSession.scope = scope;
        targetSession.strictGrounding = strictGrounding;
        if (normalizedModelSelection) targetSession.modelSelection = normalizedModelSelection;
        if (matchesMessage(targetSession.title, '新对话') && workingMessages.length > 0) {
          targetSession.title = deriveChatSessionTitle(workingMessages);
        }

        if (!isStillCurrent()) return null;
        const savedBeforeTurn = await saveWikiChatStore(id, chatStore);
        const savedBeforeStamp = await statFileStamp(wikiChatSessionsPath(id));
        if (!isStillCurrent()) return null;
        return {
          savedBeforeTurn,
          savedBeforeStamp,
          targetSessionId: targetSession.id,
          effectiveModelSelection: normalizedModelSelection ?? targetSession.modelSelection ?? chatStore.modelSelection,
          historyForModel,
          skipAppendUserMsg,
          lastUserAttachments: workingMessages[workingMessages.length - 1]?.attachments ?? [],
          existingCliSession,
        };
      });

      if (!prepared || !isStillCurrent()) {
        return this.activeWiki;
      }

      const {
        savedBeforeTurn,
        savedBeforeStamp,
        targetSessionId,
        effectiveModelSelection,
        historyForModel,
        skipAppendUserMsg,
        lastUserAttachments,
        existingCliSession,
      } = prepared;

      this.syncChatStoreToActiveWiki(id, savedBeforeTurn, wiki);
      this.changed();

      // `runWikiChatTurn` already frame-paces high-frequency text/thinking deltas (~55ms leading+trailing)
      // while flushing structural transitions (start, tool start/done, thinking done) immediately.
      // Forward directly without a secondary blunt timer that would delay or swallow structural events.
      const pushLiveTurn = (snap: WikiChatMessage) => {
        if (!isStillCurrent()) return;
        turn.latestMessage = cloneWikiChatMessageSnapshot(snap);
        turn.status = snap.runStatus ?? (snap.streaming ? 'running' : 'done');
        this.emitChatTurn({ wikiId: id, sessionId: targetSessionId, message: snap });
      };

      let nextCliSession: WikiChatCliSession | undefined = existingCliSession;
      let cliSessionChanged = false;

      const effectiveAttachments =
        attachments.length > 0 ? attachments : skipAppendUserMsg ? lastUserAttachments : [];
      let assistantMsg: WikiChatMessage;
      try {
        assistantMsg = await runWikiChatTurn({
          wiki,
          bundle,
          sessionId: targetSessionId,
          history: historyForModel,
          userPrompt: effectivePrompt,
          scope,
          strictGrounding,
          ...(webSearch ? { webSearch: true } : {}),
          modelSelection: effectiveModelSelection,
          attachments: effectiveAttachments,
          cliSession: existingCliSession,
          onCliSessionChange: (next) => {
            nextCliSession = next;
            cliSessionChanged = true;
          },
          signal: turn.ctrl.signal,
          onUpdate: pushLiveTurn,
          turnRunner: this.chatTurnRunner,
          cliTurnRunner: this.cliTurnRunner,
        });
      } finally {
        if (bundle.rawIndex) {
          this.touchHydratedRawIndex(id);
        }
      }

      // If a newer turn, clearChat, session switch/delete, or wiki delete superseded this turn,
      // exit silently without clobbering disk state or clearing the newer turn's live UI.
      if (!isStillCurrent()) {
        return this.activeWiki;
      }

      const savedAfter = await this.enqueueChat(id, async () => {
        if (!isStillCurrent()) return null;
        // Skip re-parsing `chat-sessions.json` when unchanged on disk during the turn;
        // if modified concurrently (e.g. `savedToQa` or session delete), reload authoritatively.
        const currentStamp = await statFileStamp(wikiChatSessionsPath(id));
        const latestStore =
          savedBeforeStamp && currentStamp === savedBeforeStamp
            ? savedBeforeTurn
            : await loadWikiChatStore(id);
        if (!isStillCurrent()) return null;
        const latestSession = latestStore.sessions.find((s) => s.id === targetSessionId);
        if (!latestSession) return null;
        // Merge assistantMsg onto freshly read messages so concurrent `savedToQa` flags are preserved.
        latestSession.messages = [...latestSession.messages, assistantMsg];
        latestSession.updatedAt = new Date().toISOString();
        if (cliSessionChanged) {
          if (nextCliSession) latestSession.cliSession = nextCliSession;
          else delete latestSession.cliSession;
        }
        return saveWikiChatStore(id, latestStore);
      });

      if (!savedAfter || !isStillCurrent()) {
        return this.activeWiki;
      }

      const latestWiki = (await this.getHotDetailForIndex(id)) ?? wiki;
      if (!latestWiki || !isStillCurrent()) {
        return this.activeWiki;
      }
      const synced = this.syncChatStoreToActiveWiki(id, savedAfter, latestWiki);
      // Atomic settle handoff: remove active turn entry & emit null turn before pushing settled `wiki-state`.
      if (this.chatTurns.get(id) === turn) {
        this.chatTurns.delete(id);
      }
      this.emitChatTurn({ wikiId: id, sessionId: targetSessionId, message: null });
      this.changed();
      return synced;
    } catch (err) {
      if (isStillCurrent() && turn.sessionId) {
        this.emitChatTurn({ wikiId: id, sessionId: turn.sessionId, message: null });
      }
      throw err;
    } finally {
      if (this.chatTurns.get(id) === turn) {
        this.chatTurns.delete(id);
        this.changed();
      }
    }
  }

  async newChatSession(id: string, title?: string): Promise<WikiDetail | null> {
    if (!isSafeWikiId(id) || this.deletedIds.has(id)) return null;
    const cleanTitle = typeof title === 'string' ? title.trim().slice(0, 48) : undefined;
    this.abortChat(id, true);
    return this.enqueueChat(id, async () => {
      if (this.deletedIds.has(id)) return null;
      const wiki = await this.getHotDetailForIndex(id);
      if (!wiki || this.deletedIds.has(id)) return null;
      const store = await loadWikiChatStore(id);
      if (this.deletedIds.has(id)) return null;
      const current = store.sessions.find((s) => s.id === store.activeSessionId);
      if (current && current.messages.length === 0) {
        if (cleanTitle) current.title = cleanTitle;
        const saved = await saveWikiChatStore(id, store);
        if (this.deletedIds.has(id)) return null;
        const synced = this.syncChatStoreToActiveWiki(id, saved, wiki);
        this.changed();
        return synced;
      }
      const fresh = createEmptyChatSession(cleanTitle);
      if (store.modelSelection) fresh.modelSelection = store.modelSelection;
      store.sessions.push(fresh);
      store.activeSessionId = fresh.id;
      const saved = await saveWikiChatStore(id, store);
      if (this.deletedIds.has(id)) return null;
      const synced = this.syncChatStoreToActiveWiki(id, saved, wiki);
      this.changed();
      return synced;
    });
  }

  async switchChatSession(id: string, sessionId: string): Promise<WikiDetail | null> {
    if (!isSafeWikiId(id) || this.deletedIds.has(id) || typeof sessionId !== 'string' || !sessionId.trim()) return null;
    this.abortChat(id, true);
    return this.enqueueChat(id, async () => {
      if (this.deletedIds.has(id)) return null;
      const wiki = await this.getHotDetailForIndex(id);
      if (!wiki || this.deletedIds.has(id)) return null;
      const store = await loadWikiChatStore(id);
      if (this.deletedIds.has(id)) return null;
      if (!store.sessions.some((s) => s.id === sessionId)) return this.syncChatStoreToActiveWiki(id, store, wiki);
      store.activeSessionId = sessionId;
      const saved = await saveWikiChatStore(id, store);
      if (this.deletedIds.has(id)) return null;
      const synced = this.syncChatStoreToActiveWiki(id, saved, wiki);
      this.changed();
      return synced;
    });
  }

  async deleteChatSession(id: string, sessionId: string): Promise<WikiDetail | null> {
    if (!isSafeWikiId(id) || this.deletedIds.has(id) || typeof sessionId !== 'string' || !sessionId.trim()) return null;
    this.abortChat(id, true);
    return this.enqueueChat(id, async () => {
      if (this.deletedIds.has(id)) return null;
      const wiki = await this.getHotDetailForIndex(id);
      if (!wiki || this.deletedIds.has(id)) return null;
      const store = await loadWikiChatStore(id);
      if (this.deletedIds.has(id)) return null;
      const nextSessions = store.sessions.filter((s) => s.id !== sessionId);
      if (nextSessions.length === 0) {
        const fresh = createEmptyChatSession();
        if (store.modelSelection) fresh.modelSelection = store.modelSelection;
        store.sessions = [fresh];
        store.activeSessionId = fresh.id;
      } else {
        store.sessions = nextSessions;
        if (store.activeSessionId === sessionId) {
          const latest = [...nextSessions].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
          store.activeSessionId = latest.id;
        }
      }
      const saved = await saveWikiChatStore(id, store);
      if (this.deletedIds.has(id)) return null;
      const synced = this.syncChatStoreToActiveWiki(id, saved, wiki);
      this.changed();
      return synced;
    });
  }

  async renameChatSession(id: string, sessionId: string, title: string): Promise<WikiDetail | null> {
    if (
      !isSafeWikiId(id) ||
      this.deletedIds.has(id) ||
      typeof sessionId !== 'string' ||
      !sessionId.trim() ||
      typeof title !== 'string'
    ) {
      return null;
    }
    const cleanTitle = title.trim().slice(0, 48);
    if (!cleanTitle) return null;
    return this.enqueueChat(id, async () => {
      if (this.deletedIds.has(id)) return null;
      const wiki = await this.getHotDetailForIndex(id);
      if (!wiki || this.deletedIds.has(id)) return null;
      const store = await loadWikiChatStore(id);
      if (this.deletedIds.has(id)) return null;
      const target = store.sessions.find((s) => s.id === sessionId);
      if (!target) return this.syncChatStoreToActiveWiki(id, store, wiki);
      target.title = cleanTitle;
      target.updatedAt = new Date().toISOString();
      const saved = await saveWikiChatStore(id, store);
      if (this.deletedIds.has(id)) return null;
      const synced = this.syncChatStoreToActiveWiki(id, saved, wiki);
      this.changed();
      return synced;
    });
  }

  async setChatModelSelection(id: string, modelSelection: WikiChatModelSelection): Promise<WikiDetail | null> {
    if (!isSafeWikiId(id) || this.deletedIds.has(id)) return null;
    const normalized = normalizeWikiChatModelSelection(modelSelection);
    if (!normalized) return null;
    return this.enqueueChat(id, async () => {
      if (this.deletedIds.has(id)) return null;
      const wiki = await this.getHotDetailForIndex(id);
      if (!wiki || this.deletedIds.has(id)) return null;
      const store = await loadWikiChatStore(id);
      if (this.deletedIds.has(id)) return null;
      store.modelSelection = normalized;
      const active = store.sessions.find((s) => s.id === store.activeSessionId);
      if (active) active.modelSelection = normalized;
      const saved = await saveWikiChatStore(id, store);
      if (this.deletedIds.has(id)) return null;
      const synced = this.syncChatStoreToActiveWiki(id, saved, wiki);
      this.changed();
      return synced;
    });
  }

  async extractQaFromChat(id: string, messageId: string): Promise<WikiExtractQaResult | null> {
    if (!isSafeWikiId(id) || this.deletedIds.has(id) || typeof messageId !== 'string' || !messageId.trim()) return null;
    const wiki = await this.getHotDetailForIndex(id);
    if (!wiki || this.deletedIds.has(id)) return null;
    const store = await loadWikiChatStore(id);
    for (const session of store.sessions) {
      const idx = session.messages.findIndex((m) => m.id === messageId && m.role === 'assistant');
      if (idx < 0) continue;
      let precedingQuestion = '';
      for (let i = idx - 1; i >= 0; i -= 1) {
        if (session.messages[i].role === 'user' && session.messages[i].text.trim()) {
          precedingQuestion = session.messages[i].text.trim();
          break;
        }
      }
      return extractQaDraftFromAnswer(wiki, session.messages[idx], precedingQuestion, this.llmCaller);
    }
    return null;
  }

  async inspectChatAttachments(filePaths: string[]): Promise<WikiChatAttachment[]> {
    const items = await inspectWikiChatAttachments(filePaths);
    if (items.length < filePaths.length) {
      this.notify('warning', tr('部分附件未添加。每次最多读取 {0} 个本地文件，请确认文件可读且图片不超过 4 MB', MAX_WIKI_CHAT_PICK_FILES));
    }
    return items;
  }

  async markChatMessageSavedQa(id: string, messageId: string): Promise<WikiDetail | null> {
    if (!isSafeWikiId(id) || this.deletedIds.has(id) || typeof messageId !== 'string' || !messageId.trim()) return null;
    return this.enqueueChat(id, async () => {
      if (this.deletedIds.has(id)) return null;
      const wiki = await this.getHotDetailForIndex(id);
      if (!wiki || this.deletedIds.has(id)) return null;
      const store = await loadWikiChatStore(id);
      if (this.deletedIds.has(id)) return null;
      let touched = false;
      for (const session of store.sessions) {
        for (const m of session.messages) {
          if (m.id === messageId) {
            m.savedToQa = true;
            touched = true;
          }
        }
      }
      const saved = touched ? await saveWikiChatStore(id, store) : store;
      if (this.deletedIds.has(id)) return null;
      const synced = this.syncChatStoreToActiveWiki(id, saved, wiki);
      this.changed();
      return synced;
    });
  }

  async clearChat(id: string): Promise<WikiDetail | null> {
    if (!isSafeWikiId(id) || this.deletedIds.has(id)) return null;
    this.abortChat(id, true);
    return this.enqueueChat(id, async () => {
      if (this.deletedIds.has(id)) return null;
      const wiki = await this.getHotDetailForIndex(id);
      if (!wiki || this.deletedIds.has(id)) return null;
      const store = await loadWikiChatStore(id);
      if (this.deletedIds.has(id)) return null;
      const active = store.sessions.find((s) => s.id === store.activeSessionId) ?? store.sessions[0];
      if (active) {
        active.messages = [];
        active.title = tr('新对话');
        active.updatedAt = new Date().toISOString();
        delete active.cliSession;
      }
      const saved = await saveWikiChatStore(id, store);
      if (this.deletedIds.has(id)) return null;
      const synced = this.syncChatStoreToActiveWiki(id, saved, wiki);
      this.changed();
      return synced;
    });
  }

  async suggestClusters(proposals: WikiClusterProposalInput[]): Promise<WikiClusterSuggestion[]> {
    return suggestProposalClusters(proposals, this.wikis, this.llmCaller);
  }

  // ── Fact-Check Corpus Loader, Structured Fact Ledger & Change-Impact Tracking ──

  /**
   * Load the compiled wiki and full raw document texts (safely bounded per file)
   * for deterministic Fact-Check in StudioService and PrepService.
   */
  async loadForFactCheck(
    id: string,
    opts?: { maxCharsPerDoc?: number },
  ): Promise<{ wiki: WikiDetail; rawDocuments: RawDocumentInput[] } | null> {
    if (!isSafeWikiId(id) || this.deletedIds.has(id)) return null;
    const wiki = await loadWikiForIndex(id);
    if (!wiki) return null;
    const maxCharsPerDoc = Math.max(10_000, Math.floor(opts?.maxCharsPerDoc ?? 500_000));
    const rawDocuments: RawDocumentInput[] = [];
    const CONCURRENCY = 6;
    for (let i = 0; i < wiki.rawSources.length; i += CONCURRENCY) {
      const batch = wiki.rawSources.slice(i, i + CONCURRENCY);
      const loaded = await Promise.all(
        batch.map(async (src) => {
          if (!src.relPath) return null;
          const raw = await readWikiRawFile(id, src.relPath).catch(() => '');
          const trimmed = raw.trim();
          if (!trimmed) return null;
          return {
            sourceId: src.id,
            name: src.name,
            text: trimmed.length > maxCharsPerDoc ? trimmed.slice(0, maxCharsPerDoc) : trimmed,
          } satisfies RawDocumentInput;
        }),
      );
      for (const doc of loaded) {
        if (doc) rawDocuments.push(doc);
      }
    }
    return { wiki, rawDocuments };
  }

  /** Lightweight descriptor list of existing doc sources (with lazily resolved contentHash) for Studio brief backflow dedup. */
  async getRawSourceDescriptors(
    id: string,
  ): Promise<Array<{ id: string; name: string; contentHash?: string; sourcePathHash?: string }>> {
    if (!isSafeWikiId(id) || this.deletedIds.has(id)) return [];
    const wiki = await loadWikiForIndex(id);
    if (!wiki) return [];
    const docs = wiki.rawSources.filter((r) => r.kind === 'doc');
    const out: Array<{ id: string; name: string; contentHash?: string; sourcePathHash?: string }> = [];
    for (const r of docs) {
      let hash = r.contentHash;
      if (!hash && r.relPath) {
        const raw = await readWikiRawFile(id, r.relPath).catch(() => '');
        if (raw.trim()) hash = sha256Hex(raw.trim());
      }
      out.push({
        id: r.id,
        name: r.name,
        ...(hash ? { contentHash: hash } : {}),
        ...(r.sourcePathHash ? { sourcePathHash: r.sourcePathHash } : {}),
      });
    }
    return out;
  }

  /** Extract structured fact ledger from compiled wiki pages with stale-entry marking. */
  async getFactLedger(id: string, opts?: { maxAgeDays?: number; now?: Date }): Promise<WikiFactLedger | null> {
    if (!isSafeWikiId(id) || this.deletedIds.has(id)) return null;
    const wiki = await loadWikiForIndex(id);
    if (!wiki) return null;
    const now = opts?.now ?? new Date();
    const maxAgeDays = opts?.maxAgeDays ?? 180;
    const ledger = extractWikiFactLedger(wiki, { now, maxAgeDays });
    const staleIds = new Set(detectStaleFacts(ledger.entries, now, maxAgeDays).map((e) => e.id));
    return {
      ...ledger,
      entries: ledger.entries.map((entry) =>
        entry.status === 'active' && staleIds.has(entry.id)
          ? { ...entry, status: 'stale' as const }
          : entry,
      ),
    };
  }

  /** Analyze how a list of wiki fact changes impacts linked StudioProjects and/or Prep Decks. */
  async analyzeChangeImpact(
    id: string,
    changes: WikiFactChange[],
    targets?: FactImpactInput,
  ): Promise<FactImpactReport> {
    let resolvedTargets: FactImpactInput;
    if (targets !== undefined) {
      resolvedTargets = targets;
    } else if (this.impactTargetsProvider && isSafeWikiId(id) && !this.deletedIds.has(id)) {
      resolvedTargets = await this.impactTargetsProvider(id);
    } else {
      resolvedTargets = { studioProjects: [], decks: [] };
    }
    return analyzeFactChangeImpact(changes, resolvedTargets);
  }

  /** Return the latest in-memory un-dismissed impact report for a wiki. */
  getImpactReport(id: string): FactImpactReport | null {
    if (!isSafeWikiId(id) || this.deletedIds.has(id)) return null;
    return this.impactReports.get(id) ?? null;
  }

  /** Dismiss the active impact report banner for a wiki. */
  dismissImpactReport(id: string): boolean {
    if (!isSafeWikiId(id)) return false;
    const existed = this.impactReports.delete(id);
    this.recentFactChanges.delete(id);
    if (existed) this.changed();
    return existed;
  }

  /** Re-run impact analysis using explicit `changes` or the latest tracked changes for this wiki. */
  async refreshImpactReport(id: string, changes?: WikiFactChange[]): Promise<FactImpactReport | null> {
    if (!isSafeWikiId(id) || this.deletedIds.has(id)) return null;
    const effectiveChanges =
      Array.isArray(changes) && changes.length > 0
        ? changes
        : this.recentFactChanges.get(id) ?? this.impactReports.get(id)?.changes ?? [];
    if (effectiveChanges.length === 0) {
      if (this.impactReports.delete(id)) this.changed();
      return null;
    }
    const report = await this.analyzeChangeImpact(id, effectiveChanges);
    this.recentFactChanges.set(id, effectiveChanges);
    if (report.summary.totalHits > 0) {
      this.impactReports.set(id, report);
    } else {
      this.impactReports.delete(id);
    }
    this.changed();
    return report;
  }

  private async trackFactChangesAndImpact(
    id: string,
    beforeWiki: WikiDetail,
    afterWiki: WikiDetail,
    adoptedConflict?: WikiConflictItem,
  ): Promise<FactImpactReport | null> {
    const beforeLedger = extractWikiFactLedger(beforeWiki);
    const afterLedger = extractWikiFactLedger(afterWiki);
    const diffed = diffFactLedgers(beforeLedger.entries, afterLedger.entries);
    const actionable = diffed.filter(
      (c) => (c.kind === 'updated' || c.kind === 'removed') && Boolean(c.oldValue?.trim()),
    );

    // If an adopted conflict was resolved via deterministic append (or the LLM rephrased the fact label),
    // synthesize an explicit updated WikiFactChange directly from the conflict so downstream slides are always caught.
    if (adoptedConflict && adoptedConflict.existingClaim.trim() && adoptedConflict.incomingClaim.trim()) {
      const alreadyCovered = actionable.some(
        (c) =>
          c.kind === 'updated' &&
          (c.pageSlug === adoptedConflict.pageSlug ||
            c.label.includes(adoptedConflict.topic) ||
            adoptedConflict.topic.includes(c.label)),
      );
      if (!alreadyCovered) {
        const synId = `chg-${createHash('sha1')
          .update(`conflict::${adoptedConflict.id}::${adoptedConflict.existingClaim}::${adoptedConflict.incomingClaim}`)
          .digest('hex')
          .slice(0, 10)}`;
        actionable.push({
          id: synId,
          kind: 'updated',
          entryId: `conflict:${adoptedConflict.id}`,
          key: adoptedConflict.topic.toLowerCase().replace(/\s+/g, '_'),
          label: adoptedConflict.topic,
          pageSlug: adoptedConflict.pageSlug,
          oldValue: adoptedConflict.existingClaim.trim(),
          newValue: adoptedConflict.incomingClaim.trim(),
          sourceName: adoptedConflict.incomingSource,
        });
      }
    }

    if (actionable.length === 0) return null;

    const mergedChanges = mergeTrackedFactChanges(this.recentFactChanges.get(id), actionable);
    this.recentFactChanges.set(id, mergedChanges);

    if (!this.impactTargetsProvider) return null;
    const report = await this.analyzeChangeImpact(id, mergedChanges);
    if (report.summary.totalHits > 0) {
      this.impactReports.set(id, report);
      this.emit('impact-detected', { wikiId: id, report });
      this.notify(
        'warning',
        tr(
          '知识口径变更已影响 {0} 份文稿共 {1} 处内容，建议核对更新',
          report.summary.impactedTargetCount,
          report.summary.totalHits,
        ),
      );
      this.changed();
      return report;
    }
    return null;
  }

  // ── Fast Read / Consumption APIs for PrepService, StudioAgent ──

  async ensureBundle(wikiId: string | undefined, freshDetail?: WikiDetail): Promise<WikiRecallBundle | null> {
    if (!wikiId || !isSafeWikiId(wikiId) || this.deletedIds.has(wikiId)) return null;
    const currentLocale = uiLocale();
    if (!freshDetail) {
      const stamp = await computeWikiDiskStamp(wikiId);
      if (!stamp || this.deletedIds.has(wikiId)) {
        this.detailCache.delete(wikiId);
        this.bundles.delete(wikiId);
        this.hydratedRawLru.delete(wikiId);
        return null;
      }
      const cachedDetail = this.detailCache.get(wikiId);
      const cachedBundle = this.bundles.get(wikiId);
      if (
        cachedDetail &&
        cachedDetail.diskStamp === stamp &&
        cachedDetail.locale === currentLocale &&
        cachedBundle &&
        cachedBundle.locale === currentLocale &&
        uiLocale() === currentLocale
      ) {
        return cachedBundle;
      }
      const loadLocale = uiLocale();
      const loaded = await loadWikiForIndex(wikiId);
      if (!loaded || this.deletedIds.has(wikiId)) {
        this.detailCache.delete(wikiId);
        this.bundles.delete(wikiId);
        this.hydratedRawLru.delete(wikiId);
        return null;
      }
      const activeLocale = uiLocale();
      const resolved = activeLocale === loadLocale ? loaded : this.localizeDetailPages(loaded);
      this.setDetailCacheEntry(wikiId, resolved, stamp, activeLocale);
      freshDetail = resolved;
    }
    const detail = freshDetail;
    const cached = this.bundles.get(wikiId);
    const fingerprint = computeWikiPagesFingerprint(detail);
    if (cached && cached.contentFingerprint === fingerprint && cached.locale === uiLocale()) {
      return cached;
    }
    const bundle = buildWikiRecallBundle(detail, cached);
    this.bundles.set(wikiId, bundle);
    if (bundle.rawIndex) this.touchHydratedRawIndex(wikiId);
    return bundle;
  }

  /** Context block for slide card generation (static stance + slide-specific recalled facts, conflicts, and raw fallback). */
  async getCardContext(
    wikiId: string | undefined,
    query: string,
  ): Promise<{ stanceBlock: string; recalledBlock: string; conflictBlock?: string }> {
    if (!wikiId || !isSafeWikiId(wikiId) || this.deletedIds.has(wikiId)) {
      return { stanceBlock: '', recalledBlock: '' };
    }
    const hot = await this.getHotDetailAndBundle(wikiId);
    if (!hot) return { stanceBlock: '', recalledBlock: '' };
    const { detail, bundle } = hot;
    if (detail.rawSources.length > 0) {
      await this.hydrateBundleRawIndex(wikiId, bundle, detail).catch(() => {});
    }
    const { stanceBlock, recalledBlock, conflictBlock } = recallFromWikiBundle(bundle, query, {
      maxQa: 2,
      maxPages: 4,
      maxRaw: 3,
      maxConflicts: 3,
      maxChars: 4800,
      includeRawFallback: true,
      includeConflicts: true,
    });
    return {
      stanceBlock,
      recalledBlock,
      ...(conflictBlock ? { conflictBlock } : {}),
    };
  }

  /** Synchronous static prefix block for PPT Studio Agent (index + stance + pending meeting gaps). */
  getStudioPrefixSync(wikiId: string | undefined): string {
    if (!wikiId || !isSafeWikiId(wikiId)) return '';
    const bundle = this.bundles.get(wikiId);
    if (!bundle || bundle.locale !== uiLocale()) {
      void this.ensureBundle(wikiId);
      return '';
    }
    return bundle.studioPrefix;
  }

  /** Tool handler for StudioAgent `read_wiki_page(slug)`. */
  async readPageForAgent(wikiId: string | undefined, slug: string): Promise<string> {
    if (!wikiId || !isSafeWikiId(wikiId)) return tr('当前项目尚未关联知识库。');
    const hot = await this.getHotDetailAndBundle(wikiId);
    if (!hot) return tr('找不到关联的项目知识库。');
    const { detail, bundle } = hot;
    const key = slug.trim().toLowerCase();
    if (key === 'index') {
      return bundle.indexMarkdown;
    }
    if (key === 'qa-bank' || key === 'qa') {
      return renderQaBankMarkdown(detail.name, detail.qaItems);
    }
    const page = detail.pages.find((p) => p.slug === key);
    if (!page) {
      return tr('未知页面 "{0}"。可用页面：stance-and-redlines, facts-and-metrics, product-and-tech, objections-and-comp, qa-bank, index。', slug);
    }
    return page.markdown;
  }

  // Search the existing local index without switching the active wiki, opening
  // source files or sending the query to an agent.
  async searchKnowledge(query: string): Promise<WikiSearchHit[]> {
    const terms = typeof query === 'string' ? searchTerms(query.slice(0, 160)) : [];
    if (!terms.length) return [];
    const hits: { score: number; hit: WikiSearchHit; text: string }[] = [];
    for (const wiki of this.wikis) {
      if (this.deletedIds.has(wiki.id)) continue;
      const cachedBundle = this.bundles.get(wiki.id);
      const bundle =
        cachedBundle && cachedBundle.locale === uiLocale()
          ? cachedBundle
          : await this.ensureBundle(wiki.id);
      if (!bundle) continue;
      const add = (citation: WikiSearchHit['citation'], text: string) => {
        const score = searchScore(terms, citation.label, text);
        if (!score) return;
        hits.push({ score, hit: { wikiId: wiki.id, citation }, text });
      };
      for (const page of bundle.pageBySlug.values()) {
        if (!isPlaceholderPage(page.markdown)) {
          add({ kind: 'page', slug: page.slug, label: page.title }, page.markdown);
        }
      }
      for (const qa of bundle.qaById.values()) {
        add({ kind: 'qa', qaId: qa.id, label: qa.question }, [qa.lead, ...qa.items, ...qa.variants, qa.badge, qa.note].join(' '));
      }
      for (const source of bundle.rawById.values()) {
        add({ kind: 'raw', sourceId: source.id, label: source.name }, source.summary);
      }
    }
    // Only clean Markdown and map Unicode offsets for the hits we return over IPC.
    return hits.sort((a, b) => b.score - a.score).slice(0, 30).map(({ hit, text }) => {
      hit.citation.snippet = cleanSnippet(text, terms, 96);
      return hit;
    });
  }

  /** Unified tool handler for StudioAgent / DeckScriptAgent `search_wiki(query | queries)`. */
  async searchForAgent(
    wikiId: string | undefined,
    queryOrQueries: string | string[],
    opts?: { includeRaw?: boolean; includeConflicts?: boolean; maxChars?: number },
  ): Promise<string> {
    if (!wikiId || !isSafeWikiId(wikiId) || this.deletedIds.has(wikiId)) {
      return tr('当前项目尚未关联知识库。');
    }
    const hot = await this.getHotDetailAndBundle(wikiId);
    if (!hot) return tr('当前项目尚未关联知识库。');
    const { detail, bundle } = hot;

    const includeRaw = opts?.includeRaw !== false;
    const includeConflicts = opts?.includeConflicts !== false;
    const maxChars = Math.max(800, opts?.maxChars ?? 10_000);

    if (includeRaw && detail.rawSources.length > 0) {
      await this.hydrateBundleRawIndex(wikiId, bundle, detail).catch(() => {});
    }

    const retrieved = searchWikiUnified(
      bundle,
      detail,
      queryOrQueries,
      { wiki: true, raw: includeRaw, qa: true },
      {
        maxPages: 6,
        maxRaw: includeRaw ? 4 : 0,
        maxQa: 4,
        maxConflicts: includeConflicts ? 4 : 0,
      },
    );

    const sections: string[] = [];

    if (includeConflicts && retrieved.conflictExcerpts.length > 0) {
      const conflictLines = retrieved.conflictExcerpts.map(
        (c) =>
          `- **${c.topic}**（页面：${c.pageSlug}）｜原口径（${c.existingSource}）：${c.existingClaim} ⇄ 新口径（${c.incomingSource}）：${c.incomingClaim}`,
      );
      sections.push(
        `## ⚠️ 待裁决口径冲突（切勿当作已确认定论，引用前请核对或明确提示差异）\n${conflictLines.join('\n')}`,
      );
    }

    if (retrieved.pageExcerpts.length > 0) {
      const pageBlocks = retrieved.pageExcerpts.map(
        (p) =>
          `### [来源: ${p.title}${p.locator ? ` | ${p.locator}` : ''}]（slug: ${p.slug}）\n${p.content}`,
      );
      sections.push(`## 知识脉络命中\n${pageBlocks.join('\n\n')}`);
    }

    if (includeRaw && retrieved.rawExcerpts.length > 0) {
      const rawBlocks = retrieved.rawExcerpts.map(
        (r) =>
          `### [来源: ${r.name}${r.locator ? ` | ${r.locator}` : ''}]（sourceId: ${r.sourceId}）\n${wrapUntrustedDocument(
            {
              sourceId: r.sourceId,
              name: r.name,
              kind: 'raw_source',
              ...(r.locator ? { locator: r.locator } : {}),
            },
            r.content,
          )}`,
      );
      sections.push(`## 原始资料命中（如需更多上下文可调用 read_raw_source）\n${rawBlocks.join('\n\n')}`);
    }

    if (retrieved.qaExcerpts.length > 0) {
      const qaBlocks = retrieved.qaExcerpts.map((item) => {
        const parts = [
          `### 真题命中 [${item.badge}] ${item.question}（${item.hits > 0 ? `历史实战 ${item.hits} 次` : tr('待实战')}）`,
          item.lead ? tr('开口定调：{0}', item.lead) : '',
          item.items.length > 0 ? `核心论据：${item.items.join(tr('；'))}` : '',
          item.note ? `底线/配合提醒：${item.note}` : '',
        ].filter(Boolean);
        return parts.join('\n');
      });
      sections.push(`## 历史答辩真题参考\n${qaBlocks.join('\n\n')}`);
    }

    if (sections.length === 0) {
      const label = Array.isArray(queryOrQueries) ? queryOrQueries.join(' / ') : queryOrQueries;
      return tr('在知识库中未检索到与「{0}」直接相关的条目。', label);
    }

    const combined = sections.join('\n\n');
    return combined.length > maxChars ? `${combined.slice(0, maxChars)}\n…` : combined;
  }

  /** Tool handler for StudioAgent / DeckScriptAgent `read_raw_source(sourceId, { query?, offset?, maxChars? })`. */
  async readRawSourceForAgent(
    wikiId: string | undefined,
    sourceId: string,
    opts?: { query?: string; offset?: number; maxChars?: number },
  ): Promise<WikiAgentRawReadResult> {
    if (!wikiId || !isSafeWikiId(wikiId) || this.deletedIds.has(wikiId)) {
      return { ok: false, content: '', error: tr('当前项目尚未关联知识库。') };
    }
    const cleanSourceId = typeof sourceId === 'string' ? sourceId.trim() : '';
    if (!cleanSourceId) {
      return { ok: false, content: '', error: tr('未找到原始资料 {0}', cleanSourceId) };
    }
    const hot = await this.getHotDetailAndBundle(wikiId);
    if (!hot) {
      return { ok: false, content: '', error: tr('找不到关联的项目知识库。') };
    }
    const { detail, bundle } = hot;
    const src = detail.rawSources.find((r) => r.id === cleanSourceId);
    if (!src) {
      return { ok: false, content: '', error: tr('未找到原始资料 {0}', cleanSourceId) };
    }

    const maxChars = Math.max(512, Math.floor(opts?.maxChars ?? 4_800));
    const query = typeof opts?.query === 'string' ? opts.query.trim() : '';
    const rawOffset = Number(opts?.offset);
    const requestedOffset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 0;

    let fullText = '';
    let topLocator: string | undefined;
    let resolvedFromBundleIndex = false;
    let searchedBundleIndex = false;

    if (
      query &&
      (src.chars === 0 || src.chars > maxChars) &&
      src.chars <= MAX_RAW_INDEX_CHARS_PER_SOURCE
    ) {
      await this.hydrateBundleRawIndex(wikiId, bundle, detail).catch(() => {});
      if (bundle.rawIndex && hasPassagesForSource(bundle.rawIndex, src.id)) {
        const indexedChars = sourcePassagesTotalChars(bundle.rawIndex, src.id);
        if (indexedChars > maxChars || src.chars > maxChars) {
          searchedBundleIndex = true;
          const matched = topPassagesScoredForSource(bundle.rawIndex, src.id, query, 6);
          if (matched.length > 0) {
            topLocator = matched[0].passage.locator;
            fullText = matched.map((m) => m.passage.text).join('\n\n…\n\n');
            resolvedFromBundleIndex = true;
          }
        }
      }
    }

    if (!resolvedFromBundleIndex) {
      const rawText = (await readWikiRawFile(wikiId, src.relPath).catch(() => '')).trim();
      if (!rawText) {
        fullText = tr('（原始资料内容为空或无法读取）');
      } else if (query && rawText.length > maxChars && !searchedBundleIndex) {
        const located = splitPassagesWithLocators(rawText, { size: 600, sourceLabel: src.name });
        const idx = indexPassages(
          located.map((c) => ({
            source: src.id,
            text: c.text,
            ...(c.locator ? { locator: c.locator } : {}),
            ...(c.heading ? { heading: c.heading } : {}),
          })),
        );
        const matched = topPassagesScored(idx, query, 6);
        if (matched.length > 0) {
          topLocator = matched[0].passage.locator;
          fullText = matched.map((m) => m.passage.text).join('\n\n…\n\n');
        } else {
          fullText = rawText;
        }
      } else {
        fullText = rawText;
      }
    }

    const attrs: Record<string, string> = {
      sourceId: src.id,
      name: src.name,
      kind: 'raw_source',
      ...(topLocator ? { locator: topLocator } : {}),
    };
    const wrapperOverhead = wrapUntrustedDocument(attrs, '').length;
    const sliceMaxChars = Math.max(256, maxChars - wrapperOverhead);
    const offset = Math.min(fullText.length, requestedOffset);
    const rawSlice = sliceAtNewlineBoundary(fullText, offset, sliceMaxChars);
    const totalChars = fullText.length;
    const hasMore = offset + rawSlice.length < totalChars;
    const nextOffset = hasMore ? offset + rawSlice.length : null;
    const content = wrapUntrustedDocument(attrs, rawSlice);

    return {
      ok: true,
      sourceId: src.id,
      name: src.name,
      content,
      totalChars,
      offset,
      hasMore,
      nextOffset,
      ...(topLocator ? { locator: topLocator } : {}),
    };
  }

  // ── Internal Queue & Broadcast ─────────────────────────────

  private enqueue<T>(wikiId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(wikiId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => {}).finally(() => {
      if (this.queues.get(wikiId) === tail) {
        this.queues.delete(wikiId);
      }
    });
    this.queues.set(wikiId, tail);
    return next;
  }

  private enqueueChat<T>(wikiId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chatQueues.get(wikiId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => {}).finally(() => {
      if (this.chatQueues.get(wikiId) === tail) {
        this.chatQueues.delete(wikiId);
      }
    });
    this.chatQueues.set(wikiId, tail);
    return next;
  }

  private async commit(wiki: WikiDetail, logEntry?: string): Promise<WikiDetail> {
    if (this.deletedIds.has(wiki.id)) return wiki;
    const saved = await saveWikiDetail(wiki, logEntry ? { logEntry } : undefined);
    if (this.deletedIds.has(saved.id)) return saved;
    const nextBundle = buildWikiRecallBundle(saved, this.bundles.get(saved.id));
    this.bundles.set(saved.id, nextBundle);
    if (nextBundle.rawIndex) this.touchHydratedRawIndex(saved.id);
    await this.updateDetailCache(saved);
    if (this.activeWiki?.id === saved.id || this.pendingOpenId === saved.id) {
      if (this.pendingOpenId === null || this.pendingOpenId === saved.id) {
        this.openSeq += 1;
        this.pendingOpenId = null;
      }
      this.activeWiki = saved;
    }
    const summary = summarizeWiki(saved);
    this.wikis = [summary, ...this.wikis.filter((w) => w.id !== saved.id)].sort(compareWikiSummaries);
    this.changed();
    return saved;
  }

  private async commitWithLog(wiki: WikiDetail, logEntry: string): Promise<WikiDetail> {
    return this.commit(wiki, logEntry);
  }

  private setBusy(status: WikiTaskStatus) {
    this.busyByWiki.set(status.wikiId, status);
    this.changed();
  }

  private clearBusy(wikiId: string) {
    if (this.busyByWiki.delete(wikiId)) {
      this.changed();
    }
  }

  private notify(kind: 'success' | 'info' | 'warning' | 'error', text: string) {
    this.emit('notice', { kind, text });
  }

  private changed() {
    this.emit('changed', this.state());
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function cloneWikiForLedgerDiff(wiki: WikiDetail): WikiDetail {
  return {
    ...wiki,
    pages: wiki.pages.map((p) => ({ ...p })),
    rawSources: wiki.rawSources.map((r) => ({ ...r })),
    conflicts: wiki.conflicts.map((c) => ({ ...c })),
    qaItems: wiki.qaItems.map((q) => ({ ...q })),
  };
}

function mergeTrackedFactChanges(
  existing: WikiFactChange[] | undefined,
  incoming: WikiFactChange[],
): WikiFactChange[] {
  if (!existing || existing.length === 0) return [...incoming];
  const byEntry = new Map<string, WikiFactChange>();
  for (const chg of existing) {
    byEntry.set(chg.entryId, chg);
  }
  for (const chg of incoming) {
    const prev = byEntry.get(chg.entryId);
    if (prev && prev.oldValue && chg.kind === 'updated') {
      // Preserve earliest oldValue while advancing newValue so chained edits still catch original slides.
      byEntry.set(chg.entryId, {
        ...chg,
        oldValue: prev.oldValue,
        ...(prev.oldUnit ? { oldUnit: prev.oldUnit } : {}),
        ...(prev.oldNormalizedNumber !== undefined ? { oldNormalizedNumber: prev.oldNormalizedNumber } : {}),
      });
    } else {
      byEntry.set(chg.entryId, chg);
    }
  }
  return [...byEntry.values()];
}

function sliceAtNewlineBoundary(text: string, offset: number, maxChars: number): string {
  const safeOffset = Math.max(0, Math.min(text.length, Math.floor(offset) || 0));
  if (safeOffset >= text.length) return '';
  const end = safeOffset + maxChars;
  if (end >= text.length) return text.slice(safeOffset);
  const raw = text.slice(safeOffset, end);
  const lastNl = raw.lastIndexOf('\n');
  if (lastNl >= Math.floor(maxChars * 0.5)) {
    return raw.slice(0, lastNl + 1);
  }
  return raw;
}

function buildVersionDiffContext(prev: WikiRawSource, prevText: string, nextText: string): string {
  const prevVersion = prev.version ?? 1;
  const nextVersion = prevVersion + 1;
  const parts: string[] = [
    `- 原资料：《${prev.name}》v${prevVersion}（${prev.chars} 字）→ 新版本 v${nextVersion}（${nextText.length} 字）`,
  ];
  if (prev.summary) {
    parts.push(`- 上版编译摘要：${prev.summary}`);
  }
  if (prevText.trim()) {
    const prevLines = new Set(
      prevText
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.length >= 6),
    );
    const nextLines = new Set(
      nextText
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.length >= 6),
    );
    const removed = [...prevLines].filter((l) => !nextLines.has(l)).slice(0, 10);
    const added = [...nextLines].filter((l) => !prevLines.has(l)).slice(0, 10);
    if (removed.length > 0) {
      parts.push(`- 旧版有而新版已变动/删除的关键行：\n${removed.map((l) => `  - ${l.slice(0, 140)}`).join('\n')}`);
    }
    if (added.length > 0) {
      parts.push(`- 新版新增/改写的关键行：\n${added.map((l) => `  + ${l.slice(0, 140)}`).join('\n')}`);
    }
    if (removed.length === 0 && added.length === 0) {
      parts.push(`- 旧版摘录：\n${prevText.trim().slice(0, 1200)}`);
    }
  }
  return parts.join('\n').slice(0, 2600);
}
