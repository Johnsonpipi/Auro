import { tr, translateFor, type UiLocale } from '../i18n';
import { currencyUnit, unitPattern, normalizeUnit } from './units';
import { deckTextLanguage, getStyleDocs, isAutoLayout } from '../ppt-styles';
import type { StudioOutlineSlide, StudioProject, StudioSlide } from '../types';
import { decimal, formatDecimal, storedValue, type BusinessBlock, type BusinessSpec, type ChartKind, type DataCell, type Dataset } from './model';
import { stepRole, waterfallSteps } from './finance';
import { resolveBusiness } from './business';
import { digest } from './snapshot';

export type SlideRoute =
  | { kind: 'column'; dataset: Dataset; revision: number }
  | { kind: 'business'; spec: BusinessSpec; revision: number }
  | { kind: 'missing'; error: string; recall?: true }
  | undefined;

type Table = { fields: string[]; rows: { values: string[]; line: number; role?: ReturnType<typeof stepRole> }[]; header: number };
const chart = /柱状图|柱形图|柱图|column chart/i;
const numberUnit = new RegExp(String.raw`^([+−-]?\d+(?:\.\d+)?)\s*(${unitPattern})?$`);
const entryPattern = new RegExp(String.raw`^(?:[^：:]+[：:]\s*)?([^：:=\s]{1,16}?)\s*(?:[：:=为]\s*|\s+)([+−-]?\d+(?:\.\d+)?\s*(?:${unitPattern})?|—|-|N\/A|缺失|暂无|待补|【待补(?:充)?[^】]*】|)$`, 'i');
const missing = /^(?:—|–|-|N\/A|缺失|暂无|待补|【待补(?:充)?[^】]*】|)$/i;
const clean = (s: string) => s.trim().replace(/^"(.*)"$/, '$1').replaceAll('**', '');
const knownUnitBase = String.raw`(?:[%％‰]|pct|bps|百分点|亿美元|万美元|美元|亿元|万元|千元|百元|元|人民币|港币|欧元|日元|RMB|USD|EUR|CNY|HKD|[$¥￥€£]|(?:[亿万千])?(?:人次|台|人|户|家|单|件|次|个|条|项|套|辆|张|座|支|片|颗|吨|亩|斤|席|名|款|笔|例|份|股|票|批|轮)|亿|万|倍|分|星|级|点|折|米|升|克|度|公里|公斤|厘米|毫米|平方米|立方米|千瓦时|千瓦|兆瓦|小时|分钟|秒|天|日|周|月|年|(?:[GMKT]B|KB|B)\/s|Gbps|Mbps|Kbps|QPS|TPS|RPM|FPS|TFLOPS|FLOPS|TOPS|PB|TB|GB|MB|KB|GHz|MHz|kHz|Hz|kWh|mWh|MW|kW|mV|mA|ms|μs|µs|ns|min|hrs?|km²|km|cm|mm|μm|µm|nm|㎡|m²|m³|kg|mg|mL|℃|°C|°|dB|px|s)`;
const knownUnitToken = String.raw`(?:${currencyUnit}|${knownUnitBase}|users|orders|customers|units|tickets|visits|hours|days|shares)(?:\/(?:人|台|件|次|年|月|日|天|小时|秒|席|家|户|s|h))?`;
const unitLabel = String.raw`(?:单位[：:为]?|\b(?:[Uu]nits?|UNITS?)\s*[:：])`;
const headerUnit = String.raw`(?:${unitLabel}\s*(${unitPattern})|(${knownUnitToken})(?:\s*[·•,，;；、\s][^）)]*)?)`;
const strictParenUnit = new RegExp(String.raw`[（(]\s*${headerUnit}\s*[）)]`);
const strictTrailUnit = new RegExp(String.raw`(?:[（(/]\s*${headerUnit}|${unitLabel}\s*(${unitPattern}))\s*[）)]?$`);
const annotationHeader = /(?:备注|说明|来源|属性|口径|注释|notes?|remarks?|source|comment)/i;
const seriesKeyword = /(?<!占|占总|较|人均)(收入|营收|销量|销售额|毛利|利润|投入|费用|成本|订单量|转化率|访问量|\b(?:revenue|sales|profit|orders|costs?|conversion rate|traffic)\b)/i;
const unitHint = new RegExp(String.raw`${unitLabel}\s*(${unitPattern})(?=[，。；\s）),;.]|$)`);
const growthRequest = /跨柱|增长箭头|增幅箭头|(?:增长|增幅|增速|变化)(?:率)?标注|标(?:注|明|出|示).{0,24}(?:增幅|增长|变化率)|growth arrow/i;
const quarter = /^(Q[1-4]|第?[一二三四1-4]季度)$/i;

function tables(lines: string[], allowText: boolean): Table[] {
  const result: Table[] = [];
  for (let i = 0; i < lines.length; i++) {
    const sep = ['|', '\t', ','].find(s => lines[i].includes(s));
    if (!sep) continue;
    const parts = (s: string) => (sep === '|' ? s.trim().replace(/^\||\|$/g, '') : s).split(sep).map(clean);
    const fields = parts(lines[i]);
    const rows: Table['rows'] = [];
    const header = i;
    while (i + 1 < lines.length && lines[i + 1].includes(sep)) {
      const values = parts(lines[++i]);
      if (values.every(c => /^:?-+:?$/.test(c))) continue;
      rows.push({ values, line: i });
    }
    if (fields.some(f => !f) || numberUnit.test(fields[1]) || !rows.length ||
        !rows.every(r => r.values.length === fields.length)) continue;
    if (allowText || rows.some(r => r.values.slice(1).some(v => numberUnit.test(v)))) result.push({ fields, rows, header });
  }
  return result;
}

function inferSeriesLabel(title: string, visual: string, pointsMarkdown: string, locale: UiLocale): string {
  const stripParens = (s: string) => s.replace(/[（(][^）)]*[）)]/g, '');
  const fromHeader = (stripParens(title) + '\n' + stripParens(visual)).match(seriesKeyword)?.[1];
  if (fromHeader) return fromHeader;
  // Only inspect leading metric labels before a colon, never ratio prose like "占营收24.2%".
  for (const rawLine of pointsMarkdown.split(/\r?\n/)) {
    const cleaned = stripParens(clean(rawLine).replace(/^[-*•]\s+/, ''));
    const colonIdx = cleaned.search(/[：:]/);
    if (colonIdx <= 0) continue;
    const hit = cleaned.slice(0, colonIdx).match(seriesKeyword)?.[1];
    if (hit) return hit;
  }
  return translateFor(locale, '数值');
}

function keyValues(lines: string[], series: string, locale: UiLocale, kind?: Kind, strictCoverage = false): Table[] {
  const rows: Table['rows'] = [];
  const matchedLines = new Set<number>();
  for (const [line, text] of lines.entries()) {
    for (const item of text.split(/[，,、；;]/)) {
      const entry = clean(item).replace(/^[-*]\s+/, '').replace(/[。.]$/, '');
      const hit = entry.match(entryPattern);
      if (hit) {
        rows.push({ values: [hit[1], hit[2]], line });
        matchedLines.add(line);
      }
    }
  }
  if (rows.length < (kind === 'kpi' || kind === 'donut' || kind === 'pie' ? 1 : 2)) return [];
  if (strictCoverage) {
    const numericLines = lines.filter(l => /\d/.test(l) && !/^\s*(?:单位|来源|口径|注)[：:]/.test(clean(l))).length;
    if (numericLines >= 2 && (numericLines - matchedLines.size) / numericLines > 0.4) return [];
  }
  return [{ fields: [rows.every(r => quarter.test(r.values[0])) ? translateFor(locale, '季度') : translateFor(locale, '类别'), series], rows, header: rows[0].line }];
}

function valueInUnit(hit: RegExpMatchArray, unit: string, where: string) {
  let value = hit[1].replace(/^\+/, '').replace('−', '-');
  const actual = hit[2] || unit;
  if (actual !== unit) {
    if (![actual, unit].every(u => u === '元' || u === '万元')) throw new Error(tr('{0}单位与{1}不一致。', where, unit));
    const amount = decimal(value, where);
    if (actual === '元' && amount % 10000n) throw new Error(tr('{0}换算万元会丢失精度。', where));
    value = formatDecimal(actual === '元' ? amount / 10000n : amount * 10000n).replace('−', '-');
  }
  return storedValue(value, unit);
}

function bridgeTable(table: Table, locale: UiLocale): Table {
  const type = table.fields.findIndex(f => /^(类型|步骤类型|角色|type|role)$/i.test(f));
  const withoutRole = (values: string[]) => values.filter((_, i) => i !== type);
  const fields = withoutRole(table.fields);
  if (fields.length !== 2) throw new Error(tr('瀑布图只需要项目、类型和数值列。'));
  const rows = table.rows.map(r => {
    const values = withoutRole(r.values);
    return { line: r.line, values, role: stepRole(type < 0 ? values[0] : r.values[type], type >= 0) };
  });
  if (rows.at(-1)!.role !== 'total') rows.push({ role: 'total', values: [translateFor(locale, '总计'), ''], line: rows.at(-1)!.line });
  return { ...table, fields, rows };
}

function extractHeaderUnit(header: string, locale: UiLocale = 'zh-CN'): { unit: string; cleanLabel: string } {
  const m = header.match(strictTrailUnit) || header.match(strictParenUnit);
  if (!m) return { unit: '', cleanLabel: header.trim() || translateFor(locale, '数值') };
  const rawUnit = m[1] || m[2] || m[3] || '';
  const idx = m.index ?? 0;
  const cleanLabel = (header.slice(0, idx) + header.slice(idx + m[0].length)).trim() || translateFor(locale, '数值');
  return { unit: normalizeUnit(rawUnit), cleanLabel };
}

function stripTrailingAnnotationColumns(table: Table): Table {
  let end = table.fields.length;
  while (end > 2) {
    const idx = end - 1;
    const header = table.fields[idx];
    if (!annotationHeader.test(header) || extractHeaderUnit(header).unit) break;
    const hasNumericCell = table.rows.some(r => numberUnit.test(normalizeUnit(r.values[idx])));
    if (hasNumericCell) break;
    end -= 1;
  }
  if (end === table.fields.length) return table;
  return {
    ...table,
    fields: table.fields.slice(0, end),
    rows: table.rows.map(r => ({ ...r, values: r.values.slice(0, end) })),
  };
}

function bind(table: Table, name: string, lines: string[], hint: string, locale: UiLocale, kind?: Kind, sourceLabel = name): Dataset {
  if (kind !== 'table') table = stripTrailingAnnotationColumns(table);
  if (kind === 'waterfall') table = bridgeTable(table, locale);
  // A list of independent indicators may mix currency, counts and percentages. Each
  // indicator gets its own unit-bearing column instead of sharing a chart axis.
  if (kind === 'kpi' && table.fields.length === 2 &&
      new Set(table.rows.map(r => r.values[1].match(numberUnit)?.[2]).filter(Boolean)).size > 1) {
    table = { header: table.header, fields: [translateFor(locale, '周期'), ...table.rows.map(r => r.values[0])],
      rows: [{ values: [translateFor(locale, '本期'), ...table.rows.map(r => r.values[1])], line: table.rows.at(-1)!.line }] };
  }
  const { fields, header } = table;
  const lastLine = table.rows.reduce((end, row) => Math.max(end, row.line + 1), header + 1);
  const col0Unit = extractHeaderUnit(fields[0], locale).unit;
  const dataset: Dataset = { id: 't1', source: { name, firstLine: header + 1, lastLine, hash: digest(lines.slice(header, lastLine)) },
    columns: [{ id: 'category', type: 'text', label: fields[0] }],
    rows: table.rows.map(({ values, role }, i) => ({ id: 'r' + (i + 1), ...(role && { role }), cells: { category: { kind: 'text', value: values[0] } } })) };
  const categories = table.rows.map(r => r.values[0]);
  if (categories.includes('') || new Set(categories).size !== categories.length) throw new Error(tr('{0}有空白或重复类别，请确认数据口径。', sourceLabel));
  if (new Set(fields).size !== fields.length) throw new Error(tr('{0}有重复列名，请明确字段。', sourceLabel));
  for (let j = 1; j < fields.length; j++) {
    const id = j === 1 ? 'value' : 'value' + j;
    const { unit: explicitUnit, cleanLabel: label } = extractHeaderUnit(fields[j], locale);
    const hits = table.rows.map(r => normalizeUnit(r.values[j]).match(numberUnit));
    const numeric = hits.some(Boolean) || (Boolean(explicitUnit) && table.rows.every(r => missing.test(r.values[j])));
    const unit = normalizeUnit(explicitUnit || hint || hits.find(v => v?.[2])?.[2] || col0Unit || '');
    if (kind !== 'table' && (!unit || !numeric)) throw new Error(label + (' ' + tr('缺少数值或单位，请在列名或数值中标注。')));
    dataset.columns.push(numeric ? { id, type: 'number', label, unit } : { id, type: 'text', label });
    table.rows.forEach(({ values, line }, i) => {
      const raw = values[j], hit = hits[i];
      const where = tr('{0} 第 {1} 行（{2} · {3}）', sourceLabel, line + 1, values[0], label);
      let cell: DataCell;
      if (missing.test(raw)) cell = { kind: 'missing' };
      else if (!numeric) cell = { kind: 'text', value: raw };
      else if (hit) cell = { kind: 'number', original: raw, value: valueInUnit(hit, unit, where) };
      else throw new Error(tr('{0}缺少有效数值。', where));
      dataset.rows[i].cells[id] = cell;
    });
  }
  if (kind === 'waterfall') {
    waterfallSteps(dataset);
    for (const row of dataset.rows) {
      if (row.role !== 'subtotal' && row.role !== 'total') continue;
      const cell = row.cells.value;
      row.cells.value = { kind: 'aggregate', original: cell.kind === 'number' ? cell.original : '' };
    }
  }
  return dataset;
}

type Kind = ChartKind | 'table' | 'kpi';
function intentKind(text: string): Kind | undefined {
  if (/瀑布图|桥接图|waterfall/i.test(text)) return 'waterfall';
  if (/饼图|饼状图|pie chart/i.test(text)) return 'pie';
  if (/环形.{0,10}图|圆环图|环图|甜甜圈图|doughnut|donut/i.test(text)) return 'donut';
  if (/堆叠|堆积|stacked/i.test(text)) return /百分比|100[%％]|占比|percent/i.test(text) ? 'percentStacked' : 'stacked';
  if (/折线|line chart/i.test(text)) return 'line';
  if (/排名|排行|条形图|横向条|bar chart|top\s*\d/i.test(text)) return 'ranking';
  if (/表格|数据表|对照表|对比表|明细表|预算表|商业表|table\b/i.test(text)) return 'table';
  if (/分组柱|簇状|[双多]系列|clustered/i.test(text)) return 'clustered';
  if (chart.test(text) || growthRequest.test(text)) return 'clustered';
  if (/KPI|指标卡|指标概览/i.test(text)) return 'kpi';
}

function growthSpan(dataset: Dataset, intent: string) {
  const labels = dataset.rows.map(row => {
    const category = row.cells.category;
    return { id: row.id, label: category.kind === 'text' ? category.value : '' };
  });
  const normalize = (s: string) => s.replace(/第([一二三四])季度/g, (_, q: string) => 'Q' + ('一二三四'.indexOf(q) + 1)).toUpperCase();
  const description = normalize(intent);
  const quarters = description.match(/Q\d+/g) ?? [];
  if (quarters.some(q => !labels.some(r => normalize(r.label) === q))) throw new Error(tr('增长标注的季度不存在，请核对起止类别。'));
  const mentioned = labels.filter(r => description.includes(normalize(r.label)));
  const columns = dataset.columns.slice(1);
  const visual = description.split('\n')[0];
  const named = columns.filter(f => visual.includes(normalize(f.label)));
  const selected = columns.length === 1 ? columns : named.length ? named : columns.filter(f => description.includes(normalize(f.label)));
  if (selected.length !== 1) throw new Error(tr('请明确增长箭头对应的一个指标列。'));
  if (mentioned.length && mentioned.length !== 2) throw new Error(tr('请明确增长标注的起止类别。'));
  const [from, to] = mentioned.length ? mentioned : [labels[0], labels.at(-1)!];
  return { from: from.id, to: to.id, column: selected[0].id };
}

function planBusiness(dataset: Dataset, kind: Kind, intent: string, title: string): BusinessSpec {
  const numbers = dataset.columns.filter(c => c.type === 'number');
  const rows = dataset.rows;
  const last = rows.at(-1)!;
  const make = (layout: BusinessSpec['layout'], blocks: BusinessBlock[]): BusinessSpec =>
    ({ version: 1, layout, datasets: [dataset], blocks });
  const cards: BusinessBlock[] = numbers.length === 1 && kind === 'kpi'
    ? rows.map(r => ({ kind: 'kpi', id: 'kpi_' + r.id, row: r.id, column: numbers[0].id,
        title: r.cells.category.kind === 'text' ? r.cells.category.value : '' }))
    : numbers.map(f => ({ kind: 'kpi', id: 'kpi_' + f.id, column: f.id, title: f.label, row: last.id,
        ...(rows.length > 1 && { compare: rows.at(-2)!.id }) }));
  if (kind === 'kpi') {
    if (!cards.length) throw new Error(tr('指标卡需要来源明确的数值。'));
    if (cards.length > 4) throw new Error(tr('单页最多展示 4 个指标，请拆页。'));
    return make(cards.length === 4 ? 'matrix-2x2' : cards.length === 1 ? 'full' : cards.length === 2 ? 'split-6-6' : 'kpi-row', cards);
  }
  const selected = numbers.filter(f => intent.includes(f.label)).sort((a, b) => intent.indexOf(a.label) - intent.indexOf(b.label))[0];
  const top = intent.match(/(?:top\s*|前\s*)(\d+)/i);
  let main: BusinessBlock;
  if (kind === 'table') {
    main = { id: 'table', title, kind, series: dataset.columns.slice(1).map(f => f.id) };
  } else {
    const series = kind === 'ranking' && selected ? [selected.id] : numbers.map(c => c.id);
    const growth = kind === 'clustered' && growthRequest.test(intent) ? growthSpan(dataset, intent) : undefined;
    main = { id: 'chart', title, kind, series, ...(growth && { growth }), ...(kind === 'ranking' && top && { top: Number(top[1]) }) };
  }
  if (kind === 'waterfall' || kind === 'donut' || kind === 'pie') return make('full', [main]);
  if (cards.length && /KPI|指标卡|指标概览/i.test(intent)) {
    if (cards.length > 4) throw new Error(tr('顶部最多展示 4 个指标，请拆页。'));
    return cards.length === 1 ? make('split-8-4', [main, ...cards]) : make('kpi-top', [...cards, main]);
  }
  if (kind === 'line' && /并列|左右|双图|side[ -]by[ -]side|two charts/i.test(intent) && numbers.length === 2) {
    return make('split-6-6', numbers.map(f => ({ id: 'chart_' + f.id, title: f.label, kind, series: [f.id] })));
  }
  return make('full', [main]);
}

// Check units and values only between sources for the same fields and categories.
function tableScope(table: Table) {
  return JSON.stringify([table.fields.map(f => extractHeaderUnit(f).cleanLabel), table.rows.map(r => r.values[0]).sort()]);
}

function signature(d: Dataset) {
  return JSON.stringify([d.columns.map(c => c.unit), d.rows.map(r => [r.role, ...Object.values(r.cells).map(c =>
    c.kind === 'number' ? decimal(c.value, r.id).toString() : c.kind === 'text' ? c.value : null)])]);
}

export function planSlideRoute(project: StudioProject, spec: StudioOutlineSlide, previous?: StudioSlide,
  prompt = '', recalled = ''): SlideRoute {
  const { outline, brief } = project;
  if (project.kind === 'template' || !outline ||
      !isAutoLayout(spec.layoutId) || /<image-slot\b|<video\b|<img\b/i.test(previous?.sectionHtml ?? '')) return;
  const visual = spec.visualBrief;
  if (/\b(?:text[ -]only|screenshots?|screen recording|no charts?|(?:no|avoid|without) (?:a )?(?:column|bar|pie|line|donut|waterfall) charts?)\b/i.test(visual)) return;
  if (/文字卡片|纯文字|截图|录屏|视频|原图|照片|插图|图片槽|配图位|(?:不要|不用|无需).*(?:柱|瀑布图|环形.{0,10}图|环图|饼图|折线图|条形图)/.test(visual)) return;
  const revision = (previous?.composition?.revision ?? 0) + 1;
  if (/架构图|流程图|泳道图|时间线|时间轴|四象限|architecture|swimlane|timeline|quadrant/i.test(visual || spec.title)) return;
  const preferred = intentKind(visual);
  const requested = preferred ?? intentKind(spec.title) ?? intentKind(spec.pointsMarkdown) ??
    (outline.slides.length === 1 ? intentKind(prompt) : undefined);
  if (!requested && !spec.pointsMarkdown) return;
  const intent = [spec.title, visual, spec.pointsMarkdown].join('\n');
  const deckLang = deckTextLanguage([spec.title, spec.pointsMarkdown, visual, outline.projectName].filter(Boolean).join(' '));
  const series = inferSeriesLabel(spec.title, visual, spec.pointsMarkdown, deckLang);
  const local = spec.pointsMarkdown.split(/\r?\n/);
  const candidates = tables(local, requested === 'table');
  if (!candidates.length) candidates.push(...keyValues(local, series, deckLang, requested, true));
  if (!requested && !candidates.length) return;
  if (!getStyleDocs(outline.styleId).shellHtml.includes('CONTENT_AREA')) return;

  const hint = extractHeaderUnit(spec.title, deckLang).unit || intent.match(unitHint)?.[1] || '';
  const found: Dataset[] = [];
  const tabular = requested === 'table' || requested === 'kpi';
  try {
    for (const candidate of candidates) found.push(bind(candidate, '大纲', local, hint, deckLang, requested, tr('大纲')));
    const textOnly = () => requested === 'table' && found.every(d => d.columns.every(c => c.type === 'text'));
    if (found.length && textOnly()) return;
    if (requested) {
      const localScopes = new Map(candidates.map(t => [tableScope(t), new Map(t.rows.map((r, i) => [r.values[0], i]))]));
      // Keep source IDs stable for sourceChanged. Only localize their display names.
      const sources: { name: string; text: string; label?: string }[] = [
        { name: '用户指令', label: tr('用户指令'), text: prompt },
        { name: '补充资料', label: tr('补充资料'), text: brief.notes },
        { name: '背景', label: tr('背景'), text: brief.background },
        ...brief.files,
        { name: '关联资料', label: tr('关联资料'), text: recalled },
      ];
      for (const { name, text, label } of sources) {
        if (!text) continue;
        const lines = text.split(/\r?\n/);
        const options = tables(lines, requested === 'table');
        const named = intent.includes(name) || (name === '用户指令' && outline.slides.length === 1);
        if (!options.length && (named || text.includes(series))) options.push(...keyValues(lines, series, deckLang, requested));
        for (const item of options) {
          const order = localScopes.get(tableScope(item));
          if (localScopes.size && !order) continue;
          if (!named && !item.fields.slice(1).some(f => intent.includes(extractHeaderUnit(f, deckLang).cleanLabel))) continue;
          // Keep the approved row order (and stable row IDs) even if the source is sorted differently.
          if (order) item.rows.sort((a, b) => order.get(a.values[0])! - order.get(b.values[0])!);
          found.push(bind(item, name, lines, hint, deckLang, requested, label));
        }
      }
    }
    if (!found.length) {
      if (tabular && !preferred) return;
      return { kind: 'missing', recall: true, error: tr('缺少可核对的数据，请提供类别、数值和单位。') };
    }
    if (textOnly()) return;
    const dataset = found.find(d => brief.files.some(file => file.name === d.source!.name)) ?? found[0];
    const key = signature(dataset);
    if (found.some(d => signature(d) !== key)) throw new Error(tr('存在多份不同的数据，请明确本页使用哪一份。'));
    const prior = previous?.composition?.spec.datasets[0];
    if (prior?.source && prior.source.name === dataset.source!.name && prior.source.hash === dataset.source!.hash) {
      const previousRows = new Map(prior.rows.map(r => [r.id, r]));
      for (const row of dataset.rows) {
        const old = previousRows.get(row.id);
        if (!old || row.role !== old.role) continue;
        for (const [j, field] of dataset.columns.entries()) {
          const cell = old.cells[field.id];
          if (cell?.kind === field.type && cell.edited && field.unit === prior.columns[j].unit) row.cells[field.id] = { ...cell };
        }
      }
    }
    const growthBrief = [visual, spec.title, spec.pointsMarkdown, ...(outline.slides.length === 1 ? [prompt] : [])]
      .flatMap(s => s.split('\n')).find(s => growthRequest.test(s));
    const description = [growthBrief, visual, spec.title].filter(Boolean).join('\n');
    if ((!requested || requested === 'clustered') && dataset.columns.length === 2 && dataset.rows.length > 1 &&
        !/KPI|指标卡/i.test(visual) && !growthBrief) {
      if (dataset.rows.some(r => r.cells.value.kind === 'missing')) throw new Error(tr('柱状图不能缺少数值。'));
      return { kind: 'column', dataset, revision };
    }
    const plan = planBusiness(dataset, requested ?? 'clustered', description, spec.title);
    resolveBusiness(plan);
    return { kind: 'business', spec: plan, revision };
  } catch (err) {
    if (!requested) return;
    return { kind: 'missing', error: (err as Error).message };
  }
}
