import { tr } from './i18n';
import { net } from 'electron';
import {
  generateJson as generateGeminiJson,
  listModels as listGeminiModels,
  pingModel as pingGeminiModel,
  type GenerateOptions,
  type Part,
} from './gemini';
import {
  classifySseErrorStatus,
  createLinkedTimeoutSignal,
  createStreamChunkReader,
  DEFAULT_FETCH_HEADERS_TIMEOUT_MS,
  DEFAULT_NON_STREAM_TIMEOUT_MS,
  extractJsonErrorEnvelope,
  isJsonContentType,
  isLocalEndpoint,
  LlmError,
  parseModelJson,
  schemaPrompt,
  SSE_CHUNK_IDLE_TIMEOUT_MS,
  stripThinking,
  type SchemaNode,
} from './llm-json';
import { activeLlmProvider, currentSettings, isDashScopeUrl, llmApiKey, llmSettings, resolveLlmProfileAuth } from './settings';
import { SseReader } from './sse';
import { GenerationStats, LlmCheckOptions, LlmThinkingEffort, ModelOption, StudioTokenUsage } from './types';

export { LlmError, type GenerateOptions, type Part };

export function usesCloudPdfUpload(): boolean {
  return activeLlmProvider() === 'gemini';
}

// Per-endpoint capability memory so an unsupported optional field is only tried once per run.
interface EndpointCaps {
  jsonObject: boolean;
  disableThinking: boolean;
  streamUsage: boolean;
  promptCacheKey: boolean;
  cacheControl: boolean;
}

const capsFor = new Map<string, EndpointCaps>();
const openAiJsonEffortUnsupported = new Set<string>();

export function resetOpenAiJsonCapsForTest(): void {
  capsFor.clear();
  openAiJsonEffortUnsupported.clear();
}

function getCaps(baseUrl: string, model: string): EndpointCaps {
  const key = `${baseUrl}|${model}`;
  let caps = capsFor.get(key);
  if (!caps) {
    const canToggleThinking = isDashScopeUrl(baseUrl) || /siliconflow\.cn/i.test(baseUrl) || /qwen3/i.test(model);
    const promptCacheKey =
      /api\.openai\.com|openai\.azure\.com/i.test(baseUrl) ||
      /^(?:gpt-|o1|o3|o4|codex)/i.test(model.trim());
    const cacheControl =
      /claude|anthropic/i.test(model) ||
      /openrouter\.ai|anthropic\.com/i.test(baseUrl) ||
      isDashScopeUrl(baseUrl);
    caps = {
      jsonObject: true,
      disableThinking: canToggleThinking,
      streamUsage: true,
      promptCacheKey,
      cacheControl,
    };
    capsFor.set(key, caps);
  }
  return caps;
}

export async function generateJson<T>(
  model: string,
  systemPrompt: string,
  parts: Part[],
  responseSchema: object,
  options: GenerateOptions = {},
): Promise<T> {
  const provider = options.provider ?? activeLlmProvider();
  if (provider === 'gemini') {
    return generateGeminiJson<T>(model, systemPrompt, parts, responseSchema, options);
  }
  return generateOpenAiJson<T>(model, systemPrompt, parts, responseSchema as SchemaNode, options);
}

export async function generateOpenAiJson<T>(
  model: string,
  systemPrompt: string,
  parts: Part[],
  responseSchema: SchemaNode,
  options: GenerateOptions,
): Promise<T> {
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

  const caps = getCaps(baseUrl, model);
  const desiredEffort: LlmThinkingEffort = options.fast
    ? ''
    : options.thinkingEffort !== undefined
      ? options.thinkingEffort
      : isDifferentBaseUrl
        ? ''
        : (cfg.thinkingEffort ?? '');
  const effortKey = desiredEffort ? `${baseUrl}|${model}|${desiredEffort}` : '';
  let useReasoningEffort = Boolean(desiredEffort) && !openAiJsonEffortUnsupported.has(effortKey);
  let effortRejectedInCall = false;
  let effortImplicated = false;
  let useTemperature = typeof options.temperature === 'number';
  let activeParts = parts;
  // Work on a local copy of capabilities and track explicitly implicated downgrades so an unrelated 400
  // (e.g. a text-only model rejecting inlineData) never permanently poisons session-wide capabilities.
  const trialCaps = { ...caps };
  const implicatedDowngrades = new Set<keyof EndpointCaps>();
  let lastError: LlmError | null = null;
  const FATAL_400_RE = /context_length_exceeded|maximum context length|too many tokens|content_policy|safety|invalid_api_key|model_not_found|does not exist|insufficient_quota/i;

  for (let attempt = 0; attempt < 9; attempt++) {
    const autoStreamThinking =
      !options.fast &&
      useReasoningEffort &&
      Boolean(desiredEffort) &&
      (isDashScopeUrl(baseUrl) || /qwen3/i.test(model));
    const useStream = Boolean(options.fast || options.stream || options.onText || autoStreamThinking);
    const attemptOptions = useTemperature ? options : { ...options, temperature: undefined };
    const body = buildOpenAiJsonBody(
      baseUrl,
      model,
      systemPrompt,
      activeParts,
      responseSchema,
      autoStreamThinking ? { ...attemptOptions, stream: true } : attemptOptions,
      trialCaps,
      useReasoningEffort ? desiredEffort : '',
    );
    try {
      const result = useStream
        ? await streamOpenAiOnce<T>(baseUrl, key, body, trialCaps, options)
        : await callOpenAiOnce<T>(baseUrl, key, body, options);
      for (const flag of ['jsonObject', 'disableThinking', 'streamUsage', 'promptCacheKey', 'cacheControl'] as const) {
        if (trialCaps[flag] || implicatedDowngrades.has(flag)) {
          caps[flag] = trialCaps[flag];
        }
      }
      if (effortRejectedInCall && effortImplicated && effortKey) {
        openAiJsonEffortUnsupported.add(effortKey);
      }
      return result;
    } catch (err) {
      if ((err as { emittedAnyDelta?: boolean } | null)?.emittedAnyDelta) throw err;
      if (!(err instanceof LlmError) || (err.status !== 400 && err.status !== 422)) throw err;
      lastError = err;
      if (FATAL_400_RE.test(err.message)) throw err;

      // Targeted downgrades first (strictly field-specific regexes so generic `extra_field` / `unknown parameter`
      // wording from another parameter can never poison unrelated session-wide capability caches).
      const hasImages = activeParts.some((p) => 'inlineData' in p);
      if (
        hasImages &&
        /image_url|vision|multimodal|image.*not supported|cannot.*image|does not support.*image/i.test(err.message)
      ) {
        console.warn(`[llm] ${model} rejected image input, retrying with slide text only`);
        activeParts = activeParts.filter((p) => !('inlineData' in p));
        continue;
      }
      if (
        useReasoningEffort &&
        /reasoning_effort|thinking_budget|enable_thinking|thinking|reasoning/i.test(err.message)
      ) {
        useReasoningEffort = false;
        effortRejectedInCall = true;
        if (!/non[- ]?streaming/i.test(err.message)) {
          effortImplicated = true;
        }
        continue;
      }
      if (useTemperature && /temperature/i.test(err.message)) {
        useTemperature = false;
        continue;
      }
      if (trialCaps.cacheControl && /cache_control|content.*string/i.test(err.message)) {
        trialCaps.cacheControl = false;
        implicatedDowngrades.add('cacheControl');
        continue;
      }
      if (options.cacheKey && trialCaps.promptCacheKey && /prompt_cache_key/i.test(err.message)) {
        trialCaps.promptCacheKey = false;
        implicatedDowngrades.add('promptCacheKey');
        continue;
      }
      if (options.fast && trialCaps.disableThinking && /enable_thinking|thinking/i.test(err.message)) {
        trialCaps.disableThinking = false;
        implicatedDowngrades.add('disableThinking');
        continue;
      }
      if (useStream && trialCaps.streamUsage && /stream_options|include_usage/i.test(err.message)) {
        trialCaps.streamUsage = false;
        implicatedDowngrades.add('streamUsage');
        continue;
      }
      if (trialCaps.jsonObject && /response_format|json_object/i.test(err.message)) {
        trialCaps.jsonObject = false;
        implicatedDowngrades.add('jsonObject');
        continue;
      }

      // Non-targeted fallback peel (NOT added to `implicatedDowngrades` so an ambiguous 400
      // cannot poison session-wide capabilities).
      if (hasImages) {
        console.warn(`[llm] ${model} rejected request with image input, retrying with slide text only`);
        activeParts = activeParts.filter((p) => !('inlineData' in p));
        continue;
      }
      if (trialCaps.cacheControl) {
        trialCaps.cacheControl = false;
        continue;
      }
      if (options.cacheKey && trialCaps.promptCacheKey) {
        trialCaps.promptCacheKey = false;
        continue;
      }
      if (useReasoningEffort) {
        useReasoningEffort = false;
        effortRejectedInCall = true;
        continue;
      }
      if (options.fast && trialCaps.disableThinking) {
        trialCaps.disableThinking = false;
        continue;
      }
      if (useStream && trialCaps.streamUsage) {
        trialCaps.streamUsage = false;
        continue;
      }
      if (trialCaps.jsonObject) {
        trialCaps.jsonObject = false;
        continue;
      }
      throw err;
    }
  }
  throw lastError ?? new LlmError(tr('模型请求参数不兼容'), 400);
}

export function buildOpenAiJsonBody(
  baseUrl: string,
  model: string,
  systemPrompt: string,
  parts: Part[],
  responseSchema: SchemaNode,
  options: GenerateOptions,
  caps: EndpointCaps = getCaps(baseUrl, model),
  thinkingEffort: LlmThinkingEffort = options.fast ? '' : (options.thinkingEffort ?? ''),
): string {
  const system = `${systemPrompt}\n\n${schemaPrompt(responseSchema)}`;
  const hasImage = parts.some((p) => 'inlineData' in p);
  const hasSplitPrefix = caps.cacheControl && parts.length >= 2 && 'text' in parts[0];
  const userContent =
    hasImage || hasSplitPrefix
      ? parts
          .map((p, idx) => {
            if ('text' in p) {
              return {
                type: 'text',
                text: p.text,
                ...(hasSplitPrefix && idx === 0 ? { cache_control: { type: 'ephemeral' } } : {}),
              };
            }
            if ('inlineData' in p) {
              return {
                type: 'image_url',
                image_url: { url: `data:${p.inlineData.mimeType};base64,${p.inlineData.data}` },
              };
            }
            return null;
          })
          .filter(Boolean)
      : parts
          .filter((p): p is { text: string } => 'text' in p)
          .map((p) => p.text)
          .join('\n\n');

  const systemMessage = caps.cacheControl
    ? {
        role: 'system',
        content: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
      }
    : { role: 'system', content: system };

  const autoStreamThinking =
    !options.fast && Boolean(thinkingEffort) && (isDashScopeUrl(baseUrl) || /qwen3/i.test(model));
  const useStream = Boolean(options.fast || options.stream || options.onText || autoStreamThinking);
  const payload: Record<string, unknown> = {
    model,
    messages: [systemMessage, { role: 'user', content: userContent }],
    stream: useStream,
    ...(typeof options.temperature === 'number' ? { temperature: options.temperature } : {}),
  };
  if (options.cacheKey && caps.promptCacheKey) payload.prompt_cache_key = options.cacheKey;
  if (caps.jsonObject) payload.response_format = { type: 'json_object' };
  if (options.fast && caps.disableThinking) {
    payload.enable_thinking = false;
  } else if (!options.fast && thinkingEffort) {
    if (isDashScopeUrl(baseUrl) || /qwen3/i.test(model)) {
      payload.enable_thinking = true;
      payload.thinking_budget = thinkingEffort === 'low' ? 1024 : thinkingEffort === 'medium' ? 4096 : 16384;
    } else {
      payload.reasoning_effort = thinkingEffort;
    }
  }
  if (useStream && caps.streamUsage) payload.stream_options = { include_usage: true };
  return JSON.stringify(payload);
}

function authHeaders(key: string): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    ...(key ? { Authorization: `Bearer ${key}` } : {}),
  };
}

export async function readResponseTextWithSignal(res: Response, signal: AbortSignal): Promise<string> {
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

async function checkOpenAi(res: Response, signal?: AbortSignal): Promise<Response> {
  if (res.ok) return res;
  const raw = signal ? await readResponseTextWithSignal(res, signal) : await res.text();
  let message = `${res.status} ${res.statusText}`;
  try {
    const json = JSON.parse(raw);
    message = json.error?.message ?? json.message ?? json.detail ?? message;
  } catch {
    if (raw.trim()) message = `${message}：${raw.trim().slice(0, 180)}`;
  }
  throw new LlmError(String(message), res.status);
}

function emitOpenAiUsage(usage: OpenAiUsage | undefined, onUsage?: (usage: StudioTokenUsage) => void): void {
  if (!usage || !onUsage) return;
  const inp = Number(usage.prompt_tokens ?? 0) || 0;
  const out = Number(usage.completion_tokens ?? 0) || 0;
  const total = Number(usage.total_tokens ?? 0) || inp + out;
  const cached = usage.prompt_tokens_details?.cached_tokens ??
    usage.prompt_cache_hit_tokens ?? usage.cache_read_input_tokens;
  const cacheCreation = Number(usage.cache_creation_input_tokens ?? 0) || 0;
  if (inp <= 0 && out <= 0 && total <= 0) return;
  onUsage({
    inputTokens: inp,
    outputTokens: out,
    totalTokens: total,
    ...(cached != null ? { cachedInputTokens: Number(cached) || 0 } : {}),
    ...(cacheCreation > 0 ? { cacheCreationTokens: cacheCreation } : {}),
  });
}

async function callOpenAiOnce<T>(baseUrl: string, key: string, body: string, options: GenerateOptions): Promise<T> {
  const doFetch: typeof fetch =
    options.fetchImpl ?? ((net?.fetch ? net.fetch.bind(net) : globalThis.fetch) as typeof fetch);
  const timeout = createLinkedTimeoutSignal(
    options.fetchTimeoutMs ?? DEFAULT_NON_STREAM_TIMEOUT_MS,
    options.signal,
  );
  try {
    const res = await checkOpenAi(
      await doFetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: authHeaders(key),
        body,
        signal: timeout.signal,
      }),
      timeout.signal,
    );
    const rawJson = await readResponseTextWithSignal(res, timeout.signal);
    const json: OpenAiReply = JSON.parse(rawJson);
    const errEnv = extractJsonErrorEnvelope(json);
    if (errEnv) {
      throw new LlmError(errEnv.message, errEnv.status);
    }
    emitOpenAiUsage(json.usage, options.onUsage);
    const content = messageText(json.choices?.[0]?.message?.content);
    return parseModelJson<T>(content);
  } catch (err) {
    if (timeout.timedOut()) throw timeout.timeoutError();
    throw err;
  } finally {
    timeout.cleanup();
  }
}

function throwNonSseOpenAiError(sample: string): never {
  try {
    const parsedJson = JSON.parse(sample) as unknown;
    const errEnv = extractJsonErrorEnvelope(parsedJson);
    if (errEnv) {
      throw new LlmError(errEnv.message, errEnv.status);
    }
  } catch (err) {
    if (err instanceof LlmError) throw err;
  }
  throw new LlmError(tr('模型流式接口返回了非 SSE 响应：{0}', sample.slice(0, 180)), 502);
}

async function streamOpenAiOnce<T>(
  baseUrl: string,
  key: string,
  body: string,
  caps: EndpointCaps,
  options: GenerateOptions,
): Promise<T> {
  const sent = Date.now();
  const doFetch: typeof fetch =
    options.fetchImpl ?? ((net?.fetch ? net.fetch.bind(net) : globalThis.fetch) as typeof fetch);
  const headersTimeout = createLinkedTimeoutSignal(
    options.fetchTimeoutMs ?? DEFAULT_FETCH_HEADERS_TIMEOUT_MS,
    options.signal,
  );
  let res: Response;
  let jsonFallbackRaw: string | null = null;
  try {
    res = await checkOpenAi(
      await doFetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: authHeaders(key),
        body,
        signal: headersTimeout.signal,
      }),
      headersTimeout.signal,
    );
    // Some OpenAI-compatible proxies return HTTP 200 with `application/json` (either a JSON error envelope
    // or a non-streamed completion ignoring `stream: true`). Read body under timeout before releasing headers timer.
    if (isJsonContentType(res.headers?.get('content-type'))) {
      jsonFallbackRaw = await readResponseTextWithSignal(res, headersTimeout.signal);
    }
  } catch (err) {
    if (headersTimeout.timedOut()) throw headersTimeout.timeoutError();
    throw err;
  } finally {
    headersTimeout.cleanup();
  }

  if (jsonFallbackRaw !== null) {
    const rawJson = jsonFallbackRaw;
    let json: OpenAiReply;
    try {
      json = JSON.parse(rawJson) as OpenAiReply;
    } catch {
      throw new LlmError(tr('模型返回了无效 JSON 响应：{0}', rawJson.slice(0, 180)), 502);
    }
    const errEnv = extractJsonErrorEnvelope(json);
    if (errEnv) {
      throw new LlmError(errEnv.message, errEnv.status);
    }
    const content = messageText(json.choices?.[0]?.message?.content);
    const { text: stripped, hadThought } = stripThinking(content);
    if (stripped) options.onText?.(stripped);
    const usage = json.usage;
    const cachedTokens = usage
      ? (usage.prompt_tokens_details?.cached_tokens ??
          usage.prompt_cache_hit_tokens ??
          usage.cache_read_input_tokens ??
          0)
      : null;
    emitOpenAiUsage(usage, options.onUsage);
    options.onStats?.({
      firstMs: stripped ? Date.now() - sent : null,
      promptTokens: usage?.prompt_tokens ?? null,
      cachedInputTokens: cachedTokens,
      thoughtTokens: usage?.completion_tokens_details?.reasoning_tokens ?? (hadThought ? 1 : usage ? 0 : null),
      outputTokens: usage?.completion_tokens ?? null,
      thinking: caps.disableThinking ? 'enable_thinking false' : tr('模型默认'),
    });
    return parseModelJson<T>(content);
  }

  if (!res.body) throw new LlmError(tr('模型没有返回内容（空响应）'), 0);

  let raw = '';
  let reasoningChars = 0;
  let sawThoughtTag = false;
  let firstMs: number | null = null;
  let emittedAnyDelta = false;
  let usage: OpenAiUsage | undefined;

  const consume = (events: string[]) => {
    for (const event of events) {
      if (event === '[DONE]') continue;
      let chunk: OpenAiStreamChunk;
      try {
        chunk = JSON.parse(event);
      } catch {
        continue;
      }
      if (chunk.error) {
        throw new LlmError(
          chunk.error.message ?? tr('模型流式输出中断'),
          classifySseErrorStatus(chunk.error.code, chunk.error.type, chunk.error.message),
        );
      }
      if (chunk.usage) usage = chunk.usage;
      const delta = chunk.choices?.[0]?.delta;
      if (delta?.reasoning_content) {
        reasoningChars += delta.reasoning_content.length;
        emittedAnyDelta = true;
      }
      const more = messageText(delta?.content);
      if (!more) continue;
      raw += more;
      emittedAnyDelta = true;
      const { text, hadThought } = stripThinking(raw);
      if (hadThought) sawThoughtTag = true;
      if (!text) continue;
      firstMs ??= Date.now() - sent;
      options.onText?.(text);
    }
  };

  const reader = res.body.getReader();
  const sse = new SseReader();
  const idleMs = options.streamIdleTimeoutMs ?? SSE_CHUNK_IDLE_TIMEOUT_MS;
  const chunkReader = createStreamChunkReader(reader, idleMs, options.signal);
  try {
    for (let piece = await chunkReader.read(); !piece.done; piece = await chunkReader.read()) {
      consume(sse.push(piece.value));
    }
    consume(sse.end());
  } catch (err) {
    if (emittedAnyDelta && err && typeof err === 'object') {
      (err as { emittedAnyDelta?: boolean }).emittedAnyDelta = true;
    }
    throw err;
  } finally {
    chunkReader.close();
    void reader.cancel().catch(() => {});
  }

  if (!sse.sawDataLine && !raw.trim() && sse.nonDataSample) {
    throwNonSseOpenAiError(sse.nonDataSample);
  }

  const reasoningTokens =
    usage?.completion_tokens_details?.reasoning_tokens ??
    (reasoningChars > 0 || sawThoughtTag ? Math.ceil(reasoningChars / 2) : usage ? 0 : null);
  const cachedTokens = usage
    ? (usage.prompt_tokens_details?.cached_tokens ??
        usage.prompt_cache_hit_tokens ??
        usage.cache_read_input_tokens ??
        0)
    : null;
  emitOpenAiUsage(usage, options.onUsage);
  options.onStats?.({
    firstMs,
    promptTokens: usage?.prompt_tokens ?? null,
    cachedInputTokens: cachedTokens,
    thoughtTokens: reasoningTokens,
    outputTokens: usage?.completion_tokens ?? null,
    thinking: caps.disableThinking ? 'enable_thinking false' : tr('模型默认'),
  });
  return parseModelJson<T>(raw);
}

function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((c: { text?: string }) => c?.text ?? '').join('');
  return '';
}

interface OpenAiUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number };
  prompt_cache_hit_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  completion_tokens_details?: { reasoning_tokens?: number };
}

interface OpenAiReply {
  choices?: { message?: { content?: unknown } }[];
  usage?: OpenAiUsage;
}

interface OpenAiStreamChunk {
  choices?: { delta?: { content?: unknown; reasoning_content?: string | null } }[];
  usage?: OpenAiUsage;
  error?: { message?: string; code?: number | string; type?: string };
}

function sameOrigin(a: string, b: string): boolean {
  const ta = a.trim();
  const tb = b.trim();
  if (!ta || !tb) return false;
  try {
    const ua = new URL(ta);
    const ub = new URL(tb);
    return `${ua.protocol}//${ua.host}`.toLowerCase() === `${ub.protocol}//${ub.host}`.toLowerCase();
  } catch {
    return ta.replace(/\/+$/, '').toLowerCase() === tb.replace(/\/+$/, '').toLowerCase();
  }
}

function resolveOpenAiCheckKey(
  check: LlmCheckOptions | undefined,
  profileAuth: ReturnType<typeof resolveLlmProfileAuth>,
  baseUrl: string,
): string {
  if (check?.apiKey !== undefined) return check.apiKey.trim();
  if (profileAuth) {
    const explicitBase = check?.baseUrl?.trim();
    if (!explicitBase || sameOrigin(explicitBase, profileAuth.profile.baseUrl)) {
      return profileAuth.key;
    }
  }
  return llmApiKey(baseUrl);
}

export async function listModels(check?: LlmCheckOptions): Promise<ModelOption[]> {
  const profileAuth = check?.profileId ? resolveLlmProfileAuth(check.profileId) : null;
  const provider = check?.provider ?? profileAuth?.profile.provider ?? activeLlmProvider();
  if (provider === 'gemini') {
    const key =
      check?.apiKey !== undefined
        ? check.apiKey.trim()
        : profileAuth
          ? profileAuth.key
          : currentSettings().apiKey;
    return listGeminiModels(key);
  }
  const cfg = llmSettings();
  const baseUrl = (check?.baseUrl?.trim() || profileAuth?.profile.baseUrl || cfg.baseUrl).replace(/\/+$/, '');
  const key = resolveOpenAiCheckKey(check, profileAuth, baseUrl);
  if (!key && !isLocalEndpoint(baseUrl)) {
    throw new LlmError(tr('还没有配置 API Key'), 0);
  }
  const doFetch: typeof fetch = (net?.fetch ? net.fetch.bind(net) : globalThis.fetch) as typeof fetch;
  const res = await doFetch(`${baseUrl}/models`, {
    headers: key ? { Authorization: `Bearer ${key}` } : {},
    signal: AbortSignal.timeout(20_000),
  });
  if (res.status === 401 || res.status === 403 || res.status === 429 || res.status >= 500) {
    await checkOpenAi(res);
  }
  // Custom gateways sometimes omit GET /models while supporting POST /chat/completions.
  if (!res.ok) {
    if (check?.apiKey) {
      await pingOpenAiModel(check.model?.trim() || profileAuth?.profile.model || cfg.model, baseUrl, key);
    }
    return [];
  }
  const json = await res.json().catch(() => ({}));
  const list = Array.isArray(json.data) ? json.data : Array.isArray(json.models) ? json.models : [];
  return list
    .map((m: { id?: string; name?: string; description?: string; thinking?: boolean }) => {
      const id = String(m.id ?? m.name ?? '').trim();
      if (!id) return null;
      const supportsThinking =
        typeof m.thinking === 'boolean'
          ? m.thinking
          : /(?:^|[/._-])(?:o[134](?:$|[._-])|gpt-[56]|qwen3|qwq|qvq|deepseek-r1|deepseek-reasoner|claude-(?:3[.-]7|4|5)|gemini-(?:2\.5|3|4)|thinking|reasoner)/i.test(
              id,
            );
      return {
        id,
        displayName: id,
        description: String(m.description ?? ''),
        efforts: supportsThinking ? ['low', 'medium', 'high'] : [],
      };
    })
    .filter((m: ModelOption | null): m is ModelOption => m !== null);
}

export async function pingModel(model: string, check?: LlmCheckOptions): Promise<number> {
  const profileAuth = check?.profileId ? resolveLlmProfileAuth(check.profileId) : null;
  const provider = check?.provider ?? profileAuth?.profile.provider ?? activeLlmProvider();
  if (provider === 'gemini') {
    const key =
      check?.apiKey !== undefined
        ? check.apiKey.trim()
        : profileAuth
          ? profileAuth.key
          : currentSettings().apiKey;
    return pingGeminiModel(model, key);
  }
  const cfg = llmSettings();
  const baseUrl = (check?.baseUrl?.trim() || profileAuth?.profile.baseUrl || cfg.baseUrl).replace(/\/+$/, '');
  const key = resolveOpenAiCheckKey(check, profileAuth, baseUrl);
  if (!key && !isLocalEndpoint(baseUrl)) {
    throw new LlmError(tr('还没有配置 API Key'), 0);
  }
  return pingOpenAiModel(model, baseUrl, key);
}

async function pingOpenAiModel(model: string, baseUrl: string, key: string): Promise<number> {
  const started = Date.now();
  const doFetch: typeof fetch = (net?.fetch ? net.fetch.bind(net) : globalThis.fetch) as typeof fetch;
  await checkOpenAi(
    await doFetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: authHeaders(key),
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: '只回复两个字：收到' }],
        max_tokens: 16,
      }),
      signal: AbortSignal.timeout(20_000),
    }),
  );
  return Date.now() - started;
}
