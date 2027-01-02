import { createHash } from 'crypto';
import { parse as parseHtml, type DefaultTreeAdapterTypes } from 'parse5';
import { uiLocale, type UiLocale } from './i18n';
import type { ChartSpec, DataCell, Dataset } from './studio-charts/model';
import type {
  Deck,
  DeckSlide,
  FactImpactHit,
  FactImpactReport,
  FactImpactTarget,
  FactSurface,
  NormalizedQuantity,
  QuantityComparator,
  QuantityDimension,
  SlideCards,
  StudioOutline,
  StudioProject,
  StudioSlide,
  WikiDetail,
  WikiFactChange,
  WikiFactChangeKind,
  WikiFactEntry,
  WikiFactLedger,
  WikiFactStatus,
  WikiPageSlug,
  WikiRawSource,
} from './types';
import { isWikiPagePlaceholder } from './wiki-locale';

// ── Public Types (re-exported from ./types) ───────────────────────────────────

export type {
  FactImpactHit,
  FactImpactReport,
  FactImpactTarget,
  FactSurface,
  NormalizedQuantity,
  QuantityComparator,
  QuantityDimension,
  WikiFactChange,
  WikiFactChangeKind,
  WikiFactEntry,
  WikiFactLedger,
  WikiFactStatus,
};

/** Optional adapter card shape supporting both Auro's `SlideCards` and simplified external card structures. */
export interface FlexibleSlideCard {
  talkingPoints?: string[];
  script?: string;
  watchOut?: string;
}

export type StudioSlideLike = Pick<StudioSlide, 'id' | 'title' | 'conclusion' | 'sectionHtml' | 'composition' | 'cards' | 'skip'> & {
  html?: string;
  chartSpec?: ChartSpec;
  script?: string;
  card?: FlexibleSlideCard;
};

export type DeckSlideLike = Pick<DeckSlide, 'index' | 'hidden' | 'title' | 'text' | 'notes' | 'cards' | 'trim' | 'id'> & {
  card?: FlexibleSlideCard;
  script?: string;
};

export type StudioProjectLike = Pick<StudioProject, 'id' | 'title'> & {
  slides: StudioSlideLike[];
  outline?: Pick<StudioOutline, 'slides'>;
};

export type DeckLike = Pick<Deck, 'id' | 'name'> & {
  slides: DeckSlideLike[];
};

export type FactImpactInput =
  | Array<
      | { kind: 'studio'; project: StudioProjectLike }
      | { kind: 'deck'; deck: DeckLike }
      | StudioProjectLike
      | DeckLike
    >
  | {
      studioProjects?: StudioProjectLike[];
      decks?: DeckLike[];
    };

export interface ParsedChartDataPoint {
  rowId: string;
  rowLabel: string;
  columnId: string;
  columnLabel: string;
  unit: string;
  displayValue: string;
  rawNumber: number;
  text: string;
  declaredSource?: string;
  quantity: NormalizedQuantity;
}

// ── Locale Helper (zero edits to electron/locales/en.ts) ──────────────────────

function msg(zh: string, en: string, locale: UiLocale = uiLocale()): string {
  return locale === 'en' ? en : zh;
}

// ── HTML Plain-Text Extraction (parse5, matching brief-reader.ts) ─────────────

const HTML_SKIP_TAGS = new Set([
  'head',
  'script',
  'style',
  'noscript',
  'template',
  'svg',
  'iframe',
  'object',
  'embed',
]);

const HTML_BLOCK_TAGS = new Set([
  'p',
  'div',
  'section',
  'article',
  'header',
  'footer',
  'main',
  'aside',
  'nav',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'li',
  'ul',
  'ol',
  'tr',
  'table',
  'blockquote',
  'pre',
  'hr',
  'dt',
  'dd',
  'figcaption',
  'figure',
]);

const HTML_CELL_TAGS = new Set(['td', 'th']);

export function extractSlidePlainText(html: string): string {
  if (!html || !html.trim()) return '';
  const doc = parseHtml(html);
  const parts: string[] = [];

  const walk = (node: DefaultTreeAdapterTypes.Node) => {
    if (node.nodeName === '#text') {
      const textNode = node as DefaultTreeAdapterTypes.TextNode;
      if (textNode.value) parts.push(textNode.value);
      return;
    }
    if (!('childNodes' in node) || !Array.isArray(node.childNodes)) return;

    const tag = 'tagName' in node ? String(node.tagName).toLowerCase() : '';
    if (tag && HTML_SKIP_TAGS.has(tag)) return;
    if (tag === 'br') {
      parts.push('\n');
      return;
    }

    const isBlock = Boolean(tag && HTML_BLOCK_TAGS.has(tag));
    const isCell = Boolean(tag && HTML_CELL_TAGS.has(tag));
    if (isBlock) parts.push('\n');
    for (const child of node.childNodes) {
      walk(child);
    }
    if (isBlock) parts.push('\n');
    else if (isCell) parts.push('\t');
  };

  walk(doc);
  return parts
    .join('')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]*\n[ \t]*/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// ── Citation & Locator Parsing ────────────────────────────────────────────────

export interface ExtractedCitationMeta {
  sourceName?: string;
  locator?: string;
  cleanedText: string;
}

const CITATION_TAG_RE = /\[\s*(?:来源|出处|依据|source)\s*[:：]\s*([^\]]+)\]/gi;
const SHEET_LOCATOR_BRACKET_RE = /\[\s*Sheet\s*[:：]\s*([^\]]+?)\s*\]/i;
const SHEET_LOCATOR_PLAIN_RE = /\bSheet\s*[:：]\s*([^\]|;；]+)/i;
const PAGE_LOCATOR_RE = /(?:\[\s*P(\d+)\s*\]|\bP(\d+)\b|第\s*(\d+)\s*页|page\s*(\d+))/i;

function parseSourceAndLocatorInner(inner: string): { sourceName?: string; locator?: string } {
  const trimmed = inner.replace(/\\\|/g, '|').trim();
  if (!trimmed) return {};
  // Use the primary citation when multiple sources are separated by ';' or '；'.
  const primary = trimmed.split(/[;；]/)[0].trim();
  if (!primary) return {};

  let locator: string | undefined;
  let rest = primary;

  const sheetMatch = rest.match(SHEET_LOCATOR_BRACKET_RE) ?? rest.match(SHEET_LOCATOR_PLAIN_RE);
  if (sheetMatch) {
    locator = `Sheet: ${sheetMatch[1].trim()}`;
    rest = rest.replace(sheetMatch[0], ' ').trim();
  } else {
    const pageMatch = rest.match(PAGE_LOCATOR_RE);
    if (pageMatch) {
      const pageNum = pageMatch[1] || pageMatch[2] || pageMatch[3] || pageMatch[4];
      if (pageNum) {
        locator = `P${pageNum}`;
        rest = rest.replace(pageMatch[0], ' ').trim();
      }
    }
  }

  // Handle explicit pipe or middle-dot separator e.g. "实施SOP.docx | 第三章 交付方案" or "报价.xlsx · 硬件清单"
  if (!locator && /[|｜·•]/.test(rest)) {
    const [left, ...rightParts] = rest.split(/[|｜·•]/).map((s) => s.trim()).filter(Boolean);
    if (left && rightParts.length > 0) {
      rest = left;
      locator = rightParts.join(' · ');
    }
  }

  const sourceName = rest.replace(/[|｜·•,\s]+$/g, '').replace(/^[|｜·•,\s]+/g, '').trim() || undefined;
  return { sourceName, locator };
}

export function extractLocatorAndSource(text: string): ExtractedCitationMeta {
  if (!text) return { cleanedText: '' };
  let sourceName: string | undefined;
  let locator: string | undefined;

  const cleaned = text
    .replace(CITATION_TAG_RE, (_full, inner: string) => {
      if (!sourceName && !locator) {
        const parsed = parseSourceAndLocatorInner(inner);
        sourceName = parsed.sourceName;
        locator = parsed.locator;
      }
      return '';
    })
    .replace(/\s{2,}/g, ' ')
    .trim();

  if (!locator) {
    const sheetStandalone = cleaned.match(/\[\s*Sheet\s*[:：]\s*([^\]]+?)\s*\]/i);
    if (sheetStandalone) {
      locator = `Sheet: ${sheetStandalone[1].trim()}`;
    } else {
      const pageStandalone = cleaned.match(/\[\s*P(\d+)\s*\]/i);
      if (pageStandalone) {
        locator = `P${pageStandalone[1]}`;
      }
    }
  }

  return {
    ...(sourceName ? { sourceName } : {}),
    ...(locator ? { locator } : {}),
    cleanedText: cleaned,
  };
}

/** Detect standalone locator headers produced by doc-parser (PDF `[P12]`, XLSX `## [Sheet: ...]`, DOCX `# ...`). */
export function detectLineLocator(line: string): { kind: 'page' | 'sheet' | 'heading'; locator: string; strippedLine: string } | null {
  const trimmed = line.trim();
  if (!trimmed) return null;

  const sheetHdr = trimmed.match(/^#{1,6}\s*\[\s*Sheet\s*[:：]\s*([^\]]+?)\s*\]\s*$/i)
    ?? trimmed.match(/^\[\s*Sheet\s*[:：]\s*([^\]]+?)\s*\]\s*$/i);
  if (sheetHdr) {
    return { kind: 'sheet', locator: `Sheet: ${sheetHdr[1].trim()}`, strippedLine: '' };
  }

  const pageHdr = trimmed.match(/^\[\s*P(\d+)\s*\](?:\s+(.*))?$/i);
  if (pageHdr) {
    return { kind: 'page', locator: `P${pageHdr[1]}`, strippedLine: (pageHdr[2] ?? '').trim() };
  }

  const mdHeading = trimmed.match(/^#{1,4}\s+(.+)$/);
  if (mdHeading) {
    const headingText = mdHeading[1].replace(/\*\*/g, '').trim();
    if (headingText) {
      return { kind: 'heading', locator: headingText.slice(0, 60), strippedLine: headingText };
    }
  }

  return null;
}

// ── Chinese & Arabic Number / Quantity Normalization ──────────────────────────

const CN_DIGIT: Record<string, number> = {
  零: 0,
  〇: 0,
  一: 1,
  二: 2,
  两: 2,
  兩: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};

const CN_SMALL_UNIT: Record<string, number> = {
  十: 10,
  百: 100,
  千: 1000,
};

const CN_BIG_UNIT: Record<string, number> = {
  万: 1e4,
  萬: 1e4,
  亿: 1e8,
  億: 1e8,
};

export function parseChineseNumber(raw: string): number | null {
  const s = raw.trim();
  if (!s) return null;
  if (/^[+-]?\d+(?:,\d{3})*(?:\.\d+)?$/.test(s)) {
    const n = Number(s.replace(/,/g, ''));
    return Number.isFinite(n) ? n : null;
  }

  // Handle "一点五万" / "九十六点四" / "零点二"
  const dotIdx = s.indexOf('点');
  if (dotIdx !== -1) {
    let suffixMult = 1;
    let body = s;
    const lastChar = body[body.length - 1];
    if (lastChar in CN_BIG_UNIT) {
      suffixMult = CN_BIG_UNIT[lastChar];
      body = body.slice(0, -1);
    }
    const [intPart, fracPart] = body.split('点');
    const intVal = intPart ? parseChineseNumber(intPart) : 0;
    if (intVal === null || !fracPart) return null;
    let fracDigits = '';
    for (const ch of fracPart) {
      if (ch in CN_DIGIT) fracDigits += String(CN_DIGIT[ch]);
      else if (/[0-9]/.test(ch)) fracDigits += ch;
      else return null;
    }
    const combined = Number(`${intVal}.${fracDigits}`) * suffixMult;
    return Number.isFinite(combined) ? combined : null;
  }

  // Pure Chinese numeral (integer with optional 十/百/千/万/亿)
  if (!/^[零〇一二两兩三四五六七八九十百千万萬亿億]+$/.test(s)) return null;

  let total = 0;
  let section = 0;
  let number = 0;
  let hasDigit = false;

  for (const ch of s) {
    if (ch in CN_DIGIT) {
      number = CN_DIGIT[ch];
      hasDigit = true;
    } else if (ch in CN_SMALL_UNIT) {
      const unit = CN_SMALL_UNIT[ch];
      if (!hasDigit && ch === '十') number = 1;
      section += number * unit;
      number = 0;
      hasDigit = false;
    } else if (ch in CN_BIG_UNIT) {
      const unit = CN_BIG_UNIT[ch];
      section += number;
      if (section === 0) section = 1;
      total += section * unit;
      section = 0;
      number = 0;
      hasDigit = false;
    }
  }
  return total + section + number;
}

interface UnitSpec {
  dimension: QuantityDimension;
  canonicalUnit: string;
  toCanonicalFactor: number;
  scaleFactor?: number;
}

const UNIT_TABLE: ReadonlyArray<{ pattern: RegExp; spec: UnitSpec }> = [
  // Percent & percentage points
  { pattern: /^(?:个?百分点|pp|bps)$/i, spec: { dimension: 'percent_point', canonicalUnit: '百分点', toCanonicalFactor: 1 } },
  { pattern: /^(?:%|％|pct|percent)$/i, spec: { dimension: 'percent', canonicalUnit: '%', toCanonicalFactor: 1 } },

  // Currency CNY
  { pattern: /^(?:亿元|亿人民币|亿RMB|亿CNY)$/i, spec: { dimension: 'currency_cny', canonicalUnit: '元', toCanonicalFactor: 1e8, scaleFactor: 1e8 } },
  { pattern: /^(?:万元|万人民币|万RMB|万CNY)$/i, spec: { dimension: 'currency_cny', canonicalUnit: '元', toCanonicalFactor: 1e4, scaleFactor: 1e4 } },
  { pattern: /^(?:千元)$/i, spec: { dimension: 'currency_cny', canonicalUnit: '元', toCanonicalFactor: 1e3, scaleFactor: 1e3 } },
  { pattern: /^(?:元|人民币|RMB|CNY|¥|￥|块)$/i, spec: { dimension: 'currency_cny', canonicalUnit: '元', toCanonicalFactor: 1 } },

  // Currency USD / EUR
  { pattern: /^(?:亿美元)$/i, spec: { dimension: 'currency_usd', canonicalUnit: 'USD', toCanonicalFactor: 1e8, scaleFactor: 1e8 } },
  { pattern: /^(?:万美元)$/i, spec: { dimension: 'currency_usd', canonicalUnit: 'USD', toCanonicalFactor: 1e4, scaleFactor: 1e4 } },
  { pattern: /^(?:USD|US\$|\$|美元)$/i, spec: { dimension: 'currency_usd', canonicalUnit: 'USD', toCanonicalFactor: 1 } },
  { pattern: /^(?:EUR|€|欧元)$/i, spec: { dimension: 'currency_eur', canonicalUnit: 'EUR', toCanonicalFactor: 1 } },

  // Effort (must precede time/people so 人天/人月 don't match 人)
  { pattern: /^(?:人月|man-months?)$/i, spec: { dimension: 'effort', canonicalUnit: '人天', toCanonicalFactor: 22 } },
  { pattern: /^(?:人天|人日|man-days?)$/i, spec: { dimension: 'effort', canonicalUnit: '人天', toCanonicalFactor: 1 } },

  // Time duration (canonical unit: seconds)
  { pattern: /^(?:ms|msec|毫秒)$/i, spec: { dimension: 'time_duration', canonicalUnit: 'ms', toCanonicalFactor: 0.001 } },
  { pattern: /^(?:s|sec|secs|second|seconds|秒钟?)$/i, spec: { dimension: 'time_duration', canonicalUnit: '秒', toCanonicalFactor: 1 } },
  { pattern: /^(?:min|mins|minute|minutes|分钟)$/i, spec: { dimension: 'time_duration', canonicalUnit: '分钟', toCanonicalFactor: 60 } },
  { pattern: /^(?:h|hr|hrs|hour|hours|小时|个小时)$/i, spec: { dimension: 'time_duration', canonicalUnit: '小时', toCanonicalFactor: 3600 } },
  { pattern: /^(?:d|day|days|天|自然日|工作日|日)$/i, spec: { dimension: 'time_duration', canonicalUnit: '天', toCanonicalFactor: 86400 } },
  { pattern: /^(?:w|wk|wks|week|weeks|周|星期|礼拜)$/i, spec: { dimension: 'time_duration', canonicalUnit: '周', toCanonicalFactor: 7 * 86400 } },
  { pattern: /^(?:mo|month|months|个月|月)$/i, spec: { dimension: 'time_duration', canonicalUnit: '月', toCanonicalFactor: 30 * 86400 } },
  { pattern: /^(?:yr|yrs|year|years|年)$/i, spec: { dimension: 'time_duration', canonicalUnit: '年', toCanonicalFactor: 365 * 86400 } },

  // Ratio / Multiplier
  { pattern: /^(?:倍|x|×)$/i, spec: { dimension: 'ratio', canonicalUnit: '倍', toCanonicalFactor: 1 } },

  // Throughput
  { pattern: /^(?:TPS|QPS|RPS|OPS|并发|条\/秒|次\/秒|req\/s)$/i, spec: { dimension: 'throughput', canonicalUnit: '', toCanonicalFactor: 1 } },

  // Bandwidth (canonical unit: Mbps)
  { pattern: /^(?:Gbps|Gb\/s)$/i, spec: { dimension: 'bandwidth', canonicalUnit: 'Gbps', toCanonicalFactor: 1000 } },
  { pattern: /^(?:Mbps|Mb\/s)$/i, spec: { dimension: 'bandwidth', canonicalUnit: 'Mbps', toCanonicalFactor: 1 } },
  { pattern: /^(?:GB\/s)$/i, spec: { dimension: 'bandwidth', canonicalUnit: 'GB/s', toCanonicalFactor: 8000 } },
  { pattern: /^(?:MB\/s)$/i, spec: { dimension: 'bandwidth', canonicalUnit: 'MB/s', toCanonicalFactor: 8 } },

  // Storage (canonical unit: GB)
  { pattern: /^(?:PB)$/i, spec: { dimension: 'storage', canonicalUnit: 'PB', toCanonicalFactor: 1024 * 1024 } },
  { pattern: /^(?:TB)$/i, spec: { dimension: 'storage', canonicalUnit: 'TB', toCanonicalFactor: 1024 } },
  { pattern: /^(?:GB)$/i, spec: { dimension: 'storage', canonicalUnit: 'GB', toCanonicalFactor: 1 } },
  { pattern: /^(?:MB)$/i, spec: { dimension: 'storage', canonicalUnit: 'MB', toCanonicalFactor: 1 / 1024 } },
  { pattern: /^(?:KB)$/i, spec: { dimension: 'storage', canonicalUnit: 'KB', toCanonicalFactor: 1 / (1024 * 1024) } },

  // Organization counts
  { pattern: /^(?:家医院|家三甲|家客户|家企业|家机构|家|院|所|户)$/i, spec: { dimension: 'count_org', canonicalUnit: '家', toCanonicalFactor: 1 } },

  // People counts
  { pattern: /^(?:名医生|名专家|人|名|位)$/i, spec: { dimension: 'count_people', canonicalUnit: '人', toCanonicalFactor: 1 } },

  // Generic discrete counts
  { pattern: /^(?:个|项|套|台|次|例|条|份|张|批|种|类|节点|核|卡|张卡|GPU|折)$/i, spec: { dimension: 'count_generic', canonicalUnit: '', toCanonicalFactor: 1 } },
];

function resolveUnitSpec(rawUnit: string): UnitSpec | null {
  const cleaned = rawUnit.trim();
  if (!cleaned) return null;
  for (const entry of UNIT_TABLE) {
    if (entry.pattern.test(cleaned)) {
      return {
        ...entry.spec,
        canonicalUnit: entry.spec.canonicalUnit || cleaned,
      };
    }
  }
  return null;
}

const SCALE_MULT: Record<string, number> = {
  百: 1e2,
  千: 1e3,
  万: 1e4,
  萬: 1e4,
  十万: 1e5,
  百万: 1e6,
  千万: 1e7,
  亿: 1e8,
  億: 1e8,
  k: 1e3,
  K: 1e3,
  m: 1e6,
  M: 1e6,
  mn: 1e6,
  million: 1e6,
  b: 1e9,
  B: 1e9,
  bn: 1e9,
  billion: 1e9,
};

function detectComparator(prefix: string, suffix: string): QuantityComparator {
  const p = prefix.trim();
  const s = suffix.trim();
  if (/(?:≤|<=|不超过|不高于|至多|最多|at most|no more than|<=)$/.test(p) || /^(?:以内|以下|内)/.test(s)) {
    return 'lte';
  }
  if (/(?:<|低于|少于|小于|under|less than|below)$/.test(p)) {
    return 'lt';
  }
  if (/(?:≥|>=|不低于|不少于|至少|最低|at least|no less than)$/.test(p) || /^(?:以上|及以上|起)/.test(s)) {
    return 'gte';
  }
  if (/(?:>|高于|超过|大于|多于|over|more than|above)$/.test(p) || /^(?:\+|余)/.test(s)) {
    return 'gt';
  }
  if (/(?:约|大约|左右|约合|around|approx\.?|~|～)$/.test(p) || /^(?:左右|上下)/.test(s)) {
    return 'approx';
  }
  return 'eq';
}

// Guard against CSS units, slide ordinals, aspect ratios, version tags, copyright years, and Chinese idioms.
const CSS_UNIT_AFTER_RE = /^(?:px|rem|em|vh|vw|vmin|vmax|pt|pc|ch|ex|fr|deg|rad|turn)\b/i;
const VERSION_PREFIX_RE = /(?:^|[\s(（【/])(?:v|ver|version|iso|gb\/t|rfc|tls|http\/|p|slide|step|phase|stage|chapter|第)\s*$/i;
const COPYRIGHT_PREFIX_RE = /(?:©|copyright|\(c\)|版权所有)\s*$/i;
const IDIOM_NOISE_RE = /(?:三甲|三级等保|等保三级|等保二级|二级等保|一体化|一体机|一步到位|一方面|双活|双引擎|两地三中心|唯一|统一|一般|一定|一致|一线|二次开发|第三方|第一时间|一网通办|一站式|零信任|零样本)/;

// Matches Arabic numbers (with optional currency prefix, range, scale, and unit)
const ARABIC_QTY_RE =
  /(?<currPrefix>US\$|USD\s*|CNY\s*|RMB\s*|EUR\s*|[¥￥$€])?(?<num>\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)(?:\s*(?:-|–|—|~|～|至|到)\s*(?<high>\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?))?\s*(?<scale>千万|百万|十万|亿|億|万|萬|million|billion|mn|bn|[KMB](?![a-zA-Z]))?\s*(?<unit>个?百分点|%|％|pct|percent|亿元|万元|千元|元|人民币|RMB|CNY|USD|美元|EUR|欧元|人月|人天|人日|毫秒|ms|msec|秒钟?|sec|secs|seconds?|分钟|mins?|minutes?|个小时|小时|hrs?|hours?|自然日|工作日|天|days?|星期|礼拜|周|wks?|weeks?|个月|months?|月|yrs?|years?|年|倍|[x×](?![a-zA-Z0-9])|TPS|QPS|RPS|OPS|req\/s|并发|条\/秒|次\/秒|Gbps|Mbps|GB\/s|MB\/s|PB|TB|GB|MB|KB|家医院|家三甲|家客户|家企业|家机构|家|院|所|户|名医生|名专家|人|名|位|个|项|套|台|次|例|条|份|张卡|张|批|种|类|节点|核|卡|GPU|折)?/gi;

// Matches Chinese numerals followed by explicit units, or 百分之...
const CN_PERCENT_RE = /百分之(?<cn>[零〇一二两兩三四五六七八九十百千万萬亿億点]+)/g;
const CN_UNIT_QTY_RE =
  /(?<cn>(?:零点[零〇一二三四五六七八九]+|[一二两兩三四五六七八九十百千][零〇一二两兩三四五六七八九十百千万萬亿億点]{0,9}))(?<unit>万元|亿元|千元|元|个?百分点|毫秒|秒钟?|分钟|个小时|小时|自然日|工作日|天|周|星期|个月|年|倍|家医院|家三甲|家客户|家企业|家机构|家|院|所|户|人天|人月|人|名|位|个|项|套|台|次|例|条|万|亿|折)/g;

function overlapsExisting(ranges: Array<[number, number]>, start: number, end: number): boolean {
  return ranges.some(([s, e]) => start < e && end > s);
}

function isInsideIdiom(text: string, start: number, end: number): boolean {
  const winStart = Math.max(0, start - 4);
  const winEnd = Math.min(text.length, end + 4);
  const windowStr = text.slice(winStart, winEnd);
  const relStart = start - winStart;
  const relEnd = end - winStart;
  const re = new RegExp(IDIOM_NOISE_RE.source, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(windowStr)) !== null) {
    const mStart = m.index;
    const mEnd = m.index + m[0].length;
    if (relStart >= mStart && relEnd <= mEnd) return true;
  }
  return false;
}

export function extractQuantities(text: string): NormalizedQuantity[] {
  if (!text) return [];
  const results: NormalizedQuantity[] = [];
  const occupied: Array<[number, number]> = [];

  // 1. Arabic numbers + units/scales
  ARABIC_QTY_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ARABIC_QTY_RE.exec(text)) !== null) {
    const raw = m[0];
    const start = m.index;
    const end = start + raw.length;
    if (!m.groups?.num) continue;

    // Avoid matching part of an identifier/hex color/decimal/aspect ratio/date
    const prevChar = start > 0 ? text[start - 1] : '';
    const nextStr = text.slice(end, end + 10);
    if (/[a-zA-Z_#]/.test(prevChar) && !m.groups.currPrefix) continue;
    if (CSS_UNIT_AFTER_RE.test(nextStr)) continue;
    if (/^:\d/.test(nextStr) || /:\s*$/.test(text.slice(Math.max(0, start - 4), start)) && /^\d{1,2}$/.test(m.groups.num) && !m.groups.unit && !m.groups.scale) {
      // Aspect ratio like 16:9 or timestamp like 09:30
      continue;
    }
    if (/^[./-]\d{1,2}(?:[./-]\d{1,2})?/.test(nextStr) && !m.groups.unit && !m.groups.scale && !m.groups.currPrefix) {
      // Date like 2025-03-15 or version 1.2.3
      continue;
    }
    if (/[./-]$/.test(prevChar) && !m.groups.unit && !m.groups.scale && !m.groups.currPrefix) {
      continue;
    }

    const prefixCtx = text.slice(Math.max(0, start - 14), start);
    const suffixCtx = text.slice(end, Math.min(text.length, end + 8));

    if (VERSION_PREFIX_RE.test(prefixCtx)) continue;
    if (COPYRIGHT_PREFIX_RE.test(prefixCtx)) continue;

    const baseNum = Number(m.groups.num.replace(/,/g, ''));
    if (!Number.isFinite(baseNum)) continue;
    const highRaw = m.groups.high ? Number(m.groups.high.replace(/,/g, '')) : undefined;
    const scaleToken = m.groups.scale?.trim() || '';
    const unitToken = m.groups.unit?.trim() || '';
    const currPrefix = m.groups.currPrefix?.trim() || '';

    // Filter calendar years (e.g., 2024年, 2025, 2026年Q1) when not a duration ("20年经验" IS a duration)
    if (
      !currPrefix &&
      !scaleToken &&
      Number.isInteger(baseNum) &&
      baseNum >= 1990 &&
      baseNum <= 2099 &&
      (!unitToken || unitToken === '年')
    ) {
      continue;
    }
    // Filter calendar month/day like "3月", "12月", "15日" when preceded by year/month or standalone calendar date
    if (!currPrefix && !scaleToken && (unitToken === '月' || unitToken === '日') && /(?:20\d{2}年|\d+月)\s*$/.test(prefixCtx)) {
      continue;
    }
    // Filter standalone ordinals like "01", "1.", "2)", "3 / 12" when no unit/scale/currency
    if (!currPrefix && !scaleToken && !unitToken) {
      if (/^\s*[/／]\s*\d+/.test(nextStr) || /\d+\s*[/／]\s*$/.test(prefixCtx)) continue;
      if (/^\s*[.)）、]/.test(nextStr) && baseNum <= 50) continue;
      if (/^0\d+$/.test(m.groups.num)) continue;
      // Bare small integers without any unit/scale are usually list numbers or layout labels; keep bare numbers >= 100 or decimals or with comma formatting
      if (baseNum < 100 && !m.groups.num.includes(',') && !m.groups.num.includes('.')) continue;
    }

    // Disambiguate "1000ms" / "500M" / "1.5万" / "¥120万"
    let scaleMult = 1;
    if (scaleToken) {
      scaleMult = SCALE_MULT[scaleToken] ?? SCALE_MULT[scaleToken.toLowerCase()] ?? 1;
    }

    let unitSpec = unitToken ? resolveUnitSpec(unitToken) : null;
    if (!unitSpec && currPrefix) {
      unitSpec = resolveUnitSpec(currPrefix);
    }

    // Special case: "¥120万" or "120万" with currency prefix
    if (currPrefix && !unitToken && scaleToken) {
      unitSpec = resolveUnitSpec(currPrefix);
    }

    // Special case: "K"/"M"/"B" scale attached to bare number without unit -> check it's not "4K" video resolution or "B2B"
    if (scaleToken && /^[KMBkmb]$/.test(scaleToken) && !currPrefix && !unitToken) {
      if (baseNum <= 8 && scaleToken.toUpperCase() === 'K' && /(?:屏|画质|高清|视频|分辨率|display|video)/i.test(prefixCtx + suffixCtx)) {
        continue;
      }
      if (/[a-zA-Z]/.test(prevChar)) continue;
    }

    let dimension: QuantityDimension;
    let displayUnit: string;
    let normalizedNumber: number;
    let rangeHigh: number | undefined;
    let canonicalValue: number;
    let canonicalHigh: number | undefined;

    if (unitSpec) {
      dimension = unitSpec.dimension;
      const unitScale = unitSpec.scaleFactor ?? 1;
      const combinedScale = scaleMult * unitScale;

      if (dimension === 'currency_cny' || dimension === 'currency_usd' || dimension === 'currency_eur') {
        normalizedNumber = baseNum * combinedScale;
        rangeHigh = highRaw !== undefined ? highRaw * combinedScale : undefined;
        displayUnit = unitSpec.canonicalUnit;
        canonicalValue = normalizedNumber;
        canonicalHigh = rangeHigh;
      } else {
        normalizedNumber = baseNum * scaleMult;
        rangeHigh = highRaw !== undefined ? highRaw * scaleMult : undefined;
        displayUnit = unitSpec.canonicalUnit;
        canonicalValue = normalizedNumber * unitSpec.toCanonicalFactor;
        canonicalHigh = rangeHigh !== undefined ? rangeHigh * unitSpec.toCanonicalFactor : undefined;
      }
    } else {
      // Bare number or bare scaled number (e.g., "1.5万" -> 15000, "15000" -> 15000)
      dimension = 'bare';
      displayUnit = '';
      normalizedNumber = baseNum * scaleMult;
      rangeHigh = highRaw !== undefined ? highRaw * scaleMult : undefined;
      canonicalValue = normalizedNumber;
      canonicalHigh = rangeHigh;
    }

    const comparator = detectComparator(prefixCtx, suffixCtx);
    results.push({
      raw: raw.trim(),
      normalizedNumber,
      ...(rangeHigh !== undefined ? { rangeHigh } : {}),
      canonicalValue,
      ...(canonicalHigh !== undefined ? { canonicalHigh } : {}),
      unit: displayUnit,
      dimension,
      comparator,
      startIndex: start,
      endIndex: end,
    });
    occupied.push([start, end]);
  }

  // 2. Chinese "百分之..." percentages
  CN_PERCENT_RE.lastIndex = 0;
  while ((m = CN_PERCENT_RE.exec(text)) !== null) {
    const start = m.index;
    const end = start + m[0].length;
    if (overlapsExisting(occupied, start, end)) continue;
    const n = parseChineseNumber(m.groups?.cn ?? '');
    if (n === null) continue;
    const prefixCtx = text.slice(Math.max(0, start - 12), start);
    const suffixCtx = text.slice(end, Math.min(text.length, end + 6));
    results.push({
      raw: m[0],
      normalizedNumber: n,
      canonicalValue: n,
      unit: '%',
      dimension: 'percent',
      comparator: detectComparator(prefixCtx, suffixCtx),
      startIndex: start,
      endIndex: end,
    });
    occupied.push([start, end]);
  }

  // 3. Chinese numerals + explicit units (e.g., "四周", "两周", "一点五万", "三倍")
  CN_UNIT_QTY_RE.lastIndex = 0;
  while ((m = CN_UNIT_QTY_RE.exec(text)) !== null) {
    const start = m.index;
    const end = start + m[0].length;
    if (overlapsExisting(occupied, start, end)) continue;
    if (isInsideIdiom(text, start, end)) continue;

    const cnPart = m.groups?.cn ?? '';
    const unitToken = m.groups?.unit ?? '';
    const prefixCtx = text.slice(Math.max(0, start - 12), start);
    const suffixCtx = text.slice(end, Math.min(text.length, end + 6));

    // Skip ordinal expressions like "第一步", "第一周", "第二年", "第三个"
    if (/第$/.test(prefixCtx)) continue;
    // Skip vague expressions like "一个", "一次", "一项", "一种", "一天" when just filler unless followed by concrete metric context
    if (cnPart === '一' && /^(?:个|项|次|种|类|条|份|张|位|名)$/.test(unitToken)) continue;

    const parsed = parseChineseNumber(cnPart);
    if (parsed === null || parsed <= 0) continue;

    // Handle bare Chinese scale like "一点五万" / "十万"
    if (unitToken === '万' || unitToken === '亿') {
      const mult = unitToken === '万' ? 1e4 : 1e8;
      const val = parsed * mult;
      results.push({
        raw: m[0],
        normalizedNumber: val,
        canonicalValue: val,
        unit: '',
        dimension: 'bare',
        comparator: detectComparator(prefixCtx, suffixCtx),
        startIndex: start,
        endIndex: end,
      });
      occupied.push([start, end]);
      continue;
    }

    const unitSpec = resolveUnitSpec(unitToken);
    if (!unitSpec) continue;
    const unitScale = unitSpec.scaleFactor ?? 1;
    const normalizedNumber = parsed * unitScale;
    const canonicalValue =
      unitSpec.dimension === 'currency_cny' || unitSpec.dimension === 'currency_usd' || unitSpec.dimension === 'currency_eur'
        ? normalizedNumber
        : normalizedNumber * unitSpec.toCanonicalFactor;

    results.push({
      raw: m[0],
      normalizedNumber,
      canonicalValue,
      unit: unitSpec.canonicalUnit,
      dimension: unitSpec.dimension,
      comparator: detectComparator(prefixCtx, suffixCtx),
      startIndex: start,
      endIndex: end,
    });
    occupied.push([start, end]);
  }

  return results.sort((a, b) => a.startIndex - b.startIndex);
}

export function parseNormalizedQuantity(text: string): NormalizedQuantity | null {
  const list = extractQuantities(text);
  return list.length > 0 ? list[0] : null;
}

export function formatNormalizedQuantity(q: NormalizedQuantity): string {
  const fmtNum = (n: number): string => {
    if (!Number.isFinite(n)) return String(n);
    const rounded = Math.round(n * 10000) / 10000;
    return String(rounded);
  };
  const numStr = q.rangeHigh !== undefined ? `${fmtNum(q.normalizedNumber)}-${fmtNum(q.rangeHigh)}` : fmtNum(q.normalizedNumber);
  if (!q.unit) return numStr;
  if (q.unit === '%' || q.unit === 'ms' || q.unit === 'GB' || q.unit === 'TB' || q.unit === 'MB' || q.unit === 'QPS') {
    return `${numStr}${q.unit}`;
  }
  return `${numStr} ${q.unit}`;
}

const COUNT_DIMENSIONS = new Set<QuantityDimension>(['bare', 'count_org', 'count_people', 'count_generic']);

export function quantitiesCompatible(a: NormalizedQuantity, b: NormalizedQuantity): boolean {
  if (a.dimension === b.dimension) {
    // Generic count units like "折" should not match unrelated generic counts like "台"
    if (a.dimension === 'count_generic' && a.unit && b.unit && a.unit !== b.unit) {
      return false;
    }
    return true;
  }
  // Allow bare numbers (e.g., "1.5万" / "15000") to match count dimensions and vice versa
  if (a.dimension === 'bare' && COUNT_DIMENSIONS.has(b.dimension)) return true;
  if (b.dimension === 'bare' && COUNT_DIMENSIONS.has(a.dimension)) return true;
  return false;
}

function approxEqual(a: number, b: number, relTolerance = 0.015): boolean {
  if (a === b) return true;
  const maxAbs = Math.max(Math.abs(a), Math.abs(b), 1e-9);
  return Math.abs(a - b) / maxAbs <= relTolerance;
}

export function quantitiesEqual(a: NormalizedQuantity, b: NormalizedQuantity, relTolerance?: number): boolean {
  if (!quantitiesCompatible(a, b)) return false;
  const tol =
    relTolerance
    ?? (a.dimension === 'percent' || a.dimension === 'percent_point'
      ? 0.0005
      : a.dimension === 'storage'
        ? 0.03
        : 0.002);

  const aHasRange = a.canonicalHigh !== undefined;
  const bHasRange = b.canonicalHigh !== undefined;

  if (aHasRange && bHasRange) {
    return approxEqual(a.canonicalValue, b.canonicalValue, tol) && approxEqual(a.canonicalHigh!, b.canonicalHigh!, tol);
  }
  if (!aHasRange && bHasRange) {
    // Single value inside evidence range (e.g., "5周" inside "4-6周")
    const lo = Math.min(b.canonicalValue, b.canonicalHigh!) * (1 - tol);
    const hi = Math.max(b.canonicalValue, b.canonicalHigh!) * (1 + tol);
    return a.canonicalValue >= lo && a.canonicalValue <= hi;
  }
  if (aHasRange && !bHasRange) {
    const lo = Math.min(a.canonicalValue, a.canonicalHigh!) * (1 - tol);
    const hi = Math.max(a.canonicalValue, a.canonicalHigh!) * (1 + tol);
    return b.canonicalValue >= lo && b.canonicalValue <= hi;
  }
  return approxEqual(a.canonicalValue, b.canonicalValue, tol);
}

// ── Date Extraction & Staleness Helpers ───────────────────────────────────────

export function extractAsOfDate(text: string): string | undefined {
  if (!text) return undefined;
  // Full ISO or slash/dot date: 2025-03-15, 2025/3/5, 2025.03.15
  const fullIso = text.match(/\b((?:19|20)\d{2})[-/.](0?[1-9]|1[0-2])[-/.](0?[1-9]|[12]\d|3[01])\b/);
  if (fullIso) {
    return `${fullIso[1]}-${fullIso[2].padStart(2, '0')}-${fullIso[3].padStart(2, '0')}`;
  }
  // Chinese full date: 2025年3月15日
  const cnFull = text.match(/((?:19|20)\d{2})\s*年\s*(0?[1-9]|1[0-2])\s*月\s*(0?[1-9]|[12]\d|3[01])\s*[日号]/);
  if (cnFull) {
    return `${cnFull[1]}-${cnFull[2].padStart(2, '0')}-${cnFull[3].padStart(2, '0')}`;
  }
  // Quarter: 2025Q1, 2025-Q2, 2025年Q3, 2025年第2季度
  const quarter = text.match(/((?:19|20)\d{2})\s*(?:年\s*|-\s*)?(?:Q([1-4])|第?([1-4])季度)/i);
  if (quarter) {
    return `${quarter[1]}-Q${quarter[2] || quarter[3]}`;
  }
  // Year-Month: 2025-03, 2025.03, 2025年3月
  const ym = text.match(/((?:19|20)\d{2})\s*(?:[-/.]|年\s*)(0?[1-9]|1[0-2])(?:\s*月)?(?![-\d/])/);
  if (ym) {
    return `${ym[1]}-${ym[2].padStart(2, '0')}`;
  }
  // Explicit year tag: 2024年度, 2024年, 截至2024, (2024)
  const yr = text.match(/(?:截至|口径|as of\s*)?((?:19|20)\d{2})\s*(?:年度|年)/i)
    ?? text.match(/^\s*((?:19|20)\d{2})\s*$/);
  if (yr) {
    return yr[1];
  }
  return undefined;
}

function parseAsOfToReferenceDate(dateStr: string): Date | null {
  const s = dateStr.trim();
  if (!s) return null;

  // YYYY-MM-DD or full ISO string
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) {
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  // YYYY-Q# -> end of quarter
  const qm = s.match(/^(\d{4})-Q([1-4])$/i);
  if (qm) {
    const year = Number(qm[1]);
    const month = Number(qm[2]) * 3;
    return new Date(Date.UTC(year, month, 0, 23, 59, 59));
  }
  // YYYY-MM -> end of month
  const ym = s.match(/^(\d{4})-(\d{2})$/);
  if (ym) {
    return new Date(Date.UTC(Number(ym[1]), Number(ym[2]), 0, 23, 59, 59));
  }
  // Year-only YYYY -> mid-year anchor so prior-year annual figures age out naturally beyond 180d
  const yr = s.match(/^(\d{4})$/);
  if (yr) {
    return new Date(Date.UTC(Number(yr[1]), 5, 30, 23, 59, 59));
  }
  const fallback = new Date(s);
  return Number.isNaN(fallback.getTime()) ? null : fallback;
}

// ── Markdown Table Parsing (Escaped-Pipe Safe) ────────────────────────────────

export function splitMarkdownTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) trimmed = trimmed.slice(0, -1);

  const cells: string[] = [];
  let current = '';
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === '\\' && trimmed[i + 1] === '|') {
      current += '|';
      i += 1;
      continue;
    }
    if (ch === '|') {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

export function isMarkdownTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|') || !trimmed.includes('-')) return false;
  const cells = splitMarkdownTableRow(trimmed);
  return cells.length >= 2 && cells.every((c) => /^:?-{2,}:?$/.test(c.trim()));
}

function escapeTableCell(text: string): string {
  return text.replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').replace(/\s{2,}/g, ' ').trim();
}

// ── Stable Fact Key & ID Generation ───────────────────────────────────────────

export function normalizeFactKey(label: string): string {
  return label
    .toLowerCase()
    .replace(/\*\*|__|`/g, '')
    .replace(/[\s\-_·•/\\:：()（）【】[\]「」『』,，.。;；!?！？'"]+/g, '')
    .trim();
}

export function makeStableFactId(pageSlug: WikiPageSlug, key: string, scope?: string): string {
  const normScope = scope ? normalizeFactKey(scope) : '';
  const digest = createHash('sha1').update(`${pageSlug}::${key}::${normScope}`).digest('hex').slice(0, 12);
  return `fact-${digest}`;
}

function splitLabelAndScope(rawLabel: string): { label: string; scope?: string } {
  const cleaned = rawLabel.replace(/\*\*|__|`/g, '').trim();
  const parenMatch = cleaned.match(/^(.+?)[（(]([^）)]{1,24})[）)]$/);
  if (parenMatch) {
    const base = parenMatch[1].trim();
    const inner = parenMatch[2].trim();
    // Don't treat a unit or date parenthetical like "单价（万元）" as a scope
    if (base.length >= 2 && !resolveUnitSpec(inner) && !extractAsOfDate(inner)) {
      return { label: base, scope: inner };
    }
  }
  return { label: cleaned };
}

export function extractHeaderUnitHint(header: string): string | undefined {
  const unitHint = header.match(/[（(]([^）)]{1,12})[）)]/)?.[1]?.trim();
  return unitHint && resolveUnitSpec(unitHint) ? unitHint : undefined;
}

function parseQuantityWithLabelUnit(valueText: string, rawLabel: string): NormalizedQuantity | null {
  const direct = parseNormalizedQuantity(valueText);
  if (direct) return direct;
  const unitHint = extractHeaderUnitHint(rawLabel);
  if (unitHint && /^\d+(?:,\d{3})*(?:\.\d+)?$/.test(valueText.trim())) {
    return parseNormalizedQuantity(`${valueText.trim()}${unitHint}`);
  }
  return null;
}

function resolveRawSourceId(sourceName: string | undefined, rawSources?: WikiRawSource[]): string | undefined {
  if (!sourceName || !rawSources?.length) return undefined;
  const norm = sourceName.trim().toLowerCase();
  if (!norm) return undefined;
  const exact = rawSources.find((r) => r.name.trim().toLowerCase() === norm);
  if (exact) return exact.id;
  const stripExt = (s: string) => s.replace(/\.[a-z0-9]{2,6}$/i, '');
  const normBase = stripExt(norm);
  const partial = rawSources.find((r) => {
    const rn = r.name.trim().toLowerCase();
    return stripExt(rn) === normBase || rn.includes(norm) || norm.includes(rn);
  });
  return partial?.id;
}

// ── Markdown Ledger Extraction & Bidirectional Sync ───────────────────────────

interface TableColumnMap {
  labelIdx: number;
  valueIdx: number;
  scopeIdx: number;
  dateIdx: number;
  sourceIdx: number;
  statusIdx: number;
  isMultiMetricMatrix: boolean;
}

function classifyTableHeaders(headers: string[]): TableColumnMap {
  const norm = headers.map((h) => h.replace(/\*\*|`/g, '').trim().toLowerCase());
  const findIdx = (re: RegExp) => norm.findIndex((h) => re.test(h));

  const labelIdx = findIdx(/^(?:指标|事实|指标\/事实|项目|名称|条目|参数|维度|能力|要点|metric|fact|item|name|kpi|key|topic)/);
  const valueIdx = findIdx(/(?:当前口径|当前值|数值|口径|指标值|标准值|标准|数据|承诺|结果|value|current|figure|target|claim)/);
  const scopeIdx = findIdx(/(?:适用范围|口径范围|范围|场景|区域|对象|scope|context|segment|region)/);
  const dateIdx = findIdx(/(?:口径日期|统计日期|日期|时间|截至|更新|as\s*of|date|updated|period)/);
  const sourceIdx = findIdx(/(?:来源与定位|来源|出处|依据|定位|source|citation|locator|reference|ref)/);
  const statusIdx = findIdx(/(?:状态|status|state)/);

  const effectiveLabel = labelIdx >= 0 ? labelIdx : 0;
  const effectiveValue = valueIdx >= 0 ? valueIdx : (effectiveLabel === 0 ? 1 : 0);

  // If no explicit value/source/date column and there are >= 3 columns, treat non-meta columns as a multi-metric matrix
  const hasLedgerSignature = valueIdx >= 0 || sourceIdx >= 0 || dateIdx >= 0;
  const isMultiMetricMatrix = !hasLedgerSignature && headers.length >= 3;

  return {
    labelIdx: effectiveLabel,
    valueIdx: effectiveValue,
    scopeIdx,
    dateIdx,
    sourceIdx,
    statusIdx,
    isMultiMetricMatrix,
  };
}

function parseEntryStatus(raw: string | undefined): WikiFactStatus {
  const s = (raw ?? '').trim().toLowerCase();
  if (/冲突|conflict/.test(s)) return 'conflicted';
  if (/过期|陈旧|stale|outdated/.test(s)) return 'stale';
  return 'active';
}

export interface ExtractFactLedgerOptions {
  updatedAt?: string;
  conflictedTopics?: string[];
}

export function extractFactEntriesFromMarkdown(
  markdown: string,
  pageSlug: WikiPageSlug,
  rawSources?: WikiRawSource[],
  opts?: ExtractFactLedgerOptions,
): WikiFactEntry[] {
  if (isWikiPagePlaceholder(markdown)) return [];

  const updatedAt = opts?.updatedAt ?? new Date().toISOString();
  const lines = markdown.split(/\r?\n/);
  const byId = new Map<string, WikiFactEntry>();

  const upsert = (entry: WikiFactEntry) => {
    const existing = byId.get(entry.id);
    if (!existing) {
      byId.set(entry.id, entry);
      return;
    }
    // Prefer richer metadata when both a table and narrative bullet mention the same fact
    const merged: WikiFactEntry = {
      ...existing,
      value: entry.value.length >= existing.value.length ? entry.value : existing.value,
      unit: entry.unit || existing.unit,
      normalizedNumber: entry.normalizedNumber ?? existing.normalizedNumber,
      asOfDate: entry.asOfDate || existing.asOfDate,
      sourceId: entry.sourceId || existing.sourceId,
      sourceName: entry.sourceName || existing.sourceName,
      locator: entry.locator || existing.locator,
      quote: entry.quote || existing.quote,
      status: entry.status === 'conflicted' || existing.status === 'conflicted'
        ? 'conflicted'
        : entry.status === 'stale' || existing.status === 'stale'
          ? 'stale'
          : 'active',
    };
    byId.set(entry.id, merged);
  };

  let i = 0;
  let activeLocator: string | undefined;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    // Skip HTML comment markers such as <!-- auro:fact-ledger:start -->
    if (!trimmed || /^<!--[\s\S]*-->$/.test(trimmed)) {
      i += 1;
      continue;
    }

    // Track explicit [P#] / [Sheet: ...] locators (do not use generic page headings as locators)
    const loc = detectLineLocator(trimmed);
    if (loc && (loc.kind === 'page' || loc.kind === 'sheet')) {
      activeLocator = loc.locator;
      i += 1;
      continue;
    }

    // 1. Markdown table block
    if (trimmed.includes('|') && i + 1 < lines.length && isMarkdownTableSeparator(lines[i + 1])) {
      const headers = splitMarkdownTableRow(trimmed);
      const colMap = classifyTableHeaders(headers);
      i += 2;

      while (i < lines.length) {
        const rowLine = lines[i].trim();
        if (!rowLine || !rowLine.includes('|') || rowLine.startsWith('#')) break;
        const cells = splitMarkdownTableRow(rowLine);
        if (cells.length >= 2) {
          if (colMap.isMultiMetricMatrix) {
            const rowScopeRaw = cells[colMap.labelIdx] ?? '';
            const rowScope = rowScopeRaw.replace(/\*\*|`/g, '').trim();
            const sourceCell = colMap.sourceIdx >= 0 ? cells[colMap.sourceIdx] : '';
            const rowCitation = extractLocatorAndSource(sourceCell || rowLine);
            for (let c = 0; c < headers.length && c < cells.length; c++) {
              if (c === colMap.labelIdx || c === colMap.sourceIdx || c === colMap.dateIdx || c === colMap.statusIdx) continue;
              const valRaw = cells[c]?.trim();
              if (!valRaw || valRaw === '-' || valRaw === '—') continue;
              const headerClean = headers[c].replace(/\*\*|`/g, '').trim();
              if (!headerClean) continue;
              const { cleanedText: valClean, sourceName: cellSrc, locator: cellLoc } = extractLocatorAndSource(valRaw);
              const qty = parseQuantityWithLabelUnit(valClean, headerClean) ?? parseNormalizedQuantity(`${valClean} ${headerClean}`);
              const label = rowScope ? `${rowScope} · ${headerClean}` : headerClean;
              const key = normalizeFactKey(label);
              if (!key) continue;
              const sourceName = cellSrc || rowCitation.sourceName || '';
              const locator = cellLoc || rowCitation.locator || activeLocator;
              const asOfDate =
                (colMap.dateIdx >= 0 ? extractAsOfDate(cells[colMap.dateIdx] ?? '') : undefined)
                ?? extractAsOfDate(valClean)
                ?? extractAsOfDate(headerClean);
              upsert({
                id: makeStableFactId(pageSlug, key),
                key,
                label,
                value: valClean,
                ...(qty?.unit ? { unit: qty.unit } : {}),
                ...(qty ? { normalizedNumber: qty.normalizedNumber } : {}),
                ...(asOfDate ? { asOfDate } : {}),
                pageSlug,
                ...(resolveRawSourceId(sourceName, rawSources) ? { sourceId: resolveRawSourceId(sourceName, rawSources) } : {}),
                sourceName,
                ...(locator ? { locator } : {}),
                quote: rowLine,
                status: 'active',
                updatedAt,
              });
            }
          } else {
            const rawLabel = cells[colMap.labelIdx] ?? '';
            const rawValue = cells[colMap.valueIdx] ?? '';
            if (rawLabel && rawValue && rawValue !== '—' && rawValue !== '-') {
              const { label, scope: labelScope } = splitLabelAndScope(rawLabel);
              const explicitScope =
                colMap.scopeIdx >= 0 && cells[colMap.scopeIdx] && cells[colMap.scopeIdx] !== '—'
                  ? cells[colMap.scopeIdx].replace(/\*\*|`/g, '').trim()
                  : undefined;
              const scope = explicitScope || labelScope;

              const valMeta = extractLocatorAndSource(rawValue);
              const srcCell = colMap.sourceIdx >= 0 ? (cells[colMap.sourceIdx] ?? '') : '';
              const srcMeta = srcCell && srcCell !== '—' && srcCell !== '-'
                ? (extractLocatorAndSource(srcCell).sourceName || extractLocatorAndSource(srcCell).locator
                    ? extractLocatorAndSource(srcCell)
                    : parseSourceAndLocatorInner(srcCell))
                : {};

              const valueText = valMeta.cleanedText.replace(/\*\*|`/g, '').trim();
              const qty = parseQuantityWithLabelUnit(valueText, rawLabel);
              const sourceName = srcMeta.sourceName || valMeta.sourceName || '';
              const locator = srcMeta.locator || valMeta.locator || activeLocator;
              const dateCell = colMap.dateIdx >= 0 ? (cells[colMap.dateIdx] ?? '') : '';
              let extraCellDate: string | undefined;
              for (let c = 0; c < cells.length; c++) {
                if (
                  c === colMap.labelIdx ||
                  c === colMap.valueIdx ||
                  c === colMap.sourceIdx ||
                  c === colMap.statusIdx ||
                  c === colMap.dateIdx
                ) {
                  continue;
                }
                const found = extractAsOfDate(cells[c] ?? '');
                if (found) {
                  extraCellDate = found;
                  break;
                }
              }
              const asOfDate =
                extractAsOfDate(dateCell)
                ?? extractAsOfDate(valueText)
                ?? (scope ? extractAsOfDate(scope) : undefined)
                ?? extraCellDate
                ?? extractAsOfDate(rawLabel);
              const status = colMap.statusIdx >= 0 ? parseEntryStatus(cells[colMap.statusIdx]) : 'active';
              const key = normalizeFactKey(label);
              if (key && valueText) {
                const sourceId = resolveRawSourceId(sourceName, rawSources);
                upsert({
                  id: makeStableFactId(pageSlug, key, scope),
                  key,
                  label,
                  value: valueText,
                  ...(qty?.unit ? { unit: qty.unit } : {}),
                  ...(qty ? { normalizedNumber: qty.normalizedNumber } : {}),
                  ...(scope ? { scope } : {}),
                  ...(asOfDate ? { asOfDate } : {}),
                  pageSlug,
                  ...(sourceId ? { sourceId } : {}),
                  sourceName,
                  ...(locator ? { locator } : {}),
                  quote: rowLine,
                  status,
                  updatedAt,
                });
              }
            }
          }
        }
        i += 1;
      }
      continue;
    }

    // 2. Metric / fact bullet items: "- **指标名**：数值 [来源: 文件名 P3]"
    const bulletMatch = trimmed.match(/^(?:[-*•]|\d+\.)\s+(.+)$/);
    if (bulletMatch) {
      const body = bulletMatch[1].trim();
      const citeMeta = extractLocatorAndSource(body);
      const cleanBody = citeMeta.cleanedText;

      // Pattern A: **Label**：Value  or  **Label**: Value
      const boldKv = cleanBody.match(/^\*\*(.+?)\*\*\s*[:：]\s*(.+)$/);
      // Pattern B: Plain concise Label：Value
      const plainKv = !boldKv ? cleanBody.match(/^([^:：。；;]{2,28})\s*[:：]\s*(.+)$/) : null;

      const kvMatch = boldKv || plainKv;
      if (kvMatch) {
        const { label, scope } = splitLabelAndScope(kvMatch[1]);
        const valueText = kvMatch[2].replace(/\*\*|`/g, '').trim();
        const key = normalizeFactKey(label);
        const qty = parseQuantityWithLabelUnit(valueText, kvMatch[1]);
        // For non-bold bullets, require either a quantitative metric or an explicit source citation so casual prose isn't over-extracted
        if (key && valueText && (boldKv || qty || citeMeta.sourceName)) {
          const asOfDate = extractAsOfDate(valueText) ?? extractAsOfDate(label);
          const sourceName = citeMeta.sourceName ?? '';
          const locator = citeMeta.locator ?? activeLocator;
          const sourceId = resolveRawSourceId(sourceName, rawSources);
          upsert({
            id: makeStableFactId(pageSlug, key, scope),
            key,
            label,
            value: valueText,
            ...(qty?.unit ? { unit: qty.unit } : {}),
            ...(qty ? { normalizedNumber: qty.normalizedNumber } : {}),
            ...(scope ? { scope } : {}),
            ...(asOfDate ? { asOfDate } : {}),
            pageSlug,
            ...(sourceId ? { sourceId } : {}),
            sourceName,
            ...(locator ? { locator } : {}),
            quote: trimmed,
            status: 'active',
            updatedAt,
          });
        }
      } else {
        // Pattern C: unkeyed bullet with explicit quantitative metric AND citation (e.g. "- 系统并发达到 15000 TPS [来源: 压测.pdf P5]")
        const qty = parseNormalizedQuantity(cleanBody);
        if (qty && (citeMeta.sourceName || qty.dimension !== 'bare')) {
          const prefixBeforeQty = cleanBody.slice(0, qty.startIndex).replace(/[为达到约是=:：\s]+$/g, '').trim();
          const labelCandidate = prefixBeforeQty.length >= 2 && prefixBeforeQty.length <= 28
            ? prefixBeforeQty
            : cleanBody.slice(0, 24).trim();
          const { label, scope } = splitLabelAndScope(labelCandidate);
          const key = normalizeFactKey(label);
          if (key) {
            const sourceName = citeMeta.sourceName ?? '';
            const locator = citeMeta.locator ?? activeLocator;
            const sourceId = resolveRawSourceId(sourceName, rawSources);
            const asOfDate = extractAsOfDate(cleanBody);
            upsert({
              id: makeStableFactId(pageSlug, key, scope),
              key,
              label,
              value: cleanBody,
              ...(qty.unit ? { unit: qty.unit } : {}),
              normalizedNumber: qty.normalizedNumber,
              ...(scope ? { scope } : {}),
              ...(asOfDate ? { asOfDate } : {}),
              pageSlug,
              ...(sourceId ? { sourceId } : {}),
              sourceName,
              ...(locator ? { locator } : {}),
              quote: trimmed,
              status: 'active',
              updatedAt,
            });
          }
        }
      }
    }

    i += 1;
  }

  const entries = [...byId.values()];
  if (opts?.conflictedTopics?.length) {
    const normTopics = opts.conflictedTopics.map(normalizeFactKey).filter(Boolean);
    for (const entry of entries) {
      if (normTopics.some((t) => t === entry.key || entry.key.includes(t) || t.includes(entry.key))) {
        entry.status = 'conflicted';
      }
    }
  }

  return entries;
}

export function renderFactLedgerTableMarkdown(
  entries: WikiFactEntry[],
  opts?: { locale?: UiLocale; includeHeading?: boolean },
): string {
  const locale = opts?.locale ?? uiLocale();
  const heading = opts?.includeHeading
    ? `## ${msg('结构化指标台账', 'Structured Metrics Ledger', locale)}\n\n`
    : '';
  const headerRow =
    locale === 'en'
      ? '| Metric / Fact | Current Value | As-Of Date | Source & Locator |'
      : '| 指标/事实 | 当前口径 | 口径日期 | 来源与定位 |';
  const sepRow = '| --- | --- | --- | --- |';

  if (entries.length === 0) {
    return `${heading}${headerRow}\n${sepRow}\n`;
  }

  const rows = entries.map((e) => {
    const displayLabel = e.scope
      ? locale === 'en'
        ? `${e.label} (${e.scope})`
        : `${e.label}（${e.scope}）`
      : e.label;
    const dateCell = e.asOfDate || '—';
    let sourceCell = '—';
    if (e.sourceName && e.locator) {
      if (locale === 'en') {
        sourceCell = `[Source: ${e.sourceName} · ${e.locator}]`;
      } else {
        const sep = /^Sheet:/i.test(e.locator) ? ' · ' : ' ';
        sourceCell = `[来源: ${e.sourceName}${sep}${e.locator}]`;
      }
    } else if (e.sourceName) {
      sourceCell = locale === 'en' ? `[Source: ${e.sourceName}]` : `[来源: ${e.sourceName}]`;
    } else if (e.locator) {
      sourceCell = `[${e.locator}]`;
    }
    return `| ${escapeTableCell(displayLabel)} | ${escapeTableCell(e.value)} | ${escapeTableCell(dateCell)} | ${escapeTableCell(sourceCell)} |`;
  });

  return `${heading}${headerRow}\n${sepRow}\n${rows.join('\n')}\n`;
}

const LEDGER_BLOCK_START = '<!-- auro:fact-ledger:start -->';
const LEDGER_BLOCK_END = '<!-- auro:fact-ledger:end -->';

/** Bidirectionally sync a rendered fact ledger table section into a Wiki page Markdown without disturbing user prose. */
export function syncFactLedgerIntoPageMarkdown(
  pageMarkdown: string,
  entries: WikiFactEntry[],
  opts?: { locale?: UiLocale },
): string {
  const table = renderFactLedgerTableMarkdown(entries, { locale: opts?.locale, includeHeading: true }).trimEnd();
  const wrapped = `${LEDGER_BLOCK_START}\n${table}\n${LEDGER_BLOCK_END}`;

  const markerRe = new RegExp(`${LEDGER_BLOCK_START}[\\s\\S]*?${LEDGER_BLOCK_END}`, 'm');
  if (markerRe.test(pageMarkdown)) {
    return pageMarkdown.replace(markerRe, wrapped);
  }
  const trimmed = pageMarkdown.trimEnd();
  return trimmed ? `${trimmed}\n\n${wrapped}\n` : `${wrapped}\n`;
}

export function extractWikiFactLedger(
  wiki: WikiDetail,
  opts?: { now?: Date; maxAgeDays?: number },
): WikiFactLedger {
  const now = opts?.now ?? new Date();
  const maxAgeDays = opts?.maxAgeDays ?? 180;
  const conflictedTopics = wiki.conflicts.map((c) => c.topic);

  const allEntries: WikiFactEntry[] = [];
  for (const page of wiki.pages) {
    if (isWikiPagePlaceholder(page.markdown)) continue;
    const pageEntries = extractFactEntriesFromMarkdown(page.markdown, page.slug, wiki.rawSources, {
      updatedAt: page.updatedAt || wiki.updatedAt,
      conflictedTopics,
    });
    allEntries.push(...pageEntries);
  }

  const staleIds = new Set(detectStaleFacts(allEntries, now, maxAgeDays).map((e) => e.id));
  const finalized = allEntries.map((entry) =>
    entry.status === 'active' && staleIds.has(entry.id)
      ? { ...entry, status: 'stale' as const }
      : entry,
  );

  return {
    wikiId: wiki.id,
    wikiName: wiki.name,
    generatedAt: now.toISOString(),
    entries: finalized,
  };
}

// ── Stale Fact Detection ──────────────────────────────────────────────────────

export function detectStaleFacts(
  entries: WikiFactEntry[],
  now: Date = new Date(),
  maxAgeDays = 180,
): WikiFactEntry[] {
  const nowMs = now.getTime();
  const thresholdMs = Math.max(1, maxAgeDays) * 86_400_000;
  const stale: WikiFactEntry[] = [];

  for (const entry of entries) {
    const rawDate = entry.asOfDate || entry.updatedAt;
    if (!rawDate) continue;
    const parsed = parseAsOfToReferenceDate(rawDate);
    if (!parsed) continue;
    const ageMs = nowMs - parsed.getTime();
    if (ageMs > thresholdMs) {
      stale.push({ ...entry, status: 'stale' });
    }
  }
  return stale;
}

// ── Ledger Diffing ────────────────────────────────────────────────────────────

function normalizeComparableText(text: string): string {
  return text.toLowerCase().replace(/[\s,，;；。.!！?？]+/g, '').trim();
}

function factValuesEquivalent(prev: WikiFactEntry, next: WikiFactEntry): boolean {
  if (normalizeComparableText(prev.value) === normalizeComparableText(next.value)) return true;

  const qPrev = parseNormalizedQuantity(prev.value);
  const qNext = parseNormalizedQuantity(next.value);
  if (qPrev && qNext && quantitiesEqual(qPrev, qNext)) {
    // Only treat as equivalent when the values are primarily numeric expressions without differing prose qualifiers
    const prevRemainder = prev.value.slice(0, qPrev.startIndex) + prev.value.slice(qPrev.endIndex);
    const nextRemainder = next.value.slice(0, qNext.startIndex) + next.value.slice(qNext.endIndex);
    if (normalizeComparableText(prevRemainder) === normalizeComparableText(nextRemainder)) {
      return true;
    }
    if (normalizeComparableText(prevRemainder).length <= 2 && normalizeComparableText(nextRemainder).length <= 2) {
      return true;
    }
  }
  return false;
}

function makeChangeId(kind: WikiFactChangeKind, entryId: string, oldValue?: string, newValue?: string): string {
  const hash = createHash('sha1')
    .update(`${kind}::${entryId}::${oldValue ?? ''}::${newValue ?? ''}`)
    .digest('hex')
    .slice(0, 10);
  return `chg-${hash}`;
}

export function diffFactLedgers(prev: WikiFactEntry[], next: WikiFactEntry[]): WikiFactChange[] {
  const prevById = new Map<string, WikiFactEntry>();
  for (const e of prev) prevById.set(e.id, e);
  const nextById = new Map<string, WikiFactEntry>();
  for (const e of next) nextById.set(e.id, e);

  const changes: WikiFactChange[] = [];

  for (const [id, nextEntry] of nextById) {
    const prevEntry = prevById.get(id);
    if (!prevEntry) {
      changes.push({
        id: makeChangeId('added', id, undefined, nextEntry.value),
        kind: 'added',
        entryId: id,
        key: nextEntry.key,
        label: nextEntry.label,
        pageSlug: nextEntry.pageSlug,
        ...(nextEntry.scope ? { scope: nextEntry.scope } : {}),
        newValue: nextEntry.value,
        ...(nextEntry.unit ? { newUnit: nextEntry.unit } : {}),
        ...(nextEntry.normalizedNumber !== undefined ? { newNormalizedNumber: nextEntry.normalizedNumber } : {}),
        sourceName: nextEntry.sourceName,
        ...(nextEntry.locator ? { locator: nextEntry.locator } : {}),
        ...(nextEntry.asOfDate ? { asOfDate: nextEntry.asOfDate } : {}),
      });
      continue;
    }

    if (!factValuesEquivalent(prevEntry, nextEntry)) {
      changes.push({
        id: makeChangeId('updated', id, prevEntry.value, nextEntry.value),
        kind: 'updated',
        entryId: id,
        key: nextEntry.key,
        label: nextEntry.label,
        pageSlug: nextEntry.pageSlug,
        ...(nextEntry.scope ? { scope: nextEntry.scope } : {}),
        oldValue: prevEntry.value,
        newValue: nextEntry.value,
        ...(prevEntry.unit ? { oldUnit: prevEntry.unit } : {}),
        ...(nextEntry.unit ? { newUnit: nextEntry.unit } : {}),
        ...(prevEntry.normalizedNumber !== undefined ? { oldNormalizedNumber: prevEntry.normalizedNumber } : {}),
        ...(nextEntry.normalizedNumber !== undefined ? { newNormalizedNumber: nextEntry.normalizedNumber } : {}),
        sourceName: nextEntry.sourceName || prevEntry.sourceName,
        ...(nextEntry.locator ? { locator: nextEntry.locator } : prevEntry.locator ? { locator: prevEntry.locator } : {}),
        ...(nextEntry.asOfDate ? { asOfDate: nextEntry.asOfDate } : {}),
      });
    }
  }

  for (const [id, prevEntry] of prevById) {
    if (!nextById.has(id)) {
      changes.push({
        id: makeChangeId('removed', id, prevEntry.value, undefined),
        kind: 'removed',
        entryId: id,
        key: prevEntry.key,
        label: prevEntry.label,
        pageSlug: prevEntry.pageSlug,
        ...(prevEntry.scope ? { scope: prevEntry.scope } : {}),
        oldValue: prevEntry.value,
        ...(prevEntry.unit ? { oldUnit: prevEntry.unit } : {}),
        ...(prevEntry.normalizedNumber !== undefined ? { oldNormalizedNumber: prevEntry.normalizedNumber } : {}),
        sourceName: prevEntry.sourceName,
        ...(prevEntry.locator ? { locator: prevEntry.locator } : {}),
        ...(prevEntry.asOfDate ? { asOfDate: prevEntry.asOfDate } : {}),
      });
    }
  }

  return changes;
}

// ── Shared Chart Dataset & Slide Surface Helpers ──────────────────────────────

function resolveChartCellNumber(cell: Extract<DataCell, { kind: 'number' }>, unit: string): number | null {
  const numVal = Number(cell.value);
  if (!Number.isFinite(numVal)) return null;
  if (unit === '%') {
    // studio-charts stores percentages as ratios (0.964 -> 96.4%), unless caller supplied raw percent un-edited
    const origCleaned = (cell.original ?? '').replace(/[%％,\s]/g, '');
    const origNum = origCleaned ? Number(origCleaned) : NaN;
    if (!cell.edited && Number.isFinite(origNum) && Math.abs(origNum - numVal) < 1e-6 && Math.abs(numVal) > 1.5) {
      return numVal;
    }
    return Math.round(numVal * 100 * 1e6) / 1e6;
  }
  return numVal;
}

export function extractChartDataPoints(spec: ChartSpec | undefined): ParsedChartDataPoint[] {
  if (!spec || !Array.isArray(spec.datasets)) return [];
  const points: ParsedChartDataPoint[] = [];

  for (const dataset of spec.datasets as Dataset[]) {
    if (!dataset || !Array.isArray(dataset.columns) || !Array.isArray(dataset.rows)) continue;
    const declaredSource = dataset.source?.name?.trim() || undefined;
    const categoryCol = dataset.columns.find((c) => c.type === 'text') ?? dataset.columns[0];
    const numberCols = dataset.columns.filter((c) => c.type === 'number');

    for (const row of dataset.rows) {
      const catCell = categoryCol ? row.cells?.[categoryCol.id] : undefined;
      const rowLabel = catCell?.kind === 'text' ? catCell.value.trim() : row.id;

      for (const col of numberCols) {
        const cell = row.cells?.[col.id];
        if (!cell || cell.kind !== 'number') continue;
        const unit = (col.unit ?? '').trim().replace('％', '%');
        const resolvedNum = resolveChartCellNumber(cell, unit);
        if (resolvedNum === null) continue;

        const displayNum = String(Math.round(resolvedNum * 10000) / 10000);
        const displayValue = unit
          ? unit === '%'
            ? `${displayNum}%`
            : `${displayNum} ${unit}`
          : displayNum;
        const text = `${rowLabel} · ${col.label}：${displayValue}`;
        const qty =
          parseNormalizedQuantity(displayValue)
          ?? parseNormalizedQuantity(`${displayNum}${unit}`)
          ?? {
            raw: displayValue,
            normalizedNumber: resolvedNum,
            canonicalValue: resolvedNum,
            unit,
            dimension: 'bare' as QuantityDimension,
            comparator: 'eq' as QuantityComparator,
            startIndex: 0,
            endIndex: displayValue.length,
          };

        points.push({
          rowId: row.id,
          rowLabel,
          columnId: col.id,
          columnLabel: col.label,
          unit,
          displayValue,
          rawNumber: resolvedNum,
          text,
          ...(declaredSource ? { declaredSource } : {}),
          quantity: qty,
        });
      }
    }
  }
  return points;
}

export function extractScriptSegments(
  cards?: SlideCards,
  extras?: { script?: string; card?: FlexibleSlideCard; trimBrief?: string; speakerIntent?: string },
): string[] {
  const segments: string[] = [];
  const push = (s?: string) => {
    const cleaned = (s ?? '').replace(/\*\*/g, '').replace(/\s*\/\s*/g, '，').trim();
    if (cleaned) segments.push(cleaned);
  };

  if (cards?.guidance) {
    push(cards.guidance.headline);
    for (const item of cards.guidance.flow ?? []) push(item);
    for (const fact of cards.guidance.keyFacts ?? []) push(fact);
    push(cards.guidance.transition);
  }
  if (cards?.verbatim?.script) {
    push(cards.verbatim.script);
  }
  if (extras?.card) {
    for (const tp of extras.card.talkingPoints ?? []) push(tp);
    push(extras.card.script);
    push(extras.card.watchOut);
  }
  if (extras?.script) push(extras.script);
  if (extras?.trimBrief) push(extras.trimBrief);
  if (!cards && !extras?.card && !extras?.script && extras?.speakerIntent) {
    push(extras.speakerIntent);
  }

  return segments;
}

// ── Domain Topic Matching & Synonym Stems ─────────────────────────────────────

const STOP_KEYWORDS = new Set([
  '核心', '标准', '当前', '最新', '数据', '指标', '情况', '说明', '方案', '项目', '系统', '平台', '产品', '功能', '支持',
  '实现', '提供', '可以', '能够', '通过', '基于', '进行', '相关', '以及', '或者', '我们', '客户', '用户', '主要', '包括',
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'are', 'was', 'were', 'has', 'have', 'our', 'can', 'will',
]);

export const DOMAIN_SYNONYM_GROUPS: ReadonlyArray<ReadonlyArray<string>> = [
  ['交付', '上线', '部署', '实施', 'delivery', 'deploy', 'deployment', 'launch', 'go-live'],
  ['周期', '工期', '时长', '耗时', 'cycle', 'timeline', 'duration'],
  ['准确率', '精度', '正确率', '召回率', '命中率', 'accuracy', 'precision', 'recall'],
  ['响应', '延迟', '时延', 'rt', 'latency', 'response'],
  ['并发', '吞吐', 'qps', 'tps', 'rps', 'throughput', 'concurrency'],
  ['报价', '价格', '费用', '成本', '售价', '单价', '预算', 'price', 'pricing', 'cost'],
  ['私有化', '本地部署', '院内', '纯内网', '物理隔离', '不出院', 'on-premise', 'on-prem', 'private', 'air-gapped'],
  ['公有云', '云端', 'saas', '外网', 'public cloud'],
  ['等保', '等保三级', '三级等保', '合规', '安全', '脱敏', '加密', 'iso27001', 'hipaa', 'compliance'],
  ['免费', '免费定制', '赠送', '不收费', '零费用', '折扣', '优惠', 'free', 'discount'],
  ['医院', '三甲', '客户', '机构', '企业', '院区', '单院', 'hospital', 'customer', 'client'],
  ['可用性', 'sla', '稳定', '故障', 'uptime', 'availability'],
  ['改造', '零改造', '免改造', '无侵入', '对接', '集成', 'integration'],
  ['开源', '源码', 'open source', 'opensource'],
];

const STEM_TO_GROUP = new Map<string, number>();
DOMAIN_SYNONYM_GROUPS.forEach((group, idx) => {
  for (const term of group) STEM_TO_GROUP.set(term.toLowerCase(), idx);
});

const GENERIC_STEM_GROUPS = new Set<number>([1, 10]); // 周期/时长 alone or 客户/医院 alone is too broad without a second cue

export function extractTopicTerms(text: string): string[] {
  const lowered = text.toLowerCase();
  const terms = new Set<string>();

  // 1. Capture known domain stems directly
  for (const [stem] of STEM_TO_GROUP) {
    if (lowered.includes(stem)) terms.add(stem);
  }

  // 2. Capture English/alphanumeric tokens (length >= 2)
  for (const m of lowered.match(/[a-z][a-z0-9_-]{1,24}/g) ?? []) {
    if (!STOP_KEYWORDS.has(m)) terms.add(m);
  }

  // 3. Capture Chinese 2..4 char segments / bigrams from Han runs
  for (const run of lowered.match(/[\p{Script=Han}]{2,}/gu) ?? []) {
    if (run.length <= 4 && !STOP_KEYWORDS.has(run)) {
      terms.add(run);
    }
    for (let i = 0; i < run.length - 1; i++) {
      const bg = run.slice(i, i + 2);
      if (!STOP_KEYWORDS.has(bg)) terms.add(bg);
    }
  }

  return [...terms];
}

export function computeTopicRelevance(topicText: string, candidateText: string): number {
  const topicTerms = extractTopicTerms(topicText);
  if (topicTerms.length === 0) return 0;
  const candLower = candidateText.toLowerCase();
  const candTerms = new Set(extractTopicTerms(candidateText));
  if (candTerms.size === 0) return 0;

  const topicGroups = new Set<number>();
  for (const term of topicTerms) {
    const g = STEM_TO_GROUP.get(term);
    if (g !== undefined) topicGroups.add(g);
  }
  const candGroups = new Set<number>();
  for (const term of candTerms) {
    const g = STEM_TO_GROUP.get(term);
    if (g !== undefined) candGroups.add(g);
  }

  let matchedWeight = 0;
  let totalWeight = 0;
  let matchedSpecificGroups = 0;
  let matchedTotalGroups = 0;

  for (const g of topicGroups) {
    if (candGroups.has(g)) {
      matchedTotalGroups += 1;
      if (!GENERIC_STEM_GROUPS.has(g)) matchedSpecificGroups += 1;
    }
  }

  for (const term of topicTerms) {
    const isStem = STEM_TO_GROUP.has(term);
    const weight = isStem ? 2.2 : term.length >= 3 ? 1.5 : 1.0;
    totalWeight += weight;

    if (candTerms.has(term) || candLower.includes(term)) {
      matchedWeight += weight;
    } else if (isStem) {
      const g = STEM_TO_GROUP.get(term)!;
      if (candGroups.has(g)) {
        matchedWeight += weight * 0.9;
      }
    }
  }

  const recall = totalWeight > 0 ? matchedWeight / totalWeight : 0;

  // Also compute reverse coverage for concise candidates (e.g. chart header "交付周期" vs full label "单院私有化上线周期")
  let candMatched = 0;
  let candWeight = 0;
  const topicLower = topicText.toLowerCase();
  const topicTermSet = new Set(topicTerms);
  for (const term of candTerms) {
    const isStem = STEM_TO_GROUP.has(term);
    const w = isStem ? 2.2 : term.length >= 3 ? 1.5 : 1.0;
    candWeight += w;
    if (topicTermSet.has(term) || topicLower.includes(term)) {
      candMatched += w;
    } else if (isStem && topicGroups.has(STEM_TO_GROUP.get(term)!)) {
      candMatched += w * 0.9;
    }
  }
  const precision = candWeight > 0 ? candMatched / candWeight : 0;

  // When topic specifies specific domain facets (e.g. 交付/上线) and candidate hits ONLY a generic facet (e.g. 周期), dampen score
  const topicHasSpecificGroup = [...topicGroups].some((g) => !GENERIC_STEM_GROUPS.has(g));
  if (topicHasSpecificGroup && matchedSpecificGroups === 0 && matchedTotalGroups > 0 && recall < 0.45) {
    return recall * 0.35;
  }

  // Boost concise high-precision matches that share a specific domain stem
  if (matchedSpecificGroups >= 1 && precision >= 0.5) {
    return Math.min(1, Math.max(recall, (recall + precision) / 2));
  }
  return recall;
}

function hasDistinctiveStemOverlap(topicText: string, candidateText: string): boolean {
  const topicTerms = extractTopicTerms(topicText);
  const candLower = candidateText.toLowerCase();
  const candTerms = new Set(extractTopicTerms(candidateText));
  const candGroups = new Set<number>();
  for (const t of candTerms) {
    const g = STEM_TO_GROUP.get(t);
    if (g !== undefined) candGroups.add(g);
  }

  let directMatches = 0;
  for (const t of topicTerms) {
    const g = STEM_TO_GROUP.get(t);
    if (g !== undefined) {
      if ((candTerms.has(t) || candLower.includes(t) || candGroups.has(g)) && !GENERIC_STEM_GROUPS.has(g)) {
        return true;
      }
      if (candTerms.has(t) || candLower.includes(t)) directMatches += 1;
      continue;
    }
    if (candTerms.has(t) || candLower.includes(t)) {
      if (t.length >= 3) return true;
      directMatches += 1;
    }
  }
  return directMatches >= 2;
}

// ── Knowledge-Change Impact Analyzer ──────────────────────────────────────────

interface NormalizedImpactTarget {
  targetKind: 'studio' | 'deck';
  targetId: string;
  targetTitle: string;
  studio?: StudioProjectLike;
  deck?: DeckLike;
}

function isDeckLikeTarget(item: StudioProjectLike | DeckLike): item is DeckLike {
  return 'name' in item && typeof item.name === 'string';
}

function normalizeImpactInputs(targets: FactImpactInput): NormalizedImpactTarget[] {
  if (!Array.isArray(targets)) {
    const out: NormalizedImpactTarget[] = [];
    for (const project of targets.studioProjects ?? []) {
      out.push({ targetKind: 'studio', targetId: project.id, targetTitle: project.title, studio: project });
    }
    for (const deck of targets.decks ?? []) {
      out.push({ targetKind: 'deck', targetId: deck.id, targetTitle: deck.name, deck });
    }
    return out;
  }

  const out: NormalizedImpactTarget[] = [];
  for (const item of targets) {
    if ('kind' in item && item.kind === 'studio') {
      out.push({ targetKind: 'studio', targetId: item.project.id, targetTitle: item.project.title, studio: item.project });
    } else if ('kind' in item && item.kind === 'deck') {
      out.push({ targetKind: 'deck', targetId: item.deck.id, targetTitle: item.deck.name, deck: item.deck });
    } else if (isDeckLikeTarget(item)) {
      out.push({ targetKind: 'deck', targetId: item.id, targetTitle: item.name, deck: item });
    } else {
      out.push({ targetKind: 'studio', targetId: item.id, targetTitle: item.title, studio: item });
    }
  }
  return out;
}

function splitIntoSentences(text: string): string[] {
  return text
    .split(/\n+/)
    .flatMap((line) =>
      line
        .split(/(?<=[。！？；!?])/)
        .map((s) => s.trim())
        .filter(Boolean),
    );
}

function buildSuggestedEditPrompt(
  change: WikiFactChange,
  surface: FactSurface,
  slideIndex: number,
  locale: UiLocale = uiLocale(),
): string {
  const sourceTag = change.sourceName
    ? locale === 'en'
      ? ` (Source: ${change.sourceName}${change.locator ? ` ${change.locator}` : ''})`
      : `（来源：${change.sourceName}${change.locator ? ` ${change.locator}` : ''}）`
    : '';

  if (change.kind === 'removed') {
    if (locale === 'en') {
      return `Slide ${slideIndex} (${surface}) references removed knowledge base fact "${change.label}: ${change.oldValue ?? ''}". Please verify and remove or replace it.`;
    }
    const surfaceLabel = surface === 'script' ? '口播稿' : surface === 'chart' ? '图表数据' : '本页';
    return `${surfaceLabel}涉及已移除的知识库口径「${change.label}：${change.oldValue ?? ''}」，请核实并删除或替换。`;
  }

  const oldVal = change.oldValue ?? '';
  const newVal = change.newValue ?? '';
  if (locale === 'en') {
    const surfaceName = surface === 'script' ? 'speaker script' : surface === 'chart' ? 'chart dataset' : `slide ${slideIndex}`;
    return `Update "${change.label} ${oldVal}" in ${surfaceName} to the latest knowledge base value "${newVal}"${sourceTag}.`;
  }
  const surfacePrefix =
    surface === 'script' ? '将本页口播稿中的' : surface === 'chart' ? '将本页图表中的' : '将本页中的';
  return `${surfacePrefix}「${change.label} ${oldVal}」更新为最新知识库口径「${newVal}」${sourceTag}`;
}

function matchChangeInLines(
  change: WikiFactChange,
  lines: string[],
  slideTitle: string,
): string | null {
  const oldValue = (change.oldValue ?? '').trim();
  if (!oldValue) return null;

  const newValue = (change.newValue ?? '').trim();
  const topicQuery = [change.label, change.scope].filter(Boolean).join(' ');
  const oldQty = parseNormalizedQuantity(oldValue);
  const newQty = newValue ? parseNormalizedQuantity(newValue) : null;

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    if (!line.trim()) continue;
    // Local window captures split KPI cards where label and big number are on adjacent lines
    const prevLine = idx > 0 ? lines[idx - 1] : '';
    const nextLine = idx + 1 < lines.length ? lines[idx + 1] : '';
    const localWindow = [prevLine, line, nextLine].filter(Boolean).join(' ');
    const contextWithTitle = `${slideTitle} ${localWindow}`;

    if (oldQty) {
      const lineQtys = extractQuantities(line);
      if (lineQtys.length === 0) continue;

      const matchedOldQty = lineQtys.find((q) => quantitiesEqual(q, oldQty));
      if (!matchedOldQty) continue;

      // If this line already reflects the new value (and oldValue wasn't also stated as current), skip
      if (newQty && lineQtys.some((q) => quantitiesEqual(q, newQty)) && !quantitiesEqual(oldQty, newQty)) {
        // Still check if the line explicitly quotes oldValue as current; otherwise skip
        continue;
      }

      // Require topic relevance in local window (or strong relevance with slideTitle when line is a short KPI callout)
      const localRel = computeTopicRelevance(topicQuery, localWindow);
      const lineRel = computeTopicRelevance(topicQuery, line);
      const titleRel = computeTopicRelevance(topicQuery, contextWithTitle);
      const isShortCallout = line.trim().length <= 24;

      const hasLocalMatch = (localRel >= 0.25 && hasDistinctiveStemOverlap(topicQuery, localWindow)) || lineRel >= 0.35;
      const hasCalloutTitleMatch = isShortCallout && titleRel >= 0.3 && hasDistinctiveStemOverlap(topicQuery, contextWithTitle);

      if (hasLocalMatch || hasCalloutTitleMatch) {
        const excerpt = line.trim().length <= 16 && prevLine.trim().length <= 36
          ? `${prevLine.trim()}：${line.trim()}`
          : line.trim();
        return excerpt.slice(0, 140);
      }
    } else {
      // Qualitative / non-numeric change
      const normOld = normalizeComparableText(oldValue);
      const normLine = normalizeComparableText(line);
      if (normOld.length < 2 || !normLine.includes(normOld)) continue;
      if (newValue && normLine.includes(normalizeComparableText(newValue))) continue;

      const rel = computeTopicRelevance(topicQuery, contextWithTitle);
      if (rel >= 0.2 || normOld.length >= 4) {
        return line.trim().slice(0, 140);
      }
    }
  }

  return null;
}

export function analyzeFactChangeImpact(
  changes: WikiFactChange[],
  targets: FactImpactInput,
): FactImpactReport {
  const actionableChanges = changes.filter((c) => (c.kind === 'updated' || c.kind === 'removed') && Boolean(c.oldValue?.trim()));
  const normalizedTargets = normalizeImpactInputs(targets);
  const impactedTargets: FactImpactTarget[] = [];
  let totalHits = 0;

  for (const target of normalizedTargets) {
    const hits: FactImpactHit[] = [];
    const seenKeys = new Set<string>();

    const recordHit = (
      change: WikiFactChange,
      slideIndex: number,
      slideId: string | undefined,
      slideTitle: string,
      surface: FactSurface,
      matchedExcerpt: string,
    ) => {
      const dedupeKey = `${change.id}:${slideIndex}:${surface}`;
      if (seenKeys.has(dedupeKey)) return;
      seenKeys.add(dedupeKey);
      hits.push({
        changeId: change.id,
        factLabel: change.label,
        oldValue: change.oldValue ?? '',
        newValue: change.newValue ?? '',
        slideIndex,
        ...(slideId ? { slideId } : {}),
        slideTitle,
        surface,
        matchedExcerpt,
        suggestedEditPrompt: buildSuggestedEditPrompt(change, surface, slideIndex),
      });
    };

    if (target.studio) {
      const outlineById = new Map((target.studio.outline?.slides ?? []).map((s) => [s.id, s]));

      target.studio.slides.forEach((slide, idx) => {
        const slideIndex = idx + 1;
        const slideTitle = slide.title || `P${slideIndex}`;
        const outlineSlide = outlineById.get(slide.id);

        // 1. Slide HTML + title + conclusion
        const rawHtml = slide.sectionHtml || slide.html || '';
        const htmlPlain = extractSlidePlainText(rawHtml);
        const slideLines = [
          slide.title,
          slide.conclusion,
          ...splitIntoSentences(htmlPlain),
          ...(!htmlPlain && outlineSlide?.pointsMarkdown ? splitIntoSentences(outlineSlide.pointsMarkdown) : []),
        ].filter(Boolean);

        // 2. Chart dataset points
        const chartSpec = slide.composition?.spec ?? slide.chartSpec;
        const chartPoints = extractChartDataPoints(chartSpec);
        const chartLines = chartPoints.map((p) => p.text);

        // 3. Script / cards
        const scriptLines = extractScriptSegments(slide.cards, {
          script: slide.script,
          card: slide.card,
          speakerIntent: outlineSlide?.speakerIntent,
        }).flatMap(splitIntoSentences);

        for (const change of actionableChanges) {
          const slideHit = matchChangeInLines(change, slideLines, slideTitle);
          if (slideHit) recordHit(change, slideIndex, slide.id, slideTitle, 'slide', slideHit);

          const chartHit = matchChangeInLines(change, chartLines, slideTitle);
          if (chartHit) recordHit(change, slideIndex, slide.id, slideTitle, 'chart', chartHit);

          const scriptHit = matchChangeInLines(change, scriptLines, slideTitle);
          if (scriptHit) recordHit(change, slideIndex, slide.id, slideTitle, 'script', scriptHit);
        }
      });
    } else if (target.deck) {
      target.deck.slides.forEach((slide, idx) => {
        const slideIndex = slide.index || idx + 1;
        const slideTitle = slide.title || `P${slideIndex}`;

        const slideLines = [
          slide.title,
          ...splitIntoSentences(slide.text || ''),
          ...splitIntoSentences(slide.notes || ''),
        ].filter(Boolean);

        const scriptLines = extractScriptSegments(slide.cards, {
          script: slide.script,
          card: slide.card,
          trimBrief: slide.trim?.brief,
        }).flatMap(splitIntoSentences);

        for (const change of actionableChanges) {
          const slideHit = matchChangeInLines(change, slideLines, slideTitle);
          if (slideHit) recordHit(change, slideIndex, slide.id, slideTitle, 'slide', slideHit);

          const scriptHit = matchChangeInLines(change, scriptLines, slideTitle);
          if (scriptHit) recordHit(change, slideIndex, slide.id, slideTitle, 'script', scriptHit);
        }
      });
    }

    if (hits.length > 0) {
      totalHits += hits.length;
      impactedTargets.push({
        targetKind: target.targetKind,
        targetId: target.targetId,
        targetTitle: target.targetTitle,
        hits,
      });
    }
  }

  return {
    analyzedAt: new Date().toISOString(),
    changes: actionableChanges,
    impactedTargets,
    summary: {
      totalChanges: actionableChanges.length,
      impactedTargetCount: impactedTargets.length,
      totalHits,
    },
  };
}
