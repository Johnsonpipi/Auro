// Types shared by the main process and both windows (imported type-only by the renderer).
import type { ShortcutBindings, ShortcutPatch, ShortcutStatusMap } from './shortcuts';
export type { ShortcutActionId, ShortcutBinding, ShortcutBindings, ShortcutGroupId, ShortcutMeta, ShortcutPatch, ShortcutStatus, ShortcutStatusMap } from './shortcuts';

export type PptState =
  | { kind: 'none' }
  | { kind: 'error'; message: string }
  | { kind: 'show' | 'edit'; slide: number; total: number; name: string; path: string }; // path: just the name until first saved

export type CardMode = 'guidance' | 'verbatim';

export interface SlideCards {
  guidance: {
    headline: string; // 本页核心定调
    flow: string[]; // 逻辑骨架，3 个递进要点
    keyFacts: string[]; // 容易说错的数字和名称
    transition: string; // 引出下一页的过渡语
  };
  verbatim: {
    script: string; // 口语化逐字稿：**重读**，/ 停顿
    forSec?: number; // the slide's time it was written to; absent when the deck had no time plan
    forChars?: number; // the length asked for, from forSec and the speaking rate
  };
}

export interface SlideSource {
  index: number; // 1-based, as PowerPoint numbers slides
  hidden: boolean; // hidden slides are left out of the PDF export
  title: string;
  text: string;
  notes: string;
  light?: boolean; // structural light slide (cover / toc / chapter / closing) that needs less time
  sid?: number; // PowerPoint's own id for the slide, kept through edits and moves; absent in decks read before it was
  media?: string; // fingerprint of the slide's pictures and charts, so a swapped image shows as a change
}

export type SlideStatus = 'pending' | 'generating' | 'done' | 'error';

export type SlidePriority = 'must' | 'normal' | 'optional'; // 必讲 / 常规 / 可略过

// Judged across the whole deck, so it lives apart from the slide's own cards and survives regenerating them.
export interface SlideTrim {
  priority: SlidePriority;
  brief: string; // 一句话带过版，时间紧时只说这一句
  edited?: boolean; // set by hand; generating again leaves it alone
}

export interface DeckSlide extends SlideSource {
  id?: string; // stable slide id carried across deck-sync reorders/edits (key for scriptRevisions)
  status: SlideStatus;
  error?: string;
  cards?: SlideCards;
  edited?: boolean; // the user changed the cards by hand; regenerating would overwrite that
  trim?: SlideTrim;
}

export interface BriefFile {
  name: string;
  sourceId?: string; // Stable across edits, without saving the user's local path.
  chars: number;
  text: string;
}

export interface DeckBrief {
  background: string; // 汇报对象、场景、我方立场与底线（如：面向校方介绍阅读计划，重点说明开放时间和借阅流程）
  notes: string; // 补充背景、核心数据、没放进 PPT 的方案细节
  files: BriefFile[]; // 导入的项目文档提取的文本
}

export interface Deck {
  id: string;
  name: string; // file name as PowerPoint reports it
  sourcePath: string;
  model: string;
  updatedAt: string;
  stateRevision?: number; // monotonically incremented on persisted deck mutations
  pdf?: { fileUri: string; uploadedAt: number; keyFingerprint?: string };
  pdfExportedAt?: number; // bumps whenever slides.pdf is rewritten, so the prep window reloads its previews
  slides: DeckSlide[];
  timing?: DeckTiming; // the time plan, once a length has been set
  brief?: DeckBrief; // background, notes, and attached project documents for Q&A and generation
  wikiId?: string; // linked project knowledge base (LLM Wiki), layered underneath deck-specific brief
  playbookId?: DeckPlaybookId; // optional genre playbook propagated from Studio or set on Deck
  deliveryMode?: DeckDeliveryMode; // optional delivery profile ('live-talk' | 'training' | 'handout')
  renumbered?: Renumbering[]; // each time slides got new numbers, oldest first; records from before are read through them
  // linked HTML Studio project when created in PPT 创作坊; slideIds[i] is the Studio slide behind slides[i]
  studio?: {
    studioId: string;
    htmlPath: string;
    syncedAt: string;
    playbookId?: DeckPlaybookId;
    deliveryMode?: DeckDeliveryMode;
    slideIds?: string[];
    sidecarHash?: string;
    htmlHash?: string;
  };
}

// Slides were added, removed or moved in PowerPoint: where each old number went. A number left out is a slide removed.
export interface Renumbering {
  at: number; // epoch ms; rehearsals started before this used the old numbers
  to: Record<number, number>;
}

// How the saved presentation differs from what the cards were made from. Numbers are the file's, except `removed`.
export interface DeckDrift {
  changed: number[]; // words or notes differ: new cards
  pictures: number[]; // only a picture or chart differs
  added: number[];
  removed: number[]; // as the cards number them
  moved: number; // slides that keep their cards under a new number
  hidden: number[]; // hidden ↔ shown
  byHand: number[]; // changed, but the cards were edited by hand: left as they are
  seams: number[]; // unchanged slides now followed by a different slide; their lead-in may no longer fit
}

// ── Pacing: a set length, split over the slides, and how the talk keeps to it ──

export interface DeckTiming {
  talkSec: number; // the presentation itself
  qaSec: number; // questions afterwards, timed on their own; 0 when not timed
  reserveSec: number; // left out of the split, so a plan kept to the second still ends a little early
  slides: Record<number, SlidePlan>; // by slide index; hidden slides get no time
  // Taken from a rehearsal: the seconds each slide really took. While set, the slides not set by hand share the time
  // in these proportions rather than by how much is on them.
  learned?: { at: number; secs: Record<number, number> };
}

export interface SlidePlan {
  budgetSec: number;
  locked: boolean; // set by hand; splitting the rest again leaves it alone
}

export type PaceLevel = 'ahead' | 'ok' | 'behind' | 'critical';

export type PacePhase = 'off' | 'ready' | 'talk' | 'paused' | 'qa' | 'done';

export interface PaceHint {
  id: number;
  kind: 'pace' | 'overrun' | 'milestone' | 'trim' | 'brief' | 'wrap';
  text: string;
  until: number | null; // epoch ms; null stays until the next phase or a newer hint replaces it
  urgent: boolean; // outranks the coach's "接着讲"
}

export interface PaceSlideRow {
  index: number;
  budgetSec: number;
  spentSec: number;
}

// The whole picture, for the live page in the prep window.
export interface PaceState {
  phase: PacePhase;
  deckName: string | null;
  segment: 'talk' | 'qa';
  talkSec: number;
  qaSec: number;
  talkElapsedSec: number;
  qaElapsedSec: number;
  remainingSec: number; // of the current segment; negative once over
  driftSec: number; // positive: behind the plan
  projectedOverSec: number; // when the talk would end past its length, keeping to the plan from here
  level: PaceLevel;
  slide: number | null;
  slideSpentSec: number;
  slideBudgetSec: number;
  plannedPos: number; // where the plan says the talk should be now, as slides done (2.5 = halfway through P3)
  hint: PaceHint | null;
  rows: PaceSlideRow[];
}

// The slice the floating window needs.
export interface PaceHud {
  phase: PacePhase;
  segment: 'talk' | 'qa';
  remainingSec: number;
  totalSec: number;
  level: PaceLevel;
  plannedPos: number;
  hint: PaceHint | null;
}

export interface PaceSettings {
  autoStart: boolean; // start timing when the slide show starts
  milestones: number[]; // minutes left that get a word, e.g. [5, 2, 1]
  showClock: boolean; // the time left stays on the top line; off: only when it needs attention
  aheadHints: boolean; // also say so when running early
  speechRate: number; // characters a minute, for writing scripts to fit each slide's time
}

export interface Rehearsal {
  startedAt: number;
  deckName: string;
  talkSec: number; // planned
  qaSec: number;
  talkElapsedSec: number;
  qaElapsedSec: number;
  slides: { index: number; plannedSec: number; actualSec: number; visits: number }[];
}

// A saved rehearsal as the prep window lists it; the id is its file name, the start time to the second.
export interface RehearsalRecord extends Rehearsal {
  id: string;
}

// What the home page lists for an earlier deck, without loading all its cards.
export interface DeckSummary {
  id: string;
  name: string;
  sourcePath: string;
  slideCount: number;
  readyCount: number; // slides that have cards
  failedCount: number;
  updatedAt: string;
  pdfExportedAt?: number;
  timing?: { talkSec: number; qaSec: number }; // the length last set, to offer again
  hasBrief?: boolean;
  wikiId?: string;
  studioId?: string; // created or synced from PPT 创作坊
}

export interface PresentationInfo {
  name: string;
  path: string; // POSIX path once saved; just the name for a never-saved deck
  saved: boolean;
  slideCount: number;
}

export type PrepStage = 'reading' | 'exporting' | 'uploading' | 'generating';

export interface PrepProgress {
  scope: 'deck' | 'slide'; // a whole-deck run gets its own page; a single slide regenerates in place
  deckId: string | null; // null only while PowerPoint resolves a presentation without a saved path
  name: string; // display only, different decks can have the same name
  stage: PrepStage;
  done: number; // slides finished, while generating
  total: number;
}

export interface PrepState {
  presentations: PresentationInfo[]; // open in PowerPoint right now
  deck: Deck | null; // the deck the prep window is showing
  drift: DeckDrift | null; // the saved file has moved on from the cards; null when they match or the file can't be read
  running: boolean;
  playbookGenerating?: boolean;
  progress: PrepProgress | null;
  // Outcome of the last action, shown once as a toast. `seq` changes on every new notice.
  notice: { seq: number; kind: 'success' | 'info' | 'warning' | 'error'; text: string } | null;
  settings: SettingsView;
}

export type SpeakingTone = 'demo' | 'natural' | 'executive' | 'keynote' | 'concise';

export type SpeakingTrait =
  | 'anticipate_objections' // 预判听众顾虑，先说怀疑再打消
  | 'edge_case_proof'       // 极端/突发场景补刀（如果/哪怕/甚至）
  | 'human_analogy'         // 用身边角色与日常动词讲技术
  | 'pain_before_solution'  // 先共情旧做法的麻烦，再引出新方案
  | 'flowing_cadence'       // 舒展长短句娓娓道来，不切碎成电报体
  | 'conclusion_first';     // 结论先行、直奔硬数据

export interface SpokenTermAlias {
  /** Original slide/written term, code identifier, or symbol (e.g. "emp_id", "多源目录检索引擎"). */
  term: string;
  /** How the speaker naturally pronounces or frames it aloud (e.g. "emp_id 这类表信息", "目录引擎"). */
  spoken: string;
}

export interface CustomSpeakingStyle {
  id: string;
  name: string;
  description: string;
  instruction: string;
  referenceSample?: string;
  audienceGreeting?: string;
  traits?: SpeakingTrait[];
  bannedWords?: string[];
  spokenAliases?: SpokenTermAlias[];
}

export interface ScriptStyleSettings {
  /** Selected user custom style id; empty/undefined uses built-in `tone`. */
  activeCustomStyleId?: string;
  /** Default audience greeting, e.g. "大家好" / "各位领导" / "各位老师"; empty = default "大家好" + auto-match audience. */
  audienceGreeting?: string;
  /** Composable delivery traits toggled by the user. */
  traits?: SpeakingTrait[];
  /** Words/phrases the model must avoid. */
  bannedWords?: string[];
  /** Custom spoken pronunciations / shorthand aliases for slide terms & code identifiers. */
  spokenAliases?: SpokenTermAlias[];
  /** Reference dialogue/speech excerpt whose tone & cadence should be mimicked (never copied). */
  referenceSample?: string;
  /** User-created reusable speaking style presets. */
  customStyles?: CustomSpeakingStyle[];
}

export type ScriptLayout = 'beats' | 'paragraph';

// Who writes the cards and Q&A answers: Google Gemini, or any OpenAI-compatible /chat/completions service
// (Alibaba Cloud Bailian Qwen, DeepSeek, SiliconFlow, OpenAI, Ollama…).
export type LlmProvider = 'gemini' | 'openai';

export type LlmThinkingEffort = '' | 'low' | 'medium' | 'high';

export type KeySource = 'settings' | 'shared' | 'env' | 'local' | 'none';

export interface LlmSettings {
  provider: LlmProvider;
  baseUrl: string;
  model: string; // card generation model when provider is 'openai'
  assistModel: string; // live Q&A model when provider is 'openai'
  vision: boolean; // send each slide's rendered image; off for text-only models like DeepSeek
  thinkingEffort?: LlmThinkingEffort; // API-level thinking / reasoning effort for built-in agent
}

export interface LlmSettingsView extends LlmSettings {
  keySource: KeySource;
  keyHint: string;
  hasOwnKey: boolean; // true when a dedicated LLM key is saved (rather than reused from transcription or env)
}

export interface LlmProfile {
  id: string;
  name: string;
  provider: LlmProvider;
  baseUrl: string;
  model: string;
  assistModel: string;
  vision: boolean;
  thinkingEffort: LlmThinkingEffort;
}

export interface LlmProfileView extends LlmProfile {
  keySource: KeySource;
  keyHint: string;
  hasOwnKey: boolean;
  isActive: boolean;
}

export interface LlmProfileUpsert {
  id?: string;
  name?: string;
  provider?: LlmProvider;
  baseUrl?: string;
  model?: string;
  assistModel?: string;
  vision?: boolean;
  thinkingEffort?: LlmThinkingEffort;
  apiKey?: string | null;
  activate?: boolean;
}

export interface LlmCheckOptions {
  profileId?: string;
  provider?: LlmProvider;
  baseUrl?: string;
  apiKey?: string;
  model?: string;
}

export interface ModelSettings {
  apiKey: string;
  model: string;
  concurrency: number;
  tone: SpeakingTone;
  speakerNotes: string; // user's speaking habits, catchphrases, or transcribed voice sample
  scriptStyle: ScriptStyleSettings;
}

// The floating window's look: dark glass, light paper, high contrast, or bare text like a caption.
export type HudStyle = 'glass' | 'light' | 'contrast' | 'caption';

// The four spots on a screen: the middle of each edge.
export type HudDock = 'top' | 'bottom' | 'left' | 'right';

// How the floating window looks and where it sits.
export interface HudAppearance {
  style: HudStyle;
  fontSize: number; // px of the card text; the top line stays small
  width: number;
  opacity: number; // of the background, 0.6–1
  dock: HudDock; // which edge of its screen it sits against
  qaDock?: HudDock; // deprecated legacy field; ignored on read and omitted on write
  displayId: number | null; // the screen it was dragged to; null is the laptop's own screen
  scriptLayout: ScriptLayout; // mirrored from prompter.scriptLayout for renderer compatibility
}

// Shared prompter content & auto-show preferences (single source of truth in settings.json).
export interface PrompterSettings {
  autoShowOnPresent: boolean; // automatically show prompter when starting a slideshow (default true)
  mode: CardMode; // shared guidance / verbatim preference across floating HUD and Presenter Console
  scriptLayout: ScriptLayout; // 'beats' = stepped breath lines; 'paragraph' = continuous block
}

export type ConsoleTheme = 'dark' | 'light';

// Dual-screen Presenter Console ("演讲工作台") preferences persisted in settings.json.
export interface ConsoleSettings {
  theme: ConsoleTheme;
  fontSize: number; // px, clamped 16..30
  fillScreen?: boolean; // default true — 0ms borderless fill of speaker display's workArea when presenting
  splitRatio?: number; // default 58, finite integer clamped 34..72 — canvas width percentage
  slideStripOpen?: boolean; // default false — bottom collapsible Slide Strip drawer
}

export type ResolvedConsoleSettings = Required<ConsoleSettings>;

// ── Multi-Display Topology, Decoupled Prompter & Stage Live Pointer ──────────

export type MirrorProbeStatus = 'ok' | 'unknown';

export interface DisplayBoundsRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DisplayTopologyItem {
  id: number;
  label: string;
  bounds: DisplayBoundsRect;
  workArea: DisplayBoundsRect;
  scaleFactor: number;
  internal: boolean;
  primary: boolean;
  isMirrored: boolean;
  mirrorCount: number; // 1 = unmirrored independent screen; >=2 = mirror set
}

export interface DisplayTopologySnapshot {
  probeStatus: MirrorProbeStatus;
  displays: DisplayTopologyItem[];
  mirroredDisplayIds: number[];
  safeDisplayIds: number[];
  fingerprint: string;
}

export type PrompterMode = 'console' | 'hud' | 'none';

export type MirrorProtectionPolicy = 'smart-isolate' | 'strict-all' | 'warn-only';

export interface PresentationDisplayConfig {
  stageDisplayId: number | 'auto';
  prompterMode: PrompterMode;
  prompterDisplayId: number | 'auto';
}

export interface DisplayTopologyProfile extends PresentationDisplayConfig {
  fingerprint: string;
  updatedAt: number;
}

export type PrompterSafetyReason =
  | 'safe'
  | 'partial-mirrored-safe'
  | 'mirrored-display-blocked'
  | 'all-mirrored-blocked'
  | 'strict-policy-blocked'
  | 'probe-unknown-blocked'
  | 'override-active'
  | 'prompter-disabled';

export interface PrompterSafetyState {
  allowed: boolean;
  fused: boolean;
  warnOnly: boolean;
  reason: PrompterSafetyReason;
  targetDisplayId: number | null;
  suggestedSafeDisplayId: number | null;
  overrideActive: boolean;
}

export type StagePointerMode = 'hover' | 'press' | 'off';

export type StagePointerStyle = 'laser' | 'cursor';

export interface StagePointerPrefs {
  mode: StagePointerMode;
  style: StagePointerStyle;
}

export interface StagePointerPayload {
  visible: boolean;
  nx: number;
  ny: number;
  pressed: boolean;
  style: StagePointerStyle;
}

export interface DisplayTopologyInfo {
  topology: DisplayTopologySnapshot;
  config: PresentationDisplayConfig;
  resolvedStageDisplayId: number | null;
  resolvedPrompterDisplayId: number | null;
  effectivePrompterMode: PrompterMode;
  prompterSafety: PrompterSafetyState;
  pointer: StagePointerPrefs;
  policy: MirrorProtectionPolicy;
  pointerSyncEligible?: boolean;
  displayTopology?: LiveState['displayTopology'];
  statusCode?: LiveState['statusCode'];
  mirrorOverrideDisplayId?: number | null;
  autoExtendOnFullMirror?: boolean;
  tempUnmirrorActive?: boolean;
  canAutoExtendMirror?: boolean;
}

// Narrow whitelisted patch accepted by `presenter:update-prefs`.
export interface PresenterPrefsPatch {
  console?: Partial<ConsoleSettings>;
  prompter?: {
    scriptLayout?: ScriptLayout;
  };
  pointer?: Partial<StagePointerPrefs>;
}

// What the renderer may see of the settings: never the key itself.
export interface SettingsView {
  uiLanguage?: import('./i18n').LanguagePreference;
  defaultTranscriptionLanguage?: 'en' | 'zh';
  model: string;
  concurrency: number;
  tone: SpeakingTone;
  speakerNotes: string;
  scriptStyle: ScriptStyleSettings;
  apiKeySource: KeySource; // whether the active LLM provider is ready to run
  apiKeyHint: string; // last 4 characters of the active provider's key
  geminiKeySource: 'settings' | 'env' | 'none';
  geminiKeyHint: string;
  llm: LlmSettingsView;
  llmProfiles?: LlmProfileView[];
  activeLlmProfileId?: string;
  imageGen: ImageGenSettingsView;
  studioAgent?: StudioAgentSettingsView;
  wikiCompilerModel?: WikiCompilerModelSelection | null;
  prompter: PrompterSettings;
  console: ResolvedConsoleSettings;
  hasStoredConsolePrefs: boolean;
  hud: HudAppearance;
  displayPolicy?: MirrorProtectionPolicy;
  autoExtendOnFullMirror?: boolean;
  displayProfiles?: Record<string, DisplayTopologyProfile>;
  pointer?: StagePointerPrefs;
  coach: CoachSettingsView;
  tts?: TtsSettingsView;
  pace: PaceSettings;
  shortcuts: ShortcutBindings;
  shortcutStatus: ShortcutStatusMap;
  assetAutoTag?: boolean;
  extractPlaybookWithTemplate?: boolean;
  keychainEncrypted?: boolean;
  hasSessionOnlyKeys?: boolean;
}

export interface SettingsPatch {
  uiLanguage?: import('./i18n').LanguagePreference;
  apiKey?: string | null; // null clears the saved Gemini key (falls back to the environment variable)
  model?: string;
  concurrency?: number;
  tone?: SpeakingTone;
  speakerNotes?: string;
  scriptStyle?: Partial<ScriptStyleSettings>;
  llm?: Partial<LlmSettings> & { apiKey?: string | null };
  activeLlmProfileId?: string;
  upsertLlmProfile?: LlmProfileUpsert;
  deleteLlmProfileId?: string;
  imageGen?: Partial<ImageGenSettings> & { apiKey?: string | null };
  studioAgent?: Partial<StudioAgentSettings>;
  wikiCompilerModel?: WikiCompilerModelSelection | null;
  prompter?: Partial<PrompterSettings>;
  console?: Partial<ConsoleSettings>;
  hud?: Partial<HudAppearance>;
  displayPolicy?: MirrorProtectionPolicy;
  autoExtendOnFullMirror?: boolean;
  displayProfiles?: Record<string, DisplayTopologyProfile>;
  pointer?: Partial<StagePointerPrefs>;
  pace?: Partial<PaceSettings>;
  coach?: Partial<CoachSettings> & { openaiApiKey?: string | null; qwenApiKey?: string | null };
  tts?: Partial<TtsSettings> & { apiKey?: string | null };
  shortcuts?: ShortcutPatch;
  assetAutoTag?: boolean;
  extractPlaybookWithTemplate?: boolean;
}

export interface ModelOption {
  id: string;
  displayName: string;
  description: string;
  /** Supported thinking / reasoning effort levels reported by live CLI/ACP (empty array = model does not expose manual effort). */
  efforts?: string[];
  /** Default effort level reported by live CLI/ACP, if known. */
  defaultEffort?: string;
}

// What the prep window and mini controller need from the live PowerPoint poller and the HUDs.
export interface LiveState {
  ppt: PptState;
  mode: CardMode;
  mini?: boolean; // true while the mini control window is shown
  stageActive?: boolean; // true while the built-in fullscreen StagePlayer is active
  stageBlackout?: boolean; // true while StagePlayer blackout veil is active
  presenterAvailable?: boolean; // true when dual extended displays support Presenter Console
  presenterOpen?: boolean; // true while the dual-screen Presenter Console is active
  prompterActive?: boolean; // true when either floating HUD or Presenter Console is actively shown
  activePrompterSurface?: 'none' | 'console' | 'hud';
  sessionDualSurface?: 'console' | 'hud' | null;
  displayTopology?: 'single' | 'dual-extended' | 'multi-extended' | 'partial-mirrored' | 'mirrored' | 'probing';
  statusCode?: 'mirror-fused' | 'mirror-override' | 'no-stealth' | 'console-live' | 'hud-live' | 'partial-mirrored-safe' | 'ready';
  topology?: DisplayTopologySnapshot;
  displayConfig?: PresentationDisplayConfig;
  resolvedStageDisplayId?: number | null;
  resolvedPrompterDisplayId?: number | null;
  effectivePrompterMode?: PrompterMode;
  prompterSafety?: PrompterSafetyState;
  pointer?: StagePointerPrefs;
  pointerSyncEligible?: boolean;
  autoExtendOnFullMirror?: boolean;
  tempUnmirrorActive?: boolean;
  canAutoExtendMirror?: boolean;
  miniTheme?: 'dark' | 'light';
  hudClickThrough?: boolean;
  hasStoredConsolePrefs?: boolean;
  hud: {
    stealth: boolean;
    hidden: boolean; // !prompterActive (userHidden || mirrorFused || probing)
    userHidden: boolean; // scoped prompter toggle (idleHudOpen when idle, sessionPrompterVisible when presenting)
    recording?: boolean; // true while MeetingService is actively recording
    mirrorFused: boolean;
    screen: HudScreen;
  };
}

// A speech clip from the listener window: 16-bit mono PCM.
export interface AudioClip {
  pcm: ArrayBuffer;
  sampleRate: number;
  startedAt: number;
  endedAt: number; // when the pause detector cut the clip
  spokeUntil?: number; // when the voice actually stopped, a pause earlier than endedAt
  channel?: 'mic' | 'remote'; // 'mic' = speaker's microphone, 'remote' = system audio (online meeting participants)
}

// Which screen the floating window is on. Anywhere but the laptop's own screen, the audience may see it.
export interface HudScreen {
  internal: boolean;
  name: string;
}

export interface HudStatus {
  stealth: boolean;
  screen: HudScreen;
  dragTarget: string | null; // while this window is dragged: where it will land when released
  clickThrough: boolean;
  mirrorFused: boolean;
  appearance: HudAppearance;
  prompter?: PrompterSettings;
  ppt: PptState;
  mode: CardMode;
  following: boolean; // the microphone is on for the script highlight
  deckName: string | null;
  playbookId?: DeckPlaybookId;
  deliveryMode?: DeckDeliveryMode;
  slide: DeckSlide | null; // the current slide's cards, when the running deck has been prepared
  pace: PaceHud | null; // null when the deck has no time plan
  paceSettings: PaceSettings;
  shortcuts: ShortcutBindings;
}

// ── Live coach: listen to the speaker, transcribe, and prompt ──────────────────

// Who turns speech into text: Gemini (the same key as the cards), Qwen3-ASR on Alibaba Cloud Bailian (百炼),
// or any OpenAI-compatible /audio/transcriptions endpoint (OpenAI, Groq, SiliconFlow, a local whisper server…).
export type TranscribeProvider = 'gemini' | 'qwen' | 'openai';

export interface CoachSettings {
  provider: TranscribeProvider;
  geminiModel: string; // transcription model when the provider is Gemini
  openaiBaseUrl: string; // e.g. https://api.openai.com/v1
  openaiModel: string; // e.g. gpt-4o-mini-transcribe, whisper-large-v3-turbo, FunAudioLLM/SenseVoiceSmall
  qwenBaseUrl: string; // Bailian's OpenAI-compatible base: Beijing, Singapore, or a workspace domain
  qwenModel: string; // e.g. qwen3-asr-flash
  language: string; // 'zh', 'en', … or 'auto'
  hotwords: string; // names and terms the recogniser should expect, one per line or comma-separated
  assistModel: string; // legacy persisted field kept for settings.json backward compatibility
  deviceId: string; // microphone for meeting recording & script follow; '' is the system default
  stallSeconds: number; // legacy persisted field
  showTranscript: boolean; // legacy persisted field
  followScript: boolean; // during the talk, the script's breath lines follow the speaker's voice
  meetingDefaultMode?: 'online' | 'offline'; // default mode when starting a meeting recording from mini/shortcut
  persona: 'calm' | 'text'; // legacy persisted field
  personaName: string; // legacy persisted field
}

export interface CoachSettingsView extends CoachSettings {
  openaiKeySet: boolean;
  openaiKeyHint: string;
  openaiKeySource: KeySource;
  openaiHasOwnKey: boolean;
  qwenKeySet: boolean;
  qwenKeyHint: string;
  qwenKeySource: KeySource;
  qwenHasOwnKey: boolean;
}

// ── Text-to-Speech (TTS) script rehearsal preview ──────────────────────────────

export type TtsProvider = 'gemini' | 'qwen' | 'openai' | 'system';

export interface TtsSettings {
  provider: TtsProvider;
  geminiModel: string;
  geminiVoice: string;
  qwenBaseUrl: string;
  qwenModel: string;
  qwenVoice: string;
  openaiBaseUrl: string;
  openaiModel: string;
  openaiVoice: string;
  systemVoice: string;
  speed: number;
}

export interface TtsSettingsView extends TtsSettings {
  keySource: KeySource;
  keyHint: string;
  hasOwnKey: boolean;
}

export interface TtsVoiceOption {
  id: string;
  label: string;
  hint: string;
}

export interface TtsSynthesizeRequest {
  text: string;
  voice?: string;
  provider?: TtsProvider;
  model?: string;
  baseUrl?: string;
  apiKey?: string;
}

export interface TtsSynthesizeResult {
  audioDataUrl: string;
  mimeType: string;
  provider: TtsProvider;
  voice: string;
  cached: boolean;
  cleanedText: string;
}

export interface TtsTestResult {
  ok: boolean;
  detail: string;
  audioDataUrl?: string;
}

// ── Data & Storage Management (Settings) ──────────────────────────────────────

export type StorageCleanupCategory =
  | 'ttsCache'
  | 'appCache'
  | 'rehearsals'
  | 'meetingAudio'
  | 'meetings'
  | 'decks'
  | 'studio'
  | 'wikis'
  | 'customStyles'
  | 'assetLibrary';

export interface StorageCategoryStat {
  id: StorageCleanupCategory;
  group: 'cache' | 'data';
  label: string;
  description: string;
  bytes: number;
  itemCount: number;
  itemUnit: string;
  usesTrash: boolean;
  blockedReason?: string;
}

export interface StorageOverview {
  dataDir: string;
  totalBytes: number;
  cacheBytes: number;
  dataBytes: number;
  categories: StorageCategoryStat[];
  scannedAt: number;
}

export interface StorageCleanupResult {
  category: StorageCleanupCategory | 'allCaches';
  freedBytes: number;
  removedCount: number;
  detail: string;
  overview: StorageOverview;
}

// One streamed request to the model. If firstMs is nearly the whole request, streaming the answer gains nothing.
export interface GenerationStats {
  firstMs: number | null; // from sending to the first words of the answer
  promptTokens: number | null;
  cachedInputTokens?: number | null;
  thoughtTokens: number | null; // above zero: the model is still thinking before it answers
  outputTokens: number | null;
  thinking: string; // the setting the model accepted
}

// Built-in fullscreen stage player for PDF presentations and Studio HTML decks.
export interface StageState {
  deckId?: string;
  studioId?: string;
  kind?: 'pdf' | 'html';
  htmlUrl?: string;
  name: string;
  sourcePath: string;
  slide: number;
  total: number;
  pdfVersion: number;
  hiddenSlides?: number[];
  blackout?: boolean;
}

// Per-slide summary for the Dual-Screen Presenter Console proportional timeline.
export interface PresenterSlideSummary {
  index: number; // 1-based slide number
  title: string;
  budgetSec: number; // 0 when the deck has no timing plan
  spentSec: number;
  priority?: SlidePriority;
}

export interface PresenterRecordingState {
  active: boolean;
  startedAt: number | null;
  elapsedSec: number;
  mode: 'online' | 'offline';
  busy?: boolean;
}

// Full snapshot pushed to the Dual-Screen Presenter Console window.
export interface PresenterState {
  active: boolean;
  stage: StageState | null;
  blackout: boolean;
  swapped: boolean;
  stealth: boolean;
  mirrorFused: boolean;
  windowFilled?: boolean;
  recording?: PresenterRecordingState;
  appearance: HudAppearance;
  prompter?: PrompterSettings;
  console?: ResolvedConsoleSettings;
  hasStoredConsolePrefs?: boolean;
  mode: CardMode;
  deckName: string | null;
  playbookId?: DeckPlaybookId;
  deliveryMode?: DeckDeliveryMode;
  slide: DeckSlide | null;
  nextSlideIndex: number | null;
  nextSlideTitle: string | null;
  nextSlideBudgetSec: number;
  slides: PresenterSlideSummary[];
  pace: PaceState | null;
  paceSettings: PaceSettings;
  shortcuts: ShortcutBindings;
  topology?: DisplayTopologySnapshot;
  displayConfig?: PresentationDisplayConfig;
  resolvedStageDisplayId?: number | null;
  resolvedPrompterDisplayId?: number | null;
  effectivePrompterMode?: PrompterMode;
  prompterSafety?: PrompterSafetyState;
  pointer?: StagePointerPrefs;
  pointerSyncEligible?: boolean;
  displayTopology?: LiveState['displayTopology'];
  statusCode?: LiveState['statusCode'];
  autoExtendOnFullMirror?: boolean;
  tempUnmirrorActive?: boolean;
  canAutoExtendMirror?: boolean;
}

// ── PPT 创作坊 (HTML Deck Studio: /solution-ppt methodology × Claude Design canvas) ──

export type BuiltinPptStyleId =
  | 'cobalt-white'
  | 'obsidian-editorial'
  | 'teal-paper'
  | 'ink-grid'
  | 'violet-pioneer'
  | 'vitality-green'
  | 'soft-glow-editorial'
  | 'cobalt-risograph';
export type PptStyleId = BuiltinPptStyleId | (string & {});

export type StudioProjectKind = 'deck' | 'template';

export type ImageGenProvider = 'codex' | 'gemini' | 'openai' | 'off';

export interface ImageGenSettings {
  provider: ImageGenProvider;
  codexBin: string; // '' uses auto-detected codex in PATH or /opt/homebrew/bin/codex
  geminiModel: string; // e.g. gemini-2.5-flash-image
  openaiBaseUrl: string; // e.g. https://api.openai.com/v1 or https://dashscope.aliyuncs.com/compatible-mode/v1
  openaiModel: string; // e.g. gpt-image-1 or wanx2.1-t2i-turbo
}

export interface ImageGenSettingsView extends ImageGenSettings {
  codexDetected: boolean;
  codexPath: string;
  keySource: KeySource;
  keyHint: string;
  hasOwnKey: boolean;
}

export interface LayoutMeta {
  id: string;
  name: string;
  usage: string;
  capacity: string;
  images: string;
  hasImageSlot: boolean;
  hasUserImageSlot: boolean;
}

export interface StyleCatalog {
  id: PptStyleId;
  name: string;
  vibe: string;
  suitableFor: string;
  accentColor: string;
  pageBg: string;
  palette?: string[];
  dnaSummary?: string;
  previewUrl: string;
  coverUrl?: string;
  layoutsUrl?: string;
  layouts: LayoutMeta[];
  source: 'builtin' | 'custom';
  createdAt?: string;
  updatedAt?: string;
  sourceProjectId?: string;
  sampleTextTokens?: string[];
  keepTextTokens?: string[];
  defaultPlaybookId?: DeckPlaybookId;
}

export interface StyleDetail extends StyleCatalog {
  styleMd: string;
  /** Bundled translation, so an open template can switch without a second IPC request. */
  styleMdEn?: string;
  layoutsMd: string;
  shellHtml?: string;
}

export type StyleImportConflictStrategy = 'ask' | 'copy' | 'overwrite';

export type StyleImportResult =
  | { status: 'imported'; catalog: StyleCatalog }
  | {
      status: 'conflict';
      filePath: string;
      existingStyleId: PptStyleId;
      existingName: string;
      incomingName: string;
      layoutCount: number;
    };

export interface StyleExportResult {
  filePath: string;
  styleId: PptStyleId;
  name: string;
}

export interface StudioDesignSourcePageSummary {
  page: number;
  title: string;
  snippet: string;
  notesSnippet?: string;
}

export interface StudioDesignSource {
  id: string;
  kind: 'pdf' | 'html' | 'pptx';
  name: string;
  relPath: string; // relative inside studio project dir, e.g. design-sources/src-1.pdf
  pageCount: number;
  isClaudeDesign?: boolean;
  extractedAssets?: string[]; // relative inside deck/, e.g. assets/src-bg.jpg
  importWarnings?: string[]; // non-fatal warnings emitted during source ingestion (e.g. broad-dir asset guard)
  pagesSummary?: StudioDesignSourcePageSummary[];
  createdAt: string;
}

export interface StudioTemplateDraft {
  styleId?: string;
  name: string;
  vibe: string;
  suitableFor: string;
  accentColor: string;
  pageBg: string;
  palette: string[];
  /** Optional CSS `:root` theme token overrides (e.g. `--accent`, `--bg`, `--surface`, `--font-heading`, `--radius-card`). */
  themeOverrides?: Record<string, string>;
  dnaSummary: string;
  styleMd: string;
  shellHtml: string;
  sampleTextTokens: string[];
  keepTextTokens: string[];
  /** Optional companion DeckPlaybook ID extracted/paired with this custom template. */
  defaultPlaybookId?: DeckPlaybookId;
  /** True when user opted in to extract narrative playbook alongside visual template. */
  extractPlaybookRequested?: boolean;
  publishedAt?: string;
  publishedVersion?: number;
  dirtySincePublish?: boolean;
}

export interface TemplateSlideLayoutMeta {
  id: string;
  name: string;
  usage: string;
  capacity: string;
  images: string;
}

export const BUILTIN_PLAYBOOK_IDS = [
  'solution-pitch',
  'product-showcase',
  'user-manual',
  'business-plan',
  'work-review',
  'industry-research',
  'keynote-speech',
  'tech-review',
] as const;
export type BuiltinPlaybookId = (typeof BUILTIN_PLAYBOOK_IDS)[number];
export type DeckPlaybookId = BuiltinPlaybookId | (string & {});

export type DeckDeliveryMode =
  | 'live-talk' // 现场主讲（汇报答辩 / 发布会演说）
  | 'training' // 实操带教（边演示边等听众跟做）
  | 'handout'; // 静态外发传阅（高自解释度，重演讲者备注）

export type SlideArchetype =
  | 'auto'
  | 'argument'
  | 'architecture'
  | 'comparison'
  | 'data-chart'
  | 'hero-feature'
  | 'bento-grid'
  | 'scenario-flow'
  | 'ui-walkthrough'
  | 'prereq-checklist'
  | 'troubleshoot-faq';

export type SlideChromeMode =
  | 'standard' // 标准页眉 + 正文 + 底部结论条 + 页脚
  | 'no-conclusion' // 标准页眉 + 全高正文 + 页脚（省去底部结论条）
  | 'compact'; // 紧凑页眉 + 最大化正文画布 + 页脚（重截图/大图页适用）

export interface DeckPlaybookCatalogItem {
  id: DeckPlaybookId;
  version: number;
  name: string;
  summary: string;
  source: 'builtin' | 'custom';
  defaultDeliveryMode: DeckDeliveryMode;
  defaultChromeMode: SlideChromeMode;
  defaultProjectTitleFallback: string;
  defaultChapterFallback: string;
  recommendedArchetypes: SlideArchetype[];
  triggerKeywords?: string[];
  pairedStyleId?: PptStyleId;
  titleMaxChars: number;
  requireConclusion: boolean;
  allowActionStepList: boolean;
  allowBreadcrumbArrows: boolean;
  playbookMd: string;
  createdAt?: string;
  updatedAt?: string;
}

export type PlaybookImportResult =
  | { status: 'imported'; playbook: DeckPlaybookCatalogItem }
  | {
      status: 'conflict';
      filePath: string;
      existingPlaybookId: DeckPlaybookId;
      existingName: string;
      incomingName: string;
    };

export interface PlaybookExportResult {
  filePath: string;
  playbookId: DeckPlaybookId;
  name: string;
}

export type StudioOutlineAssetRole =
  | 'hero'
  | 'screenshot'
  | 'logo'
  | 'icon'
  | 'diagram'
  | 'background';

export interface StudioOutlineSlideAssetRef {
  assetId: string;
  role: StudioOutlineAssetRole;
  required?: boolean;
  note?: string;
}

export interface StudioOutlineSlide {
  id: string;
  chapter: string; // 所属章节名（kicker）
  title: string; // 页标题
  layoutId: string; // @layout id
  conclusion: string; // ≤40 字核心结论（无结论页可为空字符串）
  pointsMarkdown: string; // 版式就绪的结构化要点或表格
  visualBrief: string; // 建议图示或生图提示
  /** Controls observed directly in an uploaded screenshot during manual outline planning. */
  screenshot?: { asset: string; regions: StudioMediaCandidateRegion[] };
  /** Explicit Asset Library references assigned to this slide during Stage 1 outline planning. */
  assetRefs?: StudioOutlineSlideAssetRef[];
  speakerIntent: string; // 台面放不下、转入台下口播稿的补充论据与数字口径
  budgetSec: number; // 预计讲演秒数
  archetype?: SlideArchetype; // 单页叙事与版面原型（允许同套文稿跨体裁混排）
  chromeMode?: SlideChromeMode; // 单页页框留白模式
  skip?: boolean;
}

export interface StudioOutline {
  projectName: string;
  playbookId?: DeckPlaybookId; // 文稿体裁技能包 ID（缺省回退 solution-pitch）
  playbookPinned?: boolean; // 聊天中手动指定，自动路由和工具调用不得替换
  deliveryMode?: DeckDeliveryMode; // 交付与讲演形态
  audience: string;
  positioning: string;
  coreBase: string; // 贯穿全篇的核心技术底座或方法论（非方案类可为空字符串）
  boundaries: string[]; // 安全/责任边界声明（非方案类可为空数组）
  styleId: PptStyleId;
  /** Optional per-project CSS `:root` theme token overrides (e.g. `--accent`, `--bg`, `--surface`, `--ink`). */
  themeOverrides?: Record<string, string>;
  brandName: string;
  logoAsset?: string; // relative path inside deck/assets/
  logoAssetDark?: string; // relative path inside deck/assets/ for dark-background slides
  talkSec: number;
  qaSec: number;
  slides: StudioOutlineSlide[];
}

export interface StudioPointBoxMetrics {
  x: number;
  y: number;
  width: number;
  height: number;
  parentWidth: number;
  parentHeight: number;
  display?: string;
  gridColumns?: string;
  fontSize?: number;
  color?: string;
  backgroundColor?: string;
}

export interface StudioChartRef {
  blockId: string;
  partId?: string;
  compositionRevision: number;
  compositionKey: string;
}

export interface StudioRefTarget extends Partial<StudioChartRef> {
  slideIndex: number; // 0-based
  slideId: string;
  label: string; // e.g. "P04 · 模块小标题 · 数据孤岛"
  snippet: string;
  /** Optional rich DOM metadata captured from canvas selection so Agent can pinpoint exact HTML nodes. */
  slotId?: string;
  assetId?: string;
  iconId?: string;
  tagName?: string;
  domPath?: string;
  elementPath?: number[];
  inlineStyle?: string;
  outerHtmlSnippet?: string;
  boxMetrics?: StudioPointBoxMetrics;
}

export interface StudioReplaceSlideIconTarget {
  elementPath?: number[] | string;
  iconId?: string;
  assetId?: string;
}

export type StudioAgentEngine = 'builtin' | 'claude-cli' | 'codex-cli' | 'antigravity-cli';

export type AgyEffortLevel = '' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export type CodexEffortLevel = '' | 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';

export interface StudioFavoriteModels {
  gemini?: string[];
  openai?: string[];
  /** Per-API-profile starred model IDs (isolated by profile.id so different gateways don't cross-contaminate). */
  profiles?: Record<string, string[]>;
  codex?: string[];
  claude?: string[];
  antigravity?: string[];
}

export type StudioScriptModelSelection = WikiChatModelSelection;

export interface StudioAgentSettings {
  engine: StudioAgentEngine;
  cliBin: string;
  codexModel?: string;
  codexEffort?: CodexEffortLevel;
  claudeBin?: string;
  claudeModel?: string;
  agyBin?: string;
  agyModel?: string;
  agyEffort?: AgyEffortLevel;
  favoriteModels?: StudioFavoriteModels;
  /** Independent model selection for the 'script' channel (null/undefined follows the PPT deck model). */
  scriptModel?: StudioScriptModelSelection | null;
}

export interface StudioAgentSettingsView extends StudioAgentSettings {
  claudeDetected: boolean;
  claudePath: string;
  codexDetected: boolean;
  codexPath: string;
  agyDetected: boolean;
  agyPath: string;
}

export interface StudioTokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedInputTokens?: number;
  cacheCreationTokens?: number;
}

export type StudioRunStatus = 'running' | 'done' | 'stopped' | 'error';

export interface StudioAgentTodo {
  id?: string;
  content: string;
  status: 'pending' | 'in_progress' | 'completed' | 'skipped';
  startedAt?: number;
  finishedAt?: number;
  startRound?: number;
  endRound?: number;
}

export type StudioAgentStep =
  | {
      id: string;
      kind: 'thinking';
      text: string;
      done?: boolean;
      startedAt?: number;
      finishedAt?: number;
      round?: number;
      todoIndex?: number;
    }
  | {
      id: string;
      kind: 'text';
      text: string;
      startedAt?: number;
      finishedAt?: number;
      round?: number;
      todoIndex?: number;
    }
  | {
      id: string;
      kind: 'tool';
      toolName: string;
      title: string;
      status: 'running' | 'done' | 'error';
      detail?: string;
      slideIndex?: number; // 0-based slide index for quick jump
      diff?: { before: string; after: string };
      items?: string[];
      startedAt?: number;
      finishedAt?: number;
      round?: number;
      todoIndex?: number;
      progressDone?: number;
      progressTotal?: number;
      completedSlides?: Array<{ slideIndex: number; label: string; durationMs?: number }>;
      activeSlides?: Array<{ slideIndex: number; label: string; startedAt?: number }>;
      upcomingSlides?: Array<{ slideIndex: number; label: string }>;
    }
  | {
      id: string;
      kind: 'ask';
      question: string;
      options: string[];
      detail?: string;
      answered?: string;
      skipped?: boolean;
      startedAt?: number;
      finishedAt?: number;
      round?: number;
      todoIndex?: number;
    }
  | {
      id: string;
      kind: 'interjection';
      text: string;
      refTarget?: StudioRefTarget;
      status: 'queued' | 'delivered';
      createdAt: number;
      deliveredAt?: number;
      round?: number;
      todoIndex?: number;
    };

export interface StudioMessageAttachment {
  id: string;
  kind: 'doc' | 'image' | 'video';
  name: string;
  sizeBytes?: number;
  assetRelPath?: string;
  assetId?: string;
  assetKind?: AssetKind;
  assetScope?: AssetScope;
}

export type StudioEditScope = 'active-slide' | 'all-slides';

export interface StudioMessageDelivery {
  /** Whether this deck-ready turn built the whole deck or incrementally added/updated slides. */
  scope: 'full' | 'incremental';
  /** Stable slide IDs newly generated/updated in this turn (survives drag-reorder). */
  slideIds?: string[];
  /** 1-based slide numbers newly generated/updated in this turn (sorted, deduplicated; legacy fallback). */
  slideNumbers?: number[];
  /** Total slide count right after this turn finished. */
  totalSlides?: number;
}

export interface StudioChatMessage {
  id: string;
  role: 'user' | 'assistant';
  createdAt: string;
  text: string;
  refTarget?: StudioRefTarget;
  attachments?: StudioMessageAttachment[];
  kind?: 'chat' | 'outline-ready' | 'deck-ready' | 'slide-updated' | 'error';
  delivery?: StudioMessageDelivery;
  trigger?: 'chat' | 'generate-deck' | 'system';
  engine?: StudioAgentEngine;
  steps?: StudioAgentStep[];
  todos?: StudioAgentTodo[];
  streaming?: boolean;
  startedAt?: number;
  finishedAt?: number;
  runStatus?: StudioRunStatus;
  errorText?: string;
  usage?: StudioTokenUsage;
}

export type StudioActiveStep = 'outline' | 'slides' | 'script';

export type StudioChatChannel = 'deck' | 'script';

export interface StudioInterjectParams {
  text: string;
  refTarget?: StudioRefTarget;
  activeSlideIndex?: number;
  preferredStyleId?: PptStyleId;
  editScope?: StudioEditScope;
  activeStep?: StudioActiveStep;
  channel?: StudioChatChannel;
}

export interface StudioAnswerAskPayload {
  messageId: string;
  stepId: string;
  answer: string;
  skipped?: boolean;
}

export interface StudioSendChatParams {
  prompt: string;
  /** Omit to inherit the current selection. null explicitly restores automatic routing. */
  playbookId?: DeckPlaybookId | null;
  /** Required for canvas point edits, including retries after a project switch. */
  expectedProjectId?: string;
  refTarget?: StudioRefTarget;
  attachments?: StudioHubAttachment[];
  messageAttachments?: StudioMessageAttachment[];
  activeSlideIndex?: number;
  preferredStyleId?: PptStyleId;
  editScope?: StudioEditScope;
  activeStep?: StudioActiveStep;
  channel?: StudioChatChannel;
  truncateFromMessageId?: string;
  answerAsk?: StudioAnswerAskPayload;
  /** Opt-in native web search for CLI engines and supported API providers (strictly read-only host isolation preserved). */
  webSearch?: boolean;
  /** Explicit Asset Library references attached via `@` mention or picker for Copy-on-Use materialization. */
  assetRefs?: StudioAssetRef[];
  /** When true, inject project/global brand default light/dark logos if not yet set. */
  useBrandDefaults?: boolean;
}

export interface StudioAgentTurnPayload {
  studioId: string;
  message: StudioChatMessage | null;
  channel?: StudioChatChannel;
}

export interface StudioFocusSlidePayload {
  studioId: string;
  slideIndex: number;
}

export type SlideRevisionSource = 'manual' | 'ai' | 'agent' | 'restore';

export interface SlideRevision {
  composition?: StudioComposition;
  showcase?: import('./studio-showcase/types').StudioShowcaseComposition;
  chartMeta?: Pick<StudioSlide, 'title' | 'conclusion' | 'chapter' | 'budgetSec' | 'skip' | 'cardsStale' | 'cardsHtmlHash' | 'outlineSpecHash'>;
  revId: string;
  createdAt: string;
  reason: string;
  source?: SlideRevisionSource;
  summary?: string;
  layoutId: string;
  sectionHtml: string;
  cards?: SlideCards;
  slotSidecar?: Record<string, unknown | null>;
}

export type SlideScriptRevisionSource = SlideRevisionSource;

export interface SlideScriptRevision {
  revId: string;
  createdAt: string;
  reason: string;
  source?: SlideScriptRevisionSource;
  cards: SlideCards;
  cardsEdited?: boolean;
}

export interface SlideScriptRevisionMeta {
  revId: string;
  createdAt: string;
  reason: string;
  source?: SlideScriptRevisionSource;
  scriptPreview: string;
  scriptChars: number; // Weighted length used for pacing
  scriptTextChars?: number; // Display count when the script contains Han text
  headline?: string;
}

export interface DeckCheckIssue {
  slide: number; // 1-based visible slide number, or 0 for deck-wide
  label: string;
  why: string;
  text: string;
}

export interface DeckCheckReport {
  checkedAt: string;
  total: number;
  ok: boolean;
  problems: DeckCheckIssue[];
  residue: DeckCheckIssue[];
  warnings: DeckCheckIssue[];
}

export interface StudioSlotVideoOptions {
  autoplay?: boolean;
  loop?: boolean;
  muted?: boolean;
  fit?: 'contain' | 'cover';
}

export interface StudioSlotSummary {
  slotId: string;
  slideIndex: number; // 0-based
  slideLabel: string;
  placeholder: string;
  prompt: string;
  src: string;
  userSource: boolean;
  media?: 'image' | 'video';
  poster?: string;
  autoplay?: boolean;
  loop?: boolean;
  muted?: boolean;
  fit?: 'contain' | 'cover';
  durationSec?: number;
  width?: number;
  height?: number;
}

export type StudioScriptRewriteAction =
  | 'align'
  | 'shorten'
  | 'expand'
  | 'punchy'
  | 'transition'
  | 'custom';

export interface StudioGenerateScriptsOptions {
  /** 'missing': only slides without script or marked stale; 'all': whole deck (default 'all') */
  mode?: 'missing' | 'all';
  /** Keep hand-edited slides untouched and use them as neighbor anchors (default true) */
  preserveEdited?: boolean;
  /** Optional target talk duration in seconds to rebalance before generating */
  talkSec?: number;
  /** Optional specific 1-based slide numbers to generate/regenerate */
  slideNumbers?: number[];
  /** Optional user direction for tone/focus */
  customInstruction?: string;
  /** Optional whole-deck narrative arc carried from a prior continuation batch */
  narrativeArc?: string;
  /** Optional per-call time budget in ms (stops cleanly between windows so MCP never times out) */
  batchBudgetMs?: number;
}

export interface StudioGenerateScriptsResult {
  generated: number;
  skippedEdited: number;
  narrativeArc?: string;
  /** 1-based slide numbers written during this call */
  completedSlideNumbers?: number[];
  /** 1-based slide numbers still pending when stopped early by batchBudgetMs */
  remainingSlideNumbers?: number[];
  /** True when stopped early by batchBudgetMs with remaining slides to continue */
  partial?: boolean;
}

export interface StudioComposition {
  spec: import('./studio-charts/model').ChartSpec;
  rendererVersion: string;
  revision: number;
  themeKey: string;
  bodyKey: string;
  blockKeys: Record<string, string>;
  specKey: string;
}

export interface StudioSlide {
  composition?: StudioComposition;
  showcase?: import('./studio-showcase/types').StudioShowcaseComposition;
  id: string;
  layoutId: string;
  chapter: string;
  title: string;
  conclusion: string;
  skip?: boolean;
  status: SlideStatus;
  error?: string;
  sectionHtml: string;
  cards?: SlideCards;
  cardsHtmlHash?: string; // plain-text hash of sectionHtml when cards were last aligned/saved
  cardsEdited?: boolean; // hand-edited in Studio or written back from Prep
  cardsStale?: boolean; // true when slide text changed after cards were aligned
  outlineSpecHash?: string; // hash of outline styleId + slide spec when this slide was generated
  budgetSec: number;
  templateMeta?: TemplateSlideLayoutMeta; // metadata when project.kind === 'template'
}

export interface StudioMediaCandidateRegion {
  /** Exact visible UI control or focal area name (e.g. "右上角设置按钮", "API Key 输入框") */
  label: string;
  /** Normalized bounding box [x, y, width, height] in [0, 1] relative to the uncropped frame */
  box: [number, number, number, number];
}

export interface StudioMediaVisionSummary {
  contentHash: string;
  analyzedAt: string;
  width?: number;
  height?: number;
  screenTitle: string;
  visibleControls: string[];
  suggestedStepHint: string;
  candidateRegions?: StudioMediaCandidateRegion[];
  frameCount?: number;
}

export interface StudioUploadedImage {
  id: string;
  name: string;
  assetRelPath: string; // e.g. "assets/user-17316...-arch.png"
  isLogo?: boolean;
  sha256?: string; // content hash used for deduplication without overwriting distinct same-name files
  width?: number;
  height?: number;
  visionSummary?: StudioMediaVisionSummary;
  origin?: 'session' | 'library';
  sourceAssetId?: string;
  sourceAssetSha256?: string;
  assetKind?: AssetKind;
}

export interface StudioUploadedVideo {
  id: string;
  name: string;
  assetRelPath: string; // e.g. "assets/video-a1b2c3d4e5f67890.mp4"
  posterRelPath?: string; // e.g. "assets/video-a1b2c3d4e5f67890-poster.jpg"
  durationSec?: number;
  sizeBytes?: number;
  sha256?: string;
  width?: number;
  height?: number;
  visionSummary?: StudioMediaVisionSummary;
}

export interface StudioProjectCover {
  kicker?: string;
  headline?: string;
  conclusion?: string;
  outlineTitles?: string[]; // up to 4 visible outline/slide titles for draft cards
}

export interface StudioHubAttachment {
  id: string;
  kind: 'doc' | 'image' | 'video';
  name: string;
  filePath?: string;
  sizeBytes?: number;
  dataUrl?: string; // base64 preview/payload for images (both picked local images and ⌘V pasted images)
  assetId?: string;
  assetKind?: AssetKind;
  assetScope?: AssetScope;
}

export interface StudioStartFromHubParams {
  prompt: string;
  styleId: PptStyleId;
  playbookId?: DeckPlaybookId;
  attachments: StudioHubAttachment[];
  wikiId?: string;
  kind?: StudioProjectKind;
  webSearch?: boolean;
  extractPlaybook?: boolean;
  assetRefs?: StudioAssetRef[];
  useBrandDefaults?: boolean;
}

export interface StudioImportPptxOptions {
  styleId?: PptStyleId;
  playbookId?: DeckPlaybookId;
  wikiId?: string;
  prompt?: string;
  autoRunAgent?: boolean;
  webSearch?: boolean;
}

export interface StudioChatSession {
  id: string;
  channel?: StudioChatChannel;
  title: string;
  createdAt: string;
  updatedAt: string;
  messages: StudioChatMessage[];
}

export interface StudioChatSessionSummary {
  id: string;
  channel?: StudioChatChannel;
  title: string;
  messageCount: number;
  updatedAt: string;
  totalTokens?: number;
}

export interface StudioGenerateDeckOptions {
  onlyPending?: boolean;
}

export interface StudioSlideJob {
  id: string;
  userPrompt: string;
  outlineHash: string;
  targetIds: string[];
  pendingIds: string[];
  phase: 'generating' | 'checking' | 'done' | 'failed' | 'stopped';
  mode?: 'chat' | 'build-deck';
  activeSlideIndex?: number;
  incremental?: boolean;
  error?: string;
}

export interface StudioProject {
  slideJob?: StudioSlideJob;
  id: string;
  kind?: StudioProjectKind;
  title: string;
  phase: 'intake' | 'outline' | 'generating' | 'ready';
  createdAt: string;
  updatedAt: string;
  deckVersion: number; // increments whenever deck/index.html or assets change on disk
  /** Monotonic state revision incremented on every project.json persist (including script/outline/budget edits). */
  stateRevision?: number;
  brief: DeckBrief;
  wikiId?: string;
  uploadedImages?: StudioUploadedImage[];
  uploadedVideos?: StudioUploadedVideo[];
  /** Library asset IDs attached as `reference` style cues for AI slot image generation. */
  referenceAssetIds?: string[];
  /** Materialized deck-relative `assets/...` paths for `reference` style cues. */
  referenceAssetRelPaths?: string[];
  designSources?: StudioDesignSource[];
  templateDraft?: StudioTemplateDraft;
  outline?: StudioOutline;
  slides: StudioSlide[];
  messages: StudioChatMessage[];
  activeSessionId?: string;
  activeScriptSessionId?: string;
  sessions?: StudioChatSession[];
  revisions: Record<string, SlideRevision[]>;
  scriptRevisions?: Record<string, SlideScriptRevision[]>;
  checkReport?: DeckCheckReport;
  linkedDeckId?: string;
  lastSyncedFingerprints?: Record<string, string>; // slideId -> hash at last sync to Prep
}

export interface StudioProjectSummary {
  id: string;
  kind?: StudioProjectKind;
  title: string;
  phase: StudioProject['phase'];
  styleId?: PptStyleId;
  playbookId?: DeckPlaybookId;
  slideCount: number;
  deckVersion?: number;
  hasDeckHtml?: boolean;
  cover?: StudioProjectCover;
  updatedAt: string;
  wikiId?: string;
  linkedDeckId?: string;
  templateStyleId?: string;
  templatePublished?: boolean;
  templatePalette?: string[];
  templateAccentColor?: string;
  templateVibe?: string;
}

export interface StudioProgress {
  stage: 'outline' | 'slides' | 'scripts' | 'checking' | 'repairing' | 'imaging' | 'exporting' | 'syncing';
  label: string;
  done: number;
  total: number;
}

// A revision as the renderer lists it: the snapshot HTML stays in the main process until restored.
export type SlideRevisionMeta = Omit<SlideRevision, 'sectionHtml' | 'cards' | 'composition' | 'showcase' | 'chartMeta' | 'slotSidecar'>;

export interface StudioTurnUndoMeta {
  changedSlides: number;
  reverted?: boolean;
  canRedo?: boolean;
  diverged?: boolean;
}

export type StudioTurnUndoInfo = StudioTurnUndoMeta;

export interface DeckPrepareOptions {
  skipGenerate?: boolean;
}

export interface DeckRewriteSlideParams {
  slideIndex: number; // 0-based index into deck.slides
  action: StudioScriptRewriteAction;
  customInstruction?: string;
}

export interface DeckScriptProgress {
  stage: string;
  text: string;
  done?: number;
  total?: number;
}

export interface DeckScriptWorkspaceView {
  deckId: string | null;
  activeSessionId?: string;
  messages: StudioChatMessage[];
  sessions: StudioChatSessionSummary[];
  scriptRevisions: Record<string, SlideScriptRevisionMeta[]>;
  undoableTurns?: Record<string, StudioTurnUndoMeta>;
  running: boolean;
  canInterject?: boolean;
  activeTurn?: StudioChatMessage | null;
  progress?: DeckScriptProgress | null;
}

export type DeckScriptState = DeckScriptWorkspaceView;

export interface DeckScriptSendChatParams {
  prompt: string;
  refTarget?: StudioRefTarget;
  attachments?: StudioHubAttachment[];
  messageAttachments?: StudioMessageAttachment[];
  activeSlideIndex?: number;
  editScope?: StudioEditScope;
  truncateFromMessageId?: string;
  answerAsk?: StudioAnswerAskPayload;
  /** Opt-in native web search for CLI engines and supported API providers (strictly read-only host isolation preserved). */
  webSearch?: boolean;
  /** Explicit Asset Library references attached via `@` mention or picker for Copy-on-Use materialization. */
  assetRefs?: StudioAssetRef[];
  /** When true, inject project/global brand default light/dark logos if not yet set. */
  useBrandDefaults?: boolean;
}

export interface DeckScriptInterjectParams {
  text: string;
  refTarget?: StudioRefTarget;
  activeSlideIndex?: number;
  editScope?: StudioEditScope;
}

export interface DeckScriptTurnPayload {
  deckId: string;
  sessionId?: string;
  message: StudioChatMessage | null;
}

export interface DeckFocusSlidePayload {
  deckId: string;
  slideIndex: number;
}

// What the renderer receives of a project: no revision snapshots and no reference-file text,
// which can be megabytes and are only needed by the main process.
export type StudioSlideView = Omit<StudioSlide, 'composition' | 'showcase'> & {
  componentInfo?: {
    domain?: 'chart' | 'showcase';
    status: 'ready' | 'stale';
    sourceChanged?: boolean;
    revision: number;
    blocks: { id: string; kind: string }[];
  };
};

export interface StudioProjectView extends Omit<StudioProject, 'slides' | 'revisions' | 'scriptRevisions' | 'brief' | 'sessions'> {
  slides: StudioSlideView[];
  brief: { background: string; notes: string; files: { name: string; chars: number }[] };
  revisions: Record<string, SlideRevisionMeta[]>;
  scriptRevisions?: Record<string, SlideScriptRevisionMeta[]>;
  redoCounts?: Record<string, number>;
  undoableTurns?: Record<string, StudioTurnUndoMeta>;
  scriptMessages?: StudioChatMessage[];
  sessions?: StudioChatSessionSummary[];
}

// Pushed on its own and often while a task runs; the full StudioState follows at a slower pace.
export interface StudioProgressState {
  running: boolean;
  progress: StudioProgress | null;
}

export interface StudioState {
  projects: StudioProjectSummary[];
  project: StudioProjectView | null;
  catalogs: StyleCatalog[];
  playbooks?: DeckPlaybookCatalogItem[];
  running: boolean;
  canInterject?: boolean;
  progress: StudioProgress | null;
  activeTurn?: StudioChatMessage | null;
  activeTurnChannel?: StudioChatChannel | null;
  deckUrl: string | null; // studio://project/<id>/deck/index.html?v=...
  slots: StudioSlotSummary[];
}

export interface StudioSyncPreview {
  alreadySynced: boolean;
  linkedDeckId?: string;
  changedCount: number;
  protectedSlides: { slideNumber: number; title: string }[]; // slides whose cards were hand-edited in Prep
}

// ── Project Knowledge Base (LLM Wiki) ──────────────────────

export type WikiPageSlug =
  | 'stance-and-redlines'
  | 'facts-and-metrics'
  | 'product-and-tech'
  | 'objections-and-comp';

export interface WikiPageContent {
  slug: WikiPageSlug;
  title: string;
  summary: string;
  markdown: string;
  updatedAt: string;
}

export type WikiRawSourceKind = 'doc' | 'note' | 'session';

export interface WikiRawSource {
  id: string;
  kind: WikiRawSourceKind;
  name: string;
  relPath: string; // relative path under wiki dir, e.g. "raw/docs/abc123.md"
  chars: number;
  summary: string;
  addedAt: string;
  compiledAt?: string;
  updatedAt?: string;
  factCount?: number;
  qaCount?: number;
  contentHash?: string;
  sourcePathHash?: string;
  version?: number;
}

export interface WikiPageSnapshot {
  id: string;
  slug: WikiPageSlug;
  createdAt: string;
  chars: number;
  reason?: string;
  preview: string;
}

export interface WikiIngestOptions {
  /**
   * How to handle an incoming file matching an existing source by name or sourcePathHash:
   * - `'auto'` (default): skip identical contentHash; update existing source in-place when content changed.
   * - `'update'`: force in-place update & version bump.
   * - `'duplicate'`: always create a separate rawSource entry.
   */
  mode?: 'auto' | 'update' | 'duplicate';
  /** Force recompilation even if contentHash matches an existing source. */
  force?: boolean;
}

export interface WikiDeleteSourceOptions {
  /** When true, snapshot affected pages and purge bullets/rows solely citing this source plus matching pending conflicts. */
  purgeFacts?: boolean;
}

export interface WikiSourceCitationCount {
  sourceId: string;
  sourceName: string;
  totalCitations: number;
  removableLines: number;
  sharedLines: number;
  conflictCount: number;
  byPage: Array<{ slug: WikiPageSlug; title: string; count: number }>;
}

export interface WikiAgentRawReadResult {
  ok: boolean;
  sourceId?: string;
  name?: string;
  content: string;
  totalChars?: number;
  offset?: number;
  hasMore?: boolean;
  nextOffset?: number | null;
  locator?: string;
  error?: string;
}

export interface WikiConflictItem {
  id: string;
  pageSlug: WikiPageSlug;
  topic: string;
  existingClaim: string;
  existingSource: string;
  incomingClaim: string;
  incomingSource: string;
  createdAt: string;
}

export interface WikiQaItem {
  id: string;
  badge: string; // e.g. 「数据安全」「架构部署」「商务底线」
  question: string;
  variants: string[]; // alternative phrasings merged via semantic dedup
  lead: string; // 开口定调首句
  items: string[]; // 2~3 条核心支撑论据
  note?: string; // 翻页配合或底线兜底提醒
  deckName?: string; // source presentation title
  hits: number; // how many real Q&A sessions hit this item
  createdAt: string;
  updatedAt: string;
}

export interface WikiQaDraft {
  sourceHintId?: number;
  badge?: string;
  question: string;
  lead: string;
  items: string[];
  note?: string;
  deckName?: string;
}

export interface WikiQaSimilarityMatch {
  question: string;
  matchedId: string | null;
  matchedQuestion: string | null;
  score: number;
}

export interface WikiMeta {
  id: string;
  name: string;
  description: string;
  accentColor: string;
  icon?: string;
  pinned?: boolean;
  archived?: boolean;
  createdAt: string;
  updatedAt: string;
  conflicts: WikiConflictItem[];
  rawSources: WikiRawSource[];
  qaItems: WikiQaItem[];
}

export interface WikiSummary {
  id: string;
  name: string;
  description: string;
  accentColor: string;
  icon?: string;
  pinned?: boolean;
  archived?: boolean;
  pageCount: number;
  rawCount: number;
  qaCount: number;
  conflictCount: number;
  stanceChars: number;
  stanceOverLimit?: boolean;
  updatedAt: string;
}

export type WikiChatEffortLevel = LlmThinkingEffort | CodexEffortLevel | AgyEffortLevel;

export interface WikiChatModelSelection {
  engine: StudioAgentEngine;
  profileId?: string;
  model?: string;
  thinkingEffort?: WikiChatEffortLevel;
}

export type WikiCompilerModelSelection = WikiChatModelSelection;

export interface WikiChatCitation {
  kind: 'page' | 'raw' | 'qa' | 'conflict';
  label: string;
  slug?: WikiPageSlug;
  sourceId?: string;
  qaId?: string;
  conflictId?: string;
  locator?: string;
  snippet?: string;
}

export interface WikiSearchHit {
  wikiId: string;
  citation: WikiChatCitation;
}

export interface WikiRetrievalHit {
  kind: 'page' | 'raw' | 'qa' | 'conflict';
  id: string;
  label: string;
  locator?: string;
  snippet?: string;
  score?: number;
}

export type WikiChatStep =
  | {
      id: string;
      kind: 'retrieval';
      hits: WikiRetrievalHit[];
      startedAt?: number;
      finishedAt?: number;
    }
  | {
      id: string;
      kind: 'thinking';
      text: string;
      done?: boolean;
      startedAt?: number;
      finishedAt?: number;
    }
  | {
      id: string;
      kind: 'tool';
      name: 'search_wiki' | 'read_wiki_page' | 'read_raw_source';
      label: string;
      detail?: string;
      status: 'running' | 'done' | 'error';
      startedAt?: number;
      finishedAt?: number;
    };

export interface WikiChatAttachment {
  id: string;
  kind: 'image' | 'file';
  name: string;
  path?: string;
  dataUrl?: string;
  textExcerpt?: string;
  sizeBytes?: number;
}

export interface WikiChatSuggestedQa {
  badge: string;
  question: string;
  lead: string;
  items: string[];
  note?: string;
}

export interface WikiChatScope {
  wiki?: boolean;
  raw?: boolean;
  qa?: boolean;
}

export interface WikiChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  createdAt: string;
  citations?: WikiChatCitation[];
  suggestedQa?: WikiChatSuggestedQa;
  savedToQa?: boolean;
  thinking?: string;
  steps?: WikiChatStep[];
  retrievalHits?: WikiRetrievalHit[];
  modelLabel?: string;
  engine?: StudioAgentEngine;
  thinkingEffort?: string;
  streaming?: boolean;
  startedAt?: number;
  finishedAt?: number;
  runStatus?: StudioRunStatus;
  errorText?: string;
  usage?: StudioTokenUsage;
  attachments?: WikiChatAttachment[];
}

export interface WikiChatSessionSummary {
  id: string;
  title: string;
  messageCount: number;
  totalTokens?: number;
  updatedAt: string;
}

export interface WikiChatCliSession {
  engine: 'claude-cli' | 'codex-cli' | 'antigravity-cli';
  model?: string;
  sessionId: string;
  strictGrounding: boolean;
  webSearch?: boolean;
  scopeKey: string;
  wikiUpdatedAt: string;
}

export interface WikiChatSession extends WikiChatSessionSummary {
  createdAt: string;
  modelSelection?: WikiChatModelSelection;
  scope?: WikiChatScope;
  strictGrounding?: boolean;
  cliSession?: WikiChatCliSession;
  messages: WikiChatMessage[];
}

export interface WikiChatSendParams {
  wikiId: string;
  sessionId?: string;
  prompt: string;
  scope?: WikiChatScope;
  strictGrounding?: boolean;
  /** Opt-in native web search (automatically disabled when strictGrounding is true). */
  webSearch?: boolean;
  modelSelection?: WikiChatModelSelection;
  attachments?: WikiChatAttachment[];
  truncateFromMessageId?: string;
}

export interface WikiChatTurnPayload {
  wikiId: string;
  sessionId: string;
  message: WikiChatMessage | null;
}

export interface WikiExtractQaResult {
  draft: WikiQaDraft;
  similar: WikiQaSimilarityMatch[];
}

export interface WikiClusterProposalInput {
  key: string;
  title: string;
  sourceKind: 'studio' | 'ppt' | 'pdf';
  slideCount: number;
}

export interface WikiClusterSuggestion {
  id: string;
  action: 'assign' | 'create';
  targetProjectId?: string;
  projectName: string;
  description: string;
  proposalKeys: string[];
  reason: string;
}

export interface WikiDetail extends WikiMeta {
  pages: WikiPageContent[];
  logTail: string;
  stanceOverLimit?: boolean;
  chatMessages?: WikiChatMessage[];
  chatSessions?: WikiChatSessionSummary[];
  activeChatSessionId?: string;
  chatModelSelection?: WikiChatModelSelection;
}

export interface WikiTaskStatus {
  wikiId: string;
  kind: 'ingest' | 'note' | 'qa-capture' | 'conflict';
  label: string;
  startedAt: number;
  current?: number;
  total?: number;
  itemName?: string;
}

export interface WikiActiveChatTurn {
  wikiId: string;
  sessionId: string;
  turnId: string;
  startedAt: number;
  status: StudioRunStatus;
  /** Latest in-flight assistant turn snapshot (null during initial setup/TTFB before first delta). */
  message: WikiChatMessage | null;
}

export interface WikiState {
  wikis: WikiSummary[];
  activeWiki: WikiDetail | null;
  busy: WikiTaskStatus | null;
  /** Active in-flight project chat turns keyed by wikiId so remounted views restore running/stop state. */
  activeChatTurns?: Record<string, WikiActiveChatTurn>;
  /** Latest un-dismissed knowledge-change impact reports keyed by wikiId. */
  impactReports?: Record<string, FactImpactReport>;
}

export type WikiPathTarget =
  | { kind: 'dir' }
  | { kind: 'index' }
  | { kind: 'schema' }
  | { kind: 'log' }
  | { kind: 'qa' }
  | { kind: 'page'; slug: WikiPageSlug }
  | { kind: 'raw'; sourceId: string };

export interface WikiResolvedPath {
  path: string;
  label: string;
  exists: boolean;
}

export interface WikiAgentAccessInfo {
  wikiId: string;
  wikiName: string;
  rootDir: string;
  indexPath: string;
  schemaPath: string;
  qaPath: string;
  logPath: string;
  pagesDir: string;
  rawDir: string;
  pages: Array<{ slug: WikiPageSlug; title: string; path: string; hasContent: boolean }>;
  rawSources: Array<{ id: string; name: string; kind: WikiRawSource['kind']; path: string }>;
  agentPrompt: string;
}

// ── Meeting Assistant & Project Memory ────────────────────────────────────────

export type MeetingMode = 'online' | 'offline' | 'import';

export type MeetingStatus = 'recording' | 'transcribing' | 'processing' | 'ready' | 'failed';

export type MeetingSpeaker = 'self' | 'other' | 'room';

export interface MeetingTranscriptSegment {
  id: string;
  speaker: MeetingSpeaker;
  startMs: number;
  endMs: number;
  text: string;
  slideIndex?: number | null;
  starred?: boolean;
}

export interface MeetingBookmark {
  id: string;
  atMs: number;
  note: string;
  slideIndex?: number | null;
}

export interface MeetingActionItem {
  text: string;
  owner?: string;
}

export interface MeetingSummary {
  headline: string;
  keyPoints: string[];
  decisions: string[];
  actionItems: MeetingActionItem[];
}

export type MemoryCandidateKind = 'fact' | 'question';
export type MemoryCandidateStatus = 'pending' | 'committed' | 'dismissed';
export type MemoryQuestionTag = 'gap' | 'frequent' | 'objection';

export interface MemoryConflictWarning {
  existingClaim: string;
  reason: string;
}

export interface MemoryCandidate {
  id: string;
  kind: MemoryCandidateKind;
  status: MemoryCandidateStatus;
  // Shared provenance
  quoteStartMs?: number;
  quoteText?: string;
  committedWikiId?: string;
  committedAt?: string;
  // Fact fields (kind === 'fact')
  targetSlug?: WikiPageSlug;
  title?: string;
  content?: string;
  conflictWarning?: MemoryConflictWarning;
  // Question fields (kind === 'question')
  badge?: string;
  tag?: MemoryQuestionTag;
  question?: string;
  lead?: string;
  items?: string[];
  note?: string;
}

export interface MeetingProgress {
  stage: 'encoding' | 'transcribing' | 'processing';
  done: number;
  total: number;
  label: string;
}

export interface MeetingFailedRange {
  startMs: number;
  endMs: number;
  error: string;
  channel?: 'mic' | 'remote';
}

export interface MeetingSession {
  id: string;
  title: string;
  mode: MeetingMode;
  status: MeetingStatus;
  projectId: string | null;
  deckId?: string | null;
  deckName?: string | null;
  startedAt: number; // epoch ms
  endedAt?: number | null;
  durationMs: number;
  hasAudio: boolean;
  audioFileName?: string | null; // e.g. 'audio.m4a'
  audioUrl?: string | null; // e.g. 'aside-media://meetings/<id>/audio.m4a'
  recoveredPcm?: boolean; // true if raw PCM survived an unexpected exit and can be transcoded/transcribed
  error?: string | null;
  failedRanges?: MeetingFailedRange[]; // audio time ranges whose transcription failed and can be retried individually
  segments: MeetingTranscriptSegment[];
  bookmarks: MeetingBookmark[];
  summary: MeetingSummary | null;
  candidates: MemoryCandidate[];
  createdAt: string;
  updatedAt: string;
}

export interface MeetingListItem {
  id: string;
  title: string;
  mode: MeetingMode;
  status: MeetingStatus;
  projectId: string | null;
  deckName?: string | null;
  startedAt: number;
  durationMs: number;
  hasAudio: boolean;
  segmentCount: number;
  pendingMemoryCount: number;
  committedMemoryCount: number;
  error?: string | null;
  updatedAt: string;
}

export interface MeetingActiveRecording {
  meetingId: string;
  mode: 'online' | 'offline';
  phase: 'starting' | 'recording';
  startedAt: number;
  paused?: boolean;
  pausedAt?: number | null;
  pausedTotalMs?: number;
  speaking: boolean;
  systemAudioError: string | null;
  error: string | null;
  pendingClips: number;
  slideIndex: number | null;
  deckName: string | null;
}

export interface MeetingState {
  meetings: MeetingListItem[];
  activeMeeting: MeetingSession | null;
  recording: MeetingActiveRecording | null;
  progress: Record<string, MeetingProgress>;
}

export interface CommitMeetingMemoriesInput {
  meetingId: string;
  meetingTitle: string;
  meetingDate: string;
  facts: Array<{
    id: string;
    targetSlug: WikiPageSlug;
    title: string;
    content: string;
    quoteStartMs?: number;
  }>;
  questions: Array<{
    id: string;
    badge: string;
    tag?: MemoryQuestionTag;
    question: string;
    lead: string;
    items: string[];
    note?: string;
  }>;
  sessionArchiveMarkdown?: string;
}

export interface PcmChunkPayload {
  pcm: ArrayBuffer;
  sampleRate: number;
  channel: 'mic' | 'remote';
  startedAt: number;
}

// ── PPT Asset Library (Global & Project Visual Assets) ────────────────────────

export type AssetKind = 'logo' | 'icon' | 'product' | 'photo' | 'illustration';

export type AssetScope = 'global' | 'project';

export type LogoVariant = 'default' | 'light-bg' | 'dark-bg' | 'mark';

export type IconColorMode = 'monochrome' | 'multicolor';

export type AssetAiStatus = 'idle' | 'pending' | 'done' | 'failed';

export type AssetLockedField =
  | 'name'
  | 'kind'
  | 'description'
  | 'tags'
  | 'logoVariant'
  | 'iconColorMode';

export type AssetAiSource = 'vision' | 'svg-text' | 'filename-text' | 'heuristic';

export interface AssetAiSemanticMeta {
  schemaVersion: 1;
  contentHash: string;
  analyzedAt: string;
  source: AssetAiSource;
  summaryZh: string;
  summaryEn: string;
  suggestedKind: AssetKind;
  isUiScreenshot: boolean;
  suggestedLogoVariant?: LogoVariant;
  suggestedTags: string[];
  hasEmbeddedText: boolean;
  recommendedBg: 'light' | 'dark' | 'any';
}

export interface AssetBatchUpdatePatch {
  addTags?: string[];
  removeTags?: string[];
  kind?: AssetKind;
  scope?: AssetScope;
  wikiId?: string | null;
}

export interface AssetReplaceFileSource {
  filePath?: string;
  bytes?: Uint8Array;
  dataUrl?: string;
  svgText?: string;
  name?: string;
}

export interface AssetZipExportResult {
  ok: boolean;
  filePath: string;
  exportedCount: number;
  skippedCount?: number;
  sizeBytes: number;
}

export interface AssetZipImportResult {
  added: AssetSummary[];
  duplicates: AssetSummary[];
  skipped: AssetImportSkippedItem[];
  totalEntries: number;
}

export interface StudioOutdatedAssetRef {
  assetId: string;
  assetName: string;
  kind: AssetKind;
  currentSha256: string;
  projectSha256: string;
  slideNumbers: number[];
  isLogo: boolean;
  isIcon: boolean;
}

export interface StudioSyncAssetsResult {
  syncedAssetIds: string[];
  updatedSlides: number[];
  updatedLogos: boolean;
  skippedAssetIds?: string[];
}

export interface BuiltinIconSummary {
  id: string;
  name: string;
  nameEn: string;
  category: string;
  tags: string[];
  viewBox: string;
  d: string;
  svg?: string;
}

export type AssetExt = 'png' | 'jpg' | 'webp' | 'gif' | 'avif' | 'svg';

export interface AssetSvgMeta {
  viewBox?: string;
  isSimpleVector: boolean;
  isMonochrome: boolean;
  hasComplexFeatures: boolean;
  hasText?: boolean;
  hasEvenOddMultiPath?: boolean;
  detectedColors?: string[];
}

export interface AssetPixelMeta {
  orientation: 'landscape' | 'portrait' | 'square';
  hasAlpha: boolean;
  backgroundType: 'transparent' | 'light' | 'dark' | 'mixed';
  recommendedBg: 'light' | 'dark' | 'any';
}

/** Persistent record stored in `<userData>/assets/manifest.json` (`aiMeta` cached in `ai-cache/<sha2>/<sha256>.json`). */
export interface LibraryAssetRecord {
  id: string; // /^ast_[a-f0-9]{12}$/
  name: string; // 1..80 chars
  originalFileName: string;
  kind: AssetKind;
  scope: AssetScope;
  wikiId?: string | null; // scope === 'project' 时关联项目空间 ID (isSafeWikiId)
  tags: string[]; // normalized & deduped, max 20 tags, each <= 32 chars
  description: string; // user description, max 500 chars
  aiDescription?: string;
  aiMeta?: AssetAiSemanticMeta;
  aiStatus?: AssetAiStatus;
  lockedFields?: AssetLockedField[];
  logoVariant?: LogoVariant;
  iconColorMode?: IconColorMode;
  isBrandDefault?: boolean;

  sha256: string; // 64-char lowercase hex (for SVG: hash of sanitized bytes)
  ext: AssetExt;
  mime: string; // sniffed allowlisted MIME
  sizeBytes: number;
  width?: number;
  height?: number;
  aspectRatio?: number;
  hasAlpha?: boolean;
  thumbRelPath?: string; // e.g. "thumbs/ab/<sha256>.png"
  svgMeta?: AssetSvgMeta;
  pixelMeta?: AssetPixelMeta;
  visionSummary?: StudioMediaVisionSummary;

  usageCount: number;
  lastUsedAt?: string;
  createdAt: string;
  updatedAt: string;
}

/** Lightweight renderer DTO derived by main process (never exposes physical paths or heavy visionSummary). */
export interface AssetSummary {
  id: string;
  name: string;
  originalFileName: string;
  kind: AssetKind;
  scope: AssetScope;
  wikiId?: string | null;
  tags: string[];
  aiTags?: string[];
  description: string;
  aiDescription?: string;
  aiDescriptionEn?: string;
  aiStatus?: AssetAiStatus;
  aiSource?: AssetAiSemanticMeta['source'];
  lockedFields?: AssetLockedField[];
  mime: string;
  ext: AssetExt;
  width?: number;
  height?: number;
  aspectRatio?: number;
  sizeBytes: number;
  sha256: string;
  hasAlpha?: boolean;
  logoVariant?: LogoVariant;
  iconColorMode?: IconColorMode;
  isBrandDefault?: boolean;
  svgMeta?: AssetSvgMeta;
  pixelMeta?: AssetPixelMeta;
  svgTintable: boolean;
  recommendedBg?: AssetPixelMeta['recommendedBg'];
  thumbUrl: string; // studio://assets/<id>/thumb?v=<sha8>
  rawUrl: string; // studio://assets/<id>/file?v=<sha8>
  usageCount: number;
  lastUsedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface AssetUsageRef {
  studioId: string;
  studioTitle: string;
  wikiId?: string | null;
  slideNumbers: number[];
  asLogo?: boolean;
  asLogoDark?: boolean;
  updatedAt: string;
}

export interface AssetImportSkippedItem {
  name: string;
  reason: string;
}

export interface AssetImportResult {
  added: AssetSummary[];
  duplicates: AssetSummary[];
  skipped: AssetImportSkippedItem[];
}

export interface AssetLibraryState {
  assets: AssetSummary[];
  busy?: { importing: number; analyzing: number } | null;
}

export interface StudioAssetRef {
  assetId: string;
  name: string;
  kind: AssetKind;
  scope: AssetScope;
  wikiId?: string | null;
  roleHint?: 'mandatory' | 'reference';
}

export interface AssetIngestBytesPayload {
  name: string;
  bytes?: Uint8Array;
  dataUrl?: string;
  svgText?: string;
  scope?: AssetScope;
  wikiId?: string | null;
  kind?: AssetKind;
  tags?: string[];
  description?: string;
  logoVariant?: LogoVariant;
  iconColorMode?: IconColorMode;
  isBrandDefault?: boolean;
}

export type AssetUpdateMetaPatch = Partial<
  Pick<
    LibraryAssetRecord,
    'name' | 'kind' | 'scope' | 'wikiId' | 'tags' | 'description' | 'logoVariant' | 'iconColorMode'
  >
>;

export interface AssetInlineSvgResult {
  svg: string;
  viewBox?: string;
  isMonochrome: boolean;
  isSimpleVector: boolean;
  svgTintable: boolean;
}

export interface AssetDeleteResult {
  deleted: string[];
  freedBytes: number;
}

export interface AssetSearchParams {
  query?: string;
  kind?: AssetKind | 'all';
  scope?: 'auto' | 'project' | 'global';
  orientation?: 'any' | 'landscape' | 'portrait' | 'square';
  recommendedBg?: 'any' | 'light' | 'dark';
  includeBuiltinIcons?: boolean;
  limit?: number;
  offset?: number;
}

export interface AssetSearchHit {
  assetId: string;
  name: string;
  kind: AssetKind;
  scope: AssetScope | 'builtin';
  size?: string;
  ratio?: number;
  bg?: AssetPixelMeta['backgroundType'];
  recommendedBg?: AssetPixelMeta['recommendedBg'];
  svgTintable?: boolean;
  tags?: string[];
  summary?: string;
  hasUiRegions?: boolean;
}

export interface AssetSearchResponse {
  ok: boolean;
  query: string;
  mode: 'search' | 'browse';
  totalMatched: number;
  returned: number;
  offset: number;
  hasMore: boolean;
  hits: AssetSearchHit[];
  truncated?: boolean;
}

export interface AssetInspectParams {
  assetIds: string[];
  focus?: string;
  extractUiRegions?: boolean;
  includeRawImages?: boolean;
  refresh?: boolean;
}

export interface AssetInspectSvgSpec {
  viewBox?: string;
  isSimpleVector: boolean;
  isMonochrome: boolean;
  hasComplexFeatures: boolean;
  hasText?: boolean;
  hasEvenOddMultiPath?: boolean;
  detectedColors?: string[];
}

export interface AssetInspectItem {
  assetId: string;
  name: string;
  kind: AssetKind;
  scope: AssetScope;
  ext: AssetExt;
  mime: string;
  size?: string;
  ratio?: number;
  bg?: AssetPixelMeta['backgroundType'];
  recommendedBg?: AssetPixelMeta['recommendedBg'];
  svgTintable: boolean;
  tags: string[];
  description: string;
  delivery: 'vision-summary' | 'inline-image' | 'svg-spec' | 'metadata-only';
  cached?: boolean;
  visionSummary?: StudioMediaVisionSummary;
  svgSpec?: AssetInspectSvgSpec;
  note?: string;
}

export interface AssetInspectResult {
  ok: boolean;
  items: AssetInspectItem[];
  missingIds?: string[];
  inlineImages: Array<{
    mimeType: 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif';
    data: string;
  }>;
  visionUnavailable?: boolean;
  visionUnavailableReason?: string;
  guidance?: string;
  error?: string;
}

// ── Wiki Structured Fact Ledger, Change-Impact Analysis, Fact-Check & Backflow ─

export type QuantityDimension =
  | 'percent'
  | 'percent_point'
  | 'currency_cny'
  | 'currency_usd'
  | 'currency_eur'
  | 'time_duration'
  | 'ratio'
  | 'throughput'
  | 'storage'
  | 'bandwidth'
  | 'effort'
  | 'count_org'
  | 'count_people'
  | 'count_generic'
  | 'bare';

export type QuantityComparator = 'eq' | 'lt' | 'lte' | 'gt' | 'gte' | 'approx';

export interface NormalizedQuantity {
  /** Matched surface substring in the original text. */
  raw: string;
  /** Numeric value in its normalized display unit (e.g., 1.5万 -> 15000, 4周 -> 4, 96.4% -> 96.4). */
  normalizedNumber: number;
  /** Upper bound in display unit when the expression is a range (e.g., 4-6周 -> 6). */
  rangeHigh?: number;
  /** Value converted into the dimension's canonical base unit for cross-unit comparison. */
  canonicalValue: number;
  /** Upper bound in canonical base unit for range expressions. */
  canonicalHigh?: number;
  /** Canonical display unit (e.g., '%', '周', '元', 'ms', '家', ''). */
  unit: string;
  /** Semantic dimension to avoid comparing incompatible units. */
  dimension: QuantityDimension;
  /** Detected inequality/equality modifier preceding or following the value. */
  comparator: QuantityComparator;
  startIndex: number;
  endIndex: number;
}

export type WikiFactStatus = 'active' | 'conflicted' | 'stale';

export interface WikiFactEntry {
  id: string;
  key: string;
  label: string;
  value: string;
  unit?: string;
  normalizedNumber?: number;
  scope?: string;
  asOfDate?: string;
  pageSlug: WikiPageSlug;
  sourceId?: string;
  sourceName: string;
  locator?: string;
  quote?: string;
  status: WikiFactStatus;
  updatedAt: string;
}

export interface WikiFactLedger {
  wikiId: string;
  wikiName: string;
  generatedAt: string;
  entries: WikiFactEntry[];
}

export type WikiFactChangeKind = 'added' | 'updated' | 'removed';

export interface WikiFactChange {
  id: string;
  kind: WikiFactChangeKind;
  entryId: string;
  key: string;
  label: string;
  pageSlug: WikiPageSlug;
  scope?: string;
  oldValue?: string;
  newValue?: string;
  oldUnit?: string;
  newUnit?: string;
  oldNormalizedNumber?: number;
  newNormalizedNumber?: number;
  sourceName: string;
  locator?: string;
  asOfDate?: string;
}

export type FactSurface = 'slide' | 'chart' | 'script';

export interface FactImpactHit {
  changeId: string;
  factLabel: string;
  oldValue: string;
  newValue: string;
  slideIndex: number; // 1-based
  slideId?: string;
  slideTitle: string;
  surface: FactSurface;
  matchedExcerpt: string;
  suggestedEditPrompt: string;
}

export interface FactImpactTarget {
  targetKind: 'studio' | 'deck';
  targetId: string;
  targetTitle: string;
  hits: FactImpactHit[];
}

export interface FactImpactReport {
  analyzedAt: string;
  changes: WikiFactChange[];
  impactedTargets: FactImpactTarget[];
  summary: {
    totalChanges: number;
    impactedTargetCount: number;
    totalHits: number;
  };
}

export type DeckClaimSurface = 'slide' | 'chart' | 'script';

export type DeckClaimCategory = 'metric' | 'commitment' | 'benchmark' | 'chart_datapoint';

export interface DeckClaim {
  id: string;
  slideIndex: number; // 1-based
  slideId?: string;
  slideTitle: string;
  surface: DeckClaimSurface;
  category: DeckClaimCategory;
  text: string;
  metricValue?: string;
  quantity?: NormalizedQuantity;
  keywords: string[];
  declaredSource?: string;
}

export type FactCheckStatus =
  | 'verified'
  | 'conflict'
  | 'mismatch'
  | 'redline_risk'
  | 'unverified';

export interface FactCheckEvidence {
  kind: 'page' | 'raw' | 'qa' | 'conflict';
  id: string;
  label: string;
  locator?: string;
  sourceName?: string;
  excerpt: string;
  confidence: number; // 0..1
}

export interface FactCheckConflictDetail {
  conflictId: string;
  conflictTopic: string;
  pageSlug: WikiPageSlug;
  existingClaim: string;
  existingSource: string;
  incomingClaim: string;
  incomingSource: string;
}

export interface FactCheckRedlineDetail {
  clause: string;
  reason: string;
  pageSlug: 'stance-and-redlines';
  sourceName?: string;
  locator?: string;
}

export interface DeckFactCheckItem {
  claim: DeckClaim;
  status: FactCheckStatus;
  reason: string;
  expectedValue?: string;
  evidence?: FactCheckEvidence;
  conflict?: FactCheckConflictDetail;
  redline?: FactCheckRedlineDetail;
  refinedByLlm?: boolean;
}

export interface DeckFactCheckSummary {
  total: number;
  verified: number;
  conflict: number;
  mismatch: number;
  redlineRisk: number;
  unverified: number;
}

export interface DeckFactCheckReport {
  checkedAt: string;
  wikiId: string;
  wikiName: string;
  targetKind?: 'studio' | 'deck' | 'claims';
  targetId?: string;
  targetTitle?: string;
  summary: DeckFactCheckSummary;
  items: DeckFactCheckItem[];
  llmError?: string;
}

export interface RawDocumentInput {
  sourceId: string;
  name: string;
  text: string;
}

export interface WikiPageSnapshotDetail {
  snapshot: WikiPageSnapshot;
  markdown: string;
}

export interface WikiDeleteSourceDetailedResult {
  wiki: WikiDetail | null;
  removedFactLines: number;
  updatedCitationLines: number;
  removedConflicts: number;
  affectedSlugs: WikiPageSlug[];
}

export interface StudioBackflowBriefCandidate {
  name: string;
  chars: number;
  contentHash: string;
  alreadyInWiki: boolean;
  matchedSourceId?: string;
  matchedSourceName?: string;
}

export interface StudioBackflowBriefOptions {
  fileNames?: string[];
  targetWikiId?: string;
  force?: boolean;
}

export interface StudioBriefBackflowResult {
  wikiId: string;
  wikiName: string;
  ingestedNames: string[];
  skippedNames: string[];
  conflictCount: number;
  warnings: string[];
  wiki: WikiDetail | null;
}
