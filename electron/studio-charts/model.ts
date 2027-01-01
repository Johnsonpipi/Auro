import { tr, translateFor, type UiLocale } from '../i18n';
import { chartQuantity } from './units';
import type { PptStyleId } from '../types';

interface Metric {
  op: 'growth';
  dataset: string;
  column: string;
  from: string;
  to: string;
}

export interface Insight {
  id: string;
  kind: 'insight';
  slot: 'left';
  headline: string;
  metric: Metric;
}

export interface Column {
  id: string;
  kind: 'column';
  slot: 'right';
  title: string;
  dataset: string;
  category: string;
  series: [string];
  highlight: { mode: 'max'; column: string } | { mode: 'row'; rowId: string };
}

export type WaterfallRole = 'start' | 'delta' | 'subtotal' | 'total';
export type GrowthSpan = { column: string; from: string; to: string };

export type DataCell =
  | { kind: 'aggregate'; original: string }
  | { kind: 'number'; value: string; original: string; edited?: boolean }
  | { kind: 'text'; value: string; edited?: boolean }
  | { kind: 'missing' };

export interface Dataset {
  source?: { name: string; firstLine: number; lastLine: number; hash: string };
  id: string;
  columns: Array<{ id: string; type: 'text' | 'number'; label: string; unit?: string }>;
  rows: Array<{ id: string; role?: WaterfallRole; cells: Record<string, DataCell> }>;
}

export interface SplitSpec {
  locale?: UiLocale;
  version: 1;
  layout: 'split-4-8';
  datasets: [Dataset];
  blocks: [Insight, Column];
  // Only these explicitly linked captions are regenerated when their endpoints change.
  captions?: { title?: string; conclusion?: string };
}

export type BusinessGrid = 'full' | 'split-8-4' | 'split-6-6' | 'kpi-top' | 'kpi-row' | 'matrix-2x2';
export type ChartKind = 'clustered' | 'stacked' | 'percentStacked' | 'line' | 'ranking' | 'waterfall' | 'donut' | 'pie';
interface DataBlock {
  id: string;
  title: string;
  series: string[];
  highlight?: string;
}
export type BusinessBlock =
  | (DataBlock & { kind: ChartKind; top?: number; growth?: GrowthSpan })
  | (DataBlock & { kind: 'table' })
  | { id: string; title: string; kind: 'kpi'; row: string; column: string; compare?: string };

export interface BusinessSpec {
  locale?: UiLocale;
  version: 1;
  layout: BusinessGrid;
  datasets: [Dataset];
  blocks: BusinessBlock[];
  captions?: { title?: string; conclusion?: string };
}

export type ChartSpec = SplitSpec | BusinessSpec;
export interface ChartPage<S extends ChartSpec = ChartSpec> {
  styleId: PptStyleId;
  themeOverrides?: Record<string, string>;
  slideIndex: number;
  totalSlides: number;
  title: string;
  brandName: string;
  projectName: string;
  chapter: string;
  conclusion: string;
  spec: S;
  revision?: number;
  // Sanitized outer HTML of an existing slide with the managed root replaced by a slot.
  shellHtml?: string;
}

export class ChartError extends Error {
  constructor(readonly code: 'SCHEMA' | 'SOURCE' | 'CAPACITY' | 'SHELL', field: string) {
    super(`${code}: ${field}`);
  }
}

export function checkedText(s: unknown, field: string, maxLength = 120): string {
  if (typeof s !== 'string' || !s.trim() || s.length > maxLength || /[\x00-\x1f]/.test(s)) {
    throw new ChartError('SCHEMA', field);
  }
  return s.trim();
}

export function validateIds(entries: { id: string }[], field: string) {
  const ids = new Set<string>();
  for (const entry of entries) {
    const id = entry?.id;
    if (typeof id !== 'string' || !/^[a-zA-Z][\w-]{0,47}$/.test(id) || ids.has(id)) {
      throw new ChartError('SCHEMA', field);
    }
    ids.add(id);
  }
}

// Six fixed decimal places keep the metric and the value labels on the same rounding basis.
// Only convert to floating point for geometry, after comparing exact values.
export const SCALE = 1_000_000n;
export function decimal(value: string, field: string): bigint {
  if (typeof value !== 'string' || !/^-?\d{1,9}(?:\.\d{1,6})?$/.test(value)) {
    throw new ChartError('SOURCE', field);
  }
  const [whole, fraction = ''] = value.replace(/^-/, '').split('.');
  return (value.startsWith('-') ? -1n : 1n) * (BigInt(whole) * SCALE + BigInt(fraction.padEnd(6, '0')));
}

export function formatDecimal(value: bigint): string {
  const abs = value < 0n ? -value : value;
  const fraction = String(abs % SCALE).padStart(6, '0').replace(/0+$/, '');
  return (value < 0n ? '−' : '') + String(abs / SCALE) + (fraction ? '.' + fraction : '');
}

export function growthLabel(from: bigint, to: bigint): string {
  const diff = to - from;
  const tenths = ((diff < 0n ? -diff : diff) * 1000n + from / 2n) / from;
  const sign = tenths === 0n ? '' : diff < 0n ? '−' : '+';
  return sign + String(tenths / 10n) + (tenths % 10n ? '.' + String(tenths % 10n) : '') + '%';
}

// Values use six decimal places in storage. A displayed percentage is a ratio in the dataset.
export function storedValue(text: string, unit: string) {
  const value = decimal(text, 'value');
  if (unit !== '%') return text;
  if (value % 100n) throw new ChartError('SOURCE', tr('百分比最多支持四位小数'));
  return formatDecimal(value / 100n).replace('−', '-');
}

const ORDERED_CATEGORY_HEADER_RE =
  /(?:时间|日期|年份?|年度|季度?|月份?|周次?|周期|阶段|时期|期次|里程碑|版本|period|date|year|quarter|month|week|stage|phase|time)/i;
const ORDERED_CATEGORY_LABEL_RE =
  /^(?:(?:19|20)\d{2}(?:\s*(?:年|Q[1-4]|[E预估]|[-—–~至]\s*(?:(?:19|20)?\d{2}\s*年?)?)?)?|Q[1-4]|第?[一二三四1-4]季度?|(?:1[0-2]|0?[1-9])月|(?:一|二|三|四|五|六|七|八|九|十|十一|十二)月|\d{1,2}[:：]\d{2}|\d{4}[-/.]\d{1,2}(?:[-/.]\d{1,2})?|第?[一二三四五六七八九十\d]+[期阶段步轮批次]|(?:T\+|Day|Week|Month|Year|Phase|Stage|V)\s*\d+(?:\.\d+)?|期初|期末|基期|本期|上期|同期|去年同期|改造前|改造后|上线前|上线后|当前|目标)$/i;

function isOrderedCategorySeries(categoryHeader: string, labels: string[]): boolean {
  if (labels.length < 2) return true;
  if (ORDERED_CATEGORY_HEADER_RE.test(categoryHeader.trim())) return true;
  const orderedCount = labels.filter((l) => ORDERED_CATEGORY_LABEL_RE.test(l.trim())).length;
  return orderedCount * 5 >= labels.length * 3;
}

export function resolveComposition(spec: SplitSpec) {
  if (spec?.version !== 1 || spec.layout !== 'split-4-8' || !Array.isArray(spec.blocks) ||
      spec.blocks.length !== 2 || !Array.isArray(spec.datasets) || spec.datasets.length !== 1) {
    throw new ChartError('SCHEMA', 'layout');
  }
  const [insight, chart] = spec.blocks;
  if (insight?.kind !== 'insight' || insight.slot !== 'left' || chart?.kind !== 'column' || chart.slot !== 'right' ||
      !Array.isArray(chart.series) || chart.series.length !== 1 || insight.metric?.op !== 'growth') {
    throw new ChartError('SCHEMA', 'blocks');
  }
  const [table] = spec.datasets;
  const metric = insight.metric;
  const series = chart.series[0];
  validateIds(spec.blocks, 'blocks.id');
  validateIds(spec.datasets, 'datasets.id');
  if (metric.dataset !== table.id || chart.dataset !== table.id || metric.column !== series ||
      !Array.isArray(table.columns) || !Array.isArray(table.rows) || !table.rows.length) {
    throw new ChartError('SOURCE', 'dataset');
  }
  if (table.rows.length > 24) throw new ChartError('CAPACITY', 'rows');
  validateIds(table.columns, 'columns.id');
  validateIds(table.rows, 'rows.id');
  const column = table.columns.find(c => c.id === series && c.type === 'number');
  const categoryColumn = table.columns.find(c => c.id === chart.category && c.type === 'text');
  if (!column || !categoryColumn) {
    throw new ChartError('SOURCE', 'columns');
  }
  const unit = column.unit ? checkedText(column.unit, 'unit', 24) : '';
  const percent = unit === '%';
  const data = table.rows.map(({ id, cells }) => {
    const label = cells?.[chart.category];
    const cell = cells?.[series];
    if (label?.kind !== 'text' || cell?.kind !== 'number') throw new ChartError('SOURCE', `rows.${id}`);
    const value = decimal(cell.value, `rows.${id}.${series}`);
    return { id, label: checkedText(label.value, `rows.${id}.label`), value: percent ? value * 100n : value };
  });
  const first = data.find(r => r.id === metric.from);
  const last = data.find(r => r.id === metric.to);
  if (!first || !last) throw new ChartError('SOURCE', 'metric');
  const high = chart.highlight;
  if (high?.mode === 'max' ? high.column !== series :
      high?.mode !== 'row' || !data.some(row => row.id === high.rowId)) {
    throw new ChartError('SOURCE', 'highlight');
  }
  const max = data.reduce((prev, curr) => curr.value > prev ? curr.value : prev, data[0].value);
  const explicitSpan = metric.from !== data[0].id || metric.to !== data.at(-1)!.id;
  const ordered = explicitSpan || isOrderedCategorySeries(categoryColumn.label, data.map(d => d.label));

  const locale = spec.locale ?? 'zh-CN';
  const fmtDisplay = (value: bigint) => chartQuantity(formatDecimal(value), unit, locale, true);
  let period = translateFor(locale, '{0} 至 {1}', first.label, last.label);
  let endpoints = (first === last ? [first] : [first, last]).map(p => ({
    label: p.label, display: fmtDisplay(p.value),
  }));
  let metricLabel = percent ? translateFor(locale, '变化（百分点）') : first.value > 0n ? translateFor(locale, '区间增幅') : translateFor(locale, '区间变化') + (unit ? translateFor(locale, '（{0}）', unit) : '');
  let metricValue = !percent && first.value > 0n ? growthLabel(first.value, last.value) : formatDecimal(last.value - first.value);

  if (!ordered) {
    const ranked = [...data].sort((a, b) => (b.value > a.value ? 1 : b.value < a.value ? -1 : 0));
    const leader = ranked[0];
    const runnerUp = ranked[1];
    const sum = data.reduce((acc, p) => acc + p.value, 0n);
    const allNonNeg = data.every(p => p.value >= 0n);
    const isShareComposition = percent && allNonNeg && sum >= 95n * SCALE && sum <= 105n * SCALE;
    period = leader.label;
    if (isShareComposition) {
      metricLabel = translateFor(locale, '最高占比');
      metricValue = formatDecimal(leader.value) + '%';
      endpoints = (runnerUp ? [leader, runnerUp] : [leader]).map(p => ({
        label: p.label, display: fmtDisplay(p.value),
      }));
    } else if (percent) {
      metricLabel = translateFor(locale, '最高项');
      metricValue = formatDecimal(leader.value) + '%';
      endpoints = (runnerUp ? [leader, runnerUp] : [leader]).map(p => ({
        label: p.label, display: fmtDisplay(p.value),
      }));
    } else if (allNonNeg && sum > 0n && data.length > 1) {
      const tenths = (leader.value * 1000n + sum / 2n) / sum;
      metricLabel = translateFor(locale, '最高项占比');
      metricValue = String(tenths / 10n) + (tenths % 10n ? '.' + String(tenths % 10n) : '') + '%';
      endpoints = [
        { label: leader.label, display: fmtDisplay(leader.value) },
        { label: translateFor(locale, '合计'), display: fmtDisplay(sum) },
      ];
    } else {
      metricLabel = translateFor(locale, '最高项') + (unit ? translateFor(locale, '（{0}）', unit) : '');
      metricValue = formatDecimal(leader.value);
      endpoints = (runnerUp ? [leader, runnerUp] : [leader]).map(p => ({
        label: p.label, display: fmtDisplay(p.value),
      }));
    }
  }

  return {
    insightId: insight.id,
    chartId: chart.id,
    datasetId: table.id,
    columnId: series,
    headline: checkedText(insight.headline, 'headline'),
    title: checkedText(chart.title, 'title'),
    unit,
    period,
    captionValues: { from: formatDecimal(first.value), to: formatDecimal(last.value), delta: formatDecimal(last.value - first.value) },
    endpoints,
    metricLabel,
    metricValue,
    points: data.map(({ id, label, value }) => ({
      id, label, value: Number(value) / Number(SCALE), display: formatDecimal(value),
      highlighted: high.mode === 'max' ? value === max : high.rowId === id,
    })),
  };
}

export type Composition = ReturnType<typeof resolveComposition>;
