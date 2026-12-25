import * as crypto from 'crypto';
import { net } from 'electron';

export const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com';
// Chinese + HTML/JSON prompts pack ~0.55–0.85 tokens/char; 5.5k–7.5k chars comfortably clears
// Gemini's 1,024–4,096 explicit-cache token floor (and per-hash 400 too-small caching guards
// borderline English-only prompts with zero wasted retries).
export const DEFAULT_GEMINI_EXPLICIT_CACHE_MIN_CHARS = 7_500;
export const BATCH_GEMINI_EXPLICIT_CACHE_MIN_CHARS = 5_500;
const DEFAULT_TTL_SEC = 1800; // 30 minutes — covers multi-turn slide/template review pauses
const EXPIRY_SAFETY_MARGIN_MS = 60_000;
const MAX_CACHE_ENTRIES = 24;
const MAX_REJECTED_HASHES = 64;

interface CachedHandle {
  name: string;
  expiresAtMs: number;
  tokenCount?: number;
}

interface InflightCacheCreate {
  promise: Promise<string | null>;
  controller: AbortController;
  waiters: number;
  settled: boolean;
}

const cacheHandles = new Map<string, CachedHandle>();
const inflightCreates = new Map<string, InflightCacheCreate>();
const unsupportedCacheModels = new Set<string>();
const rejectedCacheHashes = new Set<string>();

function makeAbortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason;
  return Object.assign(new Error('Aborted'), { name: 'AbortError' });
}

function attachInflightWaiter(
  hash: string,
  entry: InflightCacheCreate,
  signal?: AbortSignal,
): Promise<string | null> {
  if (signal?.aborted) {
    return Promise.reject(makeAbortError(signal));
  }
  entry.waiters += 1;

  if (!signal) {
    return entry.promise.finally(() => {
      entry.waiters = Math.max(0, entry.waiters - 1);
    });
  }

  return new Promise<string | null>((resolve, reject) => {
    let done = false;
    const cleanup = () => {
      signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      if (done) return;
      done = true;
      cleanup();
      entry.waiters = Math.max(0, entry.waiters - 1);
      if (entry.waiters === 0 && !entry.settled && !entry.controller.signal.aborted) {
        if (inflightCreates.get(hash) === entry) {
          inflightCreates.delete(hash);
        }
        entry.controller.abort();
      }
      reject(makeAbortError(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });

    entry.promise.then(
      (val) => {
        if (done) return;
        done = true;
        cleanup();
        entry.waiters = Math.max(0, entry.waiters - 1);
        resolve(val);
      },
      (err) => {
        if (done) return;
        done = true;
        cleanup();
        entry.waiters = Math.max(0, entry.waiters - 1);
        reject(err);
      },
    );
  });
}

function defaultFetch(): typeof fetch {
  return (net?.fetch ? net.fetch.bind(net) : globalThis.fetch) as typeof fetch;
}

export interface GeminiExplicitCacheParams {
  apiKey: string;
  model: string;
  systemPrompt: string;
  staticPrefix: string;
  /** Optional extra static parts (e.g. a shared PDF `fileData` reference) to pin inside the cached content. */
  staticParts?: Record<string, unknown>[];
  tools?: Record<string, unknown>[];
  cacheKey?: string;
  ttlSec?: number;
  minChars?: number;
  baseUrl?: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

function normalizeModelResource(model: string): string {
  return model.startsWith('models/') ? model : `models/${model}`;
}

function buildContentHash(
  apiKey: string,
  baseUrl: string,
  model: string,
  systemPrompt: string,
  staticPrefix: string,
  tools?: Record<string, unknown>[],
  staticParts?: Record<string, unknown>[],
): string {
  const keyFingerprint = crypto.createHash('sha256').update(apiKey).digest('hex');
  return crypto
    .createHash('sha256')
    .update(keyFingerprint)
    .update('\0')
    .update(baseUrl)
    .update('\0')
    .update(model)
    .update('\0')
    .update(systemPrompt)
    .update('\0')
    .update(staticPrefix)
    .update('\0')
    .update(tools && tools.length > 0 ? JSON.stringify(tools) : '')
    .update('\0')
    .update(staticParts && staticParts.length > 0 ? JSON.stringify(staticParts) : '')
    .digest('hex');
}

function rememberHandle(hash: string, handle: CachedHandle): void {
  if (cacheHandles.has(hash)) {
    cacheHandles.delete(hash);
  }
  cacheHandles.set(hash, handle);
  while (cacheHandles.size > MAX_CACHE_ENTRIES) {
    const oldestKey = cacheHandles.keys().next().value;
    if (oldestKey === undefined) break;
    cacheHandles.delete(oldestKey);
  }
}

export function isCacheCapabilityError(message: string): boolean {
  const m = (message || '').toLowerCase();
  if (!/cached[_ ]?content|context[\s_-]*cach/i.test(m)) return false;
  if (/not found|expired|deleted/i.test(m)) return false;
  return /not supported|unsupported|cannot be used|incompatible|not allowed|not enabled|invalid|does not support|rejected|disallowed/i.test(
    m,
  );
}

export function markGeminiExplicitCacheUnsupported(model: string, baseUrl = GEMINI_API_BASE): void {
  const normalizedBase = baseUrl.replace(/\/+$/, '');
  unsupportedCacheModels.add(`${normalizedBase}|${model}`);
}

export function invalidateGeminiExplicitCache(
  cacheName: string,
  opts?: { deleteRemote?: boolean; apiKey?: string; baseUrl?: string; fetchImpl?: typeof fetch },
): void {
  for (const [hash, entry] of cacheHandles.entries()) {
    if (entry.name === cacheName) {
      cacheHandles.delete(hash);
    }
  }
  if (opts?.deleteRemote && opts.apiKey && cacheName.startsWith('cachedContents/')) {
    const base = (opts.baseUrl ?? GEMINI_API_BASE).replace(/\/+$/, '');
    const isLoopback = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i.test(base);
    if (!isLoopback) {
      const doFetch = opts.fetchImpl ?? defaultFetch();
      void doFetch(`${base}/v1beta/${cacheName}`, {
        method: 'DELETE',
        headers: { 'x-goog-api-key': opts.apiKey },
        signal: AbortSignal.timeout(5_000),
      }).catch(() => {});
    }
  }
}

function rememberRejectedHash(hash: string): void {
  if (rejectedCacheHashes.has(hash)) return;
  rejectedCacheHashes.add(hash);
  while (rejectedCacheHashes.size > MAX_REJECTED_HASHES) {
    const oldest = rejectedCacheHashes.values().next().value;
    if (oldest === undefined) break;
    rejectedCacheHashes.delete(oldest);
  }
}

export function resetGeminiExplicitCacheForTest(): void {
  cacheHandles.clear();
  inflightCreates.clear();
  unsupportedCacheModels.clear();
  rejectedCacheHashes.clear();
}

/**
 * Ensures a Gemini Explicit Context Cache resource (`cachedContents/...`) exists for large reusable
 * prefixes (`systemInstruction + tools + staticPrefix`).
 *
 * - Deduplicates concurrent creation requests (e.g. parallel batch slide workers) via `inflightCreates`.
 * - Automatically skips below `minChars` (leaving smaller prompts to Gemini implicit caching).
 * - Silently returns `null` on unsupported models or 4xx/5xx errors so callers always fall back inline.
 */
export async function ensureGeminiExplicitCache(
  params: GeminiExplicitCacheParams,
): Promise<string | null> {
  if (params.signal?.aborted) {
    throw makeAbortError(params.signal);
  }

  const minChars = params.minChars ?? DEFAULT_GEMINI_EXPLICIT_CACHE_MIN_CHARS;
  const hasSharedMediaParts = Boolean(params.staticParts && params.staticParts.length > 0);
  const staticSize =
    params.systemPrompt.length +
    params.staticPrefix.length +
    (params.tools && params.tools.length > 0 ? JSON.stringify(params.tools).length : 0);
  // Shared PDF/fileData parts easily clear Gemini's 4096-token floor even when the text prefix is compact.
  if ((!params.staticPrefix.trim() && !hasSharedMediaParts) || (!hasSharedMediaParts && staticSize < minChars)) {
    return null;
  }

  const baseUrl = (params.baseUrl ?? GEMINI_API_BASE).replace(/\/+$/, '');
  const modelCapKey = `${baseUrl}|${params.model}`;
  if (unsupportedCacheModels.has(modelCapKey)) {
    return null;
  }

  const hash = buildContentHash(
    params.apiKey,
    baseUrl,
    params.model,
    params.systemPrompt,
    params.staticPrefix,
    params.tools,
    params.staticParts,
  );
  if (rejectedCacheHashes.has(hash)) {
    return null;
  }
  const now = Date.now();
  const existing = cacheHandles.get(hash);
  if (existing && existing.expiresAtMs - EXPIRY_SAFETY_MARGIN_MS > now) {
    // Refresh LRU order
    rememberHandle(hash, existing);
    return existing.name;
  }

  const inflight = inflightCreates.get(hash);
  if (inflight && !inflight.controller.signal.aborted) {
    return attachInflightWaiter(hash, inflight, params.signal);
  }

  const ttlSec = Math.max(120, Math.round(params.ttlSec ?? DEFAULT_TTL_SEC));
  const doFetch = params.fetchImpl ?? defaultFetch();
  const sharedController = new AbortController();

  const entry: InflightCacheCreate = {
    promise: Promise.resolve(null),
    controller: sharedController,
    waiters: 0,
    settled: false,
  };

  entry.promise = (async (): Promise<string | null> => {
    try {
      const displayName = (params.cacheKey || `aside-${hash.slice(0, 12)}`).slice(0, 120);
      const cachedUserParts: Record<string, unknown>[] = [
        ...(params.staticPrefix ? [{ text: params.staticPrefix }] : []),
        ...(params.staticParts ?? []),
      ];
      const bodyObj: Record<string, unknown> = {
        model: normalizeModelResource(params.model),
        displayName,
        systemInstruction: { parts: [{ text: params.systemPrompt }] },
        contents: [{ role: 'user', parts: cachedUserParts }],
        ...(params.tools && params.tools.length > 0 ? { tools: params.tools } : {}),
        ttl: `${ttlSec}s`,
      };

      const reqSignal = AbortSignal.any([sharedController.signal, AbortSignal.timeout(20_000)]);
      const res = await doFetch(`${baseUrl}/v1beta/cachedContents`, {
        method: 'POST',
        headers: {
          'x-goog-api-key': params.apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(bodyObj),
        signal: reqSignal,
      });

      if (!res.ok) {
        let errText = '';
        try {
          const j = (await res.json()) as { error?: { message?: string } };
          errText = j.error?.message ?? '';
        } catch {
          // ignore
        }
        const isMissingFileOrResourceError =
          /file\b.*not found|files\/|permission denied.*file|uri.*not found|file_uri|active state/i.test(errText);
        const isTooSmall = /too small|min_total_token_count|minimum.*token/i.test(errText);
        const hasGoogleSearchTool = Boolean(
          params.tools?.some((t) => t && typeof t === 'object' && 'google_search' in t),
        );
        const isNonCacheToolOrMediaError =
          /google_search|search.*grounding|function calling|multiple tools|mime[_ ]?type|media type|unsupported.*file|file_uri/i.test(
            errText,
          );
        const explicitlyUnsupported =
          !isTooSmall &&
          !isNonCacheToolOrMediaError &&
          isCacheCapabilityError(errText) &&
          !(hasGoogleSearchTool && /tool|search/i.test(errText));
        if (res.status === 400 && isTooSmall) {
          rememberRejectedHash(hash);
        } else if (
          explicitlyUnsupported ||
          (res.status === 404 && !hasSharedMediaParts && !isMissingFileOrResourceError)
        ) {
          unsupportedCacheModels.add(modelCapKey);
        }
        console.warn(
          `[gemini-cache] explicit cache skipped for ${params.model} (${res.status}): ${errText.slice(0, 180) || res.statusText}`,
        );
        return null;
      }

      const json = (await res.json()) as {
        name?: string;
        expireTime?: string;
        usageMetadata?: { totalTokenCount?: number };
      };
      const name = typeof json.name === 'string' && json.name.trim() ? json.name.trim() : '';
      if (!name) return null;

      const parsedExpire = json.expireTime ? Date.parse(json.expireTime) : NaN;
      const expiresAtMs = Number.isFinite(parsedExpire) ? parsedExpire : Date.now() + ttlSec * 1000;
      rememberHandle(hash, {
        name,
        expiresAtMs,
        tokenCount: json.usageMetadata?.totalTokenCount,
      });
      return name;
    } catch (err) {
      if (!sharedController.signal.aborted) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[gemini-cache] explicit cache create error for ${params.model}: ${msg.slice(0, 180)}`);
      }
      return null;
    } finally {
      entry.settled = true;
      if (inflightCreates.get(hash) === entry) {
        inflightCreates.delete(hash);
      }
    }
  })();

  inflightCreates.set(hash, entry);
  return attachInflightWaiter(hash, entry, params.signal);
}
