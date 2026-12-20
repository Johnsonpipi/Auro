import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import JSZip from 'jszip';
import { MAX_DOCX_ENTRIES, MAX_DOCX_XML_ENTRY_BYTES, readBriefFile } from './brief-reader';
import { deckDir, isSafeDeckId, listDecks, loadDeck, saveDeck } from './deck-store';
import {
  buildStudioCoverHtml,
  COVER_FIT_SCRIPT_CSP_HASH,
  sanitizeCssColorOrBackground,
  sanitizeSectionHtml,
} from './ppt-styles';
import {
  MAX_PPTX_ENTRIES,
  MAX_PPTX_XML_ENTRY_BYTES,
  readSlides,
  ZipLimitError,
} from './pptx-text';
import { PrepService } from './prep-service';
import { updateSettings } from './settings';
import { defaultStyleRefImage, extractPngPathsFromCodexOutput } from './studio-image';
import { safeResolveInside, studioResponseHeaders } from './studio-protocol';
import { StudioService } from './studio-service';
import { saveStudioProject, studioDeckHtmlPath, writeDeckHtmlFromProject } from './studio-store';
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

test('template image generation safely handles missing/custom styleId and no-drag drawer overlays', async () => {
  assert.equal(defaultStyleRefImage(undefined), undefined);
  assert.equal(defaultStyleRefImage('custom-swiss-grid'), undefined);

  const serviceSrc = await readFile(path.join(process.cwd(), 'electron/studio-service.ts'), 'utf8');
  assert.match(serviceSrc, /async generateImages[\s\S]*?if \(!project \|\| project\.slides\.length === 0\) return;/);
  assert.match(serviceSrc, /private async runSlotImageBatch[\s\S]*?if \(project\.slides\.length === 0\)/);
  assert.match(serviceSrc, /styleId:\s*project\.outline\?\.styleId/);

  const prepCss = await readFile(path.join(process.cwd(), 'src/prep/prep.css'), 'utf8');
  assert.match(prepCss, /\.ant-drawer[\s\S]*?\.ant-drawer-header[\s\S]*?-webkit-app-region:\s*no-drag;/);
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

test('PrepService rejects invalid deck IDs and defers reload when running', async () => {
  const prep = new PrepService();
  assert.equal(await prep.assignDeckWiki('../evil', 'w1'), false);
  assert.equal(await prep.reloadDeckIfIdle('../evil'), false);

  const notices: string[] = [];
  prep.on('changed', (st: { notice?: { text: string } | null }) => {
    if (st.notice?.text) notices.push(st.notice.text);
  });
  await prep.openDeck('../evil');
  assert.ok(notices.some((t) => t.includes('找不到这份提词卡')));

  // When running, reloadDeckIfIdle defers reload cleanly
  (prep as unknown as { running: boolean }).running = true;
  assert.equal(prep.isRunning, true);
  assert.equal(await prep.reloadDeckIfIdle('abcdef012345'), false);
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

  // 3. resumeOpenedSlideJob settles phase cleanly when engine !== 'antigravity-cli'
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
