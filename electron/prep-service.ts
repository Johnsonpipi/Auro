import { tr } from './i18n';
import { randomBytes } from 'crypto';
import { EventEmitter } from 'events';
import { existsSync } from 'fs';
import { copyFile, mkdir, readFile, rename, rm, rmdir, stat } from 'fs/promises';
import * as path from 'path';
import { formatBriefContext, hasBriefContent, readBriefFile } from './brief-reader';
import {
  buildExternalScriptLlmConfig,
  CardLlmConfig,
  CardLlmDeps,
  generateDeckCardsCohesive,
  generateScript,
  generateSlideCards,
  generateTrims,
  polishExternalDeckCards,
  runPool,
  ScriptTarget,
} from './card-generator';
import { auditDeckSpokenPatterns, auditGuidanceCard, auditScriptText } from './studio-copy-rules';
import { deckTitle, isLegacyPptPath, isPdfPath, samePresentation } from './deck-match';
import { carrySlides, carryTiming, driftOf, ensureDeckSlideIds, matchSlides, renumbers, slidesToRedo, syncedText } from './deck-sync';
import { clearDeckDeleted, deckDir, decksRoot, exportStagingDir, isDeckDeleted, isSafeDeckId, listDecks, loadDeck, markDeckDeleted, removeDeck, resolveDeckIdFor, saveDeck } from './deck-store';
import { uploadFile } from './gemini';
import { LlmError, usesCloudPdfUpload } from './llm';
import { clock, isLight, makeTiming, normalizeScriptText, scriptLength, scriptStale, scriptTarget, withBudget, withLearned } from './pace';
import { defaultBannedWords, resolveActiveCustomStyle } from './script-style';
import { readPdfSlides } from './pdf-slides';
import { learnedFrom, reviewOf } from './rehearsal';
import { loadRehearsal } from './rehearsal-store';
import { exportPresentationPdf, findPresentation, listPresentations, openInPowerPoint, samePath } from './ppt-export';
import { readSlides } from './pptx-text';
import {
  activeCardModel,
  activeLlmProvider,
  currentSettings,
  llmSettings,
  paceSettings,
  resolveLlmProfileAuth,
  resolveStudioAgentForChannel,
  settingsView,
} from './settings';
import {
  BriefFile,
  Deck,
  DeckBrief,
  DeckDrift,
  DeckFactCheckReport,
  DeckPrepareOptions,
  DeckSlide,
  PrepProgress,
  PrepState,
  PresentationInfo,
  SlideCards,
  SlideScriptRevisionSource,
  SlideTrim,
  StudioGenerateScriptsOptions,
  StudioGenerateScriptsResult,
  StudioScriptRewriteAction,
} from './types';
import type { PrepToStudioPatch } from './studio-service';
import type { WikiService } from './wiki-service';
import { runDeckFactCheck } from './wiki-fact-check';

const UPLOAD_TTL_MS = 40 * 3600_000; // Gemini deletes uploaded files after 48h

type NoticeKind = NonNullable<PrepState['notice']>['kind'];

// Runs the prep pipeline: open the deck in PowerPoint → export PDF → upload → generate cards slide by slide.
// Emits 'changed' with a fresh PrepState whenever anything visible changes.
export class PrepService extends EventEmitter {
  deck: Deck | null = null;
  private presentations: PresentationInfo[] = [];
  private running = false;
  private activeJobKind: 'prepare' | 'sync' | null = null;
  private stagingDeckId: string | null = null;
  private preparePreCommit = false;
  private stopRequested = false;
  private abortController: AbortController | null = null;
  private pendingReloadDeckId: string | null = null;
  private progress: PrepProgress | null = null;
  private notice: PrepState['notice'] = null;
  private saving: Promise<void> = Promise.resolve();
  private slideEditVersions = new Map<string, number>();
  private drift: DeckDrift | null = null;
  private driftKey = ''; // the deck and the file's save time the drift was worked out for
  private wiki: WikiService | null = null;
  private studioWriteback: ((studioId: string, patch: PrepToStudioPatch) => Promise<unknown>) | null = null;
  private readonly slideCardsGenerator: typeof generateSlideCards;
  private readonly cardLlmDeps?: CardLlmDeps;
  private scriptRevisionRecorder:
    | ((
        deckId: string,
        slideId: string,
        cards: SlideCards,
        reason: string,
        source: SlideScriptRevisionSource,
        cardsEdited?: boolean,
      ) => Promise<void> | void)
    | null = null;

  constructor(opts?: { slideCardsGenerator?: typeof generateSlideCards; cardLlmDeps?: CardLlmDeps }) {
    super();
    this.slideCardsGenerator = opts?.slideCardsGenerator ?? generateSlideCards;
    this.cardLlmDeps = opts?.cardLlmDeps;
  }

  private resolveScriptLlmConfig(): CardLlmConfig {
    const resolved = resolveStudioAgentForChannel('script', true);
    const profileAuth =
      resolved.engine === 'builtin' && resolved.isScriptOverride && resolved.builtinProfileId
        ? resolveLlmProfileAuth(resolved.builtinProfileId)
        : null;
    return buildExternalScriptLlmConfig({
      resolved,
      profileAuth,
      activeProvider: activeLlmProvider(),
      activeModel: activeCardModel(),
      globalLlm: llmSettings(),
      globalGeminiApiKey: currentSettings().apiKey,
      defaultUseCloudPdfUpload: usesCloudPdfUpload(),
      deps: this.cardLlmDeps,
    });
  }

  private needsCloudPdfUpload(deck: Deck, llmConfig: CardLlmConfig): boolean {
    if (!llmConfig.useCloudPdfUpload) return false;
    if (!deck.pdf) return true;
    if (Date.now() - deck.pdf.uploadedAt > UPLOAD_TTL_MS) return true;
    if (
      llmConfig.cloudPdfKeyFingerprint &&
      deck.pdf.keyFingerprint &&
      deck.pdf.keyFingerprint !== llmConfig.cloudPdfKeyFingerprint
    ) {
      return true;
    }
    if (llmConfig.isScriptOverride && llmConfig.cloudPdfKeyFingerprint && !deck.pdf.keyFingerprint) {
      return true;
    }
    return false;
  }

  setWikiService(wiki: WikiService) {
    this.wiki = wiki;
  }

  getWikiService(): WikiService | null {
    return this.wiki;
  }

  setStudioWriteback(handler: (studioId: string, patch: PrepToStudioPatch) => Promise<unknown>) {
    this.studioWriteback = handler;
  }

  setScriptRevisionRecorder(
    recorder:
      | ((
          deckId: string,
          slideId: string,
          cards: SlideCards,
          reason: string,
          source: SlideScriptRevisionSource,
          cardsEdited?: boolean,
        ) => Promise<void> | void)
      | null,
  ) {
    this.scriptRevisionRecorder = recorder;
  }

  private async recordScriptRevision(
    deck: Deck,
    slide: DeckSlide,
    reason: string,
    source: SlideScriptRevisionSource,
  ): Promise<void> {
    if (!this.scriptRevisionRecorder || !slide.id || !slide.cards) return;
    try {
      await this.scriptRevisionRecorder(deck.id, slide.id, slide.cards, reason, source, slide.edited);
    } catch (err) {
      console.warn('[prep] recording script revision failed:', errorMessage(err));
    }
  }

  writebackStudioPatch(deck: Deck, patch: PrepToStudioPatch) {
    this.writebackStudio(deck, patch);
  }

  studioBudgetsPatchOf(deck: Deck): PrepToStudioPatch | null {
    return this.budgetsPatchOf(deck);
  }

  deckPdfPath(deck: Deck): string {
    return this.pdfPath(deck);
  }

  async saveDeckNow(deck: Deck): Promise<void> {
    await this.save(deck);
  }

  emitChanged(): void {
    this.changed();
  }

  applySlideBudget(deck: Deck, slideIndex1Based: number, budgetSec: number): void {
    if (deck.slides.find((s) => s.index === slideIndex1Based)?.hidden) return;
    if (!deck.timing) {
      const visibleCount = Math.max(1, deck.slides.filter((s) => !s.hidden).length);
      deck.timing = makeTiming(deck.slides, visibleCount * 60, 0);
    }
    deck.timing = withBudget(deck.timing, deck.slides, slideIndex1Based, budgetSec);
    const patch = this.budgetsPatchOf(deck);
    if (patch) this.writebackStudio(deck, patch);
  }

  private writebackStudio(deck: Deck, patch: PrepToStudioPatch) {
    const studioId = deck.studio?.studioId;
    if (!studioId || !this.studioWriteback) return;
    void this.studioWriteback(studioId, patch).catch((err) => {
      console.warn('[prep] silent writeback to studio failed:', errorMessage(err));
    });
  }

  private budgetsPatchOf(deck: Deck): PrepToStudioPatch | null {
    if (!deck.studio?.studioId || !deck.timing) return null;
    const ids = deck.studio.slideIds;
    const budgetsBySlideId: Record<string, number> = {};
    deck.slides.forEach((s, idx) => {
      const plan = deck.timing!.slides[s.index];
      const sid = ids?.[idx];
      if (sid && plan && !s.hidden) {
        budgetsBySlideId[sid] = plan.budgetSec;
      }
    });
    return {
      talkSec: deck.timing.talkSec,
      qaSec: deck.timing.qaSec,
      budgetsBySlideId,
    };
  }

  async init() {
    // Renderer refreshes open PowerPoint presentations on mount and window focus;
    // avoid blocking cold-start on osascript/powershell subprocess execution.
  }

  state(): PrepState {
    return {
      presentations: this.presentations,
      deck: this.deck,
      drift: this.deck && !this.running ? this.drift : null,
      running: this.running,
      playbookGenerating: false,
      progress: this.progress,
      notice: this.notice,
      settings: settingsView(),
    };
  }

  async refreshPresentations() {
    this.presentations = await listPresentations().catch((err) => {
      console.warn(`[ppt] listing presentations failed: ${errorMessage(err)}`);
      return [];
    });
    await this.checkDrift();
    this.changed();
  }

  private readSourceSlides(sourcePath: string) {
    if (isLegacyPptPath(sourcePath)) {
      throw new Error(tr('暂不支持旧版 .ppt 格式，请在 PowerPoint 中「文件 → 另存为 .pptx」后再导入'));
    }
    return isPdfPath(sourcePath) ? readPdfSlides(sourcePath) : readSlides(sourcePath);
  }

  // Compares the cards with the saved file. Called freely: the file is only read again once it has been saved since.
  private async checkDrift(force = false) {
    const deck = this.deck;
    if (!deck || deck.studio || this.running) {
      if (deck?.studio) this.drift = null;
      return;
    }
    const key = await stat(deck.sourcePath).then(
      (s) => `${deck.id}:${s.mtimeMs}`,
      () => '', // moved or deleted: nothing to compare with
    );
    if (key === this.driftKey && !force) return;
    let drift: DeckDrift | null = null;
    const file = key ? await this.readSourceSlides(deck.sourcePath).catch(() => null) : null;
    if (this.deck !== deck || this.running) return; // a run started meanwhile; it checks again when it ends
    if (file) {
      drift = driftOf(matchSlides(deck.slides, file), deck.slides);
      // Cards made before slide ids and pictures were recorded take them from the file while the two still agree,
      // so the next swapped picture or reordered slide can be told.
      if (!drift && deck.slides.some((s, i) => s.sid !== file[i].sid || s.media === undefined)) {
        deck.slides.forEach((s, i) => Object.assign(s, { sid: file[i].sid, media: s.media ?? file[i].media }));
        await this.save(deck, { bumpRevision: false }).catch(() => {});
      }
    }
    this.driftKey = key;
    this.drift = drift;
  }

  private openSeq = 0;

  get isRunning(): boolean {
    return this.running;
  }

  private isRebuildingDeck(): boolean {
    return this.running && (this.activeJobKind === 'prepare' || this.activeJobKind === 'sync');
  }

  async reloadAfterStorageCleanup(): Promise<void> {
    if (this.running) return;
    if (this.deck) {
      const stillThere = await loadDeck(this.deck.id);
      if (!stillThere) {
        this.deck = null;
        this.drift = null;
      } else {
        this.deck = stillThere;
      }
    }
    this.changed();
  }

  async openDeck(id: string) {
    if (!isSafeDeckId(id)) return this.notify('error', tr('找不到这份提词卡，可能已经被删除'));
    if (this.running) {
      if (this.deck?.id === id) {
        this.pendingReloadDeckId = id;
        this.notify('info', tr('正在生成提词卡，完成后将自动刷新这份提词卡'));
      } else {
        this.notify('info', tr('正在生成提词卡，请等当前任务完成或停止后再切换'));
      }
      return;
    }
    const seq = ++this.openSeq;
    const deck = await loadDeck(id);
    if (seq !== this.openSeq || this.running) return;
    if (!deck) return this.notify('error', tr('找不到这份提词卡，可能已经被删除'));
    this.pendingReloadDeckId = null;
    this.deck = deck;
    this.drift = null;
    this.changed();
    await this.checkDrift(true);
    if (seq !== this.openSeq) return;
    this.changed();
  }

  private async findExistingStudioDeck(resolvedPath: string): Promise<Deck | null> {
    const matchesPath = (candidatePath: string | undefined) =>
      Boolean(
        candidatePath &&
          (path.resolve(candidatePath) === resolvedPath || samePresentation(candidatePath, resolvedPath)),
      );

    if (
      this.deck?.studio?.studioId &&
      (matchesPath(this.deck.sourcePath) || matchesPath(this.deck.studio.htmlPath))
    ) {
      return this.deck;
    }

    const root = decksRoot();
    const rel = path.relative(root, resolvedPath);
    const parts = rel.split(path.sep);
    if (
      parts.length === 2 &&
      !parts[0].startsWith('..') &&
      parts[1].toLowerCase() === 'slides.pdf' &&
      isSafeDeckId(parts[0])
    ) {
      const candidate = await loadDeck(parts[0]);
      if (candidate?.studio?.studioId) return candidate;
    }

    const summaries = await listDecks();
    for (const s of summaries) {
      if (!s.studioId) continue;
      if (matchesPath(s.sourcePath)) {
        const candidate = await loadDeck(s.id);
        if (candidate?.studio?.studioId) return candidate;
      }
    }
    return null;
  }

  // Prepares a whole deck. PDF files are read and copied straight from disk without PowerPoint;
  // .pptx / .ppt files open in PowerPoint first so their rendered pages can be exported.
  // The length comes first: the time it gives each slide decides how long that slide's script is.
  async prepare(
    sourcePath: string,
    talkSec: number,
    qaSec: number,
    wikiId?: string,
    options?: DeckPrepareOptions,
  ) {
    const name = path.basename(sourcePath);
    const skipGenerate = Boolean(options?.skipGenerate);
    await this.exclusive(async () => {
      this.activeJobKind = 'prepare';
      this.preparePreCommit = true;
      try {
      if (isLegacyPptPath(sourcePath)) {
        throw new Error(tr('暂不支持旧版 .ppt 格式，请在 PowerPoint 中「文件 → 另存为 .pptx」后再导入'));
      }

      // Guard: if `sourcePath` points to an existing Studio-linked deck (e.g. `<decksRoot>/<id>/slides.pdf`
      // or its `studio.htmlPath`), regenerate scripts in-place on that deck instead of minting a duplicate
      // `slides.pdf` deck or re-parsing the exported PDF (which would drop hidden slides and break Studio alignment).
      if (path.isAbsolute(sourcePath)) {
        const existingStudio = await this.findExistingStudioDeck(path.resolve(sourcePath));
        if (existingStudio) {
          clearDeckDeleted(existingStudio.id);
          ensureDeckSlideIds(existingStudio.slides);
          if (wikiId !== undefined) {
            const nextWiki = wikiId.trim() || undefined;
            if (existingStudio.wikiId !== nextWiki) {
              existingStudio.wikiId = nextWiki;
              this.writebackStudio(existingStudio, { wikiId: nextWiki ?? null });
            }
          }
          if (existingStudio.wikiId) await this.wiki?.ensureBundle(existingStudio.wikiId);
          if (this.isStopped()) {
            this.notify('info', tr('已停止准备'));
            return;
          }
          this.deck = existingStudio;
          this.drift = null;
          const talk = Math.max(0, Math.round(talkSec));
          const qa = Math.max(0, Math.round(qaSec));
          if (talk > 0) {
            existingStudio.timing = makeTiming(existingStudio.slides, talk, qa, existingStudio.timing, true);
            const patch = this.budgetsPatchOf(existingStudio);
            if (patch) this.writebackStudio(existingStudio, patch);
          }
          await this.save(existingStudio, { allowCreate: true });
          this.preparePreCommit = false;
          this.changed();
          if (skipGenerate) {
            this.notify('success', tr('已更新「{0}」的时长计划', deckTitle(existingStudio.name)));
            return;
          }
          const signal = this.abortController?.signal ?? new AbortController().signal;
          await this.runDeckScriptsInternal(
            existingStudio,
            { mode: 'all', preserveEdited: false },
            signal,
            false,
          );
          return;
        }
      }

      const requestedId = path.isAbsolute(sourcePath) ? resolveDeckIdFor(sourcePath) : null;
      this.setProgress({ scope: 'deck', deckId: requestedId, name, stage: 'reading', done: 0, total: 0 });
      const pdf = isPdfPath(sourcePath);
      let resolvedPath = sourcePath;
      let resolvedName = name;
      if (pdf) {
        if (!path.isAbsolute(sourcePath)) throw new Error(tr('请选择已保存在本地的 PDF 文件'));
        resolvedPath = path.resolve(sourcePath);
        resolvedName = path.basename(resolvedPath);
      } else {
        const info = (await findPresentation(sourcePath)) ?? (await openInPowerPoint(sourcePath));
        await this.refreshPresentations();
        // A never-saved deck reports just its name; its text has to be read from a file on disk.
        if (!path.isAbsolute(info.path)) throw new Error(tr('这份演示文稿还没有保存过，请先在 PowerPoint 里保存（⌘S）'));
        resolvedPath = info.path;
        resolvedName = info.name;
      }

      const id = requestedId && resolvedPath === sourcePath ? requestedId : resolveDeckIdFor(resolvedPath);
      if (id !== requestedId || resolvedName !== name) {
        this.setProgress({ scope: 'deck', deckId: id, name: resolvedName, stage: 'reading', done: 0, total: 0 });
      }
      clearDeckDeleted(id);
      this.stagingDeckId = id;
      const slides = await this.readSourceSlides(resolvedPath);
      if (this.isStopped()) {
        this.notify('info', tr('已停止准备'));
        return;
      }
      const previous = this.deck?.id === id ? this.deck : await loadDeck(id);
      // Slides may have been added, removed or moved since: cards, times and rehearsals go by which slide it is.
      const plan = previous ? matchSlides(previous.slides, slides) : null;
      const effectiveWikiId = wikiId !== undefined ? (wikiId.trim() || undefined) : previous?.wikiId;
      if (effectiveWikiId) await this.wiki?.ensureBundle(effectiveWikiId);
      if (this.isStopped()) {
        this.notify('info', tr('已停止准备'));
        return;
      }
      const carriedSlides: DeckSlide[] = (
        previous && plan
          ? carrySlides(previous.slides, slides, plan)
          : slides.map((s): DeckSlide => ({ ...s, status: 'pending' }))
      ).map((s) => ({
        ...s,
        status: skipGenerate && s.cards ? 'done' : 'pending',
      }));
      ensureDeckSlideIds(carriedSlides);
      const initialLlmConfig = this.resolveScriptLlmConfig();
      const deck: Deck = {
        id,
        name: resolvedName,
        sourcePath: resolvedPath,
        model: initialLlmConfig.model,
        updatedAt: '',
        ...(previous?.stateRevision ? { stateRevision: previous.stateRevision } : {}),
        // Keep the old cards around until each slide's new ones arrive.
        slides: carriedSlides,
        pdfExportedAt: previous?.pdfExportedAt,
        // Split over the slides as they are now; slides set by hand last time keep their time, and a split taken from
        // a rehearsal keeps its proportions.
        timing: talkSec > 0 ? makeTiming(slides, Math.round(talkSec), Math.max(0, Math.round(qaSec)), previous?.timing && plan ? carryTiming(previous.timing, plan.to) : undefined) : undefined,
        brief: previous?.brief,
        ...(effectiveWikiId ? { wikiId: effectiveWikiId } : {}),
        ...(previous?.studio ? { studio: previous.studio } : {}),
        renumbered: plan && renumbers(plan) ? [...(previous?.renumbered ?? []), { at: Date.now(), to: plan.to }] : previous?.renumbered,
      };

      // Stage and export/copy the PDF BEFORE touching this.deck or deck.json so any export
      // failure or stop() leaves the previous deck.json and slides.pdf completely untouched
      // (and cleans up the freshly created empty folder on a failed fresh import).
      const deckFolder = deckDir(deck.id);
      const createdDeckFolder = !existsSync(deckFolder);
      await mkdir(deckFolder, { recursive: true });
      const stagedPdf = path.join(deckFolder, `slides.pdf.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
      const cleanupFailedStage = async () => {
        await rm(stagedPdf, { force: true }).catch(() => {});
        if (!previous && createdDeckFolder) {
          await rmdir(deckFolder).catch(() => {});
        }
      };
      try {
        if (pdf) {
          await copyFile(resolvedPath, stagedPdf);
        } else {
          this.setProgress({ scope: 'deck', deckId: deck.id, name: deck.name, stage: 'exporting', done: 0, total: deck.slides.length });
          await exportPresentationPdf(resolvedPath, stagedPdf, exportStagingDir(), this.abortController?.signal);
        }
        if (this.isStopped()) {
          await cleanupFailedStage();
          this.notify('info', tr('已停止准备'));
          return;
        }
        await rename(stagedPdf, this.pdfPath(deck));
      } catch (err) {
        await cleanupFailedStage();
        if (this.isStopped() || (err instanceof Error && err.name === 'AbortError')) {
          this.notify('info', tr('已停止准备'));
          return;
        }
        throw err;
      }
      deck.pdfExportedAt = Date.now();
      deck.pdf = undefined;
      this.deck = deck;
      await this.save(deck, { allowCreate: true });
      this.preparePreCommit = false;
      this.stagingDeckId = null;
      if (this.isStopped()) {
        for (const s of deck.slides) if (s.status === 'pending' && s.cards) s.status = 'done';
        await this.save(deck);
        this.notify('info', tr('已停止准备'));
        return;
      }
      if (skipGenerate) {
        for (const s of deck.slides) if (s.status === 'pending' && s.cards) s.status = 'done';
        await this.save(deck);
        this.notify('success', tr('已导入「{0}」（{1} 页），可随时在工作台生成讲稿', deckTitle(resolvedName), deck.slides.length));
        return;
      }
      const genLlmConfig = this.resolveScriptLlmConfig();
      if (this.needsCloudPdfUpload(deck, genLlmConfig)) await this.upload(deck, 'deck', genLlmConfig);
      if (this.isStopped()) {
        for (const s of deck.slides) if (s.status === 'pending' && s.cards) s.status = 'done';
        await this.save(deck);
        this.notify('info', tr('已停止准备'));
        return;
      }
      await this.generate(deck, deck.slides, 'deck');
      if (!this.isStopped()) await this.planTrims(deck);
      } finally {
        this.activeJobKind = null;
        this.stagingDeckId = null;
        this.preparePreCommit = false;
      }
    });
  }

  // Brings the cards up to the saved file. Every slide keeps its cards, time and rehearsal records wherever it moved
  // to; only new and changed slides are written again. `pictures`: also those where just a picture or chart changed.
  async sync(pictures: boolean) {
    await this.exclusive(async () => {
      this.activeJobKind = 'sync';
      try {
      const before = this.deck;
      if (!before) return;
      if (before.studio?.studioId) {
        this.notify('info', tr('此文稿来自 PPT 创作坊，请在创作坊中修改并点击「同步到备稿台」'));
        return;
      }
      const syncStartEditVersions = new Map(
        before.slides.map((s) => [s.index, this.slideEditVersions.get(`${before.id}:${s.index}`) ?? 0]),
      );
      this.setProgress({ scope: 'deck', deckId: before.id, name: before.name, stage: 'reading', done: 0, total: 0 });
      const pdf = isPdfPath(before.sourcePath);
      const info = pdf ? null : ((await findPresentation(before.sourcePath)) ?? (await openInPowerPoint(before.sourcePath)));
      if (!pdf) await this.refreshPresentations();
      if (this.isStopped()) {
        this.notify('info', tr('已停止同步'));
        return;
      }
      const file = await this.readSourceSlides(before.sourcePath);
      if (this.isStopped()) {
        this.notify('info', tr('已停止同步'));
        return;
      }
      const plan = matchSlides(before.slides, file);
      const drift = driftOf(plan, before.slides);
      if (!drift) return this.notify('info', tr('提词卡和演示文稿已经一致，不用同步'));

      // Stage the new PDF first; only swap into slides.pdf after upload succeeds so a failed upload
      // never leaves slides.pdf misaligned with deck.json.
      const deckFolder = deckDir(before.id);
      await mkdir(deckFolder, { recursive: true });
      const stagedPdf = path.join(deckFolder, `slides.pdf.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
      let uploadedPdf: Deck['pdf'] | undefined;
      try {
        if (pdf) {
          await copyFile(before.sourcePath, stagedPdf);
        } else {
          this.setProgress({ scope: 'deck', deckId: before.id, name: before.name, stage: 'exporting', done: 0, total: file.length });
          await exportPresentationPdf(info?.path || before.sourcePath, stagedPdf, exportStagingDir(), this.abortController?.signal);
        }
        if (this.isStopped()) {
          await rm(stagedPdf, { force: true }).catch(() => {});
          this.notify('info', tr('已停止同步'));
          return;
        }
        const syncLlmConfig = this.resolveScriptLlmConfig();
        if (syncLlmConfig.useCloudPdfUpload) {
          if (syncLlmConfig.missingKeyError) throw new LlmError(syncLlmConfig.missingKeyError, 0);
          this.setProgress({ scope: 'deck', deckId: before.id, name: before.name, stage: 'uploading', done: 0, total: file.length });
          uploadedPdf = {
            fileUri: await uploadFile(stagedPdf, 'application/pdf', before.name, {
              signal: this.abortController?.signal,
              ...(syncLlmConfig.isScriptOverride && syncLlmConfig.apiKey !== undefined
                ? { apiKey: syncLlmConfig.apiKey }
                : {}),
            }),
            uploadedAt: Date.now(),
            ...(syncLlmConfig.cloudPdfKeyFingerprint
              ? { keyFingerprint: syncLlmConfig.cloudPdfKeyFingerprint }
              : {}),
          };
          if (this.isStopped()) {
            await rm(stagedPdf, { force: true }).catch(() => {});
            this.notify('info', tr('已停止同步'));
            return;
          }
        }
        await rename(stagedPdf, this.pdfPath(before));
      } catch (err) {
        await rm(stagedPdf, { force: true }).catch(() => {});
        if (this.isStopped() || (err instanceof Error && err.name === 'AbortError')) {
          this.notify('info', tr('已停止同步'));
          return;
        }
        throw err;
      }

      const redo = new Set(slidesToRedo(drift, pictures));
      const initialEditVersions = new Map<number, number>();
      for (const row of plan.rows) {
        if (row.from === null) continue;
        const beforeVer = syncStartEditVersions.get(row.from) ?? 0;
        const currentVer = this.slideEditVersions.get(`${before.id}:${row.from}`) ?? 0;
        if (currentVer !== beforeVer) {
          redo.delete(row.index);
        }
        initialEditVersions.set(row.index, this.slideEditVersions.get(`${before.id}:${row.index}`) ?? 0);
      }
      const deck: Deck = {
        ...before,
        pdfExportedAt: Date.now(),
        pdf: uploadedPdf,
        slides: carrySlides(before.slides, file, plan).map((s) => (redo.has(s.index) ? { ...s, status: 'pending' } : s)),
        timing: before.timing && makeTiming(file, before.timing.talkSec, before.timing.qaSec, carryTiming(before.timing, plan.to)),
        renumbered: renumbers(plan) ? [...(before.renumbered ?? []), { at: Date.now(), to: plan.to }] : before.renumbered,
      };
      this.deck = deck;
      await this.save(deck);

      const slides = deck.slides.filter((s) => redo.has(s.index));
      const unsaved = info && !info.saved ? tr('。PowerPoint 里还有没保存的修改，没算进来') : '';
      if (slides.length) {
        await this.generate(
          deck,
          slides,
          'deck',
          '',
          'cards',
          syncedText(drift, slides.length) + unsaved,
          undefined,
          false,
          initialEditVersions,
        );
      } else {
        this.notify('success', syncedText(drift, 0) + unsaved);
      }

      // A slide that didn't get its new cards goes back to the words its cards were written from, so it still shows
      // as changed and the next sync picks it up.
      const written = new Set<number>();
      for (const slide of slides) {
        const from = plan.rows.find((r) => r.index === slide.index)?.from;
        const old = before.slides.find((s) => s.index === from);
        if (!old || slide.cards !== old.cards) written.add(slide.index);
        else Object.assign(slide, { title: old.title, text: old.text, notes: old.notes, media: old.media });
      }
      await this.save(deck);
      if (written.size && !this.stopRequested) await this.planTrims(deck, written);
      } finally {
        this.activeJobKind = null;
        this.stagingDeckId = null;
      }
    });
  }

  async regenerateSlide(index: number, instruction: string) {
    await this.exclusive(async () => {
      const deck = this.deck;
      const slide = deck?.slides.find((s) => s.index === index);
      if (!deck || !slide) return;
      const reread = await this.reread(deck, slide);
      const llmConfig = this.resolveScriptLlmConfig();
      // Reuses the PDF from the last full run: exporting a new one freezes PowerPoint for up to a minute.
      if (this.needsCloudPdfUpload(deck, llmConfig)) await this.upload(deck, 'slide', llmConfig);
      await this.generate(deck, [slide], 'slide', reread.staleImage ? `${instruction}\n这一页的画面是修改前导出的，和上面的文字或备注不一致时，以文字和备注为准。`.trim() : instruction);
      if (slide.status === 'done' && slide.trim && !slide.trim.edited) await this.planTrims(deck, new Set([index])); // its one sentence may have changed
      if (reread.notice && slide.status === 'done') this.notify(reread.warn ? 'warning' : 'info', tr('P{0} 已重新生成。{1}', index, reread.notice));
    });
  }

  // Visual-aware single-slide rewrite matching Studio's storyboard quick actions ('align' | 'shorten' | 'expand' | 'punchy' | 'transition' | 'custom').
  async rewriteSlideCards(
    slideIndex: number,
    action: StudioScriptRewriteAction,
    customInstruction?: string,
  ): Promise<boolean> {
    const actionLabels: Record<StudioScriptRewriteAction, string> = {
      align: tr('对齐原页重写讲稿'),
      shorten: tr('精简口播讲稿'),
      expand: tr('充实口播论据'),
      punchy: tr('打磨高管结论口吻'),
      transition: tr('重写翻页过渡语'),
      custom: tr('按指令改写讲稿'),
    };
    const actionInstructions: Record<StudioScriptRewriteAction, string> = {
      align: '请严格对照当前幻灯片的最新正文、备注与页面画面，重新撰写自然流畅的口播逐字稿与提词指导卡。',
      shorten: '在保留核心判断和关键事实的前提下，将本页口播逐字稿精简压缩约 25%～35%，删去铺垫与重复表达，让节奏更干练紧凑。',
      expand: '在不编造任何新数据或虚构案例的前提下，结合页面要点、PPT 备注与背景材料，将本页口播适当展开约 25%～40%，讲清背后逻辑、价值或举例。',
      punchy: '请改写为高层汇报/结论先行的干练口吻：第一句直接抛核心结论，再用 2～3 句精炼论据撑住，去掉客套与水词。',
      transition: '保持本页核心正文与事实不变，重点打磨开头承接上一页的引入句，以及结尾自然引出下一页的翻页过渡语（同步更新 guidance.transition）。',
      custom: customInstruction?.trim() || '请按要求优化本页口播逐字稿与提词指导卡，保持自然口语风格。',
    };

    const done = await this.runExclusive(async (signal) => {
      const deck = this.deck;
      const slide = deck?.slides[slideIndex];
      if (!deck || !slide) return false;

      let staleImageNotice = '';
      if (action === 'align') {
        const reread = await this.reread(deck, slide);
        if (reread.staleImage) {
          staleImageNotice = '这一页的画面是修改前导出的，和最新文字或备注不一致时，以文字和备注为准。';
        }
      }

      const llmConfig = this.resolveScriptLlmConfig();
      if (this.needsCloudPdfUpload(deck, llmConfig)) {
        await this.upload(deck, 'slide', llmConfig);
      }
      if (this.isStopped() || signal.aborted) return false;

      const prevVisible = [...deck.slides.slice(0, slideIndex)].reverse().find((s) => !s.hidden);
      const nextVisible = deck.slides.slice(slideIndex + 1).find((s) => !s.hidden);
      const prevTail = scriptTailExcerpt(prevVisible?.cards?.verbatim.script, 2);
      const nextHead = scriptHeadExcerpt(nextVisible?.cards?.verbatim.script, 2);
      const existingScript = slide.cards?.verbatim.script?.trim() ?? '';

      const instructionParts = [
        `【本次改写目标：${actionLabels[action]}】`,
        actionInstructions[action],
        action === 'custom' && customInstruction?.trim() ? '' : customInstruction?.trim() ? `补充要求：${customInstruction.trim()}` : '',
        staleImageNotice,
        action !== 'align' && existingScript ? `当前已有讲稿（请在此基础上打磨，保留准确口径）：\n${existingScript}` : '',
        prevVisible ? `上一页（P${prevVisible.index}《${prevVisible.title || tr('第 {0} 页', prevVisible.index)}》）结尾衔接参考：${prevTail || '（暂无讲稿）'}` : '',
        nextVisible ? `下一页（P${nextVisible.index}《${nextVisible.title || tr('第 {0} 页', nextVisible.index)}》）开场衔接参考：${nextHead || '（暂无讲稿）'}` : '',
      ].filter(Boolean);

      this.setProgress({
        scope: 'slide',
        deckId: deck.id,
        name: deck.name,
        stage: 'generating',
        done: 0,
        total: 1,
      });

      const model = llmConfig.model;
      deck.model = model;
      const pdfPath = this.pdfPath(deck);
      const target = this.target(deck, slide);
      const wikiCtx = deck.wikiId
        ? await this.wiki?.getCardContext(deck.wikiId, `${slide.title} ${slide.text}`)
        : undefined;

      const editKey = `${deck.id}:${slide.index}`;
      const startEditVersion = this.slideEditVersions.get(editKey) ?? 0;
      const wasConcurrentlyEdited = () => (this.slideEditVersions.get(editKey) ?? 0) !== startEditVersion;

      slide.status = 'generating';
      slide.error = undefined;
      this.changed();

      let nextCards: SlideCards;
      try {
        nextCards = await this.slideCardsGenerator(
          deck,
          slide,
          model,
          instructionParts.join('\n\n'),
          target,
          pdfPath,
          wikiCtx,
          signal,
          llmConfig,
        );
      } catch (err) {
        if (wasConcurrentlyEdited()) {
          slide.status = 'done';
          slide.error = undefined;
        } else if (this.isStopped() || signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
          slide.status = slide.cards ? 'done' : 'pending';
          slide.error = undefined;
        } else {
          slide.status = 'error';
          slide.error = errorMessage(err);
          this.notify('error', tr('P{0} {1}失败：{2}', String(slideIndex + 1).padStart(2, '0'), actionLabels[action], slide.error));
        }
        await this.save(deck);
        this.changed();
        return false;
      }

      if (wasConcurrentlyEdited()) {
        slide.status = 'done';
        slide.error = undefined;
        await this.save(deck);
        this.changed();
        return false;
      }
      if (this.isStopped() || signal.aborted) {
        slide.status = slide.cards ? 'done' : 'pending';
        slide.error = undefined;
        await this.save(deck);
        this.changed();
        return false;
      }

      if (slide.cards && JSON.stringify(slide.cards) !== JSON.stringify(nextCards)) {
        await this.recordScriptRevision(deck, slide, `AI ${actionLabels[action]}`, 'ai');
      }
      slide.cards = nextCards;
      slide.edited = false;
      slide.status = 'done';
      slide.error = undefined;
      await this.save(deck);
      if (deck.studio?.studioId) {
        const sid = deck.studio.slideIds?.[slideIndex];
        this.writebackStudio(deck, {
          slideId: sid,
          slideIndex,
          cards: nextCards,
          cardsEdited: false,
        });
      }
      if (slide.trim && !slide.trim.edited) {
        await this.planTrims(deck, new Set([slide.index]));
      }
      this.notify('success', tr('P{0} {1}完成', String(slideIndex + 1).padStart(2, '0'), actionLabels[action]));
      this.changed();
      return true;
    });

    return Boolean(done);
  }

  // Generates scripts for the whole deck, missing slides only, or explicit 1-based slide numbers.
  async generateDeckScripts(opts?: StudioGenerateScriptsOptions): Promise<StudioGenerateScriptsResult> {
    const deck = this.deck;
    if (!deck || deck.slides.length === 0 || this.running) {
      return { generated: 0, skippedEdited: 0, completedSlideNumbers: [] };
    }
    const res = await this.runExclusive(async (signal) => {
      return this.runDeckScriptsInternal(deck, opts ?? {}, signal, false);
    });
    return res ?? { generated: 0, skippedEdited: 0, completedSlideNumbers: [] };
  }

  // Internal entry point callable while PrepService's exclusive lock is ALREADY held (e.g., from DeckScriptService agent tool).
  async runDeckScriptsInternal(
    deck: Deck,
    opts: StudioGenerateScriptsOptions,
    signal: AbortSignal,
    silentNotify = true,
  ): Promise<StudioGenerateScriptsResult> {
    if (typeof opts.talkSec === 'number' && Number.isFinite(opts.talkSec) && opts.talkSec > 0) {
      const talk = Math.round(opts.talkSec);
      const qa = deck.timing?.qaSec ?? 0;
      deck.timing = makeTiming(deck.slides, talk, qa, deck.timing, true);
      await this.save(deck);
      const patch = this.budgetsPatchOf(deck);
      if (patch) this.writebackStudio(deck, patch);
    }

    const mode = opts.mode === 'missing' ? 'missing' : 'all';
    const preserveEdited = opts.preserveEdited !== false;
    const requestedSet =
      Array.isArray(opts.slideNumbers) && opts.slideNumbers.length > 0
        ? new Set(opts.slideNumbers.map((n) => Math.round(n)).filter((n) => n >= 1 && n <= deck.slides.length))
        : null;

    let skippedEdited = 0;
    const targets: DeckSlide[] = [];
    for (let i = 0; i < deck.slides.length; i += 1) {
      const s = deck.slides[i];
      if (s.hidden) continue;
      if (requestedSet && !requestedSet.has(i + 1)) continue;
      const hasScript = Boolean(s.cards?.verbatim?.script?.trim());
      if (mode === 'missing' && hasScript) continue;
      if (preserveEdited && s.edited && hasScript) {
        skippedEdited += 1;
        continue;
      }
      targets.push(s);
    }

    if (targets.length === 0) {
      if (!silentNotify) {
        if (skippedEdited > 0) {
          this.notify('info', tr('全部 {0} 页均为手改讲稿，未覆盖', skippedEdited));
        } else {
          this.notify('info', tr('当前全部可见页的口播稿均已就绪'));
        }
      }
      return { generated: 0, skippedEdited, completedSlideNumbers: [] };
    }

    const editVersionOf = (slideIndex: number) => this.slideEditVersions.get(`${deck.id}:${slideIndex}`) ?? 0;
    const entryEditVersions = new Map(targets.map((s) => [s.index, editVersionOf(s.index)]));

    const llmConfig = this.resolveScriptLlmConfig();
    if (this.needsCloudPdfUpload(deck, llmConfig)) {
      await this.upload(deck, targets.length === 1 ? 'slide' : 'deck', llmConfig);
    }
    if (this.isStopped() || signal.aborted) {
      return { generated: 0, skippedEdited, completedSlideNumbers: [] };
    }

    const styleConfig = currentSettings().scriptStyle;
    const effectiveBannedWords =
      styleConfig?.bannedWords !== undefined
        ? styleConfig.bannedWords
        : resolveActiveCustomStyle(styleConfig)?.bannedWords ?? defaultBannedWords();

    const instructionParts = [opts.narrativeArc ? `【全篇叙事主线】${opts.narrativeArc}` : '', opts.customInstruction?.trim() || ''].filter(Boolean);
    await this.generate(
      deck,
      targets,
      targets.length === 1 ? 'slide' : 'deck',
      instructionParts.join('\n\n'),
      'cards',
      undefined,
      signal,
      silentNotify,
      entryEditVersions,
    );

    // 0ms deterministic AI-tone, bannedWords, speakability & cross-slide repetition audit + surgical polish (non-fatal).
    if (!this.isStopped() && !signal.aborted && targets.length >= 2) {
      const doneTargets = targets.filter(
        (s) =>
          s.status === 'done' &&
          !s.edited &&
          editVersionOf(s.index) === (entryEditVersions.get(s.index) ?? 0) &&
          Boolean(s.cards?.verbatim.script?.trim()),
      );
      if (doneTargets.length >= 2) {
        const visibleSlides = deck.slides.filter((s) => !s.hidden);
        const visiblePosByIndex = new Map<number, number>();
        visibleSlides.forEach((s, pos) => visiblePosByIndex.set(s.index, pos));
        const cjkNGrams = (text: string, n: number): Set<string> => {
          const han = text.replace(/[^\u3400-\u9fff]/g, '');
          const set = new Set<string>();
          for (let i = 0; i <= han.length - n; i += 1) set.add(han.slice(i, i + n));
          return set;
        };

        const deckPatterns = auditDeckSpokenPatterns(
          visibleSlides
            .map((s, pos) => {
              const script = s.cards?.verbatim.script?.trim() ?? '';
              if (!script) return null;
              const prevScript = pos > 0 ? visibleSlides[pos - 1]?.cards?.verbatim.script?.trim() ?? '' : '';
              return {
                slideNumber: s.index,
                script,
                ...(prevScript ? { prevScript } : {}),
              };
            })
            .filter((e): e is { slideNumber: number; script: string; prevScript?: string } => Boolean(e)),
        );
        const flagged: Array<{ slide: DeckSlide; reasons: string[] }> = [];
        const refSlideIndices = new Set<number>();
        for (const s of doneTargets) {
          const reasons: string[] = [];
          const script = s.cards!.verbatim.script;
          const scAudit = auditScriptText(script, s.index, effectiveBannedWords);
          if (scAudit.needsFix) {
            for (const h of scAudit.issues.slice(0, 3)) {
              reasons.push(h.ruleId === 'banned_word' ? h.suggestion : tr('顺口/AI 腔·{0}「{1}」', h.ruleName, h.excerpt));
            }
          }
          const gAudit = auditGuidanceCard(s.cards!.guidance, s.index, effectiveBannedWords);
          if (gAudit.needsFix) {
            for (const h of gAudit.issues.slice(0, 2)) {
              reasons.push(h.ruleId === 'banned_word' ? tr('指导卡·{0}', h.suggestion) : tr('指导卡·{0}「{1}」', h.ruleName, h.excerpt));
            }
          }
          const pos = visiblePosByIndex.get(s.index) ?? 0;
          const cross = deckPatterns.get(s.index);
          if (cross) {
            for (const h of cross.slice(0, 2)) {
              reasons.push(tr('顺口/AI 腔·{0}「{1}」', h.ruleName, h.excerpt));
              if (h.ruleId === 'dangling_answer_opener' && pos > 0) {
                const prevSlide = visibleSlides[pos - 1];
                if (prevSlide) refSlideIndices.add(prevSlide.index);
              }
            }
          }
          const isLightSlide = pos === 0 || (visibleSlides.length > 1 && pos === visibleSlides.length - 1) || isLight(s);
          const netChars = scriptLength(script);
          if (isLightSlide && netChars > 175) {
            reasons.push(tr('轻页偏长（{0} 字，建议精简）', netChars));
          }
          if (pos > 0) {
            const prevSlide = visibleSlides[pos - 1];
            const prevScript = prevSlide?.cards?.verbatim.script?.trim() ?? '';
            if (prevScript) {
              const a = cjkNGrams(prevScript, 4);
              const b = cjkNGrams(script, 4);
              if (a.size >= 20 && b.size >= 20) {
                let shared = 0;
                for (const g of b) if (a.has(g)) shared += 1;
                if (shared / Math.min(a.size, b.size) >= 0.24) {
                  reasons.push(tr('与上一页 P{0} 存在较高内容复述', String(prevSlide.index).padStart(2, '0')));
                  refSlideIndices.add(prevSlide.index);
                }
              }
            }
            if (!isLightSlide) {
              const cur6 = cjkNGrams(script, 6);
              if (cur6.size >= 30) {
                for (let prevPos = pos - 2; prevPos >= Math.max(0, pos - 5); prevPos -= 1) {
                  const older = visibleSlides[prevPos];
                  if (prevPos === 0 || isLight(older)) continue;
                  const olderScript = older?.cards?.verbatim.script?.trim() ?? '';
                  if (!olderScript) continue;
                  const old6 = cjkNGrams(olderScript, 6);
                  if (old6.size < 30) continue;
                  let shared6 = 0;
                  for (const g of cur6) if (old6.has(g)) shared6 += 1;
                  if (shared6 >= 8 && shared6 / Math.min(old6.size, cur6.size) >= 0.16) {
                    reasons.push(tr('与前文 P{0} 存在隔页机制复述', String(older.index).padStart(2, '0')));
                    refSlideIndices.add(older.index);
                    break;
                  }
                }
              }
            }
          }
          if (reasons.length > 0) flagged.push({ slide: s, reasons });
        }
        if (flagged.length > 0) {
          const flaggedIndexSet = new Set(flagged.map((f) => f.slide.index));
          const referenceSlides = visibleSlides.filter(
            (s) => refSlideIndices.has(s.index) && !flaggedIndexSet.has(s.index) && Boolean(s.cards?.verbatim.script?.trim()),
          );
          const prePolishVersions = new Map(flagged.map(({ slide }) => [slide.index, editVersionOf(slide.index)]));
          const isUnedited = (slide: DeckSlide) => {
            const snap = prePolishVersions.get(slide.index);
            return snap !== undefined && !slide.edited && editVersionOf(slide.index) === snap;
          };
          try {
            const llmConfig = this.resolveScriptLlmConfig();
            const polished = await polishExternalDeckCards({ deck, flagged, referenceSlides, model: llmConfig.model, signal, llmConfig });
            if (polished.size > 0 && !this.isStopped() && !signal.aborted) {
              const applied: Array<[DeckSlide, SlideCards]> = [];
              for (const [slideNum, nextCards] of polished.entries()) {
                const targetSlide = doneTargets.find((s) => s.index === slideNum);
                if (!targetSlide || !isUnedited(targetSlide)) continue;
                await this.recordScriptRevision(deck, targetSlide, tr('AI 去 AI 腔精修'), 'ai');
                if (!isUnedited(targetSlide)) continue;
                targetSlide.cards = nextCards;
                targetSlide.edited = false;
                applied.push([targetSlide, nextCards]);
              }
              if (applied.length > 0) {
                await this.save(deck);
                if (deck.studio?.studioId && deck.studio.slideIds) {
                  const cardsBySlideId: Record<string, { cards: SlideCards; edited?: boolean }> = {};
                  for (const [targetSlide, nextCards] of applied) {
                    if (!isUnedited(targetSlide)) continue;
                    const sid = deck.studio.slideIds[deck.slides.indexOf(targetSlide)];
                    if (sid) cardsBySlideId[sid] = { cards: nextCards, edited: false };
                  }
                  if (Object.keys(cardsBySlideId).length > 0) {
                    this.writebackStudio(deck, { cardsBySlideId });
                  }
                }
                this.changed();
              }
            }
          } catch (err) {
            if (signal.aborted || (err instanceof Error && err.name === 'AbortError')) throw err;
            // Non-fatal: generated scripts are already safely persisted.
          }
        }
      }
    }

    if (!this.isStopped() && !signal.aborted) {
      const needTrims = new Set(targets.filter((s) => s.status === 'done' && !s.trim?.edited).map((s) => s.index));
      if (needTrims.size > 0) {
        await this.planTrims(deck, needTrims);
      }
    }

    const completedSlideNumbers: number[] = [];
    for (const s of targets) {
      if (s.status === 'done' && s.cards?.verbatim?.script?.trim()) {
        const pos = deck.slides.indexOf(s);
        if (pos >= 0) completedSlideNumbers.push(pos + 1);
      }
    }
    return {
      generated: completedSlideNumbers.length,
      skippedEdited,
      ...(opts.narrativeArc ? { narrativeArc: opts.narrativeArc } : {}),
      completedSlideNumbers,
    };
  }

  // Brings one slide up to the saved file, so a typo fixed in PowerPoint or a re-exported PDF doesn't take a full rerun.
  private async reread(deck: Deck, slide: DeckSlide): Promise<{ staleImage: boolean; notice?: string; warn?: boolean }> {
    if (deck.studio?.studioId) return { staleImage: false };
    const pdf = isPdfPath(deck.sourcePath);
    const file = await this.readSourceSlides(deck.sourcePath).catch(() => null);
    if (!file) return { staleImage: false, notice: tr('没找到原文件，这次用的是上次读到的文字'), warn: true };
    // Page numbers lead into the PDF of the last export, and hidden slides are left out of it: once slides were added,
    // removed, moved or hidden, this slide's page there is another slide's.
    const plan = matchSlides(deck.slides, file);
    if (renumbers(plan) || plan.rows.some((r) => r.from === null || r.hid)) throw new Error(tr('演示文稿的页面有增删、挪动或隐藏，页码对不上了，请先点「同步改动」'));
    const source = file.find((s) => s.index === slide.index);
    if (!source) throw new Error(tr('演示文稿里没有第 {0} 页了，请先点「同步改动」', slide.index));
    const { title, text, notes } = source;
    const changed = plan.rows.some((r) => r.index === slide.index && r.change === 'text');
    if (pdf) {
      const lookChanged = source.media !== slide.media;
      if (changed || lookChanged) {
        Object.assign(slide, { title, text, notes, media: source.media });
        const destPdf = this.pdfPath(deck);
        if (!samePath(deck.sourcePath, destPdf)) {
          const deckFolder = deckDir(deck.id);
          await mkdir(deckFolder, { recursive: true });
          const stagedPdf = path.join(deckFolder, `slides.pdf.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
          try {
            await copyFile(deck.sourcePath, stagedPdf);
            await rename(stagedPdf, destPdf);
          } catch (err) {
            await rm(stagedPdf, { force: true }).catch(() => {});
            throw err;
          }
        }
        deck.pdfExportedAt = Date.now();
        deck.pdf = undefined;
        await this.save(deck);
        this.changed();
        return { staleImage: false, notice: tr('已同步 PDF 最新文字与画面') };
      }
      return { staleImage: false };
    }
    Object.assign(slide, { title, text, notes }); // not the picture's fingerprint: the page in the PDF is still the old one
    const open = await findPresentation(deck.sourcePath).catch(() => null);
    if (open && !open.saved) return { staleImage: changed, notice: tr('PowerPoint 里还有未保存的修改没读到，保存后再点一次'), warn: true };
    return { staleImage: changed, notice: changed ? tr('已用最新的文字和备注；画面还是上次导出的，改过图片的话点「同步改动」') : undefined };
  }

  // For a deck prepared before priorities existed, or to judge the slides again after changing them.
  async generateTrims() {
    await this.exclusive(async () => {
      const deck = this.deck;
      if (deck && (await this.planTrims(deck))) {
        const count = (priority: SlideTrim['priority']) => deck.slides.filter((s) => s.trim?.priority === priority).length;
        this.notify('success', tr('取舍建议好了：{0} 页必讲，{1} 页可略过', count('must'), count('optional')));
      }
    });
  }

  private async planTrims(deck: Deck, only?: Set<number>): Promise<boolean> {
    if (!deck.slides.some((s) => s.cards)) return false;
    const signal = this.abortController?.signal;
    try {
      const llmConfig = this.resolveScriptLlmConfig();
      const trims = await generateTrims(deck, llmConfig.model, signal, llmConfig);
      if (this.stopRequested || signal?.aborted) return false;
      for (const slide of deck.slides) {
        const trim = trims.get(slide.index);
        if (trim && !slide.trim?.edited && (!only || only.has(slide.index))) slide.trim = trim;
      }
      await this.save(deck);
      this.changed();
      return true;
    } catch (err) {
      if (this.stopRequested || signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
        return false;
      }
      this.notify('warning', tr('取舍建议没有生成：{0}', errorMessage(err))); // the cards are fine; the hints fall back to a plain count
      return false;
    }
  }

  async setTrim(index: number, trim: SlideTrim, expectedDeckId?: string) {
    const deck = this.deck;
    if (!deck) return;
    if (expectedDeckId && deck.id !== expectedDeckId) return;
    if (this.isRebuildingDeck() || isDeckDeleted(deck.id)) return;
    const slide = deck.slides.find((s) => s.index === index);
    if (!slide) return;
    slide.trim = { priority: trim.priority, brief: trim.brief.trim(), edited: true };
    await this.save(deck);
    this.changed();
  }

  stop() {
    if (this.running) {
      this.stopRequested = true;
      this.abortController?.abort();
    }
  }

  private isStopped(): boolean {
    return this.stopRequested || Boolean(this.abortController?.signal.aborted);
  }

  async updateCards(index: number, cards: SlideCards, expectedDeckId?: string) {
    const deck = this.deck;
    if (!deck) return;
    if (expectedDeckId && deck.id !== expectedDeckId) return;
    if (isDeckDeleted(deck.id)) return;
    if (this.preparePreCommit || (this.stagingDeckId && this.stagingDeckId === deck.id)) {
      this.notify('info', tr('正在准备文稿，请完成后再保存修改'));
      return;
    }
    const slidePos = deck.slides.findIndex((s) => s.index === index);
    if (slidePos < 0) return;
    const slide = deck.slides[slidePos];
    const slideId = deck.studio?.slideIds?.[slidePos];
    // The editor sends the script back without its time, so an untouched one keeps what it had.
    const snapshot = {
      cards: slide.cards,
      status: slide.status,
      error: slide.error,
      edited: slide.edited,
    };
    const normalizedScript = normalizeScriptText(cards.verbatim.script);
    const before = slide.cards?.verbatim;
    const scriptUnchanged = Boolean(before && normalizeScriptText(before.script) === normalizedScript);
    const nextCards: SlideCards = {
      ...cards,
      verbatim: scriptUnchanged
        ? { ...before, script: normalizedScript }
        : { script: normalizedScript },
    };
    if (snapshot.cards && JSON.stringify(snapshot.cards) !== JSON.stringify(nextCards)) {
      await this.recordScriptRevision(deck, slide, tr('手动保存'), 'manual');
    }
    slide.cards = nextCards;
    slide.status = 'done';
    slide.error = undefined;
    slide.edited = true;
    const editKey = `${deck.id}:${index}`;
    this.slideEditVersions.set(editKey, (this.slideEditVersions.get(editKey) ?? 0) + 1);
    try {
      await this.save(deck);
    } catch (err) {
      Object.assign(slide, snapshot);
      throw err;
    }
    this.writebackStudio(deck, {
      slideId,
      slideIndex: slidePos,
      cards: nextCards,
      cardsEdited: true,
    });
    if (this.deck === deck) {
      this.changed();
    }
  }

  // Sets how long the talk (and the questions after it) may take, and splits it over the slides.
  // `fresh` drops the slides set by hand; talkSec 0 removes the plan.
  async setTiming(talkSec: number, qaSec: number, fresh = false) {
    const deck = this.deck;
    if (!deck || this.isRebuildingDeck() || isDeckDeleted(deck.id)) return;
    const talk = Math.max(0, Math.round(talkSec));
    deck.timing = talk > 0 ? makeTiming(deck.slides, talk, Math.max(0, Math.round(qaSec)), deck.timing, !fresh) : undefined;
    await this.save(deck);
    const patch = this.budgetsPatchOf(deck);
    if (patch) this.writebackStudio(deck, patch);
    this.changed();
  }

  // Writes the scripts again to fit each slide's time: the given slides, or every one that no longer fits, which
  // leaves out scripts changed by hand. Only the script changes; the guidance card, edited or not, stays.
  async rewriteScripts(indices?: number[]) {
    await this.exclusive(async () => {
      const deck = this.deck;
      if (!deck?.timing) return;
      const rate = paceSettings().speechRate;
      const slides = deck.slides.filter((s) =>
        indices ? indices.includes(s.index) && !s.hidden && s.cards && deck.timing!.slides[s.index] : scriptStale(s, deck.timing!.slides[s.index], rate),
      );
      if (!slides.length) return;
      const llmConfig = this.resolveScriptLlmConfig();
      if (this.needsCloudPdfUpload(deck, llmConfig)) {
        await this.upload(deck, slides.length === 1 ? 'slide' : 'deck', llmConfig);
      }
      await this.generate(deck, slides, slides.length === 1 ? 'slide' : 'deck', '', 'script');
    });
  }

  // Splits the time the way a rehearsal went: slides that ran long get more, the ones rushed get less, and the total
  // stays the same. Slides set by hand keep their time. null goes back to splitting by content.
  async applyRehearsal(id: string | null) {
    const deck = this.deck;
    if (!deck?.timing || this.isRebuildingDeck() || isDeckDeleted(deck.id)) return;
    if (id === null) {
      deck.timing = withLearned(deck.timing, deck.slides, null);
      this.notify('success', tr('每页时间改回按内容量分配'));
    } else {
      const record = await loadRehearsal(deck.id, id);
      if (!record) return this.notify('error', tr('找不到这次排练的记录'));
      if (!reviewOf(record).complete) return this.notify('warning', tr('这次排练没讲到最后一页，不能按它分配时间'));
      deck.timing = withLearned(deck.timing, deck.slides, { at: record.startedAt, secs: learnedFrom(record, deck.timing) });
      const locked = Object.values(deck.timing.slides).filter((p) => p.locked).length;
      this.notify('success', tr('已按这次排练的节奏重新分配每页时间，总时长还是 {0}{1}', clock(deck.timing.talkSec), locked ? tr('；{0} 页手调的没动', locked) : ''));
    }
    await this.save(deck);
    const patch = this.budgetsPatchOf(deck);
    if (patch) this.writebackStudio(deck, patch);
    this.changed();
  }

  // One slide's time set by hand; null hands it back to the automatic split.
  async setBudget(index: number, budgetSec: number | null, expectedDeckId?: string) {
    const deck = this.deck;
    if (!deck?.timing) return;
    if (expectedDeckId && deck.id !== expectedDeckId) return;
    if (this.isRebuildingDeck() || isDeckDeleted(deck.id)) return;
    if (deck.slides.find((s) => s.index === index)?.hidden) return;
    deck.timing = withBudget(deck.timing, deck.slides, index, budgetSec);
    await this.save(deck);
    const patch = this.budgetsPatchOf(deck);
    if (patch) this.writebackStudio(deck, patch);
    this.changed();
  }

  async setDeckWiki(wikiId: string | null) {
    const deck = this.deck;
    if (!deck) return;
    await this.assignDeckWiki(deck.id, wikiId);
  }

  async assignDeckWiki(deckId: string, wikiId: string | null): Promise<boolean> {
    if (!isSafeDeckId(deckId) || isDeckDeleted(deckId)) return false;
    const isCurrent = this.deck?.id === deckId;
    if (this.isRebuildingDeck() && (isCurrent || this.stagingDeckId === deckId)) return false;
    const deck = isCurrent ? this.deck! : await loadDeck(deckId);
    if (!deck) return false;
    const nextId = wikiId?.trim() || undefined;
    if (deck.wikiId === nextId) return true;
    deck.wikiId = nextId;
    await this.save(deck);
    if (nextId) void this.wiki?.ensureBundle(nextId);
    if (deck.studio?.studioId) {
      this.writebackStudio(deck, { wikiId: nextId ?? null });
    }
    this.changed();
    return true;
  }

  /**
   * Run deterministic Fact-Check across all slides and speaker scripts/cards of an imported PPTX/PDF Deck
   * against its linked project knowledge base (compiled pages + Q&A + raw documents + redlines + conflicts).
   */
  async runFactCheck(deckId?: string): Promise<DeckFactCheckReport | null> {
    const targetId = (deckId || this.deck?.id || '').trim();
    if (!targetId || !isSafeDeckId(targetId) || isDeckDeleted(targetId)) {
      return null;
    }
    const target = this.deck?.id === targetId ? this.deck : await loadDeck(targetId);
    if (!target || !target.wikiId || !this.wiki) {
      return null;
    }
    const loaded = await this.wiki.loadForFactCheck(target.wikiId);
    if (!loaded) return null;
    return runDeckFactCheck({
      deck: target,
      wiki: loaded.wiki,
      rawDocuments: loaded.rawDocuments,
    });
  }

  // Saves the project background, extra notes, and imported reference documents for card generation.
  async setBrief(brief: DeckBrief) {
    const deck = this.deck;
    if (!deck || this.isRebuildingDeck() || isDeckDeleted(deck.id)) return;
    if (!hasBriefContent(brief)) {
      deck.brief = undefined;
      await this.save(deck);
      this.changed();
      return;
    }

    deck.brief = {
      background: brief.background,
      notes: brief.notes,
      files: brief.files,
    };
    await this.save(deck);
    this.changed();
  }

  async readBriefFiles(paths: string[]): Promise<BriefFile[]> {
    const out: BriefFile[] = [];
    for (const p of paths) {
      out.push(await readBriefFile(p));
    }
    return out;
  }

  // Deletes a prepared deck: its cards, time plan and records go to the Trash; the presentation file stays.
  async deleteDeck(id: string): Promise<boolean> {
    if (!isSafeDeckId(id)) return false;
    if (this.running) {
      this.notify('info', tr('正在生成，等这份做完再删除'));
      this.changed();
      return false;
    }
    const wasCurrent = this.deck?.id === id;
    const prevDeck = wasCurrent ? this.deck : null;
    const prevDrift = wasCurrent ? this.drift : null;
    const prevDriftKey = wasCurrent ? this.driftKey : '';
    const name = deckTitle((prevDeck ? prevDeck.name : (await loadDeck(id))?.name) ?? '');
    markDeckDeleted(id);
    if (wasCurrent) {
      this.deck = null;
      this.drift = null;
      this.driftKey = '';
      this.changed();
    }
    await this.saving; // wait for any in-flight save before trashing; tombstone rejects late writes
    try {
      await removeDeck(id);
    } catch (err) {
      if (existsSync(deckDir(id))) {
        clearDeckDeleted(id);
        if (wasCurrent && !this.deck) {
          this.deck = prevDeck;
          this.drift = prevDrift;
          this.driftKey = prevDriftKey;
        }
      }
      this.notify('error', tr('删除失败：{0}', errorMessage(err)));
      this.changed();
      return false;
    }
    this.notify('success', tr('已删除「{0}」的提词卡，需要的话可以在废纸篓里找回', name));
    this.changed();
    return true;
  }

  // Without an id, the PDF of the deck on screen; with one, any earlier deck's (for home page covers and the stage player).
  async readPdf(id?: string): Promise<Uint8Array | null> {
    const deckId = id ?? this.deck?.id;
    if (!deckId || !isSafeDeckId(deckId)) return null;
    try {
      return await readFile(path.join(deckDir(deckId), 'slides.pdf'));
    } catch {
      const target = this.deck?.id === deckId ? this.deck : await loadDeck(deckId);
      if (!target || !isPdfPath(target.sourcePath)) return null;
      return readFile(target.sourcePath).catch(() => null);
    }
  }

  settingsChanged() {
    this.changed();
  }

  private target(deck: Deck, slide: DeckSlide): ScriptTarget | null {
    const plan = deck.timing?.slides[slide.index];
    return plan ? { sec: plan.budgetSec, chars: scriptTarget(plan.budgetSec, paceSettings().speechRate) } : null;
  }

  private async generate(
    deck: Deck,
    slides: DeckSlide[],
    scope: PrepProgress['scope'],
    instruction = '',
    part: 'cards' | 'script' = 'cards',
    doneText?: string,
    externalSignal?: AbortSignal,
    silentNotify = false,
    initialEditVersions?: Map<number, number>,
  ) {
    const { concurrency } = currentSettings();
    const llmConfig = this.resolveScriptLlmConfig();
    const effectiveConcurrency = llmConfig.engine === 'antigravity-cli' ? 1 : concurrency;
    const model = llmConfig.model;
    const pdfPath = this.pdfPath(deck);
    deck.model = model;
    const progress: PrepProgress = { scope, deckId: deck.id, name: deck.name, stage: 'generating', done: 0, total: slides.length };
    this.setProgress(progress);
    const signal = externalSignal ?? this.abortController?.signal;
    const slideByNum = new Map(slides.map((s) => [s.index, s]));
    const editVersionOf = (slideIndex: number) => this.slideEditVersions.get(`${deck.id}:${slideIndex}`) ?? 0;
    const startEditVersions = new Map(
      slides.map((s) => [s.index, initialEditVersions?.get(s.index) ?? editVersionOf(s.index)]),
    );
    const wasConcurrentlyEdited = (slideIndex: number) => editVersionOf(slideIndex) !== (startEditVersions.get(slideIndex) ?? 0);
    const revisionReason =
      part === 'script' ? tr('按时长重写口播前') : scope === 'slide' ? tr('AI 单页重写前') : tr('AI 批量生成前');

    const runOneSlide = async (slide: DeckSlide, countProgress = true) => {
      if (this.stopRequested || signal?.aborted) return;
      if (wasConcurrentlyEdited(slide.index)) {
        if (countProgress) progress.done++;
        return;
      }
      slide.status = 'generating';
      slide.error = undefined;
      this.changed();
      try {
        const target = this.target(deck, slide);
        const wikiCtx = deck.wikiId
          ? await this.wiki?.getCardContext(deck.wikiId, `${slide.title} ${slide.text}`)
          : undefined;
        if (part === 'script' && slide.cards && target) {
          const nextVerbatim = await generateScript(deck, slide, slide.cards, model, target, pdfPath, wikiCtx, signal, llmConfig);
          if (!wasConcurrentlyEdited(slide.index)) {
            await this.recordScriptRevision(deck, slide, revisionReason, 'ai');
            slide.cards = {
              ...slide.cards,
              verbatim: nextVerbatim,
            };
          }
        } else {
          const nextCards = await this.slideCardsGenerator(deck, slide, model, instruction, target, pdfPath, wikiCtx, signal, llmConfig);
          if (!wasConcurrentlyEdited(slide.index)) {
            await this.recordScriptRevision(deck, slide, revisionReason, 'ai');
            slide.cards = nextCards;
            slide.edited = false;
          }
        }
        slide.status = 'done';
      } catch (err) {
        if (wasConcurrentlyEdited(slide.index)) {
          slide.status = 'done';
          slide.error = undefined;
        } else if (this.stopRequested || signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
          slide.status = slide.cards ? 'done' : 'pending';
          slide.error = undefined;
        } else {
          slide.status = 'error';
          slide.error = errorMessage(err);
        }
      }
      if (countProgress) progress.done++;
      await this.save(deck);
      this.changed();
    };

    const runCohesiveBatch = async (
      batchSlides: DeckSlide[],
      batchPart: 'cards' | 'script',
      baseDone: number,
      markGenerating = true,
      progressSpan?: number,
    ): Promise<DeckSlide[]> => {
      if (batchSlides.length === 0 || this.stopRequested || signal?.aborted) return [];
      if (markGenerating) {
        for (const s of batchSlides) {
          if (wasConcurrentlyEdited(s.index)) continue;
          s.status = 'generating';
          s.error = undefined;
        }
        this.changed();
      }
      const queryText = batchSlides.map((s) => `${s.title} ${s.text.slice(0, 80)}`).join(' ');
      const wikiCtx = deck.wikiId ? await this.wiki?.getCardContext(deck.wikiId, queryText) : undefined;
      const res = await generateDeckCardsCohesive({
        deck,
        targetSlides: batchSlides,
        model,
        part: batchPart,
        getTarget: (s) => this.target(deck, s),
        instruction,
        pdfPath,
        wikiContext: wikiCtx,
        llmConfig,
        onProgress: (done) => {
          const delta =
            progressSpan !== undefined
              ? Math.round((done / Math.max(1, batchSlides.length)) * progressSpan)
              : done;
          progress.done = Math.max(progress.done, Math.min(progress.total, baseDone + delta));
          this.changed();
        },
        onBatchComplete: async (cardsByNum) => {
          for (const [num, cards] of cardsByNum.entries()) {
            const targetSlide = slideByNum.get(num);
            if (!targetSlide) continue;
            if (wasConcurrentlyEdited(targetSlide.index)) continue;
            await this.recordScriptRevision(deck, targetSlide, revisionReason, 'ai');
            targetSlide.cards = cards;
            if (batchPart === 'cards') targetSlide.edited = false;
            targetSlide.status = 'done';
            targetSlide.error = undefined;
          }
          await this.save(deck);
          this.changed();
        },
        signal,
      });
      return res.missingSlides;
    };

    // Multi-slide runs default to whole-deck single-shot cohesive generation so scripts connect naturally
    // end-to-end without cross-slide repetition or fractured tone.
    if (slides.length > 1) {
      const needsPerSlideVision =
        part === 'cards' &&
        !llmConfig.useCloudPdfUpload &&
        Boolean(llmConfig.vision && pdfPath);
      const imageOnlySlides = needsPerSlideVision
        ? slides.filter(
            (s) =>
              !s.hidden &&
              ((s.text.trim().length < 25 && !s.notes.trim()) || (!isPdfPath(deck.sourcePath) && Boolean(s.media))),
          )
        : [];

      try {
        if (part === 'script' || imageOnlySlides.length === 0) {
          // Pure text PPTX/PDF, Gemini cloud PDF (all pages in one PDF), or script-only rewrite -> 1 holistic pass!
          const missing = await runCohesiveBatch(slides, part, 0);
          progress.done = Math.max(progress.done, slides.length - missing.length);
          this.changed();
          if (missing.length > 0 && !this.stopRequested && !signal?.aborted) {
            await runPool(missing, effectiveConcurrency, (s) => runOneSlide(s, true), () => this.stopRequested || Boolean(signal?.aborted));
          }
        } else {
          // OpenAI-compatible vision deck with image-only/scanned pages or PPTX visual slides:
          // 1) Visually extract guidance/facts for visual pages first;
          // 2) Cohesively generate any remaining text pages;
          // 3) Run a single holistic script pass so the whole deck flows seamlessly from start to finish!
          progress.total = imageOnlySlides.length + slides.length;
          this.changed();
          await runPool(
            imageOnlySlides,
            effectiveConcurrency,
            (s) => runOneSlide(s, true),
            () => this.stopRequested || Boolean(signal?.aborted),
          );
          const imageOnlySet = new Set(imageOnlySlides.map((s) => s.index));
          const textSlides = slides.filter((s) => !imageOnlySet.has(s.index));
          if (textSlides.length > 0 && !this.stopRequested && !signal?.aborted) {
            const missingText = await runCohesiveBatch(textSlides, 'cards', progress.done);
            progress.done = Math.max(progress.done, slides.length - missingText.length);
            this.changed();
            if (missingText.length > 0 && !this.stopRequested && !signal?.aborted) {
              await runPool(missingText, effectiveConcurrency, (s) => runOneSlide(s, true), () => this.stopRequested || Boolean(signal?.aborted));
            }
          }
          const readyForCohesivePolish = slides.filter((s) => s.status === 'done' && s.cards);
          if (readyForCohesivePolish.length > 1 && !this.stopRequested && !signal?.aborted) {
            const stage3Base = progress.done;
            const stage3Span = Math.max(0, progress.total - stage3Base);
            try {
              await runCohesiveBatch(readyForCohesivePolish, 'script', stage3Base, false, stage3Span);
            } catch (polishErr) {
              if (this.stopRequested || signal?.aborted || (polishErr instanceof Error && polishErr.name === 'AbortError')) {
                throw polishErr;
              }
              console.warn('[prep] cohesive whole-deck script polish skipped after error:', errorMessage(polishErr));
            }
          }
          const finishedCount = slides.filter((s) => s.status === 'done' || s.status === 'error').length;
          progress.done = Math.max(
            progress.done,
            finishedCount === slides.length ? progress.total : Math.min(progress.total, imageOnlySlides.length + finishedCount),
          );
          this.changed();
        }
      } catch (err) {
        if (this.stopRequested || signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
          for (const s of slides) {
            if (s.status === 'generating') {
              s.status = s.cards ? 'done' : 'pending';
              s.error = undefined;
            }
          }
          await this.save(deck);
          this.changed();
        } else {
          // Graceful fallback: if a restrictive proxy rejects a whole-deck request, finish any remaining slides individually.
          console.warn('[prep] whole-deck cohesive pass failed, falling back to per-slide generation:', errorMessage(err));
          const remaining = slides.filter((s) => s.status !== 'done');
          progress.done = Math.max(progress.done, Math.max(0, progress.total - remaining.length));
          this.changed();
          if (remaining.length > 1 && effectiveConcurrency > 1) {
            await runOneSlide(remaining[0], true);
            if (!this.stopRequested && !signal?.aborted) {
              await runPool(remaining.slice(1), effectiveConcurrency, (s) => runOneSlide(s, true), () => this.stopRequested || Boolean(signal?.aborted));
            }
          } else {
            await runPool(remaining, effectiveConcurrency, (s) => runOneSlide(s, true), () => this.stopRequested || Boolean(signal?.aborted));
          }
        }
      }
    } else {
      await runPool(slides, effectiveConcurrency, (s) => runOneSlide(s, true), () => this.stopRequested || Boolean(signal?.aborted));
    }

    const failed = slides.filter((s) => s.status === 'error').length;
    const skipped = slides.filter((s) => s.status === 'pending').length;
    // Slides that never started still show their old cards, if any; mark them done again.
    for (const s of slides) if (s.status === 'pending' && s.cards) s.status = 'done';
    await this.save(deck);
    if (deck.studio?.studioId && deck.studio.slideIds) {
      const cardsBySlideId: Record<string, { cards: SlideCards; edited?: boolean }> = {};
      for (const s of slides) {
        if (s.status !== 'done' || !s.cards) continue;
        const pos = deck.slides.indexOf(s);
        const sid = pos >= 0 ? deck.studio.slideIds[pos] : undefined;
        if (sid) cardsBySlideId[sid] = { cards: s.cards, edited: Boolean(s.edited) };
      }
      if (Object.keys(cardsBySlideId).length > 0) {
        this.writebackStudio(deck, { cardsBySlideId });
      }
    }
    if (!silentNotify) {
      if (skipped) this.notify('info', tr('已停止，{0} 页没有生成', skipped));
      else if (failed) this.notify('warning', tr('完成，其中 {0} 页失败，可以单独重新生成', failed));
      else if (doneText) this.notify('success', doneText);
      else if (part === 'script') this.notify('success', scope === 'slide' ? tr('P{0} 的口播稿已按时长重写', slides[0].index) : tr('{0} 页口播稿已按时长重写', slides.length));
      else this.notify('success', scope === 'slide' ? tr('P{0} 已重新生成', slides[0].index) : tr('{0} 页提词卡全部生成好了', slides.length));
    }
  }

  private async upload(deck: Deck, scope: PrepProgress['scope'], llmConfig?: CardLlmConfig) {
    if (llmConfig?.missingKeyError) throw new LlmError(llmConfig.missingKeyError, 0);
    this.setProgress({ scope, deckId: deck.id, name: deck.name, stage: 'uploading', done: 0, total: deck.slides.length });
    deck.pdf = {
      fileUri: await uploadFile(this.pdfPath(deck), 'application/pdf', deck.name, {
        signal: this.abortController?.signal,
        ...(llmConfig?.isScriptOverride && llmConfig.apiKey !== undefined ? { apiKey: llmConfig.apiKey } : {}),
      }),
      uploadedAt: Date.now(),
      ...(llmConfig?.cloudPdfKeyFingerprint ? { keyFingerprint: llmConfig.cloudPdfKeyFingerprint } : {}),
    };
    await this.save(deck, { bumpRevision: false });
  }

  private pdfPath(deck: Deck) {
    return path.join(deckDir(deck.id), 'slides.pdf');
  }

  // Slides finish in parallel; chain the writes so two never overlap on the same file.
  // Surface write failures to this caller while keeping the queue usable for later saves.
  private save(deck: Deck, opts?: { bumpRevision?: boolean; allowCreate?: boolean }): Promise<void> {
    const write = this.saving.then(() => saveDeck(deck, opts));
    this.saving = write.catch(() => {});
    return write;
  }

  async runExclusive<T>(
    task: (signal: AbortSignal) => Promise<T>,
    opts?: { notifyError?: boolean },
  ): Promise<T | undefined> {
    if (this.running) return undefined;
    this.running = true;
    this.stopRequested = false;
    this.abortController = new AbortController();
    this.changed();
    try {
      return await task(this.abortController.signal);
    } catch (err) {
      if (!this.stopRequested && opts?.notifyError !== false) {
        this.notify('error', errorMessage(err));
      }
      if (opts?.notifyError === false) {
        throw err;
      }
      return undefined;
    } finally {
      this.abortController = null;
      this.running = false;
      this.progress = null;
      const reloadId = this.pendingReloadDeckId;
      this.pendingReloadDeckId = null;
      if (reloadId && isSafeDeckId(reloadId)) {
        const seq = ++this.openSeq;
        const fresh = await loadDeck(reloadId).catch(() => null);
        if (fresh && seq === this.openSeq && !this.running) {
          this.deck = fresh;
          this.drift = null;
        }
      }
      this.changed();
      await this.checkDrift(true);
      this.changed();
    }
  }

  private async exclusive(task: () => Promise<void>) {
    await this.runExclusive(async () => {
      await task();
    });
  }

  private setProgress(progress: PrepProgress) {
    this.progress = progress;
    this.changed();
  }

  pushNotice(kind: NoticeKind, text: string) {
    this.notify(kind, text);
  }

  private notify(kind: NoticeKind, text: string) {
    this.notice = { seq: (this.notice?.seq ?? 0) + 1, kind, text };
    this.emit('notice', this.notice);
  }

  private changed() {
    this.emit('changed', this.state());
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function scriptTailExcerpt(script: string | undefined, maxSentences = 2): string {
  const cleaned = String(script || '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  const sentences = cleaned.split(/(?<=[。！？!?])\s*/).filter(Boolean);
  if (sentences.length <= maxSentences) return cleaned.slice(-160);
  return sentences.slice(-maxSentences).join('').slice(-160);
}

function scriptHeadExcerpt(script: string | undefined, maxSentences = 2): string {
  const cleaned = String(script || '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  const sentences = cleaned.split(/(?<=[。！？!?])\s*/).filter(Boolean);
  if (sentences.length <= maxSentences) return cleaned.slice(0, 160);
  return sentences.slice(0, maxSentences).join('').slice(0, 160);
}
