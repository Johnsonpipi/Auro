import { tr } from './i18n';
import { randomBytes } from 'crypto';
import { EventEmitter } from 'events';
import { existsSync } from 'fs';
import { readFile, stat } from 'fs/promises';
import * as path from 'path';
import { readBriefFile } from './brief-reader';
import { upsertBriefFile } from './brief-files';
import { deckTitle, isPdfPath } from './deck-match';
import {
  DeckScriptWorkspaceDisk,
  emptyDeckScriptWorkspace,
  getDeckScriptRevision,
  hasNonEmptyDeckScriptCards,
  loadDeckScriptWorkspace,
  pushDeckScriptRevision,
  saveDeckScriptWorkspace,
  summarizeDeckScriptRevisions,
} from './deck-store';
import { ensureDeckSlideIds } from './deck-sync';
import { renderPdfPageJpeg } from './pdf-image';
import type { PrepService } from './prep-service';
import { pdfPageFor } from './slide-pages';
import { scriptCounts, scriptSize } from './pace';
import { paceSettings } from './settings';
import {
  createStudioInterjectionInbox,
  invalidateStudioAgentSession,
  runStudioAgent,
  type StudioAgentHost,
  type StudioAskContext,
  type StudioInterjectionInbox,
} from './studio-agent';
import type { PrepToStudioPatch } from './studio-service';
import type {
  Deck,
  DeckFocusSlidePayload,
  DeckScriptInterjectParams,
  DeckScriptProgress,
  DeckScriptSendChatParams,
  DeckScriptTurnPayload,
  DeckScriptWorkspaceView,
  DeckTiming,
  PrepState,
  SlideCards,
  SlideScriptRevision,
  SlideScriptRevisionSource,
  SlideTrim,
  StudioAgentStep,
  StudioChatMessage,
  StudioChatSession,
  StudioChatSessionSummary,
  StudioGenerateScriptsOptions,
  StudioGenerateScriptsResult,
  StudioMessageAttachment,
  StudioProject,
  StudioScriptRewriteAction,
  StudioSlide,
  StudioTurnUndoInfo,
} from './types';

const MAX_UNDO_SNAPSHOTS_PER_SESSION = 8;
const MAX_INLINE_IMAGE_BYTES = 4 * 1024 * 1024;

interface DeckSlideUndoEntry {
  id: string;
  index: number;
  cards?: SlideCards;
  edited?: boolean;
  trim?: SlideTrim;
  status: Deck['slides'][number]['status'];
}

interface DeckTurnUndoSnapshot {
  messageId: string;
  slides: DeckSlideUndoEntry[];
  timing?: DeckTiming;
  timingChanged: boolean;
  changedSlides: number;
  mutatedSlideIds: string[];
  postTurnMutationVersion: number;
  reverted?: boolean;
}

export type DeckPdfPageRenderer = typeof renderPdfPageJpeg;

export interface DeckScriptServiceOptions {
  agentRunner?: typeof runStudioAgent;
  pdfPageRenderer?: DeckPdfPageRenderer;
}

function newId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function undoBucketKey(deckId: string, sessionId?: string): string {
  return `${deckId}:${sessionId || 'script-default'}`;
}

function deriveSessionTitle(messages: StudioChatMessage[], fallback = tr('讲稿对话')): string {
  const firstUser = messages.find((m) => m.role === 'user' && m.text.trim());
  if (!firstUser) return fallback;
  const cleaned = firstUser.text.replace(/\s+/g, ' ').trim();
  return cleaned.length > 26 ? `${cleaned.slice(0, 26)}…` : cleaned;
}

function summarizeSessions(sessions: StudioChatSession[]): StudioChatSessionSummary[] {
  return sessions.map((s) => {
    const totalTokens = s.messages.reduce((sum, m) => sum + (m.usage?.totalTokens ?? 0), 0);
    return {
      id: s.id,
      title: s.title || deriveSessionTitle(s.messages),
      channel: 'script',
      messageCount: s.messages.length,
      ...(totalTokens > 0 ? { totalTokens } : {}),
      updatedAt: s.updatedAt,
    };
  });
}

function parseImageDataUrl(dataUrl: string): { mimeType: string; data: string } | null {
  const m = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl.trim());
  if (!m) return null;
  return { mimeType: m[1].toLowerCase(), data: m[2] };
}

function imageMimeFromExt(filePath: string): string | null {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  return null;
}

function newUserMessage(
  text: string,
  extra?: Partial<Pick<StudioChatMessage, 'refTarget' | 'attachments'>>,
): StudioChatMessage {
  return {
    id: newId('dsm'),
    role: 'user',
    text,
    createdAt: new Date().toISOString(),
    ...extra,
  };
}

function newErrorMessage(text: string): StudioChatMessage {
  return {
    id: newId('dsm'),
    role: 'assistant',
    kind: 'error',
    text,
    createdAt: new Date().toISOString(),
  };
}

/**
 * Manages the Studio-unified Script Workbench backend for imported external PPTX / PDF decks
 * (stored on top of `PrepService` / `Deck`, with sidecar persistence in `decks/<id>/script-workspace.json`).
 *
 * Emits:
 * - `'changed'` -> `DeckScriptWorkspaceView`
 * - `'turn'` -> `DeckScriptTurnPayload`
 * - `'focus-slide'` -> `DeckFocusSlidePayload`
 */
export class DeckScriptService extends EventEmitter {
  private readonly prep: PrepService;
  private readonly agentRunner: typeof runStudioAgent;
  private readonly pdfPageRenderer: DeckPdfPageRenderer;

  private activeDeckId: string | null = null;
  private workspace: DeckScriptWorkspaceDisk = emptyDeckScriptWorkspace();
  private workspaceLoaded = false;
  private loadSeq = 0;

  private chatRunning = false;
  private stopRequested = false;
  private activeTurn: StudioChatMessage | null = null;
  private activeInterjectionInbox: StudioInterjectionInbox | null = null;
  private activeRunDone: Promise<void> | null = null;
  private progress: DeckScriptProgress | null = null;

  private turnUndoSnapshots = new Map<string, Map<string, DeckTurnUndoSnapshot>>();
  private deletedDeckIds = new Set<string>();

  constructor(prep: PrepService, opts?: DeckScriptServiceOptions) {
    super();
    this.prep = prep;
    this.agentRunner = opts?.agentRunner ?? runStudioAgent;
    this.pdfPageRenderer = opts?.pdfPageRenderer ?? renderPdfPageJpeg;

    this.prep.setScriptRevisionRecorder(async (deckId, slideId, cards, reason, source, cardsEdited) => {
      await this.recordExternalRevision(deckId, slideId, cards, reason, source, cardsEdited);
    });

    this.prep.on('changed', () => {
      const nextId = this.prep.deck?.id ?? null;
      if (nextId !== this.activeDeckId) {
        void this.syncActiveDeck(nextId);
      } else if (this.workspaceLoaded) {
        // Keep `running` flag synchronized with PrepService's mutex state.
        this.emitChanged();
      }
    });

    if (this.prep.deck?.id) {
      void this.syncActiveDeck(this.prep.deck.id);
    }
  }

  get isBusy(): boolean {
    return this.chatRunning;
  }

  reloadAfterStorageCleanup(): void {
    if (this.chatRunning) return;
    this.turnUndoSnapshots.clear();
    this.activeTurn = null;
    this.progress = null;
    const nextId = this.prep.deck?.id ?? null;
    if (!nextId) {
      this.activeDeckId = null;
      this.workspace = emptyDeckScriptWorkspace();
      this.workspaceLoaded = false;
      this.emitChanged();
      return;
    }
    void this.syncActiveDeck(nextId);
  }

  private getMutationVersion(deckId: string): number {
    if (this.prep.deck?.id === deckId) {
      return this.prep.deck.stateRevision ?? 0;
    }
    return 0;
  }

  private async syncActiveDeck(deckId: string | null): Promise<void> {
    const seq = ++this.loadSeq;
    this.activeTurn = null;
    this.progress = null;
    if (!deckId) {
      this.activeDeckId = null;
      this.workspace = emptyDeckScriptWorkspace();
      this.workspaceLoaded = true;
      this.emitChanged();
      return;
    }
    this.deletedDeckIds.delete(deckId);
    this.activeDeckId = deckId;
    this.workspace = emptyDeckScriptWorkspace();
    this.workspaceLoaded = false;
    const loaded = await loadDeckScriptWorkspace(deckId).catch(() => emptyDeckScriptWorkspace());
    if (seq !== this.loadSeq || this.prep.deck?.id !== deckId) return;
    this.workspace = loaded;
    this.workspaceLoaded = true;
    this.emitChanged();
  }

  private async ensureWorkspaceLoaded(deckId: string): Promise<DeckScriptWorkspaceDisk> {
    if (this.activeDeckId === deckId && this.workspaceLoaded) {
      return this.workspace;
    }
    const seq = ++this.loadSeq;
    const loaded = await loadDeckScriptWorkspace(deckId).catch(() => emptyDeckScriptWorkspace());
    if (seq === this.loadSeq && this.prep.deck?.id === deckId) {
      this.deletedDeckIds.delete(deckId);
      this.activeDeckId = deckId;
      this.workspace = loaded;
      this.workspaceLoaded = true;
      return this.workspace;
    }
    return loaded;
  }

  private getActiveSession(ws: DeckScriptWorkspaceDisk): StudioChatSession | null {
    if (ws.sessions.length === 0) return null;
    if (ws.activeSessionId) {
      const found = ws.sessions.find((s) => s.id === ws.activeSessionId);
      if (found) return found;
    }
    return ws.sessions[ws.sessions.length - 1] ?? null;
  }

  private ensureActiveSession(ws: DeckScriptWorkspaceDisk): StudioChatSession {
    const existing = this.getActiveSession(ws);
    if (existing) {
      ws.activeSessionId = existing.id;
      return existing;
    }
    const now = new Date().toISOString();
    const session: StudioChatSession = {
      id: newId('dss'),
      channel: 'script',
      title: tr('讲稿对话'),
      createdAt: now,
      updatedAt: now,
      messages: [],
    };
    ws.sessions.push(session);
    ws.activeSessionId = session.id;
    return session;
  }

  private async recordExternalRevision(
    deckId: string,
    slideId: string,
    cards: SlideCards,
    reason: string,
    source: SlideScriptRevisionSource,
    cardsEdited?: boolean,
  ): Promise<void> {
    if (!deckId || !slideId || this.deletedDeckIds.has(deckId)) return;
    if (!hasNonEmptyDeckScriptCards(cards)) return;

    const isCurrent = this.activeDeckId === deckId && this.workspaceLoaded;
    const ws = isCurrent ? this.workspace : await loadDeckScriptWorkspace(deckId).catch(() => emptyDeckScriptWorkspace());
    const pushed = pushDeckScriptRevision(ws, slideId, {
      revId: newId('dsr'),
      createdAt: new Date().toISOString(),
      reason,
      source,
      cards: cloneJson(cards),
      ...(cardsEdited ? { cardsEdited: true } : {}),
    });
    if (!pushed) return;

    await saveDeckScriptWorkspace(deckId, ws, { requireDeckDir: true }).catch(() => {});
    if (this.activeDeckId === deckId) {
      this.workspace = ws;
      this.workspaceLoaded = true;
      this.emitChanged();
    }
  }

  private buildUndoableTurns(deckId: string, sessionId?: string): Record<string, StudioTurnUndoInfo> | undefined {
    const map = this.turnUndoSnapshots.get(undoBucketKey(deckId, sessionId));
    if (!map || map.size === 0) return undefined;
    const currentVersion = this.getMutationVersion(deckId);
    const out: Record<string, StudioTurnUndoInfo> = {};
    for (const [msgId, snap] of map.entries()) {
      out[msgId] = {
        changedSlides: snap.changedSlides,
        ...(snap.reverted ? { reverted: true } : {}),
        ...(!snap.reverted && currentVersion !== snap.postTurnMutationVersion ? { diverged: true } : {}),
      };
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }

  private recordTurnUndoSnapshot(deckId: string, sessionId: string, snapshot: DeckTurnUndoSnapshot): void {
    const key = undoBucketKey(deckId, sessionId);
    let map = this.turnUndoSnapshots.get(key);
    if (!map) {
      map = new Map();
      this.turnUndoSnapshots.set(key, map);
    }
    map.set(snapshot.messageId, snapshot);
    while (map.size > MAX_UNDO_SNAPSHOTS_PER_SESSION) {
      const oldestKey = map.keys().next().value as string | undefined;
      if (!oldestKey) break;
      map.delete(oldestKey);
    }
  }

  private buildStateSnapshot(): DeckScriptWorkspaceView {
    const deck = this.prep.deck;
    if (!deck || this.activeDeckId !== deck.id) {
      return {
        deckId: deck?.id ?? null,
        messages: [],
        sessions: [],
        scriptRevisions: {},
        running: this.prep.isRunning || this.chatRunning,
        canInterject: false,
        activeTurn: null,
        progress: null,
      };
    }
    const activeSession = this.getActiveSession(this.workspace);
    const undoableTurns = this.buildUndoableTurns(deck.id, activeSession?.id);
    return {
      deckId: deck.id,
      ...(activeSession ? { activeSessionId: activeSession.id } : {}),
      messages: activeSession ? [...activeSession.messages] : [],
      sessions: summarizeSessions(this.workspace.sessions),
      scriptRevisions: summarizeDeckScriptRevisions(this.workspace),
      ...(undoableTurns ? { undoableTurns } : {}),
      running: this.prep.isRunning || this.chatRunning,
      canInterject: Boolean(
        this.chatRunning && this.activeInterjectionInbox && !this.activeInterjectionInbox.isClosed,
      ),
      activeTurn: this.activeTurn,
      progress: this.progress,
    };
  }

  private emitChanged(): void {
    this.emit('changed', this.buildStateSnapshot());
  }

  private emitTurn(deckId: string, sessionId: string, message: StudioChatMessage | null): void {
    this.activeTurn = message;
    const payload: DeckScriptTurnPayload = { deckId, sessionId, message };
    this.emit('turn', payload);
  }

  async getState(): Promise<DeckScriptWorkspaceView> {
    const deck = this.prep.deck;
    if (!deck) {
      return this.buildStateSnapshot();
    }
    await this.ensureWorkspaceLoaded(deck.id);
    return this.buildStateSnapshot();
  }

  private projectDeckToStudioProject(deck: Deck, sessionId: string): StudioProject {
    ensureDeckSlideIds(deck.slides);
    const now = deck.updatedAt || new Date().toISOString();
    const slides: StudioSlide[] = deck.slides.map((ds) => ({
      id: ds.id!,
      chapter: '',
      title: ds.title || tr('第 {0} 页', ds.index),
      conclusion: '',
      layoutId: 'external',
      budgetSec: deck.timing?.slides[ds.index]?.budgetSec ?? 60,
      sectionHtml: '',
      cards: ds.cards ? cloneJson(ds.cards) : undefined,
      cardsEdited: ds.edited,
      status: ds.status === 'generating' ? 'generating' : ds.status === 'error' ? 'error' : 'done',
      ...(ds.hidden ? { skip: true } : {}),
    }));

    return {
      id: deck.id,
      kind: 'deck',
      title: deckTitle(deck.name),
      createdAt: now,
      updatedAt: now,
      phase: 'ready',
      deckVersion: 1,
      stateRevision: this.getMutationVersion(deck.id),
      brief: deck.brief
        ? {
            background: deck.brief.background,
            notes: deck.brief.notes,
            files: [...deck.brief.files],
          }
        : { background: '', notes: '', files: [] },
      ...(deck.wikiId ? { wikiId: deck.wikiId } : {}),
      slides,
      revisions: {},
      messages: [],
      sessions: [],
      activeScriptSessionId: sessionId,
    };
  }

  private slideCardSnapshotKey(cards: SlideCards | undefined, edited: boolean | undefined): string {
    return JSON.stringify({ cards: cards ?? null, edited: Boolean(edited) });
  }

  private syncStudioSlidesBackToDeck(
    deck: Deck,
    project: StudioProject,
    mutatedSlideIds: Set<string>,
    lastSyncedSnapshots: Map<string, string>,
  ): void {
    const cardsByStudioSlideId: Record<string, { cards: SlideCards; edited?: boolean }> = {};
    for (let i = 0; i < deck.slides.length; i += 1) {
      const ds = deck.slides[i];
      const ps = project.slides[i];
      if (!ps) continue;
      const projSnap = this.slideCardSnapshotKey(ps.cards, ps.cardsEdited);
      const prevSyncedSnap = lastSyncedSnapshots.get(ps.id);
      if (prevSyncedSnap !== undefined && projSnap === prevSyncedSnap) {
        // Untouched by the agent: preserve any concurrent manual edits on `deck.slides[i]`
        // and mirror them back into `project.slides[i]` so later reads see the fresh state.
        ps.cards = ds.cards ? cloneJson(ds.cards) : undefined;
        ps.cardsEdited = ds.edited;
        lastSyncedSnapshots.set(ps.id, this.slideCardSnapshotKey(ps.cards, ps.cardsEdited));
        continue;
      }
      if (JSON.stringify(ds.cards ?? null) !== JSON.stringify(ps.cards ?? null) || ds.edited !== ps.cardsEdited) {
        if (ps.cards) {
          ds.cards = cloneJson(ps.cards);
          ds.status = 'done';
          ds.error = undefined;
        }
        ds.edited = Boolean(ps.cardsEdited);
        if (ds.id) mutatedSlideIds.add(ds.id);
        const studioSid = deck.studio?.slideIds?.[i];
        if (studioSid && ds.cards) {
          cardsByStudioSlideId[studioSid] = { cards: ds.cards, edited: Boolean(ds.edited) };
        }
      }
      lastSyncedSnapshots.set(ps.id, this.slideCardSnapshotKey(ps.cards, ps.cardsEdited));
    }
    if (deck.studio?.studioId && Object.keys(cardsByStudioSlideId).length > 0) {
      this.prep.writebackStudioPatch(deck, { cardsBySlideId: cardsByStudioSlideId });
    }
  }

  private syncDeckSlidesIntoProject(
    deck: Deck,
    project: StudioProject,
    lastSyncedSnapshots?: Map<string, string>,
  ): void {
    for (let i = 0; i < deck.slides.length; i += 1) {
      const ds = deck.slides[i];
      const ps = project.slides[i];
      if (!ps) continue;
      ps.cards = ds.cards ? cloneJson(ds.cards) : undefined;
      ps.cardsEdited = ds.edited;
      ps.budgetSec = deck.timing?.slides[ds.index]?.budgetSec ?? ps.budgetSec;
      ps.status = ds.status === 'generating' ? 'generating' : ds.status === 'error' ? 'error' : 'done';
      lastSyncedSnapshots?.set(ps.id, this.slideCardSnapshotKey(ps.cards, ps.cardsEdited));
    }
  }

  private resolvePdfPathForDeck(deck: Deck): string {
    const companion = this.prep.deckPdfPath(deck);
    if (existsSync(companion)) return companion;
    if (isPdfPath(deck.sourcePath) && existsSync(deck.sourcePath)) return deck.sourcePath;
    return companion;
  }

  private createExternalDeckAgentHost(
    deck: Deck,
    sessionId: string,
    mutatedSlideIds: Set<string>,
    timingMutatedSlideIds: Set<string>,
  ): StudioAgentHost {
    const project = this.projectDeckToStudioProject(deck, sessionId);
    const lastSyncedSnapshots = new Map<string, string>();
    for (const ps of project.slides) {
      lastSyncedSnapshots.set(ps.id, this.slideCardSnapshotKey(ps.cards, ps.cardsEdited));
    }
    const wiki = this.prep.getWikiService();

    return {
      project,
      externalDeckMeta: {
        sourceKind: isPdfPath(deck.sourcePath) ? 'pdf' : 'ppt',
        fileName: deck.name,
        hasTiming: Boolean(deck.timing && deck.timing.talkSec > 0),
        talkSec: deck.timing?.talkSec,
        qaSec: deck.timing?.qaSec,
      },
      readSlideContext: (slideIndex) => {
        const ds = deck.slides[slideIndex];
        if (!ds) return null;
        return {
          text: ds.text,
          notes: ds.notes,
          trim: ds.trim,
          hidden: ds.hidden,
          hasVisualPage: pdfPageFor(deck.slides, ds) !== null,
        };
      },
      updateSlideTrim: (slideIndex, trim) => {
        const ds = deck.slides[slideIndex];
        if (!ds) return;
        ds.trim = { priority: trim.priority, brief: trim.brief.trim(), edited: true };
        if (ds.id) mutatedSlideIds.add(ds.id);
      },
      updateSlideBudget: (slideIndex, budgetSec) => {
        const ds = deck.slides[slideIndex];
        if (!ds) return;
        this.prep.applySlideBudget(deck, ds.index, budgetSec);
        if (ds.id) timingMutatedSlideIds.add(ds.id);
      },
      pushScriptRevision: (projSlide, reason, source = 'agent') => {
        const ds = deck.slides.find((s) => s.id === projSlide.id);
        if (!ds?.id || !ds.cards || !hasNonEmptyDeckScriptCards(ds.cards)) return;
        pushDeckScriptRevision(this.workspace, ds.id, {
          revId: newId('dsr'),
          createdAt: new Date().toISOString(),
          reason,
          source,
          cards: cloneJson(ds.cards),
          ...(ds.edited ? { cardsEdited: true } : {}),
        });
      },
      saveProject: async () => {
        this.syncStudioSlidesBackToDeck(deck, project, mutatedSlideIds, lastSyncedSnapshots);
        await this.prep.saveDeckNow(deck);
        project.stateRevision = this.getMutationVersion(deck.id);
        if (!this.deletedDeckIds.has(deck.id)) {
          await saveDeckScriptWorkspace(deck.id, this.workspace, { requireDeckDir: true });
        }
        this.prep.emitChanged();
      },
      writeDeckAndSyncCanvas: async () => {
        // No-op for external decks (read-only original PPTX/PDF).
      },
      pushRevision: () => {
        // No-op: external decks have no HTML slide revisions.
      },
      focusSlide: (slideIndex) => {
        const payload: DeckFocusSlidePayload = { deckId: deck.id, slideIndex };
        this.emit('focus-slide', payload);
      },
      setProgress: (prog) => {
        this.progress = prog
          ? { stage: prog.stage, text: prog.label, done: prog.done, total: prog.total }
          : null;
        this.emitChanged();
      },
      emitStateChanged: async () => {
        this.emitChanged();
      },
      inspectDeck: async () => {
        throw new Error(tr('外部导入演示文稿为只读原稿，不支持 HTML 版面质检。'));
      },
      captureSlideScreenshot: async (slideIndex) => {
        const ds = deck.slides[slideIndex];
        if (!ds) {
          throw new Error(tr('页码 P{0} 不存在', slideIndex + 1));
        }
        const pageNum = pdfPageFor(deck.slides, ds);
        if (pageNum === null) {
          throw new Error(tr('P{0} 是隐藏页，没有对应的渲染页面图像', slideIndex + 1));
        }
        const pdfPath = this.resolvePdfPathForDeck(deck);
        const base64Jpeg = await this.pdfPageRenderer(pdfPath, pageNum, {
          maxEdge: 1280,
          quality: 0.8,
        });
        if (!base64Jpeg) {
          throw new Error(tr('无法渲染 P{0} 的页面截图（请确认已导出伴生 PDF）', slideIndex + 1));
        }
        return {
          slideIndex,
          slideLabel: `P${String(slideIndex + 1).padStart(2, '0')}`,
          width: 1280,
          height: 720,
          mimeType: 'image/jpeg',
          base64Jpeg,
        };
      },
      generateSlotImages: async () => {
        throw new Error(tr('外部导入演示文稿不支持画布 AI 配图生成。'));
      },
      generateDeckScripts: async (opts, signal) => {
        const effectiveSignal = signal ?? new AbortController().signal;
        const res = await this.prep.runDeckScriptsInternal(deck, opts ?? {}, effectiveSignal, true);
        for (const num of res.completedSlideNumbers ?? []) {
          const ds = deck.slides[num - 1];
          if (ds?.id) mutatedSlideIds.add(ds.id);
        }
        this.syncDeckSlidesIntoProject(deck, project, lastSyncedSnapshots);
        project.stateRevision = this.getMutationVersion(deck.id);
        if (!this.deletedDeckIds.has(deck.id)) {
          await saveDeckScriptWorkspace(deck.id, this.workspace, { requireDeckDir: true }).catch(() => {});
        }
        this.prep.emitChanged();
        this.emitChanged();
        return res;
      },
      generateSingleSlideFromSpec: async () => {
        throw new Error(tr('外部导入演示文稿不支持生成新幻灯片页面。'));
      },
      getWikiPrefixSync: () => {
        if (!deck.wikiId || !wiki) return '';
        return wiki.getStudioPrefixSync(deck.wikiId);
      },
      readWikiPage: async (slug) =>
        wiki ? wiki.readPageForAgent(deck.wikiId, slug) : tr('当前文稿尚未关联项目知识库。'),
      searchWiki: async (queryOrQueries) =>
        wiki ? wiki.searchForAgent(deck.wikiId, queryOrQueries) : tr('当前文稿尚未关联项目知识库。'),
      readRawSource: async (sourceId, opts) =>
        wiki
          ? wiki.readRawSourceForAgent(deck.wikiId, sourceId, opts)
          : { ok: false, content: '', error: tr('当前文稿尚未关联项目知识库。') },
    };
  }

  async sendChat(params: DeckScriptSendChatParams): Promise<void> {
    const deck = this.prep.deck;
    if (!deck) return;
    if (this.prep.isRunning || this.chatRunning) {
      this.prep.pushNotice('info', tr('当前正在执行任务，请等待完成或先点击停止'));
      return;
    }

    const text = (params.prompt || '').trim();
    const rawAttachments = params.attachments ?? [];
    if (!text && rawAttachments.length === 0) return;

    await this.ensureWorkspaceLoaded(deck.id);
    if (this.prep.deck?.id !== deck.id || this.deletedDeckIds.has(deck.id)) return;

    let resolveDone!: () => void;
    this.activeRunDone = new Promise<void>((r) => {
      resolveDone = r;
    });

    try {
      await this.prep.runExclusive(
        async (signal) => {
          this.chatRunning = true;
          this.stopRequested = false;
          ensureDeckSlideIds(deck.slides);

          const session = this.ensureActiveSession(this.workspace);
          const sessionId = session.id;

          // Process attachments (doc files added to deck.brief.files; images sent inline for vision).
          const displayAttachments: StudioMessageAttachment[] = [];
          const turnUserImages: Array<{ mimeType: string; data: string; name?: string }> = [];
          const failedAttachments: string[] = [];
          let briefChanged = false;
          for (const att of rawAttachments) {
            if (att.kind === 'image') {
              let parsed = att.dataUrl ? parseImageDataUrl(att.dataUrl) : null;
              let failReason = '';
              if (!parsed && att.filePath) {
                const mime = imageMimeFromExt(att.filePath);
                if (!mime) {
                  failReason = tr('不支持的图片格式');
                } else {
                  const st = await stat(att.filePath).catch(() => null);
                  if (!st || !st.isFile() || st.size <= 0) {
                    failReason = tr('文件不存在或为空');
                  } else if (st.size > MAX_INLINE_IMAGE_BYTES) {
                    failReason = tr('图片超过 4MB 上限');
                  } else {
                    const buf = await readFile(att.filePath).catch(() => null);
                    if (buf) parsed = { mimeType: mime, data: buf.toString('base64') };
                    else failReason = tr('读取图片失败');
                  }
                }
              } else if (!parsed) {
                failReason = tr('图片数据无效或超过大小限制');
              }
              if (parsed) {
                turnUserImages.push({ mimeType: parsed.mimeType, data: parsed.data, name: att.name });
                displayAttachments.push({
                  id: att.id,
                  kind: 'image',
                  name: att.name,
                  ...(att.sizeBytes ? { sizeBytes: att.sizeBytes } : {}),
                });
              } else {
                failedAttachments.push(`${att.name || tr('图片')}（${failReason || tr('无法读取')}）`);
              }
            } else if (att.kind === 'doc') {
              const briefFile = att.filePath ? await readBriefFile(att.filePath).catch(() => null) : null;
              if (briefFile) {
                if (!deck.brief) {
                  deck.brief = { background: '', notes: '', files: [] };
                }
                const name = upsertBriefFile(deck.brief.files, briefFile);
                briefChanged = true;
                displayAttachments.push({
                  id: att.id,
                  kind: 'doc',
                  name,
                  ...(att.sizeBytes ? { sizeBytes: att.sizeBytes } : {}),
                });
              } else {
                failedAttachments.push(tr('{0}（读取或解析失败）', att.name || tr('文档')));
              }
            }
          }
          if (displayAttachments.length === 0 && params.messageAttachments?.length) {
            displayAttachments.push(...params.messageAttachments);
          }
          if (failedAttachments.length > 0) {
            this.prep.pushNotice('warning', tr('以下附件未能附带：{0}', failedAttachments.join('；')));
          }
          if (briefChanged) {
            await this.prep.saveDeckNow(deck);
            this.prep.emitChanged();
          }
          if (!text && displayAttachments.length === 0 && turnUserImages.length === 0) {
            return;
          }

          // Resolve ask_user reply context (explicit click or implicit natural follow-up).
          let resolvedAskContext: StudioAskContext | undefined;
          if (params.answerAsk) {
            const targetIdx = session.messages.findIndex(
              (m) => m.id === params.answerAsk!.messageId && m.role === 'assistant',
            );
            const targetMsg = targetIdx >= 0 ? session.messages[targetIdx] : undefined;
            const askStep = targetMsg?.steps?.find(
              (s): s is Extract<StudioAgentStep, { kind: 'ask' }> =>
                s.id === params.answerAsk!.stepId && s.kind === 'ask',
            );
            if (askStep) {
              askStep.answered = params.answerAsk.answer;
              askStep.skipped = Boolean(params.answerAsk.skipped);
              askStep.finishedAt = Date.now();
              let priorUserPrompt: string | undefined;
              for (let i = targetIdx - 1; i >= 0; i -= 1) {
                if (session.messages[i].role === 'user' && session.messages[i].text.trim()) {
                  priorUserPrompt = session.messages[i].text.trim();
                  break;
                }
              }
              resolvedAskContext = {
                question: askStep.question,
                options: askStep.options ?? [],
                selectedOption: params.answerAsk.answer,
                skipped: Boolean(params.answerAsk.skipped),
                priorUserPrompt,
              };
            }
          } else if (!params.truncateFromMessageId && session.messages.length > 0) {
            const lastIdx = session.messages.length - 1;
            const prevMsg = session.messages[lastIdx];
            if (prevMsg?.role === 'assistant') {
              const pendingAsk = [...(prevMsg.steps ?? [])]
                .reverse()
                .find(
                  (s): s is Extract<StudioAgentStep, { kind: 'ask' }> =>
                    s.kind === 'ask' && !s.answered && !s.skipped,
                );
              if (pendingAsk) {
                pendingAsk.answered = text;
                pendingAsk.skipped = false;
                pendingAsk.finishedAt = Date.now();
                let priorUserPrompt: string | undefined;
                for (let i = lastIdx - 1; i >= 0; i -= 1) {
                  if (session.messages[i].role === 'user' && session.messages[i].text.trim()) {
                    priorUserPrompt = session.messages[i].text.trim();
                    break;
                  }
                }
                resolvedAskContext = {
                  question: pendingAsk.question,
                  options: pendingAsk.options ?? [],
                  selectedOption: text,
                  skipped: false,
                  priorUserPrompt,
                };
              }
            }
          }

          if (params.truncateFromMessageId) {
            invalidateStudioAgentSession(deck.id, sessionId);
            const truncIdx = session.messages.findIndex((m) => m.id === params.truncateFromMessageId);
            if (truncIdx >= 0) {
              const removed = session.messages.slice(truncIdx);
              session.messages = session.messages.slice(0, truncIdx);
              const undoMap = this.turnUndoSnapshots.get(undoBucketKey(deck.id, sessionId));
              if (undoMap) {
                for (const rmMsg of removed) undoMap.delete(rmMsg.id);
              }
            }
          }

          // Snapshot pre-turn state so the user can undo the whole assistant turn cleanly.
          const preTurnSlides: DeckSlideUndoEntry[] = deck.slides.map((s) => ({
            id: s.id!,
            index: s.index,
            cards: s.cards ? cloneJson(s.cards) : undefined,
            edited: s.edited,
            trim: s.trim ? cloneJson(s.trim) : undefined,
            status: s.status,
          }));
          const preTurnTiming = deck.timing ? cloneJson(deck.timing) : undefined;
          const mutatedSlideIds = new Set<string>();
          const timingMutatedSlideIds = new Set<string>();

          const userMsgText =
            text ||
            (displayAttachments.length > 0
              ? tr('已附上 {0}', displayAttachments.map((a) => a.name).join('、'))
              : tr('已附上图片'));
          const msgExtra: Partial<Pick<StudioChatMessage, 'refTarget' | 'attachments'>> = {};
          if (params.refTarget) msgExtra.refTarget = params.refTarget;
          if (displayAttachments.length > 0) msgExtra.attachments = displayAttachments;
          session.messages.push(newUserMessage(userMsgText, Object.keys(msgExtra).length > 0 ? msgExtra : undefined));
          session.updatedAt = new Date().toISOString();
          if (session.messages.filter((m) => m.role === 'user').length === 1) {
            session.title = deriveSessionTitle(session.messages, session.title);
          }

          if (!this.deletedDeckIds.has(deck.id)) {
            await saveDeckScriptWorkspace(deck.id, this.workspace, { requireDeckDir: true });
          }

          const inbox = createStudioInterjectionInbox();
          this.activeInterjectionInbox = inbox;
          this.emitChanged();

          if (deck.wikiId) {
            await this.prep.getWikiService()?.ensureBundle(deck.wikiId);
          }

          let reply: StudioChatMessage | null = null;
          try {
            reply = await this.agentRunner({
              host: this.createExternalDeckAgentHost(deck, sessionId, mutatedSlideIds, timingMutatedSlideIds),
              mode: 'chat',
              userPrompt: userMsgText,
              refTarget: params.refTarget,
              activeSlideIndex: params.activeSlideIndex,
              editScope: params.editScope,
              activeStep: 'script',
              chatChannel: 'script',
              scriptOnlyMode: true,
              chatSessionId: sessionId,
              chatMessages: session.messages,
              ...(resolvedAskContext ? { askContext: resolvedAskContext } : {}),
              ...(turnUserImages.length > 0 ? { userImages: turnUserImages } : {}),
              signal,
              interjections: inbox,
              onTurnUpdate: (turn) => {
                this.emitTurn(deck.id, sessionId, turn);
              },
            });
          } catch (err) {
            if (signal.aborted || this.stopRequested) {
              reply = {
                id: newId('dsm'),
                role: 'assistant',
                kind: 'chat',
                text: tr('已按指示停止当前讲稿助手执行。已完成的部分已保留在工作区中。'),
                createdAt: new Date().toISOString(),
              };
            } else {
              reply = newErrorMessage(tr('执行失败：{0}', errorMessage(err)));
            }
          } finally {
            inbox.close();
            this.activeInterjectionInbox = null;
            this.emitTurn(deck.id, sessionId, null);
            this.progress = null;
            this.chatRunning = false;
          }

          if (reply && !this.deletedDeckIds.has(deck.id)) {
            session.messages.push(reply);
            session.updatedAt = new Date().toISOString();

            const timingChanged = JSON.stringify(preTurnTiming ?? null) !== JSON.stringify(deck.timing ?? null);
            if (mutatedSlideIds.size > 0 || timingChanged) {
              const postVersion = this.getMutationVersion(deck.id);
              const affectedSlideCount = new Set([...mutatedSlideIds, ...timingMutatedSlideIds]).size;
              this.recordTurnUndoSnapshot(deck.id, sessionId, {
                messageId: reply.id,
                slides: preTurnSlides,
                timing: preTurnTiming,
                timingChanged,
                changedSlides: Math.max(affectedSlideCount, timingChanged ? 1 : 0),
                mutatedSlideIds: [...mutatedSlideIds],
                postTurnMutationVersion: postVersion,
              });
            }

            await saveDeckScriptWorkspace(deck.id, this.workspace, { requireDeckDir: true });
            this.emitChanged();
          }
        },
        { notifyError: false },
      );
    } finally {
      this.chatRunning = false;
      this.stopRequested = false;
      this.activeInterjectionInbox?.close();
      this.activeInterjectionInbox = null;
      this.activeTurn = null;
      this.progress = null;
      this.activeRunDone = null;
      resolveDone();
      this.emitChanged();
    }
  }

  async interject(params: DeckScriptInterjectParams): Promise<{ queued: boolean }> {
    const text = (params.text || '').trim();
    if (!text || this.stopRequested) return { queued: false };

    if (this.chatRunning && this.activeInterjectionInbox && !this.activeInterjectionInbox.isClosed) {
      const item = this.activeInterjectionInbox.enqueue({
        text,
        refTarget: params.refTarget,
      });
      if (item) {
        return { queued: true };
      }
    }

    if (this.chatRunning && this.activeRunDone && !this.stopRequested) {
      await this.activeRunDone;
    }

    if (this.stopRequested) return { queued: false };

    if (!this.prep.isRunning && !this.chatRunning) {
      await this.sendChat({
        prompt: text,
        refTarget: params.refTarget,
        activeSlideIndex: params.activeSlideIndex,
        editScope: params.editScope,
      });
    }
    return { queued: false };
  }

  stop(): void {
    if (this.chatRunning) {
      this.stopRequested = true;
    }
    this.activeInterjectionInbox?.close();
    this.prep.stop();
  }

  async createChatSession(title?: string): Promise<{ sessionId: string } | null> {
    const deck = this.prep.deck;
    if (!deck || this.prep.isRunning || this.chatRunning) return null;
    await this.ensureWorkspaceLoaded(deck.id);
    if (this.deletedDeckIds.has(deck.id)) return null;

    const existing = this.getActiveSession(this.workspace);
    if (existing && existing.messages.length === 0) {
      if (title?.trim()) {
        existing.title = title.trim();
        await saveDeckScriptWorkspace(deck.id, this.workspace, { requireDeckDir: true });
        this.emitChanged();
      }
      invalidateStudioAgentSession(deck.id, existing.id);
      return { sessionId: existing.id };
    }

    const now = new Date().toISOString();
    const next: StudioChatSession = {
      id: newId('dss'),
      channel: 'script',
      title: title?.trim() || tr('新对话'),
      createdAt: now,
      updatedAt: now,
      messages: [],
    };
    this.workspace.sessions.push(next);
    this.workspace.activeSessionId = next.id;
    invalidateStudioAgentSession(deck.id, next.id);
    await saveDeckScriptWorkspace(deck.id, this.workspace, { requireDeckDir: true });
    this.prep.pushNotice('success', tr('已开启新讲稿对话，当前各页讲稿与修订记录保持不变'));
    this.emitChanged();
    return { sessionId: next.id };
  }

  async switchChatSession(sessionId: string): Promise<void> {
    const deck = this.prep.deck;
    if (!deck || !sessionId || this.prep.isRunning || this.chatRunning) return;
    await this.ensureWorkspaceLoaded(deck.id);
    const target = this.workspace.sessions.find((s) => s.id === sessionId);
    if (!target || this.workspace.activeSessionId === target.id) return;
    this.workspace.activeSessionId = target.id;
    await saveDeckScriptWorkspace(deck.id, this.workspace, { requireDeckDir: true });
    this.emitChanged();
  }

  async deleteChatSession(sessionId: string): Promise<void> {
    const deck = this.prep.deck;
    if (!deck || !sessionId || this.prep.isRunning || this.chatRunning) return;
    await this.ensureWorkspaceLoaded(deck.id);
    const beforeLen = this.workspace.sessions.length;
    this.workspace.sessions = this.workspace.sessions.filter((s) => s.id !== sessionId);
    if (this.workspace.sessions.length === beforeLen) return;

    invalidateStudioAgentSession(deck.id, sessionId);
    this.turnUndoSnapshots.delete(undoBucketKey(deck.id, sessionId));

    if (this.workspace.activeSessionId === sessionId) {
      if (this.workspace.sessions.length > 0) {
        const nextActive = [...this.workspace.sessions].sort((a, b) =>
          b.updatedAt.localeCompare(a.updatedAt),
        )[0];
        this.workspace.activeSessionId = nextActive.id;
      } else {
        this.workspace.activeSessionId = undefined;
      }
    }

    await saveDeckScriptWorkspace(deck.id, this.workspace, { requireDeckDir: true });
    this.emitChanged();
  }

  async undoTurn(messageId: string): Promise<boolean> {
    const deck = this.prep.deck;
    if (!deck || !messageId || this.prep.isRunning || this.chatRunning) return false;
    await this.ensureWorkspaceLoaded(deck.id);
    ensureDeckSlideIds(deck.slides);

    const activeSession = this.getActiveSession(this.workspace);
    const map = this.turnUndoSnapshots.get(undoBucketKey(deck.id, activeSession?.id));
    const snap = map?.get(messageId);
    if (!snap || snap.reverted) {
      this.prep.pushNotice('info', tr('本轮修改暂无可撤回的快照'));
      return false;
    }

    const diverged = this.getMutationVersion(deck.id) !== snap.postTurnMutationVersion;
    const snapById = new Map(snap.slides.map((s) => [s.id, s] as const));
    const targetIds = new Set(snap.mutatedSlideIds);

    let restoredCount = 0;
    const cardsByStudioSlideId: Record<string, { cards: SlideCards; edited?: boolean }> = {};

    for (let i = 0; i < deck.slides.length; i += 1) {
      const ds = deck.slides[i];
      if (!ds.id || !targetIds.has(ds.id)) continue;
      const prev = snapById.get(ds.id);
      if (!prev) continue;

      const cardsDiff = JSON.stringify(ds.cards ?? null) !== JSON.stringify(prev.cards ?? null);
      const trimDiff = JSON.stringify(ds.trim ?? null) !== JSON.stringify(prev.trim ?? null);
      if (!cardsDiff && !trimDiff && ds.edited === prev.edited) continue;

      if (cardsDiff && ds.cards && hasNonEmptyDeckScriptCards(ds.cards)) {
        pushDeckScriptRevision(this.workspace, ds.id, {
          revId: newId('dsr'),
          createdAt: new Date().toISOString(),
          reason: tr('撤回本轮改动前快照'),
          source: 'restore',
          cards: cloneJson(ds.cards),
          ...(ds.edited ? { cardsEdited: true } : {}),
        });
      }

      ds.cards = prev.cards ? cloneJson(prev.cards) : undefined;
      ds.edited = prev.edited;
      ds.trim = prev.trim ? cloneJson(prev.trim) : undefined;
      ds.status = prev.status;
      restoredCount += 1;

      const studioSid = deck.studio?.slideIds?.[i];
      if (studioSid && ds.cards) {
        cardsByStudioSlideId[studioSid] = { cards: ds.cards, edited: Boolean(ds.edited) };
      }
    }

    let timingRestored = false;
    if (
      snap.timingChanged &&
      !diverged &&
      JSON.stringify(deck.timing ?? null) !== JSON.stringify(snap.timing ?? null)
    ) {
      deck.timing = snap.timing ? cloneJson(snap.timing) : undefined;
      timingRestored = true;
    }

    snap.reverted = true;
    invalidateStudioAgentSession(deck.id, activeSession?.id);

    await this.prep.saveDeckNow(deck);
    await saveDeckScriptWorkspace(deck.id, this.workspace, { requireDeckDir: true });

    if (deck.studio?.studioId) {
      const patch: PrepToStudioPatch = {};
      if (Object.keys(cardsByStudioSlideId).length > 0) patch.cardsBySlideId = cardsByStudioSlideId;
      if (timingRestored && deck.timing) {
        const budgetPatch = this.prep.studioBudgetsPatchOf(deck);
        if (budgetPatch) {
          Object.assign(patch, budgetPatch);
        } else {
          patch.talkSec = deck.timing.talkSec;
          patch.qaSec = deck.timing.qaSec;
        }
      }
      if (Object.keys(patch).length > 0) {
        this.prep.writebackStudioPatch(deck, patch);
      }
    }

    this.prep.pushNotice(
      'success',
      restoredCount > 0
        ? tr('已撤回本轮修改（恢复 {0} 页讲稿{1}）', restoredCount, diverged ? tr('，保留后续其他页的手动修改') : '')
        : timingRestored
          ? tr('已撤回本轮配速调整')
          : tr('后续已手动调整过配速，已保留当前时长设置'),
    );
    this.prep.emitChanged();
    this.emitChanged();
    return true;
  }

  async getScriptRevision(slideId: string, revisionId: string): Promise<SlideScriptRevision | null> {
    const deck = this.prep.deck;
    if (!deck || !slideId || !revisionId) return null;
    await this.ensureWorkspaceLoaded(deck.id);
    const inMem = (this.workspace.scriptRevisions[slideId] ?? []).find((r) => r.revId === revisionId);
    if (inMem) return cloneJson(inMem);
    return getDeckScriptRevision(deck.id, slideId, revisionId);
  }

  async restoreScriptRevision(slideId: string, revisionId: string): Promise<boolean> {
    const deck = this.prep.deck;
    if (!deck || !slideId || !revisionId || this.prep.isRunning || this.chatRunning) return false;
    await this.ensureWorkspaceLoaded(deck.id);
    ensureDeckSlideIds(deck.slides);

    const slidePos = deck.slides.findIndex((s) => s.id === slideId);
    if (slidePos < 0) return false;
    const slide = deck.slides[slidePos];

    const targetRev = (this.workspace.scriptRevisions[slideId] ?? []).find((r) => r.revId === revisionId);
    if (!targetRev) return false;

    if (slide.cards && hasNonEmptyDeckScriptCards(slide.cards)) {
      pushDeckScriptRevision(this.workspace, slideId, {
        revId: newId('dsr'),
        createdAt: new Date().toISOString(),
        reason: tr('回退前快照'),
        source: 'restore',
        cards: cloneJson(slide.cards),
        ...(slide.edited ? { cardsEdited: true } : {}),
      });
    }

    slide.cards = cloneJson(targetRev.cards);
    slide.edited = Boolean(targetRev.cardsEdited);
    slide.status = 'done';
    slide.error = undefined;

    await this.prep.saveDeckNow(deck);
    await saveDeckScriptWorkspace(deck.id, this.workspace, { requireDeckDir: true });

    if (deck.studio?.studioId) {
      const studioSid = deck.studio.slideIds?.[slidePos];
      this.prep.writebackStudioPatch(deck, {
        slideId: studioSid,
        slideIndex: slidePos,
        cards: slide.cards,
        cardsEdited: Boolean(slide.edited),
      });
    }

    this.prep.pushNotice('success', tr('已恢复 P{0} 讲稿历史版本', String(slidePos + 1).padStart(2, '0')));
    this.prep.emitChanged();
    this.emitChanged();
    return true;
  }

  async rewriteSlideCards(
    slideIndex: number,
    action: StudioScriptRewriteAction,
    customInstruction?: string,
  ): Promise<boolean> {
    const deck = this.prep.deck;
    if (!deck) return false;
    if (this.prep.isRunning || this.chatRunning) {
      this.prep.pushNotice('info', tr('当前正在执行任务，请等待完成或先点击停止'));
      return false;
    }
    const deckId = deck.id;
    const targetSlide = deck.slides[slideIndex];
    if (!targetSlide) return false;

    const actionLabels: Record<StudioScriptRewriteAction, string> = {
      align: tr('对齐画布重写讲稿'),
      shorten: tr('精简口播讲稿'),
      expand: tr('充实口播论据'),
      punchy: tr('打磨高管结论口吻'),
      transition: tr('重写翻页过渡语'),
      custom: tr('按指令改写讲稿'),
    };

    await this.ensureWorkspaceLoaded(deckId);
    if (this.prep.isRunning || this.chatRunning || this.prep.deck?.id !== deckId || this.deletedDeckIds.has(deckId)) {
      return false;
    }
    const session = this.ensureActiveSession(this.workspace);
    const sessionId = session.id;
    const pad = String(slideIndex + 1).padStart(2, '0');
    const beforeScript = targetSlide.cards?.verbatim.script ?? '';
    const startedAt = Date.now();
    const turnId = newId('dsm');
    const stepId = newId('dst');
    const makeStep = (
      status: 'running' | 'done',
      detail: string,
      diff?: { before: string; after: string },
      finishedAt?: number,
    ): StudioAgentStep => ({
      id: stepId,
      kind: 'tool',
      toolName: 'edit_slide_scripts',
      title: `P${pad} ${actionLabels[action]}`,
      detail,
      status,
      slideIndex,
      startedAt,
      ...(finishedAt ? { finishedAt } : {}),
      ...(diff ? { diff } : {}),
    });

    this.emitTurn(deckId, sessionId, {
      id: turnId,
      role: 'assistant',
      text: '',
      createdAt: new Date(startedAt).toISOString(),
      startedAt,
      streaming: true,
      kind: 'chat',
      trigger: 'system',
      runStatus: 'running',
      steps: [makeStep('running', tr('正在对照 P{0}《{1}》内容重写…', pad, targetSlide.title || tr('第 {0} 页', slideIndex + 1)))],
    });

    try {
      const ok = await this.prep.rewriteSlideCards(slideIndex, action, customInstruction);
      if (this.prep.deck?.id === deckId && !this.deletedDeckIds.has(deckId)) {
        await this.ensureWorkspaceLoaded(deckId);
        if (ok) {
          const updatedSlide = this.prep.deck.slides[slideIndex];
          const afterScript = updatedSlide?.cards?.verbatim.script ?? '';
          const counts = scriptCounts(afterScript);
          const chars = counts.scriptChars;
          const speechRate = Math.max(100, paceSettings().speechRate || 240);
          const estSec = chars > 0 ? Math.round((chars / speechRate) * 60) : 0;
          const finishedAt = Date.now();
          const diff =
            beforeScript !== afterScript
              ? { before: beforeScript.slice(0, 180) || tr('（原为空白）'), after: afterScript.slice(0, 180) }
              : undefined;
          const activeSession = this.ensureActiveSession(this.workspace);
          activeSession.messages.push({
            id: turnId,
            role: 'assistant',
            text: tr('已完成 P{0}《{1}》{2}（{3}，约 {4} 秒）。', pad, updatedSlide?.title || tr('第 {0} 页', slideIndex + 1), actionLabels[action], scriptSize(counts).label, estSec),
            createdAt: new Date(startedAt).toISOString(),
            startedAt,
            finishedAt,
            kind: 'chat',
            trigger: 'system',
            runStatus: 'done',
            steps: [makeStep('done', tr('{0}（约 {1}s）', scriptSize(counts).label, estSec), diff, finishedAt)],
          });
          activeSession.updatedAt = new Date(finishedAt).toISOString();
          await saveDeckScriptWorkspace(deckId, this.workspace, { requireDeckDir: true }).catch(() => {});
        }
      }
      return ok;
    } finally {
      if (this.activeTurn?.id === turnId) {
        this.activeTurn = null;
        this.emitChanged();
        this.emitTurn(deckId, sessionId, null);
      } else if (this.prep.deck?.id) {
        this.emitChanged();
      }
    }
  }

  async generateDeckScripts(opts?: StudioGenerateScriptsOptions): Promise<StudioGenerateScriptsResult> {
    const deck = this.prep.deck;
    if (!deck) return { generated: 0, skippedEdited: 0, completedSlideNumbers: [] };
    if (this.prep.isRunning || this.chatRunning) {
      this.prep.pushNotice('info', tr('当前正在执行任务，请等待完成或先点击停止'));
      return { generated: 0, skippedEdited: 0, completedSlideNumbers: [] };
    }
    const deckId = deck.id;

    await this.ensureWorkspaceLoaded(deckId);
    if (this.prep.isRunning || this.chatRunning || this.prep.deck?.id !== deckId || this.deletedDeckIds.has(deckId)) {
      return { generated: 0, skippedEdited: 0, completedSlideNumbers: [] };
    }
    const session = this.ensureActiveSession(this.workspace);
    const sessionId = session.id;
    const startedAt = Date.now();
    const turnId = newId('dsm');
    const stepId = newId('dst');
    const pad2 = (n: number) => String(n).padStart(2, '0');
    const visibleTotal = deck.slides.filter((s) => !s.hidden).length;
    const explicitCount = Array.isArray(opts?.slideNumbers) && opts.slideNumbers.length > 0 ? opts.slideNumbers.length : 0;
    const initialTotal = explicitCount > 0 ? explicitCount : Math.max(1, visibleTotal);
    const singleIdx = explicitCount === 1 ? Math.max(0, (opts!.slideNumbers![0] || 1) - 1) : undefined;

    const genStep: Extract<StudioAgentStep, { kind: 'tool' }> = {
      id: stepId,
      kind: 'tool',
      toolName: 'generate_deck_scripts',
      title:
        singleIdx !== undefined
          ? tr('生成 P{0} 口播稿', pad2(singleIdx + 1))
          : tr('生成全篇连贯口播稿（0 / {0}）', initialTotal),
      detail: tr('正在读取演示文稿并生成 {0} 页口播稿…', initialTotal),
      status: 'running',
      ...(singleIdx !== undefined ? { slideIndex: singleIdx } : {}),
      progressDone: 0,
      progressTotal: initialTotal,
      completedSlides: [],
      startedAt,
    };

    const pushLiveTurn = () => {
      if (this.prep.deck?.id !== deckId || this.deletedDeckIds.has(deckId)) return;
      this.emitTurn(deckId, sessionId, {
        id: turnId,
        role: 'assistant',
        text: '',
        createdAt: new Date(startedAt).toISOString(),
        startedAt,
        streaming: true,
        kind: 'chat',
        trigger: 'system',
        runStatus: 'running',
        steps: [{ ...genStep, completedSlides: [...(genStep.completedSlides ?? [])] }],
      });
    };

    const onPrepChanged = (st: PrepState) => {
      const p = st.progress;
      if (!p) return;
      const done = Math.max(0, Number(p.done) || 0);
      const total = Math.max(1, Number(p.total) || initialTotal);
      genStep.progressDone = done;
      genStep.progressTotal = total;
      if (singleIdx === undefined) {
        genStep.title = tr('生成全篇连贯口播稿（{0} / {1}）', done, total);
      }
      genStep.detail =
        p.stage === 'uploading'
          ? tr('正在上传演示文稿供多模态解析…')
          : p.stage === 'reading'
            ? tr('正在读取幻灯片内容与备注…')
            : p.stage === 'exporting'
              ? tr('正在导出幻灯片画面…')
              : tr('正在生成口播稿（{0} / {1} 页）…', done, total);
      const curDeck = this.prep.deck;
      if (curDeck && curDeck.id === deckId) {
        const completed: Array<{ slideIndex: number; label: string }> = [];
        curDeck.slides.forEach((s, idx) => {
          if (!s.hidden && s.status === 'done' && s.cards?.verbatim.script?.trim()) {
            completed.push({ slideIndex: idx, label: `P${pad2(idx + 1)} · ${s.title || tr('第 {0} 页', idx + 1)}` });
          }
        });
        if (completed.length > 0) {
          genStep.completedSlides = completed;
        }
      }
      pushLiveTurn();
    };

    pushLiveTurn();
    this.prep.on('changed', onPrepChanged);
    try {
      const res = await this.prep.generateDeckScripts(opts);
      if (this.prep.deck?.id === deckId && !this.deletedDeckIds.has(deckId)) {
        await this.ensureWorkspaceLoaded(deckId);
        if (res.generated > 0) {
          const finishedAt = Date.now();
          genStep.status = 'done';
          genStep.progressDone = res.generated;
          genStep.progressTotal = Math.max(res.generated, genStep.progressTotal ?? res.generated);
          genStep.finishedAt = finishedAt;
          genStep.detail = tr('已完成 {0} 页口播稿', res.generated);
          if (singleIdx === undefined) {
            genStep.title = tr('生成全篇连贯口播稿（{0} / {1}）', res.generated, genStep.progressTotal);
          }
          const completedNums = res.completedSlideNumbers ?? [];
          const totals = scriptCounts(completedNums.map(num => this.prep.deck!.slides[num - 1]?.cards?.verbatim.script ?? '').join('\n'));
          const totalChars = totals.scriptChars;
          const speechRate = Math.max(100, paceSettings().speechRate || 240);
          const estSec = totalChars > 0 ? Math.round((totalChars / speechRate) * 60) : 0;
          const estLabel = estSec >= 60 ? tr('{0} 分 {1} 秒', Math.floor(estSec / 60), estSec % 60) : tr('{0} 秒', estSec);
          const activeSession = this.ensureActiveSession(this.workspace);
          activeSession.messages.push({
            id: turnId,
            role: 'assistant',
            text: [
              singleIdx !== undefined
                ? tr('已生成 P{0}《{1}》口播稿（{2}，约 {3}）。', pad2(singleIdx + 1), this.prep.deck.slides[singleIdx]?.title || '', scriptSize(totals).label, estLabel)
                : tr('已生成 {0} 页口播稿（共 {1}，约 {2}{3}）。', res.generated, scriptSize(totals).label, estLabel, res.skippedEdited > 0 ? tr('，保留 {0} 页手改稿', res.skippedEdited) : ''),
              tr('你可以在左侧直接逐页微调，也可以告诉我需要调整哪一页的语气、时长或具体说法。'),
            ].join('\n\n'),
            createdAt: new Date(startedAt).toISOString(),
            startedAt,
            finishedAt,
            kind: 'chat',
            trigger: 'system',
            runStatus: 'done',
            steps: [{ ...genStep }],
          });
          activeSession.updatedAt = new Date(finishedAt).toISOString();
          await saveDeckScriptWorkspace(deckId, this.workspace, { requireDeckDir: true }).catch(() => {});
        }
      }
      return res;
    } finally {
      this.prep.off('changed', onPrepChanged);
      if (this.activeTurn?.id === turnId) {
        this.activeTurn = null;
        this.emitChanged();
        this.emitTurn(deckId, sessionId, null);
      } else if (this.prep.deck?.id) {
        this.emitChanged();
      }
    }
  }

  onDeckDeleted(deckId: string): void {
    if (!deckId) return;
    this.deletedDeckIds.add(deckId);
    invalidateStudioAgentSession(deckId);
    for (const key of [...this.turnUndoSnapshots.keys()]) {
      if (key === deckId || key.startsWith(`${deckId}:`)) {
        this.turnUndoSnapshots.delete(key);
      }
    }
    if (this.activeDeckId === deckId) {
      this.activeDeckId = null;
      this.workspace = emptyDeckScriptWorkspace();
      this.workspaceLoaded = true;
      this.activeTurn = null;
      this.progress = null;
      this.emitChanged();
    }
  }

  async shutdown(): Promise<void> {
    this.stop();
    if (this.activeDeckId) {
      invalidateStudioAgentSession(this.activeDeckId);
    }
    if (this.activeRunDone) {
      await Promise.race([
        this.activeRunDone.catch(() => {}),
        new Promise<void>((r) => setTimeout(r, 1500)),
      ]);
    }
  }
}
