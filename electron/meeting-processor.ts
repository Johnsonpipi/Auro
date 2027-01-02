import { tr } from './i18n';
import { withOutputLanguage } from './output-language';
import { sleepAbortable } from './cli-runtime';
import { generateJson, LlmError, type Part } from './llm';
import { formatMeetingTimestamp, newMeetingItemId } from './meeting-store';
import { activeCardModel, settingsView } from './settings';
import type {
  MeetingSession,
  MeetingSummary,
  MemoryCandidate,
  MemoryQuestionTag,
  WikiDetail,
  WikiPageSlug,
} from './types';
import { isPlaceholderPage, WIKI_PAGE_SPECS } from './wiki-store';

export type MeetingLlmCaller = <T>(
  systemPrompt: string,
  parts: Part[],
  responseSchema: object,
  options?: { signal?: AbortSignal },
) => Promise<T>;

const RETRYABLE_MEETING_LLM_STATUS = new Set([408, 429, 500, 502, 503, 504, 529]);

export function isRetryableMeetingLlmError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.name === 'AbortError') return false;
  if ((err as { isIdleTimeout?: boolean }).isIdleTimeout) return true;
  if (err instanceof LlmError) return RETRYABLE_MEETING_LLM_STATUS.has(err.status);
  const status = (err as { status?: unknown }).status;
  if (typeof status === 'number' && status > 0) return RETRYABLE_MEETING_LLM_STATUS.has(status);
  if (err instanceof TypeError) return true;
  return /fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|socket hang up|ERR_HTTP2|UND_ERR/i.test(
    err.message || '',
  );
}

export async function withMeetingLlmRetry<T>(
  fn: () => Promise<T>,
  options?: { signal?: AbortSignal; maxRetries?: number; baseDelayMs?: number },
): Promise<T> {
  const maxRetries = options?.maxRetries ?? 2;
  const baseDelayMs = options?.baseDelayMs ?? 1500;
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (options?.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) throw err;
      if (!isRetryableMeetingLlmError(err) || attempt >= maxRetries) throw err;
      const jitter = baseDelayMs > 0 ? Math.round(Math.random() * Math.min(400, baseDelayMs)) : 0;
      const delayMs = baseDelayMs * 2 ** attempt + jitter;
      await sleepAbortable(delayMs, options?.signal);
    }
  }
}

const defaultLlmCaller: MeetingLlmCaller = <T>(
  systemPrompt: string,
  parts: Part[],
  responseSchema: object,
  options?: { signal?: AbortSignal },
) =>
  withMeetingLlmRetry(
    () => generateJson<T>(activeCardModel(), systemPrompt, parts, responseSchema, { signal: options?.signal }),
    { signal: options?.signal },
  );

const VALID_SLUGS = new Set<WikiPageSlug>(WIKI_PAGE_SPECS.map((p) => p.slug));
const VALID_TAGS = new Set<MemoryQuestionTag>(['gap', 'frequent', 'objection']);

const MAX_SINGLE_PASS_CHARS = 24_000;
const CHUNK_TARGET_CHARS = 18_000;

const PROCESS_SYSTEM_PROMPT = `你是 Auro 的「会议纪要与项目 Memory 提炼专家」。
你将收到一场会议/汇报的完整转写实录（含毫秒/分秒时间戳、说话人角色、关联 PPT 页码及用户场中打的星标备注），以及当前关联项目已有的知识库快照（若有）。

你的任务是产出两部分高质量结构化内容（简体中文）：

### 一、本场会议纪要（summary）
- \`headline\`：一句话定调本场会议的核心结果或最大进展（≤ 60 字）。
- \`keyPoints\`：3～6 条关键讨论脉络（每条精炼清晰，保留关键数字与结论）。
- \`decisions\`：现场明确拍板、确认的共识或决定（没有则返回空数组）。
- \`actionItems\`：双方待办跟进事项（带明确责任方 \`owner\`，未提及则留空字符串）。

### 二、值得长期沉淀的项目 Memory 候选卡（facts & questions）
只提炼**跨会话有长期复用价值**的信息，过滤寒暄、口水话和临时琐事；如果项目现有知识库里**已经一字不差记录过相同事实**，不要重复提取。

1. **知识页事实卡（\`facts\`）**：对齐项目的 4 个知识维度：
   - \`stance-and-redlines\`（立场与底线红线）：客户/决策人核心诉求、偏好、合规/商务硬约束、交付死线。
   - \`facts-and-metrics\`（核心数据与事实）：会上透露的新业务规模、预算区间、现状痛点数据、真实案例指标。
   - \`product-and-tech\`（产品与技术架构）：新确认的集成方式、部署边界、性能/接口要求、交付范围。
   - \`objections-and-comp\`（竞品与异议拆解）：提及的竞品动态、对比口径、采购/技术异议及有效回应框架。
   - 每条必须标注最相关的原话时间点 \`quoteSeconds\`（整数秒，对应转写中的 \`[MM:SS]\`）与简短原话摘录 \`quoteText\`（≤ 60 字）。
   - **口径冲突预警**：若会上新确认的数字、排期、定价或结论与现有项目知识库中的旧口径明显矛盾，必须填写 \`conflictExistingClaim\` 和 \`conflictReason\`（无冲突则均返回空字符串）。

2. **问题与待补方案卡（\`questions\`）**：
   - 提炼会上对方提出的尖锐问题、异议、或**现场没答透、需要会后补材料/下次 PPT 重点回应的问题**。
   - \`tag\` 取值：\`gap\`（现场未答透/待补方案）、\`frequent\`（高频追问）、\`objection\`（质疑与异议）。
   - \`badge\`：简短分类标签（≤ 8 字，如「数据安全」「商务报价」「待补方案」「交付周期」）。
   - \`lead\`（≤ 45 字推荐开口首句）、\`items\`（2～3 条核心支撑要点，每条 ≤ 36 字）、\`note\`（待补材料/翻页/兜底提醒，≤ 36 字）。
   - 同样标注 \`quoteSeconds\` 与 \`quoteText\`。

严格忠实转写原意，绝不编造会上未出现的数字、客户名或承诺。`;

const PROCESS_SCHEMA = {
  type: 'OBJECT',
  properties: {
    summary: {
      type: 'OBJECT',
      properties: {
        headline: { type: 'STRING' },
        keyPoints: { type: 'ARRAY', items: { type: 'STRING' } },
        decisions: { type: 'ARRAY', items: { type: 'STRING' } },
        actionItems: {
          type: 'ARRAY',
          items: {
            type: 'OBJECT',
            properties: {
              text: { type: 'STRING' },
              owner: { type: 'STRING' },
            },
            required: ['text', 'owner'],
          },
        },
      },
      required: ['headline', 'keyPoints', 'decisions', 'actionItems'],
    },
    facts: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          targetSlug: {
            type: 'STRING',
            enum: ['stance-and-redlines', 'facts-and-metrics', 'product-and-tech', 'objections-and-comp'],
          },
          title: { type: 'STRING' },
          content: { type: 'STRING' },
          quoteSeconds: { type: 'INTEGER' },
          quoteText: { type: 'STRING' },
          conflictExistingClaim: { type: 'STRING' },
          conflictReason: { type: 'STRING' },
        },
        required: [
          'targetSlug',
          'title',
          'content',
          'quoteSeconds',
          'quoteText',
          'conflictExistingClaim',
          'conflictReason',
        ],
      },
    },
    questions: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          badge: { type: 'STRING' },
          tag: { type: 'STRING', enum: ['gap', 'frequent', 'objection'] },
          question: { type: 'STRING' },
          lead: { type: 'STRING' },
          items: { type: 'ARRAY', items: { type: 'STRING' } },
          note: { type: 'STRING' },
          quoteSeconds: { type: 'INTEGER' },
          quoteText: { type: 'STRING' },
        },
        required: ['badge', 'tag', 'question', 'lead', 'items', 'note', 'quoteSeconds', 'quoteText'],
      },
    },
  },
  required: ['summary', 'facts', 'questions'],
};

interface RawProcessorOutput {
  summary?: {
    headline?: string;
    keyPoints?: string[];
    decisions?: string[];
    actionItems?: Array<{ text?: string; owner?: string }>;
  };
  facts?: Array<{
    targetSlug?: string;
    title?: string;
    content?: string;
    quoteSeconds?: number;
    quoteText?: string;
    conflictExistingClaim?: string;
    conflictReason?: string;
  }>;
  questions?: Array<{
    badge?: string;
    tag?: string;
    question?: string;
    lead?: string;
    items?: string[];
    note?: string;
    quoteSeconds?: number;
    quoteText?: string;
  }>;
}

const CHUNK_DIGEST_PROMPT = `你是会议记录分段压缩专家。请将下方这一段会议转写高保真提炼为结构化素材，保留所有关键事实、数字、客户诉求、拍板事项、待办、对方提问/异议与对应的时间戳 \`[MM:SS]\`，不要遗漏任何数字或原话时间点。输出简明 Markdown 摘要。`;

const CHUNK_DIGEST_SCHEMA = {
  type: 'OBJECT',
  properties: {
    digest: { type: 'STRING', description: '带 [MM:SS] 时间戳的高保真分段要点（Markdown）' },
  },
  required: ['digest'],
};

export function formatTranscriptForLlm(session: MeetingSession): string {
  const lines: string[] = [];
  for (const seg of session.segments) {
    const ts = formatMeetingTimestamp(seg.startMs);
    const sp = seg.speaker === 'self' ? '[我方]' : seg.speaker === 'other' ? '[对方]' : '[现场]';
    const slide = seg.slideIndex ? ` [P${seg.slideIndex}]` : '';
    const star = seg.starred ? ' ⭐' : '';
    lines.push(`[${ts}] ${sp}${slide}${star} ${seg.text}`);
  }
  return lines.join('\n');
}

const MAX_WIKI_SNAPSHOT_TOTAL_CHARS = 24_000;
const MAX_WIKI_SNAPSHOT_PAGE_CHARS = 8_000;

function trimMarkdownPreservingSections(markdown: string, maxChars: number): string {
  const trimmed = markdown.trim();
  if (trimmed.length <= maxChars) return trimmed;

  // Split by Markdown section headings so we keep complete sections + tail additions instead of blindly chopping
  const sections = trimmed.split(/\n(?=#{1,3}\s+)/);
  const kept: string[] = [];
  let used = 0;
  const tailReserve = Math.min(1_200, Math.floor(maxChars * 0.22));
  const headBudget = Math.max(500, maxChars - tailReserve - 60);

  for (const sec of sections) {
    if (used + sec.length + 1 <= headBudget) {
      kept.push(sec);
      used += sec.length + 1;
    } else if (kept.length === 0) {
      kept.push(sec.slice(0, headBudget).trimEnd());
      used = headBudget;
      break;
    } else {
      break;
    }
  }

  const headBlock = kept.join('\n').trimEnd();
  if (headBlock.length >= trimmed.length) return trimmed;

  // Preserve the tail of the page as well (recently appended facts/conflicts often live near the bottom)
  const remaining = trimmed.slice(headBlock.length).trim();
  if (remaining.length <= tailReserve) {
    return `${headBlock}\n${remaining}`;
  }
  const tailSlice = remaining.slice(-tailReserve);
  const cleanTailIdx = tailSlice.indexOf('\n');
  const tail = cleanTailIdx >= 0 && cleanTailIdx < 200 ? tailSlice.slice(cleanTailIdx + 1).trim() : tailSlice.trim();
  return `${headBlock}\n\n…（中段省略，本页共 ${trimmed.length} 字）…\n\n${tail}`;
}

export function formatWikiSnapshotForLlm(wiki: WikiDetail | null): string {
  if (!wiki) return '（当前会议尚未关联具体项目知识库）';
  const parts: string[] = [`项目名称：${wiki.name}`];
  if (wiki.description) parts.push(`项目简介：${wiki.description}`);
  parts.push('');

  const filledPages = wiki.pages.filter((p) => !isPlaceholderPage(p.markdown));
  const totalFilledChars = filledPages.reduce((sum, p) => sum + p.markdown.trim().length, 0);

  // When the entire wiki fits inside the 24k total budget, send every page in FULL without slicing.
  // Otherwise, allocate generous per-page budgets (up to ~8k+ chars) with section-preserving head+tail trim.
  const pageBudgets = new Map<WikiPageSlug, number>();
  if (totalFilledChars <= MAX_WIKI_SNAPSHOT_TOTAL_CHARS) {
    for (const p of filledPages) {
      pageBudgets.set(p.slug, p.markdown.trim().length);
    }
  } else {
    let remainingBudget = MAX_WIKI_SNAPSHOT_TOTAL_CHARS;
    const stance = filledPages.find((p) => p.slug === 'stance-and-redlines');
    if (stance) {
      const stanceAlloc = Math.min(stance.markdown.trim().length, 5_000);
      pageBudgets.set('stance-and-redlines', stanceAlloc);
      remainingBudget -= stanceAlloc;
    }
    const others = filledPages.filter((p) => p.slug !== 'stance-and-redlines');
    const othersTotal = others.reduce((sum, p) => sum + p.markdown.trim().length, 0) || 1;
    const fairShare = others.length > 0 ? Math.floor(remainingBudget / others.length) : MAX_WIKI_SNAPSHOT_PAGE_CHARS;
    for (const p of others) {
      const natural = p.markdown.trim().length;
      const proportional = Math.floor((natural / othersTotal) * remainingBudget);
      const alloc = Math.min(natural, Math.max(Math.min(natural, 4_000), Math.min(MAX_WIKI_SNAPSHOT_PAGE_CHARS, Math.max(fairShare, proportional))));
      pageBudgets.set(p.slug, alloc);
    }
  }

  for (const page of wiki.pages) {
    const body = isPlaceholderPage(page.markdown)
      ? '（空页）'
      : trimMarkdownPreservingSections(page.markdown, pageBudgets.get(page.slug) ?? MAX_WIKI_SNAPSHOT_PAGE_CHARS);
    parts.push(`### ${page.slug}（${page.title}）\n${body}`);
  }

  if (wiki.conflicts.length > 0) {
    parts.push('\n### 当前待裁决口径冲突（供核对，避免重复登记相同冲突）');
    for (const c of wiki.conflicts.slice(0, 10)) {
      parts.push(
        `- [${c.pageSlug}] ${c.topic}：原口径（${c.existingSource}）${c.existingClaim} ⇄ 新口径（${c.incomingSource}）${c.incomingClaim}`,
      );
    }
  }

  if (wiki.qaItems.length > 0) {
    parts.push('\n### 已有项目问题库（避免完全重复提取）');
    for (const q of wiki.qaItems.slice(0, 40)) {
      parts.push(`- [${q.badge}] ${q.question}`);
    }
  }
  return parts.join('\n');
}

function splitTextIntoChunks(text: string, chunkChars: number): string[] {
  const lines = text.split('\n');
  const chunks: string[] = [];
  let buf: string[] = [];
  let len = 0;
  for (const line of lines) {
    if (len + line.length + 1 > chunkChars && buf.length > 0) {
      chunks.push(buf.join('\n'));
      buf = [];
      len = 0;
    }
    buf.push(line);
    len += line.length + 1;
  }
  if (buf.length > 0) chunks.push(buf.join('\n'));
  return chunks;
}

function clampQuoteMs(quoteSeconds: unknown, durationMs: number): number | undefined {
  if (typeof quoteSeconds !== 'number' || !Number.isFinite(quoteSeconds) || quoteSeconds < 0) return undefined;
  const ms = Math.round(quoteSeconds * 1000);
  return durationMs > 0 ? Math.min(ms, durationMs) : ms;
}

function asTrimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : typeof value === 'number' && Number.isFinite(value) ? String(value) : '';
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map(asTrimmedString).filter(Boolean);
}

export function normalizeProcessorOutput(
  raw: RawProcessorOutput,
  durationMs: number,
): { summary: MeetingSummary; candidates: MemoryCandidate[] } {
  const safeRaw = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const rawSummary =
    safeRaw.summary && typeof safeRaw.summary === 'object' && !Array.isArray(safeRaw.summary)
      ? safeRaw.summary
      : undefined;
  const rawActionItems = Array.isArray(rawSummary?.actionItems) ? rawSummary.actionItems : [];
  const summary: MeetingSummary = {
    headline: asTrimmedString(rawSummary?.headline) || tr('已完成本场会议记录整理'),
    keyPoints: asStringArray(rawSummary?.keyPoints).slice(0, 8),
    decisions: asStringArray(rawSummary?.decisions).slice(0, 8),
    actionItems: rawActionItems
      .map((a) => ({
        text: asTrimmedString(a && typeof a === 'object' ? (a as { text?: unknown }).text : undefined),
        owner: asTrimmedString(a && typeof a === 'object' ? (a as { owner?: unknown }).owner : undefined) || undefined,
      }))
      .filter((a) => a.text.length > 0)
      .slice(0, 12),
  };

  const candidates: MemoryCandidate[] = [];
  const rawFacts = Array.isArray(safeRaw.facts) ? safeRaw.facts : [];

  for (const f of rawFacts) {
    if (!f || typeof f !== 'object') continue;
    const content = asTrimmedString(f.content);
    const title = asTrimmedString(f.title);
    if (!content && !title) continue;
    const rawSlug = asTrimmedString(f.targetSlug) as WikiPageSlug;
    const targetSlug: WikiPageSlug = VALID_SLUGS.has(rawSlug) ? rawSlug : 'facts-and-metrics';
    const conflictExisting = asTrimmedString(f.conflictExistingClaim);
    const conflictReason = asTrimmedString(f.conflictReason);
    candidates.push({
      id: newMeetingItemId('mem'),
      kind: 'fact',
      status: 'pending',
      targetSlug,
      title: title || content.slice(0, 24),
      content: content || title,
      quoteStartMs: clampQuoteMs(f.quoteSeconds, durationMs),
      quoteText: asTrimmedString(f.quoteText) || undefined,
      ...(conflictExisting || conflictReason
        ? {
            conflictWarning: {
              existingClaim: conflictExisting || tr('现有项目知识库记录'),
              reason: conflictReason || tr('与现有项目口径存在差异，建议核对'),
            },
          }
        : {}),
    });
  }

  const rawQuestions = Array.isArray(safeRaw.questions) ? safeRaw.questions : [];
  for (const q of rawQuestions) {
    if (!q || typeof q !== 'object') continue;
    const question = asTrimmedString(q.question);
    if (!question) continue;
    const rawTag = asTrimmedString(q.tag) as MemoryQuestionTag;
    const tag: MemoryQuestionTag = VALID_TAGS.has(rawTag) ? rawTag : 'frequent';
    const badge =
      asTrimmedString(q.badge) ||
      (tag === 'gap' ? tr('待补方案') : tag === 'objection' ? tr('异议防守') : tr('高频追问'));
    candidates.push({
      id: newMeetingItemId('mem'),
      kind: 'question',
      status: 'pending',
      badge,
      tag,
      question,
      lead: asTrimmedString(q.lead) || tr('建议结合项目数据与方案重点回应。'),
      items: asStringArray(q.items).slice(0, 4),
      note: asTrimmedString(q.note) || undefined,
      quoteStartMs: clampQuoteMs(q.quoteSeconds, durationMs),
      quoteText: asTrimmedString(q.quoteText) || undefined,
    });
  }

  return { summary, candidates };
}

export interface ProcessMeetingResult {
  summary: MeetingSummary;
  candidates: MemoryCandidate[];
}

export async function processMeetingTranscript(
  session: MeetingSession,
  wiki: WikiDetail | null,
  callLlm?: MeetingLlmCaller,
  signal?: AbortSignal,
): Promise<ProcessMeetingResult> {
  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }
  const fullTranscript = formatTranscriptForLlm(session).trim();
  const bookmarksBlock =
    session.bookmarks.length > 0
      ? session.bookmarks
          .map((b) => `- [${formatMeetingTimestamp(b.atMs)}]${b.slideIndex ? ` [P${b.slideIndex}]` : ''} ⭐ ${b.note || tr('重点时刻')}`)
          .join('\n')
      : '（无手动重点标记）';

  if (!fullTranscript) {
    return {
      summary: {
        headline: tr('本场会议未识别到有效语音文本'),
        keyPoints: [],
        decisions: [],
        actionItems: [],
      },
      candidates: [],
    };
  }

  const canCallLlm = Boolean(callLlm || settingsView().apiKeySource !== 'none');
  if (!canCallLlm) {
    // Offline graceful fallback so UI still shows structured info without crashing
    const fallbackPoints = session.segments.slice(0, 4).map((s) => `[${formatMeetingTimestamp(s.startMs)}] ${s.text}`);
    const fallbackCandidates: MemoryCandidate[] = session.bookmarks.map((b) => ({
      id: newMeetingItemId('mem'),
      kind: 'fact',
      status: 'pending',
      targetSlug: 'facts-and-metrics',
      title: b.note || tr('重点时刻 {0}', formatMeetingTimestamp(b.atMs)),
      content: b.note || tr('场中标记的重点时刻（{0}），请配置模型 API Key 后点击「重新提炼」。', formatMeetingTimestamp(b.atMs)),
      quoteStartMs: b.atMs,
    }));
    return {
      summary: {
        headline: tr('尚未配置大模型 API Key，已完成原始转写（配置后可点击「重新提炼」生成智能纪要与 Memory）'),
        keyPoints: fallbackPoints,
        decisions: [],
        actionItems: [],
      },
      candidates: fallbackCandidates,
    };
  }

  const llm = callLlm ?? defaultLlmCaller;

  // For extra-long meetings (> 24,000 chars), run chunked high-fidelity digestion first so nothing is lost.
  // Parallelize independent chunk digests with bounded concurrency (3) while preserving exact chunk order.
  let transcriptPayload = fullTranscript;
  if (fullTranscript.length > MAX_SINGLE_PASS_CHARS) {
    const chunks = splitTextIntoChunks(fullTranscript, CHUNK_TARGET_CHARS);
    const digestsByIndex = new Array<string | null>(chunks.length).fill(null);
    const CHUNK_DIGEST_CONCURRENCY = 3;
    const limit = Math.min(CHUNK_DIGEST_CONCURRENCY, chunks.length);
    let cursor = 0;
    await Promise.all(
      Array.from({ length: limit }, async () => {
        while (true) {
          if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
          const i = cursor;
          cursor += 1;
          if (i >= chunks.length) return;
          const res = await llm<{ digest?: string }>(
            withOutputLanguage(CHUNK_DIGEST_PROMPT),
            [{ text: `## 第 ${i + 1}/${chunks.length} 段会议转写\n${chunks[i]}` }],
            CHUNK_DIGEST_SCHEMA,
            { signal },
          );
          if (typeof res?.digest === 'string' && res.digest.trim()) {
            digestsByIndex[i] = `### 第 ${i + 1} 段提炼\n${res.digest.trim()}`;
          }
        }
      }),
    );
    const digests = digestsByIndex.filter((d): d is string => d !== null);
    if (digests.length > 0) {
      transcriptPayload = digests.join('\n\n');
    }
  }

  const modeLabel = session.mode === 'online' ? tr('线上会议') : session.mode === 'offline' ? tr('线下会议') : tr('外部导入录音');
  const userPrompt = [
    `## 会议基本信息`,
    `- 标题：${session.title}`,
    `- 模式：${modeLabel}`,
    `- 时长：${formatMeetingTimestamp(session.durationMs)}`,
    session.deckName ? `- 关联 PPT：${session.deckName}` : '',
    '',
    `## 关联项目现有知识库快照`,
    formatWikiSnapshotForLlm(wiki),
    '',
    `## 用户场中重点星标备注`,
    bookmarksBlock,
    '',
    `## 本场会议完整转写（时间轴格式 [MM:SS]）`,
    transcriptPayload,
  ]
    .filter((line) => line !== undefined)
    .join('\n');

  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  const raw = await llm<RawProcessorOutput>(withOutputLanguage(PROCESS_SYSTEM_PROMPT), [{ text: userPrompt }], PROCESS_SCHEMA, { signal });
  return normalizeProcessorOutput(raw ?? {}, session.durationMs);
}
