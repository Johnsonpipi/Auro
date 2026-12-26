import { chartPalettes } from './test-support/chart-render';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveDeckThemeTokens } from './ppt-styles';
import { businessLines, resolveBusiness } from './studio-charts/business';
import { preparePage } from './studio-charts/render';
import { describeComposition, planChartEdit, pointEditArgs } from './studio-charts/edit';
import { generateBusinessPage } from './studio-charts/generate';
import { planSlideRoute } from './studio-charts/route';
import { semanticSection, validateComposition } from './studio-charts/snapshot';
import type { StudioProject, StudioSlide } from './types';

const fixture: () => StudioProject = require('../scripts/studio-business-fixture.cjs');
const sizes = { chart: { width: 1720, height: 650 } };
function sample(i: number, points?: string, visual?: string) {
  const project = fixture();
  const outline = project.outline!;
  const slide = outline.slides[i];
  if (points) slide.pointsMarkdown = points;
  if (visual) slide.visualBrief = visual;
  const route = () => planSlideRoute(project, slide);
  const plan = () => {
    const r = route();
    assert.ok(r?.kind === 'business', JSON.stringify(r));
    return r;
  };
  const data = () => resolveBusiness(plan().spec);
  const build = (ask = async (_s: string): Promise<Record<string, unknown>> => ({ title: '经营情况', highlight: 'none' })) =>
    generateBusinessPage(plan(), outline, i, slide, ask);
  return { project, slide, plan, route, data, build };
}

test('business dispatch covers the seven acceptance pages and keeps geometry editable with light and dark palettes', async () => {
  const expected = ['clustered', 'stacked', 'percentStacked', 'line', 'ranking', 'table', 'kpi'];
  for (const [i, kind] of expected.entries()) {
    const { build, data, slide } = sample(i);
    assert.equal(data().blocks.at(-1)!.kind, kind);
    const page = await build();
    for (const themeOverrides of chartPalettes) {
      const result = preparePage({ ...page, themeOverrides }).render(sizes);
      if (kind === 'clustered') {
        // Series 1 uses the theme accent. Series 2 must come from the selected palette.
        assert.match(result.sectionHtml, themeOverrides ? /fill="#FFBA74"/i : /fill="#AE571D"/i);
      }
      assert.equal((result.sectionHtml.match(/data-chart-id=/g) || []).length, page.spec.blocks.length);
      assert.match(result.sectionHtml, /data-chart-text/);
      assert.doesNotMatch(result.sectionHtml, /undefined|NaN|Infinity|<canvas|<svg[^>]*>[^<]*<text|"datasets"/);
      const current: StudioSlide = { ...slide, ...result, status: 'done' };
      assert.equal(validateComposition(current).composition.spec.layout, page.spec.layout);
      assert.doesNotMatch(JSON.stringify(describeComposition(current)), /"source"|"datasets"|data-chart-root/);
      assert.ok(semanticSection(current).includes(data().blocks[0].kind === 'kpi' ? data().blocks[0].title : '经营情况'));
    }
  }
});

test('clustered columns share a zero axis and reject incompatible units and unsupported shapes', () => {
  const points = '季度,预算（万元）,实际（万元）\nQ1,-40,-30\nQ2,0,-70';
  assert.equal(sample(0, points.replace('实际（万元）', '实际（%）')).route()?.kind, 'missing');
  assert.equal(sample(0, points.replace('-70', '—')).route()?.kind, 'missing');
});

test('percentage stacks require positive totals and close at 100.0%', () => {
  const signed = '周期,甲（元）,乙（元）,丙（元）,丁（元）\n上期,60,-12,40,-28';
  assert.equal(sample(2, signed).route()?.kind, 'missing');
  assert.equal(sample(2, signed.replace(/60,-12,40,-28/, '0,0,0,0')).route()?.kind, 'missing');
  const share = sample(2).data().blocks[0];
  assert.ok(share.kind === 'percentStacked');
  assert.deepEqual(share.rows[0].cells.map(c => c.display), ['33.4%', '33.3%', '33.3%']);
  for (const row of share.rows) {
    assert.equal(row.cells.reduce((s, c) => s + Math.round(parseFloat(c.display) * 10), 0), 1000);
  }
});

test('missing line entries cut both adjacent segments, equal values and a single point remain visible', async () => {
  const points = '月份,销售（台）\n一月,40\n二月,40\n三月,—\n四月,30';
  const html = preparePage(await sample(3, points).build()).render(sizes).sectionHtml;
  assert.equal((html.match(/data-chart-row=/g) || []).length, 3);
  assert.doesNotMatch(html, /data-chart-part="r3_value"/);
  assert.match(html, /data-chart-part="r4_value"/);
  assert.equal(sample(3, points.replace('三月', '二月')).route()?.kind, 'missing');
});

test('rankings retain stable row ids, ties, negatives and only apply explicit Top N', () => {
  const b = sample(4).data().blocks[0];
  assert.ok(b.kind === 'ranking');
  assert.deepEqual(b.rows.map(r => r.id), ['r2','r3','r4','r1','r5']);
  assert.equal(b.rows[4].cells[0].display, '−12');
  const top = sample(4, undefined, '横向排名 Top 3');
  const main = top.data().blocks[0];
  assert.ok(main.kind === 'ranking');
  assert.equal(main.rows.length, 3);
  assert.equal(top.plan().spec.datasets[0].rows.length, 5);
  assert.match(businessLines(top.data()).join(' '), /华北/);
});

test('business tables and KPI cards use HTML with no synthetic chart', async () => {
  for (const index of [5,6]) {
    const result = preparePage(await sample(index).build()).render({});
    assert.doesNotMatch(result.sectionHtml, /data-echarts|<svg|<canvas/);
    assert.match(result.sectionHtml, /data-chart-kind="kpi"/);
  }
});

test('table point edits bind a specific row and column, updating KPI and linked captions in one revision', async () => {
  const { slide, build, project } = sample(5);
  const page = await build();
  const current: StudioSlide = { ...slide, ...preparePage(page).render(sizes), status: 'done' };
  const { root, blocks, section, key } = validateComposition(current);
  const table = blocks[3];
  const kids = (el: typeof table) => el.childNodes.filter(n => 'tagName' in n && !['style','script'].includes(n.tagName));
  const path = [1, 5, 3]; // First value cell, fourth data row after the title and headers.
  let child = root;
  while (child !== section) {
    const parent = child.parentNode as typeof table;
    path.push(kids(parent).indexOf(child));
    child = parent;
  }
  const ref = { slideId: slide.id, slideIndex: 5, label: 'Q4 · 收入', snippet: '172', blockId: 'table', partId: 'r4_value',
    compositionRevision: 1, compositionKey: key, elementPath: path.reverse() };
  const prompt = '改为 189 万元，并同步本页关联指标';
  const args = pointEditArgs(current, ref, prompt)!;
  assert.throws(() => planChartEdit(current, args, '改为 189 万元', ref), /同步/);
  assert.throws(() => planChartEdit(current, { ...args, operations: [{ ...args.operations[0], columnId: 'value2' }] }, prompt, ref), /不匹配/);
  const changed = planChartEdit(current, args, prompt, ref);
  assert.equal(changed.conclusion, '第四季度收入达到 189 万元');
  assert.ok(changed.spec.layout === 'kpi-top');
  const [revenue, profit, rate, dataTable] = resolveBusiness(changed.spec).blocks;
  assert.ok(revenue.kind === 'kpi' && profit.kind === 'kpi' && rate.kind === 'kpi' && dataTable.kind === 'table');
  assert.equal(revenue.current.display, '189');
  assert.match(revenue.detail, /\+40%/);
  assert.equal(profit.current.display, '26');
  assert.match(rate.detail, /\+6.5 个百分点/);
  assert.equal(dataTable.rows[3].cells[0].display, '189');
  assert.equal(dataTable.rows[3].cells[1].display, '26');
  const next = preparePage({ ...page, ...changed, revision: 2 }).render(sizes);
  const rebuilt = planSlideRoute(project, slide, { ...current, ...next });
  assert.ok(rebuilt?.kind === 'business');
  assert.deepEqual(rebuilt.spec.datasets, changed.spec.datasets);
  assert.throws(() => planChartEdit({ ...current, ...next }, args, prompt, ref), /重新选择/);
});

test('the edit tool can fill a gap without changing adjacent series, and can re-sort ranking values by stable id', async () => {
  for (const [i, id, value] of [[3, 'r3', '139'], [4, 'r1', '96']] as const) {
    const { slide, build } = sample(i);
    const page = await build();
    const current: StudioSlide = { ...slide, ...preparePage(page).render(sizes), status: 'done' };
    const change = planChartEdit(current, {
      slideId: slide.id, revision: 1, key: validateComposition(current).key, blockId: 'chart',
      operations: [{ op: 'setValue', rowId: id, datasetId: 't1', columnId: 'value', value }],
    }, '改为' + value);
    assert.ok(change.spec.layout === 'full');
    const data = resolveBusiness(change.spec);
    const b = data.blocks[0];
    if (i === 3) {
      assert.ok(b.kind === 'line');
      assert.equal(b.rows[2].cells[1].display, '51');
      assert.equal(b.rows[2].cells[0].display, value);
    } else {
      assert.ok(b.kind === 'ranking');
      assert.equal(b.rows[0].id, id);
    }
  }
});

test('business requests restrict model output and deterministic KPI pages skip the model', async () => {
  const ask = async () => { throw new Error('unexpected model request'); };
  await sample(6).build(ask);
  const prompts: string[] = [];
  const result = await sample(0).build(async s => {
    prompts.push(s);
    return prompts.length === 1 ? { title: '虚构数据999', highlight: 'none', dataset: 'other' } :
      { title: '实际与预算', highlight: 'r2' };
  });
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /仅允许/);
  assert.equal(result.spec.blocks[0].kind, 'clustered');
  assert.equal(result.spec.blocks[0].highlight, 'r2');
  await assert.rejects(sample(0).build(async () => ({ title: '预算', highlight: 'wrong' })), /highlight/);
});

test('single indicators keep their name, common units survive row cards and plain text stays on the ordinary route', () => {
  const single = sample(6, '收入：120万元', 'KPI 指标卡').data();
  assert.equal(single.layout, 'full');
  assert.equal(single.blocks[0].title, '收入');
  const cards = sample(6, '指标,金额（万元）\n收入,120\n利润,30', 'KPI 指标卡').data();
  assert.deepEqual(cards.blocks.map(b => b.kind === 'kpi' && [b.title, b.unit]), [['收入', '万元'], ['利润', '万元']]);
  assert.equal(sample(4, undefined, '纯文字总结排名').route(), undefined);
});

test('mixed-unit KPI pairs use independent cells and never put different units on a common axis', () => {
  const s = sample(6, '收入：120万元，活跃客户：90家，续费率：85.2%', 'KPI 指标卡');
  const data = s.data();
  assert.equal(data.layout, 'kpi-row');
  assert.deepEqual(data.blocks.map(b => b.kind === 'kpi' && b.current.display + b.unit), ['120万元', '90家', '85.2%']);
  assert.equal(s.plan().spec.datasets[0].rows[0].cells.value3.kind, 'number');
  assert.equal(sample(3, '月份,收入（万元）,续费率（%）\n一月,120,82%\n二月,150,90%').route()?.kind, 'missing');
  const split = sample(3, '月份,收入（万元）,续费率（%）\n一月,120,82%\n二月,150,90%', '并列折线图');
  assert.equal(split.data().layout, 'split-6-6');
  assert.equal(split.data().blocks.length, 2);
});

test('text-heavy cells expand their own row and preserve every character', async () => {
  const note = '本季度集中处理新签客户的交接问题并完成上线前的集中培训'.repeat(3);
  const s = sample(5, '地区,收入（万元）,进展说明,状态\n华东,135,' + note + ',达标\n西北,80,客户回访,跟进', '商业表格');
  const page = await s.build();
  const prepared = preparePage(page);
  assert.ok(prepared.render({}).sectionHtml.includes(note));
});

test('percentage stacks expose editable source amounts separately from computed shares', async () => {
  const { build, slide } = sample(2);
  const result = preparePage(await build()).render(sizes);
  const description = describeComposition({ ...slide, ...result, status: 'done' });
  assert.match(JSON.stringify(description.composition), /"value":"120","share":"33.4%"/);
});

test('plain comparison tables stay editable HTML and mixed table text survives point edit and rebuild', async () => {
  assert.equal(sample(5, '版本,特点\n甲,简单\n乙,灵活', '新旧方案对比表').route(), undefined);
  const { build, slide, project } = sample(5, '版本,耗时（ms）,状态\n甲,12,完成\n乙,18,待处理', '商业表格');
  const page = await build();
  const current: StudioSlide = { ...slide, ...preparePage(page).render({}), status: 'done' };
  const { root, section, key } = validateComposition(current);
  const path = [2, 3, 0];
  for (let child = root; child !== section;) {
    const parent = child.parentNode as typeof root;
    path.push(parent.childNodes.filter(n => 'tagName' in n && !['style', 'script'].includes(n.tagName)).indexOf(child));
    child = parent;
  }
  const ref = { slideId: slide.id, slideIndex: 5, label: '乙 · 状态', snippet: '待处理', blockId: 'table',
    partId: 'r2_value2', compositionRevision: 1, compositionKey: key, elementPath: path.reverse() };
  assert.equal(pointEditArgs(current, ref, '改成2 天内完成')?.operations[0].value, '2 天内完成');
  const prompt = '改成已上线';
  const args = pointEditArgs(current, ref, prompt)!;
  const change = planChartEdit(current, args, prompt, ref);
  const next = preparePage({ ...page, ...change, revision: 2 }).render({});
  assert.match(next.sectionHtml, />已上线</);
  const rebuilt = planSlideRoute(project, slide, { ...current, ...next });
  assert.ok(rebuilt?.kind === 'business');
  assert.deepEqual(rebuilt.spec.datasets, change.spec.datasets);
  for (const patch of [{ value: '   ' }, { columnId: 'category' }, { columnId: 'value' }, { rowId: 'r1' }]) {
    assert.throws(() => planChartEdit(current, { ...args, operations: [{ ...args.operations[0], ...patch }] }, prompt, ref));
  }
});

test('thin stacks have readable outside labels, with the original point binding', async () => {
  const page = await sample(1).build();
  for (const themeOverrides of chartPalettes) {
    const { sectionHtml } = preparePage({ ...page, themeOverrides }).render(sizes);
    const label = sectionHtml.match(/<text [^>]*>−4<\/text>/)?.[0] ?? '';
    assert.match(label, /data-chart-part="r2_value3"/);
    assert.ok(label.toLowerCase().includes('fill="' + resolveDeckThemeTokens(page.styleId, themeOverrides)['--ink'].toLowerCase() + '"'), label);
    assert.doesNotMatch(label, /text-anchor="middle"/);
  }
});
