import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import JSZip from 'jszip';
import {
  BRIEF_EXTENSIONS,
  extractDocxXmlText,
  formatPdfPageBlock,
  formatPdfPages,
  MAX_XLSX_ENTRIES,
  MAX_XLSX_TOTAL_UNCOMPRESSED_BYTES,
  MAX_XLSX_XML_ENTRY_BYTES,
  readBriefFile,
  readPdfTextWithPdfJs,
} from './brief-reader';
import { HUB_ALL_EXTENSIONS, HUB_DOC_EXTENSIONS } from './file-formats';
import { setUiLocale } from './i18n';
import { ZipLimitError } from './pptx-text';

async function withTempDir(prefix: string, fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

function escapePdfLiteral(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

function buildMinimalPdfBuffer(pages: string[][]): Buffer {
  const objs: string[] = [];
  const pageCount = pages.length;
  const pageObjNums: number[] = [];
  let nextObjNum = 4;
  for (let i = 0; i < pageCount; i++) {
    pageObjNums.push(nextObjNum);
    nextObjNum += 2;
  }

  objs.push(`1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n`);
  objs.push(
    `2 0 obj\n<< /Type /Pages /Kids [${pageObjNums.map((n) => `${n} 0 R`).join(' ')}] /Count ${pageCount} >>\nendobj\n`,
  );
  objs.push(`3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n`);

  for (let i = 0; i < pageCount; i++) {
    const pageObjNum = pageObjNums[i];
    const contentObjNum = pageObjNum + 1;
    const lines = pages[i];
    const ops: string[] = ['BT', '/F1 16 Tf'];
    let y = 720;
    for (const line of lines) {
      ops.push(`1 0 0 1 50 ${y} Tm (${escapePdfLiteral(line)}) Tj`);
      y -= 28;
    }
    ops.push('ET');
    const stream = ops.join('\n');
    objs.push(
      `${pageObjNum} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentObjNum} 0 R >>\nendobj\n`,
    );
    objs.push(
      `${contentObjNum} 0 obj\n<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream\nendobj\n`,
    );
  }

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objs) {
    offsets.push(Buffer.byteLength(pdf, 'latin1'));
    pdf += obj;
  }
  const xrefPos = Buffer.byteLength(pdf, 'latin1');
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

async function buildZipFile(filePath: string, entries: Record<string, string | Buffer>, compress = false): Promise<void> {
  const zip = new JSZip();
  for (const [entryPath, content] of Object.entries(entries)) {
    zip.file(entryPath, content);
  }
  const buf = await zip.generateAsync({
    type: 'nodebuffer',
    compression: compress ? 'DEFLATE' : 'STORE',
    ...(compress ? { compressionOptions: { level: 9 } } : {}),
  });
  await writeFile(filePath, buf);
}

// ── 1. Extension allowlist registration ──────────────────────────────────────

test('file-formats: xlsx is registered in BRIEF_EXTENSIONS and Hub extension sets', () => {
  assert.ok(BRIEF_EXTENSIONS.includes('xlsx'));
  assert.ok(HUB_DOC_EXTENSIONS.includes('xlsx'));
  assert.ok(HUB_ALL_EXTENSIONS.includes('xlsx'));
});

// ── 2. Native XLSX parser ────────────────────────────────────────────────────

test('brief-reader (XLSX): parses multi-sheet workbook with sharedStrings, rich text, inlineStr, booleans, numbers, sparse columns, pipe escaping, and skips empty rows/sheets', async () => {
  await withTempDir('auro-xlsx-struct-', async (dir) => {
    const xlsxPath = path.join(dir, 'q1-metrics.xlsx');
    await buildZipFile(xlsxPath, {
      'xl/workbook.xml': `<?xml version="1.0" encoding="UTF-8"?>
        <workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"
                  xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
          <sheets>
            <sheet name="Q1 &amp; Q2 报价" sheetId="1" r:id="rId1"/>
            <sheet name="空白页" sheetId="2" r:id="rId2"/>
            <sheet name="区域明细" sheetId="3" r:id="rId3"/>
            <sheet name="TraversalSheet" sheetId="4" r:id="rIdEvil"/>
          </sheets>
        </workbook>`,
      'xl/_rels/workbook.xml.rels': `<?xml version="1.0" encoding="UTF-8"?>
        <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
          <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
          <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
          <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="/xl/worksheets/sheet3.xml"/>
          <Relationship Id="rIdEvil" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="../../etc/passwd"/>
          <Relationship Id="rIdSS" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>
        </Relationships>`,
      'xl/sharedStrings.xml': `<?xml version="1.0" encoding="UTF-8"?>
        <sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="6" uniqueCount="6">
          <si><t>指标 &amp; 项目</t></si>
          <si><r><rPr><b/></rPr><t xml:space="preserve">Q1 </t></r><r><t>含税|单价</t></r></si>
          <si/>
          <si><t>私有化部署&#10;标准版</t></si>
          <si><t>东京节点</t><rPh sb="0" eb="2"><t>トウキョウ</t></rPh></si>
          <si><t>Q2 目标</t></si>
        </sst>`,
      // Sheet 1: sparse columns (A1, C1), empty row 2, self-closing <c/> before C3, rich text, pipe, newline, numbers, booleans, inlineStr, str
      'xl/worksheets/sheet1.xml': `<?xml version="1.0" encoding="UTF-8"?>
        <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
          <sheetData>
            <row r="1">
              <c r="A1" t="s"><v>0</v></c>
              <c r="C1" t="s"><v>1</v></c>
              <c r="D1" t="s"><v>5</v></c>
            </row>
            <row r="2">
              <c r="A2" s="1"/>
              <c r="B2" t="s"><v>2</v></c>
            </row>
            <row r="3">
              <c r="A3" t="s"><v>3</v></c>
              <c r="B3" s="2"/>
              <c r="C3"><v>128000</v></c>
              <c r="D3" t="b"><v>1</v></c>
            </row>
            <row r="4">
              <c r="A4" t="inlineStr"><is><r><t xml:space="preserve">边缘 </t></r><r><t>网关|V2</t></r></is></c>
              <c r="B4" t="str"><f>CONCAT("OK","!")</f><v>OK!</v></c>
              <c r="C4" t="n"><v>0</v></c>
              <c r="D4" t="b"><v>0</v></c>
            </row>
            <row r="5">
              <c r="A5" t="s"><v>4</v></c>
              <c r="B5" t="inlineStr"><is><t>延迟 &lt; 180ms</t></is></c>
              <c r="C5"><f>SUM(C3:C4)</f><v>99.95</v></c>
            </row>
          </sheetData>
        </worksheet>`,
      // Sheet 2: completely empty (only styled empty cells and self-closing row) -> must be skipped!
      'xl/worksheets/sheet2.xml': `<?xml version="1.0" encoding="UTF-8"?>
        <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
          <sheetData>
            <row r="1"/>
            <row r="2"><c r="A2" s="3"/><c r="B2" t="inlineStr"><is><t>   </t></is></c></row>
          </sheetData>
        </worksheet>`,
      // Sheet 3: second non-empty sheet using root-relative target `/xl/worksheets/sheet3.xml`
      'xl/worksheets/sheet3.xml': `<?xml version="1.0" encoding="UTF-8"?>
        <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
          <sheetData>
            <row r="1">
              <c r="A1" t="inlineStr"><is><t>区域</t></is></c>
              <c r="B1" t="inlineStr"><is><t>医院数</t></is></c>
            </row>
            <row r="2">
              <c r="A2" t="inlineStr"><is><t>华东</t></is></c>
              <c r="B2"><v>14</v></c>
            </row>
          </sheetData>
        </worksheet>`,
    });

    const brief = await readBriefFile(xlsxPath);
    assert.equal(brief.name, 'q1-metrics.xlsx');
    assert.ok(brief.chars > 0);

    // Must not include skipped empty sheet or traversal sheet
    assert.ok(!brief.text.includes('空白页'));
    assert.ok(!brief.text.includes('TraversalSheet'));
    // Phonetic guide must be stripped
    assert.ok(!brief.text.includes('トウキョウ'));

    const expected = [
      '## [Sheet: Q1 & Q2 报价]',
      '| 指标 & 项目 |  | Q1 含税\\|单价 | Q2 目标 |',
      '| --- | --- | --- | --- |',
      '| 私有化部署 标准版 |  | 128000 | TRUE |',
      '| 边缘 网关\\|V2 | OK! | 0 | FALSE |',
      '| 东京节点 | 延迟 < 180ms | 99.95 |  |',
      '',
      '## [Sheet: 区域明细]',
      '| 区域 | 医院数 |',
      '| --- | --- |',
      '| 华东 | 14 |',
    ].join('\n');

    assert.equal(brief.text, expected);
  });
});

test('brief-reader (XLSX): handles workbooks without sharedStrings.xml and wide column refs (AA)', async () => {
  await withTempDir('auro-xlsx-nosst-', async (dir) => {
    const xlsxPath = path.join(dir, 'inline-only.xlsx');
    await buildZipFile(xlsxPath, {
      'xl/workbook.xml': `<workbook><sheets><sheet name="Summary" r:id="rId1"/></sheets></workbook>`,
      'xl/_rels/workbook.xml.rels': `<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
      'xl/worksheets/sheet1.xml': `<worksheet><sheetData>
        <row r="1">
          <c r="Z1" t="inlineStr"><is><t>ColZ</t></is></c>
          <c r="AB1" t="inlineStr"><is><t>ColAB</t></is></c>
        </row>
        <row r="2">
          <c r="Z2"><v>10</v></c>
          <c r="AA2"><v>20</v></c>
          <c r="AB2"><v>30</v></c>
        </row>
      </sheetData></worksheet>`,
    });

    const brief = await readBriefFile(xlsxPath);
    assert.equal(
      brief.text,
      [
        '## [Sheet: Summary]',
        '| ColZ |  | ColAB |',
        '| --- | --- | --- |',
        '| 10 | 20 | 30 |',
      ].join('\n'),
    );
  });
});

// ── 3. DOCX headings & Markdown tables in document order ─────────────────────

test('brief-reader (DOCX): preserves headings (English, Chinese, styles.xml), paragraphs, and Markdown tables in document order including merged/multi-paragraph cells', async () => {
  await withTempDir('auro-docx-struct-', async (dir) => {
    const docxPath = path.join(dir, 'architecture-proposal.docx');
    await buildZipFile(docxPath, {
      'word/styles.xml': `<?xml version="1.0" encoding="UTF-8"?>
        <w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
          <w:style w:type="paragraph" w:styleId="2">
            <w:name w:val="heading 2"/>
          </w:style>
        </w:styles>`,
      'word/document.xml': `<?xml version="1.0" encoding="UTF-8"?>
        <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
                    xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">
          <w:body>
            <w:p>
              <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
              <w:r><w:t>智慧医院架构方案</w:t></w:r>
            </w:p>
            <w:p>
              <w:r><w:t>本方案坚持私有化部署，数据不出院。</w:t></w:r>
              <mc:AlternateContent>
                <mc:Choice><w:r><w:t xml:space="preserve"> 核心保障。</w:t></w:r></mc:Choice>
                <mc:Fallback><w:r><w:t> DUPLICATE_FALLBACK</w:t></w:r></mc:Fallback>
              </mc:AlternateContent>
            </w:p>
            <w:p>
              <w:pPr><w:pStyle w:val="2"/></w:pPr>
              <w:r><w:t>性能与交付指标</w:t></w:r>
            </w:p>
            <w:tbl>
              <w:tblPr><w:tblW w:w="5000" w:type="dxa"/></w:tblPr>
              <w:tr>
                <w:tc><w:p><w:r><w:t>指标</w:t></w:r></w:p></w:tc>
                <w:tc><w:p><w:r><w:t>目标值</w:t></w:r></w:p></w:tc>
                <w:tc><w:p><w:r><w:t>备注|说明</w:t></w:r></w:p></w:tc>
              </w:tr>
              <w:tr>
                <w:tc><w:p><w:r><w:t>P99 延迟</w:t></w:r></w:p></w:tc>
                <w:tc><w:p><w:r><w:t>&lt; 180ms</w:t></w:r></w:p></w:tc>
                <w:tc>
                  <w:p><w:r><w:t>压测集群 480 req/s</w:t></w:r></w:p>
                  <w:p><w:r><w:t>双活容灾</w:t></w:r></w:p>
                </w:tc>
              </w:tr>
              <w:tr>
                <w:tc>
                  <w:tcPr><w:gridSpan w:val="2"/></w:tcPr>
                  <w:p><w:r><w:t>综合交付周期：4 周</w:t></w:r></w:p>
                </w:tc>
                <w:tc><w:p><w:r><w:t>标准院区</w:t></w:r></w:p></w:tc>
              </w:tr>
              <w:tr>
                <w:tc><w:p/></w:tc>
                <w:tc><w:p/></w:tc>
                <w:tc><w:p/></w:tc>
              </w:tr>
            </w:tbl>
            <w:sdt>
              <w:sdtContent>
                <w:p>
                  <w:pPr><w:pStyle w:val="标题 3"/></w:pPr>
                  <w:r><w:t>安全与合规</w:t></w:r>
                </w:p>
                <w:p>
                  <w:r><w:t>通过等保三级与国密 SM4 加密认证。</w:t></w:r>
                </w:p>
              </w:sdtContent>
            </w:sdt>
          </w:body>
        </w:document>`,
    });

    const brief = await readBriefFile(docxPath);
    assert.equal(brief.name, 'architecture-proposal.docx');
    assert.ok(!brief.text.includes('DUPLICATE_FALLBACK'));

    const expected = [
      '# 智慧医院架构方案',
      '',
      '本方案坚持私有化部署，数据不出院。 核心保障。',
      '',
      '## 性能与交付指标',
      '',
      '| 指标 | 目标值 | 备注\\|说明 |',
      '| --- | --- | --- |',
      '| P99 延迟 | < 180ms | 压测集群 480 req/s 双活容灾 |',
      '| 综合交付周期：4 周 |  | 标准院区 |',
      '',
      '### 安全与合规',
      '',
      '通过等保三级与国密 SM4 加密认证。',
    ].join('\n');

    assert.equal(brief.text, expected);
  });
});

test('brief-reader (DOCX): handles nested tables, Chinese ordinal heading styles, and malformed XML safely', () => {
  const nestedXml = `
    <w:document>
      <w:body>
        <w:p><w:pPr><w:pStyle w:val="二级标题"/></w:pPr><w:r><w:t>嵌套表格验证</w:t></w:r></w:p>
        <w:tbl>
          <w:tr>
            <w:tc><w:p><w:r><w:t>模块</w:t></w:r></w:p></w:tc>
            <w:tc><w:p><w:r><w:t>子项</w:t></w:r></w:p></w:tc>
          </w:tr>
          <w:tr>
            <w:tc><w:p><w:r><w:t>核心引擎</w:t></w:r></w:p></w:tc>
            <w:tc>
              <w:p><w:r><w:t>主节点</w:t></w:r></w:p>
              <w:tbl>
                <w:tr><w:tc><w:p><w:r><w:t>子表A</w:t></w:r></w:p></w:tc></w:tr>
              </w:tbl>
            </w:tc>
          </w:tr>
        </w:tbl>
        <w:p><w:r><w:t>尾段说明</w:t></w:r></w:p>
      </w:body>
    </w:document>`;

  const extracted = extractDocxXmlText(nestedXml);
  assert.equal(
    extracted,
    [
      '## 嵌套表格验证',
      '',
      '| 模块 | 子项 |',
      '| --- | --- |',
      '| 核心引擎 | 主节点 子表A |',
      '',
      '尾段说明',
    ].join('\n'),
  );

  // Malformed XML (unclosed tag & unescaped '<' in text) must terminate cleanly without hanging or throwing
  const malformedXml = '<w:document><w:body><w:p><w:r><w:t>1 < 2 ok</w:t></w:r></w:p><w:p><w:r><w:t>unclosed';
  const recovered = extractDocxXmlText(malformedXml);
  assert.ok(recovered.includes('1 < 2 ok'));
  assert.ok(recovered.includes('unclosed'));
});

// ── 4. PDF page-marker preservation ([P1], [P2], ...) ────────────────────────

test('brief-reader & pdf-slides: PDF extraction preserves [P1]/[P3] page markers across pdfjs-dist and macOS Quartz', async () => {
  // Pure formatter unit checks
  assert.equal(formatPdfPageBlock(1, '  Page one\r\nline two  '), '[P1]\nPage one\nline two');
  assert.equal(formatPdfPageBlock(2, '   \n\t  '), '');
  assert.equal(
    formatPdfPages([
      { pageNumber: 1, text: 'Alpha' },
      { pageNumber: 2, text: '   ' },
      { pageNumber: 3, text: 'Gamma' },
    ]),
    '[P1]\nAlpha\n\n[P3]\nGamma',
  );

  await withTempDir('auro-pdf-markers-', async (dir) => {
    const pdfPath = path.join(dir, 'multi-page.pdf');
    // Page 1 has text, Page 2 is blank (e.g. image-only slide), Page 3 has text
    await writeFile(
      pdfPath,
      buildMinimalPdfBuffer([
        ['Executive Summary', 'Revenue reached 120M in Q1'],
        [],
        ['Delivery Roadmap', '4-week on-premise rollout'],
      ]),
    );

    // Non-darwin pdfjs-dist direct API & readBriefFile(platform: 'win32')
    const pdfJsText = await readPdfTextWithPdfJs(pdfPath);
    assert.match(pdfJsText, /^\[P1\]\nExecutive Summary/);
    assert.ok(pdfJsText.includes('Revenue reached 120M in Q1'));
    assert.ok(!pdfJsText.includes('[P2]'), 'blank page 2 should be omitted');
    assert.ok(pdfJsText.includes('\n\n[P3]\nDelivery Roadmap'));

    const winBrief = await readBriefFile(pdfPath, { platform: 'win32' });
    assert.match(winBrief.text, /^\[P1\]\n/);
    assert.ok(!winBrief.text.includes('[P2]'));
    assert.ok(winBrief.text.includes('\n\n[P3]\nDelivery Roadmap'));

    // Native macOS Quartz PDFKit JXA path
    if (process.platform === 'darwin') {
      const macBrief = await readBriefFile(pdfPath, { platform: 'darwin' });
      assert.match(macBrief.text, /^\[P1\]\n/);
      assert.ok(macBrief.text.includes('Executive Summary'));
      assert.ok(!macBrief.text.includes('[P2]'), 'blank page 2 should be omitted on macOS too');
      assert.ok(macBrief.text.includes('\n\n[P3]\n'));
      assert.ok(macBrief.text.includes('Delivery Roadmap'));
    }
  });
});

// ── 5. Security bounds & error handling for XLSX ─────────────────────────────

test('brief-reader (XLSX): enforces zip entry count, XML entry byte limit, total uncompressed limit, and handles corrupt/encrypted/empty files cleanly', async () => {
  await withTempDir('auro-xlsx-sec-', async (dir) => {
    // 5A. Entry count bomb
    const manyEntriesXlsx = path.join(dir, 'too-many-entries.xlsx');
    {
      const z = new JSZip();
      for (let i = 0; i <= MAX_XLSX_ENTRIES; i++) {
        z.file(`x/${i}.txt`, '1');
      }
      await writeFile(manyEntriesXlsx, await z.generateAsync({ type: 'nodebuffer' }));
    }
    await assert.rejects(() => readBriefFile(manyEntriesXlsx), (err: unknown) => err instanceof ZipLimitError);

    // 5B. Single XML entry uncompressed size bomb (sheet1.xml > MAX_XLSX_XML_ENTRY_BYTES)
    const bigXmlXlsx = path.join(dir, 'xml-bomb.xlsx');
    await buildZipFile(
      bigXmlXlsx,
      {
        'xl/workbook.xml': '<workbook><sheets><sheet name="Bomb" r:id="rId1"/></sheets></workbook>',
        'xl/_rels/workbook.xml.rels':
          '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
        'xl/worksheets/sheet1.xml':
          '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>' +
          'A'.repeat(MAX_XLSX_XML_ENTRY_BYTES + 4096) +
          '</t></is></c></row></sheetData></worksheet>',
      },
      true,
    );
    await assert.rejects(() => readBriefFile(bigXmlXlsx), (err: unknown) => err instanceof ZipLimitError);

    // 5C. Total uncompressed XML budget bomb across multiple sheets (> MAX_XLSX_TOTAL_UNCOMPRESSED_BYTES)
    // Pad with XML comments so text output stays tiny while uncompressed XML hits the total budget cap.
    const totalBombXlsx = path.join(dir, 'total-xml-bomb.xlsx');
    const chunkPayload = 'B'.repeat(Math.floor(MAX_XLSX_XML_ENTRY_BYTES * 0.75));
    const sheetCount = Math.ceil(MAX_XLSX_TOTAL_UNCOMPRESSED_BYTES / chunkPayload.length) + 1;
    const totalEntries: Record<string, string> = {
      'xl/workbook.xml': `<workbook><sheets>${Array.from(
        { length: sheetCount },
        (_, i) => `<sheet name="S${i + 1}" r:id="rId${i + 1}"/>`,
      ).join('')}</sheets></workbook>`,
      'xl/_rels/workbook.xml.rels': `<Relationships>${Array.from(
        { length: sheetCount },
        (_, i) =>
          `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`,
      ).join('')}</Relationships>`,
    };
    for (let i = 0; i < sheetCount; i++) {
      totalEntries[`xl/worksheets/sheet${i + 1}.xml`] = `<worksheet><!--${chunkPayload}--><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>ok</t></is></c></row></sheetData></worksheet>`;
    }
    await buildZipFile(totalBombXlsx, totalEntries, true);
    await assert.rejects(() => readBriefFile(totalBombXlsx), (err: unknown) => err instanceof ZipLimitError);

    // 5D. Corrupt non-zip file
    const corruptXlsx = path.join(dir, 'corrupt.xlsx');
    await writeFile(corruptXlsx, 'this is not a zip archive', 'utf8');
    await assert.rejects(() => readBriefFile(corruptXlsx), /无法解析「corrupt\.xlsx」.*已损坏或受密码保护/);

    // 5E. Password-protected OLE2 container (.xlsx encrypted by Excel)
    const oleEncryptedXlsx = path.join(dir, 'encrypted-ole.xlsx');
    await writeFile(oleEncryptedXlsx, Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00, 0x00]));
    await assert.rejects(() => readBriefFile(oleEncryptedXlsx), /无法解析「encrypted-ole\.xlsx」.*已损坏或受密码保护/);

    // 5F. EncryptedPackage inside zip container
    const encryptedPkgXlsx = path.join(dir, 'encrypted-pkg.xlsx');
    await buildZipFile(encryptedPkgXlsx, {
      EncryptionInfo: 'encrypted-header',
      EncryptedPackage: 'ciphertext',
    });
    await assert.rejects(() => readBriefFile(encryptedPkgXlsx), /无法解析「encrypted-pkg\.xlsx」.*已损坏或受密码保护/);

    // 5G. Zip missing xl/workbook.xml
    const noWorkbookXlsx = path.join(dir, 'no-workbook.xlsx');
    await buildZipFile(noWorkbookXlsx, { 'README.txt': 'not an xlsx' });
    await assert.rejects(() => readBriefFile(noWorkbookXlsx), /无法解析「no-workbook\.xlsx」/);

    // 5H. Valid workbook where all sheets are empty
    const emptySheetsXlsx = path.join(dir, 'empty-sheets.xlsx');
    await buildZipFile(emptySheetsXlsx, {
      'xl/workbook.xml': '<workbook><sheets><sheet name="Empty" r:id="rId1"/></sheets></workbook>',
      'xl/_rels/workbook.xml.rels':
        '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
      'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row r="1"><c r="A1" s="1"/></row></sheetData></worksheet>',
    });
    await assert.rejects(() => readBriefFile(emptySheetsXlsx), /「empty-sheets\.xlsx」没有读出有效的表格内容/);

    // 5I. English UI locale renders clean English errors without crashing
    try {
      setUiLocale('en');
      await assert.rejects(() => readBriefFile(corruptXlsx), /Can’t read “corrupt\.xlsx”.*damaged or password protected/);
      await assert.rejects(() => readBriefFile(emptySheetsXlsx), /No readable table content found in “empty-sheets\.xlsx”/);
    } finally {
      setUiLocale('zh-CN');
    }
  });
});
