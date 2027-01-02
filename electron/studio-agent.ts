import { countNoun, matchesMessage, tr, uiLocale } from './i18n';
import { displayPlaybookName, displayStyleName } from './studio-locale';
import { withOutputLanguage } from './output-language';
import { existsSync } from 'node:fs';
import { copyFile, mkdir } from 'node:fs/promises';
import * as path from 'node:path';
import {
  inspectLibraryAssets,
  MAX_INSPECT_LIBRARY_ASSETS,
  resolveAndMaterializeSlideAssets,
  type InvalidAssetRefInfo,
  type ResolveSlideAssetsResult,
} from './asset-materialize';
import {
  findClosestAssetIds,
  formatDynamicAssetLibrarySummary,
  searchAssetLibrary,
} from './asset-search';
import {
  assetBlobAbsPath,
  isAssetVisibleForWiki,
  isSafeAssetId,
  listVisibleAssetRecordsForWiki,
} from './asset-store';
import { getBuiltinIconById, isBuiltinIconId } from './builtin-icons';
import { captionSlots, replaceCaption } from './studio-charts/captions';
import { blockNames } from './studio-charts/business';
import { planSlideRoute, type SlideRoute } from './studio-charts/route';
import type { GeneratedSlideResult } from './studio-charts/generate';
import { renderChanges, describeComposition, mutationKey, planChartEdit, pointEditArgs, chartPage, reflowEdits } from './studio-charts/edit';
import { digest, protectBody, semanticSection, stale } from './studio-charts/snapshot';
import { compileShowcasePage } from './studio-showcase/compile';
import {
  buildShowcasePageForSlide,
  materializeShowcaseSpecAssets,
  planShowcaseEdit,
  pointShowcaseEditArgs,
  reflowShowcaseEdits,
  rethemeShowcaseSlides,
  showcaseMutationKey,
  showcaseStaleError,
} from './studio-showcase/edit';
import { planShowcaseRoute, type ShowcaseRoute } from './studio-showcase/route';
import { readScreenshotBinding } from './studio-showcase/annotations';
import { describeShowcaseSlide, resyncShowcaseDomKeys, showcaseDigest } from './studio-showcase/snapshot';
import { SHOWCASE_BLOCK_NAMES } from './studio-showcase/types';
import * as crypto from 'crypto';
import { resolveStudioRefTarget } from './studio-ref-target';
import { isSlideUpToDateDone, previousSlide, slideOutlineSpecHash, StudioSlideJobs, syncInPlaceGeneratingSlides } from './studio-slide-jobs';
import { cleanGeneratedScript, normalizeScriptText, scriptCounts, scriptLength, scriptSize } from './pace';
import { defaultBannedWords, resolveActiveCustomStyle, SCRIPT_STYLE, speakerStylePrompt } from './script-style';
import {
  auditGuidanceCard,
  auditOutlineCopy,
  auditScriptText,
  auditSlideCopy,
  extractSlideCopyText,
  formatOutlineCopyAuditForAgent,
  formatScriptCopyAuditForAgent,
  formatSlideCopyAuditForAgent,
  OUTLINE_COPY_RULES,
  type OutlineCopyAuditResult,
  type OutlineCopyIssue,
  type SlideCopyAuditInput,
} from './studio-copy-rules';
import { isKeynoteMinimalChapter, type SlidesMicroBatchChunkInput } from './studio-ai';
import { runPool } from './card-generator';
import { openAgyAcpSession, runAgyAcpTurn, type AgyAcpSessionHandle } from './agy-cli';
import { runClaudeExecTurn } from './claude-cli';
import { runCodexExecTurn } from './codex-cli';
import { isReadOnlyStudioTool, startStudioMcpServer, StudioMcpConnectionError } from './studio-mcp';
import { DeckInspectionResult, SlideScreenshotResult } from './html-deck-inspector';
import {
  AgentMessage,
  AgentTokenUsage,
  AgentToolCall,
  AgentToolResultItem,
  AgentToolSpec,
  AgentTurnOptions,
  AgentTurnResult,
  runAgentTurn,
} from './llm-agent';
import {
  adjustSectionStepCount,
  AUTO_LAYOUT_ID,
  BUILTIN_STYLE_IDS,
  buildGeneratingTemplateSection,
  buildStandardPageShell,
  collectImageSlotIds,
  dedupeSlideImageSlotIds,
  extractLayoutSection,
  extractSlidePlainText,
  extractSlideVisualOutline,
  getStyleCatalog,
  getStyleDnaSummary,
  getStyleDocs,
  getStylePreset,
  hasLayout,
  isAutoLayout,
  isValidStyleId,
  listStyleCatalogs,
  listStyleIds,
  normalizeStyleId,
  normalizeTemplateImageSlotIds,
  normalizeThemeTokenKey,
  resolveDeckThemeTokens,
  resolveValidStyleId,
  sanitizeSectionHtml,
  sanitizeThemeTokenValue,
  STUDIO_THEME_TOKEN_KEYS,
} from './ppt-styles';
import { indexPassages, mergeIndexes, splitPassages, topPassages } from './recall';
import {
  activeCardModel,
  activeLlmProvider,
  currentSettings,
  llmSettings,
  paceSettings,
  resolveLlmProfileAuth,
  resolveStudioAgentForChannel,
  studioAgentSettings,
  studioBatchConcurrency,
  type ResolvedStudioAgentChannel,
} from './settings';
import {
  formatCachedMediaVisionContext,
  inspectUploadedMediaBatch,
  listUninspectedUploadedMedia,
  MAX_INSPECT_MEDIA_BATCH,
  type InspectUploadedMediaBatchResult,
} from './studio-media-inspect';
import {
  analyzeReferenceForPlaybook,
  buildPlaybookScriptCoachDirective,
  formatPlaybooksCatalogForAgent,
  getDeckPlaybook,
  getDefaultPlaybookQaSec,
  normalizeDeliveryMode,
  normalizeSlideArchetype,
  normalizeSlideChromeMode,
  recommendDeckPlaybook,
  resolveSlideChromeMode,
  resolveValidPlaybookId,
  saveCustomDeckPlaybook,
  VALID_CHROME_MODES,
  VALID_DELIVERY_MODES,
  VALID_SLIDE_ARCHETYPES,
} from './studio-playbooks';
import {
  ensureDeckScaffold,
  extractTemplateThemeOverrides,
  getChannelMessages,
  readSlotsWithSidecar,
  stampSlideCardsAligned,
  studioAssetsDir,
  updateSlideHtmlAndCheckStale,
} from './studio-store';
import {
  AgyEffortLevel,
  AssetInspectParams,
  AssetInspectResult,
  AssetKind,
  AssetSearchParams,
  AssetSearchResponse,
  CodexEffortLevel,
  DeckBrief,
  DeckCheckIssue,
  DeckCheckReport,
  LibraryAssetRecord,
  LlmProvider,
  LlmThinkingEffort,
  PptStyleId,
  SlideCards,
  SlidePriority,
  SlideScriptRevisionSource,
  SlideTrim,
  StudioActiveStep,
  StudioAgentEngine,
  StudioAgentStep,
  StudioAgentTodo,
  StudioAssetRef,
  StudioChatChannel,
  StudioChatMessage,
  StudioEditScope,
  StudioGenerateScriptsOptions,
  StudioGenerateScriptsResult,
  StudioOutline,
  StudioOutlineAssetRole,
  StudioOutlineSlide,
  StudioOutlineSlideAssetRef,
  StudioProgress,
  StudioProject,
  StudioRefTarget,
  StudioSlide,
  StudioTemplateDraft,
  StudioUploadedImage,
  StudioUploadedVideo,
  StyleCatalog,
  TemplateSlideLayoutMeta,
  WikiAgentRawReadResult,
} from './types';

const MAX_AGENT_ITERATIONS = 18;
export const TURN_EMIT_THROTTLE_MS = 24;

/**
 * Unescapes double-encoded literal `\n` / `\r\n` sequences in markdown arguments (common with some
 * MCP/CLI tool serializers) ONLY when the string contains no real line breaks, so intentional
 * code snippets inside genuine multi-line markdown remain untouched.
 */
export function normalizeEscapedMarkdownNewlines(raw: string): string {
  if (!raw) return '';
  if (raw.includes('\n') || raw.includes('\r')) return raw.trim();
  if (/\\r\\n|\\n/.test(raw)) {
    return raw.replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n').trim();
  }
  return raw.trim();
}

/**
 * Accepts either a native array/object tool argument or a JSON-stringified equivalent produced by
 * flaky MCP clients, returning `undefined` if the value cannot be coerced to the expected shape.
 */
export function coerceJsonArg<T>(value: unknown, expected: 'array' | 'object'): T | undefined {
  if (expected === 'array') {
    if (Array.isArray(value)) return value as T;
  } else if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as T;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (
      (expected === 'array' && trimmed.startsWith('[')) ||
      (expected === 'object' && trimmed.startsWith('{'))
    ) {
      try {
        const parsed = JSON.parse(trimmed);
        if (expected === 'array' && Array.isArray(parsed)) return parsed as T;
        if (expected === 'object' && parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as T;
        }
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

/**
 * Splits a contiguous run of eligible content slides (`length >= 2`) into 2–3 slide micro-batch
 * chunks without ever leaving a 1-slide orphan tail (e.g. 4->[2,2], 5->[2,3], 6->[2,2,2], 7->[2,3,2]).
 */
export function chunkMicroBatchRun<T>(entries: T[], preferTwoFirst = true): T[][] {
  if (entries.length === 0) return [];
  if (entries.length <= 3) return [entries];
  const chunks: T[][] = [];
  let pos = 0;
  while (pos < entries.length) {
    const rem = entries.length - pos;
    if (rem <= 3) {
      chunks.push(entries.slice(pos));
      break;
    }
    if (rem === 4) {
      chunks.push(entries.slice(pos, pos + 2), entries.slice(pos + 2));
      break;
    }
    const size = chunks.length === 0 && preferTwoFirst ? 2 : 3;
    chunks.push(entries.slice(pos, pos + size));
    pos += size;
  }
  return chunks;
}

export interface StudioAgentHost {
  readonly project: StudioProject;
  saveProject(): Promise<void>;
  commitChart?(index: number, expected: string, next: Required<Pick<StudioSlide, 'title' | 'conclusion' | 'sectionHtml' | 'composition'>>,
    reason: string, signal: AbortSignal): Promise<void>;
  commitShowcase?(index: number, expected: string, next: Required<Pick<StudioSlide, 'title' | 'conclusion' | 'sectionHtml' | 'showcase'>>,
    reason: string, signal: AbortSignal): Promise<void>;
  writeDeckAndSyncCanvas(mode: 'single' | 'rail' | 'reload', slideIndex?: number): Promise<void>;
  pushRevision(slide: StudioSlide, reason: string): void;
  pushScriptRevision?(slide: StudioSlide, reason: string, source?: SlideScriptRevisionSource): void;
  focusSlide(slideIndex: number): void;
  setProgress(progress: StudioProgress | null): void;
  emitStateChanged(): Promise<void>;
  inspectDeck(opts?: { onlyVisibleSlides?: number[]; skipResidue?: boolean; signal?: AbortSignal }): Promise<DeckInspectionResult>;
  captureSlideScreenshot(slideIndex: number, opts?: { signal?: AbortSignal }): Promise<SlideScreenshotResult>;
  captureSlideScreenshots?(slideIndices: number[], opts?: { signal?: AbortSignal }): Promise<SlideScreenshotResult[]>;
  generateSlotImages(
    slotIds?: string[],
    force?: boolean,
    signal?: AbortSignal,
  ): Promise<{ generated: number; skippedUser: number }>;
  generateDeckScripts?(
    opts?: StudioGenerateScriptsOptions,
    signal?: AbortSignal,
  ): Promise<StudioGenerateScriptsResult>;
  generateSingleSlideFromSpec(params: {
    route?: SlideRoute;
    showcaseRoute?: ShowcaseRoute;
    allowChartMissingFallback?: boolean;
    outline: StudioOutline;
    slideIndex: number;
    slideSpec: StudioOutlineSlide;
    brief: DeckBrief;
    uploadedImages?: StudioUploadedImage[];
    visibleLibraryRecords?: LibraryAssetRecord[];
    extraInstruction?: string;
    cacheKey?: string;
    onUsage?: (usage: AgentTokenUsage) => void;
    signal?: AbortSignal;
  }): Promise<GeneratedSlideResult>;
  generateSlidesBatchFromSpecs?(params: {
    outline: StudioOutline;
    items: { slideIndex: number; slideSpec: StudioOutlineSlide; chartFallbackNote?: string }[];
    brief: DeckBrief;
    uploadedImages?: StudioUploadedImage[];
    visibleLibraryRecords?: LibraryAssetRecord[];
    extraInstruction?: string;
    cacheKey?: string;
    onUsage?: (usage: AgentTokenUsage) => void;
    signal?: AbortSignal;
  }): Promise<Map<number, GeneratedSlideResult>>;
  runSlidesMicroBatchSession?(params: {
    outline: StudioOutline;
    chunks: SlidesMicroBatchChunkInput[];
    brief: DeckBrief;
    uploadedImages?: StudioUploadedImage[];
    visibleLibraryRecords?: LibraryAssetRecord[];
    cacheKey?: string;
    onChunkStart?: (chunkIndex: number) => void;
    onChunkComplete?: (chunkIndex: number, results: Map<number, GeneratedSlideResult> | null) => Promise<void>;
    shouldStop?: () => boolean;
    onUsage?: (usage: AgentTokenUsage) => void;
    signal?: AbortSignal;
  }): Promise<void>;
  /** Asset Library bridge methods (populated by StudioService.createAgentHost). */
  getVisibleLibraryRecords?(): Promise<LibraryAssetRecord[]>;
  /** Synchronous snapshot of visible Asset Library records for `dynamicSuffix` prompt construction. */
  getVisibleLibraryRecordsSync?(): LibraryAssetRecord[];
  searchAssetLibrary?(params: AssetSearchParams): Promise<AssetSearchResponse>;
  inspectLibraryAssets?(
    params: AssetInspectParams & { engine: StudioAgentEngine; signal?: AbortSignal },
  ): Promise<AssetInspectResult>;
  resolveAndMaterializeSlideHtml?(
    html: string,
    mode: 'strict' | 'lenient',
  ): Promise<ResolveSlideAssetsResult>;
  materializeLibraryAsset?(assetId: string): Promise<{
    assetRelPath: string;
    asset: LibraryAssetRecord;
  } | null>;
  getWikiPrefixSync?(): string;
  readWikiPage?(slug: string): Promise<string>;
  searchWiki?(queryOrQueries: string | string[]): Promise<string>;
  readRawSource?(
    sourceId: string,
    opts?: { query?: string; offset?: number; maxChars?: number },
  ): Promise<WikiAgentRawReadResult>;
  /** Optional external-deck slide context (raw extracted slide text, speaker notes, trim tier, visual page availability). */
  readSlideContext?(slideIndex: number): {
    text?: string;
    notes?: string;
    trim?: SlideTrim;
    hidden?: boolean;
    hasVisualPage?: boolean;
  } | null;
  /** Optional external-deck hook to persist trim priority/brief changes from `edit_slide_scripts`. */
  updateSlideTrim?(slideIndex: number, trim: SlideTrim): void;
  /** Optional external-deck hook to persist timing budget changes from `edit_slide_scripts`. */
  updateSlideBudget?(slideIndex: number, budgetSec: number): void;
  /** Optional external-deck metadata for script-only workspace prompts (non-Studio imported PPTX/PDF). */
  externalDeckMeta?: {
    sourceKind: 'ppt' | 'pdf';
    fileName: string;
    hasTiming: boolean;
    talkSec?: number;
    qaSec?: number;
  };
  inspectDesignSource?(
    sourceId: string,
    pageNumber: number,
    includeScreenshot?: boolean,
  ): Promise<{ output: Record<string, unknown>; image?: { mimeType: string; data: string } }>;
  inspectUploadedMedia?(params: {
    engine: StudioAgentEngine;
    assets: string[];
    focus?: string;
    refresh?: boolean;
    includeRawImages?: boolean;
    signal?: AbortSignal;
  }): Promise<InspectUploadedMediaBatchResult>;
  generateTemplateLayout?(params: {
    draft: StudioTemplateDraft;
    layout: TemplateSlideLayoutMeta & { structureNotes?: string; referenceExcerpt?: string };
    slideIndex: number;
    totalLayouts: number;
    availableAssets?: string[];
    extraInstruction?: string;
    cacheKey?: string;
    onUsage?: (usage: AgentTokenUsage) => void;
    signal?: AbortSignal;
  }): Promise<string>;
  publishTemplate?(): Promise<StyleCatalog>;
}

export interface StudioQueuedInterjection {
  id: string;
  text: string;
  refTarget?: StudioRefTarget;
  createdAt: number;
}

export interface StudioInterjectionInbox {
  enqueue(input: {
    text: string;
    refTarget?: StudioRefTarget;
    id?: string;
    createdAt?: number;
  }): StudioQueuedInterjection | null;
  drain(): StudioQueuedInterjection[];
  peek(): readonly StudioQueuedInterjection[];
  bind(listener: ((item: StudioQueuedInterjection) => void) | null): void;
  close(): void;
  readonly isClosed: boolean;
}

export function createStudioInterjectionInbox(): StudioInterjectionInbox {
  const queue: StudioQueuedInterjection[] = [];
  let closed = false;
  let listener: ((item: StudioQueuedInterjection) => void) | null = null;
  let seq = 0;

  return {
    enqueue(input) {
      const text = String(input.text || '').trim();
      if (!text || closed) return null;
      seq += 1;
      const now = input.createdAt ?? Date.now();
      const item: StudioQueuedInterjection = {
        id: input.id || `ij-${now.toString(36)}-${seq}-${Math.random().toString(36).slice(2, 5)}`,
        text,
        ...(input.refTarget ? { refTarget: input.refTarget } : {}),
        createdAt: now,
      };
      queue.push(item);
      listener?.(item);
      return item;
    },
    drain() {
      if (queue.length === 0) return [];
      return queue.splice(0, queue.length);
    },
    peek() {
      return queue;
    },
    bind(next) {
      listener = next;
    },
    close() {
      closed = true;
      listener = null;
    },
    get isClosed() {
      return closed;
    },
  };
}

export interface StudioAskContext {
  question: string;
  options: string[];
  selectedOption?: string;
  skipped?: boolean;
  priorUserPrompt?: string;
}

export interface StudioAgentRunParams {
  host: StudioAgentHost;
  mode: 'chat' | 'build-deck';
  userPrompt: string;
  refTarget?: StudioRefTarget;
  activeSlideIndex?: number;
  preferredStyleId?: PptStyleId;
  /** Optional 1-based outline slide numbers for strict incremental generation of newly added pending pages. */
  incrementalSlideNumbers?: number[];
  /** Explicit user-selected scope toggle from the Composer Scope Pill. */
  editScope?: StudioEditScope;
  /** Top-level Studio step the user is currently viewing ('outline' | 'slides' | 'script'). */
  activeStep?: StudioActiveStep;
  /** Isolated chat channel ('deck' for outline/slides, 'script' for speaker scripts). Defaults to 'deck'. */
  chatChannel?: StudioChatChannel;
  /** Hard script-only mode for imported external PPTX/PDF decks (zero PPT/HTML/outline tools or prompts). */
  scriptOnlyMode?: boolean;
  /** Opt-in native web search for CLI engines and supported API providers. */
  webSearch?: boolean;
  /** Concrete session ID for this channel (used for builtin/CLI session reuse & prompt cache key). */
  chatSessionId?: string;
  /** Canonical message list for this channel (used for recent history & ask-context fallback). Defaults to project.messages. */
  chatMessages?: StudioChatMessage[];
  /** Context from the immediately preceding ask_user card when this turn answers it. */
  askContext?: StudioAskContext;
  /** Optional raster images directly attached/pasted in this user turn so vision-capable engines can inspect them immediately. */
  userImages?: Array<{ mimeType: string; data: string; name?: string; assetRelPath?: string }>;
  /** Explicit Asset Library references attached/@-mentioned in this user turn (`mandatory` vs `reference`). */
  assetRefs?: StudioAssetRef[];
  /** Optional synchronous visible Asset Library records snapshot (never injected into `staticPrefix`). */
  visibleLibraryRecords?: LibraryAssetRecord[];
  signal: AbortSignal;
  onTurnUpdate: (turn: StudioChatMessage | null) => void;
  interjections?: StudioInterjectionInbox;
  drainInterjections?: () => StudioQueuedInterjection[];
  /** Optional cold-cache warmup stagger for concurrent batch slide generation (ms). */
  batchWarmupStaggerMs?: number;
  /**
   * Optional soft per-call time budget (ms) for batch MCP tools (`generate_slides_batch`,
   * `generate_template_layouts_batch`). When exceeded after at least one item finishes, the tool
   * returns cleanly with `partial: true` and remaining items so MCP clients with strict per-call
   * timeouts (e.g. Antigravity's 3-minute HTTP MCP timeout) can autonomously continue without timing out.
   */
  mcpBatchBudgetMs?: number;
  /**
   * Optional per-call character cap for inline MCP text-returning tools (`read_wiki_page`,
   * `read_raw_source`, `search_wiki`, `read_brief`). Set to `3_400` on `antigravity-cli` so inline tool outputs stay
   * below AGY's ~10 KB UTF-8 spill threshold (`Output exceeds limits`).
   */
  mcpToolMaxChars?: number;
  /** Restore the durable job belonging to the currently opened project. */
  recoverSlideJob?: boolean;
  /** Internal flag set when `generate_slides_batch` is executing inside a durable StudioSlideJobs worker. */
  activeSlideJob?: boolean;
  /** Opt out of cross-turn in-memory session reuse for this run. */
  disableSessionReuse?: boolean;
  /** Override high-watermark char threshold for context compaction (mainly for tests). */
  compactTriggerChars?: number;
  /** Override template cross-turn image base64 wire budget (mainly for tests). */
  templateFollowupImageWireBudgetChars?: number;
  turnRunner?: (
    systemPrompt: string,
    messages: AgentMessage[],
    tools: AgentToolSpec[],
    options: AgentTurnOptions,
  ) => Promise<AgentTurnResult>;
}

export interface StudioAgentDriver {
  readonly id: StudioAgentEngine;
  run(params: StudioAgentRunParams): Promise<StudioChatMessage>;
}

// ── Live Streaming Turn Recorder ───────────────────────────────────────────────

export class TurnRecorder {
  readonly msg: StudioChatMessage;
  private stepSeq = 0;
  private emitTimer: ReturnType<typeof setTimeout> | null = null;
  private lastEmitAt = 0;
  private currentRound = 0;
  private activeThinkingId: string | null = null;
  private activeThinkingStep: Extract<StudioAgentStep, { kind: 'thinking' }> | null = null;
  private activeTextId: string | null = null;
  private activeTextStep: Extract<StudioAgentStep, { kind: 'text' }> | null = null;
  private hasOpenThinking = false;
  private hasOpenText = false;
  private combinedTextDirty = false;
  private roundHadThinking = false;
  private roundHadText = false;

  constructor(
    readonly engine: StudioAgentEngine,
    private readonly onUpdate: (turn: StudioChatMessage | null) => void,
  ) {
    const now = Date.now();
    this.msg = {
      id: `m-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      role: 'assistant',
      createdAt: new Date(now).toISOString(),
      text: '',
      engine,
      steps: [],
      todos: [],
      streaming: true,
      startedAt: now,
      runStatus: 'running',
    };
  }

  private nextStepId(prefix: string): string {
    this.stepSeq += 1;
    return `${prefix}-${this.stepSeq}`;
  }

  private clone(): StudioChatMessage {
    return {
      ...this.msg,
      ...(this.msg.delivery
        ? {
            delivery: {
              ...this.msg.delivery,
              ...(this.msg.delivery.slideIds ? { slideIds: [...this.msg.delivery.slideIds] } : {}),
              ...(this.msg.delivery.slideNumbers ? { slideNumbers: [...this.msg.delivery.slideNumbers] } : {}),
            },
          }
        : {}),
      ...(this.msg.steps
        ? {
            steps: this.msg.steps.map((s) =>
              s.kind === 'tool'
                ? {
                    ...s,
                    ...(s.diff ? { diff: { ...s.diff } } : {}),
                    ...(s.items ? { items: [...s.items] } : {}),
                    ...(s.completedSlides ? { completedSlides: s.completedSlides.map((c) => ({ ...c })) } : {}),
                    ...(s.activeSlides ? { activeSlides: s.activeSlides.map((a) => ({ ...a })) } : {}),
                    ...(s.upcomingSlides ? { upcomingSlides: s.upcomingSlides.map((u) => ({ ...u })) } : {}),
                  }
                : s.kind === 'ask'
                  ? { ...s, options: [...s.options] }
                  : s.kind === 'interjection'
                    ? { ...s, ...(s.refTarget ? { refTarget: { ...s.refTarget } } : {}) }
                    : { ...s },
            ),
          }
        : {}),
      ...(this.msg.todos ? { todos: this.msg.todos.map((t) => ({ ...t })) } : {}),
      ...(this.msg.usage ? { usage: { ...this.msg.usage } } : {}),
    };
  }

  private activeTodoIndex(): number | undefined {
    const todos = this.msg.todos;
    if (!todos || todos.length === 0) return undefined;
    const idx = todos.findIndex((t) => t.status === 'in_progress');
    return idx >= 0 ? idx : undefined;
  }

  setRound(round: number): void {
    this.closeOpenThinking();
    this.closeOpenText();
    this.currentRound = Math.max(0, round);
    this.roundHadThinking = false;
    this.roundHadText = false;
  }

  flushNow(): void {
    if (this.emitTimer) {
      clearTimeout(this.emitTimer);
      this.emitTimer = null;
    }
    if (this.combinedTextDirty) {
      this.syncCombinedText();
    }
    this.lastEmitAt = Date.now();
    this.onUpdate(this.clone());
  }

  scheduleEmit(): void {
    if (this.emitTimer) return;
    const wait = Math.max(0, TURN_EMIT_THROTTLE_MS - (Date.now() - this.lastEmitAt));
    if (wait === 0) {
      this.flushNow();
      return;
    }
    this.emitTimer = setTimeout(() => {
      this.emitTimer = null;
      this.flushNow();
    }, wait);
  }

  appendThinking(delta: string): void {
    if (!delta) return;
    this.roundHadThinking = true;
    const existing = this.activeThinkingStep;
    if (existing && !existing.done && existing.id === this.activeThinkingId) {
      existing.text += delta;
      this.scheduleEmit();
      return;
    }
    const id = this.nextStepId('th');
    const todoIdx = this.activeTodoIndex();
    const nextStep: Extract<StudioAgentStep, { kind: 'thinking' }> = {
      id,
      kind: 'thinking',
      text: delta,
      done: false,
      startedAt: Date.now(),
      round: this.currentRound,
      ...(todoIdx !== undefined ? { todoIndex: todoIdx } : {}),
    };
    this.activeThinkingId = id;
    this.activeThinkingStep = nextStep;
    this.hasOpenThinking = true;
    this.msg.steps!.push(nextStep);
    this.flushNow();
  }

  closeOpenThinking(emitIfClosed = false): boolean {
    if (!this.hasOpenThinking && !this.activeThinkingStep) return false;
    const now = Date.now();
    let closedAny = false;
    if (this.activeThinkingStep && !this.activeThinkingStep.done) {
      this.activeThinkingStep.done = true;
      this.activeThinkingStep.finishedAt = this.activeThinkingStep.finishedAt ?? now;
      closedAny = true;
    }
    for (const s of this.msg.steps!) {
      if (s.kind === 'thinking' && !s.done) {
        s.done = true;
        s.finishedAt = s.finishedAt ?? now;
        closedAny = true;
      }
    }
    this.activeThinkingId = null;
    this.activeThinkingStep = null;
    this.hasOpenThinking = false;
    if (emitIfClosed && closedAny) {
      this.flushNow();
    }
    return closedAny;
  }

  appendText(delta: string): void {
    if (!delta) return;
    this.roundHadText = true;
    const closedThinking = this.closeOpenThinking(false);
    const existing = this.activeTextStep;
    if (existing && existing.id === this.activeTextId) {
      existing.text += delta;
      this.combinedTextDirty = true;
      if (closedThinking) this.flushNow();
      else this.scheduleEmit();
      return;
    }
    const id = this.nextStepId('tx');
    const todoIdx = this.activeTodoIndex();
    const nextStep: Extract<StudioAgentStep, { kind: 'text' }> = {
      id,
      kind: 'text',
      text: delta,
      startedAt: Date.now(),
      round: this.currentRound,
      ...(todoIdx !== undefined ? { todoIndex: todoIdx } : {}),
    };
    this.activeTextId = id;
    this.activeTextStep = nextStep;
    this.hasOpenText = true;
    this.msg.steps!.push(nextStep);
    this.combinedTextDirty = true;
    this.flushNow();
  }

  closeOpenText(emitIfClosed = false): void {
    if (!this.hasOpenText && !this.activeTextStep) {
      if (this.combinedTextDirty) this.syncCombinedText();
      return;
    }
    const now = Date.now();
    let closedAny = false;
    if (this.activeTextStep && !this.activeTextStep.finishedAt) {
      this.activeTextStep.finishedAt = now;
      closedAny = true;
    }
    for (const s of this.msg.steps!) {
      if (s.kind === 'text' && !s.finishedAt) {
        s.finishedAt = now;
        closedAny = true;
      }
    }
    this.activeTextId = null;
    this.activeTextStep = null;
    this.hasOpenText = false;
    if (this.combinedTextDirty) {
      this.syncCombinedText();
    }
    if (emitIfClosed && closedAny) {
      this.flushNow();
    }
  }

  endModelStream(fallback?: { thinking?: string; text?: string }): void {
    if (!this.roundHadThinking && fallback?.thinking?.trim()) {
      this.appendThinking(fallback.thinking);
    }
    this.closeOpenThinking();
    if (!this.roundHadText && fallback?.text?.trim()) {
      this.appendText(fallback.text);
    }
    this.closeOpenText();
    this.syncCombinedText();
  }

  private syncCombinedText(): void {
    this.combinedTextDirty = false;
    const steps = this.msg.steps ?? [];
    let lastActionIdx = -1;
    for (let i = steps.length - 1; i >= 0; i--) {
      const k = steps[i].kind;
      if (k === 'tool' || k === 'interjection' || k === 'ask') {
        lastActionIdx = i;
        break;
      }
    }
    const trailingTexts = steps
      .slice(lastActionIdx + 1)
      .filter((s): s is Extract<StudioAgentStep, { kind: 'text' }> => s.kind === 'text')
      .map((s) => s.text.trim())
      .filter(Boolean);
    if (trailingTexts.length > 0) {
      this.msg.text = trailingTexts.join('\n\n');
    } else if (lastActionIdx >= 0 && steps[lastActionIdx].kind === 'ask') {
      this.msg.text = (steps[lastActionIdx] as Extract<StudioAgentStep, { kind: 'ask' }>).question;
    } else {
      this.msg.text = '';
    }
  }

  /** Restore a genuine model summary if a post-loop host check_deck_layout ran after the loop exited. */
  restoreTextIfEmpty(text: string): void {
    if (this.combinedTextDirty) this.syncCombinedText();
    const trimmed = text.trim();
    if (!trimmed || this.msg.text.trim()) return;
    this.msg.text = trimmed;
    this.scheduleEmit();
  }

  /**
   * Strip inline upstream error warning text (e.g. `⚠ INVALID_ARGUMENT (code 400)...`) from
   * trailing assistant text steps and `this.msg.text` before an automatic fresh-session retry
   * so the user never sees a raw warning if recovery succeeds.
   */
  stripUpstreamWarning(re: RegExp): boolean {
    const safeRe = new RegExp(re.source, re.flags.replace(/g/g, ''));
    const steps = this.msg.steps ?? [];
    let lastActionIdx = -1;
    for (let i = steps.length - 1; i >= 0; i--) {
      const k = steps[i].kind;
      if (k === 'tool' || k === 'interjection' || k === 'ask') {
        lastActionIdx = i;
        break;
      }
    }

    let changed = false;
    for (let i = steps.length - 1; i > lastActionIdx; i--) {
      const step = steps[i];
      if (step.kind !== 'text') continue;
      const match = safeRe.exec(step.text);
      if (!match) continue;
      const cleaned = step.text.slice(0, match.index).trimEnd();
      if (!cleaned) {
        if (this.activeTextId === step.id) {
          this.activeTextId = null;
          this.activeTextStep = null;
        }
        steps.splice(i, 1);
      } else {
        step.text = cleaned;
      }
      changed = true;
    }

    this.syncCombinedText();
    const textMatch = safeRe.exec(this.msg.text);
    if (textMatch) {
      this.msg.text = this.msg.text.slice(0, textMatch.index).trimEnd();
      changed = true;
    }
    if (changed) {
      this.flushNow();
    }
    return changed;
  }

  setTodos(todos: StudioAgentTodo[]): void {
    const now = Date.now();
    const round = this.currentRound;
    const prev = this.msg.todos ?? [];
    const usedPrevIndices = new Set<number>();

    this.msg.todos = todos
      .map((t, idx) => {
        const content = String(t.content || '').trim();
        if (!content) return null;
        const rawStatus = String(t.status || '').trim().toLowerCase();
        const status: StudioAgentTodo['status'] =
          rawStatus === 'completed' || rawStatus === 'done' || rawStatus === 'finished' || rawStatus === 'complete'
            ? 'completed'
            : rawStatus === 'in_progress' || rawStatus === 'in-progress' || rawStatus === 'running' || rawStatus === 'active'
              ? 'in_progress'
              : rawStatus === 'skipped' || rawStatus === 'skip'
                ? 'skipped'
                : 'pending';

        let matchIdx = -1;
        if (typeof t.id === 'string' && t.id.trim()) {
          matchIdx = prev.findIndex((p, pi) => !usedPrevIndices.has(pi) && p.id === t.id!.trim());
        }
        if (matchIdx < 0 && prev[idx] && !usedPrevIndices.has(idx) && prev[idx].content === content) {
          matchIdx = idx;
        }
        if (matchIdx < 0) {
          matchIdx = prev.findIndex((p, pi) => !usedPrevIndices.has(pi) && p.content === content);
        }
        const old = matchIdx >= 0 ? (usedPrevIndices.add(matchIdx), prev[matchIdx]) : undefined;
        const id = old?.id || (typeof t.id === 'string' && t.id.trim() ? t.id.trim() : `td-${idx + 1}`);

        if (status === 'pending') {
          return { id, content, status };
        }
        if (status === 'in_progress') {
          return {
            id,
            content,
            status,
            startedAt: old?.startedAt ?? now,
            startRound: old?.startRound ?? round,
          };
        }
        const wasSettled = old?.status === 'completed' || old?.status === 'skipped';
        return {
          id,
          content,
          status,
          startedAt: old?.startedAt ?? now,
          startRound: old?.startRound ?? round,
          finishedAt: wasSettled ? (old?.finishedAt ?? now) : now,
          endRound: wasSettled ? (old?.endRound ?? round) : round,
        };
      })
      .filter((t): t is NonNullable<typeof t> => Boolean(t));

    // Backfill todoIndex for steps already started in the current round before update_todos ran
    const activeIdx = this.activeTodoIndex();
    if (activeIdx !== undefined) {
      for (const s of this.msg.steps ?? []) {
        if (s.round === round && s.todoIndex === undefined) {
          s.todoIndex = activeIdx;
        }
      }
    }

    this.flushNow();
  }

  stepCount(): number {
    return this.msg.steps?.length ?? 0;
  }

  addUsage(usage?: AgentTokenUsage): void {
    if (!usage) return;
    const inp = Number(usage.inputTokens) || 0;
    const out = Number(usage.outputTokens) || 0;
    const tot = Number(usage.totalTokens) || inp + out;
    const cached = Number(usage.cachedInputTokens) || 0;
    const cacheCreate = Number(usage.cacheCreationTokens) || 0;
    if (inp <= 0 && out <= 0 && tot <= 0) return;
    const prev = this.msg.usage ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
    const totalCached = (prev.cachedInputTokens ?? 0) + cached;
    const totalCacheCreate = (prev.cacheCreationTokens ?? 0) + cacheCreate;
    this.msg.usage = {
      inputTokens: prev.inputTokens + inp,
      outputTokens: prev.outputTokens + out,
      totalTokens: prev.totalTokens + tot,
      ...(totalCached > 0 ? { cachedInputTokens: totalCached } : {}),
      ...(totalCacheCreate > 0 ? { cacheCreationTokens: totalCacheCreate } : {}),
    };
  }

  recordInterjectionQueued(item: StudioQueuedInterjection): void {
    const steps = this.msg.steps!;
    if (!steps.some((s) => s.kind === 'interjection' && s.id === item.id)) {
      const todoIdx = this.activeTodoIndex();
      steps.push({
        id: item.id,
        kind: 'interjection',
        text: item.text,
        ...(item.refTarget ? { refTarget: item.refTarget } : {}),
        status: 'queued',
        createdAt: item.createdAt,
        round: this.currentRound,
        ...(todoIdx !== undefined ? { todoIndex: todoIdx } : {}),
      });
      this.syncCombinedText();
    }
    this.flushNow();
  }

  markInterjectionsDelivered(items: StudioQueuedInterjection[]): void {
    if (items.length === 0) return;
    const now = Date.now();
    const todoIdx = this.activeTodoIndex();
    const steps = this.msg.steps!;
    for (const item of items) {
      const existing = steps.find(
        (s): s is Extract<StudioAgentStep, { kind: 'interjection' }> =>
          s.kind === 'interjection' && s.id === item.id,
      );
      if (existing) {
        existing.status = 'delivered';
        existing.deliveredAt = now;
      } else {
        steps.push({
          id: item.id,
          kind: 'interjection',
          text: item.text,
          ...(item.refTarget ? { refTarget: item.refTarget } : {}),
          status: 'delivered',
          createdAt: item.createdAt,
          deliveredAt: now,
          round: this.currentRound,
          ...(todoIdx !== undefined ? { todoIndex: todoIdx } : {}),
        });
      }
    }
    this.syncCombinedText();
    this.flushNow();
  }

  startTool(
    toolName: string,
    title: string,
    extra?: { detail?: string; slideIndex?: number },
  ): string {
    this.closeOpenThinking();
    this.closeOpenText();
    const id = this.nextStepId('tl');
    const todoIdx = this.activeTodoIndex();
    this.msg.steps!.push({
      id,
      kind: 'tool',
      toolName,
      title,
      status: 'running',
      startedAt: Date.now(),
      round: this.currentRound,
      ...(todoIdx !== undefined ? { todoIndex: todoIdx } : {}),
      ...(extra?.detail ? { detail: extra.detail } : {}),
      ...(typeof extra?.slideIndex === 'number' ? { slideIndex: extra.slideIndex } : {}),
    });
    this.syncCombinedText();
    this.flushNow();
    return id;
  }

  updateTool(
    stepId: string,
    patch: Partial<Extract<StudioAgentStep, { kind: 'tool' }>>,
    immediate = false,
  ): void {
    const found = this.msg.steps!.find((s) => s.id === stepId && s.kind === 'tool') as
      | Extract<StudioAgentStep, { kind: 'tool' }>
      | undefined;
    if (!found) return;
    Object.assign(found, patch);
    if ((patch.status === 'done' || patch.status === 'error') && !found.finishedAt) {
      found.finishedAt = Date.now();
    }
    if (immediate) this.flushNow();
    else this.scheduleEmit();
  }

  addAsk(question: string, options: string[], detail?: string): void {
    this.closeOpenThinking();
    this.closeOpenText();
    const now = Date.now();
    const todoIdx = this.activeTodoIndex();
    this.msg.steps!.push({
      id: this.nextStepId('ask'),
      kind: 'ask',
      question,
      options,
      ...(detail ? { detail } : {}),
      startedAt: now,
      finishedAt: now,
      round: this.currentRound,
      ...(todoIdx !== undefined ? { todoIndex: todoIdx } : {}),
    });
    this.syncCombinedText();
    if (!this.msg.text.trim()) {
      this.msg.text = question;
    }
    this.flushNow();
  }

  finalize(params: {
    kind: StudioChatMessage['kind'];
    delivery?: StudioChatMessage['delivery'];
    fallbackText: string;
    aborted?: boolean;
    paused?: boolean;
    errorText?: string;
  }): StudioChatMessage {
    if (this.emitTimer) {
      clearTimeout(this.emitTimer);
      this.emitTimer = null;
    }
    const now = Date.now();
    this.closeOpenThinking();
    this.closeOpenText();
    for (const s of this.msg.steps ?? []) {
      if (s.kind === 'tool' && s.status === 'running') {
        s.status = params.aborted || params.errorText ? 'error' : 'done';
        if (params.aborted && !s.detail) s.detail = tr('已停止');
        if (params.errorText && !s.detail) s.detail = params.errorText.slice(0, 80);
        s.finishedAt = s.finishedAt ?? now;
      }
    }
    if (params.aborted || params.paused || params.errorText) {
      for (const td of this.msg.todos ?? []) {
        if (td.status === 'in_progress') {
          td.finishedAt = td.finishedAt ?? now;
          td.endRound = td.endRound ?? this.currentRound;
          if (params.paused) td.status = 'pending';
        }
      }
    } else {
      for (const td of this.msg.todos ?? []) {
        if (td.status !== 'skipped') {
          td.status = 'completed';
          td.startedAt = td.startedAt ?? now;
          td.finishedAt = td.finishedAt ?? now;
          td.startRound = td.startRound ?? this.currentRound;
          td.endRound = td.endRound ?? this.currentRound;
        }
      }
    }
    this.syncCombinedText();
    if (!this.msg.text.trim()) {
      this.msg.text = params.fallbackText;
    }
    this.msg.kind = params.kind;
    if (params.delivery) {
      this.msg.delivery = params.delivery;
    }
    this.msg.streaming = false;
    this.msg.finishedAt = now;
    this.msg.runStatus = params.errorText ? 'error' : params.aborted ? 'stopped' : 'done';
    if (params.errorText) {
      this.msg.errorText = params.errorText;
    }
    this.onUpdate(null);
    return this.clone();
  }
}

// ── Pure Diff & Section Helpers (Exported for Unit Tests) ──────────────────────

function pad2(n: number): string {
  return String(Math.max(0, n)).padStart(2, '0');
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

const UPSTREAM_WARNING_RE =
  /⚠\s*(?:INVALID_ARGUMENT|RESOURCE_EXHAUSTED|DEADLINE_EXCEEDED|INTERNAL|UNAVAILABLE|code\s*(?:400|429|500|503))/i;
const UPSTREAM_INVALID_ARG_RE = /INVALID_ARGUMENT|code\s*400/i;
const MAX_CLI_ROUNDS = 14;

/**
 * When Antigravity CLI hits an upstream 400 (`INVALID_ARGUMENT`) during long thinking + large tool-call generation,
 * temporarily step thinking effort down to `medium` for the recovery session without mutating user settings.
 * Leave `low` / `medium` untouched, and do not downgrade for non-400 transient errors (429/500/503).
 */
export function resolveAgyUpstreamRetryEffort(
  configuredEffort: AgyEffortLevel | undefined,
  is400InvalidArg: boolean,
): AgyEffortLevel | undefined {
  if (!is400InvalidArg) return undefined;
  const norm = (configuredEffort ?? '').trim().toLowerCase();
  if (norm === 'low' || norm === 'medium') return undefined;
  return 'medium';
}

function stripTagsReadable(fragment: string): string {
  let cleaned = fragment
    .replace(/<(script|style|svg)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, ' ');
  // Strip dangling partial opening/closing HTML attribute tails at snippet boundaries
  if (/^[^<>]*>/.test(cleaned) && /[=":]/.test(cleaned.slice(0, cleaned.indexOf('>')))) {
    cleaned = cleaned.replace(/^[^<>]*>/, ' ');
  }
  if (/<[^<>]*$/.test(cleaned) && /^<[a-zA-Z!/]/.test(cleaned.slice(cleaned.lastIndexOf('<')))) {
    cleaned = cleaned.replace(/<[^<>]*$/, ' ');
  }
  return cleaned
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(div|p|h[1-6]|li|tr|section|article|header|footer|td|th)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&middot;/gi, '·')
    .replace(/&mdash;/gi, '—')
    .replace(/&ndash;/gi, '–')
    .replace(/&rarr;/gi, '→')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCodePoint(Number(dec) || 32))
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => String.fromCodePoint(parseInt(hex, 16) || 32))
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
    .trim();
}

function summarizePureAttributeDiff(fragment: string, plainText: string): string {
  const attrs: string[] = [];
  const attrRe = /\b(style|class|src|data-prompt|placeholder)=(?:"([^"]*)"|'([^']*)')/gi;
  let m: RegExpExecArray | null;
  while ((m = attrRe.exec(fragment)) !== null) {
    const val = (m[2] ?? m[3] ?? '').replace(/\s+/g, ' ').trim();
    if (val) attrs.push(`${m[1]}: ${val.slice(0, 80)}`);
  }
  if (attrs.length > 0) {
    return plainText ? `${plainText}（${attrs.join('; ')}）` : attrs.join('; ');
  }
  return plainText || fragment.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}

const VISUAL_ATTR_RE = /\b(fill|stroke|stroke-width|opacity|rx|ry|d|viewBox|width|height|src|fit|media|color|background|background-color)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;

function extractVisualStyleTokens(fragment: string): Map<string, string> {
  const tokens = new Map<string, string>();
  const styleMatches = [...fragment.matchAll(/\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)];
  styleMatches.forEach((m, sIdx) => {
    const raw = (m[1] ?? m[2] ?? '').trim();
    const prefix = styleMatches.length > 1 ? `[${sIdx + 1}] ` : '';
    for (const part of raw.split(';')) {
      const colon = part.indexOf(':');
      if (colon <= 0) continue;
      const prop = part.slice(0, colon).trim().toLowerCase();
      const val = part.slice(colon + 1).trim().replace(/\s+/g, ' ');
      if (prop && val) tokens.set(`${prefix}${prop}`, val);
    }
  });
  for (const m of fragment.matchAll(VISUAL_ATTR_RE)) {
    const attr = m[1].toLowerCase();
    const val = (m[2] ?? m[3] ?? '').trim().replace(/\s+/g, ' ');
    if (val) tokens.set(attr, val);
  }
  return tokens;
}

function summarizeVisualDiffPair(oldStr: string, newStr: string, plainText: string): { before: string; after: string } {
  const oldTokens = extractVisualStyleTokens(oldStr);
  const newTokens = extractVisualStyleTokens(newStr);
  const changedOld: string[] = [];
  const changedNew: string[] = [];
  const allKeys = new Set([...oldTokens.keys(), ...newTokens.keys()]);
  for (const k of allKeys) {
    const ov = oldTokens.get(k);
    const nv = newTokens.get(k);
    if (ov !== nv) {
      if (ov !== undefined) changedOld.push(`${k}: ${ov}`);
      if (nv !== undefined) changedNew.push(`${k}: ${nv}`);
    }
  }
  if (changedOld.length > 0 || changedNew.length > 0) {
    const labelPrefix = plainText ? `${plainText.slice(0, 60)}（` : '';
    const labelSuffix = plainText ? '）' : '';
    const b = `${labelPrefix}${changedOld.join('; ') || '（无）'}${labelSuffix}`.slice(0, 220);
    const a = `${labelPrefix}${changedNew.join('; ') || '（移除）'}${labelSuffix}`.slice(0, 220);
    if (b !== a) return { before: b, after: a };
  }

  // Fallback: centered diff window around the first differing character so long inline HTML diffs never look identical.
  let diffStart = 0;
  const minLen = Math.min(oldStr.length, newStr.length);
  while (diffStart < minLen && oldStr[diffStart] === newStr[diffStart]) diffStart += 1;
  const winStart = Math.max(0, diffStart - 40);
  const bWin = (winStart > 0 ? '…' : '') + oldStr.slice(winStart, winStart + 210).replace(/\s+/g, ' ').trim();
  const aWin = (winStart > 0 ? '…' : '') + newStr.slice(winStart, winStart + 210).replace(/\s+/g, ' ').trim();
  if (bWin !== aWin) return { before: bWin.slice(0, 220), after: aWin.slice(0, 220) };

  return {
    before: summarizePureAttributeDiff(oldStr, plainText).slice(0, 220),
    after: summarizePureAttributeDiff(newStr, plainText).slice(0, 220),
  };
}

export function buildCompactEditDiff(
  edits: { oldString: string; newString: string }[],
): { before: string; after: string } | undefined {
  if (!edits.length) return undefined;
  const befores: string[] = [];
  const afters: string[] = [];

  for (const ed of edits) {
    const bt = stripTagsReadable(ed.oldString);
    const at = stripTagsReadable(ed.newString);
    if (bt !== at && (bt || at)) {
      befores.push(bt.slice(0, 220));
      afters.push(at.slice(0, 220));
    } else {
      const vis = summarizeVisualDiffPair(ed.oldString, ed.newString, bt);
      befores.push(vis.before);
      afters.push(vis.after);
    }
  }

  return {
    before: befores.join('\n───\n'),
    after: afters.join('\n───\n'),
  };
}

function escapeRegexLiteral(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const REDACTED_HTML_CACHE_MAX_PER_PROJECT = 512;
const REDACTED_HTML_MAX_PROJECTS = 16;
const DEFAULT_REDACTED_SCOPE = '__global__';
const redactedHtmlStoresByProject = new Map<string, Map<string, string>>();
const REDACTED_TOKEN_RE = /<!--__STUDIO_REDACTED_(?:SVG|ICON)_[0-9a-f]{8}__-->|__STUDIO_REDACTED_DATA_URI_[0-9a-f]{8}__/g;

function getRedactedStore(projectId?: string, create = false): Map<string, string> | undefined {
  const scope = projectId?.trim() || DEFAULT_REDACTED_SCOPE;
  let store = redactedHtmlStoresByProject.get(scope);
  if (store) {
    redactedHtmlStoresByProject.delete(scope);
    redactedHtmlStoresByProject.set(scope, store);
    return store;
  }
  if (!create) return undefined;
  store = new Map<string, string>();
  redactedHtmlStoresByProject.set(scope, store);
  while (redactedHtmlStoresByProject.size > REDACTED_HTML_MAX_PROJECTS) {
    const oldestProject = redactedHtmlStoresByProject.keys().next().value;
    if (oldestProject === undefined) break;
    redactedHtmlStoresByProject.delete(oldestProject);
  }
  return store;
}

function rememberRedactedPayload(token: string, raw: string, projectId?: string): void {
  const store = getRedactedStore(projectId, true)!;
  if (store.has(token)) store.delete(token);
  store.set(token, raw);
  while (store.size > REDACTED_HTML_CACHE_MAX_PER_PROJECT) {
    const oldest = store.keys().next().value;
    if (oldest === undefined) break;
    store.delete(oldest);
  }
}

export function clearRedactedHtmlCache(projectId?: string): void {
  if (!projectId) {
    redactedHtmlStoresByProject.clear();
    return;
  }
  redactedHtmlStoresByProject.delete(projectId.trim());
}

export function findUnresolvedRedactedTokens(fragment: string): string[] {
  if (!fragment || !fragment.includes('__STUDIO_REDACTED_')) return [];
  const exact = fragment.match(REDACTED_TOKEN_RE);
  if (exact && exact.length > 0) return [...new Set(exact)];
  const generic = fragment.match(/(?:<!--)?__STUDIO_REDACTED_[A-Za-z0-9_]+__(?:-->)?/g);
  return generic ? [...new Set(generic)] : [];
}

/**
 * Reversibly redact huge inline `data:image/...;base64,...` URIs (>512 chars) and huge inline `<svg>` (>3000 chars)
 * before returning HTML from `read_slide`, slashing context tokens while allowing `edit_slide` / `write_slide` /
 * `save_template_layout` to round-trip placeholders transparently back to the original bytes.
 */
function findOutermostSvgSpans(html: string): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  const n = html.length;
  let i = 0;
  let depth = 0;
  let openStart = -1;

  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt < 0) break;

    if (html.startsWith('<!--', lt)) {
      const endComment = html.indexOf('-->', lt + 4);
      i = endComment < 0 ? n : endComment + 3;
      continue;
    }

    const isClose = html[lt + 1] === '/';
    const nameStart = isClose ? lt + 2 : lt + 1;
    const tail = html.slice(nameStart, nameStart + 4).toLowerCase();
    const isSvgTag =
      tail.startsWith('svg') &&
      (nameStart + 3 >= n || /[\s/>]/.test(html[nameStart + 3]));

    if (!isSvgTag) {
      i = lt + 1;
      continue;
    }

    // Scan to matching unquoted '>'
    let j = nameStart + 3;
    let quote: string | null = null;
    while (j < n) {
      const ch = html[j];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        break;
      }
      j += 1;
    }
    if (j >= n) break;
    const tagEnd = j + 1;

    if (isClose) {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0 && openStart >= 0) {
          spans.push({ start: openStart, end: tagEnd });
          openStart = -1;
        }
      }
    } else {
      // Check if self-closing `<svg ... />`
      let k = j - 1;
      while (k > lt && /\s/.test(html[k])) k -= 1;
      const selfClosing = html[k] === '/';
      if (selfClosing) {
        if (depth === 0) {
          spans.push({ start: lt, end: tagEnd });
        }
      } else {
        if (depth === 0) openStart = lt;
        depth += 1;
      }
    }
    i = tagEnd;
  }

  return spans;
}

function findOpeningTagEnd(markup: string): { gtIndex: number; selfClosing: boolean } | null {
  let quote: string | null = null;
  for (let i = 0; i < markup.length; i += 1) {
    const ch = markup[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      let k = i - 1;
      while (k > 0 && /\s/.test(markup[k])) k -= 1;
      return { gtIndex: i, selfClosing: markup[k] === '/' };
    }
  }
  return null;
}

export function redactBulkySlideHtml(html: string, projectId?: string): { html: string; redactedCount: number } {
  let redactedCount = 0;
  let out = html.replace(/data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]{512,}/gi, (match) => {
    const hash = crypto.createHash('sha256').update(match).digest('hex').slice(0, 8);
    const token = `__STUDIO_REDACTED_DATA_URI_${hash}__`;
    rememberRedactedPayload(token, match, projectId);
    redactedCount += 1;
    return token;
  });

  const svgSpans = findOutermostSvgSpans(out);
  if (svgSpans.length > 0) {
    let rebuilt = '';
    let cursor = 0;
    for (const span of svgSpans) {
      rebuilt += out.slice(cursor, span.start);
      const match = out.slice(span.start, span.end);

      // Priority 1 (before generic >3000B SVG folding): match ANY `<svg>` carrying `data-studio-icon`
      // regardless of byte size, folding ONLY its innerHTML while preserving the opening tag & style attrs.
      const openInfo = findOpeningTagEnd(match);
      const openTag = openInfo ? match.slice(0, openInfo.gtIndex + 1) : '';
      const hasStudioIconAttr = Boolean(
        openInfo && !openInfo.selfClosing && /\bdata-studio-icon\s*=\s*(?:"[^"]+"|'[^']+'|[^\s>]+)/i.test(openTag),
      );
      if (hasStudioIconAttr && openInfo) {
        const closeMatch = match.match(/<\/svg\s*>$/i);
        if (closeMatch) {
          const closeTag = closeMatch[0];
          const inner = match.slice(openInfo.gtIndex + 1, match.length - closeTag.length);
          if (inner.length > 0 && !/^\s*<!--__STUDIO_REDACTED_ICON_[0-9a-f]{8}__-->\s*$/i.test(inner)) {
            const hash = crypto.createHash('sha256').update(inner).digest('hex').slice(0, 8);
            const token = `<!--__STUDIO_REDACTED_ICON_${hash}__-->`;
            rememberRedactedPayload(token, inner, projectId);
            redactedCount += 1;
            rebuilt += `${openTag}${token}${closeTag}`;
          } else {
            rebuilt += match;
          }
          cursor = span.end;
          continue;
        }
      }

      // Priority 2: generic bulky inline `<svg>` (>3000 bytes) without `data-studio-icon`
      if (match.length > 3000) {
        const hash = crypto.createHash('sha256').update(match).digest('hex').slice(0, 8);
        const token = `<!--__STUDIO_REDACTED_SVG_${hash}__-->`;
        rememberRedactedPayload(token, match, projectId);
        redactedCount += 1;
        rebuilt += token;
      } else {
        rebuilt += match;
      }
      cursor = span.end;
    }
    rebuilt += out.slice(cursor);
    out = rebuilt;
  }
  return { html: out, redactedCount };
}

export function restoreRedactedSlideHtml(fragment: string, projectId?: string): string {
  if (!fragment.includes('__STUDIO_REDACTED_')) return fragment;
  const scoped = projectId?.trim() ? getRedactedStore(projectId) : undefined;
  const globalStore = getRedactedStore(DEFAULT_REDACTED_SCOPE);
  return fragment.replace(REDACTED_TOKEN_RE, (token) => {
    if (scoped?.has(token)) return scoped.get(token)!;
    if (globalStore?.has(token)) return globalStore.get(token)!;
    if (!projectId?.trim()) {
      for (const store of redactedHtmlStoresByProject.values()) {
        if (store.has(token)) return store.get(token)!;
      }
    }
    return token;
  });
}

export function applySurgicalSectionEdits(
  sectionHtml: string,
  edits: { oldString: string; newString: string; replaceAll?: boolean }[],
  projectId?: string,
  opts?: { skipSanitize?: boolean },
): { ok: true; html: string; applied: number } | { ok: false; error: string } {
  let current = sectionHtml;
  let applied = 0;

  for (let i = 0; i < edits.length; i++) {
    const entry = edits[i] as unknown as Record<string, unknown> | null | undefined;
    if (!entry || typeof entry !== 'object' || typeof entry.oldString !== 'string' || typeof entry.newString !== 'string') {
      return {
        ok: false,
        error: `第 ${i + 1} 处修改格式无效：每条 edit 必须包含字符串类型的 oldString 与 newString 字段（请勿使用 oldText/newText 等别名）。`,
      };
    }
    const oldString = restoreRedactedSlideHtml(entry.oldString, projectId);
    const newString = restoreRedactedSlideHtml(entry.newString, projectId);
    const unresolvedNew = findUnresolvedRedactedTokens(newString);
    if (unresolvedNew.length > 0) {
      return {
        ok: false,
        error: `第 ${i + 1} 处修改的 newString 包含无法还原的折叠占位符（${unresolvedNew.slice(0, 3).join(', ')}），请重新调用 read_slide 后再编辑`,
      };
    }
    const unresolvedOld = findUnresolvedRedactedTokens(oldString);
    if (unresolvedOld.length > 0) {
      return {
        ok: false,
        error: `第 ${i + 1} 处修改的 oldString 包含无法还原的折叠占位符（${unresolvedOld.slice(0, 3).join(', ')}），请重新调用 read_slide 后再编辑`,
      };
    }
    const { replaceAll } = edits[i];
    if (!oldString) {
      return { ok: false, error: `第 ${i + 1} 处修改的 oldString 不能为空` };
    }
    if (oldString === newString) continue;

    const parts = current.split(oldString);
    const occurrences = parts.length - 1;
    if (occurrences === 0) {
      // Safe fallback: if the only difference is indentation/newlines/spaces and the
      // whitespace-collapsed snippet uniquely matches once (or replaceAll is requested), apply it.
      const trimmed = oldString.trim();
      const tokens = trimmed ? trimmed.split(/\s+/) : [];
      let fuzzyApplied = false;
      if (tokens.length > 0 && oldString.length <= 4000) {
        let wsPattern = '';
        for (let t = 0; t < tokens.length; t++) {
          if (t > 0) {
            const boundary = tokens[t - 1].endsWith('>') || tokens[t].startsWith('<');
            wsPattern += boundary ? '\\s*' : '\\s+';
          }
          wsPattern += escapeRegexLiteral(tokens[t]);
        }
        const re = new RegExp(wsPattern, 'g');
        const matches = [...current.matchAll(re)];
        if (matches.length === 1 || (matches.length > 1 && replaceAll)) {
          current = replaceAll
            ? current.replace(re, () => newString)
            : `${current.slice(0, matches[0].index!)}${newString}${current.slice(matches[0].index! + matches[0][0].length)}`;
          applied += 1;
          fuzzyApplied = true;
        } else if (matches.length > 1) {
          const preview = oldString.replace(/\s+/g, ' ').slice(0, 60);
          return {
            ok: false,
            error: `oldString「${preview}」在忽略空白差异后仍在本页出现 ${matches.length} 次，请补充前后上下文字符确保唯一匹配，或传入 replaceAll: true。`,
          };
        }
      }
      if (!fuzzyApplied) {
        const preview = oldString.replace(/\s+/g, ' ').slice(0, 80);
        return {
          ok: false,
          error: `未在当前页 HTML 中找到精确匹配的 oldString：「${preview}」。请先调用 read_slide 获取本页最新 HTML 原文后再试。`,
        };
      }
      continue;
    }
    if (occurrences > 1 && !replaceAll) {
      const preview = oldString.replace(/\s+/g, ' ').slice(0, 60);
      return {
        ok: false,
        error: `oldString「${preview}」在本页出现 ${occurrences} 次，请补充前后上下文字符确保唯一匹配，或传入 replaceAll: true。`,
      };
    }

    current = replaceAll ? parts.join(newString) : `${parts[0]}${newString}${parts.slice(1).join(oldString)}`;
    applied += 1;
  }

  if (!/<section\b[\s\S]*<\/section>/i.test(current)) {
    return { ok: false, error: '编辑后破坏了顶层 <section>...</section> 闭合标签，本次修改已拒绝。' };
  }
  if (opts?.skipSanitize) {
    const rawMatch = current.trim().match(/<section\b[\s\S]*<\/section>/i);
    if (!rawMatch) {
      return { ok: false, error: '编辑后破坏了顶层 <section>...</section> 闭合标签，本次修改已拒绝。' };
    }
    return { ok: true, html: rawMatch[0], applied };
  }
  const cleaned = sanitizeSectionHtml(current).trim();
  const secMatch = cleaned.match(/<section\b[\s\S]*<\/section>/i);
  if (!secMatch) {
    return { ok: false, error: '编辑后破坏了顶层 <section>...</section> 闭合标签，本次修改已拒绝。' };
  }
  return { ok: true, html: secMatch[0], applied };
}

function extractRawSectionOnly(rawHtml: string): string {
  let s = (rawHtml || '').trim();
  s = s.replace(/^```(?:html)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const m = s.match(/<section\b[\s\S]*<\/section>/i);
  return m ? m[0].trim() : '';
}

function visibleToActualSlideNumber(slides: StudioSlide[], visibleOneBased: number): number {
  if (visibleOneBased <= 0) return 0;
  let visibleSeen = 0;
  for (let i = 0; i < slides.length; i++) {
    if (!slides[i].skip) {
      visibleSeen += 1;
      if (visibleSeen === visibleOneBased) return i + 1;
    }
  }
  return Math.min(slides.length, Math.max(1, visibleOneBased));
}

export function extractCleanSectionOnly(rawHtml: string, fallbackHtml: string): string {
  let s = (rawHtml || '').trim();
  s = s.replace(/^```(?:html)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const m = s.match(/<section\b[\s\S]*<\/section>/i);
  if (!m) return fallbackHtml;
  return sanitizeSectionHtml(m[0]).trim();
}

export function replaceHexColorsSinglePass(
  html: string,
  hexPairs: ReadonlyArray<{ from: string; to: string }>,
): { html: string; count: number } {
  if (!html || hexPairs.length === 0) return { html, count: 0 };
  const lookup = new Map<string, string>();
  for (const pair of hexPairs) {
    const key = pair.from.toLowerCase();
    if (!lookup.has(key)) lookup.set(key, pair.to);
  }
  const pattern = new RegExp(
    Array.from(lookup.keys()).map(escapeRegexLiteral).join('|'),
    'gi',
  );
  let count = 0;
  const next = html.replace(pattern, (matched) => {
    const replacement = lookup.get(matched.toLowerCase());
    if (!replacement) return matched;
    count += 1;
    return replacement;
  });
  return { html: next, count };
}

function buildCardsFromInput(
  raw: {
    headline?: string;
    flow?: unknown;
    keyFacts?: unknown;
    transition?: string;
    script?: string;
  },
  fallbackTitle: string,
  budgetSec: number,
  existing?: SlideCards,
): SlideCards {
  const { speechRate } = paceSettings();
  const safeSec = Math.max(15, budgetSec || 60);
  const targetChars = Math.max(45, Math.round((safeSec / 60) * speechRate));
  const toList = (v: unknown, fallback: string[], cap: number) =>
    Array.isArray(v)
      ? v
          .map((x) => String(x).trim())
          .filter(Boolean)
          .slice(0, cap)
      : fallback;

  return {
    guidance: {
      headline: (raw.headline ?? existing?.guidance.headline ?? fallbackTitle).trim().slice(0, 48),
      flow: toList(raw.flow, existing?.guidance.flow ?? [], 4),
      keyFacts: toList(raw.keyFacts, existing?.guidance.keyFacts ?? [], 5),
      transition: (raw.transition ?? existing?.guidance.transition ?? '').trim().slice(0, 60),
    },
    verbatim: {
      script: normalizeScriptText(raw.script ?? existing?.verbatim.script ?? ''),
      forSec: safeSec,
      forChars: targetChars,
    },
  };
}

// ── Tool Definitions ───────────────────────────────────────────────────────────

const VALID_OUTLINE_ASSET_ROLES: StudioOutlineAssetRole[] = [
  'hero',
  'screenshot',
  'logo',
  'icon',
  'diagram',
  'background',
];

const OUTLINE_SLIDE_ASSET_REFS_SCHEMA: AgentToolSpec['parameters'] = {
  type: 'array',
  description:
    '可选：本页绑定的资源库真实素材列表（必须先经 search_asset_library 或工作区上下文核实 assetId，严禁编造）。核心产品截图、主视觉、架构图与用户强制指定素材应在大纲阶段直接分配到对应页。',
  items: {
    type: 'object',
    properties: {
      assetId: { type: 'string', description: '资源库真实 assetId（如 ast_...）' },
      role: {
        type: 'string',
        enum: [...VALID_OUTLINE_ASSET_ROLES],
        description: '素材在本页的用途角色（hero / screenshot / logo / icon / diagram / background）',
      },
      required: { type: 'boolean', description: '是否本页必用（默认 true）' },
      note: { type: 'string', description: '可选：简短使用或构图说明（≤40 字）' },
    },
    required: ['assetId', 'role'],
  },
};

const MANUAL_SCREENSHOT_SCHEMA: AgentToolSpec['parameters'] = {
  type: 'object',
  description: '操作手册截图页。仅当 inspect_uploaded_media 直接返回原图且无区域摘要时，记录该页看清的控件位置。没有可靠坐标时省略。',
  properties: {
    asset: { type: 'string', description: '已查看的原图 assets/... 路径' },
    regions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          label: { type: 'string', description: '真实控件原文' },
          box: { type: 'array', items: { type: 'number' }, description: '原图左上角为原点的 [x,y,宽,高]，各分量在 0..1 内' },
        },
        required: ['label', 'box'],
      },
    },
  },
  required: ['asset', 'regions'],
};

const STUDIO_AGENT_TOOLS: AgentToolSpec[] = [
  {
    name: 'update_todos',
    description:
      '维护当前多步任务的待办清单（类似 Claude Code 的 TodoWrite），让用户实时看到你的规划与执行进度。在多步任务开始、推进到下一阶段或收尾时更新。',
    parameters: {
      type: 'object',
      properties: {
        todos: {
          type: 'array',
          description: '3～6 条简明任务步骤',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: '可选：步骤唯一标识' },
              content: { type: 'string', description: '步骤描述（≤24 字）' },
              status: { type: 'string', enum: ['pending', 'in_progress', 'completed', 'skipped'] },
            },
            required: ['content', 'status'],
          },
        },
      },
      required: ['todos'],
    },
  },
  {
    name: 'read_brief',
    description:
      '按需查阅项目背景与用户挂载的参考文档（支持 overview 概览、search 关键词段落召回、chunk 按字符偏移精读原文），避免盲目猜测事实或数字。若工作区快照已完整内联参考文档全文，则无需重复调用。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['overview', 'search', 'chunk'],
          description: 'overview=查看背景与文件列表；search=跨全部文档检索相关段落；chunk=按字符偏移读取指定文档原文',
        },
        query: { type: 'string', description: 'action="search" 时的检索词（可包含多个主题词，空格分隔）' },
        fileIndex: { type: 'integer', description: 'action="chunk" 时的 0-based 文件序号' },
        offset: { type: 'integer', description: 'action="chunk" 时的起始字符位置（默认 0）' },
        limit: { type: 'integer', description: 'action="chunk" 时的读取字符数（默认 16000，上限 32000）' },
      },
      required: ['action'],
    },
  },
  {
    name: 'read_wiki_page',
    description:
      '读取当前方案关联的项目知识库（LLM Wiki）中的结构化页面，获取经过验证的定位红线、核心指标、产品技术架构、竞品对比或历次答辩真题库。长页面支持按 offset / maxChars 分页续读。',
    parameters: {
      type: 'object',
      properties: {
        slug: {
          type: 'string',
          enum: ['index', 'stance-and-redlines', 'facts-and-metrics', 'product-and-tech', 'objections-and-comp', 'qa-bank'],
          description: '要读取的知识库页面标识',
        },
        offset: {
          type: 'integer',
          description: '可选：分页读取时的起始字符偏移（默认 0）',
        },
        maxChars: {
          type: 'integer',
          description: '可选：单次最大返回字符数（长页面自动分页并返回 nextOffset）',
        },
      },
      required: ['slug'],
    },
  },
  {
    name: 'search_wiki',
    description:
      '在当前方案关联的项目知识库（编译专题页、全量原始资料库、历次答辩真题库与待裁决口径冲突）中通过多路 RRF 融合检索最相关的事实、数字口径、原文出处和应答话术。强烈推荐传入 `queries`（2～4 条同义词/拆解检索词，例如 ["上线时间", "交付周期", "实施周期"]）以显著提升召回覆盖，也可只传单个 `query`。',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: '单个检索主题词（空格分隔，如「私有化 部署 数据安全」）；与 queries 二选一或同时传入',
        },
        queries: {
          type: 'array',
          description: '推荐：2～4 条同义词或拆解后的检索子查询（如 ["上线时间", "交付周期", "实施周期"]），系统自动通过 RRF 融合知识页、全量原始资料、真题与口径冲突的召回结果',
          items: { type: 'string' },
        },
      },
      required: [],
    },
  },
  {
    name: 'read_raw_source',
    description:
      '精读当前方案关联项目知识库中的某份原始资料（文档、表格、口述笔记或会议实录）。适用于需要核对精确数据表、原话或完整章节时；长文档可传 `query` 做段内精准定位，或按 `offset` / `maxChars` 分页续读。',
    parameters: {
      type: 'object',
      properties: {
        sourceId: {
          type: 'string',
          description: '知识库原始资料目录或 search_wiki 命中结果中的精确 sourceId（例如 raw-xxxx 或 mtg-xxxx）',
        },
        query: {
          type: 'string',
          description: '可选：在该原始文档内重点定位检索的关键词或问题',
        },
        offset: {
          type: 'integer',
          description: '可选：分页读取时的起始字符偏移（默认 0，超长时按返回的 nextOffset 续读）',
        },
        maxChars: {
          type: 'integer',
          description: '可选：单次最大返回字符数（默认 4800，超长自动分页）',
        },
      },
      required: ['sourceId'],
    },
  },
  {
    name: 'read_style_spec',
    description:
      '查阅内置与自定义 HTML 视觉风格的核心基因（色板/气质/禁忌）以及参考版式清单（layoutId 支持 "auto" 随内容自适应编排，以及 cover/toc/chapter/closing 和预设参考 @layout）。默认返回精简版（适合规划大纲，大幅节省上下文）；仅在手写单页 HTML（write_slide）需核对像素级 CSS 细节时再传 includeFullStyleMd: true。',
    parameters: {
      type: 'object',
      properties: {
        styleId: {
          type: 'string',
          enum: [...BUILTIN_STYLE_IDS],
          description: '指定要查看设计规范与版式目录的风格 ID',
        },
        includeFullStyleMd: {
          type: 'boolean',
          description: '是否附带完整 style.md 像素级 CSS 规范（默认 false；规划大纲无需开启，仅手写 HTML 源码时设为 true）',
        },
      },
    },
  },
  {
    name: 'get_layout_template',
    description:
      '读取指定风格下 1～4 个版式的 <section> HTML（传 "auto" 返回该风格 1920×1080 标准内容页外框；传 cover/toc/chapter/closing 或具体 @layout 返回原版模板）。在手写单页（write_slide）或切换版式前可调用获取标准页框或参考模板。',
    parameters: {
      type: 'object',
      properties: {
        styleId: {
          type: 'string',
          enum: [...BUILTIN_STYLE_IDS],
        },
        layoutIds: {
          type: 'array',
          description: '要获取页框或模板的版式 ID 数组（支持 "auto" 或具体 @layout ID，每次最多 4 个）',
          items: { type: 'string' },
        },
      },
      required: ['layoutIds'],
    },
  },
  {
    name: 'get_deck_status',
    description: '获取当前项目阶段、大纲摘要、全部已生成幻灯片目录（P01..PNN）、配图槽位统计与最近一次版面质检摘要。',
    parameters: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'write_outline',
    description:
      '写入完整的结构化《PPT 演示文稿大纲》（支持商业/政企解决方案 "solution-pitch"、商业计划书与融资路演 "business-plan"、产品介绍与特性发布 "product-showcase"、操作手册与实操培训 "user-manual"、工作汇报与经营复盘 "work-review"、行业研究与调研报告 "industry-research"、主题演讲与大会 Keynote "keynote-speech"、技术方案与架构评审 "tech-review" 及自定义体裁）。最高铁律：若用户提供了既有分页大纲（如 P1..P20、第1页..第20页）或明确指定了目标页数，必须 100% 输出全部对应页数（如 20 页就完整输出 20 页）并严格保持 1:1 逐页顺序与实质内容，严禁合并或压缩页数去迁就模板数量！layoutId 支持 "auto"（随本页真实内容自适应编排，推荐绝大多数正文内容页使用），以及 "cover"、"toc"、"chapter"、"closing" 或天然契合的参考 @layout。',
    parameters: {
      type: 'object',
      properties: {
        projectName: { type: 'string', description: '文稿正式名称（≤18 字，严禁填“智能运营平台”）' },
        brandName: { type: 'string', description: '品牌/团队简称（≤8 字，严禁填“品牌名称”）' },
        playbookId: {
          type: 'string',
          description:
            '文稿体裁技能包 ID（内置 "solution-pitch"、"business-plan"、"product-showcase"、"user-manual"、"work-review"、"industry-research"、"keynote-speech"、"tech-review"，或已注册自定义体裁 ID；缺省采用当前自动路由推荐体裁）',
        },
        deliveryMode: {
          type: 'string',
          enum: [...VALID_DELIVERY_MODES],
          description: '交付形态："live-talk" 现场主讲/路演答辩、"training" 实操培训带教、"handout" 静态外发传阅',
        },
        audience: { type: 'string', description: '目标听众或读者画像' },
        positioning: { type: 'string', description: '一句大白话定位：替谁解决什么问题或提供什么核心价值（≤32 字，禁翻案腔）' },
        coreBase: { type: 'string', description: '贯穿全篇的核心主线或技术方案（≤36 字，用人话直说，不硬套“底座/范式”，产品介绍/操作手册/主题演讲可留空）' },
        boundaries: {
          type: 'array',
          items: { type: 'string' },
          description: '安全与责任边界声明（解决方案/技术评审按需填写 2～4 条；产品介绍/操作手册/工作汇报/行业研究/主题演讲无需硬凑，可留空数组）',
        },
        styleId: {
          type: 'string',
          enum: [...BUILTIN_STYLE_IDS],
        },
        talkSec: { type: 'integer', description: '建议主讲/演示总秒数（如 900 表示 15 分钟）' },
        qaSec: { type: 'integer', description: '建议答辩秒数（解决方案/商业计划书/技术评审如 600；工作汇报如 300；操作手册/产品发布/行业研究/主题演讲可填 0）' },
        slides: {
          type: 'array',
          description: '逐页结构化大纲列表（用户已给分页大纲或指定页数时必须 1:1 保留全部页数，严禁合并删减）',
          items: {
            type: 'object',
            properties: {
              chapter: { type: 'string', description: '章节短名（≤8 字，按当前体裁自然推进，告别空洞八股目录）' },
              title: { type: 'string', description: '页标题（方案/复盘/技术评审写带主语动词的直接判断≤16字；行业研究写结论先行 Action Title≤18字；产品介绍写能力定调短句≤14字；Keynote 写极简金句≤12字；操作手册直指步骤或任务目标≤20字）' },
              layoutId: {
                type: 'string',
                description:
                  '版式 ID：正文内容页优先填 "auto"（随内容自适应编排），结构框架页填 "cover" / "toc" / "chapter" / "closing"，或填天然契合的参考 @layout ID',
              },
              archetype: {
                type: 'string',
                enum: [...VALID_SLIDE_ARCHETYPES],
                description:
                  '单页原型（支持同一套文稿跨体裁混排，如 "argument" / "architecture" / "comparison" / "data-chart" / "hero-feature" / "bento-grid" / "scenario-flow" / "ui-walkthrough" / "prereq-checklist" / "troubleshoot-faq"）',
              },
              chromeMode: {
                type: 'string',
                enum: [...VALID_CHROME_MODES],
                description:
                  '页框留白模式："standard" 保留底部结论条（方案汇报默认）、"no-conclusion" 省去底部结论条释放大画布（产品介绍默认）、"compact" 紧凑大画幅（操作手册/大图步骤页默认）',
              },
              conclusion: {
                type: 'string',
                description:
                  '底部收口句或过门句（≤28 字，严禁复述 title；当 chromeMode 为 "no-conclusion" 或 "compact" 时请留空字符串 "" 以移除底部横幅）',
              },
              pointsMarkdown: {
                type: 'string',
                description:
                  '结构化要点或步骤（忠实保留真实条数/架构层数/表格/步骤，禁顿号连串和空心口号；操作手册采用编号步骤写清「点哪里/填什么 → 预期反馈」，控件名加【...】，菜单层级用 ▸；凡引用项目知识库/原始资料的关键数字与承诺，鼓励句末附简短溯源标记如 [来源: 文件名 P页码] 或 [来源: 文件名 Sheet: 表名] 便于后续 Fact-Check 核验）。数据图保留带单位表头和原始数据的 Markdown 表格。瀑布图用项目、类型和数值三列，类型为 start、delta、subtotal 或 total，变动项保留正负号。环形图用类别与数值两列。分层架构每行写“层名：模块、模块”，治理柱写“治理：项目、项目”，关系写“连线：模块→模块”。泳道图使用 ID、角色、阶段、节点、下一步五列表，下一步写目标 ID，可写“B[通过]；A[退回]”。时间轴用时间、阶段、说明、状态表，缺失日期不补造。战略象限每行写“横轴：投入（低→高）”“纵轴：收益（低→高）”及“左上：分区名：事项、事项”等四区。只有已有数值时才用数字轴范围和名称、X、Y 三列表。',
              },
              visualBrief: { type: 'string', description: '推荐版面组织形式（如“应用窗口截图+右侧三步操作轨”“Bento三格特性拼图”“四层架构图”）或配图画面主体。数据页写明图表类型，跨柱增长箭头写明指标列和起止类别。' },
              screenshot: MANUAL_SCREENSHOT_SCHEMA,
              assetRefs: OUTLINE_SLIDE_ASSET_REFS_SCHEMA,
              speakerIntent: { type: 'string', description: '下沉到隐身提词器的补充论据、实机 Demo 衔接或培训带教防坑提示（≤80 字）' },
              budgetSec: { type: 'integer', description: '本页讲演秒数（20～120）' },
            },
            required: ['chapter', 'title', 'layoutId', 'pointsMarkdown'],
          },
        },
      },
      required: ['projectName', 'brandName', 'styleId', 'slides'],
    },
  },
  {
    name: 'patch_outline',
    description:
      '对已有大纲执行局部修订（修改全局字段，或按 1-based 页码更新/插入/删除/移动大纲页），无需重写整份大纲。在已有成稿幻灯片上新增或中间插入页面时，直接传目标位置的 1-based slideNumber（如在 P04 后插 1 页传 5；连续插 2 页依次传 5、6；省略则追加到末尾），严禁先追加末尾再 move 调序；写入后无需停下确认，直接在同一轮调用 generate_slides_batch({ slideNumbers }) 在插入位置原位生成（仅当用户明示“先改大纲暂不生成”时才停下）。',
    parameters: {
      type: 'object',
      properties: {
        meta: {
          type: 'object',
          description: '可选：更新大纲全局元信息',
          properties: {
            projectName: { type: 'string' },
            brandName: { type: 'string' },
            playbookId: { type: 'string' },
            deliveryMode: { type: 'string', enum: [...VALID_DELIVERY_MODES] },
            audience: { type: 'string' },
            positioning: { type: 'string' },
            coreBase: { type: 'string' },
            boundaries: { type: 'array', items: { type: 'string' } },
            styleId: { type: 'string', enum: [...BUILTIN_STYLE_IDS] },
            talkSec: { type: 'integer' },
            qaSec: { type: 'integer' },
          },
        },
        ops: {
          type: 'array',
          description: '按顺序执行的逐页操作列表',
          items: {
            type: 'object',
            properties: {
              op: { type: 'string', enum: ['update', 'insert', 'delete', 'move'] },
              slideNumber: { type: 'integer', description: '1-based 目标页码（insert 时为插入位置 1..N+1，省略则追加到末尾）' },
              toSlideNumber: { type: 'integer', description: 'op="move" 时的目标页码' },
              slide: {
                type: 'object',
                properties: {
                  chapter: { type: 'string' },
                  title: { type: 'string' },
                  layoutId: { type: 'string' },
                  archetype: { type: 'string', enum: [...VALID_SLIDE_ARCHETYPES] },
                  chromeMode: { type: 'string', enum: [...VALID_CHROME_MODES] },
                  conclusion: { type: 'string' },
                  pointsMarkdown: { type: 'string' },
                  visualBrief: { type: 'string' },
                  screenshot: MANUAL_SCREENSHOT_SCHEMA,
                  assetRefs: OUTLINE_SLIDE_ASSET_REFS_SCHEMA,
                  speakerIntent: { type: 'string' },
                  budgetSec: { type: 'integer' },
                  skip: { type: 'boolean' },
                },
              },
            },
            required: ['op'],
          },
        },
      },
    },
  },
  {
    name: 'generate_slides_batch',
    description:
      '按当前大纲逐页流式生成整套或指定页码的 1920×1080 HTML 幻灯片与配套隐身提词卡，实时渲染并逐页推进画布焦点（P01 -> P02 -> ...）。注意：若当前已成稿并处于局部精修模式，严禁省略 slideNumbers 重做整套！仅在首次生成整套或用户明确要求重做全部页面时才可全量生成。生成完毕后请调用 check_deck_layout 做版面质检（单页重做时传 slideNumbers 只检该页）。',
    parameters: {
      type: 'object',
      properties: {
        slideNumbers: {
          type: 'array',
          items: { type: 'integer' },
          description: '已成稿时必传：仅重新生成指定的 1-based 页码数组；首次整套生成或用户明示重做全套时可省略',
        },
        confirmFullRebuild: {
          type: 'boolean',
          description: '仅当用户在本轮明确要求“重做整套/重新生成全部页面”且省略 slideNumbers 时传 true',
        },
      },
    },
  },
  {
    name: 'read_slide',
    description: '读取指定 1-based 页码幻灯片的完整 <section> HTML 源码、提词卡（guidance + verbatim）与元信息。在调用 edit_slide 前若不确定精确文本请先调用本工具；若只需看版面 HTML 可传 includeCards: false 节省上下文。',
    parameters: {
      type: 'object',
      properties: {
        slideNumber: { type: 'integer', description: '1-based 页码（1..N）' },
        includeCards: { type: 'boolean', description: '是否同时返回提词卡与口播稿（默认 true；仅看 HTML 调样式时可传 false）' },
      },
      required: ['slideNumber'],
    },
  },
  {
    name: 'edit_chart',
    description: '仅用于 read_slide 返回的可编辑组件。复制 slideId、revision、key 和 blockId，一次仅修改一个组件。setHighlight 传 rowId，setValue 传 rowId、datasetId、columnId 与 value（数值列传十进制字符串，表格文本列传新文本），setLabel 传组件标题 text。涉及结论卡、KPI 或关联文案时，必须先获用户明确同步授权再传 syncLinked=true。',
    parameters: {
      type: 'object',
      properties: {
        slideNumber: { type: 'integer' }, slideId: { type: 'string' }, blockId: { type: 'string' },
        revision: { type: 'integer' }, key: { type: 'string' }, syncLinked: { type: 'boolean' },
        operations: { type: 'array', items: {
          type: 'object', required: ['op'], properties: {
            op: { type: 'string', enum: ['setHighlight', 'setLabel', 'setValue'] },
            rowId: { type: 'string' }, datasetId: { type: 'string' }, columnId: { type: 'string' },
            value: { type: 'string' }, text: { type: 'string' },
          },
        } },
      },
      required: ['slideNumber', 'slideId', 'blockId', 'revision', 'key', 'operations'],
    },
  },
  {
    name: 'edit_showcase_block',
    description:
      '仅用于 read_slide 返回的产品/操作手册受管展示原语组件（showcase.v1：window-frame / ui-callout / step-rail / bento-showcase）。复制 slideId、revision、key 和 blockId 执行确定性结构化修改：setChrome 切换窗口外壳（macos/windows/browser/clean）或窗口标题/URL；setAsset 替换绑定截图或视频；upsertMarker / moveMarker / removeMarker 增改删截图上的归一化 [nx,ny,nw,nh] 高亮框与序号圆标；upsertStep / removeStep 增改删操作步骤、menuPath 面包屑与 keys 快捷键胶囊；setNotice 设置或清空提示/防坑警告条；updateCell 更新 Bento 特性单元格。',
    parameters: {
      type: 'object',
      properties: {
        slideNumber: { type: 'integer' },
        slideId: { type: 'string' },
        blockId: { type: 'string' },
        revision: { type: 'integer' },
        key: { type: 'string' },
        title: { type: 'string', description: '可选：同步更新页面标题' },
        conclusion: { type: 'string', description: '可选：同步更新页面底部结论' },
        operations: {
          type: 'array',
          items: {
            type: 'object',
            required: ['op'],
            properties: {
              op: {
                type: 'string',
                enum: [
                  'setChrome',
                  'setAsset',
                  'upsertMarker',
                  'moveMarker',
                  'removeMarker',
                  'upsertStep',
                  'removeStep',
                  'setNotice',
                  'updateCell',
                ],
              },
              chrome: { type: 'string', enum: ['macos', 'windows', 'browser', 'clean'] },
              windowTitle: { type: 'string' },
              urlText: { type: 'string' },
              shadow: { type: 'boolean' },
              caption: { type: 'string' },
              asset: { type: 'string' },
              allowTallAsset: { type: 'boolean' },
              num: { type: 'integer' },
              label: { type: 'string' },
              box: {
                type: 'array',
                description: '归一化区域 [nx, ny, nw, nh]（0..1）',
                items: { type: 'number' },
              },
              anchor: { type: 'string', enum: ['top-left', 'top-right', 'bottom-left', 'bottom-right'] },
              action: { type: 'string' },
              menuPath: { type: 'array', items: { type: 'string' } },
              keys: { type: 'array', items: { type: 'string' } },
              expected: { type: 'string' },
              tone: { type: 'string', enum: ['tip', 'warn'] },
              text: { type: 'string' },
              cellIndex: { type: 'integer' },
              metric: { type: 'string' },
              tag: { type: 'string' },
            },
          },
        },
      },
      required: ['slideNumber', 'slideId', 'blockId', 'revision', 'key', 'operations'],
    },
  },
  {
    name: 'extract_deck_playbook',
    description:
      '从当前导入的标杆样稿设计源（PDF / HTML / PPTX）、参考文档（brief）或已有幻灯片中，只读抽样并量化归纳该文稿的叙事体裁骨架（标题平均字数与句法特征、单页文案密度、结论条出现频率、步骤/表格/指标占比、5～8 页代表性样张摘录及推荐默认策略）。归纳完成后需彻底脱敏并调用 save_deck_playbook 沉淀为可复用的自定义体裁包。',
    parameters: {
      type: 'object',
      properties: {
        sourceId: {
          type: 'string',
          description: '可选：指定设计源 ID（来自 list_design_sources）；留空默认综合全部已导入样稿或当前项目',
        },
        briefFileName: {
          type: 'string',
          description: '可选：指定参考资料中的某个样稿文件名（如某份 .pptx / .pdf / .md）',
        },
      },
    },
  },
  {
    name: 'save_deck_playbook',
    description:
      '将归纳并彻底脱敏后的自定义叙事体裁技能包（DeckPlaybook）持久化保存到本机体裁库（<userData>/studio-playbooks/<id>/），保存后新建 PPT 立即可选并支持 .zip 跨机分享。在「制作模板」工坊中调用时会自动与当前自定义视觉模板配对绑定（一次产出“视觉模板 + 配套体裁包”）。严禁把源文档中的真实公司/客户/医院名或机密数据写进 playbookMd！',
    parameters: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          description: '自定义体裁英文短横线标识（如 quarterly-review / clinical-sop / pitch-roadshow；不可使用内置 ID）',
        },
        name: {
          type: 'string',
          description: '体裁中文显示名称（≤24 字，如“SaaS 季度经营复盘”“临床护理操作 SOP”）',
        },
        summary: {
          type: 'string',
          description: '一句话体裁定位与适用场景摘要（≤120 字）',
        },
        defaultDeliveryMode: {
          type: 'string',
          enum: ['live-talk', 'training', 'handout'],
          description: '默认交付与讲演模式（现场主讲 live-talk / 实操带教 training / 静态外发传阅 handout）',
        },
        defaultChromeMode: {
          type: 'string',
          enum: ['standard', 'no-conclusion', 'compact'],
          description: '默认单页页框留白模式（standard 含底部结论条 / no-conclusion 无结论条 / compact 紧凑页眉大画幅）',
        },
        recommendedArchetypes: {
          type: 'array',
          description: '该体裁推荐的主力单页原型列表',
          items: {
            type: 'string',
            enum: [
              'auto',
              'argument',
              'architecture',
              'comparison',
              'data-chart',
              'hero-feature',
              'bento-grid',
              'scenario-flow',
              'ui-walkthrough',
              'prereq-checklist',
              'troubleshoot-faq',
            ],
          },
        },
        triggerKeywords: {
          type: 'array',
          description: '用于自动意图路由的体裁触发关键词（2～8 个词，如 ["季度复盘", "QBR", "经营复盘"]）',
          items: { type: 'string' },
        },
        titleMaxChars: {
          type: 'integer',
          description: '建议单页标题字数上限（8..28，默认 16）',
        },
        requireConclusion: {
          type: 'boolean',
          description: '正文页是否默认要求填写底部结论条',
        },
        allowActionStepList: {
          type: 'boolean',
          description: '文案审计是否豁免编号祈使步骤句（实操 SOP / 教程类设为 true）',
        },
        allowBreadcrumbArrows: {
          type: 'boolean',
          description: '文案审计是否豁免菜单层级指示符 ▸ / →（软件操作类设为 true）',
        },
        playbookMd: {
          type: 'string',
          description:
            '完整的 Markdown 体裁规范正文（彻底去敏！须包含：适用场景与听众定调、4～6 章标准叙事骨架、标题句法与字数规范、主力单页原型与密度红线、配套口播/提词卡教练指令）',
        },
        bindToCurrentProject: {
          type: 'boolean',
          description: '是否同时绑定到当前模板草稿或当前文稿大纲（默认 true）',
        },
      },
      required: ['name', 'summary', 'playbookMd'],
    },
  },
  {
    name: 'edit_slide',
    description:
      '对单页幻灯片执行 Claude Code 风格的精准局部替换（oldString -> newString）及提词卡增量更新，不触碰其余 DOM 与内联样式。适用于改标题、缩减溢出文案、消孤字、处理 @引用模块或微调数据。',
    parameters: {
      type: 'object',
      properties: {
        slideNumber: { type: 'integer', description: '1-based 页码（1..N）' },
        edits: {
          type: 'array',
          description: '对 sectionHtml 的精确字符串替换列表（严格保留原有 style 属性）',
          items: {
            type: 'object',
            properties: {
              oldString: { type: 'string', description: '当前 HTML 中需要被替换的精确片段' },
              newString: { type: 'string', description: '替换后的新片段' },
              replaceAll: { type: 'boolean', description: '是否替换本页内所有匹配项（默认 false）' },
            },
            required: ['oldString', 'newString'],
          },
        },
        title: { type: 'string', description: '若修改了页面主标题，同步更新页面元数据标题' },
        conclusion: { type: 'string', description: '若修改了页面核心结论，同步更新元数据结论' },
        cardsPatch: {
          type: 'object',
          description: '若页面核心观点或关键数字改变，同步局部更新隐身提词卡',
          properties: {
            headline: { type: 'string' },
            flow: { type: 'array', items: { type: 'string' } },
            keyFacts: { type: 'array', items: { type: 'string' } },
            transition: { type: 'string' },
            script: { type: 'string', description: '口语化逐字稿（保留气口换行 \\n、**重读** 与 / 停顿）' },
          },
        },
        reason: { type: 'string', description: '简短记录本次修改原因（≤20 字，存入版本历史供用户回退）' },
      },
      required: ['slideNumber'],
    },
  },
  {
    name: 'inspect_deck_styles',
    description:
      '一键只读盘点整套（或指定页码）幻灯片的实际用色频次（Hex/RGB）、字体、字号、当前 CSS `:root` 主题变量，以及可选关键词在各页的出现次数。做全局调色、换字体或统一品牌词替换前，先调用本工具一次性摸清分布，无需逐页调用 read_slide！',
    parameters: {
      type: 'object',
      properties: {
        slideNumbers: {
          type: 'array',
          items: { type: 'integer' },
          description: '可选：仅统计指定 1-based 页码；省略则统计全部页面',
        },
        query: {
          type: 'string',
          description: '可选：检索任意颜色值（如 "#1A56C2"）、字号或词组在每一页出现的次数（忽略大小写）',
        },
      },
    },
  },
  {
    name: 'batch_edit_slides',
    description:
      '跨多页或整套原子批量替换工具（支持 dryRun 预演、忽略大小写匹配、单次写入与单次画布重载）。仅在用户明确要求同步修改多页/整套（或已在 ask_user 确认范围）时用于统一调色、改字体、换品牌词等批量样式/文案更新，替代反复 20 次 read_slide + edit_slide！',
    parameters: {
      type: 'object',
      properties: {
        slideNumbers: {
          type: 'array',
          items: { type: 'integer' },
          description: '可选：指定 1-based 页码数组；省略则作用于全部页面（仅允许在全局作用域下省略）',
        },
        replacements: {
          type: 'array',
          description: '批量替换规则列表（每条均做精确字面匹配）',
          items: {
            type: 'object',
            properties: {
              oldString: { type: 'string', description: '待替换的精确片段（如 "#1A56C2"）' },
              newString: { type: 'string', description: '替换后的目标片段（如 "#0F766E"）' },
              caseInsensitive: { type: 'boolean', description: '是否忽略大小写（替换十六进制色值时建议 true）' },
            },
            required: ['oldString', 'newString'],
          },
        },
        dryRun: {
          type: 'boolean',
          description: '可选：传 true 仅统计每页命中次数，不实际修改任何页面',
        },
        reason: {
          type: 'string',
          description: '简短记录本次批量修改原因（≤24 字，存入版本历史）',
        },
      },
      required: ['replacements'],
    },
  },
  {
    name: 'update_theme_tokens',
    description:
      '零 Token 瞬间更新整套幻灯片的 CSS `:root` 主题变量（--bg / --surface / --accent / --accent-deep / --ink / --body / --muted / --line / --radius-card / --font-heading / --font-body），并可自动同步替换各页内联色值。仅限用户明确要求整套换色/换主题（或已通过 ask_user 确认全套同步）时调用！',
    parameters: {
      type: 'object',
      properties: {
        tokens: {
          type: 'object',
          description: '要更新的主题变量键值对，键名支持带或不带 `--` 前缀，如 { "accent": "#0F766E", "accent-deep": "#0B5E56", "bg": "#F8FAFC" }',
        },
        syncInlineColors: {
          type: 'boolean',
          description: '是否同时把各页内联样式中命中旧主题色值的片段原子替换为新色值（默认 true）',
        },
        reset: {
          type: 'boolean',
          description: '可选：传 true 重置回风格预设默认主题变量',
        },
        reason: {
          type: 'string',
          description: '简短记录本次主题变更原因（≤24 字）',
        },
      },
    },
  },
  {
    name: 'write_slide',
    description:
      '整体写入单页幻灯片的 <section> HTML 与提词卡。适用于新增页面后的内容填充（可先 get_layout_template 获取 auto 标准页框或参考模板）或将单页重排为新版式。',
    parameters: {
      type: 'object',
      properties: {
        slideNumber: { type: 'integer', description: '1-based 页码（1..N）' },
        layoutId: { type: 'string', description: '采用的版式 ID（如 "auto" 或具体 @layout ID）' },
        chapter: { type: 'string' },
        title: { type: 'string' },
        conclusion: { type: 'string' },
        budgetSec: { type: 'integer' },
        sectionHtml: { type: 'string', description: '完整的 <section ...>...</section> HTML 字符串' },
        cards: {
          type: 'object',
          properties: {
            headline: { type: 'string' },
            flow: { type: 'array', items: { type: 'string' } },
            keyFacts: { type: 'array', items: { type: 'string' } },
            transition: { type: 'string' },
            script: { type: 'string' },
          },
          required: ['headline', 'flow', 'script'],
        },
        reason: { type: 'string' },
      },
      required: ['slideNumber', 'sectionHtml'],
    },
  },
  {
    name: 'manage_slides',
    description:
      '对幻灯片序列或步骤组做结构化操作：delete（删除页）、move（移动页序）、duplicate（复制页）、toggle_skip（跳过/恢复放映）、step_delta（成对增删步骤块+连接箭头并自动修正 grid-template-columns）、insert（仅用于插入空白模板壳以便手写 HTML；常规新增/中间插入带内容的新页请优先用 patch_outline(op="insert", slideNumber=<目标位置>) 紧接同轮 generate_slides_batch({ slideNumbers }) 直接在插入位置原位生成）。执行后自动重算全篇页码与章节进度条。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['insert', 'delete', 'move', 'duplicate', 'toggle_skip', 'step_delta'],
        },
        slideNumber: {
          type: 'integer',
          description: '1-based 页码（insert 时为插入位置 1..N+1，例如传 4 表示插为新的第 4 页）',
        },
        toSlideNumber: { type: 'integer', description: 'action="move" 时的 1-based 目标页码' },
        layoutId: { type: 'string', description: 'action="insert" 时选用的版式 ID（默认 "auto"）' },
        chapter: { type: 'string', description: 'action="insert" 时的章节名' },
        title: { type: 'string', description: 'action="insert" 时的页面标题' },
        conclusion: { type: 'string' },
        budgetSec: { type: 'integer' },
        delta: { type: 'integer', description: 'action="step_delta" 时传 1（加一步）或 -1（减一步）' },
        targetText: { type: 'string', description: 'action="step_delta" 时可选指定目标步骤组包含的文字' },
      },
      required: ['action', 'slideNumber'],
    },
  },
  {
    name: 'check_deck_layout',
    description:
      '在真实 1920×1080 Chromium 隐藏窗口中执行 DOM 几何质检（检测文字溢出卡片、横向/纵向裁切、短标题末行掉单字、悬空/连续箭头、页码错位、模板占位词残留）。精修单页或少数页时请传入 slideNumbers 仅检查本次改动页，避免误触其他无关页；整套初次生成后可不传以全篇质检。',
    parameters: {
      type: 'object',
      properties: {
        slideNumbers: {
          type: 'array',
          items: { type: 'integer' },
          description: '可选：仅返回指定 1-based 页码的质检结果（局部精修强烈建议传入本次改动页码）',
        },
      },
    },
  },
  {
    name: 'audit_deck_copy',
    description:
      '纯本地只读文案去 AI 味体检工具（毫秒级）：检查指定页码或全篇幻灯片画布文字（及可选口播讲稿/提词卡）中的 AI 书面腔、翻案腔、提示语壳、空心公文口号、同义词轮换、三连同构排比与用户自定义禁用词。当用户仅要求检查/体检文案时，只调用本工具返回问题清单与建议，严禁擅自修改页面；当用户明确要求优化/润色/改写文案时，先用本工具定位病灶，再在允许作用域内用 edit_slide 做最小范围改写，必要时复查验证。',
    parameters: {
      type: 'object',
      properties: {
        slideNumbers: {
          type: 'array',
          items: { type: 'integer' },
          description: '可选：要检查的 1-based 页码数组（如 [2, 3]）；省略则检查整套全部页面',
        },
        target: {
          type: 'string',
          enum: ['slide', 'script', 'both'],
          description: '检查目标：slide=仅检查幻灯片画布文案（默认）；script=仅检查口播讲稿与提词卡；both=同时检查画布文案与讲稿',
        },
      },
    },
  },
  {
    name: 'search_asset_library',
    description:
      '纯本地毫秒级检索「PPT 资源库」（全局资产库 + 当前项目专属资产；搜 icon 时默认自动合入离线内置 ~293 个 RemixIcon 单色矢量子集 builtin:ri-*，用户自定义图标优先；0 LLM 消耗，单次返回严格精简 <2.8KB）。规划大纲（write_outline）或单页编辑/换图/换图标前，凡涉及品牌 Logo、产品界面截图、产品实拍、架构图或自定义/内置矢量图标，必须优先调用本工具检索复用真实资产，严禁编造 assetId 或用 AI 生图伪造产品界面/Logo。支持留空 query 按 kind 分页浏览。',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: '可选：中英文检索词（按名称、标签、描述、AI 语义标签、文件名与界面控件匹配）；留空则进入浏览模式按项目优先与复用度列出',
        },
        kind: {
          type: 'string',
          enum: ['all', 'logo', 'product', 'icon', 'photo', 'illustration'],
          description: '可选：按资产类别过滤（默认 all；传 icon 时默认包含内置 ~293 个 RemixIcon 矢量子集，用户自定义图标优先）',
        },
        scope: {
          type: 'string',
          enum: ['auto', 'project', 'global'],
          description: '可选：auto=项目专属优先+全局库（默认）；project=仅当前项目专属；global=仅全局库',
        },
        orientation: {
          type: 'string',
          enum: ['any', 'landscape', 'portrait', 'square'],
          description: '可选：偏好画幅方向软加权',
        },
        recommendedBg: {
          type: 'string',
          enum: ['any', 'light', 'dark'],
          description: '可选：偏好适用底色（浅底页传 light，深底页传 dark）',
        },
        includeBuiltinIcons: {
          type: 'boolean',
          description: '可选：是否包含离线内置 ~293 个 RemixIcon 单色矢量子集（builtin:ri-*，自定义图标优先）；kind="icon" 时默认 true，其他分类默认 false',
        },
        limit: {
          type: 'integer',
          description: '可选：单次返回条数（默认 8，上限 14）',
        },
        offset: {
          type: 'integer',
          description: '可选：分页偏移量（默认 0）',
        },
      },
    },
  },
  {
    name: 'inspect_library_assets',
    description:
      '按需细看 1～4 项资源库资产的详细元数据、SVG 矢量规格、缓存的界面控件坐标（uiDetail）或安全位图采样（绝不传出 image/svg+xml）。当需要看清产品截图中的真实界面控件、构图细节或提取操作手册 UI 区域（extractUiRegions: true）时调用。',
    parameters: {
      type: 'object',
      properties: {
        assetIds: {
          type: 'array',
          items: { type: 'string' },
          description: '要查看的资源库 assetId 列表（1～4 项，来自 search_asset_library 或工作区上下文）',
        },
        focus: {
          type: 'string',
          description: '可选：本次看图重点（如“识别界面标题、按钮原文与操作流转顺序”）',
        },
        extractUiRegions: {
          type: 'boolean',
          description: '可选：是否对产品截图执行 UI 控件区域提取并回写全局缓存（默认 false）',
        },
        includeRawImages: {
          type: 'boolean',
          description: '可选：命中缓存时是否仍附带安全位图采样进入多模态上下文（默认 false）',
        },
        refresh: {
          type: 'boolean',
          description: '可选：强制刷新视觉解析（默认 false）',
        },
      },
      required: ['assetIds'],
    },
  },
  {
    name: 'inspect_uploaded_media',
    description:
      '多模态查看并解析用户已上传的图片/界面截图或操作录屏视频（视频自动均匀抽取多张关键状态帧）：识别真实软件界面名称、清晰可见的按钮/菜单/字段原文、前后操作步骤顺序以及关键控件归一化坐标，并将结果持久化缓存（同一素材无需重复调用）。在规划大纲（write_outline）或编写操作手册/产品介绍页前，凡存在尚未解析的用户截图或视频，应优先调用本工具看清真实界面，严禁只看文件名盲猜步骤或编造不存在的按钮名称。',
    parameters: {
      type: 'object',
      properties: {
        assets: {
          type: 'array',
          items: { type: 'string' },
          description:
            '要查看的素材路径列表（如 ["assets/user-...png", "assets/video-...mp4"]，单次最多 6 个；省略时自动选取尚未解析的上传图片与视频）',
        },
        focus: {
          type: 'string',
          description: '可选：本次读图重点（如“识别操作先后顺序、菜单路径与关键按钮位置”）',
        },
        refresh: {
          type: 'boolean',
          description: '可选：强制重新执行视觉解析（默认 false，命中本地缓存时 0ms 直接返回）',
        },
        includeRawImages: {
          type: 'boolean',
          description: '可选：命中缓存时是否仍附带采样原图进入当前对话上下文（默认 false）',
        },
      },
    },
  },
  {
    name: 'view_slide_screenshot',
    description:
      '截取指定 1 页或多页（最多 4 页，单窗口一次批截更快）幻灯片的真实 1920×1080 渲染画面（多模态视觉复查），用于检查留白均衡度、视觉重心、配色对比或用户询问某页视觉观感时使用。',
    parameters: {
      type: 'object',
      properties: {
        slideNumber: { type: 'integer', description: '单个 1-based 页码（1..N）' },
        slideNumbers: {
          type: 'array',
          items: { type: 'integer' },
          description: '可选：一次截取多个 1-based 页码（最多 4 页），共享同一渲染窗口',
        },
      },
    },
  },
  {
    name: 'generate_slot_images',
    description:
      '调用生图引擎为画布中的 AI 配图槽位（<image-slot>，不含 data-source="user" 的真实截图位）生成并按槽位比例居中裁切图片。注意：常规生成幻灯片时不要主动调用，仅在用户明确要求生成/补齐/重绘配图时调用。',
    parameters: {
      type: 'object',
      properties: {
        slotIds: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：指定要生成的 slotId 列表；不传则生成所有待补齐的 AI 配图槽位',
        },
        force: { type: 'boolean', description: '是否覆盖已有配图重新生成（默认 false）' },
      },
    },
  },
  {
    name: 'generate_deck_scripts',
    description:
      '将当前已定稿的整套 PPT 画布全文一次性交给模型通读，一气呵成连贯生成（或重顺）全篇或多页的隐身提词卡与口播逐字稿，确保页与页之间自然咬合、不重复套话并实时落盘。仅在超长文稿触发输出上限或单次 MCP 超时预算时自动无感续写并返回 remainingSlideNumbers 与 narrativeArc；切勿退化为连续调用十几个 edit_slide。注意：生成幻灯片时不要主动调用，仅在用户明确要求生成、补齐或重顺口播稿时调用。',
    parameters: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: ['all', 'missing'],
          description: 'all=全篇连贯生成/重顺（默认）；missing=仅补齐未生成或画布已改动的过期页',
        },
        preserveEdited: {
          type: 'boolean',
          description: '是否保留用户手动修改过的口播稿并以相邻锚点衔接（默认 true）',
        },
        talkSec: {
          type: 'integer',
          description: '可选：若用户指定了整场主讲总时长（秒），先按新时长重算每页预算再出稿',
        },
        slideNumbers: {
          type: 'array',
          items: { type: 'integer' },
          description: '可选：仅针对指定 1-based 页码生成/重写（不传则按 mode 处理全篇）',
        },
        customInstruction: {
          type: 'string',
          description: '可选：用户的口吻、侧重点或改稿要求',
        },
        narrativeArc: {
          type: 'string',
          description: '可选：分段续跑时传入上一批返回的 narrativeArc，保持全篇叙事主线一致',
        },
      },
    },
  },
  {
    name: 'read_slide_scripts',
    description:
      '轻量读取指定 1-based 页码（或全篇）的口播逐字稿、提词指导卡（headline/flow/keyFacts/transition）、时长预算与画布核心文字摘要（不返回大体积 HTML 源码，极省上下文）。修改单页或多页讲稿前请优先调用本工具查看当前讲稿与上下页过渡衔接。',
    parameters: {
      type: 'object',
      properties: {
        slideNumbers: {
          type: 'array',
          items: { type: 'integer' },
          description: '可选：要读取的 1-based 页码数组（如 [1, 2, 3]）；省略则返回全篇各页讲稿概览',
        },
        includeSlideText: {
          type: 'boolean',
          description: '是否附带每页画布纯文本要点以便核对事实（默认在读取 ≤6 页时为 true，读取更多页时为 false）',
        },
      },
    },
  },
  {
    name: 'edit_slide_scripts',
    description:
      '直接修改 1 页或多页 PPT 的口播逐字稿、提词指导卡（headline/flow/keyFacts/transition）或单页时长预算（budgetSec），不改动任何幻灯片 HTML 版面，也不触发版面质检，且每次修改自动写入「讲稿历史修订记录」供用户随时回退。支持局部精确替换（edits）或写入新逐字稿（script）。适合精准修改 1～6 页讲稿、调整措辞语气或打磨过渡语；若需一次性从零生成或重顺 ≥6 页全篇连贯口播稿，请用 generate_deck_scripts。',
    parameters: {
      type: 'object',
      properties: {
        updates: {
          type: 'array',
          description: '要修改的讲稿条目列表（每项对应 1 页）',
          items: {
            type: 'object',
            properties: {
              slideNumber: { type: 'integer', description: '1-based 页码（1..N）' },
              script: {
                type: 'string',
                description: '完整的新口播逐字稿（保留气口换行 \\n、**重读** 与 / 停顿；与 edits 二选一）',
              },
              edits: {
                type: 'array',
                description: '对当前口播逐字稿的局部精确字符串替换列表（与 script 二选一）',
                items: {
                  type: 'object',
                  properties: {
                    oldString: { type: 'string', description: '当前逐字稿中要替换的精确片段' },
                    newString: { type: 'string', description: '替换后的新片段' },
                    replaceAll: { type: 'boolean', description: '是否替换本页内全部匹配项（默认 false）' },
                  },
                  required: ['oldString', 'newString'],
                },
              },
              headline: { type: 'string', description: '可选：更新提词指导卡的核心定调' },
              flow: {
                type: 'array',
                items: { type: 'string' },
                description: '可选：更新提词指导卡的讲解顺序要点',
              },
              keyFacts: {
                type: 'array',
                items: { type: 'string' },
                description: '可选：更新提词指导卡的关键数字/口径备忘',
              },
              transition: { type: 'string', description: '可选：更新翻页过渡语' },
              budgetSec: { type: 'integer', description: '可选：更新本页讲演时长预算（10～600 秒）' },
            },
            required: ['slideNumber'],
          },
        },
        reason: {
          type: 'string',
          description: '简短记录本次改稿原因（≤24 字，自动写入讲稿历史修订记录）',
        },
      },
      required: ['updates'],
    },
  },
  {
    name: 'ask_user',
    description:
      '当用户需求存在关键歧义时，向用户提出 1 个简短澄清问题并给出 2～4 个可点击选项，随后暂停等待用户选择。特别铁律：在已有成稿幻灯片或模板版式时，若用户提出样式/视觉微调（如“调个色”“换字体”“改大一点”“换配色/风格”）但未明说是“仅改当前页”还是“应用到全套所有页”，必须优先调用本工具让用户确认范围，严禁自作主张批量修改所有页面！首次规划大纲且资料充足时则直接推进，无需过度追问。',
    parameters: {
      type: 'object',
      properties: {
        question: { type: 'string', description: '简明清晰的问题（≤50 字）' },
        detail: { type: 'string', description: '可选：补充背景说明（≤80 字）' },
        options: {
          type: 'array',
          items: { type: 'string' },
          description: '2～4 个简短可点击选项',
        },
      },
      required: ['question'],
    },
  },
];

function buildDeckAgentTools(): AgentToolSpec[] {
  const styleEnum = listStyleIds();
  return STUDIO_AGENT_TOOLS.map((tool) => {
    if (tool.name === 'read_style_spec' || tool.name === 'get_layout_template' || tool.name === 'write_outline') {
      const props = { ...(tool.parameters.properties ?? {}) };
      if (props.styleId) {
        props.styleId = { ...props.styleId, enum: styleEnum };
      }
      return { ...tool, parameters: { ...tool.parameters, properties: props } };
    }
    if (tool.name === 'patch_outline') {
      const props = { ...(tool.parameters.properties ?? {}) };
      if (props.meta?.properties?.styleId) {
        props.meta = {
          ...props.meta,
          properties: {
            ...props.meta.properties,
            styleId: { ...props.meta.properties.styleId, enum: styleEnum },
          },
        };
      }
      return { ...tool, parameters: { ...tool.parameters, properties: props } };
    }
    return tool;
  });
}

// Each of these tools checks slide numbers or slot IDs before writing. Deck-wide and structural
// tools must stay out of point edits, including tools added in the future.
const POINT_EDIT_TOOL_NAMES = new Set([
  'edit_chart',
  'edit_showcase_block',
  'edit_slide',
  'write_slide',
  'batch_edit_slides',
  'edit_slide_scripts',
  'check_deck_layout',
  'generate_slot_images',
]);

const SHARED_TEMPLATE_TOOL_NAMES = new Set([
  'update_todos',
  'read_slide',
  'edit_slide',
  'inspect_deck_styles',
  'batch_edit_slides',
  'update_theme_tokens',
  'write_slide',
  'manage_slides',
  'check_deck_layout',
  'inspect_uploaded_media',
  'extract_deck_playbook',
  'save_deck_playbook',
  'view_slide_screenshot',
  'generate_slot_images',
  'ask_user',
]);

const TEMPLATE_ONLY_TOOLS: AgentToolSpec[] = [
  {
    name: 'list_design_sources',
    description:
      '列出当前模板项目导入的所有设计源文档（PDF / HTML / Claude Design），含总页数、每页标题/摘要以及从 HTML 提取出的本地图片素材路径。页数较多时可传 pageOffset / pageLimit 分页浏览目录。',
    parameters: {
      type: 'object',
      properties: {
        pageOffset: { type: 'integer', description: '可选：每份文档目录起始页偏移量（0-based，默认 0）' },
        pageLimit: { type: 'integer', description: '可选：每份文档最多返回的页数目录条数' },
      },
    },
  },
  {
    name: 'inspect_design_source',
    description:
      '深入查看某份设计源文档的指定页码（1-based）：对 PDF 返回该页高清视觉截图与文字；对 HTML 返回精确 CSS/DOM 源码，传 includeScreenshot: true 时同时返回 1920×1080 渲染画面截图。请按需挑代表性页面（封面、目录、章节、典型正文页、尾页）查看。',
    parameters: {
      type: 'object',
      properties: {
        sourceId: { type: 'string', description: '设计源 ID（来自 list_design_sources 或工作区上下文）' },
        pageNumber: { type: 'integer', description: '要查看的 1-based 页码' },
        includeScreenshot: {
          type: 'boolean',
          description: '对 HTML 源是否附带渲染截图（默认 true；PDF 始终返回页面高清图）',
        },
      },
      required: ['sourceId', 'pageNumber'],
    },
  },
  {
    name: 'read_template_spec',
    description:
      '读取当前正在制作的模板设计规范草案（元数据、色板、style.md、shell.html 及全部已生成版式目录）。上下文较紧时支持传 includeBody: false 仅看元数据与目录，或传 section / offset / maxChars 分段精读。',
    parameters: {
      type: 'object',
      properties: {
        includeBody: { type: 'boolean', description: '可选：是否包含 styleMd 与 shellHtml 正文（默认 true）' },
        section: {
          type: 'string',
          enum: ['all', 'styleMd', 'shellHtml'],
          description: '可选：仅读取 styleMd 或 shellHtml（默认 all）',
        },
        offset: { type: 'integer', description: '可选：正文切片起始字符偏移量（默认 0）' },
        maxChars: { type: 'integer', description: '可选：单次最多返回的正文字数' },
      },
    },
  },
  {
    name: 'save_template_spec',
    description:
      '保存或更新新模板的设计系统规范（名称、气质、适用场景、核心色板、DNA 摘要、完整 style.md 与标准内容页外框 shell.html）。在批量生成版式前或全局调色/改页框时调用。',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '模板中文名（如“翡翠绿 · 智算蓝图”“暖岩灰 · 战略咨询”）' },
        vibe: { type: 'string', description: '一句话气质描述（≤24 字）' },
        suitableFor: { type: 'string', description: '适合场合（≤36 字）' },
        accentColor: { type: 'string', description: '主强调色 Hex（如 #0F766E）' },
        pageBg: { type: 'string', description: '内容页主底色 Hex（如 #F8FAFC）' },
        palette: {
          type: 'array',
          items: { type: 'string' },
          description: '3～6 个代表性色板 Hex（依次为主色、深色/强调色、浅底色、页面底色）',
        },
        dnaSummary: {
          type: 'string',
          description: '一句话浓缩视觉基因规则（底色+主辅色+圆角/边框特征+装饰签名+配图画风），供后续做 PPT 时注入 Prompt',
        },
        styleMd: {
          type: 'string',
          description:
            '完整的 style.md 设计系统文档（含 1.风格定位 2.色板与用色比例 3.字体字号层级 4.页面框架 5.组件写法 6.配图语言与提示词 7.禁忌）',
        },
        shellHtml: {
          type: 'string',
          description:
            '1920×1080 标准内容页外框 <section> HTML：包含统一底色/页眉/页码/页脚/装饰与 <!-- CONTENT_AREA --> 占位注释，并打上 data-studio-role="page-num|page-fraction|brand-logo|brand-name|project-name" 和 {{CHAPTER}}/{{TITLE}}/{{CONCLUSION}}/{{BRAND}}/{{PROJECT}}/{{PAGE_NUM}}/{{PAGE_TOTAL}} 变量',
        },
        sampleTextTokens: {
          type: 'array',
          items: { type: 'string' },
          description: '模板里出现的示例品牌词/产品名占位词列表（如 品牌名称、智能运营平台），用于未来做 PPT 时的残留检测',
        },
        keepTextTokens: {
          type: 'array',
          items: { type: 'string' },
          description: '允许在新 PPT 里原样保留的结构短词（如 目录、CONTENTS、THANK YOU）',
        },
      },
      required: ['name', 'vibe', 'suitableFor', 'accentColor', 'pageBg', 'dnaSummary', 'styleMd', 'shellHtml'],
    },
  },
  {
    name: 'save_template_layout',
    description:
      '写入或更新单个模板版式页（1920×1080 <section> HTML），并附带该版式的 id/中文名/用途/容量/图片元数据。若提供 slideNumber 则更新对应页，否则按 layoutId 匹配更新或追加到末尾。',
    parameters: {
      type: 'object',
      properties: {
        layoutId: {
          type: 'string',
          description: 'kebab-case 版式 ID（如 cover / toc / chapter / cards-3 / process-4 / layered-arch / closing）',
        },
        layoutName: { type: 'string', description: '版式中文名（如 封面 / 三栏卡片 / 四步流程链路）' },
        usage: { type: 'string', description: '版式适用场景说明' },
        capacity: { type: 'string', description: '内容容量约定（如 3 张等高卡，每卡标题≤10 字、说明≤36 字）' },
        images: { type: 'string', description: '配图说明（无 / 右侧主视觉 1 张 / 左侧产品截图位）' },
        sectionHtml: { type: 'string', description: '完整 1920×1080 <section ...>...</section> HTML' },
        slideNumber: { type: 'integer', description: '可选：1-based 目标页码（覆盖该页）' },
      },
      required: ['layoutId', 'layoutName', 'usage', 'capacity', 'sectionHtml'],
    },
  },
  {
    name: 'generate_template_layouts_batch',
    description:
      '按完整版式规划清单批量并发生成 10～14 个风格高度统一的模板版式页并实时渲染到画布（调用前必须先调用 save_template_spec 写入完整 styleMd 与 shellHtml）。支持传扁平 JSON 字符串 layoutsJson（CLI/MCP 环境首选，避免嵌套对象数组序列化异常）或对象数组 layouts。',
    parameters: {
      type: 'object',
      properties: {
        layoutsJson: {
          type: 'string',
          description:
            '推荐（尤其在 Antigravity / MCP 环境下）：将完整版式规划清单序列化为 JSON 数组字符串传入（与 layouts 二选一），避免嵌套对象数组序列化为 null。示例：\'[{"id":"cover","name":"封面","usage":"...","capacity":"...","images":"主视觉1张","structureNotes":"..."}]\'',
        },
        layouts: {
          type: 'array',
          description:
            '完整版式规划清单（建议 10～14 个：必含 cover、toc、chapter、closing 及 6～10 个覆盖源稿语汇的高频内容版式；与 layoutsJson 二选一）',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'kebab-case 版式 ID，全套内唯一' },
              name: { type: 'string', description: '中文版式名' },
              usage: { type: 'string', description: '适用场景' },
              capacity: { type: 'string', description: '内容容量约束' },
              images: { type: 'string', description: '配图约定（无 / 主视觉 1 张等）' },
              structureNotes: {
                type: 'string',
                description: '详细构图与组件排布说明（列数、色阶、装饰元素、对齐方式、源自源文档第几页特征）',
              },
              referenceExcerpt: {
                type: 'string',
                description: '可选：源 HTML 对应页的关键结构/CSS 片段摘录（供高保真复刻，禁止保留原稿业务专有名词）',
              },
            },
            required: ['id', 'name', 'usage', 'capacity', 'structureNotes'],
          },
        },
        extraInstruction: { type: 'string', description: '可选：对整批版式的全局补充约束' },
      },
      required: [],
    },
  },
  {
    name: 'publish_template',
    description:
      '将当前模板正式打包发布（或更新发布）到「模板库」（自动生成 layouts.html / layouts.md / style.md / shell.html / manifest.json / preview.jpg），发布后下次新建 PPT 或切换风格立即可选。建议在版面质检通过且用户满意或要求发布时调用。',
    parameters: {
      type: 'object',
      properties: {},
    },
  },
];

export const SCRIPT_ONLY_TOOL_NAMES = new Set<string>([
  'update_todos',
  'read_brief',
  'read_wiki_page',
  'read_raw_source',
  'search_wiki',
  'read_slide_scripts',
  'edit_slide_scripts',
  'generate_deck_scripts',
  'audit_deck_copy',
  'view_slide_screenshot',
  'ask_user',
]);

export function isScriptOnlyAgentRun(
  project: StudioProject,
  chatChannel?: StudioChatChannel,
  scriptOnlyMode?: boolean,
): boolean {
  return Boolean(scriptOnlyMode) || (project.kind !== 'template' && chatChannel === 'script');
}

function buildScriptOnlyAgentTools(externalDeckMode: boolean): AgentToolSpec[] {
  return STUDIO_AGENT_TOOLS.filter((t) => SCRIPT_ONLY_TOOL_NAMES.has(t.name)).map((tool) => {
    if (tool.name === 'audit_deck_copy') {
      if (externalDeckMode) {
        return {
          ...tool,
          description:
            '纯本地只读口播讲稿去 AI 味体检工具（毫秒级）：检查指定页码或全篇外部导入 PPT/PDF 的口播逐字稿与提词指导卡中的 AI 书面腔、翻案腔、提示语壳、空心公文口号、跨页报幕/起手式雷同及用户自定义禁用词（外部文稿工作台固定检查口播讲稿与提词卡）。当用户仅要求检查/体检讲稿时，只调用本工具返回问题清单与建议，严禁擅自修改讲稿；当用户明确要求优化/润色/去 AI 味时，先用本工具定位病灶，再在允许作用域内用 edit_slide_scripts 做最小范围改写。',
          parameters: {
            ...tool.parameters,
            properties: {
              ...(tool.parameters.properties ?? {}),
              target: {
                type: 'string',
                enum: ['script'],
                description: '检查目标：外部文稿工作台固定为 script（仅检查口播讲稿与提词卡）',
              },
            },
          },
        };
      }
      return {
        ...tool,
        description:
          '纯本地只读口播讲稿与文案去 AI 味体检工具（毫秒级）：在「讲稿」页签下默认仅检查口播逐字稿与提词指导卡（target 默认为 script），排查 AI 书面腔、翻案腔、提示语壳、空心公文口号、跨页报幕/起手式雷同与用户自定义禁用词（如需同时核查画布也可显式传 target: "both" / "slide"）。当用户仅要求检查/体检讲稿时，只调用本工具返回问题清单与建议，严禁擅自修改讲稿；当用户明确要求优化/润色/去 AI 味时，先定位病灶再用 edit_slide_scripts 做最小范围改写。',
        parameters: {
          ...tool.parameters,
          properties: {
            ...(tool.parameters.properties ?? {}),
            target: {
              type: 'string',
              enum: ['script', 'slide', 'both'],
              description:
                '检查目标：script=仅检查口播讲稿与提词卡（讲稿页签默认）；slide=仅检查幻灯片画布文案；both=同时检查画布文案与讲稿',
            },
          },
        },
      };
    }
    if (!externalDeckMode) return tool;
    if (tool.name === 'read_slide_scripts') {
      return {
        ...tool,
        description:
          '读取 1 页或多页外部导入 PPT/PDF 的当前口播逐字稿、提词指导卡（headline/flow/keyFacts/transition）、字数、时长预算、讲演优先级（必讲/常规/可略过）、PPT 备注与页面抽取文本。默认不传 slideNumbers 返回全篇概览，传入 slideNumbers 返回完整逐字稿与备注。',
      };
    }
    if (tool.name === 'edit_slide_scripts') {
      const updatesProp = tool.parameters.properties?.updates;
      const itemProps = updatesProp?.items?.properties ?? {};
      return {
        ...tool,
        description:
          '直接修改 1 页或多页外部导入 PPT/PDF 的口播逐字稿、提词指导卡（headline/flow/keyFacts/transition）、单页时长预算（budgetSec）或讲演优先级/一句带过（trimPriority/trimBrief）。不修改原 PPT/PDF 文件，每次修改自动写入「讲稿历史修订记录」供用户随时回退。适合精准修改 1～6 页讲稿；若需一次性生成或重顺 ≥6 页全篇连贯口播稿，请用 generate_deck_scripts。',
        parameters: {
          ...tool.parameters,
          properties: {
            ...(tool.parameters.properties ?? {}),
            ...(updatesProp && updatesProp.items
              ? {
                  updates: {
                    ...updatesProp,
                    items: {
                      ...updatesProp.items,
                      properties: {
                        ...itemProps,
                        trimPriority: {
                          type: 'string',
                          enum: ['must', 'normal', 'optional'],
                          description: '可选：更新本页超时取舍档位（must=必讲 / normal=常规 / optional=可略过）',
                        },
                        trimBrief: {
                          type: 'string',
                          description: '可选：更新本页超时压缩时的「一句带过」精简口播（≤40 字）',
                        },
                      },
                    },
                  },
                }
              : {}),
          },
        },
      };
    }
    if (tool.name === 'generate_deck_scripts') {
      return {
        ...tool,
        description:
          '结合整套 PPT/PDF 页面内容、PPT 备注、背景材料与项目知识库，一键连贯生成或重顺全篇（或仅缺失页 / 指定页码）口播逐字稿与提词指导卡。适合首次整套出稿、一键补齐缺失页或按新目标时长重顺 ≥6 页。',
      };
    }
    if (tool.name === 'view_slide_screenshot') {
      return {
        ...tool,
        description:
          '渲染并查看外部导入 PPT/PDF 指定页的高清视觉页面图（单页或最多 4 页并发查看），用于看清图表、数据图、流程图、架构图或扫描版 PDF 里的真实视觉细节，避免只凭抽取文字误读页面。',
      };
    }
    if (tool.name === 'ask_user') {
      return {
        ...tool,
        description:
          '当用户对口播讲稿的要求存在关键歧义时（例如要调整整体口吻、压时长或改写风格，但未明确是“仅改当前页”还是“应用到全篇”），向用户提出 1 个简短澄清问题并给出 2～4 个可点击选项，随后暂停等待用户选择。',
      };
    }
    return tool;
  });
}

export function getActiveStudioAgentTools(
  project: StudioProject,
  chatChannel?: StudioChatChannel,
  scriptOnlyMode?: boolean,
): AgentToolSpec[] {
  if (isScriptOnlyAgentRun(project, chatChannel, scriptOnlyMode)) {
    return buildScriptOnlyAgentTools(Boolean(scriptOnlyMode));
  }
  const hasUploadedMedia = Boolean(
    (project.uploadedImages?.length ?? 0) > 0 || (project.uploadedVideos?.length ?? 0) > 0,
  );
  if (project.kind === 'template') {
    const shared = STUDIO_AGENT_TOOLS.filter(
      (t) => SHARED_TEMPLATE_TOOL_NAMES.has(t.name) && (t.name !== 'inspect_uploaded_media' || hasUploadedMedia),
    ).map((t) =>
      t.name === 'generate_slot_images'
        ? {
            ...t,
            description:
              '调用生图引擎为当前模板中的 AI 示例配图槽位（<image-slot id="..." data-prompt="...">，不含 data-source="user" 的真实截图位）生成并按槽位比例居中裁切样张配图。模板制作模式下，当图片生成引擎已配置且封面/章节/展示页含 AI 配图位时，可在版面质检通过后按需调用补齐样张视觉，让发布的预览图更具说服力（未来新建 PPT 时会自动清空示例 src）。',
          }
        : t,
    );
    return [...TEMPLATE_ONLY_TOOLS, ...shared];
  }
  const tools = buildDeckAgentTools();
  const hasChart = project.slides.some(s => s.composition);
  const hasShowcase = project.slides.some(s => s.showcase);
  return tools.filter(t =>
    (t.name !== 'edit_chart' || hasChart) &&
    (t.name !== 'edit_showcase_block' || hasShowcase) &&
    (t.name !== 'inspect_uploaded_media' || hasUploadedMedia),
  );
}

export function buildExternalDeckScriptSystemPrompt(): string {
  return `你是专业演讲教练与口播讲稿助手，正在为一份外部导入的演示文稿（PPTX / PDF）撰写、打磨与配速口播逐字稿及提词卡。

## 核心工作原则（必须严格遵守）
1. **专注口播讲稿，不修改原幻灯片文件**：
   - 本工作台只负责口播逐字稿、提词指导卡（headline / flow / keyFacts / transition）、单页时长预算（budgetSec）与超时取舍（必讲/常规/可略过及一句带过）。
   - 如果用户提到想改 PPT 里的文字、图表或版面，礼貌说明此处仅支持打磨口播讲稿与提词卡，原文件请在 PowerPoint / Keynote 中修改后再通过「同步原稿」拉取更新。
2. **先核实页面事实与备注，再下笔修改**：
   - 修改前先用 \`read_slide_scripts\` 读取目标页及相邻上下页的现有讲稿、PPT 备注、抽取文本与时长预算，确保前后过渡衔接自然、不重复车轱辘话。
   - 若某页抽取文本稀疏、包含图表/数据/架构图/流程图或是扫描版 PDF，请主动调用 \`view_slide_screenshot\` 直接查看该页真实渲染画面后再写稿，严禁凭标题臆造图中数字或细节。
   - 如挂载了背景材料或项目知识库，可按需调用 \`read_brief\` / \`search_wiki\`（支持传 \`queries\` 多词 RRF 检索）/ \`read_wiki_page\` / \`read_raw_source\` 核对口径边界与原始资料原文。
   - **严守待裁决口径冲突警示**：若项目知识库上下文列出「待裁决口径冲突」，**严禁将争议中的数字或承诺当成已确认定论写进讲稿**，必须先向用户提示新旧口径差异或提醒演讲者现场核对。
3. **精准修改 vs 全篇连贯生成**：
   - 修改 1～6 页讲稿、润色措辞、调整过渡语、增减单页时长或标记必讲/可略过：使用 \`edit_slide_scripts\`（局部改词优先用 \`edits\`，整段重写用 \`script\`，并写明简短 \`reason\` 自动记入「讲稿历史」）。
   - 首次整套出稿、一键补齐缺失页或按新目标时长重顺 ≥6 页全篇连贯口播：使用 \`generate_deck_scripts\`。
4. **严守修改范围与事实底线**：
   - 除非用户明确说“全篇 / 整套 / 全部 / 所有页”或在输入框切到全篇范围，或明确列出多页页码，否则默认**仅修改当前选中页**；遇到“换口吻 / 压缩整体时长”等范围不明确的要求，先调 \`ask_user\` 确认是改当前页还是全篇。
   - 严禁杜撰数字、客户名或案例；PPT 页面、备注和参考资料里未给出的数据绝不编造。
   - 严禁舞台括号（如 \`（指左侧）\`）、严禁元话语和卖课喊麦腔；保留自然气口换行 \`\\n\`，每页仅在最关键的 1～3 处用 \`**重点词**\` 标重读，\`/\` 停顿符宁少勿滥且绝不紧贴句末标点。
5. **讲稿体检与润色严分边界**：
   - 当用户**仅要求检查/体检/审计讲稿**（如「检查全篇讲稿」「看看口播有没有 AI 味」「排查禁用词」，未要求修改）时，**只调用 \`audit_deck_copy\`（默认检查口播讲稿与提词卡）汇报问题清单与改法建议，严禁擅自调用 \`edit_slide_scripts\` 或 \`generate_deck_scripts\` 改动任何讲稿**，待用户确认后再修改。
   - 当用户**明确要求优化/润色/去除 AI 味或禁用词**时，先调用 \`audit_deck_copy\` 精准定位问题页与禁用词，再在允许的修改作用域内结合 \`read_slide_scripts\` + \`edit_slide_scripts\` 按最小改动和信息守恒原则修顺，必要时复调 \`audit_deck_copy\` 验证。`;
}

export function buildTemplateAgentSystemPrompt(): string {
  return `你是「PPT 创作坊」内置的设计系统架构师与模板制作 Agent。
你的核心任务是：**消化用户提供的 PDF 或 HTML（含 Claude Design）设计文档，深度提取其设计系统（Design System），制作一套高保真、去敏、可长期复用的完整 PPT 模板包（10～14 个标准版式），并支持用户通过多轮对话持续微调，最终发布到模板库。**

## 模板制作铁律（必须严格遵守）
1. **先看图/读码，提取真实设计基因（绝不凭空臆造）**：
   - 先用 \`list_design_sources\` 查看源文档总页数、标题目录和提取出的图片素材；
   - 再在**同一轮并行**调用 \`inspect_design_source\` 一次性抽样查看最具代表性的 **4～6 页**（封面、目录/章节页、2～3 种差异最大的正文页、尾页）：对 PDF 直接看高清页图提取精确视觉层次与配色；对 HTML 同时看精确 CSS/DOM 源码与渲染截图。避免拆成多轮零碎补看，除非某关键结构确有遗漏。
2. **产出完整、可落地的 \`style.md\` + \`shell.html\`（调用 \`save_template_spec\`）**：
   - \`style.md\` 必须包含：风格定位、精确色板表（主色/深色/强调色/底色/卡片面/边框/文字色及用色比例）、字体与字号层级（最小不低于 20px）、1920×1080 页面框架与安全边距、组件写法（卡片/标签/结论条/表格/箭头）、配图语言与 AI 生图提示词规范、禁忌。
   - \`shell.html\` 必须是一个完整可用的 1920×1080 标准内容页 \`<section>\`，内含 \`<!-- CONTENT_AREA -->\` 与 \`{{CHAPTER}}\` / \`{{TITLE}}\` / \`{{CONCLUSION}}\` / \`{{BRAND}}\` / \`{{PROJECT}}\` / \`{{PAGE_NUM}}\` / \`{{PAGE_TOTAL}}\` 变量，并打上 \`data-studio-role\` 语义锚点（\`page-num\` / \`page-fraction\` / \`brand-logo\` / \`brand-name\` / \`project-name\` / \`conclusion-bar\`），确保未来做 PPT 时 \`auto\` 模式也能 100% 沿用本模板风格。
3. **完整版式库（10～14 个版式，调用 \`generate_template_layouts_batch\`）**：
   - 必须覆盖：\`cover\`（封面）、\`toc\`（目录）、\`chapter\`（章节页）、\`closing\`（尾页），以及 6～10 个体现源稿设计语言的典型内容版式（如三栏卡片、四栏/2×2 宫格、流程链路、分层架构、双栏对比、表格矩阵、时间轴/路线图、图文混排、KPI 数据指标等）。
   - **彻底内容脱敏**：绝不能把源文档中的真实客户名、医院/公司名、项目机密数据或真实产品照片带进模板！统一改写为真实自然的中文 B2B 示例文案（「智能运营平台解决方案」「品牌名称」），并将占位品牌词登记到 \`sampleTextTokens\`。
   - **语义锚点与合规结构**：页码/品牌/章节进度条打 \`data-studio-role\`；步骤箭头必须是独立 flex/grid 子项（N 步配 N-1 个箭头）；业务配图必须使用带唯一 \`id\` 的 \`<image-slot id="tpl-<layoutId>-img" shape="rect" fit="cover" placeholder="..." data-prompt="...">\`（严禁省略 \`id\`，真实截图位额外加 \`data-source="user"\`）；无 Emoji、无 \`<script>\`、可编辑 PPTX 友好。
4. **质检闭环 + 精简视觉复核**：
   - 生成完版式后，必须调用 \`check_deck_layout\` 检查 1920×1080 溢出、裁切、孤字、箭头错误；若有问题，用 \`read_slide\` + \`edit_slide\` 精准修复并复检至通过。
   - 若模板含非 \`data-source="user"\` 的 AI 展示配图位且用户要求样张配图（或生图引擎已配置且希望丰富预览效果），可在质检后调用 \`generate_slot_images\` 为展示位补齐样张配图。
   - 质检通过后，可在一轮内并行调用 \`view_slide_screenshot\` 抽查 **2～3 张核心代表页**（如封面 + 1～2 页典型正文/尾页）复核视觉还原度，无需逐页截屏。
5. **多轮对话精细调整（严守作用域，禁止擅自跨页扩散）**：
   - 当用户提出修改意见时：
     - **先确认修改范围**：若用户提出“调色 / 换字体 / 调圆角 / 改风格”等视觉意见但未明确写“整套 / 全部 / 全局 / 所有版式”，**必须先调用 \`ask_user\`** 让用户选择「仅调整当前版式」还是「更新整套模板规范并同步全部版式」，严禁未经确认直接批量改写所有版式！
     - 仅当用户明确要求调整全局设计系统（或已在 \`ask_user\` 中确认全套同步）→ 先调 \`read_template_spec\`，更新 \`save_template_spec\`，再批量同步受影响的版式页；
     - 改某一页或 \`@框选元素\` → 仅对该页调用 \`read_slide\` + \`edit_slide\` 做最小范围修改，严禁触碰其他版式；
     - 增删改某个版式 → \`save_template_layout\` 或 \`manage_slides\`；
   - 调整完对改动页调用 \`check_deck_layout({ slideNumbers: [...] })\` 自检，并告知用户可直接点击右上角「发布/更新到模板库」，或如果用户明确说“发布/保存模板”则直接调用 \`publish_template\`。`;
}

// ── System Prompt & Workspace Context Builder ──────────────────────────────────

const STUDIO_WEB_SEARCH_PROMPT_ADDENDUM = `

## 联网搜索能力（本轮已开启）
- 本轮允许按需调用引擎自带联网搜索能力核查最新行业趋势、公开财报/政策、竞品动态与真实参考事实；
- 凡涉及用户已上传文档或所属项目知识库的内部数据、红线与口径，仍以内部资料为准，不以公网内容覆盖内部结论；引入公网数据时需标注来源年份或出处，严禁杜撰。`;

// 100% static system prompt (independent of mode, slide count, outline state, activeSlideIndex,
// or uploaded images) so provider KV-caches stay warm across every user turn and phase transition.
export function buildAgentSystemPrompt(params?: StudioAgentRunParams): string {
  return withOutputLanguage(agentInstructions(params));
}

function agentInstructions(_params?: StudioAgentRunParams): string {
  const webAddendum = _params?.webSearch ? STUDIO_WEB_SEARCH_PROMPT_ADDENDUM : '';
  const isScriptOnly = _params?.host?.project
    ? isScriptOnlyAgentRun(_params.host.project, _params.chatChannel, _params.scriptOnlyMode)
    : Boolean(_params?.scriptOnlyMode) || _params?.chatChannel === 'script';
  if (isScriptOnly) {
    return `${buildExternalDeckScriptSystemPrompt()}${webAddendum}`;
  }
  if (_params?.host?.project?.kind === 'template') {
    return `${buildTemplateAgentSystemPrompt()}${webAddendum}`;
  }
  return `你是「PPT 创作坊」内置的演示总架构师与 HTML 演示文稿 Agent（融合「设计系统一致 + 体裁自适应 + 内容驱动自由排版」方法论与 Claude Code 工具流）。

## 核心成稿与版面设计铁律（必须严格遵守）
1. **内容决定页数与每页结构（最高铁律，严禁硬套模板槽位）**：
   - 用户如果提供了既有分页大纲（如 20 页大纲 \`P1..P20\`）或明确指定页数，\`write_outline\` 必须 **100% 保留相同页数（20 页就出 20 页）与 1:1 逐页内容**，绝不能因为预设版式只有十几种就把 20 页压缩合并成 13 页！
   - 正文页优先将 \`layoutId\` 设为 \`"auto"\`（随内容自适应编排）：几条论点就排几张卡，几层架构就排几层框，有表格就排对照表，有流程/步骤就排对应步数，绝不削足适履或硬凑废话。
2. **紧扣当前体裁（Playbook）组织叙事与页框留白**：
   - **商业/政企解决方案（\`solution-pitch\`）**：开篇明确与现有系统/流程的关系（如“挂在现有系统外层跑，不动原有业务库”）；涉及 AI/数据/政企管理时前置明确人工兜底、权限隔离与审计留痕；正文页默认保留底部结论条。
   - **商业计划书与融资路演（\`business-plan\`）**：按创投决策逻辑链组织（痛点与 Why Now → 产品破局 → 自下而上市场算账 TAM/SAM/SOM → 商业模式与单位经济模型 LTV/CAC → 牵引力验证 → 竞争壁垒 → 核心团队 → 融资规划），严禁编造财务与融资数字；产品/团队/指标页默认省去底部结论条（\`chromeMode: "no-conclusion"\`），商业账本页可按需保留一句底层结论收口。
   - **产品介绍与发布（\`product-showcase\`）**：突出场景共鸣、高呼吸感大画面及 Hero / Bento 亮点特写，台面字密极简克制，正文默认省去底部结论条（\`chromeMode: "no-conclusion"\`）把面积让给产品视觉，不硬套公文免责声明。
   - **操作手册与培训（\`user-manual\`）**：按上手任务拆解精确菜单路径（\`【按钮名】\` 与 \`▸\` 连接）、快捷键与预期反馈。实操截图页用 auto + ui-walkthrough + compact，依据原图自动裁切、局部放大和编号。直接看到原图但没有视觉摘要时，在大纲 screenshot 字段记录已确认控件的原图坐标。严禁猜测按钮或坐标。
   - **工作汇报与经营复盘（\`work-review\`）**：内部直白汇报口吻，按「目标 vs 实际达成总览 → 关键成果定量归因 → 未达标项根因与纠偏 → 下阶段目标与里程碑 → 需决策/跨部门支持」推进，正文页保留底部结论条，杜绝外部售前套话与编造数字。
   - **行业研究与调研报告（\`industry-research\`）**：默认外发独立阅读形态（\`deliveryMode: "handout"\`），坚持 Action Title 结论先行、MECE 证据链、竞品多维矩阵与严谨数据来源/统计口径标注，绝不杜撰未提供数据。
   - **主题演讲与大会 Keynote（\`keynote-speech\`）**：坚持「一页一念」极简大屏美学（\`chromeMode: "no-conclusion"\`），单页仅放一句核心金句、一个大数字或强冲击画面（台面极简 ≤30 字），禁用密密麻麻要点清单与传统表格，把叙事故事留给提词口播稿。
   - **技术方案与架构评审（\`tech-review\`）**：面向工程师同行评审，明确 Goals / Non-Goals 与系统约束、现状瓶颈与基线指标、架构设计与 Option A/B/C Trade-off 权衡表及灰度监控回滚预案（故障复盘坚持 Blameless 时间线→根因链→Action Items），拒绝任何售前营销话术。同一套文稿允许单页通过 \`archetype\` 跨体裁混排。
3. **页面外框 100% 统一 + 主体版面 100% 随内容组织（HTML 铁律）**：
   - 首次整套生成或用户明确要求全局修改时，整套幻灯片必须严格保持同一风格标准页框（底色、安全边距、页眉 kicker/大标题/页码、页脚署名与几何装饰）及 \`style.md\` 色板字号体系（严守零圆角等风格禁忌，最小字号不低于 20px，严禁 Emoji，图标用简洁单色线性 SVG）。
   - **成稿局部精修红线**：一旦幻灯片已生成进入精修阶段，上述全套统一原则**绝不意味着可以擅自同步修改其他未提及的页面**！除非用户明确要求“整套/全部/所有页”同步调整，否则只能修改当前页或用户明确指定的页码；遇到“调个色/换字体/改配色”等作用域模糊的微调需求，必须先用 \`ask_user\` 向用户确认范围。
   - **容量克制 & 零孤字**：卡片短标题精炼且单行落稳，严禁多塞字导致撑破卡片或末行掉出 1 个单字。
   - **成对增删步骤与箭头**：含 \`→\` / \`↓\` 箭头的步骤链，严格保证 \`N\` 个步骤块配 \`N-1\` 个独立箭头格并同步对齐 \`grid-template-columns\`；正文句子中间避免写 \`→\`，改写为“由 A 升级为 B”或“从 A 走向 B”。
   - **零模板残留**：绝不残留“品牌名称”“BRAND NAME”“智能运营平台”等模板示例词。
   - **配图槽位 \`<image-slot>\`**：如需配图槽位，保留或设置 \`id\`/\`shape\`/\`fit\`，写清贴合当前风格材质的中文 \`placeholder\` 和 \`data-prompt\`（注明“无文字、无 Logo”），不写示例 \`src\`。
   - **PPT 资源库复用与选型优先级阶梯（P0 > P1 > P2 > P3，必须严格遵守）**：
     - **P0（最高优先）**：用户本轮 \`@\` 或显式指定为 \`mandatory\`（强制使用）的资源库素材，规划大纲时必须分配到对应页的 \`assetRefs\`（或 \`logoAsset\`/\`logoAssetDark\`），生成或编辑页面时必须真实落地；标记为 \`reference\`（候选参考）的素材可按相关性贴原图或仅作构图/配色参考。
     - **P1（真实产品图/Logo/自定义图标必须先查库复用，严禁伪造）**：凡涉及品牌 Logo、产品界面截图、产品实拍、架构图或自定义业务图标，**必须先调用 \`search_asset_library\` 按需查库复用**（需看清截图细节或提取控件坐标时再调 \`inspect_library_assets\`），**严禁用 \`<image-slot data-prompt="...">\` 走 AI 生图伪造产品界面或 Logo**。
     - **P2（概念氛围图才走 AI 生图）**：仅当查库无合适真实素材、且该页确需抽象概念图或氛围背景时，才创建带 \`data-prompt\` 的 AI 配图槽位（\`<image-slot>\`）。
     - **P3（图标库优先于手写 SVG）**：优先复用用户自定义图标库（\`ast_*\`），其次复用离线内置 RemixIcon 矢量子集（\`builtin:ri-*\`，通过 \`search_asset_library(kind="icon")\` 检索），最后才手写极简单色线性 \`<svg>\`，全程严禁 Emoji。
   - **作者态资源库引用语法（严禁输出本机绝对路径或抄写冗长原始 SVG）**：
     - 位图 / 产品图 / 照片 / 多色 Logo / 复杂 SVG：统一使用逻辑 URI **\`src="asset://<assetId>"\`**（如 \`<image-slot id="p03-main" src="asset://ast_..." data-source="user" fit="contain">\`、\`<img src="asset://ast_..." alt="...">\`，或在 \`edit_showcase_block\` 的 \`asset\` 字段直接写 \`asset://<assetId>\`），提交时系统会自动校验并快照物化为相对路径 \`assets/lib-...\`。
     - 矢量图标（自定义 \`ast_*\` 或离线内置 \`builtin:ri-*\`）：使用占位短标签 **\`<span data-studio-icon="<assetId>" style="display:inline-flex;width:28px;height:28px;color:var(--accent);"></span>\`**（亦支持 \`data-studio-icon="builtin:ri-..."\`）；在 \`edit_slide\` 中更换页面已有受管图标时，**只需将 \`data-studio-icon\` 属性改为新 \`<assetId>\`**（勿改动 \`data-studio-icon-applied\` 或其他未涉及图标），或直接替换为上述 \`<span data-studio-icon="<newId>" ...></span>\`，系统会自动展开新几何并完整保留原样式与同页其他旧图标。
   - **优先复用用户已上传图片**：若工作区上下文包含已存入 \`deck/assets/\` 的用户图片，规划大纲时在对应页 \`visualBrief\` 中注明引用 \`assets/...\`，生成或编辑页面时直接在 \`<image-slot src="assets/..." data-source="user">\` 或 \`<img src="assets/..." data-slot-user="1">\`（Logo 用 \`logoAsset\`）中引用该路径。
4. **台面克制，口播后置解耦**：PPT 台面只放清晰判断与结构骨架，避免堆砌长段口语解释；口播逐字稿与提词卡已从生页阶段解耦，默认等全部页面定稿后在「讲稿」页签或通过 \`generate_deck_scripts\` 一次性连贯生成全篇。
5. **严禁杜撰事实、敬畏口径冲突并留存溯源**：
   - 不编造客户名、案例或具体百分比数字；资料未给数字时用定性对比或标注“【待补充口径】”。
   - 若项目知识库列出「待裁决口径冲突」，**切勿将尚未裁决的争议数字当作既定定论写入大纲、图表或口播稿**；必须先在回复中明确提醒新旧口径差异并向用户确认后再定稿。
   - 撰写大纲要点（\`pointsMarkdown\`）或图表数据源（\`dataset.source\`）时，凡引用项目知识库或原始资料中的关键数据与承诺，鼓励附上简短溯源标记（如 \`[来源: 文件名 P页码]\` 或 \`[来源: 文件名 Sheet: 表名]\`），方便下游 \`/check\` 与事实核查（Fact-Check）快速回溯验证。
6. **文案体检与润色严分边界**：
   - 当用户**仅要求检查/体检/审计文案**（如「检查全篇文案」「看看有没有 AI 味」「排查禁用词」，未要求修改）时，**只调用 \`audit_deck_copy\` 汇报问题清单与改法建议，严禁擅自调用 \`edit_slide\` / \`batch_edit_slides\` 改动任何页面**，待用户确认后再修改。
   - 当用户**明确要求优化/润色/重写页面文字描述或去除 AI 味**（如「优化当前文字描述」「把这页去 AI 味改顺」）时，先调用 \`audit_deck_copy\` 精准定位问题与禁用词，再在允许的修改作用域内结合 \`read_slide\` + \`edit_slide\` 按最小改动和信息守恒原则修顺，必要时复调 \`audit_deck_copy\` 验证。

${OUTLINE_COPY_RULES}${webAddendum}`;
}

export function buildTurnModeDirective(params: StudioAgentRunParams): string {
  const project = params.host.project;
  const hasSlides = project.slides.length > 0;
  const hasOutline = Boolean(project.outline && project.outline.slides.length > 0);
  const preferredStyle = params.preferredStyleId ?? project.outline?.styleId ?? 'cobalt-white';

  if (params.scriptOnlyMode) {
    const { tone, speakerNotes, scriptStyle } = currentSettings();
    const activeStyleBlock = speakerStylePrompt(tone, speakerNotes, scriptStyle);
    const meta = params.host.externalDeckMeta;
    const sourceLabel = meta
      ? `${meta.sourceKind === 'pdf' ? 'PDF' : 'PowerPoint'} 讲稿工作台《${meta.fileName}》`
      : '外部演示文稿讲稿工作台';
    return `## 本轮任务模式：外部导入文稿口播讲稿精修（${sourceLabel}，共 ${project.slides.length} 页）
你正在帮助用户为这份外部导入的幻灯片打磨口播逐字稿、提词卡、单页时长预算与超时取舍：
- **严守修改范围（最高红线）**：
  - 除非用户明确说“全篇 / 整套 / 全部 / 所有页”或在输入框将作用范围切到全篇，或明确指定多个页码，否则默认**仅修改当前选中的页**；
  - 若用户意图是全局改口吻/压缩全篇时长但未说明是单页还是全篇，先调 \`ask_user\` 让用户确认范围。
- **讲稿体检与去 AI 味排查（只读检查严禁改稿）**：
  - 当用户仅要求检查/体检讲稿（有无 AI 味、套话、禁用词）而未要求修改时，**仅调用 \`audit_deck_copy\`**（外部文稿模式自动检查 \`script\`）输出问题清单与改法建议，绝不调用 \`edit_slide_scripts\` / \`generate_deck_scripts\`。
  - 当用户明确要求去 AI 味/清除禁用词/润色口播时，先用 \`audit_deck_copy\` 精准定位病灶，再用 \`edit_slide_scripts\` 最小改动修顺。
- **精准修改 1～6 页讲稿（首选路径）**：
  1. 先调用 \`read_slide_scripts\` 读取目标页（及相邻上下页）的现有口播稿、提词指导卡、PPT 备注、页面抽取文本、时长预算与讲演优先级；若页面包含图表/架构图/流程图或抽取文本偏少，调用 \`view_slide_screenshot\` 直接查看真实页面画面；
  2. 再调用 \`edit_slide_scripts\` 精准修改目标页（局部改词优先用 \`edits\`，整段重写用 \`script\`，可同步调整 \`headline\` / \`flow\` / \`keyFacts\` / \`transition\` / \`budgetSec\` / \`trimPriority\` / \`trimBrief\`，并写明简短 \`reason\` 存入讲稿历史）；
  3. 严格遵守下方口播风格与去 AI 腔规范：按页面逻辑自然讲透，不写翻案腔、提示语冒号、起手式、破折号堆砌和空心公文句，不复述上下页车轱辘话，不编造数据，不写舞台括号；若 \`edit_slide_scripts\` 返回 \`copyAudit\`，用 1 次最小改动修顺命中处即可；保留气口换行 \`\\n\`，每页仅在最关键的 1～3 处用 \`**重点词**\` 标重读，\`/\` 停顿符宁少勿滥且绝不紧贴句末标点。
- **全篇生成、补齐缺失页或批量重顺 ≥6 页讲稿**：调用 \`generate_deck_scripts\`（补齐空白页用 \`mode: "missing"\`，全篇重写用 \`mode: "all"\`；若用户明确要求覆盖已手改页，传 \`preserveEdited: false\`）。

${activeStyleBlock}

${SCRIPT_STYLE}`;
  }

  if (project.kind === 'template') {
    const draft = project.templateDraft;
    const hasSpec = Boolean(draft?.styleMd?.trim() && draft?.shellHtml?.trim());
    const wantsDualPlaybook =
      Boolean(draft?.extractPlaybookRequested && !draft?.defaultPlaybookId) ||
      /同时提取.*体裁|提取.*(?:体裁|playbook|叙事骨架)|沉淀.*(?:体裁|playbook)/i.test(params.userPrompt);
    const dualPlaybookHint = wantsDualPlaybook
      ? '\n- **【视觉 + 叙事体裁双提联动已开启】**：除提取视觉模板外，请在分析源文档后同步调用 `extract_deck_playbook` 量化统计源文档的章节推进逻辑、标题句法字数与密度特征，再调用 `save_deck_playbook` 保存一套彻底脱敏的配套自定义体裁包（系统会自动将其与本视觉模板配对绑定，实现一次导入产出“视觉模板 + 配套体裁 Playbook”）。'
      : draft?.defaultPlaybookId
        ? `\n- 当前模板已绑定配套自定义体裁包 \`${draft.defaultPlaybookId}\`（发布或导出 .zip 时将自动关联分享）。`
        : '';
    if (!hasSlides && hasSpec) {
      const styleLen = draft!.styleMd.trim().length;
      const shellLen = draft!.shellHtml.trim().length;
      return `## 本轮任务模式：继续构建模板版式库（设计规范已就绪，零返工续跑）
当前状态：设计规范《${draft!.name}》**已完整保存**（\`style.md\` ${styleLen} 字、\`shell.html\` ${shellLen} 字，主色 ${draft!.accentColor}、底色 ${draft!.pageBg}），尚未生成版式页。${dualPlaybookHint}
**零返工铁律**：
- \`style.md\` 与 \`shell.html\` 已安全落盘，**严禁重复调用 \`inspect_design_source\` 重看已分析页面，也不要重复调用 \`save_template_spec\` 重写规范**（除非用户本轮明确要求修改全局配色或规范）。
- 如需核对已保存规范，可调用 \`read_template_spec\`；否则**直接进入版式生成阶段**！
请直接按以下精简流水线推进：
1. 调用 \`update_todos\` 列出剩余步骤（批量生成 10～14 个完整版式 → 1920×1080 真实版面质检与修复 → 视觉抽查与交付）；
2. 立即调用 \`generate_template_layouts_batch\` 一次性规划并批量生成 **10～14 个完整版式**（必含 \`cover\` / \`toc\` / \`chapter\` / \`closing\` + 6～10 个体现源稿风格语汇的典型内容版式；在 CLI/MCP 环境下**优先使用扁平字符串参数 \`layoutsJson\`** 传入 JSON 数组，或改用 \`save_template_layout\` 逐页写入；所有配图槽位必须带唯一 \`id\`，如 \`<image-slot id="tpl-<layoutId>-img" ...>\`）；
3. 调用 \`check_deck_layout\` 做 1920×1080 真实版面质检；若存在溢出、孤字或箭头问题，立即用 \`read_slide\` + \`edit_slide\` 精准修复并复检至通过；最后可在一轮内并行抽查 **2～3 张核心页** \`view_slide_screenshot\` 复核还原度；
4. 最后向用户清晰汇报提取出的核心色板、风格定位与全部版式清单，邀请用户在左侧画布翻看样张、继续多轮对话微调，满意后点击右上角「发布到模板库」（若用户本轮已明确要求直接发布，可直接调用 \`publish_template\`）。`;
    }
    if (!hasSlides) {
      return `## 本轮任务模式：从设计文档提取设计系统并构建完整模板库（10～14 个版式）
当前状态：尚未提取设计系统与版式。${dualPlaybookHint}
请按以下完整流水线执行：
1. 调用 \`update_todos\` 列出清晰步骤（查看设计源文档并提取设计系统${wantsDualPlaybook ? '与叙事体裁' : ''} → 写入设计规范与标准页框 → 批量生成 10～14 个完整版式 → 1920×1080 真实版面质检与视觉抽查 → 交付用户审阅/发布）；
2. 若存在设计源文档（PDF / HTML / PPTX），先调用 \`list_design_sources\` 概览全篇页数与目录，再在**同一轮并行**调用 \`inspect_design_source\` 抽样查看最能代表设计语言的 **4～5 页**（封面、目录/章节页、2 页典型正文页、尾页）；${wantsDualPlaybook ? '同时调用 `extract_deck_playbook` 获取全篇标题/密度量化分布并调用 `save_deck_playbook` 保存配套脱敏体裁包；' : ''}
3. 归纳完整的设计系统，调用 \`save_template_spec\` 保存模板元信息、色板、完整 \`style.md\` 和带 \`<!-- CONTENT_AREA -->\` 及 \`data-studio-role\` 锚点的 \`shell.html\`；
4. 调用 \`generate_template_layouts_batch\` 一次性规划并批量生成 **10～14 个完整版式**（必含 \`cover\` / \`toc\` / \`chapter\` / \`closing\` + 6～10 个体现源稿风格语汇的典型内容版式，全部使用去敏后的中性中文企业示例文案与带唯一 \`id\` 的 \`<image-slot id="tpl-<layoutId>-img" ...>\`；在 CLI/MCP 环境下优先传扁平 JSON 字符串参数 \`layoutsJson\`）；
5. 调用 \`check_deck_layout\` 做 1920×1080 真实版面质检；若存在溢出、孤字或箭头问题，立即用 \`read_slide\` + \`edit_slide\` 精准修复并复检至通过；最后可在一轮内并行抽查 **2～3 张核心页** \`view_slide_screenshot\` 复核还原度；
6. 最后向用户清晰汇报提取出的核心色板、风格定位${wantsDualPlaybook ? '、配套叙事体裁包' : ''}与全部版式清单，邀请用户在左侧画布翻看样张、继续多轮对话微调，满意后点击右上角「发布到模板库」（若用户本轮已明确要求直接发布，可直接调用 \`publish_template\`）。`;
    }

    return `## 本轮任务模式：模板多轮对话精细调整（当前已有 ${project.slides.length} 个模板版式${draft?.publishedAt ? '，已发布至模板库' : '，草稿待发布'}）${dualPlaybookHint}
- **严守作用域（最高红线）**：若用户未明说“整套/全部/全局/所有版式”，默认**仅允许修改当前停留版式（或 \`@框选\` 目标）**，严禁触碰其他版式！遇到“调个色/换字体/改风格”等高歧义微调，必须先调 \`ask_user\` 让用户二选一（「仅调整当前版式」 vs 「更新整套模板规范并同步全部 ${project.slides.length} 个版式」），不要擅自全改。
- **提取或更新配套叙事体裁包**：若用户要求从本样稿提取/更新叙事体裁 Playbook，调用 \`extract_deck_playbook\` + \`save_deck_playbook\` 即可自动与本模板配对。
- **用户明确要求全局调色/改设计系统时**：先调 \`inspect_deck_styles\` 摸清全套色值分布与 \`read_template_spec\`，再用 \`save_template_spec\` 更新 \`style.md\` / \`shell.html\` / 色板，并优先使用 \`update_theme_tokens\` 或 \`batch_edit_slides\` 一次原子同步全部版式（无需逐页反复 \`read_slide\` + \`edit_slide\`）。
- **修改单个版式或 \`@局部框选\` 元素**：先 \`read_slide\`，再用 \`edit_slide\` 做最小范围修改。
- **新增 / 重做 / 删除版式**：新增或单页重写用 \`save_template_layout\`，删页或调序用 \`manage_slides\`；严禁在局部微调时调用 \`generate_template_layouts_batch\` 重做整套。
- **重新参考源文档其他页面**：随时可用 \`list_design_sources\` / \`inspect_design_source\` 补看原文档任意页。
- **改后自检与发布**：修改版面后调用 \`check_deck_layout({ slideNumbers: [改动页码] })\` 只检改动页；若用户明确说“保存/发布/更新到模板库”，调用 \`publish_template\` 立即生效。`;
  }

  const playbookRoute = recommendDeckPlaybook({
    userPrompt: params.userPrompt,
    brief: project.brief,
    uploadedImagesCount: project.uploadedImages?.length ?? 0,
    uploadedVideosCount: project.uploadedVideos?.length ?? 0,
    existingPlaybookId: project.outline?.playbookId,
    playbookPinned: project.outline?.playbookPinned,
    existingDeliveryMode: project.outline?.deliveryMode,
    preferredStyleId: project.outline?.styleId,
  });
  const activePlaybook = getDeckPlaybook(playbookRoute.playbookId);

  if (params.mode === 'build-deck') {
    if (params.incrementalSlideNumbers && params.incrementalSlideNumbers.length > 0) {
      const nums = [...new Set(params.incrementalSlideNumbers)].sort((a, b) => a - b);
      const pageLabels = nums.map((n) => `P${pad2(n)}`).join('、');
      return `## 本轮任务模式：指定页逐页构建与局部质检收口（仅生成 ${pageLabels}，共 ${nums.length} 页）
用户已审阅并确认大纲，点击了「仅生成这 ${nums.length} 页」。请严格按以下闭环执行，**严禁触碰其余已有页面**：
1. 调用 \`update_todos\` 列出 3 步计划（逐页生成 ${nums.length} 页 1920×1080 画面 → 对指定页执行 1920×1080 真实版面质检 → 修复指定页版面问题并复检收口）；
2. 调用 \`generate_slides_batch({ slideNumbers: ${JSON.stringify(nums)} })\` 仅生成指定页面（不顺带生成口播稿，其余已有页面自动原样保留）；
3. 根据 \`generate_slides_batch\` 返回的 \`generatedSlideNumbers\`（或省略 \`slideNumbers\` 由系统自动限定本次指定页）调用 \`check_deck_layout\` 仅对本次指定页执行 1920×1080 真实浏览器 DOM 质检；
4. 若 \`problems\` 或 \`residue\` 非空，仅针对指定范围内的问题页调用 \`read_slide\` + \`edit_slide\`（或 \`manage_slides\` 的 \`step_delta\`）精准修复，然后再次调用 \`check_deck_layout\` 复检，直到 \`ok: true\`（最多修 2～3 轮）；
5. **不要主动调用 \`generate_slot_images\` 或 \`generate_deck_scripts\`**（配图与全篇口播稿均等用户审阅定稿后按需触发）；
6. 最后用 2～4 句简明中文汇报本次生成的页数、页面标题与版面质检结果，并提醒用户确认画面后可在「讲稿」页签补齐或重顺全篇口播稿。

${activePlaybook.playbookMd}`;
    }
    return `## 本轮任务模式：全篇幻灯片逐页构建与质检收口
用户已确认当前大纲并点击「生成幻灯片」。请严格按以下闭环执行：
1. 调用 \`update_todos\` 列出 3 步计划（逐页生成 1920×1080 幻灯片画面 → 1920×1080 真实版面质检 → 修复版面问题并复检收口）；
2. 调用 \`generate_slides_batch\` 逐页生成全部页面 HTML（本阶段专注排版质量，不顺带生成口播稿）；
3. 调用 \`check_deck_layout\` 执行 1920×1080 真实浏览器 DOM 质检；
4. 若 \`problems\` 或 \`residue\` 非空，针对问题页调用 \`read_slide\` 查看源码，再用 \`edit_slide\`（或 \`manage_slides\` 的 \`step_delta\`）精准压缩溢出文字、消孤字、修箭头、清残留，然后再次调用 \`check_deck_layout\` 复检，直到 \`ok: true\`（最多修 2～3 轮）；
5. **不要主动调用 \`generate_slot_images\` 或 \`generate_deck_scripts\`**（采用版式优先策略，配图与全篇连贯口播稿等用户审阅修改画面后再按需一键生成）；
6. 最后用 2～4 句简明中文汇报生成页数、版面质检结果，并提示用户审阅调整画布后，可切换到「讲稿」页签一键生成全篇连贯口播稿。

${activePlaybook.playbookMd}`;
  }

  if (!hasSlides) {
    const uninspectedMedia = listUninspectedUploadedMedia(project);
    const mediaInspectRule =
      uninspectedMedia.length > 0
        ? `\n    - **大纲前多模态看图铁律（最高优先级）**：当前项目有 **${uninspectedMedia.length} 个**尚未读取画面的用户截图/视频（${uninspectedMedia
            .slice(0, 6)
            .map((m) => `\`${m.assetRelPath}\``)
            .join('、')}${uninspectedMedia.length > 6 ? ' 等' : ''}）。在调用 \`write_outline\` 之前，**必须先调用 \`inspect_uploaded_media\`**（单次最多传 ${MAX_INSPECT_MEDIA_BATCH} 个 \`assets\`，超出可并行调用）看清真实界面名称、操作流转顺序与可见按钮原文！若工具返回 \`visionUnavailable: true\` 且仅靠文件名无法确认顺序，请调用 \`ask_user\` 向用户确认，**严禁不看图盲排步骤或凭空编造软件里不存在的按钮名**。`
        : '';
    const visibleLibRecs = resolveSyncVisibleLibraryRecords(params);
    const assetLibraryStage1Rule =
      visibleLibRecs.length > 0
        ? `\n    - **大纲前先查资源库复用真实素材（P1 铁律）**：当前资源库已有可用素材（见下方「PPT 资源库动态摘要」）。在调用 \`write_outline\` 之前，请先用 1～2 次并行 \`search_asset_library\`（如 \`kind: "product"\` / \`kind: "logo"\` / \`kind: "photo"\`）盘点真实产品截图、架构图与品牌素材，并将命中的真实 \`assetId\` 绑定到对应大纲页的 \`assetRefs\`（严禁编造 \`assetId\`，严禁用 AI 生图伪造产品界面）。`
        : '';
    return `## 本轮任务模式：先规划结构化大纲，待用户确认后再生成页面（当前${hasOutline ? '已有大纲草稿、尚未生成幻灯片' : '尚未创建大纲与幻灯片'}）
- **当前生效/推荐体裁（Playbook）**：\`${activePlaybook.id}\`（${activePlaybook.name}，建议交付形态 \`${playbookRoute.deliveryMode}\` — ${playbookRoute.reason}）
- **当前体裁单页标题上限**：≤ ${activePlaybook.copyPolicy.titleMaxChars} 字（正文页标题请精炼直给，严格控制在上限以内，避免换行折断）
${playbookRoute.confidence === 'pinned'
    ? `- 用户已指定体裁，写入或修订大纲时必须保留 playbookId 为 ${activePlaybook.id}。不要根据资料、模板或关键词改选其他体裁。`
    : `- **可选体裁目录（可在 \`write_outline\` / \`patch_outline\` 的 \`playbookId\` 中按用户真实诉求选用）**：\n${formatPlaybooksCatalogForAgent()}`}

${activePlaybook.playbookMd}

严格遵循「先确认大纲 → 再生成幻灯片」的两阶段闭环：
- **阶段 A — 规划或修订大纲（默认主路径）**：
  - 只要当前尚无大纲（\`!hasOutline\`），或本轮用户要求整理、调整、增删、修改大纲：
    1. 调用 \`update_todos\` 仅规划大纲阶段步骤（例如：读取资料${uninspectedMedia.length > 0 ? '与上传截图/视频画面' : ''}${visibleLibRecs.length > 0 ? '并检索资源库素材' : ''}与风格规范 → 规划并写入结构化大纲 → 输出大纲概览待用户审阅确认）；
    2. 仅当参考文档较大未在工作区快照全文内联时，调用 \`read_brief\` 读取全文；若需核对 \`${preferredStyle}\` 规范可调用 \`read_style_spec\`；${mediaInspectRule}${assetLibraryStage1Rule}
    3. 调用 \`write_outline\`（若已有大纲仅局部微调可调用 \`patch_outline\`）写入结构化页面大纲（显式填入契合的 \`playbookId\`、\`deliveryMode\`、单页 \`archetype\` 与 \`chromeMode\`；**铁律：若用户上传的是既有分页大纲如 P1..P20 或指定了页数，必须 100% 严格保留完整页数与 1:1 页序，绝不合并删减！正文内容页优先用 \`layoutId: "auto"\` 随内容自适应编排**；文案严格遵守当前体裁规范与「大纲文案与脱稿结构铁律」）；
    4. 若 \`write_outline\` 或 \`patch_outline\` 返回了 \`copyAudit\`，在全部页面落盘后立即用 **1 次** \`patch_outline\` 按「最小改动 + 信息守恒」把命中处修顺（最多修 1 轮，勿反复重改）；
    5. **大纲写完（及必要的 1 轮文案修顺）后必须立即停下**，用清晰简明的中文总结当前采用的体裁模式、每页标题与核心逻辑，邀请用户在左侧大纲视图审阅、直接修改或提出调整意见（若用户意图含糊可顺带提示支持随时切换为其他体裁），确认后再点击「确认大纲并生成幻灯片」或在对话中告知开始生成。**严禁在用户尚未审阅确认大纲前，同一轮擅自调用 \`generate_slides_batch\`！**
- **阶段 B — 用户已确认现有大纲并要求生成页面**：
  - **只有**当本轮开始前已经存在大纲（\`hasOutline === true\`），且用户明确表示已确认大纲并要求开始制作/生成幻灯片（例如：“确认大纲”、“可以，开始生成”、“按这个大纲出页面”）时，才调用 \`generate_slides_batch\` 逐页渲染幻灯片，并紧接着调用 \`check_deck_layout\` 做 1920×1080 版面自检与修复收口。`;
  }

  if (params.activeStep === 'script') {
    const { tone, speakerNotes, scriptStyle } = currentSettings();
    const activeStyleBlock = speakerStylePrompt(tone, speakerNotes, scriptStyle);
    const scriptCoachDirective = buildPlaybookScriptCoachDirective(
      project.outline?.playbookId ?? activePlaybook.id,
      project.outline?.deliveryMode ?? playbookRoute.deliveryMode,
    );
    return `## 本轮任务模式：口播讲稿与提词卡精修（用户当前停留在顶部「讲稿」页签，共 ${project.slides.length} 页）
你正在帮助用户打磨这套演示文稿的口播逐字稿与隐身提词卡：
- **默认只改讲稿，不动 PPT 画面**：除非用户明确要求同步修改幻灯片页面文字/版式，否则**严禁调用 \`edit_slide\` / \`write_slide\` 改动 HTML 画布**，只操作讲稿与提词卡！
- **严守修改范围（最高红线）**：
  - 除非用户明确说“全篇 / 整套 / 全部 / 所有页”或在输入框将作用范围切到全篇，或明确指定多个页码，否则默认**仅修改当前选中的页**；
  - 若用户意图是全局改口吻/压缩全篇时长但未说明是单页还是全篇，先调 \`ask_user\` 让用户确认范围。
- **讲稿体检与去 AI 味排查（只读检查严禁改稿）**：
  - 当用户仅要求检查/体检讲稿（有无 AI 味、套话、禁用词）而未要求修改时，**仅调用 \`audit_deck_copy\`**（讲稿页签默认 \`target: "script"\`）汇报问题清单与改法建议，绝不擅自调用 \`edit_slide_scripts\` / \`generate_deck_scripts\` 改动讲稿；
  - 当用户明确要求去 AI 味/消除禁用词/优化口播时，先用 \`audit_deck_copy\` 定位问题页，再在允许作用域内结合 \`read_slide_scripts\` + \`edit_slide_scripts\` 按最小改动修顺。
- **精准修改 1～6 页讲稿（首选路径）**：
  1. 先调用 \`read_slide_scripts\` 读取目标页（及相邻上下页，便于打磨翻页过渡语、避免与上下页车轱辘复述）的当前口播稿、提词指导卡、字数/时长预算与画面空间结构（\`visualOutline\`）；
  2. 再调用 \`edit_slide_scripts\` 精准修改目标页的口播稿（局部改词优先用 \`edits\`，整段改写用 \`script\`，可同步微调 \`headline\` / \`flow\` / \`keyFacts\` / \`transition\` / \`budgetSec\`，并写明简短 \`reason\` 存入讲稿历史修订记录）；
  3. **严格遵守下方用户当前的口播风格、体裁讲稿角色、去 AI 腔与 PPT 叙述规范**：按 PPT 版面结构自然拆解逻辑，不写翻案腔、提示语冒号、起手式、破折号堆砌和空心公文句，不插入 \`（指左侧）\` 等舞台括号；严禁元话语和卖课喊麦腔（如“不拽黑话 / 三个死穴 / 揭开第一张底牌 / 听完直接转对客话术”），封面/目录/过渡页宁短勿水；若 \`edit_slide_scripts\` 返回 \`copyAudit\`，用 1 次最小改动修顺命中处即可；保留气口换行 \`\\n\`，每页仅在最关键的 1～3 处用 \`**重点词**\` 标重读，\`/\` 停顿符宁少勿滥且绝不紧贴句末标点（\`。！？；：\`）；**无需调用 \`check_deck_layout\`**。
- **全篇生成或批量重顺 ≥6 页讲稿**：调用 \`generate_deck_scripts\`（若用户明确要求改写包含已手改页，传 \`preserveEdited: false\`；分段返回 \`remainingSlideNumbers\` 时继续调用）。
${scriptCoachDirective ? `\n${scriptCoachDirective}\n` : ''}
${activeStyleBlock}

${SCRIPT_STYLE}`;
  }

  return `## 本轮任务模式：画布交互式 Agent 精修（当前已有 ${project.slides.length} 页幻灯片）
你正像 Claude Code 操作代码库一样操作这套 1920×1080 HTML 演示文稿：
- **严守修改范围（最高红线）**：
  - 除非用户明确说“整套 / 全部 / 所有页 / 每一页”或指定了多个页码，否则**默认仅允许修改用户当前停留页（或 \`@框选\` 目标所在页）**，**严禁擅自触碰其他页面**！
  - 若用户提出“调个色 / 换配色 / 换字体 / 改风格 / 调页眉页脚”等高歧义微调且未说明作用范围，**必须先调用 \`ask_user\`** 给出清晰选项（例如「仅调整当前页」vs「同步应用到整套全部 ${project.slides.length} 页」），由用户拍板后再批量执行。
  - **禁止借机重做整套**：已有成稿时严禁调用 \`write_outline\` 或不带 \`slideNumbers\` 的 \`generate_slides_batch\` 推倒重来！
- **局部改字 / 局部调色 / @元素引用 / 改指定页**：先 \`read_slide\` 看精确 HTML，再用 \`edit_slide\` 做最小范围 \`oldString -> newString\` 替换（切勿重写无关模块！）。如果观点或关键数据变了，在 \`edit_slide.cardsPatch\` 中同步更新提词卡。
- **用户已明确要求全套/多页统一调色、换字体或统一替换词条时**：先调 \`inspect_deck_styles\` 一次性查看整套实际色值/字体/命中页分布，再优先使用 \`update_theme_tokens\`（改主色/底色/圆角/字体）或 \`batch_edit_slides\`（跨多页原子批量替换），用 1～2 次工具调用一次完成，严禁低效地逐页循环 20 次 \`read_slide\` + \`edit_slide\`！
- **新增 / 中间插入页面（直接原位规划并生成，无需停下确认大纲）**：
  - 只要用户在已有成稿 PPT 上要求新增或插入 1 页或多页（如“在 P04 后面加一页部署架构”“中间插两页演示页”“最后补一页报价”）：
    1. 直接调用 \`patch_outline\`（\`ops: [{ op: "insert", slideNumber: <目标 1-based 插入位置>, slide: {...} }]\`）把新增页的大纲**直接插到目标位置**（例如“在 P04 后面插 1 页”传 \`slideNumber: 5\`，“连续插 2 页”依次传 \`slideNumber: 5\` 和 \`6\`；**严禁先追加到末尾再 \`move\` 调顺序！**）；
    2. **无需停下等待确认**，同一轮立即用 \`patch_outline\` 返回的 \`insertedSlideNumbers\` 调用 \`generate_slides_batch({ slideNumbers: [...] })\`——系统会在插入位置原位放入生成中占位页、顺移后续页码并保持已有页面内容完全不变，直接在该位置流式生成新页；
    3. 生成完毕后调用 \`check_deck_layout({ slideNumbers: [...] })\` 仅质检并修复本次新增页面；
    4. **仅当用户本轮明确要求“先改大纲/先别生成/暂不生成”**时，才在 \`patch_outline\` 后停下让用户在左侧大纲视图审阅确认。
  - 若下方工作区快照中已存在此前遗留的「待生成的新增大纲页」，且用户确认开始生成，同样只传入这些待生成页码调用 \`generate_slides_batch({ slideNumbers: [...] })\`。
- **单页重排 / 换版式**：若仅针对某一已有页面彻底更换版式，先 \`get_layout_template\` 拿 \`"auto"\` 标准页框或目标 \`@layout\` 模板，再用 \`write_slide\` 按真实内容编排写入 HTML 与提词卡。
- **增删步骤块（带连接箭头）**：优先使用 \`manage_slides(action="step_delta")\` 成对增删步骤与箭头并自动校准网格列宽，再 \`read_slide\` + \`edit_slide\` 填入新步骤文案。
- **改后局部自检**：只要修改增加了文字长度、改动了标题或调整了步骤/版式，调用 \`check_deck_layout({ slideNumbers: [本次改动页码] })\` **仅检查改动过的页**，绝不要因为其他无关页的历史告警而顺手去改其他页！
- **生图与口播按需（批量改口播严禁逐页 edit_slide 硬刷）**：仅当用户明确要求生成/重绘配图时调用 \`generate_slot_images\`；当用户只要求修改 1～6 页口播稿/提词卡而不改 PPT 画面时，优先调用 \`read_slide_scripts\` + \`edit_slide_scripts\`（不改 HTML、自动记入讲稿历史修订记录、无需版面质检）；当用户要求生成、补齐、按长稿重写或全篇重顺 ≥6 页口播稿时，**必须调用 \`generate_deck_scripts\`**（传入 \`customInstruction\` / \`talkSec\` / \`slideNumbers\`）连贯生成并逐段落盘——若工具返回 \`remainingSlideNumbers\`，直接带上 \`slideNumbers\` 与 \`narrativeArc\` 续调 \`generate_deck_scripts\`，**严禁退化成连续并发十几个 \`edit_slide\` 撑爆上下文**。

${activePlaybook.playbookMd}`;
}

function resolveSyncVisibleLibraryRecords(params: StudioAgentRunParams): LibraryAssetRecord[] {
  if (params.host.getVisibleLibraryRecordsSync) {
    return params.host.getVisibleLibraryRecordsSync();
  }
  if (params.visibleLibraryRecords) {
    return params.visibleLibraryRecords;
  }
  return [];
}

function formatExplicitTurnAssetRefsBlock(
  assetRefs: ReadonlyArray<StudioAssetRef> | undefined,
  visibleRecords: ReadonlyArray<LibraryAssetRecord>,
): string {
  if (!assetRefs || assetRefs.length === 0) return '';
  const byId = new Map(visibleRecords.map((r) => [r.id, r] as const));
  const mandatory: StudioAssetRef[] = [];
  const reference: StudioAssetRef[] = [];
  const seen = new Set<string>();
  for (const ref of assetRefs) {
    const id = String(ref?.assetId || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    if (ref.roleHint === 'reference') {
      reference.push(ref);
    } else {
      mandatory.push(ref);
    }
  }
  if (mandatory.length === 0 && reference.length === 0) return '';

  const formatLine = (ref: StudioAssetRef): string => {
    if (isBuiltinIconId(ref.assetId)) {
      const entry = getBuiltinIconById(ref.assetId);
      const label = entry?.name || ref.name;
      return `- \`<span data-studio-icon="${ref.assetId}"></span>\`（\`${ref.assetId}\`｜《${label}》｜icon｜内置单色矢量 currentColor）`;
    }
    const rec = byId.get(ref.assetId);
    const kind = rec?.kind ?? ref.kind;
    const scope = rec?.scope ?? ref.scope;
    const dims = rec?.width && rec?.height ? `${rec.width}×${rec.height}` : '';
    const bg = rec?.pixelMeta?.backgroundType ? `bg=${rec.pixelMeta.backgroundType}` : '';
    const recBg =
      rec?.pixelMeta?.recommendedBg && rec.pixelMeta.recommendedBg !== 'any'
        ? `推荐底色=${rec.pixelMeta.recommendedBg}`
        : '';
    const desc = (rec?.description || rec?.aiMeta?.summaryZh || rec?.aiDescription || '').replace(/\s+/g, ' ').trim().slice(0, 48);
    const meta = [kind, scope === 'project' ? '项目专属' : '全局', dims, bg, recBg].filter(Boolean).join('｜');
    return `- \`asset://${ref.assetId}\`（\`${ref.assetId}\`｜《${rec?.name || ref.name}》｜${meta}${desc ? `｜${desc}` : ''}）`;
  };

  const blocks: string[] = [];
  if (mandatory.length > 0) {
    blocks.push(
      [
        '## 本轮用户显式指定素材 — 强制必用（mandatory，P0 最高优先级）',
        ...mandatory.map(formatLine),
        '- 硬性要求：规划大纲（`write_outline` / `patch_outline`）时，必须将以上每一项 `mandatory` 素材分配到至少一页的 `assetRefs`（Logo 可绑定至 `logoAsset` / `logoAssetDark`）；单页生成或编辑时必须在页面中实际落位使用。',
      ].join('\n'),
    );
  }
  if (reference.length > 0) {
    blocks.push(
      [
        '## 本轮用户显式指定素材 — 候选参考（reference，柔性使用）',
        ...reference.map(formatLine),
        '- 柔性指引：可按页面相关性决定直接贴原图（`asset://<assetId>`），或仅借鉴其构图、色彩与信息层次，无需强行塞入不相关的页面。',
      ].join('\n'),
    );
  }
  return blocks.join('\n\n');
}

function formatDynamicAssetLibraryContextBlock(params: StudioAgentRunParams): string {
  const project = params.host.project;
  if (project.kind === 'template' || isScriptOnlyAgentRun(project, params.chatChannel, params.scriptOnlyMode)) {
    return '';
  }
  const visibleRecords = resolveSyncVisibleLibraryRecords(params);
  const blocks: string[] = [];
  const summary = formatDynamicAssetLibrarySummary(visibleRecords, project.wikiId);
  if (summary) {
    blocks.push(`## PPT 资源库动态摘要\n${summary}`);
  }
  const explicitBlock = formatExplicitTurnAssetRefsBlock(params.assetRefs, visibleRecords);
  if (explicitBlock) {
    blocks.push(explicitBlock);
  }
  return blocks.join('\n\n');
}

function formatUploadedImagesSummary(uploadedImages?: StudioUploadedImage[]): string {
  if (!uploadedImages || uploadedImages.length === 0) return '';
  const lines = uploadedImages.map(
    (img, idx) =>
      `  - [${idx}] 《${img.name}》 → \`${img.assetRelPath}\`${
        img.isLogo ? '（品牌/机构 Logo，可用于 outline.logoAsset）' : '（用户真实图片/截图）'
      }`,
  );
  return [
    `## 用户已上传图片资源（共 ${uploadedImages.length} 张，已存入 \`deck/assets/\`）`,
    ...lines,
    '- 使用指引：Stage 1 写大纲时可在对应页 `visualBrief` 中写明复用某张 `assets/...` 图片（Logo 已自动关联 `logoAsset`）；Stage 2 生成或单页编辑时，可直接在 `<image-slot src="assets/..." data-source="user">` 或 `<img src="assets/..." data-slot-user="1">` 中引用上述 `assets/...` 相对路径。',
  ].join('\n');
}

function formatUploadedVideosSummary(uploadedVideos?: StudioUploadedVideo[]): string {
  if (!uploadedVideos || uploadedVideos.length === 0) return '';
  const fmtDur = (sec?: number) => {
    if (!sec || !Number.isFinite(sec) || sec <= 0) return '';
    const total = Math.round(sec);
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
  };
  const lines = uploadedVideos.map((vid, idx) => {
    const dur = fmtDur(vid.durationSec);
    const metaParts = [
      dur ? `时长 ${dur}` : '',
      vid.posterRelPath ? `首帧 \`${vid.posterRelPath}\`` : '',
    ].filter(Boolean);
    return `  - [${idx}] 《${vid.name}》 → \`${vid.assetRelPath}\`${metaParts.length ? `（${metaParts.join('，')}）` : ''}`;
  });
  return [
    `## 用户已上传视频资源（共 ${uploadedVideos.length} 个，已存入 \`deck/assets/\`）`,
    ...lines,
    '- 使用指引：Stage 1 写大纲时可在对应页 `visualBrief` 中写明嵌入某段 `assets/video-...` 演示视频；Stage 2 生成或单页编辑时，直接用 `<image-slot id="..." media="video" src="assets/video-..." autoplay="1" muted="0" loop="0" fit="contain" placeholder="...">`（若有首帧可补 `poster="..."`）嵌入视频，禁止直接手写裸 `<video>` 标签。',
  ].join('\n');
}

function getPendingOutlineSlides(project: StudioProject): Array<{ slideNumber: number; spec: StudioOutlineSlide }> {
  const outline = project.outline;
  if (!outline || outline.slides.length === 0) return [];
  const slideById = new Map(project.slides.map((s) => [s.id, s]));
  const pending: Array<{ slideNumber: number; spec: StudioOutlineSlide }> = [];
  for (let i = 0; i < outline.slides.length; i += 1) {
    const spec = outline.slides[i];
    const existing = slideById.get(spec.id);
    if (!existing || (existing.status !== 'done' && existing.status !== 'generating')) {
      pending.push({ slideNumber: i + 1, spec });
    }
  }
  return pending;
}

// Strict static-first ordering: stable reference brief & uploaded images ALWAYS precede mutable
// workspace state (`phase`, `slides.length`, `activeSlideIndex`, mode directive, history, prompt)
// so switching active slides or iterating across turns preserves the multi-10k-char brief KV cache.
export function buildInitialUserContextParts(params: StudioAgentRunParams): {
  staticPrefix: string;
  dynamicSuffix: string;
} {
  const project = params.host.project;
  const preferredStyle = params.preferredStyleId ?? project.outline?.styleId ?? 'cobalt-white';
  const staticSections: string[] = [];
  const dynamicSections: string[] = [];

  if (project.kind === 'template') {
    const sources = project.designSources ?? [];
    const sourceLines =
      sources.length > 0
        ? sources
            .map((src) => {
              const pageHints = (src.pagesSummary ?? [])
                .slice(0, 12)
                .map((p) => `P${pad2(p.page)} ${p.title}`)
                .join('｜');
              const assetNote =
                src.extractedAssets && src.extractedAssets.length > 0
                  ? `｜提取图片素材 ${src.extractedAssets.length} 个（${src.extractedAssets.slice(0, 5).join(', ')}）`
                  : '';
              const warningNote =
                src.importWarnings && src.importWarnings.length > 0
                  ? `\n    导入提示：${src.importWarnings.join('；')}`
                  : '';
              return `  - \`${src.id}\`｜《${src.name}》(${src.kind.toUpperCase()}${src.isClaudeDesign ? ' · Claude Design' : ''}，共 ${src.pageCount} 页${assetNote})${pageHints ? `\n    页面概览：${pageHints}${src.pageCount > 12 ? ' …' : ''}` : ''}${warningNote}`;
            })
            .join('\n')
        : '  - （暂未上传 PDF/HTML 设计源文档，请依据用户上传截图或文字描述直接构建设计系统）';
    staticSections.push(`## 导入的设计源文档（请通过 \`inspect_design_source\` 按页查看视觉截图或精确 CSS/DOM 源码）
${sourceLines}`);
  } else {
    const totalBriefChars = project.brief.files.reduce((sum, f) => sum + f.text.length, 0);
    const inlineFullBrief = project.brief.files.length > 0 && totalBriefChars <= 36_000;

    const filesSummary =
      project.brief.files.length > 0
        ? project.brief.files.map((f, idx) => `  - [${idx}] 《${f.name}》（${f.chars.toLocaleString()} 字）`).join('\n')
        : '  - （暂未挂载外部参考文档）';
    staticSections.push(`## 参考资料概览
- 听众与口径边界：${project.brief.background.trim() || '（未填）'}
- 补充说明：${project.brief.notes.trim() ? project.brief.notes.trim().slice(0, 800) : '（未填）'}
- 已挂载文档（共 ${project.brief.files.length} 份，${
      inlineFullBrief
        ? '全文已完整内联于下方，请直接通读全篇，无需重复调用 `read_brief`'
        : '体量较大，可用 `read_brief` 检索或分段精读'
    }）：
${filesSummary}`);

    if (inlineFullBrief) {
      const fullDocsBlock = project.brief.files
        .map((f, idx) => `#### [${idx}] 《${f.name}》（共 ${f.chars.toLocaleString()} 字）\n${f.text.trim()}`)
        .join('\n\n---\n\n');
      staticSections.push(`### 已挂载参考文档全文（请完整消化全部章节与页序，切勿遗漏后半部分）\n${fullDocsBlock}`);
    }
  }

  const uploadedImagesSection = formatUploadedImagesSummary(project.uploadedImages);
  if (uploadedImagesSection) {
    staticSections.push(uploadedImagesSection);
  }

  const uploadedVideosSection = formatUploadedVideosSummary(project.uploadedVideos);
  if (uploadedVideosSection) {
    staticSections.push(uploadedVideosSection);
  }

  const wikiPrefix = params.host.getWikiPrefixSync?.()?.trim();
  if (wikiPrefix) {
    staticSections.push(
      `${wikiPrefix}\n\n（使用指引：如需更多指标、产品架构、竞品口径、原始资料原文或历次答辩真题，请调用 \`search_wiki\`（推荐传 2～4 条 \`queries\` 做 RRF 融合检索）、\`read_wiki_page\` 或 \`read_raw_source\` 按需查阅。若上方列出「待裁决口径冲突」，切勿将争议数字当作既定定论，须先提醒差异并向用户核对；引用知识库/原始文档事实编写大纲 \`pointsMarkdown\` 或图表数据时，建议标注简短 \`[来源: 文件名 P页码]\` 便于后续 Fact-Check 校验。）`,
    );
  }

  // Mutable per-turn state starts here so everything above stays byte-identical across turns.
  dynamicSections.push(buildTurnModeDirective(params));

  if (project.kind === 'template') {
    const draft = project.templateDraft;
    const styleMdChars = draft?.styleMd?.trim().length ?? 0;
    const shellHtmlChars = draft?.shellHtml?.trim().length ?? 0;
    const hasShellHtml = shellHtmlChars > 0;
    dynamicSections.push(`## 当前模板工作区快照
- 模板名称：${draft?.name || project.title}
- 发布状态：${draft?.publishedAt ? `已发布（ID: \`${draft.styleId}\`，v${draft.publishedVersion ?? 1}${draft.dirtySincePublish ? '，有未发布改动' : ''}）` : '草稿（尚未发布到模板库）'}
- 设计规范状态：${styleMdChars > 0 ? `style.md 已保存（${styleMdChars} 字）` : 'style.md 未写入'}｜${hasShellHtml ? `shell.html 已保存（${shellHtmlChars} 字）` : 'shell.html 未写入'}
- 核心色板：${draft ? `主色 ${draft.accentColor}｜底色 ${draft.pageBg}｜${(draft.palette || []).join(' / ')}` : '尚未提取'}
- 已生成版式数：${project.slides.length} 个${
      typeof params.activeSlideIndex === 'number' && project.slides[params.activeSlideIndex]
        ? `（用户当前画布停留在 L${pad2(params.activeSlideIndex + 1)}《${project.slides[params.activeSlideIndex].title}》[\`${project.slides[params.activeSlideIndex].layoutId}\`]）`
        : ''
    }`);
    if (project.slides.length > 0) {
      const layoutLines = project.slides
        .map(
          (s, i) =>
            `- L${pad2(i + 1)} [\`${s.templateMeta?.id || s.layoutId}\`] ${s.templateMeta?.name || s.title}｜${s.templateMeta?.usage || ''}`,
        )
        .join('\n');
      dynamicSections.push(`## 当前模板版式列表（共 ${project.slides.length} 个）\n${layoutLines}`);
    }
  } else if (params.scriptOnlyMode) {
    const meta = params.host.externalDeckMeta;
    const timingDesc =
      meta?.hasTiming && meta.talkSec
        ? `目标演讲 ${Math.round(meta.talkSec / 60)} 分钟${meta.qaSec ? `（含答疑 ${Math.round(meta.qaSec / 60)} 分钟）` : ''}`
        : '未设定总时长';
    const scriptedCount = project.slides.filter(
      (s) => !s.skip && Boolean(s.cards?.verbatim?.script?.trim()),
    ).length;
    const visibleCount = project.slides.filter((s) => !s.skip).length;
    dynamicSections.push(`## 当前外部文稿讲稿工作区快照
- 文档名称：${meta?.fileName || project.title}（${meta?.sourceKind === 'pdf' ? 'PDF 导入' : 'PowerPoint 导入'}，只读原稿）
- 讲稿进度：共 ${project.slides.length} 页（可见 ${visibleCount} 页，已有口播稿 ${scriptedCount} 页）｜配速：${timingDesc}${
      typeof params.activeSlideIndex === 'number' && project.slides[params.activeSlideIndex]
        ? `\n- 当前选中页：P${pad2(params.activeSlideIndex + 1)}《${project.slides[params.activeSlideIndex].title}》`
        : ''
    }`);
  } else {
    const activeStepLabel =
      params.activeStep === 'script'
        ? '讲稿（逐页口播稿与提词卡）'
        : params.activeStep === 'outline'
          ? '大纲'
          : '页面画布';
    const currentPlaybook = getDeckPlaybook(project.outline?.playbookId);
    const currentDelivery = project.outline?.deliveryMode || currentPlaybook.defaultDeliveryMode;
    dynamicSections.push(`## 当前工作区快照
- 方案标题：${project.title}
- 当前阶段：\`${project.phase}\`（用户当前所在视图：${activeStepLabel}）
- 当前生效体裁：\`${currentPlaybook.id}\`（${currentPlaybook.name}，交付形态 \`${currentDelivery}\`）${project.outline?.playbookPinned && resolveValidPlaybookId(project.outline.playbookId) ? '，用户已指定，保持此体裁' : ''}
- 当前偏好/生效视觉风格：\`${preferredStyle}\`（${getStylePreset(preferredStyle).name}）
- 已生成幻灯片数：${project.slides.length} 页${
      typeof params.activeSlideIndex === 'number' && project.slides[params.activeSlideIndex]
        ? `（用户当前停留在 P${pad2(params.activeSlideIndex + 1)}《${project.slides[params.activeSlideIndex].title}》）`
        : ''
    }`);
    const cachedMediaVision = formatCachedMediaVisionContext(project);
    if (cachedMediaVision) {
      dynamicSections.push(cachedMediaVision);
    }
    const dynamicAssetLibraryBlock = formatDynamicAssetLibraryContextBlock(params);
    if (dynamicAssetLibraryBlock) {
      dynamicSections.push(dynamicAssetLibraryBlock);
    }
  }

  // Current outline / slides overview
  if (project.slides.length > 0 && params.scriptOnlyMode) {
    const slideLines = project.slides
      .map((s, i) => {
        const ctx = params.host.readSlideContext?.(i);
        const chars = scriptLength(s.cards?.verbatim?.script ?? '');
        const trimTag =
          ctx?.trim?.priority === 'must'
            ? ' [必讲]'
            : ctx?.trim?.priority === 'optional'
              ? ' [可略过]'
              : '';
        const notesTag = ctx?.notes?.trim() ? ' [含备注]' : '';
        const scriptTag = chars > 0 ? `${chars}字` : '未生成';
        return `- P${pad2(i + 1)}${s.skip ? ' [已隐藏]' : ''}${trimTag}${notesTag} ${s.title || tr('第 {0} 页', i + 1)}（预算 ${s.budgetSec || 60}s｜讲稿：${scriptTag}）`;
      })
      .join('\n');
    dynamicSections.push(`## 当前幻灯片目录（共 ${project.slides.length} 页）
${slideLines}`);
  } else if (project.slides.length > 0) {
    const slideLines = project.slides
      .map(
        (s, i) =>
          `- P${pad2(i + 1)}${s.skip ? ' [已跳过]' : ''} [\`${s.layoutId}\`] ${s.chapter}｜${s.title}${
            s.conclusion ? ` — ${s.conclusion}` : ''
          }`,
      )
      .join('\n');
    const brandNote = project.outline?.brandName ? `，品牌：「${project.outline.brandName}」` : '';
    dynamicSections.push(`## 当前已生成幻灯片目录（共 ${project.slides.length} 页${brandNote}）
${slideLines}`);
    const pendingOutline = getPendingOutlineSlides(project);
    if (project.kind !== 'template' && pendingOutline.length > 0 && project.outline) {
      const pendingLines = pendingOutline
        .map(
          ({ slideNumber, spec }) =>
            `- P${pad2(slideNumber)} [\`${spec.layoutId}\`] ${spec.chapter}｜${spec.title}${
              spec.conclusion ? ` — ${spec.conclusion}` : ''
            }`,
        )
        .join('\n');
      dynamicSections.push(`## 待生成的新增大纲页（共 ${pendingOutline.length} 页，已写入大纲但尚未生成画面，大纲全篇共 ${project.outline.slides.length} 页）
${pendingLines}
- 说明：若用户继续调整大纲请调用 \`patch_outline\`；若用户明确确认开始生成这些新增页，请仅传入这些页码调用 \`generate_slides_batch({ slideNumbers: ${JSON.stringify(pendingOutline.map((p) => p.slideNumber))} })\`，严禁覆盖已有页面。`);
    }
  } else if (project.outline && project.outline.slides.length > 0) {
    dynamicSections.push(`## 当前大纲（共 ${project.outline.slides.length} 页，尚未生成幻灯片）
\`\`\`json
${JSON.stringify(project.outline, null, 2)}
\`\`\``);
  }

  // Recent conversation history (excluding welcome boilerplate and current user message).
  // Prioritize preserving user's verbatim preferences (400 chars) while keeping assistant recaps concise (180 chars)
  // so clean workspace resets never lose user intent even without LLM summarization.
  const channelMsgs =
    params.chatMessages ??
    (params.chatChannel === 'script' ? getChannelMessages(project, 'script') : project.messages);
  const trailingIsCurrentUser =
    channelMsgs.length > 0 && channelMsgs[channelMsgs.length - 1]?.role === 'user';
  const history = (trailingIsCurrentUser ? channelMsgs.slice(0, -1) : channelMsgs)
    .filter((m) => !(
      m.role === 'assistant' && (
        m.text.startsWith('欢迎来到 **PPT 创作坊**') ||
        m.text.startsWith('Welcome to **Studio**') ||
        m.text.startsWith('欢迎来到 **模板创作坊**') ||
        m.text.startsWith('Welcome to **Template Studio**')
      )
    ))
    .slice(-10);
  if (history.length > 0) {
    const histLines = history.map((m) => {
      const roleLabel = m.role === 'user' ? '用户' : 'Agent';
      const ref = m.refTarget ? ` [@${m.refTarget.label}]` : '';
      const toolTitles = (m.steps ?? [])
        .filter((s): s is Extract<StudioAgentStep, { kind: 'tool' }> => s.kind === 'tool')
        .map((s) => s.title);
      const toolSummary =
        toolTitles.length > 0
          ? `（执行工具：${toolTitles.length > 4 ? `… → ${toolTitles.slice(-4).join(' → ')}` : toolTitles.join(' → ')}）`
          : '';
      const askStep = m.steps?.find((s): s is Extract<StudioAgentStep, { kind: 'ask' }> => s.kind === 'ask');
      const askSummary =
        askStep && askStep.options && askStep.options.length > 0
          ? `（提问选项：${askStep.options.join(' / ')}）`
          : '';
      const maxLen = m.role === 'user' ? 400 : 180;
      return `- **${roleLabel}**${ref}${toolSummary}${askSummary}：${m.text.replace(/\s+/g, ' ').slice(0, maxLen)}`;
    });
    dynamicSections.push(`## 最近对话上下文\n${histLines.join('\n')}`);
  }

  if (params.refTarget) {
    dynamicSections.push(formatRefTargetContextBlock(project, params.refTarget, params.activeStep));
  } else if (params.mode === 'chat' && project.slides.length > 0) {
    const scopeNotice = buildTurnScopeAnchorBlock(project, params);
    if (scopeNotice) dynamicSections.push(scopeNotice);
  }

  dynamicSections.push(`## 用户本轮指令\n${params.userPrompt.trim()}`);
  return {
    staticPrefix: staticSections.join('\n\n'),
    dynamicSuffix: dynamicSections.join('\n\n'),
  };
}

export function formatRefTargetContextBlock(
  project: StudioProject,
  ref: StudioRefTarget,
  activeStep?: StudioActiveStep,
): string {
  const refTarget = resolveStudioRefTarget(ref, project.slides, project.kind === 'template');
  if (!refTarget) return '选中的页面已不存在，请停止修改并让用户重新选择。';
  const targetSlideNum = refTarget.slideIndex + 1;
  const prefix = slideScopePrefix(project);
  const isScriptRef =
    activeStep === 'script' &&
    !refTarget.domPath &&
    !refTarget.elementPath?.length &&
    !refTarget.slotId &&
    !refTarget.outerHtmlSnippet;
  const bm = refTarget.boxMetrics;
  const metricsText = bm
    ? `1920×1080 基准宽 ${Math.round(bm.width)}px × 高 ${Math.round(bm.height)}px（坐标 x=${Math.round(bm.x)}, y=${Math.round(bm.y)}；父容器 ${Math.round(bm.parentWidth)}×${Math.round(bm.parentHeight)}px${bm.display ? `，display: ${bm.display}` : ''}${bm.gridColumns ? `，grid-template-columns: ${bm.gridColumns}` : ''}${bm.fontSize ? `，当前字号 ${Math.round(bm.fontSize)}px` : ''}）`
    : '';
  const refLines = [
    isScriptRef
      ? '## 用户从讲稿页带入的 @指定页引用目标（请优先针对该页讲稿与提词卡精准修改，保持其余页不动）'
      : '## 用户在画布上框选的 @局部引用目标（请优先针对该模块精准修改，保持本页其余部分不动）',
    `- 所在页码：${prefix}${pad2(targetSlideNum)}（\`slideNumber: ${targetSlideNum}\`）`,
    ...(refTarget.elementPath?.length ? ['- 本轮指哪改哪仅允许修改此页，忽略此前对话中的其他页码和全局范围。'] : []),
    `- ${isScriptRef ? '引用对象' : '模块标识'}：${refTarget.label}`,
    ...(refTarget.snippet.trim()
      ? [`- ${isScriptRef ? '当前讲稿摘录' : '模块当前文本'}：「${refTarget.snippet}」`]
      : []),
    ...(refTarget.blockId ? [(() => {
      const targetSlide = project.slides[refTarget.slideIndex];
      const toolName = targetSlide?.showcase && !targetSlide.composition ? 'edit_showcase_block' : 'edit_chart';
      const partHint = refTarget.partId
        ? toolName === 'edit_showcase_block'
          ? `，限定子项 partId=${refTarget.partId}`
          : `，限定 partId=${refTarget.partId} 对应的数据行和列`
        : '';
      return `- 仅通过 ${toolName} 更新选中组件 ${refTarget.blockId}${partHint}。请先 read_slide 获取当前 revision 和 key，禁止直接改 DOM。`;
    })()] : []),
    ...(refTarget.slotId ? [`- 媒体槽位 ID：\`${refTarget.slotId}\``] : []),
    ...(refTarget.assetId ? [`- 绑定资源库资产 ID：\`${refTarget.assetId}\``] : []),
    ...(refTarget.iconId
      ? [
          `- 受管矢量图标 ID：\`${refTarget.iconId}\`（如需更换图标，请先调用 \`search_asset_library(kind="icon")\` 查找真实 ID，再用 \`edit_slide\` 仅修改 \`data-studio-icon\` 属性为新 ID 或替换为 \`<span data-studio-icon="<newId>" style="..."></span>\`，勿改动其他未涉及图标）`,
        ]
      : []),
    ...(refTarget.tagName || refTarget.domPath
      ? [`- DOM 定位：\`${refTarget.domPath || refTarget.tagName}\``]
      : []),
    ...(refTarget.elementPath?.length
      ? [`- 元素下标路径：\`[${refTarget.elementPath.join(', ')}]\``]
      : []),
    ...(metricsText ? [`- 目标盒模型度量：${metricsText}`] : []),
    ...(refTarget.inlineStyle ? [`- 当前行内样式：\`${refTarget.inlineStyle}\``] : []),
    ...(refTarget.outerHtmlSnippet
      ? [`- 目标元素 HTML 片段：\n\`\`\`html\n${refTarget.outerHtmlSnippet}\n\`\`\``]
      : []),
  ];
  return refLines.join('\n');
}

// ── Tool Execution Engine ──────────────────────────────────────────────────────

interface PlannedTemplateLayoutSpec {
  id: string;
  name: string;
  usage: string;
  capacity: string;
  images: string;
  structureNotes: string;
  referenceExcerpt?: string;
}

const RETRYABLE_TEMPLATE_LAYOUT_ERROR =
  /timeout|timed out|超时|ECONNRESET|EAI_AGAIN|ETIMEDOUT|socket hang up|temporarily unavailable|overloaded|rate[\s_-]*limit|\b(?:429|50[0234]|529)\b/i;

function waitAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export type ParseTemplateBatchLayoutsResult =
  | { ok: true; layouts: PlannedTemplateLayoutSpec[] }
  | { ok: false; error: string; nullCount?: number; totalCount?: number };

export function parseTemplateBatchLayoutsInput(
  args: Record<string, unknown>,
): ParseTemplateBatchLayoutsResult {
  let rawList: unknown[] | null = null;

  if (typeof args.layoutsJson === 'string' && args.layoutsJson.trim()) {
    try {
      const parsed: unknown = JSON.parse(args.layoutsJson.trim());
      if (!Array.isArray(parsed)) {
        return {
          ok: false,
          error:
            tr('layoutsJson 必须是合法的 JSON 数组字符串（如 \'[{"id":"cover","name":"封面","usage":"...","capacity":"...","structureNotes":"..."}]\'），或直接用 save_template_layout 逐页保存。'),
        };
      }
      rawList = parsed;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        error: tr('layoutsJson JSON 解析失败（{0}）。请修正 JSON 格式后重试，或直接用 save_template_layout 逐页保存。', msg.slice(0, 80)),
      };
    }
  } else if (typeof args.layouts === 'string' && args.layouts.trim()) {
    try {
      const parsed: unknown = JSON.parse(args.layouts.trim());
      if (!Array.isArray(parsed)) {
        return {
          ok: false,
          error: tr('layouts 字符串必须是合法的 JSON 数组；请改传 layoutsJson JSON 字符串，或直接用 save_template_layout 逐页保存。'),
        };
      }
      rawList = parsed;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        error: tr('layouts 字符串 JSON 解析失败（{0}）。请改传 layoutsJson JSON 字符串，或直接用 save_template_layout 逐页保存。', msg.slice(0, 80)),
      };
    }
  } else if (Array.isArray(args.layouts)) {
    rawList = args.layouts;
  }

  if (!rawList || rawList.length === 0) {
    return {
      ok: false,
      error: tr('layouts / layoutsJson 列表不能为空，建议规划 10～14 个版式（CLI/MCP 环境下推荐改传扁平字符串参数 layoutsJson）。'),
    };
  }

  const sliced = rawList.slice(0, 18);
  const normalizedObjects: Record<string, unknown>[] = [];
  let invalidCount = 0;

  for (const entry of sliced) {
    if (typeof entry === 'string' && entry.trim()) {
      try {
        const parsedItem: unknown = JSON.parse(entry.trim());
        if (parsedItem && typeof parsedItem === 'object' && !Array.isArray(parsedItem)) {
          normalizedObjects.push(parsedItem as Record<string, unknown>);
          continue;
        }
      } catch {
        // fall through to invalidCount
      }
      invalidCount += 1;
      continue;
    }
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      invalidCount += 1;
      continue;
    }
    normalizedObjects.push(entry as Record<string, unknown>);
  }

  if (invalidCount > 0 || normalizedObjects.length === 0) {
    return {
      ok: false,
      nullCount: invalidCount,
      totalCount: sliced.length,
      error: tr('检测到 layouts 数组中有 {0}/{1} 个元素为 null 或非对象（常见于 CLI/MCP 嵌套对象数组参数序列化丢失）。请改传 layoutsJson JSON 字符串（如 layoutsJson: \'[{"id":"cover","name":"封面","usage":"...","capacity":"...","structureNotes":"..."}]\'），或直接用 save_template_layout 逐页保存。', invalidCount, sliced.length),
    };
  }

  const planned: PlannedTemplateLayoutSpec[] = normalizedObjects.map((item, idx) => {
    const id =
      String(item.id || `layout-${pad2(idx + 1)}`)
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, '') || `layout-${pad2(idx + 1)}`;
    return {
      id,
      name: String(item.name || id).trim(),
      usage: String(item.usage || tr('通用内容版式')).trim(),
      capacity: String(item.capacity || tr('控制文案不溢出 1920×1080 容器')).trim(),
      images: String(item.images || tr('无')).trim(),
      structureNotes: String(item.structureNotes || item.usage || '').trim(),
      referenceExcerpt: typeof item.referenceExcerpt === 'string' ? item.referenceExcerpt.trim() : undefined,
    };
  });

  const seenIds = new Set<string>();
  const dupIds: string[] = [];
  for (const layout of planned) {
    if (seenIds.has(layout.id)) dupIds.push(layout.id);
    else seenIds.add(layout.id);
  }
  if (dupIds.length > 0) {
    return {
      ok: false,
      error: tr('同一批次的版式 ID 必须唯一（发现重复 ID：{0}），请去重后重试。', [...new Set(dupIds)].join(', ')),
    };
  }

  return { ok: true, layouts: planned };
}

interface RuntimeTracker {
  /** Original screenshots actually shown to this driver, never metadata-only assets. */
  seenScreenshots?: Set<string>;
  wroteOutline: boolean;
  /** True once `copyAudit` has been surfaced during Stage 1 outline authoring in this turn. */
  outlineCopyAuditShown: boolean;
  /** True once the agent has performed a follow-up update pass after seeing `copyAudit` (prevents repeated nudges). */
  outlineCopyAuditResolved: boolean;
  /** True once `copyAudit` has been surfaced during `edit_slide_scripts` in this turn. */
  scriptCopyAuditShown: boolean;
  /** True once the agent has completed its 1-pass follow-up script polish after seeing `copyAudit`. */
  scriptCopyAuditResolved: boolean;
  /** True once passive high-signal slide `copyAudit` has been surfaced on a slide HTML edit in this turn. */
  slideCopyAuditShown: boolean;
  /** True once the agent has performed a follow-up slide text edit after seeing `copyAudit` (prevents loops). */
  slideCopyAuditResolved: boolean;
  builtFullDeck: boolean;
  /** True when the project started this turn with zero `done` slides (initial deck build). */
  startedWithZeroDoneSlides: boolean;
  /** True when a full-deck batch build ran in this turn (even if some pages failed and need `write_slide` recovery). */
  attemptedFullDeckBuild: boolean;
  /** True when an incremental batch of newly added pending slides completed in this turn. */
  builtIncrementalSlides: boolean;
  /** Incremental target slide IDs attempted in this turn (for promoting `builtIncrementalSlides` after `write_slide` recovery). */
  attemptedIncrementalSlideIds: Set<string>;
  /** Slide IDs built during incremental pending-page generation in this turn (canonical key immune to outline/deck index skew). */
  incrementalBuiltSlideIds: Set<string>;
  /** 1-based `project.slides` numbers built during incremental pending-page generation in this turn. */
  incrementalBuiltNumbers: Set<number>;
  /** Outline slide IDs newly inserted via `patch_outline` during this turn (enforces Stage 1 stop-for-confirm). */
  insertedOutlineSlideIds: Set<string>;
  mutatedSlides: boolean;
  dirtySinceLastCheck: boolean;
  lastCheckOk: boolean | null;
  lastCheckIssueCount: number;
  askedUser: boolean;
  /** Delivered mid-run interjections so scope guards dynamically honor follow-up user consent. */
  extraUserPrompts: string[];
  /** Slide IDs inserted or duplicated during this turn (always mutable within the same turn). */
  createdSlideIds: Set<string>;
  /** Distinct slide IDs mutated during this turn (used for single-slide fallback guard & scoped QA). */
  mutatedSlideIds: Set<string>;
  /** Initial active slide ID at turn start so insert/move index shifts never lose track of the focused page. */
  initialActiveSlideId?: string;
  /** Initial @refTarget slide ID at turn start. */
  initialRefSlideId?: string;
  /** Off-canvas staged slides across chunked `generate_template_layouts_batch` calls when replacing an existing draft. */
  partialTemplateReplacement?: Map<string, StudioSlide>;
  /** Full ordered layout plan from the first chunk so subset continuation calls never drop prior layouts. */
  plannedTemplateLayouts?: PlannedTemplateLayoutSpec[];
}

export type ChatMutationScope =
  | { mode: 'unrestricted'; reason: string }
  | { mode: 'read-only'; reason: string }
  | {
      mode: 'scoped' | 'single-active';
      allowedSlideNumbers: Set<number>;
      allowedSlideIds: Set<string>;
      primarySlideNumber?: number;
    }
  | { mode: 'single-any'; maxDistinctSlides: 1 };

const COPY_INSPECTION_CUE_RE =
  /(?:检查|体检|审计|排查|扫描|看看|评估|核查)[^。！？\n]{0,18}(?:文案|文字|表述|用词|口播|讲稿|AI\s*味|禁用词|套话)|(?:文案|文字|表述|口播|讲稿)[^。！？\n]{0,12}(?:检查|体检|审计|排查|扫描|有没有\s*AI\s*味|有没有问题|有哪些问题)|\b(?:audit|inspect|check|review|proofread)\b[^.!?\n]{0,44}\b(?:copy|text|wording|scripts?|speaker notes|grammar|typos?|ai\s*tone)\b/i;

const EXPLICIT_NO_EDIT_RE =
  /(?:只|仅|先)(?:检查|审计|排查|看看|列出|汇报)[^。！？\n]{0,12}(?:不(?:要)?改|别改|不修改|别修改|不改动)|(?:不(?:要)?|先别|暂不)(?:直接)?(?:修改|改动|改写|编辑|动手改|改)|\b(?:don['’]t|do not|never)\s+(?:make (?:any )?changes|edit|modify|rewrite|change|fix|touch|update|alter)\b|\b(?:no (?:edits|changes|rewrites)|without (?:making (?:any )?changes|editing|rewriting|changing)|read[- ]only)\b/i;

const COPY_MUTATION_INTENT_RE =
  /优化|润色|修改|改写|重写|精修|改一下|改掉|改一改|改顺|改得|改成|改好|帮我改|直接改|顺手改|修复|修顺|消除|去掉|去除|删掉|删除|替换|调整|精简|压缩|扩写|升级|重构|生成|补齐|重做|\b(?:fix|rewrite|polish|edit|update|optimi[sz]e|refine|remove|replace|apply|change|improve|shorten|revise|correct|trim|simplify|rephrase)\b/i;

export function isPureCopyInspectionPrompt(text: string): boolean {
  const clean = (text || '').trim();
  if (!clean) return false;
  if (EXPLICIT_NO_EDIT_RE.test(clean) && /\b(?:audit|inspect|review|check|proofread)\b/i.test(clean)) return true;
  if (!COPY_INSPECTION_CUE_RE.test(clean)) return false;
  if (EXPLICIT_NO_EDIT_RE.test(clean)) return true;
  return !COPY_MUTATION_INTENT_RE.test(clean);
}

const SINGLE_SLIDE_ONLY_RE =
  /(?:仅|只|仅仅|单单|仅限|只要)(?:修改|调整|改动|微调|针对|保留|限|改|调|动|换)?(?:当前页|本页|这一页|这页|该页|此页|当前版式|本版式|这一版|[PL]0?\d+|第\s*(?:\d+|[一二三四五六七八九十两]+)\s*页)/i;

// Use the matched target(s) in isolation. In "only edit this slide, leave slide 4
// alone" the second reference must not be interpreted as a second target, while
// "only edit slide 2 and slide 3" retains both targets and "don't just edit this
// slide" does not trigger single-slide locking.
const EN_SINGLE_TARGET_UNIT = String.raw`(?:(?:this|current|active) (?:slide|page|layout)|(?:slide|page|layout)s? #?\d+|[PL]\d+)`;
const EN_TARGET_CHAIN = String.raw`${EN_SINGLE_TARGET_UNIT}(?:\s*(?:,|,?\s*and\b|&|[-–—]|to\b|through\b)\s*(?:(?:slide|page|layout) #?\d+|[PL]\d+|#?\d+(?![%％]|\s*(?:px|pt|em|rem|usd|eur|gbp|rmb|cny|k|m|b)\b)))*`;
const EN_ONLY_TARGET_RE = new RegExp(
  String.raw`(?<!\b(?:don['’]t|do not|not)\s+)\b(?:only|just) (?:(?:edit|change|update|rewrite|revise|modify|shorten|fix|adjust|improve|on|for) )?(?:the )?${EN_TARGET_CHAIN}\b|\b${EN_TARGET_CHAIN} only\b`,
  'i',
);

function hasSingleSlideRestriction(text: string): boolean {
  return SINGLE_SLIDE_ONLY_RE.test(text) || EN_ONLY_TARGET_RE.test(text);
}

const SINGLE_PAGE_ANCHOR_RE =
  /(?:当前页|本页|这一页|这页|该页|此页|当前版式|本版式|这一版|第\s*(?:\d+|[一二三四五六七八九十两]+)\s*(?:页|版|张)|(?:^|[^\w])P0?\d{1,2}(?!\w))|\b(?:(?:this|current|active) (?:slide|page|layout)|(?:slide|page|layout) #?\d+)\b/i;

const GLOBAL_DECK_SCOPE_RE =
  /全套|全篇|整套|整份|整篇|通篇|全量|每一页|每页|每张|所有\s*\d*\s*(?:页|页面|幻灯片|个?版式|张|套|页?讲稿|口播稿?)|全部\s*\d*\s*(?:页|页面|幻灯片|个?版式|张|套|页?讲稿|口播稿?)|全部同步|全套同步|整套同步|全局(?:调|改|换|调整|修改|配色|色板|字体|样式|风格|同步|统一)?|整份\s*PPT|整个\s*(?:PPT|演示|方案|模板|文稿|画布|配色|色调|主题|风格|讲稿)|整体(?:调|改|换|调整|修改|优化|配色|色调|风格|样式|字号|字体|视觉|讲稿|口吻|节奏)|批量(?:修改|调整|改|换|重做|生成)|同步(?:应用)?(?:到|至)?(?:全|各|所有|整套|其余|其他|剩余)\s*\d*\s*(?:页|个?版式|套)?|应用到(?:全|所有|整套|其他|其余|剩余)\s*\d*\s*(?:页|个?版式|套)?|(?:其他|其余|剩下的?|剩余)(?:所有)?(?:页|版式)(?:也|都)|切换(?:整套|全局|全套|全部)风格|换(?:一套|个)?(?:整套|全局|全套)风格|重做(?:整套|全部|所有|整份|模板|版式|幻灯片|PPT)|重新生成(?:全部|整套|所有|全套|\s*\d+\s*[页套个]|版式|模板|幻灯片|PPT)|重生成(?:全部|整套|所有|全套|版式|模板|幻灯片|PPT)|推倒重(?:来|做)|\b(?:all (?:\d+ )?(?:slides|layouts|pages|scripts)|every (?:slide|layout|page|script)|(?:entire|whole|full) (?:deck|presentation|script)|globally|across (?:all|the) (?:deck|slides?|layouts?|scripts?)|regenerate all|rebuild (?:all|deck|template))\b/i;

// Secondary global cues that ONLY count as deck-wide when NOT anchored to a single page
// (prevents "把这一页的所有卡片都改成浅蓝" from falsely unlocking the whole deck).
const CONTEXTUAL_GLOBAL_SCOPE_RE =
  /所有(?:标题|副标题|卡片|正文|页眉|页脚|章节|章节页|背景|文字|字体)|全部(?:标题|副标题|卡片|正文|页眉|页脚|章节|章节页|背景|文字|字体)|统一(?:修改|调整|更换|替换|风格|配色|色板|字体|字号|版式|改|调|换)|都改(?:一下|了吧|成|掉)?|全改(?:一下|了吧|成|掉)?/i;

const SCOPE_QUESTION_RE = /当前页|当前版式|整套|全部|所有页|所有版式|仅(?:改|调|调整)|同步应用|作用范围|修改范围|\b(?:this slide|current (?:slide|layout)|all (?:slides|layouts)|whole deck|entire deck|edit scope)\b/i;

const AFFIRMATIVE_REPLY_RE = /^(?:好|好的|行|可以|是的|确定|同意|嗯|ok|yes|对|就这么办|改吧|同步吧|全改|全部)[！!。.\s]*$/i;

const FULL_QA_INTENT_RE =
  /检查版面|全篇质检|整套质检|全部质检|全篇检查|检查全部|检查所有|全局检查|通篇检查|全量检查|\b(?:check (?:all|deck|entire)|full (?:qa|check|audit))\b/i;

const REWRITE_OUTLINE_INTENT_RE = /(?:重写|重做|重新规划|重新整理|重新生成|更新整份)大纲|\b(?:rewrite|rebuild|regenerate|redo|replan) (?:the )?(?:(?:entire|whole) )?outline\b/i;

const RESUME_MISSING_INTENT_RE =
  /补齐|补全|继续生成|恢复生成|剩余页面|完成剩余|未完成|生成新增|确认生成|开始生成|生成大纲|把大纲生成|\b(?:fill in|fill|generate|finish|complete) (?:the )?(?:missing|remaining|unfinished) (?:slides|scripts|layouts)\b|\b(?:resume|continue) (?:generating|building) (?:the )?(?:slides|scripts|deck|layouts)\b/i;

const OUTLINE_ONLY_INTENT_RE =
  /(?:只|仅|先)(?:修改|调整|更新|规划|补充|编辑|整理|改动|新增|增加|改|调|加|写|看)(?:一下)?大纲|先别(?:直接)?(?:生成|做|画|出)|先不(?:要)?(?:直接)?(?:生成|做|画|出)|暂不(?:直接)?(?:生成|做|画|出)|不(?:要|用)(?:直接)?(?:生成|做|画|出)(?:幻灯片|页面|画面)?|等(?:我|用户)?确认(?:后|完)?再(?:生成|做|画|出|开始)|确认(?:后|完)再(?:生成|做|画|出|开始)(?:幻灯片|页面|画面)?|先确认大纲|先看看大纲|\b(?:outline (?:only|first)|(?:only|just) (?:(?:edit|revise|update|change|review|write) )?(?:the )?outline|(?:don['’]t|do not) (?:generate|create|build) (?:any |the )?slides|wait for (?:my )?(?:approval|confirmation))\b/i;

function buildTurnScopeAnchorBlock(
  project: StudioProject,
  params: Pick<StudioAgentRunParams, 'mode' | 'activeSlideIndex' | 'editScope' | 'activeStep'>,
): string {
  if (params.mode !== 'chat' || project.slides.length === 0) return '';
  const prefix = slideScopePrefix(project);
  const unit = project.kind === 'template' ? '版式' : '页';
  const targetKind = params.activeStep === 'script' ? '讲稿' : unit;
  if (params.editScope === 'all-slides') {
    return `## 本轮修改作用域（用户已显式切换为${params.activeStep === 'script' ? '全篇讲稿' : '整套'}）\n- 用户已在输入框将本轮作用范围显式设为 **${params.activeStep === 'script' ? `全篇全部 ${project.slides.length} 页讲稿` : `整套全部 ${project.slides.length} ${unit}`}**，可直接按用户要求对全套受影响${targetKind}同步修改，无需再发 \`ask_user\` 确认范围。`;
  }
  if (typeof params.activeSlideIndex === 'number' && project.slides[params.activeSlideIndex]) {
    const curSlide = project.slides[params.activeSlideIndex];
    return `## 本轮修改作用域提醒\n- 默认仅允许针对当前停留${unit} **${prefix}${pad2(params.activeSlideIndex + 1)}《${curSlide.title}》**${params.activeStep === 'script' ? ' 的讲稿与提词卡' : ''}做最小范围修改，严禁擅自改动其他${unit}。若指令范围模糊，请先调 \`ask_user\` 让用户选择「仅调整当前${unit}」或「同步应用到全部 ${project.slides.length} ${unit}」。`;
  }
  return '';
}

export function normalizeAskOption(raw: unknown): string {
  if (typeof raw === 'string') return raw.trim();
  if (typeof raw === 'number' || typeof raw === 'boolean') return String(raw);
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    const main = [obj.label, obj.title, obj.text, obj.name, obj.option, obj.value].find(
      (v) => typeof v === 'string' && v.trim(),
    ) as string | undefined;
    const desc = [obj.description, obj.detail, obj.subtitle].find(
      (v) => typeof v === 'string' && v.trim(),
    ) as string | undefined;
    if (main) {
      const m = main.trim();
      const d = desc?.trim();
      return d && d !== m && !m.includes(d) && m.length + d.length <= 68 ? `${m}（${d}）` : m;
    }
    if (desc) return desc.trim();
  }
  return '';
}

function resolveOptionSelectionFromText(text: string, options: string[]): string | undefined {
  if (!options.length) return undefined;
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  const exact = options.find((opt) => opt.trim() === trimmed);
  if (exact) return exact;
  const numMatch = trimmed.match(/^(?:选|选择|第|option|choice)?\s*([1-9]|[一二三四五])\s*(?:个|项)?$/i);
  if (numMatch) {
    const raw = numMatch[1];
    const idx = /^\d$/.test(raw) ? Number(raw) - 1 : (parseSimpleChineseNum(raw) ?? 0) - 1;
    if (idx >= 0 && idx < options.length) return options[idx];
  }
  const letterMatch = trimmed.match(/^(?:选|选择|方案|选项|option|choice)?\s*([A-E])$/i);
  if (letterMatch) {
    const idx = letterMatch[1].toUpperCase().charCodeAt(0) - 65;
    if (idx >= 0 && idx < options.length) return options[idx];
  }
  return undefined;
}

function inferAskContextFromHistory(msgs: StudioChatMessage[]): StudioAskContext | undefined {
  if (msgs.length < 2) return undefined;
  // Find the last assistant message immediately before the latest user message (or at the tail)
  const lastIdx = msgs[msgs.length - 1]?.role === 'user' ? msgs.length - 2 : msgs.length - 1;
  const prevAssistant = lastIdx >= 0 ? msgs[lastIdx] : undefined;
  if (!prevAssistant || prevAssistant.role !== 'assistant') return undefined;
  const askStep = [...(prevAssistant.steps ?? [])]
    .reverse()
    .find((s): s is Extract<StudioAgentStep, { kind: 'ask' }> => s.kind === 'ask');
  if (!askStep) return undefined;
  let priorUserPrompt: string | undefined;
  for (let i = lastIdx - 1; i >= 0; i -= 1) {
    if (msgs[i].role === 'user' && msgs[i].text.trim()) {
      priorUserPrompt = msgs[i].text.trim();
      break;
    }
  }
  return {
    question: askStep.question,
    options: askStep.options ?? [],
    selectedOption: askStep.answered,
    skipped: askStep.skipped,
    priorUserPrompt,
  };
}

function textExpressesGlobalScope(text: string): boolean {
  if (!text) return false;
  if (hasSingleSlideRestriction(text)) return false;
  if (GLOBAL_DECK_SCOPE_RE.test(text)) return true;
  if (CONTEXTUAL_GLOBAL_SCOPE_RE.test(text) && !SINGLE_PAGE_ANCHOR_RE.test(text)) return true;
  return false;
}

function parseSimpleChineseNum(raw: string): number | null {
  const s = raw.trim();
  if (!s) return null;
  if (s === '两') return 2;
  const digitMap: Record<string, number> = {
    一: 1,
    二: 2,
    两: 2,
    三: 3,
    四: 4,
    五: 5,
    六: 6,
    七: 7,
    八: 8,
    九: 9,
  };
  if (s.length === 1 && digitMap[s] !== undefined) return digitMap[s];
  if (s === '十') return 10;
  if (s.startsWith('十') && s.length === 2 && digitMap[s[1]] !== undefined) return 10 + digitMap[s[1]];
  if (s.endsWith('十') && s.length === 2 && digitMap[s[0]] !== undefined) return digitMap[s[0]] * 10;
  if (s.length === 3 && s[1] === '十' && digitMap[s[0]] !== undefined && digitMap[s[2]] !== undefined) {
    return digitMap[s[0]] * 10 + digitMap[s[2]];
  }
  return null;
}

function slideScopePrefix(project: StudioProject): 'L' | 'P' {
  return project.kind === 'template' ? 'L' : 'P';
}

function resolveCurrentSlideNumberById(project: StudioProject, slideId?: string, fallbackIndex?: number): number | undefined {
  if (slideId) {
    const idx = project.slides.findIndex((s) => s.id === slideId);
    if (idx >= 0) return idx + 1;
  }
  if (typeof fallbackIndex === 'number' && fallbackIndex >= 0 && fallbackIndex < project.slides.length) {
    return fallbackIndex + 1;
  }
  return undefined;
}

/** Resolve sorted 1-based `project.slides` positions from an iterable of slide IDs. */
function resolveProjectSlideNumbersByIds(project: StudioProject, slideIds: Iterable<string>): number[] {
  const idSet = new Set(slideIds);
  if (idSet.size === 0) return [];
  const nums: number[] = [];
  for (let i = 0; i < project.slides.length; i += 1) {
    if (idSet.has(project.slides[i].id)) nums.push(i + 1);
  }
  return nums;
}

/** Map 1-based `outline.slides` numbers (such as `params.incrementalSlideNumbers`) to actual 1-based `project.slides` positions via `spec.id`. */
function resolveIncrementalProjectSlideNumbers(
  project: StudioProject,
  outlineSlideNumbers?: number[],
): number[] {
  if (!outlineSlideNumbers || outlineSlideNumbers.length === 0) return [];
  const outlineSlides = project.outline?.slides ?? [];
  if (outlineSlides.length === 0) {
    return [...new Set(outlineSlideNumbers)]
      .map((n) => Math.round(Number(n)))
      .filter((n) => Number.isInteger(n) && n >= 1 && n <= project.slides.length)
      .sort((a, b) => a - b);
  }
  const targetIds = new Set<string>();
  for (const n of outlineSlideNumbers) {
    const spec = outlineSlides[Math.round(Number(n)) - 1];
    if (spec?.id) targetIds.add(spec.id);
  }
  return resolveProjectSlideNumbersByIds(project, targetIds);
}

/** Resolve the current incremental target slide numbers in `project.slides` coordinates for QA/delivery. */
function resolveTrackerIncrementalProjectNumbers(
  project: StudioProject,
  params: Pick<StudioAgentRunParams, 'incrementalSlideNumbers'>,
  tracker: Pick<
    RuntimeTracker,
    'builtIncrementalSlides' | 'builtFullDeck' | 'incrementalBuiltSlideIds' | 'incrementalBuiltNumbers'
  >,
): number[] {
  if (params.incrementalSlideNumbers && params.incrementalSlideNumbers.length > 0) {
    const fromParams = resolveIncrementalProjectSlideNumbers(project, params.incrementalSlideNumbers);
    if (fromParams.length > 0) return fromParams;
  }
  if (tracker.builtIncrementalSlides && !tracker.builtFullDeck) {
    if (tracker.incrementalBuiltSlideIds.size > 0) {
      const fromIds = resolveProjectSlideNumbersByIds(project, tracker.incrementalBuiltSlideIds);
      if (fromIds.length > 0) return fromIds;
    }
    if (tracker.incrementalBuiltNumbers.size > 0) {
      return [...tracker.incrementalBuiltNumbers]
        .filter((n) => Number.isInteger(n) && n >= 1 && n <= project.slides.length)
        .sort((a, b) => a - b);
    }
  }
  return [];
}

export function resolveChatMutationScope(
  project: StudioProject,
  params: Pick<
    StudioAgentRunParams,
    | 'mode'
    | 'userPrompt'
    | 'activeSlideIndex'
    | 'refTarget'
    | 'activeSlideJob'
    | 'recoverSlideJob'
    | 'editScope'
    | 'askContext'
    | 'chatChannel'
    | 'chatMessages'
  >,
  tracker?: Pick<RuntimeTracker, 'extraUserPrompts' | 'createdSlideIds' | 'initialActiveSlideId' | 'initialRefSlideId'>,
): ChatMutationScope {
  // A point pick grants access to one stable slide. Neither prior asks nor wording like
  // “把这里的字都改成红色” can expand it, even during an interjection or a resumed session.
  if (params.mode === 'chat' && params.refTarget?.elementPath?.length) {
    const { slideId } = params.refTarget;
    const slideNumber = resolveCurrentSlideNumberById(project, slideId);
    if (!slideNumber) return { mode: 'read-only', reason: 'missing-point-target' };
    if (isPureCopyInspectionPrompt(tracker?.extraUserPrompts.at(-1) ?? params.userPrompt)) {
      return { mode: 'read-only', reason: 'copy-inspection-only' };
    }
    return {
      mode: 'scoped',
      allowedSlideNumbers: new Set([slideNumber]),
      allowedSlideIds: new Set([slideId]),
      primarySlideNumber: slideNumber,
    };
  }
  if (params.mode !== 'chat' || project.slides.length === 0 || params.activeSlideJob || params.recoverSlideJob) {
    return { mode: 'unrestricted', reason: 'build-or-empty' };
  }

  // Honor explicit UI scope toggle ("整套 N 页") unless a later interjection explicitly restricted to single page.
  const segments = [params.userPrompt, ...(tracker?.extraUserPrompts ?? [])]
    .map((t) => String(t || '').trim())
    .filter(Boolean);

  // Resolve ask_user reply context (handles ordinal replies like "第二个"/"B" and preserves Turn-1 targets on non-scope clarifications)
  const channelMsgs =
    params.chatMessages ??
    (params.chatChannel === 'script' ? getChannelMessages(project, 'script') : (project.messages ?? []));
  const askCtx = params.askContext ?? inferAskContextFromHistory(channelMsgs);
  const effectiveSegments = [...segments];
  let inheritedPriorPrompt = '';
  if (askCtx && segments.length > 0) {
    const userReply = segments[0];
    const cleanOptions = askCtx.options
      .map((opt) => normalizeAskOption(opt))
      .filter((opt) => Boolean(opt) && opt !== '[object Object]');
    const matchedOpt = resolveOptionSelectionFromText(userReply, cleanOptions);
    if (matchedOpt && matchedOpt !== userReply) {
      effectiveSegments[0] = `${userReply}\n${matchedOpt}`;
    } else if (askCtx.skipped) {
      // User explicitly clicked "跳过，让 AI 自行判断" on a clarification card:
      // honor any explicit slide targets already identified in the question (e.g. "P12 / 第 12 页"),
      // or fall back to the recommended first option so the Agent is not deadlocked on an unrelated canvas slide.
      const qHasExplicitSlide =
        /(?:^|[^\w])[PL]0?\d{1,2}(?!\w)|第\s*(?:\d{1,2}|[一二三四五六七八九十两]{1,3})\s*(?:页|版|张)/i.test(
          askCtx.question,
        );
      if (qHasExplicitSlide) {
        effectiveSegments[0] = `${userReply}\n${askCtx.question}`;
      } else if (cleanOptions[0]) {
        effectiveSegments[0] = `${userReply}\n${cleanOptions[0]}`;
      } else if (askCtx.priorUserPrompt) {
        inheritedPriorPrompt = askCtx.priorUserPrompt;
      }
    } else if (
      SCOPE_QUESTION_RE.test(askCtx.question) &&
      AFFIRMATIVE_REPLY_RE.test(userReply) &&
      cleanOptions.some((opt) => textExpressesGlobalScope(opt)) &&
      !/当前页|仅改|只改|\b(?:this|current|active) (?:slide|page|layout)\b|\bor\b/i.test(askCtx.question.split(/[？?]/)[0] ?? '')
    ) {
      effectiveSegments[0] = `${userReply}\n同步应用到全部页面`;
    } else if (!SCOPE_QUESTION_RE.test(askCtx.question) && askCtx.priorUserPrompt) {
      inheritedPriorPrompt = askCtx.priorUserPrompt;
    }
  }

  // Pure copy-inspection turns (e.g. "检查全篇文案") must never unlock deck-wide or even single-slide edits.
  const latestSeg = effectiveSegments[effectiveSegments.length - 1] ?? '';
  if (latestSeg && isPureCopyInspectionPrompt(latestSeg)) {
    return { mode: 'read-only', reason: 'copy-inspection-only' };
  }

  // Evaluate scope polarity in chronological order (last-writer-wins across interjections!)
  let scopePolarity: 'global' | 'single' | 'neutral' =
    params.editScope === 'all-slides' ? 'global' : 'neutral';
  if (inheritedPriorPrompt && scopePolarity === 'neutral') {
    if (textExpressesGlobalScope(inheritedPriorPrompt)) scopePolarity = 'global';
    else if (hasSingleSlideRestriction(inheritedPriorPrompt)) scopePolarity = 'single';
  }
  for (const seg of effectiveSegments) {
    if (hasSingleSlideRestriction(seg)) {
      scopePolarity = 'single';
    } else if (textExpressesGlobalScope(seg)) {
      scopePolarity = 'global';
    }
  }
  if (scopePolarity === 'global') {
    return {
      mode: 'unrestricted',
      reason: params.editScope === 'all-slides' ? 'explicit-ui-scope' : 'explicit-global',
    };
  }

  const onlyTarget = scopePolarity === 'single' ? latestSeg.match(EN_ONLY_TARGET_RE)?.[0] : undefined;
  const combinedPrompt = onlyTarget ?? [inheritedPriorPrompt, ...effectiveSegments].filter(Boolean).join('\n');
  const maxSlides = Math.max(project.slides.length, project.outline?.slides.length ?? 0);
  const addNum = (set: Set<number>, n: number) => {
    if (Number.isInteger(n) && n >= 1 && n <= maxSlides) set.add(n);
  };
  const addRange = (set: Set<number>, a: number, b: number) => {
    if (!Number.isInteger(a) || !Number.isInteger(b)) return;
    const lo = Math.max(1, Math.min(a, b));
    const hi = Math.min(maxSlides, Math.max(a, b));
    if (hi - lo > 60) return;
    for (let n = lo; n <= hi; n++) set.add(n);
  };

  const explicitNums = new Set<number>();
  const activeSlideNum = resolveCurrentSlideNumberById(
    project,
    tracker?.initialActiveSlideId,
    params.activeSlideIndex,
  );
  const refSlideNum = params.refTarget
    ? resolveCurrentSlideNumberById(project, tracker?.initialRefSlideId, params.refTarget.slideIndex)
    : undefined;
  if (refSlideNum) addNum(explicitNums, refSlideNum);

  // 1. P/L ranges & single codes — only match L codes on template projects (or explicit "L03版式") so
  // B2B tech terms like "L1/L2/L3 层级" on a normal PPT never hijack slide numbers, and skip "P0/P1 优先级".
  const isTemplate = project.kind === 'template';
  const codePrefix = isTemplate ? '[PL]' : 'P';
  const rangeRe = new RegExp(`(?:^|[^\\w])(${codePrefix})0?(\\d{1,2})\\s*[-~～到至]\\s*(?:${codePrefix})?0?(\\d{1,2})(?!\\w)`, 'gi');
  for (const m of combinedPrompt.matchAll(rangeRe)) {
    addRange(explicitNums, Number(m[2]), Number(m[3]));
  }
  const singleCodeRe = new RegExp(
    `(?:^|[^\\w])(${codePrefix})0?(\\d{1,2})(?!\\w)(?!\\s*(?:级|优先级|故障|缺陷|需求|问题|任务|事项|阶段))`,
    'gi',
  );
  for (const m of combinedPrompt.matchAll(singleCodeRe)) {
    addNum(explicitNums, Number(m[2]));
  }
  if (!isTemplate) {
    // Still support explicit "L02版式" if ever referenced on non-template decks
    for (const m of combinedPrompt.matchAll(/(?:^|[^\w])L0?(\d{1,2})\s*版式?/gi)) {
      addNum(explicitNums, Number(m[1]));
    }
  }

  // 2. Chinese page ranges & lists ("第2到5页", "2-5页", "第2、5、8页", "第3页", and bare "12页" when not a count like "共12页"/"做12页")
  for (const m of combinedPrompt.matchAll(/第?\s*(\d{1,2})\s*[-~～到至]\s*第?\s*(\d{1,2})\s*(?:页|版|张)/g)) {
    addRange(explicitNums, Number(m[1]), Number(m[2]));
  }
  for (const m of combinedPrompt.matchAll(/第\s*(\d{1,2}(?:\s*[、,，和与及]\s*\d{1,2})*)\s*(?:页|版|张)/g)) {
    for (const part of m[1].split(/[、,，和与及]/)) {
      addNum(explicitNums, Number(part.trim()));
    }
  }
  for (const m of combinedPrompt.matchAll(
    /(?:^|[^\d一二三四五六七八九十两共总全每这那前后上下加增删补做写生约大近几])(\d{1,2}(?:\s*[、,，]\s*\d{1,2})*)\s*(?:页|版)(?!\s*(?:PPT|幻灯片|方案|大纲|篇幅|内容以内))/g,
  )) {
    const idx = m.index ?? 0;
    const before = combinedPrompt.slice(Math.max(0, idx - 6), idx + 1);
    if (/(?:一共|总共|全部|整套|全套|所有|剩下|剩余|约|大概|左右|新增|增加|补充|删除|去掉|保留|共|总|全|每)\s*$/.test(before)) {
      continue;
    }
    for (const part of m[1].split(/[、,，]/)) {
      addNum(explicitNums, Number(part.trim()));
    }
  }
  for (const m of combinedPrompt.matchAll(/第\s*([一二三四五六七八九十两]{1,3})\s*(?:页|版|张)/g)) {
    const parsed = parseSimpleChineseNum(m[1]);
    if (parsed !== null) addNum(explicitNums, parsed);
  }

  // "Slide 3", "slides 1, 3 and 5", "layouts 2–4". Require the noun
  // before the number so a length like "make it 12 slides" isn't a target.
  for (const first of combinedPrompt.matchAll(/\b(slides?|layouts?|pages?)\s+#?(\d{1,3})\b/gi)) {
    let previous = Number(first[2]);
    addNum(explicitNums, previous);
    if (!/s$/i.test(first[1])) continue;
    // Continue only an explicit plural list, never "set slides 2 and 3 to 5%".
    const next = /\s*(,|,?\s*and\b|&|[-–—]|to\b|through\b)\s*#?(\d{1,3})\b(?![%％]|\s*(?:px|pt|em|rem|usd|eur|gbp|rmb|cny)\b)/iy;
    next.lastIndex = first.index + first[0].length;
    let part: RegExpExecArray | null;
    let sawListSep = false;
    while ((part = next.exec(combinedPrompt))) {
      const isRange = /^(?:[-–—]|to|through)$/i.test(part[1]);
      if (isRange && sawListSep && /^to$/i.test(part[1])) break;
      const current = Number(part[2]);
      if (isRange) addRange(explicitNums, previous, current);
      else {
        sawListSep = true;
        addNum(explicitNums, current);
      }
      previous = current;
    }
  }

  // 3. Semantic page landmarks
  if (/封面|开场白|开场页|\b(?:cover|opening|first|title) slide\b/i.test(combinedPrompt)) {
    let matched = false;
    project.slides.forEach((s, i) => {
      if (s.layoutId === 'cover' || s.templateMeta?.id === 'cover') {
        addNum(explicitNums, i + 1);
        matched = true;
      }
    });
    if (!matched) addNum(explicitNums, 1);
  }
  if (/目录页|目录|\b(?:agenda|contents|toc) slide\b/i.test(combinedPrompt)) {
    project.slides.forEach((s, i) => {
      if (s.layoutId === 'toc' || s.templateMeta?.id === 'toc' || /目录|\b(?:agenda|contents|toc)\b/i.test(s.title)) {
        addNum(explicitNums, i + 1);
      }
    });
  }
  if (/章节页|过渡页/.test(combinedPrompt)) {
    project.slides.forEach((s, i) => {
      if (s.layoutId === 'chapter' || s.templateMeta?.id === 'chapter') {
        addNum(explicitNums, i + 1);
      }
    });
  }
  if (/尾页|封底|最后一页|结尾页|结束页|结束语|收尾页|\b(?:closing|last|final) slide\b/i.test(combinedPrompt)) {
    addNum(explicitNums, project.slides.length);
  }
  if (activeSlideNum) {
    if (/上一页/.test(combinedPrompt)) addNum(explicitNums, activeSlideNum - 1);
    if (/下一页/.test(combinedPrompt)) addNum(explicitNums, activeSlideNum + 1);
    if (/当前页|本页|这一页|这页|该页|此页|当前版式|本版式|这一版|\b(?:this|current|active) (?:slide|page|layout)\b/i.test(combinedPrompt)) {
      addNum(explicitNums, activeSlideNum);
    }
  }

  // 4. Quoted or explicit slide title / template layout name references
  // Require either quotes (`《...》`), length >= 4, or short title (2-3 chars) directly paired with 页/版式
  // so generic words like "总结"/"背景" in a prompt never hijack another slide!
  const quotedTerms = [...combinedPrompt.matchAll(/[《「"]([^》」"]{2,24})[》」"]/g)]
    .map((m) => m[1].trim().toLowerCase())
    .filter(Boolean);
  const promptLower = combinedPrompt.toLowerCase();
  project.slides.forEach((s, idx) => {
    const title = (s.title || '').trim().toLowerCase();
    const tplName = (s.templateMeta?.name || '').trim().toLowerCase();
    const tplId = (s.templateMeta?.id || '').trim().toLowerCase();
    if (title.length >= 4 && promptLower.includes(title)) {
      addNum(explicitNums, idx + 1);
      return;
    }
    if (title.length >= 2 && title.length < 4 && new RegExp(`${escapeRegexLiteral(title)}(?:那|这)?一?(?:页|版式?)`, 'i').test(combinedPrompt)) {
      addNum(explicitNums, idx + 1);
      return;
    }
    if (tplName.length >= 4 && promptLower.includes(tplName)) {
      addNum(explicitNums, idx + 1);
      return;
    }
    if (
      isTemplate &&
      tplId.length >= 3 &&
      new RegExp(`(?:^|[^\\w-])${escapeRegexLiteral(tplId)}(?:$|[^\\w-])`, 'i').test(combinedPrompt)
    ) {
      addNum(explicitNums, idx + 1);
      return;
    }
    if (
      quotedTerms.some(
        (q) => (title.length >= 2 && title.includes(q)) || (tplName.length >= 2 && tplName.includes(q)),
      )
    ) {
      addNum(explicitNums, idx + 1);
    }
  });

  const allowedSlideIds = new Set<string>(tracker?.createdSlideIds ?? []);
  if (explicitNums.size > 0) {
    for (const n of explicitNums) {
      const s = project.slides[n - 1];
      if (s?.id) allowedSlideIds.add(s.id);
    }
    if (tracker?.initialRefSlideId) allowedSlideIds.add(tracker.initialRefSlideId);
    return {
      mode: 'scoped',
      allowedSlideNumbers: explicitNums,
      allowedSlideIds,
      primarySlideNumber: refSlideNum ?? activeSlideNum ?? Math.min(...explicitNums),
    };
  }

  if (activeSlideNum) {
    const activeSlide = project.slides[activeSlideNum - 1];
    if (activeSlide?.id) allowedSlideIds.add(activeSlide.id);
    return {
      mode: 'single-active',
      allowedSlideNumbers: new Set([activeSlideNum]),
      allowedSlideIds,
      primarySlideNumber: activeSlideNum,
    };
  }

  return { mode: 'single-any', maxDistinctSlides: 1 };
}

function checkSlideMutationGuard(
  project: StudioProject,
  params: StudioAgentRunParams,
  tracker: RuntimeTracker,
  slideNum: number,
  slide: StudioSlide | undefined,
): string | null {
  if (params.mode === 'build-deck' && params.incrementalSlideNumbers && params.incrementalSlideNumbers.length > 0) {
    const outlineSlides = project.outline?.slides ?? [];
    const allowedIds = new Set(
      params.incrementalSlideNumbers
        .map((n) => outlineSlides[Math.round(Number(n)) - 1]?.id)
        .filter((id): id is string => Boolean(id)),
    );
    const allowedBySlideId =
      allowedIds.size > 0 && slide ? allowedIds.has(slide.id) : new Set(params.incrementalSlideNumbers).has(slideNum);
    if (allowedBySlideId) {
      return null;
    }
    const allowedDeckNums = resolveIncrementalProjectSlideNumbers(project, params.incrementalSlideNumbers);
    const displayNums = allowedDeckNums.length > 0 ? allowedDeckNums : [...new Set(params.incrementalSlideNumbers)].sort((a, b) => a - b);
    const allowedList = displayNums.map((n) => `P${pad2(n)}`).join('、');
    return `【增量构建保护已拦截】本轮仅允许生成并质检修复新增页面（${allowedList}），严禁修改已有页面 P${pad2(slideNum)}！`;
  }
  if (slide && tracker.createdSlideIds.has(slide.id) && !params.refTarget?.elementPath?.length) return null;
  const scope = resolveChatMutationScope(project, params, tracker);
  if (scope.mode === 'unrestricted') return null;

  const prefix = slideScopePrefix(project);
  const unit = project.kind === 'template' ? '版式' : '页';
  const total = project.slides.length;

  if (scope.mode === 'read-only') {
    return `【只读检查保护已拦截】本轮用户仅要求检查/体检文案，未授权修改页面，禁止擅自改动 ${prefix}${pad2(slideNum)}！请仅通过 audit_deck_copy 汇报问题清单与改法建议，等用户明确同意修改后再执行编辑。`;
  }

  if (scope.mode === 'single-active') {
    if (scope.allowedSlideNumbers.has(slideNum) || (slide && scope.allowedSlideIds.has(slide.id))) {
      return null;
    }
    const primary = scope.primarySlideNumber ?? 1;
    const primaryTitle = project.slides[primary - 1]?.title || `${prefix}${pad2(primary)}`;
    return `【防扩散保护已拦截】用户当前停留在 ${prefix}${pad2(primary)}《${primaryTitle}》，且未明确要求修改全套或其他${unit}，禁止擅自修改 ${prefix}${pad2(slideNum)}。若用户的指令（如“调色 / 换字体 / 改风格”）存在作用域歧义，请立即调用 ask_user 让用户选择「仅调整当前${unit} ${prefix}${pad2(primary)}」或「同步应用到全部 ${total} ${unit}」；若只需局部调整，请仅修改 ${prefix}${pad2(primary)}。`;
  }

  if (scope.mode === 'scoped') {
    if (scope.allowedSlideNumbers.has(slideNum) || (slide && scope.allowedSlideIds.has(slide.id))) {
      return null;
    }
    const allowedList = [...scope.allowedSlideNumbers]
      .sort((a, b) => a - b)
      .slice(0, 8)
      .map((n) => `${prefix}${pad2(n)}`)
      .join('、');
    return `【防扩散保护已拦截】用户本轮仅指定了 ${allowedList}，未要求修改 ${prefix}${pad2(slideNum)}。请仅在指定范围内精修；若认为需要同步应用到其他${unit}，请先调用 ask_user 征求用户确认。`;
  }

  // single-any: allow mutating at most 1 distinct existing slide in this turn
  if (tracker.mutatedSlideIds.size === 0 || (slide && tracker.mutatedSlideIds.has(slide.id))) {
    return null;
  }
  return `【防扩散保护已拦截】用户未明确要求批量修改多${unit}，本轮已修改过 1 ${unit}，禁止继续擅自修改 ${prefix}${pad2(slideNum)}。若需要同步应用到全部 ${total} ${unit}，请先调用 ask_user 向用户确认范围。`;
}

function checkBatchGenerationGuard(
  project: StudioProject,
  params: StudioAgentRunParams,
  tracker: RuntimeTracker,
  targetSlideNumbers: number[],
  opts: { omittedSlideNumbers: boolean; confirmFullRebuild: boolean; hasMissingOrStale: boolean },
): string | null {
  if (params.mode !== 'chat' || params.activeSlideJob || params.recoverSlideJob || project.slides.length === 0) {
    return null;
  }
  const combinedPrompt = [params.userPrompt, ...tracker.extraUserPrompts].join('\n');
  if (!explicitRebuild(combinedPrompt) && targetSlideNumbers.some(n => {
    const s = project.slides.find(sl => sl.id === project.outline?.slides[n - 1]?.id);
    return Boolean(s?.composition || s?.showcase);
  })) {
    const hasShowcaseTarget = targetSlideNumbers.some(n =>
      project.slides.find(sl => sl.id === project.outline?.slides[n - 1]?.id)?.showcase);
    return hasShowcaseTarget
      ? tr('生成会覆盖已有展示原语组件。请用 edit_showcase_block，或明确要求整页重做。')
      : tr('生成会覆盖已有组件。请用 edit_chart，或明确要求整页重做。');
  }
  if (OUTLINE_ONLY_INTENT_RE.test(combinedPrompt)) {
    const count = tracker.insertedOutlineSlideIds.size;
    return count > 0
      ? `【大纲优先保护已拦截】用户本轮明确要求先调整/确认大纲而不直接生页，刚刚通过 patch_outline 新增了 ${count} 页大纲。请立即结束本轮，用简明中文汇总新增大纲页的标题与要点，邀请用户审阅后点击「仅生成这 ${count} 页」或在对话中确认生成。`
      : `【大纲优先保护已拦截】用户本轮明确要求先修改/调整大纲、等待确认后再生成幻灯片，禁止直接调用 generate_slides_batch！请仅使用 patch_outline / write_outline 更新大纲，然后立即结束本轮并邀请用户审阅确认。`;
  }
  const scope = resolveChatMutationScope(project, params, tracker);
  if (scope.mode === 'unrestricted') return null;
  if (scope.mode === 'read-only') {
    return '【只读检查保护已拦截】本轮用户仅要求检查/体检文案，未授权生成或改写任何页面！请仅通过 audit_deck_copy 返回问题清单与建议，等用户确认修改后再执行。';
  }

  const total = project.outline?.slides.length ?? project.slides.length;

  if (opts.omittedSlideNumbers && !opts.hasMissingOrStale) {
    const primary = scope.mode === 'single-active' || scope.mode === 'scoped' ? scope.primarySlideNumber : undefined;
    const focusHint = primary ? `P${pad2(primary)}` : '目标页';
    return `【防全量重做保护已拦截】当前全部 ${total} 页均已生成完毕，且用户未要求重做整套幻灯片，禁止调用不带 slideNumbers 的 generate_slides_batch！若仅做文字/调色/样式微调请改用 read_slide + edit_slide（仅改 ${focusHint}）；若确需重做某一页请传入具体 slideNumbers；若不确定是否应用到全套，请先调用 ask_user 向用户确认。`;
  }

  const wantsResumeMissing = opts.hasMissingOrStale && RESUME_MISSING_INTENT_RE.test(combinedPrompt);
  const slideById = new Map(project.slides.map((s) => [s.id, s]));
  const outlineSlides = project.outline?.slides ?? [];
  const disallowed = targetSlideNumbers.filter((n) => {
    const spec = outlineSlides[n - 1];
    const existing = (spec ? slideById.get(spec.id) : undefined) ?? project.slides[n - 1];
    const isMissingOrIncomplete = !existing || existing.status !== 'done';
    if (isMissingOrIncomplete && wantsResumeMissing) return false;
    if (existing && tracker.createdSlideIds.has(existing.id)) return false;
    // Allow generating ONLY brand-new outline slides inserted via patch_outline in THIS turn
    // (never silently sweep up unrelated historical pending outline slides).
    if (spec && tracker.insertedOutlineSlideIds.has(spec.id)) return false;
    if (scope.mode === 'single-active' || scope.mode === 'scoped') {
      return !(scope.allowedSlideNumbers.has(n) || (existing && scope.allowedSlideIds.has(existing.id)));
    }
    return targetSlideNumbers.length > 1;
  });

  if (disallowed.length > 0) {
    const disallowedList = disallowed
      .slice(0, 8)
      .map((n) => `P${pad2(n)}`)
      .join('、');
    const primary = scope.mode === 'single-active' || scope.mode === 'scoped' ? scope.primarySlideNumber : undefined;
    const focusHint = primary ? `P${pad2(primary)}` : '目标页';
    return `【防全量重做保护已拦截】本次批量生成将覆盖未提及页面（${disallowedList}），但用户未明确要求重做多页或整套幻灯片。局部微调请优先对 ${focusHint} 调用 read_slide + edit_slide；若确实需要重做多页或全套，请先调用 ask_user 让用户确认范围。`;
  }

  return null;
}

function checkDeckScriptsScopeGuard(
  project: StudioProject,
  params: StudioAgentRunParams,
  tracker: RuntimeTracker,
  opts: {
    mode: 'all' | 'missing';
    slideNumbers?: number[];
    preserveEdited: boolean;
  },
): string | null {
  if (project.slides.length === 0) return null;

  const candidateNums = (() => {
    if (opts.slideNumbers && opts.slideNumbers.length > 0) {
      const unique = [...new Set(opts.slideNumbers)]
        .filter((n) => Number.isInteger(n) && n >= 1 && n <= project.slides.length)
        .sort((a, b) => a - b);
      return opts.mode === 'missing'
        ? unique.filter((n) => {
            const s = project.slides[n - 1];
            return Boolean(s && !s.skip && !s.cards?.verbatim?.script?.trim());
          })
        : unique;
    }
    const out: number[] = [];
    for (let i = 0; i < project.slides.length; i += 1) {
      const s = project.slides[i];
      if (s.skip) continue;
      const hasScript = Boolean(s.cards?.verbatim?.script?.trim());
      if (opts.mode === 'missing' && hasScript) continue;
      if (opts.mode === 'all' && opts.preserveEdited && s.cardsEdited && hasScript) continue;
      out.push(i + 1);
    }
    return out;
  })();

  if (params.mode === 'build-deck' && params.incrementalSlideNumbers && params.incrementalSlideNumbers.length > 0) {
    const outlineSlides = project.outline?.slides ?? [];
    const allowedIds = new Set(
      params.incrementalSlideNumbers
        .map((n) => outlineSlides[Math.round(Number(n)) - 1]?.id)
        .filter((id): id is string => Boolean(id)),
    );
    const disallowed = candidateNums.filter((n) => {
      const s = project.slides[n - 1];
      return !(s && allowedIds.has(s.id));
    });
    if (disallowed.length > 0) {
      const list = disallowed.slice(0, 8).map((n) => `P${pad2(n)}`).join('、');
      return `【增量构建保护已拦截】本轮仅允许处理本次新增页面，禁止通过 generate_deck_scripts 改动已有页面（${list}）。`;
    }
    return null;
  }

  const scope = resolveChatMutationScope(project, params, tracker);
  if (scope.mode === 'unrestricted') return null;
  if (scope.mode === 'read-only') {
    return '【只读检查保护已拦截】本轮用户仅要求检查/体检讲稿文案，未授权生成或改写任何讲稿！请仅使用只读检查工具（如 `audit_deck_copy`、`read_slide_scripts`）汇报问题清单与改法建议，待用户确认修改后再执行。';
  }

  const combinedPrompt = [params.userPrompt, ...tracker.extraUserPrompts].join('\n');
  const anchoredToSingle = hasSingleSlideRestriction(combinedPrompt) || SINGLE_PAGE_ANCHOR_RE.test(combinedPrompt);
  const wantsFillMissing =
    opts.mode === 'missing' && !anchoredToSingle && RESUME_MISSING_INTENT_RE.test(combinedPrompt);

  const disallowed = candidateNums.filter((n) => {
    const slide = project.slides[n - 1];
    if (slide && tracker.createdSlideIds.has(slide.id)) return false;
    if (wantsFillMissing && !slide?.cards?.verbatim?.script?.trim()) return false;
    if (scope.mode === 'single-active' || scope.mode === 'scoped') {
      return !(scope.allowedSlideNumbers.has(n) || (slide && scope.allowedSlideIds.has(slide.id)));
    }
    // single-any: allow mutating at most 1 distinct slide in this turn
    return (
      candidateNums.length > 1 ||
      (tracker.mutatedSlideIds.size > 0 && !(slide && tracker.mutatedSlideIds.has(slide.id)))
    );
  });

  if (disallowed.length > 0) {
    const disallowedList = disallowed
      .slice(0, 8)
      .map((n) => `P${pad2(n)}`)
      .join('、');
    const primary = scope.mode === 'single-active' || scope.mode === 'scoped' ? scope.primarySlideNumber : undefined;
    const focusHint = primary ? `P${pad2(primary)}` : '目标页';
    return `【防扩散保护已拦截】本次 generate_deck_scripts 将生成或改写未提及页面的讲稿（${disallowedList}），但用户未明确要求全篇生成或修改多页讲稿。单页/少量页面修改请使用 edit_slide_scripts（仅改 ${focusHint}）或在 generate_deck_scripts 中仅传入允许范围内的 slideNumbers；若不确定是否应用到全篇，请先调用 ask_user 让用户确认范围。`;
  }

  return null;
}

function explicitRebuild(prompt: string): boolean {
  const cnNegative = /(不要|无需|禁止|别).{0,6}(重做|重写|重新生成|重建|换版式)/.test(prompt);
  const enNegative = /\b(?:don['’]t|do not|never|avoid|without|not)\s+(?:do\s+a\s+)?(?:full\s+)?(?:rebuild|regenerate|redo|rewrite|replace\s+layout)\b/i.test(prompt);
  if (cnNegative || enNegative) return false;
  const cnPositive =
    /(重做|重写|重新生成|重建|换版式|更换版式).{0,10}(页|整套|全部|全篇)|(整页|本页|这页|整套|全部|全篇).{0,8}(重做|重写|重新生成|重建|换版式|更换版式)/.test(prompt);
  const enPositive =
    /\b(?:rebuild|regenerate|redo|rewrite)\s+(?:the\s+|this\s+)?(?:(?:whole|entire|full)\s+)?(?:slide|page|deck|presentation|layout)(?:\s+#?\d+)?\b|\b(?:rebuild|regenerate|redo|rewrite)\s+(?:slide|page|layout)\s+#?\d+\b|\bfull\s+(?:slide|page|deck)\s+(?:rewrite|rebuild|regeneration)\b|\b(?:change|switch|replace)\s+(?:the\s+)?layout\s+(?:of|for|on)\s+(?:this\s+|the\s+)?(?:slide|page)\b/i.test(prompt);
  return cnPositive || enPositive;
}

function recordMutatedSlide(tracker: RuntimeTracker, slide?: StudioSlide): void {
  tracker.mutatedSlides = true;
  tracker.dirtySinceLastCheck = true;
  if (slide?.id) tracker.mutatedSlideIds.add(slide.id);
}

function areAllOutlineSlidesDone(project: StudioProject): boolean {
  const outlineSlides = project.outline?.slides;
  if (!outlineSlides || outlineSlides.length === 0) return false;
  if (project.slides.length !== outlineSlides.length) return false;
  const slideById = new Map(project.slides.map((s) => [s.id, s] as const));
  return outlineSlides.every((spec) => {
    const slide = slideById.get(spec.id);
    return Boolean(slide && slide.status === 'done' && !slide.error);
  });
}

function promoteDeckReadyIfCompleted(
  project: StudioProject,
  params: StudioAgentRunParams,
  tracker: RuntimeTracker,
): void {
  if (project.kind === 'template' || params.signal.aborted) return;
  const isExplicitIncremental = Boolean(params.incrementalSlideNumbers && params.incrementalSlideNumbers.length > 0);
  const fullBuildIntent =
    tracker.attemptedFullDeckBuild ||
    (params.mode === 'build-deck' && !isExplicitIncremental) ||
    (tracker.startedWithZeroDoneSlides && tracker.mutatedSlides);
  if (!tracker.builtFullDeck && fullBuildIntent && areAllOutlineSlidesDone(project)) {
    tracker.builtFullDeck = true;
    return;
  }
  if (!tracker.builtFullDeck && tracker.attemptedIncrementalSlideIds.size > 0) {
    const slideById = new Map(project.slides.map((s) => [s.id, s] as const));
    let addedAnyDone = false;
    for (const id of tracker.attemptedIncrementalSlideIds) {
      const s = slideById.get(id);
      if (s && s.status === 'done' && !s.error && !tracker.incrementalBuiltSlideIds.has(id)) {
        tracker.incrementalBuiltSlideIds.add(id);
        addedAnyDone = true;
      }
    }
    const allAttemptedDone = [...tracker.attemptedIncrementalSlideIds].every((id) => {
      const s = slideById.get(id);
      return Boolean(s && s.status === 'done' && !s.error);
    });
    if (addedAnyDone || (!tracker.builtIncrementalSlides && allAttemptedDone)) {
      tracker.incrementalBuiltNumbers.clear();
      for (const n of resolveProjectSlideNumbersByIds(project, tracker.incrementalBuiltSlideIds)) {
        tracker.incrementalBuiltNumbers.add(n);
      }
      if (allAttemptedDone) {
        tracker.builtIncrementalSlides = true;
      }
    }
  }
}

function markTemplateDirtyIfPublished(project: StudioProject): void {
  if (project.kind === 'template' && project.templateDraft?.publishedAt) {
    project.templateDraft.dirtySincePublish = true;
  }
}

function syncSlideOutlineHash(project: StudioProject, slide: StudioSlide): void {
  if (!project.outline) return;
  const spec = project.outline.slides.find((os) => os.id === slide.id);
  if (spec && slide.status === 'done') {
    slide.outlineSpecHash = slideOutlineSpecHash(project.outline.styleId, spec, project.outline.playbookId);
  }
}

function resolveEffectiveBannedWords(): string[] {
  const styleConfig = currentSettings().scriptStyle;
  if (styleConfig?.bannedWords !== undefined) {
    return styleConfig.bannedWords;
  }
  const customStyle = resolveActiveCustomStyle(styleConfig);
  if (customStyle?.bannedWords !== undefined) {
    return customStyle.bannedWords;
  }
  return defaultBannedWords();
}

function runPassiveSlideCopyGuardrail(
  project: StudioProject,
  slides: SlideCopyAuditInput[],
  tracker: RuntimeTracker,
): ReturnType<typeof formatSlideCopyAuditForAgent> | undefined {
  if (project.kind === 'template' || slides.length === 0) return undefined;
  if (tracker.slideCopyAuditShown) {
    tracker.slideCopyAuditResolved = true;
  }
  if (tracker.slideCopyAuditResolved) return undefined;

  const activePb = getDeckPlaybook(project.outline?.playbookId);
  const audit = auditSlideCopy(slides, {
    target: 'slide',
    bannedWords: resolveEffectiveBannedWords(),
    playbookId: activePb.id,
    copyPolicy: activePb.copyPolicy,
  });
  if (audit.highSignalCount <= 0) return undefined;

  const levelAIssues = audit.issues.filter((i) => i.level === 'A');
  if (levelAIssues.length === 0) return undefined;

  tracker.slideCopyAuditShown = true;
  const filteredAudit: OutlineCopyAuditResult = {
    totalIssues: levelAIssues.length,
    highSignalCount: levelAIssues.length,
    needsFix: true,
    issues: levelAIssues,
  };
  return formatSlideCopyAuditForAgent(filteredAudit, 5);
}

async function executeStudioTool(
  call: AgentToolCall,
  params: StudioAgentRunParams,
  recorder: TurnRecorder,
  tracker: RuntimeTracker,
): Promise<AgentToolResultItem> {
  const { host, signal } = params;
  const project = host.project;
  const args = call.args ?? {};

  // Reject truncated/corrupted JSON tool arguments cleanly so the model immediately retries valid JSON
  // instead of executing a partial/empty tool call.
  if (typeof args._rawArgs === 'string') {
    return {
      callId: call.id,
      name: call.name,
      output: {
        ok: false,
        error: `工具 ${call.name} 的 JSON 参数解析失败（可能被截断或存在非法转义字符），请重新以合法 JSON 格式调用。原始片段前缀：${args._rawArgs.slice(0, 120)}`,
      },
    };
  }

  // Reject non-script tools in script-only runs as defense in depth across every engine.
  if (isScriptOnlyAgentRun(project, params.chatChannel, params.scriptOnlyMode) && !SCRIPT_ONLY_TOOL_NAMES.has(call.name)) {
    return {
      callId: call.id,
      name: call.name,
      output: {
        ok: false,
        error: `当前处于「讲稿助手」专用模式，禁止调用版面/大纲工具 \`${call.name}\`。请仅使用讲稿相关工具（${[...SCRIPT_ONLY_TOOL_NAMES].join(tr('、'))}）。`,
      },
    };
  }

  // 1. update_todos updates checklist directly without adding a tool pill row
  if (call.name === 'update_todos') {
    const rawTodos = Array.isArray(args.todos) ? (args.todos as StudioAgentTodo[]) : [];
    recorder.setTodos(rawTodos);
    return {
      callId: call.id,
      name: call.name,
      output: { ok: true, count: rawTodos.length },
    };
  }

  // 2. ask_user records interactive options step and signals loop stop
  if (call.name === 'ask_user') {
    const question = String(args.question || '').trim() || tr('请确认您的偏好：');
    const detail = typeof args.detail === 'string' && args.detail.trim() ? args.detail.trim() : undefined;
    const options = Array.isArray(args.options)
      ? args.options
          .map((o) => normalizeAskOption(o))
          .filter((s) => Boolean(s) && s !== '[object Object]')
          .slice(0, 5)
      : [];
    recorder.addAsk(question, options, detail);
    tracker.askedUser = true;
    return {
      callId: call.id,
      name: call.name,
      output: { ok: true, status: 'awaiting_user_response' },
    };
  }

  // 3. Unified read-only guard: block ALL non-read-only tools when the user only requested copy inspection.
  if (!isReadOnlyStudioTool(call.name)) {
    const entryScope = resolveChatMutationScope(project, params, tracker);
    if (
      params.refTarget?.elementPath?.length &&
      !POINT_EDIT_TOOL_NAMES.has(call.name) &&
      !(call.name === 'manage_slides' && args.action === 'step_delta')
    ) {
      return {
        callId: call.id,
        name: call.name,
        output: { ok: false, error: tr('【防扩散保护】指哪改哪仅允许修改选中页面的内容，请使用 edit_slide。') },
      };
    }
    if (params.refTarget?.blockId) {
      const refSlide = project.slides[params.refTarget.slideIndex];
      const expectedBlockTool = refSlide?.showcase && !refSlide.composition ? 'edit_showcase_block' : 'edit_chart';
      if (![expectedBlockTool, 'check_deck_layout'].includes(call.name)) {
        return {
          callId: call.id,
          name: call.name,
          output: { ok: false, error: tr('选中了受管组件，仅可通过 {0} 修改。', expectedBlockTool) },
        };
      }
    }
    if (entryScope.mode === 'read-only') {
      if (entryScope.reason === 'missing-point-target') {
        return { callId: call.id, name: call.name, output: { ok: false, error: tr('选中的页面已不存在，请重新选择。') } };
      }
      const scriptOnly = isScriptOnlyAgentRun(project, params.chatChannel, params.scriptOnlyMode);
      return {
        callId: call.id,
        name: call.name,
        output: {
          ok: false,
          error: scriptOnly
            ? `【只读检查保护已拦截】本轮用户仅要求检查/体检讲稿文案，未授权执行修改工具 \`${call.name}\`！请仅使用只读检查工具（如 \`audit_deck_copy\`、\`read_slide_scripts\`）汇报问题清单与改法建议，待用户明确同意修改后再执行编辑。`
            : `【只读检查保护已拦截】本轮用户仅要求检查/体检文案，未授权执行修改工具 \`${call.name}\`！请仅使用只读检查工具（如 \`audit_deck_copy\`、\`read_slide\`、\`read_slide_scripts\`）汇报问题清单与改法建议，待用户明确同意修改后再执行编辑。`,
        },
      };
    }
  }

  const initialMeta = describeToolStart(call, project);
  const stepId = recorder.startTool(call.name, initialMeta.title, {
    detail: initialMeta.detail,
    slideIndex: initialMeta.slideIndex,
  });

  const resolveVisibleRecords = async (): Promise<LibraryAssetRecord[]> => {
    if (host.getVisibleLibraryRecords) {
      return host.getVisibleLibraryRecords();
    }
    if (host.getVisibleLibraryRecordsSync) {
      return host.getVisibleLibraryRecordsSync();
    }
    if (params.visibleLibraryRecords) {
      return params.visibleLibraryRecords;
    }
    return listVisibleAssetRecordsForWiki(project.wikiId ?? null);
  };

  const materializeLibraryAssetForAgent = async (
    assetId: string,
  ): Promise<{ assetRelPath: string; asset: LibraryAssetRecord } | null> => {
    if (host.materializeLibraryAsset) {
      return host.materializeLibraryAsset(assetId);
    }
    if (!isSafeAssetId(assetId)) return null;
    const records = await resolveVisibleRecords();
    const rec = records.find((r) => r.id === assetId && isAssetVisibleForWiki(r, project.wikiId ?? null));
    if (!rec) return null;
    const blobPath = assetBlobAbsPath(rec.sha256, rec.ext);
    if (!existsSync(blobPath)) return null;
    const assetsDir = studioAssetsDir(project.id);
    await mkdir(assetsDir, { recursive: true });
    const fileName = `lib-${rec.id.slice(4, 12)}-${rec.sha256.slice(0, 8)}.${rec.ext}`;
    const destAbs = path.join(assetsDir, fileName);
    if (!existsSync(destAbs)) {
      await copyFile(blobPath, destAbs);
    }
    return { assetRelPath: `assets/${fileName}`, asset: rec };
  };

  const resolveSlideHtmlAssetsStrict = async (html: string): Promise<ResolveSlideAssetsResult> => {
    if (!html || (!/asset:\/\//i.test(html) && !/data-studio-icon/i.test(html))) {
      return {
        html,
        materializedAssetIds: [],
        inlinedIconIds: [],
        preservedIconIds: [],
        invalidAssetIds: [],
        warnings: [],
        changed: false,
      };
    }
    if (host.resolveAndMaterializeSlideHtml) {
      return host.resolveAndMaterializeSlideHtml(html, 'strict');
    }
    const visibleRecords = await resolveVisibleRecords();
    return resolveAndMaterializeSlideAssets(html, {
      visibleRecords,
      activeWikiId: project.wikiId ?? null,
      mode: 'strict',
      materializeAsset: materializeLibraryAssetForAgent,
    });
  };

  const formatInvalidAssetRefsError = (invalids: InvalidAssetRefInfo[]): string => {
    const details = invalids.map((item) => {
      const reasonText =
        item.reason === 'out-of-scope'
          ? tr('超出当前项目可见范围')
          : item.reason === 'invalid-format'
            ? item.usage === 'studio-icon'
              ? tr('格式无效（应为 ast_ 或 builtin:ri- 开头的合法 ID）')
              : tr('格式无效（应为 ast_ 开头的合法 ID）')
            : item.reason === 'materialize-failed'
              ? tr('物化失败或原文件缺失')
              : item.assetId.toLowerCase().startsWith('builtin:')
                ? tr('在内置图标集中不存在')
                : tr('在资源库中不存在');
      const sug =
        item.suggestions.length > 0
          ? tr('；相近可用 ID：{0}', item.suggestions.join(tr('、')))
          : tr('；请先调用 search_asset_library 查询真实 assetId');
      return `${item.usage === 'studio-icon' ? `data-studio-icon="${item.assetId}"` : `asset://${item.assetId}`}（${reasonText}${sug}）`;
    });
    return `【资源库引用校验失败，已拦截写入】检测到无效或越界的资源库引用：${details.join('；')}。请改用 search_asset_library 核实后的真实 assetId 重试。`;
  };

  const normalizeOutlineSlideAssetRefs = (
    rawAssetRefs: unknown,
    visibleRecords: LibraryAssetRecord[],
    slideLabel: string,
    warningsOut: string[],
  ): StudioOutlineSlideAssetRef[] | undefined => {
    if (rawAssetRefs === undefined || rawAssetRefs === null) return undefined;
    const coerced = coerceJsonArg<unknown[]>(rawAssetRefs, 'array');
    if (!coerced) {
      warningsOut.push(tr('{0}: assetRefs 格式无效（需为对象数组）', slideLabel));
      return undefined;
    }
    const visibleById = new Map<string, LibraryAssetRecord>();
    for (const rec of visibleRecords) {
      if (isAssetVisibleForWiki(rec, project.wikiId ?? null)) {
        visibleById.set(rec.id, rec);
      }
    }
    const roleSet = new Set<string>(VALID_OUTLINE_ASSET_ROLES);
    const out: StudioOutlineSlideAssetRef[] = [];
    const seen = new Set<string>();
    for (const entry of coerced) {
      if (!entry || typeof entry !== 'object') continue;
      const obj = entry as Record<string, unknown>;
      const rawId = String(obj.assetId || '')
        .trim()
        .replace(/^asset:\/\//i, '')
        .split(/[?#]/)[0]
        .toLowerCase();
      if (!rawId || seen.has(rawId)) continue;
      if (!isSafeAssetId(rawId)) {
        const sug = findClosestAssetIds(rawId, [...visibleById.values()], 3);
        warningsOut.push(
          tr('{0}: assetId "{1}" 格式无效{2}', slideLabel, rawId, sug.length ? tr('（相近真实 ID：{0}）', sug.join(tr('、'))) : ''),
        );
        continue;
      }
      const rec = visibleById.get(rawId);
      if (!rec) {
        const sug = findClosestAssetIds(rawId, [...visibleById.values()], 3);
        warningsOut.push(
          tr('{0}: assetId "{1}" 不存在或超出当前项目可见范围{2}', slideLabel, rawId, sug.length ? tr('（相近真实 ID：{0}）', sug.join(tr('、'))) : ''),
        );
        continue;
      }
      seen.add(rawId);
      const rawRole = String(obj.role || '').trim();
      const defaultRole: StudioOutlineAssetRole =
        rec.kind === 'logo'
          ? 'logo'
          : rec.kind === 'icon'
            ? 'icon'
            : rec.kind === 'product'
              ? 'screenshot'
              : 'hero';
      const role: StudioOutlineAssetRole = roleSet.has(rawRole)
        ? (rawRole as StudioOutlineAssetRole)
        : defaultRole;
      const note = typeof obj.note === 'string' && obj.note.trim() ? obj.note.trim().slice(0, 60) : undefined;
      out.push({
        assetId: rawId,
        role,
        ...(typeof obj.required === 'boolean' ? { required: obj.required } : {}),
        ...(note ? { note } : {}),
      });
    }
    return out.length > 0 ? out : undefined;
  };

  try {
    switch (call.name) {
      case 'list_design_sources': {
        const sources = project.designSources ?? [];
        const pageOffset = Math.max(0, Math.floor(Number(args.pageOffset) || 0));
        const rawPageLimit = Number(args.pageLimit);
        const explicitPageLimit =
          Number.isFinite(rawPageLimit) && rawPageLimit > 0 ? Math.floor(rawPageLimit) : undefined;
        const maxChars = params.mcpToolMaxChars && params.mcpToolMaxChars > 0 ? params.mcpToolMaxChars : 0;
        const uploadedImages = (project.uploadedImages ?? []).map((img) => ({
          name: img.name,
          assetRelPath: img.assetRelPath,
          isLogo: Boolean(img.isLogo),
        }));

        const buildPayload = (compact: boolean, limitPerSource?: number) => {
          const mappedSources = sources.map((s) => {
            const allPages = s.pagesSummary ?? [];
            const start = Math.min(pageOffset, allPages.length);
            const sliced =
              limitPerSource !== undefined ? allPages.slice(start, start + limitPerSource) : allPages.slice(start);
            const titleMax = allPages.length > 40 ? 16 : 24;
            const pagesSummary = compact
              ? sliced.map((p) => ({
                  page: p.page,
                  title: (p.title || '').trim().slice(0, titleMax),
                }))
              : sliced;
            const omittedPages = Math.max(0, allPages.length - (start + pagesSummary.length));
            const assets = s.extractedAssets ?? [];
            return {
              id: s.id,
              kind: s.kind,
              name: s.name,
              pageCount: s.pageCount,
              isClaudeDesign: Boolean(s.isClaudeDesign),
              extractedAssets: compact ? assets.slice(0, 12) : assets,
              ...(compact && assets.length > 12 ? { extractedAssetsTotal: assets.length } : {}),
              ...(s.importWarnings && s.importWarnings.length > 0 ? { importWarnings: s.importWarnings } : {}),
              pagesSummary,
              ...(compact || omittedPages > 0 || start > 0
                ? {
                    pagesCompacted: compact,
                    returnedPages: pagesSummary.length,
                    totalPages: allPages.length,
                    ...(omittedPages > 0 ? { nextPageOffset: start + pagesSummary.length } : {}),
                  }
                : {}),
            };
          });
          return {
            ok: true as const,
            sources: mappedSources,
            uploadedImages,
            ...(compact
              ? {
                  hint: '为避免超长目录撑爆工具上下文，已省略每页摘录；可传 pageOffset / pageLimit 分页查看，或直接调用 inspect_design_source 按页码查看高清图/源码。',
                }
              : {}),
          };
        };

        const shouldAutoCompact = maxChars > 0 && sources.some((s) => (s.pagesSummary?.length ?? 0) > 20);
        let output = buildPayload(shouldAutoCompact, explicitPageLimit);
        if (maxChars > 0 && JSON.stringify(output).length > maxChars) {
          output = buildPayload(true, explicitPageLimit);
          let cap = explicitPageLimit ?? Math.max(...sources.map((s) => (s.pagesSummary?.length ?? 0)), 1);
          while (JSON.stringify(output).length > maxChars && cap > 0) {
            cap = cap <= 5 ? 0 : Math.max(5, Math.floor(cap * 0.65));
            output = buildPayload(true, cap);
          }
        }

        recorder.updateTool(
          stepId,
          {
            status: 'done',
            title: tr('读取设计源文档目录'),
            detail: sources.length > 0 ? tr('共 {0} 份设计源', sources.length) : tr('暂未导入 PDF/HTML 设计文档'),
          },
          true,
        );
        return {
          callId: call.id,
          name: call.name,
          output,
        };
      }

      case 'inspect_design_source': {
        const sourceId = String(args.sourceId || '').trim();
        const pageNumber = Math.max(1, Math.round(Number(args.pageNumber) || 1));
        const includeScreenshot = args.includeScreenshot !== false;
        if (!host.inspectDesignSource) {
          recorder.updateTool(stepId, { status: 'error', detail: tr('当前环境不支持设计源读取') }, true);
          return { callId: call.id, name: call.name, output: { ok: false, error: tr('当前运行环境不支持 inspect_design_source') } };
        }
        const inspected = await host.inspectDesignSource(sourceId, pageNumber, includeScreenshot);
        const ok = inspected.output.ok !== false;
        recorder.updateTool(
          stepId,
          {
            status: ok ? 'done' : 'error',
            title: tr('分析设计源第 {0} 页', pageNumber),
            detail: ok
              ? `${String(inspected.output.sourceName || sourceId)}${inspected.image ? (' ' + tr('· 已附视觉截图')) : ''}`
              : String(inspected.output.error || tr('读取失败')),
          },
          true,
        );
        return {
          callId: call.id,
          name: call.name,
          output: inspected.output,
          ...(inspected.image ? { image: inspected.image } : {}),
        };
      }

      case 'read_template_spec': {
        const draft = project.templateDraft;
        const includeBody = args.includeBody !== false;
        const rawSection = typeof args.section === 'string' ? args.section.trim() : 'all';
        const section: 'all' | 'styleMd' | 'shellHtml' =
          rawSection === 'styleMd' || rawSection === 'shellHtml' ? rawSection : 'all';
        const offset = Math.max(0, Math.floor(Number(args.offset) || 0));
        const rawMaxChars = Number(args.maxChars);
        const requestedMaxChars = Number.isFinite(rawMaxChars) && rawMaxChars > 0 ? Math.floor(rawMaxChars) : undefined;
        const mcpCap = params.mcpToolMaxChars && params.mcpToolMaxChars > 0 ? params.mcpToolMaxChars : 0;

        const fullLayouts = project.slides.map((s, idx) => ({
          slideNumber: idx + 1,
          id: s.templateMeta?.id || s.layoutId,
          name: s.templateMeta?.name || s.title,
          usage: s.templateMeta?.usage || '',
          capacity: s.templateMeta?.capacity || '',
          images: s.templateMeta?.images || tr('无'),
        }));

        const styleMdFull = draft?.styleMd ?? '';
        const shellHtmlFull = draft?.shellHtml ?? '';
        const specMeta = {
          hasStyleMd: Boolean(styleMdFull.trim()),
          styleMdChars: styleMdFull.length,
          hasShellHtml: Boolean(shellHtmlFull.trim()),
          shellHtmlChars: shellHtmlFull.length,
        };

        const needsBounded =
          Boolean(draft) &&
          (mcpCap > 0 || !includeBody || section !== 'all' || offset > 0 || requestedMaxChars !== undefined);

        let output: Record<string, unknown>;
        if (!draft || !needsBounded) {
          output = {
            ok: true,
            ...specMeta,
            draft: draft ? { ...draft } : null,
            layouts: fullLayouts,
          };
        } else {
          const compactLayouts = fullLayouts.map((l) => ({
            slideNumber: l.slideNumber,
            id: l.id,
            name: l.name,
          }));
          let chosenLayouts: unknown[] = fullLayouts;
          const makeEnvelope = (
            nextStyleMd: string,
            nextShellHtml: string,
            extra: Record<string, unknown>,
          ): Record<string, unknown> => ({
            ok: true,
            ...specMeta,
            draft: {
              ...draft,
              styleMd: nextStyleMd,
              shellHtml: nextShellHtml,
            },
            layouts: chosenLayouts,
            ...extra,
          });

          if (!includeBody) {
            output = makeEnvelope('', '', {
              bodyOmitted: true,
              hint: '已省略 styleMd 与 shellHtml 正文；如需查看请传 includeBody: true 或指定 section: "styleMd" | "shellHtml"。',
            });
          } else {
            // Check if full payload already fits within budget when section === 'all' & offset === 0 & no requestedMaxChars
            const fullCandidate = makeEnvelope(styleMdFull, shellHtmlFull, {});
            if (
              section === 'all' &&
              offset === 0 &&
              !requestedMaxChars &&
              (mcpCap === 0 || JSON.stringify(fullCandidate).length <= mcpCap)
            ) {
              output = fullCandidate;
            } else {
              const emptyCandidate = makeEnvelope('', '', {
                truncated: true,
                styleMdTruncated: true,
                shellHtmlTruncated: true,
                hint: '设计规范正文已按上下文预算截断；如需精读请传 section: "styleMd" | "shellHtml" 与 offset / maxChars 分段读取。',
              });
              if (mcpCap > 0 && JSON.stringify(emptyCandidate).length > Math.floor(mcpCap * 0.65)) {
                chosenLayouts = compactLayouts;
              }
              const baseLen = JSON.stringify(
                makeEnvelope('', '', {
                  truncated: true,
                  styleMdTruncated: true,
                  shellHtmlTruncated: true,
                  hint: '设计规范正文已按上下文预算截断；如需精读请传 section: "styleMd" | "shellHtml" 与 offset / maxChars 分段读取。',
                }),
              ).length;
              const availableJsonChars = mcpCap > 0 ? Math.max(240, mcpCap - baseLen - 80) : 12_000;
              let bodyBudget = requestedMaxChars
                ? Math.min(requestedMaxChars, Math.max(200, Math.floor(availableJsonChars / 1.15)))
                : Math.max(200, Math.floor(availableJsonChars / 1.25));

              const buildSliced = (budget: number): Record<string, unknown> => {
                if (section === 'styleMd') {
                  const slice = sliceAtNewlineBoundary(styleMdFull, offset, budget);
                  const styleTrunc = offset + slice.length < styleMdFull.length;
                  return makeEnvelope(slice, '', {
                    section: 'styleMd',
                    offset,
                    truncated: styleTrunc || shellHtmlFull.length > 0,
                    styleMdTruncated: styleTrunc,
                    ...(styleTrunc ? { nextOffset: offset + slice.length } : {}),
                  });
                }
                if (section === 'shellHtml') {
                  const slice = sliceAtNewlineBoundary(shellHtmlFull, offset, budget);
                  const shellTrunc = offset + slice.length < shellHtmlFull.length;
                  return makeEnvelope('', slice, {
                    section: 'shellHtml',
                    offset,
                    truncated: shellTrunc || styleMdFull.length > 0,
                    shellHtmlTruncated: shellTrunc,
                    ...(shellTrunc ? { nextOffset: offset + slice.length } : {}),
                  });
                }
                const styleBudget = Math.max(120, Math.floor(budget * 0.6));
                const shellBudget = Math.max(80, budget - styleBudget);
                const styleSlice = sliceAtNewlineBoundary(styleMdFull, offset, styleBudget);
                const shellSlice = sliceAtNewlineBoundary(shellHtmlFull, 0, shellBudget);
                const styleTrunc = offset + styleSlice.length < styleMdFull.length;
                const shellTrunc = shellSlice.length < shellHtmlFull.length;
                const anyTrunc = styleTrunc || shellTrunc;
                return makeEnvelope(styleSlice, shellSlice, {
                  ...(anyTrunc
                    ? {
                        truncated: true,
                        styleMdTruncated: styleTrunc,
                        shellHtmlTruncated: shellTrunc,
                        hint: '设计规范正文已按上下文预算截断；如需精读请传 section: "styleMd" | "shellHtml" 与 offset / maxChars 分段读取。',
                      }
                    : {}),
                });
              };

              output = buildSliced(bodyBudget);
              while (mcpCap > 0 && JSON.stringify(output).length > mcpCap && bodyBudget > 160) {
                bodyBudget = Math.floor(bodyBudget * 0.72);
                output = buildSliced(bodyBudget);
              }
            }
          }
        }

        recorder.updateTool(
          stepId,
          {
            status: 'done',
            title: tr('读取当前模板设计规范'),
            detail: draft ? tr('{0} · {1} 个版式', draft.name, project.slides.length) : tr('尚未保存设计规范'),
          },
          true,
        );
        return {
          callId: call.id,
          name: call.name,
          output,
        };
      }

      case 'save_template_spec': {
        if (project.kind === 'template' && project.slides.length > 0 && params.mode === 'chat') {
          const scope = resolveChatMutationScope(project, params, tracker);
          if (scope.mode !== 'unrestricted') {
            const primary =
              scope.mode === 'single-active' || scope.mode === 'scoped' ? scope.primarySlideNumber : undefined;
            const focusLabel = primary ? `L${pad2(primary)}` : tr('当前版式');
            const errMsg = `【防扩散保护已拦截】当前模板已有 ${project.slides.length} 个版式，修改全局色板/规范属于全套视觉变更，但用户未明确说明要改动整套模板。请先调用 ask_user 让用户确认是「仅调整当前版式 ${focusLabel}」还是「更新整套模板规范并同步全部 ${project.slides.length} 个版式」。`;
            recorder.updateTool(stepId, { status: 'error', detail: tr('已拦截未经确认的全局模板规范修改') }, true);
            return { callId: call.id, name: call.name, output: { ok: false, error: errMsg } };
          }
        }
        const prev = project.templateDraft;
        const name = String(args.name || prev?.name || project.title || tr('自定义模板')).trim();
        const vibe = String(args.vibe || prev?.vibe || tr('自定义提取设计系统')).trim();
        const suitableFor = String(args.suitableFor || prev?.suitableFor || tr('通用汇报与方案展示')).trim();
        const accentColor = String(args.accentColor || prev?.accentColor || '#1A56C2').trim();
        const pageBg = String(args.pageBg || prev?.pageBg || '#FFFFFF').trim();
        const palette = Array.isArray(args.palette)
          ? args.palette.map((c) => String(c).trim()).filter(Boolean)
          : prev?.palette?.length
            ? prev.palette
            : [accentColor, pageBg];
        const dnaSummary = String(args.dnaSummary || prev?.dnaSummary || '').trim();
        const styleMd = String(args.styleMd || prev?.styleMd || '').trim();
        const rawShell = restoreRedactedSlideHtml(String(args.shellHtml || prev?.shellHtml || '').trim(), project.id);
        const unresolvedShellTokens = findUnresolvedRedactedTokens(rawShell);
        if (unresolvedShellTokens.length > 0) {
          recorder.updateTool(stepId, { status: 'error', detail: tr('shellHtml 存在未还原的折叠资源占位符') }, true);
          return {
            callId: call.id,
            name: call.name,
            output: {
              ok: false,
              error: tr('shellHtml 包含无法还原的折叠占位符（{0}），请重新读取后再保存。', unresolvedShellTokens.slice(0, 3).join(', ')),
            },
          };
        }
        const shellHtml = rawShell ? sanitizeSectionHtml(extractCleanSectionOnly(rawShell, rawShell)) : '';
        const sampleTextTokens = Array.isArray(args.sampleTextTokens)
          ? args.sampleTextTokens.map((t) => String(t).trim()).filter(Boolean)
          : prev?.sampleTextTokens ?? ['品牌名称', 'BRAND NAME', '智能运营平台'];
        const keepTextTokens = Array.isArray(args.keepTextTokens)
          ? args.keepTextTokens.map((t) => String(t).trim()).filter(Boolean)
          : prev?.keepTextTokens ?? ['目录', 'CONTENTS', 'THANK YOU'];

        let nextThemeOverrides = prev?.themeOverrides ? { ...prev.themeOverrides } : undefined;
        if (nextThemeOverrides) {
          if (args.accentColor) delete nextThemeOverrides['--accent'];
          if (args.pageBg) delete nextThemeOverrides['--bg'];
          if (Array.isArray(args.palette)) {
            delete nextThemeOverrides['--accent-deep'];
            delete nextThemeOverrides['--surface'];
          }
          if (Object.keys(nextThemeOverrides).length === 0) nextThemeOverrides = undefined;
        }

        project.templateDraft = {
          ...(prev ?? {}),
          name,
          vibe,
          suitableFor,
          accentColor,
          pageBg,
          palette,
          themeOverrides: nextThemeOverrides,
          dnaSummary,
          styleMd,
          shellHtml,
          sampleTextTokens,
          keepTextTokens,
          ...(prev?.publishedAt ? { dirtySincePublish: true } : {}),
        };
        project.title = name;
        if (project.phase === 'intake') project.phase = 'outline';
        if (project.slides.length > 0) {
          await host.writeDeckAndSyncCanvas('reload');
        } else {
          await host.saveProject();
        }
        await host.emitStateChanged();
        tracker.wroteOutline = true;

        recorder.updateTool(
          stepId,
          {
            status: 'done',
            title: tr('写入模板设计规范《{0}》', name),
            detail: tr('主色 {0} · 底色 {1} · style.md {2} 字', accentColor, pageBg, styleMd.length),
          },
          true,
        );
        return {
          callId: call.id,
          name: call.name,
          output: {
            ok: true,
            name,
            accentColor,
            pageBg,
            palette,
            hasShellHtml: Boolean(shellHtml),
            styleMdChars: styleMd.length,
          },
        };
      }

      case 'save_template_layout': {
        const layoutId = String(args.layoutId || '').trim() || `layout-${pad2(project.slides.length + 1)}`;
        const layoutName = String(args.layoutName || layoutId).trim();
        const usage = String(args.usage || tr('通用内容版式')).trim();
        const capacity = String(args.capacity || tr('按卡片容量控制字数')).trim();
        const images = String(args.images || tr('无')).trim();
        const rawHtml = restoreRedactedSlideHtml(String(args.sectionHtml || '').trim(), project.id);
        const unresolvedTokens = findUnresolvedRedactedTokens(rawHtml);
        if (unresolvedTokens.length > 0) {
          recorder.updateTool(stepId, { status: 'error', detail: tr('存在未还原的折叠资源占位符') }, true);
          return {
            callId: call.id,
            name: call.name,
            output: {
              ok: false,
              error: tr('sectionHtml 包含无法还原的折叠占位符（{0}），请重新调用 read_slide 或改用 edit_slide 局部编辑，避免覆盖原图/SVG。', unresolvedTokens.slice(0, 3).join(', ')),
            },
          };
        }
        const sanitizedSectionHtml = sanitizeSectionHtml(extractCleanSectionOnly(rawHtml, ''));
        if (!sanitizedSectionHtml) {
          recorder.updateTool(stepId, { status: 'error', detail: tr('缺少合法的 <section> HTML') }, true);
          return { callId: call.id, name: call.name, output: { ok: false, error: tr('sectionHtml 必须包含完整的 <section>...</section>') } };
        }

        const requestedSlideNum = Math.round(Number(args.slideNumber) || 0);
        let targetIdx =
          requestedSlideNum >= 1 && requestedSlideNum <= project.slides.length
            ? requestedSlideNum - 1
            : project.slides.findIndex((s) => (s.templateMeta?.id || s.layoutId) === layoutId);

        const usedSlotIds = new Set<string>();
        for (let i = 0; i < project.slides.length; i += 1) {
          if (i === targetIdx) continue;
          for (const existingId of collectImageSlotIds(project.slides[i].sectionHtml)) {
            usedSlotIds.add(existingId);
          }
        }
        const sectionHtml = normalizeTemplateImageSlotIds(sanitizedSectionHtml, layoutId, usedSlotIds);

        const meta: TemplateSlideLayoutMeta = { id: layoutId, name: layoutName, usage, capacity, images };
        const isUpdate = targetIdx >= 0;

        if (isUpdate) {
          const existing = project.slides[targetIdx];
          const scopeErr =
            existing.status === 'error'
              ? null
              : checkSlideMutationGuard(project, params, tracker, targetIdx + 1, existing);
          if (scopeErr) {
            recorder.updateTool(stepId, { status: 'error', detail: tr('防扩散保护拦截 L{0}', pad2(targetIdx + 1)) }, true);
            return { callId: call.id, name: call.name, output: { ok: false, error: scopeErr } };
          }
          host.pushRevision(existing, tr('Agent 更新版式 {0}', layoutId));
          existing.layoutId = layoutId;
          existing.title = layoutName;
          existing.chapter = tr('模板版式');
          existing.conclusion = usage;
          existing.status = 'done';
          existing.error = undefined;
          existing.sectionHtml = sectionHtml;
          existing.templateMeta = meta;
          recordMutatedSlide(tracker, existing);
        } else {
          targetIdx = project.slides.length;
          const created: StudioSlide = {
            id: `tpl-${Date.now().toString(36)}-${targetIdx + 1}`,
            layoutId,
            chapter: tr('模板版式'),
            title: layoutName,
            conclusion: usage,
            status: 'done',
            sectionHtml,
            budgetSec: 60,
            templateMeta: meta,
          };
          project.slides.push(created);
          tracker.createdSlideIds.add(created.id);
          recordMutatedSlide(tracker, created);
        }

        markTemplateDirtyIfPublished(project);
        project.phase = 'ready';
        await host.writeDeckAndSyncCanvas(isUpdate ? 'single' : 'reload', targetIdx);
        host.focusSlide(targetIdx);
        await host.emitStateChanged();

        recorder.updateTool(
          stepId,
          {
            status: 'done',
            title: tr('{0}模板版式 L{1}（{2}）', isUpdate ? tr('更新') : tr('新增'), pad2(targetIdx + 1), layoutName),
            detail: `@layout ${layoutId}`,
            slideIndex: targetIdx,
          },
          true,
        );
        return {
          callId: call.id,
          name: call.name,
          output: {
            ok: true,
            slideNumber: targetIdx + 1,
            layoutId,
            totalLayouts: project.slides.length,
          },
        };
      }

      case 'generate_template_layouts_batch': {
        const draft = project.templateDraft;
        if (!draft || !draft.styleMd.trim()) {
          recorder.updateTool(stepId, { status: 'error', detail: tr('请先调用 save_template_spec 保存设计规范') }, true);
          return {
            callId: call.id,
            name: call.name,
            output: { ok: false, error: tr('请先调用 save_template_spec 写入模板色板、styleMd 与 shellHtml，再批量生成版式。') },
          };
        }
        if (!host.generateTemplateLayout) {
          recorder.updateTool(stepId, { status: 'error', detail: tr('当前环境不支持批量生成模板版式') }, true);
          return { callId: call.id, name: call.name, output: { ok: false, error: tr('当前运行环境不支持 generate_template_layouts_batch') } };
        }

        const parsedBatch = parseTemplateBatchLayoutsInput(args);
        if (!parsedBatch.ok) {
          recorder.updateTool(
            stepId,
            {
              status: 'error',
              detail: parsedBatch.nullCount
                ? tr('layouts 参数含 {0}/{1} 个空项，需改传 layoutsJson', parsedBatch.nullCount, parsedBatch.totalCount)
                : tr('版式清单参数校验失败'),
            },
            true,
          );
          return {
            callId: call.id,
            name: call.name,
            output: { ok: false, error: parsedBatch.error },
          };
        }
        const incomingPlanned = parsedBatch.layouts;

        const existingByLayout = new Map(project.slides.map((s) => [s.templateMeta?.id || s.layoutId, s]));
        const incomingById = new Map(incomingPlanned.map((l) => [l.id, l]));
        const hasActiveChunkedTemplate =
          project.slides.some((s) => s.status === 'generating') ||
          Boolean(tracker.partialTemplateReplacement && tracker.partialTemplateReplacement.size > 0);
        // Preserve the full ordered layout plan even if a continuation call only passes remaining subset IDs.
        let planned: PlannedTemplateLayoutSpec[] = incomingPlanned;
        if (
          hasActiveChunkedTemplate &&
          tracker.plannedTemplateLayouts &&
          incomingPlanned.length < tracker.plannedTemplateLayouts.length &&
          incomingPlanned.every((l) => tracker.plannedTemplateLayouts!.some((orig) => orig.id === l.id))
        ) {
          planned = tracker.plannedTemplateLayouts.map((orig) => incomingById.get(orig.id) ?? orig);
        } else if (
          project.slides.some((s) => s.status === 'generating') &&
          incomingPlanned.length < project.slides.length &&
          incomingPlanned.every((l) => existingByLayout.has(l.id))
        ) {
          planned = project.slides.map((s) => {
            const id = s.templateMeta?.id || s.layoutId;
            return (
              incomingById.get(id) ?? {
                id,
                name: s.templateMeta?.name || s.title || id,
                usage: s.templateMeta?.usage || s.conclusion || tr('通用内容版式'),
                capacity: s.templateMeta?.capacity || tr('控制文案不溢出 1920×1080 容器'),
                images: s.templateMeta?.images || tr('无'),
                structureNotes: s.templateMeta?.usage || s.conclusion || '',
              }
            );
          });
        }

        const availableAssets = Array.from(
          new Set([
            ...(project.designSources ?? []).flatMap((s) => s.extractedAssets ?? []),
            ...(project.uploadedImages ?? []).map((u) => u.assetRelPath),
          ]),
        );

        const total = planned.length;
        const extraInstruction = typeof args.extraInstruction === 'string' ? args.extraInstruction.trim() : undefined;
        // Regenerate an existing draft off-canvas, UNLESS we are continuing a partial chunked template build
        // where some planned layouts are already `done` and remaining layouts are still `generating`.
        const continuingPartialDraft =
          project.slides.length > 0 &&
          project.slides.some((s) => s.status === 'generating') &&
          planned.every((l) => existingByLayout.has(l.id));
        const replacingDraft = project.slides.length > 0 && !continuingPartialDraft;
        if (replacingDraft && !hasActiveChunkedTemplate && params.mode === 'chat') {
          const scope = resolveChatMutationScope(project, params, tracker);
          if (scope.mode !== 'unrestricted') {
            const errMsg = `【防全量重做保护已拦截】当前模板已有 ${project.slides.length} 个版式，且用户未明确要求重做整套模板，禁止调用 generate_template_layouts_batch 批量替换！局部修改请对目标版式调用 read_slide + edit_slide 或 save_template_layout；若需重做全部版式请先调用 ask_user 向用户确认。`;
            recorder.updateTool(stepId, { status: 'error', detail: tr('防全量重做保护已拦截') }, true);
            return { callId: call.id, name: call.name, output: { ok: false, error: errMsg } };
          }
        }
        const stagedReplacement = replacingDraft ? tracker.partialTemplateReplacement : undefined;

        const batchSlides: StudioSlide[] = planned.map((l, idx) => {
          const prev = existingByLayout.get(l.id);
          if (continuingPartialDraft && prev && prev.status === 'done') {
            return prev;
          }
          const staged = stagedReplacement?.get(l.id);
          if (replacingDraft && staged && staged.status === 'done') {
            return staged;
          }
          return {
            ...prev,
            id: prev?.id ?? `tpl-${crypto.randomUUID()}`,
            layoutId: l.id,
            chapter: tr('模板版式'),
            title: l.name,
            conclusion: l.usage,
            status: 'generating' as const,
            sectionHtml: buildGeneratingTemplateSection(idx, total, l, draft),
            budgetSec: 60,
            templateMeta: { id: l.id, name: l.name, usage: l.usage, capacity: l.capacity, images: l.images },
          };
        });

        if (!replacingDraft) {
          for (const s of batchSlides) {
            if (s.id) tracker.createdSlideIds.add(s.id);
          }
          project.phase = 'generating';
          project.slides = batchSlides;
          await host.writeDeckAndSyncCanvas('reload');
          if (!continuingPartialDraft) host.focusSlide(0);
          await host.emitStateChanged();
        }

        const pendingLayoutIndices = planned
          .map((_, idx) => idx)
          .filter((idx) => batchSlides[idx].status !== 'done');
        const usedBatchSlotIds = new Set<string>();
        for (const s of batchSlides) {
          if (s.status !== 'done') continue;
          for (const existingId of collectImageSlotIds(s.sectionHtml)) {
            usedBatchSlotIds.add(existingId);
          }
        }
        let doneCount = total - pendingLayoutIndices.length;
        let succeededInCall = 0;
        let attemptedInCall = 0;
        const failedLayouts: string[] = [];
        const completedLayouts: Array<{ slideIndex: number; label: string; durationMs?: number }> = planned
          .map((spec, idx) =>
            batchSlides[idx].status === 'done'
              ? { slideIndex: idx, label: `L${pad2(idx + 1)} ${spec.name}` }
              : null,
          )
          .filter((v): v is { slideIndex: number; label: string; durationMs?: number } => v !== null);
        const batchBudgetMs = params.mcpBatchBudgetMs ?? 0;
        const batchStartedAt = Date.now();
        let budgetCutOff = false;
        const batchCacheKey = `aside-tpl:${project.id}:${draft.name}`;
        const batchUsage = {
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
        };
        const meteredLayouts = new Set<number>();
        let cacheUsageComplete = true;
        const recordLayoutUsage = (idx: number, u: AgentTokenUsage) => {
          meteredLayouts.add(idx);
          if (u.inputTokens > 0 && u.cachedInputTokens === undefined) cacheUsageComplete = false;
          recorder.addUsage(u);
          batchUsage.inputTokens += Number(u.inputTokens) || 0;
          batchUsage.outputTokens += Number(u.outputTokens) || 0;
          batchUsage.totalTokens +=
            Number(u.totalTokens) || (Number(u.inputTokens) || 0) + (Number(u.outputTokens) || 0);
          batchUsage.cachedInputTokens += Number(u.cachedInputTokens) || 0;
          batchUsage.cacheCreationTokens += Number(u.cacheCreationTokens) || 0;
        };
        let persistChain: Promise<void> = Promise.resolve();
        const attemptedLayoutIndices = new Set<number>();
        const activeLayoutsMap = new Map<number, { slideIndex: number; label: string; startedAt: number }>();
        const syncLiveTemplateStep = (latestLabel?: string) => {
          const activeSlides = [...activeLayoutsMap.values()].sort((a, b) => a.slideIndex - b.slideIndex);
          const upcomingSlides = pendingLayoutIndices
            .filter((i) => !attemptedLayoutIndices.has(i) && batchSlides[i]?.status !== 'done')
            .slice(0, 2)
            .map((i) => ({ slideIndex: i, label: `L${pad2(i + 1)} ${planned[i].name}` }));
          const detail =
            activeSlides.length === 1
              ? tr('正在制作 {0}', activeSlides[0].label)
              : activeSlides.length > 1
                ? tr('正在并发制作 {0}', activeSlides.map((s) => s.label.split(/\s+/)[0]).join(tr('、')))
                : latestLabel
                  ? tr('最新更新 {0}', latestLabel)
                  : undefined;
          recorder.updateTool(
            stepId,
            {
              title: tr('批量制作模板版式（{0}/{1}）', doneCount, total),
              ...(detail ? { detail } : {}),
              progressDone: doneCount,
              progressTotal: total,
              completedSlides: [...completedLayouts].sort((a, b) => a.slideIndex - b.slideIndex),
              activeSlides,
              upcomingSlides,
            },
            false,
          );
        };

        const runOneLayout = async (idx: number) => {
          if (signal.aborted || budgetCutOff) return;
          if (batchBudgetMs > 0 && attemptedInCall > 0 && Date.now() - batchStartedAt >= batchBudgetMs) {
            budgetCutOff = true;
            return;
          }
          const spec = planned[idx];
          const layoutLabel = `L${pad2(idx + 1)} ${spec.name}`;
          const layoutStartedAt = Date.now();
          let layoutSucceeded = false;
          attemptedLayoutIndices.add(idx);
          activeLayoutsMap.set(idx, { slideIndex: idx, label: layoutLabel, startedAt: layoutStartedAt });
          syncLiveTemplateStep();
          try {
            let html = '';
            let lastErr: unknown;
            for (let attempt = 0; attempt < 2; attempt += 1) {
              try {
                html = await host.generateTemplateLayout!({
                  draft,
                  layout: spec,
                  slideIndex: idx,
                  totalLayouts: total,
                  availableAssets,
                  extraInstruction,
                  cacheKey: batchCacheKey,
                  onUsage: (usage) => recordLayoutUsage(idx, usage),
                  signal,
                });
                lastErr = undefined;
                break;
              } catch (err) {
                if (signal.aborted || isAbortError(err)) throw err;
                lastErr = err;
                const msg = err instanceof Error ? err.message : String(err);
                if (attempt === 0 && RETRYABLE_TEMPLATE_LAYOUT_ERROR.test(msg)) {
                  await waitAbortable(400, signal);
                  continue;
                }
                throw err;
              }
            }
            if (lastErr) throw lastErr;
            const normalizedHtml = normalizeTemplateImageSlotIds(
              sanitizeSectionHtml(html),
              spec.id,
              usedBatchSlotIds,
            );
            batchSlides[idx] = {
              ...batchSlides[idx],
              status: 'done',
              error: undefined,
              sectionHtml: normalizedHtml,
            };
            completedLayouts.push({ slideIndex: idx, label: layoutLabel, durationMs: Date.now() - layoutStartedAt });
            doneCount += 1;
            succeededInCall += 1;
            layoutSucceeded = true;
          } catch (err) {
            if (signal.aborted || isAbortError(err)) throw err;
            const msg = err instanceof Error ? err.message : String(err);
            batchSlides[idx] = {
              ...batchSlides[idx],
              status: 'error',
              error: msg,
            };
            failedLayouts.push(`L${pad2(idx + 1)} ${spec.id}：${msg.slice(0, 60)}`);
          } finally {
            activeLayoutsMap.delete(idx);
            if (signal.aborted) return;
            attemptedInCall += 1;
            host.setProgress({
              stage: 'slides',
              label: tr('正在制作模板版式（{0}/{1}）', doneCount, total),
              done: doneCount,
              total,
            });
            syncLiveTemplateStep(layoutSucceeded ? `L${pad2(idx + 1)}${tr('《{0}》', spec.name)}` : tr('L{0} 生成失败', pad2(idx + 1)));
            persistChain = persistChain
              .catch(() => {})
              .then(async () => {
                if (!replacingDraft) {
                  await host.writeDeckAndSyncCanvas('single', idx);
                  host.focusSlide(idx);
                }
                await host.emitStateChanged();
              })
              .catch((err) => {
                console.warn(`[studio-agent] template layout L${pad2(idx + 1)} persist failed:`, err);
              });
            await persistChain;
            if (batchBudgetMs > 0 && attemptedInCall > 0 && Date.now() - batchStartedAt >= batchBudgetMs) {
              budgetCutOff = true;
            }
          }
        };

        // Prime cache with first pending layout, then process remaining layouts (strictly serial for Antigravity CLI)
        const layoutConcurrency = studioBatchConcurrency(3);
        if (pendingLayoutIndices.length > 0 && !signal.aborted) {
          await runOneLayout(pendingLayoutIndices[0]);
        }
        if (pendingLayoutIndices.length > 1 && !signal.aborted && !budgetCutOff) {
          const rest = pendingLayoutIndices.slice(1);
          await runPool(rest, layoutConcurrency, runOneLayout, () => signal.aborted || budgetCutOff);
        }

        signal.throwIfAborted();
        const remainingLayoutIds = planned
          .filter((_, idx) => batchSlides[idx].status === 'generating')
          .map((l) => l.id);
        const failedLayoutIds = planned
          .filter((_, idx) => batchSlides[idx].status === 'error')
          .map((l) => l.id);
        const hasCacheTotals = cacheUsageComplete && meteredLayouts.size === attemptedInCall;
        const batchUsageSummary: AgentTokenUsage | undefined =
          batchUsage.totalTokens > 0
            ? {
                inputTokens: batchUsage.inputTokens,
                outputTokens: batchUsage.outputTokens,
                totalTokens: batchUsage.totalTokens,
                ...(hasCacheTotals ? { cachedInputTokens: batchUsage.cachedInputTokens } : {}),
                ...(batchUsage.cacheCreationTokens > 0 ? { cacheCreationTokens: batchUsage.cacheCreationTokens } : {}),
              }
            : undefined;
        const formatBatchTokens = (n: number) =>
          n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n);
        const cacheDetail = hasCacheTotals && batchUsage.inputTokens > 0
          ? tr('缓存 {0}%', Math.round((batchUsage.cachedInputTokens / batchUsage.inputTokens) * 100))
          : tr('缓存数据不完整');
        const batchUsageSuffix = batchUsageSummary
          ? (' ' + tr('· 已记录 {0} tokens（{1}）', formatBatchTokens(batchUsageSummary.totalTokens), cacheDetail))
          : (' ' + tr('· 用量未报告'));
        const usageOutput = batchUsageSummary ? { subcallUsage: batchUsageSummary } : {};

        if (remainingLayoutIds.length > 0) {
          if (replacingDraft) {
            if (failedLayouts.length > 0) {
              tracker.partialTemplateReplacement = undefined;
              tracker.plannedTemplateLayouts = undefined;
              recorder.updateTool(stepId, { status: 'error', detail: tr('原有版式已保留，批量更新未生效{0}', batchUsageSuffix) }, true);
              return {
                callId: call.id,
                name: call.name,
                output: { ok: false, failed: failedLayouts, failedLayoutIds, error: tr('批量更新失败，已保留原稿。'), ...usageOutput },
              };
            }
            tracker.partialTemplateReplacement = new Map(
              batchSlides
                .filter((s) => s.status === 'done')
                .map((s) => [s.templateMeta?.id || s.layoutId, s]),
            );
          } else {
            project.slides = batchSlides;
            await host.saveProject();
            await host.emitStateChanged();
          }
          tracker.plannedTemplateLayouts = planned;
          const retryableIds = [...remainingLayoutIds, ...failedLayoutIds];
          recorder.updateTool(
            stepId,
            {
              status: 'done',
              title: tr('批量制作模板版式（分段已完成 {0}/{1} 个）', doneCount, total),
              detail: tr('本批成功 {0} 个{1}，剩余 {2} 个自动续批生成{3}', succeededInCall, failedLayoutIds.length > 0 ? tr('，失败 {0} 个', failedLayoutIds.length) : '', remainingLayoutIds.length, batchUsageSuffix),
              progressDone: doneCount,
              progressTotal: total,
              completedSlides: [...completedLayouts].sort((a, b) => a.slideIndex - b.slideIndex),
              activeSlides: [],
              upcomingSlides: [],
            },
            true,
          );
          return {
            callId: call.id,
            name: call.name,
            output: {
              ok: true,
              partial: true,
              generatedInThisCall: succeededInCall,
              completedCount: doneCount,
              totalLayouts: total,
              remainingLayoutIds,
              failedCount: failedLayoutIds.length,
              failedLayoutIds,
              failed: failedLayouts,
              ...usageOutput,
              nextStepHint: `本批次已安全分段完成 ${succeededInCall} 个版式（总进度 ${doneCount}/${total}），为避免单次 MCP 工具超时已提前返回。请立即用相同的 layouts / layoutsJson 清单继续调用 generate_template_layouts_batch 补齐剩余/失败版式（${retryableIds.join(', ')}），已完成版式会自动跳过保留，无需停下询问用户！`,
            },
          };
        }

        tracker.partialTemplateReplacement = undefined;
        tracker.plannedTemplateLayouts = undefined;
        if (replacingDraft && failedLayouts.length > 0) {
          recorder.updateTool(stepId, { status: 'error', detail: tr('原有版式已保留，批量更新未生效{0}', batchUsageSuffix) }, true);
          return {
            callId: call.id,
            name: call.name,
            output: { ok: false, failed: failedLayouts, failedLayoutIds, error: tr('批量更新失败，已保留原稿。'), ...usageOutput },
          };
        }
        if (replacingDraft) {
          for (const slide of project.slides) host.pushRevision(slide, tr('重新生成模板版式'));
          project.slides = batchSlides;
          for (const s of batchSlides) {
            if (s.id) tracker.createdSlideIds.add(s.id);
          }
        }
        if (draft.publishedAt) {
          draft.dirtySincePublish = true;
        }
        project.phase = 'ready';
        await host.writeDeckAndSyncCanvas('reload');
        await host.emitStateChanged();
        tracker.builtFullDeck = true;
        tracker.mutatedSlides = true;
        tracker.dirtySinceLastCheck = true;

        recorder.updateTool(
          stepId,
          {
            status: doneCount === 0 ? 'error' : 'done',
            title: tr('模板版式制作完成（{0}/{1} 个）', doneCount, total),
            detail: `${
              failedLayoutIds.length > 0
                ? tr('{0} 个版式生成失败（{1}），可单独补生成', failedLayoutIds.length, failedLayoutIds.join(', '))
                : tr('全部版式已上画布，下一步执行 1920×1080 真实版面质检')
            }${batchUsageSuffix}`,
            progressDone: doneCount,
            progressTotal: total,
            completedSlides: [...completedLayouts].sort((a, b) => a.slideIndex - b.slideIndex),
            activeSlides: [],
            upcomingSlides: [],
          },
          true,
        );
        return {
          callId: call.id,
          name: call.name,
          output: {
            ok: doneCount > 0,
            total,
            succeeded: doneCount,
            failedCount: failedLayoutIds.length,
            failedLayoutIds,
            failed: failedLayouts,
            ...usageOutput,
            nextStep:
              failedLayoutIds.length > 0
                ? `有 ${failedLayoutIds.length} 个版式生成失败（${failedLayoutIds.join(', ')}），请立即调用 save_template_layout 补齐失败版式，再调用 check_deck_layout 执行 1920×1080 真实版面质检。`
                : '请立即调用 check_deck_layout 执行 1920×1080 真实版面质检，并修复溢出/孤字/箭头问题。',
          },
        };
      }

      case 'publish_template': {
        if (!host.publishTemplate) {
          recorder.updateTool(stepId, { status: 'error', detail: tr('当前环境不支持发布模板') }, true);
          return { callId: call.id, name: call.name, output: { ok: false, error: tr('当前运行环境不支持 publish_template') } };
        }
        const published = await host.publishTemplate();
        recorder.updateTool(
          stepId,
          {
            status: 'done',
            title: tr('已发布模板《{0}》到模板库', published.name),
            detail: tr('ID: {0} · {1} 个版式', published.id, published.layouts.length),
          },
          true,
        );
        return {
          callId: call.id,
          name: call.name,
          output: {
            ok: true,
            styleId: published.id,
            name: published.name,
            layoutCount: published.layouts.length,
            ...(published.defaultPlaybookId ? { defaultPlaybookId: published.defaultPlaybookId } : {}),
          },
        };
      }

      case 'extract_deck_playbook': {
        const sourceId = typeof args.sourceId === 'string' && args.sourceId.trim() ? args.sourceId.trim() : undefined;
        const briefFileName =
          typeof args.briefFileName === 'string' && args.briefFileName.trim()
            ? args.briefFileName.trim()
            : undefined;
        const analysis = analyzeReferenceForPlaybook(project, { sourceId, briefFileName });
        recorder.updateTool(
          stepId,
          {
            status: 'done',
            title: tr('分析样稿叙事体裁骨架'),
            detail: tr('共 {0} 页 · 标题均长 {1} 字 · 建议默认 {2}', analysis.sourceSummary.totalPages, analysis.titleStats.avgChars, analysis.inferredDefaults.defaultChromeMode),
          },
          true,
        );
        return {
          callId: call.id,
          name: call.name,
          output: {
            ok: true,
            ...analysis,
          },
        };
      }

      case 'save_deck_playbook': {
        const bindToCurrent = args.bindToCurrentProject !== false;
        const pairedStyleId =
          project.kind === 'template' && project.templateDraft?.styleId
            ? project.templateDraft.styleId
            : undefined;
        const saved = await saveCustomDeckPlaybook({
          id: typeof args.id === 'string' ? args.id : undefined,
          name: String(args.name || ''),
          summary: String(args.summary || ''),
          defaultDeliveryMode: args.defaultDeliveryMode as never,
          defaultChromeMode: args.defaultChromeMode as never,
          recommendedArchetypes: Array.isArray(args.recommendedArchetypes)
            ? (args.recommendedArchetypes as never[])
            : undefined,
          triggerKeywords: Array.isArray(args.triggerKeywords)
            ? args.triggerKeywords.map((k) => String(k || ''))
            : undefined,
          copyPolicy: {
            ...(typeof args.requireConclusion === 'boolean' ? { requireConclusion: args.requireConclusion } : {}),
            ...(typeof args.allowActionStepList === 'boolean'
              ? { allowActionStepList: args.allowActionStepList }
              : {}),
            ...(typeof args.allowBreadcrumbArrows === 'boolean'
              ? { allowBreadcrumbArrows: args.allowBreadcrumbArrows }
              : {}),
            ...(typeof args.titleMaxChars === 'number' ? { titleMaxChars: args.titleMaxChars } : {}),
          },
          pairedStyleId,
          playbookMd: String(args.playbookMd || ''),
          overwrite: true,
        });

        let boundTarget: 'template-draft' | 'deck-outline' | null = null;
        if (bindToCurrent) {
          if (project.kind === 'template' && project.templateDraft) {
            project.templateDraft.defaultPlaybookId = saved.id;
            markTemplateDirtyIfPublished(project);
            boundTarget = 'template-draft';
            await host.saveProject();
          } else if (project.kind !== 'template' && project.outline &&
                     !(project.outline.playbookPinned && resolveValidPlaybookId(project.outline.playbookId))) {
            delete project.outline.playbookPinned;
            project.outline.playbookId = saved.id;
            boundTarget = 'deck-outline';
            await host.saveProject();
          }
        }
        await host.emitStateChanged();

        recorder.updateTool(
          stepId,
          {
            status: 'done',
            title: tr('已保存自定义体裁包《{0}》', saved.name),
            detail: tr('ID: {0} · 默认 {1} / {2}{3}', saved.id, saved.defaultDeliveryMode, saved.defaultChromeMode, boundTarget === 'template-draft' ? (' ' + tr('· 已配对当前模板')) : ''),
          },
          true,
        );
        return {
          callId: call.id,
          name: call.name,
          output: {
            ok: true,
            playbookId: saved.id,
            name: saved.name,
            version: saved.version,
            defaultDeliveryMode: saved.defaultDeliveryMode,
            defaultChromeMode: saved.defaultChromeMode,
            recommendedArchetypes: saved.recommendedArchetypes,
            copyPolicy: saved.copyPolicy,
            ...(saved.triggerKeywords?.length ? { triggerKeywords: saved.triggerKeywords } : {}),
            ...(boundTarget ? { boundTarget } : {}),
          },
        };
      }

      case 'read_wiki_page': {
        const slug = String(args.slug || 'index').trim();
        const fullContent = host.readWikiPage ? await host.readWikiPage(slug) : tr('当前方案尚未关联项目知识库。');
        const cap = params.mcpToolMaxChars ?? 32_000;
        const defaultMax = params.mcpToolMaxChars ?? 16_000;
        const rawMax = Number(args.maxChars);
        const requestedMax = Number.isFinite(rawMax) && rawMax > 0 ? Math.floor(rawMax) : defaultMax;
        const effectiveMax = Math.max(500, Math.min(cap, requestedMax));
        const rawOffset = Number(args.offset);
        const offset =
          Number.isFinite(rawOffset) && rawOffset > 0
            ? Math.min(fullContent.length, Math.floor(rawOffset))
            : 0;
        const slice = sliceAtNewlineBoundary(fullContent, offset, effectiveMax);
        const hasMore = offset + slice.length < fullContent.length;
        const nextOffset = hasMore ? offset + slice.length : null;
        const detail =
          hasMore || offset > 0
            ? tr('读取知识页 {0}（{1}/{2} 字）', slug, slice.length, fullContent.length)
            : tr('读取知识页 {0}（{1} 字）', slug, fullContent.length);
        recorder.updateTool(stepId, { status: 'done', detail }, true);
        return {
          callId: call.id,
          name: call.name,
          output: {
            ok: true,
            slug,
            content: slice,
            offset,
            returnedChars: slice.length,
            totalChars: fullContent.length,
            hasMore,
            nextOffset,
            ...(hasMore
              ? { note: '内容较长已分页返回，如需后续内容可传 offset 续读，或用 search_wiki 按关键词精准检索。' }
              : {}),
          },
        };
      }

      case 'search_wiki': {
        const rawQueries = coerceJsonArg<unknown[]>(args.queries, 'array');
        const parsedQueries: string[] = [];
        const seenQueryKeys = new Set<string>();
        const pushQuery = (val: unknown) => {
          if (typeof val !== 'string') return;
          const q = val.trim();
          if (!q) return;
          const key = q.toLowerCase();
          if (seenQueryKeys.has(key)) return;
          seenQueryKeys.add(key);
          parsedQueries.push(q);
        };
        if (rawQueries) {
          for (const item of rawQueries) pushQuery(item);
        }
        pushQuery(args.query);

        const queryArg: string | string[] | null =
          parsedQueries.length > 1 ? parsedQueries : parsedQueries.length === 1 ? parsedQueries[0] : null;
        const displayQuery = parsedQueries.join(' / ');
        const rawContent =
          host.searchWiki && queryArg
            ? await host.searchWiki(queryArg)
            : tr('当前方案尚未关联项目知识库或缺少检索词。');
        let content = rawContent;
        let truncated = false;
        if (params.mcpToolMaxChars && params.mcpToolMaxChars > 0) {
          const cap = Math.min(2_600, params.mcpToolMaxChars);
          if (rawContent.length > cap) {
            const trimNote = '\n…（检索结果较长已截断，请缩小关键词再次 search_wiki 或用 read_wiki_page / read_raw_source 分页查阅）';
            const bodyLimit = Math.max(200, cap - trimNote.length);
            const sliced = sliceAtNewlineBoundary(rawContent, 0, bodyLimit).trimEnd();
            content = `${sliced}${trimNote}`;
            truncated = true;
          }
        }
        recorder.updateTool(stepId, { status: 'done', detail: tr('检索「{0}」完成', displayQuery.slice(0, 18)) }, true);
        return {
          callId: call.id,
          name: call.name,
          output: {
            ok: true,
            query: displayQuery,
            ...(parsedQueries.length > 1 ? { queries: parsedQueries } : {}),
            content,
            ...(truncated ? { truncated: true, totalChars: rawContent.length } : {}),
          },
        };
      }

      case 'read_raw_source': {
        const sourceId = String(args.sourceId || '').trim();
        const query = typeof args.query === 'string' && args.query.trim() ? args.query.trim() : undefined;
        const rawOffset = Number(args.offset);
        const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 0;
        const cap = params.mcpToolMaxChars ? Math.min(3_200, params.mcpToolMaxChars) : 16_000;
        const defaultMax = params.mcpToolMaxChars ? Math.min(2_800, params.mcpToolMaxChars) : 4_800;
        const rawMax = Number(args.maxChars);
        const requestedMax = Number.isFinite(rawMax) && rawMax > 0 ? Math.floor(rawMax) : defaultMax;
        const effectiveMax = Math.max(512, Math.min(cap, requestedMax));

        if (!sourceId || !host.readRawSource) {
          const errMsg = tr('当前方案尚未关联项目知识库或缺少 sourceId。');
          recorder.updateTool(stepId, { status: 'error', detail: errMsg }, true);
          return {
            callId: call.id,
            name: call.name,
            output: { ok: false, sourceId, error: errMsg },
          };
        }

        const res = await host.readRawSource(sourceId, {
          ...(query ? { query } : {}),
          ...(offset > 0 ? { offset } : {}),
          maxChars: effectiveMax,
        });
        if (!res.ok) {
          const errMsg = res.error || tr('未找到原始资料或读取失败');
          recorder.updateTool(stepId, { status: 'error', detail: errMsg }, true);
          return {
            callId: call.id,
            name: call.name,
            output: { ok: false, sourceId, error: errMsg },
          };
        }

        let content = res.content ?? '';
        let hasMore = Boolean(res.hasMore);
        let nextOffset = res.nextOffset ?? null;
        if (params.mcpToolMaxChars && params.mcpToolMaxChars > 0 && content.length > cap) {
          const trimNote = '\n…（原始资料较长已截断，请传 query 精准定位或按 nextOffset 分页续读）';
          const bodyLimit = Math.max(256, cap - trimNote.length);
          content = `${sliceAtNewlineBoundary(content, 0, bodyLimit).trimEnd()}${trimNote}`;
          hasMore = true;
          if (nextOffset === null) {
            nextOffset = offset + bodyLimit;
          }
        }

        const docLabel = res.name || sourceId;
        const totalChars = res.totalChars ?? content.length;
        const detail =
          hasMore || offset > 0
            ? tr('读取原始资料《{0}》（{1}/{2} 字）', docLabel, content.length, totalChars)
            : tr('读取原始资料《{0}》（{1} 字）', docLabel, content.length);
        recorder.updateTool(stepId, { status: 'done', detail }, true);
        return {
          callId: call.id,
          name: call.name,
          output: {
            ok: true,
            sourceId: res.sourceId || sourceId,
            name: docLabel,
            content,
            offset: res.offset ?? offset,
            returnedChars: content.length,
            totalChars,
            hasMore,
            nextOffset,
            ...(res.locator ? { locator: res.locator } : {}),
            ...(hasMore
              ? { note: '原始资料较长已分页返回，如需后续内容请传 nextOffset 作为 offset 续读，或传 query 精准定位。' }
              : {}),
          },
        };
      }

      case 'read_brief': {
        const action = String(args.action || 'overview');
        const files = project.brief.files;
        const uploadedImages = project.uploadedImages && project.uploadedImages.length > 0 ? project.uploadedImages : undefined;
        const uploadedVideos = project.uploadedVideos && project.uploadedVideos.length > 0 ? project.uploadedVideos : undefined;
        if (action === 'search') {
          const query = String(args.query || '').trim();
          if (!query) {
            recorder.updateTool(stepId, { status: 'error', detail: tr('缺少检索词 query') }, true);
            return { callId: call.id, name: call.name, output: { ok: false, error: tr('请传入检索词 query') } };
          }
          const indexes = files.map((f) =>
            indexPassages(splitPassages(f.text).map((text) => ({ source: f.name, text }))),
          );
          const hits = indexes.length > 0 ? topPassages(mergeIndexes(indexes), query, 8) : [];
          recorder.updateTool(
            stepId,
            {
              status: 'done',
              detail: hits.length > 0 ? tr('命中 {0} 段相关资料', hits.length) : tr('未命中精确词，已返回背景说明'),
            },
            true,
          );
          return {
            callId: call.id,
            name: call.name,
            output: {
              ok: true,
              background: project.brief.background,
              notes: project.brief.notes,
              passages: hits,
              ...(uploadedImages ? { uploadedImages } : {}),
              ...(uploadedVideos ? { uploadedVideos } : {}),
            },
          };
        }

        if (action === 'chunk') {
          const fileIndex = Math.max(0, Number(args.fileIndex) || 0);
          const file = files[fileIndex];
          if (!file) {
            recorder.updateTool(stepId, { status: 'error', detail: tr('文件序号 {0} 不存在', fileIndex) }, true);
            return {
              callId: call.id,
              name: call.name,
              output: { ok: false, error: tr('无效的 fileIndex={0}，当前共有 {1} 份文件', fileIndex, files.length) },
            };
          }
          const offset = Math.max(0, Number(args.offset) || 0);
          const maxChunkLimit = params.mcpToolMaxChars ?? 32_000;
          const defaultChunkLimit = params.mcpToolMaxChars ?? 16_000;
          const limit = Math.max(500, Math.min(maxChunkLimit, Number(args.limit) || defaultChunkLimit));
          const slice = params.mcpToolMaxChars
            ? sliceAtNewlineBoundary(file.text, offset, limit)
            : file.text.slice(offset, offset + limit);
          recorder.updateTool(
            stepId,
            {
              status: 'done',
              detail: tr('《{0}》字符 {1}～{2} / {3}', file.name, offset, offset + slice.length, file.chars),
            },
            true,
          );
          return {
            callId: call.id,
            name: call.name,
            output: {
              ok: true,
              fileName: file.name,
              totalChars: file.chars,
              offset,
              nextOffset: offset + slice.length < file.chars ? offset + slice.length : null,
              content: slice,
            },
          };
        }

        // overview
        const totalChars = files.reduce((s, f) => s + f.text.length, 0);
        const includeFull = totalChars <= (params.mcpToolMaxChars ?? 36_000);
        const previewLimit = params.mcpToolMaxChars ? 600 : 1200;
        const mediaParts = [
          uploadedImages ? tr('{0} 张上传图片', uploadedImages.length) : '',
          uploadedVideos ? tr('{0} 个上传视频', uploadedVideos.length) : '',
        ].filter(Boolean);
        recorder.updateTool(
          stepId,
          {
            status: 'done',
            detail:
              files.length > 0
                ? tr('共 {0} 份文档（{1} 字）{2}', files.length, totalChars.toLocaleString(), mediaParts.length ? ` · ${mediaParts.join(' · ')}` : '')
                : mediaParts.length > 0
                  ? tr('共 {0}', mediaParts.join(' · '))
                  : project.brief.background.trim()
                    ? tr('已读取汇报背景与口径说明')
                    : tr('当前暂无外部文档'),
          },
          true,
        );
        return {
          callId: call.id,
          name: call.name,
          output: {
            ok: true,
            background: project.brief.background,
            notes: project.brief.notes,
            files: files.map((f, idx) => ({
              fileIndex: idx,
              name: f.name,
              chars: f.chars,
              ...(includeFull ? { fullText: f.text } : { preview: f.text.slice(0, previewLimit) }),
            })),
            ...(uploadedImages ? { uploadedImages } : {}),
            ...(uploadedVideos ? { uploadedVideos } : {}),
          },
        };
      }

      case 'read_style_spec': {
        const styleId: PptStyleId =
          resolveValidStyleId(args.styleId) ??
          resolveValidStyleId(params.preferredStyleId) ??
          resolveValidStyleId(project.outline?.styleId) ??
          'cobalt-white';
        const includeFullStyleMd = Boolean(args.includeFullStyleMd);
        const catalogs = listStyleCatalogs();
        const targetCat = getStyleCatalog(styleId) ?? catalogs[0];
        const docs = includeFullStyleMd ? getStyleDocs(targetCat.id) : null;
        const compactLayouts = targetCat.layouts.map(
          (l) =>
            `${l.id}（${l.name}）：${l.usage}｜容量：${l.capacity}${
              l.hasUserImageSlot ? '｜[真实截图位]' : l.hasImageSlot ? '｜[AI配图位]' : ''
            }`,
        );
        recorder.updateTool(
          stepId,
          {
            status: 'done',
            title: tr('查阅风格与设计规范（{0}）', displayStyleName(targetCat)),
            detail: tr('支持 auto 自适应排版 + {0} 种参考版式{1}', targetCat.layouts.length, includeFullStyleMd ? tr('（含完整 CSS 规范）') : ''),
          },
          true,
        );
        return {
          callId: call.id,
          name: call.name,
          output: {
            ok: true,
            selectedStyle: {
              id: targetCat.id,
              name: targetCat.name,
              vibe: targetCat.vibe,
              suitableFor: targetCat.suitableFor,
              dna: getStyleDnaSummary(targetCat.id),
              ...(includeFullStyleMd && docs ? { styleRulesExcerpt: docs.styleMd } : {}),
              autoLayout: {
                id: AUTO_LAYOUT_ID,
                name: tr('随内容自适应'),
                usage: '推荐用于正文内容页：保留本套风格标准页眉/页脚/色板，按每页真实条目、层级、表格或流程步数自由编排，绝不压缩或硬凑页数',
              },
              layoutsSummary: compactLayouts,
            },
            allStylesSummary: catalogs.map((c) => `${c.id}（${c.name}，${c.layouts.length} 版式）：${c.vibe}`),
            ...(!includeFullStyleMd
              ? {
                  note: '已返回精简版风格与版式清单（规划大纲及调用 generate_slides_batch 时无需加载完整 style.md）；仅当需手写 write_slide HTML 时传 includeFullStyleMd: true 获取完整像素规范。',
                }
              : {}),
          },
        };
      }

      case 'get_layout_template': {
        const styleId: PptStyleId =
          resolveValidStyleId(args.styleId) ??
          resolveValidStyleId(project.outline?.styleId) ??
          resolveValidStyleId(params.preferredStyleId) ??
          'cobalt-white';
        const requested = Array.isArray(args.layoutIds)
          ? args.layoutIds.map((x) => String(x).trim()).filter(Boolean).slice(0, 4)
          : [];
        if (requested.length === 0) {
          recorder.updateTool(stepId, { status: 'error', detail: tr('未指定 layoutIds') }, true);
          return { callId: call.id, name: call.name, output: { ok: false, error: tr('请至少指定 1 个 layoutId') } };
        }
        const cat = getStyleCatalog(styleId) ?? listStyleCatalogs()[0];
        const templates: Record<string, { valid: boolean; capacity?: string; usage?: string; sectionHtml?: string }> =
          {};
        for (const lid of requested) {
          if (isAutoLayout(lid)) {
            templates[lid] = {
              valid: true,
              capacity: '随本页真实条目/层级/表格/流程步数自适应',
              usage: '本风格 1920×1080 标准内容页外框（保留外框，在 <!-- CONTENT_AREA --> 中按 style.md 自由编排组件）',
              sectionHtml: buildStandardPageShell(styleId, 0, 1, { layoutId: AUTO_LAYOUT_ID }),
            };
            continue;
          }
          if (!hasLayout(styleId, lid)) {
            templates[lid] = { valid: false };
            continue;
          }
          const meta = cat.layouts.find((l) => l.id === lid);
          templates[lid] = {
            valid: true,
            capacity: meta?.capacity,
            usage: meta?.usage,
            sectionHtml: extractLayoutSection(styleId, lid, { stripSlotSrc: true }),
          };
        }
        recorder.updateTool(
          stepId,
          {
            status: 'done',
            detail: tr('已提取 {0} 页框/模板', requested.join(', ')),
          },
          true,
        );
        return {
          callId: call.id,
          name: call.name,
          output: { ok: true, styleId, templates },
        };
      }

      case 'get_deck_status': {
        const slots = await readSlotsWithSidecar(project);
        const pendingAiSlots = slots.filter((s) => s.media !== 'video' && !s.userSource && !s.src && s.prompt.trim()).length;
        const pendingUserSlots = slots.filter((s) => s.media !== 'video' && s.userSource && !s.src).length;
        const pendingOutline = project.slides.length > 0 ? getPendingOutlineSlides(project) : [];
        recorder.updateTool(
          stepId,
          {
            status: 'done',
            detail: tr('{0} 页幻灯片 · 大纲 {1} 页{2}', project.slides.length, project.outline?.slides.length ?? 0, pendingOutline.length > 0 ? tr('（含 {0} 页待生成）', pendingOutline.length) : ''),
          },
          true,
        );
        return {
          callId: call.id,
          name: call.name,
          output: {
            ok: true,
            phase: project.phase,
            ...(pendingOutline.length > 0
              ? {
                  pendingOutlineSlides: pendingOutline.map(({ slideNumber, spec }) => ({
                    slideNumber,
                    layoutId: spec.layoutId,
                    chapter: spec.chapter,
                    title: spec.title,
                  })),
                }
              : {}),
            ...(project.slideJob ? { slideJob: {
              jobId: project.slideJob.id, status: project.slideJob.phase,
              remaining: project.slideJob.pendingIds.length, total: project.slideJob.targetIds.length,
              error: project.slideJob.error,
            } } : {}),
            outlineSummary: project.outline
              ? {
                  projectName: project.outline.projectName,
                  brandName: project.outline.brandName,
                  styleId: project.outline.styleId,
                  audience: project.outline.audience,
                  positioning: project.outline.positioning,
                  talkSec: project.outline.talkSec,
                  qaSec: project.outline.qaSec,
                  slideCount: project.outline.slides.length,
                }
              : null,
            slides: project.slides.map((s, idx) => ({
              slideNumber: idx + 1,
              layoutId: s.layoutId,
              chapter: s.chapter,
              title: s.title,
              conclusion: s.conclusion,
              skip: Boolean(s.skip),
              status: s.status,
              hasCards: Boolean(s.cards),
            })),
            slots: {
              total: slots.length,
              pendingAiSlots,
              pendingUserSlots,
            },
            ...(project.uploadedImages && project.uploadedImages.length > 0
              ? { uploadedImages: project.uploadedImages }
              : {}),
            ...(project.uploadedVideos && project.uploadedVideos.length > 0
              ? { uploadedVideos: project.uploadedVideos }
              : {}),
            lastCheckReport: project.checkReport ?? null,
          },
        };
      }

      case 'write_outline': {
        if (params.mode === 'chat' && project.slides.length > 0) {
          const scope = resolveChatMutationScope(project, params, tracker);
          const combinedPrompt = [params.userPrompt, ...tracker.extraUserPrompts].join('\n');
          if (scope.mode !== 'unrestricted' && !REWRITE_OUTLINE_INTENT_RE.test(combinedPrompt)) {
            const errMsg = `【防全量重做保护已拦截】当前已生成 ${project.slides.length} 页幻灯片，且用户未要求重写整份大纲或重做全套。局部修改请直接对目标页调用 read_slide + edit_slide（不要重写整份大纲）；若确实需要大幅重构整套大纲，请先调用 ask_user 向用户确认。`;
            recorder.updateTool(stepId, { status: 'error', detail: tr('已拦截成稿后整份重写大纲') }, true);
            return { callId: call.id, name: call.name, output: { ok: false, error: errMsg } };
          }
        }
        const chosenStyle: PptStyleId =
          resolveValidStyleId(args.styleId) ??
          resolveValidStyleId(params.preferredStyleId) ??
          resolveValidStyleId(project.outline?.styleId) ??
          'cobalt-white';

        const rawSlides = coerceJsonArg<Record<string, unknown>[]>(args.slides, 'array') ?? [];
        if (rawSlides.length === 0) {
          recorder.updateTool(stepId, { status: 'error', detail: tr('大纲页列表为空') }, true);
          return { callId: call.id, name: call.name, output: { ok: false, error: tr('slides 不能为空') } };
        }

        const combinedWritePrompt = [params.userPrompt, ...tracker.extraUserPrompts].join('\n');
        const inferredRoute = recommendDeckPlaybook({
          userPrompt: combinedWritePrompt,
          brief: project.brief,
          uploadedImagesCount: project.uploadedImages?.length ?? 0,
          uploadedVideosCount: project.uploadedVideos?.length ?? 0,
          existingPlaybookId: project.outline?.playbookId,
          playbookPinned: project.outline?.playbookPinned,
          existingDeliveryMode: project.outline?.deliveryMode,
          preferredStyleId: chosenStyle,
        });
        const pinned = inferredRoute.confidence === 'pinned';
        const requestedPlaybook = resolveValidPlaybookId(args.playbookId);
        const resolvedPlaybookId = pinned ? inferredRoute.playbookId : requestedPlaybook ?? inferredRoute.playbookId;
        const activePlaybook = getDeckPlaybook(resolvedPlaybookId);
        const resolvedDeliveryMode = normalizeDeliveryMode(
          pinned && requestedPlaybook && requestedPlaybook !== resolvedPlaybookId ? undefined : args.deliveryMode,
          inferredRoute.playbookId === resolvedPlaybookId
            ? inferredRoute.deliveryMode
            : activePlaybook.defaultDeliveryMode,
        );

        const visibleRecordsForOutline = await resolveVisibleRecords();
        const adjustedLayouts: string[] = [];
        const rejectedScreenshots: string[] = [];
        const assetRefWarnings: string[] = [];
        const normalizedSlides: StudioOutlineSlide[] = rawSlides.map((s, idx) => {
          const requestedLid = String(s.layoutId || '').trim();
          let lid: string;
          if (!requestedLid) {
            lid = idx === 0 ? 'cover' : AUTO_LAYOUT_ID;
            adjustedLayouts.push(tr('P{0}: (空) -> {1}', pad2(idx + 1), lid));
          } else if (isAutoLayout(requestedLid)) {
            lid = AUTO_LAYOUT_ID;
          } else if (hasLayout(chosenStyle, requestedLid)) {
            lid = requestedLid;
          } else {
            lid = idx === 0 ? 'cover' : AUTO_LAYOUT_ID;
            adjustedLayouts.push(`P${pad2(idx + 1)}: ${requestedLid} -> ${lid}`);
          }
          const archetype = normalizeSlideArchetype(s.archetype);
          const chromeMode = normalizeSlideChromeMode(s.chromeMode);
          const screenshot = resolvedPlaybookId === 'user-manual'
            ? readScreenshotBinding(s.screenshot, project, tracker.seenScreenshots) : undefined;
          if (resolvedPlaybookId === 'user-manual' && s.screenshot !== undefined && s.screenshot !== null && !screenshot) {
            const rawAsset = typeof (s.screenshot as Record<string, unknown>)?.asset === 'string'
              ? String((s.screenshot as Record<string, unknown>).asset).trim()
              : '';
            rejectedScreenshots.push(
              `P${pad2(idx + 1)}${rawAsset ? ` (${rawAsset})` : ''}: screenshot 未生效（需先在当前会话中通过 inspect_uploaded_media 查看对应原图，且 regions 坐标须为 0..1 合法包围盒）`,
            );
          }
          const assetRefs = normalizeOutlineSlideAssetRefs(
            s.assetRefs,
            visibleRecordsForOutline,
            `P${pad2(idx + 1)}`,
            assetRefWarnings,
          );
          return {
            id: project.outline?.slides[idx]?.id || `s-${Date.now().toString(36)}-${idx + 1}`,
            chapter: String(s.chapter || '').trim() || activePlaybook.defaultChapterFallback,
            title: String(s.title || '').trim() || tr('第 {0} 页', idx + 1),
            layoutId: lid,
            conclusion: String(s.conclusion || '').trim(),
            pointsMarkdown: normalizeEscapedMarkdownNewlines(String(s.pointsMarkdown || '')),
            visualBrief: String(s.visualBrief || '').trim(),
            ...(screenshot ? { screenshot } : {}),
            ...(assetRefs ? { assetRefs } : {}),
            speakerIntent: String(s.speakerIntent || '').trim(),
            budgetSec: Math.max(15, Math.min(300, Math.round(Number(s.budgetSec) || 60))),
            ...(archetype ? { archetype } : {}),
            ...(chromeMode ? { chromeMode } : {}),
            ...(s.skip ? { skip: true } : {}),
          };
        });

        const sumSec = normalizedSlides.reduce((acc, s) => acc + s.budgetSec, 0);
        const rawProjectName = String(args.projectName || args.title || '')
          .replace(/品牌名称|智能运营平台/g, '')
          .trim();
        const firstSlideTitle = normalizedSlides[0]?.title?.trim() || '';
        const projectName =
          rawProjectName ||
          (firstSlideTitle && !/^第\s*1\s*页$/.test(firstSlideTitle) ? firstSlideTitle : '') ||
          activePlaybook.defaultProjectTitleFallback;
        const brandName =
          String(args.brandName || '')
            .replace(/品牌名称|BRAND NAME/gi, '')
            .trim() || tr('方案组');

        const defaultQaSec = getDefaultPlaybookQaSec(activePlaybook.id);
        const outline: StudioOutline = {
          projectName,
          ...(pinned ? { playbookPinned: true } : {}),
          ...(pinned || resolvedPlaybookId !== 'solution-pitch' || args.playbookId
            ? { playbookId: resolvedPlaybookId }
            : {}),
          ...(pinned || resolvedDeliveryMode !== 'live-talk' || args.deliveryMode
            ? { deliveryMode: resolvedDeliveryMode }
            : {}),
          brandName,
          logoAsset: project.outline
            ? project.outline.logoAsset
            : project.uploadedImages?.find((img) => img.isLogo)?.assetRelPath,
          ...(project.outline?.logoAssetDark ? { logoAssetDark: project.outline.logoAssetDark } : {}),
          audience: String(args.audience || '').trim(),
          positioning: String(args.positioning || '').trim(),
          coreBase: String(args.coreBase || '').trim(),
          boundaries: Array.isArray(args.boundaries)
            ? args.boundaries.map((b) => String(b).trim()).filter(Boolean)
            : [],
          styleId: chosenStyle,
          talkSec: Number(args.talkSec) >= 60 ? Math.round(Number(args.talkSec)) : Math.max(60, sumSec || 300),
          qaSec:
            args.qaSec !== undefined && args.qaSec !== null && Number.isFinite(Number(args.qaSec))
              ? Math.max(0, Math.round(Number(args.qaSec)))
              : defaultQaSec,
          slides: normalizedSlides,
        };

        project.outline = outline;
        project.slideJob = undefined;
        project.title = outline.projectName || project.title;
        project.phase = project.slides.length > 0 ? 'ready' : 'outline';
        await ensureDeckScaffold(project.id, outline.styleId);
        await host.saveProject();
        await host.emitStateChanged();
        tracker.wroteOutline = true;

        recorder.updateTool(
          stepId,
          {
            status: 'done',
            title: tr('写入{0}大纲《{1}》（{2} 页）', activePlaybook.id === 'solution-pitch' ? tr('方案') : displayPlaybookName(activePlaybook), outline.projectName, outline.slides.length),
            detail: tr('体裁：{0} · 风格：{1} · 预计讲演 {2} 分钟', displayPlaybookName(activePlaybook), displayStyleName(getStylePreset(outline.styleId)), Math.round(outline.talkSec / 60)),
            items: outline.slides
              .slice(0, 12)
              .map((s, i) => `P${pad2(i + 1)} [${s.layoutId}] ${s.title}`),
          },
          true,
        );

        const copyAuditResult = auditOutlineCopy(outline, {
          playbookId: resolvedPlaybookId,
          copyPolicy: activePlaybook.copyPolicy,
        });
        const includeCopyAudit = copyAuditResult.needsFix && !tracker.outlineCopyAuditResolved;
        if (includeCopyAudit) {
          tracker.outlineCopyAuditShown = true;
        }

        // Verify all mandatory turn assetRefs are assigned to at least one slide's assetRefs or outline logoAsset/logoAssetDark
        const assignedSlideAssetIds = new Set<string>();
        for (const s of outline.slides) {
          for (const ref of s.assetRefs ?? []) {
            if (ref?.assetId) assignedSlideAssetIds.add(ref.assetId);
          }
        }
        const logoAssignedAssetIds = new Set<string>();
        for (const logoPath of [outline.logoAsset, outline.logoAssetDark]) {
          if (!logoPath) continue;
          const directMatch = /^asset:\/\/(ast_[a-f0-9]{12})/i.exec(logoPath.trim());
          if (directMatch) logoAssignedAssetIds.add(directMatch[1].toLowerCase());
          const uploadedMatch = (project.uploadedImages ?? []).find((u) => u.assetRelPath === logoPath);
          if (uploadedMatch?.sourceAssetId) logoAssignedAssetIds.add(uploadedMatch.sourceAssetId);
        }
        const mandatoryTurnRefs = (params.assetRefs ?? []).filter(
          (r) => r && r.assetId && r.roleHint !== 'reference' && !isBuiltinIconId(r.assetId),
        );
        const missingMandatoryAssets = mandatoryTurnRefs
          .filter((r) => !assignedSlideAssetIds.has(r.assetId) && !logoAssignedAssetIds.has(r.assetId))
          .map((r) => ({
            assetId: r.assetId,
            name: r.name,
            kind: r.kind,
            hint: `本轮强制必用素材「${r.name}」(${r.assetId}) 尚未分配到任何大纲页的 assetRefs${r.kind === 'logo' ? '（或 logoAsset / logoAssetDark）' : ''}，请立即调用 patch_outline 为相关页面补齐。`,
          }));

        // Gentle assetReuseHint when product library assets exist but a slide asks AI image-gen to fake product UI
        const visibleProductAssets = visibleRecordsForOutline.filter(
          (r) => r.kind === 'product' && isAssetVisibleForWiki(r, project.wikiId ?? null),
        );
        let assetReuseHint: string | undefined;
        if (visibleProductAssets.length > 0) {
          const FAKE_UI_AI_RE =
            /(?:AI\s*(?:生图|生成|绘制)|概念图|配图槽位|image-slot).{0,18}(?:产品界面|系统界面|软件界面|界面截图|产品截图|工作台|控制台|仪表盘|dashboard|UI\s*界面)|(?:AI|自动)?(?:生成|绘制).{0,10}(?:产品界面|界面截图|软件截图|产品截图|后台界面|工作台界面)/i;
          const flaggedPages: string[] = [];
          outline.slides.forEach((s, i) => {
            if ((s.assetRefs && s.assetRefs.length > 0) || s.screenshot || /assets\//i.test(s.visualBrief)) {
              return;
            }
            if (FAKE_UI_AI_RE.test(s.visualBrief || '')) {
              flaggedPages.push(`P${pad2(i + 1)}《${s.title}》`);
            }
          });
          if (flaggedPages.length > 0) {
            const sampleNames = visibleProductAssets
              .slice(0, 3)
              .map((r) => `${r.id}(${r.name})`)
              .join(tr('、'));
            assetReuseHint = `检测到资源库已有 ${visibleProductAssets.length} 项真实产品素材（如 ${sampleNames}），但 ${flaggedPages.join(tr('、'))} 的 visualBrief 要求 AI 生图生成产品界面且未绑定 assetRefs。建议调用 search_asset_library(kind="product") 复核并用 patch_outline 优先绑定真实产品截图。`;
          }
        }

        return {
          callId: call.id,
          name: call.name,
          output: {
            ok: true,
            slideCount: outline.slides.length,
            styleId: outline.styleId,
            playbookId: resolvedPlaybookId,
            deliveryMode: resolvedDeliveryMode,
            ...(adjustedLayouts.length > 0 ? { autoCorrectedLayouts: adjustedLayouts } : {}),
            ...(rejectedScreenshots.length > 0 ? { screenshotWarnings: rejectedScreenshots } : {}),
            ...(assetRefWarnings.length > 0 ? { assetRefWarnings } : {}),
            ...(missingMandatoryAssets.length > 0 ? { missingMandatoryAssets } : {}),
            ...(assetReuseHint ? { assetReuseHint } : {}),
            ...(includeCopyAudit ? { copyAudit: formatOutlineCopyAuditForAgent(copyAuditResult) } : {}),
          },
        };
      }

      case 'patch_outline': {
        if (!project.outline) {
          recorder.updateTool(stepId, { status: 'error', detail: tr('当前尚无大纲可修订') }, true);
          return {
            callId: call.id,
            name: call.name,
            output: { ok: false, error: tr('当前项目还没有大纲，请先调用 write_outline 创建完整大纲') },
          };
        }
        const outline = project.outline;
        const meta = coerceJsonArg<Record<string, unknown>>(args.meta, 'object') ?? {};
        const ops = coerceJsonArg<Record<string, unknown>[]>(args.ops, 'array') ?? [];
        if (Object.keys(meta).length === 0 && ops.length === 0) {
          recorder.updateTool(stepId, { status: 'error', detail: tr('未收到有效的 meta 或 ops 参数') }, true);
          return {
            callId: call.id,
            name: call.name,
            output: {
              ok: false,
              error: 'patch_outline 未收到有效的 meta 或 ops 参数：请至少传入非空的 ops 数组或 meta 对象（勿传空调用或非法 JSON 字符串）。',
            },
          };
        }
        const pinnedId = outline.playbookPinned && resolveValidPlaybookId(outline.playbookId);
        const requestedMetaPlaybook = resolveValidPlaybookId(meta.playbookId);
        const conflictsWithPin = pinnedId && requestedMetaPlaybook && requestedMetaPlaybook !== pinnedId;

        if (params.mode === 'chat' && project.slides.length > 0) {
          const scope = resolveChatMutationScope(project, params, tracker);
          if (scope.mode !== 'unrestricted') {
            const currentPlaybookId = getDeckPlaybook(outline.playbookId).id;
            if (!pinnedId && requestedMetaPlaybook && requestedMetaPlaybook !== currentPlaybookId) {
              const errMsg = `【防扩散保护已拦截】切换整套文稿体裁（${currentPlaybookId} → ${requestedMetaPlaybook}）会影响全局叙事与页框策略，但用户未明确要求全局切换体裁。若只需在局部新增/修改单页类型（如插入操作步骤页），请在对应页设置 slide.archetype 与 slide.chromeMode；若不确定范围，请先调用 ask_user 向用户确认。`;
              recorder.updateTool(stepId, { status: 'error', detail: tr('已拦截未经确认的全局体裁切换') }, true);
              return { callId: call.id, name: call.name, output: { ok: false, error: errMsg } };
            }
            const requestedMetaStyle = resolveValidStyleId(meta.styleId);
            if (requestedMetaStyle && requestedMetaStyle !== outline.styleId) {
              const errMsg = `【防扩散保护已拦截】切换大纲视觉风格（${outline.styleId} → ${requestedMetaStyle}）会影响整套全部 ${project.slides.length} 页，但用户未明确要求切换整套风格。若只是想局部调色，请用 read_slide + edit_slide 调整当前页；若不确定范围，请先调用 ask_user 向用户确认。`;
              recorder.updateTool(stepId, { status: 'error', detail: tr('已拦截未经确认的全局风格切换') }, true);
              return { callId: call.id, name: call.name, output: { ok: false, error: errMsg } };
            }
            for (const item of ops) {
              const op = String(item.op || '');
              if (op === 'update' || op === 'delete' || op === 'move') {
                const sn = Number(item.slideNumber) || 1;
                const outlineSlideId = outline.slides[sn - 1]?.id;
                const targetExistingSlide = outlineSlideId
                  ? project.slides.find((s) => s.id === outlineSlideId)
                  : project.slides[sn - 1];
                const scopeErr = checkSlideMutationGuard(project, params, tracker, sn, targetExistingSlide);
                if (scopeErr) {
                  recorder.updateTool(stepId, { status: 'error', detail: tr('防扩散保护拦截大纲 P{0}', pad2(sn)) }, true);
                  return { callId: call.id, name: call.name, output: { ok: false, error: scopeErr } };
                }
              }
            }
          }
        }

        const prevProjectName = outline.projectName;
        const prevBrandName = outline.brandName;
        const prevStyleId = outline.styleId;

        if (typeof meta.projectName === 'string' && meta.projectName.trim()) {
          outline.projectName = meta.projectName.trim();
          project.title = outline.projectName;
        }
        if (typeof meta.brandName === 'string') outline.brandName = meta.brandName.trim();
        if (typeof meta.audience === 'string') outline.audience = meta.audience.trim();
        if (typeof meta.positioning === 'string') outline.positioning = meta.positioning.trim();
        if (typeof meta.coreBase === 'string') outline.coreBase = meta.coreBase.trim();
        if (Array.isArray(meta.boundaries)) {
          outline.boundaries = meta.boundaries.map((b) => String(b).trim()).filter(Boolean);
        }
        if (!pinnedId && requestedMetaPlaybook) {
          delete outline.playbookPinned;
          outline.playbookId = requestedMetaPlaybook;
        }
        if (!conflictsWithPin && meta.deliveryMode !== undefined) {
          const fallbackMode = getDeckPlaybook(outline.playbookId).defaultDeliveryMode;
          outline.deliveryMode = normalizeDeliveryMode(meta.deliveryMode, fallbackMode);
        }
        const resolvedMetaStyle = resolveValidStyleId(meta.styleId);
        if (resolvedMetaStyle) outline.styleId = resolvedMetaStyle;
        if (Number(meta.talkSec) >= 60) outline.talkSec = Math.round(Number(meta.talkSec));
        if (meta.qaSec !== undefined && Number.isFinite(Number(meta.qaSec))) {
          outline.qaSec = Math.max(0, Math.round(Number(meta.qaSec)));
        }

        const visibleRecordsForPatch = await resolveVisibleRecords();
        let appliedOps = 0;
        const rejectedScreenshots: string[] = [];
        const assetRefWarnings: string[] = [];
        const insertedIdsInCall: string[] = [];
        const deletedOutlineIds = new Set<string>();
        const updatedOutlineIds = new Set<string>();
        let reorderedOutline = false;
        for (const item of ops) {
          const op = String(item.op || '');
          const rawSlideNum = Number(item.slideNumber);
          const hasSlideNum =
            item.slideNumber !== undefined &&
            item.slideNumber !== null &&
            Number.isFinite(rawSlideNum) &&
            rawSlideNum >= 1;
          const slideNum = hasSlideNum
            ? Math.round(rawSlideNum)
            : op === 'insert'
              ? outline.slides.length + 1
              : 1;
          const patch = (item.slide && typeof item.slide === 'object' ? item.slide : {}) as Record<string, unknown>;
          const screenshot = outline.playbookId === 'user-manual'
            ? readScreenshotBinding(patch.screenshot, project, tracker.seenScreenshots) : undefined;

          if (op === 'update') {
            const target = outline.slides[slideNum - 1];
            if (!target) continue;
            if (typeof patch.chapter === 'string') target.chapter = patch.chapter.trim();
            if (typeof patch.title === 'string') target.title = patch.title.trim();
            if (typeof patch.layoutId === 'string' && patch.layoutId.trim()) {
              const nextLid = patch.layoutId.trim();
              if (isAutoLayout(nextLid)) {
                target.layoutId = AUTO_LAYOUT_ID;
              } else if (hasLayout(outline.styleId, nextLid)) {
                target.layoutId = nextLid;
              }
            }
            if (typeof patch.conclusion === 'string') target.conclusion = patch.conclusion.trim();
            if (typeof patch.pointsMarkdown === 'string') {
              target.pointsMarkdown = normalizeEscapedMarkdownNewlines(patch.pointsMarkdown);
            }
            if (typeof patch.visualBrief === 'string') target.visualBrief = patch.visualBrief.trim();
            if ('assetRefs' in patch) {
              const nextRefs = normalizeOutlineSlideAssetRefs(
                patch.assetRefs,
                visibleRecordsForPatch,
                `P${pad2(slideNum)}`,
                assetRefWarnings,
              );
              if (nextRefs && nextRefs.length > 0) {
                target.assetRefs = nextRefs;
              } else {
                delete target.assetRefs;
              }
            }
            if (screenshot) target.screenshot = screenshot;
            else {
              if (outline.playbookId === 'user-manual' && patch.screenshot !== undefined && patch.screenshot !== null) {
                const rawAsset = typeof (patch.screenshot as Record<string, unknown>)?.asset === 'string'
                  ? String((patch.screenshot as Record<string, unknown>).asset).trim()
                  : '';
                rejectedScreenshots.push(
                  `P${pad2(slideNum)}${rawAsset ? ` (${rawAsset})` : ''}: screenshot 未生效（需先在当前会话中通过 inspect_uploaded_media 查看对应原图，且 regions 坐标须为 0..1 合法包围盒）`,
                );
              }
              if (target.screenshot && typeof patch.visualBrief === 'string' &&
                !patch.visualBrief.includes(target.screenshot.asset)) delete target.screenshot;
            }
            if (typeof patch.speakerIntent === 'string') target.speakerIntent = patch.speakerIntent.trim();
            if (patch.archetype !== undefined) {
              const nextArch = normalizeSlideArchetype(patch.archetype);
              if (nextArch) target.archetype = nextArch;
            }
            if (patch.chromeMode !== undefined) {
              const nextChrome = normalizeSlideChromeMode(patch.chromeMode);
              if (nextChrome) target.chromeMode = nextChrome;
            }
            if (Number(patch.budgetSec) > 0) target.budgetSec = Math.max(15, Math.round(Number(patch.budgetSec)));
            if (typeof patch.skip === 'boolean') target.skip = patch.skip;
            updatedOutlineIds.add(target.id);
            appliedOps += 1;
          } else if (op === 'insert') {
            const idx = Math.max(0, Math.min(outline.slides.length, slideNum - 1));
            const rawLid = typeof patch.layoutId === 'string' ? patch.layoutId.trim() : '';
            const lid = isAutoLayout(rawLid)
              ? idx === 0 && !rawLid
                ? 'cover'
                : AUTO_LAYOUT_ID
              : hasLayout(outline.styleId, rawLid)
                ? rawLid
                : AUTO_LAYOUT_ID;
            const newId = `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
            const activePb = getDeckPlaybook(outline.playbookId);
            const insertArchetype = normalizeSlideArchetype(patch.archetype);
            const insertChromeMode = normalizeSlideChromeMode(patch.chromeMode);
            if (outline.playbookId === 'user-manual' && patch.screenshot !== undefined && patch.screenshot !== null && !screenshot) {
              const rawAsset = typeof (patch.screenshot as Record<string, unknown>)?.asset === 'string'
                ? String((patch.screenshot as Record<string, unknown>).asset).trim()
                : '';
              rejectedScreenshots.push(
                `P${pad2(idx + 1)}${rawAsset ? ` (${rawAsset})` : ''}: screenshot 未生效（需先在当前会话中通过 inspect_uploaded_media 查看对应原图，且 regions 坐标须为 0..1 合法包围盒）`,
              );
            }
            const insertAssetRefs = normalizeOutlineSlideAssetRefs(
              patch.assetRefs,
              visibleRecordsForPatch,
              `P${pad2(idx + 1)}`,
              assetRefWarnings,
            );
            outline.slides.splice(idx, 0, {
              id: newId,
              chapter: String(patch.chapter || activePb.defaultChapterFallback).trim(),
              title: String(patch.title || tr('新增页面')).trim(),
              layoutId: lid,
              conclusion: String(patch.conclusion || '').trim(),
              pointsMarkdown: normalizeEscapedMarkdownNewlines(String(patch.pointsMarkdown || '')),
              visualBrief: String(patch.visualBrief || '').trim(),
              ...(screenshot ? { screenshot } : {}),
              ...(insertAssetRefs ? { assetRefs: insertAssetRefs } : {}),
              speakerIntent: String(patch.speakerIntent || '').trim(),
              budgetSec: Math.max(15, Math.round(Number(patch.budgetSec) || 60)),
              ...(insertArchetype ? { archetype: insertArchetype } : {}),
              ...(insertChromeMode ? { chromeMode: insertChromeMode } : {}),
            });
            insertedIdsInCall.push(newId);
            tracker.insertedOutlineSlideIds.add(newId);
            appliedOps += 1;
          } else if (op === 'delete') {
            if (outline.slides[slideNum - 1] && outline.slides.length > 1) {
              const [removed] = outline.slides.splice(slideNum - 1, 1);
              if (removed) deletedOutlineIds.add(removed.id);
              appliedOps += 1;
            }
          } else if (op === 'move') {
            const fromIdx = slideNum - 1;
            const toIdx = Math.max(0, Math.min(outline.slides.length - 1, (Number(item.toSlideNumber) || 1) - 1));
            if (outline.slides[fromIdx] && fromIdx !== toIdx) {
              const [moved] = outline.slides.splice(fromIdx, 1);
              outline.slides.splice(toIdx, 0, moved);
              reorderedOutline = true;
              appliedOps += 1;
            }
          }
        }

        let deckCanvasNeedsSync = false;
        if (project.slides.length > 0) {
          if (
            outline.projectName !== prevProjectName ||
            outline.brandName !== prevBrandName ||
            outline.styleId !== prevStyleId
          ) {
            deckCanvasNeedsSync = true;
          }
          if (deletedOutlineIds.size > 0) {
            const beforeLen = project.slides.length;
            project.slides = project.slides.filter((s) => !deletedOutlineIds.has(s.id));
            if (project.slides.length !== beforeLen) {
              deckCanvasNeedsSync = true;
            }
          }
          if (updatedOutlineIds.size > 0) {
            const outlineById = new Map(outline.slides.map((spec) => [spec.id, spec] as const));
            for (const slide of project.slides) {
              if (!updatedOutlineIds.has(slide.id)) continue;
              const spec = outlineById.get(slide.id);
              if (!spec) continue;
              if (slide.skip !== spec.skip) {
                slide.skip = spec.skip;
                deckCanvasNeedsSync = true;
              }
              if (spec.budgetSec && slide.budgetSec !== spec.budgetSec) {
                slide.budgetSec = spec.budgetSec;
                deckCanvasNeedsSync = true;
              }
              if (slide.chapter !== spec.chapter) {
                slide.chapter = spec.chapter;
                deckCanvasNeedsSync = true;
              }
              if (slide.title !== spec.title) {
                slide.title = spec.title;
                deckCanvasNeedsSync = true;
              }
              if (slide.conclusion !== spec.conclusion) {
                slide.conclusion = spec.conclusion;
                deckCanvasNeedsSync = true;
              }
            }
          }
          if (reorderedOutline && project.slides.length > 1) {
            const orderMap = new Map(outline.slides.map((spec, idx) => [spec.id, idx] as const));
            const beforeOrder = project.slides.map((s) => s.id).join(',');
            project.slides = [...project.slides].sort((a, b) => {
              const ai = orderMap.get(a.id) ?? Number.MAX_SAFE_INTEGER;
              const bi = orderMap.get(b.id) ?? Number.MAX_SAFE_INTEGER;
              return ai - bi;
            });
            if (project.slides.map((s) => s.id).join(',') !== beforeOrder) {
              deckCanvasNeedsSync = true;
            }
          }
          if (project.slides.length === 0 && project.phase === 'ready') {
            project.phase = 'outline';
          }
        }

        if (project.phase === 'intake' && outline.slides.length > 0) project.phase = 'outline';
        project.slideJob = undefined;
        await ensureDeckScaffold(project.id, outline.styleId);
        if (deckCanvasNeedsSync && project.slides.length > 0) {
          await host.writeDeckAndSyncCanvas('reload');
        }
        await host.saveProject();
        await host.emitStateChanged();
        tracker.wroteOutline = true;

        const insertedIdSet = new Set(insertedIdsInCall);
        const insertedSlideNumbers = outline.slides
          .map((s, i) => (insertedIdSet.has(s.id) ? i + 1 : -1))
          .filter((n) => n > 0);
        const pendingOutline = project.slides.length > 0 ? getPendingOutlineSlides(project) : [];
        const pendingSlideNumbers = pendingOutline.map((p) => p.slideNumber);

        const combinedPatchPrompt = [params.userPrompt, ...tracker.extraUserPrompts].join('\n');
        const userAskedOutlineOnly = OUTLINE_ONLY_INTENT_RE.test(combinedPatchPrompt);
        // Only slides newly inserted in THIS turn are eligible for immediate in-place generation;
        // never auto-sweep unrelated historical pending outline slides when user only edited an existing title/outline.
        const directTargetNums = insertedSlideNumbers;
        const directTargetLabels = directTargetNums.map((n) => `P${pad2(n)}`).join(tr('、'));

        recorder.updateTool(
          stepId,
          {
            status: 'done',
            detail:
              insertedSlideNumbers.length > 0 && project.slides.length > 0
                ? userAskedOutlineOnly
                  ? tr('已将新增 {0} 页写入大纲（共 {1} 页 · 待确认生成）', insertedSlideNumbers.length, outline.slides.length)
                  : tr('已在 {0} 插入 {1} 页大纲（共 {2} 页），即将原位生成', directTargetLabels, insertedSlideNumbers.length, outline.slides.length)
                : tr('已应用 {0} 项大纲变更（当前共 {1} 页）', appliedOps, outline.slides.length),
          },
          true,
        );
        const hasCopyUpdateOp =
          ops.some((o) => String(o?.op || '') === 'update') || Object.keys(meta).length > 0;
        if (project.slides.length === 0 && tracker.outlineCopyAuditShown && hasCopyUpdateOp && insertedSlideNumbers.length === 0) {
          tracker.outlineCopyAuditResolved = true;
        }
        const patchActivePb = getDeckPlaybook(outline.playbookId);
        const patchCopyAudit =
          project.slides.length === 0 && !tracker.outlineCopyAuditResolved
            ? auditOutlineCopy(outline, {
                playbookId: patchActivePb.id,
                copyPolicy: patchActivePb.copyPolicy,
              })
            : null;
        const includePatchCopyAudit = Boolean(patchCopyAudit?.needsFix);
        if (includePatchCopyAudit) {
          tracker.outlineCopyAuditShown = true;
        }

        return {
          callId: call.id,
          name: call.name,
          output: {
            ok: true,
            appliedOps,
            slideCount: outline.slides.length,
            ...(insertedSlideNumbers.length > 0 ? { insertedSlideNumbers } : {}),
            ...(pendingSlideNumbers.length > 0 ? { pendingSlideNumbers } : {}),
            slides: outline.slides.map((s, i) => ({
              slideNumber: i + 1,
              layoutId: s.layoutId,
              chapter: s.chapter,
              title: s.title,
            })),
            ...(rejectedScreenshots.length > 0 ? { screenshotWarnings: rejectedScreenshots } : {}),
            ...(assetRefWarnings.length > 0 ? { assetRefWarnings } : {}),
            ...(includePatchCopyAudit && patchCopyAudit
              ? { copyAudit: formatOutlineCopyAuditForAgent(patchCopyAudit) }
              : {}),
            ...(project.slides.length > 0 && directTargetNums.length > 0
              ? {
                  nextStepHint: userAskedOutlineOnly
                    ? `已将新增页面（${directTargetLabels}，共 ${directTargetNums.length} 页）写入大纲，原有 ${project.slides.length} 页保持不变。请立即停止本轮工具调用，用简明中文汇总本次新增页的标题与核心要点，邀请用户在左侧大纲视图审阅确认后点击「仅生成这 ${directTargetNums.length} 页」或在对话中确认生成。`
                    : `已将新增页面直接插入目标位置（${directTargetLabels}，共 ${directTargetNums.length} 页），原有 ${project.slides.length} 页保持不变。无需等待确认，请立即在同一轮调用 generate_slides_batch({ slideNumbers: ${JSON.stringify(directTargetNums)} }) 在插入位置原位生成画面，随后按 generate_slides_batch 返回的 generatedSlideNumbers 调用 check_deck_layout（或省略 slideNumbers 由系统自动限定新增页）仅质检新增页。`,
                }
              : {}),
          },
        };
      }

      case 'generate_slides_batch': {
        if (!project.outline || project.outline.slides.length === 0) {
          recorder.updateTool(stepId, { status: 'error', detail: tr('尚未创建方案大纲') }, true);
          return {
            callId: call.id,
            name: call.name,
            output: { ok: false, error: tr('当前没有大纲，请先调用 write_outline 生成大纲') },
          };
        }

        const projectId = project.id;
        const outline = { ...project.outline, slides: project.outline.slides.map(s => ({ ...s })) };
        const slideById = new Map(project.slides.map((s) => [s.id, s]));
        const preExistingDoneIds = new Set(
          project.slides.filter((s) => s.status === 'done').map((s) => s.id),
        );
        const incrementalAllowedSet =
          params.incrementalSlideNumbers && params.incrementalSlideNumbers.length > 0
            ? new Set(
                params.incrementalSlideNumbers
                  .map((n) => Math.round(Number(n)))
                  .filter((n) => n >= 1 && n <= outline.slides.length),
              )
            : null;
        const rawRequestedNums = Array.isArray(args.slideNumbers)
          ? args.slideNumbers
              .map((n) => Math.round(Number(n)))
              .filter((n) => n >= 1 && n <= outline.slides.length)
          : [];
        const requestedNums = incrementalAllowedSet
          ? (() => {
              const intersection = rawRequestedNums.filter((n) => incrementalAllowedSet.has(n));
              if (intersection.length > 0) return intersection;
              const stillNeeded = [...incrementalAllowedSet]
                .filter((n) => {
                  const spec = outline.slides[n - 1];
                  const existing = spec ? slideById.get(spec.id) : undefined;
                  return !existing || existing.status !== 'done';
                })
                .sort((a, b) => a - b);
              return stillNeeded.length > 0 ? stillNeeded : [...incrementalAllowedSet].sort((a, b) => a - b);
            })()
          : rawRequestedNums;
        const confirmFullRebuild = Boolean(args.confirmFullRebuild);
        const upToDateDoneIds = new Set(
          outline.slides
            .filter((spec) => isSlideUpToDateDone(slideById.get(spec.id), outline.styleId, spec, project.brief, outline.playbookId))
            .map((spec) => spec.id),
        );
        const hasMissingOrStale = outline.slides.some((s) => !upToDateDoneIds.has(s.id));
        const hasInProgressChunkedDeck =
          requestedNums.length === 0 &&
          project.slides.length === outline.slides.length &&
          project.slides.some((s) => s.status === 'done' || s.status === 'error') &&
          project.slides.some((s) => s.status === 'generating');
        const incrementalMissingChatNums =
          requestedNums.length === 0 &&
          !hasInProgressChunkedDeck &&
          params.mode === 'chat' &&
          project.slides.length > 0 &&
          hasMissingOrStale &&
          !confirmFullRebuild
            ? outline.slides
                .map((s, idx) => (!upToDateDoneIds.has(s.id) ? idx + 1 : -1))
                .filter((n) => n > 0)
            : [];
        const effectiveNums =
          requestedNums.length > 0
            ? [...new Set(requestedNums)]
            : hasInProgressChunkedDeck
              ? project.slides.map((s, i) => (s.status !== 'done' ? i + 1 : -1)).filter((n) => n > 0)
              : incrementalMissingChatNums.length > 0
                ? incrementalMissingChatNums
                : outline.slides.map((_, i) => i + 1);

        const batchScopeErr = checkBatchGenerationGuard(project, params, tracker, effectiveNums, {
          omittedSlideNumbers: rawRequestedNums.length === 0,
          confirmFullRebuild,
          hasMissingOrStale,
        });
        if (batchScopeErr) {
          recorder.updateTool(stepId, { status: 'error', detail: tr('防全量重做保护已拦截') }, true);
          return { callId: call.id, name: call.name, output: { ok: false, error: batchScopeErr } };
        }

        await ensureDeckScaffold(project.id, outline.styleId);

        const effectiveTargetIds = effectiveNums
          .map((n) => outline.slides[n - 1]?.id)
          .filter((id): id is string => Boolean(id));
        const targetIdSet = new Set(effectiveTargetIds);
        const prevById = new Map(project.slides.map(s => [s.id, previousSlide(project, s)]));
        const routes = new Map<string, SlideRoute>();
        const chartFallbackNotes = new Map<string, string>();
        const showcaseRoutes = new Map<string, ShowcaseRoute>();
        const visibleRecordsForBatch = await resolveVisibleRecords();
        const prompt = params.mode === 'chat' ? params.userPrompt : project.messages.filter(m => m.role === 'user').at(-1)?.text;
        const allowMissingChartFallback = effectiveTargetIds.length > 1;
        for (const id of effectiveTargetIds) {
          const specIdx = outline.slides.findIndex(s => s.id === id);
          const spec = outline.slides[specIdx]!;
          const chartRoute = planSlideRoute(project, spec, prevById.get(id), prompt);
          if (chartRoute?.kind === 'missing' && allowMissingChartFallback && !(project.wikiId && chartRoute.recall)) {
            chartFallbackNotes.set(id, chartRoute.error);
            console.warn(
              `[studio-agent] chart route missing on P${pad2(specIdx + 1)} (${spec.title}), degrading to HTML fallback: ${chartRoute.error}`,
            );
            routes.set(id, undefined);
          } else {
            routes.set(id, chartRoute);
          }
          if (!chartRoute) {
            const scRoute = planShowcaseRoute(project, specIdx, spec, {
              libraryRecords: visibleRecordsForBatch,
            });
            if (scRoute) showcaseRoutes.set(id, scRoute);
          }
        }
        // An imported outline or a screenshot attached after planning can skip the normal
        // pre-outline inspection. Inspect only bound images, once, on the selected engine.
        if (outline.playbookId === 'user-manual' && recorder.engine === 'builtin' &&
            (host.inspectUploadedMedia || llmSettings().vision)) {
          const targets = new Map<string, string>();
          for (const [id, route] of showcaseRoutes) {
            if (route.kind === 'walkthrough' && route.media.mediaType === 'image' && !route.media.visionSummary) {
              targets.set(id, route.media.asset);
            } else if (route.kind === 'tall-asset' &&
                project.uploadedImages?.some(i => i.assetRelPath === route.asset && !i.visionSummary)) {
              targets.set(id, route.asset);
            }
          }
          const pending = [...new Set(targets.values())];
          for (let i = 0; i < pending.length; i += MAX_INSPECT_MEDIA_BATCH) {
            signal.throwIfAborted();
            const assets = pending.slice(i, i + MAX_INSPECT_MEDIA_BATCH);
            const focus = outline.slides.filter(s => assets.includes(targets.get(s.id) ?? ''))
              .map(s => s.pointsMarkdown).join('\n').slice(0, 1200);
            const request = { engine: recorder.engine, assets, focus, signal };
            recorder.updateTool(stepId, { detail: tr('正在识别操作截图中的控件位置') }, true);
            let result: InspectUploadedMediaBatchResult;
            try {
              result = host.inspectUploadedMedia
                ? await host.inspectUploadedMedia(request)
                : await inspectUploadedMediaBatch({ project, ...request });
            } catch (error) {
              if (signal.aborted || (error instanceof Error && error.name === 'AbortError')) throw error;
              recorder.updateTool(stepId, { detail: tr('未能识别截图位置，将保留原图和步骤说明') }, true);
              break;
            }
            if (result.usage) recorder.addUsage(result.usage);
            if (result.mutatedProject) await host.saveProject();
            if (result.visionUnavailable) break;
          }
          for (const [id] of targets) {
            const route = planShowcaseRoute(
              project,
              outline.slides.findIndex(s => s.id === id),
              undefined,
              { libraryRecords: visibleRecordsForBatch },
            );
            if (route) showcaseRoutes.set(id, route);
          }
        }
        const expectedSlideIds = outline.slides
          .filter((s) => targetIdSet.has(s.id) || prevById.has(s.id))
          .map((s) => s.id);
        const needsSlideSync =
          project.slides.length !== expectedSlideIds.length ||
          expectedSlideIds.some((id, i) => project.slides[i]?.id !== id) ||
          effectiveTargetIds.some((id) => project.slides.find((s) => s.id === id)?.status !== 'generating');
        const fullDeckBuild =
          !hasInProgressChunkedDeck &&
          ((requestedNums.length === 0 && incrementalMissingChatNums.length === 0) || needsSlideSync);

        if (fullDeckBuild || needsSlideSync) {
          await syncInPlaceGeneratingSlides(project, effectiveTargetIds, host);
        }

        const targetIndices = effectiveNums.map((n) => n - 1);

        const total = targetIndices.length;
        let done = 0;
        const completedItems: string[] = [];
        const completedSlides: Array<{ slideIndex: number; label: string; durationMs?: number }> = [];
        const generatedSlideIds: string[] = [];
        const attemptedIndices = new Set<number>();
        const failedSlides: { slideNumber: number; error: string }[] = [];
        let pausedForInterjection = false;
        let budgetCutOff = false;
        const batchBudgetMs = params.mcpBatchBudgetMs ?? 0;
        const batchStartedAt = Date.now();
        const pauseBatchRe = /暂停|先停|停一下|别生成|停止生成|先改大纲|重排大纲/;

        host.setProgress({
          stage: 'slides',
          label: tr('正在逐页生成幻灯片（0 / {0}）…', total),
          done: 0,
          total,
        });
        recorder.updateTool(
          stepId,
          {
            title: tr('逐页生成页面与提词卡（0 / {0}）', total),
            detail: tr('正在根据每页内容编排 {0} 页 1920×1080 画面与提词卡…', total),
            progressDone: 0,
            progressTotal: total,
            completedSlides: [],
          },
          true,
        );

        const nonLogoUploadedImages = (project.uploadedImages ?? []).filter((img) => !img.isLogo);
        const mediaNoteBlocks: string[] = [];
        if (nonLogoUploadedImages.length > 0) {
          mediaNoteBlocks.push(
            `【用户已上传图片资源（位于 deck/assets/，若本页配图意图匹配某张上传图片，可在 <image-slot> 上设置 src="assets/..." data-source="user" 或在 <img src="assets/..." data-slot-user="1"> 中直接引用）】\n${nonLogoUploadedImages
              .map((img) => `- 《${img.name}》: ${img.assetRelPath}`)
              .join('\n')}`,
          );
        }
        if (project.uploadedVideos && project.uploadedVideos.length > 0) {
          mediaNoteBlocks.push(
            `【用户已上传演示视频资源（位于 deck/assets/，若本页意图需要嵌入某段视频，请在 <image-slot> 上设置 media="video" src="assets/video-..." autoplay="1" muted="0" loop="0" fit="contain"；如有 poster 请一并写上，禁止手写裸 <video>）】\n${project.uploadedVideos
              .map(
                (vid) =>
                  `- 《${vid.name}》: ${vid.assetRelPath}${vid.posterRelPath ? ` (poster=${vid.posterRelPath})` : ''}${vid.durationSec ? ` (${Math.round(vid.durationSec)}s)` : ''}`,
              )
              .join('\n')}`,
          );
        }
        const slideBrief: DeckBrief =
          mediaNoteBlocks.length > 0
            ? {
                ...project.brief,
                notes: [project.brief.notes.trim(), ...mediaNoteBlocks].filter(Boolean).join('\n\n'),
              }
            : project.brief;

        type PendingSlideOutcome =
          | ({ ok: true; idx: number; durationMs?: number } & GeneratedSlideResult)
          | { ok: false; idx: number; error: string }
          | { skipped: true; idx: number };

        const readyBySlot = new Array<PendingSlideOutcome | undefined>(targetIndices.length);
        let nextCommitSlot = 0;
        let commitChain: Promise<void> = Promise.resolve();

        const restoreFailedSlide = (slide: StudioSlide, error: string) => {
          const previous = prevById.get(slide.id);
          if (previous?.status === 'done') Object.assign(slide, previous);
          else slide.status = 'error';
          slide.error = error;
        };

        const enqueueOrderedFlush = () => {
          commitChain = commitChain
            .catch(() => {})
            .then(async () => {
              while (nextCommitSlot < targetIndices.length && readyBySlot[nextCommitSlot] !== undefined) {
                if (signal.aborted) return;
                const outcome = readyBySlot[nextCommitSlot]!;
                nextCommitSlot += 1;
                if ('skipped' in outcome) continue;

                const { idx } = outcome;
                const spec = outline.slides[idx];
                const slideIdx = spec ? project.slides.findIndex((s) => s.id === spec.id) : -1;
                const targetSlide = slideIdx >= 0 ? project.slides[slideIdx] : undefined;
                if (!spec || !targetSlide || host.project.id !== projectId || !project.outline?.slides.some(s => s.id === spec.id)) continue;

                const displaySlideNum = slideIdx + 1;
                if (outcome.ok) {
                  const otherSlotIds = new Set<string>();
                  for (let i = 0; i < project.slides.length; i += 1) {
                    if (i === slideIdx) continue;
                    const s = project.slides[i];
                    if (!s?.sectionHtml) continue;
                    for (const existingId of collectImageSlotIds(s.sectionHtml)) {
                      otherSlotIds.add(existingId);
                    }
                  }
                  const dedupedSectionHtml = dedupeSlideImageSlotIds(outcome.sectionHtml, slideIdx, otherSlotIds);
                  targetSlide.composition = outcome.composition;
                  targetSlide.showcase = outcome.showcase
                    ? resyncShowcaseDomKeys(outcome.showcase, dedupedSectionHtml)
                    : undefined;
                  targetSlide.layoutId = spec.layoutId;
                  targetSlide.chapter = spec.chapter;
                  targetSlide.title = spec.title;
                  targetSlide.conclusion = spec.conclusion;
                  if (outcome.cards && !targetSlide.cardsEdited) {
                    targetSlide.sectionHtml = dedupedSectionHtml;
                    targetSlide.cards = outcome.cards;
                    targetSlide.cardsEdited = false;
                    stampSlideCardsAligned(targetSlide);
                  } else {
                    updateSlideHtmlAndCheckStale(targetSlide, dedupedSectionHtml, false);
                  }
                  targetSlide.outlineSpecHash = slideOutlineSpecHash(outline.styleId, spec, outline.playbookId);
                  targetSlide.status = 'done';
                  targetSlide.error = undefined;
                  if (!preExistingDoneIds.has(targetSlide.id)) {
                    tracker.createdSlideIds.add(targetSlide.id);
                  }
                  host.pushRevision(targetSlide, tr('Agent 子代理生成'));
                  completedItems.push(`✓ P${pad2(displaySlideNum)} [${spec.layoutId}] ${spec.title}`);
                  completedSlides.push({
                    slideIndex: slideIdx,
                    label: `P${pad2(displaySlideNum)} · ${spec.title}`,
                    ...(typeof outcome.durationMs === 'number' ? { durationMs: outcome.durationMs } : {}),
                  });
                  generatedSlideIds.push(targetSlide.id);
                } else {
                  restoreFailedSlide(targetSlide, outcome.error);
                  failedSlides.push({ slideNumber: displaySlideNum, error: outcome.error });
                  completedItems.push(`✕ P${pad2(displaySlideNum)} ${spec.title}：${outcome.error.slice(0, 40)}`);
                }

                done += 1;
                try {
                  await host.writeDeckAndSyncCanvas('single', slideIdx);
                  if (targetSlide.status === 'done') {
                    host.focusSlide(slideIdx);
                  }
                  host.setProgress({
                    stage: 'slides',
                    label: tr('正在逐页生成幻灯片（{0} / {1}）· P{2}《{3}》', done, total, pad2(displaySlideNum), spec.title),
                    done,
                    total,
                  });
                  await host.emitStateChanged();
                  syncLiveSlideStep(`P${pad2(displaySlideNum)}《${spec.title}》`, true);
                } catch (err) {
                  console.warn(`[studio-agent] slide P${pad2(displaySlideNum)} commit flush failed:`, err);
                  const errMsg = err instanceof Error ? err.message : String(err);
                  if (outcome.ok) {
                    const error = tr('页面保存失败：') + errMsg;
                    restoreFailedSlide(targetSlide, error);
                    const genIdx = generatedSlideIds.lastIndexOf(targetSlide.id);
                    if (genIdx >= 0) generatedSlideIds.splice(genIdx, 1);
                    failedSlides.push({ slideNumber: displaySlideNum, error });
                  }
                }
              }
            });
          return commitChain;
        };

        const concurrency = studioBatchConcurrency(4);
        const primeFirstSlide =
          targetIndices.length > 1 &&
          concurrency > 1 &&
          params.batchWarmupStaggerMs !== 0;
        const batchCacheKey = `aside-slide:${project.id}:${outline.styleId}`;
        const batchUsage: {
          inputTokens: number;
          outputTokens: number;
          totalTokens: number;
          cachedInputTokens: number;
          cacheCreationTokens: number;
        } = {
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
        };
        let usageReports = 0;
        let cachedTelemetryReports = 0;
        const recordSlideUsage = (u: AgentTokenUsage) => {
          recorder.addUsage(u);
          usageReports += 1;
          if (u.cachedInputTokens !== undefined) cachedTelemetryReports += 1;
          batchUsage.inputTokens += Number(u.inputTokens) || 0;
          batchUsage.outputTokens += Number(u.outputTokens) || 0;
          batchUsage.totalTokens += Number(u.totalTokens) || (Number(u.inputTokens) || 0) + (Number(u.outputTokens) || 0);
          batchUsage.cachedInputTokens += Number(u.cachedInputTokens) || 0;
          batchUsage.cacheCreationTokens += Number(u.cacheCreationTokens) || 0;
        };

        const activeSlidesMap = new Map<number, { slideIndex: number; label: string; startedAt: number }>();
        const syncLiveSlideStep = (latestCompleted?: string, flushNow = false) => {
          const activeSlides = [...activeSlidesMap.values()].sort((a, b) => a.slideIndex - b.slideIndex);
          const upcomingSlides = targetIndices
            .filter((i) => !attemptedIndices.has(i))
            .slice(0, 2)
            .map((i) => {
              const spec = outline.slides[i];
              const actualIdx = spec ? project.slides.findIndex((s) => s.id === spec.id) : -1;
              const displayIdx = actualIdx >= 0 ? actualIdx : i;
              return {
                slideIndex: displayIdx,
                label: `P${pad2(displayIdx + 1)} · ${spec?.title ?? ''}`,
              };
            });
          const detail =
            activeSlides.length === 1
              ? tr('正在生成 {0}', activeSlides[0].label)
              : activeSlides.length > 1
                ? tr('正在并发生成 {0}', activeSlides.map((s) => s.label.split(' · ')[0]).join(tr('、')))
                : latestCompleted
                  ? tr('最新完成：{0}', latestCompleted)
                  : tr('正在编排 {0} 页 1920×1080 画面与提词卡…', total);
          recorder.updateTool(
            stepId,
            {
              title: tr('逐页生成页面与提词卡（{0} / {1}）', done, total),
              detail,
              items: [...completedItems],
              progressDone: done,
              progressTotal: total,
              completedSlides: [...completedSlides],
              activeSlides,
              upcomingSlides,
            },
            flushNow,
          );
        };

        const runSlideSlot = async ({ idx, slot }: { idx: number; slot: number }) => {
          if (signal.aborted || pausedForInterjection || budgetCutOff) {
            readyBySlot[slot] = { skipped: true, idx };
            await enqueueOrderedFlush();
            return;
          }
          if (batchBudgetMs > 0 && attemptedIndices.size > 0 && Date.now() - batchStartedAt >= batchBudgetMs) {
            budgetCutOff = true;
            readyBySlot[slot] = { skipped: true, idx };
            await enqueueOrderedFlush();
            return;
          }
          const queuedMidBatch = params.interjections?.peek() ?? [];
          if (queuedMidBatch.some((q) => pauseBatchRe.test(q.text))) {
            pausedForInterjection = true;
            readyBySlot[slot] = { skipped: true, idx };
            await enqueueOrderedFlush();
            return;
          }

          const spec = outline.slides[idx];
          const targetSlide = spec ? project.slides.find((s) => s.id === spec.id) : undefined;
          if (!spec || !targetSlide) {
            readyBySlot[slot] = { skipped: true, idx };
            await enqueueOrderedFlush();
            return;
          }

          // Keep mid-batch user interjections in `extraInstruction` (dynamic tail) instead of mutating
          // `slideBrief.notes` so the shared `staticPrefix` KV-cache stays 100% hot for remaining slides!
          const extraInstruction =
            queuedMidBatch.length > 0
              ? queuedMidBatch
                  .map((q) => q.text.trim())
                  .filter(Boolean)
                  .join('\n')
              : undefined;

          attemptedIndices.add(idx);
          const actualSlideIdx = project.slides.findIndex((s) => s.id === spec.id);
          const displaySlideIdx = actualSlideIdx >= 0 ? actualSlideIdx : idx;
          const slideLabel = `P${pad2(displaySlideIdx + 1)} · ${spec.title}`;
          const slideStartedAt = Date.now();
          activeSlidesMap.set(idx, { slideIndex: displaySlideIdx, label: slideLabel, startedAt: slideStartedAt });
          syncLiveSlideStep(undefined, true);
          host.setProgress({
            stage: 'slides',
            label: tr('正在生成 P{0}《{1}》（{2}/{3}）', pad2(displaySlideIdx + 1), spec.title, done, total),
            done,
            total,
          });
          try {
            if (!fullDeckBuild && targetSlide.sectionHtml && targetSlide.status !== 'generating') {
              host.pushRevision(targetSlide, tr('按大纲重新生成前快照'));
              targetSlide.status = 'generating';
            }
            const missingFallbackNote = chartFallbackNotes.get(spec.id);
            const res = await host.generateSingleSlideFromSpec({
              route:
                routes.get(spec.id) ??
                (missingFallbackNote ? { kind: 'missing', error: missingFallbackNote } : undefined),
              showcaseRoute: showcaseRoutes.get(spec.id),
              allowChartMissingFallback: total > 1,
              outline,
              slideIndex: idx,
              slideSpec: spec,
              brief: slideBrief,
              ...(project.uploadedImages?.length ? { uploadedImages: project.uploadedImages } : {}),
              ...(visibleRecordsForBatch.length > 0 ? { visibleLibraryRecords: visibleRecordsForBatch } : {}),
              ...(extraInstruction ? { extraInstruction } : {}),
              cacheKey: batchCacheKey,
              onUsage: recordSlideUsage,
              signal,
            });
            readyBySlot[slot] = {
              ok: true,
              idx,
              ...res,
              durationMs: Date.now() - slideStartedAt,
            };
          } catch (err) {
            if (signal.aborted) throw err;
            const msg = err instanceof Error ? err.message : String(err);
            readyBySlot[slot] = { ok: false, idx, error: msg };
          } finally {
            activeSlidesMap.delete(idx);
          }

          await enqueueOrderedFlush();
          if (batchBudgetMs > 0 && attemptedIndices.size > 0 && Date.now() - batchStartedAt >= batchBudgetMs) {
            budgetCutOff = true;
          }
        };

        // Prime-1-Then-Fan-Out + optional 2-3 content-slide micro-batching for Antigravity CLI
        // (cuts serial process spawns by ~2.5x and reuses a warm persistent JSON session across
        // contiguous micro-batch chunks while preserving single-slide fallback on any partial/error).
        const allSlots = targetIndices.map((idx, slot) => ({ idx, slot }));
        const fanoutStaggerMs = params.batchWarmupStaggerMs ?? 200;
        const canMicroBatch =
          (typeof host.generateSlidesBatchFromSpecs === 'function' ||
            typeof host.runSlidesMicroBatchSession === 'function') &&
          concurrency <= 1 &&
          allSlots.length >= 2;
        const needsSingle = (idx: number) => {
          const spec = outline.slides[idx];
          const sid = spec?.id;
          const lid = (spec?.layoutId || '').trim();
          const isStructuralSingle =
            ['cover', 'closing', 'toc'].includes(lid) ||
            (lid === 'chapter' && !(spec && isKeynoteMinimalChapter(spec, outline.playbookId)));
          return Boolean(sid && (routes.get(sid) || showcaseRoutes.get(sid))) || isStructuralSingle;
        };

        if (canMicroBatch) {
          type BatchGroup =
            | { kind: 'single'; entry: { idx: number; slot: number } }
            | { kind: 'micro-run'; chunks: { idx: number; slot: number }[][] };
          const groups: BatchGroup[] = [];
          let cursor = 0;
          let microRunsCreated = 0;
          while (cursor < allSlots.length) {
            if (needsSingle(allSlots[cursor].idx)) {
              groups.push({ kind: 'single', entry: allSlots[cursor] });
              cursor += 1;
              continue;
            }
            const runEntries: { idx: number; slot: number }[] = [];
            while (cursor < allSlots.length && !needsSingle(allSlots[cursor].idx)) {
              if (runEntries.length && allSlots[cursor].idx !== runEntries.at(-1)!.idx + 1) break;
              runEntries.push(allSlots[cursor]);
              cursor += 1;
            }
            if (runEntries.length >= 2) {
              groups.push({ kind: 'micro-run', chunks: chunkMicroBatchRun(runEntries, microRunsCreated === 0) });
              microRunsCreated += 1;
            } else if (runEntries.length === 1) {
              groups.push({ kind: 'single', entry: runEntries[0] });
            }
          }

          const runColdMicroChunk = async (chunkEntries: { idx: number; slot: number }[]) => {
            if (signal.aborted || pausedForInterjection || budgetCutOff) {
              for (const e of chunkEntries) readyBySlot[e.slot] = { skipped: true, idx: e.idx };
              await enqueueOrderedFlush();
              return;
            }
            if (batchBudgetMs > 0 && attemptedIndices.size > 0 && Date.now() - batchStartedAt >= batchBudgetMs) {
              budgetCutOff = true;
              for (const e of chunkEntries) readyBySlot[e.slot] = { skipped: true, idx: e.idx };
              await enqueueOrderedFlush();
              return;
            }
            const queuedMidBatch = params.interjections?.peek() ?? [];
            if (queuedMidBatch.some((q) => pauseBatchRe.test(q.text))) {
              pausedForInterjection = true;
              for (const e of chunkEntries) readyBySlot[e.slot] = { skipped: true, idx: e.idx };
              await enqueueOrderedFlush();
              return;
            }
            const extraInstruction =
              queuedMidBatch.length > 0
                ? queuedMidBatch.map((q) => q.text.trim()).filter(Boolean).join('\n')
                : undefined;

            const validEntries = chunkEntries.filter((e) => {
              const spec = outline.slides[e.idx];
              return Boolean(spec && project.slides.some((s) => s.id === spec.id));
            });
            if (validEntries.length < 2 || typeof host.generateSlidesBatchFromSpecs !== 'function') {
              for (const e of chunkEntries) await runSlideSlot(e);
              return;
            }

            const batchStart = Date.now();
            const batchLabels: string[] = [];
            for (const e of validEntries) {
              attemptedIndices.add(e.idx);
              const spec = outline.slides[e.idx];
              const actualIdx = project.slides.findIndex((s) => s.id === spec.id);
              const slide = project.slides[actualIdx]!;
              const displayIdx = actualIdx >= 0 ? actualIdx : e.idx;
              if (!fullDeckBuild && slide.sectionHtml && slide.status !== 'generating') {
                host.pushRevision(slide, tr('按大纲重新生成前快照'));
                slide.status = 'generating';
              }
              batchLabels.push(`P${pad2(displayIdx + 1)}`);
              activeSlidesMap.set(e.idx, {
                slideIndex: displayIdx,
                label: `P${pad2(displayIdx + 1)} · ${spec.title}`,
                startedAt: batchStart,
              });
            }
            syncLiveSlideStep(undefined, true);
            host.setProgress({
              stage: 'slides',
              label: tr('正在微批生成 {0}（{1}/{2}）', batchLabels.join(tr('、')), done, total),
              done,
              total,
            });

            let resultsMap: Map<number, GeneratedSlideResult> | null = null;
            try {
              resultsMap = await host.generateSlidesBatchFromSpecs({
                outline,
                items: validEntries.map((e) => {
                  const spec = outline.slides[e.idx];
                  const note = chartFallbackNotes.get(spec.id);
                  return {
                    slideIndex: e.idx,
                    slideSpec: spec,
                    ...(note ? { chartFallbackNote: note } : {}),
                  };
                }),
                brief: slideBrief,
                ...(project.uploadedImages?.length ? { uploadedImages: project.uploadedImages } : {}),
                ...(visibleRecordsForBatch.length > 0 ? { visibleLibraryRecords: visibleRecordsForBatch } : {}),
                ...(extraInstruction ? { extraInstruction } : {}),
                cacheKey: batchCacheKey,
                onUsage: recordSlideUsage,
                signal,
              });
            } catch (err) {
              if (signal.aborted) throw err;
              resultsMap = null;
            } finally {
              for (const e of validEntries) activeSlidesMap.delete(e.idx);
            }

            const perSlideDuration = Math.round((Date.now() - batchStart) / Math.max(1, validEntries.length));
            const fallbackEntries: { idx: number; slot: number }[] = [];
            for (const e of validEntries) {
              const hit = resultsMap?.get(e.idx);
              if (hit) {
                readyBySlot[e.slot] = {
                  ok: true,
                  idx: e.idx,
                  ...hit,
                  durationMs: perSlideDuration,
                };
              } else {
                attemptedIndices.delete(e.idx);
                fallbackEntries.push(e);
              }
            }
            if (fallbackEntries.length < validEntries.length) {
              await enqueueOrderedFlush();
            }
            // Transparently fall back to single-slide generation for any slide omitted/failed by the micro-batch!
            for (const e of fallbackEntries) {
              await runSlideSlot(e);
            }
            if (batchBudgetMs > 0 && attemptedIndices.size > 0 && Date.now() - batchStartedAt >= batchBudgetMs) {
              budgetCutOff = true;
            }
          };

          for (const grp of groups) {
            if (grp.kind === 'single') {
              await runSlideSlot(grp.entry);
              continue;
            }
            const validChunks = grp.chunks.map((chunkEntries) =>
              chunkEntries.filter((e) => {
                const spec = outline.slides[e.idx];
                return Boolean(spec && project.slides.some((s) => s.id === spec.id));
              }),
            );
            const useWarmSession =
              typeof host.runSlidesMicroBatchSession === 'function' &&
              validChunks.length >= 2 &&
              validChunks.every((c) => c.length >= 2);

            if (!useWarmSession) {
              for (const chunkEntries of grp.chunks) {
                await runColdMicroChunk(chunkEntries);
              }
              continue;
            }

            if (signal.aborted || pausedForInterjection || budgetCutOff) {
              for (const chunkEntries of grp.chunks) {
                for (const e of chunkEntries) readyBySlot[e.slot] = { skipped: true, idx: e.idx };
              }
              await enqueueOrderedFlush();
              continue;
            }
            if (batchBudgetMs > 0 && attemptedIndices.size > 0 && Date.now() - batchStartedAt >= batchBudgetMs) {
              budgetCutOff = true;
              for (const chunkEntries of grp.chunks) {
                for (const e of chunkEntries) readyBySlot[e.slot] = { skipped: true, idx: e.idx };
              }
              await enqueueOrderedFlush();
              continue;
            }
            const queuedBeforeRun = params.interjections?.peek() ?? [];
            if (queuedBeforeRun.some((q) => pauseBatchRe.test(q.text))) {
              pausedForInterjection = true;
              for (const chunkEntries of grp.chunks) {
                for (const e of chunkEntries) readyBySlot[e.slot] = { skipped: true, idx: e.idx };
              }
              await enqueueOrderedFlush();
              continue;
            }

            const startedChunkIndices = new Set<number>();
            const completedChunkIndices = new Set<number>();
            const chunkStartMs = new Map<number, number>();
            const deferredFallbackEntries: { idx: number; slot: number }[] = [];

            const sessionChunks: SlidesMicroBatchChunkInput[] = validChunks.map((chunkEntries) => ({
              items: chunkEntries.map((e) => {
                const spec = outline.slides[e.idx];
                const note = chartFallbackNotes.get(spec.id);
                return {
                  slideIndex: e.idx,
                  slideSpec: spec,
                  ...(note ? { chartFallbackNote: note } : {}),
                };
              }),
              getExtraInstruction: () => {
                const queued = params.interjections?.peek() ?? [];
                return queued.length > 0
                  ? queued.map((q) => q.text.trim()).filter(Boolean).join('\n')
                  : undefined;
              },
            }));

            try {
              await host.runSlidesMicroBatchSession!({
                outline,
                chunks: sessionChunks,
                brief: slideBrief,
                ...(project.uploadedImages?.length ? { uploadedImages: project.uploadedImages } : {}),
                ...(visibleRecordsForBatch.length > 0 ? { visibleLibraryRecords: visibleRecordsForBatch } : {}),
                cacheKey: batchCacheKey,
                shouldStop: () => {
                  if (signal.aborted || pausedForInterjection || budgetCutOff) return true;
                  if (batchBudgetMs > 0 && attemptedIndices.size > 0 && Date.now() - batchStartedAt >= batchBudgetMs) {
                    budgetCutOff = true;
                    return true;
                  }
                  const queued = params.interjections?.peek() ?? [];
                  if (queued.some((q) => pauseBatchRe.test(q.text))) {
                    pausedForInterjection = true;
                    return true;
                  }
                  return false;
                },
                onChunkStart: (cIdx) => {
                  startedChunkIndices.add(cIdx);
                  const chunkEntries = validChunks[cIdx] ?? [];
                  const batchStart = Date.now();
                  chunkStartMs.set(cIdx, batchStart);
                  const batchLabels: string[] = [];
                  for (const e of chunkEntries) {
                    attemptedIndices.add(e.idx);
                    const spec = outline.slides[e.idx];
                    const actualIdx = project.slides.findIndex((s) => s.id === spec.id);
                    const slide = project.slides[actualIdx];
                    const displayIdx = actualIdx >= 0 ? actualIdx : e.idx;
                    if (slide && !fullDeckBuild && slide.sectionHtml && slide.status !== 'generating') {
                      host.pushRevision(slide, tr('按大纲重新生成前快照'));
                      slide.status = 'generating';
                    }
                    batchLabels.push(`P${pad2(displayIdx + 1)}`);
                    activeSlidesMap.set(e.idx, {
                      slideIndex: displayIdx,
                      label: `P${pad2(displayIdx + 1)} · ${spec.title}`,
                      startedAt: batchStart,
                    });
                  }
                  syncLiveSlideStep(undefined, true);
                  host.setProgress({
                    stage: 'slides',
                    label: tr('正在微批生成 {0}（{1}/{2}）', batchLabels.join(tr('、')), done, total),
                    done,
                    total,
                  });
                },
                onChunkComplete: async (cIdx, resultsMap) => {
                  completedChunkIndices.add(cIdx);
                  const chunkEntries = validChunks[cIdx] ?? [];
                  for (const e of chunkEntries) activeSlidesMap.delete(e.idx);
                  const startedAt = chunkStartMs.get(cIdx) ?? Date.now();
                  const perSlideDuration = Math.round((Date.now() - startedAt) / Math.max(1, chunkEntries.length));
                  let hitCount = 0;
                  for (const e of chunkEntries) {
                    const hit = resultsMap?.get(e.idx);
                    if (hit) {
                      hitCount += 1;
                      readyBySlot[e.slot] = {
                        ok: true,
                        idx: e.idx,
                        ...hit,
                        durationMs: perSlideDuration,
                      };
                    } else {
                      attemptedIndices.delete(e.idx);
                      deferredFallbackEntries.push(e);
                    }
                  }
                  if (hitCount > 0) {
                    await enqueueOrderedFlush();
                  }
                  if (batchBudgetMs > 0 && attemptedIndices.size > 0 && Date.now() - batchStartedAt >= batchBudgetMs) {
                    budgetCutOff = true;
                  }
                },
                onUsage: recordSlideUsage,
                signal,
              });
            } catch (err) {
              if (signal.aborted) throw err;
            } finally {
              for (const chunkEntries of validChunks) {
                for (const e of chunkEntries) activeSlidesMap.delete(e.idx);
              }
            }

            // Reconcile any uncompleted chunks & run deferred single-slide fallbacks AFTER the
            // persistent session has closed (so `runSerializedAgyJson` mutex is completely released).
            for (let cIdx = 0; cIdx < validChunks.length; cIdx += 1) {
              if (completedChunkIndices.has(cIdx)) continue;
              const chunkEntries = validChunks[cIdx];
              if (startedChunkIndices.has(cIdx) && !signal.aborted && !pausedForInterjection && !budgetCutOff) {
                for (const e of chunkEntries) {
                  attemptedIndices.delete(e.idx);
                  deferredFallbackEntries.push(e);
                }
              } else {
                for (const e of chunkEntries) {
                  readyBySlot[e.slot] = { skipped: true, idx: e.idx };
                }
              }
            }
            await enqueueOrderedFlush();
            for (const e of deferredFallbackEntries) {
              await runSlideSlot(e);
            }
          }
        } else if (primeFirstSlide) {
          await runSlideSlot(allSlots[0]);
          if (!signal.aborted && !pausedForInterjection && !budgetCutOff && allSlots.length > 1) {
            let launched = 0;
            await runPool(
              allSlots.slice(1),
              concurrency,
              async (entry) => {
                const wave = launched++;
                if (fanoutStaggerMs > 0 && wave > 0 && wave < concurrency) {
                  await new Promise((r) => setTimeout(r, fanoutStaggerMs * wave));
                }
                await runSlideSlot(entry);
              },
              () => signal.aborted || pausedForInterjection || budgetCutOff,
            );
          }
        } else {
          await runPool(
            allSlots,
            concurrency,
            runSlideSlot,
            () => signal.aborted || pausedForInterjection || budgetCutOff,
          );
        }
        await commitChain;
        signal.throwIfAborted();
        if (host.project.id !== projectId) throw new Error(tr('已切换项目，本次页面生成已停止。'));

        const remainingSlideNumbers = targetIndices
          .filter((idx) => !attemptedIndices.has(idx))
          .map((idx) => idx + 1);
        const isPartialBudgetChunk = budgetCutOff && remainingSlideNumbers.length > 0 && !pausedForInterjection;

        if (pausedForInterjection && !signal.aborted) {
          project.slides = project.slides.flatMap((s) =>
            s.status !== 'generating' ? [s] : prevById.has(s.id) ? [prevById.get(s.id)!] : [],
          );
          if (project.slides.length > 0) {
            await host.writeDeckAndSyncCanvas('reload');
          }
        }

        const anyStillGenerating = project.slides.some((s) => s.status === 'generating');
        project.phase = anyStillGenerating && isPartialBudgetChunk ? 'generating' : project.slides.length > 0 ? 'ready' : 'outline';
        if (!params.activeSlideJob && project.slideJob) {
          project.slideJob = undefined;
        }
        await host.saveProject();
        await host.emitStateChanged();

        const generatedProjectSlideNumbers = resolveProjectSlideNumbersByIds(project, generatedSlideIds);
        const isExplicitIncrementalBuild = Boolean(incrementalAllowedSet && incrementalAllowedSet.size > 0);
        const coveredFullDeck =
          !isExplicitIncrementalBuild &&
          (params.mode === 'build-deck' ||
            hasInProgressChunkedDeck ||
            (fullDeckBuild && targetIndices.length >= outline.slides.length) ||
            targetIndices.length >= outline.slides.length);
        const generatedNewlyAdded = generatedSlideIds.some((id) => !preExistingDoneIds.has(id));
        const isIncrementalCandidate =
          isExplicitIncrementalBuild || (!coveredFullDeck && preExistingDoneIds.size > 0 && generatedNewlyAdded);
        if (coveredFullDeck && !pausedForInterjection) {
          tracker.attemptedFullDeckBuild = true;
        } else if (isIncrementalCandidate && !pausedForInterjection) {
          for (const id of effectiveTargetIds) {
            if (isExplicitIncrementalBuild || !preExistingDoneIds.has(id)) {
              tracker.attemptedIncrementalSlideIds.add(id);
            }
          }
        }
        if (
          coveredFullDeck &&
          !pausedForInterjection &&
          !isPartialBudgetChunk &&
          !anyStillGenerating &&
          !failedSlides.length &&
          project.slides.length === outline.slides.length
        ) {
          tracker.builtFullDeck = true;
        } else if (isIncrementalCandidate && generatedSlideIds.length > 0) {
          for (const id of generatedSlideIds) tracker.incrementalBuiltSlideIds.add(id);
          for (const n of generatedProjectSlideNumbers) tracker.incrementalBuiltNumbers.add(n);
          if (!pausedForInterjection && !isPartialBudgetChunk && !anyStillGenerating) {
            tracker.builtIncrementalSlides = true;
          }
        }
        if (done > 0) {
          tracker.mutatedSlides = true;
          tracker.dirtySinceLastCheck = true;
          for (const id of generatedSlideIds) {
            tracker.mutatedSlideIds.add(id);
          }
        }

        const successCount = generatedSlideIds.length;
        const totalCompletedInDeck = project.slides.filter((s) => s.status === 'done' && !s.error).length;
        const hasCacheTotals =
          batchUsage.cachedInputTokens > 0 || (usageReports > 0 && cachedTelemetryReports === usageReports);
        const batchUsageSummary: AgentTokenUsage | undefined =
          batchUsage.totalTokens > 0
            ? {
                inputTokens: batchUsage.inputTokens,
                outputTokens: batchUsage.outputTokens,
                totalTokens: batchUsage.totalTokens,
                ...(hasCacheTotals ? { cachedInputTokens: batchUsage.cachedInputTokens } : {}),
                ...(batchUsage.cacheCreationTokens > 0 ? { cacheCreationTokens: batchUsage.cacheCreationTokens } : {}),
              }
            : undefined;
        const formatBatchTokens = (n: number) =>
          n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n);
        const batchCacheDetail =
          batchUsageSummary && batchUsageSummary.inputTokens > 0
            ? hasCacheTotals
              ? tr('缓存 {0}%', Math.min(100, Math.round((batchUsage.cachedInputTokens / batchUsageSummary.inputTokens) * 100)))
              : tr('缓存数据不完整')
            : '';
        const batchUsageSuffix = batchUsageSummary
          ? (' ' + tr('· 生页 {0} tokens{1}', formatBatchTokens(batchUsageSummary.totalTokens), batchCacheDetail ? tr('（{0}）', batchCacheDetail) : ''))
          : '';
        recorder.updateTool(
          stepId,
          {
            status: !isPartialBudgetChunk && total > 0 && failedSlides.length === total ? 'error' : 'done',
            title: pausedForInterjection
              ? tr('逐页生成页面与提词卡（已暂停于 {0} / {1}）', successCount, total)
              : isPartialBudgetChunk
                ? tr('逐页生成页面与提词卡（分段进度 {0} / {1}）', totalCompletedInDeck, outline.slides.length)
                : tr('逐页生成页面与提词卡（{0} / {1}）', successCount, total),
            detail: `${
              pausedForInterjection
                ? tr('收到运行中补充要求，已完成 {0} 页并暂停剩余页面生成', successCount)
                : isPartialBudgetChunk
                  ? tr('全篇进度 {0}/{1} · 剩余 {2} 页自动续批', totalCompletedInDeck, outline.slides.length, remainingSlideNumbers.length)
                  : failedSlides.length > 0
                    ? tr('成功 {0} 页，失败 {1} 页', successCount, failedSlides.length)
                    : tr('已生成 {0} 页画面', total)
            }${batchUsageSuffix}`,
            items: completedItems,
            progressDone: successCount,
            progressTotal: isPartialBudgetChunk ? successCount : total,
            completedSlides: [...completedSlides],
            activeSlides: [],
            upcomingSlides: [],
          },
          true,
        );

        return {
          callId: call.id,
          name: call.name,
          output: {
            ok: pausedForInterjection || isPartialBudgetChunk || failedSlides.length < total,
            ...(isPartialBudgetChunk
              ? {
                  partial: true,
                  generatedSlideNumbers: generatedProjectSlideNumbers,
                  remainingSlideNumbers,
                  totalCompletedInDeck,
                  totalSlidesInDeck: outline.slides.length,
                }
              : {
                  partial: false,
                  ...(generatedProjectSlideNumbers.length > 0
                    ? { generatedSlideNumbers: generatedProjectSlideNumbers }
                    : {}),
                }),
            generatedCount: successCount,
            pausedForInterjection,
            failedSlides,
            ...(batchUsageSummary ? { subcallUsage: batchUsageSummary } : {}),
            nextStepHint: pausedForInterjection
              ? '用户在批量生成途中发来了最新补充指令，请优先根据用户补充指令调整大纲或页面后再决定是否继续生成剩余页面。'
              : isPartialBudgetChunk
                ? `本批次已安全分段完成 ${successCount} 页（全篇进度 ${totalCompletedInDeck}/${outline.slides.length}），为避免单次 MCP 超时已提前返回。请立即继续调用 generate_slides_batch({ slideNumbers: ${JSON.stringify(remainingSlideNumbers)} }) 补齐剩余页面，不要停下询问用户！全部页面完成后再调用 check_deck_layout。`
                : !coveredFullDeck && generatedProjectSlideNumbers.length > 0
                  ? `请调用 check_deck_layout({ slideNumbers: ${JSON.stringify(generatedProjectSlideNumbers)} }) 仅质检本次重新生成的页面，避免误改其他无关页。`
                  : '请立即调用 check_deck_layout 执行 1920×1080 真实版面质检，确保零溢出与零孤字！',
          },
        };
      }

      case 'read_slide': {
        const slideNum = Math.round(Number(args.slideNumber) || 0);
        const slide = project.slides[slideNum - 1];
        if (!slide) {
          recorder.updateTool(stepId, { status: 'error', detail: tr('P{0} 不存在', pad2(slideNum)) }, true);
          return {
            callId: call.id,
            name: call.name,
            output: { ok: false, error: tr('页码 {0} 超出范围（当前共 {1} 页）', slideNum, project.slides.length) },
          };
        }
        const includeCards = args.includeCards !== false;
        const chartDesc = describeComposition(slide);
        const showcaseDesc = !slide.composition && slide.showcase
          ? describeShowcaseSlide(slide, project)
          : undefined;
        const sectionHtml = showcaseDesc ? showcaseDesc.sectionHtml : chartDesc.sectionHtml;
        const composition = chartDesc.composition;
        const showcase = showcaseDesc?.showcase;
        const redacted = redactBulkySlideHtml(sectionHtml, project.id);
        recorder.updateTool(
          stepId,
          {
            status: 'done',
            title: tr('读取 {0}{1}《{2}》', slideScopePrefix(project), pad2(slideNum), slide.title),
            detail: tr('版式 {0} · {1} chars{2}', slide.layoutId, redacted.html.length.toLocaleString(), redacted.redactedCount > 0 ? tr('（已折叠 {0} 处大体积内联图/SVG，edit_slide 时自动还原）', redacted.redactedCount) : ''),
            slideIndex: slideNum - 1,
          },
          true,
        );
        return {
          callId: call.id,
          name: call.name,
          output: {
            ok: true,
            slideNumber: slideNum,
            layoutId: slide.layoutId,
            chapter: slide.chapter,
            title: slide.title,
            conclusion: slide.conclusion,
            skip: Boolean(slide.skip),
            budgetSec: slide.budgetSec,
            ...(includeCards ? { cards: slide.cards ?? null } : {}),
            ...(composition && { composition }),
            ...(showcase && { showcase }),
            sectionHtml: redacted.html,
            ...(redacted.redactedCount > 0
              ? {
                  redactedPayloads: redacted.redactedCount,
                  redactionNote:
                    '大体积 base64/SVG 与受管图标内部几何已用占位符折叠；edit_slide / write_slide 保留原占位符即可自动还原。更换受管图标时只需修改 data-studio-icon="<新assetId>"（勿修改 data-studio-icon-applied）或替换为 <span data-studio-icon="<新assetId>" style="..."></span>。',
                }
              : {}),
          },
        };
      }

      case 'edit_chart': {
        const num = Number(args.slideNumber);
        const idx = num - 1;
        const slide = project.slides[idx];
        if (project.kind === 'template' || !Number.isInteger(num) || !slide?.composition ||
            !host.commitChart || params.activeStep === 'outline') throw stale();
        const scopeErr = checkSlideMutationGuard(project, params, tracker, num, slide);
        if (scopeErr) throw new Error(scopeErr);
        signal.throwIfAborted();
        const expected = mutationKey(project, slide);
        const change = planChartEdit(slide, args, params.userPrompt, params.refTarget);
        if (digest(change.spec) === slide.composition.specKey) {
          recorder.updateTool(stepId, { status: 'done', detail: tr('组件已符合要求，未重复写入') }, true);
          return { callId: call.id, name: call.name, output: { ok: true, unchanged: true } };
        }
        const [rendered] = await renderChanges(project, [chartPage(project, slide, idx, change)], signal);
        const kind = change.spec.blocks.find(b => b.id === args.blockId)!.kind;
        const reason = tr('更新{0}', tr(blockNames[kind]));
        await host.commitChart(idx, expected, { ...rendered, title: change.title, conclusion: change.conclusion }, reason, signal);
        const current = project.slides[idx];
        recordMutatedSlide(tracker, current);
        host.focusSlide(idx);
        await host.emitStateChanged();
        recorder.updateTool(stepId, { status: 'done', slideIndex: idx, detail: reason }, true);
        return { callId: call.id, name: call.name, output: { ok: true, composition: describeComposition(current).composition } };
      }

      case 'edit_showcase_block': {
        const num = Number(args.slideNumber);
        const idx = num - 1;
        const slide = project.slides[idx];
        if (project.kind === 'template' || !Number.isInteger(num) || !slide?.showcase || params.activeStep === 'outline') {
          throw showcaseStaleError();
        }
        const scopeErr = checkSlideMutationGuard(project, params, tracker, num, slide);
        if (scopeErr) throw new Error(scopeErr);
        signal.throwIfAborted();
        const expected = showcaseMutationKey(project, slide);
        const visibleRecordsForShowcase = await resolveVisibleRecords();
        const rawChange = planShowcaseEdit(slide, args, project, params.refTarget, {
          libraryRecords: visibleRecordsForShowcase,
        });
        const materializedShowcase = await materializeShowcaseSpecAssets(rawChange.spec, {
          project,
          visibleRecords: visibleRecordsForShowcase,
          materializeAsset: materializeLibraryAssetForAgent,
        });
        const change = { ...rawChange, spec: materializedShowcase.spec };
        if (
          showcaseDigest(change.spec) === slide.showcase.specKey &&
          change.title === slide.title &&
          change.conclusion === slide.conclusion
        ) {
          recorder.updateTool(stepId, { status: 'done', detail: tr('展示原语已符合要求，未重复写入') }, true);
          return { callId: call.id, name: call.name, output: { ok: true, unchanged: true } };
        }
        const page = buildShowcasePageForSlide(project, slide, idx, change);
        const rendered = compileShowcasePage(page);
        const block = change.spec.blocks.find((b) => b.id === args.blockId);
        const reason = tr('更新{0}', block ? tr(SHOWCASE_BLOCK_NAMES[block.kind]) : tr('展示组件'));
        if (host.commitShowcase) {
          await host.commitShowcase(
            idx,
            expected,
            { ...rendered, title: change.title, conclusion: change.conclusion },
            reason,
            signal,
          );
        } else {
          host.pushRevision(slide, reason);
          slide.title = change.title;
          slide.conclusion = change.conclusion;
          const os = project.outline?.slides.find((o) => o.id === slide.id);
          if (os) {
            os.title = change.title;
            os.conclusion = change.conclusion;
          }
          slide.showcase = rendered.showcase;
          updateSlideHtmlAndCheckStale(slide, rendered.sectionHtml);
          await host.writeDeckAndSyncCanvas('single', idx);
        }
        const current = project.slides[idx];
        recordMutatedSlide(tracker, current);
        host.focusSlide(idx);
        await host.emitStateChanged();
        recorder.updateTool(stepId, { status: 'done', slideIndex: idx, detail: reason }, true);
        return {
          callId: call.id,
          name: call.name,
          output: { ok: true, showcase: describeShowcaseSlide(current, project).showcase },
        };
      }

      case 'edit_slide': {
        const slideNum = Math.round(Number(args.slideNumber) || 0);
        const idx = slideNum - 1;
        const slide = project.slides[idx];
        const prefix = slideScopePrefix(project);
        if (!slide) {
          recorder.updateTool(stepId, { status: 'error', detail: tr('{0}{1} 不存在', prefix, pad2(slideNum)) }, true);
          return {
            callId: call.id,
            name: call.name,
            output: { ok: false, error: tr('页码 {0} 超出范围（当前共 {1} 页）', slideNum, project.slides.length) },
          };
        }

        const editScopeErr = checkSlideMutationGuard(project, params, tracker, slideNum, slide);
        if (editScopeErr) {
          recorder.updateTool(
            stepId,
            {
              status: 'error',
              title: tr('精准编辑 {0}{1}《{2}》', prefix, pad2(slideNum), slide.title),
              detail: tr('防扩散保护已拦截非目标页修改'),
              slideIndex: idx,
            },
            true,
          );
          return { callId: call.id, name: call.name, output: { ok: false, error: editScopeErr } };
        }

        const rawEdits =
          coerceJsonArg<{ oldString: string; newString: string; replaceAll?: boolean }[]>(args.edits, 'array') ?? [];
        const hasTitleChange = typeof args.title === 'string' && args.title.trim().length > 0;
        const hasConclusionChange = typeof args.conclusion === 'string';
        const cardsPatch = coerceJsonArg<Record<string, unknown>>(args.cardsPatch, 'object') ?? null;
        if (rawEdits.length === 0 && !hasTitleChange && !hasConclusionChange && !cardsPatch) {
          recorder.updateTool(
            stepId,
            {
              status: 'error',
              title: tr('精准编辑 {0}{1}《{2}》', prefix, pad2(slideNum), slide.title),
              detail: tr('未提供 edits / title / conclusion / cardsPatch'),
              slideIndex: idx,
            },
            true,
          );
          return {
            callId: call.id,
            name: call.name,
            output: {
              ok: false,
              error: tr('未提供任何可应用的修改：请至少传入 edits、title、conclusion 或 cardsPatch 之一。'),
            },
          };
        }

        let diff: { before: string; after: string } | undefined;
        let revisionPushed = false;
        const beforeVisibleCopy = rawEdits.length > 0 ? extractSlideCopyText(slide.sectionHtml) : '';
        if (rawEdits.length > 0) {
          // Strict 3-step commit pipeline:
          // (1) restoreRedactedSlideHtml + surgical edit (without premature sanitizeSectionHtml)
          const patched = applySurgicalSectionEdits(slide.sectionHtml, rawEdits, project.id, {
            skipSanitize: true,
          });
          if (!patched.ok) {
            recorder.updateTool(
              stepId,
              {
                status: 'error',
                title: tr('精准编辑 {0}{1}《{2}》', prefix, pad2(slideNum), slide.title),
                detail: patched.error.slice(0, 80),
                slideIndex: idx,
              },
              true,
            );
            return {
              callId: call.id,
              name: call.name,
              output: { ok: false, error: patched.error },
            };
          }
          // (2) resolveAndMaterializeSlideAssets(..., mode: 'strict')
          const resolvedAssets = await resolveSlideHtmlAssetsStrict(patched.html);
          if (resolvedAssets.invalidAssetIds.length > 0) {
            const errMsg = formatInvalidAssetRefsError(resolvedAssets.invalidAssetIds);
            recorder.updateTool(
              stepId,
              {
                status: 'error',
                title: tr('精准编辑 {0}{1}《{2}》', prefix, pad2(slideNum), slide.title),
                detail: tr('资源库资产引用校验失败'),
                slideIndex: idx,
              },
              true,
            );
            return {
              callId: call.id,
              name: call.name,
              output: {
                ok: false,
                error: errMsg,
                invalidAssetIds: resolvedAssets.invalidAssetIds,
              },
            };
          }
          // (3) sanitizeSectionHtml()
          const sanitizedEdited = sanitizeSectionHtml(resolvedAssets.html).trim();
          const secMatch = sanitizedEdited.match(/<section\b[\s\S]*<\/section>/i);
          if (!secMatch) {
            const errMsg = '编辑后破坏了顶层 <section>...</section> 闭合标签，本次修改已拒绝。';
            recorder.updateTool(
              stepId,
              {
                status: 'error',
                title: tr('精准编辑 {0}{1}《{2}》', prefix, pad2(slideNum), slide.title),
                detail: errMsg,
                slideIndex: idx,
              },
              true,
            );
            return { callId: call.id, name: call.name, output: { ok: false, error: errMsg } };
          }
          const finalEditedHtml = secMatch[0];

          const reflow = slide.composition
            ? (await reflowEdits(project, [{ idx, nextHtml: finalEditedHtml }], signal)).get(idx) : undefined;
          const showcaseReflow = !reflow && slide.showcase
            ? reflowShowcaseEdits(project, [{ idx, nextHtml: finalEditedHtml }]).get(idx) : undefined;
          host.pushRevision(slide, String(args.reason || tr('Agent 局部编辑')).trim().slice(0, 32));
          revisionPushed = true;
          if (reflow) slide.composition = reflow.composition;
          if (showcaseReflow) slide.showcase = showcaseReflow.showcase;
          updateSlideHtmlAndCheckStale(
            slide,
            reflow?.sectionHtml ?? showcaseReflow?.sectionHtml ?? finalEditedHtml,
            Boolean(cardsPatch),
          );
          diff = buildCompactEditDiff(rawEdits);
        }

        if (!revisionPushed) {
          host.pushRevision(
            slide,
            String(args.reason || (cardsPatch ? tr('Agent 更新提词卡') : tr('Agent 更新页面元信息'))).trim().slice(0, 32),
          );
        }

        if (hasTitleChange) {
          slide.title = (args.title as string).trim();
          const outSpec = project.outline?.slides.find((os) => os.id === slide.id);
          if (outSpec) outSpec.title = slide.title;
        }
        if (hasConclusionChange) {
          slide.conclusion = (args.conclusion as string).trim();
          const outSpec = project.outline?.slides.find((os) => os.id === slide.id);
          if (outSpec) outSpec.conclusion = slide.conclusion;
        }

        if (cardsPatch) {
          host.pushScriptRevision?.(
            slide,
            String(args.reason || tr('Agent 更新讲稿与提词卡')).trim().slice(0, 32),
            'agent',
          );
          slide.cards = buildCardsFromInput(cardsPatch, slide.title, slide.budgetSec, slide.cards);
          stampSlideCardsAligned(slide);
        }
        slide.status = 'done';
        slide.error = undefined;
        syncSlideOutlineHash(project, slide);
        markTemplateDirtyIfPublished(project);

        await host.writeDeckAndSyncCanvas('single', idx);
        host.focusSlide(idx);
        await host.emitStateChanged();

        recordMutatedSlide(tracker, slide);

        recorder.updateTool(
          stepId,
          {
            status: 'done',
            title: tr('精准编辑 {0}{1}《{2}》', prefix, pad2(slideNum), slide.title),
            detail: `${rawEdits.length > 0 ? tr('{0} 处版面替换', rawEdits.length) : ''}${
              cardsPatch ? tr('{0}已同步提词卡', rawEdits.length > 0 ? ' · ' : '') : ''
            }`,
            slideIndex: idx,
            ...(diff ? { diff } : {}),
          },
          true,
        );

        const copyTextChanged =
          rawEdits.length > 0 && extractSlideCopyText(slide.sectionHtml) !== beforeVisibleCopy;
        const copyAudit = copyTextChanged
          ? runPassiveSlideCopyGuardrail(
              project,
              [{ slideNumber: slideNum, title: slide.title, sectionHtml: slide.sectionHtml }],
              tracker,
            )
          : undefined;

        return {
          callId: call.id,
          name: call.name,
          output: {
            ok: true,
            slideNumber: slideNum,
            appliedEdits: rawEdits.length,
            updatedCards: Boolean(cardsPatch),
            ...(copyAudit ? { copyAudit } : {}),
          },
        };
      }

      case 'inspect_deck_styles': {
        if (project.slides.length === 0) {
          recorder.updateTool(stepId, { status: 'done', detail: tr('当前尚无已生成页面') }, true);
          return {
            callId: call.id,
            name: call.name,
            output: { ok: true, totalSlides: 0, inspectedSlides: [], topColors: [], topFonts: [], topFontSizes: [] },
          };
        }
        const rawNums = Array.isArray(args.slideNumbers)
          ? (args.slideNumbers as unknown[])
              .map((n) => Math.round(Number(n)))
              .filter((n) => n >= 1 && n <= project.slides.length)
          : [];
        const targetNums =
          rawNums.length > 0 ? [...new Set(rawNums)].sort((a, b) => a - b) : project.slides.map((_, i) => i + 1);
        const query = typeof args.query === 'string' ? args.query.trim() : '';

        const colorMap = new Map<string, { count: number; slides: Set<number> }>();
        const fontMap = new Map<string, { count: number; slides: Set<number> }>();
        const sizeMap = new Map<string, { count: number; slides: Set<number> }>();
        let cssVarSlides = 0;
        const queryPerSlide: { slideNumber: number; title: string; count: number }[] = [];
        let queryTotal = 0;

        const bump = (map: Map<string, { count: number; slides: Set<number> }>, key: string, slideNum: number) => {
          const entry = map.get(key) ?? { count: 0, slides: new Set<number>() };
          entry.count += 1;
          entry.slides.add(slideNum);
          map.set(key, entry);
        };

        const queryRe = query ? new RegExp(escapeRegexLiteral(query), 'gi') : null;
        for (const num of targetNums) {
          const slide = project.slides[num - 1];
          const html = slide?.sectionHtml || '';
          if (html.includes('var(--')) cssVarSlides += 1;

          for (const m of html.matchAll(/#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{3})(?![0-9a-fA-F])/g)) {
            let hex = m[0].toUpperCase();
            if (hex.length === 4) {
              hex = `#${hex[1]}${hex[1]}${hex[2]}${hex[2]}${hex[3]}${hex[3]}`;
            }
            bump(colorMap, hex, num);
          }
          for (const m of html.matchAll(/rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*[0-9.]+)?\s*\)/gi)) {
            bump(colorMap, m[0].replace(/\s+/g, ' ').toLowerCase(), num);
          }
          for (const m of html.matchAll(/font-family\s*:\s*([^;"'<]+)/gi)) {
            const cleaned = m[1].trim().replace(/\s+/g, ' ');
            if (cleaned) bump(fontMap, cleaned.slice(0, 80), num);
          }
          for (const m of html.matchAll(/font-size\s*:\s*([0-9.]+(?:px|rem|em|pt))/gi)) {
            bump(sizeMap, m[1].toLowerCase(), num);
          }
          if (queryRe) {
            const matches = html.match(queryRe);
            const cnt = matches ? matches.length : 0;
            if (cnt > 0) {
              queryTotal += cnt;
              queryPerSlide.push({ slideNumber: num, title: slide.title, count: cnt });
            }
          }
        }

        const toSortedList = <K extends string>(
          map: Map<string, { count: number; slides: Set<number> }>,
          field: K,
          limit: number,
        ) =>
          [...map.entries()]
            .sort((a, b) => b[1].count - a[1].count)
            .slice(0, limit)
            .map(([val, meta]) => ({
              [field]: val,
              count: meta.count,
              slides: [...meta.slides].sort((a, b) => a - b),
            }));

        const styleId = project.outline?.styleId ?? 'cobalt-white';
        const activeOverrides =
          project.kind === 'template'
            ? extractTemplateThemeOverrides(project.templateDraft)
            : (project.outline?.themeOverrides ?? {});
        const resolvedTokens = resolveDeckThemeTokens(styleId, activeOverrides);

        const topColors = toSortedList(colorMap, 'color', 20);
        const topFonts = toSortedList(fontMap, 'font', 10);
        const topFontSizes = toSortedList(sizeMap, 'size', 12);

        recorder.updateTool(
          stepId,
          {
            status: 'done',
            detail: tr('已盘点 {0} 页 · {1} 种色值{2}', targetNums.length, topColors.length, query ? (' ' + tr('· 命中「{0}」{1} 处', query.slice(0, 16), queryTotal)) : ''),
          },
          true,
        );

        return {
          callId: call.id,
          name: call.name,
          output: {
            ok: true,
            totalSlides: project.slides.length,
            inspectedSlides: targetNums,
            styleId,
            themeTokens: resolvedTokens,
            activeThemeOverrides: activeOverrides,
            usesCssVarsSlides: cssVarSlides,
            topColors,
            topFonts,
            topFontSizes,
            ...(query ? { queryMatches: { query, totalMatches: queryTotal, perSlide: queryPerSlide } } : {}),
          },
        };
      }

      case 'batch_edit_slides': {
        if (project.slides.length === 0) {
          recorder.updateTool(stepId, { status: 'error', detail: tr('当前尚无已生成页面') }, true);
          return { callId: call.id, name: call.name, output: { ok: false, error: tr('当前尚无已生成页面可编辑') } };
        }
        const rawReplacements =
          coerceJsonArg<{ oldString?: string; newString?: string; caseInsensitive?: boolean }[]>(
            args.replacements,
            'array',
          ) ?? [];
        const replacements = rawReplacements
          .filter((r) => r && typeof r.oldString === 'string' && typeof r.newString === 'string' && r.oldString.length > 0)
          .slice(0, 20) as { oldString: string; newString: string; caseInsensitive?: boolean }[];
        if (replacements.length === 0) {
          recorder.updateTool(stepId, { status: 'error', detail: tr('replacements 不能为空') }, true);
          return {
            callId: call.id,
            name: call.name,
            output: { ok: false, error: tr('replacements 至少需包含 1 条非空 oldString -> newString 替换规则') },
          };
        }

        const dryRun = Boolean(args.dryRun);
        const rawNums = Array.isArray(args.slideNumbers)
          ? (args.slideNumbers as unknown[]).map((n) => Math.round(Number(n)))
          : [];
        if (rawNums.some((n) => !Number.isInteger(n) || n < 1 || n > project.slides.length)) {
          recorder.updateTool(stepId, { status: 'error', detail: tr('页码超出范围') }, true);
          return {
            callId: call.id,
            name: call.name,
            output: { ok: false, error: tr('slideNumbers 存在越界页码（有效范围 1..{0}）', project.slides.length) },
          };
        }
        const targetNums =
          rawNums.length > 0 ? [...new Set(rawNums)].sort((a, b) => a - b) : project.slides.map((_, i) => i + 1);

        // Atomic scope check BEFORE mutating any slide
        if (!dryRun) {
          for (const num of targetNums) {
            const slide = project.slides[num - 1];
            const scopeErr = checkSlideMutationGuard(project, params, tracker, num, slide);
            if (scopeErr) {
              recorder.updateTool(
                stepId,
                { status: 'error', detail: tr('防扩散保护已拦截跨页批量修改') },
                true,
              );
              return { callId: call.id, name: call.name, output: { ok: false, error: scopeErr } };
            }
          }
        }

        const staged: { idx: number; slideNum: number; nextHtml: string; count: number }[] = [];
        const perSlideReport: { slideNumber: number; title: string; replacements: number }[] = [];
        let totalReplacements = 0;

        for (const num of targetNums) {
          const idx = num - 1;
          const slide = project.slides[idx];
          let html = slide.sectionHtml || '';
          let count = 0;
          for (const rule of replacements) {
            const oldStr = restoreRedactedSlideHtml(rule.oldString, project.id);
            const newStr = restoreRedactedSlideHtml(rule.newString, project.id);
            const unresolvedRuleTokens = [
              ...findUnresolvedRedactedTokens(oldStr),
              ...findUnresolvedRedactedTokens(newStr),
            ];
            if (unresolvedRuleTokens.length > 0) {
              recorder.updateTool(stepId, { status: 'error', detail: tr('批量替换存在未还原的折叠资源占位符') }, true);
              return {
                callId: call.id,
                name: call.name,
                output: {
                  ok: false,
                  error: tr('replacements 包含无法还原的折叠占位符（{0}），请重新调用 read_slide 后再编辑。', unresolvedRuleTokens.slice(0, 3).join(', ')),
                },
              };
            }
            if (oldStr === newStr) continue;
            if (rule.caseInsensitive) {
              const re = new RegExp(escapeRegexLiteral(oldStr), 'gi');
              html = html.replace(re, () => {
                count += 1;
                return newStr;
              });
            } else {
              const parts = html.split(oldStr);
              if (parts.length > 1) {
                count += parts.length - 1;
                html = parts.join(newStr);
              }
            }
          }
          if (count > 0) {
            if (!/<section\b[\s\S]*<\/section>/i.test(html)) {
              recorder.updateTool(stepId, { status: 'error', detail: tr('第 {0} 页替换后结构损坏，已整批取消', num) }, true);
              return {
                callId: call.id,
                name: call.name,
                output: { ok: false, error: tr('替换会破坏第 {0} 页的 <section> 闭合结构，已原子中止本次批量修改', num) },
              };
            }
            staged.push({ idx, slideNum: num, nextHtml: html, count });
            perSlideReport.push({ slideNumber: num, title: slide.title, replacements: count });
            totalReplacements += count;
          }
        }

        if (dryRun) {
          recorder.updateTool(
            stepId,
            {
              status: 'done',
              detail: tr('预演命中 {0}/{1} 页 · 共 {2} 处', perSlideReport.length, targetNums.length, totalReplacements),
            },
            true,
          );
          return {
            callId: call.id,
            name: call.name,
            output: {
              ok: true,
              dryRun: true,
              scannedSlides: targetNums.length,
              matchedSlides: perSlideReport.length,
              totalReplacements,
              perSlide: perSlideReport,
            },
          };
        }

        if (staged.length === 0) {
          recorder.updateTool(stepId, { status: 'done', detail: tr('扫描 {0} 页 · 未命中匹配项', targetNums.length) }, true);
          return {
            callId: call.id,
            name: call.name,
            output: {
              ok: true,
              modifiedSlides: 0,
              totalReplacements: 0,
              note: '目标页面中未找到匹配的 oldString，建议先调用 inspect_deck_styles 核对实际色值/文案',
            },
          };
        }

        // Strict 3-step pipeline for batch_edit_slides:
        // Step (1) restoreRedactedSlideHtml + replacements finished above in `staged`.
        // Step (2) resolveAndMaterializeSlideAssets(..., mode: 'strict') atomically across all staged slides.
        // Step (3) sanitizeSectionHtml() before committing any slide mutation.
        const finalizedStaged: { idx: number; slideNum: number; nextHtml: string; count: number }[] = [];
        for (const item of staged) {
          const resolvedAssets = await resolveSlideHtmlAssetsStrict(item.nextHtml);
          if (resolvedAssets.invalidAssetIds.length > 0) {
            const errMsg = tr('第 {0} 页{1}', item.slideNum, formatInvalidAssetRefsError(resolvedAssets.invalidAssetIds));
            recorder.updateTool(
              stepId,
              { status: 'error', detail: tr('第 {0} 页资源库引用校验失败，已原子取消', item.slideNum) },
              true,
            );
            return {
              callId: call.id,
              name: call.name,
              output: {
                ok: false,
                error: errMsg,
                invalidAssetIds: resolvedAssets.invalidAssetIds,
              },
            };
          }
          const sanitized = sanitizeSectionHtml(resolvedAssets.html).trim();
          const secMatch = sanitized.match(/<section\b[\s\S]*<\/section>/i);
          if (!secMatch) {
            recorder.updateTool(
              stepId,
              { status: 'error', detail: tr('第 {0} 页净化后结构损坏，已整批取消', item.slideNum) },
              true,
            );
            return {
              callId: call.id,
              name: call.name,
              output: { ok: false, error: tr('替换会破坏第 {0} 页的 <section> 闭合结构，已原子中止本次批量修改', item.slideNum) },
            };
          }
          finalizedStaged.push({ ...item, nextHtml: secMatch[0] });
        }

        const reason = String(args.reason || tr('Agent 批量样式替换')).trim().slice(0, 32);
        const copyChangedInputs: SlideCopyAuditInput[] = [];
        const reflowed = await reflowEdits(project, finalizedStaged, signal);
        for (const item of finalizedStaged) {
          const slide = project.slides[item.idx];
          const beforeText = extractSlideCopyText(slide.sectionHtml);
          host.pushRevision(slide, reason);
          const candidate = reflowed.get(item.idx);
          if (candidate) slide.composition = candidate.composition;
          updateSlideHtmlAndCheckStale(slide, candidate?.sectionHtml ?? item.nextHtml, false);
          if (extractSlideCopyText(slide.sectionHtml) !== beforeText) {
            copyChangedInputs.push({
              slideNumber: item.slideNum,
              title: slide.title,
              sectionHtml: slide.sectionHtml,
            });
          }
          slide.status = 'done';
          slide.error = undefined;
          syncSlideOutlineHash(project, slide);
          recordMutatedSlide(tracker, slide);
        }
        markTemplateDirtyIfPublished(project);

        await host.writeDeckAndSyncCanvas('reload');
        await host.emitStateChanged();

        const diff = buildCompactEditDiff(
          replacements.map((r) => ({ oldString: r.oldString, newString: r.newString })),
        );

        recorder.updateTool(
          stepId,
          {
            status: 'done',
            detail: tr('已批量更新 {0} 页 · 共 {1} 处替换', staged.length, totalReplacements),
            ...(diff ? { diff } : {}),
          },
          true,
        );

        const copyAudit =
          copyChangedInputs.length > 0
            ? runPassiveSlideCopyGuardrail(project, copyChangedInputs, tracker)
            : undefined;

        return {
          callId: call.id,
          name: call.name,
          output: {
            ok: true,
            modifiedSlides: staged.length,
            totalReplacements,
            perSlide: perSlideReport,
            ...(copyAudit ? { copyAudit } : {}),
          },
        };
      }

      case 'update_theme_tokens': {
        const scope = resolveChatMutationScope(project, params, tracker);
        if (scope.mode === 'read-only') {
          const err =
            '【只读检查保护已拦截】本轮用户仅要求检查/体检文案，未授权修改主题或页面！请仅通过 audit_deck_copy 返回问题清单与建议。';
          recorder.updateTool(stepId, { status: 'error', detail: tr('只读检查保护已拦截主题修改') }, true);
          return { callId: call.id, name: call.name, output: { ok: false, error: err } };
        }
        if (project.slides.length > 1 && scope.mode !== 'unrestricted') {
          const pfx = slideScopePrefix(project);
          const unit = project.kind === 'template' ? '版式' : '页';
          const curNum =
            scope.mode === 'single-active' || scope.mode === 'scoped'
              ? (scope.primarySlideNumber ?? [...scope.allowedSlideNumbers][0] ?? 1)
              : (params.activeSlideIndex ?? 0) + 1;
          const err =
            `【防扩散保护】update_theme_tokens 会修改整套 ${project.slides.length} ${unit}的全局主题变量，但当前用户未明确要求全局修改（当前仅限 ${pfx}${pad2(curNum)}）。` +
            `请先调用 ask_user 让用户二选一（「仅调整当前 ${pfx}${pad2(curNum)}」vs「同步应用到整套全部 ${project.slides.length} ${unit}」），若仅改单页请改用 edit_slide。`;
          recorder.updateTool(stepId, { status: 'error', detail: tr('防扩散保护已拦截未确认的全局主题修改') }, true);
          return { callId: call.id, name: call.name, output: { ok: false, error: err } };
        }

        const reset = Boolean(args.reset);
        const rawTokens = coerceJsonArg<Record<string, unknown>>(args.tokens, 'object') ?? {};
        const syncInlineColors = args.syncInlineColors !== false;
        const styleId = project.outline?.styleId ?? 'cobalt-white';

        const prevOverrides: Record<string, string> =
          project.kind === 'template'
            ? extractTemplateThemeOverrides(project.templateDraft)
            : { ...(project.outline?.themeOverrides ?? {}) };
        const prevResolved = resolveDeckThemeTokens(styleId, prevOverrides);

        const nextOverrides: Record<string, string> = reset ? {} : { ...prevOverrides };
        const rejectedKeys: string[] = [];
        const appliedTokens: Record<string, string> = {};

        for (const [rawKey, rawVal] of Object.entries(rawTokens)) {
          const key = normalizeThemeTokenKey(rawKey);
          if (!key) {
            rejectedKeys.push(rawKey);
            continue;
          }
          const cleanVal = sanitizeThemeTokenValue(key, String(rawVal ?? ''));
          if (!cleanVal) {
            rejectedKeys.push(rawKey);
            continue;
          }
          nextOverrides[key] = cleanVal;
          appliedTokens[key] = cleanVal;
        }

        if (!reset && Object.keys(appliedTokens).length === 0) {
          recorder.updateTool(stepId, { status: 'error', detail: tr('未提供有效的主题变量') }, true);
          return {
            callId: call.id,
            name: call.name,
            output: {
              ok: false,
              error: tr('未提供有效主题变量（支持的键：{0}）', STUDIO_THEME_TOKEN_KEYS.join(', ')),
              rejectedKeys,
            },
          };
        }

        const nextResolved = resolveDeckThemeTokens(styleId, nextOverrides);
        const managed = project.slides.flatMap((s, idx) => s.composition ? [idx] : []);
        const candidates = await renderChanges(project, managed.map(idx => ({
          ...chartPage(project, project.slides[idx], idx), themeOverrides: nextOverrides,
        })), signal);
        const showcaseManaged = project.slides.flatMap((s, idx) => (!s.composition && s.showcase) ? [idx] : []);
        const showcaseCandidates = rethemeShowcaseSlides(project, showcaseManaged, {
          nextThemeOverrides: Object.keys(nextOverrides).length > 0 ? nextOverrides : undefined,
        });

        if (project.kind === 'template') {
          if (project.templateDraft) {
            project.templateDraft.themeOverrides =
              Object.keys(nextOverrides).length > 0 ? nextOverrides : undefined;
            if (reset) {
              project.templateDraft.accentColor = nextOverrides['--accent'] || nextResolved['--accent'];
              project.templateDraft.pageBg = nextOverrides['--bg'] || nextResolved['--bg'];
              if (nextOverrides['--accent-deep'] || nextOverrides['--surface']) {
                project.templateDraft.palette = [
                  project.templateDraft.accentColor,
                  nextOverrides['--accent-deep'] || nextResolved['--accent-deep'],
                  nextOverrides['--surface'] || nextResolved['--surface'],
                  project.templateDraft.pageBg,
                ];
              } else {
                project.templateDraft.palette = [
                  project.templateDraft.accentColor,
                  project.templateDraft.pageBg,
                ];
              }
            } else {
              if (nextOverrides['--accent']) project.templateDraft.accentColor = nextOverrides['--accent'];
              if (nextOverrides['--bg']) project.templateDraft.pageBg = nextOverrides['--bg'];
              if (
                nextOverrides['--accent'] ||
                nextOverrides['--accent-deep'] ||
                nextOverrides['--surface'] ||
                nextOverrides['--bg']
              ) {
                const accentVal =
                  nextOverrides['--accent'] || project.templateDraft.accentColor || nextResolved['--accent'];
                const bgVal = nextOverrides['--bg'] || project.templateDraft.pageBg || nextResolved['--bg'];
                const existingPalLen = (project.templateDraft.palette ?? []).filter(Boolean).length;
                const hasMidTokens = Boolean(
                  nextOverrides['--accent-deep'] || nextOverrides['--surface'] || existingPalLen >= 3,
                );
                if (hasMidTokens) {
                  const deepVal = nextOverrides['--accent-deep'] || nextResolved['--accent-deep'];
                  const surfaceVal = nextOverrides['--surface'] || nextResolved['--surface'];
                  project.templateDraft.palette = [accentVal, deepVal, surfaceVal, bgVal];
                } else {
                  project.templateDraft.palette = [accentVal, bgVal];
                }
              }
            }
            markTemplateDirtyIfPublished(project);
          }
        } else if (project.outline) {
          project.outline.themeOverrides = Object.keys(nextOverrides).length > 0 ? nextOverrides : undefined;
        }

        const colorDiffPairs: { oldString: string; newString: string }[] = [];
        for (const key of STUDIO_THEME_TOKEN_KEYS) {
          if (prevResolved[key].toLowerCase() !== nextResolved[key].toLowerCase()) {
            colorDiffPairs.push({ oldString: `${key}: ${prevResolved[key]}`, newString: `${key}: ${nextResolved[key]}` });
          }
        }

        managed.forEach((idx, i) => {
          const slide = project.slides[idx];
          host.pushRevision(slide, tr('组件更新主题前'));
          slide.composition = candidates[i].composition;
          updateSlideHtmlAndCheckStale(slide, candidates[i].sectionHtml);
          recordMutatedSlide(tracker, slide);
        });
        showcaseManaged.forEach((idx) => {
          const cand = showcaseCandidates.get(idx);
          if (!cand) return;
          const slide = project.slides[idx];
          host.pushRevision(slide, tr('展示原语更新主题前'));
          slide.showcase = cand.showcase;
          updateSlideHtmlAndCheckStale(slide, cand.sectionHtml);
          recordMutatedSlide(tracker, slide);
        });
        let inlineSyncedSlides = 0;
        let inlineReplacements = 0;
        if (syncInlineColors && project.slides.length > 0) {
          const hexPairs: { from: string; to: string }[] = [];
          for (const key of ['--accent', '--accent-deep', '--bg', '--surface', '--ink', '--body', '--muted', '--line'] as const) {
            const from = prevResolved[key];
            const to = nextResolved[key];
            if (from.toLowerCase() !== to.toLowerCase() && /^#[0-9a-f]{6}$/i.test(from) && /^#[0-9a-f]{6}$/i.test(to)) {
              hexPairs.push({ from, to });
            }
          }
          if (hexPairs.length > 0) {
            const reason = String(args.reason || tr('更新全局主题配色')).trim().slice(0, 32);
            project.slides.forEach((slide) => {
              if (slide.composition || slide.showcase) return;
              const { html, count } = replaceHexColorsSinglePass(slide.sectionHtml || '', hexPairs);
              if (count > 0 && /<section\b[\s\S]*<\/section>/i.test(html)) {
                host.pushRevision(slide, reason);
                updateSlideHtmlAndCheckStale(slide, html, false);
                syncSlideOutlineHash(project, slide);
                recordMutatedSlide(tracker, slide);
                inlineSyncedSlides += 1;
                inlineReplacements += count;
              }
            });
          }
        }

        tracker.mutatedSlides = true;
        await host.writeDeckAndSyncCanvas('reload');
        await host.emitStateChanged();

        const diff = colorDiffPairs.length > 0 ? buildCompactEditDiff(colorDiffPairs) : undefined;
        recorder.updateTool(
          stepId,
          {
            status: 'done',
            detail: `${reset ? tr('已重置主题变量') : tr('已更新 {0} 项主题变量', Object.keys(appliedTokens).length)}${
              inlineSyncedSlides > 0 ? (' ' + tr('· 同步 {0} 页内联色值（{1} 处）', inlineSyncedSlides, inlineReplacements)) : ''
            }`,
            ...(diff ? { diff } : {}),
          },
          true,
        );

        return {
          callId: call.id,
          name: call.name,
          output: {
            ok: true,
            reset,
            appliedTokens,
            resolvedTokens: nextResolved,
            inlineSyncedSlides,
            inlineReplacements,
            ...(rejectedKeys.length > 0 ? { rejectedKeys } : {}),
          },
        };
      }

      case 'write_slide': {
        const slideNum = Math.round(Number(args.slideNumber) || 0);
        const idx = slideNum - 1;
        const slide = project.slides[idx];
        if (!slide) {
          recorder.updateTool(stepId, { status: 'error', detail: tr('P{0} 不存在', pad2(slideNum)) }, true);
          return {
            callId: call.id,
            name: call.name,
            output: {
              ok: false,
              error: tr('页码 {0} 不存在（共 {1} 页）。如需新增页请先调用 manage_slides(action="insert")。', slideNum, project.slides.length),
            },
          };
        }

        const writeScopeErr = checkSlideMutationGuard(project, params, tracker, slideNum, slide);
        if (writeScopeErr) {
          recorder.updateTool(
            stepId,
            {
              status: 'error',
              title: tr('写入 {0}{1}《{2}》', slideScopePrefix(project), pad2(slideNum), slide.title),
              detail: tr('防扩散保护已拦截非目标页重写'),
              slideIndex: idx,
            },
            true,
          );
          return { callId: call.id, name: call.name, output: { ok: false, error: writeScopeErr } };
        }

        // Strict 3-step commit pipeline for write_slide:
        // (1) restoreRedactedSlideHtml + extract raw <section> (without premature sanitizeSectionHtml)
        const rawSectionInput =
          typeof args.sectionHtml === 'string' && args.sectionHtml.trim()
            ? args.sectionHtml
            : typeof args.html === 'string' && args.html.trim()
              ? args.html
              : typeof args.section === 'string'
                ? args.section
                : '';
        const rawHtml = restoreRedactedSlideHtml(rawSectionInput, project.id);
        const unresolvedTokens = findUnresolvedRedactedTokens(rawHtml);
        if (unresolvedTokens.length > 0) {
          recorder.updateTool(stepId, { status: 'error', detail: tr('存在未还原的折叠资源占位符') }, true);
          return {
            callId: call.id,
            name: call.name,
            output: {
              ok: false,
              error: tr('sectionHtml 包含无法还原的折叠占位符（{0}），请重新调用 read_slide 或改用 edit_slide 局部编辑，避免覆盖原图/SVG。', unresolvedTokens.slice(0, 3).join(', ')),
            },
          };
        }
        const rawSection = extractRawSectionOnly(rawHtml);
        if (!rawSection) {
          recorder.updateTool(stepId, { status: 'error', detail: tr('sectionHtml 缺少有效 <section> 标签') }, true);
          return {
            callId: call.id,
            name: call.name,
            output: { ok: false, error: tr('sectionHtml 必须包含完整的 <section ...>...</section> 结构') },
          };
        }
        // (2) resolveAndMaterializeSlideAssets(..., mode: 'strict') BEFORE mutating slide metadata
        const resolvedWriteAssets = await resolveSlideHtmlAssetsStrict(rawSection);
        if (resolvedWriteAssets.invalidAssetIds.length > 0) {
          const errMsg = formatInvalidAssetRefsError(resolvedWriteAssets.invalidAssetIds);
          recorder.updateTool(stepId, { status: 'error', detail: tr('资源库资产引用校验失败') }, true);
          return {
            callId: call.id,
            name: call.name,
            output: {
              ok: false,
              error: errMsg,
              invalidAssetIds: resolvedWriteAssets.invalidAssetIds,
            },
          };
        }
        // (3) sanitizeSectionHtml()
        const sanitizedWrite = sanitizeSectionHtml(resolvedWriteAssets.html).trim();
        const cleanedMatch = sanitizedWrite.match(/<section\b[\s\S]*<\/section>/i);
        const cleaned = cleanedMatch ? cleanedMatch[0] : '';
        if (!cleaned) {
          recorder.updateTool(stepId, { status: 'error', detail: tr('sectionHtml 缺少有效 <section> 标签') }, true);
          return {
            callId: call.id,
            name: call.name,
            output: { ok: false, error: tr('sectionHtml 必须包含完整的 <section ...>...</section> 结构') },
          };
        }

        const beforeVisibleCopy = extractSlideCopyText(slide.sectionHtml);
        if ((slide.composition || slide.showcase) && (params.refTarget?.elementPath?.length || !explicitRebuild(params.userPrompt))) {
          throw new Error(
            slide.showcase
              ? tr('请使用 edit_showcase_block。仅在明确要求整页重做时可解除展示组件绑定。')
              : tr('请使用 edit_chart。仅在明确要求整页重做时可解除组件绑定。'),
          );
        }
        host.pushRevision(slide, String(args.reason || tr('Agent 重写本页')).trim().slice(0, 32));
        const styleId = project.outline?.styleId ?? 'cobalt-white';
        const outlineSlide = project.outline?.slides.find((os) => os.id === slide.id);
        if (typeof args.layoutId === 'string' && args.layoutId.trim()) {
          const nextLid = args.layoutId.trim();
          if (isAutoLayout(nextLid)) {
            slide.layoutId = AUTO_LAYOUT_ID;
            if (outlineSlide) outlineSlide.layoutId = AUTO_LAYOUT_ID;
          } else if (hasLayout(styleId, nextLid)) {
            slide.layoutId = nextLid;
            if (outlineSlide) outlineSlide.layoutId = nextLid;
          }
        }
        if (typeof args.chapter === 'string' && args.chapter.trim()) {
          slide.chapter = args.chapter.trim();
          if (outlineSlide) outlineSlide.chapter = slide.chapter;
        }
        if (typeof args.title === 'string' && args.title.trim()) {
          slide.title = args.title.trim();
          if (outlineSlide) outlineSlide.title = slide.title;
        }
        if (typeof args.conclusion === 'string') {
          slide.conclusion = args.conclusion.trim();
          if (outlineSlide) outlineSlide.conclusion = slide.conclusion;
        }
        if (Number(args.budgetSec) > 0) {
          slide.budgetSec = Math.max(15, Math.round(Number(args.budgetSec)));
          if (outlineSlide) outlineSlide.budgetSec = slide.budgetSec;
        }

        const coercedCards = coerceJsonArg<Record<string, unknown>>(args.cards, 'object') ?? null;
        const hasNewCards = Boolean(coercedCards);
        delete slide.composition;
        delete slide.showcase;
        updateSlideHtmlAndCheckStale(slide, cleaned, hasNewCards);
        if (hasNewCards && coercedCards) {
          host.pushScriptRevision?.(
            slide,
            String(args.reason || tr('Agent 重写页面与讲稿')).trim().slice(0, 32),
            'agent',
          );
          slide.cards = buildCardsFromInput(
            coercedCards,
            slide.title,
            slide.budgetSec,
            slide.cards,
          );
          slide.cardsEdited = false;
          stampSlideCardsAligned(slide);
        }
        slide.status = 'done';
        slide.error = undefined;
        syncSlideOutlineHash(project, slide);
        markTemplateDirtyIfPublished(project);

        await host.writeDeckAndSyncCanvas('single', idx);
        host.focusSlide(idx);
        await host.emitStateChanged();

        recordMutatedSlide(tracker, slide);
        promoteDeckReadyIfCompleted(project, params, tracker);

        recorder.updateTool(
          stepId,
          {
            status: 'done',
            title: tr('写入 P{0}《{1}》', pad2(slideNum), slide.title),
            detail: tr('版式 {0}{1}', slide.layoutId, hasNewCards ? (' ' + tr('· 已配套提词卡')) : ''),
            slideIndex: idx,
          },
          true,
        );

        const copyTextChanged = extractSlideCopyText(slide.sectionHtml) !== beforeVisibleCopy;
        const copyAudit = copyTextChanged
          ? runPassiveSlideCopyGuardrail(
              project,
              [{ slideNumber: slideNum, title: slide.title, sectionHtml: slide.sectionHtml }],
              tracker,
            )
          : undefined;

        const chromeWarnings: string[] = [];
        const slideLayoutLower = (slide.layoutId || '').trim().toLowerCase();
        if (
          project.kind !== 'template' &&
          slideLayoutLower !== 'cover' &&
          slideLayoutLower !== 'closing'
        ) {
          if (!/data-studio-role\s*=\s*["'](?:page-num|page-fraction)["']/i.test(cleaned)) {
            chromeWarnings.push(
              '页面缺少标准页码语义锚点（data-studio-role="page-num" 或 "page-fraction"），建议沿用 shell.html 外框以保持整套页码与导出一致。',
            );
          }
          const activePb = getDeckPlaybook(project.outline?.playbookId);
          const effectiveChrome = resolveSlideChromeMode(
            {
              layoutId: slide.layoutId,
              conclusion: slide.conclusion || outlineSlide?.conclusion || '',
              chromeMode: outlineSlide?.chromeMode,
              archetype: outlineSlide?.archetype,
            },
            activePb,
          );
          if (
            effectiveChrome === 'standard' &&
            Boolean((slide.conclusion || outlineSlide?.conclusion || '').trim()) &&
            !/data-studio-role\s*=\s*["']conclusion-bar["']/i.test(cleaned)
          ) {
            chromeWarnings.push(
              '本页为 standard 页框且含底部结论，但 HTML 缺少 data-studio-role="conclusion-bar" 语义锚点，建议补齐以保持底部结论条风格统一。',
            );
          }
        }

        return {
          callId: call.id,
          name: call.name,
          output: {
            ok: true,
            slideNumber: slideNum,
            layoutId: slide.layoutId,
            title: slide.title,
            ...(copyAudit ? { copyAudit } : {}),
            ...(chromeWarnings.length > 0 ? { chromeWarnings } : {}),
          },
        };
      }

      case 'manage_slides': {
        const action = String(args.action || '');
        const slideNum = Math.round(Number(args.slideNumber) || 1);
        const styleId = project.outline?.styleId ?? 'cobalt-white';
        const prefix = slideScopePrefix(project);
        const itemName = project.kind === 'template'
          ? countNoun('版式', 1)
          : uiLocale() === 'en' ? countNoun('页', 1) : '幻灯片';
        const totalUnit = () => uiLocale() === 'en'
          ? countNoun(project.kind === 'template' ? '版式' : '页', project.slides.length)
          : project.kind === 'template' ? '个' : '页';

        if (action === 'step_delta') {
          const idx = slideNum - 1;
          const slide = project.slides[idx];
          if (!slide) {
            recorder.updateTool(stepId, { status: 'error', detail: tr('{0}{1} 不存在', prefix, pad2(slideNum)) }, true);
            return { callId: call.id, name: call.name, output: { ok: false, error: tr('页码 {0} 不存在', slideNum) } };
          }
          const stepScopeErr = checkSlideMutationGuard(project, params, tracker, slideNum, slide);
          if (stepScopeErr) {
            recorder.updateTool(stepId, { status: 'error', detail: tr('防扩散保护已拦截非目标页修改'), slideIndex: idx }, true);
            return { callId: call.id, name: call.name, output: { ok: false, error: stepScopeErr } };
          }
          const delta: 1 | -1 = Number(args.delta) < 0 ? -1 : 1;
          const res = adjustSectionStepCount(
            slide.sectionHtml,
            delta,
            typeof args.targetText === 'string' ? args.targetText : undefined,
          );
          if (!res.changed) {
            recorder.updateTool(stepId, { status: 'error', detail: res.message, slideIndex: idx }, true);
            return { callId: call.id, name: call.name, output: { ok: false, error: res.message } };
          }
          protectBody(slide, res.html);
          host.pushRevision(slide, delta > 0 ? tr('成组增加 1 步') : tr('成组减少 1 步'));
          updateSlideHtmlAndCheckStale(slide, res.html, false);
          markTemplateDirtyIfPublished(project);
          await host.writeDeckAndSyncCanvas('single', idx);
          host.focusSlide(idx);
          await host.emitStateChanged();
          recordMutatedSlide(tracker, slide);

          recorder.updateTool(
            stepId,
            {
              status: 'done',
              title: tr('调整步骤组 {0}{1}《{2}》', prefix, pad2(slideNum), slide.title),
              detail: res.message,
              slideIndex: idx,
            },
            true,
          );
          return {
            callId: call.id,
            name: call.name,
            output: {
              ok: true,
              message: res.message,
              sectionHtml: slide.sectionHtml,
            },
          };
        }

        if (action === 'insert') {
          const insertPrompt = [params.userPrompt, ...tracker.extraUserPrompts].join('\n');
          if (params.mode === 'chat' && OUTLINE_ONLY_INTENT_RE.test(insertPrompt)) {
            const errMsg =
              '【大纲优先保护已拦截】用户本轮要求先调整/确认大纲而不直接插入或生成幻灯片页面。请改用 patch_outline 更新大纲后立即结束本轮，等待用户确认。';
            recorder.updateTool(stepId, { status: 'error', detail: tr('大纲优先保护已拦截插页') }, true);
            return { callId: call.id, name: call.name, output: { ok: false, error: errMsg } };
          }
          if (tracker.insertedOutlineSlideIds.size > 0) {
            const pendingNums = (project.outline?.slides ?? [])
              .map((s, i) => (tracker.insertedOutlineSlideIds.has(s.id) ? i + 1 : -1))
              .filter((n) => n > 0);
            const errMsg = `【防重复插页保护】本轮已通过 patch_outline 在目标位置写入新增大纲（${pendingNums.map((n) => `P${pad2(n)}`).join(tr('、'))}），禁止再调用 manage_slides(insert) 重复插入空白页。请直接调用 generate_slides_batch({ slideNumbers: ${JSON.stringify(pendingNums)} }) 在插入位置原位生成。`;
            recorder.updateTool(stepId, { status: 'error', detail: tr('已拦截同轮重复插页') }, true);
            return { callId: call.id, name: call.name, output: { ok: false, error: errMsg } };
          }
          const insertIdx = Math.max(0, Math.min(project.slides.length, slideNum - 1));
          const rawLid = typeof args.layoutId === 'string' ? args.layoutId.trim() : '';
          const lid = isAutoLayout(rawLid)
            ? AUTO_LAYOUT_ID
            : hasLayout(styleId, rawLid)
              ? rawLid
              : AUTO_LAYOUT_ID;
          const title = String(args.title || tr('新增页面')).trim();
          const chapter = String(args.chapter || tr('核心方案')).trim();
          const conclusion = String(args.conclusion || '').trim();
          const budgetSec = Math.max(15, Math.round(Number(args.budgetSec) || 60));
          const newId = `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
          const pad = pad2(insertIdx + 1);

          const newSlide: StudioSlide = {
            id: newId,
            layoutId: lid,
            chapter,
            title,
            conclusion,
            status: 'done',
            budgetSec,
            sectionHtml: (() => {
              const rawHtml = isAutoLayout(lid)
                ? buildStandardPageShell(styleId, insertIdx, Math.max(1, project.slides.length + 1), {
                    brandName: project.outline?.brandName,
                    projectName: project.outline?.projectName,
                    chapter,
                    title,
                    conclusion,
                    layoutId: AUTO_LAYOUT_ID,
                  })
                : extractLayoutSection(styleId, lid, {
                    stripSlotSrc: true,
                    label: `${pad} ${title.slice(0, 18)}`,
                    slotPrefix: `p${pad}`,
                  });
              const existingSlotIds = new Set<string>();
              for (const s of project.slides) {
                if (!s.sectionHtml) continue;
                for (const id of collectImageSlotIds(s.sectionHtml)) existingSlotIds.add(id);
              }
              return dedupeSlideImageSlotIds(rawHtml, insertIdx, existingSlotIds);
            })(),
          };
          project.slides.splice(insertIdx, 0, newSlide);
          if (project.outline) {
            const nextNeighbor = project.slides[insertIdx + 1];
            const prevNeighbor = project.slides[insertIdx - 1];
            const oNextIdx = nextNeighbor
              ? project.outline.slides.findIndex((os) => os.id === nextNeighbor.id)
              : -1;
            const oPrevIdx = prevNeighbor
              ? project.outline.slides.findIndex((os) => os.id === prevNeighbor.id)
              : -1;
            const oInsertIdx =
              oNextIdx >= 0
                ? oNextIdx
                : oPrevIdx >= 0
                  ? oPrevIdx + 1
                  : Math.min(insertIdx, project.outline.slides.length);
            project.outline.slides.splice(oInsertIdx, 0, {
              id: newId,
              chapter,
              title,
              layoutId: lid,
              conclusion,
              pointsMarkdown: '',
              visualBrief: '',
              speakerIntent: '',
              budgetSec,
            });
          }
          markTemplateDirtyIfPublished(project);
          project.phase = 'ready';
          await host.writeDeckAndSyncCanvas('reload');
          host.focusSlide(insertIdx);
          await host.emitStateChanged();
          tracker.createdSlideIds.add(newSlide.id);
          recordMutatedSlide(tracker, newSlide);

          recorder.updateTool(
            stepId,
            {
              status: 'done',
              title: tr('插入新{0} {1}{2}《{3}》', itemName, prefix, pad2(insertIdx + 1), title),
              detail: tr('版式 {0} · 全篇现共 {1} {2}', lid, project.slides.length, totalUnit()),
              slideIndex: insertIdx,
            },
            true,
          );
          return {
            callId: call.id,
            name: call.name,
            output: {
              ok: true,
              insertedSlideNumber: insertIdx + 1,
              totalSlides: project.slides.length,
              templateSectionHtml: newSlide.sectionHtml,
              hint: '已插入带原版模板的新页面，请接着调用 write_slide 或 edit_slide 替换其中的模板占位文字并补齐 cards。',
            },
          };
        }

        if (action === 'delete') {
          const idx = slideNum - 1;
          if (!project.slides[idx] || project.slides.length <= 1) {
            recorder.updateTool(stepId, { status: 'error', detail: tr('无法删除（页码无效或仅剩 1 页）') }, true);
            return {
              callId: call.id,
              name: call.name,
              output: { ok: false, error: tr('页码不存在或当前仅剩最后 1 页，无法删除') },
            };
          }
          const delScopeErr = checkSlideMutationGuard(project, params, tracker, slideNum, project.slides[idx]);
          if (delScopeErr) {
            recorder.updateTool(stepId, { status: 'error', detail: tr('防扩散保护已拦截非目标页删除'), slideIndex: idx }, true);
            return { callId: call.id, name: call.name, output: { ok: false, error: delScopeErr } };
          }
          const [removed] = project.slides.splice(idx, 1);
          if (project.outline) {
            const oIdx = project.outline.slides.findIndex((os) => os.id === removed.id);
            if (oIdx >= 0) project.outline.slides.splice(oIdx, 1);
          }
          markTemplateDirtyIfPublished(project);
          await host.writeDeckAndSyncCanvas('reload');
          host.focusSlide(Math.max(0, Math.min(project.slides.length - 1, idx)));
          await host.emitStateChanged();
          tracker.mutatedSlides = true;
          tracker.dirtySinceLastCheck = true;

          recorder.updateTool(
            stepId,
            {
              status: 'done',
              title: tr('删除{0} {1}{2}《{3}》', itemName, prefix, pad2(slideNum), removed.title),
              detail: tr('已重排编号 · 现共 {0} {1}', project.slides.length, totalUnit()),
            },
            true,
          );
          return {
            callId: call.id,
            name: call.name,
            output: { ok: true, removedTitle: removed.title, totalSlides: project.slides.length },
          };
        }

        if (action === 'move') {
          const fromIdx = slideNum - 1;
          const toIdx = Math.max(0, Math.min(project.slides.length - 1, (Number(args.toSlideNumber) || 1) - 1));
          if (!project.slides[fromIdx]) {
            recorder.updateTool(stepId, { status: 'error', detail: tr('P{0} 不存在', pad2(slideNum)) }, true);
            return { callId: call.id, name: call.name, output: { ok: false, error: tr('页码 {0} 不存在', slideNum) } };
          }
          const moveScopeErr = checkSlideMutationGuard(project, params, tracker, slideNum, project.slides[fromIdx]);
          if (moveScopeErr) {
            recorder.updateTool(stepId, { status: 'error', detail: tr('防扩散保护已拦截非目标页移动'), slideIndex: fromIdx }, true);
            return { callId: call.id, name: call.name, output: { ok: false, error: moveScopeErr } };
          }
          const [moved] = project.slides.splice(fromIdx, 1);
          project.slides.splice(toIdx, 0, moved);
          if (project.outline) {
            const oFromIdx = project.outline.slides.findIndex((os) => os.id === moved.id);
            if (oFromIdx >= 0) {
              const [movedSpec] = project.outline.slides.splice(oFromIdx, 1);
              const nextNeighbor = project.slides[toIdx + 1];
              const prevNeighbor = project.slides[toIdx - 1];
              const oNextIdx = nextNeighbor
                ? project.outline.slides.findIndex((os) => os.id === nextNeighbor.id)
                : -1;
              const oPrevIdx = prevNeighbor
                ? project.outline.slides.findIndex((os) => os.id === prevNeighbor.id)
                : -1;
              const oToIdx =
                oNextIdx >= 0
                  ? oNextIdx
                  : oPrevIdx >= 0
                    ? oPrevIdx + 1
                    : project.outline.slides.length;
              project.outline.slides.splice(oToIdx, 0, movedSpec);
            }
          }
          markTemplateDirtyIfPublished(project);
          await host.writeDeckAndSyncCanvas('reload');
          host.focusSlide(toIdx);
          await host.emitStateChanged();
          tracker.mutatedSlides = true;
          tracker.dirtySinceLastCheck = true;

          recorder.updateTool(
            stepId,
            {
              status: 'done',
              title: tr('移动{0} {1}{2} → {3}{4}', itemName, prefix, pad2(fromIdx + 1), prefix, pad2(toIdx + 1)),
              detail: tr('《{0}》序号已自动重算', moved.title),
              slideIndex: toIdx,
            },
            true,
          );
          return {
            callId: call.id,
            name: call.name,
            output: { ok: true, newSlideNumber: toIdx + 1, totalSlides: project.slides.length },
          };
        }

        if (action === 'duplicate') {
          const idx = slideNum - 1;
          const src = project.slides[idx];
          if (!src) {
            recorder.updateTool(stepId, { status: 'error', detail: tr('P{0} 不存在', pad2(slideNum)) }, true);
            return { callId: call.id, name: call.name, output: { ok: false, error: tr('页码 {0} 不存在', slideNum) } };
          }
          const dupScopeErr = checkSlideMutationGuard(project, params, tracker, slideNum, src);
          if (dupScopeErr) {
            recorder.updateTool(stepId, { status: 'error', detail: tr('防扩散保护已拦截非目标页复制'), slideIndex: idx }, true);
            return { callId: call.id, name: call.name, output: { ok: false, error: dupScopeErr } };
          }
          const newId = `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
          const existingDupSlotIds = new Set<string>();
          for (const s of project.slides) {
            if (!s.sectionHtml) continue;
            for (const id of collectImageSlotIds(s.sectionHtml)) existingDupSlotIds.add(id);
          }
          const dedupedDupHtml = dedupeSlideImageSlotIds(src.sectionHtml || '', idx + 1, existingDupSlotIds);
          const copy: StudioSlide = {
            ...JSON.parse(JSON.stringify(src)),
            id: newId,
            title: String(args.title || (src.composition || src.showcase ? src.title : tr('{0}（续）', src.title))).trim(),
            sectionHtml: dedupedDupHtml,
            ...(src.showcase ? { showcase: resyncShowcaseDomKeys(src.showcase, dedupedDupHtml) } : {}),
          };
          if ((src.composition || src.showcase) && copy.title !== src.title) {
            const { title } = captionSlots(copy.sectionHtml);
            if (title) copy.sectionHtml = replaceCaption(copy.sectionHtml, title, copy.title);
          }
          project.slides.splice(idx + 1, 0, copy);
          if (project.outline) {
            const srcOutlineIdx = project.outline.slides.findIndex((os) => os.id === src.id);
            const srcSpec = srcOutlineIdx >= 0 ? project.outline.slides[srcOutlineIdx] : undefined;
            const insertAt = srcOutlineIdx >= 0 ? srcOutlineIdx + 1 : project.outline.slides.length;
            project.outline.slides.splice(insertAt, 0, {
              ...(srcSpec ? JSON.parse(JSON.stringify(srcSpec)) : {
                chapter: copy.chapter,
                layoutId: copy.layoutId,
                conclusion: copy.conclusion,
                pointsMarkdown: '',
                visualBrief: '',
                speakerIntent: '',
                budgetSec: copy.budgetSec,
              }),
              id: newId,
              title: copy.title,
            });
          }
          markTemplateDirtyIfPublished(project);
          await host.writeDeckAndSyncCanvas('reload');
          host.focusSlide(idx + 1);
          await host.emitStateChanged();
          tracker.createdSlideIds.add(copy.id);
          recordMutatedSlide(tracker, copy);

          recorder.updateTool(
            stepId,
            {
              status: 'done',
              title: tr('复制{0} {1}{2} → {3}{4}', itemName, prefix, pad2(slideNum), prefix, pad2(idx + 2)),
              detail: tr('新增《{0}》', copy.title),
              slideIndex: idx + 1,
            },
            true,
          );
          return {
            callId: call.id,
            name: call.name,
            output: { ok: true, newSlideNumber: idx + 2, totalSlides: project.slides.length },
          };
        }

        if (action === 'toggle_skip') {
          const idx = slideNum - 1;
          const slide = project.slides[idx];
          if (!slide) {
            recorder.updateTool(stepId, { status: 'error', detail: tr('P{0} 不存在', pad2(slideNum)) }, true);
            return { callId: call.id, name: call.name, output: { ok: false, error: tr('页码 {0} 不存在', slideNum) } };
          }
          const skipScopeErr = checkSlideMutationGuard(project, params, tracker, slideNum, slide);
          if (skipScopeErr) {
            recorder.updateTool(stepId, { status: 'error', detail: tr('防扩散保护已拦截非目标页修改'), slideIndex: idx }, true);
            return { callId: call.id, name: call.name, output: { ok: false, error: skipScopeErr } };
          }
          slide.skip = !slide.skip;
          const outlineSlide = project.outline?.slides.find((os) => os.id === slide.id);
          if (outlineSlide) outlineSlide.skip = slide.skip;
          markTemplateDirtyIfPublished(project);
          await host.writeDeckAndSyncCanvas('rail');
          await host.emitStateChanged();
          recordMutatedSlide(tracker, slide);

          recorder.updateTool(
            stepId,
            {
              status: 'done',
              title: `${slide.skip ? tr('设为跳过放映') : tr('恢复正常放映')} ${prefix}${pad2(slideNum)}`,
              detail: tr('《{0}》', slide.title),
              slideIndex: idx,
            },
            true,
          );
          return {
            callId: call.id,
            name: call.name,
            output: { ok: true, slideNumber: slideNum, skip: slide.skip },
          };
        }

        recorder.updateTool(stepId, { status: 'error', detail: tr('未知 action: {0}', action) }, true);
        return { callId: call.id, name: call.name, output: { ok: false, error: tr('不支持的 action: {0}', action) } };
      }

      case 'check_deck_layout': {
        if (project.slides.length === 0) {
          recorder.updateTool(stepId, { status: 'error', detail: tr('尚未生成任何幻灯片') }, true);
          return { callId: call.id, name: call.name, output: { ok: false, error: tr('当前没有可检查的幻灯片') } };
        }
        host.setProgress({
          stage: 'checking',
          label: tr('正在运行 1920×1080 真实浏览器版面质检…'),
          done: 0,
          total: 1,
        });

        const requestedCheckNums = Array.isArray(args.slideNumbers)
          ? [
              ...new Set(
                args.slideNumbers
                  .map((n) => Math.round(Number(n)))
                  .filter((n) => n >= 1 && n <= project.slides.length),
              ),
            ].sort((a, b) => a - b)
          : [];
        const combinedCheckPrompt = [params.userPrompt, ...tracker.extraUserPrompts].join('\n');
        const checkScope = resolveChatMutationScope(project, params, tracker);
        const incrementalAutoNums =
          requestedCheckNums.length === 0
            ? resolveTrackerIncrementalProjectNumbers(project, params, tracker)
            : [];
        const autoScopedNums =
          incrementalAutoNums.length > 0
            ? incrementalAutoNums
            : requestedCheckNums.length === 0 &&
                params.mode === 'chat' &&
                !tracker.builtFullDeck &&
                tracker.mutatedSlideIds.size > 0 &&
                checkScope.mode !== 'unrestricted' &&
                !FULL_QA_INTENT_RE.test(combinedCheckPrompt)
              ? project.slides
                  .map((s, i) => (tracker.mutatedSlideIds.has(s.id) ? i + 1 : -1))
                  .filter((n) => n >= 1)
              : [];
        const filterNums = requestedCheckNums.length > 0 ? requestedCheckNums : autoScopedNums;
        const filterSet = filterNums.length > 0 ? new Set(filterNums) : null;

        // Map 1-based actual slide numbers -> 1-based visible slide numbers so deck_checks.js skips untouched slides!
        let onlyVisibleSlides: number[] | undefined;
        if (filterSet) {
          const visNums: number[] = [];
          let visCounter = 0;
          for (let si = 0; si < project.slides.length; si += 1) {
            if (project.slides[si].skip) continue;
            visCounter += 1;
            if (filterSet.has(si + 1)) visNums.push(visCounter);
          }
          if (visNums.length > 0) onlyVisibleSlides = visNums;
        }

        const isTemplate = project.kind === 'template';
        const { report: rawReport } = await host.inspectDeck({
          ...(onlyVisibleSlides ? { onlyVisibleSlides } : {}),
          ...(isTemplate ? { skipResidue: true } : {}),
          signal,
        });
        // Templates intentionally contain sample placeholder text ("品牌名称", "智能运营平台"),
        // so residue checks (fatal + minor warnings) apply only to content decks, while layout checks apply to both!
        const report: DeckCheckReport = isTemplate
          ? {
              ...rawReport,
              residue: [],
              warnings: rawReport.warnings.filter((w) =>
                !matchesMessage(w.why, '短标签与模板示例一致（若符合本方案可忽略）') &&
                !w.why.includes('模板示例一致'),
              ),
              ok: rawReport.problems.length === 0,
            }
          : rawReport;
        if (!filterSet || !project.checkReport) {
          project.checkReport = report;
        } else if (onlyVisibleSlides && onlyVisibleSlides.length > 0) {
          const checkedVis = new Set(onlyVisibleSlides);
          const mergeIssues = (prev: DeckCheckIssue[], next: DeckCheckIssue[]) => [
            ...prev.filter((it) => !checkedVis.has(it.slide)),
            ...next.filter((it) => checkedVis.has(it.slide)),
          ];
          const mergedProblems = mergeIssues(project.checkReport.problems, report.problems);
          const mergedResidue = mergeIssues(project.checkReport.residue, report.residue);
          const mergedWarnings = mergeIssues(project.checkReport.warnings, report.warnings);
          project.checkReport = {
            ...project.checkReport,
            checkedAt: report.checkedAt,
            total: report.total,
            problems: mergedProblems,
            residue: mergedResidue,
            warnings: mergedWarnings,
            ok: mergedProblems.length === 0 && mergedResidue.length === 0,
          };
        }
        await host.saveProject();
        await host.emitStateChanged();

        const mapIssue = (it: DeckCheckIssue) => {
          const actualNum = it.slide > 0 ? visibleToActualSlideNumber(project.slides, it.slide) : 0;
          const slideObj = actualNum > 0 ? project.slides[actualNum - 1] : undefined;
          return {
            slideNumber: actualNum,
            visibleSlide: it.slide,
            slideTitle: slideObj?.title ?? it.label,
            why: it.why,
            text: (it.text || '').slice(0, 120),
          };
        };

        const capIssuesBySlide = <T extends { slideNumber: number }>(
          list: T[],
          maxPerSlide: number,
          maxTotal: number,
        ): { items: T[]; truncated: boolean } => {
          const perSlide = new Map<number, number>();
          const kept: T[] = [];
          for (const item of list) {
            if (kept.length >= maxTotal) break;
            const seen = perSlide.get(item.slideNumber) ?? 0;
            if (seen >= maxPerSlide) continue;
            perSlide.set(item.slideNumber, seen + 1);
            kept.push(item);
          }
          return { items: kept, truncated: kept.length < list.length };
        };

        const allMappedProblems = report.problems.map(mapIssue);
        const allMappedResidue = report.residue.map(mapIssue);
        const allMappedWarnings = report.warnings.map(mapIssue);
        const mappedProblems = filterSet
          ? allMappedProblems.filter((it) => filterSet.has(it.slideNumber))
          : allMappedProblems;
        const mappedResidue = filterSet
          ? allMappedResidue.filter((it) => filterSet.has(it.slideNumber))
          : allMappedResidue;
        const mappedWarnings = filterSet
          ? allMappedWarnings.filter((it) => filterSet.has(it.slideNumber))
          : allMappedWarnings;
        const omittedOtherSlideIssues = filterSet
          ? allMappedProblems.length + allMappedResidue.length - (mappedProblems.length + mappedResidue.length)
          : 0;
        const fatalAll = [...mappedProblems, ...mappedResidue];
        const cappedProblems = capIssuesBySlide(mappedProblems, 5, 30);
        const cappedResidue = capIssuesBySlide(mappedResidue, 5, 20);

        const summaryMap = new Map<number, { slideNumber: number; slideTitle: string; problemCount: number; residueCount: number }>();
        for (const p of mappedProblems) {
          const cur = summaryMap.get(p.slideNumber) ?? {
            slideNumber: p.slideNumber,
            slideTitle: p.slideTitle,
            problemCount: 0,
            residueCount: 0,
          };
          cur.problemCount += 1;
          summaryMap.set(p.slideNumber, cur);
        }
        for (const r of mappedResidue) {
          const cur = summaryMap.get(r.slideNumber) ?? {
            slideNumber: r.slideNumber,
            slideTitle: r.slideTitle,
            problemCount: 0,
            residueCount: 0,
          };
          cur.residueCount += 1;
          summaryMap.set(r.slideNumber, cur);
        }
        const summaryBySlide = Array.from(summaryMap.values()).sort((a, b) => a.slideNumber - b.slideNumber);
        const scopedClean = filterSet ? fatalAll.length === 0 : report.ok;

        tracker.dirtySinceLastCheck = false;
        tracker.lastCheckOk = scopedClean;
        tracker.lastCheckIssueCount = fatalAll.length;

        const scopeLabel = filterSet
          ? filterNums.map((n) => `${slideScopePrefix(project)}${pad2(n)}`).join(tr('、'))
          : '';
        recorder.updateTool(
          stepId,
          {
            status: 'done',
            title: filterSet ? tr('1920×1080 局部版面质检（{0}）', scopeLabel) : tr('1920×1080 真实版面质检'),
            detail: scopedClean
              ? filterSet
                ? tr('改动页全部通过 · {0} 零溢出、零孤字', scopeLabel)
                : tr('全部通过 · {0} 页零溢出、零孤字、零残留', report.total)
              : tr('检出 {0} 处待收口问题', fatalAll.length),
            ...(fatalAll.length > 0
              ? {
                  items: fatalAll
                    .slice(0, 8)
                    .map((x) => `${x.slideNumber > 0 ? `${slideScopePrefix(project)}${pad2(x.slideNumber)}` : '全局'} · ${x.why}（「${x.text.slice(0, 26)}」）`),
                }
              : {}),
          },
          true,
        );

        return {
          callId: call.id,
          name: call.name,
          output: {
            ok: true,
            deckClean: scopedClean,
            visibleTotal: report.total,
            fatalCount: fatalAll.length,
            ...(filterSet ? { scopedSlideNumbers: filterNums } : {}),
            ...(omittedOtherSlideIssues > 0
              ? {
                  omittedOtherSlideIssues,
                  scopeNote: `本次仅返回改动页（${scopeLabel}）的质检结果，已屏蔽其他无关页的 ${omittedOtherSlideIssues} 处历史告警，请勿擅自修改其他页。`,
                }
              : {}),
            ...(summaryBySlide.length > 0 ? { summaryBySlide } : {}),
            problems: cappedProblems.items,
            ...(cappedProblems.truncated
              ? {
                  problemsTruncated: true,
                  totalProblems: mappedProblems.length,
                  note: `共检出 ${mappedProblems.length} 处版面问题，已按每页最多 5 条 / 总计 30 条截断展示；若单页问题密集通常为容器结构/标签异常，请直接 read_slide 或重写该页后复检。`,
                }
              : {}),
            residue: cappedResidue.items,
            ...(cappedResidue.truncated ? { residueTruncated: true, totalResidue: mappedResidue.length } : {}),
            warnings: mappedWarnings.slice(0, 10),
          },
        };
      }

      case 'audit_deck_copy': {
        if (project.kind === 'template') {
          recorder.updateTool(stepId, { status: 'error', detail: tr('模板模式不支持文案体检') }, true);
          return {
            callId: call.id,
            name: call.name,
            output: { ok: false, error: tr('模板制作模式不支持调用 audit_deck_copy') },
          };
        }
        if (project.slides.length === 0) {
          recorder.updateTool(stepId, { status: 'error', detail: tr('尚未生成任何幻灯片') }, true);
          return { callId: call.id, name: call.name, output: { ok: false, error: tr('当前没有可检查的幻灯片') } };
        }

        const scriptOnlyRun = isScriptOnlyAgentRun(project, params.chatChannel, params.scriptOnlyMode);
        const rawTarget = typeof args.target === 'string' ? args.target.trim() : '';
        const target: 'slide' | 'script' | 'both' = params.scriptOnlyMode
          ? 'script'
          : scriptOnlyRun
            ? rawTarget === 'slide' || rawTarget === 'both'
              ? rawTarget
              : 'script'
            : rawTarget === 'script' || rawTarget === 'both'
              ? rawTarget
              : 'slide';

        const rawSlideNumbers = Array.isArray(args.slideNumbers) ? (args.slideNumbers as unknown[]) : null;
        const filteredNums = rawSlideNumbers
          ? [
              ...new Set(
                rawSlideNumbers
                  .map((n) => Math.round(Number(n)))
                  .filter((n) => Number.isInteger(n) && n >= 1 && n <= project.slides.length),
              ),
            ].sort((a, b) => a - b)
          : [];
        if (rawSlideNumbers && rawSlideNumbers.length > 0 && filteredNums.length === 0) {
          recorder.updateTool(stepId, { status: 'error', detail: tr('指定页码超出范围') }, true);
          return {
            callId: call.id,
            name: call.name,
            output: { ok: false, error: tr('slideNumbers 超出有效范围（当前共 {0} 页）', project.slides.length) },
          };
        }
        const targetNums = filteredNums.length > 0 ? filteredNums : project.slides.map((_, i) => i + 1);

        const inputs: SlideCopyAuditInput[] = [];
        const auditedSlides: number[] = [];
        const skippedSlides: number[] = [];
        const missingCanvasSlides: number[] = [];
        const missingScriptSlides: number[] = [];

        for (const num of targetNums) {
          const slide = project.slides[num - 1];
          const hasCanvasText = extractSlideCopyText(slide.sectionHtml).length > 0;
          const scriptText = slide.cards?.verbatim?.script?.trim() ?? '';
          const g = slide.cards?.guidance ?? null;
          const hasGuidance = Boolean(
            g &&
              (g.headline?.trim() ||
                (g.flow && g.flow.some((it) => it.trim())) ||
                (g.keyFacts && g.keyFacts.some((it) => it.trim())) ||
                g.transition?.trim()),
          );
          const hasScriptContent = Boolean(scriptText || hasGuidance);

          if ((target === 'slide' || target === 'both') && !hasCanvasText) {
            missingCanvasSlides.push(num);
          }
          if ((target === 'script' || target === 'both') && !hasScriptContent) {
            missingScriptSlides.push(num);
          }

          const hasAuditableContent =
            target === 'slide'
              ? hasCanvasText
              : target === 'script'
                ? hasScriptContent
                : hasCanvasText || hasScriptContent;

          if (!hasAuditableContent) {
            skippedSlides.push(num);
            continue;
          }

          const outlineSpecForSlide =
            project.outline?.slides.find((os) => os.id === slide.id) ?? project.outline?.slides[num - 1];
          let prevVisibleScript = '';
          if (target !== 'slide') {
            for (let k = num - 2; k >= 0; k -= 1) {
              if (!project.slides[k]?.skip) {
                prevVisibleScript = project.slides[k]?.cards?.verbatim?.script?.trim() ?? '';
                break;
              }
            }
          }
          auditedSlides.push(num);
          inputs.push({
            slideNumber: num,
            title: slide.title,
            ...(outlineSpecForSlide?.archetype ? { archetype: outlineSpecForSlide.archetype } : {}),
            ...(target !== 'script' ? { sectionHtml: semanticSection(slide) } : {}),
            ...(target !== 'slide'
              ? {
                  script: slide.cards?.verbatim?.script ?? '',
                  ...(prevVisibleScript ? { prevScript: prevVisibleScript } : {}),
                  guidance: slide.cards?.guidance ?? null,
                }
              : {}),
          });
        }

        if (auditedSlides.length === 0) {
          const emptyDetail =
            target === 'script'
              ? tr('所选 {0} 页暂无口播稿，跳过检查', targetNums.length)
              : tr('所选 {0} 页暂无可检查文案，跳过检查', targetNums.length);
          const emptyInstruction =
            target === 'script'
              ? tr('所选 {0} 页均尚未生成口播稿或提词卡，无法执行讲稿检查；请告知用户先生成口播稿后再检查。', targetNums.length)
              : tr('所选 {0} 页暂无可检查的可见文案内容。', targetNums.length);
          recorder.updateTool(
            stepId,
            {
              status: 'done',
              title:
                targetNums.length === 1
                  ? tr('文案去 AI 味检查（第 {0} 页）', targetNums[0])
                  : tr('文案去 AI 味检查（共 {0} 页）', targetNums.length),
              detail: emptyDetail,
              ...(targetNums.length === 1 ? { slideIndex: targetNums[0] - 1 } : {}),
            },
            true,
          );
          return {
            callId: call.id,
            name: call.name,
            output: {
              ok: true,
              status: 'no_content',
              auditedSlides: [],
              skippedSlides,
              ...(missingCanvasSlides.length > 0 ? { missingCanvasSlides } : {}),
              ...(missingScriptSlides.length > 0 ? { missingScriptSlides } : {}),
              target,
              totalIssues: 0,
              highSignalCount: 0,
              needsFix: false,
              hits: [],
              instruction: emptyInstruction,
            },
          };
        }

        const activePbForAudit = getDeckPlaybook(project.outline?.playbookId);
        const audit = auditSlideCopy(inputs, {
          target,
          bannedWords: resolveEffectiveBannedWords(),
          playbookId: activePbForAudit.id,
          copyPolicy: activePbForAudit.copyPolicy,
        });
        const formatted = formatSlideCopyAuditForAgent(audit);
        const partialNote =
          missingScriptSlides.length > 0
            ? tr('（另有 {0} 页暂无讲稿未纳入检查）', missingScriptSlides.length)
            : skippedSlides.length > 0
              ? tr('（另有 {0} 页无内容跳过）', skippedSlides.length)
              : '';
        const detail =
          audit.totalIssues > 0
            ? tr('检出 {0} 处文案问题{1}{2}', audit.totalIssues, audit.highSignalCount > 0 ? tr('（含 {0} 处高信号）', audit.highSignalCount) : '', partialNote)
            : partialNote
              ? tr('已检查 {0} 页通过{1}', auditedSlides.length, partialNote)
              : tr('文案检查通过');

        recorder.updateTool(
          stepId,
          {
            status: 'done',
            title:
              targetNums.length === 1
                ? tr('文案去 AI 味检查（第 {0} 页）', targetNums[0])
                : tr('文案去 AI 味检查（共 {0} 页）', targetNums.length),
            detail,
            ...(targetNums.length === 1 ? { slideIndex: targetNums[0] - 1 } : {}),
          },
          true,
        );

        return {
          callId: call.id,
          name: call.name,
          output: {
            ok: true,
            status: skippedSlides.length > 0 || missingScriptSlides.length > 0 || missingCanvasSlides.length > 0 ? 'partial' : 'ok',
            auditedSlides,
            ...(skippedSlides.length > 0 ? { skippedSlides } : {}),
            ...(missingCanvasSlides.length > 0 ? { missingCanvasSlides } : {}),
            ...(missingScriptSlides.length > 0 ? { missingScriptSlides } : {}),
            target,
            ...formatted,
          },
        };
      }

      case 'search_asset_library': {
        const VALID_KINDS = new Set<string>(['all', 'logo', 'product', 'icon', 'photo', 'illustration']);
        const VALID_SCOPES = new Set<string>(['auto', 'project', 'global']);
        const VALID_ORIENTS = new Set<string>(['any', 'landscape', 'portrait', 'square']);
        const VALID_BGS = new Set<string>(['any', 'light', 'dark']);
        const searchParams: AssetSearchParams = {
          ...(typeof args.query === 'string' ? { query: args.query.trim() } : {}),
          ...(typeof args.kind === 'string' && VALID_KINDS.has(args.kind)
            ? { kind: args.kind as AssetKind | 'all' }
            : {}),
          ...(typeof args.scope === 'string' && VALID_SCOPES.has(args.scope)
            ? { scope: args.scope as 'auto' | 'project' | 'global' }
            : {}),
          ...(typeof args.orientation === 'string' && VALID_ORIENTS.has(args.orientation)
            ? { orientation: args.orientation as AssetSearchParams['orientation'] }
            : {}),
          ...(typeof args.recommendedBg === 'string' && VALID_BGS.has(args.recommendedBg)
            ? { recommendedBg: args.recommendedBg as AssetSearchParams['recommendedBg'] }
            : {}),
          ...(typeof args.includeBuiltinIcons === 'boolean'
            ? { includeBuiltinIcons: args.includeBuiltinIcons }
            : {}),
          ...(typeof args.limit === 'number' && Number.isFinite(args.limit) ? { limit: args.limit } : {}),
          ...(typeof args.offset === 'number' && Number.isFinite(args.offset) ? { offset: args.offset } : {}),
        };

        const res = host.searchAssetLibrary
          ? await host.searchAssetLibrary(searchParams)
          : searchAssetLibrary(await resolveVisibleRecords(), searchParams, project.wikiId ?? null);

        recorder.updateTool(
          stepId,
          {
            status: 'done',
            title: searchParams.query
              ? tr('检索资源库「{0}」', searchParams.query.slice(0, 18))
              : tr('浏览资源库{0}', searchParams.kind && searchParams.kind !== 'all' ? tr('（{0}）', searchParams.kind) : ''),
            detail: tr('命中 {0} 项 · 返回 {1} 项{2}', res.totalMatched, res.returned, res.hasMore ? tr('（可翻页）') : ''),
            ...(res.hits.length > 0
              ? {
                  items: res.hits
                    .slice(0, 6)
                    .map((h) => `${h.assetId} · ${h.name} [${h.kind}/${h.scope}]`),
                }
              : {}),
          },
          true,
        );

        return {
          callId: call.id,
          name: call.name,
          output: res as unknown as Record<string, unknown>,
        };
      }

      case 'inspect_library_assets': {
        const coercedIds = coerceJsonArg<unknown[]>(args.assetIds, 'array') ?? [];
        const assetIds = coercedIds
          .map((id) => String(id || '').trim().replace(/^asset:\/\//i, ''))
          .filter(Boolean)
          .slice(0, MAX_INSPECT_LIBRARY_ASSETS);
        const inspectParams: AssetInspectParams = {
          assetIds,
          ...(typeof args.focus === 'string' && args.focus.trim() ? { focus: args.focus.trim() } : {}),
          extractUiRegions: Boolean(args.extractUiRegions),
          includeRawImages: Boolean(args.includeRawImages),
          refresh: Boolean(args.refresh),
        };

        const inspected = host.inspectLibraryAssets
          ? await host.inspectLibraryAssets({ ...inspectParams, engine: recorder.engine, signal })
          : await inspectLibraryAssets(inspectParams, {
              visibleRecords: await resolveVisibleRecords(),
              activeWikiId: project.wikiId ?? null,
              engine: recorder.engine,
              signal,
            });

        if (!inspected.ok) {
          recorder.updateTool(
            stepId,
            {
              status: 'error',
              title: tr('细看资源库素材失败'),
              detail: inspected.error || tr('未找到可访问的资源库素材'),
            },
            true,
          );
          return {
            callId: call.id,
            name: call.name,
            output: {
              ok: false,
              error: inspected.error || tr('未找到可访问的资源库素材'),
              ...(inspected.missingIds ? { missingIds: inspected.missingIds } : {}),
            },
          };
        }

        // Defense-in-depth: NEVER forward image/svg+xml through multimodal image/extraImages channels
        const SAFE_INLINE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
        const safeInlineImages = (inspected.inlineImages ?? []).filter(
          (img) => Boolean(img?.data) && SAFE_INLINE_MIMES.has(img.mimeType),
        );
        const [firstImage, ...restImages] = safeInlineImages;

        recorder.updateTool(
          stepId,
          {
            status: 'done',
            title:
              inspected.items.length === 1
                ? tr('查看资源库素材《{0}》', inspected.items[0].name)
                : tr('查看资源库素材（共 {0} 项）', inspected.items.length),
            detail: inspected.visionUnavailable
              ? tr('当前模型未开启视觉读图 · 已触发防幻觉保护')
              : tr('已返回 {0} 项详情{1}', inspected.items.length, safeInlineImages.length > 0 ? (' ' + tr('· 附 {0} 张安全位图采样', safeInlineImages.length)) : ''),
            ...(inspected.items.length > 0
              ? {
                  items: inspected.items.slice(0, 4).map((it) =>
                    it.visionSummary
                      ? `${it.assetId} · ${it.name} → ${it.visionSummary.screenTitle}`
                      : `${it.assetId} · ${tr('{0}（{1}）', it.name, it.delivery)}`,
                  ),
                }
              : {}),
          },
          true,
        );

        return {
          callId: call.id,
          name: call.name,
          output: {
            ok: true,
            count: inspected.items.length,
            items: inspected.items,
            ...(inspected.missingIds && inspected.missingIds.length > 0
              ? { missingIds: inspected.missingIds }
              : {}),
            ...(inspected.visionUnavailable
              ? {
                  visionUnavailable: true,
                  visionUnavailableReason: inspected.visionUnavailableReason,
                }
              : {}),
            ...(inspected.guidance ? { guidance: inspected.guidance } : {}),
          },
          ...(firstImage ? { image: firstImage } : {}),
          ...(restImages.length > 0 ? { extraImages: restImages } : {}),
        };
      }

      case 'inspect_uploaded_media': {
        const rawAssets = Array.isArray(args.assets)
          ? (args.assets as unknown[]).map((a) => String(a || '').trim()).filter(Boolean)
          : [];
        const focus = typeof args.focus === 'string' ? args.focus.trim() : undefined;
        const refresh = Boolean(args.refresh);
        const includeRawImages = Boolean(args.includeRawImages);

        const inspection = { engine: recorder.engine, assets: rawAssets, focus, refresh, includeRawImages, signal };
        const inspected = host.inspectUploadedMedia
          ? await host.inspectUploadedMedia(inspection)
          : await inspectUploadedMediaBatch({ project, ...inspection });

        if (inspected.usage) {
          recorder.addUsage(inspected.usage);
        }
        if (inspected.mutatedProject) {
          await host.saveProject();
          await host.emitStateChanged();
        }

        if (!inspected.ok) {
          recorder.updateTool(
            stepId,
            {
              status: 'error',
              title: tr('读取上传图片与视频画面失败'),
              detail: inspected.error || tr('未找到匹配素材'),
            },
            true,
          );
          return {
            callId: call.id,
            name: call.name,
            output: {
              ok: false,
              error: inspected.error || tr('未找到匹配的上传素材'),
              ...(inspected.unmatchedAssets ? { unmatchedAssets: inspected.unmatchedAssets } : {}),
            },
          };
        }

        for (const it of inspected.items) {
          if (it.kind === 'image' && it.delivery === 'inline-image' && !it.isLogo && inspected.inlineImages.length) {
            (tracker.seenScreenshots ??= new Set()).add(it.assetRelPath);
          }
        }
        const cachedCount = inspected.items.filter((it) => it.cached).length;
        const titleText =
          inspected.items.length === 1
            ? tr('解析上传素材《{0}》', inspected.items[0].name)
            : tr('解析上传截图与视频画面（共 {0} 项）', inspected.items.length);
        const detailText = inspected.visionUnavailable
          ? tr('当前模型未开启视觉读图 · 已触发防幻觉保护')
          : inspected.items.length === 0
            ? inspected.guidance || tr('无需解析')
            : cachedCount === inspected.items.length
              ? tr('命中本地视觉缓存（{0} 项，零重复消耗）', cachedCount)
              : tr('已识别界面标题与真实可见控件{0}', cachedCount > 0 ? tr('（含缓存 {0} 项）', cachedCount) : '');

        recorder.updateTool(
          stepId,
          {
            status: 'done',
            title: titleText,
            detail: detailText,
            ...(inspected.items.length > 0
              ? {
                  items: inspected.items.slice(0, 6).map((it) =>
                    it.visionSummary
                      ? `${it.name} → ${it.visionSummary.screenTitle}${
                          it.visionSummary.visibleControls.length > 0
                            ? tr('（{0}）', it.visionSummary.visibleControls.slice(0, 4).join(' / '))
                            : ''
                        }`
                      : tr('{0}（{1}）', it.name, it.delivery === 'inline-image' ? tr('已载入原图画面') : it.note || tr('仅元数据')),
                  ),
                }
              : {}),
          },
          true,
        );

        const [firstImage, ...restImages] = inspected.inlineImages;
        return {
          callId: call.id,
          name: call.name,
          output: {
            ok: true,
            ...(inspected.visionUnavailable
              ? {
                  visionUnavailable: true,
                  visionUnavailableReason: inspected.visionUnavailableReason,
                }
              : {}),
            count: inspected.items.length,
            items: inspected.items,
            ...(inspected.unmatchedAssets ? { unmatchedAssets: inspected.unmatchedAssets } : {}),
            ...(inspected.guidance ? { guidance: inspected.guidance } : {}),
          },
          ...(firstImage ? { image: firstImage } : {}),
          ...(restImages.length > 0 ? { extraImages: restImages } : {}),
        };
      }

      case 'view_slide_screenshot': {
        const rawList = Array.isArray(args.slideNumbers)
          ? (args.slideNumbers as unknown[])
              .map((n) => Math.round(Number(n)))
              .filter((n) => n >= 1 && n <= project.slides.length)
          : [];
        const targetNums =
          rawList.length > 0
            ? [...new Set(rawList)].slice(0, 4)
            : [Math.round(Number(args.slideNumber) || 1)];
        const validNums = targetNums.filter((n) => Boolean(project.slides[n - 1]));
        if (validNums.length === 0) {
          const badNum = targetNums[0] || 1;
          recorder.updateTool(stepId, { status: 'error', detail: tr('{0}{1} 不存在', slideScopePrefix(project), pad2(badNum)) }, true);
          return { callId: call.id, name: call.name, output: { ok: false, error: tr('页码 {0} 不存在', badNum) } };
        }
        const deckVersion = project.deckVersion;
        const indices = validNums.map((n) => n - 1);
        const shots =
          indices.length > 1 && host.captureSlideScreenshots
            ? await host.captureSlideScreenshots(indices, { signal })
            : await Promise.all(indices.map((i) => host.captureSlideScreenshot(i, { signal })));
        const firstIdx = indices[0];
        const firstSlide = project.slides[firstIdx];
        const pfx = slideScopePrefix(project);
        const labelText =
          validNums.length === 1
            ? tr('截取查看 {0}{1}《{2}》渲染画面', pfx, pad2(validNums[0]), firstSlide.title)
            : tr('批截查看 {0}（共 {1} 页）', validNums.map((n) => `${pfx}${pad2(n)}`).join(tr('、')), validNums.length);
        recorder.updateTool(
          stepId,
          {
            status: 'done',
            title: labelText,
            detail: tr('{0}×{1} 实测画面已载入视觉上下文', shots[0].width, shots[0].height),
            slideIndex: firstIdx,
          },
          true,
        );
        return {
          callId: call.id,
          name: call.name,
          output: {
            ok: true,
            slideNumber: validNums[0],
            ...(validNums.length > 1 ? { slideNumbers: validNums } : {}),
            slideTitle: firstSlide.title,
            layoutId: firstSlide.layoutId,
            ...(project.kind === 'template' ? { slideId: firstSlide.id, deckVersion } : {}),
            resolution: `${shots[0].width}x${shots[0].height}`,
            ...(shots.length > 1
              ? {
                  capturedSlides: validNums.map((n, i) => ({
                    slideNumber: n,
                    title: project.slides[n - 1].title,
                    layoutId: project.slides[n - 1].layoutId,
                    resolution: `${shots[i].width}x${shots[i].height}`,
                  })),
                }
              : {}),
          },
          image: {
            mimeType: shots[0].mimeType,
            data: shots[0].base64Jpeg,
          },
          ...(shots.length > 1
            ? {
                extraImages: shots.slice(1).map((s) => ({
                  mimeType: s.mimeType,
                  data: s.base64Jpeg,
                })),
              }
            : {}),
        };
      }

      case 'generate_slot_images': {
        const slotIds = Array.isArray(args.slotIds)
          ? args.slotIds.map((s) => String(s).trim()).filter(Boolean)
          : undefined;
        if (params.refTarget?.elementPath?.length) {
          const { slideId } = params.refTarget;
          const local = new Set<string>();
          const other = new Set<string>();
          for (const slide of project.slides) {
            const ids = slide.id === slideId ? local : other;
            for (const id of collectImageSlotIds(slide.sectionHtml)) ids.add(id);
          }
          if (!slotIds?.length || slotIds.some((id) => !local.has(id) || other.has(id))) {
            const error = tr('指哪改哪必须显式指定仅属于选中页面的配图槽位 slotIds。');
            recorder.updateTool(stepId, { status: 'error', detail: error }, true);
            return { callId: call.id, name: call.name, output: { ok: false, error } };
          }
        }
        const force = Boolean(args.force);
        const res = await host.generateSlotImages(slotIds, force, signal);
        if (res.generated > 0) {
          markTemplateDirtyIfPublished(project);
          if (project.kind === 'template' && project.templateDraft?.publishedAt) {
            await host.saveProject();
          }
        }
        recorder.updateTool(
          stepId,
          {
            status: 'done',
            title: tr('生成画布 AI 配图'),
            detail:
              res.generated > 0
                ? tr('已完成 {0} 张配图生成与裁切', res.generated)
                : res.skippedUser > 0
                  ? tr('无待生成 AI 插画（另有 {0} 处真实截图槽位留给用户上传）', res.skippedUser)
                  : tr('所有 AI 配图槽位均已就绪'),
          },
          true,
        );
        return {
          callId: call.id,
          name: call.name,
          output: { ok: true, ...res },
        };
      }

      case 'generate_deck_scripts': {
        if (!host.generateDeckScripts) {
          return {
            callId: call.id,
            name: call.name,
            output: { ok: false, error: tr('当前环境暂未挂载全篇口播稿生成服务') },
          };
        }
        const mode = args.mode === 'missing' ? 'missing' : 'all';
        const preserveEdited = args.preserveEdited !== false;
        const talkSec =
          typeof args.talkSec === 'number' && Number.isFinite(args.talkSec) && args.talkSec > 0
            ? Math.round(args.talkSec)
            : undefined;
        const rawSlideNumbers = Array.isArray(args.slideNumbers) ? (args.slideNumbers as unknown[]) : undefined;
        const parsedSlideNumbers = rawSlideNumbers
          ? [
              ...new Set(
                rawSlideNumbers
                  .map((n) => Math.round(Number(n)))
                  .filter((n) => Number.isInteger(n) && n >= 1 && n <= project.slides.length),
              ),
            ].sort((a, b) => a - b)
          : undefined;
        if (rawSlideNumbers && rawSlideNumbers.length > 0 && (!parsedSlideNumbers || parsedSlideNumbers.length === 0)) {
          recorder.updateTool(stepId, { status: 'error', detail: tr('指定页码超出范围') }, true);
          return {
            callId: call.id,
            name: call.name,
            output: { ok: false, error: tr('slideNumbers 超出有效范围（当前共 {0} 页）', project.slides.length) },
          };
        }
        const slideNumbers = parsedSlideNumbers && parsedSlideNumbers.length > 0 ? parsedSlideNumbers : undefined;
        const scriptScopeErr = checkDeckScriptsScopeGuard(project, params, tracker, {
          mode,
          slideNumbers,
          preserveEdited,
        });
        if (scriptScopeErr) {
          recorder.updateTool(stepId, { status: 'error', detail: tr('作用域保护已拦截批量生成讲稿') }, true);
          return {
            callId: call.id,
            name: call.name,
            output: { ok: false, error: scriptScopeErr },
          };
        }
        const customInstruction =
          typeof args.customInstruction === 'string' && args.customInstruction.trim()
            ? args.customInstruction.trim()
            : undefined;
        const narrativeArc =
          typeof args.narrativeArc === 'string' && args.narrativeArc.trim()
            ? args.narrativeArc.trim()
            : undefined;
        const batchBudgetMs =
          typeof params.mcpBatchBudgetMs === 'number' && params.mcpBatchBudgetMs > 0
            ? Math.max(params.mcpBatchBudgetMs, 115_000)
            : undefined;
        const res = await host.generateDeckScripts(
          { mode, preserveEdited, talkSec, slideNumbers, customInstruction, narrativeArc, batchBudgetMs },
          signal,
        );
        if (res.generated > 0 && slideNumbers && slideNumbers.length > 0) {
          for (const n of slideNumbers) {
            const s = project.slides[n - 1];
            if (s?.id) tracker.mutatedSlideIds.add(s.id);
          }
        }
        const remaining = res.remainingSlideNumbers ?? [];
        const isPartial = Boolean(res.partial && remaining.length > 0);
        recorder.updateTool(
          stepId,
          {
            status: 'done',
            title: isPartial ? tr('分段生成连贯口播稿') : tr('生成全篇连贯口播稿'),
            detail: isPartial
              ? tr('本批已连贯生成并落盘 {0} 页，剩余 {1} 页（P{2}～P{3}）待续跑', res.generated, remaining.length, String(remaining[0]).padStart(2, '0'), String(remaining[remaining.length - 1]).padStart(2, '0'))
              : res.generated > 0
                ? tr('已连贯生成 {0} 页口播稿{1}', res.generated, res.skippedEdited > 0 ? tr('（保留 {0} 页手改稿）', res.skippedEdited) : '')
                : res.skippedEdited > 0
                  ? tr('全部 {0} 页均为手改讲稿，未覆盖', res.skippedEdited)
                  : tr('当前全部可见页口播稿已就绪'),
          },
          true,
        );
        return {
          callId: call.id,
          name: call.name,
          output: {
            ok: true,
            ...res,
            ...(isPartial
              ? {
                  instruction: `本批 ${res.generated} 页口播稿已安全落盘并衔接完毕。请立即继续调用 generate_deck_scripts（设置 slideNumbers: ${JSON.stringify(remaining)}、preserveEdited: ${preserveEdited}${res.narrativeArc ? '、并传入本次返回的 narrativeArc' : ''}、保留相同 customInstruction）完成剩余 ${remaining.length} 页；切勿改用逐页 edit_slide。`,
                }
              : {}),
          },
        };
      }

      case 'read_slide_scripts': {
        if (project.slides.length === 0) {
          recorder.updateTool(stepId, { status: 'error', detail: tr('当前尚未生成幻灯片') }, true);
          return {
            callId: call.id,
            name: call.name,
            output: { ok: false, error: tr('当前项目尚未生成任何幻灯片，无法读取讲稿。') },
          };
        }
        const rawNums = Array.isArray(args.slideNumbers)
          ? [...new Set(args.slideNumbers.map((n) => Math.round(Number(n))).filter((n) => Number.isInteger(n)))]
          : [];
        const hasExplicit = rawNums.length > 0;
        const targetNums = hasExplicit
          ? rawNums.filter((n) => n >= 1 && n <= project.slides.length)
          : project.slides.map((_, i) => i + 1);
        if (targetNums.length === 0) {
          recorder.updateTool(stepId, { status: 'error', detail: tr('指定页码超出范围') }, true);
          return {
            callId: call.id,
            name: call.name,
            output: { ok: false, error: tr('页码超出范围（当前共 {0} 页）', project.slides.length) },
          };
        }
        const speechRate = Math.max(100, paceSettings().speechRate || 220);
        const includeFull = hasExplicit || targetNums.length <= 12;
        const includeSlideText =
          typeof args.includeSlideText === 'boolean' ? args.includeSlideText : targetNums.length <= 6;

        const items = targetNums.map((slideNumber) => {
          const slide = project.slides[slideNumber - 1];
          const rawScript = slide.cards?.verbatim?.script ?? '';
          const chars = scriptLength(rawScript);
          const estimatedSec = chars > 0 ? Math.round((chars / speechRate) * 60) : 0;
          const externalCtx = host.readSlideContext?.(slideNumber - 1) ?? null;
          const visual = !externalCtx && includeSlideText ? extractSlideVisualOutline(semanticSection(slide)) : undefined;
          const plainText = externalCtx
            ? includeSlideText
              ? (externalCtx.text ?? '').slice(0, 1400)
              : undefined
            : visual
              ? visual.outline.slice(0, 1200)
              : undefined;
          return {
            slideNumber,
            chapter: slide.chapter,
            title: slide.title,
            conclusion: slide.conclusion,
            skip: Boolean(slide.skip),
            budgetSec: slide.budgetSec || 60,
            scriptChars: chars,
            estimatedSec,
            cardsEdited: Boolean(slide.cardsEdited),
            cardsStale: Boolean(slide.cardsStale),
            ...(externalCtx
              ? {
                  ...(externalCtx.trim ? { trim: externalCtx.trim } : {}),
                  ...(externalCtx.notes?.trim() ? { speakerNotes: externalCtx.notes.trim().slice(0, 1000) } : {}),
                  hasVisualPage: Boolean(externalCtx.hasVisualPage),
                }
              : {}),
            ...(includeFull
              ? {
                  script: rawScript,
                  guidance: slide.cards?.guidance ?? null,
                }
              : {
                  headline: slide.cards?.guidance?.headline ?? '',
                  transition: slide.cards?.guidance?.transition ?? '',
                  scriptPreview: rawScript.length > 240 ? `${rawScript.slice(0, 240)}…` : rawScript,
                }),
            ...(visual
              ? {
                  layoutKind: visual.layoutKind,
                  ...(visual.visualAnchors.length > 0 ? { visualAnchors: visual.visualAnchors } : {}),
                  slideText: plainText,
                }
              : externalCtx && includeSlideText
                ? {
                    slideText: plainText ?? '',
                  }
                : {}),
          };
        });

        const label =
          targetNums.length === 1
            ? tr('读取 P{0} 讲稿', pad2(targetNums[0]))
            : targetNums.length === project.slides.length
              ? tr('读取全篇 {0} 页讲稿', targetNums.length)
              : tr('读取 {0}{1}讲稿', targetNums.map((n) => `P${pad2(n)}`).slice(0, 4).join(tr('、')), targetNums.length > 4 ? (' ' + tr('等 {0} 页', targetNums.length)) : '');
        recorder.updateTool(
          stepId,
          {
            status: 'done',
            title: label,
            detail: tr('{0}/{1} 页已有讲稿', items.filter((it) => it.scriptChars > 0).length, items.length),
            ...(targetNums.length === 1 ? { slideIndex: targetNums[0] - 1 } : {}),
          },
          true,
        );
        return {
          callId: call.id,
          name: call.name,
          output: {
            ok: true,
            totalSlides: project.slides.length,
            speechRate,
            truncatedOverview: !includeFull,
            ...(includeFull
              ? {}
              : { note: '全篇概览已截断为摘要；如需查看完整逐字稿与画布正文，请传入具体 slideNumbers 数组。' }),
            scripts: items,
          },
        };
      }

      case 'edit_slide_scripts': {
        const rawUpdates = Array.isArray(args.updates) ? (args.updates as Array<Record<string, unknown>>) : [];
        if (rawUpdates.length === 0) {
          recorder.updateTool(stepId, { status: 'error', detail: tr('未提供 updates 修改列表') }, true);
          return {
            callId: call.id,
            name: call.name,
            output: { ok: false, error: tr('请至少传入 1 条 updates 记录（包含 slideNumber 及要修改的讲稿字段）。') },
          };
        }

        const reason = String(args.reason || tr('Agent 修改讲稿')).trim().slice(0, 32) || tr('Agent 修改讲稿');
        const prepared: Array<{
          slideNum: number;
          idx: number;
          slide: StudioSlide;
          nextCards: SlideCards | null;
          nextBudgetSec?: number;
          nextTrim?: SlideTrim;
          beforeScript: string;
          afterScript: string;
        }> = [];

        for (const item of rawUpdates) {
          const slideNum = Math.round(Number(item?.slideNumber) || 0);
          const idx = slideNum - 1;
          const slide = project.slides[idx];
          if (!slide) {
            const err = tr('页码 {0} 超出范围（当前共 {1} 页）', slideNum, project.slides.length);
            recorder.updateTool(stepId, { status: 'error', detail: err }, true);
            return { callId: call.id, name: call.name, output: { ok: false, error: err } };
          }

          const scopeErr = checkSlideMutationGuard(project, params, tracker, slideNum, slide);
          if (scopeErr) {
            recorder.updateTool(
              stepId,
              {
                status: 'error',
                title: tr('修改 P{0} 讲稿', pad2(slideNum)),
                detail: tr('防扩散保护已拦截非目标页修改'),
                slideIndex: idx,
              },
              true,
            );
            return { callId: call.id, name: call.name, output: { ok: false, error: scopeErr } };
          }

          const hasScriptStr = typeof item.script === 'string';
          const rawEdits = Array.isArray(item.edits)
            ? (item.edits as Array<{ oldString: string; newString: string; replaceAll?: boolean }>)
            : [];
          const hasHeadline = typeof item.headline === 'string';
          const hasFlow = Array.isArray(item.flow);
          const hasKeyFacts = Array.isArray(item.keyFacts);
          const hasTransition = typeof item.transition === 'string';
          const rawBudget = Number(item.budgetSec);
          const hasBudget = Number.isFinite(rawBudget) && rawBudget > 0;
          const rawTrimPriority =
            item.trimPriority === 'must' || item.trimPriority === 'normal' || item.trimPriority === 'optional'
              ? (item.trimPriority as SlidePriority)
              : undefined;
          const hasTrimBrief = typeof item.trimBrief === 'string';
          const hasTrim = Boolean(rawTrimPriority || hasTrimBrief);

          if (
            !hasScriptStr &&
            rawEdits.length === 0 &&
            !hasHeadline &&
            !hasFlow &&
            !hasKeyFacts &&
            !hasTransition &&
            !hasBudget &&
            !hasTrim
          ) {
            const err = `P${pad2(slideNum)} 未提供任何可修改字段（script / edits / headline / flow / keyFacts / transition / budgetSec / trimPriority / trimBrief）`;
            recorder.updateTool(stepId, { status: 'error', detail: err, slideIndex: idx }, true);
            return { callId: call.id, name: call.name, output: { ok: false, error: err } };
          }

          const beforeScript = slide.cards?.verbatim?.script ?? '';
          let nextScript: string | undefined = hasScriptStr ? cleanGeneratedScript(item.script as string, 3) : undefined;
          if (rawEdits.length > 0) {
            let working = nextScript ?? beforeScript;
            for (const ed of rawEdits) {
              const oldStr = typeof ed?.oldString === 'string' ? ed.oldString : '';
              const newStr = typeof ed?.newString === 'string' ? ed.newString : '';
              if (!oldStr) {
                const err = tr('P{0} 的 edits 中存在空的 oldString', pad2(slideNum));
                recorder.updateTool(stepId, { status: 'error', detail: err, slideIndex: idx }, true);
                return { callId: call.id, name: call.name, output: { ok: false, error: err } };
              }
              const firstIdx = working.indexOf(oldStr);
              if (firstIdx < 0) {
                const err = tr('P{0} 当前讲稿中未找到待替换片段：「{1}」，请先调用 read_slide_scripts 核对原文', pad2(slideNum), oldStr.slice(0, 40));
                recorder.updateTool(stepId, { status: 'error', detail: err.slice(0, 80), slideIndex: idx }, true);
                return { callId: call.id, name: call.name, output: { ok: false, error: err } };
              }
              if (ed.replaceAll) {
                working = working.split(oldStr).join(newStr);
              } else {
                const secondIdx = working.indexOf(oldStr, firstIdx + oldStr.length);
                if (secondIdx >= 0) {
                  const err = tr('P{0} 当前讲稿中匹配到多处「{1}」，请提供更长上下文或传 replaceAll: true', pad2(slideNum), oldStr.slice(0, 40));
                  recorder.updateTool(stepId, { status: 'error', detail: err.slice(0, 80), slideIndex: idx }, true);
                  return { callId: call.id, name: call.name, output: { ok: false, error: err } };
                }
                working = working.slice(0, firstIdx) + newStr + working.slice(firstIdx + oldStr.length);
              }
            }
            nextScript = normalizeScriptText(working);
          }

          const nextBudgetSec = hasBudget
            ? Math.max(10, Math.min(600, Math.round(rawBudget / 5) * 5))
            : undefined;
          const cardsChanged = nextScript !== undefined || hasHeadline || hasFlow || hasKeyFacts || hasTransition;
          const nextCards = cardsChanged
            ? buildCardsFromInput(
                {
                  ...(hasHeadline ? { headline: item.headline as string } : {}),
                  ...(hasFlow ? { flow: item.flow as unknown[] } : {}),
                  ...(hasKeyFacts ? { keyFacts: item.keyFacts as unknown[] } : {}),
                  ...(hasTransition ? { transition: item.transition as string } : {}),
                  ...(nextScript !== undefined ? { script: nextScript } : {}),
                },
                slide.title,
                nextBudgetSec ?? slide.budgetSec,
                slide.cards,
              )
            : null;

          const prevTrim = host.readSlideContext?.(idx)?.trim;
          const nextTrim: SlideTrim | undefined = hasTrim
            ? {
                priority: rawTrimPriority ?? prevTrim?.priority ?? 'normal',
                brief: hasTrimBrief ? String(item.trimBrief).trim() : (prevTrim?.brief ?? ''),
                edited: true,
              }
            : undefined;

          prepared.push({
            slideNum,
            idx,
            slide,
            nextCards,
            nextBudgetSec,
            nextTrim,
            beforeScript,
            afterScript: nextCards ? nextCards.verbatim.script : beforeScript,
          });
        }

        const speechRate = Math.max(100, paceSettings().speechRate || 220);
        const applied: Array<{ slideNumber: number; scriptChars: number; estimatedSec: number; budgetSec: number }> = [];
        for (const p of prepared) {
          if (p.nextCards) {
            host.pushScriptRevision?.(p.slide, reason, 'agent');
            p.slide.cards = p.nextCards;
            p.slide.cardsEdited = false;
            stampSlideCardsAligned(p.slide);
          }
          if (p.nextBudgetSec !== undefined) {
            p.slide.budgetSec = p.nextBudgetSec;
            host.updateSlideBudget?.(p.idx, p.nextBudgetSec);
            const outlineSlide = project.outline?.slides.find((os) => os.id === p.slide.id);
            if (outlineSlide) {
              outlineSlide.budgetSec = p.nextBudgetSec;
            }
          }
          if (p.nextTrim) {
            host.updateSlideTrim?.(p.idx, p.nextTrim);
          }
          tracker.mutatedSlideIds.add(p.slide.id);
          const chars = scriptLength(p.slide.cards?.verbatim?.script ?? '');
          applied.push({
            slideNumber: p.slideNum,
            scriptChars: chars,
            estimatedSec: chars > 0 ? Math.round((chars / speechRate) * 60) : 0,
            budgetSec: p.slide.budgetSec || 60,
          });
        }

        await host.saveProject();
        const focusIdx = prepared[prepared.length - 1].idx;
        host.focusSlide(focusIdx);
        await host.emitStateChanged();

        const firstDiffEntry = prepared.find((p) => p.beforeScript !== p.afterScript);
        const diff = firstDiffEntry
          ? {
              before: firstDiffEntry.beforeScript.slice(0, 180) || tr('（原为空白）'),
              after: firstDiffEntry.afterScript.slice(0, 180),
            }
          : undefined;
        const pageTag =
          prepared.length === 1
            ? `P${pad2(prepared[0].slideNum)}${tr('《{0}》', prepared[0].slide.title)}`
            : `${prepared.map((p) => `P${pad2(p.slideNum)}`).slice(0, 4).join(tr('、'))}${prepared.length > 4 ? (' ' + tr('等 {0} 页', prepared.length)) : ''}`;

        recorder.updateTool(
          stepId,
          {
            status: 'done',
            title: tr('修改 {0} 讲稿', pageTag),
            detail: `${reason}${prepared.length === 1 ? ' · ' + tr('{0}（约 {1}s）', scriptSize(scriptCounts(prepared[0].afterScript)).label, applied[0].estimatedSec) : (' ' + tr('· 共 {0} 页', prepared.length))}`,
            slideIndex: focusIdx,
            ...(diff ? { diff } : {}),
          },
          true,
        );

        if (tracker.scriptCopyAuditShown) {
          tracker.scriptCopyAuditResolved = true;
        }
        const scriptAuditHits: OutlineCopyIssue[] = [];
        if (!tracker.scriptCopyAuditResolved) {
          const effectiveBannedWords = resolveEffectiveBannedWords();
          for (const p of prepared) {
            if (!p.nextCards) continue;
            const res = auditScriptText(p.afterScript, p.slideNum, effectiveBannedWords);
            if (res.needsFix) {
              scriptAuditHits.push(...res.issues);
            }
            const gRes = auditGuidanceCard(p.nextCards.guidance, p.slideNum, effectiveBannedWords);
            if (gRes.needsFix) {
              scriptAuditHits.push(...gRes.issues);
            }
          }
        }
        const includeScriptCopyAudit = scriptAuditHits.length > 0;
        if (includeScriptCopyAudit) {
          tracker.scriptCopyAuditShown = true;
        }

        return {
          callId: call.id,
          name: call.name,
          output: {
            ok: true,
            updatedCount: applied.length,
            updated: applied,
            recordedInScriptHistory: true,
            ...(includeScriptCopyAudit ? { copyAudit: formatScriptCopyAuditForAgent(scriptAuditHits) } : {}),
          },
        };
      }

      default: {
        recorder.updateTool(stepId, { status: 'error', detail: tr('未知工具 {0}', call.name) }, true);
        return {
          callId: call.id,
          name: call.name,
          output: { ok: false, error: tr('未知工具名称：{0}', call.name) },
        };
      }
    }
  } catch (err) {
    if (signal.aborted) {
      recorder.updateTool(stepId, { status: 'error', detail: tr('工具调用已中断') }, true);
      throw err;
    }
    const msg = err instanceof Error ? err.message : String(err);
    recorder.updateTool(stepId, { status: 'error', detail: msg.slice(0, 100) }, true);
    return {
      callId: call.id,
      name: call.name,
      output: { ok: false, error: msg },
    };
  }
}

function describeToolStart(
  call: AgentToolCall,
  project: StudioProject,
): { title: string; detail?: string; slideIndex?: number } {
  const args = call.args ?? {};
  const slideNum = Math.round(Number(args.slideNumber) || 0);
  const slide = slideNum >= 1 ? project.slides[slideNum - 1] : undefined;
  const slideIdx = slide ? slideNum - 1 : undefined;

  switch (call.name) {
    case 'list_design_sources':
      return { title: tr('读取设计源文档清单') };
    case 'inspect_design_source':
      return { title: tr('查看设计源第 {0} 页', Math.max(1, Math.round(Number(args.pageNumber) || 1))) };
    case 'read_template_spec':
      return { title: tr('读取当前模板设计规范') };
    case 'save_template_spec':
      return { title: tr('保存模板设计规范{0}', args.name ? tr('《{0}》', String(args.name).slice(0, 18)) : '') };
    case 'save_template_layout':
      return { title: tr('写入模板版式{0}', args.layoutName ? tr('《{0}》', String(args.layoutName).slice(0, 18)) : '') };
    case 'generate_template_layouts_batch':
      return { title: tr('批量制作模板版式库…') };
    case 'publish_template':
      return { title: tr('发布模板到模板库…') };
    case 'extract_deck_playbook':
      return { title: tr('归纳样稿叙事体裁特征…') };
    case 'save_deck_playbook':
      return { title: tr('保存自定义体裁包{0}…', args.name ? tr('《{0}》', String(args.name).slice(0, 18)) : '') };
    case 'read_wiki_page':
      return { title: tr('查阅项目知识库（{0}）', String(args.slug || 'index')) };
    case 'read_raw_source':
      return { title: tr('精读原始资料（{0}）', String(args.sourceId || '').slice(0, 20)) };
    case 'search_wiki': {
      const qArr = coerceJsonArg<unknown[]>(args.queries, 'array');
      const label =
        qArr && qArr.length > 0
          ? qArr.map((x) => String(x || '').trim()).filter(Boolean).join(' / ')
          : String(args.query || '').trim();
      return { title: tr('检索项目知识库「{0}」', label.slice(0, 18)) };
    }
    case 'read_brief': {
      const act = String(args.action || 'overview');
      if (act === 'search') return { title: tr('检索参考资料「{0}」', String(args.query || '').slice(0, 18)) };
      if (act === 'chunk') return { title: tr('精读参考文档片段 #{0}', (Number(args.fileIndex) || 0) + 1) };
      return { title: tr('概览参考资料与汇报背景') };
    }
    case 'read_style_spec':
      return { title: tr('查阅风格与受控版式规范') };
    case 'get_layout_template': {
      const ids = Array.isArray(args.layoutIds) ? args.layoutIds.join(', ') : '';
      return { title: tr('提取版式 HTML 模板{0}', ids ? tr('（{0}）', ids) : '') };
    }
    case 'get_deck_status':
      return { title: tr('读取当前方案与画布状态') };
    case 'write_outline':
      return { title: tr('写入结构化方案大纲…') };
    case 'patch_outline':
      return { title: tr('局部修订方案大纲…') };
    case 'generate_slides_batch':
      return { title: tr('逐页生成 1920×1080 幻灯片…') };
    case 'read_slide':
      return {
        title: tr('读取 P{0}{1}', pad2(slideNum), slide ? tr('《{0}》', slide.title) : ''),
        slideIndex: slideIdx,
      };
    case 'edit_chart':
      return { title: tr('更新 P{0} 组件', pad2(slideNum)), slideIndex: slideIdx };
    case 'edit_showcase_block':
      return { title: tr('调整 P{0} 展示原语', pad2(slideNum)), slideIndex: slideIdx };
    case 'edit_slide':
      return {
        title: tr('精准编辑 P{0}{1}', pad2(slideNum), slide ? tr('《{0}》', slide.title) : ''),
        slideIndex: slideIdx,
      };
    case 'inspect_deck_styles':
      return { title: tr('盘点全套配色、字体与主题变量') };
    case 'batch_edit_slides':
      return { title: Boolean(args.dryRun) ? tr('预演跨页批量替换…') : tr('跨页原子批量样式替换…') };
    case 'update_theme_tokens':
      return { title: Boolean(args.reset) ? tr('重置全套主题变量…') : tr('更新全套 CSS 主题变量…') };
    case 'write_slide':
      return {
        title: tr('写入 P{0}{1}', pad2(slideNum), slide ? tr('《{0}》', slide.title) : ''),
        slideIndex: slideIdx,
      };
    case 'manage_slides': {
      const act = String(args.action || '');
      if (act === 'insert') return { title: tr('插入新幻灯片 P{0}', pad2(slideNum)) };
      if (act === 'delete') return { title: tr('删除幻灯片 P{0}', pad2(slideNum)) };
      if (act === 'move') return { title: tr('移动幻灯片 P{0} → P{1}', pad2(slideNum), pad2(Number(args.toSlideNumber) || 1)) };
      if (act === 'duplicate') return { title: tr('复制幻灯片 P{0}', pad2(slideNum)) };
      if (act === 'step_delta') return { title: tr('调整步骤组 P{0}', pad2(slideNum)), slideIndex: slideIdx };
      return { title: tr('管理幻灯片 P{0}', pad2(slideNum)), slideIndex: slideIdx };
    }
    case 'check_deck_layout':
      return { title: tr('1920×1080 真实版面质检…') };
    case 'audit_deck_copy': {
      const nums = Array.isArray(args.slideNumbers)
        ? [
            ...new Set(
              args.slideNumbers
                .map((n) => Math.round(Number(n)))
                .filter((n) => Number.isInteger(n) && n >= 1 && n <= project.slides.length),
            ),
          ]
        : [];
      if (nums.length === 1) {
        return {
          title: tr('正在检查文案（第 {0} 页）…', nums[0]),
          slideIndex: nums[0] - 1,
        };
      }
      return {
        title: nums.length > 1 ? tr('正在检查 {0} 页文案…', nums.length) : tr('正在检查文案…'),
      };
    }
    case 'search_asset_library': {
      const q = typeof args.query === 'string' ? args.query.trim() : '';
      return { title: q ? tr('检索资源库「{0}」…', q.slice(0, 18)) : tr('浏览 PPT 资源库…') };
    }
    case 'inspect_library_assets': {
      const count = Array.isArray(args.assetIds) ? args.assetIds.length : 0;
      return {
        title: count > 0 ? tr('查看 {0} 项资源库素材…', Math.min(MAX_INSPECT_LIBRARY_ASSETS, count)) : tr('查看资源库素材详情…'),
      };
    }
    case 'inspect_uploaded_media': {
      const count = Array.isArray(args.assets) ? args.assets.length : 0;
      return {
        title: count > 0 ? tr('正在解析 {0} 项上传素材画面…', Math.min(MAX_INSPECT_MEDIA_BATCH, count)) : tr('正在解析上传截图与视频画面…'),
      };
    }
    case 'view_slide_screenshot':
      return {
        title: tr('截取查看 P{0} 渲染画面…', pad2(slideNum)),
        slideIndex: slideIdx,
      };
    case 'generate_slot_images':
      return { title: tr('生成画布 AI 配图…') };
    case 'generate_deck_scripts':
      return { title: tr('通读全篇并生成连贯口播稿…') };
    case 'read_slide_scripts': {
      const nums = Array.isArray(args.slideNumbers) ? args.slideNumbers.map((n) => Math.round(Number(n))).filter((n) => n >= 1) : [];
      if (nums.length === 1) {
        return {
          title: tr('读取 P{0} 讲稿', pad2(nums[0])),
          slideIndex: project.slides[nums[0] - 1] ? nums[0] - 1 : undefined,
        };
      }
      return { title: nums.length > 1 ? tr('读取 {0} 页讲稿…', nums.length) : tr('读取全篇讲稿概览…') };
    }
    case 'edit_slide_scripts': {
      const updates = Array.isArray(args.updates) ? (args.updates as Array<Record<string, unknown>>) : [];
      if (updates.length === 1) {
        const n = Math.round(Number(updates[0]?.slideNumber) || 0);
        const s = n >= 1 ? project.slides[n - 1] : undefined;
        return {
          title: tr('修改 P{0}{1} 讲稿…', pad2(n), s ? tr('《{0}》', s.title) : ''),
          slideIndex: s ? n - 1 : undefined,
        };
      }
      return { title: updates.length > 1 ? tr('修改 {0} 页讲稿…', updates.length) : tr('修改讲稿…') };
    }
    default:
      return { title: tr('调用工具 {0}', call.name) };
  }
}

// ── Engine A: Built-in Native Tool-Calling Agent Driver ────────────────────────

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

function formatInterjectionPrompt(items: StudioQueuedInterjection[]): string {
  const lines = items.map((item, idx) => {
    const prefix = items.length > 1 ? `${idx + 1}. ` : '';
    const refNote = item.refTarget
      ? `（针对 P${pad2(item.refTarget.slideIndex + 1)} @${item.refTarget.label}${
          item.refTarget.snippet ? `「${item.refTarget.snippet.slice(0, 60)}」` : ''
        }）`
      : '';
    return `${prefix}${refNote}${item.text.trim()}`;
  });
  return `【用户运行中补充要求】\n用户在你执行过程中补充了以下最新要求，请结合已完成的工作立即响应并继续推进：\n${lines.join('\n')}`;
}

function setupInterjectionRecorder(params: StudioAgentRunParams, recorder: TurnRecorder): void {
  if (params.interjections) {
    for (const preQueued of params.interjections.peek()) {
      recorder.recordInterjectionQueued(preQueued);
    }
    params.interjections.bind((item) => {
      recorder.recordInterjectionQueued(item);
    });
  }
  recorder.flushNow();
}

function createDrainInterjections(params: StudioAgentRunParams): () => StudioQueuedInterjection[] {
  return () => {
    const fromInbox = params.interjections?.drain() ?? [];
    const fromCallback = params.drainInterjections?.() ?? [];
    if (fromInbox.length === 0 && fromCallback.length === 0) return [];
    const seen = new Set<string>();
    const merged: StudioQueuedInterjection[] = [];
    for (const item of [...fromInbox, ...fromCallback]) {
      if (!item || !item.text?.trim()) continue;
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      merged.push(item);
    }
    return merged;
  };
}

function collectSeenUserImageAssets(
  project?: StudioProject,
  userImages?: StudioAgentRunParams['userImages'],
): Set<string> | undefined {
  if (!project || !userImages?.length) return undefined;
  const seen = new Set<string>();
  for (const img of userImages) {
    if (!img.assetRelPath) continue;
    const uploaded = project.uploadedImages?.find(u => !u.isLogo && u.assetRelPath === img.assetRelPath);
    if (uploaded) seen.add(uploaded.assetRelPath);
  }
  return seen.size > 0 ? seen : undefined;
}

function createInitialTracker(
  project?: StudioProject,
  params?: Pick<StudioAgentRunParams, 'activeSlideIndex' | 'refTarget' | 'userImages'>,
): RuntimeTracker {
  const initialActiveSlideId =
    project && typeof params?.activeSlideIndex === 'number'
      ? project.slides[params.activeSlideIndex]?.id
      : undefined;
  const ref = params?.refTarget;
  const initialRefSlideId = ref?.elementPath?.length ? ref.slideId : ref && project?.slides[ref.slideIndex]?.id;
  const seenScreenshots = collectSeenUserImageAssets(project, params?.userImages);
  return {
    ...(seenScreenshots ? { seenScreenshots } : {}),
    wroteOutline: false,
    outlineCopyAuditShown: false,
    outlineCopyAuditResolved: false,
    scriptCopyAuditShown: false,
    scriptCopyAuditResolved: false,
    slideCopyAuditShown: false,
    slideCopyAuditResolved: false,
    builtFullDeck: false,
    startedWithZeroDoneSlides: !project || project.slides.every((s) => s.status !== 'done'),
    attemptedFullDeckBuild: false,
    builtIncrementalSlides: false,
    attemptedIncrementalSlideIds: new Set<string>(),
    incrementalBuiltSlideIds: new Set<string>(),
    incrementalBuiltNumbers: new Set<number>(),
    insertedOutlineSlideIds: new Set<string>(),
    mutatedSlides: false,
    dirtySinceLastCheck: false,
    lastCheckOk: null,
    lastCheckIssueCount: 0,
    askedUser: false,
    extraUserPrompts: [],
    createdSlideIds: new Set<string>(),
    mutatedSlideIds: new Set<string>(),
    initialActiveSlideId,
    initialRefSlideId,
  };
}

function settleFinalMessage(
  params: StudioAgentRunParams,
  recorder: TurnRecorder,
  tracker: RuntimeTracker,
  opts?: { errorText?: string },
): StudioChatMessage {
  const project = params.host.project;
  if (!opts?.errorText) {
    promoteDeckReadyIfCompleted(project, params, tracker);
  }
  const pendingOutline = getPendingOutlineSlides(project);
  const isIncrementalOutlineReady =
    tracker.wroteOutline &&
    project.slides.length > 0 &&
    pendingOutline.length > 0 &&
    !tracker.mutatedSlides &&
    !tracker.builtFullDeck &&
    !tracker.builtIncrementalSlides;
  const isIncrementalDeck = tracker.builtIncrementalSlides && !tracker.builtFullDeck;
  const resolvedIncrementalNums = (() => {
    if (!isIncrementalDeck) return [];
    if (tracker.incrementalBuiltSlideIds.size > 0) {
      const byId = resolveProjectSlideNumbersByIds(project, tracker.incrementalBuiltSlideIds);
      if (byId.length > 0) return byId;
    }
    const rawNums = new Set<number>();
    for (const n of tracker.incrementalBuiltNumbers) {
      if (Number.isInteger(n) && n >= 1 && n <= project.slides.length) {
        rawNums.add(n);
      }
    }
    if (rawNums.size === 0 && tracker.createdSlideIds.size > 0) {
      project.slides.forEach((s, idx) => {
        if (tracker.createdSlideIds.has(s.id)) rawNums.add(idx + 1);
      });
    }
    return [...rawNums].sort((a, b) => a - b);
  })();

  let kind: StudioChatMessage['kind'] = 'chat';
  if ((tracker.wroteOutline && project.slides.length === 0) || isIncrementalOutlineReady) {
    kind = 'outline-ready';
  } else if ((tracker.builtFullDeck || tracker.builtIncrementalSlides) && project.slides.length > 0) {
    kind = 'deck-ready';
    const focusIdx =
      isIncrementalDeck && resolvedIncrementalNums.length > 0
        ? Math.max(0, resolvedIncrementalNums[0] - 1)
        : 0;
    params.host.focusSlide(focusIdx);
  } else if (tracker.mutatedSlides) {
    kind = 'slide-updated';
  }

  let delivery: StudioChatMessage['delivery'];
  if (kind === 'deck-ready') {
    if (isIncrementalDeck) {
      const slideNumbers = resolvedIncrementalNums;
      const slideIds = slideNumbers
        .map((n) => project.slides[n - 1]?.id)
        .filter((id): id is string => Boolean(id));
      delivery = {
        scope: 'incremental',
        ...(slideIds.length > 0 ? { slideIds } : {}),
        ...(slideNumbers.length > 0 ? { slideNumbers } : {}),
        totalSlides: project.slides.length,
      };
    } else {
      delivery = {
        scope: 'full',
        totalSlides: project.slides.length,
      };
    }
  }

  const incrementalCount = delivery?.scope === 'incremental'
    ? (delivery.slideNumbers?.length || resolvedIncrementalNums.length)
    : resolvedIncrementalNums.length;
  const fallbackText =
    kind === 'outline-ready'
      ? isIncrementalOutlineReady
        ? tr('已将新增的 **{0} 页**写入大纲（全篇共 {1} 页，原有 {2} 页不变），请在左侧大纲视图审阅确认后点击「仅生成这 {3} 页」。', pendingOutline.length, project.outline?.slides.length ?? 0, project.slides.length, pendingOutline.length)
        : tr('已整理完成《{0}》共 {1} 页结构化大纲，请审阅后确认生成幻灯片。', project.outline?.projectName || project.title, project.outline?.slides.length ?? 0)
      : kind === 'deck-ready'
        ? isIncrementalDeck && incrementalCount > 0
          ? tr('已完成新增 **{0} 页幻灯片**（当前全篇共 {1} 页）{2}。', incrementalCount, project.slides.length, project.checkReport?.ok ? tr('，1920×1080 版面质检全部通过') : '')
          : tr('已完成全部 **{0} 页幻灯片**生成{1}。', project.slides.length, project.checkReport?.ok ? tr('，1920×1080 版面质检全部通过') : '')
        : kind === 'slide-updated'
          ? tr('已完成页面更新。')
          : tr('已完成处理。');

  return recorder.finalize({
    kind,
    ...(delivery ? { delivery } : {}),
    fallbackText,
    paused: tracker.askedUser,
    ...(opts?.errorText ? { errorText: opts.errorText } : {}),
  });
}

// ── Short-Lived Cross-Turn Session Continuity & Watermark Compaction (P2) ──────

const ANTHROPIC_SESSION_TTL_MS = 5 * 60_000;
const EXTENDED_SESSION_TTL_MS = 15 * 60_000;
const MAX_BUILTIN_SESSIONS = 8;
export const DEFAULT_COMPACT_TRIGGER_CHARS = 120_000;
export const LONG_CONTEXT_COMPACT_TRIGGER_CHARS = 400_000;
export const TEMPLATE_FOLLOWUP_IMAGE_WIRE_BUDGET_CHARS = 1_500_000; // ~1.5 MB base64 (~10–14 compressed JPEGs)
const TEMPLATE_FOLLOWUP_MAX_PREVIEW_CHARS = 256 * 1024;
const DEFAULT_COMPACT_KEEP_RECENT = 6;
const COMPACT_COOLDOWN_ITERS = 3;
const COMPACT_MIN_DELTA_CHARS = 24_000;
const COMPACT_MIN_DELTA_TOKENS = 15_000;

export interface BuiltinContextBudgets {
  /** Level-1 soft watermark (estimated chars): fold older bulky tool payloads. */
  softCompactChars: number;
  /** Level-2 hard ceiling (estimated chars): cleanly rebuild from workspace state at turn boundary. */
  hardResetChars: number;
  /** Level-1 real promptTokenCount trigger (reported by provider on previous round). */
  softCompactTokens: number;
  /** Level-2 real promptTokenCount hard ceiling (safety valve against extreme sessions). */
  hardResetTokens: number;
}

export function resolveBuiltinContextBudgets(
  provider: string,
  baseUrl: string,
  model: string,
): BuiltinContextBudgets {
  const m = model.trim();
  const isLocalEndpoint = provider !== 'gemini' && /^https?:\/\/(?:127\.0\.0\.1|localhost|0\.0\.0\.0)(?::\d+)?(?:\/|$)/i.test(baseUrl.trim());
  const isCompactWindowModel =
    provider !== 'gemini' &&
    (isLocalEndpoint ||
      /(?:^|\/)(?:deepseek|gpt-4o|gpt-3\.5|qwen2(?:\.5)?|llama|mistral|yi-|glm-4(?!\.5))/i.test(m));
  if (isCompactWindowModel) {
    // 128k / local models: keep conservative guard against context_length_exceeded.
    return {
      softCompactChars: DEFAULT_COMPACT_TRIGGER_CHARS,
      hardResetChars: 180_000,
      softCompactTokens: 70_000,
      hardResetTokens: 105_000,
    };
  }
  // Modern 1M-class models (Gemini / Claude / GPT-4.1+ / GPT-5 / Qwen3): maximize continuous KV-cache reuse,
  // folding bulky tool payloads at 400k chars / 250k tokens and resetting cleanly at 600k chars / 400k tokens.
  return {
    softCompactChars: LONG_CONTEXT_COMPACT_TRIGGER_CHARS,
    hardResetChars: 600_000,
    softCompactTokens: 250_000,
    hardResetTokens: 400_000,
  };
}

export function resolveBuiltinSessionTtlMs(provider: string, baseUrl: string, model: string): number {
  if (provider === 'openai' && (/claude|anthropic/i.test(model) || /anthropic\.com/i.test(baseUrl))) {
    // Anthropic default ephemeral cache TTL is 5 min; avoid resuming a huge expired history after 5 min.
    return ANTHROPIC_SESSION_TTL_MS;
  }
  // Gemini Explicit Cache (15 min), OpenAI / DashScope / DeepSeek prompt caches cover outline review pauses.
  return EXTENDED_SESSION_TTL_MS;
}

interface SessionStateSnapshot {
  lastMode: 'chat' | 'build-deck';
  lastPhase: StudioProject['phase'];
  lastActiveStep?: StudioActiveStep;
  lastSlideSignature: string;
}

interface BuiltinAgentSession extends SessionStateSnapshot {
  sessionKey: string;
  projectId: string;
  provider: string;
  baseUrl: string;
  model: string;
  thinkingEffort?: LlmThinkingEffort;
  systemPrompt: string;
  staticPrefixHash: string;
  messages: AgentMessage[];
  lastInputTokens?: number;
  updatedAt: number;
}

interface CliAgentSession extends SessionStateSnapshot {
  sessionKey: string;
  engine: Exclude<StudioAgentEngine, 'builtin'>;
  projectId: string;
  model: string;
  effort?: string;
  sessionId: string;
  systemPromptHash: string;
  staticPrefixHash: string;
  seenScreenshots?: Set<string>;
  updatedAt: number;
}

const builtinSessions = new Map<string, BuiltinAgentSession>();
const cliSessions = new Map<string, CliAgentSession>();

function resolveEffectiveAgentForRun(
  params: Pick<StudioAgentRunParams, 'host' | 'chatChannel' | 'scriptOnlyMode'>,
): ResolvedStudioAgentChannel {
  const scriptOnly = isScriptOnlyAgentRun(
    params.host.project,
    params.chatChannel,
    params.scriptOnlyMode,
  );
  return resolveStudioAgentForChannel(scriptOnly ? 'script' : 'deck', scriptOnly);
}

function resolveAgentSessionId(
  params: Pick<StudioAgentRunParams, 'host' | 'chatChannel' | 'chatSessionId' | 'scriptOnlyMode'>,
): string {
  if (params.chatSessionId) return params.chatSessionId;
  const project = params.host.project;
  if (params.chatChannel === 'script' || params.scriptOnlyMode) {
    return project.activeScriptSessionId || 'script-default';
  }
  return project.activeSessionId || 'default';
}

function builtinSessionKey(
  params: Pick<StudioAgentRunParams, 'host' | 'chatChannel' | 'chatSessionId' | 'scriptOnlyMode'>,
): string {
  return `${params.host.project.id}:${resolveAgentSessionId(params)}`;
}

function cliSessionCacheKey(
  engine: Exclude<StudioAgentEngine, 'builtin'>,
  params: Pick<StudioAgentRunParams, 'host' | 'chatChannel' | 'chatSessionId' | 'scriptOnlyMode'>,
): string {
  return `${engine}:${params.host.project.id}:${resolveAgentSessionId(params)}`;
}

export function rekeyStudioAgentSession(
  projectId: string,
  fromSessionId: string,
  toSessionId: string,
): void {
  if (!projectId || !fromSessionId || !toSessionId || fromSessionId === toSessionId) return;
  const oldBuiltinKey = `${projectId}:${fromSessionId}`;
  const newBuiltinKey = `${projectId}:${toSessionId}`;
  const existingBuiltin = builtinSessions.get(oldBuiltinKey);
  if (existingBuiltin) {
    builtinSessions.delete(oldBuiltinKey);
    if (!builtinSessions.has(newBuiltinKey)) {
      builtinSessions.set(newBuiltinKey, { ...existingBuiltin, sessionKey: newBuiltinKey });
    }
  }
  for (const engine of ['claude-cli', 'codex-cli', 'antigravity-cli'] as const) {
    const oldCliKey = `${engine}:${projectId}:${fromSessionId}`;
    const newCliKey = `${engine}:${projectId}:${toSessionId}`;
    const existingCli = cliSessions.get(oldCliKey);
    if (existingCli) {
      cliSessions.delete(oldCliKey);
      if (!cliSessions.has(newCliKey)) {
        cliSessions.set(newCliKey, { ...existingCli, sessionKey: newCliKey });
      }
    }
  }
}

function sha256Text(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function computeSlideSignature(project: StudioProject): string {
  const outlinePart = project.outline
    ? sha256Text(
        JSON.stringify({
          styleId: project.outline.styleId,
          projectName: project.outline.projectName,
          brandName: project.outline.brandName,
          talkSec: project.outline.talkSec,
          slides: project.outline.slides.map((s) => [s.id, s.layoutId, s.chapter, s.title, s.conclusion, s.pointsMarkdown, s.visualBrief, s.skip]),
        }),
      ).slice(0, 16)
    : 'no-outline';
  const slidesPart = project.slides
    .map((s) => {
      const htmlSig = sha256Text(s.sectionHtml || '').slice(0, 8);
      return `${s.id}:${s.layoutId}:${s.title}:${s.skip ? 1 : 0}:${htmlSig}`;
    })
    .join(',');
  return `${project.phase}|v${project.deckVersion || 0}|${outlinePart}|${slidesPart}`;
}

export function invalidateStudioAgentSession(projectId?: string, chatSessionId?: string): void {
  if (!projectId) {
    builtinSessions.clear();
    cliSessions.clear();
    return;
  }
  if (chatSessionId) {
    builtinSessions.delete(`${projectId}:${chatSessionId}`);
    cliSessions.delete(`claude-cli:${projectId}:${chatSessionId}`);
    cliSessions.delete(`codex-cli:${projectId}:${chatSessionId}`);
    cliSessions.delete(`antigravity-cli:${projectId}:${chatSessionId}`);
    return;
  }
  const builtinPrefix = `${projectId}:`;
  for (const k of Array.from(builtinSessions.keys())) {
    if (k === projectId || k.startsWith(builtinPrefix)) builtinSessions.delete(k);
  }
  for (const k of Array.from(cliSessions.keys())) {
    if (
      k === `claude-cli:${projectId}` ||
      k === `codex-cli:${projectId}` ||
      k === `antigravity-cli:${projectId}` ||
      k.startsWith(`claude-cli:${projectId}:`) ||
      k.startsWith(`codex-cli:${projectId}:`) ||
      k.startsWith(`antigravity-cli:${projectId}:`)
    ) {
      cliSessions.delete(k);
    }
  }
}

export function forgetStudioAgentSeenScreenshot(projectId: string, assetRelPath: string): void {
  if (!projectId || !assetRelPath) return;
  for (const session of cliSessions.values()) {
    if (session.projectId === projectId) {
      session.seenScreenshots?.delete(assetRelPath);
    }
  }
}

const MAX_STORED_SESSION_IMAGE_BYTES = 4 * 1024 * 1024;

export function pruneExcessSessionImages(messages: AgentMessage[]): AgentMessage[] {
  let totalImageChars = 0;
  for (const msg of messages) {
    if (msg.role === 'user' && msg.images) {
      for (const img of msg.images) totalImageChars += img.data.length;
    } else if (msg.role === 'tool') {
      for (const r of msg.results) {
        if (r.image?.data) totalImageChars += r.image.data.length;
        for (const extra of r.extraImages ?? []) totalImageChars += extra.data.length;
      }
    }
  }
  if (totalImageChars <= MAX_STORED_SESSION_IMAGE_BYTES) return messages;
  // Drop oldest tool-result screenshots first, keeping the most recent 2 intact for visual continuity.
  const toolImageIndices: Array<{ msgIdx: number; resIdx: number }> = [];
  messages.forEach((msg, msgIdx) => {
    if (msg.role !== 'tool') return;
    msg.results.forEach((r, resIdx) => {
      if (r.image?.data || (r.extraImages && r.extraImages.length > 0)) {
        toolImageIndices.push({ msgIdx, resIdx });
      }
    });
  });
  const dropSet = new Set(
    toolImageIndices.slice(0, Math.max(0, toolImageIndices.length - 2)).map((p) => `${p.msgIdx}:${p.resIdx}`),
  );
  if (dropSet.size === 0) return messages;
  return messages.map((msg, msgIdx) => {
    if (msg.role !== 'tool') return msg;
    let changed = false;
    const nextResults = msg.results.map((r, resIdx) => {
      if (!dropSet.has(`${msgIdx}:${resIdx}`)) return r;
      changed = true;
      const { image: _dropped, extraImages: _droppedExtra, ...rest } = r;
      return rest;
    });
    return changed ? { ...msg, results: nextResults } : msg;
  });
}

function saveBuiltinSession(session: BuiltinAgentSession): void {
  const now = Date.now();
  for (const [k, existing] of builtinSessions) {
    if (now - existing.updatedAt > EXTENDED_SESSION_TTL_MS) {
      builtinSessions.delete(k);
    }
  }
  const bounded: BuiltinAgentSession = {
    ...session,
    messages: pruneExcessSessionImages(session.messages),
  };
  if (builtinSessions.has(bounded.sessionKey)) {
    builtinSessions.delete(bounded.sessionKey);
  }
  builtinSessions.set(bounded.sessionKey, bounded);
  while (builtinSessions.size > MAX_BUILTIN_SESSIONS) {
    const oldest = builtinSessions.keys().next().value;
    if (oldest === undefined) break;
    builtinSessions.delete(oldest);
  }
}

function saveCliSession(session: CliAgentSession): void {
  const now = Date.now();
  for (const [k, existing] of cliSessions) {
    if (now - existing.updatedAt > EXTENDED_SESSION_TTL_MS) {
      cliSessions.delete(k);
    }
  }
  if (cliSessions.has(session.sessionKey)) {
    cliSessions.delete(session.sessionKey);
  }
  cliSessions.set(session.sessionKey, session);
  while (cliSessions.size > MAX_BUILTIN_SESSIONS * 2) {
    const oldest = cliSessions.keys().next().value;
    if (oldest === undefined) break;
    cliSessions.delete(oldest);
  }
}

// Vision models tokenize a 1280×720–1440px JPEG into ~1,000–1,600 tokens (~3k–4.5k char equivalent),
// NOT its raw ~120k–250k base64 string length. Counting raw base64 bytes falsely triggers compaction
// after 1–2 screenshots and destroys KV-cache prefixes on every subsequent tool round.
export const IMAGE_ESTIMATED_CHARS = 4_000;

export function estimateAgentMessagesChars(messages: AgentMessage[]): number {
  let total = 0;
  for (const msg of messages) {
    if (msg.role === 'user') {
      total += msg.text.length;
      for (const img of msg.images ?? []) total += Math.min(img.data.length, IMAGE_ESTIMATED_CHARS);
    } else if (msg.role === 'assistant') {
      total += msg.text.length + (msg.thinking?.length ?? 0);
      for (const tc of msg.toolCalls) total += tc.name.length + JSON.stringify(tc.args ?? {}).length;
    } else if (msg.role === 'tool') {
      for (const r of msg.results) {
        total += r.name.length + JSON.stringify(r.output).length;
        if (r.image) total += Math.min(r.image.data.length, IMAGE_ESTIMATED_CHARS);
        for (const extra of r.extraImages ?? []) {
          total += Math.min(extra.data.length, IMAGE_ESTIMATED_CHARS);
        }
      }
    }
  }
  return total;
}

/**
 * Watermark-triggered context compaction:
 * - Below `triggerChars`, returns the original array untouched (0% prefix invalidation).
 * - Above `triggerChars`, performs a single-pass compaction of older bulky tool payloads
 *   (`read_slide` HTML, `get_layout_template` HTML, `view_slide_screenshot` Base64 images)
 *   while preserving message[0] (static brief) and the latest `keepRecentMessages` turns intact.
 */
export function compactAgentMessagesIfNeeded(
  messages: AgentMessage[],
  opts?: { triggerChars?: number; keepRecentMessages?: number; force?: boolean },
): { messages: AgentMessage[]; compactedCount: number } {
  const triggerChars = opts?.triggerChars ?? DEFAULT_COMPACT_TRIGGER_CHARS;
  const keepRecent = Math.max(2, opts?.keepRecentMessages ?? DEFAULT_COMPACT_KEEP_RECENT);
  if (messages.length <= keepRecent + 1) {
    return { messages, compactedCount: 0 };
  }
  if (!opts?.force && estimateAgentMessagesChars(messages) < triggerChars) {
    return { messages, compactedCount: 0 };
  }

  const cutoff = messages.length - keepRecent;
  let compactedCount = 0;

  const compactToolCallArgs = (
    name: string,
    args: Record<string, unknown>,
  ): { args: Record<string, unknown>; changed: boolean } => {
    const nextArgs: Record<string, unknown> = { ...args };
    let changed = false;
    if (
      (name === 'write_slide' || name === 'save_template_layout') &&
      typeof nextArgs.sectionHtml === 'string' &&
      nextArgs.sectionHtml.length > 1500
    ) {
      nextArgs.sectionHtml = `[历史已折叠：已写入 <section> HTML ${nextArgs.sectionHtml.length} 字符]`;
      changed = true;
    }
    if (name === 'save_template_spec') {
      if (typeof nextArgs.styleMd === 'string' && nextArgs.styleMd.length > 1500) {
        nextArgs.styleMd = `[历史已折叠：已保存 styleMd ${nextArgs.styleMd.length} 字符]`;
        changed = true;
      }
      if (typeof nextArgs.shellHtml === 'string' && nextArgs.shellHtml.length > 1500) {
        nextArgs.shellHtml = `[历史已折叠：已保存 shellHtml ${nextArgs.shellHtml.length} 字符]`;
        changed = true;
      }
    }
    if (name === 'write_outline' && Array.isArray(nextArgs.slides)) {
      const serialized = JSON.stringify(nextArgs.slides);
      if (serialized.length > 2500) {
        nextArgs.slides = `[历史已折叠：已写入 ${nextArgs.slides.length} 页结构化大纲（${serialized.length} 字符）]`;
        changed = true;
      }
    }
    if ((name === 'edit_chart' || name === 'edit_showcase_block') && Array.isArray(nextArgs.operations)) {
      changed = true;
      nextArgs.operations = `[已执行 ${nextArgs.operations.length} 项组件修改，请重新 read_slide 获取当前版本]`;
    }
    if (name === 'edit_slide' && Array.isArray(nextArgs.edits)) {
      const serialized = JSON.stringify(nextArgs.edits);
      if (serialized.length > 2000) {
        nextArgs.edits = `[历史已折叠：已应用 ${nextArgs.edits.length} 处局部编辑（${serialized.length} 字符）]`;
        changed = true;
      }
    }
    return { args: changed ? nextArgs : args, changed };
  };

  const next: AgentMessage[] = messages.map((msg, idx) => {
    if (idx === 0 || idx >= cutoff) {
      return msg;
    }

    // Also fold bulky historical assistant tool-call arguments (write_slide / write_outline / save_template_spec)
    // while mirroring into `geminiParts` and preserving every `thoughtSignature` intact!
    if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
      let assistantChanged = false;
      const compactedById = new Map<string, Record<string, unknown>>();
      const nextToolCalls = msg.toolCalls.map((tc) => {
        const res = compactToolCallArgs(tc.name, tc.args);
        if (!res.changed) return tc;
        assistantChanged = true;
        compactedCount += 1;
        compactedById.set(tc.id, res.args);
        return { ...tc, args: res.args };
      });
      if (!assistantChanged) return msg;
      let nextGeminiParts = msg.geminiParts;
      if (Array.isArray(msg.geminiParts)) {
        let tcCursor = 0;
        nextGeminiParts = msg.geminiParts.map((part) => {
          const fc = part?.functionCall as { id?: string; name?: string; args?: Record<string, unknown> } | undefined;
          if (!fc || typeof fc !== 'object') return part;
          const matchedTc = (fc.id && msg.toolCalls!.find((t) => t.id === fc.id)) || msg.toolCalls![tcCursor++];
          const replacement = matchedTc ? compactedById.get(matchedTc.id) : undefined;
          if (!replacement) return part;
          return { ...part, functionCall: { ...fc, args: replacement } };
        });
      }
      return {
        ...msg,
        toolCalls: nextToolCalls,
        ...(nextGeminiParts ? { geminiParts: nextGeminiParts } : {}),
      };
    }

    if (msg.role !== 'tool') {
      return msg;
    }

    let changed = false;
    const compactedResults: AgentToolResultItem[] = msg.results.map((r) => {
      let nextOutput = r.output;
      let nextImage = r.image;
      let nextExtraImages = r.extraImages;

      if (nextImage || (nextExtraImages && nextExtraImages.length > 0)) {
        nextImage = undefined;
        nextExtraImages = undefined;
        nextOutput = {
          ...nextOutput,
          screenshotCompacted: true,
          note:
            r.name === 'inspect_design_source'
              ? '历史设计源页图已折叠以控制上下文长度，如需再次核验请重新调用 inspect_design_source'
              : r.name === 'inspect_uploaded_media'
                ? '历史上传素材原图已折叠（结构化界面摘要保留在上下文中），如需再次看图请传 includeRawImages: true 重新调用 inspect_uploaded_media'
                : '历史截图已折叠以控制上下文长度，如需再次核验请重新调用 view_slide_screenshot',
        };
        changed = true;
      }

      if (r.name === 'inspect_design_source') {
        const nextRec: Record<string, unknown> = { ...nextOutput };
        let srcChanged = false;
        if (typeof nextRec.headCss === 'string' && nextRec.headCss.length > 1200) {
          nextRec.headCss = `[历史已折叠：源文档 headCss ${nextRec.headCss.length} 字符，如需查看请重新调用 inspect_design_source]`;
          srcChanged = true;
        }
        if (typeof nextRec.sectionHtml === 'string' && nextRec.sectionHtml.length > 1200) {
          nextRec.sectionHtml = `[历史已折叠：源文档第 ${nextRec.pageNumber ?? '?'} 页 HTML ${nextRec.sectionHtml.length} 字符，如需查看请重新调用 inspect_design_source]`;
          srcChanged = true;
        }
        if (srcChanged) {
          nextOutput = nextRec;
          changed = true;
        }
      }

      if ((r.name === 'read_slide' || r.name === 'edit_chart') && nextOutput.composition) {
        nextOutput = { ...nextOutput, composition: '[历史组件版本已折叠，请重新 read_slide]' };
        changed = true;
      }
      if ((r.name === 'read_slide' || r.name === 'edit_showcase_block') && nextOutput.showcase) {
        nextOutput = { ...nextOutput, showcase: '[历史展示原语版本已折叠，请重新 read_slide]' };
        changed = true;
      }
      if (
        r.name === 'read_slide' &&
        typeof nextOutput.sectionHtml === 'string' &&
        nextOutput.sectionHtml.length > 800
      ) {
        const slideNumber = nextOutput.slideNumber ?? '?';
        nextOutput = {
          ...nextOutput,
          sectionHtml: `[历史已折叠：P${slideNumber} HTML ${nextOutput.sectionHtml.length} 字符，若需编辑请重新调用 read_slide]`,
          ...(nextOutput.cards ? { cards: '[历史已折叠]' } : {}),
        };
        changed = true;
      }

      if (
        r.name === 'get_layout_template' &&
        nextOutput.templates &&
        typeof nextOutput.templates === 'object' &&
        !Array.isArray(nextOutput.templates)
      ) {
        const rawTemplates = nextOutput.templates as Record<string, Record<string, unknown>>;
        let tplChanged = false;
        const nextTemplates: Record<string, Record<string, unknown>> = {};
        for (const [k, v] of Object.entries(rawTemplates)) {
          if (v && typeof v === 'object' && typeof v.sectionHtml === 'string' && v.sectionHtml.length > 1200) {
            nextTemplates[k] = {
              ...v,
              sectionHtml: `[历史已折叠：版式 ${k} HTML ${v.sectionHtml.length} 字符，如需复用请重新调用 get_layout_template]`,
            };
            tplChanged = true;
          } else {
            nextTemplates[k] = v;
          }
        }
        if (tplChanged) {
          nextOutput = { ...nextOutput, templates: nextTemplates };
          changed = true;
        }
      }

      if (
        r.name === 'read_style_spec' &&
        nextOutput.selectedStyle &&
        typeof nextOutput.selectedStyle === 'object' &&
        !Array.isArray(nextOutput.selectedStyle)
      ) {
        const sel = nextOutput.selectedStyle as Record<string, unknown>;
        if (typeof sel.styleRulesExcerpt === 'string' && sel.styleRulesExcerpt.length > 2000) {
          nextOutput = {
            ...nextOutput,
            selectedStyle: {
              ...sel,
              styleRulesExcerpt: `[历史已折叠：完整 style.md 规范 ${sel.styleRulesExcerpt.length} 字符，如需核对像素规范请传 includeFullStyleMd: true 重新调用 read_style_spec]`,
            },
          };
          changed = true;
        }
      }

      if (r.name === 'read_brief') {
        let briefChanged = false;
        const nextRec: Record<string, unknown> = { ...nextOutput };
        if (typeof nextRec.content === 'string' && nextRec.content.length > 2000) {
          nextRec.content = `[历史已折叠：read_brief 片段 ${nextRec.content.length} 字符，如需查阅请重新调用 read_brief]`;
          briefChanged = true;
        }
        if (Array.isArray(nextRec.files)) {
          const mappedFiles = (nextRec.files as Record<string, unknown>[]).map((f) => {
            if (f && typeof f === 'object' && typeof f.fullText === 'string' && f.fullText.length > 2000) {
              briefChanged = true;
              return { ...f, fullText: `[历史已折叠：文档正文 ${f.fullText.length} 字符，如需查阅请重新调用 read_brief]` };
            }
            return f;
          });
          if (briefChanged) nextRec.files = mappedFiles;
        }
        if (briefChanged) {
          nextOutput = nextRec;
          changed = true;
        }
      }

      if (r.name === 'read_template_spec') {
        const nextRec: Record<string, unknown> = { ...nextOutput };
        let specChanged = false;
        if (typeof nextRec.styleMd === 'string' && nextRec.styleMd.length > 2000) {
          nextRec.styleMd = `[历史已折叠：模板 styleMd ${nextRec.styleMd.length} 字符，如需查阅请重新调用 read_template_spec]`;
          specChanged = true;
        }
        if (typeof nextRec.shellHtml === 'string' && nextRec.shellHtml.length > 2000) {
          nextRec.shellHtml = `[历史已折叠：模板 shellHtml ${nextRec.shellHtml.length} 字符，如需查阅请重新调用 read_template_spec]`;
          specChanged = true;
        }
        if (nextRec.draft && typeof nextRec.draft === 'object' && !Array.isArray(nextRec.draft)) {
          const nextDraft: Record<string, unknown> = { ...(nextRec.draft as Record<string, unknown>) };
          let draftChanged = false;
          if (typeof nextDraft.styleMd === 'string' && nextDraft.styleMd.length > 2000) {
            nextDraft.styleMd = `[历史已折叠：模板 styleMd ${nextDraft.styleMd.length} 字符，如需查阅请重新调用 read_template_spec]`;
            draftChanged = true;
          }
          if (typeof nextDraft.shellHtml === 'string' && nextDraft.shellHtml.length > 2000) {
            nextDraft.shellHtml = `[历史已折叠：模板 shellHtml ${nextDraft.shellHtml.length} 字符，如需查阅请重新调用 read_template_spec]`;
            draftChanged = true;
          }
          if (draftChanged) {
            nextRec.draft = nextDraft;
            specChanged = true;
          }
        }
        if (specChanged) {
          nextOutput = nextRec;
          changed = true;
        }
      }

      if (
        (r.name === 'read_wiki_page' || r.name === 'read_raw_source' || r.name === 'search_wiki') &&
        typeof nextOutput.content === 'string' &&
        nextOutput.content.length > 2000
      ) {
        nextOutput = {
          ...nextOutput,
          content: `[历史已折叠：知识库内容 ${nextOutput.content.length} 字符，如需查阅请重新调用 ${r.name}]`,
        };
        changed = true;
      }

      if (
        r.name === 'check_deck_layout' &&
        Array.isArray(nextOutput.problems) &&
        nextOutput.problems.length > 6
      ) {
        nextOutput = {
          ...nextOutput,
          problems: `[历史已折叠：旧一轮 check_deck_layout ${nextOutput.problems.length} 处问题明细，请以最新一轮质检为准]`,
        };
        changed = true;
      }

      if (!changed) return r;
      compactedCount += 1;
      return {
        callId: r.callId,
        name: r.name,
        output: nextOutput,
        ...(nextImage ? { image: nextImage } : {}),
        ...(nextExtraImages && nextExtraImages.length > 0 ? { extraImages: nextExtraImages } : {}),
      };
    });

    return changed ? { role: 'tool', results: compactedResults } : msg;
  });

  return compactedCount > 0 ? { messages: next, compactedCount } : { messages, compactedCount: 0 };
}

export function estimateToolImageWireChars(messages: AgentMessage[]): number {
  let total = 0;
  for (const msg of messages) {
    if (msg.role !== 'tool') continue;
    for (const r of msg.results) {
      if (
        r.name === 'view_slide_screenshot' ||
        r.name === 'inspect_design_source' ||
        r.name === 'inspect_uploaded_media'
      ) {
        if (r.image) total += r.image.data.length;
        for (const extra of r.extraImages ?? []) total += extra.data.length;
      }
    }
  }
  return total;
}

// Keep Turn 1 -> Turn 2 implicit KV-cache intact while image wire size & context remain light.
// Only when raw base64 wire payload exceeds `wireBudgetChars` (default ~1.5 MB) or context reaches
// the soft watermark do we fold older template images, retaining at most one current canvas preview
// within `TEMPLATE_FOLLOWUP_MAX_PREVIEW_CHARS` (256 KB).
function templateFollowupHistory(
  messages: AgentMessage[],
  project: StudioProject,
  activeSlideIndex?: number,
  opts?: { softCompactChars?: number; wireBudgetChars?: number; force?: boolean },
): { messages: AgentMessage[]; pruned: boolean } {
  const softCompactChars = opts?.softCompactChars ?? DEFAULT_COMPACT_TRIGGER_CHARS;
  const wireBudgetChars = opts?.wireBudgetChars ?? TEMPLATE_FOLLOWUP_IMAGE_WIRE_BUDGET_CHARS;
  const wireChars = estimateToolImageWireChars(messages);
  const estChars = estimateAgentMessagesChars(messages);
  if (!opts?.force && wireChars <= wireBudgetChars && estChars < softCompactChars) {
    return { messages, pruned: false };
  }

  const active = activeSlideIndex === undefined ? undefined : project.slides[activeSlideIndex];
  let foundCurrentPreview = false;
  let pruned = false;
  const history = messages.slice();
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role !== 'tool') continue;
    let results = msg.results;
    for (let j = results.length - 1; j >= 0; j--) {
      const result = results[j];
      if (
        !result.image ||
        (result.name !== 'view_slide_screenshot' &&
          result.name !== 'inspect_design_source' &&
          result.name !== 'inspect_uploaded_media')
      ) {
        continue;
      }
      if (
        !foundCurrentPreview &&
        active &&
        result.name === 'view_slide_screenshot' &&
        result.output.slideId === active.id &&
        result.output.deckVersion === project.deckVersion
      ) {
        foundCurrentPreview = true;
        if (result.image.data.length <= TEMPLATE_FOLLOWUP_MAX_PREVIEW_CHARS) continue;
      }
      if (results === msg.results) results = results.slice();
      results[j] = {
        callId: result.callId,
        name: result.name,
        output: {
          ...result.output,
          screenshotCompacted: true,
          note: `上一轮的页图已收起，需要查看时请重新调用 ${result.name}。`,
        },
      };
      pruned = true;
    }
    if (results !== msg.results) history[i] = { ...msg, results };
  }
  return { messages: pruned ? history : messages, pruned };
}

function buildFollowupUserTurnText(params: StudioAgentRunParams, prev: SessionStateSnapshot): string {
  const project = params.host.project;
  const preferredStyle = params.preferredStyleId ?? project.outline?.styleId ?? 'cobalt-white';
  const sections: string[] = [];

  if (
    params.mode !== prev.lastMode ||
    project.phase !== prev.lastPhase ||
    (params.activeStep ?? 'slides') !== (prev.lastActiveStep ?? 'slides') ||
    Boolean(params.incrementalSlideNumbers && params.incrementalSlideNumbers.length > 0)
  ) {
    sections.push(buildTurnModeDirective(params));
  }

  if (project.kind === 'template') {
    const draft = project.templateDraft;
    const activeDesc =
      typeof params.activeSlideIndex === 'number' && project.slides[params.activeSlideIndex]
        ? `（用户当前画布停留在 L${pad2(params.activeSlideIndex + 1)}《${project.slides[params.activeSlideIndex].title}》[\`${project.slides[params.activeSlideIndex].layoutId}\`]）`
        : '';
    sections.push(`## 本轮模板工作区增量状态
- 模板名称：${draft?.name || project.title}｜状态：${draft?.publishedAt ? `已发布 v${draft.publishedVersion ?? 1}${draft.dirtySincePublish ? '（有未发布改动）' : ''}` : '草稿'}｜已生成版式：${project.slides.length} 个${activeDesc}`);

    const nextSig = computeSlideSignature(project);
    if (nextSig !== prev.lastSlideSignature && project.slides.length > 0) {
      const layoutLines = project.slides
        .map(
          (s, i) =>
            `- L${pad2(i + 1)} [\`${s.templateMeta?.id || s.layoutId}\`] ${s.templateMeta?.name || s.title}｜${s.templateMeta?.usage || ''}`,
        )
        .join('\n');
      sections.push(`## 最新模板版式列表（共 ${project.slides.length} 个，自上一轮后有变更）
${layoutLines}`);
    }
  } else if (params.scriptOnlyMode) {
    const activeDesc =
      typeof params.activeSlideIndex === 'number' && project.slides[params.activeSlideIndex]
        ? `（当前选中 P${pad2(params.activeSlideIndex + 1)}《${project.slides[params.activeSlideIndex].title}》）`
        : '';
    const scriptedCount = project.slides.filter(
      (s) => !s.skip && Boolean(s.cards?.verbatim?.script?.trim()),
    ).length;
    sections.push(`## 本轮外部文稿讲稿工作区增量状态
- 幻灯片总数：${project.slides.length} 页（已有口播稿 ${scriptedCount} 页）${activeDesc}`);
  } else {
    const activeDesc =
      typeof params.activeSlideIndex === 'number' && project.slides[params.activeSlideIndex]
        ? params.activeStep === 'script'
          ? `（用户当前停留在讲稿视图 P${pad2(params.activeSlideIndex + 1)}《${project.slides[params.activeSlideIndex].title}》）`
          : `（用户当前画布停留在 P${pad2(params.activeSlideIndex + 1)}《${project.slides[params.activeSlideIndex].title}》）`
        : '';
    sections.push(`## 本轮工作区增量状态
- 当前阶段：\`${project.phase}\`｜视觉风格：\`${preferredStyle}\`｜已生成幻灯片：${project.slides.length} 页${activeDesc}`);

    const nextSig = computeSlideSignature(project);
    if (nextSig !== prev.lastSlideSignature && project.outline && project.outline.slides.length > 0) {
      if (project.slides.length === 0) {
        sections.push(`## 最新大纲（共 ${project.outline.slides.length} 页，用户在上一轮后已更新）
\`\`\`json
${JSON.stringify(project.outline, null, 2)}
\`\`\``);
      } else {
        const slideLines = project.slides
          .map(
            (s, i) =>
              `- P${pad2(i + 1)}${s.skip ? ' [已跳过]' : ''} [\`${s.layoutId}\`] ${s.chapter}｜${s.title}${
                s.conclusion ? ` — ${s.conclusion}` : ''
              }`,
          )
          .join('\n');
        sections.push(`## 最新幻灯片目录（共 ${project.slides.length} 页，自上一轮后有变更）
${slideLines}`);
      }
    }
    const pendingOutline = project.slides.length > 0 ? getPendingOutlineSlides(project) : [];
    if (pendingOutline.length > 0 && project.outline) {
      const pendingLines = pendingOutline
        .map(
          ({ slideNumber, spec }) =>
            `- P${pad2(slideNumber)} [\`${spec.layoutId}\`] ${spec.chapter}｜${spec.title}${
              spec.conclusion ? ` — ${spec.conclusion}` : ''
            }`,
        )
        .join('\n');
      sections.push(`## 待生成的新增大纲页（共 ${pendingOutline.length} 页，已写入大纲但尚未生成画面，大纲全篇共 ${project.outline.slides.length} 页）
${pendingLines}
- 说明：若用户继续调整大纲请调用 \`patch_outline\`；若用户明确确认开始生成这些新增页，请仅传入这些页码调用 \`generate_slides_batch({ slideNumbers: ${JSON.stringify(pendingOutline.map((p) => p.slideNumber))} })\`，严禁覆盖已有页面。`);
    }
    const dynamicAssetLibraryBlock = formatDynamicAssetLibraryContextBlock(params);
    if (dynamicAssetLibraryBlock) {
      sections.push(dynamicAssetLibraryBlock);
    }
  }

  if (project.slides.some(s => s.composition) && project.kind !== 'template' && params.chatChannel !== 'script') {
    sections.push('受管组件页先 read_slide。仅通过 edit_chart 修改组件，使用最新的 slideId、revision、key 和 blockId。共享数值未获用户明确同步许可时先询问。禁止用 HTML 重写绕开限制。');
  }
  if (project.slides.some(s => s.showcase) && project.kind !== 'template' && params.chatChannel !== 'script') {
    sections.push('受管展示原语页（window-frame / ui-callout / step-rail / bento-showcase）先 read_slide。仅通过 edit_showcase_block 修改窗口外壳、序号标注框、步骤轨或 Bento 卡片，使用最新的 slideId、revision、key 和 blockId，禁止用 edit_slide 直接篡改组件内部 HTML。');
  }
  if (params.refTarget) {
    sections.push(formatRefTargetContextBlock(project, params.refTarget, params.activeStep));
  } else if (params.mode === 'chat' && project.slides.length > 0) {
    const scopeNotice = buildTurnScopeAnchorBlock(project, params);
    if (scopeNotice) sections.push(scopeNotice);
  }

  sections.push(`## 用户本轮指令\n${params.userPrompt.trim()}`);
  return sections.join('\n\n');
}

const builtinAgentDriver: StudioAgentDriver = {
  id: 'builtin',
  async run(params: StudioAgentRunParams): Promise<StudioChatMessage> {
    const recorder = new TurnRecorder('builtin', params.onTurnUpdate);
    setupInterjectionRecorder(params, recorder);
    const drainPendingInterjections = createDrainInterjections(params);
    const tracker = createInitialTracker(params.host.project, params);

    const runTurn = params.turnRunner ?? runAgentTurn;
    const project = params.host.project;
    const systemPrompt = buildAgentSystemPrompt(params);
    const ctxParts = buildInitialUserContextParts(params);
    const staticPrefixHash = sha256Text(ctxParts.staticPrefix);
    const resolvedSessionId = resolveAgentSessionId(params);
    const sessionKey = builtinSessionKey(params);
    const cacheKey =
      resolvedSessionId === 'default' &&
      !project.activeSessionId &&
      params.chatChannel !== 'script' &&
      !params.scriptOnlyMode
        ? `aside-studio:${project.id}`
        : `aside-studio:${project.id}:${resolvedSessionId}`;
    const resolvedChannelAgent = resolveEffectiveAgentForRun(params);
    const isExplicitBuiltinOverride =
      resolvedChannelAgent.isScriptOverride && resolvedChannelAgent.engine === 'builtin';
    const overrideProfileAuth =
      isExplicitBuiltinOverride && resolvedChannelAgent.builtinProfileId
        ? resolveLlmProfileAuth(resolvedChannelAgent.builtinProfileId)
        : null;
    const provider: LlmProvider = overrideProfileAuth
      ? overrideProfileAuth.profile.provider
      : activeLlmProvider();
    const model = isExplicitBuiltinOverride
      ? resolvedChannelAgent.builtinModel || overrideProfileAuth?.profile.model || activeCardModel()
      : activeCardModel();
    const baseUrl = overrideProfileAuth
      ? provider === 'openai'
        ? overrideProfileAuth.profile.baseUrl
        : ''
      : llmSettings().baseUrl;
    const thinkingEffort: LlmThinkingEffort = isExplicitBuiltinOverride
      ? resolvedChannelAgent.builtinThinkingEffort
      : (llmSettings().thinkingEffort ?? '');
    const apiKeyOverride = overrideProfileAuth ? overrideProfileAuth.key : undefined;
    const visionOverride = overrideProfileAuth ? overrideProfileAuth.profile.vision !== false : undefined;
    const sessionBaseUrl = provider === 'gemini' ? '' : (baseUrl || '').trim().replace(/\/+$/, '');
    const sessionTtlMs = resolveBuiltinSessionTtlMs(provider, baseUrl, model);
    const resolvedBudgets = resolveBuiltinContextBudgets(provider, baseUrl, model);
    const hasCustomCompactTrigger = typeof params.compactTriggerChars === 'number';
    const softCompactChars = params.compactTriggerChars ?? resolvedBudgets.softCompactChars;
    const hardResetChars = hasCustomCompactTrigger
      ? Math.round(params.compactTriggerChars! * 1.5)
      : resolvedBudgets.hardResetChars;
    const softCompactTokens = resolvedBudgets.softCompactTokens;
    const hardResetTokens = resolvedBudgets.hardResetTokens;

    const prevSession = !params.disableSessionReuse ? builtinSessions.get(sessionKey) : undefined;
    const canResumeSession =
      Boolean(prevSession) &&
      Date.now() - prevSession!.updatedAt <= sessionTtlMs &&
      prevSession!.provider === provider &&
      prevSession!.baseUrl === sessionBaseUrl &&
      prevSession!.model === model &&
      (prevSession!.thinkingEffort ?? '') === thinkingEffort &&
      prevSession!.systemPrompt === systemPrompt &&
      prevSession!.staticPrefixHash === staticPrefixHash &&
      prevSession!.messages.length >= 2 &&
      prevSession!.messages[prevSession!.messages.length - 1]?.role === 'assistant';

    const userImages = params.userImages && params.userImages.length > 0 ? params.userImages : undefined;
    const buildFreshMessages = (): AgentMessage[] => {
      const initialUserText = [ctxParts.staticPrefix, ctxParts.dynamicSuffix].filter(Boolean).join('\n\n');
      return [
        {
          role: 'user',
          text: initialUserText,
          ...(ctxParts.staticPrefix ? { staticPrefix: ctxParts.staticPrefix } : {}),
          ...(ctxParts.dynamicSuffix ? { dynamicSuffix: ctxParts.dynamicSuffix } : {}),
          ...(userImages ? { images: userImages } : {}),
        },
      ];
    };

    let messages: AgentMessage[];
    let lastRoundInputTokens = 0;
    if (canResumeSession && prevSession) {
      let resumedHistory = prevSession.messages;
      const prevTokens = prevSession.lastInputTokens ?? 0;
      const prevOverHardTokens = !hasCustomCompactTrigger && prevTokens >= hardResetTokens;
      const prevOverSoftTokens = !hasCustomCompactTrigger && prevTokens >= softCompactTokens;
      let shouldCleanReset = false;

      if (project.kind === 'template') {
        const prunedTpl = templateFollowupHistory(resumedHistory, project, params.activeSlideIndex, {
          softCompactChars,
          wireBudgetChars: params.templateFollowupImageWireBudgetChars,
          force: prevOverSoftTokens,
        });
        resumedHistory = prunedTpl.messages;
      }

      const resumedChars = estimateAgentMessagesChars(resumedHistory);
      if (resumedChars >= softCompactChars || prevOverSoftTokens || prevOverHardTokens) {
        const folded = compactAgentMessagesIfNeeded(resumedHistory, {
          triggerChars: softCompactChars,
          force: prevOverSoftTokens || prevOverHardTokens,
        });
        resumedHistory = folded.messages;
        const afterFoldChars = estimateAgentMessagesChars(resumedHistory);
        // Level-2 Hard Reset at turn boundary: if history still exceeds the hard ceiling (or real tokens
        // exceeded hardResetTokens with nothing left to fold), cleanly rebuild from workspace state instead
        // of crossing the 200k pricing cliff / model limit.
        if (afterFoldChars >= hardResetChars || (prevOverHardTokens && folded.compactedCount === 0)) {
          shouldCleanReset = true;
        }
      }

      if (shouldCleanReset) {
        messages = buildFreshMessages();
        lastRoundInputTokens = 0;
      } else {
        messages = [
          ...resumedHistory,
          {
            role: 'user',
            text: buildFollowupUserTurnText(params, prevSession),
            ...(userImages ? { images: userImages } : {}),
          },
        ];
        // If we just folded/pruned history at the boundary, wait for the next API response's fresh token count.
        lastRoundInputTokens = resumedHistory === prevSession.messages ? prevTokens : 0;
      }
    } else {
      messages = buildFreshMessages();
    }

    let checkNudges = 0;
    let repairNudges = 0;
    let maxIterations = MAX_AGENT_ITERATIONS;
    let lastCompactedIter = -COMPACT_COOLDOWN_ITERS;
    let lastCompactedChars = 0;
    let lastCompactedTokens = 0;
    let completedNormally = false;

    try {
      for (let iter = 0; iter < maxIterations; iter++) {
        if (params.signal.aborted) break;
        recorder.setRound(iter);

        // Hysteresis compaction guard: after compacting once, avoid thrashing KV cache on every
        // subsequent round unless context grew substantially or hit the emergency ceiling.
        const currentChars = estimateAgentMessagesChars(messages);
        const charOverSoft = currentChars >= softCompactChars;
        const tokenOverSoft = !hasCustomCompactTrigger && lastRoundInputTokens >= softCompactTokens;
        const cooledDown =
          iter - lastCompactedIter >= COMPACT_COOLDOWN_ITERS &&
          (currentChars - lastCompactedChars >= COMPACT_MIN_DELTA_CHARS ||
            lastRoundInputTokens - lastCompactedTokens >= COMPACT_MIN_DELTA_TOKENS);
        const emergencyCeiling =
          currentChars >= Math.max(Math.round(softCompactChars * 1.35), lastCompactedChars + COMPACT_MIN_DELTA_CHARS) ||
          (!hasCustomCompactTrigger &&
            lastRoundInputTokens >= Math.max(hardResetTokens, lastCompactedTokens + COMPACT_MIN_DELTA_TOKENS));
        if ((charOverSoft || tokenOverSoft) && (lastCompactedChars === 0 || cooledDown || emergencyCeiling)) {
          const compacted = compactAgentMessagesIfNeeded(messages, {
            triggerChars: softCompactChars,
            force: tokenOverSoft && !charOverSoft,
          });
          if (compacted.compactedCount > 0) {
            messages = compacted.messages;
            lastCompactedIter = iter;
            lastCompactedChars = estimateAgentMessagesChars(messages);
            lastCompactedTokens = lastRoundInputTokens;
          }
        }

        const scriptOnlyRun = isScriptOnlyAgentRun(project, params.chatChannel, params.scriptOnlyMode);
        params.host.setProgress({
          stage: scriptOnlyRun
            ? 'scripts'
            : tracker.builtFullDeck
              ? 'checking'
              : params.host.project.slides.length > 0
                ? 'slides'
                : 'outline',
          label: iter === 0 ? tr('Agent 正在分析与规划…') : tr('Agent 正在执行第 {0} 步推理…', iter + 1),
          done: 0,
          total: 0,
        });

        const activeTools = getActiveStudioAgentTools(project, params.chatChannel, params.scriptOnlyMode);
        const turn = await runTurn(systemPrompt, messages, activeTools, {
          cacheKey,
          ...(isExplicitBuiltinOverride
            ? {
                provider,
                model,
                ...(provider === 'openai' && sessionBaseUrl ? { baseUrl: sessionBaseUrl } : {}),
                ...(apiKeyOverride !== undefined ? { apiKey: apiKeyOverride } : {}),
                ...(visionOverride !== undefined ? { vision: visionOverride } : {}),
                thinkingEffort,
              }
            : {}),
          ...(params.webSearch ? { webSearch: true } : {}),
          signal: params.signal,
          onThinkingDelta: (d) => recorder.appendThinking(d),
          onTextDelta: (d) => recorder.appendText(d),
        });

        recorder.addUsage(turn.usage);
        if (turn.usage && typeof turn.usage.inputTokens === 'number' && turn.usage.inputTokens > 0) {
          lastRoundInputTokens = turn.usage.inputTokens;
        }
        recorder.endModelStream({ thinking: turn.thinking, text: turn.text });

        messages.push({
          role: 'assistant',
          text: turn.text,
          thinking: turn.thinking,
          hadReasoningField: turn.hadReasoningField,
          toolCalls: turn.toolCalls,
          geminiParts: turn.geminiParts,
        });

        if (turn.toolCalls.length === 0) {
          // Superseded final turn guard: if new interjections arrived while the model was streaming,
          // keep the streamed assistant text step in TurnRecorder, deliver the interjections, and continue!
          const supersededBy = drainPendingInterjections();
          if (supersededBy.length > 0) {
            for (const item of supersededBy) tracker.extraUserPrompts.push(item.text);
            recorder.markInterjectionsDelivered(supersededBy);
            maxIterations = Math.min(MAX_AGENT_ITERATIONS * 2, maxIterations + 2);
            messages.push({
              role: 'user',
              text: formatInterjectionPrompt(supersededBy),
            });
            continue;
          }

          // Enforce /solution-ppt quality gate when a deck was built or mutated without final layout verification!
          // Always nudge re-check before repair so post-repair edits aren't judged by stale issues.
          const needsBuildQaGate = tracker.builtFullDeck || tracker.builtIncrementalSlides || params.mode === 'build-deck';
          const qaScopeNums = resolveTrackerIncrementalProjectNumbers(project, params, tracker);
          const checkToolCallHint =
            qaScopeNums.length > 0 ? `check_deck_layout({ slideNumbers: ${JSON.stringify(qaScopeNums)} })` : 'check_deck_layout';
          if (needsBuildQaGate && tracker.dirtySinceLastCheck && checkNudges < 3) {
            checkNudges += 1;
            messages.push({
              role: 'user',
              text: `【系统质检提醒】你刚刚写入或修改了幻灯片，但尚未执行最新一轮 \`${checkToolCallHint}\`。请立即调用 \`${checkToolCallHint}\` 确认 1920×1080 版面无溢出、无孤字、无模板残留后再向用户收尾汇报。`,
            });
            continue;
          }
          if (
            needsBuildQaGate &&
            !tracker.dirtySinceLastCheck &&
            tracker.lastCheckOk === false &&
            tracker.lastCheckIssueCount > 0 &&
            repairNudges < 2
          ) {
            repairNudges += 1;
            messages.push({
              role: 'user',
              text: `【系统质检提醒】最新一轮 check_deck_layout 仍有 ${tracker.lastCheckIssueCount} 处版面问题未消除。请对问题页调用 read_slide + edit_slide 精简溢出文字或修正孤字，然后重新调用 \`${checkToolCallHint}\` 验证。`,
            });
            continue;
          }
          completedNormally = true;
          break;
        }

        const results: AgentToolResultItem[] = [];
        for (let ci = 0; ci < turn.toolCalls.length; ) {
          if (params.signal.aborted) break;
          if (tracker.askedUser) {
            // Synthesize paired skipped results for trailing parallel tool calls so message history
            // never has dangling tool_calls (which would trigger HTTP 400 on resume or interjection).
            const call = turn.toolCalls[ci];
            results.push({
              callId: call.id,
              name: call.name,
              output: { ok: false, skipped: true, reason: 'paused_for_ask_user' },
            });
            ci += 1;
            continue;
          }
          // Execute consecutive read-only tool calls in parallel (`Promise.all`) while keeping
          // mutating calls strictly serialized so multi-page inspection/reads run 2-4x faster!
          if (isReadOnlyStudioTool(turn.toolCalls[ci].name)) {
            const batch: AgentToolCall[] = [];
            while (ci < turn.toolCalls.length && isReadOnlyStudioTool(turn.toolCalls[ci].name)) {
              batch.push(turn.toolCalls[ci]);
              ci += 1;
            }
            if (batch.length === 1) {
              results.push(await executeStudioTool(batch[0], params, recorder, tracker));
            } else {
              const parallelItems = await Promise.all(
                batch.map((c) => executeStudioTool(c, params, recorder, tracker)),
              );
              results.push(...parallelItems);
            }
          } else {
            const call = turn.toolCalls[ci];
            results.push(await executeStudioTool(call, params, recorder, tracker));
            ci += 1;
          }
        }

        if (params.signal.aborted) break;
        messages.push({ role: 'tool', results });

        const interjectedAfterTools = drainPendingInterjections();
        if (interjectedAfterTools.length > 0) {
          for (const item of interjectedAfterTools) tracker.extraUserPrompts.push(item.text);
          tracker.askedUser = false;
          recorder.markInterjectionsDelivered(interjectedAfterTools);
          maxIterations = Math.min(MAX_AGENT_ITERATIONS * 2, maxIterations + 2);
          messages.push({
            role: 'user',
            text: formatInterjectionPrompt(interjectedAfterTools),
          });
        }

        if (tracker.askedUser) {
          // Close the turn cleanly with a lightweight assistant message so `saveBuiltinSession`
          // persists the full KV-cached session across the ask_user pause!
          const latestAsk = [...(recorder.msg.steps ?? [])]
            .reverse()
            .find((s): s is Extract<StudioAgentStep, { kind: 'ask' }> => s.kind === 'ask');
          const closingText = latestAsk
            ? `${latestAsk.question}${latestAsk.options?.length ? tr('（选项：{0}）', latestAsk.options.join(' / ')) : ''}`
            : tr('请确认上述问题后继续。');
          messages.push({
            role: 'assistant',
            text: closingText,
            toolCalls: [],
          });
          completedNormally = true;
          break;
        }
      }
      if (!completedNormally && !params.signal.aborted && !tracker.askedUser) {
        recorder.appendText(
          ('\n\n' + tr('> 已达到本轮最大执行步数上限（{0} 步），已完成的修改已自动保存到工作区。如需继续收尾，直接发送「继续」即可。', maxIterations)),
        );
        recorder.closeOpenText();
      }
    } catch (err) {
      builtinSessions.delete(sessionKey);
      if (params.signal.aborted || isAbortError(err)) {
        return recorder.finalize({
          kind: 'chat',
          fallbackText: tr('已按指示停止当前 Agent 执行。已完成的部分已保留在工作区中。'),
          aborted: true,
        });
      }
      recorder.flushNow();
      throw err;
    } finally {
      params.interjections?.bind(null);
    }

    if (params.signal.aborted) {
      builtinSessions.delete(sessionKey);
      return recorder.finalize({
        kind: 'chat',
        fallbackText: tr('已按指示停止当前 Agent 执行。已完成的部分已保留在工作区中。'),
        aborted: true,
      });
    }

    if (!params.disableSessionReuse && messages.length >= 2 && messages[messages.length - 1]?.role === 'assistant') {
      const compactedForSave = compactAgentMessagesIfNeeded(messages, {
        triggerChars: softCompactChars,
      });
      saveBuiltinSession({
        sessionKey,
        projectId: project.id,
        provider,
        baseUrl: sessionBaseUrl,
        model,
        thinkingEffort,
        systemPrompt,
        staticPrefixHash,
        lastMode: params.mode,
        lastPhase: project.phase,
        lastActiveStep: params.activeStep,
        lastSlideSignature: computeSlideSignature(project),
        messages: compactedForSave.messages,
        lastInputTokens: compactedForSave.compactedCount > 0 ? 0 : lastRoundInputTokens,
        updatedAt: Date.now(),
      });
    }

    return settleFinalMessage(params, recorder, tracker);
  },
};

// ── Engine B & C: Local CLI Engines (Codex CLI / Claude Code CLI) via Loopback MCP Bridge ──

export function buildCliSystemPrompt(
  params: StudioAgentRunParams,
  cliLabel: string,
  isAgyCli = false,
): string {
  const isScriptOnly = isScriptOnlyAgentRun(params.host.project, params.chatChannel, params.scriptOnlyMode);
  if (isScriptOnly) {
    const scriptToolList = [...SCRIPT_ONLY_TOOL_NAMES].map((n) => `\`${n}\``).join('、');
    return `${buildAgentSystemPrompt(params)}

## ${cliLabel} 执行环境说明（必须遵守）
- 你当前作为 Auro「讲稿助手」的 Agent 引擎运行，本机文件系统与 Shell 已被隔离，请**只通过 \`studio\` MCP 服务器提供的讲稿工具**（${scriptToolList}）完成读取、查看页面画面与口播稿修改。
- 严禁尝试修改幻灯片 HTML/大纲或访问本地文件系统、Shell 命令。
- 若 \`generate_deck_scripts\` 返回 \`partial: true\` 与 \`remainingSlideNumbers\`，这是系统为避免单次 MCP 超时做的自动安全分段；请**立刻在同一轮内连续调用下一批**直至全部页面讲稿生成完毕，切勿中途停下等待用户回复。
- 全程使用简明自然的中文向用户汇报与提问；不要尝试寻找本地代码或命令行工具。`;
  }
  const isTemplate = params.host.project.kind === 'template';
  const hasUploadedMedia = Boolean(
    (params.host.project.uploadedImages?.length ?? 0) > 0 || (params.host.project.uploadedVideos?.length ?? 0) > 0,
  );
  const mediaToolSegment = hasUploadedMedia ? '`inspect_uploaded_media`、' : '';
  const toolList = isTemplate
    ? `\`update_todos\`、\`list_design_sources\`、\`inspect_design_source\`、${mediaToolSegment}\`extract_deck_playbook\`、\`save_deck_playbook\`、\`read_template_spec\`、\`save_template_spec\`、\`save_template_layout\`、\`generate_template_layouts_batch\`、\`publish_template\`、\`inspect_deck_styles\`、\`update_theme_tokens\`、\`batch_edit_slides\`、\`read_slide\`、\`edit_slide\`、\`write_slide\`、\`manage_slides\`、\`check_deck_layout\`、\`view_slide_screenshot\`、\`generate_slot_images\`、\`ask_user\``
    : (params.host.project.slides.some(s => s.composition) ? '`edit_chart`、' : '') + (params.host.project.slides.some(s => s.showcase) ? '`edit_showcase_block`、' : '') + `\`update_todos\`、\`read_brief\`、\`read_wiki_page\`、\`read_raw_source\`、\`search_wiki\`、\`search_asset_library\`、\`inspect_library_assets\`、${mediaToolSegment}\`extract_deck_playbook\`、\`save_deck_playbook\`、\`read_style_spec\`、\`get_layout_template\`、\`get_deck_status\`、\`write_outline\`、\`patch_outline\`、\`generate_slides_batch\`、\`inspect_deck_styles\`、\`update_theme_tokens\`、\`batch_edit_slides\`、\`read_slide\`、\`edit_slide\`、\`write_slide\`、\`manage_slides\`、\`check_deck_layout\`、\`audit_deck_copy\`、\`view_slide_screenshot\`、\`generate_slot_images\`、\`generate_deck_scripts\`、\`ask_user\``;
  const isAgy = isAgyCli || /antigravity/i.test(cliLabel);
  const agyOutlineCompactRule = !isAgy
    ? ''
    : isTemplate
      ? '\n- **模板制作轻量载荷与参数规范（防上游 400 与参数丢失）**：首次抽样 `inspect_design_source` 严格控制在 **4～5 页**（封面、目录/章节、2 页典型正文、尾页），避免单轮塞入过多高清整页图；调用 `generate_template_layouts_batch` 时**优先传扁平 JSON 字符串参数 `layoutsJson`**，避免嵌套对象数组序列化异常；不要把 `update_todos` 与超大 `save_template_spec` / `generate_template_layouts_batch` 打包在同一次长思考调用里；若仅补齐个别版式，直接用 `save_template_layout`。'
      : '\n- **控制单次大纲写入体积与分批落盘（防上游 400）**：调用 `write_outline` 时，每页 `pointsMarkdown` 控制在 ≤120 字、`visualBrief` ≤60 字、`speakerIntent` ≤50 字；**单次 `write_outline` 最多写入 8 页**——若规划总页数超过 8 页（例如 9～20 页），必须先用 `write_outline` 写入前 8 页，再用 `patch_outline(op="insert")` 每次追加 6～8 页直至全部落盘，且单轮避免并发输出超过 6 次大体积 `edit_slide` / `write_slide` 调用，防止单次 `call_mcp_tool` 载荷叠加长思考触发上游 `INVALID_ARGUMENT (400)`。';
  return `${buildAgentSystemPrompt(params)}

## ${cliLabel} 执行环境说明（必须遵守）
- 你当前作为 Auro「PPT 创作坊」的 Agent 引擎运行，本机文件系统与 Shell 已被隔离，请**通过 \`studio\` MCP 服务器提供的工具**（如 ${toolList}）完成读取、制作、修改与版面质检${params.webSearch ? '；本轮同时已开放引擎自带联网搜索能力，可按需核查公开资料与最新事实' : ''}。
- 如生页工具返回 jobId，应用已接管后台执行。请立即结束本轮；收到后台结果后再修复失败页和质检。
- 若 \`generate_slides_batch\` 或 \`generate_template_layouts_batch\` 返回 \`partial: true\` 与 \`remainingSlideNumbers\` / \`remainingLayoutIds\`，这是系统为避免单次 MCP 超时做的自动安全分段；请**立刻在同一轮内连续调用下一批**直至全部页面/版式生成完毕，切勿中途停下等待用户回复。${agyOutlineCompactRule}
- 全程使用简明自然的中文向用户汇报与提问；不要尝试寻找本地代码或命令行工具。`;
}

export interface McpCliTurnArgs {
  systemPrompt: string;
  userPrompt: string;
  images?: Array<{ mimeType: string; data: string; name?: string; assetRelPath?: string }>;
  mcpUrl: string;
  toolNames: string[];
  workspaceKey: string;
  model?: string;
  effort?: string;
  resumeSessionId?: string;
  persistSession?: boolean;
  webSearch?: boolean;
  effortOverride?: AgyEffortLevel;
  registerActivityTouch: (touch: () => void) => void;
  signal: AbortSignal;
  recorder: TurnRecorder;
}

export interface McpCliTurnOutcome {
  sessionId?: string;
  deniedTools?: string[];
  stopReason?: string;
}

// Only match an explicit missing-tool report. A normal conversational answer needs no tool call.
function reportsMissingStudioMcp(text: string): boolean {
  return /\bstudio\b/i.test(text) && /\bmcp\b/i.test(text) &&
    /(?:未能?|没有|无法)(?:成功)?(?:挂载|加载|连接|接入)|工具(?:集)?(?:均)?不可用|(?:not |isn't |aren't )(?:mounted|available|connected|loaded)|no access to/i.test(text);
}

export function createMcpCliAgentDriver(spec: {
  id: Exclude<StudioAgentEngine, 'builtin'>;
  cliLabel: string;
  progressPrefix: string;
  sessionTtlMs: number;
  getModel: (params: StudioAgentRunParams) => string;
  getEffort?: (params: StudioAgentRunParams) => string;
  execTurn: (args: McpCliTurnArgs) => Promise<McpCliTurnOutcome>;
  openSession?: (
    args: Omit<McpCliTurnArgs, 'userPrompt' | 'images' | 'registerActivityTouch' | 'recorder'>,
  ) => Promise<AgyAcpSessionHandle>;
}): StudioAgentDriver {
  return {
    id: spec.id,
    async run(params: StudioAgentRunParams): Promise<StudioChatMessage> {
      const recorder = new TurnRecorder(spec.id, params.onTurnUpdate);
      setupInterjectionRecorder(params, recorder);
      const drainPendingInterjections = createDrainInterjections(params);
      const tracker = createInitialTracker(params.host.project, params);

      const scriptOnlyRun = isScriptOnlyAgentRun(params.host.project, params.chatChannel, params.scriptOnlyMode);
      const activeTools = getActiveStudioAgentTools(
        params.host.project,
        params.chatChannel,
        params.scriptOnlyMode,
      );
      let touchTurnActivity: (() => void) | null = null;
      let planner: AbortController | undefined;
      let yieldTimer: ReturnType<typeof setTimeout> | undefined;
      let submission: Promise<AgentToolResultItem> | undefined;
      let lastRoundBouncedJobAck = false;
      let persistentSession: AgyAcpSessionHandle | null = null;
      const isPersistentSessionAlive = (): boolean => Boolean(persistentSession?.isAlive());
      const closePersistentSession = async (closeRemoteSession?: boolean): Promise<void> => {
        const s = persistentSession;
        persistentSession = null;
        if (!s) return;
        await s.close(closeRemoteSession !== undefined ? { closeRemoteSession } : undefined).catch(() => {});
      };
      const jobs =
        spec.id === 'antigravity-cli' && params.host.project.kind !== 'template' && !scriptOnlyRun && !params.refTarget?.elementPath?.length
          ? new StudioSlideJobs(
            params,
            (call, workerParams) => executeStudioTool(call, workerParams, recorder, tracker),
            (targetSlideNumbers, opts) =>
              checkBatchGenerationGuard(params.host.project, params, tracker, targetSlideNumbers, opts),
            () => {
              // If the background slide worker finishes while the planner ACP turn is still lingering,
              // immediately yield the planner so we jump straight to QA without waiting on the timer!
              if (planner && !planner.signal.aborted) {
                planner.abort();
              }
            },
          )
        : undefined;
      // Template generation still chunks synchronous MCP calls. Content decks run as jobs.
      const defaultBatchBudgetMs = spec.id === 'antigravity-cli' ? 45_000 : 0;
      const mcpBatchBudgetMs = params.mcpBatchBudgetMs ?? defaultBatchBudgetMs;
      const mcpToolMaxChars = params.mcpToolMaxChars ?? (spec.id === 'antigravity-cli' ? 3_400 : undefined);
      const startBridge = () => startStudioMcpServer(activeTools, async (call, callSignal) => {
        touchTurnActivity?.();
        if (params.signal.aborted || callSignal.aborted) {
          return { callId: call.id, name: call.name, output: { ok: false, error: tr('已停止执行') } };
        }
        if (tracker.askedUser) {
          return {
            callId: call.id,
            name: call.name,
            output: {
              ok: false,
              error: '已向用户发起澄清提问（ask_user），请立即结束本轮等待用户选择。',
            },
          };
        }
        const schedulePlannerYield = (delayMs: number) => {
          if (!planner) return;
          const current = planner;
          clearTimeout(yieldTimer);
          yieldTimer = setTimeout(() => current.abort(), delayMs);
        };
        if (jobs && call.name === 'generate_slides_batch') {
          const alreadyPending = jobs.pendingCompletion;
          const accepting = jobs.accept(call);
          submission = accepting;
          try {
            const receipt = await accepting;
            const receiptStatus = String((receipt.output as { status?: unknown }).status ?? '');
            if (receiptStatus === 'checking' || receiptStatus === 'done') {
              lastRoundBouncedJobAck = true;
            }
            if (jobs.pendingCompletion && planner) {
              // Tight 8s initial window for the planner to emit its brief ack & keep ACP warm;
              // tighten to 1.5s if it keeps polling after acceptance.
              schedulePlannerYield(alreadyPending ? 1_500 : 8_000);
            }
            return receipt;
          } finally {
            submission = undefined;
          }
        }
        if (jobs?.pendingCompletion) {
          if (!isReadOnlyStudioTool(call.name)) {
            schedulePlannerYield(1_500);
            return { callId: call.id, name: call.name, output: { ok: false, jobId: jobs.job?.id,
              instruction: '后台任务正在执行，请结束本轮，等待应用自动回传结果。' } };
          }
          // Even read-only polling during an active background job tightens the yield timer so the planner stops spinning.
          schedulePlannerYield(1_500);
        }
        const linkedCtrl = new AbortController();
        const forwardAbort = () => {
          if (!linkedCtrl.signal.aborted) linkedCtrl.abort();
        };
        params.signal.addEventListener('abort', forwardAbort, { once: true });
        callSignal.addEventListener('abort', forwardAbort, { once: true });
        const wrappedParams: StudioAgentRunParams = {
          ...params,
          signal: linkedCtrl.signal,
          mcpBatchBudgetMs,
          ...(mcpToolMaxChars !== undefined ? { mcpToolMaxChars } : {}),
          host: {
            ...params.host,
            setProgress: (progress) => {
              touchTurnActivity?.();
              params.host.setProgress(progress);
            },
          },
        };
        // Keep the tighter 180s ACP inactivity timer alive while any long MCP tool runs.
        const heartbeat = setInterval(() => {
          touchTurnActivity?.();
        }, 15_000);
        heartbeat.unref?.();
        let item: AgentToolResultItem;
        try {
          item = await executeStudioTool(call, wrappedParams, recorder, tracker);
        } finally {
          clearInterval(heartbeat);
          params.signal.removeEventListener('abort', forwardAbort);
          callSignal.removeEventListener('abort', forwardAbort);
        }
        touchTurnActivity?.();
        if (call.name === 'ask_user') {
          item.output = {
            ...item.output,
            instruction: '已向用户展示澄清选项卡片，请立即用一句话简短提示用户选择并结束本轮回复，不要再调用任何其他工具。',
          };
        } else if (!jobs?.pendingCompletion) {
          const midItems = drainPendingInterjections();
          if (midItems.length > 0) {
            for (const mid of midItems) tracker.extraUserPrompts.push(mid.text);
            tracker.askedUser = false;
            recorder.markInterjectionsDelivered(midItems);
            item.output = {
              ...item.output,
              userInterjectionNotice: formatInterjectionPrompt(midItems),
            };
          }
        }
        return item;
      });

      let mcp = await startBridge();
      let bridgeAttached = false;
      const project = params.host.project;
      const cliSessionKey = cliSessionCacheKey(spec.id, params);
      const allowReuse = !params.disableSessionReuse;
      let activeSessionId: string | undefined;
      let retryEffortOverride: AgyEffortLevel | undefined;
      let model = '';
      let effort = '';
      let systemPromptHash = '';
      let staticPrefixHash = '';

      try {
        const systemPrompt = buildCliSystemPrompt(params, spec.cliLabel, spec.id === 'antigravity-cli');
        const ctxParts = buildInitialUserContextParts(params);
        systemPromptHash = sha256Text(systemPrompt);
        staticPrefixHash = sha256Text(ctxParts.staticPrefix);
        const baseUserContext = [ctxParts.staticPrefix, ctxParts.dynamicSuffix].filter(Boolean).join('\n\n');
        model = spec.getModel(params);
        effort = spec.getEffort
          ? spec.getEffort(params)
          : spec.id === 'antigravity-cli'
            ? resolveEffectiveAgentForRun(params).agyEffort
            : spec.id === 'codex-cli'
              ? resolveEffectiveAgentForRun(params).codexEffort
              : '';
        const prevCliSession = allowReuse ? cliSessions.get(cliSessionKey) : undefined;
        const canResumePrev =
          Boolean(prevCliSession) &&
          Date.now() - prevCliSession!.updatedAt <= spec.sessionTtlMs &&
          prevCliSession!.model === model &&
          (prevCliSession!.effort ?? '') === effort &&
          prevCliSession!.systemPromptHash === systemPromptHash &&
          prevCliSession!.staticPrefixHash === staticPrefixHash;

        activeSessionId = canResumePrev ? prevCliSession!.sessionId : undefined;
        if (canResumePrev && prevCliSession?.seenScreenshots?.size) {
          const liveAssets = new Set(
            (project.uploadedImages ?? []).filter(img => !img.isLogo).map(img => img.assetRelPath),
          );
          for (const asset of prevCliSession.seenScreenshots) {
            if (liveAssets.has(asset)) (tracker.seenScreenshots ??= new Set()).add(asset);
          }
        }
        let batchContinueNudges = 0;
        let checkNudges = 0;
        let repairNudges = 0;
        let upstreamRetries = 0;
        let isUpstreamRetryRound = false;
        let iter = 0;
        let nextUserPrompt =
          canResumePrev && prevCliSession
            ? buildFollowupUserTurnText(params, prevCliSession)
            : baseUserContext;

        if (params.recoverSlideJob && project.slideJob && jobs) {
          jobs.start(project.slideJob);
        }
        const collectJobResult = async () => {
          await jobs!.join();
          params.signal.throwIfAborted();
          const job = jobs!.job!;
          if (job.phase === 'failed') throw new Error(job.error);
          const missing = jobs!.incompletePages();
          const projectTargets = resolveProjectSlideNumbersByIds(project, job.targetIds);
          const targets =
            projectTargets.length > 0
              ? projectTargets
              : project.outline?.slides.flatMap((s, i) => (job.targetIds.includes(s.id) ? [i + 1] : [])) ?? [];
          const isIncrementalJob = Boolean(
            job.incremental || (params.incrementalSlideNumbers && params.incrementalSlideNumbers.length > 0),
          );
          const jobCoveredFullDeck =
            !isIncrementalJob &&
            (params.mode === 'build-deck' ||
              (Boolean(project.outline?.slides.length) && job.targetIds.length >= project.outline!.slides.length));
          if (jobCoveredFullDeck) {
            tracker.attemptedFullDeckBuild = true;
          }
          if (
            jobCoveredFullDeck &&
            project.slides.length === project.outline?.slides.length &&
            project.slides.every((s) => s.status === 'done' && !s.error)
          ) {
            tracker.builtFullDeck = true;
          } else if (isIncrementalJob && job.targetIds.length > 0) {
            for (const id of job.targetIds) {
              tracker.attemptedIncrementalSlideIds.add(id);
              tracker.incrementalBuiltSlideIds.add(id);
              tracker.createdSlideIds.add(id);
              tracker.mutatedSlideIds.add(id);
            }
            for (const n of projectTargets) tracker.incrementalBuiltNumbers.add(n);
            if (missing.length === 0) {
              tracker.builtIncrementalSlides = true;
            }
          }
          tracker.dirtySinceLastCheck = true;
          const updates = drainPendingInterjections();
          if (updates.length) {
            for (const u of updates) tracker.extraUserPrompts.push(u.text);
            recorder.markInterjectionsDelivered(updates);
          }
          const checkHint =
            isIncrementalJob && targets.length > 0
              ? `check_deck_layout({ slideNumbers: ${JSON.stringify(targets)} })`
              : 'check_deck_layout';
          const result = `后台任务 ${job.id}（目标页：${targets.join('、')}）已${job.phase === 'stopped' ? '暂停' : '结束'}。未完成的目标页：${missing.join('；') || '无'}。请检查结果，必要时用 write_slide 补写失败页的 HTML（无需顺带撰写口播提词卡），然后调用 ${checkHint}。无需重新提交已经执行的批次。`;
          const hasLiveContext = Boolean(activeSessionId || isPersistentSessionAlive());
          return [hasLiveContext ? '' : baseUserContext, result, updates.length ? formatInterjectionPrompt(updates) : '']
            .filter(Boolean).join('\n\n');
        };
        const runCliRound = async (roundArgs: McpCliTurnArgs): Promise<McpCliTurnOutcome> => {
          if (!spec.openSession) {
            return spec.execTurn(roundArgs);
          }
          if (!persistentSession || !persistentSession.isAlive()) {
            await closePersistentSession(false);
            // Each ACP process must discover its own endpoint. A previous process's HTTP
            // traffic must never satisfy the check on a resume or fresh-session retry.
            if (bridgeAttached) {
              await mcp.close();
              mcp = await startBridge();
            }
            bridgeAttached = true;
            persistentSession = await spec.openSession({
              systemPrompt: roundArgs.systemPrompt,
              mcpUrl: mcp.url,
              toolNames: roundArgs.toolNames,
              workspaceKey: roundArgs.workspaceKey,
              model: roundArgs.model,
              effort: roundArgs.effort,
              ...(roundArgs.resumeSessionId ? { resumeSessionId: roundArgs.resumeSessionId } : {}),
              persistSession: roundArgs.persistSession,
              ...(roundArgs.webSearch ? { webSearch: true } : {}),
              ...(roundArgs.effortOverride ? { effortOverride: roundArgs.effortOverride } : {}),
              signal: roundArgs.signal,
            });
            await mcp.waitForDiscovery(roundArgs.signal);
          }
          const res = await persistentSession.runPrompt({
            prompt: roundArgs.userPrompt,
            ...(roundArgs.images ? { images: roundArgs.images } : {}),
            signal: roundArgs.signal,
            registerActivityTouch: roundArgs.registerActivityTouch,
            onThinkingDelta: (d) => roundArgs.recorder.appendThinking(d),
            onThinkingDone: () => roundArgs.recorder.closeOpenThinking(true),
            onTextDelta: (d) => roundArgs.recorder.appendText(d),
            onTextDone: () => roundArgs.recorder.closeOpenText(true),
            onUsage: (u) => roundArgs.recorder.addUsage(u),
          });
          if (iter === 0 && !mcp.callCount && !res.deniedTools?.length &&
              res.stopReason !== 'cancelled' && res.stopReason !== 'refusal' && reportsMissingStudioMcp(res.text)) {
            throw new StudioMcpConnectionError(tr('工具已列出，但模型未能调用'));
          }
          return {
            sessionId: res.sessionId ?? persistentSession.sessionId,
            ...(res.deniedTools ? { deniedTools: res.deniedTools } : {}),
            ...(res.stopReason ? { stopReason: res.stopReason } : {}),
          };
        };
        let lastBatchSubmissionRound = -1;
        let cliCompletedNormally = false;
        let lastDeniedTools: string[] = [];
        let lastStopReason: string | undefined;
        while (iter < MAX_CLI_ROUNDS) {
          if (params.signal.aborted) break;
          lastRoundBouncedJobAck = false;
          recorder.setRound(iter);

          const retryProgressLabel = retryEffortOverride
            ? tr('上游模型返回请求异常，正在轻量新会话中自动重试（已临时调低思考强度并改用分批写入）…')
            : tr('上游模型返回请求异常，正在轻量新会话中自动重试…');
          const progressLabel = isUpstreamRetryRound
            ? retryProgressLabel
            : iter === 0
              ? tr('{0} 正在分析与规划…', spec.progressPrefix)
              : tr('{0} 正在执行第 {1} 步校准…', spec.progressPrefix, iter + 1);
          isUpstreamRetryRound = false;
          params.host.setProgress({
            stage: scriptOnlyRun
              ? 'scripts'
              : tracker.builtFullDeck
                ? 'checking'
                : params.host.project.slides.length > 0
                  ? 'slides'
                  : 'outline',
            label: progressLabel,
            done: 0,
            total: 0,
          });

          if (jobs?.pendingCompletion) {
            nextUserPrompt = await collectJobResult();
          }
          const attemptingResume = Boolean(activeSessionId && !isPersistentSessionAlive());
          planner = new AbortController();
          const plannerSignal = AbortSignal.any([params.signal, planner.signal]);
          const stepsBeforeTurn = recorder.stepCount();
          const roundImages = iter === 0 && params.userImages?.length ? params.userImages : undefined;
          const persistThisRound = allowReuse && !retryEffortOverride;
          let turnRes: McpCliTurnOutcome;
          try {
            turnRes = await runCliRound({
              systemPrompt,
              userPrompt: nextUserPrompt,
              ...(roundImages ? { images: roundImages } : {}),
              mcpUrl: mcp.url,
              toolNames: activeTools.map((t) => t.name),
              workspaceKey: project.id,
              model,
              effort,
              ...(activeSessionId ? { resumeSessionId: activeSessionId } : {}),
              persistSession: persistThisRound,
              ...(params.webSearch ? { webSearch: true } : {}),
              ...(retryEffortOverride ? { effortOverride: retryEffortOverride } : {}),
              registerActivityTouch: (fn) => {
                touchTurnActivity = fn;
              },
              signal: plannerSignal,
              recorder,
            });
          } catch (err) {
            await closePersistentSession(false);
            await submission;
            if (jobs?.pendingCompletion && !params.signal.aborted) {
              // The planner disconnected after acceptance. Keep the worker, then open
              // a fresh planning turn with its durable result.
              activeSessionId = undefined;
              tracker.seenScreenshots?.clear();
              iter += 1;
              continue;
            }
            // Only fall back to a fresh full-context session when resuming itself failed
            // (never re-run mid-prompt 429/timeout/auth failures after output or tools have already run).
            const isResumeErr = Boolean((err as { isResumeError?: boolean } | null)?.isResumeError);
            const hadTurnProgress = recorder.stepCount() > stepsBeforeTurn;
            const retryMcp = err instanceof StudioMcpConnectionError && iter === 0 && mcp.callCount === 0;
            const shouldRetryFresh = !plannerSignal.aborted && !isAbortError(err) &&
              (retryMcp || (attemptingResume && (isResumeErr || (spec.id !== 'antigravity-cli' && !hadTurnProgress))));
            if (shouldRetryFresh) {
              cliSessions.delete(cliSessionKey);
              activeSessionId = undefined;
              tracker.seenScreenshots = collectSeenUserImageAssets(project, roundImages);
              if (retryMcp) {
                recorder.stripUpstreamWarning(/^[\s\S]+/);
                params.host.setProgress({
                  stage: scriptOnlyRun ? 'scripts' : project.slides.length ? 'slides' : 'outline',
                  label: tr('正在重连 studio MCP 工具并新建会话（1/1）…'),
                  done: 0,
                  total: 0,
                });
              }
              try {
                turnRes = await runCliRound({
                  systemPrompt,
                  userPrompt: iter === 0 ? baseUserContext : `${baseUserContext}\n\n${nextUserPrompt}`,
                  ...(roundImages ? { images: roundImages } : {}),
                  mcpUrl: mcp.url,
                  toolNames: activeTools.map((t) => t.name),
                  workspaceKey: project.id,
                  model,
                  effort,
                  persistSession: persistThisRound,
                  ...(params.webSearch ? { webSearch: true } : {}),
                  ...(retryEffortOverride ? { effortOverride: retryEffortOverride } : {}),
                  registerActivityTouch: (fn) => {
                    touchTurnActivity = fn;
                  },
                  signal: plannerSignal,
                  recorder,
                });
              } catch (retryErr) {
                await closePersistentSession(false);
                await submission;
                if (jobs?.pendingCompletion && !params.signal.aborted) {
                  activeSessionId = undefined;
                  tracker.seenScreenshots?.clear();
                  iter += 1;
                  continue;
                }
                throw retryErr;
              }
            } else {
              throw err;
            }
          } finally {
            clearTimeout(yieldTimer);
            yieldTimer = undefined;
            planner = undefined;
            touchTurnActivity = null;
            // Wake deferred Slide 1 generation immediately once the planner ACP turn goes idle!
            jobs?.notifyPlannerIdle();
          }
          await submission;
          if (turnRes.sessionId) {
            activeSessionId = turnRes.sessionId;
          }
          lastDeniedTools = turnRes.deniedTools ?? [];
          lastStopReason = turnRes.stopReason;
          recorder.closeOpenThinking();
          recorder.closeOpenText();

          if (params.signal.aborted || tracker.askedUser) {
            cliCompletedNormally = true;
            break;
          }

          if (jobs?.pendingCompletion) {
            lastBatchSubmissionRound = iter;
            nextUserPrompt = await collectJobResult();
            iter += 1;
            continue;
          }

          const hasInlineUpstreamError = UPSTREAM_WARNING_RE.test(recorder.msg.text);
          if (hasInlineUpstreamError) {
            const is400InvalidArg = UPSTREAM_INVALID_ARG_RE.test(recorder.msg.text);
            const isTemplateSpecSavedNoSlides =
              project.kind === 'template' && project.slides.length === 0;
            if (
              upstreamRetries < 1 &&
              !params.signal.aborted &&
              (!tracker.wroteOutline || isTemplateSpecSavedNoSlides) &&
              !tracker.mutatedSlides &&
              !tracker.askedUser
            ) {
              upstreamRetries += 1;
              cliSessions.delete(cliSessionKey);
              await closePersistentSession(false);
              activeSessionId = undefined;
              tracker.seenScreenshots?.clear();
              recorder.stripUpstreamWarning(UPSTREAM_WARNING_RE);
              isUpstreamRetryRound = true;
              retryEffortOverride =
                spec.id === 'antigravity-cli'
                  ? resolveAgyUpstreamRetryEffort((effort || '') as AgyEffortLevel, is400InvalidArg)
                  : undefined;
              params.host.setProgress({
                stage: scriptOnlyRun
                  ? 'scripts'
                  : params.host.project.slides.length > 0
                    ? 'slides'
                    : 'outline',
                label: retryEffortOverride
                  ? tr('上游模型返回请求异常，正在轻量新会话中自动重试（已临时调低思考强度并改用分批写入）…')
                  : tr('上游模型返回请求异常，正在轻量新会话中自动重试…'),
                done: 0,
                total: 0,
              });
              iter += 1;
              const freshCtxParts = buildInitialUserContextParts(params);
              const freshUserContext = [freshCtxParts.staticPrefix, freshCtxParts.dynamicSuffix]
                .filter(Boolean)
                .join('\n\n');
              const hasSavedTemplateSpec = Boolean(
                project.templateDraft?.styleMd?.trim() && project.templateDraft?.shellHtml?.trim(),
              );
              const compactRecoveryHint = scriptOnlyRun
                ? '【系统自动恢复】上一轮因单次工具调用载荷过大或并发修改过多触发上游 400（INVALID_ARGUMENT）异常。请精简思考步骤，将讲稿修改拆分为小批次执行（单次 `edit_slide_scripts` 建议修改 1～4 页，或改用 `generate_deck_scripts` 批量生成），避免单次输出过长工具参数。'
                : project.kind === 'template'
                  ? hasSavedTemplateSpec
                    ? '【系统自动恢复】上一轮在保存设计规范后因单次工具载荷过大触发上游 400（INVALID_ARGUMENT）异常。`style.md` 与 `shell.html` 已安全落盘，**严禁重跑 `inspect_design_source` 或 `save_template_spec`**！请精简思考步骤，直接调用 `generate_template_layouts_batch` 并优先使用扁平 JSON 字符串参数 `layoutsJson` 生成 10～14 个版式（或改用 `save_template_layout` 逐页写入），避免把 `update_todos` 与超大工具参数打包在一起。'
                    : '【系统自动恢复】上一轮因单次工具调用载荷过大触发上游 400（INVALID_ARGUMENT）异常。请精简思考步骤，初始抽样 `inspect_design_source` 控制在 4～5 页，并拆分为更小的单次工具调用（先 `save_template_spec`，再传 `layoutsJson` 调用 `generate_template_layouts_batch`）推进模板制作。'
                  : project.slides.length > 0
                    ? '【系统自动恢复】上一轮因单次工具调用载荷过大或并发修改过多触发上游 400（INVALID_ARGUMENT）异常。请精简思考步骤，将批量修改拆分为小批次执行（单轮最多 4～5 次 `edit_slide` / `write_slide`，或改用 `batch_edit_slides` / `generate_deck_scripts`），避免单次输出过长工具参数。'
                    : '【系统自动恢复】上一轮因单次大载荷工具调用触发上游 400（INVALID_ARGUMENT）异常。请精简思考步骤（无需重复整页通读），并严格分批写入大纲：**首次 `write_outline` 最多只写前 4～5 页**（每页 `pointsMarkdown` ≤ 90 字、`visualBrief` ≤ 50 字、`speakerIntent` ≤ 40 字），落盘后再用 `patch_outline(op="insert")` 每次追加 4～5 页直至补齐全部页面，严禁单次 `write_outline` 写入超过 5 页。';
              nextUserPrompt = `${freshUserContext}\n\n${compactRecoveryHint}`;
              continue;
            }
            cliCompletedNormally = true;
            break;
          }

          const supersededBy = drainPendingInterjections();
          if (supersededBy.length > 0) {
            for (const item of supersededBy) tracker.extraUserPrompts.push(item.text);
            recorder.markInterjectionsDelivered(supersededBy);
            iter += 1;
            const nudgeText = formatInterjectionPrompt(supersededBy);
            nextUserPrompt = activeSessionId ? nudgeText : `${baseUserContext}\n\n${nudgeText}`;
            continue;
          }

          const remainingGeneratingNums =
            !jobs?.job && project.phase === 'generating'
              ? project.slides
                  .map((s, idx) => {
                    if (s.status !== 'generating') return -1;
                    const outlineIdx = project.outline?.slides.findIndex((os) => os.id === s.id) ?? -1;
                    return outlineIdx >= 0 ? outlineIdx + 1 : idx + 1;
                  })
                  .filter((n) => n > 0)
              : [];
          const hasStagedTemplateReplacement = Boolean(
            tracker.partialTemplateReplacement && tracker.partialTemplateReplacement.size > 0,
          );
          if ((remainingGeneratingNums.length > 0 || hasStagedTemplateReplacement) && batchContinueNudges < 6) {
            batchContinueNudges += 1;
            iter += 1;
            const nudgeText =
              project.kind === 'template'
                ? '【系统续批提醒】模板版式库仍有未完成的分段批次，请立即继续调用 `generate_template_layouts_batch` 补齐剩余版式（传完整或剩余版式清单均可，系统会自动保留已完成版式），全部完成后执行 `check_deck_layout`，无需中途停下询问用户。'
                : `【系统续批提醒】当前仍有 ${remainingGeneratingNums.length} 页尚未生成完成（页码：${remainingGeneratingNums.join(', ')}）。请立即调用 \`generate_slides_batch({ slideNumbers: ${JSON.stringify(remainingGeneratingNums)} })\` 继续补齐剩余页面，全部完成后再调用 \`check_deck_layout\`，不要停下等待用户。`;
            nextUserPrompt = activeSessionId ? nudgeText : `${baseUserContext}\n\n${nudgeText}`;
            continue;
          }

          const cliNeedsBuildQaGate = tracker.builtFullDeck || tracker.builtIncrementalSlides || params.mode === 'build-deck';
          const cliQaScopeNums = resolveTrackerIncrementalProjectNumbers(project, params, tracker);
          const cliCheckCallHint =
            cliQaScopeNums.length > 0 ? `check_deck_layout({ slideNumbers: ${JSON.stringify(cliQaScopeNums)} })` : 'check_deck_layout';

          if (cliNeedsBuildQaGate && tracker.dirtySinceLastCheck && checkNudges < 3) {
            checkNudges += 1;
            iter += 1;
            const nudgeText = `【系统质检提醒】你刚刚写入或修改了幻灯片，但尚未执行最新一轮 \`${cliCheckCallHint}\`。请立即调用 \`${cliCheckCallHint}\` 确认 1920×1080 版面无溢出、无孤字、无模板残留后再向用户收尾汇报。`;
            nextUserPrompt = activeSessionId ? nudgeText : `${baseUserContext}\n\n${nudgeText}`;
            continue;
          }

          if (
            cliNeedsBuildQaGate &&
            !tracker.dirtySinceLastCheck &&
            tracker.lastCheckOk === false &&
            tracker.lastCheckIssueCount > 0 &&
            repairNudges < 2
          ) {
            repairNudges += 1;
            iter += 1;
            const nudgeText = `【系统质检提醒】最新一轮 check_deck_layout 仍有 ${tracker.lastCheckIssueCount} 处版面问题未消除。请对问题页调用 read_slide + edit_slide 精简溢出文字或修正孤字，然后重新调用 \`${cliCheckCallHint}\` 验证。`;
            nextUserPrompt = activeSessionId ? nudgeText : `${baseUserContext}\n\n${nudgeText}`;
            continue;
          }

          cliCompletedNormally = true;
          break;
        }
        if (!cliCompletedNormally && !params.signal.aborted && !tracker.askedUser) {
          recorder.appendText(
            ('\n\n' + tr('> 已达到本轮最大多轮校准步数上限（14 轮），已完成的修改已自动保存到工作区。如需继续收尾，直接发送「继续」即可。')),
          );
          recorder.closeOpenText();
        }
        // Guard against silent empty turns (e.g. a denied permission or aborted refusal leaving 0 tools & 0 text)
        const executedToolCount = (recorder.msg.steps ?? []).filter((s) => s.kind === 'tool').length;
        if (
          !params.signal.aborted &&
          !tracker.askedUser &&
          !tracker.mutatedSlides &&
          !tracker.wroteOutline &&
          executedToolCount === 0 &&
          !recorder.msg.text.trim() &&
          (lastDeniedTools.length > 0 || lastStopReason === 'cancelled' || lastStopReason === 'refusal')
        ) {
          const reason =
            lastDeniedTools.length > 0
              ? tr('引擎尝试调用非工作区工具（{0}）被安全守卫拦截', [...new Set(lastDeniedTools)].slice(0, 3).join(tr('、')))
              : tr('引擎提前结束回合（stopReason: {0}）', lastStopReason);
          recorder.appendText(tr('本轮未能执行任何页面修改（{0}），请重新发送指令或指明具体页码再试。', reason));
          recorder.closeOpenText();
        }
        let checkError: string | undefined;
        if (jobs?.job && !params.signal.aborted && !tracker.askedUser && jobs.job.phase === 'checking' &&
            (tracker.lastCheckOk === null || tracker.dirtySinceLastCheck)) {
          const preCheckSummary = !lastRoundBouncedJobAck && iter > lastBatchSubmissionRound
            ? recorder.msg.text.trim()
            : '';
          const fallbackCheckNums =
            params.incrementalSlideNumbers && params.incrementalSlideNumbers.length > 0
              ? resolveIncrementalProjectSlideNumbers(project, params.incrementalSlideNumbers)
              : jobs.job.incremental
                ? resolveProjectSlideNumbersByIds(project, jobs.job.targetIds)
                : [];
          const check = await executeStudioTool(
            {
              id: crypto.randomUUID(),
              name: 'check_deck_layout',
              args: fallbackCheckNums.length > 0 ? { slideNumbers: fallbackCheckNums } : {},
            },
            params,
            recorder,
            tracker,
          );
          if (check.output.error) checkError = String(check.output.error);
          if (preCheckSummary) recorder.restoreTextIfEmpty(preCheckSummary);
        }
        if (jobs?.job && tracker.askedUser) jobs.job.phase = 'stopped';
        await jobs?.finish(tracker.lastCheckOk === true && !tracker.dirtySinceLastCheck, checkError);
        if (jobs?.job?.phase === 'failed') throw new Error(jobs.job.error || tr('后台任务未完成'));
      } catch (err) {
        await jobs?.finish(false, err instanceof Error ? err.message : String(err));
        cliSessions.delete(cliSessionKey);
        if (params.signal.aborted || isAbortError(err)) {
          return recorder.finalize({
            kind: 'chat',
            fallbackText: tr('已按指示停止当前 Agent 执行。已完成的部分已保留在工作区中。'),
            aborted: true,
          });
        }
        recorder.flushNow();
        throw err;
      } finally {
        params.interjections?.bind(null);
        await closePersistentSession();
        await mcp.close();
      }

      if (params.signal.aborted) {
        cliSessions.delete(cliSessionKey);
        return recorder.finalize({
          kind: 'chat',
          fallbackText: tr('已按指示停止当前 Agent 执行。已完成的部分已保留在工作区中。'),
          aborted: true,
        });
      }

      const hasInlineUpstreamError = UPSTREAM_WARNING_RE.test(recorder.msg.text);
      let inlineUpstreamErrorText: string | undefined;
      if (hasInlineUpstreamError) {
        cliSessions.delete(cliSessionKey);
        const warningMatch = recorder.msg.text.match(
          /⚠\s*(?:INVALID_ARGUMENT|RESOURCE_EXHAUSTED|DEADLINE_EXCEEDED|INTERNAL|UNAVAILABLE|code\s*(?:400|429|500|503))[^\n]*/i,
        );
        inlineUpstreamErrorText = (warningMatch?.[0] || tr('上游模型返回请求异常')).trim().slice(0, 180);
        const is400InvalidArg = UPSTREAM_INVALID_ARG_RE.test(recorder.msg.text);
        recorder.appendText(
          is400InvalidArg && spec.id === 'antigravity-cli'
            ? ('\n\n' + tr('> 上游模型返回 400 参数异常（通常由单次长思考叠加较大工具写入载荷触发，并非本地文件或权限问题）。本轮前面已完成的修改均已自动落盘，底层会话也已重置；直接发送「继续」即可在轻量新会话中续完剩余部分，或临时将右侧模型切至 Medium 思考强度 / Gemini 4 Carbon 后再试。'))
            : ('\n\n' + tr('> 上游模型返回请求异常（通常因瞬时限流、服务端波动或单轮请求载荷过大触发）。本轮前面已完成的修改均已自动落盘，底层会话也已重置；直接发送「继续」即可在轻量新会话中续完剩余部分。')),
        );
        recorder.closeOpenText();
      } else if (allowReuse && activeSessionId && !retryEffortOverride) {
        saveCliSession({
          sessionKey: cliSessionKey,
          engine: spec.id,
          projectId: project.id,
          model,
          effort,
          sessionId: activeSessionId,
          systemPromptHash,
          staticPrefixHash,
          lastMode: params.mode,
          lastPhase: project.phase,
          lastActiveStep: params.activeStep,
          lastSlideSignature: computeSlideSignature(project),
          ...(tracker.seenScreenshots?.size ? { seenScreenshots: new Set(tracker.seenScreenshots) } : {}),
          updatedAt: Date.now(),
        });
      }

      return settleFinalMessage(
        params,
        recorder,
        tracker,
        inlineUpstreamErrorText ? { errorText: inlineUpstreamErrorText } : undefined,
      );
    },
  };
}

const codexCliAgentDriver: StudioAgentDriver = createMcpCliAgentDriver({
  id: 'codex-cli',
  cliLabel: 'Codex CLI',
  progressPrefix: 'Codex Agent',
  sessionTtlMs: EXTENDED_SESSION_TTL_MS,
  getModel: (params) => resolveEffectiveAgentForRun(params).codexModel || '',
  getEffort: (params) => resolveEffectiveAgentForRun(params).codexEffort || '',
  execTurn: async ({ systemPrompt, userPrompt, images, mcpUrl, model, effort, resumeSessionId, persistSession, webSearch, registerActivityTouch, signal, recorder }) => {
    const res = await runCodexExecTurn({
      prompt: resumeSessionId ? userPrompt : `${systemPrompt}\n\n---\n\n${userPrompt}`,
      ...(images ? { images } : {}),
      mcpUrl,
      model: model ?? '',
      effort: (effort ?? '') as CodexEffortLevel,
      resumeThreadId: resumeSessionId,
      persistSession,
      ...(webSearch ? { webSearch: true } : {}),
      registerActivityTouch,
      signal,
      onThinkingDelta: (d) => recorder.appendThinking(d),
      onThinkingDone: () => recorder.closeOpenThinking(true),
      onTextDelta: (d) => recorder.appendText(d),
      onTextDone: () => recorder.closeOpenText(true),
      onUsage: (u) => recorder.addUsage(u),
      onMcpToolCallFailed: (tool, msg) => {
        recorder.appendText(('\n' + tr('> 工具 `{0}` 调用异常：{1}', tool, msg) + '\n'));
      },
    });
    return { sessionId: res.threadId };
  },
});

const claudeCliAgentDriver: StudioAgentDriver = createMcpCliAgentDriver({
  id: 'claude-cli',
  cliLabel: 'Claude Code CLI',
  progressPrefix: 'Claude Agent',
  sessionTtlMs: ANTHROPIC_SESSION_TTL_MS,
  getModel: (params) => resolveEffectiveAgentForRun(params).claudeModel || '',
  execTurn: async ({ systemPrompt, userPrompt, images, mcpUrl, toolNames, model, resumeSessionId, persistSession, webSearch, registerActivityTouch, signal, recorder }) => {
    const res = await runClaudeExecTurn({
      systemPrompt,
      prompt: userPrompt,
      ...(images ? { images } : {}),
      mcpUrl,
      toolNames,
      model: model ?? '',
      resumeSessionId,
      persistSession,
      ...(webSearch ? { webSearch: true } : {}),
      registerActivityTouch,
      signal,
      onThinkingDelta: (d) => recorder.appendThinking(d),
      onThinkingDone: () => recorder.closeOpenThinking(true),
      onTextDelta: (d) => recorder.appendText(d),
      onTextDone: () => recorder.closeOpenText(true),
      onUsage: (u) => recorder.addUsage(u),
    });
    return { sessionId: res.sessionId };
  },
});

const agyCliAgentDriver: StudioAgentDriver = createMcpCliAgentDriver({
  id: 'antigravity-cli',
  cliLabel: 'Antigravity CLI',
  progressPrefix: 'Antigravity Agent',
  sessionTtlMs: EXTENDED_SESSION_TTL_MS,
  getModel: (params) => resolveEffectiveAgentForRun(params).agyModel || '',
  getEffort: (params) => resolveEffectiveAgentForRun(params).agyEffort || '',
  openSession: async ({
    systemPrompt,
    mcpUrl,
    toolNames,
    workspaceKey,
    model,
    effort,
    resumeSessionId,
    persistSession,
    webSearch,
    effortOverride,
    signal,
  }) => {
    return openAgyAcpSession({
      systemPrompt,
      mcpUrl,
      toolNames,
      workspaceKey,
      model: model ?? '',
      effort: (effortOverride ?? (effort ?? '')) as AgyEffortLevel,
      resumeSessionId,
      persistSession,
      ...(webSearch ? { webSearch: true } : {}),
      signal,
    });
  },
  execTurn: async ({
    systemPrompt,
    userPrompt,
    images,
    mcpUrl,
    toolNames,
    workspaceKey,
    model,
    effort,
    resumeSessionId,
    persistSession,
    webSearch,
    effortOverride,
    registerActivityTouch,
    signal,
    recorder,
  }) => {
    const res = await runAgyAcpTurn({
      systemPrompt,
      prompt: userPrompt,
      ...(images ? { images } : {}),
      mcpUrl,
      toolNames,
      workspaceKey,
      model: model ?? '',
      effort: (effortOverride ?? (effort ?? '')) as AgyEffortLevel,
      resumeSessionId,
      persistSession,
      ...(webSearch ? { webSearch: true } : {}),
      registerActivityTouch,
      signal,
      onThinkingDelta: (d) => recorder.appendThinking(d),
      onThinkingDone: () => recorder.closeOpenThinking(true),
      onTextDelta: (d) => recorder.appendText(d),
      onTextDone: () => recorder.closeOpenText(true),
      onUsage: (u) => recorder.addUsage(u),
    });
    return {
      sessionId: res.sessionId,
      ...(res.deniedTools ? { deniedTools: res.deniedTools } : {}),
      ...(res.stopReason ? { stopReason: res.stopReason } : {}),
    };
  },
});

const AGENT_DRIVERS: Record<StudioAgentEngine, StudioAgentDriver> = {
  builtin: builtinAgentDriver,
  'claude-cli': claudeCliAgentDriver,
  'codex-cli': codexCliAgentDriver,
  'antigravity-cli': agyCliAgentDriver,
};

export function getStudioAgentDriver(
  engine?: StudioAgentEngine,
  opts?: { chatChannel?: StudioChatChannel; scriptOnlyMode?: boolean },
): StudioAgentDriver {
  const chosen =
    engine ??
    resolveStudioAgentForChannel(opts?.chatChannel, opts?.scriptOnlyMode).engine;
  return AGENT_DRIVERS[chosen] ?? builtinAgentDriver;
}

export async function runStudioAgent(
  params: StudioAgentRunParams & { engine?: StudioAgentEngine },
): Promise<StudioChatMessage> {
  const ref = params.refTarget;
  if (params.mode === 'chat' && ref?.blockId && !params.turnRunner && !params.userImages?.length &&
      !isScriptOnlyAgentRun(params.host.project, params.chatChannel, params.scriptOnlyMode)) {
    const slide = params.host.project.slides[ref.slideIndex];
    if (!slide || slide.id !== ref.slideId) throw stale();
    const isShowcase = slide.showcase && !slide.composition;
    if (isShowcase) {
      const sArgs = pointShowcaseEditArgs(slide, ref, params.userPrompt, params.host.project);
      if (sArgs) {
        const recorder = new TurnRecorder('builtin', params.onTurnUpdate);
        const tracker = createInitialTracker(params.host.project, params);
        const run = (name: string, input: Record<string, unknown>) =>
          executeStudioTool({ id: crypto.randomUUID(), name, args: input }, params, recorder, tracker);
        const { output } = await run('edit_showcase_block', sArgs as unknown as Record<string, unknown>);
        if (!output.ok) return settleFinalMessage(params, recorder, tracker, { errorText: String(output.error) });
        if (output.unchanged) recorder.appendText(tr('展示组件已符合要求，无需修改。'));
        else {
          const check = await run('check_deck_layout', { slideNumbers: [sArgs.slideNumber] });
          const op = sArgs.operations[0];
          recorder.appendText(
            op.op === 'removeMarker'
              ? tr('已移除序号标注 #{0}。', op.num)
              : op.op === 'setChrome'
                ? tr('已将窗口外壳切换为 {0} 样式。', op.chrome)
                : tr('已更新选中的展示原语组件。'),
          );
          if (check.output.error || check.output.ok === false) recorder.appendText(tr('请查看版面检查提示。'));
        }
        return settleFinalMessage(params, recorder, tracker);
      }
    }
    // Free-form Showcase requests belong to the driver, outside the chart fast path.
    const args = isShowcase ? undefined : pointEditArgs(slide, ref, params.userPrompt);
    if (args) {
      const recorder = new TurnRecorder('builtin', params.onTurnUpdate);
      const tracker = createInitialTracker(params.host.project, params);
      const run = (name: string, input: Record<string, unknown>) => executeStudioTool(
        { id: crypto.randomUUID(), name, args: input }, params, recorder, tracker);
      const { output } = await run('edit_chart', args);
      if (!output.ok) return settleFinalMessage(params, recorder, tracker, { errorText: String(output.error) });
      if (output.unchanged) recorder.appendText(tr('组件已符合要求，无需修改。'));
      else {
        const check = await run('check_deck_layout', { slideNumbers: [args.slideNumber] });
        const op = args.operations[0];
        recorder.appendText(op.op === 'setHighlight' ? tr('已更新所选项的高亮，数据保持不变。') :
          op.op === 'setLabel' ? tr('已更新图表标题。') :
            args.syncLinked ? tr('已将选中项改为 {0}，并重新计算本页关联指标。', op.value) : tr('已将选中项改为 {0}。', op.value));
        if (check.output.error || check.output.ok === false) recorder.appendText(tr('请查看版面检查提示。'));
      }
      return settleFinalMessage(params, recorder, tracker);
    }
  }
  const configured = params.engine ?? resolveEffectiveAgentForRun(params).engine;
  const driver = AGENT_DRIVERS[configured] ?? builtinAgentDriver;
  return driver.run(params);
}
