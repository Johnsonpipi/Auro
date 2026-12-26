import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseFragment } from 'parse5';
import { BUILTIN_STYLE_IDS, sanitizeSectionHtml } from './ppt-styles';
import { preparePage } from './studio-charts/render';
import { ChartError, resolveComposition, type ChartPage } from './studio-charts/model';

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
