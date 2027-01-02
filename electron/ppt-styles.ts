// Pure Node helpers for parsing /solution-ppt style libraries, assembling HTML decks,
// reconciling page numbers / chapter bars / branding, adjusting paired step+arrow groups,
// and checking sample-text residue. Kept free of Electron imports so unit tests run directly.

import { tr, translateFor, uiLocale, type UiLocale } from './i18n';
import { englishLayoutsMarkdown } from './studio-locale';
import { englishTemplateHtml, englishTemplateTokens } from './template-preview';
import { sampleText } from './locales/samples-en';
import { styles as builtinEnglishStyles } from './locales/studio-en';
import { createHash, randomBytes } from 'crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'fs';
import { parse as parseHtml, parseFragment, serialize, type DefaultTreeAdapterTypes } from 'parse5';
import * as path from 'path';
import { isBuiltinIconId } from './builtin-icons';
import {
  isDangerousInlineCssStyle,
  sanitizeStyleSheetCss,
  SVG_CSS_SANITIZE_OPTIONS,
} from './css-sanitize';
import {
  BuiltinPptStyleId,
  DeckCheckIssue,
  LayoutMeta,
  PptStyleId,
  SlideChromeMode,
  StudioSlotSummary,
  StyleCatalog,
  StyleDetail,
  TemplateSlideLayoutMeta,
} from './types';

export const DEFAULT_BUILTIN_STYLE_ID: BuiltinPptStyleId = 'cobalt-white';

export const BUILTIN_STYLE_IDS: BuiltinPptStyleId[] = [
  'cobalt-white',
  'obsidian-editorial',
  'teal-paper',
  'ink-grid',
  'violet-pioneer',
  'vitality-green',
  'soft-glow-editorial',
  'cobalt-risograph',
];

// Maps retired built-in IDs and promoted custom template IDs to current built-ins so existing projects resolve seamlessly.
export const LEGACY_BUILTIN_STYLE_ALIASES: Record<string, BuiltinPptStyleId> = {
  'azure-white': 'cobalt-white',
  'navy-red-paper': 'obsidian-editorial',
  'ocean-vermilion': 'teal-paper',
  'custom-tpl-4bba35ef882b': 'cobalt-white',
  'custom-tpl-5e46b79030e6': 'obsidian-editorial',
  'custom-tpl-e2df78539a89': 'teal-paper',
  'custom-tpl-eeb09ed9ab80': 'ink-grid',
  'custom-tpl-4c44e513f133': 'violet-pioneer',
  'custom-tpl-2dab7b7ae0a2': 'vitality-green',
  'custom-tpl-14041797af25': 'soft-glow-editorial',
  'custom-tpl-60ca25a19a67': 'cobalt-risograph',
};

export function normalizeStyleId(styleId: PptStyleId): PptStyleId {
  return LEGACY_BUILTIN_STYLE_ALIASES[styleId] ?? styleId;
}

export const AUTO_LAYOUT_ID = 'auto';

export function isAutoLayout(layoutId?: string): boolean {
  return !layoutId || layoutId === 'auto' || layoutId === 'custom';
}

export interface StylePreset {
  id: PptStyleId;
  name: string;
  vibe: string;
  suitableFor: string;
  accentColor: string;
  pageBg: string;
  palette: string[];
  dnaSummary: string;
  source: 'builtin' | 'custom';
  createdAt?: string;
  updatedAt?: string;
  sourceProjectId?: string;
  sampleTextTokens?: string[];
  keepTextTokens?: string[];
  themeOverrides?: Record<string, string>;
  defaultPlaybookId?: string;
}

export interface CustomStyleManifest {
  id: string;
  name: string;
  vibe: string;
  suitableFor: string;
  accentColor: string;
  pageBg: string;
  palette?: string[];
  dnaSummary?: string;
  source: 'custom';
  createdAt: string;
  updatedAt: string;
  sourceProjectId?: string;
  sampleTextTokens?: string[];
  keepTextTokens?: string[];
  themeOverrides?: Record<string, string>;
  defaultPlaybookId?: string;
  version?: number;
}

export const STYLE_PRESETS: Record<BuiltinPptStyleId, StylePreset> = {
  'cobalt-white': {
    id: 'cobalt-white',
    name: '钴蓝极白 · 科技白皮书',
    vibe: '高对比电光钴蓝与极简纯白，兼具深邃暗夜科技张力',
    suitableFor: '技术白皮书、工业软件、云平台架构、企业数字化方案与高管战略汇报',
    accentColor: '#1B1AB4',
    pageBg: '#FFFFFF',
    palette: ['#1B1AB4', '#040A68', '#5262FF', '#EAEBF9', '#05050A', '#FFFFFF'],
    dnaSummary:
      '纯白(#FFFFFF)主画布搭配高饱和电光钴蓝(#1B1AB4)与深午夜蓝(#040A68)/曜石黑(#05050A)撞色章节页，采用极粗无衬线双色大标题、20px大圆角浅紫蓝(#EAEBF9)无边框卡片、钴蓝圆形序号徽标、实心钴蓝底部结论横条及暗夜蓝光3D玻璃科技配图。',
    source: 'builtin',
    sampleTextTokens: [
      '品牌名称',
      '智联云数平台解决方案',
      '技术白皮书',
      '多维数据架构演进',
      '张明远',
      'contact@example.com',
      'www.example.com',
    ],
    keepTextTokens: ['目录', 'CONTENTS', 'PART', 'THANK YOU', '关于我们', '联系我们'],
  },
  'obsidian-editorial': {
    id: 'obsidian-editorial',
    name: '曜石黑 · 瑞士编辑极简',
    vibe: '极简克制、黑白高对比、瑞士编辑质感、理性权威',
    suitableFor: 'AI 科技白皮书、战略洞察报告、商业模式与 ROI 汇报、高端 B2B 解决方案发布',
    accentColor: '#0A0A0A',
    pageBg: '#FFFFFF',
    palette: ['#0A0A0A', '#262626', '#595959', '#E5E5E3', '#F4F4F3', '#FFFFFF'],
    dnaSummary:
      '纯白画布(#FFFFFF) + 曜石黑(#0A0A0A)强对比实块 + 浅暖灰(#F4F4F3)无边卡片与细灰描边(#D4D4D2)双态层级，大字号瑞士编辑风排版与双色金句，仅在封面/章节配图使用暖橙冰蓝虹彩颗粒感渐变球体作唯一视觉彩点。',
    source: 'builtin',
    sampleTextTokens: [
      '品牌名称',
      '数智云帆',
      '智能运营平台',
      '智能运营平台解决方案',
      '企业服务事业部',
      '战略咨询团队',
      'contact@example.com',
    ],
    keepTextTokens: ['目录', 'CONTENTS', '核心价值', 'THE VALUE', '合计', 'TOTAL', 'THANK YOU', '下一步行动'],
  },
  'teal-paper': {
    id: 'teal-paper',
    name: '青黛纸白 · 智研编辑',
    vibe: '暖纸白衬线排版，青黛绿克制点睛，顶级智库研究风',
    suitableFor: '行业白皮书、AI与IT战略研究、管理咨询汇报与数据洞察简报',
    accentColor: '#20808D',
    pageBg: '#FBFBF8',
    palette: ['#20808D', '#13343B', '#38B2AC', '#BFE0E4', '#F3F2EC', '#FBFBF8'],
    dnaSummary:
      '暖纸白(#FBFBF8)编辑画布搭配深青黛绿(#20808D)衬线主标题与深青墨(#13343B)反白节奏页，使用暖米灰(#F3F2EC)纯圆角结论条与极细均匀暖灰线框(#DCDAD1)双层嵌套卡片（严禁卡片左侧竖线与顶部粗彩条）承载数据与图表，几何星徽水印与轻盈暖灰页眉页脚，配图为暗调霓虹像素点阵数据山脊风格。',
    source: 'builtin',
    sampleTextTokens: [
      '智研研究院',
      '星穹智库',
      '企业级AI效能研究报告',
      '智能运营平台解决方案',
      'research.example.com',
      '品牌名称',
      '企业智能分析引擎',
    ],
    keepTextTokens: ['目录', 'CONTENTS', '执行摘要', '核心结论', '致谢', 'THANK YOU'],
  },
  'ink-grid': {
    id: 'ink-grid',
    name: '墨黑极简 · 瑞士网格',
    vibe: '极净纯白与炭黑对撞，1px细线零圆角瑞士网格',
    suitableFor: '硬核科技白皮书、企业级平台方案、工业制造数字化与高管战略汇报',
    accentColor: '#141517',
    pageBg: '#FFFFFF',
    palette: ['#141517', '#1E1F21', '#8A8D91', '#EAEBEB', '#FFFFFF'],
    dnaSummary:
      '瑞士国际主义极简黑白灰体系：纯白纸面(#FFFFFF)与深炭黑反白页(#1E1F21)戏剧性交替，全篇零圆角(0px)、无阴影、以1px发丝分割线(#D0D2D5/#46484C)与非对称左侧章节栏建立严格编辑网格，搭配冷灰数据衬底(#EAEBEB)、极简黑白点线图谱与高空俯拍冷调工业建筑摄影。',
    source: 'builtin',
    sampleTextTokens: ['品牌名称', '智联运营平台', '星枢数据引擎', '示例企业', 'www.example.com'],
    keepTextTokens: ['目录', 'CONTENTS', 'THANK YOU', '感谢聆听'],
  },
  'violet-pioneer': {
    id: 'violet-pioneer',
    name: '电光紫 · 黑白先锋咨询',
    vibe: '极简黑白撞电光紫，先锋科技战略洞察气质',
    suitableFor: '科技趋势发布、战略咨询汇报、年度技术愿景、AI 与数字化转型提案',
    accentColor: '#A100FF',
    pageBg: '#FFFFFF',
    palette: ['#A100FF', '#7500C0', '#000000', '#F4F4F5', '#FFFFFF'],
    dnaSummary:
      '极简纯白(#FFFFFF)与纯黑(#000000)强对比双底色体系，以高饱和电光紫(#A100FF)及深紫(#7500C0)作为唯一品牌强调色；零圆角瑞士社论排版，依靠纯平色面与1px极细结构线构建秩序（严禁卡片顶部或左侧单边加粗装饰色条），搭配30/70与50/50黑白撞色硬切分栏、与全宽结论条无缝融合的左下角电光紫锐利折角符号(>)，配图采用浅画廊灰(#F2F2F4)底上的虹彩电光紫/品红液态玻璃3D先锋艺术视觉。',
    source: 'builtin',
    sampleTextTokens: [
      '星澜咨询',
      'XINGLAN STRATEGY',
      '智能自主运营平台',
      '2026 技术愿景报告',
      '星澜研究院',
      '品牌名称',
      '智能运营平台',
    ],
    keepTextTokens: ['目录', 'CONTENTS', 'THANK YOU', '致谢', '未来演进', '01', '02', '03', '04'],
  },
  'vitality-green': {
    id: 'vitality-green',
    name: '锐黑生机绿 · 科技趋势报告',
    vibe: '瑞士编辑网格、锐黑超粗排版与生机绿圆点徽记的国际顶级咨询报告风',
    suitableFor: '行业趋势白皮书、年度科技洞察、战略咨询汇报、高层决策框架与解决方案发布',
    accentColor: '#76BC21',
    pageBg: '#FFFFFF',
    palette: ['#76BC21', '#0D0E10', '#2896C8', '#CFE0EC', '#F1F2F4', '#FFFFFF'],
    dnaSummary:
      '纯白#FFFFFF与浅冷灰#F4F5F6瑞士网格底色，以锐黑#0D0E10超粗紧凑无衬线标题搭配衬线斜体眉标，标志性视觉签名为左侧1.5px灰细竖线配生机绿#76BC21实心圆点、蓝/灰/青三色浅底胶囊顶框图表板（#CFE0EC/#DEDED9/#CBE1DB）及5px粗黑横线；卡片与摘要统一采用细全边框、浅底色块与实心圆点锚点（禁用前端式单边粗色条）；配图采用金属铬质感几何切片雕塑叠翠绿/天青/纯黑/纯白波点矩阵。',
    source: 'builtin',
    sampleTextTokens: [
      '品牌名称',
      '前沿科技研究院',
      '智算运营平台',
      '智算平台解决方案',
      '企业级智能运营平台',
      '未来产业洞察报告',
      '2026 年度技术趋势与落地蓝图',
      'contact@example.com',
    ],
    keepTextTokens: ['目录', 'CONTENTS', '致谢', 'THANK YOU', 'Q&A', '图 1', 'Figure 1', '核心结论', '关键洞察'],
  },
  'soft-glow-editorial': {
    id: 'soft-glow-editorial',
    name: '柔光编辑 · 年度趋势洞察',
    vibe: '出版级极简编辑风 · 柔光放射几何 · 克制四色数据可视化',
    suitableFor: '年度趋势报告、战略洞察、咨询汇报与高阶企业方案',
    accentColor: '#19A1B1',
    pageBg: '#F6F3EE',
    palette: ['#19A1B1', '#F6F3EE', '#282A27', '#B084E6', '#BDC852', '#F5945C'],
    dnaSummary:
      '源自年度研究报告的出版级极简编辑风：温润亚麻纸白画布（#F6F3EE）叠加纯净白底大圆角容器（#FFFFFF，统一 1px 细描边，严禁任何单边粗彩线），无底框宽字距眉标、极简两位页码与衬线页脚，四色语义仅克制用于数据可视化本身。',
    source: 'builtin',
    sampleTextTokens: ['智汇研究院', '智能运营平台解决方案', '2026 年度趋势报告', '品牌名称', '示例数据，仅供参考'],
    keepTextTokens: ['目录', 'CONTENTS', 'THANK YOU'],
  },
  'cobalt-risograph': {
    id: 'cobalt-risograph',
    name: '电光蓝 · 暖米纸编辑网格',
    vibe: '瑞士网格 × 孔版印刷撞色 × 杂志衬线体',
    suitableFor: '年度行业趋势报告、产品战略发布、数据洞察汇报、AI 数字化转型方案',
    accentColor: '#0E3BFA',
    pageBg: '#EFEAE2',
    palette: ['#0E3BFA', '#141210', '#EFEAE2', '#FF7326', '#C8C90E', '#CFC3FF', '#A8F0EC'],
    dnaSummary:
      '以电光蓝 #0E3BFA、深炭黑 #141210 与暖米纸 #EFEAE2 为三大基底，搭配 36px 细网格、1.5px 硬朗墨黑描边、胶囊章节标签与高对比杂志衬线标题，点缀活力橙/酸橙黄/柔薰衣草/薄荷青孔版撞色，适合行业趋势报告、战略汇报与数据洞察演示。',
    source: 'builtin',
    sampleTextTokens: ['品牌名称', 'BRAND NAME', '智能运营平台', '星云数智', '智能运营平台趋势报告 2026', '李明远'],
    keepTextTokens: ['目录', 'CONTENTS', '核心结论', 'THANK YOU'],
  },
};

const CJK_FALLBACK_STACK = "'Noto Sans SC','PingFang SC','Hiragino Sans GB','Microsoft YaHei',sans-serif";
const CN_NUMERALS = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十', '十一', '十二'];

let configuredCustomStylesRoot: string | null = null;

export function setCustomStylesRoot(dir: string | null): void {
  configuredCustomStylesRoot = dir ? path.resolve(dir) : null;
  invalidateStyleCache();
}

export function customStylesRoot(): string | null {
  if (process.env.STUDIO_CUSTOM_STYLES_ROOT) {
    return path.resolve(process.env.STUDIO_CUSTOM_STYLES_ROOT);
  }
  return configuredCustomStylesRoot;
}

export function isBuiltinStyleId(v: unknown): v is BuiltinPptStyleId {
  return typeof v === 'string' && BUILTIN_STYLE_IDS.includes(v as BuiltinPptStyleId);
}

export function isSafeStyleId(id: string): boolean {
  return /^[a-z0-9][a-z0-9_-]{1,56}$/i.test(id);
}

export function slugifyStyleId(name: string, fallbackSuffix?: string): string {
  const ascii = (name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28);
  const suffix = (fallbackSuffix || Math.random().toString(36).slice(2, 6))
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 32);
  const base = ascii && ascii.length >= 2 ? `custom-${ascii}` : 'custom-tpl';
  const candidate = suffix ? `${base.slice(0, 56 - suffix.length)}-${suffix}` : base;
  return isBuiltinStyleId(candidate) ? `${candidate}-tpl` : candidate;
}

export function pptStudioRoot(): string {
  const local = path.resolve(__dirname, '..', 'resources', 'ppt-studio');
  if (existsSync(local)) return local;
  const resPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resPath) {
    const packaged = path.join(resPath, 'ppt-studio');
    if (existsSync(packaged)) return packaged;
  }
  return local;
}

export function resolveStyleDir(styleId: PptStyleId): { dir: string; source: 'builtin' | 'custom' } | null {
  if (typeof styleId !== 'string' || !isSafeStyleId(styleId)) return null;
  const canonical = normalizeStyleId(styleId);
  if (isBuiltinStyleId(canonical)) {
    const dir = path.join(pptStudioRoot(), 'styles', canonical);
    return existsSync(dir) ? { dir, source: 'builtin' } : null;
  }
  const cRoot = customStylesRoot();
  if (cRoot) {
    const dir = path.join(cRoot, canonical);
    if (existsSync(path.join(dir, 'manifest.json')) && existsSync(path.join(dir, 'layouts.html'))) {
      return { dir, source: 'custom' };
    }
  }
  return null;
}

export function styleDir(styleId: PptStyleId): string {
  const canonical = normalizeStyleId(styleId);
  const resolved = resolveStyleDir(canonical);
  if (resolved) return resolved.dir;
  return path.join(pptStudioRoot(), 'styles', canonical);
}

export function runtimeDir(): string {
  return path.join(pptStudioRoot(), 'runtime');
}

const customManifestCache = new Map<
  string,
  { mtimeMs: number; size: number; manifest: CustomStyleManifest | null }
>();

export function readCustomStyleManifest(styleId: string): CustomStyleManifest | null {
  const cRoot = customStylesRoot();
  if (!cRoot || !isSafeStyleId(styleId) || isBuiltinStyleId(styleId) || styleId in LEGACY_BUILTIN_STYLE_ALIASES) {
    return null;
  }
  const styleDirPath = path.join(cRoot, styleId);
  const mfPath = path.join(styleDirPath, 'manifest.json');
  const htmlPath = path.join(styleDirPath, 'layouts.html');
  let mfStat;
  try {
    mfStat = statSync(mfPath);
  } catch {
    customManifestCache.delete(styleDirPath);
    return null;
  }
  if (!mfStat.isFile() || !existsSync(htmlPath)) {
    customManifestCache.delete(styleDirPath);
    return null;
  }
  const cached = customManifestCache.get(styleDirPath);
  if (cached && cached.mtimeMs === mfStat.mtimeMs && cached.size === mfStat.size) {
    return cached.manifest ? { ...cached.manifest } : null;
  }
  try {
    const raw = JSON.parse(readFileSync(mfPath, 'utf8')) as Partial<CustomStyleManifest>;
    const accentColor = sanitizeCssColorOrBackground(
      typeof raw.accentColor === 'string' ? raw.accentColor : '',
      '#1A56C2',
    );
    const pageBg = sanitizeCssColorOrBackground(
      typeof raw.pageBg === 'string' ? raw.pageBg : '',
      '#FFFFFF',
    );
    const rawPalette = Array.isArray(raw.palette)
      ? raw.palette
          .map((c) => sanitizeCssColorOrBackground(typeof c === 'string' ? c : '', ''))
          .filter(Boolean)
      : [];
    const themeOverrides = sanitizeThemeOverridesRecord(raw.themeOverrides);
    const parsed: CustomStyleManifest = {
      id: styleId,
      name: String(raw.name || styleId).trim() || styleId,
      vibe: String(raw.vibe || tr('自定义设计系统')).trim(),
      suitableFor: String(raw.suitableFor || tr('通用汇报与方案展示')).trim(),
      accentColor,
      pageBg,
      palette: rawPalette.length > 0 ? rawPalette : [accentColor, pageBg],
      dnaSummary: String(raw.dnaSummary || '').trim(),
      source: 'custom',
      createdAt: String(raw.createdAt || new Date().toISOString()),
      updatedAt: String(raw.updatedAt || raw.createdAt || new Date().toISOString()),
      ...(raw.sourceProjectId ? { sourceProjectId: String(raw.sourceProjectId) } : {}),
      ...(Array.isArray(raw.sampleTextTokens) ? { sampleTextTokens: raw.sampleTextTokens.map(String) } : {}),
      ...(Array.isArray(raw.keepTextTokens) ? { keepTextTokens: raw.keepTextTokens.map(String) } : {}),
      ...(themeOverrides ? { themeOverrides } : {}),
      ...(typeof raw.defaultPlaybookId === 'string' && raw.defaultPlaybookId.trim()
        ? { defaultPlaybookId: raw.defaultPlaybookId.trim() }
        : {}),
      ...(typeof raw.version === 'number' ? { version: raw.version } : {}),
    };
    customManifestCache.set(styleDirPath, {
      mtimeMs: mfStat.mtimeMs,
      size: mfStat.size,
      manifest: parsed,
    });
    return { ...parsed };
  } catch {
    customManifestCache.set(styleDirPath, {
      mtimeMs: mfStat.mtimeMs,
      size: mfStat.size,
      manifest: null,
    });
    return null;
  }
}

function listCustomStyleManifests(): CustomStyleManifest[] {
  const cRoot = customStylesRoot();
  if (!cRoot || !existsSync(cRoot)) return [];
  const entries = readdirSync(cRoot, { withFileTypes: true });
  const manifests: CustomStyleManifest[] = [];
  for (const ent of entries) {
    if (!ent.isDirectory() || !isSafeStyleId(ent.name) || isBuiltinStyleId(ent.name) || ent.name in LEGACY_BUILTIN_STYLE_ALIASES) {
      continue;
    }
    const mf = readCustomStyleManifest(ent.name);
    if (mf) manifests.push(mf);
  }
  return manifests.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function listStyleIds(): PptStyleId[] {
  return [...BUILTIN_STYLE_IDS, ...listCustomStyleManifests().map((m) => m.id)];
}

export function resolveValidStyleId(v: unknown): PptStyleId | null {
  if (typeof v !== 'string' || !v.trim()) return null;
  const canonical = normalizeStyleId(v.trim());
  if (isBuiltinStyleId(canonical)) return canonical;
  return readCustomStyleManifest(canonical) !== null ? canonical : null;
}

export function isValidStyleId(v: unknown): v is PptStyleId {
  return resolveValidStyleId(v) !== null;
}

export function getStylePreset(styleId: PptStyleId): StylePreset {
  const canonical = normalizeStyleId(styleId);
  if (isBuiltinStyleId(canonical)) return STYLE_PRESETS[canonical];
  const mf = readCustomStyleManifest(canonical);
  if (mf) {
    return {
      id: mf.id,
      name: mf.name,
      vibe: mf.vibe,
      suitableFor: mf.suitableFor,
      accentColor: mf.accentColor,
      pageBg: mf.pageBg,
      palette: mf.palette && mf.palette.length > 0 ? mf.palette : [mf.accentColor, mf.pageBg],
      dnaSummary:
        mf.dnaSummary ||
        `底色（${mf.pageBg}）+ 主色（${mf.accentColor}），${mf.vibe}；严格遵循本模板 style.md 的色板、字体字号层级、页框装饰与组件语言。`,
      source: 'custom',
      createdAt: mf.createdAt,
      updatedAt: mf.updatedAt,
      sourceProjectId: mf.sourceProjectId,
      sampleTextTokens: mf.sampleTextTokens,
      keepTextTokens: mf.keepTextTokens,
      ...(mf.themeOverrides ? { themeOverrides: mf.themeOverrides } : {}),
      ...(mf.defaultPlaybookId ? { defaultPlaybookId: mf.defaultPlaybookId } : {}),
    };
  }
  return STYLE_PRESETS[DEFAULT_BUILTIN_STYLE_ID];
}

export function getStyleDnaSummary(styleId: PptStyleId): string {
  return getStylePreset(styleId).dnaSummary;
}

export interface ParsedLayoutEntry {
  meta: LayoutMeta;
  sectionHtml: string;
}

const layoutCache = new Map<string, { headHtml: string; entries: ParsedLayoutEntry[] }>();
let styleCatalogsCache: StyleCatalog[] | null = null;
const styleDocsCache = new Map<
  string,
  { styleMd: string; layoutsMd: string; shellHtml: string; preset: StylePreset }
>();

export function invalidateStyleCache(styleId?: PptStyleId): void {
  if (styleId) {
    layoutCache.delete(styleId);
    layoutCache.delete(normalizeStyleId(styleId));
    styleDocsCache.delete(styleId);
    styleDocsCache.delete(normalizeStyleId(styleId));
    const cRoot = customStylesRoot();
    if (cRoot) {
      customManifestCache.delete(path.join(cRoot, styleId));
      customManifestCache.delete(path.join(cRoot, normalizeStyleId(styleId)));
    }
  } else {
    layoutCache.clear();
    styleDocsCache.clear();
    customManifestCache.clear();
  }
  styleCatalogsCache = null;
  cachedCorpus = null;
}

export function parseLayoutsFromHtml(raw: string): { headHtml: string; entries: ParsedLayoutEntry[] } {
  const stageStart = raw.indexOf('<deck-stage');
  const headHtml = stageStart >= 0 ? raw.slice(0, stageStart) : '';

  const entries: ParsedLayoutEntry[] = [];
  const re = /<!--\s*@layout\s+([^\n]*?)-->\s*(<section\b[\s\S]*?<\/section>)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    const parts = m[1].split('|').map((s) => s.trim());
    const id = parts[0] || '';
    const name = parts[1] || id;
    const usage = parts[2] || '';
    const capPart = parts.find((p) => /^容量[：:]/.test(p)) || parts[3] || '';
    const imgPart = parts.find((p) => /^图片[：:]/.test(p)) || parts[4] || '';
    const sectionHtml = m[2].trim();
    if (!id) continue;
    entries.push({
      meta: {
        id,
        name,
        usage,
        capacity: capPart.replace(/^容量[：:]\s*/, ''),
        images: imgPart.replace(/^图片[：:]\s*/, ''),
        hasImageSlot: /<image-slot\b/i.test(sectionHtml),
        hasUserImageSlot: /<image-slot\b[^>]*data-source=["']user["']/i.test(sectionHtml),
      },
      sectionHtml,
    });
  }

  return { headHtml, entries };
}

function parseStyleLibrary(styleId: PptStyleId): { headHtml: string; entries: ParsedLayoutEntry[] } {
  const canonical = normalizeStyleId(styleId);
  const cached = layoutCache.get(canonical);
  if (cached) return cached;

  const resolved = resolveStyleDir(canonical);
  const htmlPath = resolved
    ? path.join(resolved.dir, 'layouts.html')
    : path.join(pptStudioRoot(), 'styles', DEFAULT_BUILTIN_STYLE_ID, 'layouts.html');
  const raw = readFileSync(htmlPath, 'utf8');
  const parsed = parseLayoutsFromHtml(raw);
  layoutCache.set(canonical, parsed);
  return parsed;
}

export function listStyleCatalogs(): StyleCatalog[] {
  if (styleCatalogsCache) {
    return [...styleCatalogsCache];
  }
  const buildEntry = (preset: StylePreset): StyleCatalog => {
    const { entries } = parseStyleLibrary(preset.id);
    const vTag = preset.updatedAt ? `?v=${encodeURIComponent(preset.updatedAt)}` : '';
    return {
      id: preset.id,
      name: preset.name,
      vibe: preset.vibe,
      suitableFor: preset.suitableFor,
      accentColor: preset.accentColor,
      pageBg: preset.pageBg,
      palette: preset.palette,
      dnaSummary: preset.dnaSummary,
      previewUrl: `studio://styles/${encodeURIComponent(preset.id)}/preview.jpg${vTag}`,
      coverUrl: `studio://styles/${encodeURIComponent(preset.id)}/cover.html${vTag}`,
      layoutsUrl: `studio://styles/${encodeURIComponent(preset.id)}/layouts.html${vTag}`,
      layouts: entries.map((e) => e.meta),
      source: preset.source,
      createdAt: preset.createdAt,
      updatedAt: preset.updatedAt,
      sourceProjectId: preset.sourceProjectId,
      sampleTextTokens: preset.sampleTextTokens,
      keepTextTokens: preset.keepTextTokens,
      ...(preset.defaultPlaybookId ? { defaultPlaybookId: preset.defaultPlaybookId } : {}),
    };
  };

  const builtins = BUILTIN_STYLE_IDS.map((id) => buildEntry(STYLE_PRESETS[id]));
  const customs = listCustomStyleManifests().map((mf) => buildEntry(getStylePreset(mf.id)));
  styleCatalogsCache = [...builtins, ...customs];
  return [...styleCatalogsCache];
}

export function getStyleCatalog(styleId: PptStyleId): StyleCatalog | null {
  const canonical = normalizeStyleId(styleId);
  return listStyleCatalogs().find((c) => c.id === canonical) ?? null;
}

export function getStyleDocs(styleId: PptStyleId): {
  styleMd: string;
  layoutsMd: string;
  shellHtml: string;
  preset: StylePreset;
} {
  const canonical = normalizeStyleId(styleId);
  const cached = styleDocsCache.get(canonical);
  if (cached) return cached;
  const resolved = resolveStyleDir(canonical);
  const dir = resolved ? resolved.dir : styleDir(DEFAULT_BUILTIN_STYLE_ID);
  const readOpt = (f: string) => (existsSync(path.join(dir, f)) ? readFileSync(path.join(dir, f), 'utf8') : '');
  let shellHtml = readOpt('shell.html');
  if (shellHtml && !shellHtml.includes('{{') && !isBuiltinStyleId(canonical)) {
    for (const builtin of BUILTIN_STYLE_IDS) {
      const oldShell = buildStandardPageShell(builtin, 1, 10);
      if (shellHtml.trim() === oldShell || shellHtml.trim() === sanitizeSectionHtml(oldShell).trim()) {
        shellHtml = buildReusableShell(builtin);
        break;
      }
    }
  }
  const docs = {
    styleMd: readOpt('style.md'),
    layoutsMd: readOpt('layouts.md'),
    shellHtml,
    preset: getStylePreset(resolved ? canonical : DEFAULT_BUILTIN_STYLE_ID),
  };
  styleDocsCache.set(canonical, docs);
  return docs;
}

export function readStyleDetail(styleId: PptStyleId): (StyleDetail & { shellHtml: string }) | null {
  const cat = getStyleCatalog(styleId);
  if (!cat) return null;
  const docs = getStyleDocs(styleId);
  const guide = cat.source === 'builtin' ? path.join(styleDir(cat.id), 'style.en.md') : undefined;
  return {
    ...cat,
    styleMd: docs.styleMd,
    ...(guide && existsSync(guide) ? { styleMdEn: readFileSync(guide, 'utf8') } : {}),
    layoutsMd: docs.layoutsMd,
    shellHtml: docs.shellHtml || buildReusableShell(styleId),
  };
}

export function readStyleLayoutEntries(styleId: PptStyleId): Array<{ meta: LayoutMeta; sectionHtml: string }> {
  return parseStyleLibrary(styleId).entries.map((e) => ({
    meta: { ...e.meta },
    sectionHtml: e.sectionHtml,
  }));
}

export function buildLayoutsMarkdown(
  styleName: string,
  layouts: Array<Pick<TemplateSlideLayoutMeta, 'id' | 'name' | 'usage' | 'capacity' | 'images'>>,
): string {
  if (deckTextLanguage(layouts.map(l => l.name).join(' ') || styleName) === 'en') {
    return englishLayoutsMarkdown(styleName, layouts);
  }
  const lines: string[] = [];
  lines.push(`# ${styleName} 版式目录`);
  lines.push('');
  lines.push('| id | 中文名 | 用途 | 内容容量 | 图片 |');
  lines.push('|---|---|---|---|---|');
  for (const l of layouts) {
    const clean = (s: string) => (s || '—').replace(/\|/g, '／').replace(/\r?\n/g, ' ').trim();
    lines.push(`| ${clean(l.id)} | ${clean(l.name)} | ${clean(l.usage)} | ${clean(l.capacity)} | ${clean(l.images || '无')} |`);
  }
  lines.push('');
  lines.push('## 增删数量与箭头说明');
  lines.push('- 步骤链路的步骤块与箭头须成组增删：N 个步骤配 N-1 个箭头，行首行尾不留悬空箭头。');
  lines.push('- 使用 CSS Grid 的多列卡片或步骤行，增删卡片时需同步更新 `grid-template-columns`。');
  lines.push('');
  return lines.join('\n');
}

const EXTERNAL_ASSET_ATTRS_RE = /\bdata-(?:asset-(?:id|sha)|studio-icon(?:-applied)?)\b/i;
const ALWAYS_STRIP_ASSET_ATTR_NAMES = new Set(['data-asset-id', 'data-asset-sha']);
const STUDIO_ICON_ATTR_NAMES = new Set(['data-studio-icon', 'data-studio-icon-applied']);

/**
 * Strips machine-local Asset Library reference attributes (`data-asset-id`, `data-asset-sha`, and
 * private user `ast_*` values on `data-studio-icon` / `data-studio-icon-applied`) before publishing
 * or exporting a custom style template, while preserving inline `<svg>` geometry, packaged `assets/*`
 * image references, and public offline built-in icon IDs (`builtin:ri-*`).
 */
export function stripExternalAssetAttributes(html: string): string {
  if (!html || !EXTERNAL_ASSET_ATTRS_RE.test(html)) return html;
  const frag = parseFragment(html);
  let mutated = false;
  const walk = (container: DefaultTreeAdapterTypes.DocumentFragment | DefaultTreeAdapterTypes.Element): void => {
    for (const child of container.childNodes ?? []) {
      if (!isAstElement(child)) continue;
      if (child.attrs && child.attrs.length > 0) {
        const filtered = child.attrs.filter((a) => {
          const lower = a.name.toLowerCase();
          if (ALWAYS_STRIP_ASSET_ATTR_NAMES.has(lower)) return false;
          if (STUDIO_ICON_ATTR_NAMES.has(lower)) {
            return isBuiltinIconId((a.value || '').trim());
          }
          return true;
        });
        if (filtered.length !== child.attrs.length) {
          child.attrs = filtered;
          mutated = true;
        }
      }
      walk(child);
      if ('content' in child && child.content) {
        walk(child.content);
      }
    }
  };
  walk(frag);
  return mutated ? serializeAstSafely(frag) : html;
}

export function buildCustomLayoutsHtml(params: {
  styleId: string;
  name: string;
  pageBg: string;
  sampleTextTokens?: string[];
  keepTextTokens?: string[];
  layouts: Array<{
    meta: TemplateSlideLayoutMeta;
    sectionHtml: string;
  }>;
}): string {
  const cleanCommentField = (s: string) =>
    sanitizeHtmlCommentText(s || '').replace(/\|/g, '／').trim();
  const sampleTokens = Array.from(
    new Set([
      '品牌名称',
      'BRAND NAME',
      '智能运营平台',
      ...(params.sampleTextTokens ?? []).map((s) => s.trim()).filter(Boolean),
    ]),
  );
  const keepTokens = Array.from(
    new Set([
      '目录',
      'CONTENTS',
      'THANK YOU',
      ...(params.keepTextTokens ?? []).map((s) => s.trim()).filter(Boolean),
    ]),
  );

  const usedSlotIds = new Set<string>();
  const blocks = params.layouts.map((item, idx) => {
    const pad = pad2(idx + 1);
    const id = cleanCommentField(item.meta.id) || `layout-${pad}`;
    const name = cleanCommentField(item.meta.name) || id;
    const usage = cleanCommentField(item.meta.usage) || tr('通用内容版式');
    const capacity = cleanCommentField(item.meta.capacity) || tr('按版式容器容量控制文字不溢出');
    const images = cleanCommentField(item.meta.images) || tr('无');
    let sec = stripExternalAssetAttributes(sanitizeSectionHtml(item.sectionHtml)).trim();
    sec = normalizeTemplateImageSlotIds(sec, id, usedSlotIds);
    sec = setTagAttr(sec, 'section', 'data-layout', id);
    sec = setTagAttr(sec, 'section', 'data-label', `L${pad} ${name}`);
    sec = ensureSectionFontFallback(sec);
    return `<!-- @layout ${id} | ${name} | ${usage} | 容量：${capacity} | 图片：${images} -->\n${sec}`;
  });

  const bg = sanitizeCssColorOrBackground(params.pageBg, '#FFFFFF');
  return `<!DOCTYPE html>
<html lang="${deckTextLanguage(params.layouts.map(item => item.meta.name).join(' ') || params.name)}">
<head>
<meta charset="utf-8">
<title>${escapeHtml(params.name)} · ${tr('版式库')}</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="deck-style" content="${escapeAttr(params.styleId)}">
<!-- sample-text: ${sampleTokens.map((s) => sanitizeHtmlCommentText(s).replace(/\|/g, '／')).join(' | ')} -->
<!-- keep-text: ${keepTokens.map((s) => sanitizeHtmlCommentText(s).replace(/\|/g, '／')).join(' | ')} -->
<style>
html,body{margin:0;padding:0;background:${bg};font-family:${CJK_FALLBACK_STACK};}
deck-stage:not(:defined){visibility:hidden}
</style>
</head>
<body>
<deck-stage width="1920" height="1080">

${blocks.join('\n\n')}

</deck-stage>
<script src="../runtime/deck-stage.js"></script>
<script src="../runtime/image-slot.js"></script>
</body>
</html>
`;
}

export interface SaveCustomStyleInput {
  styleId?: string;
  name: string;
  vibe: string;
  suitableFor: string;
  accentColor: string;
  pageBg: string;
  palette?: string[];
  dnaSummary?: string;
  styleMd: string;
  shellHtml: string;
  sampleTextTokens?: string[];
  keepTextTokens?: string[];
  themeOverrides?: Record<string, string>;
  defaultPlaybookId?: string;
  sourceProjectId?: string;
  layouts: Array<{
    meta: TemplateSlideLayoutMeta;
    sectionHtml: string;
  }>;
  sourceAssetsDir?: string;
  previewJpeg?: Buffer | null;
}

export function saveCustomStylePackage(input: SaveCustomStyleInput): StyleCatalog {
  const cRoot = customStylesRoot();
  if (!cRoot) {
    throw new Error(tr('自定义模板目录尚未初始化'));
  }
  const styleId =
    input.styleId && isSafeStyleId(input.styleId) && !isBuiltinStyleId(normalizeStyleId(input.styleId))
      ? input.styleId
      : slugifyStyleId(input.name);

  const dir = path.join(cRoot, styleId);
  const existing = readCustomStyleManifest(styleId);
  const now = new Date().toISOString();
  if (existing?.sourceProjectId && existing.sourceProjectId !== input.sourceProjectId) {
    throw new Error(tr('该模板属于另一个设计项目，无法覆盖'));
  }
  mkdirSync(cRoot, { recursive: true });
  const nextVersion = (existing?.version ?? 0) + 1;

  const safeAccentColor = sanitizeCssColorOrBackground(input.accentColor, '#1A56C2');
  const safePageBg = sanitizeCssColorOrBackground(input.pageBg, '#FFFFFF');
  const safePalette = (input.palette ?? [])
    .map((c) => sanitizeCssColorOrBackground(c, ''))
    .filter(Boolean);
  const safeThemeOverrides =
    input.themeOverrides !== undefined
      ? sanitizeThemeOverridesRecord(input.themeOverrides)
      : existing?.themeOverrides
        ? sanitizeThemeOverridesRecord(existing.themeOverrides)
        : undefined;

  const manifest: CustomStyleManifest = {
    id: styleId,
    name: input.name.trim() || tr('自定义模板'),
    vibe: input.vibe.trim() || tr('自定义提取设计系统'),
    suitableFor: input.suitableFor.trim() || tr('通用汇报与方案展示'),
    accentColor: safeAccentColor,
    pageBg: safePageBg,
    palette: safePalette.length > 0 ? safePalette : [safeAccentColor, safePageBg],
    dnaSummary: (input.dnaSummary || '').trim(),
    source: 'custom',
    createdAt: existing?.createdAt || now,
    updatedAt: now,
    sourceProjectId: input.sourceProjectId ?? existing?.sourceProjectId,
    sampleTextTokens: input.sampleTextTokens ?? existing?.sampleTextTokens ?? [],
    keepTextTokens: input.keepTextTokens ?? existing?.keepTextTokens ?? [],
    ...(safeThemeOverrides ? { themeOverrides: safeThemeOverrides } : {}),
    ...((input.defaultPlaybookId ?? existing?.defaultPlaybookId)
      ? { defaultPlaybookId: (input.defaultPlaybookId ?? existing?.defaultPlaybookId)!.trim() }
      : {}),
    version: nextVersion,
  };

  const layoutsHtml = buildCustomLayoutsHtml({
    styleId,
    name: manifest.name,
    pageBg: manifest.pageBg,
    sampleTextTokens: manifest.sampleTextTokens,
    keepTextTokens: manifest.keepTextTokens,
    layouts: input.layouts,
  });
  const layoutsMd = buildLayoutsMarkdown(
    manifest.name,
    input.layouts.map((l) => l.meta),
  );

  // Build the entire style package inside a same-partition staging directory and swap atomically so
  // stale shell.html, outdated preview.jpg, or unreferenced legacy assets never survive an update.
  const suffix = `${process.pid}-${randomBytes(4).toString('hex')}`;
  const stagingDir = path.join(cRoot, `.staging-${styleId}-${suffix}`);
  const stagingAssetsDir = path.join(stagingDir, 'assets');
  const backupDir = path.join(cRoot, `.backup-${styleId}-${suffix}`);

  try {
    mkdirSync(stagingAssetsDir, { recursive: true });

    const assetSourceDir =
      input.sourceAssetsDir && existsSync(input.sourceAssetsDir)
        ? input.sourceAssetsDir
        : existsSync(path.join(dir, 'assets'))
          ? path.join(dir, 'assets')
          : null;
    if (assetSourceDir) {
      const combinedHtml = `${layoutsHtml}\n${input.shellHtml || ''}`;
      const files = readdirSync(assetSourceDir, { withFileTypes: true })
        .filter((entry) => entry.isFile() && !entry.name.startsWith('.'))
        .map((entry) => entry.name);
      const needed = new Set(files.filter((name) => combinedHtml.includes(`assets/${name}`)));
      // Imported stylesheets and their fonts/images share this flat asset directory.
      // Set iteration also visits dependencies added by a nested @import.
      for (const name of needed) {
        const src = path.join(assetSourceDir, name);
        if (name.endsWith('.css')) {
          const css = readFileSync(src, 'utf8');
          for (const dependency of files) {
            if (css.includes(dependency)) needed.add(dependency);
          }
        }
        copyFileSync(src, path.join(stagingAssetsDir, name));
      }
    }

    writeFileSync(path.join(stagingDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
    writeFileSync(path.join(stagingDir, 'style.md'), (input.styleMd || '').trim() + '\n', 'utf8');
    if (input.shellHtml && input.shellHtml.trim()) {
      writeFileSync(
        path.join(stagingDir, 'shell.html'),
        stripExternalAssetAttributes(sanitizeSectionHtml(input.shellHtml)).trim() + '\n',
        'utf8',
      );
    }
    writeFileSync(path.join(stagingDir, 'layouts.html'), layoutsHtml, 'utf8');
    writeFileSync(path.join(stagingDir, 'layouts.md'), layoutsMd, 'utf8');

    if (input.previewJpeg && input.previewJpeg.length > 0) {
      writeFileSync(path.join(stagingDir, 'preview.jpg'), input.previewJpeg);
    } else if (input.previewJpeg === undefined && existsSync(path.join(dir, 'preview.jpg'))) {
      copyFileSync(path.join(dir, 'preview.jpg'), path.join(stagingDir, 'preview.jpg'));
    }

    const hadExisting = existsSync(dir);
    if (hadExisting) {
      renameSync(dir, backupDir);
    }
    try {
      renameSync(stagingDir, dir);
    } catch (swapErr) {
      if (hadExisting && existsSync(backupDir) && !existsSync(dir)) {
        try {
          renameSync(backupDir, dir);
        } catch {
          // best-effort rollback
        }
      }
      throw swapErr;
    }
    if (hadExisting && existsSync(backupDir)) {
      try {
        rmSync(backupDir, { recursive: true, force: true });
      } catch {
        // best-effort cleanup
      }
    }
  } catch (err) {
    try {
      if (existsSync(stagingDir)) rmSync(stagingDir, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
    throw err;
  }

  invalidateStyleCache(styleId);
  const catalog = getStyleCatalog(styleId);
  if (!catalog) throw new Error(tr('保存模板 {0} 后读取失败', styleId));
  return catalog;
}

export function renameCustomStylePackage(styleId: PptStyleId, nextName: string): StyleCatalog | null {
  if (isBuiltinStyleId(normalizeStyleId(styleId))) return null;
  const mf = readCustomStyleManifest(styleId);
  const cRoot = customStylesRoot();
  if (!mf || !cRoot) return null;
  const trimmed = nextName.trim();
  if (!trimmed) return null;
  const updated: CustomStyleManifest = {
    ...mf,
    name: trimmed,
    updatedAt: new Date().toISOString(),
  };
  const target = path.join(cRoot, styleId, 'manifest.json');
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(updated, null, 2), 'utf8');
    renameSync(tmp, target);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // best-effort cleanup
    }
    throw err;
  }
  invalidateStyleCache(styleId);
  return getStyleCatalog(styleId);
}

export function deleteCustomStylePackage(styleId: PptStyleId): boolean {
  if (isBuiltinStyleId(normalizeStyleId(styleId)) || !isSafeStyleId(styleId)) return false;
  const cRoot = customStylesRoot();
  if (!cRoot) return false;
  const dir = path.join(cRoot, styleId);
  if (!existsSync(dir)) return false;
  rmSync(dir, { recursive: true, force: true });
  invalidateStyleCache(styleId);
  return true;
}

export function hasLayout(styleId: PptStyleId, layoutId: string): boolean {
  return parseStyleLibrary(styleId).entries.some((e) => e.meta.id === layoutId);
}

const SAMPLE_PLACEHOLDER_RE =
  /品牌名称|BRAND NAME|Brand Name|智能运营平台解决方案|智能运营平台|contact@example\.com|企业智能联合创新中心|汇报人\s*\/\s*日期|张主管|中国·上海|2026\.8|\bIOP\b/g;

function stripSamplePlaceholders(raw: string | undefined, fallback: string): string {
  const cleaned = (raw || '').replace(SAMPLE_PLACEHOLDER_RE, '').replace(/\s+/g, ' ').trim();
  return cleaned || fallback;
}

function buildReusableShell(styleId: PptStyleId): string {
  return buildStandardPageShell(styleId, 0, 1, {
    brandName: '{{BRAND}}', projectName: '{{PROJECT}}', chapter: '{{CHAPTER}}',
    title: '{{TITLE}}', conclusion: '{{CONCLUSION}}', reusable: true,
  });
}

export function stripConclusionBarFromSectionHtml(html: string): string {
  if (!html || !/data-studio-role=["']conclusion-bar["']/i.test(html)) return html;
  // Some shells (e.g. violet-pioneer) wrap ONLY brand-logo + conclusion-bar inside <footer>
  // while placing brand-name, project-name, and page-fraction inside <header>. Remove such
  // conclusion-only footers cleanly so an empty gray bar never remains at the bottom.
  const withoutDedicatedFooter = html.replace(/<footer\b[\s\S]*?<\/footer>\s*/gi, (footerBlock) => {
    if (!/data-studio-role=["']conclusion-bar["']/i.test(footerBlock)) return footerBlock;
    if (/data-studio-role=["'](?:page-num|page-fraction|brand-name|project-name)["']/i.test(footerBlock)) {
      return footerBlock;
    }
    return '';
  });
  return removeRoleElements(withoutDedicatedFooter, 'conclusion-bar');
}

export function applySlideChromeModeToHtml(
  sectionHtml: string,
  opts?: {
    chromeMode?: SlideChromeMode;
    hasConclusion?: boolean;
    isStructuralFrame?: boolean;
  },
): string {
  if (!sectionHtml || opts?.isStructuralFrame) return sectionHtml;
  const mode: SlideChromeMode =
    opts?.chromeMode ?? (opts?.hasConclusion === false ? 'no-conclusion' : 'standard');
  let out = sectionHtml;
  if (mode === 'no-conclusion' || mode === 'compact' || opts?.hasConclusion === false) {
    out = stripConclusionBarFromSectionHtml(out);
  }
  if (mode === 'compact') {
    out = setTagAttr(out, 'section', 'data-chrome-mode', 'compact');
  }
  return out;
}

export function buildStandardPageShell(
  styleId: PptStyleId,
  slideIndex: number,
  totalSlides: number,
  meta?: {
    brandName?: string;
    projectName?: string;
    chapter?: string;
    title?: string;
    conclusion?: string;
    layoutId?: string;
    chromeMode?: SlideChromeMode;
    reusable?: boolean;
    language?: UiLocale;
  },
): string {
  const padNum = meta?.reusable ? '{{PAGE_NUM}}' : pad2(slideIndex + 1);
  const padTotal = meta?.reusable ? '{{PAGE_TOTAL}}' : pad2(Math.max(1, totalSlides));
  // A reusable shell contains literal {{TITLE}} and {{CHAPTER}} placeholders.
  // Its language comes from the caller's deck, not from those ASCII keys.
  const language = meta?.language ?? (meta?.reusable ? 'zh-CN' :
    deckTextLanguage(meta?.title || meta?.chapter || meta?.projectName || ''));
  const safeBrand = stripSamplePlaceholders(meta?.brandName, translateFor(language, '方案团队'));
  const safeProject = stripSamplePlaceholders(meta?.projectName, translateFor(language, '专项汇报方案'));
  const safeChapter = stripSamplePlaceholders(meta?.chapter, translateFor(language, '核心内容'));
  const safeTitle = stripSamplePlaceholders(meta?.title, translateFor(language, '第 {0} 页核心结论', slideIndex + 1));
  const safeConclusion = meta?.conclusion ? stripSamplePlaceholders(meta.conclusion, '') : '';
  const omitConclusionBar =
    !meta?.reusable &&
    (!safeConclusion || meta?.chromeMode === 'no-conclusion' || meta?.chromeMode === 'compact');
  const dataLabel = `${padNum} ${safeTitle.slice(0, 24)}`;
  const dataLayout = (meta?.layoutId || AUTO_LAYOUT_ID).trim() || AUTO_LAYOUT_ID;

  const canonical = normalizeStyleId(styleId);

  // Every built-in and custom style renders directly from its `shell.html` when available;
  // fallback synthesizes a clean themed shell from its preset manifest.
  const resolved = resolveStyleDir(canonical);
  const shellHtml =
    !isBuiltinStyleId(canonical) || resolved
      ? getStyleDocs(canonical).shellHtml
      : '';
  const preset = getStylePreset(canonical);
  if (shellHtml && shellHtml.trim() && /<section\b/i.test(shellHtml)) {
    // Fill only original slots. A title containing "$&" or "{{BRAND}}" is literal text.
    const slots: Record<string, string> = {
      CHAPTER: safeChapter, TITLE: safeTitle, CONCLUSION: safeConclusion || safeTitle,
      BRAND: safeBrand, PROJECT: safeProject, PAGE_NUM: padNum, PAGE_TOTAL: padTotal,
    };
    const frame = language === 'en' && isBuiltinStyleId(canonical)
      ? englishTemplateHtml(canonical, shellHtml) : shellHtml;
    let out = frame.replace(/\{\{([A-Z_]+)\}\}/g, (match, key) =>
      Object.hasOwn(slots, key) ? escapeHtml(slots[key]) : match,
    );
    out = setTagAttr(out, 'section', 'data-label', dataLabel);
    out = setTagAttr(out, 'section', 'data-layout', dataLayout);
    if (omitConclusionBar) {
      out = stripConclusionBarFromSectionHtml(out);
    }
    if (!meta?.reusable && meta?.chromeMode === 'compact') {
      out = setTagAttr(out, 'section', 'data-chrome-mode', 'compact');
    }
    if (!out.includes('<!-- CONTENT_AREA -->')) {
      out = out.replace(/<\/section>\s*$/i, '  <!-- CONTENT_AREA -->\n</section>');
    }
    return ensureSectionFontFallback(out).trim();
  }

  const accent = sanitizeCssColorOrBackground(preset.accentColor, '#1B1AB4');
  const bg = sanitizeCssColorOrBackground(preset.pageBg, '#FFFFFF');
  const isDark = isDarkHexColor(bg);
  const ink = isDark ? '#F4F6FA' : '#1B2230';
  const muted = isDark ? 'rgba(244,246,250,0.68)' : '#5A6578';
  const border = isDark ? 'rgba(255,255,255,0.16)' : 'rgba(20,30,50,0.12)';
  const conclusionBlock = !omitConclusionBar && safeConclusion
    ? `\n  <div data-studio-role="conclusion-bar" style="margin-top:24px;flex:none;display:flex;align-items:center;gap:20px;padding:18px 28px;background:${isDark ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.035)'};border-left:6px solid ${escapeAttr(accent)}"><div style="font-size:26px;font-weight:700;color:${ink};line-height:1.45">${escapeHtml(safeConclusion)}</div></div>`
    : '';
  const compactAttr = !meta?.reusable && meta?.chromeMode === 'compact' ? ' data-chrome-mode="compact"' : '';
  return `<section data-label="${escapeAttr(dataLabel)}" data-layout="${escapeAttr(dataLayout)}"${compactAttr} style="box-sizing:border-box;background:${escapeAttr(bg)};color:${ink};font-family:${CJK_FALLBACK_STACK};position:relative;display:flex;flex-direction:column;padding:56px 92px 96px;overflow:hidden">
  <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:32px">
    <div>
      <div style="display:flex;align-items:center;gap:12px"><div style="width:28px;height:6px;background:${escapeAttr(accent)}"></div><div style="font-size:24px;font-weight:700;color:${escapeAttr(accent)};letter-spacing:3px">${escapeHtml(safeChapter)}</div></div>
      <div style="margin-top:14px;font-size:48px;font-weight:900;color:${ink};line-height:1.25">${escapeHtml(safeTitle)}</div>
    </div>
    <div data-studio-role="page-num" style="font-size:32px;font-weight:900;color:${escapeAttr(accent)};opacity:0.85;flex:none">${padNum}</div>
  </div>
  <div style="margin-top:28px;flex:1;min-height:0;display:flex;flex-direction:column;gap:24px">
    <!-- CONTENT_AREA -->
  </div>${conclusionBlock}
  <div style="position:absolute;left:92px;right:92px;bottom:28px;border-top:1px solid ${border};padding-top:14px;display:flex;justify-content:space-between;align-items:center;font-size:22px;color:${muted}">
    <div style="display:flex;align-items:center;gap:14px"><div data-studio-role="brand-logo" style="width:24px;height:24px;background:${escapeAttr(accent)};flex-shrink:0"></div><span data-studio-role="brand-name" style="font-weight:700;color:${escapeAttr(accent)}">${escapeHtml(safeBrand)}</span><span>·</span><span data-studio-role="project-name">${escapeHtml(safeProject)}</span></div>
    <div data-studio-role="page-fraction" style="letter-spacing:2px">${padNum} / ${padTotal}</div>
  </div>
</section>`;
}

function renderGeneratingAuraSlide(opts: {
  dataLabel: string;
  layoutAttr: string;
  accent: string;
  pageBg: string;
}): string {
  const isDark = isDarkHexColor(opts.pageBg || '#FFFFFF');
  const bg = isDark ? '#0B0C10' : '#FCFCFD';
  const orbBg = isDark
    ? 'radial-gradient(circle at 30% 34%,rgba(56,189,248,0.40) 0%,transparent 56%),radial-gradient(circle at 72% 36%,rgba(99,102,241,0.42) 0%,transparent 58%),radial-gradient(circle at 50% 74%,rgba(236,72,153,0.28) 0%,transparent 60%)'
    : 'radial-gradient(circle at 30% 34%,rgba(56,189,248,0.48) 0%,transparent 56%),radial-gradient(circle at 72% 36%,rgba(99,102,241,0.44) 0%,transparent 58%),radial-gradient(circle at 50% 74%,rgba(236,72,153,0.30) 0%,transparent 60%)';
  const shimmerBg = isDark
    ? 'linear-gradient(115deg,transparent 24%,rgba(96,165,250,0.14) 48%,rgba(167,139,250,0.16) 54%,transparent 76%)'
    : 'linear-gradient(115deg,transparent 24%,rgba(255,255,255,0.52) 48%,rgba(199,210,254,0.36) 54%,transparent 76%)';
  const safeAccent = escapeAttr(sanitizeCssSolidColor(opts.accent, '#2563EB'));

  return `<section data-label="${escapeAttr(opts.dataLabel)}" data-layout="${escapeAttr(opts.layoutAttr)}" data-studio-generating="1" style="box-sizing:border-box;position:relative;overflow:hidden;background:${bg};font-family:${CJK_FALLBACK_STACK}">
  <div data-aura-orb="1" style="position:absolute;left:50%;top:50%;width:1280px;height:1280px;transform:translate(-50%,-50%);border-radius:9999px;background:${orbBg};filter:blur(96px);opacity:0.86;pointer-events:none"></div>
  <div data-aura-orb-accent="1" style="position:absolute;left:54%;top:46%;width:840px;height:840px;transform:translate(-50%,-50%);border-radius:9999px;background:radial-gradient(circle at 50% 50%,${safeAccent} 0%,transparent 65%);filter:blur(112px);opacity:0.22;pointer-events:none"></div>
  <div data-aura-shimmer="1" style="position:absolute;inset:-20%;background:${shimmerBg};pointer-events:none"></div>
</section>`;
}

export function buildGeneratingTemplateSection(
  index: number,
  _total: number,
  layout: { id: string; name: string; usage?: string },
  draft?: { pageBg?: string; accentColor?: string; name?: string },
): string {
  const padNum = pad2(index + 1);
  return renderGeneratingAuraSlide({
    dataLabel: `L${padNum} ${layout.name.slice(0, 24)}`,
    layoutAttr: layout.id,
    accent: draft?.accentColor || '#2563EB',
    pageBg: draft?.pageBg || '#FFFFFF',
  });
}

export function buildGeneratingSlideSection(
  styleId: PptStyleId,
  slideIndex: number,
  _totalSlides: number,
  spec: { chapter: string; title: string; layoutId?: string; conclusion?: string; pointsMarkdown?: string },
  _meta?: { brandName?: string; projectName?: string },
): string {
  const padNum = pad2(slideIndex + 1);
  const safeTitle = stripSamplePlaceholders(spec.title, tr('第 {0} 页', slideIndex + 1));
  const layoutAttr = (spec.layoutId || AUTO_LAYOUT_ID).trim() || AUTO_LAYOUT_ID;
  const dataLabel = `${padNum} ${safeTitle.slice(0, 24)}`;

  const preset = getStylePreset(styleId);
  const accent = preset.accentColor || '#1B1AB4';
  const pageBg = preset.pageBg || '#FFFFFF';

  return renderGeneratingAuraSlide({
    dataLabel,
    layoutAttr,
    accent,
    pageBg,
  });
}

export function extractLayoutSection(
  styleId: PptStyleId,
  layoutId: string,
  opts: { stripSlotSrc?: boolean; label?: string; slotPrefix?: string } = {},
): string {
  const labelStr = (opts.label || '').trim();
  const strippedTitle = labelStr.replace(/^[LP]?\d{1,3}\s*/i, '').trim();
  if (isAutoLayout(layoutId)) {
    const numMatch = labelStr.match(/^[LP]?(\d{1,3})\b/i);
    const slideIdx = numMatch ? Math.max(0, parseInt(numMatch[1], 10) - 1) : 0;
    let shell = buildStandardPageShell(styleId, slideIdx, Math.max(1, slideIdx + 1), {
      title: strippedTitle || undefined,
      layoutId: layoutId || AUTO_LAYOUT_ID,
    });
    if (opts.label) {
      shell = setTagAttr(shell, 'section', 'data-label', opts.label);
    }
    return ensureSectionFontFallback(shell);
  }

  const { entries } = parseStyleLibrary(styleId);
  const found =
    entries.find((e) => e.meta.id === layoutId) ??
    entries.find((e) => e.meta.id !== 'cover' && e.meta.id !== 'toc' && e.meta.id !== 'chapter' && e.meta.id !== 'closing') ??
    entries[0];
  if (!found) throw new Error(`Style ${styleId} has no layouts`);

  const canonical = normalizeStyleId(styleId);
  let html = isBuiltinStyleId(canonical) && deckTextLanguage(strippedTitle) === 'en'
    ? englishTemplateHtml(canonical, found.sectionHtml) : found.sectionHtml;
  if (opts.label) {
    html = setTagAttr(html, 'section', 'data-label', opts.label);
  }
  if (opts.stripSlotSrc !== false || opts.slotPrefix) {
    let idx = 0;
    html = transformElementsInHtml(html, 'image-slot', (el) => {
      if (opts.stripSlotSrc !== false) {
        for (const attr of ['src', 'data-prompt-hash', 'media', 'poster', 'autoplay', 'loop', 'muted', 'data-duration', 'data-prev-fit']) {
          removeAstAttr(el, attr);
        }
      }
      if (opts.slotPrefix) {
        idx += 1;
        const oldId = (getAstAttrOptional(el, 'id') || '').trim();
        const base = sanitizeId((oldId || `slot-${idx}`).replace(/^s\d+-/, ''));
        setAstAttr(el, 'id', `${opts.slotPrefix}-${base}`);
      }
    });
  }
  return ensureSectionFontFallback(html);
}

export function parseDeckSections(deckHtml: string): string[] {
  const stageMatch = deckHtml.match(/<deck-stage\b[^>]*>([\s\S]*?)<\/deck-stage>/i);
  const body = stageMatch ? stageMatch[1] : deckHtml;
  const sections: string[] = [];
  const re = /<section\b[\s\S]*?<\/section>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    sections.push(m[0].trim());
  }
  return sections;
}

/**
 * Extracts canonical `id` attribute values from `<image-slot>` tags without matching
 * hyphenated aliases like `slot-id`, `data-slot-id`, or `data-id`.
 */
export function collectImageSlotIds(sectionHtml: string): string[] {
  const ids: string[] = [];
  for (const el of collectElementsInHtml(sectionHtml, 'image-slot')) {
    const id = (getAstAttrOptional(el, 'id') || '').trim();
    if (id) ids.push(id);
  }
  return ids;
}

/**
 * Auto-promotes `<image-slot data-slot="..." | slot-id="..." | data-slot-id="...">` to a canonical `id="..."` attribute
 * and guarantees every `<image-slot>` carries a unique, non-empty `id` (preventing `(no id)` warnings).
 */
export function normalizeTemplateImageSlotIds(
  sectionHtml: string,
  layoutId: string,
  usedSlotIds: Set<string> = new Set<string>(),
): string {
  const safePrefix = sanitizeId(layoutId || 'tpl') || 'tpl';
  let slotSeq = 0;
  return transformElementsInHtml(sectionHtml, 'image-slot', (el) => {
    slotSeq += 1;
    const rawId = (getAstAttrOptional(el, 'id') || '').trim();
    const aliasId = rawId
      ? ''
      : (
          getAstAttrOptional(el, 'data-slot') ||
          getAstAttrOptional(el, 'slot-id') ||
          getAstAttrOptional(el, 'data-slot-id') ||
          ''
        ).trim();
    let id = sanitizeId(rawId || aliasId);
    if (!id) {
      id = `tpl-${safePrefix}-slot-${slotSeq}`;
    }
    if (usedSlotIds.has(id)) {
      const base = sanitizeId(id.replace(/^tpl-/, '')) || `slot-${slotSeq}`;
      id = `tpl-${safePrefix}-${base}`;
      let dup = 2;
      while (usedSlotIds.has(id)) {
        id = `tpl-${safePrefix}-${base}-${dup}`;
        dup += 1;
      }
    }
    usedSlotIds.add(id);
    setAstAttr(el, 'id', id);
  });
}

/**
 * Ensures every `<image-slot>` in a newly generated or inserted slide carries a unique `id`
 * that does NOT collide with `usedSlotIds` (e.g. slots already owned by existing slides),
 * preventing mid-deck insertions from stealing an existing slide's image binding.
 */
export function dedupeSlideImageSlotIds(
  sectionHtml: string,
  slideIndex: number,
  usedSlotIds: Set<string>,
): string {
  const pad = pad2(Math.max(1, slideIndex + 1));
  let slotSeq = 0;
  return transformElementsInHtml(sectionHtml, 'image-slot', (el) => {
    slotSeq += 1;
    const rawId = (getAstAttrOptional(el, 'id') || '').trim();
    let id = sanitizeId(rawId);
    if (!id || usedSlotIds.has(id)) {
      const suffix = sanitizeId(id.replace(/^p\d+-/i, '')) || `slot-${slotSeq}`;
      const base = `p${pad}-${suffix}`;
      id = base;
      let dup = 2;
      while (usedSlotIds.has(id)) {
        id = `${base}-${dup}`;
        dup += 1;
      }
    }
    usedSlotIds.add(id);
    setAstAttr(el, 'id', id);
  });
}

/**
 * Reconciles template-mode `<section>` slides without touching sample brand/project copy:
 * - ensures every `<image-slot>` has a unique `id` (promoting `data-slot` / `slot-id` if present);
 * - reconciles explicit `data-studio-role="page-num"`, `data-studio-role="page-total"`, and
 *   `data-studio-role="page-fraction"` markers against visible layout rank and total count.
 */
export function reconcileTemplateSections(
  sections: string[],
  layoutMeta?: Array<{ id?: string; name?: string; skip?: boolean }>,
): string[] {
  const isSkipped = (sec: string, idx: number) =>
    Boolean(layoutMeta?.[idx]?.skip) || getOptionalTagAttr(sec, 'section', 'data-deck-skip') !== undefined;
  const isGenerating = (sec: string) => getOptionalTagAttr(sec, 'section', 'data-studio-generating') !== undefined;

  const visibleIndices = sections.map((s, i) => (isSkipped(s, i) ? -1 : i)).filter((i) => i >= 0);
  const visibleTotal = visibleIndices.length;
  const visibleRank = new Map<number, number>();
  visibleIndices.forEach((secIdx, rankIdx) => visibleRank.set(secIdx, rankIdx + 1));

  const usedSlotIds = new Set<string>();
  return sections.map((rawSec, i) => {
    let sec = rawSec;
    const pad = pad2(i + 1);
    const lid = (layoutMeta?.[i]?.id || getTagAttr(sec, 'section', 'data-layout') || `layout-${pad}`).trim();
    sec = normalizeTemplateImageSlotIds(sec, lid, usedSlotIds);

    const vNum = visibleRank.get(i);
    if (vNum !== undefined && !isGenerating(sec)) {
      const padNum = pad2(vNum);
      const padTotal = pad2(visibleTotal);
      sec = replaceRoleElementText(sec, 'page-num', padNum);
      sec = replaceRoleElementText(sec, 'page-total', padTotal);
      sec = reconcilePageFraction(sec, padNum, padTotal);
    }
    return sec;
  });
}

export interface ReconcileChromeOptions {
  language?: UiLocale;
  brandName?: string;
  projectName?: string;
  logoAsset?: string; // e.g. "assets/brand-logo.png"
  logoAssetDark?: string; // e.g. "assets/brand-logo-dark.png" (for dark-background slides)
  monochromeLogoSvg?: string; // optional monochrome SVG markup inverted to #FFFFFF on dark slides when logoAssetDark is absent
  themeOverrides?: Record<string, string>;
  slideTitles?: (string | undefined)[];
}

export function reconcileDeckChrome(
  sections: string[],
  styleId: PptStyleId,
  opts: ReconcileChromeOptions = {},
): string[] {
  const brandName = (opts.brandName || '').trim();
  const projectName = (opts.projectName || '').trim();
  const language = opts.language ?? deckTextLanguage(opts.slideTitles?.join(' ').trim() || projectName);
  const logoAsset = (opts.logoAsset || '').trim();
  const logoAssetDark = (opts.logoAssetDark || '').trim();
  const monochromeLogoSvg = (opts.monochromeLogoSvg || '').trim();

  const isSkipped = (sec: string) => getOptionalTagAttr(sec, 'section', 'data-deck-skip') !== undefined;
  const layoutOf = (sec: string) => getTagAttr(sec, 'section', 'data-layout').trim();

  const visibleIndices = sections.map((s, i) => (isSkipped(s) ? -1 : i)).filter((i) => i >= 0);
  const visibleTotal = visibleIndices.length;
  const visibleRank = new Map<number, number>();
  visibleIndices.forEach((secIdx, rankIdx) => visibleRank.set(secIdx, rankIdx + 1));

  const chapterIndices = visibleIndices.filter((i) => layoutOf(sections[i]) === 'chapter');
  const chapterTotal = chapterIndices.length;
  const chapterRank = new Map<number, number>();
  chapterIndices.forEach((secIdx, cIdx) => chapterRank.set(secIdx, cIdx + 1));

  const usedSlotIds = new Set<string>();
  // Pre-reserve slot IDs that already carry an explicit `src` attribute on their first
  // src-bearing owner so an empty inserted slide earlier in the deck cannot steal them.
  const srcOwnerBySlotId = new Map<string, number>();
  sections.forEach((rawSec, i) => {
    for (const el of collectElementsInHtml(rawSec, 'image-slot')) {
      const id = sanitizeId(getAstAttrOptional(el, 'id') || '');
      const src = (getAstAttrOptional(el, 'src') || '').trim();
      if (id && src && !srcOwnerBySlotId.has(id)) {
        srcOwnerBySlotId.set(id, i);
      }
    }
  });

  return sections.map((rawSec, i) => {
    let sec = ensureSectionFontFallback(rawSec);
    const vNum = visibleRank.get(i);
    const padNum = vNum ? pad2(vNum) : pad2(i + 1);
    const layoutId = layoutOf(sec);

    // 1. Update data-label="NN Title" cleanly
    const existingLabel = getTagAttr(sec, 'section', 'data-label') || '';
    const strippedLabel = existingLabel.replace(/^[LP]?\d{1,3}\s*/i, '').trim();
    const titleHint = (opts.slideTitles?.[i] || strippedLabel || layoutId || (language === 'en' ? 'Slide' : '幻灯片')).slice(0, 24);
    sec = setTagAttr(sec, 'section', 'data-label', `${padNum} ${titleHint}`);

    // 2. Ensure unique <image-slot id="..."> across the deck (via parse5 AST)
    let slotSeq = 0;
    sec = transformElementsInHtml(sec, 'image-slot', (el) => {
      slotSeq += 1;
      const rawId = getAstAttrOptional(el, 'id') || '';
      let id = sanitizeId(rawId);
      const reservedForOther = Boolean(id && srcOwnerBySlotId.has(id) && srcOwnerBySlotId.get(id) !== i);
      if (!id || usedSlotIds.has(id) || reservedForOther) {
        const suffix = sanitizeId(id.replace(/^p\d+-/, '')) || `slot-${slotSeq}`;
        const base = `p${pad2(i + 1)}-${suffix}`;
        id = base;
        let dup = 2;
        while (usedSlotIds.has(id) || (srcOwnerBySlotId.has(id) && srcOwnerBySlotId.get(id) !== i)) {
          id = `${base}-${dup}`;
          dup += 1;
        }
      }
      usedSlotIds.add(id);
      setAstAttr(el, 'id', id);
    });

    // 3. Replace leftover sample brand/project placeholders when user supplied real ones
    if (brandName) {
      const upperEn = /[A-Za-z]/.test(brandName) ? brandName.toUpperCase() : brandName;
      sec = sec.replace(/品牌名称|BRAND NAME|Brand Name/g, name => escapeHtml(name === 'BRAND NAME' ? upperEn : brandName));
    }
    if (projectName) {
      sec = sec.replace(/智能运营平台(?:解决方案)?/g, () => escapeHtml(projectName));
    }

    // 4. Swap or update brand logo mark if logoAsset or logoAssetDark is configured
    if (logoAsset || logoAssetDark) {
      const darkSlide = isSectionDarkBackground(sec, styleId, opts.themeOverrides);
      sec = applyLogoAsset(sec, logoAsset, {
        isDarkSlide: darkSlide,
        logoAssetDark: logoAssetDark || undefined,
        monochromeLogoSvg: monochromeLogoSvg || undefined,
      });
    }

    // 4b. Universal semantic role reconciliation (for custom templates & role-tagged sections)
    if (brandName) {
      sec = replaceRoleElementText(sec, 'brand-name', escapeHtml(brandName));
    }
    if (projectName) {
      sec = replaceRoleElementText(sec, 'project-name', escapeHtml(projectName));
    }
    if (vNum !== undefined) {
      sec = replaceRoleElementText(sec, 'page-num', padNum);
      sec = replaceRoleElementText(sec, 'page-total', pad2(visibleTotal));
      sec = reconcilePageFraction(sec, padNum, pad2(visibleTotal));
      if (layoutId === 'chapter') {
        const cNum = chapterRank.get(i) || 1;
        const cPad = pad2(cNum);
        sec = replaceRoleElementText(sec, 'chapter-num', cPad);
        sec = replaceRoleElementText(sec, 'chapter-label', chapterLabel(cNum, language));
        if (chapterTotal >= 1 && /data-studio-role=["']chapter-bar["']/i.test(sec)) {
          const accent = sanitizeCssColorOrBackground(getStylePreset(styleId).accentColor, '#1A56C2');
          const bars = Array.from({ length: chapterTotal }, (_, idx) =>
            idx + 1 === cNum
              ? `<div style="width:120px;height:8px;background:${escapeAttr(accent)};"></div>`
              : `<div style="width:40px;height:8px;background:${escapeAttr(accent)};opacity:0.22;"></div>`,
          ).join('');
          sec = replaceRoleInnerHtml(sec, 'chapter-bar', bars);
        }
      }
    }

    // 5. Reconcile visible page numbers and chapter progress bars (skip for hidden slides)
    if (vNum !== undefined) {
      if (styleId === 'azure-white') {
        // Footer page number: <div style="font-size:24px; font-weight:700; color:#7A8699;">02</div>
        sec = sec.replace(
          /(<div\b[^>]*color\s*:\s*#7A8699[^>]*>)\s*\d{1,3}\s*(<\/div>)/gi,
          `$1${padNum}$2`,
        );
        if (layoutId === 'chapter') {
          const cNum = chapterRank.get(i) || 1;
          const cPad = pad2(cNum);
          // 340px light watermark ordinal
          sec = sec.replace(
            /(<div\b[^>]*font-size\s*:\s*340px[^>]*>)\s*\d{1,3}\s*(<\/div>)/i,
            `$1${cPad}$2`,
          );
          // Legacy chapter labels have no role marker.
          sec = sec.replace(
            /(<div\b[^>]*letter-spacing\s*:\s*6px[^>]*>)\s*(?:第[一二三四五六七八九十\d]+章|Chapter\s+\d+)\s*(<\/div>)/i,
            `$1${chapterLabel(cNum, language)}$2`,
          );
          // Bottom chapter progress bar at top:760px
          if (chapterTotal >= 1) {
            const bars = Array.from({ length: chapterTotal }, (_, idx) =>
              idx + 1 === cNum
                ? '<div style="width:120px; height:8px; background:#1A56C2;"></div>'
                : '<div style="width:40px; height:8px; background:#DCE7F6;"></div>',
            ).join('');
            sec = sec.replace(
              /(<div\b[^>]*top\s*:\s*760px[^>]*display\s*:\s*flex[^>]*>)[\s\S]*?(<\/div>\s*(?:<div\b[^>]*bottom\s*:\s*14px|<\/section>))/i,
              `$1\n    ${bars}\n  $2`,
            );
          }
        }
      } else if (styleId === 'navy-red-paper') {
        // Top-right 108px / 110px numeral on all slides
        sec = sec.replace(
          /(<div\b[^>]*font-size\s*:\s*1(?:08|10)px[^>]*color\s*:\s*#1E3D8F[^>]*>)\s*\d{1,3}\s*(<\/div>)/gi,
          `$1${padNum}$2`,
        );
      } else if (styleId === 'ocean-vermilion') {
        // Footer "NN / TOTAL" fraction
        sec = sec.replace(
          /(<div\b[^>]*font-size\s*:\s*24px[^>]*letter-spacing\s*:\s*3px[^>]*>)\s*\d{1,3}\s*\/\s*\d{1,3}\s*(<\/div>)/gi,
          `$1${padNum} / ${pad2(visibleTotal)}$2`,
        );
        if (layoutId === 'chapter') {
          const cNum = chapterRank.get(i) || 1;
          const cPad = pad2(cNum);
          sec = sec.replace(
            /(<div\b[^>]*font-size\s*:\s*560px[^>]*>)\s*\d{1,3}\s*(<\/div>)/i,
            `$1${cPad}$2`,
          );
          sec = sec.replace(
            /(<div\b[^>]*font-size\s*:\s*140px[^>]*color\s*:\s*#bf3327[^>]*>)\s*\d{1,3}\s*(<\/div>)/i,
            `$1${cPad}$2`,
          );
        }
      }
    }

    return sec;
  });
}

interface RoleElementRange {
  openStart: number;
  openEnd: number;
  closeStart: number;
  closeEnd: number;
  tag: string;
  openTag: string;
}

function findRoleElementRanges(html: string, role: string): RoleElementRange[] {
  const escapedRole = role.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const openRe = new RegExp(
    `<(div|span|p|svg|em|strong|header|footer|aside)\\b[^>]*\\bdata-studio-role=["']${escapedRole}["'][^>]*>`,
    'gi',
  );
  const ranges: RoleElementRange[] = [];
  let match: RegExpExecArray | null;
  while ((match = openRe.exec(html)) !== null) {
    const tag = match[1].toLowerCase();
    const openStart = match.index;
    const openTag = match[0];
    const openEnd = openStart + openTag.length;
    if (/\/>\s*$/.test(openTag)) {
      ranges.push({ openStart, openEnd, closeStart: openEnd, closeEnd: openEnd, tag, openTag });
      continue;
    }
    const nestedRe = new RegExp(`<(\\/?)${tag}\\b[^>]*>`, 'gi');
    nestedRe.lastIndex = openEnd;
    let depth = 1;
    let m: RegExpExecArray | null;
    let closeStart = -1;
    let closeEnd = -1;
    while ((m = nestedRe.exec(html)) !== null) {
      if (m[1] === '/') {
        depth -= 1;
        if (depth === 0) {
          closeStart = m.index;
          closeEnd = m.index + m[0].length;
          break;
        }
      } else if (!/\/>\s*$/.test(m[0])) {
        depth += 1;
      }
    }
    if (closeStart >= 0 && closeEnd >= closeStart) {
      ranges.push({ openStart, openEnd, closeStart, closeEnd, tag, openTag });
      openRe.lastIndex = closeEnd;
    }
  }
  return ranges;
}

function removeRoleElements(html: string, role: string): string {
  const ranges = findRoleElementRanges(html, role);
  if (ranges.length === 0) return html;
  let out = html;
  for (let i = ranges.length - 1; i >= 0; i -= 1) {
    const r = ranges[i];
    let end = r.closeEnd;
    while (end < out.length && (out[end] === ' ' || out[end] === '\t' || out[end] === '\r' || out[end] === '\n')) {
      end += 1;
    }
    out = out.slice(0, r.openStart) + out.slice(end);
  }
  return out;
}

function replaceRoleInnerHtml(html: string, role: string, innerHtml: string): string {
  const ranges = findRoleElementRanges(html, role);
  if (ranges.length === 0) return html;
  let out = html;
  for (let i = ranges.length - 1; i >= 0; i -= 1) {
    const r = ranges[i];
    out = out.slice(0, r.openEnd) + innerHtml + out.slice(r.closeStart);
  }
  return out;
}

function reconcilePageFraction(sec: string, padNum: string, padTotal: string): string {
  const ranges = findRoleElementRanges(sec, 'page-fraction');
  if (ranges.length === 0) return sec;
  let out = sec;
  for (let i = ranges.length - 1; i >= 0; i -= 1) {
    const r = ranges[i];
    const inner = out.slice(r.openEnd, r.closeStart);
    const nextInner = !inner.includes('<')
      ? `${padNum} / ${padTotal}`
      : /data-studio-role=["']page-total["']/i.test(inner)
        ? inner
        : inner.replace(/(^[^<]*\/|>[^<]*\/)((?:\s|<[^>]+>)*)\d{1,3}/, `$1$2${padTotal}`);
    out = out.slice(0, r.openEnd) + nextInner + out.slice(r.closeStart);
  }
  return out;
}

export interface ApplyLogoAssetOptions {
  isDarkSlide?: boolean;
  logoAssetDark?: string;
  monochromeLogoSvg?: string;
}

function extractColorFromCssDecl(value: string, styleId: PptStyleId, themeOverrides?: Record<string, string>): string | null {
  let resolved = (value || '').trim();
  if (!resolved) return null;
  if (/var\(/i.test(resolved)) {
    const preset = getStylePreset(styleId);
    resolved = resolved.replace(/var\(\s*(--[a-z0-9-]+)(?:\s*,\s*([^)]+))?\s*\)/gi, (_m, varName: string, fallback?: string) => {
      const key = varName.trim().toLowerCase();
      const overrideVal = themeOverrides?.[key];
      if (overrideVal) return overrideVal;
      if (key === '--bg' || key === '--page-bg') return preset.pageBg || '#FFFFFF';
      if (key === '--accent') return preset.accentColor || '#1A56C2';
      return (fallback || '').trim();
    });
  }
  const hexMatch = resolved.match(/#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{4}|[0-9a-f]{3})\b/i);
  if (hexMatch) return hexMatch[0];
  const rgbMatch = resolved.match(/rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*[,/]\s*[0-9.%]+)?\s*\)/i);
  if (rgbMatch) return rgbMatch[0];
  if (/\bblack\b/i.test(resolved)) return '#000000';
  if (/\bwhite\b/i.test(resolved)) return '#FFFFFF';
  return null;
}

export function isSectionDarkBackground(
  sec: string,
  styleId: PptStyleId,
  themeOverrides?: Record<string, string>,
): boolean {
  const sectionStyle = getTagAttr(sec, 'section', 'style');
  if (sectionStyle) {
    const bgDecl =
      sectionStyle.match(/(?:^|;)\s*background-color\s*:\s*([^;]+)/i)?.[1] ??
      sectionStyle.match(/(?:^|;)\s*background\s*:\s*([^;]+)/i)?.[1];
    if (bgDecl) {
      const color = extractColorFromCssDecl(bgDecl, styleId, themeOverrides);
      if (color) return isDarkHexColor(color);
    }
  }
  const fallbackBg = themeOverrides?.['--bg'] || getStylePreset(styleId).pageBg || '#FFFFFF';
  return isDarkHexColor(fallbackBg);
}

/**
 * Recolors a sanitized monochrome SVG to a target solid hex color (default `#FFFFFF`)
 * without using CSS filters (preserving native vector / alpha export quality).
 */
export function invertMonochromeSvgToWhite(rawSvg: string, targetHex = '#FFFFFF'): string {
  const safeHex = /^#[0-9a-f]{6}$/i.test(targetHex.trim()) ? targetHex.trim().toUpperCase() : '#FFFFFF';
  const cleaned = sanitizeSvgContent(rawSvg);
  const frag = parseFragment(cleaned);
  const svgEl = frag.childNodes.find(
    (n): n is DefaultTreeAdapterTypes.Element => 'tagName' in n && getXmlLocalName(n.tagName.toLowerCase()) === 'svg',
  );
  if (!svgEl) return cleaned;

  const isVisiblePaint = (val: string): boolean => {
    const v = val.trim().toLowerCase();
    return Boolean(v) && v !== 'none' && v !== 'transparent' && !v.startsWith('url(');
  };

  let paintedAny = false;
  const walk = (el: DefaultTreeAdapterTypes.Element): void => {
    const localTag = getXmlLocalName(el.tagName.toLowerCase());
    if (localTag !== 'defs') {
      for (const attr of el.attrs ?? []) {
        const attrName = attr.name.toLowerCase();
        if (attrName === 'fill' || attrName === 'stroke' || attrName === 'color') {
          if (isVisiblePaint(attr.value)) {
            attr.value = safeHex;
            paintedAny = true;
          }
        } else if (attrName === 'style' && attr.value) {
          attr.value = attr.value.replace(
            /\b(fill|stroke|color)\s*:\s*([^;]+)/gi,
            (m, prop: string, val: string) => {
              if (!isVisiblePaint(val)) return m;
              paintedAny = true;
              return `${prop}:${safeHex}`;
            },
          );
        }
      }
    }
    for (const child of el.childNodes ?? []) {
      if ('tagName' in child) walk(child);
    }
  };

  walk(svgEl);
  if (!paintedAny || !svgEl.attrs?.some((a) => a.name.toLowerCase() === 'fill')) {
    setAstAttr(svgEl, 'fill', safeHex);
  }
  setAstAttr(svgEl, 'color', safeHex);
  return serialize({ nodeName: '#document-fragment', childNodes: [svgEl] } as DefaultTreeAdapterTypes.DocumentFragment);
}

function decorateInlineLogoSvg(svgMarkup: string, size: string): string {
  const frag = parseFragment(svgMarkup);
  const svgEl = frag.childNodes.find(
    (n): n is DefaultTreeAdapterTypes.Element => 'tagName' in n && getXmlLocalName(n.tagName.toLowerCase()) === 'svg',
  );
  if (!svgEl) return svgMarkup;
  setAstAttr(svgEl, 'data-studio-logo', '1');
  setAstAttr(svgEl, 'data-studio-role', 'brand-logo');
  setAstAttr(svgEl, 'width', size);
  setAstAttr(svgEl, 'height', size);
  setAstAttr(svgEl, 'style', `width:${size}px;height:${size}px;object-fit:contain;flex-shrink:0;color:#FFFFFF;`);
  return serialize({ nodeName: '#document-fragment', childNodes: [svgEl] } as DefaultTreeAdapterTypes.DocumentFragment);
}

function extractLogoSizePx(openTag: string, fallback = '32'): string {
  const sizeMatch =
    openTag.match(/\bwidth\s*:\s*(\d{2,3})px/i) || openTag.match(/\bwidth=["'](\d{2,3})(?:px)?["']/i);
  return sizeMatch ? sizeMatch[1] : fallback;
}

export function applyLogoAsset(sec: string, logoAsset: string, opts?: ApplyLogoAssetOptions): string {
  const lightSrc = (logoAsset || '').trim();
  const darkSrc = (opts?.logoAssetDark || '').trim();
  const monoSvg = (opts?.monochromeLogoSvg || '').trim();
  const isDark = Boolean(opts?.isDarkSlide);

  const useInlineDarkSvg = isDark && !darkSrc && Boolean(monoSvg);
  const effectiveSrc = isDark ? (darkSrc || lightSrc) : (lightSrc || darkSrc);
  const invertedSvg = useInlineDarkSvg ? invertMonochromeSvgToWhite(monoSvg, '#FFFFFF') : '';

  if (!useInlineDarkSvg && !effectiveSrc) return sec;
  const safeSrc = escapeAttr(effectiveSrc);
  const buildReplacement = (size: string, includeRole = true): string => {
    if (useInlineDarkSvg) {
      return decorateInlineLogoSvg(invertedSvg, size);
    }
    const roleAttr = includeRole ? ' data-studio-role="brand-logo"' : '';
    return `<img data-studio-logo="1"${roleAttr} src="${safeSrc}" alt="" style="width:${size}px;height:${size}px;object-fit:contain;flex-shrink:0;">`;
  };

  if (/data-studio-logo=/i.test(sec)) {
    let updated = sec;
    if (useInlineDarkSvg) {
      updated = updated.replace(/<img\b[^>]*data-studio-logo=["']1["'][^>]*>/gi, (m) =>
        buildReplacement(extractLogoSizePx(m), true),
      );
      updated = updated.replace(/<svg\b[^>]*data-studio-logo=["']1["'][^>]*>[\s\S]*?<\/svg>/gi, (m) =>
        buildReplacement(extractLogoSizePx(m), true),
      );
      return updated;
    }
    updated = updated.replace(
      /(<img\b[^>]*data-studio-logo=["']1["'][^>]*\bsrc=)(?:"[^"]*"|'[^']*')/gi,
      `$1"${safeSrc}"`,
    );
    updated = updated.replace(/<svg\b[^>]*data-studio-logo=["']1["'][^>]*>[\s\S]*?<\/svg>/gi, (m) =>
      buildReplacement(extractLogoSizePx(m), true),
    );
    return updated;
  }

  // Support semantic brand-logo containers (div/span/svg, empty or with children) used by built-in & custom templates
  let next = sec;
  const logoRanges = findRoleElementRanges(next, 'brand-logo');
  for (let i = logoRanges.length - 1; i >= 0; i -= 1) {
    const r = logoRanges[i];
    const size = extractLogoSizePx(r.openTag);
    next = next.slice(0, r.openStart) + buildReplacement(size, true) + next.slice(r.closeEnd);
  }
  // Replace solid brand square right before a brand text div (28px, 42px, 44px, 52px, 56px, 72px)
  next = next.replace(
    /<div\s+style="([^"]*?\bwidth\s*:\s*(\d{2})px\s*;\s*height\s*:\s*\2px\s*;\s*background\s*:\s*(?:#1A56C2|#1c3766|#fff|#1E3D8F)[^"]*?)"><\/div>(\s*<div\b[^>]*font-weight\s*:\s*[79]00)/gi,
    (_m, _style: string, size: string, after: string) => `${buildReplacement(size, false)}${after}`,
  );
  return next;
}

function replaceRoleElementText(sec: string, role: string, escapedHtmlText: string): string {
  const re = new RegExp(`(<(?:div|span|p|em|strong)\\b[^>]*\\bdata-studio-role=["']${role}["'][^>]*>)[^<]*(</(?:div|span|p|em|strong)>)`, 'gi');
  return sec.replace(re, (_, open, close) => open + escapedHtmlText + close);
}

function parseColorLuminance(raw: string): number | null {
  const trimmed = (raw || '').trim();
  const hexMatch = trimmed.match(/^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i);
  if (hexMatch) {
    let h = hexMatch[1];
    if (h.length === 3 || h.length === 4) {
      h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
    }
    const r = parseInt(h.slice(0, 2), 16);
    const g = parseInt(h.slice(2, 4), 16);
    const b = parseInt(h.slice(4, 6), 16);
    return 0.299 * r + 0.587 * g + 0.114 * b;
  }
  const rgbMatch = trimmed.match(/^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*[,/]\s*[0-9.%]+)?\s*\)$/i);
  if (rgbMatch) {
    const r = Math.min(255, Number(rgbMatch[1]));
    const g = Math.min(255, Number(rgbMatch[2]));
    const b = Math.min(255, Number(rgbMatch[3]));
    return 0.299 * r + 0.587 * g + 0.114 * b;
  }
  if (/^white$/i.test(trimmed)) return 255;
  if (/^black$/i.test(trimmed)) return 0;
  return null;
}

export function isDarkHexColor(hex: string): boolean {
  const lum = parseColorLuminance(hex);
  return lum !== null && lum < 128;
}

/**
 * Selects a polarity-matched `--surface` card background color from a template's palette.
 * Prevents high-contrast ink colors (e.g. `#000000` at `palette[2]` in a white-background theme)
 * from being mapped onto `--surface`.
 */
export function pickSurfaceColorForPageBg(
  pageBg: string,
  palette?: string[],
  accentColor?: string,
  fallback?: string,
): string {
  const bgNorm = (pageBg || '#FFFFFF').trim().toLowerCase();
  const accentNorm = (accentColor || '').trim().toLowerCase();
  const bgIsDark = isDarkHexColor(bgNorm);
  const defaultSurface = fallback ?? (bgIsDark ? '#181C24' : '#F4F5F7');

  const isPolarityMatchedSurface = (candidate: string): boolean => {
    const clean = sanitizeThemeTokenValue('--surface', candidate);
    if (!clean) return false;
    const norm = clean.toLowerCase();
    if (norm === bgNorm || (accentNorm && norm === accentNorm)) return false;
    const lum = parseColorLuminance(clean);
    if (lum === null) return false;
    // Light theme surfaces should be subtle light tints (luma >= 190);
    // dark theme surfaces should be elevated dark neutrals (luma < 110).
    return bgIsDark ? lum < 110 : lum >= 190;
  };

  const pal = Array.isArray(palette) ? palette.map((c) => String(c || '').trim()).filter(Boolean) : [];
  // Preserve legacy `[accent, accentDeep, surface, bg]` convention first when `pal[2]` actually matches polarity
  if (pal.length >= 3 && isPolarityMatchedSurface(pal[2])) {
    return sanitizeThemeTokenValue('--surface', pal[2])!;
  }
  for (let i = 1; i < pal.length; i += 1) {
    if (isPolarityMatchedSurface(pal[i])) {
      return sanitizeThemeTokenValue('--surface', pal[i])!;
    }
  }
  return defaultSurface;
}

// A deck's text language is independent of its interactive controls.
// Use the author's slide headings, never sample copy from the style library.
export function deckTextLanguage(headings: string): UiLocale {
  const chinese = headings.match(/\p{Script=Han}/gu)?.length ?? 0;
  const latin = headings.match(/\p{Script=Latin}+/gu)?.length ?? 0;
  if (!chinese && !latin) return uiLocale();
  return chinese >= latin ? 'zh-CN' : 'en';
}

function chapterLabel(number: number, language: UiLocale): string {
  return language === 'en' ? `Chapter ${number}` : `第${CN_NUMERALS[number] ?? number}章`;
}

export interface AssembleDeckOptions {
  title: string;
  language?: UiLocale;
  brandName?: string;
  projectName?: string;
  extraKeepText?: string[];
  themeOverrides?: Record<string, string>;
}

export const STUDIO_THEME_TOKEN_KEYS = [
  '--bg',
  '--surface',
  '--accent',
  '--accent-deep',
  '--ink',
  '--body',
  '--muted',
  '--line',
  '--radius-card',
  '--font-heading',
  '--font-body',
] as const;

export type StudioThemeTokenKey = (typeof STUDIO_THEME_TOKEN_KEYS)[number];

const STUDIO_THEME_TOKEN_KEY_SET = new Set<string>(STUDIO_THEME_TOKEN_KEYS);

const THEME_COLOR_TOKENS = new Set<string>([
  '--bg',
  '--surface',
  '--accent',
  '--accent-deep',
  '--ink',
  '--body',
  '--muted',
  '--line',
]);

export function normalizeThemeTokenKey(rawKey: string): StudioThemeTokenKey | null {
  const k = rawKey.trim().toLowerCase();
  const normalized = k.startsWith('--') ? k : `--${k}`;
  return STUDIO_THEME_TOKEN_KEY_SET.has(normalized) ? (normalized as StudioThemeTokenKey) : null;
}

export function sanitizeThemeTokenValue(key: StudioThemeTokenKey, rawVal: string): string | null {
  const val = String(rawVal ?? '').trim();
  if (!val || val.length > 240) return null;
  if (/[;{}<>\\]|expression\s*\(|javascript:|url\s*\(/i.test(val)) return null;
  if (THEME_COLOR_TOKENS.has(key)) {
    if (
      /^#[0-9a-f]{3,8}$/i.test(val) ||
      /^(?:rgb|rgba|hsl|hsla)\(\s*[0-9.,%\s/+-]+\)$/i.test(val) ||
      /^(?:transparent|currentcolor|white|black)$/i.test(val)
    ) {
      return val;
    }
    return null;
  }
  if (key === '--radius-card') {
    return /^(?:0|\d{1,3}(?:\.\d+)?(?:px|rem|em|%))$/.test(val) ? val : null;
  }
  // Font stacks: allow letters, digits, CJK, spaces, quotes, commas, hyphens
  if (/^[\w\s'",.\-\u4e00-\u9fff]+$/.test(val)) {
    return val;
  }
  return null;
}

const BUILTIN_THEME_DEFAULTS: Record<BuiltinPptStyleId, Partial<Record<StudioThemeTokenKey, string>>> = {
  'cobalt-white': {
    '--bg': '#FFFFFF',
    '--surface': '#EAEBF9',
    '--accent': '#1B1AB4',
    '--accent-deep': '#040A68',
    '--ink': '#05050A',
    '--body': '#2E3244',
    '--muted': '#646A80',
    '--line': '#D8DCF2',
    '--radius-card': '20px',
  },
  'obsidian-editorial': {
    '--bg': '#FFFFFF',
    '--surface': '#F4F4F3',
    '--accent': '#0A0A0A',
    '--accent-deep': '#262626',
    '--ink': '#0A0A0A',
    '--body': '#262626',
    '--muted': '#595959',
    '--line': '#D4D4D2',
    '--radius-card': '0px',
  },
  'teal-paper': {
    '--bg': '#FBFBF8',
    '--surface': '#F3F2EC',
    '--accent': '#20808D',
    '--accent-deep': '#13343B',
    '--ink': '#13343B',
    '--body': '#2D4349',
    '--muted': '#66757A',
    '--line': '#DCDAD1',
    '--radius-card': '12px',
  },
  'ink-grid': {
    '--bg': '#FFFFFF',
    '--surface': '#EAEBEB',
    '--accent': '#141517',
    '--accent-deep': '#1E1F21',
    '--ink': '#141517',
    '--body': '#2D3035',
    '--muted': '#8A8D91',
    '--line': '#D0D2D5',
    '--radius-card': '0px',
  },
  'violet-pioneer': {
    '--bg': '#FFFFFF',
    '--surface': '#F4F4F5',
    '--accent': '#A100FF',
    '--accent-deep': '#7500C0',
    '--ink': '#000000',
    '--body': '#27272A',
    '--muted': '#71717A',
    '--line': '#E4E4E7',
    '--radius-card': '0px',
  },
  'vitality-green': {
    '--bg': '#FFFFFF',
    '--surface': '#F1F2F4',
    '--accent': '#76BC21',
    '--accent-deep': '#0D0E10',
    '--ink': '#0D0E10',
    '--body': '#2C2F36',
    '--muted': '#68707C',
    '--line': '#DCE0E5',
    '--radius-card': '8px',
  },
  'soft-glow-editorial': {
    '--bg': '#F6F3EE',
    '--surface': '#FFFFFF',
    '--accent': '#19A1B1',
    '--accent-deep': '#282A27',
    '--ink': '#282A27',
    '--body': '#3E423D',
    '--muted': '#737670',
    '--line': '#DFDBD3',
    '--radius-card': '16px',
  },
  'cobalt-risograph': {
    '--bg': '#EFEAE2',
    '--surface': '#FFFFFF',
    '--accent': '#0E3BFA',
    '--accent-deep': '#141210',
    '--ink': '#141210',
    '--body': '#2E2A26',
    '--muted': '#6E6860',
    '--line': '#141210',
    '--radius-card': '0px',
  },
};

export function sanitizeThemeOverridesRecord(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [rawKey, rawVal] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof rawVal !== 'string') continue;
    const k = normalizeThemeTokenKey(rawKey);
    if (!k) continue;
    const clean = sanitizeThemeTokenValue(k, rawVal);
    if (clean) out[k] = clean;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function resolveDeckThemeTokens(
  styleId: PptStyleId,
  themeOverrides?: Record<string, string>,
): Record<StudioThemeTokenKey, string> {
  const canonical = normalizeStyleId(styleId);
  const preset = getStylePreset(canonical);
  const builtinDefaults = (BUILTIN_THEME_DEFAULTS as Record<string, Partial<Record<StudioThemeTokenKey, string>>>)[
    canonical
  ];
  const safeBg = sanitizeCssColorOrBackground(preset.pageBg, '#FFFFFF');
  const darkBg = isDarkHexColor(safeBg);
  const safeAccent =
    sanitizeThemeTokenValue('--accent', preset.accentColor) ??
    sanitizeCssColorOrBackground(preset.accentColor, '#1A56C2');
  const safeSurface = pickSurfaceColorForPageBg(
    safeBg,
    preset.palette,
    safeAccent,
    darkBg ? '#181C24' : '#F7FAFE',
  );
  const pal = Array.isArray(preset.palette) ? preset.palette.filter(Boolean) : [];
  const rawPal1 = pal.length > 2 ? (pal[1] ?? '') : '';
  const pal1MatchesBg = Boolean(rawPal1 && rawPal1.trim().toLowerCase() === safeBg.trim().toLowerCase());
  const safeAccentDeep =
    (!pal1MatchesBg && rawPal1
      ? sanitizeThemeTokenValue('--accent-deep', rawPal1) ?? sanitizeCssColorOrBackground(rawPal1, '')
      : '') || safeAccent;
  const base: Record<StudioThemeTokenKey, string> = {
    '--bg': builtinDefaults?.['--bg'] || safeBg,
    '--surface': builtinDefaults?.['--surface'] || safeSurface,
    '--accent': builtinDefaults?.['--accent'] || safeAccent,
    '--accent-deep': builtinDefaults?.['--accent-deep'] || safeAccentDeep,
    '--ink': builtinDefaults?.['--ink'] || (darkBg ? '#F8FAFC' : '#0F172A'),
    '--body': builtinDefaults?.['--body'] || (darkBg ? '#CBD5E1' : '#334155'),
    '--muted': builtinDefaults?.['--muted'] || (darkBg ? '#94A3B8' : '#64748B'),
    '--line': builtinDefaults?.['--line'] || (darkBg ? 'rgba(255,255,255,0.16)' : '#DCE5F2'),
    '--radius-card': builtinDefaults?.['--radius-card'] || '8px',
    '--font-heading': builtinDefaults?.['--font-heading'] || CJK_FALLBACK_STACK,
    '--font-body': builtinDefaults?.['--font-body'] || CJK_FALLBACK_STACK,
  };
  const applyOverrides = (overrides?: Record<string, string>) => {
    if (!overrides) return;
    for (const [rawKey, rawVal] of Object.entries(overrides)) {
      const k = normalizeThemeTokenKey(rawKey);
      if (!k) continue;
      const clean = sanitizeThemeTokenValue(k, rawVal);
      if (clean) base[k] = clean;
    }
  };
  applyOverrides(preset.themeOverrides);
  applyOverrides(themeOverrides);
  return base;
}

export function buildDeckThemeStyleTag(
  styleId: PptStyleId,
  themeOverrides?: Record<string, string>,
): string {
  const tokens = resolveDeckThemeTokens(styleId, themeOverrides);
  const decls = STUDIO_THEME_TOKEN_KEYS.map((k) => `${k}:${tokens[k]}`).join(';');
  return `<style data-studio-theme>:root{${decls};}</style>`;
}

export function assembleDeckHtml(
  styleId: PptStyleId,
  meta: AssembleDeckOptions,
  sections: string[],
): string {
  const { headHtml } = parseStyleLibrary(styleId);
  const language = meta.language ?? deckTextLanguage(meta.title);
  const safeTitle = escapeHtml(meta.title.trim() || tr('解决方案汇报'));

  let head = headHtml || `<!DOCTYPE html>\n<html lang="zh-CN">\n<head>\n<meta charset="utf-8">\n<title>${safeTitle}</title>\n</head>\n<body>\n`;
  head = head.replace(/(<html\b[^>]*\slang=["'])zh-CN(["'])/i, `$1${language}$2`);
  if (/<title>[\s\S]*?<\/title>/i.test(head)) {
    head = head.replace(/<title>[\s\S]*?<\/title>/i, () => `<title>${safeTitle}</title>`);
  }

  // Append intentional brand/project strings to <!-- keep-text: ... --> so residue check respects user's real naming
  const keepExtras = [meta.brandName, meta.projectName, ...(meta.extraKeepText ?? [])]
    .map((s) => (s || '').trim())
    .filter(Boolean);
  if (keepExtras.length > 0) {
    const keepComment = `<!-- keep-text: ${keepExtras.map((s) => sanitizeHtmlCommentText(s).replace(/\|/g, '／')).join(' | ')} -->`;
    if (head.includes('</head>')) {
      head = head.replace('</head>', `${keepComment}\n</head>`);
    } else {
      head += `\n${keepComment}\n`;
    }
  }

  // Inject CSS :root theme token layer (merged style preset + per-project themeOverrides).
  const themeStyle = buildDeckThemeStyleTag(styleId, meta.themeOverrides);
  if (head.includes('</head>') && !head.includes('data-studio-theme')) {
    head = head.replace('</head>', `${themeStyle}\n</head>`);
  }

  // Ensure html/body has offline-safe CJK fallback font
  const fontFallbackStyle = `<style data-studio-fonts>section,body{font-family:${CJK_FALLBACK_STACK};}</style>`;
  if (head.includes('</head>') && !head.includes('data-studio-fonts')) {
    head = head.replace('</head>', `${fontFallbackStyle}\n</head>`);
  }

  const normalizedSections = sections.map(ensureSectionFontFallback).join('\n\n');

  return `${head}<deck-stage width="1920" height="1080">\n\n${normalizedSections}\n\n</deck-stage>\n<script src="deck-stage.js"></script>\n<script src="image-slot.js"></script>\n<script src="studio-guest.js"></script>\n</body>\n</html>\n`;
}

const COVER_FIT_SCRIPT = `
    (() => {
      const stage = document.getElementById('studio-cover-stage');
      if (!stage) return;
      const sec = stage.querySelector('section');
      if (sec) {
        const bg = getComputedStyle(sec).backgroundColor;
        if (bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent') {
          document.body.style.backgroundColor = bg;
        }
      }
      const fit = () => {
        const rect = document.documentElement.getBoundingClientRect();
        const w = rect.width || document.documentElement.clientWidth || window.innerWidth || 320;
        const h = rect.height || document.documentElement.clientHeight || window.innerHeight || 180;
        const s = Math.min(w / 1920, h / 1080);
        const ox = Math.max(0, (w - 1920 * s) / 2);
        const oy = Math.max(0, (h - 1080 * s) / 2);
        stage.style.transform = 'translate(' + ox + 'px,' + oy + 'px) scale(' + s + ')';
      };
      fit();
      if (typeof ResizeObserver !== 'undefined') {
        new ResizeObserver(fit).observe(document.documentElement);
      } else {
        window.addEventListener('resize', fit);
      }
    })();
  `;

export const COVER_FIT_SCRIPT_CSP_HASH = `sha256-${createHash('sha256').update(COVER_FIT_SCRIPT, 'utf8').digest('base64')}`;

export interface StudioCoverHtmlOptions {
  slotState?: Record<string, unknown> | null;
}

const ALLOWED_COVER_META_NAMES = new Set(['viewport', 'deck-style']);
const ALLOWED_COVER_STYLE_ATTRS = new Set(['data-studio-theme', 'data-studio-fonts']);
const SAFE_COVER_LINK_MEDIA_RE = /^[a-z0-9\s(),.:-]{1,64}$/i;

function isAllowedCoverStylesheetHref(rawHref: string): boolean {
  const trimmed = rawHref.trim();
  if (!trimmed || trimmed.length > 1024 || /[\u0000-\u001f\u007f]/.test(trimmed)) return false;
  if (/^https:\/\//i.test(trimmed)) {
    try {
      const u = new URL(trimmed);
      return u.protocol === 'https:' && u.hostname.toLowerCase() === 'fonts.googleapis.com';
    } catch {
      return false;
    }
  }
  if (isDangerousUrlValue(trimmed)) return false;
  const pathOnly = trimmed.split(/[?#]/, 1)[0];
  if (!pathOnly || !/\.css$/i.test(pathOnly)) return false;
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) || trimmed.startsWith('/') || trimmed.startsWith('\\')) {
    return false;
  }
  return !pathOnly.split(/[/\\]/).some((seg) => seg === '..');
}

function sanitizeCoverHeadHtml(deckHtml: string): string {
  if (!deckHtml) return '';
  const doc = parseHtml(deckHtml);
  const htmlEl = doc.childNodes.find(
    (n): n is DefaultTreeAdapterTypes.Element =>
      isAstElement(n) && n.namespaceURI === XHTML_NS && n.tagName.toLowerCase() === 'html',
  );
  const headEl = htmlEl?.childNodes.find(
    (n): n is DefaultTreeAdapterTypes.Element =>
      isAstElement(n) && n.namespaceURI === XHTML_NS && n.tagName.toLowerCase() === 'head',
  );
  if (!headEl) return '';

  const out: string[] = [];
  for (const child of headEl.childNodes) {
    if (!isAstElement(child) || child.namespaceURI !== XHTML_NS) continue;
    const tag = child.tagName.toLowerCase();

    if (tag === 'meta') {
      // Drop charset (emitted cleanly by cover shell), http-equiv (refresh/CSP/cookie), and unknown meta tags.
      if (getAstAttrOptional(child, 'http-equiv') !== undefined) continue;
      if (getAstAttrOptional(child, 'charset') !== undefined) continue;
      const nameVal = (getAstAttrOptional(child, 'name') ?? '').trim().toLowerCase();
      if (!ALLOWED_COVER_META_NAMES.has(nameVal)) continue;
      const contentVal = (getAstAttrOptional(child, 'content') ?? '')
        .replace(/[\r\n\0]+/g, ' ')
        .trim()
        .slice(0, 256);
      if (!contentVal) continue;
      out.push(`<meta name="${escapeAttr(nameVal)}" content="${escapeAttr(contentVal)}">`);
      continue;
    }

    if (tag === 'title') {
      const titleText = child.childNodes
        .map((n) => ('value' in n && typeof n.value === 'string' ? n.value : ''))
        .join('')
        .replace(/[\r\n\0]+/g, ' ')
        .trim()
        .slice(0, 256);
      if (titleText) {
        out.push(`<title>${escapeHtml(titleText)}</title>`);
      }
      continue;
    }

    if (tag === 'style') {
      const rawCss = child.childNodes
        .map((n) => ('value' in n && typeof n.value === 'string' ? n.value : ''))
        .join('');
      const safeCss = sanitizeStyleSheetCss(rawCss);
      if (!safeCss.trim() || STYLE_CLOSE_IN_TEXT_RE.test(safeCss)) continue;
      const keptAttrs: string[] = [];
      for (const attr of child.attrs ?? []) {
        if (attr.prefix) continue;
        const lower = attr.name.toLowerCase();
        if (ALLOWED_COVER_STYLE_ATTRS.has(lower) && !keptAttrs.includes(lower)) {
          keptAttrs.push(lower);
        }
      }
      const attrSuffix = keptAttrs.length > 0 ? ` ${keptAttrs.join(' ')}` : '';
      out.push(`<style${attrSuffix}>${safeCss}</style>`);
      continue;
    }

    if (tag === 'link') {
      const rel = (getAstAttrOptional(child, 'rel') ?? '').trim().toLowerCase();
      if (rel !== 'stylesheet') continue;
      const href = (getAstAttrOptional(child, 'href') ?? '').trim();
      if (!isAllowedCoverStylesheetHref(href)) continue;
      const media = (getAstAttrOptional(child, 'media') ?? '').trim();
      const mediaAttr = media && SAFE_COVER_LINK_MEDIA_RE.test(media) ? ` media="${escapeAttr(media)}"` : '';
      out.push(`<link rel="stylesheet" href="${escapeAttr(href)}"${mediaAttr}>`);
    }
  }

  return out.join('\n  ');
}

function serializeCoverJsonScript(value: Record<string, unknown>): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function buildInlineCoverSlotStateJson(
  sectionHtml: string,
  rawSlotState?: Record<string, unknown> | null,
): string {
  if (!sectionHtml || !rawSlotState || typeof rawSlotState !== 'object' || Array.isArray(rawSlotState)) {
    return '{}';
  }
  const slotIds = new Set<string>();
  for (const el of collectElementsInHtml(sectionHtml, 'image-slot')) {
    const id = (getAstAttrOptional(el, 'id') ?? '').trim();
    if (id) slotIds.add(id);
  }
  if (slotIds.size === 0) return '{}';

  const filtered: Record<string, unknown> = {};
  for (const slotId of slotIds) {
    if (!Object.prototype.hasOwnProperty.call(rawSlotState, slotId)) continue;
    const rawVal = rawSlotState[slotId];
    if (typeof rawVal === 'string') {
      const trimmed = rawVal.trim();
      if (SAFE_DATA_IMAGE_RE.test(trimmed)) {
        filtered[slotId] = trimmed;
      }
      continue;
    }
    if (rawVal && typeof rawVal === 'object' && !Array.isArray(rawVal)) {
      const obj = rawVal as Record<string, unknown>;
      const entry: Record<string, unknown> = {};
      if (typeof obj.u === 'string') {
        const trimmed = obj.u.trim();
        if (SAFE_DATA_IMAGE_RE.test(trimmed)) {
          entry.u = trimmed;
        }
      }
      if (typeof obj.s === 'number' && Number.isFinite(obj.s)) entry.s = obj.s;
      if (typeof obj.x === 'number' && Number.isFinite(obj.x)) entry.x = obj.x;
      if (typeof obj.y === 'number' && Number.isFinite(obj.y)) entry.y = obj.y;
      if (Object.keys(entry).length > 0) {
        filtered[slotId] = entry;
      }
    }
  }
  return serializeCoverJsonScript(filtered);
}

export function buildStudioCoverHtml(
  deckHtml: string,
  slideIndex?: number,
  opts?: StudioCoverHtmlOptions,
): string {
  const sections = parseDeckSections(deckHtml);
  const targetSection =
    typeof slideIndex === 'number' && Number.isInteger(slideIndex) && slideIndex >= 0 && slideIndex < sections.length
      ? sections[slideIndex]
      : (sections.find((s) => !hasTagAttr(s, 'section', 'data-deck-skip')) ?? sections[0] ?? '');
  return buildStudioSectionCoverHtml(deckHtml, targetSection, opts);
}

export function buildStudioSectionCoverHtml(
  deckHtml: string,
  rawSectionHtml: string,
  opts?: StudioCoverHtmlOptions,
): string {
  const headInner = sanitizeCoverHeadHtml(deckHtml);

  let firstSectionHtml = rawSectionHtml || '';
  if (firstSectionHtml) {
    firstSectionHtml = sanitizeSectionHtml(firstSectionHtml);
    if (hasTagAttr(firstSectionHtml, 'section', 'data-deck-skip')) {
      firstSectionHtml = removeTagAttr(firstSectionHtml, 'section', 'data-deck-skip');
    }
    if (!hasTagAttr(firstSectionHtml, 'section', 'data-deck-active')) {
      firstSectionHtml = setTagAttr(firstSectionHtml, 'section', 'data-deck-active', '');
    }
  }

  const inlineSlotStateJson = buildInlineCoverSlotStateJson(firstSectionHtml, opts?.slotState);

  return `<!DOCTYPE html>
<html lang="${getTagAttr(deckHtml, 'html', 'lang') === 'en' ? 'en' : 'zh-CN'}" data-om-exporting>
<head>
  <meta charset="UTF-8" />
  ${headInner}
  <style data-studio-cover>
    :where(h1, h2, h3, h4, h5, h6) { text-wrap: balance; }
    :where(p, li, blockquote, figcaption) { text-wrap: pretty; }
    html, body {
      margin: 0 !important;
      padding: 0 !important;
      width: 100% !important;
      height: 100% !important;
      overflow: hidden !important;
      background: #ffffff;
      user-select: none;
      pointer-events: none;
    }
    deck-stage,
    deck-stage:not(:defined) {
      visibility: visible !important;
      display: block !important;
    }
    #studio-cover-viewport {
      position: relative;
      width: 100vw;
      height: 100vh;
      overflow: hidden;
    }
    #studio-cover-stage {
      display: block !important;
      width: 1920px !important;
      height: 1080px !important;
      transform-origin: 0 0 !important;
      position: absolute !important;
      left: 0;
      top: 0;
      overflow: hidden !important;
    }
    #studio-cover-stage > section {
      position: absolute !important;
      inset: 0 !important;
      width: 1920px !important;
      height: 1080px !important;
      margin: 0 !important;
      visibility: visible !important;
      opacity: 1 !important;
      box-sizing: border-box !important;
      overflow: hidden !important;
    }
  </style>
</head>
<body>
  <div id="studio-cover-viewport">
    <deck-stage id="studio-cover-stage" width="1920" height="1080">${firstSectionHtml}</deck-stage>
  </div>
  <script type="application/json" id="studio-image-slots-state">${inlineSlotStateJson}</script>
  <script src="./image-slot.js"></script>
  <script>${COVER_FIT_SCRIPT}</script>
</body>
</html>
`;
}

// ── Paired Step + Arrow / Card Grid +/-1 Adjuster ──────────────────────────────

interface ElementNode {
  tag: string;
  openTag: string;
  closeTag: string;
  start: number; // in full string
  end: number;
  innerStart: number;
  innerEnd: number;
  style: string;
  children: ElementNode[];
  text: string;
}

const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const ARROW_GLYPH_RE = /^[→←↑↓›»▶▸►▼▲◀➜➔⟶⇢⇒]$/;

function parseElementTree(html: string): ElementNode | null {
  const stack: ElementNode[] = [];
  let root: ElementNode | null = null;
  const tagRe = /<\/?([a-zA-Z][\w-]*)(\s[^>]*?)?\s*\/?>/g;
  let m: RegExpExecArray | null;

  while ((m = tagRe.exec(html)) !== null) {
    const full = m[0];
    const tag = m[1].toLowerCase();
    const isClose = full.startsWith('</');
    const selfClose = full.endsWith('/>') || VOID_TAGS.has(tag);

    if (!isClose) {
      const styleMatch = full.match(/\bstyle=(?:"([^"]*)"|'([^']*)')/i);
      const node: ElementNode = {
        tag,
        openTag: full,
        closeTag: selfClose ? '' : `</${tag}>`,
        start: m.index,
        end: m.index + full.length,
        innerStart: m.index + full.length,
        innerEnd: m.index + full.length,
        style: styleMatch?.[1] ?? styleMatch?.[2] ?? '',
        children: [],
        text: '',
      };
      if (stack.length > 0) stack[stack.length - 1].children.push(node);
      else if (!root) root = node;

      if (!selfClose) {
        stack.push(node);
      } else {
        node.text = stripHtmlTags(html.slice(node.start, node.end));
      }
    } else {
      // Pop matching open tag
      let idx = stack.length - 1;
      while (idx >= 0 && stack[idx].tag !== tag) idx -= 1;
      if (idx >= 0) {
        const closed = stack[idx];
        stack.length = idx;
        closed.innerEnd = m.index;
        closed.end = m.index + full.length;
        closed.closeTag = full;
        closed.text = stripHtmlTags(html.slice(closed.innerStart, closed.innerEnd)).trim();
      }
    }
  }
  return root;
}

function isCssTriangleNode(node: ElementNode, html: string): boolean {
  const checkStyle = (st: string) =>
    /\bwidth\s*:\s*0(?:px)?\b/i.test(st) &&
    /\bheight\s*:\s*0(?:px)?\b/i.test(st) &&
    /\bborder-(?:left|right|top|bottom)\s*:/i.test(st);
  if (checkStyle(node.style)) return true;
  if (node.children.length === 1 && !node.text) {
    return isCssTriangleNode(node.children[0], html);
  }
  return /border-(?:left|right|top|bottom)\s*:\s*\d+px\s+solid\s+#/i.test(html.slice(node.start, node.end)) && !node.text;
}

function isArrowElement(node: ElementNode, html: string): boolean {
  if (node.text && ARROW_GLYPH_RE.test(node.text)) return true;
  if (!node.text && isCssTriangleNode(node, html)) return true;
  return false;
}

export function adjustSectionStepCount(
  sectionHtml: string,
  delta: 1 | -1,
  targetText?: string,
): { html: string; changed: boolean; message: string } {
  const root = parseElementTree(sectionHtml);
  if (!root) return { html: sectionHtml, changed: false, message: tr('无法解析当前页结构') };

  const needle = (targetText || '').replace(/\s+/g, ' ').trim().slice(0, 24);

  interface Candidate {
    node: ElementNode;
    pairedArrows: boolean;
    stepCount: number;
    score: number;
  }
  const candidates: Candidate[] = [];

  const visit = (node: ElementNode) => {
    const st = node.style;
    const isFlexOrGrid = /\bdisplay\s*:\s*(?:inline-)?(?:flex|grid)\b/i.test(st);
    const flowKids = node.children.filter((c) => !/\bposition\s*:\s*(?:absolute|fixed)\b/i.test(c.style));
    const matchesNeedle = Boolean(needle && node.text.replace(/\s+/g, ' ').includes(needle));

    if (isFlexOrGrid && flowKids.length >= 3) {
      const alternating =
        flowKids.length % 2 === 1 &&
        flowKids.every((k, idx) => (idx % 2 === 1 ? isArrowElement(k, sectionHtml) : !isArrowElement(k, sectionHtml)));
      if (alternating) {
        const steps = (flowKids.length + 1) / 2;
        candidates.push({
          node,
          pairedArrows: true,
          stepCount: steps,
          score: (matchesNeedle ? 1000 : 0) + 100 - candidates.length,
        });
      } else {
        const nonEmpty = flowKids.filter((k) => k.text.length >= 2);
        const isGridCols = /\bgrid-template-columns\s*:/i.test(st);
        if (
          nonEmpty.length === flowKids.length &&
          flowKids.length >= 3 &&
          flowKids.length <= 8 &&
          (isGridCols || flowKids.every((k) => /\bflex\s*:\s*1\b/i.test(k.style)))
        ) {
          candidates.push({
            node,
            pairedArrows: false,
            stepCount: flowKids.length,
            score: (matchesNeedle ? 1000 : 0) + 50 - candidates.length,
          });
        }
      }
    }
    node.children.forEach(visit);
  };
  visit(root);

  candidates.sort((a, b) => b.score - a.score);
  const best = candidates[0];
  if (!best) {
    return { html: sectionHtml, changed: false, message: tr('当前版式没有可增删的成组步骤或并列卡片') };
  }

  const cont = best.node;
  const flowKids = cont.children.filter((c) => !/\bposition\s*:\s*(?:absolute|fixed)\b/i.test(c.style));

  if (delta === -1 && best.stepCount <= 2) {
    return { html: sectionHtml, changed: false, message: tr('至少保留 2 个步骤/卡片，不能再减少') };
  }
  if (delta === 1 && best.stepCount >= 7) {
    return { html: sectionHtml, changed: false, message: tr('单行步骤已达上限（7 项），建议拆分页面或换版式') };
  }

  let updatedInner = sectionHtml.slice(cont.innerStart, cont.innerEnd);
  let updatedOpenTag = cont.openTag;

  if (best.pairedArrows) {
    if (delta === -1) {
      // Remove the last arrow + last step (or penultimate arrow + step if last step is a dark "highlight" summary box? Removing last arrow + last step is cleanest and preserves preceding steps)
      const prevArrow = flowKids[flowKids.length - 2];
      const lastStep = flowKids[flowKids.length - 1];
      const cutStart = prevArrow.start - cont.innerStart;
      const cutEnd = lastStep.end - cont.innerStart;
      updatedInner = updatedInner.slice(0, cutStart) + updatedInner.slice(cutEnd);
    } else {
      // Clone last arrow + a normal-styled step (prefer second-to-last step if last step has dark highlight background, else last step)
      const lastArrow = flowKids[flowKids.length - 2];
      const lastStep = flowKids[flowKids.length - 1];
      const prevStep = flowKids.length >= 3 ? flowKids[flowKids.length - 3] : lastStep;
      const arrowHtml = sectionHtml.slice(lastArrow.start, lastArrow.end);
      const templateStepHtml = bumpStepOrdinal(sectionHtml.slice(prevStep.start, prevStep.end), best.stepCount + 1);
      // Insert right before the last step if the last step looks highlighted, otherwise append at the end
      const lastLooksHighlighted =
        prevStep !== lastStep &&
        extractBgColor(lastStep.style) !== extractBgColor(prevStep.style) &&
        Boolean(extractBgColor(lastStep.style));
      if (lastLooksHighlighted) {
        const insertAt = lastArrow.end - cont.innerStart;
        const bumpedLast = bumpStepOrdinal(sectionHtml.slice(lastStep.start, lastStep.end), best.stepCount + 1);
        const midStep = bumpStepOrdinal(sectionHtml.slice(prevStep.start, prevStep.end), best.stepCount);
        const lastStepRelStart = lastStep.start - cont.innerStart;
        const lastStepRelEnd = lastStep.end - cont.innerStart;
        updatedInner =
          updatedInner.slice(0, insertAt) +
          '\n' +
          midStep +
          '\n' +
          arrowHtml +
          updatedInner.slice(insertAt, lastStepRelStart) +
          bumpedLast +
          updatedInner.slice(lastStepRelEnd);
      } else {
        const insertAt = lastStep.end - cont.innerStart;
        updatedInner = updatedInner.slice(0, insertAt) + '\n' + arrowHtml + '\n' + templateStepHtml + updatedInner.slice(insertAt);
      }
    }
    updatedOpenTag = updateGridColumnsForPairedSteps(updatedOpenTag, best.stepCount + delta);
  } else {
    if (delta === -1) {
      const prevCard = flowKids[flowKids.length - 2];
      const lastCard = flowKids[flowKids.length - 1];
      updatedInner =
        updatedInner.slice(0, prevCard.end - cont.innerStart) + updatedInner.slice(lastCard.end - cont.innerStart);
    } else {
      const lastCard = flowKids[flowKids.length - 1];
      const prevCard = flowKids.length >= 2 ? flowKids[flowKids.length - 2] : lastCard;
      const cloneHtml = bumpStepOrdinal(sectionHtml.slice(prevCard.start, prevCard.end), best.stepCount + 1);
      const insertAt = lastCard.end - cont.innerStart;
      updatedInner = updatedInner.slice(0, insertAt) + '\n' + cloneHtml + updatedInner.slice(insertAt);
    }
    updatedOpenTag = updateGridColumnsForUniformCards(updatedOpenTag, best.stepCount, best.stepCount + delta);
  }

  const nextHtml =
    sectionHtml.slice(0, cont.start) +
    updatedOpenTag +
    updatedInner +
    cont.closeTag +
    sectionHtml.slice(cont.end);

  const nextCount = best.stepCount + delta;
  return {
    html: nextHtml,
    changed: true,
    message: best.pairedArrows
      ? tr('已同步调整步骤与连接箭头（当前 {0} 步）', nextCount)
      : tr('已调整并列卡片数量（当前 {0} 项）', nextCount),
  };
}

function extractBgColor(style: string): string {
  const m = style.match(/\bbackground(?:-color)?\s*:\s*([^;]+)/i);
  return (m?.[1] || '').trim().toLowerCase();
}

function bumpStepOrdinal(cardHtml: string, nextNum: number): string {
  const pad = pad2(nextNum);
  let out = cardHtml;
  if (/STEP\s*\d+/i.test(out)) {
    out = out.replace(/STEP\s*\d+/i, `STEP ${nextNum}`);
  } else if (/>\s*0\d\s*</.test(out)) {
    out = out.replace(/(>\s*)0\d(\s*<)/, `$1${pad}$2`);
  } else if (/>\s*[1-9]\s*</.test(out)) {
    out = out.replace(/(>\s*)[1-9](\s*<)/, `$1${nextNum}$2`);
  }
  return out;
}

function updateGridColumnsForPairedSteps(openTag: string, nextSteps: number): string {
  return openTag.replace(/grid-template-columns\s*:\s*([^;"]+)/i, (_m, colsRaw: string) => {
    const tokens = colsRaw.trim().split(/\s+/);
    if (tokens.length >= 3 && tokens.length % 2 === 1) {
      const stepToken = tokens[0] || '1fr';
      const arrowToken = tokens[1] || '44px';
      const rebuilt: string[] = [];
      for (let i = 0; i < nextSteps; i++) {
        if (i > 0) rebuilt.push(arrowToken);
        rebuilt.push(stepToken);
      }
      return `grid-template-columns:${rebuilt.join(' ')}`;
    }
    return _m;
  });
}

function updateGridColumnsForUniformCards(openTag: string, prevCount: number, nextCount: number): string {
  return openTag.replace(/grid-template-columns\s*:\s*([^;"]+)/i, (full, colsRaw: string) => {
    const trimmed = colsRaw.trim();
    const rep = trimmed.match(/^repeat\(\s*(\d+)\s*,\s*([^)]+)\)$/i);
    if (rep && Number(rep[1]) === prevCount) {
      return `grid-template-columns:repeat(${nextCount}, ${rep[2].trim()})`;
    }
    const tokens = trimmed.split(/\s+/);
    if (tokens.length === prevCount && tokens.every((t) => t.endsWith('fr'))) {
      return `grid-template-columns:repeat(${nextCount}, 1fr)`;
    }
    return full;
  });
}

// ── Slot & Text Extraction ─────────────────────────────────────────────────────

export function isVideoAssetSrc(src: string): boolean {
  return /\.(?:mp4|m4v|webm|mov)(?:[?#].*)?$/i.test((src || '').trim());
}

function parseBoolSlotAttr(val: string | undefined, fallback: boolean): boolean {
  if (val === undefined) return fallback;
  const lower = val.trim().toLowerCase();
  if (lower === '0' || lower === 'false' || lower === 'no' || lower === 'off') return false;
  if (lower === '1' || lower === 'true' || lower === 'yes' || lower === 'on' || lower === '') return true;
  return fallback;
}

export function extractSlotsFromSections(sections: string[]): StudioSlotSummary[] {
  const slots: StudioSlotSummary[] = [];
  sections.forEach((sec, slideIndex) => {
    const slideLabel = getTagAttr(sec, 'section', 'data-label') || `P${pad2(slideIndex + 1)}`;
    for (const el of collectElementsInHtml(sec, 'image-slot')) {
      const slotId = (getAstAttrOptional(el, 'id') || '').trim() || `p${pad2(slideIndex + 1)}-slot`;
      const rawPlaceholder = (getAstAttrOptional(el, 'placeholder') || '').trim();
      const placeholder = rawPlaceholder || slotId;
      const rawPrompt = (getAstAttrOptional(el, 'data-prompt') || '').trim();
      const src = getAstAttrOptional(el, 'src') || '';
      const userSource = getAstAttrOptional(el, 'data-source') === 'user';
      const rawMedia = (getAstAttrOptional(el, 'media') || '').toLowerCase();
      const media: 'image' | 'video' = rawMedia === 'video' || isVideoAssetSrc(src) ? 'video' : 'image';
      // Fall back to explicit placeholder text on AI image slots when data-prompt is missing/blank
      // so LLM-authored `<image-slot placeholder="...">` still participates in pendingAiSlots & batch generation.
      const prompt = rawPrompt || (!userSource && media !== 'video' ? rawPlaceholder : '');
      const poster = getAstAttrOptional(el, 'poster') || undefined;
      const rawFit = (getAstAttrOptional(el, 'fit') || '').toLowerCase();
      const fit: 'contain' | 'cover' | undefined =
        rawFit === 'contain' || rawFit === 'cover' ? rawFit : media === 'video' ? 'contain' : undefined;
      const rawDur = getAstAttrOptional(el, 'data-duration');
      const parsedDur = rawDur ? Number.parseFloat(rawDur) : Number.NaN;
      const durationSec = Number.isFinite(parsedDur) && parsedDur > 0 ? parsedDur : undefined;
      slots.push({
        slotId,
        slideIndex,
        slideLabel,
        placeholder,
        prompt,
        src,
        userSource,
        media,
        ...(poster ? { poster } : {}),
        ...(media === 'video'
          ? {
              autoplay: parseBoolSlotAttr(getAstAttrOptional(el, 'autoplay'), true),
              loop: parseBoolSlotAttr(getAstAttrOptional(el, 'loop'), false),
              muted: parseBoolSlotAttr(getAstAttrOptional(el, 'muted'), false),
            }
          : {}),
        ...(fit ? { fit } : {}),
        ...(durationSec !== undefined ? { durationSec } : {}),
      });
    }
  });
  return slots;
}

export interface SlotHtmlPatch {
  src?: string;
  prompt?: string;
  media?: 'image' | 'video' | null;
  poster?: string | null;
  autoplay?: boolean | null;
  loop?: boolean | null;
  muted?: boolean | null;
  fit?: 'contain' | 'cover' | null;
  durationSec?: number | null;
  userSource?: boolean | null;
  transparent?: boolean | null;
  assetId?: string | null;
}

export function updateSlotInSectionHtml(
  sectionHtml: string,
  slotId: string,
  patch: SlotHtmlPatch,
): string {
  return transformElementsInHtml(sectionHtml, 'image-slot', (el) => {
    if ((getAstAttrOptional(el, 'id') || '') !== slotId) return;
    const wasVideo =
      (getAstAttrOptional(el, 'media') || '').toLowerCase() === 'video' ||
      isVideoAssetSrc(getAstAttrOptional(el, 'src') || '');

    if (patch.media === 'video' && getAstAttrOptional(el, 'data-prev-fit') === undefined) {
      const prevFit = (getAstAttrOptional(el, 'fit') || '').trim().toLowerCase();
      setAstAttr(el, 'data-prev-fit', prevFit === 'contain' || prevFit === 'cover' ? prevFit : '__none__');
    }

    if (patch.src !== undefined) {
      if (patch.src) setAstAttr(el, 'src', patch.src);
      else removeAstAttr(el, 'src');
    }
    if (patch.prompt !== undefined) {
      setAstAttr(el, 'data-prompt', patch.prompt);
    }
    if (patch.media !== undefined) {
      if (patch.media === 'video') setAstAttr(el, 'media', 'video');
      else removeAstAttr(el, 'media');
    }
    if (patch.poster !== undefined) {
      if (patch.poster) setAstAttr(el, 'poster', patch.poster);
      else removeAstAttr(el, 'poster');
    }
    if (patch.autoplay !== undefined) {
      if (patch.autoplay === null) removeAstAttr(el, 'autoplay');
      else setAstAttr(el, 'autoplay', patch.autoplay ? '1' : '0');
    }
    if (patch.loop !== undefined) {
      if (patch.loop === null) removeAstAttr(el, 'loop');
      else setAstAttr(el, 'loop', patch.loop ? '1' : '0');
    }
    if (patch.muted !== undefined) {
      if (patch.muted === null) removeAstAttr(el, 'muted');
      else setAstAttr(el, 'muted', patch.muted ? '1' : '0');
    }
    if (patch.fit !== undefined) {
      if (patch.fit) setAstAttr(el, 'fit', patch.fit);
      else removeAstAttr(el, 'fit');
    } else if (patch.media === null && wasVideo) {
      const savedPrevFit = (getAstAttrOptional(el, 'data-prev-fit') || '').trim().toLowerCase();
      if (savedPrevFit === 'cover' || savedPrevFit === 'contain') {
        setAstAttr(el, 'fit', savedPrevFit);
      } else {
        removeAstAttr(el, 'fit');
      }
    }
    if (patch.media === null) {
      removeAstAttr(el, 'data-prev-fit');
    }
    if (patch.durationSec !== undefined) {
      if (patch.durationSec && Number.isFinite(patch.durationSec) && patch.durationSec > 0) {
        setAstAttr(el, 'data-duration', String(Math.round(patch.durationSec * 10) / 10));
      } else {
        removeAstAttr(el, 'data-duration');
      }
    }
    if (patch.userSource !== undefined) {
      if (patch.userSource) setAstAttr(el, 'data-source', 'user');
      else removeAstAttr(el, 'data-source');
    }
    if (patch.transparent !== undefined) {
      if (patch.transparent) setAstAttr(el, 'transparent', '');
      else removeAstAttr(el, 'transparent');
    }
    if (patch.assetId !== undefined) {
      if (patch.assetId) setAstAttr(el, 'data-asset-id', patch.assetId);
      else removeAstAttr(el, 'data-asset-id');
    }
  });
}

export function extractSlidePlainText(sectionHtml: string): { title: string; text: string } {
  const label = getTagAttr(sectionHtml, 'section', 'data-label') || '';
  const withoutScripts = sectionHtml
    .replace(/<(script|style|svg)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<image-slot\b[\s\S]*?<\/image-slot>/gi, ' ');
  const chunks = withoutScripts
    .split(/<[^>]+>/)
    .map((s) => decodeEntities(s).replace(/\s+/g, ' ').trim())
    .filter((s) => s && !/^\d{1,3}(?:\s*\/\s*\d{1,3})?$/.test(s));

  const fallbackTitle = label.replace(/^[LP]?\d{1,3}\s*/i, '').trim();
  const title = fallbackTitle || chunks.find((c) => c.length >= 3 && c.length <= 36) || tr('未命名页面');
  return {
    title,
    text: chunks.join('\n'),
  };
}

export interface SlideVisualOutline {
  title: string;
  layoutKind: string;
  outline: string;
  visualAnchors: string[];
  hasMedia: boolean;
}

function getAstAttr(node: DefaultTreeAdapterTypes.Element, name: string): string {
  const found = node.attrs?.find((a) => a.name.toLowerCase() === name.toLowerCase());
  return found ? found.value : '';
}

function isAstElement(node: DefaultTreeAdapterTypes.Node): node is DefaultTreeAdapterTypes.Element {
  return 'tagName' in node && typeof (node as DefaultTreeAdapterTypes.Element).tagName === 'string';
}

function collectNodeText(node: DefaultTreeAdapterTypes.Node): string {
  if ('value' in node && typeof (node as DefaultTreeAdapterTypes.TextNode).value === 'string') {
    return (node as DefaultTreeAdapterTypes.TextNode).value;
  }
  if (!isAstElement(node)) return '';
  const tag = node.tagName.toLowerCase();
  if (tag === 'script' || tag === 'style' || tag === 'svg') return '';
  if (tag === 'br') return ' ';
  if (tag === 'image-slot') {
    const ph = (getAstAttr(node, 'placeholder') || getAstAttr(node, 'data-prompt') || '').trim();
    const isUser = getAstAttr(node, 'data-source').toLowerCase() === 'user';
    const media = getAstAttr(node, 'media').toLowerCase() === 'video' ? '演示视频' : isUser ? '产品实拍/截图' : '配图';
    return ph ? `[${media}：${ph.slice(0, 60)}]` : `[${media}]`;
  }
  const parts: string[] = [];
  for (const child of node.childNodes ?? []) {
    const t = collectNodeText(child);
    if (t) parts.push(t);
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

function isFooterChromeElement(el: DefaultTreeAdapterTypes.Element): boolean {
  const role = getAstAttr(el, 'data-studio-role').toLowerCase();
  if (role === 'page-num' || role === 'page-fraction' || role === 'brand-name' || role === 'brand-logo') {
    return true;
  }
  const style = getAstAttr(el, 'style').toLowerCase();
  if (/position\s*:\s*absolute/.test(style) && /bottom\s*:\s*(?:0|1[0-9]|2[0-4])px/.test(style)) {
    const txt = collectNodeText(el);
    // Skip slim footer bars containing brand/page number chrome
    if (txt.length <= 70) return true;
  }
  return false;
}

function countGridCols(style: string): number {
  const m = style.match(/grid-template-columns\s*:\s*([^;]+)/i);
  if (!m) return 0;
  const val = m[1].trim();
  const rep = val.match(/repeat\(\s*(\d+)\s*,/i);
  if (rep) return Math.max(1, Number(rep[1]));
  const cleaned = val.replace(/\([^)]*\)/g, 'X');
  return cleaned.split(/\s+/).filter(Boolean).length;
}

function isMediaElement(el: DefaultTreeAdapterTypes.Element): boolean {
  const tag = el.tagName.toLowerCase();
  if (tag === 'image-slot') return true;
  if (tag === 'img') {
    const role = getAstAttr(el, 'data-studio-role').toLowerCase();
    return role !== 'brand-logo';
  }
  return false;
}

function containsStructuralVisual(el: DefaultTreeAdapterTypes.Element): boolean {
  const tag = el.tagName.toLowerCase();
  if (tag === 'script' || tag === 'style' || tag === 'svg') return false;
  if (isFooterChromeElement(el)) return false;
  if (tag === 'table' || isMediaElement(el)) return true;
  for (const ch of el.childNodes ?? []) {
    if (isAstElement(ch) && containsStructuralVisual(ch)) return true;
  }
  return false;
}

function isHorizontalContainer(el: DefaultTreeAdapterTypes.Element): { horiz: boolean; cols: number } {
  const style = getAstAttr(el, 'style').toLowerCase();
  if (/display\s*:\s*grid/.test(style)) {
    const cols = countGridCols(style);
    return { horiz: cols >= 2, cols };
  }
  if (/display\s*:\s*flex/.test(style) && !/flex-direction\s*:\s*column/.test(style)) {
    const childEls = (el.childNodes ?? []).filter(
      (c): c is DefaultTreeAdapterTypes.Element =>
        isAstElement(c) && !['svg', 'style', 'script'].includes(c.tagName.toLowerCase()),
    );
    const meaningful = childEls.filter((c) => collectNodeText(c).length >= 4 || containsStructuralVisual(c));
    if (meaningful.length >= 2) return { horiz: true, cols: meaningful.length };
  }
  return { horiz: false, cols: 0 };
}

/**
 * Parses a slide `<section>` with parse5 to preserve spatial layout (left/right columns,
 * multi-column cards, layered rows, flow chains, tables, and visual/screenshot slots) so
 * script writers can anchor spoken guidance to what the audience actually sees on screen.
 */
export function extractSlideVisualOutline(sectionHtml: string): SlideVisualOutline {
  const plain = extractSlidePlainText(sectionHtml);
  const layoutId = (getTagAttr(sectionHtml, 'section', 'data-layout') || '').trim().toLowerCase();
  if (!sectionHtml || !sectionHtml.trim()) {
    return { title: plain.title, layoutKind: layoutId || 'auto', outline: plain.text, visualAnchors: [], hasMedia: false };
  }

  let frag: DefaultTreeAdapterTypes.DocumentFragment;
  try {
    frag = parseFragment(sectionHtml);
  } catch {
    return { title: plain.title, layoutKind: layoutId || 'auto', outline: plain.text, visualAnchors: [], hasMedia: false };
  }

  const root =
    (frag.childNodes ?? []).find(
      (n): n is DefaultTreeAdapterTypes.Element => isAstElement(n) && n.tagName.toLowerCase() === 'section',
    ) ??
    (frag.childNodes ?? []).find((n): n is DefaultTreeAdapterTypes.Element => isAstElement(n));

  if (!root) {
    return { title: plain.title, layoutKind: layoutId || 'auto', outline: plain.text, visualAnchors: [], hasMedia: false };
  }

  const lines: string[] = [];
  const anchors: string[] = [];
  let hasMedia = false;
  let hasTable = false;
  let hasFlow = false;
  let maxCols = 0;
  const describedMediaNodes = new Set<DefaultTreeAdapterTypes.Element>();
  const allMediaNodes: DefaultTreeAdapterTypes.Element[] = [];

  const collectMediaNodes = (node: DefaultTreeAdapterTypes.Element): void => {
    const tag = node.tagName.toLowerCase();
    if (tag === 'script' || tag === 'style' || tag === 'svg') return;
    if (isFooterChromeElement(node)) return;
    if (isMediaElement(node)) {
      hasMedia = true;
      allMediaNodes.push(node);
      return;
    }
    for (const ch of node.childNodes ?? []) {
      if (isAstElement(ch)) collectMediaNodes(ch);
    }
  };
  collectMediaNodes(root);

  const pushAnchor = (label: string) => {
    const clean = label.replace(/\s+/g, ' ').trim();
    if (!clean || clean.length < 2 || clean.length > 42) return;
    if (!anchors.includes(clean) && anchors.length < 8) anchors.push(clean);
  };

  const describeMediaNode = (el: DefaultTreeAdapterTypes.Element, posLabel?: string): void => {
    if (describedMediaNodes.has(el)) return;
    describedMediaNodes.add(el);
    hasMedia = true;
    const tag = el.tagName.toLowerCase();
    if (tag === 'image-slot') {
      const ph = (getAstAttr(el, 'placeholder') || getAstAttr(el, 'data-prompt') || '').trim();
      const isUser = getAstAttr(el, 'data-source').toLowerCase() === 'user';
      const mediaKind = getAstAttr(el, 'media').toLowerCase() === 'video' ? '演示视频' : isUser ? '产品截图/实图' : '示意配图';
      const desc = ph ? `${mediaKind}「${ph.slice(0, 70)}」` : mediaKind;
      lines.push(`${posLabel ? `[${posLabel}] ` : ''}[画面图示] ${desc}`);
      pushAnchor(posLabel ? `${posLabel}${mediaKind}` : mediaKind);
      return;
    }
    const alt = getAstAttr(el, 'alt').trim();
    const mediaKind = getAstAttr(el, 'data-slot-user') === '1' ? '产品截图/实图' : '画面配图';
    const desc = alt ? `${mediaKind}「${alt.slice(0, 70)}」` : mediaKind;
    lines.push(`${posLabel ? `[${posLabel}] ` : ''}[画面图示] ${desc}`);
    pushAnchor(posLabel ? `${posLabel}${mediaKind}` : mediaKind);
  };

  const describeElementBlock = (el: DefaultTreeAdapterTypes.Element, depth: number, posLabel?: string): void => {
    const tag = el.tagName.toLowerCase();
    if (tag === 'script' || tag === 'style' || tag === 'svg') return;
    if (isFooterChromeElement(el)) return;

    if (isMediaElement(el)) {
      describeMediaNode(el, posLabel);
      return;
    }

    if (tag === 'table') {
      hasTable = true;
      const rows: string[] = [];
      const walkTable = (node: DefaultTreeAdapterTypes.Element) => {
        for (const ch of node.childNodes ?? []) {
          if (!isAstElement(ch)) continue;
          const ct = ch.tagName.toLowerCase();
          if (ct === 'tr') {
            const cells = (ch.childNodes ?? [])
              .filter((c): c is DefaultTreeAdapterTypes.Element => isAstElement(c) && (c.tagName.toLowerCase() === 'td' || c.tagName.toLowerCase() === 'th'))
              .map((c) => collectNodeText(c))
              .filter(Boolean);
            if (cells.length > 0) rows.push(`| ${cells.join(' | ')} |`);
          } else {
            walkTable(ch);
          }
        }
      };
      walkTable(el);
      if (rows.length > 0) {
        let keptRows = rows;
        if (rows.length > 10) {
          const headRows = rows.slice(0, 7);
          const tailCandidates = rows.slice(7);
          const summaryRows = tailCandidates.filter((r, i) => i === tailCandidates.length - 1 || /合计|总计|小计|汇总|total|subtotal/i.test(r));
          const omitted = rows.length - headRows.length - summaryRows.length;
          keptRows = omitted > 0 ? [...headRows, `| …（省略 ${omitted} 行） |`, ...summaryRows] : rows;
        }
        lines.push(`${posLabel ? `[${posLabel}] ` : ''}[对照表]\n${keptRows.join('\n')}`);
        pushAnchor(posLabel ? `${posLabel}对照表` : '页面对照表');
      }
      return;
    }

    const hasStructuralChild = containsStructuralVisual(el);
    const fullText = collectNodeText(el);
    if (!hasStructuralChild && (!fullText || /^\d{1,3}(?:\s*\/\s*\d{1,3})?$/.test(fullText))) return;

    // Detect arrow flow chains inside a horizontal flex/grid container
    const childEls = (el.childNodes ?? []).filter(
      (c): c is DefaultTreeAdapterTypes.Element =>
        isAstElement(c) && !['svg', 'style', 'script'].includes(c.tagName.toLowerCase()) && !isFooterChromeElement(c),
    );
    const arrowChildren = childEls.filter((c) => /^[→↓↑←➜➔▶]$/.test(collectNodeText(c)));
    if (arrowChildren.length >= 1 && childEls.length >= 3) {
      hasFlow = true;
      const steps = childEls
        .map((c) => collectNodeText(c))
        .filter((t) => t && !/^[→↓↑←➜➔▶]$/.test(t));
      if (steps.length >= 2) {
        lines.push(`${posLabel ? `[${posLabel}] ` : ''}[流程链路] ${steps.join(' → ')}`);
        pushAnchor(`${steps.length}步流程链路`);
        return;
      }
    }

    const { horiz, cols } = isHorizontalContainer(el);
    const meaningfulChildren = childEls.filter((c) => {
      if (containsStructuralVisual(c)) return true;
      const t = collectNodeText(c);
      return t.length > 0 && !/^\d{1,3}(?:\s*\/\s*\d{1,3})?$/.test(t);
    });

    // Horizontal multi-column layout (2-col left/right, 3-col left/mid/right, or N cards)
    if (horiz && meaningfulChildren.length >= 2 && depth <= 3 && (fullText.length > 40 || hasStructuralChild)) {
      maxCols = Math.max(maxCols, cols || meaningfulChildren.length);
      const count = meaningfulChildren.length;
      const slotNames =
        count === 2
          ? ['左栏', '右栏']
          : count === 3
            ? ['左侧', '中间', '右侧']
            : meaningfulChildren.map((_, idx) => `区块${idx + 1}`);
      meaningfulChildren.forEach((child, idx) => {
        const childPos = posLabel ? `${posLabel}·${slotNames[idx]}` : slotNames[idx];
        const childText = collectNodeText(child);
        if (!containsStructuralVisual(child) && childText.length <= 140) {
          lines.push(`- [${childPos}] ${childText}`);
          const shortHead = childText.split(/[：:。；|·]/)[0]?.trim() ?? '';
          if (shortHead.length >= 2 && shortHead.length <= 18) pushAnchor(`${childPos}「${shortHead}」`);
        } else {
          describeElementBlock(child, depth + 1, childPos);
        }
      });
      return;
    }

    // Recurse into vertical containers with multiple distinct blocks or nested media/tables
    if (
      (meaningfulChildren.length >= 2 && depth <= 3 && fullText.length > 90) ||
      (hasStructuralChild && meaningfulChildren.length >= 1 && depth <= 5)
    ) {
      for (const child of meaningfulChildren) {
        describeElementBlock(child, depth + 1, posLabel);
      }
      return;
    }

    // Leaf or compact card block
    const prefix = posLabel ? `- [${posLabel}] ` : '- ';
    lines.push(`${prefix}${fullText}`);
    if (posLabel) {
      const shortHead = fullText.split(/[：:。；|·]/)[0]?.trim() ?? '';
      if (shortHead.length >= 2 && shortHead.length <= 18) pushAnchor(`${posLabel}「${shortHead}」`);
    }
  };

  for (const ch of root.childNodes ?? []) {
    if (isAstElement(ch)) describeElementBlock(ch, 0);
  }
  for (const mediaNode of allMediaNodes) {
    describeMediaNode(mediaNode);
  }

  // Deduplicate identical consecutive lines
  const deduped: string[] = [];
  for (const line of lines) {
    if (deduped[deduped.length - 1] !== line) deduped.push(line);
  }

  const layoutHints: string[] = [];
  if (layoutId && layoutId !== 'auto') layoutHints.push(layoutId);
  if (hasTable) layoutHints.push('表格对照');
  if (hasFlow) layoutHints.push('流程链路');
  if (maxCols === 2) layoutHints.push('左右双栏');
  else if (maxCols === 3) layoutHints.push('三栏结构');
  else if (maxCols >= 4) layoutHints.push(`${maxCols}栏多卡`);
  if (hasMedia) layoutHints.push('含视觉/截图位');

  const outline = deduped.length > 0 ? deduped.join('\n') : plain.text;
  return {
    title: plain.title,
    layoutKind: layoutHints.join(' · ') || '单栏纵向',
    outline,
    visualAnchors: anchors,
    hasMedia,
  };
}

// ── Sample Residue Checker (Ported from render.mjs) ────────────────────────────

interface LibraryCorpus {
  libText: Set<string>;
  libTitles: Set<string>;
  sampleTokens: Set<string>;
  keep: Set<string>;
}

let cachedCorpus: LibraryCorpus | null = null;

function getLibraryCorpus(): LibraryCorpus {
  if (cachedCorpus) return cachedCorpus;
  // Both languages can supply fixed frames even before the user saves a
  // custom copy. Detect unchanged English examples after a UI switch too.
  const libText = new Set(Object.values(sampleText).map(normSpace));
  const libTitles = new Set<string>();
  const sampleTokens = new Set<string>();
  const keep = new Set<string>();

  const rootsToScan: string[] = [path.join(pptStudioRoot(), 'styles')];
  const cRoot = customStylesRoot();
  if (cRoot) rootsToScan.push(cRoot);

  const shellChromeTexts = new Set<string>();
  for (const stylesRoot of rootsToScan) {
    if (!existsSync(stylesRoot)) continue;
    for (const id of readdirSync(stylesRoot)) {
      const shellPath = path.join(stylesRoot, id, 'shell.html');
      if (existsSync(shellPath)) {
        const shellBody = readFileSync(shellPath, 'utf8')
          .replace(/<!--[\s\S]*?-->/g, '')
          .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '');
        for (const seg of shellBody.split(/<[^>]+>/)) {
          const t = normSpace(decodeEntities(seg));
          if (t && !t.includes('{{')) shellChromeTexts.add(t);
        }
      }
      const f = path.join(stylesRoot, id, 'layouts.html');
      if (!existsSync(f)) continue;
      const html = readFileSync(f, 'utf8');
      const samples = listHtmlComment(html, 'sample-text');
      samples.forEach((t) => sampleTokens.add(t));
      if (isBuiltinStyleId(id)) {
        englishTemplateTokens(samples, 'sample').forEach(t => sampleTokens.add(t));
      }
      listHtmlComment(html, 'keep-text').forEach((t) => keep.add(t));
      const titleMatch = html.match(/<title>([\s\S]*?)<\/title>/i);
      if (titleMatch) libTitles.add(normSpace(decodeEntities(titleMatch[1])));
      if (isBuiltinStyleId(id)) {
        libTitles.add(normSpace(builtinEnglishStyles[id].name + ' · Layouts'));
      }
      const a = html.indexOf('<deck-stage');
      const b = html.lastIndexOf('</deck-stage>');
      if (a >= 0 && b > a) {
        const body = html
          .slice(a, b)
          .replace(/<!--[\s\S]*?-->/g, '')
          .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '');
        for (const seg of body.split(/<[^>]+>/)) {
          const t = normSpace(decodeEntities(seg));
          if (t) libText.add(t);
        }
      }
    }
  }
  for (const t of shellChromeTexts) {
    if (!sampleTokens.has(t)) keep.add(t);
  }
  cachedCorpus = { libText, libTitles, sampleTokens, keep };
  return cachedCorpus;
}

const RESIDUE_EXEMPT_PATTERNS = [
  /^\d{4}\s*年\s*\d{1,2}\s*月(?:\s*\d{1,2}\s*日)?$/,
  /^\d{4}[-/.]\d{1,2}(?:[-/.]\d{1,2})?$/,
  /^CHAPTER\s+\d{1,3}$/i,
  /^THANK\s+YOU\b/i,
  /^[A-Z][A-Z0-9_-]{2,24}$/,
];

function isExemptTemplateBoilerplate(text: string): boolean {
  return RESIDUE_EXEMPT_PATTERNS.some((re) => re.test(text));
}

export function checkSampleResidue(
  slideTexts: { slide: number; label: string; texts: string[] }[],
  pageTitle: string,
  deckHtml: string,
): { fatal: DeckCheckIssue[]; minor: DeckCheckIssue[] } {
  const base = getLibraryCorpus();
  const keep = new Set(base.keep);
  listHtmlComment(deckHtml, 'keep-text').forEach((t) => keep.add(t));

  const fatal: DeckCheckIssue[] = [];
  const minor: DeckCheckIssue[] = [];

  const hasToken = (text: string, tok: string) =>
    /^[\x20-\x7e]+$/.test(tok)
      ? new RegExp(`(^|[^A-Za-z0-9])${tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^A-Za-z0-9])`).test(text)
      : text.includes(tok);

  const normTitle = normSpace(pageTitle || '');
  if (normTitle && base.libTitles.has(normTitle)) {
    fatal.push({ slide: 0, label: '<title>', why: tr('页面 <title> 仍是模板示例标题'), text: normTitle });
  } else if (normTitle) {
    for (const tok of base.sampleTokens) {
      if (!keep.has(tok) && hasToken(normTitle, tok)) {
        fatal.push({ slide: 0, label: '<title>', why: tr('页面 <title> 残留示例占位词「{0}」', tok), text: normTitle });
      }
    }
  }

  for (const s of slideTexts) {
    const seen = new Set<string>();
    const minorTexts: string[] = [];
    for (const raw of s.texts) {
      const t = normSpace(raw);
      if (!t || seen.has(t) || keep.has(t)) continue;
      seen.add(t);
      const tok = [...base.sampleTokens].find((k) => !keep.has(k) && hasToken(t, k));
      if (tok) {
        fatal.push({ slide: s.slide, label: s.label, why: tr('残留模板占位词「{0}」', tok), text: t.slice(0, 60) });
      } else if (base.libText.has(t) && !isExemptTemplateBoilerplate(t)) {
        // Count English words, not letters. Common labels like “Applications”
        // or “Customer support” also occur in published template copies.
        const han = /\p{Script=Han}/u.test(t);
        const length = han ? (t.match(/[\p{Script=Han}A-Za-z0-9]/gu) || []).length : t.split(/\s+/).length;
        if (length >= (han ? 8 : 5)) {
          fatal.push({ slide: s.slide, label: s.label, why: tr('残留未改写的模板示例长句'), text: t.slice(0, 60) });
        } else if (length >= (han ? 4 : 3)) {
          minorTexts.push(t);
        }
      }
    }
    if (minorTexts.length > 0) {
      minor.push({
        slide: s.slide,
        label: s.label,
        why: tr('短标签与模板示例一致（若符合本方案可忽略）'),
        text: minorTexts.slice(0, 5).join(' · '),
      });
    }
  }

  return { fatal, minor };
}

export function translateCheckWhy(why: string): string {
  if (why === 'outside slide') return tr('文字超出 1920×1080 画布边界');
  if (why === 'clipped horizontally') return tr('文字横向超出容器被裁切');
  if (why === 'clipped vertically') return tr('文字纵向超出容器被裁切');
  if (why === 'cut off by container') return tr('文字溢出外层卡片被遮挡');
  const overflowMatch = why.match(/^text overflows its box by (\d+)px$/);
  if (overflowMatch) return tr('文字超出所在卡片/色块 {0}px', overflowMatch[1]);
  const orphanMatch = why.match(/^orphan 1-char wrap \('(.+)'\)$/);
  if (orphanMatch) return tr('短标题末行掉出单字「{0}」', orphanMatch[1]);
  if (why.includes('two arrows side by side')) return tr('连续出现两个箭头（漏删了多余箭头或漏了中间步骤）');
  if (why.includes('dangling arrow')) return tr('步骤行首或行尾残留悬空箭头');
  if (why.includes('arrow separated from its steps')) return tr('步骤与箭头发生换行错位（同行放不下）');
  if (why.includes('starts with arrow') || why.includes('ends with arrow')) return tr('正文折行导致行首或行尾孤立箭头');
  if (why === 'overlapping text blocks') return tr('文字块发生重叠遮挡');
  if (why === 'image failed to load') return tr('配图加载失败（文件缺失或路径错误）');
  const pageMatch = why.match(/^page number shows (\d+) but this is slide (\d+)$/);
  if (pageMatch) return tr('页码显示为 {0}，实际应为第 {1} 页', pageMatch[1], pageMatch[2]);
  const totalMatch = why.match(/^page total shows (\d+) but the deck has (\d+) slides$/);
  if (totalMatch) return tr('总页数显示为 {0}，实际共 {1} 页', totalMatch[1], totalMatch[2]);
  if (why.startsWith('image slot is empty')) {
    return why.includes('real screenshot')
      ? tr('配图槽位为空（需上传真实产品截图或现场照片）')
      : tr('配图槽位尚未生成图片（可在配图中心一键生图）');
  }
  return why;
}

// ── Small String & Tag Utilities ───────────────────────────────────────────────

function pad2(n: number): string {
  return String(Math.max(0, n)).padStart(2, '0');
}

function sanitizeId(raw: string): string {
  return raw.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeAttr(s: string): string {
  return escapeHtml(s).replace(/"/g, '&quot;');
}

function stripHtmlTags(s: string): string {
  return decodeEntities(s.replace(/<[^>]+>/g, ' '));
}

function normSpace(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  middot: '·',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  ldquo: '“',
  rdquo: '”',
  lsquo: '‘',
  rsquo: '’',
  rarr: '→',
  larr: '←',
  uarr: '↑',
  darr: '↓',
  times: '×',
  bull: '•',
};

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, code: string) => {
    if (code[0] === '#') {
      const cp = code[1]?.toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    }
    return ENTITIES[code.toLowerCase()] ?? m;
  });
}

function listHtmlComment(html: string, key: string): string[] {
  return [...html.matchAll(new RegExp(`<!--\\s*${key}:([\\s\\S]*?)-->`, 'g'))].flatMap((m) =>
    m[1]
      .split('|')
      .map((t) => normSpace(t.replace(/\\+$/, '')))
      .filter(Boolean),
  );
}

const HTML_ATTR_RE = /([A-Za-z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
const RAWTEXT_TAGS = new Set(['style', 'script', 'title', 'textarea']);

// Escapes literal `<` and `>` inside serialized HTML attribute values while leaving tag
// delimiters, HTML comments, text nodes, and rawtext bodies (`<style>`, `<script>`, etc.) intact.
export function escapeAngleBracketsInHtmlAttrs(html: string): string {
  if (!html || (!html.includes('<') && !html.includes('>'))) return html;
  let out = '';
  let i = 0;
  const n = html.length;
  let rawEndTag: string | null = null;

  while (i < n) {
    if (rawEndTag) {
      const closeRe = new RegExp(`</${rawEndTag}\\b[^>]*>`, 'ig');
      closeRe.lastIndex = i;
      const cm = closeRe.exec(html);
      if (!cm) {
        out += html.slice(i);
        break;
      }
      out += html.slice(i, cm.index + cm[0].length);
      i = cm.index + cm[0].length;
      rawEndTag = null;
      continue;
    }

    const lt = html.indexOf('<', i);
    if (lt < 0) {
      out += html.slice(i);
      break;
    }
    if (lt > i) out += html.slice(i, lt);

    // HTML comment: <!-- ... -->
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      const stop = end < 0 ? n : end + 3;
      out += html.slice(lt, stop);
      i = stop;
      continue;
    }
    // Doctype / CDATA / processing instruction
    if (html[lt + 1] === '!' || html[lt + 1] === '?') {
      const end = html.indexOf('>', lt + 2);
      const stop = end < 0 ? n : end + 1;
      out += html.slice(lt, stop);
      i = stop;
      continue;
    }
    // Closing tag: </tag>
    if (html[lt + 1] === '/') {
      const end = html.indexOf('>', lt + 2);
      const stop = end < 0 ? n : end + 1;
      out += html.slice(lt, stop);
      i = stop;
      continue;
    }
    // Start tag: <tagName ...>
    const nameMatch = /^<([A-Za-z][A-Za-z0-9:-]*)(?=[\s/>]|$)/.exec(html.slice(lt));
    if (!nameMatch) {
      out += '<';
      i = lt + 1;
      continue;
    }
    const tagLower = nameMatch[1].toLowerCase();
    out += nameMatch[0];
    let j = lt + nameMatch[0].length;
    let quote: '"' | "'" | null = null;
    let selfClosing = false;
    while (j < n) {
      const ch = html[j];
      if (quote) {
        if (ch === quote) {
          quote = null;
          out += ch;
        } else if (ch === '<') {
          out += '&lt;';
        } else if (ch === '>') {
          out += '&gt;';
        } else {
          out += ch;
        }
        j += 1;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        out += ch;
        j += 1;
        continue;
      }
      if (ch === '>') {
        selfClosing = j > lt && html[j - 1] === '/';
        out += '>';
        j += 1;
        break;
      }
      out += ch;
      j += 1;
    }
    i = j;
    if (!selfClosing && RAWTEXT_TAGS.has(tagLower)) {
      rawEndTag = tagLower;
    }
  }
  return out;
}

function serializeAstSafely(frag: DefaultTreeAdapterTypes.DocumentFragment): string {
  return escapeAngleBracketsInHtmlAttrs(serialize(frag));
}

function walkAstElements(
  container: DefaultTreeAdapterTypes.DocumentFragment | DefaultTreeAdapterTypes.Element,
  visit: (el: DefaultTreeAdapterTypes.Element) => boolean | void,
): boolean {
  for (const child of container.childNodes ?? []) {
    if (!isAstElement(child)) continue;
    if (visit(child) === false) return false;
    if (!walkAstElements(child, visit)) return false;
  }
  return true;
}

function getAstAttrOptional(node: DefaultTreeAdapterTypes.Element, name: string): string | undefined {
  const lower = name.toLowerCase();
  const found = node.attrs?.find((a) => {
    const full = a.prefix ? `${a.prefix}:${a.name}` : a.name;
    return full.toLowerCase() === lower || a.name.toLowerCase() === lower;
  });
  return found ? found.value : undefined;
}

function setAstAttr(node: DefaultTreeAdapterTypes.Element, name: string, value: string): void {
  const lower = name.toLowerCase();
  if (!node.attrs) node.attrs = [];
  const existing = node.attrs.find((a) => a.name.toLowerCase() === lower && !a.prefix);
  if (existing) {
    existing.value = value;
  } else {
    node.attrs.push({ name, value });
  }
}

function removeAstAttr(node: DefaultTreeAdapterTypes.Element, name: string): boolean {
  if (!node.attrs || node.attrs.length === 0) return false;
  const lower = name.toLowerCase();
  const before = node.attrs.length;
  node.attrs = node.attrs.filter((a) => a.name.toLowerCase() !== lower);
  return node.attrs.length !== before;
}

function collectElementsInHtml(html: string, tag: string): DefaultTreeAdapterTypes.Element[] {
  if (!html) return [];
  const target = tag.toLowerCase();
  const frag = parseFragment(html);
  const found: DefaultTreeAdapterTypes.Element[] = [];
  walkAstElements(frag, (el) => {
    if (el.tagName.toLowerCase() === target) found.push(el);
  });
  return found;
}

function transformElementsInHtml(
  html: string,
  tag: string,
  visitor: (el: DefaultTreeAdapterTypes.Element) => void,
  onlyFirst = false,
): string {
  if (!html) return html;
  const target = tag.toLowerCase();
  const frag = parseFragment(html);
  let matched = false;
  walkAstElements(frag, (el) => {
    if (el.tagName.toLowerCase() !== target) return;
    matched = true;
    visitor(el);
    if (onlyFirst) return false;
  });
  if (!matched) return html;
  return serializeAstSafely(frag);
}

// Quote-aware scanner for the raw attribute substring of the first matching opening tag.
// Preserves raw numeric character references for `decodeEntities` without breaking on quoted `>`.
function findFirstOpenTagAttrs(html: string, tag: string): string | null {
  const target = tag.toLowerCase();
  let i = 0;
  const n = html.length;
  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt < 0) return null;
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      if (end < 0) return null;
      i = end + 3;
      continue;
    }
    const nameMatch = /^<([A-Za-z][A-Za-z0-9:-]*)(?=[\s/>]|$)/.exec(html.slice(lt));
    if (!nameMatch) {
      i = lt + 1;
      continue;
    }
    let j = lt + nameMatch[0].length;
    let quote: '"' | "'" | null = null;
    while (j < n) {
      const ch = html[j];
      if (quote) {
        if (ch === quote) quote = null;
        j += 1;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        j += 1;
        continue;
      }
      if (ch === '>') break;
      j += 1;
    }
    if (j >= n) return null;
    if (nameMatch[1].toLowerCase() === target) {
      const endAttrs = j > lt && html[j - 1] === '/' ? j - 1 : j;
      return html.slice(lt + nameMatch[0].length, endAttrs);
    }
    i = j + 1;
  }
  return null;
}

function getOptionalTagAttr(html: string, tag: string, attr: string): string | undefined {
  const rawAttrs = findFirstOpenTagAttrs(html, tag);
  if (rawAttrs === null) return undefined;
  const target = attr.toLowerCase();
  const re = new RegExp(HTML_ATTR_RE.source, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(rawAttrs)) !== null) {
    if (m[1].toLowerCase() === target) {
      if (m[2] !== undefined) return decodeEntities(m[2]);
      if (m[3] !== undefined) return decodeEntities(m[3]);
      if (m[4] !== undefined) return decodeEntities(m[4]);
      return '';
    }
  }
  return undefined;
}

export function hasTagAttr(html: string, tag: string, attr: string): boolean {
  return getOptionalTagAttr(html, tag, attr) !== undefined;
}

export function getTagAttr(html: string, tag: string, attr: string): string {
  return getOptionalTagAttr(html, tag, attr) ?? '';
}

export function setTagAttr(html: string, tag: string, attr: string, value: string): string {
  return transformElementsInHtml(html, tag, (el) => {
    setAstAttr(el, attr, value);
  }, true);
}

export function removeTagAttr(html: string, tag: string, attr: string): string {
  return transformElementsInHtml(html, tag, (el) => {
    removeAstAttr(el, attr);
  }, true);
}

function ensureSectionFontFallback(sectionHtml: string): string {
  return transformElementsInHtml(sectionHtml, 'section', (el) => {
    const styleVal = getAstAttrOptional(el, 'style');
    if (styleVal === undefined) {
      setAstAttr(el, 'style', `font-family:${CJK_FALLBACK_STACK};`);
      return;
    }
    const fontRe = /\bfont-family\s*:\s*([^;]+)/i;
    const m = styleVal.match(fontRe);
    if (!m) {
      const trimmed = styleVal.trim();
      const sep = trimmed && !trimmed.endsWith(';') ? ';' : '';
      setAstAttr(el, 'style', `${trimmed}${sep}font-family:${CJK_FALLBACK_STACK};`);
      return;
    }
    const existing = m[1].trim();
    if (/PingFang SC|Microsoft YaHei|Noto Sans SC/i.test(existing)) {
      return;
    }
    // Append CJK fallbacks WITHOUT overwriting the style's primary serif/editorial font!
    setAstAttr(el, 'style', styleVal.replace(fontRe, `font-family:${existing},${CJK_FALLBACK_STACK}`));
  }, true);
}

// ── Text-only replacement & section sanitizing ────────────────────────────────

// Replaces `from` with `to` in text content only: tag names, attributes, class names and the
// bodies of <style>/<script> are left alone. Uses quote-aware tag scanning so `>` inside attributes
// never leaks into text replacement.
export function replaceInTextNodes(html: string, from: string, to: string): string {
  if (!from || from === to) return html;
  const fromEsc = escapeHtml(from);
  const toEsc = escapeHtml(to);
  let out = '';
  let i = 0;
  const n = html.length;
  let rawEndTag: string | null = null;

  while (i < n) {
    if (rawEndTag) {
      const closeRe = new RegExp(`</${rawEndTag}\\b[^>]*>`, 'ig');
      closeRe.lastIndex = i;
      const cm = closeRe.exec(html);
      if (!cm) {
        out += html.slice(i);
        break;
      }
      out += html.slice(i, cm.index + cm[0].length);
      i = cm.index + cm[0].length;
      rawEndTag = null;
      continue;
    }
    const lt = html.indexOf('<', i);
    if (lt < 0) {
      out += html.slice(i).split(fromEsc).join(toEsc);
      break;
    }
    if (lt > i) {
      out += html.slice(i, lt).split(fromEsc).join(toEsc);
    }
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      const stop = end < 0 ? n : end + 3;
      out += html.slice(lt, stop);
      i = stop;
      continue;
    }
    let j = lt + 1;
    let quote: '"' | "'" | null = null;
    while (j < n) {
      const ch = html[j];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        j += 1;
        break;
      }
      j += 1;
    }
    const tagStr = html.slice(lt, j);
    out += tagStr;
    const rawOpen = /^<(style|script)\b/i.exec(tagStr);
    if (rawOpen && !tagStr.endsWith('/>')) {
      rawEndTag = rawOpen[1].toLowerCase();
    }
    i = j;
  }
  return out;
}

const CSS_COLOR_HEX_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const CSS_NAMED_COLOR_RE = /^[a-z]{3,24}$/i;
const CSS_COLOR_FUNC_RE = /^(?:rgba?|hsla?|oklch|oklab|lch|lab|hwb|color)\(([0-9a-z.% ,/+-]+)\)$/i;
const CSS_GRADIENT_FUNC_RE = /^(?:repeating-)?(?:linear|radial|conic)-gradient\(([#0-9a-z.% ,/+()-]+)\)$/i;
const CSS_DANGEROUS_RE = /[<>{};\\"'`\r\n\0]|\/\*|\*\/|\burl\s*\(|@import|\bexpression\s*\(|\bjavascript\s*:|\bvbscript\s*:|\bbehavior\s*:|-moz-binding/i;

function hasBalancedParens(s: string): boolean {
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

// Validates a CSS solid color (hex, named, rgb/rgba/hsl/hsla) for safe embedding inside gradients.
export function sanitizeCssSolidColor(raw?: string | null, fallback = '#2563EB'): string {
  const val = typeof raw === 'string' ? raw.trim() : '';
  if (!val || val.length > 80 || CSS_DANGEROUS_RE.test(val) || !hasBalancedParens(val)) {
    return fallback;
  }
  if (CSS_COLOR_HEX_RE.test(val) || CSS_NAMED_COLOR_RE.test(val) || CSS_COLOR_FUNC_RE.test(val)) {
    return val;
  }
  return fallback;
}

// Validates a CSS color or gradient value interpolated into <style> (e.g. pageBg / accentColor).
// Rejects CSS rule/tag breakouts (<, >, {, }, ;, url(, quotes, comments) and falls back safely.
export function sanitizeCssColorOrBackground(raw?: string | null, fallback = '#FFFFFF'): string {
  const val = typeof raw === 'string' ? raw.trim() : '';
  if (!val || val.length > 240 || CSS_DANGEROUS_RE.test(val) || !hasBalancedParens(val)) {
    return fallback;
  }
  if (CSS_COLOR_HEX_RE.test(val) || CSS_NAMED_COLOR_RE.test(val) || CSS_COLOR_FUNC_RE.test(val) || CSS_GRADIENT_FUNC_RE.test(val)) {
    return val;
  }
  return fallback;
}

// Neutralizes HTML comment breakout sequences (`-->`, `--!>`, `---->>`, `<!--`, `>`).
export function sanitizeHtmlCommentText(raw: string): string {
  return String(raw ?? '')
    .replace(/--+/g, '—')
    .replace(/>/g, '')
    .replace(/\r?\n/g, ' ')
    .trim();
}

export const XHTML_NS = 'http://www.w3.org/1999/xhtml';

export const DANGEROUS_ELEMENTS = new Set([
  'script',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'applet',
  'base',
  'meta',
  'link',
  'portal',
  'foreignobject',
  'math',
  'noscript',
  'noembed',
  'noframes',
  'xmp',
  'use',
  'set',
  'animate',
  'animatetransform',
  'animatemotion',
  'handler',
  'discard',
]);

export const URL_ATTRS = new Set([
  'href',
  'src',
  'xlink:href',
  'action',
  'formaction',
  'poster',
  'data',
  'dynsrc',
  'lowsrc',
]);

export const SRCSET_ATTRS = new Set(['srcset', 'imagesrcset']);

export const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon)(?:[;,]|$)/i;

function hasRelativeParentTraversal(normalizedUrl: string): boolean {
  // Fragments and explicit external schemes (e.g. https:, http:, mailto:, data:) are not relative asset paths.
  if (normalizedUrl.startsWith('#') || /^[a-z][a-z0-9+.-]*:/i.test(normalizedUrl)) {
    return false;
  }
  const pathOnly = normalizedUrl.split(/[?#]/, 1)[0];
  if (!pathOnly) return false;
  // Decode %XX tokens repeatedly (per-token so malformed `%ZZ` cannot skip decoding `%2e%2e`).
  let decoded = pathOnly;
  for (let pass = 0; pass < 3; pass += 1) {
    const next = decoded.replace(/%[0-9a-f]{2}/gi, (hex) =>
      String.fromCharCode(parseInt(hex.slice(1), 16)),
    );
    if (next === decoded) break;
    decoded = next;
  }
  const compactDecoded = decoded.replace(/[\u0000-\u0020\u007f]+/g, '');
  if (compactDecoded.startsWith('/') || compactDecoded.startsWith('\\')) {
    return true;
  }
  return compactDecoded.split(/[/\\]/).some((seg) => seg === '..');
}

export function isDangerousUrlValue(raw: string): boolean {
  // parse5 already decoded HTML entities once; decode once more & strip control/whitespace chars
  // that browsers ignore inside URL schemes (e.g. tabs, newlines, NULs, spaces).
  const normalized = decodeEntities(raw).replace(/[\u0000-\u0020\u007f]+/g, '').toLowerCase();
  if (!normalized) return false;
  if (/^(?:javascript|vbscript|file|studio|asset):/i.test(normalized)) return true;
  if (normalized.startsWith('//') || normalized.startsWith('/') || normalized.startsWith('\\')) {
    return true;
  }
  if (/^data:/i.test(normalized)) {
    return !SAFE_DATA_IMAGE_RE.test(normalized);
  }
  if (hasRelativeParentTraversal(normalized)) {
    return true;
  }
  return false;
}

// Splits a `srcset` / `imagesrcset` attribute value into `{ url, descriptor }` candidates
// without splitting on commas embedded inside `data:...;base64,...` URIs.
export function parseSrcsetCandidates(raw: string): Array<{ url: string; descriptor: string }> {
  const out: Array<{ url: string; descriptor: string }> = [];
  const s = String(raw ?? '');
  let i = 0;
  const n = s.length;
  while (i < n) {
    while (i < n && /[\s,]/.test(s[i])) i += 1;
    if (i >= n) break;
    const urlStart = i;
    while (i < n && !/\s/.test(s[i])) {
      if (s[i] === ',') {
        const prefix = s.slice(urlStart, i);
        // Keep the single header comma in `data:<mime>;base64,<payload>` as part of the URL.
        if (/^data:[^,]*$/i.test(prefix)) {
          i += 1;
          continue;
        }
        break;
      }
      i += 1;
    }
    const url = s.slice(urlStart, i).trim();
    let descriptor = '';
    if (i < n && s[i] !== ',') {
      const descStart = i;
      let parenDepth = 0;
      while (i < n) {
        if (s[i] === '(') parenDepth += 1;
        else if (s[i] === ')' && parenDepth > 0) parenDepth -= 1;
        else if (s[i] === ',' && parenDepth === 0) break;
        i += 1;
      }
      descriptor = s.slice(descStart, i).trim();
    }
    if (i < n && s[i] === ',') i += 1;
    if (url) out.push({ url, descriptor });
  }
  return out;
}

function sanitizeSrcsetValue(raw: string): { safe: string; changed: boolean } {
  const candidates = parseSrcsetCandidates(raw);
  if (candidates.length === 0) return { safe: '', changed: Boolean(raw.trim()) };
  const kept: string[] = [];
  let changed = false;
  for (const cand of candidates) {
    if (isDangerousUrlValue(cand.url)) {
      changed = true;
      continue;
    }
    kept.push(cand.descriptor ? `${cand.url} ${cand.descriptor}` : cand.url);
  }
  return { safe: kept.join(', '), changed };
}

const STYLE_CLOSE_IN_TEXT_RE = /<\/\s*style/i;
const MAX_SECTION_SANITIZE_PASSES = 6;

function sanitizeAstContainer(
  container: DefaultTreeAdapterTypes.DocumentFragment | DefaultTreeAdapterTypes.Element,
  stripAllStyleElements = false,
): boolean {
  let mutated = false;
  const kept: DefaultTreeAdapterTypes.ChildNode[] = [];

  for (const child of container.childNodes) {
    if ('tagName' in child) {
      const tag = child.tagName.toLowerCase();
      const localTag = getXmlLocalName(tag);
      // Strip dangerous active/embedded/SMIL elements, plus <style> inside foreign SVG/MathML namespaces (mXSS vector)
      if (
        DANGEROUS_ELEMENTS.has(tag) ||
        DANGEROUS_ELEMENTS.has(localTag) ||
        ((tag === 'style' || localTag === 'style') && (stripAllStyleElements || child.namespaceURI !== XHTML_NS))
      ) {
        mutated = true;
        continue;
      }

      // Sanitize XHTML <style> element text via the shared comment-stripping, hex-escape-decoding CSS sanitizer.
      if (tag === 'style') {
        const rawCss = child.childNodes
          .map((n) => ('value' in n && typeof n.value === 'string' ? n.value : ''))
          .join('');
        const safeCss = sanitizeStyleSheetCss(rawCss);
        if (STYLE_CLOSE_IN_TEXT_RE.test(safeCss)) {
          mutated = true;
          continue;
        }
        if (safeCss !== rawCss || child.attrs.length > 0 || child.childNodes.some((n) => !('value' in n))) {
          mutated = true;
        }
        child.attrs = [];
        child.childNodes = safeCss
          ? [{ nodeName: '#text', value: safeCss, parentNode: child } as DefaultTreeAdapterTypes.TextNode]
          : [];
        kept.push(child);
        continue;
      }

      // Sanitize attributes via real HTML5 AST (properly handles quoted `>` inside attribute values)
      if (child.attrs && child.attrs.length > 0) {
        const nextAttrs: typeof child.attrs = [];
        let attrsChanged = false;
        for (const attr of child.attrs) {
          const nameLower = attr.name.toLowerCase();
          const localAttr = getXmlLocalName(nameLower);
          const fullNameLower = (attr.prefix ? `${attr.prefix}:${attr.name}` : attr.name).toLowerCase();

          // Strip all inline event handlers (on*), iframe srcdoc, and referrerpolicy overrides
          if (
            /^on[a-z]/i.test(nameLower) ||
            /^on[a-z]/i.test(localAttr) ||
            nameLower === 'srcdoc' ||
            localAttr === 'srcdoc' ||
            nameLower === 'referrerpolicy' ||
            localAttr === 'referrerpolicy' ||
            fullNameLower.startsWith('ev:')
          ) {
            mutated = true;
            attrsChanged = true;
            continue;
          }

          if (URL_ATTRS.has(fullNameLower) || URL_ATTRS.has(nameLower) || URL_ATTRS.has(localAttr)) {
            if (isDangerousUrlValue(attr.value)) {
              mutated = true;
              attrsChanged = true;
              continue;
            }
          }

          if (SRCSET_ATTRS.has(nameLower)) {
            const cleaned = sanitizeSrcsetValue(attr.value);
            if (cleaned.changed) {
              mutated = true;
              attrsChanged = true;
              if (!cleaned.safe) continue;
              nextAttrs.push({ ...attr, value: cleaned.safe });
              continue;
            }
          }

          if (nameLower === 'style' && isDangerousInlineCssStyle(attr.value)) {
            mutated = true;
            attrsChanged = true;
            const sanitizedInline = sanitizeStyleSheetCss(attr.value).trim();
            if (!sanitizedInline || isDangerousInlineCssStyle(sanitizedInline)) {
              continue;
            }
            nextAttrs.push({ ...attr, value: sanitizedInline });
            continue;
          }

          nextAttrs.push(attr);
        }
        if (attrsChanged) {
          child.attrs = nextAttrs;
        }
      }

      // Recurse into normal children and <template> content DocumentFragment
      if (sanitizeAstContainer(child, stripAllStyleElements)) {
        mutated = true;
      }
      if ('content' in child && child.content) {
        if (sanitizeAstContainer(child.content, stripAllStyleElements)) {
          mutated = true;
        }
      }
    }
    kept.push(child);
  }

  if (kept.length !== container.childNodes.length) {
    container.childNodes = kept;
  }
  return mutated;
}

function assertNoUnsafeStyleTextInAst(
  container: DefaultTreeAdapterTypes.DocumentFragment | DefaultTreeAdapterTypes.Element,
): void {
  for (const child of container.childNodes ?? []) {
    if (!('tagName' in child)) continue;
    const tag = child.tagName.toLowerCase();
    if (tag === 'style') {
      if (child.namespaceURI !== XHTML_NS) {
        throw new Error(tr('HTML 安全净化校验失败：检测到非 XHTML 命名空间 <style> 元素'));
      }
      const text = child.childNodes
        .map((n) => ('value' in n && typeof n.value === 'string' ? n.value : ''))
        .join('');
      if (STYLE_CLOSE_IN_TEXT_RE.test(text)) {
        throw new Error(tr('HTML 安全净化校验失败：<style> 文本节点残留非法闭合标记'));
      }
    }
    assertNoUnsafeStyleTextInAst(child);
    if ('content' in child && child.content) {
      assertNoUnsafeStyleTextInAst(child.content);
    }
  }
}

const SANITIZE_CACHE_MAX = 256;
const SANITIZE_CACHE_MAX_LEN = 120_000;
const sanitizeSectionCache = new Map<string, string>();

// Slide markup comes from the model and from the canvas, and it runs inside the Studio page's
// iframe, so nothing in a <section> may run code: no scripts, embeds, SMIL animations, foreignObject,
// inline event handlers, or javascript:/vbscript:/data:text/html URLs. Parsed via parse5's HTML5 AST.
export function sanitizeSectionHtml(html: string): string {
  if (!html) return html;

  const canCache = html.length <= SANITIZE_CACHE_MAX_LEN;
  if (canCache) {
    const hit = sanitizeSectionCache.get(html);
    if (hit !== undefined) {
      // Refresh LRU order
      sanitizeSectionCache.delete(html);
      sanitizeSectionCache.set(html, hit);
      return hit;
    }
  }

  // Run parse -> sanitize -> serialize to a verified fixed point (at least 2 AST passes so
  // serialization + re-parse idempotence and mXSS stability are always verified).
  let out = html;
  let converged = false;
  for (let pass = 0; pass < MAX_SECTION_SANITIZE_PASSES; pass++) {
    const frag = parseFragment(out);
    const mutated = sanitizeAstContainer(frag, false);
    const next = serializeAstSafely(frag);
    if (pass > 0 && !mutated && next === out) {
      converged = true;
      out = next;
      break;
    }
    out = next;
  }

  // If HTML/CSS did not converge within MAX_SECTION_SANITIZE_PASSES, fail closed by stripping
  // all <style> elements and converging cleanly.
  if (!converged) {
    let strippedConverged = false;
    for (let pass = 0; pass < MAX_SECTION_SANITIZE_PASSES; pass++) {
      const frag = parseFragment(out);
      const mutated = sanitizeAstContainer(frag, true);
      const next = serializeAstSafely(frag);
      if (pass > 0 && !mutated && next === out) {
        strippedConverged = true;
        out = next;
        break;
      }
      out = next;
    }
    if (!strippedConverged) {
      throw new Error(tr('HTML 安全净化校验失败：内容未能在最大轮次内收敛'));
    }
  }

  // Hard post-serialization assertion: re-parse final HTML and verify no <style> text node
  // contains a `</style` breakout sequence.
  assertNoUnsafeStyleTextInAst(parseFragment(out));

  if (canCache) {
    if (sanitizeSectionCache.size >= SANITIZE_CACHE_MAX) {
      const oldest = sanitizeSectionCache.keys().next().value;
      if (oldest !== undefined) sanitizeSectionCache.delete(oldest);
    }
    sanitizeSectionCache.set(html, out);
  }
  return out;
}

export const MAX_SVG_CONTENT_BYTES = 2 * 1024 * 1024;
export const MAX_SVG_NODES = 4000;
export const MAX_SVG_DEPTH = 32;

export interface SanitizeSvgOptions {
  maxBytes?: number;
  maxNodes?: number;
  maxDepth?: number;
  /** When true, throws on any `<!ENTITY` declaration instead of stripping DOCTYPE/ENTITY blocks. */
  rejectEntity?: boolean;
}

export function getXmlLocalName(name: string): string {
  const lower = String(name ?? '').toLowerCase();
  const colonIdx = lower.lastIndexOf(':');
  return colonIdx >= 0 ? lower.slice(colonIdx + 1) : lower;
}

const SVG_EXTRA_FORBIDDEN_ELEMENTS = new Set([
  'audio',
  'video',
  'form',
  'input',
  'button',
  'textarea',
  'select',
  'template',
  'canvas',
  'a',
]);

function sanitizeSvgStyleText(rawCss: string): string {
  return sanitizeStyleSheetCss(rawCss, SVG_CSS_SANITIZE_OPTIONS);
}

function isSafeSvgUrlValue(raw: string): boolean {
  const normalized = decodeEntities(raw).replace(/[\u0000-\u0020\u007f]+/g, '').toLowerCase();
  if (!normalized || normalized.startsWith('#')) return true;
  if (SAFE_DATA_IMAGE_RE.test(normalized)) return true;
  return false;
}

function sanitizeSvgContainer(
  container: DefaultTreeAdapterTypes.DocumentFragment | DefaultTreeAdapterTypes.Element,
  limits: { nodeCount: number; maxNodes: number; maxDepth: number },
  depth: number,
): boolean {
  if (depth > limits.maxDepth) {
    throw new Error(tr('SVG 嵌套深度超过安全上限（{0} 层）', limits.maxDepth));
  }
  let mutated = false;
  const kept: DefaultTreeAdapterTypes.ChildNode[] = [];

  for (const child of container.childNodes) {
    if ('tagName' in child) {
      limits.nodeCount += 1;
      if (limits.nodeCount > limits.maxNodes) {
        throw new Error(tr('SVG 节点数量超过安全上限（{0} 个）', limits.maxNodes));
      }
      const tag = child.tagName.toLowerCase();
      const localTag = getXmlLocalName(tag);
      // Strictly forbid dangerous elements (including `<use>` and namespace-prefixed `<svg:script>` / `<svg:use>`)
      if (
        DANGEROUS_ELEMENTS.has(tag) ||
        DANGEROUS_ELEMENTS.has(localTag) ||
        SVG_EXTRA_FORBIDDEN_ELEMENTS.has(tag) ||
        SVG_EXTRA_FORBIDDEN_ELEMENTS.has(localTag)
      ) {
        mutated = true;
        continue;
      }

      if (tag === 'style' || localTag === 'style') {
        const rawCss = child.childNodes
          .map((n) => ('value' in n && typeof n.value === 'string' ? n.value : ''))
          .join('');
        const safeCss = sanitizeSvgStyleText(rawCss);
        if (STYLE_CLOSE_IN_TEXT_RE.test(safeCss)) {
          mutated = true;
          continue;
        }
        if (safeCss !== rawCss || child.attrs.length > 0 || child.childNodes.some((n) => !('value' in n))) {
          mutated = true;
        }
        child.attrs = [];
        child.childNodes = safeCss
          ? [{ nodeName: '#text', value: safeCss, parentNode: child } as DefaultTreeAdapterTypes.TextNode]
          : [];
        kept.push(child);
        continue;
      }

      if (child.attrs && child.attrs.length > 0) {
        const nextAttrs: typeof child.attrs = [];
        let attrsChanged = false;
        for (const attr of child.attrs) {
          const nameLower = attr.name.toLowerCase();
          const localAttr = getXmlLocalName(nameLower);
          const fullNameLower = (attr.prefix ? `${attr.prefix}:${attr.name}` : attr.name).toLowerCase();
          if (
            /^on[a-z]/i.test(nameLower) ||
            /^on[a-z]/i.test(localAttr) ||
            nameLower === 'srcdoc' ||
            localAttr === 'srcdoc' ||
            nameLower === 'referrerpolicy' ||
            localAttr === 'referrerpolicy' ||
            fullNameLower.startsWith('ev:') ||
            fullNameLower === 'xml:base'
          ) {
            mutated = true;
            attrsChanged = true;
            continue;
          }
          if (URL_ATTRS.has(fullNameLower) || URL_ATTRS.has(nameLower) || URL_ATTRS.has(localAttr)) {
            if (!isSafeSvgUrlValue(attr.value)) {
              mutated = true;
              attrsChanged = true;
              continue;
            }
          }
          if (nameLower === 'style' || localAttr === 'style') {
            if (isDangerousInlineCssStyle(attr.value, SVG_CSS_SANITIZE_OPTIONS)) {
              mutated = true;
              attrsChanged = true;
              const sanitizedInline = sanitizeStyleSheetCss(attr.value, SVG_CSS_SANITIZE_OPTIONS).trim();
              if (!sanitizedInline || isDangerousInlineCssStyle(sanitizedInline, SVG_CSS_SANITIZE_OPTIONS)) {
                continue;
              }
              nextAttrs.push({ ...attr, value: sanitizedInline });
              continue;
            }
          }
          nextAttrs.push(attr);
        }
        if (attrsChanged) {
          child.attrs = nextAttrs;
        }
      }

      if (sanitizeSvgContainer(child, limits, depth + 1)) {
        mutated = true;
      }
    }
    kept.push(child);
  }

  if (kept.length !== container.childNodes.length) {
    container.childNodes = kept;
  }
  return mutated;
}

// Sanitizes a standalone uploaded/imported `.svg` file so it can be safely stored as a local asset
// and rendered via `<img>` without scripts, event handlers, foreignObject, SMIL, <use>, external URLs, or XXE.
export function sanitizeSvgContent(rawSvg: string, opts?: SanitizeSvgOptions): string {
  const rawStr = String(rawSvg ?? '');
  const maxBytes = opts?.maxBytes ?? MAX_SVG_CONTENT_BYTES;
  const maxNodes = opts?.maxNodes ?? MAX_SVG_NODES;
  const maxDepth = opts?.maxDepth ?? MAX_SVG_DEPTH;

  if (Buffer.byteLength(rawStr, 'utf8') > maxBytes) {
    throw new Error(tr('SVG 文件体积超过 {0} MB 安全上限', Math.round(maxBytes / 1048576)));
  }
  if (opts?.rejectEntity && /<!\s*ENTITY\b/i.test(rawStr)) {
    throw new Error(tr('SVG 包含被禁止的 XML 实体声明（<!ENTITY>）'));
  }

  const cleaned = rawStr
    .replace(/^\uFEFF/, '')
    .replace(/<\?[\s\S]*?\?>/g, '')
    .replace(/<!DOCTYPE[\s\S]*?(?:\[[\s\S]*?\]\s*)?>/gi, '')
    .replace(/<!(?:ENTITY|ELEMENT|ATTLIST)\b[\s\S]*?>/gi, '')
    .trim();

  const extractAndSanitize = (input: string): DefaultTreeAdapterTypes.Element | null => {
    const frag = parseFragment(input);
    sanitizeSvgContainer(frag, { nodeCount: 0, maxNodes, maxDepth }, 0);
    const svgEl = frag.childNodes.find(
      (n): n is DefaultTreeAdapterTypes.Element =>
        'tagName' in n && getXmlLocalName(n.tagName.toLowerCase()) === 'svg',
    );
    if (!svgEl) return null;
    if (svgEl.tagName.toLowerCase() !== 'svg') {
      svgEl.tagName = 'svg';
      svgEl.nodeName = 'svg';
    }
    const hasXmlns = svgEl.attrs.some((a) => !a.prefix && a.name.toLowerCase() === 'xmlns');
    if (!hasXmlns) {
      svgEl.attrs.unshift({ name: 'xmlns', value: 'http://www.w3.org/2000/svg' });
    }
    return svgEl;
  };

  const firstSvg = extractAndSanitize(cleaned);
  if (!firstSvg) return '<svg xmlns="http://www.w3.org/2000/svg"></svg>';
  const firstOut = serialize({ nodeName: '#document-fragment', childNodes: [firstSvg] } as DefaultTreeAdapterTypes.DocumentFragment);
  const secondSvg = extractAndSanitize(firstOut);
  if (!secondSvg) return '<svg xmlns="http://www.w3.org/2000/svg"></svg>';
  return serialize({ nodeName: '#document-fragment', childNodes: [secondSvg] } as DefaultTreeAdapterTypes.DocumentFragment);
}
