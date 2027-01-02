import { randomUUID } from 'crypto';
import { app, safeStorage } from 'electron';
import { accessSync, constants as fsConstants, existsSync, statSync } from 'fs';
import { chmod, copyFile, mkdir, readFile, rename, unlink, writeFile } from 'fs/promises';
import * as path from 'path';
import {
  buildCliCandidatePaths, expandCliExecutableNames, invalidateCliEnvCaches, readEnvPathValue, readRegisteredWindowsPath, windowsAgyCandidates,
} from './cli-runtime';
import { isLocalEndpoint } from './llm-json';
import { languagePreference, resolveUiLocale, setUiLocale, tr, type LanguagePreference } from './i18n';
import { SPEECH_RATES } from './pace';
import { DEFAULT_BANNED_WORDS, LEGACY_DEFAULT_BANNED_WORDS } from './script-style';
import {
  createDefaultShortcutStatus,
  findShortcutConflict,
  isShortcutCustomized,
  normalizePlatformAccelerator,
  resolveShortcutBindings,
  SHORTCUT_ACTION_IDS,
  SHORTCUT_DEFAULTS,
  validateShortcutAccelerator,
} from './shortcuts';
import {
  AgyEffortLevel,
  CardMode,
  CoachSettings,
  CoachSettingsView,
  CodexEffortLevel,
  ConsoleSettings,
  ConsoleTheme,
  CustomSpeakingStyle,
  DisplayTopologyProfile,
  HudAppearance,
  HudDock,
  HudStyle,
  ImageGenProvider,
  ImageGenSettings,
  ImageGenSettingsView,
  KeySource,
  LlmProfile,
  LlmProfileView,
  LlmProvider,
  LlmSettings,
  LlmSettingsView,
  LlmThinkingEffort,
  MirrorProtectionPolicy,
  ModelSettings,
  PaceSettings,
  PresentationDisplayConfig,
  PrompterMode,
  PrompterSettings,
  ResolvedConsoleSettings,
  ScriptLayout,
  ScriptStyleSettings,
  SettingsPatch,
  SettingsView,
  ShortcutBindings,
  ShortcutPatch,
  ShortcutStatusMap,
  SpeakingTone,
  SpeakingTrait,
  SpokenTermAlias,
  StagePointerMode,
  StagePointerPrefs,
  StagePointerStyle,
  StudioAgentEngine,
  StudioAgentSettings,
  StudioAgentSettingsView,
  StudioChatChannel,
  StudioScriptModelSelection,
  TtsProvider,
  TtsSettings,
  TtsSettingsView,
  WikiChatEffortLevel,
  WikiChatModelSelection,
  WikiCompilerModelSelection,
} from './types';

export const DEFAULT_MODEL = 'gemini-pro-latest';
export const MAX_CONCURRENCY = 8;

// settings.json in the app data folder. API keys are encrypted with the macOS Keychain
// (safeStorage) when available. If system encryption is unavailable, newly entered keys stay
// in memory for the current run only (`sessionOnly: true`) and are never written in plaintext.
type StoredKey = { encrypted: boolean; value: string; sessionOnly?: boolean };

interface StoredLlmProfile {
  id: string;
  name: string;
  provider: LlmProvider;
  baseUrl?: string;
  model?: string;
  assistModel?: string;
  vision?: boolean;
  thinkingEffort?: LlmThinkingEffort;
  apiKey?: StoredKey;
}

interface StoredImageApiKeyScope {
  provider: ImageGenProvider;
  origin?: string;
}

interface StoredTtsApiKeyScope {
  provider: TtsProvider;
  origin?: string;
}

interface StoredSettings {
  uiLanguage?: LanguagePreference;
  apiKey?: StoredKey;
  llmApiKey?: StoredKey; // for the OpenAI-compatible card & Q&A LLM endpoint
  imageApiKey?: StoredKey; // for the Studio image generation API endpoint
  imageApiKeyScope?: StoredImageApiKeyScope; // binds imageApiKey to its saved provider (+ OpenAI origin)
  ttsApiKey?: StoredKey; // for the optional dedicated TTS API endpoint
  ttsApiKeyScope?: StoredTtsApiKeyScope; // binds ttsApiKey to its saved provider (+ endpoint origin)
  openaiApiKey?: StoredKey; // for the OpenAI-compatible transcription endpoint
  qwenApiKey?: StoredKey; // Alibaba Cloud Bailian (DashScope), for Qwen3-ASR
  llm?: Partial<LlmSettings>;
  llmProfiles?: StoredLlmProfile[];
  activeLlmProfileId?: string;
  imageGen?: Partial<ImageGenSettings>;
  tts?: Partial<TtsSettings>;
  studioAgent?: Partial<StudioAgentSettings>;
  wikiCompilerModel?: WikiCompilerModelSelection | null;
  coach?: Partial<CoachSettings>;
  model?: string;
  concurrency?: number;
  tone?: SpeakingTone;
  speakerNotes?: string;
  scriptStyle?: ScriptStyleSettings;
  prompter?: Partial<PrompterSettings>;
  console?: Partial<ConsoleSettings>;
  hud?: Partial<HudAppearance>;
  displayPolicy?: MirrorProtectionPolicy;
  autoExtendOnFullMirror?: boolean;
  displayProfiles?: Record<string, DisplayTopologyProfile>;
  pointer?: Partial<StagePointerPrefs>;
  pace?: Partial<PaceSettings>;
  shortcuts?: ShortcutPatch;
  assetAutoTag?: boolean;
  extractPlaybookWithTemplate?: boolean;
}

export const IMAGE_GEN_DEFAULTS: ImageGenSettings = {
  provider: 'codex',
  codexBin: '',
  geminiModel: 'gemini-2.5-flash-image',
  openaiBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  openaiModel: 'wanx2.1-t2i-turbo',
};

export const TTS_DEFAULTS: TtsSettings = {
  provider: 'gemini',
  geminiModel: 'gemini-3.8-flash-tts',
  geminiVoice: 'Kore',
  qwenBaseUrl: 'https://dashscope.aliyuncs.com',
  qwenModel: 'qwen3-tts-flash',
  qwenVoice: 'Cherry',
  openaiBaseUrl: 'https://api.openai.com/v1',
  openaiModel: 'gpt-4o-mini-tts',
  openaiVoice: 'coral',
  systemVoice: '',
  speed: 1.0,
};

export const STUDIO_AGENT_DEFAULTS: StudioAgentSettings = {
  engine: 'builtin',
  cliBin: '',
  codexModel: '',
  codexEffort: '',
  claudeBin: '',
  claudeModel: '',
  agyBin: '',
  agyModel: '',
  agyEffort: '',
  favoriteModels: {},
  scriptModel: null,
};

export const LLM_DEFAULTS: LlmSettings = {
  provider: 'gemini',
  baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  model: 'qwen-vl-max',
  assistModel: 'qwen-plus',
  vision: true,
  thinkingEffort: '',
};

const LLM_THINKING_EFFORTS: LlmThinkingEffort[] = ['', 'low', 'medium', 'high'];

function normalizeLlmThinkingEffort(v: unknown): LlmThinkingEffort {
  return typeof v === 'string' && LLM_THINKING_EFFORTS.includes(v as LlmThinkingEffort)
    ? (v as LlmThinkingEffort)
    : '';
}

function inferOpenAiProfileName(baseUrl: string): string {
  if (isDashScopeUrl(baseUrl)) return tr('阿里云百炼');
  const host = parseHostname(baseUrl);
  if (isHostOrSubdomain(host, 'deepseek.com')) return 'DeepSeek';
  if (isHostOrSubdomain(host, 'siliconflow.cn')) return tr('硅基流动');
  if (isHostOrSubdomain(host, 'openrouter.ai')) return 'OpenRouter';
  if (host === 'api.openai.com') return 'OpenAI';
  if (isLocalEndpoint(baseUrl)) return tr('本机 Ollama');
  return tr('OpenAI 兼容');
}

export const PROMPTER_DEFAULTS: PrompterSettings = {
  autoShowOnPresent: true,
  mode: 'verbatim',
  scriptLayout: 'beats',
};

export const DEFAULT_CONSOLE_FILL_SCREEN = true;
export const DEFAULT_CONSOLE_SPLIT_RATIO = 58;
export const MIN_CONSOLE_SPLIT_RATIO = 34;
export const MAX_CONSOLE_SPLIT_RATIO = 72;
export const DEFAULT_CONSOLE_SLIDE_STRIP_OPEN = false;

export function clampConsoleSplitRatio(
  raw: unknown,
  fallback = DEFAULT_CONSOLE_SPLIT_RATIO,
): number {
  const safeFallback =
    typeof fallback === 'number' && Number.isFinite(fallback)
      ? Math.max(MIN_CONSOLE_SPLIT_RATIO, Math.min(MAX_CONSOLE_SPLIT_RATIO, Math.round(fallback)))
      : DEFAULT_CONSOLE_SPLIT_RATIO;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return safeFallback;
  return Math.max(MIN_CONSOLE_SPLIT_RATIO, Math.min(MAX_CONSOLE_SPLIT_RATIO, Math.round(raw)));
}

export const CONSOLE_DEFAULTS: ResolvedConsoleSettings = {
  theme: 'dark',
  fontSize: 20,
  fillScreen: DEFAULT_CONSOLE_FILL_SCREEN,
  splitRatio: DEFAULT_CONSOLE_SPLIT_RATIO,
  slideStripOpen: DEFAULT_CONSOLE_SLIDE_STRIP_OPEN,
};

export const HUD_DEFAULTS: HudAppearance = { style: 'glass', fontSize: 15, width: 680, opacity: 0.9, dock: 'top', displayId: null, scriptLayout: 'beats' };

export const DEFAULT_DISPLAY_POLICY: MirrorProtectionPolicy = 'smart-isolate';
export const DEFAULT_AUTO_EXTEND_ON_FULL_MIRROR = true;
export const DEFAULT_PRESENTATION_DISPLAY_CONFIG: PresentationDisplayConfig = {
  stageDisplayId: 'auto',
  prompterMode: 'console',
  prompterDisplayId: 'auto',
};
export const DEFAULT_STAGE_POINTER_PREFS: StagePointerPrefs = {
  mode: 'hover',
  style: 'laser',
};
export const MAX_DISPLAY_PROFILES = 16;
export const DISPLAY_FINGERPRINT_RE = /^[a-f0-9]{8,64}$/;

const MIRROR_PROTECTION_POLICIES: readonly MirrorProtectionPolicy[] = [
  'smart-isolate',
  'strict-all',
  'warn-only',
];
const PROMPTER_MODES: readonly PrompterMode[] = ['console', 'hud', 'none'];
const STAGE_POINTER_MODES: readonly StagePointerMode[] = ['hover', 'press', 'off'];
const STAGE_POINTER_STYLES: readonly StagePointerStyle[] = ['laser', 'cursor'];

function isValidDisplayTargetId(raw: unknown): raw is number | 'auto' {
  return raw === 'auto' || (typeof raw === 'number' && Number.isSafeInteger(raw));
}

function isValidPrompterMode(raw: unknown): raw is PrompterMode {
  return typeof raw === 'string' && PROMPTER_MODES.includes(raw as PrompterMode);
}

export function normalizeMirrorPolicy(raw: unknown): MirrorProtectionPolicy {
  return typeof raw === 'string' && MIRROR_PROTECTION_POLICIES.includes(raw as MirrorProtectionPolicy)
    ? (raw as MirrorProtectionPolicy)
    : DEFAULT_DISPLAY_POLICY;
}

export function normalizeAutoExtendOnFullMirror(raw: unknown): boolean {
  return typeof raw === 'boolean' ? raw : DEFAULT_AUTO_EXTEND_ON_FULL_MIRROR;
}

export function normalizePresentationDisplayConfig(raw: unknown): PresentationDisplayConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_PRESENTATION_DISPLAY_CONFIG };
  }
  const rec = raw as Record<string, unknown>;
  return {
    stageDisplayId: isValidDisplayTargetId(rec.stageDisplayId)
      ? rec.stageDisplayId
      : DEFAULT_PRESENTATION_DISPLAY_CONFIG.stageDisplayId,
    prompterMode: isValidPrompterMode(rec.prompterMode)
      ? rec.prompterMode
      : DEFAULT_PRESENTATION_DISPLAY_CONFIG.prompterMode,
    prompterDisplayId: isValidDisplayTargetId(rec.prompterDisplayId)
      ? rec.prompterDisplayId
      : DEFAULT_PRESENTATION_DISPLAY_CONFIG.prompterDisplayId,
  };
}

export function normalizeDisplayProfiles(raw: unknown): Record<string, DisplayTopologyProfile> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const valid: Array<{ profile: DisplayTopologyProfile; order: number }> = [];
  let order = 0;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!DISPLAY_FINGERPRINT_RE.test(key)) continue;
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const rec = value as Record<string, unknown>;
    if (rec.fingerprint !== undefined && rec.fingerprint !== key) continue;
    if (!isValidDisplayTargetId(rec.stageDisplayId)) continue;
    if (!isValidDisplayTargetId(rec.prompterDisplayId)) continue;
    if (!isValidPrompterMode(rec.prompterMode)) continue;
    let updatedAt = 0;
    if (rec.updatedAt !== undefined) {
      if (typeof rec.updatedAt !== 'number' || !Number.isFinite(rec.updatedAt) || rec.updatedAt < 0) {
        continue;
      }
      updatedAt = Math.floor(rec.updatedAt);
    }
    valid.push({
      profile: {
        fingerprint: key,
        stageDisplayId: rec.stageDisplayId,
        prompterMode: rec.prompterMode,
        prompterDisplayId: rec.prompterDisplayId,
        updatedAt,
      },
      order: order++,
    });
  }
  valid.sort((a, b) => {
    if (b.profile.updatedAt !== a.profile.updatedAt) {
      return b.profile.updatedAt - a.profile.updatedAt;
    }
    return b.order - a.order;
  });
  const out: Record<string, DisplayTopologyProfile> = {};
  for (const item of valid.slice(0, MAX_DISPLAY_PROFILES)) {
    out[item.profile.fingerprint] = item.profile;
  }
  return out;
}

export function normalizeStagePointerPrefs(raw: unknown): StagePointerPrefs {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_STAGE_POINTER_PREFS };
  }
  const rec = raw as Record<string, unknown>;
  const mode: StagePointerMode =
    typeof rec.mode === 'string' && STAGE_POINTER_MODES.includes(rec.mode as StagePointerMode)
      ? (rec.mode as StagePointerMode)
      : DEFAULT_STAGE_POINTER_PREFS.mode;
  const style: StagePointerStyle =
    typeof rec.style === 'string' && STAGE_POINTER_STYLES.includes(rec.style as StagePointerStyle)
      ? (rec.style as StagePointerStyle)
      : DEFAULT_STAGE_POINTER_PREFS.style;
  return { mode, style };
}

// Flash-Lite without thinking transcribes a 5-second clip in about 2 seconds; Flash writes the hints.
export const COACH_DEFAULTS: CoachSettings = {
  provider: 'gemini',
  geminiModel: 'gemini-flash-lite-latest',
  openaiBaseUrl: 'https://api.openai.com/v1',
  openaiModel: 'gpt-4o-mini-transcribe',
  qwenBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  qwenModel: 'qwen3-asr-flash',
  language: 'zh',
  hotwords: '',
  assistModel: 'gemini-flash-latest',
  deviceId: '',
  stallSeconds: 6,
  showTranscript: true,
  followScript: false,
  meetingDefaultMode: 'online',
  persona: 'calm',
  personaName: '小提',
};

export const PACE_DEFAULTS: PaceSettings = { autoStart: true, milestones: [5, 2, 1], showClock: true, aheadHints: true, speechRate: 240 };
export const PACE_MILESTONES = [10, 5, 3, 2, 1];

const HUD_STYLES: HudStyle[] = ['glass', 'light', 'contrast', 'caption'];
const HUD_DOCKS: HudDock[] = ['top', 'bottom', 'left', 'right'];
const SPEAKING_TONES: SpeakingTone[] = ['demo', 'natural', 'executive', 'keynote', 'concise'];
const SPEAKING_TRAITS = new Set<SpeakingTrait>([
  'anticipate_objections',
  'edge_case_proof',
  'human_analogy',
  'pain_before_solution',
  'flowing_cadence',
  'conclusion_first',
]);

function sanitizeTraits(raw: unknown): SpeakingTrait[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: SpeakingTrait[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && SPEAKING_TRAITS.has(item as SpeakingTrait) && !out.includes(item as SpeakingTrait)) {
      out.push(item as SpeakingTrait);
    }
  }
  return out;
}

function isExactLegacyDefaultBannedWords(words: string[]): boolean {
  if (words.length !== LEGACY_DEFAULT_BANNED_WORDS.length) return false;
  return words.every((w, i) => w === LEGACY_DEFAULT_BANNED_WORDS[i]);
}

function sanitizeBannedWords(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const clean = item.trim().slice(0, 24);
    if (clean && !out.includes(clean)) out.push(clean);
    if (out.length >= 40) break;
  }
  if (isExactLegacyDefaultBannedWords(out)) {
    return [...DEFAULT_BANNED_WORDS];
  }
  return out;
}

function sanitizeSpokenAliases(raw: unknown): SpokenTermAlias[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const out: SpokenTermAlias[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Partial<SpokenTermAlias>;
    const term = typeof rec.term === 'string' ? rec.term.trim().slice(0, 48) : '';
    const spoken = typeof rec.spoken === 'string' ? rec.spoken.trim().slice(0, 80) : '';
    if (!term || !spoken) continue;
    const key = term.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ term, spoken });
    if (out.length >= 40) break;
  }
  return out;
}

function sanitizeCustomStyles(raw: unknown): CustomSpeakingStyle[] {
  if (!Array.isArray(raw)) return [];
  const out: CustomSpeakingStyle[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Partial<CustomSpeakingStyle>;
    const id = typeof rec.id === 'string' ? rec.id.trim().slice(0, 64) : '';
    const name = typeof rec.name === 'string' ? rec.name.trim().slice(0, 32) : '';
    const instruction = typeof rec.instruction === 'string' ? rec.instruction.trim().slice(0, 2000) : '';
    if (!id || !name || seen.has(id)) continue;
    seen.add(id);
    const traits = sanitizeTraits(rec.traits);
    const bannedWords = sanitizeBannedWords(rec.bannedWords);
    const spokenAliases = sanitizeSpokenAliases(rec.spokenAliases);
    out.push({
      id,
      name,
      description: typeof rec.description === 'string' ? rec.description.trim().slice(0, 120) : '',
      instruction,
      ...(typeof rec.referenceSample === 'string' && rec.referenceSample.trim()
        ? { referenceSample: rec.referenceSample.trim().slice(0, 3000) }
        : {}),
      ...(typeof rec.audienceGreeting === 'string' && rec.audienceGreeting.trim()
        ? { audienceGreeting: rec.audienceGreeting.trim().slice(0, 40) }
        : {}),
      ...(traits ? { traits } : {}),
      ...(bannedWords ? { bannedWords } : {}),
      ...(spokenAliases && spokenAliases.length > 0 ? { spokenAliases } : {}),
    });
    if (out.length >= 20) break;
  }
  return out;
}

export function scriptStyleSettings(src: StoredSettings = stored): ScriptStyleSettings {
  const raw = src.scriptStyle;
  if (!raw || typeof raw !== 'object') return {};
  const customStyles = sanitizeCustomStyles(raw.customStyles);
  const activeCustomStyleId =
    typeof raw.activeCustomStyleId === 'string' && customStyles.some((s) => s.id === raw.activeCustomStyleId)
      ? raw.activeCustomStyleId
      : '';
  const traits = sanitizeTraits(raw.traits);
  const bannedWords = sanitizeBannedWords(raw.bannedWords);
  const spokenAliases = sanitizeSpokenAliases(raw.spokenAliases);
  return {
    ...(activeCustomStyleId ? { activeCustomStyleId } : {}),
    ...(typeof raw.audienceGreeting === 'string' && raw.audienceGreeting.trim()
      ? { audienceGreeting: raw.audienceGreeting.trim().slice(0, 40) }
      : {}),
    ...(traits !== undefined ? { traits } : {}),
    ...(bannedWords !== undefined ? { bannedWords } : {}),
    ...(spokenAliases !== undefined ? { spokenAliases } : {}),
    ...(typeof raw.referenceSample === 'string' && raw.referenceSample.trim()
      ? { referenceSample: raw.referenceSample.trim().slice(0, 3000) }
      : {}),
    ...(customStyles.length > 0 ? { customStyles } : {}),
  };
}

const file = () => path.join(process.env.SETTINGS_TEST_ROOT || app.getPath('userData'), 'settings.json');

let stored: StoredSettings = {};
const opened = new Map<string, string>(); // encrypted value → the key, so the keychain is asked once
const failedDecrypts = new Set<string>(); // encrypted values that failed safeStorage decryption (negative cache)
const sessionOnlyKeys = new Map<string, string>(); // opaque session token → plaintext key kept in memory only
let keychainAvailable: boolean | null = null;
let liveShortcutStatus: ShortcutStatusMap = createDefaultShortcutStatus();

export function hasFailedKeyDecrypts(): boolean {
  return failedDecrypts.size > 0;
}

export function shortcutBindings(): ShortcutBindings {
  return resolveShortcutBindings(stored.shortcuts);
}

export function setShortcutStatus(status: ShortcutStatusMap) {
  liveShortcutStatus = { ...status };
}

export function shortcutStatus(): ShortcutStatusMap {
  return { ...liveShortcutStatus };
}

async function backupCorruptSettingsFile(settingsPath: string, rawText: string | null): Promise<string | null> {
  const ts = Date.now();
  const baseBackup = `${settingsPath}.corrupt.${ts}`;
  const backupPath = existsSync(baseBackup) ? `${baseBackup}-${randomUUID().slice(0, 6)}` : baseBackup;
  try {
    if (rawText !== null) {
      await writeFile(backupPath, rawText, { mode: 0o600 });
    } else {
      await copyFile(settingsPath, backupPath);
      await chmod(backupPath, 0o600).catch(() => {});
    }
    return backupPath;
  } catch (err) {
    console.warn(`[settings] failed to back up corrupt settings file ${settingsPath}:`, err);
    return null;
  }
}

const TOP_LEVEL_KEY_FIELDS = [
  'apiKey',
  'llmApiKey',
  'imageApiKey',
  'ttsApiKey',
  'openaiApiKey',
  'qwenApiKey',
] as const;
type TopLevelKeyField = (typeof TOP_LEVEL_KEY_FIELDS)[number];

function collectLiveKeys(src: StoredSettings): { encrypted: Set<string>; session: Set<string> } {
  const encrypted = new Set<string>();
  const session = new Set<string>();
  const record = (key?: StoredKey) => {
    if (!key || typeof key.value !== 'string') return;
    if (key.sessionOnly) session.add(key.value);
    else if (key.encrypted) encrypted.add(key.value);
  };
  for (const field of TOP_LEVEL_KEY_FIELDS) {
    record(src[field]);
  }
  if (Array.isArray(src.llmProfiles)) {
    for (const p of src.llmProfiles) record(p?.apiKey);
  }
  return { encrypted, session };
}

function pruneKeyCaches(src: StoredSettings): void {
  const live = collectLiveKeys(src);
  for (const k of opened.keys()) {
    if (!live.encrypted.has(k)) opened.delete(k);
  }
  for (const k of failedDecrypts) {
    if (!live.encrypted.has(k)) failedDecrypts.delete(k);
  }
  for (const k of sessionOnlyKeys.keys()) {
    if (!live.session.has(k)) sessionOnlyKeys.delete(k);
  }
}

const RETRYABLE_WIN_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

async function writeSettingsAtomic(src: StoredSettings): Promise<void> {
  const target = file();
  const payload = JSON.stringify(serializeStoredForDisk(src), null, 2);
  await mkdir(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, payload, { mode: 0o600 });
    let lastErr: unknown;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        await rename(tmp, target);
        return;
      } catch (err) {
        lastErr = err;
        const code = (err as NodeJS.ErrnoException)?.code;
        if (process.platform === 'win32' && code && RETRYABLE_WIN_RENAME_CODES.has(code)) {
          await new Promise((r) => setTimeout(r, 30 * (attempt + 1)));
          continue;
        }
        throw err;
      }
    }
    // Final Windows fallback if Defender/indexer holds a brief lock blocking rename over target.
    if (process.platform === 'win32') {
      await writeFile(target, payload, { mode: 0o600 });
      await unlink(tmp).catch(() => {});
      return;
    }
    throw lastErr;
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

function keyNeedsSafeStorage(key?: StoredKey): boolean {
  if (!key || typeof key !== 'object' || typeof key.value !== 'string') return false;
  if (key.sessionOnly) return false;
  return key.value.trim().length > 0;
}

function hasStoredKeysNeedingSafeStorage(src: StoredSettings): boolean {
  if (TOP_LEVEL_KEY_FIELDS.some((field) => keyNeedsSafeStorage(src[field]))) {
    return true;
  }
  if (Array.isArray(src.llmProfiles)) {
    for (const p of src.llmProfiles) {
      if (p && typeof p === 'object' && keyNeedsSafeStorage(p.apiKey)) return true;
    }
  }
  return false;
}

async function probeKeychainAvailability(): Promise<boolean> {
  try {
    keychainAvailable = Boolean(
      safeStorage?.isAsyncEncryptionAvailable && (await safeStorage.isAsyncEncryptionAvailable()),
    );
  } catch {
    keychainAvailable = false;
  }
  return keychainAvailable;
}

function systemLanguage() {
  return app?.getPreferredSystemLanguages?.()?.[0] ?? app?.getLocale?.();
}

function applyUiLanguage() {
  setUiLocale(resolveUiLocale(languagePreference(stored.uiLanguage), systemLanguage()));
}

function defaultTranscriptionLanguage() {
  return resolveUiLocale('system', systemLanguage()) === 'en' ? 'en' : 'zh';
}

export async function loadSettings() {
  opened.clear();
  failedDecrypts.clear();
  sessionOnlyKeys.clear();
  keychainAvailable = null;
  invalidateCliDetectionCache();
  if (process.platform === 'win32') await refreshWindowsAgyPath();
  const settingsPath = file();
  let rawText: string | null = null;
  try {
    rawText = await readFile(settingsPath, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      // Seed new English installations once. Never infer a speaker's language
      // from a UI switch or rewrite the defaults of an existing profile.
      stored = defaultTranscriptionLanguage() === 'en' ? { coach: { language: 'en' } } : {};
    } else {
      const backup = await backupCorruptSettingsFile(settingsPath, null);
      console.warn(
        `[settings] failed to read ${settingsPath} (${code || 'unknown error'}); resetting to defaults${backup ? ` (backup: ${backup})` : ''}:`,
        err,
      );
      stored = {};
    }
  }
  if (rawText !== null) {
    try {
      const parsed = JSON.parse(rawText) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        stored = parsed as StoredSettings;
      } else {
        const backup = await backupCorruptSettingsFile(settingsPath, rawText);
        console.warn(
          `[settings] ${settingsPath} contained non-object JSON; resetting to defaults${backup ? ` (backup: ${backup})` : ''}`,
        );
        stored = {};
      }
    } catch (err) {
      const backup = await backupCorruptSettingsFile(settingsPath, rawText);
      console.warn(
        `[settings] ${settingsPath} contains invalid JSON; resetting to defaults${backup ? ` (backup: ${backup})` : ''}:`,
        err,
      );
      stored = {};
    }
  }

  if (stored.displayPolicy !== undefined) {
    stored.displayPolicy = normalizeMirrorPolicy(stored.displayPolicy);
  }
  if (stored.autoExtendOnFullMirror !== undefined) {
    stored.autoExtendOnFullMirror = normalizeAutoExtendOnFullMirror(stored.autoExtendOnFullMirror);
  }
  if (stored.displayProfiles !== undefined) {
    const normalizedProfiles = normalizeDisplayProfiles(stored.displayProfiles);
    if (Object.keys(normalizedProfiles).length > 0) {
      stored.displayProfiles = normalizedProfiles;
    } else {
      delete stored.displayProfiles;
    }
  }
  if (stored.pointer !== undefined) {
    stored.pointer = normalizeStagePointerPrefs(stored.pointer);
  }
  if (stored.console !== undefined) {
    if (!stored.console || typeof stored.console !== 'object' || Array.isArray(stored.console)) {
      delete stored.console;
    } else {
      const normalizedConsole: Partial<ConsoleSettings> = {};
      if (stored.console.theme === 'dark' || stored.console.theme === 'light') {
        normalizedConsole.theme = stored.console.theme;
      }
      if (typeof stored.console.fontSize === 'number' && Number.isFinite(stored.console.fontSize)) {
        normalizedConsole.fontSize = Math.max(16, Math.min(30, Math.round(stored.console.fontSize)));
      }
      if (typeof stored.console.fillScreen === 'boolean') {
        normalizedConsole.fillScreen = stored.console.fillScreen;
      }
      if (typeof stored.console.splitRatio === 'number' && Number.isFinite(stored.console.splitRatio)) {
        normalizedConsole.splitRatio = clampConsoleSplitRatio(stored.console.splitRatio);
      }
      if (typeof stored.console.slideStripOpen === 'boolean') {
        normalizedConsole.slideStripOpen = stored.console.slideStripOpen;
      }
      if (Object.keys(normalizedConsole).length > 0) {
        stored.console = normalizedConsole;
      } else {
        delete stored.console;
      }
    }
  }

  applyUiLanguage();
  // Defer macOS Keychain / safeStorage probing on cold start when there are no persisted keys
  // to decrypt or migrate, avoiding blocking OS Keychain prompts before any window opens.
  if (!hasStoredKeysNeedingSafeStorage(stored)) {
    pruneKeyCaches(stored);
    return;
  }

  await probeKeychainAvailability();

  let needsMigrationSave = false;
  const inflightOpens = new Map<string, Promise<{ key?: StoredKey; migrated: boolean }>>();
  const openAndMaybeMigrate = async (key?: StoredKey): Promise<StoredKey | undefined> => {
    const cacheKey = key?.encrypted && typeof key.value === 'string' && key.value.trim() ? key.value : null;
    if (cacheKey) {
      let pending = inflightOpens.get(cacheKey);
      if (!pending) {
        pending = openKey(key);
        inflightOpens.set(cacheKey, pending);
      }
      const res = await pending;
      if (res.migrated) needsMigrationSave = true;
      return res.key;
    }
    const res = await openKey(key);
    if (res.migrated) needsMigrationSave = true;
    return res.key;
  };

  const openedTopLevel = await Promise.all(
    TOP_LEVEL_KEY_FIELDS.map((field) => openAndMaybeMigrate(stored[field])),
  );
  TOP_LEVEL_KEY_FIELDS.forEach((field, idx) => {
    const val = openedTopLevel[idx];
    if (val) stored[field] = val;
  });

  if (Array.isArray(stored.llmProfiles)) {
    await Promise.all(
      stored.llmProfiles.map(async (p) => {
        if (!p || typeof p !== 'object' || !p.apiKey) return;
        const migrated = await openAndMaybeMigrate(p.apiKey);
        if (migrated) p.apiKey = migrated;
      }),
    );
  }

  pruneKeyCaches(stored);

  if (needsMigrationSave) {
    const snapshot = structuredClone(stored);
    const run = settingsWriteQueue.then(() => writeSettingsAtomic(snapshot));
    settingsWriteQueue = run.catch(() => {});
    await run.catch((err) => {
      console.warn('[settings] failed to persist migrated/re-encrypted keys:', err);
    });
  }
}

async function openKey(key?: StoredKey): Promise<{ key?: StoredKey; migrated: boolean }> {
  if (!key || typeof key.value !== 'string') return { key, migrated: false };
  if (key.sessionOnly) return { key, migrated: false };
  if (!key.encrypted) {
    const plain = key.value.trim();
    if (plain && keychainAvailable && typeof safeStorage?.encryptStringAsync === 'function') {
      try {
        const encrypted = (await safeStorage.encryptStringAsync(plain)).toString('base64');
        opened.set(encrypted, plain);
        failedDecrypts.delete(encrypted);
        return { key: { encrypted: true, value: encrypted }, migrated: true };
      } catch {
        // Keep readable in memory if keychain encryption declines
      }
    }
    return { key, migrated: false };
  }
  if (!key.value.trim()) return { key, migrated: false };
  if (opened.has(key.value) || failedDecrypts.has(key.value)) {
    return { key, migrated: false };
  }
  if (!keychainAvailable || typeof safeStorage?.decryptStringAsync !== 'function') {
    return { key, migrated: false };
  }
  try {
    const decrypted = (await safeStorage.decryptStringAsync(Buffer.from(key.value, 'base64'))) as
      | { result: string; shouldReEncrypt?: boolean }
      | string;
    const plain = typeof decrypted === 'string' ? decrypted : decrypted?.result;
    const shouldReEncrypt = typeof decrypted === 'object' && decrypted !== null && Boolean(decrypted.shouldReEncrypt);
    if (typeof plain !== 'string') {
      failedDecrypts.add(key.value);
      return { key, migrated: false };
    }
    if (shouldReEncrypt && keychainAvailable && typeof safeStorage?.encryptStringAsync === 'function') {
      try {
        const reEncrypted = (await safeStorage.encryptStringAsync(plain)).toString('base64');
        opened.set(reEncrypted, plain);
        failedDecrypts.delete(reEncrypted);
        return { key: { encrypted: true, value: reEncrypted }, migrated: true };
      } catch {
        // Fall back to keeping decrypted original key in cache
      }
    }
    opened.set(key.value, plain);
    failedDecrypts.delete(key.value);
  } catch {
    // Negative-cache failed decryption so subsequent settingsView() reads never re-trigger sync Keychain prompts.
    failedDecrypts.add(key.value);
  }
  return { key, migrated: false };
}

// Read a specific stored key without any implicit fallback to the legacy global Gemini key.
function decryptStoredKey(key?: StoredKey): string {
  if (!key || typeof key.value !== 'string' || !key.value.trim()) return '';
  if (key.sessionOnly) return sessionOnlyKeys.get(key.value) ?? '';
  if (!key.encrypted) return key.value;
  const known = opened.get(key.value);
  if (known !== undefined) return known;
  if (failedDecrypts.has(key.value)) return '';
  if (keychainAvailable === false) return '';
  try {
    const plain = safeStorage.decryptString(Buffer.from(key.value, 'base64'));
    opened.set(key.value, plain);
    failedDecrypts.delete(key.value);
    return plain;
  } catch {
    failedDecrypts.add(key.value);
    return '';
  }
}

function hasSessionOnlyKeys(): boolean {
  const keys: Array<StoredKey | undefined> = [
    ...TOP_LEVEL_KEY_FIELDS.map((field) => stored[field]),
    ...(Array.isArray(stored.llmProfiles) ? stored.llmProfiles.map((p) => p?.apiKey) : []),
  ];
  return keys.some((k) => Boolean(k?.sessionOnly));
}

function persistableKey(key?: StoredKey): StoredKey | undefined {
  if (!key || key.sessionOnly || !key.encrypted) return undefined;
  return { encrypted: true, value: key.value };
}

function serializeStoredForDisk(src: StoredSettings): StoredSettings {
  const out: StoredSettings = { ...src };
  const assignKey = (field: TopLevelKeyField) => {
    const safe = persistableKey(src[field]);
    if (safe) out[field] = safe;
    else delete out[field];
  };
  for (const field of TOP_LEVEL_KEY_FIELDS) {
    assignKey(field);
  }
  if (!out.imageApiKey) delete out.imageApiKeyScope;
  if (!out.ttsApiKey) delete out.ttsApiKeyScope;
  if (Array.isArray(src.llmProfiles)) {
    out.llmProfiles = src.llmProfiles.map((p) => {
      const safe = persistableKey(p.apiKey);
      if (safe) return { ...p, apiKey: safe };
      const { apiKey: _dropped, ...rest } = p;
      return rest;
    });
  }
  return out;
}

function urlOriginKey(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const u = new URL(trimmed);
    return `${u.protocol}//${u.host}`.toLowerCase();
  } catch {
    return trimmed.replace(/\/+$/, '').toLowerCase();
  }
}

function parseHostname(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    return new URL(trimmed).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function parseHttpsHostname(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return '';
    return parsed.hostname.toLowerCase();
  } catch {
    return '';
  }
}

function isHostOrSubdomain(hostname: string, domain: string): boolean {
  return hostname === domain || hostname.endsWith(`.${domain}`);
}

export function isDashScopeUrl(url: string): boolean {
  const host = parseHttpsHostname(url);
  return isHostOrSubdomain(host, 'dashscope.aliyuncs.com') || isHostOrSubdomain(host, 'dashscope-intl.aliyuncs.com');
}

function cleanBaseUrl(v: unknown, fallback: string): string {
  return (typeof v === 'string' && v.trim() ? v.trim() : fallback).replace(/\/+$/, '');
}

function envKeyForUrl(baseUrl: string): string {
  const host = parseHttpsHostname(baseUrl);
  if (!host) return '';
  if (isHostOrSubdomain(host, 'dashscope.aliyuncs.com') || isHostOrSubdomain(host, 'dashscope-intl.aliyuncs.com')) {
    return process.env.DASHSCOPE_API_KEY || '';
  }
  if (isHostOrSubdomain(host, 'deepseek.com')) {
    return process.env.DEEPSEEK_API_KEY || '';
  }
  if (isHostOrSubdomain(host, 'siliconflow.cn')) {
    return process.env.SILICONFLOW_API_KEY || '';
  }
  if (host === 'api.openai.com') {
    return process.env.OPENAI_API_KEY || '';
  }
  return '';
}

function normalizeStoredProfile(raw: StoredLlmProfile): StoredLlmProfile {
  const provider: LlmProvider = raw.provider === 'openai' ? 'openai' : 'gemini';
  const baseUrl = provider === 'openai' ? cleanBaseUrl(raw.baseUrl, LLM_DEFAULTS.baseUrl) : '';
  const defaultModel = provider === 'gemini' ? DEFAULT_MODEL : LLM_DEFAULTS.model;
  const model = typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : defaultModel;
  const assistModel =
    typeof raw.assistModel === 'string' && raw.assistModel.trim() ? raw.assistModel.trim() : LLM_DEFAULTS.assistModel;
  const name =
    typeof raw.name === 'string' && raw.name.trim()
      ? raw.name.trim()
      : provider === 'gemini'
        ? 'Google Gemini'
        : inferOpenAiProfileName(baseUrl);
  return {
    id: raw.id || `api-${randomUUID().slice(0, 8)}`,
    name,
    provider,
    baseUrl,
    model,
    assistModel,
    vision: raw.vision !== false,
    thinkingEffort: normalizeLlmThinkingEffort(raw.thinkingEffort),
    ...(raw.apiKey ? { apiKey: raw.apiKey } : {}),
  };
}

function synthesizeLegacyProfiles(src: StoredSettings = stored): { profiles: StoredLlmProfile[]; activeId: string } {
  const l = { ...LLM_DEFAULTS, ...src.llm };
  const effort = normalizeLlmThinkingEffort(l.thinkingEffort);
  const envGeminiModel = process.env.GEMINI_MODEL?.trim() || '';
  const geminiProfile: StoredLlmProfile = {
    id: 'gemini-default',
    name: 'Google Gemini',
    provider: 'gemini',
    baseUrl: '',
    model:
      typeof src.model === 'string' && src.model.trim()
        ? src.model.trim()
        : envGeminiModel || DEFAULT_MODEL,
    assistModel: COACH_DEFAULTS.assistModel,
    vision: true,
    thinkingEffort: l.provider === 'gemini' ? effort : '',
    ...(src.apiKey ? { apiKey: src.apiKey } : {}),
  };
  const hasLegacyOpenAi =
    l.provider === 'openai' ||
    Boolean(src.llmApiKey) ||
    Boolean(src.llm?.baseUrl && src.llm.baseUrl !== LLM_DEFAULTS.baseUrl);
  if (!hasLegacyOpenAi) {
    return { profiles: [geminiProfile], activeId: geminiProfile.id };
  }
  const baseUrl = cleanBaseUrl(l.baseUrl, LLM_DEFAULTS.baseUrl);
  const openAiProfile: StoredLlmProfile = {
    id: 'openai-default',
    name: inferOpenAiProfileName(baseUrl),
    provider: 'openai',
    baseUrl,
    model: typeof l.model === 'string' && l.model.trim() ? l.model.trim() : LLM_DEFAULTS.model,
    assistModel: typeof l.assistModel === 'string' && l.assistModel.trim() ? l.assistModel.trim() : LLM_DEFAULTS.assistModel,
    vision: l.vision !== false,
    thinkingEffort: l.provider === 'openai' ? effort : '',
    ...(src.llmApiKey ? { apiKey: src.llmApiKey } : {}),
  };
  return {
    profiles: [geminiProfile, openAiProfile],
    activeId: l.provider === 'openai' ? openAiProfile.id : geminiProfile.id,
  };
}

function getEffectiveProfiles(src: StoredSettings = stored): { profiles: StoredLlmProfile[]; active: StoredLlmProfile } {
  if (Array.isArray(src.llmProfiles) && src.llmProfiles.length > 0) {
    const profiles = src.llmProfiles.map(normalizeStoredProfile);
    const active = profiles.find((p) => p.id === src.activeLlmProfileId) ?? profiles[0];
    return { profiles, active };
  }
  const legacy = synthesizeLegacyProfiles(src);
  const active = legacy.profiles.find((p) => p.id === legacy.activeId) ?? legacy.profiles[0];
  return { profiles: legacy.profiles, active };
}

function ensureMutableProfiles(target: StoredSettings): { profiles: StoredLlmProfile[]; active: StoredLlmProfile } {
  if (!Array.isArray(target.llmProfiles) || target.llmProfiles.length === 0) {
    const legacy = synthesizeLegacyProfiles(target);
    target.llmProfiles = legacy.profiles;
    target.activeLlmProfileId = legacy.activeId;
  } else {
    target.llmProfiles = target.llmProfiles.map(normalizeStoredProfile);
    if (!target.llmProfiles.some((p) => p.id === target.activeLlmProfileId)) {
      target.activeLlmProfileId = target.llmProfiles[0].id;
    }
  }
  const active = target.llmProfiles.find((p) => p.id === target.activeLlmProfileId) ?? target.llmProfiles[0];
  return { profiles: target.llmProfiles, active };
}

function syncLegacyMirrorsFromProfiles(target: StoredSettings): void {
  const { profiles, active } = getEffectiveProfiles(target);
  const text = (v: unknown, fallback: string) => (typeof v === 'string' && v.trim() ? v.trim() : fallback);
  const firstOpenAi = active.provider === 'openai' ? active : profiles.find((p) => p.provider === 'openai');
  const firstGemini = active.provider === 'gemini' ? active : profiles.find((p) => p.provider === 'gemini');

  target.llm = {
    provider: active.provider,
    baseUrl: cleanBaseUrl(firstOpenAi?.baseUrl, LLM_DEFAULTS.baseUrl),
    model: text(firstOpenAi?.model, LLM_DEFAULTS.model),
    assistModel: text(firstOpenAi?.assistModel, LLM_DEFAULTS.assistModel),
    vision: firstOpenAi ? firstOpenAi.vision !== false : true,
    thinkingEffort: normalizeLlmThinkingEffort(active.thinkingEffort),
  };
  if (firstGemini) {
    target.model = text(firstGemini.model, DEFAULT_MODEL);
    if (firstGemini.apiKey) target.apiKey = firstGemini.apiKey;
    else delete target.apiKey;
  } else {
    delete target.apiKey;
    delete target.model;
  }
  if (firstOpenAi) {
    if (firstOpenAi.apiKey) target.llmApiKey = firstOpenAi.apiKey;
    else delete target.llmApiKey;
  } else {
    delete target.llmApiKey;
  }
}

function profileKeyInfo(p: StoredLlmProfile): { key: string; source: KeySource; hasOwnKey: boolean } {
  // Strictly decrypt only this profile's own stored key — NEVER fall back to legacy global Gemini key!
  const own = decryptStoredKey(p.apiKey);
  if (own) return { key: own, source: 'settings', hasOwnKey: true };
  if (p.provider === 'gemini') {
    if (process.env.GEMINI_API_KEY) return { key: process.env.GEMINI_API_KEY, source: 'env', hasOwnKey: false };
    return { key: '', source: 'none', hasOwnKey: false };
  }
  const baseUrl = cleanBaseUrl(p.baseUrl, LLM_DEFAULTS.baseUrl);
  if (isDashScopeUrl(baseUrl)) {
    const sharedQwen = isDashScopeUrl(coachSettings().qwenBaseUrl) ? decryptStoredKey(stored.qwenApiKey) : '';
    if (sharedQwen) return { key: sharedQwen, source: 'shared', hasOwnKey: false };
  } else if (baseUrl === cleanBaseUrl(stored.coach?.openaiBaseUrl, COACH_DEFAULTS.openaiBaseUrl)) {
    const sharedOpenai = decryptStoredKey(stored.openaiApiKey);
    if (sharedOpenai) return { key: sharedOpenai, source: 'shared', hasOwnKey: false };
  }
  const env = envKeyForUrl(baseUrl);
  if (env) return { key: env, source: 'env', hasOwnKey: false };
  if (isLocalEndpoint(baseUrl)) return { key: '', source: 'local', hasOwnKey: false };
  return { key: '', source: 'none', hasOwnKey: false };
}

export function llmProfilesView(): LlmProfileView[] {
  const { profiles, active } = getEffectiveProfiles();
  return profiles.map((p) => {
    const info = profileKeyInfo(p);
    return {
      id: p.id,
      name: p.name,
      provider: p.provider,
      baseUrl: p.baseUrl ?? '',
      model: p.model ?? (p.provider === 'gemini' ? DEFAULT_MODEL : LLM_DEFAULTS.model),
      assistModel: p.assistModel ?? LLM_DEFAULTS.assistModel,
      vision: p.vision !== false,
      thinkingEffort: normalizeLlmThinkingEffort(p.thinkingEffort),
      keySource: info.source,
      keyHint: info.key ? info.key.slice(-4) : '',
      hasOwnKey: info.hasOwnKey,
      isActive: p.id === active.id,
    };
  });
}

export function resolveLlmProfileAuth(profileId: string): {
  profile: LlmProfile;
  key: string;
  keySource: KeySource;
} | null {
  const { profiles } = getEffectiveProfiles();
  const hit = profiles.find((p) => p.id === profileId);
  if (!hit) return null;
  const info = profileKeyInfo(hit);
  return {
    profile: {
      id: hit.id,
      name: hit.name,
      provider: hit.provider,
      baseUrl: hit.baseUrl ?? '',
      model: hit.model ?? (hit.provider === 'gemini' ? DEFAULT_MODEL : LLM_DEFAULTS.model),
      assistModel: hit.assistModel ?? LLM_DEFAULTS.assistModel,
      vision: hit.vision !== false,
      thinkingEffort: normalizeLlmThinkingEffort(hit.thinkingEffort),
    },
    key: info.key,
    keySource: info.source,
  };
}

export function llmSettings(): LlmSettings {
  const { profiles, active } = getEffectiveProfiles();
  const openAiProfile = active.provider === 'openai' ? active : profiles.find((p) => p.provider === 'openai');
  return {
    provider: active.provider,
    baseUrl: cleanBaseUrl(openAiProfile?.baseUrl ?? stored.llm?.baseUrl, LLM_DEFAULTS.baseUrl),
    model:
      (openAiProfile?.model?.trim() || (typeof stored.llm?.model === 'string' && stored.llm.model.trim()) || LLM_DEFAULTS.model),
    assistModel:
      (openAiProfile?.assistModel?.trim() ||
        (typeof stored.llm?.assistModel === 'string' && stored.llm.assistModel.trim()) ||
        LLM_DEFAULTS.assistModel),
    vision: openAiProfile ? openAiProfile.vision !== false : stored.llm?.vision !== false,
    thinkingEffort: normalizeLlmThinkingEffort(active.thinkingEffort),
  };
}

export function llmKeyInfo(baseUrl?: string): { key: string; source: KeySource; hasOwnKey: boolean } {
  const hasExplicitBaseUrl = typeof baseUrl === 'string' && baseUrl.trim().length > 0;
  const resolvedBaseUrl = hasExplicitBaseUrl ? cleanBaseUrl(baseUrl, LLM_DEFAULTS.baseUrl) : llmSettings().baseUrl;
  const { profiles, active } = getEffectiveProfiles();
  const matched =
    active.provider === 'openai' && cleanBaseUrl(active.baseUrl, LLM_DEFAULTS.baseUrl) === resolvedBaseUrl
      ? active
      : profiles.find(
          (p) => p.provider === 'openai' && cleanBaseUrl(p.baseUrl, LLM_DEFAULTS.baseUrl) === resolvedBaseUrl,
        );
  const target = matched ?? (!hasExplicitBaseUrl && active.provider === 'openai' ? active : undefined);
  if (target) {
    return profileKeyInfo(target);
  }
  const legacyBaseUrl = cleanBaseUrl(stored.llm?.baseUrl, LLM_DEFAULTS.baseUrl);
  if (!hasExplicitBaseUrl || legacyBaseUrl === resolvedBaseUrl) {
    const own = decryptStoredKey(stored.llmApiKey);
    if (own) return { key: own, source: 'settings', hasOwnKey: true };
  }
  if (isDashScopeUrl(resolvedBaseUrl)) {
    const sharedQwen = isDashScopeUrl(coachSettings().qwenBaseUrl) ? decryptStoredKey(stored.qwenApiKey) : '';
    if (sharedQwen) return { key: sharedQwen, source: 'shared', hasOwnKey: false };
  } else if (resolvedBaseUrl === cleanBaseUrl(stored.coach?.openaiBaseUrl, COACH_DEFAULTS.openaiBaseUrl)) {
    const sharedOpenai = decryptStoredKey(stored.openaiApiKey);
    if (sharedOpenai) return { key: sharedOpenai, source: 'shared', hasOwnKey: false };
  }
  const env = envKeyForUrl(resolvedBaseUrl);
  if (env) return { key: env, source: 'env', hasOwnKey: false };
  if (isLocalEndpoint(resolvedBaseUrl)) return { key: '', source: 'local', hasOwnKey: false };
  return { key: '', source: 'none', hasOwnKey: false };
}

export function llmApiKey(baseUrl?: string): string {
  return llmKeyInfo(baseUrl).key;
}

export function activeLlmProvider(): LlmProvider {
  return llmSettings().provider;
}

export function activeCardModel(): string {
  const l = llmSettings();
  return l.provider === 'openai' ? l.model : currentSettings().model;
}

// The key saved in the prep window wins; the environment variable is the fallback for terminal launches.
export function currentSettings(): ModelSettings {
  const hasExplicitProfiles = Array.isArray(stored.llmProfiles) && stored.llmProfiles.length > 0;
  const { profiles, active } = getEffectiveProfiles();
  const geminiProfile = active.provider === 'gemini' ? active : profiles.find((p) => p.provider === 'gemini');
  const geminiKey =
    (geminiProfile ? profileKeyInfo(geminiProfile).key : '') ||
    (hasExplicitProfiles ? '' : decryptStoredKey(stored.apiKey)) ||
    process.env.GEMINI_API_KEY ||
    '';
  const geminiModel =
    (geminiProfile?.model?.trim() || '') ||
    (hasExplicitProfiles ? '' : stored.model || '') ||
    process.env.GEMINI_MODEL ||
    DEFAULT_MODEL;
  return {
    apiKey: geminiKey,
    model: geminiModel,
    concurrency: stored.concurrency ?? 4,
    tone: SPEAKING_TONES.includes(stored.tone as SpeakingTone) ? (stored.tone as SpeakingTone) : 'natural',
    speakerNotes: typeof stored.speakerNotes === 'string' ? stored.speakerNotes.slice(0, 3000) : '',
    scriptStyle: scriptStyleSettings(),
  };
}

const IMAGE_PROVIDERS: ImageGenProvider[] = ['codex', 'gemini', 'openai', 'off'];
const TTS_PROVIDERS: TtsProvider[] = ['gemini', 'qwen', 'openai', 'system'];
const STUDIO_AGENT_ENGINES: StudioAgentEngine[] = ['builtin', 'claude-cli', 'codex-cli', 'antigravity-cli'];
const AGY_EFFORTS = new Set(['', 'low', 'medium', 'high', 'xhigh', 'max']);
const CODEX_EFFORTS = new Set(['', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);

function isExecutableFile(candidate: string): boolean {
  const trimmed = candidate.trim();
  if (!trimmed || !path.isAbsolute(trimmed)) return false;
  try {
    const st = statSync(trimmed);
    if (!st.isFile()) return false;
    accessSync(trimmed, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveExplicitCliPath(rawPath: string | undefined): string {
  const trimmed = (rawPath || '').trim();
  if (!trimmed) return '';
  if (process.platform === 'win32' && !/\.(exe|cmd|bat)$/i.test(trimmed)) {
    for (const candidate of expandCliExecutableNames(trimmed, 'win32')) {
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return isExecutableFile(trimmed) ? trimmed : '';
}

export const CLI_DETECT_CACHE_TTL_MS = 5 * 60_000;
const CLI_DETECT_CACHE_MAX_ENTRIES = 32;
const cliDetectCache = new Map<string, { value: string; expiresAt: number }>();

export function invalidateCliDetectionCache(): void {
  cliDetectCache.clear();
  invalidateCliEnvCaches();
}

function cachedCliDetect(
  tool: 'claude' | 'agy' | 'codex',
  customBin: string,
  envOverride: string | undefined,
  scan: (trimmedCustom: string) => string,
): string {
  const trimmed = customBin.trim();
  const key = [
    tool,
    trimmed,
    envOverride || '',
    readEnvPathValue(process.env),
    process.env.HOME || '',
    process.env.USERPROFILE || '',
    process.env.APPDATA || '',
    process.env.LOCALAPPDATA || '',
  ].join('\0');
  const now = Date.now();
  const hit = cliDetectCache.get(key);
  if (hit && hit.expiresAt > now) {
    return hit.value;
  }
  const value = scan(trimmed);
  if (cliDetectCache.size >= CLI_DETECT_CACHE_MAX_ENTRIES) {
    const oldest = cliDetectCache.keys().next().value;
    if (oldest !== undefined) cliDetectCache.delete(oldest);
  }
  cliDetectCache.set(key, { value, expiresAt: now + CLI_DETECT_CACHE_TTL_MS });
  return value;
}

export function detectClaudeCli(customBin = ''): string {
  return cachedCliDetect('claude', customBin, process.env.CLAUDE_BIN, (trimmed) => {
    const explicit = resolveExplicitCliPath(trimmed) || resolveExplicitCliPath(process.env.CLAUDE_BIN);
    if (explicit) return explicit;
    for (const c of buildCliCandidatePaths('claude')) {
      if (c && isExecutableFile(c)) return c;
    }
    return '';
  });
}

let registeredAgyPath: string[] = [];

export async function refreshWindowsAgyPath(): Promise<void> {
  if (process.platform !== 'win32') return;
  registeredAgyPath = await readRegisteredWindowsPath();
  invalidateCliDetectionCache();
}

export function detectAgyCli(customBin = ''): string {
  return cachedCliDetect('agy', customBin, process.env.AGY_BIN, (trimmed) => {
    if (process.platform === 'win32') {
      // Never silently use a different installation when the user explicitly selected one.
      const raw = trimmed || process.env.AGY_BIN?.trim();
      if (raw) return windowsAgyCandidates(raw).find(isExecutableFile) || '';
    }
    const explicit = resolveExplicitCliPath(trimmed) || resolveExplicitCliPath(process.env.AGY_BIN);
    if (explicit) return explicit;
    for (const c of buildCliCandidatePaths('agy', { registeredPath: registeredAgyPath })) {
      if (c && isExecutableFile(c)) return c;
    }
    return '';
  });
}

function sanitizeModelList(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= 20) break;
  }
  return out;
}

function sanitizeProfileFavorites(raw: unknown): Record<string, string[]> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, string[]> = {};
  for (const [profileId, list] of Object.entries(raw as Record<string, unknown>)) {
    const id = profileId.trim();
    if (!id) continue;
    out[id] = sanitizeModelList(list);
  }
  return out;
}

const VALID_MODEL_SELECTION_EFFORTS = new Set<string>([
  '',
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
]);

export function normalizeModelSelection(raw: unknown): WikiChatModelSelection | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const engine = typeof obj.engine === 'string' ? obj.engine.trim() : '';
  if (!STUDIO_AGENT_ENGINES.includes(engine as StudioAgentEngine)) return null;
  const profileId =
    engine === 'builtin' && typeof obj.profileId === 'string' && obj.profileId.trim()
      ? obj.profileId.trim().slice(0, 80)
      : undefined;
  const model =
    typeof obj.model === 'string' && obj.model.trim() ? obj.model.trim().slice(0, 160) : undefined;
  const rawEffort = typeof obj.thinkingEffort === 'string' ? obj.thinkingEffort.trim().toLowerCase() : '';
  const thinkingEffort =
    rawEffort && VALID_MODEL_SELECTION_EFFORTS.has(rawEffort)
      ? (rawEffort as WikiChatEffortLevel)
      : undefined;
  return {
    engine: engine as StudioAgentEngine,
    ...(profileId ? { profileId } : {}),
    ...(model ? { model } : {}),
    ...(thinkingEffort ? { thinkingEffort } : {}),
  };
}

export function normalizeWikiCompilerModel(raw: unknown): WikiCompilerModelSelection | null {
  return normalizeModelSelection(raw);
}

export function normalizeStudioScriptModel(raw: unknown): StudioScriptModelSelection | null {
  return normalizeModelSelection(raw);
}

function clampAgyEffortForChannel(raw: unknown): AgyEffortLevel {
  const e = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (e === 'ultra') return 'max';
  return AGY_EFFORTS.has(e) ? (e as AgyEffortLevel) : '';
}

function clampCodexEffortForChannel(raw: unknown): CodexEffortLevel {
  const e = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return CODEX_EFFORTS.has(e) ? (e as CodexEffortLevel) : '';
}

function clampBuiltinEffortForChannel(raw: unknown): LlmThinkingEffort {
  const e = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (e === 'low' || e === 'medium' || e === 'high') return e;
  if (e === 'xhigh' || e === 'max' || e === 'ultra') return 'high';
  return '';
}

export function wikiCompilerModelSettings(): WikiCompilerModelSelection | null {
  return normalizeWikiCompilerModel(stored.wikiCompilerModel);
}

export function studioAgentSettings(): StudioAgentSettings {
  const sa = { ...STUDIO_AGENT_DEFAULTS, ...stored.studioAgent };
  const engine: StudioAgentEngine = STUDIO_AGENT_ENGINES.includes(sa.engine as StudioAgentEngine)
    ? (sa.engine as StudioAgentEngine)
    : STUDIO_AGENT_DEFAULTS.engine;
  const fav = sa.favoriteModels ?? {};
  const rawAgyEffort = typeof sa.agyEffort === 'string' ? sa.agyEffort.trim().toLowerCase() : '';
  const rawCodexEffort = typeof sa.codexEffort === 'string' ? sa.codexEffort.trim().toLowerCase() : '';
  return {
    engine,
    cliBin: typeof sa.cliBin === 'string' ? sa.cliBin.trim() : '',
    codexModel: typeof sa.codexModel === 'string' ? sa.codexModel.trim() : '',
    codexEffort: CODEX_EFFORTS.has(rawCodexEffort) ? (rawCodexEffort as StudioAgentSettings['codexEffort']) : '',
    claudeBin: typeof sa.claudeBin === 'string' ? sa.claudeBin.trim() : '',
    claudeModel: typeof sa.claudeModel === 'string' ? sa.claudeModel.trim() : '',
    agyBin: typeof sa.agyBin === 'string' ? sa.agyBin.trim() : '',
    agyModel: typeof sa.agyModel === 'string' ? sa.agyModel.trim() : '',
    agyEffort: AGY_EFFORTS.has(rawAgyEffort) ? (rawAgyEffort as StudioAgentSettings['agyEffort']) : '',
    favoriteModels: {
      gemini: sanitizeModelList(fav.gemini),
      openai: sanitizeModelList(fav.openai),
      profiles: sanitizeProfileFavorites(fav.profiles),
      codex: sanitizeModelList(fav.codex),
      claude: sanitizeModelList(fav.claude),
      antigravity: sanitizeModelList(fav.antigravity),
    },
    scriptModel: normalizeStudioScriptModel(sa.scriptModel),
  };
}

export interface ResolvedStudioAgentChannel {
  engine: StudioAgentEngine;
  agyModel: string;
  agyEffort: AgyEffortLevel;
  codexModel: string;
  codexEffort: CodexEffortLevel;
  claudeModel: string;
  builtinProfileId: string;
  builtinModel: string;
  builtinThinkingEffort: LlmThinkingEffort;
  isScriptOverride: boolean;
}

/**
 * Resolves the effective execution engine, model, thinking effort, and builtin API profile
 * for a given Studio channel (`deck` vs `script`). When `scriptModel` is unset (`null`),
 * the `script` channel transparently follows the PPT deck configuration.
 */
export function resolveStudioAgentForChannel(
  channel?: StudioChatChannel,
  scriptOnlyMode?: boolean,
): ResolvedStudioAgentChannel {
  const sa = studioAgentSettings();
  const { profiles, active } = getEffectiveProfiles();
  const defaultBuiltinModel = activeCardModel();
  const defaultBuiltinEffort = normalizeLlmThinkingEffort(active.thinkingEffort);

  const isScriptChannel = Boolean(scriptOnlyMode) || channel === 'script';
  const sm = isScriptChannel ? (sa.scriptModel ?? null) : null;

  if (!sm) {
    return {
      engine: sa.engine,
      agyModel: sa.agyModel ?? '',
      agyEffort: sa.agyEffort ?? '',
      codexModel: sa.codexModel ?? '',
      codexEffort: sa.codexEffort ?? '',
      claudeModel: sa.claudeModel ?? '',
      builtinProfileId: active.id,
      builtinModel: defaultBuiltinModel,
      builtinThinkingEffort: defaultBuiltinEffort,
      isScriptOverride: false,
    };
  }

  let builtinProfileId = active.id;
  let builtinModel = defaultBuiltinModel;
  let builtinThinkingEffort = defaultBuiltinEffort;
  if (sm.engine === 'builtin') {
    if (sm.profileId) {
      const matched = profiles.find((p) => p.id === sm.profileId);
      if (matched) {
        builtinProfileId = matched.id;
        const profileDefaultModel =
          matched.model?.trim() || (matched.provider === 'gemini' ? DEFAULT_MODEL : LLM_DEFAULTS.model);
        builtinModel = (sm.model || profileDefaultModel).trim();
        builtinThinkingEffort = clampBuiltinEffortForChannel(sm.thinkingEffort);
      } else {
        // Dangling profileId (e.g. removed externally on disk): fall back cleanly to active profile
        // without forwarding a stale cross-provider model name.
        builtinProfileId = active.id;
        builtinModel = defaultBuiltinModel;
        builtinThinkingEffort = defaultBuiltinEffort;
      }
    } else {
      builtinProfileId = active.id;
      builtinModel = (sm.model || defaultBuiltinModel).trim();
      builtinThinkingEffort = clampBuiltinEffortForChannel(sm.thinkingEffort);
    }
  }

  return {
    engine: sm.engine,
    agyModel: sm.engine === 'antigravity-cli' ? (sm.model ?? '') : (sa.agyModel ?? ''),
    agyEffort:
      sm.engine === 'antigravity-cli'
        ? clampAgyEffortForChannel(sm.thinkingEffort)
        : (sa.agyEffort ?? ''),
    codexModel: sm.engine === 'codex-cli' ? (sm.model ?? '') : (sa.codexModel ?? ''),
    codexEffort:
      sm.engine === 'codex-cli'
        ? clampCodexEffortForChannel(sm.thinkingEffort)
        : (sa.codexEffort ?? ''),
    claudeModel: sm.engine === 'claude-cli' ? (sm.model ?? '') : (sa.claudeModel ?? ''),
    builtinProfileId,
    builtinModel,
    builtinThinkingEffort,
    isScriptOverride: true,
  };
}

/**
 * Effective batch concurrency for Studio multi-slide/layout/script generation.
 * Antigravity CLI is strictly capped to 1 (serial) so we never burst concurrent `agy` subprocesses
 * against a personal Antigravity subscription.
 */
export function studioBatchConcurrency(max = 4, channel?: StudioChatChannel): number {
  if (resolveStudioAgentForChannel(channel).engine === 'antigravity-cli') return 1;
  return Math.max(1, Math.min(max, currentSettings().concurrency));
}

export function resolveStudioAgyBin(overrideBin = ''): string {
  const custom = overrideBin.trim();
  if (custom) {
    const hit = detectAgyCli(custom);
    if (hit || process.platform === 'win32') return hit;
  }
  const sa = studioAgentSettings();
  if (sa.agyBin) {
    const hit = detectAgyCli(sa.agyBin);
    if (hit || process.platform === 'win32') return hit;
  }
  if (sa.engine === 'antigravity-cli' && sa.cliBin) {
    const hit = detectAgyCli(sa.cliBin);
    if (hit) return hit;
  }
  return detectAgyCli('');
}

export function resolveStudioClaudeBin(overrideBin = ''): string {
  const custom = overrideBin.trim();
  if (custom) {
    const hit = detectClaudeCli(custom);
    if (hit) return hit;
  }
  const sa = studioAgentSettings();
  if (sa.claudeBin) {
    const hit = detectClaudeCli(sa.claudeBin);
    if (hit) return hit;
  }
  if (sa.engine === 'claude-cli' && sa.cliBin) {
    const hit = detectClaudeCli(sa.cliBin);
    if (hit) return hit;
  }
  return detectClaudeCli('');
}

export function resolveStudioCodexBin(overrideBin = ''): string {
  const custom = overrideBin.trim();
  if (custom) {
    const hit = detectCodexCli(custom);
    if (hit) return hit;
  }
  const sa = studioAgentSettings();
  if (sa.cliBin) {
    const hit = detectCodexCli(sa.cliBin);
    if (hit) return hit;
  }
  const ig = imageGenSettings();
  if (ig.codexBin) {
    const hit = detectCodexCli(ig.codexBin);
    if (hit) return hit;
  }
  return detectCodexCli('');
}

function studioAgentSettingsView(): StudioAgentSettingsView {
  const cfg = studioAgentSettings();
  const claudePath = resolveStudioClaudeBin(cfg.claudeBin);
  const codexPath = resolveStudioCodexBin(cfg.cliBin);
  const agyPath = resolveStudioAgyBin(cfg.agyBin);
  return {
    ...cfg,
    claudeDetected: Boolean(claudePath),
    claudePath,
    codexDetected: Boolean(codexPath),
    codexPath,
    agyDetected: Boolean(agyPath),
    agyPath,
  };
}

export function detectCodexCli(customBin = ''): string {
  return cachedCliDetect('codex', customBin, process.env.CODEX_BIN, (trimmed) => {
    const explicit = resolveExplicitCliPath(trimmed) || resolveExplicitCliPath(process.env.CODEX_BIN);
    if (explicit) return explicit;
    for (const c of buildCliCandidatePaths('codex')) {
      if (c && isExecutableFile(c)) return c;
    }
    return '';
  });
}

export function imageGenSettings(src: StoredSettings = stored): ImageGenSettings {
  const ig = { ...IMAGE_GEN_DEFAULTS, ...src.imageGen };
  const text = (v: unknown, fallback: string) => (typeof v === 'string' && v.trim() ? v.trim() : fallback);
  const provider: ImageGenProvider = IMAGE_PROVIDERS.includes(ig.provider as ImageGenProvider)
    ? (ig.provider as ImageGenProvider)
    : IMAGE_GEN_DEFAULTS.provider;
  return {
    provider,
    codexBin: typeof ig.codexBin === 'string' ? ig.codexBin.trim() : '',
    geminiModel: text(ig.geminiModel, IMAGE_GEN_DEFAULTS.geminiModel),
    openaiBaseUrl: cleanBaseUrl(ig.openaiBaseUrl, IMAGE_GEN_DEFAULTS.openaiBaseUrl),
    openaiModel: text(ig.openaiModel, IMAGE_GEN_DEFAULTS.openaiModel),
  };
}

function findProfileKeyForOpenAi(matcher: (baseUrl: string) => boolean): string {
  const { profiles, active } = getEffectiveProfiles();
  if (active.provider === 'openai') {
    const activeUrl = cleanBaseUrl(active.baseUrl, LLM_DEFAULTS.baseUrl);
    if (matcher(activeUrl)) {
      const key = decryptStoredKey(active.apiKey);
      if (key) return key;
    }
  }
  for (const p of profiles) {
    if (p.provider !== 'openai') continue;
    const pUrl = cleanBaseUrl(p.baseUrl, LLM_DEFAULTS.baseUrl);
    if (!matcher(pUrl)) continue;
    const key = decryptStoredKey(p.apiKey);
    if (key) return key;
  }
  return '';
}

function findProfileKeyForGemini(): string {
  const { profiles, active } = getEffectiveProfiles();
  if (active.provider === 'gemini') {
    const key = decryptStoredKey(active.apiKey);
    if (key) return key;
  }
  for (const p of profiles) {
    if (p.provider !== 'gemini') continue;
    const key = decryptStoredKey(p.apiKey);
    if (key) return key;
  }
  return '';
}

function validImageApiKeyScope(raw: StoredSettings['imageApiKeyScope']): StoredImageApiKeyScope | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!IMAGE_PROVIDERS.includes(raw.provider)) return null;
  const origin = typeof raw.origin === 'string' && raw.origin.trim() ? raw.origin.trim().toLowerCase() : undefined;
  return origin ? { provider: raw.provider, origin } : { provider: raw.provider };
}

export function imageGenKeyInfo(cfg = imageGenSettings()): { key: string; source: KeySource; hasOwnKey: boolean } {
  const savedCfg = imageGenSettings();
  const explicitScope = validImageApiKeyScope(stored.imageApiKeyScope);
  const boundProvider = explicitScope?.provider ?? savedCfg.provider;
  const boundOrigin =
    boundProvider === 'openai'
      ? (explicitScope?.origin ?? urlOriginKey(savedCfg.openaiBaseUrl))
      : '';
  const requestedOrigin =
    cfg.provider === 'openai'
      ? urlOriginKey(cleanBaseUrl(cfg.openaiBaseUrl, IMAGE_GEN_DEFAULTS.openaiBaseUrl))
      : '';
  const ownAllowed =
    Boolean(stored.imageApiKey) &&
    cfg.provider === boundProvider &&
    (cfg.provider !== 'openai' || (Boolean(boundOrigin) && requestedOrigin === boundOrigin));
  const own = ownAllowed ? decryptStoredKey(stored.imageApiKey) : '';
  if (own) return { key: own, source: 'settings', hasOwnKey: true };
  if (cfg.provider === 'gemini') {
    const savedGemini =
      findProfileKeyForGemini() ||
      (Array.isArray(stored.llmProfiles) && stored.llmProfiles.length > 0 ? '' : decryptStoredKey(stored.apiKey));
    const gKey = savedGemini || process.env.GEMINI_API_KEY || '';
    if (gKey) return { key: gKey, source: savedGemini ? 'shared' : 'env', hasOwnKey: false };
    return { key: '', source: 'none', hasOwnKey: false };
  }
  if (cfg.provider === 'openai') {
    const imgUrl = cleanBaseUrl(cfg.openaiBaseUrl, IMAGE_GEN_DEFAULTS.openaiBaseUrl);
    if (isDashScopeUrl(imgUrl)) {
      const qwen =
        (isDashScopeUrl(coachSettings().qwenBaseUrl) ? decryptStoredKey(stored.qwenApiKey) : '') ||
        findProfileKeyForOpenAi(isDashScopeUrl) ||
        (isDashScopeUrl(llmSettings().baseUrl) ? decryptStoredKey(stored.llmApiKey) : '');
      if (qwen) return { key: qwen, source: 'shared', hasOwnKey: false };
    }
    const matchingProfileKey = findProfileKeyForOpenAi((u) => u === imgUrl);
    if (matchingProfileKey) {
      return { key: matchingProfileKey, source: 'shared', hasOwnKey: false };
    }
    if (imgUrl === llmSettings().baseUrl && decryptStoredKey(stored.llmApiKey)) {
      return { key: decryptStoredKey(stored.llmApiKey), source: 'shared', hasOwnKey: false };
    }
    if (imgUrl === coachSettings().openaiBaseUrl && decryptStoredKey(stored.openaiApiKey)) {
      return { key: decryptStoredKey(stored.openaiApiKey), source: 'shared', hasOwnKey: false };
    }
    const env = envKeyForUrl(cfg.openaiBaseUrl);
    if (env) return { key: env, source: 'env', hasOwnKey: false };
    if (isLocalEndpoint(cfg.openaiBaseUrl)) return { key: '', source: 'local', hasOwnKey: false };
  }
  return { key: '', source: 'none', hasOwnKey: false };
}

export function imageGenApiKey(cfg = imageGenSettings()): string {
  return imageGenKeyInfo(cfg).key;
}

function imageGenSettingsView(): ImageGenSettingsView {
  const cfg = imageGenSettings();
  const codexPath = detectCodexCli(cfg.codexBin);
  const info = imageGenKeyInfo(cfg);
  return {
    ...cfg,
    codexDetected: Boolean(codexPath),
    codexPath,
    keySource: info.source,
    keyHint: info.key ? info.key.slice(-4) : '',
    hasOwnKey: info.hasOwnKey,
  };
}

export function ttsSettings(src: StoredSettings = stored): TtsSettings {
  const t = { ...TTS_DEFAULTS, ...src.tts };
  const text = (v: unknown, fallback: string) => (typeof v === 'string' && v.trim() ? v.trim() : fallback);
  const provider: TtsProvider = TTS_PROVIDERS.includes(t.provider as TtsProvider)
    ? (t.provider as TtsProvider)
    : TTS_DEFAULTS.provider;
  const rawSpeed = typeof t.speed === 'number' && Number.isFinite(t.speed) ? t.speed : TTS_DEFAULTS.speed;
  const speed = Math.round(Math.max(0.75, Math.min(1.6, rawSpeed)) * 100) / 100;
  return {
    provider,
    geminiModel: text(t.geminiModel, TTS_DEFAULTS.geminiModel),
    geminiVoice: text(t.geminiVoice, TTS_DEFAULTS.geminiVoice),
    qwenBaseUrl: cleanBaseUrl(t.qwenBaseUrl, TTS_DEFAULTS.qwenBaseUrl),
    qwenModel: text(t.qwenModel, TTS_DEFAULTS.qwenModel),
    qwenVoice: text(t.qwenVoice, TTS_DEFAULTS.qwenVoice),
    openaiBaseUrl: cleanBaseUrl(t.openaiBaseUrl, TTS_DEFAULTS.openaiBaseUrl),
    openaiModel: text(t.openaiModel, TTS_DEFAULTS.openaiModel),
    openaiVoice: text(t.openaiVoice, TTS_DEFAULTS.openaiVoice),
    systemVoice: typeof t.systemVoice === 'string' ? t.systemVoice.trim() : '',
    speed,
  };
}

function validTtsApiKeyScope(raw: StoredSettings['ttsApiKeyScope']): StoredTtsApiKeyScope | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!TTS_PROVIDERS.includes(raw.provider)) return null;
  const origin = typeof raw.origin === 'string' && raw.origin.trim() ? raw.origin.trim().toLowerCase() : undefined;
  return origin ? { provider: raw.provider, origin } : { provider: raw.provider };
}

function ttsEndpointUrlForScope(cfg: TtsSettings): string {
  if (cfg.provider === 'qwen') return cleanBaseUrl(cfg.qwenBaseUrl, TTS_DEFAULTS.qwenBaseUrl);
  if (cfg.provider === 'openai') return cleanBaseUrl(cfg.openaiBaseUrl, TTS_DEFAULTS.openaiBaseUrl);
  return '';
}

export function ttsKeyInfo(cfg = ttsSettings()): { key: string; source: KeySource; hasOwnKey: boolean } {
  if (cfg.provider === 'system') return { key: '', source: 'local', hasOwnKey: false };
  const savedCfg = ttsSettings();
  const explicitScope = validTtsApiKeyScope(stored.ttsApiKeyScope);
  const boundProvider = explicitScope?.provider ?? savedCfg.provider;
  const boundOrigin =
    boundProvider === 'qwen' || boundProvider === 'openai'
      ? (explicitScope?.origin ?? urlOriginKey(ttsEndpointUrlForScope(savedCfg)))
      : '';
  const requestedOrigin =
    cfg.provider === 'qwen' || cfg.provider === 'openai' ? urlOriginKey(ttsEndpointUrlForScope(cfg)) : '';
  const ownAllowed =
    Boolean(stored.ttsApiKey) &&
    cfg.provider === boundProvider &&
    (cfg.provider === 'gemini' || (Boolean(boundOrigin) && requestedOrigin === boundOrigin));
  const own = ownAllowed ? decryptStoredKey(stored.ttsApiKey) : '';
  if (own) return { key: own, source: 'settings', hasOwnKey: true };

  if (cfg.provider === 'gemini') {
    const savedGemini =
      findProfileKeyForGemini() ||
      (Array.isArray(stored.llmProfiles) && stored.llmProfiles.length > 0 ? '' : decryptStoredKey(stored.apiKey));
    const gKey = savedGemini || process.env.GEMINI_API_KEY || '';
    if (gKey) return { key: gKey, source: savedGemini ? 'shared' : 'env', hasOwnKey: false };
    return { key: '', source: 'none', hasOwnKey: false };
  }

  if (cfg.provider === 'qwen') {
    const qwenUrl = cleanBaseUrl(cfg.qwenBaseUrl, TTS_DEFAULTS.qwenBaseUrl);
    if (isDashScopeUrl(qwenUrl)) {
      const shared =
        (isDashScopeUrl(coachSettings().qwenBaseUrl) ? decryptStoredKey(stored.qwenApiKey) : '') ||
        findProfileKeyForOpenAi(isDashScopeUrl) ||
        (isDashScopeUrl(llmSettings().baseUrl) ? decryptStoredKey(stored.llmApiKey) : '');
      if (shared) return { key: shared, source: 'shared', hasOwnKey: false };
    }
    const env = envKeyForUrl(qwenUrl) || (isDashScopeUrl(qwenUrl) ? process.env.DASHSCOPE_API_KEY || '' : '');
    if (env) return { key: env, source: 'env', hasOwnKey: false };
    if (isLocalEndpoint(qwenUrl)) return { key: '', source: 'local', hasOwnKey: false };
    return { key: '', source: 'none', hasOwnKey: false };
  }

  if (cfg.provider === 'openai') {
    const oaUrl = cleanBaseUrl(cfg.openaiBaseUrl, TTS_DEFAULTS.openaiBaseUrl);
    if (isDashScopeUrl(oaUrl)) {
      const qwen =
        (isDashScopeUrl(coachSettings().qwenBaseUrl) ? decryptStoredKey(stored.qwenApiKey) : '') ||
        findProfileKeyForOpenAi(isDashScopeUrl) ||
        (isDashScopeUrl(llmSettings().baseUrl) ? decryptStoredKey(stored.llmApiKey) : '');
      if (qwen) return { key: qwen, source: 'shared', hasOwnKey: false };
    }
    const matchingProfileKey = findProfileKeyForOpenAi((u) => urlOriginKey(u) === urlOriginKey(oaUrl));
    if (matchingProfileKey) return { key: matchingProfileKey, source: 'shared', hasOwnKey: false };
    if (urlOriginKey(oaUrl) === urlOriginKey(llmSettings().baseUrl) && decryptStoredKey(stored.llmApiKey)) {
      return { key: decryptStoredKey(stored.llmApiKey), source: 'shared', hasOwnKey: false };
    }
    if (urlOriginKey(oaUrl) === urlOriginKey(coachSettings().openaiBaseUrl) && decryptStoredKey(stored.openaiApiKey)) {
      return { key: decryptStoredKey(stored.openaiApiKey), source: 'shared', hasOwnKey: false };
    }
    const env = envKeyForUrl(oaUrl);
    if (env) return { key: env, source: 'env', hasOwnKey: false };
    if (isLocalEndpoint(oaUrl)) return { key: '', source: 'local', hasOwnKey: false };
  }
  return { key: '', source: 'none', hasOwnKey: false };
}

export function ttsApiKey(cfg = ttsSettings()): string {
  return ttsKeyInfo(cfg).key;
}

function ttsSettingsView(): TtsSettingsView {
  const cfg = ttsSettings();
  const info = ttsKeyInfo(cfg);
  return {
    ...cfg,
    keySource: info.source,
    keyHint: info.key ? info.key.slice(-4) : '',
    hasOwnKey: info.hasOwnKey,
  };
}

function llmSettingsView(): LlmSettingsView {
  const l = llmSettings();
  const info = llmKeyInfo(l.baseUrl);
  return {
    ...l,
    keySource: info.source,
    keyHint: info.key ? info.key.slice(-4) : '',
    hasOwnKey: info.hasOwnKey,
  };
}

export function settingsView(): SettingsView {
  const { apiKey, model, concurrency, tone, speakerNotes, scriptStyle } = currentSettings();
  const { active } = getEffectiveProfiles();
  const profiles = llmProfilesView();
  const activeView = profiles.find((p) => p.id === active.id) ?? profiles[0];
  const geminiProfileView =
    activeView?.provider === 'gemini' ? activeView : profiles.find((p) => p.provider === 'gemini');
  const geminiKeySource: 'settings' | 'env' | 'none' =
    geminiProfileView?.keySource === 'settings'
      ? 'settings'
      : geminiProfileView?.keySource === 'env'
        ? 'env'
        : decryptStoredKey(stored.apiKey)
          ? 'settings'
          : process.env.GEMINI_API_KEY
            ? 'env'
            : 'none';
  const geminiKeyHint = geminiProfileView?.keyHint || (apiKey ? apiKey.slice(-4) : '');
  const llm = llmSettingsView();
  return {
    uiLanguage: languagePreference(stored.uiLanguage),
    defaultTranscriptionLanguage: defaultTranscriptionLanguage(),
    model: active.provider === 'gemini' ? (active.model || model) : model,
    concurrency,
    tone,
    speakerNotes,
    scriptStyle,
    apiKeySource: activeView ? activeView.keySource : llm.provider === 'openai' ? llm.keySource : geminiKeySource,
    apiKeyHint: activeView ? activeView.keyHint : llm.provider === 'openai' ? llm.keyHint : geminiKeyHint,
    geminiKeySource,
    geminiKeyHint,
    llm,
    llmProfiles: profiles,
    activeLlmProfileId: active.id,
    imageGen: imageGenSettingsView(),
    tts: ttsSettingsView(),
    studioAgent: studioAgentSettingsView(),
    wikiCompilerModel: wikiCompilerModelSettings(),
    prompter: prompterSettings(),
    console: consoleSettings(),
    hasStoredConsolePrefs: hasStoredConsolePrefs(),
    hud: hudAppearance(),
    displayPolicy: displayPolicySettings(),
    autoExtendOnFullMirror: autoExtendOnFullMirrorSettings(),
    displayProfiles: displayProfilesSettings(),
    pointer: stagePointerSettings(),
    coach: coachSettingsView(),
    pace: paceSettings(),
    shortcuts: shortcutBindings(),
    shortcutStatus: shortcutStatus(),
    assetAutoTag: assetAutoTagEnabled(),
    extractPlaybookWithTemplate: extractPlaybookWithTemplateEnabled(),
    keychainEncrypted: keychainAvailable !== false && !hasSessionOnlyKeys() && !hasFailedKeyDecrypts(),
    hasSessionOnlyKeys: hasSessionOnlyKeys(),
  };
}

export function assetAutoTagEnabled(s: StoredSettings = stored): boolean {
  return s.assetAutoTag !== false;
}

export function extractPlaybookWithTemplateEnabled(s: StoredSettings = stored): boolean {
  return s.extractPlaybookWithTemplate === true;
}

export function coachSettings(): CoachSettings {
  const c = { ...COACH_DEFAULTS, ...stored.coach };
  const text = (v: unknown, fallback: string) => (typeof v === 'string' && v.trim() ? v.trim() : fallback);
  return {
    provider: c.provider === 'openai' || c.provider === 'qwen' ? c.provider : 'gemini',
    geminiModel: text(c.geminiModel, COACH_DEFAULTS.geminiModel),
    openaiBaseUrl: cleanBaseUrl(c.openaiBaseUrl, COACH_DEFAULTS.openaiBaseUrl),
    openaiModel: text(c.openaiModel, COACH_DEFAULTS.openaiModel),
    qwenBaseUrl: cleanBaseUrl(c.qwenBaseUrl, COACH_DEFAULTS.qwenBaseUrl),
    // Bailian's model ids are all lowercase and matched exactly ("Qwen3-ASR-flash" is refused), so a typed name is lowercased.
    qwenModel: text(c.qwenModel, COACH_DEFAULTS.qwenModel).toLowerCase(),
    language: text(c.language, COACH_DEFAULTS.language),
    hotwords: typeof c.hotwords === 'string' ? c.hotwords : '',
    assistModel: text(c.assistModel, COACH_DEFAULTS.assistModel),
    deviceId: typeof c.deviceId === 'string' ? c.deviceId : '',
    stallSeconds: Number.isFinite(c.stallSeconds) ? Math.max(0, Math.min(30, Math.round(c.stallSeconds))) : COACH_DEFAULTS.stallSeconds,
    showTranscript: c.showTranscript !== false,
    followScript: false,
    meetingDefaultMode: c.meetingDefaultMode === 'offline' ? 'offline' : 'online',
    persona: c.persona === 'text' ? 'text' : 'calm',
    personaName: text(c.personaName, COACH_DEFAULTS.personaName).slice(0, 8),
  };
}

export function paceSettings(): PaceSettings {
  const p = { ...PACE_DEFAULTS, ...stored.pace };
  const milestones = Array.isArray(p.milestones) ? p.milestones.filter((m) => PACE_MILESTONES.includes(m)) : PACE_DEFAULTS.milestones;
  return {
    autoStart: p.autoStart !== false,
    milestones: [...new Set(milestones)].sort((a, b) => b - a),
    showClock: p.showClock !== false,
    aheadHints: p.aheadHints !== false,
    speechRate: SPEECH_RATES.includes(p.speechRate) ? p.speechRate : PACE_DEFAULTS.speechRate,
  };
}

function resolveOpenAiCoachKey(): { key: string; source: KeySource; hasOwn: boolean } {
  const own = decryptStoredKey(stored.openaiApiKey);
  if (own) return { key: own, source: 'settings', hasOwn: true };
  const cUrl = coachSettings().openaiBaseUrl;
  const fromProfile = findProfileKeyForOpenAi((u) => u === cUrl);
  if (fromProfile) return { key: fromProfile, source: 'shared', hasOwn: false };
  const lUrl = llmSettings().baseUrl;
  const sharedLlm = decryptStoredKey(stored.llmApiKey);
  if (cUrl === lUrl && sharedLlm) return { key: sharedLlm, source: 'shared', hasOwn: false };
  const envKey = envKeyForUrl(cUrl);
  if (envKey) return { key: envKey, source: 'env', hasOwn: false };
  return { key: '', source: 'none', hasOwn: false };
}

export function openaiApiKey(): string {
  return resolveOpenAiCoachKey().key;
}

function resolveQwenCoachKey(): { key: string; source: KeySource; hasOwn: boolean } {
  const own = decryptStoredKey(stored.qwenApiKey);
  if (own) return { key: own, source: 'settings', hasOwn: true };
  const qUrl = coachSettings().qwenBaseUrl;
  if (isDashScopeUrl(qUrl)) {
    const fromProfile = findProfileKeyForOpenAi(isDashScopeUrl);
    if (fromProfile) return { key: fromProfile, source: 'shared', hasOwn: false };
    const sharedLlm = decryptStoredKey(stored.llmApiKey);
    if (isDashScopeUrl(llmSettings().baseUrl) && sharedLlm) return { key: sharedLlm, source: 'shared', hasOwn: false };
    const envKey = process.env.DASHSCOPE_API_KEY || '';
    if (envKey) return { key: envKey, source: 'env', hasOwn: false };
    return { key: '', source: 'none', hasOwn: false };
  }
  const fromProfile = findProfileKeyForOpenAi((u) => u === qUrl);
  if (fromProfile) return { key: fromProfile, source: 'shared', hasOwn: false };
  const lUrl = llmSettings().baseUrl;
  const sharedLlm = decryptStoredKey(stored.llmApiKey);
  if (qUrl === lUrl && sharedLlm) return { key: sharedLlm, source: 'shared', hasOwn: false };
  const envKey = envKeyForUrl(qUrl);
  if (envKey) return { key: envKey, source: 'env', hasOwn: false };
  return { key: '', source: 'none', hasOwn: false };
}

export function qwenApiKey(): string {
  return resolveQwenCoachKey().key;
}

function coachSettingsView(): CoachSettingsView {
  const oa = resolveOpenAiCoachKey();
  const qw = resolveQwenCoachKey();
  return {
    ...coachSettings(),
    openaiKeySet: Boolean(oa.key),
    openaiKeyHint: oa.key ? oa.key.slice(-4) : '',
    openaiKeySource: oa.source,
    openaiHasOwnKey: oa.hasOwn,
    qwenKeySet: Boolean(qw.key),
    qwenKeyHint: qw.key ? qw.key.slice(-4) : '',
    qwenKeySource: qw.source,
    qwenHasOwnKey: qw.hasOwn,
  };
}

interface KeyStaging {
  opened: Map<string, string>;
  session: Map<string, string>;
}

async function encrypt(value: string, staging?: KeyStaging): Promise<StoredKey> {
  const available = await probeKeychainAvailability();
  if (!available) {
    // Never fall back to writing plaintext API keys to settings.json: keep in memory for this run only.
    const token = `session:${randomUUID()}`;
    (staging ? staging.session : sessionOnlyKeys).set(token, value);
    return { encrypted: false, sessionOnly: true, value: token };
  }
  const encrypted = (await safeStorage.encryptStringAsync(value)).toString('base64');
  (staging ? staging.opened : opened).set(encrypted, value);
  return { encrypted: true, value: encrypted };
}

export function prompterSettings(src: StoredSettings = stored): PrompterSettings {
  const raw = src.prompter;
  const rawLayout = raw?.scriptLayout ?? src.hud?.scriptLayout;
  const mode: CardMode =
    raw?.mode === 'guidance' || raw?.mode === 'verbatim' ? raw.mode : PROMPTER_DEFAULTS.mode;
  const scriptLayout: ScriptLayout = rawLayout === 'paragraph' ? 'paragraph' : 'beats';
  return {
    autoShowOnPresent: raw?.autoShowOnPresent === false ? false : true,
    mode,
    scriptLayout,
  };
}

export function hasStoredConsolePrefs(src: StoredSettings = stored): boolean {
  const raw = src.console;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  return (
    raw.theme === 'dark' ||
    raw.theme === 'light' ||
    (typeof raw.fontSize === 'number' && Number.isFinite(raw.fontSize))
  );
}

export function consoleSettings(src: StoredSettings = stored): ResolvedConsoleSettings {
  const raw = src.console;
  const hudStyle =
    src.hud?.style && HUD_STYLES.includes(src.hud.style) ? src.hud.style : HUD_DEFAULTS.style;
  const theme: ConsoleTheme =
    raw?.theme === 'dark' || raw?.theme === 'light'
      ? raw.theme
      : hudStyle === 'light'
        ? 'light'
        : 'dark';
  const rawFontSize = raw?.fontSize;
  const fontSize =
    typeof rawFontSize === 'number' && Number.isFinite(rawFontSize)
      ? Math.max(16, Math.min(30, Math.round(rawFontSize)))
      : CONSOLE_DEFAULTS.fontSize;
  const fillScreen =
    typeof raw?.fillScreen === 'boolean' ? raw.fillScreen : DEFAULT_CONSOLE_FILL_SCREEN;
  const splitRatio = clampConsoleSplitRatio(raw?.splitRatio, DEFAULT_CONSOLE_SPLIT_RATIO);
  const slideStripOpen =
    typeof raw?.slideStripOpen === 'boolean' ? raw.slideStripOpen : DEFAULT_CONSOLE_SLIDE_STRIP_OPEN;
  return { theme, fontSize, fillScreen, splitRatio, slideStripOpen };
}

export function hudAppearance(src: StoredSettings = stored): HudAppearance {
  const h = { ...HUD_DEFAULTS, ...src.hud };
  const clamp = (v: number, min: number, max: number, fallback: number) => (Number.isFinite(v) ? Math.max(min, Math.min(max, v)) : fallback);
  return {
    style: HUD_STYLES.includes(h.style) ? h.style : HUD_DEFAULTS.style,
    fontSize: clamp(h.fontSize, 12, 24, HUD_DEFAULTS.fontSize),
    width: clamp(h.width, 480, 1000, HUD_DEFAULTS.width),
    opacity: clamp(h.opacity, 0.6, 1, HUD_DEFAULTS.opacity),
    dock: HUD_DOCKS.includes(h.dock) ? h.dock : HUD_DEFAULTS.dock,
    displayId: Number.isFinite(h.displayId) ? h.displayId : null,
    scriptLayout: prompterSettings(src).scriptLayout,
  };
}

export function displayPolicySettings(src: StoredSettings = stored): MirrorProtectionPolicy {
  return normalizeMirrorPolicy(src.displayPolicy);
}

export function autoExtendOnFullMirrorSettings(src: StoredSettings = stored): boolean {
  return normalizeAutoExtendOnFullMirror(src.autoExtendOnFullMirror);
}

export function stagePointerSettings(src: StoredSettings = stored): StagePointerPrefs {
  return normalizeStagePointerPrefs(src.pointer);
}

export function displayProfilesSettings(
  src: StoredSettings = stored,
): Record<string, DisplayTopologyProfile> {
  return normalizeDisplayProfiles(src.displayProfiles);
}

export function getDisplayProfile(
  fingerprint: string,
  src: StoredSettings = stored,
): DisplayTopologyProfile | null {
  if (typeof fingerprint !== 'string' || !DISPLAY_FINGERPRINT_RE.test(fingerprint)) {
    return null;
  }
  const profiles = normalizeDisplayProfiles(src.displayProfiles);
  if (!Object.prototype.hasOwnProperty.call(profiles, fingerprint)) {
    return null;
  }
  return { ...profiles[fingerprint] };
}

export function saveDisplayProfile(
  fingerprint: string,
  config: Partial<PresentationDisplayConfig>,
): Promise<DisplayTopologyProfile> {
  if (typeof fingerprint !== 'string' || !DISPLAY_FINGERPRINT_RE.test(fingerprint)) {
    return Promise.reject(new Error(`Invalid display topology fingerprint: ${String(fingerprint)}`));
  }
  const run = settingsWriteQueue.then(async () => {
    const draft: StoredSettings = structuredClone(stored);
    const profiles = normalizeDisplayProfiles(draft.displayProfiles);
    const existing = Object.prototype.hasOwnProperty.call(profiles, fingerprint)
      ? profiles[fingerprint]
      : DEFAULT_PRESENTATION_DISPLAY_CONFIG;
    const rawPatch = config && typeof config === 'object' && !Array.isArray(config) ? config : {};
    const stageDisplayId = isValidDisplayTargetId(rawPatch.stageDisplayId)
      ? rawPatch.stageDisplayId
      : existing.stageDisplayId;
    const prompterDisplayId = isValidDisplayTargetId(rawPatch.prompterDisplayId)
      ? rawPatch.prompterDisplayId
      : existing.prompterDisplayId;
    const prompterMode = isValidPrompterMode(rawPatch.prompterMode)
      ? rawPatch.prompterMode
      : existing.prompterMode;

    let maxUpdatedAt = 0;
    for (const p of Object.values(profiles)) {
      if (p.updatedAt > maxUpdatedAt) maxUpdatedAt = p.updatedAt;
    }
    const updatedAt = Math.max(Date.now(), maxUpdatedAt + 1);
    const saved: DisplayTopologyProfile = {
      fingerprint,
      stageDisplayId,
      prompterMode,
      prompterDisplayId,
      updatedAt,
    };
    draft.displayProfiles = normalizeDisplayProfiles({
      ...profiles,
      [fingerprint]: saved,
    });
    await writeSettingsAtomic(draft);
    stored = draft;
    return { ...saved };
  });
  settingsWriteQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export function resetDisplayProfile(fingerprint: string): Promise<void> {
  if (typeof fingerprint !== 'string' || !DISPLAY_FINGERPRINT_RE.test(fingerprint)) {
    return Promise.resolve();
  }
  const run = settingsWriteQueue.then(async () => {
    const draft: StoredSettings = structuredClone(stored);
    const profiles = normalizeDisplayProfiles(draft.displayProfiles);
    if (!Object.prototype.hasOwnProperty.call(profiles, fingerprint)) {
      return;
    }
    delete profiles[fingerprint];
    if (Object.keys(profiles).length > 0) {
      draft.displayProfiles = profiles;
    } else {
      delete draft.displayProfiles;
    }
    await writeSettingsAtomic(draft);
    stored = draft;
  });
  settingsWriteQueue = run.catch(() => {});
  return run;
}

let settingsWriteQueue: Promise<void> = Promise.resolve();

async function applySettingsUpdate(patch: SettingsPatch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return;

  // Transactional update: mutate an isolated deep clone and stage newly encrypted keys,
  // committing to module state ONLY after encryption and atomic rename succeed.
  const draft: StoredSettings = structuredClone(stored);
  if (patch.uiLanguage !== undefined && languagePreference(patch.uiLanguage) === patch.uiLanguage) {
    draft.uiLanguage = patch.uiLanguage;
  }
  const staging: KeyStaging = { opened: new Map(), session: new Map() };
  let touchedProfiles = false;

  if (patch.upsertLlmProfile) {
    const up = patch.upsertLlmProfile;
    const { profiles } = ensureMutableProfiles(draft);
    const idx = up.id ? profiles.findIndex((p) => p.id === up.id) : -1;
    if (idx >= 0) {
      const prev = profiles[idx];
      const nextProvider: LlmProvider = up.provider === 'openai' ? 'openai' : up.provider === 'gemini' ? 'gemini' : prev.provider;
      const nextBaseUrl =
        nextProvider === 'openai'
          ? cleanBaseUrl(up.baseUrl !== undefined ? up.baseUrl : prev.baseUrl, LLM_DEFAULTS.baseUrl)
          : '';
      // Security: clear the previously bound API key whenever provider type or endpoint origin changes
      // unless a brand-new key was explicitly passed in the same update.
      const providerChanged = prev.provider !== nextProvider;
      const originChanged =
        nextProvider === 'openai' &&
        prev.provider === 'openai' &&
        up.baseUrl !== undefined &&
        urlOriginKey(prev.baseUrl ?? '') !== urlOriginKey(nextBaseUrl);
      let nextKey = providerChanged || originChanged ? undefined : prev.apiKey;
      if (up.apiKey === null) nextKey = undefined;
      else if (up.apiKey !== undefined) {
        const trimmed = up.apiKey.trim();
        nextKey = trimmed ? await encrypt(trimmed, staging) : undefined;
      }
      profiles[idx] = normalizeStoredProfile({
        ...prev,
        ...(up.name !== undefined ? { name: up.name.trim() || prev.name } : {}),
        provider: nextProvider,
        baseUrl: nextBaseUrl,
        ...(up.model !== undefined ? { model: up.model.trim() || (nextProvider === 'gemini' ? DEFAULT_MODEL : LLM_DEFAULTS.model) } : {}),
        ...(up.assistModel !== undefined ? { assistModel: up.assistModel.trim() || LLM_DEFAULTS.assistModel } : {}),
        ...(up.vision !== undefined ? { vision: Boolean(up.vision) } : {}),
        ...(up.thinkingEffort !== undefined ? { thinkingEffort: normalizeLlmThinkingEffort(up.thinkingEffort) } : {}),
        apiKey: nextKey,
      });
      if (up.activate) draft.activeLlmProfileId = profiles[idx].id;
    } else {
      const nextProvider: LlmProvider = up.provider === 'openai' ? 'openai' : 'gemini';
      const nextBaseUrl = nextProvider === 'openai' ? cleanBaseUrl(up.baseUrl, LLM_DEFAULTS.baseUrl) : '';
      let nextKey: StoredKey | undefined;
      if (typeof up.apiKey === 'string' && up.apiKey.trim()) {
        nextKey = await encrypt(up.apiKey.trim(), staging);
      }
      const created = normalizeStoredProfile({
        id: up.id?.trim() || `api-${randomUUID().slice(0, 8)}`,
        name:
          up.name?.trim() ||
          (nextProvider === 'gemini' ? 'Google Gemini' : inferOpenAiProfileName(nextBaseUrl)),
        provider: nextProvider,
        baseUrl: nextBaseUrl,
        model: up.model?.trim() || (nextProvider === 'gemini' ? DEFAULT_MODEL : LLM_DEFAULTS.model),
        assistModel: up.assistModel?.trim() || LLM_DEFAULTS.assistModel,
        vision: up.vision !== false,
        thinkingEffort: normalizeLlmThinkingEffort(up.thinkingEffort),
        apiKey: nextKey,
      });
      profiles.push(created);
      if (up.activate !== false) draft.activeLlmProfileId = created.id;
    }
    touchedProfiles = true;
  }

  if (patch.deleteLlmProfileId) {
    const { profiles } = ensureMutableProfiles(draft);
    if (profiles.length > 1) {
      const next = profiles.filter((p) => p.id !== patch.deleteLlmProfileId);
      if (next.length > 0 && next.length !== profiles.length) {
        draft.llmProfiles = next;
        if (draft.activeLlmProfileId === patch.deleteLlmProfileId) {
          draft.activeLlmProfileId = next[0].id;
        }
        if (draft.wikiCompilerModel?.profileId === patch.deleteLlmProfileId) {
          delete draft.wikiCompilerModel;
        }
        if (draft.studioAgent?.scriptModel?.profileId === patch.deleteLlmProfileId) {
          const nextStudioAgent = { ...draft.studioAgent };
          delete nextStudioAgent.scriptModel;
          draft.studioAgent = nextStudioAgent;
        }
        if (draft.studioAgent?.favoriteModels?.profiles && patch.deleteLlmProfileId in draft.studioAgent.favoriteModels.profiles) {
          const restProfiles = { ...draft.studioAgent.favoriteModels.profiles };
          delete restProfiles[patch.deleteLlmProfileId];
          draft.studioAgent = {
            ...draft.studioAgent,
            favoriteModels: {
              ...draft.studioAgent.favoriteModels,
              profiles: restProfiles,
            },
          };
        }
        touchedProfiles = true;
      }
    }
  }

  if (patch.activeLlmProfileId) {
    const { profiles } = ensureMutableProfiles(draft);
    if (profiles.some((p) => p.id === patch.activeLlmProfileId)) {
      draft.activeLlmProfileId = patch.activeLlmProfileId;
      touchedProfiles = true;
    }
  }

  if (patch.apiKey === null) {
    delete draft.apiKey;
    const { profiles, active } = ensureMutableProfiles(draft);
    const target = active.provider === 'gemini' ? active : profiles.find((p) => p.provider === 'gemini');
    if (target) {
      delete target.apiKey;
      touchedProfiles = true;
    }
  } else if (patch.apiKey !== undefined) {
    const trimmed = patch.apiKey.trim();
    const { profiles, active } = ensureMutableProfiles(draft);
    const target = active.provider === 'gemini' ? active : profiles.find((p) => p.provider === 'gemini');
    if (trimmed) {
      const enc = await encrypt(trimmed, staging);
      draft.apiKey = enc;
      if (target) {
        target.apiKey = enc;
        touchedProfiles = true;
      }
    } else {
      delete draft.apiKey;
      if (target) {
        delete target.apiKey;
        touchedProfiles = true;
      }
    }
  }

  if (patch.llm) {
    const { apiKey: llmKey, ...llm } = patch.llm;
    let encKey: StoredKey | null | undefined;
    if (llmKey === null) {
      delete draft.llmApiKey;
      encKey = null;
    } else if (llmKey !== undefined) {
      const trimmed = llmKey.trim();
      if (trimmed) {
        encKey = await encrypt(trimmed, staging);
        draft.llmApiKey = encKey;
      } else {
        delete draft.llmApiKey;
        encKey = null;
      }
    }
    draft.llm = { ...draft.llm, ...llm };
    const { profiles, active } = ensureMutableProfiles(draft);
    let target = active;
    if (llm.provider && llm.provider !== active.provider) {
      const existing = profiles.find((p) => p.provider === llm.provider);
      if (existing) {
        target = existing;
        draft.activeLlmProfileId = existing.id;
      } else {
        const created = normalizeStoredProfile({
          id: `${llm.provider}-${randomUUID().slice(0, 6)}`,
          name: llm.provider === 'gemini' ? 'Google Gemini' : inferOpenAiProfileName(llm.baseUrl ?? LLM_DEFAULTS.baseUrl),
          provider: llm.provider,
          baseUrl: llm.baseUrl ?? LLM_DEFAULTS.baseUrl,
          model: llm.model ?? (llm.provider === 'gemini' ? DEFAULT_MODEL : LLM_DEFAULTS.model),
          assistModel: llm.assistModel ?? LLM_DEFAULTS.assistModel,
          vision: llm.vision !== false,
          thinkingEffort: normalizeLlmThinkingEffort(llm.thinkingEffort),
        });
        profiles.push(created);
        target = created;
        draft.activeLlmProfileId = created.id;
      }
    }
    if (llm.baseUrl !== undefined && target.provider === 'openai') {
      const nextUrl = cleanBaseUrl(llm.baseUrl, LLM_DEFAULTS.baseUrl);
      if (urlOriginKey(target.baseUrl ?? '') !== urlOriginKey(nextUrl) && encKey === undefined) {
        delete target.apiKey;
      }
      target.baseUrl = nextUrl;
    }
    if (llm.model !== undefined && llm.model.trim()) target.model = llm.model.trim();
    if (llm.assistModel !== undefined && llm.assistModel.trim()) target.assistModel = llm.assistModel.trim();
    if (llm.vision !== undefined) target.vision = Boolean(llm.vision);
    if (llm.thinkingEffort !== undefined) target.thinkingEffort = normalizeLlmThinkingEffort(llm.thinkingEffort);
    if (encKey === null) delete target.apiKey;
    else if (encKey !== undefined) target.apiKey = encKey;
    touchedProfiles = true;
  }

  if (patch.model !== undefined) {
    draft.model = patch.model.trim() || undefined;
    const { profiles, active } = ensureMutableProfiles(draft);
    const target = active.provider === 'gemini' ? active : profiles.find((p) => p.provider === 'gemini');
    if (target && patch.model.trim()) {
      target.model = patch.model.trim();
      touchedProfiles = true;
    }
  }

  if (touchedProfiles) {
    syncLegacyMirrorsFromProfiles(draft);
  }
  if (patch.imageGen) {
    const { apiKey: imgKey, ...imageGen } = patch.imageGen;
    const prevCfg = imageGenSettings(draft);
    const prevProvider = prevCfg.provider;
    const nextProvider: ImageGenProvider =
      imageGen.provider !== undefined && IMAGE_PROVIDERS.includes(imageGen.provider)
        ? imageGen.provider
        : prevProvider;
    const prevBaseUrl = prevCfg.openaiBaseUrl;
    const nextBaseUrl =
      imageGen.openaiBaseUrl !== undefined
        ? cleanBaseUrl(imageGen.openaiBaseUrl, IMAGE_GEN_DEFAULTS.openaiBaseUrl)
        : prevBaseUrl;
    const providerChanged = prevProvider !== nextProvider;
    const originChanged =
      imageGen.openaiBaseUrl !== undefined && urlOriginKey(prevBaseUrl) !== urlOriginKey(nextBaseUrl);
    if (imgKey === null) {
      delete draft.imageApiKey;
      delete draft.imageApiKeyScope;
    } else if (imgKey !== undefined) {
      const trimmed = imgKey.trim();
      if (trimmed) {
        draft.imageApiKey = await encrypt(trimmed, staging);
        draft.imageApiKeyScope =
          nextProvider === 'openai'
            ? { provider: 'openai', origin: urlOriginKey(nextBaseUrl) }
            : { provider: nextProvider };
      } else {
        delete draft.imageApiKey;
        delete draft.imageApiKeyScope;
      }
    } else if (providerChanged || originChanged) {
      delete draft.imageApiKey;
      delete draft.imageApiKeyScope;
    }
    draft.imageGen = { ...draft.imageGen, ...imageGen };
  }
  if (patch.tts) {
    const { apiKey: ttsKey, ...tts } = patch.tts;
    const prevCfg = ttsSettings(draft);
    const prevProvider = prevCfg.provider;
    const nextProvider: TtsProvider =
      tts.provider !== undefined && TTS_PROVIDERS.includes(tts.provider) ? tts.provider : prevProvider;
    const nextCfgDraft = ttsSettings({ ...draft, tts: { ...draft.tts, ...tts, provider: nextProvider } });
    const prevOrigin = urlOriginKey(ttsEndpointUrlForScope(prevCfg));
    const nextOrigin = urlOriginKey(ttsEndpointUrlForScope(nextCfgDraft));
    const providerChanged = prevProvider !== nextProvider;
    const originChanged =
      (tts.qwenBaseUrl !== undefined || tts.openaiBaseUrl !== undefined) && prevOrigin !== nextOrigin;
    if (ttsKey === null) {
      delete draft.ttsApiKey;
      delete draft.ttsApiKeyScope;
    } else if (ttsKey !== undefined) {
      const trimmed = ttsKey.trim();
      if (trimmed) {
        draft.ttsApiKey = await encrypt(trimmed, staging);
        draft.ttsApiKeyScope =
          nextProvider === 'qwen' || nextProvider === 'openai'
            ? { provider: nextProvider, origin: nextOrigin }
            : { provider: nextProvider };
      } else {
        delete draft.ttsApiKey;
        delete draft.ttsApiKeyScope;
      }
    } else if (providerChanged || originChanged) {
      delete draft.ttsApiKey;
      delete draft.ttsApiKeyScope;
    }
    draft.tts = { ...draft.tts, ...tts };
  }
  if (patch.studioAgent) {
    const { favoriteModels: favPatch, scriptModel: scriptModelPatch, ...restAgent } = patch.studioAgent;
    const prevFav = draft.studioAgent?.favoriteModels ?? {};
    const nextProfiles =
      favPatch?.profiles !== undefined
        ? {
            ...sanitizeProfileFavorites(prevFav.profiles),
            ...sanitizeProfileFavorites(favPatch.profiles),
          }
        : prevFav.profiles;
    const nextFav = favPatch
      ? {
          ...prevFav,
          ...(favPatch.gemini !== undefined ? { gemini: sanitizeModelList(favPatch.gemini) } : {}),
          ...(favPatch.openai !== undefined ? { openai: sanitizeModelList(favPatch.openai) } : {}),
          ...(nextProfiles !== undefined ? { profiles: nextProfiles } : {}),
          ...(favPatch.codex !== undefined ? { codex: sanitizeModelList(favPatch.codex) } : {}),
          ...(favPatch.claude !== undefined ? { claude: sanitizeModelList(favPatch.claude) } : {}),
          ...(favPatch.antigravity !== undefined ? { antigravity: sanitizeModelList(favPatch.antigravity) } : {}),
        }
      : draft.studioAgent?.favoriteModels;
    const nextStudioAgent: Partial<StudioAgentSettings> = {
      ...draft.studioAgent,
      ...restAgent,
      ...(nextFav ? { favoriteModels: nextFav } : {}),
    };
    if (scriptModelPatch !== undefined) {
      const normalizedScriptModel = normalizeStudioScriptModel(scriptModelPatch);
      if (normalizedScriptModel) {
        nextStudioAgent.scriptModel = normalizedScriptModel;
      } else {
        delete nextStudioAgent.scriptModel;
      }
    }
    draft.studioAgent = nextStudioAgent;
  }
  if (patch.coach) {
    const { openaiApiKey: key, qwenApiKey: qwen, ...coach } = patch.coach;
    const prevOpenAiBaseUrl = cleanBaseUrl(draft.coach?.openaiBaseUrl, COACH_DEFAULTS.openaiBaseUrl);
    const nextOpenAiBaseUrl =
      coach.openaiBaseUrl !== undefined
        ? cleanBaseUrl(coach.openaiBaseUrl, COACH_DEFAULTS.openaiBaseUrl)
        : prevOpenAiBaseUrl;
    const openAiOriginChanged =
      coach.openaiBaseUrl !== undefined && urlOriginKey(prevOpenAiBaseUrl) !== urlOriginKey(nextOpenAiBaseUrl);

    const prevQwenBaseUrl = cleanBaseUrl(draft.coach?.qwenBaseUrl, COACH_DEFAULTS.qwenBaseUrl);
    const nextQwenBaseUrl =
      coach.qwenBaseUrl !== undefined
        ? cleanBaseUrl(coach.qwenBaseUrl, COACH_DEFAULTS.qwenBaseUrl)
        : prevQwenBaseUrl;
    const qwenOriginChanged =
      coach.qwenBaseUrl !== undefined && urlOriginKey(prevQwenBaseUrl) !== urlOriginKey(nextQwenBaseUrl);

    if (key === null) {
      delete draft.openaiApiKey;
    } else if (key !== undefined) {
      const trimmed = key.trim();
      if (trimmed) draft.openaiApiKey = await encrypt(trimmed, staging);
      else delete draft.openaiApiKey;
    } else if (openAiOriginChanged) {
      delete draft.openaiApiKey;
    }

    if (qwen === null) {
      delete draft.qwenApiKey;
    } else if (qwen !== undefined) {
      const trimmed = qwen.trim();
      if (trimmed) draft.qwenApiKey = await encrypt(trimmed, staging);
      else delete draft.qwenApiKey;
    } else if (qwenOriginChanged) {
      delete draft.qwenApiKey;
    }

    const { followScript: _droppedFollowScript, ...cleanCoach } = coach;
    const nextCoach: Partial<CoachSettings> = { ...draft.coach, ...cleanCoach };
    delete (nextCoach as Record<string, unknown>).followScript;
    draft.coach = nextCoach;
  }
  if (typeof patch.concurrency === 'number' && Number.isFinite(patch.concurrency)) {
    draft.concurrency = Math.max(1, Math.min(MAX_CONCURRENCY, Math.round(patch.concurrency)));
  }
  if (patch.tone !== undefined && SPEAKING_TONES.includes(patch.tone)) draft.tone = patch.tone;
  if (patch.speakerNotes !== undefined) draft.speakerNotes = patch.speakerNotes.slice(0, 3000);
  if (patch.scriptStyle !== undefined && typeof patch.scriptStyle === 'object') {
    const prev = scriptStyleSettings(draft);
    const merged: ScriptStyleSettings = { ...prev, ...patch.scriptStyle };
    const customStyles =
      patch.scriptStyle.customStyles !== undefined
        ? sanitizeCustomStyles(patch.scriptStyle.customStyles)
        : prev.customStyles ?? [];
    const activeCustomStyleId =
      typeof merged.activeCustomStyleId === 'string' && customStyles.some((s) => s.id === merged.activeCustomStyleId)
        ? merged.activeCustomStyleId
        : undefined;
    const traits =
      patch.scriptStyle.traits !== undefined ? sanitizeTraits(patch.scriptStyle.traits) : prev.traits;
    const bannedWords =
      patch.scriptStyle.bannedWords !== undefined ? sanitizeBannedWords(patch.scriptStyle.bannedWords) : prev.bannedWords;
    const spokenAliases =
      patch.scriptStyle.spokenAliases !== undefined
        ? sanitizeSpokenAliases(patch.scriptStyle.spokenAliases)
        : prev.spokenAliases;
    const audienceGreeting =
      typeof merged.audienceGreeting === 'string' ? merged.audienceGreeting.trim().slice(0, 40) : '';
    const referenceSample =
      typeof merged.referenceSample === 'string' ? merged.referenceSample.trim().slice(0, 3000) : '';
    draft.scriptStyle = {
      ...(activeCustomStyleId ? { activeCustomStyleId } : {}),
      ...(audienceGreeting ? { audienceGreeting } : {}),
      ...(traits !== undefined ? { traits } : {}),
      ...(bannedWords !== undefined ? { bannedWords } : {}),
      ...(spokenAliases !== undefined ? { spokenAliases } : {}),
      ...(referenceSample ? { referenceSample } : {}),
      ...(customStyles.length > 0 ? { customStyles } : {}),
    };
  }
  if (patch.wikiCompilerModel !== undefined) {
    const normalized = normalizeWikiCompilerModel(patch.wikiCompilerModel);
    if (normalized) {
      draft.wikiCompilerModel = normalized;
    } else {
      delete draft.wikiCompilerModel;
    }
  }
  if (patch.prompter && typeof patch.prompter === 'object') {
    const nextPrompter: Partial<PrompterSettings> = { ...draft.prompter };
    if (typeof patch.prompter.autoShowOnPresent === 'boolean') {
      nextPrompter.autoShowOnPresent = patch.prompter.autoShowOnPresent;
    }
    if (patch.prompter.mode === 'guidance' || patch.prompter.mode === 'verbatim') {
      nextPrompter.mode = patch.prompter.mode;
    }
    if (patch.prompter.scriptLayout === 'beats' || patch.prompter.scriptLayout === 'paragraph') {
      nextPrompter.scriptLayout = patch.prompter.scriptLayout;
      if (draft.hud && 'scriptLayout' in draft.hud) {
        const nextHud = { ...draft.hud };
        delete nextHud.scriptLayout;
        draft.hud = nextHud;
      }
    }
    draft.prompter = nextPrompter;
  }
  if (patch.console && typeof patch.console === 'object' && !Array.isArray(patch.console)) {
    const nextConsole: Partial<ConsoleSettings> = { ...draft.console };
    if (patch.console.theme === 'dark' || patch.console.theme === 'light') {
      nextConsole.theme = patch.console.theme;
    }
    if (typeof patch.console.fontSize === 'number' && Number.isFinite(patch.console.fontSize)) {
      nextConsole.fontSize = Math.max(16, Math.min(30, Math.round(patch.console.fontSize)));
    }
    if (typeof patch.console.fillScreen === 'boolean') {
      nextConsole.fillScreen = patch.console.fillScreen;
    }
    if (typeof patch.console.splitRatio === 'number' && Number.isFinite(patch.console.splitRatio)) {
      nextConsole.splitRatio = clampConsoleSplitRatio(patch.console.splitRatio);
    }
    if (typeof patch.console.slideStripOpen === 'boolean') {
      nextConsole.slideStripOpen = patch.console.slideStripOpen;
    }
    draft.console = nextConsole;
  }
  if (patch.hud) {
    const { qaDock: _droppedQaDock, scriptLayout: legacyScriptLayout, ...cleanHud } = patch.hud;
    const existingLegacyLayout =
      draft.hud?.scriptLayout === 'beats' || draft.hud?.scriptLayout === 'paragraph'
        ? draft.hud.scriptLayout
        : undefined;
    if (patch.prompter?.scriptLayout === undefined) {
      if (legacyScriptLayout === 'beats' || legacyScriptLayout === 'paragraph') {
        draft.prompter = { ...draft.prompter, scriptLayout: legacyScriptLayout };
      } else if (draft.prompter?.scriptLayout === undefined && existingLegacyLayout) {
        draft.prompter = { ...draft.prompter, scriptLayout: existingLegacyLayout };
      }
    }
    const mergedHud: Partial<HudAppearance> = { ...draft.hud, ...cleanHud };
    delete mergedHud.qaDock;
    delete mergedHud.scriptLayout;
    draft.hud = mergedHud;
  }
  if (
    typeof patch.displayPolicy === 'string' &&
    MIRROR_PROTECTION_POLICIES.includes(patch.displayPolicy as MirrorProtectionPolicy)
  ) {
    draft.displayPolicy = patch.displayPolicy as MirrorProtectionPolicy;
  }
  if (typeof patch.autoExtendOnFullMirror === 'boolean') {
    draft.autoExtendOnFullMirror = patch.autoExtendOnFullMirror;
  }
  if (
    patch.displayProfiles !== undefined &&
    patch.displayProfiles !== null &&
    typeof patch.displayProfiles === 'object' &&
    !Array.isArray(patch.displayProfiles)
  ) {
    const normalizedProfiles = normalizeDisplayProfiles(patch.displayProfiles);
    if (Object.keys(normalizedProfiles).length > 0) {
      draft.displayProfiles = normalizedProfiles;
    } else {
      delete draft.displayProfiles;
    }
  }
  if (patch.pointer && typeof patch.pointer === 'object' && !Array.isArray(patch.pointer)) {
    const nextPointer = stagePointerSettings(draft);
    if (
      typeof patch.pointer.mode === 'string' &&
      STAGE_POINTER_MODES.includes(patch.pointer.mode as StagePointerMode)
    ) {
      nextPointer.mode = patch.pointer.mode as StagePointerMode;
    }
    if (
      typeof patch.pointer.style === 'string' &&
      STAGE_POINTER_STYLES.includes(patch.pointer.style as StagePointerStyle)
    ) {
      nextPointer.style = patch.pointer.style as StagePointerStyle;
    }
    draft.pointer = nextPointer;
  }
  if (patch.pace) draft.pace = { ...draft.pace, ...patch.pace };
  if (typeof patch.assetAutoTag === 'boolean') {
    draft.assetAutoTag = patch.assetAutoTag;
  }
  if (typeof patch.extractPlaybookWithTemplate === 'boolean') {
    draft.extractPlaybookWithTemplate = patch.extractPlaybookWithTemplate;
  }
  if (patch.shortcuts) {
    // Validate and block in-app conflicts against the next binding map before persisting.
    const current = resolveShortcutBindings(draft.shortcuts);
    const next: ShortcutBindings = { ...current };
    for (const id of SHORTCUT_ACTION_IDS) {
      if (!(id in patch.shortcuts)) continue;
      const raw = patch.shortcuts[id];
      if (raw === null) {
        next[id] = null;
      } else if (typeof raw === 'string') {
        const checked = validateShortcutAccelerator(raw);
        if (!checked.ok) continue;
        // Allow batch resets (where all conflicting keys are being replaced in the same patch)
        // by applying valid values first, then checking duplicates below.
        next[id] = checked.accelerator;
      }
    }
    // Enforce no duplicate bindings across both single-key and multi-key patches.
    const patchKeys = (Object.keys(patch.shortcuts) as (keyof ShortcutBindings)[]).filter((k) =>
      SHORTCUT_ACTION_IDS.includes(k as (typeof SHORTCUT_ACTION_IDS)[number]),
    );
    if (patchKeys.length === 1) {
      const targetId = patchKeys[0];
      const candidate = next[targetId];
      if (candidate && findShortcutConflict(current, targetId, candidate)) {
        next[targetId] = current[targetId];
      }
    } else if (patchKeys.length > 1) {
      const seen = new Set<string>();
      for (const id of SHORTCUT_ACTION_IDS) {
        const acc = next[id];
        if (!acc) continue;
        const effective = normalizePlatformAccelerator(acc);
        if (!effective || seen.has(effective)) {
          // Revert duplicate patched key back to previous value if unique, else disable.
          const prev = current[id];
          const prevEffective = prev ? normalizePlatformAccelerator(prev) : null;
          next[id] = prev && prevEffective && !seen.has(prevEffective) ? prev : null;
          if (next[id] && prevEffective) seen.add(prevEffective);
        } else {
          seen.add(effective);
        }
      }
    }
    const overrides: ShortcutPatch = {};
    for (const id of SHORTCUT_ACTION_IDS) {
      if (isShortcutCustomized(next, id)) {
        overrides[id] = next[id];
      }
    }
    if (Object.keys(overrides).length > 0) draft.shortcuts = overrides;
    else delete draft.shortcuts;
  }

  await writeSettingsAtomic(draft);

  // Commit staged keys and mutated draft only after disk persistence succeeds.
  for (const [k, v] of staging.opened) {
    opened.set(k, v);
    failedDecrypts.delete(k);
  }
  for (const [k, v] of staging.session) sessionOnlyKeys.set(k, v);
  stored = draft;
  if (patch.uiLanguage !== undefined) applyUiLanguage();
  pruneKeyCaches(stored);
  if (
    patch.studioAgent &&
    (patch.studioAgent.engine !== undefined ||
      patch.studioAgent.cliBin !== undefined ||
      patch.studioAgent.claudeBin !== undefined ||
      patch.studioAgent.agyBin !== undefined)
  ) {
    invalidateCliDetectionCache();
  }
  if (patch.imageGen && patch.imageGen.codexBin !== undefined) {
    invalidateCliDetectionCache();
  }
}

export function updateSettings(patch: SettingsPatch): Promise<void> {
  const run = settingsWriteQueue.then(() => applySettingsUpdate(patch));
  settingsWriteQueue = run.catch(() => {});
  return run;
}

export async function flushSettingsWrites(): Promise<void> {
  let pending = settingsWriteQueue;
  while (true) {
    await pending;
    if (pending === settingsWriteQueue) break;
    pending = settingsWriteQueue;
  }
}
