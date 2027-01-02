import { tr } from './i18n';
import { withOutputLanguage } from './output-language';
import {
  resolveAndMaterializeSlideAssets,
  type ResolveSlideAssetsResult,
} from './asset-materialize';
import { preRecallCandidateIconsForSlide } from './asset-search';
import { computeSvgTintable, isAssetVisibleForWiki } from './asset-store';
import { businessSystem, generateBusinessPage, columnSchema, columnSystem, generateColumnPage, type GeneratedSlideResult } from './studio-charts/generate';
import type { SlideRoute } from './studio-charts/route';
import {
  generateShowcaseSlideFromRoute,
  SHOWCASE_SYSTEM_PROMPT,
  type ShowcaseRoute,
} from './studio-showcase/route';
import { formatBriefContext } from './brief-reader';
import { editableFrame } from './studio-fixed-layout';
import { AgyJsonSession, AgyJsonSessionOptions, generateJsonViaAgyCli, withAgyJsonSession } from './agy-cli';
import { generateJsonViaClaudeCli } from './claude-cli';
import { generateJsonViaCodexCli } from './codex-cli';
import { BATCH_GEMINI_EXPLICIT_CACHE_MIN_CHARS } from './gemini-cache';
import { generateJson, LlmError } from './llm';
import { extractCompletedArrayObjects, isLikelyTruncatedJsonError } from './llm-json';
import {
  applySlideChromeModeToHtml,
  AUTO_LAYOUT_ID,
  buildStandardPageShell,
  deckTextLanguage,
  extractLayoutSection,
  extractSlidePlainText,
  extractSlideVisualOutline,
  extractSlotsFromSections,
  getStyleDnaSummary,
  getStyleDocs,
  getStylePreset,
  hasLayout,
  isAutoLayout,
  isValidStyleId,
  listStyleCatalogs,
  listStyleIds,
  resolveValidStyleId,
  sanitizeSectionHtml,
  updateSlotInSectionHtml,
} from './ppt-styles';
import { cleanGeneratedScript, normalizeScriptText, scriptLength, scriptTarget } from './pace';
import { defaultBannedWords, resolveActiveCustomStyle, SCRIPT_STYLE, speakerStylePrompt } from './script-style';
import {
  auditDeckSpokenPatterns,
  auditGuidanceCard,
  auditScriptText,
  FIXED_FRAME_COPY_RULE,
  SLIDE_COPY_FIDELITY_RULE,
} from './studio-copy-rules';
import {
  buildPlaybookScriptCoachDirective,
  getDeckPlaybook,
  resolveEffectivePlaybookProfile,
  resolveSlideChromeMode,
} from './studio-playbooks';
import {
  activeCardModel,
  activeLlmProvider,
  currentSettings,
  paceSettings,
  resolveLlmProfileAuth,
  resolveStudioAgentForChannel,
  studioAgentSettings,
} from './settings';
import {
  AgyEffortLevel,
  DeckBrief,
  DeckCheckIssue,
  DeckPlaybookId,
  LibraryAssetRecord,
  PptStyleId,
  SlideCards,
  StudioChatChannel,
  StudioOutline,
  StudioOutlineSlide,
  StudioProject,
  StudioScriptRewriteAction,
  StudioSlide,
  StudioTemplateDraft,
  StudioTokenUsage,
  StudioUploadedImage,
  TemplateSlideLayoutMeta,
} from './types';

const str = (description: string) => ({ type: 'STRING', description });
const num = (description: string) => ({ type: 'INTEGER', description });
const list = (description: string) => ({ type: 'ARRAY', items: { type: 'STRING' }, description });
const obj = (properties: Record<string, object>, propertyOrdering?: string[]) => ({
  type: 'OBJECT',
  properties,
  required: Object.keys(properties),
  ...(propertyOrdering ? { propertyOrdering } : {}),
});

const RETRYABLE = new Set([429, 500, 502, 503, 504]);

async function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise((r) => setTimeout(r, ms));
  if (signal.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function withRetry<T>(call: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await call();
    } catch (err) {
      if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) throw err;
      if (err instanceof SyntaxError || isLikelyTruncatedJsonError(err)) throw err;
      const status = err instanceof LlmError ? err.status : -1;
      const isTransientNetwork = status === -1 && err instanceof TypeError;
      if ((!RETRYABLE.has(status) && !isTransientNetwork) || attempt >= 2) throw err;
      await sleepAbortable(1800 * 2 ** attempt, signal);
    }
  }
}

const CLI_RETRYABLE_RE =
  /\b(?:429|500|502|503|504|529)\b|rate[\s_-]*limit|too many requests|overloaded|temporarily unavailable|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|超时|timed out/i;

async function withCliRetry<T>(call: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await call();
    } catch (err) {
      if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      if (/未授权|登录失效|unauthorized|not logged in|authentication required/i.test(msg)) throw err;
      if (!CLI_RETRYABLE_RE.test(msg) || attempt >= 2) throw err;
      const baseMs = 2000 * 2 ** attempt;
      const jitter = Math.round(Math.random() * 600);
      await sleepAbortable(baseMs + jitter, signal);
    }
  }
}

function resolveScriptAgyEffort(configured?: AgyEffortLevel): AgyEffortLevel | undefined {
  // Always honor the user's explicit effort choice (e.g. `low` stays fast instead of silently
  // multiplying thinking latency across every script batch turn).
  return configured || undefined;
}

async function generateStudioJson<T>(
  model: string,
  systemPrompt: string,
  userContent: string | { staticPrefix: string; dynamicSuffix: string },
  schema: Record<string, unknown>,
  opts?: {
    channel?: StudioChatChannel;
    signal?: AbortSignal;
    cacheKey?: string;
    minChars?: number;
    temperature?: number;
    stream?: boolean;
    timeoutMs?: number;
    effortOverride?: AgyEffortLevel;
    onText?: (text: string) => void;
    onUsage?: (usage: StudioTokenUsage) => void;
  },
): Promise<T> {
  const joinedText =
    typeof userContent === 'string'
      ? userContent
      : [userContent.staticPrefix, userContent.dynamicSuffix].filter(Boolean).join('\n\n');
  const resolved = resolveStudioAgentForChannel(opts?.channel ?? 'deck');
  if (resolved.engine === 'codex-cli') {
    return withCliRetry(
      () =>
        generateJsonViaCodexCli<T>(systemPrompt, joinedText, schema, {
          model: resolved.codexModel,
          effort: resolved.codexEffort,
          timeoutMs: opts?.timeoutMs,
          signal: opts?.signal,
          onUsage: opts?.onUsage,
        }),
      opts?.signal,
    );
  }
  if (resolved.engine === 'antigravity-cli') {
    return withCliRetry(
      () =>
        generateJsonViaAgyCli<T>(systemPrompt, joinedText, schema, {
          model: resolved.agyModel,
          effort: opts?.effortOverride ?? resolved.agyEffort,
          timeoutMs: opts?.timeoutMs,
          signal: opts?.signal,
          onText: opts?.onText,
          onUsage: opts?.onUsage,
        }),
      opts?.signal,
    );
  }
  if (resolved.engine === 'claude-cli') {
    // Claude Code CLI caches `--system-prompt` automatically across single-turn `-p` calls.
    // Folding `staticPrefix` (style.md + outline + shared brief) into `--system-prompt` while keeping
    // only per-slide `dynamicSuffix` on stdin lets all N slides in a batch share one warm system cache!
    const effectiveSystem =
      typeof userContent === 'string' || !userContent.staticPrefix.trim()
        ? systemPrompt
        : `${systemPrompt.trim()}\n\n${userContent.staticPrefix.trim()}`;
    const effectiveUser =
      typeof userContent === 'string' || !userContent.staticPrefix.trim()
        ? joinedText
        : userContent.dynamicSuffix.trim() || joinedText;
    return withCliRetry(
      () =>
        generateJsonViaClaudeCli<T>(effectiveSystem, effectiveUser, schema, {
          model: resolved.claudeModel,
          timeoutMs: opts?.timeoutMs,
          signal: opts?.signal,
          onUsage: opts?.onUsage,
        }),
      opts?.signal,
    );
  }
  const parts =
    typeof userContent === 'string'
      ? [{ text: userContent }]
      : [
          ...(userContent.staticPrefix ? [{ text: userContent.staticPrefix }] : []),
          ...(userContent.dynamicSuffix ? [{ text: userContent.dynamicSuffix }] : []),
        ];
  if (resolved.isScriptOverride) {
    const profileAuth = resolved.builtinProfileId
      ? resolveLlmProfileAuth(resolved.builtinProfileId)
      : null;
    const effectiveProvider = profileAuth?.profile.provider ?? activeLlmProvider();
    const effectiveModel = resolved.builtinModel || profileAuth?.profile.model || model;
    return withRetry(
      () =>
        generateJson<T>(effectiveModel, systemPrompt, parts, schema, {
          ...opts,
          provider: effectiveProvider,
          ...(effectiveProvider === 'openai' && profileAuth?.profile.baseUrl
            ? { baseUrl: profileAuth.profile.baseUrl }
            : {}),
          ...(profileAuth ? { apiKey: profileAuth.key } : {}),
          thinkingEffort: resolved.builtinThinkingEffort,
        }),
      opts?.signal,
    );
  }
  return withRetry(() => generateJson<T>(model, systemPrompt, parts, schema, opts), opts?.signal);
}

function cleanSectionHtml(raw: string, fallbackTemplate: string): string {
  let s = (raw || '').trim();
  s = s.replace(/^```(?:html)?\s*/i, '').replace(/\s*```$/i, '').trim();
  // Use greedy match so an inner nested <section> never truncates the outer slide section!
  const m = s.match(/<section\b[\s\S]*<\/section>/i);
  if (!m) return fallbackTemplate;
  // Never allow <script> tags inside a generated <section>
  return m[0].replace(/<script\b[\s\S]*?<\/script>/gi, '').trim();
}

const LEAKED_TEMPLATE_PLACEHOLDER_RE = /<!--\s*CONTENT_AREA\s*-->|\{\{(?:CHAPTER|TITLE|CONCLUSION|BRAND|PROJECT|PAGE_NUM|PAGE_TOTAL)\}\}/;

function detectGeneratedSlideDefects(
  rawSectionHtml: string | undefined,
  cleanedHtml: string,
  opts?: { requireScript?: string; isTemplate?: boolean },
): string[] {
  const defects: string[] = [];
  const raw = (rawSectionHtml || '').trim();
  if (!raw || !/<section\b[\s\S]*<\/section>/i.test(raw)) {
    defects.push('输出缺少完整闭合的 <section ...>...</section> 结构');
  }
  if (/<!--\s*CONTENT_AREA\s*-->/.test(cleanedHtml)) {
    defects.push('保留了未替换的 <!-- CONTENT_AREA --> 占位注释');
  }
  if (!opts?.isTemplate && LEAKED_TEMPLATE_PLACEHOLDER_RE.test(cleanedHtml)) {
    defects.push('残留未替换的 {{...}} 模板占位变量');
  }
  if (opts?.requireScript !== undefined && !opts.requireScript.trim()) {
    defects.push('口播逐字稿 script 不能为空');
  }
  return defects;
}

const STRUCTURAL_FRAME_LAYOUTS = new Set(['cover', 'closing', 'toc', 'chapter']);

// ── Stage 2: Design-System Consistent + Content-Driven Slide Composer & Cards ──

// Keep slide output schema 100% static across all slides so OpenAI-compatible `system` prompt
// (which appends `schemaPrompt(schema)`) and Gemini `responseSchema` stay byte-identical and
// share KV-cache across the entire batch! Speaker scripts are decoupled and generated cohesively
// over the finished deck in a dedicated pass (`generateDeckScripts`).
export const SLIDE_HTML_SCHEMA = obj(
  {
    sectionHtml: str(
      '完整渲染的单个 1920×1080 <section ...>...</section> HTML 字符串。页面外框（底色/边距/页眉/页码/页脚/装饰线）与色板字号严格统一于本套风格规范，内容安全区内完全依据本页真实要点自由组织最合理的版面结构，1920×1080 零溢出，彻底杜绝“品牌名称”“智能运营平台”等占位词',
    ),
  },
  ['sectionHtml'],
);

// Align with main Studio Agent (`inlineFullBrief <= 36_000`) so medium/large briefs (20k–36k chars)
// stay inside the shared cached `staticPrefix` instead of busting cache with N × 6k per-slide chunks!
export const SHARED_BRIEF_INLINE_MAX_CHARS = 36_000;

export function isKeynoteMinimalChapter(
  slideSpec: Pick<StudioOutlineSlide, 'layoutId' | 'pointsMarkdown'>,
  playbookId?: DeckPlaybookId,
): boolean {
  if (playbookId !== 'keynote-speech') return false;
  if ((slideSpec.layoutId || '').trim() !== 'chapter') return false;
  const pointLines = (slideSpec.pointsMarkdown || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return pointLines.length <= 1;
}

function formatBoundOutlineAssetsForPrefix(
  outline: StudioOutline,
  visibleLibraryRecords?: ReadonlyArray<LibraryAssetRecord>,
  activeWikiId?: string | null,
): string {
  const seenIds = new Set<string>();
  const orderedIds: string[] = [];
  for (const slide of outline.slides) {
    for (const ref of slide.assetRefs ?? []) {
      const id = String(ref?.assetId || '').trim();
      if (!id || seenIds.has(id)) continue;
      seenIds.add(id);
      orderedIds.push(id);
    }
  }
  if (orderedIds.length === 0) return '';

  const visibleById = new Map<string, LibraryAssetRecord>();
  for (const rec of visibleLibraryRecords ?? []) {
    if (activeWikiId === undefined || isAssetVisibleForWiki(rec, activeWikiId)) {
      visibleById.set(rec.id, rec);
    }
  }

  const lines: string[] = [];
  for (const id of orderedIds) {
    const rec = visibleById.get(id);
    if (visibleLibraryRecords && !rec) continue;
    if (rec) {
      const dims = rec.width && rec.height ? `${rec.width}x${rec.height}` : rec.ext.toUpperCase();
      const ratio = rec.aspectRatio ? `ratio=${Number(rec.aspectRatio.toFixed(2))}` : '';
      const bg = rec.pixelMeta?.backgroundType ? `bg=${rec.pixelMeta.backgroundType}` : '';
      const recBg = rec.pixelMeta?.recommendedBg ? `推荐底色=${rec.pixelMeta.recommendedBg}` : '';
      const tint = computeSvgTintable(rec) ? '单色矢量(data-studio-icon)' : '';
      const meta = [rec.kind, dims, ratio, bg, recBg, tint].filter(Boolean).join('｜');
      const desc = (rec.description || rec.aiDescription || rec.visionSummary?.screenTitle || '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 48);
      lines.push(`- \`${rec.id}\` 《${rec.name}》[${meta}]${desc ? `：${desc}` : ''}`);
    } else {
      lines.push(`- \`${id}\`（已绑定资源库素材）`);
    }
  }

  if (lines.length === 0) return '';
  return [
    '## 本大纲已绑定的资源库资产清单（全篇共用，引用位图/产品图/复杂图用 `src="asset://<assetId>"`，单色图标用 `<span data-studio-icon="<assetId>" style="..."></span>`，严禁编造清单外 ID）',
    ...lines,
  ].join('\n');
}

function formatAssignedSlideAssetsBlock(
  slideSpec: StudioOutlineSlide,
  slideIndex: number,
  visibleLibraryRecords?: ReadonlyArray<LibraryAssetRecord>,
  activeWikiId?: string | null,
): string {
  const refs = slideSpec.assetRefs ?? [];
  if (refs.length === 0) return '';

  const visibleById = new Map<string, LibraryAssetRecord>();
  for (const rec of visibleLibraryRecords ?? []) {
    if (activeWikiId === undefined || isAssetVisibleForWiki(rec, activeWikiId)) {
      visibleById.set(rec.id, rec);
    }
  }

  const padNum = String(slideIndex + 1).padStart(2, '0');
  const lines: string[] = [];
  for (const ref of refs) {
    const id = String(ref?.assetId || '').trim();
    if (!id) continue;
    const rec = visibleById.get(id);
    if (visibleLibraryRecords && !rec) continue;

    const isIcon = ref.role === 'icon' || (rec ? rec.kind === 'icon' || computeSvgTintable(rec) : false);
    const syntax = isIcon
      ? `<span data-studio-icon="${id}" style="display:inline-flex;width:28px;height:28px;color:var(--accent);"></span>`
      : `<image-slot id="p${padNum}-${ref.role}" src="asset://${id}" data-source="user" fit="contain"> 或 <img src="asset://${id}" data-asset-id="${id}">`;
    const reqTag = ref.required === false ? '可选' : '必用';

    const metaParts: string[] = [`role=${ref.role}`, reqTag];
    if (rec?.width && rec?.height) {
      const orient = rec.pixelMeta?.orientation ? `/${rec.pixelMeta.orientation}` : '';
      metaParts.push(`${rec.width}×${rec.height}${orient}`);
    }
    if (rec?.pixelMeta?.backgroundType) {
      metaParts.push(`bg=${rec.pixelMeta.backgroundType}`);
    }
    if (rec?.pixelMeta?.recommendedBg && rec.pixelMeta.recommendedBg !== 'any') {
      metaParts.push(`推荐底色=${rec.pixelMeta.recommendedBg}`);
    }

    const hints: string[] = [];
    if (rec?.pixelMeta?.backgroundType === 'light') {
      hints.push('浅白底素材：若置于深色页或彩色底面，请外包白色圆角容器（background:#FFFFFF; padding:12px）');
    } else if (rec?.pixelMeta?.backgroundType === 'dark') {
      hints.push('深色底素材：适合深底页或独立卡片容器承载');
    } else if (rec?.pixelMeta?.backgroundType === 'transparent' && rec.pixelMeta.recommendedBg === 'dark') {
      hints.push('浅色透明素材：适合深色背景承载');
    } else if (rec?.pixelMeta?.backgroundType === 'transparent') {
      hints.push('透明底素材：无需额外灰底遮挡');
    }
    if (rec?.visionSummary) {
      const vs = rec.visionSummary;
      const uiParts: string[] = [];
      if (vs.screenTitle) uiParts.push(`界面=${vs.screenTitle}`);
      if (vs.visibleControls?.length) uiParts.push(`可见控件=${vs.visibleControls.slice(0, 8).join('、')}`);
      if (vs.suggestedStepHint) uiParts.push(`操作提示=${vs.suggestedStepHint}`);
      if (uiParts.length > 0) hints.push(`uiDetail：${uiParts.join('；')}`);
    }
    if (ref.note?.trim()) {
      hints.push(`用途说明：${ref.note.trim()}`);
    }

    const name = rec?.name || id;
    lines.push(
      `- \`${id}\`《${name}》[${metaParts.join('｜')}] → 引用语法：\`${syntax}\`${
        hints.length > 0 ? `\n  ${hints.join('；')}` : ''
      }`,
    );
  }

  if (lines.length === 0) return '';
  return [
    '## 本页分配的资源库素材（assignedAssets，严禁改用 AI 生图伪造）',
    ...lines,
  ].join('\n');
}

const STUDIO_WIKI_CONFLICT_SAFETY_NOTE =
  '【口径冲突安全提醒】上述「待裁决口径冲突」中的争议数字或承诺尚未由团队最终裁决。生成画布与口播稿时严禁将争议数字当作既定定论输出；请避免单方面拍板未决数字，并在口播/提词卡关键事实中提醒演讲者核对最新口径。';

function mergeStudioWikiDynamicBlock(recalledBlock?: string, conflictBlock?: string): string {
  const recalled = recalledBlock?.trim() || '';
  const conflict = conflictBlock?.trim() || '';
  if (!conflict) return recalled;
  const parts: string[] = [];
  if (!recalled.includes(conflict)) {
    parts.push(conflict);
  }
  if (recalled) {
    parts.push(recalled);
  }
  parts.push(STUDIO_WIKI_CONFLICT_SAFETY_NOTE);
  return parts.join('\n\n');
}

export function buildSlidePromptParts(params: {
  outline: StudioOutline;
  slideIndex: number;
  slideSpec: StudioOutlineSlide;
  brief: DeckBrief;
  extraInstruction?: string;
  chartFallbackNote?: string;
  wikiStanceBlock?: string;
  wikiRecalledBlock?: string;
  wikiConflictBlock?: string;
  mediaVisionBlock?: string;
  visibleLibraryRecords?: LibraryAssetRecord[];
  activeWikiId?: string | null;
  tone?: string;
  speakerNotes?: string;
  speechRate?: number;
}): {
  staticPrefix: string;
  dynamicSuffix: string;
  fallbackHtml: string;
  budgetSec: number;
  targetChars: number;
} {
  const speechRate = params.speechRate ?? paceSettings().speechRate;
  const styleId = params.outline.styleId;
  const playbook = getDeckPlaybook(params.outline.playbookId);
  const effectiveChromeMode = resolveSlideChromeMode(params.slideSpec, playbook);
  const hasConclusion = Boolean((params.slideSpec.conclusion || '').trim());
  const omitConclusionBar =
    effectiveChromeMode === 'no-conclusion' || effectiveChromeMode === 'compact' || !hasConclusion;

  const padNum = String(params.slideIndex + 1).padStart(2, '0');
  const padTotal = String(Math.max(1, params.outline.slides.length)).padStart(2, '0');
  const rawLayoutId = (params.slideSpec.layoutId || '').trim();
  const minimalKeynoteChapter = isKeynoteMinimalChapter(params.slideSpec, playbook.id);
  const isStructuralFrame =
    !minimalKeynoteChapter && STRUCTURAL_FRAME_LAYOUTS.has(rawLayoutId) && hasLayout(styleId, rawLayoutId);
  const effectiveLayoutId = isAutoLayout(rawLayoutId) ? AUTO_LAYOUT_ID : rawLayoutId;

  // Shared parameterized standard page shell: 100% byte-identical across ALL slides in the deck so it
  // lives inside `staticPrefix` (saving ~2.5k–3.5k dynamic chars on every single content slide!).
  const sharedShellHtml = buildStandardPageShell(styleId, 0, params.outline.slides.length, {
    language: deckTextLanguage(params.outline.slides.map(slide => slide.title).join(' ') || params.outline.projectName),
    brandName: params.outline.brandName,
    projectName: params.outline.projectName,
    chapter: '{{CHAPTER}}',
    title: '{{TITLE}}',
    conclusion: '{{CONCLUSION}}',
    layoutId: AUTO_LAYOUT_ID,
    reusable: true,
  });

  const standardShellHtml = buildStandardPageShell(styleId, params.slideIndex, params.outline.slides.length, {
    brandName: params.outline.brandName,
    projectName: params.outline.projectName,
    chapter: params.slideSpec.chapter,
    title: params.slideSpec.title,
    conclusion: params.slideSpec.conclusion,
    layoutId: effectiveLayoutId,
    chromeMode: effectiveChromeMode,
  });

  const structuralOrRefHtml =
    !isAutoLayout(rawLayoutId) && hasLayout(styleId, rawLayoutId)
      ? extractLayoutSection(styleId, rawLayoutId, {
          stripSlotSrc: true,
          label: `${padNum} ${params.slideSpec.title.slice(0, 18)}`,
          slotPrefix: `p${padNum}`,
        })
      : '';

  const fallbackHtml = isStructuralFrame && structuralOrRefHtml ? structuralOrRefHtml : standardShellHtml;

  const catMeta = listStyleCatalogs()
    .find((c) => c.id === styleId)
    ?.layouts.find((l) => l.id === rawLayoutId);
  const { styleMd } = getStyleDocs(styleId);

  const budgetSec = Math.max(15, params.slideSpec.budgetSec || 60);
  const targetChars = Math.max(45, Math.round((budgetSec / 60) * speechRate));

  const prevSlide = params.slideIndex > 0 ? params.outline.slides[params.slideIndex - 1] : null;
  const nextSlide =
    params.slideIndex < params.outline.slides.length - 1 ? params.outline.slides[params.slideIndex + 1] : null;

  const outlineOverview = params.outline.slides
    .map((s, i) => `P${String(i + 1).padStart(2, '0')} [${s.layoutId}] ${s.chapter} · ${s.title}`)
    .join('\n');

  const totalBriefChars =
    params.brief.background.length +
    params.brief.notes.length +
    params.brief.files.reduce((sum, f) => sum + f.text.length, 0);
  const shareFullBriefInPrefix = totalBriefChars > 0 && totalBriefChars <= SHARED_BRIEF_INLINE_MAX_CHARS;
  // When total brief files exceed 36k, keep background + notes (including uploaded image/video manifests!)
  // pinned in the shared cached `staticPrefix`, and only BM25-recall oversized reference files per slide.
  const sharedBriefBlock = shareFullBriefInPrefix
    ? formatBriefContext(params.brief, SHARED_BRIEF_INLINE_MAX_CHARS + 2000)
    : params.brief.background.trim() || params.brief.notes.trim()
      ? formatBriefContext({ background: params.brief.background, notes: params.brief.notes, files: [] }, 12_000)
      : '';
  const perSlideBriefBlock =
    !shareFullBriefInPrefix && params.brief.files.length > 0
      ? formatBriefContext(
          { background: '', notes: '', files: params.brief.files },
          6000,
          `${params.slideSpec.title} ${params.slideSpec.conclusion} ${params.slideSpec.pointsMarkdown}`,
        )
      : '';

  const layoutModeDesc = isStructuralFrame
    ? `\`${rawLayoutId}\`（结构框架页：${catMeta?.name || rawLayoutId}）`
    : isAutoLayout(rawLayoutId)
      ? '`auto`（随本页真实内容自适应编排组件与网格）'
      : `\`${rawLayoutId}\`（${catMeta ? `${catMeta.name} — 仅作同风格组件质感参考，卡片/层级数量须按本页真实内容排布` : '内容页'}）`;

  const chromeDirective = omitConclusionBar
    ? effectiveChromeMode === 'compact'
      ? '本页采用紧凑大画幅页框（`chromeMode: "compact"`）：**直接删除标准页框中整个 `data-studio-role="conclusion-bar"` 结论条节点**（严禁保留空结论条或把标题抄进结论条），并将页眉顶部留白适度收紧，把最大纵向高度完整让给 `<!-- CONTENT_AREA -->` 主体画面、截图或步骤'
      : '本页不设底部结论条（`chromeMode: "no-conclusion"`）：**直接删除标准页框中整个 `data-studio-role="conclusion-bar"` 结论条节点**（严禁保留空结论条或把标题抄进结论条），将纵向画布完整让给 `<!-- CONTENT_AREA -->` 主体版面'
    : '将 `{{CONCLUSION}}` 替换为本页核心结论';

  const templateSectionPrompt = minimalKeynoteChapter
    ? `## 极简主题演讲章节过渡页要求（严禁硬套多卡摘要模板）
请以本风格的深色/主色背景与字体体系编排一页极简大会章节过渡页（设置 \`data-label="${padNum} ${params.slideSpec.title.slice(0, 18)}"\`、\`data-layout="chapter"\`、页码 \`${padNum} / ${padTotal}\`）：仅呈现醒目的章节编号、一句核心短标题（≤${playbook.copyPolicy.titleMaxChars} 字）与克制的留白/几何线条，**严禁生成 3 张摘要卡片或大段导语凑字数**。`
    : isStructuralFrame
    ? `## 结构框架 \`<section>\` HTML 模板（保留框架视觉设计，替换全部示例文案并按真实章节/内容适配）
\`\`\`html
${structuralOrRefHtml}
\`\`\``
    : `## 本页页框实例化要求
请直接沿用上方【本风格 1920×1080 标准内容页外框】，将 \`data-label\` 设为 \`${padNum} ${params.slideSpec.title.slice(0, 18)}\`、\`data-layout\` 设为 \`${effectiveLayoutId}\`、\`{{PAGE_NUM}}\` 设为 \`${padNum}\`、\`{{PAGE_TOTAL}}\` 设为 \`${padTotal}\`，将 \`{{CHAPTER}}\` / \`{{TITLE}}\` 替换为本页真实值，${chromeDirective}，并在 \`<!-- CONTENT_AREA -->\` 内编排核心内容。${
        structuralOrRefHtml
          ? `\n\n## 同风格组件与内联样式参考（仅供参考配色、字号与边框质感，切勿硬套其卡片/层数数量！）
\`\`\`html
${structuralOrRefHtml}
\`\`\``
          : ''
      }`;

  const wikiStance = params.wikiStanceBlock?.trim() || '';
  const wikiRecalled = mergeStudioWikiDynamicBlock(params.wikiRecalledBlock, params.wikiConflictBlock);
  const mediaVision = params.mediaVisionBlock?.trim() || '';
  const boundOutlineAssetsBlock = formatBoundOutlineAssetsForPrefix(
    params.outline,
    params.visibleLibraryRecords,
    params.activeWikiId,
  );
  const assignedAssetsBlock = formatAssignedSlideAssetsBlock(
    params.slideSpec,
    params.slideIndex,
    params.visibleLibraryRecords,
    params.activeWikiId,
  );
  const candidateIconsRaw =
    params.visibleLibraryRecords && params.visibleLibraryRecords.length > 0
      ? preRecallCandidateIconsForSlide(
          params.slideSpec.title,
          params.slideSpec.pointsMarkdown,
          params.visibleLibraryRecords,
          6,
          params.activeWikiId,
        )
      : '';
  const candidateIconsBlock = candidateIconsRaw
    ? [
        '## 本页预召回候选图标（自定义图标库 Top 6，0ms 本地匹配）',
        candidateIconsRaw,
        '- 使用规范：引用上述图标请直接写 `<span data-studio-icon="<assetId>" style="display:inline-flex;width:28px;height:28px;color:var(--accent);"></span>`（单色矢量自动跟随主题色并无损导出 PPTX 矢量）；同一组并列卡片请保持图标风格、尺寸与配色一致，勿混用彩色位图与单色线性图标。',
      ].join('\n')
    : '';

  // Static prefix: 100% byte-identical across ALL slides of the deck!
  const staticPrefix = `## 全局文稿信息
- 文稿名称：${params.outline.projectName}
- 体裁模式：${playbook.name}（\`${playbook.id}\`，交付形态 \`${params.outline.deliveryMode || playbook.defaultDeliveryMode}\`，单页主标题上限 ≤ ${playbook.copyPolicy.titleMaxChars} 字）
- 品牌署名：${params.outline.brandName}
- 目标受众：${params.outline.audience || '未指定'}
- 一句话定位：${params.outline.positioning || '见全篇目录'}
- 核心主线：${params.outline.coreBase || '无'}
- 边界与注意事项：${params.outline.boundaries.join('；') || '无'}
- 风格铁律（${styleId}）：${getStyleDnaSummary(styleId)}

${playbook.playbookMd}
${styleMd ? `\n## 本套风格完整设计规范（style.md，请严格遵循色值、字号层级、组件写法与禁忌）\n${styleMd}` : ''}

## 本风格 1920×1080 标准内容页外框（正文页必须原样保留此 HTML 外框底色、安全边距、页眉、页脚与装饰块，替换占位变量并将主体内容填入 \`<!-- CONTENT_AREA -->\`）
\`\`\`html
${sharedShellHtml}
\`\`\`

## 全篇目录脉络（共 ${params.outline.slides.length} 页）
${outlineOverview}${boundOutlineAssetsBlock ? `\n\n${boundOutlineAssetsBlock}` : ''}${wikiStance ? `\n\n${wikiStance}` : ''}${sharedBriefBlock ? `\n\n${sharedBriefBlock}` : ''}${mediaVision ? `\n\n${mediaVision}` : ''}`;

  const chartFallbackDirective = params.chartFallbackNote?.trim()
    ? `\n\n## 数据可视化降级说明（请忠实呈现原始口径，严禁虚构缺失数字）\n本页数据格式未命中受管 ECharts 模板（${params.chartFallbackNote.trim()}）。请直接使用标准 HTML 指标卡、对照表或简洁内联 SVG 图表清晰呈现大纲中已有的真实数据，缺失或标注「待补充」的项原样保留，绝不自行补造中间数据。`
    : '';
  const extraNote = params.extraInstruction?.trim()
    ? `\n\n## 用户运行中补充要求（仅作用于本页与后续页，严禁破坏统一风格规范）\n${params.extraInstruction.trim()}`
    : '';

  const prevRhythm = prevSlide?.visualBrief?.trim() ? `（视觉构图：${prevSlide.visualBrief.trim().slice(0, 32)}）` : '';
  const nextRhythm = nextSlide?.visualBrief?.trim() ? `（视觉构图：${nextSlide.visualBrief.trim().slice(0, 32)}）` : '';

  // Dynamic per-slide tail: never busts the shared deck prefix above.
  const dynamicSuffix = `${wikiRecalled ? `${wikiRecalled}\n\n` : ''}${perSlideBriefBlock ? `${perSlideBriefBlock}\n\n` : ''}${assignedAssetsBlock ? `${assignedAssetsBlock}\n\n` : ''}${candidateIconsBlock ? `${candidateIconsBlock}\n\n` : ''}## 当前要生成的页面：第 ${params.slideIndex + 1} / ${params.outline.slides.length} 页
- 章节：${params.slideSpec.chapter}
- 页面标题：${params.slideSpec.title}
- 版面模式：${layoutModeDesc}
- 单页原型（archetype）：\`${params.slideSpec.archetype || 'auto'}\`｜页框模式（chromeMode）：\`${effectiveChromeMode}\`
- 核心结论：${omitConclusionBar ? '（本页不设底部结论条，已释放全高正文画布）' : params.slideSpec.conclusion || '（见要点）'}
- 本页真实内容要点（请根据条目数量与内在逻辑组织最匹配的卡片/架构层/表格/流程，严禁硬凑或删减实质要点）：
${params.slideSpec.pointsMarkdown || '（请根据定位与章节主旨展开）'}
- 版面组织/配图意图：${params.slideSpec.visualBrief || '按内容结构使用 HTML 组件清晰排布'}
- 留待后续口播展开的补充口径（无需强塞进台面，保持版面呼吸感）：${params.slideSpec.speakerIntent || '紧扣本页结论讲透业务体感'}
- 上一页：${prevSlide ? `${prevSlide.title}${prevRhythm}` : '（无，本页为开场封面）'}
- 下一页：${nextSlide ? `${nextSlide.title}${nextRhythm}` : '（无，本页为收尾页）'}
- 视觉节奏提示：请避免与上一页/下一页雷同的卡片网格结构，使翻页节奏错落有致。
- 计划讲演时长：${budgetSec} 秒（供信息密度参考，口播稿将在全部页面定稿后统一生成）

${templateSectionPrompt}${chartFallbackDirective}${extraNote}`;

  return { staticPrefix, dynamicSuffix, fallbackHtml, budgetSec, targetChars };
}

const SLIDE_FILL_SYSTEM_PROMPT = `你是一位精通 1920×1080 企业与产品演示设计系统的 HTML 幻灯片版面工程师。
你会收到一页幻灯片的【大纲规格（含当前体裁 Playbook 与页框模式）】、【本套风格的完整设计系统规范（style.md）】以及【标准页框或结构框架 HTML】。请专注做好一件事：生成风格高度统一、版面忠实贴合本页体裁与内容结构的 \`<section>\` HTML（输出 \`sectionHtml\`）。
（口播稿与提词卡将在全部页面生成并定稿后统一连贯撰写，本阶段无需输出口播稿。）

## HTML 幻灯片编排铁律（「设计基因 100% 统一 + 主体版面 100% 随内容与体裁组织」）
1. **页面外框与视觉基因 100% 统一**：
   - **结构框架页（\`cover\` / \`toc\` / \`chapter\` / \`closing\`）**：沿用所给结构框架模板的构成、背景、几何装饰与内联样式，目录条目数或标签按本文稿真实章节干净适配。
   - **正文内容页（\`auto\` 或任意内容版式）**：严格使用所给【本风格 1920×1080 标准内容页外框】（底色、安全边距、页眉章节 kicker / 大标题 / 页码、页脚品牌署名及装饰线条原封不动保留；若本页要求 \`no-conclusion\` 或 \`compact\` 无结论条模式，则移除 \`data-studio-role="conclusion-bar"\` 节点把纵向空间让给正文区），并严格遵守 \`style.md\` 色板、边框与字号层级！
   - **严守风格禁忌**：零圆角风格严禁写 \`border-radius\`，严禁重阴影与花哨渐变，严禁出现低于 \`20px\` 的过小字号，严禁使用任何 Emoji（如需图标一律手写简洁单色线性 \`<svg>\`）；圆角卡片严禁加粗左侧装饰竖线（\`border-left: 3px/4px solid ...\`），统一用细全边框或柔和底色块区分层次；纵轴竖排标题优先使用 \`writing-mode: vertical-rl\`（若使用 \`rotate(-90deg)\` 必须同步写 \`transform: translate(-50%, -50%) rotate(-90deg)\` 并避开相邻元素防堆叠）。
2. **主体版面 100% 根据本页内容自由组织（严禁硬套模板槽位）**：
   - 在内容安全区（替换 \`<!-- CONTENT_AREA -->\`）内，全部使用 inline \`style="..."\`（Flexbox / CSS Grid）按本页 \`pointsMarkdown\` 的真实结构编排最舒展合理的版面：
     - 有几条核心论点就排几张卡片（如双栏对比、3 栏等高卡、\`2×2\` 四象限/四宫格、\`3×2\` 六宫格、上 2 下 3 组合或结构化条目矩阵）；
     - 有几层架构就排几层架构框（3 层就排 3 层、4 层就排 4 层，绝不硬凑 5 层）；
     - 有多维参数/前后对比数据就排清晰的对照表或双栏对比；
     - 有业务流程/演进阶段就排 \`N\` 步横向或纵向链路（**严格遵守 \`N\` 个步骤块配 \`N-1\` 个独立箭头格 \`→\` 或 \`↓\`**，并同步设置 \`grid-template-columns\`，绝不留悬空箭头或连续两个箭头；正文句子中间不要写 \`→\`，改用“由 A 升级为 B”或“从 A 走向 B”防止断行孤立箭头）。
   - 若附带了「同风格组件与内联样式参考」，**仅借鉴其配色、字号、边框与角标质感，切勿硬套其卡片或层数数量**！绝不为了凑格子编造废话，也绝不因为参考模板格子少而删减用户的实质内容！
3. **1920×1080 零溢出与台面克制**：
   - 页面主标题严格遵守当前体裁的字数上限（单行落稳、不折行掉孤字），每张卡片短标题精炼单行落稳，卡片正文简明扼要、留白得当，确保 \`1920×1080\` 画布内零溢出裁切；大字号数字指标（\`≥36px\`）请使用 \`line-height: 1.15\` 并预留 \`padding-block: 2px\`，避免字形盒出现 3～6px 微溢出；长段解释与口语铺陈留到后续全篇口播阶段，切勿堆砌在台面上。
   - **零模板残留**：彻底清除一切“品牌名称”“BRAND NAME”“智能运营平台”等示例占位词。
4. **配图槽位 \`<image-slot>\` 规则**：
   - 若结构模板或本页视觉需求确需 AI 配图位，保留或使用 \`<image-slot id="p页码-短id" shape="16:9" fit="contain" placeholder="中文生图提示词" data-prompt="中文生图提示词">\`，**不要写 \`src\` 属性**，提示词控制在 120～220 字以内、延续本风格材质与底色并注明“无文字、无 Logo”；主题演讲（\`keynote-speech\`）全幅或视觉主图 \`<image-slot>\` 默认使用 \`fit="cover"\`；纯架构/多卡/表格/流程页优先用纯粹 HTML 组件排布，无需强塞配图位。
   - **资源库真实素材与自定义图标优先复用**：若输入包含「本页分配的资源库素材」或「本页预召回候选图标」，**必须优先直接引用真实资源库 ID**——位图/产品截图/多色 Logo 使用 \`src="asset://<assetId>"\`（搭配 \`data-source="user"\`），单色自定义图标使用 \`<span data-studio-icon="<assetId>" style="display:inline-flex;width:28px;height:28px;color:var(--accent);"></span>\`，**严禁编造未提供的 \`assetId\`，严禁用 AI 生图 \`data-prompt\` 伪造产品界面或 Logo**。
   - 未上传真实产品截图时，概念插图/示意图严禁打 \`data-source="user"\`（不要把 \`data-source="user"\` 与 AI \`data-prompt\` 混写在同一槽位）；原框架中非 \`<image-slot>\` 的装饰 \`<img src="assets/...">\` 保持原路径不动。
${SLIDE_COPY_FIDELITY_RULE}`;

const UPLOADED_IMAGE_NOTE_HEADER = '【用户已上传图片资源';
const UPLOADED_MEDIA_BLOCK_RE = /【用户已上传(?:图片|演示视频)资源[\s\S]*?(?=\n\n|$)/g;
const VISUAL_BRIEF_USER_IMAGE_CUE_RE =
  /(?:使用|放|嵌入|展示|复用|采用|替换为|配以|配上).{0,10}(?:用户上传|已上传|上传的|实拍|截图|现场照|真实照片|附件图|本地图|合影)|(?:用户上传|已上传).{0,6}(?:图片|照片|截图|封面图|主视觉|背景图|实拍)|data-source\s*=\s*["']user["']/i;
const STRUCTURAL_ROLE_CUES: Record<'cover' | 'toc' | 'chapter' | 'closing', RegExp> = {
  cover: /封面|首页|开场页|\bcover\b/i,
  toc: /目录|\btoc\b/i,
  chapter: /章节页|过渡页|分节页|\bchapter\b/i,
  closing: /尾页|封底|致谢页|结束页|\bclosing\b/i,
};
const NOTES_USER_IMAGE_CUE_RE = /上传|这张图|附图|实拍|截图|照片|合影|assets\//i;
const NOTES_NEGATED_IMAGE_CUE_RE = /(?:不要|别|无需|不用|勿).{0,6}(?:上传|这张图|附图|实拍|截图|照片|合影|assets\/)/i;

interface UploadedImageRef {
  name: string;
  assetRelPath: string;
  isLogo?: boolean;
}

function parseUploadedImageRefsFromNotes(notes: string): { hasBlock: boolean; refs: UploadedImageRef[] } {
  const normalized = (notes || '').replace(/\r\n/g, '\n');
  const idx = normalized.indexOf(UPLOADED_IMAGE_NOTE_HEADER);
  if (idx < 0) return { hasBlock: false, refs: [] };
  const tail = normalized.slice(idx);
  const endIdx = tail.slice(1).search(/\n\n/);
  const block = endIdx >= 0 ? tail.slice(0, endIdx + 1) : tail;
  const refs: UploadedImageRef[] = [];
  for (const m of block.matchAll(/^\s*-\s*《([^》]+)》:\s*(\S+)(.*)$/gm)) {
    const name = m[1].trim();
    const assetRelPath = m[2].trim();
    const suffix = m[3] || '';
    const isLogo = /\(Logo\)/i.test(suffix);
    refs.push({ name, assetRelPath, isLogo });
  }
  return { hasBlock: true, refs };
}

/**
 * Returns true only when THIS specific slide actually targets/references a non-logo uploaded image
 * (via `slideSpec.screenshot`, `visualBrief`/points/title referencing an asset/filename/user-photo cue,
 * or explicit user notes targeting this structural slide). Merely having a brand Logo or inner-slide
 * screenshots in the project must NOT disable fixed-frame structural templates.
 */
export function slideTargetsUploadedImage(params: {
  layout: string;
  slideSpec: StudioOutlineSlide;
  brief: DeckBrief;
  uploadedImages?: ReadonlyArray<Pick<StudioUploadedImage, 'name' | 'assetRelPath' | 'isLogo'>>;
  visibleLibraryRecords?: ReadonlyArray<LibraryAssetRecord>;
}): boolean {
  const { layout, slideSpec, brief } = params;

  // Stage 1 Asset Library refs (`assetRefs`): any non-logo asset disables text-only fixed frames
  // so structural cover/chapter/closing slides render through the full image-aware generator.
  if (Array.isArray(slideSpec.assetRefs) && slideSpec.assetRefs.length > 0) {
    const libById = new Map((params.visibleLibraryRecords ?? []).map((r) => [r.id, r] as const));
    const hasNonLogoAssetRef = slideSpec.assetRefs.some((ref) => {
      const id = String(ref?.assetId || '').trim();
      if (!id) return false;
      if (ref.role === 'logo') return false;
      const libRec = libById.get(id);
      if (libRec && libRec.kind === 'logo') return false;
      return true;
    });
    if (hasNonLogoAssetRef) return true;
  }

  // Also check explicit `asset://...` non-logo references written directly in `visualBrief`
  const logicalUriMatches = (slideSpec.visualBrief || '').match(/asset:\/\/(ast_[a-f0-9]{12})/gi) ?? [];
  if (logicalUriMatches.length > 0) {
    const libById = new Map((params.visibleLibraryRecords ?? []).map((r) => [r.id, r] as const));
    if (
      logicalUriMatches.some((raw) => {
        const id = raw.slice(8).toLowerCase();
        const rec = libById.get(id);
        return !rec || rec.kind !== 'logo';
      })
    ) {
      return true;
    }
  }

  const parsedFromNotes = parseUploadedImageRefsFromNotes(brief.notes || '');
  const allRefs: UploadedImageRef[] =
    params.uploadedImages !== undefined
      ? params.uploadedImages.map((img) => ({
          name: img.name,
          assetRelPath: img.assetRelPath,
          isLogo: img.isLogo,
        }))
      : parsedFromNotes.refs;

  const nonLogoRefs = allRefs.filter((r) => !r.isLogo);
  const logoAssetPaths = new Set(allRefs.filter((r) => r.isLogo).map((r) => r.assetRelPath.toLowerCase()));
  const hasUnparsedNotesBlock =
    params.uploadedImages === undefined && parsedFromNotes.hasBlock && parsedFromNotes.refs.length === 0;

  if (nonLogoRefs.length === 0 && !hasUnparsedNotesBlock) return false;

  if (slideSpec.screenshot?.asset?.trim()) return true;

  const slideCorpus = [slideSpec.visualBrief, slideSpec.pointsMarkdown, slideSpec.title]
    .filter(Boolean)
    .join('\n')
    .toLowerCase();

  for (const img of nonLogoRefs) {
    const rel = img.assetRelPath.toLowerCase();
    const base = rel.split('/').pop() || '';
    const name = img.name.trim().toLowerCase();
    const stem = name.replace(/\.[a-z0-9]+$/i, '');
    if (
      (rel && slideCorpus.includes(rel)) ||
      (base.length >= 4 && slideCorpus.includes(base)) ||
      (name.length >= 3 && slideCorpus.includes(name)) ||
      (stem.length >= 3 && slideCorpus.includes(stem))
    ) {
      return true;
    }
  }

  const assetMentions = (slideSpec.visualBrief || '').match(/assets\/[^\s"'`）)，。,;；]+/gi) ?? [];
  if (assetMentions.some((m) => !logoAssetPaths.has(m.toLowerCase()))) {
    return true;
  }

  if (VISUAL_BRIEF_USER_IMAGE_CUE_RE.test(slideSpec.visualBrief || '')) {
    return true;
  }

  const roleRe = STRUCTURAL_ROLE_CUES[layout as keyof typeof STRUCTURAL_ROLE_CUES];
  if (roleRe) {
    const userNotes = (brief.notes || '').replace(/\r\n/g, '\n').replace(UPLOADED_MEDIA_BLOCK_RE, '').trim();
    if (userNotes) {
      for (const clause of userNotes.split(/[\r\n。！？!?；;，,]+/)) {
        const s = clause.trim();
        if (s && roleRe.test(s) && NOTES_USER_IMAGE_CUE_RE.test(s) && !NOTES_NEGATED_IMAGE_CUE_RE.test(s)) {
          return true;
        }
      }
    }
  }

  return false;
}

export function canUseFixedFrameForSlide(params: {
  styleId: PptStyleId;
  slideSpec: StudioOutlineSlide;
  brief: DeckBrief;
  playbookId?: DeckPlaybookId;
  uploadedImages?: ReadonlyArray<Pick<StudioUploadedImage, 'name' | 'assetRelPath' | 'isLogo'>>;
  visibleLibraryRecords?: ReadonlyArray<LibraryAssetRecord>;
  extraInstruction?: string;
}): boolean {
  const layout = (params.slideSpec.layoutId || '').trim();
  if (layout !== 'cover' && layout !== 'closing' && layout !== 'chapter') return false;
  if (!hasLayout(params.styleId, layout)) return false;
  if (params.extraInstruction) return false;
  if (isKeynoteMinimalChapter(params.slideSpec, params.playbookId)) return false;
  if (
    slideTargetsUploadedImage({
      layout,
      slideSpec: params.slideSpec,
      brief: params.brief,
      uploadedImages: params.uploadedImages,
      visibleLibraryRecords: params.visibleLibraryRecords,
    })
  ) {
    return false;
  }
  return true;
}

interface SlideAssetFinalizationOptions {
  visibleLibraryRecords?: LibraryAssetRecord[];
  activeWikiId?: string | null;
  materializeAsset?: (assetId: string) => Promise<{
    assetRelPath: string;
    asset: LibraryAssetRecord;
  } | null>;
  resolveSlideAssets?: (
    html: string,
    mode: 'strict' | 'lenient',
  ) => Promise<ResolveSlideAssetsResult>;
}

async function finalizeGeneratedSlideHtml(
  rawSectionHtml: string,
  opts: SlideAssetFinalizationOptions,
): Promise<string> {
  let html = rawSectionHtml;
  if (html && (/asset:\/\//i.test(html) || /data-studio-icon/i.test(html))) {
    const resolved = opts.resolveSlideAssets
      ? await opts.resolveSlideAssets(html, 'lenient')
      : await resolveAndMaterializeSlideAssets(html, {
          visibleRecords: opts.visibleLibraryRecords ?? [],
          activeWikiId: opts.activeWikiId,
          mode: 'lenient',
          materializeAsset: opts.materializeAsset ?? (async () => null),
        });
    if (resolved.warnings.length > 0) {
      console.warn('[studio-ai] lenient slide asset resolution warnings:', resolved.warnings.join('; '));
    }
    html = resolved.html;
  }
  const sanitized = sanitizeSectionHtml(html).trim();
  const secMatch = sanitized.match(/<section\b[\s\S]*<\/section>/i);
  return secMatch ? secMatch[0] : sanitized;
}

export async function generateStudioSlide(params: {
  projectId: string;
  project?: StudioProject;
  route?: SlideRoute;
  showcaseRoute?: ShowcaseRoute;
  outline: StudioOutline;
  slideIndex: number;
  slideSpec: StudioOutlineSlide;
  brief: DeckBrief;
  uploadedImages?: StudioUploadedImage[];
  visibleLibraryRecords?: LibraryAssetRecord[];
  activeWikiId?: string | null;
  materializeAsset?: (assetId: string) => Promise<{
    assetRelPath: string;
    asset: LibraryAssetRecord;
  } | null>;
  resolveSlideAssets?: (
    html: string,
    mode: 'strict' | 'lenient',
  ) => Promise<ResolveSlideAssetsResult>;
  allowChartMissingFallback?: boolean;
  extraInstruction?: string;
  wikiStanceBlock?: string;
  wikiRecalledBlock?: string;
  wikiConflictBlock?: string;
  mediaVisionBlock?: string;
  cacheKey?: string;
  onUsage?: (usage: StudioTokenUsage) => void;
  signal?: AbortSignal;
  jsonGenerator?: <T>(
    systemPrompt: string,
    userContent: string | { staticPrefix: string; dynamicSuffix: string },
    schema: Record<string, unknown>,
  ) => Promise<T>;
}): Promise<GeneratedSlideResult> {
  const model = activeCardModel();
  const playbook = getDeckPlaybook(params.outline.playbookId);
  const pbKeySuffix = playbook.id === 'solution-pitch' ? '' : `:${playbook.id}`;
  const opts = {
    signal: params.signal,
    cacheKey: params.cacheKey ?? `aside-slide:${params.outline.styleId}${pbKeySuffix}:${params.outline.projectName}`,
    minChars: BATCH_GEMINI_EXPLICIT_CACHE_MIN_CHARS,
    onUsage: params.onUsage,
  };
  const invokeSlideJson = <T>(
    systemPrompt: string,
    userContent: string | { staticPrefix: string; dynamicSuffix: string },
    schema: Record<string, unknown>,
    callOpts?: typeof opts & { temperature?: number },
  ): Promise<T> =>
    params.jsonGenerator
      ? params.jsonGenerator<T>(systemPrompt, userContent, schema)
      : generateStudioJson<T>(model, systemPrompt, userContent, schema, callOpts ?? opts);
  const { route, showcaseRoute, outline, slideSpec, slideIndex, signal, projectId } = params;
  const allowChartMissingFallback = params.allowChartMissingFallback ?? outline.slides.length > 1;
  let effectiveRoute = route;
  let chartFallbackNote: string | undefined;
  if (effectiveRoute?.kind === 'missing') {
    if (!allowChartMissingFallback) {
      throw new Error(effectiveRoute.error);
    }
    chartFallbackNote = effectiveRoute.error;
    console.warn(
      `[studio-ai] P${String(slideIndex + 1).padStart(2, '0')} chart route missing (${effectiveRoute.error}); falling back to HTML slide generation`,
    );
    effectiveRoute = undefined;
  }
  if (effectiveRoute) {
    const activeRoute = effectiveRoute;
    const chartLocale = deckTextLanguage([slideSpec.title, slideSpec.conclusion, outline.projectName, ...outline.slides.map(s => s.title)].filter(Boolean).join(' '));
    const ask = (suffix: string, schema: Record<string, unknown>) => {
      signal?.throwIfAborted();
      return invokeSlideJson<Record<string, unknown>>(activeRoute.kind === 'column' ? columnSystem(chartLocale) : businessSystem(chartLocale), {
        staticPrefix: activeRoute.kind === 'column' ? 'ECharts · 左侧结论卡，右侧单系列柱状图。百分比按比例存储。' : '商业数据页 · 单位已统一，缺失值以破折号表示。',
        dynamicSuffix: [
          suffix,
          params.extraInstruction,
          params.wikiStanceBlock,
          mergeStudioWikiDynamicBlock(undefined, params.wikiConflictBlock),
        ].filter(Boolean).join('\n'),
      }, schema, { ...opts, cacheKey: `aside-${activeRoute.kind}:v1:${projectId}:${outline.styleId}`, temperature: 0.2 });
    };
    const page = activeRoute.kind === 'column'
      ? await generateColumnPage(activeRoute, outline, slideIndex, slideSpec, suffix => ask(suffix, columnSchema(activeRoute.dataset)))
      : await generateBusinessPage(activeRoute, outline, slideIndex, slideSpec, ask);
    const { renderChartPages } = await import('./studio-charts/measure');
    const [{ sectionHtml, composition }] = await renderChartPages(projectId, [page], { signal });
    return { sectionHtml, composition };
  }
  if (showcaseRoute?.kind === 'tall-asset') {
    throw new Error(showcaseRoute.error);
  }
  if (showcaseRoute) {
    const { sectionHtml, showcase } = await generateShowcaseSlideFromRoute({
      route: showcaseRoute,
      outline,
      slideIndex,
      slideSpec,
      brief: params.brief,
      extraInstruction: params.extraInstruction,
      wikiStanceBlock: params.wikiStanceBlock,
      project: params.project,
      visibleRecords: params.visibleLibraryRecords,
      materializeAsset: params.materializeAsset,
      askJson: (staticPrefix, dynamicSuffix, schema) => {
        signal?.throwIfAborted();
        return invokeSlideJson<Record<string, unknown>>(
          withOutputLanguage(SHOWCASE_SYSTEM_PROMPT),
          { staticPrefix, dynamicSuffix },
          schema,
          {
            ...opts,
            cacheKey: `aside-showcase:${showcaseRoute.kind}:v1:${projectId}:${outline.styleId}`,
            temperature: 0.2,
          },
        );
      },
    });
    return { sectionHtml, showcase };
  }
  const layout = (params.slideSpec.layoutId || '').trim();

  // Check fixed editableFrame for structural cover/closing/chapter slides across ALL engines BEFORE building
  // the full style.md prompt (saves ~70% tokens & avoids LLM layout drift on structural pages).
  const canTryFixedFrame = canUseFixedFrameForSlide({
    styleId: params.outline.styleId,
    slideSpec: params.slideSpec,
    brief: params.brief,
    playbookId: playbook.id,
    uploadedImages: params.uploadedImages,
    visibleLibraryRecords: params.visibleLibraryRecords,
    extraInstruction: params.extraInstruction,
  });
  let frame: ReturnType<typeof editableFrame> = null;
  if (canTryFixedFrame) {
    const padNum = String(params.slideIndex + 1).padStart(2, '0');
    const structHtml = extractLayoutSection(params.outline.styleId, layout, {
      stripSlotSrc: true,
      label: `${padNum} ${params.slideSpec.title.slice(0, 18)}`,
      slotPrefix: `p${padNum}`,
    });
    const candidateFrame = structHtml ? editableFrame(structHtml) : null;
    if (candidateFrame && (layout !== 'chapter' || Object.keys(candidateFrame.fields).length <= 24)) {
      frame = candidateFrame;
    }
  }

  let sectionHtml: string | undefined;
  if (frame) {
    const schema = obj({
      fields: obj(Object.fromEntries(Object.keys(frame.fields).map((key) => [key, str('纯文本')]))),
    });
    const { outline, slideSpec } = params;
    const hasImagePromptField = Object.values(frame.fields).some((desc) => desc.startsWith('data-prompt · '));
    const styleVisualGuide = hasImagePromptField
      ? `配图提示词（data-prompt）规范：必须贴合「${getStylePreset(outline.styleId).name}」视觉基因（${getStyleDnaSummary(outline.styleId)}），控制在 120～220 字以内，画面干净无文字、无水印、无 Logo。`
      : '';
    const prompt = [
      `项目：${outline.projectName}｜品牌：${outline.brandName}｜听众：${outline.audience}｜定位：${outline.positioning}`,
      `核心底座：${outline.coreBase}｜边界：${outline.boundaries.join('；')}`,
      `第 ${params.slideIndex + 1}/${outline.slides.length} 页 · ${layout}（本页体裁标题上限 ≤ ${playbook.copyPolicy.titleMaxChars} 字）。`,
      JSON.stringify(slideSpec),
      ...(params.wikiStanceBlock?.trim() ? [params.wikiStanceBlock.trim()] : []),
      ...(mergeStudioWikiDynamicBlock(params.wikiRecalledBlock, params.wikiConflictBlock)
        ? [mergeStudioWikiDynamicBlock(params.wikiRecalledBlock, params.wikiConflictBlock)]
        : []),
      formatBriefContext(params.brief, 6000, slideSpec.title + ' ' + slideSpec.conclusion),
      ...(styleVisualGuide ? [styleVisualGuide] : []),
      '模板字段（含标签/字号/原字数与示例）。逐项改写，文案严格接近原字数（超大装饰缩写位仅填 2～4 个字母/短标识），无依据的联系方式等可留空。',
      JSON.stringify(frame.fields),
    ].join('\n\n');
    const filled = await invokeSlideJson<{ fields: Record<string, string> }>(
      `请依据本页大纲填写现有演示模板的文字与配图描述。使用真实项目信息，保留原模板视觉语言。${FIXED_FRAME_COPY_RULE}仅输出字段值。`,
      prompt,
      schema,
      opts,
    );
    sectionHtml = frame.fill(filled.fields);
  }
  if (!sectionHtml) {
    const minimalKeynoteChapter = isKeynoteMinimalChapter(params.slideSpec, playbook.id);
    const isStructuralFrame =
      !minimalKeynoteChapter && STRUCTURAL_FRAME_LAYOUTS.has(layout) && hasLayout(params.outline.styleId, layout);
    const effectiveChromeMode = resolveSlideChromeMode(params.slideSpec, playbook);
    const hasConclusion = Boolean((params.slideSpec.conclusion || '').trim());
    const { staticPrefix, dynamicSuffix, fallbackHtml } = buildSlidePromptParts({
      ...params,
      ...(chartFallbackNote ? { chartFallbackNote } : {}),
    });
    let full = await invokeSlideJson<{ sectionHtml: string }>(
      withOutputLanguage(SLIDE_FILL_SYSTEM_PROMPT),
      { staticPrefix, dynamicSuffix },
      SLIDE_HTML_SCHEMA,
      opts,
    );
    let cleaned = applySlideChromeModeToHtml(cleanSectionHtml(full.sectionHtml, fallbackHtml), {
      chromeMode: effectiveChromeMode,
      hasConclusion,
      isStructuralFrame,
    });
    const defects = detectGeneratedSlideDefects(full.sectionHtml, cleaned);
    if (defects.length > 0 && !params.signal?.aborted) {
      const correctiveSuffix = `${dynamicSuffix}\n\n## 【结构校验重试提醒】\n你上一版输出存在以下必须修复的缺陷：${defects.join('；')}。请重新输出完整闭合的 \`<section ...>...</section>\`（替换全部 \`{{...}}\` 与 \`<!-- CONTENT_AREA -->\`）。`;
      try {
        const retried = await invokeSlideJson<{ sectionHtml: string }>(
          withOutputLanguage(SLIDE_FILL_SYSTEM_PROMPT),
          { staticPrefix, dynamicSuffix: correctiveSuffix },
          SLIDE_HTML_SCHEMA,
          opts,
        );
        const retryCleaned = applySlideChromeModeToHtml(cleanSectionHtml(retried.sectionHtml, fallbackHtml), {
          chromeMode: effectiveChromeMode,
          hasConclusion,
          isStructuralFrame,
        });
        const retryDefects = detectGeneratedSlideDefects(retried.sectionHtml, retryCleaned);
        if (retryDefects.length < defects.length || retryDefects.length === 0) {
          full = retried;
          cleaned = retryCleaned;
        }
      } catch (retryErr) {
        if (params.signal?.aborted || (retryErr instanceof Error && retryErr.name === 'AbortError')) {
          throw retryErr;
        }
      }
    }
    sectionHtml = cleaned;
  }

  return { sectionHtml: await finalizeGeneratedSlideHtml(sectionHtml, params) };
}

const SLIDES_MICRO_BATCH_SCHEMA = obj(
  {
    slides: {
      type: 'ARRAY',
      description: '按顺序生成的 2～3 页完整幻灯片 HTML 数组（每项必须带精确的 slideNumber）',
      items: obj(
        {
          slideNumber: num('该页在整套大纲中的 1-based 页码'),
          sectionHtml: SLIDE_HTML_SCHEMA.properties.sectionHtml,
        },
        ['slideNumber', 'sectionHtml'],
      ),
    },
  },
  ['slides'],
);

const SLIDES_MICRO_BATCH_SYSTEM_PROMPT = `${SLIDE_FILL_SYSTEM_PROMPT}

## 多页微批并行输出要求
- 本次你将一次性收到 **2～3 页**同风格正文内容页的大纲规格，请在同一份 JSON 的 \`slides\` 数组中按 \`slideNumber\` 逐页完整输出每一页的 \`sectionHtml\`。
- 严格保留每页各自的 \`slideNumber\`、\`data-label\`、\`{{PAGE_NUM}}\` 与内容要点，严禁漏页、合并页或在不同页之间复用完全相同的卡片排版（相邻两页视觉节奏应适度错落）。`;

type MicroBatchEntry = {
  slideNumber?: number;
  sectionHtml?: string;
};

type BuiltMicroBatchItem = {
  slideIndex: number;
  slideSpec: StudioOutlineSlide;
  parts: ReturnType<typeof buildSlidePromptParts>;
};

function buildMicroBatchPayload(params: {
  outline: StudioOutline;
  items: { slideIndex: number; slideSpec: StudioOutlineSlide; chartFallbackNote?: string }[];
  brief: DeckBrief;
  extraInstruction?: string;
  wikiStanceBlock?: string;
  wikiRecalledBlock?: string;
  wikiConflictBlock?: string;
  mediaVisionBlock?: string;
  visibleLibraryRecords?: LibraryAssetRecord[];
  activeWikiId?: string | null;
}): { builtItems: BuiltMicroBatchItem[]; staticPrefix: string; dynamicSuffix: string } {
  const builtItems: BuiltMicroBatchItem[] = params.items.map((it) => ({
    slideIndex: it.slideIndex,
    slideSpec: it.slideSpec,
    parts: buildSlidePromptParts({
      outline: params.outline,
      slideIndex: it.slideIndex,
      slideSpec: it.slideSpec,
      brief: params.brief,
      extraInstruction: params.extraInstruction,
      chartFallbackNote: it.chartFallbackNote,
      wikiStanceBlock: params.wikiStanceBlock,
      wikiRecalledBlock: params.wikiRecalledBlock,
      wikiConflictBlock: params.wikiConflictBlock,
      mediaVisionBlock: params.mediaVisionBlock,
      visibleLibraryRecords: params.visibleLibraryRecords,
      activeWikiId: params.activeWikiId,
    }),
  }));
  const staticPrefix = builtItems[0].parts.staticPrefix;
  const pageListLabel = builtItems.map((it) => `P${String(it.slideIndex + 1).padStart(2, '0')}`).join('、');
  const dynamicSuffix = [
    `## 本次微批连续生成共 ${builtItems.length} 页（${pageListLabel}），请在 \`slides\` 数组中逐页完整输出：`,
    ...builtItems.map(
      (it) => `### === 第 ${it.slideIndex + 1} 页（slideNumber: ${it.slideIndex + 1}）===\n${it.parts.dynamicSuffix}`,
    ),
  ].join('\n\n');
  return { builtItems, staticPrefix, dynamicSuffix };
}

function parseMicroBatchSlidesResult(
  outline: StudioOutline,
  builtItems: BuiltMicroBatchItem[],
  res: { slides?: MicroBatchEntry[] } | null | undefined,
): Map<number, GeneratedSlideResult> {
  const out = new Map<number, GeneratedSlideResult>();
  const playbook = getDeckPlaybook(outline.playbookId);
  const rawList = Array.isArray(res?.slides) ? res.slides : [];
  const bySlideNum = new Map<number, MicroBatchEntry>();
  rawList.forEach((entry, i) => {
    if (!entry || typeof entry !== 'object') return;
    const explicitNum = typeof entry.slideNumber === 'number' ? Math.round(entry.slideNumber) : NaN;
    const resolvedNum =
      Number.isInteger(explicitNum) && builtItems.some((it) => it.slideIndex + 1 === explicitNum)
        ? explicitNum
        : rawList.length === builtItems.length
          ? builtItems[i].slideIndex + 1
          : NaN;
    if (Number.isInteger(resolvedNum) && !bySlideNum.has(resolvedNum)) {
      bySlideNum.set(resolvedNum, entry);
    }
  });

  for (const item of builtItems) {
    const entry = bySlideNum.get(item.slideIndex + 1);
    if (!entry || typeof entry.sectionHtml !== 'string' || !/<section\b[\s\S]*<\/section>/i.test(entry.sectionHtml)) {
      continue;
    }
    const rawLid = (item.slideSpec.layoutId || '').trim();
    const minimalKeynoteChapter = isKeynoteMinimalChapter(item.slideSpec, playbook.id);
    const isStructuralFrame =
      !minimalKeynoteChapter && STRUCTURAL_FRAME_LAYOUTS.has(rawLid) && hasLayout(outline.styleId, rawLid);
    const effectiveChromeMode = resolveSlideChromeMode(item.slideSpec, playbook);
    const hasConclusion = Boolean((item.slideSpec.conclusion || '').trim());
    const cleaned = applySlideChromeModeToHtml(cleanSectionHtml(entry.sectionHtml, item.parts.fallbackHtml), {
      chromeMode: effectiveChromeMode,
      hasConclusion,
      isStructuralFrame,
    });
    if (!cleaned || /<!--\s*CONTENT_AREA\s*-->/.test(cleaned)) {
      continue;
    }
    out.set(item.slideIndex, { sectionHtml: cleaned });
  }
  return out;
}

const SLIDES_MICRO_BATCH_SESSION_CONTINUE_PREFIX =
  '沿用上方会话中已载入的【全局文稿信息、体裁 Playbook、本套风格完整设计规范（style.md）、1920×1080 标准内容页外框、全篇目录脉络与参考资料】，继续按相同 JSON 结构输出以下下一页组的完整 `sectionHtml`（保持视觉基因 100% 统一、相邻页面版面节奏错落有致，严禁遗漏页码或输出占位注释）：';

export type SlidesMicroBatchJsonSessionRunner = <T>(
  schema: Record<string, unknown>,
  options: AgyJsonSessionOptions | undefined,
  run: (session: AgyJsonSession) => Promise<T>,
) => Promise<T>;

export interface SlidesMicroBatchChunkInput {
  items: { slideIndex: number; slideSpec: StudioOutlineSlide; chartFallbackNote?: string }[];
  getExtraInstruction?: () => string | undefined;
  wikiRecalledBlock?: string;
  wikiConflictBlock?: string;
}

/**
 * Runs multiple consecutive 2–3 slide micro-batches inside ONE persistent `withAgyJsonSession`
 * on Antigravity CLI so Turn 1 loads `staticPrefix` (`style.md` + `shell.html` + `playbook.md` + outline)
 * once and Turn 2..K send only per-chunk `dynamicSuffix`, unlocking KV-cache reuse across the deck build.
 * On any non-abort session disconnect/error, releases the session cleanly, falls back to cold
 * `generateStudioSlidesMicroBatch` for the failed chunk, and resumes remaining chunks safely.
 */
async function finalizeMicroBatchSlidesResult(
  parsed: Map<number, GeneratedSlideResult>,
  opts: SlideAssetFinalizationOptions,
): Promise<Map<number, GeneratedSlideResult>> {
  const out = new Map<number, GeneratedSlideResult>();
  for (const [slideIndex, item] of parsed.entries()) {
    const finalizedHtml = await finalizeGeneratedSlideHtml(item.sectionHtml, opts);
    out.set(slideIndex, { ...item, sectionHtml: finalizedHtml });
  }
  return out;
}

export async function runStudioSlidesMicroBatchSession(params: {
  projectId: string;
  outline: StudioOutline;
  chunks: SlidesMicroBatchChunkInput[];
  brief: DeckBrief;
  uploadedImages?: StudioUploadedImage[];
  visibleLibraryRecords?: LibraryAssetRecord[];
  activeWikiId?: string | null;
  materializeAsset?: (assetId: string) => Promise<{
    assetRelPath: string;
    asset: LibraryAssetRecord;
  } | null>;
  resolveSlideAssets?: (
    html: string,
    mode: 'strict' | 'lenient',
  ) => Promise<ResolveSlideAssetsResult>;
  wikiStanceBlock?: string;
  mediaVisionBlock?: string;
  cacheKey?: string;
  onChunkStart?: (chunkIndex: number) => void;
  onChunkComplete?: (chunkIndex: number, results: Map<number, GeneratedSlideResult> | null) => Promise<void>;
  shouldStop?: () => boolean;
  onUsage?: (usage: StudioTokenUsage) => void;
  signal?: AbortSignal;
  jsonSessionRunner?: SlidesMicroBatchJsonSessionRunner;
  coldFallback?: (
    chunk: SlidesMicroBatchChunkInput,
    extraInstruction?: string,
  ) => Promise<Map<number, GeneratedSlideResult>>;
}): Promise<void> {
  if (params.chunks.length === 0) return;
  const agentCfg = studioAgentSettings();
  const sessionRunner = params.jsonSessionRunner ?? withAgyJsonSession;
  const runCold =
    params.coldFallback ??
    ((chunk: SlidesMicroBatchChunkInput, extraInstruction?: string) =>
      generateStudioSlidesMicroBatch({
        projectId: params.projectId,
        outline: params.outline,
        items: chunk.items,
        brief: params.brief,
        uploadedImages: params.uploadedImages,
        visibleLibraryRecords: params.visibleLibraryRecords,
        activeWikiId: params.activeWikiId,
        materializeAsset: params.materializeAsset,
        resolveSlideAssets: params.resolveSlideAssets,
        ...(extraInstruction ? { extraInstruction } : {}),
        wikiStanceBlock: params.wikiStanceBlock,
        wikiRecalledBlock: chunk.wikiRecalledBlock,
        wikiConflictBlock: chunk.wikiConflictBlock,
        mediaVisionBlock: params.mediaVisionBlock,
        cacheKey: params.cacheKey,
        onUsage: params.onUsage,
        signal: params.signal,
      }));

  let cursor = 0;
  const startedChunks = new Set<number>();
  const startChunkOnce = (idx: number) => {
    if (startedChunks.has(idx)) return;
    startedChunks.add(idx);
    params.onChunkStart?.(idx);
  };
  while (cursor < params.chunks.length) {
    if (params.signal?.aborted || params.shouldStop?.()) break;

    // If only 1 chunk remains, a cold single-turn call avoids unnecessary persistent-session overhead.
    if (params.chunks.length - cursor === 1 && !params.jsonSessionRunner) {
      const idx = cursor++;
      const chunk = params.chunks[idx];
      startChunkOnce(idx);
      const extraInstruction = chunk.getExtraInstruction?.();
      let resMap: Map<number, GeneratedSlideResult> | null = null;
      try {
        resMap = await runCold(chunk, extraInstruction);
      } catch (err) {
        if (params.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) throw err;
        resMap = null;
      }
      await params.onChunkComplete?.(idx, resMap);
      break;
    }

    const cursorBefore = cursor;
    let failedChunkIdx: number | null = null;
    let failedExtraInstruction: string | undefined;
    let callbackError: unknown;
    let hasCallbackError = false;
    try {
      await sessionRunner(
        SLIDES_MICRO_BATCH_SCHEMA,
        {
          model: agentCfg.agyModel || undefined,
          effort: agentCfg.agyEffort || undefined,
          signal: params.signal,
          timeoutMs: 180_000,
        },
        async (session) => {
          let sessionTurnCount = 0;
          while (cursor < params.chunks.length) {
            if (params.signal?.aborted || params.shouldStop?.()) break;
            if (!session.alive) break;

            const idx = cursor;
            const chunk = params.chunks[idx];
            startChunkOnce(idx);
            const extraInstruction = chunk.getExtraInstruction?.();
            const { builtItems, staticPrefix, dynamicSuffix } = buildMicroBatchPayload({
              outline: params.outline,
              items: chunk.items,
              brief: params.brief,
              extraInstruction,
              wikiStanceBlock: params.wikiStanceBlock,
              wikiRecalledBlock: chunk.wikiRecalledBlock,
              wikiConflictBlock: chunk.wikiConflictBlock,
              mediaVisionBlock: params.mediaVisionBlock,
              visibleLibraryRecords: params.visibleLibraryRecords,
              activeWikiId: params.activeWikiId,
            });
            const prompt =
              sessionTurnCount === 0
                ? `${withOutputLanguage(SLIDES_MICRO_BATCH_SYSTEM_PROMPT)}\n\n${staticPrefix}\n\n${dynamicSuffix}`
                : `${SLIDES_MICRO_BATCH_SESSION_CONTINUE_PREFIX}\n\n${dynamicSuffix}`;
            let res: { slides?: MicroBatchEntry[] };
            try {
              res = await session.sendTurn<{ slides?: MicroBatchEntry[] }>(prompt, {
                signal: params.signal,
                timeoutMs: 180_000,
                onUsage: params.onUsage,
              });
            } catch (err) {
              if (params.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) throw err;
              // Release session cleanly before running cold fallback so runSerializedAgyJson never deadlocks.
              failedChunkIdx = idx;
              failedExtraInstruction = extraInstruction;
              cursor += 1;
              break;
            }
            sessionTurnCount += 1;
            cursor += 1;
            const parsed = await finalizeMicroBatchSlidesResult(
              parseMicroBatchSlidesResult(params.outline, builtItems, res),
              params,
            );
            try {
              await params.onChunkComplete?.(idx, parsed);
            } catch (err) {
              callbackError = err;
              hasCallbackError = true;
              throw err;
            }
          }
        },
      );
    } catch (err) {
      if (hasCallbackError) throw callbackError;
      if (params.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) throw err;
      if (failedChunkIdx === null && cursor < params.chunks.length) {
        failedChunkIdx = cursor;
        failedExtraInstruction = params.chunks[cursor].getExtraInstruction?.();
        cursor += 1;
      }
    }
    if (hasCallbackError) throw callbackError;

    // Guard against dead-on-arrival sessions (e.g. session.alive === false before Turn 0)
    // so the outer loop never spins infinitely spawning sessions.
    if (
      !params.signal?.aborted &&
      !params.shouldStop?.() &&
      failedChunkIdx === null &&
      cursor === cursorBefore &&
      cursor < params.chunks.length
    ) {
      failedChunkIdx = cursor;
      failedExtraInstruction = params.chunks[cursor].getExtraInstruction?.();
      cursor += 1;
    }

    if (failedChunkIdx !== null && !params.signal?.aborted) {
      const chunk = params.chunks[failedChunkIdx];
      startChunkOnce(failedChunkIdx);
      let fallbackRes: Map<number, GeneratedSlideResult> | null = null;
      try {
        fallbackRes = await runCold(chunk, failedExtraInstruction);
      } catch (err) {
        if (params.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) throw err;
        fallbackRes = null;
      }
      await params.onChunkComplete?.(failedChunkIdx, fallbackRes);
    }
  }
}

/**
 * Generate 2–3 eligible content slides in a single headless CLI / JSON call (primarily for
 * Antigravity CLI where each process spawn incurs ~1.2s cooldown + full prompt overhead).
 * Returns a Map keyed by 0-based `slideIndex`; any missing or malformed slide is omitted so the
 * caller seamlessly falls back to single-slide generation.
 */
export async function generateStudioSlidesMicroBatch(params: {
  projectId: string;
  outline: StudioOutline;
  items: { slideIndex: number; slideSpec: StudioOutlineSlide; chartFallbackNote?: string }[];
  brief: DeckBrief;
  uploadedImages?: StudioUploadedImage[];
  visibleLibraryRecords?: LibraryAssetRecord[];
  activeWikiId?: string | null;
  materializeAsset?: (assetId: string) => Promise<{
    assetRelPath: string;
    asset: LibraryAssetRecord;
  } | null>;
  resolveSlideAssets?: (
    html: string,
    mode: 'strict' | 'lenient',
  ) => Promise<ResolveSlideAssetsResult>;
  extraInstruction?: string;
  wikiStanceBlock?: string;
  wikiRecalledBlock?: string;
  wikiConflictBlock?: string;
  mediaVisionBlock?: string;
  cacheKey?: string;
  onUsage?: (usage: StudioTokenUsage) => void;
  signal?: AbortSignal;
}): Promise<Map<number, GeneratedSlideResult>> {
  const out = new Map<number, GeneratedSlideResult>();
  if (params.items.length === 0) return out;
  if (params.items.length === 1) {
    const only = params.items[0];
    const single = await generateStudioSlide({
      projectId: params.projectId,
      outline: params.outline,
      slideIndex: only.slideIndex,
      slideSpec: only.slideSpec,
      brief: params.brief,
      uploadedImages: params.uploadedImages,
      visibleLibraryRecords: params.visibleLibraryRecords,
      activeWikiId: params.activeWikiId,
      materializeAsset: params.materializeAsset,
      resolveSlideAssets: params.resolveSlideAssets,
      extraInstruction: params.extraInstruction,
      wikiStanceBlock: params.wikiStanceBlock,
      wikiRecalledBlock: params.wikiRecalledBlock,
      wikiConflictBlock: params.wikiConflictBlock,
      mediaVisionBlock: params.mediaVisionBlock,
      cacheKey: params.cacheKey,
      onUsage: params.onUsage,
      signal: params.signal,
    });
    out.set(only.slideIndex, single);
    return out;
  }

  const model = activeCardModel();
  const { builtItems, staticPrefix, dynamicSuffix } = buildMicroBatchPayload({
    outline: params.outline,
    items: params.items,
    brief: params.brief,
    extraInstruction: params.extraInstruction,
    wikiStanceBlock: params.wikiStanceBlock,
    wikiRecalledBlock: params.wikiRecalledBlock,
    wikiConflictBlock: params.wikiConflictBlock,
    mediaVisionBlock: params.mediaVisionBlock,
    visibleLibraryRecords: params.visibleLibraryRecords,
    activeWikiId: params.activeWikiId,
  });

  const playbook = getDeckPlaybook(params.outline.playbookId);
  const pbKeySuffix = playbook.id === 'solution-pitch' ? '' : `:${playbook.id}`;
  const res = await generateStudioJson<{ slides?: MicroBatchEntry[] }>(
    model,
    withOutputLanguage(SLIDES_MICRO_BATCH_SYSTEM_PROMPT),
    { staticPrefix, dynamicSuffix },
    SLIDES_MICRO_BATCH_SCHEMA,
    {
      signal: params.signal,
      cacheKey: params.cacheKey ?? `aside-slide:${params.outline.styleId}${pbKeySuffix}:${params.outline.projectName}`,
      minChars: BATCH_GEMINI_EXPLICIT_CACHE_MIN_CHARS,
      onUsage: params.onUsage,
    },
  );

  return finalizeMicroBatchSlidesResult(parseMicroBatchSlidesResult(params.outline, builtItems, res), params);
}

// ── Auto DOM Self-Healing Pass ─────────────────────────────────────────────────

const REPAIR_SCHEMA = obj(
  {
    summary: str('简述本次自动修复了哪几处溢出/孤字/残留问题（不超过 35 字）'),
    sectionHtml: str('修复后的完整 <section ...>...</section> HTML，保留全部设计样式 Token 不变'),
  },
  ['summary', 'sectionHtml'],
);

const REPAIR_SYSTEM_PROMPT = `你是 HTML 幻灯片版面质检修复专家。
真实浏览器 1920×1080 渲染检测器（deck_checks.js）在当前 \`<section>\` 中发现了版面问题。请在不改变任何配色、背景和主体字号体系的前提下精准修复：
1. **文字溢出卡片 / 被裁切**：将该容器内的文案精简压缩 25%～40%，删去修饰虚词，保留核心判断与数字。
2. **短标题末行掉出单字（孤字折行）**：将该短标题精简 1～2 个字，使其稳稳落在一行内。
3. **连续箭头 / 悬空箭头 / 正文折行孤立箭头**：补齐或成对删去多余箭头，正文句中把 \`→\` 改为“至 / 走向 / 升级为”。
4. **残留模板占位词或示例长句**：彻底改写为符合本页主题的真实表述。
严禁删除 \`<image-slot>\` 或破坏外层布局结构。`;

export async function repairStudioSlideHtml(params: {
  styleId: PptStyleId;
  projectName: string;
  brandName: string;
  slideTitle: string;
  sectionHtml: string;
  issues: DeckCheckIssue[];
  signal?: AbortSignal;
}): Promise<{ summary: string; sectionHtml: string }> {
  const model = activeCardModel();
  const issueLines = params.issues.map((it, idx) => `${idx + 1}. [${it.why}] 涉及文本：「${it.text}」`).join('\n');

  const prompt = `方案名称：${params.projectName}｜品牌署名：${params.brandName}｜本页标题：${params.slideTitle}

## 浏览器 DOM 实测检出的问题清单（必须全部消除）
${issueLines}

## 当前页面 \`<section>\` HTML
\`\`\`html
${params.sectionHtml}
\`\`\``;

  const res = await generateStudioJson<{ summary: string; sectionHtml: string }>(
    model,
    REPAIR_SYSTEM_PROMPT,
    prompt,
    REPAIR_SCHEMA,
    { signal: params.signal },
  );

  return {
    summary: (res.summary || '已压缩溢出文案并修正版面').trim(),
    sectionHtml: cleanSectionHtml(res.sectionHtml, params.sectionHtml),
  };
}

// ── Layout Switch & Cross-Style Migration ──────────────────────────────────────

const ADAPT_LAYOUT_SCHEMA = obj(
  {
    sectionHtml: str(
      '将原页核心信息重构后的完整 1920×1080 <section ...>...</section> HTML：100% 统一于目标风格页框与设计 Token，零溢出、零模板示例词残留',
    ),
  },
  ['sectionHtml'],
);

const ADAPT_LAYOUT_SYSTEM_PROMPT = `你是 HTML 演示文稿版式重构专家。
请把【原幻灯片的业务内容与核心数据】无损迁移并重组到目标风格与版式中：
- **当目标版式为 \`auto\`（随内容自适应编排）时**：严格保留所给【目标风格 1920×1080 标准内容页外框】（底色、安全边距、页眉 kicker/大标题/页码、页脚与装饰线），在 \`<!-- CONTENT_AREA -->\` 安全区内遵循 \`style.md\` 色值与字号规范，按原页真实的论点数/层级数/表格/流程步数自由编排最合理的 Flexbox/Grid 组件（N 步流程严格配 N-1 个独立箭头格，严禁小于 20px 字号、严禁违背零圆角等风格禁忌、严禁使用 Emoji）。
- **当目标版式为具体 \`@layout\` 模板时**：100% 保留目标模板的配色、字号、间距、边框、装饰块与内联样式，在忠于原意的前提下将原页内容重组进目标版式结构，严格控制每格字数不溢出、不产生单字孤行。
- 若含 \`<image-slot>\`，保留其 \`id\`/\`shape\`/\`fit\`/\`data-source\`；**若原页已有实图或视频槽位（含 \`src\`）**，必须尽量保留对应 \`<image-slot>\` 及其 \`src\`/\`media\`/\`poster\`/\`data-source\`，不得擅自丢弃用户已上传或已生成的配图/视频；对于空白配图槽位，改写贴合本页主题与目标风格的 \`placeholder\` 和 \`data-prompt\`（无文字无 Logo），不写示例 \`src\`。
- 彻底清除所有示例占位文字（如“品牌名称”“BRAND NAME”“智能运营平台”）。`;

/**
 * Deterministically re-attach filled media (`src`, video attrs, `data-source`)
 * from the source slide onto `<image-slot>` elements in the adapted section HTML
 * so layout / cross-style switches never silently drop user-uploaded images/videos
 * or already-generated slot assets.
 */
export function preserveSourceMediaSlots(sourceSectionHtml: string, adaptedSectionHtml: string): string {
  const sourceFilled = extractSlotsFromSections([sourceSectionHtml]).filter((s) => Boolean(s.src.trim()));
  if (sourceFilled.length === 0) return adaptedSectionHtml;
  const targetSlots = extractSlotsFromSections([adaptedSectionHtml]);
  if (targetSlots.length === 0) return adaptedSectionHtml;

  let nextHtml = adaptedSectionHtml;
  const claimedTargetIds = new Set<string>();
  const unmatchedSources: typeof sourceFilled = [];

  const applySlotPatch = (targetId: string, srcSlot: (typeof sourceFilled)[number]) => {
    claimedTargetIds.add(targetId);
    nextHtml = updateSlotInSectionHtml(nextHtml, targetId, {
      src: srcSlot.src,
      media: srcSlot.media === 'video' ? 'video' : null,
      ...(srcSlot.poster ? { poster: srcSlot.poster } : {}),
      ...(srcSlot.media === 'video'
        ? {
            autoplay: srcSlot.autoplay ?? true,
            loop: srcSlot.loop ?? false,
            muted: srcSlot.muted ?? false,
          }
        : {}),
      ...(srcSlot.fit ? { fit: srcSlot.fit } : {}),
      ...(srcSlot.durationSec !== undefined ? { durationSec: srcSlot.durationSec } : {}),
      userSource: srcSlot.userSource ? true : null,
      ...(srcSlot.prompt ? { prompt: srcSlot.prompt } : {}),
    });
  };

  // Pass 1: exact slotId matches.
  for (const srcSlot of sourceFilled) {
    const exact = targetSlots.find((t) => t.slotId === srcSlot.slotId && !claimedTargetIds.has(t.slotId));
    if (exact) {
      if (!exact.src.trim() || (srcSlot.userSource && exact.src.trim() !== srcSlot.src.trim())) {
        applySlotPatch(exact.slotId, srcSlot);
      } else {
        claimedTargetIds.add(exact.slotId);
      }
    } else {
      unmatchedSources.push(srcSlot);
    }
  }

  // Pass 2: bind remaining filled source slots onto unfilled target slots in order
  // (prioritizing user-uploaded assets first so they are never lost).
  const orderedUnmatched = [
    ...unmatchedSources.filter((s) => s.userSource),
    ...unmatchedSources.filter((s) => !s.userSource),
  ];
  for (const srcSlot of orderedUnmatched) {
    const emptyTarget = targetSlots.find((t) => !claimedTargetIds.has(t.slotId) && !t.src.trim());
    if (!emptyTarget) break;
    applySlotPatch(emptyTarget.slotId, srcSlot);
  }

  return nextHtml;
}

export function buildAdaptSlidePromptParts(params: {
  targetStyleId: PptStyleId;
  targetLayoutId: string;
  slideIndex: number;
  totalSlides?: number;
  slideTitle: string;
  brandName: string;
  projectName: string;
  sourceSectionHtml: string;
}): { staticPrefix: string; dynamicSuffix: string; fallbackTemplate: string } {
  const padNum = String(params.slideIndex + 1).padStart(2, '0');
  const totalSlides = Math.max(1, params.totalSlides ?? params.slideIndex + 1);
  const padTotal = String(totalSlides).padStart(2, '0');
  const extracted = extractSlidePlainText(params.sourceSectionHtml);
  const resolvedTitle = (params.slideTitle || extracted.title || `第 ${params.slideIndex + 1} 页`).trim();
  const autoMode = isAutoLayout(params.targetLayoutId);
  const { styleMd } = getStyleDocs(params.targetStyleId);

  // Shared parameterized page shell stays byte-identical across all slides in a full-deck style switch!
  const sharedShellHtml = buildStandardPageShell(params.targetStyleId, 0, totalSlides, {
    language: deckTextLanguage(params.projectName || resolvedTitle),
    brandName: params.brandName,
    projectName: params.projectName,
    chapter: '{{CHAPTER}}',
    title: '{{TITLE}}',
    conclusion: '{{CONCLUSION}}',
    layoutId: AUTO_LAYOUT_ID,
    reusable: true,
  });

  const fallbackTemplate = autoMode
    ? buildStandardPageShell(params.targetStyleId, params.slideIndex, totalSlides, {
        brandName: params.brandName,
        projectName: params.projectName,
        title: resolvedTitle,
        layoutId: AUTO_LAYOUT_ID,
      })
    : extractLayoutSection(params.targetStyleId, params.targetLayoutId, {
        stripSlotSrc: true,
        label: `${padNum} ${resolvedTitle.slice(0, 18)}`,
        slotPrefix: `p${padNum}`,
      });

  const catMeta = autoMode
    ? undefined
    : listStyleCatalogs()
        .find((c) => c.id === params.targetStyleId)
        ?.layouts.find((l) => l.id === params.targetLayoutId);

  const staticPrefix = `方案名称：${params.projectName}｜品牌署名：${params.brandName}
目标风格：\`${params.targetStyleId}\`（${getStyleDnaSummary(params.targetStyleId)}）
${styleMd ? `\n## 目标风格设计规范（style.md）\n${styleMd}` : ''}

## 目标风格 1920×1080 标准内容页外框（当目标版式为 \`auto\` 时原样保留此外框，替换占位变量并将主体内容编排入 \`<!-- CONTENT_AREA -->\`）
\`\`\`html
${sharedShellHtml}
\`\`\``;

  const targetBlock = autoMode
    ? `请沿用上方【目标风格 1920×1080 标准内容页外框】，将 \`data-label\` 设为 \`${padNum} ${resolvedTitle.slice(0, 18)}\`、\`data-layout\` 设为 \`${AUTO_LAYOUT_ID}\`、\`{{PAGE_NUM}}\` 设为 \`${padNum}\`、\`{{PAGE_TOTAL}}\` 设为 \`${padTotal}\`，按原页真实内容在 \`<!-- CONTENT_AREA -->\` 中编排最匹配版面。`
    : `## 目标新模板 \`<section>\` HTML
\`\`\`html
${fallbackTemplate}
\`\`\``;

  const sourceFilledSlots = extractSlotsFromSections([params.sourceSectionHtml]).filter((s) => Boolean(s.src.trim()));
  const mediaHintBlock =
    sourceFilledSlots.length > 0
      ? `\n\n## 原页已绑定媒体槽位（请在新版式中保留对应 \`<image-slot>\` 槽位与 \`src\`，切勿丢弃）\n${sourceFilledSlots
          .map(
            (s) =>
              `- \`id="${s.slotId}"\`｜类型：${s.media === 'video' ? '视频' : '图片'}${s.userSource ? '（用户上传素材，务必保留）' : ''}｜\`src="${s.src}"\`${s.placeholder ? `｜说明：${s.placeholder}` : ''}`,
          )
          .join('\n')}`
      : '';

  const dynamicSuffix = `## 当前要迁移的第 ${params.slideIndex + 1} / ${totalSlides} 页
- 目标版式：\`${autoMode ? AUTO_LAYOUT_ID : params.targetLayoutId}\`（${
    autoMode
      ? '随内容自适应编排：保留目标风格标准页框，按原页真实条目/层级/表格/步骤数自由组织最匹配版面'
      : catMeta
        ? `${catMeta.name}｜容量：${catMeta.capacity}`
        : '指定版式模板'
  }）

## 原页提取的业务内容（必须忠实保留核心观点、条目数量与真实数据）
标题：${resolvedTitle}
正文内容：
${extracted.text}${mediaHintBlock}

${targetBlock}`;

  return { staticPrefix, dynamicSuffix, fallbackTemplate };
}

export async function adaptSlideToLayout(params: {
  targetStyleId: PptStyleId;
  targetLayoutId: string;
  slideIndex: number;
  totalSlides?: number;
  slideTitle: string;
  brandName: string;
  projectName: string;
  sourceSectionHtml: string;
  cacheKey?: string;
  onUsage?: (usage: StudioTokenUsage) => void;
  signal?: AbortSignal;
}): Promise<string> {
  const model = activeCardModel();
  const { staticPrefix, dynamicSuffix, fallbackTemplate } = buildAdaptSlidePromptParts(params);

  const res = await generateStudioJson<{ sectionHtml: string }>(
    model,
    withOutputLanguage(ADAPT_LAYOUT_SYSTEM_PROMPT),
    { staticPrefix, dynamicSuffix },
    ADAPT_LAYOUT_SCHEMA,
    {
      signal: params.signal,
      cacheKey: params.cacheKey ?? `aside-adapt:${params.targetStyleId}:${params.projectName}`,
      minChars: BATCH_GEMINI_EXPLICIT_CACHE_MIN_CHARS,
      onUsage: params.onUsage,
    },
  );

  const cleaned = cleanSectionHtml(res.sectionHtml, fallbackTemplate);
  return preserveSourceMediaSlots(params.sourceSectionHtml, cleaned);
}

// ── 1-Click AI Shorten for Inline Text Overflow ────────────────────────────────

export async function shortenSlideOverflowText(params: {
  styleId: PptStyleId;
  projectName: string;
  brandName: string;
  slideTitle: string;
  sectionHtml: string;
  targetSnippet?: string;
  issues?: { why: string; text: string }[];
  signal?: AbortSignal;
}): Promise<{ summary: string; sectionHtml: string }> {
  const checkIssues: DeckCheckIssue[] =
    params.issues && params.issues.length > 0
      ? params.issues.map((it) => ({ slide: 1, label: params.slideTitle, why: it.why, text: it.text }))
      : [
          {
            slide: 1,
            label: params.slideTitle,
            why: tr('文字超出容器或产生孤字折行，请将该段文字精简压缩 25%～35%'),
            text: params.targetSnippet || params.slideTitle,
          },
        ];

  return repairStudioSlideHtml({
    styleId: params.styleId,
    projectName: params.projectName,
    brandName: params.brandName,
    slideTitle: params.slideTitle,
    sectionHtml: params.sectionHtml,
    issues: checkIssues,
    signal: params.signal,
  });
}

// ── Standalone Per-Slide Speaker Script & Guidance Card Rewrite ────────────────

const SLIDE_CARDS_REWRITE_SCHEMA = obj(
  {
    guidance: obj({
      headline: str('一句带主语动词的直白判断（≤24 字，禁翻案腔与提示语冒号）'),
      flow: list('2～3 个按说话顺序排列的推进落点（每个 ≤12 字，禁空心公文口号）'),
      keyFacts: list('必须口播准确的数字/专有名词备忘（最多 4 条）'),
      transition: str('引出下一页的自然口语过渡（≤28 字，换新话题可直接切入）'),
    }),
    script: str('自然口语化的逐字口播稿（每段 1～2 句用 \\n 分段，/ 标停顿，**词** 标重读）'),
  },
  ['guidance', 'script'],
);

const SLIDE_CARDS_REWRITE_SYSTEM_PROMPT = `你是顶尖的 PPT 汇报演讲稿与隐身提词卡撰稿教练。
你的任务是根据【当前幻灯片最新画布空间结构与内容】与【目标时长上限】，重写或打磨这一页的「指导卡」与「逐字口播稿」：
- **按 PPT 版面拆解逻辑、严格对齐画布**：结合画布分区（左栏/右栏/分层结构/流程链路/对照表/图示位）用自然口语牵引听众视线并讲透背后机制，绝不照念卡片条目，也绝不在非产品截图页里虚构软件点击操作或写 \`（指左侧）\` 等舞台括号；所有指标、步骤数、专有名词必须与当前画布完全一致。
- **宁短勿水、控住上限**：口播稿净字数不超过目标上限（约 +10%）；信息量少的封面/目录/过渡页宁短勿水，绝不为凑字数写空洞元话语或复述上一页。
- **双侧无缝衔接**：若提供了上一页口播结尾，开篇顺着对方的话头自然切入（绝不把上一页刚讲过的定位或架构换种说法再讲一遍）；若提供了下一页标题或口播开头，结尾自然牵引到下一页，且与 \`guidance.transition\` 语义统一。
${SCRIPT_STYLE}`;

const REWRITE_ACTION_DIRECTIONS: Record<StudioScriptRewriteAction, string> = {
  align:
    '【改稿重点】画布内容刚刚发生过修改。请严格对照最新画布正文与数字重新对齐本页指导卡和口播稿，尽可能保留原稿中顺口的表达习惯，只修正不一致或过时的部分。',
  shorten:
    '【改稿重点】把口播稿净字数压缩约 25%～30%，砍掉客套与重复铺垫，保留最有冲击力的核心结论、关键数字和翻页过渡句。',
  expand:
    '【改稿重点】在不废话的前提下适当充实论据、因果解释或业务场景举例（可参考所附背景资料与知识库），使口播稿长度饱满地匹配本页时长预算。',
  punchy:
    '【改稿重点】改为高管汇报/路演风格：第一句直接抛结论或反差数字，善用短句与对比抓注意力，把最该重读的关键词用 **加粗** 标出。',
  transition:
    '【改稿重点】尽量保留原口播稿主体内容，重点打磨本页最后一句口播收尾和指导卡的「翻页过渡语」，自然流畅地引出下一页。',
  custom: '【改稿重点】严格执行下方用户的自定义改稿要求，同时确保与当前画布内容和时长预算匹配。',
};

export function scriptTailExcerpt(script: string | undefined, maxSentences = 2): string {
  const clean = normalizeScriptText(script || '').replace(/\*\*|\//g, '').replace(/\n+/g, ' ').trim();
  if (!clean) return '';
  const sentences = clean.split(/(?<=[。！？!?])/).map((s) => s.trim()).filter(Boolean);
  const picked = sentences.slice(-Math.max(1, maxSentences)).join('');
  return picked.length > 140 ? `…${picked.slice(-136)}` : picked;
}

export function scriptHeadExcerpt(script: string | undefined, maxSentences = 2): string {
  const clean = normalizeScriptText(script || '').replace(/\*\*|\//g, '').replace(/\n+/g, ' ').trim();
  if (!clean) return '';
  const sentences = clean.split(/(?<=[。！？!?])/).map((s) => s.trim()).filter(Boolean);
  const picked = sentences.slice(0, Math.max(1, maxSentences)).join('');
  return picked.length > 140 ? `${picked.slice(0, 136)}…` : picked;
}

export function studioSlideRoleLabel(
  slide: Pick<StudioSlide, 'layoutId' | 'title' | 'conclusion'>,
  posInVisible: number,
  visibleCount: number,
): string {
  const lid = (slide.layoutId || '').trim().toLowerCase();
  if (lid === 'cover' || posInVisible === 0) return '开场白（封面页）';
  if (lid === 'closing' || posInVisible === visibleCount - 1) return '结束语（收尾页）';
  if (lid === 'toc' || /^\s*(目\s*录|contents|agenda|议程|大纲|提纲)/i.test(slide.title)) return '大纲目录页';
  if (lid === 'chapter') return '章节过渡页';
  if (/案例|实践|标杆|客户故事|case\s*stud/i.test(`${slide.title} ${slide.conclusion}`)) return '案例实证页';
  return '正文内容页';
}

// Output in 3–6 slide batches so every turn finishes quickly & persists incrementally without SSE EOF/timeouts,
// while keeping the ENTIRE deck input in ONE shared context (one persistent multi-turn session on antigravity-cli,
// or byte-identical cached staticPrefix across batches on Gemini/Claude/Codex).
export const DEFAULT_DECK_SCRIPTS_MAX_SINGLE_SHOT = 6;
export const DEFAULT_DECK_SCRIPTS_WINDOW_SIZE = 5;
export const MCP_DECK_SCRIPTS_MAX_SINGLE_SHOT = 6;
export const MCP_DECK_SCRIPTS_WINDOW_SIZE = 5;
const WHOLE_DECK_SCRIPT_TIMEOUT_MS = 6 * 60_000;
const BATCH_DECK_SCRIPT_MIN_TIMEOUT_MS = 3 * 60_000;
const FULL_DECK_CANVAS_PREFIX_MAX_CHARS = 90_000;

export function chunkScriptSlideTargets(
  targetIndices: number[],
  maxSingleShot = DEFAULT_DECK_SCRIPTS_MAX_SINGLE_SHOT,
  windowSize = DEFAULT_DECK_SCRIPTS_WINDOW_SIZE,
): number[][] {
  if (targetIndices.length === 0) return [];
  if (targetIndices.length <= maxSingleShot) return [targetIndices];
  const chunks: number[][] = [];
  const step = Math.max(4, windowSize);
  for (let i = 0; i < targetIndices.length; i += step) {
    chunks.push(targetIndices.slice(i, i + step));
  }
  // Avoid leaving a tiny 1-2 slide tail chunk: merge or rebalance with the preceding chunk.
  if (chunks.length >= 2 && chunks[chunks.length - 1].length <= 3) {
    const tail = chunks.pop()!;
    const prev = chunks.pop()!;
    const merged = [...prev, ...tail];
    if (merged.length <= maxSingleShot) {
      chunks.push(merged);
    } else {
      const split = Math.ceil(merged.length / 2);
      chunks.push(merged.slice(0, split), merged.slice(split));
    }
  }
  return chunks;
}

export function buildSlideCardsRewritePromptParts(params: {
  outline: StudioOutline;
  slideIndex: number;
  totalSlides: number;
  slideTitle: string;
  sectionHtml: string;
  prevSlideTitle?: string;
  prevSlideScriptTail?: string;
  nextSlideTitle?: string;
  nextSlideScriptHead?: string;
  existingCards?: SlideCards;
  budgetSec: number;
  action: StudioScriptRewriteAction;
  customInstruction?: string;
  brief: DeckBrief;
  wikiContext?: string;
  wikiStanceBlock?: string;
  wikiRecalledBlock?: string;
  wikiConflictBlock?: string;
  tone?: string;
  speakerNotes?: string;
  scriptStyle?: import('./types').ScriptStyleSettings;
  speechRate?: number;
}): { staticPrefix: string; dynamicSuffix: string; safeSec: number; targetChars: number; fallbackTitle: string } {
  const settings = currentSettings();
  const speechRate = params.speechRate ?? paceSettings().speechRate;
  const tone = (params.tone ?? settings.tone) as Parameters<typeof speakerStylePrompt>[0];
  const speakerNotes = params.speakerNotes ?? settings.speakerNotes;
  const scriptStyle = params.scriptStyle ?? settings.scriptStyle;
  const safeSec = Math.max(10, Math.round(params.budgetSec || 60));
  const rawTarget = scriptTarget(safeSec, speechRate);
  const targetChars = params.action === 'shorten' ? Math.max(30, Math.round((rawTarget * 0.72) / 10) * 10) : rawTarget;
  const visual = extractSlideVisualOutline(params.sectionHtml);
  const fallbackTitle = (params.slideTitle || visual.title || `第 ${params.slideIndex + 1} 页`).trim();

  const totalBriefChars =
    params.brief.background.length +
    params.brief.notes.length +
    params.brief.files.reduce((sum, f) => sum + f.text.length, 0);
  const shareFullBriefInPrefix = totalBriefChars > 0 && totalBriefChars <= SHARED_BRIEF_INLINE_MAX_CHARS;
  const sharedBriefBlock = shareFullBriefInPrefix
    ? formatBriefContext(params.brief, SHARED_BRIEF_INLINE_MAX_CHARS + 2000)
    : '';
  const perSlideBriefBlock = !shareFullBriefInPrefix
    ? formatBriefContext(params.brief, 4500, `${params.slideTitle} ${visual.outline}`)
    : '';

  const outlineOverview = params.outline.slides
    .map((s, i) => `P${String(i + 1).padStart(2, '0')} ${s.chapter} · ${s.title}`)
    .join('\n');

  const stanceBlock = params.wikiStanceBlock?.trim() || '';
  const baseDynamicWiki = params.wikiStanceBlock
    ? params.wikiRecalledBlock?.trim() || ''
    : params.wikiContext?.trim() || '';
  const dynamicWikiBlock = mergeStudioWikiDynamicBlock(baseDynamicWiki, params.wikiConflictBlock);

  const coachDirective = buildPlaybookScriptCoachDirective(params.outline.playbookId, params.outline.deliveryMode);

  // Static deck-level prefix: 100% byte-identical across rewrites on the same deck!
  const staticPrefix = `## 全局方案与口径背景
- 方案：《${params.outline.projectName}》（汇报对象：${params.outline.audience || '业务与评审团队'}）
- 核心定位：${params.outline.positioning || '—'}
- 安全边界：${params.outline.boundaries.join('；') || '无'}
- 演讲语速基准：${speechRate} 字/分钟
${speakerStylePrompt(tone, speakerNotes, scriptStyle)}${coachDirective ? `\n\n${coachDirective}` : ''}${
    outlineOverview ? `\n\n## 全篇目录脉络（共 ${params.outline.slides.length} 页）\n${outlineOverview}` : ''
  }${stanceBlock ? `\n\n${stanceBlock}` : ''}${sharedBriefBlock ? `\n\n${sharedBriefBlock}` : ''}`;

  const direction =
    params.action === 'custom' && params.customInstruction?.trim()
      ? `${REWRITE_ACTION_DIRECTIONS.custom}\n用户要求：${params.customInstruction.trim()}`
      : `${REWRITE_ACTION_DIRECTIONS[params.action]}${
          params.customInstruction?.trim() ? `\n补充说明：${params.customInstruction.trim()}` : ''
        }`;

  const neighborLines: string[] = [];
  if (params.prevSlideTitle) {
    neighborLines.push(
      `上一页主题：《${params.prevSlideTitle}》${params.prevSlideScriptTail ? `\n上一页口播收尾（请顺着此话头自然切入，勿重复铺垫）：「${params.prevSlideScriptTail}」` : ''}`,
    );
  }
  if (params.nextSlideTitle) {
    neighborLines.push(
      `下一页主题：《${params.nextSlideTitle}》${params.nextSlideScriptHead ? `\n下一页口播开头（本页结尾请自然过渡到这里）：「${params.nextSlideScriptHead}」` : ''}`,
    );
  }

  const dynamicSuffix = `当前页：第 ${params.slideIndex + 1} / ${params.totalSlides} 页《${fallbackTitle}》
${neighborLines.length ? `${neighborLines.join('\n')}\n` : ''}目标讲演时长：${safeSec} 秒（约 ${targetChars} 字）
${dynamicWikiBlock ? `\n${dynamicWikiBlock}\n` : ''}${perSlideBriefBlock ? `\n${perSlideBriefBlock}\n` : ''}
${direction}

## 最新画布空间结构与正文（以此为准）
标题：${visual.title || params.slideTitle}
版面结构：${visual.layoutKind}${visual.visualAnchors.length > 0 ? `｜可指认画面锚点：${visual.visualAnchors.join('、')}` : ''}
分区内容：
${visual.outline || '（本页为封面/过渡页，请结合页标题与方案定位写精炼串场词）'}

## 原提词卡（供参考）
${params.existingCards ? JSON.stringify(params.existingCards, null, 2) : '（暂无原稿）'}`;

  return { staticPrefix, dynamicSuffix, safeSec, targetChars, fallbackTitle };
}

export async function rewriteStudioSlideCards(params: {
  outline: StudioOutline;
  slideIndex: number;
  totalSlides: number;
  slideTitle: string;
  sectionHtml: string;
  prevSlideTitle?: string;
  prevSlideScriptTail?: string;
  nextSlideTitle?: string;
  nextSlideScriptHead?: string;
  existingCards?: SlideCards;
  budgetSec: number;
  action: StudioScriptRewriteAction;
  customInstruction?: string;
  brief: DeckBrief;
  wikiContext?: string;
  wikiStanceBlock?: string;
  wikiRecalledBlock?: string;
  wikiConflictBlock?: string;
  cacheKey?: string;
  onUsage?: (usage: StudioTokenUsage) => void;
  signal?: AbortSignal;
}): Promise<SlideCards> {
  const scriptAgent = resolveStudioAgentForChannel('script');
  const model = scriptAgent.builtinModel || activeCardModel();
  const { staticPrefix, dynamicSuffix, safeSec, targetChars, fallbackTitle } = buildSlideCardsRewritePromptParts(params);

  const coachTag =
    params.outline.playbookId || params.outline.deliveryMode
      ? `:${params.outline.playbookId || 'solution-pitch'}:${params.outline.deliveryMode || 'auto'}`
      : '';
  const res = await generateStudioJson<{
    guidance: SlideCards['guidance'];
    script: string;
  }>(model, withOutputLanguage(SLIDE_CARDS_REWRITE_SYSTEM_PROMPT), { staticPrefix, dynamicSuffix }, SLIDE_CARDS_REWRITE_SCHEMA, {
    channel: 'script',
    signal: params.signal,
    cacheKey: params.cacheKey ?? `aside-cards:${params.outline.projectName}${coachTag}`,
    minChars: BATCH_GEMINI_EXPLICIT_CACHE_MIN_CHARS,
    temperature: 0.65,
    effortOverride: resolveScriptAgyEffort(scriptAgent.agyEffort),
    onUsage: params.onUsage,
  });

  const maxBold = targetChars < 100 ? 2 : 3;
  const script = cleanGeneratedScript(res.script || params.existingCards?.verbatim.script || '', maxBold);
  return {
    guidance: {
      headline: (res.guidance?.headline || params.existingCards?.guidance.headline || fallbackTitle).trim().slice(0, 40),
      flow:
        Array.isArray(res.guidance?.flow) && res.guidance.flow.length > 0
          ? res.guidance.flow.map((s) => String(s).trim()).filter(Boolean).slice(0, 4)
          : params.existingCards?.guidance.flow ?? [],
      keyFacts: Array.isArray(res.guidance?.keyFacts)
        ? res.guidance.keyFacts.map((s) => String(s).trim()).filter(Boolean).slice(0, 5)
        : params.existingCards?.guidance.keyFacts ?? [],
      transition: (res.guidance?.transition ?? params.existingCards?.guidance.transition ?? '').trim(),
    },
    verbatim: {
      script,
      forSec: safeSec,
      forChars: targetChars,
    },
  };
}

// ── Whole-Deck Cohesive Speaker Script Generator (3-Stage: Director → Writer → Polish) ──

export type DirectorTechniqueQuota = 'none' | 'objection' | 'edge_case' | 'analogy' | 'pain_contrast';

export interface DirectorActPlan {
  name: string;
  slideNumbers: number[];
  goal: string;
}

export interface DirectorSlidePlan {
  slideNumber: number;
  visualFocus: string;
  exclusiveFacts: string[];
  doNotRepeat: string;
  technique: DirectorTechniqueQuota;
}

export interface DeckScriptDirectorPlan {
  narrativeArc: string;
  acts: DirectorActPlan[];
  slides: DirectorSlidePlan[];
}

const DIRECTOR_TECHNIQUE_LABELS: Record<DirectorTechniqueQuota, string> = {
  none: '纯 PPT 画面拆解 + 机制讲透（不硬套设问、比喻或兜底套路）',
  objection: '点缀 1 处「预判客户顾虑」并反手用具体机制打消',
  edge_case: '点缀 1 处「异常/边界场景补刀」（如越权/容错/例外情况如何兜底）',
  analogy: '点缀 1 处「身边角色/日常类比」把晦涩架构或技术概念讲成大白话',
  pain_contrast: '点缀 1 处「旧做法痛点 vs 新方案省掉哪步」的反差对比',
};

export const DECK_SCRIPT_DIRECTOR_SCHEMA = obj(
  {
    narrativeArc: str(
      '整场 PPT 宣讲的叙事主线（一句话概括：开场如何一句定调 → 中段按什么逻辑/问题链层层推进 → 结尾如何收束，≤90 字）',
    ),
    acts: {
      type: 'ARRAY',
      description: '将全篇 PPT 页面归组为 3～7 个逻辑章节（Act），明确每一段要让听众看懂或信服什么',
      items: obj(
        {
          name: str('章节名称（如：第一段 · 破题定位与全景）'),
          slideNumbers: { type: 'ARRAY', items: num('1-based 页码'), description: '本段包含的页码列表' },
          goal: str('本段讲演目标：讲完这几页要让听众记住什么核心判断（≤40 字）'),
        },
        ['name', 'slideNumbers', 'goal'],
      ),
    },
    slides: {
      type: 'ARRAY',
      description: '逐页 PPT 叙述路径与事实弹药分配计划（严格防跨页复述、严控技巧配额）',
      items: obj(
        {
          slideNumber: num('该页 1-based 页码'),
          visualFocus: str('本页按 PPT 版面的讲解推进顺序（如：先破左栏痛点再对照右栏方案 / 架构图从底向上拆三层，≤35 字）'),
          exclusiveFacts: list(
            '分配给本页独享的 1～3 条具体事实/机制细节/边界规则/数据（必须来自画布或背景资料，绝不编造，避免与他页重复）',
          ),
          doNotRepeat: str('本页严禁重复或提前剧透的内容（≤30 字；无则返回空字符串）'),
          technique: {
            type: 'STRING',
            enum: ['none', 'objection', 'edge_case', 'analogy', 'pain_contrast'],
            description: '本页技巧配额：至少一半页面（含封面/目录/过渡页）必须为 none，只在全篇最契合的少数页分配技巧',
          },
        },
        ['slideNumber', 'visualFocus', 'exclusiveFacts', 'doNotRepeat', 'technique'],
      ),
    },
  },
  ['narrativeArc', 'acts', 'slides'],
);

const DECK_SCRIPT_DIRECTOR_SYSTEM_PROMPT = `你是顶尖的企业 PPT 汇报总编导。
现在整套 PPT 幻灯片已经定稿，你将一次性通读全篇画布空间结构与背景资料。本阶段**不要写逐字口播稿**，只做最关键的「全篇 PPT 叙事编排与事实弹药分配」，让后续撰稿人写出的口播稿像资深方案负责人站在大屏前冷静拆解 PPT，彻底杜绝车轱辘复述、空洞元话语、卖课喊麦腔，以及把 PPT 当成实时点击软件来演的违和感。

## 总编导铁律
1. **严格划分领地，消灭跨页复述**：
   - 封面页只负责“一句大白话定调核心价值 + 一句话引出主线”，\`doNotRepeat\` 明确禁止提前展开后面架构层细节；
   - 目录页只负责“用一条清晰的问题递进链或业务动线串起接下来的章节”，\`doNotRepeat\` 明确禁止复述封面已讲过的痛点或定位；
   - 每一页的 \`exclusiveFacts\` 必须从画布正文、背景资料或知识库里挖出**具体、可落地的事实“肉”**（核心机制、真实数值、架构分工、边界兜底、具体业务场景），让相邻页各讲各的，绝不来回倒腾同一句话。
2. **严控技巧配额（克制才显高级）**：
   - 全篇至多 2～3 页分配 \`objection\`（预判客户顾虑），至多 2 页分配 \`edge_case\`（异常/边界补刀），至多 2 页分配 \`analogy\`（打比方），至多 2 页分配 \`pain_contrast\`（旧做法痛点对比）；
   - **至少一半页面（以及全部封面、目录、过渡页）的 \`technique\` 必须设为 \`none\`**，专心按 PPT 版面把逻辑讲透。
3. **匹配 PPT 版面的叙述路径（而非软件实操）**：
   - 根据每页画布的版式结构，在 \`visualFocus\` 里规划符合 PPT 宣讲习惯的拆解顺序：架构图按分层从底向上或由外到内拆、左右双栏先破旧做法再亮新方案、流程链路顺着步骤讲因果衔接、表格/数据页先给反差再落场景；**仅当该页明确带有真实产品截图或演示视频时，才规划界面交互带看**。
4. **严禁编造**：\`exclusiveFacts\` 只能提取已有画布、大纲、背景资料与知识库中的真实信息。`;

export const DECK_SCRIPT_POLISH_SCHEMA = obj(
  {
    edits: {
      type: 'ARRAY',
      description: '仅返回确实存在问题、需要精修的页面（如果某页已经干净克制、衔接自然，不要放进数组）',
      items: obj(
        {
          slideNumber: num('需要精修的 1-based 页码'),
          reason: str('简述本次删改解决了什么问题（≤24 字，如：删翻案腔与提示壳）'),
          script: str('精修后的完整本页 PPT 口播逐字稿（保留自然气口换行 \\n、1～3 处 **重读**，无脚本括号，句末标点前后绝不加 /）'),
          headline: str('仅当该页指导卡标题需同步修顺去 AI 腔时填写，不改则填空字符串 ""'),
          transition: str('仅当该页指导卡过渡语需同步修顺去 AI 腔时填写，不改则填空字符串 ""'),
        },
        ['slideNumber', 'reason', 'script', 'headline', 'transition'],
      ),
    },
  },
  ['edits'],
);

const DECK_SCRIPT_POLISH_SYSTEM_PROMPT = `你是资深的 PPT 讲稿总编辑，负责在全篇口播稿定稿前做最后一道「去 AI 腔、改顺口、去重、顺气口」审校。
你会通读待审校的 PPT 逐字稿，**只对你发现真正有毛病的页面输出精修稿**（已经很好的页面不要动；改动遵循「最小改动 + 信息守恒」，绝不顺手乱改无问题的句子）：

## 六项必查清单
1. **改顺上嘴节奏（最优先）**：拆掉无口头路标的分号（\`；\`）硬拼长句和超过 30 字一口气念不完的憋气分句；去掉正文里多余的『』书名号括号；把「× / ÷」等符号改成口语读法（如「23 乘 9」）；英文代码/字段名后自然补中文类别缓冲（如「emp_id 这类表信息」）；单页连报 5 个以上时间节点时按「触发 → 峰值 → 恢复」分组提炼关键转折，不念流水账。
2. **清除页间「幽灵承接」断层、高频“前面讲过”套话与跨页复述**：演讲者只念 \`script\` 不念 \`guidance.transition\`；若某页开头以「答案是… / 完全不需要… / 没错…」直接作答但上一页 \`script\` 末尾并没有发问，必须在本页开头自然补出问题再作答（如「说到落地，很多团队担心要不要把老系统推倒重来，其实完全不需要。」）或改为独立陈述起手。同时删掉「这一点前面已经交代过」「这里就不展开说了」等元复述套话，消除相邻页与隔 2～5 页的失忆式重复科普。
3. **砍掉卖课喊麦腔、江湖短促腔与谦敬误用**：删掉「不拽黑话」「三个死穴」「把天聊死」「揭开底牌」「话不多说」等空洞元话语，柔和掉过冲的「表就在那儿 / 把活干起来」，尾页「感谢聆听」改为「今天就聊到这，谢谢大家，欢迎提问交流」。
4. **清除伪软件实操腔、舞台括号、页尾报幕与大纲标签外泄**：非产品截图页不写「点一下按钮 / 弹出抽屉」与 \`（指左侧）\` 等舞台括号；删掉多余的「我们看下一页 / 接下来我们看…」页尾报幕；案例页不把「原状 / 业务变化 / 第一条」等大纲标签当台词念。
5. **清除 AI 书面腔（最小改动 + 信息守恒）**：修掉翻案腔（「不是 A，而是 B」）、口播提示壳与冒号（「换句话说，」「简单来说，」「值得注意的是，」「核心在于：」「说白了，」）、机械过渡套话（「这也解释了为什么」「顺着这个逻辑」）、书面翻译腔（过长前置定语、「对于……来说」、段首「然而/因此/此外」）、单句 3 个以上顿号、过多破折号（\`——\`）、空心公文句、拟人空喻、同义词轮换与三句同骨架排比。指导卡 \`headline\` / \`transition\` 如命中一并修顺（不改填空字符串 \`""\`）。
6. **严守事实与干净排版**：绝不改动真实数字、专有名词与限定词；每页 \`**加粗**\` 控制在 1～3 处；清除紧贴标点或换行处的冗余 \`/\`。`;

export const DECK_SCRIPTS_SCHEMA = obj(
  {
    narrativeArc: str(
      '整场演讲的叙事主线（一句话概括：开场如何一句定调 → 中段如何层层推进 → 结尾如何收束落地，不超过 90 字）',
    ),
    slidePlan: list(
      '仅首轮输出全篇每页一行极简编导分工（续写轮返回空数组即可），格式如「P01[none] 一句定调不剧透架构」「P03[objection] 架构图从底向上拆，补越权顾虑」；严格防跨页复述，且至少一半页面（含封面/目录/过渡）标注 [none]',
    ),
    slides: {
      type: 'ARRAY',
      description: '按给定页码顺序逐页生成的隐身提词卡与连贯口播逐字稿',
      items: obj(
        {
          slideNumber: num('该页在整套幻灯片中的 1-based 页码'),
          guidance: obj({
            headline: str('一句带主语动词的直白判断（≤24 字，禁翻案腔与提示语冒号）'),
            flow: list('2～3 个按说话顺序排列的推进落点（每个 ≤12 字，禁空心公文口号）'),
            keyFacts: list('必须口播准确的关键数字或专有名词备忘（最多 4 条，每条 ≤16 字；无则返回空数组）'),
            transition: str('供提词卡扫读的过门提示（≤28 字，换新话题可直接切入；正文不必每页末尾硬念这句）；尾页写自然致谢语（禁「感谢聆听」）'),
          }),
          script: str(
            '本页真人口语化 PPT 逐字稿：冷静专业、顺着版面结构讲透逻辑、绝不写元话语/卖课腔/舞台括号/大纲标签词，也不在非截图页伪装点击软件；按说话气口用 \\n 分成自然段落，仅在最关键 1～3 处用 **加粗**，仅在超过 22 字的无标点长分句中间按需放 0～2 处 /（短句不加 /，句末标点前后及段尾绝不加 /）。全篇至少一半内容页在结论处干脆收住，不每页末尾报幕预告下一页',
          ),
        },
        ['slideNumber', 'guidance', 'script'],
      ),
    },
  },
  ['narrativeArc', 'slidePlan', 'slides'],
);

const DECK_SCRIPTS_SYSTEM_PROMPT = `你是一位顶尖的企业 PPT 汇报总撰稿人与现场演讲教练。
现在整套 PPT 幻灯片已经定稿，你已一次性完整读到全篇所有页面的最终画布空间结构与正文。你的核心任务是通盘统筹全篇逻辑与起伏节奏，为演讲者一气呵成写出**上嘴好念顺畅、职场专业克制、主语完整、上下自然连贯**的全篇「隐身提词卡（guidance）」与「逐字口播稿（script）」。

## 全篇统筹三条铁律
1. **分工清晰、消灭隔页重讲，但也绝不复读“前面讲过”元套话**：
   - 整场汇报是一篇完整口头演讲，每页专注讲透本页新增的核心事实与因果，前面讲过的机制不重新科普一遍，也**绝不反复说「前面讲过……」「这一点前面已经交代过」「既然前面定下了……这里就不展开说了」**这类生硬自我提醒。
   - 若每页附带了编导分镜（\`叙述路径\` / \`本页专属弹药\` / \`严禁重复\` / \`技巧配额\`），严格落实。
2. **用嘴的语法写顺口句，不用书面分号硬拼，也不念时间流水账**：
   - 句子饱满自然、保留职场语境缓冲与完整主语，不用「把活干起来」「表就在那儿」这类偏冲江湖腔，也不用「『对象』『动作』」书名号括号；英文代码/字段后自然补中文类别缓冲（如「emp_id 这类表信息」），「× / ÷」按口语写成「乘 / 除以」。
   - 单页有明确 01/02/03 分点时允许用清晰的「第一，……第二，……第三，……」帮听众耳朵定位（只避免连续 3 页以上机械套用同一报数结构）；遇到 5 个以上时间节点或密集指标页，按 2～3 组关键转折归纳讲，绝不逐条念流水账。
3. **贴合版面、严守页间自洽、干净收口、忠于事实**：
   - 顺着 PPT 真实版面结构自然带看（案例页讲真实业务故事动线，不把「原状 / 动作 / 变化」大纲标签当台词念；非真实产品截图页不虚构点击操作，不写 \`（指左侧）\` 等舞台括号）。
   - **页间衔接只认上一页 \`script\` 实际结尾**：绝不能让下一页 \`script\` 开头去回答只在上一页 \`guidance.transition\` 里写过、但 \`script\` 没说出口的问题（避免出现上页句号结束、下页突兀冒出「答案是……」的断层）。
   - 至少一半以上内容页在结论落地处干脆收住，不每页末尾写「我们看下一页 / 接下来我们看…」式报幕预告；尾页自然致谢，绝不说「感谢聆听」；每页字数贴合预算（轻页干净从容不注水），数字与专有名词 100% 忠于画布与资料，绝不编造。

${SCRIPT_STYLE}`;

export interface DeckScriptsPromptBatchInput {
  outline: StudioOutline;
  slides: StudioSlide[];
  targetIndices: number[];
  brief: DeckBrief;
  existingScriptsByIndex?: Map<number, string>;
  narrativeArc?: string;
  inlineSlidePlan?: string[];
  directorPlan?: DeckScriptDirectorPlan;
  prevWindowAnchors?: Array<{ slideNumber: number; title: string; script: string }>;
  customInstruction?: string;
  wikiStanceBlock?: string;
  wikiRecalledBlock?: string;
  wikiConflictBlock?: string;
  tone?: string;
  speakerNotes?: string;
  scriptStyle?: import('./types').ScriptStyleSettings;
  speechRate?: number;
}

function formatSlideDirectorHints(slideNumber: number, directorPlan?: DeckScriptDirectorPlan): string[] {
  if (!directorPlan) return [];
  const hints: string[] = [];
  const act = directorPlan.acts?.find((a) => Array.isArray(a.slideNumbers) && a.slideNumbers.includes(slideNumber));
  if (act) {
    const isActStart = act.slideNumbers[0] === slideNumber;
    if (isActStart) {
      hints.push(`- 【所属环节】${act.name}（目标：${act.goal}）`);
    }
  }
  const sp = directorPlan.slides?.find((s) => s.slideNumber === slideNumber);
  if (sp) {
    if (sp.visualFocus?.trim()) hints.push(`- 【PPT 叙述路径】${sp.visualFocus.trim()}`);
    if (Array.isArray(sp.exclusiveFacts) && sp.exclusiveFacts.length > 0) {
      hints.push(`- 【本页专属事实弹药】${sp.exclusiveFacts.map((f) => f.trim()).filter(Boolean).join('；')}`);
    }
    if (sp.doNotRepeat?.trim()) hints.push(`- 【严禁重复/剧透】${sp.doNotRepeat.trim()}`);
    const tech = sp.technique && DIRECTOR_TECHNIQUE_LABELS[sp.technique] ? sp.technique : 'none';
    hints.push(`- 【技巧配额】${DIRECTOR_TECHNIQUE_LABELS[tech]}`);
  }
  return hints;
}

export function buildDeckScriptsPromptParts(params: DeckScriptsPromptBatchInput): {
  staticPrefix: string;
  dynamicSuffix: string;
} {
  const settings = currentSettings();
  const speechRate = params.speechRate ?? paceSettings().speechRate;
  const tone = (params.tone ?? settings.tone) as Parameters<typeof speakerStylePrompt>[0];
  const speakerNotes = params.speakerNotes ?? settings.speakerNotes;
  const scriptStyle = params.scriptStyle ?? settings.scriptStyle;

  const visibleIndices = params.slides
    .map((s, idx) => (s.skip ? -1 : idx))
    .filter((idx) => idx >= 0);
  const visiblePosByIndex = new Map<number, number>();
  visibleIndices.forEach((slideIdx, pos) => visiblePosByIndex.set(slideIdx, pos));

  const totalTalkSec = params.slides.reduce((sum, s) => sum + (s.skip ? 0 : Math.max(10, s.budgetSec || 60)), 0);
  const visualByIndex = new Map<number, ReturnType<typeof extractSlideVisualOutline>>();
  const outlineOverview = visibleIndices
    .map((idx) => {
      const s = params.slides[idx];
      const pos = visiblePosByIndex.get(idx) ?? 0;
      const role = studioSlideRoleLabel(s, pos, visibleIndices.length);
      return `P${String(idx + 1).padStart(2, '0')} [${role}] ${s.chapter ? `${s.chapter} · ` : ''}${s.title}（${Math.max(10, s.budgetSec || 60)}秒）`;
    })
    .join('\n');

  // Include ALL visible slides' spatial visual outline inside the shared staticPrefix so the model
  // sees layout columns, flow chains, tables, and media slots end-to-end AND hits KV cache across batches.
  const perSlideTextCap = Math.max(
    500,
    Math.floor(FULL_DECK_CANVAS_PREFIX_MAX_CHARS / Math.max(1, visibleIndices.length)),
  );
  const fullDeckCanvasBlock = visibleIndices
    .map((idx) => {
      const s = params.slides[idx];
      const outlineSpec = params.outline.slides.find((o) => o.id === s.id) ?? params.outline.slides[idx];
      const visual = extractSlideVisualOutline(s.sectionHtml);
      visualByIndex.set(idx, visual);
      const pos = visiblePosByIndex.get(idx) ?? 0;
      const role = studioSlideRoleLabel(s, pos, visibleIndices.length);
      const rawBody = visual.outline.trim();
      const bodyText = rawBody
        ? rawBody.length > perSlideTextCap
          ? `${rawBody.slice(0, perSlideTextCap)}…`
          : rawBody
        : '（封面/章节过渡页，无长正文，请结合标题与前后页脉络写精炼串场词）';
      return [
        `### P${String(idx + 1).padStart(2, '0')}（slideNumber: ${idx + 1}）· ${role}`,
        `- 章节：${s.chapter || '—'}｜标题：${s.title || visual.title || `第 ${idx + 1} 页`}`,
        `- 画面版式：${visual.layoutKind}${visual.visualAnchors.length > 0 ? `｜画面视觉锚点：${visual.visualAnchors.join('、')}` : ''}`,
        ...(s.conclusion ? [`- 本页核心结论：${s.conclusion}`] : []),
        ...(outlineSpec?.speakerIntent?.trim() ? [`- 大纲补充口播口径：${outlineSpec.speakerIntent.trim()}`] : []),
        `- 最终画布分区与正文（以此为准）：\n${bodyText}`,
      ].join('\n');
    })
    .join('\n\n');

  const totalBriefChars =
    params.brief.background.length +
    params.brief.notes.length +
    params.brief.files.reduce((sum, f) => sum + f.text.length, 0);
  const shareFullBriefInPrefix = totalBriefChars > 0 && totalBriefChars <= SHARED_BRIEF_INLINE_MAX_CHARS;
  const sharedBriefBlock = shareFullBriefInPrefix
    ? formatBriefContext(params.brief, SHARED_BRIEF_INLINE_MAX_CHARS + 2000)
    : params.brief.background.trim() || params.brief.notes.trim()
      ? formatBriefContext({ background: params.brief.background, notes: params.brief.notes, files: [] }, 12_000)
      : '';

  const batchQuery = params.targetIndices
    .map((idx) => `${params.slides[idx]?.title || ''} ${params.slides[idx]?.conclusion || ''}`)
    .join(' ');
  const perBatchBriefBlock =
    !shareFullBriefInPrefix && params.brief.files.length > 0
      ? formatBriefContext({ background: '', notes: '', files: params.brief.files }, 6000, batchQuery)
      : '';

  const stanceBlock = params.wikiStanceBlock?.trim() || '';
  const recalledBlock = mergeStudioWikiDynamicBlock(params.wikiRecalledBlock, params.wikiConflictBlock);
  const coachDirective = buildPlaybookScriptCoachDirective(params.outline.playbookId, params.outline.deliveryMode);

  // Static deck-level prefix: 100% byte-identical across single-shot / continuation / fallback calls!
  const staticPrefix = `## 全局方案与汇报设定
- 方案名称：《${params.outline.projectName}》
- 品牌署名：${params.outline.brandName || '—'}
- 目标听众：${params.outline.audience || '业务与评审团队'}
- 一句话定位：${params.outline.positioning || '—'}
- 核心底座：${params.outline.coreBase || '—'}
- 安全与责任边界：${params.outline.boundaries.join('；') || '无'}
- 整场规划时长：约 ${Math.round(totalTalkSec / 60)} 分钟（${totalTalkSec} 秒），语速基准 ${speechRate} 字/分钟${
    coachDirective ? `\n\n${coachDirective}` : ''
  }

## 全篇最终目录与角色脉络（共 ${visibleIndices.length} 页可见页）
${outlineOverview}

## 全篇最终画布全文（共 ${visibleIndices.length} 页，按页码顺序完整提供，请通盘统筹全局）
${fullDeckCanvasBlock}

${speakerStylePrompt(tone, speakerNotes, scriptStyle)}${stanceBlock ? `\n\n${stanceBlock}` : ''}${sharedBriefBlock ? `\n\n${sharedBriefBlock}` : ''}`;

  const targetSet = new Set(params.targetIndices);
  const prevWindowSlideSet = new Set((params.prevWindowAnchors ?? []).map((a) => a.slideNumber - 1));
  const dynamicBlocks: string[] = [];

  if (recalledBlock) dynamicBlocks.push(recalledBlock);
  if (perBatchBriefBlock) dynamicBlocks.push(perBatchBriefBlock);

  if (params.narrativeArc?.trim()) {
    dynamicBlocks.push(`## 已确立的全篇叙事主线（请严格延续此脉络）\n${params.narrativeArc.trim()}`);
  }
  if (params.inlineSlidePlan && params.inlineSlidePlan.length > 0) {
    dynamicBlocks.push(`## 已确立的全篇逐页编导分工（请严格遵守领地分工与技巧配额）\n${params.inlineSlidePlan.join('\n')}`);
  }

  if (params.prevWindowAnchors && params.prevWindowAnchors.length > 0) {
    const anchorText = params.prevWindowAnchors
      .map((a) => `- P${String(a.slideNumber).padStart(2, '0')}《${a.title}》完整口播：\n${a.script}`)
      .join('\n\n');
    dynamicBlocks.push(
      `## 紧接本批之前的已定稿口播原文（请紧扣最后一句自然往下接，绝不重复已讲过的背景和开场）\n${anchorText}`,
    );
  }

  if (params.customInstruction?.trim()) {
    dynamicBlocks.push(`## 演讲者本次额外要求（优先满足）\n${params.customInstruction.trim()}`);
  }

  const pageBlocks = params.targetIndices.map((idx) => {
    const slide = params.slides[idx];
    const visual = visualByIndex.get(idx) ?? extractSlideVisualOutline(slide.sectionHtml);
    const pos = visiblePosByIndex.get(idx) ?? 0;
    const role = studioSlideRoleLabel(slide, pos, visibleIndices.length);
    const budgetSec = Math.max(10, Math.round(slide.budgetSec || 60));
    const targetChars = scriptTarget(budgetSec, speechRate);

    const prevVisibleIdx = pos > 0 ? visibleIndices[pos - 1] : -1;
    const nextVisibleIdx = pos >= 0 && pos < visibleIndices.length - 1 ? visibleIndices[pos + 1] : -1;

    const anchorHints: string[] = [...formatSlideDirectorHints(idx + 1, params.directorPlan)];
    if (prevVisibleIdx >= 0 && !targetSet.has(prevVisibleIdx) && !prevWindowSlideSet.has(prevVisibleIdx)) {
      const prevScript = params.existingScriptsByIndex?.get(prevVisibleIdx);
      const tail = scriptTailExcerpt(prevScript, 2);
      if (tail) {
        anchorHints.push(
          `- 【上一页已定稿衔接点】P${String(prevVisibleIdx + 1).padStart(2, '0')}《${params.slides[prevVisibleIdx]?.title || ''}》结尾说：「${tail}」→ 本页请顺此自然切入`,
        );
      }
    }
    if (nextVisibleIdx >= 0 && !targetSet.has(nextVisibleIdx)) {
      const nextScript = params.existingScriptsByIndex?.get(nextVisibleIdx);
      const head = scriptHeadExcerpt(nextScript, 2);
      if (head) {
        anchorHints.push(
          `- 【下一页已定稿衔接点】P${String(nextVisibleIdx + 1).padStart(2, '0')}《${params.slides[nextVisibleIdx]?.title || ''}》开头说：「${head}」→ 本页收尾请自然引向此处`,
        );
      }
    }

    const lines = [
      `- **P${String(idx + 1).padStart(2, '0')}（slideNumber: ${idx + 1}）** · ${role}｜${slide.title || visual.title || `第 ${idx + 1} 页`}｜目标时长 ${budgetSec} 秒（字数上限约 ${targetChars} 字，轻页宁短勿水）`,
      ...anchorHints.map((h) => `  ${h}`),
    ];
    return lines.join('\n');
  });

  const pageLabels = params.targetIndices.map((idx) => `P${String(idx + 1).padStart(2, '0')}`).join('、');
  const isPartialBatch = params.targetIndices.length < visibleIndices.length;
  const batchScopeHint = isPartialBatch
    ? `\n（全篇共 ${visibleIndices.length} 页的完整画布已全部提供在当前上下文中；为保证输出稳定与实时落盘，本次分批输出其中 ${params.targetIndices.length} 页，后续批次将在同一上下文中接着续写，请统筹全篇主线，本批末页正常收口即可，不必强行加报幕预告句。）`
    : '';
  dynamicBlocks.push(
    `## 本次需按顺序生成口播稿的页面（共 ${params.targetIndices.length} 页：${pageLabels}）\n请对照上方「全篇最终画布全文」，严格按以下页码顺序与字数预算在 \`slides\` 数组中逐页完整输出，不要漏页、不要合并页：${batchScopeHint}\n\n${pageBlocks.join('\n')}`,
  );

  return { staticPrefix, dynamicSuffix: dynamicBlocks.join('\n\n') };
}

/**
 * Builds a lightweight Turn 2+ follow-up prompt inside an already-open multi-turn JSON session
 * (where Turn 1 has already loaded the complete deck canvas, outline, speaker style, and brief).
 * Avoids re-sending the full deck while keeping strict slide-to-slide continuity in the same context.
 */
export function buildDeckScriptsSessionFollowUpPrompt(params: {
  slides: StudioSlide[];
  targetIndices: number[];
  brief: DeckBrief;
  existingScriptsByIndex?: Map<number, string>;
  narrativeArc?: string;
  directorPlan?: DeckScriptDirectorPlan;
  customInstruction?: string;
  speechRate?: number;
}): string {
  const speechRate = params.speechRate ?? paceSettings().speechRate;
  const visibleIndices = params.slides
    .map((s, idx) => (s.skip ? -1 : idx))
    .filter((idx) => idx >= 0);
  const visiblePosByIndex = new Map<number, number>();
  visibleIndices.forEach((slideIdx, pos) => visiblePosByIndex.set(slideIdx, pos));

  const targetSet = new Set(params.targetIndices);
  const blocks: string[] = [];

  if (params.narrativeArc?.trim()) {
    blocks.push(`请继续在当前全篇上下文中无缝往下写，严格延续既定主线：「${params.narrativeArc.trim()}」`);
  } else {
    blocks.push('请继续在当前全篇上下文中无缝往下写，保持与上一轮一致的叙事主线与自然口播语气。');
  }

  // Brief tail reminder of the immediately preceding visible slide (already in session history,
  // reminded here in 1–2 sentences so the opening transition locks tightly).
  const firstPos = visiblePosByIndex.get(params.targetIndices[0]) ?? -1;
  if (firstPos > 0) {
    const prevIdx = visibleIndices[firstPos - 1];
    const prevScript = params.existingScriptsByIndex?.get(prevIdx);
    const tail = scriptTailExcerpt(prevScript, 2);
    if (tail) {
      blocks.push(
        `紧接上一页 P${String(prevIdx + 1).padStart(2, '0')}《${params.slides[prevIdx]?.title || ''}》刚落下的收尾：「${tail}」→ 本批第一页请只顺此实际口播结尾自然切入（切勿回答上一页只在 guidance.transition 里写过、但 script 并未说出的问题），也不重复已讲过的背景与开场。`,
      );
    }
  }

  const totalBriefChars =
    params.brief.background.length +
    params.brief.notes.length +
    params.brief.files.reduce((sum, f) => sum + f.text.length, 0);
  const shareFullBriefInPrefix = totalBriefChars > 0 && totalBriefChars <= SHARED_BRIEF_INLINE_MAX_CHARS;
  if (!shareFullBriefInPrefix && params.brief.files.length > 0) {
    const batchQuery = params.targetIndices
      .map((idx) => `${params.slides[idx]?.title || ''} ${params.slides[idx]?.conclusion || ''}`)
      .join(' ');
    const perBatchBriefBlock = formatBriefContext({ background: '', notes: '', files: params.brief.files }, 6000, batchQuery);
    if (perBatchBriefBlock) blocks.push(perBatchBriefBlock);
  }

  if (params.customInstruction?.trim()) {
    blocks.push(`演讲者额外要求（持续遵守）：${params.customInstruction.trim()}`);
  }

  const pageLines = params.targetIndices.map((idx) => {
    const slide = params.slides[idx];
    const pos = visiblePosByIndex.get(idx) ?? 0;
    const role = studioSlideRoleLabel(slide, pos, visibleIndices.length);
    const budgetSec = Math.max(10, Math.round(slide.budgetSec || 60));
    const targetChars = scriptTarget(budgetSec, speechRate);

    const anchorHints: string[] = [...formatSlideDirectorHints(idx + 1, params.directorPlan)];
    const nextVisibleIdx = pos >= 0 && pos < visibleIndices.length - 1 ? visibleIndices[pos + 1] : -1;
    if (nextVisibleIdx >= 0 && !targetSet.has(nextVisibleIdx)) {
      const nextScript = params.existingScriptsByIndex?.get(nextVisibleIdx);
      const head = scriptHeadExcerpt(nextScript, 2);
      if (head) {
        anchorHints.push(
          `  - 【下一页已定稿衔接点】P${String(nextVisibleIdx + 1).padStart(2, '0')}《${params.slides[nextVisibleIdx]?.title || ''}》开头说：「${head}」→ 本页收尾请自然引向此处`,
        );
      }
    }

    return [
      `- **P${String(idx + 1).padStart(2, '0')}（slideNumber: ${idx + 1}）** · ${role}｜${slide.title || `第 ${idx + 1} 页`}｜目标时长 ${budgetSec} 秒（字数上限约 ${targetChars} 字，轻页宁短勿水）`,
      ...anchorHints.map((h) => (h.startsWith('  ') ? h : `  ${h}`)),
    ].join('\n');
  });

  const pageLabels = params.targetIndices.map((idx) => `P${String(idx + 1).padStart(2, '0')}`).join('、');
  blocks.push(
    `## 本轮需继续输出的页面（共 ${params.targetIndices.length} 页：${pageLabels}）\n请直接对照本会话第 1 轮已提供的全篇最终画布全文，严格按以下页码顺序在 \`slides\` 数组中输出这 ${params.targetIndices.length} 页（\`narrativeArc\` 沿用既定主线；不要重复输出前几轮已写过的页，不要漏页）：\n\n${pageLines.join('\n')}`,
  );

  return blocks.join('\n\n');
}

export interface DeckScriptEntry {
  slideNumber?: number;
  guidance?: SlideCards['guidance'];
  script?: string;
}

export type DeckScriptsJsonSession = Pick<AgyJsonSession, 'alive' | 'sendTurn' | 'close'>;

export type DeckScriptsJsonSessionRunner = <T>(
  schema: Record<string, unknown>,
  options: AgyJsonSessionOptions | undefined,
  run: (session: DeckScriptsJsonSession) => Promise<T>,
) => Promise<T>;

function isRecoverableBatchError(err: unknown): boolean {
  if (isLikelyTruncatedJsonError(err)) return true;
  const msg = err instanceof Error ? err.message : String(err);
  if (/未授权|登录失效|unauthorized|not logged in|authentication required/i.test(msg)) return false;
  return (
    CLI_RETRYABLE_RE.test(msg) ||
    /意外退出|会话已关闭|unexpected EOF|stream reading error|空的结构化结果/i.test(msg)
  );
}

function isTimeoutError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /超时|timed out|ETIMEDOUT/i.test(msg);
}

function computeDeckScriptBatchTimeoutMs(chunkLen: number): number {
  return Math.min(WHOLE_DECK_SCRIPT_TIMEOUT_MS, Math.max(BATCH_DECK_SCRIPT_MIN_TIMEOUT_MS, chunkLen * 35_000));
}

export async function planStudioDeckScriptDirector(params: {
  outline: StudioOutline;
  slides: StudioSlide[];
  targetIndices: number[];
  brief: DeckBrief;
  customInstruction?: string;
  wikiStanceBlock?: string;
  wikiRecalledBlock?: string;
  wikiConflictBlock?: string;
  cacheKey?: string;
  onUsage?: (usage: StudioTokenUsage) => void;
  signal?: AbortSignal;
}): Promise<DeckScriptDirectorPlan | null> {
  if (params.targetIndices.length === 0) return null;
  const scriptAgent = resolveStudioAgentForChannel('script');
  const model = scriptAgent.builtinModel || activeCardModel();
  const { staticPrefix } = buildDeckScriptsPromptParts({
    outline: params.outline,
    slides: params.slides,
    targetIndices: params.targetIndices,
    brief: params.brief,
    customInstruction: params.customInstruction,
    wikiStanceBlock: params.wikiStanceBlock,
    wikiRecalledBlock: params.wikiRecalledBlock,
    wikiConflictBlock: params.wikiConflictBlock,
  });
  const pageLabels = params.targetIndices.map((idx) => `P${String(idx + 1).padStart(2, '0')}`).join('、');
  const dynamicSuffix = [
    mergeStudioWikiDynamicBlock(params.wikiRecalledBlock, params.wikiConflictBlock),
    params.customInstruction?.trim() ? `## 演讲者本次额外要求\n${params.customInstruction.trim()}` : '',
    `## 本轮编导规划任务（待规划页面：${pageLabels}，共 ${params.targetIndices.length} 页）
请对照上方「全篇最终画布全文」与全部背景资料，输出整场分镜计划（\`narrativeArc\`、\`acts\`、逐页 \`slides\`）：
- 严格区分封面、目录、过渡页与正文机制页的领地，消灭跨页复述；
- 为每一页分配具体可落地的 \`visualFocus\` 与 \`exclusiveFacts\`；
- 严格控制 \`technique\` 技巧配额：至少一半页面（含全部封面/目录/过渡页）为 \`none\`。`,
  ]
    .filter(Boolean)
    .join('\n\n');

  const res = await generateStudioJson<Partial<DeckScriptDirectorPlan>>(
    model,
    withOutputLanguage(DECK_SCRIPT_DIRECTOR_SYSTEM_PROMPT),
    { staticPrefix, dynamicSuffix },
    DECK_SCRIPT_DIRECTOR_SCHEMA,
    {
      channel: 'script',
      signal: params.signal,
      cacheKey: params.cacheKey ? `${params.cacheKey}:director` : `aside-deck-director:${params.outline.projectName}`,
      minChars: BATCH_GEMINI_EXPLICIT_CACHE_MIN_CHARS,
      temperature: 0.45,
      timeoutMs: 120_000,
      effortOverride: resolveScriptAgyEffort(scriptAgent.agyEffort),
      onUsage: params.onUsage,
    },
  );
  if (!res || typeof res !== 'object') return null;
  const slidesPlan: DirectorSlidePlan[] = Array.isArray(res.slides)
    ? res.slides
        .filter((s): s is DirectorSlidePlan => Boolean(s && typeof s.slideNumber === 'number'))
        .map((s) => ({
          slideNumber: Math.round(s.slideNumber),
          visualFocus: String(s.visualFocus || '').trim(),
          exclusiveFacts: Array.isArray(s.exclusiveFacts)
            ? s.exclusiveFacts.map((f) => String(f).trim()).filter(Boolean).slice(0, 4)
            : [],
          doNotRepeat: String(s.doNotRepeat || '').trim(),
          technique: (
            ['none', 'objection', 'edge_case', 'analogy', 'pain_contrast'].includes(String(s.technique))
              ? s.technique
              : 'none'
          ) as DirectorTechniqueQuota,
        }))
    : [];
  const acts: DirectorActPlan[] = Array.isArray(res.acts)
    ? res.acts
        .filter((a): a is DirectorActPlan => Boolean(a && typeof a.name === 'string'))
        .map((a) => ({
          name: String(a.name || '').trim(),
          slideNumbers: Array.isArray(a.slideNumbers)
            ? a.slideNumbers.map((n) => Math.round(Number(n))).filter((n) => Number.isInteger(n) && n >= 1)
            : [],
          goal: String(a.goal || '').trim(),
        }))
        .filter((a) => a.name && a.slideNumbers.length > 0)
    : [];
  const narrativeArc = String(res.narrativeArc || '').trim();
  if (!narrativeArc && slidesPlan.length === 0) return null;
  return { narrativeArc, acts, slides: slidesPlan };
}

export interface DeckScriptPolishEdit {
  slideNumber: number;
  reason: string;
  script: string;
  headline?: string;
  transition?: string;
}

export interface ScriptQualityIssue {
  slideNumber: number;
  reasons: string[];
}

const META_HYPE_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /不拽[^，。！？\n]{0,6}黑话/, get label() { return tr('命中元话语「不拽黑话」'); } },
  { re: /三个死穴|死穴/, get label() { return tr('命中卖课腔「死穴」'); } },
  { re: /揭开[^，。！？\n]{0,6}底牌/, get label() { return tr('命中卖课腔「揭开底牌」'); } },
  { re: /把天聊死/, get label() { return tr('命中江湖腔「把天聊死」'); } },
  { re: /话不多说/, get label() { return tr('命中套话「话不多说」'); } },
  { re: /听完就能[^，。！？\n]{0,10}话术/, get label() { return tr('命中内训元话语「听完就能转话术」'); } },
  { re: /赋能|抓手|全方位|多维度/, get label() { return tr('命中公文空话'); } },
  { re: /(?:感谢|谢谢)(?:各位|大家|诸位|领导|专家)?聆听/, get label() { return tr('命中模板套话「感谢聆听」'); } },
];

const STAGE_BRACKET_PATTERN: { re: RegExp; label: string } = {
  re: /[（(]\s*(?:指|切回|点击|停顿|等待)[^）)\n]{1,16}[）)]/,
  get label() { return tr('出现舞台/录屏动作括号'); },
};

const FAKE_UI_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /等待\s*\d+\s*秒|弹出抽屉|切回主窗口/, get label() { return tr('PPT 页出现软件录屏实操腔'); } },
  STAGE_BRACKET_PATTERN,
];

function cjkNGrams(text: string, n: number): Set<string> {
  const clean = text.replace(/[^\u4e00-\u9fff]/g, '');
  const out = new Set<string>();
  for (let i = 0; i <= clean.length - n; i++) {
    out.add(clean.slice(i, i + n));
  }
  return out;
}

function resolveEffectiveScriptBannedWords(override?: string[]): string[] {
  if (override !== undefined) return override;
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

/**
 * 0ms deterministic script auditor: checks generated PPT scripts for meta-talk/hype clichés,
 * AI tone, effective user-configured bannedWords, fake software UI clicking on non-media slides,
 * bloated light slides, and adjacent-slide overlap.
 * Used to skip Stage 3 Editorial Polish completely when Stage 2 is already clean, or focus polish
 * surgically on only the flagged slides.
 */
export function detectScriptQualityIssues(
  slides: StudioSlide[],
  cardsByIndex: Map<number, SlideCards>,
  generatedIndices: number[],
  bannedWords?: string[],
  opts?: {
    playbookId?: import('./types').DeckPlaybookId;
    deliveryMode?: import('./types').DeckDeliveryMode;
  },
): ScriptQualityIssue[] {
  const effectiveBannedWords = resolveEffectiveScriptBannedWords(bannedWords);
  const profile = resolveEffectivePlaybookProfile(opts?.playbookId, opts?.deliveryMode);
  const allowOperationalWalkthrough =
    profile.playbookKey === 'user-manual' || profile.deliveryMode === 'training' || profile.deliveryMode === 'handout';
  const visibleIndices = slides.map((s, i) => (s.skip ? -1 : i)).filter((i) => i >= 0);
  const visiblePosByIndex = new Map<number, number>();
  visibleIndices.forEach((idx, pos) => visiblePosByIndex.set(idx, pos));

  // Cross-slide spoken pattern audit (dangling answer opener, rhetorical self-Q&A overuse, repeated opening starters).
  const deckSpokenEntries = visibleIndices
    .map((idx, pos) => {
      const card = cardsByIndex.get(idx) ?? slides[idx]?.cards;
      const script = card?.verbatim.script?.trim() ?? '';
      if (!script) return null;
      const prevIdx = pos > 0 ? visibleIndices[pos - 1] : -1;
      const prevScript =
        prevIdx >= 0 ? (cardsByIndex.get(prevIdx) ?? slides[prevIdx]?.cards)?.verbatim.script?.trim() ?? '' : '';
      return {
        slideNumber: idx + 1,
        script,
        ...(prevScript ? { prevScript } : {}),
      };
    })
    .filter((e): e is { slideNumber: number; script: string; prevScript?: string } => Boolean(e));
  const crossSlideIssues = auditDeckSpokenPatterns(deckSpokenEntries);

  const issues: ScriptQualityIssue[] = [];
  for (const idx of generatedIndices) {
    const slide = slides[idx];
    const card = cardsByIndex.get(idx);
    const script = card?.verbatim.script?.trim() ?? '';
    if (!slide || !script) continue;

    const reasons: string[] = [];
    for (const pat of META_HYPE_PATTERNS) {
      if (pat.re.test(script)) reasons.push(pat.label);
    }

    const copyAudit = auditScriptText(script, idx + 1, effectiveBannedWords);
    if (copyAudit.needsFix) {
      for (const hit of copyAudit.issues.slice(0, 3)) {
        reasons.push(
          hit.ruleId === 'banned_word' ? hit.suggestion : tr('AI 腔·{0}「{1}」', hit.ruleName, hit.excerpt),
        );
      }
    }

    const guidanceAudit = auditGuidanceCard(card?.guidance, idx + 1, effectiveBannedWords);
    if (guidanceAudit.needsFix) {
      for (const hit of guidanceAudit.issues.slice(0, 2)) {
        reasons.push(
          hit.ruleId === 'banned_word' ? `指导卡·${hit.suggestion}` : `指导卡·${hit.ruleName}「${hit.excerpt}」`,
        );
      }
    }

    const deckHits = crossSlideIssues.get(idx + 1);
    if (deckHits && deckHits.length > 0) {
      for (const hit of deckHits.slice(0, 2)) {
        reasons.push(tr('AI 腔·{0}「{1}」', hit.ruleName, hit.excerpt));
      }
    }

    const visual = extractSlideVisualOutline(slide.sectionHtml);
    if (!visual.hasMedia) {
      if (allowOperationalWalkthrough) {
        if (STAGE_BRACKET_PATTERN.re.test(script)) {
          reasons.push(STAGE_BRACKET_PATTERN.label);
        }
      } else {
        for (const pat of FAKE_UI_PATTERNS) {
          if (pat.re.test(script)) reasons.push(pat.label);
        }
      }
    }

    const pos = visiblePosByIndex.get(idx) ?? 0;
    const lid = (slide.layoutId || '').trim().toLowerCase();
    const isLightSlide =
      lid === 'cover' ||
      lid === 'toc' ||
      lid === 'chapter' ||
      lid === 'closing' ||
      pos === 0 ||
      (visibleIndices.length > 1 && pos === visibleIndices.length - 1);
    const netChars = scriptLength(script);
    if (isLightSlide && netChars > 175) {
      reasons.push(`轻页偏长（${netChars} 字，建议精简）`);
    }

    if (pos > 0) {
      const prevIdx = visibleIndices[pos - 1];
      const prevScript = (cardsByIndex.get(prevIdx) ?? slides[prevIdx]?.cards)?.verbatim.script?.trim() ?? '';
      if (prevScript) {
        const a = cjkNGrams(prevScript, 4);
        const b = cjkNGrams(script, 4);
        if (a.size >= 20 && b.size >= 20) {
          let shared = 0;
          for (const g of b) if (a.has(g)) shared += 1;
          const overlap = shared / Math.min(a.size, b.size);
          if (overlap >= 0.24) {
            reasons.push(`与上一页 P${String(prevIdx + 1).padStart(2, '0')} 存在较高内容复述`);
          }
        }
      }
      // Also detect non-adjacent "amnesia repetition" 2–5 slides back using 6-grams so shared
      // 2–4 char domain terms stay safe while repeated mechanism explanations get caught.
      if (!isLightSlide) {
        const cur6 = cjkNGrams(script, 6);
        if (cur6.size >= 30) {
          const lookbackStart = Math.max(0, pos - 5);
          for (let prevPos = pos - 2; prevPos >= lookbackStart; prevPos -= 1) {
            const olderIdx = visibleIndices[prevPos];
            const olderSlide = slides[olderIdx];
            const olderLid = (olderSlide?.layoutId || '').trim().toLowerCase();
            if (prevPos === 0 || olderLid === 'cover' || olderLid === 'toc' || olderLid === 'chapter') continue;
            const olderScript = (cardsByIndex.get(olderIdx) ?? olderSlide?.cards)?.verbatim.script?.trim() ?? '';
            if (!olderScript) continue;
            const old6 = cjkNGrams(olderScript, 6);
            if (old6.size < 30) continue;
            let shared6 = 0;
            for (const g of cur6) if (old6.has(g)) shared6 += 1;
            const overlap6 = shared6 / Math.min(old6.size, cur6.size);
            if (shared6 >= 8 && overlap6 >= 0.16) {
              reasons.push(tr('与前文 P{0} 存在隔页机制复述（建议用半句前文记忆带过）', String(olderIdx + 1).padStart(2, '0')));
              break;
            }
          }
        }
      }
    }

    if (reasons.length > 0) {
      issues.push({ slideNumber: idx + 1, reasons });
    }
  }
  return issues;
}

export async function polishStudioDeckScripts(params: {
  outline: StudioOutline;
  slides: StudioSlide[];
  generatedIndices: number[];
  cardsByIndex: Map<number, SlideCards>;
  flaggedIssues?: ScriptQualityIssue[];
  narrativeArc?: string;
  customInstruction?: string;
  onUsage?: (usage: StudioTokenUsage) => void;
  signal?: AbortSignal;
}): Promise<DeckScriptPolishEdit[]> {
  if (params.generatedIndices.length < 2) return [];
  const scriptAgent = resolveStudioAgentForChannel('script');
  const model = scriptAgent.builtinModel || activeCardModel();
  const { tone, speakerNotes, scriptStyle } = currentSettings();
  const visibleIndices = params.slides
    .map((s, idx) => (s.skip ? -1 : idx))
    .filter((idx) => idx >= 0);
  const visiblePosByIndex = new Map<number, number>();
  visibleIndices.forEach((slideIdx, pos) => visiblePosByIndex.set(slideIdx, pos));
  const editableSet = new Set(params.generatedIndices);

  const flaggedMap = new Map<number, string[]>();
  for (const iss of params.flaggedIssues ?? []) {
    if (editableSet.has(iss.slideNumber - 1)) flaggedMap.set(iss.slideNumber - 1, iss.reasons);
  }
  // When deterministic audit flagged specific slides, send ONLY flagged slides + their immediate neighbors
  // so polish finishes in ~10–15s instead of re-reading the entire deck.
  const scopeIndices =
    flaggedMap.size > 0
      ? visibleIndices.filter((idx) => {
          const pos = visiblePosByIndex.get(idx) ?? -1;
          if (flaggedMap.has(idx)) return true;
          if (pos > 0 && flaggedMap.has(visibleIndices[pos - 1])) return true;
          if (pos >= 0 && pos < visibleIndices.length - 1 && flaggedMap.has(visibleIndices[pos + 1])) return true;
          return false;
        })
      : visibleIndices;

  const scriptDump = scopeIndices
    .map((idx) => {
      const slide = params.slides[idx];
      const pos = visiblePosByIndex.get(idx) ?? 0;
      const role = studioSlideRoleLabel(slide, pos, visibleIndices.length);
      const card = params.cardsByIndex.get(idx) ?? slide.cards;
      const text = card?.verbatim.script?.trim() || '（暂无讲稿）';
      const flagReasons = flaggedMap.get(idx);
      const statusTag = !editableSet.has(idx)
        ? '【手改锁定，仅作上下文参考，切勿修改】'
        : flagReasons
          ? `【待精修：${flagReasons.join('；')}】`
          : flaggedMap.size > 0
            ? '【相邻衔接参考，无需修改】'
            : '';
      const guidanceLine =
        flagReasons && card?.guidance
          ? `\n【指导卡】headline=「${card.guidance.headline || ''}」｜transition=「${card.guidance.transition || ''}」`
          : '';
      return `### P${String(idx + 1).padStart(2, '0')}（slideNumber: ${idx + 1}）· ${role}｜${slide.title}${statusTag}${guidanceLine}\n${text}`;
    })
    .join('\n\n');

  const coachDirective = buildPlaybookScriptCoachDirective(params.outline.playbookId, params.outline.deliveryMode);
  const prompt = [
    `## 方案信息\n方案：《${params.outline.projectName}》｜听众：${params.outline.audience || '业务与评审团队'}${
      params.narrativeArc ? `\n既定主线：${params.narrativeArc}` : ''
    }`,
    ...(coachDirective ? [coachDirective] : []),
    speakerStylePrompt(tone, speakerNotes, scriptStyle),
    params.customInstruction?.trim() ? `## 演讲者本次额外要求\n${params.customInstruction.trim()}` : '',
    `## 待审校口播稿（仅在 \`edits\` 中输出需要修改的页面）\n${scriptDump}`,
  ]
    .filter(Boolean)
    .join('\n\n');

  const res = await generateStudioJson<{ edits?: Array<Partial<DeckScriptPolishEdit>> }>(
    model,
    withOutputLanguage(DECK_SCRIPT_POLISH_SYSTEM_PROMPT),
    prompt,
    DECK_SCRIPT_POLISH_SCHEMA,
    {
      channel: 'script',
      signal: params.signal,
      temperature: 0.35,
      timeoutMs: 60_000,
      effortOverride: resolveScriptAgyEffort(scriptAgent.agyEffort),
      onUsage: params.onUsage,
    },
  );
  if (!res || !Array.isArray(res.edits)) return [];
  return res.edits
    .map((e) => ({
      slideNumber: Math.round(Number(e?.slideNumber) || 0),
      reason: String(e?.reason || tr('全篇去油审校')).trim(),
      script: String(e?.script || '').trim(),
      ...(typeof e?.headline === 'string' && e.headline.trim() ? { headline: e.headline.trim() } : {}),
      ...(typeof e?.transition === 'string' && e.transition.trim() ? { transition: e.transition.trim() } : {}),
    }))
    .filter((e) => e.slideNumber >= 1 && editableSet.has(e.slideNumber - 1) && e.script.length >= 12);
}

export async function generateStudioDeckScripts(params: {
  outline: StudioOutline;
  slides: StudioSlide[];
  targetIndices: number[];
  brief: DeckBrief;
  customInstruction?: string;
  narrativeArc?: string;
  wikiStanceBlock?: string;
  wikiRecalledBlock?: string;
  wikiConflictBlock?: string;
  cacheKey?: string;
  maxSingleShot?: number;
  windowSize?: number;
  batchBudgetMs?: number;
  /** Opt into a separate pre-pass Director LLM call (default false: Turn 1 runs inline `slidePlan` inside the same session for 3× faster turnaround). */
  enableDirector?: boolean;
  /** Toggle conditional Stage 3 Editorial Polish (default true in real runtime: 0ms deterministic audit skips LLM polish when clean, or runs targeted polish only on flagged slides). */
  enablePolish?: boolean;
  /** Internal / test hook overriding Stage 1 Director planning. */
  directorPlanner?: typeof planStudioDeckScriptDirector;
  /** Internal / test hook overriding Stage 3 Editorial Polish. */
  editorialPolisher?: typeof polishStudioDeckScripts;
  /** Internal / test hook overriding the underlying structured JSON call. */
  jsonGenerator?: (args: {
    model: string;
    systemPrompt: string;
    userContent: { staticPrefix: string; dynamicSuffix: string };
    schema: Record<string, unknown>;
    opts: {
      signal?: AbortSignal;
      cacheKey?: string;
      minChars?: number;
      temperature?: number;
      stream?: boolean;
      timeoutMs?: number;
      effortOverride?: AgyEffortLevel;
      onText?: (text: string) => void;
      onUsage?: (usage: StudioTokenUsage) => void;
    };
  }) => Promise<{ narrativeArc?: string; slides?: DeckScriptEntry[] }>;
  /** Internal / test hook overriding multi-turn persistent JSON session execution (used by antigravity-cli). */
  jsonSessionRunner?: DeckScriptsJsonSessionRunner;
  /** Internal / test hook overriding single-slide missing-page fallback. */
  singleSlideFallback?: typeof rewriteStudioSlideCards;
  onWindowComplete?: (payload: {
    chunkIndices: number[];
    cardsByIndex: Map<number, SlideCards>;
    narrativeArc: string;
    isPolish?: boolean;
  }) => Promise<void> | void;
  onProgress?: (done: number, total: number, label: string) => void;
  onUsage?: (usage: StudioTokenUsage) => void;
  signal?: AbortSignal;
}): Promise<{
  narrativeArc: string;
  cardsByIndex: Map<number, SlideCards>;
  remainingIndices: number[];
}> {
  const validTargets = [...new Set(params.targetIndices)]
    .filter((idx) => idx >= 0 && idx < params.slides.length && !params.slides[idx].skip)
    .sort((a, b) => a - b);

  const cardsByIndex = new Map<number, SlideCards>();
  if (validTargets.length === 0) {
    return { narrativeArc: params.narrativeArc?.trim() || '', cardsByIndex, remainingIndices: [] };
  }

  const scriptAgent = resolveStudioAgentForChannel('script');
  const model = scriptAgent.builtinModel || activeCardModel();
  const speechRate = paceSettings().speechRate;
  const budgetMs = typeof params.batchBudgetMs === 'number' && params.batchBudgetMs > 0 ? params.batchBudgetMs : 0;
  // Output in 3–6 slide batches for speed, incremental persistence, and resilience against long-stream EOFs,
  // while keeping the ENTIRE deck input inside ONE unified context (single multi-turn session on antigravity-cli,
  // or byte-identical cached staticPrefix on Gemini/Claude/Codex).
  const effectiveMaxSingleShot =
    params.maxSingleShot ?? (budgetMs > 0 ? MCP_DECK_SCRIPTS_MAX_SINGLE_SHOT : DEFAULT_DECK_SCRIPTS_MAX_SINGLE_SHOT);
  const effectiveWindowSize =
    params.windowSize ?? (budgetMs > 0 ? MCP_DECK_SCRIPTS_WINDOW_SIZE : DEFAULT_DECK_SCRIPTS_WINDOW_SIZE);
  const initialChunks = chunkScriptSlideTargets(validTargets, effectiveMaxSingleShot, effectiveWindowSize);

  const visibleIndices = params.slides
    .map((s, idx) => (s.skip ? -1 : idx))
    .filter((idx) => idx >= 0);

  // Track known scripts (both pre-existing preserved slides and newly written slides from prior passes)
  // so every continuation and fallback call sees the latest neighboring speech.
  const knownScriptsByIndex = new Map<number, string>();
  params.slides.forEach((s, idx) => {
    const existing = s.cards?.verbatim.script?.trim();
    if (existing) knownScriptsByIndex.set(idx, existing);
  });

  let narrativeArc = params.narrativeArc?.trim() || '';
  let inlineSlidePlan: string[] = [];
  let completedCount = 0;
  const totalTargets = validTargets.length;
  const coachTag =
    params.outline.playbookId || params.outline.deliveryMode
      ? `:${params.outline.playbookId || 'solution-pitch'}:${params.outline.deliveryMode || 'auto'}`
      : '';
  const cacheKey = params.cacheKey ?? `aside-deck-scripts:${params.outline.projectName}${coachTag}`;
  const startedAt = Date.now();
  const remainingIndices: number[] = [];
  const queue: number[][] = [...initialChunks];
  const retriedMissingKeys = new Set<string>();
  const chunkRecoveryCounts = new Map<string, number>();
  const deferredSingleFallbacks: number[] = [];
  const singleFallback = params.singleSlideFallback ?? rewriteStudioSlideCards;

  const scriptAgyEffort = resolveScriptAgyEffort(scriptAgent.agyEffort);
  const isRealRuntime = !params.jsonGenerator && !params.jsonSessionRunner;
  // Separate Stage 1 Director spawns an extra cold CLI process & resends the whole deck;
  // by default we run inline `slidePlan` inside Turn 1 of the writer session (zero cold overhead).
  // Separate Director still runs whenever explicitly requested via `enableDirector: true` or `directorPlanner`.
  const shouldRunDirector =
    (params.directorPlanner !== undefined || params.enableDirector === true) &&
    validTargets.length >= 3 &&
    !narrativeArc;
  const shouldRunPolish =
    params.editorialPolisher !== undefined || (isRealRuntime && params.enablePolish !== false);

  const usePersistentSession = Boolean(
    params.jsonSessionRunner || (!params.jsonGenerator && scriptAgent.engine === 'antigravity-cli'),
  );
  const sessionRunner: DeckScriptsJsonSessionRunner = params.jsonSessionRunner ?? withAgyJsonSession;
  const invokeJson =
    params.jsonGenerator ??
    ((a) =>
      generateStudioJson<{ narrativeArc?: string; slidePlan?: string[]; slides?: DeckScriptEntry[] }>(
        a.model,
        a.systemPrompt,
        a.userContent,
        a.schema,
        { ...a.opts, channel: 'script' },
      ));

  // Optional separate Stage 1 Director Pass (only when explicitly enabled)
  let directorPlan: DeckScriptDirectorPlan | undefined;
  if (shouldRunDirector) {
    params.signal?.throwIfAborted();
    params.onProgress?.(0, totalTargets, tr('正在统筹全篇 {0} 页编导分镜与事实分工…', totalTargets));
    try {
      const planner = params.directorPlanner ?? planStudioDeckScriptDirector;
      const planned = await planner({
        outline: params.outline,
        slides: params.slides,
        targetIndices: validTargets,
        brief: params.brief,
        customInstruction: params.customInstruction,
        wikiStanceBlock: params.wikiStanceBlock,
        wikiRecalledBlock: params.wikiRecalledBlock,
        wikiConflictBlock: params.wikiConflictBlock,
        cacheKey,
        onUsage: params.onUsage,
        signal: params.signal,
      });
      if (planned) {
        directorPlan = planned;
        if (!narrativeArc && planned.narrativeArc.trim()) {
          narrativeArc = planned.narrativeArc.trim();
        }
      }
    } catch (err) {
      if (params.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) throw err;
      // Non-fatal: fall through cleanly to writer with inline `slidePlan` & full-deck visual outline.
    }
  }

  const runEditorialPolish = async (): Promise<void> => {
    if (!shouldRunPolish || remainingIndices.length > 0 || cardsByIndex.size < 3) return;
    if (budgetMs > 0 && Date.now() - startedAt >= budgetMs - 25_000) return;
    const generatedIndices = [...cardsByIndex.keys()].sort((a, b) => a - b);
    const flaggedIssues = detectScriptQualityIssues(params.slides, cardsByIndex, generatedIndices, undefined, {
      playbookId: params.outline.playbookId,
      deliveryMode: params.outline.deliveryMode,
    });
    // In real runtime (when no custom editorialPolisher hook is forced), skip LLM polish completely
    // if the 0ms deterministic auditor finds zero defects -> zero extra CLI startup latency!
    if (params.editorialPolisher === undefined && params.enablePolish !== true && flaggedIssues.length === 0) {
      return;
    }
    params.signal?.throwIfAborted();
    const flagCount = flaggedIssues.length;
    params.onProgress?.(
      completedCount,
      totalTargets,
      flagCount > 0 ? tr('正在对 {0} 页讲稿做定向去油与去重精修…', flagCount) : tr('正在做全篇讲稿去油审校…'),
    );
    let edits: DeckScriptPolishEdit[] = [];
    try {
      const polisher = params.editorialPolisher ?? polishStudioDeckScripts;
      edits = await polisher({
        outline: params.outline,
        slides: params.slides,
        generatedIndices,
        cardsByIndex,
        flaggedIssues: flaggedIssues.length > 0 ? flaggedIssues : undefined,
        narrativeArc: narrativeArc || undefined,
        customInstruction: params.customInstruction,
        onUsage: params.onUsage,
        signal: params.signal,
      });
    } catch (err) {
      if (params.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) throw err;
      // Non-fatal model/parse error: Stage 2 scripts are already safely persisted.
      return;
    }
    if (edits.length === 0) return;
    const polishedCards = new Map<number, SlideCards>();
    const polishedIndices: number[] = [];
    for (const ed of edits) {
      const idx = ed.slideNumber - 1;
      const existing = cardsByIndex.get(idx);
      if (!existing) continue;
      const targetChars = existing.verbatim.forChars ?? scriptTarget(params.slides[idx]?.budgetSec || 60, speechRate);
      const cleaned = cleanGeneratedScript(ed.script, targetChars < 100 ? 2 : 3);
      const nextHeadline = (ed.headline || '').trim();
      const nextTransition = (ed.transition || '').trim();
      const scriptChanged = Boolean(cleaned && cleaned !== existing.verbatim.script);
      const guidanceChanged = Boolean(
        (nextHeadline && nextHeadline !== existing.guidance.headline) ||
          (nextTransition && nextTransition !== existing.guidance.transition),
      );
      if (!scriptChanged && !guidanceChanged) continue;
      const nextCard: SlideCards = {
        guidance: {
          ...existing.guidance,
          ...(nextHeadline ? { headline: nextHeadline.slice(0, 40) } : {}),
          ...(nextTransition ? { transition: nextTransition.slice(0, 50) } : {}),
        },
        verbatim: { ...existing.verbatim, ...(scriptChanged ? { script: cleaned } : {}) },
      };
      polishedCards.set(idx, nextCard);
      polishedIndices.push(idx);
    }
    if (polishedCards.size > 0) {
      // Persistence failures MUST propagate instead of silently diverging memory vs disk.
      await params.onWindowComplete?.({
        chunkIndices: polishedIndices,
        cardsByIndex: polishedCards,
        narrativeArc,
        isPolish: true,
      });
      for (const [idx, nextCard] of polishedCards) {
        cardsByIndex.set(idx, nextCard);
        knownScriptsByIndex.set(idx, nextCard.verbatim.script);
      }
    }
  };

  const isWholeDeckSingleShot = initialChunks.length === 1;
  let passIndex = 0;

  const buildPrevAnchors = (chunk: number[]): Array<{ slideNumber: number; title: string; script: string }> => {
    const prevWindowAnchors: Array<{ slideNumber: number; title: string; script: string }> = [];
    if (passIndex > 1 || params.narrativeArc?.trim()) {
      const firstPos = visibleIndices.indexOf(chunk[0]);
      if (firstPos > 0) {
        const prevCandidates = visibleIndices.slice(Math.max(0, firstPos - 4), firstPos);
        for (const prevIdx of prevCandidates) {
          const script = knownScriptsByIndex.get(prevIdx);
          if (script) {
            prevWindowAnchors.push({
              slideNumber: prevIdx + 1,
              title: params.slides[prevIdx]?.title || `第 ${prevIdx + 1} 页`,
              script,
            });
          }
        }
      }
    }
    return prevWindowAnchors;
  };

  const applyRawEntries = async (
    chunk: number[],
    rawList: DeckScriptEntry[],
  ): Promise<{ completedInChunk: number[]; missingInChunk: number[] }> => {
    const chunkSet = new Set(chunk);
    const windowCards = new Map<number, SlideCards>();
    const bySlideNum = new Map<number, DeckScriptEntry>();
    rawList.forEach((entry, i) => {
      if (!entry || typeof entry !== 'object') return;
      const rawNum = entry.slideNumber;
      const hasExplicitNum = typeof rawNum === 'number' && Number.isFinite(rawNum);
      const explicitNum = hasExplicitNum ? Math.round(rawNum) : NaN;
      // Reject explicitly out-of-range slide numbers (e.g. model repeating P01..P05 during P06..P10)
      // instead of silently writing them into the next batch by array position; only fall back to
      // positional matching when slideNumber was omitted.
      const resolvedNum = hasExplicitNum
        ? chunkSet.has(explicitNum - 1)
          ? explicitNum
          : NaN
        : rawList.length === chunk.length
          ? chunk[i] + 1
          : NaN;
      if (Number.isInteger(resolvedNum) && !bySlideNum.has(resolvedNum)) {
        bySlideNum.set(resolvedNum, entry);
      }
    });

    const completedInChunk: number[] = [];
    const missingInChunk: number[] = [];
    for (const idx of chunk) {
      const slide = params.slides[idx];
      const entry = bySlideNum.get(idx + 1);
      const budgetSec = Math.max(10, Math.round(slide.budgetSec || 60));
      const targetChars = scriptTarget(budgetSec, speechRate);
      const script = cleanGeneratedScript(typeof entry?.script === 'string' ? entry.script : '', targetChars < 100 ? 2 : 3);
      if (!entry || !script) {
        missingInChunk.push(idx);
        continue;
      }
      const cards: SlideCards = {
        guidance: {
          headline: (entry.guidance?.headline || slide.conclusion || slide.title).trim().slice(0, 40),
          flow: Array.isArray(entry.guidance?.flow)
            ? entry.guidance.flow.map((s) => String(s).trim()).filter(Boolean).slice(0, 4)
            : [],
          keyFacts: Array.isArray(entry.guidance?.keyFacts)
            ? entry.guidance.keyFacts.map((s) => String(s).trim()).filter(Boolean).slice(0, 5)
            : [],
          transition: (entry.guidance?.transition || '').trim().slice(0, 50),
        },
        verbatim: {
          script,
          forSec: budgetSec,
          forChars: targetChars,
        },
      };
      cardsByIndex.set(idx, cards);
      windowCards.set(idx, cards);
      knownScriptsByIndex.set(idx, script);
      completedInChunk.push(idx);
      completedCount += 1;
    }

    if (windowCards.size > 0) {
      await params.onWindowComplete?.({
        chunkIndices: completedInChunk,
        cardsByIndex: windowCards,
        narrativeArc,
      });
    }

    return { completedInChunk, missingInChunk };
  };

  const makeStreamHandler = (chunk: number[]) => {
    const chunkSet = new Set(chunk);
    let streamedRawText = '';
    let lastScannedLen = 0;
    let lastReportedPartial = 0;
    return {
      getRawText: () => streamedRawText,
      handleStreamText: (fullText: string) => {
        streamedRawText = fullText;
        if (fullText.length - lastScannedLen < 80) return;
        lastScannedLen = fullText.length;
        const partial = extractCompletedArrayObjects<DeckScriptEntry>(fullText, 'slides');
        if (partial.items.length > lastReportedPartial) {
          let validPartialCount = 0;
          let lastSeenSlideNum = chunk[0] + 1;
          for (const item of partial.items) {
            if (typeof item?.script === 'string' && item.script.trim()) {
              validPartialCount += 1;
              const n = typeof item.slideNumber === 'number' ? Math.round(item.slideNumber) : NaN;
              if (Number.isInteger(n) && chunkSet.has(n - 1)) lastSeenSlideNum = n;
            }
          }
          if (validPartialCount > lastReportedPartial) {
            lastReportedPartial = validPartialCount;
            const liveDone = Math.min(totalTargets - 1, completedCount + validPartialCount);
            params.onProgress?.(
              liveDone,
              totalTargets,
              tr('正在连贯撰写口播稿（已完成 {0}/{1} 页 · 刚写完 P{2}）…', liveDone, totalTargets, String(lastSeenSlideNum).padStart(2, '0')),
            );
          }
        }
      },
    };
  };

  const runSingleSlideFallbacks = async (missingInChunk: number[]): Promise<boolean> => {
    let budgetExceeded = false;
    const filledMissingCards = new Map<number, SlideCards>();
    const filledMissingIndices: number[] = [];
    for (let mi = 0; mi < missingInChunk.length; mi++) {
      params.signal?.throwIfAborted();
      if (budgetMs > 0 && Date.now() - startedAt >= budgetMs) {
        remainingIndices.push(...missingInChunk.slice(mi));
        for (const rest of queue) remainingIndices.push(...rest);
        budgetExceeded = true;
        break;
      }
      const idx = missingInChunk[mi];
      if (cardsByIndex.has(idx)) continue;
      const slide = params.slides[idx];
      const prevIdx = [...params.slides.keys()].slice(0, idx).reverse().find((i) => !params.slides[i].skip);
      const nextIdx = [...params.slides.keys()].slice(idx + 1).find((i) => !params.slides[i].skip);
      params.onProgress?.(completedCount, totalTargets, tr('正在补齐 P{0} 口播稿…', String(idx + 1).padStart(2, '0')));
      const cards = await singleFallback({
        outline: params.outline,
        slideIndex: idx,
        totalSlides: params.slides.length,
        slideTitle: slide.title,
        sectionHtml: slide.sectionHtml,
        prevSlideTitle: prevIdx !== undefined ? params.slides[prevIdx].title : undefined,
        prevSlideScriptTail: prevIdx !== undefined ? scriptTailExcerpt(knownScriptsByIndex.get(prevIdx), 2) : undefined,
        nextSlideTitle: nextIdx !== undefined ? params.slides[nextIdx].title : undefined,
        nextSlideScriptHead: nextIdx !== undefined ? scriptHeadExcerpt(knownScriptsByIndex.get(nextIdx), 2) : undefined,
        existingCards: slide.cards,
        budgetSec: slide.budgetSec || 60,
        action: 'align',
        customInstruction: params.customInstruction,
        brief: params.brief,
        wikiStanceBlock: params.wikiStanceBlock,
        wikiRecalledBlock: params.wikiRecalledBlock,
        wikiConflictBlock: params.wikiConflictBlock,
        cacheKey,
        onUsage: params.onUsage,
        signal: params.signal,
      });
      cardsByIndex.set(idx, cards);
      filledMissingCards.set(idx, cards);
      filledMissingIndices.push(idx);
      if (cards.verbatim.script.trim()) {
        knownScriptsByIndex.set(idx, cards.verbatim.script.trim());
      }
      completedCount += 1;
    }
    if (filledMissingCards.size > 0) {
      await params.onWindowComplete?.({
        chunkIndices: filledMissingIndices,
        cardsByIndex: filledMissingCards,
        narrativeArc,
      });
    }
    return budgetExceeded;
  };

  if (usePersistentSession) {
    // Persistent multi-turn session path (antigravity-cli):
    // Turn 1 loads the ENTIRE deck canvas into ONE conversation context and writes Batch 1;
    // Turn 2..K send lightweight continuation turns in that SAME conversation without re-sending the full deck.
    while (queue.length > 0) {
      params.signal?.throwIfAborted();
      if (budgetMs > 0 && passIndex > 0 && Date.now() - startedAt >= budgetMs) {
        for (const rest of queue) remainingIndices.push(...rest);
        break;
      }

      let reopenBackoffMs = 0;
      await sessionRunner(
        DECK_SCRIPTS_SCHEMA,
        {
          model: scriptAgent.agyModel,
          effort: (scriptAgyEffort ?? '') as AgyEffortLevel,
          signal: params.signal,
          timeoutMs: WHOLE_DECK_SCRIPT_TIMEOUT_MS,
        },
        async (session) => {
          let sessionTurnCount = 0;

          while (queue.length > 0) {
            params.signal?.throwIfAborted();
            if (budgetMs > 0 && passIndex > 0 && Date.now() - startedAt >= budgetMs) {
              for (const rest of queue) remainingIndices.push(...rest);
              queue.length = 0;
              break;
            }
            if (!session.alive) {
              reopenBackoffMs = 1_500;
              break;
            }

            const chunk = queue.shift()!;
            passIndex += 1;
            const firstLabel = `P${String(chunk[0] + 1).padStart(2, '0')}`;
            const lastLabel = `P${String(chunk[chunk.length - 1] + 1).padStart(2, '0')}`;
            const baseProgressLabel =
              passIndex === 1 && isWholeDeckSingleShot
                ? tr('正在通读全篇并生成 {0} 页连贯口播稿…', totalTargets)
                : passIndex === 1
                  ? tr('正在通读全篇上下文并生成首批口播稿（{0}～{1}）…', firstLabel, lastLabel)
                  : tr('正在同一全篇上下文中续写口播稿（{0}～{1}）…', firstLabel, lastLabel);
            params.onProgress?.(completedCount, totalTargets, baseProgressLabel);

            let promptText: string;
            if (sessionTurnCount === 0) {
              const prevWindowAnchors = buildPrevAnchors(chunk);
              const { staticPrefix, dynamicSuffix } = buildDeckScriptsPromptParts({
                outline: params.outline,
                slides: params.slides,
                targetIndices: chunk,
                brief: params.brief,
                existingScriptsByIndex: knownScriptsByIndex,
                narrativeArc: narrativeArc || undefined,
                directorPlan,
                prevWindowAnchors: prevWindowAnchors.length > 0 ? prevWindowAnchors : undefined,
                customInstruction: params.customInstruction,
                wikiStanceBlock: params.wikiStanceBlock,
                wikiRecalledBlock: params.wikiRecalledBlock,
                wikiConflictBlock: params.wikiConflictBlock,
              });
              const userText = [staticPrefix, dynamicSuffix].filter(Boolean).join('\n\n');
              promptText = `${withOutputLanguage(DECK_SCRIPTS_SYSTEM_PROMPT).trim()}\n\n---\n\n${userText.trim()}`;
            } else {
              promptText = buildDeckScriptsSessionFollowUpPrompt({
                slides: params.slides,
                targetIndices: chunk,
                brief: params.brief,
                existingScriptsByIndex: knownScriptsByIndex,
                narrativeArc: narrativeArc || undefined,
                directorPlan,
                customInstruction: params.customInstruction,
                speechRate,
              });
            }

            const stream = makeStreamHandler(chunk);
            let rawList: DeckScriptEntry[] = [];
            let wasTruncated = false;

            try {
              const res = await session.sendTurn<{ narrativeArc?: string; slidePlan?: string[]; slides?: DeckScriptEntry[] }>(promptText, {
                timeoutMs: computeDeckScriptBatchTimeoutMs(chunk.length),
                signal: params.signal,
                onText: stream.handleStreamText,
                onUsage: params.onUsage,
              });
              sessionTurnCount += 1;
              if (!narrativeArc && typeof res?.narrativeArc === 'string' && res.narrativeArc.trim()) {
                narrativeArc = res.narrativeArc.trim();
              }
              if (inlineSlidePlan.length === 0 && Array.isArray(res?.slidePlan)) {
                inlineSlidePlan = res.slidePlan.map((s) => String(s).trim()).filter(Boolean);
              }
              rawList = Array.isArray(res?.slides) ? res.slides : [];
            } catch (err) {
              if (params.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
                throw err;
              }
              const errPartialText =
                typeof (err as { partialText?: unknown })?.partialText === 'string'
                  ? ((err as { partialText: string }).partialText)
                  : '';
              const rawStreamed = stream.getRawText();
              const candidateText = rawStreamed.length >= errPartialText.length ? rawStreamed : errPartialText;
              const salvaged = candidateText
                ? extractCompletedArrayObjects<DeckScriptEntry>(candidateText, 'slides')
                : { narrativeArc: '', items: [] as DeckScriptEntry[] };
              if (!narrativeArc && salvaged.narrativeArc) {
                narrativeArc = salvaged.narrativeArc;
              }
              if (salvaged.items.length > 0) {
                rawList = salvaged.items;
                wasTruncated = true;
              } else if (isRecoverableBatchError(err)) {
                const chunkKey = chunk.join(',');
                const retries = (chunkRecoveryCounts.get(chunkKey) ?? 0) + 1;
                if (retries > 2) throw err;
                chunkRecoveryCounts.set(chunkKey, retries);
                if ((isTimeoutError(err) || isLikelyTruncatedJsonError(err)) && chunk.length > 3) {
                  const mid = Math.ceil(chunk.length / 2);
                  queue.unshift(chunk.slice(0, mid), chunk.slice(mid));
                  params.onProgress?.(
                    completedCount,
                    totalTargets,
                    tr('本批输出耗时偏长，已自动拆分为更小批次继续生成（保留全篇上下文）…'),
                  );
                } else {
                  queue.unshift(chunk);
                  params.onProgress?.(
                    completedCount,
                    totalTargets,
                    tr('连接中断，正在自动重连并续写 {0}～{1}…', firstLabel, lastLabel),
                  );
                }
                reopenBackoffMs = 1_500 * retries;
                break;
              } else {
                throw err;
              }
            }

            const { completedInChunk, missingInChunk } = await applyRawEntries(chunk, rawList);

            if (missingInChunk.length > 0) {
              if (budgetMs > 0 && Date.now() - startedAt >= budgetMs) {
                remainingIndices.push(...missingInChunk);
                for (const rest of queue) remainingIndices.push(...rest);
                queue.length = 0;
                break;
              }
              const retryKey = missingInChunk.join(',');
              if (!retriedMissingKeys.has(retryKey)) {
                retriedMissingKeys.add(retryKey);
                if (completedInChunk.length === 0 && missingInChunk.length > 3) {
                  const mid = Math.ceil(missingInChunk.length / 2);
                  queue.unshift(missingInChunk.slice(0, mid), missingInChunk.slice(mid));
                } else {
                  queue.unshift(missingInChunk);
                }
                params.onProgress?.(
                  completedCount,
                  totalTargets,
                  tr('已完成 {0}/{1} 页，正在同一上下文中补写剩余 {2} 页…', completedCount, totalTargets, missingInChunk.length),
                );
                if (wasTruncated || !session.alive) {
                  reopenBackoffMs = 1_000;
                  break;
                }
                continue;
              }
              deferredSingleFallbacks.push(...missingInChunk);
            }

            params.onProgress?.(completedCount, totalTargets, tr('已完成 {0}/{1} 页口播稿', completedCount, totalTargets));
            if (wasTruncated && !session.alive) {
              reopenBackoffMs = 1_000;
              break;
            }
          }
        },
      );

      if (reopenBackoffMs > 0 && queue.length > 0) {
        await sleepAbortable(reopenBackoffMs, params.signal);
      }
    }

    if (deferredSingleFallbacks.length > 0) {
      await runSingleSlideFallbacks(deferredSingleFallbacks);
      params.onProgress?.(completedCount, totalTargets, tr('已完成 {0}/{1} 页口播稿', completedCount, totalTargets));
    }

    await runEditorialPolish();
    return { narrativeArc, cardsByIndex, remainingIndices };
  }

  // Stateless cached-prefix batched path (Gemini Explicit Context Cache / Claude system prompt cache / Codex / tests):
  // Every batch sends the 100% byte-identical full-deck `staticPrefix` (unified input context) while outputting 3–6 slides at a time.
  while (queue.length > 0) {
    params.signal?.throwIfAborted();
    if (budgetMs > 0 && passIndex > 0 && Date.now() - startedAt >= budgetMs) {
      for (const rest of queue) remainingIndices.push(...rest);
      break;
    }

    const chunk = queue.shift()!;
    passIndex += 1;
    const firstLabel = `P${String(chunk[0] + 1).padStart(2, '0')}`;
    const lastLabel = `P${String(chunk[chunk.length - 1] + 1).padStart(2, '0')}`;
    const baseProgressLabel =
      passIndex === 1 && isWholeDeckSingleShot
        ? tr('正在通读全篇并生成 {0} 页连贯口播稿…', totalTargets)
        : passIndex > 1 && completedCount > 0
          ? tr('正在无缝续写口播稿（{0}～{1}）…', firstLabel, lastLabel)
          : tr('正在通读全篇上下文并生成首批口播稿（{0}～{1}）…', firstLabel, lastLabel);
    params.onProgress?.(completedCount, totalTargets, baseProgressLabel);

    const prevWindowAnchors = buildPrevAnchors(chunk);
    const { staticPrefix, dynamicSuffix } = buildDeckScriptsPromptParts({
      outline: params.outline,
      slides: params.slides,
      targetIndices: chunk,
      brief: params.brief,
      existingScriptsByIndex: knownScriptsByIndex,
      narrativeArc: narrativeArc || undefined,
      inlineSlidePlan: inlineSlidePlan.length > 0 ? inlineSlidePlan : undefined,
      directorPlan,
      prevWindowAnchors: prevWindowAnchors.length > 0 ? prevWindowAnchors : undefined,
      customInstruction: params.customInstruction,
      wikiStanceBlock: params.wikiStanceBlock,
      wikiRecalledBlock: params.wikiRecalledBlock,
      wikiConflictBlock: params.wikiConflictBlock,
    });

    const stream = makeStreamHandler(chunk);
    let rawList: DeckScriptEntry[] = [];
    let wasTruncated = false;

    try {
      const res = await invokeJson({
        model,
        systemPrompt: withOutputLanguage(DECK_SCRIPTS_SYSTEM_PROMPT),
        userContent: { staticPrefix, dynamicSuffix },
        schema: DECK_SCRIPTS_SCHEMA,
        opts: {
          signal: params.signal,
          cacheKey,
          minChars: BATCH_GEMINI_EXPLICIT_CACHE_MIN_CHARS,
          temperature: 0.68,
          stream: true,
          timeoutMs: computeDeckScriptBatchTimeoutMs(chunk.length),
          effortOverride: scriptAgyEffort,
          onText: stream.handleStreamText,
          onUsage: params.onUsage,
        },
      });
      if (!narrativeArc && typeof res?.narrativeArc === 'string' && res.narrativeArc.trim()) {
        narrativeArc = res.narrativeArc.trim();
      }
      if (
        inlineSlidePlan.length === 0 &&
        Array.isArray((res as { slidePlan?: unknown })?.slidePlan)
      ) {
        inlineSlidePlan = ((res as { slidePlan: unknown[] }).slidePlan).map((s) => String(s).trim()).filter(Boolean);
      }
      rawList = Array.isArray(res?.slides) ? res.slides : [];
    } catch (err) {
      if (params.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
        throw err;
      }
      if (!isLikelyTruncatedJsonError(err) && !isTimeoutError(err)) {
        throw err;
      }
      const errPartialText =
        typeof (err as { partialText?: unknown })?.partialText === 'string'
          ? ((err as { partialText: string }).partialText)
          : '';
      const rawStreamed = stream.getRawText();
      const candidateText = rawStreamed.length >= errPartialText.length ? rawStreamed : errPartialText;
      const salvaged = candidateText
        ? extractCompletedArrayObjects<DeckScriptEntry>(candidateText, 'slides')
        : { narrativeArc: '', items: [] as DeckScriptEntry[] };
      if (!narrativeArc && salvaged.narrativeArc) {
        narrativeArc = salvaged.narrativeArc;
      }
      if (salvaged.items.length > 0) {
        rawList = salvaged.items;
        wasTruncated = true;
      } else if (chunk.length > 3) {
        const mid = Math.ceil(chunk.length / 2);
        const left = chunk.slice(0, mid);
        const right = chunk.slice(mid);
        queue.unshift(left, right);
        params.onProgress?.(
          completedCount,
          totalTargets,
          tr('单批输出触及上限，自动切分为两段连贯续写（保留全篇上下文）…'),
        );
        continue;
      } else {
        throw err;
      }
    }

    const { completedInChunk, missingInChunk } = await applyRawEntries(chunk, rawList);

    if (missingInChunk.length > 0 && (missingInChunk.length > 3 || (wasTruncated && missingInChunk.length >= 2))) {
      if (budgetMs > 0 && Date.now() - startedAt >= budgetMs) {
        remainingIndices.push(...missingInChunk);
        for (const rest of queue) remainingIndices.push(...rest);
        break;
      }
      const retryKey = missingInChunk.join(',');
      if (!retriedMissingKeys.has(retryKey)) {
        retriedMissingKeys.add(retryKey);
        if (completedInChunk.length === 0 && missingInChunk.length > 3) {
          const mid = Math.ceil(missingInChunk.length / 2);
          queue.unshift(missingInChunk.slice(0, mid), missingInChunk.slice(mid));
        } else {
          queue.unshift(missingInChunk);
        }
        params.onProgress?.(
          completedCount,
          totalTargets,
          tr('已完成 {0}/{1} 页，正在无缝续写剩余 {2} 页…', completedCount, totalTargets, missingInChunk.length),
        );
        continue;
      }
    }

    const budgetExceededInMissing = await runSingleSlideFallbacks(missingInChunk);
    params.onProgress?.(completedCount, totalTargets, tr('已完成 {0}/{1} 页口播稿', completedCount, totalTargets));
    if (budgetExceededInMissing) break;
  }

  await runEditorialPolish();
  return { narrativeArc, cardsByIndex, remainingIndices };
}

// ── Template Authoring: Batch Layout Section Generator ─────────────────────────

const TEMPLATE_LAYOUT_SCHEMA = obj(
  {
    sectionHtml: str(
      '完整可独立渲染的 1920×1080 <section data-layout="..." data-label="..." style="...">...</section> HTML 字符串，严格遵循给定设计规范与中性企业示例文案，零溢出、零业务隐私残留',
    ),
  },
  ['sectionHtml'],
);

const TEMPLATE_LAYOUT_SYSTEM_PROMPT = `你是顶尖的 1920×1080 HTML 演示文稿设计系统工程师，正在为一套新提取的 PPT 模板制作标准化、高保真、可复用的版式库（layouts.html）。

## 模板版式制作铁律（必须严格遵守）
1. **100% 忠实还原提取的设计系统**：
   - 严格使用 \`style.md\` 中定义的色板 hex、字体字号层级、圆角/直角语言、边框线条、装饰符号与留白比例，绝不自行“审美发挥”破坏风格一致性。
   - **普通内容版式**必须基于给定的 \`shell.html\` 标准页框结构（保留统一的页眉、页码、页脚与背景装饰），只在内容安全区内编排本版式的组件；**结构框架页**（\`cover\` / \`toc\` / \`chapter\` / \`closing\`）按本风格气质做独立构图，但仍须使用同一套色板、品牌标识和页脚语言。
   - 全部样式写内联 \`style="..."\`；不要给 \`<section>\` 加 \`position\`/\`width\`/\`height\`（外层 \`<deck-stage width="1920" height="1080">\` 会自动定位）；最小字号不低于 \`20px\`；严禁 \`<script>\` 和 Emoji（图标一律用简洁纯色线性 \`<svg>\`）。
2. **必须打上语义化动态锚点（让日后做 PPT 自动同步页码与品牌）**：
   - 页码元素加 \`data-studio-role="page-num"\`（如 \`02\`）；若显示“02 / 14”格式则加 \`data-studio-role="page-fraction"\`。
   - 品牌方标识方块加 \`data-studio-role="brand-logo"\`；品牌名文字加 \`data-studio-role="brand-name"\`（示例文字写 \`品牌名称\`）；方案名文字加 \`data-studio-role="project-name"\`（示例文字写 \`智能运营平台解决方案\`）。
   - 章节页大序号加 \`data-studio-role="chapter-num"\`，章节进度条容器加 \`data-studio-role="chapter-bar"\`。
3. **100% 内容中性化（零客户隐私残留）**：
   - 严禁把源文档里的真实客户名、医院/公司名、真实人名、具体项目名或真实业务照片写进模板！
   - 统一使用真实感强、字数与原稿密度一致的中文企业数字化中性示例文案（主题：「智能运营平台解决方案」，品牌：「品牌名称」），切勿写“标题文字/内容占位符”这种假字。
4. **配图位与箭头结构规范**：
   - 原稿中的业务插图/封面视觉改为 \`<image-slot id="tpl-<layoutId>-img" shape="rect" fit="cover" placeholder="中文配图描述（含尺寸比例）" data-prompt="契合本风格配图语言的中文 AI 生图提示词，主体居中、四周留白可裁、无文字无 Logo"></image-slot>\`（不写示例 \`src\`）；若该位代表真实产品截图或现场照片，再加 \`data-source="user"\`。
   - 若本风格有提取出的通用抽象底图（\`assets/src-...\`），可在背景 \`<img>\` 中直接引用。
   - 流程步骤间的箭头必须是独立的 flex/grid 子项（N 步配 N-1 个箭头），行首行尾绝不留悬空箭头，正文句中避免用 \`→\` 造成折行孤立箭头。
5. **1920×1080 零溢出、零单字孤行**：严格控制每张卡片/表格单元格的示例字数，确保在 1920×1080 画布里留白呼吸感充裕、无裁切溢出。`;

export async function generateTemplateLayoutSection(params: {
  draft: StudioTemplateDraft;
  layout: TemplateSlideLayoutMeta & { structureNotes?: string; referenceExcerpt?: string };
  slideIndex: number;
  totalLayouts: number;
  availableAssets?: string[];
  extraInstruction?: string;
  cacheKey?: string;
  onUsage?: (usage: StudioTokenUsage) => void;
  signal?: AbortSignal;
}): Promise<string> {
  const model = activeCardModel();
  const pad = String(params.slideIndex + 1).padStart(2, '0');
  const assetsLine =
    params.availableAssets && params.availableAssets.length > 0
      ? `\n- 可复用的通用背景/装饰素材（仅可作为装饰底图，勿滥用）：${params.availableAssets.join('、')}`
      : '';

  // Static prefix stays byte-identical across all 10-14 layouts in a batch for warm KV caching!
  const staticPrefix = `## 模板基本信息
- 模板名称：${params.draft.name}
- 一句话气质：${params.draft.vibe}
- 适合场合：${params.draft.suitableFor}
- 核心色板：主色 ${params.draft.accentColor}｜底色 ${params.draft.pageBg}｜色板 ${(params.draft.palette || []).join(' / ')}
- 风格 DNA 摘要：${params.draft.dnaSummary}${assetsLine}

## 完整设计系统规范（style.md）
${params.draft.styleMd || '（请严格依据上方色板、气质与标准页框保持高度一致）'}

## 标准内容页外框（shell.html，普通内容版式必须严格沿用此外框并在 <!-- CONTENT_AREA --> 内编排组件）
\`\`\`html
${params.draft.shellHtml || '（按本风格色板与规范构造统一页眉、页脚与 1920×1080 安全边距）'}
\`\`\``;

  const refBlock = params.layout.referenceExcerpt?.trim()
    ? `\n\n## 源文档对应页面结构/视觉参考（请保留视觉基因，彻底脱敏替换业务文案）\n${params.layout.referenceExcerpt.trim().slice(0, 5000)}`
    : '';
  const extraBlock = params.extraInstruction?.trim()
    ? `\n\n## 用户补充要求\n${params.extraInstruction.trim()}`
    : '';

  const dynamicSuffix = `## 当前要制作的第 ${params.slideIndex + 1} / ${params.totalLayouts} 个模板版式
- 版式 ID（\`data-layout\`）：\`${params.layout.id}\`
- 中文名（\`data-label\` 写为 \`L${pad} ${params.layout.name}\`）：${params.layout.name}
- 适用用途：${params.layout.usage}
- 内容容量约定：${params.layout.capacity}
- 配图位约定：${params.layout.images || '无'}
- 详细构图与组件说明：${params.layout.structureNotes || params.layout.usage}${refBlock}${extraBlock}

请输出该版式的完整 \`<section data-label="L${pad} ${params.layout.name}" data-layout="${params.layout.id}" style="...">...</section>\`。`;

  const tplOpts = {
    signal: params.signal,
    cacheKey: params.cacheKey ?? `aside-tpl:${params.draft.styleId || params.draft.name}`,
    minChars: BATCH_GEMINI_EXPLICIT_CACHE_MIN_CHARS,
    onUsage: params.onUsage,
  };
  let res = await generateStudioJson<{ sectionHtml: string }>(
    model,
    withOutputLanguage(TEMPLATE_LAYOUT_SYSTEM_PROMPT),
    { staticPrefix, dynamicSuffix },
    TEMPLATE_LAYOUT_SCHEMA,
    tplOpts,
  );
  let html = cleanSectionHtml(res.sectionHtml, '');
  const defects = detectGeneratedSlideDefects(res.sectionHtml, html, { isTemplate: true });
  if (defects.length > 0 && !params.signal?.aborted) {
    const correctiveSuffix = `${dynamicSuffix}\n\n## 【结构校验重试提醒】\n你上一版输出存在以下问题：${defects.join('；')}。请重新输出完整闭合的 \`<section data-label="L${pad} ${params.layout.name}" data-layout="${params.layout.id}" style="...">...</section>\`，并确保替换掉 \`<!-- CONTENT_AREA -->\`。`;
    try {
      res = await generateStudioJson<{ sectionHtml: string }>(
        model,
        withOutputLanguage(TEMPLATE_LAYOUT_SYSTEM_PROMPT),
        { staticPrefix, dynamicSuffix: correctiveSuffix },
        TEMPLATE_LAYOUT_SCHEMA,
        tplOpts,
      );
      const retryHtml = cleanSectionHtml(res.sectionHtml, '');
      if (retryHtml) html = retryHtml;
    } catch (retryErr) {
      if (params.signal?.aborted || (retryErr instanceof Error && retryErr.name === 'AbortError')) {
        throw retryErr;
      }
    }
  }
  if (!html) throw new Error(tr('模型未返回有效的模板版式'));
  return html;
}
