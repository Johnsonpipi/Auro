import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import JSZip from 'jszip';
import type { AgentMessage } from './llm-agent';
import {
  assembleDeckHtml,
  getTagAttr,
  readCustomStyleManifest,
  reconcileDeckChrome,
  resolveDeckThemeTokens,
  sanitizeHtmlCommentText,
  sanitizeSectionHtml,
  sanitizeSvgContent,
  saveCustomStylePackage,
  setCustomStylesRoot,
  styleDir,
} from './ppt-styles';
import { readBoundedZipEntryBuffer, readSlides, ZipLimitError } from './pptx-text';
import {
  extractCleanSectionOnly,
  estimateAgentMessagesChars,
  estimateToolImageWireChars,
  pruneExcessSessionImages,
  replaceHexColorsSinglePass,
} from './studio-agent';
import {
  copyLocalImageToAsset,
  decodeBoundedBase64Image,
  fetchBoundedImageBuffer,
  validateSafeRemoteImageUrl,
} from './studio-image';
import { StudioService } from './studio-service';
import { StudioSlideJobs } from './studio-slide-jobs';
import {
  loadStudioProject,
  saveStudioProject,
  studioAssetsDir,
  studioDeckDir,
} from './studio-store';
import { importCustomStyleFromZipBuffer } from './style-archive';
import { ingestDesignSource, readHtmlDesignSourcePage } from './template-source';
import type { StudioOutline, StudioProject, StudioSlide } from './types';

let tmpRoot = '';
let prevStudioTestRoot: string | undefined;
let prevStylesRootEnv: string | undefined;

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'auro-final-audit-studio-media-'));
  prevStudioTestRoot = process.env.STUDIO_TEST_ROOT;
  prevStylesRootEnv = process.env.STUDIO_CUSTOM_STYLES_ROOT;
  process.env.STUDIO_TEST_ROOT = path.join(tmpRoot, 'studio');
  delete process.env.STUDIO_CUSTOM_STYLES_ROOT;
  setCustomStylesRoot(path.join(tmpRoot, 'custom-styles'));
});

after(async () => {
  if (prevStudioTestRoot === undefined) delete process.env.STUDIO_TEST_ROOT;
  else process.env.STUDIO_TEST_ROOT = prevStudioTestRoot;
  if (prevStylesRootEnv === undefined) delete process.env.STUDIO_CUSTOM_STYLES_ROOT;
  else process.env.STUDIO_CUSTOM_STYLES_ROOT = prevStylesRootEnv;
  await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
});

test('P1-4 & P2: osascript calls pass "--" separator and resolve PDF paths', async () => {
  const repoRoot = path.resolve(__dirname, '..');
  const pptExportSrc = await readFile(path.join(repoRoot, 'electron/ppt-export.ts'), 'utf8');
  const pdfSlidesSrc = await readFile(path.join(repoRoot, 'electron/pdf-slides.ts'), 'utf8');
  const pdfImageSrc = await readFile(path.join(repoRoot, 'electron/pdf-image.ts'), 'utf8');

  assert.match(pptExportSrc, /\['-e',\s*script,\s*'--',\s*\.\.\.args\]/);
  assert.match(pptExportSrc, /try\s*\{[\s\S]*?runAppleScript\([\s\S]*?save presentation i[\s\S]*?catch\s*\(err\)\s*\{[\s\S]*?rm\(staged/);
  assert.match(pdfSlidesSrc, /path\.resolve\(pdfPath\)/);
  assert.match(pdfSlidesSrc, /\['-l',\s*'JavaScript',\s*'-e',\s*JXA_READ_PDF,\s*'--',\s*resolvedPdfPath\]/);
  assert.match(pdfImageSrc, /path\.resolve\(pdfPath\)/);
  assert.match(pdfImageSrc, /\['-l',\s*'JavaScript',\s*'-e',\s*JXA_SCRIPT,\s*'--',\s*resolvedPdfPath,\s*String\(pageNumber\)\]/);
});

test('P1-5: manifest CSS colors and HTML comment fields are sanitized across save, read, import, theme tokens, and deck chrome', async () => {
  assert.equal(sanitizeHtmlCommentText('foo --!><script>x</script> ---->> bar'), 'foo —!<scriptx</script — bar');
  assert.ok(!sanitizeHtmlCommentText('--!>').includes('--'));
  assert.ok(!sanitizeHtmlCommentText('--!>').includes('>'));

  const deckHtml = assembleDeckHtml(
    'azure-white',
    {
      title: '测试汇报',
      brandName: 'Acme --!><script>alert(1)</script>',
      projectName: 'Proj ---->> <img onerror=1>',
    },
    ['<section data-layout="cover"><h1>OK</h1></section>'],
  );
  assert.ok(!deckHtml.includes('<script>alert(1)</script>'));
  assert.ok(!deckHtml.includes('--!>'));
  assert.ok(!deckHtml.includes('---->>'));

  // Malicious CSS breakout in saveCustomStylePackage & readCustomStyleManifest
  const maliciousColor = '#112233;}</style><script>alert(1)</script>';
  const cat = saveCustomStylePackage({
    styleId: 'custom-css-inject',
    name: '安全样式测试',
    vibe: '测试',
    suitableFor: '测试',
    accentColor: maliciousColor,
    pageBg: 'url(javascript:alert(1))',
    palette: [maliciousColor, '#224466', 'red;}</style><svg onload=1>'],
    styleMd: '# Style',
    shellHtml: '',
    sampleTextTokens: ['tok --!><script>bad()</script>'],
    keepTextTokens: ['keep ---->> <img src=x onerror=1>'],
    layouts: [
      {
        meta: { id: 'chapter', name: '章节 --!><script>', usage: '章节', capacity: '10字', images: '无' },
        sectionHtml: '<section data-layout="chapter"><div data-studio-role="chapter-bar"></div></section>',
      },
    ],
  });

  assert.equal(cat.accentColor, '#1A56C2');
  assert.equal(cat.pageBg, '#FFFFFF');
  assert.deepEqual(cat.palette, ['#224466']);

  // Also test on-disk tampering of manifest.json: readCustomStyleManifest + resolveDeckThemeTokens + reconcileDeckChrome must sanitize
  const mfPath = path.join(styleDir('custom-css-inject'), 'manifest.json');
  const rawMf = JSON.parse(await readFile(mfPath, 'utf8')) as Record<string, unknown>;
  rawMf.accentColor = '#000;}</style><script>pwn()</script>';
  rawMf.pageBg = 'expression(alert(1))';
  rawMf.palette = ['#111111', 'red}</style><script>x</script>', 'blue;background:url(http://evil)'];
  await writeFile(mfPath, JSON.stringify(rawMf, null, 2), 'utf8');

  const mf = readCustomStyleManifest('custom-css-inject');
  assert.ok(mf);
  assert.equal(mf!.accentColor, '#1A56C2');
  assert.equal(mf!.pageBg, '#FFFFFF');
  assert.deepEqual(mf!.palette, ['#111111']);

  const tokens = resolveDeckThemeTokens('custom-css-inject');
  for (const val of Object.values(tokens)) {
    assert.ok(!val.includes('</style>'), `token leaked </style>: ${val}`);
    assert.ok(!val.includes('<script>'), `token leaked <script>: ${val}`);
  }

  const reconciled = reconcileDeckChrome(
    ['<section data-layout="chapter"><div data-studio-role="chapter-bar"></div></section>'],
    'custom-css-inject',
    {},
  );
  assert.ok(!reconciled[0].includes('<script>'));
  assert.ok(reconciled[0].includes('background:#1A56C2'));

  // Import ZIP with malicious manifest colors & malicious SVG asset
  const zip = new JSZip();
  zip.file(
    'manifest.json',
    JSON.stringify({
      id: 'custom-zip-inject',
      name: '导入注入测试',
      accentColor: '#123;}</style><script>evil()</script>',
      pageBg: 'url(https://evil.example/bg.png)',
      palette: ['#223344', 'red}</style><script>x</script>'],
    }),
  );
  zip.file(
    'layouts.html',
    '<!-- @layout cover | 封面 | 封面 | 容量：10字 | 图片：无 -->\n<section><h1>Hi</h1></section>',
  );
  zip.file(
    'assets/logo.svg',
    '<!DOCTYPE svg [<!ENTITY xxe "bad">]><svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(2)</script><foreignObject><body onload=alert(3)></body></foreignObject><rect width="10" height="10" fill="#1A56C2"/></svg>',
  );
  const zipBuf = await zip.generateAsync({ type: 'nodebuffer' });
  const imported = await importCustomStyleFromZipBuffer(zipBuf, { conflictStrategy: 'overwrite' });
  assert.equal(imported.status, 'imported');
  if (imported.status === 'imported') {
    assert.equal(imported.catalog.accentColor, '#1A56C2');
    assert.equal(imported.catalog.pageBg, '#FFFFFF');
    assert.deepEqual(imported.catalog.palette, ['#223344']);
  }
  const importedSvg = await readFile(path.join(styleDir('custom-zip-inject'), 'assets', 'logo.svg'), 'utf8');
  assert.doesNotMatch(importedSvg, /<script|onload|<foreignObject|<!DOCTYPE/i);
  assert.match(importedSvg, /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(importedSvg, /<rect\b/);
});

test('P1-6: sanitizeSectionHtml defeats mXSS, dangerous elements, data:image/svg+xml, and unclosed <style>; sanitizeSvgContent preserves safe vector styles', async () => {
  // 1. Classic mXSS via <math><mtext><table><mglyph><style>
  const mxss =
    '<section><math><mtext><table><mglyph><style><!--</style><img title="--><img src=1 onerror=alert(1)>"></section>';
  const cleanedMxss = sanitizeSectionHtml(mxss);
  assert.doesNotMatch(cleanedMxss, /<math|onerror|alert\(/i);
  // Idempotent on second pass
  assert.equal(sanitizeSectionHtml(cleanedMxss), cleanedMxss);

  // 2. noscript / noembed / noframes / xmp / svg <use> / data:image/svg+xml
  const multi =
    '<section>' +
    '<noscript><img src=x onerror=alert(1)></noscript>' +
    '<noembed><script>alert(2)</script></noembed>' +
    '<noframes><script>alert(3)</script></noframes>' +
    '<xmp><script>alert(4)</script></xmp>' +
    '<svg><use href="https://evil.example/a.svg#x"></use><circle cx="5" cy="5" r="4"/></svg>' +
    '<img src="data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+">' +
    '<img src="data:image/png;base64,iVBORw0KGgo=">' +
    '<div style="background:url(data:image/svg+xml,<svg onload=1>)">box</div>' +
    '</section>';
  const cleanedMulti = sanitizeSectionHtml(multi);
  assert.doesNotMatch(cleanedMulti, /<noscript|<noembed|<noframes|<xmp|<use|data:image\/svg\+xml|onerror|<script/i);
  assert.match(cleanedMulti, /data:image\/png;base64,iVBORw0KGgo=/);
  assert.match(cleanedMulti, /<circle\b/);

  // 3. Unclosed <style> inside <section> must be closed by mandatory parse5 serialization
  const unclosedStyle = '<section><style>.a{color:red}</section>';
  const cleanedStyle = sanitizeSectionHtml(unclosedStyle);
  assert.match(cleanedStyle, /<\/style>/i);

  // 4. Standalone SVG sanitizer strips scripts/SMIL/use/external URLs while keeping local <style> + gradient refs
  const dirtySvg =
    '<?xml version="1.0"?><!DOCTYPE svg><svg viewBox="0 0 100 40" onclick="evil()">' +
    '<style>.cls-1{fill:url(#g1);} @import url(https://evil/a.css); .x{background:url(https://evil/t.png);}</style>' +
    '<defs><linearGradient id="g1"><stop offset="0%" stop-color="#1A56C2"/></linearGradient></defs>' +
    '<script>alert(1)</script><use href="#g1"/><animate attributeName="x" to="10"/>' +
    '<rect class="cls-1" width="80" height="30"/></svg>';
  const cleanSvg = sanitizeSvgContent(dirtySvg);
  assert.doesNotMatch(cleanSvg, /<script|onclick|<use|<animate|@import|https:\/\/evil|<!DOCTYPE|<\?xml/i);
  assert.match(cleanSvg, /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(cleanSvg, /fill:url\(#g1\)/);
  assert.match(cleanSvg, /<rect\b/);

  // 5. copyLocalImageToAsset sanitizes .svg on upload
  const srcSvg = path.join(tmpRoot, 'dirty-upload.svg');
  const outSvg = path.join(tmpRoot, 'out-upload.svg');
  await writeFile(srcSvg, dirtySvg, 'utf8');
  await copyLocalImageToAsset(srcSvg, outSvg);
  const copiedSvg = await readFile(outSvg, 'utf8');
  assert.doesNotMatch(copiedSvg, /<script|onclick|<use|<animate/i);
  assert.match(copiedSvg, /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);

  // 6. studio-guest.js hardening & video-state ReferenceError fix
  const guestSrc = await readFile(path.resolve(__dirname, '../resources/ppt-studio/runtime/studio-guest.js'), 'utf8');
  assert.match(guestSrc, /if\s*\(!commit\)\s*\{[\s\S]*?createElement\('template'\)[\s\S]*?sanitizeDomTree\(tpl\.content\)/);
  assert.match(guestSrc, /DANGEROUS_SELECTOR[\s\S]*?math[\s\S]*?noscript[\s\S]*?use/);
  assert.match(guestSrc, /image-slot:video-state[\s\S]*?const stage = getStage\(\);/);
});

test('P1-7: studio-image enforces HTTPS-only SSRF guards, validates redirects, and caps streaming/base64 bytes', async () => {
  const blockedUrls = [
    'file:///etc/passwd',
    'studio://project/abc/deck/index.html',
    'http://example.com/a.png',
    'https://localhost/a.png',
    'https://127.0.0.1/a.png',
    'https://169.254.169.254/latest/meta-data/',
    'https://10.0.0.1/a.png',
    'https://172.16.5.4/a.png',
    'https://192.168.1.1/a.png',
    'https://[::1]/a.png',
    'https://[::ffff:127.0.0.1]/a.png',
    'https://[fe80::1]/a.png',
    'https://[fc00::1]/a.png',
    'https://service.internal/a.png',
    'https://user:pass@example.com/a.png',
  ];
  for (const bad of blockedUrls) {
    assert.throws(() => validateSafeRemoteImageUrl(bad), `expected SSRF rejection for ${bad}`);
  }
  assert.equal(validateSafeRemoteImageUrl('https://cdn.example.com/img.png').hostname, 'cdn.example.com');

  // Redirect from public HTTPS URL to loopback must be rejected
  const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
  await assert.rejects(
    () =>
      fetchBoundedImageBuffer(
        'https://cdn.example.com/start.png',
        undefined,
        1024,
        async () => new Response(null, { status: 302, headers: { location: 'https://127.0.0.1/secret.png' } }),
        publicLookup,
      ),
    /本机或内网/,
  );

  // Streaming body exceeding maxBytes must abort cleanly
  await assert.rejects(
    () =>
      fetchBoundedImageBuffer(
        'https://cdn.example.com/huge.png',
        undefined,
        64,
        async () => {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(40));
              controller.enqueue(new Uint8Array(40));
              controller.close();
            },
          });
          return new Response(stream, { status: 200 });
        },
        publicLookup,
      ),
    /上限/,
  );

  // Base64 decode byte cap
  const okBuf = decodeBoundedBase64Image(Buffer.from('hello').toString('base64'), 16);
  assert.equal(okBuf.toString('utf8'), 'hello');
  assert.throws(
    () => decodeBoundedBase64Image(Buffer.alloc(100, 0x41).toString('base64'), 32),
    /上限/,
  );
});

test('P1-8 & P2: readBoundedZipEntryBuffer hard-aborts zip bomb with forged uncompressedSize===0 and XML/HTML decoders guard out-of-range code points', async () => {
  const zip = new JSZip();
  zip.file('bomb.xml', Buffer.alloc(10 * 1024 * 1024, 0));
  const rawZipBuf = await zip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 9 },
  });

  const loaded = await JSZip.loadAsync(rawZipBuf);
  const entry = loaded.file('bomb.xml')!;
  // Forge header uncompressedSize === 0 (classic zip bomb evasion)
  (entry as unknown as { _data: { uncompressedSize: number } })._data.uncompressedSize = 0;

  const t0 = Date.now();
  const budget = { totalBytes: 0, maxTotalBytes: 2 * 1024 * 1024 };
  await assert.rejects(
    () =>
      readBoundedZipEntryBuffer(entry, {
        maxEntryBytes: 256 * 1024,
        budget,
        label: 'PPTX',
      }),
    (err: unknown) => err instanceof ZipLimitError,
  );
  assert.ok(Date.now() - t0 < 500, 'native zlib maxOutputLength should abort zip bomb immediately');

  // Remaining total budget === 0 must throw ZipLimitError (not RangeError from maxOutputLength: 0)
  const smallZip = new JSZip();
  smallZip.file('a.txt', 'hello world');
  const smallLoaded = await JSZip.loadAsync(
    await smallZip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }),
  );
  const smallEntry = smallLoaded.file('a.txt')!;
  (smallEntry as unknown as { _data: { uncompressedSize: number } })._data.uncompressedSize = 0;
  await assert.rejects(
    () =>
      readBoundedZipEntryBuffer(smallEntry, {
        maxEntryBytes: 1024,
        budget: { totalBytes: 1024, maxTotalBytes: 1024 },
        label: '模板包',
      }),
    (err: unknown) => err instanceof ZipLimitError && err.message.includes('总大小'),
  );

  // Out-of-range numeric character references must not throw RangeError
  assert.equal(getTagAttr('<div title="&#x110000; &#9999999; &#65;"></div>', 'div', 'title'), '&#x110000; &#9999999; A');

  // PPTX decodeXml with out-of-range numeric entities must not crash readSlides
  const pptxZip = new JSZip();
  pptxZip.file(
    'ppt/presentation.xml',
    '<p:presentation><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>',
  );
  pptxZip.file(
    'ppt/_rels/presentation.xml.rels',
    '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>',
  );
  pptxZip.file(
    'ppt/slides/slide1.xml',
    '<p:sld><p:cSld><p:spTree><p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Safe &#x110000; &#9999999; &#x41;</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>',
  );
  pptxZip.file('ppt/slides/_rels/slide1.xml.rels', '<Relationships/>');
  const pptxPath = path.join(tmpRoot, 'entities.pptx');
  await writeFile(pptxPath, await pptxZip.generateAsync({ type: 'nodebuffer' }));
  const slides = await readSlides(pptxPath);
  assert.equal(slides.length, 1);
  assert.equal(slides[0].title, 'Safe &#x110000; &#9999999; A');
});

test('P2: studio-agent nested <section>, simultaneous hex swap, and extraImages accounting/pruning', () => {
  // 1. Greedy <section> extraction preserves nested <section>
  const nested = '```html\n<section data-label="outer"><section class="inner">A</section><p>After</p></section>\n```';
  const extracted = extractCleanSectionOnly(nested, '<section>fallback</section>');
  assert.ok(extracted.includes('<section class="inner">A</section>'));
  assert.ok(extracted.includes('<p>After</p>'));

  // 2. Single-pass hex replacement swaps colors cleanly without cascading collision
  const swapped = replaceHexColorsSinglePass(
    '<section style="background:#111111;color:#222222"><span>#111111</span></section>',
    [
      { from: '#111111', to: '#222222' },
      { from: '#222222', to: '#111111' },
    ],
  );
  assert.equal(swapped.count, 3);
  assert.equal(swapped.html, '<section style="background:#222222;color:#111111"><span>#222222</span></section>');

  // 3. extraImages counted in estimateAgentMessagesChars / estimateToolImageWireChars and pruned by pruneExcessSessionImages
  const bigChunk = 'A'.repeat(2 * 1024 * 1024);
  const msgs: AgentMessage[] = [
    {
      role: 'tool',
      results: [
        {
          callId: 'c1',
          name: 'inspect_design_source',
          output: { ok: true },
          extraImages: [{ mimeType: 'image/jpeg', data: bigChunk }],
        },
      ],
    },
    {
      role: 'tool',
      results: [
        {
          callId: 'c2',
          name: 'view_slide_screenshot',
          output: { ok: true },
          extraImages: [{ mimeType: 'image/jpeg', data: bigChunk }],
        },
      ],
    },
    {
      role: 'tool',
      results: [
        {
          callId: 'c3',
          name: 'view_slide_screenshot',
          output: { ok: true },
          extraImages: [{ mimeType: 'image/jpeg', data: bigChunk }],
        },
      ],
    },
  ];
  assert.equal(estimateToolImageWireChars(msgs), 3 * bigChunk.length);
  assert.ok(estimateAgentMessagesChars(msgs) >= 3 * 4000);

  const pruned = pruneExcessSessionImages(msgs);
  const firstTool = pruned[0];
  assert.equal(firstTool.role, 'tool');
  if (firstTool.role === 'tool') {
    assert.equal(firstTool.results[0].extraImages, undefined, 'oldest extraImages should be pruned');
  }
  const lastTool = pruned[2];
  assert.equal(lastTool.role, 'tool');
  if (lastTool.role === 'tool') {
    assert.equal(lastTool.results[0].extraImages?.length, 1, 'most recent 2 tool results stay intact');
  }
});

test('P2: studio-service poster GC (*-poster.*), MAX_HUB_IMAGE_BYTES cap, SVG sanitization, and init() stale generating settlement', async () => {
  const svc = new StudioService();
  const project = await svc.createProject('Poster GC 测试', 'azure-white');

  // 1. Poster GC removes unreferenced `video-xxx-poster.jpg`
  const assetsDir = studioAssetsDir(project.id);
  await mkdir(assetsDir, { recursive: true });
  const videoRel = 'assets/video-0123456789abcdef.mp4';
  const posterRel = 'assets/video-0123456789abcdef-poster.jpg';
  const videoPath = path.join(studioDeckDir(project.id), videoRel);
  const posterPath = path.join(studioDeckDir(project.id), posterRel);
  await writeFile(videoPath, Buffer.from('fake-mp4'));
  await writeFile(posterPath, Buffer.from('fake-jpg'));

  project.uploadedVideos = [
    {
      id: 'vid-1',
      name: 'demo.mp4',
      assetRelPath: videoRel,
      posterRelPath: posterRel,
      sizeBytes: 8,
    },
  ];
  await saveStudioProject(project);
  await svc.removeUploadedVideo('vid-1');
  assert.equal(existsSync(videoPath), false, 'unreferenced video asset should be deleted');
  assert.equal(existsSync(posterPath), false, 'unreferenced *-poster.jpg asset should be deleted');

  // 2. attachUploadedImages enforces 20 MB cap on dataUrl and sanitizes .svg
  const hugeDataUrl = `data:image/png;base64,${'A'.repeat(28 * 1024 * 1024)}`;
  const oversized = await svc.attachUploadedImages([{ name: 'huge.png', dataUrl: hugeDataUrl }]);
  assert.equal(oversized.length, 0);

  const dirtySvgDataUrl = `data:image/svg+xml;base64,${Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>x()</script><rect width="10" height="10"/></svg>',
    'utf8',
  ).toString('base64')}`;
  const cleanUploaded = await svc.attachUploadedImages([{ name: 'clean-logo.svg', dataUrl: dirtySvgDataUrl }]);
  assert.equal(cleanUploaded.length, 1);
  const storedSvg = await readFile(path.join(studioDeckDir(project.id), cleanUploaded[0].assetRelPath), 'utf8');
  assert.doesNotMatch(storedSvg, /<script|onload/i);

  // 3. init() settles stale slide.status === 'generating' to 'error'
  project.phase = 'generating';
  project.slides = [
    {
      id: 's1',
      layoutId: 'cover',
      chapter: '封面',
      title: '封面',
      conclusion: '',
      status: 'generating',
      sectionHtml: '<section data-studio-generating="true"></section>',
      budgetSec: 30,
    },
  ];
  await saveStudioProject(project);

  const freshSvc = new StudioService();
  await freshSvc.init();
  assert.equal(freshSvc.project?.phase, 'ready');
  assert.equal(freshSvc.project?.slides[0].status, 'error');
  assert.ok(freshSvc.project?.slides[0].error);
});

test('P2: StudioSlideJobs save failure re-inserts only failing slideId without overwriting concurrent completions', async () => {
  const outline: StudioOutline = {
    projectName: 'Jobs Test',
    brandName: 'Auro',
    audience: 'Team',
    positioning: 'Pos',
    coreBase: 'Base',
    boundaries: [],
    styleId: 'azure-white',
    talkSec: 120,
    qaSec: 60,
    slides: [
      {
        id: 's1',
        chapter: 'C1',
        title: 'S1',
        layoutId: 'cover',
        conclusion: 'C1',
        pointsMarkdown: '',
        visualBrief: '',
        speakerIntent: '',
        budgetSec: 60,
      },
      {
        id: 's2',
        chapter: 'C2',
        title: 'S2',
        layoutId: 'cards-3',
        conclusion: 'C2',
        pointsMarkdown: '',
        visualBrief: '',
        speakerIntent: '',
        budgetSec: 60,
      },
    ],
  };

  const slides: StudioSlide[] = outline.slides.map((s) => ({
    id: s.id,
    layoutId: s.layoutId,
    chapter: s.chapter,
    title: s.title,
    conclusion: s.conclusion,
    status: 'generating',
    sectionHtml: '<section></section>',
    budgetSec: s.budgetSec,
  }));

  const project: StudioProject = {
    id: 'a1b2c3d4e5f6',
    title: 'Jobs Test',
    phase: 'generating',
    brief: { background: '', notes: '', files: [] },
    outline,
    slides,
    messages: [],
    revisions: {},
    deckVersion: 1,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  let releaseS1Fail!: () => void;
  const s1Gate = new Promise<void>((resolve) => {
    releaseS1Fail = resolve;
  });

  const host = {
    project,
    setProgress: () => {},
    saveProject: async () => {},
    emitStateChanged: async () => {},
    generateSingleSlideFromSpec: async () => {
      throw new Error('unused');
    },
    writeDeckAndSyncCanvas: async (_mode: string, index?: number) => {
      if (index === 0) {
        await s1Gate;
        throw new Error('disk full on s1');
      }
      // index === 1 succeeds cleanly while index === 0 is in flight
    },
  };

  const controller = new AbortController();
  const jobs = new StudioSlideJobs(
    {
      host: host as never,
      userPrompt: '生成',
      signal: controller.signal,
    } as never,
    async (_call, params) => {
      project.slides[0].status = 'done';
      project.slides[1].status = 'done';
      const p0 = params.host.writeDeckAndSyncCanvas('single', 0).catch(() => {});
      await params.host.writeDeckAndSyncCanvas('single', 1);
      releaseS1Fail();
      await p0;
      return { callId: 'c', name: 'generate_slides_batch', output: { ok: true } };
    },
  );

  await jobs.accept({ id: 'call-1', name: 'generate_slides_batch', args: { slideNumbers: [1, 2] } });
  jobs.notifyPlannerIdle();
  await jobs.join();

  // s2 succeeded and must NOT be re-added to pendingIds when s1's save threw!
  assert.deepEqual(project.slideJob?.pendingIds, ['s1']);
  assert.equal(project.slides[0].status, 'error');
  assert.equal(project.slides[1].status, 'done');
});

test('P2: template-source guards relPath traversal and sanitizes imported SVG assets; html-deck-inspector isolates session partition', async () => {
  const projDir = path.join(tmpRoot, 'tpl-proj');
  const assetsDir = path.join(projDir, 'deck', 'assets');
  await mkdir(assetsDir, { recursive: true });

  // 1. readHtmlDesignSourcePage rejects path traversal in source.relPath
  await assert.rejects(
    () =>
      readHtmlDesignSourcePage(
        projDir,
        {
          id: 'ds-evil',
          kind: 'html',
          name: 'evil.html',
          relPath: '../../etc/passwd',
          pageCount: 1,
          createdAt: new Date().toISOString(),
        },
        1,
      ),
    /路径非法/,
  );

  // 2. ingestDesignSource sanitizes referenced .svg files
  const srcDir = path.join(tmpRoot, 'html-src');
  await mkdir(srcDir, { recursive: true });
  await writeFile(
    path.join(srcDir, 'icon.svg'),
    '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>pwn()</script><circle cx="8" cy="8" r="6"/></svg>',
    'utf8',
  );
  const htmlPath = path.join(srcDir, 'design.html');
  await writeFile(
    htmlPath,
    '<!DOCTYPE html><html><body><section><img src="./icon.svg"><h1>Design</h1></section></body></html>',
    'utf8',
  );
  const ingested = await ingestDesignSource(htmlPath, projDir, assetsDir);
  assert.equal(ingested.extractedAssets?.length, 1);
  const importedAssetPath = path.join(projDir, 'deck', ingested.extractedAssets![0]);
  const importedAssetSvg = await readFile(importedAssetPath, 'utf8');
  assert.doesNotMatch(importedAssetSvg, /<script|onload/i);
  assert.match(importedAssetSvg, /<circle\b/);

  // 3. html-deck-inspector uses dedicated session partition, default-deny permissions, & attaches .catch() to losing Promise.race branches
  const inspectorSrc = await readFile(path.resolve(__dirname, '../electron/html-deck-inspector.ts'), 'utf8');
  assert.match(inspectorSrc, /INSPECTOR_PARTITION\s*=\s*'studio-inspector'/);
  assert.match(inspectorSrc, /session\.fromPartition\(INSPECTOR_PARTITION\)/);
  assert.match(inspectorSrc, /sess\.setPermissionRequestHandler\(/);
  assert.match(inspectorSrc, /sess\.setPermissionCheckHandler\(\(\) => false\)/);
  assert.match(inspectorSrc, /sess\.on\('will-download'/);
  assert.match(inspectorSrc, /void loadPromise\.catch\(\(\) => \{\}\)/);
  assert.match(inspectorSrc, /void workPromise\.catch\(\(\) => \{\}\)/);
});

test('P2: studio-ai checks batchBudgetMs inside missingInChunk loop and studio-service persists non-current rename/wiki cleanly', async () => {
  const studioAiSrc = await readFile(path.resolve(__dirname, '../electron/studio-ai.ts'), 'utf8');
  assert.match(
    studioAiSrc,
    /for\s*\(let mi = 0; mi < missingInChunk\.length; mi\+\+\)[\s\S]*?if\s*\(budgetMs > 0 && Date\.now\(\) - startedAt >= budgetMs\)[\s\S]*?remainingIndices\.push\(\.\.\.missingInChunk\.slice\(mi\)\)/,
  );

  // Concurrent non-current renameProject & assignProjectWiki serialize cleanly without losing updates
  const svc = new StudioService();
  const p1 = await svc.createProject('并发项目A', 'azure-white');
  const p2 = await svc.createProject('并发项目B', 'azure-white');
  assert.equal(svc.project?.id, p2.id);

  await Promise.all([
    svc.renameProject(p1.id, '并发项目A-重命名'),
    svc.assignProjectWiki(p1.id, 'wiki-123'),
  ]);
  const reloaded = await loadStudioProject(p1.id);
  assert.equal(reloaded?.title, '并发项目A-重命名');
  assert.equal(reloaded?.wikiId, 'wiki-123');
});
