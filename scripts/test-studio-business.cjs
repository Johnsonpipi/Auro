// npm run test:business, npm run test:finance -- [optional output directory]
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const JSZip = require('jszip');
const finance = process.argv.includes('--finance');
const fixture = require(finance ? './studio-finance-fixture.cjs' : './studio-business-fixture.cjs');
const suite = finance ? 'finance' : 'business';
const { output, run } = require('./studio-chart-env.cjs').chartSuite(suite);
const { renderChartPages } = require('../build/studio-charts/measure');
const { planSlideRoute } = require('../build/studio-charts/route');
const { generateBusinessPage } = require('../build/studio-charts/generate');
const { validateComposition } = require('../build/studio-charts/snapshot');
const { writeDeckHtmlFromProject, loadStudioProject } = require('../build/studio-store');
const { inspectStudioDeck, exportStudioDeckPptx, exportStudioDeckPdf } = require('../build/html-deck-inspector');
const { exportStudioDeckHtml } = require('../build/studio-html-export');

async function verify(styleId) {
  const p = fixture(suite + '-' + styleId, styleId);
  if (finance) {
    const ring = p.outline.slides[1];
    p.outline.slides.push({ ...ring, id: 'single', pointsMarkdown: '渠道,订单（单）\n直营,300', conclusion: '全部订单来自直营' },
      { ...ring, id: 'tiny', pointsMarkdown: '渠道,订单（单）\n直营,999999\n线上,1', conclusion: '线上渠道刚开始接单' });
  }
  const pages = await Promise.all(p.outline.slides.map((slide, i) => {
    const route = planSlideRoute(p, slide);
    assert.equal(route?.kind, 'business', route?.error || slide.title);
    return generateBusinessPage(route, p.outline, i, slide, async () => ({ title: slide.title, highlight: 'none' }));
  }));
  const compiled = await renderChartPages(p.id, pages);
  p.slides = compiled.map(({ composition, sectionHtml }, i) => ({
    ...p.outline.slides[i], composition, sectionHtml, status: 'done',
  }));
  p.phase = 'ready';
  await writeDeckHtmlFromProject(p);
  const saved = await loadStudioProject(p.id);
  saved.slides.forEach(validateComposition);
  const { report } = await inspectStudioDeck(p.id);
  assert.ok(report.ok, JSON.stringify([report.problems, report.residue]));
  const file = path.join(output, styleId + '.pptx');
  const out = await exportStudioDeckPptx(p.id, file);
  console.log(styleId, out.chartChecks.map(c => [c.slide, c.blockId, c.text, c.path, c.reason]), 'warnings', report.warnings.length, [...new Set(report.warnings.map(w => w.why))]);
  assert.equal(out.chartChecks.length, finance ? 7 : 13);
  assert.ok(out.chartChecks.every(c => !c.reason && !c.patch && c.text > 0));
  const plots = out.chartChecks.filter(c => c.blockId === 'chart');
  assert.equal(plots.length, finance ? 7 : 5);
  for (const c of plots) assert.ok(c.path > 0);
  const zip = await JSZip.loadAsync(fs.readFileSync(file));
  for (let n = 1; n <= pages.length; n++) {
    const xml = await zip.file('ppt/slides/slide' + n + '.xml').async('string');
    const groups = xml.match(/<p:grpSp>[\s\S]*?<\/p:grpSp>/g) || [];
    assert.equal(groups.length, pages[n - 1].spec.blocks.length);
    assert.doesNotMatch(groups.join(''), /<p:pic>|<a:blip\b/);
    if (finance) {
      if ([2, 6, 7].includes(n)) {
        const paths = groups[0].match(/<a:custGeom>[\s\S]*?<\/a:custGeom>/g) || [];
        assert.equal(paths.filter(p => p.includes('<a:cubicBezTo>')).length, ({2: 4, 6: 1, 7: 2})[n]);
      }
      if (n === 1) assert.match(xml, /<a:t>115<\/a:t>/);
      if (n === 3) assert.match(xml, /\+50%/);
      if (n === 5) assert.match(xml, /\+7\.5 个百分点/);
      if (n === 6) assert.match(xml, /100%<\/a:t>/);
      if (n === 7) assert.match(xml, /0\.0001%<\/a:t>/);
      continue;
    }
    if (n === 4) assert.match(xml, /<a:t>三月<\/a:t>/);
    if (n === 6) assert.match(xml, /<a:t>172 万元<\/a:t>/);
  }
  if (styleId === 'cobalt-white') {
    const htmlFile = path.join(output, suite + '.html');
    await exportStudioDeckHtml(p, htmlFile);
    const html = fs.readFileSync(htmlFile, 'utf8');
    assert.match(html, finance ? /期末现金余额/ : /季度经营看板/);
    assert.doesNotMatch(html, /"datasets"/);
    const pdf = path.join(output, suite + '.pdf');
    await exportStudioDeckPdf(p.id, pdf);
    assert.equal(fs.readFileSync(pdf).subarray(0, 4).toString(), '%PDF');
  }
}
run(async () => {
  await verify('cobalt-white');
  await verify('obsidian-editorial');
  console.log(suite + ' page checks passed');
});
