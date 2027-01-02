import { AsyncLocalStorage } from 'async_hooks';
import { tr } from './i18n';
import { withOutputLanguage } from './output-language';
import { createHash } from 'crypto';
import {
  AgyJsonSession,
  AgyJsonSessionOptions,
  generateJsonViaAgyCli,
  withAgyJsonSession,
} from './agy-cli';
import { formatBriefContext } from './brief-reader';
import { generateJsonViaClaudeCli } from './claude-cli';
import { generateJsonViaCodexCli } from './codex-cli';
import { generateJson, GenerateOptions, LlmError, Part, usesCloudPdfUpload } from './llm';
import { extractCompletedArrayObjects, isLikelyTruncatedJsonError, isLocalEndpoint } from './llm-json';
import { cleanGeneratedScript, scriptLength } from './pace';
import { renderPdfPageJpeg } from './pdf-image';
import { roleText, SCRIPT_STYLE, speakerStylePrompt } from './script-style';
import {
  currentSettings,
  llmSettings,
  ResolvedStudioAgentChannel,
  resolveLlmProfileAuth,
} from './settings';
import { pdfPageFor } from './slide-pages';
import {
  buildPlaybookScriptCoachDirective,
  buildPlaybookTrimHint,
  getPlaybookGuidanceLabels,
} from './studio-playbooks/policies';
import {
  AgyEffortLevel,
  CodexEffortLevel,
  Deck,
  DeckSlide,
  LlmProvider,
  LlmThinkingEffort,
  SlideCards,
  SlidePriority,
  SlideTrim,
  StudioAgentEngine,
} from './types';

const str = (description: string) => ({ type: 'STRING', description });
const list = (description: string) => ({ type: 'ARRAY', items: { type: 'STRING' }, description });
const obj = (properties: Record<string, object>) => ({ type: 'OBJECT', properties, required: Object.keys(properties) });

// How long this slide's script should be. Without a time plan the script keeps its old, fixed length.
export interface ScriptTarget {
  sec: number;
  chars: number;
}

export interface CardLlmDeps {
  generateJson?: typeof generateJson;
  generateJsonViaCodexCli?: typeof generateJsonViaCodexCli;
  generateJsonViaClaudeCli?: typeof generateJsonViaClaudeCli;
  generateJsonViaAgyCli?: typeof generateJsonViaAgyCli;
  withAgyJsonSession?: typeof withAgyJsonSession;
}

export interface CardLlmConfig {
  engine: StudioAgentEngine;
  /** Effective model name (builtin model or CLI model label for deck.model recording). */
  model: string;
  /** Builtin API overrides (active when engine === 'builtin' && isScriptOverride). */
  provider?: LlmProvider;
  baseUrl?: string;
  apiKey?: string;
  thinkingEffort?: LlmThinkingEffort;
  /** Whether Gemini Files API cloud PDF upload applies to this script-channel execution. */
  useCloudPdfUpload: boolean;
  /** Short SHA-256 fingerprint of the Gemini API key used for cloud PDF uploads. */
  cloudPdfKeyFingerprint?: string;
  /** Whether per-slide JPEG vision extraction applies (OpenAI-compatible builtin profiles with vision=true). */
  vision: boolean;
  /** CLI model / effort overrides (active when engine !== 'builtin'). */
  codexModel?: string;
  codexEffort?: CodexEffortLevel;
  claudeModel?: string;
  agyModel?: string;
  agyEffort?: AgyEffortLevel;
  /** True when scriptModel explicitly overrides the global default API configuration. */
  isScriptOverride: boolean;
  /** Populated when an explicit builtin script profile lacks required credentials. */
  missingKeyError?: string;
  /** Optional dependency hooks for unit testing without spawning real CLIs or network requests. */
  deps?: CardLlmDeps;
}

function hashKeyFingerprint(key: string): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 12);
}

/**
 * Pure builder translating a resolved `script`-channel StudioAgent snapshot + current LLM settings
 * into a self-contained `CardLlmConfig` for external deck script generation / rewrites / polish / trims.
 */
export function buildExternalScriptLlmConfig(params: {
  resolved: ResolvedStudioAgentChannel;
  profileAuth: ReturnType<typeof resolveLlmProfileAuth>;
  activeProvider: LlmProvider;
  activeModel: string;
  globalLlm: ReturnType<typeof llmSettings>;
  globalGeminiApiKey: string;
  defaultUseCloudPdfUpload: boolean;
  deps?: CardLlmDeps;
}): CardLlmConfig {
  const { resolved, profileAuth, activeProvider, activeModel, globalLlm, globalGeminiApiKey, defaultUseCloudPdfUpload, deps } = params;

  if (resolved.engine === 'codex-cli') {
    return {
      engine: 'codex-cli',
      model: resolved.codexModel || 'codex-cli',
      useCloudPdfUpload: false,
      vision: false,
      codexModel: resolved.codexModel,
      codexEffort: resolved.codexEffort,
      isScriptOverride: resolved.isScriptOverride,
      ...(deps ? { deps } : {}),
    };
  }
  if (resolved.engine === 'claude-cli') {
    return {
      engine: 'claude-cli',
      model: resolved.claudeModel || 'claude-cli',
      useCloudPdfUpload: false,
      vision: false,
      claudeModel: resolved.claudeModel,
      isScriptOverride: resolved.isScriptOverride,
      ...(deps ? { deps } : {}),
    };
  }
  if (resolved.engine === 'antigravity-cli') {
    return {
      engine: 'antigravity-cli',
      model: resolved.agyModel || 'antigravity-cli',
      useCloudPdfUpload: false,
      vision: false,
      agyModel: resolved.agyModel,
      agyEffort: resolved.agyEffort,
      isScriptOverride: resolved.isScriptOverride,
      ...(deps ? { deps } : {}),
    };
  }

  if (resolved.isScriptOverride) {
    const provider: LlmProvider = profileAuth?.profile.provider ?? activeProvider;
    const baseUrl =
      provider === 'openai' ? (profileAuth?.profile.baseUrl || globalLlm.baseUrl) : undefined;
    const apiKey = profileAuth ? profileAuth.key : undefined;
    const model = (resolved.builtinModel || profileAuth?.profile.model || activeModel).trim();
    const thinkingEffort = resolved.builtinThinkingEffort;
    const vision =
      provider === 'gemini'
        ? true
        : profileAuth
          ? profileAuth.profile.vision !== false
          : globalLlm.vision;

    const missingKeyError =
      profileAuth &&
      profileAuth.keySource === 'none' &&
      !(provider === 'openai' && baseUrl && isLocalEndpoint(baseUrl))
        ? tr('讲稿模型所选配置「{0}」尚未配置 API Key，请先在「模型服务」中填写或切换模型', profileAuth.profile.name)
        : undefined;

    const effectiveGeminiKey =
      provider === 'gemini' ? (apiKey !== undefined ? apiKey : globalGeminiApiKey) : '';

    return {
      engine: 'builtin',
      model,
      provider,
      ...(baseUrl ? { baseUrl } : {}),
      ...(apiKey !== undefined ? { apiKey } : {}),
      thinkingEffort,
      useCloudPdfUpload: provider === 'gemini',
      ...(provider === 'gemini' && effectiveGeminiKey
        ? { cloudPdfKeyFingerprint: hashKeyFingerprint(effectiveGeminiKey) }
        : {}),
      vision,
      isScriptOverride: true,
      ...(missingKeyError ? { missingKeyError } : {}),
      ...(deps ? { deps } : {}),
    };
  }

  return {
    engine: 'builtin',
    model: activeModel,
    useCloudPdfUpload: defaultUseCloudPdfUpload,
    ...(defaultUseCloudPdfUpload && globalGeminiApiKey
      ? { cloudPdfKeyFingerprint: hashKeyFingerprint(globalGeminiApiKey) }
      : {}),
    vision: globalLlm.vision,
    isScriptOverride: false,
    ...(deps ? { deps } : {}),
  };
}

const CLI_RETRYABLE_RE =
  /\b(?:429|500|502|503|504|529)\b|rate[\s_-]*limit|too many requests|overloaded|temporarily unavailable|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|超时|timed out/i;

async function withCliRetry<T>(call: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await call();
    } catch (err) {
      if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      if (/未授权|登录失效|unauthorized|not logged in|authentication required/i.test(msg)) throw err;
      if (!CLI_RETRYABLE_RE.test(msg) || attempt >= 2) throw err;
      const jitter = Math.round(Math.random() * 600);
      await sleepAbortable(2000 * 2 ** attempt + jitter, signal);
    }
  }
}

function flattenTextParts(parts: Part[]): string {
  return parts
    .filter((p): p is { text: string } => 'text' in p && typeof p.text === 'string')
    .map((p) => p.text)
    .filter(Boolean)
    .join('\n\n');
}

function resolveAgySessionRunner(cfg?: CardLlmConfig): typeof withAgyJsonSession | null {
  if (!cfg || cfg.engine !== 'antigravity-cli') return null;
  if (cfg.deps?.withAgyJsonSession) return cfg.deps.withAgyJsonSession;
  // Preserve compatibility with unit tests that only inject a `generateJsonViaAgyCli` mock.
  if (cfg.deps?.generateJsonViaAgyCli) return null;
  return withAgyJsonSession;
}

function hashSessionPrefix(systemPrompt: string, staticPrefix: string): string {
  return createHash('sha256')
    .update(systemPrompt, 'utf8')
    .update('\0')
    .update(staticPrefix, 'utf8')
    .digest('hex');
}

/**
 * Lazy turn-by-turn handle over ONE persistent `withAgyJsonSession` process so multi-slide
 * `runPool` loops and `generateDeckCardsCohesive` windows share a single warm `agy` process
 * & KV cache without cold spawns or 1.2s cooldown sleeps (while `agy-cli.ts` releases global
 * `agyJsonQueue` between turns).
 */
class ManagedAgyJsonSession {
  private sessionPromise: Promise<AgyJsonSession> | null = null;
  private liveSession: AgyJsonSession | null = null;
  private releaseSession: (() => void) | null = null;
  private outerPromise: Promise<void> | null = null;
  private closed = false;
  private turnCount = 0;

  constructor(
    private readonly sessionRunner: typeof withAgyJsonSession,
    public readonly key: string,
    private readonly schema: Record<string, unknown>,
    private readonly options: AgyJsonSessionOptions,
  ) {}

  get isFirstTurn(): boolean {
    return this.turnCount === 0;
  }

  get isAlive(): boolean {
    return !this.closed && (!this.liveSession || this.liveSession.alive);
  }

  private ensureSession(): Promise<AgyJsonSession> {
    if (this.closed) {
      return Promise.reject(new Error('Antigravity JSON session is closed'));
    }
    if (this.sessionPromise) return this.sessionPromise;

    let resolveSession!: (s: AgyJsonSession) => void;
    let rejectSession!: (err: unknown) => void;
    let yielded = false;
    this.sessionPromise = new Promise<AgyJsonSession>((res, rej) => {
      resolveSession = res;
      rejectSession = rej;
    });
    this.sessionPromise.catch(() => {});

    const hold = new Promise<void>((res) => {
      this.releaseSession = res;
    });

    this.outerPromise = this.sessionRunner(this.schema, this.options, async (session) => {
      yielded = true;
      this.liveSession = session;
      resolveSession(session);
      await hold;
    })
      .then(() => {
        if (!yielded) {
          rejectSession(new Error('Antigravity JSON session closed before yielding a session'));
        }
      })
      .catch((err) => {
        rejectSession(err);
      });

    return this.sessionPromise;
  }

  async sendTurn<R>(
    prompt: string,
    opts?: { signal?: AbortSignal; onText?: (accumulatedText: string) => void },
  ): Promise<R> {
    const session = await this.ensureSession();
    if (!session.alive) {
      throw new Error('Antigravity JSON session is no longer alive');
    }
    const res = await session.sendTurn<R>(prompt, opts);
    this.turnCount += 1;
    return res;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const rel = this.releaseSession;
    this.releaseSession = null;
    if (rel) rel();
    if (this.outerPromise) {
      await this.outerPromise.catch(() => {});
      this.outerPromise = null;
    }
    this.liveSession = null;
    this.sessionPromise = null;
  }
}

class CardAgyPoolScope {
  private active: ManagedAgyJsonSession | null = null;
  private readonly poolAbort = new AbortController();
  private readonly externalSignal?: AbortSignal;
  private readonly onExternalAbort?: () => void;

  constructor(poolSignal?: AbortSignal) {
    this.externalSignal = poolSignal;
    if (poolSignal) {
      if (poolSignal.aborted) {
        this.poolAbort.abort(poolSignal.reason);
      } else {
        this.onExternalAbort = () => {
          if (!this.poolAbort.signal.aborted) {
            this.poolAbort.abort(poolSignal.reason);
          }
        };
        poolSignal.addEventListener('abort', this.onExternalAbort, { once: true });
      }
    }
  }

  get signal(): AbortSignal {
    return this.poolAbort.signal;
  }

  async acquire(
    sessionRunner: typeof withAgyJsonSession,
    key: string,
    schema: Record<string, unknown>,
    options: AgyJsonSessionOptions,
  ): Promise<ManagedAgyJsonSession> {
    if (this.active && (this.active.key !== key || !this.active.isAlive)) {
      await this.reset();
    }
    if (!this.active) {
      this.active = new ManagedAgyJsonSession(sessionRunner, key, schema, {
        ...options,
        signal: this.poolAbort.signal,
      });
    }
    return this.active;
  }

  async reset(): Promise<void> {
    const cur = this.active;
    this.active = null;
    if (cur) {
      await cur.close().catch(() => {});
    }
  }

  async close(): Promise<void> {
    if (this.externalSignal && this.onExternalAbort) {
      this.externalSignal.removeEventListener('abort', this.onExternalAbort);
    }
    await this.reset();
  }
}

const cardAgyPoolStorage = new AsyncLocalStorage<CardAgyPoolScope>();

async function callCardJson<T>(
  model: string,
  systemPrompt: string,
  parts: Part[],
  schema: Record<string, unknown>,
  opts: {
    llmConfig?: CardLlmConfig;
    cacheKey?: string;
    stream?: boolean;
    temperature?: number;
    onText?: (text: string) => void;
    signal?: AbortSignal;
    retryMode?: 'standard' | 'cohesive' | 'none';
  } = {},
): Promise<T> {
  const cfg = opts.llmConfig;
  const retryMode = opts.retryMode ?? 'standard';

  if (cfg && cfg.engine !== 'builtin') {
    const userPrompt = flattenTextParts(parts);
    const runCli = (): Promise<T> => {
      if (cfg.engine === 'codex-cli') {
        const genCodex = cfg.deps?.generateJsonViaCodexCli ?? generateJsonViaCodexCli;
        return genCodex<T>(systemPrompt, userPrompt, schema, {
          model: cfg.codexModel,
          effort: cfg.codexEffort,
          signal: opts.signal,
        });
      }
      if (cfg.engine === 'antigravity-cli') {
        const genAgy = cfg.deps?.generateJsonViaAgyCli ?? generateJsonViaAgyCli;
        return genAgy<T>(systemPrompt, userPrompt, schema, {
          model: cfg.agyModel,
          effort: cfg.agyEffort,
          onText: opts.onText,
          signal: opts.signal,
        });
      }
      // Claude Code CLI caches `--system-prompt` across turns; fold static prefix when present.
      const hasStaticPrefix = parts.length >= 2 && 'text' in parts[0] && Boolean(parts[0].text.trim());
      const effectiveSystem = hasStaticPrefix
        ? `${systemPrompt.trim()}\n\n${(parts[0] as { text: string }).text.trim()}`
        : systemPrompt;
      const effectiveUser = hasStaticPrefix
        ? flattenTextParts(parts.slice(1)) || userPrompt
        : userPrompt;
      const genClaude = cfg.deps?.generateJsonViaClaudeCli ?? generateJsonViaClaudeCli;
      return genClaude<T>(effectiveSystem, effectiveUser, schema, {
        model: cfg.claudeModel,
        signal: opts.signal,
      });
    };
    return retryMode === 'none' ? runCli() : withCliRetry(runCli, opts.signal);
  }

  if (cfg?.missingKeyError) {
    throw new LlmError(cfg.missingKeyError, 0);
  }

  const genJson = cfg?.deps?.generateJson ?? generateJson;
  const effectiveModel = cfg?.isScriptOverride ? cfg.model : model;
  const genOpts: GenerateOptions = {
    ...(opts.cacheKey ? { cacheKey: opts.cacheKey } : {}),
    ...(opts.stream ? { stream: true } : {}),
    ...(typeof opts.temperature === 'number' ? { temperature: opts.temperature } : {}),
    ...(opts.onText ? { onText: opts.onText } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
    ...(cfg?.isScriptOverride
      ? {
          ...(cfg.provider ? { provider: cfg.provider } : {}),
          ...(cfg.provider === 'openai' && cfg.baseUrl ? { baseUrl: cfg.baseUrl } : {}),
          ...(cfg.apiKey !== undefined ? { apiKey: cfg.apiKey } : {}),
          thinkingEffort: cfg.thinkingEffort,
        }
      : {}),
  };

  const runApi = () => genJson<T>(effectiveModel, systemPrompt, parts, schema, genOpts);
  if (retryMode === 'none') return runApi();
  if (retryMode === 'cohesive') return withCohesiveRetry(runApi, opts.signal);
  return withRetry(runApi, opts.signal);
}

const DEFAULT_SCRIPT = '130～200 字';

function scriptRule(target: ScriptTarget | null): string {
  const length = target ? `约 ${target.chars} 字（这一页计划讲 ${spokenTime(target.sec)}，按这个时长写，上下不超过一成）` : DEFAULT_SCRIPT;
  const marks = target && target.chars < 80 ? '最多 1 处' : '最多 3 处';
  const pauses = target && target.chars < 80 ? '0～1 处' : target && target.chars > 400 ? '1～3 处' : '0～2 处';
  const beats = target && target.chars < 80 ? '1～2 段' : '2～4 段';
  return (
    `本页的真人口语化逐字稿，${length}。按说话气口用换行符（\\n）分成 ${beats}（每段 1～2 句短话，方便余光扫读定位）。` +
    `用 **双星号** 标出最关键的重读词或数字（${marks}）。` +
    `只在超过 22 字的无标点长分句中间按需加 /（全文 ${pauses}）；短句不加 /，句末标点前后与段尾换行处不要加 /`
  );
}

const spokenTime = (sec: number) => (sec < 60 ? `${sec} 秒` : sec % 60 ? `${Math.floor(sec / 60)} 分 ${sec % 60} 秒` : `${sec / 60} 分钟`);

// Keep schemas 100% static across all slides in a deck so provider KV-caches (system + schemaPrompt)
// stay warm across the entire batch! Per-slide target duration/chars live in the dynamic user tail.
export const STATIC_CARDS_SCHEMA = obj({
  guidance: obj({
    headline: str('本页的一句直白判断（带主语动词，禁翻案腔与提示语冒号），不超过 25 字'),
    flow: list('讲这一页的逻辑顺序（一般 3 个递进要点，若本页计划时长不足 30 秒则精简为 1～2 个要点，禁空心公文口号），每个不超过 12 字'),
    keyFacts: list('本页容易说错或忘记的关键数字、名称，最多 4 个，每个不超过 16 字；没有就返回空数组'),
    transition: str('讲完本页后自然引出下一页的一句过渡语，不超过 30 字；最后一页写收尾语'),
  }),
  verbatim: obj({
    script: str(
      '本页的真人口语化逐字稿，严格遵守下方「本次要生成的页面」中的目标字数、气口分段、**重读**标注与 / 换气停顿要求；段尾换行处不要加 /',
    ),
  }),
});

export const STATIC_SCRIPT_SCHEMA = obj({
  script: str(
    '本页的真人口语化逐字稿，严格遵守下方「本次要生成的页面」中的目标字数、气口分段、**重读**标注与 / 换气停顿要求；段尾换行处不要加 /',
  ),
});

const SYSTEM_PROMPT = `你是一位资深的演讲教练，为演讲者准备正式汇报时用的提词卡。
你会收到演示文稿的全文大纲，以及指定那一页的画面（如有）、文字和演讲者备注。请只为指定的那一页生成两种提词卡：讲解指导和口播逐字稿。

要求：
- 内容必须基于这一页本身，包括图片、图表、架构图里的信息，也参考演讲者备注。不要编造页面里没有的数字、客户名称或案例；拿不准的数字宁可不写。
- 提词卡是演讲时用余光扫一眼的，必须短，严格遵守每个字段的字数限制。
- 口播稿的长度由这一页的计划时长决定：时间短就只讲核心观点，时间长就把画面里的依据、例子讲透，但不要为了凑字数重复或说空话。
- 用简体中文，说法口语化、自然，不要写成书面报告。

${SCRIPT_STYLE}`;

const SCRIPT_PROMPT = `你是一位资深的演讲教练。演讲者已经有了这一页的讲解指导（核心观点、逻辑顺序、关键数字），现在要按这一页的计划时长重写口播逐字稿。

要求：
- 沿着讲解指导里的核心观点和逻辑顺序讲，关键数字和名称一个不错；不要编造页面里没有的数字、客户名称或案例。
- 长度按要求的字数写：时间短就只讲核心观点，时间长就把画面里的依据、例子讲透，但不要为了凑字数重复或说空话。
- 讲完核心结论可直接干脆收住，不必强行加「我们看下一页 / 我们往下看」式报幕预告句。
- 用简体中文，说法口语化、自然，像真人在现场讲。

${SCRIPT_STYLE}`;

const TRIM_PROMPT = `你是一位资深的演讲教练。演讲者到现场可能超时，要提前知道哪些页可以省。你会收到整份演示文稿每一页的核心观点、计划时长和口播稿开头，请把各页放在一起比较，给出每一页的优先级和一句话带过版。

- must（必讲）：去掉后主线或结论就断了的页，比如开场定调、核心论点、关键数据、结论和行动建议。约占三成。
- optional（可略过）：跳过后听众不会觉得缺了什么的页，比如补充案例、背景细节、次要的过渡页。约占两成。
- normal（常规）：其余的页。
- brief（一句话带过版）：时间紧时这一页只说这一句，不超过 30 字，口语化，留下这一页最关键的一个结论或数字。不要编造页面里没有的内容。

每一页都要返回，index 用给出的页码。用简体中文。`;

const TRIM_SCHEMA = obj({
  pages: {
    type: 'ARRAY',
    items: obj({
      index: { type: 'INTEGER', description: '页码' },
      priority: { type: 'STRING', enum: ['must', 'normal', 'optional'], description: '这一页的优先级' },
      brief: str('时间紧时只说的一句话，不超过 30 字'),
    }),
  },
});

const PRIORITIES: SlidePriority[] = ['must', 'normal', 'optional'];

function asTrimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function asTrimmedStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map(asTrimmedString).filter(Boolean);
}

export function normalizeSlideCardsResponse(raw: unknown, maxBoldMarks = 3): SlideCards {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(tr('模型返回的提词卡不是有效对象'));
  }
  const obj = raw as Record<string, unknown>;
  const rawGuidance =
    obj.guidance && typeof obj.guidance === 'object' && !Array.isArray(obj.guidance)
      ? (obj.guidance as Record<string, unknown>)
      : null;
  const rawVerbatim =
    obj.verbatim && typeof obj.verbatim === 'object' && !Array.isArray(obj.verbatim)
      ? (obj.verbatim as Record<string, unknown>)
      : null;
  const script = cleanGeneratedScript(asTrimmedString(rawVerbatim?.script), maxBoldMarks);
  const headline = asTrimmedString(rawGuidance?.headline);
  const flow = asTrimmedStringArray(rawGuidance?.flow);
  const keyFacts = asTrimmedStringArray(rawGuidance?.keyFacts);
  const transition = asTrimmedString(rawGuidance?.transition);
  if (!rawGuidance || (!headline && flow.length === 0) || !script) {
    throw new Error(tr('模型返回的提词卡缺少必要字段'));
  }
  return {
    guidance: { headline, flow, keyFacts, transition },
    verbatim: { script },
  };
}

export function normalizeScriptResponse(raw: unknown, maxBoldMarks = 3): string {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(tr('模型返回的口播稿不是有效对象'));
  }
  const obj = raw as Record<string, unknown>;
  const nestedVerbatim =
    obj.verbatim && typeof obj.verbatim === 'object' && !Array.isArray(obj.verbatim)
      ? (obj.verbatim as Record<string, unknown>)
      : null;
  const rawScript =
    typeof obj.script === 'string'
      ? obj.script
      : typeof nestedVerbatim?.script === 'string'
        ? nestedVerbatim.script
        : '';
  const cleaned = cleanGeneratedScript(rawScript, maxBoldMarks);
  if (!cleaned) {
    throw new Error(tr('模型返回的口播稿为空'));
  }
  return cleaned;
}

// One request over the whole deck: a slide can only be judged against the others. Works from the finished cards, so
// no PDF is needed and a deck prepared before this existed can get its judgements without regenerating anything.
export async function generateTrims(
  deck: Deck,
  model: string,
  signal?: AbortSignal,
  llmConfig?: CardLlmConfig,
): Promise<Map<number, SlideTrim>> {
  const pages = deck.slides
    .filter((s) => s.cards && !s.hidden)
    .map((s) => {
      const plan = deck.timing?.slides[s.index];
      const script = s.cards!.verbatim.script.replace(/\*\*|\//g, '').replace(/\s+/g, ' ').slice(0, 240);
      return `P${s.index}${plan ? `（${spokenTime(plan.budgetSec)}）` : ''}：${s.title}｜${s.cards!.guidance.headline}｜${script}`;
    });
  const trimHint = buildPlaybookTrimHint(deck.playbookId, deck.deliveryMode);
  const found = await withRetry(async () => {
    const raw = await callCardJson<{ pages?: unknown }>(
      model,
      withOutputLanguage(TRIM_PROMPT),
      [{ text: `演示文稿《${deck.name}》共 ${pages.length} 页：\n${pages.join('\n')}${trimHint}` }],
      TRIM_SCHEMA,
      { signal, llmConfig, retryMode: 'none' },
    );
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.pages)) {
      throw new Error(tr('模型返回的取舍建议缺少 pages 列表'));
    }
    return raw.pages;
  }, signal);
  const trims = new Map<number, SlideTrim>();
  for (const item of found) {
    if (!item || typeof item !== 'object') continue;
    const p = item as Record<string, unknown>;
    const idx =
      typeof p.index === 'number'
        ? p.index
        : typeof p.index === 'string' && p.index.trim() !== ''
          ? Number(p.index.trim())
          : NaN;
    const priority = typeof p.priority === 'string' ? (p.priority.trim() as SlidePriority) : null;
    const brief = asTrimmedString(p.brief);
    if (Number.isInteger(idx) && idx > 0 && priority && PRIORITIES.includes(priority) && brief) {
      trims.set(idx, { priority, brief });
    }
  }
  return trims;
}

const WIKI_CONFLICT_SAFETY_NOTE =
  '【口径冲突安全提醒】上述「待裁决口径冲突」中的争议数字/承诺尚未由团队最终裁决。撰稿时切勿将未决数字直接说成已确认定论；若本页触及冲突话题，请在提词卡 keyFacts 或口播措辞中温和提醒演讲者核对最新口径，避免替团队单方面拍板。';

function mergeWikiDynamicBlock(recalledBlock?: string, conflictBlock?: string): string {
  const recalled = recalledBlock?.trim() || '';
  const conflict = conflictBlock?.trim() || '';
  if (!conflict) return recalled;
  const parts: string[] = [];
  if (!recalled.includes(conflict)) {
    parts.push(conflict);
  }
  if (recalled) {
    parts.push(recalled);
  }
  parts.push(WIKI_CONFLICT_SAFETY_NOTE);
  return parts.join('\n\n');
}

export function buildCardPromptParts(
  deck: Deck,
  slide: DeckSlide,
  instruction: string,
  target: ScriptTarget | null,
  visualKind: 'pdf' | 'image' | 'none',
  wikiContext?: { stanceBlock: string; recalledBlock: string; conflictBlock?: string },
): { staticPrefix: string; dynamicSuffix: string } {
  const outline = deck.slides
    .map((s) => `P${s.index}${s.hidden ? '（隐藏页）' : ''}：${s.title}｜${s.text.replace(/\s+/g, ' ').slice(0, 120)}`)
    .join('\n');
  const page = pdfPageFor(deck.slides, slide);
  const location =
    visualKind === 'pdf' && page
      ? `对应 PDF 第 ${page} 页，请结合这一页的画面内容`
      : visualKind === 'image'
        ? '已附上这一页的画面截图，请结合画面里的图表、架构和文字'
        : slide.hidden
          ? '这是隐藏页，没有画面，只能依据文字'
          : '请依据下面提取的页面文字、表格和演讲者备注生成';
  const whole = deck.timing ? `整场陈述计划 ${spokenTime(deck.timing.talkSec)}，稿子里提到时长时以此为准。` : '稿子里不要提整场讲多久。';
  const coachDirective = buildPlaybookScriptCoachDirective(deck.playbookId, deck.deliveryMode);
  const isHandout = deck.deliveryMode === 'handout';
  const time = isHandout
    ? '\n\n当前为静态外发阅读/备注模式，不必写口头寒暄，请将本页操作前提、步骤说明或关键背景写完整。'
    : target
      ? `\n\n这一页计划讲 ${spokenTime(target.sec)}，口播稿写约 ${target.chars} 字。${whole}`
      : `\n\n${whole}`;
  const shortFlowNote = !isHandout && target !== null && target.sec < 30 ? '\n- 本页时长很短，指导卡逻辑顺序只需 1～2 个要点。' : '';
  const brief = formatBriefContext(deck.brief, 12_000);
  const { tone, speakerNotes, scriptStyle } = currentSettings();
  const styleBlock = speakerStylePrompt(tone, speakerNotes, scriptStyle);
  const emptyText = visualKind === 'none' ? '（本页无提取文字，请结合标题、备注与上下页脉络简短过渡）' : '（无文字，请看画面）';

  // 100% deck-wide static prefix shared across all slides in the batch!
  const staticPrefix = `## 全文大纲
${outline}${coachDirective ? `\n\n${coachDirective}` : ''}${wikiContext?.stanceBlock ? `\n\n${wikiContext.stanceBlock}` : ''}${brief ? `\n\n${brief}` : ''}

${styleBlock}`;

  const dynamicWikiBlock = mergeWikiDynamicBlock(wikiContext?.recalledBlock, wikiContext?.conflictBlock);
  const dynamicSuffix = `${dynamicWikiBlock ? `${dynamicWikiBlock}\n\n` : ''}## 本次要生成的页面
第 ${slide.index} 页（共 ${deck.slides.length} 页），${location}。${time}
${roleText(deck.slides, slide)}

## 本页口播稿格式与字数要求
- ${scriptRule(target)}${shortFlowNote}

页面文字：
${slide.text || emptyText}

演讲者备注：
${slide.notes || '（无）'}${instruction.trim() ? `

## 演讲者对这一页的额外要求（优先满足）
${instruction.trim()}` : ''}`;

  return { staticPrefix, dynamicSuffix };
}

function guidanceText(cards: SlideCards, deck?: Pick<Deck, 'playbookId' | 'deliveryMode'>): string {
  const g = cards.guidance;
  const labels = getPlaybookGuidanceLabels(deck?.playbookId, deck?.deliveryMode);
  const flow = Array.isArray(g.flow) ? g.flow : [];
  const keyFacts = Array.isArray(g.keyFacts) ? g.keyFacts : [];
  return `## 这一页的讲解指导
${labels.headlineLabel}：${g.headline}
${labels.flowLabel}：${flow.join(' → ')}
${labels.keyFactsLabel}：${keyFacts.length ? keyFacts.join('；') : '（无）'}
${labels.transitionLabel}：${g.transition}`;
}

async function resolveSlideVisual(
  deck: Deck,
  slide: DeckSlide,
  pdfPath?: string,
  llmConfig?: CardLlmConfig,
): Promise<{ part: Part | null; kind: 'pdf' | 'image' | 'none' }> {
  const page = pdfPageFor(deck.slides, slide);
  if (!page) return { part: null, kind: 'none' };
  if (llmConfig && llmConfig.engine !== 'builtin') {
    return { part: null, kind: 'none' };
  }
  const useCloudPdf = llmConfig ? llmConfig.useCloudPdfUpload : usesCloudPdfUpload();
  if (useCloudPdf) {
    return deck.pdf ? { part: { fileData: { mimeType: 'application/pdf', fileUri: deck.pdf.fileUri } }, kind: 'pdf' } : { part: null, kind: 'none' };
  }
  const visionEnabled = llmConfig ? llmConfig.vision : llmSettings().vision;
  if (!visionEnabled || !pdfPath) return { part: null, kind: 'none' };
  const jpeg = await renderPdfPageJpeg(pdfPath, page);
  return jpeg ? { part: { inlineData: { mimeType: 'image/jpeg', data: jpeg } }, kind: 'image' } : { part: null, kind: 'none' };
}

const RETRYABLE = new Set([429, 500, 502, 503, 504]);

// A model asked for 300 characters often writes 200; one more try, told how far off it was, usually lands.
const LENGTH_SLACK = 0.25;

export async function generateSlideCards(
  deck: Deck,
  slide: DeckSlide,
  model: string,
  instruction = '',
  target: ScriptTarget | null = null,
  pdfPath?: string,
  wikiContext?: { stanceBlock: string; recalledBlock: string; conflictBlock?: string },
  signal?: AbortSignal,
  llmConfig?: CardLlmConfig,
): Promise<SlideCards> {
  const visual = await resolveSlideVisual(deck, slide, pdfPath, llmConfig);
  const { staticPrefix, dynamicSuffix } = buildCardPromptParts(deck, slide, instruction, target, visual.kind, wikiContext);
  // Keep staticPrefix as parts[0] so OpenAI/DashScope/Anthropic `cache_control` and Gemini Explicit Cache pin it!
  const parts: Part[] = [{ text: staticPrefix }, ...(visual.part ? [visual.part] : []), { text: dynamicSuffix }];
  const pbCacheTag =
    deck.playbookId || deck.deliveryMode ? `:${deck.playbookId || 'solution-pitch'}:${deck.deliveryMode || 'auto'}` : '';
  const cacheKey = `aside-cards:${deck.id}${pbCacheTag}`;
  const maxBold = target && target.chars < 100 ? 2 : 3;
  const localizedSystemPrompt = withOutputLanguage(SYSTEM_PROMPT);
  const localizedScriptPrompt = withOutputLanguage(SCRIPT_PROMPT);
  const invokeCards = async () =>
    normalizeSlideCardsResponse(
      await callCardJson<unknown>(model, localizedSystemPrompt, parts, STATIC_CARDS_SCHEMA, {
        cacheKey,
        signal,
        llmConfig,
        retryMode: 'none',
      }),
      maxBold,
    );

  const agySessionRunner = resolveAgySessionRunner(llmConfig);
  const poolScope = cardAgyPoolStorage.getStore();
  const needsFitCheck = Boolean(target && deck.deliveryMode !== 'handout');

  if (agySessionRunner && poolScope) {
    const prefixHash = hashSessionPrefix(localizedSystemPrompt, staticPrefix);
    const sessionKey = `cards:${deck.id}:${llmConfig?.agyModel ?? ''}:${llmConfig?.agyEffort ?? ''}:${pbCacheTag}:${prefixHash}`;
    const sessionOpts: AgyJsonSessionOptions = {
      model: llmConfig?.agyModel,
      effort: llmConfig?.agyEffort,
      signal: poolScope.signal,
    };
    const managed = await poolScope.acquire(agySessionRunner, sessionKey, STATIC_CARDS_SCHEMA, sessionOpts);
    const turnPrompt = managed.isFirstTurn
      ? `${localizedSystemPrompt.trim()}\n\n---\n\n${staticPrefix}\n\n${dynamicSuffix}`
      : `请延续同一演示文稿的全局大纲、语气风格与 JSON Schema，仅针对以下新页面生成提词指导卡与口播逐字稿：\n\n${dynamicSuffix}`;
    let cards: SlideCards;
    try {
      const raw = await managed.sendTurn<unknown>(turnPrompt, { signal });
      cards = normalizeSlideCardsResponse(raw, maxBold);
    } catch (err) {
      if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
        if (!managed.isAlive) await poolScope.reset();
        throw err;
      }
      await poolScope.reset();
      cards = await withCliRetry(invokeCards, signal);
    }

    if (needsFitCheck && target) {
      // Run `fitLength` as an isolated single-turn `STATIC_SCRIPT_SCHEMA` call (outside the multi-slide
      // `STATIC_CARDS_SCHEMA` session) so length-fitting instructions never contaminate Slide k+1's guidance.
      const fitted = await fitLength(
        cards.verbatim.script,
        target,
        model,
        localizedScriptPrompt,
        guidanceText(cards, deck),
        slide.title,
        signal,
        llmConfig,
      );
      cards.verbatim.script = cleanGeneratedScript(fitted, maxBold);
      cards.verbatim.forSec = target.sec;
      cards.verbatim.forChars = target.chars;
    }
    return cards;
  }

  const cards =
    llmConfig && llmConfig.engine !== 'builtin'
      ? await withCliRetry(invokeCards, signal)
      : await withRetry(invokeCards, signal);
  if (needsFitCheck && target) {
    cards.verbatim.script = cleanGeneratedScript(
      await fitLength(
        cards.verbatim.script,
        target,
        model,
        localizedScriptPrompt,
        guidanceText(cards, deck),
        slide.title,
        signal,
        llmConfig,
      ),
      maxBold,
    );
    cards.verbatim.forSec = target.sec;
    cards.verbatim.forChars = target.chars;
  }
  return cards;
}

// Only the script, rewritten to a new time; the guidance card stays as it is.
export async function generateScript(
  deck: Deck,
  slide: DeckSlide,
  cards: SlideCards,
  model: string,
  target: ScriptTarget,
  pdfPath?: string,
  wikiContext?: { stanceBlock: string; recalledBlock: string; conflictBlock?: string },
  signal?: AbortSignal,
  llmConfig?: CardLlmConfig,
): Promise<SlideCards['verbatim']> {
  const visual = await resolveSlideVisual(deck, slide, pdfPath, llmConfig);
  const { staticPrefix, dynamicSuffix } = buildCardPromptParts(deck, slide, '', target, visual.kind, wikiContext);
  const guidanceBlock = guidanceText(cards, deck);
  const parts: Part[] = [
    { text: staticPrefix },
    ...(visual.part ? [visual.part] : []),
    { text: `${dynamicSuffix}\n\n${guidanceBlock}` },
  ];
  const pbCacheTag =
    deck.playbookId || deck.deliveryMode ? `:${deck.playbookId || 'solution-pitch'}:${deck.deliveryMode || 'auto'}` : '';
  const cacheKey = `aside-script:${deck.id}${pbCacheTag}`;
  const maxBold = target.chars < 100 ? 2 : 3;
  const localizedScriptPrompt = withOutputLanguage(SCRIPT_PROMPT);
  const invokeScript = async () =>
    normalizeScriptResponse(
      await callCardJson<unknown>(model, localizedScriptPrompt, parts, STATIC_SCRIPT_SCHEMA, {
        cacheKey,
        signal,
        llmConfig,
        retryMode: 'none',
      }),
      maxBold,
    );

  const agySessionRunner = resolveAgySessionRunner(llmConfig);
  const poolScope = cardAgyPoolStorage.getStore();
  const needsFitCheck = deck.deliveryMode !== 'handout';

  if (agySessionRunner && (poolScope || needsFitCheck)) {
    const prefixHash = hashSessionPrefix(localizedScriptPrompt, staticPrefix);
    const sessionKey = `script:${deck.id}:${llmConfig?.agyModel ?? ''}:${llmConfig?.agyEffort ?? ''}:${pbCacheTag}:${prefixHash}`;
    const sessionOpts: AgyJsonSessionOptions = {
      model: llmConfig?.agyModel,
      effort: llmConfig?.agyEffort,
      signal: poolScope ? poolScope.signal : signal,
    };
    const localSession = poolScope
      ? null
      : new ManagedAgyJsonSession(agySessionRunner, sessionKey, STATIC_SCRIPT_SCHEMA, sessionOpts);
    let managed: ManagedAgyJsonSession | null = null;

    try {
      managed = poolScope
        ? await poolScope.acquire(agySessionRunner, sessionKey, STATIC_SCRIPT_SCHEMA, sessionOpts)
        : localSession!;
      const turnPrompt = managed.isFirstTurn
        ? `${localizedScriptPrompt.trim()}\n\n---\n\n${staticPrefix}\n\n${dynamicSuffix}\n\n${guidanceBlock}`
        : `请延续同一演示文稿的全局大纲、语气风格与 JSON Schema，仅按以下讲解指导重写本页口播逐字稿：\n\n${dynamicSuffix}\n\n${guidanceBlock}`;
      let script: string;
      try {
        const raw = await managed.sendTurn<unknown>(turnPrompt, { signal });
        script = normalizeScriptResponse(raw, maxBold);
      } catch (err) {
        if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
          if (poolScope && managed && !managed.isAlive) await poolScope.reset();
          throw err;
        }
        if (poolScope) await poolScope.reset();
        else await localSession?.close();
        managed = null;
        script = await withCliRetry(invokeScript, signal);
      }

      // Inside a multi-slide pool, run `fitLength` as an isolated single-turn call so length-fitting
      // instructions never pollute subsequent slides; for standalone single-slide rewrites (`!poolScope`),
      // `localSession` has no Slide k+1 and already uses `STATIC_SCRIPT_SCHEMA`.
      const fittedScript = !needsFitCheck
        ? script
        : await fitLength(
            script,
            target,
            model,
            localizedScriptPrompt,
            guidanceBlock,
            slide.title,
            signal,
            llmConfig,
            !poolScope && managed && managed.isAlive
              ? {
                  session: managed,
                  onSessionError: () => localSession?.close() ?? Promise.resolve(),
                }
              : undefined,
          );
      return {
        script: cleanGeneratedScript(fittedScript, maxBold),
        forSec: target.sec,
        forChars: target.chars,
      };
    } finally {
      if (localSession) {
        await localSession.close().catch(() => {});
      }
    }
  }

  const script =
    llmConfig && llmConfig.engine !== 'builtin'
      ? await withCliRetry(invokeScript, signal)
      : await withRetry(invokeScript, signal);
  const fittedScript = !needsFitCheck
    ? script
    : await fitLength(script, target, model, localizedScriptPrompt, guidanceBlock, slide.title, signal, llmConfig);
  return {
    script: cleanGeneratedScript(fittedScript, maxBold),
    forSec: target.sec,
    forChars: target.chars,
  };
}

// Lightweight text-only length fitting: strips heavy PDF/image visual parts and full outline so
// a simple word-count adjustment never re-sends the entire deck/PDF context (~90% cheaper!).
async function fitLength(
  script: string,
  target: ScriptTarget,
  model: string,
  system: string,
  guidanceBlock: string,
  slideTitle: string,
  signal?: AbortSignal,
  llmConfig?: CardLlmConfig,
  agySessionCtx?: {
    session: ManagedAgyJsonSession;
    onSessionError: () => Promise<void>;
  },
): Promise<string> {
  const got = scriptLength(script);
  if (Math.abs(got - target.chars) <= target.chars * LENGTH_SLACK) return script;
  if (signal?.aborted) return script;
  const { tone, speakerNotes, scriptStyle } = currentSettings();
  const compactPrompt = [
    speakerStylePrompt(tone, speakerNotes, scriptStyle),
    `页面标题：${slideTitle}`,
    guidanceBlock,
    `## 本页口播稿格式与字数要求\n- ${scriptRule(target)}`,
    `## 上一版口播稿\n${script}\n\n上一版约 ${got} 字，${got > target.chars ? '太长' : '太短'}了，这一页只有 ${spokenTime(target.sec)}。请改写成约 ${target.chars} 字，保留核心观点和关键数字，不要编造新事实。`,
  ].join('\n\n');
  try {
    let again = '';
    if (agySessionCtx && agySessionCtx.session.isAlive) {
      try {
        const raw = await agySessionCtx.session.sendTurn<unknown>(compactPrompt, { signal });
        again = normalizeScriptResponse(raw);
      } catch (sessionErr) {
        if (signal?.aborted || (sessionErr instanceof Error && sessionErr.name === 'AbortError')) throw sessionErr;
        await agySessionCtx.onSessionError().catch(() => {});
      }
    }
    if (!again) {
      const invokeFit = async () =>
        normalizeScriptResponse(
          await callCardJson<unknown>(model, system, [{ text: compactPrompt }], STATIC_SCRIPT_SCHEMA, {
            signal,
            llmConfig,
            retryMode: 'none',
          }),
        );
      again =
        llmConfig && llmConfig.engine !== 'builtin'
          ? await withCliRetry(invokeFit, signal)
          : await withRetry(invokeFit, signal);
    }
    const againLen = scriptLength(again);
    if (againLen === 0) return script;
    // Keep whichever came closer.
    return Math.abs(againLen - target.chars) < Math.abs(got - target.chars) ? again : script;
  } catch (err) {
    if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) throw err;
    return script;
  }
}

async function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise((r) => setTimeout(r, ms));
  if (signal.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function withRetry<T>(call: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await call();
    } catch (err) {
      if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) throw err;
      // Rate limits and overloads are common with several slides in flight; back off with jitter and retry.
      const status = err instanceof LlmError ? err.status : -1;
      const retryable = status === -1 || RETRYABLE.has(status);
      if (!retryable || attempt >= 3) throw err;
      const jitter = Math.round(Math.random() * 600);
      await sleepAbortable(2000 * 2 ** attempt + jitter, signal);
    }
  }
}

// `stopped` is checked before each new item, so stopping lets the in-flight ones finish.
// By default (`continueOnError: false`), a failing item stops the others from taking new work and rejects
// once every item already started has finished. Pass `{ continueOnError: true }` when independent items
// (e.g. slot images) should keep processing remaining items despite individual failures.
export async function runPool<T>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
  stopped = () => false,
  opts?: { continueOnError?: boolean; signal?: AbortSignal },
) {
  const queue = [...items];
  const errors: unknown[] = [];
  const safeConcurrency = Math.max(1, Math.floor(Number.isFinite(concurrency) ? concurrency : 1));
  const continueOnError = Boolean(opts?.continueOnError);

  const runWorkers = async () => {
    const runners = Array.from({ length: Math.min(safeConcurrency, queue.length) }, async () => {
      for (
        let item = queue.shift();
        item !== undefined && !stopped() && (continueOnError || errors.length === 0);
        item = queue.shift()
      ) {
        try {
          await worker(item);
        } catch (err) {
          errors.push(err);
        }
      }
    });
    await Promise.all(runners);
    if (errors.length > 0 && !continueOnError) throw errors[0];
  };

  // For serial multi-slide pools (e.g. `antigravity-cli` with `effectiveConcurrency = 1`),
  // provide a scoped session holder that lazily reuses ONE `withAgyJsonSession` across slides
  // with a pool-scoped `AbortSignal`, and closes cleanly before `runPool` returns.
  if (safeConcurrency === 1 && items.length > 1 && !cardAgyPoolStorage.getStore()) {
    const scope = new CardAgyPoolScope(opts?.signal);
    return cardAgyPoolStorage.run(scope, async () => {
      try {
        await runWorkers();
      } finally {
        await scope.close();
      }
    });
  }

  return runWorkers();
}

// ── Whole-Deck Single-Shot Cohesive Cards & Script Generation (Imported PPT/PDF) ──

export const DECK_COHESIVE_MAX_SINGLE_SHOT = 48;
export const DECK_COHESIVE_WINDOW_SIZE = 24;
const DECK_COHESIVE_CONTENT_PREFIX_MAX_CHARS = 90_000;

const num = (description: string) => ({ type: 'INTEGER', description });

export const WHOLE_DECK_CARDS_SCHEMA = obj({
  narrativeArc: str(
    '整场演讲的叙事主线（一句话概括：开场如何切入 → 中段如何层层推进 → 结尾如何收束落地，不超过 90 字）',
  ),
  slides: {
    type: 'ARRAY',
    description: '按给定页码顺序逐页生成的隐身提词卡与连贯口播逐字稿',
    items: obj({
      slideNumber: num('该页在整套演示文稿中的 1-based 页码（对应 P 后的数字）'),
      guidance: obj({
        headline: str('一句带主语动词的直白判断（≤25 字，禁翻案腔与提示语冒号）'),
        flow: list('讲这一页的逻辑顺序（一般 2～3 个递进要点，时长不足 30 秒则精简为 1～2 个，每个 ≤12 字，禁空心公文口号）'),
        keyFacts: list('本页容易说错或忘记的关键数字、名称，最多 4 个，每个不超过 16 字；没有就返回空数组'),
        transition: str('供提词卡扫读的过门提示（≤30 字，换新话题可直接切入；正文不必每页末尾都念）；最后一页写自然致谢语（禁「感谢聆听」）'),
      }),
      script: str(
        '本页真人口语化逐字稿：贴合目标字数，按说话气口用 \\n 分成轻快短段，关键重读词用 **加粗**，只在超过 22 字的无标点长分句中间按需加 /（短句与段尾不加 /）。至少一半内容页在结论处干脆收住，不每页末尾报幕预告下一页',
      ),
    }),
  },
});

export const WHOLE_DECK_SCRIPTS_SCHEMA = obj({
  narrativeArc: str(
    '整场演讲的叙事主线（一句话概括：开场如何切入 → 中段如何层层推进 → 结尾如何收束落地，不超过 90 字）',
  ),
  slides: {
    type: 'ARRAY',
    description: '按给定页码顺序逐页生成的连贯口播逐字稿',
    items: obj({
      slideNumber: num('该页在整套演示文稿中的 1-based 页码（对应 P 后的数字）'),
      script: str(
        '本页真人口语化逐字稿：严格沿用该页讲解指导中的核心观点与关键数字，贴合目标字数，按说话气口用 \\n 分成轻快短段，关键重读词用 **加粗**，只在超过 22 字的无标点长分句中间按需加 /（短句与段尾不加 /）。至少一半内容页在结论处干脆收住，不每页末尾报幕预告下一页',
      ),
    }),
  },
});

const WHOLE_DECK_CARDS_SYSTEM_PROMPT = `你是一位资深的演讲总撰稿人与现场演讲教练。
你已一次性完整读到整份演示文稿所有页面的文字、备注与结构（以及随附 PDF 画面，如有）。请通盘统筹全篇叙事主线与节奏起伏，按给定页码顺序一气呵成写出**上嘴好念顺畅、职场专业克制、主语完整、上下自然连贯**的「讲解指导（guidance）」与「逐字口播稿（script）」。

## 全篇统筹铁律
1. **主线清晰、不隔页重讲，也绝不复读“前面讲过”元套话**：前面讲过的背景与机制，后面直接聚焦本页新增重点即可，绝不反复说「前面讲过……」「这一点前面已经交代过」「这里就不展开说了」。
2. **用嘴的语法写顺口句，禁分号硬拼与流水账**：不用无路标的中文分号（；）把多句粘成一坨，不用『』书名号括号，英文代码/字段后补中文类别缓冲（如「emp_id 这类表信息」），「× / ÷」按口语写成「乘 / 除以」；单页明确分点（01/02/03）可用清晰口头路标（第一/第二/第三），多节点页按 2～3 组关键转折讲。
3. **干脆收口、严禁幽灵承接、不泄大纲标签**：至少一半内容页在核心结论落地处干脆收住，不每页末尾写「我们看下一页 / 接下来我们看…」；下一页 \`script\` 开头只承接上一页 \`script\` 实际结尾，绝不突然用「答案是… / 完全不需要…」回答上一页只在 \`guidance.transition\` 写过的问题；案例页讲真实业务故事动线，不念「原状 / 动作 / 变化」等结构标签；尾页绝不说「感谢聆听」。
4. **严格忠于原文与画面**：所有数字、步骤、专有名词忠于页面文字、备注与画面，绝不编造；每页口播净字数贴合目标预算。

${SCRIPT_STYLE}`;

const WHOLE_DECK_SCRIPTS_SYSTEM_PROMPT = `你是一位资深的演讲总撰稿人与现场演讲教练。
演讲者已经有了整套演示文稿每一页的讲解指导（核心观点、逻辑顺序、关键数字、过渡语），现在请你通读全篇所有页面与指导卡，按给定页码顺序一气呵成重写**上嘴好念顺畅、职场专业克制、有节奏起伏**的全篇逐字口播稿。

## 全篇顺稿铁律
1. **严格保留每页核心观点、逻辑顺序与关键数字**，不编造页面没有的事实或案例。
2. **用嘴的语法说话，杜绝分号硬拼、元复述套话与流水账**：不用无路标的分号（；）粘连长句，不用『』括词，英文代码/字段后补中文缓冲，不反复说「前面讲过 / 前面已经交代过」，多节点页分组讲关键转折。
3. **干脆收口、不每页报幕**：全篇至少一半以上内容页在结论处干脆收住，不每页末尾加「我们看下一页 / 我们往下看」式报幕预告；换到新话题直接切入画面；尾页绝不说「感谢聆听」。
4. **贴合每页目标时长与字数**：时间短的页从容利落给结论，时间长的页把因果、细节和体感讲透。

${SCRIPT_STYLE}`;

function deckScriptTail(script: string | undefined, maxSentences = 2): string {
  const clean = (script || '').replace(/\*\*/g, '').replace(/\s*\/\s*/g, '，').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  const parts = clean
    .split(/(?<=[。！？!?])/)
    .map((s) => s.trim())
    .filter(Boolean);
  const picked = parts.slice(-maxSentences).join('');
  return picked.length > 140 ? `…${picked.slice(-140)}` : picked;
}

function deckScriptHead(script: string | undefined, maxSentences = 2): string {
  const clean = (script || '').replace(/\*\*/g, '').replace(/\s*\/\s*/g, '，').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  const parts = clean
    .split(/(?<=[。！？!?])/)
    .map((s) => s.trim())
    .filter(Boolean);
  const picked = parts.slice(0, maxSentences).join('');
  return picked.length > 140 ? `${picked.slice(0, 140)}…` : picked;
}

function chunkDeckSlides(
  slides: DeckSlide[],
  maxSingleShot = DECK_COHESIVE_MAX_SINGLE_SHOT,
  windowSize = DECK_COHESIVE_WINDOW_SIZE,
): DeckSlide[][] {
  if (slides.length === 0) return [];
  if (slides.length <= maxSingleShot) return [slides];
  const chunks: DeckSlide[][] = [];
  const step = Math.max(6, windowSize);
  for (let i = 0; i < slides.length; i += step) {
    chunks.push(slides.slice(i, i + step));
  }
  if (chunks.length >= 2 && chunks[chunks.length - 1].length <= 3) {
    const tail = chunks.pop()!;
    const prev = chunks.pop()!;
    const merged = [...prev, ...tail];
    if (merged.length <= maxSingleShot) {
      chunks.push(merged);
    } else {
      const split = Math.ceil(merged.length / 2);
      chunks.push(merged.slice(0, split), merged.slice(split));
    }
  }
  return chunks;
}

export interface CohesiveDeckSlideEntry {
  slideNumber?: number;
  guidance?: SlideCards['guidance'];
  script?: string;
}

export function buildDeckCohesivePromptParts(params: {
  deck: Deck;
  targetSlides: DeckSlide[];
  part: 'cards' | 'script';
  getTarget: (slide: DeckSlide) => ScriptTarget | null;
  instruction?: string;
  narrativeArc?: string;
  knownScriptsBySlideNumber?: Map<number, string>;
  prevWindowAnchors?: Array<{ slideNumber: number; title: string; script: string }>;
  hasCloudPdf?: boolean;
  wikiContext?: { stanceBlock: string; recalledBlock: string; conflictBlock?: string };
}): { staticPrefix: string; dynamicSuffix: string } {
  const { deck, targetSlides, part, getTarget } = params;
  const { tone, speakerNotes, scriptStyle } = currentSettings();
  const styleBlock = speakerStylePrompt(tone, speakerNotes, scriptStyle);
  const brief = formatBriefContext(deck.brief, 12_000);
  const whole = deck.timing
    ? `整场陈述计划 ${spokenTime(deck.timing.talkSec)}，稿子里提到时长时以此为准。`
    : '稿子里不要提整场讲多久。';

  const perSlideCap = Math.max(
    400,
    Math.floor(DECK_COHESIVE_CONTENT_PREFIX_MAX_CHARS / Math.max(1, deck.slides.length)),
  );
  const fullDeckBlock = deck.slides
    .map((s) => {
      const page = pdfPageFor(deck.slides, s);
      const rawText = s.text.trim();
      const body = rawText
        ? rawText.length > perSlideCap
          ? `${rawText.slice(0, perSlideCap)}…`
          : rawText
        : params.hasCloudPdf && page
          ? `（无提取文字，请直接查看随附 PDF 第 ${page} 页画面）`
          : '（本页无提取文字，请结合标题、备注与上下页脉络衔接）';
      const lines = [
        `### P${s.index}${s.hidden ? '（隐藏页）' : ''}${params.hasCloudPdf && page ? `（PDF 第 ${page} 页）` : ''} · ${s.title || `第 ${s.index} 页`}`,
        `- ${roleText(deck.slides, s)}`,
        `- 页面文字：\n${body}`,
        ...(s.notes.trim() ? [`- 演讲者备注：${s.notes.trim().slice(0, 600)}`] : []),
        ...(s.cards?.guidance
          ? [
              `- 已有讲解指导：核心观点「${s.cards.guidance.headline}」｜逻辑：${s.cards.guidance.flow.join(' → ') || '—'}${
                s.cards.guidance.keyFacts.length ? `｜关键数字/名称：${s.cards.guidance.keyFacts.join('；')}` : ''
              }${s.cards.guidance.transition ? `｜过渡语：${s.cards.guidance.transition}` : ''}`,
            ]
          : []),
      ];
      return lines.join('\n');
    })
    .join('\n\n');

  const coachDirective = buildPlaybookScriptCoachDirective(deck.playbookId, deck.deliveryMode);
  const staticPrefix = `## 演示文稿全局设定
- 文稿名称：《${deck.name}》（共 ${deck.slides.length} 页）
- ${whole}${params.hasCloudPdf ? '\n- 已随附整份演示文稿 PDF，请结合每页画面中的图表、架构与文字一起撰写。' : ''}${
    coachDirective ? `\n\n${coachDirective}` : ''
  }

## 全篇各页完整内容（已按页码顺序完整提供，请通盘统筹全局）
${fullDeckBlock}

${styleBlock}${params.wikiContext?.stanceBlock ? `\n\n${params.wikiContext.stanceBlock}` : ''}${brief ? `\n\n${brief}` : ''}`;

  const targetNums = new Set(targetSlides.map((s) => s.index));
  const prevWindowNums = new Set((params.prevWindowAnchors ?? []).map((a) => a.slideNumber));
  const dynamicBlocks: string[] = [];

  const dynamicWikiBlock = mergeWikiDynamicBlock(
    params.wikiContext?.recalledBlock,
    params.wikiContext?.conflictBlock,
  );
  if (dynamicWikiBlock) {
    dynamicBlocks.push(dynamicWikiBlock);
  }
  if (params.narrativeArc?.trim()) {
    dynamicBlocks.push(`## 已确立的全篇叙事主线（请严格延续此脉络）\n${params.narrativeArc.trim()}`);
  }
  if (params.prevWindowAnchors && params.prevWindowAnchors.length > 0) {
    const anchorText = params.prevWindowAnchors
      .map((a) => `- P${a.slideNumber}《${a.title}》完整口播：\n${a.script}`)
      .join('\n\n');
    dynamicBlocks.push(
      `## 紧接本批之前的已定稿口播原文（请紧扣最后一句自然往下接，绝不重复已讲过的背景和开场）\n${anchorText}`,
    );
  }
  if (params.instruction?.trim()) {
    dynamicBlocks.push(`## 演讲者本次额外要求（优先满足）\n${params.instruction.trim()}`);
  }

  const visibleSlides = deck.slides.filter((s) => !s.hidden);
  const posBySlideNum = new Map<number, number>();
  visibleSlides.forEach((s, pos) => posBySlideNum.set(s.index, pos));

  const targetLines = targetSlides.map((s) => {
    const target = getTarget(s);
    const pos = posBySlideNum.get(s.index) ?? -1;
    const prevSlide = pos > 0 ? visibleSlides[pos - 1] : undefined;
    const nextSlide = pos >= 0 && pos < visibleSlides.length - 1 ? visibleSlides[pos + 1] : undefined;

    const hints: string[] = [];
    if (prevSlide && !targetNums.has(prevSlide.index) && !prevWindowNums.has(prevSlide.index)) {
      const tail = deckScriptTail(params.knownScriptsBySlideNumber?.get(prevSlide.index) ?? prevSlide.cards?.verbatim.script);
      if (tail) {
        hints.push(`  - 【上一页已定稿衔接点】P${prevSlide.index}《${prevSlide.title}》结尾：「${tail}」→ 本页顺此自然切入`);
      }
    }
    if (nextSlide && !targetNums.has(nextSlide.index)) {
      const head = deckScriptHead(params.knownScriptsBySlideNumber?.get(nextSlide.index) ?? nextSlide.cards?.verbatim.script);
      if (head) {
        hints.push(`  - 【下一页已定稿衔接点】P${nextSlide.index}《${nextSlide.title}》开头：「${head}」→ 本页收尾自然引向此处`);
      }
    }

    const budgetDesc = target
      ? `计划时长 ${spokenTime(target.sec)}，口播净字数约 ${target.chars} 字（${target.sec < 30 ? '短页：1～2 段、逻辑要点精简为 1～2 条' : '按气口分 2～4 段'}）`
      : `口播净字数 ${DEFAULT_SCRIPT}`;
    return [
      `- **P${s.index}（slideNumber: ${s.index}）**｜${s.title || `第 ${s.index} 页`}｜${budgetDesc}`,
      ...hints,
    ].join('\n');
  });

  const pageLabels = targetSlides.map((s) => `P${s.index}`).join('、');
  dynamicBlocks.push(
    `## 本次需按顺序生成${part === 'script' ? '口播逐字稿' : '提词指导卡与口播逐字稿'}的页面（共 ${targetSlides.length} 页：${pageLabels}）\n请对照上方「全篇各页完整内容」，严格按以下页码顺序与字数预算在 \`slides\` 数组中逐页完整输出，不要漏页、不要合并页：\n\n${targetLines.join('\n')}`,
  );

  return { staticPrefix, dynamicSuffix: dynamicBlocks.join('\n\n') };
}

async function withCohesiveRetry<T>(call: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await call();
    } catch (err) {
      if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) throw err;
      if (err instanceof SyntaxError || isLikelyTruncatedJsonError(err)) throw err;
      const status = err instanceof LlmError ? err.status : -1;
      const isTransientNetwork = status === -1 && err instanceof TypeError;
      if ((!RETRYABLE.has(status) && !isTransientNetwork) || attempt >= 2) throw err;
      const jitter = Math.round(Math.random() * 600);
      await sleepAbortable(2000 * 2 ** attempt + jitter, signal);
    }
  }
}

export async function generateDeckCardsCohesive(params: {
  deck: Deck;
  targetSlides: DeckSlide[];
  model: string;
  part: 'cards' | 'script';
  getTarget: (slide: DeckSlide) => ScriptTarget | null;
  instruction?: string;
  pdfPath?: string;
  wikiContext?: { stanceBlock: string; recalledBlock: string; conflictBlock?: string };
  maxSingleShot?: number;
  windowSize?: number;
  llmConfig?: CardLlmConfig;
  /** Internal / test hook overriding the underlying JSON call. */
  jsonGenerator?: (args: {
    model: string;
    systemPrompt: string;
    parts: Part[];
    schema: object;
    cacheKey: string;
    onText?: (text: string) => void;
    signal?: AbortSignal;
  }) => Promise<{ narrativeArc?: string; slides?: CohesiveDeckSlideEntry[] }>;
  onProgress?: (done: number, total: number) => void;
  onBatchComplete?: (cardsBySlideNumber: Map<number, SlideCards>) => Promise<void> | void;
  signal?: AbortSignal;
}): Promise<{
  narrativeArc: string;
  cardsBySlideNumber: Map<number, SlideCards>;
  missingSlides: DeckSlide[];
}> {
  const { deck, targetSlides, model, part, getTarget } = params;
  const cardsBySlideNumber = new Map<number, SlideCards>();
  if (targetSlides.length === 0) {
    return { narrativeArc: '', cardsBySlideNumber, missingSlides: [] };
  }

  const useCloudPdf = params.llmConfig ? params.llmConfig.useCloudPdfUpload : usesCloudPdfUpload();
  const hasCloudPdf = Boolean(useCloudPdf && deck.pdf?.fileUri);
  const cloudPdfPart: Part | null = hasCloudPdf
    ? { fileData: { mimeType: 'application/pdf', fileUri: deck.pdf!.fileUri } }
    : null;

  const knownScriptsBySlideNumber = new Map<number, string>();
  for (const s of deck.slides) {
    const existing = s.cards?.verbatim.script?.trim();
    if (existing) knownScriptsBySlideNumber.set(s.index, existing);
  }

  const visibleSlides = deck.slides.filter((s) => !s.hidden);
  const queue: DeckSlide[][] = chunkDeckSlides(
    targetSlides,
    params.maxSingleShot ?? DECK_COHESIVE_MAX_SINGLE_SHOT,
    params.windowSize ?? DECK_COHESIVE_WINDOW_SIZE,
  );
  const retriedMissingKeys = new Set<string>();
  const missingSlides: DeckSlide[] = [];
  const totalTargets = targetSlides.length;
  const pbCacheTag =
    deck.playbookId || deck.deliveryMode ? `:${deck.playbookId || 'solution-pitch'}:${deck.deliveryMode || 'auto'}` : '';
  const cacheKey = `aside-deck-cohesive-${part}:${deck.id}${pbCacheTag}`;
  const systemPrompt = withOutputLanguage(
    part === 'script' ? WHOLE_DECK_SCRIPTS_SYSTEM_PROMPT : WHOLE_DECK_CARDS_SYSTEM_PROMPT,
  );
  const schema = part === 'script' ? WHOLE_DECK_SCRIPTS_SCHEMA : WHOLE_DECK_CARDS_SCHEMA;

  const invokeJson =
    params.jsonGenerator ??
    ((a) =>
      callCardJson<{ narrativeArc?: string; slides?: CohesiveDeckSlideEntry[] }>(
        a.model,
        a.systemPrompt,
        a.parts,
        a.schema as Record<string, unknown>,
        {
          cacheKey: a.cacheKey,
          stream: true,
          temperature: 0.68,
          onText: a.onText,
          signal: a.signal,
          llmConfig: params.llmConfig,
          retryMode: 'cohesive',
        },
      ));

  const agySessionRunner = !params.jsonGenerator ? resolveAgySessionRunner(params.llmConfig) : null;
  let cohesiveSession: ManagedAgyJsonSession | null = agySessionRunner
    ? new ManagedAgyJsonSession(
        agySessionRunner,
        `cohesive:${part}:${deck.id}`,
        schema as Record<string, unknown>,
        {
          model: params.llmConfig?.agyModel,
          effort: params.llmConfig?.agyEffort,
          signal: params.signal,
        },
      )
    : null;

  let narrativeArc = '';
  let completedCount = 0;
  let passIndex = 0;

  try {
    while (queue.length > 0) {
      params.signal?.throwIfAborted();
      const chunk = queue.shift()!;
      passIndex += 1;

      const prevWindowAnchors: Array<{ slideNumber: number; title: string; script: string }> = [];
      if (passIndex > 1) {
        const firstPos = visibleSlides.findIndex((s) => s.index === chunk[0].index);
        if (firstPos > 0) {
          for (const prev of visibleSlides.slice(Math.max(0, firstPos - 4), firstPos)) {
            const script = knownScriptsBySlideNumber.get(prev.index);
            if (script) {
              prevWindowAnchors.push({ slideNumber: prev.index, title: prev.title || `第 ${prev.index} 页`, script });
            }
          }
        }
      }

      const { staticPrefix, dynamicSuffix } = buildDeckCohesivePromptParts({
        deck,
        targetSlides: chunk,
        part,
        getTarget,
        instruction: params.instruction,
        narrativeArc: narrativeArc || undefined,
        knownScriptsBySlideNumber,
        prevWindowAnchors: prevWindowAnchors.length > 0 ? prevWindowAnchors : undefined,
        hasCloudPdf,
        wikiContext: params.wikiContext,
      });
      const parts: Part[] = [
        { text: staticPrefix },
        ...(cloudPdfPart ? [cloudPdfPart] : []),
        { text: dynamicSuffix },
      ];

      let streamedRawText = '';
      let lastScannedLen = 0;
      let lastReportedPartial = 0;
      const chunkNumSet = new Set(chunk.map((s) => s.index));

      const handleStreamText = (fullText: string) => {
        streamedRawText = fullText;
        if (fullText.length - lastScannedLen < 80) return;
        lastScannedLen = fullText.length;
        const partial = extractCompletedArrayObjects<CohesiveDeckSlideEntry>(fullText, 'slides');
        let validCount = 0;
        for (const item of partial.items) {
          if (typeof item?.script === 'string' && item.script.trim()) validCount += 1;
        }
        if (validCount > lastReportedPartial) {
          lastReportedPartial = validCount;
          params.onProgress?.(Math.min(totalTargets - 1, completedCount + validCount), totalTargets);
        }
      };

      let rawList: CohesiveDeckSlideEntry[] = [];
      let wasTruncated = false;

      const executeChunkCall = async (): Promise<{ narrativeArc?: string; slides?: CohesiveDeckSlideEntry[] }> => {
        if (cohesiveSession && cohesiveSession.isAlive) {
          const turnPrompt = cohesiveSession.isFirstTurn
            ? `${systemPrompt.trim()}\n\n---\n\n${staticPrefix}\n\n${dynamicSuffix}`
            : `请延续同一演示文稿的全篇叙事风格、全局各页内容与 JSON Schema，不要重复前批已生成页码，仅按以下要求输出本次目标页面：\n\n${dynamicSuffix}`;
          try {
            return await cohesiveSession.sendTurn<{ narrativeArc?: string; slides?: CohesiveDeckSlideEntry[] }>(
              turnPrompt,
              { onText: handleStreamText, signal: params.signal },
            );
          } catch (sessionErr) {
            if (params.signal?.aborted || (sessionErr instanceof Error && sessionErr.name === 'AbortError')) {
              throw sessionErr;
            }
            if (isLikelyTruncatedJsonError(sessionErr)) {
              if (!cohesiveSession.isAlive) {
                await cohesiveSession.close().catch(() => {});
                cohesiveSession = null;
              }
              throw sessionErr;
            }
            // Session disconnected or errored: tear down and fall back cleanly to cold call for this chunk.
            await cohesiveSession.close().catch(() => {});
            cohesiveSession = null;
            streamedRawText = '';
            lastScannedLen = 0;
            lastReportedPartial = 0;
          }
        }
        return invokeJson({
          model,
          systemPrompt,
          parts,
          schema,
          cacheKey,
          onText: handleStreamText,
          signal: params.signal,
        });
      };

      try {
        const res = await executeChunkCall();
        if (!narrativeArc && typeof res?.narrativeArc === 'string' && res.narrativeArc.trim()) {
          narrativeArc = res.narrativeArc.trim();
        }
        rawList = Array.isArray(res?.slides) ? res.slides : [];
      } catch (err) {
        if (params.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) throw err;
        if (!isLikelyTruncatedJsonError(err)) throw err;
        const errPartial =
          typeof (err as { partialText?: unknown })?.partialText === 'string'
            ? (err as { partialText: string }).partialText
            : '';
        const candidateText = streamedRawText.length >= errPartial.length ? streamedRawText : errPartial;
        const salvaged = extractCompletedArrayObjects<CohesiveDeckSlideEntry>(candidateText, 'slides');
        if (!narrativeArc && salvaged.narrativeArc) narrativeArc = salvaged.narrativeArc;
        if (salvaged.items.length > 0) {
          rawList = salvaged.items;
          wasTruncated = true;
        } else if (chunk.length > 6) {
          const mid = Math.ceil(chunk.length / 2);
          queue.unshift(chunk.slice(0, mid), chunk.slice(mid));
          continue;
        } else {
          throw err;
        }
      }

      const bySlideNum = new Map<number, CohesiveDeckSlideEntry>();
      rawList.forEach((entry, i) => {
        if (!entry || typeof entry !== 'object') return;
        const explicitNum = typeof entry.slideNumber === 'number' ? Math.round(entry.slideNumber) : NaN;
        const resolvedNum =
          Number.isInteger(explicitNum) && chunkNumSet.has(explicitNum)
            ? explicitNum
            : rawList.length === chunk.length
              ? chunk[i].index
              : NaN;
        if (Number.isInteger(resolvedNum) && !bySlideNum.has(resolvedNum)) {
          bySlideNum.set(resolvedNum, entry);
        }
      });

      const batchCards = new Map<number, SlideCards>();
      const missingInChunk: DeckSlide[] = [];
      for (const slide of chunk) {
        const entry = bySlideNum.get(slide.index);
        const target = getTarget(slide);
        const maxBold = target && target.chars < 100 ? 2 : 3;
        const script = cleanGeneratedScript(asTrimmedString(entry?.script), maxBold);
        if (!entry || !script) {
          missingInChunk.push(slide);
          continue;
        }
        const guidance: SlideCards['guidance'] =
          part === 'script' && slide.cards?.guidance
            ? slide.cards.guidance
            : {
                headline: (asTrimmedString(entry.guidance?.headline) || slide.title || `第 ${slide.index} 页`).slice(0, 40),
                flow: asTrimmedStringArray(entry.guidance?.flow).slice(0, 4),
                keyFacts: asTrimmedStringArray(entry.guidance?.keyFacts).slice(0, 5),
                transition: asTrimmedString(entry.guidance?.transition).slice(0, 50),
              };
        const cards: SlideCards = {
          guidance,
          verbatim: {
            script,
            ...(target ? { forSec: target.sec, forChars: target.chars } : {}),
          },
        };
        cardsBySlideNumber.set(slide.index, cards);
        batchCards.set(slide.index, cards);
        knownScriptsBySlideNumber.set(slide.index, script);
        completedCount += 1;
      }

      if (batchCards.size > 0) {
        await params.onBatchComplete?.(batchCards);
        params.onProgress?.(completedCount, totalTargets);
      }

      if (missingInChunk.length > 0 && (missingInChunk.length > 3 || (wasTruncated && missingInChunk.length >= 2))) {
        const retryKey = missingInChunk.map((s) => s.index).join(',');
        if (!retriedMissingKeys.has(retryKey)) {
          retriedMissingKeys.add(retryKey);
          if (batchCards.size === 0 && missingInChunk.length > 6) {
            const mid = Math.ceil(missingInChunk.length / 2);
            queue.unshift(missingInChunk.slice(0, mid), missingInChunk.slice(mid));
          } else {
            queue.unshift(missingInChunk);
          }
          continue;
        }
      }

      missingSlides.push(...missingInChunk);
    }
  } finally {
    if (cohesiveSession) {
      await cohesiveSession.close().catch(() => {});
    }
  }

  return { narrativeArc, cardsBySlideNumber, missingSlides };
}

const EXTERNAL_POLISH_SCHEMA = obj({
  edits: {
    type: 'ARRAY',
    description: '仅返回确实需要去 AI 腔或修顺指导卡的页面',
    items: obj({
      slideNumber: num('需要精修的 1-based 页码'),
      script: str('精修后的完整本页口播逐字稿（保留自然气口换行 \\n、1～3 处 **重读**，句末标点前后绝不加 /）'),
      headline: str('仅当该页指导卡标题需修顺时填写，不改则填空字符串 ""'),
      transition: str('仅当该页过渡语需修顺时填写，不改则填空字符串 ""'),
    }),
  },
});

const EXTERNAL_POLISH_SYSTEM_PROMPT = `你是资深的 PPT 讲稿总编辑，负责对被本地体检命中的少量页面做「最小改动 + 信息守恒」去 AI 腔与顺口度精修：
- **优先改顺上嘴节奏与页间衔接**：拆掉无口头路标的分号（\`；\`）长句和超过 30 字的憋气分句，去掉正文里多余的『』括号，把「× / ÷」改成「乘 / 除以」，英文代码/字段后补中文类别缓冲（如「emp_id 这类表信息」），多时间节点页分组提炼关键转折，删掉「前面讲过 / 前面已经交代过 / 这里就不展开说了」元复述套话；若某页开头以「答案是… / 完全不需要…」悬空作答而上一页口播并未发问，补上自然问句再作答或改为独立陈述起手。
- **清除 AI 书面腔与播音套路**：修掉翻案腔（「不是 A，而是 B」「并非……而是……」「看似……实则……」）、口播提示壳与冒号（「换句话说，」「简单来说，」「值得注意的是，」「核心在于：」「说白了，」）、机械过渡套话（「这也解释了为什么」「顺着这个逻辑」）、页尾多余报幕预告（「我们看下一页 / 我们往下看」→ 在上一句结论落地处干脆收住）、大纲标签当台词念（「第一条原状 / 第三步业务变化」）、尾页「感谢聆听」（改为「今天就聊到这，谢谢大家，欢迎提问交流」）、书面翻译腔、顿号过密、装饰性破折号（\`——\`）、空心公文句、拟人空喻、同义词轮换、三句骨架同构与跨页雷同起手式。
- 指导卡 \`headline\` 或 \`transition\` 如同样命中 AI 腔，一并修顺；不改则填空字符串 \`""\`。
- 严守信息守恒：绝不改动真实数字、专有名词与限定词（如「约 / 可能 / 试点」），不顺手重写没有问题的句子。`;

export function buildExternalPolishPrompt(params: {
  deckName: string;
  stylePrompt: string;
  flagged: Array<{ slide: DeckSlide; reasons: string[] }>;
  referenceSlides?: DeckSlide[];
}): string {
  const flaggedSet = new Set(params.flagged.map((f) => f.slide.index));
  const refs = (params.referenceSlides ?? []).filter(
    (s) => !flaggedSet.has(s.index) && Boolean(s.cards?.verbatim.script?.trim()),
  );
  const dump = params.flagged
    .map(({ slide, reasons }) => {
      const c = slide.cards;
      const headline = c?.guidance.headline || '';
      const transition = c?.guidance.transition || '';
      return [
        `### P${String(slide.index).padStart(2, '0')}（slideNumber: ${slide.index}）· ${slide.title || ''}`,
        `【待修问题】：${reasons.join('；')}`,
        `【当前指导卡】：headline=「${headline}」｜transition=「${transition}」`,
        c?.verbatim.script || '',
      ].join('\n');
    })
    .join('\n\n');

  const sections = [
    `演示文稿：《${params.deckName}》`,
    params.stylePrompt,
  ];
  if (refs.length > 0) {
    const refDump = refs
      .map((s) =>
        [
          `### P${String(s.index).padStart(2, '0')}（只读参考，勿修改）· ${s.title || ''}`,
          s.cards?.verbatim.script || '',
        ].join('\n'),
      )
      .join('\n\n');
    sections.push(`## 关联前文参考（仅作去重与衔接对照，只读，绝不要在 edits 中输出这些页）\n${refDump}`);
  }
  sections.push(`## 待精修页面（仅在 edits 中输出修改后的页面）\n${dump}`);
  return sections.join('\n\n');
}

export async function polishExternalDeckCards(params: {
  deck: Deck;
  flagged: Array<{ slide: DeckSlide; reasons: string[] }>;
  referenceSlides?: DeckSlide[];
  model: string;
  signal?: AbortSignal;
  llmConfig?: CardLlmConfig;
}): Promise<Map<number, SlideCards>> {
  const out = new Map<number, SlideCards>();
  if (params.flagged.length === 0) return out;
  const { tone, speakerNotes, scriptStyle } = currentSettings();
  const flaggedByIndex = new Map(params.flagged.map((f) => [f.slide.index, f]));
  const prompt = buildExternalPolishPrompt({
    deckName: params.deck.name,
    stylePrompt: speakerStylePrompt(tone, speakerNotes, scriptStyle),
    flagged: params.flagged,
    referenceSlides: params.referenceSlides,
  });

  const res = await callCardJson<{
    edits?: Array<{ slideNumber?: number; script?: string; headline?: string; transition?: string }>;
  }>(params.model, withOutputLanguage(EXTERNAL_POLISH_SYSTEM_PROMPT), [{ text: prompt }], EXTERNAL_POLISH_SCHEMA, {
    signal: params.signal,
    temperature: 0.35,
    llmConfig: params.llmConfig,
    retryMode: 'none',
  });
  for (const ed of res?.edits ?? []) {
    const numKey = Math.round(Number(ed?.slideNumber) || 0);
    const entry = flaggedByIndex.get(numKey);
    const existing = entry?.slide.cards;
    if (!entry || !existing) continue;
    const targetChars = existing.verbatim.forChars ?? 200;
    const cleaned = ed?.script ? cleanGeneratedScript(String(ed.script), targetChars < 100 ? 2 : 3) : '';
    const nextHeadline = (ed?.headline || '').trim();
    const nextTransition = (ed?.transition || '').trim();
    const scriptChanged = Boolean(cleaned && cleaned !== existing.verbatim.script);
    const guidanceChanged = Boolean(
      (nextHeadline && nextHeadline !== existing.guidance.headline) ||
        (nextTransition && nextTransition !== existing.guidance.transition),
    );
    if (!scriptChanged && !guidanceChanged) continue;
    out.set(numKey, {
      guidance: {
        ...existing.guidance,
        ...(nextHeadline ? { headline: nextHeadline.slice(0, 40) } : {}),
        ...(nextTransition ? { transition: nextTransition.slice(0, 50) } : {}),
      },
      verbatim: {
        ...existing.verbatim,
        ...(scriptChanged ? { script: cleaned } : {}),
      },
    });
  }
  return out;
}
