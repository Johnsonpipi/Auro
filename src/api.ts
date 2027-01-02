import { hasEnglishCatalog, registerEnglishCatalog, setUiLocale, tr, type UiLocale } from '../electron/i18n';
import type {
  AssetBatchUpdatePatch,
  AssetDeleteResult,
  AssetImportResult,
  AssetIngestBytesPayload,
  AssetInlineSvgResult,
  AssetKind,
  AssetLibraryState,
  AssetReplaceFileSource,
  AssetScope,
  AssetSummary,
  AssetUpdateMetaPatch,
  AssetUsageRef,
  AssetZipExportResult,
  AssetZipImportResult,
  AudioClip,
  BriefFile,
  BuiltinIconSummary,
  CardMode,
  DeckBrief,
  DeckCheckReport,
  DeckFactCheckReport,
  DeckFocusSlidePayload,
  DeckPrepareOptions,
  DeckScriptInterjectParams,
  DeckScriptSendChatParams,
  DeckScriptTurnPayload,
  DeckScriptWorkspaceView,
  DeckSummary,
  DisplayTopologyInfo,
  FactImpactReport,
  HudStatus,
  IconColorMode,
  ImageGenProvider,
  LiveState,
  LlmCheckOptions,
  LogoVariant,
  MeetingSession,
  MeetingState,
  MemoryCandidate,
  ModelOption,
  PaceState,
  PcmChunkPayload,
  PptStyleId,
  PrepState,
  PresentationDisplayConfig,
  PresenterPrefsPatch,
  PresenterState,
  RehearsalRecord,
  SettingsPatch,
  SlideCards,
  SlideScriptRevision,
  StudioActiveStep,
  SlideTrim,
  StagePointerPayload,
  StagePointerPrefs,
  StageState,
  StudioAgentEngine,
  StudioAgentTurnPayload,
  StudioBackflowBriefCandidate,
  StudioBackflowBriefOptions,
  StudioBriefBackflowResult,
  StudioChatChannel,
  StudioFocusSlidePayload,
  StudioHubAttachment,
  StudioInterjectParams,
  StudioOutline,
  StudioOutdatedAssetRef,
  StudioProgressState,
  StudioProject,
  StudioRefTarget,
  StudioReplaceSlideIconTarget,
  StudioGenerateScriptsOptions,
  StudioGenerateScriptsResult,
  StudioScriptRewriteAction,
  StudioImportPptxOptions,
  StudioSendChatParams,
  StudioStartFromHubParams,
  StudioState,
  StudioSyncAssetsResult,
  StudioSyncPreview,
  StyleCatalog,
  StyleDetail,
  StorageCleanupCategory,
  StorageCleanupResult,
  StorageOverview,
  TtsProvider,
  TtsSynthesizeRequest,
  TtsSynthesizeResult,
  TtsTestResult,
  TtsVoiceOption,
  WikiAgentAccessInfo,
  WikiChatAttachment,
  WikiChatModelSelection,
  WikiChatScope,
  WikiChatSendParams,
  WikiChatTurnPayload,
  WikiClusterProposalInput,
  WikiClusterSuggestion,
  WikiDeleteSourceDetailedResult,
  WikiDeleteSourceOptions,
  WikiDetail,
  WikiExtractQaResult,
  WikiFactChange,
  WikiFactLedger,
  WikiIngestOptions,
  WikiPageSlug,
  WikiPageSnapshot,
  WikiPageSnapshotDetail,
  WikiPathTarget,
  WikiQaDraft,
  WikiQaSimilarityMatch,
  WikiResolvedPath,
  WikiSourceCitationCount,
  WikiState,
  WikiSearchHit,
} from '../electron/types';

// Typed view of what electron/preload.ts exposes on window.api.
interface Api {
  initialUiLocale?: UiLocale;
  getUiLocale(): Promise<UiLocale>;
  onUiLocale(callback: (locale: UiLocale) => void): () => void;
  onAppNotice?(callback: (notice: NonNullable<PrepState['notice']>) => void): () => void;
  platform?: 'darwin' | 'win32' | 'linux' | string;
  isDevProfile?: boolean;
  getHudStatus(): Promise<HudStatus>;
  onHudStatus(callback: (status: HudStatus) => void): () => void;
  onHudScroll(callback: (deltaPx: number) => void): () => void;
  onHudBeat(callback: (delta: number) => void): () => void;
  onHudBeatAt(callback: (beat: number) => void): () => void;
  resizeHud(height: number): void;
  dragHud(phase: 'start' | 'move' | 'end'): void;

  onPrepState(callback: (state: PrepState) => void): () => void;
  getPrepState(): Promise<PrepState>;
  refreshPresentations(): Promise<void>;
  listDecks(): Promise<DeckSummary[]>;
  deleteDeck(id: string): Promise<boolean>; // the prepared cards and records, to the Trash; the .pptx stays
  openDeck(id: string): Promise<void>;
  chooseFile(): Promise<string | null>;
  pathForFile(file: File): string;
  selectSlide(index: number): void;
  prepare(sourcePath: string, talkSec: number, qaSec: number, wikiId?: string, options?: DeckPrepareOptions): Promise<void>; // the length first: it sets each script's length
  openInPowerPoint(sourcePath: string): Promise<void>;
  // Opens it in PowerPoint if need be and starts the slide show at `slide` (default 1), or moves a running show there.
  startSlideShow(
    sourcePath: string,
    slide?: number,
    options?: { player?: 'stage' | 'powerpoint'; displayConfig?: Partial<PresentationDisplayConfig> },
  ): Promise<void>;
  syncDeck(pictures: boolean): Promise<void>; // bring the cards up to the saved file; `pictures`: also redo slides where only an image changed
  regenerateSlide(index: number, instruction: string): Promise<void>;
  stop(): Promise<void>;
  updateCards(index: number, cards: SlideCards, expectedDeckId?: string): Promise<void>;
  generateTrims(): Promise<void>;
  setTrim(index: number, trim: SlideTrim, expectedDeckId?: string): Promise<void>;
  readPdf(deckId?: string): Promise<Uint8Array | null>;
  setTiming(talkSec: number, qaSec: number, fresh?: boolean): Promise<void>;
  setBudget(index: number, budgetSec: number | null, expectedDeckId?: string): Promise<void>;
  applyRehearsal(id: string | null): Promise<void>; // split the time the way that run went; null: by content again
  listRehearsals(deckId: string): Promise<RehearsalRecord[]>; // newest first
  deleteRehearsal(deckId: string, id: string): Promise<boolean>; // to the Trash
  onRehearsalSaved(callback: (saved: { deckId: string; id: string }) => void): () => void;
  rewriteScripts(indices?: number[]): Promise<void>; // only the scripts, to each slide's time; no indices: every one that no longer fits
  setBrief(brief: DeckBrief): Promise<void>;
  setDeckWiki(wikiId: string | null): Promise<void>;
  assignDeckWiki(deckId: string, wikiId: string | null): Promise<boolean>;
  chooseBriefFiles(): Promise<BriefFile[]>;

  // 外部导入 PPT/PDF 讲稿工作台 (External Deck Script Workbench)
  onPrepScriptState(callback: (state: DeckScriptWorkspaceView) => void): () => void;
  onPrepScriptTurn(callback: (payload: DeckScriptTurnPayload) => void): () => void;
  onPrepFocusSlide(callback: (payload: DeckFocusSlidePayload) => void): () => void;
  prepGetScriptState(): Promise<DeckScriptWorkspaceView>;
  prepSendScriptChat(params: DeckScriptSendChatParams): Promise<void>;
  prepInterjectScriptChat(params: DeckScriptInterjectParams): Promise<{ queued: boolean }>;
  prepStopScriptChat(): Promise<void>;
  prepNewScriptSession(title?: string): Promise<{ sessionId: string } | null>;
  prepSwitchScriptSession(sessionId: string): Promise<void>;
  prepDeleteScriptSession(sessionId: string): Promise<void>;
  prepUndoScriptTurn(messageId: string): Promise<boolean>;
  prepGetScriptRevision(slideId: string, revisionId: string): Promise<SlideScriptRevision | null>;
  prepRestoreScriptRevision(slideId: string, revisionId: string): Promise<boolean>;
  prepRewriteSlideCards(
    slideIndex: number,
    action: StudioScriptRewriteAction,
    customInstruction?: string,
  ): Promise<boolean>;
  prepGenerateDeckScripts(opts?: StudioGenerateScriptsOptions): Promise<StudioGenerateScriptsResult>;
  prepRunFactCheck(deckId?: string): Promise<DeckFactCheckReport | null>;

  onPaceState(callback: (state: PaceState) => void): () => void;
  getPaceState(): Promise<PaceState>;
  togglePace(): Promise<void>;
  advancePace(): Promise<void>;
  resetPace(): Promise<void>;

  onLiveState(callback: (state: LiveState) => void): () => void;
  getLiveState(): Promise<LiveState>;
  onWindowFullscreen?(callback: (fullscreen: boolean) => void): () => void;
  getWindowFullscreen?(): Promise<boolean>;
  onWindowMaximized?(callback: (maximized: boolean) => void): () => void;
  getWindowMaximized?(): Promise<boolean>;
  minimizeWindow?(): Promise<void>;
  toggleMaximizeWindow?(): Promise<boolean>;
  closeWindow?(): Promise<void>;
  setTitleBarOverlay?(opts: {
    color?: string;
    symbolColor?: string;
    height?: number;
    backgroundColor?: string;
  }): Promise<boolean>;
  setMode(mode: CardMode): Promise<void>;
  setHudHidden(hidden: boolean): Promise<void>;
  togglePrompter(): Promise<void>;
  collapseToMini(): Promise<void>;
  expandFromMini(): Promise<void>;
  writeClipboardText?(text: string): Promise<void>;
  openExternalUrl(url: string): Promise<boolean>;
  resizeMini(height: number): void;
  dragMini(phase: 'start' | 'move' | 'end'): void;

  // 会议助手 (Meeting Assistant & Project Memory)
  onMeetingState(callback: (state: MeetingState) => void): () => void;
  onMeetingLevel(callback: (level: number) => void): () => void;
  getMeetingState(): Promise<MeetingState>;
  getMeeting(id: string): Promise<MeetingSession | null>;
  openMeeting(id: string | null): Promise<MeetingSession | null>;
  startMeetingRecording(opts: { mode: 'online' | 'offline'; projectId?: string | null; title?: string }): Promise<MeetingSession | null>;
  stopMeetingRecording(): Promise<MeetingSession | null>;
  pauseMeetingRecording(): Promise<MeetingState>;
  resumeMeetingRecording(): Promise<MeetingState>;
  discardMeetingRecording(): Promise<boolean>;
  toggleMeetingRecording(opts?: { mode?: 'online' | 'offline'; projectId?: string | null; title?: string }): Promise<MeetingState>;
  addMeetingBookmark(note?: string): Promise<MeetingSession | null>;
  chooseImportMeetingAudio(opts?: { projectId?: string | null }): Promise<MeetingSession | null>;
  importMeetingAudio(filePath: string, opts?: { projectId?: string | null; title?: string }): Promise<MeetingSession>;
  retranscribeMeeting(meetingId: string, options?: { onlyFailed?: boolean }): Promise<MeetingSession | null>;
  reprocessMeeting(meetingId: string): Promise<MeetingSession | null>;
  updateMeetingMeta(meetingId: string, patch: { title?: string; projectId?: string | null }): Promise<MeetingSession | null>;
  updateMeetingCandidate(meetingId: string, candidateId: string, patch: Partial<MemoryCandidate>): Promise<MeetingSession | null>;
  commitMeetingMemories(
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
  }>;
  deleteMeeting(meetingId: string): Promise<boolean>;
  exportMeetingMarkdown(meetingId: string): Promise<string | null>;
  testTranscribe(clip: AudioClip): Promise<{ text: string; ms: number }>;

  listenReady(): void;
  listenError(message: string): void;
  listenSystemAudio(problem: string | null): void;
  listenVoice(mic: boolean, system: boolean): void;
  listenLevel(level: number): void;
  listenClip(clip: AudioClip): void;
  listenPcm?(chunk: PcmChunkPayload): void;
  onListenPaused?(callback: (paused: boolean) => void): () => void;

  updateSettings(patch: SettingsPatch): Promise<void>;
  setShortcutsRecording(active: boolean): Promise<void>;
  listModels(check?: string | LlmCheckOptions): Promise<ModelOption[]>;
  pingModel(model: string, check?: string | LlmCheckOptions): Promise<number>;
  testImageGen(opts?: {
    provider?: ImageGenProvider;
    codexBin?: string;
    geminiModel?: string;
    openaiBaseUrl?: string;
    openaiModel?: string;
    apiKey?: string;
  }): Promise<{ ok: boolean; detail: string }>;
  testTts(opts?: {
    provider?: TtsProvider;
    model?: string;
    baseUrl?: string;
    voice?: string;
    apiKey?: string;
  }): Promise<TtsTestResult>;
  ttsListVoices(provider?: TtsProvider, model?: string): Promise<TtsVoiceOption[]>;
  ttsSynthesize(req: TtsSynthesizeRequest): Promise<TtsSynthesizeResult>;
  getStorageOverview(): Promise<StorageOverview>;
  clearStorageCategory(category: StorageCleanupCategory | 'allCaches'): Promise<StorageCleanupResult>;
  openAppDataDir(): Promise<string>;
  testStudioAgent(opts?: {
    engine?: StudioAgentEngine;
    cliBin?: string;
    codexModel?: string;
    codexEffort?: '' | 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';
    claudeBin?: string;
    claudeModel?: string;
    agyBin?: string;
    agyModel?: string;
    agyEffort?: '' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  }): Promise<{ ok: boolean; detail: string }>;
  listStudioAgentModels(opts?: {
    engine?: StudioAgentEngine;
    cliBin?: string;
    agyBin?: string;
  }): Promise<ModelOption[]>;

  getStageState(): Promise<StageState | null>;
  onStageState(callback: (state: StageState) => void): () => void;
  onStagePointer(callback: (payload: StagePointerPayload) => void): () => void;
  readStagePdf(): Promise<Uint8Array | null>;
  stageGoTo(slide: number): void;
  stageStep(delta: number): void;
  stageSetBlackout?(blackout: boolean): void;
  closeStage(): void;

  getPresenterState(): Promise<PresenterState>;
  onPresenterState(callback: (state: PresenterState) => void): () => void;
  onPresenterScroll(callback: (deltaPx: number) => void): () => void;
  presenterSetPreferHud(preferHud: boolean): Promise<void>;
  presenterSwapDisplays(): Promise<void>;
  presenterUpdatePrefs(patch: PresenterPrefsPatch): Promise<void>;
  presenterSetFillScreen(fill: boolean): Promise<boolean>;
  sendPresenterPointer(payload: StagePointerPayload): void;

  getDisplayTopology(opts?: { refresh?: boolean }): Promise<DisplayTopologyInfo>;
  setDisplayConfig(
    patch: Partial<PresentationDisplayConfig> & { reset?: boolean },
  ): Promise<DisplayTopologyInfo>;
  identifyDisplays(): Promise<void>;
  setMirrorOverride(displayId: number | null): Promise<DisplayTopologyInfo>;
  setStagePointerPrefs(patch: Partial<StagePointerPrefs>): Promise<StagePointerPrefs>;
  enterTempExtendMode(): Promise<{
    ok: boolean;
    switched: boolean;
    reason?: string;
    error?: string;
    info: DisplayTopologyInfo;
  }>;
  restoreTempMirrorMode(): Promise<{
    ok: boolean;
    restored: boolean;
    reason?: string;
    error?: string;
    info: DisplayTopologyInfo;
  }>;

  onStudioState(callback: (state: StudioState) => void): () => void;
  onStudioProgress(callback: (payload: StudioProgressState) => void): () => void;
  onStudioAgentTurn(callback: (payload: StudioAgentTurnPayload) => void): () => void;
  onStudioFocusSlide(callback: (payload: StudioFocusSlidePayload) => void): () => void;
  onStudioSectionUpdated(
    callback: (payload: { studioId: string; slideIndex: number; sectionHtml: string }) => void,
  ): () => void;
  onStudioRailReconciled(callback: (payload: { studioId: string; sections?: string[] }) => void): () => void;
  getStudioState(): Promise<StudioState>;
  studioPickHubFiles(kind: 'any' | 'doc' | 'image' | 'video'): Promise<StudioHubAttachment[]>;
  studioInspectHubPaths(filePaths: string[]): Promise<StudioHubAttachment[]>;
  studioStartFromHub(params: StudioStartFromHubParams): Promise<{ projectId: string } | null>;
  studioChooseImportPptx(opts?: StudioImportPptxOptions): Promise<{ projectId: string } | null>;
  studioImportPptx(
    pptxPath: string,
    opts?: StudioImportPptxOptions,
  ): Promise<{ projectId: string } | null>;
  studioStartProjectShow(
    id: string,
    fromSlide?: number,
    options?: { displayConfig?: Partial<PresentationDisplayConfig> },
  ): Promise<void>;
  studioRenameProject(id: string, title: string): Promise<void>;
  studioExportProjectPdf(id: string): Promise<void>;
  studioExportProjectPptx(id: string): Promise<void>;
  studioExportProjectHtml(id: string): Promise<void>;
  studioCreateProject(title?: string, styleId?: PptStyleId): Promise<StudioProject>;
  studioOpenProject(id: string): Promise<boolean>;
  studioDeleteProject(id: string): Promise<void>;
  studioGetStyleDetail(styleId: PptStyleId): Promise<StyleDetail | null>;
  studioChooseTemplateSources(opts?: {
    prompt?: string;
    autoRunAgent?: boolean;
    extractPlaybook?: boolean;
  }): Promise<{ projectId: string } | null>;
  studioStartTemplateProject(params: {
    filePaths?: string[];
    prompt?: string;
    autoRunAgent?: boolean;
    extractPlaybook?: boolean;
  }): Promise<{ projectId: string } | null>;
  studioChooseDesignSources(): Promise<void>;
  studioAttachDesignSources(filePaths: string[]): Promise<void>;
  studioPublishTemplate(projectId?: string): Promise<StyleCatalog | null>;
  studioOpenTemplateWorkspace(styleId: PptStyleId): Promise<{ projectId: string } | null>;
  studioForkStyleToTemplate(styleId: PptStyleId, customName?: string): Promise<{ projectId: string } | null>;
  studioRenameCustomStyle(styleId: PptStyleId, name: string): Promise<StyleCatalog | null>;
  studioDeleteCustomStyle(styleId: PptStyleId): Promise<boolean>;
  studioExportCustomStyle(styleId: PptStyleId): Promise<import('../electron/types').StyleExportResult | null>;
  studioChooseImportCustomStyle(): Promise<import('../electron/types').StyleImportResult | null>;
  studioImportCustomStyle(
    filePath: string,
    conflictStrategy?: import('../electron/types').StyleImportConflictStrategy,
  ): Promise<import('../electron/types').StyleImportResult>;
  studioListPlaybooks(): Promise<import('../electron/types').DeckPlaybookCatalogItem[]>;
  studioRenameCustomPlaybook(
    playbookId: import('../electron/types').DeckPlaybookId,
    name: string,
  ): Promise<import('../electron/types').DeckPlaybookCatalogItem>;
  studioDeleteCustomPlaybook(playbookId: import('../electron/types').DeckPlaybookId): Promise<boolean>;
  studioExportCustomPlaybook(
    playbookId: import('../electron/types').DeckPlaybookId,
  ): Promise<import('../electron/types').PlaybookExportResult | null>;
  studioChooseImportCustomPlaybook(): Promise<import('../electron/types').PlaybookImportResult | null>;
  studioImportCustomPlaybook(
    filePath: string,
    conflictStrategy?: import('../electron/types').StyleImportConflictStrategy,
  ): Promise<import('../electron/types').PlaybookImportResult>;
  studioDetectZipArchiveKind(filePath: string): Promise<'playbook' | 'style'>;
  studioChooseBriefFiles(): Promise<void>;
  studioAttachBriefPaths(filePaths: string[]): Promise<void>;
  studioRemoveBriefFile(index: number): Promise<void>;
  studioChooseUploadedImages(): Promise<import('../electron/types').StudioUploadedImage[]>;
  studioAttachUploadedImages(
    items: Array<{ filePath?: string; name?: string; dataUrl?: string }>,
  ): Promise<import('../electron/types').StudioUploadedImage[]>;
  studioRemoveUploadedImage(imageId: string): Promise<void>;
  studioChooseUploadedVideos(): Promise<import('../electron/types').StudioUploadedVideo[]>;
  studioAttachUploadedVideos(filePaths: string[]): Promise<import('../electron/types').StudioUploadedVideo[]>;
  studioRemoveUploadedVideo(videoId: string): Promise<void>;
  studioSaveUploadedVideoPoster(
    videoId: string,
    posterDataUrl: string,
    durationSec?: number,
    expectedProjectId?: string,
  ): Promise<boolean>;
  studioUpdateBrief(patch: { background?: string; notes?: string }, expectedProjectId?: string): Promise<void>;
  studioSendChat(params: StudioSendChatParams): Promise<void>;
  studioInterject(params: StudioInterjectParams): Promise<{ queued: boolean }>;
  studioNewSession(title?: string, channel?: StudioChatChannel): Promise<{ sessionId: string } | null>;
  studioSwitchSession(sessionId: string, channel?: StudioChatChannel): Promise<void>;
  studioDeleteSession(sessionId: string, channel?: StudioChatChannel): Promise<void>;
  studioSaveOutline(outline: StudioOutline, expectedProjectId?: string): Promise<void>;
  studioExportOutline(): Promise<void>;
  studioGenerateDeck(opts?: { onlyPending?: boolean }): Promise<void>;
  studioStop(): Promise<void>;
  studioUpdateSection(
    slideIndex: number,
    sectionHtml: string,
    reason?: string,
    expectedProjectId?: string,
  ): Promise<void>;
  studioUpdateCards(slideIndex: number, cards: SlideCards, expectedProjectId?: string): Promise<boolean>;
  studioDismissCardsStale(slideIndex: number): Promise<void>;
  studioUpdateSlideBudget(slideIndex: number, budgetSec: number): Promise<void>;
  studioRewriteSlideCards(
    slideIndex: number,
    action: StudioScriptRewriteAction,
    customInstruction?: string,
  ): Promise<boolean>;
  studioRebalanceScripts(talkSec: number, rewriteStaleScripts?: boolean): Promise<void>;
  studioGenerateDeckScripts(
    opts?: StudioGenerateScriptsOptions,
  ): Promise<
    StudioGenerateScriptsResult & {
      aborted?: boolean;
      failed?: boolean;
      error?: string;
      projectId?: string;
    }
  >;
  studioRailMutate(
    sections: string[],
    op?: { op?: string; index?: number; from?: number; to?: number },
    expectedProjectId?: string,
  ): Promise<void>;
  studioSwitchLayout(slideIndex: number, layoutId: string): Promise<void>;
  studioStepDelta(slideIndex: number, delta: 1 | -1, targetText?: string): Promise<{ changed: boolean; message: string }>;
  studioShortenOverflow(
    slideIndex: number,
    targetSnippet?: string,
    issues?: { why: string; text: string }[],
  ): Promise<void>;
  studioRestoreRevision(slideId: string, revId: string): Promise<void>;
  studioRestoreScriptRevision(slideId: string, revId: string): Promise<boolean>;
  studioGetScriptRevision(slideId: string, revId: string): Promise<SlideScriptRevision | null>;
  studioUndoSlide(slideIndex: number): Promise<boolean>;
  studioRedoSlide(slideIndex: number): Promise<boolean>;
  studioUndoAgentTurn(messageId: string, channel?: StudioChatChannel): Promise<boolean>;
  studioApplyTweaks(patch: {
    styleId?: PptStyleId;
    brandName?: string;
    projectName?: string;
    talkSec?: number;
    qaSec?: number;
  }): Promise<void>;
  studioChooseLogo(): Promise<void>;
  studioSaveUploadedImageToAssets(
    imageId: string,
    opts: {
      scope: AssetScope;
      wikiId?: string | null;
      kind?: AssetKind;
      name?: string;
      tags?: string[];
      description?: string;
      logoVariant?: LogoVariant;
      iconColorMode?: IconColorMode;
    },
    expectedStudioId?: string,
  ): Promise<{ asset: AssetSummary; duplicated: boolean }>;
  studioAttachLibraryAssets(
    assetIds: string[],
    expectedStudioId?: string,
  ): Promise<import('../electron/types').StudioUploadedImage[]>;
  studioApplyAssetToSlot(slotId: string, assetId: string, expectedStudioId?: string): Promise<void>;
  studioApplyAssetAsLogo(assetId: string, expectedStudioId?: string): Promise<void>;
  studioReplaceSlideIcon(
    slideIndex: number,
    target: StudioReplaceSlideIconTarget,
    assetId: string,
    expectedStudioId?: string,
  ): Promise<void>;
  studioCheckOutdatedAssets(expectedStudioId?: string): Promise<StudioOutdatedAssetRef[]>;
  studioSyncOutdatedAssets(
    assetIds?: string[],
    expectedStudioId?: string,
  ): Promise<StudioSyncAssetsResult>;
  studioGenerateImages(slotIds?: string[], force?: boolean): Promise<void>;
  studioChooseSlotImage(slotId: string): Promise<void>;
  studioAttachSlotImage(slotId: string, filePath: string): Promise<void>;
  studioChooseSlotVideo(slotId: string): Promise<{ projectId: string; slotId: string; src: string; copiedFresh: boolean } | null>;
  studioStageSlotVideo(slotId: string, filePath: string): Promise<{ projectId: string; slotId: string; src: string; copiedFresh: boolean } | null>;
  studioStageSlotVideoBytes(
    slotId: string,
    fileName: string,
    bytes: Uint8Array,
  ): Promise<{ projectId: string; slotId: string; src: string; copiedFresh: boolean } | null>;
  studioCommitSlotVideo(
    slotId: string,
    expectedProjectId: string,
    relSrc: string,
    posterDataUrl?: string,
    durationSec?: number,
  ): Promise<boolean>;
  studioDiscardStagedSlotVideo(projectId: string, relSrc: string, copiedFresh: boolean): Promise<void>;
  studioAttachSlotVideo(slotId: string, filePath: string): Promise<{ projectId: string; slotId: string; src: string } | null>;
  studioSaveSlotVideoPoster(
    slotId: string,
    posterDataUrl: string,
    durationSec?: number,
    expectedProjectId?: string,
    expectedSrc?: string,
  ): Promise<boolean>;
  studioUpdateSlotVideoOptions(
    slotId: string,
    options: { autoplay?: boolean; loop?: boolean; muted?: boolean; fit?: 'contain' | 'cover' },
  ): Promise<void>;
  studioUpdateSlotPrompt(slotId: string, prompt: string, expectedProjectId?: string): Promise<void>;
  studioWriteSidecar(fileName: string, content: string, expectedProjectId?: string): Promise<void>;
  studioRunCheck(): Promise<DeckCheckReport | undefined>;
  studioRunFactCheck(projectId?: string): Promise<DeckFactCheckReport | null>;
  studioListBackflowBriefFiles(projectId?: string, targetWikiId?: string): Promise<StudioBackflowBriefCandidate[]>;
  studioBackflowBriefToWiki(
    projectId?: string,
    opts?: StudioBackflowBriefOptions,
  ): Promise<StudioBriefBackflowResult>;
  studioExportPdf(): Promise<void>;
  studioExportPptx(): Promise<void>;
  studioExportHtml(): Promise<void>;
  studioPreviewSync(expectedProjectId?: string): Promise<StudioSyncPreview>;
  studioSyncToPrep(keepEditedCards?: boolean, expectedProjectId?: string): Promise<string | null>;
  studioSetWiki(wikiId: string | null): Promise<void>;
  studioAssignProjectWiki(studioId: string, wikiId: string | null): Promise<boolean>;
  studioStartPreviewShow(
    fromSlide?: number,
    options?: { displayConfig?: Partial<PresentationDisplayConfig> },
  ): Promise<void>;

  // Project Knowledge Base (LLM Wiki)
  onWikiState(callback: (state: WikiState) => void): () => void;
  onWikiChatTurn(callback: (payload: WikiChatTurnPayload) => void): () => void;
  getWikiState(): Promise<WikiState>;
  wikiSearchKnowledge(query: string): Promise<WikiSearchHit[]>;
  wikiOpen(id: string | null): Promise<WikiDetail | null>;
  wikiCreate(input: { name: string; description?: string; accentColor?: string; icon?: string; open?: boolean }): Promise<WikiDetail>;
  wikiUpdateMeta(
    id: string,
    patch: { name?: string; description?: string; accentColor?: string; icon?: string; pinned?: boolean; archived?: boolean },
  ): Promise<WikiDetail | null>;
  wikiDelete(id: string): Promise<boolean>;
  wikiUpdatePage(id: string, slug: WikiPageSlug, markdown: string): Promise<WikiDetail | null>;
  wikiListSnapshots(id: string, slug: WikiPageSlug): Promise<WikiPageSnapshot[]>;
  wikiReadSnapshot(id: string, slug: WikiPageSlug, snapshotId: string): Promise<WikiPageSnapshotDetail | null>;
  wikiRestoreSnapshot(id: string, slug: WikiPageSlug, snapshotId: string): Promise<WikiDetail | null>;
  wikiChooseFiles(id: string): Promise<WikiDetail | null>;
  wikiIngestPaths(id: string, filePaths: string[], opts?: WikiIngestOptions): Promise<WikiDetail | null>;
  wikiIngestFiles(id: string, filePaths: string[], opts?: WikiIngestOptions): Promise<WikiDetail | null>;
  wikiIngestNote(id: string, title: string, text: string): Promise<WikiDetail | null>;
  wikiReadRaw(id: string, sourceId: string): Promise<{ name: string; content: string } | null>;
  wikiCountSourceCitations(id: string, sourceId: string): Promise<WikiSourceCitationCount>;
  wikiDeleteRaw(id: string, sourceId: string, opts?: WikiDeleteSourceOptions): Promise<WikiDetail | null>;
  wikiDeleteRawSource(id: string, sourceId: string, opts?: WikiDeleteSourceOptions): Promise<WikiDetail | null>;
  wikiDeleteRawSourceDetailed(
    id: string,
    sourceId: string,
    opts?: WikiDeleteSourceOptions,
  ): Promise<WikiDeleteSourceDetailedResult>;
  wikiGetFactLedger(id: string): Promise<WikiFactLedger | null>;
  wikiGetImpactReport(id: string): Promise<FactImpactReport | null>;
  wikiDismissImpactReport(id: string): Promise<boolean>;
  wikiRefreshImpactReport(id: string, changes?: WikiFactChange[]): Promise<FactImpactReport | null>;
  wikiAnalyzeImpact(id: string, changes?: WikiFactChange[]): Promise<FactImpactReport | null>;
  wikiCaptureQa(
    id: string,
    drafts: WikiQaDraft[],
  ): Promise<{
    created: number;
    merged: number;
    appliedDraftIds: string[];
    appliedDraftIndices: number[];
    skippedCount: number;
    wiki: WikiDetail | null;
  }>;
  wikiUpsertQa(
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
  ): Promise<WikiDetail | null>;
  wikiDeleteQa(id: string, qaId: string): Promise<WikiDetail | null>;
  wikiResolveConflict(id: string, conflictId: string, choice: 'keep' | 'adopt'): Promise<WikiDetail | null>;
  wikiDetectSimilarQa(id: string, questions: string[]): Promise<WikiQaSimilarityMatch[]>;
  wikiOpenInFinder(id: string): Promise<void>;
  wikiGetPath(id: string, target?: WikiPathTarget): Promise<WikiResolvedPath | null>;
  wikiGetAgentAccess(id: string): Promise<WikiAgentAccessInfo | null>;
  wikiChat(params: WikiChatSendParams): Promise<WikiDetail | null>;
  wikiChat(id: string, prompt: string, scope?: WikiChatScope): Promise<WikiDetail | null>;
  wikiStopChat(wikiId: string): Promise<void>;
  wikiClearChat(id: string): Promise<WikiDetail | null>;
  wikiMarkChatSavedQa(id: string, messageId: string): Promise<WikiDetail | null>;
  wikiNewChatSession(wikiId: string, title?: string): Promise<WikiDetail | null>;
  wikiSwitchChatSession(wikiId: string, sessionId: string): Promise<WikiDetail | null>;
  wikiDeleteChatSession(wikiId: string, sessionId: string): Promise<WikiDetail | null>;
  wikiRenameChatSession(wikiId: string, sessionId: string, title: string): Promise<WikiDetail | null>;
  wikiSetChatModel(wikiId: string, modelSelection: WikiChatModelSelection): Promise<WikiDetail | null>;
  wikiExtractQaFromChat(wikiId: string, messageId: string): Promise<WikiExtractQaResult | null>;
  wikiPickChatFiles(kind?: 'any' | 'doc' | 'image'): Promise<WikiChatAttachment[]>;
  wikiInspectChatAttachments(filePaths: string[]): Promise<WikiChatAttachment[]>;
  wikiSuggestClusters(proposals: WikiClusterProposalInput[]): Promise<WikiClusterSuggestion[]>;

  // PPT Asset Library (Global & Project Visual Assets)
  onAssetsState(callback: (state: AssetLibraryState) => void): () => void;
  getAssetsState(): Promise<AssetLibraryState>;
  assetChooseFiles(opts?: {
    scope?: AssetScope;
    wikiId?: string | null;
    defaultKind?: AssetKind;
    tags?: string[];
  }): Promise<AssetImportResult>;
  assetIngestPaths(
    filePaths: string[],
    opts?: {
      scope?: AssetScope;
      wikiId?: string | null;
      kind?: AssetKind;
      tags?: string[];
      description?: string;
      logoVariant?: LogoVariant;
      iconColorMode?: IconColorMode;
    },
  ): Promise<AssetImportResult>;
  assetIngestBytes(payload: AssetIngestBytesPayload): Promise<{ asset: AssetSummary; duplicated: boolean }>;
  assetUpdateMeta(id: string, patch: AssetUpdateMetaPatch): Promise<AssetSummary | null>;
  assetSetBrandDefault(id: string, enabled: boolean): Promise<AssetSummary | null>;
  assetGetUsages(id: string): Promise<AssetUsageRef[]>;
  assetGetInlineSvg(
    id: string,
    opts?: { colorMode?: IconColorMode; stripDimensions?: boolean },
  ): Promise<AssetInlineSvgResult | null>;
  assetDelete(ids: string[]): Promise<AssetDeleteResult>;
  assetOpenInFinder(id?: string): Promise<void>;
  assetAnalyze(ids: string[], opts?: { force?: boolean }): Promise<AssetSummary[]>;
  assetReplaceFile(id: string, source: AssetReplaceFileSource): Promise<AssetSummary | null>;
  assetBatchUpdateMeta(ids: string[], patch: AssetBatchUpdatePatch): Promise<AssetSummary[]>;
  assetChooseImportZip(opts?: {
    scope?: AssetScope;
    wikiId?: string | null;
    kind?: AssetKind;
    tags?: string[];
  }): Promise<AssetZipImportResult | null>;
  assetImportZipPath(
    zipPath: string,
    opts?: { scope?: AssetScope; wikiId?: string | null; kind?: AssetKind; tags?: string[] },
  ): Promise<AssetZipImportResult>;
  assetExportZip(ids?: string[]): Promise<AssetZipExportResult | null>;
  assetListBuiltinIcons(opts?: {
    category?: string;
    query?: string;
    limit?: number;
  }): Promise<BuiltinIconSummary[]>;
}

export const api = (window as unknown as { api: Api }).api;

let inflightStudioState: Promise<StudioState> | null = null;
let recentStudioState: { value: StudioState; at: number } | null = null;
let studioCacheEpoch = 0;
const STUDIO_STATE_DEDUP_MS = 250;

export function invalidateStudioStateCache(): void {
  studioCacheEpoch += 1;
  recentStudioState = null;
  inflightStudioState = null;
}

// Deduplicates concurrent cold-start getStudioState() calls between Prep and StudioHub/StudioWorkspace.
export function fetchStudioStateShared(opts?: { force?: boolean }): Promise<StudioState> {
  const now = Date.now();
  if (!opts?.force && recentStudioState && now - recentStudioState.at < STUDIO_STATE_DEDUP_MS) {
    return Promise.resolve(recentStudioState.value);
  }
  if (opts?.force) {
    studioCacheEpoch += 1;
    recentStudioState = null;
    inflightStudioState = null;
  }
  if (!inflightStudioState) {
    const epoch = studioCacheEpoch;
    const req = api
      .getStudioState()
      .then((state) => {
        if (epoch === studioCacheEpoch) {
          recentStudioState = { value: state, at: Date.now() };
        }
        return state;
      })
      .finally(() => {
        if (inflightStudioState === req) {
          inflightStudioState = null;
        }
      });
    inflightStudioState = req;
  }
  return inflightStudioState;
}

const localeAddonLoaders = new Set<(locale: UiLocale) => Promise<void>>();
let localeSubscribed = false;
let localeApplySeq = 0;

export function registerLocaleAddonLoader(loader: (locale: UiLocale) => Promise<void>): () => void {
  localeAddonLoaders.add(loader);
  return () => localeAddonLoaders.delete(loader);
}

async function ensureLocaleAssets(locale: UiLocale): Promise<void> {
  const tasks: Array<Promise<void>> = [];
  if (locale === 'en' && !hasEnglishCatalog()) {
    tasks.push(
      import('../electron/locales/en')
        .then((mod) => {
          registerEnglishCatalog(mod.english);
        })
        .catch((err) => {
          console.error('[i18n] failed to load English catalog:', err);
        }),
    );
  }
  for (const loader of localeAddonLoaders) {
    tasks.push(
      Promise.resolve()
        .then(() => loader(locale))
        .catch((err) => {
          console.error('[i18n] failed to load locale addon:', err);
        }),
    );
  }
  if (tasks.length > 0) await Promise.all(tasks);
}

function applyLocaleDom(locale: UiLocale): void {
  document.documentElement.lang = locale;
  setUiLocale(locale);
  switch (location.pathname.split('/').pop()) {
    case 'mini.html': document.title = tr('放映小窗'); break;
    case 'stage.html': document.title = tr('全屏放映'); break;
    case 'presenter.html': document.title = tr('演讲工作台'); break;
  }
}

async function applyLocaleAsync(locale: UiLocale): Promise<void> {
  const seq = ++localeApplySeq;
  await ensureLocaleAssets(locale);
  if (seq !== localeApplySeq) return;
  applyLocaleDom(locale);
}

function ensureLocaleListener(): void {
  if (localeSubscribed) return;
  localeSubscribed = true;
  api.onUiLocale((locale) => {
    void applyLocaleAsync(locale);
  });
}

function reconcileUiLocaleInBackground(appliedLocale: UiLocale, appliedSeq: number): void {
  if (typeof api?.getUiLocale !== 'function') return;
  void api
    .getUiLocale()
    .then((latest) => {
      if (localeApplySeq !== appliedSeq) return;
      if (latest !== appliedLocale) {
        void applyLocaleAsync(latest);
      }
    })
    .catch(() => {});
}

// Fast synchronous boot path for default zh-CN when preload exposed initialUiLocale synchronously.
// Returns true if locale is already applied and React can mount immediately without awaiting IPC/imports.
export function initUiLocaleSync(): boolean {
  ensureLocaleListener();
  if (api?.initialUiLocale === 'zh-CN') {
    const seq = ++localeApplySeq;
    applyLocaleDom('zh-CN');
    reconcileUiLocaleInBackground('zh-CN', seq);
    return true;
  }
  return false;
}

// A window can open or reload long after the main process read settings.
// Subscribe before the initial read so a newer preference always wins.
export async function initUiLocale(): Promise<void> {
  ensureLocaleListener();
  const initialSync = api?.initialUiLocale;
  if (initialSync === 'zh-CN') {
    const seq = ++localeApplySeq;
    applyLocaleDom('zh-CN');
    if (typeof api?.getUiLocale === 'function') {
      const latest = await api.getUiLocale().catch(() => 'zh-CN' as const);
      if (localeApplySeq === seq && latest !== 'zh-CN') {
        await applyLocaleAsync(latest);
      }
    }
    return;
  }
  if (initialSync === 'en') {
    const seq = ++localeApplySeq;
    const [latest] = await Promise.all([
      typeof api?.getUiLocale === 'function'
        ? api.getUiLocale().catch(() => 'en' as const)
        : Promise.resolve('en' as const),
      ensureLocaleAssets('en'),
    ]);
    if (localeApplySeq !== seq) return;
    if (latest === 'en') {
      applyLocaleDom('en');
    } else {
      await applyLocaleAsync(latest);
    }
    return;
  }
  const beforeSeq = localeApplySeq;
  const initial = await api.getUiLocale().catch(() => 'zh-CN' as const);
  if (localeApplySeq === beforeSeq) {
    await applyLocaleAsync(initial);
  }
}
