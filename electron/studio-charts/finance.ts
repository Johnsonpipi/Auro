import { tr, translateFor, type UiLocale } from '../i18n';
import {
  decimal, formatDecimal, growthLabel, ChartError, type Dataset, type GrowthSpan, type WaterfallRole,
} from './model';
import { chartQuantity } from './units';

export const stepNames = {
  start: '起点',
  delta: '变动',
  subtotal: '小计',
  total: '总计',
} as const;

export function stepRole(name: string, explicit: boolean): WaterfallRole {
  const s = name.trim().toLowerCase();
  if (/^(start|起点|起始|初始|期初|年初|上期|基期)/.test(s)) return 'start';
  if (/^(subtotal|小计|阶段合计)/.test(s)) return 'subtotal';
  if (/^(total|合计|总计|期末|年末|终点|最终)/.test(s)) return 'total';
  if (!explicit || /^(delta|变动|变化|增减|增加|减少|增量|减量)$/.test(s)) return 'delta';
  throw new ChartError('SOURCE', (tr('未知瀑布图类型') + ' ') + name + tr('，请使用 start、delta、subtotal 或 total'));
}

// Totals are assertions on import. Once checked, only the original source text is
// retained for audit. All renderers, captions and edits use the same running balance.
export function waterfallSteps(dataset: Dataset) {
  const { rows, columns } = dataset;
  if (columns.length !== 2 || columns[1].unit === '%') throw new ChartError('SOURCE', tr('瀑布图需要一个可累加的金额或数量列'));
  if (rows[0].role !== 'start' || rows.at(-1)!.role !== 'total' || !rows.some(r => r.role === 'delta')) {
    throw new ChartError('SOURCE', tr('瀑布图需要期初、变动和期末，请在类型列标明步骤'));
  }
  let balance = 0n;
  return rows.map(({ role, cells, id }, i) => {
    const cell = cells[columns[1].id];
    const label = cells.category.kind === 'text' ? cells.category.value : id;
    const path = label + ' · ' + columns[1].label;
    const from = role === 'delta' ? balance : 0n;
    if (role === 'subtotal' || role === 'total') {
      if (role === 'total' && i !== rows.length - 1) throw new ChartError('SOURCE', tr('总计只能放在最后一行'));
      if (cell.kind === 'number' && decimal(cell.value, path) !== balance) {
        throw new ChartError('SOURCE', label + (' ' + tr('与累计值不符，应为') + ' ') + formatDecimal(balance) + columns[1].unit);
      }
    } else {
      if (role !== 'delta' && !(role === 'start' && i === 0)) throw new ChartError('SOURCE', label + (' ' + tr('的步骤顺序不正确')));
      if (cell.kind !== 'number') throw new ChartError('SOURCE', path + (' ' + tr('缺少数值')));
      balance += decimal(cell.value, path);
    }
    return { role, from, to: balance, amount: balance - from };
  });
}

export function growthAnnotation(span: GrowthSpan, rows: { id: string; label: string; cells: { amount: bigint | null }[] }[],
  fields: Dataset['columns'], locale: UiLocale = 'zh-CN') {
  const start = rows.findIndex(r => r.id === span.from);
  const end = rows.findIndex(r => r.id === span.to);
  const series = fields.findIndex(f => f.id === span.column);
  if (start < 0 || end <= start || series < 0) throw new ChartError('SOURCE', tr('增长标注需要同一系列中按顺序排列的两个数据点'));
  const a = rows[start].cells[series].amount!, b = rows[end].cells[series].amount!;
  const unit = fields[series].unit!;
  const rate = unit !== '%' && a > 0n;
  const value = rate ? growthLabel(a, b) : (b > a ? '+' : '') + formatDecimal(b - a);
  const suffix = rate ? '' : unit === '%' ? ' ' + translateFor(locale, '个百分点') : ' ' + unit;
  const period = rows[start].label + ' → ' + rows[end].label;
  const prefixCurrency = locale === 'en' && !rate && /^[$¥￥€£]$/.test(unit);
  const formattedDelta = prefixCurrency
    ? (b > a ? '+' : '') + chartQuantity(formatDecimal(b - a), unit, locale)
    : value + suffix;
  const label = (fields.length > 1 ? fields[series].label + ' · ' : '') + period +
    (rate ? '  ' : '  ' + translateFor(locale, unit === '%' ? '变化' : '净变化') + ' ') + formattedDelta;
  return { ...span, start, end, series, value, suffix, label };
}
