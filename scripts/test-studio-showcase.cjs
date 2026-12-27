// npm run test:showcase -- [output-directory]
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const JSZip = require('jszip');
const { output, run } = require('./studio-chart-env.cjs').chartSuite('showcase');
const { studioAssetsDir, writeDeckHtmlFromProject } = require('../build/studio-store');
const { compileShowcasePage, SHOWCASE_RENDERER_VERSION } = require('../build/studio-showcase');
const { encodePng } = require('../build/studio-pptx-export');
const { exportStudioDeckPptx } = require('../build/html-deck-inspector');

// A local bitmap with two controls at the marker coordinates. The original bytes
// must survive export as a standalone media item, without chrome or annotations.
function screenshot() {
  const pixels = Buffer.alloc(960 * 600 * 4, 255);
  function rect(x, y, w, h, rgb) {
    const color = Buffer.from(rgb + 'ff', 'hex');
    for (let i = y; i < y + h; i++) pixels.fill(color, (i * 960 + x) * 4, (i * 960 + x + w) * 4);
  }
  rect(0, 0, 960, 600, 'eff3f9');
  rect(0, 0, 190, 600, '1a2a49');
  rect(24, 120, 144, 42, '3274f0');
  for (let i = 0; i < 5; i++) rect(40, 138 + 56 * i, 66 + (i % 3) * 17, 8, 'e2ebfb');
  rect(222, 60, 155, 18, '1e325d');
  rect(758, 48, 144, 51, '1371fb');
  rect(789, 69, 78, 8, 'ffffff');
  rect(222, 140, 682, 418, 'ffffff');
  [74, 126, 93, 157, 188, 206, 192, 237].forEach((h, i) => rect(260 + i * 78, 505 - h, 54, h, '407aef'));
  return encodePng(960, 600, pixels);
}

run(async () => {
  const id = 'test-showcase-export';
  const image = screenshot();
  fs.mkdirSync(studioAssetsDir(id), { recursive: true });
  fs.writeFileSync(path.join(studioAssetsDir(id), 'screen.png'), image);
  const asset = { id: 'window', asset: 'assets/screen.png', mediaType: 'image', assetWidth: 960, assetHeight: 600 };
  const specs = [
    { layout: 'split-7-5', blocks: [
      { ...asset, kind: 'ui-callout', chrome: 'macos', windowTitle: '产品控制台', markers: [
        { num: 1, label: '进入工作台', box: [0.025, 0.2, 0.15, 0.07], anchor: 'top-left' },
        { num: 2, label: '同步数据', box: [0.79, 0.08, 0.15, 0.085], anchor: 'top-right' },
      ] },
      { id: 'steps', kind: 'step-rail', title: '准备与同步', steps: [
        { num: 1, action: '打开左侧工作台', expected: '显示工作区概览' },
        { num: 2, action: '点击右上角同步', expected: '等待当前队列更新' },
      ], notice: { tone: 'tip', text: '本项目使用本地测试数据。' } },
    ] },
    { layout: 'full', blocks: [
      { ...asset, kind: 'window-frame', chrome: 'browser', urlText: 'app.workspace.local', caption: '同步完成后的工作区概览' },
    ] },
  ];
  const stamp = new Date().toISOString();
  const theme = { styleId: 'cobalt-white', brandName: '星桥', projectName: '星桥操作手册' };
  const outline = ['连接工作区并同步数据', '确认同步结果'].map((title, i) => ({
    id: 'page-' + i, title, chapter: '使用指南', layoutId: 'auto', chromeMode: 'compact',
    conclusion: '', budgetSec: 50, pointsMarkdown: '', visualBrief: '', speakerIntent: '',
  }));
  const slides = outline.map((s, i) => ({ ...s, status: 'done', ...compileShowcasePage({
    ...theme, ...s, slideId: s.id, slideIndex: i, totalSlides: outline.length,
    spec: { version: SHOWCASE_RENDERER_VERSION, ...specs[i] },
  }) }));
  const project = {
    id, kind: 'deck', phase: 'ready', deckVersion: 0, messages: [], revisions: {}, createdAt: stamp, updatedAt: stamp,
    title: theme.projectName, brief: { background: '', notes: '', files: [] },
    outline: { ...theme, boundaries: [], audience: '新用户', talkSec: 100, qaSec: 0, positioning: '', coreBase: '', slides: outline },
    slides,
  };
  await writeDeckHtmlFromProject(project);
  const file = path.join(output, 'showcase.pptx');
  const result = await exportStudioDeckPptx(id, file);
  console.log(result.counts, result.notes);
  assert.deepEqual(result.chartChecks.map(c => c.blockId), ['window', 'steps', 'window']);
  assert.ok(result.chartChecks.every(c => !c.reason && !c.patch), JSON.stringify(result.chartChecks));
  assert.equal(result.counts.patch, 0);
  assert.equal(result.counts.pic, 2);
  const zip = await JSZip.loadAsync(fs.readFileSync(file));
  const groups = async n => (await zip.file('ppt/slides/slide' + n + '.xml').async('string')).match(/<p:grpSp>.*?<\/p:grpSp>/gs) || [];
  const first = await groups(1);
  assert.equal(first.length, 2);
  const [screen, steps] = first;
  assert.equal(screen.match(/<p:pic>/g)?.length, 1);
  assert.match(screen, /<a:cubicBezTo>/);
  assert.match(steps, /<a:cubicBezTo>/);
  assert.match(screen, /<a:t>产品控制台<\/a:t>/);
  const shapes = screen.match(/<p:sp>.*?<\/p:sp>/gs);
  for (const num of [1, 2]) {
    const marker = shapes.filter(s => s.includes('序号标注 #' + num));
    assert.ok(marker.some(s => s.includes('prst="roundRect"')));
    assert.ok(marker.some(s => s.includes('prst="ellipse"')));
    assert.ok(screen.includes('<a:t>' + num + '</a:t>'));
  }
  assert.match(steps, /<a:t>提示：本项目使用本地测试数据。<\/a:t>/);
  const second = await groups(2);
  assert.equal(second.length, 1);
  assert.match(second[0], /<a:t>app\.workspace\.local<\/a:t>/);
  assert.match(second[0], /<a:t>同步完成后的工作区概览<\/a:t>/);
  const media = zip.file(/^ppt\/media\/.+\.png$/);
  assert.equal(media.length, 1);
  assert.ok((await media[0].async('nodebuffer')).equals(image));
  console.log('Showcase native groups, media, callouts, notice and caption passed');

  // A cropped screenshot and its enlarged detail must share the untouched source
  // bitmap but have independent native PowerPoint source rectangles.
  const focusedSpec = structuredClone(specs[0]);
  const focused = focusedSpec.blocks[0];
  focused.autoFocus = true;
  // Pick the small label within the control to exercise the magnifier threshold.
  focused.markers = [{ num: 2, label: '同步数据', box: [789 / 960, 69 / 600, 78 / 960, 8 / 600] }];
  const rendered = compileShowcasePage({
    ...theme, ...outline[0], slideId: outline[0].id, slideIndex: 0, totalSlides: 1,
    spec: { version: SHOWCASE_RENDERER_VERSION, ...focusedSpec },
  });
  await writeDeckHtmlFromProject({ ...project, slides: [{ ...slides[0], ...rendered }] });
  const zoomPath = path.join(output, 'focused.pptx');
  const zoom = await exportStudioDeckPptx(id, zoomPath);
  assert.equal(zoom.counts.patch, 0);
  assert.equal(zoom.counts.pic, 2);
  const archive = await JSZip.loadAsync(fs.readFileSync(zoomPath));
  const xml = await archive.file('ppt/slides/slide1.xml').async('string');
  const crops = xml.match(/<a:srcRect [^>]*>/g);
  assert.equal(crops?.length, 2);
  assert.notEqual(crops[0], crops[1]);
  assert.match(xml, /局部放大/);
  const originals = archive.file(/^ppt\/media\/.+\.png$/);
  assert.equal(originals.length, 1);
  assert.ok((await originals[0].async('nodebuffer')).equals(image));
  console.log('Showcase native overview and magnified crop passed');

  // A non-solid header still needs the original rounded clipping fallback.
  const slide = slides[0];
  const sectionHtml = slide.sectionHtml.replace(/(data-primitive-part="window-chrome"[^>]*style="[^"]*)"/,
    '$1background-image:linear-gradient(red,blue);"');
  assert.notEqual(sectionHtml, slide.sectionHtml);
  await writeDeckHtmlFromProject({ ...project, slides: [{ ...slide, sectionHtml, showcase: undefined }] });
  const fallback = await exportStudioDeckPptx(id, path.join(output, 'fallback.pptx'));
  const [windowCheck, stepCheck] = fallback.chartChecks;
  assert.ok(windowCheck.patch && windowCheck.reason);
  assert.ok(stepCheck.text && !stepCheck.patch && !stepCheck.reason);
  console.log('Unsupported clipping stays isolated to the affected window');
});
