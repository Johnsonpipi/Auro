import { tr, uiLocale } from './i18n';
import { english } from './locales/en';
import { withOutputLanguage } from './output-language';
import { generateJsonViaAgyCli, withAgyJsonSession, type AgyJsonSessionOptions } from './agy-cli';
import { generateJsonViaClaudeCli } from './claude-cli';
import { sleepAbortable } from './cli-runtime';
import { generateJsonViaCodexCli } from './codex-cli';
import { generateJson as generateGeminiJson } from './gemini';
import { generateJson, generateOpenAiJson, LlmError, Part } from './llm';
import { isLocalEndpoint, type SchemaNode } from './llm-json';
import {
  activeCardModel,
  activeLlmProvider,
  llmSettings,
  resolveLlmProfileAuth,
  settingsView,
  studioAgentSettings,
  wikiCompilerModelSettings,
} from './settings';
import type {
  AgyEffortLevel,
  CodexEffortLevel,
  LlmThinkingEffort,
  WikiClusterProposalInput,
  WikiClusterSuggestion,
  WikiCompilerModelSelection,
  WikiConflictItem,
  WikiDetail,
  WikiPageSlug,
  WikiQaDraft,
  WikiQaItem,
  WikiSummary,
} from './types';
import {
  DEFAULT_WIKI_HISTORY_RETENTION,
  detectSimilarQaItems,
  extractSourceCitationsFromMarkdown,
  isPlaceholderPage,
  isSafeWikiId,
  newItemId,
  normalizeSourceCitationBase,
  saveWikiPageHistorySnapshot,
  STANCE_SOFT_LIMIT_CHARS,
  WIKI_PAGE_SPECS,
} from './wiki-store';

export type WikiLlmCaller = <T>(
  systemPrompt: string,
  parts: Part[],
  responseSchema: object,
  options?: { signal?: AbortSignal },
) => Promise<T>;

const RETRYABLE_WIKI_LLM_STATUS = new Set([408, 429, 500, 502, 503, 504, 529]);

function isRetryableWikiLlmError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.name === 'AbortError') return false;
  if ((err as { isIdleTimeout?: boolean }).isIdleTimeout) return true;
  if (err instanceof LlmError) return RETRYABLE_WIKI_LLM_STATUS.has(err.status);
  if (err instanceof TypeError) return true;
  return /fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|socket hang up|ERR_HTTP2|UND_ERR/i.test(
    err.message || '',
  );
}

function clampWikiApiEffort(effort?: string): LlmThinkingEffort {
  const e = (effort ?? '').trim().toLowerCase();
  if (e === 'low' || e === 'medium' || e === 'high') return e;
  if (e === 'xhigh' || e === 'max' || e === 'ultra') return 'high';
  return '';
}

function clampWikiCodexEffort(effort?: string): CodexEffortLevel {
  const e = (effort ?? '').trim().toLowerCase();
  if (
    e === 'none' ||
    e === 'minimal' ||
    e === 'low' ||
    e === 'medium' ||
    e === 'high' ||
    e === 'xhigh' ||
    e === 'max' ||
    e === 'ultra'
  ) {
    return e;
  }
  return '';
}

function clampWikiAgyEffort(effort?: string): AgyEffortLevel {
  const e = (effort ?? '').trim().toLowerCase();
  if (e === 'low' || e === 'medium' || e === 'high' || e === 'xhigh') return e;
  if (e === 'max' || e === 'ultra') return 'xhigh';
  return '';
}

function flattenPartsToPrompt(parts: Part[]): string {
  return parts
    .map((p) => ('text' in p && typeof p.text === 'string' ? p.text : ''))
    .filter(Boolean)
    .join('\n\n')
    .trim();
}

export interface WikiCompilerExecutorDeps {
  selection?: WikiCompilerModelSelection | null;
  generateJsonFn?: typeof generateJson;
  generateGeminiJsonFn?: typeof generateGeminiJson;
  generateOpenAiJsonFn?: typeof generateOpenAiJson;
  generateCodexJsonFn?: typeof generateJsonViaCodexCli;
  generateClaudeJsonFn?: typeof generateJsonViaClaudeCli;
  generateAgyJsonFn?: typeof generateJsonViaAgyCli;
  withAgyJsonSessionFn?: typeof withAgyJsonSession;
}

export function canRunWikiCompilerLlm(
  callLlm?: WikiLlmCaller,
  selectionOverride?: WikiCompilerModelSelection | null,
): boolean {
  if (callLlm) return true;
  const sel = selectionOverride !== undefined ? selectionOverride : wikiCompilerModelSettings();
  if (sel) {
    if (sel.engine === 'claude-cli' || sel.engine === 'codex-cli' || sel.engine === 'antigravity-cli') {
      return true;
    }
    if (sel.profileId) {
      const auth = resolveLlmProfileAuth(sel.profileId);
      if (auth) {
        return (
          auth.keySource !== 'none' ||
          (auth.profile.provider === 'openai' &&
            Boolean(auth.profile.baseUrl) &&
            isLocalEndpoint(auth.profile.baseUrl))
        );
      }
    }
  }
  if (settingsView().apiKeySource !== 'none') return true;
  const cfg = llmSettings();
  return cfg.provider === 'openai' && Boolean(cfg.baseUrl) && isLocalEndpoint(cfg.baseUrl);
}

export async function runWikiCompilerJson<T>(
  systemPrompt: string,
  parts: Part[],
  responseSchema: object,
  options?: { signal?: AbortSignal },
  deps?: WikiCompilerExecutorDeps,
): Promise<T> {
  const sel = deps?.selection !== undefined ? deps.selection : wikiCompilerModelSettings();

  // 1. Follow default active API service when unset
  if (!sel) {
    const genJson = deps?.generateJsonFn ?? generateJson;
    for (let attempt = 0; ; attempt++) {
      try {
        return await genJson<T>(activeCardModel(), systemPrompt, parts, responseSchema, {
          signal: options?.signal,
        });
      } catch (err) {
        if (options?.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) throw err;
        if (!isRetryableWikiLlmError(err) || attempt >= 2) throw err;
        const delayMs = 1500 * 2 ** attempt + Math.round(Math.random() * 400);
        await sleepAbortable(delayMs, options?.signal);
      }
    }
  }

  // 2. Explicit builtin API profile/model selection
  if (sel.engine === 'builtin') {
    const profileAuth = sel.profileId ? resolveLlmProfileAuth(sel.profileId) : null;
    const isDanglingProfile = Boolean(sel.profileId && !profileAuth);
    const provider = profileAuth ? profileAuth.profile.provider : activeLlmProvider();
    const cfg = llmSettings();
    // When `sel.profileId` points to a deleted/missing profile, fall back cleanly to the active
    // provider's default model/effort instead of sending a stale cross-provider model name.
    const model = (
      isDanglingProfile ? activeCardModel() : sel.model || profileAuth?.profile.model || activeCardModel()
    ).trim();
    const baseUrl = provider === 'openai' ? (profileAuth ? profileAuth.profile.baseUrl : cfg.baseUrl) : undefined;
    const apiKey = profileAuth ? profileAuth.key : undefined;
    const thinkingEffort = isDanglingProfile
      ? (cfg.thinkingEffort ?? '')
      : sel.thinkingEffort !== undefined
        ? clampWikiApiEffort(sel.thinkingEffort)
        : profileAuth
          ? profileAuth.profile.thinkingEffort
          : (cfg.thinkingEffort ?? '');

    if (profileAuth && profileAuth.keySource === 'none' && !(baseUrl && isLocalEndpoint(baseUrl))) {
      throw new LlmError(
        tr('所选的 Wiki 编译 API 配置「{0}」尚未填写 API Key，请前往「设置 → 模型服务」补充或切换其他模型', profileAuth.profile.name),
        0,
      );
    }

    const hasExplicitThinkingEffort = Boolean(profileAuth) || (!isDanglingProfile && sel.thinkingEffort !== undefined);
    const genGemini = deps?.generateGeminiJsonFn ?? generateGeminiJson;
    const genOpenAi = deps?.generateOpenAiJsonFn ?? generateOpenAiJson;
    for (let attempt = 0; ; attempt++) {
      try {
        if (provider === 'gemini') {
          return await genGemini<T>(model, systemPrompt, parts, responseSchema, {
            signal: options?.signal,
            ...(apiKey !== undefined ? { apiKey } : {}),
            ...(hasExplicitThinkingEffort || thinkingEffort ? { thinkingEffort } : {}),
          });
        }
        return await genOpenAi<T>(model, systemPrompt, parts, responseSchema as SchemaNode, {
          signal: options?.signal,
          ...(baseUrl ? { baseUrl } : {}),
          ...(apiKey !== undefined ? { apiKey } : {}),
          ...(hasExplicitThinkingEffort || thinkingEffort ? { thinkingEffort } : {}),
        });
      } catch (err) {
        if (options?.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) throw err;
        if (!isRetryableWikiLlmError(err) || attempt >= 2) throw err;
        const delayMs = 1500 * 2 ** attempt + Math.round(Math.random() * 400);
        await sleepAbortable(delayMs, options?.signal);
      }
    }
  }

  // 3. CLI engines (sandboxed, zero tools, zero host FS/shell/network access)
  const sa = studioAgentSettings();
  const userPrompt = flattenPartsToPrompt(parts);

  if (sel.engine === 'codex-cli') {
    const genCodex = deps?.generateCodexJsonFn ?? generateJsonViaCodexCli;
    const model = (sel.model || sa.codexModel || '').trim() || undefined;
    const effort = clampWikiCodexEffort(sel.thinkingEffort ?? sa.codexEffort);
    return await genCodex<T>(systemPrompt, userPrompt, responseSchema as Record<string, unknown>, {
      model,
      effort,
      cliBin: sa.cliBin,
      signal: options?.signal,
    });
  }

  if (sel.engine === 'claude-cli') {
    const genClaude = deps?.generateClaudeJsonFn ?? generateJsonViaClaudeCli;
    const model = (sel.model || sa.claudeModel || '').trim() || undefined;
    return await genClaude<T>(systemPrompt, userPrompt, responseSchema as Record<string, unknown>, {
      model,
      claudeBin: sa.claudeBin,
      signal: options?.signal,
    });
  }

  const genAgy = deps?.generateAgyJsonFn ?? generateJsonViaAgyCli;
  const model = (sel.model || sa.agyModel || '').trim() || undefined;
  const effort = clampWikiAgyEffort(sel.thinkingEffort ?? sa.agyEffort);
  return await genAgy<T>(systemPrompt, userPrompt, responseSchema as Record<string, unknown>, {
    model,
    effort,
    agyBin: sa.agyBin,
    signal: options?.signal,
  });
}

const defaultLlmCaller: WikiLlmCaller = async <T>(
  systemPrompt: string,
  parts: Part[],
  responseSchema: object,
  options?: { signal?: AbortSignal },
) => runWikiCompilerJson<T>(systemPrompt, parts, responseSchema, options);

const VALID_SLUGS = new Set<WikiPageSlug>(WIKI_PAGE_SPECS.map((p) => p.slug));

function asTrimmedStr(value: unknown): string {
  return typeof value === 'string'
    ? value.trim()
    : typeof value === 'number' && Number.isFinite(value)
      ? String(value)
      : '';
}

function asStrList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map(asTrimmedStr).filter(Boolean);
}

const INGEST_SYSTEM_PROMPT = `你是 Auro 项目知识库（LLM Wiki）的架构级知识编译器。
你的任务是阅读一份新投喂的原始项目资料（或口述笔记，或长文档分段提炼后的事实摘要），把其中真正有价值的事实、立场红线、关键指标、产品架构和竞品口径，增量合并到现有的 4 张结构化 Markdown 页面中。

严格遵守以下四条编译铁律（简体中文）：
1. **忠实原文、强制溯源**：严禁编造原文没有的数字、客户名或承诺。写入页面的每条核心事实、指标或红线末尾必须标注简短来源，格式统一为 \`[来源: <资料名>]\`；若原文片段带有定位标记（如 \`[P12]\` 或 \`[Sheet: 报价表]\`），请保留定位信息，例如 \`[来源: <资料名> P12]\` 或 \`[来源: <资料名> · Sheet: 报价表]\`。
2. **常驻红线页精简（建议 ≤ 4500 字，永不静默截断）**：\`stance-and-redlines\` 会在现场答辩时常驻缓存，建议保持高度浓缩——只写项目定位、核心差异化价值主张、绝不能现场口头松口的商务/安全/合规底线。
3. **只输出需要改动的页面**：如果某页无需改动，不要放进 \`pageUpdates\`。输出页面时请给出该页融合新旧内容后的完整最新 Markdown（保留旧页面中仍然正确的事实，不要丢失原有来源标注）。
4. **口径冲突显式挂起**：如果新资料中的关键数字、上线周期、准确率、定价模式或合规承诺与现有页面明显矛盾，**不要静默覆盖旧值**，保留旧页面该处原表述，并把矛盾项写入 \`conflicts\` 数组，等待用户裁决。`;

const MAP_EXTRACT_SYSTEM_PROMPT = `你是 Auro 项目知识库编译流水线的「分段事实提炼器（Map 阶段）」。
请仔细阅读下方长文档的这一分段，完整提取其中值得进入项目知识库的硬核事实、数字指标、客户案例、立场/合规/商务红线、产品与技术架构、交付周期、竞品对比或常见异议。

严格遵守以下要求（简体中文）：
1. **忠实原文、绝不编造**：完整保留准确数值、单位、前提口径与日期；忽略客套话、目录页和纯修饰语。
2. **精准归类与定位**：
   - \`targetSlug\` 从 \`stance-and-redlines\` / \`facts-and-metrics\` / \`product-and-tech\` / \`objections-and-comp\` 中择一；
   - \`locator\` 提取该条事实所在的精确页码/工作表/章节定位（如 \`P12\`、\`Sheet: 报价表\` 或章节名；若无则留空字符串）。
3. **高覆盖率**：宁可把有价值的硬核数据与约束逐条提取，也不要遗漏中段关键指标或表格数字；若本分段确实没有任何事实信息，\`items\` 返回空数组。`;

const MAP_EXTRACT_SCHEMA = {
  type: 'OBJECT',
  properties: {
    chunkSummary: { type: 'STRING', description: '本分段核心内容一句话概括，不超过 48 字' },
    items: {
      type: 'ARRAY',
      description: '从本分段提取的结构化候选事实/指标/红线/架构/竞品要点列表',
      items: {
        type: 'OBJECT',
        properties: {
          targetSlug: {
            type: 'STRING',
            enum: ['stance-and-redlines', 'facts-and-metrics', 'product-and-tech', 'objections-and-comp'],
          },
          locator: { type: 'STRING', description: '精确页码、工作表或章节定位（如 P12、Sheet: 报价）；无则空字符串' },
          claim: { type: 'STRING', description: '提炼后的清晰事实/指标/红线陈述（含精确数字与单位）' },
          quote: { type: 'STRING', description: '原文关键依据短句，不超过 80 字' },
        },
        required: ['targetSlug', 'locator', 'claim', 'quote'],
      },
    },
  },
  required: ['chunkSummary', 'items'],
};

interface MapExtractItem {
  targetSlug: WikiPageSlug;
  locator: string;
  claim: string;
  quote: string;
}

interface MapExtractLlmOutput {
  chunkSummary?: string;
  items?: Array<{
    targetSlug?: string;
    locator?: string;
    claim?: string;
    quote?: string;
  }>;
}

const INGEST_SCHEMA = {
  type: 'OBJECT',
  properties: {
    summary: { type: 'STRING', description: '一句话总结本次编译提炼了什么，不超过 48 字' },
    factCount: { type: 'INTEGER', description: '本次新增或强化的关键事实/口径条数' },
    pageUpdates: {
      type: 'ARRAY',
      description: '需要更新的结构化页面列表（未改动的页面不要返回）',
      items: {
        type: 'OBJECT',
        properties: {
          slug: {
            type: 'STRING',
            enum: ['stance-and-redlines', 'facts-and-metrics', 'product-and-tech', 'objections-and-comp'],
          },
          markdown: { type: 'STRING', description: '合并更新后的该页完整 Markdown 内容' },
        },
        required: ['slug', 'markdown'],
      },
    },
    conflicts: {
      type: 'ARRAY',
      description: '新资料与现有页面存在明显矛盾的关键数字或口径列表；没有冲突返回空数组',
      items: {
        type: 'OBJECT',
        properties: {
          pageSlug: {
            type: 'STRING',
            enum: ['stance-and-redlines', 'facts-and-metrics', 'product-and-tech', 'objections-and-comp'],
          },
          topic: { type: 'STRING', description: '冲突项简短标题（如「单校部署交付周期」），不超过 24 字' },
          existingClaim: { type: 'STRING', description: '现有知识库里的旧口径，不超过 80 字' },
          existingSource: { type: 'STRING', description: '旧口径来源文件名（若未知填「原知识库」）' },
          incomingClaim: { type: 'STRING', description: '本次新资料里的新口径，不超过 80 字' },
        },
        required: ['pageSlug', 'topic', 'existingClaim', 'existingSource', 'incomingClaim'],
      },
    },
  },
  required: ['summary', 'factCount', 'pageUpdates', 'conflicts'],
};

interface IngestLlmOutput {
  summary?: string;
  factCount?: number;
  pageUpdates?: Array<{ slug: WikiPageSlug; markdown: string }>;
  conflicts?: Array<{
    pageSlug: WikiPageSlug;
    topic: string;
    existingClaim: string;
    existingSource: string;
    incomingClaim: string;
  }>;
}

const QA_CAPTURE_SYSTEM_PROMPT = `你是 Auro 项目知识库的「答辩真题编译器」。
你会收到当前知识库里已有的真题列表（含 id、question、variants、lead、items）以及本次从现场答辩筛选出的新问答草稿列表（每条均带有从 1 开始的编号 \`draftIndex\`）。
请对每一条新问答做出去重与融合决策，覆盖全部待入库草稿，不要遗漏：
- 每条操作都必须准确填写 \`draftIndex\`（1 开始，对应「本次待入库问答」的序号）；若单条操作同时合并了多条语义相同的新草稿，可在 \`draftIndices\` 中列出全部涵盖的 1-based 序号。
- 如果与已有某条真题语义高度相同（例如都在问“资料是否离校 / 本地部署”或都在问“LMS 接口改造成本”），输出 \`action: "merge"\` 并指定 \`targetId\`，将新问法放进 \`addedVariant\`，并给出融合后更精炼、更适合台上脱口而出的 \`lead\`（≤ 40 字）、\`items\`（2～3 条，每条 ≤ 32 字）和 \`note\`（≤ 28 字）。
- 如果是全新的高频问题，输出 \`action: "create"\`，给出简洁分类 \`badge\`（≤ 8 字，如「数据安全」「架构部署」「商务底线」「产品价值」）、提炼后的标准 \`question\`（≤ 36 字）、\`lead\`、\`items\`、\`note\`。
严格忠实原问答内容，不要编造数据。用简体中文。`;

const QA_CAPTURE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    operations: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          draftIndex: { type: 'INTEGER', description: '对应的待入库问答序号（1 开始，必填）' },
          draftIndices: {
            type: 'ARRAY',
            items: { type: 'INTEGER' },
            description: '可选：当单条操作同时涵盖多条语义相同的新草稿时，列出全部 1-based 序号',
          },
          action: { type: 'STRING', enum: ['merge', 'create'] },
          targetId: { type: 'STRING', description: 'action 为 merge 时必填已有真题的 id；create 时空字符串' },
          badge: { type: 'STRING', description: '分类标签，不超过 8 字' },
          question: { type: 'STRING', description: '标准提问表述，不超过 36 字' },
          addedVariant: { type: 'STRING', description: 'action 为 merge 时可补充的新问法变体；无需则空字符串' },
          lead: { type: 'STRING', description: '开口定调首句，直接可念，不超过 40 字' },
          items: { type: 'ARRAY', items: { type: 'STRING' }, description: '2～3 条核心支撑论据，每条不超过 32 字' },
          note: { type: 'STRING', description: '配合翻页或底线提醒，不超过 28 字；没有则空字符串' },
        },
        required: ['draftIndex', 'action', 'targetId', 'badge', 'question', 'addedVariant', 'lead', 'items', 'note'],
      },
    },
  },
  required: ['operations'],
};

interface QaCaptureLlmOutput {
  operations?: Array<{
    draftIndex?: number;
    draftIndices?: number[];
    action: 'merge' | 'create';
    targetId: string;
    badge: string;
    question: string;
    addedVariant: string;
    lead: string;
    items: string[];
    note: string;
  }>;
}

const CONFLICT_RESOLVE_PROMPT = `你是 Auro 项目知识库维护器。用户刚刚拍板采纳了一项新口径，请将下方指定 Markdown 页面中与旧口径对应的描述精准更新为新口径，并更新该处的 \`[来源: ...]\` 标注，其余内容保持原样不增删。直接返回完整更新后的 Markdown。`;

const CONFLICT_RESOLVE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    markdown: { type: 'STRING', description: '更新口径后的完整 Markdown 页面' },
  },
  required: ['markdown'],
};

function currentPagesSnapshot(wiki: WikiDetail): string {
  return wiki.pages
    .map((p) => `### 页面 slug: ${p.slug}（${p.title}）\n${isPlaceholderPage(p.markdown) ? '（空页）' : p.markdown}`)
    .join('\n\n---\n\n');
}

function clampStance(_slug: WikiPageSlug, markdown: string): string {
  // Never silently truncate stance-and-redlines; preserve full redlines intact and surface a soft warning instead.
  return markdown.trim();
}

export interface IngestCompileResult {
  summary: string;
  factCount: number;
  updatedSlugs: WikiPageSlug[];
  newConflicts: WikiConflictItem[];
  truncated?: boolean;
  warnings?: string[];
  mapChunks?: number;
  stanceOverLimit?: boolean;
}

export const SINGLE_PASS_COMPILE_MAX_CHARS = 18_000;
const MAP_CHUNK_TARGET_CHARS = 15_000;
const MAX_MAP_CHUNKS = 20;
const MAP_CONCURRENCY = 3;
const SHRINKAGE_MIN_EXISTING_CHARS = 120;
const SHRINKAGE_MIN_RETENTION_RATIO = 0.6;

export interface MapCompileChunk {
  index: number;
  text: string;
  locator?: string;
}

export interface SplitMapCompileResult {
  chunks: MapCompileChunk[];
  totalChunks: number;
  omittedChars: number;
  truncated: boolean;
}

const MAP_PAGE_MARKER_RE = /^\[P(\d+)\](?:\s|$)/i;
const MAP_SHEET_HEADER_RE = /^(?:#{1,6}\s+)?\[Sheet:\s*([^\]]+)\]\s*$/i;
const MAP_MD_HEADING_RE = /^(#{1,3})\s+(.+?)\s*$/;

/**
 * Splits a long document along `[P\d+]` page markers, `## [Sheet: ...]` headers,
 * Markdown headings, and paragraph boundaries into ~15k-char chunks for Map-Reduce compilation.
 */
export function splitDocumentForMapCompile(
  text: string,
  targetChars = MAP_CHUNK_TARGET_CHARS,
  maxChunks = MAX_MAP_CHUNKS,
): SplitMapCompileResult {
  const normalized = text.replace(/\r\n?/g, '\n').trim();
  if (!normalized) {
    return { chunks: [], totalChunks: 0, omittedChars: 0, truncated: false };
  }

  const lines = normalized.split('\n');
  const rawChunks: Array<{ text: string; locator?: string }> = [];
  let activePage: string | undefined;
  let activeSheet: string | undefined;
  let activeHeading: string | undefined;

  let bufLines: string[] = [];
  let bufLen = 0;
  let bufStartLocator: string | undefined;

  const currentLocator = () => activeSheet ?? activePage ?? activeHeading;

  const flush = () => {
    const joined = bufLines.join('\n').trim();
    if (joined) {
      const prefix =
        bufStartLocator &&
        !joined.startsWith(`[${bufStartLocator}]`) &&
        !joined.startsWith(`[承接定位:`) &&
        !MAP_PAGE_MARKER_RE.test(joined) &&
        !MAP_SHEET_HEADER_RE.test(joined)
          ? `[承接定位: ${bufStartLocator}]\n`
          : '';
      rawChunks.push({ text: `${prefix}${joined}`, ...(bufStartLocator ? { locator: bufStartLocator } : {}) });
    }
    bufLines = [];
    bufLen = 0;
    bufStartLocator = undefined;
  };

  for (const line of lines) {
    const trimmed = line.trim();
    const sheetMatch = MAP_SHEET_HEADER_RE.exec(trimmed);
    const pageMatch = !sheetMatch ? MAP_PAGE_MARKER_RE.exec(trimmed) : null;
    const headingMatch = !sheetMatch && !pageMatch ? MAP_MD_HEADING_RE.exec(trimmed) : null;

    const isStructuralBoundary = Boolean(sheetMatch || pageMatch || headingMatch);
    // Prefer splitting right before a page/sheet/heading boundary once the current chunk is >= 70% full
    if (isStructuralBoundary && bufLen >= Math.floor(targetChars * 0.7)) {
      flush();
    }

    if (sheetMatch && sheetMatch[1]?.trim()) {
      activeSheet = `Sheet: ${sheetMatch[1].trim()}`;
      activePage = undefined;
      activeHeading = sheetMatch[1].trim();
    } else if (pageMatch && pageMatch[1]) {
      activePage = `P${pageMatch[1]}`;
      activeSheet = undefined;
    } else if (headingMatch && headingMatch[2]?.trim()) {
      activeHeading = headingMatch[2].trim();
    }

    // Handle single giant lines without newlines cleanly
    if (line.length > targetChars) {
      if (bufLen > 0) flush();
      for (let at = 0; at < line.length; at += targetChars) {
        const slice = line.slice(at, at + targetChars);
        bufStartLocator = currentLocator();
        bufLines = [slice];
        bufLen = slice.length;
        flush();
      }
      continue;
    }

    if (bufLen > 0 && bufLen + line.length + 1 > targetChars) {
      flush();
    }
    if (bufLines.length === 0) {
      bufStartLocator = currentLocator();
    }
    bufLines.push(line);
    bufLen += line.length + 1;
  }
  flush();

  const totalChunks = rawChunks.length;
  if (totalChunks <= maxChunks) {
    return {
      chunks: rawChunks.map((c, idx) => ({ index: idx + 1, text: c.text, ...(c.locator ? { locator: c.locator } : {}) })),
      totalChunks,
      omittedChars: 0,
      truncated: false,
    };
  }

  // If exceeding maxChunks (~300k chars), keep head + middle (first maxChunks - 2) plus last 2 tail chunks
  const headCount = Math.max(1, maxChunks - 2);
  const tailCount = Math.max(1, maxChunks - headCount);
  const head = rawChunks.slice(0, headCount);
  const skipped = rawChunks.slice(headCount, totalChunks - tailCount);
  const tail = rawChunks.slice(totalChunks - tailCount);
  const omittedChars = skipped.reduce((sum, c) => sum + c.text.length, 0);
  const selected = [...head, ...tail];
  return {
    chunks: selected.map((c, idx) => ({ index: idx + 1, text: c.text, ...(c.locator ? { locator: c.locator } : {}) })),
    totalChunks,
    omittedChars,
    truncated: true,
  };
}

async function runBoundedConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, idx: number) => Promise<R>,
  signal?: AbortSignal,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const concurrency = Math.max(1, Math.min(limit, items.length));

  async function next(): Promise<void> {
    while (cursor < items.length) {
      if (signal?.aborted) {
        throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
      }
      const idx = cursor++;
      results[idx] = await worker(items[idx], idx);
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => next()));
  return results;
}

function assertSafeWikiPageOverwrite(
  existingPage: { title: string; slug: WikiPageSlug; markdown: string },
  rawMarkdown: string,
  clampedMarkdown: string,
  opts?: { ignoredCitations?: Iterable<string> },
): void {
  if (isPlaceholderPage(existingPage.markdown)) return;
  const prevTrim = existingPage.markdown.trim();
  const nextTrim = clampedMarkdown.trim();
  if (
    prevTrim.length >= SHRINKAGE_MIN_EXISTING_CHARS &&
    nextTrim.length < Math.floor(prevTrim.length * SHRINKAGE_MIN_RETENTION_RATIO)
  ) {
    throw new Error(
      tr('编译结果疑似误删已有内容（页面「{0}」从 {1} 字骤降至 {2} 字），已拒绝覆盖以保护现有知识库', existingPage.title, prevTrim.length, nextTrim.length),
    );
  }
  const ignored = new Set<string>();
  if (opts?.ignoredCitations) {
    for (const c of opts.ignoredCitations) {
      const norm = normalizeSourceCitationBase(c);
      if (norm) ignored.add(norm);
    }
  }
  const prevCitations = extractSourceCitations(prevTrim);
  if (prevCitations.size > 0) {
    const nextCitations = extractSourceCitations(rawMarkdown);
    const lostCitations = [...prevCitations].filter((c) => !ignored.has(c) && !nextCitations.has(c));
    if (lostCitations.length > 0) {
      throw new Error(
        tr('编译结果遗漏了页面「{0}」已有来源标注（{1}），已拒绝覆盖以保护现有知识库', existingPage.title, lostCitations.slice(0, 3).join('、')),
      );
    }
  }
}

export function extractSourceCitations(markdown: string): Set<string> {
  return extractSourceCitationsFromMarkdown(markdown);
}

export async function compileSourceIntoWiki(
  wiki: WikiDetail,
  sourceName: string,
  rawText: string,
  callLlm?: WikiLlmCaller,
  options?: {
    signal?: AbortSignal;
    previousContext?: string;
    onProgress?: (stage: 'map' | 'reduce', done: number, total: number) => void;
    executorDeps?: WikiCompilerExecutorDeps;
  },
): Promise<IngestCompileResult> {
  const trimmedText = rawText.trim();
  if (!trimmedText) {
    return { summary: tr('资料为空，未产生更新'), factCount: 0, updatedSlugs: [], newConflicts: [] };
  }

  const executorDeps = options?.executorDeps;
  const effectiveSel =
    executorDeps?.selection !== undefined ? executorDeps.selection : wikiCompilerModelSettings();

  const canCallLlm = canRunWikiCompilerLlm(callLlm, effectiveSel);
  if (!canCallLlm) {
    // Graceful offline fallback: append cleanly to facts-and-metrics so user never loses material.
    const page = wiki.pages.find((p) => p.slug === 'facts-and-metrics');
    if (page) {
      if (isSafeWikiId(wiki.id) && !isPlaceholderPage(page.markdown)) {
        await saveWikiPageHistorySnapshot(
          wiki.id,
          page.slug,
          page.markdown,
          DEFAULT_WIKI_HISTORY_RETENTION,
          `compile:${sourceName.slice(0, 40)}`,
        ).catch(() => {});
      }
      const base = isPlaceholderPage(page.markdown) ? `# ${page.title}\n` : page.markdown.trimEnd();
      const excerpt = trimmedText.slice(0, 1200);
      page.markdown = (tr('{0}\n\n## {1}\n{2}\n\n[来源: {3}]', base, sourceName, excerpt, sourceName) + '\n');
    }
    return {
      summary: tr('未配置模型 Key，已将《{0}》原文摘录归档至核心数据页', sourceName),
      factCount: 1,
      updatedSlugs: ['facts-and-metrics'],
      newConflicts: [],
    };
  }

  const llm: WikiLlmCaller =
    callLlm ??
    (executorDeps
      ? <T>(sys: string, parts: Part[], schema: object, opts?: { signal?: AbortSignal }) =>
          runWikiCompilerJson<T>(sys, parts, schema, opts, executorDeps)
      : defaultLlmCaller);
  const warnings: string[] = [];
  let truncated = false;
  let mapChunksCount: number | undefined;
  let docSectionForReduce: string;

  const previousContextBlock = options?.previousContext?.trim()
    ? `\n\n## 同名资料版本更新参考（该文档为已入库资料的新版本，请优先核对变更数字并更新或登记口径冲突）\n${options.previousContext.trim()}`
    : '';

  if (trimmedText.length <= SINGLE_PASS_COMPILE_MAX_CHARS) {
    // Fast single-pass path for short/medium documents (<= 18,000 chars)
    docSectionForReduce = `## 本次新投喂资料：《${sourceName}》（${trimmedText.length} 字）\n${trimmedText}`;
  } else {
    // Two-Stage Map-Reduce compilation for long documents (> 18,000 chars) so middle-of-document facts survive
    const split = splitDocumentForMapCompile(trimmedText, MAP_CHUNK_TARGET_CHARS, MAX_MAP_CHUNKS);
    mapChunksCount = split.chunks.length;
    if (split.truncated) {
      truncated = true;
      warnings.push(
        tr(
          '《{0}》共 {1} 字，超过 Map-Reduce 最大分段上限（{2} 段 / 约 30 万字），已完整覆盖前后核心分段并省略中后段约 {3} 字',
          sourceName,
          trimmedText.length,
          MAX_MAP_CHUNKS,
          split.omittedChars,
        ),
      );
    }

    let completedMap = 0;
    const mapSystemPrompt = withOutputLanguage(MAP_EXTRACT_SYSTEM_PROMPT, { wiki: true });
    const buildChunkPrompt = (chunk: MapCompileChunk) => `## 项目名称：${wiki.name}
## 文档名称：《${sourceName}》（第 ${chunk.index}/${split.chunks.length} 段，全文共 ${trimmedText.length} 字）${chunk.locator ? `\n## 分段起始定位：${chunk.locator}` : ''}

${chunk.text}`;
    const parseMapChunkOutput = (chunk: MapCompileChunk, mapOut: MapExtractLlmOutput | undefined) => {
      completedMap += 1;
      options?.onProgress?.('map', completedMap, split.chunks.length);
      const safeMap = mapOut && typeof mapOut === 'object' && !Array.isArray(mapOut) ? mapOut : {};
      const chunkSummary = asTrimmedStr(safeMap.chunkSummary);
      const rawItems = Array.isArray(safeMap.items) ? safeMap.items : [];
      const items: MapExtractItem[] = [];
      for (const item of rawItems) {
        if (!item || typeof item !== 'object') continue;
        const claim = asTrimmedStr(item.claim);
        if (!claim) continue;
        const rawSlug = asTrimmedStr(item.targetSlug) as WikiPageSlug;
        const targetSlug: WikiPageSlug = VALID_SLUGS.has(rawSlug) ? rawSlug : 'facts-and-metrics';
        const locator = asTrimmedStr(item.locator) || chunk.locator || '';
        const quote = asTrimmedStr(item.quote);
        items.push({ targetSlug, locator, claim, quote });
      }
      return { index: chunk.index, locator: chunk.locator, chunkSummary, items };
    };

    const usePersistentAgyMap = Boolean(
      !callLlm &&
        effectiveSel?.engine === 'antigravity-cli' &&
        split.chunks.length > 1 &&
        (executorDeps?.withAgyJsonSessionFn || !executorDeps?.generateAgyJsonFn),
    );

    let mapResults: Array<{ index: number; locator?: string; chunkSummary: string; items: MapExtractItem[] }>;

    if (usePersistentAgyMap && effectiveSel) {
      // Reuse ONE persistent headless `agy` JSON session across all Map chunks (serial safety,
      // warm process & KV-cache reuse, zero dummy MCP servers, and clean cold fallback on disconnect).
      const sa = studioAgentSettings();
      const sessionRunner = executorDeps?.withAgyJsonSessionFn ?? withAgyJsonSession;
      const sessionOpts: AgyJsonSessionOptions = {
        model: (effectiveSel.model || sa.agyModel || '').trim() || undefined,
        effort: clampWikiAgyEffort(effectiveSel.thinkingEffort ?? sa.agyEffort),
        agyBin: sa.agyBin,
        signal: options?.signal,
      };
      mapResults = new Array(split.chunks.length);
      let cursor = 0;

      while (cursor < split.chunks.length) {
        if (options?.signal?.aborted) {
          throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
        }
        if (split.chunks.length - cursor === 1 && !executorDeps?.withAgyJsonSessionFn) {
          const idx = cursor++;
          const chunk = split.chunks[idx];
          const mapOut = await llm<MapExtractLlmOutput>(
            mapSystemPrompt,
            [{ text: buildChunkPrompt(chunk) }],
            MAP_EXTRACT_SCHEMA,
            { signal: options?.signal },
          );
          mapResults[idx] = parseMapChunkOutput(chunk, mapOut);
          break;
        }

        let failedIdx: number | null = null;
        try {
          await sessionRunner(MAP_EXTRACT_SCHEMA, sessionOpts, async (session) => {
            let turnInSession = 0;
            while (cursor < split.chunks.length) {
              if (options?.signal?.aborted) {
                throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
              }
              const idx = cursor;
              const chunk = split.chunks[idx];
              const chunkPrompt = buildChunkPrompt(chunk);
              const turnPrompt =
                turnInSession === 0
                  ? `${mapSystemPrompt.trim()}\n\n---\n\n${chunkPrompt}`
                  : `请继续严格遵循上述分段事实提炼规则与 JSON 格式，仅从以下新分段提取事实（不要重复前一段已提取内容）：\n\n${chunkPrompt}`;
              try {
                const mapOut = await session.sendTurn<MapExtractLlmOutput>(turnPrompt, {
                  signal: options?.signal,
                });
                mapResults[idx] = parseMapChunkOutput(chunk, mapOut);
                cursor += 1;
                turnInSession += 1;
              } catch (turnErr) {
                if (options?.signal?.aborted || (turnErr instanceof Error && turnErr.name === 'AbortError')) {
                  throw turnErr;
                }
                failedIdx = idx;
                throw turnErr;
              }
            }
          });
        } catch (err) {
          if (options?.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
            throw err;
          }
          // Fall back to a cold single-turn call for the chunk that failed inside the persistent session.
          const retryIdx = failedIdx ?? cursor;
          if (retryIdx >= split.chunks.length) throw err;
          const chunk = split.chunks[retryIdx];
          const mapOut = await llm<MapExtractLlmOutput>(
            mapSystemPrompt,
            [{ text: buildChunkPrompt(chunk) }],
            MAP_EXTRACT_SCHEMA,
            { signal: options?.signal },
          );
          mapResults[retryIdx] = parseMapChunkOutput(chunk, mapOut);
          cursor = retryIdx + 1;
        }
      }
    } else {
      const mapConcurrency =
        !callLlm && effectiveSel?.engine === 'antigravity-cli' ? 1 : MAP_CONCURRENCY;
      mapResults = await runBoundedConcurrency(
        split.chunks,
        mapConcurrency,
        async (chunk) => {
          const mapOut = await llm<MapExtractLlmOutput>(
            mapSystemPrompt,
            [{ text: buildChunkPrompt(chunk) }],
            MAP_EXTRACT_SCHEMA,
            { signal: options?.signal },
          );
          return parseMapChunkOutput(chunk, mapOut);
        },
        options?.signal,
      );
    }

    const groupedBySlug = new Map<WikiPageSlug, MapExtractItem[]>();
    const chunkSummaries: string[] = [];
    let totalExtractedItems = 0;

    for (const mr of mapResults) {
      if (mr.chunkSummary) {
        chunkSummaries.push(`- 第 ${mr.index} 段${mr.locator ? `（${mr.locator}）` : ''}：${mr.chunkSummary}`);
      }
      for (const item of mr.items) {
        totalExtractedItems += 1;
        const list = groupedBySlug.get(item.targetSlug) ?? [];
        list.push(item);
        groupedBySlug.set(item.targetSlug, list);
      }
    }

    const slugLabels: Record<WikiPageSlug, string> = {
      'stance-and-redlines': 'stance-and-redlines（立场与底线红线）',
      'facts-and-metrics': 'facts-and-metrics（核心数据与事实）',
      'product-and-tech': 'product-and-tech（产品与技术架构）',
      'objections-and-comp': 'objections-and-comp（竞品与异议拆解）',
    };

    const digestParts: string[] = [];
    if (chunkSummaries.length > 0) {
      digestParts.push(`### 分段概览（共 ${split.chunks.length} 段）\n${chunkSummaries.join('\n')}`);
    }
    if (totalExtractedItems > 0) {
      for (const spec of WIKI_PAGE_SPECS) {
        const items = groupedBySlug.get(spec.slug);
        if (!items || items.length === 0) continue;
        const lines = items.map((it) => {
          const locSuffix = it.locator ? ` [${it.locator}]` : '';
          const quoteSuffix = it.quote ? `（原文：${it.quote}）` : '';
          return `- ${it.claim}${locSuffix}${quoteSuffix}`;
        });
        digestParts.push(`### 候选提炼 · ${slugLabels[spec.slug]}\n${lines.join('\n')}`);
      }
    } else if (chunkSummaries.length === 0) {
      // Graceful fallback if caller used a simplified test stub that ignored MAP_EXTRACT_SCHEMA:
      // pass compact head + middle + tail slices so Reduce still has representative text.
      const midStart = Math.max(0, Math.floor(trimmedText.length / 2) - 2500);
      digestParts.push(
        `${trimmedText.slice(0, 6000)}\n\n…\n\n${trimmedText.slice(midStart, midStart + 5000)}\n\n…\n\n${trimmedText.slice(-5000)}`,
      );
    }

    docSectionForReduce = `## 本次新投喂长文档 Map-Reduce 提炼摘要：《${sourceName}》（原文共 ${trimmedText.length} 字，已完成 ${split.chunks.length} 段全量扫描，提炼 ${totalExtractedItems} 条候选事实）\n\n${digestParts.join('\n\n')}`;
    options?.onProgress?.('reduce', 0, 1);
  }

  const userPrompt = `## 当前项目知识库：${wiki.name}
${wiki.description ? `简介：${wiki.description}\n` : ''}
## 现有结构化页面
${currentPagesSnapshot(wiki)}${previousContextBlock}

${docSectionForReduce}`;

  const out = await llm<IngestLlmOutput>(
    withOutputLanguage(INGEST_SYSTEM_PROMPT, { wiki: true }),
    [{ text: userPrompt }],
    INGEST_SCHEMA,
    { signal: options?.signal },
  );
  if (mapChunksCount) {
    options?.onProgress?.('reduce', 1, 1);
  }
  const safeOut = out && typeof out === 'object' && !Array.isArray(out) ? out : {};

  // Stage all validated updates & conflicts first so a malformed or destructive LLM payload cannot leave partial mutations.
  const stagedPages: Array<{ slug: WikiPageSlug; rawMarkdown: string; markdown: string }> = [];
  const rawUpdates = Array.isArray(safeOut.pageUpdates) ? safeOut.pageUpdates : [];
  for (const upd of rawUpdates) {
    if (!upd || typeof upd !== 'object') continue;
    const slug = (typeof upd.slug === 'string' ? upd.slug.trim() : '') as WikiPageSlug;
    const markdown = typeof upd.markdown === 'string' ? upd.markdown.trim() : '';
    if (!VALID_SLUGS.has(slug) || !markdown) continue;
    stagedPages.push({ slug, rawMarkdown: markdown, markdown: clampStance(slug, markdown) });
  }

  // Shrinkage & citation-loss guard: reject destructive LLM overwrites before mutating any wiki page.
  for (const upd of stagedPages) {
    const existingPage = wiki.pages.find((p) => p.slug === upd.slug);
    if (!existingPage) continue;
    assertSafeWikiPageOverwrite(existingPage, upd.rawMarkdown, upd.markdown);
  }

  let stanceOverLimit = false;
  for (const upd of stagedPages) {
    if (upd.slug === 'stance-and-redlines' && upd.markdown.length > STANCE_SOFT_LIMIT_CHARS) {
      stanceOverLimit = true;
      warnings.push(
        tr(
          '「立场与底线红线」当前已达 {0} 字（建议精简至 {1} 字以内以保持答辩缓存高效），已完整保留全部内容未做截断',
          upd.markdown.length,
          STANCE_SOFT_LIMIT_CHARS,
        ),
      );
    }
  }

  const now = new Date().toISOString();
  const stagedConflicts: WikiConflictItem[] = [];
  const rawConflicts = Array.isArray(safeOut.conflicts) ? safeOut.conflicts : [];
  for (const c of rawConflicts) {
    if (!c || typeof c !== 'object') continue;
    const pageSlug = (typeof c.pageSlug === 'string' ? c.pageSlug.trim() : '') as WikiPageSlug;
    const topic = asTrimmedStr(c.topic);
    const incomingClaim = asTrimmedStr(c.incomingClaim);
    if (!VALID_SLUGS.has(pageSlug) || !topic || !incomingClaim) continue;
    // Skip duplicate conflict topics already pending (either in wiki or earlier in this batch)
    const exists =
      wiki.conflicts.some((x) => x.pageSlug === pageSlug && x.topic.trim() === topic) ||
      stagedConflicts.some((x) => x.pageSlug === pageSlug && x.topic === topic);
    if (exists) continue;
    stagedConflicts.push({
      id: newItemId('cf'),
      pageSlug,
      topic: topic.slice(0, 32),
      existingClaim: asTrimmedStr(c.existingClaim).slice(0, 120),
      existingSource: (asTrimmedStr(c.existingSource) || tr('原知识库')).slice(0, 48),
      incomingClaim: incomingClaim.slice(0, 120),
      incomingSource: sourceName.slice(0, 48),
      createdAt: now,
    });
  }

  const updatedSlugs: WikiPageSlug[] = [];
  for (const upd of stagedPages) {
    const page = wiki.pages.find((p) => p.slug === upd.slug);
    if (!page) continue;
    if (isSafeWikiId(wiki.id) && !isPlaceholderPage(page.markdown) && page.markdown.trim() !== upd.markdown.trim()) {
      await saveWikiPageHistorySnapshot(
        wiki.id,
        page.slug,
        page.markdown,
        DEFAULT_WIKI_HISTORY_RETENTION,
        `compile:${sourceName.slice(0, 40)}`,
      ).catch(() => {});
    }
    page.markdown = upd.markdown;
    updatedSlugs.push(upd.slug);
  }
  for (const item of stagedConflicts) {
    wiki.conflicts.unshift(item);
  }

  const summaryStr = asTrimmedStr(safeOut.summary);
  const rawFactCount = Number(safeOut.factCount);
  const baseSummary =
    summaryStr ||
    (updatedSlugs.length > 0
      ? tr('已将《{0}》编译进 {1} 张知识页', sourceName, updatedSlugs.length)
      : tr('已审阅《{0}》，无新增事实需更新', sourceName));
  return {
    summary: baseSummary,
    factCount: Number.isFinite(rawFactCount) && rawFactCount > 0 ? Math.round(rawFactCount) : updatedSlugs.length,
    updatedSlugs,
    newConflicts: stagedConflicts,
    ...(truncated ? { truncated: true } : {}),
    ...(mapChunksCount ? { mapChunks: mapChunksCount } : {}),
    ...(stanceOverLimit ? { stanceOverLimit: true } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

export interface MeetingFactCommitItem {
  id: string;
  targetSlug: WikiPageSlug;
  title: string;
  content: string;
  quoteStartMs?: number;
}

export interface MeetingFactCommitResult {
  factCount: number;
  appliedFactIds: string[];
  skippedCount: number;
  updatedSlugs: WikiPageSlug[];
  newConflicts: WikiConflictItem[];
}

function formatFactTimestamp(ms: number | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '';
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return tr('（原话时间 {0}:{1}）', String(mins).padStart(2, '0'), String(secs).padStart(2, '0'));
}

export async function commitMeetingFactsIntoWiki(
  wiki: WikiDetail,
  sourceName: string,
  facts: MeetingFactCommitItem[],
  callLlm?: WikiLlmCaller,
  options?: { signal?: AbortSignal },
): Promise<MeetingFactCommitResult> {
  const validFacts = facts
    .map((f) => ({
      ...f,
      targetSlug: VALID_SLUGS.has(f.targetSlug) ? f.targetSlug : ('facts-and-metrics' as WikiPageSlug),
      title: f.title.trim() || tr('会议要点'),
      content: f.content.trim(),
    }))
    .filter((f) => f.content.length > 0);

  if (validFacts.length === 0) {
    return {
      factCount: 0,
      appliedFactIds: [],
      skippedCount: facts.length,
      updatedSlugs: [],
      newConflicts: [],
    };
  }

  const canCallLlm = canRunWikiCompilerLlm(callLlm);
  if (!canCallLlm) {
    // Deterministic per-targetSlug append with zero silent truncation:
    // every fact either lands intact in its target page or is truthfully reported as skipped.
    const appliedFactIds: string[] = [];
    const updatedSlugs = new Set<WikiPageSlug>();
    const snapshotted = new Set<WikiPageSlug>();
    const appendedSectionHeader = new Set<WikiPageSlug>();

    for (const f of validFacts) {
      const page = wiki.pages.find((p) => p.slug === f.targetSlug);
      if (!page) continue;

      const ts = formatFactTimestamp(f.quoteStartMs);
      const bullet = tr('- **{0}**{1}：{2} [来源: {3}]', f.title, ts, f.content, sourceName);
      const base = isPlaceholderPage(page.markdown) ? `# ${page.title}` : page.markdown.trimEnd();
      const prefix = appendedSectionHeader.has(page.slug) ? '\n' : `\n\n## ${sourceName}\n`;
      const candidateMarkdown = `${base}${prefix}${bullet}\n`;

      if (!snapshotted.has(page.slug)) {
        snapshotted.add(page.slug);
        if (isSafeWikiId(wiki.id) && !isPlaceholderPage(page.markdown)) {
          await saveWikiPageHistorySnapshot(
            wiki.id,
            page.slug,
            page.markdown,
            DEFAULT_WIKI_HISTORY_RETENTION,
            `meeting:${sourceName.slice(0, 40)}`,
          ).catch(() => {});
        }
      }
      page.markdown = candidateMarkdown;
      appendedSectionHeader.add(page.slug);
      updatedSlugs.add(page.slug);
      appliedFactIds.push(f.id);
    }

    return {
      factCount: appliedFactIds.length,
      appliedFactIds,
      skippedCount: Math.max(0, facts.length - appliedFactIds.length),
      updatedSlugs: [...updatedSlugs],
      newConflicts: [],
    };
  }

  const slugTitleMap: Record<WikiPageSlug, string> = {
    'stance-and-redlines': tr('立场与底线红线'),
    'facts-and-metrics': tr('核心数据与事实'),
    'product-and-tech': tr('产品与技术架构'),
    'objections-and-comp': tr('竞品与异议拆解'),
  };
  const factsText = validFacts
    .map((f) => {
      const ts = formatFactTimestamp(f.quoteStartMs);
      return `### [${slugTitleMap[f.targetSlug] ?? f.targetSlug}] ${f.title}${ts}\n${f.content}`;
    })
    .join('\n\n');

  const beforeBySlug = new Map<WikiPageSlug, string>(
    wiki.pages.map((p) => [p.slug, p.markdown.trim()]),
  );

  const res = await compileSourceIntoWiki(wiki, sourceName, factsText, callLlm, options);

  const changedSlugs = new Set<WikiPageSlug>();
  const addedBySlug = new Map<WikiPageSlug, string>();
  for (const page of wiki.pages) {
    const prevMd = beforeBySlug.get(page.slug) ?? '';
    const nextMd = page.markdown.trim();
    if (nextMd !== prevMd) {
      changedSlugs.add(page.slug);
      const prevLines = new Set(prevMd.split('\n').map((l) => l.trim()).filter(Boolean));
      const addedLines = nextMd
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l && !prevLines.has(l));
      if (addedLines.length > 0) {
        addedBySlug.set(page.slug, addedLines.join('\n'));
      }
    }
  }

  if (changedSlugs.size === 0 && res.newConflicts.length === 0) {
    return {
      factCount: 0,
      appliedFactIds: [],
      skippedCount: facts.length,
      updatedSlugs: [],
      newConflicts: [],
    };
  }

  const appliedFactIds = resolveAppliedMeetingFactIds(
    validFacts,
    changedSlugs,
    addedBySlug,
    res.newConflicts,
  );

  return {
    factCount: appliedFactIds.length,
    appliedFactIds,
    skippedCount: Math.max(0, facts.length - appliedFactIds.length),
    updatedSlugs: [...changedSlugs],
    newConflicts: res.newConflicts,
  };
}

const FACT_STOP_BIGRAMS = new Set([
  '我们', '他们', '这个', '那个', '可以', '需要', '要求', '进行', '通过', '支持',
  '提供', '使用', '相关', '目前', '已经', '没有', '不能', '应该', '必须', '主要',
  '核心', '会议', '要点', '情况', '问题', '方案', '系统', '项目', '客户', '方面',
  '工作', '时间', '内容', '实现', '完成', '保证', '确保', '针对', '以及', '或者',
]);

function normalizeEvidenceText(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/\[(?:来源|Source)[:：][^\]]*\]/g, ' ')
    .replace(/[*_`#>~]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractFactEvidenceFeatures(fact: { title: string; content: string }): {
  normTitle: string;
  normContent: string;
  anchors: Set<string>;
  bigrams: Set<string>;
} {
  const normTitle = normalizeEvidenceText(fact.title);
  const normContent = normalizeEvidenceText(fact.content);
  const combined = `${normTitle} ${normContent}`.trim();

  const anchors = new Set<string>();
  const numMatches = combined.match(/\d+(?:\.\d+)?%?/g) ?? [];
  for (const m of numMatches) {
    if (m.length >= 2 || m.endsWith('%')) anchors.add(m);
  }
  const latinMatches = combined.match(/[a-z][a-z0-9_-]{1,}/g) ?? [];
  for (const m of latinMatches) {
    if (m.length >= 2) anchors.add(m);
  }

  const bigrams = new Set<string>();
  const cjkRuns = combined.match(/[\u4e00-\u9fff]{2,}/g) ?? [];
  for (const run of cjkRuns) {
    for (let i = 0; i < run.length - 1; i++) {
      const bg = run.slice(i, i + 2);
      if (!FACT_STOP_BIGRAMS.has(bg)) {
        bigrams.add(bg);
      }
    }
  }

  return { normTitle, normContent, anchors, bigrams };
}

function isFactEvidencedInText(
  fact: { title: string; content: string },
  evidenceText: string,
  sharedBigrams: Set<string>,
  sharedAnchors: Set<string>,
  duplicateTitles: Set<string>,
): boolean {
  const normEvidence = normalizeEvidenceText(evidenceText);
  if (!normEvidence) return false;
  const compactEvidence = normEvidence.replace(/[\s\p{P}\p{S}]+/gu, '');

  const { normTitle, normContent, anchors, bigrams } = extractFactEvidenceFeatures(fact);
  const compactTitle = normTitle.replace(/[\s\p{P}\p{S}]+/gu, '');
  const compactContent = normContent.replace(/[\s\p{P}\p{S}]+/gu, '');

  // 1. Direct non-generic unique title match
  if (
    compactTitle.length >= 2 &&
    normTitle !== '会议要点' &&
    normTitle !== english['会议要点'].toLowerCase() &&
    !duplicateTitles.has(normTitle) &&
    compactEvidence.includes(compactTitle)
  ) {
    return true;
  }

  // 2. Direct full content match
  if (compactContent.length >= 4 && compactEvidence.includes(compactContent)) {
    return true;
  }

  // 3. Distinctive numeric metrics / Latin acronyms (unique within batch)
  const distinctiveAnchors = [...anchors].filter((a) => !sharedAnchors.has(a));
  const matchedDistinctiveAnchors = distinctiveAnchors.filter((a) => normEvidence.includes(a));
  const distinctiveBigrams = [...bigrams].filter((b) => !sharedBigrams.has(b));
  const matchedDistinctiveBigrams = distinctiveBigrams.filter((b) => compactEvidence.includes(b));

  if (matchedDistinctiveAnchors.length > 0) {
    // A matching distinctive numeric/metric anchor or >=2 anchors or anchor + bigram strongly confirms presence
    const hasNumericOrLongAnchor = matchedDistinctiveAnchors.some((a) => /\d/.test(a) || a.length >= 3);
    if (matchedDistinctiveAnchors.length >= 2 || matchedDistinctiveBigrams.length >= 1 || hasNumericOrLongAnchor) {
      return true;
    }
  }

  // 4. Distinctive CJK bigram overlap (tolerates Chinese paraphrasing while excluding omitted facts)
  if (distinctiveBigrams.length > 0) {
    const minNeeded = distinctiveBigrams.length === 1 ? 1 : 2;
    if (matchedDistinctiveBigrams.length >= minNeeded) {
      return true;
    }
  }

  // Fallback when every token was shared across similar facts: require >= 50% of all non-stopword bigrams
  if (distinctiveBigrams.length === 0 && distinctiveAnchors.length === 0 && bigrams.size > 0) {
    let allMatched = 0;
    for (const bg of bigrams) {
      if (compactEvidence.includes(bg)) allMatched += 1;
    }
    if (allMatched >= Math.max(2, Math.ceil(bigrams.size * 0.5))) {
      return true;
    }
  }

  return false;
}

function resolveAppliedMeetingFactIds(
  validFacts: Array<{ id: string; targetSlug: WikiPageSlug; title: string; content: string }>,
  changedSlugs: Set<WikiPageSlug>,
  addedBySlug: Map<WikiPageSlug, string>,
  newConflicts: WikiConflictItem[],
): string[] {
  const conflictSlugs = new Set<WikiPageSlug>(newConflicts.map((c) => c.pageSlug));
  const evidenceBySlug = new Map<WikiPageSlug, string>();
  for (const [slug, added] of addedBySlug.entries()) {
    evidenceBySlug.set(slug, added);
  }
  for (const conflict of newConflicts) {
    const piece = `${conflict.topic} ${conflict.incomingClaim}`;
    const prev = evidenceBySlug.get(conflict.pageSlug) ?? '';
    evidenceBySlug.set(conflict.pageSlug, prev ? `${prev}\n${piece}` : piece);
  }
  const combinedEvidence = [...evidenceBySlug.values()].join('\n');

  const factsPerSlug = new Map<WikiPageSlug, number>();
  const bigramFreq = new Map<string, number>();
  const anchorFreq = new Map<string, number>();
  const titleFreq = new Map<string, number>();

  for (const f of validFacts) {
    factsPerSlug.set(f.targetSlug, (factsPerSlug.get(f.targetSlug) ?? 0) + 1);
    const feat = extractFactEvidenceFeatures(f);
    if (feat.normTitle) {
      titleFreq.set(feat.normTitle, (titleFreq.get(feat.normTitle) ?? 0) + 1);
    }
    for (const bg of feat.bigrams) {
      bigramFreq.set(bg, (bigramFreq.get(bg) ?? 0) + 1);
    }
    for (const a of feat.anchors) {
      anchorFreq.set(a, (anchorFreq.get(a) ?? 0) + 1);
    }
  }

  const sharedBigrams = new Set<string>(
    [...bigramFreq.entries()].filter(([, c]) => c > 1).map(([k]) => k),
  );
  const sharedAnchors = new Set<string>(
    [...anchorFreq.entries()].filter(([, c]) => c > 1).map(([k]) => k),
  );
  const duplicateTitles = new Set<string>(
    [...titleFreq.entries()].filter(([, c]) => c > 1).map(([k]) => k),
  );

  const appliedFactIds: string[] = [];
  for (const f of validFacts) {
    const slugTouched = changedSlugs.has(f.targetSlug) || conflictSlugs.has(f.targetSlug);
    const countOnSlug = factsPerSlug.get(f.targetSlug) ?? 0;

    if (slugTouched && countOnSlug === 1) {
      // Single fact targeting this changed/conflicted page: credit legitimate paraphrases directly
      appliedFactIds.push(f.id);
      continue;
    }

    if (slugTouched && countOnSlug > 1) {
      // Multiple facts targeted the same slug: verify each fact individually against the diff & conflicts
      const slugEvidence = evidenceBySlug.get(f.targetSlug) ?? '';
      if (
        isFactEvidencedInText(f, slugEvidence, sharedBigrams, sharedAnchors, duplicateTitles) ||
        isFactEvidencedInText(f, combinedEvidence, sharedBigrams, sharedAnchors, duplicateTitles)
      ) {
        appliedFactIds.push(f.id);
      }
      continue;
    }

    // Fact targeted an untouched slug: credit only if LLM re-filed it into another changed page/conflict
    if (isFactEvidencedInText(f, combinedEvidence, sharedBigrams, sharedAnchors, duplicateTitles)) {
      appliedFactIds.push(f.id);
    }
  }

  return appliedFactIds;
}

export type WikiQaCaptureDraft = WikiQaDraft & {
  sourceId?: string;
};

export interface QaCaptureResult {
  created: number;
  merged: number;
  items: WikiQaItem[];
  appliedDraftIds: string[];
  appliedDraftIndices: number[];
  skippedCount: number;
}

function normalizeQaQuestionKey(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .trim();
}

export async function captureQaDraftsIntoWiki(
  wiki: WikiDetail,
  drafts: WikiQaCaptureDraft[],
  callLlm?: WikiLlmCaller,
  options?: { signal?: AbortSignal },
): Promise<QaCaptureResult> {
  const validDrafts = drafts
    .map((d, origIdx) => {
      const question = d.question.trim();
      const lead = d.lead.trim();
      const items = d.items.map((x) => x.trim()).filter(Boolean).slice(0, 4);
      const note = d.note?.trim() || undefined;
      const badge = d.badge?.trim() || undefined;
      const sourceId = typeof d.sourceId === 'string' && d.sourceId.trim() ? d.sourceId.trim() : undefined;
      return {
        ...d,
        origIndex: origIdx + 1,
        promptIndex: 0,
        sourceId,
        question,
        normQuestion: normalizeQaQuestionKey(question),
        lead: !lead && items.length === 0 ? note || tr('待补充标准回应方案') : lead,
        items,
        note,
        badge,
      };
    })
    .filter((d) => d.question.length > 0)
    .map((d, idx) => ({ ...d, promptIndex: idx + 1 }));

  if (validDrafts.length === 0) {
    return {
      created: 0,
      merged: 0,
      items: [],
      appliedDraftIds: [],
      appliedDraftIndices: [],
      skippedCount: drafts.length,
    };
  }

  const buildAppliedTracking = (appliedOrigIndices: Set<number>) => {
    const appliedDraftIndices = [...appliedOrigIndices].sort((a, b) => a - b);
    const appliedDraftIds: string[] = [];
    const seenIds = new Set<string>();
    for (const d of validDrafts) {
      if (!appliedOrigIndices.has(d.origIndex) || !d.sourceId || seenIds.has(d.sourceId)) continue;
      seenIds.add(d.sourceId);
      appliedDraftIds.push(d.sourceId);
    }
    const skippedCount = Math.max(0, drafts.length - appliedOrigIndices.size);
    return { appliedDraftIds, appliedDraftIndices, skippedCount };
  };

  const now = new Date().toISOString();
  const canCallLlm = canRunWikiCompilerLlm(callLlm);

  if (canCallLlm) {
    try {
      const llm = callLlm ?? defaultLlmCaller;
      const existingList = wiki.qaItems
        .map(
          (q) =>
            `- id: ${q.id} | badge: ${q.badge} | question: ${q.question}${q.variants.length ? ` | variants: ${q.variants.join(' / ')}` : ''} | lead: ${q.lead} | items: ${q.items.join('；')}`,
        )
        .join('\n');
      const incomingList = validDrafts
        .map(
          (d) =>
            `${d.promptIndex}. [draftIndex=${d.promptIndex}] 提问：${d.question}\n   开口定调：${d.lead || '（无）'}\n   支撑要点：${d.items.join('；') || '（无）'}${d.note ? `\n   提醒：${d.note}` : ''}${d.badge ? `\n   建议分类：${d.badge}` : ''}`,
        )
        .join('\n\n');

      const out = await llm<QaCaptureLlmOutput>(
        withOutputLanguage(QA_CAPTURE_SYSTEM_PROMPT),
        [
          {
            text: `## 项目知识库：${wiki.name}\n\n## 现有真题库（共 ${wiki.qaItems.length} 条）\n${existingList || '（暂无已有真题）'}\n\n## 本次待入库问答（共 ${validDrafts.length} 条）\n${incomingList}`,
          },
        ],
        QA_CAPTURE_SCHEMA,
        { signal: options?.signal },
      );

      if (out && typeof out === 'object' && Array.isArray(out.operations) && out.operations.length > 0) {
        // Clone qaItems before applying LLM operations so any mid-loop failure leaves wiki.qaItems untouched for fallback.
        const stagedQaItems: WikiQaItem[] = wiki.qaItems.map((q) => ({
          ...q,
          variants: [...q.variants],
          items: [...q.items],
        }));
        let created = 0;
        let merged = 0;
        const touched: WikiQaItem[] = [];
        const byId = new Map(stagedQaItems.map((q) => [q.id, q]));
        const appliedPromptIndices = new Set<number>();
        const appliedOrigIndices = new Set<number>();
        const isOneToOneBatch = out.operations.length === validDrafts.length;

        const resolveMatchedDrafts = (
          op: NonNullable<QaCaptureLlmOutput['operations']>[number],
          opIndex: number,
          action: string,
        ) => {
          const explicitIndices: number[] = [];
          const addIfValid = (val: unknown) => {
            if (typeof val === 'number' && Number.isInteger(val) && val >= 1 && val <= validDrafts.length) {
              if (!explicitIndices.includes(val)) explicitIndices.push(val);
            }
          };
          addIfValid(op.draftIndex);
          if (Array.isArray(op.draftIndices)) {
            for (const v of op.draftIndices) addIfValid(v);
          }
          if (explicitIndices.length > 0) {
            return explicitIndices.map((idx) => validDrafts[idx - 1]);
          }

          // Fallback 1: exact normalized question match against unapplied drafts
          const candidateTexts =
            action === 'merge'
              ? [asTrimmedStr(op.addedVariant), asTrimmedStr(op.question)]
              : [asTrimmedStr(op.question), asTrimmedStr(op.addedVariant)];
          for (const candidateText of candidateTexts) {
            const key = normalizeQaQuestionKey(candidateText);
            if (!key) continue;
            const exact = validDrafts.find(
              (d) => !appliedPromptIndices.has(d.promptIndex) && d.normQuestion === key,
            );
            if (exact) return [exact];
          }

          // Fallback 2: positional mapping ONLY for 1-to-1 batches where the model omitted draftIndex
          const hasExplicitIndexField = op.draftIndex !== undefined || op.draftIndices !== undefined;
          if (
            !hasExplicitIndexField &&
            isOneToOneBatch &&
            opIndex < validDrafts.length &&
            !appliedPromptIndices.has(validDrafts[opIndex].promptIndex)
          ) {
            return [validDrafts[opIndex]];
          }

          return [];
        };

        out.operations.forEach((op, i) => {
          if (!op || typeof op !== 'object') return;
          const cleanBullets = asStrList(op.items).slice(0, 3);
          const action = asTrimmedStr(op.action);
          const targetId = asTrimmedStr(op.targetId);
          const target = action === 'merge' && targetId ? byId.get(targetId) : undefined;
          const opLead = asTrimmedStr(op.lead);
          const opNote = asTrimmedStr(op.note);
          const opBadge = asTrimmedStr(op.badge);
          const matchedDrafts = resolveMatchedDrafts(op, i, action);
          const srcDraft = matchedDrafts[0];

          const markMatchedApplied = () => {
            for (const d of matchedDrafts) {
              appliedPromptIndices.add(d.promptIndex);
              appliedOrigIndices.add(d.origIndex);
            }
          };

          if (target) {
            const candidateVariants = [
              asTrimmedStr(op.addedVariant),
              ...matchedDrafts.map((d) => d.question),
            ].filter(Boolean);
            for (const candidateVariant of candidateVariants) {
              if (
                candidateVariant !== target.question &&
                !target.variants.includes(candidateVariant) &&
                target.variants.length < 6
              ) {
                target.variants = [...target.variants, candidateVariant];
              }
            }
            if (opLead) target.lead = opLead;
            if (cleanBullets.length > 0) target.items = cleanBullets;
            if (opNote) target.note = opNote;
            if (opBadge) target.badge = opBadge.slice(0, 28);
            target.hits += 1;
            target.updatedAt = now;
            merged += 1;
            touched.push(target);
            markMatchedApplied();
          } else {
            const qText = asTrimmedStr(op.question) || srcDraft?.question || '';
            if (!qText) return;
            const noteVal = opNote || srcDraft?.note;
            const extraVariants: string[] = [];
            for (const d of matchedDrafts) {
              if (d.question && d.question !== qText && !extraVariants.includes(d.question) && extraVariants.length < 6) {
                extraVariants.push(d.question);
              }
            }
            const createdItem: WikiQaItem = {
              id: newItemId('qa'),
              badge: (opBadge || srcDraft?.badge || tr('答辩真题')).slice(0, 28),
              question: qText,
              variants: extraVariants,
              lead: opLead || srcDraft?.lead || noteVal || tr('待补充标准回应方案'),
              items: cleanBullets.length > 0 ? cleanBullets : (srcDraft?.items ?? []),
              ...(noteVal ? { note: noteVal } : {}),
              ...(srcDraft?.deckName ? { deckName: srcDraft.deckName } : {}),
              hits: 1,
              createdAt: now,
              updatedAt: now,
            };
            stagedQaItems.unshift(createdItem);
            byId.set(createdItem.id, createdItem);
            created += 1;
            touched.push(createdItem);
            markMatchedApplied();
          }
        });

        if (created + merged > 0) {
          wiki.qaItems = stagedQaItems;
          return {
            created,
            merged,
            items: touched,
            ...buildAppliedTracking(appliedOrigIndices),
          };
        }
      }
    } catch (err) {
      if (options?.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) throw err;
      console.warn('[wiki] LLM Q&A dedup failed, falling back to local similarity merge:', err);
    }
  }

  // Deterministic local similarity fallback (works offline or if LLM call errors)
  let created = 0;
  let merged = 0;
  const touched: WikiQaItem[] = [];
  const appliedOrigIndices = new Set<number>();
  for (const draft of validDrafts) {
    const [match] = detectSimilarQaItems(wiki.qaItems, [draft.question], 0.55);
    const existing = match?.matchedId ? wiki.qaItems.find((q) => q.id === match.matchedId) : undefined;
    if (existing) {
      if (draft.question !== existing.question && !existing.variants.includes(draft.question)) {
        existing.variants = [...existing.variants, draft.question].slice(0, 6);
      }
      if (draft.lead) existing.lead = draft.lead;
      if (draft.items.length > 0) existing.items = draft.items;
      if (draft.note) existing.note = draft.note;
      existing.hits += 1;
      existing.updatedAt = now;
      merged += 1;
      touched.push(existing);
      appliedOrigIndices.add(draft.origIndex);
    } else {
      const item: WikiQaItem = {
        id: newItemId('qa'),
        badge: (draft.badge || tr('答辩真题')).slice(0, 28),
        question: draft.question,
        variants: [],
        lead: draft.lead,
        items: draft.items,
        ...(draft.note ? { note: draft.note } : {}),
        ...(draft.deckName ? { deckName: draft.deckName } : {}),
        hits: 1,
        createdAt: now,
        updatedAt: now,
      };
      wiki.qaItems.unshift(item);
      created += 1;
      touched.push(item);
      appliedOrigIndices.add(draft.origIndex);
    }
  }
  return {
    created,
    merged,
    items: touched,
    ...buildAppliedTracking(appliedOrigIndices),
  };
}

export async function applyConflictResolution(
  wiki: WikiDetail,
  conflictId: string,
  choice: 'keep' | 'adopt',
  callLlm?: WikiLlmCaller,
  options?: { signal?: AbortSignal },
): Promise<WikiConflictItem | null> {
  const idx = wiki.conflicts.findIndex((c) => c.id === conflictId);
  if (idx === -1) return null;
  const conflict = wiki.conflicts[idx];

  const removeConflict = () => {
    const curIdx = wiki.conflicts.findIndex((c) => c.id === conflict.id);
    if (curIdx !== -1) wiki.conflicts.splice(curIdx, 1);
  };

  if (choice === 'keep') {
    removeConflict();
    return conflict;
  }

  const page = wiki.pages.find((p) => p.slug === conflict.pageSlug);
  if (!page) {
    removeConflict();
    return conflict;
  }

  const canCallLlm = canRunWikiCompilerLlm(callLlm);
  if (canCallLlm) {
    try {
      const llm = callLlm ?? defaultLlmCaller;
      const citePrefix = uiLocale() === 'en' ? 'Source' : '来源';
      const out = await llm<{ markdown?: string }>(
        withOutputLanguage(CONFLICT_RESOLVE_PROMPT, { wiki: true }),
        [
          {
            text: `## 目标页面（${page.title}）\n${page.markdown}\n\n## 口径裁决\n- 主题：${conflict.topic}\n- 原口径：${conflict.existingClaim}（${conflict.existingSource}）\n- 采纳新口径：${conflict.incomingClaim}（[${citePrefix}: ${conflict.incomingSource}]）`,
          },
        ],
        CONFLICT_RESOLVE_SCHEMA,
        { signal: options?.signal },
      );
      if (typeof out?.markdown === 'string' && out.markdown.trim()) {
        const rawMarkdown = out.markdown.trim();
        const clampedMarkdown = clampStance(page.slug, rawMarkdown);
        assertSafeWikiPageOverwrite(page, rawMarkdown, clampedMarkdown, {
          ignoredCitations: conflict.existingSource ? [conflict.existingSource] : undefined,
        });
        if (isSafeWikiId(wiki.id) && !isPlaceholderPage(page.markdown)) {
          await saveWikiPageHistorySnapshot(
            wiki.id,
            page.slug,
            page.markdown,
            DEFAULT_WIKI_HISTORY_RETENTION,
            `conflict:${conflict.topic.slice(0, 40)}`,
          ).catch(() => {});
        }
        page.markdown = clampedMarkdown;
        removeConflict();
        return conflict;
      }
    } catch (err) {
      if (options?.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
        throw err;
      }
      console.warn('[wiki] LLM conflict apply failed, using deterministic append:', err);
    }
  }

  // Deterministic fallback when offline or when LLM output was rejected
  const base = isPlaceholderPage(page.markdown) ? `# ${page.title}\n` : page.markdown.trimEnd();
  const candidateMarkdown = (tr('{0}\n\n- **{1}（最新确认口径）**：{2} [来源: {3}]', base, conflict.topic, conflict.incomingClaim, conflict.incomingSource) + '\n');
  if (isSafeWikiId(wiki.id) && !isPlaceholderPage(page.markdown)) {
    await saveWikiPageHistorySnapshot(
      wiki.id,
      page.slug,
      page.markdown,
      DEFAULT_WIKI_HISTORY_RETENTION,
      `conflict:${conflict.topic.slice(0, 40)}`,
    ).catch(() => {});
  }
  page.markdown = clampStance(page.slug, candidateMarkdown);
  removeConflict();
  return conflict;
}

// ── AI Smart Grouping for Uncategorized Proposals ─────────────────────────────

const CLUSTER_SYSTEM_PROMPT = `你是 Auro 演示方案工作区的项目整理助手。
你会收到「已有项目空间列表」以及一批「未归类 PPT 文稿标题列表」。
请识别具有明确共同品牌、产品线、客户或主题的文稿，输出简洁合理的归类建议：
1. 若某几份未归类文稿明确属于某个已有项目（结合项目名称和简介判断），输出 \`action: "assign"\` 并填准确的 \`targetProjectId\`（单份高置信度也可归入已有项目）。
2. 若有 **2 份及以上**未归类文稿共享同一明确产品/客户主题且暂无对应项目，输出 \`action: "create"\`，给出简洁大气的项目名 \`projectName\`（≤ 16 字）和一句话简介 \`description\`（≤ 48 字）。
3. 每份文稿 key 最多只能出现在一个分组中；确实零散、无明显归属的文稿不要强行编组，直接忽略即可。`;

const CLUSTER_SCHEMA = {
  type: 'OBJECT',
  properties: {
    clusters: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          action: { type: 'STRING', enum: ['assign', 'create'] },
          targetProjectId: { type: 'STRING', description: 'action=assign 时填已有项目 id；create 时留空' },
          projectName: { type: 'STRING', description: '目标项目名称' },
          description: { type: 'STRING', description: '新建项目的一句话简介' },
          proposalKeys: { type: 'ARRAY', items: { type: 'STRING' } },
          reason: { type: 'STRING', description: '归类理由，不超过 28 字' },
        },
        required: ['action', 'targetProjectId', 'projectName', 'description', 'proposalKeys', 'reason'],
      },
    },
  },
  required: ['clusters'],
};

interface ClusterLlmOutput {
  clusters?: Array<{
    action?: 'assign' | 'create';
    targetProjectId?: string;
    projectName?: string;
    description?: string;
    proposalKeys?: string[];
    reason?: string;
  }>;
}

function normalizeTitleForPrefix(title: string): string {
  return title.replace(/[《》【】\[\]()（）·\-_—:：,，。.\s]+/g, '').trim();
}

function commonLeadingPrefix(a: string, b: string): string {
  const max = Math.min(a.length, b.length);
  let i = 0;
  while (i < max && a[i].toLowerCase() === b[i].toLowerCase()) i += 1;
  return a.slice(0, i);
}

function isMeaningfulClusterPrefix(prefix: string): boolean {
  const cjk = prefix.match(/[\u4e00-\u9fa5]/g)?.length ?? 0;
  if (cjk >= 2) return true;
  return /^[A-Za-z][A-Za-z0-9]{3,}$/.test(prefix);
}

function compactClusterLabel(prefix: string): string {
  const trimmed = prefix.replace(/[·\-_—:：,，。.\s]+$/g, '').trim();
  const asciiWord = trimmed.match(/^[A-Za-z][A-Za-z0-9]{2,14}/);
  if (asciiWord) return asciiWord[0];
  return trimmed.length > 6 ? trimmed.slice(0, 6) : trimmed;
}

function heuristicClusters(
  proposals: WikiClusterProposalInput[],
  existingProjects: WikiSummary[],
): WikiClusterSuggestion[] {
  const active = existingProjects.filter((p) => !p.archived);
  const used = new Set<string>();
  const out: WikiClusterSuggestion[] = [];

  // 1) Match against existing project names
  for (const proj of active) {
    const core = proj.name.replace(/解决方案|项目空间|项目|方案|平台|系统/g, '').trim();
    if (core.length < 2) continue;
    const matched = proposals.filter(
      (p) => !used.has(p.key) && p.title.toLowerCase().includes(core.toLowerCase()),
    );
    if (matched.length > 0) {
      matched.forEach((m) => used.add(m.key));
      out.push({
        id: newItemId('cl'),
        action: 'assign',
        targetProjectId: proj.id,
        projectName: proj.name,
        description: proj.description,
        proposalKeys: matched.map((m) => m.key),
        reason: tr('标题包含「{0}」，与已有项目高度匹配', core),
      });
    }
  }

  // 2) Cluster remaining proposals by shared meaningful leading prefix (handles with/without separators)
  const remaining = proposals
    .filter((p) => !used.has(p.key))
    .map((p) => ({ prop: p, norm: normalizeTitleForPrefix(p.title) }))
    .filter((x) => x.norm.length >= 2);

  for (let i = 0; i < remaining.length; i++) {
    const seed = remaining[i];
    if (used.has(seed.prop.key)) continue;

    // Find all peers sharing a meaningful leading prefix with seed
    const peers: Array<{ prop: WikiClusterProposalInput; prefix: string }> = [];
    for (let j = i + 1; j < remaining.length; j++) {
      const cand = remaining[j];
      if (used.has(cand.prop.key)) continue;
      const prefix = commonLeadingPrefix(seed.norm, cand.norm);
      if (isMeaningfulClusterPrefix(prefix)) {
        peers.push({ prop: cand.prop, prefix });
      }
    }
    if (peers.length === 0) continue;

    // Use the shortest shared prefix across the cluster as its clean label
    let clusterPrefix = peers[0].prefix;
    for (const peer of peers.slice(1)) {
      clusterPrefix = commonLeadingPrefix(clusterPrefix, peer.prefix);
    }
    if (!isMeaningfulClusterPrefix(clusterPrefix)) continue;

    const label = compactClusterLabel(clusterPrefix);
    const groupProps = [seed.prop, ...peers.map((p) => p.prop)];
    groupProps.forEach((g) => used.add(g.key));
    out.push({
      id: newItemId('cl'),
      action: 'create',
      projectName: tr('{0}项目空间', label),
      description: tr('围绕「{0}」主题整理的演示方案与知识资料空间。', label),
      proposalKeys: groupProps.map((g) => g.key),
      reason: tr('{0} 份文稿共享「{1}」核心主题', groupProps.length, label),
    });
  }

  return out;
}

export async function suggestProposalClusters(
  proposals: WikiClusterProposalInput[],
  existingProjects: WikiSummary[],
  callLlm?: WikiLlmCaller,
  options?: { signal?: AbortSignal },
): Promise<WikiClusterSuggestion[]> {
  if (proposals.length === 0) return [];
  const activeProjects = existingProjects.filter((p) => !p.archived);
  const validKeySet = new Set(proposals.map((p) => p.key));
  const projectById = new Map(activeProjects.map((p) => [p.id, p]));

  const canCallLlm = canRunWikiCompilerLlm(callLlm);
  if (canCallLlm) {
    try {
      const llm = callLlm ?? defaultLlmCaller;
      const projText =
        activeProjects.length > 0
          ? activeProjects
              .map((p) => `- id=${p.id}｜名称=${p.name}｜简介=${p.description || '无'}`)
              .join('\n')
          : '（暂无已有项目空间）';
      const propText = proposals
        .map((p) => `- key=${p.key}｜标题=${p.title}｜来源=${p.sourceKind}｜${p.slideCount}页`)
        .join('\n');

      const out = await llm<ClusterLlmOutput>(
        withOutputLanguage(CLUSTER_SYSTEM_PROMPT),
        [{ text: `## 已有项目空间\n${projText}\n\n## 未归类文稿列表\n${propText}` }],
        CLUSTER_SCHEMA,
        { signal: options?.signal },
      );

      const safeOut = out && typeof out === 'object' && !Array.isArray(out) ? out : {};
      const usedKeys = new Set<string>();
      const validClusters: WikiClusterSuggestion[] = [];
      const rawClusters = Array.isArray(safeOut.clusters) ? safeOut.clusters : [];

      for (const item of rawClusters) {
        if (!item || typeof item !== 'object') continue;
        const rawKeys = Array.isArray(item.proposalKeys) ? item.proposalKeys : [];
        const keys = rawKeys.filter((k): k is string => typeof k === 'string' && validKeySet.has(k) && !usedKeys.has(k));
        if (keys.length === 0) continue;

        const action = asTrimmedStr(item.action);
        const targetProjectId = asTrimmedStr(item.targetProjectId);
        const projectName = asTrimmedStr(item.projectName);
        const description = asTrimmedStr(item.description);
        const reason = asTrimmedStr(item.reason);

        if (action === 'assign' && targetProjectId) {
          const target = projectById.get(targetProjectId);
          if (!target) continue;
          keys.forEach((k) => usedKeys.add(k));
          validClusters.push({
            id: newItemId('cl'),
            action: 'assign',
            targetProjectId: target.id,
            projectName: target.name,
            description: target.description,
            proposalKeys: keys,
            reason: reason || tr('主题与已有项目高度一致'),
          });
        } else if (action === 'create' && keys.length >= 2 && projectName) {
          keys.forEach((k) => usedKeys.add(k));
          validClusters.push({
            id: newItemId('cl'),
            action: 'create',
            projectName: projectName.slice(0, 24),
            description: description || tr('围绕「{0}」整理的方案与项目知识空间。', projectName),
            proposalKeys: keys,
            reason: reason || tr('{0} 份文稿属于同一主题', keys.length),
          });
        }
      }

      if (validClusters.length > 0) return validClusters;
    } catch (err) {
      console.warn('[wiki] LLM cluster suggestion failed, falling back to heuristic:', err);
    }
  }

  return heuristicClusters(proposals, activeProjects);
}
