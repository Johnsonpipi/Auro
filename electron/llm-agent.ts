import { tr } from './i18n';
import { net } from 'electron';
import {
  buildGeminiThinkingConfig,
  GEMINI_FATAL_400_RE,
  isCacheCapabilityError,
  isThinkingConfigError,
} from './gemini';
import {
  DEFAULT_GEMINI_EXPLICIT_CACHE_MIN_CHARS,
  ensureGeminiExplicitCache,
  GEMINI_API_BASE,
  invalidateGeminiExplicitCache,
  markGeminiExplicitCacheUnsupported,
} from './gemini-cache';
import {
  classifySseErrorStatus,
  createLinkedTimeoutSignal,
  createStreamChunkReader,
  DEFAULT_FETCH_HEADERS_TIMEOUT_MS,
  DEFAULT_NON_STREAM_TIMEOUT_MS,
  extractFirstBalancedObject,
  extractJsonErrorEnvelope,
  isJsonContentType,
  isLocalEndpoint,
  LlmError,
  repairLooseJsonString,
  SSE_CHUNK_IDLE_TIMEOUT_MS,
} from './llm-json';
import { activeCardModel, activeLlmProvider, currentSettings, isDashScopeUrl, llmApiKey, llmSettings } from './settings';
import { SseReader } from './sse';
import { LlmProvider, LlmThinkingEffort } from './types';

export interface ToolParamSchema {
  type: 'object' | 'string' | 'number' | 'integer' | 'boolean' | 'array';
  description?: string;
  enum?: string[];
  items?: ToolParamSchema;
  properties?: Record<string, ToolParamSchema>;
  required?: string[];
}

export interface AgentToolSpec {
  name: string;
  description: string;
  parameters: ToolParamSchema;
}

export interface AgentToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface AgentToolResultItem {
  callId: string;
  name: string;
  output: Record<string, unknown>;
  image?: { mimeType: string; data: string };
  /** Additional images returned by batch visual tools (e.g. multi-slide `view_slide_screenshot`). */
  extraImages?: { mimeType: string; data: string }[];
}

export type AgentMessage =
  | {
      role: 'user';
      text: string;
      /**
       * Optional stable prefix segment (subset at the start of `text`) that remains identical across
       * turns/slides so providers supporting explicit cache breakpoints or context caches can pin it
       * cleanly without mutating `text` for callers.
       */
      staticPrefix?: string;
      /** Optional dynamic tail segment following `staticPrefix` inside `text`. */
      dynamicSuffix?: string;
      images?: { mimeType: string; data: string }[];
    }
  | {
      role: 'assistant';
      text: string;
      thinking?: string;
      hadReasoningField?: boolean;
      toolCalls: AgentToolCall[];
      geminiParts?: Record<string, unknown>[];
    }
  | {
      role: 'tool';
      results: AgentToolResultItem[];
    };

export interface AgentTurnCallbacks {
  onThinkingDelta?: (delta: string) => void;
  onTextDelta?: (delta: string) => void;
}

export interface AgentTurnOptions extends AgentTurnCallbacks {
  provider?: LlmProvider;
  model?: string;
  baseUrl?: string;
  apiKey?: string;
  /** Optional vision capability override for multi-profile OpenAI-compatible calls (defaults to active profile's vision). */
  vision?: boolean;
  /** Optional thinking / reasoning effort override for API models (defaults to active profile's thinkingEffort). */
  thinkingEffort?: LlmThinkingEffort;
  /** Stable per-project / per-deck routing key for provider prompt caching (e.g. OpenAI prompt_cache_key). */
  cacheKey?: string;
  /** Override minimum char threshold for Gemini Explicit Context Caching (mainly for tests). */
  geminiExplicitCacheMinChars?: number;
  /** Opt-in native web search grounding (Gemini `google_search`, DashScope `enable_search`, OpenAI `web_search_options`, OpenRouter `plugins: [{ id: 'web' }]`). */
  webSearch?: boolean;
  signal?: AbortSignal;
  fetchTimeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface AgentTokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedInputTokens?: number;
  cacheCreationTokens?: number;
}

export interface AgentTurnResult {
  text: string;
  thinking: string;
  hadReasoningField?: boolean;
  toolCalls: AgentToolCall[];
  geminiParts?: Record<string, unknown>[];
  usage?: AgentTokenUsage;
  finishReason?: string;
}

const GEMINI_API = GEMINI_API_BASE;
const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504, 529]);

// Capability caches so unsupported optional parameters are probed at most once per session.
const geminiThoughtsCap = new Map<string, boolean>();
const geminiThinkingEffortCap = new Map<string, boolean>();
const geminiWebSearchCap = new Map<string, boolean>();
const openAiStreamToolsCap = new Map<string, boolean>();
const openAiStreamUsageCap = new Map<string, boolean>();
const openAiVisionCap = new Map<string, boolean>();
const openAiCacheKeyCap = new Map<string, boolean>();
const openAiCacheControlCap = new Map<string, boolean>();
const openAiToolCacheControlCap = new Map<string, boolean>();
const openAiToolMsgCacheControlCap = new Map<string, boolean>();
const openAiReasoningEffortCap = new Map<string, boolean>();
const openAiReasoningContentCap = new Map<string, boolean>();
const openAiWebSearchCap = new Map<string, boolean>();

export function supportsOpenAiPromptCacheKey(baseUrl: string, model: string): boolean {
  return (
    /api\.openai\.com|openai\.azure\.com/i.test(baseUrl) ||
    /^(?:gpt-|o1|o3|o4|codex)/i.test(model.trim())
  );
}

export function supportsOpenAiExplicitCacheControl(baseUrl: string, model: string): boolean {
  return (
    /claude|anthropic/i.test(model) ||
    /openrouter\.ai|anthropic\.com/i.test(baseUrl) ||
    isDashScopeUrl(baseUrl)
  );
}

// DashScope OpenAI-compatible mode supports message-level `cache_control`, but rejects `cache_control` on `tools`.
export function supportsOpenAiToolCacheControl(baseUrl: string, model: string): boolean {
  if (isDashScopeUrl(baseUrl)) return false;
  return /claude|anthropic/i.test(model) || /openrouter\.ai|anthropic\.com/i.test(baseUrl);
}

export function resetAgentCapabilityCachesForTest(): void {
  geminiThoughtsCap.clear();
  geminiThinkingEffortCap.clear();
  geminiWebSearchCap.clear();
  openAiStreamToolsCap.clear();
  openAiStreamUsageCap.clear();
  openAiVisionCap.clear();
  openAiCacheKeyCap.clear();
  openAiCacheControlCap.clear();
  openAiToolCacheControlCap.clear();
  openAiToolMsgCacheControlCap.clear();
  openAiReasoningEffortCap.clear();
  openAiReasoningContentCap.clear();
  openAiWebSearchCap.clear();
}

export { buildGeminiThinkingConfig };

function defaultFetch(): typeof fetch {
  return (net?.fetch ? net.fetch.bind(net) : globalThis.fetch) as typeof fetch;
}

export function toGeminiSchema(schema: ToolParamSchema): Record<string, unknown> {
  const out: Record<string, unknown> = {
    type: schema.type.toUpperCase(),
  };
  if (schema.description) out.description = schema.description;
  if (schema.enum && schema.enum.length > 0) out.enum = schema.enum;
  if (schema.items) out.items = toGeminiSchema(schema.items);
  if (schema.properties) {
    const props: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(schema.properties)) {
      props[k] = toGeminiSchema(v);
    }
    out.properties = props;
  }
  if (schema.required && schema.required.length > 0) {
    out.required = schema.required;
  }
  return out;
}

export function toOpenAiSchema(schema: ToolParamSchema): Record<string, unknown> {
  const out: Record<string, unknown> = {
    type: schema.type,
  };
  if (schema.description) out.description = schema.description;
  if (schema.enum && schema.enum.length > 0) out.enum = schema.enum;
  if (schema.items) out.items = toOpenAiSchema(schema.items);
  if (schema.properties) {
    const props: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(schema.properties)) {
      props[k] = toOpenAiSchema(v);
    }
    out.properties = props;
  }
  if (schema.required && schema.required.length > 0) {
    out.required = schema.required;
  }
  return out;
}

function tryParseJsonObject(candidate: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(candidate) as unknown;
    if (typeof parsed === 'string') {
      // Handle double-encoded JSON strings emitted by some proxies/models
      const inner = JSON.parse(parsed) as unknown;
      if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
        return inner as Record<string, unknown>;
      }
      return null;
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore
  }
  return null;
}

export function parseToolArgs(raw: string): Record<string, unknown> {
  const trimmed = (raw || '').trim();
  if (!trimmed) return {};
  const unfenced = trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();

  const direct = tryParseJsonObject(unfenced);
  if (direct) return direct;

  // Handle concatenated JSON objects (`{...}{...}`) or trailing commentary
  const balanced = extractFirstBalancedObject(unfenced);
  if (balanced) {
    const balParsed = tryParseJsonObject(balanced);
    if (balParsed) return balParsed;
    const repairedBal = tryParseJsonObject(repairLooseJsonString(balanced));
    if (repairedBal) return repairedBal;
  }

  // Fallback slice from first `{` to last `}` with loose JSON repair
  const first = unfenced.indexOf('{');
  const last = unfenced.lastIndexOf('}');
  if (first >= 0 && last > first) {
    const slice = unfenced.slice(first, last + 1);
    const sub = tryParseJsonObject(slice) ?? tryParseJsonObject(repairLooseJsonString(slice));
    if (sub) return sub;
  }

  return { _rawArgs: raw };
}

// Splits inline <think>...</think> blocks emitted inside content by reasoning models (Qwen3 / DeepSeek / Ollama)
// across arbitrary SSE chunk boundaries without delaying normal text output.
export class StreamThinkSplitter {
  private inThink = false;
  private buf = '';
  private started = false;

  push(chunk: string): { thinkingDelta: string; textDelta: string } {
    if (!chunk) return { thinkingDelta: '', textDelta: '' };
    // Fast path: once started, any chunk (with empty buffer) containing no '<' cannot match
    // `<think>`, `</think>`, or any partial prefix of either tag — skip `.toLowerCase()` and slicing.
    if (this.started && !this.buf && chunk.indexOf('<') === -1) {
      return this.inThink
        ? { thinkingDelta: chunk, textDelta: '' }
        : { thinkingDelta: '', textDelta: chunk };
    }
    this.buf = this.buf ? this.buf + chunk : chunk;
    let thinkingDelta = '';
    let textDelta = '';

    while (this.buf.length > 0) {
      if (this.inThink) {
        if (this.buf.indexOf('<') === -1) {
          thinkingDelta += this.buf;
          this.buf = '';
          break;
        }
        const lower = this.buf.toLowerCase();
        const closeIdx = lower.indexOf('</think>');
        if (closeIdx >= 0) {
          thinkingDelta += this.buf.slice(0, closeIdx);
          this.buf = this.buf.slice(closeIdx + 8);
          this.inThink = false;
          // Trim single leading newline right after </think>
          if (this.buf.startsWith('\r\n')) this.buf = this.buf.slice(2);
          else if (this.buf.startsWith('\n')) this.buf = this.buf.slice(1);
          continue;
        }
        const hold = partialSuffixLenLower(lower, '</think>');
        const safeLen = this.buf.length - hold;
        if (safeLen > 0) {
          thinkingDelta += this.buf.slice(0, safeLen);
          this.buf = this.buf.slice(safeLen);
        }
        break;
      } else {
        if (!this.started) {
          const trimmedStart = this.buf.trimStart();
          if (!trimmedStart) break; // wait for first non-whitespace char
          if (trimmedStart.charCodeAt(0) === 60) {
            const lowerTrimmed = trimmedStart.toLowerCase();
            if ('<think>'.startsWith(lowerTrimmed) && lowerTrimmed.length < 7) {
              break; // partial opening <think> at start of message
            }
            this.started = true;
            if (lowerTrimmed.startsWith('<think>')) {
              this.buf = trimmedStart.slice(7);
              this.inThink = true;
              continue;
            }
          } else {
            this.started = true;
          }
        }
        if (this.buf.indexOf('<') === -1) {
          textDelta += this.buf;
          this.buf = '';
          break;
        }
        const lower = this.buf.toLowerCase();
        const openIdx = lower.indexOf('<think>');
        if (openIdx >= 0) {
          textDelta += this.buf.slice(0, openIdx);
          this.buf = this.buf.slice(openIdx + 7);
          this.inThink = true;
          continue;
        }
        const hold = partialSuffixLenLower(lower, '<think>');
        const safeLen = this.buf.length - hold;
        if (safeLen > 0) {
          textDelta += this.buf.slice(0, safeLen);
          this.buf = this.buf.slice(safeLen);
        }
        break;
      }
    }

    return { thinkingDelta, textDelta };
  }

  flush(): { thinkingDelta: string; textDelta: string } {
    if (!this.buf) return { thinkingDelta: '', textDelta: '' };
    const rest = this.buf;
    this.buf = '';
    if (this.inThink) {
      this.inThink = false;
      return { thinkingDelta: rest, textDelta: '' };
    }
    return { thinkingDelta: '', textDelta: rest };
  }
}

function partialSuffixLenLower(lower: string, tagLower: string): number {
  const maxCheck = Math.min(lower.length, tagLower.length - 1);
  for (let len = maxCheck; len >= 1; len--) {
    if (lower.endsWith(tagLower.slice(0, len))) return len;
  }
  return 0;
}

async function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function parseRetryAfterMs(headerValue: string | null | undefined): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;
  const secs = Number(trimmed);
  if (Number.isFinite(secs) && secs >= 0) {
    return Math.min(30_000, Math.round(secs * 1000));
  }
  const ts = Date.parse(trimmed);
  if (Number.isFinite(ts)) {
    return Math.min(30_000, Math.max(0, ts - Date.now()));
  }
  return undefined;
}

function isTransientNetworkError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.name === 'AbortError') return false;
  if ((err as { isIdleTimeout?: boolean }).isIdleTimeout) return true;
  if (err instanceof LlmError) return false;
  if (err instanceof TypeError) return true;
  return /fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|socket hang up|network|ERR_HTTP2|UND_ERR/i.test(
    err.message || '',
  );
}

export async function runAgentTurn(
  systemPrompt: string,
  messages: AgentMessage[],
  tools: AgentToolSpec[],
  options: AgentTurnOptions = {},
): Promise<AgentTurnResult> {
  const provider = options.provider ?? activeLlmProvider();
  const model = options.model ?? activeCardModel();

  for (let attempt = 0; ; attempt++) {
    let emittedAnyDelta = false;
    const trackedOptions: AgentTurnOptions = {
      ...options,
      onTextDelta: options.onTextDelta
        ? (delta) => {
            if (delta) emittedAnyDelta = true;
            options.onTextDelta!(delta);
          }
        : undefined,
      onThinkingDelta: options.onThinkingDelta
        ? (delta) => {
            if (delta) emittedAnyDelta = true;
            options.onThinkingDelta!(delta);
          }
        : undefined,
    };
    try {
      if (provider === 'gemini') {
        return await runGeminiAgentTurn(model, systemPrompt, messages, tools, trackedOptions);
      }
      return await runOpenAiAgentTurn(model, systemPrompt, messages, tools, trackedOptions);
    } catch (err) {
      if (options.signal?.aborted || emittedAnyDelta) throw err;
      const status = err instanceof LlmError ? err.status : -1;
      const retryable = RETRYABLE_STATUS.has(status) || isTransientNetworkError(err);
      if (!retryable || attempt >= 2) throw err;
      const retryAfter = (err as { retryAfterMs?: number } | null)?.retryAfterMs;
      const baseDelay = retryAfter !== undefined ? Math.max(500, retryAfter) : 1500 * 2 ** attempt;
      const jitter = Math.round(Math.random() * 500);
      await sleepWithAbort(baseDelay + jitter, options.signal);
    }
  }
}

// ── Gemini Native Tool-Calling (v1beta streamGenerateContent?alt=sse) ─────────

interface GeminiRawPart {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  functionCall?: {
    id?: string;
    name?: string;
    args?: Record<string, unknown>;
  };
  [key: string]: unknown;
}

interface GeminiStreamReply {
  candidates?: {
    content?: { parts?: GeminiRawPart[] };
    finishReason?: string;
  }[];
  usageMetadata?: {
    promptTokenCount?: number;
    cachedContentTokenCount?: number;
    candidatesTokenCount?: number;
    thoughtsTokenCount?: number;
    totalTokenCount?: number;
  };
  promptFeedback?: { blockReason?: string };
  error?: { code?: number; message?: string };
}

export function buildGeminiContents(
  messages: AgentMessage[],
  opts?: { omitLeadingStaticPrefix?: boolean },
): Record<string, unknown>[] {
  const contents: Record<string, unknown>[] = [];
  const pushOrMerge = (role: 'user' | 'model', parts: Record<string, unknown>[]) => {
    if (parts.length === 0) return;
    const prev = contents[contents.length - 1] as { role?: string; parts?: Record<string, unknown>[] } | undefined;
    // Merge adjacent `user` turns (e.g. tool functionResponse turn immediately followed by an interjection user turn)
    // so Gemini never rejects consecutive `role: "user"` entries!
    if (role === 'user' && prev?.role === 'user' && Array.isArray(prev.parts)) {
      prev.parts.push(...parts);
      return;
    }
    contents.push({ role, parts });
  };

  let sawModelTurn = false;
  const lastModelFunctionCallIds = new Set<string>();

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.role === 'user') {
      const parts: Record<string, unknown>[] = [];
      if (i === 0 && opts?.omitLeadingStaticPrefix && msg.staticPrefix) {
        const dynamicText = msg.dynamicSuffix ?? (msg.text.startsWith(msg.staticPrefix) ? msg.text.slice(msg.staticPrefix.length).trimStart() : msg.text);
        if (dynamicText) parts.push({ text: dynamicText });
      } else if (msg.staticPrefix && msg.dynamicSuffix) {
        parts.push({ text: msg.staticPrefix });
        parts.push({ text: msg.dynamicSuffix });
      } else if (msg.text) {
        parts.push({ text: msg.text });
      }
      for (const img of msg.images ?? []) {
        parts.push({ inlineData: { mimeType: img.mimeType, data: img.data } });
      }
      pushOrMerge('user', parts);
    } else if (msg.role === 'assistant') {
      sawModelTurn = true;
      lastModelFunctionCallIds.clear();
      if (msg.geminiParts && msg.geminiParts.length > 0) {
        for (const p of msg.geminiParts) {
          const fc = (p as GeminiRawPart).functionCall;
          if (fc?.id && typeof fc.id === 'string') {
            lastModelFunctionCallIds.add(fc.id);
          }
        }
        pushOrMerge('model', msg.geminiParts);
      } else {
        const parts: Record<string, unknown>[] = [];
        if (msg.text) parts.push({ text: msg.text });
        for (const tc of msg.toolCalls) {
          const hasNativeId = Boolean(tc.id && !tc.id.startsWith('gcall_local_'));
          if (hasNativeId) lastModelFunctionCallIds.add(tc.id);
          parts.push({
            functionCall: {
              ...(hasNativeId ? { id: tc.id } : {}),
              name: tc.name,
              args: tc.args,
            },
          });
        }
        pushOrMerge('model', parts);
      }
    } else if (msg.role === 'tool') {
      const parts: Record<string, unknown>[] = [];
      for (const r of msg.results) {
        const hasNativeId = Boolean(
          r.callId &&
            !r.callId.startsWith('gcall_local_') &&
            (!sawModelTurn || lastModelFunctionCallIds.has(r.callId)),
        );
        parts.push({
          functionResponse: {
            ...(hasNativeId ? { id: r.callId } : {}),
            name: r.name,
            response: r.output,
          },
        });
      }
      for (const r of msg.results) {
        if (r.image) {
          parts.push({
            inlineData: {
              mimeType: r.image.mimeType,
              data: r.image.data,
            },
          });
        }
        for (const extra of r.extraImages ?? []) {
          parts.push({
            inlineData: {
              mimeType: extra.mimeType,
              data: extra.data,
            },
          });
        }
      }
      pushOrMerge('user', parts);
    }
  }

  return contents;
}

export function createGeminiPartAccumulator(callbacks: AgentTurnCallbacks = {}) {
  let text = '';
  let thinking = '';
  let callSeq = 0;
  let usage: AgentTokenUsage | undefined;
  let finishReason: string | undefined;
  let blockReason: string | undefined;
  const toolCalls: AgentToolCall[] = [];
  const geminiParts: Record<string, unknown>[] = [];

  const feedEvent = (eventJson: string) => {
    if (!eventJson || eventJson === '[DONE]') return;
    let reply: GeminiStreamReply;
    try {
      reply = JSON.parse(eventJson) as GeminiStreamReply;
    } catch {
      return;
    }
    if (reply.error) {
      throw new LlmError(
        reply.error.message ?? tr('Gemini 流式调用中断'),
        classifySseErrorStatus(reply.error.code, (reply.error as { status?: unknown }).status, reply.error.message),
      );
    }
    if (reply.promptFeedback?.blockReason) {
      blockReason = reply.promptFeedback.blockReason;
    }
    if (reply.candidates?.[0]?.finishReason) {
      finishReason = reply.candidates[0].finishReason;
    }
    if (reply.usageMetadata && typeof reply.usageMetadata === 'object') {
      const prompt = Number(reply.usageMetadata.promptTokenCount ?? 0) || 0;
      const hasCachedField = reply.usageMetadata.cachedContentTokenCount !== undefined;
      const cached = Number(reply.usageMetadata.cachedContentTokenCount ?? 0) || 0;
      const candidates = Number(reply.usageMetadata.candidatesTokenCount ?? 0) || 0;
      const thoughts = Number(reply.usageMetadata.thoughtsTokenCount ?? 0) || 0;
      const effectiveOut = candidates + thoughts;
      const total = Number(reply.usageMetadata.totalTokenCount ?? 0) || prompt + effectiveOut;
      if (prompt > 0 || effectiveOut > 0 || total > 0) {
        usage = {
          inputTokens: prompt,
          outputTokens: effectiveOut,
          totalTokens: total,
          ...(cached > 0 || hasCachedField ? { cachedInputTokens: cached } : {}),
        };
      }
    }
    const parts = reply.candidates?.[0]?.content?.parts ?? [];
    for (const part of parts) {
      if (part.functionCall && part.functionCall.name) {
        callSeq += 1;
        const callId = String(part.functionCall.id || `gcall_local_${Date.now().toString(36)}_${callSeq}`);
        const args =
          part.functionCall.args && typeof part.functionCall.args === 'object' && !Array.isArray(part.functionCall.args)
            ? part.functionCall.args
            : {};
        toolCalls.push({
          id: callId,
          name: part.functionCall.name,
          args,
        });
        // Preserve exact part (including thoughtSignature & native id!) for multi-turn Gemini 2.5 / 3 replay.
        geminiParts.push({ ...part });
        continue;
      }

      if (part.thought) {
        const delta = typeof part.text === 'string' ? part.text : '';
        if (delta) {
          thinking += delta;
          callbacks.onThinkingDelta?.(delta);
        }
        const prev = geminiParts[geminiParts.length - 1];
        if (prev && prev.thought === true && !prev.functionCall && !prev.thoughtSignature) {
          prev.text = `${String(prev.text ?? '')}${delta}`;
          for (const k in part) {
            if (k !== 'text' && k !== 'thought') prev[k] = part[k];
          }
        } else {
          geminiParts.push({ ...part });
        }
        continue;
      }

      if (typeof part.text === 'string') {
        const delta = part.text;
        if (delta) {
          text += delta;
          callbacks.onTextDelta?.(delta);
        }
        const prev = geminiParts[geminiParts.length - 1];
        if (prev && !prev.thought && !prev.functionCall && typeof prev.text === 'string' && !prev.thoughtSignature) {
          prev.text = `${prev.text}${delta}`;
          for (const k in part) {
            if (k !== 'text') prev[k] = part[k];
          }
        } else {
          geminiParts.push({ ...part });
        }
      } else {
        geminiParts.push({ ...part });
      }
    }
  };

  const result = (): AgentTurnResult => {
    if (!text.trim() && toolCalls.length === 0) {
      if (blockReason) {
        throw new LlmError(tr('Gemini 拦截了本次请求（blockReason: {0}）', blockReason), 400);
      }
      if (finishReason && !['STOP', 'MAX_TOKENS'].includes(finishReason)) {
        throw new LlmError(tr('Gemini 异常终止生成（finishReason: {0}）', finishReason), 0);
      }
    }
    return {
      text,
      thinking,
      toolCalls,
      geminiParts,
      ...(usage ? { usage } : {}),
      ...(finishReason ? { finishReason } : {}),
    };
  };

  return { feedEvent, result };
}

async function readResponseTextWithSignal(res: Response, signal: AbortSignal): Promise<string> {
  const makeAbort = () =>
    signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError');
  if (signal.aborted) {
    void res.body?.cancel().catch(() => {});
    throw makeAbort();
  }
  const textPromise = res.text();
  return await new Promise<string>((resolve, reject) => {
    const onAbort = () => {
      void res.body?.cancel().catch(() => {});
      textPromise.catch(() => {});
      reject(makeAbort());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    textPromise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

async function runGeminiAgentTurn(
  model: string,
  systemPrompt: string,
  messages: AgentMessage[],
  tools: AgentToolSpec[],
  options: AgentTurnOptions,
): Promise<AgentTurnResult> {
  const key = options.apiKey ?? currentSettings().apiKey;
  if (!key) {
    throw new LlmError(tr('还没有配置 Gemini API Key，请先到「设置 → 模型与服务」里填写'), 0);
  }
  const baseUrl = (options.baseUrl ?? GEMINI_API).replace(/\/+$/, '');
  const doFetch = options.fetchImpl ?? defaultFetch();
  const functionDeclarations = tools.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: toGeminiSchema(t.parameters),
  }));
  const webSearchCapKey = `${baseUrl}|${model}|${functionDeclarations.length > 0 ? 'fn' : 'plain'}`;
  let includeWebSearch = Boolean(options.webSearch) && geminiWebSearchCap.get(webSearchCapKey) !== false;
  let webSearchRejectedInTurn = false;
  const buildGeminiTools = (withSearch: boolean): Record<string, unknown>[] | undefined => {
    const out: Record<string, unknown>[] = [];
    if (functionDeclarations.length > 0) out.push({ functionDeclarations });
    if (withSearch) out.push({ google_search: {} });
    return out.length > 0 ? out : undefined;
  };
  const initialGeminiTools = buildGeminiTools(includeWebSearch);

  const firstMsg = messages[0];
  const leadingStaticPrefix = firstMsg?.role === 'user' && firstMsg.staticPrefix ? firstMsg.staticPrefix : '';
  let cachedContentName = leadingStaticPrefix
    ? await ensureGeminiExplicitCache({
        apiKey: key,
        model,
        systemPrompt,
        staticPrefix: leadingStaticPrefix,
        tools: initialGeminiTools,
        cacheKey: options.cacheKey ? (includeWebSearch ? `${options.cacheKey}:web` : options.cacheKey) : undefined,
        minChars: options.geminiExplicitCacheMinChars ?? DEFAULT_GEMINI_EXPLICIT_CACHE_MIN_CHARS,
        baseUrl,
        signal: options.signal,
        fetchImpl: doFetch,
      })
    : null;

  const tryThoughts = geminiThoughtsCap.get(model) !== false;
  const cfg = llmSettings();
  const isExplicitNonActiveProfile =
    (options.baseUrl !== undefined && baseUrl.toLowerCase() !== GEMINI_API.toLowerCase()) ||
    (options.apiKey !== undefined && options.apiKey !== currentSettings().apiKey) ||
    (cfg.provider !== 'gemini' && options.provider === 'gemini');
  const desiredEffort: LlmThinkingEffort =
    options.thinkingEffort !== undefined
      ? options.thinkingEffort
      : isExplicitNonActiveProfile
        ? ''
        : (cfg.thinkingEffort ?? '');
  const effortCapKey = desiredEffort ? `${baseUrl}|${model}|${desiredEffort}` : '';
  let includeThoughts = tryThoughts;
  let includeEffort = Boolean(desiredEffort) && geminiThinkingEffortCap.get(effortCapKey) !== false;
  let effortRejectedInTurn = false;
  let thoughtsRejectedInTurn = false;
  let lastError: LlmError | null = null;
  const safeModelSegment = encodeURIComponent(model.trim().replace(/^models\//, ''));

  for (let attempt = 0; attempt < 6; attempt++) {
    const geminiTools = buildGeminiTools(includeWebSearch);
    const contents = buildGeminiContents(messages, {
      omitLeadingStaticPrefix: Boolean(cachedContentName),
    });
    const thinkingConfig = buildGeminiThinkingConfig(model, desiredEffort, includeThoughts, includeEffort);
    const bodyObj: Record<string, unknown> = cachedContentName
      ? {
          cachedContent: cachedContentName,
          contents,
          generationConfig: {
            temperature: 0.4,
            ...(thinkingConfig ? { thinkingConfig } : {}),
          },
        }
      : {
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents,
          ...(geminiTools ? { tools: geminiTools } : {}),
          generationConfig: {
            temperature: 0.4,
            ...(thinkingConfig ? { thinkingConfig } : {}),
          },
        };

    const headersTimeout = createLinkedTimeoutSignal(
      options.fetchTimeoutMs ?? DEFAULT_FETCH_HEADERS_TIMEOUT_MS,
      options.signal,
    );
    let res: Response;
    let errorBodyText: string | null = null;
    let jsonFallbackRaw: string | null = null;
    try {
      res = await doFetch(`${baseUrl}/v1beta/models/${safeModelSegment}:streamGenerateContent?alt=sse`, {
        method: 'POST',
        headers: {
          'x-goog-api-key': key,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(bodyObj),
        signal: headersTimeout.signal,
      });
      if (!res.ok) {
        try {
          errorBodyText = await readResponseTextWithSignal(res, headersTimeout.signal);
        } catch (err) {
          if (headersTimeout.timedOut() || options.signal?.aborted) throw err;
          errorBodyText = '';
        }
      } else if (isJsonContentType(res.headers?.get('content-type'))) {
        jsonFallbackRaw = await readResponseTextWithSignal(res, headersTimeout.signal);
      }
    } catch (err) {
      if (headersTimeout.timedOut()) throw headersTimeout.timeoutError();
      throw err;
    } finally {
      headersTimeout.cleanup();
    }

    if (!res.ok) {
      let message = `${res.status} ${res.statusText}`;
      if (errorBodyText) {
        try {
          const errJson = JSON.parse(errorBodyText) as { error?: { message?: string } };
          message = errJson.error?.message ?? message;
        } catch {
          // ignore
        }
      }
      const err = new LlmError(message, res.status) as LlmError & { retryAfterMs?: number };
      err.retryAfterMs = parseRetryAfterMs(res.headers?.get('retry-after'));
      lastError = err;
      if (res.status === 400 && GEMINI_FATAL_400_RE.test(message)) {
        throw err;
      }
      if (includeEffort && res.status === 400 && isThinkingConfigError(message)) {
        effortRejectedInTurn = true;
        includeEffort = false;
        continue;
      }
      if (includeThoughts && res.status === 400 && isThinkingConfigError(message)) {
        thoughtsRejectedInTurn = true;
        includeThoughts = false;
        continue;
      }
      if (
        includeWebSearch &&
        res.status === 400 &&
        /google_search|search.*grounding|tool use with function calling|multiple tools|unsupported.*tool|unknown name.*google_search/i.test(
          message,
        )
      ) {
        webSearchRejectedInTurn = true;
        includeWebSearch = false;
        if (cachedContentName) {
          invalidateGeminiExplicitCache(cachedContentName, {
            deleteRemote: isCacheCapabilityError(message),
            apiKey: key,
            baseUrl,
            fetchImpl: doFetch,
          });
          cachedContentName = null;
        }
        continue;
      }
      if (cachedContentName && (res.status === 400 || res.status === 403 || res.status === 404)) {
        const cacheCapErr = res.status === 400 && isCacheCapabilityError(message);
        invalidateGeminiExplicitCache(cachedContentName, {
          deleteRemote: cacheCapErr,
          apiKey: key,
          baseUrl,
          fetchImpl: doFetch,
        });
        if (cacheCapErr) {
          markGeminiExplicitCacheUnsupported(model, baseUrl);
        }
        cachedContentName = null;
        continue;
      }
      throw err;
    }

    const persistGeminiCapabilities = () => {
      if (includeThoughts) geminiThoughtsCap.set(model, true);
      else if (thoughtsRejectedInTurn) geminiThoughtsCap.set(model, false);
      if (effortCapKey) {
        if (includeEffort) geminiThinkingEffortCap.set(effortCapKey, true);
        else if (effortRejectedInTurn) geminiThinkingEffortCap.set(effortCapKey, false);
      }
      if (options.webSearch) {
        if (includeWebSearch) geminiWebSearchCap.set(webSearchCapKey, true);
        else if (webSearchRejectedInTurn) geminiWebSearchCap.set(webSearchCapKey, false);
      }
    };

    const acc = createGeminiPartAccumulator(options);
    if (jsonFallbackRaw !== null) {
      const rawJson = jsonFallbackRaw;
      let parsedBody: unknown;
      try {
        parsedBody = JSON.parse(rawJson);
      } catch {
        throw new LlmError(tr('Gemini 返回了无效 JSON 响应：{0}', rawJson.slice(0, 180)), 502);
      }
      const items = Array.isArray(parsedBody) ? parsedBody : [parsedBody];
      for (const item of items) {
        if (item && typeof item === 'object') acc.feedEvent(JSON.stringify(item));
      }
      const resTurn = acc.result();
      persistGeminiCapabilities();
      return resTurn;
    }

    if (!res.body) throw new LlmError(tr('Gemini 没有返回内容（空响应）'), 0);

    const reader = res.body.getReader();
    const chunkReader = createStreamChunkReader(reader, SSE_CHUNK_IDLE_TIMEOUT_MS, options.signal);
    const sse = new SseReader();
    try {
      for (let chunk = await chunkReader.read(); !chunk.done; chunk = await chunkReader.read()) {
        for (const ev of sse.push(chunk.value)) acc.feedEvent(ev);
      }
      for (const ev of sse.end()) acc.feedEvent(ev);
      if (!sse.sawDataLine) {
        if (sse.nonDataSample) {
          try {
            const parsedSample = JSON.parse(sse.nonDataSample) as unknown;
            const errEnv = extractJsonErrorEnvelope(parsedSample);
            if (errEnv) throw new LlmError(errEnv.message, errEnv.status);
          } catch (err) {
            if (err instanceof LlmError) throw err;
          }
          throw new LlmError(tr('Gemini 流式接口返回了非 SSE 响应：{0}', sse.nonDataSample.slice(0, 180)), 502);
        }
        throw new LlmError(tr('模型流式连接提前断开（未收到任何数据事件）'), 502);
      }
      const resTurn = acc.result();
      persistGeminiCapabilities();
      return resTurn;
    } finally {
      chunkReader.close();
      void reader.cancel().catch(() => {});
    }
  }

  throw lastError ?? new LlmError(tr('Gemini 请求参数不兼容'), 400);
}

// ── OpenAI-Compatible Tool-Calling (/chat/completions) ────────────────────────

interface OpenAiToolCallDelta {
  index?: number;
  id?: string;
  type?: string;
  function?: {
    name?: string;
    arguments?: string;
  };
}

interface OpenAiRawUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  prompt_tokens_details?: {
    cached_tokens?: number;
  };
  prompt_cache_hit_tokens?: number; // DeepSeek
  cache_read_input_tokens?: number; // Anthropic / OpenRouter compatible proxies
  cache_creation_input_tokens?: number; // Anthropic / OpenRouter compatible proxies
}

interface OpenAiStreamEvent {
  choices?: {
    delta?: {
      content?: string | { text?: string }[] | null;
      reasoning_content?: string | null;
      reasoning?: string | null;
      tool_calls?: OpenAiToolCallDelta[];
    };
    finish_reason?: string | null;
  }[];
  usage?: OpenAiRawUsage | null;
  error?: { message?: string; code?: number | string; type?: string };
}

interface OpenAiNonStreamReply {
  choices?: {
    message?: {
      content?: string | { text?: string }[] | null;
      reasoning_content?: string | null;
      reasoning?: string | null;
      tool_calls?: {
        id?: string;
        function?: { name?: string; arguments?: string };
      }[];
    };
    finish_reason?: string | null;
  }[];
  usage?: OpenAiRawUsage | null;
  error?: { message?: string; code?: number | string; type?: string };
}

function parseOpenAiUsage(raw?: OpenAiRawUsage | null): AgentTokenUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const prompt = Number(raw.prompt_tokens ?? 0) || 0;
  const completion = Number(raw.completion_tokens ?? 0) || 0;
  const total = Number(raw.total_tokens ?? 0) || prompt + completion;
  const cached =
    Number(
      raw.prompt_tokens_details?.cached_tokens ??
        raw.prompt_cache_hit_tokens ??
        raw.cache_read_input_tokens ??
        0,
    ) || 0;
  const cacheCreation = Number(raw.cache_creation_input_tokens ?? 0) || 0;
  if (prompt <= 0 && completion <= 0 && total <= 0) return undefined;
  return {
    inputTokens: prompt,
    outputTokens: completion,
    totalTokens: total,
    ...(cached > 0 ? { cachedInputTokens: cached } : {}),
    ...(cacheCreation > 0 ? { cacheCreationTokens: cacheCreation } : {}),
  };
}

function deltaContentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((c: { text?: string }) => c?.text ?? '').join('');
  return '';
}

const EPHEMERAL_CACHE_CONTROL = { type: 'ephemeral' } as const;

export function buildOpenAiMessages(
  systemPrompt: string,
  messages: AgentMessage[],
  allowVision: boolean,
  opts?: {
    cacheControl?: boolean;
    toolCacheControl?: boolean;
    toolMsgCacheControl?: boolean;
    includeReasoningContent?: boolean;
  },
): Record<string, unknown>[] {
  const useCacheControl = Boolean(opts?.cacheControl);
  const useToolMsgCacheControl = useCacheControl && opts?.toolMsgCacheControl !== false;
  const reserveToolBp = useCacheControl && opts?.toolCacheControl !== false ? 1 : 0;
  const out: Record<string, unknown>[] = [
    useCacheControl
      ? {
          role: 'system',
          content: [{ type: 'text', text: systemPrompt, cache_control: EPHEMERAL_CACHE_CONTROL }],
        }
      : { role: 'system', content: systemPrompt },
  ];

  const pushUserMessage = (content: string | Record<string, unknown>[]) => {
    const prev = out[out.length - 1];
    // Merge adjacent `role: "user"` messages (e.g. screenshot user block followed immediately by an interjection)
    // so strict OpenAI/Anthropic proxies never reject consecutive user roles with HTTP 400!
    if (prev && prev.role === 'user') {
      const prevBlocks: Record<string, unknown>[] = Array.isArray(prev.content)
        ? [...(prev.content as Record<string, unknown>[])]
        : [{ type: 'text', text: String(prev.content ?? '') }];
      const nextBlocks: Record<string, unknown>[] = Array.isArray(content)
        ? content
        : [{ type: 'text', text: content }];
      prev.content = [...prevBlocks, ...nextBlocks];
      return;
    }
    out.push({ role: 'user', content });
  };

  // Anthropic caps total explicit breakpoints at 4 (including optional tools[last]).
  // Budget: 1 for system + (1 if msg[0] splits staticPrefix) + up to 2 rolling tail anchors
  // (prevTail + currTail) so multi-step tool loops and DashScope strict-breakpoint matching stay hot.
  const firstSplitsStatic =
    useCacheControl &&
    messages[0]?.role === 'user' &&
    Boolean(messages[0].staticPrefix && messages[0].dynamicSuffix);
  const usedStaticBps = (useCacheControl ? 1 : 0) + reserveToolBp + (firstSplitsStatic ? 1 : 0);
  const tailBudget = useCacheControl ? Math.max(0, 4 - usedStaticBps) : 0;

  const pinnedTailIndices = new Set<number>();
  if (tailBudget > 0 && messages.length >= 2) {
    for (let idx = messages.length - 1; idx >= 1 && pinnedTailIndices.size < tailBudget; idx--) {
      if (messages[idx].role === 'user' || messages[idx].role === 'tool') {
        pinnedTailIndices.add(idx);
      }
    }
  }

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.role === 'user') {
      const hasImages = allowVision && msg.images && msg.images.length > 0;
      const splitStaticPrefix = i === 0 && firstSplitsStatic;
      const pinTail = useCacheControl && pinnedTailIndices.has(i);

      if (hasImages || splitStaticPrefix || pinTail) {
        const content: Record<string, unknown>[] = [];
        if (splitStaticPrefix && msg.staticPrefix) {
          content.push({
            type: 'text',
            text: msg.staticPrefix,
            cache_control: EPHEMERAL_CACHE_CONTROL,
          });
          if (msg.dynamicSuffix) {
            content.push({
              type: 'text',
              text: msg.dynamicSuffix,
              ...(pinTail && !hasImages ? { cache_control: EPHEMERAL_CACHE_CONTROL } : {}),
            });
          }
        } else if (msg.text) {
          content.push({
            type: 'text',
            text: msg.text,
            ...(pinTail && !hasImages ? { cache_control: EPHEMERAL_CACHE_CONTROL } : {}),
          });
        }
        if (hasImages) {
          const imgs = msg.images ?? [];
          imgs.forEach((img, imgIdx) => {
            const isLastBlock = imgIdx === imgs.length - 1;
            content.push({
              type: 'image_url',
              image_url: { url: `data:${img.mimeType};base64,${img.data}` },
              // Pin AFTER the image so multi-thousand-token visual input is inside the cached prefix!
              ...(pinTail && isLastBlock ? { cache_control: EPHEMERAL_CACHE_CONTROL } : {}),
            });
          });
        }
        if (content.length === 0) {
          content.push({
            type: 'text',
            text: '请继续',
            ...(pinTail ? { cache_control: EPHEMERAL_CACHE_CONTROL } : {}),
          });
        }
        pushUserMessage(content);
      } else {
        pushUserMessage(msg.text || '请继续');
      }
    } else if (msg.role === 'assistant') {
      const assistantObj: Record<string, unknown> = {
        role: 'assistant',
        content: msg.text || '',
      };
      if (opts?.includeReasoningContent !== false && msg.hadReasoningField) {
        assistantObj.reasoning_content = msg.thinking ?? '';
      }
      if (msg.toolCalls.length > 0) {
        assistantObj.tool_calls = msg.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: {
            name: tc.name,
            arguments: JSON.stringify(tc.args ?? {}),
          },
        }));
      }
      out.push(assistantObj);
    } else if (msg.role === 'tool') {
      const attachedImages: { mimeType: string; data: string; name: string }[] = [];
      const pinToolTail = useCacheControl && pinnedTailIndices.has(i);
      const hasAnyAttachedImages = allowVision && msg.results.some((r) => Boolean(r.image || (r.extraImages && r.extraImages.length > 0)));
      for (let rIdx = 0; rIdx < msg.results.length; rIdx++) {
        const r = msg.results[rIdx];
        const isLastResult = rIdx === msg.results.length - 1;
        const serialized = JSON.stringify(r.output);
        out.push({
          role: 'tool',
          tool_call_id: r.callId,
          content:
            useToolMsgCacheControl && pinToolTail && isLastResult && !hasAnyAttachedImages
              ? [{ type: 'text', text: serialized, cache_control: EPHEMERAL_CACHE_CONTROL }]
              : serialized,
        });
        if (allowVision) {
          if (r.image) attachedImages.push({ ...r.image, name: r.name });
          for (const extra of r.extraImages ?? []) {
            attachedImages.push({ ...extra, name: r.name });
          }
        }
      }
      if (attachedImages.length > 0) {
        pushUserMessage([
          {
            type: 'text',
            text: '以下是工具刚刚截取的 1920×1080 幻灯片实测渲染画面，请结合画面判断视觉留白与对齐：',
          },
          ...attachedImages.map((img, imgIdx) => ({
            type: 'image_url',
            image_url: { url: `data:${img.mimeType};base64,${img.data}` },
            // Place breakpoint on the last image block so the full 1920x1080 screenshot is cached!
            ...(pinToolTail && imgIdx === attachedImages.length - 1
              ? { cache_control: EPHEMERAL_CACHE_CONTROL }
              : {}),
          })),
        ]);
      }
    }
  }

  return out;
}

export function createOpenAiStreamAccumulator(callbacks: AgentTurnCallbacks = {}) {
  const splitter = new StreamThinkSplitter();
  let text = '';
  let thinking = '';
  let hadReasoningField = false;
  let usage: AgentTokenUsage | undefined;
  let finishReason: string | undefined;
  const callMap = new Map<number, { id: string; name: string; rawArgs: string }>();
  const idToSlot = new Map<string, number>();
  // Maps wire `tc.index` to the most recently allocated logical slot so providers reusing `index: 0`
  // for multiple distinct tool_call IDs never collide or route follow-up argument chunks to the wrong call.
  const activeIndexMap = new Map<number, number>();
  let emittedDelta = false;

  const allocNextSlot = (): number => {
    let nextIdx = callMap.size;
    while (callMap.has(nextIdx)) nextIdx += 1;
    return nextIdx;
  };

  const feedEvent = (eventJson: string) => {
    if (!eventJson || eventJson === '[DONE]') return;
    let chunk: OpenAiStreamEvent;
    try {
      chunk = JSON.parse(eventJson) as OpenAiStreamEvent;
    } catch {
      return;
    }
    if (chunk.error) {
      throw new LlmError(
        chunk.error.message ?? tr('模型流式输出中断'),
        classifySseErrorStatus(chunk.error.code, chunk.error.type, chunk.error.message),
      );
    }
    const parsedUsage = parseOpenAiUsage(chunk.usage);
    if (parsedUsage) {
      usage = parsedUsage;
    }
    if (chunk.choices?.[0]?.finish_reason) {
      finishReason = chunk.choices[0].finish_reason;
    }
    const delta = chunk.choices?.[0]?.delta;
    if (!delta) return;

    const reasoningChunk =
      typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0
        ? delta.reasoning_content
        : typeof delta.reasoning === 'string' && delta.reasoning.length > 0
          ? delta.reasoning
          : '';
    if (reasoningChunk) {
      if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) {
        hadReasoningField = true;
      }
      emittedDelta = true;
      thinking += reasoningChunk;
      callbacks.onThinkingDelta?.(reasoningChunk);
    }

    const moreContent = deltaContentText(delta.content);
    if (moreContent) {
      emittedDelta = true;
      const split = splitter.push(moreContent);
      if (split.thinkingDelta) {
        thinking += split.thinkingDelta;
        callbacks.onThinkingDelta?.(split.thinkingDelta);
      }
      if (split.textDelta) {
        text += split.textDelta;
        callbacks.onTextDelta?.(split.textDelta);
      }
    }

    if (Array.isArray(delta.tool_calls)) {
      if (delta.tool_calls.length > 0) emittedDelta = true;
      for (const tc of delta.tool_calls) {
        let idx: number;
        if (tc.id) {
          const existingSlot = idToSlot.get(tc.id);
          if (existingSlot !== undefined) {
            idx = existingSlot;
          } else if (typeof tc.index === 'number') {
            const slotAtIdx = callMap.get(tc.index);
            idx = !slotAtIdx || !slotAtIdx.id || slotAtIdx.id === tc.id ? tc.index : allocNextSlot();
          } else {
            idx = allocNextSlot();
          }
          idToSlot.set(tc.id, idx);
          if (typeof tc.index === 'number') {
            activeIndexMap.set(tc.index, idx);
          }
        } else if (typeof tc.index === 'number') {
          idx = activeIndexMap.get(tc.index) ?? tc.index;
        } else {
          idx = Math.max(0, callMap.size - 1);
        }
        let slot = callMap.get(idx);
        if (!slot) {
          slot = { id: tc.id || '', name: '', rawArgs: '' };
          callMap.set(idx, slot);
        } else if (tc.id) {
          slot.id = tc.id;
        }
        if (tc.function?.name) slot.name += tc.function.name;
        if (tc.function?.arguments) slot.rawArgs += tc.function.arguments;
      }
    }
  };

  const finish = (): AgentTurnResult => {
    const tail = splitter.flush();
    if (tail.thinkingDelta) {
      thinking += tail.thinkingDelta;
      callbacks.onThinkingDelta?.(tail.thinkingDelta);
    }
    if (tail.textDelta) {
      text += tail.textDelta;
      callbacks.onTextDelta?.(tail.textDelta);
    }
    const ordered = [...callMap.entries()].sort((a, b) => a[0] - b[0]);
    const toolCalls: AgentToolCall[] = ordered
      .filter(([, s]) => Boolean(s.name.trim()))
      .map(([idx, s]) => ({
        id: s.id || `call_${Date.now().toString(36)}_${idx + 1}`,
        name: s.name.trim(),
        args: parseToolArgs(s.rawArgs),
      }));

    if (!text.trim() && toolCalls.length === 0 && finishReason === 'content_filter') {
      throw new LlmError(tr('模型内容安全过滤器拦截了本次响应（finish_reason: content_filter）'), 400);
    }

    return {
      text,
      thinking,
      hadReasoningField,
      toolCalls,
      ...(usage ? { usage } : {}),
      ...(finishReason ? { finishReason } : {}),
    };
  };

  return { feedEvent, finish, hasEmittedDelta: () => emittedDelta };
}

async function checkOpenAiResponse(res: Response, signal?: AbortSignal): Promise<Response> {
  if (res.ok) return res;
  const raw = signal ? await readResponseTextWithSignal(res, signal) : await res.text();
  let message = `${res.status} ${res.statusText}`;
  try {
    const json = JSON.parse(raw);
    message = json.error?.message ?? json.message ?? json.detail ?? message;
  } catch {
    if (raw.trim()) message = `${message}：${raw.trim().slice(0, 200)}`;
  }
  const err = new LlmError(String(message), res.status) as LlmError & { retryAfterMs?: number };
  err.retryAfterMs = parseRetryAfterMs(res.headers?.get('retry-after'));
  throw err;
}

async function runOpenAiAgentTurn(
  model: string,
  systemPrompt: string,
  messages: AgentMessage[],
  tools: AgentToolSpec[],
  options: AgentTurnOptions,
): Promise<AgentTurnResult> {
  const cfg = llmSettings();
  const normalizedCfgBaseUrl = cfg.baseUrl.trim().replace(/\/+$/, '');
  const baseUrl = (options.baseUrl ?? cfg.baseUrl).trim().replace(/\/+$/, '');
  const isDifferentBaseUrl =
    options.baseUrl !== undefined &&
    baseUrl.toLowerCase() !== normalizedCfgBaseUrl.toLowerCase();
  const key = options.apiKey ?? llmApiKey(baseUrl);
  if (!key && !isLocalEndpoint(baseUrl)) {
    throw new LlmError(tr('还没有配置模型服务的 API Key，请先到「设置 → 模型与服务」里填写'), 0);
  }

  const doFetch = options.fetchImpl ?? defaultFetch();
  const capKey = `${baseUrl}|${model}`;
  let useStream = openAiStreamToolsCap.get(capKey) !== false;
  let includeStreamUsage = openAiStreamUsageCap.get(capKey) !== false;
  const visionEnabled = options.vision ?? cfg.vision;
  let allowVision = visionEnabled && openAiVisionCap.get(capKey) !== false;
  let usePromptCacheKey =
    Boolean(options.cacheKey) &&
    (openAiCacheKeyCap.has(capKey)
      ? openAiCacheKeyCap.get(capKey) !== false
      : supportsOpenAiPromptCacheKey(baseUrl, model));
  let useCacheControl = openAiCacheControlCap.has(capKey)
    ? openAiCacheControlCap.get(capKey) !== false
    : supportsOpenAiExplicitCacheControl(baseUrl, model);
  const desiredEffort: LlmThinkingEffort =
    options.thinkingEffort !== undefined
      ? options.thinkingEffort
      : isDifferentBaseUrl
        ? ''
        : (cfg.thinkingEffort ?? '');
  const effortCapKey = desiredEffort ? `${capKey}|${desiredEffort}` : '';
  let useReasoningEffort = Boolean(desiredEffort) && openAiReasoningEffortCap.get(effortCapKey) !== false;
  let effortRejectedInTurn = false;
  let useToolCacheControl =
    useCacheControl &&
    (openAiToolCacheControlCap.has(capKey)
      ? openAiToolCacheControlCap.get(capKey) !== false
      : supportsOpenAiToolCacheControl(baseUrl, model));
  let useToolMsgCacheControl =
    useCacheControl &&
    (openAiToolMsgCacheControlCap.has(capKey) ? openAiToolMsgCacheControlCap.get(capKey) !== false : true);
  let includeReasoningContent = openAiReasoningContentCap.get(capKey) !== false;
  const openAiWebSearchMode: 'dashscope' | 'openrouter' | 'openai-search' | null = options.webSearch
    ? isDashScopeUrl(baseUrl)
      ? 'dashscope'
      : /openrouter\.ai/i.test(baseUrl)
        ? 'openrouter'
        : /search-preview/i.test(model)
          ? 'openai-search'
          : null
    : null;
  let useWebSearch = Boolean(openAiWebSearchMode) && openAiWebSearchCap.get(capKey) !== false;

  // Track specifically which flags were explicitly implicated by targeted 400 errors so a single
  // unrelated 400 never poisons unrelated capability caches (vision / streaming / cache_control).
  const implicatedDowngrades = new Set<
    | 'stream'
    | 'streamUsage'
    | 'vision'
    | 'cacheKey'
    | 'cacheControl'
    | 'toolCacheControl'
    | 'toolMsgCacheControl'
    | 'effort'
    | 'reasoningContent'
    | 'webSearch'
  >();

  const hasAnyImages = messages.some(
    (m) =>
      (m.role === 'user' && m.images && m.images.length > 0) ||
      (m.role === 'tool' && m.results.some((r) => Boolean(r.image || (r.extraImages && r.extraImages.length > 0)))),
  );
  const hasReasoningHistory = messages.some((m) => m.role === 'assistant' && Boolean(m.hadReasoningField));

  const baseOpenAiTools = tools.map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description,
      parameters: toOpenAiSchema(t.parameters),
    },
  }));

  let lastError: LlmError | null = null;

  const parseNonStreamReply = (json: OpenAiNonStreamReply): AgentTurnResult => {
    const errEnv = extractJsonErrorEnvelope(json);
    if (errEnv) {
      throw new LlmError(errEnv.message, errEnv.status);
    }
    const choice = json.choices?.[0];
    const msg = choice?.message;
    const finishReason = typeof choice?.finish_reason === 'string' ? choice.finish_reason : undefined;
    const splitter = new StreamThinkSplitter();
    const rawText = deltaContentText(msg?.content);
    const s1 = splitter.push(rawText);
    const s2 = splitter.flush();
    const fullText = s1.textDelta + s2.textDelta;
    const hasReasoningContentField =
      typeof msg?.reasoning_content === 'string' && msg.reasoning_content.length > 0;
    const reasoningField = hasReasoningContentField
      ? msg!.reasoning_content!
      : typeof msg?.reasoning === 'string'
        ? msg.reasoning
        : '';
    const fullThinking = reasoningField + s1.thinkingDelta + s2.thinkingDelta;
    if (fullThinking) options.onThinkingDelta?.(fullThinking);
    if (fullText) options.onTextDelta?.(fullText);

    const toolCalls: AgentToolCall[] = (msg?.tool_calls ?? [])
      .filter((tc) => Boolean(tc.function?.name))
      .map((tc, idx) => ({
        id: tc.id || `call_${Date.now().toString(36)}_${idx + 1}`,
        name: String(tc.function!.name).trim(),
        args: parseToolArgs(tc.function?.arguments ?? ''),
      }));

    if (!fullText.trim() && toolCalls.length === 0 && finishReason === 'content_filter') {
      throw new LlmError(tr('模型内容安全过滤器拦截了本次响应（finish_reason: content_filter）'), 400);
    }
    const usage = parseOpenAiUsage(json.usage);

    return {
      text: fullText,
      thinking: fullThinking,
      hadReasoningField: hasReasoningContentField,
      toolCalls,
      ...(usage ? { usage } : {}),
      ...(finishReason ? { finishReason } : {}),
    };
  };

  for (let attempt = 0; attempt < 12; attempt++) {
    const applyToolBp = useCacheControl && useToolCacheControl && baseOpenAiTools.length > 0;
    const openAiTools = applyToolBp
      ? baseOpenAiTools.map((tool, idx) =>
          idx === baseOpenAiTools.length - 1
            ? { ...tool, cache_control: EPHEMERAL_CACHE_CONTROL }
            : tool,
        )
      : baseOpenAiTools;
    const payload: Record<string, unknown> = {
      model,
      messages: buildOpenAiMessages(systemPrompt, messages, allowVision, {
        cacheControl: useCacheControl,
        toolCacheControl: applyToolBp,
        toolMsgCacheControl: useToolMsgCacheControl,
        includeReasoningContent,
      }),
      stream: useStream,
    };
    if (useReasoningEffort && desiredEffort) {
      if (isDashScopeUrl(baseUrl) || /qwen3/i.test(model)) {
        payload.enable_thinking = true;
        payload.thinking_budget = desiredEffort === 'low' ? 1024 : desiredEffort === 'medium' ? 4096 : 16384;
      } else {
        payload.reasoning_effort = desiredEffort;
      }
    }
    if (usePromptCacheKey && options.cacheKey) {
      payload.prompt_cache_key = options.cacheKey;
    }
    if (useStream && includeStreamUsage) {
      payload.stream_options = { include_usage: true };
    }
    if (openAiTools.length > 0) {
      payload.tools = openAiTools;
      payload.tool_choice = 'auto';
    }
    if (useWebSearch && openAiWebSearchMode) {
      if (openAiWebSearchMode === 'dashscope') {
        payload.enable_search = true;
      } else if (openAiWebSearchMode === 'openrouter') {
        payload.plugins = [{ id: 'web' }];
      } else if (openAiWebSearchMode === 'openai-search') {
        payload.web_search_options = {};
      }
    }

    let attemptEmittedDelta = false;
    try {
      const fetchTimeout = createLinkedTimeoutSignal(
        options.fetchTimeoutMs ?? (useStream ? DEFAULT_FETCH_HEADERS_TIMEOUT_MS : DEFAULT_NON_STREAM_TIMEOUT_MS),
        options.signal,
      );
      let res: Response;
      let nonStreamJson: OpenAiNonStreamReply | null = null;
      let jsonFallbackRaw: string | null = null;
      try {
        res = await checkOpenAiResponse(
          await doFetch(`${baseUrl}/chat/completions`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(key ? { Authorization: `Bearer ${key}` } : {}),
            },
            body: JSON.stringify(payload),
            signal: fetchTimeout.signal,
          }),
          fetchTimeout.signal,
        );
        if (!useStream) {
          const rawText = await readResponseTextWithSignal(res, fetchTimeout.signal);
          try {
            nonStreamJson = JSON.parse(rawText) as OpenAiNonStreamReply;
          } catch {
            throw new LlmError(tr('模型返回了无效 JSON 响应：{0}', rawText.slice(0, 180)), 502);
          }
        } else if (isJsonContentType(res.headers?.get('content-type'))) {
          jsonFallbackRaw = await readResponseTextWithSignal(res, fetchTimeout.signal);
        }
      } catch (err) {
        if (fetchTimeout.timedOut()) throw fetchTimeout.timeoutError();
        throw err;
      } finally {
        fetchTimeout.cleanup();
      }

      const persistCapabilities = () => {
        if (useStream || implicatedDowngrades.has('stream')) openAiStreamToolsCap.set(capKey, useStream);
        if (includeStreamUsage || implicatedDowngrades.has('streamUsage')) openAiStreamUsageCap.set(capKey, includeStreamUsage);
        if (openAiWebSearchMode && (useWebSearch || implicatedDowngrades.has('webSearch'))) {
          openAiWebSearchCap.set(capKey, useWebSearch);
        }
        if (usePromptCacheKey || implicatedDowngrades.has('cacheKey')) openAiCacheKeyCap.set(capKey, usePromptCacheKey);
        if (useCacheControl || implicatedDowngrades.has('cacheControl')) openAiCacheControlCap.set(capKey, useCacheControl);
        if (useToolCacheControl || implicatedDowngrades.has('toolCacheControl')) openAiToolCacheControlCap.set(capKey, useToolCacheControl);
        if (useToolMsgCacheControl || implicatedDowngrades.has('toolMsgCacheControl')) openAiToolMsgCacheControlCap.set(capKey, useToolMsgCacheControl);
        if (!allowVision && hasAnyImages && implicatedDowngrades.has('vision')) openAiVisionCap.set(capKey, false);
        if (!includeReasoningContent && hasReasoningHistory && implicatedDowngrades.has('reasoningContent')) {
          openAiReasoningContentCap.set(capKey, false);
        }
        if (effortCapKey) {
          if (useReasoningEffort) openAiReasoningEffortCap.set(effortCapKey, true);
          else if (effortRejectedInTurn && implicatedDowngrades.has('effort')) openAiReasoningEffortCap.set(effortCapKey, false);
        }
      };

      if (!useStream) {
        const parsedReply = parseNonStreamReply(nonStreamJson ?? {});
        persistCapabilities();
        return parsedReply;
      }

      // Some gateways return HTTP 200 with `Content-Type: application/json` (error envelope or non-stream reply).
      if (jsonFallbackRaw !== null) {
        const rawJson = jsonFallbackRaw;
        let parsedJson: OpenAiNonStreamReply;
        try {
          parsedJson = JSON.parse(rawJson) as OpenAiNonStreamReply;
        } catch {
          throw new LlmError(tr('模型返回了无效 JSON 响应：{0}', rawJson.slice(0, 180)), 502);
        }
        const parsedReply = parseNonStreamReply(parsedJson);
        persistCapabilities();
        return parsedReply;
      }

      if (!res.body) throw new LlmError(tr('模型没有返回内容（空响应）'), 0);
      const acc = createOpenAiStreamAccumulator(options);
      const reader = res.body.getReader();
      const chunkReader = createStreamChunkReader(reader, SSE_CHUNK_IDLE_TIMEOUT_MS, options.signal);
      const sse = new SseReader();
      try {
        for (let piece = await chunkReader.read(); !piece.done; piece = await chunkReader.read()) {
          for (const ev of sse.push(piece.value)) {
            acc.feedEvent(ev);
            if (acc.hasEmittedDelta()) attemptEmittedDelta = true;
          }
        }
        for (const ev of sse.end()) {
          acc.feedEvent(ev);
          if (acc.hasEmittedDelta()) attemptEmittedDelta = true;
        }
      } finally {
        chunkReader.close();
        if (acc.hasEmittedDelta()) attemptEmittedDelta = true;
        void reader.cancel().catch(() => {});
      }
      if (!sse.sawDataLine && !attemptEmittedDelta) {
        if (sse.nonDataSample) {
          try {
            const parsedSample = JSON.parse(sse.nonDataSample) as unknown;
            const errEnv = extractJsonErrorEnvelope(parsedSample);
            if (errEnv) throw new LlmError(errEnv.message, errEnv.status);
          } catch (err) {
            if (err instanceof LlmError) throw err;
          }
          throw new LlmError(tr('模型流式接口返回了非 SSE 响应：{0}', sse.nonDataSample.slice(0, 180)), 502);
        }
        throw new LlmError(tr('模型流式连接提前断开（未收到任何数据事件）'), 502);
      }
      persistCapabilities();
      return acc.finish();
    } catch (err) {
      if (attemptEmittedDelta) throw err;
      if (!(err instanceof LlmError) || (err.status !== 400 && err.status !== 422)) throw err;
      lastError = err;
      if (/context_length_exceeded|maximum context length|too many tokens|content_policy|safety|invalid_api_key|model_not_found|does not exist|insufficient_quota/i.test(err.message)) {
        throw err;
      }
      // Pass 1: Strictly field-specific targeted downgrades (ONLY implicated flags persist to shared capability caches).
      // Generic `extra_field` / `unknown parameter` errors fall through to Pass 2 non-persisted peeling so one
      // rejected parameter can never permanently disable unrelated prompt-caching or reasoning capabilities!
      if (includeReasoningContent && hasReasoningHistory && /reasoning_content/i.test(err.message)) {
        includeReasoningContent = false;
        implicatedDowngrades.add('reasoningContent');
        continue;
      }
      if (useToolCacheControl && /tools?\b.*cache_control|invalid.*tool|tools\[/i.test(err.message)) {
        useToolCacheControl = false;
        implicatedDowngrades.add('toolCacheControl');
        continue;
      }
      if (useToolMsgCacheControl && /role.*tool.*content.*string|tool.*message.*array|tool_call_id.*content/i.test(err.message)) {
        useToolMsgCacheControl = false;
        implicatedDowngrades.add('toolMsgCacheControl');
        continue;
      }
      if (useCacheControl && /cache_control|content.*string/i.test(err.message)) {
        useToolCacheControl = false;
        useToolMsgCacheControl = false;
        useCacheControl = false;
        implicatedDowngrades.add('cacheControl');
        implicatedDowngrades.add('toolCacheControl');
        continue;
      }
      if (allowVision && hasAnyImages && /image_url|vision|multimodal|image.*not supported|cannot.*image/i.test(err.message)) {
        allowVision = false;
        implicatedDowngrades.add('vision');
        continue;
      }
      if (useWebSearch && /enable_search|web_search_options|plugins|web.*search/i.test(err.message)) {
        useWebSearch = false;
        implicatedDowngrades.add('webSearch');
        continue;
      }
      if (useReasoningEffort && /reasoning_effort|thinking_budget|enable_thinking|thinking|reasoning/i.test(err.message)) {
        useReasoningEffort = false;
        effortRejectedInTurn = true;
        implicatedDowngrades.add('effort');
        continue;
      }
      if (usePromptCacheKey && /prompt_cache_key/i.test(err.message)) {
        usePromptCacheKey = false;
        implicatedDowngrades.add('cacheKey');
        continue;
      }
      if (useStream && includeStreamUsage && /stream_options|include_usage/i.test(err.message)) {
        includeStreamUsage = false;
        implicatedDowngrades.add('streamUsage');
        continue;
      }
      if (useStream && /stream.*tool|tool.*stream|streaming.*not supported/i.test(err.message)) {
        useStream = false;
        implicatedDowngrades.add('stream');
        continue;
      }
      // Pass 2: Non-targeted fallback peel (NOT added to `implicatedDowngrades` so an unrelated 400 cannot poison global caches!)
      if (useWebSearch) {
        useWebSearch = false;
        continue;
      }
      if (useReasoningEffort) {
        useReasoningEffort = false;
        effortRejectedInTurn = true;
        continue;
      }
      if (includeReasoningContent && hasReasoningHistory) {
        includeReasoningContent = false;
        continue;
      }
      if (useToolCacheControl) {
        useToolCacheControl = false;
        continue;
      }
      if (useToolMsgCacheControl) {
        useToolMsgCacheControl = false;
        continue;
      }
      if (useCacheControl) {
        useCacheControl = false;
        continue;
      }
      if (usePromptCacheKey) {
        usePromptCacheKey = false;
        continue;
      }
      if (allowVision && hasAnyImages) {
        allowVision = false;
        continue;
      }
      if (useStream && includeStreamUsage) {
        includeStreamUsage = false;
        continue;
      }
      if (useStream) {
        useStream = false;
        continue;
      }
      throw err;
    }
  }

  throw lastError ?? new LlmError(tr('模型工具调用请求参数不兼容'), 400);
}
