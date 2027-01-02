import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { driftOf, matchSlides } from './deck-sync';
import { extractPdfPageText, readPdfSlides } from './pdf-slides';
import { buildMinimalColoredPdfBuffer } from './test-support/cli-mock';

test('extractPdfPageText skips standalone page numbers and keeps short Chinese headings', () => {
  assert.deepEqual(extractPdfPageText('01\n\n项目背景\n学校信息系统升级需求\n数据孤岛治理'), {
    title: '项目背景',
    text: '01\n\n项目背景\n学校信息系统升级需求\n数据孤岛治理',
  });

  assert.deepEqual(extractPdfPageText('Page 3 of 12\n目录\n1. 现状分析\n2. 架构设计'), {
    title: '目录',
    text: 'Page 3 of 12\n目录\n1. 现状分析\n2. 架构设计',
  });

  assert.deepEqual(extractPdfPageText('   \n  - 5 -  \n '), {
    title: '',
    text: '- 5 -',
  });
});

test('extractPdfPageText trims overly long first-line paragraphs at clause boundary', () => {
  const raw = '在过去三年中我们完成了核心链路云原生改造：可用性从 99.9% 提升到 99.995%，故障恢复缩短至两分钟以内。';
  const { title, text } = extractPdfPageText(raw);
  assert.equal(title, '在过去三年中我们完成了核心链路云原生改造');
  assert.equal(text, raw);
});

// Builds a real multi-page PDF: macOS uses AppKit + Quartz PDFDocument (for full CJK + rendering);
// Windows/Linux uses a pure-JS PDF with colored vector rects + Helvetica text for pdfjs-dist.
async function makeTestPdf(
  outPath: string,
  pages: { label: string; color: [number, number, number] }[],
): Promise<void> {
  if (process.platform !== 'darwin') {
    await writeFile(outPath, buildMinimalColoredPdfBuffer(pages));
    return;
  }
  const jxa = `
ObjC.import("Quartz");
ObjC.import("AppKit");
function run(argv) {
  var outPath = argv[0];
  var specs = JSON.parse(argv[1]);
  var doc = $.PDFDocument.alloc.init;
  for (var i = 0; i < specs.length; i++) {
    var spec = specs[i];
    var rect = $.NSMakeRect(0, 0, 640, 360);
    var box = $.NSBox.alloc.initWithFrame(rect);
    box.boxType = $.NSBoxCustom;
    box.borderWidth = 0;
    box.fillColor = $.NSColor.colorWithSRGBRedGreenBlueAlpha(spec.color[0], spec.color[1], spec.color[2], 1.0);
    if (spec.label) {
      var tf = $.NSTextField.labelWithString($(spec.label));
      tf.frame = $.NSMakeRect(40, 180, 560, 120);
      tf.font = $.NSFont.boldSystemFontOfSize(24);
      box.addSubview(tf);
    }
    var pdfData = box.dataWithPDFInsideRect(rect);
    var subDoc = $.PDFDocument.alloc.initWithData(pdfData);
    doc.insertPageAtIndex(subDoc.pageAtIndex(0), i);
  }
  doc.writeToFile($(outPath));
  return "ok";
}
`;
  return new Promise((resolve, reject) => {
    execFile('osascript', ['-l', 'JavaScript', '-e', jxa, outPath, JSON.stringify(pages)], { timeout: 20_000 }, (err) =>
      err ? reject(err) : resolve(),
    );
  });
}

test('readPdfSlides extracts text, media hashes, and detects visual-only drift via deck-sync', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'prompter-pdf-test-'));
  try {
    const v1 = path.join(dir, 'v1.pdf');
    const v2 = path.join(dir, 'v2.pdf');
    const title1 = process.platform === 'darwin' ? '架构总览' : 'Architecture Overview';
    const body1 = process.platform === 'darwin' ? '双活容灾与多云部署' : 'Active-active failover and multi-cloud';
    const bodyCheck = process.platform === 'darwin' ? '双活容灾' : 'Active-active failover';
    await makeTestPdf(v1, [
      { label: `${title1}\n${body1}`, color: [1, 1, 1] },
      { label: '', color: [0.15, 0.35, 0.85] }, // image/graphic-only slide
    ]);
    const before = await readPdfSlides(v1);
    assert.equal(before.length, 2);
    assert.equal(before[0].index, 1);
    assert.equal(before[0].title, title1);
    assert.ok(before[0].text.includes(bodyCheck));
    assert.ok(before[0].media && before[0].media.length === 16);
    assert.equal(before[1].title, '');
    assert.ok(before[1].media && before[1].media.length === 16);

    // Re-exporting with page 1 identical and page 2's graphic color changed:
    await makeTestPdf(v2, [
      { label: `${title1}\n${body1}`, color: [1, 1, 1] },
      { label: '', color: [0.9, 0.2, 0.2] },
    ]);
    const after = await readPdfSlides(v2);
    assert.equal(after[0].media, before[0].media);
    assert.notEqual(after[1].media, before[1].media);

    const drift = driftOf(
      matchSlides(before, after),
      before.map((s) => ({ ...s, status: 'done' as const })),
    );
    assert.ok(drift);
    assert.deepEqual(drift.changed, []);
    assert.deepEqual(drift.pictures, [2]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
