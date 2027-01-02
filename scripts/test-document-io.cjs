// Exercise the Windows PDF path even when the desktop smoke tests run on macOS.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { app, nativeImage } = require('electron');
const JSZip = require('jszip');

// No embedded font or ToUnicode map. The only ink on the page depends on the
// bundled UniGB-UCS2-H CMap, so a successful but blank JPEG fails the test.
function chinesePdf(text) {
  const hex = Buffer.from(text, 'utf16le').swap16().toString('hex');
  const ops = `BT /F1 32 Tf 32 130 Td <${hex}> Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 300] /Resources << /Font << /F1 4 0 R >> >> /Contents 6 0 R >>',
    '<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UCS2-H /DescendantFonts [5 0 R] >>',
    '<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 0 >> /FontDescriptor 7 0 R >>',
    `<< /Length ${ops.length} >>\nstream\n${ops}\nendstream`,
    '<< /Type /FontDescriptor /FontName /STSong-Light /FontBBox [-25 -254 1000 880] /Flags 6 /ItalicAngle 0 /Ascent 752 /Descent -271 /CapHeight 737 /StemV 58 >>',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((obj, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${obj}\nendobj\n`;
    return String(offset).padStart(10, '0') + ' 00000 n \n';
  });
  const count = objects.length + 1;
  return pdf + `xref\n0 ${count}\n0000000000 65535 f \n${offsets.join('')}trailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`;
}

async function checkPdf(root) {
  const file = path.join(root, '中文 汇报 #1.pdf');
  const heading = '企业市场报告年度汇总';
  await fs.writeFile(file, chinesePdf(heading));
  const [page] = await require('../build/pdf-slides').readPdfSlidesWithPdfJs(file);
  assert.equal(page.text, heading);
  const brief = await require('../build/brief-reader').readBriefFile(file, { platform: 'win32' });
  assert.equal(brief.text, `[P1]\n${heading}`);
  const jpeg = await require('../build/pdf-image').renderPdfPageJpegCrossPlatform(file, 1);
  assert.ok(jpeg, 'Failed to render Chinese PDF');
  const image = nativeImage.createFromBuffer(Buffer.from(jpeg, 'base64'));
  assert.equal(image.getSize().width, 960);
  assert.ok(image.toBitmap().filter(v => v < 200).length > 1000, 'Chinese PDF page is blank');
  console.log('Chinese PDF text, brief import and offline page rendering passed');
}

async function checkPptx(root) {
  const { writeDeckHtmlFromProject, studioAssetsDir } = require('../build/studio-store');
  const { exportStudioDeckPptx } = require('../build/html-deck-inspector');
  const id = 'test-generated';
  const stamp = new Date().toISOString();
  const meta = { id: 's1', layoutId: 'cover', chapter: '汇报', title: '预算', conclusion: '', budgetSec: 60 };
  const sectionHtml = `<section data-layout="cover">
    <style>.budget::before{content:"预算上限";color:#f00}</style>
    <p class="budget" style="position:absolute;left:200px;top:160px;font-size:48px">1000 元</p>
    <ol start="8" style="position:absolute;left:200px;top:400px">
      <li style="display:list-item;list-style:decimal outside;font-size:44px">拨款</li>
      <li style="display:list-item;list-style:decimal outside;font-size:44px">验收</li>
    </ol></section>`;
  const project = {
    id, kind: 'deck', phase: 'ready', deckVersion: 0, messages: [], revisions: {}, createdAt: stamp, updatedAt: stamp,
    title: '导出验证', brief: { background: '', notes: '', files: [] },
    outline: { styleId: 'cobalt-white', brandName: 'Auro', projectName: '导出验证', boundaries: [], audience: '',
      talkSec: 60, qaSec: 0, positioning: '', coreBase: '', slides: [{ ...meta, pointsMarkdown: '', visualBrief: '', speakerIntent: '' }] },
    slides: [{ ...meta, status: 'done', sectionHtml }],
  };
  await writeDeckHtmlFromProject(project);
  const file = path.join(root, '有序列表 #1.pptx');
  const result = await exportStudioDeckPptx(id, file, { fallbackFont: 'Microsoft YaHei' });
  assert.deepEqual(result.warnings, []);
  const zip = await JSZip.loadAsync(await fs.readFile(file), { checkCRC32: true });
  const xml = await zip.file('ppt/slides/slide1.xml').async('string');
  for (const text of ['1000 元', '拨款', '验收']) assert.ok(xml.includes(text), 'Missing editable text: ' + text);
  const overlays = zip.file(/^ppt\/media\/.*\.png$/);
  assert.equal(overlays.length, 3, 'Expected a CSS label and two different list markers');
  for (const image of overlays) {
    const png = nativeImage.createFromBuffer(await image.async('nodebuffer'));
    const alpha = png.toBitmap().filter((_, i) => i % 4 === 3);
    assert.ok(alpha.includes(0) && alpha.filter(v => v > 128).length > 80, 'Empty or opaque overlay');
  }
  // The same generated label must survive a large negative offset. A hidden sibling
  // and a layout-only clearfix must contribute neither ink nor warnings.
  const labels = `<section><style>
    .cost::before{content:"年度预算上限";position:absolute;white-space:nowrap;left:-150px;top:0;color:red}
    .cost::after{content:"机密";visibility:hidden;color:blue}
    .control::before{left:0}
    .fix::after{content:"";display:table;clear:both}
    </style>
    <p class="cost" style="position:absolute;left:440px;top:180px;font-size:36px">金额</p>
    <p class="cost control" style="position:absolute;left:440px;top:380px;font-size:36px">金额</p>
    <p class="fix">备注</p>
    <img src="assets/同比增长10%.png" width="100" height="100"></section>`;
  const asset = nativeImage.createFromBitmap(Buffer.alloc(16 * 16 * 4, 255), { width: 16, height: 16 });
  await fs.writeFile(path.join(studioAssetsDir(id), '同比增长10%.png'), asset.toPNG());
  await writeDeckHtmlFromProject({ ...project, slides: [{ ...project.slides[0], sectionHtml: labels }] });
  const checked = await exportStudioDeckPptx(id, file, { fallbackFont: 'Microsoft YaHei' });
  assert.deepEqual(checked.warnings, []);
  assert.equal(checked.counts.pic, 1);
  assert.equal(checked.counts.patch, 2);
  const checkedZip = await JSZip.loadAsync(await fs.readFile(file), { checkCRC32: true });
  const redCounts = [];
  for (const image of checkedZip.file(/^ppt\/media\/.*\.png$/)) {
    const pixels = nativeImage.createFromBuffer(await image.async('nodebuffer')).toBitmap();
    let red = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      if (pixels[i + 3] < 128) continue;
      assert.ok(pixels[i] <= pixels[i + 2] + 50, 'Hidden label was exported');
      if (pixels[i + 2] > pixels[i] + 50) red++;
    }
    if (red) redCounts.push(red);
  }
  // Identical PNGs share one media entry in the PPTX package.
  assert.ok(redCounts.length && Math.min(...redCounts) > 0.95 * Math.max(...redCounts), 'Label was clipped');
  // A real omission must reach both export entry points as a warning with a page number.
  const missing = '<section><img alt="封面图" src="assets/missing.png" width="128" height="128"></section>';
  await writeDeckHtmlFromProject({ ...project, slides: [{ ...project.slides[0], sectionHtml: missing }] });
  const { StudioService } = require('../build/studio-service');
  const service = new StudioService();
  const notices = [];
  service.on('notice', e => notices.push(e));
  await service.exportPptx(path.join(root, '缺失图片.pptx'), id);
  assert.ok(notices.some(e => e.kind === 'warning' && e.text.includes('第 1 页')), JSON.stringify(notices));
  assert.ok(!notices.some(e => e.kind === 'success'));
  console.log('PPTX generated labels, list markers, editable text and missing image warning passed');
}

exports.run = async root => {
  require('./studio-chart-env.cjs').configureProfile(root);
  require('../build/studio-protocol').registerStudioSchemePrivileges();
  app.on('window-all-closed', () => {});
  await app.whenReady();
  await checkPdf(root);
  await checkPptx(root);
};
