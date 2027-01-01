import { tr } from './i18n';
// Shared global shortcut definitions, validation, KeyboardEvent recording, and macOS display formatting.
// Imported by both the Electron main process and the React renderer windows.

export type ShortcutActionId =
  | 'hud.modeGuidance'
  | 'hud.modeVerbatim'
  | 'hud.scrollUp'
  | 'hud.scrollDown'
  | 'qa.toggle'
  | 'hud.toggle'
  | 'hud.dragToggle'
  | 'pace.toggle';

export type ShortcutGroupId = 'hud' | 'qa' | 'window' | 'pace';

// Electron Accelerator string (e.g. "Alt+Command+H", "F6"), or null when explicitly disabled.
export type ShortcutBinding = string | null;

export type ShortcutBindings = Record<ShortcutActionId, ShortcutBinding>;

export type ShortcutPatch = Partial<Record<ShortcutActionId, ShortcutBinding>>;

export type ShortcutStatus = 'ok' | 'conflict' | 'disabled';

export type ShortcutStatusMap = Record<ShortcutActionId, ShortcutStatus>;

export interface ShortcutMeta {
  id: ShortcutActionId;
  group: ShortcutGroupId;
  title: string;
  detail?: string;
  defaultAccelerator: string;
}

export const SHORTCUT_GROUPS: { id: ShortcutGroupId; label: string }[] = [
  { id: 'hud', get label() { return tr('提词控制'); } },
  { id: 'qa', get label() { return tr('会议助手'); } },
  { id: 'window', get label() { return tr('提词窗口'); } },
  { id: 'pace', get label() { return tr('演讲计时'); } },
];

export const SHORTCUT_META: ShortcutMeta[] = [
  { id: 'hud.modeGuidance', group: 'hud', get title() { return tr('提词显示指导卡'); }, defaultAccelerator: 'Alt+Command+1' },
  { id: 'hud.modeVerbatim', group: 'hud', get title() { return tr('提词显示口播稿'); }, defaultAccelerator: 'Alt+Command+2' },
  {
    id: 'hud.scrollUp',
    group: 'hud',
    get title() { return tr('提词向上滚动'); },
    get detail() { return tr('鼠标穿透或双屏演讲工作台下均可直接翻看超长口播稿'); },
    defaultAccelerator: 'Alt+Command+Up',
  },
  {
    id: 'hud.scrollDown',
    group: 'hud',
    get title() { return tr('提词向下滚动'); },
    get detail() { return tr('鼠标穿透或双屏演讲工作台下均可直接翻看超长口播稿'); },
    defaultAccelerator: 'Alt+Command+Down',
  },
  {
    id: 'qa.toggle',
    group: 'qa',
    get title() { return tr('开始 / 停止会议录音'); },
    get detail() { return tr('放映或日常开会时一键静默开启/结束录音，结束后自动提炼纪要与项目 Memory'); },
    defaultAccelerator: 'Alt+Command+L',
  },
  {
    id: 'hud.toggle',
    group: 'window',
    get title() { return tr('显示 / 隐藏提词'); },
    get detail() { return tr('放映态控制顶部浮窗或演讲工作台显隐，备课态控制顶部浮窗'); },
    defaultAccelerator: 'Alt+Command+H',
  },
  {
    id: 'hud.dragToggle',
    group: 'window',
    get title() { return tr('解锁 / 锁定顶部浮窗拖动'); },
    get detail() { return tr('拖到靠近哪条边就停在哪边；跨屏拖放停在顶部'); },
    defaultAccelerator: 'Alt+Command+M',
  },
  {
    id: 'pace.toggle',
    group: 'pace',
    get title() { return tr('开始 / 暂停计时'); },
    get detail() { return tr('进入放映时会自动开始'); },
    defaultAccelerator: 'Alt+Command+T',
  },
];

export const SHORTCUT_ACTION_IDS: ShortcutActionId[] = SHORTCUT_META.map((m) => m.id);

export const SHORTCUT_META_MAP: Record<ShortcutActionId, ShortcutMeta> = Object.fromEntries(
  SHORTCUT_META.map((m) => [m.id, m]),
) as Record<ShortcutActionId, ShortcutMeta>;

export const SHORTCUT_DEFAULTS: ShortcutBindings = Object.fromEntries(
  SHORTCUT_META.map((m) => [m.id, m.defaultAccelerator]),
) as ShortcutBindings;

export function createDefaultShortcutStatus(): ShortcutStatusMap {
  return Object.fromEntries(SHORTCUT_ACTION_IDS.map((id) => [id, 'ok' as ShortcutStatus])) as ShortcutStatusMap;
}

// Canonical modifier order matches macOS convention: Control (⌃) → Alt (⌥) → Shift (⇧) → Command (⌘).
const MODIFIER_ORDER = ['Control', 'Alt', 'Shift', 'Command'] as const;
type CanonicalModifier = (typeof MODIFIER_ORDER)[number];

const MODIFIER_ALIASES: Record<string, CanonicalModifier> = {
  ctrl: 'Control',
  control: 'Control',
  alt: 'Alt',
  option: 'Alt',
  opt: 'Alt',
  shift: 'Shift',
  cmd: 'Command',
  command: 'Command',
  cmdorctrl: 'Command',
  commandorcontrol: 'Command',
  meta: 'Command',
  super: 'Command',
};

const MODIFIER_SYMBOLS: Record<CanonicalModifier, string> = {
  Control: '⌃',
  Alt: '⌥',
  Shift: '⇧',
  Command: '⌘',
};

const FUNCTION_KEY_RE = /^F([1-9]|1[0-2])$/;

// Electron Accelerator canonical main key names → macOS display glyphs.
const KEY_DISPLAY: Record<string, string> = {
  Up: '↑',
  Down: '↓',
  Left: '←',
  Right: '→',
  Space: 'Space',
  Return: '↩',
  Tab: '⇥',
  Home: '↖',
  End: '↘',
  PageUp: '⇞',
  PageDown: '⇟',
  Plus: '+',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Comma: ',',
  Period: '.',
  Slash: '/',
  Backquote: '`',
};

// Map KeyboardEvent.code (physical key, immune to macOS Option-key character remapping) → Electron Accelerator key token.
const CODE_TO_KEY: Record<string, string> = {
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  Space: 'Space',
  Enter: 'Return',
  Tab: 'Tab',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Comma: ',',
  Period: '.',
  Slash: '/',
  Backquote: '`',
};

const ALLOWED_PUNCTUATION = new Set(['-', '=', '[', ']', '\\', ';', "'", ',', '.', '/', '`']);

const KEY_ALIASES: Record<string, string> = {
  arrowup: 'Up',
  up: 'Up',
  arrowdown: 'Down',
  down: 'Down',
  arrowleft: 'Left',
  left: 'Left',
  arrowright: 'Right',
  right: 'Right',
  space: 'Space',
  spacebar: 'Space',
  return: 'Return',
  enter: 'Return',
  tab: 'Tab',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  minus: '-',
  equal: '=',
  comma: ',',
  period: '.',
  slash: '/',
  backslash: '\\',
  semicolon: ';',
  quote: "'",
  bracketleft: '[',
  bracketright: ']',
  backquote: '`',
};

export type ShortcutPlatform = 'darwin' | 'win32' | 'linux';

export function detectShortcutPlatform(): ShortcutPlatform {
  const proc = (globalThis as { process?: { platform?: unknown } }).process;
  if (typeof proc?.platform === 'string') {
    if (proc.platform === 'darwin' || proc.platform === 'win32' || proc.platform === 'linux') {
      return proc.platform;
    }
    return 'linux';
  }
  const globalApi = (globalThis as { api?: { platform?: unknown } }).api;
  if (globalApi?.platform === 'darwin' || globalApi?.platform === 'win32' || globalApi?.platform === 'linux') {
    return globalApi.platform;
  }
  if (typeof navigator !== 'undefined') {
    const raw = `${navigator.platform || ''} ${navigator.userAgent || ''}`.toLowerCase();
    if (raw.includes('win')) return 'win32';
    if (raw.includes('linux')) return 'linux';
    if (raw.includes('mac')) return 'darwin';
  }
  return 'darwin';
}

// macOS system & ubiquitous app shortcuts that must never be hijacked globally.
const RESERVED_ACCELERATORS_DARWIN: Record<string, string> = {
  get 'Command+Tab'() { return tr('系统切换应用快捷键'); },
  get 'Command+Space'() { return tr('系统聚焦搜索快捷键'); },
  get 'Command+Q'() { return tr('系统退出应用快捷键'); },
  get 'Command+W'() { return tr('系统关闭窗口快捷键'); },
  get 'Command+H'() { return tr('系统隐藏窗口快捷键'); },
  get 'Command+M'() { return tr('系统最小化窗口快捷键'); },
  get 'Command+C'() { return tr('系统复制快捷键'); },
  get 'Command+V'() { return tr('系统粘贴快捷键'); },
  get 'Command+X'() { return tr('系统剪切快捷键'); },
  get 'Command+A'() { return tr('系统全选快捷键'); },
  get 'Command+Z'() { return tr('系统撤销快捷键'); },
  get 'Shift+Command+Z'() { return tr('系统重做快捷键'); },
  get 'Command+,'() { return tr('Auro 系统设置快捷键'); },
};

// Windows / Linux system & ubiquitous app shortcuts that must never be hijacked globally.
// Keys follow canonical MODIFIER_ORDER: Control -> Alt -> Shift -> Command.
const RESERVED_ACCELERATORS_NON_DARWIN: Record<string, string> = {
  get 'Alt+Tab'() { return tr('系统切换应用快捷键'); },
  get 'Alt+F4'() { return tr('系统关闭窗口快捷键'); },
  get 'Control+Q'() { return tr('系统退出应用快捷键'); },
  get 'Control+W'() { return tr('系统关闭窗口快捷键'); },
  get 'Control+C'() { return tr('系统复制快捷键'); },
  get 'Control+V'() { return tr('系统粘贴快捷键'); },
  get 'Control+X'() { return tr('系统剪切快捷键'); },
  get 'Control+A'() { return tr('系统全选快捷键'); },
  get 'Control+Z'() { return tr('系统撤销快捷键'); },
  get 'Control+Y'() { return tr('系统重做快捷键'); },
  get 'Control+Shift+Z'() { return tr('系统重做快捷键'); },
  get 'Control+,'() { return tr('Auro 系统设置快捷键'); },
};

function canonicalizeKeyToken(raw: string): string | null {
  const token = raw.trim();
  if (!token) return null;
  if (/^[a-zA-Z]$/.test(token)) return token.toUpperCase();
  if (/^[0-9]$/.test(token)) return token;
  const upper = token.toUpperCase();
  if (FUNCTION_KEY_RE.test(upper)) return upper;
  if (ALLOWED_PUNCTUATION.has(token)) return token;
  const alias = KEY_ALIASES[token.toLowerCase()];
  return alias ?? null;
}

export function normalizeAccelerator(input: string): string | null {
  if (typeof input !== 'string') return null;
  const parts = input
    .split('+')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return null;

  const mods = new Set<CanonicalModifier>();
  let mainKey: string | null = null;

  for (const part of parts) {
    const mod = MODIFIER_ALIASES[part.toLowerCase()];
    if (mod) {
      if (mods.has(mod)) return null;
      mods.add(mod);
      continue;
    }
    if (mainKey !== null) return null; // more than one non-modifier key
    const canonicalKey = canonicalizeKeyToken(part);
    if (!canonicalKey) return null;
    mainKey = canonicalKey;
  }

  if (!mainKey) return null;
  const orderedMods = MODIFIER_ORDER.filter((m) => mods.has(m));
  return [...orderedMods, mainKey].join('+');
}

export function normalizePlatformAccelerator(
  input: string | null | undefined,
  platform: ShortcutPlatform = detectShortcutPlatform(),
): string | null {
  if (typeof input !== 'string') return null;
  const canonical = normalizeAccelerator(input);
  if (!canonical) return null;
  if (platform === 'darwin') return canonical;

  const parts = canonical.split('+');
  const mainKey = parts[parts.length - 1];
  const mods = new Set<CanonicalModifier>();
  for (const mod of parts.slice(0, -1)) {
    if (mod === 'Command' || mod === 'Control') {
      mods.add('Control');
    } else if (mod === 'Alt' || mod === 'Shift') {
      mods.add(mod);
    }
  }
  const orderedMods = MODIFIER_ORDER.filter((m) => mods.has(m));
  return [...orderedMods, mainKey].join('+');
}

export function toPlatformAccelerator(
  accelerator: string,
  platform: ShortcutPlatform = detectShortcutPlatform(),
): string {
  return normalizePlatformAccelerator(accelerator, platform) ?? accelerator;
}

export function formatAcceleratorForPlatform(
  accelerator: ShortcutBinding | undefined,
  platform: ShortcutPlatform = detectShortcutPlatform(),
): string {
  if (!accelerator) return '';
  if (platform === 'darwin') return formatAcceleratorMac(accelerator);
  const normalized = normalizePlatformAccelerator(accelerator, platform);
  if (!normalized) return accelerator;
  const parts = normalized.split('+');
  const mainKey = parts[parts.length - 1];
  const mods = parts.slice(0, -1).map((m) => (m === 'Control' ? 'Ctrl' : m));
  const keyLabel = mainKey === 'Return' ? 'Enter' : mainKey;
  return [...mods, keyLabel].join('+');
}

export type ShortcutValidationResult = { ok: true; accelerator: string } | { ok: false; reason: string };

export function validateShortcutAccelerator(
  input: string,
  platform: ShortcutPlatform = detectShortcutPlatform(),
): ShortcutValidationResult {
  const normalized = normalizeAccelerator(input);
  const platformNormalized = normalizePlatformAccelerator(input, platform);
  if (!normalized || !platformNormalized) {
    return { ok: false, reason: tr('不支持该按键组合，请使用字母、数字、方向键或 F1–F12') };
  }
  const parts = platformNormalized.split('+');
  const mainKey = parts[parts.length - 1];
  const mods = new Set(parts.slice(0, -1));
  const isFunctionKey = FUNCTION_KEY_RE.test(mainKey);

  if (!isFunctionKey) {
    const hasPrimaryModifier = mods.has('Command') || mods.has('Control') || mods.has('Alt');
    if (!hasPrimaryModifier) {
      return {
        ok: false,
        reason:
          platform === 'darwin'
            ? tr('请搭配 ⌘、⌥ 或 ⌃ 修饰键（功能键 F1–F12 可单独使用）')
            : tr('请搭配 Ctrl 或 Alt 修饰键（功能键 F1–F12 可单独使用）'),
      };
    }
  }

  const reservedMap = platform === 'darwin' ? RESERVED_ACCELERATORS_DARWIN : RESERVED_ACCELERATORS_NON_DARWIN;
  const reservedReason = reservedMap[platformNormalized];
  if (reservedReason) {
    return {
      ok: false,
      reason: tr('{0} 为{1}，不可占用', formatAcceleratorForPlatform(platformNormalized, platform), reservedReason),
    };
  }

  return { ok: true, accelerator: normalized };
}

export interface KeyEventLike {
  code: string;
  key: string;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
}

export type RecordedKeyResult =
  | { kind: 'modifier-only'; preview: string }
  | { kind: 'cancel' }
  | { kind: 'clear' }
  | { kind: 'ok'; accelerator: string }
  | { kind: 'invalid'; reason: string };

const MODIFIER_CODES = new Set([
  'ControlLeft',
  'ControlRight',
  'AltLeft',
  'AltRight',
  'ShiftLeft',
  'ShiftRight',
  'MetaLeft',
  'MetaRight',
  'OSLeft',
  'OSRight',
]);

function keyTokenFromCode(code: string): string | null {
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (/^F([1-9]|1[0-2])$/.test(code)) return code;
  return CODE_TO_KEY[code] ?? null;
}

export function eventToAccelerator(
  e: KeyEventLike,
  platform: ShortcutPlatform = detectShortcutPlatform(),
): RecordedKeyResult {
  const hasAnyMod = e.ctrlKey || e.altKey || e.shiftKey || e.metaKey;

  if (!hasAnyMod && (e.code === 'Escape' || e.key === 'Escape')) {
    return { kind: 'cancel' };
  }
  if (!hasAnyMod && (e.code === 'Backspace' || e.code === 'Delete' || e.key === 'Backspace' || e.key === 'Delete')) {
    return { kind: 'clear' };
  }

  const mods: CanonicalModifier[] = [];
  if (e.ctrlKey) mods.push('Control');
  if (e.altKey) mods.push('Alt');
  if (e.shiftKey) mods.push('Shift');
  if (e.metaKey) mods.push('Command');

  if (MODIFIER_CODES.has(e.code) || e.key === 'Control' || e.key === 'Alt' || e.key === 'Shift' || e.key === 'Meta') {
    const preview = mods.map((m) => MODIFIER_SYMBOLS[m]).join('');
    return { kind: 'modifier-only', preview };
  }

  // Always prefer physical e.code so macOS Option-key dead/extended chars (¡, ß, ¬…) never break recording.
  const mainKey = keyTokenFromCode(e.code) ?? canonicalizeKeyToken(e.key);
  if (!mainKey) {
    return { kind: 'invalid', reason: tr('不支持该按键，请改用字母、数字、方向键或 F1–F12') };
  }

  const raw = [...mods, mainKey].join('+');
  const validated = validateShortcutAccelerator(raw, platform);
  if (!validated.ok) return { kind: 'invalid', reason: validated.reason };
  return { kind: 'ok', accelerator: validated.accelerator };
}

export function formatAcceleratorMac(accelerator: ShortcutBinding | undefined): string {
  if (!accelerator) return '';
  const normalized = normalizeAccelerator(accelerator);
  if (!normalized) return accelerator;
  const parts = normalized.split('+');
  const mainKey = parts[parts.length - 1];
  const modGlyphs = parts
    .slice(0, -1)
    .map((m) => MODIFIER_SYMBOLS[m as CanonicalModifier] ?? m)
    .join('');
  const keyGlyph = KEY_DISPLAY[mainKey] ?? mainKey;
  return `${modGlyphs}${keyGlyph}`;
}

// Resolve a single shortcut's display string from bindings (respects explicit null as empty string).
export function formatShortcutHint(bindings: Partial<ShortcutBindings> | undefined, id: ShortcutActionId): string {
  const value = bindings && id in bindings ? bindings[id] : SHORTCUT_DEFAULTS[id];
  return formatAcceleratorMac(value ?? null);
}

export function findShortcutConflict(
  bindings: ShortcutBindings,
  targetId: ShortcutActionId,
  candidateAccelerator: string,
  platform: ShortcutPlatform = detectShortcutPlatform(),
): ShortcutActionId | null {
  const normalized = normalizePlatformAccelerator(candidateAccelerator, platform);
  if (!normalized) return null;
  for (const id of SHORTCUT_ACTION_IDS) {
    if (id === targetId) continue;
    const current = bindings[id];
    if (current && normalizePlatformAccelerator(current, platform) === normalized) {
      return id;
    }
  }
  return null;
}

export function resolveShortcutBindings(
  stored?: ShortcutPatch | null,
  platform: ShortcutPlatform = detectShortcutPlatform(),
): ShortcutBindings {
  const result: ShortcutBindings = { ...SHORTCUT_DEFAULTS };
  if (!stored || typeof stored !== 'object') return result;

  // Apply explicit overrides first (valid strings or explicit null for disabled).
  for (const id of SHORTCUT_ACTION_IDS) {
    if (!(id in stored)) continue;
    const raw = stored[id];
    if (raw === null) {
      result[id] = null;
      continue;
    }
    if (typeof raw === 'string') {
      const check = validateShortcutAccelerator(raw, platform);
      if (check.ok) result[id] = check.accelerator;
    }
  }

  // Guard against duplicate effective bindings (including Control vs Command equivalence on non-darwin):
  // keep the first valid owner, disable duplicates.
  const seen = new Set<string>();
  for (const id of SHORTCUT_ACTION_IDS) {
    const acc = result[id];
    if (!acc) continue;
    const effective = normalizePlatformAccelerator(acc, platform);
    if (!effective || seen.has(effective)) {
      result[id] = null;
    } else {
      seen.add(effective);
    }
  }

  return result;
}

export function isShortcutCustomized(
  bindings: ShortcutBindings,
  id: ShortcutActionId,
  platform: ShortcutPlatform = detectShortcutPlatform(),
): boolean {
  const cur = bindings[id];
  const def = SHORTCUT_DEFAULTS[id];
  if (cur === null || def === null) return cur !== def;
  return normalizePlatformAccelerator(cur, platform) !== normalizePlatformAccelerator(def, platform);
}

export function hasAnyCustomShortcut(
  bindings: ShortcutBindings,
  platform: ShortcutPlatform = detectShortcutPlatform(),
): boolean {
  return SHORTCUT_ACTION_IDS.some((id) => isShortcutCustomized(bindings, id, platform));
}
