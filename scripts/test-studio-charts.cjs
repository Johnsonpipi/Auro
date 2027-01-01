// npm run test:column [-- <output-directory>]
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const JSZip = require('jszip');
const { output, run } = require('./studio-chart-env.cjs').chartSuite('column');
const fixture = require('./studio-chart-fixture.cjs');

const { writeDeckHtmlFromProject } = require('../build/studio-store');
const { inspectStudioDeck, exportStudioDeckPptx, exportStudioDeckPdf, captureStudioSlideScreenshot } = require('../build/html-deck-inspector');
const { exportStudioDeckHtml } = require('../build/studio-html-export');
const { renderChartPages } = require('../build/studio-charts/measure');

function bounds(shape) {
  const [, x, y, w, h] = shape.match(/<a:off x="(\d+)" y="(\d+)"\/><a:ext cx="(\d+)" cy="(\d+)"\/>/).map(Number);
  return { center: x + w / 2, y, h };
}

async function inspectPackage(file, english = false) {
  const zip = await JSZip.loadAsync(fs.readFileSync(file));
  const xml = await zip.file('ppt/slides/slide1.xml').async('string');
  const groups = xml.match(/<p:grpSp>[\s\S]*?<\/p:grpSp>/g) || [];
  const chart = groups.find(g => g.includes(english ? 'Revenue · Column chart' : '季度收入 · 柱状图'));
  const insight = groups.find(g => g.includes(english ? 'name="Insight"' : 'name="结论卡"'));
  if (english) {
    assert.doesNotMatch(xml, /<a:t>[^<]*[一-龥]/);
    assert.match(xml, /Q1 to Q4/);
  }
  assert.ok(chart && insight, 'Expected two named component groups');
  assert.doesNotMatch(chart + insight, /<p:pic>|<a:blip\b/);
  assert.match(insight, /<a:t>\+50%<\/a:t>/);
  const objects = chart.match(/<p:sp>[\s\S]*?<\/p:sp>/g) || [];
  const bars = objects.filter(s => s.includes('<a:custGeom') && /name="Q[1-4]"/.test(s));
  const labels = objects.filter(s => s.includes('txBox="1"'));
  assert.equal(bars.length, 4, 'Expected four independent paths');
  for (const [i, value] of [120, 150, 165, 180].entries()) {
    const bar = bounds(bars[i]);
    assert.ok(Math.abs(bar.h / bounds(bars[0]).h - value / 120) < 0.001);
    assert.doesNotMatch(bars[i], /<p:txBody>/);
    // Q2 shares "150" with a tick. Only a separate text box over the matching bar counts.
    const aligned = labels.filter(s => Math.abs(bounds(s).center - bar.center) < 12700);
    assert.equal(aligned.length, 2);
    assert.ok(aligned.some(s => s.includes(`<a:t>${value}</a:t>`) && bounds(s).y < bar.y), 'Missing number ' + value);
    assert.ok(aligned.some(s => s.includes(`<a:t>Q${i + 1}</a:t>`) && bounds(s).y > bar.y + bar.h));
  }
  return chart;
}

async function check(styleId, english = false) {
  const page = fixture(styleId);
  const stem = styleId + (english ? '-en' : '');
  if (english) {
    Object.assign(page, {
      title: 'Revenue rose 50% in a year', chapter: 'Revenue', projectName: 'Year in review', brandName: 'Auro',
      conclusion: 'Revenue rose from USD 120 in Q1 to USD 180 in Q4.',
    });
    page.spec.locale = 'en';
    delete page.spec.captions;
    page.spec.blocks[0].headline = 'Annual change';
    page.spec.blocks[1].title = 'Revenue';
    page.spec.datasets[0].columns[0].label = 'Quarter';
    Object.assign(page.spec.datasets[0].columns[1], { label: 'Revenue', unit: 'USD' });
  }
  const id = 'test-' + stem;
  const [result] = await renderChartPages(id, [page]);
  const { sectionHtml, composition } = result;
  const stamp = new Date().toISOString();
  const slide = { id: 'revenue', layoutId: 'auto', chapter: page.chapter, title: page.title,
    conclusion: page.conclusion, budgetSec: 30, status: 'done', composition, sectionHtml };
  const project = {
    id, phase: 'ready', deckVersion: 0, messages: [], revisions: {}, createdAt: stamp, updatedAt: stamp,
    title: page.projectName, brief: { background: '', notes: '', files: [] },
    outline: { styleId, brandName: page.brandName, projectName: page.projectName,
      boundaries: [], audience: '管理层', talkSec: 30, qaSec: 0, positioning: '', coreBase: '',
      slides: [{ id: slide.id, title: slide.title, chapter: slide.chapter, layoutId: slide.layoutId, conclusion: slide.conclusion, budgetSec: 30, pointsMarkdown: '', visualBrief: '', speakerIntent: '' }] },
    slides: [slide],
  };
  await writeDeckHtmlFromProject(project);
  const { report } = await inspectStudioDeck(id);
  assert.ok(report.ok, JSON.stringify(report));
  if (english) assert.deepEqual(report.warnings.filter(item => /contrast/i.test(item.why)), [], stem);
  const file = path.join(output, stem + '.pptx');
  const exported = await exportStudioDeckPptx(id, file);
  console.log(styleId, exported.counts, exported.chartChecks, report.warnings.map(w => [w.why, w.text]));
  assert.deepEqual(exported.chartChecks.map(c => c.blockId), ['growth', 'income']);
  for (const check of exported.chartChecks) {
    assert.equal(check.reason, undefined);
    assert.equal(check.patch, 0);
    if (check.blockId === 'income') assert.ok(check.path >= 4);
    assert.ok(check.shape + check.path > 0 && check.text > 0);
  }
  const chart = await inspectPackage(file, english);
  const htmlFile = path.join(output, stem + '.html');
  const pdfFile = path.join(output, stem + '.pdf');
  await exportStudioDeckHtml(project, htmlFile);
  const html = fs.readFileSync(htmlFile, 'utf8');
  if (english) {
    assert.match(html, /<html lang="en"/);
    assert.match(html, /data-auro-language="en"/);
  }
  assert.equal((html.match(/data-chart-row="/g) || []).length, 4);
  assert.match(html, />\+50%</);
  await exportStudioDeckPdf(id, pdfFile);
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const pdf = await getDocument({ data: new Uint8Array(fs.readFileSync(pdfFile)) }).promise;
  try {
    assert.equal(pdf.numPages, 1);
    const text = (await (await pdf.getPage(1)).getTextContent()).items.map(i => i.str).join('');
    if (english) {
      assert.match(text, /Revenue/);
      assert.doesNotMatch(text, /[一-龥]/);
    }
    for (const value of ['+50%', '120', '150', '165', '180']) assert.ok(text.includes(value), 'PDF missing ' + value);
  } finally {
    await pdf.destroy();
  }
  const preview = await captureStudioSlideScreenshot(id, 0);
  fs.writeFileSync(path.join(output, stem + '.jpg'), Buffer.from(preview.base64Jpeg, 'base64'));
  if (styleId === 'cobalt-white' && !english) {
    // An unsupported transform on an ancestor skips the entire normal block traversal.
    // Neither component should be reported as successfully exported in that case.
    const raster = sectionHtml.replace('data-chart-root="split-4-8" style="',
      'data-chart-root="split-4-8" style="transform:scale(0.99);');
    assert.notEqual(raster, sectionHtml);
    await writeDeckHtmlFromProject({ ...project, slides: [{ ...slide, composition: undefined, sectionHtml: raster }] });
    const degraded = await exportStudioDeckPptx(id, path.join(output, 'fallback-test.pptx'));
    assert.equal(degraded.chartChecks.length, 2);
    assert.ok(degraded.chartChecks.every(c => c.patch && c.reason && !c.text && !c.path));
  }
  return chart;
}

run(async () => {
  const cobalt = await check('cobalt-white');
  const ink = await check('obsidian-editorial');
  assert.notEqual(ink, cobalt);
  require('../build/i18n').setUiLocale('en');
  for (const id of require('../build/ppt-styles').BUILTIN_STYLE_IDS) await check(id, true);
  console.log('Chart PPTX checks passed');
});
