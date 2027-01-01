import { tr } from './i18n';
import { net } from 'electron';
import { readFile } from 'fs/promises';
import {
  DEFAULT_GEMINI_EXPLICIT_CACHE_MIN_CHARS,
  ensureGeminiExplicitCache,
  GEMINI_API_BASE,
  invalidateGeminiExplicitCache,
  isCacheCapabilityError,
} from './gemini-cache';
import {
  classifySseErrorStatus,
  createLinkedTimeoutSignal,
  createStreamChunkReader,
  DEFAULT_FETCH_HEADERS_TIMEOUT_MS,
  extractJsonErrorEnvelope,
  isJsonContentType,
  LlmError,
  parseModelJson,
  SSE_CHUNK_IDLE_TIMEOUT_MS,
} from './llm-json';
import { currentSettings, llmSettings } from './settings';
import { SseReader } from './sse';
import { GenerationStats, LlmProvider, LlmThinkingEffort, ModelOption, StudioTokenUsage } from './types';

// Plain REST calls. net.fetch goes through Chromium's network stack, so it follows the macOS system
// proxy (Node's fetch would ignore it).

const API = GEMINI_API_BASE;

export class GeminiError extends LlmError {}

function apiKey(): string {
  const key = currentSettings().apiKey;
  if (!key) throw new GeminiError(tr('还没有配置 Gemini API Key，请先到「设置」里填写'), 0);
  return key;
}

async function readResponseTextWithSignal(res: Response, signal: AbortSignal): Promise<string> {
  if (signal.aborted) {
    void res.body?.cancel().catch(() => {});
    throw makeAbortError(signal);
  }
  const textPromise = res.text();
  return await new Promise<string>((resolve, reject) => {
    const onAbort = () => {
      void res.body?.cancel().catch(() => {});
      textPromise.catch(() => {});
      reject(makeAbortError(signal));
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

async function check(res: Response, signal?: AbortSignal): Promise<Response> {
  if (res.ok) return res;
  let message = `${res.status} ${res.statusText}`;
  try {
    const raw = signal ? await readResponseTextWithSignal(res, signal) : await res.text();
    if (raw) {
      message = (JSON.parse(raw) as { error?: { message?: string } }).error?.message ?? message;
    }
  } catch (err) {
    if (signal?.aborted) throw err;
    // keep the status line
  }
  throw new GeminiError(message, res.status);
}

export const DEFAULT_UPLOAD_POLL_TIMEOUT_MS = 180_000;
export const DEFAULT_UPLOAD_TRANSFER_TIMEOUT_MS = 240_000;

export interface UploadFileOptions {
  signal?: AbortSignal;
  startTimeoutMs?: number;
  uploadTimeoutMs?: number;
  pollTimeoutMs?: number;
  pollIntervalMs?: number;
  apiKey?: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

function makeAbortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason;
  return Object.assign(new Error('Aborted'), { name: 'AbortError' });
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.reject(makeAbortError(signal));
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(makeAbortError(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

// Files API: upload once, then reference the file in every per-slide request. Files expire after 48h.
export async function uploadFile(
  filePath: string,
  mimeType: string,
  displayName: string,
  options?: UploadFileOptions,
): Promise<string> {
  const signal = options?.signal;
  if (signal?.aborted) throw makeAbortError(signal);
  const key = (options?.apiKey !== undefined ? options.apiKey : apiKey()).trim();
  if (!key) throw new GeminiError(tr('还没有配置 Gemini API Key，请先到「设置」里填写'), 0);
  const baseUrl = (options?.baseUrl ?? API).replace(/\/+$/, '');
  const doFetch: typeof fetch =
    options?.fetchImpl ?? ((net?.fetch ? net.fetch.bind(net) : globalThis.fetch) as typeof fetch);

  const data = await readFile(filePath);
  if (signal?.aborted) throw makeAbortError(signal);

  const startTimeoutMs = options?.startTimeoutMs ?? DEFAULT_FETCH_HEADERS_TIMEOUT_MS;
  const startTimeout = createLinkedTimeoutSignal(startTimeoutMs, signal, tr('初始化 Gemini 文件上传超时，请稍后重试'));
  let start: Response;
  try {
    start = await check(
      await doFetch(`${baseUrl}/upload/v1beta/files`, {
        method: 'POST',
        headers: {
          'x-goog-api-key': key,
          'X-Goog-Upload-Protocol': 'resumable',
          'X-Goog-Upload-Command': 'start',
          'X-Goog-Upload-Header-Content-Length': String(data.length),
          'X-Goog-Upload-Header-Content-Type': mimeType,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ file: { display_name: displayName } }),
        signal: startTimeout.signal,
      }),
      startTimeout.signal,
    );
  } catch (err) {
    if (signal?.aborted) throw makeAbortError(signal);
    if (startTimeout.timedOut()) {
      throw new GeminiError(tr('初始化 Gemini 文件上传超时，请稍后重试'), 0);
    }
    throw err;
  } finally {
    startTimeout.cleanup();
  }
  const uploadUrl = start.headers.get('x-goog-upload-url');
  if (!uploadUrl) throw new GeminiError(tr('上传失败：没有拿到上传地址'), 0);

  const uploadTimeoutMs = options?.uploadTimeoutMs ?? DEFAULT_UPLOAD_TRANSFER_TIMEOUT_MS;
  const uploadTimeout = createLinkedTimeoutSignal(uploadTimeoutMs, signal, tr('上传文件到 Gemini 超时，请稍后重试'));
  let file: { name?: string; state?: string; uri: string };
  try {
    const uploaded = await check(
      await doFetch(uploadUrl, {
        method: 'POST',
        headers: { 'X-Goog-Upload-Offset': '0', 'X-Goog-Upload-Command': 'upload, finalize' },
        body:
          data.buffer instanceof ArrayBuffer
            ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
            : new Uint8Array(data),
        signal: uploadTimeout.signal,
      }),
      uploadTimeout.signal,
    );
    file = JSON.parse(await readResponseTextWithSignal(uploaded, uploadTimeout.signal)).file;
  } catch (err) {
    if (signal?.aborted) throw makeAbortError(signal);
    if (uploadTimeout.timedOut()) {
      throw new GeminiError(tr('上传文件到 Gemini 超时，请稍后重试'), 0);
    }
    throw err;
  } finally {
    uploadTimeout.cleanup();
  }
  const pollTimeoutMs = options?.pollTimeoutMs ?? DEFAULT_UPLOAD_POLL_TIMEOUT_MS;
  const pollIntervalMs = options?.pollIntervalMs ?? 1000;
  const pollDeadline = Date.now() + pollTimeoutMs;

  while (file.state === 'PROCESSING') {
    if (signal?.aborted) throw makeAbortError(signal);
    const remainingBeforeSleep = pollDeadline - Date.now();
    if (remainingBeforeSleep <= 0) {
      throw new GeminiError(tr('Gemini 处理上传文件超时，请稍后重试'), 0);
    }
    await sleepAbortable(Math.min(pollIntervalMs, remainingBeforeSleep), signal);
    const remainingForPoll = pollDeadline - Date.now();
    if (remainingForPoll <= 0) {
      throw new GeminiError(tr('Gemini 处理上传文件超时，请稍后重试'), 0);
    }
    const pollTimeoutSignal = AbortSignal.timeout(remainingForPoll);
    const pollSignal = signal ? AbortSignal.any([signal, pollTimeoutSignal]) : pollTimeoutSignal;
    try {
      file = await (
        await check(
          await doFetch(`${baseUrl}/v1beta/${file.name}`, {
            headers: { 'x-goog-api-key': key },
            signal: pollSignal,
          }),
        )
      ).json();
    } catch (err) {
      if (signal?.aborted) throw makeAbortError(signal);
      if (pollTimeoutSignal.aborted || (err instanceof Error && err.name === 'TimeoutError')) {
        throw new GeminiError(tr('Gemini 处理上传文件超时，请稍后重试'), 0);
      }
      throw err;
    }
  }
  if (file.state === 'FAILED') throw new GeminiError(tr('Gemini 处理上传的文件失败'), 0);
  return file.uri;
}

export type Part = { text: string } | { fileData: { mimeType: string; fileUri: string } } | { inlineData: { mimeType: string; data: string } };

// Fatal HTTP 400 errors (invalid key, over-context, safety/policy, missing model, quota) that must fail fast
// instead of retrying cache/effort/tool-JSON fallbacks or poisoning model capability caches.
export const GEMINI_FATAL_400_RE =
  /API_KEY_INVALID|api key not valid|invalid_api_key|context_length_exceeded|maximum context length|token count(?:\s*\(\d+\))?\s*exceeds|exceeds the maximum number of tokens|too many tokens|content_policy|safety|model_not_found|does not exist|insufficient_quota|permission_denied/i;
const FATAL_400_RE = GEMINI_FATAL_400_RE;

// `fast` turns thinking off for the live coach, where a second matters more than depth.
// Models disagree on how (or whether) it can be turned off, so whatever a model rejects is remembered.
const THINKING_OFF = [{ thinkingBudget: 0 }, { thinkingLevel: 'minimal' }, { thinkingLevel: 'low' }];
const thinkingFor = new Map<string, number>(); // model → index into THINKING_OFF, or THINKING_OFF.length for "send nothing"
// Models where explicit `cachedContent` + `responseSchema` returns HTTP 400 (e.g. Gemini 4 preview models
// that prefer implicit caching): remember per model so batch slides don't each waste a doomed 400 round-trip.
const schemaCacheUnsupported = new Set<string>();
const toolJsonUnsupported = new Set<string>();
const batchThoughtsUnsupported = new Set<string>();
const batchEffortUnsupported = new Set<string>();

export function resetGeminiJsonCacheCapsForTest(): void {
  schemaCacheUnsupported.clear();
  toolJsonUnsupported.clear();
  batchThoughtsUnsupported.clear();
  batchEffortUnsupported.clear();
}

export function buildGeminiThinkingConfig(
  model: string,
  effort: LlmThinkingEffort,
  includeThoughts: boolean,
  includeEffort: boolean,
): Record<string, unknown> | undefined {
  if (!includeThoughts && (!includeEffort || !effort)) return undefined;
  const cfg: Record<string, unknown> = {};
  if (includeThoughts) cfg.includeThoughts = true;
  if (includeEffort && effort) {
    if (/^gemini-2\.5/i.test(model.trim())) {
      cfg.thinkingBudget = effort === 'low' ? 1024 : effort === 'medium' ? 8192 : 24576;
    } else {
      cfg.thinkingLevel = effort;
    }
  }
  return Object.keys(cfg).length > 0 ? cfg : undefined;
}

export function geminiEffortsForModel(id: string, supportsThinking: boolean): string[] {
  if (!supportsThinking) return [];
  // Per Google's Gemini API docs, Gemini 3.0 Pro (`gemini-3-pro*` / `gemini-3.0-pro*`, not 3.1/Flash)
  // only accepts `low` and `high` for `thinkingLevel`.
  if (/^gemini-3(?:\.0)?-pro\b/i.test(id.trim())) {
    return ['low', 'high'];
  }
  return ['low', 'medium', 'high'];
}

const TOOL_JSON_SUBMIT_NAME = 'submit_result';
const TOOL_JSON_INSTRUCTION =
  '\n\n## 输出格式要求\n请务必直接调用 `submit_result` 工具提交完整结构化结果，确保全部必填字段齐全，不要输出多余解释文本。';

export function sanitizeGeminiToolSchema(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return {};
  const src = schema as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(src)) {
    if (k === 'propertyOrdering') continue;
    if (k === 'properties' && v && typeof v === 'object' && !Array.isArray(v)) {
      const props: Record<string, unknown> = {};
      for (const [pk, pv] of Object.entries(v as Record<string, unknown>)) {
        props[pk] = sanitizeGeminiToolSchema(pv);
      }
      out.properties = props;
    } else if (k === 'items' && v && typeof v === 'object' && !Array.isArray(v)) {
      out.items = sanitizeGeminiToolSchema(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function buildGeminiToolJsonRequestBody(
  systemPrompt: string,
  parts: Part[],
  responseSchema: object,
  opts?: {
    cachedContentName?: string | null;
    cachedPartsCount?: number;
    includeThoughts?: boolean;
    thinkingConfig?: Record<string, unknown>;
    temperature?: number;
  },
): { body: string; tools: Record<string, unknown>[]; systemWithToolHint: string } {
  const tools: Record<string, unknown>[] = [
    {
      functionDeclarations: [
        {
          name: TOOL_JSON_SUBMIT_NAME,
          description: '提交符合全部必填字段的最终结构化结果。请务必直接调用此工具返回完整结果，不要用纯文本回复。',
          parameters: sanitizeGeminiToolSchema(responseSchema),
        },
      ],
    },
  ];
  const systemWithToolHint = `${systemPrompt.trim()}${TOOL_JSON_INSTRUCTION}`;
  const includeThoughts = opts?.includeThoughts !== false;
  const thinkingConfig =
    opts && 'thinkingConfig' in opts
      ? opts.thinkingConfig
      : includeThoughts
        ? { includeThoughts: true }
        : undefined;
  const generationConfig: Record<string, unknown> = {
    temperature: typeof opts?.temperature === 'number' ? opts.temperature : 0.4,
    ...(thinkingConfig ? { thinkingConfig } : {}),
  };

  if (opts?.cachedContentName) {
    const cachedSliceStart = opts.cachedPartsCount ?? 1;
    return {
      tools,
      systemWithToolHint,
      body: JSON.stringify({
        cachedContent: opts.cachedContentName,
        contents: [{ role: 'user', parts: parts.slice(cachedSliceStart) }],
        generationConfig,
      }),
    };
  }

  const canFoldStaticPrefixIntoSystem =
    parts.length >= 2 && 'text' in parts[0] && Boolean(parts[0].text.trim());
  const effectiveSystemText = canFoldStaticPrefixIntoSystem
    ? `${systemWithToolHint}\n\n${(parts[0] as { text: string }).text.trim()}`
    : systemWithToolHint;
  const effectiveParts = canFoldStaticPrefixIntoSystem ? parts.slice(1) : parts;

  return {
    tools,
    systemWithToolHint,
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: effectiveSystemText }] },
      contents: [{ role: 'user', parts: effectiveParts }],
      tools,
      generationConfig,
    }),
  };
}

export interface GenerateOptions {
  provider?: LlmProvider;
  fast?: boolean;
  /** Enable SSE streaming without disabling reasoning (useful for long whole-deck JSON progress & truncation salvage). */
  stream?: boolean;
  temperature?: number;
  thinkingEffort?: LlmThinkingEffort;
  cacheKey?: string;
  minChars?: number; // override Gemini Explicit Context Cache min char threshold (e.g. batch slide fan-out)
  apiKey?: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  fetchTimeoutMs?: number;
  streamIdleTimeoutMs?: number;
  onText?: (text: string) => void; // streaming requests (`fast` or `stream`): everything written so far, as it arrives
  onStats?: (stats: GenerationStats) => void; // streaming requests
  onUsage?: (usage: StudioTokenUsage) => void; // non-streaming & streaming token + cache telemetry
}

export function buildGeminiJsonRequestBody(
  systemPrompt: string,
  parts: Part[],
  responseSchema: object,
  thinkingConfig: object | undefined,
  cachedContentName?: string | null,
  cachedPartsCount = 1,
  temperature?: number,
): string {
  const generationConfig: Record<string, unknown> = {
    responseMimeType: 'application/json',
    responseSchema,
    ...(typeof temperature === 'number' ? { temperature } : {}),
    ...(thinkingConfig && { thinkingConfig }),
  };
  if (cachedContentName) {
    return JSON.stringify({
      cachedContent: cachedContentName,
      contents: [{ role: 'user', parts: parts.slice(cachedPartsCount) }],
      generationConfig,
    });
  }
  // When running inline (implicit caching), fold a leading staticPrefix text part into `systemInstruction`
  // so Gemini's implicit prefix cache sees a single large, 100% byte-identical `systemInstruction` block
  // cleanly separated from the per-slide `contents` turn (matching Gemini 3/4's 4,096-token floor).
  const canFoldStaticPrefixIntoSystem =
    parts.length >= 2 && 'text' in parts[0] && Boolean(parts[0].text.trim());
  const effectiveSystemText = canFoldStaticPrefixIntoSystem
    ? `${systemPrompt.trim()}\n\n${(parts[0] as { text: string }).text.trim()}`
    : systemPrompt;
  const effectiveParts = canFoldStaticPrefixIntoSystem ? parts.slice(1) : parts;
  return JSON.stringify({
    systemInstruction: { parts: [{ text: effectiveSystemText }] },
    contents: [{ role: 'user', parts: effectiveParts }],
    generationConfig,
  });
}

export { isCacheCapabilityError };

export function isThinkingConfigError(message: string): boolean {
  return /thinking[_ ]?(config|budget|level)|include[_ ]?thoughts/i.test(message || '');
}

export async function generateJson<T>(model: string, systemPrompt: string, parts: Part[], responseSchema: object, options: GenerateOptions = {}): Promise<T> {
  const key = options.apiKey !== undefined ? options.apiKey.trim() : apiKey();
  if (!key) throw new GeminiError(tr('还没有配置 Gemini API Key，请先到「设置」里填写'), 0);
  const baseUrl = (options.baseUrl ?? API).replace(/\/+$/, '');
  const doFetch: typeof fetch =
    options.fetchImpl ?? ((net?.fetch ? net.fetch.bind(net) : globalThis.fetch) as typeof fetch);
  const modelCapKey = `${baseUrl}|${model}`;
  const hasLeadingStaticPrefix =
    parts.length >= 2 && 'text' in parts[0] && Boolean(parts[0].text.trim());
  // If `parts[1]` is a shared PDF `fileData` reference (with a dynamic tail after it), pin BOTH
  // `parts[0]` (text prefix) AND `parts[1]` (shared PDF) inside the Gemini Explicit Cache!
  const hasSharedPdfPart =
    hasLeadingStaticPrefix &&
    parts.length >= 3 &&
    'fileData' in parts[1] &&
    Boolean(parts[1].fileData?.fileUri);
  const sharedStaticParts = hasSharedPdfPart ? [parts[1] as unknown as Record<string, unknown>] : undefined;
  const cachedPartsCount = hasSharedPdfPart ? 2 : 1;
  const cfg = llmSettings();
  const isExplicitNonActiveProfile =
    (options.baseUrl !== undefined && baseUrl.toLowerCase() !== API.toLowerCase()) ||
    (options.apiKey !== undefined && options.apiKey !== currentSettings().apiKey) ||
    cfg.provider !== 'gemini';
  const desiredEffort: LlmThinkingEffort = options.fast
    ? ''
    : options.thinkingEffort !== undefined
      ? options.thinkingEffort
      : isExplicitNonActiveProfile
        ? ''
        : (cfg.thinkingEffort ?? '');
  const effortCapKey = desiredEffort ? `${modelCapKey}|${desiredEffort}` : '';

  // ── Primary Path for Batch JSON: Tool-Call JSON (`submit_result`) + SSE ─────
  // On Gemini 4 models, grammar-constrained `responseSchema` decoding bypasses implicit prefix
  // caching (0% hits across N batch slides), whereas the standard `tools` (`functionDeclarations`)
  // + `streamGenerateContent?alt=sse` path hits 75%–96% implicit cache!
  let toolJsonRejected400 = false;
  const wantsTextStream = Boolean(options.fast || options.stream || options.onText);
  if (!wantsTextStream && hasLeadingStaticPrefix && !toolJsonUnsupported.has(modelCapKey)) {
    const { tools, systemWithToolHint } = buildGeminiToolJsonRequestBody(systemPrompt, parts, responseSchema);
    let cachedContentName = !schemaCacheUnsupported.has(modelCapKey)
      ? await ensureGeminiExplicitCache({
          apiKey: key,
          model,
          systemPrompt: systemWithToolHint,
          staticPrefix: (parts[0] as { text: string }).text,
          ...(sharedStaticParts ? { staticParts: sharedStaticParts } : {}),
          tools,
          cacheKey: options.cacheKey,
          minChars: options.minChars ?? DEFAULT_GEMINI_EXPLICIT_CACHE_MIN_CHARS,
          baseUrl,
          signal: options.signal,
          fetchImpl: doFetch,
        })
      : null;

    let includeThoughts = !batchThoughtsUnsupported.has(modelCapKey);
    let includeEffort = Boolean(desiredEffort) && !batchEffortUnsupported.has(effortCapKey);
    let cacheRejectedMessage: string | null = null;
    let thoughtsRejectedMessage: string | null = null;
    let effortRejectedMessage: string | null = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const thinkingConfig = buildGeminiThinkingConfig(model, desiredEffort, includeThoughts, includeEffort);
        const { body } = buildGeminiToolJsonRequestBody(systemPrompt, parts, responseSchema, {
          cachedContentName,
          cachedPartsCount,
          includeThoughts,
          thinkingConfig,
          temperature: options.temperature,
        });
        const out = await streamOnceToolOrJson<T>(model, body, responseSchema, options, key, baseUrl, doFetch);
        if (out !== null) {
          if (cacheRejectedMessage && isCacheCapabilityError(cacheRejectedMessage)) {
            schemaCacheUnsupported.add(modelCapKey);
          }
          if (effortRejectedMessage && effortCapKey) {
            batchEffortUnsupported.add(effortCapKey);
          }
          if (thoughtsRejectedMessage) {
            batchThoughtsUnsupported.add(modelCapKey);
          }
          return out;
        }
        // Model neither called submit_result nor emitted valid schema-matching JSON -> fall through to responseSchema fallback.
        console.warn(`[gemini] tool-JSON returned no valid structured payload for ${model}, falling back to responseSchema`);
        break;
      } catch (err) {
        if (err instanceof GeminiError && err.status === 400 && FATAL_400_RE.test(err.message)) {
          throw err;
        }
        if (
          includeEffort &&
          err instanceof GeminiError &&
          err.status === 400 &&
          isThinkingConfigError(err.message)
        ) {
          effortRejectedMessage = err.message;
          includeEffort = false;
          continue;
        }
        if (
          includeThoughts &&
          err instanceof GeminiError &&
          err.status === 400 &&
          isThinkingConfigError(err.message)
        ) {
          thoughtsRejectedMessage = err.message;
          includeThoughts = false;
          continue;
        }
        if (
          cachedContentName &&
          err instanceof GeminiError &&
          (err.status === 400 || err.status === 403 || err.status === 404)
        ) {
          console.warn(`[gemini] cachedContent rejected in tool-JSON mode for ${model} (${err.status}), falling back inline: ${err.message.slice(0, 180)}`);
          const cacheCapErr = err.status === 400 && isCacheCapabilityError(err.message);
          invalidateGeminiExplicitCache(cachedContentName, {
            deleteRemote: cacheCapErr,
            apiKey: key,
            baseUrl,
            fetchImpl: doFetch,
          });
          if (cacheCapErr) cacheRejectedMessage = err.message;
          cachedContentName = null;
          continue;
        }
        if (err instanceof GeminiError && err.status === 400) {
          console.warn(`[gemini] tool-JSON rejected for ${model} (400), falling back to responseSchema: ${err.message.slice(0, 180)}`);
          toolJsonRejected400 = true;
          break;
        }
        throw err;
      }
    }
  }

  // ── Fallback / Fast Path: Structured `responseSchema` JSON ───────────────────
  const canExplicitCache =
    !options.fast &&
    !schemaCacheUnsupported.has(modelCapKey) &&
    hasLeadingStaticPrefix;
  let cachedContentName = canExplicitCache
    ? await ensureGeminiExplicitCache({
        apiKey: key,
        model,
        systemPrompt,
        staticPrefix: (parts[0] as { text: string }).text,
        ...(sharedStaticParts ? { staticParts: sharedStaticParts } : {}),
        cacheKey: options.cacheKey,
        minChars: options.minChars ?? DEFAULT_GEMINI_EXPLICIT_CACHE_MIN_CHARS,
        baseUrl,
        signal: options.signal,
        fetchImpl: doFetch,
      })
    : null;

  let fallbackCacheRejectedMessage: string | null = null;
  let includeFallbackEffort = !options.fast && Boolean(desiredEffort) && !batchEffortUnsupported.has(effortCapKey);
  let fallbackEffortRejected = false;
  for (let attempt = options.fast ? (thinkingFor.get(model) ?? 0) : THINKING_OFF.length; ; attempt++) {
    const thinkingConfig =
      attempt < THINKING_OFF.length
        ? THINKING_OFF[attempt]
        : includeFallbackEffort
          ? buildGeminiThinkingConfig(model, desiredEffort, false, true)
          : undefined;
    try {
      const body = buildGeminiJsonRequestBody(
        systemPrompt,
        parts,
        responseSchema,
        thinkingConfig,
        cachedContentName,
        cachedPartsCount,
        options.temperature,
      );
      const result = await streamOnce<T>(model, body, thinkingConfig, options, key, baseUrl, doFetch);
      if (options.fast) thinkingFor.set(model, attempt);
      if (toolJsonRejected400) toolJsonUnsupported.add(modelCapKey);
      if (fallbackEffortRejected && effortCapKey) {
        batchEffortUnsupported.add(effortCapKey);
      }
      if (fallbackCacheRejectedMessage && isCacheCapabilityError(fallbackCacheRejectedMessage)) {
        schemaCacheUnsupported.add(modelCapKey);
      }
      return result;
    } catch (err) {
      if ((err as { emittedAnyDelta?: boolean } | null)?.emittedAnyDelta) {
        throw err;
      }
      if (err instanceof GeminiError && err.status === 400 && FATAL_400_RE.test(err.message)) {
        throw err;
      }
      if (
        thinkingConfig &&
        attempt < THINKING_OFF.length &&
        err instanceof GeminiError &&
        err.status === 400 &&
        isThinkingConfigError(err.message)
      ) {
        continue;
      }
      if (
        includeFallbackEffort &&
        attempt >= THINKING_OFF.length &&
        err instanceof GeminiError &&
        err.status === 400 &&
        isThinkingConfigError(err.message)
      ) {
        includeFallbackEffort = false;
        fallbackEffortRejected = true;
        continue;
      }
      if (
        cachedContentName &&
        err instanceof GeminiError &&
        (err.status === 400 || err.status === 403 || err.status === 404)
      ) {
        console.warn(`[gemini] cachedContent rejected for ${model} (${err.status}), falling back inline: ${err.message.slice(0, 180)}`);
        const cacheCapErr = err.status === 400 && isCacheCapabilityError(err.message);
        invalidateGeminiExplicitCache(cachedContentName, {
          deleteRemote: cacheCapErr,
          apiKey: key,
          baseUrl,
          fetchImpl: doFetch,
        });
        if (cacheCapErr) {
          fallbackCacheRejectedMessage = err.message;
        }
        cachedContentName = null;
        attempt -= 1;
        continue;
      }
      const rejected = err instanceof GeminiError && err.status === 400 && thinkingConfig && attempt < THINKING_OFF.length;
      if (!rejected) throw err;
    }
  }
}

function normalizeGeminiModelSegment(model: string): string {
  return encodeURIComponent(model.trim().replace(/^models\//, ''));
}

function send(
  model: string,
  method: string,
  body: string,
  signal?: AbortSignal,
  key = apiKey(),
  baseUrl = API,
  doFetch: typeof fetch = (url, init) => net.fetch(url as string, init),
) {
  return doFetch(`${baseUrl}/v1beta/models/${normalizeGeminiModelSegment(model)}:${method}`, {
    method: 'POST',
    headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json' },
    body,
    signal,
  });
}

function throwNonSseGeminiError(sample: string): never {
  try {
    const parsedJson = JSON.parse(sample) as unknown;
    const errEnv = extractJsonErrorEnvelope(parsedJson);
    if (errEnv) {
      throw new GeminiError(errEnv.message, errEnv.status);
    }
  } catch (err) {
    if (err instanceof GeminiError) throw err;
  }
  throw new GeminiError(tr('Gemini 流式接口返回了非 SSE 响应：{0}', sample.slice(0, 180)), 502);
}

async function fetchGeminiStreamOrJson(
  model: string,
  method: string,
  body: string,
  options: GenerateOptions,
  key: string,
  baseUrl: string,
  doFetch: typeof fetch,
): Promise<{ res: Response; jsonBody: string | null }> {
  const timeout = createLinkedTimeoutSignal(
    options.fetchTimeoutMs ?? DEFAULT_FETCH_HEADERS_TIMEOUT_MS,
    options.signal,
  );
  try {
    const res = await check(
      await send(model, method, body, timeout.signal, key, baseUrl, doFetch),
      timeout.signal,
    );
    if (isJsonContentType(res.headers?.get('content-type'))) {
      const jsonBody = await readResponseTextWithSignal(res, timeout.signal);
      return { res, jsonBody };
    }
    return { res, jsonBody: null };
  } catch (err) {
    if (timeout.timedOut()) throw timeout.timeoutError();
    throw err;
  } finally {
    timeout.cleanup();
  }
}

// One reply, or one event of a streamed reply.
function replyText(json: GeminiReply) {
  return (json.candidates?.[0]?.content?.parts ?? [])
    .filter((p) => !p.thought)
    .map((p) => p.text ?? '')
    .join('');
}

function parsed<T>(text: string, last: GeminiReply): T {
  if (!text) {
    const reason = last.candidates?.[0]?.finishReason ?? last.promptFeedback?.blockReason ?? tr('未知原因');
    throw new GeminiError(tr('Gemini 没有返回内容（{0}）', reason), 0);
  }
  try {
    return parseModelJson<T>(text);
  } catch {
    throw Object.assign(new GeminiError(tr('Gemini 返回了无效的 JSON：{0}', text.slice(0, 140)), 502), {
      partialText: text,
    });
  }
}

function emitGeminiUsage(usage: GeminiReply['usageMetadata'], onUsage?: (usage: StudioTokenUsage) => void): void {
  if (!usage || !onUsage) return;
  const inp = Number(usage.promptTokenCount ?? 0) || 0;
  const candidates = Number(usage.candidatesTokenCount ?? 0) || 0;
  const thoughts = Number(usage.thoughtsTokenCount ?? 0) || 0;
  const out = candidates + thoughts;
  const cached = Number(usage.cachedContentTokenCount ?? 0) || 0;
  const total = Number(usage.totalTokenCount ?? 0) || inp + out;
  if (inp <= 0 && out <= 0 && total <= 0) return;
  // Google's Gemini REST API omits `cachedContentTokenCount` whenever it is 0, so a present
  // `promptTokenCount` with omitted `cachedContentTokenCount` accurately means 0 cached tokens.
  onUsage({
    inputTokens: inp,
    outputTokens: out,
    totalTokens: total,
    ...(usage.cachedContentTokenCount != null || usage.promptTokenCount != null ? { cachedInputTokens: cached } : {}),
  });
}

export function matchesGeminiSchema(val: unknown, schema: unknown): boolean {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return true;
  const s = schema as Record<string, unknown>;
  if (val === null) return Boolean(s.nullable);
  if (val === undefined) return false;

  if (Array.isArray(s.enum) && s.enum.length > 0 && !s.enum.includes(val)) {
    return false;
  }

  const rawType = typeof s.type === 'string' ? s.type.toUpperCase() : '';
  const effectiveType =
    rawType || (s.properties || s.required ? 'OBJECT' : s.items ? 'ARRAY' : '');

  switch (effectiveType) {
    case 'STRING':
      return typeof val === 'string';
    case 'NUMBER':
      return typeof val === 'number' && Number.isFinite(val);
    case 'INTEGER':
      return typeof val === 'number' && Number.isInteger(val);
    case 'BOOLEAN':
      return typeof val === 'boolean';
    case 'ARRAY': {
      if (!Array.isArray(val)) return false;
      if (s.items && typeof s.items === 'object') {
        return val.every((el) => matchesGeminiSchema(el, s.items));
      }
      return true;
    }
    case 'OBJECT': {
      if (typeof val !== 'object' || Array.isArray(val)) return false;
      const rec = val as Record<string, unknown>;
      const props =
        s.properties && typeof s.properties === 'object' && !Array.isArray(s.properties)
          ? (s.properties as Record<string, unknown>)
          : null;
      const req = Array.isArray(s.required) ? s.required : [];
      for (const k of req) {
        if (typeof k !== 'string') continue;
        if (!(k in rec) || rec[k] === undefined) return false;
        if (rec[k] === null) {
          const propSchema = props?.[k] as Record<string, unknown> | undefined;
          if (!propSchema?.nullable) return false;
        }
      }
      if (props) {
        for (const [pk, propSchema] of Object.entries(props)) {
          if (pk in rec && rec[pk] !== undefined) {
            if (!matchesGeminiSchema(rec[pk], propSchema)) return false;
          }
        }
      }
      return true;
    }
    default:
      return true;
  }
}

// Streams a tool-JSON SSE response (same path as llm-agent.ts), returning the structured object from
// `submit_result` functionCall args or a JSON-formatted text fallback, or `null` if unstructured.
async function streamOnceToolOrJson<T>(
  model: string,
  body: string,
  responseSchema: object,
  options: GenerateOptions,
  key = apiKey(),
  baseUrl = API,
  doFetch: typeof fetch = (url, init) => net.fetch(url as string, init),
): Promise<T | null> {
  const { res, jsonBody } = await fetchGeminiStreamOrJson(
    model,
    'streamGenerateContent?alt=sse',
    body,
    options,
    key,
    baseUrl,
    doFetch,
  );
  let text = '';
  let toolArgs: Record<string, unknown> | null = null;
  let last: GeminiReply = {};
  const ingestReply = (reply: GeminiReply) => {
    if (reply.error) {
      throw new GeminiError(
        reply.error.message ?? tr('Gemini 中途出错'),
        classifySseErrorStatus(reply.error.code, reply.error.status, reply.error.message),
      );
    }
    last = { ...reply, usageMetadata: reply.usageMetadata ?? last.usageMetadata };
    for (const p of reply.candidates?.[0]?.content?.parts ?? []) {
      if (p.functionCall?.args && typeof p.functionCall.args === 'object' && !Array.isArray(p.functionCall.args)) {
        if (p.functionCall.name === TOOL_JSON_SUBMIT_NAME || !toolArgs) {
          toolArgs = p.functionCall.args;
        }
        continue;
      }
      if (!p.thought && typeof p.text === 'string' && p.text) {
        text += p.text;
      }
    }
  };
  const read = (events: string[]) => {
    for (const event of events) {
      if (!event || event === '[DONE]') continue;
      let reply: GeminiReply;
      try {
        reply = JSON.parse(event) as GeminiReply;
      } catch {
        continue;
      }
      ingestReply(reply);
    }
  };

  if (jsonBody !== null) {
    const rawJson = jsonBody;
    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(rawJson);
    } catch {
      throw new GeminiError(tr('Gemini 返回了无效 JSON 响应：{0}', rawJson.slice(0, 180)), 502);
    }
    const items = Array.isArray(parsedBody) ? parsedBody : [parsedBody];
    for (const item of items) {
      if (item && typeof item === 'object') ingestReply(item as GeminiReply);
    }
  } else {
    if (!res.body) throw new GeminiError(tr('Gemini 没有返回内容（空响应）'), 0);
    const reader = res.body.getReader();
    const sse = new SseReader();
    const idleMs = options.streamIdleTimeoutMs ?? SSE_CHUNK_IDLE_TIMEOUT_MS;
    const chunkReader = createStreamChunkReader(reader, idleMs, options.signal);
    try {
      for (let chunk = await chunkReader.read(); !chunk.done; chunk = await chunkReader.read()) {
        read(sse.push(chunk.value));
      }
      read(sse.end());
    } finally {
      chunkReader.close();
      void reader.cancel().catch(() => {});
    }
    if (!sse.sawDataLine && sse.nonDataSample) {
      throwNonSseGeminiError(sse.nonDataSample);
    }
  }

  emitGeminiUsage(last.usageMetadata, options.onUsage);
  if (toolArgs && matchesGeminiSchema(toolArgs, responseSchema)) return toolArgs as T;
  if (text.trim()) {
    try {
      const parsedObj = parseModelJson<T>(text);
      if (matchesGeminiSchema(parsedObj, responseSchema)) return parsedObj;
    } catch {
      // fall through to null -> responseSchema fallback
    }
  }
  return null;
}

// Delivered as it is written (used for fast live-coach streaming and responseSchema fallback).
async function streamOnce<T>(
  model: string,
  body: string,
  thinkingConfig: object | undefined,
  options: GenerateOptions,
  key = apiKey(),
  baseUrl = API,
  doFetch: typeof fetch = (url, init) => net.fetch(url as string, init),
): Promise<T> {
  const sent = Date.now();
  const { res, jsonBody } = await fetchGeminiStreamOrJson(
    model,
    'streamGenerateContent?alt=sse',
    body,
    options,
    key,
    baseUrl,
    doFetch,
  );
  let text = '';
  let firstMs: number | null = null;
  let emittedAnyDelta = false;
  let last: GeminiReply = {};
  const ingestReply = (reply: GeminiReply) => {
    if (reply.error) {
      throw new GeminiError(
        reply.error.message ?? tr('Gemini 中途出错'),
        classifySseErrorStatus(reply.error.code, reply.error.status, reply.error.message),
      );
    }
    last = { ...reply, usageMetadata: reply.usageMetadata ?? last.usageMetadata };
    const more = replyText(reply);
    if (!more) return;
    text += more;
    emittedAnyDelta = true;
    firstMs ??= Date.now() - sent;
    options.onText?.(text);
  };
  const read = (events: string[]) => {
    for (const event of events) {
      if (!event || event === '[DONE]') continue;
      let reply: GeminiReply;
      try {
        reply = JSON.parse(event) as GeminiReply;
      } catch {
        continue;
      }
      ingestReply(reply);
    }
  };

  if (jsonBody !== null) {
    const rawJson = jsonBody;
    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(rawJson);
    } catch {
      throw new GeminiError(tr('Gemini 返回了无效 JSON 响应：{0}', rawJson.slice(0, 180)), 502);
    }
    const items = Array.isArray(parsedBody) ? parsedBody : [parsedBody];
    for (const item of items) {
      if (item && typeof item === 'object') ingestReply(item as GeminiReply);
    }
  } else {
    if (!res.body) throw new GeminiError(tr('Gemini 没有返回内容（空响应）'), 0);
    const reader = res.body.getReader();
    const sse = new SseReader();
    const idleMs = options.streamIdleTimeoutMs ?? SSE_CHUNK_IDLE_TIMEOUT_MS;
    const chunkReader = createStreamChunkReader(reader, idleMs, options.signal);
    try {
      for (let chunk = await chunkReader.read(); !chunk.done; chunk = await chunkReader.read()) {
        read(sse.push(chunk.value));
      }
      read(sse.end());
    } catch (err) {
      if (emittedAnyDelta && err && typeof err === 'object') {
        (err as { emittedAnyDelta?: boolean }).emittedAnyDelta = true;
      }
      throw err;
    } finally {
      chunkReader.close();
      void reader.cancel().catch(() => {});
    }
    if (!sse.sawDataLine && sse.nonDataSample) {
      throwNonSseGeminiError(sse.nonDataSample);
    }
  }

  const usage = last.usageMetadata;
  emitGeminiUsage(usage, options.onUsage);
  options.onStats?.({
    firstMs,
    promptTokens: usage?.promptTokenCount ?? null,
    cachedInputTokens: usage ? (usage.cachedContentTokenCount ?? 0) : null,
    thoughtTokens: usage ? (usage.thoughtsTokenCount ?? 0) : null,
    outputTokens: usage?.candidatesTokenCount ?? null,
    thinking: thinkingConfig ? Object.entries(thinkingConfig).flat().join(' ') : tr('模型默认'),
  });
  return parsed<T>(text, last);
}

interface GeminiReplyPart {
  text?: string;
  thought?: boolean;
  functionCall?: {
    id?: string;
    name?: string;
    args?: Record<string, unknown>;
  };
}

interface GeminiReply {
  candidates?: { content?: { parts?: GeminiReplyPart[] }; finishReason?: string }[];
  promptFeedback?: { blockReason?: string };
  usageMetadata?: {
    promptTokenCount?: number;
    cachedContentTokenCount?: number;
    thoughtsTokenCount?: number;
    candidatesTokenCount?: number;
    totalTokenCount?: number;
  };
  error?: { code?: number | string; status?: string; message?: string };
}

// Models this key can call generateContent on. Doubles as the key check in the settings page.
export async function listModels(key = apiKey()): Promise<ModelOption[]> {
  const effectiveKey = key.trim();
  if (!effectiveKey) throw new GeminiError(tr('还没有配置 Gemini API Key，请先到「设置」里填写'), 0);
  const models: ModelOption[] = [];
  let pageToken = '';
  let pages = 0;
  const MAX_MODEL_PAGES = 20;
  do {
    pages += 1;
    const query = new URLSearchParams({ pageSize: '1000', ...(pageToken && { pageToken }) });
    const json = await (
      await check(
        await net.fetch(`${API}/v1beta/models?${query}`, {
          headers: { 'x-goog-api-key': effectiveKey },
          signal: AbortSignal.timeout(25_000),
        }),
      )
    ).json();
    for (const m of json.models ?? []) {
      const id = String(m.name).replace(/^models\//, '');
      if (!id.startsWith('gemini') || !m.supportedGenerationMethods?.includes('generateContent')) continue;
      // Speech, transcription, image-output and live models also list generateContent but can't write slides/cards.
      if (/tts|image|audio|live|embedding|robotics|computer-use|transcribe/.test(id)) continue;
      const supportsThinking =
        typeof m.thinking === 'boolean'
          ? m.thinking
          : /(?:gemini-2\.5|gemini-3|gemini-4|thinking)/i.test(id);
      models.push({
        id,
        displayName: m.displayName ?? id,
        description: m.description ?? '',
        efforts: geminiEffortsForModel(id, supportsThinking),
      });
    }
    pageToken = json.nextPageToken ?? '';
  } while (pageToken && pages < MAX_MODEL_PAGES);
  return models;
}

// One tiny request, to tell the user whether this model answers and how fast.
export async function pingModel(model: string, key = apiKey()): Promise<number> {
  const effectiveKey = key.trim();
  if (!effectiveKey) throw new GeminiError(tr('还没有配置 Gemini API Key，请先到「设置」里填写'), 0);
  const started = Date.now();
  await check(
    await net.fetch(`${API}/v1beta/models/${normalizeGeminiModelSegment(model)}:generateContent`, {
      method: 'POST',
      headers: { 'x-goog-api-key': effectiveKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: '只回复两个字：收到' }] }] }),
      signal: AbortSignal.timeout(25_000),
    }),
  );
  return Date.now() - started;
}
