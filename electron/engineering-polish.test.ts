import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import JSZip from 'jszip';
import { readBriefFile } from './brief-reader';
import { startStudioMcpServer } from './codex-cli';
import { matchSlides } from './deck-sync';
import { deckDir, listDecks, loadDeck } from './deck-store';
import { parseSystemProfilerMirrored } from './displays';
import { listMeetings, loadMeeting, meetingDir, meetingAudioPath } from './meeting-store';
import { openInPowerPoint } from './ppt-export';
import {
  buildStandardPageShell,
  reconcileDeckChrome,
  resolveValidStyleId,
  saveCustomStylePackage,
  setCustomStylesRoot,
} from './ppt-styles';
import { currentSettings, loadSettings, shortcutBindings, updateSettings } from './settings';
import { SseReader } from './sse';
import { assembleDeckForPptx, buildPptxBuffer } from './studio-pptx-export';
import { studioResponseHeaders } from './studio-protocol';
import { StudioService } from './studio-service';
import { listStudioProjects, loadStudioProject, studioProjectDir } from './studio-store';
import { importCustomStyleFromZipBuffer } from './style-archive';
import { captureQaDraftsIntoWiki } from './wiki-compiler';
import { WikiService } from './wiki-service';
import { listWikis, loadWiki, wikiDir } from './wiki-store';

let tmpRoot = '';
const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = [
  'SETTINGS_TEST_ROOT',
  'DECK_TEST_ROOT',
  'STUDIO_TEST_ROOT',
  'WIKI_TEST_ROOT',
  'MEETING_TEST_ROOT',
] as const;

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'auro-engineering-polish-'));
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
  }
  process.env.SETTINGS_TEST_ROOT = path.join(tmpRoot, 'settings');
  process.env.DECK_TEST_ROOT = path.join(tmpRoot, 'decks');
  process.env.STUDIO_TEST_ROOT = path.join(tmpRoot, 'studio');
  process.env.WIKI_TEST_ROOT = path.join(tmpRoot, 'wiki');
  process.env.MEETING_TEST_ROOT = path.join(tmpRoot, 'meetings');
  const stylesRoot = path.join(tmpRoot, 'ppt-styles');
  setCustomStylesRoot(stylesRoot);
  await Promise.all(
    [
      process.env.SETTINGS_TEST_ROOT,
      process.env.DECK_TEST_ROOT,
      process.env.STUDIO_TEST_ROOT,
      process.env.WIKI_TEST_ROOT,
      process.env.MEETING_TEST_ROOT,
      stylesRoot,
    ].map((d) => mkdir(d, { recursive: true })),
  );
});

after(async () => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
});

// ── 1. Corrupt / non-object JSON store immunity ──────────────────────────────

test('stores survive valid-JSON non-objects (null, array, partial {}) without crashing startup', async () => {
  // settings.json = "null" and "[]"
  const settingsFile = path.join(process.env.SETTINGS_TEST_ROOT!, 'settings.json');
  for (const payload of ['null', '[]', '123', '"corrupt"']) {
    await writeFile(settingsFile, payload, 'utf8');
    await loadSettings();
    assert.equal(Number.isFinite(currentSettings().concurrency), true);
  }

  // settings validation: NaN concurrency ignored, multi-key duplicate shortcuts deduplicated
  await updateSettings({ concurrency: Number.NaN });
  assert.equal(currentSettings().concurrency, 4);
  await updateSettings({
    shortcuts: {
      'hud.toggle': 'Alt+Command+9',
      'pace.toggle': 'Alt+Command+9',
    },
  });
  const bindings = shortcutBindings();
  assert.notEqual(bindings['hud.toggle'], bindings['pace.toggle']);

  // deck-store
  const badDeckId = 'aabbccddeeff';
  await mkdir(deckDir(badDeckId), { recursive: true });
  await writeFile(path.join(deckDir(badDeckId), 'deck.json'), '{}', 'utf8');
  assert.equal(await loadDeck(badDeckId), null);
  assert.deepEqual(await listDecks(), []);

  // studio-store
  const badStudioId = 'badstudio01';
  await mkdir(studioProjectDir(badStudioId), { recursive: true });
  await writeFile(path.join(studioProjectDir(badStudioId), 'project.json'), '{}', 'utf8');
  assert.equal(await loadStudioProject(badStudioId), null);
  assert.deepEqual(await listStudioProjects(), []);

  // wiki-store
  const badWikiId = 'badwiki01';
  await mkdir(wikiDir(badWikiId), { recursive: true });
  await writeFile(path.join(wikiDir(badWikiId), 'wiki.json'), 'null', 'utf8');
  assert.equal(await loadWiki(badWikiId), null);
  assert.deepEqual(await listWikis(), []);

  // meeting-store
  const badMeetingId = 'mtg_bad0001';
  await mkdir(meetingDir(badMeetingId), { recursive: true });
  await writeFile(path.join(meetingDir(badMeetingId), 'session.json'), '[]', 'utf8');
  assert.equal(await loadMeeting(badMeetingId), null);
  assert.deepEqual(await listMeetings(), []);
  assert.throws(() => meetingAudioPath(badMeetingId, '../escape.m4a'), /Invalid audio file name/);
});

// ── 2. Archive zip-bomb & file/argument boundary security ────────────────────

test('style-archive enforces streaming entry byte caps without buffering unbounded zip bombs', async () => {
  const zip = new JSZip();
  zip.file('manifest.json', JSON.stringify({ formatVersion: 1, id: 'bomb', name: 'Bomb' }));
  // Compress >15MB of repetitive bytes (compresses to ~20KB)
  zip.file('layouts.html', 'A'.repeat(16 * 1024 * 1024));
  const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 9 } });
  assert.ok(buf.length < 200_000, 'test fixture should be highly compressed');
  await assert.rejects(() => importCustomStyleFromZipBuffer(buf), /模板包内单个文件过大/);
});

test('brief-reader enforces extension allowlist and ppt-export blocks flag injection / non-ppt files', async () => {
  const secretKey = path.join(tmpRoot, 'id_rsa');
  await writeFile(secretKey, 'PRIVATE KEY DATA', 'utf8');
  await assert.rejects(() => readBriefFile(secretKey), /暂不支持作为文档资料读取/);

  const pemFile = path.join(tmpRoot, 'cert.pem');
  await writeFile(pemFile, 'PEM DATA', 'utf8');
  await assert.rejects(() => readBriefFile(pemFile), /暂不支持作为文档资料读取/);

  await assert.rejects(() => openInPowerPoint('-a'), /只能用 Microsoft PowerPoint 打开本地/);
  await assert.rejects(() => openInPowerPoint(secretKey), /只能用 Microsoft PowerPoint 打开本地/);
});

// ── 3. Display mirror JSON parser ────────────────────────────────────────────

test('parseSystemProfilerMirrored parses locale-independent JSON and text fallback', () => {
  const mirroredJson = JSON.stringify({
    SPDisplaysDataType: [
      {
        spdisplays_ndrvs: [
          { _name: 'Color LCD', spdisplays_mirror: 'spdisplays_on' },
          { _name: 'Projector', spdisplays_mirror: 'spdisplays_on' },
        ],
      },
    ],
  });
  const extendedJson = JSON.stringify({
    SPDisplaysDataType: [
      {
        spdisplays_ndrvs: [
          { _name: 'Color LCD', spdisplays_mirror: 'spdisplays_off' },
          { _name: 'External', spdisplays_mirror: 'spdisplays_off' },
        ],
      },
    ],
  });
  assert.equal(parseSystemProfilerMirrored(mirroredJson), true);
  assert.equal(parseSystemProfilerMirrored(extendedJson), false);
  assert.equal(parseSystemProfilerMirrored('Displays:\n  Mirror: On\n'), true);
  assert.equal(parseSystemProfilerMirrored('Displays:\n  Mirror: Off\n'), false);
});

// ── 4. Export & deck-sync correctness ────────────────────────────────────────

test('studio-pptx-export sets flipH/flipV on anti-diagonal lines, avoids empty media key collision, and blocks raw file:// reads', async () => {
  const secretPath = path.join(tmpRoot, 'local-secret.png');
  await writeFile(secretPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]));

  // 1) Raw file:// fallback must be blocked (warning recorded, file not read)
  const assembled = assembleDeckForPptx(
    {
      slides: [
        {
          label: 'S1',
          bg: '#FFFFFF',
          items: [
            { t: 'pic', x: 10, y: 10, w: 100, h: 100, url: `file://${secretPath}` },
            { t: 'line', x1: 200, y1: 100, x2: 50, y2: 300, c: '#000000', w: 2 },
          ],
        },
      ],
      patches: [],
      notes: {},
      warnings: [],
    },
    new Map(),
  );
  assert.equal(assembled.warnings.length, 1);
  assert.equal(assembled.deck.slides[0].items.some((i) => i.t === 'pic'), false);

  // 2) Anti-diagonal line emits flipH="1" without flipV, and two inline pics without key/src stay distinct
  const pngA = Buffer.from('PNG_A_BYTES');
  const pngB = Buffer.from('PNG_B_BYTES');
  const pptxBuf = buildPptxBuffer({
    slides: [
      {
        bg: '#FFFFFF',
        items: [
          { t: 'line', x1: 200, y1: 100, x2: 50, y2: 300, c: '#111111', w: 2 },
          { t: 'line', x1: 50, y1: 300, x2: 200, y2: 100, c: '#222222', w: 2 },
          { t: 'pic', x: 0, y: 0, w: 50, h: 50, data: pngA, ext: 'png' },
          { t: 'pic', x: 60, y: 0, w: 50, h: 50, data: pngB, ext: 'png' },
        ],
      },
    ],
  });
  const zip = await JSZip.loadAsync(pptxBuf);
  const slideXml = await zip.file('ppt/slides/slide1.xml')!.async('string');
  assert.match(slideXml, /<a:xfrm flipH="1">/);
  assert.match(slideXml, /<a:xfrm flipV="1">/);
  const mediaA = await zip.file('ppt/media/image1.png')?.async('nodebuffer');
  const mediaB = await zip.file('ppt/media/image2.png')?.async('nodebuffer');
  assert.ok(mediaA && mediaA.equals(pngA));
  assert.ok(mediaB && mediaB.equals(pngB));
});

test('deck-sync matchSlides never double-pairs duplicate sid values to the same old slide', () => {
  const before = [
    { index: 1, title: 'Intro', text: 'Alpha', notes: '', hidden: false, sid: 101 },
    { index: 2, title: 'Detail', text: 'Beta', notes: '', hidden: false, sid: 102 },
  ];
  const after = [
    { index: 1, title: 'Intro', text: 'Alpha', notes: '', hidden: false, sid: 101 },
    { index: 2, title: 'Intro Copy', text: 'Alpha Copy', notes: '', hidden: false, sid: 101 },
    { index: 3, title: 'Detail', text: 'Beta', notes: '', hidden: false, sid: 102 },
  ];
  const plan = matchSlides(before, after);
  const usedFrom = plan.rows.map((r) => r.from).filter((f): f is number => f !== null);
  assert.equal(new Set(usedFrom).size, usedFrom.length, 'each old slide index should be paired at most once');
  assert.equal(plan.rows[0].from, 1);
  assert.equal(plan.rows[1].from, null);
  assert.equal(plan.rows[2].from, 2);
});

// ── 5. SseReader & Localhost MCP hardening ───────────────────────────────────

test('SseReader preserves multi-byte UTF-8 at EOF, handles bare CR, and strips at most one leading space', () => {
  const reader = new SseReader();
  const encoder = new TextEncoder();
  const events = [
    ...reader.push(encoder.encode('data:   indented\r\rdata: 你')),
    ...reader.end(),
  ];
  assert.deepEqual(events, ['  indented', '你']);
});

test('startStudioMcpServer rejects cross-origin Origin headers and mismatched Host headers', async () => {
  const mcp = await startStudioMcpServer([], async (call) => ({
    callId: call.id,
    name: call.name,
    output: { ok: true },
  }));
  try {
    // Browser Origin header -> 403
    const withOrigin = await fetch(mcp.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(withOrigin.status, 403);

    // Legitimate local POST -> 200
    const ok = await fetch(mcp.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    });
    assert.equal(ok.status, 200);
  } finally {
    await mcp.close();
  }
});

// ── 6. StudioService cross-project guard & stop/interject race ───────────────

test('StudioService ignores stale updateBrief/updateSectionHtml writes for wrong expectedProjectId and blocks interject after stop', async () => {
  let releaseAgent!: () => void;
  let agentCalls = 0;
  const svc = new StudioService({
    agentRunner: async (params) => {
      agentCalls += 1;
      await new Promise<void>((resolve) => {
        releaseAgent = resolve;
        params.signal.addEventListener('abort', () => resolve(), { once: true });
      });
      return {
        id: `m-${agentCalls}`,
        role: 'assistant',
        createdAt: new Date().toISOString(),
        text: 'done',
      };
    },
  });

  const pA = await svc.createProject('Project A');
  await svc.updateBrief({ background: 'Background A' }, pA.id);
  assert.equal(svc.project?.brief.background, 'Background A');

  const pB = await svc.createProject('Project B');
  assert.equal(svc.project?.id, pB.id);

  // Stale flush from unmounting Project A must NOT overwrite Project B
  await svc.updateBrief({ background: 'Stale A draft' }, pA.id);
  assert.equal(svc.project?.brief.background, '');

  // Stale canvas section update from Project A must NOT touch Project B
  await svc.updateSectionHtml(0, '<section>Stale</section>', 'stale', pA.id);
  assert.equal(svc.project?.slides.length, 0);

  // Stop + immediate interject must NOT start a phantom second turn
  const runPromise = svc.sendChat({ prompt: 'Hello' });
  await new Promise((r) => setTimeout(r, 15));
  svc.stop();
  const interjectRes = await svc.interject({ text: 'Should not restart after stop' });
  releaseAgent?.();
  await runPromise;
  assert.equal(interjectRes.queued, false);
  assert.equal(agentCalls, 1);
});

// ── 7. Structural security & runtime invariants ──────────────────────────────

test('runtime scripts, HTML CSPs, and main.ts enforce hardened invariants', async () => {
  const root = path.resolve(__dirname, '..');

  // studioResponseHeaders drops plaintext http: from img-src
  const htmlHeaders = studioResponseHeaders('.html');
  assert.doesNotMatch(htmlHeaders['Content-Security-Policy'], /\bhttp:/);

  // studio-guest.js has no undefined activeIndex ReferenceError (value use) and sanitizes injected DOM
  const guestSrc = await readFile(path.join(root, 'resources/ppt-studio/runtime/studio-guest.js'), 'utf8');
  assert.doesNotMatch(guestSrc, /:\s*activeIndex\b/);
  assert.match(guestSrc, /function sanitizeDomTree/);

  // deck-stage.js validates e.source in _onMessage and cleans up _scrollRaf
  const stageSrc = await readFile(path.join(root, 'resources/ppt-studio/runtime/deck-stage.js'), 'utf8');
  assert.match(stageSrc, /_onMessage\(e\)\s*\{\s*if \(e\.source !== window && e\.source !== window\.parent\) return;/);
  assert.match(stageSrc, /cancelAnimationFrame\(this\._scrollRaf\)/);

  // deck_checks.js handles video slots separately
  const checksSrc = await readFile(path.join(root, 'resources/ppt-studio/runtime/deck_checks.js'), 'utf8');
  assert.match(checksSrc, /isVideoSlot/);

  // All 5 HTML entry points enforce object-src/base-uri/form-action 'none'
  for (const page of ['prep.html', 'hud.html', 'mini.html', 'stage.html', 'listen.html']) {
    const html = await readFile(path.join(root, 'src', page), 'utf8');
    assert.match(html, /object-src 'none'/, page);
    assert.match(html, /base-uri 'none'/, page);
    assert.match(html, /form-action 'none'/, page);
  }

  // main.ts permission guards, fail-closed windowOpen, launch-env allowlist, crash handlers, CLI reaper
  const mainSrc = await readFile(path.join(root, 'electron/main.ts'), 'utf8');
  assert.match(mainSrc, /setPermissionCheckHandler/);
  assert.match(mainSrc, /setPermissionRequestHandler/);
  assert.match(mainSrc, /ALLOWED_LAUNCH_ENV_KEYS/);
  assert.match(mainSrc, /contents\.setWindowOpenHandler\(\(\) => \(\{ action: 'deny' \}\)\)/);
  assert.match(mainSrc, /handleIpc\('prep',\s*'shell:open-external'/);
  assert.match(mainSrc, /process\.on\('unhandledRejection'/);
  assert.match(mainSrc, /reapActiveCliProcesses\(\)/);
});

// ── 8. Audit regression tests (aliases, chrome, QA gaps, Wiki invariants) ────

test('ppt-styles: legacy aliases normalize cleanly, cobalt-white empty conclusion stays balanced, chapter-bar & logos reconcile idempotently', () => {
  // Legacy alias resolves to canonical built-in ID
  assert.equal(resolveValidStyleId('custom-tpl-4bba35ef882b'), 'cobalt-white');
  assert.equal(resolveValidStyleId('custom-tpl-5e46b79030e6'), 'obsidian-editorial');
  assert.equal(resolveValidStyleId('custom-tpl-e2df78539a89'), 'teal-paper');
  assert.equal(resolveValidStyleId('custom-tpl-eeb09ed9ab80'), 'ink-grid');
  assert.equal(resolveValidStyleId('non-existent-style'), null);

  // cobalt-white empty conclusion must remove the nested conclusion-bar without leaving dangling </div>
  const shell = buildStandardPageShell('cobalt-white', 0, 5, {
    chapter: '第一章',
    title: '架构总览',
    conclusion: '',
    brandName: 'Auro',
    projectName: '测试项目',
  });
  assert.doesNotMatch(shell, /data-studio-role="conclusion-bar"/);
  const openDivs = (shell.match(/<div\b/gi) ?? []).length;
  const closeDivs = (shell.match(/<\/div>/gi) ?? []).length;
  assert.equal(openDivs, closeDivs, 'cobalt-white shell must have balanced <div> tags');

  // Reconcile chapter-bar twice must remain idempotent (no exponential div duplication)
  const chapterHtml = `<section data-layout="chapter"><div data-studio-role="chapter-bar"><div>old1</div><div>old2</div></div></section>`;
  const r1 = reconcileDeckChrome([chapterHtml, chapterHtml], 'cobalt-white', { brandName: 'Auro' });
  const r2 = reconcileDeckChrome(r1, 'cobalt-white', { brandName: 'Auro' });
  assert.equal(r1[0], r2[0], 'chapter-bar reconciliation must be idempotent across repeated saves');
  assert.equal((r2[0].match(/<div\b/gi) ?? []).length, (r2[0].match(/<\/div>/gi) ?? []).length);

  // Page total updates on cobalt-white and teal-paper, and brand-logo replaces nested/span/svg logos on all 4 promoted styles
  for (const styleId of ['cobalt-white', 'obsidian-editorial', 'teal-paper', 'ink-grid'] as const) {
    const s1 = buildStandardPageShell(styleId, 0, 12, {
      chapter: 'Ch1',
      title: 'T1',
      conclusion: 'C1',
      brandName: 'Auro',
      projectName: 'Proj',
    });
    const reconciled = reconcileDeckChrome([s1, s1, s1], styleId, {
      brandName: 'Auro',
      projectName: 'Proj',
      logoAsset: 'assets/custom-logo.png',
    });
    assert.match(reconciled[0], /data-studio-logo="1"[^>]*src="assets\/custom-logo\.png"/, `${styleId} logo`);
    if (styleId === 'cobalt-white' || styleId === 'teal-paper') {
      assert.match(reconciled[0], /03/, `${styleId} total page count should update to 03`);
    }
  }

  // Saving custom package with a promoted legacy alias must allocate a new custom ID (never write hidden alias dir)
  const saved = saveCustomStylePackage({
    styleId: 'custom-tpl-4bba35ef882b',
    name: 'Cobalt Fork',
    vibe: 'Test',
    suitableFor: 'Test',
    accentColor: '#1B1AB4',
    pageBg: '#FFFFFF',
    styleMd: '# Spec',
    shellHtml: '<section data-layout="content"><!-- CONTENT_AREA --></section>',
    layouts: [
      {
        meta: { id: 'cover', name: '封面', usage: '封面', capacity: '1', images: '无' },
        sectionHtml: '<section data-layout="cover"><h1>Hi</h1></section>',
      },
    ],
  });
  assert.notEqual(saved.id, 'custom-tpl-4bba35ef882b');
  assert.notEqual(saved.id, 'cobalt-white');
  assert.equal(saved.source, 'custom');
});

test('StudioService.applyTweaks normalizes legacy alias styleId without crashing', async () => {
  const svc = new StudioService();
  await svc.createProject('Legacy Alias Tweak Test', 'azure-white');
  await svc.applyTweaks({ styleId: 'custom-tpl-4bba35ef882b' as never });
  assert.equal(svc.project?.outline?.styleId, 'cobalt-white');
});

test('WikiService create({ open: false }) keeps activeWiki unchanged, blocks pinning archived wikis, and captureQaDraftsIntoWiki retains question-only gaps', async () => {
  const ws = new WikiService();
  const w1 = await ws.create({ name: 'Alpha Space' });
  assert.equal(ws.state().activeWiki?.id, w1.id);

  // Creating with open: false must not jump activeWiki away from w1
  const w2 = await ws.create({ name: 'Beta Space', open: false });
  assert.equal(ws.state().activeWiki?.id, w1.id);

  // Archiving w2 and attempting to pin it must NOT set pinned: true
  await ws.updateMeta(w2.id, { archived: true });
  const afterPin = await ws.updateMeta(w2.id, { pinned: true });
  assert.equal(afterPin?.archived, true);
  assert.equal(afterPin?.pinned, undefined);

  // Question-only gap draft (empty lead & items) must not be silently dropped
  const captureRes = await captureQaDraftsIntoWiki(w1, [
    { question: '300 路并发下主备机房容灾切换耗时多少？', lead: '', items: [], badge: '待补方案' },
  ]);
  assert.equal(captureRes.created, 1);
  assert.equal(captureRes.items.length, 1);
  assert.match(captureRes.items[0].question, /300 路并发/);
});

test('clipboard write uses trusted native Electron IPC and sanitized-write permission guard', async () => {
  const root = path.resolve(__dirname, '..');
  const mainSrc = await readFile(path.join(root, 'electron/main.ts'), 'utf8');
  const preloadSrc = await readFile(path.join(root, 'electron/preload.ts'), 'utf8');

  assert.match(mainSrc, /handleIpc\('prep-or-mini',\s*'clipboard:write-text'/);
  assert.match(mainSrc, /clipboard\.writeText\(text\)/);
  assert.match(mainSrc, /function isClipboardWritePermittedWebContents\(/);
  assert.match(mainSrc, /permission === 'clipboard-sanitized-write' && isClipboardWritePermittedWebContents\(webContents\)/);
  assert.doesNotMatch(mainSrc, /permission === 'clipboard-read'/);
  assert.match(preloadSrc, /writeClipboardText:\s*invoke\('clipboard:write-text'\)/);

  for (const rel of [
    'src/prep/studio/ScriptStoryboardView.tsx',
    'src/prep/StudioPage.tsx',
    'src/prep/LivePage.tsx',
    'src/prep/studio/TemplatesPage.tsx',
    'src/prep/studio/TemplateSpecView.tsx',
  ]) {
    const src = await readFile(path.join(root, rel), 'utf8');
    assert.match(src, /copyTextToClipboard\(/, rel);
    assert.doesNotMatch(src, /navigator\.clipboard\??\.writeText/, rel);
  }
});
