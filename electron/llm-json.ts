import { tr } from './i18n';
// Pure helpers for talking structured JSON with OpenAI-compatible chat models (no Electron imports).

export class LlmError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export interface SchemaNode {
  type?: string;
  description?: string;
  enum?: string[];
  items?: SchemaNode;
  properties?: Record<string, SchemaNode>;
  required?: string[];
  propertyOrdering?: string[];
}

export function isLocalEndpoint(baseUrl: string): boolean {
  return /^https?:\/\/(localhost|127\.\d+\.\d+\.\d+|\[::1\])(?::\d+)?(\/|$)/i.test(baseUrl.trim());
}

// Turns our Gemini-style responseSchema into explicit JSON instructions for OpenAI-compatible models,
// preserving field descriptions (where card length rules live) and propertyOrdering (so streaming Q&A
// receives `question` and `lead` first).
export function schemaPrompt(schema: SchemaNode): string {
  return `## 输出格式要求（严格遵守）
只输出一个合法的 JSON 对象，不要输出 Markdown 代码块（\`\`\`json）、不要输出任何解释文字，字段顺序与结构如下：
${renderNode(schema, 0)}`;
}

function renderNode(node: SchemaNode, depth: number): string {
  const pad = '  '.repeat(depth);
  const kind = (node.type ?? 'OBJECT').toUpperCase();
  if (kind === 'OBJECT' && node.properties) {
    const keys = node.propertyOrdering ?? Object.keys(node.properties);
    const lines = keys
      .filter((k) => k in node.properties!)
      .map((key, idx, arr) => {
        const prop = node.properties![key];
        const comma = idx < arr.length - 1 ? ',' : '';
        const comment = prop.description ? ` // ${prop.description.replace(/\s+/g, ' ').trim()}` : '';
        return `${pad}  ${JSON.stringify(key)}: ${renderInlineOrBlock(prop, depth + 1)}${comma}${comment}`;
      });
    return `{\n${lines.join('\n')}\n${pad}}`;
  }
  return renderInlineOrBlock(node, depth);
}

function renderInlineOrBlock(node: SchemaNode, depth: number): string {
  const kind = (node.type ?? 'STRING').toUpperCase();
  if (node.enum?.length) return node.enum.map((v) => JSON.stringify(v)).join(' | ');
  if (kind === 'INTEGER' || kind === 'NUMBER') return 'number';
  if (kind === 'BOOLEAN') return 'boolean';
  if (kind === 'ARRAY') {
    const item = node.items ?? { type: 'STRING' };
    if ((item.type ?? '').toUpperCase() === 'OBJECT' && item.properties) return `[${renderNode(item, depth)}]`;
    return `${renderInlineOrBlock(item, depth)}[]`;
  }
  if (kind === 'OBJECT' && node.properties) return renderNode(node, depth);
  return 'string';
}

// Reasoning models (DeepSeek-R1, Qwen3, local Ollama) sometimes emit <think>…</think> inside content.
// During streaming, hide unfinished <think> blocks so partial-answer detection only sees actual JSON.
// Uses linear indexOf scan (O(N)) rather than regex to avoid quadratic backtracking on unclosed <think> tags.
export function stripThinking(raw: string): { text: string; hadThought: boolean } {
  const lower = raw.toLowerCase();
  const openTag = '<think>';
  const closeTag = '</think>';
  let hadThought = false;
  let out = '';
  let pos = 0;
  while (pos < raw.length) {
    const openIdx = lower.indexOf(openTag, pos);
    if (openIdx < 0) {
      out += raw.slice(pos);
      break;
    }
    hadThought = true;
    out += raw.slice(pos, openIdx);
    const closeIdx = lower.indexOf(closeTag, openIdx + openTag.length);
    if (closeIdx < 0) {
      break;
    }
    pos = closeIdx + closeTag.length;
  }
  return { text: out.trimStart(), hadThought };
}

export function extractFirstBalancedObject(text: string): string | null {
  const start = text.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

export function repairLooseJsonString(text: string): string {
  // Escape literal unescaped control chars inside JSON string literals + strip trailing commas before `}` or `]` outside strings.
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        out += ch;
        escaped = false;
      } else if (ch === '\\') {
        out += ch;
        escaped = true;
      } else if (ch === '"') {
        out += ch;
        inString = false;
      } else if (ch === '\n') {
        out += '\\n';
      } else if (ch === '\r') {
        out += '\\r';
      } else if (ch === '\t') {
        out += '\\t';
      } else {
        out += ch;
      }
    } else {
      if (ch === '"') {
        inString = true;
        out += ch;
      } else if (ch === ',') {
        let j = i + 1;
        while (j < text.length && (text[j] === ' ' || text[j] === '\t' || text[j] === '\n' || text[j] === '\r')) {
          j += 1;
        }
        if (j < text.length && (text[j] === '}' || text[j] === ']')) {
          continue;
        }
        out += ch;
      } else {
        out += ch;
      }
    }
  }
  return out;
}

function extractFencedBlocks(text: string): string[] {
  const blocks: string[] = [];
  const re = /```(?:json)?\s*([\s\S]*?)```/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const body = match[1]?.trim();
    if (body) blocks.push(body);
  }
  return blocks;
}

function tryParseJsonCandidate<T>(candidate: string): { ok: true; value: T } | { ok: false } {
  const trimmed = candidate.trim();
  if (!trimmed) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(trimmed) as T };
  } catch {
    try {
      return { ok: true, value: JSON.parse(repairLooseJsonString(trimmed)) as T };
    } catch {
      return { ok: false };
    }
  }
}

function stripLeadingThinkingOnly(raw: string): string {
  // Strips leading `<think>...</think>` blocks without touching literal `<think>` tokens inside JSON string values.
  let work = raw;
  const openTag = '<think>';
  const closeTag = '</think>';
  while (true) {
    const trimmed = work.trimStart();
    if (!trimmed.toLowerCase().startsWith(openTag)) {
      return trimmed;
    }
    const closeIdx = trimmed.toLowerCase().indexOf(closeTag, openTag.length);
    if (closeIdx < 0) {
      return '';
    }
    work = trimmed.slice(closeIdx + closeTag.length);
  }
}

// Extracts and parses the JSON object from a model reply, tolerating <think> tags, ```json fences,
// surrounding prose with braces, trailing commas, and unescaped newlines inside strings.
export function parseModelJson<T>(raw: string): T {
  const rawTrimmed = raw.trim();
  if (!rawTrimmed) throw new Error(tr('模型没有返回有效内容'));
  // Try direct JSON.parse before stripThinking so valid JSON containing literal `<think>` in string values
  // is never truncated or corrupted.
  try {
    return JSON.parse(rawTrimmed) as T;
  } catch {
    // Try unfenced raw JSON before stripping <think> as well (e.g. ```json {"note":"<think>"} ```).
    if (rawTrimmed.startsWith('```')) {
      const rawUnfenced = rawTrimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
      try {
        return JSON.parse(rawUnfenced) as T;
      } catch {
        const repairedFence = tryParseJsonCandidate<T>(rawUnfenced);
        if (repairedFence.ok) return repairedFence.value;
      }
    } else if (rawTrimmed.startsWith('{')) {
      const repairedDirect = tryParseJsonCandidate<T>(rawTrimmed);
      if (repairedDirect.ok) return repairedDirect.value;
    }
  }
  const trimmed = stripLeadingThinkingOnly(raw).trim();
  if (!trimmed) throw new Error(tr('模型没有返回有效内容'));
  const unfenced = trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  let primaryParseErr: unknown;
  try {
    return JSON.parse(unfenced) as T;
  } catch (parseErr) {
    primaryParseErr = parseErr;
  }

  const repairedUnfenced = tryParseJsonCandidate<T>(unfenced);
  if (repairedUnfenced.ok) return repairedUnfenced.value;

  // Prefer explicit fenced JSON blocks over raw brace slicing when prose surrounds the code fence.
  for (const block of extractFencedBlocks(trimmed)) {
    const fencedRes = tryParseJsonCandidate<T>(block);
    if (fencedRes.ok) return fencedRes.value;
    const balBlock = extractFirstBalancedObject(block);
    if (balBlock) {
      const balRes = tryParseJsonCandidate<T>(balBlock);
      if (balRes.ok) return balRes.value;
    }
  }

  // Try balanced JSON object extraction scanning from each `{` so `{prose}` before the real JSON does not poison parsing.
  // Never step inside an unclosed `{` that already looks like a truncated root JSON object (otherwise a nested child
  // object like `slides[0]` would be misparsed as the top-level reply instead of raising a truncated-JSON error).
  if (!unfenced.startsWith('{')) {
    let scanFrom = 0;
    while (scanFrom < unfenced.length) {
      const nextBrace = unfenced.indexOf('{', scanFrom);
      if (nextBrace < 0) break;
      const tail = unfenced.slice(nextBrace);
      const balanced = extractFirstBalancedObject(tail);
      if (balanced) {
        const balRes = tryParseJsonCandidate<T>(balanced);
        if (balRes.ok) return balRes.value;
        scanFrom = nextBrace + balanced.length;
      } else {
        if (/^\{\s*"[^"]*"\s*:/.test(tail)) break;
        scanFrom = nextBrace + 1;
      }
    }
  } else {
    const balanced = extractFirstBalancedObject(unfenced);
    if (balanced) {
      const balRes = tryParseJsonCandidate<T>(balanced);
      if (balRes.ok) return balRes.value;
    }
  }

  // Final fallback to outermost {...} slice with loose repair (only if the root object is not visibly truncated).
  const first = unfenced.indexOf('{');
  const last = unfenced.lastIndexOf('}');
  if (first >= 0 && last > first) {
    const outerRes = tryParseJsonCandidate<T>(unfenced.slice(first, last + 1));
    if (outerRes.ok) return outerRes.value;
  }

  const err = Object.assign(
    new Error(tr('模型返回的内容不是合法 JSON：{0}', unfenced.slice(0, 120))),
    { partialText: unfenced, cause: primaryParseErr },
  );
  throw err;
}

export function isLikelyTruncatedJsonError(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof SyntaxError) return true;
  if (typeof err === 'object' && 'partialText' in err && typeof (err as { partialText?: unknown }).partialText === 'string') {
    return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /无效的\s*JSON|不是合法\s*JSON|Unexpected end of JSON|Unterminated string|JSON.*(?:parse|truncat|syntax)|max_tokens|MAX_TOKENS|模型没有返回有效内容|返回内容不完整/i.test(
    msg,
  );
}

/**
 * Incrementally extracts every completed top-level object inside a JSON array field
 * (e.g. `"slides": [ {...}, {...}, ... ]`) from a streaming or truncated LLM JSON response.
 * Also extracts a completed top-level string `"narrativeArc"` if present.
 */
export function extractCompletedArrayObjects<T = Record<string, unknown>>(
  rawText: string,
  arrayKey = 'slides',
): { items: T[]; narrativeArc?: string } {
  const trimmed = stripLeadingThinkingOnly(rawText || '').trim();
  if (!trimmed) return { items: [] };
  const cleaned = trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');

  // Opportunistically extract `"narrativeArc": "..."` when already closed.
  let narrativeArc: string | undefined;
  const arcMatch = cleaned.match(/"narrativeArc"\s*:\s*"((?:[^"\\]|\\.)*)"/);
  if (arcMatch) {
    try {
      const decoded = JSON.parse(`"${arcMatch[1]}"`);
      if (typeof decoded === 'string' && decoded.trim()) narrativeArc = decoded.trim();
    } catch {
      /* ignore malformed partial string */
    }
  }

  // Locate `"<arrayKey>"` outside string literals at top-level JSON structure, then find its `[`.
  const targetNeedle = `"${arrayKey}"`;
  let arrStart = -1;
  let inString = false;
  let escaped = false;
  let depth = 0;

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      // Check if this string token is `"<arrayKey>"` at object depth 1 (root object).
      if (depth === 1 && cleaned.startsWith(targetNeedle, i)) {
        let j = i + targetNeedle.length;
        while (j < cleaned.length && /\s/.test(cleaned[j])) j++;
        if (cleaned[j] === ':') {
          j++;
          while (j < cleaned.length && /\s/.test(cleaned[j])) j++;
          if (cleaned[j] === '[') {
            arrStart = j + 1;
            break;
          }
        }
      }
      inString = true;
      continue;
    }
    if (ch === '{' || ch === '[') depth++;
    else if (ch === '}' || ch === ']') depth = Math.max(0, depth - 1);
  }

  if (arrStart < 0) return { items: [], narrativeArc };

  const items: T[] = [];
  let objStart = -1;
  let objDepth = 0;
  inString = false;
  escaped = false;

  for (let i = arrStart; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (objStart < 0) {
      if (ch === '{') {
        objStart = i;
        objDepth = 1;
      } else if (ch === ']') {
        break;
      }
      continue;
    }
    if (ch === '{') {
      objDepth++;
    } else if (ch === '}') {
      objDepth--;
      if (objDepth === 0) {
        const slice = cleaned.slice(objStart, i + 1);
        try {
          const parsed = JSON.parse(slice) as T;
          if (parsed && typeof parsed === 'object') items.push(parsed);
        } catch {
          /* skip malformed object */
        }
        objStart = -1;
      }
    }
  }

  return { items, narrativeArc };
}

export const SSE_CHUNK_IDLE_TIMEOUT_MS = 105_000;
export const DEFAULT_FETCH_HEADERS_TIMEOUT_MS = 120_000;
export const DEFAULT_NON_STREAM_TIMEOUT_MS = 240_000;

export function isJsonContentType(contentType: string | null | undefined): boolean {
  return /\bapplication\/(?:[a-z0-9.+-]+\+)?json\b/i.test(contentType ?? '');
}

export function classifySseErrorStatus(code: unknown, type?: unknown, message?: string): number {
  if (typeof code === 'number' && Number.isFinite(code) && code > 0) {
    return Math.trunc(code);
  }
  if (typeof code === 'string' && /^\d{3}$/.test(code.trim())) {
    return Number(code.trim());
  }
  const combined = `${typeof code === 'string' ? code : ''} ${typeof type === 'string' ? type : ''} ${message ?? ''}`;
  if (/rate_limit|too_many_requests|quota_exceeded|resource_exhausted/i.test(combined)) return 429;
  if (/overloaded|server_error|internal_error|service_unavailable|temporarily_unavailable|bad_gateway|gateway_timeout/i.test(combined)) {
    return 503;
  }
  if (/timeout|timed_out/i.test(combined)) return 408;
  if (/invalid_api_key|authentication|unauthorized/i.test(combined)) return 401;
  if (/permission_denied|forbidden/i.test(combined)) return 403;
  if (/invalid_request|bad_request|context_length_exceeded|content_filter/i.test(combined)) return 400;
  return 0;
}

export function extractJsonErrorEnvelope(
  raw: unknown,
): { message: string; status: number } | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (!rec.error) return null;
  if (typeof rec.error === 'string' && rec.error.trim()) {
    const msg = rec.error.trim();
    return { message: msg, status: classifySseErrorStatus(undefined, undefined, msg) };
  }
  if (typeof rec.error === 'object' && !Array.isArray(rec.error)) {
    const errObj = rec.error as { message?: unknown; code?: unknown; type?: unknown; status?: unknown };
    const msg =
      typeof errObj.message === 'string' && errObj.message.trim()
        ? errObj.message.trim()
        : JSON.stringify(errObj).slice(0, 220);
    const status = classifySseErrorStatus(errObj.code ?? errObj.status, errObj.type, msg);
    return { message: msg, status };
  }
  return null;
}

export function createLinkedTimeoutSignal(
  timeoutMs: number,
  callerSignal?: AbortSignal,
  timeoutMessage?: string,
): { signal: AbortSignal; timedOut: () => boolean; timeoutError: () => LlmError; cleanup: () => void } {
  const effectiveMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.round(timeoutMs) : DEFAULT_FETCH_HEADERS_TIMEOUT_MS;
  const timeoutCtrl = new AbortController();
  const makeErr = () =>
    Object.assign(
      new LlmError(timeoutMessage ?? tr('模型请求超过 {0} 秒无响应，已自动断开', Math.max(1, Math.round(effectiveMs / 1000))), 504),
      { isIdleTimeout: true },
    );
  const timer = setTimeout(() => {
    timeoutCtrl.abort(makeErr());
  }, effectiveMs);
  timer.unref?.();

  const signal = callerSignal ? AbortSignal.any([callerSignal, timeoutCtrl.signal]) : timeoutCtrl.signal;
  return {
    signal,
    timedOut: () => timeoutCtrl.signal.aborted && !callerSignal?.aborted,
    timeoutError: makeErr,
    cleanup: () => clearTimeout(timer),
  };
}

export interface StreamChunkReader {
  read(): Promise<ReadableStreamReadResult<Uint8Array>>;
  close(): void;
}

/**
 * Wraps a `ReadableStreamDefaultReader` with a single lazy-rearm idle timeout and single
 * `AbortSignal` listener for the entire stream lifecycle — eliminating per-chunk `setTimeout`,
 * `clearTimeout`, and `addEventListener` churn on high-frequency SSE token streams.
 */
export function createStreamChunkReader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  idleMs: number = SSE_CHUNK_IDLE_TIMEOUT_MS,
  signal?: AbortSignal,
): StreamChunkReader {
  const effectiveIdleMs =
    Number.isFinite(idleMs) && idleMs > 0 ? Math.round(idleMs) : SSE_CHUNK_IDLE_TIMEOUT_MS;
  let lastActivityAt = Date.now();
  let closed = false;
  let terminalErr: Error | null = null;
  let rejectActiveRead: ((err: Error) => void) | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;

  const failStream = (err: Error) => {
    if (terminalErr) return;
    terminalErr = err;
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    const rej = rejectActiveRead;
    rejectActiveRead = null;
    // Reject before cancelling the reader so reader.cancel()'s synchronous `{ done: true }`
    // cannot win ahead of the timeout/abort error.
    rej?.(err);
    void reader.cancel().catch(() => {});
  };

  const armIdleTimer = (delayMs: number) => {
    if (closed || terminalErr) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (closed || terminalErr) return;
      const elapsed = Date.now() - lastActivityAt;
      if (elapsed < effectiveIdleMs) {
        armIdleTimer(Math.max(1, effectiveIdleMs - elapsed));
        return;
      }
      failStream(
        Object.assign(
          new LlmError(tr('模型流式连接超过 {0} 秒无响应，已自动断开', Math.round(effectiveIdleMs / 1000)), 504),
          { isIdleTimeout: true },
        ),
      );
    }, delayMs);
  };

  const onAbort = () => {
    failStream(new DOMException('Aborted', 'AbortError'));
  };

  if (signal) {
    if (signal.aborted) {
      terminalErr = new DOMException('Aborted', 'AbortError');
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  }
  if (!terminalErr) {
    armIdleTimer(effectiveIdleMs);
  }

  return {
    read(): Promise<ReadableStreamReadResult<Uint8Array>> {
      if (terminalErr) return Promise.reject(terminalErr);
      if (signal?.aborted) {
        failStream(new DOMException('Aborted', 'AbortError'));
        return Promise.reject(terminalErr!);
      }
      const pendingRead = reader.read();
      return new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
        let settled = false;
        rejectActiveRead = (err) => {
          if (settled) return;
          settled = true;
          rejectActiveRead = null;
          reject(err);
        };
        pendingRead.then(
          (res) => {
            if (settled) return;
            settled = true;
            rejectActiveRead = null;
            lastActivityAt = Date.now();
            resolve(res);
          },
          (err) => {
            if (settled) return;
            settled = true;
            rejectActiveRead = null;
            reject(err);
          },
        );
      });
    },
    close(): void {
      if (closed) return;
      closed = true;
      if (idleTimer !== null) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      rejectActiveRead = null;
    },
  };
}

export async function readChunkWithIdleTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  idleMs: number = SSE_CHUNK_IDLE_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      reader.read(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          const err = Object.assign(
            new LlmError(tr('模型流式连接超过 {0} 秒无响应，已自动断开', Math.round(idleMs / 1000)), 504),
            { isIdleTimeout: true },
          );
          // Reject before cancelling the reader so reader.cancel()'s synchronous `{ done: true }`
          // cannot win Promise.race ahead of the timeout error.
          reject(err);
          void reader.cancel().catch(() => {});
        }, idleMs);
        if (signal) {
          onAbort = () => {
            reject(new DOMException('Aborted', 'AbortError'));
            void reader.cancel().catch(() => {});
          };
          signal.addEventListener('abort', onAbort, { once: true });
        }
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  }
}
