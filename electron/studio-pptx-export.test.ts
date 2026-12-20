import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import JSZip from 'jszip';
import { readSlides } from './pptx-text';
import {
  assembleDeckForPptx,
  buildPptxBuffer,
  decodePng,
  type DeckExportData,
  encodePng,
  faceFor,
  formatCardsAsSpeakerNotes,
  matte,
  pxToPt,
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

test('pxToPt maps 1920px design canvas to exact 16:9 PowerPoint points (1px = 0.5pt)', () => {
  assert.equal(pxToPt(48), 24);
  assert.equal(pxToPt(24), 12);
  assert.equal(pxToPt(10), 6); // floor clamp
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
