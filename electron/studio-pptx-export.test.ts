import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import * as zlib from 'node:zlib';
import JSZip from 'jszip';
import { readSlides } from './pptx-text';
import { sanitizeDialogFilename } from './file-formats';
import {
  assembleDeckForPptx,
  buildPptxBuffer,
  decodePng,
  type DeckExportData,
  encodePng,
  faceFor,
  formatCardsAsSpeakerNotes,
  matte,
  WEIGHT_FACES,
  writeDeckPptxFile,
} from './studio-pptx-export';
import type { SlideCards, StudioSlide } from './types';

// 1x1 blue PNG data URL for image insertion verification
const TINY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

test('deck_export.js is a syntactically valid async browser function expression', async () => {
  const scriptPath = path.resolve(__dirname, '../resources/ppt-studio/runtime/deck_export.js');
  const src = await readFile(scriptPath, 'utf8');
  assert.doesNotThrow(() => new Function(`return (${src});`));
  assert.match(src, /file\|studio/);
  assert.match(src, /data-slide-id/);
});

test('faceFor maps Noto Sans SC & Microsoft YaHei CSS weights to PowerPoint faces', () => {
  assert.deepEqual(faceFor('Noto Sans SC', 400, WEIGHT_FACES), { typeface: 'Noto Sans SC', bold: false });
  assert.deepEqual(faceFor('Noto Sans SC', 500, WEIGHT_FACES), { typeface: 'Noto Sans SC Medium', bold: false });
  assert.deepEqual(faceFor('Noto Sans SC', 700, WEIGHT_FACES), { typeface: 'Noto Sans SC', bold: true });
  assert.deepEqual(faceFor('Noto Sans SC', 900, WEIGHT_FACES), { typeface: 'Noto Sans SC Black', bold: false });
  assert.deepEqual(faceFor('Microsoft YaHei', 800, WEIGHT_FACES), { typeface: 'Microsoft YaHei', bold: true });
  assert.deepEqual(faceFor('Arial', 700, WEIGHT_FACES), { typeface: 'Arial', bold: true });
});

test('decodePng / encodePng / matte accurately recover semi-transparent pixels from black & white shots', () => {
  // 2x1 image: pixel 0 is transparent, pixel 1 is 50% alpha pure blue (0, 100, 200)
  const w = 2;
  const h = 1;
  // On black: pixel 0 = (0,0,0), pixel 1 = (0, 50, 100)
  const onBlack = encodePng(w, h, Buffer.from([0, 0, 0, 255, 0, 50, 100, 255]));
  // On white: pixel 0 = (255,255,255), pixel 1 = (128, 178, 228) -> white - black = 128 => alpha = 127
  const onWhite = encodePng(w, h, Buffer.from([255, 255, 255, 255, 128, 178, 228, 255]));
  const matted = matte(onBlack, onWhite);
  assert.ok(matted);
  const decoded = decodePng(matted);
  assert.equal(decoded.w, 2);
  assert.equal(decoded.h, 1);
  assert.equal(decoded.bpp, 4);
  // Pixel 0 fully transparent
  assert.equal(decoded.px[3], 0);
  // Pixel 1 ~50% alpha, blue channel recovered near 200
  assert.ok(Math.abs(decoded.px[7] - 127) <= 1);
  assert.ok(Math.abs(decoded.px[5] - 100) <= 2);
  assert.ok(Math.abs(decoded.px[6] - 201) <= 2);
});

test('formatCardsAsSpeakerNotes cleans stress/pause markers and preserves beats and guidance anchors', () => {
  const cards: SlideCards = {
    guidance: {
      headline: '交付周期缩短一半',
      flow: ['背景', '收益'],
      keyFacts: ['故障率 0.8%', 'ROI 240%'],
      transition: '下面看具体架构。',
    },
    verbatim: {
      script: '各位好，/ 这套方案把周期**直接缩短了一半**。\n上线后故障率降到了 **0.8%**。',
    },
  };
  const notes = formatCardsAsSpeakerNotes(cards);
  assert.match(notes, /各位好，这套方案把周期直接缩短了一半。/);
  assert.match(notes, /上线后故障率降到了 0\.8%。/);
  assert.doesNotMatch(notes, /\*\*|\//);
  assert.match(notes, /【核心定调】交付周期缩短一半/);
  assert.match(notes, /【关键锚点】故障率 0\.8% ｜ ROI 240%/);
  assert.match(notes, /【翻页过渡】下面看具体架构。/);
});

test('assembleDeckForPptx & writeDeckPptxFile emit calibrated OOXML vectors, cropped pics, patches & speaker notes', async () => {
  const patchPng = encodePng(2, 2, Buffer.from([26, 86, 194, 200, 26, 86, 194, 200, 0, 0, 0, 0, 0, 0, 0, 0]));
  const shots = new Map([[1, { data: patchPng, key: 'patch-test-1' }]]);

  const data: DeckExportData = {
    patches: [{ id: 1, deep: false, x: 0, y: 0, w: 1920, h: 1080 }],
    notes: { 'patterned background → picture': [1] },
    warnings: [],
    slides: [
      {
        slideId: 's-1',
        label: '01 封面',
        bg: 'FFFFFF',
        items: [
          {
            t: 'patch',
            id: 1,
            x: 0,
            y: 0,
            w: 1920,
            h: 1080,
            name: 'background section',
          },
          {
            t: 'rect',
            x: 0,
            y: 0,
            w: 400,
            h: 80,
            geom: 'roundRect',
            adj: 15000,
            fill: {
              grad: {
                ang: 90,
                stops: [
                  { p: 0, c: '1A56C2', a: 1 },
                  { p: 1, c: '0F3A8A', a: 1 },
                ],
              },
            },
            shadow: { dx: 0, dy: 4, blur: 12, c: '000000', a: 0.15 },
            name: 'hero-badge',
          },
          {
            t: 'line',
            x1: 100,
            y1: 100,
            x2: 1820,
            y2: 100,
            w: 1,
            c: 'DCE7F6',
            a: 1,
            dash: 'dashed',
            name: 'divider',
          },
          {
            t: 'text',
            x: 100,
            y: 260,
            w: 900,
            h: 140,
            align: 'left',
            paras: [
              {
                L: 72,
                runs: [
                  { text: '智能运营中台，', font: 'Noto Sans SC', weight: 900, size: 64, color: '17191E', alpha: 1 },
                  { br: true },
                  { text: '降本增效 50%', font: 'Noto Sans SC', weight: 700, size: 64, color: '1A56C2', alpha: 1 },
                ],
              },
            ],
            name: '主标题',
          },
          {
            t: 'pic',
            x: 1050,
            y: 300,
            w: 760,
            h: 420,
            geom: 'roundRect',
            adj: 4000,
            crop: { l: 0.05, t: 0.1, r: 0.05, b: 0.1 },
            url: TINY_PNG_DATA_URL,
            name: 'image hero',
          },
        ],
      },
      {
        slideId: 's-3',
        label: '02 实施路线',
        bg: 'F7F6F2',
        items: [
          {
            t: 'group',
            x: 80,
            y: 120,
            w: 48,
            h: 48,
            name: 'icon check',
            items: [
              {
                t: 'path',
                x: 80,
                y: 120,
                w: 48,
                h: 48,
                d: [
                  ['M', 4, 24],
                  ['L', 18, 38],
                  ['L', 44, 10],
                ],
                fill: null,
                line: { c: '1A56C2', a: 1, w: 3, cap: 'round', join: 'round' },
                name: 'icon check',
              },
            ],
          },
          {
            t: 'text',
            x: 150,
            y: 120,
            w: 1200,
            h: 60,
            align: 'left',
            paras: [
              {
                L: 36,
                runs: [
                  {
                    text: '完成试点部门上线与数据对齐',
                    font: 'Noto Sans SC',
                    weight: 500,
                    size: 24,
                    color: '3C4658',
                    alpha: 1,
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  };

  const slidesMeta: Pick<StudioSlide, 'id' | 'skip' | 'cards'>[] = [
    {
      id: 's-1',
      cards: {
        guidance: { headline: '开场定调', flow: [], keyFacts: ['降本 50%'], transition: '看路线' },
        verbatim: { script: '欢迎各位领导，/ 今天汇报**智能运营中台**方案。' },
      },
    },
    {
      id: 's-2',
      skip: true,
      cards: {
        guidance: { headline: '跳过页', flow: [], keyFacts: [], transition: '' },
        verbatim: { script: '这一页被跳过了' },
      },
    },
    {
      id: 's-3',
      cards: {
        guidance: { headline: '分阶段落地', flow: [], keyFacts: ['试点部门'], transition: '' },
        verbatim: { script: '落地分阶段推进，/ 先在试点部门跑通闭环。' },
      },
    },
  ];

  const dir = await mkdtemp(path.join(os.tmpdir(), 'pptx-export-test-'));
  try {
    const outPath = path.join(dir, 'out.pptx');
    const assembled = assembleDeckForPptx(data, shots, { title: '智能中台方案', slidesMeta });
    const buf = buildPptxBuffer(assembled.deck);
    assert.ok(buf.length > 2000);
    const result = await writeDeckPptxFile(data, shots, outPath, { title: '智能中台方案', slidesMeta });
    assert.equal(result.slides, 2);
    assert.equal(result.counts.text, 2);
    assert.equal(result.counts.rect, 1);
    assert.equal(result.counts.line, 1);
    assert.equal(result.counts.group, 1);
    assert.equal(result.counts.pic, 1);
    assert.equal(result.counts.patch, 1);
    assert.ok(result.fonts.includes('Noto Sans SC Black'));
    assert.ok(result.fonts.includes('Noto Sans SC Medium'));

    // Verify OOXML ZIP structure, ECMA-376 notesMaster order, gradients, custGeom, srcRect
    const zip = await JSZip.loadAsync(buf);
    const presXml = await zip.file('ppt/presentation.xml')!.async('string');
    assert.ok(
      presXml.indexOf('<p:notesMasterIdLst>') > presXml.indexOf('</p:sldMasterIdLst>') &&
        presXml.indexOf('<p:notesMasterIdLst>') < presXml.indexOf('<p:sldIdLst>'),
      'notesMasterIdLst must appear between sldMasterIdLst and sldIdLst per ECMA-376',
    );
    const slide1Xml = await zip.file('ppt/slides/slide1.xml')!.async('string');
    const slide2Xml = await zip.file('ppt/slides/slide2.xml')!.async('string');
    assert.match(slide1Xml, /<a:gradFill\b/);
    assert.match(slide1Xml, /<a:outerShdw\b/);
    assert.match(slide1Xml, /<a:srcRect l="5000" t="10000" r="5000" b="10000"\/>/);
    assert.match(slide1Xml, /Noto Sans SC Black/);
    assert.match(slide2Xml, /<p:grpSp>/);
    assert.match(slide2Xml, /<a:custGeom>/);
    assert.ok(zip.file('ppt/theme/theme2.xml'));
    assert.ok(zip.file('ppt/notesMasters/notesMaster1.xml'));
    assert.match(
      await zip.file('ppt/notesMasters/_rels/notesMaster1.xml.rels')!.async('string'),
      /Target="\.\.\/theme\/theme2\.xml"/,
    );
    assert.ok(zip.file('ppt/notesSlides/notesSlide1.xml'));
    assert.ok(zip.file('ppt/notesSlides/notesSlide2.xml'));

    // Roundtrip parse with our own pptx-text reader to guarantee editable text & notes
    const parsed = await readSlides(outPath);
    assert.equal(parsed.length, 2);
    assert.match(`${parsed[0].title} ${parsed[0].text}`, /智能运营中台/);
    assert.match(`${parsed[0].title} ${parsed[0].text}`, /降本增效 50%/);
    assert.match(parsed[0].notes, /欢迎各位领导，今天汇报智能运营中台方案。/);
    assert.match(parsed[1].text, /完成试点部门上线与数据对齐/);
    assert.match(parsed[1].notes, /先在试点部门跑通闭环/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('nested PPTX groups count fonts and vectors and resolve fallback patches without flattening the source', () => {
  const box = { x: 100, y: 60, w: 320, h: 240 };
  const patch = { ...box, t: 'patch' as const, id: 19 };
  const { deck, counts, fonts } = assembleDeckForPptx({
    slides: [{ items: [{ ...box, t: 'group', items: [
      { ...box, t: 'text', paras: [{ L: 30, runs: [{ text: '120', font: 'Arial', size: 22, weight: 400, color: '000000' }] }] },
      { ...box, t: 'group', items: [{ ...box, t: 'path', d: [['M', 0, 0], ['L', 10, 10]] }] }, patch,
    ] }] }], patches: [], notes: {}, warnings: [],
  }, new Map([[19, { data: Buffer.from('placeholder'), key: 'image' }]]));
  assert.deepEqual([counts.group, counts.text, counts.path, counts.patch], [2, 1, 1, 1]);
  assert.ok(fonts.includes('Arial'));
  const group = deck.slides[0].items[0];
  assert.equal(group.t, 'group');
  assert.deepEqual(group.items.map(i => i.t), ['text', 'group', 'pic']);
  assert.equal(patch.t, 'patch');
});

test('the PPTX writer prepares media inside groups without losing the group or its child', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pptx-group-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'group.pptx');
  const box = { x: 12, y: 20, w: 60, h: 60 };
  const png = encodePng(1, 1, Buffer.from([20, 60, 200, 255]));
  const url = 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"/>';
  const result = await writeDeckPptxFile({
    slides: [{ items: [{ ...box, t: 'group', items: [{ ...box, t: 'pic', url }] }] }],
    patches: [], notes: {}, warnings: [],
  }, new Map(), file, {
    transcodeImageToPngAsync: async req => {
      assert.equal(req.url, url);
      return png;
    },
  });
  assert.equal(result.warnings.length, 0);
  const zip = await JSZip.loadAsync(await readFile(file));
  assert.match(await zip.file('ppt/slides/slide1.xml')!.async('string'), /<p:grpSp>.*<p:pic>.*<\/p:grpSp>/s);
  const media = zip.file(/^ppt\/media\/.*\.png$/);
  assert.equal(media.length, 1);
  assert.deepEqual(await media[0].async('nodebuffer'), png);
});

test('save dialog defaults avoid Windows device names and preserve whole Unicode characters', () => {
  for (const name of ['CON', 'con.export', 'nul', 'LPT1', 'COM²', 'aUx .txt']) {
    assert.equal(sanitizeDialogFilename(name, '演示'), '_' + name);
  }
  assert.equal(sanitizeDialogFilename(' ...  ', '演示'), '演示');
  assert.equal(sanitizeDialogFilename(' .总结:二期? . ', '演示'), '总结-二期-');
  assert.equal(sanitizeDialogFilename('COM10', '演示'), 'COM10');
  const long = sanitizeDialogFilename('年'.repeat(73) + '📌', '演示');
  assert.equal(long, '年'.repeat(73));
});

test('PPTX staging does not lengthen long filenames and cleans up after failed replacement', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'auro-name-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const data: DeckExportData = { slides: [{ items: [] }], notes: {}, warnings: [], patches: [] };
  const name = 'x'.repeat(240) + '.pptx';
  const file = path.join(dir, name);
  await writeFile(file, 'old');
  await writeDeckPptxFile(data, new Map(), file);
  const zip = await JSZip.loadAsync(await readFile(file), { checkCRC32: true });
  assert.ok(zip.file('ppt/slides/slide1.xml'));
  const occupied = path.join(dir, 'occupied.pptx');
  await mkdir(occupied);
  await assert.rejects(writeDeckPptxFile(data, new Map(), occupied));
  assert.deepEqual((await readdir(dir)).sort(), ['occupied.pptx', name]);
});

test('missing PPTX snapshots report the affected slide instead of silently dropping content', () => {
  const { warnings } = assembleDeckForPptx({
    slides: [{ items: [] }, { label: '列表', items: [
      { t: 'patch', id: 4, x: 1, y: 1, w: 130, h: 60, name: 'generated li' },
    ] }], notes: {}, warnings: [], patches: [],
  }, new Map());
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].slide, 2);
  assert.equal(warnings[0].label, '列表');
});

test('a Windows file lock leaves the original PPTX intact and suggests saving elsewhere', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'auro-locked-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, '正在演示.pptx');
  await writeFile(file, 'original');
  const promises = require('node:fs/promises') as typeof import('node:fs/promises');
  t.mock.method(promises, 'rename', async () => {
    throw Object.assign(new Error('sharing violation'), { code: 'EBUSY' });
  });
  const data: DeckExportData = { slides: [{ items: [] }], notes: {}, warnings: [], patches: [] };
  await assert.rejects(writeDeckPptxFile(data, new Map(), file), /关闭正在使用该文件的程序.*另存/);
  assert.equal(await readFile(file, 'utf8'), 'original');
  assert.deepEqual(await readdir(dir), [path.basename(file)]);
});

test('P1-18: studio-pptx-export strips lone UTF-16 surrogates, clamps spcPts, transcodes or safely omits .webp/.svg, and honors AbortSignal', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pptx-p1-checks-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const webpPath = path.join(dir, 'sample.webp');
  const svgPath = path.join(dir, 'icon.svg');
  await writeFile(webpPath, Buffer.from('RIFF....WEBP'));
  await writeFile(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>');

  const transcodedPng = encodePng(2, 2, Buffer.from([10, 20, 30, 255, 10, 20, 30, 255, 10, 20, 30, 255, 10, 20, 30, 255]));
  const loneHigh = '\uD83D';
  const loneLow = '\uDE00';
  const validEmoji = '😀';

  const data: DeckExportData = {
    patches: [],
    notes: {},
    warnings: [],
    slides: [
      {
        slideId: 's1',
        label: `01 ${loneHigh}封面${validEmoji}${loneLow}`,
        bg: 'FFFFFF',
        items: [
          {
            t: 'text',
            x: 100,
            y: 100,
            w: 600,
            h: 120,
            paras: [
              {
                L: -50,
                before: Number.NaN,
                runs: [{ text: `标题${loneHigh}测试${validEmoji}${loneLow}`, font: 'Arial', size: 32, color: '111111' }],
              },
              {
                L: 999_999,
                before: 500_000,
                runs: [{ text: '第二段', font: 'Arial', size: 24, color: '222222' }],
              },
            ],
          },
          {
            t: 'pic',
            x: 100,
            y: 300,
            w: 200,
            h: 200,
            url: 'studio://project/p/deck/assets/sample.webp',
          },
          {
            t: 'pic',
            x: 350,
            y: 300,
            w: 200,
            h: 200,
            url: 'studio://project/p/deck/assets/icon.svg',
          },
          {
            t: 'pic',
            x: 600,
            y: 300,
            w: 200,
            h: 200,
            url: 'data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=',
          },
        ],
      },
    ],
  };

  const assembled = assembleDeckForPptx(data, new Map(), {
    title: `测试${loneHigh}标题${validEmoji}`,
    resolveUrlToFile: (u) => (u.endsWith('.webp') ? webpPath : u.endsWith('.svg') ? svgPath : null),
    transcodeImageToPng: (req) => (req.ext === 'webp' ? transcodedPng : null),
  });
  assert.ok(assembled.warnings.some((w) => w.why.includes('.svg')), 'untranscoded .svg should produce warning');
  const pptxBuf = buildPptxBuffer(assembled.deck);
  const zip = await JSZip.loadAsync(pptxBuf);
  const contentTypes = await zip.file('[Content_Types].xml')!.async('string');
  const slideXml = await zip.file('ppt/slides/slide1.xml')!.async('string');
  const coreXml = await zip.file('docProps/core.xml')!.async('string');

  assert.doesNotMatch(contentTypes, /application\/octet-stream/);
  assert.match(contentTypes, /Extension="png" ContentType="image\/png"/);
  assert.doesNotMatch(contentTypes, /Extension="webp"|Extension="svg"/);

  assert.equal(/[\uD800-\uDFFF]/.test(slideXml.replaceAll(validEmoji, '')), false);
  assert.equal(/[\uD800-\uDFFF]/.test(coreXml.replaceAll(validEmoji, '')), false);
  assert.ok(slideXml.includes(`标题测试${validEmoji}`));
  assert.ok(coreXml.includes(`测试标题${validEmoji}`));

  assert.doesNotMatch(slideXml, /spcPts val="(?:NaN|-)/);
  assert.match(slideXml, /<a:lnSpc><a:spcPts val="0"\/><\/a:lnSpc><a:spcBef><a:spcPts val="0"\/><\/a:spcBef>/);
  assert.match(slideXml, /<a:lnSpc><a:spcPts val="158400"\/><\/a:lnSpc><a:spcBef><a:spcPts val="158400"\/><\/a:spcBef>/);

  const outPptx = path.join(dir, 'aborted.pptx');
  await writeFile(outPptx, 'ORIGINAL');
  const ctrl = new AbortController();
  ctrl.abort();
  await assert.rejects(
    () => writeDeckPptxFile(data, new Map(), outPptx, { signal: ctrl.signal }),
    /操作已取消/,
  );
  assert.equal(await readFile(outPptx, 'utf8'), 'ORIGINAL');
});

test('P1-16: deck_export.js fileKind supports webp/avif/bmp/svg and decodePng validates bounds with nativeImage fallback', async () => {
  const deckExportSrc = await readFile(path.resolve(__dirname, '../resources/ppt-studio/runtime/deck_export.js'), 'utf8');
  const fkMatch = deckExportSrc.match(/const fileKind = (url => \{[^\n]+\});/);
  assert.ok(fkMatch, 'expected fileKind definition in deck_export.js');
  const fileKind = new Function(`return ${fkMatch[1]}`)() as (url: string) => string | null;

  assert.equal(fileKind('data:image/webp;base64,AAAA'), 'webp');
  assert.equal(fileKind('data:image/avif;base64,AAAA'), 'avif');
  assert.equal(fileKind('data:image/bmp;base64,AAAA'), 'bmp');
  assert.equal(fileKind('data:image/svg+xml;base64,AAAA'), 'svg');
  assert.equal(fileKind('studio://project/p1/deck/assets/img.webp?v=1'), 'webp');
  assert.equal(fileKind('file:///tmp/photo.avif'), 'avif');
  assert.equal(fileKind('studio://project/p1/deck/assets/logo.svg'), 'svg');
  assert.equal(fileKind('https://example.com/a.webp'), null);

  const validPng = encodePng(2, 1, Buffer.from([10, 20, 30, 255, 40, 50, 60, 128]));
  const decoded = decodePng(validPng);
  assert.equal(decoded.w, 2);
  assert.equal(decoded.h, 1);
  assert.equal(decoded.bpp, 4);
  assert.equal(decoded.px[0], 10);

  assert.throws(() => decodePng(Buffer.from('not a png')), /invalid PNG signature/);
  const badChunk = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    Buffer.from([0xff, 0xff, 0xff, 0xff]),
    Buffer.from('IHDR'),
    Buffer.alloc(24),
  ]);
  assert.throws(() => decodePng(badChunk), /truncated PNG chunk body/);

  const makeChunk = (tag: string, body: Buffer) => {
    const b = Buffer.alloc(12 + body.length);
    b.writeUInt32BE(body.length, 0);
    b.write(tag, 4, 'latin1');
    body.copy(b, 8);
    return b;
  };
  const indexedIhdr = Buffer.alloc(13);
  indexedIhdr.writeUInt32BE(1, 0);
  indexedIhdr.writeUInt32BE(1, 4);
  indexedIhdr[8] = 8;
  indexedIhdr[9] = 3;
  const indexedPng = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    makeChunk('IHDR', indexedIhdr),
    makeChunk('IDAT', zlib.deflateSync(Buffer.from([0, 0]))),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
  const fallbackRes = decodePng(indexedPng, () => ({
    w: 1,
    h: 1,
    bpp: 4,
    px: Buffer.from([1, 2, 3, 255]),
  }));
  assert.equal(fallbackRes.w, 1);
  assert.equal(fallbackRes.px[0], 1);
});
