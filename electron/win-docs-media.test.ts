import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import {
  extractHtmlText,
  extractRtfText,
  readBriefFile,
  readPdfTextWithPdfJs,
} from './brief-reader';
import { deckDir, deckIdFor, loadDeck } from './deck-store';
import {
  disposePdfRenderPool,
  type PdfImageElectronRuntime,
  renderPdfPageJpegCrossPlatform,
} from './pdf-image';
import { readPdfSlidesWithPdfJs } from './pdf-slides';
import { checkDesignPdfSize } from './template-source';
import { MAX_CROSS_PLATFORM_PDF_BYTES } from './file-formats';
import {
  centerCropAndSave,
  copyLocalImageToAsset,
  extractPngPathsFromCodexOutput,
  getImagePixelSize,
  type NativeImageAdapter,
  type NativeImageInstance,
} from './studio-image';
import { StudioService } from './studio-service';
import { studioDeckHtmlPath, writeDeckHtmlFromProject } from './studio-store';
import type { StudioProject } from './types';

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

/**
 * Generates a minimal, spec-compliant PDF buffer with arbitrary pages and text lines
 * (zero OS tools required — runs identically on macOS, Windows, and Linux).
 */
function buildMinimalPdfBuffer(
  pages: string[][],
  opts?: { encrypted?: boolean },
): Buffer {
  const objs: string[] = [];
  const pageCount = pages.length;
  // Obj 1: Catalog, Obj 2: Pages, Obj 3: Helvetica Font
  const pageObjNums: number[] = [];
  let nextObjNum = 4;
  for (let i = 0; i < pageCount; i++) {
    pageObjNums.push(nextObjNum);
    nextObjNum += 2; // page obj + content stream obj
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

  let encryptObjNum: number | null = null;
  if (opts?.encrypted) {
    encryptObjNum = nextObjNum;
    const zeros32 = '00'.repeat(32);
    objs.push(
      `${encryptObjNum} 0 obj\n<< /Filter /Standard /V 1 /R 2 /O <${zeros32}> /U <${zeros32}> /P -4 >>\nendobj\n`,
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
  const encryptRef = encryptObjNum
    ? ` /Encrypt ${encryptObjNum} 0 R /ID [<0123456789abcdef0123456789abcdef> <0123456789abcdef0123456789abcdef>]`
    : '';
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R${encryptRef} >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

// ── 1. Cross-platform PDF slide & text extraction via pdfjs-dist ─────────────

test('pdf-slides & brief-reader: pdfjs-dist extracts slides, titles, media hashes, and brief text cross-platform', async () => {
  await withTempDir('auro-win-pdf-', async (dir) => {
    const pdfPath = path.join(dir, 'deck.pdf');
    await writeFile(
      pdfPath,
      buildMinimalPdfBuffer([
        ['01', 'Quarterly Architecture Review', 'Latency dropped by 42 percent across clusters'],
        ['Next Steps', 'Ship native Windows support cleanly'],
      ]),
    );

    const slides = await readPdfSlidesWithPdfJs(pdfPath);
    assert.equal(slides.length, 2);

    assert.equal(slides[0].index, 1);
    assert.equal(slides[0].hidden, false);
    assert.equal(slides[0].title, 'Quarterly Architecture Review');
    assert.ok(slides[0].text.includes('Latency dropped by 42 percent'));
    assert.equal(slides[0].notes, '');
    assert.ok(slides[0].media && slides[0].media.length === 16);

    assert.equal(slides[1].index, 2);
    assert.equal(slides[1].hidden, false);
    assert.equal(slides[1].title, 'Next Steps');
    assert.ok(slides[1].text.includes('Ship native Windows support cleanly'));
    assert.equal(slides[1].notes, '');
    assert.ok(slides[1].media && slides[1].media.length === 16);

    // Same PDF extracted via cross-platform brief-reader (win32 path)
    const rawText = await readPdfTextWithPdfJs(pdfPath);
    assert.ok(rawText.includes('Quarterly Architecture Review'));
    assert.ok(rawText.includes('Ship native Windows support cleanly'));

    const brief = await readBriefFile(pdfPath, { platform: 'win32' });
    assert.equal(brief.name, 'deck.pdf');
    assert.ok(brief.chars > 30);
    assert.ok(brief.text.includes('Quarterly Architecture Review'));
    assert.ok(brief.text.includes('Next Steps'));
  });
});

test('pdf-slides: pdfjs-dist maps locked, too_many_pages, empty, corrupt, and missing errors identically to macOS', async () => {
  await withTempDir('auro-win-pdf-err-', async (dir) => {
    // Missing file
    await assert.rejects(
      () => readPdfSlidesWithPdfJs(path.join(dir, 'does-not-exist.pdf')),
      /找不到这份 PDF 文件/,
    );

    // Corrupt PDF
    const corruptPath = path.join(dir, 'corrupt.pdf');
    await writeFile(corruptPath, 'not a real pdf payload', 'utf8');
    await assert.rejects(() => readPdfSlidesWithPdfJs(corruptPath), /无法打开这份 PDF 文件/);
    await assert.rejects(() => readBriefFile(corruptPath, { platform: 'win32' }), /corrupt.pdf.*无法打开/);

    // Empty (0-page) PDF
    const emptyPath = path.join(dir, 'empty.pdf');
    await writeFile(emptyPath, buildMinimalPdfBuffer([]));
    await assert.rejects(() => readPdfSlidesWithPdfJs(emptyPath), /没有任何页面|无法打开这份 PDF 文件/);

    // Page count cap (too_many_pages)
    const twoPagePath = path.join(dir, 'two-pages.pdf');
    await writeFile(twoPagePath, buildMinimalPdfBuffer([['Page One'], ['Page Two']]));
    await assert.rejects(
      () => readPdfSlidesWithPdfJs(twoPagePath, { maxPages: 1 }),
      /共 2 页，超过上限（1 页）/,
    );

    // Password-protected PDF (locked)
    const lockedPath = path.join(dir, 'locked.pdf');
    await writeFile(lockedPath, buildMinimalPdfBuffer([['Secret Slide']], { encrypted: true }));
    await assert.rejects(() => readPdfSlidesWithPdfJs(lockedPath), /设了密码保护/);
  });
});

test('Windows design PDF imports respect the page renderer limit', () => {
  checkDesignPdfSize('模板.pdf', MAX_CROSS_PLATFORM_PDF_BYTES, 'win32');
  assert.throws(() => checkDesignPdfSize('模板.pdf', MAX_CROSS_PLATFORM_PDF_BYTES + 1, 'win32'), /模板.pdf.*压缩或拆分/);
  checkDesignPdfSize('模板.pdf', MAX_CROSS_PLATFORM_PDF_BYTES + 1, 'darwin');
});

test('Studio Hub keeps failed PDF drafts and separates same-named references by source', async () => {
  const previous = process.env.STUDIO_TEST_ROOT;
  await withTempDir('auro-hub-pdfs-', async dir => {
    const root = path.join(dir, 'studio');
    process.env.STUDIO_TEST_ROOT = root;
    try {
      const svc = new StudioService();
      const calls: string[][] = [];
      svc.sendChat = async params => { calls.push((params.messageAttachments ?? []).map(a => a.name)); };
      const pdf = async (folder: string, text: string) => {
        const file = path.join(dir, folder, '汇报.pdf');
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, buildMinimalPdfBuffer([text ? [text] : []]));
        return file;
      };
      const blank = await pdf('blank', '');
      const start = async (paths: string[]) => svc.startFromHub({
        styleId: 'cobalt-white', prompt: '', attachments: await svc.inspectHubPaths(paths),
      });
      assert.equal(await start([blank]), null);
      assert.equal(calls.length, 0);
      assert.deepEqual(await readdir(root), []);

      const first = await pdf('a', 'First half');
      const second = await pdf('b', 'Second half');
      assert.ok(await start([first, blank, second]));
      await svc.waitForIdle();
      assert.deepEqual(calls, [['汇报.pdf', '汇报 (2).pdf']]);
      assert.deepEqual(svc.project?.brief.files.map(f => f.text.trim()), ['[P1]\nFirst half', '[P1]\nSecond half']);
      await svc.attachBriefFiles([await pdf('b', 'Updated')]);
      assert.deepEqual(svc.project?.brief.files.map(f => f.text.trim()), ['[P1]\nFirst half', '[P1]\nUpdated']);
    } finally {
      if (previous === undefined) delete process.env.STUDIO_TEST_ROOT;
      else process.env.STUDIO_TEST_ROOT = previous;
    }
  });
});

// ── 2. Cross-platform PDF page JPEG renderer (pdf-image.ts) ──────────────────

test('pdf-image: cross-platform renderer degrades to null in headless Node and uses hardened offscreen BrowserWindow in Electron', async () => {
  await withTempDir('auro-win-pdf-img-', async (dir) => {
    const pdfPath = path.join(dir, 'page.pdf');
    await writeFile(pdfPath, buildMinimalPdfBuffer([['Visual Slide']]));

    // Outside Electron (plain Node test process): degrades gracefully to null
    const headlessRes = await renderPdfPageJpegCrossPlatform(pdfPath, 1);
    assert.equal(headlessRes, null);

    // Invalid page number degrades to null
    assert.equal(await renderPdfPageJpegCrossPlatform(pdfPath, 0), null);

    // Simulated Electron runtime: verifies hardened BrowserWindow options, pooled window & cached PDFDocumentProxy reuse, and cleanup
    let capturedWinOpts: Record<string, unknown> | null = null;
    let windowCreateCount = 0;
    let loadCount = 0;
    let loadedUrl = '';
    const executedCalls: string[] = [];
    let destroyed = false;
    let readyAwaited = false;
    const fakeJpegB64 = Buffer.from('fake-jpeg-binary-payload-longer-than-32-bytes-for-test').toString('base64');

    const mockRuntime: PdfImageElectronRuntime = {
      app: {
        isReady: () => false,
        whenReady: async () => {
          readyAwaited = true;
        },
      },
      BrowserWindow: class FakeBrowserWindow {
        webContents = {
          executeJavaScript: async (code: string) => {
            executedCalls.push(code);
            return fakeJpegB64;
          },
        };
        constructor(options: Record<string, unknown>) {
          windowCreateCount += 1;
          capturedWinOpts = options;
        }
        async loadFile(file: string): Promise<void> {
          loadCount += 1;
          loadedUrl = file;
        }
        async loadURL(url: string): Promise<void> {
          loadCount += 1;
          loadedUrl = url;
        }
        isDestroyed(): boolean {
          return destroyed;
        }
        destroy(): void {
          destroyed = true;
        }
      },
    };

    try {
      const rendered1 = await renderPdfPageJpegCrossPlatform(pdfPath, 1, {
        maxEdge: 800,
        quality: 0.8,
        electronRuntime: mockRuntime,
      });
      const rendered2 = await renderPdfPageJpegCrossPlatform(pdfPath, 2, {
        maxEdge: 800,
        quality: 0.8,
        electronRuntime: mockRuntime,
      });

      assert.equal(rendered1, fakeJpegB64);
      assert.equal(rendered2, fakeJpegB64);
      assert.equal(readyAwaited, true);
      assert.equal(path.basename(loadedUrl), 'pdf-render.html');
      // Pooled window + pdf-render page loaded only once across multiple pages
      assert.equal(windowCreateCount, 1);
      assert.equal(loadCount, 1);
      assert.equal(destroyed, false);
      assert.equal(executedCalls.length, 2);
      assert.ok(executedCalls[0].startsWith('window.renderPdfPage('));
      assert.ok(executedCalls[0].includes(',1,800,0.8,'));
      // Second page reuses cached PDFDocumentProxy with empty base64 payload ("")
      assert.ok(executedCalls[1].startsWith('window.renderPdfPage(...["",2,800,0.8,'));

      const wp = (capturedWinOpts as { show?: boolean; webPreferences?: Record<string, unknown> } | null)?.webPreferences;
      assert.equal((capturedWinOpts as { show?: boolean } | null)?.show, false);
      assert.equal(wp?.offscreen, true);
      assert.equal(wp?.contextIsolation, true);
      assert.equal(wp?.nodeIntegration, false);
      assert.equal(wp?.sandbox, true);
    } finally {
      disposePdfRenderPool();
    }
    assert.equal(destroyed, true);
  });
});

// ── 3. Cross-platform HTML (parse5), RTF, and .doc in brief-reader.ts ────────

test('brief-reader: extractHtmlText (parse5) strips non-content tags and preserves structure', async () => {
  const html = `<!doctype html>
  <html>
    <head>
      <title>Hidden Head Title</title>
      <style>body { color: red; }</style>
      <script>console.log("secret-script");</script>
    </head>
    <body>
      <h1>产品发布方案 &amp; 路线图</h1>
      <p>第一阶段：完成 <strong>Windows</strong> 兼容改造。</p>
      <svg><text>svg-noise</text></svg>
      <table>
        <tr><th>指标</th><th>目标值</th></tr>
        <tr><td>首屏耗时</td><td>&lt; 800ms</td></tr>
      </table>
      <p>联系人：张&#x4e09;<br/>邮箱：team@example.com</p>
    </body>
  </html>`;

  const extracted = extractHtmlText(html);
  assert.ok(!extracted.includes('Hidden Head Title'));
  assert.ok(!extracted.includes('color: red'));
  assert.ok(!extracted.includes('secret-script'));
  assert.ok(!extracted.includes('svg-noise'));
  assert.ok(extracted.includes('产品发布方案 & 路线图'));
  assert.ok(extracted.includes('第一阶段：完成 Windows 兼容改造。'));
  assert.ok(extracted.includes('< 800ms'));
  assert.ok(extracted.includes('联系人：张三'));
  assert.ok(extracted.includes('邮箱：team@example.com'));

  await withTempDir('auro-win-html-', async (dir) => {
    const htmlPath = path.join(dir, 'brief.htm');
    await writeFile(htmlPath, html, 'utf8');
    const brief = await readBriefFile(htmlPath, { platform: 'win32' });
    assert.equal(brief.name, 'brief.htm');
    assert.ok(brief.text.includes('产品发布方案 & 路线图'));
    assert.ok(brief.text.includes('联系人：张三'));
  });
});

test('brief-reader: extractRtfText parses RTF groups, Unicode \\uN, GB18030 hex escapes, and Windows rejects .doc clearly', async () => {
  // \u39033? = 项 (39033 - 65536 = -26503), \u30446? = 目 (30446)
  // \'d6\'d0\'ce\'c4 in GB18030 (ansicpg936) = 中文
  const rtf = [
    '{\\rtf1\\ansi\\ansicpg936\\uc1',
    '{\\fonttbl{\\f0 SimSun;}}',
    '{\\colortbl;\\red0\\green0\\blue0;}',
    '{\\*\\generator Hidden Generator Metadata;}',
    '\\pard\\u-26503?\\u30446?\\u-29099?\\u26597?\\par',
    '\\tab Windows \\\'d6\\\'d0\\\'ce\\\'c4 Brief \\{v1\\} \\\\ ok\\line',
    'End\\emdash Done}',
  ].join('\n');

  const extracted = extractRtfText(rtf);
  assert.ok(!extracted.includes('SimSun'));
  assert.ok(!extracted.includes('Hidden Generator Metadata'));
  assert.ok(extracted.includes('项目'));
  assert.ok(extracted.includes('Windows 中文 Brief {v1} \\ ok'));
  assert.ok(extracted.includes('End—Done'));

  await withTempDir('auro-win-rtf-doc-', async (dir) => {
    const rtfPath = path.join(dir, 'notes.rtf');
    await writeFile(rtfPath, rtf, 'latin1');
    const brief = await readBriefFile(rtfPath, { platform: 'win32' });
    assert.equal(brief.name, 'notes.rtf');
    assert.ok(brief.text.includes('Windows 中文 Brief {v1} \\ ok'));

    const docPath = path.join(dir, 'legacy.doc');
    await writeFile(docPath, Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]));
    await assert.rejects(
      () => readBriefFile(docPath, { platform: 'win32' }),
      /旧版 \.doc 格式.*另存为 \.docx 或 \.pdf/,
    );
  });
});

// ── 4. studio-image.ts fallback when sips is absent ──────────────────────────

function createMockNativeImage(initialWidth: number, initialHeight: number) {
  const ops: Array<{ op: string; arg?: unknown }> = [];

  const makeInstance = (w: number, h: number): NativeImageInstance => ({
    isEmpty: () => false,
    getSize: () => ({ width: w, height: h }),
    crop: (rect) => {
      ops.push({ op: 'crop', arg: rect });
      return makeInstance(rect.width, rect.height);
    },
    resize: (sz) => {
      ops.push({ op: 'resize', arg: sz });
      return makeInstance(sz.width ?? w, sz.height ?? h);
    },
    toJPEG: (quality) => {
      ops.push({ op: 'toJPEG', arg: quality });
      return Buffer.from(`JPEG(${w}x${h},q=${quality})`);
    },
    toPNG: () => {
      ops.push({ op: 'toPNG' });
      return Buffer.from(`PNG(${w}x${h})`);
    },
  });

  const adapter: NativeImageAdapter = {
    createFromPath: (p) => {
      ops.push({ op: 'createFromPath', arg: p });
      return makeInstance(initialWidth, initialHeight);
    },
  };

  return { adapter, ops };
}

test('studio-image: uses Electron nativeImage fallback when sips is absent and guards safely outside Electron', async () => {
  await withTempDir('auro-win-studio-img-', async (dir) => {
    const srcPng = path.join(dir, 'wide.png');
    await writeFile(srcPng, Buffer.from('raw-source-png-bytes'));

    // 1. Dimension reading via nativeImage when sips is absent
    const mock1 = createMockNativeImage(3200, 1600);
    const sz = await getImagePixelSize(srcPng, { hasSips: () => false, nativeImage: mock1.adapter });
    assert.deepEqual(sz, { w: 3200, h: 1600 });

    // Outside Electron (no sips, no nativeImage) returns null safely
    const noSz = await getImagePixelSize(srcPng, { hasSips: () => false, nativeImage: null });
    assert.equal(noSz, null);

    // 2. centerCropAndSave: crops 3200x1600 -> 1:1 (1600x1600? Wait: test 3600x1800 -> 1:1 = 1800x1800 -> resize to 1600x1600 -> toJPEG(88))
    const mock2 = createMockNativeImage(3600, 1800);
    const outJpg = path.join(dir, 'out', 'hero.jpg');
    await centerCropAndSave(srcPng, outJpg, 1.0, { hasSips: () => false, nativeImage: mock2.adapter });

    assert.deepEqual(
      mock2.ops.filter((o) => o.op !== 'createFromPath'),
      [
        { op: 'crop', arg: { x: 900, y: 0, width: 1800, height: 1800 } },
        { op: 'resize', arg: { width: 1600, height: 1600 } },
        { op: 'toJPEG', arg: 88 },
      ],
    );
    assert.equal(await readFile(outJpg, 'utf8'), 'JPEG(1600x1600,q=88)');
    const outFiles = await readdir(path.dirname(outJpg));
    assert.deepEqual(outFiles, ['hero.jpg'], 'must not leave temporary files behind');

    // 3. centerCropAndSave outside Electron (no sips, no nativeImage) degrades safely to copying original file
    const outFallback = path.join(dir, 'out-fallback', 'hero.png');
    await centerCropAndSave(srcPng, outFallback, 1.0, { hasSips: () => false, nativeImage: null });
    assert.equal(await readFile(outFallback, 'utf8'), 'raw-source-png-bytes');

    // 4. copyLocalImageToAsset transcodes non-web format (.bmp) via nativeImage when sips is absent
    const srcBmp = path.join(dir, 'photo.bmp');
    await writeFile(srcBmp, Buffer.from('BM-fake-bmp'));
    const mock3 = createMockNativeImage(3840, 2160);
    const outBmpJpg = path.join(dir, 'assets', 'photo.jpg');
    await copyLocalImageToAsset(srcBmp, outBmpJpg, { hasSips: () => false, nativeImage: mock3.adapter });
    assert.deepEqual(
      mock3.ops.filter((o) => o.op !== 'createFromPath'),
      [
        { op: 'resize', arg: { width: 1920, height: 1080 } },
        { op: 'toJPEG', arg: 88 },
      ],
    );
    assert.equal(await readFile(outBmpJpg, 'utf8'), 'JPEG(1920x1080,q=88)');

    // 5. copyLocalImageToAsset for non-web format outside Electron throws clear Chinese error
    await assert.rejects(
      () => copyLocalImageToAsset(srcBmp, path.join(dir, 'assets', 'fail.jpg'), { hasSips: () => false, nativeImage: null }),
      /缺少图片转码工具/,
    );

    // 6. Codex PNG output path extractor handles Windows drive paths alongside POSIX paths
    const paths = extractPngPathsFromCodexOutput(
      'Generated `C:\\Users\\Alice Smith\\AppData\\Local\\Temp\\slide 01.png` and /tmp/slide-02.png',
    );
    assert.deepEqual(paths, [
      'C:\\Users\\Alice Smith\\AppData\\Local\\Temp\\slide 01.png',
      '/tmp/slide-02.png',
    ]);
  });
});

// ── 5. P2 #8: Deterministic & geometry-sensitive PDF visual fingerprint ──────

function buildMinimalPdfWithRect(rectWidth: number, rgb: [number, number, number], text: string): Buffer {
  const [r, g, b] = rgb;
  const stream = [
    'q',
    `${r} ${g} ${b} rg`,
    `10 20 ${rectWidth} 80 re f`,
    'Q',
    'BT',
    '/F1 16 Tf',
    `1 0 0 1 50 700 Tm (${escapePdfLiteral(text)}) Tj`,
    'ET',
  ].join('\n');
  const objs = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    `5 0 obj\n<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream\nendobj\n`,
  ];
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

test('pdf-slides (P2 #8): pdfjs-dist media fingerprint is stable across loads and detects rect width and color changes', async () => {
  await withTempDir('auro-win-pdf-fp-', async (dir) => {
    const narrowPath = path.join(dir, 'rect-20.pdf');
    const widePath = path.join(dir, 'rect-400.pdf');
    const recoloredPath = path.join(dir, 'rect-20-red.pdf');

    await writeFile(narrowPath, buildMinimalPdfWithRect(20, [0.2, 0.4, 0.8], 'Architecture Slide'));
    await writeFile(widePath, buildMinimalPdfWithRect(400, [0.2, 0.4, 0.8], 'Architecture Slide'));
    await writeFile(recoloredPath, buildMinimalPdfWithRect(20, [0.9, 0.1, 0.1], 'Architecture Slide'));

    // Two completely separate pdfjs-dist document loads must yield identical fingerprints
    const load1 = await readPdfSlidesWithPdfJs(narrowPath);
    const load2 = await readPdfSlidesWithPdfJs(narrowPath);
    assert.equal(load1.length, 1);
    assert.equal(load2.length, 1);
    assert.ok(load1[0].media && load1[0].media.length === 16);
    assert.equal(load1[0].media, load2[0].media, 'same PDF loaded twice must yield identical media hash');

    // Changing only rectangle width (20 -> 400) with identical text must change the media hash
    const wide = await readPdfSlidesWithPdfJs(widePath);
    assert.ok(wide[0].media && wide[0].media.length === 16);
    assert.notEqual(wide[0].media, load1[0].media, 'rectangle width 20 vs 400 must produce different media hash');

    // Changing only fill RGB color must also change the media hash
    const recolored = await readPdfSlidesWithPdfJs(recoloredPath);
    assert.ok(recolored[0].media && recolored[0].media.length === 16);
    assert.notEqual(recolored[0].media, load1[0].media, 'fill color change must produce different media hash');
  });
});

// ── 6. P2 #9: Studio first-sync rollback removes orphaned deck.json ──────────

test('studio-service (P2 #9): first syncToPrep rollback cleans up newly created deck.json when projectSaver fails', async () => {
  const prevStudioRoot = process.env.STUDIO_TEST_ROOT;
  const prevDeckRoot = process.env.DECK_TEST_ROOT;

  await withTempDir('auro-win-sync-rollback-', async (dir) => {
    process.env.STUDIO_TEST_ROOT = path.join(dir, 'studio');
    process.env.DECK_TEST_ROOT = path.join(dir, 'decks');
    try {
      const projectId = 'a1b2c3d4e509';
      const project: StudioProject = {
        id: projectId,
        title: '首同步回滚验证',
        phase: 'ready',
        createdAt: '2026-12-22T00:00:00.000Z',
        updatedAt: '2026-12-22T00:00:00.000Z',
        deckVersion: 1,
        brief: { background: '', notes: '', files: [] },
        outline: {
          projectName: '首同步回滚验证',
          audience: '',
          positioning: '',
          coreBase: '',
          brandName: '',
          styleId: 'cobalt-white',
          talkSec: 180,
          qaSec: 60,
          boundaries: [],
          slides: [],
        },
        slides: [
          {
            id: 'slide-rollback-1',
            layoutId: 'cover',
            chapter: '开篇',
            title: '封面',
            conclusion: '',
            status: 'done',
            sectionHtml: '<section data-layout="cover"><h1>首同步回滚验证</h1></section>',
            cards: {
              guidance: { headline: '首同步回滚验证', flow: ['核心介绍'], keyFacts: [], transition: '' },
              verbatim: { script: '这是一页用于验证首次同步失败回滚的测试口播稿。' },
            },
            budgetSec: 60,
          },
        ],
        messages: [],
        revisions: {},
      };

      await mkdir(path.dirname(studioDeckHtmlPath(projectId)), { recursive: true });
      await writeDeckHtmlFromProject(project);

      const expectedDeckId = deckIdFor(studioDeckHtmlPath(projectId));
      const expectedDeckDir = deckDir(expectedDeckId);
      assert.equal(await loadDeck(expectedDeckId), null);

      const svc = new StudioService({
        scaffoldEnsurer: async () => {},
        pdfExporter: async (_studioId, outPath) => {
          await writeFile(outPath, buildMinimalPdfBuffer([['First Sync Slide']]));
        },
        projectSaver: async () => {
          throw new Error('simulated projectSaver disk error');
        },
      });
      svc.project = project;

      const syncedDeckId = await svc.syncToPrep(true);
      assert.equal(syncedDeckId, undefined, 'failed first sync must not return a linked deckId');

      assert.equal(project.linkedDeckId, undefined);
      assert.equal(await loadDeck(expectedDeckId), null, 'orphaned deck.json must be removed on first-sync rollback');
      assert.equal(existsSync(path.join(expectedDeckDir, 'deck.json')), false);
      assert.equal(existsSync(path.join(expectedDeckDir, 'slides.pdf')), false);
      assert.equal(existsSync(path.join(expectedDeckDir, 'synced-stage')), false);
      assert.equal(existsSync(expectedDeckDir), false, 'newly created empty deck directory must be removed');

      const preview = await svc.previewSyncToPrep();
      assert.equal(preview.alreadySynced, false, 'previewSyncToPrep must report alreadySynced: false after rollback');
    } finally {
      if (prevStudioRoot === undefined) delete process.env.STUDIO_TEST_ROOT;
      else process.env.STUDIO_TEST_ROOT = prevStudioRoot;
      if (prevDeckRoot === undefined) delete process.env.DECK_TEST_ROOT;
      else process.env.DECK_TEST_ROOT = prevDeckRoot;
    }
  });
});
