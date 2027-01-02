import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import JSZip from 'jszip';
import { parse as parseHtml, type DefaultTreeAdapterTypes } from 'parse5';
import { MAX_DOCX_ENTRIES, MAX_DOCX_XML_ENTRY_BYTES, readBriefFile } from './brief-reader';
import { deckDir, isSafeDeckId, listDecks, loadDeck, saveDeck } from './deck-store';
import { computeExportTimeoutMs, isAllowedInspectorRequestUrl } from './html-deck-inspector';
import {
  buildStudioCoverHtml,
  COVER_FIT_SCRIPT_CSP_HASH,
  getTagAttr,
  sanitizeCssColorOrBackground,
  sanitizeSectionHtml,
} from './ppt-styles';
import {
  MAX_PPTX_ENTRIES,
  MAX_PPTX_XML_ENTRY_BYTES,
  readBoundedZipEntryBuffer,
  readSlides,
  ZipLimitError,
} from './pptx-text';
import { PrepService } from './prep-service';
import { updateSettings } from './settings';
import {
  copyLocalImageToAsset,
  decodeBoundedBase64Image,
  defaultStyleRefImage,
  extractPngPathsFromCodexOutput,
  fetchBoundedImageBuffer,
  fetchWithTransientRetry,
  validateImageGenBaseUrl,
  validateSafeRemoteImageUrl,
} from './studio-image';
import { encodePng } from './studio-pptx-export';
import {
  clearStudioProtocolCaches,
  handleStudioRequest,
  isAllowedStudioReferrer,
  resolveStudioUrlToFilePath,
  safeResolveInside,
  studioResponseHeaders,
} from './studio-protocol';
import { StudioService } from './studio-service';
import { saveStudioProject, studioAssetsDir, studioDeckHtmlPath, writeDeckHtmlFromProject } from './studio-store';
import type { Deck, StudioChatMessage, StudioProject } from './types';

let tmpRoot = '';

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'studio-sec-store-test-'));
  process.env.STUDIO_TEST_ROOT = path.join(tmpRoot, 'studio');
  process.env.DECK_TEST_ROOT = path.join(tmpRoot, 'decks');
  process.env.SETTINGS_TEST_ROOT = path.join(tmpRoot, 'settings');
});

after(async () => {
  delete process.env.STUDIO_TEST_ROOT;
  delete process.env.DECK_TEST_ROOT;
  delete process.env.SETTINGS_TEST_ROOT;
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
});

// ── 1. Adversarial AST HTML sanitization ──────────────────────────────────────

test('sanitizeSectionHtml blocks quoted-gt event handlers, entity/control-char URLs, SMIL, foreignObject, and mXSS', () => {
  const adversarial = [
    '<section data-layout="hero" style="background:#fff">',
    // Quoted '>' inside attribute hiding onerror (breaks regex tag matchers)
    '<img title="a > b" onerror="alert(1)" src="assets/ok.png">',
    // Entity-encoded and control-char obfuscated URLs
    '<a href="&#106;&#97;vascript:alert(2)">e1</a>',
    '<a href="java&#x09;script:alert(3)">e2</a>',
    '<a href="  \n\t vbscript:msgbox(4)">e3</a>',
    '<a href="data:text/html;base64,PHNjcmlwdD5hbGVydCg1KTwvc2NyaXB0Pg==">e4</a>',
    '<form action="javascript:alert(6)"><button formaction="javascript:alert(7)">go</button></form>',
    '<video poster="javascript:alert(8)"></video>',
    // Dangerous elements & SVG SMIL / foreignObject / foreign style mXSS
    '<script>alert(9)</script>',
    '<iframe srcdoc="<script>alert(10)</script>"></iframe>',
    '<object data="javascript:alert(11)"></object>',
    '<embed src="evil.swf">',
    '<applet code="Evil.class"></applet>',
    '<base href="https://evil.example/">',
    '<meta http-equiv="refresh" content="0;url=javascript:alert(12)">',
    '<link rel="stylesheet" href="https://evil.example/a.css">',
    '<svg viewBox="0 0 24 24"><path d="M0 0h24v24H0z" fill="#1A56C2"></path>',
    '<foreignObject><body onload="alert(13)">x</body></foreignObject>',
    '<animate onbegin="alert(14)" attributeName="x" dur="1s"></animate>',
    '<animateTransform onbegin="alert(15)" attributeName="transform"></animateTransform>',
    '<animateMotion onbegin="alert(16)"></animateMotion>',
    '<set attributeName="href" to="javascript:alert(17)"></set>',
    '<handler>alert(18)</handler>',
    '<style><img src=x onerror=alert(19)></style>',
    '<a xlink:href="&#x6a;avascript:alert(20)"><text>svg-link</text></a>',
    '</svg>',
    '<template><script>alert(21)</script><p onclick="alert(22)">tpl</p></template>',
    '<div style="background:url(javascript:alert(23))">bad-style</div>',
    '<image-slot id="slot-1" src="assets/hero.jpg" fit="cover"></image-slot>',
    '<div class="kpi-card" style="color:#1A56C2">安全保留内容</div>',
    '</section></deck-stage><script>alert(24)</script>',
  ].join('');

  const clean = sanitizeSectionHtml(adversarial);

  assert.doesNotMatch(
    clean,
    /<(?:script|iframe|frame|frameset|object|embed|applet|base|meta|link|foreignobject|animate|animatetransform|animatemotion|set|handler)\b/i,
  );
  assert.doesNotMatch(clean, /\bon(?:error|load|click|begin)\s*=/i);
  assert.doesNotMatch(clean, /javascript:|vbscript:|data:text\/html|srcdoc=/i);
  assert.doesNotMatch(clean, /<\/deck-stage>/i);

  // Legitimate markup survives intact
  assert.match(clean, /src="assets\/ok\.png"/);
  assert.match(clean, /<svg\b[^>]*viewBox="0 0 24 24"/);
  assert.match(clean, /<path\b[^>]*fill="#1A56C2"/);
  assert.match(clean, /<image-slot\b[^>]*id="slot-1"[^>]*src="assets\/hero\.jpg"/);
  assert.match(clean, /class="kpi-card"[^>]*style="color:#1A56C2"/);
  assert.ok(clean.includes('安全保留内容'));
});

// ── 2. pageBg CSS breakout validation ─────────────────────────────────────────

test('sanitizeCssColorOrBackground and writeDeckHtmlFromProject block CSS/style breakouts in pageBg', async () => {
  assert.equal(sanitizeCssColorOrBackground('#F8FAFC'), '#F8FAFC');
  assert.equal(sanitizeCssColorOrBackground('rgb(15, 23, 42)'), 'rgb(15, 23, 42)');
  assert.equal(
    sanitizeCssColorOrBackground('linear-gradient(135deg, #0B192C 0%, #1E3A5F 100%)'),
    'linear-gradient(135deg, #0B192C 0%, #1E3A5F 100%)',
  );

  for (const bad of [
    '#fff;}</style><script>alert(1)</script><style>{',
    'url(https://evil.example/leak.png)',
    '#fff; background-image: url(x)',
    'red} body { display: none',
    'expression(alert(1))',
  ]) {
    assert.equal(sanitizeCssColorOrBackground(bad, '#FFFFFF'), '#FFFFFF', `should reject ${bad}`);
  }

  const project: StudioProject = {
    id: 'tplbgtest01',
    kind: 'template',
    title: '安全底色测试',
    phase: 'ready',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    deckVersion: 0,
    brief: { background: '', notes: '', files: [] },
    templateDraft: {
      name: '安全底色测试',
      vibe: 'clean',
      suitableFor: 'test',
      accentColor: '#1A56C2',
      pageBg: '#fff;}</style><script>alert(1)</script><style>body{background:red',
      palette: ['#1A56C2', '#FFFFFF'],
      dnaSummary: '',
      styleMd: '',
      shellHtml: '',
      sampleTextTokens: [],
      keepTextTokens: [],
    },
    slides: [
      {
        id: 's1',
        layoutId: 'cover',
        chapter: '封面',
        title: '标题',
        conclusion: '',
        budgetSec: 60,
        status: 'done',
        sectionHtml: '<section data-layout="cover"><h1>标题</h1></section>',
      },
    ],
    messages: [],
    revisions: {},
  };

  await writeDeckHtmlFromProject(project);
  const html = await readFile(studioDeckHtmlPath(project.id), 'utf8');
  assert.doesNotMatch(html, /alert\(1\)/);
  assert.match(html, /background:#FFFFFF;/);
});

// ── 3. safeResolveInside symlink escape & studio:// CSP headers ───────────────

test('safeResolveInside blocks symlink escapes and traversal, while studioResponseHeaders enforces strict CSP', async () => {
  const sandboxDir = path.join(tmpRoot, 'proto-root');
  const outsideFile = path.join(tmpRoot, 'secret-outside.txt');
  await mkdir(path.join(sandboxDir, 'assets'), { recursive: true });
  await writeFile(path.join(sandboxDir, 'assets', 'ok.txt'), 'hello', 'utf8');
  await writeFile(outsideFile, 'top-secret', 'utf8');
  await symlink(outsideFile, path.join(sandboxDir, 'assets', 'escape.txt'));

  const ok = safeResolveInside(sandboxDir, ['assets', 'ok.txt']);
  assert.ok(ok && ok.endsWith(path.join('assets', 'ok.txt')));

  assert.equal(safeResolveInside(sandboxDir, ['assets', 'escape.txt']), null, 'symlink escape must be blocked');
  assert.equal(safeResolveInside(sandboxDir, ['..', 'secret-outside.txt']), null, 'dotdot traversal must be blocked');
  assert.equal(safeResolveInside(sandboxDir, ['%2e%2e', 'secret-outside.txt']), null, 'encoded traversal must be blocked');
  assert.equal(safeResolveInside(sandboxDir, ['assets', 'ok.txt\0.png']), null, 'NUL byte must be blocked');

  const svgHeaders = studioResponseHeaders('.svg');
  assert.equal(svgHeaders['Content-Security-Policy'], 'sandbox');
  assert.equal(svgHeaders['X-Content-Type-Options'], 'nosniff');
  assert.equal(svgHeaders['Access-Control-Allow-Origin'], undefined);

  const deckHeaders = studioResponseHeaders('.html');
  assert.match(deckHeaders['Content-Security-Policy'], /script-src 'self';/);
  assert.doesNotMatch(deckHeaders['Content-Security-Policy'], /script-src[^;]*unsafe-inline/);
  assert.doesNotMatch(deckHeaders['Content-Security-Policy'], /unsafe-eval/);
  assert.match(deckHeaders['Content-Security-Policy'], /object-src 'none'/);
  assert.match(deckHeaders['Content-Security-Policy'], /base-uri 'none'/);
  assert.equal(deckHeaders['Access-Control-Allow-Origin'], undefined);

  const coverHeaders = studioResponseHeaders('.html', { isCoverHtml: true });
  assert.ok(coverHeaders['Content-Security-Policy'].includes(`'${COVER_FIT_SCRIPT_CSP_HASH}'`));
  assert.doesNotMatch(coverHeaders['Content-Security-Policy'], /script-src[^;]*unsafe-inline/);

  // Cover HTML should also sanitize injected scripts inside first section
  const dirtyDeck = '<deck-stage><section><script>alert(1)</script><p>cover</p></section></deck-stage>';
  const coverHtml = buildStudioCoverHtml(dirtyDeck);
  assert.doesNotMatch(coverHtml, /alert\(1\)/);
  assert.ok(coverHtml.includes('<p>cover</p>'));
});

// ── 4. deck-store ID validation + concurrent saveDeck mutex ───────────────────

test('deck-store validates IDs, shares decksRoot, and serializes concurrent saveDeck writes', async () => {
  assert.equal(isSafeDeckId('a1b2c3d4e5f6'), true);
  assert.equal(isSafeDeckId('dk-linked-01'), true);
  for (const bad of ['', '../escape', 'a/b', 'a\\b', '.hidden', '..\\win', 'abc\0def']) {
    assert.equal(isSafeDeckId(bad), false, `expected invalid deck id: ${bad}`);
    assert.throws(() => deckDir(bad));
    assert.equal(await loadDeck(bad), null);
  }

  const deckId = 'abcdef012345';
  const makeDeck = (rev: number): Deck => ({
    id: deckId,
    name: `并发测试-${rev}.pdf`,
    sourcePath: '/tmp/concurrent.pdf',
    model: 'test',
    updatedAt: '',
    slides: [
      {
        index: 1,
        hidden: false,
        title: `第${rev}版`,
        text: '正文',
        notes: '',
        status: 'done',
      },
    ],
  });

  // Fire 20 concurrent saves for the same deckId
  await Promise.all(Array.from({ length: 20 }, (_, i) => saveDeck(makeDeck(i + 1))));

  const loaded = await loadDeck(deckId);
  assert.ok(loaded);
  assert.equal(loaded.id, deckId);
  assert.equal(loaded.slides[0].title, '第20版');

  // Zero stray .tmp files left behind
  const files = await readdir(deckDir(deckId));
  assert.equal(files.filter((f) => f.endsWith('.tmp')).length, 0);

  // listDecks uses DECK_TEST_ROOT via shared decksRoot()
  const list = await listDecks();
  assert.ok(list.some((d) => d.id === deckId));
});

// ── 5. ZIP-bomb limits in pptx-text.ts & brief-reader.ts ──────────────────────

test('pptx-text and brief-reader enforce entry count and uncompressed size caps without falling back', async () => {
  // 5A. PPTX entry count bomb
  const manyEntriesPptx = path.join(tmpRoot, 'too-many-entries.pptx');
  {
    const z = new JSZip();
    for (let i = 0; i <= MAX_PPTX_ENTRIES; i++) {
      z.file(`f/${i}.txt`, 'x');
    }
    await writeFile(manyEntriesPptx, await z.generateAsync({ type: 'nodebuffer' }));
  }
  await assert.rejects(() => readSlides(manyEntriesPptx), (err: unknown) => err instanceof ZipLimitError);

  // 5B. PPTX XML uncompressed size bomb (highly compressible payload -> tiny on disk, huge uncompressed)
  const bigXmlPptx = path.join(tmpRoot, 'xml-bomb.pptx');
  {
    const z = new JSZip();
    const huge = '<p:presentation>' + 'A'.repeat(MAX_PPTX_XML_ENTRY_BYTES + 4096) + '</p:presentation>';
    z.file('ppt/presentation.xml', huge);
    await writeFile(bigXmlPptx, await z.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
  }
  await assert.rejects(() => readSlides(bigXmlPptx), (err: unknown) => err instanceof ZipLimitError);

  // 5C. DOCX entry count bomb (must throw ZipLimitError, NOT fall back to textutil)
  const manyEntriesDocx = path.join(tmpRoot, 'too-many-entries.docx');
  {
    const z = new JSZip();
    for (let i = 0; i <= MAX_DOCX_ENTRIES; i++) {
      z.file(`d/${i}.txt`, 'x');
    }
    await writeFile(manyEntriesDocx, await z.generateAsync({ type: 'nodebuffer' }));
  }
  await assert.rejects(() => readBriefFile(manyEntriesDocx), (err: unknown) => err instanceof ZipLimitError);

  // 5D. DOCX XML uncompressed size bomb (must throw ZipLimitError, NOT fall back to textutil)
  const bigXmlDocx = path.join(tmpRoot, 'xml-bomb.docx');
  {
    const z = new JSZip();
    const hugeDoc = '<w:document><w:p><w:t>' + 'B'.repeat(MAX_DOCX_XML_ENTRY_BYTES + 4096) + '</w:t></w:p></w:document>';
    z.file('word/document.xml', hugeDoc);
    await writeFile(bigXmlDocx, await z.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
  }
  await assert.rejects(() => readBriefFile(bigXmlDocx), (err: unknown) => err instanceof ZipLimitError);
});

// ── 6. studio-image JSONL parsing, runtime syntax, PrepService & StudioService ─

test('extractPngPathsFromCodexOutput parses JSONL paths with spaces cleanly', () => {
  const jsonl = [
    JSON.stringify({ type: 'thread.started', thread_id: 't1' }),
    JSON.stringify({
      type: 'item.completed',
      item: {
        type: 'agent_message',
        text: '/Users/Alice Smith/.codex/generated_images/slide hero 01.png',
      },
    }),
    JSON.stringify({
      type: 'item.completed',
      item: {
        type: 'agent_message',
        text: 'Saved to `/Users/Alice Smith/My Projects/out 2.png`',
      },
    }),
  ].join('\n');

  const extracted = extractPngPathsFromCodexOutput(jsonl);
  assert.deepEqual(extracted, [
    '/Users/Alice Smith/.codex/generated_images/slide hero 01.png',
    '/Users/Alice Smith/My Projects/out 2.png',
  ]);
});

test('template image generation safely handles missing/custom styleId', () => {
  assert.equal(defaultStyleRefImage(undefined), undefined);
  assert.equal(defaultStyleRefImage('custom-swiss-grid'), undefined);
});

test('studio-guest.js validates e.source === window.parent and deck_export.js bounds backgroundImage probes', async () => {
  const guestSrc = await readFile(path.join(process.cwd(), 'resources/ppt-studio/runtime/studio-guest.js'), 'utf8');
  assert.match(guestSrc, /if\s*\(\s*e\.source\s*!==\s*window\.parent\s*\)\s*return;/);
  new Function(guestSrc); // valid JS syntax

  const exportSrc = await readFile(path.join(process.cwd(), 'resources/ppt-studio/runtime/deck_export.js'), 'utf8');
  assert.match(exportSrc, /Promise\.race/);
  assert.match(exportSrc, /setTimeout\s*\(\s*res\s*,\s*4000\s*\)/);
  new Function(`return (${exportSrc});`); // valid JS expression syntax
});

test('PrepService rejects invalid deck IDs', async () => {
  const prep = new PrepService();
  assert.equal(await prep.assignDeckWiki('../evil', 'w1'), false);

  const notices: string[] = [];
  prep.on('notice', (n: { text?: string } | null) => {
    if (n?.text) notices.push(n.text);
  });
  await prep.openDeck('../evil');
  assert.ok(notices.some((t) => t.includes('找不到这份提词卡')));
});

test('StudioService guards brief/project mutations while running, preserves partial reply text, and settles non-agy slideJob phase', async () => {
  // 1. Guards while running & startingFromHub
  const svc = new StudioService();
  const proj = await svc.createProject('并发保护测试', 'azure-white');
  (svc as unknown as { running: boolean }).running = true;
  await assert.rejects(() => svc.createProject('不应创建'), /正在执行生成任务/);
  await svc.updateBrief({ background: '不应写入' });
  assert.equal(proj.brief.background, '');
  (svc as unknown as { running: boolean }).running = false;

  // 2. Interrupted turn preserves non-empty reply.text
  let resolveRunner!: (msg: StudioChatMessage) => void;
  const svcInterrupt = new StudioService({
    agentRunner: async ({ host }) => {
      host.project.slides = [
        {
          id: 's1',
          layoutId: 'cover',
          chapter: '封面',
          title: '已完成页',
          conclusion: '',
          budgetSec: 60,
          status: 'done',
          sectionHtml: '<section data-layout="cover"><h1>已完成页</h1></section>',
        },
        {
          id: 's2',
          layoutId: 'cards-5',
          chapter: '主体',
          title: '中断页',
          conclusion: '',
          budgetSec: 60,
          status: 'generating',
          sectionHtml: '<section data-layout="cards-5"><h1>占位</h1></section>',
        },
      ];
      return new Promise<StudioChatMessage>((res) => {
        resolveRunner = res;
      });
    },
  });
  const p2 = await svcInterrupt.createProject('中断保留文案测试', 'azure-white');
  p2.outline!.slides = [
    {
      id: 's1',
      chapter: '封面',
      title: '已完成页',
      layoutId: 'cover',
      conclusion: '',
      pointsMarkdown: '',
      visualBrief: '',
      speakerIntent: '',
      budgetSec: 60,
    },
    {
      id: 's2',
      chapter: '主体',
      title: '中断页',
      layoutId: 'cards-5',
      conclusion: '',
      pointsMarkdown: '',
      visualBrief: '',
      speakerIntent: '',
      budgetSec: 60,
    },
  ];
  const chatDone = svcInterrupt.sendChat({ prompt: '开始生成' });
  await new Promise((r) => setTimeout(r, 20));
  svcInterrupt.stop();
  resolveRunner({
    id: 'm-partial',
    role: 'assistant',
    text: '已先完成第 1 页视觉框架，第 2 页尚未写入。',
    createdAt: new Date().toISOString(),
    runStatus: 'stopped',
  });
  await chatDone;
  const lastMsg = svcInterrupt.project!.messages.at(-1)!;
  assert.ok(lastMsg.text.includes('已先完成第 1 页视觉框架'), 'partial reply.text must be preserved');
  assert.match(lastMsg.text, /完成 1 \/ 2 页/);

  // 3. openProject restores interrupted slides when engine !== 'antigravity-cli'
  await updateSettings({ studioAgent: { engine: 'builtin' } });
  const staleProj = await svc.createProject('跨引擎挂起测试', 'azure-white');
  staleProj.phase = 'generating';
  staleProj.slides = [
    {
      id: 's1',
      layoutId: 'cover',
      chapter: '封面',
      title: '未完成页',
      conclusion: '',
      budgetSec: 60,
      status: 'generating',
      sectionHtml: '<section data-layout="cover"><h1>未完成页</h1></section>',
    },
  ];
  staleProj.slideJob = {
    id: 'job-non-agy',
    userPrompt: '继续生成',
    outlineHash: 'h1',
    targetIds: ['s1'],
    pendingIds: ['s1'],
    phase: 'generating',
  };
  await saveStudioProject(staleProj);

  const reopened = new StudioService();
  await reopened.openProject(staleProj.id);
  assert.equal(reopened.project?.phase, 'ready', 'phase must settle out of generating on non-agy engine');
  assert.equal(reopened.project?.slides[0].status, 'error');
  assert.equal(reopened.project?.slideJob?.phase, 'generating', 'slideJob stays intact so switching back to agy can resume');
});

// ── 7. CSP/Inspector Allowlist, Cross-Project Protocol Isolation, SSRF & Zip Bomb Guards ──

test('P0-2: studioResponseHeaders tightens img-src/font-src CSP, supports .ogv, and INSPECTOR_PARTITION enforces default-deny allowlist', () => {
  const htmlHeaders = studioResponseHeaders('.html');
  const csp = htmlHeaders['Content-Security-Policy'];
  assert.match(csp, /img-src 'self' data: blob:;/);
  assert.doesNotMatch(csp, /img-src[^;]*https:/);
  assert.match(csp, /font-src 'self' data: https:\/\/fonts\.gstatic\.com;/);
  assert.doesNotMatch(csp, /font-src[^;]*https:(?!\/\/fonts\.gstatic\.com)/);

  assert.equal(studioResponseHeaders('.ogv')['Content-Type'], 'video/ogg');

  assert.equal(isAllowedInspectorRequestUrl('studio://project/abc/deck/index.html', false, 'abc'), true);
  assert.equal(isAllowedInspectorRequestUrl('data:image/png;base64,AAAA', false), true);
  assert.equal(isAllowedInspectorRequestUrl('blob:studio://project/abc/123', false), true);
  assert.equal(isAllowedInspectorRequestUrl('https://fonts.googleapis.com/css2?family=Inter', false), true);
  assert.equal(isAllowedInspectorRequestUrl('https://fonts.gstatic.com/s/inter/v1.woff2', false), true);
  assert.equal(isAllowedInspectorRequestUrl('https://fonts.googleapis.com/css2?family=Inter', true), false);
  assert.equal(isAllowedInspectorRequestUrl('https://attacker.example/beacon.png', false), false);
  assert.equal(isAllowedInspectorRequestUrl('https://127.0.0.1:8443/internal', false), false);
  assert.equal(isAllowedInspectorRequestUrl('http://169.254.169.254/latest/meta-data/', false), false);
  assert.equal(isAllowedInspectorRequestUrl('file:///etc/passwd', false), false);

  assert.equal(computeExportTimeoutMs(5), 120_000);
  assert.ok(computeExportTimeoutMs(40) > 120_000);
  assert.equal(computeExportTimeoutMs(10, 45_000), 45_000);
});

test('P1-9: isolates studio:// cross-project assets across sanitizer, protocol handler, and inspector while preserving studio://project/<id> format', async () => {
  const html = `<section data-layout="auto">
    <img id="bad-studio" src="studio://project/proj_b/deck/assets/secret.png">
    <img id="bad-file" src="file:///etc/passwd">
    <img id="bad-root" src="/etc/passwd">
    <img id="bad-proto-rel" src="//evil.example/leak.png">
    <img id="ok-rel" src="assets/local.png">
    <img id="ok-dot" src="./assets/local2.png">
    <img id="ok-data" src="data:image/png;base64,iVBORw0KGgo=">
    <img id="ok-https" src="https://example.com/public.png">
    <div id="bad-bg" style="background:url(studio://project/proj_b/deck/assets/secret.png);color:#111">x</div>
  </section>`;
  const clean = sanitizeSectionHtml(html);
  const doc = parseHtml(clean);
  const imgs = new Map<string, string | undefined>();
  let badBgStyle = '';
  const walk = (node: DefaultTreeAdapterTypes.Node) => {
    if ('tagName' in node && typeof node.tagName === 'string') {
      const el = node as DefaultTreeAdapterTypes.Element;
      const getA = (n: string) => el.attrs?.find((a) => a.name.toLowerCase() === n)?.value;
      const id = getA('id');
      if (el.tagName.toLowerCase() === 'img' && id) imgs.set(id, getA('src'));
      if (id === 'bad-bg') badBgStyle = getA('style') ?? '';
    }
    if ('childNodes' in node && Array.isArray(node.childNodes)) {
      for (const ch of node.childNodes) walk(ch);
    }
  };
  walk(doc);
  assert.equal(imgs.get('bad-studio'), undefined);
  assert.equal(imgs.get('bad-file'), undefined);
  assert.equal(imgs.get('bad-root'), undefined);
  assert.equal(imgs.get('bad-proto-rel'), undefined);
  assert.equal(imgs.get('ok-rel'), 'assets/local.png');
  assert.equal(imgs.get('ok-dot'), './assets/local2.png');
  assert.equal(imgs.get('ok-data'), 'data:image/png;base64,iVBORw0KGgo=');
  assert.equal(imgs.get('ok-https'), 'https://example.com/public.png');
  assert.ok(!badBgStyle.includes('studio://'), 'inline CSS studio:// URL must be neutralized');

  const projA = 'proj_iso_alpha';
  const projB = 'proj_iso_beta';
  const deck1 = 'deck_iso_1';
  const deck2 = 'deck_iso_2';
  await mkdir(studioAssetsDir(projA), { recursive: true });
  await mkdir(studioAssetsDir(projB), { recursive: true });
  await mkdir(path.join(deckDir(deck1), 'synced-stage'), { recursive: true });
  await mkdir(path.join(deckDir(deck2), 'synced-stage'), { recursive: true });
  await writeFile(path.join(studioAssetsDir(projA), 'a.png'), Buffer.from([137, 80, 78, 71]));
  await writeFile(path.join(studioAssetsDir(projB), 'b.png'), Buffer.from([137, 80, 78, 71]));
  await writeFile(path.join(deckDir(deck1), 'synced-stage', 'index.html'), '<html>1</html>');
  await writeFile(path.join(deckDir(deck2), 'synced-stage', 'index.html'), '<html>2</html>');

  assert.ok(resolveStudioUrlToFilePath(`studio://project/${projA}/deck/assets/a.png`));
  assert.equal(
    resolveStudioUrlToFilePath(`studio://project/${projB}/deck/assets/b.png`, { studioId: projA }),
    null,
  );
  assert.ok(resolveStudioUrlToFilePath(`studio://project/${projB}/deck/assets/b.png`, { studioId: projB }));
  assert.equal(
    resolveStudioUrlToFilePath(`studio://project/${projA}/synced/${deck2}/index.html`, {
      studioId: projA,
      deckId: deck1,
    }),
    null,
  );
  assert.ok(
    resolveStudioUrlToFilePath(`studio://project/${projA}/synced/${deck1}/index.html`, {
      studioId: projA,
      deckId: deck1,
    }),
  );

  const crossResp = await handleStudioRequest({
    url: `studio://project/${projB}/deck/assets/b.png`,
    referrer: `studio://project/${projA}/deck/index.html`,
    headers: new Headers(),
  });
  assert.equal(crossResp.status, 403);

  const crossSyncedResp = await handleStudioRequest({
    url: `studio://project/${projA}/synced/${deck2}/index.html`,
    referrer: `studio://project/${projA}/synced/${deck1}/index.html`,
    headers: new Headers(),
  });
  assert.equal(crossSyncedResp.status, 403);

  const deckToSyncedResp = await handleStudioRequest({
    url: `studio://project/${projA}/synced/${deck1}/index.html`,
    referrer: `studio://project/${projA}/deck/index.html`,
    headers: new Headers(),
  });
  assert.equal(deckToSyncedResp.status, 403);

  const stylesToProjectAllowed = isAllowedStudioReferrer(
    new URL(`studio://project/${projA}/deck/assets/a.png`),
    'studio://styles/cobalt-white/cover.html',
  );
  assert.equal(stylesToProjectAllowed, false);

  const sameProjResp = await handleStudioRequest({
    url: `studio://project/${projA}/deck/assets/a.png`,
    referrer: `studio://project/${projA}/deck/index.html`,
    headers: new Headers(),
  });
  assert.equal(sameProjResp.status, 200);

  const hostNavResp = await handleStudioRequest({
    url: `studio://project/${projA}/deck/assets/a.png`,
    headers: new Headers({ referer: 'http://localhost:5173/' }),
  });
  assert.equal(hostNavResp.status, 200);

  assert.equal(isAllowedInspectorRequestUrl(`studio://project/${projA}/deck/assets/a.png`, false, projA), true);
  assert.equal(isAllowedInspectorRequestUrl(`studio://project/${projB}/deck/assets/b.png`, false, projA), false);
  assert.equal(isAllowedInspectorRequestUrl(`studio://project/${projA}/synced/${deck1}/index.html`, false, projA), false);
  assert.equal(isAllowedInspectorRequestUrl('studio://runtime/deck-stage.js', false, projA), true);
});

test('P1-1B & P1-7 & P2-14: studio-image enforces HTTPS/DNS-SSRF guards, baseUrl validation, byte caps, transient retry, and atomic copy', async () => {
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

  const okBuf = decodeBoundedBase64Image(Buffer.from('hello').toString('base64'), 16);
  assert.equal(okBuf.toString('utf8'), 'hello');
  assert.throws(() => decodeBoundedBase64Image(Buffer.alloc(100, 0x41).toString('base64'), 32), /上限/);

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

  let attempts = 0;
  const delays: number[] = [];
  const okRes = await fetchWithTransientRetry(
    async () => {
      attempts += 1;
      if (attempts === 1) return new Response('rate limit', { status: 429 });
      if (attempts === 2) return new Response('unavailable', { status: 503 });
      return new Response('ok', { status: 200 });
    },
    { maxAttempts: 3, baseDelayMs: 50, sleepFn: async (ms) => { delays.push(ms); } },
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

  assert.equal(getTagAttr('<div title="&#x110000; &#9999999; &#65;"></div>', 'div', 'title'), '&#x110000; &#9999999; A');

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

test('studio:// protocol caches cover.html & sidecar by mtime/size and emits tiered Cache-Control headers', async () => {
  clearStudioProtocolCaches();
  const studioId = 'st-proto-cache-01';
  const deckPath = studioDeckHtmlPath(studioId);
  const deckRoot = path.dirname(deckPath);
  const assetsDir = studioAssetsDir(studioId);
  await mkdir(assetsDir, { recursive: true });
  await writeFile(path.join(assetsDir, 'sample.png'), encodePng(1, 1, Buffer.from([0, 128, 255, 255])));

  const deckV1 =
    '<!doctype html><html><body><deck-stage><section data-label="01 V1"><h1>Cover V1</h1><image-slot id="hero"></image-slot></section></deck-stage></body></html>';
  await writeFile(deckPath, deckV1, 'utf8');
  const sidecarPath = path.join(deckRoot, '.image-slots.state.json');
  await writeFile(sidecarPath, JSON.stringify({ hero: { u: 'data:image/png;base64,AAA=' } }), 'utf8');

  // 1. Project cover.html caches and invalidates on deck or sidecar edits
  const c1 = await handleStudioRequest({
    url: `studio://project/${studioId}/deck/cover.html?slide=0&v=1`,
    headers: new Headers(),
  });
  assert.equal(c1.status, 200);
  assert.equal(c1.headers.get('cache-control'), 'no-cache');
  const c1Html = await c1.text();
  assert.ok(c1Html.includes('Cover V1'));
  assert.ok(c1Html.includes('data:image/png;base64,AAA='));

  // Repeat request hits cache cleanly
  const c1Again = await handleStudioRequest({
    url: `studio://project/${studioId}/deck/cover.html?slide=0&v=1`,
    headers: new Headers(),
  });
  assert.equal(c1Again.status, 200);
  assert.equal(await c1Again.text(), c1Html);

  // Update sidecar (different size & mtime) -> cache invalidates immediately
  await writeFile(
    sidecarPath,
    JSON.stringify({ hero: { u: 'data:image/png;base64,BBBBBBBB==' } }),
    'utf8',
  );
  const c2 = await handleStudioRequest({
    url: `studio://project/${studioId}/deck/cover.html?slide=0&v=1`,
    headers: new Headers(),
  });
  const c2Html = await c2.text();
  assert.ok(c2Html.includes('data:image/png;base64,BBBBBBBB=='));

  // Update deck HTML -> cache invalidates immediately
  const deckV2 =
    '<!doctype html><html><body><deck-stage><section data-label="01 V2"><h1>Cover V2 Updated</h1><image-slot id="hero"></image-slot></section></deck-stage></body></html>';
  await writeFile(deckPath, deckV2, 'utf8');
  const c3 = await handleStudioRequest({
    url: `studio://project/${studioId}/deck/cover.html?slide=0&v=2`,
    headers: new Headers(),
  });
  const c3Html = await c3.text();
  assert.ok(c3Html.includes('Cover V2 Updated'));

  // 2. Tiered Cache-Control headers + ETag validation
  const unverifiedVersionedImg = await handleStudioRequest({
    url: `studio://project/${studioId}/deck/assets/sample.png?v=42`,
    headers: new Headers(),
  });
  assert.equal(unverifiedVersionedImg.status, 200);
  assert.equal(unverifiedVersionedImg.headers.get('cache-control'), 'no-cache');
  const sampleEtag = unverifiedVersionedImg.headers.get('etag');
  assert.ok(sampleEtag && sampleEtag.startsWith('"'), 'mutable static asset must emit an ETag');
  const sampleHash8 = sampleEtag!.replace(/"/g, '').slice(0, 8);

  const verifiedVersionedImg = await handleStudioRequest({
    url: `studio://project/${studioId}/deck/assets/sample.png?v=${sampleHash8}`,
    headers: new Headers(),
  });
  assert.equal(verifiedVersionedImg.status, 200);
  assert.equal(verifiedVersionedImg.headers.get('cache-control'), 'public, max-age=31536000, immutable');

  const unversionedImg = await handleStudioRequest({
    url: `studio://project/${studioId}/deck/assets/sample.png`,
    headers: new Headers(),
  });
  assert.equal(unversionedImg.status, 200);
  assert.equal(unversionedImg.headers.get('cache-control'), 'no-cache');

  const runtimeJs = await handleStudioRequest({
    url: `studio://project/${studioId}/deck/deck-stage.js`,
    headers: new Headers(),
  });
  assert.equal(runtimeJs.status, 200);
  assert.equal(runtimeJs.headers.get('cache-control'), 'public, max-age=3600');
  const runtimeEtag = runtimeJs.headers.get('etag');
  assert.ok(runtimeEtag);
  const runtimeHash8 = runtimeEtag!.replace(/"/g, '').slice(0, 8);

  const versionedRuntimeJs = await handleStudioRequest({
    url: `studio://runtime/deck-stage.js?v=${runtimeHash8}`,
    headers: new Headers(),
  });
  assert.equal(versionedRuntimeJs.status, 200);
  assert.equal(versionedRuntimeJs.headers.get('cache-control'), 'public, max-age=31536000, immutable');

  const mutableDeckHtml = await handleStudioRequest({
    url: `studio://project/${studioId}/deck/index.html`,
    headers: new Headers(),
  });
  assert.equal(mutableDeckHtml.status, 200);
  assert.equal(mutableDeckHtml.headers.get('cache-control'), 'no-cache');
});
