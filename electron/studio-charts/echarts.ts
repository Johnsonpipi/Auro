import type * as ECharts from 'echarts';
import { parseFragment, serialize, type DefaultTreeAdapterTypes as Tree } from 'parse5';
import { asNumber, type ResolvedBlock } from './business';
import type { Composition } from './model';

let echartsModule: typeof import('echarts') | null = null;
function getEcharts(): typeof import('echarts') {
  if (!echartsModule) {
    // Lazy-load echarts (~3.76 MB) only when rendering a chart instead of during app startup.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    echartsModule = require('echarts') as typeof import('echarts');
  }
  return echartsModule;
}

export type Plot = Exclude<ResolvedBlock, { kind: 'table' | 'kpi' }>;
export type Size = { width: number; height: number };
export type Palette = { ink: string; muted: string; line: string; background: string; colors: string[]; font: string };

// The original single-series dataset uses the row id as the point-edit target.
export function columnPlot(c: Composition) {
  return { id: c.chartId, kind: 'column' as const, title: c.title, unit: c.unit,
    fields: [{ label: c.title }], growth: undefined, donut: undefined,
    rows: c.points.map(p => ({ ...p, step: undefined, cells: [{ ...p, part: p.id, label: p.label }] })) };
}
type Chart = Plot | ReturnType<typeof columnPlot>;

function options(b: Chart, theme: Palette, outside: Set<string>): ECharts.EChartsOption {
  const { kind, rows, fields } = b;
  const { colors, background, ink, muted, line } = theme;
  const hasHighlight = rows.some(r => r.highlighted);
  const base = { animation: false, color: colors, textStyle: { fontFamily: theme.font, color: ink, fontSize: 24 } };
  if (b.donut) {
    const shares = b.donut.shares;
    return { ...base, series: [{ type: 'pie', minAngle: 0.1, radius: kind === 'pie' ? '74%' : ['46%', '74%'],
      label: { color: ink, fontSize: 24, textBorderWidth: 0, distanceToLabelLine: 10 },
      labelLine: { lineStyle: { width: 2 } },
      data: rows.map((row, i) => ({
        name: row.label, value: row.cells[0].value!,
        label: { opacity: 1, formatter: () => row.label + '  ' + row.cells[0].display + b.unit + '  ' + shares[i].display },
        itemStyle: { opacity: row.cells[0].value === 0 ? 0 : hasHighlight && !row.highlighted ? 0.45 : 1 },
      })),
    }] };
  }

  const horizontal = kind === 'ranking';
  const stacked = kind === 'stacked' || kind === 'percentStacked';
  const waterfall = kind === 'waterfall';
  const trend = kind === 'line';
  const category = { type: 'category' as const, data: rows.map(r => r.label), inverse: horizontal,
    axisTick: { show: false }, axisLine: { lineStyle: { color: muted } },
    axisLabel: { color: ink, margin: 18, fontSize: 24, hideOverlap: true } };
  const value = { type: 'value' as const, splitNumber: 5, splitLine: { lineStyle: { color: line } },
    axisLabel: { color: muted, fontSize: 21, margin: 16, formatter: kind === 'percentStacked' ? '{value}%' : '{value}' } };
  const series: ECharts.SeriesOption[] = [];
  // ECharts' all-sign stacking places each change above the previous balance, including zero crossings.
  if (waterfall) series.push({ type: 'bar', stack: 'balance', stackStrategy: 'all', barMaxWidth: 136,
    silent: true, itemStyle: { color: 'transparent' }, data: rows.map(r => asNumber(r.step!.from)) });
  fields.forEach((field, index) => {
    const data = rows.map(row => {
      const cell = row.cells[index];
      if (cell.value == null) return '-';
      const color = waterfall && row.step!.role === 'delta' ? colors[cell.value < 0 ? 2 : 1] : colors[index];
      const position: 'inside' | 'left' | 'right' | 'bottom' | 'top' = stacked ? 'inside' : horizontal ? cell.value < 0 ? 'left' : 'right' :
        cell.value < 0 && !trend ? 'bottom' : 'top';
      return { name: row.label, value: cell.value,
        itemStyle: { color, opacity: hasHighlight && !row.highlighted ? 0.46 : 1 },
        label: { position, opacity: 1, formatter: () => cell.display, fontWeight: row.highlighted ? 700 : 400 } };
    });
    const labelLayout: ECharts.LabelLayoutOptionCallback = ({ rect, labelRect, dataIndex }) => {
      if (stacked && dataIndex !== undefined && (rect.height < labelRect.height || rect.width < labelRect.width)) {
        outside.add(rows[dataIndex].cells[index].part);
        return { x: rect.x + rect.width + 8, align: 'left', hideOverlap: true };
      }
      return { hideOverlap: true };
    };
    const common = { name: field.label, data, labelLayout,
      label: { show: true, fontSize: 23, color: stacked ? background : ink, distance: 10, textBorderWidth: 0 } };
    if (trend) {
      series.push({ ...common, type: 'line', symbol: 'circle', symbolSize: 15, lineStyle: { width: 5 } });
    } else {
      const g = b.growth;
      series.push({ ...common, type: 'bar', barMaxWidth: horizontal ? 72 : 136,
        ...(stacked && { stack: 'total', barCategoryGap: '40%' }), ...(waterfall && { stack: 'balance', stackStrategy: 'all' as const }),
        ...(g && g.series === index && { markLine: { symbol: ['none', 'arrow'], silent: true,
          label: { show: false }, lineStyle: { type: 'solid' as const, width: 3, color: ink },
          data: [[{ coord: [g.start, rows[g.start].cells[index].value!] },
            { coord: [g.end, rows[g.end].cells[index].value!] }]] } }) });
    }
  });
  return { ...base, grid: { left: horizontal ? 150 : 100, right: horizontal ? 130 : stacked ? 86 : 46,
    top: fields.length > 1 ? 100 : 56, bottom: 72 },
    legend: { show: fields.length > 1, top: 0, itemGap: 36, textStyle: { fontSize: 22, color: ink } },
    xAxis: horizontal ? value : category, yAxis: horizontal ? category : value, series };
}

export function renderPlot(chart: Chart, palette: Palette, size: Size) {
  const echarts = getEcharts();
  const instance = echarts.init(null, null, { renderer: 'svg', ssr: true, ...size });
  try {
    const outside = new Set<string>();
    instance.setOption(options(chart, palette, outside));
    // The SVG renderer tags shapes, but not the text spans on them. Inherit the
    // host's ECharts identity so repeated labels and equal values stay distinct.
    for (const span of instance.getZr().storage.getDisplayList(true)) {
      // markLine indexes its own annotations from zero. It is not a series point.
      const meta = echarts.helper.getECData(span);
      if (meta.dataModel) delete meta.dataIndex;
      if (span.type !== 'tspan') continue;
      const host = span.parent?.__hostTarget;
      if (!host) continue;
      const { dataIndex, seriesIndex } = echarts.helper.getECData(host);
      Object.assign(meta, { dataIndex, seriesIndex });
    }
    return bindSvg(instance.renderToSVGString(), chart, outside, palette.ink);
  } finally {
    instance.dispose();
  }
}

function bindSvg(source: string, chart: Chart, outside: Set<string>, ink: string) {
  const doc = parseFragment(source);
  const svg = doc.childNodes[0] as Tree.Element;
  svg.attrs.push({ name: 'data-echarts', value: chart.kind }, { name: 'style', value: 'display:block;width:100%;height:100%;' });
  function visit(el: Tree.Element) {
    // Static slides have no hover CSS or zoom. All values are inside the automatic axes.
    el.childNodes = el.childNodes.filter(c => !('tagName' in c) || !['style', 'defs'].includes(c.tagName));
    const attr = (name: string) => el.attrs.find(a => a.name === name)?.value;
    const row = attr('ecmeta_data_index');
    const index = Number(attr('ecmeta_series_index')) - (chart.kind === 'waterfall' ? 1 : 0);
    if (row !== undefined && index < 0) el.attrs.push({ name: 'pointer-events', value: 'none' });
    const datum = row !== undefined && (el.tagName === 'text' || attr('ecmeta_ssr_type') === 'chart');
    if (datum && index >= 0) {
      const cell = chart.rows[Number(row)].cells[index];
      // ECharts labelLayout controls position only. Outside labels sit on the page.
      if (el.tagName === 'text' && outside.has(cell.part)) {
        el.attrs = el.attrs.filter(a => a.name !== 'fill');
        el.attrs.push({ name: 'fill', value: ink });
      }
      el.attrs.push({ name: 'data-chart-part', value: cell.part }, { name: 'data-label', value: cell.label });
      if (el.tagName !== 'text' && cell.value !== 0) el.attrs.push({ name: 'data-chart-row', value: cell.part });
    }
    el.attrs = el.attrs.filter(a => !a.name.startsWith('ecmeta_') && !['class', 'clip-path'].includes(a.name));
    for (const child of el.childNodes) if ('tagName' in child) visit(child);
  }
  visit(svg);
  return serialize(doc);
}
