import { tr } from '../../../electron/i18n';
import { theme as antdThemeApi, type ThemeConfig } from 'antd';
import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type CSSProperties,
  type ReactElement,
  type ReactNode,
} from 'react';
import { APP_FONT_FAMILY, APP_MONO_FAMILY } from '../theme';

export type StudioAppearance = 'light' | 'dark';
export type StudioAppearancePreference = 'system' | StudioAppearance;
export type StudioThemeId = 'default' | 'rose' | 'grove' | 'ocean' | 'ember' | 'iris';

export interface StudioThemeMeta {
  id: StudioThemeId;
  name: string;
  desc: string;
  light: {
    bg: string;
    card: string;
    border: string;
    text: string;
    primary: string;
    primaryText: string;
  };
  dark: {
    bg: string;
    card: string;
    border: string;
    text: string;
    primary: string;
    primaryText: string;
  };
}

export const STUDIO_THEMES: readonly StudioThemeMeta[] = [
  {
    id: 'default',
    get name() { return tr('默认'); },
    get desc() { return tr('素纸 · 曜黑'); },
    light: {
      bg: '#fcfcfc',
      card: '#ffffff',
      border: '#e4e4e7',
      text: '#18181b',
      primary: '#1b4ed8',
      primaryText: '#ffffff',
    },
    dark: {
      bg: '#000000',
      card: '#111111',
      border: '#262626',
      text: '#f5f5f5',
      primary: '#346bf1',
      primaryText: '#ffffff',
    },
  },
  {
    id: 'rose',
    get name() { return tr('绯纸'); },
    get desc() { return tr('暖粉纸面 · 梅紫夜'); },
    light: {
      bg: '#fdf7fd',
      card: '#faf3fb',
      border: '#eee1ed',
      text: '#501854',
      primary: '#db2777',
      primaryText: '#ffffff',
    },
    dark: {
      bg: '#1f1a24',
      card: '#29232d',
      border: '#342c3c',
      text: '#f9f8fb',
      primary: '#a3004c',
      primaryText: '#f7d6e6',
    },
  },
  {
    id: 'grove',
    get name() { return tr('林雾'); },
    get desc() { return tr('森林绘图纸 · 墨绿夜'); },
    light: {
      bg: '#f3f7f4',
      card: '#ecefed',
      border: '#cbd5d1',
      text: '#241523',
      primary: '#8f6410',
      primaryText: '#fffaff',
    },
    dark: {
      bg: '#1b2821',
      card: '#2c3832',
      border: '#415f4f',
      text: '#fffaff',
      primary: '#e3b34e',
      primaryText: '#241523',
    },
  },
  {
    id: 'ocean',
    get name() { return tr('深蓝'); },
    get desc() { return tr('海洋蓝晒 · 深海夜'); },
    light: {
      bg: '#f5f7f8',
      card: '#edeff1',
      border: '#cdd4dc',
      text: '#241523',
      primary: '#0a6f75',
      primaryText: '#fffaff',
    },
    dark: {
      bg: '#17212b',
      card: '#25303b',
      border: '#405567',
      text: '#fffaff',
      primary: '#5bd0d6',
      primaryText: '#17212b',
    },
  },
  {
    id: 'ember',
    get name() { return tr('琥珀'); },
    get desc() { return tr('暖羊皮纸 · 焦糖铜'); },
    light: {
      bg: '#f9f7f5',
      card: '#f1efee',
      border: '#ddd2ce',
      text: '#241523',
      primary: '#b23535',
      primaryText: '#fffaff',
    },
    dark: {
      bg: '#291e1a',
      card: '#3a2e2a',
      border: '#664c3f',
      text: '#fffaff',
      primary: '#f78a7a',
      primaryText: '#291e1a',
    },
  },
  {
    id: 'iris',
    get name() { return tr('鸢尾'); },
    get desc() { return tr('淡紫墨纸 · 靛紫夜'); },
    light: {
      bg: '#f8f7f9',
      card: '#f0eff2',
      border: '#d6d1de',
      text: '#241523',
      primary: '#a82c87',
      primaryText: '#fffaff',
    },
    dark: {
      bg: '#1d1929',
      card: '#2e293c',
      border: '#4d4366',
      text: '#fffaff',
      primary: '#f099d8',
      primaryText: '#1d1929',
    },
  },
] as const;

const STORAGE_APPEARANCE = 'studio.theme.appearance';
const STORAGE_THEME = 'studio.theme.palette';
const STORAGE_CONTRAST = 'studio.theme.contrast';
const STUDIO_THEME_EVENT = 'aside:studio-theme-change';

function notifyThemeChange(): void {
  try {
    window.dispatchEvent(new Event(STUDIO_THEME_EVENT));
  } catch {
    /* ignore */
  }
}

function readStorage<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  try {
    const raw = localStorage.getItem(key) as T | null;
    if (raw && allowed.includes(raw)) return raw;
  } catch {
    /* ignore storage failures */
  }
  return fallback;
}

function readContrast(): number {
  try {
    const raw = Number(localStorage.getItem(STORAGE_CONTRAST));
    if (Number.isFinite(raw) && raw >= 70 && raw <= 150) return Math.round(raw);
  } catch {
    /* ignore */
  }
  return 100;
}

export function buildStudioAntdTheme(
  appearance: StudioAppearance,
  themeId: StudioThemeId,
): ThemeConfig {
  const meta = STUDIO_THEMES.find((t) => t.id === themeId) ?? STUDIO_THEMES[0];
  const palette = appearance === 'dark' ? meta.dark : meta.light;
  const isDark = appearance === 'dark';

  return {
    algorithm: isDark ? antdThemeApi.darkAlgorithm : antdThemeApi.defaultAlgorithm,
    token: {
      fontFamily: APP_FONT_FAMILY,
      fontFamilyCode: APP_MONO_FAMILY,
      fontSize: 14,
      fontSizeSM: 13,
      fontSizeLG: 15,
      fontSizeXL: 17,
      fontSizeHeading1: 22,
      fontSizeHeading2: 17,
      fontSizeHeading3: 15,
      fontSizeHeading4: 14,
      fontSizeHeading5: 13,
      lineHeight: 21 / 14,
      fontWeightStrong: 600,
      controlHeight: 32,
      controlHeightSM: 28,
      colorPrimary: palette.primary,
      colorSuccess: '#00bc7d',
      colorWarning: '#fe9a00',
      colorError: isDark ? '#fb414a' : '#fb2c36',
      colorInfo: '#2b7fff',
      colorBgLayout: palette.bg,
      colorBgContainer: palette.card,
      colorBgElevated: isDark ? (themeId === 'default' ? '#141414' : palette.card) : '#ffffff',
      colorBorder: palette.border,
      colorBorderSecondary: isDark ? 'rgba(255, 255, 255, 0.08)' : palette.border,
      colorText: palette.text,
      borderRadius: 8,
      borderRadiusXS: 4,
      borderRadiusSM: 6,
      borderRadiusLG: 12,
      boxShadowSecondary: isDark
        ? '0 24px 64px -20px rgba(0, 0, 0, 0.85)'
        : '0 16px 40px -20px rgba(0, 0, 0, 0.2)',
    },
    components: {
      Button: {
        fontWeight: 500,
        contentFontSizeSM: 12.5,
        primaryColor: palette.primaryText,
        defaultShadow: 'none',
        primaryShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.16)',
      },
      Input: {
        activeShadow: 'none',
      },
      Modal: {
        borderRadiusLG: 16,
        contentBg: isDark ? (themeId === 'default' ? '#111111' : palette.card) : '#ffffff',
        headerBg: 'transparent',
      },
      Drawer: {
        colorBgElevated: isDark ? (themeId === 'default' ? '#111111' : palette.card) : '#ffffff',
      },
      Popover: {
        borderRadiusLG: 12,
      },
      Dropdown: {
        fontSize: 12.5,
        lineHeight: 18 / 12.5,
        paddingBlock: 5,
        controlPaddingHorizontal: 8,
        borderRadiusLG: 10,
        borderRadiusSM: 6,
      },
      Select: {
        optionFontSize: 12.5,
        optionLineHeight: '18px',
        optionPadding: '5px 8px',
        optionHeight: 28,
        borderRadiusLG: 10,
        borderRadiusSM: 6,
      },
      Tooltip: {
        fontSize: 12,
        borderRadius: 7,
      },
      Menu: {
        fontSize: 12.5,
        itemHeight: 30,
        itemBorderRadius: 6,
      },
    },
  };
}

export function buildContrastStyle(contrast: number): CSSProperties {
  const clamped = Math.max(70, Math.min(150, Math.round(contrast)));
  const base = Math.min(clamped, 100);
  const boost = Math.max(clamped - 100, 0);
  const borderBoost = boost / 4;
  return {
    '--appearance-contrast-base': `${base}%`,
    '--appearance-contrast-boost': `${boost}%`,
    '--appearance-contrast-border-boost': `${borderBoost}%`,
  } as CSSProperties;
}

const APPEARANCE_PREFS = ['system', 'light', 'dark'] as const;

function readSystemAppearance(): StudioAppearance {
  try {
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    }
  } catch {
    /* ignore */
  }
  return 'light';
}

export interface StudioThemeState {
  appearance: StudioAppearance;
  appearancePref: StudioAppearancePreference;
  themeId: StudioThemeId;
  contrast: number;
  setAppearance(next: StudioAppearancePreference): void;
  setThemeId(next: StudioThemeId): void;
  setContrast(next: number): void;
  contrastStyle: CSSProperties;
  antdTheme: ThemeConfig;
}

const StudioThemeContext = createContext<StudioThemeState | null>(null);
const EMPTY_STYLE: CSSProperties = {};
const EMPTY_ANTD_THEME: ThemeConfig = {};
const THEME_IDS = ['default', 'rose', 'grove', 'ocean', 'ember', 'iris'] as const;

function useStudioThemeController(enabled: boolean): StudioThemeState {
  const [appearancePref, setAppearancePrefState] = useState<StudioAppearancePreference>(() =>
    enabled ? readStorage(STORAGE_APPEARANCE, APPEARANCE_PREFS, 'system') : 'system',
  );
  const [systemAppearance, setSystemAppearance] = useState<StudioAppearance>(() =>
    enabled ? readSystemAppearance() : 'light',
  );
  const [themeId, setThemeIdState] = useState<StudioThemeId>(() =>
    enabled ? readStorage(STORAGE_THEME, THEME_IDS, 'default') : 'default',
  );
  const [contrast, setContrastState] = useState<number>(() => (enabled ? readContrast() : 100));

  useEffect(() => {
    if (!enabled) return;
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => setSystemAppearance(mq.matches ? 'dark' : 'light');
    onChange();
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [enabled]);

  useEffect(() => {
    if (!enabled) return;
    const sync = () => {
      setAppearancePrefState(readStorage(STORAGE_APPEARANCE, APPEARANCE_PREFS, 'system'));
      setThemeIdState(readStorage(STORAGE_THEME, THEME_IDS, 'default'));
      setContrastState(readContrast());
    };
    window.addEventListener(STUDIO_THEME_EVENT, sync);
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener(STUDIO_THEME_EVENT, sync);
      window.removeEventListener('storage', sync);
    };
  }, [enabled]);

  const setAppearance = useCallback((next: StudioAppearancePreference) => {
    setAppearancePrefState(next);
    try {
      localStorage.setItem(STORAGE_APPEARANCE, next);
    } catch {
      /* ignore */
    }
    notifyThemeChange();
  }, []);

  const setThemeId = useCallback((next: StudioThemeId) => {
    setThemeIdState(next);
    try {
      localStorage.setItem(STORAGE_THEME, next);
    } catch {
      /* ignore */
    }
    notifyThemeChange();
  }, []);

  const setContrast = useCallback((next: number) => {
    const clamped = Math.max(70, Math.min(150, Math.round(next)));
    setContrastState(clamped);
    try {
      localStorage.setItem(STORAGE_CONTRAST, String(clamped));
    } catch {
      /* ignore */
    }
    notifyThemeChange();
  }, []);

  const appearance: StudioAppearance = appearancePref === 'system' ? systemAppearance : appearancePref;
  const contrastStyle = useMemo(
    () => (enabled ? buildContrastStyle(contrast) : EMPTY_STYLE),
    [enabled, contrast],
  );
  const antdTheme = useMemo(
    () => (enabled ? buildStudioAntdTheme(appearance, themeId) : EMPTY_ANTD_THEME),
    [enabled, appearance, themeId],
  );

  return useMemo(
    () => ({
      appearance,
      appearancePref,
      themeId,
      contrast,
      setAppearance,
      setThemeId,
      setContrast,
      contrastStyle,
      antdTheme,
    }),
    [appearance, appearancePref, themeId, contrast, setAppearance, setThemeId, setContrast, contrastStyle, antdTheme],
  );
}

export function StudioThemeProvider({ children }: { children: ReactNode }): ReactElement {
  const value = useStudioThemeController(true);
  return createElement(StudioThemeContext.Provider, { value }, children);
}

export function useStudioTheme(): StudioThemeState {
  const ctx = useContext(StudioThemeContext);
  const fallback = useStudioThemeController(ctx === null);
  return ctx ?? fallback;
}

export type StudioContextChipKind =
  | 'doc-pdf'
  | 'doc-word'
  | 'doc-slides'
  | 'doc-spreadsheet'
  | 'image'
  | 'video'
  | 'file';

export function classifyAttachmentChipKind(name: string): StudioContextChipKind {
  const lower = name.toLowerCase();
  if (lower.endsWith('.pdf')) return 'doc-pdf';
  if (lower.endsWith('.doc') || lower.endsWith('.docx')) return 'doc-word';
  if (lower.endsWith('.ppt') || lower.endsWith('.pptx') || lower.endsWith('.key')) {
    return 'doc-slides';
  }
  if (lower.endsWith('.xls') || lower.endsWith('.xlsx') || lower.endsWith('.csv') || lower.endsWith('.tsv')) {
    return 'doc-spreadsheet';
  }
  if (/\.(png|jpe?g|webp|gif|svg|avif|bmp)$/i.test(lower)) return 'image';
  if (/\.(mp4|m4v|webm|mov)$/i.test(lower)) return 'video';
  return 'file';
}
