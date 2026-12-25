import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import * as vm from 'node:vm';
import { parse as parseHtml, type DefaultTreeAdapterTypes } from 'parse5';
import {
  clearDeckDeleted,
  deckDir,
  getDeckScriptRevision,
  loadDeckScriptWorkspace,
  markDeckDeleted,
  saveDeckScriptWorkspace,
} from './deck-store';
import { Pacer } from './pacer';
import { POLL_SCRIPT } from './ppt-bridge';
import {
  buildStudioCoverHtml,
  buildStudioSectionCoverHtml,
  COVER_FIT_SCRIPT_CSP_HASH,
} from './ppt-styles';
import { handleStudioRequest, studioResponseHeaders } from './studio-protocol';
import {
  loadStudioProject,
  saveStudioProject,
  studioDeckDir,
  studioProjectDir,
  writeDeckHtmlFromProject,
  writeDeckSidecar,
} from './studio-store';
import {
  buildWindowsSapiEnvInvocation,
  buildWindowsSapiScript,
  cacheExtForMime,
  clearTtsMemoryCache,
  escapePowerShellSingleQuoted,
  mimeForExt,
  pcm16ToWav,
  synthesizeScriptSpeech,
  synthesizeViaWindowsSapi,
  WINDOWS_SAPI_ENV_KEYS,
} from './tts-service';
import type { Deck, PptState, StudioProject } from './types';
import { createWiki, removeWikiRawFile, wikiDir, writeWikiRawFile } from './wiki-store';
import { pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(__dirname, '..');

let tmpRoot = '';
let prevStudioRoot: string | undefined;
let prevDeckRoot: string | undefined;
let prevWikiRoot: string | undefined;
let prevTtsCacheRoot: string | undefined;

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'auro-cover-polish-r3-'));
  prevStudioRoot = process.env.STUDIO_TEST_ROOT;
  prevDeckRoot = process.env.DECK_TEST_ROOT;
  prevWikiRoot = process.env.WIKI_TEST_ROOT;
  prevTtsCacheRoot = process.env.TTS_CACHE_TEST_ROOT;
  process.env.STUDIO_TEST_ROOT = path.join(tmpRoot, 'studio');
  process.env.DECK_TEST_ROOT = path.join(tmpRoot, 'decks');
  process.env.WIKI_TEST_ROOT = path.join(tmpRoot, 'wikis');
  process.env.TTS_CACHE_TEST_ROOT = path.join(tmpRoot, 'tts-cache');
});

after(async () => {
  if (prevStudioRoot === undefined) delete process.env.STUDIO_TEST_ROOT;
  else process.env.STUDIO_TEST_ROOT = prevStudioRoot;
  if (prevDeckRoot === undefined) delete process.env.DECK_TEST_ROOT;
  else process.env.DECK_TEST_ROOT = prevDeckRoot;
  if (prevWikiRoot === undefined) delete process.env.WIKI_TEST_ROOT;
  else process.env.WIKI_TEST_ROOT = prevWikiRoot;
  if (prevTtsCacheRoot === undefined) delete process.env.TTS_CACHE_TEST_ROOT;
  else process.env.TTS_CACHE_TEST_ROOT = prevTtsCacheRoot;
  clearTtsMemoryCache();
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
});

function walkElements(
  node: DefaultTreeAdapterTypes.Document | DefaultTreeAdapterTypes.Element,
  visit: (el: DefaultTreeAdapterTypes.Element) => void,
): void {
  for (const child of node.childNodes ?? []) {
    if ('tagName' in child) {
      visit(child);
      walkElements(child, visit);
    }
  }
}

function getAttr(el: DefaultTreeAdapterTypes.Element, name: string): string | undefined {
  return el.attrs?.find((a) => a.name.toLowerCase() === name.toLowerCase())?.value;
}

function makeStudioProject(id: string, title: string, sectionHtml: string): StudioProject {
  const now = new Date().toISOString();
  return {
    id,
    title,
    phase: 'ready',
    createdAt: now,
    updatedAt: now,
    deckVersion: 1,
    brief: { background: '', notes: '', files: [] },
    outline: {
      projectName: title,
      brandName: '拾光阅读',
      audience: '管理层',
      positioning: '核心方案',
      coreBase: '高可靠底座',
      boundaries: [],
      styleId: 'cobalt-white',
      talkSec: 300,
      qaSec: 120,
      slides: [
        {
          id: 's1',
          layoutId: 'cover',
          chapter: '封面',
          title,
          conclusion: '',
          pointsMarkdown: '- 封面要点',
          visualBrief: '主视觉',
          speakerIntent: '开场',
          budgetSec: 60,
        },
      ],
    },
    slides: [
      {
        id: 's1',
        layoutId: 'cover',
        chapter: '封面',
        title,
        conclusion: '',
        status: 'done',
        budgetSec: 60,
        sectionHtml,
      },
    ],
    messages: [],
    revisions: {},
  };
}

// ── 1. P2-23: AST <head> allowlist sanitization + inline slot state + opaque sandbox ──

test('P2-23: buildStudioSectionCoverHtml sanitizes <head> via strict parse5 AST allowlist and safely inlines slot state', () => {
  const evilDeckHtml = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" onload="alert('charset')">
  <meta name="viewport" content="width=device-width, initial-scale=1" onclick="alert('vp')">
  <meta name="deck-style" content="cobalt-white" onmouseover="alert('ds')">
  <meta http-equiv="refresh" content="0;url=javascript:alert('refresh')">
  <meta http-equiv="content-security-policy" content="default-src *">
  <meta name="author" content="should-be-dropped">
  <base href="https://evil.example/">
  <title>安全封面标题</title>
  <!-- </head><script>alert('comment-head-break')</script> -->
  <script>alert('inline-head-script')</script>
  <script src="https://evil.example/pwn.js"></script>
  <script src="deck-stage.js"></script>
  <noscript><meta http-equiv="refresh" content="0;url=https://evil.example"></noscript>
  <template><script>alert('tpl-head')</script></template>
  <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Noto+Sans+SC:wght@400;700&display=swap" onload="alert('font-link')">
  <link rel="stylesheet" href="assets/theme.css" media="screen" onerror="alert('css-link')">
  <link rel="stylesheet" href="https://evil.example/evil.css">
  <link rel="stylesheet" href="https://fonts.googleapis.com.evil.example/x.css">
  <link rel="stylesheet" href="../other-project/deck/assets/leak.css">
  <link rel="stylesheet" href="assets/%2e%2e/leak.css">
  <link rel="preload" as="script" href="https://evil.example/preload.js">
  <style data-studio-theme id="studio-image-slots-state" onload="alert('style-onload')">:root{--accent:#1B1AB4;}</style>
  <style data-studio-fonts>section{color:#111;background:url(javascript:alert('css-js'));}</style>
  <style>.breakout{color:red;} <<<<</style/style/style/style><script>alert('style-breakout')</script></style>
  <iframe srcdoc="<script>alert('head-iframe')</script>"></iframe>
  <object data="javascript:alert('head-obj')"></object>
</head>
<body>
  <deck-stage width="1920" height="1080">
    <section data-layout="cover">
      <h1>封面标题</h1>
      <image-slot id="hero-slot" placeholder="封面图"></image-slot>
    </section>
  </deck-stage>
</body>
</html>`;

  const tinyPngDataUri =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

  const coverHtml = buildStudioSectionCoverHtml(
    evilDeckHtml,
    '<section data-layout="cover"><h1>封面标题</h1><image-slot id="hero-slot" placeholder="封面图"></image-slot><image-slot id="crop-only" src="assets/bg.png"></image-slot></section>',
    {
      slotState: {
        'hero-slot': { u: tinyPngDataUri, s: 1.4, x: 5, y: -3 },
        'crop-only': { s: 1.25, x: -4, y: 2 },
        'other-slide-slot': { u: tinyPngDataUri, s: 1, x: 0, y: 0 },
        'bad-svg-slot': { u: 'data:image/svg+xml;base64,PHN2Zy8+' },
        '</script><script>alert(9)</script>': { u: tinyPngDataUri },
      },
    },
  );

  // Parse the generated cover HTML with parse5 and audit every element in <head> and <body>.
  const doc = parseHtml(coverHtml);
  const headEl = (() => {
    let found: DefaultTreeAdapterTypes.Element | null = null;
    walkElements(doc, (el) => {
      if (el.tagName.toLowerCase() === 'head' && !found) found = el;
    });
    return found as DefaultTreeAdapterTypes.Element | null;
  })();
  assert.ok(headEl, 'cover HTML must have a <head>');

  const headTags: string[] = [];
  const headLinks: string[] = [];
  walkElements(headEl, (el) => {
    const tag = el.tagName.toLowerCase();
    headTags.push(tag);
    assert.ok(
      ['meta', 'title', 'style', 'link'].includes(tag),
      `unexpected tag in sanitized cover <head>: <${tag}>`,
    );
    for (const attr of el.attrs ?? []) {
      assert.doesNotMatch(attr.name, /^on/i, `event handler leaked on <${tag}>: ${attr.name}`);
      assert.notEqual(attr.name.toLowerCase(), 'http-equiv', 'http-equiv must be stripped');
      assert.notEqual(attr.name.toLowerCase(), 'srcdoc', 'srcdoc must be stripped');
    }
    if (tag === 'link') {
      headLinks.push(getAttr(el, 'href') ?? '');
    }
  });

  // Safe elements preserved
  assert.ok(coverHtml.includes('<title>安全封面标题</title>'));
  assert.ok(coverHtml.includes('<meta name="viewport" content="width=device-width, initial-scale=1">'));
  assert.ok(coverHtml.includes('<meta name="deck-style" content="cobalt-white">'));
  assert.ok(coverHtml.includes('<style data-studio-theme>:root{--accent:#1B1AB4;}</style>'));
  assert.ok(coverHtml.includes('data-studio-fonts'));
  assert.deepEqual(headLinks, [
    'https://fonts.googleapis.com/css2?family=Noto+Sans+SC:wght@400;700&display=swap',
    'assets/theme.css',
  ]);

  // Malicious elements and attributes stripped
  assert.doesNotMatch(coverHtml, /evil\.example|inline-head-script|head-iframe|head-obj|style-breakout|css-js|font-link|style-onload|alert\(/i);
  assert.doesNotMatch(coverHtml, /<base\b|<iframe\b|<object\b|<noscript\b|http-equiv/i);

  // Only the scripts explicitly authored by the cover template exist in the whole document
  const allScripts: DefaultTreeAdapterTypes.Element[] = [];
  walkElements(doc, (el) => {
    if (el.tagName.toLowerCase() === 'script') allScripts.push(el);
  });
  assert.equal(allScripts.length, 3, 'cover HTML must contain only inline slot JSON, ./image-slot.js, and COVER_FIT_SCRIPT');
  assert.equal(getAttr(allScripts[0], 'id'), 'studio-image-slots-state');
  assert.equal(getAttr(allScripts[0], 'type'), 'application/json');
  assert.equal(getAttr(allScripts[1], 'src'), './image-slot.js');

  // Inline slot JSON contains only referenced slots with safe raster data URIs or framing numbers
  const slotJsonText = allScripts[0].childNodes
    .map((n) => ('value' in n && typeof n.value === 'string' ? n.value : ''))
    .join('');
  const parsedSlots = JSON.parse(slotJsonText) as Record<string, { u?: string; s?: number; x?: number; y?: number }>;
  assert.deepEqual(Object.keys(parsedSlots).sort(), ['crop-only', 'hero-slot']);
  assert.equal(parsedSlots['hero-slot'].u, tinyPngDataUri);
  assert.equal(parsedSlots['hero-slot'].s, 1.4);
  assert.deepEqual(parsedSlots['crop-only'], { s: 1.25, x: -4, y: 2 });

  // Head-breaking elements (<iframe> / <img onerror>) injected before <style> fail closed without leaking XSS
  const headBreakDeck = `<!DOCTYPE html><html><head><iframe srcdoc="<script>alert(1)</script>"></iframe><img src=x onerror="alert(2)"><style>.x{color:red}</style></head><body><deck-stage><section><p>safe-body</p></section></deck-stage></body></html>`;
  const safeBreakCover = buildStudioCoverHtml(headBreakDeck);
  assert.doesNotMatch(safeBreakCover, /<iframe\b|srcdoc=|onerror=|alert\(/i);
  assert.ok(safeBreakCover.includes('<p>safe-body</p>'));
});

test('P2-23: studio-protocol serves cover.html with inlined sidecar, scoped CSP, opaque-origin assets & font CORS, and zero fetch hydration', async () => {
  const projId = 'coverr3proj01';
  const tinyPngDataUri =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const project = makeStudioProject(
    projId,
    '静态封面隔离测试',
    '<section data-layout="cover"><h1>隔离测试</h1><image-slot id="cover-hero" placeholder="主图"></image-slot></section>',
  );
  await writeDeckHtmlFromProject(project);
  await writeDeckSidecar(
    projId,
    '.image-slots.state.json',
    JSON.stringify({
      'cover-hero': { u: tinyPngDataUri, s: 1.1, x: 2, y: -1 },
      'unused-slide-2': { u: tinyPngDataUri },
    }),
  );
  const assetsDir = path.join(studioDeckDir(projId), 'assets');
  await mkdir(assetsDir, { recursive: true });
  await writeFile(path.join(assetsDir, 'hero.png'), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  await writeFile(path.join(assetsDir, 'custom.woff2'), Buffer.from('wOF2mockfont'));

  // 1) cover.html inlines .image-slots.state.json and scopes CSP to this project's deck/ prefix
  const coverRes = await handleStudioRequest({
    url: `studio://project/${projId}/deck/cover.html?v=1`,
    headers: new Headers(),
  });
  assert.equal(coverRes.status, 200);
  const csp = coverRes.headers.get('content-security-policy') ?? '';
  assert.ok(csp.includes(`'${COVER_FIT_SCRIPT_CSP_HASH}'`), 'cover CSP must keep COVER_FIT_SCRIPT hash');
  assert.ok(
    csp.includes(`studio://project/${projId}/deck/image-slot.js`),
    'cover CSP script-src must allow project image-slot.js for opaque-origin sandboxed iframes',
  );
  assert.ok(
    csp.includes(`img-src 'self' studio://project/${projId}/deck/ data: blob:`),
    'cover CSP img-src must scope to own project deck/ prefix',
  );
  assert.ok(
    csp.includes(`font-src 'self' studio://project/${projId}/deck/ data: https://fonts.gstatic.com`),
    'cover CSP font-src must allow own project deck/ fonts',
  );

  const coverHtml = await coverRes.text();
  const stateMatch = coverHtml.match(
    /<script type="application\/json" id="studio-image-slots-state">([\s\S]*?)<\/script>/,
  );
  assert.ok(stateMatch, 'cover.html must embed #studio-image-slots-state JSON');
  const inlinedState = JSON.parse(stateMatch[1]) as Record<string, { u?: string }>;
  assert.equal(inlinedState['cover-hero']?.u, tinyPngDataUri);
  assert.equal(inlinedState['unused-slide-2'], undefined, 'must not bloat cover with other slides slots');

  // 2) Verify real image-slot.js hydrates from inlined state with ZERO fetch() calls (opaque origin safe!)
  const imageSlotSrc = await readFile(
    path.join(REPO_ROOT, 'resources/ppt-studio/runtime/image-slot.js'),
    'utf8',
  );
  let fetchCalls = 0;
  type FakeSlotInstance = {
    id: string;
    shadowRoot: unknown;
    connectedCallback: () => void;
    _img: { src: string };
  };
  type FakeSlotCtor = new () => FakeSlotInstance;
  let definedSlotCtor: FakeSlotCtor | undefined;
  const fakeStateEl = { textContent: stateMatch[1] };
  const sandbox: Record<string, unknown> = {
    console,
    setTimeout,
    clearTimeout,
    URL,
    CustomEvent: class CustomEvent {
      type: string;
      detail: unknown;
      constructor(type: string, init?: { detail?: unknown }) {
        this.type = type;
        this.detail = init?.detail;
      }
    },
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
    fetch: () => {
      fetchCalls += 1;
      return Promise.reject(new Error('fetch must not be called when inline slot state is present'));
    },
    window: {},
    document: {
      baseURI: `studio://project/${projId}/deck/cover.html`,
      getElementById: (id: string) => (id === 'studio-image-slots-state' ? fakeStateEl : null),
      addEventListener: () => {},
      documentElement: { getAttribute: () => null },
    },
    HTMLElement: class {
      id = 'cover-hero';
      shadowRoot: unknown = null;
      private attrs = new Map<string, string>();
      attachShadow() {
        const makeEl = () => ({
          style: {} as Record<string, string>,
          textContent: '',
          innerHTML: '',
          src: '',
          addEventListener: () => {},
          removeEventListener: () => {},
          setAttribute(k: string, v: string) {
            (this as Record<string, unknown>)[`attr:${k}`] = v;
            if (k === 'src') this.src = v;
          },
          getAttribute(k: string) {
            return ((this as Record<string, unknown>)[`attr:${k}`] as string | undefined) ?? (k === 'src' ? this.src : null);
          },
          removeAttribute(k: string) {
            delete (this as Record<string, unknown>)[`attr:${k}`];
            if (k === 'src') this.src = '';
          },
          appendChild: () => {},
        });
        const elements: Record<string, ReturnType<typeof makeEl>> = {
          '.frame': makeEl(),
          '.ring': makeEl(),
          '.frame img': makeEl(),
          '.frame video.vid': makeEl(),
          '.vbadge': makeEl(),
          '.vpause': makeEl(),
          '.empty': makeEl(),
          '.cap': makeEl(),
          '.sub': makeEl(),
          '.spill': makeEl(),
          '.ctl': makeEl(),
          '.credit': makeEl(),
          '.attr-error': makeEl(),
          '.ghost': makeEl(),
          input: makeEl(),
        };
        this.shadowRoot = {
          innerHTML: '',
          addEventListener: () => {},
          querySelector: (sel: string) => elements[sel] ?? makeEl(),
        };
        return this.shadowRoot;
      }
      addEventListener() {}
      removeEventListener() {}
      getAttribute(k: string) {
        return this.attrs.get(k) ?? null;
      }
      setAttribute(k: string, v: string) {
        this.attrs.set(k, v);
      }
      removeAttribute(k: string) {
        this.attrs.delete(k);
      }
      hasAttribute(k: string) {
        return this.attrs.has(k);
      }
      toggleAttribute(k: string, force?: boolean) {
        if (force) this.attrs.set(k, '');
        else this.attrs.delete(k);
      }
      closest() {
        return null;
      }
      dispatchEvent() {
        return true;
      }
    },
    customElements: {
      get: () => undefined,
      define: (_name: string, ctor: FakeSlotCtor) => {
        definedSlotCtor = ctor;
      },
    },
  };
  vm.runInNewContext(imageSlotSrc, sandbox);
  assert.ok(definedSlotCtor, 'image-slot custom element must register');
  const SlotCtor = definedSlotCtor as FakeSlotCtor;
  const slotInstance = new SlotCtor();
  slotInstance.connectedCallback();
  assert.equal(fetchCalls, 0, 'inlined cover slot state must hydrate without any fetch()');
  assert.equal(slotInstance._img.src, tinyPngDataUri, 'image-slot must hydrate inlined cover data URI');

  // 3) Opaque-origin requests (Referer: "", Origin: null) can still load own assets & fonts
  const imgRes = await handleStudioRequest({
    url: `studio://project/${projId}/deck/assets/hero.png`,
    referrer: '',
    headers: new Headers(),
  });
  assert.equal(imgRes.status, 200);

  const fontOpaqueRes = await handleStudioRequest({
    url: `studio://project/${projId}/deck/assets/custom.woff2`,
    referrer: '',
    headers: new Headers({ origin: 'null' }),
  });
  assert.equal(fontOpaqueRes.status, 200);
  assert.equal(fontOpaqueRes.headers.get('access-control-allow-origin'), '*');
  assert.equal(fontOpaqueRes.headers.get('vary'), 'Origin');

  const fontUntrustedRes = await handleStudioRequest({
    url: `studio://project/${projId}/deck/assets/custom.woff2`,
    headers: new Headers({ origin: 'https://evil.example' }),
  });
  assert.equal(fontUntrustedRes.status, 200);
  assert.equal(fontUntrustedRes.headers.get('access-control-allow-origin'), null);

  // 4) Unscoped studioResponseHeaders remains backward-compatible
  const defaultCoverHeaders = studioResponseHeaders('.html', { isCoverHtml: true });
  assert.ok(defaultCoverHeaders['Content-Security-Policy'].includes(`'${COVER_FIT_SCRIPT_CSP_HASH}'`));
});

test('P2-23 & P3: ProjectProposalsPane tightens cover iframe sandbox and supports Windows absolute paths', async () => {
  const panePath = path.join(REPO_ROOT, 'src/prep/projects/ProjectProposalsPane.tsx');
  const src = await readFile(panePath, 'utf8');

  // ProposalThumb static cover iframe must NOT include allow-same-origin
  const thumbSection = src.slice(src.indexOf('export const ProposalThumb'), src.indexOf('export function ProposalCard'));
  assert.match(thumbSection, /sandbox="allow-scripts"/);
  assert.doesNotMatch(thumbSection, /allow-same-origin/);

  // OpenPresentationRow must use Windows-compatible path helpers rather than startsWith('/')
  const openRowSection = src.slice(src.indexOf('export function isAbsolutePresentationPath'));
  assert.doesNotMatch(openRowSection, /!info\.path\.startsWith\('\/'\)/);
  assert.match(openRowSection, /isAbsolutePresentationPath\(info\.path\)/);

  // Evaluate the exported path helpers cleanly (pure functions with zero React dependencies)
  const helperSlice = src.slice(
    src.indexOf('export function isAbsolutePresentationPath'),
    src.indexOf('export function OpenPresentationRow'),
  );
  const fnCode = helperSlice
    .replace(/export function /g, 'function ')
    .replace(/:\s*string\b/g, '')
    .replace(/:\s*boolean\b/g, '') + '\nmodule.exports = { isAbsolutePresentationPath, folderOf };';
  const mod = { exports: {} as { isAbsolutePresentationPath: (p: string) => boolean; folderOf: (p: string) => string } };
  new Function('module', 'exports', fnCode)(mod, mod.exports);

  const { isAbsolutePresentationPath, folderOf } = mod.exports;
  assert.equal(isAbsolutePresentationPath('/Users/alice/Docs/deck.pptx'), true);
  assert.equal(isAbsolutePresentationPath('C:\\Users\\alice\\Docs\\deck.pptx'), true);
  assert.equal(isAbsolutePresentationPath('d:/Presentations/deck.pptx'), true);
  assert.equal(isAbsolutePresentationPath('\\\\fileserver\\share\\Q4\\deck.pptx'), true);
  assert.equal(isAbsolutePresentationPath('Presentation1.pptx'), false);
  assert.equal(isAbsolutePresentationPath(''), false);
  assert.equal(isAbsolutePresentationPath('\\\\'), false);

  assert.equal(folderOf('/Users/alice/Docs/deck.pptx'), 'Docs');
  assert.equal(folderOf('/deck.pptx'), '');
  assert.equal(folderOf('C:\\Users\\alice\\Docs\\deck.pptx'), 'Docs');
  assert.equal(folderOf('C:\\deck.pptx'), '');
  assert.equal(folderOf('\\\\fileserver\\share\\Q4\\deck.pptx'), 'Q4');
  assert.equal(folderOf('Presentation1.pptx'), '');
});

// ── 2. P3: studio-store rolling project.json.bak & automatic corruption recovery ──

test('P3: studio-store rolls project.json.bak and recovers automatically with warning when project.json is corrupted', async () => {
  const projId = 'bakrecov01';
  const project = makeStudioProject(projId, '第一版标题', '<section><h1>v1</h1></section>');
  await saveStudioProject(project);

  const primaryPath = path.join(studioProjectDir(projId), 'project.json');
  const backupPath = path.join(studioProjectDir(projId), 'project.json.bak');
  assert.equal(existsSync(primaryPath), true);
  assert.equal(existsSync(backupPath), false, 'first save has no prior version to back up');

  // Second save rolls v1 into project.json.bak and writes v2 to project.json
  project.title = '第二版标题';
  await saveStudioProject(project);
  assert.equal(existsSync(backupPath), true, 'second save must create rolling project.json.bak');
  const bakBefore = JSON.parse(await readFile(backupPath, 'utf8')) as StudioProject;
  assert.equal(bakBefore.title, '第一版标题');

  // Corrupt project.json with truncated JSON
  await writeFile(primaryPath, '{"id": "bakrecov01", "slides": [BROKEN', 'utf8');

  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };
  let recovered: StudioProject | null = null;
  try {
    recovered = await loadStudioProject(projId);
  } finally {
    console.warn = origWarn;
  }

  assert.ok(recovered, 'loadStudioProject must recover from project.json.bak');
  assert.equal(recovered.title, '第一版标题');
  assert.ok(
    warnings.some((w) => w.includes('project.json.bak') && w.includes(projId)),
    `must log a warning when falling back to project.json.bak; got: ${warnings.join(' | ')}`,
  );

  // Saving v3 while primary is corrupted must NOT overwrite the valid .bak with corrupt primary bytes
  recovered.title = '第三版标题';
  await saveStudioProject(recovered);
  const bakAfter = JSON.parse(await readFile(backupPath, 'utf8')) as StudioProject;
  assert.equal(bakAfter.title, '第一版标题', 'corrupt primary must not clobber valid project.json.bak');
  const loadedV3 = await loadStudioProject(projId);
  assert.equal(loadedV3?.title, '第三版标题');
});

// ── 3. P3: tts-service .flac cache extension, atomic rename write, and env-var PowerShell script ──

test('P3: tts-service caches audio/flac as .flac via atomic rename and passes Windows SAPI args via env vars', async () => {
  assert.equal(cacheExtForMime('audio/flac'), 'flac');
  assert.equal(cacheExtForMime('audio/x-flac'), 'flac');
  assert.equal(mimeForExt('.flac'), 'audio/flac');

  // Disk cache write & reload for audio/flac with zero stray .tmp files
  clearTtsMemoryCache();
  const fakeFlac = Buffer.concat([Buffer.from('fLaC', 'ascii'), Buffer.alloc(128, 0x42)]);
  let fetchCount = 0;
  const flacFetch = (async () => {
    fetchCount += 1;
    return new Response(new Uint8Array(fakeFlac), {
      status: 200,
      headers: { 'Content-Type': 'audio/flac' },
    });
  }) as typeof fetch;

  const ttsReq = {
    text: '测试 FLAC 缓存原子落盘',
    provider: 'openai' as const,
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini-tts',
    voice: 'coral',
    apiKey: 'test-flac-key',
  };
  const first = await synthesizeScriptSpeech(ttsReq, { fetchImpl: flacFetch });
  assert.equal(first.mimeType, 'audio/flac');
  assert.equal(first.cached, false);
  assert.equal(fetchCount, 1);

  const cacheFiles = await readdir(process.env.TTS_CACHE_TEST_ROOT!);
  assert.equal(cacheFiles.filter((f) => f.endsWith('.tmp')).length, 0, 'must leave zero .tmp files behind');
  assert.equal(cacheFiles.filter((f) => f.endsWith('.flac')).length, 1, 'audio/flac must be cached with .flac extension');

  // Clear in-memory cache so the second call MUST read from the .flac file on disk
  clearTtsMemoryCache();
  const second = await synthesizeScriptSpeech(ttsReq, { fetchImpl: flacFetch });
  assert.equal(second.cached, true);
  assert.equal(second.mimeType, 'audio/flac');
  assert.equal(second.audioDataUrl, first.audioDataUrl);
  assert.equal(fetchCount, 1, 'disk .flac cache hit must skip network fetch');

  // Unicode curly single quotes (U+2018..U+201B) must be doubled in escapePowerShellSingleQuoted
  const curlyPath = 'C:\\Users\\O\u2019Brien\u2018\u201a\u201b; calc.exe\\tts.txt';
  const escapedCurly = escapePowerShellSingleQuoted(curlyPath);
  assert.ok(escapedCurly.includes('\u2019\u2019'), 'U+2019 right single quote must be doubled');
  assert.ok(escapedCurly.includes('\u2018\u2018'), 'U+2018 left single quote must be doubled');
  assert.ok(escapedCurly.includes('\u201a\u201a'), 'U+201A low single quote must be doubled');
  assert.ok(escapedCurly.includes('\u201b\u201b'), 'U+201B high-reversed single quote must be doubled');

  // Legacy buildWindowsSapiScript also safely escapes Unicode curly quotes
  const legacyScript = buildWindowsSapiScript({
    textFilePath: 'C:\\Users\\O\u2019Brien\\in.txt',
    outputWavPath: 'C:\\Users\\O\u2019Brien\\out.wav',
  });
  assert.ok(legacyScript.includes('O\u2019\u2019Brien'));

  // Env-var invocation never interpolates paths or voice into PowerShell source code
  const envInv = buildWindowsSapiEnvInvocation({
    textFilePath: curlyPath,
    outputWavPath: 'C:\\Users\\O\u2019Brien\\out.wav',
    voice: 'Microsoft Huihui Desktop',
  });
  assert.ok(!envInv.script.includes('O\u2019Brien'), 'path must not be interpolated into PowerShell script');
  assert.ok(!envInv.script.includes('calc.exe'), 'path text must not appear in PowerShell script');
  assert.ok(!envInv.script.includes('Microsoft Huihui Desktop'), 'voice must not be interpolated into script');
  assert.match(envInv.script, /\$env:AURO_TTS_TEXT_PATH/);
  assert.match(envInv.script, /\$env:AURO_TTS_WAV_PATH/);
  assert.match(envInv.script, /\$env:AURO_TTS_VOICE/);
  assert.equal(envInv.env[WINDOWS_SAPI_ENV_KEYS.textPath], curlyPath);
  assert.equal(envInv.env[WINDOWS_SAPI_ENV_KEYS.voice], 'Microsoft Huihui Desktop');

  // End-to-end synthesizeViaWindowsSapi uses env vars even when tempDir contains Unicode curly quote
  const curlyTempDir = path.join(tmpRoot, 'win-tts-O\u2019Brien');
  await mkdir(curlyTempDir, { recursive: true });
  const fakeWav = pcm16ToWav(Buffer.alloc(320, 5), 24_000, 1);
  let capturedScript = '';
  let capturedEnv: NodeJS.ProcessEnv | undefined;
  const sapiRes = await synthesizeViaWindowsSapi(
    { text: '你好 Windows 语音', voice: 'Microsoft Huihui Desktop' },
    {
      tempDir: curlyTempDir,
      execFileImpl: async (_file, args, opts) => {
        const b64 = args[args.indexOf('-EncodedCommand') + 1];
        capturedScript = Buffer.from(b64, 'base64').toString('utf16le');
        capturedEnv = opts.env;
        const txtIn = opts.env[WINDOWS_SAPI_ENV_KEYS.textPath]!;
        const wavOut = opts.env[WINDOWS_SAPI_ENV_KEYS.wavPath]!;
        assert.equal(await readFile(txtIn, 'utf8'), '你好 Windows 语音');
        await writeFile(wavOut, fakeWav);
      },
    },
  );
  assert.equal(sapiRes.mimeType, 'audio/wav');
  assert.deepEqual(sapiRes.buffer, fakeWav);
  assert.ok(!capturedScript.includes('O\u2019Brien'), 'runtime PowerShell script must never interpolate tempDir');
  assert.ok(capturedEnv?.[WINDOWS_SAPI_ENV_KEYS.textPath]?.includes('O\u2019Brien'));
  assert.equal(capturedEnv?.[WINDOWS_SAPI_ENV_KEYS.voice], 'Microsoft Huihui Desktop');
});

// ── 4. P3: wiki-store removeWikiRawFile parent-dir & leaf symlink boundary guard ──

test('P3: removeWikiRawFile blocks parent-directory and leaf symlink escapes outside raw/', async () => {
  const wiki = await createWiki({ name: '符号链接防护测试' });

  // Normal file inside raw/docs can be removed
  const normalRel = await writeWikiRawFile(wiki.id, 'docs', 'legit.md', 'legit content');
  const normalAbs = path.join(wikiDir(wiki.id), normalRel);
  assert.equal(existsSync(normalAbs), true);
  await removeWikiRawFile(wiki.id, normalRel);
  assert.equal(existsSync(normalAbs), false, 'legitimate raw file should be deleted');

  // Create an outside victim directory & file
  const outsideDir = path.join(tmpRoot, 'wiki-outside-victim');
  await mkdir(outsideDir, { recursive: true });
  const victimFile = path.join(outsideDir, 'precious.md');
  await writeFile(victimFile, 'DO NOT DELETE', 'utf8');

  // Attack 1: parent directory symlink inside raw/ pointing outside raw/
  const dirLink = path.join(wikiDir(wiki.id), 'raw', 'evil-dir-link');
  await symlink(outsideDir, dirLink);
  await removeWikiRawFile(wiki.id, path.join('raw', 'evil-dir-link', 'precious.md'));
  assert.equal(existsSync(victimFile), true, 'parent-dir symlink escape must NOT delete outside file');

  // Attack 2: leaf symlink inside raw/docs pointing outside raw/
  const leafLink = path.join(wikiDir(wiki.id), 'raw', 'docs', 'escape-leaf.md');
  await symlink(victimFile, leafLink);
  await removeWikiRawFile(wiki.id, path.join('raw', 'docs', 'escape-leaf.md'));
  assert.equal(existsSync(victimFile), true, 'leaf symlink escape must NOT delete target file');
  assert.equal(existsSync(leafLink), true, 'leaf symlink escaping raw/ must be rejected');

  // Attack 3: traversal escaping raw/
  const wikiJson = path.join(wikiDir(wiki.id), 'wiki.json');
  await removeWikiRawFile(wiki.id, path.join('raw', '..', 'wiki.json'));
  assert.equal(existsSync(wikiJson), true, 'path traversal must NOT delete wiki.json');
});

// ── 5. P3: deck-store loadDeckScriptWorkspace tombstone guard ──

test('P3: loadDeckScriptWorkspace respects deletedDeckIds tombstones consistently with loadDeck', async () => {
  const deckId = 'tombstonews01';
  await mkdir(deckDir(deckId), { recursive: true });
  await saveDeckScriptWorkspace(deckId, {
    activeSessionId: 'sess-1',
    sessions: [
      {
        id: 'sess-1',
        channel: 'script',
        title: '讲稿优化',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        messages: [],
      },
    ],
    scriptRevisions: {
      'slide-1': [
        {
          revId: 'rev-1',
          createdAt: new Date().toISOString(),
          reason: '手动修改',
          source: 'manual',
          cards: {
            guidance: { headline: '核心', flow: ['A'], keyFacts: [], transition: '' },
            verbatim: { script: '测试讲稿内容' },
          },
        },
      ],
    },
  });

  const beforeDelete = await loadDeckScriptWorkspace(deckId);
  assert.equal(beforeDelete.sessions.length, 1);
  assert.ok(await getDeckScriptRevision(deckId, 'slide-1', 'rev-1'));

  // Tombstone the deck: both loadDeckScriptWorkspace and getDeckScriptRevision must return empty/null
  markDeckDeleted(deckId);
  try {
    const duringDelete = await loadDeckScriptWorkspace(deckId);
    assert.deepEqual(duringDelete, { sessions: [], scriptRevisions: {} });
    assert.equal(await getDeckScriptRevision(deckId, 'slide-1', 'rev-1'), null);
  } finally {
    clearDeckDeleted(deckId);
  }

  // After clearing tombstone, workspace loads normally again
  const afterClear = await loadDeckScriptWorkspace(deckId);
  assert.equal(afterClear.sessions.length, 1);
});

// ── 6. P3: Pacer.finish() clears this.timer = undefined ──

test('P3: Pacer.finish() clears the interval timer and sets this.timer to undefined', async () => {
  const deck: Deck = {
    id: 'pacerfinish01',
    name: 'TimerCheck.pptx',
    sourcePath: '/tmp/TimerCheck.pptx',
    model: 'test',
    updatedAt: new Date().toISOString(),
    timing: {
      talkSec: 300,
      qaSec: 0,
      reserveSec: 0,
      slides: { 1: { budgetSec: 150, locked: false }, 2: { budgetSec: 150, locked: false } },
    },
    slides: [
      { index: 1, hidden: false, title: 'S1', text: 't1', notes: '', status: 'done' },
      { index: 2, hidden: false, title: 'S2', text: 't2', notes: '', status: 'done' },
    ],
  };
  const ppt: PptState = { kind: 'show', slide: 1, total: 2, name: deck.name, path: deck.sourcePath };
  const pacer = new Pacer(() => ({ ppt, deck }));
  try {
    pacer.sync();
    if (pacer.state().phase !== 'talk') pacer.toggle();
    const internal = pacer as unknown as { timer: NodeJS.Timeout | undefined };
    assert.notEqual(internal.timer, undefined, 'active talk run must hold a timer handle');

    // advance() with qaSec === 0 invokes finish() directly
    pacer.advance();
    assert.equal(pacer.state().phase, 'done');
    assert.equal(internal.timer, undefined, 'Pacer.finish() must clear and reset this.timer to undefined');
  } finally {
    await pacer.close();
  }
});

// ── 7. P3: macOS POLL_SCRIPT cleans \t/\r/\n, NSIS cleans resources\ppt-studio, SECURITY.md covers Windows ──

test('P3: macOS POLL_SCRIPT cleans control whitespace, NSIS cleans resources\\ppt-studio, and SECURITY.md mentions Windows', async () => {
  // 1) POLL_SCRIPT defines cleanField and wraps both SHOW & EDIT presentation name/path fields
  assert.match(POLL_SCRIPT, /on cleanField\(rawText\)/);
  assert.match(POLL_SCRIPT, /\{return & linefeed, tab, return, linefeed\}/);
  assert.match(POLL_SCRIPT, /set presName to my cleanField\(name of showPres\)/);
  assert.match(POLL_SCRIPT, /set presFull to my cleanField\(full name of showPres\)/);
  assert.match(POLL_SCRIPT, /set presName to my cleanField\(name of docPres\)/);
  assert.match(POLL_SCRIPT, /set presFull to my cleanField\(full name of docPres\)/);

  // Execute the actual cleanField handler from POLL_SCRIPT via osascript on macOS
  if (process.platform === 'darwin') {
    const handlerMatch = POLL_SCRIPT.match(/on cleanField\(rawText\)[\s\S]*?end cleanField/);
    assert.ok(handlerMatch, 'must extract cleanField AppleScript handler');
    const testScript = `${handlerMatch[0]}
set s to "A" & tab & "B" & return & linefeed & "C" & linefeed & "D" & return & "E"
return my cleanField(s)`;
    const cleaned = execFileSync('osascript', ['-e', testScript], { encoding: 'utf8' }).trim();
    assert.equal(cleaned, 'A B C D E');
  }

  // 2) NSIS script removes previous resources\ppt-studio alongside resources\app on upgrade
  const importEsm = new Function('u', 'return import(u)') as (u: string) => Promise<unknown>;
  const winPkgMod = (await importEsm(pathToFileURL(path.join(REPO_ROOT, 'scripts/package-win.mjs')).href)) as {
    renderNsisScript: (opts: {
      productName: string;
      version: string;
      description: string;
      sourceDir: string;
      outputExe: string;
      installedFiles?: string[];
      installedDirs?: string[];
    }) => string;
  };
  const nsi = winPkgMod.renderNsisScript({
    productName: 'Auro',
    version: '0.1.1',
    description: 'Auro',
    sourceDir: '/tmp/Auro-win32-x64',
    outputExe: '/tmp/Auro-0.1.1-Setup-x64.exe',
    installedFiles: ['Auro.exe'],
    installedDirs: ['resources'],
  });
  assert.match(nsi, /RMDir \/r "\$INSTDIR\\resources\\app"/);
  assert.match(nsi, /RMDir \/r "\$INSTDIR\\resources\\ppt-studio"/);

  // 3) SECURITY.md documents Windows alongside macOS in both English and Chinese sections
  const secMd = await readFile(path.join(REPO_ROOT, 'SECURITY.md'), 'utf8');
  assert.match(secMd, /macOS or Windows/);
  assert.match(secMd, /macOS \/ Windows/);
});
