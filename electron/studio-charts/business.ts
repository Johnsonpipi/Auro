import { tr, translateFor, type UiLocale } from '../i18n';
import {
  checkedText, decimal, formatDecimal, growthLabel, ChartError, SCALE, validateIds,
  type BusinessBlock, type BusinessSpec, type Dataset,
} from './model';

import { growthAnnotation, stepNames, waterfallSteps } from './finance';
import { chartQuantity } from './units';

export const blockNames = {
  pie: '饼图',
  waterfall: '瀑布图',
  donut: '环形占比图',
  insight: '结论卡',
  column: '柱状图',
  clustered: '簇状柱状图',
  stacked: '堆叠柱状图',
  percentStacked: '百分比堆叠柱状图',
  line: '折线图',
  ranking: '排名条形图',
  table: '商业表格',
  kpi: '指标卡',
} as const;

type Row = Dataset['rows'][number];
type Field = Dataset['columns'][number];
export const partId = (row: string, column: string) => row + '_' + column;

function read(row: Row, field: Field) {
  const cell = row.cells[field.id];
  const path = row.id + '.' + field.id;
  if (cell?.kind === 'missing') return { display: '—', amount: null };
  if (field.type === 'text' && cell?.kind === 'text') return { display: checkedText(cell.value, path), amount: null };
  if (field.type !== 'number' || cell?.kind !== 'number') throw new ChartError('SOURCE', path);
  const amount = decimal(cell.value, path) * (field.unit === '%' ? 100n : 1n);
  return { display: formatDecimal(amount), amount };
}

export function businessRows(dataset: Dataset) {
  const [category, ...fields] = dataset.columns;
  if (category.type !== 'text' || !fields.length || !dataset.rows.length) throw new ChartError('SOURCE', tr('缺少类别或数据列'));
  validateIds(dataset.columns, 'columns');
  validateIds(dataset.rows, 'rows');
  const labels = new Set<string>();
  const steps = dataset.rows[0].role ? waterfallSteps(dataset) : undefined;
  return dataset.rows.map((row, i) => {
    const step = steps?.[i];
    const label = read(row, category).display;
    if (label === '—' || labels.has(label)) throw new ChartError('SOURCE', tr('类别缺失或重复：') + label);
    labels.add(label);
    const cells = fields.map(field => ({
      ...(step ? { amount: step.amount, display: formatDecimal(step.amount) } : read(row, field)),
      field, rowId: row.id, part: partId(row.id, field.id),
      label: label + ' · ' + field.label,
    }));
    return { id: row.id, label, cells, step };
  });
}

export type BusinessRow = ReturnType<typeof businessRows>[number];
export type BusinessCell = BusinessRow['cells'][number];
export const asNumber = (value: bigint) => Number(value) / Number(SCALE);

// Allocate the final display units to the largest remainders, breaking ties in source order.
// Ring legends have room for up to four decimals when tenths would hide small categories.
function shares(values: bigint[], category: string, maxScale = 10n) {
  const total = values.reduce((sum, n) => sum + n, 0n);
  if (values.some(n => n < 0n) || !total) throw new ChartError('SOURCE', category + (' ' + tr('的占比要求非负数且合计大于零')));
  let scale = 10n;
  while (scale < maxScale && values.some(n => n > 0n && n * 100n * scale < total)) scale *= 10n;
  const target = 100n * scale;
  const parts = values.map(n => n * target / total);
  const order = values.map((n, i) => ({ i, rem: n * target % total })).sort((a, b) => Number(b.rem - a.rem));
  const rest = Number(target - parts.reduce((a, b) => a + b));
  for (const { i } of order.slice(0, rest)) parts[i]++;
  return values.map((n, i) => {
    return { value: Number(n) / Number(total) * 100, display: Number(parts[i]) / Number(scale) + '%' };
  });
}

function resolveBlock(block: BusinessBlock, rows: BusinessRow[], dataset: Dataset, locale: UiLocale) {
  const { id, kind } = block;
  const title = checkedText(block.title, id + '.title', 60);
  if (kind === 'kpi') {
    const get = (row: string) => {
      const cell = rows.find(r => r.id === row)?.cells.find(c => c.field.id === block.column);
      if (cell?.amount == null) throw new ChartError('SOURCE', id + (' ' + tr('缺少指标数值')));
      return { ...cell, amount: cell.amount };
    };
    const current = get(block.row);
    const prior = block.compare && get(block.compare);
    const unit = current.field.unit ?? '';
    let detail = rows.find(r => r.id === block.row)!.label;
    if (prior) {
      const diff = current.amount - prior.amount;
      const delta = (diff > 0n ? '+' : '') + formatDecimal(diff);
      const change = unit !== '%' && prior.amount > 0n ? growthLabel(prior.amount, current.amount) :
        unit === '%' ? delta + ' ' + translateFor(locale, '个百分点') : chartQuantity(delta, unit, locale);
      detail += ' ' + translateFor(locale, '较') + ' ' + rows.find(r => r.id === block.compare)!.label + '  ' + change;
    } else if (title === detail) detail = current.field.label;
    return { id, kind, title, current, detail, unit };
  }
  const fields = block.series.map(col => {
    const field = dataset.columns.slice(1).find(c => c.id === col);
    if (!field) throw new ChartError('SOURCE', id + '.' + col);
    return field;
  });
  if (!fields.length || new Set(block.series).size !== fields.length || !Object.hasOwn(blockNames, kind)) {
    throw new ChartError('SCHEMA', id + '.series');
  }
  const body = rows.map(r => ({ ...r, highlighted: block.highlight === r.id,
    cells: fields.map(f => r.cells.find(c => c.field.id === f.id)!) }));
  if (block.highlight && !body.some(r => r.highlighted)) throw new ChartError('SOURCE', id + '.highlight');
  if (kind === 'table') {
    return { id, kind, title, rows: body, category: dataset.columns[0].label, fields };
  }
  const unit = fields[0].unit;
  if (fields.some(f => f.type !== 'number' || f.unit !== unit) || !unit) throw new ChartError('SOURCE', tr('同轴系列必须使用相同的数值单位'));
  if (fields.length > 4) throw new ChartError('CAPACITY', tr('单图最多 4 个系列，请拆分本页'));
  if (kind === 'waterfall' && !body[0].step) throw new ChartError('SOURCE', tr('瀑布图缺少步骤类型'));
  if ((kind === 'donut' || kind === 'pie') && fields.length !== 1) throw new ChartError('SOURCE', tr('饼图或环形图需要一列同口径数值'));
  if (kind === 'ranking' && fields.length !== 1) throw new ChartError('SOURCE', tr('排名需要指定一个排序列'));
  if (kind === 'stacked' || kind === 'percentStacked') {
    if (fields.length < 2) throw new ChartError('SOURCE', tr('堆叠图至少需要两个系列'));
  }
  const points = body.map(row => {
    if (kind !== 'line' && row.cells.some(c => c.amount === null)) throw new ChartError('SOURCE', row.label + (' ' + tr('缺少数值')));
    const ratios = kind === 'percentStacked' ? shares(row.cells.map(c => c.amount!), row.label) : undefined;
    return { ...row, cells: row.cells.map((c, i) => ({ ...c,
      value: c.amount === null ? null : asNumber(c.amount), ...(ratios && { sourceDisplay: c.display, ...ratios[i] }) })) };
  });
  if (kind === 'line' && fields.some((_, i) => points.every(p => p.cells[i].value === null))) {
    throw new ChartError('SOURCE', tr('折线系列缺少有效数值'));
  }
  if (kind === 'ranking') {
    points.sort((a, b) => Number(b.cells[0].amount! - a.cells[0].amount!));
    if (block.top !== undefined) {
      if (!Number.isInteger(block.top) || block.top < 1) throw new ChartError('SOURCE', 'Top N');
      points.splice(block.top);
    }
  }
  const growth = kind === 'clustered' && block.growth ? growthAnnotation(block.growth, points, fields, locale) : undefined;
  const values = (kind === 'donut' || kind === 'pie') ? points.map(r => r.cells[0].amount!) : undefined;
  const donut = values && { shares: shares(values, title, 10000n), total: formatDecimal(values.reduce((a, b) => a + b)) };
  return { id, kind, title, fields, rows: points, unit: kind === 'percentStacked' ? '%' : unit, top: block.top, growth, donut };
}

export function resolveBusiness(spec: BusinessSpec) {
  const { blocks, layout } = spec;
  const cards = blocks.filter(b => b.kind === 'kpi').length;
  const valid = layout === 'full' ? blocks.length === 1 :
    layout === 'split-8-4' ? blocks.length === 2 && cards === 1 && blocks[1].kind === 'kpi' :
    layout === 'split-6-6' ? blocks.length === 2 :
    layout === 'kpi-row' ? blocks.length === 3 && cards === 3 :
    layout === 'kpi-top' ? cards >= 2 && cards <= 4 && blocks.length === cards + 1 && blocks[cards].kind !== 'kpi' :
    layout === 'matrix-2x2' && blocks.length === 4;
  if (spec.version !== 1 || !valid || spec.datasets.length !== 1) throw new ChartError('SCHEMA', 'layout');
  validateIds(blocks, 'blocks.id');
  validateIds(spec.datasets, 'datasets.id');
  const dataset = spec.datasets[0];
  for (const field of dataset.columns) {
    checkedText(field.label, 'column.label');
    if (field.unit) checkedText(field.unit, 'unit', 24);
  }
  const rows = businessRows(dataset);
  const locale = spec.locale ?? 'zh-CN';
  return { locale, layout, rows, blocks: blocks.map(b => resolveBlock(b, rows, dataset, locale)) };
}

export type BusinessData = ReturnType<typeof resolveBusiness>;
export type ResolvedBlock = BusinessData['blocks'][number];

// The approved headline and conclusion can bind to both input cells and calculated figures.
export function businessFigures(data: BusinessData) {
  const figures = data.rows.flatMap(row => row.cells.map(c => ({ id: c.part, display: c.display, unit: c.field.unit })));
  for (const b of data.blocks) {
    if (b.kind === 'kpi' || b.kind === 'table') continue;
    if (b.donut) {
      figures.push({ id: b.id + '_total', display: b.donut.total, unit: b.unit });
      b.donut.shares.forEach((s, i) => figures.push({
        id: b.id + '_share_' + b.rows[i].id, display: s.display.slice(0, -1), unit: '%',
      }));
    }
    if (b.growth) {
      const { value, suffix } = b.growth;
      figures.push({ id: b.id + '_growth', display: value.replace(/^\+|%$/g, ''), unit: suffix.trim() || '%' });
    }
  }
  return figures;
}

export function businessLines(data: BusinessData) {
  return data.blocks.flatMap(b => {
    if (b.kind === 'kpi') return [b.title + ' ' + chartQuantity(b.current.display, b.unit, data.locale) + ' ' + b.detail];
    const chart = b.kind === 'table' ? undefined : b;
    const lines = [b.title];
    if (chart?.growth) lines.push(chart.growth.label);
    if (chart?.donut) lines.push(translateFor(data.locale, '合计') + ' ' + chartQuantity(chart.donut.total, chart.unit, data.locale));
    b.rows.forEach((r, i) => {
      const parts = [r.label];
      if (r.step) parts.push(translateFor(data.locale, stepNames[r.step.role]));
      for (const c of r.cells) {
        const unit = b.kind === 'percentStacked' || c.display === '—' ? '' : c.field.unit;
        parts.push(c.field.label + ' ' + chartQuantity(c.display, unit, data.locale));
      }
      if (chart?.donut) parts.push(translateFor(data.locale, '占比') + ' ' + chart.donut.shares[i].display);
      lines.push(parts.join('  '));
    });
    return lines;
  });
}
