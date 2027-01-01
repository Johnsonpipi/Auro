import { tr } from './i18n';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import * as path from 'node:path';
import {
  assetBlobAbsPath,
  isValidAssetKind,
  isValidLogoVariant,
  normalizeAssetTags,
  normalizeLockedFields,
  readAssetAiCacheSemanticMeta,
  sanitizeAssetAiSemanticMeta,
  writeAssetAiCacheSemanticMeta,
} from './asset-store';
import { generateJson, LlmError, type GenerateOptions, type Part } from './llm';
import { isLocalEndpoint } from './llm-json';
import { activeCardModel, assetAutoTagEnabled, llmApiKey, llmSettings } from './settings';
import { sampleImageBufferForVision } from './studio-media-inspect';
import type {
  AssetAiSemanticMeta,
  AssetAiSource,
  AssetKind,
  AssetLockedField,
  LibraryAssetRecord,
  LogoVariant,
} from './types';

export const MAX_SVG_TEXT_PROMPT_BYTES = 4096;
export const VISION_EDGE_LOGO_ICON_PX = 512;
export const VISION_EDGE_GENERAL_PX = 768;

const SAFE_VISION_MIMES: ReadonlySet<string> = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
]);

const str = (description: string) => ({ type: 'STRING', description });
const bool = (description: string) => ({ type: 'BOOLEAN', description });

export const ASSET_SEMANTIC_SCHEMA = {
  type: 'OBJECT',
  properties: {
    summaryZh: str('≤48字简洁中文画面与演示用途描述'),
    summaryEn: str('≤18 words concise English retrieval description'),
    suggestedKind: {
      type: 'STRING',
      enum: ['logo', 'icon', 'product', 'photo', 'illustration'],
      description: '建议资产分类：logo(品牌标识) | icon(图标) | product(产品界面/硬件图) | photo(实景照片) | illustration(概念插画/架构图)',
    },
    isUiScreenshot: bool('是否为软件界面/网页/仪表盘截图'),
    suggestedLogoVariant: {
      type: 'STRING',
      enum: ['default', 'light-bg', 'dark-bg', 'mark', ''],
      description: '仅当 suggestedKind 为 logo 时填写适用底色变体，非 logo 留空字符串',
    },
    suggestedTags: {
      type: 'ARRAY',
      items: str('中英文业务同义检索词（2~16字）'),
      description: '4~10 个高质量中英文双语检索标签（含业务同义词）',
    },
    hasEmbeddedText: bool('画面中是否包含需要完整保留不被裁切的可读文字'),
    recommendedBg: {
      type: 'STRING',
      enum: ['light', 'dark', 'any'],
      description: '建议放置的幻灯片底色明暗：light(浅底) | dark(深底) | any(皆宜)',
    },
  },
  required: [
    'summaryZh',
    'summaryEn',
    'suggestedKind',
    'isUiScreenshot',
    'suggestedTags',
    'hasEmbeddedText',
    'recommendedBg',
  ],
};

const VISION_SEMANTIC_SYSTEM_PROMPT = `你是企业级 PPT 视觉资源库语义标注引擎。
请根据提供的素材图像与基础元数据，输出结构化 JSON，供后续演示文稿制作按需检索与智能复用。
要求：
1. \`summaryZh\` 不超过 48 字，突出画面主体与适用 PPT 场景；\`summaryEn\` 不超过 18 个英文词。
2. \`suggestedTags\` 提供 4～10 个高质量中英文双语同义业务标签（避免泛词如“图片/素材/文件”）。
3. 准确判断 \`suggestedKind\`（logo/icon/product/photo/illustration）、\`isUiScreenshot\`、\`hasEmbeddedText\` 及 \`recommendedBg\`（light/dark/any）。
4. 仅当确认为品牌 Logo 时填写 \`suggestedLogoVariant\`（default/light-bg/dark-bg/mark），否则返回空字符串。`;

const SVG_TEXT_SEMANTIC_SYSTEM_PROMPT = `你是企业级 PPT 矢量图标与品牌素材语义标注引擎。
你将收到经过安全净化且截断的 SVG 源码、SVG 内嵌元标签与基础格式元数据（零视觉 Token 模式）。
请仅基于 SVG 图形内容推断图形含义，输出结构化 JSON：
1. \`summaryZh\` ≤48 字描述图形主体与适用 PPT 板块；\`summaryEn\` ≤18 words。
2. \`suggestedTags\` 输出 4～10 个中英文双语业务同义词标签（例如盾牌→安全/防护/合规/security/shield）。
3. 准确判断 \`suggestedKind\`、\`hasEmbeddedText\`、\`recommendedBg\`，非 Logo 时 \`suggestedLogoVariant\` 留空。`;

const FILENAME_TEXT_SEMANTIC_SYSTEM_PROMPT = `你是企业级 PPT 资源库语义扩词标注器（纯文本降级模式，无图像输入）。
请严格基于原始文件名与尺寸/透明底等基础元数据，补全合理的中文与英文检索标签，严禁编造未出现的具体画面细节。
输出结构化 JSON：
1. \`summaryZh\` 简述可从文件名推断的用途；\`summaryEn\` 简短英文对应词。
2. \`suggestedTags\` 输出 4～10 个中英文同义检索词，提升后续 PPT 搜索命中率。`;

export interface AssetVisionRuntimeConfig {
  enabled: boolean;
  hasTextModel: boolean;
  visionEnabled: boolean;
  model: string;
}

export type AssetVisionLlmRunner = (input: {
  mode: 'vision' | 'svg-text' | 'filename-text';
  model: string;
  systemPrompt: string;
  parts: Part[];
  schema: object;
  signal?: AbortSignal;
}) => Promise<Record<string, unknown>>;

export interface AnalyzeAssetSemanticsOptions {
  record: LibraryAssetRecord;
  blobPath?: string;
  /** @deprecated Ignored to prevent cross-scope semantic cache leakage. */
  wikiName?: string;
  config?: AssetVisionRuntimeConfig;
  llmRunner?: AssetVisionLlmRunner;
  force?: boolean;
  signal?: AbortSignal;
  /** When false, caller persists shareable semantic metadata into ai-cache under store lock (default true). */
  persistCache?: boolean;
}

export interface AnalyzeAssetSemanticsResult {
  status: 'done' | 'idle' | 'failed';
  meta: AssetAiSemanticMeta | null;
  cached: boolean;
  /** True iff derived purely from sha256-intrinsic content signals and safe to cache/broadcast across records. */
  shareable: boolean;
  reason?: string;
}

export function resolveDefaultVisionRuntimeConfig(): AssetVisionRuntimeConfig {
  const autoEnabled = assetAutoTagEnabled();
  const cfg = llmSettings();
  const key = llmApiKey().trim();
  const hasModel = Boolean(key) || (cfg.provider === 'openai' && isLocalEndpoint(cfg.baseUrl));
  return {
    enabled: autoEnabled,
    hasTextModel: hasModel,
    visionEnabled: hasModel && Boolean(cfg.vision),
    model: activeCardModel(),
  };
}

function defaultLlmRunner(input: Parameters<AssetVisionLlmRunner>[0]): Promise<Record<string, unknown>> {
  // Hard invariant: never send image/svg+xml inlineData to any Vision endpoint.
  for (const part of input.parts) {
    if ('inlineData' in part && part.inlineData.mimeType.toLowerCase().includes('svg')) {
      throw new Error(tr('安全防线拦截：禁止向 Vision API 发送 image/svg+xml 载荷'));
    }
  }
  const opts: GenerateOptions = {
    signal: input.signal,
    temperature: 0.15,
    fast: true,
  };
  return generateJson<Record<string, unknown>>(
    input.model,
    input.systemPrompt,
    input.parts,
    input.schema,
    opts,
  );
}

// ── Filename & SVG metadata extraction helpers ────────────────────────────────

const MEANINGLESS_FILENAME_RE =
  /^(?:img|dsc|pxl|mvimg|vid|photo|image|pic|picture|screen\s*shot|screenshot|snip|capture|clipboard[-_]?asset|paste|pasted|unnamed|untitled|asset|file|wechat|mmexport|wx_camera|qq图片|微信图片|截屏|屏幕截图|未命名|新建图片)[-_.\s0-9a-f]*$/i;

const PURE_TIMESTAMP_OR_HASH_RE = /^(?:[0-9_\-.\s]+|[0-9a-f]{8,64}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

export function isMeaninglessFilename(fileName: string): boolean {
  const base = path.basename(String(fileName || '').trim());
  const stem = base.replace(/\.(?:png|jpe?g|webp|gif|avif|svg)$/i, '').trim();
  if (!stem || stem.length <= 1) return true;
  if (PURE_TIMESTAMP_OR_HASH_RE.test(stem)) return true;
  if (MEANINGLESS_FILENAME_RE.test(stem)) return true;
  // Also catch "截屏2026-12-30 10.20.30" or "Screenshot 2026-12-30 at 10.20"
  const strippedDate = stem
    .replace(/\b20\d{2}[-_./年]?\d{1,2}[-_./月]?\d{1,2}(?:日)?/g, '')
    .replace(/\b\d{1,2}[:._时分秒]\d{1,2}(?:[:._分]\d{1,2})?/g, '')
    .replace(/\b(?:at|am|pm|上午|下午)\b/gi, '')
    .replace(/[-_.\s()（）]+/g, '')
    .trim();
  if (!strippedDate) return true;
  if (MEANINGLESS_FILENAME_RE.test(strippedDate) || PURE_TIMESTAMP_OR_HASH_RE.test(strippedDate)) {
    return true;
  }
  return false;
}

export function extractSvgMetadataText(svgSource: string): {
  title?: string;
  desc?: string;
  ariaLabel?: string;
  truncatedSvg: string;
} {
  const raw = String(svgSource || '');
  const titleMatch = raw.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const descMatch = raw.match(/<desc\b[^>]*>([\s\S]*?)<\/desc>/i);
  const ariaMatch = raw.match(/\baria-label\s*=\s*(?:"([^"]{1,120})"|'([^']{1,120})')/i);
  const cleanText = (s?: string) => (s ? s.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim().slice(0, 120) : undefined);

  // Truncate UTF-8 SVG source cleanly to MAX_SVG_TEXT_PROMPT_BYTES (4KB)
  const buf = Buffer.from(raw, 'utf8');
  const truncatedSvg =
    buf.length <= MAX_SVG_TEXT_PROMPT_BYTES
      ? raw
      : `${buf.subarray(0, MAX_SVG_TEXT_PROMPT_BYTES).toString('utf8').replace(/\uFFFD+$/, '')}\n<!-- truncated -->`;

  return {
    title: cleanText(titleMatch?.[1]),
    desc: cleanText(descMatch?.[1]),
    ariaLabel: cleanText(ariaMatch?.[1] || ariaMatch?.[2]),
    truncatedSvg,
  };
}

const HEURISTIC_SYNONYMS: Record<string, string[]> = {
  logo: ['品牌', '标识', 'Logo', 'brand'],
  brand: ['品牌', '标识', 'brand'],
  shield: ['安全', '防护', '合规', 'shield', 'security'],
  security: ['安全', '防护', '合规', 'security'],
  lock: ['安全', '加密', '权限', 'lock', 'security'],
  cloud: ['云端', '云服务', '部署', 'cloud'],
  server: ['服务器', '基础设施', '私有化', 'server'],
  database: ['数据库', '存储', '数据', 'database'],
  db: ['数据库', '数据', 'database'],
  chart: ['图表', '数据', '趋势', 'chart', 'analytics'],
  analytics: ['数据分析', '指标', 'analytics'],
  dashboard: ['工作台', '仪表盘', '产品界面', 'dashboard'],
  console: ['控制台', '工作台', 'console'],
  workflow: ['流程', '工作流', '自动化', 'workflow'],
  flow: ['流程', '架构', 'flow'],
  arch: ['架构', '系统架构', 'architecture'],
  architecture: ['架构', '系统架构', 'architecture'],
  ai: ['人工智能', '智能体', 'AI', 'intelligent'],
  robot: ['智能体', '自动化', 'AI', 'agent'],
  spark: ['智能', '创新', 'AI'],
  rocket: ['增长', '加速', '上线', 'rocket', 'launch'],
  growth: ['增长', '趋势', 'growth'],
  team: ['团队', '协作', '组织', 'team'],
  user: ['用户', '客户', '角色', 'user'],
  medical: ['医疗', '健康', '医院', 'medical'],
  hospital: ['医院', '医疗', 'hospital'],
  finance: ['金融', '财务', '风控', 'finance'],
  doc: ['文档', '资料', '知识库', 'document'],
  search: ['搜索', '检索', 'search'],
  setting: ['设置', '配置', 'settings'],
  settings: ['设置', '配置', 'settings'],
  alert: ['告警', '监控', '风险', 'alert'],
  check: ['合规', '通过', '验收', 'check'],
  speed: ['性能', '高效', '提速', 'performance'],
  fast: ['高效', '提速', 'performance'],
  dark: ['深底', '反白', 'dark'],
  white: ['反白', '浅色', 'white'],
  light: ['浅底', 'light'],
};

const NOISE_TOKENS = new Set([
  'img',
  'image',
  'pic',
  'photo',
  'icon',
  'icons',
  'svg',
  'png',
  'jpg',
  'jpeg',
  'webp',
  'gif',
  'avif',
  'asset',
  'assets',
  'file',
  'copy',
  'final',
  'new',
  'v1',
  'v2',
  'v3',
  '2x',
  '3x',
  'line',
  'fill',
  'outline',
  'solid',
]);

function extractSemanticTokens(text: string): string[] {
  const spaced = text
    .replace(/\.(?:png|jpe?g|webp|gif|avif|svg)$/i, '')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/[\-_./\\()（）[\]【】,:;]+/g, ' ');
  const rawTokens = spaced.match(/[\u4e00-\u9fa5]{2,12}|[a-zA-Z]{2,24}/g) ?? [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawTokens) {
    const lower = raw.toLowerCase();
    if (NOISE_TOKENS.has(lower) || seen.has(lower)) continue;
    seen.add(lower);
    out.push(raw);
  }
  return out;
}

export function buildHeuristicSemanticMeta(
  record: LibraryAssetRecord,
  opts?: {
    /** @deprecated Ignored to prevent cross-scope semantic cache leakage. */
    wikiName?: string;
    svgInfo?: { title?: string; desc?: string; ariaLabel?: string };
    /** When true, derive solely from sha256-intrinsic embedded SVG text (never originalFileName or record metadata). */
    intrinsicOnly?: boolean;
  },
): AssetAiSemanticMeta | null {
  const intrinsicOnly = Boolean(opts?.intrinsicOnly);
  const svgHints = [opts?.svgInfo?.title, opts?.svgInfo?.ariaLabel, opts?.svgInfo?.desc]
    .filter(Boolean)
    .join(' ');
  const nameText =
    !intrinsicOnly && !isMeaninglessFilename(record.originalFileName)
      ? record.originalFileName
      : '';
  // Strictly exclude wikiName, record.description, record.tags, and record.name from semantic summaries.
  const combinedSource = [svgHints, nameText].filter(Boolean).join(' ');
  const tokens = extractSemanticTokens(combinedSource);

  if (tokens.length === 0) {
    return null;
  }

  const expanded: string[] = [];
  for (const tok of tokens) {
    expanded.push(tok);
    const syns = HEURISTIC_SYNONYMS[tok.toLowerCase()];
    if (syns) expanded.push(...syns);
  }

  const effectiveKind: AssetKind = intrinsicOnly
    ? record.ext === 'svg'
      ? /logo|brand|品牌|商标|台标|院徽/i.test(svgHints)
        ? 'logo'
        : 'icon'
      : 'photo'
    : record.kind;

  const kindTagMap: Record<AssetKind, string[]> = {
    logo: ['Logo', '品牌'],
    icon: ['图标', 'icon'],
    product: ['产品', 'product'],
    photo: ['照片', 'photo'],
    illustration: ['插画', 'illustration'],
  };
  expanded.push(...kindTagMap[effectiveKind]);
  const suggestedTags = normalizeAssetTags(expanded).slice(0, 10);

  const labelTokens = tokens.slice(0, 4).join(' / ');
  const kindLabelZh: Record<AssetKind, string> = {
    logo: '品牌 Logo',
    icon: '矢量/业务图标',
    product: '产品素材',
    photo: '实景图片',
    illustration: '示意图/插画',
  };
  const summaryZh = `${kindLabelZh[effectiveKind]}：${labelTokens}`.slice(0, 48);
  const summaryEn = `${effectiveKind}: ${tokens.slice(0, 5).join(' ')}`.slice(0, 100);
  const isUiScreenshot =
    !intrinsicOnly &&
    effectiveKind === 'product' &&
    /dashboard|console|screen|ui|interface|工作台|界面|截图|看板|系统/i.test(combinedSource);

  return {
    schemaVersion: 1,
    contentHash: record.sha256,
    analyzedAt: new Date().toISOString(),
    source: 'heuristic',
    summaryZh,
    summaryEn,
    suggestedKind: effectiveKind,
    isUiScreenshot,
    ...(!intrinsicOnly && effectiveKind === 'logo' && record.logoVariant
      ? { suggestedLogoVariant: record.logoVariant }
      : {}),
    suggestedTags,
    hasEmbeddedText: Boolean(record.svgMeta?.hasText) || isUiScreenshot,
    recommendedBg: record.pixelMeta?.recommendedBg ?? 'any',
  };
}

const DEFAULT_KIND_SUMMARY_ZH: Record<AssetKind, string> = {
  logo: '品牌 Logo 素材',
  icon: '矢量/业务图标素材',
  product: '产品视觉素材',
  photo: '实景图片素材',
  illustration: '示意图/插画素材',
};

function normalizeLlmSemanticOutput(
  raw: Record<string, unknown>,
  record: LibraryAssetRecord,
  source: AssetAiSource,
  shareable: boolean,
): AssetAiSemanticMeta {
  const fallbackKind: AssetKind = shareable
    ? record.ext === 'svg'
      ? 'icon'
      : 'photo'
    : record.kind;
  const suggestedKind: AssetKind = isValidAssetKind(raw.suggestedKind)
    ? raw.suggestedKind
    : fallbackKind;
  const rawVariant = typeof raw.suggestedLogoVariant === 'string' ? raw.suggestedLogoVariant.trim() : '';
  const suggestedLogoVariant: LogoVariant | undefined =
    suggestedKind === 'logo' && isValidLogoVariant(rawVariant) ? rawVariant : undefined;
  const recommendedBg: AssetAiSemanticMeta['recommendedBg'] =
    raw.recommendedBg === 'light' || raw.recommendedBg === 'dark' || raw.recommendedBg === 'any'
      ? raw.recommendedBg
      : record.pixelMeta?.recommendedBg ?? 'any';

  const summaryZh =
    typeof raw.summaryZh === 'string' ? raw.summaryZh.replace(/\s+/g, ' ').trim().slice(0, 60) : '';
  const summaryEn =
    typeof raw.summaryEn === 'string' ? raw.summaryEn.replace(/\s+/g, ' ').trim().slice(0, 120) : '';
  const suggestedTags = normalizeAssetTags(raw.suggestedTags).slice(0, 10);

  return {
    schemaVersion: 1,
    contentHash: record.sha256,
    analyzedAt: new Date().toISOString(),
    source,
    summaryZh: summaryZh || DEFAULT_KIND_SUMMARY_ZH[suggestedKind],
    summaryEn: summaryEn || `${suggestedKind} ${record.ext} asset`,
    suggestedKind,
    isUiScreenshot: Boolean(raw.isUiScreenshot),
    ...(suggestedLogoVariant ? { suggestedLogoVariant } : {}),
    suggestedTags,
    hasEmbeddedText: Boolean(raw.hasEmbeddedText),
    recommendedBg,
  };
}

function isVisionRejectedError(err: unknown): boolean {
  if (err instanceof LlmError && (err.status === 400 || err.status === 415 || err.status === 422)) {
    return /image|vision|multimodal|inline_data|image_url|media|unsupported/i.test(err.message);
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /does not support image|vision.*not supported|unsupported.*image_url|multimodal/i.test(msg);
}

/**
 * Pure User-Wins merger: applies AI semantic metadata onto a record while strictly
 * respecting `record.lockedFields` and never clobbering user-authored name, tags, or description.
 */
export function applyAiSemanticMetaToRecord(
  record: LibraryAssetRecord,
  meta: AssetAiSemanticMeta,
): LibraryAssetRecord {
  const locked = new Set<AssetLockedField>(normalizeLockedFields(record.lockedFields));
  const next: LibraryAssetRecord = {
    ...record,
    tags: [...record.tags],
    ...(record.lockedFields ? { lockedFields: normalizeLockedFields(record.lockedFields) } : {}),
    ...(record.pixelMeta ? { pixelMeta: { ...record.pixelMeta } } : {}),
    ...(record.svgMeta ? { svgMeta: { ...record.svgMeta } } : {}),
    aiMeta: { ...meta, suggestedTags: [...meta.suggestedTags] },
    aiStatus: 'done',
  };

  // AI description stays in `aiDescription` (never overwrites user `description`).
  if (meta.summaryZh) {
    next.aiDescription = meta.summaryZh.slice(0, 500);
  } else if (meta.summaryEn && !next.aiDescription) {
    next.aiDescription = meta.summaryEn.slice(0, 500);
  }

  // `name`, `description`, `tags`, `iconColorMode` are strictly user-owned;
  // AI suggested tags live in `aiMeta.suggestedTags` (exposed as `AssetSummary.aiTags`).

  // Update `kind` only when unlocked and safe (never reclassify an active brand-default logo).
  if (
    !locked.has('kind') &&
    !next.isBrandDefault &&
    isValidAssetKind(meta.suggestedKind) &&
    meta.suggestedKind !== next.kind
  ) {
    const canReclassifyLogo = next.kind !== 'logo' || meta.source === 'vision';
    if (canReclassifyLogo) {
      next.kind = meta.suggestedKind;
      if (next.kind !== 'logo') {
        delete next.logoVariant;
      } else if (!locked.has('logoVariant') && !next.logoVariant) {
        next.logoVariant = meta.suggestedLogoVariant ?? 'default';
      }
    }
  }

  // Update `logoVariant` only when asset is a non-default logo and field is unlocked.
  if (
    next.kind === 'logo' &&
    !locked.has('logoVariant') &&
    !next.isBrandDefault &&
    meta.suggestedLogoVariant &&
    isValidLogoVariant(meta.suggestedLogoVariant)
  ) {
    next.logoVariant = meta.suggestedLogoVariant;
  }

  // Refine pixelMeta.recommendedBg only when Tier 0 left it ambiguous ('any').
  if (
    next.pixelMeta &&
    next.pixelMeta.recommendedBg === 'any' &&
    (meta.recommendedBg === 'light' || meta.recommendedBg === 'dark')
  ) {
    next.pixelMeta = {
      ...next.pixelMeta,
      recommendedBg: meta.recommendedBg,
    };
  }

  return next;
}

/**
 * Three-tier adaptive semantic analysis for a single asset:
 * 1. SVG: sanitized SVG source (<=4KB) + embedded <title>/<desc>/aria-label + intrinsic format metadata -> text JSON model (zero vision tokens, NEVER image/svg+xml).
 * 2. Raster bitmap with Vision available: downsampled via `sampleImageBufferForVision` (512px logo/icon, 768px general) + intrinsic format metadata -> Vision JSON model.
 * 3. No Vision / text-only / no API key / error fallback: originalFileName + intrinsic Tier 0 metadata -> per-record non-shareable text/heuristic fallback (NEVER written to global ai-cache or broadcast across records).
 *
 * Security invariant: shared sha256 semantic analysis NEVER includes private/mutable record or project context
 * (wikiName, description, tags, name, or mutable originalFileName).
 */
export async function analyzeAssetSemantics(
  opts: AnalyzeAssetSemanticsOptions,
): Promise<AnalyzeAssetSemanticsResult> {
  const { record, force = false, signal } = opts;
  signal?.throwIfAborted();

  // 0. Check sha256-deduped disk cache first (unless force refresh)
  if (!force) {
    const cached = await readAssetAiCacheSemanticMeta(record.sha256).catch(() => null);
    if (
      cached &&
      (cached.contentHash === record.sha256 || cached.contentHash === record.sha256.slice(0, 16))
    ) {
      return { status: 'done', meta: cached, cached: true, shareable: true };
    }
  }

  const blobPath = opts.blobPath ?? assetBlobAbsPath(record.sha256, record.ext);
  if (!existsSync(blobPath)) {
    return { status: 'failed', meta: null, cached: false, shareable: true, reason: tr('素材原始文件缺失') };
  }

  const cfg = opts.config ?? resolveDefaultVisionRuntimeConfig();
  const runner = opts.llmRunner ?? defaultLlmRunner;
  // Pure sha256-intrinsic Tier 0 metadata only (zero wikiName/description/tags/name/originalFileName)
  const intrinsicTier0Lines = [
    `格式：${record.ext.toUpperCase()} (${record.mime})`,
    record.width && record.height ? `尺寸：${record.width}×${record.height}` : '',
    record.pixelMeta
      ? `底色与方向：${record.pixelMeta.backgroundType} / ${record.pixelMeta.orientation} / 推荐底色=${record.pixelMeta.recommendedBg}`
      : '',
  ]
    .filter(Boolean)
    .join('\n');

  const finalizeMeta = async (
    meta: AssetAiSemanticMeta,
    shareable: boolean,
  ): Promise<AnalyzeAssetSemanticsResult> => {
    signal?.throwIfAborted();
    const sanitized = sanitizeAssetAiSemanticMeta(meta) ?? meta;
    if (shareable && opts.persistCache !== false) {
      await writeAssetAiCacheSemanticMeta(record.sha256, sanitized).catch((err) => {
        console.warn('[assets:vision] failed to persist semantic cache:', err);
      });
    }
    return { status: 'done', meta: sanitized, cached: false, shareable };
  };

  // Strategy 1: SVG -> always use text JSON mode with truncated SVG source (<=4KB), NEVER image/svg+xml!
  if (record.ext === 'svg') {
    const svgRaw = await readFile(blobPath, 'utf8').catch(() => '');
    const svgInfo = extractSvgMetadataText(svgRaw);
    const svgMetaHints = [
      svgInfo.title ? `SVG <title>：${svgInfo.title}` : '',
      svgInfo.ariaLabel ? `SVG aria-label：${svgInfo.ariaLabel}` : '',
      svgInfo.desc ? `SVG <desc>：${svgInfo.desc}` : '',
      record.svgMeta
        ? `SVG 属性：${record.svgMeta.isMonochrome ? '单色' : '多色'} / ${record.svgMeta.isSimpleVector ? '简洁矢量' : '复杂矢量'}${record.svgMeta.viewBox ? ` / viewBox=${record.svgMeta.viewBox}` : ''}`
        : '',
    ]
      .filter(Boolean)
      .join('\n');

    if (cfg.hasTextModel && cfg.model) {
      try {
        const promptText = [
          intrinsicTier0Lines,
          svgMetaHints,
          '以下为净化后 SVG 源码（上限 4KB）：',
          '```xml',
          svgInfo.truncatedSvg,
          '```',
        ]
          .filter(Boolean)
          .join('\n');

        const raw = await runner({
          mode: 'svg-text',
          model: cfg.model,
          systemPrompt: SVG_TEXT_SEMANTIC_SYSTEM_PROMPT,
          parts: [{ text: promptText }],
          schema: ASSET_SEMANTIC_SCHEMA,
          signal,
        });
        signal?.throwIfAborted();
        const meta = normalizeLlmSemanticOutput(raw, record, 'svg-text', true);
        return finalizeMeta(meta, true);
      } catch (err) {
        if (signal?.aborted) throw err;
        console.warn('[assets:vision] svg-text model failed, falling back to heuristic:', err);
      }
    }

    // First try content-intrinsic SVG heuristic (<title>/<desc>/aria-label) -> shareable
    const intrinsicHeuristic = buildHeuristicSemanticMeta(record, { svgInfo, intrinsicOnly: true });
    if (intrinsicHeuristic) {
      return finalizeMeta(intrinsicHeuristic, true);
    }
    // Otherwise degrade to non-shareable originalFileName heuristic (never cached globally or broadcast)
    const filenameHeuristic = buildHeuristicSemanticMeta(record, { svgInfo, intrinsicOnly: false });
    if (filenameHeuristic) {
      return finalizeMeta(filenameHeuristic, false);
    }
    return {
      status: 'idle',
      meta: null,
      cached: false,
      shareable: false,
      reason: tr('无可用文本模型且缺少语义文件名线索'),
    };
  }

  // Strategy 2: Raster bitmap with Vision available
  let visionRejected = false;
  if (cfg.visionEnabled && cfg.model) {
    try {
      const buf = await readFile(blobPath);
      const maxEdge = record.kind === 'logo' || record.kind === 'icon'
        ? VISION_EDGE_LOGO_ICON_PX
        : VISION_EDGE_GENERAL_PX;
      const sampled = sampleImageBufferForVision(buf, `asset.${record.ext}`, maxEdge);
      // Guard: for AVIF without nativeImage transcoding, sampleImageBufferForVision may return raw AVIF bytes.
      const isUntranscodedAvif =
        record.ext === 'avif' &&
        sampled.frame &&
        Buffer.from(sampled.frame.base64.slice(0, 32), 'base64').toString('ascii', 4, 8) === 'ftyp';

      if (
        sampled.frame &&
        SAFE_VISION_MIMES.has(sampled.frame.mimeType) &&
        !isUntranscodedAvif
      ) {
        const raw = await runner({
          mode: 'vision',
          model: cfg.model,
          systemPrompt: VISION_SEMANTIC_SYSTEM_PROMPT,
          parts: [
            { text: intrinsicTier0Lines },
            {
              inlineData: {
                mimeType: sampled.frame.mimeType,
                data: sampled.frame.base64,
              },
            },
          ],
          schema: ASSET_SEMANTIC_SCHEMA,
          signal,
        });
        signal?.throwIfAborted();
        const meta = normalizeLlmSemanticOutput(raw, record, 'vision', true);
        return finalizeMeta(meta, true);
      }
    } catch (err) {
      if (signal?.aborted) throw err;
      if (isVisionRejectedError(err)) {
        visionRejected = true;
        console.warn('[assets:vision] model rejected image input, falling back to text/heuristic');
      } else {
        console.warn('[assets:vision] vision analysis failed, falling back safely:', err);
        const heuristic = buildHeuristicSemanticMeta(record, { intrinsicOnly: false });
        if (heuristic) {
          return finalizeMeta(heuristic, false);
        }
        return {
          status: 'idle',
          meta: null,
          cached: false,
          shareable: false,
          reason: tr('视觉标注异常，已回退基础元数据'),
        };
      }
    }
  }

  // Strategy 3: Non-shareable text-only originalFileName + intrinsic Tier 0 fallback
  // (NEVER uses wikiName/description/tags/name, NEVER writes global ai-cache, NEVER broadcasts across records)
  const hasMeaningfulCues = !isMeaninglessFilename(record.originalFileName);

  if ((cfg.hasTextModel || visionRejected) && cfg.model && hasMeaningfulCues) {
    try {
      const filenamePromptText = [
        `文件名：${record.originalFileName}`,
        intrinsicTier0Lines,
      ]
        .filter(Boolean)
        .join('\n');
      const raw = await runner({
        mode: 'filename-text',
        model: cfg.model,
        systemPrompt: FILENAME_TEXT_SEMANTIC_SYSTEM_PROMPT,
        parts: [{ text: filenamePromptText }],
        schema: ASSET_SEMANTIC_SCHEMA,
        signal,
      });
      signal?.throwIfAborted();
      const meta = normalizeLlmSemanticOutput(raw, record, 'filename-text', false);
      return finalizeMeta(meta, false);
    } catch (err) {
      if (signal?.aborted) throw err;
      console.warn('[assets:vision] filename-text fallback failed, degrading to heuristic/idle:', err);
    }
  }

  // Pure non-shareable filename heuristic fallback (or idle when filename has zero semantic signal like IMG_2041.png)
  const heuristic = buildHeuristicSemanticMeta(record, { intrinsicOnly: false });
  if (heuristic) {
    return finalizeMeta(heuristic, false);
  }
  return {
    status: 'idle',
    meta: null,
    cached: false,
    shareable: false,
    reason: tr('未开启视觉模型且文件名无语义线索，保留 Tier 0 元数据'),
  };
}

// ── Serial Low-Priority Background Queue (concurrency = 1, sha256 deduped) ────

export type VisionJobOrigin = 'auto' | 'manual';

export interface AssetVisionQueueCallbacks {
  getRecord: (assetId: string) => LibraryAssetRecord | null;
  getAllRecordsWithSha?: (sha256: string) => LibraryAssetRecord[];
  /** @deprecated Ignored to prevent cross-scope semantic cache leakage. */
  resolveWikiName?: (wikiId?: string | null) => string | undefined;
  getConfig: () => AssetVisionRuntimeConfig;
  llmRunner?: AssetVisionLlmRunner;
  onStatusChange?: (
    assetIds: string[],
    status: 'pending' | 'idle' | 'failed',
    opts?: { expectedSha?: string; onlyIfPending?: boolean; skipDone?: boolean },
  ) => Promise<void> | void;
  onSemanticMetaReady: (
    sha256: string,
    meta: AssetAiSemanticMeta,
    targetAssetIds: string[],
    opts?: { shareable: boolean; persistCache: boolean; resetPendingIds?: string[] },
  ) => Promise<void>;
  onQueueBusyChange?: (pendingCount: number) => void;
}

interface QueuedVisionJob {
  assetId: string;
  force: boolean;
  origin: VisionJobOrigin;
  readonly sha256: string;
  cancelled?: boolean;
  targetIds?: string[];
  coalescedJobs?: Map<string, QueuedVisionJob>;
  waiters: Array<() => void>;
}

export class AssetVisionQueue {
  private readonly cb: AssetVisionQueueCallbacks;
  private queue: QueuedVisionJob[] = [];
  private activeJob: QueuedVisionJob | null = null;
  private activeAbort: AbortController | null = null;
  private stopped = false;
  private idleWaiters: Array<() => void> = [];

  constructor(callbacks: AssetVisionQueueCallbacks) {
    this.cb = callbacks;
  }

  isBusy(): boolean {
    return this.activeJob !== null || this.queue.length > 0;
  }

  pendingCount(): number {
    return (this.activeJob ? 1 : 0) + this.queue.length;
  }

  /**
   * Enqueues one or more asset IDs for serial analysis (deduplicating queued asset IDs & sharing sha256 cache).
   * Returns a Promise that resolves once all enqueued IDs in this batch have finished processing.
   */
  enqueue(
    assetIds: string[],
    opts?: { force?: boolean; origin?: VisionJobOrigin },
  ): Promise<void> {
    if (this.stopped) return Promise.resolve();
    const force = Boolean(opts?.force);
    const origin: VisionJobOrigin = opts?.origin ?? 'manual';
    const uniqueIds = [...new Set((assetIds ?? []).filter((id) => typeof id === 'string' && id.trim()))];
    if (uniqueIds.length === 0) return Promise.resolve();

    const batchPromises: Promise<void>[] = [];
    for (const assetId of uniqueIds) {
      const currentRec = this.cb.getRecord(assetId);
      const currentSha = currentRec?.sha256;
      if (!currentRec || !currentSha) continue;

      const activeCoalesced =
        this.activeJob && !this.activeJob.cancelled
          ? this.activeJob.coalescedJobs?.get(assetId)
          : undefined;
      const activeCoalescedValid = Boolean(activeCoalesced && !activeCoalesced.cancelled);
      const isActiveMatch = Boolean(
        this.activeJob &&
          !this.activeJob.cancelled &&
          (this.activeJob.assetId === assetId || activeCoalescedValid),
      );
      if (isActiveMatch && !force && this.activeJob!.sha256 === currentSha) {
        if (origin === 'manual') {
          this.activeJob!.origin = 'manual';
          if (activeCoalescedValid) activeCoalesced!.origin = 'manual';
        }
        const targetJob = activeCoalescedValid ? activeCoalesced! : this.activeJob!;
        batchPromises.push(new Promise<void>((resolve) => targetJob.waiters.push(resolve)));
        continue;
      }

      const existing = this.queue.find(
        (j) => j.assetId === assetId && !j.cancelled && j.sha256 === currentSha,
      );
      if (existing) {
        if (force) existing.force = true;
        if (origin === 'manual') existing.origin = 'manual';
        batchPromises.push(new Promise<void>((resolve) => existing.waiters.push(resolve)));
        continue;
      }

      const job: QueuedVisionJob = {
        assetId,
        force,
        origin,
        sha256: currentSha,
        waiters: [],
      };
      batchPromises.push(new Promise<void>((resolve) => job.waiters.push(resolve)));
      this.queue.push(job);
    }

    this.notifyBusy();
    this.pump();
    return Promise.all(batchPromises).then(() => undefined);
  }

  /**
   * Cancels all queued and in-flight automatic (`origin === 'auto'`) analysis jobs without touching
   * any manual (`origin === 'manual'`) jobs, resetting affected `pending` records back to `idle`.
   */
  cancelAutoJobs(): void {
    const kept: QueuedVisionJob[] = [];
    const removed: QueuedVisionJob[] = [];
    for (const job of this.queue) {
      if (job.origin === 'auto') removed.push(job);
      else kept.push(job);
    }
    this.queue = kept;

    const resetQueuedIds: string[] = [];
    for (const job of removed) {
      job.cancelled = true;
      resetQueuedIds.push(job.assetId);
      this.resolveJobWaiters(job);
    }
    if (resetQueuedIds.length > 0) {
      void Promise.resolve(
        this.cb.onStatusChange?.(resetQueuedIds, 'idle', { onlyIfPending: true }),
      ).catch(() => {});
    }

    if (this.activeJob && !this.activeJob.cancelled) {
      if (this.activeJob.origin === 'auto') {
        this.activeJob.cancelled = true;
        const activeTargets = this.activeJob.targetIds ?? [this.activeJob.assetId];
        const activeSha = this.activeJob.sha256;
        if (this.activeJob.coalescedJobs) {
          for (const extra of this.activeJob.coalescedJobs.values()) {
            extra.cancelled = true;
            this.resolveJobWaiters(extra);
          }
          this.activeJob.coalescedJobs.clear();
        }
        this.activeAbort?.abort();
        void Promise.resolve(
          this.cb.onStatusChange?.(activeTargets, 'idle', {
            ...(activeSha ? { expectedSha: activeSha } : {}),
            onlyIfPending: true,
          }),
        ).catch(() => {});
      } else if (this.activeJob.coalescedJobs && this.activeJob.coalescedJobs.size > 0) {
        const cancelledCoalescedIds: string[] = [];
        for (const [cid, cjob] of [...this.activeJob.coalescedJobs.entries()]) {
          if (cjob.origin === 'auto') {
            this.activeJob.coalescedJobs.delete(cid);
            cjob.cancelled = true;
            this.resolveJobWaiters(cjob);
            cancelledCoalescedIds.push(cid);
          }
        }
        if (cancelledCoalescedIds.length > 0) {
          void Promise.resolve(
            this.cb.onStatusChange?.(cancelledCoalescedIds, 'idle', {
              expectedSha: this.activeJob.sha256,
              onlyIfPending: true,
            }),
          ).catch(() => {});
        }
      }
    }

    this.notifyBusy();
    this.flushIdleWaiters();
  }

  /**
   * Notifies the queue that an asset's file was replaced (oldSha -> newSha) or deleted.
   * Drops stale queued and coalesced jobs targeting oldSha for that asset and aborts an in-flight
   * oldSha job if no remaining library records reference oldSha.
   */
  notifyAssetReplaced(assetId: string, oldSha: string): void {
    if (!assetId || !oldSha) return;

    const dropped: QueuedVisionJob[] = [];
    this.queue = this.queue.filter((job) => {
      if (job.assetId === assetId && job.sha256 === oldSha) {
        dropped.push(job);
        return false;
      }
      return true;
    });
    for (const job of dropped) {
      job.cancelled = true;
      this.resolveJobWaiters(job);
    }

    if (this.activeJob && !this.activeJob.cancelled && this.activeJob.sha256 === oldSha) {
      const coalescedMatch = this.activeJob.coalescedJobs?.get(assetId);
      if (coalescedMatch) {
        this.activeJob.coalescedJobs!.delete(assetId);
        coalescedMatch.cancelled = true;
        this.resolveJobWaiters(coalescedMatch);
      }
      if (this.activeJob.targetIds) {
        this.activeJob.targetIds = this.activeJob.targetIds.filter((id) => id !== assetId);
      }

      const remaining = this.cb.getAllRecordsWithSha
        ? this.cb.getAllRecordsWithSha(oldSha)
        : [this.activeJob.assetId, ...(this.activeJob.coalescedJobs?.keys() ?? [])]
            .map((id) => this.cb.getRecord(id))
            .filter((r): r is LibraryAssetRecord => Boolean(r && r.sha256 === oldSha));
      if (remaining.length === 0) {
        this.activeJob.cancelled = true;
        if (this.activeJob.coalescedJobs) {
          for (const extra of this.activeJob.coalescedJobs.values()) {
            extra.cancelled = true;
            this.resolveJobWaiters(extra);
          }
          this.activeJob.coalescedJobs.clear();
        }
        this.activeAbort?.abort();
      }
    }

    this.notifyBusy();
    this.flushIdleWaiters();
  }

  waitForIdle(): Promise<void> {
    if (!this.isBusy()) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  stop(): void {
    this.stopped = true;
    this.activeAbort?.abort();
    this.activeAbort = null;
    const dropped = this.queue.splice(0, this.queue.length);
    for (const job of dropped) {
      job.cancelled = true;
      this.resolveJobWaiters(job);
    }
    if (this.activeJob) {
      this.activeJob.cancelled = true;
      if (this.activeJob.coalescedJobs) {
        for (const extra of this.activeJob.coalescedJobs.values()) {
          extra.cancelled = true;
          this.resolveJobWaiters(extra);
        }
        this.activeJob.coalescedJobs.clear();
      }
      this.resolveJobWaiters(this.activeJob);
      this.activeJob = null;
    }
    this.notifyBusy();
    this.flushIdleWaiters();
  }

  private resolveJobWaiters(job: QueuedVisionJob): void {
    const waiters = job.waiters.splice(0, job.waiters.length);
    for (const resolve of waiters) resolve();
  }

  private partitionCoalescedForRequeue(
    coalesced: QueuedVisionJob[],
    expectedSha: string,
  ): { requeueTargets: QueuedVisionJob[]; droppedCoalesced: QueuedVisionJob[] } {
    const requeueTargets: QueuedVisionJob[] = [];
    const droppedCoalesced: QueuedVisionJob[] = [];
    if (this.stopped) {
      droppedCoalesced.push(...coalesced);
      return { requeueTargets, droppedCoalesced };
    }
    const latestConfig = this.cb.getConfig();
    for (const c of coalesced) {
      const live = this.cb.getRecord(c.assetId);
      const stillMatchesSha = Boolean(live && live.sha256 === expectedSha);
      const allowedByOrigin = c.origin !== 'auto' || latestConfig.enabled;
      if (!c.cancelled && stillMatchesSha && allowedByOrigin) {
        requeueTargets.push(c);
      } else {
        droppedCoalesced.push(c);
      }
    }
    return { requeueTargets, droppedCoalesced };
  }

  private notifyBusy(): void {
    try {
      this.cb.onQueueBusyChange?.(this.pendingCount());
    } catch {
      // ignore listener errors
    }
  }

  private flushIdleWaiters(): void {
    if (this.isBusy()) return;
    const waiters = this.idleWaiters.splice(0, this.idleWaiters.length);
    for (const resolve of waiters) resolve();
  }

  private pump(): void {
    if (this.stopped || this.activeJob) return;
    const next = this.queue.shift();
    if (!next) {
      this.notifyBusy();
      this.flushIdleWaiters();
      return;
    }

    this.activeJob = next;
    this.notifyBusy();
    void this.runJob(next).finally(() => {
      this.resolveJobWaiters(next);
      if (this.activeJob === next) {
        this.activeJob = null;
      }
      this.notifyBusy();
      if (!this.stopped && this.queue.length > 0) {
        setImmediate(() => this.pump());
      } else {
        this.flushIdleWaiters();
      }
    });
  }

  private async runJob(job: QueuedVisionJob): Promise<void> {
    if (this.stopped || job.cancelled) return;
    const liveRecord = this.cb.getRecord(job.assetId);
    if (!liveRecord) return;
    // Hard guard: never analyze a replaced file under a stale job bound to an older sha256
    if (job.sha256 && liveRecord.sha256 !== job.sha256) return;

    // Deep-copy snapshot & freeze expectedSha before any async work to prevent mid-flight replacement races
    const snapshot = structuredClone(liveRecord);
    const expectedSha = job.sha256 || snapshot.sha256;

    // Coalesce any other queued jobs sharing the exact same sha256 so Vision is called ONCE per sha256!
    const coalesced: QueuedVisionJob[] = [];
    const coalescedJobs = new Map<string, QueuedVisionJob>();
    for (let i = this.queue.length - 1; i >= 0; i -= 1) {
      const candidate = this.queue[i];
      if (candidate.cancelled || candidate.sha256 !== expectedSha) continue;
      const candRec = this.cb.getRecord(candidate.assetId);
      if (candRec && candRec.sha256 === expectedSha) {
        if (candidate.force) job.force = true;
        if (candidate.origin === 'manual') job.origin = 'manual';
        coalesced.push(candidate);
        coalescedJobs.set(candidate.assetId, candidate);
        this.queue.splice(i, 1);
      }
    }
    job.coalescedJobs = coalescedJobs;

    const siblingRecords = this.cb.getAllRecordsWithSha?.(expectedSha) ?? [snapshot];
    const targetIds = [
      ...new Set([
        job.assetId,
        ...coalesced.map((c) => c.assetId),
        ...siblingRecords.map((r) => r.id),
      ]),
    ];
    job.targetIds = targetIds;

    const abort = new AbortController();
    this.activeAbort = abort;

    try {
      const preConfig = this.cb.getConfig();
      if (job.origin === 'auto' && !preConfig.enabled) {
        await this.cb.onStatusChange?.(targetIds, 'idle', { expectedSha, onlyIfPending: true });
        return;
      }

      await this.cb.onStatusChange?.(targetIds, 'pending', {
        expectedSha,
        skipDone: !job.force,
      });
      if (this.stopped || abort.signal.aborted || job.cancelled) {
        await this.cb.onStatusChange?.(targetIds, 'idle', { expectedSha, onlyIfPending: true });
        return;
      }

      // Secondary check immediately prior to invoking model for auto jobs
      const config = this.cb.getConfig();
      if (job.origin === 'auto' && !config.enabled) {
        await this.cb.onStatusChange?.(targetIds, 'idle', { expectedSha, onlyIfPending: true });
        return;
      }

      const outcome = await analyzeAssetSemantics({
        record: snapshot,
        config,
        llmRunner: this.cb.llmRunner,
        force: job.force,
        signal: abort.signal,
        persistCache: false,
      });

      if (this.stopped || abort.signal.aborted || job.cancelled) {
        await this.cb.onStatusChange?.(targetIds, 'idle', { expectedSha, onlyIfPending: true });
        return;
      }

      if (outcome.status === 'done' && outcome.meta) {
        if (outcome.shareable) {
          await this.cb.onSemanticMetaReady(expectedSha, outcome.meta, targetIds, {
            shareable: true,
            persistCache: !outcome.cached,
          });
        } else {
          // Non-shareable fallback: apply ONLY to job.assetId, never cache globally or broadcast.
          // Reset non-requeued pending siblings inside the same write transaction so disk never sticks in 'pending'.
          const prePartition = this.partitionCoalescedForRequeue(coalesced, expectedSha);
          const preRequeueSet = new Set(prePartition.requeueTargets.map((c) => c.assetId));
          const initialResetIds = targetIds.filter(
            (id) => id !== job.assetId && !preRequeueSet.has(id),
          );
          await this.cb.onSemanticMetaReady(expectedSha, outcome.meta, [job.assetId], {
            shareable: false,
            persistCache: false,
            resetPendingIds: initialResetIds,
          });

          // Re-evaluate coalesced jobs after the async write in case files were replaced or autoTag toggled off.
          const { requeueTargets, droppedCoalesced } = this.partitionCoalescedForRequeue(
            coalesced,
            expectedSha,
          );
          const requeueIdSet = new Set(requeueTargets.map((c) => c.assetId));
          const otherSiblingIds = targetIds.filter(
            (id) => id !== job.assetId && !requeueIdSet.has(id),
          );
          if (otherSiblingIds.length > 0) {
            await this.cb.onStatusChange?.(otherSiblingIds, 'idle', {
              expectedSha,
              onlyIfPending: true,
            });
          }
          for (const dropped of droppedCoalesced) {
            this.resolveJobWaiters(dropped);
          }
          coalescedJobs.clear();
          if (requeueTargets.length > 0 && !this.stopped) {
            this.queue.unshift(...requeueTargets.reverse());
          }
          coalesced.length = 0;
        }
      } else {
        if (!outcome.shareable && coalesced.length > 0 && !this.stopped) {
          const { requeueTargets, droppedCoalesced } = this.partitionCoalescedForRequeue(
            coalesced,
            expectedSha,
          );
          const requeueIdSet = new Set(requeueTargets.map((c) => c.assetId));
          const resetIds = targetIds.filter((id) => !requeueIdSet.has(id));
          if (resetIds.length > 0) {
            await this.cb.onStatusChange?.(
              resetIds,
              outcome.status === 'failed' ? 'failed' : 'idle',
              { expectedSha },
            );
          }
          for (const dropped of droppedCoalesced) {
            this.resolveJobWaiters(dropped);
          }
          coalescedJobs.clear();
          if (requeueTargets.length > 0 && !this.stopped) {
            this.queue.unshift(...requeueTargets.reverse());
          }
          coalesced.length = 0;
        } else {
          await this.cb.onStatusChange?.(
            targetIds,
            outcome.status === 'failed' ? 'failed' : 'idle',
            { expectedSha },
          );
        }
      }
    } catch (err) {
      if (this.stopped || abort.signal.aborted || job.cancelled) {
        if (!this.stopped) {
          await Promise.resolve(
            this.cb.onStatusChange?.(targetIds, 'idle', { expectedSha, onlyIfPending: true }),
          ).catch(() => {});
        }
      } else {
        console.warn('[assets:vision] queued analysis error:', err);
        await Promise.resolve(
          this.cb.onStatusChange?.(targetIds, 'idle', { expectedSha }),
        ).catch(() => {});
      }
    } finally {
      if (this.activeAbort === abort) {
        this.activeAbort = null;
      }
      for (const extra of coalesced) {
        this.resolveJobWaiters(extra);
      }
    }
  }
}
