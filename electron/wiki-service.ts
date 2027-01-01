import { matchesMessage, tr, uiLocale } from './i18n';
import { randomBytes } from 'crypto';
import { shell } from 'electron';
import { EventEmitter } from 'events';
import { mkdir, writeFile } from 'fs/promises';
import * as path from 'path';
import { readBriefFile } from './brief-reader';
import { MAX_WIKI_CHAT_IMAGES, MAX_WIKI_CHAT_PICK_FILES } from './file-formats';
import { cleanSnippet, searchScore, searchTerms } from './quick-search';
import type {
  CommitMeetingMemoriesInput,
  StudioRunStatus,
  WikiActiveChatTurn,
  WikiAgentAccessInfo,
  WikiChatAttachment,
  WikiChatCliSession,
  WikiChatMessage,
  WikiChatModelSelection,
  WikiChatScope,
  WikiChatSendParams,
  WikiChatTurnPayload,
  WikiClusterProposalInput,
  WikiClusterSuggestion,
  WikiDetail,
  WikiExtractQaResult,
  WikiPageSlug,
  WikiPathTarget,
  WikiQaDraft,
  WikiQaItem,
  WikiQaSimilarityMatch,
  WikiRawSource,
  WikiResolvedPath,
  WikiSearchHit,
  WikiState,
  WikiSummary,
  WikiTaskStatus,
} from './types';
import { formatMeetingTimestamp } from './meeting-store';
import {
  extractQaDraftFromAnswer,
  inspectWikiChatAttachments,
  runWikiChatTurn,
  type WikiChatTurnRunner,
  type WikiCliTurnRunner,
} from './wiki-chat-agent';
import {
  answerProjectChat,
  applyConflictResolution,
  captureQaDraftsIntoWiki,
  commitMeetingFactsIntoWiki,
  compileSourceIntoWiki,
  suggestProposalClusters,
  type WikiLlmCaller,
  type WikiQaCaptureDraft,
} from './wiki-compiler';
import {
  appendWikiLog,
  buildWikiAgentAccessInfo,
  buildWikiRecallBundle,
  compareWikiSummaries,
  computeWikiPagesFingerprint,
  createEmptyChatSession,
  createWiki,
  deriveChatSessionTitle,
  detectSimilarQaItems,
  isPlaceholderPage,
  isSafeWikiId,
  listWikis,
  listWikisForIndex,
  loadWiki,
  loadWikiChatStore,
  loadWikiForIndex,
  newItemId,
  normalizeWikiChatModelSelection,
  readWikiLogTail,
  readWikiRawFile,
  recallFromWikiBundle,
  removeWiki,
  removeWikiRawFile,
  renderQaBankMarkdown,
  resolveWikiTargetPath,
  saveWikiChatStore,
  saveWikiDetail,
  summarizeWiki,
  summarizeWikiChatSession,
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

export class WikiService extends EventEmitter {
  private wikis: WikiSummary[] = [];
  private activeWiki: WikiDetail | null = null;
  private busyByWiki = new Map<string, WikiTaskStatus>();
  private bundles = new Map<string, WikiRecallBundle>();
  private queues = new Map<string, Promise<unknown>>();
  private chatQueues = new Map<string, Promise<unknown>>();
  private chatTurns = new Map<string, ActiveChatTurnRecord>();
  private taskControllers = new Map<string, AbortController>();
  private openSeq = 0;
  private pendingOpenId: string | null = null;
  private deletedIds = new Set<string>();
  private wikiDeletedListeners = new Set<(wikiId: string, wikiName: string) => Promise<unknown> | unknown>();

  constructor(
    private readonly llmCaller?: WikiLlmCaller,
    private readonly chatTurnRunner?: WikiChatTurnRunner,
    private readonly removeWikiFn: (id: string) => Promise<void> = removeWiki,
    private readonly cliTurnRunner?: WikiCliTurnRunner,
  ) {
    super();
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
    return {
      wikis: this.wikis,
      activeWiki: this.activeWiki,
      busy,
      activeChatTurns,
    };
  }

  async refreshList(): Promise<WikiSummary[]> {
    this.wikis = (await listWikis()).filter((w) => !this.deletedIds.has(w.id));
    this.changed();
    return this.wikis;
  }

  get isBusy(): boolean {
    return this.busyByWiki.size > 0 || this.chatTurns.size > 0;
  }

  async reloadAfterStorageCleanup(): Promise<void> {
    if (this.isBusy) return;
    this.bundles.clear();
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
      const loaded = await loadWiki(id);
      if (seq !== this.openSeq || this.deletedIds.has(id)) return this.activeWiki;
      this.activeWiki = loaded;
      if (loaded) {
        this.bundles.set(loaded.id, buildWikiRecallBundle(loaded, this.bundles.get(loaded.id)));
      }
      this.changed();
      return loaded;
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
    if (this.activeWiki?.id === id || this.pendingOpenId === id) {
      this.openSeq += 1;
      if (this.pendingOpenId === id) this.pendingOpenId = null;
    }
    return this.enqueue(id, async () => {
      try {
        const existing = await loadWiki(id);
        if (!existing) {
          this.deletedIds.delete(id);
          if (prevBundle) this.bundles.set(id, prevBundle);
          return false;
        }
        await this.enqueueChat(id, () => this.removeWikiFn(id));
        this.bundles.delete(id);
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
      page.markdown = markdown;
      const saved = await this.commitWithLog(wiki, tr('手动修订页面《{0}》', page.title));
      if (this.deletedIds.has(id)) return null;
      this.notify('success', tr('已保存《{0}》', page.title));
      return saved;
    });
  }

  async ingestFiles(id: string, filePaths: string[]): Promise<WikiDetail | null> {
    if (filePaths.length === 0) return this.activeWiki;
    return this.enqueue(id, async () => {
      let latestWiki = await loadWiki(id);
      if (!latestWiki) return null;

      let compiledCount = 0;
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
            });
            writtenRawPath = await writeWikiRawFile(id, 'docs', parsed.name, parsed.text);
            const now = new Date().toISOString();
            const rawEntry: WikiRawSource = {
              id: newItemId('raw'),
              kind: 'doc',
              name: parsed.name,
              relPath: writtenRawPath,
              chars: parsed.chars,
              summary: result.summary,
              addedAt: now,
              compiledAt: now,
              factCount: result.factCount,
            };
            wiki.rawSources.unshift(rawEntry);
            latestWiki = await this.commitWithLog(
              wiki,
              tr('导入文档《{0}》（{1} 字）：{2}{3}', parsed.name, parsed.chars, result.summary, result.newConflicts.length ? tr('，检出 {0} 处口径冲突', result.newConflicts.length) : ''),
            );
            compiledCount += 1;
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
        this.notify('success', tr('已完成 {0} 份资料编译入库{1}', compiledCount, conflictHint));
      }
      return latestWiki;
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

  async deleteRawSource(id: string, sourceId: string): Promise<WikiDetail | null> {
    return this.enqueue(id, async () => {
      const wiki = await loadWiki(id);
      if (!wiki) return null;
      const target = wiki.rawSources.find((r) => r.id === sourceId);
      if (!target) return wiki;
      wiki.rawSources = wiki.rawSources.filter((r) => r.id !== sourceId);
      const saved = await this.commitWithLog(wiki, tr('移除原始资料记录《{0}》', target.name));
      if (target.relPath) {
        await removeWikiRawFile(id, target.relPath);
      }
      return saved;
    });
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
      const base =
        fallbackWiki.updatedAt &&
        this.activeWiki.updatedAt &&
        fallbackWiki.updatedAt > this.activeWiki.updatedAt
          ? { ...fallbackWiki }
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

  async shutdown(): Promise<void> {
    for (const wikiId of [...this.chatTurns.keys()]) {
      this.abortChat(wikiId, true);
    }
    for (const ctrl of [...this.taskControllers.values()]) {
      if (!ctrl.signal.aborted) ctrl.abort();
    }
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
      const wiki = await loadWiki(id);
      if (!wiki) return null;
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
        if (!isStillCurrent()) return null;
        return {
          savedBeforeTurn,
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
        targetSessionId,
        effectiveModelSelection,
        historyForModel,
        skipAppendUserMsg,
        lastUserAttachments,
        existingCliSession,
      } = prepared;

      this.syncChatStoreToActiveWiki(id, savedBeforeTurn, wiki);
      this.changed();

      // `runWikiChatTurn` already frame-paces high-frequency text/thinking deltas (~24ms leading+trailing)
      // while flushing structural transitions (start, tool start/done, thinking done) immediately.
      // Forward directly without a secondary blunt timer that would delay or swallow structural events.
      const pushLiveTurn = (snap: WikiChatMessage) => {
        if (!isStillCurrent()) return;
        turn.latestMessage = cloneWikiChatMessageSnapshot(snap);
        turn.status = snap.runStatus ?? (snap.streaming ? 'running' : 'done');
        this.emitChatTurn({ wikiId: id, sessionId: targetSessionId, message: snap });
      };

      let assistantMsg: WikiChatMessage;
      let nextCliSession: WikiChatCliSession | undefined = existingCliSession;
      let cliSessionChanged = false;

      if (this.llmCaller && !this.chatTurnRunner) {
        // Legacy test seam: preserve `answerProjectChat` behavior when only a mock `WikiLlmCaller` is injected.
        const rawExcerpts: Array<{ sourceId: string; name: string; content: string }> = [];
        if (scope.raw !== false && wiki.rawSources.length > 0) {
          const keywords = effectivePrompt
            .toLowerCase()
            .split(/[\s,，。？！?!、:：;；/\\()（）《》]+/)
            .filter((t) => t.length >= 2);
          const ranked = [...wiki.rawSources].sort((a, b) => {
            const hayA = `${a.name} ${a.summary}`.toLowerCase();
            const hayB = `${b.name} ${b.summary}`.toLowerCase();
            const scoreA = keywords.reduce((s, kw) => s + (hayA.includes(kw) ? 1 : 0), 0);
            const scoreB = keywords.reduce((s, kw) => s + (hayB.includes(kw) ? 1 : 0), 0);
            if (scoreA !== scoreB) return scoreB - scoreA;
            return b.addedAt.localeCompare(a.addedAt);
          });
          for (const src of ranked.slice(0, 3)) {
            const text = await readWikiRawFile(id, src.relPath).catch(() => '');
            if (text && text.trim()) {
              rawExcerpts.push({ sourceId: src.id, name: src.name, content: text.trim().slice(0, 2800) });
            }
          }
        }
        const result = await answerProjectChat(
          wiki,
          rawExcerpts,
          historyForModel,
          effectivePrompt,
          scope,
          this.llmCaller,
          { signal: turn.ctrl.signal },
        );
        assistantMsg = {
          id: newItemId('msg'),
          role: 'assistant',
          text: result.answer,
          createdAt: new Date().toISOString(),
          ...(result.citations.length > 0 ? { citations: result.citations } : {}),
          ...(result.suggestedQa ? { suggestedQa: result.suggestedQa } : {}),
          runStatus: 'done',
        };
      } else {
        const effectiveAttachments =
          attachments.length > 0 ? attachments : skipAppendUserMsg ? lastUserAttachments : [];
        const bundle = (await this.ensureBundle(id, wiki)) ?? buildWikiRecallBundle(wiki);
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
      }

      // If a newer turn, clearChat, session switch/delete, or wiki delete superseded this turn,
      // exit silently without clobbering disk state or clearing the newer turn's live UI.
      if (!isStillCurrent()) {
        return this.activeWiki;
      }

      const savedAfter = await this.enqueueChat(id, async () => {
        if (!isStillCurrent()) return null;
        // Re-load latest chat store; NEVER fall back to an unrelated session if targetSession was deleted.
        const latestStore = await loadWikiChatStore(id);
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

      const latestWiki = await loadWiki(id);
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
      const wiki = await loadWiki(id);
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
      const wiki = await loadWiki(id);
      if (!wiki || this.deletedIds.has(id)) return null;
      const store = await loadWikiChatStore(id);
      if (this.deletedIds.has(id)) return null;
      if (!store.sessions.some((s) => s.id === sessionId)) return wiki;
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
      const wiki = await loadWiki(id);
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
      const wiki = await loadWiki(id);
      if (!wiki || this.deletedIds.has(id)) return null;
      const store = await loadWikiChatStore(id);
      if (this.deletedIds.has(id)) return null;
      const target = store.sessions.find((s) => s.id === sessionId);
      if (!target) return wiki;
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
      const wiki = await loadWiki(id);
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
    const wiki = await loadWiki(id);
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
      const wiki = await loadWiki(id);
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
      const wiki = await loadWiki(id);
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

  // ── Fast Read / Consumption APIs for Coach, PrepService, StudioAgent ──

  /** Zero-latency synchronous lookup for live Q&A Coach (uses pre-warmed memory index). */
  getCoachContextSync(
    wikiId: string | undefined,
    query: string,
  ): { stanceBlock: string; recalledBlock: string } {
    if (!wikiId || !isSafeWikiId(wikiId)) return { stanceBlock: '', recalledBlock: '' };
    const bundle = this.bundles.get(wikiId);
    if (!bundle) {
      // Trigger async warm in the background for next turn without blocking this turn.
      void this.ensureBundle(wikiId);
      return { stanceBlock: '', recalledBlock: '' };
    }
    const { stanceBlock, recalledBlock } = recallFromWikiBundle(bundle, query, {
      maxQa: 3,
      maxPages: 4,
      maxChars: 5500,
    });
    return { stanceBlock, recalledBlock };
  }

  async ensureBundle(wikiId: string | undefined, freshDetail?: WikiDetail): Promise<WikiRecallBundle | null> {
    if (!wikiId || !isSafeWikiId(wikiId) || this.deletedIds.has(wikiId)) return null;
    const detail = freshDetail ?? (await loadWikiForIndex(wikiId));
    if (!detail || this.deletedIds.has(wikiId)) {
      this.bundles.delete(wikiId);
      return null;
    }
    const cached = this.bundles.get(wikiId);
    const fingerprint = computeWikiPagesFingerprint(detail);
    if (cached && cached.contentFingerprint === fingerprint) {
      return cached;
    }
    const bundle = buildWikiRecallBundle(detail, cached);
    this.bundles.set(wikiId, bundle);
    return bundle;
  }

  /** Context block for slide card generation (static stance + slide-specific recalled facts). */
  async getCardContext(
    wikiId: string | undefined,
    query: string,
  ): Promise<{ stanceBlock: string; recalledBlock: string }> {
    const bundle = await this.ensureBundle(wikiId);
    if (!bundle) return { stanceBlock: '', recalledBlock: '' };
    const { stanceBlock, recalledBlock } = recallFromWikiBundle(bundle, query, {
      maxQa: 2,
      maxPages: 4,
      maxChars: 4200,
    });
    return { stanceBlock, recalledBlock };
  }

  /** Rich context for pre-generating Q&A playbook items grounded in real captured Q&A + objections. */
  async getPlaybookContext(wikiId: string | undefined): Promise<string> {
    if (!wikiId || !isSafeWikiId(wikiId)) return '';
    const detail = await loadWiki(wikiId);
    if (!detail) return '';
    const parts: string[] = [];
    const stance = detail.pages.find((p) => p.slug === 'stance-and-redlines');
    if (stance && !isPlaceholderPage(stance.markdown)) {
      parts.push(`### 项目知识库《${detail.name}》· 定位与红线\n${stance.markdown}`);
    }
    const facts = detail.pages.find((p) => p.slug === 'facts-and-metrics');
    if (facts && !isPlaceholderPage(facts.markdown)) {
      parts.push(`### 核心数据与事实\n${facts.markdown.slice(0, 3500)}`);
    }
    const obj = detail.pages.find((p) => p.slug === 'objections-and-comp');
    if (obj && !isPlaceholderPage(obj.markdown)) {
      parts.push(`### 竞品与异议拆解\n${obj.markdown.slice(0, 3000)}`);
    }
    if (detail.qaItems.length > 0) {
      const qaSummary = detail.qaItems
        .slice(0, 12)
        .map(
          (q) =>
            `- [${q.badge}] ${q.question}（${q.hits > 0 ? tr('实战 {0} 次', q.hits) : tr('待实战')}）｜开口：${q.lead}｜要点：${q.items.join(tr('；'))}${q.note ? `｜提醒：${q.note}` : ''}`,
        )
        .join('\n');
      parts.push(`### 历次现场答辩沉淀真题（请优先吸收并结合当前 PPT 页码映射）\n${qaSummary}`);
    }
    return parts.join('\n\n').slice(0, 14_000);
  }

  /** Synchronous static prefix block for PPT Studio Agent (index + stance + pending meeting gaps). */
  getStudioPrefixSync(wikiId: string | undefined): string {
    if (!wikiId || !isSafeWikiId(wikiId)) return '';
    const bundle = this.bundles.get(wikiId);
    if (!bundle) {
      void this.ensureBundle(wikiId);
      return '';
    }
    return bundle.studioPrefix;
  }

  /** Static prefix block injected into PPT Studio Agent (index.md + stance-and-redlines.md + pending meeting gaps). */
  async getStudioPrefix(wikiId: string | undefined): Promise<string> {
    const bundle = await this.ensureBundle(wikiId);
    return bundle?.studioPrefix ?? '';
  }

  /** Tool handler for StudioAgent `read_wiki_page(slug)`. */
  async readPageForAgent(wikiId: string | undefined, slug: string): Promise<string> {
    if (!wikiId || !isSafeWikiId(wikiId)) return tr('当前项目尚未关联知识库。');
    const detail = await loadWiki(wikiId);
    if (!detail) return tr('找不到关联的项目知识库。');
    const key = slug.trim().toLowerCase();
    if (key === 'index') {
      const bundle = this.bundles.get(wikiId) ?? buildWikiRecallBundle(detail);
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
      const bundle = this.bundles.get(wiki.id) ?? await this.ensureBundle(wiki.id);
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

  /** Tool handler for StudioAgent `search_wiki(query)`. */
  async searchForAgent(wikiId: string | undefined, query: string): Promise<string> {
    const bundle = await this.ensureBundle(wikiId);
    if (!bundle) return tr('当前项目尚未关联知识库。');
    const { recalledBlock } = recallFromWikiBundle(bundle, query, {
      maxQa: 4,
      maxPages: 6,
      maxChars: 8000,
    });
    return recalledBlock || tr('在知识库中未检索到与「{0}」直接相关的条目。', query);
  }

  // ── Internal Queue & Broadcast ─────────────────────────────

  private enqueue<T>(wikiId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(wikiId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => {});
    this.queues.set(wikiId, tail);
    void tail.finally(() => {
      if (this.queues.get(wikiId) === tail) {
        this.queues.delete(wikiId);
      }
    });
    return next;
  }

  private enqueueChat<T>(wikiId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chatQueues.get(wikiId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => {});
    this.chatQueues.set(wikiId, tail);
    void tail.finally(() => {
      if (this.chatQueues.get(wikiId) === tail) {
        this.chatQueues.delete(wikiId);
      }
    });
    return next;
  }

  private async commit(wiki: WikiDetail): Promise<WikiDetail> {
    if (this.deletedIds.has(wiki.id)) return wiki;
    const saved = await saveWikiDetail(wiki);
    if (this.deletedIds.has(saved.id)) return saved;
    this.bundles.set(saved.id, buildWikiRecallBundle(saved, this.bundles.get(saved.id)));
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
    if (this.deletedIds.has(wiki.id)) return wiki;
    const saved = await this.commit(wiki);
    if (this.deletedIds.has(saved.id)) return saved;
    await appendWikiLog(saved.id, logEntry).catch(() => {});
    if (this.deletedIds.has(saved.id)) return saved;
    const logTail = await readWikiLogTail(saved.id);
    if (logTail !== saved.logTail && !this.deletedIds.has(saved.id)) {
      saved.logTail = logTail;
      if (this.activeWiki?.id === saved.id) {
        this.activeWiki = { ...saved };
        this.changed();
      }
    }
    return saved;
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
