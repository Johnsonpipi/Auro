import { renderColumn } from './test-support/chart-render';
import { setUiLocale } from './i18n';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateBusinessPage, generateColumnPage } from './studio-charts/generate';
import { parseModelJson } from './llm-json';
import { isSlideUpToDateDone } from './studio-slide-jobs';
import { planSlideRoute } from './studio-charts/route';
import { preparePage } from './studio-charts/render';
import { resolveComposition } from './studio-charts/model';
import { businessLines, resolveBusiness } from './studio-charts/business';
import { chartQuantity } from './studio-charts/units';
import { planChartEdit } from './studio-charts/edit';
import { sourceChanged, slideView, validateComposition } from './studio-charts/snapshot';
import type { StudioOutlineSlide, StudioProject, StudioSlide } from './types';

const table = '|季度|收入（万元）|\n|---|---:|\n|Q1|120|\n|Q2|150|\n|Q3|165|\n|Q4|180|';
const good = { title: '季度收入', headline: '收入表现', highlight: 'max' };
function sample(pointsMarkdown = table) {
  const slide: StudioOutlineSlide = { id: 'p1', layoutId: 'auto', chapter: '年度经营', title: '季度收入表现',
    conclusion: '第四季度收入达到 180 万元', budgetSec: 60, pointsMarkdown, visualBrief: '柱状图', speakerIntent: '' };
  const project: StudioProject = { id: 'example', kind: 'deck', phase: 'outline', deckVersion: 0, title: '', createdAt: '',
    updatedAt: '', messages: [], slides: [], revisions: {}, brief: { notes: '', background: '', files: [] },
    outline: { slides: [slide], styleId: 'cobalt-white', projectName: '年度回顾', brandName: '团队', positioning: '',
      audience: '', coreBase: '', boundaries: [], talkSec: 60, qaSec: 0 } };
  const route = () => planSlideRoute(project, slide);
  const column = () => {
    const r = route();
    assert.ok(r?.kind === 'column', JSON.stringify(r));
    return r;
  };
  const build = (ask: (s: string) => Promise<Record<string, unknown>> = async () => good) =>
    generateColumnPage(column(), project.outline!, 0, slide, ask);
  return { slide, project, route, column, build };
}

test('chart labels follow the original deck language across edits and exports', async () => {
  const { build, slide, project } = sample('Quarter,Revenue (USD)\nQ1,120\nQ2,150\nQ3,165\nQ4,180');
  Object.assign(slide, { title: 'Quarterly revenue', chapter: 'Results', visualBrief: 'Column chart', conclusion: 'Revenue rose by 50%' });
  Object.assign(project.outline!, { brandName: 'Auro', projectName: 'Review' });
  setUiLocale('en');
  try {
    const page = await build(async () => ({ title: 'Revenue', headline: 'Growth', highlight: 'max' }));
    const original = renderColumn(page);
    assert.match(original.sectionHtml, /Q1 to Q4/);
    assert.doesNotMatch(original.sectionHtml.replace(/<[^>]*>/g, ''), /\p{Script=Han}/u);
    setUiLocale('zh-CN');
    assert.equal(renderColumn(page).sectionHtml, original.sectionHtml);
    const current: StudioSlide = { ...slide, ...original, status: 'done' };
    const result = planChartEdit(current, {
      slideId: slide.id, key: validateComposition(current).key, revision: 1, blockId: 'chart', syncLinked: true,
      operations: [{ op: 'setValue', datasetId: 't1', columnId: 'value', rowId: 'r4', value: '192' }],
    }, 'Set Q4 to 192 and sync linked metrics');
    assert.equal(result.spec.layout, 'split-4-8');
    assert.equal(resolveComposition(result.spec).metricLabel, 'Growth');
    assert.equal(result.conclusion, 'Revenue rose by 60%');
  } finally {
    setUiLocale('zh-CN');
  }
});

test('English units preserve scales, brackets and numeric values through import and rendering', async () => {
  setUiLocale('en');
  try {
    for (const unit of ['USD million', 'USD M', 'USD in millions', 'millions USD', 'GBP', 'EUR billion', 'users']) {
      for (const source of [`Quarter,Revenue (${unit})\nQ1,120\nQ2,150`,
        `Units: ${unit}\nQuarter,Revenue\nQ1,120\nQ2,150`, `Q1: 120 ${unit}\nQ2: 150 ${unit}`]) {
        const { dataset } = sample(source).column();
        assert.equal(dataset.columns[1].unit, unit, source);
        const cell = dataset.rows[0].cells.value;
        assert.equal(cell.kind, 'number');
        assert.equal(cell.value, '120');
      }
    }
    assert.equal(sample('Quarter,Revenue (USD million)\nQ1,120 USD\nQ2,150 USD').route()?.kind, 'missing');
    assert.equal(chartQuantity('−12', '$', 'en'), '−$12');
    const { slide, project, route } = sample('Year,Revenue (USD),Margin (%)\n2025,120,25\n2026,150,30');
    Object.assign(slide, { chapter: 'Sales', title: 'Annual results', visualBrief: 'Table with KPI cards', conclusion: 'Sales grew' });
    Object.assign(project.outline!, { brandName: 'Auro', projectName: 'Review' });
    const planned = route();
    assert.ok(planned?.kind === 'business');
    const page = await generateBusinessPage(planned, project.outline!, 0, slide, async () => ({ title: 'Results', highlight: 'none' }));
    setUiLocale('zh-CN');
    const html = preparePage(page).render({}).sectionHtml;
    assert.match(html, /Revenue \(USD\)/);
    assert.match(html, /Margin \(%\)/);
    assert.doesNotMatch(html.replace(/<!--[\s\S]*?-->/g, ''), /[（）\p{Script=Han}]/u);
    assert.ok(page.spec.layout !== 'split-4-8');
    const lines = businessLines(resolveBusiness(page.spec)).join(' ');
    assert.match(lines, /150 USD/);
    assert.match(lines, /30%/);
  } finally {
    setUiLocale('zh-CN');
  }
});

test('an approved table binds the original numbers and allows subsequent linked edits', async () => {
  const { build, slide, project } = sample();
  slide.conclusion += '，较年初增长 50%';
  const page = await build();
  const { composition, sectionHtml } = renderColumn(page);
  const current: StudioSlide = { ...slide, composition, sectionHtml, status: 'done' };
  const { data, key } = validateComposition(current);
  assert.ok('points' in data);
  assert.deepEqual(data.points.map(p => p.value), [120, 150, 165, 180]);
  assert.equal(data.metricValue, '+50%');
  assert.equal(data.points[3].highlighted, true);
  const next = planChartEdit(current, { slideId: slide.id, key, revision: 1, blockId: 'chart', syncLinked: true,
    operations: [{ op: 'setValue', datasetId: 't1', columnId: 'value', rowId: 'r4', value: '192' }] }, '请同步更新本页关联指标');
  assert.equal(next.spec.layout, 'split-4-8');
  assert.equal(resolveComposition(next.spec).metricValue, '+60%');
  assert.equal(next.conclusion, '第四季度收入达到 192 万元，较年初增长 60%');
  const edited = { ...current, composition: { ...composition, spec: next.spec } };
  const rebuild = planSlideRoute(project, slide, edited);
  assert.ok(rebuild?.kind === 'column');
  assert.equal(rebuild.revision, 2);
  assert.deepEqual(rebuild.dataset.rows[3].cells.value, next.spec.datasets[0].rows[3].cells.value);
  slide.pointsMarkdown = slide.pointsMarkdown.replace('180', '201');
  const changed = planSlideRoute(project, slide, edited);
  assert.ok(changed?.kind === 'column');
  assert.deepEqual(changed.dataset.rows[3].cells.value, { kind: 'number', original: '201', value: '201' });
  assert.deepEqual(next.spec.datasets[0].rows[3].cells.value, { kind: 'number', original: '180', value: '192', edited: true });
});

test('CSV, TSV, key-value pairs and unit conversion keep exact values', async () => {
  for (const input of ['季度,收入（万元）\nQ1,1200000元\nQ2,180万元', '季度\t收入（万元）\nQ1\t120.00\nQ2\t180',
    'Q1：120万元，Q2：180万元', '- Q1 120万元\n- Q2 180万元']) {
    const data = resolveComposition((await sample(input).build()).spec);
    assert.deepEqual(data.points.map(p => p.value), [120, 180]);
    assert.equal(data.unit, '万元');
  }
  const percent = await sample('季度,转化率（%）\nQ1,12.5%\nQ2,16.25%').build();
  assert.deepEqual(percent.spec.datasets[0].rows[0].cells.value, { kind: 'number', original: '12.5%', value: '0.125' });
  assert.equal(resolveComposition(percent.spec).metricValue, '3.75');
  assert.equal(resolveComposition(percent.spec).points[1].display, '16.25');
});

test('article, explicit layout, user media and template bypass the column generator', () => {
  const { slide, project, route } = sample();
  for (const layoutId of ['cover', 'chapter', 'toc', 'closing', 'cards-3']) {
    assert.equal(planSlideRoute(project, { ...slide, layoutId }), undefined);
  }
  for (const visualBrief of ['用原图截图', '视频', '不要饼图', '不要环形图', '架构图', '流程图', '泳道图', '时间线', '四象限', '纯文字', '不要柱形图']) {
    assert.equal(planSlideRoute(project, { ...slide, visualBrief }), undefined);
  }
  assert.equal(planSlideRoute(project, slide, { ...slide, status: 'done', sectionHtml: '<section><image-slot src="assets/a.png"></image-slot></section>' }), undefined);
  assert.equal(planSlideRoute(project, { ...slide, pointsMarkdown: '整理客户反馈', visualBrief: '文字卡片' }), undefined);
  assert.equal(planSlideRoute(project, { ...slide, layoutId: 'custom', visualBrief: '' })?.kind, 'column');
  assert.equal(sample('季度,收入,成本\nQ1,20,10\nQ2,30,12').route()?.kind, 'missing');
  assert.equal(planSlideRoute(project, { ...slide, visualBrief: '双系列堆叠柱形图' })?.kind, 'missing');
  assert.equal(planSlideRoute(project, { ...slide, visualBrief: '用表格呈现' })?.kind, 'business');
  project.kind = 'template';
  assert.equal(route(), undefined);
});

test('explicit charts report missing rows, missing units and data conflicts instead of asking for HTML', () => {
  for (const input of ['', table.replace('150', '—'), table.replace('150', '150美元'), table.replace('（万元）', ''), table.replace('Q2', 'Q1')]) {
    assert.equal(sample(input).route()?.kind, 'missing');
  }
  const { route, project } = sample();
  project.brief.notes = table.replace('165', '170');
  assert.equal(route()?.kind, 'missing');
});

test('file references are page-local and track only the source range', async () => {
  const { project, build, slide } = sample('');
  const file = { name: '销售.csv', text: '季度,收入（万元）\nQ1,120\nQ4,180\n\n脚注', chars: 30 };
  project.brief.files.push(file);
  const page = await build();
  const { composition, sectionHtml } = renderColumn(page);
  const current: StudioSlide = { ...slide, status: 'done', composition, sectionHtml };
  assert.equal(composition.spec.datasets[0].source?.lastLine, 3);
  file.text += '修订';
  assert.equal(sourceChanged(current, project.brief), false);
  assert.equal(isSlideUpToDateDone(current, project.outline!.styleId, slide, project.brief), true);
  file.text = file.text.replace('180', '182');
  assert.ok(sourceChanged(current, project.brief));
  assert.ok(slideView(current, project.brief).componentInfo?.sourceChanged);
  assert.equal(isSlideUpToDateDone(current, project.outline!.styleId, slide, project.brief), false);
  const ordinary = { ...current, composition: undefined };
  assert.equal(isSlideUpToDateDone(ordinary, project.outline!.styleId, slide, project.brief), true);
});

test('one directed correction uses the same source, invalid binding and transport errors do not fall through to HTML', async () => {
  const { build } = sample();
  const prompts: string[] = [];
  const page = await build(async msg => {
    prompts.push(msg);
    return prompts.length === 1 ? { ...good, highlight: 'bogus' } : { ...good, highlight: 'r3' };
  });
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /highlight.*r3/);
  assert.equal(resolveComposition(page.spec).points[2].highlighted, true);
  for (const invalid of [{ title: '收入 999 万元' }, { headline: '<b>收入</b>' }, { css: 'red' }, { highlight: 'r99' }, { highlight: ['r1'] }]) {
    let calls = 0;
    await assert.rejects(build(async () => { calls++; return { ...good, ...invalid }; }), /柱图生成失败/);
    assert.equal(calls, 2);
  }
  const broken: string[] = [];
  await build(async msg => {
    broken.push(msg);
    return broken.length === 1 ? parseModelJson('{"title":') : good;
  });
  assert.equal(broken.length, 2);
  assert.match(broken[1], /完整.*JSON/);
  let calls = 0;
  await assert.rejects(build(async () => { calls++; throw new Error('offline'); }), /offline/);
  assert.equal(calls, 1);
});

test('local claims match equivalent source decimals and do not silently skip missing categories', () => {
  const { project, column, route } = sample();
  project.brief.files.push({ name: '收入.csv', text: '季度,收入（万元）\nQ1,120.0\nQ2,150\nQ3,165\nQ4,180', chars: 41 });
  assert.equal(column().dataset.source?.name, '收入.csv');
  project.brief.files[0].text = project.brief.files[0].text.replace('120.0', '100.0');
  assert.equal(route()?.kind, 'missing');
  for (const points of ['Q1：120万元，Q2：暂无，Q3：160万元', 'Q1,100万元\nQ2,120万元\nQ3,180万元']) {
    assert.equal(sample(points).route()?.kind, 'missing');
  }
  const noTable = sample('');
  noTable.project.brief.notes = '门店数：12家，客户数：50家';
  assert.equal(noTable.route()?.kind, 'missing');
  const recall = planSlideRoute(noTable.project, noTable.slide, undefined, '', table);
  assert.equal(recall?.kind, 'column');
  const prompt = planSlideRoute(noTable.project, noTable.slide, undefined, '收入：Q1 120万元，Q2 180万元。');
  assert.equal(prompt?.kind, 'column');
});

test('pie charts use ECharts with stable row identities while diagrams stay on the HTML route', async () => {
  const { slide, project } = sample();
  slide.visualBrief = '收入占比饼图';
  const route = planSlideRoute(project, slide);
  assert.ok(route?.kind === 'business');
  const page = await generateBusinessPage(route, project.outline!, 0, slide, async () => ({ title: '季度分布', highlight: 'none' }));
  const { sectionHtml } = preparePage(page).render({ chart: { width: 1760, height: 650 } });
  assert.match(sectionHtml, /data-echarts="pie"/);
  assert.equal((sectionHtml.match(/data-chart-row=/g) || []).length, 4);
  assert.match(sectionHtml, /<text [^>]*data-chart-part="r2_value"[^>]*>Q2/);
  assert.doesNotMatch(sectionHtml, /<script|<style|<canvas|<image |zr\d+-|ecmeta_|http[s]?:\/\/[^w]/);
});

test('local table scopes source comparisons to the same fields and categories', () => {
  const { project, column, route } = sample();
  project.brief.notes = '大区,收入（万元）\n华东,850\n华西,960';
  project.brief.background = '季度,收入（万元）\n去年Q1,20\n去年Q2,80';
  project.brief.files.push({ name: '收入.csv', text: '大区,收入\n全国,180', chars: 12 });
  assert.equal(column().dataset.source?.name, '大纲');
  project.brief.files[0].text += '\n\n' + table;
  assert.equal(column().dataset.source?.firstLine, 4);
  project.brief.files[0].text = '季度,收入（万元）\nQ4,180\nQ1,120\nQ3,165\nQ2,150';
  assert.equal(column().dataset.source?.lastLine, 5);
  assert.deepEqual(column().dataset.rows[3].cells.category, { kind: 'text', value: 'Q4' });
  project.brief.files[0].text = project.brief.files[0].text.replace('165', '166');
  assert.equal(route()?.kind, 'missing');
});

test('engineering units work in column headers, per-value lists and unit declarations', () => {
  for (const unit of ['ms', 'QPS', 'GB', 'kW', '㎡', 'm²', 'MB/s', '％']) {
    for (const points of [`版本,延迟（${unit}）\n甲,12\n乙,18`, `甲：12${unit}，乙：18${unit}`,
      `单位：${unit}\n版本,延迟\n甲,12\n乙,18`]) {
      const { dataset } = sample(points).column();
      assert.equal(dataset.columns[1].unit, unit.replace('％', '%'));
    }
  }
  assert.equal(sample('版本,耗时（ms）\n甲,12GB\n乙,18ms').route()?.kind, 'missing');
});

test('column captions accept ASCII minus and refresh only still-linked fields', async () => {
  const { build, slide } = sample('季度,收入（万元）\nQ1,120\nQ2,-15');
  slide.conclusion = '净额 -15 万元';
  slide.title = '期末 -15 万元';
  const page = await build();
  const rendered = renderColumn(page);
  const current: StudioSlide = { ...slide, ...rendered, status: 'done' };
  const edit = () => planChartEdit(current, { slideId: slide.id, revision: 1, key: validateComposition(current).key,
    blockId: 'chart', syncLinked: true, operations: [{ op: 'setValue', rowId: 'r2', datasetId: 't1', columnId: 'value', value: '20' }] },
    '同步更新标题和结论');
  assert.equal(edit().conclusion, '净额 20 万元');
  current.title += '（续）';
  assert.equal(edit().title, current.title);
  current.title = slide.title;
  current.sectionHtml = current.sectionHtml.replace('>' + slide.title + '<', '>手写标题<');
  assert.match(edit().shellHtml!, /手写标题/);
  assert.equal(edit().spec.captions?.title, undefined);
  assert.equal(edit().conclusion, '净额 20 万元');
});
