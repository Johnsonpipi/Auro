import { tr, uiLocale } from './i18n';
import { systemVoices } from './system-voices';
import { execFile } from 'child_process';
import { createHash, randomBytes } from 'crypto';
import { app, net } from 'electron';
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import * as path from 'path';
import { promisify } from 'util';
import { GEMINI_API_BASE } from './gemini-cache';
import { isLocalEndpoint } from './llm-json';
import { normalizeScriptText, readableEnglishScript, splitSpeechSentences } from './pace';
import { ttsKeyInfo, ttsSettings } from './settings';
import type {
  TtsProvider,
  TtsSettings,
  TtsSynthesizeRequest,
  TtsSynthesizeResult,
  TtsTestResult,
  TtsVoiceOption,
} from './types';

const execFileAsync = promisify(execFile);

const CACHE_MAX_BYTES = 60 * 1024 * 1024; // 60 MB disk LRU cap
const MEMORY_CACHE_MAX_BYTES = 24 * 1024 * 1024; // 24 MB in-memory cap
const MEMORY_CACHE_MAX_ITEMS = 10;
const TTS_FETCH_TIMEOUT_MS = 45_000;
const GEMINI_VOICES_FETCH_TIMEOUT_MS = 6_000;
const GEMINI_VOICES_CACHE_TTL_MS = 10 * 60_000;
const GEMINI_VOICES_MAX_PAGES = 5;
const GEMINI_INTERACTIONS_API_REVISION = '2026-05-20';
const GEMINI_TTS_DEFAULT_MODEL = 'gemini-3.8-flash-tts';
const GEMINI_TTS_BASELINE_STYLE = 'calm, clear, natural';
const ttsTimeoutMessage = () => tr('语音合成请求超时，请检查网络或切换引擎');
const MAX_TTS_DOWNLOAD_BYTES = 32 * 1024 * 1024; // 32 MB download cap for remote audio URLs
const QWEN_MAX_SEGMENT_CHARS = 450;
const OPENAI_MAX_SEGMENT_CHARS = 3800; // OpenAI /audio/speech hard cap is 4096 chars

export function sniffAudioMimeType(buf: Buffer, headerMime: string, fallback = 'audio/wav'): string {
  const ct = (headerMime || '').split(';')[0].trim().toLowerCase();
  if (ct.startsWith('audio/') && ct !== 'audio/octet-stream') {
    return ct;
  }
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WAVE') {
    return 'audio/wav';
  }
  if (buf.length >= 4 && buf.toString('ascii', 0, 4) === 'RIFF') {
    return 'audio/wav';
  }
  if (buf.length >= 3 && buf.toString('ascii', 0, 3) === 'ID3') {
    return 'audio/mpeg';
  }
  if (buf.length >= 2 && buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) {
    return 'audio/mpeg';
  }
  if (buf.length >= 4 && buf.toString('ascii', 0, 4) === 'OggS') {
    return 'audio/ogg';
  }
  if (buf.length >= 8 && buf.toString('ascii', 4, 8) === 'ftyp') {
    return 'audio/mp4';
  }
  if (buf.length >= 4 && buf.toString('ascii', 0, 4) === 'fLaC') {
    return 'audio/flac';
  }
  return fallback;
}

async function readAudioBufferWithLimit(
  res: Response,
  maxBytes = MAX_TTS_DOWNLOAD_BYTES,
  signal?: AbortSignal,
): Promise<Buffer> {
  const makeAbortError = () =>
    signal?.reason instanceof Error ? signal.reason : new Error(ttsTimeoutMessage());
  if (signal?.aborted) {
    void res.body?.cancel().catch(() => {});
    throw makeAbortError();
  }
  const clHeader = res.headers.get('content-length');
  if (clHeader) {
    const expected = Number(clHeader);
    if (Number.isFinite(expected) && expected > maxBytes) {
      void res.body?.cancel().catch(() => {});
      throw new Error(tr('下载语音文件体积过大（超过 {0} MB 上限）', Math.round(maxBytes / 1048576)));
    }
  }
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const onAbort = () => {
      void reader.cancel().catch(() => {});
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      while (true) {
        if (signal?.aborted) throw makeAbortError();
        const { done, value } = await reader.read();
        if (signal?.aborted) throw makeAbortError();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(tr('下载语音文件体积过大（超过 {0} MB 上限）', Math.round(maxBytes / 1048576)));
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }
    } finally {
      signal?.removeEventListener('abort', onAbort);
      reader.releaseLock();
    }
    return Buffer.concat(chunks, total);
  }
  const arrayBuf = await res.arrayBuffer();
  if (signal?.aborted) throw makeAbortError();
  if (arrayBuf.byteLength > maxBytes) {
    throw new Error(tr('下载语音文件体积过大（超过 {0} MB 上限）', Math.round(maxBytes / 1048576)));
  }
  return Buffer.from(arrayBuf);
}

export const TTS_VOICES_BY_PROVIDER: Record<TtsProvider, TtsVoiceOption[]> = {
  gemini: [
    { id: 'Kore', get label() { return tr('Kore（干练女声）'); }, get hint() { return tr('冷静专业 · 推荐汇报'); } },
    { id: 'Orus', get label() { return tr('Orus（沉稳男声）'); }, get hint() { return tr('稳重大气 · 适合方案宣讲'); } },
    { id: 'Leda', get label() { return tr('Leda（温润女声）'); }, get hint() { return tr('自然柔和 · 娓娓道来'); } },
    { id: 'Puck', get label() { return tr('Puck（轻快男声）'); }, get hint() { return tr('对话感强 · 轻松自然'); } },
    { id: 'Zephyr', get label() { return tr('Zephyr（明亮女声）'); }, get hint() { return tr('清晰流畅 · 节奏明快'); } },
    { id: 'Charon', get label() { return tr('Charon（低沉男声）'); }, get hint() { return tr('克制有力 · 高管汇报'); } },
    { id: 'Aoede', get label() { return tr('Aoede（舒展女声）'); }, get hint() { return tr('亲和舒缓 · 案例讲述'); } },
  ],
  qwen: [
    { id: 'Cherry', get label() { return tr('Cherry · 芊悦'); }, get hint() { return tr('清晰自然女声 · 推荐'); } },
    { id: 'Ethan', get label() { return tr('Ethan · 晨煦'); }, get hint() { return tr('沉稳阳光男声 · 汇报推荐'); } },
    { id: 'Serena', get label() { return tr('Serena · 苏瑶'); }, get hint() { return tr('温和知性女声'); } },
    { id: 'Chelsie', get label() { return tr('Chelsie · 千雪'); }, get hint() { return tr('轻快灵动女声'); } },
    { id: 'Dylan', get label() { return tr('Dylan · 北京男声'); }, get hint() { return tr('接地气对话感'); } },
    { id: 'Jada', get label() { return tr('Jada · 上海女声'); }, get hint() { return tr('温婉清晰'); } },
    { id: 'Sunny', get label() { return tr('Sunny · 四川女声'); }, get hint() { return tr('亲切自然'); } },
  ],
  openai: [
    { id: 'coral', get label() { return tr('coral（温暖自然）'); }, get hint() { return tr('推荐 · 接近真人交流'); } },
    { id: 'sage', get label() { return tr('sage（冷静知性）'); }, get hint() { return tr('沉稳克制 · 方案演示'); } },
    { id: 'alloy', get label() { return tr('alloy（中性平衡）'); }, get hint() { return tr('清晰百搭'); } },
    { id: 'onyx', get label() { return tr('onyx（沉稳男声）'); }, get hint() { return tr('低沉有力 · 高管汇报'); } },
    { id: 'nova', get label() { return tr('nova（明亮女声）'); }, get hint() { return tr('清亮干练'); } },
    { id: 'shimmer', get label() { return tr('shimmer（柔和女声）'); }, get hint() { return tr('舒缓亲和'); } },
  ],
  get system() { return systemVoices(false); },
};

export function listTtsVoices(provider?: TtsProvider, platform: NodeJS.Platform = process.platform): TtsVoiceOption[] {
  const p = provider ?? ttsSettings().provider;
  if (p === 'system' && platform === 'win32') {
    return systemVoices(true);
  }
  return TTS_VOICES_BY_PROVIDER[p] ?? TTS_VOICES_BY_PROVIDER.gemini;
}

interface GeminiVoiceApiItem {
  id?: string;
  display_name?: string;
  type?: string;
  language_code?: string;
  region_code?: string;
  accent?: string;
  gender?: string;
  pitch?: string;
  persona?: string;
  context?: string;
  description?: string;
}

interface GeminiVoicesCacheEntry {
  expiresAt: number;
  voices: GeminiVoiceApiItem[];
}

const geminiVoicesCategoryCache = new Map<string, GeminiVoicesCacheEntry>();
const geminiVoicesCategoryInflight = new Map<string, Promise<GeminiVoiceApiItem[]>>();

export function clearGeminiVoicesCache(): void {
  geminiVoicesCategoryCache.clear();
  geminiVoicesCategoryInflight.clear();
}

function formatGeminiGender(gender?: string): string {
  const g = (gender || '').trim().toLowerCase();
  if (g === 'male') return tr('男声');
  if (g === 'female') return tr('女声');
  if (g === 'neutral') return tr('中性');
  return '';
}

function compactVoiceHint(parts: Array<string | undefined>, fallback: string): string {
  const unique: string[] = [];
  for (const raw of parts) {
    const clean = (raw || '').replace(/\s+/g, ' ').trim();
    if (!clean) continue;
    if (unique.some((u) => u.toLowerCase() === clean.toLowerCase())) continue;
    unique.push(clean);
  }
  const joined = unique.join(' · ');
  if (!joined) return fallback;
  return joined.length > 34 ? `${joined.slice(0, 33).trimEnd()}…` : joined;
}

function mapGeminiVoiceItem(item: GeminiVoiceApiItem, kind: 'custom' | 'zh' | 'en'): TtsVoiceOption | null {
  const id = (item.id || '').trim();
  if (!id) return null;
  const displayName = (item.display_name || id).trim();
  const gender = formatGeminiGender(item.gender);
  const custom = kind === 'custom';
  const tag = custom
    ? (gender ? tr('自定义{0}', gender) : tr('自定义音色'))
    : kind === 'en'
      ? (gender ? tr('原生英文{0}', gender) : tr('原生英文'))
      : (gender ? tr('原生中文{0}', gender) : tr('原生中文'));
  const fallback = custom
    ? tr('AI Studio 自定义音色')
    : kind === 'en' ? tr('官方英文音色库') : tr('官方中文音色库');
  return {
    id,
    label: tr('{0}（{1}）', displayName, tag),
    hint: compactVoiceHint([custom ? item.language_code : undefined, item.accent || item.language_code, item.persona || item.description], fallback),
  };
}

async function fetchGeminiVoicesCategory(params: {
  apiKey: string;
  keyHash: string;
  kind: 'custom' | 'zh' | 'en';
  baseQuery: string;
  fetchImpl: typeof fetch;
  timeoutMs: number;
}): Promise<GeminiVoiceApiItem[]> {
  const cacheKey = `${params.keyHash}:${params.kind}`;
  const now = Date.now();
  const cached = geminiVoicesCategoryCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.voices;
  }
  const inflight = geminiVoicesCategoryInflight.get(cacheKey);
  if (inflight) return inflight;

  const task = (async (): Promise<GeminiVoiceApiItem[]> => {
    const items: GeminiVoiceApiItem[] = [];
    const seenTokens = new Set<string>();
    let pageToken = '';

    for (let page = 0; page < GEMINI_VOICES_MAX_PAGES; page += 1) {
      const qs = pageToken
        ? `${params.baseQuery}&page_token=${encodeURIComponent(pageToken)}`
        : params.baseQuery;
      const url = `${GEMINI_API_BASE}/v1beta/voices?${qs}`;
      const json = await withFetchTimeout(
        params.fetchImpl,
        url,
        {
          method: 'GET',
          headers: { 'x-goog-api-key': params.apiKey },
        },
        async (res, signal) => {
          if (!res.ok) {
            throw new Error(`Voices API ${res.status}: ${await parseErrorMessage(res, signal)}`);
          }
          return (await res.json()) as { voices?: GeminiVoiceApiItem[]; next_page_token?: string };
        },
        params.timeoutMs,
      );
      if (Array.isArray(json.voices)) {
        items.push(...json.voices);
      }
      const nextToken = typeof json.next_page_token === 'string' ? json.next_page_token.trim() : '';
      if (!nextToken || seenTokens.has(nextToken)) break;
      seenTokens.add(nextToken);
      pageToken = nextToken;
    }

    geminiVoicesCategoryCache.set(cacheKey, {
      expiresAt: Date.now() + GEMINI_VOICES_CACHE_TTL_MS,
      voices: items,
    });
    return items;
  })();

  geminiVoicesCategoryInflight.set(cacheKey, task);
  try {
    return await task;
  } finally {
    if (geminiVoicesCategoryInflight.get(cacheKey) === task) {
      geminiVoicesCategoryInflight.delete(cacheKey);
    }
  }
}

export async function fetchGeminiVoices(
  apiKey: string,
  options?: { fetchImpl?: typeof fetch; timeoutMs?: number },
): Promise<TtsVoiceOption[]> {
  const key = apiKey.trim();
  if (!key) return [];
  const keyHash = createHash('sha256').update(key).digest('hex').slice(0, 16);
  const fetchImpl = options?.fetchImpl ?? getFetcher();
  const timeoutMs = options?.timeoutMs ?? GEMINI_VOICES_FETCH_TIMEOUT_MS;

  const language = uiLocale() === 'en' ? 'en' : 'zh';
  const [customRes, prebuiltRes] = await Promise.allSettled([
    fetchGeminiVoicesCategory({
      apiKey: key,
      keyHash,
      kind: 'custom',
      baseQuery: 'type=prompted&type=replicated&page_size=50',
      fetchImpl,
      timeoutMs,
    }),
    fetchGeminiVoicesCategory({
      apiKey: key,
      keyHash,
      kind: language,
      baseQuery: language === 'en'
        ? 'type=prebuilt&language_code=en-US&language_code=en-GB&language_code=en&page_size=50'
        : 'type=prebuilt&language_code=cmn-CN&language_code=zh-CN&language_code=zh-Hans&language_code=zh-TW&language_code=zh&page_size=50',
      fetchImpl,
      timeoutMs,
    }),
  ]);

  const seen = new Set<string>();
  const result: TtsVoiceOption[] = [];
  // Cache service data, not the localized labels. Custom voices are shared
  // across languages and must reflect a live switch without another request.
  for (const [res, kind] of [[customRes, 'custom'], [prebuiltRes, language]] as const) {
    if (res.status !== 'fulfilled') continue;
    for (const item of res.value) {
      const v = mapGeminiVoiceItem(item, kind);
      if (!v || seen.has(v.id)) continue;
      seen.add(v.id);
      result.push(v);
    }
  }
  return result;
}

export async function listTtsVoicesAsync(
  provider?: TtsProvider,
  options?: {
    platform?: NodeJS.Platform;
    model?: string;
    apiKey?: string;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
  },
): Promise<TtsVoiceOption[]> {
  const saved = ttsSettings();
  const p = provider ?? saved.provider;
  const baseVoices = listTtsVoices(p, options?.platform ?? process.platform);
  if (p !== 'gemini') return baseVoices;

  const effectiveModel = (options?.model ?? saved.geminiModel).trim() || GEMINI_TTS_DEFAULT_MODEL;
  if (!isGeminiInteractionsTtsModel(effectiveModel)) {
    return baseVoices;
  }

  const key = options?.apiKey?.trim() || ttsKeyInfo({ ...saved, provider: 'gemini' }).key;
  if (!key) return baseVoices;

  try {
    const remote = await fetchGeminiVoices(key, {
      fetchImpl: options?.fetchImpl,
      timeoutMs: options?.timeoutMs,
    });
    if (remote.length === 0) return baseVoices;
    const merged: TtsVoiceOption[] = [];
    const seen = new Set<string>();
    for (const v of remote) {
      if (seen.has(v.id)) continue;
      seen.add(v.id);
      merged.push(v);
    }
    for (const v of baseVoices) {
      if (seen.has(v.id)) continue;
      seen.add(v.id);
      merged.push(v);
    }
    return merged;
  } catch {
    return baseVoices;
  }
}

export function activeVoiceForSettings(cfg: TtsSettings): string {
  switch (cfg.provider) {
    case 'gemini':
      return cfg.geminiVoice;
    case 'qwen':
      return cfg.qwenVoice;
    case 'openai':
      return cfg.openaiVoice;
    case 'system':
      return cfg.systemVoice;
  }
}

/**
 * Clean spoken teleprompter script before sending to TTS:
 * - Strips **bold** emphasis markers while keeping inner words
 * - Converts breath-pause slashes (" / ") into natural pauses instead of reading "斜杠"
 * - Turns paired acronym slashes ("ERP / WMS") into Chinese enumeration pauses ("ERP、WMS")
 * - Protects URLs and numeric ratios (e.g. 138/86)
 */
export function prepareScriptForTts(raw: string): string {
  const normalized = normalizeScriptText(raw || '');
  if (!normalized) return '';
  if (!/[\p{Script=Han}。，！？；：]/u.test(normalized)) return readableEnglishScript(normalized);

  const URL_RE = /https?:\/\/[^\s，。！？；：、）】》」"'`]+/g;
  const saved: string[] = [];
  const masked = normalized.replace(URL_RE, (m) => {
    const token = `\uE000${saved.length}\uE001`;
    saved.push(m);
    return token;
  });

  const cleaned = masked
    // Strip markdown bold markers while keeping the emphasized text
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    // Paired acronyms or short labels separated by slash ("ERP / WMS", "研发 / 运维") -> enumeration pause
    .replace(/([A-Za-z0-9\u4e00-\u9fff]{1,10})[ \t]*\/[ \t]*([A-Za-z\u4e00-\u9fff]{1,10})(?![0-9/])/g, (match, left, right) => {
      // Preserve numeric ratios like 138/86 or 24/7
      if (/^\d+$/.test(left) && /^\d+$/.test(right)) return match;
      // Preserve long breath pauses (handled below) when both sides are >= 4 Hanzi
      const leftHan = (left.match(/[\u4e00-\u9fff]/g) ?? []).length;
      const rightHan = (right.match(/[\u4e00-\u9fff]/g) ?? []).length;
      if (leftHan >= 4 && rightHan >= 4) return `${left}，${right}`;
      return `${left}、${right}`;
    })
    // Remaining standalone breath slashes -> natural comma pause
    .replace(/(?<![A-Za-z0-9:/])[ \t]*\/[ \t]*(?![A-Za-z0-9/])/g, '，')
    // Remove decorative brackets/quotes artifacts around empty space and collapse duplicate commas
    .replace(/[，,]{2,}/g, '，')
    .replace(/([。！？!?；;：:])[，,]+/g, '$1')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return cleaned.replace(/\uE000(\d+)\uE001/g, (_m, i) => saved[Number(i)] ?? '');
}

/**
 * Split long spoken text into natural paragraph/sentence segments within `maxChars`.
 */
export function splitTextForTts(text: string, maxChars = QWEN_MAX_SEGMENT_CHARS): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (!Number.isInteger(maxChars) || maxChars < 1) throw new RangeError('Invalid speech segment length');
  if (trimmed.length <= maxChars) return [trimmed];

  const segments: string[] = [];
  const paragraphs = trimmed.split(/\n+/).map((p) => p.trim()).filter(Boolean);
  let current = '';

  const pushCurrent = () => {
    if (current.trim()) {
      segments.push(current.trim());
      current = '';
    }
  };

  for (const para of paragraphs) {
    if (para.length <= maxChars) {
      if (current && current.length + 1 + para.length > maxChars) pushCurrent();
      current = current ? `${current}\n${para}` : para;
      continue;
    }
    // Keep the space between consecutive English sentences and leave decimal
    // points, URLs and in-word punctuation intact.
    pushCurrent();
    for (const sentence of splitSpeechSentences(para)) {
      const next = (current + sentence).trim();
      if (next.length <= maxChars) {
        current = next;
        continue;
      }
      pushCurrent();
      let rest = sentence.trim();
      while (rest.length > maxChars) {
        const window = rest.slice(0, maxChars);
        const comma = Math.max(window.lastIndexOf('，'), window.lastIndexOf(', '));
        const space = rest.lastIndexOf(' ', maxChars);
        const min = Math.floor(maxChars * 0.4);
        const cut = comma >= min ? comma + 1 : space > 0 ? space : maxChars;
        segments.push(rest.slice(0, cut).trim());
        rest = rest.slice(cut).trim();
      }
      current = rest;
    }
    pushCurrent();
  }
  pushCurrent();
  return segments;
}

/**
 * Wrap raw 16-bit little-endian PCM bytes into a standard RIFF WAV container
 * so HTMLAudioElement can play Gemini TTS (`audio/L16;codec=pcm;rate=24000`) directly.
 */
export function pcm16ToWav(pcm: Buffer, sampleRate = 24_000, channels = 1): Buffer {
  const bitsPerSample = 16;
  const byteRate = sampleRate * channels * (bitsPerSample / 8);
  const blockAlign = channels * (bitsPerSample / 8);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 4, 'ascii');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 4, 'ascii');
  header.write('fmt ', 12, 4, 'ascii');
  header.writeUInt32LE(16, 16); // PCM fmt chunk size
  header.writeUInt16LE(1, 20); // PCM format
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36, 4, 'ascii');
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

function extractWavPcmChunk(wav: Buffer): { sampleRate: number; channels: number; pcm: Buffer } | null {
  if (wav.length < 44 || wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') {
    return null;
  }
  let sampleRate = 24_000;
  let channels = 1;
  let fmtValid = false;
  let offset = 12;
  while (offset + 8 <= wav.length) {
    const id = wav.toString('ascii', offset, offset + 4);
    const size = wav.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;
    const bodyEnd = Math.min(wav.length, bodyStart + size);
    if (id === 'fmt ' && size >= 16) {
      const audioFormat = wav.readUInt16LE(bodyStart);
      channels = wav.readUInt16LE(bodyStart + 2);
      sampleRate = wav.readUInt32LE(bodyStart + 4);
      const bitsPerSample = wav.readUInt16LE(bodyStart + 14);
      if (audioFormat !== 1 || bitsPerSample !== 16) {
        return null;
      }
      fmtValid = true;
    } else if (id === 'data') {
      if (!fmtValid) return null;
      return { sampleRate, channels, pcm: wav.subarray(bodyStart, bodyEnd) };
    }
    offset = bodyStart + size + (size % 2);
  }
  return null;
}

export function concatWavBuffers(wavs: Buffer[]): Buffer {
  if (wavs.length === 0) return Buffer.alloc(0);
  if (wavs.length === 1) return wavs[0];
  const parsed = wavs.map(extractWavPcmChunk);
  if (parsed.some((p) => !p)) {
    throw new Error(tr('分段语音不是标准 16-bit PCM WAV 格式，无法安全拼接完整音频'));
  }
  const first = parsed[0]!;
  if (parsed.some((p) => p!.sampleRate !== first.sampleRate || p!.channels !== first.channels)) {
    throw new Error(tr('分段语音采样率或声道数不一致，无法拼接完整音频'));
  }
  // Insert a gentle 240ms silence pause between segments so stitched paragraphs breathe naturally
  const silenceBytes = Math.round(first.sampleRate * 0.24) * first.channels * 2;
  const silence = Buffer.alloc(silenceBytes);
  const chunks: Buffer[] = [];
  parsed.forEach((p, idx) => {
    if (idx > 0) chunks.push(silence);
    chunks.push(p!.pcm);
  });
  return pcm16ToWav(Buffer.concat(chunks), first.sampleRate, first.channels);
}

export function concatAudioSegments(
  segments: Array<{ buffer: Buffer; mimeType: string }>,
): { buffer: Buffer; mimeType: string } {
  if (segments.length === 0) throw new Error(tr('未生成有效语音片段'));
  if (segments.length === 1) return segments[0];
  const allMp3 = segments.every((s) => /audio\/(?:mpeg|mp3)/i.test(s.mimeType));
  if (allMp3) {
    return { buffer: Buffer.concat(segments.map((s) => s.buffer)), mimeType: 'audio/mpeg' };
  }
  return {
    buffer: concatWavBuffers(segments.map((s) => s.buffer)),
    mimeType: 'audio/wav',
  };
}

function getFetcher(): typeof fetch {
  return (net?.fetch ? net.fetch.bind(net) : globalThis.fetch) as typeof fetch;
}

function cacheDirPath(): string | null {
  if (process.env.TTS_CACHE_TEST_ROOT) {
    return process.env.TTS_CACHE_TEST_ROOT;
  }
  try {
    if (app && typeof app.getPath === 'function') {
      return path.join(app.getPath('userData'), 'tts-cache');
    }
  } catch {
    // Non-Electron test runtime
  }
  return null;
}

const memoryCache = new Map<string, { buffer: Buffer; mimeType: string }>();
let memoryCacheBytes = 0;
const inflightSyntheses = new Map<string, Promise<{ buffer: Buffer; mimeType: string }>>();

export function clearTtsMemoryCache(): void {
  memoryCache.clear();
  memoryCacheBytes = 0;
}

function putMemoryCache(hashKey: string, entry: { buffer: Buffer; mimeType: string }): void {
  const existing = memoryCache.get(hashKey);
  if (existing) {
    memoryCacheBytes -= existing.buffer.length;
    memoryCache.delete(hashKey);
  }
  memoryCache.set(hashKey, entry);
  memoryCacheBytes += entry.buffer.length;
  while (memoryCache.size > MEMORY_CACHE_MAX_ITEMS || (memoryCacheBytes > MEMORY_CACHE_MAX_BYTES && memoryCache.size > 1)) {
    const oldestKey = memoryCache.keys().next().value;
    if (!oldestKey) break;
    const oldest = memoryCache.get(oldestKey);
    if (oldest) memoryCacheBytes -= oldest.buffer.length;
    memoryCache.delete(oldestKey);
  }
}

export function cacheExtForMime(mimeType: string): string {
  const lower = (mimeType || '').toLowerCase();
  if (lower.includes('mpeg') || lower.includes('mp3')) return 'mp3';
  if (lower.includes('ogg')) return 'ogg';
  if (lower.includes('mp4') || lower.includes('m4a')) return 'm4a';
  if (lower.includes('flac')) return 'flac';
  return 'wav';
}

export function mimeForExt(ext: string): string {
  switch (ext.toLowerCase()) {
    case '.mp3':
      return 'audio/mpeg';
    case '.ogg':
      return 'audio/ogg';
    case '.m4a':
      return 'audio/mp4';
    case '.flac':
      return 'audio/flac';
    default:
      return 'audio/wav';
  }
}

async function readCachedAudio(hashKey: string): Promise<{ buffer: Buffer; mimeType: string } | null> {
  const mem = memoryCache.get(hashKey);
  if (mem) return mem;
  const dir = cacheDirPath();
  if (!dir) return null;
  for (const ext of ['.wav', '.mp3', '.ogg', '.m4a', '.flac']) {
    const filePath = path.join(dir, `${hashKey}${ext}`);
    try {
      const buf = await readFile(filePath);
      if (buf.length > 0) {
        const mimeType = mimeForExt(ext);
        putMemoryCache(hashKey, { buffer: buf, mimeType });
        return { buffer: buf, mimeType };
      }
    } catch {
      // Cache miss
    }
  }
  return null;
}

async function writeCachedAudio(hashKey: string, buffer: Buffer, mimeType: string): Promise<void> {
  putMemoryCache(hashKey, { buffer, mimeType });
  const dir = cacheDirPath();
  if (!dir) return;
  try {
    await mkdir(dir, { recursive: true });
    const ext = cacheExtForMime(mimeType);
    const target = path.join(dir, `${hashKey}.${ext}`);
    const tmp = `${target}.${process.pid}-${randomBytes(4).toString('hex')}.tmp`;
    try {
      await writeFile(tmp, buffer);
      await rename(tmp, target);
    } catch (err) {
      await unlink(tmp).catch(() => {});
      throw err;
    }
    void pruneCacheDir(dir);
  } catch {
    // Non-fatal cache write failure
  }
}

async function pruneCacheDir(dir: string): Promise<void> {
  try {
    const names = await readdir(dir);
    const entries: Array<{ full: string; size: number; mtimeMs: number }> = [];
    let total = 0;
    for (const name of names) {
      if (name.endsWith('.tmp')) continue;
      const full = path.join(dir, name);
      try {
        const st = await stat(full);
        if (!st.isFile()) continue;
        total += st.size;
        entries.push({ full, size: st.size, mtimeMs: st.mtimeMs });
      } catch {
        // skip
      }
    }
    if (total <= CACHE_MAX_BYTES) return;
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const item of entries) {
      if (total <= Math.floor(CACHE_MAX_BYTES * 0.75)) break;
      try {
        await unlink(item.full);
        total -= item.size;
      } catch {
        // skip
      }
    }
  } catch {
    // ignore
  }
}

async function withFetchTimeout<T>(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  consume: (res: Response, signal: AbortSignal) => Promise<T>,
  timeoutMs = TTS_FETCH_TIMEOUT_MS,
): Promise<T> {
  const effectiveMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.round(timeoutMs) : TTS_FETCH_TIMEOUT_MS;
  const controller = new AbortController();
  let timedOut = false;
  let res: Response | undefined;
  let rejectTimeout!: (err: Error) => void;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    rejectTimeout = reject;
  });
  const makeTimeoutError = () => new Error(ttsTimeoutMessage());
  const timer = setTimeout(() => {
    timedOut = true;
    const err = makeTimeoutError();
    controller.abort(err);
    rejectTimeout(err);
    void res?.body?.cancel().catch(() => {});
  }, effectiveMs);

  const raceTimeout = <R>(work: Promise<R>): Promise<R> => {
    work.catch(() => {});
    return Promise.race([work, timeoutPromise]);
  };

  try {
    res = await raceTimeout(fetchImpl(url, { ...init, signal: controller.signal }));
    return await raceTimeout(consume(res, controller.signal));
  } catch (err) {
    if (timedOut) throw makeTimeoutError();
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function parseErrorMessage(res: Response, signal?: AbortSignal): Promise<string> {
  const fallback = `${res.status} ${res.statusText}`.trim();
  try {
    const text = await res.text();
    if (!text) return fallback;
    try {
      const json = JSON.parse(text) as {
        error?: { message?: string } | string;
        message?: string;
        msg?: string;
      };
      if (typeof json.error === 'string' && json.error.trim()) return json.error.trim();
      if (typeof json.error === 'object' && json.error?.message) return json.error.message.trim();
      if (typeof json.message === 'string' && json.message.trim()) return json.message.trim();
      if (typeof json.msg === 'string' && json.msg.trim()) return json.msg.trim();
    } catch {
      return text.slice(0, 200).trim() || fallback;
    }
  } catch (err) {
    if (signal?.aborted) throw err;
    // ignore
  }
  return fallback;
}

export function isGeminiInteractionsTtsModel(modelId: string): boolean {
  const id = modelId.replace(/^models\//, '').trim().toLowerCase();
  if (!id) return true;
  // Legacy Gemini 2.x / 3.0 / 3.1 TTS models stay on :generateContent;
  // Gemini 3.8+ TTS models use the Interactions API (/v1beta/interactions).
  return !/^gemini-(?:2\.|3\.[01]\b)/.test(id);
}

export function isGeminiCustomVoiceId(voice: string): boolean {
  return /^(?:voice_|voicekey_)/i.test(voice.trim());
}

/**
 * Detect whether a script is Mandarin-Chinese-dominant so Gemini TTS can lock
 * `cmn-CN` instead of resampling cross-lingual accents across slides.
 * Keeps English talks with occasional Chinese proper nouns (e.g. "上海"), Japanese,
 * Korean, and non-Chinese scripts unset for automatic language detection.
 */
export function detectGeminiTtsLanguage(text: string): string | undefined {
  if (/[\u3040-\u30ff\uac00-\ud7af]/.test(text)) {
    return undefined;
  }
  const hanCount = (text.match(/[\u4e00-\u9fff]/g) ?? []).length;
  if (hanCount < 2) return undefined;
  const latinWordCount = (text.match(/[A-Za-z]+(?:['’-][A-Za-z]+)*/g) ?? []).length;
  if (hanCount > latinWordCount) return 'cmn-CN';
  return undefined;
}

function decodeGeminiAudioPayload(
  rawB64: string,
  rawMime = 'audio/wav',
  sampleRateHint?: number,
  channelsHint?: number,
): { buffer: Buffer; mimeType: string } {
  const rawBuf = Buffer.from(rawB64, 'base64');
  // Gemini 3.8 unary TTS returns complete RIFF WAVE (`audio/wav`) by default — never double-wrap it.
  if (rawBuf.length >= 12 && rawBuf.toString('ascii', 0, 4) === 'RIFF' && rawBuf.toString('ascii', 8, 12) === 'WAVE') {
    return { buffer: rawBuf, mimeType: 'audio/wav' };
  }
  // Legacy Gemini TTS or explicit audio/l16 returns headerless 16-bit signed LE PCM.
  if (/audio\/(?:l16|pcm)/i.test(rawMime)) {
    const rateMatch = rawMime.match(/rate=(\d+)/i);
    const parsedRate = rateMatch ? Number(rateMatch[1]) : sampleRateHint;
    const sampleRate = parsedRate && Number.isFinite(parsedRate) && parsedRate > 0 ? parsedRate : 24_000;
    const channels = channelsHint && Number.isFinite(channelsHint) && channelsHint > 0 ? channelsHint : 1;
    return { buffer: pcm16ToWav(rawBuf, sampleRate, channels), mimeType: 'audio/wav' };
  }
  return { buffer: rawBuf, mimeType: sniffAudioMimeType(rawBuf, rawMime, 'audio/wav') };
}

interface GeminiInteractionsAudioBlock {
  type?: string;
  data?: string;
  mime_type?: string;
  mimeType?: string;
  sample_rate?: number;
  sampleRate?: number;
  channels?: number;
}

interface GeminiInteractionsResponse {
  steps?: Array<{
    type?: string;
    content?: GeminiInteractionsAudioBlock[];
    error?: { message?: string };
  }>;
  outputs?: GeminiInteractionsAudioBlock[];
  error?: { message?: string };
}

async function synthesizeViaGeminiInteractions(params: {
  text: string;
  modelId: string;
  voiceId: string;
  language?: string;
  apiKey: string;
  fetchImpl: typeof fetch;
  timeoutMs?: number;
}): Promise<{ buffer: Buffer; mimeType: string }> {
  const url = `${GEMINI_API_BASE}/v1beta/interactions`;
  const customVoice = isGeminiCustomVoiceId(params.voiceId);

  const postOnce = async (language?: string): Promise<GeminiInteractionsResponse> => {
    const speechEntry: Record<string, string> = { voice: params.voiceId };
    if (language) speechEntry.language = language;

    const textBlock: Record<string, unknown> = {
      type: 'text',
      text: params.text,
    };
    if (!customVoice) {
      textBlock.annotations = [
        {
          type: 'speech_metadata',
          style: GEMINI_TTS_BASELINE_STYLE,
        },
      ];
    }

    const body = {
      model: params.modelId,
      store: false,
      input: [
        {
          type: 'user_input',
          content: [textBlock],
        },
      ],
      response_format: { type: 'audio' },
      generation_config: {
        speech_config: [speechEntry],
      },
    };

    return await withFetchTimeout(
      params.fetchImpl,
      url,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': params.apiKey,
          'Api-Revision': GEMINI_INTERACTIONS_API_REVISION,
        },
        body: JSON.stringify(body),
      },
      async (res, signal) => {
        if (!res.ok) {
          const detail = await parseErrorMessage(res, signal);
          const err = new Error(tr('Gemini TTS 请求失败：{0}', detail)) as Error & { httpStatus?: number; rawDetail?: string };
          err.httpStatus = res.status;
          err.rawDetail = detail;
          throw err;
        }
        return (await res.json()) as GeminiInteractionsResponse;
      },
      params.timeoutMs,
    );
  };

  let json: GeminiInteractionsResponse;
  try {
    json = await postOnce(params.language);
  } catch (err) {
    const e = err as Error & { httpStatus?: number; rawDetail?: string };
    // Defensive retry without `language` if an endpoint rejects the BCP-47 tag with HTTP 400
    if (params.language && e.httpStatus === 400 && /language|cmn-cn|speech_config/i.test(e.rawDetail || e.message)) {
      json = await postOnce(undefined);
    } else {
      throw err;
    }
  }

  if (json.error?.message) {
    throw new Error(tr('Gemini TTS 请求失败：{0}', json.error.message));
  }
  const steps = Array.isArray(json.steps) ? json.steps : [];
  const stepError = steps.find((s) => s.error?.message)?.error?.message;
  if (stepError) {
    throw new Error(tr('Gemini TTS 请求失败：{0}', stepError));
  }

  let audioBlock: GeminiInteractionsAudioBlock | undefined;
  for (const step of steps) {
    if (step.type && step.type !== 'model_output') continue;
    for (const item of step.content ?? []) {
      if (item.type === 'audio' && item.data) {
        audioBlock = item;
      }
    }
  }
  if (!audioBlock && Array.isArray(json.outputs)) {
    for (const item of json.outputs) {
      if (item.type === 'audio' && item.data) {
        audioBlock = item;
      }
    }
  }
  if (!audioBlock?.data) {
    throw new Error(tr('Gemini TTS 未返回音频数据，请确认所选模型支持语音合成（如 {0}）', GEMINI_TTS_DEFAULT_MODEL));
  }

  const rawMime = audioBlock.mime_type ?? audioBlock.mimeType ?? 'audio/wav';
  const sampleRate = audioBlock.sample_rate ?? audioBlock.sampleRate;
  return decodeGeminiAudioPayload(audioBlock.data, rawMime, sampleRate, audioBlock.channels);
}

async function synthesizeViaGeminiGenerateContent(params: {
  text: string;
  modelId: string;
  voiceId: string;
  language?: string;
  apiKey: string;
  fetchImpl: typeof fetch;
  timeoutMs?: number;
}): Promise<{ buffer: Buffer; mimeType: string }> {
  if (isGeminiCustomVoiceId(params.voiceId)) {
    throw new Error(
      tr('旧版模型 {0} 不支持自定义音色（{1}），请切换到 {2} 或改选预置音色', params.modelId, params.voiceId, GEMINI_TTS_DEFAULT_MODEL),
    );
  }
  const url = `${GEMINI_API_BASE}/v1beta/models/${encodeURIComponent(params.modelId)}:generateContent`;

  // Pass ONLY the verbatim cleaned script text — Gemini TTS models read the user text literally,
  // so prepending style instructions inside `parts[].text` causes the model to speak the prompt aloud.
  const voiceConfig = { prebuiltVoiceConfig: { voiceName: params.voiceId } };

  const speechConfig: Record<string, unknown> = { voiceConfig };
  if (params.language) {
    speechConfig.languageCode = params.language;
  }

  const body = {
    contents: [{ role: 'user', parts: [{ text: params.text }] }],
    generationConfig: {
      responseModalities: ['AUDIO'],
      speechConfig,
    },
  };

  const json = await withFetchTimeout(
    params.fetchImpl,
    url,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': params.apiKey,
      },
      body: JSON.stringify(body),
    },
    async (res, signal) => {
      if (!res.ok) {
        throw new Error(tr('Gemini TTS 请求失败：{0}', await parseErrorMessage(res, signal)));
      }
      return (await res.json()) as {
        candidates?: Array<{
          content?: {
            parts?: Array<{
              inlineData?: { mimeType?: string; data?: string };
              inline_data?: { mime_type?: string; data?: string };
            }>;
          };
        }>;
      };
    },
    params.timeoutMs,
  );
  const parts = json.candidates?.[0]?.content?.parts ?? [];
  const audioPart = parts.find((p) => p.inlineData?.data || p.inline_data?.data);
  const inline = audioPart?.inlineData ?? audioPart?.inline_data;
  const rawB64 = inline?.data;
  if (!rawB64) {
    throw new Error(tr('Gemini TTS 未返回音频数据，请确认所选模型支持语音合成（如 {0}）', GEMINI_TTS_DEFAULT_MODEL));
  }

  const rawMime =
    ('mimeType' in inline! ? inline.mimeType : undefined) ??
    ('mime_type' in inline! ? inline.mime_type : undefined) ??
    'audio/L16;codec=pcm;rate=24000';
  return decodeGeminiAudioPayload(rawB64, rawMime);
}

async function synthesizeViaGemini(params: {
  text: string;
  model: string;
  voice: string;
  apiKey: string;
  fetchImpl: typeof fetch;
  timeoutMs?: number;
}): Promise<{ buffer: Buffer; mimeType: string }> {
  if (!params.apiKey) {
    throw new Error(tr('还没有配置 Gemini API Key，请先到「设置 → 语音试听」或「模型服务」填写'));
  }
  const modelId = params.model.replace(/^models\//, '').trim() || GEMINI_TTS_DEFAULT_MODEL;
  const voiceId = params.voice.trim() || 'Kore';
  const language = detectGeminiTtsLanguage(params.text);

  if (isGeminiInteractionsTtsModel(modelId)) {
    return synthesizeViaGeminiInteractions({
      text: params.text,
      modelId,
      voiceId,
      language,
      apiKey: params.apiKey,
      fetchImpl: params.fetchImpl,
      timeoutMs: params.timeoutMs,
    });
  }
  return synthesizeViaGeminiGenerateContent({
    text: params.text,
    modelId,
    voiceId,
    language,
    apiKey: params.apiKey,
    fetchImpl: params.fetchImpl,
    timeoutMs: params.timeoutMs,
  });
}

function normalizeQwenTtsEndpoint(baseUrl: string): string {
  const trimmed = (baseUrl || 'https://dashscope.aliyuncs.com').trim().replace(/\/+$/, '');
  if (trimmed.includes('/api/v1/services/aigc/multimodal-generation/generation')) {
    return trimmed;
  }
  try {
    const u = new URL(trimmed);
    return `${u.protocol}//${u.host}/api/v1/services/aigc/multimodal-generation/generation`;
  } catch {
    return 'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation';
  }
}

// The language of a script can differ from the interface language. Leave
// mixed or ambiguous text to the provider, including other Latin languages.
function qwenSpeechLanguage(text: string): 'Chinese' | 'English' | 'Auto' {
  if (/[\u3040-\u30ff\uac00-\ud7af]/.test(text)) return 'Auto';
  if (/\p{Script=Han}/u.test(text)) return /[A-Za-z]/.test(text) ? 'Auto' : 'Chinese';
  return /\b(?:the|this|that|for|and|our|we|your|you|hello|welcome|today|thank|is|are|will|with|from)\b/i.test(text)
    ? 'English'
    : 'Auto';
}

async function synthesizeQwenSegment(params: {
  text: string;
  baseUrl: string;
  model: string;
  voice: string;
  apiKey: string;
  fetchImpl: typeof fetch;
  timeoutMs?: number;
}): Promise<{ buffer: Buffer; mimeType: string }> {
  const url = normalizeQwenTtsEndpoint(params.baseUrl);
  const json = await withFetchTimeout(
    params.fetchImpl,
    url,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${params.apiKey}`,
      },
      body: JSON.stringify({
        model: params.model || 'qwen3-tts-flash',
        input: {
          text: params.text,
          voice: params.voice || 'Cherry',
          language_type: qwenSpeechLanguage(params.text),
        },
      }),
    },
    async (res, signal) => {
      if (!res.ok) {
        throw new Error(tr('阿里云百炼 TTS 请求失败：{0}', await parseErrorMessage(res, signal)));
      }
      return (await res.json()) as {
        code?: string;
        message?: string;
        output?: {
          audio?: {
            url?: string;
            data?: string;
          };
        };
      };
    },
    params.timeoutMs,
  );
  if (json.code && json.message) {
    throw new Error(tr('阿里云百炼 TTS 错误（{0}）：{1}', json.code, json.message));
  }
  const audio = json.output?.audio;
  if (audio?.data) {
    const buf = Buffer.from(audio.data, 'base64');
    const isWav = buf.length >= 4 && buf.toString('ascii', 0, 4) === 'RIFF';
    return { buffer: isWav ? buf : pcm16ToWav(buf, 24_000, 1), mimeType: 'audio/wav' };
  }
  if (audio?.url) {
    if (!/^https?:\/\//i.test(audio.url.trim())) {
      throw new Error(tr('百炼返回的音频地址协议不受支持（仅允许 http/https）'));
    }
    return await withFetchTimeout(
      params.fetchImpl,
      audio.url.trim(),
      { method: 'GET' },
      async (audioRes, signal) => {
        if (!audioRes.ok) {
          void audioRes.body?.cancel().catch(() => {});
          throw new Error(tr('下载百炼语音文件失败：{0}', audioRes.status));
        }
        const buffer = await readAudioBufferWithLimit(audioRes, MAX_TTS_DOWNLOAD_BYTES, signal);
        const mimeType = sniffAudioMimeType(buffer, audioRes.headers.get('content-type') || '', 'audio/wav');
        return { buffer, mimeType };
      },
      params.timeoutMs,
    );
  }
  throw new Error(tr('阿里云百炼 TTS 未返回音频链接或数据，请检查模型名与音色配置'));
}

async function synthesizeViaQwen(params: {
  text: string;
  baseUrl: string;
  model: string;
  voice: string;
  apiKey: string;
  fetchImpl: typeof fetch;
  timeoutMs?: number;
}): Promise<{ buffer: Buffer; mimeType: string }> {
  if (!params.apiKey && !isLocalEndpoint(params.baseUrl)) {
    throw new Error(tr('还没有配置阿里云百炼 API Key，请先到「设置 → 语音试听」填写（或留空自动复用已保存的百炼 Key）'));
  }
  const segments = splitTextForTts(params.text, QWEN_MAX_SEGMENT_CHARS);
  const results: Array<{ buffer: Buffer; mimeType: string }> = [];
  for (const seg of segments) {
    results.push(
      await synthesizeQwenSegment({
        ...params,
        text: seg,
      }),
    );
  }
  if (results.length === 1) return results[0];
  return concatAudioSegments(results);
}

async function synthesizeOpenAiSegment(params: {
  text: string;
  url: string;
  headers: Record<string, string>;
  model: string;
  voice: string;
  fetchImpl: typeof fetch;
  timeoutMs?: number;
}): Promise<{ buffer: Buffer; mimeType: string }> {
  return await withFetchTimeout(
    params.fetchImpl,
    params.url,
    {
      method: 'POST',
      headers: params.headers,
      body: JSON.stringify({
        model: params.model || 'gpt-4o-mini-tts',
        input: params.text,
        voice: params.voice || 'coral',
        response_format: 'mp3',
      }),
    },
    async (res, signal) => {
      if (!res.ok) {
        throw new Error(tr('TTS 接口请求失败：{0}', await parseErrorMessage(res, signal)));
      }
      const ct = (res.headers.get('content-type') || 'audio/mpeg').split(';')[0].trim();
      if (ct.includes('json') || ct.includes('text/')) {
        throw new Error(tr('TTS 接口返回非音频内容：{0}', await parseErrorMessage(res, signal)));
      }
      const buffer = await readAudioBufferWithLimit(res, MAX_TTS_DOWNLOAD_BYTES, signal);
      if (buffer.length < 64) {
        throw new Error(tr('TTS 接口返回的音频为空'));
      }
      return { buffer, mimeType: sniffAudioMimeType(buffer, ct, 'audio/mpeg') };
    },
    params.timeoutMs,
  );
}

async function synthesizeViaOpenAi(params: {
  text: string;
  baseUrl: string;
  model: string;
  voice: string;
  apiKey: string;
  fetchImpl: typeof fetch;
  timeoutMs?: number;
}): Promise<{ buffer: Buffer; mimeType: string }> {
  const base = (params.baseUrl || 'https://api.openai.com/v1').trim().replace(/\/+$/, '');
  if (!params.apiKey && !isLocalEndpoint(base)) {
    throw new Error(tr('还没有配置 OpenAI 兼容 TTS API Key，请先到「设置 → 语音试听」填写'));
  }
  const url = base.endsWith('/audio/speech') ? base : `${base}/audio/speech`;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (params.apiKey) {
    headers.Authorization = `Bearer ${params.apiKey}`;
  }
  const segments = splitTextForTts(params.text, OPENAI_MAX_SEGMENT_CHARS);
  const results: Array<{ buffer: Buffer; mimeType: string }> = [];
  for (const seg of segments) {
    results.push(
      await synthesizeOpenAiSegment({
        text: seg,
        url,
        headers,
        model: params.model,
        voice: params.voice,
        fetchImpl: params.fetchImpl,
        timeoutMs: params.timeoutMs,
      }),
    );
  }
  if (results.length === 1) return results[0];
  return concatAudioSegments(results);
}

export function validateWindowsSapiVoice(voice: string): string {
  const trimmed = voice.trim();
  if (!trimmed) return '';
  if (/^-/.test(trimmed)) {
    throw new Error(tr('无效的系统音色名称（不能以 "-" 开头）'));
  }
  if (trimmed.length > 120 || !/^[\p{L}\p{N} ._-]+$/u.test(trimmed)) {
    throw new Error(tr('无效的系统音色名称（仅允许字母、数字、中文、空格与 . _ -）'));
  }
  return trimmed;
}

// PowerShell treats ASCII `'` and Unicode curly/low single quotes (U+2018..U+201B) as string delimiters.
const POWERSHELL_SINGLE_QUOTE_RE = /['\u2018\u2019\u201a\u201b]/g;

export const WINDOWS_SAPI_ENV_KEYS = {
  textPath: 'AURO_TTS_TEXT_PATH',
  wavPath: 'AURO_TTS_WAV_PATH',
  voice: 'AURO_TTS_VOICE',
} as const;

export function escapePowerShellSingleQuoted(value: string): string {
  if (/[\r\n\0]/.test(value)) {
    throw new Error(tr('无效的路径参数（包含换行或空字符）'));
  }
  return `'${value.replace(POWERSHELL_SINGLE_QUOTE_RE, '$&$&')}'`;
}

/**
 * Build an environment-variable-driven PowerShell invocation for offline Windows SAPI synthesis.
 * File paths and voice name are passed strictly via `$env:AURO_TTS_*` so neither ASCII nor Unicode
 * curly single quotes in Windows paths can ever break out of PowerShell string literals.
 */
export function buildWindowsSapiEnvInvocation(params: {
  textFilePath: string;
  outputWavPath: string;
  voice?: string;
}): { script: string; env: Record<string, string> } {
  if (/[\r\n\0]/.test(params.textFilePath) || /[\r\n\0]/.test(params.outputWavPath)) {
    throw new Error(tr('无效的路径参数（包含换行或空字符）'));
  }
  const safeVoice = validateWindowsSapiVoice(params.voice ?? '');
  const lines = [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.Speech',
    '$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer',
    'try {',
    `  $textPath = $env:${WINDOWS_SAPI_ENV_KEYS.textPath}`,
    `  $wavPath = $env:${WINDOWS_SAPI_ENV_KEYS.wavPath}`,
    '  if ([string]::IsNullOrWhiteSpace($textPath) -or [string]::IsNullOrWhiteSpace($wavPath)) {',
    "    throw 'Missing TTS file path environment variable'",
    '  }',
    '  $text = [System.IO.File]::ReadAllText($textPath, [System.Text.Encoding]::UTF8)',
  ];
  if (safeVoice) {
    lines.push(`  $synth.SelectVoice($env:${WINDOWS_SAPI_ENV_KEYS.voice})`);
  }
  lines.push(
    '  $synth.SetOutputToWaveFile($wavPath)',
    '  $synth.Speak($text)',
    '} finally {',
    '  $synth.Dispose()',
    '}',
  );
  return {
    script: lines.join('\n'),
    env: {
      [WINDOWS_SAPI_ENV_KEYS.textPath]: params.textFilePath,
      [WINDOWS_SAPI_ENV_KEYS.wavPath]: params.outputWavPath,
      [WINDOWS_SAPI_ENV_KEYS.voice]: safeVoice,
    },
  };
}

/**
 * Build a safe PowerShell script for offline Windows SAPI synthesis.
 * Reads spoken text exclusively from a UTF-8 temp file so user text can never inject PowerShell code,
 * escapes single quotes (including Unicode curly single quotes) in paths, and strictly validates optional voice names.
 */
export function buildWindowsSapiScript(params: {
  textFilePath: string;
  outputWavPath: string;
  voice?: string;
}): string {
  const safeVoice = validateWindowsSapiVoice(params.voice ?? '');
  const quotedTxt = escapePowerShellSingleQuoted(params.textFilePath);
  const quotedWav = escapePowerShellSingleQuoted(params.outputWavPath);
  const lines = [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.Speech',
    '$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer',
    'try {',
    `  $text = [System.IO.File]::ReadAllText(${quotedTxt}, [System.Text.Encoding]::UTF8)`,
  ];
  if (safeVoice) {
    lines.push(`  $synth.SelectVoice(${escapePowerShellSingleQuoted(safeVoice)})`);
  }
  lines.push(
    `  $synth.SetOutputToWaveFile(${quotedWav})`,
    '  $synth.Speak($text)',
    '} finally {',
    '  $synth.Dispose()',
    '}',
  );
  return lines.join('\n');
}

export async function synthesizeViaWindowsSapi(
  params: {
    text: string;
    voice: string;
  },
  options?: {
    execFileImpl?: (
      file: string,
      args: string[],
      opts: { timeout: number; windowsHide: boolean; env: NodeJS.ProcessEnv },
    ) => Promise<unknown>;
    tempDir?: string;
  },
): Promise<{ buffer: Buffer; mimeType: string }> {
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const baseTmp = options?.tempDir ?? tmpdir();
  const txtPath = path.join(baseTmp, `auro-tts-${stamp}.txt`);
  const wavPath = path.join(baseTmp, `auro-tts-${stamp}.wav`);
  try {
    const { script, env } = buildWindowsSapiEnvInvocation({
      textFilePath: txtPath,
      outputWavPath: wavPath,
      voice: params.voice,
    });
    await writeFile(txtPath, params.text, 'utf8');
    const encodedCommand = Buffer.from(script, 'utf16le').toString('base64');
    const execImpl = options?.execFileImpl ?? ((file, args, opts) => execFileAsync(file, args, opts));
    await execImpl(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodedCommand],
      { timeout: 30_000, windowsHide: true, env: { ...process.env, ...env } },
    );
    const buffer = await readFile(wavPath);
    if (buffer.length < 44) {
      throw new Error(tr('Windows 系统语音生成结果为空'));
    }
    return { buffer, mimeType: 'audio/wav' };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(tr('Windows 系统语音合成失败：{0}', msg));
  } finally {
    await unlink(txtPath).catch(() => {});
    await unlink(wavPath).catch(() => {});
  }
}

async function synthesizeViaSystemSay(params: {
  text: string;
  voice: string;
}): Promise<{ buffer: Buffer; mimeType: string }> {
  if (process.platform === 'win32') {
    return synthesizeViaWindowsSapi(params);
  }
  if (process.platform !== 'darwin') {
    throw new Error(tr('离线系统语音目前仅支持 macOS 和 Windows，请切换到云端 TTS API'));
  }
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const txtPath = path.join(tmpdir(), `auro-tts-${stamp}.txt`);
  const wavPath = path.join(tmpdir(), `auro-tts-${stamp}.wav`);
  try {
    await writeFile(txtPath, params.text, 'utf8');
    const args: string[] = [];
    const safeVoice = params.voice.trim();
    if (safeVoice) {
      if (/^-/.test(safeVoice)) {
        throw new Error(tr('无效的系统音色名称（不能以 "-" 开头）'));
      }
      args.push('-v', safeVoice);
    }
    args.push('-o', wavPath, '--data-format=LEI16@22050', '-f', txtPath);
    await execFileAsync('/usr/bin/say', args, { timeout: 30_000 });
    const buffer = await readFile(wavPath);
    if (buffer.length < 44) {
      throw new Error(tr('macOS 系统语音生成结果为空'));
    }
    return { buffer, mimeType: 'audio/wav' };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(tr('macOS 系统语音合成失败：{0}', msg));
  } finally {
    await unlink(txtPath).catch(() => {});
    await unlink(wavPath).catch(() => {});
  }
}

export async function synthesizeScriptSpeech(
  req: TtsSynthesizeRequest,
  options?: { fetchImpl?: typeof fetch; skipCache?: boolean; timeoutMs?: number },
): Promise<TtsSynthesizeResult> {
  const cleanedText = prepareScriptForTts(req.text || '');
  if (!cleanedText) {
    throw new Error(tr('当前页没有可朗读的口播内容'));
  }

  const saved = ttsSettings();
  const provider: TtsProvider = req.provider ?? saved.provider;
  const effectiveCfg: TtsSettings = {
    ...saved,
    provider,
    ...(provider === 'gemini' && req.model ? { geminiModel: req.model.trim() } : {}),
    ...(provider === 'qwen' && req.baseUrl ? { qwenBaseUrl: req.baseUrl.trim() } : {}),
    ...(provider === 'qwen' && req.model ? { qwenModel: req.model.trim() } : {}),
    ...(provider === 'openai' && req.baseUrl ? { openaiBaseUrl: req.baseUrl.trim() } : {}),
    ...(provider === 'openai' && req.model ? { openaiModel: req.model.trim() } : {}),
  };

  const voice = (req.voice !== undefined ? req.voice : activeVoiceForSettings(effectiveCfg)).trim();
  const apiKey = req.apiKey?.trim() || ttsKeyInfo(effectiveCfg).key;
  const endpointId =
    provider === 'gemini'
      ? effectiveCfg.geminiModel
      : provider === 'qwen'
        ? `${effectiveCfg.qwenBaseUrl}|${effectiveCfg.qwenModel}`
        : provider === 'openai'
          ? `${effectiveCfg.openaiBaseUrl}|${effectiveCfg.openaiModel}`
          : process.platform === 'win32'
            ? 'win-sapi'
            : 'macos-say';

  const cacheVersion = provider === 'gemini' || provider === 'qwen' ? 'v3' : 'v2';
  const hashKey = createHash('sha256')
    .update(`${cacheVersion}|${provider}|${endpointId}|${voice}|${cleanedText}`)
    .digest('hex')
    .slice(0, 32);

  if (!options?.skipCache) {
    const hit = await readCachedAudio(hashKey);
    if (hit) {
      return {
        audioDataUrl: `data:${hit.mimeType};base64,${hit.buffer.toString('base64')}`,
        mimeType: hit.mimeType,
        provider,
        voice,
        cached: true,
        cleanedText,
      };
    }
  }

  const fetchImpl = options?.fetchImpl ?? getFetcher();
  const timeoutMs = options?.timeoutMs;
  const runSynthesis = async (): Promise<{ buffer: Buffer; mimeType: string }> => {
    if (provider === 'gemini') {
      return synthesizeViaGemini({
        text: cleanedText,
        model: effectiveCfg.geminiModel,
        voice: voice || 'Kore',
        apiKey,
        fetchImpl,
        timeoutMs,
      });
    }
    if (provider === 'qwen') {
      return synthesizeViaQwen({
        text: cleanedText,
        baseUrl: effectiveCfg.qwenBaseUrl,
        model: effectiveCfg.qwenModel,
        voice: voice || 'Cherry',
        apiKey,
        fetchImpl,
        timeoutMs,
      });
    }
    if (provider === 'openai') {
      return synthesizeViaOpenAi({
        text: cleanedText,
        baseUrl: effectiveCfg.openaiBaseUrl,
        model: effectiveCfg.openaiModel,
        voice: voice || 'coral',
        apiKey,
        fetchImpl,
        timeoutMs,
      });
    }
    return synthesizeViaSystemSay({
      text: cleanedText,
      voice,
    });
  };

  let synthesized: { buffer: Buffer; mimeType: string };
  let dedupedInflight = false;
  if (!options?.skipCache && inflightSyntheses.has(hashKey)) {
    dedupedInflight = true;
    synthesized = await inflightSyntheses.get(hashKey)!;
  } else {
    const task = runSynthesis();
    if (!options?.skipCache) {
      inflightSyntheses.set(hashKey, task);
    }
    try {
      synthesized = await task;
      await writeCachedAudio(hashKey, synthesized.buffer, synthesized.mimeType);
    } finally {
      if (!options?.skipCache && inflightSyntheses.get(hashKey) === task) {
        inflightSyntheses.delete(hashKey);
      }
    }
  }

  return {
    audioDataUrl: `data:${synthesized.mimeType};base64,${synthesized.buffer.toString('base64')}`,
    mimeType: synthesized.mimeType,
    provider,
    voice,
    cached: dedupedInflight,
    cleanedText,
  };
}

export async function testTtsChannel(override?: {
  provider?: TtsProvider;
  model?: string;
  baseUrl?: string;
  voice?: string;
  apiKey?: string;
}): Promise<TtsTestResult> {
  try {
    const res = await synthesizeScriptSpeech(
      {
        text: tr('你好，这是口播稿试听语音测试，当前通道连接正常。'),
        provider: override?.provider,
        model: override?.model,
        baseUrl: override?.baseUrl,
        voice: override?.voice,
        apiKey: override?.apiKey,
      },
      { skipCache: true },
    );
    const providerLabel =
      res.provider === 'gemini'
        ? 'Gemini TTS'
        : res.provider === 'qwen'
          ? tr('阿里云百炼 Qwen-TTS')
          : res.provider === 'openai'
            ? tr('OpenAI 兼容 TTS')
            : process.platform === 'win32'
              ? tr('Windows 系统语音')
              : tr('macOS 系统语音');
    return {
      ok: true,
      detail: tr('{0}（{1}）试听合成成功', providerLabel, res.voice || tr('默认音色')),
      audioDataUrl: res.audioDataUrl,
    };
  } catch (err) {
    return {
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}
