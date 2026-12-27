import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseFragment } from 'parse5';
import { BUILTIN_STYLE_IDS, sanitizeSectionHtml } from './ppt-styles';
import { preparePage } from './studio-charts/render';
import { ChartError, resolveComposition, type ChartPage, type SplitSpec } from './studio-charts/model';
import { planSlideRoute } from './studio-charts/route';
import type { StudioOutlineSlide, StudioProject } from './types';

const fixture: (styleId?: string) => ChartPage<import('./studio-charts/model').SplitSpec> = require('../scripts/studio-chart-fixture.cjs');
const sizes = { income: { width: 1120, height: 640 } };
const expectCode = (code: ChartError['code']) => (e: unknown) => e instanceof ChartError && e.code === code;

function values(...amounts: string[]) {
  const { spec } = fixture();
  const rows = spec.datasets[0].rows;
  rows.length = amounts.length;
  amounts.forEach((value, i) => {
    rows[i].cells.revenue = { kind: 'number', value, original: value };
  });
  spec.blocks[0].metric.to = rows.at(-1)!.id;
  return spec;
}

test('one dataset controls the metric, endpoint labels, chart values and highlight independently', () => {
  const { spec } = fixture();
  const initial = resolveComposition(spec);
  assert.equal(initial.metricValue, '+50%');
  assert.deepEqual(initial.points.map(p => p.highlighted), [false, false, false, true]);
  spec.blocks[1].highlight = { mode: 'row', rowId: 'q3' };
  const next = resolveComposition(spec);
  assert.equal(next.metricValue, initial.metricValue);
  assert.deepEqual(next.points.map(p => p.value), [120, 150, 165, 180]);
  assert.deepEqual(next.points.map(p => p.highlighted), [false, false, true, false]);
  spec.datasets[0].rows[3].cells.revenue = { kind: 'number', value: '192', original: '180' };
  assert.equal(resolveComposition(spec).metricValue, '+60%');
  spec.blocks[0].metric.from = 'q2';
  assert.equal(resolveComposition(spec).endpoints[0].display, '150 万元');
});

test('growth uses fixed decimal arithmetic and an absolute change for zero or negative bases', () => {
  for (const [start, end, expected] of [
    ['0.1', '0.3', '+200%'], ['0', '0.010000', '0.01'], ['-10', '-5', '5'],
    ['300', '200', '−33.3%'], ['0.000001', '0.000002', '+100%'], ['100', '100', '0%'],
  ]) {
    assert.equal(resolveComposition(values(start, end)).metricValue, expected);
  }
});

test('missing cells, non-decimal values, mismatched bindings and duplicate IDs fail before rendering', () => {
  for (const s of ['', 'Infinity', '1e9', 'NaN', '1.1234567', '1,000', '100%']) {
    assert.throws(() => resolveComposition(values('10', s)), expectCode('SOURCE'));
  }
  const { spec } = fixture();
  spec.datasets[0].rows[1].cells.revenue = { kind: 'missing' };
  assert.throws(() => resolveComposition(spec), expectCode('SOURCE'));
  const duplicate = fixture().spec;
  duplicate.datasets[0].rows[1].id = 'q1';
  assert.throws(() => resolveComposition(duplicate), expectCode('SCHEMA'));
  const wrongSeries = fixture().spec;
  wrongSeries.blocks[1].series = ['cost'];
  assert.throws(() => resolveComposition(wrongSeries), expectCode('SOURCE'));
  const wrongId = fixture().spec;
  wrongId.blocks[1].id = '"><script>';
  assert.throws(() => resolveComposition(wrongId), expectCode('SCHEMA'));
  const stale = fixture().spec;
  stale.blocks[1].highlight = { mode: 'row', rowId: 'missing' };
  assert.throws(() => resolveComposition(stale), expectCode('SOURCE'));
});

test('ECharts links each SVG shape and label to its row, even with repeated and negative values', () => {
  const spec = values('-10', '20', '20', '0');
  const { sectionHtml } = preparePage({ ...fixture(), spec }).render(sizes);
  assert.match(sectionHtml, /<svg [^>]*data-echarts="column"/);
  for (const id of ['q1','q2','q3']) {
    const nodes = sectionHtml.split('\n').filter(line => line.includes('data-chart-part="' + id + '"'));
    assert.equal(nodes.length, 2);
    assert.match(nodes[0], /<path /);
    assert.match(nodes[1], /<text /);
  }
  assert.match(sectionHtml, /data-chart-part="q4"[^>]*>0<\/text>/);
  assert.doesNotMatch(sectionHtml, /ecmeta_|zr\d+-cls|<style|<clipPath|onclick/);
});

test('all builtin template shells compile deterministically to sanitized static groups', () => {
  for (const styleId of BUILTIN_STYLE_IDS) {
    const page = fixture(styleId);
    const before = JSON.stringify(page);
    const { render, document } = preparePage(page);
    assert.doesNotMatch(document, /<link\b|fonts\.googleapis\.com|fonts\.gstatic\.com/i);
    const { sectionHtml } = render(sizes);
    assert.equal(render(sizes).sectionHtml, sectionHtml);
    assert.equal(JSON.stringify(page), before);
    assert.equal(sanitizeSectionHtml(sectionHtml), sectionHtml);
    assert.equal((sectionHtml.match(/data-chart-id=/g) || []).length, 2);
    assert.equal((sectionHtml.match(/data-chart-row=/g) || []).length, 4);
    assert.match(sectionHtml, />\+50%</);
    assert.doesNotMatch(sectionHtml, /CONTENT_AREA|NaN|<canvas\b|<foreignObject\b|<script\b/);
    assert.equal(parseFragment(sectionHtml).childNodes.filter(n => 'tagName' in n).length, 1);
  }
});

test('theme overrides, safe labels and body-only colors are shared without leaking the data source', () => {
  const page = fixture();
  page.themeOverrides = { '--accent': '#AD3364', '--radius-card': '0px' };
  page.spec.blocks[1].title = '<b>收入</b>';
  page.spec.datasets[0].rows[0].cells.revenue = { kind: 'number', value: '120', original: 'private evidence' };
  const { sectionHtml } = preparePage(page).render(sizes);
  assert.match(sectionHtml, /fill="#AD3364"/);
  assert.match(sectionHtml, /border-radius:var\(--radius-card\)/);
  assert.match(sectionHtml, /&lt;b&gt;收入&lt;\/b&gt;/);
  assert.doesNotMatch(sectionHtml, /<b>收入|private evidence/);
  assert.throws(() => preparePage(fixture('unknown-id')), expectCode('SHELL'));
});

test('planSlideRoute handles donut modifiers, trailing annotation columns, col-0 units, and placeholder cells', () => {
  const makeRoute = (pointsMarkdown: string, visualBrief: string, title = '测试图表') => {
    const slide: StudioOutlineSlide = {
      id: 'p1', layoutId: 'auto', chapter: '数据', title, conclusion: '结论',
      budgetSec: 60, pointsMarkdown, visualBrief, speakerIntent: '',
    };
    const project: StudioProject = {
      id: 'p', kind: 'deck', phase: 'outline', deckVersion: 0, title: '', createdAt: '', updatedAt: '',
      messages: [], slides: [], revisions: {}, brief: { notes: '', background: '', files: [] },
      outline: {
        slides: [slide], styleId: 'soft-glow-editorial', projectName: '研究报告', brandName: '研究部',
        positioning: '', audience: '', coreBase: '', boundaries: [], talkSec: 60, qaSec: 0,
      },
    };
    return planSlideRoute(project, slide);
  };

  // 1. Donut regex matches modifier words between 环形 and 图 (e.g. 环形BOM成本结构图)
  const bomTable = '| 类别 | 占比(%) |\n| --- | --- |\n| 执行器总成（旋转与线性） | 53 |\n| 灵巧手总成（含触觉） | 17 |\n| 电池与电源电子 | 6 |';
  const bomRoute = makeRoute(bomTable, '环形BOM成本结构图配右侧降本卡片', '执行器占整机BOM超五成');
  assert.equal(bomRoute?.kind, 'business');
  if (bomRoute?.kind === 'business') {
    assert.equal(bomRoute.spec.blocks[0].kind, 'donut');
  }

  // 2. Trailing text-only annotation columns (备注 / 属性 / 来源说明) are stripped for chart routes
  const errTable = '| 时间点 | 接口错误率(%) | 备注 |\n| --- | --- | --- |\n| 14:00 | 0.3% | 正常 |\n| 14:12 | 18.0% | 爬升 |\n| 14:28 | 42.0% | 峰值 |\n| 14:50 | 0.3% | 恢复 |';
  const errRoute = makeRoute(errTable, '折线图展示错误率变化', '错误率飙升至42%');
  assert.equal(errRoute?.kind, 'business');
  if (errRoute?.kind === 'business') {
    assert.equal(errRoute.spec.datasets[0].columns.length, 2);
    assert.equal(errRoute.spec.datasets[0].columns[1].unit, '%');
  }

  // 3. 【待补充】 placeholder cells are treated as missing (valid gap on line chart)
  const gapTable = '| 季度 | 收入（万元） | 口径说明 |\n| --- | --- | --- |\n| Q1 | 120 | 实绩 |\n| Q2 | 【待补充】 | 待核验 |\n| Q3 | 180 | 实绩 |';
  const gapRoute = makeRoute(gapTable, '折线图', '季度收入趋势');
  assert.equal(gapRoute?.kind, 'business');
  if (gapRoute?.kind === 'business') {
    assert.deepEqual(gapRoute.spec.datasets[0].rows[1].cells.value, { kind: 'missing' });
    assert.equal(gapRoute.spec.datasets[0].columns.length, 2);
  }

  // 4. Col-0 parenthesized unit (e.g. 财务指标（万元·示例测算）) is inherited by unitless numeric columns
  const finTable = '| 财务指标（万元·示例测算） | Year 1 | Year 2 | Year 3 |\n| --- | --- | --- | --- |\n| 营业收入 | 320 | 1800 | 5500 |\n| 毛利 | 224 | 1350 | 4290 |';
  const finRoute = makeRoute(finTable, '分组柱状图展示三年财务预测', '三年收入与毛利测算');
  assert.equal(finRoute?.kind, 'business');
  if (finRoute?.kind === 'business') {
    assert.deepEqual(finRoute.spec.datasets[0].columns.slice(1).map(c => c.unit), ['万元', '万元', '万元']);
  }

  // 4b. Non-unit parenthetical qualifiers like （示例测算） / （国内） are NEVER treated as units (repro of d089 P12)
  const p12Table = '| 核心指标 | 当前状态 | 18 个月目标（示例测算） | 口径说明 |\n| --- | --- | --- | --- |\n| 付费转化率 | 0% | 6.5% | 对应付费用户 7,800 人 |\n| 季度留存率 | 【待补充】 | 45% | 活跃留存 |';
  const p12Route = makeRoute(p12Table, '折线图展示转化与留存目标', '18个月转化目标');
  assert.equal(p12Route?.kind, 'business');
  if (p12Route?.kind === 'business') {
    assert.deepEqual(p12Route.spec.datasets[0].columns.slice(1).map(c => c.unit), ['%', '%']);
    assert.equal(p12Route.spec.datasets[0].columns[2].label, '18 个月目标（示例测算）');
  }
  const nonUnitCol0 = '| 业务线（国内） | 收入 |\n| --- | --- |\n| 订阅 | 680 |\n| 部署 | 420 |';
  assert.equal(makeRoute(nonUnitCol0, '柱状图', '国内业务对比')?.kind, 'missing');

  // Short score/count units like 满意度（分） remain recognized
  const scoreTable = '周期,活跃客户（家）,满意度（分）\n上月,360,92\n本月,425,95';
  const scoreRoute = makeRoute(scoreTable, 'KPI 指标卡', '客户经营指标');
  assert.equal(scoreRoute?.kind, 'business');
  if (scoreRoute?.kind === 'business') {
    assert.deepEqual(scoreRoute.spec.datasets[0].columns.slice(1).map(c => c.unit), ['家', '分']);
  }

  // 5. Ratio prose ("占营收24.2%") never hijacks series label, and lossy keyValues (>40% unparsed numeric bullets) are rejected
  const lossyBullets = [
    '- **研发投入**：320万元，占营收24.2%',
    '- **市场投入**：180万元，占营收13.6%',
    '- **毛利余额**：毛利990万扣两项投入余490万（未含管销【待补充口径】）',
    '- **人员人效**：78人增至85人（+9.0%），期末人均营收15.5万',
  ].join('\n');
  const lossyRoute = makeRoute(lossyBullets, '左侧柱状图对比毛利与研发市场投入，右侧3张人效KPI卡', '毛利990万，研发与市场合计投500万');
  assert.equal(lossyRoute?.kind, 'missing');

  // Clean 2-bullet spend slide does NOT inherit "营收" from "占营收24.2%"
  const cleanSpend = '- **研发支出**：320万元，占营收24.2%\n- **市场支出**：180万元，占营收13.6%';
  const spendRoute = makeRoute(cleanSpend, '柱状图', '两项核心支出对比');
  assert.equal(spendRoute?.kind, 'column');
  if (spendRoute?.kind === 'column') {
    assert.notEqual(spendRoute.dataset.columns[1].label, '营收');
  }

  // 3/4 parsed bullets (25% summary line <= 40%) still succeeds cleanly for donut
  const donutBullets = [
    '- **企业订阅**：680万元，占总营收51.5%',
    '- **私有化部署**：420万元，占总营收31.8%',
    '- **技术服务**：220万元，占总营收16.7%',
    '- **结构核对**：三线合计1320万元，订阅占比过半',
  ].join('\n');
  const donutRoute = makeRoute(donutBullets, '左侧大环形图展示业务线占比', '企业订阅占51.5%，稳居第一收入支柱');
  assert.equal(donutRoute?.kind, 'business');
  if (donutRoute?.kind === 'business') {
    assert.equal(donutRoute.spec.blocks[0].kind, 'donut');
  }
});

test('resolveComposition shows leader/share summary for unordered categories instead of bogus first-to-last delta', () => {
  const bomSpec: SplitSpec = {
    version: 1,
    layout: 'split-4-8',
    datasets: [{
      id: 't1',
      columns: [
        { id: 'category', type: 'text', label: '类别' },
        { id: 'value', type: 'number', label: '占比', unit: '%' },
      ],
      rows: [
        { id: 'r1', cells: { category: { kind: 'text', value: '执行器总成（旋转与线性）' }, value: { kind: 'number', value: '0.53', original: '53' } } },
        { id: 'r2', cells: { category: { kind: 'text', value: '灵巧手总成（含触觉）' }, value: { kind: 'number', value: '0.17', original: '17' } } },
        { id: 'r3', cells: { category: { kind: 'text', value: '躯干与结构框架' }, value: { kind: 'number', value: '0.14', original: '14' } } },
        { id: 'r4', cells: { category: { kind: 'text', value: '算力、视觉与传感器' }, value: { kind: 'number', value: '0.1', original: '10' } } },
        { id: 'r5', cells: { category: { kind: 'text', value: '电池与电源电子' }, value: { kind: 'number', value: '0.06', original: '6' } } },
      ],
    }],
    blocks: [
      { id: 'insight', kind: 'insight', slot: 'left', headline: '执行器成本占比最高', metric: { op: 'growth', dataset: 't1', column: 'value', from: 'r1', to: 'r5' } },
      { id: 'chart', kind: 'column', slot: 'right', title: '整机各总成成本占比', dataset: 't1', category: 'category', series: ['value'], highlight: { mode: 'max', column: 'value' } },
    ],
  };
  const bom = resolveComposition(bomSpec);
  assert.equal(bom.period, '执行器总成（旋转与线性）');
  assert.equal(bom.metricLabel, '最高占比');
  assert.equal(bom.metricValue, '53%');
  assert.deepEqual(bom.endpoints, [
    { label: '执行器总成（旋转与线性）', display: '53 %' },
    { label: '灵巧手总成（含触觉）', display: '17 %' },
  ]);

  const regionSpec: SplitSpec = {
    version: 1,
    layout: 'split-4-8',
    datasets: [{
      id: 't1',
      columns: [
        { id: 'category', type: 'text', label: '区域' },
        { id: 'value', type: 'number', label: '收入', unit: '万元' },
      ],
      rows: [
        { id: 'r1', cells: { category: { kind: 'text', value: '华东' }, value: { kind: 'number', value: '850', original: '850' } } },
        { id: 'r2', cells: { category: { kind: 'text', value: '华南' }, value: { kind: 'number', value: '620', original: '620' } } },
        { id: 'r3', cells: { category: { kind: 'text', value: '华北' }, value: { kind: 'number', value: '430', original: '430' } } },
      ],
    }],
    blocks: [
      { id: 'insight', kind: 'insight', slot: 'left', headline: '华东贡献最高', metric: { op: 'growth', dataset: 't1', column: 'value', from: 'r1', to: 'r3' } },
      { id: 'chart', kind: 'column', slot: 'right', title: '分区域收入', dataset: 't1', category: 'category', series: ['value'], highlight: { mode: 'max', column: 'value' } },
    ],
  };
  const region = resolveComposition(regionSpec);
  assert.equal(region.period, '华东');
  assert.equal(region.metricLabel, '最高项占比');
  assert.equal(region.metricValue, '44.7%');
  assert.deepEqual(region.endpoints, [
    { label: '华东', display: '850 万元' },
    { label: '合计', display: '1900 万元' },
  ]);
});
