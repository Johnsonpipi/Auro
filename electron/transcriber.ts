import { tr } from './i18n';
import { net } from 'electron';
import { generateJson } from './gemini';
import { readResponseTextWithSignal } from './llm';
import { isLocalEndpoint } from './llm-json';
import { coachSettings, openaiApiKey, qwenApiKey } from './settings';
import { CoachSettings } from './types';

// Speech clip → text, through whichever service the settings name.

export interface TranscribeHints {
  terms: string[]; // names and numbers likely to come up: the slide's facts plus the user's hotwords
  previous: string; // the line before, so a sentence cut in two still reads on
}

export class TranscribeError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export function hotwordList(settings: CoachSettings = coachSettings()): string[] {
  return settings.hotwords
    .split(/[\n,，、;；]+/)
    .map((w) => w.trim())
    .filter(Boolean);
}

export const DEFAULT_TRANSCRIBE_TIMEOUT_MS = 45_000;

export interface TranscribeOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

function makeAbortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason;
  return Object.assign(new Error('Aborted'), { name: 'AbortError' });
}

function resolveFetch(fetchImpl?: typeof fetch): typeof fetch {
  return fetchImpl ?? ((net?.fetch ? net.fetch.bind(net) : globalThis.fetch) as typeof fetch);
}

function normalizeTranscribeOptions(signalOrOpts?: AbortSignal | TranscribeOptions): TranscribeOptions {
  if (!signalOrOpts) return {};
  if (typeof (signalOrOpts as AbortSignal).aborted === 'boolean' && typeof (signalOrOpts as AbortSignal).addEventListener === 'function') {
    return { signal: signalOrOpts as AbortSignal };
  }
  return signalOrOpts as TranscribeOptions;
}

export async function transcribe(
  wav: Buffer,
  hints: TranscribeHints,
  settings: CoachSettings = coachSettings(),
  signalOrOpts?: AbortSignal | TranscribeOptions,
): Promise<string> {
  const opts = normalizeTranscribeOptions(signalOrOpts);
  if (opts.signal?.aborted) {
    throw makeAbortError(opts.signal);
  }
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TRANSCRIBE_TIMEOUT_MS;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const effectiveSignal = opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal;

  let text: string;
  try {
    text =
      settings.provider === 'openai'
        ? await viaOpenAi(wav, hints, settings, effectiveSignal, opts.fetchImpl)
        : settings.provider === 'qwen'
          ? await viaQwen(wav, hints, settings, effectiveSignal, opts.fetchImpl)
          : await viaGemini(wav, hints, settings, effectiveSignal, opts.fetchImpl);
  } catch (err) {
    if (timeoutSignal.aborted && !opts.signal?.aborted) {
      throw new TranscribeError(tr('转写请求超时'), 408);
    }
    throw err;
  }
  return cleanup(text);
}

// Recognisers sometimes answer silence with a stock phrase; those never reach the transcript.
const FILLER = /^(谢谢(大家)?(观看|收看)?[。！!]?|字幕由.*|请不吝点赞.*|（?无声）?|\[?(music|音乐|silence|静音)\]?|嗯[。]?)$/i;

function cleanup(text: string): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return FILLER.test(t) ? '' : t;
}

const LANGUAGE_NAMES: Record<string, string> = { zh: '简体中文', en: '英文', ja: '日文' };

async function viaGemini(
  wav: Buffer,
  hints: TranscribeHints,
  settings: CoachSettings,
  signal: AbortSignal,
  fetchImpl?: typeof fetch,
): Promise<string> {
  const language = settings.language === 'auto' ? '原语言（中文一律用简体）' : (LANGUAGE_NAMES[settings.language] ?? settings.language);
  const system = `你是会议速记员。把音频里的讲话逐字转写成${language}，加上标点。
- 只写真正说出来的话，不要总结、不要补全、不要翻译。
- 数字按说话人的意思写成阿拉伯数字（例如"百分之三十"写成"30%"）。
- 下面给的词表只用来写对同音字和专有名词的写法。数字、数量一律按实际听到的写，哪怕和词表里的不一样——说错了也要照实记下来。
- 没有人声、只有噪音或听不清时，text 返回空字符串。`;
  const context = [
    hints.terms.length ? `词表（只用于写对名词，不要用它改数字）：${hints.terms.slice(0, 40).join('、')}` : '',
    hints.previous ? `上一句（只作参考，不要重复写进结果）：${hints.previous.slice(-120)}` : '',
  ]
    .filter(Boolean)
    .join('\n');
  const parts = [{ inlineData: { mimeType: 'audio/wav', data: wav.toString('base64') } }, { text: context || '请转写。' }];
  const schema = { type: 'OBJECT', properties: { text: { type: 'STRING' } }, required: ['text'] };
  const out = await generateJson<{ text?: string }>(settings.geminiModel, system, parts, schema, {
    fast: true,
    signal,
    ...(fetchImpl ? { fetchImpl } : {}),
  });
  return typeof out?.text === 'string' ? out.text : '';
}

// OpenAI's /audio/transcriptions, which most hosted and local speech services copy.
async function viaOpenAi(
  wav: Buffer,
  hints: TranscribeHints,
  settings: CoachSettings,
  signal: AbortSignal,
  fetchImpl?: typeof fetch,
): Promise<string> {
  const key = openaiApiKey();
  const local = isLocalEndpoint(settings.openaiBaseUrl);
  if (!key && !local) throw new TranscribeError(tr('还没有填转写服务的 API Key，到「语音与陪讲」里填写'), 0);

  // Whisper-style models take a short prompt of expected words and the text so far.
  const prompt = [hints.terms.slice(0, 30).join('、'), hints.previous.slice(-100)].filter(Boolean).join('。').slice(0, 400);
  const fields: Record<string, string> = { model: settings.openaiModel };
  if (settings.language !== 'auto') fields.language = settings.language;
  if (prompt) fields.prompt = prompt;
  const { body, contentType } = multipart(fields, { name: 'file', filename: 'speech.wav', type: 'audio/wav', data: wav });

  const doFetch = resolveFetch(fetchImpl);
  const baseUrl = settings.openaiBaseUrl.trim().replace(/\/+$/, '');
  const res = await doFetch(`${baseUrl}/audio/transcriptions`, {
    method: 'POST',
    headers: { ...(key && { Authorization: `Bearer ${key}` }), 'Content-Type': contentType },
    body: new Uint8Array(body),
    signal,
  });
  const raw = await readResponseTextWithSignal(res, signal);
  if (!res.ok) {
    let message = `${res.status} ${res.statusText}`;
    try {
      const err = JSON.parse(raw);
      message = err.error?.message ?? err.message ?? err.detail ?? message;
    } catch {
      if (raw.trim()) message = `${message}：${raw.trim().slice(0, 160)}`;
    }
    throw new TranscribeError(String(message), res.status);
  }
  try {
    const json = JSON.parse(raw);
    return String(json.text ?? '');
  } catch {
    return raw; // response_format=text servers
  }
}

// Qwen3-ASR on Alibaba Cloud Bailian, through its OpenAI-compatible chat endpoint: the clip goes in as a data URL,
// and a system message carries the words to expect (its "context" biasing; no prompt instructions needed).
async function viaQwen(
  wav: Buffer,
  hints: TranscribeHints,
  settings: CoachSettings,
  signal: AbortSignal,
  fetchImpl?: typeof fetch,
): Promise<string> {
  const key = qwenApiKey();
  if (!key) throw new TranscribeError(tr('还没有填阿里云百炼的 API Key，到「语音与陪讲」里填写'), 0);

  const messages: object[] = [];
  // The context must be a content array; a plain string is refused with "task `asr` … does not support this input".
  if (hints.terms.length) messages.push({ role: 'system', content: [{ type: 'text', text: hints.terms.slice(0, 60).join('、') }] });
  messages.push({ role: 'user', content: [{ type: 'input_audio', input_audio: { data: `data:audio/wav;base64,${wav.toString('base64')}` } }] });
  // enable_itn writes spoken numbers as digits ("百分之三十" → "30%"), as the other services do; Chinese and English only.
  const asr_options = { enable_itn: settings.language !== 'auto', ...(settings.language !== 'auto' && { language: settings.language }) };

  const doFetch = resolveFetch(fetchImpl);
  const baseUrl = settings.qwenBaseUrl.trim().replace(/\/+$/, '');
  const res = await doFetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: settings.qwenModel, messages, stream: false, asr_options }),
    signal,
  });
  const raw = await readResponseTextWithSignal(res, signal);
  if (!res.ok) {
    let message = `${res.status} ${res.statusText}`;
    try {
      const err = JSON.parse(raw);
      message = err.error?.message ?? err.message ?? message;
    } catch {
      if (raw.trim()) message = `${message}：${raw.trim().slice(0, 160)}`;
    }
    if (res.status === 401) message = tr('API Key 不对，或者和所选地域不匹配（北京和新加坡的 Key 不通用）');
    throw new TranscribeError(String(message), res.status);
  }
  let parsed: { choices?: Array<{ message?: { content?: unknown } }> };
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new TranscribeError(tr('百炼转写返回了无效的响应内容：{0}', raw.trim().slice(0, 120)), 502);
  }
  const content = parsed.choices?.[0]?.message?.content;
  // Usually a string; tolerate the [{ text }] form the native API uses.
  return Array.isArray(content) ? content.map((p: { text?: string }) => p.text ?? '').join('') : String(content ?? '');
}

function multipart(fields: Record<string, string>, file: { name: string; filename: string; type: string; data: Buffer }) {
  const boundary = `----prompter${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`;
  const chunks: Buffer[] = [];
  for (const [name, value] of Object.entries(fields)) {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  }
  chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${file.name}"; filename="${file.filename}"\r\nContent-Type: ${file.type}\r\n\r\n`));
  chunks.push(file.data, Buffer.from(`\r\n--${boundary}--\r\n`));
  return { body: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` };
}

// 16-bit mono PCM → a WAV file.
export function encodeWav(pcm: ArrayBuffer, sampleRate: number): Buffer {
  const data = Buffer.from(pcm);
  const rate = Math.max(1, Math.round(sampleRate));
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}
