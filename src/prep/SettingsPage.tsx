import {
  RiAddLine,
  RiArrowRightSLine,
  RiBookOpenLine,
  RiCheckLine,
  RiCloseLine,
  RiComputerLine,
  RiCpuLine,
  RiDeleteBinLine,
  RiErrorWarningLine,
  RiFlashlightLine,
  RiFolderOpenLine,
  RiHardDrive2Line,
  RiImageAiLine,
  RiKeyboardLine,
  RiMicLine,
  RiMoonClearLine,
  RiPaletteLine,
  RiRefreshLine,
  RiRestartLine,
  RiRobot2Line,
  RiSearchLine,
  RiShieldCheckLine,
  RiSlideshowLine,
  RiSparkling2Line,
  RiSunLine,
  RiTimerLine,
  RiUpload2Line,
  RiVoiceprintLine,
  RiVolumeUpLine,
} from '@remixicon/react';
import { App, AutoComplete, Button, Checkbox, Dropdown, Input, InputNumber, Modal, Popconfirm, Segmented, Select, Slider, Switch, Tag, Tooltip } from 'antd';
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { normalizeScriptText, splitScriptBeats } from '../../electron/pace';
import {
  defaultBannedWords,
  resolveActiveCustomStyle,
  resolveEffectiveSpokenAliases,
  SPEAKING_TRAIT_META,
  speakerStylePrompt,
  TONE_DEFAULT_TRAITS,
  TONE_DESCRIPTIONS,
  TONE_LABELS,
} from '../../electron/script-style';
import {
  eventToAccelerator,
  findShortcutConflict,
  formatAcceleratorMac,
  formatShortcutHint,
  hasAnyCustomShortcut,
  isShortcutCustomized,
  SHORTCUT_ACTION_IDS,
  SHORTCUT_DEFAULTS,
  SHORTCUT_META,
  SHORTCUT_META_MAP,
} from '../../electron/shortcuts';
import type {
  AgyEffortLevel,
  CardMode,
  CoachSettings,
  CoachSettingsView,
  CodexEffortLevel,
  ConsoleSettings,
  ConsoleTheme,
  CustomSpeakingStyle,
  DeckPlaybookCatalogItem,
  HudAppearance,
  HudDock,
  HudScreen,
  ImageGenProvider,
  ImageGenSettings,
  KeySource,
  LlmProfileUpsert,
  LlmProfileView,
  LlmProvider,
  LlmSettings,
  LlmThinkingEffort,
  ModelOption,
  PaceHud,
  PaceSettings,
  PrompterSettings,
  ScriptLayout,
  ScriptStyleSettings,
  SettingsPatch,
  SettingsView,
  ShortcutActionId,
  ShortcutBindings,
  SlideCards,
  SpeakingTone,
  SpeakingTrait,
  SpokenTermAlias,
  StorageCategoryStat,
  StorageCleanupCategory,
  StorageOverview,
  StudioAgentEngine,
  StudioScriptModelSelection,
  StyleCatalog,
  TtsProvider,
  TtsSettings,
  TtsSettingsView,
  TtsVoiceOption,
  WikiChatEffortLevel,
  WikiCompilerModelSelection,
} from '../../electron/types';
import { api } from '../api';
import { systemVoices } from '../../electron/system-voices';
import { countNoun, tr, languagePreference, uiLocale } from '../../electron/i18n';
import { FRAME_MS, meterLevel, openMic, SAMPLE_RATE, toPcm16 } from '../shared/mic';
import { formatShortcutLabel, isWindowsChrome } from '../shared/platform';
import { CardView } from '../shared/CardView';
import { HUD_STYLES, HudPanel } from '../shared/HudPanel';
import { ModelLogo, type ModelBrand } from '../shared/ModelLogo';
import { PlaybooksSettingsSection } from './settings/PlaybooksSettingsSection';
import { DisplayLayoutPicker } from './shared/DisplayLayoutPicker';
import {
  deriveDefaultDeckModelSelection,
  formatDeckModelSummary,
} from './studio/channelModel';
import { StudioModelPicker, type ControlledModelValue } from './studio/StudioModelPicker';
import { STUDIO_THEMES, useStudioTheme, type StudioAppearancePreference } from './studio/studioTheme';
import {
  LLM_EFFORT_OPTIONS,
  profileModelsCacheKey,
  refreshLiveEngineModels,
  resolveAgyEffortOptions,
  resolveCodexEffortOptions,
  seedLiveEngineModels,
  useLiveEngineModels,
} from './studio/useLiveEngineModels';
import './settings-modal.css';

// Serialize all renderer-side settings writes to avoid out-of-order patches racing over IPC.
let settingsSaveQueue: Promise<void> = Promise.resolve();

function enqueueSettingsUpdate(patch: SettingsPatch): Promise<void> {
  const run = settingsSaveQueue.then(() => api.updateSettings(patch));
  settingsSaveQueue = run.catch(() => {});
  return run;
}

function validateHttpUrl(raw: string): string | null {
  const v = raw.trim();
  if (!v) return null;
  try {
    const u = new URL(v);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return tr('接口地址需以 http:// 或 https:// 开头');
    return null;
  } catch {
    return tr('请输入合法的接口地址（例如 https://api.openai.com/v1）');
  }
}

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

function getFocusableElements(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => el.offsetParent !== null && !el.hasAttribute('aria-hidden'),
  );
}

function handleRadioGroupKeyDown<T>(
  e: ReactKeyboardEvent<HTMLElement>,
  items: readonly T[],
  activeIndex: number,
  onSelect: (item: T) => void,
) {
  if (items.length === 0) return;
  let nextIdx = -1;
  if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
    nextIdx = (activeIndex + 1) % items.length;
  } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
    nextIdx = (activeIndex - 1 + items.length) % items.length;
  } else if (e.key === 'Home') {
    nextIdx = 0;
  } else if (e.key === 'End') {
    nextIdx = items.length - 1;
  }
  if (nextIdx < 0) return;
  e.preventDefault();
  onSelect(items[nextIdx]);
  const radios = e.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]');
  radios[nextIdx]?.focus();
}

const RECOMMENDED: Record<string, string> = {
  get 'gemini-pro-latest'() { return tr('推荐 · 质量最好'); },
  get 'gemini-flash-latest'() { return tr('更快 · 更便宜'); },
};

const FONT_SIZES = [
  { get label() { return tr('小'); }, value: 13 },
  { get label() { return tr('标准'); }, value: 15 },
  { get label() { return tr('大'); }, value: 18 },
  { get label() { return tr('特大'); }, value: 21 },
];

const WIDTHS = [
  { get label() { return tr('窄'); }, value: 560 },
  { get label() { return tr('标准'); }, value: 680 },
  { get label() { return tr('宽'); }, value: 820 },
];

const DOCKS: { label: string; value: HudDock }[] = [
  { get label() { return tr('顶部'); }, value: 'top' },
  { get label() { return tr('底部'); }, value: 'bottom' },
  { get label() { return tr('左侧'); }, value: 'left' },
  { get label() { return tr('右侧'); }, value: 'right' },
];

interface ShortcutEntry {
  keys: string[];
  title: string;
  detail?: string;
}

const GLOBAL_SHORTCUT_ORDER: readonly ShortcutActionId[] = [
  'hud.toggle',
  'hud.modeGuidance',
  'hud.modeVerbatim',
  'hud.scrollUp',
  'hud.scrollDown',
  'hud.dragToggle',
  'pace.toggle',
  'qa.toggle',
];

const STAGE_CONSOLE_SHORTCUTS: ShortcutEntry[] = [
  { keys: ['←', '→', 'Space'], get title() { return tr('翻页（上一页 / 下一页）'); }, get detail() { return tr('全屏放映画面与双屏演讲工作台通用'); } },
  { keys: ['B', '.'], get title() { return tr('黑屏暂停 / 恢复画面'); }, get detail() { return tr('临时隐藏观众屏画面，再按恢复'); } },
  { keys: ['1', '2'], get title() { return tr('切换指导卡 / 口播稿'); }, get detail() { return tr('同步更新单双屏提词模式并记住偏好'); } },
  { keys: ['+', '-'], get title() { return tr('放大 / 缩小演讲工作台字号'); }, get detail() { return tr('在 16px–30px 范围内调整并自动保存'); } },
  { keys: ['Esc'], get title() { return tr('结束放映'); }, get detail() { return tr('若演讲工作台「显示」弹层已打开，先关闭弹层'); } },
];

const WORKBENCH_SHORTCUTS: ShortcutEntry[] = [
  { keys: ['⌘K'], get title() { return tr('打开全局搜索'); } },
  { keys: ['⌘,'], get title() { return tr('打开 / 关闭系统设置'); } },
  { keys: ['↑', '↓'], get title() { return tr('文稿工作台切换页面（或 ← / →）'); } },
  { keys: ['⌘↩'], get title() { return tr('从当前页放映'); }, get detail() { return tr('文稿工作台与 PPT 创作坊均可使用（编辑讲稿时为保存）'); } },
  { keys: ['⇧⌘↩'], get title() { return tr('从第 1 页开始放映'); }, get detail() { return tr('文稿工作台与 PPT 创作坊均可使用'); } },
];

const PREVIEW_PACE_HUD: PaceHud = {
  phase: 'talk',
  segment: 'talk',
  remainingSec: 522,
  totalSec: 900,
  level: 'ok',
  plannedPos: 3.4,
  hint: null,
};

// Shown in the preview until a slide with cards is open.
const SAMPLE: SlideCards = {
  guidance: {
    get headline() { return tr('这一页的核心观点，一句话讲清'); },
    get flow() { return [tr('先讲背景'), tr('再讲方案'), tr('最后讲结果')]; },
    get keyFacts(): [string, string] { return [tr('关键数字 30%'), tr('产品名称')]; },
    get transition() { return tr('引出下一页的一句话。'); },
  },
  verbatim: {
    get script() { return tr('先看核心结论，/ 咱们这套方案把交付周期**直接缩短了一半**。\n数据上很直观，上线三个月以来，故障率从 5% 降到了 **0.8%**。\n接下来，我们看看具体是怎么落地的。'); },
  },
};

export type SettingsTab =
  | 'appearance'
  | 'hud'
  | 'pace'
  | 'keys'
  | 'ai'
  | 'agent'
  | 'image'
  | 'playbooks'
  | 'asr'
  | 'tts'
  | 'voice'
  | 'data';

export const SETTINGS_HEADS: Record<SettingsTab, [string, string]> = {
  get appearance(): [string, string] { return [tr('外观'), tr('应用界面的明暗模式、色板与对比度，改动立刻生效。')]; },
  get hud(): [string, string] { return [tr('提词与放映'), tr('统一管理通用提词偏好、单屏顶部浮窗与双屏演讲工作台。')]; },
  get pace(): [string, string] { return [tr('讲稿与时间'), tr('口播稿怎么写、放映时怎么计时。每份演示讲多久，在演示文稿右上角设。')]; },
  get keys(): [string, string] { return [tr('快捷键'), tr('全局提词与录音快捷键在任何应用里都能用，不会打断 PowerPoint 翻页。')]; },
  get ai(): [string, string] { return [tr('模型服务'), tr('配置生成提词卡、会议纪要与项目知识库（LLM Wiki）的大语言模型和 API Key。')]; },
  get agent(): [string, string] { return [tr('创作坊引擎'), tr('选择 PPT 创作坊的 Agent 执行引擎（内置 / 本机 CLI），CLI 引擎也可用于项目知识库问答与编译。')]; },
  get image(): [string, string] { return [tr('AI 配图'), tr('配置 PPT 创作坊的 AI 插画生图通道与专用密钥。')]; },
  get playbooks(): [string, string] { return [tr('叙事体裁'), tr('管理 PPT 创作的叙事骨架与结构规范，在新建页或对话中键入 / 即可调用。')]; },
  get asr(): [string, string] { return [tr('语音转写'), tr('会议助手使用的语音转文字服务、语言与热词。')]; },
  get tts(): [string, string] { return [tr('语音试听 (TTS)'), tr('配置口播稿朗读试听的语音合成 API、音色与默认倍速。')]; },
  get voice(): [string, string] { return [tr('录音与麦克风'), tr('设置会议助手默认录制模式，选择并测试麦克风与语音转写链路。')]; },
  get data(): [string, string] { return [
    tr('数据管理'),
    isWindowsChrome()
      ? tr('查看本地磁盘占用、一键清理缓存或将旧业务数据安全移至回收站。')
      : tr('查看本地磁盘占用、一键清理缓存或将旧业务数据安全移至废纸篓。'),
  ]; },
};

interface NavGroupSpec {
  heading?: string;
  items: { id: SettingsTab; label: string; icon: ReactNode }[];
}

const NAV_GROUPS: NavGroupSpec[] = [
  {
    items: [
      { id: 'appearance', get label() { return tr('外观'); }, icon: <RiPaletteLine size={15} /> },
      { id: 'hud', get label() { return tr('提词与放映'); }, icon: <RiSlideshowLine size={15} /> },
      { id: 'pace', get label() { return tr('讲稿与时间'); }, icon: <RiTimerLine size={15} /> },
      { id: 'keys', get label() { return tr('快捷键'); }, icon: <RiKeyboardLine size={15} /> },
    ],
  },
  {
    get heading() { return tr('模型与创作'); },
    items: [
      { id: 'ai', get label() { return tr('模型服务'); }, icon: <RiSparkling2Line size={15} /> },
      { id: 'agent', get label() { return tr('创作坊引擎'); }, icon: <RiRobot2Line size={15} /> },
      { id: 'image', get label() { return tr('AI 配图'); }, icon: <RiImageAiLine size={15} /> },
      { id: 'playbooks', get label() { return tr('叙事体裁'); }, icon: <RiBookOpenLine size={15} /> },
    ],
  },
  {
    get heading() { return tr('会议与语音'); },
    items: [
      { id: 'asr', get label() { return tr('语音转写'); }, icon: <RiVoiceprintLine size={15} /> },
      { id: 'tts', get label() { return tr('语音试听'); }, icon: <RiVolumeUpLine size={15} /> },
      { id: 'voice', get label() { return tr('录音与麦克风'); }, icon: <RiMicLine size={15} /> },
    ],
  },
  {
    get heading() { return tr('系统与存储'); },
    items: [{ id: 'data', get label() { return tr('数据管理'); }, icon: <RiHardDrive2Line size={15} /> }],
  },
];

interface SearchEntry {
  id: string;
  tab: SettingsTab;
  group: string;
  label: string;
  hint: string;
  keywords?: string;
}

const SETTINGS_SEARCH_INDEX: SearchEntry[] = [
  // appearance
  { id: 'app-language', tab: 'appearance', get group() { return tr('应用界面外观'); }, get label() { return tr('界面语言'); }, hint: '简体中文 / English', keywords: 'language locale English 中文 英文 语言' },
  { id: 'app-appearance', tab: 'appearance', get group() { return tr('应用界面外观'); }, get label() { return tr('显示模式'); }, get hint() { return tr('跟随系统、浅色或低眩光纯黑深色画布'); }, keywords: 'system auto dark light 跟随系统 自动 暗色 深色 浅色 夜间 外观' },
  { id: 'app-palette', tab: 'appearance', get group() { return tr('应用界面外观'); }, get label() { return tr('界面色板'); }, get hint() { return tr('默认、绯纸、林雾、深蓝、琥珀、鸢尾'); }, keywords: '主题 配色 theme palette color 外观' },
  { id: 'app-contrast', tab: 'appearance', get group() { return tr('应用界面外观'); }, get label() { return tr('界面对比度'); }, get hint() { return tr('微调文字与边框清晰度，默认 100%'); }, keywords: 'contrast 清晰度 外观' },
  // hud (提词与放映)
  { id: 'prompter-autoShowOnPresent', tab: 'hud', get group() { return tr('通用提词偏好'); }, get label() { return tr('放映时自动开启提词'); }, get hint() { return tr('开始放映自动呈现顶部浮窗或演讲工作台，结束自动收起'); }, keywords: '自动 开启 提词 放映 prompter autoShow' },
  { id: 'prompter-mode', tab: 'hud', get group() { return tr('通用提词偏好'); }, get label() { return tr('默认内容模式'); }, get hint() { return tr('指导卡或口播稿，顶部浮窗与演讲工作台共享'); }, keywords: '指导卡 口播稿 逐字稿 模式 mode guidance verbatim' },
  { id: 'prompter-scriptLayout', tab: 'hud', get group() { return tr('通用提词偏好'); }, get label() { return tr('口播稿排版'); }, get hint() { return tr('分句排版拆成短句或整段排版连续展示'); }, keywords: '分句排版 整段排版 阶梯气口 beats paragraph 气口' },
  { id: 'hud-style', tab: 'hud', get group() { return tr('单屏顶部浮窗'); }, get label() { return tr('样式'); }, get hint() { return tr('深色、浅色、高对比或字幕条风格'); }, keywords: '顶部浮窗 浮窗 隐身 hud glass light contrast caption' },
  { id: 'hud-fontSize', tab: 'hud', get group() { return tr('单屏顶部浮窗'); }, get label() { return tr('文字大小'); }, get hint() { return tr('离屏幕远就调大'); }, keywords: '字号 font size 顶部浮窗' },
  { id: 'hud-width', tab: 'hud', get group() { return tr('单屏顶部浮窗'); }, get label() { return tr('宽度'); }, get hint() { return tr('越宽一行字越多，视线移动也越大'); }, keywords: 'width 窄 宽 顶部浮窗' },
  { id: 'hud-opacity', tab: 'hud', get group() { return tr('单屏顶部浮窗'); }, get label() { return tr('背景深浅'); }, get hint() { return tr('淡一些能透出后面的内容'); }, keywords: '透明度 opacity 顶部浮窗' },
  { id: 'hud-dock', tab: 'hud', get group() { return tr('单屏顶部浮窗'); }, get label() { return tr('停在哪条边'); }, get hint() { return tr('顶部、底部、左侧、右侧'); }, keywords: 'dock 吸附 位置 顶部浮窗' },
  { id: 'hud-screen', tab: 'hud', get group() { return tr('单屏顶部浮窗'); }, get label() { return tr('在哪块屏幕'); }, get hint() { return tr('笔记本屏幕或外接屏'); }, keywords: 'display 屏幕 投影 顶部浮窗' },
  { id: 'console-theme', tab: 'hud', get group() { return tr('双屏演讲工作台'); }, get label() { return tr('工作台主题'); }, get hint() { return tr('双屏扩展放映时演讲者屏幕的深色或浅色主题'); }, keywords: '演讲工作台 演讲台 双屏 样式 风格 console theme dark light 深色 浅色' },
  { id: 'console-fontSize', tab: 'hud', get group() { return tr('双屏演讲工作台'); }, get label() { return tr('正文字号'); }, get hint() { return tr('调整演讲工作台正文阅读字号（16–30px）'); }, keywords: '演讲工作台 演讲台 双屏 字号 字体 大小 console font size' },
  {
    id: 'display-layout',
    tab: 'hud',
    get group() { return tr('放映与提词屏设置'); },
    get label() { return uiLocale() === 'en' ? 'Multi-display layout & identify' : '多屏角色分配与识别屏幕'; },
    get hint() { return uiLocale() === 'en' ? 'Visual display map, independent Stage/Prompter screen selection, and screen identification' : '可视化物理屏幕排列图、独立指定放映屏与提词屏、一键识别屏幕'; },
    keywords: '镜像 扩展屏 多屏 放映屏 提词屏 识别屏幕 显示器 mirror display stage prompter identify layout',
  },
  {
    id: 'display-pointer',
    tab: 'hud',
    get group() { return tr('放映与提词屏设置'); },
    get label() { return tr('同步激光笔'); },
    get hint() { return uiLocale() === 'en' ? 'Sync laser dot or classic cursor from Presenter Console preview to the audience Stage' : '双屏演讲工作台预览区同步激光红点或经典光标到观众大屏'; },
    keywords: '激光笔 指针 激光红点 光标 同步 pointer laser cursor hover press',
  },
  {
    id: 'display-policy',
    tab: 'hud',
    get group() { return tr('放映与提词屏设置'); },
    get label() { return tr('镜像防泄露策略'); },
    get hint() { return uiLocale() === 'en' ? 'Smart Isolate (default), Strict All, or Warn Only mirror protection policy' : '智能隔离（默认）、严格全熔断或仅警告不隐藏，按需保护投影隐私'; },
    keywords: '镜像 扩展屏 多屏 智能隔离 严格全熔断 仅警告 防泄露 保护 临时切扩展 自动扩展 auto extend mirror display policy isolate strict warn',
  },
  {
    id: 'display-auto-extend',
    tab: 'hud',
    get group() { return tr('放映与提词屏设置'); },
    get label() { return tr('双屏镜像放映时自动临时切扩展'); },
    get hint() { return tr('全镜像放映时自动切换为扩展模式（大屏放 PPT、笔记本看工作台），结束放映自动还原镜像'); },
    keywords: '临时切扩展 自动扩展 自动临时切扩展 扩展模式 镜像 还原 auto extend temp unmirror mirror display policy',
  },
  // pace
  { id: 'pace-tone', tab: 'pace', get group() { return tr('口播稿'); }, get label() { return tr('说话风格'); }, get hint() { return tr('带看演示、自然交流、高管汇报、路演宣讲、极简半脱稿及自定义风格'); }, keywords: 'tone 语气 口吻 带看 演示 自定义 风格' },
  { id: 'pace-traits', tab: 'pace', get group() { return tr('口播稿'); }, get label() { return tr('表达技巧组合'); }, get hint() { return tr('预判顾虑、极端场景补刀、打比方、先痛点后解法等可自由勾选'); }, keywords: '技巧 语感 顾虑 补刀 类比' },
  { id: 'pace-bannedWords', tab: 'pace', get group() { return tr('口播稿'); }, get label() { return tr('禁用词与称呼'); }, get hint() { return tr('自定义听众称呼与禁止出现的公文套话'); }, keywords: '禁用词 避雷 称呼 赋能 抓手 闭环' },
  { id: 'pace-spokenAliases', tab: 'pace', get group() { return tr('口播稿'); }, get label() { return tr('术语口头叫法'); }, get hint() { return tr('指定英文代码、缩写或长专有名词的口播读法，避免每页反复改词'); }, keywords: '术语 口头 叫法 读法 别名 英文 缓冲 alias' },
  { id: 'pace-referenceSample', tab: 'pace', get group() { return tr('口播稿'); }, get label() { return tr('参考话术范例'); }, get hint() { return tr('粘贴或导入 .html/.md/.txt 话术稿，AI 只学语感不抄内容'); }, keywords: '参考 范例 导入 话术 语感' },
  { id: 'pace-speakerNotes', tab: 'pace', get group() { return tr('口播稿'); }, get label() { return tr('我的说话习惯'); }, get hint() { return tr('口头禅、称呼、偏好，或录 8 秒说话样本'); }, keywords: '习惯 样本 录音' },
  { id: 'pace-speechRate', tab: 'pace', get group() { return tr('口播稿'); }, get label() { return tr('语速'); }, get hint() { return tr('200 / 240 / 280 字每分钟'); }, keywords: '字数 速度 rate' },
  { id: 'pace-autoStart', tab: 'pace', get group() { return tr('计时'); }, get label() { return tr('进入放映自动开始'); }, get hint() { return tr('关掉的话需手动开始计时'); }, keywords: '自动计时' },
  { id: 'pace-showClock', tab: 'pace', get group() { return tr('计时'); }, get label() { return tr('一直显示剩余时间'); }, get hint() { return tr('在顶部浮窗与演讲工作台同步显示；关闭后仅在偏慢、偏快和最后 2 分钟出现'); }, keywords: '倒计时 时钟 clock 顶部浮窗 演讲工作台' },
  { id: 'pace-aheadHints', tab: 'pace', get group() { return tr('计时'); }, get label() { return tr('快了也提示'); }, get hint() { return tr('比计划快时提示这页可以多讲一点'); }, keywords: '配速 提前' },
  { id: 'pace-milestones', tab: 'pace', get group() { return tr('计时'); }, get label() { return tr('时间节点提醒'); }, get hint() { return tr('剩 10/5/3/2/1 分钟时提词视图提醒还剩几页'); }, keywords: '里程碑 提醒' },
  // ai
  { id: 'ai-provider', tab: 'ai', get group() { return tr('服务与认证'); }, get label() { return tr('服务商'); }, get hint() { return tr('Gemini 或 OpenAI 兼容（阿里云百炼 / DeepSeek / 硅基流动 / Ollama）'); }, keywords: 'llm api key openai gemini deepseek qwen ollama 视觉 多模态 vision' },
  { id: 'ai-key', tab: 'ai', get group() { return tr('服务与认证'); }, label: 'API Key', get hint() { return isWindowsChrome() ? tr('使用系统凭据加密保存') : tr('使用 macOS 系统钥匙串加密保存'); }, keywords: '密钥 token key 钥匙串 凭据' },
  { id: 'ai-cardModel', tab: 'ai', get group() { return tr('模型'); }, get label() { return tr('默认模型'); }, get hint() { return tr('PPT 创作、提词卡与会议纪要默认模型及连接测试'); }, keywords: 'model pro flash vl 写提词卡 会议纪要' },
  { id: 'ai-vision', tab: 'ai', get group() { return tr('高级选项'); }, get label() { return tr('发送页面画面'); }, get hint() { return tr('多模态模型看图写提词卡，纯文本模型可关闭'); }, keywords: '视觉 图片 多模态 vision 截图' },
  { id: 'ai-concurrency', tab: 'ai', get group() { return tr('高级选项'); }, get label() { return tr('生成并发数'); }, get hint() { return tr('同时生成页数，遇到 429 限流时调小'); }, keywords: '并发 429 同时生成几页' },
  { id: 'ai-wiki-compiler', tab: 'ai', get group() { return tr('项目知识库（LLM Wiki）编译'); }, get label() { return tr('Wiki 编译模型'); }, get hint() { return tr('自定义资料投喂、笔记与真题入库使用的 API 或本机 CLI 模型'); }, keywords: 'wiki 知识库 编译 投喂 memory cli codex claude antigravity agy 模型' },
  { id: 'ai-asset-auto-tag', tab: 'ai', get group() { return tr('PPT 资源库'); }, get label() { return tr('资源库入库自动 AI 识别标签与描述'); }, get hint() { return tr('导入图片或 SVG 时在后台静默识别分类、标签与用途摘要，不覆盖手写字段'); }, keywords: '资源库 素材 asset auto tag ai 识别 标签 描述 自动 打标' },
  // agent
  { id: 'agent-engine', tab: 'agent', get group() { return tr('Agent 执行引擎'); }, get label() { return tr('执行方式'); }, get hint() { return tr('内置 Agent、本机 Codex CLI、Claude Code CLI 或 Antigravity CLI'); }, keywords: 'codex claude antigravity agy acp cli studio ppt 创作坊' },
  { id: 'agent-cli-path', tab: 'agent', get group() { return tr('Agent 执行引擎'); }, get label() { return tr('CLI 路径与模型'); }, get hint() { return tr('手动指定 Codex / Claude Code / Antigravity (agy) 可执行文件路径或模型名'); }, keywords: 'codex claude antigravity agy path bin 路径 模型 思考深度' },
  { id: 'agent-script-model', tab: 'agent', get group() { return tr('讲稿助手模型'); }, get label() { return tr('讲稿模型'); }, get hint() { return tr('为讲稿撰写与润色单独指定模型，与 PPT 页面模型分开记忆、切换标签页自动切回'); }, keywords: '讲稿模型 scriptModel 讲稿助手 分开 独立模型 记忆 口播稿 逐字稿 codex claude antigravity agy' },
  // image
  { id: 'image-provider', tab: 'image', get group() { return tr('AI 配图生成'); }, get label() { return tr('生图通道'); }, get hint() { return tr('本机 Codex、Gemini 生图、百炼万相 / OpenAI 兼容或仅本地上传'); }, keywords: '配图 画图 万相 qwen-image wanx gpt-image baseurl 接口 模型 key 密钥 创作坊' },
  { id: 'image-endpoint', tab: 'image', get group() { return tr('AI 配图生成'); }, get label() { return tr('生图接口与模型'); }, get hint() { return tr('配置万相 / 通义图像 / OpenAI 生图接口地址与模型名'); }, keywords: '万相 qwen-image wanx baseurl 模型' },
  { id: 'image-key', tab: 'image', get group() { return tr('AI 配图生成'); }, get label() { return tr('专用配图 API Key'); }, get hint() { return tr('留空自动复用同服务商已保存的 Key'); }, keywords: '配图 key 密钥' },
  // playbooks
  {
    id: 'playbooks-dual-extract',
    tab: 'playbooks',
    get group() { return tr('样稿联动'); },
    get label() { return tr('导入样稿时同步提取配套体裁'); },
    get hint() { return tr('导入 PDF、HTML 或 PPTX 样稿时，同步归纳章节推进骨架与标题规范并与新模板自动配对'); },
    keywords: '体裁 playbook 双提 样稿 规范 解决方案 产品介绍 操作手册 商业计划书 汇报 研报 演讲 技术方案 模板',
  },
  {
    id: 'playbooks-library',
    tab: 'playbooks',
    get group() { return tr('体裁列表'); },
    get label() { return tr('叙事体裁规范库'); },
    get hint() { return tr('查看内置与自定义体裁规范，支持 .zip 导入导出及从样稿提取新体裁'); },
    keywords: '体裁 playbook 双提 样稿 规范 解决方案 产品介绍 操作手册 商业计划书 汇报 研报 演讲 技术方案 导入 导出',
  },
  // asr
  { id: 'asr-provider', tab: 'asr', get group() { return tr('语音转写'); }, get label() { return tr('转写服务'); }, get hint() { return tr('Gemini、阿里云百炼 Qwen3-ASR 或 OpenAI 兼容接口'); }, keywords: 'asr stt whisper groq sensevoice 识别' },
  { id: 'asr-language', tab: 'asr', get group() { return tr('语音转写'); }, get label() { return tr('语言'); }, get hint() { return tr('中文、英文或自动识别'); }, keywords: '语种 zh en' },
  { id: 'asr-hotwords', tab: 'asr', get group() { return tr('语音转写'); }, get label() { return tr('热词'); }, get hint() { return tr('容易认错的产品名、人名、缩写，一行一个'); }, keywords: '专有名词 词表' },
  // tts
  { id: 'tts-provider', tab: 'tts', get group() { return tr('语音试听 (TTS)'); }, get label() { return tr('语音合成服务'); }, get hint() { return isWindowsChrome() ? tr('Gemini TTS、阿里云百炼 Qwen-TTS、OpenAI 兼容 /audio/speech 或 Windows 离线系统语音') : tr('Gemini TTS、阿里云百炼 Qwen-TTS、OpenAI 兼容 /audio/speech 或 macOS 离线系统语音'); }, keywords: 'tts 朗读 试听 语音合成 播报 audio speech cosyvoice qwen gemini say sapi' },
  { id: 'tts-voice', tab: 'tts', get group() { return tr('语音试听 (TTS)'); }, get label() { return tr('默认音色与模型'); }, get hint() { return tr('选择朗读音色、合成模型与默认试听倍速'); }, keywords: 'tts 音色 声音 voice 倍速 speed' },
  { id: 'tts-key', tab: 'tts', get group() { return tr('语音试听 (TTS)'); }, get label() { return tr('专用 TTS API Key'); }, get hint() { return tr('留空自动复用同服务商已保存的 Key'); }, keywords: 'tts key 密钥 api' },
  // voice
  { id: 'voice-source', tab: 'voice', get group() { return tr('会议录音'); }, get label() { return tr('默认录制模式'); }, get hint() { return tr('线上会议双路实时记录，或线下会议仅麦克风录后处理'); }, keywords: '腾讯会议 飞书 zoom 系统录音 线上 线下 会议助手' },
  { id: 'voice-mic', tab: 'voice', get group() { return tr('麦克风'); }, get label() { return tr('麦克风与测试转写'); }, get hint() { return tr('选择会议录音麦克风并录音测试转写链路'); }, keywords: 'mic 设备 测试' },
  // data
  { id: 'data-cache', tab: 'data', get group() { return tr('数据管理'); }, get label() { return tr('清理缓存与临时文件'); }, get hint() { return tr('一键清理语音试听缓存、浏览器与导出缓存、演练计时记录'); }, keywords: '数据 存储 缓存 清理 释放空间 tts cache export 磁盘 瘦身' },
  { id: 'data-records', tab: 'data', get group() { return tr('数据管理'); }, get label() { return tr('业务数据瘦身与清理'); }, get hint() { return isWindowsChrome() ? tr('仅删会议原录音保留纪要，或将旧会议、导入文稿、创作坊项目移至回收站') : tr('仅删会议原录音保留纪要，或将旧会议、导入文稿、创作坊项目移至废纸篓'); }, keywords: '数据 清理 录音 瘦身 废纸篓 回收站 会议 创作坊 知识库 模板 空间' },
];

export interface SettingsModalProps {
  open: boolean;
  settings: SettingsView;
  tab: SettingsTab;
  hasKey: boolean;
  playbooks?: DeckPlaybookCatalogItem[];
  catalogs?: StyleCatalog[];
  studioRunning?: boolean;
  onTab(tab: SettingsTab): void;
  onClose(): void;
  onConfirmLeave?(): Promise<boolean>;
  onDataChanged?(category: StorageCleanupCategory | 'allCaches'): void;
  onOpenTemplateWorkbench?(projectId: string, autoStarted: boolean, opts?: { leaveConfirmed?: boolean }): void;
  onPlaybooksChanged?(): void;
  sample: SlideCards | null; // the open deck's selected slide, for the preview
  mode: CardMode;
  hudScreen: HudScreen;
  defaultPrompterSurface?: PreviewSurface;
}

export function SettingsModal({
  open,
  settings,
  tab,
  hasKey,
  playbooks,
  catalogs,
  studioRunning,
  onTab,
  onClose,
  onConfirmLeave,
  onDataChanged,
  onOpenTemplateWorkbench,
  onPlaybooksChanged,
  sample,
  mode,
  hudScreen,
  defaultPrompterSurface = 'hud',
}: SettingsModalProps) {
  const safeTab: SettingsTab =
    typeof tab === 'string' && Object.prototype.hasOwnProperty.call(SETTINGS_HEADS, tab) ? tab : 'appearance';
  const { message, modal } = App.useApp();
  const studioTheme = useStudioTheme();
  const [query, setQuery] = useState('');
  const [flashRowId, setFlashRowId] = useState<string | null>(null);
  const [recordingShortcut, setRecordingShortcut] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const wasOpenRef = useRef(false);
  const prevFocusRef = useRef<HTMLElement | null>(null);

  // Manage focus entry/restoration and clear transient state when closed or unmounted.
  useEffect(() => {
    const restoreAndRelease = () => {
      if (!wasOpenRef.current) return;
      wasOpenRef.current = false;
      void api.setShortcutsRecording(false).catch(() => {});
      const prev = prevFocusRef.current;
      prevFocusRef.current = null;
      if (prev && prev.isConnected) {
        window.requestAnimationFrame(() => prev.focus());
      }
    };

    if (open && !wasOpenRef.current) {
      prevFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      wasOpenRef.current = true;
      window.requestAnimationFrame(() => {
        dialogRef.current?.focus();
      });
    } else if (!open && wasOpenRef.current) {
      setQuery('');
      setFlashRowId(null);
      setRecordingShortcut(false);
      restoreAndRelease();
    }

    return () => {
      if (open) restoreAndRelease();
    };
  }, [open]);

  // Keyboard navigation + Focus Trap inside Preferences modal:
  // `Tab`/`Shift+Tab` stay inside modal, `/` focuses search, `Escape` clears search then closes.
  useEffect(() => {
    if (!open || recordingShortcut) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      // Let Ant Design modals / popconfirms / select dropdowns handle their own keyboard events first.
      if (document.querySelector('.ant-modal-root .ant-modal-wrap:not([style*="display: none"])')) return;

      if (e.key === 'Tab') {
        const dialog = dialogRef.current;
        if (!dialog) return;
        const focusables = getFocusableElements(dialog);
        if (focusables.length === 0) {
          e.preventDefault();
          dialog.focus();
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement as HTMLElement | null;
        if (!active || !dialog.contains(active)) {
          e.preventDefault();
          (e.shiftKey ? last : first).focus();
        } else if (e.shiftKey && (active === first || active === dialog)) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && active === last) {
          e.preventDefault();
          first.focus();
        }
        return;
      }

      if (e.key === 'Escape') {
        if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
        if (
          document.querySelector(
            '.ant-select-dropdown:not(.ant-select-dropdown-hidden), .ant-popover:not(.ant-popover-hidden)',
          )
        ) {
          return;
        }
        e.preventDefault();
        if (query) {
          setQuery('');
          searchRef.current?.blur();
        } else {
          onClose();
        }
        return;
      }

      if (e.key === '/' && !e.metaKey && !e.ctrlKey && !e.altKey) {
        const target = e.target instanceof Element ? e.target : null;
        if (target?.closest('input, textarea, [contenteditable]')) return;
        e.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, query, onClose, recordingShortcut]);

  // Scroll to top on tab switch (unless jumping to a specific searched setting row).
  useEffect(() => {
    if (!open || flashRowId) return;
    bodyRef.current?.scrollTo({ top: 0 });
  }, [safeTab, open, flashRowId]);

  // Scroll to and highlight the row jumped to from search.
  useEffect(() => {
    if (!flashRowId || !open) return;
    const timer = window.setTimeout(() => {
      const el =
        bodyRef.current?.querySelector<HTMLElement>(`[data-setting-id="${flashRowId}"]`) ??
        bodyRef.current?.querySelector<HTMLElement>(`#${CSS.escape(flashRowId)}`);
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    }, 60);
    const clear = window.setTimeout(() => setFlashRowId(null), 1500);
    return () => {
      window.clearTimeout(timer);
      window.clearTimeout(clear);
    };
  }, [flashRowId, safeTab, open]);

  const trimmedQuery = query.trim().toLowerCase();

  const searchHits = useMemo(() => {
    if (!trimmedQuery) return [];
    const hasOpenAiProfile =
      settings.llm.provider === 'openai' || (settings.llmProfiles ?? []).some((p) => p.provider === 'openai');
    const imgProvider = settings.imageGen.provider;
    const hasImageKeyRow =
      imgProvider === 'openai' || (imgProvider === 'gemini' && settings.geminiKeySource === 'none');
    const hits: SearchEntry[] = SETTINGS_SEARCH_INDEX.filter((item) => {
      if (item.id === 'ai-vision' && !hasOpenAiProfile) return false;
      if (item.id === 'image-endpoint' && imgProvider === 'off') return false;
      if (item.id === 'image-key' && !hasImageKeyRow) return false;
      const hay = `${item.label} ${item.hint} ${item.group} ${SETTINGS_HEADS[item.tab][0]} ${item.keywords ?? ''}`.toLowerCase();
      return hay.includes(trimmedQuery);
    });
    const globalShortcutHits: SearchEntry[] = SHORTCUT_META.filter((m) => {
      const bound = formatShortcutLabel(formatAcceleratorMac(settings.shortcuts[m.id])) || tr('未绑定');
      const raw = settings.shortcuts[m.id] ?? '';
      return tr('{0} {1} {2} {3} 快捷键 全局 提词 录音', bound, raw, m.title, m.detail ?? '').toLowerCase().includes(trimmedQuery);
    }).map((m) => ({
      id: `key-${m.id}`,
      tab: 'keys',
      group: tr('全局提词与录音'),
      label: `${formatShortcutLabel(formatAcceleratorMac(settings.shortcuts[m.id])) || tr('未绑定')} · ${m.title}`,
      hint: m.detail ?? tr('可点击自定义全局快捷键'),
    }));
    const stageShortcutHits: SearchEntry[] = STAGE_CONSOLE_SHORTCUTS.filter((s) =>
      tr('{0} {1} {2} {3} 放映 演讲工作台 黑屏 翻页 快捷键', s.keys.map((k) => formatShortcutLabel(k)).join(' '), s.keys.join(' '), s.title, s.detail ?? '')
        .toLowerCase()
        .includes(trimmedQuery),
    ).map((s) => ({
      id: `key-stage-${s.keys.join('-')}`,
      tab: 'keys',
      group: tr('放映与演讲工作台快捷键'),
      label: `${s.keys.map((k) => formatShortcutLabel(k)).join(' / ')} · ${s.title}`,
      hint: s.detail ?? tr('放映态快捷键'),
    }));
    const workbenchShortcutHits: SearchEntry[] = WORKBENCH_SHORTCUTS.filter((s) =>
      tr('{0} {1} {2} {3} 备战台 快捷键', s.keys.map((k) => formatShortcutLabel(k)).join(' '), s.keys.join(' '), s.title, s.detail ?? '')
        .toLowerCase()
        .includes(trimmedQuery),
    ).map((s) => ({
      id: `key-wb-${s.keys.join('-')}`,
      tab: 'keys',
      group: tr('备战台快捷键'),
      label: `${s.keys.map((k) => formatShortcutLabel(k)).join(' / ')} · ${s.title}`,
      hint: s.detail ?? tr('备战台快捷键'),
    }));
    return [...hits, ...globalShortcutHits, ...stageShortcutHits, ...workbenchShortcutHits];
  }, [uiLocale(),
    trimmedQuery,
    settings.shortcuts,
    settings.llm.provider,
    settings.llmProfiles,
    settings.imageGen.provider,
    settings.geminiKeySource,
  ]);

  const hitCountByTab = useMemo(() => {
    const counts = new Map<SettingsTab, number>();
    for (const hit of searchHits) {
      counts.set(hit.tab, (counts.get(hit.tab) ?? 0) + 1);
    }
    return counts;
  }, [searchHits]);

  const jumpToSetting = useCallback(
    (entry: SearchEntry) => {
      setQuery('');
      onTab(entry.tab);
      setFlashRowId(entry.id);
    },
    [onTab],
  );

  const handleResetDefaults = useCallback(() => {
    modal.confirm({
      title: tr('恢复本机默认设置？'),
      content: tr('将把应用外观、提词与放映（通用偏好、顶部浮窗与演讲工作台）、讲稿配速和全局快捷键等偏好恢复为默认值。已保存的 API Key 与模型接口地址会保留。'),
      okText: tr('恢复默认'),
      cancelText: tr('取消'),
      onOk: async () => {
        try {
          studioTheme.setAppearance('system');
          studioTheme.setThemeId('default');
          studioTheme.setContrast(100);
          await enqueueSettingsUpdate({
            uiLanguage: 'system',
            tone: 'natural',
            scriptStyle: {
              ...settings.scriptStyle,
              activeCustomStyleId: '',
              traits: [...(TONE_DEFAULT_TRAITS.natural ?? [])],
            },
            concurrency: 4,
            prompter: {
              autoShowOnPresent: true,
              mode: 'verbatim',
              scriptLayout: 'beats',
            },
            console: {
              theme: 'dark',
              fontSize: 20,
            },
            hud: {
              style: 'glass',
              fontSize: 15,
              width: 680,
              opacity: 0.9,
              dock: 'top',
              displayId: null,
              scriptLayout: 'beats',
            },
            displayPolicy: 'smart-isolate',
            autoExtendOnFullMirror: true,
            pointer: {
              mode: 'hover',
              style: 'laser',
            },
            pace: {
              autoStart: true,
              milestones: [5, 2, 1],
              showClock: true,
              aheadHints: true,
              speechRate: 240,
            },
            coach: {
              language: settings.defaultTranscriptionLanguage ?? 'zh',
              deviceId: '',
              stallSeconds: 6,
              showTranscript: true,
              followScript: false,
              persona: 'calm',
              personaName: '小提',
            },
            tts: {
              geminiModel: DEFAULT_TTS_VIEW.geminiModel,
              geminiVoice: DEFAULT_TTS_VIEW.geminiVoice,
              qwenModel: DEFAULT_TTS_VIEW.qwenModel,
              qwenVoice: DEFAULT_TTS_VIEW.qwenVoice,
              openaiModel: DEFAULT_TTS_VIEW.openaiModel,
              openaiVoice: DEFAULT_TTS_VIEW.openaiVoice,
              systemVoice: '',
              speed: 1.0,
            },
            shortcuts: { ...SHORTCUT_DEFAULTS },
          });
          await api.setDisplayConfig({ reset: true }).catch(() => {});
          message.success(tr('已恢复本机默认设置'));
        } catch (err) {
          message.error(tr('恢复默认设置失败：{0}', cleanError(err)));
        }
      },
    });
  }, [modal, message, studioTheme, settings.scriptStyle, settings.defaultTranscriptionLanguage]);

  if (!open) return null;

  const isSearching = trimmedQuery.length > 0;

  return (
    <div
      className="settings-modal-backdrop"
      data-appearance={studioTheme.appearance}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="settings-modal studio-theme-scope"
        role="dialog"
        aria-modal="true"
        aria-label={tr('系统设置')}
        data-appearance={studioTheme.appearance}
        data-theme-id={studioTheme.themeId}
        style={studioTheme.contrastStyle}
      >
        {/* Left Navigation Rail */}
        <aside className="settings-rail" aria-label={tr('设置分类')}>
          <div className="settings-search">
            <RiSearchLine size={15} className="settings-search__icon" aria-hidden="true" />
            <input
              ref={searchRef}
              type="text"
              className="settings-search__input"
              placeholder={tr('搜索')}
              aria-label={tr('搜索设置项')}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                if (e.key === 'Enter' && searchHits.length > 0) {
                  e.preventDefault();
                  jumpToSetting(searchHits[0]);
                }
              }}
            />
            {query && (
              <button
                type="button"
                className="settings-search__clear"
                aria-label={tr('清除搜索')}
                onClick={() => {
                  setQuery('');
                  searchRef.current?.focus();
                }}
              >
                <RiCloseLine size={13} />
              </button>
            )}
          </div>

          <nav className="settings-nav">
            {NAV_GROUPS.map((group, gi) => (
              <div key={group.heading ?? `top-${gi}`} className="settings-nav__group">
                {group.heading && <div className="settings-nav__heading">{group.heading}</div>}
                <ul className="settings-nav__list">
                  {group.items.map((item) => {
                    const active = !isSearching && item.id === safeTab;
                    const hitCount = isSearching ? hitCountByTab.get(item.id) ?? 0 : 0;
                    return (
                      <li key={item.id}>
                        <button
                          type="button"
                          className={`settings-nav__item ${active ? 'is-active' : ''}`}
                          aria-current={active ? 'page' : undefined}
                          onClick={() => {
                            setQuery('');
                            onTab(item.id);
                          }}
                        >
                          {item.icon}
                          <span className="settings-nav__label">{item.label}</span>
                          {isSearching && hitCount > 0 && <span className="settings-nav__badge">{hitCount}</span>}
                          {!isSearching && item.id === 'ai' && !hasKey && (
                            <span className="settings-nav__dot" aria-label={tr('尚未配置 API Key')} />
                          )}
                          {!isSearching &&
                            item.id === 'keys' &&
                            SHORTCUT_ACTION_IDS.some((id) => settings.shortcutStatus?.[id] === 'conflict') && (
                              <span className="settings-nav__dot" aria-label={tr('有快捷键被系统占用')} />
                            )}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </nav>

          <Tooltip
            title={
              settings.keychainEncrypted === false
                ? isWindowsChrome()
                  ? tr('当前系统凭据加密不可用，API Key 仅在本次运行期间保存在内存中，不会明文写入磁盘（重启后需重新输入）')
                  : tr('当前系统钥匙串加密不可用，API Key 仅在本次运行期间保存在内存中，不会明文写入磁盘（重启后需重新输入）')
                : isWindowsChrome()
                  ? tr('API Key 均通过 Windows 系统凭据加密存储在本地，演示文稿与音频仅发送给你自行配置的服务商')
                  : tr('API Key 均通过 macOS 系统钥匙串加密存储在本地，演示文稿与音频仅发送给你自行配置的服务商')
            }
            placement="right"
          >
            <div className="settings-rail__foot">
              <RiShieldCheckLine size={15} />
              <span>
                {settings.keychainEncrypted === false
                  ? tr('仅本次运行有效')
                  : isWindowsChrome()
                    ? tr('本机安全加密')
                    : tr('本机钥匙串加密')}
              </span>
            </div>
          </Tooltip>
        </aside>

        {/* Right Content Pane */}
        <section className="settings-pane">
          <header className="settings-pane__head">
            <div className="settings-breadcrumb">
              {isSearching ? (
                <button
                  type="button"
                  className="settings-breadcrumb__root is-link"
                  onClick={() => setQuery('')}
                >
                  {tr('设置')}
                </button>
              ) : (
                <span className="settings-breadcrumb__root">{tr('设置')}</span>
              )}
              <span className="settings-breadcrumb__sep" aria-hidden="true">
                /
              </span>
              <span className="settings-breadcrumb__current">
                {isSearching ? tr('搜索 “{0}”', query.trim()) : SETTINGS_HEADS[safeTab][0]}
              </span>
              {isSearching && <span className="settings-breadcrumb__count">{tr('{0} 项', searchHits.length)}</span>}
            </div>

            <div className="settings-pane__actions">
              <button type="button" className="settings-reset-btn" onClick={handleResetDefaults}>
                <RiRestartLine size={14} />
                <span>{tr('恢复默认设置')}</span>
              </button>
              <button type="button" className="settings-close-btn" aria-label={tr('关闭设置')} onClick={onClose}>
                <RiCloseLine size={17} />
              </button>
            </div>
          </header>

          <div className="settings-pane__body" ref={bodyRef}>
            {isSearching ? (
              <SearchResults query={query.trim()} hits={searchHits} onSelect={jumpToSetting} />
            ) : (
              <>
                {safeTab === 'appearance' && <AppearanceSettings flashId={flashRowId} language={settings.uiLanguage} />}
                {safeTab === 'hud' && (
                  <PrompterSettingsTab
                    prompter={settings.prompter}
                    consoleSettings={settings.console}
                    hud={settings.hud}
                    pace={settings.pace}
                    shortcuts={settings.shortcuts}
                    screen={hudScreen}
                    sample={sample ?? SAMPLE}
                    fallbackMode={mode}
                    defaultSurface={defaultPrompterSurface}
                    flashId={flashRowId}
                  />
                )}
                {safeTab === 'pace' && <PaceSettingsForm settings={settings} flashId={flashRowId} />}
                {safeTab === 'keys' && <Shortcuts settings={settings} flashId={flashRowId} onRecordingChange={setRecordingShortcut} />}
                {safeTab === 'ai' && <AiLlmSettings settings={settings} hasKey={hasKey} onTab={onTab} flashId={flashRowId} />}
                {safeTab === 'agent' && <StudioAgentTab settings={settings} hasKey={hasKey} onTab={onTab} flashId={flashRowId} />}
                {safeTab === 'image' && <ImageGenTab settings={settings} flashId={flashRowId} />}
                {safeTab === 'playbooks' && (
                  <PlaybooksSettingsSection
                    settings={settings}
                    hasKey={hasKey}
                    playbooks={playbooks}
                    catalogs={catalogs}
                    studioRunning={studioRunning}
                    flashId={flashRowId}
                    enqueueSettingsUpdate={enqueueSettingsUpdate}
                    onTab={onTab}
                    onClose={onClose}
                    onConfirmLeave={onConfirmLeave}
                    onOpenTemplateWorkbench={onOpenTemplateWorkbench}
                    onPlaybooksChanged={onPlaybooksChanged}
                  />
                )}
                {safeTab === 'asr' && <AsrSettingsTab settings={settings} flashId={flashRowId} />}
                {safeTab === 'tts' && <TtsSettingsTab settings={settings} flashId={flashRowId} />}
                {safeTab === 'voice' && <VoiceSettings settings={settings} flashId={flashRowId} />}
                {safeTab === 'data' && <DataManagementTab flashId={flashRowId} onDataChanged={onDataChanged} />}
              </>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}

// ── Search Results ──────────────────────────────────────────────────────────

function SearchResults({ query, hits, onSelect }: { query: string; hits: SearchEntry[]; onSelect: (entry: SearchEntry) => void }) {
  if (hits.length === 0) {
    return (
      <div className="settings-search-empty">
        <RiSearchLine size={24} />
        <strong>{tr('没有找到与 “{0}” 相关的设置', query)}</strong>
        <p>{tr('试试搜索「外观」「模型」「Key」「浮窗」「语速」「转写」或「快捷键」。')}</p>
      </div>
    );
  }

  return (
    <div className="settings-canvas">
      <Group title={tr('匹配项')}>
        {hits.map((hit) => (
          <button key={hit.id} type="button" className="settings-search-hit" onClick={() => onSelect(hit)}>
            <span className="settings-search-hit__text">
              <span className="settings-search-hit__title">{hit.label}</span>
              <span className="settings-search-hit__desc">{hit.hint}</span>
            </span>
            <span className="settings-search-hit__path">
              {SETTINGS_HEADS[hit.tab][0]} · {hit.group}
              <RiArrowRightSLine size={13} />
            </span>
          </button>
        ))}
      </Group>
    </div>
  );
}

// ── App UI Appearance ───────────────────────────────────────────────────────

function AppearanceSettings({ flashId, language }: { flashId: string | null; language: SettingsView['uiLanguage'] }) {
  const studioTheme = useStudioTheme();
  const { message } = App.useApp();
  const activeThemeIdx = Math.max(
    0,
    STUDIO_THEMES.findIndex((t) => t.id === studioTheme.themeId),
  );

  return (
    <div className="settings-canvas">
      <Group title={tr('应用界面外观')}>
        <Row id="app-language" flashId={flashId} label={tr('界面语言')} hint={tr('更改界面语言，不影响语音转写。')}>
          <Segmented
            aria-label={tr('界面语言')}
            options={[
              { label: tr('跟随系统'), value: 'system' },
              { label: '简体中文', value: 'zh-CN' },
              { label: 'English', value: 'en' },
            ]}
            value={language ?? 'system'}
            onChange={(value) => {
              void enqueueSettingsUpdate({ uiLanguage: languagePreference(value) })
                .catch((err) => message.error(cleanError(err)));
            }}
          />
        </Row>
        <Row
          id="app-appearance"
          flashId={flashId}
          label={tr('显示模式')}
          hint={
            studioTheme.appearancePref === 'system'
              ? tr('当前随系统自动切换（{0}）', studioTheme.appearance === 'dark' ? tr('深色') : tr('浅色'))
              : tr('支持跟随系统自动切换，或固定浅色 / 低眩光纯黑深色')
          }
        >
          <Segmented
            options={[
              {
                label: (
                  <span className="settings-seg-opt">
                    <RiComputerLine size={14} />
                    {tr('跟随系统')}
                  </span>
                ),
                value: 'system',
              },
              {
                label: (
                  <span className="settings-seg-opt">
                    <RiSunLine size={14} />
                    {tr('浅色')}
                  </span>
                ),
                value: 'light',
              },
              {
                label: (
                  <span className="settings-seg-opt">
                    <RiMoonClearLine size={14} />
                    {tr('深色')}
                  </span>
                ),
                value: 'dark',
              },
            ]}
            value={studioTheme.appearancePref}
            onChange={(v) => studioTheme.setAppearance(v as StudioAppearancePreference)}
          />
        </Row>
        <Field id="app-palette" flashId={flashId} label={tr('界面色板')} hint={tr('调整整个应用的画布质感与行动强调色，不影响生成的幻灯片风格')}>
          <div
            className="style-picker style-picker--3col"
            role="radiogroup"
            aria-label={tr('界面色板')}
            onKeyDown={(e) => handleRadioGroupKeyDown(e, STUDIO_THEMES, activeThemeIdx, (item) => studioTheme.setThemeId(item.id))}
          >
            {STUDIO_THEMES.map((item, idx) => {
              const pal = studioTheme.appearance === 'dark' ? item.dark : item.light;
              const active = studioTheme.themeId === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="radio"
                  tabIndex={idx === activeThemeIdx ? 0 : -1}
                  aria-checked={active}
                  className={`style-option ${active ? 'is-active' : ''}`}
                  onClick={() => studioTheme.setThemeId(item.id)}
                >
                  <span
                    className="studio-theme-swatch"
                    style={{
                      background: pal.bg,
                      borderColor: pal.border,
                    }}
                    aria-hidden="true"
                  >
                    <span
                      className="studio-theme-swatch__card"
                      style={{
                        background: pal.card,
                        borderColor: pal.border,
                      }}
                    >
                      <i style={{ background: pal.text, opacity: 0.82 }} />
                      <i style={{ background: pal.text, opacity: 0.34 }} />
                      <b style={{ background: pal.primary }} />
                    </span>
                  </span>
                  <span className="style-option__head">
                    <strong>{item.name}</strong>
                    {active && <span className="style-option__dot" aria-hidden="true" />}
                  </span>
                  <span className="style-option__desc">{item.desc}</span>
                </button>
              );
            })}
          </div>
        </Field>
        <Row id="app-contrast" flashId={flashId} label={tr('界面对比度')} hint={tr('微调文字与边框的清晰度，默认 100%')}>
          <div className="studio-contrast-ctrl">
            <Slider
              min={70}
              max={150}
              step={5}
              value={studioTheme.contrast}
              onChange={(v) => studioTheme.setContrast(v)}
              tooltip={{ formatter: (v) => `${v}%` }}
              style={{ width: 170 }}
            />
            <span className="settings-value studio-contrast-val">{studioTheme.contrast}%</span>
            {studioTheme.contrast !== 100 && (
              <Button size="small" onClick={() => studioTheme.setContrast(100)}>
                {tr('恢复默认')}
              </Button>
            )}
          </div>
        </Row>
      </Group>
    </div>
  );
}

// ── Teleprompter & Presentation (Shared + Floating HUD + Presenter Console) ─

export type PreviewSurface = 'hud' | 'console';

const CONSOLE_THEMES: { value: ConsoleTheme; label: string; hint: string }[] = [
  { value: 'dark', get label() { return tr('深色'); }, get hint() { return tr('低眩光暗底，暗场演讲更护眼'); } },
  { value: 'light', get label() { return tr('浅色'); }, get hint() { return tr('白底黑字，明亮会议室阅读更清晰'); } },
];

function PrompterSettingsTab({
  prompter,
  consoleSettings,
  hud,
  pace,
  shortcuts,
  screen,
  sample,
  fallbackMode,
  defaultSurface,
  flashId,
}: {
  prompter: PrompterSettings;
  consoleSettings: ConsoleSettings;
  hud: HudAppearance;
  pace: PaceSettings;
  shortcuts: ShortcutBindings;
  screen: HudScreen;
  sample: SlideCards;
  fallbackMode: CardMode;
  defaultSurface: PreviewSurface;
  flashId: string | null;
}) {
  const { message } = App.useApp();
  const locale = uiLocale();
  const fontSizeOptions = useMemo(() => FONT_SIZES.map((o) => ({ ...o })), [locale]);
  const widthOptions = useMemo(() => WIDTHS.map((o) => ({ ...o })), [locale]);
  const dockOptions = useMemo(() => DOCKS.map((o) => ({ ...o })), [locale]);
  const effectivePrompter: PrompterSettings = {
    autoShowOnPresent: prompter?.autoShowOnPresent ?? true,
    mode: prompter?.mode ?? fallbackMode ?? 'verbatim',
    scriptLayout: prompter?.scriptLayout ?? hud.scriptLayout ?? 'beats',
  };
  const effectiveConsole: ConsoleSettings = {
    theme: consoleSettings?.theme ?? (hud.style === 'light' ? 'light' : 'dark'),
    fontSize: consoleSettings?.fontSize ?? 20,
  };

  const [activeSurface, setActiveSurface] = useState<PreviewSurface>(() => {
    if (flashId?.startsWith('console-')) return 'console';
    if (flashId?.startsWith('hud-')) return 'hud';
    return defaultSurface;
  });
  const [previewMode, setPreviewMode] = useState<CardMode>(effectivePrompter.mode);
  const [opacity, setOpacity] = useState(hud.opacity);
  const [consoleFontSize, setConsoleFontSize] = useState(effectiveConsole.fontSize);

  useEffect(() => setOpacity(hud.opacity), [hud.opacity]);
  useEffect(() => setConsoleFontSize(effectiveConsole.fontSize), [effectiveConsole.fontSize]);
  useEffect(() => setPreviewMode(effectivePrompter.mode), [effectivePrompter.mode]);
  useLayoutEffect(() => {
    if (flashId?.startsWith('console-')) setActiveSurface('console');
    else if (flashId?.startsWith('hud-')) setActiveSurface('hud');
  }, [flashId]);

  const setPrompter = (patch: Partial<PrompterSettings>) =>
    void enqueueSettingsUpdate({ prompter: patch }).catch((err) => message.error(cleanError(err)));
  const setHud = (patch: Partial<HudAppearance>) =>
    void enqueueSettingsUpdate({ hud: patch }).catch((err) => message.error(cleanError(err)));
  const setConsole = (patch: Partial<ConsoleSettings>) =>
    void enqueueSettingsUpdate({ console: patch }).catch((err) => message.error(cleanError(err)));

  const stepConsoleFont = (delta: number) => {
    const next = Math.max(16, Math.min(30, consoleFontSize + delta));
    setConsoleFontSize(next);
    setConsole({ fontSize: next });
  };

  const dragKey = formatShortcutLabel(formatShortcutHint(shortcuts, 'hud.dragToggle'));
  const activeHudStyleIdx = Math.max(
    0,
    HUD_STYLES.findIndex((s) => s.value === hud.style),
  );
  const activeConsoleThemeIdx = Math.max(
    0,
    CONSOLE_THEMES.findIndex((t) => t.value === effectiveConsole.theme),
  );

  return (
    <div className="settings-canvas">
      <section className="prompter-surface" aria-label={tr('提词视图配置')}>
        <div className="prompter-preview-bar">
          <Segmented
            className="prompter-surface-tabs"
            aria-label={tr('选择要配置的提词视图')}
            options={[
              { label: tr('单屏顶部浮窗'), value: 'hud' },
              { label: tr('双屏演讲工作台'), value: 'console' },
            ]}
            value={activeSurface}
            onChange={(v) => setActiveSurface(v as PreviewSurface)}
          />
          <div className="prompter-preview-mode">
            <span className="prompter-preview-mode__label">{tr('预览')}</span>
            <Segmented
              size="small"
              aria-label={tr('切换预览内容模式')}
              options={[
                { label: tr('指导卡'), value: 'guidance' },
                { label: tr('口播稿'), value: 'verbatim' },
              ]}
              value={previewMode}
              onChange={(v) => setPreviewMode(v as CardMode)}
            />
          </div>
        </div>

        {activeSurface === 'hud' ? (
          <HudPreview
            hud={{ ...hud, opacity }}
            scriptLayout={effectivePrompter.scriptLayout}
            showClock={pace.showClock}
            cards={sample}
            mode={previewMode}
            shortcuts={shortcuts}
          />
        ) : (
          <ConsoleMiniPreview
            theme={effectiveConsole.theme}
            fontSize={consoleFontSize}
            scriptLayout={effectivePrompter.scriptLayout}
            showClock={pace.showClock}
            cards={sample}
            mode={previewMode}
            onModeChange={setPreviewMode}
          />
        )}

        <div
          className="settings-group__body prompter-surface__panel"
          role="tabpanel"
          aria-label={activeSurface === 'hud' ? tr('单屏顶部浮窗设置') : tr('双屏演讲工作台设置')}
        >
          {activeSurface === 'hud' ? (
            <>
              <Field id="hud-style" flashId={flashId} label={tr('样式')} hint={tr('按放映环境和自己的习惯挑一种')}>
                <div
                  className="style-picker"
                  role="radiogroup"
                  aria-label={tr('顶部浮窗样式')}
                  onKeyDown={(e) => handleRadioGroupKeyDown(e, HUD_STYLES, activeHudStyleIdx, (s) => setHud({ style: s.value }))}
                >
                  {HUD_STYLES.map((s, idx) => (
                    <button
                      key={s.value}
                      type="button"
                      role="radio"
                      tabIndex={idx === activeHudStyleIdx ? 0 : -1}
                      aria-checked={hud.style === s.value}
                      className={`style-option ${hud.style === s.value ? 'is-active' : ''}`}
                      onClick={() => setHud({ style: s.value })}
                    >
                      <span className={`style-option__swatch hud-panel hud-panel--${s.value}`} aria-hidden="true">
                        <b />
                        <i />
                        <i />
                        <i />
                      </span>
                      <span className="style-option__head">
                        <strong>{s.label}</strong>
                        {hud.style === s.value && <span className="style-option__dot" aria-hidden="true" />}
                      </span>
                      <span className="style-option__desc">{s.hint}</span>
                    </button>
                  ))}
                </div>
              </Field>
              <Row id="hud-fontSize" flashId={flashId} label={tr('文字大小')} hint={tr('离屏幕远就调大')}>
                <Segmented options={fontSizeOptions} value={nearest(FONT_SIZES, hud.fontSize)} onChange={(fontSize) => setHud({ fontSize })} />
              </Row>
              <Row id="hud-width" flashId={flashId} label={tr('宽度')} hint={tr('越宽一行字越多，视线移动也越大')}>
                <Segmented options={widthOptions} value={nearest(WIDTHS, hud.width)} onChange={(width) => setHud({ width })} />
              </Row>
              <Row id="hud-opacity" flashId={flashId} label={tr('背景深浅')} hint={tr('淡一些能透出后面的内容')}>
                <div className="studio-contrast-ctrl">
                  <Slider
                    min={60}
                    max={100}
                    step={5}
                    value={Math.round(opacity * 100)}
                    onChange={(v) => setOpacity(v / 100)}
                    onChangeComplete={(v) => setHud({ opacity: v / 100 })}
                    tooltip={{ formatter: (v) => `${v}%` }}
                    style={{ width: 170 }}
                  />
                  <span className="settings-value studio-contrast-val">{Math.round(opacity * 100)}%</span>
                </div>
              </Row>
              <Row
                id="hud-dock"
                flashId={flashId}
                label={tr('停在哪条边')}
                hint={
                  dragKey
                    ? tr('都在那条边的中间，按 {0} 解锁后也能直接拖', dragKey)
                    : tr('都在那条边的中间，解锁拖动后也能直接拖')
                }
              >
                <Segmented options={dockOptions} value={hud.dock} onChange={(dock) => setHud({ dock })} />
              </Row>
              <Row
                id="hud-screen"
                flashId={flashId}
                label={tr('在哪块屏幕')}
                hint={dragKey ? tr('按 {0} 解锁后可直接将顶部浮窗拖到其他屏幕顶部', dragKey) : tr('解锁拖动后可直接拖到其他屏幕顶部')}
                below={
                  !screen.internal && (
                    <p className="settings-warning">
                      {tr('已开启防录屏保护，但部分应用整屏共享仍可能拍到浮窗（共享屏幕时请只共享放映窗口），且看得到这块屏幕的人也能直接看到。别把它放在投影或观众面前的屏幕上；拔掉这块屏后，浮窗会自动回到笔记本屏幕。')}
                    </p>
                  )
                }
              >
                <span className="settings-value">{screen.internal ? tr('笔记本屏幕') : tr('「{0}」', screen.name)}</span>
                {!screen.internal && (
                  <Button size="small" onClick={() => setHud({ dock: 'top', displayId: null })}>
                    {tr('回到笔记本屏幕')}
                  </Button>
                )}
              </Row>
            </>
          ) : (
            <>
              <Field
                id="console-theme"
                flashId={flashId}
                label={tr('工作台主题')}
                hint={tr('双屏扩展放映时演讲者屏幕的配色，独立于单屏顶部浮窗')}
              >
                <div
                  className="style-picker style-picker--2col"
                  role="radiogroup"
                  aria-label={tr('双屏演讲工作台主题')}
                  onKeyDown={(e) =>
                    handleRadioGroupKeyDown(e, CONSOLE_THEMES, activeConsoleThemeIdx, (t) => setConsole({ theme: t.value }))
                  }
                >
                  {CONSOLE_THEMES.map((t, idx) => {
                    const active = effectiveConsole.theme === t.value;
                    return (
                      <button
                        key={t.value}
                        type="button"
                        role="radio"
                        tabIndex={idx === activeConsoleThemeIdx ? 0 : -1}
                        aria-checked={active}
                        className={`style-option ${active ? 'is-active' : ''}`}
                        onClick={() => setConsole({ theme: t.value })}
                      >
                        <span className="console-theme-swatch" data-theme={t.value} aria-hidden="true">
                          <span className="console-theme-swatch__rail">
                            <i />
                            <i />
                          </span>
                          <span className="console-theme-swatch__stage">
                            <i />
                            <i />
                            <i />
                          </span>
                        </span>
                        <span className="style-option__head">
                          <strong>{t.label}</strong>
                          {active && <span className="style-option__dot" aria-hidden="true" />}
                        </span>
                        <span className="style-option__desc">{t.hint}</span>
                      </button>
                    );
                  })}
                </div>
              </Field>
              <Row
                id="console-fontSize"
                flashId={flashId}
                label={tr('正文字号')}
                hint={tr('控制演讲工作台指导卡与口播稿阅读字号（放映中也可按 + / - 调节）')}
              >
                <div className="console-font-ctrl">
                  <button
                    type="button"
                    className="console-font-step"
                    disabled={consoleFontSize <= 16}
                    aria-label={tr('减小工作台字号')}
                    onClick={() => stepConsoleFont(-1)}
                  >
                    A-
                  </button>
                  <Slider
                    min={16}
                    max={30}
                    step={1}
                    value={consoleFontSize}
                    onChange={(v) => setConsoleFontSize(v)}
                    onChangeComplete={(v) => setConsole({ fontSize: v })}
                    tooltip={{ formatter: (v) => `${v}px` }}
                    style={{ width: 136 }}
                  />
                  <button
                    type="button"
                    className="console-font-step"
                    disabled={consoleFontSize >= 30}
                    aria-label={tr('增大工作台字号')}
                    onClick={() => stepConsoleFont(1)}
                  >
                    A+
                  </button>
                  <span className="settings-value studio-contrast-val">{consoleFontSize}px</span>
                </div>
              </Row>
            </>
          )}
        </div>
      </section>

      <DisplayLayoutPicker showPointerControls showPolicyControls flashId={flashId} />

      <Group title={tr('通用提词偏好')}>
        <Row
          id="prompter-autoShowOnPresent"
          flashId={flashId}
          label={tr('放映时自动开启提词')}
          hint={tr('单屏显示顶部浮窗，双屏扩展显示演讲工作台；结束放映后自动收起')}
        >
          <Switch
            checked={effectivePrompter.autoShowOnPresent}
            onChange={(autoShowOnPresent) => setPrompter({ autoShowOnPresent })}
          />
        </Row>
        <Row
          id="prompter-mode"
          flashId={flashId}
          label={tr('默认内容模式')}
          hint={tr('单屏顶部浮窗与双屏演讲工作台共享此模式；放映中切换也会自动记住')}
        >
          <Segmented
            options={[
              { label: tr('指导卡'), value: 'guidance' },
              { label: tr('口播稿'), value: 'verbatim' },
            ]}
            value={effectivePrompter.mode}
            onChange={(nextMode) => {
              const m = nextMode as CardMode;
              setPreviewMode(m);
              setPrompter({ mode: m });
            }}
          />
        </Row>
        <Row
          id="prompter-scriptLayout"
          flashId={flashId}
          label={tr('口播稿排版')}
          hint={tr('分句排版按气口拆成 01 / 02 短句，整段排版为连续段落；单双屏同步生效')}
        >
          <Segmented
            options={[
              { label: tr('分句排版'), value: 'beats' },
              { label: tr('整段排版'), value: 'paragraph' },
            ]}
            value={effectivePrompter.scriptLayout}
            onChange={(scriptLayout) => {
              setPreviewMode('verbatim');
              setPrompter({ scriptLayout: scriptLayout as ScriptLayout });
            }}
          />
        </Row>
      </Group>
    </div>
  );
}

// The floating window at its real proportions, centred at the top of a slide-like backdrop like it is on screen.
function HudPreview({
  hud,
  scriptLayout,
  showClock,
  cards,
  mode,
  shortcuts,
}: {
  hud: HudAppearance;
  scriptLayout: ScriptLayout;
  showClock: boolean;
  cards: SlideCards;
  mode: CardMode;
  shortcuts: ShortcutBindings;
}) {
  const outer = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  const hudWidthRef = useRef(hud.width);
  hudWidthRef.current = hud.width;
  const [scale, setScale] = useState(1);
  const [height, setHeight] = useState(0);

  const measure = useCallback(() => {
    if (!outer.current || !inner.current) return;
    const style = getComputedStyle(outer.current);
    const room = outer.current.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    const s = Math.min(1, room / hudWidthRef.current);
    setScale(s);
    setHeight(inner.current.offsetHeight * s);
  }, []);

  useLayoutEffect(() => {
    const observer = new ResizeObserver(measure);
    if (outer.current) observer.observe(outer.current);
    if (inner.current) observer.observe(inner.current);
    measure();
    return () => observer.disconnect();
  }, [measure]);

  useLayoutEffect(() => {
    measure();
  }, [hud.width, hud.fontSize, hud.style, scriptLayout, mode, showClock, measure]);

  return (
    <div className="hud-mock-frame" ref={outer}>
      <div className="hud-mock-spot" style={{ width: hud.width * scale, height }}>
        <HudPanel
          panelRef={inner}
          look={hud}
          page={{ slide: 3, total: 12 }}
          mode={mode}
          modeLabel={mode === 'guidance' ? tr('指导卡') : tr('口播稿')}
          stealth
          pace={{ hud: PREVIEW_PACE_HUD, showClock }}
          shortcuts={shortcuts}
          style={{ width: hud.width, transform: `scale(${scale})`, transformOrigin: 'top left' }}
        >
          <CardView
            cards={cards}
            mode={mode}
            layout={scriptLayout}
          />
        </HudPanel>
      </div>
    </div>
  );
}

// Monochrome miniature matching src/presenter/presenter.css (dark #111214 / light #f6f6f5).
function ConsoleMiniPreview({
  theme,
  fontSize,
  scriptLayout,
  showClock,
  cards,
  mode,
  onModeChange,
}: {
  theme: ConsoleTheme;
  fontSize: number;
  scriptLayout: ScriptLayout;
  showClock: boolean;
  cards: SlideCards;
  mode: CardMode;
  onModeChange(mode: CardMode): void;
}) {
  const cleanScript = useMemo(() => normalizeScriptText(cards.verbatim.script), [cards.verbatim.script]);
  const beats = useMemo(
    () => (scriptLayout === 'paragraph' ? [] : splitScriptBeats(cleanScript)),
    [scriptLayout, cleanScript],
  );
  const scaledBodyPx = Math.round(fontSize * 0.56 * 10) / 10;
  const scaledHeadPx = Math.round((fontSize + 4) * 0.56 * 10) / 10;

  return (
    <div className="hud-mock-frame hud-mock-frame--console">
      <div className="pr-mini" data-theme={theme} aria-label={tr('双屏演讲工作台预览')}>
        <div className="pr-mini__topbar">
          <div className="pr-mini__left">
            <span className="pr-mini__dots" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
            <span className="pr-mini__counter">
              <strong>3</strong> / 12
            </span>
            {showClock && (
              <>
                <span className="pr-mini__vsep" aria-hidden="true" />
                <span className="pr-mini__clock">
                  <i className="pr-mini__clock-dot" aria-hidden="true" />
                  08:42
                </span>
              </>
            )}
          </div>

          <div className="pr-mini__seg" role="tablist" aria-label={tr('工作台预览模式')}>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'guidance'}
              onClick={() => onModeChange('guidance')}
            >
              {tr('指导卡')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'verbatim'}
              onClick={() => onModeChange('verbatim')}
            >
              {tr('口播稿')}
            </button>
          </div>

          <div className="pr-mini__right" aria-hidden="true">
            <span>{tr('黑屏')}</span>
            <span>{tr('显示 ▾')}</span>
            <span>{tr('结束')}</span>
          </div>
        </div>

        <div className="pr-mini__main">
          <div className="pr-mini__rail" aria-hidden="true">
            <div className="pr-mini__slide-group">
              <div className="pr-mini__slide-meta">
                <span>{tr('大屏正在放映 · P3')}</span>
                <span>01:12 / 01:30</span>
              </div>
              <div className="pr-mini__slide-card">
                <span className="pr-mini__wire-kicker" />
                <span className="pr-mini__wire-title" />
                <div className="pr-mini__wire-cols">
                  <span />
                  <span />
                  <span />
                </div>
              </div>
            </div>

            <div className="pr-mini__slide-group is-next">
              <div className="pr-mini__slide-meta">
                <span>{tr('下一页 · P4')}</span>
                <span>01:15</span>
              </div>
              <div className="pr-mini__slide-card">
                <span className="pr-mini__wire-kicker" />
                <span className="pr-mini__wire-title is-short" />
                <div className="pr-mini__wire-lines">
                  <span />
                  <span />
                </div>
              </div>
            </div>
          </div>

          <div className="pr-mini__stage">
            <div className="pr-mini__kicker">{tr('03 · 核心方案与数据验证')}</div>
            {mode === 'guidance' ? (
              <div className="pr-mini__guidance">
                <div className="pr-mini__headline" style={{ fontSize: scaledHeadPx }}>
                  {cards.guidance.headline}
                </div>
                {cards.guidance.flow.length > 0 && (
                  <ol className="pr-mini__list" style={{ fontSize: scaledBodyPx }}>
                    {cards.guidance.flow.map((step, i) => (
                      <li key={i}>
                        <span className="pr-mini__idx">{String(i + 1).padStart(2, '0')}</span>
                        <span>{step}</span>
                      </li>
                    ))}
                  </ol>
                )}
                {(cards.guidance.keyFacts.length > 0 || cards.guidance.transition) && (
                  <div className="pr-mini__sub">
                    {cards.guidance.keyFacts.length > 0 && (
                      <div className="pr-mini__facts">
                        {cards.guidance.keyFacts.map((fact, i) => (
                          <span key={i}>{fact}</span>
                        ))}
                      </div>
                    )}
                    {cards.guidance.transition && (
                      <div className="pr-mini__transition">↳ {cards.guidance.transition}</div>
                    )}
                  </div>
                )}
              </div>
            ) : scriptLayout === 'paragraph' || beats.length <= 1 ? (
              <p className="pr-mini__paragraph" style={{ fontSize: scaledBodyPx }}>
                {renderConsoleMiniInline(cleanScript)}
              </p>
            ) : (
              <ol className="pr-mini__list pr-mini__list--beats" style={{ fontSize: scaledBodyPx }}>
                {beats.map((beat, i) => (
                  <li key={i}>
                    <span className="pr-mini__idx">{String(i + 1).padStart(2, '0')}</span>
                    <span>{renderConsoleMiniInline(beat)}</span>
                  </li>
                ))}
              </ol>
            )}
          </div>
        </div>

        <div className="pr-mini__footer" aria-hidden="true">
          <div className="pr-mini__segbar">
            <span className="pr-mini__seg-item is-done" style={{ flex: 0.7 }} />
            <span className="pr-mini__seg-item is-done" style={{ flex: 1.0 }} />
            <span className="pr-mini__seg-item is-cur" style={{ flex: 1.3 }}>
              <i style={{ width: '62%' }} />
            </span>
            <span className="pr-mini__seg-item" style={{ flex: 1.1 }} />
            <span className="pr-mini__seg-item" style={{ flex: 1.2 }} />
            <span className="pr-mini__seg-item" style={{ flex: 0.9 }} />
            <span className="pr-mini__seg-item" style={{ flex: 0.8 }} />
            <span className="pr-mini__needle" style={{ left: '36%' }} />
          </div>
        </div>
      </div>
    </div>
  );
}

// Mirrors src/presenter/main.tsx renderCalmTokens: strips **stress** markers to uniform weight
// and turns "/" into subtle hairline pause ticks (zero bold/colored stress emphasis).
function renderConsoleMiniInline(text: string): ReactNode {
  const clean = text.replace(/\*\*([^*\n]+)\*\*/g, '$1');
  const pieces = clean.split(/((?<![A-Za-z0-9:/])\/(?![A-Za-z0-9/]))/).filter(Boolean);
  return pieces.map((piece, i) => {
    if (piece === '/') {
      return <span key={i} className="pr-mini__pause" aria-hidden="true" />;
    }
    let out = piece;
    if (i === 0 || pieces[i - 1] === '/') out = out.replace(/^[ \t]+/, '');
    if (i === pieces.length - 1 || pieces[i + 1] === '/') out = out.replace(/[ \t]+$/, '');
    return out ? <Fragment key={i}>{out}</Fragment> : null;
  });
}

// ── AI Generation & Models ──────────────────────────────────────────────────

type LlmPatch = Partial<LlmSettings> & { apiKey?: string | null };

const LLM_PRESETS: { label: string; brand: ModelBrand; baseUrl: string; model: string; assistModel: string; vision: boolean; hint: string }[] = [
  {
    get label() { return tr('阿里云百炼'); },
    brand: 'qwen',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'qwen-vl-max',
    assistModel: 'qwen-plus',
    vision: true,
    get hint() { return tr('国内直连；qwen-vl-max 能看懂页面图表，只用纯文字模型可改填 qwen-plus 并关掉「发送页面画面」'); },
  },
  {
    label: 'DeepSeek',
    brand: 'deepseek',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
    assistModel: 'deepseek-chat',
    vision: false,
    get hint() { return tr('国内直连；纯文本模型，依据 PPT 提取的文字、表格和备注写稿与答辩'); },
  },
  {
    get label() { return tr('硅基流动'); },
    brand: 'qwen',
    baseUrl: 'https://api.siliconflow.cn/v1',
    model: 'Qwen/Qwen2.5-VL-72B-Instruct',
    assistModel: 'Qwen/Qwen2.5-32B-Instruct',
    vision: true,
    get hint() { return tr('国内直连；支持通义千问视觉与文本模型、DeepSeek 等'); },
  },
  {
    label: 'OpenAI',
    brand: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o',
    assistModel: 'gpt-4o-mini',
    vision: true,
    get hint() { return tr('gpt-4o 看画面写提词卡，gpt-4o-mini 负责低延迟现场答辩'); },
  },
  {
    get label() { return tr('本机 Ollama'); },
    brand: 'ollama',
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'qwen2.5:14b',
    assistModel: 'qwen2.5:7b',
    vision: false,
    get hint() { return tr('本机离线运行，免填 Key，文稿不出电脑；装了 qwen2.5vl 等视觉模型可打开「发送页面画面」'); },
  },
];

function activeProviderLabel(settings: SettingsView): string {
  if (settings.llm.provider === 'gemini') return 'Google Gemini';
  const preset = LLM_PRESETS.find((p) => p.baseUrl === settings.llm.baseUrl);
  if (preset) return preset.label;
  try {
    return new URL(settings.llm.baseUrl).host;
  } catch {
    return tr('所选模型服务');
  }
}

function useGeminiModelList(enabled: boolean, keyHint: string) {
  const [models, setModels] = useState<ModelOption[] | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!enabled) {
      setModels(null);
      return;
    }
    let cancelled = false;
    setError('');
    api
      .listModels({ provider: 'gemini' })
      .then((list) => {
        if (cancelled) return;
        setModels(list);
        seedLiveEngineModels('builtin:gemini', list);
      })
      .catch((err) => !cancelled && setError(cleanError(err)));
    return () => {
      cancelled = true;
    };
  }, [enabled, keyHint]);

  return { models, error };
}

const AI_ADVANCED_IDS = new Set(['ai-vision', 'ai-concurrency']);

function profileBrand(p: LlmProfileView): ModelBrand {
  if (p.provider === 'gemini') return 'gemini';
  const preset = LLM_PRESETS.find((pr) => pr.baseUrl === p.baseUrl);
  if (preset) return preset.brand;
  if (/deepseek/i.test(p.baseUrl)) return 'deepseek';
  if (/dashscope/i.test(p.baseUrl)) return 'qwen';
  if (/api\.openai\.com/i.test(p.baseUrl)) return 'openai';
  if (/localhost|127\.0\.0\.1|ollama/i.test(p.baseUrl)) return 'ollama';
  return 'generic';
}

function AiLlmSettings({
  settings,
  hasKey,
  onTab,
  flashId,
}: {
  settings: SettingsView;
  hasKey: boolean;
  onTab: (tab: SettingsTab) => void;
  flashId: string | null;
}) {
  const { message } = App.useApp();

  const profiles = useMemo<LlmProfileView[]>(() => {
    if (settings.llmProfiles && settings.llmProfiles.length > 0) return settings.llmProfiles;
    const isOpenAi = settings.llm.provider === 'openai';
    return [
      {
        id: settings.activeLlmProfileId || 'default-api',
        name: isOpenAi ? activeProviderLabel(settings) : 'Google Gemini',
        provider: settings.llm.provider,
        baseUrl: settings.llm.baseUrl,
        model: isOpenAi ? settings.llm.model : settings.model,
        assistModel: settings.llm.assistModel,
        vision: settings.llm.vision,
        thinkingEffort: settings.llm.thinkingEffort ?? '',
        keySource: settings.apiKeySource,
        keyHint: settings.apiKeyHint,
        hasOwnKey: isOpenAi ? settings.llm.hasOwnKey : settings.geminiKeySource === 'settings',
        isActive: true,
      },
    ];
  }, [uiLocale(), settings]);

  const activeProfileId = settings.activeLlmProfileId ?? profiles.find((p) => p.isActive)?.id ?? profiles[0].id;
  const [selectedId, setSelectedId] = useState<string>(activeProfileId);
  const [profileModels, setProfileModels] = useState<ModelOption[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelsError, setModelsError] = useState('');
  const [ping, setPing] = useState<{ target: string; text: string; ok: boolean } | null>(null);
  const [pinging, setPinging] = useState<string | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(() => Boolean(flashId && AI_ADVANCED_IDS.has(flashId)));
  const pingSeqRef = useRef(0);
  const saveKeySeqRef = useRef(0);
  const profilesRef = useRef(profiles);
  profilesRef.current = profiles;

  useEffect(
    () => () => {
      saveKeySeqRef.current += 1;
    },
    [],
  );

  useEffect(() => {
    if (!profiles.some((p) => p.id === selectedId)) {
      setSelectedId(activeProfileId);
    }
  }, [activeProfileId, profiles, selectedId]);

  useEffect(() => {
    if (flashId && AI_ADVANCED_IDS.has(flashId)) {
      setAdvancedOpen(true);
    }
    if (flashId === 'ai-vision') {
      const cur = profilesRef.current.find((p) => p.id === selectedId);
      if (cur && cur.provider !== 'openai') {
        const openAiProfile = profilesRef.current.find((p) => p.provider === 'openai');
        if (openAiProfile) setSelectedId(openAiProfile.id);
      }
    }
  }, [flashId, selectedId]);

  const selected = profiles.find((p) => p.id === selectedId) ?? profiles[0];
  const liveProfileRef = useRef({
    id: selected.id,
    provider: selected.provider,
    baseUrl: selected.baseUrl,
    model: selected.model,
  });
  const prevSelectedRef = useRef(selected);
  if (prevSelectedRef.current !== selected) {
    const prev = prevSelectedRef.current;
    prevSelectedRef.current = selected;
    if (prev.id !== selected.id) {
      liveProfileRef.current = {
        id: selected.id,
        provider: selected.provider,
        baseUrl: selected.baseUrl,
        model: selected.model,
      };
    } else {
      if (prev.provider !== selected.provider) liveProfileRef.current.provider = selected.provider;
      if (prev.baseUrl !== selected.baseUrl) liveProfileRef.current.baseUrl = selected.baseUrl;
      if (prev.model !== selected.model) liveProfileRef.current.model = selected.model;
    }
  }
  const isOpenAi = selected.provider === 'openai';
  const isReady = selected.keySource !== 'none';
  const activePreset = useMemo(
    () => (isOpenAi ? LLM_PRESETS.find((p) => p.baseUrl === selected.baseUrl) ?? null : null),
    [isOpenAi, selected.baseUrl],
  );

  const selectedModelOpt = useMemo(
    () => profileModels.find((m) => m.id === selected.model),
    [profileModels, selected.model],
  );
  const effortExplicitlyUnsupported =
    Array.isArray(selectedModelOpt?.efforts) && selectedModelOpt.efforts.length === 0;
  const allowedEffortOptions = useMemo(() => {
    const efforts = selectedModelOpt?.efforts;
    if (Array.isArray(efforts) && efforts.length > 0) {
      return LLM_EFFORT_OPTIONS.filter((o) => o.value === '' || efforts.includes(o.value));
    }
    return LLM_EFFORT_OPTIONS;
  }, [selectedModelOpt?.efforts]);
  const displayEffortValue: LlmThinkingEffort = allowedEffortOptions.some(
    (o) => o.value === (selected.thinkingEffort ?? ''),
  )
    ? (selected.thinkingEffort ?? '')
    : '';

  const buildModelSwitchPatch = (nextModel: string): Omit<LlmProfileUpsert, 'id'> => {
    const trimmed = nextModel.trim();
    const nextOpt = profileModels.find((m) => m.id === trimmed);
    const shouldClearEffort =
      Boolean(selected.thinkingEffort) &&
      Array.isArray(nextOpt?.efforts) &&
      !nextOpt.efforts.includes(selected.thinkingEffort!);
    return {
      model: trimmed,
      ...(shouldClearEffort ? { thinkingEffort: '' as LlmThinkingEffort } : {}),
    };
  };

  // Fetch live models for the currently inspected API profile using its own profileId & encrypted key
  useEffect(() => {
    if (!isReady) {
      setProfileModels([]);
      setModelsError('');
      setModelsLoading(false);
      return;
    }
    let cancelled = false;
    setModelsLoading(true);
    setModelsError('');
    api
      .listModels({ profileId: selected.id, provider: selected.provider, baseUrl: selected.baseUrl || undefined })
      .then((list) => {
        if (cancelled) return;
        setProfileModels(list);
        seedLiveEngineModels(profileModelsCacheKey(selected.id), list);
      })
      .catch((err) => {
        if (cancelled) return;
        setProfileModels([]);
        setModelsError(cleanError(err));
      })
      .finally(() => {
        if (!cancelled) setModelsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isReady, selected.baseUrl, selected.id, selected.keyHint, selected.provider]);

  const upsertProfile = useCallback(
    async (patch: LlmProfileUpsert) => {
      if (patch.provider !== undefined || patch.baseUrl !== undefined) {
        saveKeySeqRef.current += 1;
      }
      const live = liveProfileRef.current;
      const matchesLive = live.id === patch.id;
      const rollback = matchesLive ? { ...live } : null;
      if (matchesLive) {
        if (patch.provider !== undefined) live.provider = patch.provider;
        if (patch.baseUrl !== undefined) live.baseUrl = patch.baseUrl;
        if (patch.model !== undefined) live.model = patch.model;
      }
      try {
        await enqueueSettingsUpdate({ upsertLlmProfile: patch });
      } catch (err) {
        if (rollback && liveProfileRef.current.id === patch.id) {
          if (patch.provider !== undefined && liveProfileRef.current.provider === patch.provider) {
            liveProfileRef.current.provider = rollback.provider;
          }
          if (patch.baseUrl !== undefined && liveProfileRef.current.baseUrl === patch.baseUrl) {
            liveProfileRef.current.baseUrl = rollback.baseUrl;
          }
          if (patch.model !== undefined && liveProfileRef.current.model === patch.model) {
            liveProfileRef.current.model = rollback.model;
          }
        }
        message.error(cleanError(err));
        throw err;
      }
    },
    [message],
  );

  const patchSelected = useCallback(
    (patch: Omit<LlmProfileUpsert, 'id'>) => upsertProfile({ id: selected.id, ...patch }),
    [selected.id, upsertProfile],
  );

  const activateProfile = (id: string) => {
    setSelectedId(id);
    if (id !== activeProfileId) {
      void enqueueSettingsUpdate({ activeLlmProfileId: id }).catch((err) => message.error(cleanError(err)));
    }
  };

  const handleAddProfile = async (preset: {
    name: string;
    provider: LlmProvider;
    baseUrl?: string;
    model: string;
    assistModel?: string;
    vision?: boolean;
  }) => {
    const newId = `api-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    try {
      await upsertProfile({
        id: newId,
        name: preset.name,
        provider: preset.provider,
        baseUrl: preset.baseUrl ?? '',
        model: preset.model,
        assistModel: preset.assistModel ?? '',
        vision: preset.vision !== false,
        thinkingEffort: '',
        activate: false,
      });
      setSelectedId(newId);
      setPing(null);
      message.success(tr('已添加 API 配置「{0}」', preset.name));
    } catch {
      /* already toasted */
    }
  };

  const handleDeleteProfile = async (target: LlmProfileView) => {
    if (profiles.length <= 1) return;
    saveKeySeqRef.current += 1;
    try {
      await enqueueSettingsUpdate({ deleteLlmProfileId: target.id });
      const fallback = profiles.find((p) => p.id !== target.id);
      if (fallback) setSelectedId(fallback.id);
      message.info(tr('已删除 API 配置「{0}」', target.name));
    } catch (err) {
      message.error(cleanError(err));
    }
  };

  const saveKey = async (key: string) => {
    const seq = ++saveKeySeqRef.current;
    let stage: 'check' | 'save' = 'check';
    const profileId = selected.id;
    try {
      await settingsSaveQueue;
      if (seq !== saveKeySeqRef.current) return;
      const existingBefore = profilesRef.current.find((p) => p.id === profileId);
      if (!existingBefore) return;
      const live = liveProfileRef.current.id === profileId ? liveProfileRef.current : existingBefore;
      const expectedProvider = live.provider;
      const expectedBaseUrl = live.provider === 'openai' ? live.baseUrl : '';
      await api.listModels({
        profileId,
        provider: expectedProvider,
        baseUrl: expectedProvider === 'openai' ? expectedBaseUrl : undefined,
        apiKey: key,
        model: live.model,
      });
      if (seq !== saveKeySeqRef.current) return;
      const currentProfile = profilesRef.current.find((p) => p.id === profileId);
      if (!currentProfile) return;
      const currentLive = liveProfileRef.current.id === profileId ? liveProfileRef.current : currentProfile;
      const normUrl = (u?: string) => (u ?? '').trim().replace(/\/+$/, '');
      if (
        currentProfile.provider !== expectedProvider ||
        currentLive.provider !== expectedProvider ||
        (expectedProvider === 'openai' &&
          (normUrl(currentProfile.baseUrl) !== normUrl(expectedBaseUrl) ||
            normUrl(currentLive.baseUrl) !== normUrl(expectedBaseUrl)))
      ) {
        return;
      }
      stage = 'save';
      await upsertProfile({ id: profileId, apiKey: key, activate: false });
      message.success(tr('{0} API Key 已保存', currentProfile.name));
    } catch (err) {
      if (seq !== saveKeySeqRef.current) return;
      message.error(stage === 'save' ? tr('保存失败：{0}', cleanError(err)) : tr('这个 Key 验证失败：{0}', cleanError(err)));
      throw err;
    }
  };

  const testModel = async (model: string) => {
    const seq = ++pingSeqRef.current;
    const profileId = selected.id;
    setPinging(profileId);
    setPing(null);
    let targetModel = model;
    try {
      await settingsSaveQueue;
      if (seq !== pingSeqRef.current) return;
      targetModel =
        (liveProfileRef.current.id === profileId ? liveProfileRef.current.model : model).trim() || model;
      const ms = await api.pingModel(targetModel, { profileId });
      if (seq !== pingSeqRef.current) return;
      setPing({ target: `${profileId}:${targetModel}`, ok: true, text: tr('可用 · {0}s', (ms / 1000).toFixed(1)) });
    } catch (err) {
      if (seq !== pingSeqRef.current) return;
      setPing({ target: `${profileId}:${targetModel}`, ok: false, text: cleanError(err) });
    } finally {
      if (seq === pingSeqRef.current) setPinging(null);
    }
  };

  const updateConcurrency = useCallback(
    async (value: number | null) => {
      if (!value) return;
      try {
        await enqueueSettingsUpdate({ concurrency: value });
      } catch (err) {
        message.error(cleanError(err));
      }
    },
    [message],
  );

  const geminiOptions = useMemo(
    () => modelOptions(profileModels, selected.model, RECOMMENDED),
    [uiLocale(), profileModels, selected.model],
  );

  const addMenuItems = [
    {
      key: 'gemini',
      icon: <ModelLogo brand="gemini" size={14} />,
      label: 'Google Gemini',
      onClick: () =>
        void handleAddProfile({
          name: profiles.some((p) => p.name === 'Google Gemini') ? tr('Google Gemini (备用)') : 'Google Gemini',
          provider: 'gemini',
          model: 'gemini-pro-latest',
        }),
    },
    { type: 'divider' as const },
    ...LLM_PRESETS.map((p) => ({
      key: `preset:${p.label}`,
      icon: <ModelLogo brand={p.brand} size={14} />,
      label: p.label,
      onClick: () =>
        void handleAddProfile({
          name: p.label,
          provider: 'openai',
          baseUrl: p.baseUrl,
          model: p.model,
          assistModel: p.assistModel,
          vision: p.vision,
        }),
    })),
    { type: 'divider' as const },
    {
      key: 'custom',
      icon: <RiCpuLine size={14} />,
      label: tr('自定义 OpenAI 兼容'),
      onClick: () =>
        void handleAddProfile({
          name: tr('自定义 API'),
          provider: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          model: 'gpt-4o',
          vision: true,
        }),
    },
  ];

  const advancedSummary = isOpenAi
    ? tr('{0} · 并发 {1} 页', selected.vision ? tr('识图开启') : tr('纯文本'), settings.concurrency)
    : tr('并发 {0} 页', settings.concurrency);

  const keySummaryText = (p: LlmProfileView): string => {
    if (p.keySource === 'settings') return tr('已保存 Key · …{0}', p.keyHint);
    if (p.keySource === 'shared') return tr('复用共享 Key · …{0}', p.keyHint);
    if (p.keySource === 'env') return tr('环境变量 · …{0}', p.keyHint);
    if (p.keySource === 'local') return tr('本机免填 Key');
    return tr('未配置 API Key');
  };

  return (
    <div className="settings-canvas agent-settings">
      {/* 1. Multi-API Profile Roster */}
      <section className="settings-group" id="ai-provider" data-setting-id="ai-provider">
        <div className="agent-section-head">
          <h2>{tr('API 配置')}</h2>
          <Dropdown trigger={['click']} placement="bottomRight" menu={{ items: addMenuItems }}>
            <button type="button" className="agent-add-model-btn">
              <RiAddLine size={13} />
              <span>{tr('添加 API')}</span>
            </button>
          </Dropdown>
        </div>

        <div className={`settings-group__body agent-provider-list ${flashId === 'ai-provider' ? 'is-flash' : ''}`}>
          {profiles.map((p) => {
            const isSelected = selected.id === p.id;
            const isActive = p.id === activeProfileId;
            const ready = p.keySource !== 'none';
            return (
              <div
                key={p.id}
                role="button"
                tabIndex={0}
                className={`agent-provider-row ${isSelected ? 'is-selected' : ''}`}
                onClick={() => {
                  setSelectedId(p.id);
                  setPing(null);
                }}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    setSelectedId(p.id);
                    setPing(null);
                  }
                }}
              >
                <span className="agent-provider-row__icon" aria-hidden="true">
                  <ModelLogo brand={profileBrand(p)} modelId={p.model} size={16} fallbackIcon="cpu" />
                </span>

                <div className="agent-provider-row__meta">
                  <div className="agent-provider-row__title">
                    <span className="agent-provider-row__name">{p.name}</span>
                    <span className="agent-provider-row__ver">
                      {p.provider === 'gemini' ? 'Gemini' : tr('OpenAI 兼容')}
                    </span>
                    {isActive && <span className="agent-provider-row__badge">{tr('默认')}</span>}
                  </div>
                  <div className="agent-provider-row__status">
                    <span className={`agent-status-dot agent-status-dot--${ready ? 'ok' : 'warn'}`} />
                    <span className="agent-provider-row__status-text">
                      {p.model} · {keySummaryText(p)}
                    </span>
                  </div>
                </div>

                <div
                  className="agent-provider-row__toggle"
                  onClick={(e) => e.stopPropagation()}
                  onKeyDown={(e) => e.stopPropagation()}
                >
                  <Tooltip title={isActive ? tr('当前默认 API，开启其他配置即可切换') : tr('设为默认 API（{0}）', p.name)}>
                    <Switch
                      checked={isActive}
                      onChange={(checked) => {
                        if (checked) activateProfile(p.id);
                      }}
                    />
                  </Tooltip>
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* 2. Selected API Profile Detail */}
      <div className="agent-detail">
        <div className="agent-detail-head">
          <div className="agent-detail-head__left">
            <span className="agent-detail-head__icon" aria-hidden="true">
              <ModelLogo brand={profileBrand(selected)} modelId={selected.model} size={18} fallbackIcon="cpu" />
            </span>
            <h3>{selected.name}</h3>
            {selected.id === activeProfileId && (
              <span className="agent-detail-head__active-pill">{tr('当前默认')}</span>
            )}
          </div>
          <div className="agent-detail-head__right" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {selected.id !== activeProfileId && (
              <Button size="small" type="primary" onClick={() => activateProfile(selected.id)}>
                {tr('设为默认')}
              </Button>
            )}
            {profiles.length > 1 && (
              <Popconfirm
                title={tr('删除「{0}」？', selected.name)}
                description={
                  isWindowsChrome()
                    ? tr('将同时移除此配置保存在本机加密存储中的专用 Key。')
                    : tr('将同时移除此配置保存在钥匙串中的专用 Key。')
                }
                okText={tr('删除')}
                cancelText={tr('取消')}
                okButtonProps={{ danger: true }}
                onConfirm={() => void handleDeleteProfile(selected)}
              >
                <Button size="small" danger icon={<RiDeleteBinLine size={13} />}>
                  {tr('删除')}
                </Button>
              </Popconfirm>
            )}
          </div>
        </div>

        <Group title={tr('服务与认证')}>
          <Row label={tr('配置名称')} hint={tr('便于在设置和模型选择器中区分多个 API 通道')}>
            <div className="settings-input">
              <DraftInput
                key={`name-${selected.id}`}
                value={selected.name}
                placeholder={tr('如：Google Gemini / 阿里云百炼 / DeepSeek')}
                onSave={(name) => void patchSelected({ name: name.trim() || selected.name }).catch(() => {})}
              />
            </div>
          </Row>

          <Row
            label={tr('接口类型')}
            below={
              isOpenAi ? (
                <div className="settings-preset-strip" role="group" aria-label={tr('快捷填入常见服务商')}>
                  {LLM_PRESETS.map((p) => {
                    const isHit = activePreset === p;
                    return (
                      <button
                        key={p.label}
                        type="button"
                        className={`settings-preset-pill ${isHit ? 'is-active' : ''}`}
                        title={p.hint}
                        onClick={() =>
                          void patchSelected({
                            name: p.label,
                            baseUrl: p.baseUrl,
                            model: p.model,
                            assistModel: p.assistModel,
                            vision: p.vision,
                          }).catch(() => {})
                        }
                      >
                        <ModelLogo brand={p.brand} size={13} />
                        <span>{p.label}</span>
                      </button>
                    );
                  })}
                </div>
              ) : undefined
            }
          >
            <Segmented
              options={[
                {
                  label: (
                    <span className="settings-seg-opt">
                      <ModelLogo brand="gemini" size={13} />
                      Gemini
                    </span>
                  ),
                  value: 'gemini',
                },
                { label: tr('OpenAI 兼容'), value: 'openai' },
              ]}
              value={selected.provider}
              onChange={(provider) => {
                pingSeqRef.current += 1;
                setPing(null);
                setPinging(null);
                const nextProv = provider as LlmProvider;
                void patchSelected({
                  provider: nextProv,
                  ...(nextProv === 'gemini'
                    ? { model: selected.provider === 'gemini' ? selected.model : 'gemini-pro-latest' }
                    : { baseUrl: selected.baseUrl || 'https://dashscope.aliyuncs.com/compatible-mode/v1' }),
                }).catch(() => {});
              }}
            />
          </Row>

          {isOpenAi && (
            <Row label={tr('接口地址')}>
              <div className="settings-input">
                <DraftInput
                  key={`url-${selected.id}`}
                  value={selected.baseUrl}
                  placeholder="https://.../v1"
                  validate={validateHttpUrl}
                  onSave={(baseUrl) => void patchSelected({ baseUrl }).catch(() => {})}
                />
              </div>
            </Row>
          )}

          <ApiKeyField
            id="ai-key"
            flashId={flashId}
            compact
            resetKey={`profile-key-${selected.id}-${selected.provider}-${selected.baseUrl}`}
            label="API Key"
            source={selected.keySource}
            keyHint={selected.keyHint}
            canClear={selected.hasOwnKey}
            statusLabels={{
              settings: tr('已保存 · …{0}', selected.keyHint),
              shared: tr('复用共享 Key · …{0}', selected.keyHint),
              env: tr('环境变量 · …{0}', selected.keyHint),
              local: tr('本机免填'),
              none: tr('未配置'),
            }}
            placeholder={
              isReady
                ? tr('粘贴新 Key 替换')
                : isOpenAi
                  ? tr('粘贴 API Key（sk-…），Ollama 免填')
                  : tr('粘贴 Gemini API Key（AIza…）')
            }
            saveLabel={tr('验证保存')}
            onSave={saveKey}
            onClear={async () => {
              await patchSelected({ apiKey: null });
              message.info(tr('已清除此配置保存的 Key'));
            }}
          />
        </Group>

        <Group title={tr('模型与思考')}>
          <Row
            id="ai-cardModel"
            flashId={flashId}
            label={tr('默认模型')}
            hint={tr('PPT 创作、提词卡与会议纪要默认使用')}
            below={
              <>
                {modelsError && <p className="hint hint--error">{tr('读取模型列表失败：{0}', modelsError)}</p>}
                {ping && ping.target === `${selected.id}:${selected.model}` && (
                  <p className={`hint ${ping.ok ? 'hint--ok' : 'hint--error'}`}>{ping.text}</p>
                )}
              </>
            }
          >
            {isOpenAi ? (
              <>
                <ModelIdInput
                  key={`model-${selected.id}`}
                  value={selected.model}
                  models={profileModels}
                  placeholder="qwen-vl-max / deepseek-chat"
                  onSave={(model) =>
                    void patchSelected(buildModelSwitchPatch(model))
                      .then(() => {
                        if (model.trim() && model.trim() !== selected.model) {
                          message.warning(tr('已切换到 {0}（注意：切换模型会使已有对话的 Prompt 缓存失效）', model.trim()));
                        }
                      })
                      .catch(() => {})
                  }
                />
                <Button
                  icon={<RiFlashlightLine size={14} />}
                  onClick={() => void testModel(selected.model)}
                  loading={pinging === selected.id}
                  disabled={!isReady}
                >
                  {tr('测试')}
                </Button>
              </>
            ) : (
              <>
                <Select
                  className="settings-select"
                  showSearch={{ optionFilterProp: 'searchText' }}
                  value={selected.model}
                  options={geminiOptions}
                  loading={isReady && modelsLoading}
                  disabled={!isReady}
                  onChange={async (model: string) => {
                    try {
                      await patchSelected(buildModelSwitchPatch(model));
                      setPing(null);
                      message.warning(tr('已切换到 {0}（注意：切换模型会使已有对话的 Prompt 缓存失效）', model));
                    } catch (err) {
                      message.error(cleanError(err));
                    }
                  }}
                  optionLabelProp="value"
                  popupMatchSelectWidth={false}
                />
                <Button
                  icon={<RiFlashlightLine size={14} />}
                  onClick={() => void testModel(selected.model)}
                  loading={pinging === selected.id}
                  disabled={!isReady}
                >
                  {tr('测试')}
                </Button>
              </>
            )}
          </Row>

          <Row
            label={tr('思考强度')}
            hint={tr('控制推理模型的思考深度（Gemini 自动映射 thinkingLevel / thinkingBudget；OpenAI 兼容自动映射 reasoning_effort / thinking_budget，不支持时自动降级），也可直接在对话栏切换')}
          >
            {effortExplicitlyUnsupported ? (
              <span className="agent-mono-value">{tr('该模型不支持手动调节')}</span>
            ) : (
              <Select
                className="settings-select--compact"
                value={displayEffortValue}
                onChange={(val) =>
                  void patchSelected({ thinkingEffort: val as LlmThinkingEffort }).catch(() => {})
                }
                options={allowedEffortOptions.map((o) => ({ value: o.value, label: o.label }))}
              />
            )}
          </Row>
        </Group>

        {/* 3. Collapsible Advanced Options */}
        <section className={`settings-disclosure ${advancedOpen ? 'is-open' : ''}`}>
          <button
            type="button"
            className="settings-disclosure__head"
            aria-expanded={advancedOpen}
            onClick={() => setAdvancedOpen((v) => !v)}
          >
            <span className="settings-disclosure__title">
              <RiArrowRightSLine size={15} className="settings-disclosure__arrow" aria-hidden="true" />
              <span>{tr('高级选项')}</span>
            </span>
            {!advancedOpen && <span className="settings-disclosure__summary">{advancedSummary}</span>}
          </button>

          {advancedOpen && (
            <div className="settings-disclosure__body">
              {isOpenAi && (
                <Row
                  id="ai-vision"
                  flashId={flashId}
                  label={tr('发送页面画面')}
                  hint={tr('多模态模型识图写卡；纯文本模型请关闭')}
                >
                  <Switch
                    checked={selected.vision}
                    onChange={(vision) => void patchSelected({ vision }).catch(() => {})}
                  />
                </Row>
              )}

              <Row id="ai-concurrency" flashId={flashId} label={tr('生成并发数')} hint={tr('同时生成页数，遇到限流时调小')}>
                <InputNumber
                  min={1}
                  max={8}
                  value={settings.concurrency}
                  onChange={updateConcurrency}
                  suffix={countNoun('页', settings.concurrency)}
                  style={{ width: 118 }}
                />
              </Row>
            </div>
          )}
        </section>

        <p className="settings-footnote">
          <RiShieldCheckLine size={14} />{' '}
          {settings.keychainEncrypted === false
            ? isWindowsChrome()
              ? tr('当前系统凭据加密不可用：API Key 仅在本次运行期间保存在内存中，不会明文写入磁盘。')
              : tr('当前系统钥匙串加密不可用：API Key 仅在本次运行期间保存在内存中，不会明文写入磁盘。')
            : isWindowsChrome()
              ? tr('每个 API 配置的 Key 均独立经 Windows 系统凭据加密保存，请求仅发送给对应服务商。')
              : tr('每个 API 配置的 Key 均独立经 macOS 系统钥匙串加密保存，请求仅发送给对应服务商。')}
        </p>
      </div>

      {/* 3. Dedicated LLM Wiki Compiler Model (supports Builtin API profiles & local CLI engines) */}
      <WikiCompilerModelSection
        settings={settings}
        activeProfile={profiles.find((p) => p.id === activeProfileId) ?? profiles[0]}
        hasKey={hasKey}
        onTab={onTab}
        flashId={flashId}
      />

      {/* 4. Asset Library Auto-Tagging Switch */}
      <Group title={tr('PPT 资源库')}>
        <Row
          id="ai-asset-auto-tag"
          flashId={flashId}
          label={tr('资源库入库自动 AI 识别标签与描述')}
          hint={tr('导入图片或 SVG 时在后台静默识别分类、标签与用途摘要，不会覆盖你手动编辑过的字段')}
        >
          <Switch
            checked={settings.assetAutoTag !== false}
            onChange={(checked) =>
              void enqueueSettingsUpdate({ assetAutoTag: checked }).catch((err) => message.error(cleanError(err)))
            }
          />
        </Row>
      </Group>
    </div>
  );
}

function WikiCompilerModelSection({
  settings,
  activeProfile,
  hasKey,
  onTab,
  flashId,
}: {
  settings: SettingsView;
  activeProfile: LlmProfileView;
  hasKey: boolean;
  onTab: (tab: SettingsTab) => void;
  flashId: string | null;
}) {
  const { message } = App.useApp();
  const custom = settings.wikiCompilerModel ?? null;
  const agent = settings.studioAgent;
  const isCustom = Boolean(custom);

  const saveWikiCompilerModel = async (next: WikiCompilerModelSelection | null) => {
    try {
      await enqueueSettingsUpdate({ wikiCompilerModel: next });
    } catch (err) {
      message.error(cleanError(err));
    }
  };

  const buildInitialCustomSelection = (): WikiCompilerModelSelection => {
    if (agent?.engine === 'antigravity-cli' && agent.agyDetected) {
      return {
        engine: 'antigravity-cli',
        ...(agent.agyModel ? { model: agent.agyModel } : {}),
        ...(agent.agyEffort ? { thinkingEffort: agent.agyEffort } : {}),
      };
    }
    if (agent?.engine === 'claude-cli' && agent.claudeDetected) {
      return {
        engine: 'claude-cli',
        ...(agent.claudeModel ? { model: agent.claudeModel } : {}),
      };
    }
    if (agent?.engine === 'codex-cli' && agent.codexDetected) {
      return {
        engine: 'codex-cli',
        ...(agent.codexModel ? { model: agent.codexModel } : {}),
        ...(agent.codexEffort ? { thinkingEffort: agent.codexEffort } : {}),
      };
    }
    return {
      engine: 'builtin',
      profileId: activeProfile.id,
      ...(activeProfile.model ? { model: activeProfile.model } : {}),
      ...(activeProfile.thinkingEffort ? { thinkingEffort: activeProfile.thinkingEffort } : {}),
    };
  };

  const controlledValue: ControlledModelValue | undefined = custom
    ? {
        engine: custom.engine,
        ...(custom.engine === 'builtin' && custom.profileId ? { profileId: custom.profileId } : {}),
        ...(custom.model ? { model: custom.model } : {}),
        ...(custom.thinkingEffort ? { thinkingEffort: custom.thinkingEffort } : {}),
      }
    : undefined;

  const cliReadyHint = useMemo(() => {
    if (!custom) return null;
    if (custom.engine === 'antigravity-cli') {
      return {
        ok: Boolean(agent?.agyDetected),
        text: agent?.agyDetected
          ? tr('已检测到本机 Antigravity CLI，知识库编译将在无工具只读沙盒中执行。')
          : tr('未检测到本机 Antigravity CLI，请前往「创作坊引擎」检查路径或安装。'),
      };
    }
    if (custom.engine === 'claude-cli') {
      return {
        ok: Boolean(agent?.claudeDetected),
        text: agent?.claudeDetected
          ? tr('已检测到本机 Claude Code CLI，知识库编译将在无工具只读沙盒中执行。')
          : tr('未检测到本机 Claude Code CLI，请前往「创作坊引擎」检查路径或安装。'),
      };
    }
    if (custom.engine === 'codex-cli') {
      return {
        ok: Boolean(agent?.codexDetected),
        text: agent?.codexDetected
          ? tr('已检测到本机 Codex CLI，知识库编译将使用只读沙盒与结构化 Schema 输出。')
          : tr('未检测到本机 Codex CLI，请前往「创作坊引擎」检查路径或安装。'),
      };
    }
    const targetProfile =
      (custom.profileId ? settings.llmProfiles?.find((p) => p.id === custom.profileId) : null) ?? activeProfile;
    const isLocal = targetProfile.provider === 'openai' && /^https?:\/\/(localhost|127\.|\[::1\])/i.test(targetProfile.baseUrl || '');
    const keyReady = targetProfile.keySource !== 'none' || isLocal;
    return {
      ok: keyReady,
      text: keyReady
        ? tr('使用「{0}」的 API 通道编译项目知识库（不影响上方默认模型服务）。', targetProfile.name)
        : tr('所选 API 配置「{0}」尚未填写 API Key，请先在上方补充或切换至其他模型。', targetProfile.name),
    };
  }, [uiLocale(), custom, agent, settings.llmProfiles, activeProfile]);

  return (
    <div className="agent-detail">
      <Group title={tr('项目知识库（LLM Wiki）编译')}>
        <Row
          id="ai-wiki-compiler"
          flashId={flashId}
          label={tr('编译模型来源')}
          hint={
            isCustom
              ? tr('用于资料投喂编译、口述笔记入库、会议事实合并与真题去重；支持自由切换任意 API 配置或本机 CLI 模型。')
              : tr('当前跟随默认模型服务（{0} · {1}），用于资料投喂、笔记与会议事实编译。', activeProfile.name, activeProfile.model || tr('未指定'))
          }
        >
          <Segmented
            size="small"
            value={isCustom ? 'custom' : 'default'}
            onChange={(val) => {
              if (val === 'default') {
                void saveWikiCompilerModel(null);
              } else {
                void saveWikiCompilerModel(buildInitialCustomSelection());
              }
            }}
            options={[
              { label: tr('跟随默认服务'), value: 'default' },
              { label: tr('自定义（API / CLI）'), value: 'custom' },
            ]}
          />
        </Row>

        {isCustom && controlledValue && (
          <Row
            label={tr('指定编译模型')}
            hint={cliReadyHint?.text}
            below={
              cliReadyHint && !cliReadyHint.ok && custom?.engine !== 'builtin' ? (
                <div style={{ marginTop: 6 }}>
                  <Button size="small" onClick={() => onTab('agent')}>
                    {tr('前往配置 CLI 引擎')} <RiArrowRightSLine size={14} />
                  </Button>
                </div>
              ) : undefined
            }
          >
            <StudioModelPicker
              studioAgent={settings.studioAgent}
              llmSettings={settings.llm}
              llmModel={settings.model}
              llmProfiles={settings.llmProfiles}
              activeLlmProfileId={settings.activeLlmProfileId}
              hasKey={hasKey}
              controlledValue={controlledValue}
              onControlledChange={(next) => {
                void saveWikiCompilerModel({
                  engine: next.engine,
                  ...(next.engine === 'builtin' && next.profileId ? { profileId: next.profileId } : {}),
                  ...(next.model ? { model: next.model } : {}),
                  ...(next.thinkingEffort
                    ? { thinkingEffort: next.thinkingEffort as WikiChatEffortLevel }
                    : {}),
                });
              }}
              placement="bottomRight"
              variant="hub"
              onOpenSettings={() => onTab('agent')}
            />
          </Row>
        )}
      </Group>
    </div>
  );
}

// ── Studio Agent Engine Tab ─────────────────────────────────────────────────

interface AgentModelPreset {
  id: string;
  label: string;
}

const AGENT_MODEL_PRESETS: Record<'codex' | 'claude' | 'antigravity' | 'gemini' | 'openai', AgentModelPreset[]> = {
  codex: [
    { id: 'gpt-5.4', label: 'GPT-5.4' },
    { id: 'gpt-5.3-codex', label: 'GPT-5.3 Codex' },
    { id: 'gpt-5.2-codex', label: 'GPT-5.2 Codex' },
    { id: 'o3', label: 'o3' },
  ],
  claude: [
    { id: 'sonnet', label: 'Claude Sonnet' },
    { id: 'opus', label: 'Claude Opus' },
    { id: 'haiku', label: 'Claude Haiku' },
    { id: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5' },
    { id: 'claude-opus-4-5', label: 'Claude Opus 4.5' },
  ],
  antigravity: [
    { id: 'gemini-4-neon', label: 'Gemini 4 Neon' },
    { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon' },
    { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen' },
    { id: 'claude-opus-5-5', label: 'Claude Opus 5.5' },
    { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
  ],
  gemini: [
    { id: 'gemini-3.1-pro-preview', label: 'Gemini 3.1 Pro' },
    { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' },
    { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' },
  ],
  openai: [
    { id: 'qwen-plus', label: 'Qwen Plus' },
    { id: 'qwen-max', label: 'Qwen Max' },
    { id: 'deepseek-chat', label: 'DeepSeek Chat' },
    { id: 'deepseek-reasoner', label: 'DeepSeek Reasoner' },
    { id: 'gpt-4o', label: 'GPT-4o' },
  ],
};

function extractCliVersion(detail: string): string | null {
  const m = /\bv?(\d+\.\d+\.\d+(?:[-+._a-z0-9]*)?)\b/i.exec(detail);
  return m ? `v${m[1]}` : null;
}

type EngineCheckState = {
  checking: boolean;
  ok?: boolean;
  detail?: string;
  version?: string | null;
  checkedAt?: number;
};

function StudioAgentTab({
  settings,
  hasKey,
  onTab,
  flashId,
}: {
  settings: SettingsView;
  hasKey: boolean;
  onTab: (tab: SettingsTab) => void;
  flashId: string | null;
}) {
  const { message } = App.useApp();
  const agent = settings.studioAgent ?? {
    engine: 'builtin' as StudioAgentEngine,
    cliBin: '',
    codexModel: '',
    claudeBin: '',
    claudeModel: '',
    agyBin: '',
    agyModel: '',
    agyEffort: '' as AgyEffortLevel,
    claudeDetected: false,
    claudePath: '',
    codexDetected: false,
    codexPath: '',
    agyDetected: false,
    agyPath: '',
  };

  const [selectedEngine, setSelectedEngine] = useState<StudioAgentEngine>(agent.engine);
  const [checks, setChecks] = useState<Partial<Record<StudioAgentEngine, EngineCheckState>>>({});
  const [checkingAll, setCheckingAll] = useState(false);
  const [lastCheckAllAt, setLastCheckAllAt] = useState<number | null>(null);
  const [addingModel, setAddingModel] = useState(false);
  const [newModelInput, setNewModelInput] = useState('');
  const checkSeqRef = useRef<Partial<Record<StudioAgentEngine, number>>>({});
  const liveAgentRef = useRef(agent);
  const prevAgentRef = useRef(agent);
  if (prevAgentRef.current !== agent) {
    const prev = prevAgentRef.current;
    prevAgentRef.current = agent;
    const nextLive = { ...liveAgentRef.current };
    for (const key of ['engine', 'cliBin', 'codexModel', 'codexEffort', 'claudeBin', 'claudeModel', 'agyBin', 'agyModel', 'agyEffort'] as const) {
      if (prev[key] !== agent[key]) {
        (nextLive as Record<string, unknown>)[key] = agent[key];
      }
    }
    liveAgentRef.current = nextLive;
  }

  const activeProvider = settings.llm.provider;
  const activeProfile = useMemo(() => {
    const list = settings.llmProfiles ?? [];
    return (
      list.find((p) => p.id === settings.activeLlmProfileId) ??
      list.find((p) => p.isActive) ??
      list[0]
    );
  }, [settings.activeLlmProfileId, settings.llmProfiles]);
  const activeBuiltinModel = activeProfile?.model || (activeProvider === 'openai' ? settings.llm.model : settings.model);

  const {
    models: liveModelOptions,
    loading: isLoadingSelectedModels,
    refresh: refreshSelectedModels,
  } = useLiveEngineModels({
    engine: selectedEngine,
    provider: activeProvider,
    profileId: selectedEngine === 'builtin' ? activeProfile?.id : undefined,
    studioAgent: agent,
    hasKey: activeProfile ? activeProfile.keySource !== 'none' : hasKey,
  });

  useEffect(() => {
    setAddingModel(false);
    setNewModelInput('');
  }, [selectedEngine]);

  useEffect(() => {
    if (flashId === 'agent-cli-path' && selectedEngine === 'builtin') {
      const targetEngine: StudioAgentEngine = agent.codexDetected
        ? 'codex-cli'
        : agent.claudeDetected
          ? 'claude-cli'
          : agent.agyDetected
            ? 'antigravity-cli'
            : 'codex-cli';
      setSelectedEngine(targetEngine);
    }
  }, [flashId, selectedEngine, agent.codexDetected, agent.claudeDetected, agent.agyDetected]);

  const setAgent = (patch: Partial<NonNullable<SettingsPatch['studioAgent']>>) => {
    liveAgentRef.current = { ...liveAgentRef.current, ...patch };
    void enqueueSettingsUpdate({ studioAgent: patch }).catch((err) => message.error(cleanError(err)));
  };

  const activateEngine = (target: StudioAgentEngine) => {
    setSelectedEngine(target);
    if (target !== agent.engine) {
      setAgent({ engine: target });
    }
  };

  const runCheckFor = useCallback(
    async (target: StudioAgentEngine) => {
      if (target === 'builtin') return;
      const seq = (checkSeqRef.current[target] ?? 0) + 1;
      checkSeqRef.current[target] = seq;
      setChecks((prev) => ({
        ...prev,
        [target]: { ...prev[target], checking: true },
      }));
      try {
        await settingsSaveQueue;
        if (checkSeqRef.current[target] !== seq) return;
        const live = liveAgentRef.current;
        const res = await api.testStudioAgent({
          engine: target,
          cliBin: live.cliBin,
          codexModel: live.codexModel,
          codexEffort: live.codexEffort,
          claudeBin: live.claudeBin,
          claudeModel: live.claudeModel,
          agyBin: live.agyBin,
          agyModel: live.agyModel,
          agyEffort: live.agyEffort,
        });
        if (checkSeqRef.current[target] !== seq) return;
        setChecks((prev) => ({
          ...prev,
          [target]: {
            checking: false,
            ok: res.ok,
            detail: res.detail,
            version: extractCliVersion(res.detail),
            checkedAt: Date.now(),
          },
        }));
        void refreshLiveEngineModels({
          engine: target,
          provider: activeProvider,
          studioAgent: agent,
          hasKey,
          force: true,
        });
      } catch (err) {
        if (checkSeqRef.current[target] !== seq) return;
        setChecks((prev) => ({
          ...prev,
          [target]: {
            checking: false,
            ok: false,
            detail: cleanError(err),
            version: prev[target]?.version ?? null,
            checkedAt: Date.now(),
          },
        }));
      }
    },
    [activeProvider, agent, hasKey],
  );

  const runCheckAll = async () => {
    if (checkingAll) return;
    setCheckingAll(true);
    try {
      await Promise.allSettled([
        runCheckFor('codex-cli'),
        runCheckFor('claude-cli'),
        runCheckFor('antigravity-cli'),
      ]);
      setLastCheckAllAt(Date.now());
    } finally {
      setCheckingAll(false);
    }
  };

  type ProviderMeta = {
    id: StudioAgentEngine;
    name: string;
    icon: ReactNode;
    dotTone: 'ok' | 'warn' | 'err';
    statusSummary: string;
    statusDetail: string;
    version?: string | null;
    protocolBadge: string;
  };

  const providers: ProviderMeta[] = [
    {
      id: 'builtin',
      name: tr('内置 Agent'),
      icon: <RiCpuLine size={16} />,
      dotTone: hasKey ? 'ok' : 'warn',
      statusSummary: hasKey
        ? tr('已就绪 · {0}{1}{2}', (settings.llmProfiles?.length ?? 1) > 1 ? (tr('{0} 个 API 配置 ·', settings.llmProfiles!.length) + ' ') : '', activeProviderLabel(settings), activeBuiltinModel ? ` · ${activeBuiltinModel}` : '')
        : tr('未配置 API Key · 请先在「模型服务」填写'),
      statusDetail: hasKey
        ? tr('复用「模型服务」中的 API 配置（当前默认：{0}），支持原生 Tool-Calling、思考强度与 Prompt 缓存。', activeProviderLabel(settings))
        : tr('尚未配置可用 API Key，前往「模型服务」添加或填写 API 配置后即可使用内置 Agent。'),
      protocolBadge: tr('API 运行时'),
    },
    {
      id: 'codex-cli',
      name: 'Codex',
      icon: <ModelLogo brand="openai" size={16} />,
      dotTone:
        checks['codex-cli']?.ok === true
          ? 'ok'
          : checks['codex-cli']?.ok === false
            ? 'err'
            : agent.codexDetected
              ? 'ok'
              : 'err',
      statusSummary: checks['codex-cli']?.checking
        ? tr('正在检查连接…')
        : checks['codex-cli']?.detail
          ? checks['codex-cli']!.detail!
          : agent.codexDetected
            ? tr('已检测到 · {0}', agent.codexPath)
            : tr('未检测 · 本机未在 PATH 中找到 codex'),
      statusDetail:
        checks['codex-cli']?.detail ??
        (agent.codexDetected
          ? tr('已检测到可执行文件 {0}，直接复用本机 codex login 登录态。', agent.codexPath)
          : tr('未在默认路径找到 codex，请先安装 Codex CLI 或在下方指定绝对路径。')),
      version: checks['codex-cli']?.version ?? null,
      protocolBadge: 'Codex CLI',
    },
    {
      id: 'claude-cli',
      name: 'Claude',
      icon: <ModelLogo brand="claude" size={16} />,
      dotTone:
        checks['claude-cli']?.ok === true
          ? 'ok'
          : checks['claude-cli']?.ok === false
            ? 'err'
            : agent.claudeDetected
              ? 'ok'
              : 'err',
      statusSummary: checks['claude-cli']?.checking
        ? tr('正在检查连接…')
        : checks['claude-cli']?.detail
          ? checks['claude-cli']!.detail!
          : agent.claudeDetected
            ? tr('已检测到 · {0}', agent.claudePath)
            : tr('未检测 · 本机未在 PATH 中找到 claude'),
      statusDetail:
        checks['claude-cli']?.detail ??
        (agent.claudeDetected
          ? tr('已检测到可执行文件 {0}，直接复用本机 claude auth login 登录态。', agent.claudePath)
          : tr('未在默认路径找到 claude，请先安装 Claude Code CLI 或在下方指定绝对路径。')),
      version: checks['claude-cli']?.version ?? null,
      protocolBadge: 'Claude Code CLI',
    },
    {
      id: 'antigravity-cli',
      name: 'Antigravity',
      icon: <ModelLogo brand="antigravity" size={16} />,
      dotTone:
        checks['antigravity-cli']?.ok === true
          ? 'ok'
          : checks['antigravity-cli']?.ok === false
            ? 'err'
            : agent.agyDetected
              ? 'ok'
              : 'err',
      statusSummary: checks['antigravity-cli']?.checking
        ? tr('正在检查连接…')
        : checks['antigravity-cli']?.detail
          ? checks['antigravity-cli']!.detail!
          : agent.agyDetected
            ? tr('已检测到 · {0}', agent.agyPath)
            : tr('未检测 · 本机未在 PATH 中找到 agy'),
      statusDetail:
        checks['antigravity-cli']?.detail ??
        (agent.agyDetected
          ? tr('已检测到可执行文件 {0}，通过官方 ACP 协议（agy acp --process-per-session --sandbox）安全接入。', agent.agyPath)
          : tr('未在默认路径找到 agy，请先安装 Antigravity CLI 并执行 agy login / agy acp --login，或在下方指定路径。')),
      version: checks['antigravity-cli']?.version ?? null,
      protocolBadge: 'ACP v1',
    },
  ];

  const currentProvider = providers.find((p) => p.id === selectedEngine) ?? providers[0];
  const currentCheck = checks[selectedEngine];

  // ── Model catalog & toggle helpers for the selected engine ────────────────
  const favBucket: 'codex' | 'claude' | 'antigravity' | 'gemini' | 'openai' =
    selectedEngine === 'codex-cli'
      ? 'codex'
      : selectedEngine === 'claude-cli'
        ? 'claude'
        : selectedEngine === 'antigravity-cli'
          ? 'antigravity'
          : activeProvider === 'openai'
            ? 'openai'
            : 'gemini';

  const savedFavorites: string[] = useMemo(() => {
    if (selectedEngine === 'builtin' && activeProfile) {
      const scoped = agent.favoriteModels?.profiles?.[activeProfile.id];
      if (scoped !== undefined) return scoped;
      const firstOfProvider = (settings.llmProfiles ?? []).find((p) => p.provider === activeProfile.provider);
      if (firstOfProvider?.id === activeProfile.id) {
        return agent.favoriteModels?.[favBucket] ?? [];
      }
      return [];
    }
    return agent.favoriteModels?.[favBucket] ?? [];
  }, [activeProfile, agent.favoriteModels, favBucket, selectedEngine, settings.llmProfiles]);

  const selectedDefaultModel =
    selectedEngine === 'codex-cli'
      ? (agent.codexModel ?? '')
      : selectedEngine === 'claude-cli'
        ? (agent.claudeModel ?? '')
        : selectedEngine === 'antigravity-cli'
          ? (agent.agyModel ?? '')
          : activeBuiltinModel;

  const hasLiveModels = liveModelOptions.length > 0;

  const basePresets: AgentModelPreset[] = useMemo(
    () =>
      liveModelOptions.length > 0
        ? liveModelOptions.map((m) => ({ id: m.id, label: m.displayName || m.id }))
        : AGENT_MODEL_PRESETS[favBucket],
    [favBucket, liveModelOptions],
  );

  const presetIdSet = useMemo(() => new Set(basePresets.map((p) => p.id)), [basePresets]);

  const displayedModels: Array<{ id: string; label: string; isCustom: boolean }> = useMemo(() => {
    const list: Array<{ id: string; label: string; isCustom: boolean }> = [];
    const seen = new Set<string>();
    for (const p of basePresets) {
      if (seen.has(p.id)) continue;
      seen.add(p.id);
      list.push({ id: p.id, label: p.label, isCustom: false });
    }
    for (const id of savedFavorites) {
      if (!id || seen.has(id)) continue;
      seen.add(id);
      list.push({ id, label: id, isCustom: true });
    }
    if (selectedDefaultModel && !seen.has(selectedDefaultModel)) {
      seen.add(selectedDefaultModel);
      list.push({ id: selectedDefaultModel, label: selectedDefaultModel, isCustom: !presetIdSet.has(selectedDefaultModel) });
    }
    return list;
  }, [basePresets, presetIdSet, savedFavorites, selectedDefaultModel]);

  const saveFavorites = (nextList: string[]) => {
    const cleaned = Array.from(new Set(nextList.map((s) => s.trim()).filter(Boolean)));
    if (selectedEngine === 'builtin' && activeProfile) {
      setAgent({ favoriteModels: { profiles: { [activeProfile.id]: cleaned } } });
      return;
    }
    setAgent({ favoriteModels: { [favBucket]: cleaned } });
  };

  const agyEffortMeta = useMemo(
    () =>
      selectedEngine === 'antigravity-cli'
        ? resolveAgyEffortOptions(liveModelOptions, agent.agyModel ?? '')
        : null,
    [uiLocale(), agent.agyModel, liveModelOptions, selectedEngine],
  );

  const codexEffortMeta = useMemo(
    () =>
      selectedEngine === 'codex-cli'
        ? resolveCodexEffortOptions(liveModelOptions, agent.codexModel ?? '')
        : null,
    [uiLocale(), agent.codexModel, liveModelOptions, selectedEngine],
  );

  const setDefaultModelForSelected = (modelId: string) => {
    if (selectedEngine === 'codex-cli') {
      const nextMeta = resolveCodexEffortOptions(liveModelOptions, modelId);
      const curEffort = agent.codexEffort ?? '';
      const resetEffort = curEffort && !nextMeta.isValid(curEffort) ? { codexEffort: '' as CodexEffortLevel } : {};
      setAgent({ codexModel: modelId, ...resetEffort });
    } else if (selectedEngine === 'claude-cli') {
      setAgent({ claudeModel: modelId });
    } else if (selectedEngine === 'antigravity-cli') {
      const nextMeta = resolveAgyEffortOptions(liveModelOptions, modelId);
      const curEffort = agent.agyEffort ?? '';
      const resetEffort = curEffort && !nextMeta.isValid(curEffort) ? { agyEffort: '' as AgyEffortLevel } : {};
      setAgent({ agyModel: modelId, ...resetEffort });
    } else if (activeProfile) {
      const nextOpt = liveModelOptions.find((m) => m.id === modelId);
      const curEffort = activeProfile.thinkingEffort ?? '';
      const shouldClearEffort =
        Boolean(curEffort) &&
        Array.isArray(nextOpt?.efforts) &&
        !nextOpt.efforts.includes(curEffort);
      void enqueueSettingsUpdate({
        upsertLlmProfile: {
          id: activeProfile.id,
          model: modelId,
          ...(shouldClearEffort ? { thinkingEffort: '' as LlmThinkingEffort } : {}),
          activate: true,
        },
      }).catch((err) => message.error(cleanError(err)));
    } else if (activeProvider === 'openai') {
      void enqueueSettingsUpdate({ llm: { model: modelId } }).catch((err) => message.error(cleanError(err)));
    } else {
      void enqueueSettingsUpdate({ model: modelId }).catch((err) => message.error(cleanError(err)));
    }
  };

  const handleAddCustomModel = () => {
    const trimmed = newModelInput.trim();
    if (!trimmed) return;
    saveFavorites([...savedFavorites, trimmed]);
    setNewModelInput('');
    setAddingModel(false);
    message.success(tr('已添加并启用模型 {0}', trimmed));
  };

  const lastCheckLabel = checkingAll
    ? tr('正在检查…')
    : lastCheckAllAt
      ? tr('已检查 · {0}', new Date(lastCheckAllAt).toLocaleTimeString(uiLocale(), { hour: '2-digit', minute: '2-digit' }))
      : tr('检查全部');

  return (
    <div className="settings-canvas agent-settings">
      {/* 1. Master Roster Card — Provider List */}
      <section className="settings-group" id="agent-engine" data-setting-id="agent-engine">
        <div className="agent-section-head">
          <h2>{tr('执行引擎')}</h2>
          <button
            type="button"
            className="agent-refresh-btn"
            onClick={() => void runCheckAll()}
            disabled={checkingAll}
          >
            <RiRefreshLine size={13} className={checkingAll ? 'is-spinning' : undefined} />
            <span>{lastCheckLabel}</span>
          </button>
        </div>

        <div className={`settings-group__body agent-provider-list ${flashId === 'agent-engine' ? 'is-flash' : ''}`}>
          {providers.map((p) => {
            const isSelected = selectedEngine === p.id;
            const isActive = agent.engine === p.id;
            return (
              <div
                key={p.id}
                role="button"
                tabIndex={0}
                className={`agent-provider-row ${isSelected ? 'is-selected' : ''}`}
                onClick={() => setSelectedEngine(p.id)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    setSelectedEngine(p.id);
                  }
                }}
              >
                <span className="agent-provider-row__icon" aria-hidden="true">
                  {p.icon}
                </span>

                <div className="agent-provider-row__meta">
                  <div className="agent-provider-row__title">
                    <span className="agent-provider-row__name">{p.name}</span>
                    {p.version && <span className="agent-provider-row__ver">{p.version}</span>}
                    {isActive && <span className="agent-provider-row__badge">{tr('默认')}</span>}
                  </div>
                  <div className="agent-provider-row__status">
                    <span className={`agent-status-dot agent-status-dot--${p.dotTone}`} />
                    <span className="agent-provider-row__status-text">{p.statusSummary}</span>
                  </div>
                </div>

                <div
                  className="agent-provider-row__toggle"
                  onClick={(e) => e.stopPropagation()}
                  onKeyDown={(e) => e.stopPropagation()}
                >
                  <Tooltip title={isActive ? tr('当前默认引擎，开启其他引擎即可切换') : tr('切换为 {0}', p.name)}>
                    <Switch
                      checked={isActive}
                      onChange={(checked) => {
                        if (checked) {
                          activateEngine(p.id);
                        } else if (p.id !== 'builtin') {
                          activateEngine('builtin');
                        }
                      }}
                    />
                  </Tooltip>
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* 2. Detail Panel for Selected Engine */}
      <div className="agent-detail">
        {/* Identity Header */}
        <div className="agent-detail-head">
          <div className="agent-detail-head__left">
            <span className="agent-detail-head__icon" aria-hidden="true">
              {currentProvider.icon}
            </span>
            <h3>{currentProvider.name}</h3>
            {agent.engine === selectedEngine && (
              <span className="agent-detail-head__active-pill">{tr('当前默认')}</span>
            )}
          </div>
          <div className="agent-detail-head__right">
            <span className="agent-detail-head__ver">
              {currentProvider.version ?? currentProvider.protocolBadge}
            </span>
          </div>
        </div>

        {/* Status Summary Block */}
        <div className="agent-detail-status">
          <div className="agent-detail-status__info">
            <div className="agent-detail-status__label">{tr('状态')}</div>
            <p className={`agent-detail-status__text agent-detail-status__text--${currentProvider.dotTone}`}>
              <span className={`agent-status-dot agent-status-dot--${currentProvider.dotTone}`} />
              <span>{currentProvider.statusDetail}</span>
            </p>
          </div>
          <div className="agent-detail-status__actions">
            {selectedEngine !== 'builtin' ? (
              <Button
                size="small"
                icon={<RiFlashlightLine size={13} />}
                loading={Boolean(currentCheck?.checking)}
                onClick={() => void runCheckFor(selectedEngine)}
              >
                {tr('检查连接')}
              </Button>
            ) : (
              <Button size="small" onClick={() => onTab('ai')}>
                {tr('前往模型服务')}
              </Button>
            )}
            {agent.engine !== selectedEngine && (
              <Button size="small" type="primary" onClick={() => activateEngine(selectedEngine)}>
                {tr('设为默认')}
              </Button>
            )}
          </div>
        </div>

        {/* Runtime / Configuration Section */}
        <section className="settings-group">
          <h2>{tr('运行环境')}</h2>
          <div className="settings-group__body">
            {selectedEngine === 'builtin' && (
              <>
                <Row
                  label={tr('当前模型服务')}
                  hint={
                    hasKey
                      ? tr('已连接 {0}，请求经由内置 Tool-Calling Agent 调度', activeProviderLabel(settings))
                      : tr('尚未配置可用 API Key，请前往「模型服务」填写后使用')
                  }
                >
                  <Button size="small" onClick={() => onTab('ai')}>
                    {tr('模型服务设置')} <RiArrowRightSLine size={14} />
                  </Button>
                </Row>
                <Row
                  label={tr('当前默认模型')}
                  hint={tr('内置 Agent 复用「模型服务」中配置的默认模型，也可在下方的常用模型列表中一键切换')}
                >
                  <span className="agent-mono-value">{activeBuiltinModel || tr('未指定')}</span>
                </Row>
              </>
            )}

            {selectedEngine === 'codex-cli' && (
              <>
                <Row
                  id="agent-cli-path"
                  flashId={flashId}
                  label={tr('可执行文件路径')}
                  hint={
                    agent.codexDetected
                      ? tr('自定义 codex 路径，留空自动选择（已检测：{0}）', agent.codexPath)
                      : tr('自定义 codex 绝对路径，留空自动从本机 PATH 查找')
                  }
                >
                  <div className="settings-input">
                    <DraftInput
                      value={agent.cliBin}
                      placeholder={tr('自动')}
                      onSave={(cliBin) => setAgent({ cliBin })}
                    />
                  </div>
                </Row>
                <Row
                  label={tr('默认模型')}
                  hint={tr('留空使用本机 Codex 默认模型；也可在下方模型列表中点击「设为默认」')}
                >
                  <div className="settings-input">
                    <DraftInput
                      value={agent.codexModel ?? ''}
                      placeholder={tr('自动（跟随 Codex 默认）')}
                      onSave={(codexModel) => {
                        const nextMeta = resolveCodexEffortOptions(liveModelOptions, codexModel);
                        const curEffort = agent.codexEffort ?? '';
                        const resetEffort =
                          curEffort && !nextMeta.isValid(curEffort) ? { codexEffort: '' as CodexEffortLevel } : {};
                        setAgent({ codexModel, ...resetEffort });
                      }}
                    />
                  </div>
                </Row>
                <Row
                  label={tr('思考强度')}
                  hint={tr('同步当前 Codex 模型支持的推理深度（通过 -c model_reasoning_effort 传入），也可直接在对话栏切换')}
                >
                  {codexEffortMeta?.supported === false ? (
                    <span className="agent-mono-value">{tr('自动（模型内置调度）')}</span>
                  ) : (
                    <Select
                      className="settings-select--compact"
                      value={
                        codexEffortMeta && codexEffortMeta.isValid(agent.codexEffort ?? '')
                          ? (agent.codexEffort ?? '')
                          : ''
                      }
                      onChange={(val) => setAgent({ codexEffort: val as CodexEffortLevel })}
                      options={(codexEffortMeta?.options ?? []).map((o) => ({ value: o.value, label: o.label }))}
                    />
                  )}
                </Row>
              </>
            )}

            {selectedEngine === 'claude-cli' && (
              <>
                <Row
                  id="agent-cli-path"
                  flashId={flashId}
                  label={tr('可执行文件路径')}
                  hint={
                    agent.claudeDetected
                      ? tr('自定义 claude 路径，留空自动选择（已检测：{0}）', agent.claudePath)
                      : tr('自定义 claude 绝对路径，留空自动从本机 PATH 查找')
                  }
                >
                  <div className="settings-input">
                    <DraftInput
                      value={agent.claudeBin ?? ''}
                      placeholder={tr('自动')}
                      onSave={(claudeBin) => setAgent({ claudeBin })}
                    />
                  </div>
                </Row>
                <Row
                  label={tr('默认模型')}
                  hint={tr('留空使用本机 Claude Code 默认模型；也可填写别名或完整模型名（如 sonnet、opus）')}
                >
                  <div className="settings-input">
                    <DraftInput
                      value={agent.claudeModel ?? ''}
                      placeholder={tr('自动（跟随 Claude 默认）')}
                      onSave={(claudeModel) => setAgent({ claudeModel })}
                    />
                  </div>
                </Row>
              </>
            )}

            {selectedEngine === 'antigravity-cli' && (
              <>
                <Row
                  id="agent-cli-path"
                  flashId={flashId}
                  label={tr('agy 路径')}
                  hint={
                    agent.agyDetected
                      ? tr('已检测到 {0}。留空自动选择，Windows 也可填写安装目录。', agent.agyPath)
                      : tr('填写 agy 可执行文件的完整路径，Windows 也可填写安装目录。留空自动查找。')
                  }
                >
                  <div className="settings-input">
                    <DraftInput
                      value={agent.agyBin ?? ''}
                      placeholder={tr('自动')}
                      onSave={(agyBin) => setAgent({ agyBin })}
                    />
                  </div>
                </Row>
                <Row
                  label={tr('默认模型')}
                  hint={tr('留空使用本机 agy 默认模型；也可在下方实时模型列表中点击「设为默认」')}
                >
                  <div className="settings-input">
                    <DraftInput
                      value={agent.agyModel ?? ''}
                      placeholder={tr('自动（跟随 Antigravity 默认）')}
                      onSave={(agyModel) => setAgent({ agyModel })}
                    />
                  </div>
                </Row>
                <Row
                  label={tr('思考深度')}
                  hint={
                    agyEffortMeta?.supported === false
                      ? tr('当前选中的模型自动调度思考深度，不开放手动档位')
                      : tr('已按当前模型实时同步可用思考档位，也可直接在对话栏切换')
                  }
                >
                  {agyEffortMeta?.supported === false ? (
                    <span className="agent-mono-value">{tr('自动（模型内置调度）')}</span>
                  ) : (
                    <Select
                      className="settings-select--compact"
                      value={
                        agyEffortMeta && agyEffortMeta.isValid(agent.agyEffort ?? '')
                          ? (agent.agyEffort ?? '')
                          : ''
                      }
                      onChange={(val) => setAgent({ agyEffort: val as AgyEffortLevel })}
                      options={(agyEffortMeta?.options ?? []).map((o) => ({ value: o.value, label: o.label }))}
                    />
                  )}
                </Row>
                <Row
                  label={tr('安全边界')}
                  hint={tr('启用 --sandbox、--process-per-session、--include-default-customizations=false 并锁定 default 审批模式；批量生页自动串行限流（受本机 agy 全局 permissions 规则影响）')}
                >
                  <span className="agent-mono-value">{tr('ACP v1 · 沙箱串行')}</span>
                </Row>
              </>
            )}
          </div>
        </section>

        {/* Models Toggle List Section */}
        <section className="settings-group">
          <div className="agent-models-header">
            <div className="agent-models-header__top">
              <h2>{tr('模型')}</h2>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                {selectedEngine !== 'claude-cli' && (
                  <button
                    type="button"
                    className="agent-refresh-btn"
                    onClick={() => void refreshSelectedModels()}
                    disabled={isLoadingSelectedModels}
                    title={tr('从本机 CLI / 接口重新拉取最新可用模型')}
                  >
                    <RiRefreshLine size={13} className={isLoadingSelectedModels ? 'is-spinning' : undefined} />
                    <span>{isLoadingSelectedModels ? tr('读取中…') : tr('刷新列表')}</span>
                  </button>
                )}
                <button
                  type="button"
                  className="agent-add-model-btn"
                  onClick={() => setAddingModel((v) => !v)}
                >
                  <RiAddLine size={13} />
                  <span>{tr('添加模型')}</span>
                </button>
              </div>
            </div>
            <p className="agent-models-header__desc">
              {tr('以下全部模型默认可直接在首页与对话栏的模型选择器中切换；也可在此添加自定义模型或指定默认模型。')}
            </p>
            <div className="agent-models-toolbar">
              <span className="agent-models-toolbar__count">
                {hasLiveModels ? (tr('本机实时同步 ·') + ' ') : isLoadingSelectedModels ? (tr('正在读取实时模型 ·') + ' ') : (tr('默认列表 ·') + ' ')}
                {tr('共 {0} 个模型', displayedModels.length)}
              </span>
            </div>
          </div>

          {addingModel && (
            <div className="agent-model-add-bar">
              <Input
                size="small"
                autoFocus
                placeholder={tr('输入自定义模型 ID，回车添加')}
                value={newModelInput}
                onChange={(e) => setNewModelInput(e.target.value)}
                onPressEnter={(e) => {
                  if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                  handleAddCustomModel();
                }}
              />
              <Button size="small" type="primary" disabled={!newModelInput.trim()} onClick={handleAddCustomModel}>
                {tr('添加')}
              </Button>
              <Button
                size="small"
                onClick={() => {
                  setAddingModel(false);
                  setNewModelInput('');
                }}
              >
                {tr('取消')}
              </Button>
            </div>
          )}

          <div className="settings-group__body agent-model-list">
            {displayedModels.map((m) => {
              const isDefault = selectedDefaultModel === m.id;
              return (
                <div key={m.id} className="agent-model-row">
                  <div className="agent-model-row__left">
                    <span className="agent-model-row__icon" aria-hidden="true">
                      <ModelLogo
                        modelId={m.id}
                        engine={selectedEngine}
                        provider={activeProvider}
                        size={15}
                      />
                    </span>
                    <span className="agent-model-row__label">{m.label}</span>
                    {m.label !== m.id && <span className="agent-model-row__slug">{m.id}</span>}
                  </div>

                  <div className="agent-model-row__right">
                    {isDefault ? (
                      <span className="agent-model-row__default-pill">{tr('默认')}</span>
                    ) : (
                      <button
                        type="button"
                        className="agent-model-row__set-default"
                        onClick={() => setDefaultModelForSelected(m.id)}
                      >
                        {tr('设为默认')}
                      </button>
                    )}

                    {m.isCustom && (
                      <button
                        type="button"
                        className="agent-model-row__remove"
                        aria-label={tr('移除 {0}', m.id)}
                        title={tr('移除自定义模型')}
                        onClick={() => {
                          saveFavorites(savedFavorites.filter((id) => id !== m.id));
                          if (isDefault && selectedEngine !== 'builtin') {
                            setDefaultModelForSelected('');
                          }
                        }}
                      >
                        <RiCloseLine size={14} />
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      </div>

      {/* 3. Independent Script Assistant Model (separated from PPT deck model) */}
      <StudioScriptModelSection
        settings={settings}
        activeProfile={activeProfile}
        hasKey={hasKey}
        onTab={onTab}
        flashId={flashId}
      />
    </div>
  );
}

function StudioScriptModelSection({
  settings,
  activeProfile,
  hasKey,
  onTab,
  flashId,
}: {
  settings: SettingsView;
  activeProfile?: LlmProfileView;
  hasKey: boolean;
  onTab: (tab: SettingsTab) => void;
  flashId: string | null;
}) {
  const { message } = App.useApp();
  const agent = settings.studioAgent;
  const custom = agent?.scriptModel ?? null;
  const isCustom = Boolean(custom);

  const channelCtx = useMemo(
    () => ({
      studioAgent: agent,
      llmSettings: settings.llm,
      llmModel: settings.model,
      llmProfiles: settings.llmProfiles,
      activeLlmProfileId: settings.activeLlmProfileId,
      fallbackHasKey: hasKey,
    }),
    [agent, settings.llm, settings.model, settings.llmProfiles, settings.activeLlmProfileId, hasKey],
  );

  const deckSummary = useMemo(() => formatDeckModelSummary(channelCtx), [uiLocale(), channelCtx]);

  const saveScriptModel = async (next: StudioScriptModelSelection | null) => {
    try {
      await enqueueSettingsUpdate({ studioAgent: { scriptModel: next } });
    } catch (err) {
      message.error(cleanError(err));
    }
  };

  const controlledValue: ControlledModelValue | undefined = custom
    ? {
        engine: custom.engine,
        ...(custom.engine === 'builtin' && custom.profileId ? { profileId: custom.profileId } : {}),
        ...(custom.model ? { model: custom.model } : {}),
        ...(custom.thinkingEffort ? { thinkingEffort: custom.thinkingEffort } : {}),
      }
    : undefined;

  const readyHint = useMemo(() => {
    if (!custom) return null;
    if (custom.engine === 'antigravity-cli') {
      return {
        ok: Boolean(agent?.agyDetected),
        text: agent?.agyDetected
          ? tr('已检测到本机 Antigravity CLI，讲稿助手与口播稿生成将使用该模型执行（不影响 PPT 页面模型）。')
          : tr('未检测到本机 Antigravity CLI，请在上方检查 agy 路径或安装 Antigravity CLI。'),
      };
    }
    if (custom.engine === 'claude-cli') {
      return {
        ok: Boolean(agent?.claudeDetected),
        text: agent?.claudeDetected
          ? tr('已检测到本机 Claude Code CLI，讲稿助手与口播稿生成将使用该模型执行（不影响 PPT 页面模型）。')
          : tr('未检测到本机 Claude Code CLI，请在上方检查 claude 路径或安装 Claude Code CLI。'),
      };
    }
    if (custom.engine === 'codex-cli') {
      return {
        ok: Boolean(agent?.codexDetected),
        text: agent?.codexDetected
          ? tr('已检测到本机 Codex CLI，讲稿助手与口播稿生成将使用该模型执行（不影响 PPT 页面模型）。')
          : tr('未检测到本机 Codex CLI，请在上方检查 codex 路径或安装 Codex CLI。'),
      };
    }
    const targetProfile =
      (custom.profileId ? settings.llmProfiles?.find((p) => p.id === custom.profileId) : null) ?? activeProfile;
    const isLocal =
      targetProfile?.provider === 'openai' &&
      /^https?:\/\/(localhost|127\.|\[::1\])/i.test(targetProfile.baseUrl || '');
    const keyReady = targetProfile ? targetProfile.keySource !== 'none' || isLocal : hasKey;
    const profileName = targetProfile?.name || activeProviderLabel(settings);
    return {
      ok: keyReady,
      text: keyReady
        ? tr('使用「{0}」API 通道执行讲稿撰写与润色（不影响 PPT 页面模型与全局默认服务）。', profileName)
        : tr('所选 API 配置「{0}」尚未填写 API Key，请前往「模型服务」补充或切换其他模型。', profileName),
    };
  }, [uiLocale(), custom, agent, settings, activeProfile, hasKey]);

  return (
    <div className="agent-detail">
      <Group title={tr('讲稿助手模型')}>
        <Row
          id="agent-script-model"
          flashId={flashId}
          label={tr('讲稿模型来源')}
          hint={
            isCustom
              ? tr('用于 Studio「讲稿」标签页、口播稿批量/单页生成与文稿工作台「讲稿助手」，与 PPT 页面模型分开记忆。')
              : tr('当前跟随 PPT 页面模型（{0}）；在「讲稿」标签页切换模型时会自动转为独立记忆。', deckSummary)
          }
        >
          <Segmented
            size="small"
            value={isCustom ? 'custom' : 'default'}
            onChange={(val) => {
              if (val === 'default') {
                void saveScriptModel(null);
              } else {
                void saveScriptModel(deriveDefaultDeckModelSelection(channelCtx));
              }
            }}
            options={[
              { label: tr('跟随 PPT 页面模型'), value: 'default' },
              { label: tr('单独指定模型'), value: 'custom' },
            ]}
          />
        </Row>

        {isCustom && controlledValue && (
          <Row
            label={tr('指定讲稿模型')}
            hint={readyHint?.text}
            below={
              readyHint && !readyHint.ok && custom?.engine === 'builtin' ? (
                <div style={{ marginTop: 6 }}>
                  <Button size="small" onClick={() => onTab('ai')}>
                    {tr('前往配置模型服务')} <RiArrowRightSLine size={14} />
                  </Button>
                </div>
              ) : undefined
            }
          >
            <StudioModelPicker
              studioAgent={settings.studioAgent}
              llmSettings={settings.llm}
              llmModel={settings.model}
              llmProfiles={settings.llmProfiles}
              activeLlmProfileId={settings.activeLlmProfileId}
              hasKey={hasKey}
              controlledValue={controlledValue}
              scopeLabel={tr('讲稿模型')}
              onControlledChange={(next) => {
                void saveScriptModel({
                  engine: next.engine,
                  ...(next.engine === 'builtin' && next.profileId ? { profileId: next.profileId } : {}),
                  ...(next.model ? { model: next.model } : {}),
                  ...(next.thinkingEffort
                    ? { thinkingEffort: next.thinkingEffort as WikiChatEffortLevel }
                    : {}),
                });
              }}
              placement="bottomRight"
              variant="hub"
              onOpenSettings={() => onTab('ai')}
            />
          </Row>
        )}
      </Group>
    </div>
  );
}

// ── Image Generation Tab ────────────────────────────────────────────────────

const IMAGE_GEN_PRESETS: { label: string; baseUrl: string; model: string; hint: string }[] = [
  {
    get label() { return tr('阿里云百炼 · 万相'); },
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'wanx2.1-t2i-turbo',
    get hint() { return tr('国内直连；异步万相生图并自动居中裁切适配画布槽位'); },
  },
  {
    get label() { return tr('阿里云百炼 · 通义图像'); },
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'qwen-image',
    get hint() { return tr('国内直连；通义多模态生图接口'); },
  },
  {
    label: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-image-1',
    get hint() { return tr('标准 OpenAI /images/generations 接口'); },
  },
  {
    get label() { return tr('硅基流动'); },
    baseUrl: 'https://api.siliconflow.cn/v1',
    model: 'Kwai-Kolors/Kolors',
    get hint() { return tr('国内直连；兼容 /images/generations 的生图模型'); },
  },
];

function ImageGenTab({ settings, flashId }: { settings: SettingsView; flashId: string | null }) {
  const { message } = App.useApp();
  const img = settings.imageGen;
  const [testing, setTesting] = useState(false);
  const [checkResult, setCheckResult] = useState<{ ok: boolean; text: string } | null>(null);
  const checkSeqRef = useRef(0);

  const setImg = async (patch: Partial<ImageGenSettings> & { apiKey?: string | null }) => {
    try {
      await enqueueSettingsUpdate({ imageGen: patch });
    } catch (err) {
      message.error(cleanError(err));
      throw err;
    }
  };

  const runCheck = async (overrideKey?: string) => {
    const seq = ++checkSeqRef.current;
    setTesting(true);
    setCheckResult(null);
    let stage: 'check' | 'save' = 'check';
    try {
      await settingsSaveQueue;
      if (seq !== checkSeqRef.current) return;
      const res = await api.testImageGen(overrideKey ? { apiKey: overrideKey } : undefined);
      if (seq !== checkSeqRef.current) return;
      setCheckResult({ ok: res.ok, text: res.detail });
      if (overrideKey) {
        if (!res.ok) {
          throw new Error(res.detail);
        }
        stage = 'save';
        await enqueueSettingsUpdate({ imageGen: { apiKey: overrideKey } });
        message.success(tr('配图服务 API Key 已保存'));
      }
    } catch (err) {
      if (seq !== checkSeqRef.current) return;
      const errMsg = cleanError(err);
      setCheckResult({ ok: false, text: errMsg });
      if (overrideKey) {
        message.error(stage === 'save' ? tr('保存失败：{0}', errMsg) : tr('检测未通过：{0}', errMsg));
        throw err;
      }
    } finally {
      if (seq === checkSeqRef.current) setTesting(false);
    }
  };

  const preset = IMAGE_GEN_PRESETS.find((p) => p.baseUrl === img.openaiBaseUrl && p.model === img.openaiModel);

  return (
    <div className="settings-canvas">
      <Group title={tr('AI 配图生成（PPT 创作坊）')}>
        <Row
          id="image-provider"
          flashId={flashId}
          label={tr('生图通道')}
          hint={tr('用于填充 PPT 创作坊里的插画槽位；真实产品截图槽位始终保留给你手动上传')}
          below={checkResult && <p className={`hint ${checkResult.ok ? 'hint--ok' : 'hint--error'}`}>{checkResult.text}</p>}
        >
          <Segmented
            options={[
              { label: img.codexDetected ? tr('本机 Codex') : 'Codex CLI', value: 'codex' },
              { label: tr('Gemini 生图'), value: 'gemini' },
              { label: tr('百炼 / OpenAI'), value: 'openai' },
              { label: tr('仅本地上传'), value: 'off' },
            ]}
            value={img.provider}
            onChange={(provider) => {
              checkSeqRef.current += 1;
              setTesting(false);
              setCheckResult(null);
              void setImg({ provider: provider as ImageGenProvider }).catch(() => {});
            }}
          />
          {img.provider !== 'off' && (
            <Button icon={<RiFlashlightLine size={14} />} onClick={() => void runCheck()} loading={testing}>
              {tr('检查通道')}
            </Button>
          )}
        </Row>

        {img.provider === 'codex' && (
          <Row
            id="image-endpoint"
            flashId={flashId}
            label={tr('Codex CLI 路径')}
            hint={
              img.codexDetected
                ? tr('已自动检测到：{0}（自动附带当前 PPT 风格参考图并居中裁切）', img.codexPath)
                : tr('未在默认路径找到 codex，可手动填写可执行文件绝对路径，或切换为百炼 / Gemini 生图')
            }
          >
            <div className="settings-input">
              <DraftInput
                value={img.codexBin}
                placeholder={
                  img.codexPath ||
                  (isWindowsChrome() ? tr('C:\\Users\\<用户>\\AppData\\Roaming\\npm\\codex.cmd') : '/opt/homebrew/bin/codex')
                }
                onSave={(codexBin) => void setImg({ codexBin }).catch(() => {})}
              />
            </div>
          </Row>
        )}

        {img.provider === 'gemini' && (
          <Row
            id="image-endpoint"
            flashId={flashId}
            label={tr('Gemini 生图模型')}
            hint={
              settings.geminiKeySource !== 'none'
                ? tr('自动复用「模型服务」中已配置的 Gemini API Key')
                : tr('请先在「模型服务」或下方填入可用的 Gemini API Key')
            }
          >
            <div className="settings-input">
              <DraftInput
                value={img.geminiModel}
                placeholder="gemini-2.5-flash-image"
                onSave={(geminiModel) => void setImg({ geminiModel }).catch(() => {})}
              />
            </div>
          </Row>
        )}

        {img.provider === 'openai' && (
          <>
            <Row label={tr('快速填写')} hint={preset?.hint ?? tr('支持阿里云百炼万相 / 通义图像或兼容 OpenAI /images/generations 的接口')}>
              <div className="row row--wrap">
                {IMAGE_GEN_PRESETS.map((p) => (
                  <Button
                    key={p.label}
                    size="small"
                    type={preset === p ? 'primary' : 'default'}
                    ghost={preset === p}
                    onClick={() => void setImg({ openaiBaseUrl: p.baseUrl, openaiModel: p.model }).catch(() => {})}
                  >
                    {p.label}
                  </Button>
                ))}
              </div>
            </Row>
            <Row id="image-endpoint" flashId={flashId} label={tr('接口地址')}>
              <div className="settings-input">
                <DraftInput
                  value={img.openaiBaseUrl}
                  placeholder="https://dashscope.aliyuncs.com/compatible-mode/v1"
                  validate={validateHttpUrl}
                  onSave={(openaiBaseUrl) => void setImg({ openaiBaseUrl }).catch(() => {})}
                />
              </div>
            </Row>
            <Row label={tr('生图模型')}>
              <div className="settings-input">
                <DraftInput
                  value={img.openaiModel}
                  placeholder="wanx2.1-t2i-turbo / gpt-image-1"
                  onSave={(openaiModel) => void setImg({ openaiModel }).catch(() => {})}
                />
              </div>
            </Row>
          </>
        )}

        {(img.provider === 'openai' || (img.provider === 'gemini' && settings.geminiKeySource === 'none')) && (
          <ApiKeyField
            id="image-key"
            flashId={flashId}
            resetKey={`img-${img.provider}-${img.openaiBaseUrl}`}
            label={tr('专用配图 API Key（可选）')}
            hint={tr('留空时会自动复用同服务商已保存的生成或转写 Key')}
            source={img.keySource}
            keyHint={img.keyHint}
            canClear={img.hasOwnKey}
            statusLabels={{
              settings: tr('正在使用专用配图 Key（…{0}）', img.keyHint),
              shared: tr('正在自动复用已保存的服务商 Key（…{0}）', img.keyHint),
              env: tr('正在使用环境变量里的 Key（…{0}）', img.keyHint),
              none: tr('还没有可用的配图 Key'),
            }}
            placeholder={tr('粘贴配图服务 API Key（留空则自动复用同源 Key）')}
            saveLabel={tr('检测并保存')}
            onSave={(key) => runCheck(key)}
            onClear={async () => {
              await setImg({ apiKey: null });
              message.info(tr('已清除专用配图 Key'));
            }}
          />
        )}
      </Group>
    </div>
  );
}

// ── TTS / Script Speech Preview Tab ─────────────────────────────────────────

const DEFAULT_TTS_VIEW: TtsSettingsView = {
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
  keySource: 'none',
  keyHint: '',
  hasOwnKey: false,
};

const TTS_VOICE_PRESETS: Record<TtsProvider, Array<{ value: string; label: string }>> = {
  gemini: [
    { value: 'Kore', get label() { return tr('Kore — 冷静干练女声（推荐）'); } },
    { value: 'Orus', get label() { return tr('Orus — 沉稳专业男声'); } },
    { value: 'Leda', get label() { return tr('Leda — 温润自然女声'); } },
    { value: 'Puck', get label() { return tr('Puck — 轻快对话男声'); } },
    { value: 'Zephyr', get label() { return tr('Zephyr — 明亮流畅女声'); } },
    { value: 'Charon', get label() { return tr('Charon — 低沉克制男声'); } },
    { value: 'Aoede', get label() { return tr('Aoede — 柔和舒展女声'); } },
  ],
  qwen: [
    { value: 'Cherry', get label() { return tr('Cherry · 芊悦（清晰自然女声，推荐）'); } },
    { value: 'Ethan', get label() { return tr('Ethan · 晨煦（沉稳阳光男声）'); } },
    { value: 'Serena', get label() { return tr('Serena · 苏瑶（温和知性女声）'); } },
    { value: 'Chelsie', get label() { return tr('Chelsie · 千雪（轻快灵动女声）'); } },
    { value: 'Dylan', get label() { return tr('Dylan · 北京男声'); } },
    { value: 'Jada', get label() { return tr('Jada · 上海女声'); } },
    { value: 'Sunny', get label() { return tr('Sunny · 四川女声'); } },
  ],
  openai: [
    { value: 'coral', get label() { return tr('coral — 温暖自然（推荐）'); } },
    { value: 'sage', get label() { return tr('sage — 冷静知性'); } },
    { value: 'alloy', get label() { return tr('alloy — 中性平衡'); } },
    { value: 'onyx', get label() { return tr('onyx — 沉稳男声'); } },
    { value: 'nova', get label() { return tr('nova — 明亮干练'); } },
    { value: 'shimmer', get label() { return tr('shimmer — 柔和舒缓'); } },
  ],
  get system() {
    return systemVoices(api.platform === 'win32').map(({ id, label }) => ({ value: id, label }));
  },
};

const TTS_OPENAI_PRESETS: Array<{ label: string; baseUrl: string; model: string; voice: string; hint: string }> = [
  {
    get label() { return tr('OpenAI 官方'); },
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini-tts',
    voice: 'coral',
    get hint() { return tr('标准 OpenAI /audio/speech 接口，自然度高'); },
  },
  {
    get label() { return tr('硅基流动 · CosyVoice2'); },
    baseUrl: 'https://api.siliconflow.cn/v1',
    model: 'FunAudioLLM/CosyVoice2-0.5B',
    voice: 'FunAudioLLM/CosyVoice2-0.5B:alex',
    get hint() { return tr('国内直连；支持 CosyVoice2 与 MOSS-TTS 等模型'); },
  },
  {
    get label() { return tr('本机兼容网关'); },
    baseUrl: 'http://127.0.0.1:8880/v1',
    model: 'kokoro',
    voice: 'zf_xiaoxiao',
    get hint() { return tr('本地 Kokoro / Fish Speech / OpenAI-Edge-TTS 兼容端点（免 Key）'); },
  },
];

const TTS_QWEN_REGIONS: Array<{ label: string; baseUrl: string }> = [
  { get label() { return tr('国内（北京）'); }, baseUrl: 'https://dashscope.aliyuncs.com' },
  { get label() { return tr('国际（新加坡）'); }, baseUrl: 'https://dashscope-intl.aliyuncs.com' },
];

const TTS_SPEED_OPTIONS = [
  { label: '0.9×', value: 0.9 },
  { label: '1.0×', value: 1.0 },
  { label: '1.15×', value: 1.15 },
  { label: '1.3×', value: 1.3 },
  { label: '1.5×', value: 1.5 },
];

const TTS_GEMINI_MODEL_PRESETS: Array<{ value: string; label: string }> = [
  { value: 'gemini-3.8-flash-tts', get label() { return tr('gemini-3.8-flash-tts — 推荐 · 音质与稳定性最佳'); } },
  { value: 'gemini-3.8-flash-lite-tts', get label() { return tr('gemini-3.8-flash-lite-tts — 更快 · 低延迟高性价比'); } },
];

const TTS_QWEN_MODEL_PRESETS: Array<{ value: string; label: string }> = [
  { value: 'qwen3-tts-flash', get label() { return tr('qwen3-tts-flash — 推荐 · 快速自然'); } },
  { value: 'qwen3-tts-instruct-flash', get label() { return tr('qwen3-tts-instruct-flash — 支持语气控制'); } },
  { value: 'qwen-tts', get label() { return tr('qwen-tts — 标准版'); } },
];

const TTS_OPENAI_MODEL_PRESETS: Array<{ value: string; label: string }> = [
  { value: 'gpt-4o-mini-tts', get label() { return tr('gpt-4o-mini-tts — OpenAI 推荐'); } },
  { value: 'tts-1', get label() { return tr('tts-1 — OpenAI 低延迟'); } },
  { value: 'tts-1-hd', get label() { return tr('tts-1-hd — OpenAI 高保真'); } },
  { value: 'FunAudioLLM/CosyVoice2-0.5B', get label() { return tr('FunAudioLLM/CosyVoice2-0.5B — 硅基流动'); } },
  { value: 'kokoro', get label() { return tr('kokoro — 本地兼容网关'); } },
];

function DraftAutoComplete({
  value,
  options,
  placeholder,
  onSave,
}: {
  value: string;
  options: Array<{ value: string; label: string }>;
  placeholder?: string;
  onSave: (next: string) => void;
}) {
  const [draft, setDraft] = useState(value);
  const composingRef = useRef(false);
  const draftRef = useRef(value);
  const valueRef = useRef(value);
  const onSaveRef = useRef(onSave);
  draftRef.current = draft;
  valueRef.current = value;
  onSaveRef.current = onSave;

  useEffect(() => {
    setDraft(value);
  }, [value]);

  const commit = useCallback((raw = draftRef.current) => {
    const trimmed = raw.trim();
    if (!trimmed) {
      draftRef.current = valueRef.current;
      setDraft(valueRef.current);
      return;
    }
    if (trimmed !== valueRef.current) {
      valueRef.current = trimmed;
      onSaveRef.current(trimmed);
    }
  }, []);

  useEffect(() => () => commit(draftRef.current), [commit]);

  return (
    <div
      style={{ width: '100%' }}
      onCompositionStart={() => {
        composingRef.current = true;
      }}
      onCompositionEnd={() => {
        composingRef.current = false;
      }}
    >
      <AutoComplete
        style={{ width: '100%' }}
        value={draft}
        options={options}
        placeholder={placeholder}
        filterOption={(inputValue, option) => {
          const q = inputValue.trim().toLowerCase();
          if (!q || q === value.toLowerCase()) return true;
          return (
            String(option?.value ?? '').toLowerCase().includes(q) ||
            String(option?.label ?? '').toLowerCase().includes(q)
          );
        }}
        onChange={(next) => {
          draftRef.current = next;
          setDraft(next);
        }}
        onSelect={(selected) => {
          const s = String(selected ?? '').trim();
          draftRef.current = s;
          setDraft(s);
          commit(s);
        }}
        onBlur={() => {
          if (!composingRef.current) commit(draftRef.current);
        }}
        onKeyDown={(e) => {
          if (composingRef.current || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
          if (e.key === 'Enter') {
            commit(draftRef.current);
          } else if (e.key === 'Escape') {
            if (draftRef.current !== valueRef.current) {
              draftRef.current = valueRef.current;
              setDraft(valueRef.current);
              e.preventDefault();
              e.stopPropagation();
              e.nativeEvent.stopPropagation();
            }
          }
        }}
      />
    </div>
  );
}

function TtsSettingsTab({ settings, flashId }: { settings: SettingsView; flashId: string | null }) {
  const { message } = App.useApp();
  const tts = settings.tts ?? DEFAULT_TTS_VIEW;
  const hasGeminiKey = settings.geminiKeySource !== 'none' || (tts.provider === 'gemini' && tts.keySource !== 'none');
  const { models: liveGeminiModels } = useGeminiModelList(hasGeminiKey && tts.provider === 'gemini', settings.geminiKeyHint);
  const isLegacyGeminiTtsModel = (model: string) =>
    /^gemini-(?:2\.|3\.[01]\b)/i.test(model.replace(/^models\//, '').trim());
  const isLegacyIncompatibleGeminiVoice = (voice: string) => {
    const trimmed = voice.trim();
    return Boolean(trimmed) && !/^[A-Za-z]+$/.test(trimmed);
  };
  const [liveGeminiVoices, setLiveGeminiVoices] = useState<TtsVoiceOption[]>([]);
  useEffect(() => {
    if (tts.provider !== 'gemini' || !hasGeminiKey || isLegacyGeminiTtsModel(tts.geminiModel)) {
      setLiveGeminiVoices([]);
      return;
    }
    let cancelled = false;
    api
      .ttsListVoices('gemini', tts.geminiModel)
      .then((list) => {
        if (!cancelled && Array.isArray(list)) setLiveGeminiVoices(list);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [uiLocale(), tts.provider, tts.geminiModel, hasGeminiKey, settings.geminiKeyHint, tts.keyHint]);
  const geminiVoiceOptions = useMemo(() => {
    const legacy = isLegacyGeminiTtsModel(tts.geminiModel);
    const map = new Map<string, { value: string; label: string }>();
    if (!legacy) {
      for (const v of liveGeminiVoices) {
        map.set(v.id, { value: v.id, label: v.hint ? `${v.label} — ${v.hint}` : v.label });
      }
    }
    for (const p of TTS_VOICE_PRESETS.gemini) {
      if (!map.has(p.value)) map.set(p.value, { ...p });
    }
    if (tts.geminiVoice && !map.has(tts.geminiVoice) && (!legacy || !isLegacyIncompatibleGeminiVoice(tts.geminiVoice))) {
      map.set(tts.geminiVoice, { value: tts.geminiVoice, label: tts.geminiVoice });
    }
    return [...map.values()];
  }, [uiLocale(), liveGeminiVoices, tts.geminiModel, tts.geminiVoice]);
  const geminiTtsModelOptions = useMemo(() => {
    const map = new Map<string, { value: string; label: string }>();
    for (const p of TTS_GEMINI_MODEL_PRESETS) map.set(p.value, { ...p });
    for (const m of liveGeminiModels ?? []) {
      const id = m.id.replace(/^models\//, '').trim();
      if (!/tts/i.test(id)) continue;
      if (!map.has(id)) {
        map.set(id, { value: id, label: m.displayName && m.displayName !== id ? `${id} — ${m.displayName}` : id });
      }
    }
    if (tts.geminiModel && !map.has(tts.geminiModel)) {
      map.set(tts.geminiModel, { value: tts.geminiModel, label: tts.geminiModel });
    }
    return [...map.values()];
  }, [uiLocale(), liveGeminiModels, tts.geminiModel]);
  const locale = uiLocale();
  const qwenModelOptions = useMemo(() => TTS_QWEN_MODEL_PRESETS.map((o) => ({ ...o })), [locale]);
  const qwenVoiceOptions = useMemo(() => TTS_VOICE_PRESETS.qwen.map((o) => ({ ...o })), [locale]);
  const openAiModelOptions = useMemo(() => TTS_OPENAI_MODEL_PRESETS.map((o) => ({ ...o })), [locale]);
  const openAiVoiceOptions = useMemo(() => TTS_VOICE_PRESETS.openai.map((o) => ({ ...o })), [locale]);
  const [testing, setTesting] = useState(false);
  const [checkResult, setCheckResult] = useState<{ ok: boolean; text: string } | null>(null);
  const checkSeqRef = useRef(0);
  const previewAudioRef = useRef<HTMLAudioElement | null>(null);

  useEffect(() => {
    return () => {
      if (previewAudioRef.current) {
        previewAudioRef.current.pause();
        previewAudioRef.current = null;
      }
    };
  }, []);

  const setTts = async (patch: Partial<TtsSettings> & { apiKey?: string | null }) => {
    try {
      await enqueueSettingsUpdate({ tts: patch });
    } catch (err) {
      message.error(cleanError(err));
      throw err;
    }
  };

  const runCheck = async (overrideKey?: string) => {
    const seq = ++checkSeqRef.current;
    setTesting(true);
    setCheckResult(null);
    if (previewAudioRef.current) {
      previewAudioRef.current.pause();
      previewAudioRef.current = null;
    }
    let stage: 'check' | 'save' = 'check';
    try {
      await settingsSaveQueue;
      if (seq !== checkSeqRef.current) return;
      const res = await api.testTts(overrideKey ? { apiKey: overrideKey } : undefined);
      if (seq !== checkSeqRef.current) return;
      setCheckResult({ ok: res.ok, text: res.detail });
      if (res.ok && res.audioDataUrl) {
        const audio = new Audio(res.audioDataUrl);
        audio.playbackRate = tts.speed || 1.0;
        previewAudioRef.current = audio;
        void audio.play().catch(() => {});
      }
      if (overrideKey) {
        if (!res.ok) throw new Error(res.detail);
        stage = 'save';
        await enqueueSettingsUpdate({ tts: { apiKey: overrideKey } });
        message.success(tr('语音试听 API Key 已保存'));
      }
    } catch (err) {
      if (seq !== checkSeqRef.current) return;
      const errMsg = cleanError(err);
      setCheckResult({ ok: false, text: errMsg });
      if (overrideKey) {
        message.error(stage === 'save' ? tr('保存失败：{0}', errMsg) : tr('试听检测未通过：{0}', errMsg));
        throw err;
      }
    } finally {
      if (seq === checkSeqRef.current) setTesting(false);
    }
  };

  const openAiPreset = TTS_OPENAI_PRESETS.find((p) => p.baseUrl === tts.openaiBaseUrl && p.model === tts.openaiModel);

  return (
    <div className="settings-canvas">
      <Group title={tr('口播稿语音试听 (TTS)')}>
        <Row
          id="tts-provider"
          flashId={flashId}
          label={tr('语音合成服务')}
          hint={tr('在「讲稿」页点击单页「试听」时调用，帮你用耳朵检验稿子是否顺嘴；同一页内容未改动会自动本地缓存秒播')}
          below={checkResult && <p className={`hint ${checkResult.ok ? 'hint--ok' : 'hint--error'}`}>{checkResult.text}</p>}
        >
          <Segmented
            options={[
              { label: 'Gemini TTS', value: 'gemini' },
              { label: tr('阿里云百炼'), value: 'qwen' },
              { label: tr('OpenAI 兼容'), value: 'openai' },
              { label: tr('系统语音'), value: 'system' },
            ]}
            value={tts.provider}
            onChange={(provider) => {
              checkSeqRef.current += 1;
              setTesting(false);
              setCheckResult(null);
              void setTts({ provider: provider as TtsProvider }).catch(() => {});
            }}
          />
          <Button icon={<RiVolumeUpLine size={14} />} onClick={() => void runCheck()} loading={testing}>
            {tr('测试并试听')}
          </Button>
        </Row>

        {tts.provider === 'gemini' && (
          <>
            <Row
              id="tts-voice"
              flashId={flashId}
              label={tr('Gemini TTS 模型')}
              hint={
                settings.geminiKeySource !== 'none'
                  ? tr('自动复用「模型服务」中已配置的 Gemini API Key；可下拉切换或手动输入任意 TTS 模型名')
                  : tr('请先在「模型服务」或下方填入可用的 Gemini API Key；可下拉切换或手填模型名')
              }
            >
              <div className="settings-input">
                <DraftAutoComplete
                  value={tts.geminiModel}
                  options={geminiTtsModelOptions}
                  placeholder="gemini-3.8-flash-tts / gemini-3.8-flash-lite-tts"
                  onSave={(geminiModel) => {
                    if (isLegacyGeminiTtsModel(geminiModel) && isLegacyIncompatibleGeminiVoice(tts.geminiVoice)) {
                      message.info(tr('旧版模型不支持该新版/自定义音色，已自动切回预置音色 Kore'));
                      void setTts({ geminiModel, geminiVoice: 'Kore' }).catch(() => {});
                      return;
                    }
                    void setTts({ geminiModel }).catch(() => {});
                  }}
                />
              </div>
            </Row>
            <Row
              label={tr('默认音色')}
              hint={tr('优先推荐原生中文音色或 AI Studio 自定义 voice_... ID，跨页音色更稳；播放条里也可随时切换')}
            >
              <div className="settings-input">
                <DraftAutoComplete
                  value={tts.geminiVoice}
                  options={geminiVoiceOptions}
                  placeholder="Kore / Orus / voice_..."
                  onSave={(geminiVoice) => void setTts({ geminiVoice }).catch(() => {})}
                />
              </div>
            </Row>
          </>
        )}

        {tts.provider === 'qwen' && (
          <>
            <Row label={tr('服务地域')} hint={tr('使用阿里云百炼 Qwen-TTS（中文汇报自然度高、国内直连稳定）')}>
              <div className="row row--wrap">
                {TTS_QWEN_REGIONS.map((r) => (
                  <Button
                    key={r.baseUrl}
                    size="small"
                    type={tts.qwenBaseUrl.startsWith(r.baseUrl) ? 'primary' : 'default'}
                    ghost={tts.qwenBaseUrl.startsWith(r.baseUrl)}
                    onClick={() => void setTts({ qwenBaseUrl: r.baseUrl }).catch(() => {})}
                  >
                    {r.label}
                  </Button>
                ))}
              </div>
            </Row>
            <Row label={tr('接口地址')}>
              <div className="settings-input">
                <DraftInput
                  value={tts.qwenBaseUrl}
                  placeholder="https://dashscope.aliyuncs.com"
                  validate={validateHttpUrl}
                  onSave={(qwenBaseUrl) => void setTts({ qwenBaseUrl }).catch(() => {})}
                />
              </div>
            </Row>
            <Row id="tts-voice" flashId={flashId} label={tr('百炼 TTS 模型')} hint={tr('可下拉切换预置模型或手动输入自定义模型名')}>
              <div className="settings-input">
                <DraftAutoComplete
                  value={tts.qwenModel}
                  options={qwenModelOptions}
                  placeholder="qwen3-tts-flash"
                  onSave={(qwenModel) => void setTts({ qwenModel }).catch(() => {})}
                />
              </div>
            </Row>
            <Row label={tr('默认音色')} hint={tr('可选择预置音色或手填自定义音色名')}>
              <div className="settings-input">
                <DraftAutoComplete
                  value={tts.qwenVoice}
                  options={qwenVoiceOptions}
                  placeholder="Cherry"
                  onSave={(qwenVoice) => void setTts({ qwenVoice }).catch(() => {})}
                />
              </div>
            </Row>
          </>
        )}

        {tts.provider === 'openai' && (
          <>
            <Row label={tr('快速填写')} hint={openAiPreset?.hint ?? tr('支持所有兼容 OpenAI /audio/speech 的云端或本地 TTS 网关')}>
              <div className="row row--wrap">
                {TTS_OPENAI_PRESETS.map((p) => (
                  <Button
                    key={p.label}
                    size="small"
                    type={openAiPreset === p ? 'primary' : 'default'}
                    ghost={openAiPreset === p}
                    onClick={() =>
                      void setTts({ openaiBaseUrl: p.baseUrl, openaiModel: p.model, openaiVoice: p.voice }).catch(
                        () => {},
                      )
                    }
                  >
                    {p.label}
                  </Button>
                ))}
              </div>
            </Row>
            <Row label={tr('接口地址')}>
              <div className="settings-input">
                <DraftInput
                  value={tts.openaiBaseUrl}
                  placeholder="https://api.openai.com/v1"
                  validate={validateHttpUrl}
                  onSave={(openaiBaseUrl) => void setTts({ openaiBaseUrl }).catch(() => {})}
                />
              </div>
            </Row>
            <Row id="tts-voice" flashId={flashId} label={tr('TTS 模型')} hint={tr('可下拉切换或手动输入兼容接口支持的模型名')}>
              <div className="settings-input">
                <DraftAutoComplete
                  value={tts.openaiModel}
                  options={openAiModelOptions}
                  placeholder="gpt-4o-mini-tts / tts-1"
                  onSave={(openaiModel) => void setTts({ openaiModel }).catch(() => {})}
                />
              </div>
            </Row>
            <Row label={tr('默认音色')} hint={tr('可选择常用音色，或手填对应服务商的自定义 voice ID')}>
              <div className="settings-input">
                <DraftAutoComplete
                  value={tts.openaiVoice}
                  options={openAiVoiceOptions}
                  placeholder="coral"
                  onSave={(openaiVoice) => void setTts({ openaiVoice }).catch(() => {})}
                />
              </div>
            </Row>
          </>
        )}

        {tts.provider === 'system' && (
          <Row
            id="tts-voice"
            flashId={flashId}
            label={isWindowsChrome() ? tr('Windows 离线音色') : tr('macOS 离线音色')}
            hint={
              isWindowsChrome()
                ? tr('调用本机 Windows 系统语音，无需网络与 API Key；自然度弱于云端 TTS，适合离线快速查错')
                : tr('调用本机 macOS 系统语音，无需网络与 API Key；自然度弱于云端 TTS，适合离线快速查错')
            }
          >
            <div className="settings-input">
              <Select
                style={{ width: '100%' }}
                value={tts.systemVoice}
                options={TTS_VOICE_PRESETS.system}
                onChange={(systemVoice) => void setTts({ systemVoice }).catch(() => {})}
              />
            </div>
          </Row>
        )}

        {tts.provider !== 'system' && (
          <ApiKeyField
            id="tts-key"
            flashId={flashId}
            resetKey={`tts-${tts.provider}-${tts.provider === 'qwen' ? tts.qwenBaseUrl : tts.openaiBaseUrl}`}
            label={tr('专用 TTS API Key（可选）')}
            hint={tr('留空时会自动复用同服务商已保存的模型或转写 Key')}
            source={tts.keySource}
            keyHint={tts.keyHint}
            canClear={tts.hasOwnKey}
            statusLabels={{
              settings: tr('正在使用专用 TTS Key（…{0}）', tts.keyHint),
              shared: tr('正在自动复用已保存的服务商 Key（…{0}）', tts.keyHint),
              env: tr('正在使用环境变量里的 Key（…{0}）', tts.keyHint),
              local: tr('本地端点，无需 API Key'),
              none: tr('还没有可用的 TTS Key'),
            }}
            placeholder={tr('粘贴 TTS API Key（留空则自动复用同源 Key）')}
            saveLabel={tr('试听并保存')}
            onSave={(key) => runCheck(key)}
            onClear={async () => {
              await setTts({ apiKey: null });
              message.info(tr('已清除专用 TTS Key'));
            }}
          />
        )}

        <Row label={tr('默认试听倍速')} hint={tr('播放条里也可实时切换倍速，不重新消耗额度')}>
          <Segmented
            options={TTS_SPEED_OPTIONS}
            value={TTS_SPEED_OPTIONS.some((o) => o.value === tts.speed) ? tts.speed : 1.0}
            onChange={(speed) => void setTts({ speed: Number(speed) }).catch(() => {})}
          />
        </Row>
      </Group>
    </div>
  );
}

// ── ASR / Transcription Tab ─────────────────────────────────────────────────

function AsrSettingsTab({ settings, flashId }: { settings: SettingsView; flashId: string | null }) {
  const { message } = App.useApp();
  const c = settings.coach;
  const hasGeminiKey = settings.geminiKeySource !== 'none';
  const { models: geminiModels } = useGeminiModelList(hasGeminiKey && c.provider === 'gemini', settings.geminiKeyHint);
  const geminiAsrOptions = useMemo(
    () => modelOptions(geminiModels ?? [], c.geminiModel, { 'gemini-flash-lite-latest': tr('推荐 · 最快'), 'gemini-flash-latest': tr('更准一点') }),
    [uiLocale(), geminiModels, c.geminiModel],
  );
  const languageOptions = useMemo(() => LANGUAGES.map((o) => ({ ...o })), [uiLocale()]);
  const setCoach = useCallback(
    async (patch: CoachPatch) => {
      try {
        await enqueueSettingsUpdate({ coach: patch });
      } catch (err) {
        message.error(cleanError(err));
        throw err;
      }
    },
    [message],
  );

  return (
    <div className="settings-canvas">
      <Group title={tr('语音转写')}>
        <Row id="asr-provider" flashId={flashId} label={tr('转写服务')} hint={tr('会议录音与转写使用它把声音转成文字')}>
          <Segmented
            options={[
              { label: 'Gemini', value: 'gemini' },
              { label: tr('阿里云百炼'), value: 'qwen' },
              { label: tr('OpenAI 兼容'), value: 'openai' },
            ]}
            value={c.provider}
            onChange={(provider) => void setCoach({ provider: provider as CoachSettings['provider'] }).catch(() => {})}
          />
        </Row>
        {c.provider === 'gemini' ? (
          <Row
            label={tr('转写模型')}
            hint={
              hasGeminiKey
                ? tr('用 Gemini API Key。Flash-Lite 一句话约 2 秒出字')
                : tr('还没有填 Gemini Key，可改选「阿里云百炼」或「OpenAI 兼容」，或前往「模型服务」填写 Gemini Key')
            }
          >
            <Select
              className="settings-select"
              showSearch={{ optionFilterProp: 'searchText' }}
              value={c.geminiModel}
              options={geminiAsrOptions}
              onChange={(geminiModel: string) => void setCoach({ geminiModel }).catch(() => {})}
              optionLabelProp="value"
              disabled={!hasGeminiKey}
              popupMatchSelectWidth={false}
            />
          </Row>
        ) : c.provider === 'qwen' ? (
          <QwenFields c={c} set={setCoach} />
        ) : (
          <OpenAiFields c={c} set={setCoach} />
        )}
        <Row id="asr-language" flashId={flashId} label={tr('语言')} hint={tr('固定成你讲的语言，识别更准')}>
          <Segmented
            options={languageOptions}
            value={LANGUAGES.some((l) => l.value === c.language) ? c.language : 'zh'}
            onChange={(language) => void setCoach({ language: String(language) }).catch(() => {})}
          />
        </Row>
        <Field id="asr-hotwords" flashId={flashId} label={tr('热词')} hint={tr('容易认错的产品名、人名、缩写，一行一个。当前页的标题和关键词会自动带上')}>
          <DraftInput
            textarea
            trim={false}
            value={c.hotwords}
            placeholder={tr('例如：\n校园书展\nLMS 系统\n星湾书社')}
            onSave={(hotwords) => void setCoach({ hotwords }).catch(() => {})}
          />
        </Field>
      </Group>
    </div>
  );
}

function ModelIdInput({
  value,
  models,
  placeholder,
  onSave,
}: {
  value: string;
  models: ModelOption[];
  placeholder?: string;
  onSave: (v: string) => void;
}) {
  const [draft, setDraft] = useState(value);
  const draftRef = useRef(value);
  const valueRef = useRef(value);
  const onSaveRef = useRef(onSave);
  draftRef.current = draft;
  valueRef.current = value;
  onSaveRef.current = onSave;

  useEffect(() => setDraft(value), [value]);

  const commit = (next = draftRef.current) => {
    const trimmed = next.trim();
    if (trimmed && trimmed !== valueRef.current) {
      valueRef.current = trimmed;
      onSaveRef.current(trimmed);
    }
  };

  useEffect(() => () => commit(draftRef.current), []);

  const options = useMemo(() => {
    const q = draft.trim().toLowerCase();
    return models
      .filter((m) => !q || m.id.toLowerCase().includes(q))
      .slice(0, 50)
      .map((m) => ({
        value: m.id,
        label: (
          <span className="settings-model-opt">
            <ModelLogo modelId={m.id} size={14} />
            <span>{m.id}</span>
          </span>
        ),
      }));
  }, [models, draft]);

  if (!models.length) {
    return (
      <div className="settings-select">
        <Input
          value={draft}
          placeholder={placeholder}
          onChange={(e) => {
            draftRef.current = e.target.value;
            setDraft(e.target.value);
          }}
          onBlur={() => commit()}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
            if (e.key === 'Escape' && draftRef.current !== valueRef.current) {
              draftRef.current = valueRef.current;
              setDraft(valueRef.current);
              e.preventDefault();
              e.stopPropagation();
              e.nativeEvent.stopPropagation();
            }
          }}
          onPressEnter={(e) => {
            if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
            commit();
          }}
        />
      </div>
    );
  }
  return (
    <AutoComplete
      className="settings-select"
      value={draft}
      options={options}
      placeholder={placeholder}
      onChange={(v) => {
        draftRef.current = v;
        setDraft(v);
      }}
      onSelect={(v) => {
        draftRef.current = v;
        setDraft(v);
        commit(v);
      }}
      onBlur={() => commit()}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
        if (e.key === 'Enter') {
          commit();
        } else if (e.key === 'Escape' && draftRef.current !== valueRef.current) {
          draftRef.current = valueRef.current;
          setDraft(valueRef.current);
          e.preventDefault();
          e.stopPropagation();
          e.nativeEvent.stopPropagation();
        }
      }}
      popupMatchSelectWidth={false}
    />
  );
}

const TONE_HINTS = TONE_DESCRIPTIONS;

const SAMPLE_SECONDS = 8;

function VoiceSampleRecorder({ deviceId, currentNotes, onAppend }: { deviceId: string; currentNotes: string; onAppend: (sample: string) => void }) {
  const { message } = App.useApp();
  const [phase, setPhase] = useState<'idle' | 'recording' | 'sending'>('idle');
  const [left, setLeft] = useState(SAMPLE_SECONDS);
  const append = useRef(onAppend);
  append.current = onAppend;
  const activeMicRef = useRef<{ close(): void } | null>(null);
  const timerRef = useRef<number | null>(null);
  const stopResolveRef = useRef<(() => void) | null>(null);
  const cancelledRef = useRef(false);

  const releaseCapture = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (activeMicRef.current) {
      activeMicRef.current.close();
      activeMicRef.current = null;
    }
  }, []);

  useEffect(() => {
    cancelledRef.current = false;
    return () => {
      cancelledRef.current = true;
      releaseCapture();
      stopResolveRef.current?.();
      stopResolveRef.current = null;
    };
  }, [releaseCapture]);

  const stopEarly = () => {
    stopResolveRef.current?.();
    stopResolveRef.current = null;
  };

  const recordSample = async () => {
    if (phase !== 'idle') return;
    cancelledRef.current = false;
    setPhase('recording');
    setLeft(SAMPLE_SECONDS);
    const frames: Float32Array[] = [];
    let mic: { close(): void };
    let lost = false;
    try {
      mic = await openMic(
        deviceId,
        (frame) => {
          if (cancelledRef.current || lost) return;
          frames.push(frame);
          const nextLeft = Math.max(0, Math.ceil(SAMPLE_SECONDS - (frames.length * FRAME_MS) / 1000));
          setLeft((prev) => (prev === nextLeft ? prev : nextLeft));
        },
        () => {
          lost = true;
          stopEarly();
        },
      );
    } catch (err) {
      if (!cancelledRef.current) {
        setPhase('idle');
        message.error(tr('打不开麦克风：{0}', err instanceof Error ? err.message : String(err)));
      }
      return;
    }
    if (cancelledRef.current) {
      mic.close();
      return;
    }
    activeMicRef.current = mic;
    if (!lost) {
      await new Promise<void>((resolve) => {
        stopResolveRef.current = resolve;
        timerRef.current = window.setTimeout(resolve, SAMPLE_SECONDS * 1000);
      });
    }
    stopResolveRef.current = null;
    releaseCapture();
    if (cancelledRef.current) return;
    if (lost) {
      setPhase('idle');
      message.error(tr('麦克风连接已中断，请检查设备或系统权限后重试'));
      return;
    }
    if (frames.length === 0) {
      setPhase('idle');
      return;
    }
    setPhase('sending');
    try {
      const pcm = toPcm16(frames);
      const { text } = await api.testTranscribe({ pcm: pcm.buffer as ArrayBuffer, sampleRate: SAMPLE_RATE, startedAt: Date.now(), endedAt: Date.now() });
      if (cancelledRef.current) return;
      if (!text.trim()) {
        message.warning(tr('没听到说话，请靠近麦克风再试一次'));
      } else {
        append.current(text.trim());
        message.success(tr('已提取你的口语样本并写入说话习惯'));
      }
    } catch (err) {
      if (!cancelledRef.current) message.error(cleanError(err));
    } finally {
      if (!cancelledRef.current) setPhase('idle');
    }
  };

  return (
    <div className="row row--wrap">
      <Button size="small" icon={<RiMicLine size={14} />} onClick={() => void recordSample()} loading={phase === 'sending'} disabled={phase === 'recording'}>
        {phase === 'recording' ? tr('随便聊几句平时怎么讲 PPT…（{0}s）', left) : phase === 'sending' ? tr('正在提取口吻…') : tr('录 8 秒说话样本')}
      </Button>
      {phase === 'recording' && (
        <Button size="small" onClick={stopEarly}>
          {tr('停止并提取')}
        </Button>
      )}
      {currentNotes && <span className="hint">{tr('改完后可在演示文稿的「设时长 → 重写口播稿」里刷新整份稿子')}</span>}
    </div>
  );
}

// ── Voice: microphone, live Q&A HUD ─────────────────────────────────────────

const PRESETS: { label: string; baseUrl: string; model: string; hint: string }[] = [
  { label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini-transcribe', get hint() { return tr('也可以用 whisper-1、gpt-4o-transcribe'); } },
  { label: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', model: 'whisper-large-v3-turbo', get hint() { return tr('Whisper，速度很快'); } },
  { get label() { return tr('硅基流动'); }, baseUrl: 'https://api.siliconflow.cn/v1', model: 'FunAudioLLM/SenseVoiceSmall', get hint() { return tr('国内直连，中文识别好'); } },
  { get label() { return tr('本机服务'); }, baseUrl: 'http://127.0.0.1:8000/v1', model: 'Systran/faster-whisper-small', get hint() { return tr('例如本机跑的 speaches / faster-whisper-server，不用 Key，音频不出电脑'); } },
];

const QWEN_REGIONS: { label: string; baseUrl: string }[] = [
  { get label() { return tr('北京'); }, baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' },
  { get label() { return tr('新加坡'); }, baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1' },
];

type CoachPatch = Partial<CoachSettings> & { openaiApiKey?: string | null; qwenApiKey?: string | null };

const LANGUAGES = [
  { get label() { return tr('中文'); }, value: 'zh' },
  { get label() { return tr('英文'); }, value: 'en' },
  { get label() { return tr('自动识别'); }, value: 'auto' },
];

const TEST_SECONDS = 4;

function VoiceSettings({ settings, flashId }: { settings: SettingsView; flashId: string | null }) {
  const { message } = App.useApp();
  const c = settings.coach;
  const set = (patch: CoachPatch) =>
    void enqueueSettingsUpdate({ coach: patch }).catch((err) => message.error(cleanError(err)));
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const mountedRef = useRef(true);

  const loadDevices = useCallback(
    () =>
      navigator.mediaDevices
        .enumerateDevices()
        .then((list) => {
          if (mountedRef.current) {
            setDevices(list.filter((d) => d.kind === 'audioinput' && d.deviceId !== 'default' && d.deviceId !== 'communications'));
          }
        })
        .catch(() => {
          if (mountedRef.current) setDevices([]);
        }),
    [],
  );

  useEffect(() => {
    mountedRef.current = true;
    void loadDevices();
    navigator.mediaDevices.addEventListener('devicechange', loadDevices);
    return () => {
      mountedRef.current = false;
      navigator.mediaDevices.removeEventListener('devicechange', loadDevices);
    };
  }, [loadDevices]);

  return (
    <div className="settings-canvas">
      <Group title={tr('会议助手录音')}>
        <Row
          id="voice-source"
          flashId={flashId}
          label={tr('默认录制模式')}
          hint={tr('按快捷键或从放映小窗一键开始录音时使用的模式。线上模式同时录系统声音（对方）与麦克风（我方）并实时转写；线下模式仅录麦克风、结束后统一转写。')}
        >
          <Segmented
            options={[
              { label: tr('线上会议（实时）'), value: 'online' },
              { label: tr('线下会议（录后处理）'), value: 'offline' },
            ]}
            value={c.meetingDefaultMode ?? 'online'}
            onChange={(meetingDefaultMode) => set({ meetingDefaultMode: meetingDefaultMode as 'online' | 'offline' })}
          />
        </Row>
      </Group>

      <Group title={tr('麦克风')}>
        <Row id="voice-mic" flashId={flashId} label={tr('麦克风')} hint={tr('会议录音使用的麦克风，选离你最近的那个')}>
          <Select
            className="settings-select settings-select--compact"
            value={c.deviceId}
            onChange={(deviceId: string) => set({ deviceId })}
            options={[{ value: '', label: tr('系统默认') }, ...devices.map((d, i) => ({ value: d.deviceId, label: d.label || tr('麦克风 {0}', i + 1) }))]}
            popupMatchSelectWidth={false}
          />
        </Row>
        <MicTest deviceId={c.deviceId} onDone={loadDevices} />
      </Group>

      <p className="settings-footnote">
        <RiShieldCheckLine size={14} /> {tr('录音文件与会议记录只存在本机。语音会发给「语音转写」里选的服务，纪要与项目 Memory 由 {0} 提炼，经你手动确认后写入项目知识库。', activeProviderLabel(settings))}
      </p>
    </div>
  );
}

function QwenFields({ c, set }: { c: CoachSettingsView; set: (patch: CoachPatch) => Promise<void> }) {
  const { message } = App.useApp();
  const region = QWEN_REGIONS.find((r) => r.baseUrl === c.qwenBaseUrl);
  return (
    <>
      <Row label={tr('地域')} hint={tr('选 Key 所在的地域，北京和新加坡的 Key 不通用')}>
        <Segmented
          options={[...QWEN_REGIONS.map((r) => ({ label: r.label, value: r.baseUrl })), ...(region ? [] : [{ label: tr('自定义'), value: c.qwenBaseUrl }])]}
          value={c.qwenBaseUrl}
          onChange={(qwenBaseUrl) => void set({ qwenBaseUrl: String(qwenBaseUrl) }).catch(() => {})}
        />
      </Row>
      <Row label={tr('接口地址')} hint={tr('用业务空间专属域名时改这里')}>
        <div className="settings-input">
          <DraftInput
            value={c.qwenBaseUrl}
            placeholder={QWEN_REGIONS[0].baseUrl}
            validate={validateHttpUrl}
            onSave={(qwenBaseUrl) => void set({ qwenBaseUrl }).catch(() => {})}
          />
        </div>
      </Row>
      <Row label={tr('模型')}>
        <div className="settings-input">
          <DraftInput value={c.qwenModel} placeholder="qwen3-asr-flash" onSave={(qwenModel) => void set({ qwenModel }).catch(() => {})} />
        </div>
      </Row>
      <ApiKeyField
        resetKey={`asr-qwen-${c.qwenBaseUrl}`}
        label="API Key"
        hint={tr('也可以直接复用「模型服务」中的百炼 Key，或使用 DASHSCOPE_API_KEY 环境变量')}
        source={c.qwenKeySource ?? (c.qwenKeySet ? 'settings' : 'none')}
        keyHint={c.qwenKeyHint}
        canClear={Boolean(c.qwenHasOwnKey)}
        statusLabels={{
          settings: tr('正在使用已单独保存的转写 Key（…{0}）', c.qwenKeyHint),
          shared: tr('正在复用「模型服务」中已保存的百炼 Key（…{0}）', c.qwenKeyHint),
          env: tr('正在使用环境变量 DASHSCOPE_API_KEY（…{0}）', c.qwenKeyHint),
          none: tr('未配置 Key（可粘贴百炼 Key，或复用模型服务 / DASHSCOPE_API_KEY）'),
        }}
        placeholder={c.qwenKeySet ? tr('粘贴新的 Key 可单独覆盖') : tr('粘贴百炼的 API Key（sk-…）')}
        saveLabel={tr('保存')}
        onSave={async (qwenApiKey) => {
          await set({ qwenApiKey });
          message.success(tr('转写服务的 Key 已保存'));
        }}
        onClear={async () => {
          await set({ qwenApiKey: null });
          message.info(tr('已清除单独保存的转写 Key'));
        }}
      />
    </>
  );
}

function ApiKeyField({
  id,
  flashId,
  compact = false,
  resetKey,
  label,
  hint,
  source,
  keyHint,
  canClear,
  statusLabels,
  placeholder,
  saveLabel,
  onSave,
  onClear,
}: {
  id?: string;
  flashId?: string | null;
  compact?: boolean;
  resetKey: string;
  label: string;
  hint?: string;
  source: KeySource;
  keyHint: string;
  canClear: boolean;
  statusLabels: Partial<Record<KeySource, string>>;
  placeholder: string;
  saveLabel: string;
  onSave: (key: string) => Promise<void>;
  onClear: () => Promise<void>;
}) {
  const { modal } = App.useApp();
  const [draft, setDraft] = useState('');
  const [visible, setVisible] = useState(false);
  const [saving, setSaving] = useState(false);
  const [clearing, setClearing] = useState(false);

  // Clear unsaved draft and hide plaintext whenever provider/endpoint context changes.
  useEffect(() => {
    setDraft('');
    setVisible(false);
  }, [resetKey]);

  const handleSave = async () => {
    const key = draft.trim();
    if (!key || saving) return;
    setSaving(true);
    try {
      await onSave(key);
      setDraft('');
      setVisible(false);
    } catch {
      // Error feedback is handled by caller.
    } finally {
      setSaving(false);
    }
  };

  const handleClear = async () => {
    if (clearing) return;
    setClearing(true);
    try {
      await onClear();
      setVisible(false);
    } finally {
      setClearing(false);
    }
  };

  const confirmClear = () => {
    if (clearing) return;
    modal.confirm({
      title: tr('清除已保存的 API Key？'),
      content: tr('清除后需重新填写密钥才能继续使用对应服务。'),
      okText: tr('确认清除'),
      cancelText: tr('取消'),
      okButtonProps: { danger: true },
      centered: true,
      className: 'settings-portal-scope',
      onOk: () => handleClear(),
    });
  };

  const statusText =
    statusLabels[source] ??
    (source === 'none' ? tr('尚未配置 API Key') : tr('已配置 API Key{0}', keyHint ? tr('（…{0}）', keyHint) : ''));

  const clearButton = canClear ? (
    <Button
      type="link"
      size="small"
      loading={clearing}
      onClick={confirmClear}
      style={{ paddingInline: 4 }}
    >
      {tr('清除')}
    </Button>
  ) : null;

  const inputRow = (
    <div className="row">
      <Input.Password
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onPressEnter={(e) => {
          if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
          void handleSave();
        }}
        placeholder={placeholder}
        autoComplete="new-password"
        spellCheck={false}
        autoCorrect="off"
        autoCapitalize="off"
        visibilityToggle={{ visible, onVisibleChange: setVisible }}
      />
      <Button type="primary" onClick={() => void handleSave()} loading={saving} disabled={!draft.trim()}>
        {saveLabel}
      </Button>
    </div>
  );

  if (compact) {
    return (
      <Row id={id} flashId={flashId} label={label} hint={hint} below={inputRow}>
        <span className={`settings-key-pill ${source !== 'none' ? 'is-ok' : 'is-none'}`}>
          {source !== 'none' ? <RiCheckLine size={12} /> : <i className="settings-key-pill__dot" aria-hidden="true" />}
          <span>{statusText}</span>
        </span>
        {clearButton}
      </Row>
    );
  }

  return (
    <Field id={id} flashId={flashId} label={label} hint={hint}>
      <div className="key-status">
        {source !== 'none' ? (
          <span className="key-status__ok">
            <RiCheckLine size={14} /> {statusText}
          </span>
        ) : (
          <span className="key-status__none">{statusText}</span>
        )}
        {clearButton}
      </div>
      {inputRow}
    </Field>
  );
}

function OpenAiFields({ c, set }: { c: CoachSettingsView; set: (patch: CoachPatch) => Promise<void> }) {
  const { message } = App.useApp();
  const preset = PRESETS.find((p) => p.baseUrl === c.openaiBaseUrl);
  return (
    <>
      <Row label={tr('快速填写')} hint={preset?.hint ?? tr('填好接口地址和模型；格式和 OpenAI 的 /audio/transcriptions 一样')}>
        <div className="row row--wrap">
          {PRESETS.map((p) => (
            <Button
              key={p.label}
              size="small"
              type={preset === p ? 'primary' : 'default'}
              ghost={preset === p}
              onClick={() => void set({ openaiBaseUrl: p.baseUrl, openaiModel: p.model }).catch(() => {})}
            >
              {p.label}
            </Button>
          ))}
        </div>
      </Row>
      <Row label={tr('接口地址')}>
        <div className="settings-input">
          <DraftInput
            value={c.openaiBaseUrl}
            placeholder="https://api.openai.com/v1"
            validate={validateHttpUrl}
            onSave={(openaiBaseUrl) => void set({ openaiBaseUrl }).catch(() => {})}
          />
        </div>
      </Row>
      <Row label={tr('模型')}>
        <div className="settings-input">
          <DraftInput value={c.openaiModel} placeholder="whisper-1" onSave={(openaiModel) => void set({ openaiModel }).catch(() => {})} />
        </div>
      </Row>
      <ApiKeyField
        resetKey={`asr-openai-${c.openaiBaseUrl}`}
        label="API Key"
        hint={tr('同地址服务会自动复用「模型服务」中的 Key；本机服务可以不填')}
        source={c.openaiKeySource ?? (c.openaiKeySet ? 'settings' : 'none')}
        keyHint={c.openaiKeyHint}
        canClear={Boolean(c.openaiHasOwnKey)}
        statusLabels={{
          settings: tr('正在使用已单独保存的转写 Key（…{0}）', c.openaiKeyHint),
          shared: tr('正在复用「模型服务」中同地址的 Key（…{0}）', c.openaiKeyHint),
          env: tr('正在使用环境变量中的 Key（…{0}）', c.openaiKeyHint),
          none: tr('未单独保存 Key（本机服务可留空）'),
        }}
        placeholder={c.openaiKeySet ? tr('粘贴新的 Key 可单独覆盖') : tr('粘贴这个服务的 API Key')}
        saveLabel={tr('保存')}
        onSave={async (openaiApiKey) => {
          await set({ openaiApiKey });
          message.success(tr('转写服务的 Key 已保存'));
        }}
        onClear={async () => {
          await set({ openaiApiKey: null });
          message.info(tr('已清除单独保存的转写 Key'));
        }}
      />
    </>
  );
}

function DraftInput({
  value,
  placeholder,
  textarea,
  trim = true,
  maxLength,
  showCount,
  validate,
  onSave,
}: {
  value: string;
  placeholder?: string;
  textarea?: boolean;
  trim?: boolean;
  maxLength?: number;
  showCount?: boolean;
  validate?: (v: string) => string | null;
  onSave: (v: string) => void;
}) {
  const [draft, setDraft] = useState(value);
  const [error, setError] = useState<string | null>(null);
  const draftRef = useRef(value);
  const valueRef = useRef(value);
  const onSaveRef = useRef(onSave);
  const validateRef = useRef(validate);
  const trimRef = useRef(trim);
  draftRef.current = draft;
  valueRef.current = value;
  onSaveRef.current = onSave;
  validateRef.current = validate;
  trimRef.current = trim;

  useEffect(() => {
    setDraft(value);
    setError(null);
  }, [value]);

  const commit = useCallback((raw = draftRef.current) => {
    const next = trimRef.current ? raw.trim() : raw;
    const err = validateRef.current ? validateRef.current(next) : null;
    setError(err);
    if (err) return;
    if (next !== valueRef.current) {
      valueRef.current = next;
      if (trimRef.current && next !== raw) setDraft(next);
      onSaveRef.current(next);
    }
  }, []);

  // Flush dirty valid draft on unmount (e.g. switching settings tabs or closing modal before blur).
  useEffect(() => () => commit(draftRef.current), [commit]);

  const handleChange = (next: string) => {
    draftRef.current = next;
    setDraft(next);
    if (error) {
      const candidate = trim ? next.trim() : next;
      setError(validate ? validate(candidate) : null);
    }
  };

  const handleEscape = (e: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
    if (e.key === 'Escape' && draftRef.current !== valueRef.current) {
      draftRef.current = valueRef.current;
      setDraft(valueRef.current);
      setError(null);
      e.preventDefault();
      e.stopPropagation();
      e.nativeEvent.stopPropagation();
    }
  };

  return (
    <div className="settings-draft-field">
      {textarea ? (
        <Input.TextArea
          value={draft}
          placeholder={placeholder}
          maxLength={maxLength}
          showCount={showCount}
          status={error ? 'error' : undefined}
          autoSize={{ minRows: 3, maxRows: 8 }}
          onChange={(e) => handleChange(e.target.value)}
          onBlur={() => commit()}
          onKeyDown={handleEscape}
        />
      ) : (
        <Input
          value={draft}
          placeholder={placeholder}
          maxLength={maxLength}
          status={error ? 'error' : undefined}
          onChange={(e) => handleChange(e.target.value)}
          onBlur={() => commit()}
          onKeyDown={handleEscape}
          onPressEnter={(e) => {
            if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
            commit();
          }}
        />
      )}
      {error && (
        <span className="settings-draft-err" role="alert">
          {error}
        </span>
      )}
    </div>
  );
}

function MicTest({ deviceId, onDone }: { deviceId: string; onDone: () => void }) {
  const [phase, setPhase] = useState<'idle' | 'recording' | 'sending'>('idle');
  const [level, setLevel] = useState(0);
  const [left, setLeft] = useState(TEST_SECONDS);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const activeMicRef = useRef<{ close(): void } | null>(null);
  const timerRef = useRef<number | null>(null);
  const stopResolveRef = useRef<(() => void) | null>(null);
  const cancelledRef = useRef(false);
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;

  const releaseCapture = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (activeMicRef.current) {
      activeMicRef.current.close();
      activeMicRef.current = null;
    }
  }, []);

  useEffect(() => {
    cancelledRef.current = false;
    return () => {
      cancelledRef.current = true;
      releaseCapture();
      stopResolveRef.current?.();
      stopResolveRef.current = null;
    };
  }, [releaseCapture]);

  const stopEarly = () => {
    stopResolveRef.current?.();
    stopResolveRef.current = null;
  };

  const run = async () => {
    if (phase !== 'idle') return;
    cancelledRef.current = false;
    setResult(null);
    setPhase('recording');
    setLeft(TEST_SECONDS);
    const frames: Float32Array[] = [];
    let mic: { close(): void };
    let lost = false;
    try {
      mic = await openMic(
        deviceId,
        (frame, rms) => {
          if (cancelledRef.current || lost) return;
          frames.push(frame);
          setLevel(meterLevel(rms));
          const nextLeft = Math.max(0, Math.ceil(TEST_SECONDS - (frames.length * FRAME_MS) / 1000));
          setLeft((prev) => (prev === nextLeft ? prev : nextLeft));
        },
        () => {
          lost = true;
          stopEarly();
        },
      );
    } catch (err) {
      if (!cancelledRef.current) {
        setPhase('idle');
        setResult({ ok: false, text: tr('打不开麦克风：{0}', err instanceof Error ? err.message : String(err)) });
      }
      return;
    }
    if (cancelledRef.current) {
      mic.close();
      return;
    }
    activeMicRef.current = mic;
    if (!lost) {
      await new Promise<void>((resolve) => {
        stopResolveRef.current = resolve;
        timerRef.current = window.setTimeout(resolve, TEST_SECONDS * 1000);
      });
    }
    stopResolveRef.current = null;
    releaseCapture();
    if (cancelledRef.current) return;
    setLevel(0);
    if (lost) {
      setPhase('idle');
      setResult({ ok: false, text: tr('麦克风连接已中断，请检查设备或系统权限后重试') });
      return;
    }
    onDoneRef.current();
    if (frames.length === 0) {
      setPhase('idle');
      return;
    }
    setPhase('sending');
    try {
      const pcm = toPcm16(frames);
      const { text, ms } = await api.testTranscribe({ pcm: pcm.buffer as ArrayBuffer, sampleRate: SAMPLE_RATE, startedAt: Date.now(), endedAt: Date.now() });
      if (cancelledRef.current) return;
      setResult({ ok: true, text: text ? tr('「{0}」 · {1} 秒', text, (ms / 1000).toFixed(1)) : tr('没听到说话（{0} 秒）。靠近麦克风再试一次', (ms / 1000).toFixed(1)) });
    } catch (err) {
      if (!cancelledRef.current) setResult({ ok: false, text: cleanError(err) });
    } finally {
      if (!cancelledRef.current) setPhase('idle');
    }
  };

  return (
    <Row
      label={tr('测试转写')}
      hint={tr('说一句话，用「语音转写」里的设置走一遍')}
      below={result && <p className={`hint ${result.ok ? 'hint--ok' : 'hint--error'}`}>{result.text}</p>}
    >
      <span className="mic-test__meter" aria-hidden="true">
        <i style={{ width: `${Math.round(level * 100)}%` }} />
      </span>
      <Button icon={<RiMicLine size={14} />} onClick={() => void run()} loading={phase === 'sending'} disabled={phase === 'recording'}>
        {phase === 'recording' ? tr('说一句话…（{0}）', left) : phase === 'sending' ? tr('正在转写') : tr('开始')}
      </Button>
      {phase === 'recording' && (
        <Button size="small" onClick={stopEarly}>
          {tr('停止')}
        </Button>
      )}
    </Row>
  );
}

// ── Script & Pacing Tab ─────────────────────────────────────────────────────

const milestoneOptions = () => [10, 5, 3, 2, 1].map((m) => ({ label: tr('剩 {0} 分钟', m), value: m }));
const SPEECH_RATE_OPTIONS = [
  { get label() { return tr('偏慢 · 200 字/分'); }, value: 200 },
  { get label() { return tr('适中 · 240 字/分'); }, value: 240 },
  { get label() { return tr('偏快 · 280 字/分'); }, value: 280 },
];

const BUILTIN_TONES: SpeakingTone[] = ['demo', 'natural', 'executive', 'keynote', 'concise'];

async function extractTextFromSpeechFile(file: File): Promise<string> {
  const raw = await file.text();
  const isHtml = /\.html?$/i.test(file.name) || /<!doctype\s+html|<html\b/i.test(raw.slice(0, 400));
  if (!isHtml) {
    return raw.replace(/\r\n?/g, '\n').trim().slice(0, 2800);
  }
  const doc = new DOMParser().parseFromString(raw, 'text/html');
  doc.querySelectorAll('style, script, nav, header.cover, .legend, .ops, .tag').forEach((n) => n.remove());
  // Prefer dedicated talk/script blocks when importing walkthrough HTML manuals.
  const talkNodes = Array.from(doc.querySelectorAll('.talk, .script'));
  const chunks = (talkNodes.length > 0 ? talkNodes : [doc.body])
    .map((el) => (el.textContent || '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim())
    .filter(Boolean);
  return chunks.join('\n\n').slice(0, 2800).trim();
}

function PaceSettingsForm({ settings, flashId }: { settings: SettingsView; flashId: string | null }) {
  const { message } = App.useApp();
  const pace = settings.pace;
  const tone = settings.tone ?? 'natural';
  const scriptStyle: ScriptStyleSettings = settings.scriptStyle ?? {};
  const customStyles = scriptStyle.customStyles ?? [];
  const activeCustom = resolveActiveCustomStyle(scriptStyle);

  const [bannedInput, setBannedInput] = useState('');
  const [aliasTermInput, setAliasTermInput] = useState('');
  const [aliasSpokenInput, setAliasSpokenInput] = useState('');
  const [styleModalOpen, setStyleModalOpen] = useState(false);
  const [editingStyleId, setEditingStyleId] = useState<string | null>(null);
  const [styleDraft, setStyleDraft] = useState<{
    name: string;
    description: string;
    instruction: string;
    audienceGreeting: string;
    referenceSample: string;
    traits: SpeakingTrait[];
  }>({
    name: '',
    description: '',
    instruction: '',
    audienceGreeting: '',
    referenceSample: '',
    traits: [...TONE_DEFAULT_TRAITS.demo],
  });
  const fileInputRef = useRef<HTMLInputElement>(null);
  const modalFileInputRef = useRef<HTMLInputElement>(null);

  const savePatch = (patch: SettingsPatch) =>
    void enqueueSettingsUpdate(patch).catch((err) => message.error(cleanError(err)));
  const speechRateOptions = useMemo(() => SPEECH_RATE_OPTIONS.map((o) => ({ ...o })), [uiLocale()]);
  const set = (patch: Partial<PaceSettings>) => savePatch({ pace: patch });
  const setStyle = (patch: Partial<ScriptStyleSettings>) =>
    savePatch({ scriptStyle: { ...scriptStyle, ...patch } });

  const effectiveTraits =
    scriptStyle.traits !== undefined
      ? scriptStyle.traits
      : activeCustom?.traits !== undefined
        ? activeCustom.traits
        : TONE_DEFAULT_TRAITS[tone] ?? [];

  const effectiveBanned =
    scriptStyle.bannedWords !== undefined
      ? scriptStyle.bannedWords
      : activeCustom?.bannedWords !== undefined
        ? activeCustom.bannedWords
        : defaultBannedWords();

  const effectiveAliases: SpokenTermAlias[] = resolveEffectiveSpokenAliases(scriptStyle, activeCustom);

  const activeStyleHint = activeCustom
    ? activeCustom.description || activeCustom.instruction.slice(0, 80) || tr('自定义说话风格')
    : TONE_HINTS[tone];

  const promptPreview = useMemo(
    () => speakerStylePrompt(tone, settings.speakerNotes ?? '', scriptStyle),
    [uiLocale(), tone, settings.speakerNotes, scriptStyle],
  );

  const selectBuiltinTone = (nextTone: SpeakingTone) => {
    savePatch({
      tone: nextTone,
      scriptStyle: {
        ...scriptStyle,
        activeCustomStyleId: '',
        traits: [...(TONE_DEFAULT_TRAITS[nextTone] ?? [])],
      },
    });
  };

  const selectCustomStyle = (style: CustomSpeakingStyle) => {
    setStyle({
      activeCustomStyleId: style.id,
      ...(style.traits ? { traits: [...style.traits] } : {}),
    });
  };

  const toggleTrait = (traitId: SpeakingTrait) => {
    const next = effectiveTraits.includes(traitId)
      ? effectiveTraits.filter((t) => t !== traitId)
      : [...effectiveTraits, traitId];
    setStyle({ traits: next });
  };

  const addBannedWord = () => {
    const words = bannedInput
      .split(/[，,、\s]+/)
      .map((w) => w.trim())
      .filter(Boolean);
    if (words.length === 0) return;
    const next = [...effectiveBanned];
    for (const w of words) {
      if (!next.includes(w) && next.length < 40) next.push(w);
    }
    setBannedInput('');
    setStyle({ bannedWords: next });
  };

  const removeBannedWord = (word: string) => {
    setStyle({ bannedWords: effectiveBanned.filter((w) => w !== word) });
  };

  const addSpokenAlias = () => {
    const term = aliasTermInput.trim();
    const spoken = aliasSpokenInput.trim();
    if (!term || !spoken) return;
    const key = term.toLowerCase();
    const next = effectiveAliases.filter((a) => a.term.toLowerCase() !== key);
    if (next.length >= 40) return;
    next.push({ term, spoken });
    setAliasTermInput('');
    setAliasSpokenInput('');
    setStyle({ spokenAliases: next });
  };

  const removeSpokenAlias = (term: string) => {
    const key = term.toLowerCase();
    setStyle({ spokenAliases: effectiveAliases.filter((a) => a.term.toLowerCase() !== key) });
  };

  const openCreateStyleModal = () => {
    setEditingStyleId(null);
    setStyleDraft({
      name: '',
      description: '',
      instruction: '',
      audienceGreeting: scriptStyle.audienceGreeting ?? '',
      referenceSample: '',
      traits: [...effectiveTraits],
    });
    setStyleModalOpen(true);
  };

  const openEditStyleModal = (style: CustomSpeakingStyle) => {
    setEditingStyleId(style.id);
    setStyleDraft({
      name: style.name,
      description: style.description,
      instruction: style.instruction,
      audienceGreeting: style.audienceGreeting ?? '',
      referenceSample: style.referenceSample ?? '',
      traits: style.traits ? [...style.traits] : [...TONE_DEFAULT_TRAITS.demo],
    });
    setStyleModalOpen(true);
  };

  const saveCustomStyleModal = () => {
    const name = styleDraft.name.trim();
    const instruction = styleDraft.instruction.trim();
    if (!name) {
      message.warning(tr('请填写风格名称'));
      return;
    }
    if (!instruction && !styleDraft.referenceSample.trim()) {
      message.warning(tr('请至少填写核心语感要求或参考话术范例'));
      return;
    }
    const id = editingStyleId || `custom-${Date.now().toString(36)}`;
    const nextItem: CustomSpeakingStyle = {
      id,
      name,
      description: styleDraft.description.trim(),
      instruction,
      ...(styleDraft.audienceGreeting.trim() ? { audienceGreeting: styleDraft.audienceGreeting.trim() } : {}),
      ...(styleDraft.referenceSample.trim() ? { referenceSample: styleDraft.referenceSample.trim() } : {}),
      traits: styleDraft.traits,
    };
    const nextList = editingStyleId
      ? customStyles.map((s) => (s.id === editingStyleId ? nextItem : s))
      : [...customStyles, nextItem];
    setStyle({
      customStyles: nextList,
      activeCustomStyleId: id,
      traits: [...styleDraft.traits],
    });
    setStyleModalOpen(false);
    message.success(editingStyleId ? tr('已更新自定义风格「{0}」', name) : tr('已保存并启用「{0}」', name));
  };

  const deleteCustomStyle = (id: string) => {
    const nextList = customStyles.filter((s) => s.id !== id);
    setStyle({
      customStyles: nextList,
      activeCustomStyleId: scriptStyle.activeCustomStyleId === id ? '' : scriptStyle.activeCustomStyleId,
    });
  };

  const handleImportSampleFile = async (
    file: File | undefined,
    onLoaded: (text: string) => void,
  ) => {
    if (!file) return;
    try {
      const text = await extractTextFromSpeechFile(file);
      if (!text) {
        message.warning(tr('未在文件中提取到有效文本内容'));
        return;
      }
      onLoaded(text);
      message.success(tr('已导入「{0}」的口语片段（{1} 字）', file.name, text.length));
    } catch (err) {
      message.error(tr('读取文件失败：{0}', cleanError(err)));
    }
  };

  return (
    <div className="settings-canvas">
      <Group title={tr('说话风格与语感配置')}>
        <Field id="pace-tone" flashId={flashId} label={tr('说话风格预设')} hint={activeStyleHint}>
          <div className="style-preset-grid" role="radiogroup" aria-label={tr('说话风格预设')}>
            {BUILTIN_TONES.map((t) => {
              const active = !activeCustom && tone === t;
              return (
                <button
                  key={t}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  className={`style-preset-chip ${active ? 'is-on' : ''}`}
                  onClick={() => selectBuiltinTone(t)}
                >
                  {active && <RiCheckLine size={13} />}
                  <span>{TONE_LABELS[t]}</span>
                  {t === 'demo' && <em className="style-preset-chip__badge">{tr('推荐')}</em>}
                </button>
              );
            })}
            {customStyles.map((cs) => {
              const active = activeCustom?.id === cs.id;
              return (
                <div
                  key={cs.id}
                  className={`style-preset-chip style-preset-chip--custom ${active ? 'is-on' : ''}`}
                >
                  <button
                    type="button"
                    role="radio"
                    aria-checked={active}
                    className="style-preset-chip__main"
                    onClick={() => selectCustomStyle(cs)}
                  >
                    {active && <RiCheckLine size={13} />}
                    <span>{cs.name}</span>
                  </button>
                  <button
                    type="button"
                    className="style-preset-chip__act"
                    title={tr('编辑此自定义风格')}
                    onClick={() => openEditStyleModal(cs)}
                  >
                    {tr('编辑')}
                  </button>
                  <Popconfirm
                    title={tr('删除自定义风格「{0}」？', cs.name)}
                    okText={tr('删除')}
                    cancelText={tr('取消')}
                    onConfirm={() => deleteCustomStyle(cs.id)}
                  >
                    <button
                      type="button"
                      className="style-preset-chip__del"
                      title={tr('删除此自定义风格')}
                      aria-label={tr('删除 {0}', cs.name)}
                    >
                      <RiCloseLine size={12} />
                    </button>
                  </Popconfirm>
                </div>
              );
            })}
            <button
              type="button"
              className="style-preset-chip style-preset-chip--add"
              onClick={openCreateStyleModal}
            >
              <RiAddLine size={13} />
              <span>{tr('新建自定义风格')}</span>
            </button>
          </div>
        </Field>

        <Field
          id="pace-traits"
          flashId={flashId}
          label={tr('表达技巧组合')}
          hint={tr('自由开关想要的现场表达手法；切换风格预设时会自动套用推荐组合，你也可以随时微调')}
        >
          <div className="style-traits-grid">
            {SPEAKING_TRAIT_META.map((trait) => {
              const on = effectiveTraits.includes(trait.id);
              return (
                <Tooltip key={trait.id} title={trait.desc}>
                  <button
                    type="button"
                    className={`style-trait-chip ${on ? 'is-on' : ''}`}
                    aria-pressed={on}
                    onClick={() => toggleTrait(trait.id)}
                  >
                    <span className="style-trait-chip__dot" aria-hidden="true">
                      {on ? <RiCheckLine size={11} /> : null}
                    </span>
                    <span className="style-trait-chip__text">
                      <strong>{trait.label}</strong>
                      <small>{trait.desc}</small>
                    </span>
                  </button>
                </Tooltip>
              );
            })}
          </div>
        </Field>

        <Row
          id="pace-greeting"
          flashId={flashId}
          label={tr('默认听众称呼')}
          hint={tr('如“大家好”、“各位主任/领导”、“各位老师”；留空默认用「大家好」并按听众自动贴合')}
        >
          <div style={{ width: 220 }}>
            <DraftInput
              value={scriptStyle.audienceGreeting ?? ''}
              maxLength={40}
              placeholder={tr('默认「大家好」')}
              onSave={(audienceGreeting) => setStyle({ audienceGreeting })}
            />
          </div>
        </Row>

        <Field
          id="pace-bannedWords"
          flashId={flashId}
          label={tr('禁用词 / 避雷词')}
          hint={tr('口播稿中严禁出现的公文套话或你不喜欢的词汇，支持用逗号或空格一次添加多个')}
        >
          <div className="style-banned-box">
            <div className="style-banned-tags">
              {effectiveBanned.map((word) => (
                <span key={word} className="style-banned-chip">
                  <span className="style-banned-chip__text">{word}</span>
                  <button
                    type="button"
                    className="style-banned-chip__rm"
                    aria-label={tr('移除禁用词「{0}」', word)}
                    onClick={() => removeBannedWord(word)}
                  >
                    <RiCloseLine size={11} />
                  </button>
                </span>
              ))}
              {effectiveBanned.length === 0 && (
                <span className="style-banned-empty">{tr('当前未设置禁用词，可在下方添加')}</span>
              )}
            </div>
            <div className="style-banned-foot">
              <div className="style-banned-input">
                <input
                  type="text"
                  className="style-banned-input__field"
                  value={bannedInput}
                  placeholder={tr('输入避雷词，回车或逗号添加…')}
                  aria-label={tr('新增禁用词')}
                  onChange={(e) => setBannedInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      addBannedWord();
                    }
                  }}
                />
                <button
                  type="button"
                  className="style-banned-add-btn"
                  disabled={!bannedInput.trim()}
                  onClick={addBannedWord}
                >
                  {tr('添加')}
                </button>
              </div>
              <div className="style-banned-foot__meta">
                {effectiveBanned.length > 0 && (
                  <>
                    <span className="style-banned-count">{tr('{0} 个', effectiveBanned.length)}</span>
                    <button
                      type="button"
                      className="style-banned-reset-btn"
                      onClick={() => setStyle({ bannedWords: [] })}
                    >
                      {tr('清空')}
                    </button>
                  </>
                )}
                {(effectiveBanned.length !== defaultBannedWords().length ||
                  effectiveBanned.some((w, i) => w !== defaultBannedWords()[i])) && (
                  <button
                    type="button"
                    className="style-banned-reset-btn"
                    onClick={() => setStyle({ bannedWords: [...defaultBannedWords()] })}
                  >
                    {tr('恢复默认')}
                  </button>
                )}
              </div>
            </div>
          </div>
        </Field>

        <Field
          id="pace-spokenAliases"
          flashId={flashId}
          label={tr('术语口头叫法 / 读法')}
          hint={tr('指定英文代码、缩写或长专有名词上台怎么念（如 emp_id → emp_id 这类表信息），全篇自动遵循，免得逐页手改')}
        >
          <div className="style-banned-box">
            <div className="style-banned-tags">
              {effectiveAliases.map((item) => (
                <span key={item.term} className="style-banned-chip style-alias-chip">
                  <span className="style-alias-chip__term">{item.term}</span>
                  <span className="style-alias-chip__arrow" aria-hidden="true">→</span>
                  <span className="style-banned-chip__text">{item.spoken}</span>
                  <button
                    type="button"
                    className="style-banned-chip__rm"
                    aria-label={tr('移除术语叫法「{0}」', item.term)}
                    onClick={() => removeSpokenAlias(item.term)}
                  >
                    <RiCloseLine size={11} />
                  </button>
                </span>
              ))}
              {effectiveAliases.length === 0 && (
                <span className="style-banned-empty">{tr('暂未添加；例如可设置「emp_id → emp_id 这类表信息」或「多源目录检索引擎 → 目录引擎」')}</span>
              )}
            </div>
            <div className="style-alias-foot">
              <input
                type="text"
                className="style-banned-input__field style-alias-input"
                value={aliasTermInput}
                maxLength={48}
                placeholder={tr('原词（如 emp_id）')}
                aria-label={tr('原术语或代码')}
                onChange={(e) => setAliasTermInput(e.target.value)}
              />
              <span className="style-alias-foot__arrow" aria-hidden="true">→</span>
              <input
                type="text"
                className="style-banned-input__field style-alias-input style-alias-input--wide"
                value={aliasSpokenInput}
                maxLength={80}
                placeholder={tr('口头怎么念（如 emp_id 这类表信息）')}
                aria-label={tr('口头叫法')}
                onChange={(e) => setAliasSpokenInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    addSpokenAlias();
                  }
                }}
              />
              <button
                type="button"
                className="style-banned-add-btn"
                disabled={!aliasTermInput.trim() || !aliasSpokenInput.trim()}
                onClick={addSpokenAlias}
              >
                {tr('添加')}
              </button>
            </div>
          </div>
        </Field>

        <Field
          id="pace-referenceSample"
          flashId={flashId}
          label={tr('参考话术范例（模仿语感）')}
          hint={tr('粘贴或导入一段你满意的真实演示/演讲话术（支持 .html / .md / .txt），AI 只学习语气、节奏和推进方式，绝不照抄其中的案例内容')}
        >
          <DraftInput
            textarea
            trim={false}
            maxLength={3000}
            showCount
            value={scriptStyle.referenceSample ?? ''}
            placeholder={tr('粘贴 1～3 段你喜欢的真实口播/演示话术，或点击下方按钮直接从本地 .html / .md / .txt 话术稿导入…')}
            onSave={(referenceSample) => setStyle({ referenceSample })}
          />
          <div className="style-sample-actions">
            <input
              ref={fileInputRef}
              type="file"
              accept=".html,.htm,.md,.txt"
              style={{ display: 'none' }}
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = '';
                void handleImportSampleFile(file, (text) => setStyle({ referenceSample: text }));
              }}
            />
            <Button
              size="small"
              icon={<RiUpload2Line size={13} />}
              onClick={() => fileInputRef.current?.click()}
            >
              {tr('从本地话术稿导入 (.html / .md / .txt)')}
            </Button>
            {scriptStyle.referenceSample?.trim() && (
              <Button size="small" type="text" onClick={() => setStyle({ referenceSample: '' })}>
                {tr('清空范例')}
              </Button>
            )}
          </div>
        </Field>

        <Field
          id="pace-speakerNotes"
          flashId={flashId}
          label={tr('我的说话习惯与原声采样')}
          hint={tr('补充个人口头禅、句式偏好，或录一段 8 秒平时讲方案的原话，AI 会贴合你的口吻写')}
        >
          <DraftInput
            textarea
            trim={false}
            maxLength={3000}
            showCount
            value={settings.speakerNotes ?? ''}
            placeholder={tr('例如：\n- 喜欢用“咱们先看一个真实场景”切入\n- 少用反问句，多用平实的大白话\n- 提到关键数据前先说原来的耗时做对比')}
            onSave={(speakerNotes) => savePatch({ speakerNotes })}
          />
          <VoiceSampleRecorder
            deviceId={settings.coach.deviceId}
            currentNotes={settings.speakerNotes ?? ''}
            onAppend={(sample) => {
              const next = settings.speakerNotes?.trim()
                ? tr('{0}\n\n【我的口语样本】{1}', settings.speakerNotes.trim(), sample)
                : tr('【我的口语样本】{0}', sample);
              savePatch({ speakerNotes: next });
            }}
          />
        </Field>

        <div className="style-prompt-preview-wrap">
          <details className="style-prompt-preview">
            <summary>{tr('查看当前生效的风格提示词（实时预览）')}</summary>
            <pre>{promptPreview}</pre>
          </details>
        </div>
      </Group>

      <Group title={tr('口播语速')}>
        <Row id="pace-speechRate" flashId={flashId} label={tr('语速')} hint={tr('口播稿按它定字数，改了可在「讲稿」页重新生成')}>
          <Select
            className="settings-select settings-select--compact"
            options={speechRateOptions}
            value={pace.speechRate}
            onChange={(speechRate) => set({ speechRate })}
          />
        </Row>
      </Group>

      <Modal
        rootClassName="settings-portal-scope"
        open={styleModalOpen}
        onCancel={() => setStyleModalOpen(false)}
        onOk={saveCustomStyleModal}
        title={editingStyleId ? tr('编辑自定义说话风格') : tr('新建自定义说话风格')}
        okText={tr('保存并启用')}
        cancelText={tr('取消')}
        width={600}
        destroyOnHidden
      >
        <div className="style-modal-form">
          <label className="style-modal-field">
            <span>{tr('风格名称 *')}</span>
            <Input
              value={styleDraft.name}
              maxLength={32}
              placeholder={tr('例如：客户深度带看风 / 技术评审风 / 投资人路演')}
              onChange={(e) => setStyleDraft({ ...styleDraft, name: e.target.value })}
            />
          </label>
          <label className="style-modal-field">
            <span>{tr('一句话简介（可选）')}</span>
            <Input
              value={styleDraft.description}
              maxLength={100}
              placeholder={tr('例如：站在业务一线视角讲操作动线和避坑细节')}
              onChange={(e) => setStyleDraft({ ...styleDraft, description: e.target.value })}
            />
          </label>
          <label className="style-modal-field">
            <span>{tr('核心语感与写法要求')}</span>
            <Input.TextArea
              rows={4}
              maxLength={2000}
              value={styleDraft.instruction}
              placeholder={tr('写清希望 AI 怎么说话，例如：\n- 按用户真实工作流串联，不念 PPT 条目\n- 关键页面先替客户说出顾虑，再用底层机制打消\n- 少用抽象大词，多用生活化类比和具体动词')}
              onChange={(e) => setStyleDraft({ ...styleDraft, instruction: e.target.value })}
            />
          </label>
          <label className="style-modal-field">
            <span>{tr('默认听众称呼（可选）')}</span>
            <Input
              value={styleDraft.audienceGreeting}
              maxLength={40}
              placeholder={tr('例如：各位主任、各位领导')}
              onChange={(e) => setStyleDraft({ ...styleDraft, audienceGreeting: e.target.value })}
            />
          </label>
          <div className="style-modal-field">
            <span>{tr('搭配的表达技巧（可选）')}</span>
            <div className="style-traits-grid">
              {SPEAKING_TRAIT_META.map((trait) => {
                const on = styleDraft.traits.includes(trait.id);
                return (
                  <button
                    key={trait.id}
                    type="button"
                    className={`style-trait-chip ${on ? 'is-on' : ''}`}
                    aria-pressed={on}
                    onClick={() =>
                      setStyleDraft((prev) => ({
                        ...prev,
                        traits: prev.traits.includes(trait.id)
                          ? prev.traits.filter((t) => t !== trait.id)
                          : [...prev.traits, trait.id],
                      }))
                    }
                  >
                    <span className="style-trait-chip__dot" aria-hidden="true">
                      {on ? <RiCheckLine size={11} /> : null}
                    </span>
                    <span className="style-trait-chip__text">
                      <strong>{trait.label}</strong>
                      <small>{trait.desc}</small>
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
          <div className="style-modal-field">
            <div className="style-modal-field__head">
              <span>{tr('专属参考话术范例（可选，只学语感不抄内容）')}</span>
              <input
                ref={modalFileInputRef}
                type="file"
                accept=".html,.htm,.md,.txt"
                style={{ display: 'none' }}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = '';
                  void handleImportSampleFile(file, (text) =>
                    setStyleDraft((prev) => ({ ...prev, referenceSample: text })),
                  );
                }}
              />
              <Button
                size="small"
                type="link"
                icon={<RiUpload2Line size={12} />}
                onClick={() => modalFileInputRef.current?.click()}
              >
                {tr('导入文件')}
              </Button>
            </div>
            <Input.TextArea
              rows={4}
              maxLength={3000}
              value={styleDraft.referenceSample}
              placeholder={tr('粘贴或导入一段参考话术原文…')}
              onChange={(e) => setStyleDraft({ ...styleDraft, referenceSample: e.target.value })}
            />
          </div>
        </div>
      </Modal>

      <Group title={tr('计时')}>
        <Row
          id="pace-autoStart"
          flashId={flashId}
          label={tr('进入放映自动开始')}
          hint={
            formatShortcutHint(settings.shortcuts, 'pace.toggle')
              ? tr('关掉的话按 {0} 开始，编辑模式下排练也用它', formatShortcutLabel(formatShortcutHint(settings.shortcuts, 'pace.toggle')))
              : tr('关掉的话需要手动开始计时，编辑模式下排练也用它')
          }
        >
          <Switch checked={pace.autoStart} onChange={(autoStart) => set({ autoStart })} />
        </Row>
        <Row
          id="pace-showClock"
          flashId={flashId}
          label={tr('一直显示剩余时间')}
          hint={tr('在顶部浮窗与演讲工作台顶栏持续显示；关闭后仅在偏慢、偏快和最后 2 分钟时出现')}
        >
          <Switch checked={pace.showClock} onChange={(showClock) => set({ showClock })} />
        </Row>
        <Row id="pace-aheadHints" flashId={flashId} label={tr('快了也提示')} hint={tr('比计划快时提示这页可以多讲一点')}>
          <Switch checked={pace.aheadHints} onChange={(aheadHints) => set({ aheadHints })} />
        </Row>
        <Field id="pace-milestones" flashId={flashId} label={tr('时间节点提醒')} hint={tr('剩下这么多时间时，提词视图提示还剩几页')}>
          <Checkbox.Group options={milestoneOptions()} value={pace.milestones} onChange={(milestones) => set({ milestones: milestones as number[] })} />
        </Field>
      </Group>

      <p className="settings-footnote">
        <RiShieldCheckLine size={14} /> {tr('计时只用演示页码和本机时钟，每页用时存在这份演示文稿的资料夹里。')}
      </p>
    </div>
  );
}

// ── Shortcuts Tab ───────────────────────────────────────────────────────────

function Shortcuts({
  settings,
  flashId,
  onRecordingChange,
}: {
  settings: SettingsView;
  flashId: string | null;
  onRecordingChange: (recording: boolean) => void;
}) {
  const { message } = App.useApp();
  const bindings = settings.shortcuts;
  const statusMap = settings.shortcutStatus;
  const [recordingId, setRecordingId] = useState<ShortcutActionId | null>(null);
  const [modPreview, setModPreview] = useState('');
  const [rowError, setRowError] = useState<{ id: ShortcutActionId; text: string } | null>(null);
  const activeBtnRef = useRef<HTMLButtonElement | null>(null);

  const stopRecording = useCallback(() => {
    setRecordingId(null);
    setModPreview('');
  }, []);

  // Suspend OS-level globalShortcut hooks while recording so pressing an existing hotkey never triggers it.
  useEffect(() => {
    const active = recordingId !== null;
    onRecordingChange(active);
    void api.setShortcutsRecording(active);
    return () => {
      onRecordingChange(false);
      void api.setShortcutsRecording(false);
    };
  }, [recordingId, onRecordingChange]);

  // Cancel recording if user clicks anywhere outside the active recorder pill.
  useEffect(() => {
    if (!recordingId) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (activeBtnRef.current && target && activeBtnRef.current.contains(target)) return;
      stopRecording();
    };
    window.addEventListener('mousedown', onPointerDown, true);
    return () => window.removeEventListener('mousedown', onPointerDown, true);
  }, [recordingId, stopRecording]);

  // Capture-phase key recorder: converts physical key codes (immune to macOS Option-key character remapping).
  useEffect(() => {
    if (!recordingId) return;
    const onKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      if (e.repeat) return;

      const parsed = eventToAccelerator(e);
      if (parsed.kind === 'cancel') {
        setRowError(null);
        stopRecording();
        return;
      }
      if (parsed.kind === 'clear') {
        const target = recordingId;
        setRowError(null);
        stopRecording();
        void enqueueSettingsUpdate({ shortcuts: { [target]: null } }).catch((err) => message.error(cleanError(err)));
        return;
      }
      if (parsed.kind === 'modifier-only') {
        setModPreview(formatShortcutLabel(parsed.preview));
        return;
      }
      if (parsed.kind === 'invalid') {
        setModPreview('');
        setRowError({ id: recordingId, text: parsed.reason });
        return;
      }

      // Option A: block in-app duplicates with a clear inline message.
      const conflictId = findShortcutConflict(bindings, recordingId, parsed.accelerator);
      if (conflictId) {
        setModPreview('');
        setRowError({
          id: recordingId,
          text: tr('已被「{0}」使用，请先修改该项或换一个组合键', SHORTCUT_META_MAP[conflictId].title),
        });
        return;
      }

      const target = recordingId;
      setRowError(null);
      stopRecording();
      if (bindings[target] !== parsed.accelerator) {
        void enqueueSettingsUpdate({ shortcuts: { [target]: parsed.accelerator } }).catch((err) => message.error(cleanError(err)));
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      const win = isWindowsChrome();
      const mods: string[] = [];
      if (e.ctrlKey) mods.push(win ? 'Ctrl' : '⌃');
      if (e.altKey) mods.push(win ? 'Alt' : '⌥');
      if (e.shiftKey) mods.push(win ? 'Shift' : '⇧');
      if (e.metaKey) mods.push(win ? 'Win' : '⌘');
      setModPreview(win ? mods.join('+') : mods.join(''));
    };

    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
    };
  }, [recordingId, bindings, stopRecording]);

  const conflictCount = useMemo(
    () => SHORTCUT_ACTION_IDS.filter((id) => statusMap[id] === 'conflict').length,
    [statusMap],
  );
  const customizedCount = useMemo(
    () => SHORTCUT_ACTION_IDS.filter((id) => isShortcutCustomized(bindings, id)).length,
    [bindings],
  );
  const anyCustom = hasAnyCustomShortcut(bindings);

  const handleResetOne = (id: ShortcutActionId) => {
    const def = SHORTCUT_DEFAULTS[id];
    if (def) {
      const conflictId = findShortcutConflict(bindings, id, def);
      if (conflictId) {
        setRowError({
          id,
          text: tr('默认键 {0} 当前被「{1}」占用，请先修改该项', formatShortcutLabel(formatAcceleratorMac(def)), SHORTCUT_META_MAP[conflictId].title),
        });
        return;
      }
    }
    setRowError(null);
    stopRecording();
    void enqueueSettingsUpdate({ shortcuts: { [id]: def } }).catch((err) => message.error(cleanError(err)));
  };

  const handleClearOne = (id: ShortcutActionId) => {
    setRowError(null);
    stopRecording();
    void enqueueSettingsUpdate({ shortcuts: { [id]: null } }).catch((err) => message.error(cleanError(err)));
  };

  const handleResetAll = async () => {
    setRowError(null);
    stopRecording();
    try {
      await enqueueSettingsUpdate({ shortcuts: { ...SHORTCUT_DEFAULTS } });
      message.success(tr('已恢复全部默认全局快捷键'));
    } catch (err) {
      message.error(cleanError(err));
    }
  };

  const isWin = isWindowsChrome();

  return (
    <div className="settings-canvas">
      <div className="settings-shortcuts-bar">
        <p className="settings-shortcuts-bar__lead">
          {tr('点击任意键帽开始录键；支持组合键（搭配 {0}）或独立功能键 F1–F12，按', isWin ? 'Ctrl / Alt' : '⌘ / ⌥ / ⌃')}{' '}
          <kbd className="settings-kbd-mini">{isWin ? 'Backspace' : '⌫'}</kbd> {tr('可禁用该项。')}
          {customizedCount > 0 && <span className="settings-shortcuts-bar__count"> {tr('· 已自定义 {0} 项', customizedCount)}</span>}
        </p>
        {anyCustom && (
          <Button size="small" icon={<RiRestartLine size={13} />} onClick={() => void handleResetAll()}>
            {tr('恢复默认快捷键')}
          </Button>
        )}
      </div>

      {conflictCount > 0 && (
        <div className="settings-warning settings-shortcuts-banner" role="alert">
          <RiErrorWarningLine size={15} />
          <span>
            {tr('有 {0} 项全局快捷键注册失败（可能被 {1} 系统或其他应用占用），请点击对应键帽更换组合键。', conflictCount, isWin ? 'Windows' : 'macOS')}
          </span>
        </div>
      )}

      <Group title={tr('全局提词与录音')}>
        {GLOBAL_SHORTCUT_ORDER.map((actionId) => {
          const meta = SHORTCUT_META_MAP[actionId];
          const rowId = `key-${meta.id}`;
          const acc = bindings[meta.id];
          const status = statusMap[meta.id];
          const isRecording = recordingId === meta.id;
          const customized = isShortcutCustomized(bindings, meta.id);
          const display = formatShortcutLabel(formatAcceleratorMac(acc));
          const errText = rowError?.id === meta.id ? rowError.text : null;

          return (
            <div
              key={meta.id}
              data-setting-id={rowId}
              className={`settings-shortcut-row ${flashId === rowId ? 'is-flash' : ''} ${isRecording ? 'is-recording' : ''} ${status === 'conflict' ? 'is-conflict' : ''}`}
            >
              <div className="settings-shortcut-row__desc">
                <span className="settings-shortcut-row__title">{meta.title}</span>
                {meta.detail && <span className="settings-shortcut-row__sub">{meta.detail}</span>}
                {errText ? (
                  <span className="settings-shortcut-row__msg is-error" role="alert">
                    <RiErrorWarningLine size={13} />
                    {errText}
                  </span>
                ) : status === 'conflict' ? (
                  <span className="settings-shortcut-row__msg is-conflict" role="alert">
                    <RiErrorWarningLine size={13} />
                    {tr('已被系统或其他应用占用，当前未生效')}
                  </span>
                ) : null}
              </div>

              <div className="settings-shortcut-row__controls">
                {isRecording && (
                  <span className="settings-shortcut-row__rec-hint">
                    {tr('Esc 取消 · {0} 禁用', isWin ? 'Backspace' : '⌫')}
                  </span>
                )}

                {!isRecording && customized && (
                  <Tooltip title={tr('恢复默认（{0}）', formatShortcutLabel(formatAcceleratorMac(meta.defaultAccelerator)))}>
                    <button
                      type="button"
                      className="settings-shortcut-row__action"
                      aria-label={tr('恢复「{0}」默认快捷键', meta.title)}
                      onClick={() => handleResetOne(meta.id)}
                    >
                      <RiRestartLine size={13} />
                    </button>
                  </Tooltip>
                )}

                {!isRecording && acc !== null && (
                  <Tooltip title={tr('取消绑定（禁用）')}>
                    <button
                      type="button"
                      className="settings-shortcut-row__action settings-shortcut-row__action--clear"
                      aria-label={tr('禁用「{0}」快捷键', meta.title)}
                      onClick={() => handleClearOne(meta.id)}
                    >
                      <RiCloseLine size={14} />
                    </button>
                  </Tooltip>
                )}

                <button
                  ref={isRecording ? activeBtnRef : undefined}
                  type="button"
                  className={`settings-kbd-recorder ${isRecording ? 'is-recording' : ''} ${!display ? 'is-unbound' : ''} ${status === 'conflict' && !isRecording ? 'is-conflict' : ''}`}
                  aria-label={isRecording ? tr('正在录制「{0}」快捷键', meta.title) : tr('修改「{0}」快捷键，当前为 {1}', meta.title, display || tr('未绑定'))}
                  onClick={() => {
                    setRowError(null);
                    if (isRecording) {
                      stopRecording();
                    } else {
                      setModPreview('');
                      setRecordingId(meta.id);
                    }
                  }}
                >
                  {isRecording ? (
                    <span className="settings-kbd-recorder__prompt">{modPreview ? `${modPreview}…` : tr('按下快捷键…')}</span>
                  ) : display ? (
                    <kbd className="settings-kbd-cap">{display}</kbd>
                  ) : (
                    <span className="settings-kbd-unbound">{tr('未绑定')}</span>
                  )}
                </button>
              </div>
            </div>
          );
        })}
      </Group>

      <Group title={tr('放映与演讲工作台快捷键')}>
        {STAGE_CONSOLE_SHORTCUTS.map((entry) => {
          const id = `key-stage-${entry.keys.join('-')}`;
          return (
            <div key={id} data-setting-id={id} className={`settings-shortcut-row ${flashId === id ? 'is-flash' : ''}`}>
              <div className="settings-shortcut-row__desc">
                <span className="settings-shortcut-row__title">{entry.title}</span>
                {entry.detail && <span className="settings-shortcut-row__sub">{entry.detail}</span>}
              </div>
              <div className="settings-shortcut-row__keys">
                {entry.keys.map((k) => (
                  <kbd key={k} className="settings-kbd-cap">
                    {formatShortcutLabel(k)}
                  </kbd>
                ))}
              </div>
            </div>
          );
        })}
      </Group>

      <Group title={tr('备战台快捷键')}>
        {WORKBENCH_SHORTCUTS.map((entry) => {
          const id = `key-wb-${entry.keys.join('-')}`;
          return (
            <div key={id} data-setting-id={id} className={`settings-shortcut-row ${flashId === id ? 'is-flash' : ''}`}>
              <div className="settings-shortcut-row__desc">
                <span className="settings-shortcut-row__title">{entry.title}</span>
                {entry.detail && <span className="settings-shortcut-row__sub">{entry.detail}</span>}
              </div>
              <div className="settings-shortcut-row__keys">
                {entry.keys.map((k) => (
                  <kbd key={k} className="settings-kbd-cap">
                    {formatShortcutLabel(k)}
                  </kbd>
                ))}
              </div>
            </div>
          );
        })}
      </Group>
    </div>
  );
}

// ── Shared Settings Card Primitives ─────────────────────────────────────────

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="settings-group">
      <h2>{title}</h2>
      <div className="settings-group__body">{children}</div>
    </section>
  );
}

function Row({
  id,
  flashId,
  label,
  hint,
  below,
  children,
}: {
  id?: string;
  flashId?: string | null;
  label: ReactNode;
  hint?: ReactNode;
  below?: ReactNode;
  children: ReactNode;
}) {
  const isFlash = Boolean(id && flashId === id);
  return (
    <div data-setting-id={id} className={`settings-row ${isFlash ? 'is-flash' : ''}`}>
      <div className="settings-row__text">
        <h3>{label}</h3>
        {hint && <p>{hint}</p>}
      </div>
      <div className="settings-row__control">{children}</div>
      {below && <div className="settings-row__below">{below}</div>}
    </div>
  );
}

function Field({
  id,
  flashId,
  label,
  hint,
  children,
}: {
  id?: string;
  flashId?: string | null;
  label: string;
  hint?: ReactNode;
  children: ReactNode;
}) {
  const isFlash = Boolean(id && flashId === id);
  return (
    <div data-setting-id={id} className={`settings-row settings-row--stacked ${isFlash ? 'is-flash' : ''}`}>
      <div className="settings-row__text">
        <h3>{label}</h3>
        {hint && <p>{hint}</p>}
      </div>
      <div className="settings-row__control">{children}</div>
    </div>
  );
}

function modelOptions(models: ModelOption[], current: string, recommended: Record<string, string>) {
  const ids = new Set(models.map((m) => m.id));
  const list = [...(ids.has(current) ? [] : [{ id: current, displayName: current }]), ...models];
  const rank = (id: string) => (id in recommended ? Object.keys(recommended).indexOf(id) : Infinity);
  return [...list]
    .sort((a, b) => rank(a.id) - rank(b.id))
    .map((m) => ({
      value: m.id,
      searchText: `${m.id} ${m.displayName}`,
      label: (
        <div className="model-option">
          <ModelLogo modelId={m.id} size={14} />
          <span className="model-option__name">{m.displayName}</span>
          {recommended[m.id] && (
            <Tag color="blue" bordered={false}>
              {recommended[m.id]}
            </Tag>
          )}
          <span className="model-option__id">{m.id}</span>
        </div>
      ),
    }));
}

function nearest(options: { value: number }[], value: number) {
  return options.reduce((best, o) => (Math.abs(o.value - value) < Math.abs(best.value - value) ? o : best)).value;
}

function formatStorageBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

// ── Data & Storage Management Tab ───────────────────────────────────────────

function DataManagementTab({
  flashId,
  onDataChanged,
}: {
  flashId: string | null;
  onDataChanged?: (category: StorageCleanupCategory | 'allCaches') => void;
}) {
  const { message, modal } = App.useApp();
  const [overview, setOverview] = useState<StorageOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [clearingKey, setClearingKey] = useState<StorageCleanupCategory | 'allCaches' | null>(null);

  const loadOverview = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.getStorageOverview();
      setOverview(res);
    } catch (err) {
      message.error(tr('读取存储统计失败：{0}', cleanError(err)));
    } finally {
      setLoading(false);
    }
  }, [message]);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview, uiLocale()]);

  const executeClear = useCallback(
    async (category: StorageCleanupCategory | 'allCaches') => {
      setClearingKey(category);
      try {
        const res = await api.clearStorageCategory(category);
        setOverview(res.overview);
        if (res.freedBytes > 0 || res.removedCount > 0) {
          message.success(res.detail);
        } else {
          message.info(res.detail);
        }
        if (category === 'ttsCache' || category === 'allCaches') {
          window.dispatchEvent(new CustomEvent('auro:tts-cache-cleared'));
        }
        onDataChanged?.(category);
      } catch (err) {
        message.error(cleanError(err));
      } finally {
        setClearingKey(null);
      }
    },
    [message, onDataChanged],
  );

  const confirmAndClear = useCallback(
    (item: StorageCategoryStat) => {
      if (item.group === 'cache') {
        void executeClear(item.id);
        return;
      }
      const isSlimAudio = item.id === 'meetingAudio';
      const isAssetLibrary = item.id === 'assetLibrary';
      const osTrash = isWindowsChrome() ? tr('Windows 回收站') : tr('macOS 废纸篓');
      const shortTrash = isWindowsChrome() ? tr('回收站') : tr('废纸篓');
      modal.confirm({
        title: isSlimAudio ? tr('仅清理会议原录音文件？') : tr('清理「{0}」？', item.label),
        content: isSlimAudio
          ? tr('将把 {0} 段已完成会议的原录音文件（共 {1}）移至{2}。所有转写文字、会议纪要与已沉淀到项目空间的记忆都会 100% 保留。', item.itemCount, formatStorageBytes(item.bytes), osTrash)
          : isAssetLibrary
            ? tr('将把资源库中的 {0} {1}（共 {2}）移至{3}，误删可从{4}恢复。已生成的历史 PPT 画面通过独立快照保留，不受影响。', item.itemCount, item.itemUnit, formatStorageBytes(item.bytes), osTrash, shortTrash)
            : tr('将把 {0} {1}（共 {2}）移至{3}，误删可从{4}恢复。你的 API Key 与系统设置不受影响。', item.itemCount, item.itemUnit, formatStorageBytes(item.bytes), osTrash, shortTrash),
        okText: isSlimAudio ? tr('移至{0}并保留纪要', shortTrash) : tr('移至{0}', shortTrash),
        okButtonProps: { danger: !isSlimAudio },
        cancelText: tr('取消'),
        onOk: () => executeClear(item.id),
      });
    },
    [executeClear, modal],
  );

  const cacheItems = useMemo(() => (overview?.categories ?? []).filter((c) => c.group === 'cache'), [overview]);
  const dataItems = useMemo(() => (overview?.categories ?? []).filter((c) => c.group === 'data'), [overview]);

  // Compute non-overlapping visual breakdown bar segments matching overview.cacheBytes exactly
  const barSegments = useMemo(() => {
    if (!overview || overview.totalBytes <= 0) return [];
    const byId = new Map(overview.categories.map((c) => [c.id, c.bytes]));
    const rehearsalsBytes = byId.get('rehearsals') ?? 0;
    const cacheTotal = (byId.get('ttsCache') ?? 0) + (byId.get('appCache') ?? 0) + rehearsalsBytes;
    const studioBytes = byId.get('studio') ?? 0;
    const assetLibraryBytes = byId.get('assetLibrary') ?? 0;
    const meetingAudioBytes = byId.get('meetingAudio') ?? 0;
    const meetingOtherBytes = Math.max(0, (byId.get('meetings') ?? 0) - meetingAudioBytes);
    const decksNetBytes = Math.max(0, (byId.get('decks') ?? 0) - rehearsalsBytes);
    const otherBytes = (byId.get('wikis') ?? 0) + (byId.get('customStyles') ?? 0) + meetingOtherBytes;
    const raw = [
      { key: 'studio', label: tr('PPT 创作坊'), bytes: studioBytes, color: '#3b82f6' },
      { key: 'assetLibrary', label: tr('资源库'), bytes: assetLibraryBytes, color: '#06b6d4' },
      { key: 'meetingAudio', label: tr('会议原录音'), bytes: meetingAudioBytes, color: '#f59e0b' },
      { key: 'decks', label: tr('导入文稿'), bytes: decksNetBytes, color: '#8b5cf6' },
      { key: 'cache', label: tr('可清理缓存'), bytes: cacheTotal, color: '#10b981' },
      { key: 'other', label: tr('知识库 / 纪要 / 模板'), bytes: otherBytes, color: '#64748b' },
    ];
    return raw.filter((s) => s.bytes > 0).map((s) => ({ ...s, pct: (s.bytes / overview.totalBytes) * 100 }));
  }, [uiLocale(), overview]);

  const anyBusy = clearingKey !== null;

  return (
    <div className="settings-canvas">
      <div className="data-mgmt-summary">
        <div className="data-mgmt-summary__top">
          <div className="data-mgmt-summary__metric">
            <span className="data-mgmt-summary__label">{tr('本地已占用存储空间')}</span>
            <strong className="data-mgmt-summary__total">
              {loading && !overview ? tr('统计中…') : formatStorageBytes(overview?.totalBytes ?? 0)}
            </strong>
            {overview && (
              <span className="data-mgmt-summary__sub">
                {tr('可安全清理缓存 {0} · 业务数据 {1}', formatStorageBytes(overview.cacheBytes), formatStorageBytes(overview.dataBytes))}
              </span>
            )}
          </div>
          <div className="data-mgmt-summary__actions">
            <Button
              size="small"
              icon={<RiRefreshLine size={13} />}
              loading={loading}
              disabled={anyBusy}
              onClick={() => void loadOverview()}
            >
              {tr('刷新')}
            </Button>
            <Button
              size="small"
              icon={<RiFolderOpenLine size={13} />}
              onClick={() => void api.openAppDataDir().catch((err) => message.error(cleanError(err)))}
            >
              {tr('打开数据目录')}
            </Button>
          </div>
        </div>

        <div className="data-mgmt-bar" aria-label={tr('存储占比分布')}>
          {barSegments.length > 0 ? (
            barSegments.map((seg) => (
              <Tooltip key={seg.key} title={tr('{0}：{1}', seg.label, formatStorageBytes(seg.bytes))}>
                <span
                  className="data-mgmt-bar__seg"
                  style={{ width: `${Math.max(seg.pct, 2)}%`, background: seg.color }}
                />
              </Tooltip>
            ))
          ) : (
            <span className="data-mgmt-bar__empty" />
          )}
        </div>

        {barSegments.length > 0 && (
          <div className="data-mgmt-legend">
            {barSegments.map((seg) => (
              <span key={seg.key} className="data-mgmt-legend__item">
                <i style={{ background: seg.color }} />
                <span>{seg.label}</span>
                <strong>{formatStorageBytes(seg.bytes)}</strong>
              </span>
            ))}
          </div>
        )}
      </div>

      <Group title={tr('缓存与临时文件')}>
        <Row
          id="data-cache"
          flashId={flashId}
          label={tr('一键清理全部缓存')}
          hint={tr('清空语音试听缓存、应用渲染/导出缓存与演练计时记录；不会影响任何项目、讲稿、知识库或 API Key')}
        >
          <Button
            type="primary"
            ghost
            icon={<RiDeleteBinLine size={14} />}
            loading={clearingKey === 'allCaches'}
            disabled={anyBusy || !overview || overview.cacheBytes <= 0}
            onClick={() => void executeClear('allCaches')}
          >
            {overview && overview.cacheBytes > 0 ? tr('清理全部缓存（{0}）', formatStorageBytes(overview.cacheBytes)) : tr('暂无可清理缓存')}
          </Button>
        </Row>

        {cacheItems.map((item) => {
          const empty = item.bytes <= 0 && item.itemCount <= 0;
          return (
            <Row key={item.id} label={item.label} hint={item.description}>
              <div className="data-mgmt-row-ctrl">
                <span className="data-mgmt-size">
                  <strong>{formatStorageBytes(item.bytes)}</strong>
                  {item.itemCount > 0 && item.id !== 'appCache' && (
                    <small>
                      {item.itemCount} {item.itemUnit}
                    </small>
                  )}
                </span>
                <Button
                  size="small"
                  loading={clearingKey === item.id}
                  disabled={anyBusy || empty}
                  onClick={() => confirmAndClear(item)}
                >
                  {tr('清理')}
                </Button>
              </div>
            </Row>
          );
        })}
      </Group>

      <Group title={tr('业务数据瘦身与清理')}>
        <Row
          id="data-records"
          flashId={flashId}
          label={tr('安全保护说明')}
          hint={
            isWindowsChrome()
              ? tr('下方清理操作均会将文件移至 Windows 回收站（误删可随时恢复），且永不清除 API Key 与本机设置。')
              : tr('下方清理操作均会将文件移至 macOS 废纸篓（误删可随时恢复），且永不清除 API Key 与本机设置。')
          }
        >
          <Tag color="green" bordered={false}>
            {isWindowsChrome() ? tr('移至回收站 · 可恢复') : tr('移至废纸篓 · 可恢复')}
          </Tag>
        </Row>

        {dataItems.map((item) => {
          const empty = item.bytes <= 0 && item.itemCount <= 0;
          const blocked = Boolean(item.blockedReason);
          return (
            <Row
              key={item.id}
              label={
                <span className="data-mgmt-label">
                  <span>{item.label}</span>
                  {item.id === 'meetingAudio' && (
                    <Tag color="blue" bordered={false}>
                      {tr('保留纪要')}
                    </Tag>
                  )}
                </span>
              }
              hint={item.blockedReason ? tr('{0}（{1}）', item.description, item.blockedReason) : item.description}
            >
              <div className="data-mgmt-row-ctrl">
                <span className="data-mgmt-size">
                  <strong>{formatStorageBytes(item.bytes)}</strong>
                  <small>
                    {item.itemCount} {item.itemUnit}
                  </small>
                </span>
                {item.id === 'assetLibrary' && (
                  <Button
                    size="small"
                    icon={<RiFolderOpenLine size={13} />}
                    onClick={() => void api.assetOpenInFinder().catch((err) => message.error(cleanError(err)))}
                  >
                    {tr('打开目录')}
                  </Button>
                )}
                <Button
                  size="small"
                  danger={item.id !== 'meetingAudio'}
                  loading={clearingKey === item.id}
                  disabled={anyBusy || empty || blocked}
                  onClick={() => confirmAndClear(item)}
                >
                  {item.id === 'meetingAudio' ? tr('仅删录音') : isWindowsChrome() ? tr('移至回收站') : tr('移至废纸篓')}
                </Button>
              </div>
            </Row>
          );
        })}
      </Group>
    </div>
  );
}

function cleanError(err: unknown) {
  return String(err instanceof Error ? err.message : err).replace(/^Error invoking remote method '[^']+': (\w*Error: )?/, '');
}
