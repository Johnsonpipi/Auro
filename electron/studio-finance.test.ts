import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chartPalettes } from './test-support/chart-render';
import { businessLines, resolveBusiness } from './studio-charts/business';
import { preparePage } from './studio-charts/render';
import { describeComposition, planChartEdit } from './studio-charts/edit';
import { generateBusinessPage } from './studio-charts/generate';
import { planSlideRoute } from './studio-charts/route';
import { semanticSection, validateComposition } from './studio-charts/snapshot';
import type { StudioProject, StudioSlide } from './types';

const fixture: () => StudioProject = require('../scripts/studio-finance-fixture.cjs');
const sizes = { chart: { width: 1720, height: 650 } };

function sample(index: number, points?: string, visual?: string) {
  const project = fixture();
  const outline = project.outline!;
  const slide = outline.slides[index];
  if (points !== undefined) slide.pointsMarkdown = points;
  if (visual) slide.visualBrief = visual;
  const route = (old?: StudioSlide) => planSlideRoute(project, slide, old);
  const plan = () => {
    const r = route();
    assert.ok(r?.kind === 'business', JSON.stringify(r));
    return r;
  };
  const data = () => resolveBusiness(plan().spec);
  const chart = () => {
    const b = data().blocks[0];
    assert.ok(b.kind !== 'table' && b.kind !== 'kpi');
    return b;
  };
  const build = () => generateBusinessPage(plan(), outline, index, slide, async () => ({ title: '财务复盘', highlight: 'none' }));
  return { project, slide, route, plan, data, chart, build };
}

test('finance slides round trip with separate geometry and editable text in light and dark palettes', async () => {
  for (const [i, kind] of ['waterfall', 'donut', 'clustered', 'waterfall', 'clustered'].entries()) {
    const s = sample(i);
    const page = await s.build();
    assert.equal(page.spec.blocks[0].kind, kind);
    for (const themeOverrides of chartPalettes) {
      const rendered = preparePage({ ...page, themeOverrides }).render(sizes);
      assert.doesNotMatch(rendered.sectionHtml, /undefined|NaN|Infinity|<canvas|<image\b|<clipPath\b/);
      assert.match(rendered.sectionHtml, /data-chart-text/);
      const current: StudioSlide = { ...s.slide, ...rendered, status: 'done' };
      assert.deepEqual(validateComposition(current).composition.spec, page.spec);
      assert.match(semanticSection(current), /财务复盘/);
      assert.doesNotMatch(JSON.stringify(describeComposition(current)), /"source"|"datasets"|data-chart-root/);
    }
  }
});

test('waterfall starts and totals share a zero baseline, while changes float and subtotal is not added twice', async () => {
  const s = sample(0);
  assert.deepEqual(s.chart().rows.map(r => [r.step!.role, Number(r.step!.from) / 1e6, Number(r.step!.to) / 1e6]), [
    ['start', 0, 100], ['delta', 100, 130], ['subtotal', 0, 130], ['delta', 130, 115], ['total', 0, 115],
  ]);
  const html = preparePage(await s.build()).render(sizes).sectionHtml;
  assert.equal((html.match(/data-chart-row=/g) || []).length, 5);
  assert.equal((html.match(/data-chart-part="r2_value"/g) || []).length, 2);
});

test('negative opening balances and crossing zero keep the signed value, connectors and precise closing balance', () => {
  const s = sample(3);
  assert.deepEqual(s.data().rows.map(r => r.cells[0].display), ['−20.25', '35.75', '−5.5', '10']);
  const exact = sample(0, '项目,结余（元）\n期初,0.1\n增加,0.2\n调整,−0.000001');
  assert.equal(exact.chart().rows.at(-1)!.cells[0].display, '0.299999');
  const kv = sample(0, '期初：100万元，回款：+30万元，采购：−15万元');
  assert.equal(kv.chart().rows.at(-1)!.cells[0].display, '115');
});

test('waterfall refuses mismatched totals, misplaced and missing values without inventing a step', () => {
  const base = sample(0).slide.pointsMarkdown;
  for (const [before, after] of [['115','115.000001'], ['130','131'], ['+30','—'], ['start','delta'],
    ['delta','other'], ['subtotal','total'], ['采购,delta','采购,start'], ['金额（万元）','金额（%）']]) {
    const result = sample(0, base.replace(before, after)).route();
    assert.ok(result?.kind === 'missing', before + ' → ' + after);
    if (before === '115') assert.match(result.error, /累计值不符.*115万元/);
  }
  const blank = sample(0, base.replace('130','—').replace('115',''));
  assert.deepEqual(blank.data().rows.map(r => r.cells[0].display), ['100','30','130','−15','115']);
});

test('donut rounds equal shares to exactly 100%, skips zero geometry and preserves exact raw counts', async () => {
  const s = sample(1, '渠道,订单（单）\n甲,1\n乙,1\n丙,1\n丁,0');
  const ring = s.chart().donut!;
  assert.equal(ring.total, '3');
  assert.deepEqual(ring.shares.map(r => r.display), ['33.4%', '33.3%', '33.3%', '0%']);
  const html = preparePage(await s.build()).render(sizes).sectionHtml;
  assert.equal((html.match(/data-chart-row=/g) || []).length, 3);
  assert.match(businessLines(s.data()).join('\n'), /甲.*1单.*33.4%/);
});

test('100% uses both full arcs, tiny positive slices remain independent and missing values cannot become zero', () => {
  const single = sample(1, '直营：8单');
  assert.equal(single.chart().donut!.shares[0].display, '100%');
  const small = sample(1, '类别,金额（元）\n主项,999999\n尾项,1');
  assert.equal(small.chart().rows[1].cells[0].display, '1');
  assert.deepEqual(small.chart().donut!.shares.map(s => s.display), ['99.9999%', '0.0001%']);
  for (const values of ['甲,0\n乙,0','甲,1\n乙,-1','甲,1\n乙,—']) {
    assert.equal(sample(1, '类别,金额（元）\n' + values).route()?.kind, 'missing');
  }
  assert.equal(sample(1, '类别,金额（元）,利润（元）\n甲,1,2').route()?.kind, 'missing');
});

test('the growth arrow binds the requested two points in one series and cannot be mistaken for the first data point', async () => {
  const s = sample(4);
  const g = s.chart().growth!;
  assert.deepEqual([g.from, g.to, g.column, g.series], ['r2','r4','value2',1]);
  assert.match(g.label, /续费率.*Q2 → Q4.*\+7.5 个百分点/);
  const { sectionHtml } = preparePage(await s.build()).render(sizes);
  assert.equal((sectionHtml.match(/data-chart-row=/g) || []).length, 8);
  assert.equal((sectionHtml.match(/data-chart-part="r1_value2"/g) || []).length, 2);
  const ambiguous = sample(4, undefined, '柱形图跨柱增长标注');
  ambiguous.slide.title = '季度双指标';
  assert.equal(ambiguous.route()?.kind, 'missing');
  assert.equal(sample(2, undefined, '柱状图标注 Q1 到 Q5 的增长').route()?.kind, 'missing');
  assert.equal(sample(2, undefined, '单系列柱状图').route()?.kind, 'column');
});

test('a growth request in the approved notes carries the endpoints into a single-series column chart', () => {
  const s = sample(2, '标注从 Q2 到 Q4 的增幅\n季度,收入（万元）\nQ1,100\nQ2,125\nQ4,150', '柱状图');
  assert.equal(s.chart().growth!.label, 'Q2 → Q4  +20%');
});

test('growth uses fixed decimal rounding and shows absolute change for zero and negative bases', () => {
  for (const [a, b, label] of [['8','8.004','+0.1%'],['8','7.996','−0.1%'],['81','81','0%'],
    ['0','15','净变化 +15 万元'],['-30','-40','净变化 −10 万元']]) {
    const g = sample(2, '季度,收入（万元）\nQ1,' + a + '\nQ4,' + b).chart().growth!;
    assert.ok(g.label.endsWith(label), g.label);
  }
});

async function editable(index: number) {
  const s = sample(index);
  const page = await s.build();
  const current: StudioSlide = { ...s.slide, ...preparePage(page).render(sizes), status: 'done' };
  const change = (rowId: string, value: string, columnId = 'value', sync = true) => planChartEdit(current, {
    slideId: current.id, revision: 1, key: validateComposition(current).key, blockId: 'chart', syncLinked: sync,
    operations: [{ op: 'setValue', rowId, datasetId: 't1', columnId, value }],
  }, sync ? '请同步本页关联指标' : '仅改数据');
  return { ...s, page, current, change };
}

test('editing a source delta reflows all derived totals and approved captions across redraw and reload', async () => {
  const s = await editable(0);
  assert.throws(() => s.change('r3', '2'), /小计和总计/);
  assert.throws(() => s.change('r5', '200'), /小计和总计/);
  assert.throws(() => s.change('r2', '45', 'value', false), /同步/);
  const change = s.change('r2', '45');
  assert.equal(change.conclusion, '本季末现金余额为 130 万元');
  assert.ok(change.spec.layout === 'full');
  const next = resolveBusiness(change.spec);
  assert.deepEqual(next.rows.map(r => r.cells[0].display), ['100','45','145','−15','130']);
  const compiled = preparePage({ ...s.page, ...change, revision: 2 }).render(sizes);
  const refreshed = s.route({ ...s.current, ...compiled });
  assert.ok(refreshed?.kind === 'business');
  assert.deepEqual(refreshed.spec.datasets, change.spec.datasets);
  assert.match(JSON.stringify(describeComposition(s.current)), /"computed":true/);
});

test('donut and growth captions follow source edits, and the read tool distinguishes share from amount', async () => {
  const ring = await editable(1);
  assert.match(JSON.stringify(describeComposition(ring.current)), /"share":"40%".*"value":"120"/);
  assert.equal(ring.change('r1', '180').conclusion, '直营订单占比为 50%');
  const growth = await editable(2);
  assert.equal(growth.change('r4', '192').conclusion, '第四季度收入较一季度增长 60%');
  assert.throws(() => growth.change('r1', '0'), /基期/);
  const rate = await editable(4);
  assert.equal(rate.change('r4', '82', 'value2').conclusion, '第四季度较第二季度提升 9.5 个百分点');
});

test('signed captions refresh through zero for legal hyphenated row and block IDs', async () => {
  for (const i of [0, 2]) {
    const s = sample(i);
    s.slide.conclusion = i === 0 ? '采购 -15 万元' : '同比 +50%';
    const route = s.plan();
    const block = route.spec.blocks[0];
    block.id = 'chart-1';
    if (i === 0) route.spec.datasets[0].rows[3].id = 'q4-2026';
    const page = await generateBusinessPage(route, s.project.outline!, i, s.slide,
      async () => ({ title: '财务复盘', highlight: 'none' }));
    const current: StudioSlide = { ...s.slide, ...preparePage(page).render({ 'chart-1': sizes.chart }), status: 'done' };
    const result = planChartEdit(current, { slideId: current.id, revision: 1, key: validateComposition(current).key,
      blockId: 'chart-1', syncLinked: true, operations: [{ op: 'setValue', datasetId: 't1', columnId: 'value',
        rowId: i === 0 ? 'q4-2026' : 'r4', value: i === 0 ? '-18' : '96' }] }, '并同步更新关联指标和文案');
    assert.equal(result.conclusion, i === 0 ? '采购 −18 万元' : '同比 −20%');
    assert.ok(result.shellHtml!.includes(result.conclusion));
  }
});
