import { matchesMessage, countNoun, uiLocale, tr } from './i18n';
import { displayPlaybookName, displayStyleDetail, displayStyleName } from './studio-locale';
import { englishTemplateHtml, englishTemplateTokens } from './template-preview';
import { captionSlots } from './studio-charts/captions';
import { migrateChartPages } from './studio-charts/migrate';
import { planSlideRoute } from './studio-charts/route';
import { renderChanges, mutationKey, planChartEdit, pointEditArgs, chartPage, reflowEdits } from './studio-charts/edit';
import { compareChartBodies, protectBody, restoreComposition, revisionFields, semanticSection, sourceChanged, slideView, stale, validatePoint } from './studio-charts/snapshot';
import { compileShowcasePage } from './studio-showcase/compile';
import {
  buildShowcasePageForSlide,
  extractShowcaseShellHtml,
  planShowcaseEdit,
  pointShowcaseEditArgs,
  reflowShowcaseEdits,
  rethemeShowcaseSlides,
} from './studio-showcase/edit';
import { isVideoAsset } from './studio-showcase/focus';
import {
  mergeShowcaseShellEdit,
  resyncShowcaseDomKeys,
  showcaseDigest,
  showcaseEditKey,
  validateShowcaseComposition,
} from './studio-showcase/snapshot';
import type { ShowcaseSpec, StudioShowcaseComposition } from './studio-showcase/types';
import { createHash, randomBytes, randomUUID } from 'crypto';
import { EventEmitter } from 'events';
import { parseFragment, serialize, type DefaultTreeAdapterTypes } from 'parse5';
import type { AssetLibraryService } from './asset-service';
import {
  inspectLibraryAssets,
  replaceSlideIconInHtml,
  resolveAndMaterializeSlideAssets,
  type ResolveSlideAssetsResult,
} from './asset-materialize';
import {
  searchAssetLibrary,
} from './asset-search';
import {
  assetBlobAbsPath,
  buildNormalizedInlineSvg,
  computeSvgTintable,
  getAssetRecordById,
  isAssetVisibleForWiki,
  isSafeAssetId,
  listVisibleAssetRecordsForWiki,
  logoVariantSlot,
  writeAssetAiCacheVisionSummary,
} from './asset-store';
import { getBuiltinIconById, isBuiltinIconId } from './builtin-icons';
import type { WikiService } from './wiki-service';
import { runDeckFactCheck } from './wiki-fact-check';
import { constants as fsConstants, createReadStream, existsSync } from 'fs';
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'fs/promises';
import * as path from 'path';
import { briefSourceId, readBriefFile } from './brief-reader';
import { uniqueDocumentName, upsertBriefFile } from './brief-files';
import { HUB_DOC_EXTENSIONS, HUB_IMAGE_EXTENSIONS, HUB_VIDEO_EXTENSIONS } from './file-formats';
import { runPool } from './card-generator';
import { deckTitle, isLegacyPptPath } from './deck-match';
import { carryTiming, makeDeckSlideId } from './deck-sync';
import { deckDir, deckIdFor, loadDeck, saveDeck, serializeDeckWrite } from './deck-store';
import {
  captureDeckContactSheetJpeg,
  captureHtmlDesignSourceScreenshot,
  captureStudioSlideScreenshot,
  captureStudioSlideScreenshots,
  exportStudioDeckPdf,
  exportStudioDeckPptx,
  inspectStudioDeck,
} from './html-deck-inspector';
import { renderPdfPageJpeg } from './pdf-image';
import { readPptxForStudio } from './pptx-text';
import { makeTiming, normalizeScriptText, scriptCounts, scriptLength, scriptSize, scriptTarget } from './pace';
import {
  adjustSectionStepCount,
  AUTO_LAYOUT_ID,
  deleteCustomStylePackage,
  extractSlidePlainText,
  getStyleCatalog,
  getStyleDocs,
  getTagAttr,
  getXmlLocalName,
  hasLayout,
  hasTagAttr,
  invertMonochromeSvgToWhite,
  isAutoLayout,
  isBuiltinStyleId,
  isValidStyleId,
  listStyleCatalogs,
  readStyleDetail,
  readStyleLayoutEntries,
  renameCustomStylePackage,
  replaceInTextNodes,
  resolveValidStyleId,
  sanitizeSectionHtml,
  sanitizeSvgContent,
  saveCustomStylePackage,
  slugifyStyleId,
  styleDir,
  updateSlotInSectionHtml,
} from './ppt-styles';
import {
  formatCachedMediaVisionContext,
  readImageDimensionsFromBuffer,
  type VisionAnalyzerFn,
} from './studio-media-inspect';
import { previousSlide, slideOutlineSpecHash, suspendSlideJob } from './studio-slide-jobs';
import { resolveStudioRefTarget } from './studio-ref-target';
import {
  activeCardModel,
  imageGenSettings,
  paceSettings,
  resolveStudioAgentForChannel,
  studioBatchConcurrency,
} from './settings';
import {
  clearRedactedHtmlCache,
  createStudioInterjectionInbox,
  forgetStudioAgentSeenScreenshot,
  invalidateStudioAgentSession,
  rekeyStudioAgentSession,
  runStudioAgent,
  StudioAgentHost,
  StudioInterjectionInbox,
} from './studio-agent';
import {
  adaptSlideToLayout,
  generateStudioDeckScripts,
  generateStudioSlide,
  generateStudioSlidesMicroBatch,
  generateTemplateLayoutSection,
  rewriteStudioSlideCards,
  runStudioSlidesMicroBatchSession,
  scriptHeadExcerpt,
  scriptTailExcerpt,
  shortenSlideOverflowText,
} from './studio-ai';
import { exportStudioDeckHtml } from './studio-html-export';
import { copyLocalImageToAsset, generateSlotImage, resolveValidReferenceBitmaps } from './studio-image';
import { disposePptxExportWorker } from './studio-pptx-export';
import { clearStudioProtocolCaches, safeResolveInside } from './studio-protocol';
import {
  clearStudioProjectDeleted,
  deckHtmlHash,
  deriveChatSessionTitle,
  ensureDeckScaffold,
  extractRelativeLocalMediaPaths,
  formatOutlineMarkdown,
  getActiveChannelSession,
  getActiveChannelSessionId,
  getChannelMessages,
  getChannelSessions,
  listStudioProjects,
  listStudioProjectsWithNewestForEditing,
  loadStudioProject,
  isSafeStudioId,
  markStudioProjectDeleted,
  newStudioId,
  normalizeChatChannel,
  normalizeSyncedMediaRelPath,
  packSyncFingerprint,
  parseSyncFingerprint,
  readSlotsWithSidecar,
  discardStudioDraft,
  removeStudioProject,
  renderDeckHtmlFromProject,
  saveStudioProject,
  SLIDE_ID_ATTR,
  slideCardsHash,
  slideFingerprint,
  slideHtmlHash,
  stampSlideCardsAligned,
  studioAssetsDir,
  summarizeChatSessions,
  summarizeStudioProject,
  syncActiveChatSession,
  studioDeckDir,
  studioDeckHtmlPath,
  studioProjectDir,
  commitChartChange,
  commitShowcaseChange,
  updateSlideHtmlAndCheckStale,
  writeDeckHtmlFromProject,
  writeDeckSidecar,
} from './studio-store';
import {
  exportCustomStyleToZipBuffer,
  importCustomStyleFromZipBuffer,
} from './style-archive';
import {
  deleteCustomDeckPlaybook,
  exportCustomPlaybookToZipBuffer,
  getDeckPlaybook,
  importCustomPlaybookFromZipBuffer,
  isBuiltinPlaybookId,
  isStandalonePlaybookZipBuffer,
  listDeckPlaybookCatalogItems,
  listDeckPlaybooks,
  renameCustomDeckPlaybook,
  resolveValidPlaybookId,
  saveCustomDeckPlaybook,
} from './studio-playbooks';
import {
  checkDesignPdfSize,
  publishableTemplateSlides,
  ingestDesignSource,
  isDesignSourceExtension,
  parseTemplateSlashCommand,
  readHtmlDesignSourcePage,
} from './template-source';
import {
  AssetInlineSvgResult,
  AssetInspectParams,
  AssetInspectResult,
  AssetKind,
  AssetScope,
  AssetSearchParams,
  AssetSearchResponse,
  AssetSummary,
  BriefFile,
  Deck,
  DeckBrief,
  DeckCheckReport,
  DeckFactCheckReport,
  DeckPlaybookCatalogItem,
  DeckPlaybookId,
  DeckSlide,
  DeckTiming,
  IconColorMode,
  LibraryAssetRecord,
  LogoVariant,
  PlaybookExportResult,
  PlaybookImportResult,
  PptStyleId,
  SlideCards,
  SlideRevision,
  SlideRevisionSource,
  SlideScriptRevision,
  SlideScriptRevisionMeta,
  SlideScriptRevisionSource,
  StudioActiveStep,
  StudioAgentEngine,
  StudioAgentStep,
  StudioAgentTodo,
  StudioAgentTurnPayload,
  StudioAssetRef,
  StudioBackflowBriefCandidate,
  StudioBackflowBriefOptions,
  StudioBriefBackflowResult,
  StudioChatChannel,
  StudioChatMessage,
  StudioChatSession,
  StudioDesignSource,
  StudioFocusSlidePayload,
  StudioHubAttachment,
  StudioInterjectParams,
  StudioMessageAttachment,
  StudioOutline,
  StudioOutlineSlide,
  StudioOutdatedAssetRef,
  StudioGenerateScriptsOptions,
  StudioGenerateScriptsResult,
  StudioProgress,
  StudioProgressState,
  StudioProject,
  StudioProjectSummary,
  StudioProjectView,
  StudioRefTarget,
  StudioReplaceSlideIconTarget,
  StudioRunStatus,
  StudioScriptRewriteAction,
  StudioImportPptxOptions,
  StudioSendChatParams,
  StudioSlide,
  StudioStartFromHubParams,
  StudioState,
  StudioSyncAssetsResult,
  StudioSyncPreview,
  StudioTemplateDraft,
  StudioTokenUsage,
  StudioUploadedImage,
  StudioUploadedVideo,
  StyleCatalog,
  StyleDetail,
  StyleExportResult,
  StyleImportConflictStrategy,
  StyleImportResult,
} from './types';

export { HUB_DOC_EXTENSIONS, HUB_IMAGE_EXTENSIONS, HUB_VIDEO_EXTENSIONS, HUB_ALL_EXTENSIONS } from './file-formats';

const MAX_REVISIONS_PER_SLIDE = 12;
const MAX_SCRIPT_REVISIONS_PER_SLIDE = 20;
const CHANGED_THROTTLE_MS = 400;
const MAX_HUB_IMAGE_BYTES = 20 * 1024 * 1024; // 20 MB

const HUB_IMAGE_MIMES: Record<string, string> = {
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  avif: 'image/avif',
  bmp: 'image/bmp',
};

function imageExtFromDataUrlSub(subRaw: string): string {
  const sub = subRaw.toLowerCase();
  if (sub === 'svg+xml') return 'svg';
  if (sub === 'jpeg' || sub === 'jpg') return 'jpg';
  if (sub === 'webp') return 'webp';
  if (sub === 'gif') return 'gif';
  if (sub === 'avif') return 'avif';
  if (sub === 'bmp' || sub === 'x-ms-bmp') return 'bmp';
  return 'png';
}

const HUB_TITLE_PREFIX_RE =
  /^(?:请)?(?:麻烦)?(?:帮我|替我)?(?:根据[^，,。]*[，,])?(?:准备|规划|制作|生成|梳理|写)(?:一份|一套|一个)?/;

export function deriveHubProjectTitle(
  prompt: string,
  attachments: Pick<StudioHubAttachment, 'kind' | 'name'>[] = [],
): string {
  const raw = (prompt || '').trim();
  const bookMatch = raw.match(/《([^》]{2,36})》/);
  if (bookMatch && bookMatch[1].trim().length >= 2) {
    return bookMatch[1].trim();
  }

  if (raw) {
    const stripped = raw.replace(HUB_TITLE_PREFIX_RE, '').trim();
    const firstClause = stripped
      .split(/[\n。！？；，,]/)
      .map((s) => s.replace(HUB_TITLE_PREFIX_RE, '').trim())
      .find((s) => s.length >= 2);
    if (firstClause && firstClause.length >= 2) {
      return firstClause.slice(0, 28).trim();
    }
  }

  const firstDocOrVideo =
    attachments.find((a) => a.kind === 'doc' && a.name.trim()) ??
    attachments.find((a) => a.kind === 'video' && a.name.trim());
  if (firstDocOrVideo) {
    const base = path.basename(firstDocOrVideo.name.trim()).replace(/\.[^.]+$/, '').trim();
    if (base) return base.slice(0, 28).trim();
  }

  return tr('新建演示方案');
}

function sanitizeImageSlug(name: string, fallback: string): string {
  const baseNoExt = path.basename(name || '').replace(/\.[^.]+$/, '');
  const slug = baseNoExt
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
    .toLowerCase();
  return slug || fallback;
}

function selectedPlaybookFields(id?: DeckPlaybookId | null) {
  if (id == null) return undefined;
  const playbookId = resolveValidPlaybookId(id);
  if (!playbookId) throw new Error(tr('所选文稿体裁已不可用，请输入 / 重新选择'));
  return { playbookId, playbookPinned: true, deliveryMode: getDeckPlaybook(playbookId).defaultDeliveryMode };
}

function newMsg(
  role: 'user' | 'assistant',
  text: string,
  extra?: Partial<
    Pick<
      StudioChatMessage,
      | 'kind'
      | 'trigger'
      | 'refTarget'
      | 'attachments'
      | 'engine'
      | 'steps'
      | 'todos'
      | 'startedAt'
      | 'finishedAt'
      | 'runStatus'
      | 'errorText'
      | 'usage'
    >
  >,
): StudioChatMessage {
  return {
    id: `m-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    role,
    createdAt: new Date().toISOString(),
    text,
    ...extra,
  };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

export interface PrepToStudioPatch {
  slideId?: string;
  slideIndex?: number;
  cards?: SlideCards;
  cardsEdited?: boolean;
  cardsBySlideId?: Record<string, { cards: SlideCards; edited?: boolean }>;
  budgetsBySlideId?: Record<string, number>;
  talkSec?: number;
  qaSec?: number;
  wikiId?: string | null;
}

export interface StudioServiceOptions {
  agentRunner?: typeof runStudioAgent;
  cardsRewriter?: typeof rewriteStudioSlideCards;
  deckScriptsGenerator?: typeof generateStudioDeckScripts;
  pdfExporter?: typeof exportStudioDeckPdf;
  scaffoldEnsurer?: typeof ensureDeckScaffold;
  deckSaver?: typeof saveDeck;
  projectSaver?: typeof saveStudioProject;
  assets?: AssetLibraryService;
}

const STUDIO_VIDEO_EXTS = new Set(['.mp4', '.m4v', '.webm', '.mov']);
const MAX_STUDIO_VIDEO_BYTES = 300 * 1024 * 1024;

/**
 * Atomically write a content-addressed video file via unique sibling `.tmp` + `rename()`,
 * skipping only when an existing file matches the exact expected byte length (so any truncated
 * leftover from a crash/ENOSPC never permanently poisons its SHA-256 filename).
 */
async function ensureContentAddressedVideoFile(
  source: { filePath: string; expectedSize: number } | { buffer: Buffer },
  outPath: string,
): Promise<boolean> {
  const expectedSize = 'buffer' in source ? source.buffer.length : source.expectedSize;
  const existing = await stat(outPath).catch(() => null);
  if (existing && existing.isFile() && existing.size === expectedSize && existing.size > 0) {
    return false;
  }
  await mkdir(path.dirname(outPath), { recursive: true });
  const tmpPath = `${outPath}.${process.pid}-${randomBytes(4).toString('hex')}.tmp`;
  try {
    if ('buffer' in source) {
      await writeFile(tmpPath, source.buffer);
    } else {
      await copyFile(source.filePath, tmpPath);
    }
    await rename(tmpPath, outPath);
    return true;
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

async function hashFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

interface TurnPreSnapshot {
  title: string;
  phase: StudioProject['phase'];
  outline?: StudioOutline;
  templateDraft?: StudioTemplateDraft;
  slides: StudioSlide[];
  checkReport?: DeckCheckReport;
}

interface TurnUndoSnapshot extends TurnPreSnapshot {
  messageId: string;
  changedSlides: number;
  mutatedSlideIds: string[];
  postTurnDeckVersion: number;
  postTurnStateRevision: number;
  headStyleChanged: boolean;
  templateDraftChanged: boolean;
  outlineStructureChanged: boolean;
  reverted: boolean;
}

function turnUndoBucketKey(projectId: string, sessionId?: string): string {
  return `${projectId}:${sessionId || 'default'}`;
}

function resolveChatChannel(
  project: Pick<StudioProject, 'kind'> | null | undefined,
  channel?: StudioChatChannel,
  activeStep?: StudioActiveStep,
): StudioChatChannel {
  if (project?.kind === 'template') return 'deck';
  if (channel) return normalizeChatChannel(channel);
  return activeStep === 'script' ? 'script' : 'deck';
}

function findMutatedSlideIdsBetween(before: StudioSlide[], after: StudioSlide[]): string[] {
  const beforeMap = new Map(before.map((s, idx) => [s.id, { idx, key: slideContentKey(s) }] as const));
  const afterMap = new Map(after.map((s, idx) => [s.id, { idx, key: slideContentKey(s) }] as const));
  const mutated = new Set<string>();
  for (const [id, cur] of afterMap.entries()) {
    const prev = beforeMap.get(id);
    if (!prev || prev.key !== cur.key || prev.idx !== cur.idx) {
      mutated.add(id);
    }
  }
  for (const id of beforeMap.keys()) {
    if (!afterMap.has(id)) {
      mutated.add(id);
    }
  }
  return [...mutated];
}

const MAX_TURN_UNDO_SNAPSHOTS = 8;
const MAX_GLOBAL_TURN_UNDO_SNAPSHOTS = 16;

function captureTurnPreSnapshot(project: StudioProject): TurnPreSnapshot {
  return {
    title: project.title,
    phase: project.phase,
    outline: project.outline ? (JSON.parse(JSON.stringify(project.outline)) as StudioOutline) : undefined,
    templateDraft: project.templateDraft
      ? (JSON.parse(JSON.stringify(project.templateDraft)) as StudioTemplateDraft)
      : undefined,
    slides: JSON.parse(JSON.stringify(project.slides)) as StudioSlide[],
    checkReport: project.checkReport ? (JSON.parse(JSON.stringify(project.checkReport)) as DeckCheckReport) : undefined,
  };
}

function slideContentKey(slide: StudioSlide): string {
  return JSON.stringify({
    layoutId: slide.layoutId,
    chapter: slide.chapter,
    title: slide.title,
    conclusion: slide.conclusion,
    status: slide.status,
    budgetSec: slide.budgetSec ?? null,
    skip: Boolean(slide.skip),
    sectionHtml: slide.sectionHtml,
    composition: slide.composition,
    showcase: slide.showcase,
    cards: slide.cards ?? null,
    templateMeta: slide.templateMeta ?? null,
  });
}

function countChangedSlidesBetween(before: StudioSlide[], after: StudioSlide[]): number {
  const beforeMap = new Map(before.map((s, idx) => [s.id, { idx, key: slideContentKey(s) }] as const));
  const afterMap = new Map(after.map((s, idx) => [s.id, { idx, key: slideContentKey(s) }] as const));
  let changed = 0;
  for (const [id, cur] of afterMap.entries()) {
    const prev = beforeMap.get(id);
    if (!prev || prev.key !== cur.key || prev.idx !== cur.idx) {
      changed += 1;
    }
  }
  for (const id of beforeMap.keys()) {
    if (!afterMap.has(id)) {
      changed += 1;
    }
  }
  return changed;
}

function inferSlideRevisionSource(reason: string): SlideRevisionSource {
  const r = reason || '';
  if (/回退|撤回|恢复|undo|restore|revert/i.test(r)) return 'restore';
  if (/Agent|助手|assistant|^AI (?:edit|slide rewrite|update)\b|^AI-generated$/i.test(r)) return 'agent';
  if (/\bAI\b|切换版式|切换整套风格|重配|生成|^layout ·|^change deck style|^shorten text$|generat/i.test(r)) return 'ai';
  return 'manual';
}

const REVISION_SUMMARY_CACHE_MAX = 256;
const slideRevisionSummaryCache = new Map<string, string>();
const SCRIPT_COUNTS_CACHE_MAX = 512;
const scriptCountsCache = new Map<string, ReturnType<typeof scriptCounts>>();
const scriptPreviewCache = new WeakMap<SlideCards, { script: string | undefined; headline: string | undefined; preview: string }>();

function buildSlideRevisionSummary(sectionHtml: string): string {
  const cached = slideRevisionSummaryCache.get(sectionHtml);
  if (cached !== undefined) {
    slideRevisionSummaryCache.delete(sectionHtml);
    slideRevisionSummaryCache.set(sectionHtml, cached);
    return cached;
  }
  const plain = extractSlidePlainText(sectionHtml).text.replace(/\s+/g, ' ').trim();
  const result = !plain ? '' : plain.length > 80 ? `${plain.slice(0, 80)}…` : plain;
  if (slideRevisionSummaryCache.size >= REVISION_SUMMARY_CACHE_MAX) {
    const oldest = slideRevisionSummaryCache.keys().next().value;
    if (oldest !== undefined) slideRevisionSummaryCache.delete(oldest);
  }
  slideRevisionSummaryCache.set(sectionHtml, result);
  return result;
}

function cachedScriptCounts(script: string): ReturnType<typeof scriptCounts> {
  const cached = scriptCountsCache.get(script);
  if (cached !== undefined) {
    scriptCountsCache.delete(script);
    scriptCountsCache.set(script, cached);
    return cached;
  }
  const counts = scriptCounts(script);
  if (scriptCountsCache.size >= SCRIPT_COUNTS_CACHE_MAX) {
    const oldest = scriptCountsCache.keys().next().value;
    if (oldest !== undefined) scriptCountsCache.delete(oldest);
  }
  scriptCountsCache.set(script, counts);
  return counts;
}

function hasNonEmptyScriptCards(cards?: SlideCards): boolean {
  if (!cards) return false;
  if (cards.verbatim?.script?.trim()) return true;
  if (cards.guidance?.headline?.trim()) return true;
  if ((cards.guidance?.flow ?? []).some((f) => f.trim())) return true;
  if ((cards.guidance?.keyFacts ?? []).some((k) => k.trim())) return true;
  if (cards.guidance?.transition?.trim()) return true;
  return false;
}

function buildScriptPreview(cards: SlideCards): string {
  const scriptVal = cards.verbatim?.script;
  const headlineVal = cards.guidance?.headline;
  const hit = scriptPreviewCache.get(cards);
  if (hit && hit.script === scriptVal && hit.headline === headlineVal) {
    return hit.preview;
  }
  const raw = normalizeScriptText(scriptVal || '')
    .replace(/\*\*/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  let preview: string;
  if (raw) {
    preview = raw.length > 140 ? `${raw.slice(0, 140)}…` : raw;
  } else {
    const headline = (headlineVal || '').trim();
    preview = headline.length > 140 ? `${headline.slice(0, 140)}…` : headline;
  }
  scriptPreviewCache.set(cards, { script: scriptVal, headline: headlineVal, preview });
  return preview;
}

const normalRunCompletion = Symbol('normal-run-completion');

export class StudioService extends EventEmitter {
  project: StudioProject | null = null;
  private projects: StudioProjectSummary[] = [];
  private running = false;
  private startingFromHub = false;
  private pendingHubChat: Promise<void> | null = null;
  private progress: StudioProgress | null = null;
  private activeTurn: StudioChatMessage | null = null;
  private activeTurnChannel: StudioChatChannel | null = null;
  private activeTurnSessionId: string | undefined = undefined;
  private lastTurnSnapshot: StudioChatMessage | null = null;
  private lastSettledMessage: StudioChatMessage | null = null;
  private activeTurnPreSnapshot: TurnPreSnapshot | null = null;
  private activeInterjectionInbox: StudioInterjectionInbox | null = null;
  private activeRunDone: Promise<void> | null = null;
  private abortController: AbortController | null = null;
  private changedTimer: ReturnType<typeof setTimeout> | null = null;
  private lastChangedAt = 0;
  private emitSeq = 0;
  private lastEmittedSeq = 0;
  private redoStacks = new Map<string, SlideRevision[]>();
  private turnUndoSnapshots = new Map<string, Map<string, TurnUndoSnapshot>>();
  private openProjectSeq = 0;
  private deletedProjectIds = new Set<string>();
  private assetMutationQueues = new Map<string, Promise<unknown>>();
  private pendingCreateProject: Promise<StudioProject> | null = null;
  private pendingVideoPosters = new Map<
    string,
    { projectId: string; videoId: string; posterRelPath: string; durationSec?: number }
  >();
  private readonly agentRunner: typeof runStudioAgent;
  private readonly cardsRewriter: typeof rewriteStudioSlideCards;
  private readonly hasCustomCardsRewriter: boolean;
  private readonly deckScriptsGenerator: typeof generateStudioDeckScripts;
  private readonly pdfExporter: typeof exportStudioDeckPdf;
  private readonly scaffoldEnsurer: typeof ensureDeckScaffold;
  private readonly deckSaver: typeof saveDeck;
  private readonly projectSaver: typeof saveStudioProject;
  private wiki: WikiService | null = null;
  private assets: AssetLibraryService | null = null;

  constructor(opts?: StudioServiceOptions) {
    super();
    this.agentRunner = opts?.agentRunner ?? runStudioAgent;
    this.cardsRewriter = opts?.cardsRewriter ?? rewriteStudioSlideCards;
    this.hasCustomCardsRewriter = Boolean(opts?.cardsRewriter);
    this.deckScriptsGenerator = opts?.deckScriptsGenerator ?? generateStudioDeckScripts;
    this.pdfExporter = opts?.pdfExporter ?? exportStudioDeckPdf;
    this.scaffoldEnsurer = opts?.scaffoldEnsurer ?? ensureDeckScaffold;
    this.deckSaver = opts?.deckSaver ?? saveDeck;
    this.projectSaver = opts?.projectSaver ?? saveStudioProject;
    this.assets = opts?.assets ?? null;
  }

  setWikiService(wiki: WikiService) {
    this.wiki = wiki;
  }

  setAssetLibraryService(assets: AssetLibraryService) {
    this.assets = assets;
  }

  get isBusy(): boolean {
    return this.running || this.startingFromHub;
  }

  async reloadAfterStorageCleanup(): Promise<void> {
    if (this.isBusy) return;
    const prevIds = new Set(this.projects.map((p) => p.id));
    if (this.project?.id) prevIds.add(this.project.id);
    await this.refreshProjects();
    const liveIds = new Set(this.projects.map((p) => p.id));
    for (const oldId of prevIds) {
      if (liveIds.has(oldId)) continue;
      invalidateStudioAgentSession(oldId);
      clearRedactedHtmlCache(oldId);
      for (const key of [...this.turnUndoSnapshots.keys()]) {
        if (key === oldId || key.startsWith(`${oldId}:`)) this.turnUndoSnapshots.delete(key);
      }
      for (const key of [...this.pendingVideoPosters.keys()]) {
        if (key.startsWith(`${oldId}:`)) this.pendingVideoPosters.delete(key);
      }
    }
    if (this.project) {
      const stillThere = liveIds.has(this.project.id) ? await loadStudioProject(this.project.id) : null;
      if (!stillThere || this.deletedProjectIds.has(this.project.id)) {
        this.redoStacks.clear();
        this.project = null;
      } else {
        this.project = stillThere;
      }
    }
    await this.emitChanged();
  }

  async setProjectWiki(wikiId: string | null): Promise<void> {
    if (this.refuseWhileRunning() || !this.project) return;
    await this.assignProjectWiki(this.project.id, wikiId);
  }

  async assignProjectWiki(studioId: string, wikiId: string | null): Promise<boolean> {
    if (this.deletedProjectIds.has(studioId)) return false;
    if (this.project?.id === studioId && this.refuseWhileRunning()) return false;
    return this.serializeProjectAssets(studioId, async () => {
      if (this.deletedProjectIds.has(studioId)) return false;
      const isCurrent = this.project?.id === studioId;
      if (isCurrent && this.refuseWhileRunning()) return false;
      const target = isCurrent ? this.project! : await loadStudioProject(studioId);
      if (!target || this.deletedProjectIds.has(studioId)) return false;
      const nextId = wikiId?.trim() || undefined;
      if (target.wikiId === nextId) return true;
      target.wikiId = nextId;
      invalidateStudioAgentSession(target.id);
      if (nextId) await this.wiki?.ensureBundle(nextId);
      if (this.deletedProjectIds.has(studioId)) return false;
      await saveStudioProject(target);

      // Keep linked Prep deck's project membership in sync too
      if (target.linkedDeckId) {
        const linked = await loadDeck(target.linkedDeckId).catch(() => null);
        if (linked && linked.wikiId !== nextId) {
          linked.wikiId = nextId;
          await saveDeck(linked);
        }
      }

      await this.refreshProjects();
      await this.emitChanged();
      return true;
    });
  }

  get isRunning(): boolean {
    return this.running;
  }

  async waitForIdle(): Promise<void> {
    if (this.pendingHubChat) {
      await this.pendingHubChat;
    }
    await this.activeRunDone;
  }

  async init(): Promise<void> {
    const seq = ++this.openProjectSeq;
    const { summaries, firstProject } = await listStudioProjectsWithNewestForEditing();
    if (seq !== this.openProjectSeq) return;
    this.projects = summaries;
    if (!this.project && this.projects.length > 0) {
      const loaded =
        firstProject && firstProject.id === this.projects[0].id
          ? firstProject
          : await loadStudioProject(this.projects[0].id, { forEditing: true });
      if (seq !== this.openProjectSeq || this.project) return;
      if (loaded && !this.deletedProjectIds.has(loaded.id)) {
        // App boot never launches background jobs. Keep the checkpoint for explicit resume.
        await this.prepareOpenedProject(loaded);
        if (seq !== this.openProjectSeq || this.project) return;
        this.project = loaded;
      }
    }
  }

  private async prepareOpenedProject(project: StudioProject, resume = false): Promise<void> {
    const restored = !resume && this.restoreInterruptedSlides(project);
    const migrated = await migrateChartPages(project);
    if (restored || migrated) await writeDeckHtmlFromProject(project);
  }

  private restoreInterruptedSlides(project: StudioProject): boolean {
    if (project.phase === 'generating') project.phase = project.slides.length ? 'ready' : 'outline';
    let restored = false;
    for (const [i, slide] of project.slides.entries()) {
      if (slide.status !== 'generating') continue;
      const previous = previousSlide(project, slide);
      if (previous.status === 'done') restored = true;
      else previous.status = 'error';
      previous.error = project.slideJob ? tr('上次页面生成中断，可点击继续生成或单页重试') : tr('上次页面生成未完成，请重新生成该页');
      project.slides[i] = previous;
    }
    return restored;
  }

  // The project list is read from disk only when projects are created, opened or deleted; the
  // open project's own entry is kept current from memory in state().
  private async refreshProjects(): Promise<void> {
    this.projects = await listStudioProjects();
  }

  private projectList(): StudioProjectSummary[] {
    const current = this.project;
    if (!current) return this.projects;
    const others = this.projects.filter((p) => p.id !== current.id);
    return [summarizeStudioProject(current), ...others].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  private projectView(project: StudioProject): StudioProjectView {
    const { revisions, scriptRevisions, brief, sessions: _sessions, ...rest } = project;
    const sessionSummaries = summarizeChatSessions(project);
    return {
      ...rest,
      slides: project.slides.map(s => slideView(s, project.brief)),
      brief: {
        background: brief.background,
        notes: brief.notes,
        files: brief.files.map((f) => ({ name: f.name, chars: f.chars })),
      },
      revisions: Object.fromEntries(
        Object.entries(revisions).map(([slideId, list]) => [
          slideId,
          list.map(({ revId, createdAt, reason, layoutId, source, summary, sectionHtml }) => ({
            revId,
            createdAt,
            reason,
            layoutId,
            source: source ?? inferSlideRevisionSource(reason),
            summary: summary ?? buildSlideRevisionSummary(sectionHtml),
          })),
        ]),
      ),
      ...(scriptRevisions && Object.keys(scriptRevisions).length > 0
        ? {
            scriptRevisions: Object.fromEntries(
              Object.entries(scriptRevisions)
                .filter(([, list]) => list.length > 0)
                .map(([slideId, list]): [string, SlideScriptRevisionMeta[]] => [
                  slideId,
                  list.map((rev) => ({
                    revId: rev.revId,
                    createdAt: rev.createdAt,
                    reason: rev.reason,
                    ...(rev.source ? { source: rev.source } : {}),
                    scriptPreview: buildScriptPreview(rev.cards),
                    ...cachedScriptCounts(rev.cards.verbatim?.script || ''),
                    ...(rev.cards.guidance?.headline ? { headline: rev.cards.guidance.headline } : {}),
                  })),
                ]),
            ),
          }
        : {}),
      redoCounts: Object.fromEntries(
        [...this.redoStacks.entries()]
          .filter(([, list]) => list.length > 0)
          .map(([slideId, list]) => [slideId, list.length]),
      ),
      ...(() => {
        const mergedEntries: Array<[string, { changedSlides: number; reverted?: true; diverged?: true }]> = [];
        const bucketKeys = [turnUndoBucketKey(project.id, project.activeSessionId)];
        if (project.activeScriptSessionId) {
          bucketKeys.push(turnUndoBucketKey(project.id, project.activeScriptSessionId));
        }
        for (const bk of bucketKeys) {
          const snapMap = this.turnUndoSnapshots.get(bk);
          if (!snapMap || snapMap.size === 0) continue;
          for (const [msgId, snap] of snapMap.entries()) {
            mergedEntries.push([
              msgId,
              {
                changedSlides: snap.changedSlides,
                ...(snap.reverted ? { reverted: true } : {}),
                ...(!snap.reverted &&
                ((project.deckVersion || 0) !== snap.postTurnDeckVersion ||
                  (project.stateRevision || 0) !== snap.postTurnStateRevision)
                  ? { diverged: true }
                  : {}),
              },
            ]);
          }
        }
        if (mergedEntries.length === 0) return {};
        return { undoableTurns: Object.fromEntries(mergedEntries) };
      })(),
      scriptMessages: [...getChannelMessages(project, 'script')],
      ...(sessionSummaries ? { sessions: sessionSummaries } : {}),
    };
  }

  async state(): Promise<StudioState> {
    const deckUrl =
      this.project && this.project.slides.length > 0 && existsSync(studioDeckHtmlPath(this.project.id))
        ? `studio://project/${this.project.id}/deck/index.html?v=${this.project.deckVersion || 1}`
        : null;
    const slots = this.project ? await readSlotsWithSidecar(this.project) : [];
    return {
      projects: this.projectList(),
      project: this.project ? this.projectView(this.project) : null,
      catalogs: listStyleCatalogs(),
      playbooks: listDeckPlaybookCatalogItems(),
      running: this.running,
      canInterject: Boolean(this.running && this.activeInterjectionInbox && !this.activeInterjectionInbox.isClosed),
      progress: this.progress,
      activeTurn: this.activeTurn,
      activeTurnChannel: this.activeTurnChannel,
      deckUrl,
      slots,
    };
  }

  private setActiveTurn(studioId: string, turn: StudioChatMessage | null, channel?: StudioChatChannel) {
    if (this.activeTurn === null && turn === null) return;
    const resolvedChannel = turn ? (channel ?? this.activeTurnChannel ?? 'deck') : null;
    this.activeTurn = turn;
    this.activeTurnChannel = resolvedChannel;
    if (turn) {
      // TurnRecorder already emits an immutable structural snapshot per tick; avoid redundant deep JSON clone.
      this.lastTurnSnapshot = turn;
    }
    this.emit('agent-turn', {
      studioId,
      message: turn,
      ...(resolvedChannel ? { channel: resolvedChannel } : {}),
    } satisfies StudioAgentTurnPayload);
  }

  private applyTurnRuntimeMeta(
    target: StudioChatMessage,
    source: StudioChatMessage | null | undefined,
    status: StudioRunStatus,
    fallbackStartedAt: number,
    errorText?: string,
  ): void {
    const now = Date.now();
    const settledSteps: StudioAgentStep[] | undefined = source?.steps?.map((s) => {
      if (s.kind === 'tool' && s.status === 'running') {
        return {
          ...s,
          status: 'error' as const,
          detail: errorText ? errorText.slice(0, 80) : s.detail || (status === 'stopped' ? tr('已停止') : tr('已中断')),
          finishedAt: s.finishedAt ?? now,
        };
      }
      if (s.kind === 'thinking' && !s.done) {
        return { ...s, done: true, finishedAt: s.finishedAt ?? now };
      }
      if (s.kind === 'text' && !s.finishedAt) {
        return { ...s, finishedAt: now };
      }
      return s;
    });
    const settledTodos: StudioAgentTodo[] | undefined = source?.todos?.map((td) =>
      td.status === 'in_progress' ? { ...td, finishedAt: td.finishedAt ?? now } : td,
    );

    if (source?.engine) target.engine = source.engine;
    if (settledSteps && settledSteps.length > 0) target.steps = settledSteps;
    if (settledTodos && settledTodos.length > 0) target.todos = settledTodos;
    target.startedAt = source?.startedAt ?? target.startedAt ?? fallbackStartedAt;
    target.finishedAt = source?.finishedAt ?? target.finishedAt ?? now;
    if (source?.usage) target.usage = source.usage;
    target.runStatus = status;
    target.streaming = false;
    if (errorText) {
      target.errorText = errorText;
    }
  }

  private async emitChanged() {
    if (this.changedTimer) {
      clearTimeout(this.changedTimer);
      this.changedTimer = null;
    }
    const seq = ++this.emitSeq;
    this.lastChangedAt = Date.now();
    const st = await this.state();
    // Guard against async out-of-order state() resolution overwriting a newer snapshot.
    if (seq < this.lastEmittedSeq) return;
    this.lastEmittedSeq = seq;
    this.emit('changed', st);
  }

  // Progress ticks during a task: the light progress event goes out every time, the full state at
  // most a few times a second, so the renderer still sees slides fill in without a flood of pushes.
  private scheduleChanged() {
    if (this.changedTimer) return;
    const wait = Math.max(0, CHANGED_THROTTLE_MS - (Date.now() - this.lastChangedAt));
    this.changedTimer = setTimeout(() => {
      this.changedTimer = null;
      void this.emitChanged();
    }, wait);
  }

  private setProgress(p: StudioProgress | null) {
    this.progress = p;
    const payload: StudioProgressState & { studioId?: string } = {
      running: this.running,
      progress: p,
      ...(this.project?.id ? { studioId: this.project.id } : {}),
    };
    this.emit('progress', payload);
  }

  private notify(kind: 'success' | 'info' | 'warning' | 'error', text: string) {
    this.emit('notice', { kind, text });
  }

  // Direct edits must not land while a task is running: the task holds references into
  // project.slides and would overwrite them or write into slides that were replaced. When the
  // edit came from the canvas, `resyncCanvas` reloads it so it shows what is really saved.
  // Patches the canvas with the sections just written, for edits that keep the slide count and the
  // visible <head> (styles). Other edits emit rail-reconciled without sections, which reloads it.
  private emitCanvasSync(project: StudioProject): void {
    this.emit('rail-reconciled', { studioId: project.id, sections: project.slides.map((s) => s.sectionHtml) });
  }

  private refuseWhileRunning(resyncCanvas = false): boolean {
    if (!this.running && !this.startingFromHub) return false;
    this.notify('warning', tr('正在执行生成任务，这次修改没有保存；请等任务完成或先点停止'));
    if (resyncCanvas && this.project) this.emit('rail-reconciled', { studioId: this.project.id });
    return true;
  }

  async suspendSlideJobOnQuit(timeoutMs = 5_000): Promise<void> {
    if (!this.running) return;
    const phase = this.project?.slideJob?.phase;
    if (phase === 'generating' || phase === 'checking') {
      this.abortController?.abort(suspendSlideJob);
    } else {
      this.stop();
    }
    const done = this.activeRunDone;
    if (!done) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        done,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, Math.max(0, timeoutMs));
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private stopRequested = false;

  stop(): void {
    this.stopRequested = true;
    if (this.activeInterjectionInbox) {
      this.activeInterjectionInbox.close();
    }
    if (this.abortController) {
      this.abortController.abort();
    }
    disposePptxExportWorker();
  }

  private async exclusive<T>(
    fn: (signal: AbortSignal) => Promise<T>,
    opts?: {
      agentTurn?: boolean;
      trigger?: 'chat' | 'generate-deck' | 'system';
      chatChannel?: StudioChatChannel;
      chatSessionId?: string;
      rethrow?: boolean;
      recordChatError?: boolean;
    },
  ): Promise<T | undefined> {
    if (this.running) {
      const busyMsg = tr('当前正在执行生成任务，可先点击停止后再试');
      this.notify('warning', busyMsg);
      if (opts?.rethrow) throw new Error(busyMsg);
      return undefined;
    }
    this.openProjectSeq += 1;
    this.running = true;
    this.stopRequested = false;
    this.lastTurnSnapshot = null;
    this.lastSettledMessage = null;
    const preTurnProject = this.project;
    const turnChannel: StudioChatChannel = resolveChatChannel(preTurnProject, opts?.chatChannel);
    this.activeTurnChannel = opts?.agentTurn ? turnChannel : null;
    this.activeTurnSessionId = opts?.chatSessionId;
    const preTurnSnapshot = opts?.agentTurn && preTurnProject ? captureTurnPreSnapshot(preTurnProject) : null;
    this.activeTurnPreSnapshot = preTurnSnapshot;
    const runStartedAt = Date.now();
    const ctrl = new AbortController();
    this.abortController = ctrl;
    let resolveRunDone!: () => void;
    this.activeRunDone = new Promise<void>((resolve) => {
      resolveRunDone = resolve;
    });
    const startProgress: StudioProgressState & { studioId?: string } = {
      running: true,
      progress: null,
      ...(preTurnProject?.id ? { studioId: preTurnProject.id } : {}),
    };
    this.emit('progress', startProgress);
    await this.emitChanged();
    try {
      return await fn(ctrl.signal);
    } catch (err) {
      if (ctrl.signal.reason === suspendSlideJob) {
        return undefined;
      }
      const snap = (this.activeTurn ?? this.lastTurnSnapshot) as StudioChatMessage | null;
      const settled = this.lastSettledMessage as StudioChatMessage | null;
      const resolvedChannel = this.activeTurnChannel ?? turnChannel;
      if (ctrl.signal.aborted || isAbortError(err)) {
        this.notify('info', tr('已停止当前任务'));
        if (preTurnProject && !this.deletedProjectIds.has(preTurnProject.id) && (opts?.agentTurn || snap)) {
          const channelMsgs = getChannelMessages(preTurnProject, resolvedChannel);
          let targetMsg: StudioChatMessage;
          if (settled && channelMsgs.includes(settled)) {
            this.applyTurnRuntimeMeta(settled, snap, 'stopped', runStartedAt);
            targetMsg = settled;
          } else {
            const partialText =
              snap?.text?.trim() || tr('已按指示停止当前 Agent 执行。已完成的部分已保留在工作区中。');
            const stoppedMsg = newMsg('assistant', partialText, {
              kind: 'chat',
              trigger: opts?.trigger ?? (opts?.agentTurn ? 'chat' : 'system'),
            });
            if (snap?.id) stoppedMsg.id = snap.id;
            this.applyTurnRuntimeMeta(stoppedMsg, snap, 'stopped', runStartedAt);
            this.appendMessageToChannel(preTurnProject, resolvedChannel, stoppedMsg);
            targetMsg = stoppedMsg;
          }
          await saveStudioProject(preTurnProject);
          if (preTurnSnapshot) {
            this.recordTurnUndoCheckpoint(preTurnProject, targetMsg.id, preTurnSnapshot, {
              interrupted: true,
              sessionId: this.activeTurnSessionId ?? getActiveChannelSessionId(preTurnProject, resolvedChannel),
            });
          }
        }
      } else {
        const msg = errorMessage(err);
        console.error('[studio]', err);
        this.notify('error', msg);
        const shouldRecordChatError = opts?.recordChatError ?? true;
        if (preTurnProject && !this.deletedProjectIds.has(preTurnProject.id) && shouldRecordChatError) {
          const channelMsgs = getChannelMessages(preTurnProject, resolvedChannel);
          let targetMsg: StudioChatMessage;
          if (settled && channelMsgs.includes(settled)) {
            settled.kind = 'error';
            this.applyTurnRuntimeMeta(settled, snap, 'error', runStartedAt, msg);
            targetMsg = settled;
          } else {
            const errMsgObj = newMsg('assistant', tr('执行遇到问题：{0}', msg), {
              kind: 'error',
              trigger: opts?.trigger ?? (opts?.agentTurn ? 'chat' : 'system'),
            });
            if (snap?.id) errMsgObj.id = snap.id;
            this.applyTurnRuntimeMeta(errMsgObj, snap, 'error', runStartedAt, msg);
            this.appendMessageToChannel(preTurnProject, resolvedChannel, errMsgObj);
            targetMsg = errMsgObj;
          }
          await saveStudioProject(preTurnProject);
          if (preTurnSnapshot) {
            this.recordTurnUndoCheckpoint(preTurnProject, targetMsg.id, preTurnSnapshot, {
              interrupted: true,
              sessionId: this.activeTurnSessionId ?? getActiveChannelSessionId(preTurnProject, resolvedChannel),
            });
          }
        }
        if (opts?.rethrow) throw err;
      }
      return undefined;
    } finally {
      if (!ctrl.signal.aborted) {
        ctrl.abort(normalRunCompletion);
      }
      if (this.activeInterjectionInbox) {
        this.activeInterjectionInbox.close();
        this.activeInterjectionInbox = null;
      }
      // Atomic settle handoff: clear activeTurn before emitChanged() so the renderer receives
      // { project.messages/scriptMessages: [..., settledReply], activeTurn: null } in one single state push
      // with zero unmount/disappear flicker!
      const hadActiveTurn = Boolean(this.activeTurn || this.activeTurnChannel);
      const activeTurnProjectId = preTurnProject?.id ?? this.project?.id ?? '';
      this.activeTurn = null;
      this.activeTurnChannel = null;
      this.activeTurnSessionId = undefined;
      this.lastTurnSnapshot = null;
      this.lastSettledMessage = null;
      this.activeTurnPreSnapshot = null;
      this.running = false;
      this.stopRequested = false;
      this.progress = null;
      this.abortController = null;
      this.activeRunDone = null;
      resolveRunDone();
      const endProgress: StudioProgressState & { studioId?: string } = {
        running: false,
        progress: null,
        ...(activeTurnProjectId || this.project?.id ? { studioId: activeTurnProjectId || this.project?.id } : {}),
      };
      this.emit('progress', endProgress);
      await this.emitChanged();
      if (hadActiveTurn) {
        this.emit('agent-turn', { studioId: activeTurnProjectId, message: null } satisfies StudioAgentTurnPayload);
      }
      if (this.pendingVideoPosters.size > 0 && this.project) {
        void this.flushPendingVideoPosters(this.project.id).catch(() => {});
      }
    }
  }

  private createAgentHost(
    project: StudioProject,
    preloadedVisibleRecords?: LibraryAssetRecord[],
  ): StudioAgentHost {
    const materializeForSlide = async (assetId: string) => {
      const mat = await this.materializeLibraryAssetToProject(project, assetId, { enforceScope: true });
      return mat ? { assetRelPath: mat.assetRelPath, asset: mat.asset } : null;
    };
    return {
      project,
      saveProject: () => saveStudioProject(project),
      commitChart: async (index, expected, next, reason, signal) => {
        await commitChartChange(project, index, expected, (draft, slide) => {
          if (this.project !== project) throw stale();
          this.pushRevision(draft, slide, reason, { source: 'agent', keepRedo: true });
          const os = draft.outline!.slides.find(o => o.id === slide.id);
          const meta = { title: next.title, conclusion: next.conclusion };
          if (os) {
            Object.assign(os, meta);
            slide.outlineSpecHash = slideOutlineSpecHash(draft.outline!.styleId, os, draft.outline!.playbookId);
          }
          Object.assign(slide, meta);
          updateSlideHtmlAndCheckStale(slide, next.sectionHtml);
          slide.composition = next.composition;
        }, signal);
        const slide = project.slides[index];
        this.redoStacks.delete(slide.id);
        this.emit('section-updated', { studioId: project.id, slideIndex: index, sectionHtml: slide.sectionHtml });
      },
      commitShowcase: async (index, expected, next, reason, signal) => {
        await commitShowcaseChange(project, index, expected, (draft, slide) => {
          if (this.project !== project) throw stale();
          this.pushRevision(draft, slide, reason, { source: 'agent', keepRedo: true });
          const os = draft.outline!.slides.find(o => o.id === slide.id);
          const meta = { title: next.title, conclusion: next.conclusion };
          if (os) {
            Object.assign(os, meta);
            slide.outlineSpecHash = slideOutlineSpecHash(draft.outline!.styleId, os, draft.outline!.playbookId);
          }
          Object.assign(slide, meta);
          updateSlideHtmlAndCheckStale(slide, next.sectionHtml);
          slide.showcase = next.showcase;
        }, signal);
        const slide = project.slides[index];
        this.redoStacks.delete(slide.id);
        this.emit('section-updated', { studioId: project.id, slideIndex: index, sectionHtml: slide.sectionHtml });
      },
      writeDeckAndSyncCanvas: async (mode, slideIndex) => {
        await writeDeckHtmlFromProject(project);
        if (mode === 'single' && typeof slideIndex === 'number' && project.slides[slideIndex]) {
          this.emit('section-updated', {
            studioId: project.id,
            slideIndex,
            sectionHtml: project.slides[slideIndex].sectionHtml,
          });
        } else if (mode === 'rail') {
          this.emitCanvasSync(project);
        } else {
          await this.emitChanged();
          this.emit('rail-reconciled', { studioId: project.id });
        }
      },
      pushRevision: (slide, reason) => this.pushRevision(project, slide, reason, { source: 'agent' }),
      pushScriptRevision: (slide, reason, source) => this.pushScriptRevision(project, slide, reason, source ?? 'agent'),
      focusSlide: (slideIndex) => {
        this.emit('focus-slide', { studioId: project.id, slideIndex } satisfies StudioFocusSlidePayload);
      },
      setProgress: (p) => this.setProgress(p),
      emitStateChanged: async () => {
        this.scheduleChanged();
      },
      inspectDeck: (opts) => inspectStudioDeck(project.id, opts),
      captureSlideScreenshot: (slideIndex, opts) => captureStudioSlideScreenshot(project.id, slideIndex, opts),
      captureSlideScreenshots: (slideIndices, opts) => captureStudioSlideScreenshots(project.id, slideIndices, opts),
      generateSlotImages: (slotIds, force, signal) =>
        this.runSlotImageBatch(project, slotIds, Boolean(force), signal ?? new AbortController().signal),
      generateDeckScripts: (opts, signal) =>
        this.runDeckScriptsGeneration(project, opts ?? {}, signal ?? new AbortController().signal),
      generateSingleSlideFromSpec: async (p) => {
        const wikiCtx =
          project.wikiId && this.wiki
            ? await this.wiki.getCardContext(
                project.wikiId,
                `${p.slideSpec.title} ${p.slideSpec.conclusion} ${p.slideSpec.pointsMarkdown}`,
              )
            : undefined;
        let route = p.route;
        if (route?.kind === 'missing' && route.recall && wikiCtx?.recalledBlock) {
          const target = project.slides.find(s => s.id === p.slideSpec.id);
          route = planSlideRoute(project, p.slideSpec, target && previousSlide(project, target), '', wikiCtx.recalledBlock);
        }
        const mediaVisionBlock = formatCachedMediaVisionContext(project);
        const visibleLibraryRecords =
          p.visibleLibraryRecords ?? (await this.resolveVisibleLibraryRecords(project));
        return generateStudioSlide({
          ...p,
          projectId: project.id,
          project,
          route,
          uploadedImages: p.uploadedImages ?? project.uploadedImages,
          visibleLibraryRecords,
          activeWikiId: project.wikiId ?? null,
          materializeAsset: materializeForSlide,
          resolveSlideAssets: (html, mode) => this.resolveAndMaterializeSlideHtml(project, html, mode),
          ...(wikiCtx?.stanceBlock ? { wikiStanceBlock: wikiCtx.stanceBlock } : {}),
          ...(wikiCtx?.recalledBlock ? { wikiRecalledBlock: wikiCtx.recalledBlock } : {}),
          ...(wikiCtx?.conflictBlock ? { wikiConflictBlock: wikiCtx.conflictBlock } : {}),
          ...(mediaVisionBlock ? { mediaVisionBlock } : {}),
        });
      },
      ...(resolveStudioAgentForChannel('deck').engine === 'antigravity-cli'
        ? {
            generateSlidesBatchFromSpecs: async (p: Omit<Parameters<typeof generateStudioSlidesMicroBatch>[0], 'projectId'>) => {
              const query = p.items.map((it) => `${it.slideSpec.title} ${it.slideSpec.conclusion}`).join(' ');
              const wikiCtx =
                project.wikiId && this.wiki ? await this.wiki.getCardContext(project.wikiId, query) : undefined;
              const mediaVisionBlock = formatCachedMediaVisionContext(project);
              const visibleLibraryRecords =
                p.visibleLibraryRecords ?? (await this.resolveVisibleLibraryRecords(project));
              return generateStudioSlidesMicroBatch({
                ...p,
                projectId: project.id,
                uploadedImages: p.uploadedImages ?? project.uploadedImages,
                visibleLibraryRecords,
                activeWikiId: project.wikiId ?? null,
                materializeAsset: materializeForSlide,
                resolveSlideAssets: (html, mode) => this.resolveAndMaterializeSlideHtml(project, html, mode),
                ...(wikiCtx?.stanceBlock ? { wikiStanceBlock: wikiCtx.stanceBlock } : {}),
                ...(wikiCtx?.recalledBlock ? { wikiRecalledBlock: wikiCtx.recalledBlock } : {}),
                ...(wikiCtx?.conflictBlock ? { wikiConflictBlock: wikiCtx.conflictBlock } : {}),
                ...(mediaVisionBlock ? { mediaVisionBlock } : {}),
              });
            },
            runSlidesMicroBatchSession: async (
              p: Omit<Parameters<typeof runStudioSlidesMicroBatchSession>[0], 'projectId'>,
            ) => {
              let wikiStanceBlock: string | undefined;
              const chunksWithWiki =
                project.wikiId && this.wiki
                  ? await Promise.all(
                      p.chunks.map(async (chunk) => {
                        const query = chunk.items.map((it) => `${it.slideSpec.title} ${it.slideSpec.conclusion}`).join(' ');
                        const wikiCtx = await this.wiki!.getCardContext(project.wikiId!, query);
                        if (!wikiStanceBlock && wikiCtx?.stanceBlock) {
                          wikiStanceBlock = wikiCtx.stanceBlock;
                        }
                        return {
                          ...chunk,
                          ...(wikiCtx?.recalledBlock ? { wikiRecalledBlock: wikiCtx.recalledBlock } : {}),
                          ...(wikiCtx?.conflictBlock ? { wikiConflictBlock: wikiCtx.conflictBlock } : {}),
                        };
                      }),
                    )
                  : p.chunks;
              const mediaVisionBlock = formatCachedMediaVisionContext(project);
              const visibleLibraryRecords =
                p.visibleLibraryRecords ?? (await this.resolveVisibleLibraryRecords(project));
              return runStudioSlidesMicroBatchSession({
                ...p,
                projectId: project.id,
                chunks: chunksWithWiki,
                uploadedImages: p.uploadedImages ?? project.uploadedImages,
                visibleLibraryRecords,
                activeWikiId: project.wikiId ?? null,
                materializeAsset: materializeForSlide,
                resolveSlideAssets: (html, mode) => this.resolveAndMaterializeSlideHtml(project, html, mode),
                ...(wikiStanceBlock ? { wikiStanceBlock } : {}),
                ...(mediaVisionBlock ? { mediaVisionBlock } : {}),
              });
            },
          }
        : {}),
      getVisibleLibraryRecords: () => this.resolveVisibleLibraryRecords(project),
      getVisibleLibraryRecordsSync: () =>
        this.assets
          ? this.assets.getVisibleRecordsForWiki(project.wikiId ?? null)
          : (preloadedVisibleRecords ?? []),
      searchAssetLibrary: (searchParams) => this.searchVisibleAssets(searchParams, project),
      inspectLibraryAssets: (inspectParams) =>
        this.inspectVisibleAssets(inspectParams, {
          project,
          engine: inspectParams.engine,
          signal: inspectParams.signal,
        }),
      resolveAndMaterializeSlideHtml: (html, mode) =>
        this.resolveAndMaterializeSlideHtml(project, html, mode),
      materializeLibraryAsset: materializeForSlide,
      getWikiPrefixSync: () => {
        if (!project.wikiId || !this.wiki) return '';
        return this.wiki.getStudioPrefixSync(project.wikiId);
      },
      readWikiPage: async (slug) =>
        this.wiki ? this.wiki.readPageForAgent(project.wikiId, slug) : tr('当前项目尚未关联知识库。'),
      searchWiki: async (queryOrQueries) =>
        this.wiki ? this.wiki.searchForAgent(project.wikiId, queryOrQueries) : tr('当前项目尚未关联知识库。'),
      readRawSource: async (sourceId, opts) =>
        this.wiki
          ? this.wiki.readRawSourceForAgent(project.wikiId, sourceId, opts)
          : { ok: false, content: '', error: tr('当前项目尚未关联知识库。') },
      inspectDesignSource: async (sourceId, pageNumber, includeScreenshot = true) => {
        const sources = project.designSources ?? [];
        const src =
          sources.find((s) => s.id === sourceId || s.name === sourceId) ??
          (sources.length === 1 ? sources[0] : undefined);
        if (!src) {
          return {
            output: {
              ok: false,
              error: tr('未找到设计源「{0}」，请先调用 list_design_sources 核对可用 ID。', sourceId),
            },
          };
        }
        const safePage = Math.max(1, Math.min(Math.max(1, src.pageCount), Math.round(pageNumber || 1)));
        const projDir = studioProjectDir(project.id);
        const absPath = safeResolveInside(projDir, src.relPath.split(/[\\/]+/));
        if (!absPath || !existsSync(absPath)) {
          return { output: { ok: false, error: tr('设计源文件已丢失或路径非法：{0}', src.name) } };
        }

        if (src.kind === 'pptx') {
          const parsed = await readPptxForStudio(absPath);
          const slide = parsed.slides[safePage - 1] ?? parsed.slides[0];
          return {
            output: {
              ok: true,
              sourceId: src.id,
              sourceName: src.name,
              kind: 'pptx',
              pageNumber: safePage,
              totalPages: Math.max(1, parsed.slides.length),
              pageTitle: slide?.title || tr('第 {0} 页', safePage),
              textExcerpt: slide?.text || '',
              speakerNotes: slide?.notes || '',
              extractedAssets: src.extractedAssets ?? [],
              hasVisualScreenshot: false,
            },
          };
        }

        if (src.kind === 'pdf') {
          const summary = src.pagesSummary?.find((p) => p.page === safePage);
          const base64Jpeg = await renderPdfPageJpeg(absPath, safePage);
          if (!base64Jpeg && !summary?.snippet?.trim()) {
            try {
              checkDesignPdfSize(src.name, (await stat(absPath)).size);
            } catch (err) {
              return { output: { ok: false, error: errorMessage(err) } };
            }
            return { output: { ok: false, error: tr('「{0}」第 {1} 页没有可读文字，页面图像读取失败，请重试或重新导入', src.name, safePage) } };
          }
          return {
            output: {
              ok: true,
              sourceId: src.id,
              sourceName: src.name,
              kind: 'pdf',
              pageNumber: safePage,
              totalPages: src.pageCount,
              pageTitle: summary?.title || tr('第 {0} 页', safePage),
              textExcerpt: summary?.snippet || '',
              hasVisualScreenshot: Boolean(base64Jpeg),
            },
            ...(base64Jpeg ? { image: { mimeType: 'image/jpeg', data: base64Jpeg } } : {}),
          };
        }

        const pageCode = await readHtmlDesignSourcePage(projDir, src, safePage);
        let screenshot: { mimeType: string; data: string } | undefined;
        if (includeScreenshot) {
          try {
            const shot = await captureHtmlDesignSourceScreenshot(project.id, src, safePage);
            screenshot = { mimeType: shot.mimeType, data: shot.base64Jpeg };
          } catch (err) {
            console.warn('[studio] html design source screenshot fallback to code-only:', err);
          }
        }
        return {
          output: {
            ok: true,
            sourceId: src.id,
            sourceName: src.name,
            kind: 'html',
            isClaudeDesign: Boolean(src.isClaudeDesign),
            pageNumber: pageCode.page,
            totalPages: pageCode.totalPages,
            headCss: pageCode.headCss,
            sectionHtml: pageCode.sectionHtml,
            truncated: pageCode.truncated,
            extractedAssets: src.extractedAssets ?? [],
            hasVisualScreenshot: Boolean(screenshot),
          },
          ...(screenshot ? { image: screenshot } : {}),
        };
      },
      generateTemplateLayout: (p) => generateTemplateLayoutSection(p),
      publishTemplate: () => this.publishTemplateInternal(project),
    };
  }

  // A generation that was stopped or failed must not leave the project half made. Slides it never
  // finished get their earlier content back when this was a regeneration; a first run keeps what
  // it finished (the rest marked as not generated), or returns to the outline if it finished none.
  private async settleInterruptedGeneration(
    project: StudioProject,
    previous: Map<string, StudioSlide>,
    total: number,
    aborted: boolean,
    channel: StudioChatChannel = 'deck',
  ): Promise<void> {
    try {
      const generated = project.slides.filter((s) => s.status === 'done').length;
      let restored = 0;
      let missing = 0;
      project.slides = project.slides.map((s) => {
        if (s.status === 'done') return s;
        const prev = previous.get(s.id);
        if (prev?.status === 'done') {
          restored += 1;
          return prev;
        }
        missing += 1;
        return { ...s, status: 'error', error: aborted ? tr('生成已停止，这一页还没有生成') : s.error || tr('生成中断') };
      });
      if (generated === 0 && restored === 0) project.slides = [];
      project.phase = project.slides.length > 0 ? 'ready' : 'outline';

      const parts = [tr('{0}：完成 {1} / {2} 页', aborted ? tr('已停止生成') : tr('生成中断'), generated, total)];
      if (restored > 0) parts.push(tr('{0} 页保留了原来的内容', restored));
      if (missing > 0 && project.slides.length > 0) parts.push(tr('{0} 页还没有生成，可按大纲重新生成', missing));
      if (generated === total) parts.push(tr('版面自检没有跑完，可在顶部「版面自检」重新检查'));
      const now = Date.now();
      const settled = newMsg('assistant', uiLocale() === 'en' ? parts.join(' · ') : `${parts.join('，')}。`, {
        startedAt: now,
        finishedAt: now,
        runStatus: aborted ? 'stopped' : 'error',
      });
      this.lastSettledMessage = settled;
      this.appendMessageToChannel(project, channel, settled);

      await writeDeckHtmlFromProject(project);
      this.emit('rail-reconciled', { studioId: project.id });
    } catch (err) {
      console.error('[studio] could not settle an interrupted generation', err);
    }
  }

  private recordTurnUndoCheckpoint(
    project: StudioProject,
    messageId: string,
    pre: TurnPreSnapshot | null,
    opts?: { interrupted?: boolean; sessionId?: string },
  ): void {
    if (!pre || !messageId) return;
    const mutatedSlideIds = findMutatedSlideIdsBetween(pre.slides, project.slides);
    const changedSlides = mutatedSlideIds.length;
    const outlineChanged =
      JSON.stringify(pre.outline ?? null) !== JSON.stringify(project.outline ?? null);
    const templateDraftChanged =
      JSON.stringify(pre.templateDraft ?? null) !== JSON.stringify(project.templateDraft ?? null);
    const themeOverridesChanged =
      JSON.stringify(pre.outline?.themeOverrides ?? null) !== JSON.stringify(project.outline?.themeOverrides ?? null) ||
      JSON.stringify(pre.templateDraft?.themeOverrides ?? null) !== JSON.stringify(project.templateDraft?.themeOverrides ?? null);
    const titleChanged = pre.title !== project.title;

    // On a clean successful turn from an empty project (no pre-existing slides/outline/templateDraft),
    // initial creation is expected output rather than a modification to undo; when interrupted/failed
    // or editing existing content, always record an undo checkpoint whenever anything was mutated.
    const hadPreContent =
      pre.slides.length > 0 || Boolean(pre.outline) || Boolean(pre.templateDraft);
    if (!hadPreContent && !opts?.interrupted) return;

    const hasMutation =
      changedSlides > 0 ||
      templateDraftChanged ||
      themeOverridesChanged ||
      (outlineChanged && (Boolean(pre.outline) || Boolean(opts?.interrupted))) ||
      (titleChanged && (pre.slides.length > 0 || Boolean(opts?.interrupted)));
    if (!hasMutation) return;

    const headStyleChanged =
      pre.outline?.styleId !== project.outline?.styleId ||
      themeOverridesChanged ||
      pre.templateDraft?.pageBg !== project.templateDraft?.pageBg ||
      pre.templateDraft?.accentColor !== project.templateDraft?.accentColor;
    const preOutlineMeta = pre.outline ? { ...pre.outline, slides: undefined } : null;
    const curOutlineMeta = project.outline ? { ...project.outline, slides: undefined } : null;
    const preOutlineIds = (pre.outline?.slides ?? []).map((s) => s.id).join(',');
    const curOutlineIds = (project.outline?.slides ?? []).map((s) => s.id).join(',');
    const outlineStructureChanged =
      JSON.stringify(preOutlineMeta) !== JSON.stringify(curOutlineMeta) ||
      preOutlineIds !== curOutlineIds;

    const bucketKey = turnUndoBucketKey(project.id, opts?.sessionId ?? project.activeSessionId);
    let map = this.turnUndoSnapshots.get(bucketKey);
    if (map) {
      // Refresh bucket LRU recency
      this.turnUndoSnapshots.delete(bucketKey);
    } else {
      map = new Map<string, TurnUndoSnapshot>();
    }
    this.turnUndoSnapshots.set(bucketKey, map);
    if (map.has(messageId)) {
      map.delete(messageId);
    }
    map.set(messageId, {
      ...pre,
      messageId,
      changedSlides,
      mutatedSlideIds,
      postTurnDeckVersion: project.deckVersion || 0,
      postTurnStateRevision: project.stateRevision || 0,
      headStyleChanged,
      templateDraftChanged,
      outlineStructureChanged,
      reverted: false,
    });
    while (map.size > MAX_TURN_UNDO_SNAPSHOTS) {
      const oldestKey = map.keys().next().value;
      if (oldestKey !== undefined) map.delete(oldestKey);
      else break;
    }
    // Enforce global LRU cap across all (projectId, sessionId) buckets so switching projects/sessions
    // cannot accumulate unbounded deep-cloned StudioProject snapshots in main-process heap.
    let totalSnapshots = 0;
    for (const m of this.turnUndoSnapshots.values()) totalSnapshots += m.size;
    while (totalSnapshots > MAX_GLOBAL_TURN_UNDO_SNAPSHOTS) {
      const oldestBucketEntry = this.turnUndoSnapshots.entries().next().value as
        | [string, Map<string, TurnUndoSnapshot>]
        | undefined;
      if (!oldestBucketEntry) break;
      const [oldestBucketKey, oldestBucket] = oldestBucketEntry;
      const oldestSnapKey = oldestBucket.keys().next().value;
      if (oldestSnapKey !== undefined) {
        oldestBucket.delete(oldestSnapKey);
        totalSnapshots -= 1;
      }
      if (oldestBucket.size === 0) {
        this.turnUndoSnapshots.delete(oldestBucketKey);
      }
    }
  }

  private pushRevision(
    project: StudioProject,
    slide: StudioSlide,
    reason: string,
    opts?: { keepRedo?: boolean; slotSidecar?: Record<string, unknown | null>; source?: SlideRevisionSource },
  ) {
    if (!slide.sectionHtml) return;
    const list = project.revisions[slide.id] ?? [];
    const last = list[list.length - 1];
    const hasSidecar = Boolean(opts?.slotSidecar && Object.keys(opts.slotSidecar).length > 0);
    const sameHtml = last?.sectionHtml === slide.sectionHtml &&
      JSON.stringify(last.composition) === JSON.stringify(slide.composition) &&
      JSON.stringify(last.showcase) === JSON.stringify(slide.showcase);
    if (last && sameHtml && !hasSidecar) return;
    if (!opts?.keepRedo) {
      this.redoStacks.delete(slide.id);
    }
    // Coalesce rapid inline typing snapshots within 10s
    if (
      matchesMessage(reason, '画布内联改字') &&
      last &&
      matchesMessage(last.reason, '画布内联改字') &&
      Date.now() - new Date(last.createdAt).getTime() < 10_000
    ) {
      return;
    }
    const resolvedSource = opts?.source ?? inferSlideRevisionSource(reason);
    const rev: SlideRevision = {
      revId: `r-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
      createdAt: new Date().toISOString(),
      reason,
      source: resolvedSource,
      summary: buildSlideRevisionSummary(slide.sectionHtml),
      ...revisionFields(slide),
      layoutId: slide.layoutId,
      sectionHtml: slide.sectionHtml,
      cards: slide.cards ? JSON.parse(JSON.stringify(slide.cards)) : undefined,
      ...(hasSidecar ? { slotSidecar: JSON.parse(JSON.stringify(opts!.slotSidecar)) } : {}),
    };
    list.push(rev);
    if (list.length > MAX_REVISIONS_PER_SLIDE) list.splice(0, list.length - MAX_REVISIONS_PER_SLIDE);
    project.revisions[slide.id] = list;
  }

  private pushScriptRevision(
    project: StudioProject,
    slide: StudioSlide,
    reason: string,
    source: SlideScriptRevisionSource = 'manual',
  ) {
    if (!hasNonEmptyScriptCards(slide.cards)) return;
    if (!project.scriptRevisions) project.scriptRevisions = {};
    const list = project.scriptRevisions[slide.id] ?? [];
    const last = list[list.length - 1];
    const serialized = JSON.stringify(slide.cards);
    if (last && JSON.stringify(last.cards) === serialized) return;
    const rev: SlideScriptRevision = {
      revId: `sr-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
      createdAt: new Date().toISOString(),
      reason: reason.trim().slice(0, 40) || tr('讲稿修订'),
      source,
      cards: JSON.parse(serialized) as SlideCards,
      cardsEdited: slide.cardsEdited,
    };
    list.push(rev);
    if (list.length > MAX_SCRIPT_REVISIONS_PER_SLIDE) {
      list.splice(0, list.length - MAX_SCRIPT_REVISIONS_PER_SLIDE);
    }
    project.scriptRevisions[slide.id] = list;
  }

  // ── Project CRUD & Brief Materials ──────────────────────────────────────────

  async createProject(title = tr('新建演示方案'), styleId: PptStyleId = 'cobalt-white'): Promise<StudioProject> {
    if (this.refuseWhileRunning()) {
      throw new Error(tr('正在执行生成任务，请等任务完成或先点停止'));
    }
    this.openProjectSeq += 1;
    const id = newStudioId();
    this.deletedProjectIds.delete(id);
    clearStudioProjectDeleted(id);
    const now = new Date().toISOString();
    const project: StudioProject = {
      id,
      title: title.trim() || tr('新建演示方案'),
      phase: 'intake',
      createdAt: now,
      updatedAt: now,
      deckVersion: 0,
      brief: { background: '', notes: '', files: [] },
      outline: {
        projectName: title.trim() || tr('新建演示方案'),
        audience: '',
        positioning: '',
        coreBase: '',
        boundaries: [],
        styleId: resolveValidStyleId(styleId) ?? 'cobalt-white',
        brandName: '',
        talkSec: 900,
        qaSec: 600,
        slides: [],
      },
      slides: [],
      messages: [
        newMsg(
          'assistant',
          tr('欢迎来到 **PPT 创作坊**！你可以拖入业务文档（`.md` / `.docx` / `.pdf` / `.txt`），或者直接告诉我汇报主题、听众与时长，我会先为你梳理一份**版式就绪大纲**，确认后再一键生成 1920×1080 演示文稿与隐身提词卡。'),
        ),
      ],
      revisions: {},
    };
    await ensureDeckScaffold(id, project.outline!.styleId);
    await saveStudioProject(project);
    this.openProjectSeq += 1;
    this.redoStacks.clear();
    this.project = project;
    await this.refreshProjects();
    await this.emitChanged();
    return project;
  }

  async openProject(id: string): Promise<boolean> {
    if (this.running || this.startingFromHub || this.deletedProjectIds.has(id)) return false;
    const seq = ++this.openProjectSeq;
    const loaded = await loadStudioProject(id, { forEditing: true });
    if (seq !== this.openProjectSeq || this.running || this.startingFromHub || this.deletedProjectIds.has(id)) {
      return false;
    }
    if (!loaded) {
      this.notify('error', tr('未找到该创作坊项目'));
      return false;
    }
    const pendingJob = loaded.slideJob?.phase === 'generating' || loaded.slideJob?.phase === 'checking';
    const resume = pendingJob && resolveStudioAgentForChannel('deck').engine === 'antigravity-cli';
    await this.prepareOpenedProject(loaded, resume);
    if (seq !== this.openProjectSeq || this.running || this.startingFromHub || this.deletedProjectIds.has(id)) {
      return false;
    }
    await this.refreshProjects();
    if (seq !== this.openProjectSeq || this.running || this.startingFromHub || this.deletedProjectIds.has(id)) {
      return false;
    }
    this.redoStacks.clear();
    this.project = loaded;
    if (resume) void this.generateDeck(true).catch(err => this.notify('error', errorMessage(err)));
    else if (pendingJob) this.notify('info', tr('此项目有未完成的 agy 任务，切回 Antigravity 后重新打开项目即可续跑。'));
    await this.emitChanged();
    return true;
  }

  async renameProject(id: string, title: string): Promise<void> {
    if (this.refuseWhileRunning() || this.deletedProjectIds.has(id)) return;
    const nextTitle = (title || '').trim();
    if (!nextTitle) return;
    await this.serializeProjectAssets(id, async () => {
      if (this.refuseWhileRunning() || this.deletedProjectIds.has(id)) return;
      const isCurrent = this.project?.id === id;
      const target = isCurrent ? this.project : await loadStudioProject(id);
      if (!target || this.deletedProjectIds.has(id)) {
        if (!this.deletedProjectIds.has(id)) this.notify('error', tr('未找到该创作坊项目'));
        return;
      }
      target.title = nextTitle;
      if (target.outline) {
        target.outline.projectName = nextTitle;
      }
      if (target.slides.length > 0) {
        await writeDeckHtmlFromProject(target);
        if (isCurrent) {
          this.emitCanvasSync(target);
        }
      } else {
        await saveStudioProject(target);
      }
      await this.refreshProjects();
      await this.emitChanged();
    });
  }

  async inspectHubPaths(filePaths: string[]): Promise<StudioHubAttachment[]> {
    if (!Array.isArray(filePaths) || filePaths.length === 0) return [];
    const attachments: StudioHubAttachment[] = [];
    const unsupported: string[] = [];

    for (let i = 0; i < filePaths.length; i++) {
      const fp = String(filePaths[i] || '').trim();
      if (!fp) continue;
      const name = path.basename(fp);
      const ext = path.extname(fp).replace(/^\./, '').toLowerCase();

      if (HUB_IMAGE_EXTENSIONS.includes(ext)) {
        const st = await stat(fp).catch(() => null);
        if (!st || !st.isFile()) {
          unsupported.push(name);
          continue;
        }
        if (st.size > MAX_HUB_IMAGE_BYTES) {
          this.notify('warning', tr('图片超过 20MB 已跳过：{0}', name));
          continue;
        }
        try {
          const buf = await readFile(fp);
          const mime = HUB_IMAGE_MIMES[ext] || 'image/png';
          const dataUrl = `data:${mime};base64,${buf.toString('base64')}`;
          attachments.push({
            id: `att-${Date.now().toString(36)}-${i}-${Math.random().toString(36).slice(2, 6)}`,
            kind: 'image',
            name,
            filePath: fp,
            sizeBytes: st.size,
            dataUrl,
          });
        } catch (err) {
          this.notify('warning', tr('读取图片失败已跳过（{0}）：{1}', name, errorMessage(err)));
        }
        continue;
      }

      if (HUB_VIDEO_EXTENSIONS.includes(ext)) {
        const st = await stat(fp).catch(() => null);
        if (!st || !st.isFile()) {
          unsupported.push(name);
          continue;
        }
        if (st.size <= 0) {
          this.notify('warning', tr('视频文件为空已跳过：{0}', name));
          continue;
        }
        if (st.size > MAX_STUDIO_VIDEO_BYTES) {
          this.notify('warning', tr('视频超过 300MB 已跳过：{0}', name));
          continue;
        }
        attachments.push({
          id: `att-${Date.now().toString(36)}-${i}-${Math.random().toString(36).slice(2, 6)}`,
          kind: 'video',
          name,
          filePath: fp,
          sizeBytes: st.size,
        });
        continue;
      }

      if (HUB_DOC_EXTENSIONS.includes(ext)) {
        const st = await stat(fp).catch(() => null);
        if (!st || !st.isFile()) {
          unsupported.push(name);
          continue;
        }
        attachments.push({
          id: `att-${Date.now().toString(36)}-${i}-${Math.random().toString(36).slice(2, 6)}`,
          kind: 'doc',
          name,
          filePath: fp,
          sizeBytes: st.size,
        });
        continue;
      }

      unsupported.push(name);
    }

    if (unsupported.length > 0) {
      this.notify('warning', tr('不支持的文件格式已跳过：{0}', unsupported.join(tr('、'))));
    }
    return attachments;
  }

  async startFromHub(params: StudioStartFromHubParams): Promise<{ projectId: string } | null> {
    if (this.startingFromHub || this.refuseWhileRunning()) return null;
    this.startingFromHub = true;
    this.openProjectSeq += 1;

    let project: StudioProject;
    let isTemplate = false;
    let cleanedPrompt = (params.prompt || '').trim();
    let initialMessageAttachments: StudioMessageAttachment[] = [];
    let hubResolvedAssetRefs: StudioAssetRef[] | undefined;
    try {
      const attachments = Array.isArray(params.attachments) ? params.attachments : [];
      const explicitAssetRefs = Array.isArray(params.assetRefs) ? params.assetRefs : [];
      const slash = parseTemplateSlashCommand(cleanedPrompt);
      isTemplate = params.kind === 'template' || slash.isTemplate;
      if (slash.isTemplate) {
        cleanedPrompt = slash.body;
      }
      if (!cleanedPrompt && !attachments.length && !explicitAssetRefs.length) return null;
      const styleId: PptStyleId = resolveValidStyleId(params.styleId) ?? 'cobalt-white';
      const title = isTemplate
        ? deriveHubProjectTitle(cleanedPrompt, attachments).replace(/PPT模板|模板/g, '').trim() || tr('新建自定义模板')
        : deriveHubProjectTitle(cleanedPrompt, attachments);
      const id = newStudioId();
      this.deletedProjectIds.delete(id);
      clearStudioProjectDeleted(id);
      const now = new Date().toISOString();

      project = {
        id,
        ...(isTemplate ? { kind: 'template' as const } : {}),
        title,
        phase: 'intake',
        createdAt: now,
        updatedAt: now,
        deckVersion: 0,
        brief: { background: '', notes: '', files: [] },
        ...(!isTemplate && params.wikiId?.trim() ? { wikiId: params.wikiId.trim() } : {}),
        ...(isTemplate
          ? {
              designSources: [],
              templateDraft: {
                name: title,
                vibe: tr('正在分析设计系统…'),
                suitableFor: tr('通用汇报与方案展示'),
                accentColor: '#1A56C2',
                pageBg: '#FFFFFF',
                palette: ['#1A56C2', '#FFFFFF'],
                dnaSummary: '',
                styleMd: '',
                shellHtml: '',
                sampleTextTokens: ['品牌名称', 'BRAND NAME', '智能运营平台'],
                keepTextTokens: ['目录', 'CONTENTS', 'THANK YOU'],
                ...(params.extractPlaybook ? { extractPlaybookRequested: true } : {}),
              },
            }
          : {
              outline: {
                projectName: title,
                ...selectedPlaybookFields(params.playbookId),
                audience: '',
                positioning: '',
                coreBase: '',
                boundaries: [],
                styleId,
                brandName: '',
                talkSec: 900,
                qaSec: 600,
                slides: [],
              },
            }),
        slides: [],
        messages: [],
        revisions: {},
      };

      await ensureDeckScaffold(id, styleId, { skipStyleAssets: isTemplate });

      const allHubAssetNames = this.collectTurnAssetNames({
        assetRefs: explicitAssetRefs,
        attachments,
      });
      const resolvedExplicitRefs: StudioAssetRef[] = explicitAssetRefs.map((r) => ({
        ...r,
        roleHint:
          r.roleHint ??
          this.inferRoleHintForAssetRef(cleanedPrompt, r.assetId, r.name, allHubAssetNames),
      }));
      const explicitRoleByAssetId = new Map<string, 'mandatory' | 'reference'>();
      for (const ref of resolvedExplicitRefs) {
        if (ref?.assetId && ref.roleHint) {
          explicitRoleByAssetId.set(ref.assetId, ref.roleHint);
        }
      }

      initialMessageAttachments = await this.ingestAttachmentsIntoProject(project, attachments, {
        promptText: cleanedPrompt,
        explicitRoleByAssetId,
        allAssetNames: allHubAssetNames,
      });
      const alreadyMaterializedAssetIds = new Set<string>();
      for (const att of initialMessageAttachments) {
        if (!att.assetId) continue;
        alreadyMaterializedAssetIds.add(att.assetId);
        const role =
          explicitRoleByAssetId.get(att.assetId) ??
          this.inferRoleHintForAssetRef(cleanedPrompt, att.assetId, att.name, allHubAssetNames);
        explicitRoleByAssetId.set(att.assetId, role);
        if (role === 'reference') {
          this.recordProjectReferenceAsset(project, att.assetId, att.assetRelPath);
        }
      }
      for (const ref of resolvedExplicitRefs) {
        if (!ref?.assetId || alreadyMaterializedAssetIds.has(ref.assetId)) continue;
        const mat = await this.materializeLibraryAssetToProject(project, ref.assetId, {
          roleHint: ref.roleHint,
        });
        if (!mat) continue;
        alreadyMaterializedAssetIds.add(mat.asset.id);
        if (ref.roleHint === 'reference') {
          this.recordProjectReferenceAsset(project, mat.asset.id, mat.assetRelPath);
        } else if (mat.asset.kind === 'logo' && project.outline) {
          this.bindLogoAssetToOutlineIfEmpty(project.outline, mat.asset.logoVariant, mat.assetRelPath);
        }
        initialMessageAttachments.push({
          id: mat.uploadedImage.id,
          kind: 'image',
          name: mat.asset.name,
          sizeBytes: mat.asset.sizeBytes,
          assetRelPath: mat.assetRelPath,
          assetId: mat.asset.id,
          assetKind: mat.asset.kind,
          assetScope: mat.asset.scope,
        });
      }
      const resolvedHubRefsList: StudioAssetRef[] = [];
      const seenHubRefIds = new Set<string>();
      for (const ref of resolvedExplicitRefs) {
        if (!ref?.assetId || seenHubRefIds.has(ref.assetId)) continue;
        seenHubRefIds.add(ref.assetId);
        resolvedHubRefsList.push(ref);
      }
      for (const att of initialMessageAttachments) {
        if (!att.assetId || seenHubRefIds.has(att.assetId)) continue;
        seenHubRefIds.add(att.assetId);
        resolvedHubRefsList.push({
          assetId: att.assetId,
          name: att.name,
          kind: att.assetKind ?? 'product',
          scope: att.assetScope ?? 'global',
          roleHint:
            explicitRoleByAssetId.get(att.assetId) ??
            this.inferRoleHintForAssetRef(cleanedPrompt, att.assetId, att.name, allHubAssetNames),
        });
      }
      if (resolvedHubRefsList.length > 0) {
        hubResolvedAssetRefs = resolvedHubRefsList;
      }
      if (!isTemplate && params.useBrandDefaults) {
        await this.applyBrandDefaultsToProject(project);
      }
      // The Hub clears its draft as soon as it receives a project ID.
      if (attachments.length && !initialMessageAttachments.length && !explicitAssetRefs.length) {
        await discardStudioDraft(id);
        return null;
      }

      await saveStudioProject(project);
      this.openProjectSeq += 1;
      this.redoStacks.clear();
      this.project = project;
      await this.refreshProjects();
      await this.emitChanged();
    } finally {
      this.startingFromHub = false;
    }

    const effectivePrompt =
      cleanedPrompt ||
      (isTemplate
        ? tr('请深入分析我导入的设计文档，提取完整设计系统（色板、字号、页框、组件与配图语言），制作一套包含 10～14 个完整版式的 PPT 模板并进行 1920×1080 版面质检。')
        : tr('请根据我上传的参考资料，制作完整的演示文稿 PPT。'));
    let hubTask!: Promise<void>;
    hubTask = this.sendChat({
      prompt: effectivePrompt,
      preferredStyleId: project.outline?.styleId,
      ...(initialMessageAttachments.length > 0 ? { messageAttachments: initialMessageAttachments } : {}),
      ...(hubResolvedAssetRefs && hubResolvedAssetRefs.length > 0 ? { assetRefs: hubResolvedAssetRefs } : {}),
      ...(params.useBrandDefaults ? { useBrandDefaults: true } : {}),
      ...(params.webSearch ? { webSearch: true } : {}),
    })
      .catch((err) => {
        console.error('[studio] background hub chat failed:', err);
      })
      .finally(() => {
        if (this.pendingHubChat === hubTask) {
          this.pendingHubChat = null;
        }
      });
    this.pendingHubChat = hubTask;

    return { projectId: project.id };
  }

  // ── Custom PPT Template Library & Authoring ─────────────────────────────────

  getStyleDetail(styleId: PptStyleId): StyleDetail | null {
    return readStyleDetail(styleId);
  }

  async startTemplateProject(params: {
    filePaths?: string[];
    prompt?: string;
    autoRunAgent?: boolean;
    extractPlaybook?: boolean;
  }): Promise<{ projectId: string } | null> {
    if (this.startingFromHub || this.refuseWhileRunning()) return null;
    const files = (params.filePaths ?? []).map((p) => String(p || '').trim()).filter(Boolean);
    const extractPlaybook = Boolean(params.extractPlaybook);
    const attachments: StudioHubAttachment[] = files.map((fp, idx) => ({
      id: `tpl-src-${Date.now().toString(36)}-${idx}`,
      kind: 'doc',
      name: path.basename(fp),
      filePath: fp,
    }));

    if (params.autoRunAgent === false) {
      this.startingFromHub = true;
      this.openProjectSeq += 1;
      try {
        const id = newStudioId();
        this.deletedProjectIds.delete(id);
        clearStudioProjectDeleted(id);
        const now = new Date().toISOString();
        const firstBase = files[0] ? path.basename(files[0]).replace(/\.[^.]+$/, '') : tr('自定义模板');
        const title = firstBase.slice(0, 24) || tr('自定义模板');
        const project: StudioProject = {
          id,
          kind: 'template',
          title,
          phase: 'intake',
          createdAt: now,
          updatedAt: now,
          deckVersion: 0,
          brief: { background: '', notes: '', files: [] },
          designSources: [],
          templateDraft: {
            name: title,
            vibe: tr('等待提取设计系统'),
            suitableFor: tr('通用汇报与方案展示'),
            accentColor: '#1A56C2',
            pageBg: '#FFFFFF',
            palette: ['#1A56C2', '#FFFFFF'],
            dnaSummary: '',
            styleMd: '',
            shellHtml: '',
            sampleTextTokens: ['品牌名称', 'BRAND NAME', '智能运营平台'],
            keepTextTokens: ['目录', 'CONTENTS', 'THANK YOU'],
            ...(extractPlaybook ? { extractPlaybookRequested: true } : {}),
          },
          slides: [],
          messages: [
            newMsg(
              'assistant',
              files.length > 0
                ? tr('已导入设计源文档（{0}）。请在右侧输入提取要求，或直接发送“开始提取模板”让我为你制作完整的 10～14 版式模板库。', files.map((f) => tr('「{0}」', path.basename(f))).join(tr('、')))
                : tr('欢迎来到 **PPT 模板设计工坊**！你可以拖入 PDF 或 HTML（含 Claude Design）设计文档，告诉我你希望保留或调整的设计要求，我会为你提取完整设计系统并制作 10～14 个标准版式。'),
            ),
          ],
          revisions: {},
        };
        await ensureDeckScaffold(id, 'cobalt-white', { skipStyleAssets: true });
        try {
          for (const fp of files) {
            if (isDesignSourceExtension(fp)) {
              const src = await ingestDesignSource(fp, studioProjectDir(id), studioAssetsDir(id));
              src.name = uniqueDocumentName(project.designSources!, src.name);
              project.designSources!.push(src);
            }
          }
        } catch (err) {
          await discardStudioDraft(id);
          throw err;
        }
        await saveStudioProject(project);
        this.openProjectSeq += 1;
        this.redoStacks.clear();
        this.project = project;
        await this.refreshProjects();
        await this.emitChanged();
        return { projectId: id };
      } finally {
        this.startingFromHub = false;
      }
    }

    const defaultTplPrompt = extractPlaybook
      ? tr('请提取我上传设计文档的完整视觉设计系统（制作包含 10～14 个完整版式的 PPT 模板），并同时提取这套文档的叙事体裁沉淀为配套自定义 Playbook（调用 extract_deck_playbook + save_deck_playbook）。')
      : tr('请提取我上传设计文档的完整设计系统（色板、字体、页框、组件与配图画风），并制作一套包含 10～14 个完整版式的 PPT 模板。');

    return this.startFromHub({
      kind: 'template',
      styleId: 'cobalt-white',
      attachments,
      extractPlaybook,
      prompt: (params.prompt || '').trim() || defaultTplPrompt,
    });
  }

  async attachDesignSourceFiles(filePaths: string[]): Promise<void> {
    if (this.refuseWhileRunning() || !this.project || this.project.kind !== 'template') return;
    const project = this.project;
    const imagePaths: string[] = [];
    const docPaths: string[] = [];
    for (const fp of filePaths) {
      const ext = path.extname(fp).replace(/^\./, '').toLowerCase();
      if (HUB_IMAGE_EXTENSIONS.includes(ext)) imagePaths.push(fp);
      else docPaths.push(fp);
    }
    if (imagePaths.length > 0) {
      await this.attachUploadedImages(imagePaths.map((filePath) => ({ filePath })));
    }
    let added = 0;
    for (const fp of docPaths) {
      if (!isDesignSourceExtension(fp)) {
        this.notify('warning', tr('已跳过不支持的文件：{0}', path.basename(fp)));
        continue;
      }
      try {
        const src = await ingestDesignSource(fp, studioProjectDir(project.id), studioAssetsDir(project.id));
        src.name = uniqueDocumentName(project.designSources ?? [], src.name);
        project.designSources = [...(project.designSources ?? []), src];
        added += 1;
      } catch (err) {
        this.notify('error', tr('导入设计文档失败：{0}', errorMessage(err)));
      }
    }
    if (added > 0) {
      invalidateStudioAgentSession(project.id);
      await saveStudioProject(project);
      this.notify('success', tr('已添加 {0} 份设计源文档', added));
      await this.emitChanged();
    }
  }

  private async publishTemplateInternal(project: StudioProject): Promise<StyleCatalog> {
    if (project.kind !== 'template') {
      throw new Error(tr('只有模板设计项目才能发布到模板库'));
    }
    const visibleSlides = publishableTemplateSlides(project.slides);

    const draft: StudioTemplateDraft = project.templateDraft ?? {
      name: project.title || tr('自定义模板'),
      vibe: tr('自定义提取设计系统'),
      suitableFor: tr('通用汇报与方案展示'),
      accentColor: '#1A56C2',
      pageBg: '#FFFFFF',
      palette: ['#1A56C2', '#FFFFFF'],
      dnaSummary: '',
      styleMd: '',
      shellHtml: '',
      sampleTextTokens: ['品牌名称', 'BRAND NAME', '智能运营平台'],
      keepTextTokens: ['目录', 'CONTENTS', 'THANK YOU'],
    };

    const styleId = draft.styleId || slugifyStyleId(draft.name, project.id);
    await writeDeckHtmlFromProject(project);

    let previewJpeg: Buffer | null = null;
    try {
      previewJpeg = await captureDeckContactSheetJpeg(project.id, 15);
    } catch (err) {
      console.warn('[studio] contact sheet capture skipped:', err);
    }

    const usedIds = new Set<string>();
    const layouts = visibleSlides.map((s, idx) => {
      const pad = String(idx + 1).padStart(2, '0');
      let lid = (s.templateMeta?.id || s.layoutId || `layout-${pad}`)
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, '') || `layout-${pad}`;
      while (usedIds.has(lid)) {
        lid = `${lid}-${idx + 1}`;
      }
      usedIds.add(lid);
      return {
        meta: {
          id: lid,
          name: (s.templateMeta?.name || s.title || lid).trim(),
          usage: (s.templateMeta?.usage || s.conclusion || tr('通用内容版式')).trim(),
          capacity: (s.templateMeta?.capacity || tr('按容器容量控制字数不溢出')).trim(),
          images: (s.templateMeta?.images || (/<image-slot\b/i.test(s.sectionHtml) ? tr('含配图位') : tr('无'))).trim(),
        },
        sectionHtml: s.sectionHtml,
      };
    });

    const catalog = saveCustomStylePackage({
      styleId,
      name: draft.name || project.title || tr('自定义模板'),
      vibe: draft.vibe,
      suitableFor: draft.suitableFor,
      accentColor: draft.accentColor,
      pageBg: draft.pageBg,
      palette: draft.palette,
      themeOverrides: draft.themeOverrides ?? project.outline?.themeOverrides,
      dnaSummary: draft.dnaSummary,
      styleMd: draft.styleMd,
      shellHtml: draft.shellHtml,
      sampleTextTokens: draft.sampleTextTokens,
      keepTextTokens: draft.keepTextTokens,
      defaultPlaybookId: draft.defaultPlaybookId,
      sourceProjectId: project.id,
      layouts,
      sourceAssetsDir: studioAssetsDir(project.id),
      previewJpeg,
    });

    // Ensure companion custom Playbook records back-link `pairedStyleId = catalog.id`
    if (draft.defaultPlaybookId && !isBuiltinPlaybookId(draft.defaultPlaybookId)) {
      const pb = listDeckPlaybooks().find((item) => item.id === draft.defaultPlaybookId && item.source === 'custom');
      if (pb && pb.pairedStyleId !== catalog.id) {
        await saveCustomDeckPlaybook({
          id: pb.id,
          name: pb.name,
          summary: pb.summary,
          defaultDeliveryMode: pb.defaultDeliveryMode,
          defaultChromeMode: pb.defaultChromeMode,
          defaultProjectTitleFallback: pb.defaultProjectTitleFallback,
          defaultChapterFallback: pb.defaultChapterFallback,
          recommendedArchetypes: pb.recommendedArchetypes,
          copyPolicy: pb.copyPolicy,
          triggerKeywords: pb.triggerKeywords,
          pairedStyleId: catalog.id,
          playbookMd: pb.playbookMd,
          overwrite: true,
        }).catch(() => {});
      }
    }

    project.templateDraft = {
      ...draft,
      styleId: catalog.id,
      publishedAt: catalog.updatedAt || new Date().toISOString(),
      publishedVersion: (draft.publishedVersion ?? 0) + 1,
      dirtySincePublish: false,
    };
    project.title = catalog.name;
    await saveStudioProject(project);
    await this.refreshProjects();
    await this.emitChanged();
    return catalog;
  }

  async publishTemplate(projectId?: string): Promise<StyleCatalog | null> {
    if (this.refuseWhileRunning()) return null;
    const targetId = projectId || this.project?.id;
    if (!targetId) {
      this.notify('error', tr('未找到可发布的模板项目'));
      return null;
    }
    return this.serializeProjectAssets(targetId, async () => {
      if (this.deletedProjectIds.has(targetId) || this.refuseWhileRunning()) return null;
      const target =
        this.project?.id === targetId
          ? this.project
          : await loadStudioProject(targetId);
      if (!target || target.kind !== 'template') {
        this.notify('error', tr('未找到可发布的模板项目'));
        return null;
      }
      const published = await this.publishTemplateInternal(target);
      this.notify('success', tr('已发布模板「{0}」（共 {1} 个版式），下次制作 PPT 立即可选', published.name, published.layouts.length));
      return published;
    });
  }

  async openTemplateWorkspace(styleId: PptStyleId): Promise<{ projectId: string } | null> {
    if (this.refuseWhileRunning()) return null;
    const detail = readStyleDetail(styleId);
    if (!detail) {
      this.notify('error', tr('未找到该模板'));
      return null;
    }
    if (detail.source === 'custom' && detail.sourceProjectId) {
      if (!this.deletedProjectIds.has(detail.sourceProjectId)) {
        const seq = ++this.openProjectSeq;
        const existing = await loadStudioProject(detail.sourceProjectId);
        if (seq !== this.openProjectSeq || this.running || this.startingFromHub) return null;
        if (existing && existing.kind === 'template' && !this.deletedProjectIds.has(existing.id)) {
          this.redoStacks.clear();
          this.project = existing;
          await this.refreshProjects();
          if (seq !== this.openProjectSeq) return { projectId: existing.id };
          await this.emitChanged();
          return { projectId: existing.id };
        }
      }
    }
    // Hydrate an editing workspace directly from the published style package
    return this.forkStyleToTemplate(styleId, detail.source === 'custom' ? detail.name : tr('{0}（定制版）', displayStyleName(detail)), detail.source === 'custom' ? styleId : undefined);
  }

  async forkStyleToTemplate(
    styleId: PptStyleId,
    customName?: string,
    bindExistingStyleId?: string,
  ): Promise<{ projectId: string } | null> {
    if (this.refuseWhileRunning()) return null;
    const original = readStyleDetail(styleId);
    if (!original) {
      this.notify('error', tr('未找到来源模板'));
      return null;
    }
    const detail = displayStyleDetail(original, uiLocale());
    const english = detail !== original && isBuiltinStyleId(styleId) ? styleId : undefined;

    const owner = bindExistingStyleId && detail.sourceProjectId;
    if (owner && (!isSafeStudioId(owner) || existsSync(studioProjectDir(owner)))) {
      throw new Error(tr('原模板项目无法读取，无法覆盖。请使用「复制定制」创建独立副本。'));
    }
    const id = owner || newStudioId();
    this.openProjectSeq += 1;
    this.deletedProjectIds.delete(id);
    clearStudioProjectDeleted(id);
    const now = new Date().toISOString();
    const name = (customName || tr('{0} · 定制版', detail.name)).trim();
    const layoutInfo = new Map(detail === original ? [] : detail.layouts.map(layout => [layout.id, layout]));
    const entries = readStyleLayoutEntries(styleId).map(entry => ({
      ...entry,
      meta: layoutInfo.get(entry.meta.id) ?? entry.meta,
      sectionHtml: english ? englishTemplateHtml(english, entry.sectionHtml) : entry.sectionHtml,
    }));
    const docs = getStyleDocs(styleId);

    await ensureDeckScaffold(id, styleId, { skipStyleAssets: true });
    // Copy style assets into the new template project's deck/assets/
    const srcAssets = path.join(styleDir(styleId), 'assets');
    if (existsSync(srcAssets)) {
      const files = await readdir(srcAssets).catch(() => [] as string[]);
      for (const f of files) {
        if (f.startsWith('.')) continue;
        await copyFile(path.join(srcAssets, f), path.join(studioAssetsDir(id), f)).catch(() => {});
      }
    }

    const slides: StudioSlide[] = entries.map((e, idx) => ({
      id: `tpl-${Date.now().toString(36)}-${idx + 1}`,
      layoutId: e.meta.id,
      chapter: tr('模板版式'),
      title: e.meta.name,
      conclusion: e.meta.usage,
      status: 'done',
      sectionHtml: e.sectionHtml,
      budgetSec: 60,
      templateMeta: {
        id: e.meta.id,
        name: e.meta.name,
        usage: e.meta.usage,
        capacity: e.meta.capacity,
        images: e.meta.images,
      },
    }));

    const project: StudioProject = {
      id,
      kind: 'template',
      title: name,
      phase: slides.length > 0 ? 'ready' : 'intake',
      createdAt: now,
      updatedAt: now,
      deckVersion: 0,
      brief: { background: '', notes: '', files: [] },
      designSources: [],
      templateDraft: {
        ...(bindExistingStyleId ? { styleId: bindExistingStyleId, publishedAt: detail.updatedAt, publishedVersion: 1 } : {}),
        name,
        vibe: detail.vibe,
        suitableFor: detail.suitableFor,
        accentColor: detail.accentColor,
        pageBg: detail.pageBg,
        palette: detail.palette ?? [detail.accentColor, detail.pageBg],
        dnaSummary: detail.dnaSummary ?? docs.preset.dnaSummary,
        styleMd: detail.styleMd,
        shellHtml: english ? englishTemplateHtml(english, detail.shellHtml) : detail.shellHtml,
        sampleTextTokens: english
          ? englishTemplateTokens(detail.sampleTextTokens ?? [], 'sample')
          : detail.sampleTextTokens ?? ['品牌名称', 'BRAND NAME', '智能运营平台'],
        ...(detail.defaultPlaybookId ? { defaultPlaybookId: detail.defaultPlaybookId } : {}),
        keepTextTokens: english
          ? englishTemplateTokens(detail.keepTextTokens ?? [], 'keep')
          : detail.keepTextTokens ?? ['目录', 'CONTENTS', 'THANK YOU'],
      },
      slides,
      messages: [
        newMsg(
          'assistant',
          bindExistingStyleId
            ? tr('已打开模板「**{0}**」（共 {1} 个版式）。你可以直接在左侧画布审阅、框选 `@局部元素`，或在右侧告诉我需要调整的配色、页眉页脚或增删版式，改完点右上角「更新到模板库」即可生效。', name, slides.length)
            : tr('已基于「**{0}**」复制出可编辑副本（共 {1} 个版式）。请在右侧告诉我你想改造的方向（例如调整主辅色、修改页脚样式、替换圆角或增删版式），完成后点击「发布到模板库」。', detail.name, slides.length),
        ),
      ],
      revisions: {},
    };

    await writeDeckHtmlFromProject(project);
    this.openProjectSeq += 1;
    this.redoStacks.clear();
    this.project = project;
    await this.refreshProjects();
    await this.emitChanged();
    return { projectId: id };
  }

  async renameCustomStyle(styleId: PptStyleId, nextName: string): Promise<StyleCatalog | null> {
    if (this.refuseWhileRunning()) return null;
    const updated = renameCustomStylePackage(styleId, nextName);
    if (!updated) {
      this.notify('error', tr('重命名模板失败（仅支持重命名自定义模板）'));
      return null;
    }
    if (updated.sourceProjectId) {
      const srcId = updated.sourceProjectId;
      await this.serializeProjectAssets(srcId, async () => {
        if (this.deletedProjectIds.has(srcId)) return;
        const target =
          this.project?.id === srcId
            ? this.project
            : await loadStudioProject(srcId);
        if (target && target.kind === 'template') {
          target.title = updated.name;
          if (target.templateDraft) target.templateDraft.name = updated.name;
          await saveStudioProject(target);
        }
      });
    }
    await this.refreshProjects();
    await this.emitChanged();
    this.notify('success', tr('已将模板重命名为「{0}」', updated.name));
    return updated;
  }

  async deleteCustomStyle(styleId: PptStyleId): Promise<boolean> {
    if (this.refuseWhileRunning()) return false;
    const detail = readStyleDetail(styleId);
    const ok = deleteCustomStylePackage(styleId);
    if (!ok) {
      this.notify('error', tr('删除模板失败（内置模板不可删除）'));
      return false;
    }
    clearStudioProtocolCaches();
    if (detail?.sourceProjectId) {
      const srcId = detail.sourceProjectId;
      await this.serializeProjectAssets(srcId, async () => {
        if (this.deletedProjectIds.has(srcId)) return;
        const target =
          this.project?.id === srcId
            ? this.project
            : await loadStudioProject(srcId);
        if (target?.templateDraft) {
          target.templateDraft.publishedAt = undefined;
          target.templateDraft.dirtySincePublish = false;
          await saveStudioProject(target);
        }
      });
    }
    await this.refreshProjects();
    await this.emitChanged();
    this.notify('success', tr('已从模板库移除「{0}」', detail?.name || styleId));
    return true;
  }

  async exportCustomStyle(styleId: PptStyleId, targetPath: string): Promise<StyleExportResult> {
    const { buffer, name } = await exportCustomStyleToZipBuffer(styleId);
    await writeFile(targetPath, buffer);
    this.notify('success', tr('已导出模板「{0}」到 {1}', name, path.basename(targetPath)));
    return { filePath: targetPath, styleId, name };
  }

  async importCustomStyle(
    filePath: string,
    conflictStrategy: StyleImportConflictStrategy = 'ask',
  ): Promise<StyleImportResult> {
    return this.serializeProjectAssets('__custom_styles__', async () => {
      if (this.refuseWhileRunning()) {
        throw new Error(tr('当前有正在执行的任务，请完成后再导入模板'));
      }
      const st = await stat(filePath);
      if (!st.isFile()) {
        throw new Error(tr('模板包不是有效的普通文件'));
      }
      if (st.size > 50 * 1024 * 1024) {
        throw new Error(tr('模板包文件过大（上限 50 MB）'));
      }
      const zipBuffer = await readFile(filePath);
      const result = await importCustomStyleFromZipBuffer(zipBuffer, {
        conflictStrategy,
        filePath,
      });
      if (result.status === 'imported') {
        await this.emitChanged();
        const pairedNote = result.catalog.defaultPlaybookId
          ? tr('，并同步载入配套体裁「{0}」', displayPlaybookName(getDeckPlaybook(result.catalog.defaultPlaybookId)))
          : '';
        this.notify(
          'success',
          tr('已导入模板「{0}」（共 {1} 个版式{2}）', result.catalog.name, result.catalog.layouts.length, pairedNote),
        );
      }
      return result;
    });
  }

  listPlaybooks(): DeckPlaybookCatalogItem[] {
    return listDeckPlaybookCatalogItems();
  }

  async renameCustomPlaybook(playbookId: DeckPlaybookId, name: string): Promise<DeckPlaybookCatalogItem> {
    if (this.refuseWhileRunning()) {
      throw new Error(tr('正在执行生成任务，请稍后再试'));
    }
    const updated = await renameCustomDeckPlaybook(playbookId, name);
    await this.emitChanged();
    this.notify('success', tr('已将体裁包重命名为「{0}」', updated.name));
    return listDeckPlaybookCatalogItems().find((p) => p.id === updated.id)!;
  }

  async deleteCustomPlaybook(playbookId: DeckPlaybookId): Promise<boolean> {
    if (this.refuseWhileRunning()) return false;
    const existing = listDeckPlaybooks().find((p) => p.id === playbookId && p.source === 'custom');
    const ok = await deleteCustomDeckPlaybook(playbookId);
    if (!ok) {
      this.notify('error', tr('删除体裁包失败（内置体裁不可删除）'));
      return false;
    }
    await this.emitChanged();
    this.notify('success', tr('已移除自定义体裁包「{0}」', existing?.name || playbookId));
    return true;
  }

  async exportCustomPlaybook(playbookId: DeckPlaybookId, targetPath: string): Promise<PlaybookExportResult> {
    const { buffer, name } = await exportCustomPlaybookToZipBuffer(playbookId);
    await writeFile(targetPath, buffer);
    this.notify('success', tr('已导出体裁包「{0}」到 {1}', name, path.basename(targetPath)));
    return { filePath: targetPath, playbookId, name };
  }

  async importCustomPlaybook(
    filePath: string,
    conflictStrategy: StyleImportConflictStrategy = 'ask',
  ): Promise<PlaybookImportResult> {
    return this.serializeProjectAssets('__custom_playbooks__', async () => {
      if (this.refuseWhileRunning()) {
        throw new Error(tr('当前有正在执行的任务，请完成后再导入体裁包'));
      }
      const st = await stat(filePath);
      if (!st.isFile()) {
        throw new Error(tr('体裁包不是有效的普通文件'));
      }
      if (st.size > 10 * 1024 * 1024) {
        throw new Error(tr('体裁包文件过大（上限 10 MB）'));
      }
      const zipBuffer = await readFile(filePath);
      const result = await importCustomPlaybookFromZipBuffer(zipBuffer, {
        conflictStrategy,
        filePath,
      });
      if (result.status === 'imported') {
        await this.emitChanged();
        this.notify('success', tr('已导入叙事体裁包「{0}」', result.playbook.name));
      }
      return result;
    });
  }

  async detectZipArchiveKind(filePath: string): Promise<'playbook' | 'style'> {
    const st = await stat(filePath);
    if (!st.isFile() || st.size > 50 * 1024 * 1024) return 'style';
    const buf = await readFile(filePath);
    return (await isStandalonePlaybookZipBuffer(buf)) ? 'playbook' : 'style';
  }

  validatePlaybookSelection(id?: DeckPlaybookId | null): void {
    selectedPlaybookFields(id);
  }

  async importPptxForRedesign(
    pptxPath: string,
    opts?: StudioImportPptxOptions,
  ): Promise<{ projectId: string } | null> {
    if (this.startingFromHub || this.refuseWhileRunning()) return null;
    const selectedPlaybook = selectedPlaybookFields(opts?.playbookId);
    const fp = (pptxPath || '').trim();
    if (!fp) return null;
    if (isLegacyPptPath(fp)) {
      this.notify('warning', tr('暂不支持旧版 .ppt 格式，请在 PowerPoint 中另存为 .pptx 后再导入'));
      return null;
    }
    if (path.extname(fp).toLowerCase() !== '.pptx') {
      this.notify('warning', tr('请选择 .pptx 格式的演示文稿'));
      return null;
    }
    if (!existsSync(fp)) {
      this.notify('error', tr('未找到文件：{0}', path.basename(fp)));
      return null;
    }

    this.startingFromHub = true;
    this.openProjectSeq += 1;
    let project: StudioProject;
    let rawName = '';
    let slideCount = 0;
    let mediaCount = 0;

    try {
      const extracted = await readPptxForStudio(fp);
      if (extracted.slides.length === 0) {
        this.notify('warning', tr('该 PPTX 文件中没有读取到有效页面'));
        return null;
      }

      rawName = deckTitle(path.basename(fp)) || tr('导入演示文稿');
      const title = tr('{0} · 翻新', rawName.slice(0, 24));
      const styleId: PptStyleId = resolveValidStyleId(opts?.styleId) ?? 'cobalt-white';
      const id = newStudioId();
      this.deletedProjectIds.delete(id);
      clearStudioProjectDeleted(id);
      const now = new Date().toISOString();

      await ensureDeckScaffold(id, styleId);

      const uploadedImages: StudioUploadedImage[] = [];
      const mediaBySlide = new Map<number, string[]>();
      let logoAsset: string | undefined;

      for (let i = 0; i < extracted.media.length; i++) {
        const m = extracted.media[i];
        const repeated =
          extracted.slides.length >= 4 &&
          m.slideNumbers.length >= Math.max(3, Math.ceil(extracted.slides.length * 0.6));
        const firstSlidePad = String(m.slideNumbers[0] ?? 1).padStart(2, '0');
        const displayName = repeated ? tr('原PPT-品牌标识-{0}.{1}', i + 1, m.ext) : tr('原PPT-P{0}-图{1}.{2}', firstSlidePad, i + 1, m.ext);
        const filename = `pptx-${Date.now()}-${i + 1}.${m.ext}`;
        await writeFile(path.join(studioAssetsDir(id), filename), m.data);
        const assetRelPath = `assets/${filename}`;
        const dims = readImageDimensionsFromBuffer(m.data);
        uploadedImages.push({
          id: `pptx-img-${i + 1}`,
          name: displayName,
          assetRelPath,
          isLogo: repeated,
          ...(dims ? { width: dims.width, height: dims.height } : {}),
        });
        if (repeated && !logoAsset) {
          logoAsset = assetRelPath;
        }
        for (const sn of m.slideNumbers) {
          const list = mediaBySlide.get(sn) ?? [];
          list.push(displayName);
          mediaBySlide.set(sn, list);
        }
      }

      const visibleSlides = extracted.slides.filter((s) => !s.hidden);
      const slidesForOutline = visibleSlides.length > 0 ? visibleSlides : extracted.slides;
      slideCount = slidesForOutline.length;
      mediaCount = uploadedImages.length;

      const mdLines: string[] = [
        tr('# 原 PPT 提取内容：{0}', rawName),
        '',
        tr('- 原文件：{0}', path.basename(fp)),
        tr('- 页数：共 {0} 页（可见 {1} 页）', extracted.slides.length, visibleSlides.length),
        tr('- 提取图片：{0} 张（已自动挂载至当前方案图片素材库，可直接复用）', uploadedImages.length),
        '',
      ];
      for (const s of extracted.slides) {
        const pad = String(s.index).padStart(2, '0');
        mdLines.push(`## P${pad} ${s.title || tr('无标题')}${s.hidden ? tr('（原隐藏页）') : ''}`);
        const imgs = mediaBySlide.get(s.index);
        if (imgs && imgs.length > 0) {
          mdLines.push(tr('> 本页包含原图：{0}', imgs.join(tr('、'))));
        }
        if (s.text.trim()) {
          mdLines.push('', tr('### 页面正文'), s.text.trim());
        }
        if (s.notes.trim()) {
          mdLines.push('', tr('### 原演讲者备注'), s.notes.trim());
        }
        mdLines.push('');
      }
      const briefText = mdLines.join('\n').trim();
      const briefFile: BriefFile = {
        name: tr('原PPT提取-{0}.md', rawName),
        chars: briefText.length,
        text: briefText,
      };

      const talkSec = Math.max(60, Math.min(3600, Math.round((slidesForOutline.length * 60) / 60) * 60));
      const outlineSlides: StudioOutlineSlide[] = slidesForOutline.map((s, idx) => {
        const isFirst = idx === 0;
        const isLast = idx === slidesForOutline.length - 1 && slidesForOutline.length >= 2;
        const lines = s.text
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean);
        const conclusionLine = lines.find((l) => l !== s.title && l.length >= 4)?.slice(0, 60) ?? '';
        const slideImgs = mediaBySlide.get(s.index) ?? [];
        return {
          id: `s-${Date.now().toString(36)}-${idx + 1}`,
          chapter: isFirst ? tr('开场') : isLast ? tr('总结') : tr('核心内容'),
          title: (s.title || tr('第 {0} 页', idx + 1)).slice(0, 48),
          layoutId: isFirst ? 'cover' : isLast ? 'closing' : AUTO_LAYOUT_ID,
          conclusion: conclusionLine,
          pointsMarkdown: s.text.trim().slice(0, 600),
          visualBrief: slideImgs.length > 0 ? tr('可复用原PPT提取图：{0}', slideImgs.join(tr('、'))) : '',
          speakerIntent: s.notes.trim().slice(0, 400),
          budgetSec: isFirst || isLast ? 45 : 60,
        };
      });

      project = {
        id,
        title,
        phase: 'outline',
        createdAt: now,
        updatedAt: now,
        deckVersion: 0,
        brief: {
          background: tr('从已有演示文稿《{0}.pptx》导入翻新（共 {1} 页，提取 {2} 张原图）。', rawName, slideCount, mediaCount),
          notes: '',
          files: [briefFile],
        },
        ...(opts?.wikiId?.trim() ? { wikiId: opts.wikiId.trim() } : {}),
        ...(uploadedImages.length > 0 ? { uploadedImages } : {}),
        outline: {
          projectName: rawName,
          ...selectedPlaybook,
          audience: '',
          positioning: '',
          coreBase: '',
          boundaries: [],
          styleId,
          brandName: '',
          ...(logoAsset ? { logoAsset } : {}),
          talkSec,
          qaSec: 600,
          slides: outlineSlides,
        },
        slides: [],
        messages:
          opts?.autoRunAgent === false
            ? [
                newMsg(
                  'assistant',
                  tr('已从 **{0}** 提取 {1} 页文字/备注与 {2} 张原图，并预填到左侧大纲中。你可以直接微调大纲后点击「生成幻灯片」，或在下方告诉我要如何翻新精简。', path.basename(fp), slideCount, mediaCount),
                ),
              ]
            : [],
        revisions: {},
      };

      await saveStudioProject(project);
      this.openProjectSeq += 1;
      this.redoStacks.clear();
      this.project = project;
      await this.refreshProjects();
      this.notify(
        'success',
        mediaCount > 0
          ? tr('已提取「{0}」{1} 页内容与 {2} 张原图', rawName, slideCount, mediaCount)
          : tr('已提取「{0}」{1} 页内容与备注', rawName, slideCount),
      );
      await this.emitChanged();
    } finally {
      this.startingFromHub = false;
    }

    if (opts?.autoRunAgent !== false) {
      const extra = (opts?.prompt || '').trim();
      const redesignPrompt =
        (tr('我导入了已有 PPT《{0}》（共 {1} 页，已提取全部文字、原演讲者备注以及 {2} 张原图到参考资料与已上传图片中，并在大纲中预填了原始页面结构）。', rawName, slideCount, mediaCount) + '\n') +
        (tr('请你作为资深演示设计顾问：') + '\n') +
        (tr('1. 先快速诊断原稿中的核心问题（例如标题不聚焦、文字堆砌、页间重复或缺少核心结论）；') + '\n') +
        (tr('2. 保留原稿的关键业务数据、核心观点与有价值的原图（在 visualBrief 中标明可直接复用的原图名称）；') + '\n') +
        tr('3. 调用工具把当前大纲升级为“直白判断式主标题 + 脱稿好讲的要点动线 + 清晰视觉版式 + 合理页数”的翻新大纲（去掉 AI 套话和翻案腔），等我确认后再生成新页面。') +
        (extra ? ('\n' + tr('补充翻新要求：{0}', extra)) : '');

      let hubTask!: Promise<void>;
      hubTask = this.sendChat({
        prompt: redesignPrompt,
        preferredStyleId: project.outline?.styleId,
        ...(opts?.webSearch ? { webSearch: true } : {}),
      })
        .catch((err) => {
          console.error('[studio] background redesign chat failed:', err);
        })
        .finally(() => {
          if (this.pendingHubChat === hubTask) {
            this.pendingHubChat = null;
          }
        });
      this.pendingHubChat = hubTask;
    }

    return { projectId: project.id };
  }

  async deleteProject(id: string): Promise<void> {
    if (this.running || this.startingFromHub) return;
    this.deletedProjectIds.add(id);
    markStudioProjectDeleted(id);
    const seq = ++this.openProjectSeq;
    invalidateStudioAgentSession(id);
    clearRedactedHtmlCache(id);
    for (const key of [...this.turnUndoSnapshots.keys()]) {
      if (key === id || key.startsWith(`${id}:`)) this.turnUndoSnapshots.delete(key);
    }
    for (const key of [...this.pendingVideoPosters.keys()]) {
      if (key.startsWith(`${id}:`)) this.pendingVideoPosters.delete(key);
    }
    try {
      await this.serializeProjectAssets(id, async () => {
        await removeStudioProject(id);
      });
    } catch (err) {
      this.deletedProjectIds.delete(id);
      clearStudioProjectDeleted(id);
      throw err;
    }
    clearStudioProtocolCaches();
    await this.refreshProjects();
    if (this.project?.id === id) {
      this.redoStacks.clear();
      this.project = null;
      if (seq === this.openProjectSeq) {
        const nextSummary = this.projects.find((p) => p.id !== id && !this.deletedProjectIds.has(p.id));
        if (nextSummary) {
          const nextLoaded = await loadStudioProject(nextSummary.id);
          if (seq === this.openProjectSeq && nextLoaded && !this.deletedProjectIds.has(nextLoaded.id)) {
            this.project = nextLoaded;
          }
        }
      }
    }
    await this.emitChanged();
  }

  private serializeProjectAssets<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.assetMutationQueues.get(projectId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    this.assetMutationQueues.set(projectId, next);
    void next.then(
      () => {
        if (this.assetMutationQueues.get(projectId) === next) {
          this.assetMutationQueues.delete(projectId);
        }
      },
      () => {
        if (this.assetMutationQueues.get(projectId) === next) {
          this.assetMutationQueues.delete(projectId);
        }
      },
    );
    return next;
  }

  private async ensureProjectForAsset(): Promise<StudioProject> {
    if (this.project) return this.project;
    return this.serializeProjectAssets('__bootstrap__', async () => {
      if (!this.project) await this.createProject();
      return this.project!;
    });
  }

  async attachUploadedImages(
    items: Array<{ filePath?: string; name?: string; dataUrl?: string }>,
  ): Promise<StudioUploadedImage[]> {
    if (this.refuseWhileRunning()) return [];
    const targetProject = await this.ensureProjectForAsset();

    return this.serializeProjectAssets(targetProject.id, async () => {
      if (this.refuseWhileRunning() || this.deletedProjectIds.has(targetProject.id)) return [];
      const project = this.project?.id === targetProject.id ? this.project : targetProject;
      const assetsDir = studioAssetsDir(project.id);
      await mkdir(assetsDir, { recursive: true });

      const existing = [...(project.uploadedImages ?? [])];
      const added: StudioUploadedImage[] = [];

      const findContentMatch = async (sha256: string): Promise<number> => {
        for (let i = 0; i < existing.length; i++) {
          const item = existing[i];
          if (item.sha256) {
            if (item.sha256 === sha256) return i;
            continue;
          }
          const diskPath = path.join(assetsDir, path.basename(item.assetRelPath));
          if (!existsSync(diskPath)) continue;
          try {
            const existingHash = createHash('sha256').update(await readFile(diskPath)).digest('hex');
            item.sha256 = existingHash;
            if (existingHash === sha256) return i;
          } catch {
            // ignore unreadable legacy file
          }
        }
        return -1;
      };

      const makeUniqueDisplayName = (rawName: string): string => {
        if (!existing.some((u) => u.name === rawName)) return rawName;
        const ext = path.extname(rawName);
        const stem = ext ? rawName.slice(0, -ext.length) : rawName;
        let n = 2;
        while (existing.some((u) => u.name === `${stem} (${n})${ext}`)) n += 1;
        return `${stem} (${n})${ext}`;
      };

      for (let idx = 0; idx < items.length; idx++) {
        const att = items[idx];
        if (!att) continue;
        try {
          const rawName = (att.name || (att.filePath ? path.basename(att.filePath) : '') || `image-${idx + 1}.png`).trim();
          const isLogo = /logo|院徽|台标|标识|商标/i.test(rawName);
          const slug = sanitizeImageSlug(rawName, isLogo ? 'logo' : 'img');
          let bytes: Buffer | null = null;
          let ext = '';

          if (att.filePath && existsSync(att.filePath)) {
            const rawExt = path.extname(att.filePath).replace(/^\./, '').toLowerCase();
            if (!HUB_IMAGE_EXTENSIONS.includes(rawExt)) {
              this.notify('warning', tr('暂不支持该图片格式：{0}', rawName));
              continue;
            }
            const st = await stat(att.filePath);
            if (!st.isFile() || st.size > MAX_HUB_IMAGE_BYTES) {
              this.notify('warning', tr('图片「{0}」超过 {1} MB 上限，已跳过', rawName, Math.round(MAX_HUB_IMAGE_BYTES / 1048576)));
              continue;
            }
            ext = rawExt;
            bytes = await readFile(att.filePath);
          } else if (att.dataUrl) {
            const m = att.dataUrl.match(/^data:image\/([a-z0-9+.-]+);base64,(.+)$/i);
            if (!m) {
              this.notify('warning', tr('无法解析粘贴的图片数据：{0}', rawName));
              continue;
            }
            const b64Clean = m[2].replace(/\s+/g, '');
            if (Math.ceil((b64Clean.length * 3) / 4) > MAX_HUB_IMAGE_BYTES + 3) {
              this.notify('warning', tr('图片「{0}」超过 {1} MB 上限，已跳过', rawName, Math.round(MAX_HUB_IMAGE_BYTES / 1048576)));
              continue;
            }
            ext = imageExtFromDataUrlSub(m[1]);
            bytes = Buffer.from(b64Clean, 'base64');
            if (bytes.length > MAX_HUB_IMAGE_BYTES) {
              this.notify('warning', tr('图片「{0}」超过 {1} MB 上限，已跳过', rawName, Math.round(MAX_HUB_IMAGE_BYTES / 1048576)));
              continue;
            }
          }

          if (!bytes || !ext) continue;
          if (ext === 'svg') {
            bytes = Buffer.from(sanitizeSvgContent(bytes.toString('utf8')), 'utf8');
          }
          const sha256 = createHash('sha256').update(bytes).digest('hex');
          const dupContentIdx = await findContentMatch(sha256);

          if (dupContentIdx >= 0) {
            const reused = existing[dupContentIdx];
            if (isLogo && !reused.isLogo) reused.isLogo = true;
            if (reused.isLogo && project.outline) {
              project.outline.logoAsset = reused.assetRelPath;
            }
            added.push(reused);
            continue;
          }

          const uniqueToken = randomUUID().slice(0, 8);
          const filename = `user-${Date.now()}-${uniqueToken}-${slug}.${ext}`;
          await writeFile(path.join(assetsDir, filename), bytes);

          const assetRelPath = `assets/${filename}`;
          const displayName = makeUniqueDisplayName(rawName);
          const dims = ext !== 'svg' ? readImageDimensionsFromBuffer(bytes) : null;
          const entry: StudioUploadedImage = {
            id: `img-${Date.now().toString(36)}-${uniqueToken}`,
            name: displayName,
            assetRelPath,
            isLogo,
            sha256,
            ...(dims ? { width: dims.width, height: dims.height } : {}),
          };
          existing.push(entry);
          added.push(entry);

          if (isLogo && project.outline) {
            project.outline.logoAsset = assetRelPath;
          }
        } catch (err) {
          console.warn('[studio] failed to attach uploaded image:', att.name || att.filePath, err);
          this.notify('error', tr('添加图片失败：{0}', errorMessage(err)));
        }
      }

      if (added.length > 0) {
        if (this.deletedProjectIds.has(project.id)) return [];
        project.uploadedImages = existing;
        invalidateStudioAgentSession(project.id);
        await saveStudioProject(project);
        if (added.length === 1) {
          const one = added[0];
          this.notify(
            'success',
            one.isLogo
              ? tr('已添加品牌 Logo：{0}（可直接让 AI 应用到页眉/封面）', one.name)
              : tr('已添加图片素材：{0}（可直接让 AI 放到指定页面）', one.name),
          );
        } else {
          this.notify('success', tr('已添加 {0} 张图片 / Logo 素材', added.length));
        }
        await this.emitChanged();
      }
      return added;
    });
  }

  async removeUploadedImage(imageId: string): Promise<void> {
    if (this.refuseWhileRunning() || !this.project) return;
    const targetProject = this.project;
    return this.serializeProjectAssets(targetProject.id, async () => {
      if (this.refuseWhileRunning() || this.deletedProjectIds.has(targetProject.id)) return;
      const project = this.project?.id === targetProject.id ? this.project : targetProject;
      const prev = project.uploadedImages ?? [];
      const target = prev.find((u) => u.id === imageId);
      if (!target) return;
      project.uploadedImages = prev.filter((u) => u.id !== imageId);
      if (project.outline?.logoAsset === target.assetRelPath) {
        const nextLogo = project.uploadedImages.find((u) => u.isLogo);
        project.outline.logoAsset = nextLogo?.assetRelPath;
      }
      if (project.outline?.logoAssetDark === target.assetRelPath) {
        project.outline.logoAssetDark = undefined;
      }
      if (project.outline?.slides.length) {
        for (const slide of project.outline.slides) {
          if (slide.screenshot?.asset === target.assetRelPath) {
            delete slide.screenshot;
          }
        }
      }
      forgetStudioAgentSeenScreenshot(project.id, target.assetRelPath);
      invalidateStudioAgentSession(project.id);
      await saveStudioProject(project);
      await gcUnreferencedProjectAssets(project);
      await this.emitChanged();
    });
  }

  async attachUploadedVideos(filePaths: string[]): Promise<StudioUploadedVideo[]> {
    if (this.refuseWhileRunning() || !Array.isArray(filePaths) || filePaths.length === 0) return [];
    const targetProject = await this.ensureProjectForAsset();

    return this.serializeProjectAssets(targetProject.id, async () => {
      if (this.refuseWhileRunning() || this.deletedProjectIds.has(targetProject.id)) return [];
      const project = this.project?.id === targetProject.id ? this.project : targetProject;
      if (project.kind === 'template') {
        this.notify('warning', tr('模板设计项目暂不支持挂载视频，请在具体演示方案中使用视频'));
        return [];
      }
      const assetsDir = studioAssetsDir(project.id);
      await mkdir(assetsDir, { recursive: true });

      const existing = [...(project.uploadedVideos ?? [])];
      const added: StudioUploadedVideo[] = [];

      const makeUniqueDisplayName = (rawName: string): string => {
        if (!existing.some((u) => u.name === rawName)) return rawName;
        const ext = path.extname(rawName);
        const stem = ext ? rawName.slice(0, -ext.length) : rawName;
        let n = 2;
        while (existing.some((u) => u.name === `${stem} (${n})${ext}`)) n += 1;
        return `${stem} (${n})${ext}`;
      };

      for (const fp of filePaths) {
        const cleanPath = String(fp || '').trim();
        if (!cleanPath) continue;
        const rawName = path.basename(cleanPath);
        try {
          const ext = path.extname(cleanPath).toLowerCase();
          if (!STUDIO_VIDEO_EXTS.has(ext)) {
            this.notify('warning', tr('暂不支持该视频格式：{0}（支持 MP4 / WebM / MOV / M4V）', rawName));
            continue;
          }
          const info = await stat(cleanPath).catch(() => null);
          if (!info || !info.isFile()) {
            this.notify('warning', tr('找不到视频文件：{0}', rawName));
            continue;
          }
          if (info.size <= 0) {
            this.notify('warning', tr('视频文件为空：{0}', rawName));
            continue;
          }
          if (info.size > MAX_STUDIO_VIDEO_BYTES) {
            this.notify('warning', tr('视频「{0}」超过 300 MB，请压缩后再添加', rawName));
            continue;
          }

          const sha256 = await hashFileSha256(cleanPath);
          const dup = existing.find((v) => v.sha256 === sha256);
          if (dup) {
            added.push(dup);
            continue;
          }

          if (this.deletedProjectIds.has(project.id)) return [];
          const fileName = `video-${sha256.slice(0, 16)}${ext}`;
          const outPath = path.join(assetsDir, fileName);
          await ensureContentAddressedVideoFile({ filePath: cleanPath, expectedSize: info.size }, outPath);

          const entry: StudioUploadedVideo = {
            id: `vid-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`,
            name: makeUniqueDisplayName(rawName),
            assetRelPath: `assets/${fileName}`,
            sizeBytes: info.size,
            sha256,
          };
          existing.push(entry);
          added.push(entry);
        } catch (err) {
          console.warn('[studio] failed to attach uploaded video:', cleanPath, err);
          this.notify('error', tr('添加视频失败（{0}）：{1}', rawName, errorMessage(err)));
        }
      }

      if (added.length > 0) {
        if (this.deletedProjectIds.has(project.id)) return [];
        project.uploadedVideos = existing;
        invalidateStudioAgentSession(project.id);
        await saveStudioProject(project);
        this.notify(
          'success',
          added.length === 1
            ? tr('已添加演示视频：{0}（可直接让 AI 放到指定页面）', added[0].name)
            : tr('已添加 {0} 个演示视频素材', added.length),
        );
        await this.emitChanged();
      }
      return added;
    });
  }

  async removeUploadedVideo(videoId: string): Promise<void> {
    if (this.refuseWhileRunning() || !this.project) return;
    const targetProject = this.project;
    return this.serializeProjectAssets(targetProject.id, async () => {
      if (this.refuseWhileRunning() || this.deletedProjectIds.has(targetProject.id)) return;
      const project = this.project?.id === targetProject.id ? this.project : targetProject;
      const prev = project.uploadedVideos ?? [];
      const removed = prev.find((v) => v.id === videoId);
      if (!removed) return;
      project.uploadedVideos = prev.filter((v) => v.id !== videoId);
      invalidateStudioAgentSession(project.id);
      await saveStudioProject(project);

      // Reclaim unreferenced video / poster files from disk (single videos can be up to 300 MB).
      const isAssetStillReferenced = (relPath?: string): boolean => {
        if (!relPath) return true;
        if ((project.uploadedVideos ?? []).some((v) => v.assetRelPath === relPath || v.posterRelPath === relPath)) {
          return true;
        }
        if (project.slides.some((s) => s.sectionHtml.includes(relPath))) {
          return true;
        }
        for (const revList of Object.values(project.revisions ?? {})) {
          if (revList.some((rev) => rev.sectionHtml.includes(relPath))) {
            return true;
          }
        }
        return false;
      };
      if (
        /^assets\/video-[a-f0-9]{16}\.(?:mp4|m4v|webm|mov)$/i.test(removed.assetRelPath) &&
        !isAssetStillReferenced(removed.assetRelPath)
      ) {
        await rm(path.join(studioDeckDir(project.id), removed.assetRelPath), { force: true }).catch(() => {});
      }
      if (
        removed.posterRelPath &&
        /^assets\/(?:poster-[A-Za-z0-9_-]+|[A-Za-z0-9_-]+-poster)\.(?:jpg|jpeg|png|webp)$/i.test(removed.posterRelPath) &&
        !isAssetStillReferenced(removed.posterRelPath)
      ) {
        await rm(path.join(studioDeckDir(project.id), removed.posterRelPath), { force: true }).catch(() => {});
      }

      await this.emitChanged();
    });
  }

  async saveUploadedVideoPoster(
    videoId: string,
    posterDataUrl: string,
    durationSec?: number,
    expectedProjectId?: string,
  ): Promise<boolean> {
    const initial = this.project;
    if (!initial) return false;
    if (expectedProjectId && initial.id !== expectedProjectId) return false;
    const targetProjectId = initial.id;

    return this.serializeProjectAssets(targetProjectId, async () => {
      if (this.deletedProjectIds.has(targetProjectId)) return false;
      const project = this.project;
      if (!project || project.id !== targetProjectId) return false;
      const video = (project.uploadedVideos ?? []).find((v) => v.id === videoId);
      if (!video) return false;

      const relPoster = await writePosterDataUrlAsset(project.id, video.assetRelPath, video.id, posterDataUrl);
      if (!relPoster) return false;

      // Re-verify active project and video membership after disk I/O
      if (this.project?.id !== targetProjectId) return false;
      const liveVideo = (project.uploadedVideos ?? []).find((v) => v.id === videoId);
      if (!liveVideo) return false;

      // Never mutate project state or flush project.json concurrently with an active agent/generation run;
      // defer until exclusive() settles so mid-transaction agent state is never prematurely persisted.
      if (this.running) {
        this.pendingVideoPosters.set(`${targetProjectId}:${videoId}`, {
          projectId: targetProjectId,
          videoId,
          posterRelPath: relPoster,
          durationSec,
        });
        return true;
      }

      return this.applyUploadedVideoPosterUnlocked(project, targetProjectId, videoId, relPoster, durationSec);
    });
  }

  private async flushPendingVideoPosters(projectId: string): Promise<void> {
    if (this.running || this.deletedProjectIds.has(projectId)) return;
    const entries = [...this.pendingVideoPosters.entries()].filter(([, v]) => v.projectId === projectId);
    if (entries.length === 0) return;
    await this.serializeProjectAssets(projectId, async () => {
      if (this.running || this.deletedProjectIds.has(projectId)) return;
      const project = this.project;
      if (!project || project.id !== projectId) return;
      for (const [key, item] of entries) {
        if (this.running || this.project?.id !== projectId) break;
        this.pendingVideoPosters.delete(key);
        await this.applyUploadedVideoPosterUnlocked(
          project,
          projectId,
          item.videoId,
          item.posterRelPath,
          item.durationSec,
        );
      }
    });
  }

  private async applyUploadedVideoPosterUnlocked(
    project: StudioProject,
    targetProjectId: string,
    videoId: string,
    relPoster: string,
    durationSec?: number,
  ): Promise<boolean> {
    if (this.running || this.project?.id !== targetProjectId) return false;
    const liveVideo = (project.uploadedVideos ?? []).find((v) => v.id === videoId);
    if (!liveVideo) return false;

    liveVideo.posterRelPath = relPoster;
    if (typeof durationSec === 'number' && Number.isFinite(durationSec) && durationSec > 0) {
      liveVideo.durationSec = Math.round(durationSec * 10) / 10;
    }

    const updatedSlideIndices: number[] = [];
    if (!this.running && project.slides.length > 0) {
      const slots = await readSlotsWithSidecar(project);
      if (this.project?.id !== targetProjectId || this.running) return false;
      for (const slot of slots) {
        if (slot.media === 'video' && slot.src === liveVideo.assetRelPath && (!slot.poster || !slot.durationSec)) {
          const slide = project.slides[slot.slideIndex];
          if (!slide) continue;
          slide.sectionHtml = updateSlotInSectionHtml(slide.sectionHtml, slot.slotId, {
            ...(slot.poster ? {} : { poster: relPoster }),
            ...(slot.durationSec || !liveVideo.durationSec ? {} : { durationSec: liveVideo.durationSec }),
          });
          if (!updatedSlideIndices.includes(slot.slideIndex)) {
            updatedSlideIndices.push(slot.slideIndex);
          }
        }
      }
    }

    if (this.running || this.project?.id !== targetProjectId) return false;
    invalidateStudioAgentSession(project.id);

    if (updatedSlideIndices.length > 0) {
      await writeDeckHtmlFromProject(project);
      if (this.project?.id !== targetProjectId) return true;
      for (const slideIndex of updatedSlideIndices) {
        this.emit('section-updated', {
          studioId: project.id,
          slideIndex,
          sectionHtml: project.slides[slideIndex].sectionHtml,
        });
      }
    } else {
      await saveStudioProject(project);
      if (this.project?.id !== targetProjectId) return true;
    }
    await this.emitChanged();
    return true;
  }

  async attachBriefFiles(filePaths: string[]): Promise<void> {
    if (this.refuseWhileRunning()) return;
    if (!this.project) await this.createProject();
    const project = this.project!;
    const imagePaths: string[] = [];
    const videoPaths: string[] = [];
    const docPaths: string[] = [];
    for (const fp of filePaths) {
      const ext = path.extname(fp).replace(/^\./, '').toLowerCase();
      if (HUB_IMAGE_EXTENSIONS.includes(ext)) imagePaths.push(fp);
      else if (HUB_VIDEO_EXTENSIONS.includes(ext)) videoPaths.push(fp);
      else docPaths.push(fp);
    }
    if (imagePaths.length > 0) {
      await this.attachUploadedImages(imagePaths.map((filePath) => ({ filePath })));
    }
    if (videoPaths.length > 0) {
      await this.attachUploadedVideos(videoPaths);
    }
    let added = 0;
    for (const fp of docPaths) {
      if (this.refuseWhileRunning()) break;
      try {
        const bf = await readBriefFile(fp);
        if (this.refuseWhileRunning() || this.project?.id !== project.id) break;
        upsertBriefFile(project.brief.files, bf);
        added += 1;
      } catch (err) {
        this.notify('error', errorMessage(err));
      }
    }
    if (added > 0 && !this.running && !this.startingFromHub && this.project?.id === project.id) {
      invalidateStudioAgentSession(project.id);
      await saveStudioProject(project);
      this.notify('success', tr('已导入 {0} 份参考资料', added));
      await this.emitChanged();
    }
  }

  async removeBriefFile(index: number): Promise<void> {
    if (this.refuseWhileRunning() || !this.project) return;
    this.project.brief.files.splice(index, 1);
    invalidateStudioAgentSession(this.project.id);
    await saveStudioProject(this.project);
    await this.emitChanged();
  }

  async updateBrief(
    patch: { background?: string; notes?: string },
    expectedProjectId?: string,
  ): Promise<void> {
    if (this.refuseWhileRunning()) return;
    if (expectedProjectId !== undefined && this.project?.id !== expectedProjectId) return;
    if (!this.project) await this.createProject();
    const project = this.project!;
    if (expectedProjectId !== undefined && project.id !== expectedProjectId) return;
    invalidateStudioAgentSession(project.id);
    if (patch.background !== undefined) project.brief.background = patch.background;
    if (patch.notes !== undefined) project.brief.notes = patch.notes;
    await saveStudioProject(project);
    await this.emitChanged();
  }

  // ── Copilot Agent Runtime (Stage 1 Outline, Stage 2 Deck & Surgical Edits) ──

  async interject(params: StudioInterjectParams): Promise<{ queued: boolean }> {
    const text = (params.text || '').trim();
    if (!text) return { queued: false };

    if (this.stopRequested) return { queued: false };

    const incomingChannel = resolveChatChannel(this.project, params.channel, params.activeStep);

    if (this.running && this.activeTurnChannel && incomingChannel !== this.activeTurnChannel) {
      this.notify(
        'warning',
        this.activeTurnChannel === 'deck'
          ? tr('PPT 助手正在执行任务，请切回「页面」查看或等待完成后再发讲稿消息')
          : tr('讲稿助手正在执行任务，请切回「讲稿」查看或等待完成后再发 PPT 消息'),
      );
      return { queued: false };
    }

    if (this.running && this.activeInterjectionInbox && !this.activeInterjectionInbox.isClosed) {
      const item = this.activeInterjectionInbox.enqueue({
        text,
        refTarget: params.refTarget,
      });
      if (item) {
        return { queued: true };
      }
    }

    // Race condition right as an active run finished saving: wait for teardown, then send as a fresh turn
    // (unless the user explicitly clicked Stop).
    const prevCtrl = this.abortController;
    const wasStoppedBeforeWait =
      this.stopRequested || (prevCtrl?.signal.aborted && prevCtrl.signal.reason !== normalRunCompletion);
    if (this.running && this.activeRunDone && !wasStoppedBeforeWait) {
      await this.activeRunDone;
    }

    if (this.stopRequested || (prevCtrl?.signal.aborted && prevCtrl.signal.reason !== normalRunCompletion)) {
      return { queued: false };
    }

    if (!this.running) {
      await this.sendChat({
        prompt: text,
        refTarget: params.refTarget,
        activeSlideIndex: params.activeSlideIndex,
        preferredStyleId: params.preferredStyleId,
        editScope: params.editScope,
        activeStep: params.activeStep,
        channel: incomingChannel,
      });
      return { queued: false };
    }

    return { queued: false };
  }

  private ensureChannelSession(project: StudioProject, channel: StudioChatChannel): StudioChatSession {
    const targetChannel = resolveChatChannel(project, channel);
    const now = new Date().toISOString();
    const deckSessions = getChannelSessions(project, 'deck');
    if (!project.sessions || project.sessions.length === 0 || deckSessions.length === 0) {
      const hadExplicitDeckId = Boolean(project.activeSessionId);
      const initialDeckId = project.activeSessionId || newStudioId();
      project.activeSessionId = initialDeckId;
      const initialDeck: StudioChatSession = {
        id: initialDeckId,
        channel: 'deck',
        title: deriveChatSessionTitle(project.messages, tr('初始对话')),
        createdAt: project.createdAt || now,
        updatedAt: project.updatedAt || now,
        messages: [...project.messages],
      };
      project.sessions = [initialDeck, ...(project.sessions ?? [])];
      if (!hadExplicitDeckId) {
        const defaultBucket = turnUndoBucketKey(project.id, 'default');
        const nextBucket = turnUndoBucketKey(project.id, initialDeckId);
        const existingUndo = this.turnUndoSnapshots.get(defaultBucket);
        if (existingUndo) {
          this.turnUndoSnapshots.delete(defaultBucket);
          if (!this.turnUndoSnapshots.has(nextBucket)) {
            this.turnUndoSnapshots.set(nextBucket, existingUndo);
          }
        }
        rekeyStudioAgentSession(project.id, 'default', initialDeckId);
      }
    }

    if (targetChannel === 'script') {
      let activeScript = getActiveChannelSession(project, 'script');
      if (!activeScript) {
        activeScript = {
          id: newStudioId(),
          channel: 'script',
          title: tr('新对话'),
          createdAt: now,
          updatedAt: now,
          messages: [],
        };
        project.sessions.push(activeScript);
        project.activeScriptSessionId = activeScript.id;
      } else {
        project.activeScriptSessionId = activeScript.id;
      }
      syncActiveChatSession(project);
      return activeScript;
    }

    syncActiveChatSession(project);
    return getActiveChannelSession(project, 'deck')!;
  }

  private appendMessageToChannel(
    project: StudioProject,
    channel: StudioChatChannel,
    msg: StudioChatMessage,
  ): void {
    const targetChannel = resolveChatChannel(project, channel);
    const stampedAt = msg.createdAt || new Date().toISOString();
    if (targetChannel === 'script') {
      const sess = this.ensureChannelSession(project, 'script');
      sess.messages.push(msg);
      sess.updatedAt = stampedAt;
      if (!sess.title.trim() || matchesMessage(sess.title, '新对话') || matchesMessage(sess.title, '讲稿对话')) {
        sess.title = deriveChatSessionTitle(sess.messages, tr('新对话'));
      }
      return;
    }
    project.messages.push(msg);
    const activeDeck = getActiveChannelSession(project, 'deck');
    if (activeDeck) {
      activeDeck.messages = project.messages;
      activeDeck.updatedAt = stampedAt;
      if (!activeDeck.title.trim() || matchesMessage(activeDeck.title, '新对话')) {
        activeDeck.title = deriveChatSessionTitle(project.messages, tr('新对话'));
      }
    }
  }

  private replaceChannelMessages(
    project: StudioProject,
    channel: StudioChatChannel,
    nextMessages: StudioChatMessage[],
  ): void {
    const targetChannel = resolveChatChannel(project, channel);
    const now = new Date().toISOString();
    if (targetChannel === 'script') {
      const sess = this.ensureChannelSession(project, 'script');
      sess.messages = nextMessages;
      sess.updatedAt = now;
      return;
    }
    project.messages = nextMessages;
    const activeDeck = getActiveChannelSession(project, 'deck');
    if (activeDeck) {
      activeDeck.messages = project.messages;
      activeDeck.updatedAt = now;
    }
  }

  async createChatSession(title?: string, channel: StudioChatChannel = 'deck'): Promise<{ sessionId: string } | null> {
    if (this.refuseWhileRunning() || !this.project) return null;
    const targetProject = this.project;
    return this.serializeProjectAssets(targetProject.id, async () => {
      if (this.refuseWhileRunning() || this.deletedProjectIds.has(targetProject.id)) return null;
      const project = this.project?.id === targetProject.id ? this.project : targetProject;
      const targetChannel = resolveChatChannel(project, channel);

      if (targetChannel === 'script') {
        const existingScript = getActiveChannelSession(project, 'script');
        if (!existingScript) {
          const created = this.ensureChannelSession(project, 'script');
          if (title?.trim()) created.title = title.trim();
          invalidateStudioAgentSession(project.id, created.id);
          await saveStudioProject(project);
          await this.emitChanged();
          return { sessionId: created.id };
        }
        if (existingScript.messages.length === 0) {
          invalidateStudioAgentSession(project.id, existingScript.id);
          return { sessionId: existingScript.id };
        }
        const now = new Date().toISOString();
        const nextSession: StudioChatSession = {
          id: newStudioId(),
          channel: 'script',
          title: title?.trim() || tr('新对话'),
          createdAt: now,
          updatedAt: now,
          messages: [],
        };
        project.sessions!.push(nextSession);
        project.activeScriptSessionId = nextSession.id;
        this.lastSettledMessage = null;
        this.lastTurnSnapshot = null;
        invalidateStudioAgentSession(project.id, nextSession.id);
        await saveStudioProject(project);
        this.notify('success', tr('已开启新讲稿对话，当前各页讲稿与修订记录保持不变'));
        await this.emitChanged();
        return { sessionId: nextSession.id };
      }

      this.ensureChannelSession(project, 'deck');

      if (project.messages.length === 0 && project.activeSessionId) {
        invalidateStudioAgentSession(project.id, project.activeSessionId);
        return { sessionId: project.activeSessionId };
      }

      const now = new Date().toISOString();
      const nextSession: StudioChatSession = {
        id: newStudioId(),
        channel: 'deck',
        title: title?.trim() || tr('新对话'),
        createdAt: now,
        updatedAt: now,
        messages: [],
      };
      project.sessions!.push(nextSession);
      project.activeSessionId = nextSession.id;
      project.messages = [];
      this.lastSettledMessage = null;
      this.lastTurnSnapshot = null;
      invalidateStudioAgentSession(project.id, nextSession.id);
      await saveStudioProject(project);
      this.notify('success', tr('已开启新对话，当前 PPT 与参考资料保持不变'));
      await this.emitChanged();
      return { sessionId: nextSession.id };
    });
  }

  async switchChatSession(sessionId: string, channel?: StudioChatChannel): Promise<void> {
    if (this.refuseWhileRunning() || !this.project || !sessionId) return;
    const targetProject = this.project;
    return this.serializeProjectAssets(targetProject.id, async () => {
      if (this.refuseWhileRunning() || this.deletedProjectIds.has(targetProject.id)) return;
      const project = this.project?.id === targetProject.id ? this.project : targetProject;
      if (!project.sessions || project.sessions.length === 0) return;
      const target = project.sessions.find((s) => s.id === sessionId);
      if (!target) return;

      const targetChannel = normalizeChatChannel(target.channel);
      if (channel && resolveChatChannel(project, channel) !== targetChannel) return;

      if (targetChannel === 'script') {
        if (project.activeScriptSessionId === target.id) return;
        syncActiveChatSession(project);
        project.activeScriptSessionId = target.id;
      } else {
        this.ensureChannelSession(project, 'deck');
        if (project.activeSessionId === target.id) return;
        project.activeSessionId = target.id;
        project.messages = [...target.messages];
      }

      this.lastSettledMessage = null;
      this.lastTurnSnapshot = null;
      await saveStudioProject(project);
      await this.emitChanged();
    });
  }

  async deleteChatSession(sessionId: string, channel?: StudioChatChannel): Promise<void> {
    if (this.refuseWhileRunning() || !this.project || !sessionId) return;
    const targetProject = this.project;
    return this.serializeProjectAssets(targetProject.id, async () => {
      if (this.refuseWhileRunning() || this.deletedProjectIds.has(targetProject.id)) return;
      const project = this.project?.id === targetProject.id ? this.project : targetProject;
      if (!project.sessions || project.sessions.length === 0) return;
      const target = project.sessions.find((s) => s.id === sessionId);
      if (!target) return;

      const targetChannel = normalizeChatChannel(target.channel);
      if (channel && resolveChatChannel(project, channel) !== targetChannel) return;

      if (targetChannel === 'deck') {
        this.ensureChannelSession(project, 'deck');
      } else {
        syncActiveChatSession(project);
      }

      const beforeLen = project.sessions.length;
      project.sessions = project.sessions.filter((s) => s.id !== sessionId);
      if (project.sessions.length === beforeLen) return;

      invalidateStudioAgentSession(project.id, sessionId);
      this.turnUndoSnapshots.delete(turnUndoBucketKey(project.id, sessionId));

      if (targetChannel === 'script') {
        if (project.activeScriptSessionId === sessionId) {
          const remainingScript = getChannelSessions(project, 'script');
          if (remainingScript.length > 0) {
            const nextActive = [...remainingScript].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
            project.activeScriptSessionId = nextActive.id;
          } else {
            project.activeScriptSessionId = undefined;
          }
          this.lastSettledMessage = null;
          this.lastTurnSnapshot = null;
        }
      } else if (project.activeSessionId === sessionId) {
        const remainingDeck = getChannelSessions(project, 'deck');
        if (remainingDeck.length > 0) {
          const nextActive = [...remainingDeck].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
          project.activeSessionId = nextActive.id;
          project.messages = [...nextActive.messages];
        } else {
          const now = new Date().toISOString();
          const fresh: StudioChatSession = {
            id: newStudioId(),
            channel: 'deck',
            title: tr('新对话'),
            createdAt: now,
            updatedAt: now,
            messages: [],
          };
          project.sessions.unshift(fresh);
          project.activeSessionId = fresh.id;
          project.messages = [];
        }
        this.lastSettledMessage = null;
        this.lastTurnSnapshot = null;
      }

      await saveStudioProject(project);
      await this.emitChanged();
    });
  }

  private async ingestAttachmentsIntoProject(
    project: StudioProject,
    attachments: StudioHubAttachment[],
    opts?: {
      promptText?: string;
      explicitRoleByAssetId?: ReadonlyMap<string, 'mandatory' | 'reference'>;
      allAssetNames?: ReadonlyArray<string>;
    },
  ): Promise<StudioMessageAttachment[]> {
    if (!attachments || attachments.length === 0) return [];
    const isTemplate = project.kind === 'template';
    await mkdir(studioAssetsDir(project.id), { recursive: true });

    const uploadedImages: StudioUploadedImage[] = [...(project.uploadedImages ?? [])];
    const uploadedVideos: StudioUploadedVideo[] = [...(project.uploadedVideos ?? [])];
    const messageAttachments: StudioMessageAttachment[] = [];
    const promptText = (opts?.promptText || '').trim();
    const effectiveAllNames = this.collectTurnAssetNames({
      attachments,
      extraNames: opts?.allAssetNames,
    });

    for (let idx = 0; idx < attachments.length; idx++) {
      const att = attachments[idx];
      if (!att) continue;

      if (att.kind === 'doc') {
        if (!att.filePath) continue;
        if (isTemplate && isDesignSourceExtension(att.filePath)) {
          try {
            const src = await ingestDesignSource(att.filePath, studioProjectDir(project.id), studioAssetsDir(project.id));
            src.name = uniqueDocumentName(project.designSources ?? [], src.name);
            project.designSources = [...(project.designSources ?? []), src];
            messageAttachments.push({
              id: att.id || src.id,
              kind: 'doc',
              name: src.name,
              sizeBytes: att.sizeBytes,
            });
          } catch (err) {
            console.warn('[studio] failed to ingest design source:', att.filePath, err);
            this.notify('error', errorMessage(err));
          }
          continue;
        }
        if (!isTemplate && path.extname(att.filePath).toLowerCase() === '.pptx') {
          try {
            const extracted = await readPptxForStudio(att.filePath);
            if (extracted.slides.length > 0) {
              const rawName = deckTitle(path.basename(att.filePath)) || tr('导入演示文稿');
              const pptxRoleHint: 'mandatory' | 'reference' = promptText
                ? inferAssetRoleHintForAsset(
                    promptText,
                    (att.name || path.basename(att.filePath)).trim(),
                    effectiveAllNames,
                  )
                : 'mandatory';
              const mediaBySlide = new Map<number, string[]>();
              for (let mi = 0; mi < extracted.media.length; mi++) {
                const m = extracted.media[mi];
                const repeated =
                  extracted.slides.length >= 4 &&
                  m.slideNumbers.length >= Math.max(3, Math.ceil(extracted.slides.length * 0.6));
                const firstSlidePad = String(m.slideNumbers[0] ?? 1).padStart(2, '0');
                const displayName = repeated
                  ? tr('原PPT-品牌标识-{0}.{1}', mi + 1, m.ext)
                  : tr('原PPT-P{0}-图{1}.{2}', firstSlidePad, mi + 1, m.ext);
                const filename = `pptx-${Date.now()}-${idx}-${mi + 1}.${m.ext}`;
                await writeFile(path.join(studioAssetsDir(project.id), filename), m.data);
                const assetRelPath = `assets/${filename}`;
                const dims = readImageDimensionsFromBuffer(m.data);
                const bindAsBrandLogo = repeated && pptxRoleHint !== 'reference';
                uploadedImages.push({
                  id: `pptx-img-${idx}-${mi + 1}`,
                  name: displayName,
                  assetRelPath,
                  isLogo: bindAsBrandLogo,
                  ...(dims ? { width: dims.width, height: dims.height } : {}),
                });
                if (bindAsBrandLogo && project.outline && !project.outline.logoAsset) {
                  project.outline.logoAsset = assetRelPath;
                }
                for (const sn of m.slideNumbers) {
                  const list = mediaBySlide.get(sn) ?? [];
                  list.push(displayName);
                  mediaBySlide.set(sn, list);
                }
              }
              if (uploadedImages.length > 0) {
                project.uploadedImages = [...uploadedImages];
              }
              const visibleSlides = extracted.slides.filter((s) => !s.hidden);
              const mdLines: string[] = [
                tr('# 原 PPT 提取内容：{0}', rawName),
                '',
                tr('- 原文件：{0}', path.basename(att.filePath)),
                tr('- 页数：共 {0} 页（可见 {1} 页）', extracted.slides.length, visibleSlides.length),
                tr('- 提取图片：{0} 张（已自动存入当前方案图片素材库，可直接复用）', extracted.media.length),
                '',
              ];
              for (const s of extracted.slides) {
                const pad = String(s.index).padStart(2, '0');
                mdLines.push(`## P${pad} ${s.title || tr('无标题')}${s.hidden ? tr('（原隐藏页）') : ''}`);
                const imgs = mediaBySlide.get(s.index);
                if (imgs && imgs.length > 0) {
                  mdLines.push(tr('> 本页包含原图：{0}', imgs.join(tr('、'))));
                }
                if (s.text.trim()) {
                  mdLines.push('', tr('### 页面正文'), s.text.trim());
                }
                if (s.notes.trim()) {
                  mdLines.push('', tr('### 原演讲者备注'), s.notes.trim());
                }
                mdLines.push('');
              }
              const briefText = mdLines.join('\n').trim();
              const bf: BriefFile = {
                name: tr('原PPT提取-{0}.md', rawName),
                sourceId: briefSourceId(att.filePath),
                chars: briefText.length,
                text: briefText,
              };
              upsertBriefFile(project.brief.files, bf);
              messageAttachments.push({
                id: att.id || `doc-${Date.now().toString(36)}-${idx}`,
                kind: 'doc',
                name: (att.name || path.basename(att.filePath)).trim(),
                sizeBytes: att.sizeBytes,
              });
              continue;
            }
          } catch (err) {
            console.warn('[studio] failed to extract pptx with media, falling back to brief reader:', att.filePath, err);
          }
        }
        try {
          const bf = await readBriefFile(att.filePath);
          const name = upsertBriefFile(project.brief.files, bf);
          messageAttachments.push({
            id: att.id || `doc-${Date.now().toString(36)}-${idx}`,
            kind: 'doc',
            name,
            sizeBytes: att.sizeBytes,
          });
        } catch (err) {
          console.warn('[studio] failed to read brief doc:', att.filePath, err);
          this.notify('error', errorMessage(err));
        }
        continue;
      }

      if (att.assetId && isSafeAssetId(att.assetId)) {
        try {
          // Keep project.uploadedImages in sync BEFORE materialization so prior local/PPTX images
          // pushed into the local `uploadedImages` array are never clobbered by the splice below.
          if (uploadedImages.length > 0) {
            project.uploadedImages = [...uploadedImages];
          }
          const libRecord =
            this.assets?.getRecord(att.assetId) ?? (await getAssetRecordById(att.assetId));
          const roleHint: 'mandatory' | 'reference' =
            opts?.explicitRoleByAssetId?.get(att.assetId) ??
            (promptText
              ? inferAssetRoleHintForAssetNames(
                  promptText,
                  [att.name, libRecord?.name],
                  effectiveAllNames,
                )
              : 'mandatory');
          const mat = await this.materializeLibraryAssetToProject(project, att.assetId, {
            roleHint,
          });
          if (mat) {
            // Sync local uploadedImages view with project.uploadedImages mutated by materialization
            uploadedImages.splice(0, uploadedImages.length, ...(project.uploadedImages ?? []));
            if (roleHint === 'reference') {
              this.recordProjectReferenceAsset(project, mat.asset.id, mat.assetRelPath);
            } else if (mat.asset.kind === 'logo' && project.outline) {
              this.bindLogoAssetToOutlineIfEmpty(project.outline, mat.asset.logoVariant, mat.assetRelPath);
            }
            messageAttachments.push({
              id: mat.uploadedImage.id,
              kind: 'image',
              name: mat.asset.name,
              sizeBytes: mat.asset.sizeBytes,
              assetRelPath: mat.assetRelPath,
              assetId: mat.asset.id,
              assetKind: mat.asset.kind,
              assetScope: mat.asset.scope,
            });
          }
        } catch (err) {
          console.warn('[studio] failed to materialize library asset attachment:', att.assetId, err);
          this.notify('error', errorMessage(err));
        }
        continue;
      }

      if (att.kind === 'image') {
        try {
          const imgName = (att.name || `image-${idx + 1}.png`).trim();
          const localRoleHint: 'mandatory' | 'reference' = promptText
            ? inferAssetRoleHintForAsset(promptText, imgName, effectiveAllNames)
            : 'mandatory';
          const isLogo =
            /logo|院徽|台标|标识|商标/i.test(imgName) && localRoleHint !== 'reference';
          const slug = sanitizeImageSlug(imgName, isLogo ? 'logo' : 'img');
          let assetRelPath = '';
          let imgSha256: string | undefined;
          let parsedDims: { width: number; height: number } | null = null;
          let reusedExisting: StudioUploadedImage | undefined;

          const findExistingByHash = async (hash: string): Promise<StudioUploadedImage | undefined> => {
            for (const u of uploadedImages) {
              if (u.sha256 === hash) return u;
              if (!u.sha256 && u.assetRelPath) {
                const abs = path.join(studioDeckDir(project.id), u.assetRelPath);
                if (existsSync(abs)) {
                  u.sha256 = await hashFileSha256(abs).catch(() => undefined);
                  if (u.sha256 === hash) return u;
                }
              }
            }
            return undefined;
          };

          if (att.filePath && existsSync(att.filePath)) {
            const rawExt = path.extname(att.filePath).replace(/^\./, '').toLowerCase();
            const ext = HUB_IMAGE_EXTENSIONS.includes(rawExt) ? rawExt : 'png';
            const st = await stat(att.filePath);
            if (!st.isFile() || st.size > MAX_HUB_IMAGE_BYTES) {
              continue;
            }
            if (ext === 'svg') {
              const rawSvg = await readFile(att.filePath, 'utf8');
              const safeBuf = Buffer.from(sanitizeSvgContent(rawSvg), 'utf8');
              imgSha256 = createHash('sha256').update(safeBuf).digest('hex');
              reusedExisting = await findExistingByHash(imgSha256);
              if (reusedExisting) {
                assetRelPath = reusedExisting.assetRelPath;
              } else {
                const filename = `user-${Date.now()}-${idx}-${slug}.${ext}`;
                assetRelPath = `assets/${filename}`;
                await writeFile(path.join(studioAssetsDir(project.id), filename), safeBuf);
              }
            } else {
              const fileBytes = await readFile(att.filePath);
              parsedDims = readImageDimensionsFromBuffer(fileBytes);
              imgSha256 = createHash('sha256').update(fileBytes).digest('hex');
              reusedExisting = await findExistingByHash(imgSha256);
              if (reusedExisting) {
                assetRelPath = reusedExisting.assetRelPath;
              } else {
                const filename = `user-${Date.now()}-${idx}-${slug}.${ext}`;
                assetRelPath = `assets/${filename}`;
                await writeFile(path.join(studioAssetsDir(project.id), filename), fileBytes);
              }
            }
          } else if (att.dataUrl) {
            const m = att.dataUrl.match(/^data:image\/([a-z0-9+.-]+);base64,(.+)$/i);
            if (m) {
              const b64Clean = m[2].replace(/\s+/g, '');
              if (Math.ceil((b64Clean.length * 3) / 4) <= MAX_HUB_IMAGE_BYTES + 3) {
                const ext = imageExtFromDataUrlSub(m[1]);
                let buf = Buffer.from(b64Clean, 'base64');
                if (buf.length <= MAX_HUB_IMAGE_BYTES) {
                  if (ext === 'svg') {
                    buf = Buffer.from(sanitizeSvgContent(buf.toString('utf8')), 'utf8');
                  } else {
                    parsedDims = readImageDimensionsFromBuffer(buf);
                  }
                  imgSha256 = createHash('sha256').update(buf).digest('hex');
                  reusedExisting = await findExistingByHash(imgSha256);
                  if (reusedExisting) {
                    assetRelPath = reusedExisting.assetRelPath;
                  } else {
                    const filename = `user-${Date.now()}-${idx}-${slug}.${ext}`;
                    assetRelPath = `assets/${filename}`;
                    await writeFile(path.join(studioAssetsDir(project.id), filename), buf);
                  }
                }
              }
            }
          }

          if (assetRelPath) {
            const imgId = reusedExisting?.id || att.id || `img-${Date.now().toString(36)}-${idx}`;
            if (!reusedExisting) {
              uploadedImages.push({
                id: imgId,
                name: imgName,
                assetRelPath,
                isLogo,
                ...(imgSha256 ? { sha256: imgSha256 } : {}),
                ...(parsedDims ? { width: parsedDims.width, height: parsedDims.height } : {}),
              });
            } else {
              if (isLogo && !reusedExisting.isLogo) {
                reusedExisting.isLogo = true;
              }
              if (parsedDims && (!reusedExisting.width || !reusedExisting.height)) {
                reusedExisting.width = parsedDims.width;
                reusedExisting.height = parsedDims.height;
              }
            }
            if (uploadedImages.length > 0) {
              project.uploadedImages = [...uploadedImages];
            }
            if (localRoleHint === 'reference') {
              this.recordProjectReferenceAsset(project, '', assetRelPath);
            } else if (isLogo && project.outline && !project.outline.logoAsset) {
              project.outline.logoAsset = assetRelPath;
            }
            messageAttachments.push({
              id: imgId,
              kind: 'image',
              name: imgName,
              sizeBytes: att.sizeBytes,
              assetRelPath,
            });
          }
        } catch (err) {
          console.warn('[studio] failed to save uploaded image:', att.name, err);
          this.notify('error', errorMessage(err));
        }
        continue;
      }

      if (att.kind === 'video') {
        if (isTemplate) {
          this.notify('warning', tr('模板设计项目暂不支持视频，已跳过：{0}', att.name));
          continue;
        }
        if (!att.filePath || !existsSync(att.filePath)) continue;
        try {
          const rawExt = path.extname(att.filePath).toLowerCase();
          if (!STUDIO_VIDEO_EXTS.has(rawExt)) continue;
          const info = await stat(att.filePath).catch(() => null);
          if (!info || !info.isFile() || info.size <= 0 || info.size > MAX_STUDIO_VIDEO_BYTES) continue;
          const sha256 = await hashFileSha256(att.filePath);
          const existing = uploadedVideos.find((v) => v.sha256 === sha256);
          if (existing) {
            messageAttachments.push({
              id: existing.id,
              kind: 'video',
              name: existing.name,
              sizeBytes: existing.sizeBytes,
              assetRelPath: existing.assetRelPath,
            });
            continue;
          }
          const fileName = `video-${sha256.slice(0, 16)}${rawExt}`;
          const outPath = path.join(studioAssetsDir(project.id), fileName);
          await ensureContentAddressedVideoFile({ filePath: att.filePath, expectedSize: info.size }, outPath);
          const vidId = att.id || `vid-${Date.now().toString(36)}-${idx}`;
          const vidName = (att.name || path.basename(att.filePath)).trim();
          const assetRelPath = `assets/${fileName}`;
          uploadedVideos.push({
            id: vidId,
            name: vidName,
            assetRelPath,
            sizeBytes: info.size,
            sha256,
          });
          messageAttachments.push({
            id: vidId,
            kind: 'video',
            name: vidName,
            sizeBytes: info.size,
            assetRelPath,
          });
        } catch (err) {
          console.warn('[studio] failed to save uploaded video:', att.name, err);
          this.notify('error', errorMessage(err));
        }
      }
    }

    if (uploadedImages.length > 0) {
      project.uploadedImages = uploadedImages;
    }
    if (uploadedVideos.length > 0) {
      project.uploadedVideos = uploadedVideos;
    }
    return messageAttachments;
  }

  private async ensureActiveProjectForChat(preferredStyleId?: PptStyleId): Promise<StudioProject> {
    if (this.project) return this.project;
    if (!this.pendingCreateProject) {
      this.pendingCreateProject = this.createProject(tr('新建演示方案'), preferredStyleId).finally(() => {
        this.pendingCreateProject = null;
      });
    }
    return this.pendingCreateProject;
  }

  async sendChat(params: StudioSendChatParams): Promise<void> {
    const selection = selectedPlaybookFields(params.playbookId);
    // Resolve point edits synchronously against the open project before exclusive() takes the lock.
    // Never create a project or truncate a retry's history for a stale canvas selection.
    const point = params.refTarget?.elementPath?.length ? params.refTarget : undefined;
    if (params.refTarget?.blockId && !point) throw stale();
    let project: StudioProject;
    if (point) {
      if (!this.project || this.project.id !== params.expectedProjectId || this.deletedProjectIds.has(this.project.id)) {
        throw new Error(tr('项目已切换，请回到原项目重新选择要修改的元素'));
      }
      if (this.running || this.startingFromHub) throw new Error(tr('正在执行其他任务，请稍后重试'));
      project = this.project;
      const refTarget = resolveStudioRefTarget(point, project.slides, project.kind === 'template');
      if (!refTarget) throw new Error(tr('选中的页面已不存在，请重新选择要修改的元素'));
      validatePoint(project.slides[refTarget.slideIndex], refTarget);
      params = { ...params, activeSlideIndex: refTarget.slideIndex, editScope: 'active-slide', refTarget };
    } else {
      if (this.refuseWhileRunning()) return;
      if (
        params.playbookId !== undefined &&
        (this.project?.kind === 'template' || resolveChatChannel(this.project, params.channel, params.activeStep) !== 'deck')
      ) {
        throw new Error(tr('请在 PPT 大纲或页面对话中选择文稿体裁'));
      }
      project = await this.ensureActiveProjectForChat(params.preferredStyleId);
      if (this.refuseWhileRunning()) return;
    }
    const rawPrompt = (params.prompt || '').trim();
    if (params.refTarget?.blockId && !params.attachments?.length) {
      const slide = project.slides[params.refTarget.slideIndex];
      if (slide?.showcase && !slide.composition) {
        const sArgs = pointShowcaseEditArgs(slide, params.refTarget, rawPrompt, project);
        if (sArgs) {
          planShowcaseEdit(slide, sArgs, project, params.refTarget, {
            libraryRecords: this.assets?.getVisibleRecordsForWiki(project.wikiId ?? null),
          });
        }
      } else {
        const args = pointEditArgs(slide, params.refTarget, rawPrompt);
        if (args) planChartEdit(slide, args, rawPrompt, params.refTarget);
      }
    }
    const incomingAttachments = params.attachments ?? [];
    const incomingAssetRefs = Array.isArray(params.assetRefs) ? params.assetRefs : [];
    const baseText =
      rawPrompt ||
      (params.answerAsk
        ? params.answerAsk.skipped
          ? tr('请跳过该问题，由你自行判断并继续推进。')
          : (params.answerAsk.answer || '').trim()
        : '');
    if (
      !baseText &&
      incomingAttachments.length === 0 &&
      incomingAssetRefs.length === 0 &&
      !(params.messageAttachments && params.messageAttachments.length > 0)
    ) {
      return;
    }

    const channel = resolveChatChannel(project, params.channel, params.activeStep);
    if (params.playbookId !== undefined && (channel !== 'deck' || project.kind === 'template' || !project.outline)) {
      throw new Error(tr('请在 PPT 大纲或页面对话中选择文稿体裁'));
    }
    const effectiveActiveStep: StudioActiveStep | undefined =
      project.kind === 'template'
        ? params.activeStep === 'outline'
          ? 'outline'
          : 'slides'
        : params.activeStep ?? (channel === 'script' ? 'script' : undefined);

    await this.exclusive(
      async (signal) => {
        const turnStartedAt = Date.now();
        const previous = new Map(project.slides.map((s) => [s.id, previousSlide(project, s)] as const));
        const preTurnSnapshot = this.activeTurnPreSnapshot ?? captureTurnPreSnapshot(project);
        const channelSessionId =
          channel === 'script'
            ? this.ensureChannelSession(project, 'script').id
            : project.activeSessionId;
        this.activeTurnSessionId = channelSessionId;

        const allTurnAssetNames = this.collectTurnAssetNames({
          assetRefs: incomingAssetRefs,
          attachments: incomingAttachments,
          messageAttachments: params.messageAttachments,
        });
        const explicitRoleByAssetId = new Map<string, 'mandatory' | 'reference'>();
        for (const ref of incomingAssetRefs) {
          if (ref?.assetId && ref.roleHint) {
            explicitRoleByAssetId.set(ref.assetId, ref.roleHint);
          }
        }

        const ingestedAttachments =
          incomingAttachments.length > 0
            ? await this.ingestAttachmentsIntoProject(project, incomingAttachments, {
                promptText: baseText,
                explicitRoleByAssetId,
                allAssetNames: allTurnAssetNames,
              })
            : [];

        const displayAttachments: StudioMessageAttachment[] = [
          ...(params.messageAttachments ?? []),
          ...ingestedAttachments,
        ];

        // Materialize explicit `assetRefs` (Copy-on-Use) and collect structured context for this turn
        const materializedRefEntries: Array<{
          ref: StudioAssetRef;
          asset: LibraryAssetRecord;
          assetRelPath: string;
        }> = [];
        const seenDisplayAssetIds = new Set(
          displayAttachments.map((a) => a.assetId).filter((id): id is string => Boolean(id)),
        );
        const seenContextAssetIds = new Set<string>();
        const newlyMaterializedRefs: StudioMessageAttachment[] = [];

        const combinedRefs: StudioAssetRef[] = incomingAssetRefs.map((r) => ({
          ...r,
          roleHint:
            r.roleHint ??
            this.inferRoleHintForAssetRef(baseText, r.assetId, r.name, allTurnAssetNames),
        }));
        for (const att of displayAttachments) {
          if (att.assetId && !combinedRefs.some((r) => r.assetId === att.assetId)) {
            combinedRefs.push({
              assetId: att.assetId,
              name: att.name,
              kind: att.assetKind ?? 'product',
              scope: att.assetScope ?? 'global',
              roleHint: this.inferRoleHintForAssetRef(baseText, att.assetId, att.name, allTurnAssetNames),
            });
          }
        }

        for (const ref of combinedRefs) {
          if (!ref?.assetId || !isSafeAssetId(ref.assetId) || seenContextAssetIds.has(ref.assetId)) continue;
          const mat = await this.materializeLibraryAssetToProject(project, ref.assetId, {
            roleHint: ref.roleHint,
          });
          if (!mat) continue;
          seenContextAssetIds.add(mat.asset.id);
          if (ref.roleHint === 'reference') {
            this.recordProjectReferenceAsset(project, mat.asset.id, mat.assetRelPath);
          } else if (mat.asset.kind === 'logo' && project.outline) {
            this.bindLogoAssetToOutlineIfEmpty(project.outline, mat.asset.logoVariant, mat.assetRelPath);
          }
          materializedRefEntries.push({ ref, asset: mat.asset, assetRelPath: mat.assetRelPath });
          if (!seenDisplayAssetIds.has(mat.asset.id)) {
            seenDisplayAssetIds.add(mat.asset.id);
            const msgAtt: StudioMessageAttachment = {
              id: mat.uploadedImage.id,
              kind: 'image',
              name: mat.asset.name,
              sizeBytes: mat.asset.sizeBytes,
              assetRelPath: mat.assetRelPath,
              assetId: mat.asset.id,
              assetKind: mat.asset.kind,
              assetScope: mat.asset.scope,
            };
            displayAttachments.push(msgAtt);
            newlyMaterializedRefs.push(msgAtt);
          }
        }

        let brandDefaultsNote = '';
        let brandDefaultsMutated = false;
        if (params.useBrandDefaults && project.outline && project.kind !== 'template') {
          const applied = await this.applyBrandDefaultsToProject(project);
          brandDefaultsMutated = applied.mutated;
          const parts: string[] = [];
          if (applied.light) parts.push(`浅底默认 Logo「${applied.light.asset.name}」(${applied.light.relPath})`);
          if (applied.dark) parts.push(`深底默认 Logo「${applied.dark.asset.name}」(${applied.dark.relPath})`);
          if (parts.length > 0) {
            brandDefaultsNote = `[已自动注入品牌默认资产：${parts.join(tr('；'))}]`;
          }
        }

        if (ingestedAttachments.length > 0 || newlyMaterializedRefs.length > 0 || brandDefaultsMutated) {
          invalidateStudioAgentSession(project.id);
        }

        const text =
          baseText ||
          (displayAttachments.length > 0
            ? displayAttachments.every((a) => a.kind === 'image')
              ? tr('请结合我发送的图片进行处理。')
              : project.kind === 'template'
                ? tr('请结合我发送的设计参考文件进行分析与处理。')
                : tr('请结合我发送的文件与资料进行处理。')
            : '');
        if (!text) return;

        // Load user-attached raster images (up to 4 images, <= 4MB each) so vision-capable engines
        // (Builtin Gemini/OpenAI & Antigravity ACP) can directly inspect pasted screenshots in this turn.
        const turnUserImages: Array<{ mimeType: string; data: string; name?: string; assetRelPath?: string }> = [];
        const RASTER_MIMES: Record<string, string> = {
          '.png': 'image/png',
          '.jpg': 'image/jpeg',
          '.jpeg': 'image/jpeg',
          '.webp': 'image/webp',
          '.gif': 'image/gif',
        };
        const imageCandidatesForTurn = [
          ...ingestedAttachments,
          ...newlyMaterializedRefs,
          ...displayAttachments.filter(
            (a) =>
              a.assetId &&
              !ingestedAttachments.some((x) => x.assetRelPath === a.assetRelPath) &&
              !newlyMaterializedRefs.some((x) => x.assetRelPath === a.assetRelPath),
          ),
        ];
        for (const att of imageCandidatesForTurn) {
          if (att.kind !== 'image' || !att.assetRelPath || turnUserImages.length >= 4) continue;
          const ext = path.extname(att.assetRelPath).toLowerCase();
          const mimeType = RASTER_MIMES[ext];
          if (!mimeType) continue;
          try {
            const abs = path.join(studioDeckDir(project.id), att.assetRelPath);
            const st = await stat(abs);
            if (st.size > 0 && st.size <= 4 * 1024 * 1024) {
              const buf = await readFile(abs);
              const uploaded = project.uploadedImages?.find(u => u.assetRelPath === att.assetRelPath);
              turnUserImages.push({
                mimeType,
                data: buf.toString('base64'),
                name: att.name,
                ...(uploaded && !uploaded.isLogo ? { assetRelPath: att.assetRelPath } : {}),
              });
            }
          } catch {
            /* skip unreadable image */
          }
        }

        const promptAddenda: string[] = [];
        const nonAssetIngested = ingestedAttachments.filter((a) => !a.assetId);
        if (nonAssetIngested.length > 0) {
          promptAddenda.push(
            `[本轮用户直接附加了 ${nonAssetIngested.length} 个文件：${nonAssetIngested
              .map((a) => {
                const kindLabel = a.kind === 'image' ? tr('图片') : a.kind === 'video' ? tr('视频') : tr('文件');
                const visualNote =
                  a.kind === 'image' && turnUserImages.some((img) => img.name === a.name)
                    ? '，已附带真实画面供直接观察'
                    : '';
                const localRefNote =
                  a.kind === 'image' &&
                  baseText &&
                  inferAssetRoleHintForAsset(baseText, a.name, allTurnAssetNames) === 'reference'
                    ? '，仅作视觉参考，勿作为本稿品牌 Logo'
                    : '';
                return a.assetRelPath
                  ? `${kindLabel}「${a.name}」(${a.assetRelPath}${visualNote}${localRefNote})`
                  : `${kindLabel}「${a.name}」`;
              })
              .join(tr('、'))}]`,
          );
        }
        if (materializedRefEntries.length > 0) {
          const hasMandatory = materializedRefEntries.some(({ ref }) => ref.roleHint !== 'reference');
          const hasReference = materializedRefEntries.some(({ ref }) => ref.roleHint === 'reference');
          const refLines = materializedRefEntries.map(({ ref, asset, assetRelPath }) => {
            const isReference = ref.roleHint === 'reference';
            const roleLabel = isReference
              ? '视觉参考'
              : asset.kind === 'logo'
                ? '必用素材（品牌 Logo）'
                : '必用素材';
            const refConstraint =
              isReference && asset.kind === 'logo' ? '；仅作视觉参考，勿作为本稿品牌 Logo 使用' : '';
            const dimsLabel = asset.width && asset.height ? `${asset.width}×${asset.height}` : asset.ext.toUpperCase();
            const alphaLabel = asset.hasAlpha ? '透明底' : '不透明';
            const desc = (asset.description || asset.aiDescription || '').trim();
            const tagStr = asset.tags.length > 0 ? `；标签：${asset.tags.join('/')}` : '';
            const descStr = desc ? `；用途：${desc}` : '';
            return `- ${roleLabel}「${asset.name}」(kind=${asset.kind}, path=${assetRelPath}, id=${asset.id}, ${dimsLabel}, ${alphaLabel}${tagStr}${descStr}${refConstraint})`;
          });
          const headerNote =
            hasMandatory && hasReference
              ? '已物化至本稿相对路径；必用素材请在对应页面直接使用，视觉参考仅作风格/构图借鉴，勿当作本稿品牌 Logo'
              : hasReference
                ? '已物化至本稿相对路径，仅作视觉/风格参考，勿直接贴入页面或当作本稿品牌 Logo'
                : '已物化至本稿相对路径，请在对应页面直接使用';
          promptAddenda.push(`[本轮引用的资源库素材（${headerNote}）：\n${refLines.join('\n')}]`);
        }
        if (brandDefaultsNote) {
          promptAddenda.push(brandDefaultsNote);
        }

        const agentUserPrompt =
          promptAddenda.length > 0 ? `${text}\n\n${promptAddenda.join('\n\n')}` : text;

        let resolvedAskContext:
          | {
              question: string;
              options: string[];
              selectedOption?: string;
              skipped?: boolean;
              priorUserPrompt?: string;
            }
          | undefined;

        const currentChannelMessages = getChannelMessages(project, channel);
        if (params.answerAsk) {
          const targetIdx = currentChannelMessages.findIndex(
            (m) => m.id === params.answerAsk!.messageId && m.role === 'assistant',
          );
          const targetMsg = targetIdx >= 0 ? currentChannelMessages[targetIdx] : undefined;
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
              if (currentChannelMessages[i].role === 'user' && currentChannelMessages[i].text.trim()) {
                priorUserPrompt = currentChannelMessages[i].text.trim();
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
        } else if (!params.truncateFromMessageId && !params.refTarget && currentChannelMessages.length > 0) {
          // Auto-settle an unanswered ClarifyCard on the immediately preceding assistant message
          // when the user naturally replies in the main Composer instead of clicking the card.
          const lastIdx = currentChannelMessages.length - 1;
          const prevMsg = currentChannelMessages[lastIdx];
          if (prevMsg?.role === 'assistant') {
            const pendingAsk = [...(prevMsg.steps ?? [])]
              .reverse()
              .find((s): s is Extract<StudioAgentStep, { kind: 'ask' }> => s.kind === 'ask' && !s.answered && !s.skipped);
            if (pendingAsk) {
              pendingAsk.answered = text;
              pendingAsk.skipped = false;
              pendingAsk.finishedAt = Date.now();
              let priorUserPrompt: string | undefined;
              for (let i = lastIdx - 1; i >= 0; i -= 1) {
                if (currentChannelMessages[i].role === 'user' && currentChannelMessages[i].text.trim()) {
                  priorUserPrompt = currentChannelMessages[i].text.trim();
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
          invalidateStudioAgentSession(project.id, channelSessionId || 'default');
          const msgsForTrunc = getChannelMessages(project, channel);
          const truncIdx = msgsForTrunc.findIndex((m) => m.id === params.truncateFromMessageId);
          if (truncIdx >= 0) {
            const removed = msgsForTrunc.slice(truncIdx);
            this.replaceChannelMessages(project, channel, msgsForTrunc.slice(0, truncIdx));
            const undoMap = this.turnUndoSnapshots.get(turnUndoBucketKey(project.id, channelSessionId));
            if (undoMap) {
              for (const rmMsg of removed) undoMap.delete(rmMsg.id);
            }
          }
        }

        // Apply only once the turn is accepted, after capturing the undo checkpoint.
        // A follow-up may clarify the brief before write_outline is ever called.
        if (params.playbookId !== undefined && project.outline) {
          const outline = project.outline;
          if (selection) {
            if (getDeckPlaybook(outline.playbookId).id !== selection.playbookId) {
              outline.deliveryMode = selection.deliveryMode;
            }
            outline.playbookId = selection.playbookId;
            outline.playbookPinned = true;
          } else {
            delete outline.playbookPinned;
            if (!outline.slides.length) {
              delete outline.playbookId;
              delete outline.deliveryMode;
            }
          }
          invalidateStudioAgentSession(project.id);
        }
        const msgExtra: Partial<Pick<StudioChatMessage, 'refTarget' | 'attachments'>> = {};
        if (params.refTarget) msgExtra.refTarget = params.refTarget;
        if (displayAttachments.length > 0) msgExtra.attachments = displayAttachments;
        this.appendMessageToChannel(
          project,
          channel,
          newMsg('user', text, Object.keys(msgExtra).length > 0 ? msgExtra : undefined),
        );
        await saveStudioProject(project);

        const inbox = createStudioInterjectionInbox();
        this.activeInterjectionInbox = inbox;
        await this.emitChanged();
        if (project.wikiId) await this.wiki?.ensureBundle(project.wikiId);

        let reply: StudioChatMessage | null = null;
        try {
          const visibleLibraryRecords = await this.resolveVisibleLibraryRecords(project);
          reply = await this.agentRunner({
            host: this.createAgentHost(project, visibleLibraryRecords),
            mode: 'chat',
            userPrompt: agentUserPrompt,
            refTarget: params.refTarget,
            activeSlideIndex: params.activeSlideIndex,
            preferredStyleId: params.preferredStyleId,
            editScope: params.editScope,
            activeStep: effectiveActiveStep,
            chatChannel: channel,
            chatSessionId: channelSessionId,
            chatMessages: getChannelMessages(project, channel),
            askContext: resolvedAskContext,
            ...(combinedRefs.length > 0 ? { assetRefs: combinedRefs } : {}),
            ...(visibleLibraryRecords.length > 0 ? { visibleLibraryRecords } : {}),
            ...(turnUserImages.length > 0 ? { userImages: turnUserImages } : {}),
            ...(params.webSearch ? { webSearch: true } : {}),
            signal,
            onTurnUpdate: (turn) => {
              if (turn) this.setActiveTurn(project.id, turn, channel);
            },
            interjections: inbox,
          });
          inbox.close();
          if (this.activeInterjectionInbox === inbox) {
            this.activeInterjectionInbox = null;
          }

          if (signal.reason === suspendSlideJob) return;
          const resolvedStatus: StudioRunStatus = signal.aborted ? 'stopped' : (reply.runStatus ?? 'done');
          reply.startedAt = reply.startedAt ?? turnStartedAt;
          reply.finishedAt = reply.finishedAt ?? Date.now();
          reply.runStatus = resolvedStatus;
          reply.trigger = 'chat';
          reply.streaming = false;

          if (signal.aborted) {
            this.notify('info', tr('已停止当前任务'));
          }

          if (project.slides.some((s) => s.status === 'generating')) {
            await this.settleInterruptedGeneration(
              project,
              previous,
              project.outline?.slides.length || project.slides.length,
              signal.aborted,
              channel,
            );
            const updatedChannelMsgs = getChannelMessages(project, channel);
            const settledMsg = updatedChannelMsgs[updatedChannelMsgs.length - 1];
            if (settledMsg && settledMsg.role === 'assistant') {
              const partialText = (reply.text || '').trim();
              if (partialText && !settledMsg.text.includes(partialText)) {
                settledMsg.text = `${partialText}\n\n${settledMsg.text}`;
              }
              settledMsg.trigger = 'chat';
              this.applyTurnRuntimeMeta(settledMsg, reply, resolvedStatus, turnStartedAt, reply.errorText);
            }
            await saveStudioProject(project);
            if (settledMsg && settledMsg.role === 'assistant') {
              this.recordTurnUndoCheckpoint(project, settledMsg.id, preTurnSnapshot, {
                interrupted: true,
                sessionId: channelSessionId,
              });
            }
            return;
          }

          this.appendMessageToChannel(project, channel, reply);
          await saveStudioProject(project);
          this.recordTurnUndoCheckpoint(project, reply.id, preTurnSnapshot, {
            interrupted: resolvedStatus === 'error' || resolvedStatus === 'stopped',
            sessionId: channelSessionId,
          });
          if (!signal.aborted && reply.kind === 'deck-ready') {
            this.notify(
              'success',
              reply.delivery?.scope === 'incremental' && reply.delivery.slideNumbers?.length
                ? tr('已完成 {0} 页幻灯片生成', reply.delivery.slideNumbers.length)
                : tr('幻灯片生成完成'),
            );
          }
        } finally {
          inbox.close();
          if (this.activeInterjectionInbox === inbox) {
            this.activeInterjectionInbox = null;
          }
          if (
            signal.reason !== suspendSlideJob &&
            (project.phase === 'generating' || project.slides.some((s) => s.status === 'generating'))
          ) {
            await this.settleInterruptedGeneration(
              project,
              previous,
              project.outline?.slides.length || project.slides.length,
              signal.aborted,
              channel,
            );
            const snap = reply ?? this.activeTurn ?? this.lastTurnSnapshot;
            const updatedChannelMsgs = getChannelMessages(project, channel);
            const settledMsg = updatedChannelMsgs[updatedChannelMsgs.length - 1];
            if (settledMsg && settledMsg.role === 'assistant') {
              settledMsg.trigger = 'chat';
              if (snap) {
                const partialText = (snap.text || '').trim();
                if (partialText && !settledMsg.text.includes(partialText)) {
                  settledMsg.text = `${partialText}\n\n${settledMsg.text}`;
                }
                this.applyTurnRuntimeMeta(
                  settledMsg,
                  snap,
                  signal.aborted ? 'stopped' : (reply?.runStatus ?? 'error'),
                  turnStartedAt,
                  reply?.errorText,
                );
              }
            }
            await saveStudioProject(project);
            if (settledMsg && settledMsg.role === 'assistant') {
              this.recordTurnUndoCheckpoint(project, settledMsg.id, preTurnSnapshot, {
                interrupted: true,
                sessionId: channelSessionId,
              });
            }
          }
        }
      },
      { agentTurn: true, trigger: 'chat', chatChannel: channel },
    );
  }

  async saveOutline(outline: StudioOutline, expectedProjectId?: string): Promise<void> {
    if (this.refuseWhileRunning()) return;
    if (expectedProjectId !== undefined) {
      if (!this.project || this.project.id !== expectedProjectId) return;
    } else if (!this.project) {
      await this.createProject(outline.projectName.trim() || tr('新建演示方案'), outline.styleId);
    }
    if (!this.project) return;
    const project = this.project;
    const previous = project.outline?.slides ?? [];
    const prevById = new Map(previous.map((s) => [s.id, s] as const));
    const validScreenshotAssets = new Set(
      (project.uploadedImages ?? []).filter((u) => !u.isLogo).map((u) => u.assetRelPath),
    );
    const sanitizedSlides = outline.slides.map((s) => {
      if (!s.screenshot) return s;
      const asset = s.screenshot.asset;
      const prevSlide = prevById.get(s.id);
      const briefMovedOffAsset =
        prevSlide !== undefined &&
        prevSlide.visualBrief !== s.visualBrief &&
        !s.visualBrief.includes(asset);
      if (!validScreenshotAssets.has(asset) || briefMovedOffAsset) {
        const { screenshot: _dropped, ...rest } = s;
        return rest;
      }
      return s;
    });
    project.outline = { ...outline, slides: sanitizedSlides };
    project.slideJob = undefined;
    if (outline.projectName.trim()) {
      project.title = outline.projectName.trim();
    }
    if (project.phase === 'intake' && outline.slides.length > 0) {
      project.phase = 'outline';
    }
    // Only move existing pages whose relative outline order changed. Keep pending
    // specs out of the canvas and leave generated pages without a spec in place.
    const rank = new Map(outline.slides.map((s, i) => [s.id, i]));
    const shared = previous.filter((s) => rank.has(s.id));
    const reordered = shared.some((s, i) => i > 0 && rank.get(s.id)! < rank.get(shared[i - 1].id)!);
    if (reordered && project.slides.length > 1) {
      const sorted = project.slides.filter((s) => rank.has(s.id)).sort((a, b) => rank.get(a.id)! - rank.get(b.id)!);
      let cursor = 0;
      const next = project.slides.map((s) => rank.has(s.id) ? sorted[cursor++] : s);
      if (next.some((s, i) => project.slides[i] !== s)) {
        project.slides = next;
        await writeDeckHtmlFromProject(project);
        this.emit('rail-reconciled', { studioId: project.id });
        await this.emitChanged();
        return;
      }
    }
    await saveStudioProject(project);
    await this.emitChanged();
  }

  async exportOutlineMd(outPath: string): Promise<void> {
    if (!this.project?.outline) throw new Error(tr('当前还没有可导出的大纲'));
    await writeFile(outPath, formatOutlineMarkdown(this.project.outline), 'utf8');
    this.notify('success', tr('大纲已导出至 {0}', path.basename(outPath)));
  }

  // ── Stage 2: Full Deck Generation + Co-Generated Cards + Auto DOM Check ─────

  async generateDeck(recoverSlideJob = false, opts?: { onlyPending?: boolean }): Promise<void> {
    const project = this.project;
    if (!project?.outline || project.outline.slides.length === 0) {
      this.notify('warning', tr('请先生成或填写方案大纲'));
      return;
    }

    const outlineForScope = project.outline;
    const existingById = new Map(project.slides.map((s) => [s.id, s]));
    const completedExistingCount = project.slides.filter((s) => s.status === 'done').length;
    let incrementalSlideNumbers: number[] | undefined;

    if (recoverSlideJob && project.slideJob?.incremental) {
      const recoveredNums = outlineForScope.slides
        .map((spec, idx) => (project.slideJob!.targetIds.includes(spec.id) ? idx + 1 : -1))
        .filter((n) => n > 0);
      if (recoveredNums.length > 0) incrementalSlideNumbers = recoveredNums;
    } else if (opts?.onlyPending && project.slides.length > 0) {
      const pendingNums = outlineForScope.slides
        .map((spec, idx) => {
          const existing = existingById.get(spec.id);
          return !existing || existing.status !== 'done' || existing.error || sourceChanged(existing, project.brief) ? idx + 1 : -1;
        })
        .filter((n) => n > 0);
      if (pendingNums.length === 0) {
        this.notify('info', tr('大纲中的所有页面均已生成完成'));
        return;
      }
      if (completedExistingCount > 0 && pendingNums.length < outlineForScope.slides.length) {
        incrementalSlideNumbers = pendingNums;
      }
    }

    await this.exclusive(
      async (signal) => {
        const turnStartedAt = Date.now();
        const outline = project.outline!;
        const total = outline.slides.length;
        const previous = new Map(project.slides.map((s) => [s.id, previousSlide(project, s)] as const));
        const preTurnSnapshot = this.activeTurnPreSnapshot ?? captureTurnPreSnapshot(project);
        project.phase = 'generating';
        let reply: StudioChatMessage | null = null;
        const inbox = createStudioInterjectionInbox();
        this.activeInterjectionInbox = inbox;

        try {
          await ensureDeckScaffold(project.id, outline.styleId);
          if (project.wikiId) await this.wiki?.ensureBundle(project.wikiId);
          const recoveredMode = recoverSlideJob && project.slideJob?.mode ? project.slideJob.mode : 'build-deck';
          const pageLabels = incrementalSlideNumbers
            ? incrementalSlideNumbers.map((n) => `P${String(n).padStart(2, '0')}`).join(tr('、'))
            : '';
          const defaultPrompt = incrementalSlideNumbers
            ? tr('请仅按当前确认的大纲生成 {0}（共 {1} 页）幻灯片与隐身提词卡，保持其余页面不变，并对本次生成的 {2} 页完成 1920×1080 版面质检与自动收口。', pageLabels, incrementalSlideNumbers.length, incrementalSlideNumbers.length)
            : tr('请按当前确认的大纲生成全套幻灯片与隐身提词卡，并完成 1920×1080 版面质检与自动收口。');
          const visibleLibraryRecords = await this.resolveVisibleLibraryRecords(project);
          reply = await this.agentRunner({
            host: this.createAgentHost(project, visibleLibraryRecords),
            mode: recoveredMode,
            recoverSlideJob,
            ...(incrementalSlideNumbers ? { incrementalSlideNumbers } : {}),
            ...(visibleLibraryRecords.length > 0 ? { visibleLibraryRecords } : {}),
            ...(recoverSlideJob && typeof project.slideJob?.activeSlideIndex === 'number'
              ? { activeSlideIndex: project.slideJob.activeSlideIndex }
              : {}),
            chatChannel: 'deck',
            chatSessionId: project.activeSessionId,
            chatMessages: project.messages,
            userPrompt: (recoverSlideJob && project.slideJob?.userPrompt) || defaultPrompt,
            signal,
            onTurnUpdate: (turn) => {
              if (turn) this.setActiveTurn(project.id, turn, 'deck');
            },
            interjections: inbox,
          });
          inbox.close();
          if (this.activeInterjectionInbox === inbox) {
            this.activeInterjectionInbox = null;
          }

          if (signal.reason === suspendSlideJob) return;
          const resolvedStatus: StudioRunStatus = signal.aborted ? 'stopped' : (reply.runStatus ?? 'done');
          reply.startedAt = reply.startedAt ?? turnStartedAt;
          reply.finishedAt = reply.finishedAt ?? Date.now();
          reply.runStatus = resolvedStatus;
          reply.trigger = 'generate-deck';
          reply.streaming = false;

          if (signal.aborted) {
            this.notify('info', tr('已停止当前任务'));
          }

          if (project.slides.some((s) => s.status === 'generating')) {
            project.phase = 'generating';
            return;
          }

          project.phase = project.slides.length > 0 ? 'ready' : 'outline';
          this.appendMessageToChannel(project, 'deck', reply);
          await saveStudioProject(project);
          this.recordTurnUndoCheckpoint(project, reply.id, preTurnSnapshot, {
            interrupted: resolvedStatus === 'error' || resolvedStatus === 'stopped',
            sessionId: project.activeSessionId,
          });
          const targetSlidesDone = incrementalSlideNumbers
            ? incrementalSlideNumbers.every(n => project.slides.some(s => s.id === outline.slides[n - 1].id && s.status === 'done' && !s.error))
            : project.slides.length > 0 && project.slides.every(s => s.status === 'done' && !s.error);
          if (!signal.aborted && targetSlidesDone) {
            this.notify(
              'success',
              incrementalSlideNumbers
                ? tr('本轮已生成 {0} 页幻灯片', incrementalSlideNumbers.length)
                : tr('幻灯片生成完成'),
            );
          }
        } finally {
          inbox.close();
          if (this.activeInterjectionInbox === inbox) {
            this.activeInterjectionInbox = null;
          }
          if (signal.reason !== suspendSlideJob && (project.phase === 'generating' || project.slides.some((s) => s.status === 'generating'))) {
            await this.settleInterruptedGeneration(project, previous, total, signal.aborted);
            const snap = reply ?? this.activeTurn ?? this.lastTurnSnapshot;
            const settledMsg = project.messages[project.messages.length - 1];
            if (settledMsg && settledMsg.role === 'assistant') {
              settledMsg.trigger = 'generate-deck';
              if (snap) {
                const partialText = (snap.text || '').trim();
                if (partialText && !settledMsg.text.includes(partialText)) {
                  settledMsg.text = `${partialText}\n\n${settledMsg.text}`;
                }
                this.applyTurnRuntimeMeta(
                  settledMsg,
                  snap,
                  signal.aborted ? 'stopped' : (reply?.runStatus ?? 'error'),
                  turnStartedAt,
                  reply?.errorText,
                );
              }
            }
            await saveStudioProject(project);
            if (settledMsg && settledMsg.role === 'assistant') {
              this.recordTurnUndoCheckpoint(project, settledMsg.id, preTurnSnapshot, {
                interrupted: true,
                sessionId: project.activeSessionId,
              });
            }
          }
        }
      },
      { agentTurn: true, trigger: 'generate-deck', chatChannel: 'deck', chatSessionId: project.activeSessionId },
    );
  }

  // ── Direct Canvas & Tweaks Operations ───────────────────────────────────────

  async updateSectionHtml(
    slideIndex: number,
    sectionHtml: string,
    reason = tr('画布内联改字'),
    expectedProjectId?: string,
  ): Promise<void> {
    const project = this.project;
    if (!project || !project.slides[slideIndex]) return;
    if (expectedProjectId !== undefined && project.id !== expectedProjectId) return;
    if (this.refuseWhileRunning(true)) return;
    const slide = project.slides[slideIndex];
    if (slide.showcase && !slide.composition) {
      await commitShowcaseChange(project, slideIndex, { inlineSlideId: slide.id }, (draft, current) => {
        if (this.project !== project || this.running) throw stale();
        const merged = mergeShowcaseShellEdit(current.sectionHtml, sectionHtml);
        this.pushRevision(draft, current, reason, { keepRedo: true });
        const outlineSlide = draft.outline!.slides.find(o => o.id === current.id);
        const previous = captionSlots(current.sectionHtml);
        const next = captionSlots(merged);
        for (const field of ['title', 'conclusion'] as const) {
          const text = next[field]?.value.trim();
          if (!text || text === previous[field]?.value.trim()) continue;
          current[field] = text;
          if (outlineSlide) outlineSlide[field] = text;
        }
        if (outlineSlide) current.outlineSpecHash = slideOutlineSpecHash(draft.outline!.styleId, outlineSlide, draft.outline!.playbookId);
        updateSlideHtmlAndCheckStale(current, merged);
      });
      this.redoStacks.delete(slide.id);
      await this.emitChanged();
      return;
    }
    if (slide.composition) {
      await commitChartChange(project, slideIndex, { inlineSlideId: slide.id }, (draft, current) => {
        if (this.project !== project || this.running) throw stale();
        const sections = compareChartBodies(current.sectionHtml, sectionHtml);
        this.pushRevision(draft, current, reason, { keepRedo: true });
        const outlineSlide = draft.outline!.slides.find(o => o.id === current.id);
        const previous = captionSlots(sections.previous);
        const next = captionSlots(sections.next);
        for (const field of ['title', 'conclusion'] as const) {
          const text = next[field]?.value.trim();
          if (!text || text === previous[field]?.value.trim()) continue;
          current[field] = text;
          if (outlineSlide) outlineSlide[field] = text;
        }
        if (outlineSlide) current.outlineSpecHash = slideOutlineSpecHash(draft.outline!.styleId, outlineSlide, draft.outline!.playbookId);
        updateSlideHtmlAndCheckStale(current, sectionHtml);
      });
      this.redoStacks.delete(slide.id);
      // The guest already owns this DOM. Replacing it here would cancel the next edit.
      await this.emitChanged();
      return;
    }
    this.pushRevision(project, slide, reason);
    updateSlideHtmlAndCheckStale(slide, sectionHtml, false);
    if (project.kind === 'template' && project.templateDraft?.publishedAt) {
      project.templateDraft.dirtySincePublish = true;
    }
    await writeDeckHtmlFromProject(project);
    // Notice: do NOT increment iframe reload URL if user edited inline in DOM, wait — writeDeckHtmlFromProject bumps deckVersion.
    // StudioPage ignores deckVersion reload when the active edit originated from inside the iframe!
    await this.emitChanged();
  }

  async updateSlideCards(
    slideIndex: number,
    cards: SlideCards,
    expectedProjectId?: string,
  ): Promise<boolean> {
    const project = this.project;
    if (!project || !project.slides[slideIndex]) return false;
    if (expectedProjectId !== undefined && project.id !== expectedProjectId) return false;
    if (this.refuseWhileRunning()) return false;
    const slide = project.slides[slideIndex];
    const normalizedScript = normalizeScriptText(cards.verbatim.script);
    const prevVerbatim = slide.cards?.verbatim;
    const scriptUnchanged = Boolean(
      prevVerbatim && normalizeScriptText(prevVerbatim.script) === normalizedScript,
    );
    const mergedCards: SlideCards = {
      ...cards,
      verbatim: scriptUnchanged
        ? { ...prevVerbatim, script: normalizedScript }
        : { script: normalizedScript },
    };
    if (JSON.stringify(slide.cards ?? null) !== JSON.stringify(mergedCards)) {
      this.pushScriptRevision(project, slide, tr('手动编辑讲稿'), 'manual');
    }
    slide.cards = mergedCards;
    slide.cardsEdited = true;
    stampSlideCardsAligned(slide);
    await saveStudioProject(project);
    await this.emitChanged();
    return true;
  }

  async dismissSlideCardsStale(slideIndex: number): Promise<void> {
    const project = this.project;
    if (!project || !project.slides[slideIndex]) return;
    if (this.refuseWhileRunning()) return;
    stampSlideCardsAligned(project.slides[slideIndex]);
    await saveStudioProject(project);
    await this.emitChanged();
  }

  async updateSlideBudget(slideIndex: number, budgetSec: number): Promise<void> {
    const project = this.project;
    if (!project || !project.slides[slideIndex]) return;
    if (this.refuseWhileRunning()) return;
    const safeSec = Math.max(10, Math.min(600, Math.round(budgetSec / 5) * 5));
    const slide = project.slides[slideIndex];
    slide.budgetSec = safeSec;
    const outlineSlide = project.outline?.slides.find((os) => os.id === slide.id);
    if (outlineSlide) {
      outlineSlide.budgetSec = safeSec;
    }
    await saveStudioProject(project);
    await this.emitChanged();
  }

  async rewriteSlideCards(
    slideIndex: number,
    action: StudioScriptRewriteAction,
    customInstruction?: string,
  ): Promise<boolean> {
    const project = this.project;
    if (!project?.outline || !project.slides[slideIndex]) return false;

    const actionLabels: Record<StudioScriptRewriteAction, string> = {
      align: tr('对齐画布重写讲稿'),
      shorten: tr('精简口播讲稿'),
      expand: tr('充实口播论据'),
      punchy: tr('打磨高管结论口吻'),
      transition: tr('重写翻页过渡语'),
      custom: tr('按指令改写讲稿'),
    };

    const done = await this.exclusive(async (signal) => {
      const slide = project.slides[slideIndex];
      const pad = String(slideIndex + 1).padStart(2, '0');
      const prevVisible = [...project.slides.slice(0, slideIndex)].reverse().find((s) => !s.skip);
      const nextVisible = project.slides.slice(slideIndex + 1).find((s) => !s.skip);
      const beforeScript = slide.cards?.verbatim.script ?? '';
      const startedAt = Date.now();
      const turnId = `m-${startedAt.toString(36)}-${randomBytes(3).toString('hex')}`;
      const stepId = `st-${startedAt.toString(36)}-rw`;
      const makeLiveStep = (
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
      const emitLiveRewriteTurn = (step: StudioAgentStep) => {
        const liveTurn: StudioChatMessage = {
          id: turnId,
          role: 'assistant',
          text: '',
          createdAt: new Date(startedAt).toISOString(),
          startedAt,
          streaming: true,
          kind: 'chat',
          trigger: 'system',
          runStatus: 'running',
          steps: [step],
        };
        this.setActiveTurn(project.id, liveTurn, 'script');
      };

      this.setProgress({
        stage: 'scripts',
        label: tr('正在为 P{0} {1}…', pad, actionLabels[action]),
        done: 0,
        total: 1,
      });
      emitLiveRewriteTurn(makeLiveStep('running', tr('正在对照 P{0}《{1}》画布与前后页衔接重写…', pad, slide.title)));

      const plain = extractSlidePlainText(semanticSection(slide));
      const wikiRes =
        project.wikiId && this.wiki
          ? await this.wiki.getCardContext(project.wikiId, `${slide.title} ${plain.text}`)
          : undefined;
      const wikiContext = [wikiRes?.stanceBlock, wikiRes?.recalledBlock].filter(Boolean).join('\n\n') || undefined;

      const nextCards = await this.cardsRewriter({
        outline: project.outline!,
        slideIndex,
        totalSlides: project.slides.length,
        slideTitle: slide.title,
        sectionHtml: semanticSection(slide),
        prevSlideTitle: prevVisible?.title,
        prevSlideScriptTail: scriptTailExcerpt(prevVisible?.cards?.verbatim.script, 2) || undefined,
        nextSlideTitle: nextVisible?.title,
        nextSlideScriptHead: scriptHeadExcerpt(nextVisible?.cards?.verbatim.script, 2) || undefined,
        existingCards: slide.cards,
        budgetSec: slide.budgetSec || 60,
        action,
        customInstruction,
        brief: project.brief,
        wikiContext,
        wikiStanceBlock: wikiRes?.stanceBlock,
        wikiRecalledBlock: wikiRes?.recalledBlock,
        wikiConflictBlock: wikiRes?.conflictBlock,
        cacheKey: `aside-cards:${project.id}`,
        signal,
      });

      if (signal.aborted) return false;
      if (JSON.stringify(slide.cards ?? null) !== JSON.stringify(nextCards)) {
        this.pushScriptRevision(project, slide, `AI ${actionLabels[action]}`, 'ai');
      }
      slide.cards = nextCards;
      slide.cardsEdited = false;
      stampSlideCardsAligned(slide);

      const finishedAt = Date.now();
      const afterScript = nextCards.verbatim.script ?? '';
      const counts = scriptCounts(afterScript);
      const chars = counts.scriptChars;
      const speechRate = Math.max(100, paceSettings().speechRate || 240);
      const estSec = chars > 0 ? Math.round((chars / speechRate) * 60) : 0;
      const diff =
        beforeScript !== afterScript
          ? {
              before: beforeScript.slice(0, 180) || tr('（原为空白）'),
              after: afterScript.slice(0, 180),
            }
          : undefined;
      const doneStep = makeLiveStep('done', tr('{0}（约 {1}s）', scriptSize(counts).label, estSec), diff, finishedAt);
      const settledMsg: StudioChatMessage = {
        id: turnId,
        role: 'assistant',
        text: tr('已完成 P{0}《{1}》{2}（{3}，约 {4} 秒）。', pad, slide.title, actionLabels[action], scriptSize(counts).label, estSec),
        createdAt: new Date(startedAt).toISOString(),
        startedAt,
        finishedAt,
        kind: 'chat',
        trigger: 'system',
        runStatus: 'done',
        steps: [doneStep],
      };
      this.appendMessageToChannel(project, 'script', settledMsg);
      this.lastSettledMessage = settledMsg;
      await saveStudioProject(project);
      this.notify('success', tr('P{0} {1}完成', pad, actionLabels[action]));
      return true;
    }, { chatChannel: 'script', recordChatError: false });

    return Boolean(done);
  }

  async generateDeckScripts(opts?: StudioGenerateScriptsOptions): Promise<
    StudioGenerateScriptsResult & {
      aborted?: boolean;
      failed?: boolean;
      error?: string;
      projectId?: string;
    }
  > {
    const project = this.project;
    if (!project || project.slides.length === 0) {
      return {
        generated: 0,
        skippedEdited: 0,
        failed: true,
        error: tr('当前方案尚未生成幻灯片'),
        ...(project?.id ? { projectId: project.id } : {}),
      };
    }
    if (this.refuseWhileRunning()) {
      return {
        generated: 0,
        skippedEdited: 0,
        failed: true,
        error: tr('当前正在执行生成任务，可先点击停止后再试'),
        projectId: project.id,
      };
    }

    let aborted = false;
    let failed = false;
    let errorText: string | undefined;

    const res = await this.exclusive(async (signal) => {
      try {
        const result = await this.runDeckScriptsGeneration(project, opts ?? {}, signal, { emitScriptChatTurn: true });
        if (signal.aborted) {
          aborted = true;
          return { ...result, aborted: true, projectId: project.id };
        }
        if (result.generated > 0) {
          this.notify(
            'success',
            tr('已连贯生成 {0} 页口播稿{1}', result.generated,
              result.skippedEdited > 0 ? tr('（保留 {0} 页手改稿）', result.skippedEdited) : ''),
          );
        } else if (result.skippedEdited > 0) {
          this.notify('info', tr('全部 {0} 页均为手改讲稿，未覆盖', result.skippedEdited));
        } else {
          this.notify('info', tr('当前全部可见页的口播稿均已就绪且与画布一致'));
        }
        return { ...result, projectId: project.id };
      } catch (err) {
        if (signal.aborted || isAbortError(err)) {
          aborted = true;
        } else {
          failed = true;
          errorText = errorMessage(err);
        }
        throw err;
      }
    }, { chatChannel: 'script', recordChatError: false });

    if (res) {
      return res;
    }
    return {
      generated: 0,
      skippedEdited: 0,
      projectId: project.id,
      ...(aborted ? { aborted: true } : { failed: true, error: errorText || tr('生成口播稿失败') }),
    };
  }

  private async runDeckScriptsGeneration(
    project: StudioProject,
    opts: StudioGenerateScriptsOptions,
    signal: AbortSignal,
    runOpts?: { emitScriptChatTurn?: boolean },
  ): Promise<StudioGenerateScriptsResult> {
    if (project.slides.length === 0) {
      return { generated: 0, skippedEdited: 0 };
    }

    const outline: StudioOutline =
      project.outline ??
      {
        projectName: project.title || tr('未命名演示方案'),
        brandName: '',
        audience: tr('业务与评审团队'),
        positioning: '',
        coreBase: '',
        boundaries: [],
        styleId: 'cobalt-white',
        talkSec: 900,
        qaSec: 600,
        slides: project.slides.map((s) => ({
          id: s.id,
          chapter: s.chapter,
          title: s.title,
          layoutId: s.layoutId,
          conclusion: s.conclusion,
          pointsMarkdown: '',
          visualBrief: '',
          speakerIntent: '',
          budgetSec: s.budgetSec || 60,
        })),
      };

    const preserveEdited = opts.preserveEdited !== false;
    const mode = opts.mode ?? 'all';
    const explicitSet =
      Array.isArray(opts.slideNumbers) && opts.slideNumbers.length > 0
        ? new Set(
            opts.slideNumbers
              .map((n) => Math.round(Number(n)) - 1)
              .filter((idx) => idx >= 0 && idx < project.slides.length),
          )
        : null;

    let skippedEdited = 0;
    const targetIndices: number[] = [];
    project.slides.forEach((s, idx) => {
      if (s.skip) return;
      if (explicitSet && !explicitSet.has(idx)) return;
      const hasScript = Boolean(s.cards?.verbatim.script?.trim());
      if (!explicitSet && mode === 'missing' && hasScript && !s.cardsStale) return;
      if (preserveEdited && s.cardsEdited && hasScript) {
        skippedEdited += 1;
        return;
      }
      targetIndices.push(idx);
    });

    const visibleSlidesList = project.slides.filter((s) => !s.skip);
    const isStructuralLight = (s: StudioSlide, visiblePos: number): boolean => {
      const lid = (s.layoutId || '').trim().toLowerCase();
      return (
        lid === 'cover' ||
        lid === 'toc' ||
        lid === 'chapter' ||
        lid === 'closing' ||
        visiblePos === 0 ||
        (visibleSlidesList.length > 1 && visiblePos === visibleSlidesList.length - 1)
      );
    };

    const hasExplicitTalkSec = typeof opts.talkSec === 'number' && Number.isFinite(opts.talkSec) && opts.talkSec > 0;
    const targetTalkSec = hasExplicitTalkSec
      ? Math.max(60, Math.round(opts.talkSec!))
      : Math.max(60, Math.round(outline.talkSec || 900));
    const talkSecChanged = hasExplicitTalkSec && targetTalkSec !== outline.talkSec;

    if (targetIndices.length === 0) {
      if (talkSecChanged) {
        outline.talkSec = targetTalkSec;
        if (project.outline) project.outline.talkSec = targetTalkSec;
        await saveStudioProject(project);
        await this.emitChanged();
      }
      return { generated: 0, skippedEdited };
    }

    const needsBudgetInit = visibleSlidesList.some((s) => !(s.budgetSec > 0));
    const totalCurrentBudget = visibleSlidesList.reduce((sum, s) => sum + Math.max(0, s.budgetSec || 0), 0);
    const allUniformDefault60 = visibleSlidesList.length >= 3 && visibleSlidesList.every((s) => (s.budgetSec || 60) === 60);
    const flatBudgetMismatch =
      mode !== 'missing' &&
      !opts.slideNumbers?.length &&
      allUniformDefault60 &&
      Math.abs(totalCurrentBudget - targetTalkSec) > Math.max(90, targetTalkSec * 0.35);

    if (talkSecChanged || needsBudgetInit || flatBudgetMismatch) {
      const qaSec = outline.qaSec ?? 600;
      outline.talkSec = targetTalkSec;
      if (project.outline) project.outline.talkSec = targetTalkSec;
      let visPos = 0;
      const syntheticSlides: DeckSlide[] = project.slides.map((s, idx) => {
        const plain = extractSlidePlainText(semanticSection(s));
        const curPos = s.skip ? -1 : visPos++;
        return {
          index: idx + 1,
          hidden: Boolean(s.skip),
          title: s.title || plain.title,
          text: plain.text,
          notes: s.conclusion || '',
          light: !s.skip && isStructuralLight(s, curPos),
          status: s.cards ? 'done' : 'pending',
          cards: s.cards,
        };
      });
      const timing = makeTiming(syntheticSlides, targetTalkSec, qaSec, undefined, false);
      project.slides.forEach((s, idx) => {
        const plan = timing.slides[idx + 1];
        if (!s.skip && plan) {
          s.budgetSec = plan.budgetSec;
          const outlineSlide = outline.slides.find((os) => os.id === s.id);
          if (outlineSlide) outlineSlide.budgetSec = plan.budgetSec;
        }
      });
    }

    const total = targetIndices.length;
    const emitScriptChatTurn = Boolean(runOpts?.emitScriptChatTurn);
    const turnStartedAt = Date.now();
    const turnId = `m-${turnStartedAt.toString(36)}-${randomBytes(3).toString('hex')}`;
    const genStepId = `st-${turnStartedAt.toString(36)}-gen`;
    const polishStepId = `st-${turnStartedAt.toString(36)}-pol`;
    const pad2 = (n: number) => String(n).padStart(2, '0');
    const singleSlideIdx = total === 1 ? targetIndices[0] : undefined;
    const completedSlideMap = new Map<number, { slideIndex: number; label: string }>();
    const todos: StudioAgentTodo[] =
      total >= 2
        ? [
            { id: 'gen', content: tr('通读全篇并生成 {0} 页连贯口播稿', total), status: 'in_progress' },
            { id: 'polish', content: tr('口播去 AI 腔体检与定向精修'), status: 'pending' },
          ]
        : [];
    const genStep: Extract<StudioAgentStep, { kind: 'tool' }> = {
      id: genStepId,
      kind: 'tool',
      toolName: 'generate_deck_scripts',
      title:
        singleSlideIdx !== undefined
          ? tr('生成 P{0} 口播稿', pad2(singleSlideIdx + 1))
          : tr('生成全篇连贯口播稿（0 / {0}）', total),
      detail: tr('正在通读全篇画布并生成 {0} 页连贯口播稿…', total),
      status: 'running',
      ...(singleSlideIdx !== undefined ? { slideIndex: singleSlideIdx } : {}),
      progressDone: 0,
      progressTotal: total,
      completedSlides: [],
      startedAt: turnStartedAt,
    };
    const polishBox: { step: Extract<StudioAgentStep, { kind: 'tool' }> | null } = { step: null };
    let totalUsage: StudioTokenUsage | undefined;

    const pushLiveScriptTurn = () => {
      if (!emitScriptChatTurn) return;
      const steps: StudioAgentStep[] = [
        { ...genStep, completedSlides: [...completedSlideMap.values()].sort((a, b) => a.slideIndex - b.slideIndex) },
        ...(polishBox.step ? [{ ...polishBox.step }] : []),
      ];
      const liveTurn: StudioChatMessage = {
        id: turnId,
        role: 'assistant',
        text: '',
        createdAt: new Date(turnStartedAt).toISOString(),
        startedAt: turnStartedAt,
        streaming: true,
        kind: 'chat',
        trigger: 'system',
        runStatus: 'running',
        steps,
        ...(todos.length > 0 ? { todos: todos.map((t) => ({ ...t })) } : {}),
        ...(totalUsage ? { usage: { ...totalUsage } } : {}),
      };
      this.setActiveTurn(project.id, liveTurn, 'script');
    };

    this.setProgress({
      stage: 'scripts',
      label: tr('正在通读全篇并生成 {0} 页连贯口播稿…', total),
      done: 0,
      total,
    });
    pushLiveScriptTurn();

    const queryText = targetIndices
      .map((idx) => `${project.slides[idx].title} ${project.slides[idx].conclusion}`)
      .join(' ');
    const wikiRes =
      project.wikiId && this.wiki ? await this.wiki.getCardContext(project.wikiId, queryText) : undefined;

    const persistedIndices = new Set<number>();
    const persistWindow = async (batchCards: Map<number, SlideCards>, isPolish = false) => {
      let wroteAny = false;
      const touchedIndices: number[] = [];
      for (const idx of targetIndices) {
        if (!isPolish && persistedIndices.has(idx)) continue;
        const nextCards = batchCards.get(idx);
        if (!nextCards) continue;
        const slide = project.slides[idx];
        if (isPolish && slide.cards?.verbatim.script === nextCards.verbatim.script) continue;
        if (!isPolish && slide.cards) {
          this.pushScriptRevision(project, slide, tr('全篇连贯生成口播稿'), 'ai');
        }
        slide.cards = nextCards;
        slide.cardsEdited = false;
        stampSlideCardsAligned(slide);
        persistedIndices.add(idx);
        touchedIndices.push(idx);
        wroteAny = true;
      }
      if (emitScriptChatTurn && touchedIndices.length > 0) {
        if (isPolish) {
          if (!polishBox.step) {
            polishBox.step = {
              id: polishStepId,
              kind: 'tool',
              toolName: 'polish_deck_scripts',
              title: tr('口播去 AI 腔质检与精修'),
              status: 'done',
              startedAt: Date.now(),
              finishedAt: Date.now(),
            };
          } else {
            polishBox.step.status = 'done';
            polishBox.step.finishedAt = Date.now();
          }
          polishBox.step.detail = tr('已定向精修 {0} 页口播稿', touchedIndices.length);
          polishBox.step.items = touchedIndices.map((idx) => `P${pad2(idx + 1)} · ${project.slides[idx]?.title || ''}`);
        } else {
          for (const idx of touchedIndices) {
            const s = project.slides[idx];
            completedSlideMap.set(idx, {
              slideIndex: idx,
              label: `P${pad2(idx + 1)} · ${s?.title || tr('第 {0} 页', idx + 1)}`,
            });
          }
          genStep.progressDone = completedSlideMap.size;
          if (singleSlideIdx === undefined) {
            genStep.title = tr('生成全篇连贯口播稿（{0} / {1}）', completedSlideMap.size, total);
          }
        }
        pushLiveScriptTurn();
      }
      if (wroteAny) {
        await saveStudioProject(project);
        await this.emitChanged();
      }
    };

    const genRes = await this.deckScriptsGenerator({
      outline,
      slides: project.slides.map(s =>
        s.composition
          ? { ...s, composition: undefined, showcase: undefined, sectionHtml: semanticSection(s) }
          : s.showcase
            ? { ...s, showcase: undefined }
            : s,
      ),
      targetIndices,
      brief: project.brief,
      customInstruction: opts.customInstruction,
      narrativeArc: opts.narrativeArc,
      batchBudgetMs: opts.batchBudgetMs,
      wikiStanceBlock: wikiRes?.stanceBlock,
      wikiRecalledBlock: wikiRes?.recalledBlock,
      wikiConflictBlock: wikiRes?.conflictBlock,
      cacheKey: `aside-deck-scripts:${project.id}`,
      onWindowComplete: async ({ cardsByIndex: winCards, isPolish }) => {
        await persistWindow(winCards, Boolean(isPolish));
      },
      onUsage: (u) => {
        if (!totalUsage) {
          totalUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
        }
        totalUsage.inputTokens += u.inputTokens || 0;
        totalUsage.outputTokens += u.outputTokens || 0;
        totalUsage.totalTokens += u.totalTokens || (u.inputTokens || 0) + (u.outputTokens || 0);
        if (typeof u.cachedInputTokens === 'number') {
          totalUsage.cachedInputTokens = (totalUsage.cachedInputTokens ?? 0) + u.cachedInputTokens;
        }
      },
      onProgress: (done, count, label) => {
        this.setProgress({ stage: 'scripts', label, done, total: count });
        if (emitScriptChatTurn) {
          const isPolishLabel = /精修|审校|polish|refine|review/i.test(label);
          if (isPolishLabel) {
            if (genStep.status === 'running') {
              genStep.status = 'done';
              genStep.progressDone = Math.max(completedSlideMap.size, done);
              genStep.finishedAt = Date.now();
            }
            if (todos.length >= 2) {
              todos[0].status = 'completed';
              todos[1].status = 'in_progress';
            }
            if (!polishBox.step) {
              polishBox.step = {
                id: polishStepId,
                kind: 'tool',
                toolName: 'polish_deck_scripts',
                title: tr('口播去 AI 腔质检与精修'),
                detail: label,
                status: 'running',
                startedAt: Date.now(),
              };
            } else {
              polishBox.step.detail = label;
            }
          } else {
            genStep.progressDone = Math.max(completedSlideMap.size, done);
            genStep.progressTotal = count;
            genStep.detail = label;
            if (singleSlideIdx === undefined) {
              genStep.title = tr('生成全篇连贯口播稿（{0} / {1}）', genStep.progressDone, count);
            }
          }
          pushLiveScriptTurn();
        }
      },
      signal,
    });

    await persistWindow(genRes.cardsByIndex);

    const completedSlideNumbers = [...persistedIndices].sort((a, b) => a - b).map((idx) => idx + 1);
    const remainingSlideNumbers = (genRes.remainingIndices ?? [])
      .filter((idx) => !persistedIndices.has(idx))
      .sort((a, b) => a - b)
      .map((idx) => idx + 1);
    const narrativeArc = genRes.narrativeArc?.trim() || opts.narrativeArc?.trim() || '';

    if (emitScriptChatTurn && !signal.aborted && persistedIndices.size > 0) {
      const finishedAt = Date.now();
      genStep.status = 'done';
      genStep.progressDone = persistedIndices.size;
      genStep.finishedAt = genStep.finishedAt ?? finishedAt;
      genStep.detail = tr('已完成 {0} / {1} 页口播稿', persistedIndices.size, total);
      if (singleSlideIdx === undefined) {
        genStep.title = tr('生成全篇连贯口播稿（{0} / {1}）', persistedIndices.size, total);
      }
      if (polishBox.step) {
        polishBox.step.status = 'done';
        polishBox.step.finishedAt = polishBox.step.finishedAt ?? finishedAt;
      } else if (total >= 3 && remainingSlideNumbers.length === 0) {
        polishBox.step = {
          id: polishStepId,
          kind: 'tool',
          toolName: 'polish_deck_scripts',
          title: tr('口播去 AI 腔质检'),
          detail: tr('本地去 AI 腔体检通过，无需额外精修'),
          status: 'done',
          startedAt: finishedAt,
          finishedAt,
        };
      }
      for (const td of todos) td.status = 'completed';

      const speechRate = Math.max(100, paceSettings().speechRate || 240);
      const totals = scriptCounts([...persistedIndices].map(idx => project.slides[idx]?.cards?.verbatim.script ?? '').join('\n'));
      const totalChars = totals.scriptChars;
      const estSec = totalChars > 0 ? Math.round((totalChars / speechRate) * 60) : 0;
      const estLabel =
        estSec >= 60
          ? tr('{0} 分 {1} 秒', Math.floor(estSec / 60), estSec % 60)
          : tr('{0} 秒', estSec);

      const summaryLines = [
        singleSlideIdx !== undefined
          ? tr('已生成 P{0}《{1}》口播稿（{2}，约 {3}）。', pad2(singleSlideIdx + 1), project.slides[singleSlideIdx]?.title || '', scriptSize(totals).label, estLabel)
          : tr('已连贯生成 {0} 页口播稿（共 {1}，约 {2}{3}）。', persistedIndices.size, scriptSize(totals).label, estLabel, skippedEdited > 0 ? tr('，保留 {0} 页手改稿', skippedEdited) : ''),
        ...(narrativeArc ? [tr('**全篇主线**：{0}', narrativeArc)] : []),
        tr('你可以在左侧直接逐页微调，也可以告诉我需要调整哪一页的语气、时长或具体说法。'),
      ];
      const settledSteps: StudioAgentStep[] = [
        { ...genStep, completedSlides: [...completedSlideMap.values()].sort((a, b) => a.slideIndex - b.slideIndex) },
        ...(polishBox.step ? [{ ...polishBox.step }] : []),
      ];
      const settledMsg: StudioChatMessage = {
        id: turnId,
        role: 'assistant',
        text: summaryLines.join('\n\n'),
        createdAt: new Date(turnStartedAt).toISOString(),
        startedAt: turnStartedAt,
        finishedAt,
        kind: 'chat',
        trigger: 'system',
        runStatus: 'done',
        steps: settledSteps,
        ...(todos.length > 0 ? { todos: todos.map((t) => ({ ...t })) } : {}),
        ...(totalUsage ? { usage: { ...totalUsage } } : {}),
      };
      this.appendMessageToChannel(project, 'script', settledMsg);
      this.lastSettledMessage = settledMsg;
      await saveStudioProject(project);
    } else if (persistedIndices.size === 0) {
      await saveStudioProject(project);
      await this.emitChanged();
    }

    return {
      generated: persistedIndices.size,
      skippedEdited,
      ...(narrativeArc ? { narrativeArc } : {}),
      ...(completedSlideNumbers.length > 0 ? { completedSlideNumbers } : {}),
      ...(remainingSlideNumbers.length > 0 ? { remainingSlideNumbers, partial: true } : {}),
    };
  }

  async rebalanceTalkTiming(talkSec: number, rewriteStaleScripts = false): Promise<void> {
    const project = this.project;
    if (!project?.outline || project.slides.length === 0) return;
    if (this.refuseWhileRunning()) return;

    const safeTalk = Math.max(60, Math.round(talkSec));
    const qaSec = project.outline.qaSec ?? 600;
    project.outline.talkSec = safeTalk;

    const visibleCount = project.slides.filter((s) => !s.skip).length;
    let visPos = 0;
    const syntheticSlides: DeckSlide[] = project.slides.map((s, idx) => {
      const plain = extractSlidePlainText(semanticSection(s));
      const curPos = s.skip ? -1 : visPos++;
      const lid = (s.layoutId || '').trim().toLowerCase();
      const light =
        !s.skip &&
        (lid === 'cover' ||
          lid === 'toc' ||
          lid === 'chapter' ||
          lid === 'closing' ||
          curPos === 0 ||
          (visibleCount > 1 && curPos === visibleCount - 1));
      return {
        index: idx + 1,
        hidden: Boolean(s.skip),
        title: s.title || plain.title,
        text: plain.text,
        notes: s.conclusion || '',
        light,
        status: s.cards ? 'done' : 'pending',
        cards: s.cards,
      };
    });
    const timing = makeTiming(syntheticSlides, safeTalk, qaSec, undefined, false);
    project.slides.forEach((s, idx) => {
      const plan = timing.slides[idx + 1];
      if (!s.skip && plan) {
        s.budgetSec = plan.budgetSec;
        const outlineSlide = project.outline!.slides.find((os) => os.id === s.id);
        if (outlineSlide) {
          outlineSlide.budgetSec = plan.budgetSec;
        }
      }
    });

    if (!rewriteStaleScripts) {
      await saveStudioProject(project);
      this.notify('success', tr('已按总时长 {0} 分钟重新分配各页讲演预算', Math.round(safeTalk / 60)));
      await this.emitChanged();
      return;
    }

    const { speechRate } = paceSettings();
    const targetIndices: number[] = [];
    project.slides.forEach((s, idx) => {
      if (s.skip || s.cardsEdited) return;
      const budget = s.budgetSec || 60;
      const targetChars = scriptTarget(budget, speechRate);
      const currentChars = s.cards ? scriptLength(s.cards.verbatim.script) : 0;
      const offByRatio = targetChars > 0 ? Math.abs(currentChars - targetChars) / targetChars : 1;
      if (!s.cards || s.cardsStale || offByRatio > 0.22) {
        targetIndices.push(idx);
      }
    });

    if (targetIndices.length === 0) {
      await saveStudioProject(project);
      this.notify('success', tr('已重算总时长 {0} 分钟预算（各页讲稿字数均合适）', Math.round(safeTalk / 60)));
      await this.emitChanged();
      return;
    }

    await this.exclusive(async (signal) => {
      if (!this.hasCustomCardsRewriter) {
        const result = await this.runDeckScriptsGeneration(
          project,
          {
            slideNumbers: targetIndices.map((idx) => idx + 1),
            preserveEdited: true,
          },
          signal,
        );
        if (!signal.aborted) {
          this.notify('success', tr('已按 {0} 分钟更新预算并连贯重写 {1} 页口播稿', Math.round(safeTalk / 60), result.generated));
        }
        return;
      }

      let done = 0;
      const total = targetIndices.length;
      this.setProgress({
        stage: 'scripts',
        label: tr('正在按新时长重写口播稿（0 / {0}）…', total),
        done: 0,
        total,
      });

      const concurrency = studioBatchConcurrency(4, 'script');
      const cardsCacheKey = `aside-cards:${project.id}`;
      const runOneCardRewrite = async (idx: number) => {
        if (signal.aborted) return;
        const slide = project.slides[idx];
        const prevVisible = [...project.slides.slice(0, idx)].reverse().find((s) => !s.skip);
        const nextVisible = project.slides.slice(idx + 1).find((s) => !s.skip);
        const targetChars = scriptTarget(slide.budgetSec || 60, speechRate);
        const currentChars = slide.cards ? scriptLength(slide.cards.verbatim.script) : 0;
        const action: StudioScriptRewriteAction =
          slide.cardsStale || !slide.cards
            ? 'align'
            : currentChars > targetChars
              ? 'shorten'
              : 'expand';
        const plain = extractSlidePlainText(semanticSection(slide));
        const wikiRes =
          project.wikiId && this.wiki
            ? await this.wiki.getCardContext(project.wikiId, `${slide.title} ${plain.text}`)
            : undefined;
        const wikiContext = [wikiRes?.stanceBlock, wikiRes?.recalledBlock].filter(Boolean).join('\n\n') || undefined;
        const nextCards = await this.cardsRewriter({
          outline: project.outline!,
          slideIndex: idx,
          totalSlides: project.slides.length,
          slideTitle: slide.title,
          sectionHtml: semanticSection(slide),
          prevSlideTitle: prevVisible?.title,
          prevSlideScriptTail: scriptTailExcerpt(prevVisible?.cards?.verbatim.script, 2) || undefined,
          nextSlideTitle: nextVisible?.title,
          nextSlideScriptHead: scriptHeadExcerpt(nextVisible?.cards?.verbatim.script, 2) || undefined,
          existingCards: slide.cards,
          budgetSec: slide.budgetSec || 60,
          action,
          brief: project.brief,
          wikiContext,
          wikiStanceBlock: wikiRes?.stanceBlock,
          wikiRecalledBlock: wikiRes?.recalledBlock,
          wikiConflictBlock: wikiRes?.conflictBlock,
          cacheKey: cardsCacheKey,
          signal,
        });
        if (signal.aborted) return;
        if (JSON.stringify(slide.cards ?? null) !== JSON.stringify(nextCards)) {
          this.pushScriptRevision(project, slide, tr('按 {0} 分钟重配讲稿', Math.round(safeTalk / 60)), 'ai');
        }
        slide.cards = nextCards;
        slide.cardsEdited = false;
        stampSlideCardsAligned(slide);
        done += 1;
        this.setProgress({
          stage: 'scripts',
          label: tr('正在按新时长重写口播稿（{0} / {1}）…', done, total),
          done,
          total,
        });
      };

      // Prime-1-Then-Fan-Out so shared deck brief + wiki stance KV-cache warms on Slide 0 first.
      if (targetIndices.length > 1 && concurrency > 1) {
        await runOneCardRewrite(targetIndices[0]);
        if (!signal.aborted) {
          await runPool(targetIndices.slice(1), concurrency, runOneCardRewrite, () => signal.aborted);
        }
      } else {
        await runPool(targetIndices, concurrency, runOneCardRewrite, () => signal.aborted);
      }

      await saveStudioProject(project);
      if (!signal.aborted) {
        this.notify('success', tr('已按 {0} 分钟更新预算并重写 {1} 页口播稿', Math.round(safeTalk / 60), done));
      }
    }, { recordChatError: false });
  }

  // Automatic silent writeback from Prep workbench when cards or rehearsal/manual timing change on a linked deck.
  async applyPrepWriteback(studioId: string, patch: PrepToStudioPatch): Promise<boolean> {
    if (this.deletedProjectIds.has(studioId)) return false;
    if (this.project?.id === studioId && this.running) return false;
    return this.serializeProjectAssets(studioId, async () => {
      if (this.deletedProjectIds.has(studioId)) return false;
      const isCurrent = this.project?.id === studioId;
      if (isCurrent && this.running) return false;
      const project = isCurrent ? this.project! : await loadStudioProject(studioId);
      if (!project || this.deletedProjectIds.has(studioId)) return false;

      let mutated = false;
      const fp = { ...(project.lastSyncedFingerprints ?? {}) };

      const applySlideCards = (slide: StudioSlide, cards: SlideCards, edited?: boolean) => {
        if (JSON.stringify(slide.cards ?? null) !== JSON.stringify(cards)) {
          this.pushScriptRevision(project, slide, tr('演练页手改回写'), 'manual');
        }
        slide.cards = JSON.parse(JSON.stringify(cards)) as SlideCards;
        if (edited !== undefined) slide.cardsEdited = edited;
        stampSlideCardsAligned(slide);
        const prev = parseSyncFingerprint(fp[slide.id]);
        const hHash = prev?.htmlHash ?? slideHtmlHash(slide.sectionHtml);
        fp[slide.id] = packSyncFingerprint(hHash, slideCardsHash(slide.cards));
        mutated = true;
      };

      if (patch.cards) {
        // Never fall back to slideIndex when an explicit slideId is no longer present in Studio
        // (e.g. the slide was deleted in Studio before re-syncing), otherwise edits to the deleted
        // Prep slide would overwrite an unrelated slide currently sitting at that index.
        const target = patch.slideId
          ? project.slides.find((s) => s.id === patch.slideId)
          : typeof patch.slideIndex === 'number'
            ? project.slides[patch.slideIndex]
            : undefined;
        if (target) {
          applySlideCards(target, patch.cards, patch.cardsEdited);
        }
      }

      if (patch.cardsBySlideId) {
        for (const [sid, entry] of Object.entries(patch.cardsBySlideId)) {
          const target = project.slides.find((s) => s.id === sid);
          if (target && entry?.cards) {
            applySlideCards(target, entry.cards, entry.edited);
          }
        }
      }

      if (patch.budgetsBySlideId) {
        project.slides.forEach((s) => {
          const nextBudget = patch.budgetsBySlideId?.[s.id];
          if (typeof nextBudget === 'number' && nextBudget > 0 && s.budgetSec !== nextBudget) {
            s.budgetSec = nextBudget;
            const outlineSlide = project.outline?.slides.find((os) => os.id === s.id);
            if (outlineSlide) {
              outlineSlide.budgetSec = nextBudget;
            }
            mutated = true;
          }
        });
      }

      if (project.outline) {
        if (typeof patch.talkSec === 'number' && patch.talkSec > 0 && project.outline.talkSec !== patch.talkSec) {
          project.outline.talkSec = patch.talkSec;
          mutated = true;
        }
        if (typeof patch.qaSec === 'number' && patch.qaSec >= 0 && project.outline.qaSec !== patch.qaSec) {
          project.outline.qaSec = patch.qaSec;
          mutated = true;
        }
      }

      if (patch.wikiId !== undefined) {
        const nextWiki = patch.wikiId?.trim() || undefined;
        if (project.wikiId !== nextWiki) {
          project.wikiId = nextWiki;
          invalidateStudioAgentSession(project.id);
          mutated = true;
        }
      }

      if (!mutated) return false;
      project.lastSyncedFingerprints = fp;
      await saveStudioProject(project);
      if (isCurrent) {
        await this.emitChanged();
      } else {
        await this.refreshProjects();
      }
      return true;
    });
  }

  async applyRailMutation(
    sections: string[],
    op?: { op?: string; index?: number; from?: number; to?: number },
    expectedProjectId?: string,
  ): Promise<void> {
    const initial = this.project;
    if (!initial || sections.length === 0) return;
    if (expectedProjectId && initial.id !== expectedProjectId) return;
    if (this.refuseWhileRunning(true)) return;
    const targetProjectId = initial.id;

    await this.serializeProjectAssets(targetProjectId, async () => {
      if (this.deletedProjectIds.has(targetProjectId)) return;
      const project = this.project;
      if (!project || project.id !== targetProjectId || sections.length === 0) return;
      if (this.refuseWhileRunning(true)) return;

      const oldSlides = [...project.slides];
      const usedOld = new Set<number>();

      const nextSlides: StudioSlide[] = sections.map((secHtml, idx) => {
        const isSkip = hasTagAttr(secHtml, 'section', 'data-deck-skip');
        const layoutId = getTagAttr(secHtml, 'section', 'data-layout') || AUTO_LAYOUT_ID;
        const plain = extractSlidePlainText(secHtml);
        const stampedId = getTagAttr(secHtml, 'section', SLIDE_ID_ATTR);

        // Match the previous slide by its stamped id. A duplicate carries its original's id too,
        // so only the first copy keeps it. Decks written before ids were stamped fall back to the
        // exact HTML, then to layout + title (data-label holds the title cut to 24 characters).
        let matchIdx = stampedId ? oldSlides.findIndex((s, oi) => !usedOld.has(oi) && s.id === stampedId) : -1;
        if (matchIdx < 0 && !stampedId) {
          matchIdx = oldSlides.findIndex((s, oi) => !usedOld.has(oi) && s.sectionHtml === secHtml);
        }
        if (matchIdx < 0 && !stampedId) {
          matchIdx = oldSlides.findIndex(
            (s, oi) =>
              !usedOld.has(oi) && s.layoutId === layoutId && s.title.trim().slice(0, 24) === plain.title,
          );
        }

        if (matchIdx >= 0) {
          usedOld.add(matchIdx);
          const prev = oldSlides[matchIdx];
          protectBody(prev, secHtml);
          return {
            ...prev,
            skip: isSkip,
            sectionHtml: secHtml,
          };
        }

        // Duplicated or newly inserted slide: a duplicate inherits from the slide it was copied from
        const donor =
          (stampedId ? oldSlides.find((s) => s.id === stampedId) : undefined) ??
          oldSlides[Math.max(0, Math.min(oldSlides.length - 1, idx - 1))] ??
          oldSlides[0];
        const cloned = stampedId === donor?.id && (donor?.composition || donor?.showcase) ? donor : undefined;
        if (cloned) protectBody(cloned, secHtml);
        return {
          ...(cloned ? structuredClone(cloned) : {}),
          id: `s-${Date.now().toString(36)}-${idx + 1}-${Math.random().toString(36).slice(2, 5)}`,
          layoutId,
          chapter: donor?.chapter || tr('补充页'),
          title: cloned?.title ?? plain.title,
          conclusion: donor?.conclusion || '',
          skip: isSkip,
          status: 'done',
          sectionHtml: secHtml,
          cards: donor?.cards ? JSON.parse(JSON.stringify(donor.cards)) : undefined,
          budgetSec: donor?.budgetSec || 60,
          ...(donor?.templateMeta ? { templateMeta: { ...donor.templateMeta } } : {}),
        };
      });

      project.slides = nextSlides;
      if (project.kind === 'template' && project.templateDraft?.publishedAt) {
        project.templateDraft.dirtySincePublish = true;
      }
      if (project.outline) {
        // Preserve pending (ungenerated) outline slides anchored to their nearest surviving slide
        // while reflecting rail reorders, skips, duplicates, and explicit deletions of generated slides.
        const prevOutlineSlides = project.outline.slides;
        const prevOutlineById = new Map(prevOutlineSlides.map((os) => [os.id, os] as const));
        const oldSlideIdSet = new Set(oldSlides.map((s) => s.id));
        const nextSlideIdSet = new Set(nextSlides.map((s) => s.id));

        const leadingPending: StudioOutlineSlide[] = [];
        const pendingAfter = new Map<string, StudioOutlineSlide[]>();
        let lastAnchorId: string | null = null;
        for (const os of prevOutlineSlides) {
          if (nextSlideIdSet.has(os.id)) {
            lastAnchorId = os.id;
          } else if (!oldSlideIdSet.has(os.id)) {
            if (lastAnchorId) {
              const bucket = pendingAfter.get(lastAnchorId) ?? [];
              bucket.push(os);
              pendingAfter.set(lastAnchorId, bucket);
            } else {
              leadingPending.push(os);
            }
          }
        }

        const rebuilt: StudioOutlineSlide[] = [...leadingPending];
        for (const s of nextSlides) {
          const prevSpec = prevOutlineById.get(s.id);
          rebuilt.push(
            prevSpec
              ? { ...prevSpec, skip: s.skip }
              : {
                  id: s.id,
                  chapter: s.chapter,
                  title: s.title,
                  layoutId: s.layoutId,
                  conclusion: s.conclusion,
                  pointsMarkdown: '',
                  visualBrief: '',
                  speakerIntent: '',
                  budgetSec: s.budgetSec,
                  skip: s.skip,
                },
          );
          const anchored = pendingAfter.get(s.id);
          if (anchored) rebuilt.push(...anchored);
        }
        project.outline.slides = rebuilt;
      }

      await writeDeckHtmlFromProject(project);
      if (op?.op) {
        // The canvas already moved its sections; it only needs the ids, page numbers and chrome
        this.emitCanvasSync(project);
      }
      await this.emitChanged();
    });
  }

  async switchSlideLayout(slideIndex: number, targetLayoutId: string): Promise<void> {
    const project = this.project;
    if (!project?.outline || !project.slides[slideIndex]) return;
    const styleId = project.outline.styleId;
    const normalizedTarget = isAutoLayout(targetLayoutId) ? AUTO_LAYOUT_ID : targetLayoutId;
    if (!isAutoLayout(normalizedTarget) && !hasLayout(styleId, normalizedTarget)) {
      this.notify('error', tr('当前风格中不存在版式 {0}', targetLayoutId));
      return;
    }

    await this.exclusive(async (signal) => {
      const slide = project.slides[slideIndex];
      const layoutLabel = normalizedTarget === AUTO_LAYOUT_ID ? tr('随内容自适应') : normalizedTarget;
      this.setProgress({
        stage: 'slides',
        label: tr('正在将第 {0} 页切换为版式「{1}」…', slideIndex + 1, layoutLabel),
        done: 0,
        total: 1,
      });

      const nextHtml = await adaptSlideToLayout({
        targetStyleId: styleId,
        targetLayoutId: normalizedTarget,
        slideIndex,
        totalSlides: project.slides.length,
        slideTitle: slide.title,
        brandName: project.outline!.brandName,
        projectName: project.outline!.projectName,
        sourceSectionHtml: slide.sectionHtml,
        signal,
      });

      if (signal.aborted) return;
      if (nextHtml === slide.sectionHtml && normalizedTarget === slide.layoutId) {
        this.notify('info', tr('版式与画面未发生变化'));
        return;
      }

      this.pushRevision(project, slide, tr('切换版式：{0} → {1}', slide.layoutId, normalizedTarget), { source: 'ai' });
      delete slide.composition;
      delete slide.showcase;
      slide.layoutId = normalizedTarget;
      updateSlideHtmlAndCheckStale(slide, nextHtml, false);
      const spec = project.outline!.slides.find((os) => os.id === slide.id);
      if (spec) {
        spec.layoutId = normalizedTarget;
        slide.outlineSpecHash = slideOutlineSpecHash(styleId, spec, project.outline!.playbookId);
      }
      await writeDeckHtmlFromProject(project);
      this.emit('section-updated', {
        studioId: project.id,
        slideIndex,
        sectionHtml: project.slides[slideIndex].sectionHtml,
      });
      this.notify('success', tr('已切换为「{0}」版式', targetLayoutId));
    });
  }

  async stepGroupDelta(
    slideIndex: number,
    delta: 1 | -1,
    targetText?: string,
  ): Promise<{ changed: boolean; message: string }> {
    const project = this.project;
    if (!project || !project.slides[slideIndex]) {
      return { changed: false, message: tr('未选中有效页面') };
    }
    if (this.refuseWhileRunning()) return { changed: false, message: tr('正在执行生成任务') };
    const slide = project.slides[slideIndex];
    const res = adjustSectionStepCount(slide.sectionHtml, delta, targetText);
    if (!res.changed) {
      this.notify('info', res.message);
      return res;
    }
    protectBody(slide, res.html);
    this.pushRevision(project, slide, delta > 0 ? tr('成组增加 1 步') : tr('成组减少 1 步'));
    updateSlideHtmlAndCheckStale(slide, res.html, false);
    if (project.kind === 'template' && project.templateDraft?.publishedAt) {
      project.templateDraft.dirtySincePublish = true;
    }
    await writeDeckHtmlFromProject(project);
    this.emit('section-updated', {
      studioId: project.id,
      slideIndex,
      sectionHtml: project.slides[slideIndex].sectionHtml,
    });
    this.notify('success', res.message);
    await this.emitChanged();
    return res;
  }

  async shortenOverflow(
    slideIndex: number,
    targetSnippet?: string,
    issues?: { why: string; text: string }[],
  ): Promise<void> {
    const project = this.project;
    if (!project || !project.slides[slideIndex]) return;
    if (!project.outline && !project.templateDraft) return;

    await this.exclusive(async (signal) => {
      const slide = project.slides[slideIndex];
      this.setProgress({
        stage: 'repairing',
        label: tr('正在用 AI 精简压缩溢出文案…'),
        done: 0,
        total: 1,
      });
      const prevHtml = slide.sectionHtml;
      const res = await shortenSlideOverflowText({
        styleId: project.outline?.styleId ?? project.templateDraft?.styleId ?? 'cobalt-white',
        projectName: project.outline?.projectName ?? project.templateDraft?.name ?? project.title,
        brandName: project.outline?.brandName ?? '品牌名称',
        slideTitle: slide.title,
        sectionHtml: slide.sectionHtml,
        targetSnippet,
        issues,
        signal,
      });
      if (signal.aborted) return;
      if (res.sectionHtml === prevHtml) {
        this.notify('info', tr('AI 未检测到可继续安全压缩的文本，原版面已保留'));
        return;
      }
      const rendered = slide.composition
        ? (await reflowEdits(project, [{ idx: slideIndex, nextHtml: res.sectionHtml }], signal)).get(slideIndex)
        : undefined;
      const showcaseReflow = !rendered && slide.showcase
        ? reflowShowcaseEdits(project, [{ idx: slideIndex, nextHtml: res.sectionHtml }]).get(slideIndex)
        : undefined;
      this.pushRevision(project, slide, tr('AI 一键缩句收口'), { source: 'ai' });
      if (rendered) slide.composition = rendered.composition;
      if (showcaseReflow) slide.showcase = showcaseReflow.showcase;
      updateSlideHtmlAndCheckStale(slide, rendered?.sectionHtml ?? showcaseReflow?.sectionHtml ?? res.sectionHtml, false);
      if (project.kind === 'template' && project.templateDraft?.publishedAt) {
        project.templateDraft.dirtySincePublish = true;
      }
      await writeDeckHtmlFromProject(project);
      this.emit('section-updated', {
        studioId: project.id,
        slideIndex,
        sectionHtml: project.slides[slideIndex].sectionHtml,
      });
      this.notify('success', res.summary);
    });
  }

  async restoreRevision(slideId: string, revId: string): Promise<void> {
    const initial = this.project;
    if (!initial || this.refuseWhileRunning()) return;
    const targetProjectId = initial.id;
    await this.serializeProjectAssets(targetProjectId, async () => {
      if (this.deletedProjectIds.has(targetProjectId)) return;
      const project = this.project;
      if (!project || project.id !== targetProjectId || this.running) return;
      const slideIdx = project.slides.findIndex((s) => s.id === slideId);
      if (slideIdx < 0) return;
      const revs = project.revisions[slideId] ?? [];
      const target = revs.find((r) => r.revId === revId);
      if (!target) return;

      const slide = project.slides[slideIdx];
      const sidecarKeys = target.slotSidecar ? Object.keys(target.slotSidecar) : [];
      const currentSidecar =
        sidecarKeys.length > 0 ? await readSidecarSlotEntries(project.id, sidecarKeys) : undefined;
      if (this.project?.id !== targetProjectId || this.running) return;
      this.pushRevision(project, slide, tr('回退前快照'), {
        source: 'restore',
        ...(currentSidecar ? { slotSidecar: currentSidecar } : {}),
      });
      slide.layoutId = target.layoutId;
      restoreComposition(project, slide, target);
      // Only restore slide layout/HTML/sidecar; keep separately edited scripts intact and mark stale if needed.
      updateSlideHtmlAndCheckStale(slide, target.sectionHtml, false);
      if (target.slotSidecar) {
        await applySidecarSlotEntries(project.id, target.slotSidecar);
      }

      if (project.kind === 'template' && project.templateDraft?.publishedAt) {
        project.templateDraft.dirtySincePublish = true;
      }
      await writeDeckHtmlFromProject(project);
      this.emit('section-updated', {
        studioId: project.id,
        slideIndex: slideIdx,
        sectionHtml: project.slides[slideIdx].sectionHtml,
      });
      this.notify('success', tr('已恢复 P{0} 页面历史版本（{1}）', String(slideIdx + 1).padStart(2, '0'), target.reason));
      await this.emitChanged();
    });
  }

  async restoreScriptRevision(slideId: string, revId: string): Promise<boolean> {
    const initial = this.project;
    if (!initial || this.refuseWhileRunning()) return false;
    const targetProjectId = initial.id;
    return this.serializeProjectAssets(targetProjectId, async () => {
      if (this.deletedProjectIds.has(targetProjectId)) return false;
      const project = this.project;
      if (!project || project.id !== targetProjectId || this.running) return false;
      const slideIdx = project.slides.findIndex((s) => s.id === slideId);
      if (slideIdx < 0) return false;
      const revs = project.scriptRevisions?.[slideId] ?? [];
      const target = revs.find((r) => r.revId === revId);
      if (!target) return false;

      const slide = project.slides[slideIdx];
      this.pushScriptRevision(project, slide, tr('回退前快照'), 'restore');
      slide.cards = JSON.parse(JSON.stringify(target.cards)) as SlideCards;
      slide.cardsEdited = target.cardsEdited ?? true;
      stampSlideCardsAligned(slide);
      await saveStudioProject(project);
      this.notify('success', tr('已恢复 P{0} 讲稿历史版本（{1}）', String(slideIdx + 1).padStart(2, '0'), target.reason));
      await this.emitChanged();
      return true;
    });
  }

  getScriptRevision(slideId: string, revId: string): SlideScriptRevision | null {
    const project = this.project;
    if (!project) return null;
    const target = (project.scriptRevisions?.[slideId] ?? []).find((r) => r.revId === revId);
    return target ? (JSON.parse(JSON.stringify(target)) as SlideScriptRevision) : null;
  }

  async undoSlide(slideIndex: number): Promise<boolean> {
    const initial = this.project;
    if (!initial || !initial.slides[slideIndex] || this.refuseWhileRunning()) return false;
    const targetProjectId = initial.id;
    return this.serializeProjectAssets(targetProjectId, async () => {
      if (this.deletedProjectIds.has(targetProjectId)) return false;
      const project = this.project;
      if (!project || project.id !== targetProjectId || !project.slides[slideIndex] || this.running) return false;
      const slide = project.slides[slideIndex];
      const revs = project.revisions[slide.id] ?? [];
      if (revs.length === 0) {
        this.notify('info', tr('本页没有可撤销的操作'));
        return false;
      }

      const target = revs.pop()!;
      const sidecarKeys = target.slotSidecar ? Object.keys(target.slotSidecar) : [];
      const currentSidecar =
        sidecarKeys.length > 0 ? await readSidecarSlotEntries(project.id, sidecarKeys) : undefined;
      if (this.project?.id !== targetProjectId || this.running) {
        revs.push(target);
        return false;
      }
      const redoList = this.redoStacks.get(slide.id) ?? [];
      redoList.push({
        revId: `redo-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
        createdAt: new Date().toISOString(),
        reason: target.reason,
        ...revisionFields(slide),
        layoutId: slide.layoutId,
        sectionHtml: slide.sectionHtml,
        cards: slide.cards ? JSON.parse(JSON.stringify(slide.cards)) : undefined,
        ...(currentSidecar ? { slotSidecar: currentSidecar } : {}),
      });
      if (redoList.length > MAX_REVISIONS_PER_SLIDE) {
        redoList.splice(0, redoList.length - MAX_REVISIONS_PER_SLIDE);
      }
      this.redoStacks.set(slide.id, redoList);
      project.revisions[slide.id] = revs;

      slide.layoutId = target.layoutId;
      restoreComposition(project, slide, target);
      if (target.cards) {
        slide.cards = JSON.parse(JSON.stringify(target.cards));
        updateSlideHtmlAndCheckStale(slide, target.sectionHtml, true);
        if (target.chartMeta?.cardsStale) {
          slide.cardsStale = true;
          slide.cardsHtmlHash = target.chartMeta.cardsHtmlHash;
        }
      } else {
        updateSlideHtmlAndCheckStale(slide, target.sectionHtml, false);
      }
      if (target.slotSidecar) {
        await applySidecarSlotEntries(project.id, target.slotSidecar);
      }

      if (project.kind === 'template' && project.templateDraft?.publishedAt) {
        project.templateDraft.dirtySincePublish = true;
      }
      await writeDeckHtmlFromProject(project);
      this.emit('section-updated', {
        studioId: project.id,
        slideIndex,
        sectionHtml: project.slides[slideIndex].sectionHtml,
      });
      this.notify('info', tr('已撤销：{0}', target.reason));
      await this.emitChanged();
      return true;
    });
  }

  async redoSlide(slideIndex: number): Promise<boolean> {
    const initial = this.project;
    if (!initial || !initial.slides[slideIndex] || this.refuseWhileRunning()) return false;
    const targetProjectId = initial.id;
    return this.serializeProjectAssets(targetProjectId, async () => {
      if (this.deletedProjectIds.has(targetProjectId)) return false;
      const project = this.project;
      if (!project || project.id !== targetProjectId || !project.slides[slideIndex] || this.running) return false;
      const slide = project.slides[slideIndex];
      const redoList = this.redoStacks.get(slide.id) ?? [];
      if (redoList.length === 0) {
        this.notify('info', tr('本页没有可重做的操作'));
        return false;
      }

      const next = redoList.pop()!;
      const sidecarKeys = next.slotSidecar ? Object.keys(next.slotSidecar) : [];
      const currentSidecar =
        sidecarKeys.length > 0 ? await readSidecarSlotEntries(project.id, sidecarKeys) : undefined;
      if (this.project?.id !== targetProjectId || this.running) {
        redoList.push(next);
        return false;
      }
      const revs = project.revisions[slide.id] ?? [];
      revs.push({
        revId: `r-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
        createdAt: new Date().toISOString(),
        reason: next.reason,
        ...revisionFields(slide),
        layoutId: slide.layoutId,
        sectionHtml: slide.sectionHtml,
        cards: slide.cards ? JSON.parse(JSON.stringify(slide.cards)) : undefined,
        ...(currentSidecar ? { slotSidecar: currentSidecar } : {}),
      });
      if (revs.length > MAX_REVISIONS_PER_SLIDE) {
        revs.splice(0, revs.length - MAX_REVISIONS_PER_SLIDE);
      }
      project.revisions[slide.id] = revs;
      this.redoStacks.set(slide.id, redoList);

      slide.layoutId = next.layoutId;
      restoreComposition(project, slide, next);
      if (next.cards) {
        slide.cards = JSON.parse(JSON.stringify(next.cards));
        updateSlideHtmlAndCheckStale(slide, next.sectionHtml, true);
        if (next.chartMeta?.cardsStale) {
          slide.cardsStale = true;
          slide.cardsHtmlHash = next.chartMeta.cardsHtmlHash;
        }
      } else {
        updateSlideHtmlAndCheckStale(slide, next.sectionHtml, false);
      }
      if (next.slotSidecar) {
        await applySidecarSlotEntries(project.id, next.slotSidecar);
      }

      if (project.kind === 'template' && project.templateDraft?.publishedAt) {
        project.templateDraft.dirtySincePublish = true;
      }
      await writeDeckHtmlFromProject(project);
      this.emit('section-updated', {
        studioId: project.id,
        slideIndex,
        sectionHtml: project.slides[slideIndex].sectionHtml,
      });
      this.notify('info', tr('已重做：{0}', next.reason));
      await this.emitChanged();
      return true;
    });
  }

  async undoAgentTurn(messageId: string, channel?: StudioChatChannel): Promise<boolean> {
    const initial = this.project;
    if (!initial || this.refuseWhileRunning()) return false;
    const targetProjectId = initial.id;
    return this.serializeProjectAssets(targetProjectId, async () => {
      if (this.deletedProjectIds.has(targetProjectId)) return false;
      const project = this.project;
      if (!project || project.id !== targetProjectId || this.running) return false;
      const candidateBuckets: string[] = [];
      if (channel) {
        const ch = resolveChatChannel(project, channel);
        const sessId = getActiveChannelSessionId(project, ch);
        if (ch === 'deck' || sessId) {
          candidateBuckets.push(turnUndoBucketKey(project.id, sessId));
        }
      } else {
        candidateBuckets.push(turnUndoBucketKey(project.id, project.activeSessionId));
        if (project.activeScriptSessionId) {
          candidateBuckets.push(turnUndoBucketKey(project.id, project.activeScriptSessionId));
        }
      }
      let map: Map<string, TurnUndoSnapshot> | undefined;
      let snap: TurnUndoSnapshot | undefined;
      for (const bk of candidateBuckets) {
        const m = this.turnUndoSnapshots.get(bk);
        const s = m?.get(messageId);
        if (s) {
          map = m;
          snap = s;
          break;
        }
      }
      if (!snap || snap.reverted) {
        this.notify('info', tr('本轮修改暂无可撤回的快照'));
        return false;
      }

      const diverged =
        (project.deckVersion || 0) !== snap.postTurnDeckVersion ||
        (project.stateRevision || 0) !== snap.postTurnStateRevision;
      const sameStructure =
        !snap.headStyleChanged &&
        !snap.templateDraftChanged &&
        !snap.outlineStructureChanged &&
        project.slides.length === snap.slides.length &&
        project.slides.every((s, idx) => s.id === snap.slides[idx]?.id);

      // If the user manually edited OTHER slides after this Agent turn and slide order/style didn't change,
      // perform a surgical rollback of ONLY the slides mutated in this turn so post-turn manual edits survive!
      if (diverged && sameStructure && snap.mutatedSlideIds.length > 0) {
        const snapById = new Map(snap.slides.map((s) => [s.id, s] as const));
        const mutatedSet = new Set(snap.mutatedSlideIds);
        let restoredCount = 0;
        project.slides = project.slides.map((cur) => {
          if (!mutatedSet.has(cur.id)) return cur;
          const prevSlide = snapById.get(cur.id);
          if (!prevSlide) return cur;
          this.pushRevision(project, cur, tr('撤回本轮改动前快照'));
          if (JSON.stringify(cur.cards ?? null) !== JSON.stringify(prevSlide.cards ?? null)) {
            this.pushScriptRevision(project, cur, tr('撤回本轮改动前快照'), 'restore');
          }
          restoredCount += 1;
          return JSON.parse(JSON.stringify(prevSlide)) as StudioSlide;
        });
        if (project.outline && snap.outline) {
          const snapOutlineById = new Map(snap.outline.slides.map((os) => [os.id, os] as const));
          project.outline.slides = project.outline.slides.map((os) =>
            mutatedSet.has(os.id) && snapOutlineById.has(os.id)
              ? (JSON.parse(JSON.stringify(snapOutlineById.get(os.id)!)) as StudioOutline['slides'][number])
              : os,
          );
        }
        invalidateStudioAgentSession(project.id);
        if (project.kind === 'template' && project.templateDraft?.publishedAt) {
          project.templateDraft.dirtySincePublish = true;
        }
        snap.reverted = true;
        await writeDeckHtmlFromProject(project);
        this.emitCanvasSync(project);
        this.notify(
          'success',
          tr('已精准撤回本轮修改（恢复 {0} {1}，并保留后续其他页的手动修改）', restoredCount, countNoun(project.kind === 'template' ? '个版式' : '页', restoredCount)),
        );
        await this.emitChanged();
        return true;
      }

      const prevSlideCount = project.slides.length;
      const prevSlideOrder = project.slides.map((s) => s.id).join(',');

      for (const curSlide of project.slides) {
        const prevSlide = snap.slides.find((s) => s.id === curSlide.id);
        if (prevSlide) {
          this.pushRevision(project, curSlide, tr('撤回整轮改动前快照'));
          if (JSON.stringify(curSlide.cards ?? null) !== JSON.stringify(prevSlide.cards ?? null)) {
            this.pushScriptRevision(project, curSlide, tr('撤回整轮改动前快照'), 'restore');
          }
        }
      }

      project.title = snap.title;
      project.phase = snap.phase;
      project.outline = snap.outline ? (JSON.parse(JSON.stringify(snap.outline)) as StudioOutline) : undefined;
      project.templateDraft = snap.templateDraft
        ? (JSON.parse(JSON.stringify(snap.templateDraft)) as StudioTemplateDraft)
        : undefined;
      project.slides = JSON.parse(JSON.stringify(snap.slides)) as StudioSlide[];
      project.checkReport = snap.checkReport
        ? (JSON.parse(JSON.stringify(snap.checkReport)) as DeckCheckReport)
        : undefined;
      project.slideJob = undefined;
      invalidateStudioAgentSession(project.id);
      this.redoStacks.clear();

      snap.reverted = true;
      if (map) {
        let seenTarget = false;
        for (const key of [...map.keys()]) {
          if (key === messageId) {
            seenTarget = true;
            continue;
          }
          if (seenTarget) {
            map.delete(key);
          }
        }
      }

      await writeDeckHtmlFromProject(project);
      if (
        snap.headStyleChanged ||
        prevSlideCount !== project.slides.length ||
        prevSlideOrder !== project.slides.map((s) => s.id).join(',')
      ) {
        this.emit('rail-reconciled', { studioId: project.id });
      } else {
        this.emitCanvasSync(project);
      }
      const label =
        snap.changedSlides > 0
          ? tr('已撤回本轮修改（恢复 {0} {1}）', snap.changedSlides, countNoun(project.kind === 'template' ? '个版式' : '页', snap.changedSlides))
          : tr('已撤回本轮修改');
      this.notify('success', label);
      await this.emitChanged();
      return true;
    });
  }

  async applyTweaks(patch: {
    styleId?: PptStyleId;
    brandName?: string;
    projectName?: string;
    talkSec?: number;
    qaSec?: number;
  }): Promise<void> {
    const project = this.project;
    if (!project?.outline) return;
    // Checked before anything is touched: exclusive() below would refuse too, but only after the
    // outline had already been switched to the new style.
    if (this.refuseWhileRunning()) return;
    const outline = project.outline;

    // Capture complete pre-tweak snapshot BEFORE mutating outline, title, or slides so any
    // abort or non-abort failure during style migration rolls back cleanly with zero drift.
    const preTitle = project.title;
    const preStyleOutline = JSON.parse(JSON.stringify(outline)) as StudioOutline;
    const preStyleSlides = JSON.parse(JSON.stringify(project.slides)) as StudioSlide[];
    const preStyleRevisions = JSON.parse(JSON.stringify(project.revisions)) as Record<string, SlideRevision[]>;
    const preStyleRedoStacks = new Map<string, SlideRevision[]>(
      [...this.redoStacks.entries()].map(([k, v]) => [k, JSON.parse(JSON.stringify(v)) as SlideRevision[]]),
    );

    const oldBrand = outline.brandName;
    const oldProject = outline.projectName;
    const resolvedStyle = resolveValidStyleId(patch.styleId);
    const styleChanged = Boolean(resolvedStyle && resolvedStyle !== outline.styleId);

    if (patch.brandName !== undefined) outline.brandName = patch.brandName.trim();
    if (patch.projectName !== undefined && patch.projectName.trim()) {
      outline.projectName = patch.projectName.trim();
      project.title = outline.projectName;
    }
    if (patch.talkSec !== undefined) outline.talkSec = Math.max(60, Math.round(patch.talkSec));
    if (patch.qaSec !== undefined) outline.qaSec = Math.max(0, Math.round(patch.qaSec));

    // Carry a renamed brand or project into slides already rendered. Only text content is touched,
    // never markup; a one-character old name is skipped, since it would also hit ordinary words.
    const renames: [string, string][] = [];
    const addRename = (from: string, to: string) => {
      if (!from || !to || from === to) return;
      if (from.length < 2) {
        this.notify('info', tr('原名称「{0}」只有一个字，已生成的页面里没有自动替换，请在画布上手动修改', from));
        return;
      }
      renames.push([from, to]);
      // The chrome writes ASCII brand names in capitals too (BRAND NAME placeholder)
      if (/[A-Za-z]/.test(from) && from.toUpperCase() !== from) renames.push([from.toUpperCase(), to.toUpperCase()]);
    };
    addRename(oldBrand, outline.brandName);
    addRename(oldProject, outline.projectName);
    if (renames.length > 0) {
      for (const s of project.slides) {
        // Component shells already use the brand/project roles updated by reconcileDeckChrome.
        if (s.composition || s.showcase) continue;
        let nextHtml = s.sectionHtml;
        for (const [from, to] of renames) {
          nextHtml = replaceInTextNodes(nextHtml, from, to);
        }
        if (nextHtml !== s.sectionHtml) {
          this.pushRevision(project, s, tr('全局更新品牌/项目名称前'));
          updateSlideHtmlAndCheckStale(s, nextHtml, false);
        }
      }
    }

    if (!styleChanged) {
      if (project.slides.length > 0) {
        await writeDeckHtmlFromProject(project);
        this.emitCanvasSync(project);
      } else {
        await saveStudioProject(project);
      }
      this.notify('success', tr('全局微调已生效'));
      await this.emitChanged();
      return;
    }

    const nextStyle = resolvedStyle!;

    const nextCatalog = (getStyleCatalog(nextStyle) ?? listStyleCatalogs()[0]).layouts;
    const contentPool = nextCatalog.filter((l) => !['cover', 'toc', 'chapter', 'closing'].includes(l.id));

    const mapLayoutId = (oldId: string, idx: number, total: number): string => {
      if (idx === 0 && oldId === 'cover' && hasLayout(nextStyle, 'cover')) return 'cover';
      if (isAutoLayout(oldId)) return AUTO_LAYOUT_ID;
      if (hasLayout(nextStyle, oldId)) return oldId;
      if (idx === 0 && hasLayout(nextStyle, 'cover')) return 'cover';
      if (idx === total - 1 && oldId === 'closing' && hasLayout(nextStyle, 'closing')) return 'closing';
      return contentPool[idx % contentPool.length]?.id ?? AUTO_LAYOUT_ID;
    };

    if (project.slides.length === 0) {
      outline.styleId = nextStyle;
      project.slideJob = undefined;
      outline.slides.forEach((s, idx) => {
        s.layoutId = mapLayoutId(s.layoutId, idx, outline.slides.length);
      });
      invalidateStudioAgentSession(project.id);
      try {
        await this.scaffoldEnsurer(project.id, nextStyle);
        await saveStudioProject(project);
      } catch (err) {
        project.title = preTitle;
        project.outline = preStyleOutline;
        project.slides = preStyleSlides;
        project.revisions = preStyleRevisions;
        this.redoStacks = preStyleRedoStacks;
        throw err;
      }
      this.notify('success', tr('已切换为「{0}」风格', nextStyle));
      await this.emitChanged();
      return;
    }

    const restorePreStyleState = async () => {
      project.title = preTitle;
      project.outline = preStyleOutline;
      project.slides = preStyleSlides;
      project.revisions = preStyleRevisions;
      this.redoStacks = preStyleRedoStacks;
      await ensureDeckScaffold(project.id, preStyleOutline.styleId).catch(() => {});
      await writeDeckHtmlFromProject(project).catch(() => {});
      this.emit('rail-reconciled', { studioId: project.id });
    };

    await this.exclusive(async (signal) => {
      try {
        outline.styleId = nextStyle;
        project.slideJob = undefined;
        outline.slides.forEach((s, idx) => {
          s.layoutId = mapLayoutId(s.layoutId, idx, outline.slides.length);
        });
        invalidateStudioAgentSession(project.id);
        await this.scaffoldEnsurer(project.id, nextStyle);
        const total = project.slides.length;
        let done = 0;
        this.setProgress({
          stage: 'slides',
          label: tr('正在将 {0} 页幻灯片无损迁移至新风格（0 / {1}）…', total, total),
          done: 0,
          total,
        });

        const concurrency = studioBatchConcurrency(4, 'deck');
        const failed: number[] = [];
        const managed = project.slides.flatMap((s, idx) => s.composition ? [idx] : []);
        const compiled = await renderChanges(project, managed.map(idx => ({
          ...chartPage(project, project.slides[idx], idx), shellHtml: undefined,
        })), signal);
        const migrated = new Map(managed.map((idx, i) => [idx, compiled[i]]));
        const showcaseManaged = project.slides.flatMap((s, idx) => (!s.composition && s.showcase) ? [idx] : []);
        const showcaseMigrated = rethemeShowcaseSlides(project, showcaseManaged, {
          nextStyleId: nextStyle,
          rebuildShell: true,
        });
        const adaptCacheKey = `aside-adapt:${project.id}:${nextStyle}`;
        const runOneMigration = async (idx: number) => {
          if (signal.aborted) return;
          const slide = project.slides[idx];
          const nextLayout = mapLayoutId(slide.layoutId, idx, total);
          try {
            const result = migrated.get(idx);
            const showcaseResult = showcaseMigrated.get(idx);
            const migratedHtml = result?.sectionHtml ?? showcaseResult?.sectionHtml ?? await adaptSlideToLayout({
              targetStyleId: nextStyle,
              targetLayoutId: nextLayout,
              slideIndex: idx,
              totalSlides: total,
              slideTitle: slide.title,
              brandName: outline.brandName,
              projectName: outline.projectName,
              sourceSectionHtml: slide.sectionHtml,
              cacheKey: adaptCacheKey,
              signal,
            });
            if (signal.aborted) return;
            if (migratedHtml !== slide.sectionHtml || nextLayout !== slide.layoutId) {
              this.pushRevision(project, slide, tr('切换整套风格 → {0}', nextStyle), { source: 'ai' });
            }
            slide.layoutId = nextLayout;
            slide.sectionHtml = migratedHtml;
            if (result) slide.composition = result.composition;
            if (showcaseResult) slide.showcase = showcaseResult.showcase;
            const spec = outline.slides.find((os) => os.id === slide.id);
            if (spec) {
              spec.layoutId = nextLayout;
              slide.outlineSpecHash = slideOutlineSpecHash(nextStyle, spec, outline.playbookId);
            }
          } catch (err) {
            if (signal.aborted) throw err;
            if (managed.length) throw err;
            // One slide failing keeps its old markup instead of stopping the whole migration
            console.warn('[studio] style migration failed on slide', idx + 1, err);
            failed.push(idx + 1);
          }
          done += 1;
          this.setProgress({
            stage: 'slides',
            label: tr('正在迁移风格（{0} / {1}）…', done, total),
            done,
            total,
          });
        };

        const allIndices = project.slides.map((_, i) => i);
        // Prime-1-Then-Fan-Out so target style.md + standard page shell warm the cache on Slide 0 first.
        if (allIndices.length > 1 && concurrency > 1) {
          await runOneMigration(allIndices[0]);
          if (!signal.aborted) {
            await runPool(allIndices.slice(1), concurrency, runOneMigration, () => signal.aborted);
          }
        } else {
          await runPool(allIndices, concurrency, runOneMigration, () => signal.aborted);
        }

        if (signal.aborted) {
          await restorePreStyleState();
          return;
        }

        await writeDeckHtmlFromProject(project);
        this.emit('rail-reconciled', { studioId: project.id });
        if (!signal.aborted) {
          const { report } = await inspectStudioDeck(project.id, { signal });
          project.checkReport = report;
          await saveStudioProject(project);
          if (failed.length > 0) {
            failed.sort((a, b) => a - b);
            this.notify(
              'warning',
              tr('风格已切换，但第 {0} 页迁移失败，仍是旧版式；可在这些页用「换版式」重试', failed.join(tr('、'))),
            );
          } else {
            this.notify('success', tr('整套演示文稿风格切换完成'));
          }
        }
      } catch (err) {
        await restorePreStyleState();
        throw err;
      }
    });
  }

  async uploadBrandLogo(srcFilePath: string): Promise<void> {
    const initial = this.project;
    if (!initial?.outline || this.refuseWhileRunning()) return;
    const targetProjectId = initial.id;
    await this.serializeProjectAssets(targetProjectId, async () => {
      if (this.deletedProjectIds.has(targetProjectId)) return;
      const project = this.project;
      if (!project?.outline || project.id !== targetProjectId || this.refuseWhileRunning()) return;
      const rawExt = path.extname(srcFilePath).toLowerCase();
      const ext = ['.svg', '.png', '.webp', '.jpg', '.jpeg', '.gif', '.avif'].includes(rawExt) ? rawExt : '.png';
      const rel = `assets/brand-logo-${Date.now().toString(36).slice(-4)}${ext}`;
      await copyLocalImageToAsset(srcFilePath, path.join(studioDeckDir(project.id), rel));
      project.outline.logoAsset = rel;
      project.outline.logoAssetDark = undefined;
      if (project.slides.length > 0) {
        await writeDeckHtmlFromProject(project);
        this.emitCanvasSync(project);
      } else {
        await saveStudioProject(project);
      }
      await gcUnreferencedProjectAssets(project);
      this.notify('success', tr('品牌 Logo 已替换'));
      await this.emitChanged();
    });
  }

  // ── Asset Library Copy-on-Use Materialization & Session Bridges ─────────────

  async resolveVisibleLibraryRecords(project?: StudioProject | null): Promise<LibraryAssetRecord[]> {
    const target = project ?? this.project;
    const activeWikiId = target?.wikiId ?? null;
    if (this.assets) {
      return this.assets.getVisibleRecordsForWiki(activeWikiId);
    }
    return listVisibleAssetRecordsForWiki(activeWikiId);
  }

  async searchVisibleAssets(
    params: AssetSearchParams = {},
    project?: StudioProject | null,
  ): Promise<AssetSearchResponse> {
    const target = project ?? this.project;
    const activeWikiId = target?.wikiId ?? null;
    const records = await this.resolveVisibleLibraryRecords(target);
    return searchAssetLibrary(records, params, activeWikiId);
  }

  async inspectVisibleAssets(
    params: AssetInspectParams,
    opts?: {
      project?: StudioProject | null;
      engine?: StudioAgentEngine;
      visionEnabled?: boolean;
      hasBuiltinApiKey?: boolean;
      visionAnalyzer?: VisionAnalyzerFn;
      signal?: AbortSignal;
    },
  ): Promise<AssetInspectResult> {
    const target = opts?.project ?? this.project;
    const activeWikiId = target?.wikiId ?? null;
    const visibleRecords = await this.resolveVisibleLibraryRecords(target);
    return inspectLibraryAssets(params, {
      visibleRecords,
      activeWikiId,
      engine: opts?.engine,
      visionEnabled: opts?.visionEnabled,
      hasBuiltinApiKey: opts?.hasBuiltinApiKey,
      visionAnalyzer: opts?.visionAnalyzer,
      signal: opts?.signal,
      cacheVisionSummary: async (sha256, summary) => {
        if (this.assets) {
          await this.assets.cacheVisionSummaryBySha256(sha256, summary);
        } else {
          await writeAssetAiCacheVisionSummary(sha256, summary);
        }
      },
    });
  }

  private async loadInlineSvgForLibraryRecord(
    assetId: string,
    opts?: { colorMode?: IconColorMode; stripDimensions?: boolean },
  ): Promise<AssetInlineSvgResult | null> {
    if (this.assets) {
      return this.assets.getInlineSvg(assetId, opts);
    }
    const rec = await getAssetRecordById(assetId);
    if (!rec || rec.ext !== 'svg') return null;
    const blobPath = assetBlobAbsPath(rec.sha256, 'svg');
    if (!existsSync(blobPath)) return null;
    const rawSvg = await readFile(blobPath, 'utf8');
    const colorMode = opts?.colorMode ?? rec.iconColorMode;
    const built = buildNormalizedInlineSvg(rawSvg, {
      colorMode,
      stripDimensions: opts?.stripDimensions,
    });
    return {
      svg: built.svg,
      viewBox: built.viewBox ?? rec.svgMeta?.viewBox,
      isMonochrome: built.svgMeta.isMonochrome,
      isSimpleVector: built.svgMeta.isSimpleVector,
      svgTintable: computeSvgTintable({
        ext: 'svg',
        iconColorMode: colorMode,
        svgMeta: built.svgMeta,
      }),
    };
  }

  async resolveAndMaterializeSlideHtml(
    project: StudioProject,
    html: string,
    mode: 'strict' | 'lenient',
  ): Promise<ResolveSlideAssetsResult> {
    const visibleRecords = await this.resolveVisibleLibraryRecords(project);
    const result = await resolveAndMaterializeSlideAssets(html, {
      visibleRecords,
      activeWikiId: project.wikiId ?? null,
      mode,
      materializeAsset: (id) =>
        this.materializeLibraryAssetToProject(project, id, { enforceScope: true }),
      getInlineSvg: (id, opts) => this.loadInlineSvgForLibraryRecord(id, opts),
    });
    const customInlinedIds = result.inlinedIconIds.filter(isSafeAssetId);
    if (customInlinedIds.length > 0) {
      await this.assets?.recordUsage(customInlinedIds).catch(() => {});
    }
    return result;
  }

  private bindLogoAssetToOutlineIfEmpty(
    outline: StudioOutline,
    logoVariant: LogoVariant | undefined,
    assetRelPath: string,
  ): void {
    if (logoVariantSlot(logoVariant) === 'dark') {
      if (!outline.logoAssetDark) outline.logoAssetDark = assetRelPath;
    } else if (!outline.logoAsset) {
      outline.logoAsset = assetRelPath;
    }
  }

  private collectTurnAssetNames(sources: {
    assetRefs?: ReadonlyArray<Pick<StudioAssetRef, 'assetId' | 'name'>>;
    attachments?: ReadonlyArray<Pick<StudioHubAttachment, 'kind' | 'name' | 'assetId'>>;
    messageAttachments?: ReadonlyArray<Pick<StudioMessageAttachment, 'kind' | 'name' | 'assetId'>>;
    extraNames?: ReadonlyArray<string>;
  }): string[] {
    const names = new Set<string>();
    const addName = (value?: string): void => {
      const trimmed = (value || '').trim();
      if (trimmed) names.add(trimmed);
    };
    for (const extra of sources.extraNames ?? []) addName(extra);
    for (const ref of sources.assetRefs ?? []) {
      addName(ref?.name);
      if (ref?.assetId && isSafeAssetId(ref.assetId)) {
        addName(this.assets?.getRecord(ref.assetId)?.name);
      }
    }
    for (const att of sources.attachments ?? []) {
      if (!att) continue;
      if (att.assetId || att.kind === 'image') {
        addName(att.name);
        if (att.assetId && isSafeAssetId(att.assetId)) {
          addName(this.assets?.getRecord(att.assetId)?.name);
        }
      }
    }
    for (const att of sources.messageAttachments ?? []) {
      if (!att) continue;
      if (att.assetId || att.kind === 'image') {
        addName(att.name);
        if (att.assetId && isSafeAssetId(att.assetId)) {
          addName(this.assets?.getRecord(att.assetId)?.name);
        }
      }
    }
    return [...names];
  }

  private inferRoleHintForAssetRef(
    promptText: string,
    assetId: string | undefined,
    fallbackName: string | undefined,
    allAssetNames: ReadonlyArray<string>,
  ): 'mandatory' | 'reference' {
    const libName = assetId && isSafeAssetId(assetId) ? this.assets?.getRecord(assetId)?.name : undefined;
    return inferAssetRoleHintForAssetNames(promptText, [fallbackName, libName], allAssetNames);
  }

  async materializeLibraryAssetToProject(
    project: StudioProject,
    assetId: string,
    opts?: { countUsage?: boolean; enforceScope?: boolean; roleHint?: 'mandatory' | 'reference' },
  ): Promise<{ uploadedImage: StudioUploadedImage; asset: LibraryAssetRecord; assetRelPath: string; newlyAdded: boolean } | null> {
    if (!isSafeAssetId(assetId)) return null;
    const record = this.assets?.getRecord(assetId) ?? (await getAssetRecordById(assetId));
    if (!record) return null;
    if (opts?.enforceScope && !isAssetVisibleForWiki(record, project.wikiId ?? null)) {
      return null;
    }

    const blobPath = assetBlobAbsPath(record.sha256, record.ext);
    if (!existsSync(blobPath)) return null;

    const assetsDir = studioAssetsDir(project.id);
    await mkdir(assetsDir, { recursive: true });
    const fileName = `lib-${record.id.slice(4)}-${record.sha256.slice(0, 8)}.${record.ext}`;
    const destPath = path.join(assetsDir, fileName);
    const assetRelPath = `assets/${fileName}`;

    const existingDestStat = await stat(destPath).catch(() => null);
    if (!existingDestStat || !existingDestStat.isFile() || existingDestStat.size !== record.sizeBytes) {
      await cloneOrCopyFile(blobPath, destPath);
    }

    const uploadedImages = [...(project.uploadedImages ?? [])];
    let entry = uploadedImages.find(
      (u) =>
        (u.sourceAssetId === record.id && u.sourceAssetSha256 === record.sha256) ||
        u.assetRelPath === assetRelPath,
    );
    const newlyAdded = !entry;
    const isBrandLogo = record.kind === 'logo' && opts?.roleHint !== 'reference';
    if (!entry) {
      entry = {
        id: `img-lib-${record.id.slice(4)}-${record.sha256.slice(0, 6)}`,
        name: record.name,
        assetRelPath,
        isLogo: isBrandLogo,
        sha256: record.sha256,
        ...(record.width !== undefined ? { width: record.width } : {}),
        ...(record.height !== undefined ? { height: record.height } : {}),
        ...(record.visionSummary ? { visionSummary: record.visionSummary } : {}),
        origin: 'library',
        sourceAssetId: record.id,
        sourceAssetSha256: record.sha256,
        assetKind: record.kind,
      };
      uploadedImages.push(entry);
      project.uploadedImages = uploadedImages;
    } else {
      entry.origin = 'library';
      entry.sourceAssetId = record.id;
      entry.sourceAssetSha256 = record.sha256;
      entry.assetKind = record.kind;
      if (isBrandLogo) entry.isLogo = true;
      if (record.width !== undefined && !entry.width) entry.width = record.width;
      if (record.height !== undefined && !entry.height) entry.height = record.height;
      if (record.visionSummary && !entry.visionSummary) entry.visionSummary = record.visionSummary;
    }

    if (newlyAdded && opts?.countUsage !== false) {
      await this.assets?.recordUsage([record.id]).catch(() => {});
    }
    return { uploadedImage: entry, asset: record, assetRelPath, newlyAdded };
  }

  private async materializeInvertedDarkSvgLogo(
    project: StudioProject,
    record: LibraryAssetRecord,
  ): Promise<string | null> {
    if (record.ext !== 'svg' || record.iconColorMode !== 'monochrome' || !record.svgMeta?.isSimpleVector) {
      return null;
    }
    const blobPath = assetBlobAbsPath(record.sha256, 'svg');
    if (!existsSync(blobPath)) return null;
    try {
      const rawSvg = await readFile(blobPath, 'utf8');
      const whiteSvg = invertMonochromeSvgToWhite(rawSvg, '#FFFFFF');
      const fileName = `lib-${record.id.slice(4)}-${record.sha256.slice(0, 8)}-dark.svg`;
      const destPath = path.join(studioAssetsDir(project.id), fileName);
      await mkdir(path.dirname(destPath), { recursive: true });
      const tmp = `${destPath}.${process.pid}-${randomUUID().slice(0, 8)}.tmp`;
      try {
        await writeFile(tmp, whiteSvg, 'utf8');
        await rename(tmp, destPath);
      } catch (err) {
        await rm(tmp, { force: true }).catch(() => {});
        throw err;
      }
      return `assets/${fileName}`;
    } catch {
      return null;
    }
  }

  private async applyBrandDefaultsToProject(
    project: StudioProject,
  ): Promise<{
    light?: { asset: LibraryAssetRecord; relPath: string };
    dark?: { asset: LibraryAssetRecord; relPath: string };
    mutated: boolean;
  }> {
    if (!this.assets || !project.outline || project.kind === 'template') return { mutated: false };
    const defaults = this.assets.getBrandDefaults(project.wikiId);
    const applied: {
      light?: { asset: LibraryAssetRecord; relPath: string };
      dark?: { asset: LibraryAssetRecord; relPath: string };
      mutated: boolean;
    } = { mutated: false };

    if (defaults.light) {
      const lightPrefix = `assets/lib-${defaults.light.id.slice(4)}-`;
      if (!project.outline.logoAsset) {
        const mat = await this.materializeLibraryAssetToProject(project, defaults.light.id);
        if (mat) {
          project.outline.logoAsset = mat.assetRelPath;
          applied.light = { asset: mat.asset, relPath: mat.assetRelPath };
          applied.mutated = true;
        }
      } else if (project.outline.logoAsset.startsWith(lightPrefix)) {
        applied.light = { asset: defaults.light, relPath: project.outline.logoAsset };
      }
    }

    if (defaults.dark) {
      const darkPrefix = `assets/lib-${defaults.dark.id.slice(4)}-`;
      if (!project.outline.logoAssetDark) {
        const mat = await this.materializeLibraryAssetToProject(project, defaults.dark.id);
        if (mat) {
          project.outline.logoAssetDark = mat.assetRelPath;
          applied.dark = { asset: mat.asset, relPath: mat.assetRelPath };
          applied.mutated = true;
        }
      } else if (project.outline.logoAssetDark.startsWith(darkPrefix)) {
        applied.dark = { asset: defaults.dark, relPath: project.outline.logoAssetDark };
      }
    } else if (defaults.light && !project.outline.logoAssetDark) {
      const inverted = await this.materializeInvertedDarkSvgLogo(project, defaults.light);
      if (inverted) {
        project.outline.logoAssetDark = inverted;
        applied.mutated = true;
      }
    }
    return applied;
  }

  async saveUploadedImageToAssets(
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
  ): Promise<{ asset: AssetSummary; duplicated: boolean }> {
    if (!this.assets) {
      throw new Error(tr('资源库服务尚未初始化'));
    }
    const project = this.project;
    if (!project || (expectedStudioId !== undefined && project.id !== expectedStudioId)) {
      throw new Error(tr('当前方案已切换，操作已取消'));
    }
    const targetImg = (project.uploadedImages ?? []).find((u) => u.id === imageId);
    if (!targetImg) {
      throw new Error(tr('找不到指定的已上传图片'));
    }
    const relSegs = normalizeSyncedMediaRelPath(targetImg.assetRelPath)?.split('/');
    const diskPath = relSegs ? safeResolveInside(studioDeckDir(project.id), relSegs) : null;
    if (!diskPath || !existsSync(diskPath)) {
      throw new Error(tr('图片原文件不存在或无法读取'));
    }
    const bytes = await readFile(diskPath);
    const result = await this.assets.ingestBytes(
      {
        name: (opts.name || targetImg.name || path.basename(diskPath)).trim(),
        bytes,
        scope: opts.scope,
        wikiId: opts.scope === 'project' ? (opts.wikiId ?? project.wikiId ?? null) : null,
        kind: opts.kind ?? (targetImg.isLogo ? 'logo' : undefined),
        tags: opts.tags,
        description: opts.description,
        logoVariant: opts.logoVariant,
        iconColorMode: opts.iconColorMode,
      },
      targetImg.visionSummary ? { visionSummary: targetImg.visionSummary } : undefined,
    );

    await this.serializeProjectAssets(project.id, async () => {
      if (this.deletedProjectIds.has(project.id)) return;
      const live = this.project?.id === project.id ? this.project : project;
      const liveImg = (live.uploadedImages ?? []).find((u) => u.id === imageId);
      if (liveImg) {
        liveImg.origin = 'library';
        liveImg.sourceAssetId = result.asset.id;
        liveImg.sourceAssetSha256 = result.asset.sha256;
        liveImg.assetKind = result.asset.kind;
        await saveStudioProject(live);
      }
    });

    this.notify(
      result.duplicated ? 'info' : 'success',
      result.duplicated
        ? tr('资源库中已存在相同素材「{0}」', result.asset.name)
        : tr('已沉淀到资源库：「{0}」', result.asset.name),
    );
    await this.emitChanged();
    return result;
  }

  async attachLibraryAssets(
    assetIds: string[],
    expectedStudioId?: string,
  ): Promise<StudioUploadedImage[]> {
    if (this.refuseWhileRunning()) return [];
    const cleanIds = [...new Set((Array.isArray(assetIds) ? assetIds : []).filter(isSafeAssetId))];
    if (cleanIds.length === 0) return [];
    if (expectedStudioId !== undefined && (!this.project || this.project.id !== expectedStudioId)) {
      throw new Error(tr('当前方案已切换，操作已取消'));
    }
    const targetProject = expectedStudioId !== undefined ? this.project! : await this.ensureProjectForAsset();

    return this.serializeProjectAssets(targetProject.id, async () => {
      if (this.refuseWhileRunning() || this.deletedProjectIds.has(targetProject.id)) return [];
      const project = this.project?.id === targetProject.id ? this.project : targetProject;
      const added: StudioUploadedImage[] = [];
      for (const assetId of cleanIds) {
        const mat = await this.materializeLibraryAssetToProject(project, assetId);
        if (mat) added.push(mat.uploadedImage);
      }
      if (added.length > 0) {
        invalidateStudioAgentSession(project.id);
        await saveStudioProject(project);
        this.notify('success', tr('已从资源库挂载 {0} 项素材到当前方案', added.length));
        await this.emitChanged();
      }
      return added;
    });
  }

  async applyAssetToSlot(
    slotId: string,
    assetId: string,
    expectedStudioId?: string,
  ): Promise<void> {
    if (!isSafeAssetId(assetId)) throw new Error(tr('无效的资源库素材 ID'));
    const initial = this.project;
    if (!initial || !initial.slides.length || this.refuseWhileRunning()) return;
    if (expectedStudioId !== undefined && initial.id !== expectedStudioId) {
      throw new Error(tr('当前方案已切换，操作已取消'));
    }
    const targetProjectId = initial.id;

    await this.serializeProjectAssets(targetProjectId, async () => {
      if (this.deletedProjectIds.has(targetProjectId)) return;
      const project = this.project;
      if (!project || project.id !== targetProjectId || !project.slides.length || this.refuseWhileRunning()) return;

      const slots = await readSlotsWithSidecar(project);
      const slot = slots.find((s) => s.slotId === slotId);
      if (!slot) return;

      const mat = await this.materializeLibraryAssetToProject(project, assetId);
      if (!mat) throw new Error(tr('资源库素材不存在或文件已丢失'));

      const slide = project.slides[slot.slideIndex];
      if (!slide) return;

      const slotSidecar = await readSidecarSlotEntries(project.id, [slotId]);
      this.pushRevision(project, slide, tr('选用资源库素材：{0}', mat.asset.name), { slotSidecar });
      slide.sectionHtml = updateSlotInSectionHtml(slide.sectionHtml, slotId, {
        src: mat.assetRelPath,
        media: null,
        poster: null,
        autoplay: null,
        loop: null,
        muted: null,
        durationSec: null,
        userSource: true,
        transparent: Boolean(mat.asset.hasAlpha),
        assetId: mat.asset.id,
      });
      await clearSidecarSlotDataUrl(project.id, slotId);
      pruneResolvedSlotWarnings(project, [slotId]);
      await writeDeckHtmlFromProject(project);
      await gcUnreferencedProjectAssets(project);
      this.emit('section-updated', {
        studioId: project.id,
        slideIndex: slot.slideIndex,
        sectionHtml: project.slides[slot.slideIndex].sectionHtml,
      });
      this.notify('success', tr('已将「{0}」置入画布', mat.asset.name));
      await this.emitChanged();
    });
  }

  async replaceSlideIcon(
    slideIndex: number,
    target: StudioReplaceSlideIconTarget,
    newAssetId: string,
    expectedStudioId?: string,
  ): Promise<void> {
    const isBuiltin = isBuiltinIconId(newAssetId);
    if (!isBuiltin && !isSafeAssetId(newAssetId)) throw new Error(tr('无效的资源库素材 ID'));
    const initial = this.project;
    if (!initial || !initial.slides.length || this.refuseWhileRunning()) return;
    if (expectedStudioId !== undefined && initial.id !== expectedStudioId) {
      throw new Error(tr('当前方案已切换，操作已取消'));
    }
    if (!Number.isInteger(slideIndex) || slideIndex < 0 || slideIndex >= initial.slides.length) {
      throw new Error(tr('无效的幻灯片页码'));
    }
    const targetProjectId = initial.id;

    await this.serializeProjectAssets(targetProjectId, async () => {
      if (this.deletedProjectIds.has(targetProjectId)) return;
      const project = this.project;
      if (!project || project.id !== targetProjectId || !project.slides.length || this.refuseWhileRunning()) return;

      const slide = project.slides[slideIndex];
      if (!slide) throw new Error(tr('目标幻灯片不存在'));

      let replacedRaw: string;
      let targetName: string;

      if (isBuiltin) {
        const builtinEntry = getBuiltinIconById(newAssetId);
        if (!builtinEntry) {
          throw new Error(tr('内置图标不存在'));
        }
        targetName = uiLocale() === 'en' ? builtinEntry.nameEn : builtinEntry.name;
        replacedRaw = await replaceSlideIconInHtml(slide.sectionHtml, target, builtinEntry);
      } else {
        const visible = await this.resolveVisibleLibraryRecords(project);
        const targetAsset = visible.find((r) => r.id === newAssetId);
        if (!targetAsset) {
          throw new Error(tr('资源库素材不存在或超出当前项目可见范围'));
        }
        targetName = targetAsset.name;
        replacedRaw = await replaceSlideIconInHtml(slide.sectionHtml, target, targetAsset, {
          materializeAsset: (id) =>
            this.materializeLibraryAssetToProject(project, id, { enforceScope: true }),
          getInlineSvg: (id, opts) => this.loadInlineSvgForLibraryRecord(id, opts),
        });

        if (computeSvgTintable(targetAsset)) {
          await this.assets?.recordUsage([targetAsset.id]).catch(() => {});
        }
      }

      const sanitizedHtml = sanitizeSectionHtml(replacedRaw);

      this.pushRevision(project, slide, tr('替换图标：{0}', targetName));
      slide.sectionHtml = sanitizedHtml;
      await writeDeckHtmlFromProject(project);
      await gcUnreferencedProjectAssets(project);
      this.emit('section-updated', {
        studioId: project.id,
        slideIndex,
        sectionHtml: project.slides[slideIndex].sectionHtml,
      });
      this.notify('success', tr('已替换为图标「{0}」', targetName));
      await this.emitChanged();
    });
  }

  async applyAssetAsLogo(assetId: string, expectedStudioId?: string): Promise<void> {
    if (!isSafeAssetId(assetId)) throw new Error(tr('无效的资源库素材 ID'));
    const initial = this.project;
    if (!initial?.outline || this.refuseWhileRunning()) return;
    if (expectedStudioId !== undefined && initial.id !== expectedStudioId) {
      throw new Error(tr('当前方案已切换，操作已取消'));
    }
    const targetProjectId = initial.id;

    await this.serializeProjectAssets(targetProjectId, async () => {
      if (this.deletedProjectIds.has(targetProjectId)) return;
      const project = this.project;
      if (!project?.outline || project.id !== targetProjectId || this.refuseWhileRunning()) return;

      const mat = await this.materializeLibraryAssetToProject(project, assetId);
      if (!mat) throw new Error(tr('资源库素材不存在或文件已丢失'));

      const slot = logoVariantSlot(mat.asset.logoVariant);
      if (slot === 'dark') {
        project.outline.logoAssetDark = mat.assetRelPath;
        if (!project.outline.logoAsset) {
          const pairedLight = this.assets?.getPairedBrandLogo(mat.asset);
          if (pairedLight) {
            const pairedMat = await this.materializeLibraryAssetToProject(project, pairedLight.id);
            if (pairedMat) project.outline.logoAsset = pairedMat.assetRelPath;
          }
        }
      } else {
        project.outline.logoAsset = mat.assetRelPath;
        const pairedDark = this.assets?.getPairedBrandLogo(mat.asset);
        if (pairedDark) {
          const pairedMat = await this.materializeLibraryAssetToProject(project, pairedDark.id);
          project.outline.logoAssetDark = pairedMat ? pairedMat.assetRelPath : undefined;
        } else {
          const inverted = await this.materializeInvertedDarkSvgLogo(project, mat.asset);
          project.outline.logoAssetDark = inverted ?? undefined;
        }
      }

      if (project.slides.length > 0) {
        await writeDeckHtmlFromProject(project);
        this.emitCanvasSync(project);
      } else {
        await saveStudioProject(project);
      }
      await gcUnreferencedProjectAssets(project);
      this.notify(
        'success',
        slot === 'dark'
          ? tr('已设置深底反白 Logo：「{0}」', mat.asset.name)
          : tr('已设置品牌 Logo：「{0}」', mat.asset.name),
      );
      await this.emitChanged();
    });
  }

  private recordProjectReferenceAsset(project: StudioProject, assetId: string, assetRelPath?: string): void {
    const ids = [...(project.referenceAssetIds ?? [])];
    if (isSafeAssetId(assetId)) {
      const nextIds = [assetId, ...ids.filter((id) => id !== assetId)].slice(0, 6);
      project.referenceAssetIds = nextIds;
    }
    if (assetRelPath) {
      const norm = normalizeSyncedMediaRelPath(assetRelPath);
      if (norm) {
        const rels = [...(project.referenceAssetRelPaths ?? [])];
        project.referenceAssetRelPaths = [norm, ...rels.filter((r) => r !== norm)].slice(0, 6);
      }
    }
  }

  resolveProjectReferenceAssetPaths(project?: StudioProject | null): string[] {
    const target = project ?? this.project;
    if (!target) return [];
    const candidates: string[] = [];
    const resolvedAssetIds = new Set<string>();
    const deckRoot = studioDeckDir(target.id);

    for (const rel of target.referenceAssetRelPaths ?? []) {
      const norm = normalizeSyncedMediaRelPath(rel);
      if (!norm) continue;
      const abs = safeResolveInside(deckRoot, norm.split('/'));
      if (abs && existsSync(abs)) {
        candidates.push(abs);
        const parsed = parseLibAssetRelPath(norm);
        if (parsed) resolvedAssetIds.add(parsed.assetId);
        const uploaded = (target.uploadedImages ?? []).find(
          (u) => normalizeSyncedMediaRelPath(u.assetRelPath) === norm,
        );
        if (uploaded?.sourceAssetId) resolvedAssetIds.add(uploaded.sourceAssetId);
      }
    }

    for (const assetId of target.referenceAssetIds ?? []) {
      if (!isSafeAssetId(assetId) || resolvedAssetIds.has(assetId)) continue;
      const uploaded = (target.uploadedImages ?? []).find((u) => u.sourceAssetId === assetId);
      if (uploaded) {
        const norm = normalizeSyncedMediaRelPath(uploaded.assetRelPath);
        const abs = norm ? safeResolveInside(deckRoot, norm.split('/')) : null;
        if (abs && existsSync(abs)) {
          candidates.push(abs);
          resolvedAssetIds.add(assetId);
          continue;
        }
      }
      const rec = this.assets?.getRecord(assetId);
      if (rec) {
        const blob = assetBlobAbsPath(rec.sha256, rec.ext);
        if (existsSync(blob)) {
          candidates.push(blob);
          resolvedAssetIds.add(assetId);
        }
      }
    }

    return resolveValidReferenceBitmaps(candidates, 2);
  }

  // ── Outdated Library Asset Detection & One-Click Sync ───────────────────────

  private async lookupLibraryRecordForSync(assetId: string): Promise<LibraryAssetRecord | null> {
    if (!isSafeAssetId(assetId)) return null;
    return this.assets?.getRecord(assetId) ?? (await getAssetRecordById(assetId));
  }

  private async computeOutdatedAssetsForProject(project: StudioProject): Promise<StudioOutdatedAssetRef[]> {
    interface TrackedAssetRefs {
      assetId: string;
      uploadedShas: Set<string>;
      logoShas: Set<string>;
      slideMediaShas: Map<number, Set<string>>;
      slideInlineSvgMarkers: Map<number, Array<{ stampedSha?: string; geometryFp?: string }>>;
      isLogo: boolean;
      isIcon: boolean;
    }

    const tracked = new Map<string, TrackedAssetRefs>();
    const ensureTracked = (assetId: string): TrackedAssetRefs => {
      let entry = tracked.get(assetId);
      if (!entry) {
        entry = {
          assetId,
          uploadedShas: new Set<string>(),
          logoShas: new Set<string>(),
          slideMediaShas: new Map<number, Set<string>>(),
          slideInlineSvgMarkers: new Map<number, Array<{ stampedSha?: string; geometryFp?: string }>>(),
          isLogo: false,
          isIcon: false,
        };
        tracked.set(assetId, entry);
      }
      return entry;
    };
    const addSlideMediaSha = (entry: TrackedAssetRefs, slideNum: number, sha: string): void => {
      let set = entry.slideMediaShas.get(slideNum);
      if (!set) {
        set = new Set<string>();
        entry.slideMediaShas.set(slideNum, set);
      }
      set.add(sha);
    };
    const addSlideInlineSvgMarker = (
      entry: TrackedAssetRefs,
      slideNum: number,
      marker: { stampedSha?: string; geometryFp?: string },
    ): void => {
      let list = entry.slideInlineSvgMarkers.get(slideNum);
      if (!list) {
        list = [];
        entry.slideInlineSvgMarkers.set(slideNum, list);
      }
      list.push(marker);
    };

    const uploadedByRel = new Map<string, StudioUploadedImage>();
    for (const img of project.uploadedImages ?? []) {
      const normRel = normalizeSyncedMediaRelPath(img.assetRelPath);
      if (normRel) uploadedByRel.set(normRel, img);
      if (img.sourceAssetId && isSafeAssetId(img.sourceAssetId)) {
        const ref = ensureTracked(img.sourceAssetId);
        const parsed = normRel ? parseLibAssetRelPath(normRel) : null;
        ref.uploadedShas.add(img.sourceAssetSha256 || img.sha256 || parsed?.sha8 || '');
        if (img.isLogo) ref.isLogo = true;
      }
    }

    // Check deck chrome logos (light + dark)
    for (const logoPath of [project.outline?.logoAsset, project.outline?.logoAssetDark]) {
      const norm = normalizeSyncedMediaRelPath(logoPath ?? '');
      if (!norm) continue;
      const fromUpload = uploadedByRel.get(norm);
      const parsed = parseLibAssetRelPath(norm);
      if (fromUpload?.sourceAssetId && isSafeAssetId(fromUpload.sourceAssetId)) {
        const ref = ensureTracked(fromUpload.sourceAssetId);
        ref.isLogo = true;
        ref.logoShas.add(fromUpload.sourceAssetSha256 || fromUpload.sha256 || parsed?.sha8 || '');
      } else if (parsed) {
        const ref = ensureTracked(parsed.assetId);
        ref.isLogo = true;
        ref.logoShas.add(parsed.sha8);
      }
    }

    // Cache canonical inline SVG fingerprints per library asset to avoid recomputing across slides
    const currentIconSvgFingerprints = new Map<string, string | null>();
    const getCurrentIconFingerprint = async (rec: LibraryAssetRecord): Promise<string | null> => {
      if (currentIconSvgFingerprints.has(rec.id)) {
        return currentIconSvgFingerprints.get(rec.id) ?? null;
      }
      if (!computeSvgTintable(rec)) {
        currentIconSvgFingerprints.set(rec.id, null);
        return null;
      }
      const inline = await this.loadInlineSvgForLibraryRecord(rec.id, {
        colorMode: 'monochrome',
        stripDimensions: true,
      });
      const fp = inline?.svg ? canonicalSvgGeometryFingerprintFromHtml(inline.svg) : null;
      currentIconSvgFingerprints.set(rec.id, fp);
      return fp;
    };

    for (let idx = 0; idx < (project.slides ?? []).length; idx += 1) {
      const slide = project.slides[idx];
      const slideNum = idx + 1;

      const html = slide?.sectionHtml || '';
      if (html) {
        const frag = parseFragment(html);
        const walk = (parent: DefaultTreeAdapterTypes.ParentNode): void => {
          for (const child of parent.childNodes ?? []) {
            if (!('tagName' in child)) continue;
            const el = child as DefaultTreeAdapterTypes.Element;
            const tag = getXmlLocalName(el.tagName.toLowerCase());
            const srcAttr = getAstAttr(el, 'src')?.trim() || '';

            // Defense against dirty legacy video slots carrying stale data-asset-id (#4)
            if (tag === 'video' || (tag === 'image-slot' && isVideoImageSlotElement(el, srcAttr))) {
              continue;
            }

            const iconAttr = getAstAttr(el, 'data-studio-icon')?.trim() || '';
            const assetIdAttr = getAstAttr(el, 'data-asset-id')?.trim() || '';

            if (iconAttr && isSafeAssetId(iconAttr)) {
              if (tag === 'svg') {
                const ref = ensureTracked(iconAttr);
                ref.isIcon = true;
                const stampedSha = getAstAttr(el, 'data-asset-sha')?.trim() || '';
                addSlideInlineSvgMarker(
                  ref,
                  slideNum,
                  stampedSha ? { stampedSha } : { geometryFp: canonicalSvgGeometryFingerprint(el) },
                );
                continue; // don't descend into svg geometry
              }
              if (tag === 'img') {
                const normSrc = normalizeSyncedMediaRelPath(srcAttr);
                const parsed = normSrc ? parseLibAssetRelPath(normSrc) : null;
                const fromUpload = normSrc ? uploadedByRel.get(normSrc) : undefined;
                const sha =
                  fromUpload?.sourceAssetSha256 ||
                  fromUpload?.sha256 ||
                  (parsed && parsed.assetId === iconAttr ? parsed.sha8 : '') ||
                  '';
                const ref = ensureTracked(iconAttr);
                ref.isIcon = true;
                addSlideMediaSha(ref, slideNum, sha);
                continue;
              }
            }

            const normSrc = normalizeSyncedMediaRelPath(srcAttr);
            const fromUpload = normSrc ? uploadedByRel.get(normSrc) : undefined;
            const parsedFromSrc = normSrc ? parseLibAssetRelPath(normSrc) : null;
            const resolvedAssetId =
              (assetIdAttr && isSafeAssetId(assetIdAttr) ? assetIdAttr : null) ||
              (fromUpload?.sourceAssetId && isSafeAssetId(fromUpload.sourceAssetId) ? fromUpload.sourceAssetId : null) ||
              parsedFromSrc?.assetId ||
              null;

            if (resolvedAssetId) {
              const stampedSha = getAstAttr(el, 'data-asset-sha')?.trim() || '';
              const projSha =
                fromUpload?.sourceAssetSha256 ||
                fromUpload?.sha256 ||
                (parsedFromSrc && parsedFromSrc.assetId === resolvedAssetId ? parsedFromSrc.sha8 : '') ||
                stampedSha ||
                '';
              const ref = ensureTracked(resolvedAssetId);
              addSlideMediaSha(ref, slideNum, projSha);
            }

            walk(el);
          }
        };
        walk(frag);
      }

      // Also inspect structured Showcase blocks so undone or showcase-referenced old lib paths are never missed (#8)
      if (slide?.showcase?.spec) {
        for (const rel of collectShowcaseImageRelPaths(slide.showcase.spec)) {
          const fromUpload = uploadedByRel.get(rel);
          const parsed = parseLibAssetRelPath(rel);
          const resolvedAssetId =
            (fromUpload?.sourceAssetId && isSafeAssetId(fromUpload.sourceAssetId) ? fromUpload.sourceAssetId : null) ||
            parsed?.assetId ||
            null;
          if (!resolvedAssetId) continue;
          const projSha =
            fromUpload?.sourceAssetSha256 ||
            fromUpload?.sha256 ||
            (parsed && parsed.assetId === resolvedAssetId ? parsed.sha8 : '') ||
            '';
          const ref = ensureTracked(resolvedAssetId);
          addSlideMediaSha(ref, slideNum, projSha);
        }
      }
    }

    const outdated: StudioOutdatedAssetRef[] = [];
    for (const entry of tracked.values()) {
      const rec = await this.lookupLibraryRecordForSync(entry.assetId);
      if (!rec) continue; // deleted library asset -> Copy-on-Use keeps historical deck untouched

      const staleSlides = new Set<number>();
      let firstStaleSha = '';

      for (const [slideNum, shas] of entry.slideMediaShas.entries()) {
        for (const sha of shas) {
          if (!isLibraryShaUpToDate(sha, rec.sha256)) {
            staleSlides.add(slideNum);
            if (!firstStaleSha && sha) firstStaleSha = sha;
          }
        }
      }

      if (entry.slideInlineSvgMarkers.size > 0) {
        let currentFp: string | null | undefined;
        for (const [slideNum, markers] of entry.slideInlineSvgMarkers.entries()) {
          for (const marker of markers) {
            if (marker.stampedSha) {
              if (!isLibraryShaUpToDate(marker.stampedSha, rec.sha256)) {
                staleSlides.add(slideNum);
                if (!firstStaleSha) firstStaleSha = marker.stampedSha;
              }
            } else {
              if (currentFp === undefined) {
                currentFp = await getCurrentIconFingerprint(rec);
              }
              if (!currentFp || marker.geometryFp !== currentFp) {
                staleSlides.add(slideNum);
                if (!firstStaleSha) firstStaleSha = marker.geometryFp || 'inline-svg-outdated';
              }
            }
          }
        }
      }

      let logoOutdated = false;
      for (const sha of entry.logoShas) {
        if (!isLibraryShaUpToDate(sha, rec.sha256)) {
          logoOutdated = true;
          if (!firstStaleSha && sha) firstStaleSha = sha;
        }
      }

      let uploadedOutdated = false;
      for (const sha of entry.uploadedShas) {
        if (!isLibraryShaUpToDate(sha, rec.sha256)) {
          uploadedOutdated = true;
          if (!firstStaleSha && sha) firstStaleSha = sha;
        }
      }

      if (staleSlides.size === 0 && !logoOutdated && !uploadedOutdated) continue;

      outdated.push({
        assetId: rec.id,
        assetName: rec.name,
        kind: rec.kind,
        currentSha256: rec.sha256,
        projectSha256: firstStaleSha || 'unknown',
        slideNumbers: [...staleSlides].sort((a, b) => a - b),
        isLogo: entry.isLogo || rec.kind === 'logo',
        isIcon: entry.isIcon || rec.kind === 'icon',
      });
    }

    return outdated.sort((a, b) => {
      if (a.isLogo !== b.isLogo) return a.isLogo ? -1 : 1;
      const aFirst = a.slideNumbers[0] ?? Number.MAX_SAFE_INTEGER;
      const bFirst = b.slideNumbers[0] ?? Number.MAX_SAFE_INTEGER;
      if (aFirst !== bFirst) return aFirst - bFirst;
      return a.assetName.localeCompare(b.assetName);
    });
  }

  async checkOutdatedLibraryAssets(expectedStudioId?: string): Promise<StudioOutdatedAssetRef[]> {
    const project = this.project;
    if (expectedStudioId !== undefined && (!project || project.id !== expectedStudioId)) {
      throw new Error(tr('当前方案已切换，操作已取消'));
    }
    if (!project) return [];
    return this.computeOutdatedAssetsForProject(project);
  }

  async syncOutdatedLibraryAssets(
    assetIds?: string[],
    expectedStudioId?: string,
  ): Promise<StudioSyncAssetsResult> {
    const initial = this.project;
    if (!initial || this.refuseWhileRunning()) {
      return { syncedAssetIds: [], updatedSlides: [], updatedLogos: false };
    }
    if (expectedStudioId !== undefined && initial.id !== expectedStudioId) {
      throw new Error(tr('当前方案已切换，操作已取消'));
    }
    const targetProjectId = initial.id;

    return this.serializeProjectAssets(targetProjectId, async () => {
      if (this.deletedProjectIds.has(targetProjectId)) {
        return { syncedAssetIds: [], updatedSlides: [], updatedLogos: false };
      }
      const project = this.project;
      if (!project || project.id !== targetProjectId || this.refuseWhileRunning()) {
        return { syncedAssetIds: [], updatedSlides: [], updatedLogos: false };
      }

      const outdated = await this.computeOutdatedAssetsForProject(project);
      const filterSet =
        Array.isArray(assetIds) && assetIds.length > 0
          ? new Set(assetIds.filter(isSafeAssetId))
          : null;
      const targets = filterSet
        ? outdated.filter((o) => filterSet.has(o.assetId))
        : outdated;

      if (targets.length === 0) {
        return { syncedAssetIds: [], updatedSlides: [], updatedLogos: false };
      }

      // Scan all slides' HTML & Showcase specs for historical `assets/lib-*` paths so undone slides
      // whose old paths are no longer in `project.uploadedImages` still map cleanly during re-sync (#8).
      const slideRelPathsByAssetId = new Map<string, Set<string>>();
      const addSlideRelPath = (assetId: string, relPath: string): void => {
        let set = slideRelPathsByAssetId.get(assetId);
        if (!set) {
          set = new Set<string>();
          slideRelPathsByAssetId.set(assetId, set);
        }
        set.add(relPath);
      };
      for (const slide of project.slides ?? []) {
        if (slide?.sectionHtml) {
          const frag = parseFragment(slide.sectionHtml);
          const scan = (parent: DefaultTreeAdapterTypes.ParentNode): void => {
            for (const child of parent.childNodes ?? []) {
              if (!('tagName' in child)) continue;
              const el = child as DefaultTreeAdapterTypes.Element;
              const tag = getXmlLocalName(el.tagName.toLowerCase());
              const rawSrc = getAstAttr(el, 'src')?.trim() || '';
              if (tag === 'video' || (tag === 'image-slot' && isVideoImageSlotElement(el, rawSrc))) {
                continue;
              }
              const normSrc = normalizeSyncedMediaRelPath(rawSrc);
              if (normSrc && !isVideoAssetSrc(normSrc)) {
                const parsed = parseLibAssetRelPath(normSrc);
                if (parsed) addSlideRelPath(parsed.assetId, normSrc);
                const assetIdAttr = getAstAttr(el, 'data-asset-id')?.trim() || '';
                if (assetIdAttr && isSafeAssetId(assetIdAttr)) {
                  addSlideRelPath(assetIdAttr, normSrc);
                }
              }
              scan(el);
            }
          };
          scan(frag);
        }
        if (slide?.showcase?.spec) {
          for (const rel of collectShowcaseImageRelPaths(slide.showcase.spec)) {
            const parsed = parseLibAssetRelPath(rel);
            if (parsed) addSlideRelPath(parsed.assetId, rel);
          }
        }
      }

      interface SyncTargetPlan {
        ref: StudioOutdatedAssetRef;
        record: LibraryAssetRecord;
        oldRelPaths: Set<string>;
        newRelPath?: string;
        inlineSvg?: AssetInlineSvgResult | null;
      }

      const plans = new Map<string, SyncTargetPlan>();
      const skippedAssetIds: string[] = [];
      let updatedLogos = false;

      for (const ref of targets) {
        const rec = await this.lookupLibraryRecordForSync(ref.assetId);
        if (!rec) {
          skippedAssetIds.push(ref.assetId);
          continue;
        }

        const oldRelPaths = new Set<string>();
        for (const img of project.uploadedImages ?? []) {
          if (img.sourceAssetId === rec.id) {
            const norm = normalizeSyncedMediaRelPath(img.assetRelPath);
            if (norm) oldRelPaths.add(norm);
          }
        }
        for (const rel of slideRelPathsByAssetId.get(rec.id) ?? []) {
          oldRelPaths.add(rel);
        }
        const logoNorm = normalizeSyncedMediaRelPath(project.outline?.logoAsset ?? '');
        const logoDarkNorm = normalizeSyncedMediaRelPath(project.outline?.logoAssetDark ?? '');
        const logoParsed = logoNorm ? parseLibAssetRelPath(logoNorm) : null;
        const logoDarkParsed = logoDarkNorm ? parseLibAssetRelPath(logoDarkNorm) : null;
        if (logoNorm && (oldRelPaths.has(logoNorm) || logoParsed?.assetId === rec.id)) {
          oldRelPaths.add(logoNorm);
        }
        if (logoDarkNorm && (oldRelPaths.has(logoDarkNorm) || logoDarkParsed?.assetId === rec.id)) {
          oldRelPaths.add(logoDarkNorm);
        }

        const isTintableSvg = computeSvgTintable(rec);
        const needsFileMaterialize =
          oldRelPaths.size > 0 ||
          ref.isLogo ||
          !ref.isIcon ||
          !isTintableSvg;

        let newRelPath: string | undefined;
        if (needsFileMaterialize) {
          const isBoundOutlineLogo =
            Boolean(logoNorm && (oldRelPaths.has(logoNorm) || logoParsed?.assetId === rec.id)) ||
            Boolean(logoDarkNorm && (oldRelPaths.has(logoDarkNorm) || logoDarkParsed?.assetId === rec.id));
          const existingMarkedAsLogo = (project.uploadedImages ?? []).some(
            (u) => u.sourceAssetId === rec.id && u.isLogo,
          );
          const isReferenceOnlyLogo =
            rec.kind === 'logo' &&
            !isBoundOutlineLogo &&
            !existingMarkedAsLogo &&
            Boolean(project.referenceAssetIds?.includes(rec.id));
          const mat = await this.materializeLibraryAssetToProject(project, rec.id, {
            countUsage: false,
            ...(isReferenceOnlyLogo ? { roleHint: 'reference' as const } : {}),
          });
          if (!mat) {
            skippedAssetIds.push(rec.id);
            continue;
          }
          newRelPath = mat.assetRelPath;
          // Remove superseded uploadedImages entries for the same sourceAssetId
          project.uploadedImages = (project.uploadedImages ?? []).filter(
            (u) => !(u.sourceAssetId === rec.id && u.sourceAssetSha256 !== rec.sha256),
          );
        }

        // Update deck chrome logos only when a logo path actually changes
        if (project.outline && newRelPath) {
          if (logoNorm && (oldRelPaths.has(logoNorm) || logoParsed?.assetId === rec.id)) {
            if (logoNorm !== newRelPath) {
              project.outline.logoAsset = newRelPath;
              updatedLogos = true;
            }
            if (logoDarkNorm && logoDarkParsed?.assetId === rec.id && logoDarkParsed.isInvertedDark) {
              const expectedDarkRel = `assets/lib-${rec.id.slice(4)}-${rec.sha256.slice(0, 8)}-dark.svg`;
              if (logoDarkNorm !== expectedDarkRel) {
                const inverted = await this.materializeInvertedDarkSvgLogo(project, rec);
                project.outline.logoAssetDark = inverted ?? undefined;
                updatedLogos = true;
              }
            }
          }
          if (
            logoDarkNorm &&
            logoDarkNorm !== newRelPath &&
            (oldRelPaths.has(logoDarkNorm) || logoDarkParsed?.assetId === rec.id) &&
            !logoDarkParsed?.isInvertedDark
          ) {
            project.outline.logoAssetDark = newRelPath;
            updatedLogos = true;
          }
        }

        // Update persisted referenceAssetRelPaths if this asset was also a style reference
        if (newRelPath && project.referenceAssetRelPaths?.length) {
          project.referenceAssetRelPaths = project.referenceAssetRelPaths.map((r) =>
            oldRelPaths.has(r) ? newRelPath! : r,
          );
        }

        const inlineSvg = isTintableSvg
          ? await this.loadInlineSvgForLibraryRecord(rec.id, {
              colorMode: 'monochrome',
              stripDimensions: true,
            })
          : null;

        plans.set(rec.id, {
          ref,
          record: rec,
          oldRelPaths,
          newRelPath,
          inlineSvg,
        });
      }

      if (plans.size === 0) {
        return {
          syncedAssetIds: [],
          updatedSlides: [],
          updatedLogos: false,
          ...(skippedAssetIds.length > 0 ? { skippedAssetIds } : {}),
        };
      }

      const oldPathToPlan = new Map<string, SyncTargetPlan>();
      for (const plan of plans.values()) {
        for (const oldRel of plan.oldRelPaths) {
          if (oldRel !== plan.newRelPath) {
            oldPathToPlan.set(oldRel, plan);
          }
        }
      }

      const matchPlanForShowcaseMedia = (
        rawPath: string | undefined,
        mediaType?: 'image' | 'video',
      ): SyncTargetPlan | undefined => {
        if (!rawPath) return undefined;
        if (mediaType === 'video' || isVideoAsset(rawPath, mediaType) || isVideoAssetSrc(rawPath)) {
          return undefined;
        }
        const norm = normalizeSyncedMediaRelPath(rawPath);
        if (!norm) return undefined;
        const byOld = oldPathToPlan.get(norm);
        if (byOld) return byOld;
        const parsed = parseLibAssetRelPath(norm);
        return parsed ? plans.get(parsed.assetId) : undefined;
      };

      const updatedSlides: number[] = [];
      const syncedNames = [...plans.values()].map((p) => p.record.name).slice(0, 3);
      const revReason = tr('同步资源库更新：{0}{1}', syncedNames.join(tr('、')), plans.size > 3 ? (' ' + tr('等 {0} 项', plans.size)) : '');

      for (let idx = 0; idx < (project.slides ?? []).length; idx += 1) {
        const slide = project.slides[idx];
        if (!slide?.sectionHtml) continue;

        const wasShowcaseReady =
          Boolean(slide.showcase) &&
          validateShowcaseComposition(slide, project)?.status === 'ready';

        const frag = parseFragment(slide.sectionHtml);
        let slideMutated = false;

        const transform = (parent: DefaultTreeAdapterTypes.ParentNode): void => {
          for (let i = 0; i < (parent.childNodes?.length ?? 0); i += 1) {
            const child = parent.childNodes[i];
            if (!('tagName' in child)) continue;
            const el = child as DefaultTreeAdapterTypes.Element;
            const tag = getXmlLocalName(el.tagName.toLowerCase());
            const rawSrc = getAstAttr(el, 'src')?.trim() || '';

            // Never overwrite video slots even if legacy dirty HTML kept a stale data-asset-id (#4)
            if (tag === 'video' || (tag === 'image-slot' && isVideoImageSlotElement(el, rawSrc))) {
              continue;
            }

            const iconAttr = getAstAttr(el, 'data-studio-icon')?.trim() || '';

            // 1. Inline icon (<svg data-studio-icon="..."> or <img data-studio-icon="...">)
            if (iconAttr && plans.has(iconAttr)) {
              const plan = plans.get(iconAttr)!;
              const stampedSha = getAstAttr(el, 'data-asset-sha')?.trim() || '';
              const alreadyUpToDate =
                (tag === 'svg' &&
                  Boolean(plan.inlineSvg?.svgTintable) &&
                  isLibraryShaUpToDate(stampedSha, plan.record.sha256)) ||
                (tag === 'img' &&
                  !plan.inlineSvg?.svgTintable &&
                  Boolean(plan.newRelPath) &&
                  rawSrc === plan.newRelPath);
              if (alreadyUpToDate) {
                continue;
              }
              const replacement = buildSyncedIconReplacementNode(el, plan.record, plan.inlineSvg, plan.newRelPath);
              if (replacement) {
                replacement.parentNode = parent;
                parent.childNodes.splice(i, 1, replacement);
                slideMutated = true;
                continue;
              }
            }

            // 2. Materialized image / image-slot referencing old path or data-asset-id
            const assetIdAttr = getAstAttr(el, 'data-asset-id')?.trim() || '';
            const normSrc = normalizeSyncedMediaRelPath(rawSrc);
            const parsedSrc = normSrc ? parseLibAssetRelPath(normSrc) : null;
            const matchedPlan =
              (assetIdAttr && plans.get(assetIdAttr)) ||
              (normSrc && oldPathToPlan.get(normSrc)) ||
              (parsedSrc && plans.get(parsedSrc.assetId)) ||
              undefined;

            if (matchedPlan && matchedPlan.newRelPath && (tag === 'img' || tag === 'image-slot')) {
              if (rawSrc !== matchedPlan.newRelPath) {
                setAstAttr(el, 'src', matchedPlan.newRelPath);
                setAstAttr(el, 'data-asset-id', matchedPlan.record.id);
                if (tag === 'image-slot') {
                  if (matchedPlan.record.hasAlpha || matchedPlan.record.ext === 'svg') {
                    setAstAttr(el, 'transparent', '');
                  } else {
                    removeAstAttr(el, 'transparent');
                  }
                }
                slideMutated = true;
              }
            }

            transform(el);
          }
        };

        transform(frag);

        // Prepare updated Showcase spec WITHOUT mutating slide.showcase before pushRevision (#3)
        const showcaseSync = slide.showcase
          ? syncShowcaseSpecWithPlans(slide.showcase.spec, matchPlanForShowcaseMedia)
          : null;
        const showcaseSpecMutated = Boolean(showcaseSync?.mutated);

        if (slideMutated || showcaseSpecMutated) {
          // Record undo snapshot BEFORE mutating slide.showcase or slide.sectionHtml (#3)
          this.pushRevision(project, slide, revReason);

          const transformedHtml = slideMutated
            ? sanitizeSectionHtml(serialize(frag))
            : slide.sectionHtml;

          if (slide.showcase && showcaseSync && showcaseSpecMutated) {
            if (wasShowcaseReady) {
              let compiled: { sectionHtml: string; showcase: StudioShowcaseComposition } | null = null;
              try {
                const shellHtml = extractShowcaseShellHtml(transformedHtml);
                const page = buildShowcasePageForSlide(project, slide, idx, {
                  spec: showcaseSync.nextSpec,
                  title: slide.title,
                  conclusion: slide.conclusion,
                  shellHtml,
                });
                compiled = compileShowcasePage(page);
              } catch (err) {
                console.warn(
                  '[studio] showcase recompile during asset sync fell back to DOM key resync:',
                  errorMessage(err),
                );
              }

              if (compiled) {
                slide.sectionHtml = compiled.sectionHtml;
                slide.showcase = compiled.showcase;
              } else {
                const nextSpecKey = showcaseDigest(showcaseSync.nextSpec);
                const nextRevision = slide.showcase.revision;
                const nextEditKey = showcaseEditKey(nextRevision, nextSpecKey, slide.showcase.themeKey);
                updateShowcaseRootTransientAttrs(frag, nextRevision, nextEditKey);
                const fallbackHtml = sanitizeSectionHtml(serialize(frag));
                slide.sectionHtml = fallbackHtml;
                slide.showcase = resyncShowcaseDomKeys(
                  {
                    ...slide.showcase,
                    revision: nextRevision,
                    specKey: nextSpecKey,
                    spec: showcaseSync.nextSpec,
                  },
                  fallbackHtml,
                );
              }
            } else {
              slide.sectionHtml = transformedHtml;
              slide.showcase = {
                ...structuredClone(slide.showcase),
                spec: showcaseSync.nextSpec,
              };
            }
          } else {
            slide.sectionHtml = transformedHtml;
          }

          updatedSlides.push(idx + 1);
        }
      }

      if (project.slides.length > 0) {
        await writeDeckHtmlFromProject(project);
        if (updatedLogos) {
          this.emitCanvasSync(project);
        } else {
          for (const slideNum of updatedSlides) {
            const sIdx = slideNum - 1;
            this.emit('section-updated', {
              studioId: project.id,
              slideIndex: sIdx,
              sectionHtml: project.slides[sIdx].sectionHtml,
            });
          }
        }
      } else {
        await saveStudioProject(project);
      }

      await gcUnreferencedProjectAssets(project);
      const syncedAssetIds = [...plans.keys()];
      this.notify(
        'success',
        tr('已同步 {0} 项更新后的资源库素材{1}', syncedAssetIds.length, updatedSlides.length > 0 ? tr('（涉及第 {0} 页）', updatedSlides.join(tr('、'))) : ''),
      );
      await this.emitChanged();

      return {
        syncedAssetIds,
        updatedSlides,
        updatedLogos,
        ...(skippedAssetIds.length > 0 ? { skippedAssetIds } : {}),
      };
    });
  }

  // ── Image Center (Batch & Per-Slot Generation + Local Upload) ───────────────

  private async runSlotImageBatch(
    project: StudioProject,
    slotIds: string[] | undefined,
    force: boolean,
    signal: AbortSignal,
  ): Promise<{ generated: number; skippedUser: number }> {
    if (project.slides.length === 0) {
      return { generated: 0, skippedUser: 0 };
    }

    this.setProgress({
      stage: 'imaging',
      label: tr('正在测量画布配图槽位尺寸…'),
      done: 0,
      total: 1,
    });

    await this.ensureLiveDeckHtmlSynced(project);
    const { slotSizes } = await inspectStudioDeck(project.id, { signal });
    const allSlots = await readSlotsWithSidecar(project);
    const skippedUser = allSlots.filter((s) => s.userSource && !s.src).length;

    const explicitSet = slotIds && slotIds.length > 0 ? new Set(slotIds) : null;
    const targets = allSlots.filter((s) => {
      if (s.media === 'video') return false;
      if (explicitSet) return explicitSet.has(s.slotId);
      // Batch run: strictly skip data-source="user" real evidence slots and already-filled slots (unless force)
      if (s.userSource) return false;
      if (!s.prompt.trim()) return false;
      if (s.src && !force) return false;
      return true;
    });

    if (targets.length === 0) {
      return { generated: 0, skippedUser };
    }

    let done = 0;
    let failed = 0;
    let firstError: unknown = null;
    this.setProgress({
      stage: 'imaging',
      label: tr('正在生成配图并按槽位居中裁切（0 / {0}）…', targets.length),
      done: 0,
      total: targets.length,
    });

    // Codex CLI scans shared ~/.codex/generated_images by mtime, so serialize Codex jobs to prevent image stealing.
    // Other providers can safely run 2 concurrent image generations while serializing deck/sidecar commits.
    const poolConcurrency = imageGenSettings().provider === 'codex' ? 1 : 2;
    let commitChain: Promise<void> = Promise.resolve();
    const serializeSlotCommit = (fn: () => Promise<void>) => {
      const next = commitChain.catch(() => {}).then(fn);
      commitChain = next.catch(() => {});
      return next;
    };

    const referenceAssetPaths = this.resolveProjectReferenceAssetPaths(project);

    await runPool(
      targets,
      poolConcurrency,
      async (slot) => {
        if (signal.aborted) return;
        const box = slotSizes[slot.slotId];
        const ratio = box && box.w > 0 && box.h > 0 ? box.w / box.h : undefined;
        const fileName = `${slot.slotId.replace(/[^A-Za-z0-9_-]/g, '-')}-${Date.now().toString(36).slice(-4)}-${randomUUID().slice(0, 4)}.jpg`;
        const outPath = path.join(studioAssetsDir(project.id), fileName);
        const relSrc = `assets/${fileName}`;

        try {
          await generateSlotImage({
            prompt: slot.prompt || slot.placeholder,
            styleId: project.outline?.styleId,
            outPath,
            cropRatio: ratio,
            ...(referenceAssetPaths.length > 0 ? { referenceAssetPaths } : {}),
            signal,
          });
        } catch (err) {
          if (signal.aborted || isAbortError(err)) throw err;
          failed += 1;
          if (!firstError) firstError = err;
          console.warn(`[studio] slot image generation failed (${slot.slotId}):`, errorMessage(err));
          return;
        }

        await serializeSlotCommit(async () => {
          if (signal.aborted) return;
          const slide = project.slides[slot.slideIndex];
          if (slide) {
            slide.sectionHtml = updateSlotInSectionHtml(slide.sectionHtml, slot.slotId, {
              src: relSrc,
              media: null,
              poster: null,
              autoplay: null,
              loop: null,
              muted: null,
              durationSec: null,
              transparent: null,
              assetId: null,
            });
            await this.serializeProjectAssets(project.id, () => clearSidecarSlotDataUrl(project.id, slot.slotId));
            pruneResolvedSlotWarnings(project, [slot.slotId]);
            await writeDeckHtmlFromProject(project);
            this.emit('section-updated', {
              studioId: project.id,
              slideIndex: slot.slideIndex,
              sectionHtml: project.slides[slot.slideIndex].sectionHtml,
            });
          }

          done += 1;
          this.setProgress({
            stage: 'imaging',
            label: tr('正在生成配图（{0} / {1}）…', done, targets.length),
            done,
            total: targets.length,
          });
          this.scheduleChanged();
        });
      },
      () => signal.aborted,
      { continueOnError: true },
    );

    if (done === 0 && failed > 0 && firstError && !signal.aborted) {
      throw firstError;
    }
    if (done > 0 && failed > 0 && !signal.aborted) {
      this.notify('warning', tr('已完成 {0} 张配图，另有 {1} 张生成失败，可针对失败槽位单独重试', done, failed));
    }

    if (done > 0 && !signal.aborted) {
      await this.serializeProjectAssets(project.id, () => gcUnreferencedProjectAssets(project));
    }

    return { generated: done, skippedUser };
  }

  async generateImages(slotIds?: string[], force = false): Promise<void> {
    const project = this.project;
    if (!project || project.slides.length === 0) return;

    await this.exclusive(async (signal) => {
      const { generated, skippedUser } = await this.runSlotImageBatch(project, slotIds, force, signal);
      if (signal.aborted) return;
      if (generated === 0) {
        this.notify(
          'info',
          skippedUser > 0
            ? tr('没有待生成的 AI 插画槽位（另有 {0} 处真实截图槽位需手动上传图片）', skippedUser)
            : tr('所有配图槽位均已就绪'),
        );
      } else {
        this.notify('success', tr('已完成 {0} 张配图生成与裁切', generated));
      }
    });
  }

  async setLocalSlotImage(slotId: string, srcFilePath: string): Promise<void> {
    const initial = this.project;
    if (!initial || !initial.slides.length || this.refuseWhileRunning()) return;
    const targetProjectId = initial.id;
    await this.serializeProjectAssets(targetProjectId, async () => {
      if (this.deletedProjectIds.has(targetProjectId)) return;
      const project = this.project;
      if (!project || project.id !== targetProjectId || !project.slides.length || this.refuseWhileRunning()) return;
      const slots = await readSlotsWithSidecar(project);
      const slot = slots.find((s) => s.slotId === slotId);
      if (!slot) return;

      const rawExt = path.extname(srcFilePath).toLowerCase();
      const ext = ['.svg', '.png', '.webp', '.jpg', '.jpeg', '.gif', '.avif'].includes(rawExt)
        ? rawExt
        : '.jpg';
      const fileName = `${slotId.replace(/[^A-Za-z0-9_-]/g, '-')}-user-${Date.now().toString(36).slice(-4)}${ext}`;
      const outPath = path.join(studioAssetsDir(project.id), fileName);
      await copyLocalImageToAsset(srcFilePath, outPath);

      const relSrc = `assets/${fileName}`;
      const slide = project.slides[slot.slideIndex];
      if (slide) {
        const slotSidecar = await readSidecarSlotEntries(project.id, [slotId]);
        this.pushRevision(project, slide, tr('上传本地配图：{0}', slot.placeholder), { slotSidecar });
        slide.sectionHtml = updateSlotInSectionHtml(slide.sectionHtml, slotId, {
          src: relSrc,
          media: null,
          poster: null,
          autoplay: null,
          loop: null,
          muted: null,
          durationSec: null,
          transparent: null,
          assetId: null,
        });
        await clearSidecarSlotDataUrl(project.id, slotId);
        pruneResolvedSlotWarnings(project, [slotId]);
        await writeDeckHtmlFromProject(project);
        await gcUnreferencedProjectAssets(project);
        this.emit('section-updated', {
          studioId: project.id,
          slideIndex: slot.slideIndex,
          sectionHtml: project.slides[slot.slideIndex].sectionHtml,
        });
        this.notify('success', tr('本地配图已置入，双击图片可拖拽调整构图'));
        await this.emitChanged();
      }
    });
  }

  async stageSlotVideo(
    slotId: string,
    srcFilePath: string,
  ): Promise<{ projectId: string; slotId: string; src: string; copiedFresh: boolean } | null> {
    const project = this.project;
    if (!project || !project.slides.length || this.refuseWhileRunning()) return null;
    if (project.kind === 'template') {
      throw new Error(tr('模板设计项目暂不支持置入视频，请在具体演示方案中插入视频'));
    }
    const slots = await readSlotsWithSidecar(project);
    const slot = slots.find((s) => s.slotId === slotId);
    if (!slot) return null;

    const ext = path.extname(srcFilePath).toLowerCase();
    if (!STUDIO_VIDEO_EXTS.has(ext)) {
      throw new Error(tr('暂仅支持 .mp4 / .webm / .mov / .m4v 格式视频'));
    }
    const info = await stat(srcFilePath).catch(() => null);
    if (!info || !info.isFile()) {
      throw new Error(tr('找不到所选视频文件'));
    }
    if (info.size <= 0) {
      throw new Error(tr('所选视频文件为空'));
    }
    if (info.size > MAX_STUDIO_VIDEO_BYTES) {
      throw new Error(tr('单个视频不能超过 300 MB，请适当压缩后再置入'));
    }

    const digest = (await hashFileSha256(srcFilePath)).slice(0, 16);
    const fileName = `video-${digest}${ext}`;
    const assetsDir = studioAssetsDir(project.id);
    const outPath = path.join(assetsDir, fileName);
    const copiedFresh = await ensureContentAddressedVideoFile(
      { filePath: srcFilePath, expectedSize: info.size },
      outPath,
    );

    return { projectId: project.id, slotId, src: `assets/${fileName}`, copiedFresh };
  }

  async stageSlotVideoBytes(
    slotId: string,
    fileNameRaw: string,
    bytes: Uint8Array,
  ): Promise<{ projectId: string; slotId: string; src: string; copiedFresh: boolean } | null> {
    const project = this.project;
    if (!project || !project.slides.length || this.refuseWhileRunning()) return null;
    if (project.kind === 'template') {
      throw new Error(tr('模板设计项目暂不支持置入视频，请在具体演示方案中插入视频'));
    }
    const slots = await readSlotsWithSidecar(project);
    const slot = slots.find((s) => s.slotId === slotId);
    if (!slot) return null;

    const ext = path.extname(fileNameRaw || '').toLowerCase();
    if (!STUDIO_VIDEO_EXTS.has(ext)) {
      throw new Error(tr('暂仅支持 .mp4 / .webm / .mov / .m4v 格式视频'));
    }
    const buf = Buffer.from(bytes);
    if (buf.length <= 0) {
      throw new Error(tr('所选视频文件为空'));
    }
    if (buf.length > MAX_STUDIO_VIDEO_BYTES) {
      throw new Error(tr('单个视频不能超过 300 MB，请适当压缩后再置入'));
    }

    const digest = createHash('sha256').update(buf).digest('hex').slice(0, 16);
    const fileName = `video-${digest}${ext}`;
    const assetsDir = studioAssetsDir(project.id);
    const outPath = path.join(assetsDir, fileName);
    const copiedFresh = await ensureContentAddressedVideoFile({ buffer: buf }, outPath);

    return { projectId: project.id, slotId, src: `assets/${fileName}`, copiedFresh };
  }

  async discardStagedSlotVideo(projectId: string, relSrc: string, copiedFresh: boolean): Promise<void> {
    if (!copiedFresh || !isSafeStudioId(projectId)) return;
    if (!/^assets\/video-[a-f0-9]{16}\.(?:mp4|m4v|webm|mov)$/i.test(relSrc)) return;
    const project = this.project?.id === projectId ? this.project : await loadStudioProject(projectId);
    if (project && project.slides.some((s) => s.sectionHtml.includes(relSrc))) {
      return;
    }
    const target = path.join(studioDeckDir(projectId), relSrc);
    await rm(target, { force: true }).catch(() => {});
  }

  async commitSlotVideo(
    slotId: string,
    expectedProjectId: string,
    relSrc: string,
    posterDataUrl?: string,
    durationSec?: number,
  ): Promise<boolean> {
    const initial = this.project;
    if (!initial || initial.id !== expectedProjectId || !initial.slides.length || this.refuseWhileRunning()) {
      return false;
    }
    if (initial.kind === 'template') {
      throw new Error(tr('模板设计项目暂不支持置入视频，请在具体演示方案中插入视频'));
    }
    if (!/^assets\/video-[a-f0-9]{16}\.(?:mp4|m4v|webm|mov)$/i.test(relSrc)) {
      return false;
    }
    return this.serializeProjectAssets(expectedProjectId, async () => {
      const project = this.project;
      if (!project || project.id !== expectedProjectId || !project.slides.length || this.refuseWhileRunning()) {
        return false;
      }
      const videoFullPath = path.join(studioDeckDir(project.id), relSrc);
      if (!existsSync(videoFullPath)) {
        return false;
      }

      const slots = await readSlotsWithSidecar(project);
      const slot = slots.find((s) => s.slotId === slotId);
      if (!slot) return false;
      const slide = project.slides[slot.slideIndex];
      if (!slide) return false;

      const relPoster = posterDataUrl
        ? await writePosterDataUrlAsset(project.id, relSrc, slotId, posterDataUrl)
        : null;

      const slotSidecar = await readSidecarSlotEntries(project.id, [slotId]);
      this.pushRevision(project, slide, tr('置入演示视频：{0}', slot.placeholder), { slotSidecar });
      slide.sectionHtml = updateSlotInSectionHtml(slide.sectionHtml, slotId, {
        src: relSrc,
        media: 'video',
        autoplay: true,
        loop: false,
        muted: false,
        fit: 'contain',
        poster: relPoster,
        durationSec: typeof durationSec === 'number' && Number.isFinite(durationSec) && durationSec > 0 ? durationSec : null,
        transparent: null,
        assetId: null,
      });
      await clearSidecarSlotDataUrl(project.id, slotId);
      await writeDeckHtmlFromProject(project);
      this.emit('section-updated', {
        studioId: project.id,
        slideIndex: slot.slideIndex,
        sectionHtml: project.slides[slot.slideIndex].sectionHtml,
      });
      this.notify('success', tr('演示视频已置入（放映翻入时自动有声播放）'));
      await this.emitChanged();
      return true;
    });
  }

  async setLocalSlotVideo(
    slotId: string,
    srcFilePath: string,
  ): Promise<{ projectId: string; slotId: string; src: string } | null> {
    const staged = await this.stageSlotVideo(slotId, srcFilePath);
    if (!staged) return null;
    const ok = await this.commitSlotVideo(slotId, staged.projectId, staged.src);
    if (!ok) {
      await this.discardStagedSlotVideo(staged.projectId, staged.src, staged.copiedFresh);
      return null;
    }
    return { projectId: staged.projectId, slotId: staged.slotId, src: staged.src };
  }

  async saveSlotVideoPoster(
    slotId: string,
    posterDataUrl: string,
    durationSec?: number,
    expectedProjectId?: string,
    expectedSrc?: string,
  ): Promise<boolean> {
    const initial = this.project;
    if (!initial || !initial.slides.length || this.running) return false;
    if (expectedProjectId && initial.id !== expectedProjectId) return false;
    const targetProjectId = initial.id;
    return this.serializeProjectAssets(targetProjectId, async () => {
      const project = this.project;
      if (!project || project.id !== targetProjectId || !project.slides.length || this.running) return false;
      const slots = await readSlotsWithSidecar(project);
      if (this.project?.id !== targetProjectId || this.running) return false;
      const slot = slots.find((s) => s.slotId === slotId);
      if (!slot || slot.media !== 'video') return false;
      if (expectedSrc && slot.src !== expectedSrc) return false;

      const relPoster = await writePosterDataUrlAsset(project.id, slot.src || slotId, slotId, posterDataUrl);
      if (!relPoster) return false;
      if (this.project?.id !== targetProjectId || this.running) return false;

      const slide = project.slides[slot.slideIndex];
      if (!slide) return false;

      slide.sectionHtml = updateSlotInSectionHtml(slide.sectionHtml, slotId, {
        poster: relPoster,
        ...(typeof durationSec === 'number' && Number.isFinite(durationSec) && durationSec > 0
          ? { durationSec }
          : {}),
      });
      await writeDeckHtmlFromProject(project);
      if (this.project?.id !== targetProjectId) return true;
      this.emit('section-updated', {
        studioId: project.id,
        slideIndex: slot.slideIndex,
        sectionHtml: project.slides[slot.slideIndex].sectionHtml,
      });
      await this.emitChanged();
      return true;
    });
  }

  async updateSlotVideoOptions(
    slotId: string,
    options: { autoplay?: boolean; loop?: boolean; muted?: boolean; fit?: 'contain' | 'cover' },
  ): Promise<void> {
    const initial = this.project;
    if (!initial || !initial.slides.length || this.refuseWhileRunning()) return;
    const targetProjectId = initial.id;
    await this.serializeProjectAssets(targetProjectId, async () => {
      if (this.deletedProjectIds.has(targetProjectId)) return;
      const project = this.project;
      if (!project || project.id !== targetProjectId || !project.slides.length || this.refuseWhileRunning()) return;
      const slots = await readSlotsWithSidecar(project);
      const slot = slots.find((s) => s.slotId === slotId);
      if (!slot || slot.media !== 'video') return;
      const slide = project.slides[slot.slideIndex];
      if (!slide) return;

      this.pushRevision(project, slide, tr('调整视频播放设置：{0}', slot.placeholder));
      slide.sectionHtml = updateSlotInSectionHtml(slide.sectionHtml, slotId, {
        ...(options.autoplay !== undefined ? { autoplay: Boolean(options.autoplay) } : {}),
        ...(options.loop !== undefined ? { loop: Boolean(options.loop) } : {}),
        ...(options.muted !== undefined ? { muted: Boolean(options.muted) } : {}),
        ...(options.fit === 'contain' || options.fit === 'cover' ? { fit: options.fit } : {}),
      });
      await writeDeckHtmlFromProject(project);
      this.emit('section-updated', {
        studioId: project.id,
        slideIndex: slot.slideIndex,
        sectionHtml: project.slides[slot.slideIndex].sectionHtml,
      });
      await this.emitChanged();
    });
  }

  async updateSlotPrompt(slotId: string, prompt: string, expectedProjectId?: string): Promise<void> {
    const initial = this.project;
    if (!initial || this.refuseWhileRunning()) return;
    if (expectedProjectId && initial.id !== expectedProjectId) return;
    const targetProjectId = initial.id;
    await this.serializeProjectAssets(targetProjectId, async () => {
      if (this.deletedProjectIds.has(targetProjectId)) return;
      const project = this.project;
      if (!project || project.id !== targetProjectId || this.refuseWhileRunning()) return;
      const slots = await readSlotsWithSidecar(project);
      const slot = slots.find((s) => s.slotId === slotId);
      if (!slot) return;
      const slide = project.slides[slot.slideIndex];
      if (!slide) return;
      slide.sectionHtml = updateSlotInSectionHtml(slide.sectionHtml, slotId, { prompt });
      await writeDeckHtmlFromProject(project);
      await this.emitChanged();
    });
  }

  async writeSidecar(fileName: string, content: string, expectedProjectId?: string): Promise<void> {
    const initial = this.project;
    if (!initial) return;
    if (expectedProjectId && initial.id !== expectedProjectId) return;
    const targetProjectId = initial.id;
    await this.serializeProjectAssets(targetProjectId, async () => {
      if (this.deletedProjectIds.has(targetProjectId)) return;
      if (!this.project || this.project.id !== targetProjectId) return;
      await writeDeckSidecar(targetProjectId, fileName, content);
      if (!this.running) {
        await this.emitChanged();
      }
    });
  }

  // ── Check, PDF Export & Sync to Prep Workbench ──────────────────────────────

  private async ensureLiveDeckHtmlSynced(
    target: StudioProject,
    expectedHtml?: string,
  ): Promise<void> {
    if (!target.slides.length) return;
    const htmlPath = studioDeckHtmlPath(target.id);
    const expected = expectedHtml ?? renderDeckHtmlFromProject(target).fullHtml;
    const currentDiskHtml = existsSync(htmlPath)
      ? await readFile(htmlPath, 'utf8').catch(() => null)
      : null;
    if (currentDiskHtml !== expected) {
      await writeDeckHtmlFromProject(target);
    }
  }

  async runLayoutCheck(): Promise<DeckCheckReport | undefined> {
    const project = this.project;
    if (!project || project.slides.length === 0) return undefined;

    return this.exclusive(async (signal) => {
      this.setProgress({
        stage: 'checking',
        label: tr('正在运行 1920×1080 浏览器版面质检…'),
        done: 0,
        total: 1,
      });
      await this.ensureLiveDeckHtmlSynced(project);
      const { report } = await inspectStudioDeck(project.id, { signal });
      project.checkReport = report;
      await saveStudioProject(project);
      this.notify(
        report.ok ? 'success' : 'warning',
        report.ok
          ? tr('版面自检全部通过（无溢出、无孤字、页码连续）')
          : tr('检出 {0} 处待处理版面问题', report.problems.length + report.residue.length),
      );
      return report;
    });
  }

  /**
   * Run deterministic Fact-Check across all slides, charts, and speaker scripts of a Studio project
   * against its linked project knowledge base (compiled pages + Q&A + raw documents + redlines + conflicts).
   */
  async runFactCheck(projectId?: string): Promise<DeckFactCheckReport | null> {
    const targetId = (projectId || this.project?.id || '').trim();
    if (!targetId || !isSafeStudioId(targetId) || this.deletedProjectIds.has(targetId)) {
      return null;
    }
    const target =
      this.project?.id === targetId ? this.project : await loadStudioProject(targetId);
    if (!target || !target.wikiId || !this.wiki) {
      return null;
    }
    const loaded = await this.wiki.loadForFactCheck(target.wikiId);
    if (!loaded) return null;
    return runDeckFactCheck({
      studioProject: target,
      wiki: loaded.wiki,
      rawDocuments: loaded.rawDocuments,
    });
  }

  /**
   * List reference files attached to a Studio project (`project.brief.files`) with deduplication
   * status against the linked (or target) project knowledge base.
   */
  async listBackflowBriefFiles(
    projectId?: string,
    targetWikiId?: string,
  ): Promise<StudioBackflowBriefCandidate[]> {
    const targetId = (projectId || this.project?.id || '').trim();
    if (!targetId || !isSafeStudioId(targetId) || this.deletedProjectIds.has(targetId)) {
      return [];
    }
    const target =
      this.project?.id === targetId ? this.project : await loadStudioProject(targetId);
    if (!target || !target.brief?.files?.length) return [];

    const wikiId = (targetWikiId || target.wikiId || '').trim();
    const existing =
      wikiId && this.wiki ? await this.wiki.getRawSourceDescriptors(wikiId) : [];
    const byHash = new Map(
      existing.filter((r) => Boolean(r.contentHash)).map((r) => [r.contentHash!, r] as const),
    );
    const byName = new Map(
      existing.map((r) => [r.name.trim().toLowerCase(), r] as const),
    );

    return target.brief.files.map((f) => {
      const contentHash = createHash('sha256').update(f.text.trim(), 'utf8').digest('hex');
      const matched = byHash.get(contentHash) ?? byName.get(f.name.trim().toLowerCase());
      return {
        name: f.name,
        chars: f.chars,
        contentHash,
        alreadyInWiki: Boolean(matched),
        ...(matched ? { matchedSourceId: matched.id, matchedSourceName: matched.name } : {}),
      };
    });
  }

  /**
   * Backflow reference text files attached to a Studio project (`project.brief.files`) into
   * the linked (or specified) project knowledge base using already-parsed `BriefFile.text`.
   */
  async backflowBriefFilesToWiki(
    projectId?: string,
    opts?: StudioBackflowBriefOptions,
  ): Promise<StudioBriefBackflowResult> {
    const targetId = (projectId || this.project?.id || '').trim();
    if (!targetId || !isSafeStudioId(targetId) || this.deletedProjectIds.has(targetId)) {
      throw new Error(tr('找不到指定的演示方案'));
    }
    const target =
      this.project?.id === targetId ? this.project : await loadStudioProject(targetId);
    if (!target) {
      throw new Error(tr('找不到指定的演示方案'));
    }
    const wikiId = (opts?.targetWikiId || target.wikiId || '').trim();
    if (!wikiId || !this.wiki) {
      throw new Error(tr('当前方案尚未关联项目知识库，无法回流参考资料'));
    }

    const wantedNames =
      Array.isArray(opts?.fileNames) && opts.fileNames.length > 0
        ? new Set(opts.fileNames.map((n) => String(n || '').trim().toLowerCase()).filter(Boolean))
        : null;
    const selected = (target.brief?.files ?? []).filter(
      (f) => f.text?.trim() && (!wantedNames || wantedNames.has(f.name.trim().toLowerCase())),
    );
    if (selected.length === 0) {
      return {
        wikiId,
        wikiName: '',
        ingestedNames: [],
        skippedNames: [],
        conflictCount: 0,
        warnings: [],
        wiki: null,
      };
    }

    const res = await this.wiki.ingestBriefTexts(
      wikiId,
      selected.map((f) => ({ name: f.name, text: f.text })),
      { mode: 'auto', force: Boolean(opts?.force) },
    );
    return {
      wikiId,
      wikiName: res.wiki?.name ?? '',
      ingestedNames: res.ingestedNames,
      skippedNames: res.skippedNames,
      conflictCount: res.conflictCount,
      warnings: res.warnings,
      wiki: res.wiki,
    };
  }

  private async resolveExportTarget(projectId?: string): Promise<StudioProject> {
    const targetId = projectId || this.project?.id;
    if (!targetId || this.deletedProjectIds.has(targetId)) {
      throw new Error(tr('当前项目尚未生成幻灯片'));
    }
    const target =
      this.project?.id === targetId ? this.project : await loadStudioProject(targetId);
    if (!target || target.slides.length === 0) {
      throw new Error(tr('当前项目尚未生成幻灯片'));
    }
    return target;
  }

  async exportPdf(outPdfPath: string, projectId?: string): Promise<void> {
    const targetId = projectId || this.project?.id;
    if (!targetId || this.deletedProjectIds.has(targetId)) throw new Error(tr('当前项目尚未生成幻灯片'));
    await this.exclusive(
      async (signal) => {
        await this.serializeProjectAssets(targetId, async () => {
          const target = await this.resolveExportTarget(targetId);
          this.setProgress({
            stage: 'exporting',
            label: tr('正在导出 1920×1080 矢量 PDF…'),
            done: 0,
            total: 1,
          });
          await this.ensureLiveDeckHtmlSynced(target);
          await this.pdfExporter(target.id, outPdfPath, { signal, slideCount: target.slides.length });
          this.notify('success', tr('PDF 已导出：{0}', path.basename(outPdfPath)));
        });
      },
      { rethrow: true, recordChatError: false },
    );
  }

  async exportPptx(outPptxPath: string, projectId?: string): Promise<void> {
    const targetId = projectId || this.project?.id;
    if (!targetId || this.deletedProjectIds.has(targetId)) throw new Error(tr('当前项目尚未生成幻灯片'));
    await this.exclusive(
      async (signal) => {
        await this.serializeProjectAssets(targetId, async () => {
          const target = await this.resolveExportTarget(targetId);
          this.setProgress({
            stage: 'exporting',
            label: tr('正在采样 1920×1080 版面并生成可编辑 PPTX（含演讲者备注）…'),
            done: 0,
            total: 1,
          });
          await this.ensureLiveDeckHtmlSynced(target);
          const result = await exportStudioDeckPptx(target.id, outPptxPath, {
            title: target.title,
            author: target.outline?.brandName || tr('Auro PPT 创作坊'),
            playbookId: target.outline?.playbookId,
            deliveryMode: target.outline?.deliveryMode,
            slidesMeta: target.slides,
            outlineSlides: target.outline?.slides,
            signal,
          });
          const summary = tr('{0} 页 · {1} 文本框 / {2} 矢量元素', result.slides, result.counts.text, result.counts.rect + result.counts.line + result.counts.path + result.counts.group);
          const staleNotes = target.slides.filter(s => !s.skip && s.composition && s.cardsStale && s.cards).length;
          const hint = staleNotes ? tr('其中 {0} 页图表已修改，演讲者备注保留原稿，请核对数据。', staleNotes) : '';
          const pages = [...new Set(result.warnings.map(w => w.slide).filter(page => page > 0))].sort((a, b) => a - b);
          const affected = pages.length ? tr('第 {0}{1} 页', pages.slice(0, 8).join(tr('、')), pages.length > 8 ? tr(' 等') : '') : tr('部分页面');
          const warning = result.warnings.length ? tr('{0}可能有内容缺失或转为图片，请核对导出文件。', affected) : '';
          const detail = [warning, hint].filter(Boolean).join(uiLocale() === 'en' ? ' ' : '');
          this.notify(detail ? 'warning' : 'success', tr('可编辑 PPTX 已导出：{0}（{1}）{2}', path.basename(outPptxPath), summary, detail ? tr('。') + detail : ''));
        });
      },
      { rethrow: true, recordChatError: false },
    );
  }

  async exportHtml(outHtmlPath: string, projectId?: string): Promise<void> {
    const targetId = projectId || this.project?.id;
    if (!targetId || this.deletedProjectIds.has(targetId)) throw new Error(tr('当前项目尚未生成幻灯片'));
    await this.exclusive(
      async (signal) => {
        await this.serializeProjectAssets(targetId, async () => {
          const target = await this.resolveExportTarget(targetId);
          this.setProgress({
            stage: 'exporting',
            label: tr('正在打包独立演示 HTML（内嵌图片、字体与视频资源）…'),
            done: 0,
            total: 1,
          });
          await this.ensureLiveDeckHtmlSynced(target);
          const result = await exportStudioDeckHtml(target, outHtmlPath, { signal });
          const sizeStr = formatReadableBytes(result.bytes);
          const parts = [tr('{0} 页', result.slides), sizeStr];
          if (result.inlinedVideos > 0) parts.push(tr('含 {0} 个内嵌视频', result.inlinedVideos));
          this.notify('success', tr('独立 HTML 已导出：{0}（{1}）', path.basename(outHtmlPath), parts.join(' · ')));
        });
      },
      { rethrow: true, recordChatError: false },
    );
  }

  async previewSyncToPrep(expectedProjectId?: string): Promise<StudioSyncPreview> {
    const project = this.project;
    if (expectedProjectId !== undefined && (!project || project.id !== expectedProjectId)) {
      throw new Error(tr('当前方案已切换，已取消同步'));
    }
    if (!project || project.slides.length === 0) {
      return { alreadySynced: false, changedCount: 0, protectedSlides: [] };
    }
    const deckId = project.linkedDeckId || deckIdFor(studioDeckHtmlPath(project.id));
    const existingDeck = await loadDeck(deckId);
    if (!existingDeck) {
      return {
        alreadySynced: false,
        changedCount: project.slides.length,
        protectedSlides: [],
      };
    }

    const lastFp = project.lastSyncedFingerprints ?? {};
    let changedCount = 0;
    const protectedSlides: { slideNumber: number; title: string }[] = [];

    const findPrepSlide = prepSlideFinder(existingDeck);
    project.slides.forEach((s, idx) => {
      const htmlHash = slideHtmlHash(s.sectionHtml);
      const cardsHash = slideCardsHash(s.cards);
      const packed = packSyncFingerprint(htmlHash, cardsHash);
      const legacy = slideFingerprint(s.sectionHtml, JSON.stringify(s.cards ?? {}));
      const prev = lastFp[s.id];
      const changed = prev !== packed && prev !== legacy;
      if (changed) changedCount += 1;
      const prepSlide = findPrepSlide(s.id, idx);
      // Only warn about a hand-edited Prep slide when its cards genuinely differ from Studio's current cards
      if (prepSlide?.edited && slideCardsHash(prepSlide.cards) !== cardsHash) {
        protectedSlides.push({ slideNumber: idx + 1, title: s.title });
      }
    });

    const sidecarHash = await imageSlotsSidecarHash(project.id);
    if (
      changedCount === 0 &&
      existingDeck.studio?.sidecarHash !== undefined &&
      existingDeck.studio.sidecarHash !== sidecarHash
    ) {
      changedCount = 1;
    }

    const nextDeckHtmlHash = deckHtmlHash(renderDeckHtmlFromProject(project).fullHtml);
    if (
      changedCount === 0 &&
      existingDeck.studio?.htmlHash !== undefined &&
      existingDeck.studio.htmlHash !== nextDeckHtmlHash
    ) {
      changedCount = 1;
    }

    if (
      changedCount === 0 &&
      ((existingDeck.playbookId ?? undefined) !== (project.outline?.playbookId ?? undefined) ||
        (existingDeck.deliveryMode ?? undefined) !== (project.outline?.deliveryMode ?? undefined))
    ) {
      changedCount = 1;
    }

    return {
      alreadySynced: true,
      linkedDeckId: deckId,
      changedCount,
      protectedSlides,
    };
  }

  async syncToPrep(keepEditedCards = true, expectedProjectId?: string): Promise<string | undefined> {
    const project = this.project;
    if (expectedProjectId !== undefined && (!project || project.id !== expectedProjectId)) {
      throw new Error(tr('当前方案已切换，已取消同步'));
    }
    if (!project || project.slides.length === 0) {
      this.notify('warning', tr('请先生成幻灯片后再同步到项目'));
      return undefined;
    }

    return this.exclusive(async () => {
      if (expectedProjectId !== undefined && (!this.project || this.project.id !== expectedProjectId)) {
        throw new Error(tr('当前方案已切换，已取消同步'));
      }
      const htmlPath = studioDeckHtmlPath(project.id);
      const liveDeckDir = studioDeckDir(project.id);
      const liveSidecarPath = path.join(liveDeckDir, '.image-slots.state.json');
      const deckId = project.linkedDeckId || deckIdFor(htmlPath);
      const dir = deckDir(deckId);
      const hadDirBefore = existsSync(dir);
      await mkdir(dir, { recursive: true });
      const pdfPath = path.join(dir, 'slides.pdf');
      const syncedStageDir = path.join(dir, 'synced-stage');
      const syncedHtmlPath = path.join(syncedStageDir, 'index.html');
      const syncedSidecarPath = path.join(syncedStageDir, '.image-slots.state.json');
      const prevDeck = await loadDeck(deckId);
      const prevFp = project.lastSyncedFingerprints ?? {};

      // Check whether slide order, skip flags, section HTML, full assembled deck HTML (including global
      // theme/style CSS in <head>), and image-slot crop/state sidecar are all identical to the last exported PDF.
      const prevSlideIds = prevDeck?.studio?.slideIds;
      const sameSlideList =
        Boolean(prevDeck && prevSlideIds && prevSlideIds.length === project.slides.length) &&
        project.slides.every((s, idx) => {
          if (prevSlideIds![idx] !== s.id) return false;
          if (Boolean(prevDeck!.slides[idx]?.hidden) !== Boolean(s.skip)) return false;
          const parsed = parseSyncFingerprint(prevFp[s.id]);
          return Boolean(parsed && parsed.htmlHash === slideHtmlHash(s.sectionHtml));
        });
      const sidecarHash = await imageSlotsSidecarHash(project.id);
      const prevSidecarHash = prevDeck?.studio?.sidecarHash;
      let sameSidecar = prevSidecarHash !== undefined ? prevSidecarHash === sidecarHash : true;
      if (prevSidecarHash === undefined) {
        const [scStat, pStat] = await Promise.all([
          stat(liveSidecarPath).catch(() => null),
          stat(pdfPath).catch(() => null),
        ]);
        if (scStat) {
          sameSidecar = Boolean(pStat && scStat.mtimeMs <= (prevDeck?.pdfExportedAt ?? pStat.mtimeMs));
        }
      }
      const { fullHtml: expectedDeckHtml } = renderDeckHtmlFromProject(project);
      const nextDeckHtmlHash = deckHtmlHash(expectedDeckHtml);
      const sameDeckHtml = prevDeck?.studio?.htmlHash === nextDeckHtmlHash;
      const canReusePdf = sameSlideList && sameSidecar && sameDeckHtml && existsSync(pdfPath);

      this.setProgress({
        stage: 'syncing',
        label: canReusePdf
          ? tr('画布未改动，正在快速同步讲稿与计时…')
          : tr('正在渲染备战台预览缩略图并同步提词卡…'),
        done: 0,
        total: 1,
      });

      // Snapshot the synced HTML + image-slot sidecar + referenced local media into a staged folder
      // and stage the PDF before swapping into place, so a disk/write failure never leaves slides.pdf /
      // synced-stage out of sync with deck.json scripts.
      const liveSidecarRaw = await readFile(liveSidecarPath, 'utf8').catch(() => '{}');
      let needsSnapshot = !canReusePdf || !existsSync(syncedHtmlPath) || !existsSync(syncedSidecarPath);
      let referencedMedia: string[] | null = null;
      if (!needsSnapshot) {
        referencedMedia = await collectExistingDeckMediaPaths(
          liveDeckDir,
          expectedDeckHtml,
          liveSidecarRaw,
          [project.outline?.logoAsset, project.outline?.logoAssetDark],
        );
        if (!(await hasAllSyncedStageMedia(syncedStageDir, referencedMedia))) {
          needsSnapshot = true;
        }
      }

      const txToken = `${process.pid}-${randomUUID().slice(0, 8)}`;
      const stagedPdfPath = path.join(dir, `slides.${txToken}.tmp.pdf`);
      const stagedStageDir = path.join(dir, `synced-stage.${txToken}.tmp`);
      const backupPdfPath = path.join(dir, `slides.${txToken}.bak.pdf`);
      const backupStageDir = path.join(dir, `synced-stage.${txToken}.bak`);

      let swappedPdf = false;
      let backedUpPdf = false;
      let swappedStage = false;
      let backedUpStage = false;
      let deckSaved = false;
      const prevLinkedDeckId = project.linkedDeckId;
      const prevLastSyncedFingerprints = project.lastSyncedFingerprints;
      const prevSlideSnapshots: Array<{
        slide: StudioSlide;
        cards: SlideCards | undefined;
        cardsEdited: boolean | undefined;
        cardsHtmlHash: string | undefined;
        cardsStale: boolean | undefined;
      }> = [];

      try {
        if (!canReusePdf) {
          await this.ensureLiveDeckHtmlSynced(project, expectedDeckHtml);
          await this.pdfExporter(project.id, stagedPdfPath);
        }
        if (needsSnapshot) {
          await this.ensureLiveDeckHtmlSynced(project, expectedDeckHtml);
          const mediaToSnapshot =
            referencedMedia ??
            (await collectExistingDeckMediaPaths(
              liveDeckDir,
              expectedDeckHtml,
              liveSidecarRaw,
              [project.outline?.logoAsset, project.outline?.logoAssetDark],
            ));
          await snapshotSyncedStage({
            deckRoot: liveDeckDir,
            syncedStageDir: stagedStageDir,
            htmlPath,
            sidecarRaw: liveSidecarRaw,
            mediaRelPaths: mediaToSnapshot,
          });
        }

        const pdfStat = await stat(canReusePdf ? pdfPath : stagedPdfPath).catch(() => null);

        const newFingerprints: Record<string, string> = {};
        const findPrepSlide = prepSlideFinder(prevDeck);
        const usedSlideIds = new Set<string>();
        const preservedSlideIds = project.slides.map((s, idx) => {
          const prevSlide = findPrepSlide(s.id, idx);
          const prevId = typeof prevSlide?.id === 'string' ? prevSlide.id.trim() : '';
          if (prevId && !usedSlideIds.has(prevId)) {
            usedSlideIds.add(prevId);
            return prevId;
          }
          return '';
        });
        const preservedCardUpdates: Array<{ slide: StudioSlide; cards: SlideCards }> = [];
        const slides: DeckSlide[] = project.slides.map((s, idx) => {
          const plain = extractSlidePlainText(semanticSection(s));
          const prevSlide = findPrepSlide(s.id, idx);
          const slideId = preservedSlideIds[idx] || makeDeckSlideId(undefined, usedSlideIds);
          usedSlideIds.add(slideId);
          const preserveHandEdit = Boolean(keepEditedCards && prevSlide?.edited && prevSlide.cards);
          const cards = preserveHandEdit ? prevSlide!.cards : s.cards;
          if (preserveHandEdit && prevSlide?.cards) {
            preservedCardUpdates.push({
              slide: s,
              cards: JSON.parse(JSON.stringify(prevSlide.cards)) as SlideCards,
            });
          }
          newFingerprints[s.id] = packSyncFingerprint(slideHtmlHash(s.sectionHtml), slideCardsHash(cards));

          const outlineSpec =
            project.outline?.slides.find((os) => os.id === s.id) ?? project.outline?.slides[idx];
          const syncedNotes = [
            s.conclusion ? tr('本页核心结论：{0}', s.conclusion) : '',
            outlineSpec?.speakerIntent?.trim() ? tr('补充说明：{0}', outlineSpec.speakerIntent.trim()) : '',
          ]
            .filter(Boolean)
            .join('\n');

          return {
            id: slideId,
            index: idx + 1,
            hidden: Boolean(s.skip),
            title: s.title || plain.title,
            text: plain.text,
            notes: syncedNotes,
            status: cards ? 'done' : 'pending',
            cards,
            edited: preserveHandEdit || Boolean(s.cardsEdited),
            trim: prevSlide?.trim,
          };
        });

        const timing = buildStudioTiming(project, slides, prevDeck);

        // Merge Studio positioning & safety boundaries into DeckBrief so Live Q&A Coach enforces them automatically
        const boundaryNote =
          project.outline?.boundaries && project.outline.boundaries.length > 0
            ? tr('【方案定位】{0}\n【安全与责任边界】{1}', project.outline.positioning, project.outline.boundaries.join(tr('；')))
            : project.outline?.positioning || '';
        const mergedBrief: DeckBrief = {
          background: [project.brief.background.trim(), boundaryNote].filter(Boolean).join('\n'),
          notes: project.brief.notes,
          files: project.brief.files,
        };

        const moveTo = studioSlideRenumbering(prevDeck, project.slides);
        const renumbered = moveTo
          ? [...(prevDeck?.renumbered ?? []), { at: Date.now(), to: moveTo }]
          : prevDeck?.renumbered;

        const deck: Deck = {
          id: deckId,
          name: `${project.title}.pdf`,
          sourcePath: pdfPath,
          model: activeCardModel(),
          updatedAt: new Date().toISOString(),
          ...(prevDeck?.stateRevision ? { stateRevision: prevDeck.stateRevision } : {}),
          pdfExportedAt: pdfStat?.mtimeMs ?? Date.now(),
          slides,
          timing,
          brief: mergedBrief,
          ...(project.outline?.playbookId ? { playbookId: project.outline.playbookId } : {}),
          ...(project.outline?.deliveryMode ? { deliveryMode: project.outline.deliveryMode } : {}),
          ...(project.wikiId ? { wikiId: project.wikiId } : prevDeck?.wikiId ? { wikiId: prevDeck.wikiId } : {}),
          ...(renumbered?.length ? { renumbered } : {}),
          studio: {
            studioId: project.id,
            htmlPath,
            syncedAt: new Date().toISOString(),
            ...(project.outline?.playbookId ? { playbookId: project.outline.playbookId } : {}),
            ...(project.outline?.deliveryMode ? { deliveryMode: project.outline.deliveryMode } : {}),
            slideIds: project.slides.map((s) => s.id),
            sidecarHash,
            htmlHash: nextDeckHtmlHash,
          },
        };

        // Two-phase commit: back up live files, swap staged visuals, then persist deck + project.
        if (!canReusePdf) {
          if (existsSync(pdfPath)) {
            await rename(pdfPath, backupPdfPath);
            backedUpPdf = true;
          }
          await rename(stagedPdfPath, pdfPath);
          swappedPdf = true;
        }
        if (needsSnapshot) {
          if (existsSync(syncedStageDir)) {
            await rename(syncedStageDir, backupStageDir);
            backedUpStage = true;
          }
          await rename(stagedStageDir, syncedStageDir);
          swappedStage = true;
        }

        await this.deckSaver(deck);
        deckSaved = true;

        // Keep Studio in sync with preserved Prep hand-edits after deck commit succeeds
        for (const upd of preservedCardUpdates) {
          prevSlideSnapshots.push({
            slide: upd.slide,
            cards: upd.slide.cards,
            cardsEdited: upd.slide.cardsEdited,
            cardsHtmlHash: upd.slide.cardsHtmlHash,
            cardsStale: upd.slide.cardsStale,
          });
          upd.slide.cards = upd.cards;
          upd.slide.cardsEdited = true;
          stampSlideCardsAligned(upd.slide);
        }
        project.linkedDeckId = deckId;
        project.lastSyncedFingerprints = newFingerprints;
        await this.projectSaver(project);

        if (backedUpPdf) await rm(backupPdfPath, { force: true }).catch(() => {});
        if (backedUpStage) await rm(backupStageDir, { recursive: true, force: true }).catch(() => {});
      } catch (err) {
        for (const snap of prevSlideSnapshots) {
          snap.slide.cards = snap.cards;
          snap.slide.cardsEdited = snap.cardsEdited;
          snap.slide.cardsHtmlHash = snap.cardsHtmlHash;
          snap.slide.cardsStale = snap.cardsStale;
        }
        project.linkedDeckId = prevLinkedDeckId;
        project.lastSyncedFingerprints = prevLastSyncedFingerprints;
        if (deckSaved && prevDeck) {
          await saveDeck(prevDeck).catch(() => {});
        } else if (deckSaved && !prevDeck) {
          await serializeDeckWrite(deckId, async () => {
            await rm(path.join(dir, 'deck.json'), { force: true });
          }).catch(() => {});
        }
        if (swappedStage) {
          await rm(syncedStageDir, { recursive: true, force: true }).catch(() => {});
          if (backedUpStage) {
            await rename(backupStageDir, syncedStageDir).catch(() => {});
          }
        } else if (backedUpStage && !existsSync(syncedStageDir)) {
          await rename(backupStageDir, syncedStageDir).catch(() => {});
        }
        if (swappedPdf) {
          await rm(pdfPath, { force: true }).catch(() => {});
          if (backedUpPdf) {
            await rename(backupPdfPath, pdfPath).catch(() => {});
          }
        } else if (backedUpPdf && !existsSync(pdfPath)) {
          await rename(backupPdfPath, pdfPath).catch(() => {});
        }
        await rm(stagedPdfPath, { force: true }).catch(() => {});
        await rm(stagedStageDir, { recursive: true, force: true }).catch(() => {});
        if (!prevDeck && !hadDirBefore) {
          await serializeDeckWrite(deckId, async () => {
            const entries = await readdir(dir).catch(() => null);
            if (entries && entries.length === 0) {
              await rm(dir, { recursive: true, force: true });
            }
          }).catch(() => {});
        }
        throw err;
      }
      this.notify(
        'success',
        canReusePdf
          ? tr('讲稿与计时已极速同步至项目（画布无变动，已跳过重渲染）')
          : tr('已同步至项目！可直接演练计时或开启隐身提词全屏放映'),
      );
      return deckId;
    });
  }

  // Builds an in-memory Deck for immediate fullscreen rehearsal ("试映") inside Studio before syncing to Prep.
  buildPreviewDeck(project = this.project): Deck | null {
    if (!project || project.slides.length === 0) return null;
    const htmlPath = studioDeckHtmlPath(project.id);
    const slides: DeckSlide[] = project.slides.map((s, idx) => {
      const plain = extractSlidePlainText(semanticSection(s));
      const outlineSpec =
        project.outline?.slides.find((os) => os.id === s.id) ?? project.outline?.slides[idx];
      const previewNotes = [
        s.conclusion || '',
        outlineSpec?.speakerIntent?.trim() ? tr('补充说明：{0}', outlineSpec.speakerIntent.trim()) : '',
      ]
        .filter(Boolean)
        .join('\n');
      return {
        index: idx + 1,
        hidden: Boolean(s.skip),
        title: s.title || plain.title,
        text: plain.text,
        notes: previewNotes,
        status: s.cards ? 'done' : 'pending',
        cards: s.cards,
      };
    });
    const timing = buildStudioTiming(project, slides);
    const boundariesNote = project.outline?.boundaries?.length
      ? tr('【安全与责任边界】{0}', project.outline.boundaries.join(tr('；')))
      : '';
    const previewBrief: DeckBrief = boundariesNote && !project.brief.notes.includes(boundariesNote)
      ? {
          ...project.brief,
          notes: project.brief.notes ? `${project.brief.notes}\n\n${boundariesNote}` : boundariesNote,
        }
      : project.brief;
    return {
      id: project.linkedDeckId || deckIdFor(htmlPath),
      name: project.title,
      sourcePath: htmlPath,
      model: activeCardModel(),
      updatedAt: project.updatedAt,
      slides,
      timing,
      brief: previewBrief,
      ...(project.outline?.playbookId ? { playbookId: project.outline.playbookId } : {}),
      ...(project.outline?.deliveryMode ? { deliveryMode: project.outline.deliveryMode } : {}),
      ...(project.wikiId ? { wikiId: project.wikiId } : {}),
      studio: {
        studioId: project.id,
        htmlPath,
        syncedAt: new Date().toISOString(),
        ...(project.outline?.playbookId ? { playbookId: project.outline.playbookId } : {}),
        ...(project.outline?.deliveryMode ? { deliveryMode: project.outline.deliveryMode } : {}),
      },
    };
  }
}

async function writePosterDataUrlAsset(
  studioId: string,
  srcOrId: string,
  slotId: string,
  posterDataUrl: string,
): Promise<string | null> {
  const match = /^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=]+)$/i.exec((posterDataUrl || '').trim());
  if (!match) return null;
  const buf = Buffer.from(match[2], 'base64');
  if (buf.length === 0 || buf.length > 5 * 1024 * 1024) return null;
  const ext = match[1].toLowerCase() === 'png' ? '.png' : match[1].toLowerCase() === 'webp' ? '.webp' : '.jpg';
  const stem = path.basename(srcOrId || slotId, path.extname(srcOrId || '')).replace(/[^A-Za-z0-9_-]/g, '-');
  const fileName = `${stem}-poster${ext}`;
  const assetsDir = studioAssetsDir(studioId);
  await mkdir(assetsDir, { recursive: true });
  const outPath = path.join(assetsDir, fileName);
  const tmpPath = `${outPath}.${process.pid}-${randomBytes(4).toString('hex')}.tmp`;
  try {
    await writeFile(tmpPath, buf);
    await rename(tmpPath, outPath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
  return `assets/${fileName}`;
}

async function readSidecarSlotEntries(
  studioId: string,
  slotIds: string[],
): Promise<Record<string, unknown | null>> {
  const result: Record<string, unknown | null> = {};
  let parsed: Record<string, unknown> = {};
  try {
    const raw = await readFile(path.join(studioDeckDir(studioId), '.image-slots.state.json'), 'utf8');
    const obj = JSON.parse(raw);
    if (obj && typeof obj === 'object') parsed = obj as Record<string, unknown>;
  } catch {}
  for (const id of slotIds) {
    result[id] = id in parsed ? JSON.parse(JSON.stringify(parsed[id])) : null;
  }
  return result;
}

async function applySidecarSlotEntries(
  studioId: string,
  entries: Record<string, unknown | null>,
): Promise<void> {
  const sidecarPath = path.join(studioDeckDir(studioId), '.image-slots.state.json');
  let parsed: Record<string, unknown> = {};
  try {
    const raw = await readFile(sidecarPath, 'utf8');
    const obj = JSON.parse(raw);
    if (obj && typeof obj === 'object') parsed = obj as Record<string, unknown>;
  } catch {}
  let changed = false;
  for (const [id, val] of Object.entries(entries)) {
    if (val === null || val === undefined) {
      if (id in parsed) {
        delete parsed[id];
        changed = true;
      }
    } else {
      parsed[id] = val;
      changed = true;
    }
  }
  if (changed) {
    await writeDeckSidecar(studioId, '.image-slots.state.json', JSON.stringify(parsed));
  }
}

async function clearSidecarSlotDataUrl(studioId: string, slotId: string): Promise<void> {
  const sidecarPath = path.join(studioDeckDir(studioId), '.image-slots.state.json');
  try {
    const raw = await readFile(sidecarPath, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (slotId in parsed) {
      delete parsed[slotId];
      await writeDeckSidecar(studioId, '.image-slots.state.json', JSON.stringify(parsed));
    }
  } catch {}
}

// The Prep slide that held a Studio slide at the last sync. Matched by Studio slide id so a
// reorder in Studio still finds the right hand-edited cards; decks synced before ids were
// recorded fall back to the slide number.
export function prepSlideFinder(prevDeck: Deck | null): (studioSlideId: string, idx: number) => DeckSlide | undefined {
  if (!prevDeck) return () => undefined;
  const ids = prevDeck.studio?.slideIds;
  if (!ids || ids.length !== prevDeck.slides.length) return (_id, idx) => prevDeck.slides[idx];
  const byId = new Map(ids.map((id, i) => [id, prevDeck.slides[i]]));
  return (id) => byId.get(id);
}

async function imageSlotsSidecarHash(studioId: string): Promise<string> {
  const sidecarPath = path.join(studioDeckDir(studioId), '.image-slots.state.json');
  try {
    const raw = await readFile(sidecarPath, 'utf8');
    return createHash('sha1').update(raw).digest('hex').slice(0, 16);
  } catch {
    return createHash('sha1').update('').digest('hex').slice(0, 16);
  }
}

function formatReadableBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(bytes || 0))} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export { extractRelativeLocalMediaPaths, normalizeSyncedMediaRelPath };

async function collectExistingDeckMediaPaths(
  deckRoot: string,
  html: string,
  sidecarRaw: string,
  extraPaths: Array<string | undefined> = [],
): Promise<string[]> {
  const candidates = extractRelativeLocalMediaPaths(html, sidecarRaw, extraPaths);
  const existing: string[] = [];
  for (const rel of candidates) {
    const segs = rel.split('/').filter(Boolean);
    if (segs.length === 0) continue;
    const src = safeResolveInside(deckRoot, segs.map(encodeURIComponent));
    if (!src) continue;
    const st = await stat(src).catch(() => null);
    if (st && st.isFile()) {
      existing.push(rel);
    }
  }
  return existing;
}

async function hasAllSyncedStageMedia(syncedStageDir: string, mediaRelPaths: string[]): Promise<boolean> {
  for (const rel of mediaRelPaths) {
    const segs = rel.split('/').filter(Boolean);
    if (segs.length === 0) continue;
    const target = safeResolveInside(syncedStageDir, segs.map(encodeURIComponent));
    if (!target) return false;
    const st = await stat(target).catch(() => null);
    if (!st || !st.isFile()) return false;
  }
  return true;
}

async function cloneOrCopyFile(
  src: string,
  dest: string,
  cloneImpl: (srcPath: string, destPath: string) => Promise<void> = (s, d) =>
    copyFile(s, d, fsConstants.COPYFILE_FICLONE),
): Promise<void> {
  await mkdir(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.${process.pid}-${randomUUID().slice(0, 8)}.tmp`;
  try {
    try {
      await cloneImpl(src, tmp);
    } catch {
      await copyFile(src, tmp);
    }
    await rename(tmp, dest);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

async function pruneStaleSyncedStageFiles(
  rootDir: string,
  keepRelPaths: Set<string>,
  currentRelDir = '',
): Promise<boolean> {
  const absDir = currentRelDir ? path.join(rootDir, currentRelDir) : rootDir;
  const entries = await readdir(absDir, { withFileTypes: true }).catch(() => []);
  let hasKeptEntry = false;
  for (const entry of entries) {
    const rel = currentRelDir ? `${currentRelDir}/${entry.name}` : entry.name;
    const full = path.join(absDir, entry.name);
    if (entry.isDirectory()) {
      const childKept = await pruneStaleSyncedStageFiles(rootDir, keepRelPaths, rel);
      if (childKept) {
        hasKeptEntry = true;
      } else {
        await rm(full, { recursive: true, force: true }).catch(() => {});
      }
    } else if (keepRelPaths.has(rel)) {
      hasKeptEntry = true;
    } else {
      await rm(full, { force: true }).catch(() => {});
    }
  }
  return hasKeptEntry;
}

export async function snapshotSyncedStage(opts: {
  deckRoot: string;
  syncedStageDir: string;
  htmlPath: string;
  sidecarRaw: string;
  mediaRelPaths: string[];
  cloneImpl?: (srcPath: string, destPath: string) => Promise<void>;
}): Promise<string[]> {
  const { deckRoot, syncedStageDir, htmlPath, sidecarRaw, mediaRelPaths, cloneImpl } = opts;
  await mkdir(syncedStageDir, { recursive: true });

  const syncedHtmlPath = path.join(syncedStageDir, 'index.html');
  const syncedSidecarPath = path.join(syncedStageDir, '.image-slots.state.json');

  const htmlTmp = `${syncedHtmlPath}.${process.pid}-${randomUUID().slice(0, 8)}.tmp`;
  try {
    await copyFile(htmlPath, htmlTmp);
    await rename(htmlTmp, syncedHtmlPath);
  } catch (err) {
    await rm(htmlTmp, { force: true }).catch(() => {});
    throw err;
  }

  const sidecarTmp = `${syncedSidecarPath}.${process.pid}-${randomUUID().slice(0, 8)}.tmp`;
  try {
    await writeFile(sidecarTmp, sidecarRaw, 'utf8');
    await rename(sidecarTmp, syncedSidecarPath);
  } catch (err) {
    await rm(sidecarTmp, { force: true }).catch(() => {});
    throw err;
  }

  const resolvedStageRoot = path.resolve(syncedStageDir);
  const snapshotted: string[] = [];

  for (const rel of mediaRelPaths) {
    const segs = rel.split('/').filter(Boolean);
    if (segs.length === 0) continue;
    const src = safeResolveInside(deckRoot, segs.map(encodeURIComponent));
    if (!src) continue;
    const srcStat = await stat(src).catch(() => null);
    if (!srcStat || !srcStat.isFile()) continue;

    const dest = path.resolve(resolvedStageRoot, ...segs);
    if (!dest.startsWith(resolvedStageRoot + path.sep)) continue;

    await cloneOrCopyFile(src, dest, cloneImpl);
    snapshotted.push(rel);
  }

  const keep = new Set<string>(['index.html', '.image-slots.state.json', ...snapshotted]);
  await pruneStaleSyncedStageFiles(syncedStageDir, keep);
  return snapshotted;
}

// Builds the old-index -> new-index mapping whenever Studio slides were reordered, added, or removed
// compared to the previous synced Prep deck, so historical rehearsal records remap to the right slides.
export function studioSlideRenumbering(
  prevDeck: Deck | null,
  studioSlides: ReadonlyArray<{ id: string }>,
): Record<number, number> | null {
  if (!prevDeck) return null;
  const findPrev = prepSlideFinder(prevDeck);
  const to: Record<number, number> = {};
  let changed = prevDeck.slides.length !== studioSlides.length;
  studioSlides.forEach((s, idx) => {
    const prev = findPrev(s.id, idx);
    if (prev) {
      const nextIndex = idx + 1;
      to[prev.index] = nextIndex;
      if (prev.index !== nextIndex) changed = true;
    } else {
      changed = true;
    }
  });
  return changed ? to : null;
}

export function carryStudioTiming(
  prevDeck: Deck | null,
  studioSlides: ReadonlyArray<{ id: string }>,
): DeckTiming | undefined {
  if (!prevDeck?.timing) return undefined;
  const findPrev = prepSlideFinder(prevDeck);
  const to: Record<number, number> = {};
  studioSlides.forEach((s, idx) => {
    const prev = findPrev(s.id, idx);
    if (prev) to[prev.index] = idx + 1;
  });
  return carryTiming(prevDeck.timing, to);
}

export function buildStudioTiming(
  project: Pick<StudioProject, 'outline' | 'slides'>,
  slides: DeckSlide[],
  prevDeck?: Deck | null,
): DeckTiming {
  const explicitTalkSec = project.outline?.talkSec;
  const visibleBudgetSum = project.slides.reduce((sum, s) => {
    if (s.skip) return sum;
    if (typeof s.budgetSec === 'number' && Number.isFinite(s.budgetSec) && s.budgetSec > 0) {
      return sum + Math.max(5, Math.round(s.budgetSec / 5) * 5);
    }
    return sum;
  }, 0);
  const talkSec =
    typeof explicitTalkSec === 'number' && Number.isFinite(explicitTalkSec) && explicitTalkSec > 0
      ? Math.round(explicitTalkSec)
      : visibleBudgetSum > 0
        ? visibleBudgetSum
        : 900;
  const qaSec =
    typeof project.outline?.qaSec === 'number' && Number.isFinite(project.outline.qaSec) && project.outline.qaSec >= 0
      ? Math.round(project.outline.qaSec)
      : 600;
  const carriedTiming = prevDeck ? carryStudioTiming(prevDeck, project.slides) : undefined;
  const timing = makeTiming(slides, talkSec, qaSec, carriedTiming, true);
  // Apply Studio's explicit per-slide budgets if no rehearsal/lock overrode them
  project.slides.forEach((s, idx) => {
    const num = idx + 1;
    if (
      !s.skip &&
      typeof s.budgetSec === 'number' &&
      Number.isFinite(s.budgetSec) &&
      s.budgetSec > 0 &&
      timing.slides[num] &&
      !timing.slides[num].locked
    ) {
      timing.slides[num].budgetSec = Math.max(5, Math.round(s.budgetSec / 5) * 5);
    }
  });
  return timing;
}

const GC_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg', '.avif', '.bmp']);

/**
 * Reclaims unreferenced image files under `deck/assets/` after uploads are removed or logos/slot images
 * are replaced, while preserving everything referenced by current slides, revision history, sidecar,
 * uploaded media libraries, design sources, template shell, or the active style scaffold.
 */
export async function gcUnreferencedProjectAssets(project: StudioProject): Promise<string[]> {
  const assetsDir = studioAssetsDir(project.id);
  if (!existsSync(assetsDir)) return [];

  const referenced = new Set<string>();
  const addRef = (raw?: string) => {
    if (!raw) return;
    const norm = normalizeSyncedMediaRelPath(raw);
    if (norm) referenced.add(norm);
  };

  addRef(project.outline?.logoAsset);
  addRef(project.outline?.logoAssetDark);
  for (const rel of project.referenceAssetRelPaths ?? []) addRef(rel);
  for (const img of project.uploadedImages ?? []) addRef(img.assetRelPath);
  for (const vid of project.uploadedVideos ?? []) {
    addRef(vid.assetRelPath);
    addRef(vid.posterRelPath);
  }
  for (const src of project.designSources ?? []) {
    for (const asset of src.extractedAssets ?? []) addRef(asset);
  }

  const htmlChunks: string[] = [];
  if (project.slides.length > 0) {
    try {
      const rendered = renderDeckHtmlFromProject(project);
      if (rendered.fullHtml) htmlChunks.push(rendered.fullHtml);
    } catch {
      for (const s of project.slides) {
        if (s.sectionHtml) htmlChunks.push(s.sectionHtml);
      }
    }
  }
  if (project.templateDraft?.shellHtml) {
    htmlChunks.push(project.templateDraft.shellHtml);
  }

  const sidecarPayloads: string[] = [];
  const liveSidecarRaw = await readFile(path.join(studioDeckDir(project.id), '.image-slots.state.json'), 'utf8').catch(
    () => '',
  );
  if (liveSidecarRaw.trim()) sidecarPayloads.push(liveSidecarRaw);

  for (const revList of Object.values(project.revisions ?? {})) {
    for (const rev of revList) {
      if (rev.sectionHtml) htmlChunks.push(rev.sectionHtml);
      if (rev.slotSidecar && Object.keys(rev.slotSidecar).length > 0) {
        sidecarPayloads.push(JSON.stringify(rev.slotSidecar));
      }
    }
  }

  for (const p of extractRelativeLocalMediaPaths(htmlChunks.join('\n'), '')) {
    referenced.add(p);
  }
  for (const rawSc of sidecarPayloads) {
    for (const p of extractRelativeLocalMediaPaths('', rawSc)) {
      referenced.add(p);
    }
  }

  const styleScaffoldFiles = new Set<string>();
  if (project.outline?.styleId) {
    try {
      const scaffoldAssetsDir = path.join(styleDir(project.outline.styleId), 'assets');
      const scaffoldEntries = await readdir(scaffoldAssetsDir).catch(() => [] as string[]);
      for (const name of scaffoldEntries) styleScaffoldFiles.add(name);
    } catch {
      // ignore invalid style dir
    }
  }

  const canPruneTplScaffold = await (async () => {
    if (project.kind === 'template' || project.slides.length === 0) return false;
    if (!project.slides.every((s) => s.status === 'done')) return false;
    const slots = await readSlotsWithSidecar(project);
    return slots.every((s) => s.media === 'video' || s.userSource || Boolean(s.src.trim()));
  })();

  const removed: string[] = [];
  const entries = await readdir(assetsDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isFile() || entry.name.startsWith('.')) continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (!GC_IMAGE_EXTS.has(ext)) continue;
    const isTplScaffoldPhoto = /^tpl-[^/]+\.(?:jpe?g|png|webp)$/i.test(entry.name);
    if (styleScaffoldFiles.has(entry.name) && !(canPruneTplScaffold && isTplScaffoldPhoto)) continue;
    const rel = `assets/${entry.name}`;
    if (referenced.has(rel)) continue;
    const resolved = safeResolveInside(assetsDir, [entry.name]);
    if (!resolved) continue;
    await rm(resolved, { force: true }).catch(() => {});
    removed.push(rel);
  }
  return removed;
}

const EMPTY_SLOT_WARNING_WHY_RE = /^配图槽位(?:尚未生成图片|为空)|^image slot is empty/i;

/**
 * Removes stale "empty image slot" warnings from `project.checkReport.warnings` for slot IDs that
 * have just been filled (via AI image generation or local image upload), keeping all other
 * layout/slot warnings intact.
 */
export function pruneResolvedSlotWarnings(project: StudioProject, filledSlotIds: Iterable<string>): number {
  if (!project.checkReport?.warnings || project.checkReport.warnings.length === 0) return 0;
  const filledSet = new Set<string>();
  for (const id of filledSlotIds) {
    const trimmed = String(id || '').trim();
    if (trimmed) filledSet.add(trimmed);
  }
  if (filledSet.size === 0) return 0;

  const prev = project.checkReport.warnings;
  const next = prev.filter(
    (w) => !(EMPTY_SLOT_WARNING_WHY_RE.test(w.why || '') && filledSet.has((w.text || '').trim())),
  );
  const pruned = prev.length - next.length;
  if (pruned > 0) {
    project.checkReport = { ...project.checkReport, warnings: next };
  }
  return pruned;
}

// ── M3 Outdated Library Asset AST & Fingerprint Helpers ──────────────────────

const LIB_ASSET_REL_RE = /^assets\/lib-([a-f0-9]{12})-([a-f0-9]{8})(-dark)?\.[a-z0-9]+$/i;

function parseLibAssetRelPath(
  relPath: string,
): { assetId: string; sha8: string; isInvertedDark: boolean } | null {
  const m = LIB_ASSET_REL_RE.exec(String(relPath || '').trim());
  if (!m) return null;
  const assetId = `ast_${m[1].toLowerCase()}`;
  if (!isSafeAssetId(assetId)) return null;
  return {
    assetId,
    sha8: m[2].toLowerCase(),
    isInvertedDark: Boolean(m[3]),
  };
}

function getAstAttr(el: DefaultTreeAdapterTypes.Element, name: string): string | undefined {
  const target = name.toLowerCase();
  return el.attrs?.find((a) => a.name.toLowerCase() === target)?.value;
}

function setAstAttr(el: DefaultTreeAdapterTypes.Element, name: string, value: string): void {
  const target = name.toLowerCase();
  const existing = el.attrs?.find((a) => a.name.toLowerCase() === target);
  if (existing) existing.value = value;
  else el.attrs = [...(el.attrs ?? []), { name, value }];
}

function removeAstAttr(el: DefaultTreeAdapterTypes.Element, name: string): void {
  const target = name.toLowerCase();
  el.attrs = (el.attrs ?? []).filter((a) => a.name.toLowerCase() !== target);
}

const SVG_ROOT_IGNORE_ATTRS = new Set([
  'style',
  'class',
  'id',
  'width',
  'height',
  'aria-hidden',
  'aria-label',
  'xmlns',
  'role',
]);

const SVG_METADATA_TAGS = new Set(['title', 'desc', 'metadata']);

function serializeCanonicalSvgNode(
  node: DefaultTreeAdapterTypes.Node,
  isRootSvg: boolean,
): string {
  if ('value' in node && typeof node.value === 'string') {
    const t = node.value.replace(/\s+/g, ' ').trim();
    return t ? `#t:${t}` : '';
  }
  if (!('tagName' in node)) return '';
  const el = node as DefaultTreeAdapterTypes.Element;
  const tag = getXmlLocalName(el.tagName.toLowerCase());
  if (!isRootSvg && SVG_METADATA_TAGS.has(tag)) return '';
  const attrs = (el.attrs ?? [])
    .filter((a) => {
      const k = a.name.toLowerCase();
      if (isRootSvg) {
        if (SVG_ROOT_IGNORE_ATTRS.has(k) || k.startsWith('data-')) return false;
      }
      return true;
    })
    .map((a) => `${a.name.toLowerCase()}=${a.value.replace(/\s+/g, ' ').trim()}`)
    .sort()
    .join(';');
  const kids = (el.childNodes ?? [])
    .map((c) => serializeCanonicalSvgNode(c, false))
    .filter(Boolean)
    .join('|');
  return `<${tag}[${attrs}](${kids})>`;
}

function canonicalSvgGeometryFingerprint(svgEl: DefaultTreeAdapterTypes.Element): string {
  const canonical = serializeCanonicalSvgNode(svgEl, true);
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function canonicalSvgGeometryFingerprintFromHtml(svgHtml: string): string | null {
  const frag = parseFragment(svgHtml);
  const svgEl = frag.childNodes.find(
    (n): n is DefaultTreeAdapterTypes.Element =>
      'tagName' in n && getXmlLocalName(n.tagName.toLowerCase()) === 'svg',
  );
  return svgEl ? canonicalSvgGeometryFingerprint(svgEl) : null;
}

function buildSyncedIconReplacementNode(
  oldEl: DefaultTreeAdapterTypes.Element,
  record: LibraryAssetRecord,
  inlineSvg: AssetInlineSvgResult | null | undefined,
  materializedRelPath: string | undefined,
): DefaultTreeAdapterTypes.Element | null {
  const preservedStyle = (getAstAttr(oldEl, 'style') || '').trim();
  const preservedWidth = getAstAttr(oldEl, 'width');
  const preservedHeight = getAstAttr(oldEl, 'height');
  const preservedClass = getAstAttr(oldEl, 'class');
  const preservedId = getAstAttr(oldEl, 'id');
  const preservedLabel = getAstAttr(oldEl, 'data-label');
  const preservedRole = getAstAttr(oldEl, 'data-role');

  if (inlineSvg && inlineSvg.svgTintable) {
    const frag = parseFragment(inlineSvg.svg);
    const svgEl = frag.childNodes.find(
      (n): n is DefaultTreeAdapterTypes.Element =>
        'tagName' in n && getXmlLocalName(n.tagName.toLowerCase()) === 'svg',
    );
    if (!svgEl) return null;
    const vb = getAstAttr(svgEl, 'viewBox') || inlineSvg.viewBox || record.svgMeta?.viewBox || '0 0 24 24';
    setAstAttr(svgEl, 'viewBox', vb);
    setAstAttr(svgEl, 'data-studio-icon', record.id);
    setAstAttr(svgEl, 'data-studio-icon-applied', record.id);
    setAstAttr(svgEl, 'data-asset-id', record.id);
    setAstAttr(svgEl, 'data-asset-sha', record.sha256.slice(0, 8));
    setAstAttr(svgEl, 'aria-hidden', 'true');
    if (preservedStyle) setAstAttr(svgEl, 'style', preservedStyle);
    else removeAstAttr(svgEl, 'style');
    const hasWInStyle = /(?:^|;)\s*width\s*:/i.test(preservedStyle);
    const hasHInStyle = /(?:^|;)\s*height\s*:/i.test(preservedStyle);
    if (preservedWidth && !hasWInStyle) setAstAttr(svgEl, 'width', preservedWidth);
    else removeAstAttr(svgEl, 'width');
    if (preservedHeight && !hasHInStyle) setAstAttr(svgEl, 'height', preservedHeight);
    else removeAstAttr(svgEl, 'height');
    if (preservedClass) setAstAttr(svgEl, 'class', preservedClass);
    if (preservedId) setAstAttr(svgEl, 'id', preservedId);
    if (preservedLabel) setAstAttr(svgEl, 'data-label', preservedLabel);
    if (preservedRole) setAstAttr(svgEl, 'data-role', preservedRole);
    return svgEl;
  }

  if (!materializedRelPath) return null;
  const imgFrag = parseFragment('<img>');
  const imgEl = imgFrag.childNodes.find(
    (n): n is DefaultTreeAdapterTypes.Element => 'tagName' in n,
  );
  if (!imgEl) return null;
  let style = preservedStyle;
  if (preservedWidth && !/(?:^|;)\s*width\s*:/i.test(style)) {
    const w = /^\d+(?:\.\d+)?$/.test(preservedWidth.trim()) ? `${preservedWidth.trim()}px` : preservedWidth.trim();
    style = style ? `${style.replace(/;$/, '')};width:${w};` : `width:${w};`;
  }
  if (preservedHeight && !/(?:^|;)\s*height\s*:/i.test(style)) {
    const h = /^\d+(?:\.\d+)?$/.test(preservedHeight.trim()) ? `${preservedHeight.trim()}px` : preservedHeight.trim();
    style = style ? `${style.replace(/;$/, '')};height:${h};` : `height:${h};`;
  }
  if (!/(?:^|;)\s*object-fit\s*:/i.test(style)) {
    style = style ? `${style.replace(/;$/, '')};object-fit:contain;` : 'object-fit:contain;';
  }
  setAstAttr(imgEl, 'data-studio-icon', record.id);
  setAstAttr(imgEl, 'data-studio-icon-applied', record.id);
  setAstAttr(imgEl, 'data-asset-id', record.id);
  setAstAttr(imgEl, 'src', materializedRelPath);
  if (style) setAstAttr(imgEl, 'style', style);
  setAstAttr(imgEl, 'alt', '');
  if (preservedClass) setAstAttr(imgEl, 'class', preservedClass);
  if (preservedId) setAstAttr(imgEl, 'id', preservedId);
  if (preservedLabel) setAstAttr(imgEl, 'data-label', preservedLabel);
  if (preservedRole) setAstAttr(imgEl, 'data-role', preservedRole);
  return imgEl;
}

const EXCLUSIVE_REFERENCE_ASSET_INTENT_RE =
  /(?:仅|只|单纯|纯粹)(?:作|做|用于|用来|供|当作)(?:风格|视觉|配色|构图|氛围|画风|版式|样式|设计|排版)?参考|(?:作为|当作)(?:风格|视觉|配色|构图|氛围|画风|版式|样式)?参考(?:即可|就行|而已)|(?:不必|不要|不用|无需|别)(?:原图|直接)?(?:贴入|放入|放进|插入|嵌入|放(?:到|进|入|在)\s*(?:第\s*[0-9一二三四五六七八九十两百]+\s*页|P\s*\d+|页面|PPT|幻灯片|封面|首页|尾页))|\b(?:style|visual)\s+reference(?:\s+only)?\b|\b(?:for\s+)?reference\s+only\b/i;

const MANDATORY_ASSET_INTENT_RE =
  /原样(?:放|使用|展示|保留|呈现|嵌入|贴|置入|插入)|(?<!不(?:要|用|必)?|别|勿|无需|非)直接(?:使用|放|插入|嵌入|嵌|贴|置入|展示|复用)|(?<!不(?:要|用|必)?|别|勿|无需|非)(?:放|插|贴|置|加|嵌|排)(?:入|进)?(?:到|进|入|在)\s*(?:第\s*[0-9一二三四五六七八九十两百]+\s*页|P\s*\d+|封面|首页|封底|尾页|末页|目录页|过渡页|页眉|页脚|左上角|右上角|左下角|右下角|正中|右侧|左侧|主图位?|配图位?)|(?<!不(?:要|用|必)?|别|勿|无需|非)(?:使用|采用|启用|用|贴|放|展示|呈现)这(?:几张|张|幅|个|份)?(?:图(?:片)?|素材|架构图|产品图|截图|照片|图标|logo|标识)|(?<!不(?:要|用|必)?|别|勿|无需|非)(?:作为|当作|用作|设为)(?:本稿|本次|当前|整套|第\s*[0-9一二三四五六七八九十两百]+\s*页|P\s*\d+)?(?:封面(?:图)?|配图|主图|背景图|插图|产品图|架构图|品牌\s*logo|默认\s*logo|页眉\s*logo|封面\s*logo|logo)|(?:必须|务必|一定(?:要)?)(?:使用|放|插入|嵌入|保留|展示|加上|带上|用上)|\b(?:must\s+use|use\s+directly|(?:put|place|insert|embed)\b[^，,。；;！？!?\n\r]{0,32}\b(?:on|in|into)\s+(?:slide|page|cover)\b|as\s+(?:the\s+)?(?:cover|brand\s+logo|main\s+image))\b/i;

const REFERENCE_ASSET_INTENT_RE =
  /(?:仅|只|单纯|纯粹)(?:作|做|用于|用来|供|当作)(?:风格|视觉|配色|构图|氛围|画风|版式|样式|设计|排版)?参考|(?:作为|当作)(?:风格|视觉|配色|构图|氛围|画风|版式|样式)参考|(?:作为|当作)参考(?=$|[\s，,。；;！!？?、：:）)】」』]|即可|就行|而已|用(?:途)?)|(?:不必|不要|不用|无需|别)(?:原图|直接)?(?:贴入|放入|放进|插入|嵌入|放(?:到|进|入|在)\s*(?:第\s*[0-9一二三四五六七八九十两百]+\s*页|P\s*\d+|页面|PPT|幻灯片|封面|首页|尾页))|参考(?:一下)?(?:这|该|此)?(?:几张|张|幅|份|组|个)?(?:图(?:片)?|素材|视觉稿|截图|封面|logo|标识)?(?:的)?(?:风格|配色|构图|画风|视觉|调性|氛围|版式|样式)|参考(?:这|该|此)(?:几张|张|幅|个)(?:图(?:片)?|素材|视觉稿|截图|logo|标识)?|(?:风格|视觉|画风|配色|构图|版式)参考|(?:风格|画风|视觉|调性|配色)(?:类似|相近|接近|一致|对齐)|按(?:照)?(?:这|该|此)(?:几张|张|幅|个)?(?:图(?:片)?|素材|视觉稿|截图|logo|标识)?(?:的)?(?:风格|画风|配色|视觉|调性|版式)|(?:这(?:几张|张|幅|个)?)?(?:图(?:片)?|素材|配图|截图|logo|标识)(?:仅作|只作|仅做|只做|作为|留作|用作|当作)?备选|备选(?:图(?:片)?|素材|配图|封面|视觉)|酌情(?:使用|选用|采用)|\b(?:style|visual)\s+reference(?:\s+only)?\b|\b(?:for\s+)?reference\s+only\b/i;

const ASSET_NAME_EXT_RE = /\.(?:png|jpe?g|webp|gif|svg|avif|bmp|ico|pdf|pptx?)$/i;
const SIMPLE_ASSET_LIST_CONNECTOR_RE = /^\s*(?:[和与及跟、&/]|以及|还有|and)\s*$/i;
const LEADING_SPLIT_CONNECTOR_RE =
  /(?:同时|另外|此外|而|但是|但|不过|并且|并将|并把|再把|再将|并|把|将|对|至于)\s*$/;
const CLAUSE_SPLIT_RE = /([，,。；;！？!?\n\r]+)/;
const MAJOR_CLAUSE_SEP_RE = /[。；;！？!?\n\r]/;
const GENERIC_AT_MENTION_RE =
  /(?:^|[^A-Za-z0-9._%+@-])(@[^\s@\uFFFC，,。；;！？!?:：、()（）【】「」『』<>《》"']+)/g;

function classifyAssetRoleInText(snippet: string): 'mandatory' | 'reference' | null {
  const clean = String(snippet || '').trim();
  if (!clean) return null;
  if (EXCLUSIVE_REFERENCE_ASSET_INTENT_RE.test(clean)) return 'reference';
  if (MANDATORY_ASSET_INTENT_RE.test(clean)) return 'mandatory';
  if (REFERENCE_ASSET_INTENT_RE.test(clean)) return 'reference';
  return null;
}

function classifyAssetRoleInClauses(clauses: ReadonlyArray<{ text: string }>): 'mandatory' | 'reference' | null {
  if (clauses.length === 0) return null;
  let hasMandatory = false;
  let hasReference = false;
  for (const clause of clauses) {
    const t = clause.text.trim();
    if (!t) continue;
    if (EXCLUSIVE_REFERENCE_ASSET_INTENT_RE.test(t)) return 'reference';
    if (MANDATORY_ASSET_INTENT_RE.test(t)) hasMandatory = true;
    else if (REFERENCE_ASSET_INTENT_RE.test(t)) hasReference = true;
  }
  if (hasMandatory) return 'mandatory';
  if (hasReference) return 'reference';
  return null;
}

function stripKnownAssetExt(name: string): string {
  const trimmed = name.trim();
  const stem = trimmed.replace(ASSET_NAME_EXT_RE, '').trim();
  return stem || trimmed;
}

function normalizeAssetMatchKey(name: string): string {
  return stripKnownAssetExt(name).replace(/\s+/g, '').toLowerCase();
}

function escapeRegExpLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildAssetCandidateRegex(candidate: string): RegExp {
  const chars = Array.from(candidate);
  let pattern = '';
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i];
    if (/\s/.test(ch)) {
      const spaceStart = i;
      while (i + 1 < chars.length && /\s/.test(chars[i + 1])) i += 1;
      const prev = spaceStart > 0 ? chars[spaceStart - 1] : '';
      const next = i + 1 < chars.length ? chars[i + 1] : '';
      const bothAsciiWord = /[A-Za-z0-9_]/.test(prev) && /[A-Za-z0-9_]/.test(next);
      pattern += bothAsciiWord ? '\\s+' : '\\s*';
      continue;
    }
    if (i > 0 && !/\s/.test(chars[i - 1])) {
      const prev = chars[i - 1];
      const cjkAsciiBoundary =
        (/[\u4E00-\u9FFF]/.test(prev) && /[A-Za-z0-9]/.test(ch)) ||
        (/[A-Za-z0-9]/.test(prev) && /[\u4E00-\u9FFF]/.test(ch));
      if (cjkAsciiBoundary) {
        pattern += '\\s*';
      }
    }
    pattern += escapeRegExpLiteral(ch);
  }
  const pureAsciiShort = /^[A-Za-z0-9_]$/.test(candidate);
  const startsAscii = /^[A-Za-z0-9_-]/.test(candidate);
  const endsAscii = /[A-Za-z0-9_-]$/.test(candidate);
  const leading = pureAsciiShort ? '@' : startsAscii ? '(?:@|(?<![A-Za-z0-9_-]))' : '@?';
  const trailing = endsAscii ? '(?![A-Za-z0-9_-])' : '';
  return new RegExp(`${leading}${pattern}${trailing}`, 'gi');
}

function expandAssetNameCandidates(rawName: string): string[] {
  const trimmed = rawName.trim();
  if (!trimmed) return [];
  const out = new Set<string>([trimmed]);
  const stem = stripKnownAssetExt(trimmed);
  if (stem) out.add(stem);
  return [...out];
}

function inferAssetRoleHintForAssetNames(
  text: string,
  targetNames: ReadonlyArray<string | undefined>,
  allAssetNames?: ReadonlyArray<string>,
): 'mandatory' | 'reference' {
  const clean = String(text || '').trim();
  if (!clean) return 'mandatory';

  const cleanTargetNames = [...new Set(targetNames.map((n) => (n || '').trim()).filter(Boolean))];
  if (cleanTargetNames.length === 0) {
    return inferAssetRoleHintFromPrompt(clean);
  }

  const targetKeys = new Set(cleanTargetNames.map(normalizeAssetMatchKey));
  const candidateEntries: Array<{ text: string; assetKey: number }> = [];
  const seenCandidatePairs = new Set<string>();
  const addCandidates = (rawName: string, assetKey: number): void => {
    for (const cand of expandAssetNameCandidates(rawName)) {
      const pairKey = `${assetKey}:${cand.toLowerCase()}`;
      if (seenCandidatePairs.has(pairKey)) continue;
      seenCandidatePairs.add(pairKey);
      candidateEntries.push({ text: cand, assetKey });
    }
  };

  for (const name of cleanTargetNames) {
    addCandidates(name, 0);
  }

  const otherKeyByNorm = new Map<string, number>();
  let nextOtherKey = 1;
  for (const rawOther of allAssetNames ?? []) {
    const other = (rawOther || '').trim();
    if (!other) continue;
    const norm = normalizeAssetMatchKey(other);
    if (!norm || targetKeys.has(norm)) continue;
    let key = otherKeyByNorm.get(norm);
    if (key === undefined) {
      key = nextOtherKey++;
      otherKeyByNorm.set(norm, key);
    }
    addCandidates(other, key);
  }

  // Longer candidate names match first so e.g. "竞品Logo" claims its span before "Logo".
  candidateEntries.sort((a, b) => b.text.length - a.text.length || a.assetKey - b.assetKey);

  interface AssetMentionSpan {
    start: number;
    end: number;
    assetKey: number;
  }

  const mentions: AssetMentionSpan[] = [];
  const overlapsExisting = (start: number, end: number): boolean =>
    mentions.some((m) => start < m.end && end > m.start);

  for (const entry of candidateEntries) {
    const re = buildAssetCandidateRegex(entry.text);
    let m: RegExpExecArray | null;
    while ((m = re.exec(clean)) !== null) {
      const start = m.index;
      const end = m.index + m[0].length;
      if (end > start && !overlapsExisting(start, end)) {
        mentions.push({ start, end, assetKey: entry.assetKey });
      }
      if (m[0].length === 0) re.lastIndex += 1;
    }
  }

  // Also capture any other explicit `@mention` tokens even when `allAssetNames` was not provided.
  let syntheticOtherKey = -1;
  const genericRe = new RegExp(GENERIC_AT_MENTION_RE.source, GENERIC_AT_MENTION_RE.flags);
  let gm: RegExpExecArray | null;
  while ((gm = genericRe.exec(clean)) !== null) {
    const token = gm[1];
    const tokenStart = gm.index + gm[0].length - token.length;
    const tokenEnd = tokenStart + token.length;
    if (!overlapsExisting(tokenStart, tokenEnd)) {
      mentions.push({ start: tokenStart, end: tokenEnd, assetKey: syntheticOtherKey-- });
    }
  }

  if (mentions.length === 0) {
    return inferAssetRoleHintFromPrompt(clean);
  }

  mentions.sort((a, b) => a.start - b.start || a.end - b.end);

  interface PromptClause {
    start: number;
    end: number;
    text: string;
    assetKeys: Set<number>;
    role: 'mandatory' | 'reference' | null;
    precededByMajorSep: boolean;
    mentionsOnly: boolean;
  }

  // Split by punctuation while tracking exact character offsets and separator strength.
  const rawClauses: Array<{ start: number; end: number; text: string; precededByMajorSep: boolean }> = [];
  const parts = clean.split(CLAUSE_SPLIT_RE);
  let offset = 0;
  let pendingMajorSep = false;
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    const partStart = offset;
    const partEnd = offset + part.length;
    offset = partEnd;
    if (i % 2 === 1) {
      if (MAJOR_CLAUSE_SEP_RE.test(part)) pendingMajorSep = true;
      continue;
    }
    if (!part.trim()) continue;
    rawClauses.push({
      start: partStart,
      end: partEnd,
      text: part,
      precededByMajorSep: pendingMajorSep,
    });
    pendingMajorSep = false;
  }

  // Refine clauses that contain multiple distinct assets with separate predicates (without commas).
  const clauses: PromptClause[] = [];
  const pushClause = (start: number, end: number, precededByMajorSep: boolean): void => {
    const textSlice = clean.slice(start, end);
    if (!textSlice.trim()) return;
    const clauseMentions = mentions.filter((m) => m.start >= start && m.end <= end);
    const assetKeys = new Set(clauseMentions.map((m) => m.assetKey));
    let remainder = textSlice;
    for (let i = clauseMentions.length - 1; i >= 0; i -= 1) {
      const m = clauseMentions[i];
      remainder = remainder.slice(0, m.start - start) + remainder.slice(m.end - start);
    }
    const mentionsOnly =
      clauseMentions.length > 0 &&
      remainder.replace(/[\s，,、：:()（）【】「」『』《》"']/g, '').length === 0;
    clauses.push({
      start,
      end,
      text: textSlice,
      assetKeys,
      role: classifyAssetRoleInText(textSlice),
      precededByMajorSep,
      mentionsOnly,
    });
  };

  for (const rc of rawClauses) {
    const inside = mentions.filter((m) => m.start >= rc.start && m.end <= rc.end);
    if (inside.length <= 1) {
      pushClause(rc.start, rc.end, rc.precededByMajorSep);
      continue;
    }
    let segStart = rc.start;
    let firstSeg = true;
    for (let i = 1; i < inside.length; i += 1) {
      const prev = inside[i - 1];
      const curr = inside[i];
      if (prev.assetKey === curr.assetKey) continue;
      const between = clean.slice(prev.end, curr.start);
      if (SIMPLE_ASSET_LIST_CONNECTOR_RE.test(between)) continue;
      const leadMatch = LEADING_SPLIT_CONNECTOR_RE.exec(between);
      const splitAt = leadMatch ? prev.end + leadMatch.index : curr.start;
      if (splitAt > segStart) {
        pushClause(segStart, splitAt, firstSeg ? rc.precededByMajorSep : false);
        segStart = splitAt;
        firstSeg = false;
      }
    }
    pushClause(segStart, rc.end, firstSeg ? rc.precededByMajorSep : false);
  }

  // Assign trailing unowned clauses to their preceding asset-owning clause within the same sentence,
  // while keeping leading unowned clauses before the first mention as global modifiers.
  const firstOwnedIdx = clauses.findIndex((c) => c.assetKeys.size > 0);
  const leadingGlobalClauses = firstOwnedIdx > 0 ? clauses.slice(0, firstOwnedIdx) : [];
  const attachedOwners = new Map<number, Set<number>>();
  let lastOwnedClause: PromptClause | null = null;
  for (let i = 0; i < clauses.length; i += 1) {
    const c = clauses[i];
    if (c.assetKeys.size > 0) {
      lastOwnedClause = c;
      continue;
    }
    if (i < firstOwnedIdx || !lastOwnedClause) continue;
    const hasConflictingRole =
      lastOwnedClause.role !== null && c.role !== null && c.role !== lastOwnedClause.role;
    const shouldAttach =
      !hasConflictingRole &&
      (!c.precededByMajorSep || (lastOwnedClause.mentionsOnly && lastOwnedClause.role === null));
    if (shouldAttach) {
      attachedOwners.set(i, lastOwnedClause.assetKeys);
    } else {
      lastOwnedClause = null;
    }
  }

  const directTargetClauses = clauses.filter((c) => c.assetKeys.has(0));
  if (directTargetClauses.length > 0) {
    const directRole = classifyAssetRoleInClauses(directTargetClauses);
    if (directRole) return directRole;

    const attachedTargetClauses = clauses.filter((_, idx) => attachedOwners.get(idx)?.has(0));
    const attachedRole = classifyAssetRoleInClauses(attachedTargetClauses);
    if (attachedRole) return attachedRole;

    const leadingRole = classifyAssetRoleInClauses(leadingGlobalClauses);
    if (leadingRole) return leadingRole;

    return 'mandatory';
  }

  // Target asset was not explicitly named in the prompt, while other assets were.
  // Infer only from truly global/unowned clauses so another asset's local modifier does not leak.
  const unownedGlobalClauses = clauses.filter(
    (c, idx) => c.assetKeys.size === 0 && !attachedOwners.has(idx),
  );
  return classifyAssetRoleInClauses(unownedGlobalClauses) ?? 'mandatory';
}

export function inferAssetRoleHintForAsset(
  text: string,
  assetName?: string,
  allAssetNames?: ReadonlyArray<string>,
): 'mandatory' | 'reference' {
  return inferAssetRoleHintForAssetNames(text, [assetName], allAssetNames);
}

export function inferAssetRoleHintFromPrompt(text: string): 'mandatory' | 'reference' {
  const clean = String(text || '').trim();
  if (!clean) return 'mandatory';
  return classifyAssetRoleInText(clean) ?? 'mandatory';
}

function isVideoAssetSrc(rawSrc: string): boolean {
  const clean = String(rawSrc || '').trim().split(/[?#]/)[0];
  if (!clean) return false;
  return STUDIO_VIDEO_EXTS.has(path.extname(clean).toLowerCase());
}

function isVideoImageSlotElement(el: DefaultTreeAdapterTypes.Element, rawSrc?: string): boolean {
  const media = (getAstAttr(el, 'media') || '').trim().toLowerCase();
  if (media === 'video') return true;
  const src = rawSrc !== undefined ? rawSrc : (getAstAttr(el, 'src') || '').trim();
  return isVideoAssetSrc(src);
}

function isLibraryShaUpToDate(projSha: string | undefined, currentSha: string): boolean {
  const s = (projSha || '').trim().toLowerCase();
  if (!s) return false;
  const cur = currentSha.trim().toLowerCase();
  return s === cur || (s.length === 8 && cur.startsWith(s));
}

function collectShowcaseImageRelPaths(spec: ShowcaseSpec): string[] {
  const paths: string[] = [];
  const pushIfImage = (raw: string | undefined, mediaType?: 'image' | 'video'): void => {
    if (!raw || mediaType === 'video' || isVideoAsset(raw, mediaType) || isVideoAssetSrc(raw)) return;
    const norm = normalizeSyncedMediaRelPath(raw);
    if (norm) paths.push(norm);
  };
  for (const block of spec.blocks ?? []) {
    if (block.kind === 'window-frame' || block.kind === 'ui-callout') {
      pushIfImage(block.asset, block.mediaType);
      pushIfImage(block.poster, 'image');
    } else if (block.kind === 'bento-showcase') {
      for (const cell of block.cells ?? []) {
        pushIfImage(cell.asset, cell.mediaType);
        pushIfImage(cell.poster, 'image');
      }
    }
  }
  return paths;
}

function syncShowcaseSpecWithPlans(
  spec: ShowcaseSpec,
  matchPlan: (
    rawPath: string | undefined,
    mediaType?: 'image' | 'video',
  ) => { newRelPath?: string; record: LibraryAssetRecord } | undefined,
): { nextSpec: ShowcaseSpec; mutated: boolean } {
  const nextSpec = structuredClone(spec);
  let mutated = false;

  const applyPlanToMediaRef = (target: {
    asset?: string;
    mediaType?: 'image' | 'video';
    poster?: string;
    assetWidth?: number;
    assetHeight?: number;
  }): void => {
    if (target.asset) {
      const plan = matchPlan(target.asset, target.mediaType);
      if (plan?.newRelPath) {
        const nextWidth = plan.record.width ?? plan.record.visionSummary?.width;
        const nextHeight = plan.record.height ?? plan.record.visionSummary?.height;
        if (target.asset !== plan.newRelPath) {
          target.asset = plan.newRelPath;
          mutated = true;
        }
        if (nextWidth !== undefined && target.assetWidth !== nextWidth) {
          target.assetWidth = nextWidth;
          mutated = true;
        }
        if (nextHeight !== undefined && target.assetHeight !== nextHeight) {
          target.assetHeight = nextHeight;
          mutated = true;
        }
      }
    }
    if (target.poster) {
      const posterPlan = matchPlan(target.poster, 'image');
      if (posterPlan?.newRelPath && target.poster !== posterPlan.newRelPath) {
        target.poster = posterPlan.newRelPath;
        mutated = true;
      }
    }
  };

  for (const block of nextSpec.blocks ?? []) {
    if (block.kind === 'window-frame' || block.kind === 'ui-callout') {
      applyPlanToMediaRef(block);
    } else if (block.kind === 'bento-showcase') {
      for (const cell of block.cells ?? []) {
        applyPlanToMediaRef(cell);
      }
    }
  }

  return { nextSpec, mutated };
}

function updateShowcaseRootTransientAttrs(
  parent: DefaultTreeAdapterTypes.ParentNode,
  revision: number,
  editKey: string,
): void {
  for (const child of parent.childNodes ?? []) {
    if (!('tagName' in child)) continue;
    const el = child as DefaultTreeAdapterTypes.Element;
    if (getAstAttr(el, 'data-primitive-root') === 'showcase') {
      setAstAttr(el, 'data-primitive-revision', String(revision));
      setAstAttr(el, 'data-primitive-key', editKey);
      return;
    }
    updateShowcaseRootTransientAttrs(el, revision, editKey);
  }
}
