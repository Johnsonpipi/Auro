import { rendererRequire } from './test-support/renderer-locale';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import * as vm from 'node:vm';
import JSZip from 'jszip';
import ts from 'typescript';
import {
  isDangerousInlineCssStyle,
  sanitizeStyleSheetCss,
  SVG_CSS_SANITIZE_OPTIONS,
} from './css-sanitize';
import { computeExportTimeoutMs, isAllowedInspectorRequestUrl } from './html-deck-inspector';
import {
  sanitizeSectionHtml,
  sanitizeSvgContent,
  setCustomStylesRoot,
} from './ppt-styles';
import { importCustomStyleFromZipBuffer } from './style-archive';
import {
  buildStandaloneDeckHtml,
  exportStudioDeckHtml,
  rewriteHtmlAssets,
} from './studio-html-export';
import {
  copyLocalImageToAsset,
  fetchBoundedImageBuffer,
  fetchWithTransientRetry,
  validateImageGenBaseUrl,
} from './studio-image';
import {
  assembleDeckForPptx,
  buildPptxBuffer,
  encodePng,
  writeDeckPptxFile,
  type DeckExportData,
} from './studio-pptx-export';
import { studioResponseHeaders } from './studio-protocol';
import { StudioService } from './studio-service';
import { StudioSlideJobs } from './studio-slide-jobs';
import {
  loadStudioProject,
  pruneOrphanedProjectRevisions,
  saveStudioProject,
  studioAssetsDir,
  writeDeckHtmlFromProject,
} from './studio-store';
import { importHtmlResources } from './template-source';
import type { StudioAgentHost, StudioAgentRunParams } from './studio-agent';
import type { StudioOutline, StudioProject } from './types';

let tmpRoot = '';
const repoRoot = path.resolve(__dirname, '..');

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'auro-studio-fixes-p1-'));
  process.env.STUDIO_TEST_ROOT = path.join(tmpRoot, 'studio');
  process.env.DECK_TEST_ROOT = path.join(tmpRoot, 'decks');
  process.env.SETTINGS_TEST_ROOT = path.join(tmpRoot, 'settings');
});

after(async () => {
  setCustomStylesRoot(null);
  delete process.env.STUDIO_TEST_ROOT;
  delete process.env.DECK_TEST_ROOT;
  delete process.env.SETTINGS_TEST_ROOT;
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
});

async function loadTranspiledFrontendModule<T>(relPath: string): Promise<T> {
  const fullPath = path.join(repoRoot, relPath);
  const src = await readFile(fullPath, 'utf8');
  const transpiled = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: fullPath,
  }).outputText;
  const mod = { exports: {} as T };
  const fn = new Function('exports', 'require', 'module', '__filename', '__dirname', transpiled);
  fn(mod.exports, rendererRequire(require), mod, fullPath, path.dirname(fullPath));
  return mod.exports;
}

function makeTestProject(id: string, styleId: StudioOutline['styleId'] = 'azure-white'): StudioProject {
  const now = new Date().toISOString();
  return {
    id,
    title: '原始演示方案',
    phase: 'ready',
    createdAt: now,
    updatedAt: now,
    deckVersion: 1,
    brief: { background: '测试背景', notes: '', files: [] },
    outline: {
      projectName: '原始演示方案',
      brandName: '拾光阅读',
      audience: '技术委员会',
      positioning: '核心方案',
      coreBase: '高可靠底座',
      boundaries: [],
      styleId,
      talkSec: 600,
      qaSec: 300,
      slides: [
        {
          id: 's1',
          layoutId: 'cover',
          chapter: '封面',
          title: '拾光阅读平台',
          conclusion: '核心结论一',
          pointsMarkdown: '- 要点 1',
          visualBrief: '封面图',
          speakerIntent: '开场',
          budgetSec: 60,
        },
        {
          id: 's2',
          layoutId: 'auto',
          chapter: '架构',
          title: '三层解耦架构',
          conclusion: '核心结论二',
          pointsMarkdown: '- 要点 2',
          visualBrief: '架构图',
          speakerIntent: '架构讲解',
          budgetSec: 90,
        },
        {
          id: 's3',
          layoutId: 'auto',
          chapter: '价值',
          title: '客户量化收益',
          conclusion: '核心结论三',
          pointsMarkdown: '- 要点 3',
          visualBrief: '收益图',
          speakerIntent: '价值收口',
          budgetSec: 90,
        },
      ],
    },
    slides: [
      {
        id: 's1',
        layoutId: 'cover',
        chapter: '封面',
        title: '拾光阅读平台',
        conclusion: '核心结论一',
        status: 'done',
        budgetSec: 60,
        sectionHtml: '<section data-layout="cover"><h1>拾光阅读平台</h1><image-slot id="hero" placeholder="主视觉"></image-slot></section>',
      },
      {
        id: 's2',
        layoutId: 'auto',
        chapter: '架构',
        title: '三层解耦架构',
        conclusion: '核心结论二',
        status: 'done',
        budgetSec: 90,
        sectionHtml: '<section data-layout="auto"><h2>三层解耦架构</h2></section>',
      },
      {
        id: 's3',
        layoutId: 'auto',
        chapter: '价值',
        title: '客户量化收益',
        conclusion: '核心结论三',
        status: 'done',
        budgetSec: 90,
        sectionHtml: '<section data-layout="auto"><h2>客户量化收益</h2></section>',
      },
    ],
    messages: [],
    revisions: {},
  };
}

// ── 1. CSS comment-stripping & hex-escape-decoding sanitizer ──────────────────

test('P1-7: css-sanitize blocks comment-split and hex-escaped @import/url/expression/behavior across HTML <style>, SVG, and style-archive', async () => {
  const adversarialCss = [
    '@im/**/port url("https://evil.example/a.css");',
    '\\40 import "https://evil.example/hex.css";',
    '.a { background: u/**/rl(https://evil.example/beacon.png); }',
    '.b { background: \\75 rl("https://evil.example/hex-url.png"); }',
    '.c { width: ex/**/pression(alert(1)); }',
    '.d { width: ex\\70 ression(alert(2)); }',
    '.e { be/**/havior: url(evil.htc); -moz-bin\\64 ing: url("https://evil.example/xbl.xml"); }',
    '.f { background: url("data:image/svg+xml;base64,PHN2Zy8+"); }',
    '.g { background-image: image-set("https://evil.example/set.png" 1x); }',
    '.safe-local { background: url(assets/ok.png); color: #1A56C2; }',
    '.safe-data { background: url("data:image/png;base64,iVBORw0KGgo="); }',
    '.safe-hash { fill: url(#grad1); }',
  ].join('\n');

  const cleanCss = sanitizeStyleSheetCss(adversarialCss);
  assert.doesNotMatch(cleanCss, /@import|evil\.example|expression\s*\(|behavior\s*:|-moz-binding|data:image\/svg\+xml/i);
  assert.match(cleanCss, /url\(assets\/ok\.png\)/);
  assert.match(cleanCss, /data:image\/png;base64,/);
  assert.match(cleanCss, /url\(#grad1\)/);

  // Idempotent on second pass
  assert.equal(sanitizeStyleSheetCss(cleanCss), cleanCss);

  // Inline style check rejects obfuscated external URLs, hex escapes, and SVG data URIs
  assert.equal(isDangerousInlineCssStyle('background: u/**/rl(https://evil.example/a.png)'), true);
  assert.equal(isDangerousInlineCssStyle('background: \\75 rl(https://evil.example/a.png)'), true);
  assert.equal(isDangerousInlineCssStyle('background: url(data:image/svg+xml,<svg/>)'), true);
  assert.equal(isDangerousInlineCssStyle('be\\68 avior: url(x.htc)'), true);
  assert.equal(isDangerousInlineCssStyle('color: #1A56C2; background: url(assets/bg.png)'), false);
  assert.equal(isDangerousInlineCssStyle('fill: url(#g1)', SVG_CSS_SANITIZE_OPTIONS), false);
  assert.equal(isDangerousInlineCssStyle('fill: u/**/rl(assets/x.png)', SVG_CSS_SANITIZE_OPTIONS), true);

  // sanitizeSectionHtml now sanitizes XHTML <style> element text AND obfuscated inline style attrs
  const dirtySection =
    '<section data-layout="auto">' +
    '<style>@im/**/port "https://evil.example/leak.css"; .x { background: \\75 rl(https://evil.example/px.png); } .ok { color: #123456; }</style>' +
    '<div style="background: \\75 rl(https://evil.example/inline.png)">drop-style</div>' +
    '<div style="color:#123456">keep-style</div>' +
    '</section>';
  const cleanSection = sanitizeSectionHtml(dirtySection);
  assert.doesNotMatch(cleanSection, /evil\.example|@import/i);
  assert.match(cleanSection, /color:\s*#123456/);
  assert.ok(cleanSection.includes('keep-style'));

  // sanitizeSvgContent defeats comment/hex-escaped CSS in both <style> and inline style
  const dirtySvg =
    '<svg viewBox="0 0 100 40">' +
    '<style>.a{fill:url(#g1)} .b{background:u/**/rl(https://evil.example/svg.png)} @im/**/port "https://evil.example/a.css";</style>' +
    '<rect style="fill:\\75 rl(https://evil.example/rect.png)" width="10" height="10"/>' +
    '</svg>';
  const cleanSvg = sanitizeSvgContent(dirtySvg);
  assert.doesNotMatch(cleanSvg, /evil\.example|@import/i);
  assert.match(cleanSvg, /fill:url\(#g1\)/);

  // style-archive import sanitizes assets/*.css files inside ZIP
  const customRoot = path.join(tmpRoot, 'custom-styles-css-test');
  setCustomStylesRoot(customRoot);
  try {
    const zip = new JSZip();
    zip.file(
      'manifest.json',
      JSON.stringify({
        id: 'custom-css-san-test',
        name: 'CSS 清洗测试模板',
        vibe: 'clean',
        suitableFor: 'test',
        accentColor: '#1A56C2',
        pageBg: '#FFFFFF',
        palette: ['#1A56C2', '#FFFFFF'],
        dnaSummary: 'test',
        formatVersion: 1,
      }),
    );
    zip.file(
      'layouts.html',
      '<!-- @layout id="cover" name="封面" usage="封面" capacity="少字" images="无" -->\n<section data-layout="cover"><h1>标题</h1></section>',
    );
    zip.file(
      'assets/theme.css',
      '/* evil */ @im/**/port url("https://evil.example/zip.css"); .ok { color: #0F172A; background: \\75 rl(https://evil.example/bg.png); }',
    );
    const zipBuf = await zip.generateAsync({ type: 'nodebuffer' });
    const imported = await importCustomStyleFromZipBuffer(zipBuf, { conflictStrategy: 'overwrite' });
    assert.equal(imported.status, 'imported');
    const savedCss = await readFile(path.join(customRoot, imported.catalog.id, 'assets', 'theme.css'), 'utf8');
    assert.doesNotMatch(savedCss, /evil\.example|@import/i);
    assert.match(savedCss, /color:\s*#0F172A/);
  } finally {
    setCustomStylesRoot(null);
  }
});

// ── 2. studio:// CSP & INSPECTOR_PARTITION default-deny allowlist ───────────

test('P0-2: studioResponseHeaders tightens img-src/font-src CSP, supports .ogv, and INSPECTOR_PARTITION enforces default-deny allowlist', () => {
  const htmlHeaders = studioResponseHeaders('.html');
  const csp = htmlHeaders['Content-Security-Policy'];
  assert.match(csp, /img-src 'self' data: blob:;/);
  assert.doesNotMatch(csp, /img-src[^;]*https:/);
  assert.match(csp, /font-src 'self' data: https:\/\/fonts\.gstatic\.com;/);
  assert.doesNotMatch(csp, /font-src[^;]*https:(?!\/\/fonts\.gstatic\.com)/);

  assert.equal(studioResponseHeaders('.ogv')['Content-Type'], 'video/ogg');

  // Inspector webRequest allowlist policy
  assert.equal(isAllowedInspectorRequestUrl('studio://project/abc/deck/index.html', false), true);
  assert.equal(isAllowedInspectorRequestUrl('data:image/png;base64,AAAA', false), true);
  assert.equal(isAllowedInspectorRequestUrl('blob:studio://project/abc/123', false), true);
  assert.equal(isAllowedInspectorRequestUrl('https://fonts.googleapis.com/css2?family=Inter', false), true);
  assert.equal(isAllowedInspectorRequestUrl('https://fonts.gstatic.com/s/inter/v1.woff2', false), true);
  assert.equal(isAllowedInspectorRequestUrl('https://fonts.googleapis.com/css2?family=Inter', true), false);
  assert.equal(isAllowedInspectorRequestUrl('https://attacker.example/beacon.png', false), false);
  assert.equal(isAllowedInspectorRequestUrl('https://127.0.0.1:8443/internal', false), false);
  assert.equal(isAllowedInspectorRequestUrl('http://169.254.169.254/latest/meta-data/', false), false);
  assert.equal(isAllowedInspectorRequestUrl('file:///etc/passwd', false), false);

  // Slide-scaled export timeout grows beyond 120s for large decks
  assert.equal(computeExportTimeoutMs(5), 120_000);
  assert.ok(computeExportTimeoutMs(40) > 120_000);
  assert.equal(computeExportTimeoutMs(10, 45_000), 45_000);
});

// ── 3. studio-image DNS-SSRF, openaiBaseUrl validation, transient retry ─────

test('P1-1B & P2-14: studio-image rejects private DNS resolutions on initial & redirect hops, validates openaiBaseUrl, retries 429/5xx, and copies atomically', async () => {
  // Initial host resolving to loopback / RFC1918 / metadata / IPv6 loopback / mixed public+private
  for (const resolvedIp of ['127.0.0.1', '10.0.0.8', '169.254.169.254', '192.168.1.50', '::1', '::ffff:127.0.0.1']) {
    let fetchCalled = false;
    await assert.rejects(
      () =>
        fetchBoundedImageBuffer(
          'https://rebind.example.test/image.png',
          undefined,
          1024,
          async () => {
            fetchCalled = true;
            return new Response(Buffer.from('ok'), { status: 200 });
          },
          async () => [
            { address: '93.184.216.34', family: 4 },
            { address: resolvedIp, family: resolvedIp.includes(':') ? 6 : 4 },
          ],
        ),
      /本机或内网/,
      `expected DNS-SSRF rejection for resolved IP ${resolvedIp}`,
    );
    assert.equal(fetchCalled, false, `fetchImpl must not be called before DNS check rejects ${resolvedIp}`);
  }

  // Redirect hop resolving to private IP via DNS must be rejected before fetching hop 2
  let hopCalls = 0;
  await assert.rejects(
    () =>
      fetchBoundedImageBuffer(
        'https://public-start.example.test/img.png',
        undefined,
        1024,
        async (url) => {
          hopCalls += 1;
          if (url.includes('public-start')) {
            return new Response(null, { status: 302, headers: { location: 'https://internal-hop.example.test/secret.png' } });
          }
          return new Response(Buffer.from('secret'), { status: 200 });
        },
        async (host) =>
          host === 'public-start.example.test'
            ? [{ address: '93.184.216.34', family: 4 }]
            : [{ address: '10.20.30.40', family: 4 }],
      ),
    /本机或内网/,
  );
  assert.equal(hopCalls, 1, 'second hop resolving to RFC1918 must never be fetched');

  // validateImageGenBaseUrl allows HTTPS and explicit loopback HTTP, rejects non-loopback HTTP & internal/metadata/creds
  assert.equal(validateImageGenBaseUrl('https://api.openai.com/v1').origin, 'https://api.openai.com');
  assert.equal(validateImageGenBaseUrl('http://127.0.0.1:11434/v1').hostname, '127.0.0.1');
  assert.equal(validateImageGenBaseUrl('http://localhost:8000/v1').hostname, 'localhost');
  for (const badBase of [
    'http://evil.example.com/v1',
    'file:///etc/passwd',
    'https://169.254.169.254/latest',
    'https://10.0.0.1/v1',
    'https://user:pass@api.openai.com/v1',
    'not-a-url',
  ]) {
    assert.throws(() => validateImageGenBaseUrl(badBase), `expected rejection for baseUrl ${badBase}`);
  }

  // fetchWithTransientRetry retries 429 & 503 with backoff, succeeds on 3rd attempt, never retries 400
  let attempts = 0;
  const delays: number[] = [];
  const okRes = await fetchWithTransientRetry(
    async () => {
      attempts += 1;
      if (attempts === 1) return new Response('rate limit', { status: 429 });
      if (attempts === 2) return new Response('unavailable', { status: 503 });
      return new Response('ok', { status: 200 });
    },
    {
      maxAttempts: 3,
      baseDelayMs: 50,
      sleepFn: async (ms) => {
        delays.push(ms);
      },
    },
  );
  assert.equal(okRes.status, 200);
  assert.equal(attempts, 3);
  assert.deepEqual(delays, [50, 100]);

  let badAttempts = 0;
  const badRes = await fetchWithTransientRetry(
    async () => {
      badAttempts += 1;
      return new Response('bad request', { status: 400 });
    },
    { maxAttempts: 3, sleepFn: async () => {} },
  );
  assert.equal(badRes.status, 400);
  assert.equal(badAttempts, 1);

  // copyLocalImageToAsset writes raster file atomically without leaving .tmp files
  const imgDir = path.join(tmpRoot, 'atomic-img');
  await mkdir(imgDir, { recursive: true });
  const srcPng = path.join(imgDir, 'in.png');
  const outPng = path.join(imgDir, 'out.png');
  const pngBuf = encodePng(1, 1, Buffer.from([255, 0, 0, 255]));
  await writeFile(srcPng, pngBuf);
  await copyLocalImageToAsset(srcPng, outPng);
  assert.deepEqual(await readFile(outPng), pngBuf);
  const leftovers = (await readdir(imgDir)).filter((f) => f.includes('.tmp'));
  assert.equal(leftovers.length, 0);
});

// ── 4. template-source limits, CSS sanitization & broad-dir harvesting guard ─

test('P1-8: template-source enforces asset count, total byte, CSS @import depth caps, sanitizes CSS, and blocks broad-dir harvesting', async () => {
  const work = path.join(tmpRoot, 'tpl-limits');
  const srcDir = path.join(work, 'src');
  const destDir = path.join(work, 'dest');
  await mkdir(srcDir, { recursive: true });
  await mkdir(destDir, { recursive: true });

  // Asset count cap & total byte cap
  const imgTags: string[] = [];
  for (let i = 0; i < 6; i++) {
    await writeFile(path.join(srcDir, `p${i}.png`), Buffer.alloc(600, i + 1));
    imgTags.push(`<img src="p${i}.png">`);
  }
  const cappedCount = await importHtmlResources(imgTags.join(''), srcDir, destDir, { maxAssets: 3 });
  assert.equal(cappedCount.assets.length, 3);

  const destBytes = path.join(work, 'dest-bytes');
  await mkdir(destBytes, { recursive: true });
  const cappedBytes = await importHtmlResources(imgTags.join(''), srcDir, destBytes, { maxTotalBytes: 1500 });
  assert.equal(cappedBytes.assets.length, 2, 'only 2x600=1200 bytes fit within 1500 byte budget');

  // CSS @import recursion depth cap + sanitization of external/obfuscated CSS
  const cssDir = path.join(work, 'css-depth');
  const cssDest = path.join(work, 'css-dest');
  await mkdir(cssDir, { recursive: true });
  await mkdir(cssDest, { recursive: true });
  await writeFile(
    path.join(cssDir, 'l1.css'),
    '/* secret prompt injection */ @import "l2.css"; @im/**/port "https://evil.example/x.css"; .a{background:\\75 rl(https://evil.example/b.png);color:#111}',
  );
  await writeFile(path.join(cssDir, 'l2.css'), '@import "l3.css"; .b{color:#222}');
  await writeFile(path.join(cssDir, 'l3.css'), '@import "l4.css"; .c{color:#333}');
  await writeFile(path.join(cssDir, 'l4.css'), '.d{color:#444}');
  const depthRes = await importHtmlResources(
    '<head><link rel="stylesheet" href="l1.css"></head><body><section>hi</section></body>',
    cssDir,
    cssDest,
    { maxCssDepth: 2 },
  );
  // l1 (depth 0 -> 1) and l2 (depth 1 -> 2) copied; l3 blocked at depth === maxCssDepth (2)
  assert.equal(depthRes.assets.length, 2);
  assert.doesNotMatch(depthRes.agentReadable, /secret prompt injection|evil\.example|@import/i);
  assert.match(depthRes.agentReadable, /color:#111/);
  assert.match(depthRes.agentReadable, /color:#222/);
  assert.doesNotMatch(depthRes.agentReadable, /color:#333/);

  // Broad user directory guard (simulating ~/Downloads/demo.html):
  // sibling secret.png & other/leak.css blocked; companion demo_files/ok.png allowed
  const broadDir = path.join(work, 'fake-downloads');
  const broadDest = path.join(work, 'broad-dest');
  await mkdir(path.join(broadDir, 'other'), { recursive: true });
  await mkdir(path.join(broadDir, 'demo_files'), { recursive: true });
  await mkdir(broadDest, { recursive: true });
  await writeFile(path.join(broadDir, 'sibling-secret.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  await writeFile(path.join(broadDir, 'other', 'leak.css'), 'body{color:red}');
  await writeFile(path.join(broadDir, 'demo_files', 'ok.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01]));
  const broadRes = await importHtmlResources(
    '<head><link rel="stylesheet" href="other/leak.css"></head><body><img src="sibling-secret.png"><img src="demo_files/ok.png"></body>',
    broadDir,
    broadDest,
    { forceBroadRoot: true, htmlFileName: 'demo.html' },
  );
  assert.equal(broadRes.assets.length, 1);
  assert.match(broadRes.assets[0], /src-ok-/);
  assert.doesNotMatch(broadRes.agentReadable, /color:red|src-sibling-secret|src-leak/);
  assert.equal((await readdir(broadDest)).length, 1, 'only demo_files/ok.png should be copied into dest');
});

// ── 5. studio-html-export size budget, AST rewrite safety & AbortSignal ─────

test('P1-17: studio-html-export enforces inline byte budget, honors AbortSignal, and rewrites only HTML/CSS attributes without corrupting text nodes', async () => {
  const projectId = 'html_export_p1_budget';
  const assetsDir = studioAssetsDir(projectId);
  await mkdir(assetsDir, { recursive: true });
  await writeFile(path.join(assetsDir, 'a.png'), Buffer.alloc(1024, 0x42));
  await writeFile(path.join(assetsDir, 'big.mp4'), Buffer.alloc(2048, 0x55));

  const project = makeTestProject(projectId);
  project.slides = [
    {
      id: 's1',
      layoutId: 'cover',
      chapter: '封面',
      title: '演示',
      conclusion: '结论',
      status: 'done',
      budgetSec: 60,
      sectionHtml:
        '<section data-layout="cover">' +
        '<img src="assets/a.png" data-prompt="示例 src=&quot;assets/a.png&quot; url(assets/a.png)">' +
        '<p class="literal">请填写 src="assets/a.png" 和 url(assets/a.png)</p>' +
        '<image-slot id="v1" media="video" src="assets/big.mp4"></image-slot>' +
        '</section>',
    },
  ];

  // Oversized media rejected cleanly before base64 encoding
  await assert.rejects(
    () => buildStandaloneDeckHtml(project, { maxInlineBytes: 1500 }),
    /导出体积超限/,
  );

  // Aborted signal rejects before writing file
  const abortCtrl = new AbortController();
  abortCtrl.abort();
  const outHtml = path.join(tmpRoot, 'aborted-export.html');
  await assert.rejects(
    () => exportStudioDeckHtml(project, outHtml, { signal: abortCtrl.signal }),
    /操作已取消/,
  );
  assert.equal(existsSync(outHtml), false);

  // Safe AST rewriting: attribute `src` is inlined, while visible text node & `data-prompt` remain untouched!
  const built = await buildStandaloneDeckHtml(project, { maxInlineBytes: 100_000 });
  assert.ok(built.html.includes('请填写 src="assets/a.png" 和 url(assets/a.png)'), 'visible text node must not be corrupted');
  assert.ok(built.html.includes('data-prompt="示例 src=&quot;assets/a.png&quot; url(assets/a.png)"'), 'non-URL attribute must not be corrupted');
  assert.ok(built.html.includes('src="data:image/png;base64,'), 'img src attribute must be inlined');

  // Direct rewriteHtmlAssets sanity check on comments & text nodes
  const map = new Map([['assets/a.png', { dataUri: 'data:image/png;base64,AA==', isVideo: false }]]);
  const used = new Set<string>();
  const rewritten = rewriteHtmlAssets(
    '<!DOCTYPE html><html><head><style>.bg{background:url("assets/a.png")}</style></head><body><!-- src="assets/a.png" --><p>url(assets/a.png)</p><img src="assets/a.png"></body></html>',
    map,
    used,
  );
  assert.ok(rewritten.includes('<!-- src="assets/a.png" -->'));
  assert.ok(rewritten.includes('<p>url(assets/a.png)</p>'));
  assert.ok(rewritten.includes('<img src="data:image/png;base64,AA==">'));
  assert.ok(rewritten.includes('url("data:image/png;base64,AA==")'));
});

// ── 6. studio-pptx-export surrogates, spcPts clamping, .webp/.svg & Abort ───

test('P1-18: studio-pptx-export strips lone UTF-16 surrogates, clamps spcPts, transcodes or safely omits .webp/.svg, and honors AbortSignal', async () => {
  const dir = path.join(tmpRoot, 'pptx-p1-checks');
  await mkdir(dir, { recursive: true });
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
                L: -50, // negative line spacing -> must clamp to 0
                before: Number.NaN, // NaN -> must clamp to 0
                runs: [{ text: `标题${loneHigh}测试${validEmoji}${loneLow}`, font: 'Arial', size: 32, color: '111111' }],
              },
              {
                L: 999_999, // huge -> must clamp to 158400
                before: 500_000, // huge -> must clamp to 158400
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

  // Case A: Transcoder converts .webp to PNG, returns null for .svg -> .webp embedded as image/png, .svg safely omitted with warning, zero application/octet-stream!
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

  // Lone surrogates stripped while valid emoji preserved
  assert.equal(/[\uD800-\uDFFF]/.test(slideXml.replaceAll(validEmoji, '')), false);
  assert.equal(/[\uD800-\uDFFF]/.test(coreXml.replaceAll(validEmoji, '')), false);
  assert.ok(slideXml.includes(`标题测试${validEmoji}`));
  assert.ok(coreXml.includes(`测试标题${validEmoji}`));

  // spcPts clamped strictly within [0, 158400] with no NaN or negatives
  assert.doesNotMatch(slideXml, /spcPts val="(?:NaN|-)/);
  assert.match(slideXml, /<a:lnSpc><a:spcPts val="0"\/><\/a:lnSpc><a:spcBef><a:spcPts val="0"\/><\/a:spcBef>/);
  assert.match(slideXml, /<a:lnSpc><a:spcPts val="158400"\/><\/a:lnSpc><a:spcBef><a:spcPts val="158400"\/><\/a:spcBef>/);

  // AbortSignal prevents overwriting output PPTX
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

// ── 7. StudioSlideJobs subset rebuild & micro-batch retry/heartbeat ─────────

test('P1-27: StudioSlideJobs.accept allows subset rebuild after checking and wraps generateSlidesBatchFromSpecs with retry + progress', async () => {
  const project = makeTestProject('slide_job_subset_p1');
  let batchAttempts = 0;
  const progressLabels: string[] = [];

  const host: StudioAgentHost = {
    project,
    saveProject: async () => {},
    writeDeckAndSyncCanvas: async () => {},
    pushRevision: () => {},
    focusSlide: () => {},
    setProgress: (p) => {
      if (p?.label) progressLabels.push(p.label);
    },
    emitStateChanged: async () => {},
    inspectDeck: async () => ({
      report: { ok: true, total: 3, checkedAt: new Date().toISOString(), problems: [], residue: [], warnings: [] },
      slotSizes: {},
    }),
    captureSlideScreenshot: async () => ({
      base64Jpeg: '',
      mimeType: 'image/jpeg',
      width: 1920,
      height: 1080,
      slideLabel: '01',
    }),
    generateSlotImages: async () => ({ generated: 0, skippedUser: 0 }),
    generateSingleSlideFromSpec: async () => ({ sectionHtml: '<section>single</section>' }),
    generateSlidesBatchFromSpecs: async (input) => {
      batchAttempts += 1;
      if (batchAttempts === 1) {
        throw new Error('HTTP 503 Service Unavailable');
      }
      const map = new Map<number, { sectionHtml: string }>();
      for (const item of input.items) {
        map.set(item.slideIndex, { sectionHtml: `<section data-rebuilt="1">P${item.slideIndex + 1}</section>` });
      }
      return map;
    },
  };

  const runParams: StudioAgentRunParams = {
    host,
    mode: 'chat',
    userPrompt: '重做第 2 页',
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
  };

  const generatedBatches: number[][] = [];
  const jobs = new StudioSlideJobs(runParams, async (call, p) => {
    const nums = (call.args.slideNumbers as number[]) ?? [];
    generatedBatches.push(nums);
    if (p.host.generateSlidesBatchFromSpecs && project.outline) {
      const items = nums.map((n) => ({ slideIndex: n - 1, slideSpec: project.outline!.slides[n - 1] }));
      const map = await p.host.generateSlidesBatchFromSpecs({
        outline: project.outline,
        items,
        brief: project.brief,
      });
      for (const [idx, val] of map.entries()) {
        project.slides[idx].sectionHtml = val.sectionHtml;
        project.slides[idx].status = 'done';
        await p.host.writeDeckAndSyncCanvas('single', idx);
      }
    }
    return { callId: call.id, name: call.name, output: { ok: true } };
  });

  // Simulate an already-completed full-deck job sitting in phase === 'checking' (worker === undefined)
  const priorJob = {
    id: 'job-prior',
    userPrompt: '生成整套',
    outlineHash: '',
    targetIds: ['s1', 's2', 's3'],
    pendingIds: [],
    phase: 'checking' as const,
    mode: 'build-deck' as const,
  };
  // Seed matching outlineHash by running an initial accept with all 3 slides first
  project.slides.forEach((s) => {
    s.status = 'generating';
    s.sectionHtml = '';
  });
  const firstReceipt = await jobs.accept({ id: 'c1', name: 'generate_slides_batch', args: {} });
  assert.equal((firstReceipt.output as { status?: string }).status, 'accepted');
  jobs.notifyPlannerIdle();
  await jobs.join();
  assert.equal(jobs.job?.phase, 'checking');
  assert.equal(batchAttempts, 2, 'generateSlidesBatchFromSpecs should retry once on 503');
  assert.ok(progressLabels.some((l) => l.includes('重试') && l.includes('P01')));

  // Implicit full-scope call with no slideNumbers while checking still bounces cleanly
  const bounced = await jobs.accept({ id: 'c2', name: 'generate_slides_batch', args: {} });
  assert.equal((bounced.output as { status?: string }).status, 'checking');

  // Explicit subset rebuild (`slideNumbers: [2]`) MUST be accepted (NOT bounced by sameScope!)
  const subsetReceipt = await jobs.accept({ id: 'c3', name: 'generate_slides_batch', args: { slideNumbers: [2] } });
  assert.equal((subsetReceipt.output as { status?: string }).status, 'accepted');
  jobs.notifyPlannerIdle();
  await jobs.join();
  assert.deepEqual(generatedBatches[generatedBatches.length - 1], [2]);
  void priorJob;
});

// ── 8. StudioService: quit teardown, applyTweaks rollback, atomic video, poster defer, revision GC ──

test('P1-11 & P1-19 & P1-28: StudioService awaits non-slideJob quit teardown, rolls back applyTweaks on non-abort error, repairs poisoned video files, defers mid-run poster save, and prunes orphaned revisions', async () => {
  // (a) suspendSlideJobOnQuit awaits active non-slideJob exclusive() run until settlement finishes
  let runSettled = false;
  let releaseAgent!: () => void;
  const agentStarted = new Promise<void>((resolve) => {
    releaseAgent = resolve;
  });
  const svcQuit = new StudioService({
    agentRunner: async (params) => {
      releaseAgent();
      await new Promise<void>((resolve) => {
        params.signal.addEventListener('abort', () => setTimeout(resolve, 40), { once: true });
      });
      runSettled = true;
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    },
  });
  const quitProj = makeTestProject('quit_non_slidejob_01');
  await saveStudioProject(quitProj);
  svcQuit.project = quitProj;

  const chatPromise = svcQuit.sendChat({ prompt: '润色整份大纲' });
  await agentStarted;
  assert.equal(svcQuit.isRunning, true);
  await svcQuit.suspendSlideJobOnQuit(2_000);
  assert.equal(runSettled, true, 'suspendSlideJobOnQuit must await active non-slideJob run settlement');
  assert.equal(svcQuit.isRunning, false);
  await chatPromise;

  // (b) applyTweaks rolls back title, brandName, styleId, and slides completely on non-abort error
  const svcRollback = new StudioService({
    scaffoldEnsurer: async () => {
      throw new Error('模拟磁盘写入失败');
    },
  });
  const rbProj = makeTestProject('apply_tweaks_rollback_01', 'azure-white');
  await writeDeckHtmlFromProject(rbProj);
  svcRollback.project = rbProj;

  await svcRollback.applyTweaks({
    styleId: 'ocean-vermilion',
    brandName: '新品牌名',
    projectName: '新方案名',
  });
  assert.equal(rbProj.title, '原始演示方案');
  assert.equal(rbProj.outline?.styleId, 'azure-white');
  assert.equal(rbProj.outline?.brandName, '拾光阅读');
  assert.equal(rbProj.outline?.projectName, '原始演示方案');
  assert.ok(rbProj.slides[0].sectionHtml.includes('拾光阅读平台'));

  // (c) stageSlotVideoBytes atomically repairs a poisoned 0-byte file at the same SHA-256 filename
  const vidProj = makeTestProject('video_atomic_repair_01');
  await writeDeckHtmlFromProject(vidProj);
  const svcVid = new StudioService();
  svcVid.project = vidProj;

  const validVideoBytes = Buffer.from('00000018ftypmp42valid-video-payload-bytes', 'utf8');
  const digest = createHash('sha256').update(validVideoBytes).digest('hex').slice(0, 16);
  const poisonedPath = path.join(studioAssetsDir(vidProj.id), `video-${digest}.mp4`);
  await mkdir(path.dirname(poisonedPath), { recursive: true });
  await writeFile(poisonedPath, Buffer.alloc(0)); // simulate truncated/0-byte poisoned file from crash

  const staged = await svcVid.stageSlotVideoBytes('hero', 'demo.mp4', validVideoBytes);
  assert.ok(staged);
  assert.equal(staged.copiedFresh, true, 'must overwrite truncated poisoned video instead of skipping on existsSync');
  const repairedStat = await stat(poisonedPath);
  assert.equal(repairedStat.size, validVideoBytes.length);
  assert.deepEqual(await readFile(poisonedPath), validVideoBytes);

  // (d) saveUploadedVideoPoster defers project.json mutation while an agent run is active and flushes after settle
  let resumePosterRun!: () => void;
  let markPosterRunStarted!: () => void;
  const posterRunStarted = new Promise<void>((resolve) => {
    markPosterRunStarted = resolve;
  });
  const svcPoster = new StudioService({
    agentRunner: async () => {
      markPosterRunStarted();
      await new Promise<void>((r) => {
        resumePosterRun = r;
      });
      return {
        id: 'msg-poster-1',
        role: 'assistant',
        createdAt: new Date().toISOString(),
        text: '完成',
      };
    },
  });
  const p = makeTestProject('poster_defer_01');
  p.uploadedVideos = [
    { id: 'vid-1', name: 'demo.mp4', assetRelPath: 'assets/video-0000000000000000.mp4', sizeBytes: 100, sha256: '0'.repeat(64) },
  ];
  await saveStudioProject(p);
  svcPoster.project = p;

  const turnP = svcPoster.sendChat({ prompt: '分析结构' });
  await posterRunStarted;
  const revDuringRun = p.stateRevision;
  const ok = await svcPoster.saveUploadedVideoPoster(
    'vid-1',
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    12.4,
    p.id,
  );
  assert.equal(ok, true);
  assert.equal(p.uploadedVideos[0].posterRelPath, undefined, 'must not mutate project mid-agent-run');
  assert.equal(p.stateRevision, revDuringRun, 'must not flush saveStudioProject mid-agent-run');

  resumePosterRun();
  await turnP;
  for (let i = 0; i < 40 && !p.uploadedVideos[0].posterRelPath; i++) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(p.uploadedVideos[0].posterRelPath, 'deferred poster must flush cleanly once run settles');
  assert.equal(p.uploadedVideos[0].durationSec, 12.4);

  // (e) pruneOrphanedProjectRevisions cleans deleted slide IDs on saveStudioProject
  const gcProj = makeTestProject('revision_gc_01');
  gcProj.revisions = {
    s1: [{ revId: 'r1', createdAt: new Date().toISOString(), reason: 'edit', layoutId: 'cover', sectionHtml: '<section>1</section>' }],
    deleted_slide_x: [{ revId: 'r2', createdAt: new Date().toISOString(), reason: 'old', layoutId: 'auto', sectionHtml: '<section>dead</section>' }],
  };
  gcProj.scriptRevisions = {
    s2: [
      {
        revId: 'sr1',
        createdAt: new Date().toISOString(),
        reason: 'edit',
        cards: { guidance: { headline: 'h', flow: [], keyFacts: [], transition: '' }, verbatim: { script: 'live' } },
      },
    ],
    deleted_slide_y: [
      {
        revId: 'sr2',
        createdAt: new Date().toISOString(),
        reason: 'old',
        cards: { guidance: { headline: 'h', flow: [], keyFacts: [], transition: '' }, verbatim: { script: 'dead' } },
      },
    ],
  };
  assert.equal(pruneOrphanedProjectRevisions(gcProj), 2);
  await saveStudioProject(gcProj);
  const reloaded = await loadStudioProject(gcProj.id);
  assert.ok(reloaded?.revisions.s1);
  assert.equal(reloaded?.revisions.deleted_slide_x, undefined);
  assert.ok(reloaded?.scriptRevisions?.s2);
  assert.equal(reloaded?.scriptRevisions?.deleted_slide_y, undefined);
});

// ── 9. Guest protocol validation, studio-guest pick-slot media, videoPoster discard ──

test('P1-19 & P1-21: readGuestMessage validates variants strictly, studio-guest pick-slot emits media=video/image, and verifyAndCommitStagedVideo discards on commit failure', async () => {
  // (a) Behavioral test of src/prep/studio/protocol.ts readGuestMessage
  const proto = await loadTranspiledFrontendModule<{
    readGuestMessage: (data: unknown) => Record<string, unknown> | null;
  }>('src/prep/studio/protocol.ts');

  assert.deepEqual(proto.readGuestMessage({ __studio: true, type: 'present-exit' }), { type: 'present-exit' });
  assert.deepEqual(proto.readGuestMessage({ __studio: true, type: 'present-blackout' }), { type: 'present-blackout' });
  assert.deepEqual(
    proto.readGuestMessage({ __studio: true, type: 'pick-slot', slotId: 'vid-1', media: 'video', slideIndex: 1 }),
    { type: 'pick-slot', slotId: 'vid-1', media: 'video', slideIndex: 1 },
  );

  // Reject malformed untrusted payloads
  assert.equal(proto.readGuestMessage({ __studio: true, type: 'pick-slot', slotId: '' }), null);
  assert.equal(proto.readGuestMessage({ __studio: true, type: 'pick-slot', slotId: 'a', media: 'audio' }), null);
  assert.equal(proto.readGuestMessage({ __studio: true, type: 'ready', index: '0', total: 3 }), null);
  assert.equal(proto.readGuestMessage({ __studio: true, type: 'slidechange', index: -1, total: 3 }), null);
  assert.equal(proto.readGuestMessage({ __studio: true, type: 'section-edited', slideIndex: 0, sectionHtml: 123 }), null);
  assert.equal(proto.readGuestMessage({ __studio: true, type: 'deck-mutated', sections: ['ok', 42] }), null);
  assert.equal(proto.readGuestMessage({ __studio: true, type: 'write-sidecar', file: '', content: '{}' }), null);
  assert.equal(proto.readGuestMessage({ __studio: true, type: 'undo-slide', slideIndex: 1.5 }), null);

  // (b) Execute real studio-guest.js in a minimal DOM sandbox and fire `image-slot:pick` for video & image slots
  const guestSrc = await readFile(path.join(repoRoot, 'resources/ppt-studio/runtime/studio-guest.js'), 'utf8');
  const posted: Array<Record<string, unknown>> = [];
  const docListeners = new Map<string, Array<(e: unknown) => void>>();
  const winListeners = new Map<string, Array<(e: unknown) => void>>();

  const mockSection = { tagName: 'SECTION', querySelectorAll: () => [] };
  const makeSlotEl = (id: string, attrs: Record<string, string>, isVideo?: boolean) => ({
    id,
    tagName: 'IMAGE-SLOT',
    closest: (sel: string) => (sel === 'section' ? mockSection : null),
    getAttribute: (k: string) => attrs[k] ?? null,
    ...(isVideo !== undefined ? { isVideoSlot: () => isVideo } : {}),
  });

  const sandbox: Record<string, unknown> = {
    console,
    setTimeout: () => 0,
    clearTimeout: () => {},
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    URLSearchParams,
    location: { search: '' },
    getComputedStyle: () => ({}),
    NodeFilter: { SHOW_TEXT: 4 },
    customElements: {
      get: () => undefined,
      whenDefined: () => new Promise(() => {}),
    },
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    document: {
      readyState: 'complete',
      documentElement: { style: {}, setAttribute() {}, removeAttribute() {}, getAttribute: () => null },
      head: { appendChild() {} },
      body: { style: {}, appendChild() {}, querySelectorAll: () => [] },
      createElement: () => ({ id: '', textContent: '', style: {}, setAttribute() {}, removeAttribute() {}, appendChild() {} }),
      getElementById: () => null,
      querySelector: () => ({
        index: 0,
        children: [mockSection],
        querySelectorAll: () => [mockSection],
        addEventListener() {},
        setAttribute() {},
        removeAttribute() {},
      }),
      querySelectorAll: () => [mockSection],
      addEventListener: (ev: string, fn: (e: unknown) => void) => {
        const list = docListeners.get(ev) ?? [];
        list.push(fn);
        docListeners.set(ev, list);
      },
    },
    window: null as unknown,
  };
  sandbox.window = {
    parent: {
      postMessage: (msg: Record<string, unknown>) => posted.push(msg),
    },
    postMessage: () => {},
    addEventListener: (ev: string, fn: (e: unknown) => void) => {
      const list = winListeners.get(ev) ?? [];
      list.push(fn);
      winListeners.set(ev, list);
    },
    omelette: {},
  };
  vm.runInNewContext(guestSrc, sandbox);

  const pickHandlers = docListeners.get('image-slot:pick') ?? [];
  assert.ok(pickHandlers.length > 0, 'studio-guest must register image-slot:pick listener');

  posted.length = 0;
  pickHandlers[0]({
    target: makeSlotEl('slot-vid', { media: 'video', src: 'assets/demo.mp4', placeholder: '演示视频' }, true),
    detail: { id: 'slot-vid' },
  });
  const vidPick = posted.find((m) => m.type === 'pick-slot');
  assert.ok(vidPick);
  assert.equal(vidPick.slotId, 'slot-vid');
  assert.equal(vidPick.media, 'video', 'video slot pick-slot must emit media: "video"');

  posted.length = 0;
  pickHandlers[0]({
    target: makeSlotEl('slot-img', { src: 'assets/hero.png', placeholder: '主图' }, false),
    detail: { id: 'slot-img' },
  });
  const imgPick = posted.find((m) => m.type === 'pick-slot');
  assert.ok(imgPick);
  assert.equal(imgPick.slotId, 'slot-img');
  assert.equal(imgPick.media, 'image', 'image slot pick-slot must emit media: "image"');

  // (c) Behavioral test of src/prep/studio/videoPoster.ts verifyAndCommitStagedVideo
  const posterMod = await loadTranspiledFrontendModule<{
    verifyAndCommitStagedVideo: (
      staged: { projectId: string; slotId: string; src: string; copiedFresh: boolean },
      hooks: {
        commit: (...args: unknown[]) => Promise<boolean>;
        discard: (projectId: string, relSrc: string, copiedFresh: boolean) => Promise<void>;
        onError: (msg: string) => void;
        extract?: () => Promise<{ ok: true; posterDataUrl: string; durationSec: number; width: number; height: number }>;
      },
    ) => Promise<boolean>;
  }>('src/prep/studio/videoPoster.ts');

  const discarded: Array<[string, string, boolean]> = [];
  const okFalse = await posterMod.verifyAndCommitStagedVideo(
    { projectId: 'p1', slotId: 'slot-1', src: 'assets/video-0123456789abcdef.mp4', copiedFresh: true },
    {
      extract: async () => ({ ok: true, posterDataUrl: 'data:image/jpeg;base64,AA==', durationSec: 10, width: 1280, height: 720 }),
      commit: async () => false,
      discard: async (pid, rel, fresh) => {
        discarded.push([pid, rel, fresh]);
      },
      onError: () => {},
    },
  );
  assert.equal(okFalse, false);
  assert.deepEqual(discarded, [['p1', 'assets/video-0123456789abcdef.mp4', true]]);

  discarded.length = 0;
  await assert.rejects(
    () =>
      posterMod.verifyAndCommitStagedVideo(
        { projectId: 'p2', slotId: 'slot-2', src: 'assets/video-fedcba9876543210.mp4', copiedFresh: true },
        {
          extract: async () => ({ ok: true, posterDataUrl: 'data:image/jpeg;base64,AA==', durationSec: 5, width: 1280, height: 720 }),
          commit: async () => {
            throw new Error('commit ipc failed');
          },
          discard: async (pid, rel, fresh) => {
            discarded.push([pid, rel, fresh]);
          },
          onError: () => {},
        },
      ),
    /commit ipc failed/,
  );
  assert.deepEqual(discarded, [['p2', 'assets/video-fedcba9876543210.mp4', true]]);
});
