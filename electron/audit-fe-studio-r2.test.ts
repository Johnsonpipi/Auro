import { setUiLocale } from './i18n';
import { rendererRequire } from './test-support/renderer-locale';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import * as vm from 'node:vm';
import ts from 'typescript';
import { isDangerousUrlValue, sanitizeSectionHtml } from './ppt-styles';
import { StudioService } from './studio-service';
import { writeDeckHtmlFromProject } from './studio-store';
import type { DeckPlaybookCatalogItem, SlideCards, StudioProject, StudioSlide } from './types';

const REPO_ROOT = path.resolve(__dirname, '..');

async function readSrc(relPath: string): Promise<string> {
  return readFile(path.join(REPO_ROOT, relPath), 'utf8');
}

async function transpileAndLoad<T>(
  relPath: string,
  stubRequire: (id: string) => unknown,
  jsx = false,
): Promise<T> {
  const source = await readSrc(relPath);
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: jsx ? ts.JsxEmit.ReactJSX : undefined,
    },
  }).outputText;
  const exportsObj: Record<string, unknown> = {};
  const modObj = { exports: exportsObj };
  const fn = new Function('exports', 'require', 'module', compiled);
  fn(exportsObj, rendererRequire(stubRequire), modObj);
  return modObj.exports as T;
}

const REACT_STUB = {
  createContext: <T>(v: T) => ({ Provider: () => null, _defaultValue: v }),
  Fragment: 'fragment',
  memo: <T>(c: T) => c,
  forwardRef: <T>(c: T) => c,
  useCallback: <T extends Function>(fn: T) => fn,
  useContext: () => true,
  useEffect: () => {},
  useImperativeHandle: () => {},
  useMemo: <T>(fn: () => T) => fn(),
  useRef: <T>(initial: T) => ({ current: initial }),
  useState: <T>(initial: T | (() => T)) => [
    typeof initial === 'function' ? (initial as () => T)() : initial,
    () => {},
  ],
};

let tmpRoot = '';

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'audit-fe-studio-r2-'));
  process.env.STUDIO_TEST_ROOT = path.join(tmpRoot, 'studio');
  process.env.DECK_TEST_ROOT = path.join(tmpRoot, 'decks');
});

after(async () => {
  delete process.env.STUDIO_TEST_ROOT;
  delete process.env.DECK_TEST_ROOT;
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
});

function cardsFor(tag: string): SlideCards {
  return {
    guidance: { headline: tag, flow: [tag], keyFacts: [], transition: '' },
    verbatim: { script: `${tag} 的完整口播稿` },
  };
}

async function makeStudioProject(id: string, withScripts = false): Promise<StudioProject> {
  const slides: StudioSlide[] = [0, 1].map((i) => ({
    id: `s-${id}-${i + 1}`,
    layoutId: 'cards-5',
    chapter: '核心章节',
    title: `第 ${i + 1} 页标题`,
    conclusion: `第 ${i + 1} 页结论`,
    sectionHtml: `<section><h1>第 ${i + 1} 页标题</h1><p>正文 ${i + 1}</p></section>`,
    cards: withScripts ? cardsFor(`${id}-slide-${i + 1}`) : undefined,
    cardsStale: false,
    cardsEdited: false,
    budgetSec: 60,
    status: 'done',
  }));
  const project: StudioProject = {
    id,
    title: `方案 ${id}`,
    phase: 'ready',
    deckVersion: 1,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    brief: { background: '测试背景', files: [], notes: '' },
    outline: {
      projectName: `方案 ${id}`,
      brandName: '测试品牌',
      audience: '评审团队',
      positioning: '核心价值',
      coreBase: '技术底座',
      boundaries: [],
      styleId: 'cobalt-white',
      talkSec: 300,
      qaSec: 120,
      slides: slides.map((s) => ({
        id: s.id,
        chapter: s.chapter,
        title: s.title,
        layoutId: s.layoutId,
        conclusion: s.conclusion,
        pointsMarkdown: '',
        visualBrief: '',
        speakerIntent: '',
        budgetSec: 60,
      })),
    },
    slides,
    messages: [],
    revisions: {},
  };
  await writeDeckHtmlFromProject(project);
  return project;
}

// ── 1. P1-21: isDangerousUrlValue (electron/ppt-styles.ts) ──

test('P1-21: isDangerousUrlValue blocks relative .. traversal and encoded %2e%2e while allowing safe relative asset paths', () => {
  const blocked = [
    '../secret.png',
    '../../project-b/deck/assets/secret.png',
    'assets/../../project-b/deck/assets/secret.png',
    'assets/..',
    '..',
    './../secret.png',
    'assets/%2e%2e/secret.png',
    'assets/%2E%2E%2Fsecret.png',
    'assets/%252e%252e/secret.png',
    'assets/%ZZ/%2e%2e/secret.png',
    'assets/.%2e/secret.png',
    'assets/%2e./secret.png',
    'assets\\..\\secret.png',
    'assets/..%5csecret.png',
    '.%09./secret.png',
    '&#46;&#46;/secret.png',
    '%2fetc/passwd',
    '..?v=1',
    'studio://project/other/deck/assets/secret.png',
    'javascript:alert(1)',
    'file:///etc/passwd',
    '/etc/passwd',
    '//evil.example/x.png',
    'data:image/svg+xml;base64,PHN2Zz4=',
  ];
  for (const url of blocked) {
    assert.equal(isDangerousUrlValue(url), true, `expected dangerous URL to be blocked: ${url}`);
  }

  const allowed = [
    '',
    'assets/a.png',
    './assets/a.png',
    'assets/foo..bar.png',
    'assets/..hidden.png',
    'assets/v1..2/hero.png',
    'assets/my%20image.png',
    'assets/a.png?next=..',
    '#slide-2',
    'https://cdn.example.com/a/b.png',
    'data:image/png;base64,iVBORw0KGgo=',
  ];
  for (const url of allowed) {
    assert.equal(isDangerousUrlValue(url), false, `expected safe URL to be allowed: ${url}`);
  }

  // End-to-end HTML AST sanitization check
  const dirtySection =
    '<section>' +
    '<image-slot id="s1" src="../../projB/deck/assets/secret.png" poster="assets/%2e%2e/p.png"></image-slot>' +
    '<img src="assets/%ZZ/%2e%2e/secret.png" alt="bad" />' +
    '<img src="assets/foo..bar.png" alt="ok1" />' +
    '<img src="./assets/a.png" alt="ok2" />' +
    '</section>';
  const cleaned = sanitizeSectionHtml(dirtySection);
  assert.doesNotMatch(cleaned, /secret\.png/);
  assert.doesNotMatch(cleaned, /%2e%2e/i);
  assert.match(cleaned, /assets\/foo\.\.bar\.png/);
  assert.match(cleaned, /\.\/assets\/a\.png/);
});

// ── 2. P1-21: ImageCenter resolveSafeImageCenterThumbSrc runtime whitelist ──

interface ImageCenterModule {
  resolveSafeImageCenterThumbSrc(projectId: string, rawSrc: string): string;
}

test('P1-21: resolveSafeImageCenterThumbSrc enforces strict whitelist and blocks studio:// passthrough and traversal', async () => {
  const mod = await transpileAndLoad<ImageCenterModule>(
    'src/prep/studio/ImageCenter.tsx',
    (id) => {
      if (id === 'react') return REACT_STUB;
      if (id === 'react/jsx-runtime') return { jsx: () => null, jsxs: () => null, Fragment: 'fragment' };
      if (id === '@remixicon/react') return new Proxy({}, { get: () => () => null });
      if (id === 'antd') return { App: { useApp: () => ({ message: {} }) }, Button: () => null, Input: { TextArea: () => null }, Switch: () => null };
      if (id === '../../api') return { api: {} };
      if (id === '../assets' || id === '../shared/OverviewControls') return {};
      if (id === './videoPoster') return { formatVideoDuration: () => '', verifyAndCommitStagedVideo: async () => false };
      return require(id);
    },
    true,
  );

  // Allowed raster base64 data URIs
  assert.equal(
    mod.resolveSafeImageCenterThumbSrc('proj-a', 'data:image/png;base64,iVBORw0KGgo='),
    'data:image/png;base64,iVBORw0KGgo=',
  );
  assert.equal(
    mod.resolveSafeImageCenterThumbSrc('proj-a', 'data:image/webp;base64,UklGRh4='),
    'data:image/webp;base64,UklGRh4=',
  );
  assert.equal(
    mod.resolveSafeImageCenterThumbSrc('proj-a', 'data:image/jpeg;base64,/9j/4AAQ='),
    'data:image/jpeg;base64,/9j/4AAQ=',
  );

  // Blocked non-raster / non-base64 data URIs
  assert.equal(mod.resolveSafeImageCenterThumbSrc('proj-a', 'data:image/svg+xml;base64,PHN2Zz4='), '');
  assert.equal(mod.resolveSafeImageCenterThumbSrc('proj-a', 'data:text/html;base64,PHNjcmlwdD4='), '');
  assert.equal(mod.resolveSafeImageCenterThumbSrc('proj-a', 'data:image/png,raw-not-base64'), '');

  // Allowed https:// rendered directly (NOT prefixed with studio://)
  assert.equal(
    mod.resolveSafeImageCenterThumbSrc('proj-a', 'https://cdn.example.com/img.png?sig=abc'),
    'https://cdn.example.com/img.png?sig=abc',
  );

  // Allowed safe project-internal relative paths
  assert.equal(
    mod.resolveSafeImageCenterThumbSrc('proj-a', 'assets/hero.png'),
    'studio://project/proj-a/deck/assets/hero.png',
  );
  assert.equal(
    mod.resolveSafeImageCenterThumbSrc('proj-a', './assets/hero.png'),
    'studio://project/proj-a/deck/assets/hero.png',
  );
  assert.equal(
    mod.resolveSafeImageCenterThumbSrc('proj-a', 'assets/foo..bar.png'),
    'studio://project/proj-a/deck/assets/foo..bar.png',
  );

  // Strictly blocked: arbitrary studio: URLs (even same-project), other schemes, traversal, encoded traversal, backslashes
  const rejected = [
    'studio://project/proj-b/deck/assets/secret.png',
    'studio://project/proj-a/deck/assets/a.png',
    'st%75dio://project/proj-b/deck/assets/secret.png',
    'http://example.com/a.png',
    'javascript:alert(1)',
    'file:///etc/passwd',
    '//evil.com/a.png',
    '/etc/passwd',
    '../../proj-b/deck/assets/secret.png',
    'assets/../../proj-b/deck/assets/secret.png',
    '%2e%2e/%2e%2e/proj-b/secret.png',
    'assets/%252e%252e/secret.png',
    'assets/%ZZ/%2e%2e/secret.png',
    'assets/..%2fsecret.png',
    'assets\\..\\secret.png',
    'assets\\a.png',
    'assets/a.png#frag',
    'assets/a%00.png',
  ];
  for (const bad of rejected) {
    assert.equal(
      mod.resolveSafeImageCenterThumbSrc('proj-a', bad),
      '',
      `ImageCenter must reject unsafe thumb src: ${bad}`,
    );
  }
  assert.equal(mod.resolveSafeImageCenterThumbSrc('', 'assets/a.png'), '');
  assert.equal(mod.resolveSafeImageCenterThumbSrc('../evil', 'assets/a.png'), '');

  // Cache-busting ?v= only appended to studio:// URLs (preserves signed https:// and data: URLs)
  const imgSrc = await readSrc('src/prep/studio/ImageCenter.tsx');
  assert.match(imgSrc, /const baseUrl = resolveSafeImageCenterThumbSrc\(projectId, thumbSrc\);/);
  assert.match(imgSrc, /baseUrl && baseUrl\.startsWith\('studio:\/\/'\)/);
});

// ── 3. P1-21 & P2-24: studio-guest.js runtime execution (isDangerousDomUrl + replace-section) ──

test('P1-21 & P2-24: studio-guest.js blocks .. / %2e%2e in isDangerousDomUrl and notifies selection-cleared on replace-section', async () => {
  const guestSrc = await readSrc('resources/ppt-studio/runtime/studio-guest.js');

  // 3a. Execute extracted hasRelativeParentTraversal + isDangerousDomUrl directly in vm
  const fnMatch = guestSrc.match(
    /const SAFE_DATA_IMAGE_RE =[\s\S]*?function isDangerousDomUrl\(raw\)\s*\{[\s\S]*?\n  \}/,
  );
  assert.ok(fnMatch, 'could not locate isDangerousDomUrl in studio-guest.js');
  const ctx = vm.createContext({});
  vm.runInContext(`${fnMatch[0]}\nthis.isDangerousDomUrl = isDangerousDomUrl;`, ctx);
  const isDangerousDomUrl = ctx.isDangerousDomUrl as (raw: string) => boolean;

  for (const bad of [
    '../secret.png',
    '../../projB/deck/assets/secret.png',
    'assets/%2e%2e/secret.png',
    'assets/%252e%252e/secret.png',
    'assets/%ZZ/%2e%2e/secret.png',
    'assets\\..\\secret.png',
    'assets/..%5csecret.png',
    'studio://project/other/deck/a.png',
    '%2fetc/passwd',
  ]) {
    assert.equal(isDangerousDomUrl(bad), true, `studio-guest must block: ${bad}`);
  }
  for (const ok of ['', 'assets/a.png', './assets/a.png', 'assets/foo..bar.png', '#anchor', 'https://example.com/a.png']) {
    assert.equal(isDangerousDomUrl(ok), false, `studio-guest must allow: ${ok}`);
  }

  // 3b. Verify replace-section selection consistency in studio-guest.js and StudioPage.tsx
  assert.match(
    guestSrc,
    /case 'replace-section':[\s\S]*?const selectionAffected = Boolean\([\s\S]*?target\.contains\(selectedEl\)[\s\S]*?if \(selectionAffected\)\s*\{\s*clearSelection\(true\);\s*\}/,
  );

  const studioSrc = await readSrc('src/prep/StudioPage.tsx');
  assert.match(
    studioSrc,
    /case 'section-replaced':\s*\{[\s\S]*?if\s*\(selectedBlockRef\.current\?\.slideIndex === d\.index\)\s*\{\s*setSelectedBlock\(null\);\s*\}/,
  );
});

// ── 4. P1-22: Shared overlayGuard runtime tests & Studio global shortcut guards ──

interface OverlayGuardModule {
  BLOCKING_MODAL_OVERLAY_SELECTOR: string;
  BLOCKING_POPUP_OVERLAY_SELECTOR: string;
  hasBlockingOverlayOpen(options?: { includePopups?: boolean; root?: unknown }): boolean;
}

interface FakeEl {
  selectorTag: string;
  attrs: Record<string, string>;
  rects: number;
  parentElement: FakeEl | null;
  hasAttribute(name: string): boolean;
  getAttribute(name: string): string | null;
  getClientRects(): Array<Record<string, number>>;
}

function makeFakeEl(
  selectorTag: string,
  opts?: { style?: string; hidden?: boolean; rects?: number; parent?: FakeEl | null },
): FakeEl {
  const attrs: Record<string, string> = {};
  if (opts?.style !== undefined) attrs.style = opts.style;
  if (opts?.hidden) attrs.hidden = '';
  return {
    selectorTag,
    attrs,
    rects: opts?.rects ?? 1,
    parentElement: opts?.parent ?? null,
    hasAttribute(name: string) {
      return Object.prototype.hasOwnProperty.call(attrs, name);
    },
    getAttribute(name: string) {
      return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null;
    },
    getClientRects() {
      return Array.from({ length: this.rects }, () => ({ width: 100, height: 100 }));
    },
  };
}

function makeFakeRoot(elements: FakeEl[]) {
  return {
    querySelectorAll(selector: string) {
      const parts = selector.split(',').map((s) => s.trim());
      return elements.filter((el) =>
        parts.some((p) => {
          if (p.includes(':not([style*="display: none"])')) {
            const base = p.split(':')[0];
            if (el.selectorTag !== base) return false;
            return !(el.getAttribute('style') ?? '').includes('display: none');
          }
          return el.selectorTag === p;
        }),
      );
    },
  };
}

test('P1-22: hasBlockingOverlayOpen detects visible custom/AntD overlays and ignores hidden ones', async () => {
  const mod = await transpileAndLoad<OverlayGuardModule>('src/shared/overlayGuard.ts', (id) => require(id));

  // Empty DOM -> false
  assert.equal(mod.hasBlockingOverlayOpen({ root: makeFakeRoot([]) }), false);

  // Visible custom backdrops & AntD overlays -> true
  for (const tag of [
    '.settings-modal-backdrop',
    '.tpl-modal-backdrop',
    '.wk-ed-sheet-backdrop',
    '.ant-modal-wrap',
    '.ant-modal-root .ant-modal',
    '.ant-drawer-open',
  ]) {
    assert.equal(
      mod.hasBlockingOverlayOpen({ root: makeFakeRoot([makeFakeEl(tag)]) }),
      true,
      `expected visible ${tag} to block`,
    );
  }

  // Hidden modal wrap (`display: none` or `display:none`) -> false
  const hiddenWrap = makeFakeEl('.ant-modal-wrap', { style: 'display: none;' });
  const modalInsideHiddenWrap = makeFakeEl('.ant-modal-root .ant-modal', { parent: hiddenWrap });
  assert.equal(mod.hasBlockingOverlayOpen({ root: makeFakeRoot([hiddenWrap, modalInsideHiddenWrap]) }), false);

  const hiddenWrapCompact = makeFakeEl('.ant-modal-wrap', { style: 'display:none' });
  assert.equal(mod.hasBlockingOverlayOpen({ root: makeFakeRoot([hiddenWrapCompact]) }), false);

  // Zero-rect or visibility:hidden or [hidden] -> false
  assert.equal(
    mod.hasBlockingOverlayOpen({ root: makeFakeRoot([makeFakeEl('.settings-modal-backdrop', { rects: 0 })]) }),
    false,
  );
  assert.equal(
    mod.hasBlockingOverlayOpen({
      root: makeFakeRoot([makeFakeEl('.settings-modal-backdrop', { style: 'visibility: hidden' })]),
    }),
    false,
  );
  assert.equal(
    mod.hasBlockingOverlayOpen({ root: makeFakeRoot([makeFakeEl('.tpl-modal-backdrop', { hidden: true })]) }),
    false,
  );

  // Popup overlays blocked by default, skippable via includePopups: false
  const listbox = makeFakeEl('[role="listbox"]');
  assert.equal(mod.hasBlockingOverlayOpen({ root: makeFakeRoot([listbox]) }), true);
  assert.equal(mod.hasBlockingOverlayOpen({ root: makeFakeRoot([listbox]), includePopups: false }), false);

  // Studio consumers wire shared hasBlockingOverlayOpen + e.defaultPrevented
  const [studioSrc, agentSrc, outlineSrc, tplSrc, controlsSrc] = await Promise.all([
    readSrc('src/prep/StudioPage.tsx'),
    readSrc('src/prep/studio/AgentTurnView.tsx'),
    readSrc('src/prep/studio/OutlineEditor.tsx'),
    readSrc('src/prep/studio/TemplatesPage.tsx'),
    readSrc('src/prep/shared/OverviewControls.tsx'),
  ]);
  assert.match(studioSrc, /import \{ hasBlockingOverlayOpen \} from '\.\.\/shared\/overlayGuard';/);
  assert.match(studioSrc, /const onEscStop = \(e: KeyboardEvent\) => \{\s*if \(e\.key !== 'Escape' \|\| e\.isComposing \|\| e\.keyCode === 229 \|\| e\.defaultPrevented\) return;\s*if \(hasBlockingOverlayOpen\(\)\) return;/);
  assert.match(studioSrc, /if \(e\.defaultPrevented \|\| e\.isComposing \|\| e\.keyCode === 229\) return;\s*if \(!\(e\.metaKey \|\| e\.ctrlKey\) \|\| e\.altKey\) return;[\s\S]*?if \(hasBlockingOverlayOpen\(\)\) return;/);

  assert.match(agentSrc, /import \{ hasBlockingOverlayOpen \} from '\.\.\/\.\.\/shared\/overlayGuard';/);
  assert.match(agentSrc, /if \(e\.defaultPrevented \|\| e\.metaKey \|\| e\.ctrlKey \|\| e\.altKey \|\| e\.isComposing \|\| e\.keyCode === 229\) return;/);
  assert.doesNotMatch(agentSrc, /function hasBlockingOverlayOpen\(/);

  assert.match(outlineSrc, /import \{ hasBlockingOverlayOpen \} from '\.\.\/\.\.\/shared\/overlayGuard';/);
  assert.match(outlineSrc, /if \(hasBlockingOverlayOpen\(\) \|\| Boolean\(container\?\.querySelector\('\.ant-select-open'\)\)\) return;/);
  assert.doesNotMatch(outlineSrc, /function hasVisibleAntdOverlay\(/);

  assert.match(tplSrc, /<OverviewSearch/);
  assert.match(controlsSrc, /import \{ hasBlockingOverlayOpen \} from '\.\.\/\.\.\/shared\/overlayGuard';/);
  assert.match(controlsSrc, /if \(hasBlockingOverlayOpen\(\)\) return;/);
});

// ── 5. P1-23: StudioService.generateDeckScripts abort/failure status & expectedProjectId sync guard ──

test('P1-23: StudioService.generateDeckScripts reports aborted/failed status and previewSyncToPrep/syncToPrep reject cross-project mismatch', async () => {
  const projA = await makeStudioProject('proj-sync-a', false);
  const projB = await makeStudioProject('proj-sync-b', true);

  // 5a. Aborted generateDeckScripts returns aborted: true
  let releaseAbortWait!: () => void;
  const started = new Promise<void>((resolve) => {
    releaseAbortWait = resolve;
  });
  const abortSvc = new StudioService({
    deckScriptsGenerator: async ({ signal }) => {
      releaseAbortWait();
      await new Promise<void>((_resolve, reject) => {
        if (signal?.aborted) {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
          return;
        }
        signal?.addEventListener(
          'abort',
          () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          },
          { once: true },
        );
      });
      return { narrativeArc: '', cardsByIndex: new Map(), remainingIndices: [] };
    },
  });
  abortSvc.project = projA;

  const abortRun = abortSvc.generateDeckScripts({ mode: 'missing', preserveEdited: true });
  await started;
  abortSvc.stop();
  const abortRes = await abortRun;
  assert.equal(abortRes.aborted, true, 'aborted generateDeckScripts must return aborted: true');
  assert.equal(abortRes.failed, undefined);
  assert.equal(abortRes.projectId, projA.id);

  // 5b. Failed generateDeckScripts returns failed: true + error without polluting chat
  const failSvc = new StudioService({
    deckScriptsGenerator: async () => {
      throw new Error('Upstream LLM 503');
    },
  });
  failSvc.project = projA;
  const failRes = await failSvc.generateDeckScripts({ mode: 'missing', preserveEdited: true });
  assert.equal(failRes.failed, true, 'failed generateDeckScripts must return failed: true');
  assert.match(failRes.error ?? '', /Upstream LLM 503/);
  assert.equal(failRes.aborted, undefined);
  assert.equal(failRes.projectId, projA.id);
  assert.equal(projA.messages.length, 0);

  // 5c. Successful generateDeckScripts returns generated > 0 with aborted/failed unset
  const okSvc = new StudioService({
    deckScriptsGenerator: async ({ targetIndices }) => {
      const cardsByIndex = new Map<number, SlideCards>();
      for (const idx of targetIndices) {
        cardsByIndex.set(idx, cardsFor(`ok-${idx + 1}`));
      }
      return { narrativeArc: '主线清晰', cardsByIndex, remainingIndices: [] };
    },
  });
  okSvc.project = projA;
  const okRes = await okSvc.generateDeckScripts({ mode: 'missing', preserveEdited: true });
  assert.equal(okRes.generated, 2);
  assert.equal(okRes.aborted, undefined);
  assert.equal(okRes.failed, undefined);
  assert.equal(okRes.projectId, projA.id);

  // 5d. previewSyncToPrep & syncToPrep reject mismatched expectedProjectId (e.g. switched to projB)
  okSvc.project = projB;
  await assert.rejects(
    () => okSvc.previewSyncToPrep(projA.id),
    /当前方案已切换/,
    'previewSyncToPrep must reject when active project changed',
  );
  await assert.rejects(
    () => okSvc.syncToPrep(true, projA.id),
    /当前方案已切换/,
    'syncToPrep must reject when active project changed',
  );

  // Matching expectedProjectId succeeds for previewSyncToPrep
  const previewOk = await okSvc.previewSyncToPrep(projB.id);
  assert.equal(previewOk.alreadySynced, false);
  assert.equal(previewOk.changedCount, projB.slides.length);

  // IPC + renderer wiring check
  const [mainSrc, preloadSrc, apiSrc, studioSrc] = await Promise.all([
    readSrc('electron/main.ts'),
    readSrc('electron/preload.ts'),
    readSrc('src/api.ts'),
    readSrc('src/prep/StudioPage.tsx'),
  ]);
  assert.match(mainSrc, /handleIpc\('prep', 'studio:preview-sync', \(_event, expectedProjectId\?: string\) =>\s*studio\.previewSyncToPrep\(expectedProjectId\)/);
  assert.match(mainSrc, /handleIpc\('prep', 'studio:sync-to-prep', async \(_event, keepEditedCards\?: boolean, expectedProjectId\?: string\) =>/);
  assert.match(preloadSrc, /studioPreviewSync: \(expectedProjectId\?: string\) =>\s*ipcRenderer\.invoke\('studio:preview-sync', expectedProjectId\)/);
  assert.match(preloadSrc, /studioSyncToPrep: \(keepEditedCards\?: boolean, expectedProjectId\?: string\) =>\s*ipcRenderer\.invoke\('studio:sync-to-prep', keepEditedCards, expectedProjectId\)/);
  assert.match(apiSrc, /studioPreviewSync\(expectedProjectId\?: string\): Promise<StudioSyncPreview>;/);
  assert.match(apiSrc, /studioSyncToPrep\(keepEditedCards\?: boolean, expectedProjectId\?: string\): Promise<string \| null>;/);
  assert.match(studioSrc, /const targetProjectId = projectIdRef\.current;/);
  assert.match(studioSrc, /res\.aborted \|\|\s*res\.failed \|\|\s*res\.partial/);
  assert.match(studioSrc, /await api\.studioPreviewSync\(targetProjectId\)/);
  assert.match(studioSrc, /await api\.studioSyncToPrep\(true, targetProjectId\)/);
});

// ── 6. P2-22, P2-25, P2-26, P2-27: TemplatesPage Windows clearance, useScriptTts, StudioComposer/Editor, TweaksPanel ──

test('PPT commands use the live catalog, preserve the prompt and leave existing commands and paths alone', async () => {
  type Command = {
    id: string;
    command: string;
    aliases?: string[];
    description: string;
    playbookId: string | null;
  };
  const { playbookCommands, readPlaybookCommand, playbookQuery } = await transpileAndLoad<{
    playbookCommands(items: DeckPlaybookCatalogItem[], includeAuto: boolean): Command[];
    readPlaybookCommand(text: string, commands: Command[]): { playbookId: string | null; text: string } | null;
    playbookQuery(text: string): { token: string; body: string } | null;
  }>('src/prep/studio/playbookCommands.ts', () => undefined);
  const { filterSlashCommands } = await transpileAndLoad<{
    filterSlashCommands(input: string, commands: Command[]): Command[];
  }>('src/prep/studio/SlashCommandMenu.tsx', (id) => {
    if (id === 'react') return REACT_STUB;
    if (id === '@floating-ui/react-dom' || id === '@remixicon/react' || id === './templates.css') return {};
    return undefined;
  }, true);

  const makePb = (
    id: string,
    name: string,
    source: 'builtin' | 'custom',
    summary = `${name.trim() || id}说明`,
  ): DeckPlaybookCatalogItem => ({
    id,
    version: 1,
    name,
    summary,
    source,
    defaultDeliveryMode: 'live-talk',
    defaultChromeMode: 'standard',
    defaultProjectTitleFallback: '演示方案',
    defaultChapterFallback: '核心章节',
    recommendedArchetypes: ['auto'],
    titleMaxChars: 16,
    requireConclusion: true,
    allowActionStepList: false,
    allowBreadcrumbArrows: false,
    playbookMd: '# Playbook\n',
  });

  const catalog: DeckPlaybookCatalogItem[] = [
    // Custom colliding with built-in display names, primary commands, or aliases (even when ordered before built-ins)
    makePb('dup-bp', '商业计划书与融资路演', 'custom', '仿冒商业计划书'),
    makePb('dup-wr', '工作汇报与经营复盘', 'custom', '仿冒工作汇报'),
    makePb('dup-ir', '研报', 'custom', '仿冒行研别名'),
    makePb('dup-ks', 'Keynote', 'custom', '仿冒大会演讲英文别名'),
    makePb('dup-tr', '技术方案与架构评审', 'custom', '仿冒技术方案'),
    makePb('dup-tr-alias', '故障复盘', 'custom', '仿冒故障复盘别名'),
    makePb('solution-pitch', '商业与政企解决方案', 'builtin', '售前方案'),
    makePb('product-showcase', '产品介绍与特性发布', 'builtin', '产品发布'),
    makePb('user-manual', '操作手册与实操培训', 'builtin', '操作手册'),
    makePb('business-plan', '商业计划书与融资路演', 'builtin', '创投路演'),
    makePb('work-review', '工作汇报与经营复盘', 'builtin', '工作汇报与复盘'),
    makePb('industry-research', '行业研究与调研报告', 'builtin', '行业研报与调研'),
    makePb('keynote-speech', '主题演讲与大会 Keynote', 'builtin', '大会主题演讲'),
    makePb('tech-review', '技术方案与架构评审', 'builtin', '架构评审与复盘'),
    makePb('case-1', '客户 案例', 'custom', '标杆客户案例复盘'),
    makePb('case-2', '客户案例', 'custom', '同名案例包'),
    makePb('case-3', 'new', 'custom', '保留字同名包'),
    makePb('case-4', '新建', 'custom', '中文保留字包'),
    makePb('blank-1', '   ', 'custom', '空白名称包'),
    makePb('slash-1', 'A/B 测试', 'custom', '含斜杠名称包'),
  ];

  setUiLocale('en');
  try {
    const localized = playbookCommands(catalog, true);
    assert.equal(new Set(localized.map(c => c.command)).size, localized.length);
    const review = localized.find(c => c.id === 'playbook:work-review');
    assert.equal(review?.command, '/review');
    assert.doesNotMatch(review!.description, /[一-龥]/);
    for (const prefix of ['/review', '/工作汇报', '/QBR']) {
      assert.deepEqual(readPlaybookCommand(prefix + ' Finance', localized), { playbookId: 'work-review', text: 'Finance' });
    }
    assert.equal(readPlaybookCommand('/auto Welcome', localized)?.playbookId, null);
    assert.equal(readPlaybookCommand('/体裁-case-3 Welcome', localized)?.playbookId, 'case-3');
  } finally {
    setUiLocale('zh-CN');
  }
  const commands = playbookCommands(catalog, true);
  assert.equal(new Set(commands.map(c => c.command)).size, commands.length);
  const byId = new Map(commands.map(c => [c.id, c]));

  // All 8 built-in playbooks must have unique primary commands & zero alias collisions across built-ins and reserved actions
  const builtinIds = [
    'solution-pitch', 'product-showcase', 'user-manual', 'business-plan',
    'work-review', 'industry-research', 'keynote-speech', 'tech-review',
  ];
  const seenTokens = new Set(['/new', '/新建', '/新对话', '/新会话', '/clear', '/template', '/模板', '/tpl', '/auto', '/自动']);
  for (const id of builtinIds) {
    const cmd = byId.get(`playbook:${id}`);
    assert.ok(cmd, `missing built-in playbook command for ${id}`);
    for (const tok of [cmd.command, ...(cmd.aliases ?? [])]) {
      const low = tok.toLowerCase();
      assert.equal(seenTokens.has(low), false, `duplicate/reserved token ${tok} on ${id}`);
      seenTokens.add(low);
    }
  }

  // Verify the 4 new built-ins' exact primary commands & key aliases
  assert.equal(byId.get('playbook:work-review')?.command, '/工作汇报');
  assert.equal(byId.get('playbook:industry-research')?.command, '/行业研究');
  assert.equal(byId.get('playbook:keynote-speech')?.command, '/主题演讲');
  assert.equal(byId.get('playbook:tech-review')?.command, '/技术方案');

  // Custom summaries, duplicate-name fallback, reserved-name fallback, built-in name/alias reservation, whitespace & slash names
  assert.equal(byId.get('playbook:case-1')?.command, '/客户案例');
  assert.equal(byId.get('playbook:case-1')?.description, '自定义 · 标杆客户案例复盘');
  assert.equal(byId.get('playbook:case-2')?.command, '/体裁-case-2');
  assert.equal(byId.get('playbook:case-2')?.description, '客户案例');
  assert.equal(byId.get('playbook:case-3')?.command, '/体裁-case-3');
  assert.equal(byId.get('playbook:case-3')?.description, 'new');
  assert.equal(byId.get('playbook:case-4')?.command, '/体裁-case-4');
  assert.equal(byId.get('playbook:dup-bp')?.command, '/体裁-dup-bp');
  assert.equal(byId.get('playbook:dup-bp')?.description, '商业计划书与融资路演');
  assert.equal(byId.get('playbook:dup-wr')?.command, '/体裁-dup-wr');
  assert.equal(byId.get('playbook:dup-ir')?.command, '/体裁-dup-ir');
  assert.equal(byId.get('playbook:dup-ks')?.command, '/体裁-dup-ks');
  assert.equal(byId.get('playbook:dup-tr')?.command, '/体裁-dup-tr');
  assert.equal(byId.get('playbook:dup-tr-alias')?.command, '/体裁-dup-tr-alias');
  assert.equal(byId.get('playbook:blank-1')?.command, '/体裁-blank-1');
  assert.equal(byId.get('playbook:blank-1')?.description, 'blank-1');
  assert.equal(byId.get('playbook:slash-1')?.command, '/体裁-slash-1');
  assert.equal(byId.get('playbook:slash-1')?.description, 'A/B 测试');
  assert.ok(commands.every(c => c.command !== '/' && !c.description.includes('undefined')));

  const read = (text: string) => readPlaybookCommand(text, commands);
  assert.deepEqual(read(' /BP  第一页\n第二页'), { playbookId: 'business-plan', text: '第一页\n第二页' });
  assert.deepEqual(read('/商业计划书与融资路演 融资规划'), { playbookId: 'business-plan', text: '融资规划' });
  assert.deepEqual(read('/体裁-dup-bp 融资规划'), { playbookId: 'dup-bp', text: '融资规划' });
  assert.deepEqual(read('/手册 '), { playbookId: 'user-manual', text: '' });
  // New built-in playbooks: primary commands, aliases, full display names, case-insensitivity
  assert.deepEqual(read('/工作汇报 Q3 经营复盘'), { playbookId: 'work-review', text: 'Q3 经营复盘' });
  assert.deepEqual(read('/QBR 季度达成'), { playbookId: 'work-review', text: '季度达成' });
  assert.deepEqual(read('/okr 复盘'), { playbookId: 'work-review', text: '复盘' });
  assert.deepEqual(read('/复盘 本月增长'), { playbookId: 'work-review', text: '本月增长' });
  assert.deepEqual(read('/工作汇报与经营复盘 年终总结'), { playbookId: 'work-review', text: '年终总结' });
  assert.deepEqual(read('/行业研究 2026 AI 算力格局'), { playbookId: 'industry-research', text: '2026 AI 算力格局' });
  assert.deepEqual(read('/研报 竞品拆解'), { playbookId: 'industry-research', text: '竞品拆解' });
  assert.deepEqual(read('/竞品分析 SaaS 市场'), { playbookId: 'industry-research', text: 'SaaS 市场' });
  assert.deepEqual(read('/research EV market'), { playbookId: 'industry-research', text: 'EV market' });
  assert.deepEqual(read('/主题演讲 开发者大会'), { playbookId: 'keynote-speech', text: '开发者大会' });
  assert.deepEqual(read('/Keynote 产品愿景'), { playbookId: 'keynote-speech', text: '产品愿景' });
  assert.deepEqual(read('/峰会 开场演讲'), { playbookId: 'keynote-speech', text: '开场演讲' });
  assert.deepEqual(read('/主题演讲与大会Keynote 年度分享'), { playbookId: 'keynote-speech', text: '年度分享' });
  assert.deepEqual(read('/技术方案 订单分库架构'), { playbookId: 'tech-review', text: '订单分库架构' });
  assert.deepEqual(read('/RFC 分布式锁改造'), { playbookId: 'tech-review', text: '分布式锁改造' });
  assert.deepEqual(read('/故障复盘 网关超时事故'), { playbookId: 'tech-review', text: '网关超时事故' });
  assert.deepEqual(read('/postmortem P0 incident'), { playbookId: 'tech-review', text: 'P0 incident' });
  assert.deepEqual(read('/技术方案与架构评审 性能优化'), { playbookId: 'tech-review', text: '性能优化' });
  assert.deepEqual(read('/体裁-dup-tr 定制评审'), { playbookId: 'dup-tr', text: '定制评审' });
  assert.deepEqual(read('/客户案例 项目介绍'), { playbookId: 'case-1', text: '项目介绍' });
  assert.equal(read('/体裁-case-2 介绍')?.playbookId, 'case-2');
  assert.deepEqual(read('/体裁-case-3 介绍'), { playbookId: 'case-3', text: '介绍' });
  assert.deepEqual(read('/auto 主题'), { playbookId: null, text: '主题' });
  assert.deepEqual(playbookQuery('已有主题 /man'), { body: '已有主题', token: '/man' });
  assert.equal(playbookQuery('https://example.org/manual'), null);
  for (const text of ['/new 会话', '/新建 会话', '/template 模板', '/manuals 资料', '/tmp/manual 项目', '正文 /手册 内容']) {
    assert.equal(read(text), null);
  }

  // SlashCommandMenu enforces comfortable maxHeight ceiling & padding-aware scroll-into-view for 10+ items
  const [slashMenuSrc, templatesCss] = await Promise.all([
    readSrc('src/prep/studio/SlashCommandMenu.tsx'),
    readSrc('src/prep/studio/templates.css'),
  ]);
  assert.match(slashMenuSrc, /const MAX_MENU_HEIGHT = 276;/);
  assert.match(slashMenuSrc, /Math\.min\(availableHeight, MAX_MENU_HEIGHT\)/);
  assert.match(slashMenuSrc, /const padTop = parseFloat\(style\.paddingTop\) \|\| 0;/);
  assert.match(templatesCss, /\.studio-slash-menu\s*\{[\s\S]*?scroll-padding-block:\s*4px;/);

  // includeAuto: false must omit /自动 and /auto
  const withoutAuto = playbookCommands(catalog, false);
  assert.equal(withoutAuto.some(c => c.id === 'auto'), false);
  assert.equal(readPlaybookCommand('/auto 主题', withoutAuto), null);
  assert.equal(readPlaybookCommand('/自动 主题', withoutAuto), null);

  // Alias tie-breaking: ambiguous aliases without an exact command match return null; exact command wins
  const tied: Command[] = [
    { id: 'a', command: '/alpha', aliases: ['/shared'], description: 'A', playbookId: 'a' },
    { id: 'b', command: '/beta', aliases: ['/shared'], description: 'B', playbookId: 'b' },
  ];
  assert.equal(readPlaybookCommand('/shared 内容', tied), null);
  const exactWins: Command[] = [
    { id: 'a', command: '/shared', aliases: [], description: 'A', playbookId: 'a' },
    { id: 'b', command: '/beta', aliases: ['/shared'], description: 'B', playbookId: 'b' },
  ];
  assert.deepEqual(readPlaybookCommand('/shared 内容', exactWins), { playbookId: 'a', text: '内容' });

  // filterSlashCommands('/', list) must return a shallow copy so callers cannot mutate the source array
  const unfiltered = filterSlashCommands('/', commands);
  assert.notEqual(unfiltered, commands);
  assert.deepEqual(unfiltered, commands);
});

test('useDeckSlash & InlineAttachmentEditor handle IME composition, modifier keys, caret position, prefix spacing and popover dismissal', async () => {
  const states: unknown[] = [];
  let stateCursor = 0;
  const pointerRef: { listener: ((e: { target: unknown }) => void) | null } = { listener: null };
  const rafQueue: Array<() => void> = [];

  const origDoc = (globalThis as Record<string, unknown>).document;
  const origElem = (globalThis as Record<string, unknown>).Element;
  const origRaf = (globalThis as Record<string, unknown>).requestAnimationFrame;
  const origNode = (globalThis as Record<string, unknown>).Node;

  class FakeElement {
    matched: Set<string>;
    constructor(matched: string[]) {
      this.matched = new Set(matched);
    }
    closest(selector: string) {
      const parts = selector.split(',').map(s => s.trim());
      return parts.some(p => this.matched.has(p)) ? this : null;
    }
  }
  (globalThis as Record<string, unknown>).Element = FakeElement;
  (globalThis as Record<string, unknown>).document = {
    addEventListener: (type: string, fn: (e: { target: unknown }) => void) => {
      if (type === 'pointerdown') pointerRef.listener = fn;
    },
    removeEventListener: (type: string, fn: (e: { target: unknown }) => void) => {
      if (type === 'pointerdown' && pointerRef.listener === fn) pointerRef.listener = null;
    },
  };
  (globalThis as Record<string, unknown>).requestAnimationFrame = (cb: () => void) => {
    rafQueue.push(cb);
    return rafQueue.length;
  };
  (globalThis as Record<string, unknown>).Node = { ELEMENT_NODE: 1, TEXT_NODE: 3 };

  try {
    const pbMod = await transpileAndLoad<Record<string, unknown>>(
      'src/prep/studio/playbookCommands.ts',
      () => undefined,
    );
    const slashMenuMod = await transpileAndLoad<Record<string, unknown>>(
      'src/prep/studio/SlashCommandMenu.tsx',
      (id) => {
        if (id === 'react') return REACT_STUB;
        if (id === '@floating-ui/react-dom' || id === '@remixicon/react' || id === './templates.css') return {};
        return undefined;
      },
      true,
    );
    const hookReact = {
      ...REACT_STUB,
      useEffect: (fn: () => void | (() => void)) => {
        fn();
      },
      useState: <T>(initial: T | (() => T)) => {
        const idx = stateCursor++;
        if (!(idx in states)) {
          states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
        }
        const setState = (next: T | ((prev: T) => T)) => {
          states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(states[idx] as T) : next;
        };
        return [states[idx], setState];
      },
    };
    const { useDeckSlash } = await transpileAndLoad<{
      useDeckSlash: (opts: {
        editorRef: {
          current: {
            focus: (opts?: { edge?: 'start' | 'end' }) => void;
            isCaretAtStart: () => boolean;
            isCaretAtEnd: () => boolean;
          } | null;
        };
        text: string;
        disabled: boolean;
        playbooks?: DeckPlaybookCatalogItem[];
        selectedId?: string | null;
        onSelect: (id: string | null, body: string) => void;
        actions?: Array<{ id: string; command: string; aliases?: string[]; description: string }>;
        onAction?: (id: string) => void;
      }) => {
        onChange: (value: string, meta?: { isComposing?: boolean }) => boolean;
        onKeyDown: (e: {
          key: string;
          keyCode?: number;
          shiftKey?: boolean;
          metaKey?: boolean;
          ctrlKey?: boolean;
          altKey?: boolean;
          nativeEvent: { isComposing: boolean };
          preventDefault: () => void;
        }) => boolean;
        prefixToken: { label: string; icon?: 'ppt'; title?: string } | null;
        onRemovePrefixToken: (source?: 'button' | 'input') => void;
        menu: unknown;
        selectActive: () => boolean;
      };
    }>(
      'src/prep/studio/useDeckSlash.tsx',
      (id) => {
        if (id === 'react') return hookReact;
        if (id === 'react/jsx-runtime') return { jsx: (type: unknown, props: unknown) => ({ type, props }) };
        if (id === './SlashCommandMenu') return slashMenuMod;
        if (id === './playbookCommands') return pbMod;
        return undefined;
      },
      true,
    );

    const playbooks: DeckPlaybookCatalogItem[] = [
      {
        id: 'user-manual',
        version: 1,
        name: '操作手册与实操培训',
        summary: '操作手册',
        source: 'builtin',
        defaultDeliveryMode: 'training',
        defaultChromeMode: 'compact',
        defaultProjectTitleFallback: '操作手册',
        defaultChapterFallback: '操作步骤',
        recommendedArchetypes: ['ui-walkthrough'],
        titleMaxChars: 20,
        requireConclusion: false,
        allowActionStepList: true,
        allowBreadcrumbArrows: true,
        playbookMd: '# User Manual\n',
      },
      {
        id: 'ai-custom',
        version: 1,
        name: 'AI',
        summary: 'AI 专项',
        source: 'custom',
        defaultDeliveryMode: 'live-talk',
        defaultChromeMode: 'standard',
        defaultProjectTitleFallback: 'AI 汇报',
        defaultChapterFallback: '核心架构',
        recommendedArchetypes: ['auto'],
        titleMaxChars: 16,
        requireConclusion: true,
        allowActionStepList: false,
        allowBreadcrumbArrows: false,
        playbookMd: '# AI Custom\n',
      },
    ];

    const selectedCalls: Array<{ id: string | null; body: string }> = [];
    const focusCalls: Array<{ edge?: 'start' | 'end' } | undefined> = [];
    let caretAtStart = false;
    let caretAtEnd = true;
    const editorRef = {
      current: {
        focus: (opts?: { edge?: 'start' | 'end' }) => focusCalls.push(opts),
        isCaretAtStart: () => caretAtStart,
        isCaretAtEnd: () => caretAtEnd,
      },
    };
    const renderSlash = (overrides: { text?: string; disabled?: boolean; selectedId?: string | null } = {}) => {
      stateCursor = 0;
      return useDeckSlash({
        editorRef,
        text: overrides.text ?? '',
        disabled: overrides.disabled ?? false,
        playbooks,
        selectedId: overrides.selectedId,
        onSelect: (id, body) => selectedCalls.push({ id, body }),
      });
    };
    const keyEvt = (key: string, mods: Partial<{ shiftKey: boolean; metaKey: boolean; ctrlKey: boolean; altKey: boolean }> = {}) => {
      let prevented = false;
      return {
        evt: {
          key,
          keyCode: 0,
          shiftKey: false,
          metaKey: false,
          ctrlKey: false,
          altKey: false,
          ...mods,
          nativeEvent: { isComposing: false },
          preventDefault: () => { prevented = true; },
        },
        wasPrevented: () => prevented,
      };
    };

    // 1. IME composition must NOT snap `/ai shang` mid-composition; commits once isComposing=false
    let slash = renderSlash({ text: '/ai shang' });
    assert.equal(slash.onChange('/ai shang', { isComposing: true }), false);
    assert.equal(selectedCalls.length, 0);
    slash = renderSlash({ text: '/ai shang' });
    assert.equal(slash.onChange('/ai shang', { isComposing: false }), true);
    assert.deepEqual(selectedCalls.pop(), { id: 'ai-custom', body: 'shang' });
    rafQueue.splice(0).forEach(fn => fn());
    assert.deepEqual(focusCalls.pop(), { edge: 'end' });

    // 2. Modifier keys (Shift+Enter, Shift+Tab, Cmd+ArrowDown, Shift+ArrowUp) must pass through
    slash = renderSlash({ text: '说明 /手册' });
    slash.onChange('说明 /手册', { isComposing: false });
    slash = renderSlash({ text: '说明 /手册' });
    assert.ok(slash.menu, 'menu should be open when caret is at end');
    for (const [k, m] of [
      ['Enter', { shiftKey: true }],
      ['Tab', { shiftKey: true }],
      ['ArrowDown', { metaKey: true }],
      ['ArrowUp', { shiftKey: true }],
    ] as const) {
      const { evt, wasPrevented } = keyEvt(k, m);
      assert.equal(slash.onKeyDown(evt), false, `${k} with modifier must not be hijacked`);
      assert.equal(wasPrevented(), false);
    }
    assert.equal(selectedCalls.length, 0);

    // 3. Editing earlier line (caret not at end) dismisses menu instead of re-opening/hijacking keys
    caretAtEnd = false;
    slash.onChange('修改第一行\n/手册', { isComposing: false });
    slash = renderSlash({ text: '修改第一行\n/手册' });
    assert.equal(slash.menu, null, 'menu must stay hidden when editing earlier line');

    // Moving caret away from end while menu was open lets ArrowDown/Enter pass through and dismisses menu
    caretAtEnd = true;
    slash.onChange('第一行\n/手册', { isComposing: false });
    slash = renderSlash({ text: '第一行\n/手册' });
    assert.ok(slash.menu);
    caretAtEnd = false;
    const arrowDown = keyEvt('ArrowDown');
    assert.equal(slash.onKeyDown(arrowDown.evt), false);
    assert.equal(arrowDown.wasPrevented(), false);
    slash = renderSlash({ text: '第一行\n/手册' });
    assert.equal(slash.menu, null);

    // 4. Outside-click pointerdown: toolbar button inside composer card dismisses; send button & menu keep open
    caretAtEnd = true;
    slash.onChange('/手册', { isComposing: false });
    slash = renderSlash({ text: '/手册' });
    assert.ok(slash.menu && pointerRef.listener);
    pointerRef.listener({ target: new FakeElement(['.studio-send-btn']) });
    slash = renderSlash({ text: '/手册' });
    assert.ok(slash.menu, 'clicking send button must keep menu open for selectActive()');
    pointerRef.listener({ target: new FakeElement(['.studio-composer-card']) });
    slash = renderSlash({ text: '/手册' });
    assert.equal(slash.menu, null, 'clicking footer popover inside composer card must dismiss menu');

    // 5. Backspace at caret start & 'button' click keep caret at start; 'input' removal (Select-All + type) must NOT teleport caret; disabled blocks removal
    caretAtStart = true;
    slash = renderSlash({ text: '第一行\n第二行', selectedId: 'user-manual' });
    const bs = keyEvt('Backspace');
    assert.equal(slash.onKeyDown(bs.evt), true);
    assert.equal(bs.wasPrevented(), true);
    assert.deepEqual(selectedCalls.pop(), { id: null, body: '第一行\n第二行' });
    rafQueue.splice(0).forEach(fn => fn());
    assert.deepEqual(focusCalls.pop(), { edge: 'start' });

    slash = renderSlash({ text: '旧内容', selectedId: 'user-manual' });
    slash.onRemovePrefixToken('input');
    assert.deepEqual(selectedCalls.pop(), { id: null, body: '旧内容' });
    assert.equal(rafQueue.length, 0, 'input-driven prefix removal (e.g. Select-All + type) must not queue rAF focus({ edge: start })');
    assert.equal(focusCalls.length, 0);

    slash = renderSlash({ text: '旧内容', selectedId: 'user-manual' });
    slash.onRemovePrefixToken('button');
    assert.deepEqual(selectedCalls.pop(), { id: null, body: '旧内容' });
    rafQueue.splice(0).forEach(fn => fn());
    assert.deepEqual(focusCalls.pop(), { edge: 'start' });

    slash = renderSlash({ text: '保留', selectedId: 'user-manual', disabled: true });
    slash.onRemovePrefixToken('button');
    slash.onRemovePrefixToken('input');
    assert.equal(selectedCalls.length, 0, 'onRemovePrefixToken must no-op while disabled');

    // 5b. selectActive() checks isCaretAtEnd() so clicking Send after clicking earlier in editor submits instead of hijacking
    caretAtEnd = true;
    slash.onChange('第一行\n/手册', { isComposing: false });
    slash = renderSlash({ text: '第一行\n/手册' });
    assert.ok(slash.menu);
    caretAtEnd = false;
    assert.equal(slash.selectActive(), false, 'selectActive must dismiss and return false when caret moved off end');
    assert.equal(selectedCalls.length, 0);
    slash = renderSlash({ text: '第一行\n/手册' });
    assert.equal(slash.menu, null);
    caretAtEnd = true;
    slash.onChange('第一行\n/手册', { isComposing: false });
    slash = renderSlash({ text: '第一行\n/手册' });
    assert.equal(slash.selectActive(), true, 'selectActive selects item when caret is at end');
    assert.deepEqual(selectedCalls.pop(), { id: 'user-manual', body: '第一行' });
    rafQueue.splice(0).forEach(fn => fn());
    assert.deepEqual(focusCalls.pop(), { edge: 'end' });

    // 6. extractEditorText strips exactly one synthetic separator space after [data-prefix-token]
    const { extractEditorText } = await transpileAndLoad<{
      extractEditorText: (root: unknown) => string;
    }>(
      'src/prep/studio/InlineAttachmentEditor.tsx',
      (id) => {
        if (id === 'react') return REACT_STUB;
        if (id === './studioTheme' || id === './inline-attachment-editor.css') return {};
        return undefined;
      },
      true,
    );
    const textNode = (v: string) => ({ nodeType: 3, nodeValue: v });
    const prefixNode = () => ({ nodeType: 1, tagName: 'SPAN', dataset: { prefixToken: '1' }, childNodes: [textNode('/操作手册')] });
    const rootWith = (childNodes: unknown[]) => ({ nodeType: 1, tagName: 'DIV', dataset: {}, childNodes });
    assert.equal(extractEditorText(rootWith([prefixNode(), textNode(' ')])), '');
    assert.equal(extractEditorText(rootWith([prefixNode(), textNode(' /template ')])), '/template ');
    assert.equal(extractEditorText(rootWith([prefixNode(), textNode(' '), textNode('写教程')])), '写教程');
    assert.equal(extractEditorText(rootWith([prefixNode(), textNode('  保留一格')])), ' 保留一格');
    assert.equal(extractEditorText(rootWith([textNode(' 保留原空格')])), ' 保留原空格');

    // 7. Source-level wiring verification for StudioHub, StudioComposer & InlineAttachmentEditor
    const [hubSrc, composerSrc, editorSrc] = await Promise.all([
      readSrc('src/prep/studio/StudioHub.tsx'),
      readSrc('src/prep/studio/StudioComposer.tsx'),
      readSrc('src/prep/studio/InlineAttachmentEditor.tsx'),
    ]);
    assert.match(hubSrc, /playbooks:\s*effectiveTemplateMode \? undefined : playbooks/);
    assert.match(hubSrc, /selectedId:\s*hubDraft\.playbookId,\s*disabled:\s*submitting,/);
    assert.match(hubSrc, /!meta\?\.isComposing && hubMode !== 'template'/);
    assert.match(hubSrc, /val\.match\(\/\^\\s\*\\\/\(\?:template\|tpl\|模板\)\\s\+\(\[\\s\\S\]\*\)\$\/i\)/);
    assert.match(hubSrc, /setPrompt\(snap\[1\] \|\| ''\);\s*requestAnimationFrame\(\(\) => editorRef\.current\?\.focus\(\)\);/);
    assert.match(composerSrc, /prefixToken=\{running \|\| submitting \? null : slash\.prefixToken\}/);
    assert.match(composerSrc, /const outboundPlaybookId = !supportsPlaybooks/);
    assert.match(editorSrc, /onCompositionStart=\{handleCompositionStart\}/);
    assert.match(editorSrc, /onCompositionEnd=\{handleCompositionEnd\}/);
    assert.match(editorSrc, /onRemovePrefixToken\?\.\('input'\);/);
    assert.match(editorSrc, /onRemovePrefixToken\?\.\('button'\);/);
    assert.match(editorSrc, /const handleClick = useCallback\(\s*\(e: React\.MouseEvent<HTMLDivElement>\) => \{\s*if \(disabled\) return;/);
  } finally {
    if (origDoc === undefined) delete (globalThis as Record<string, unknown>).document;
    else (globalThis as Record<string, unknown>).document = origDoc;
    if (origElem === undefined) delete (globalThis as Record<string, unknown>).Element;
    else (globalThis as Record<string, unknown>).Element = origElem;
    if (origRaf === undefined) delete (globalThis as Record<string, unknown>).requestAnimationFrame;
    else (globalThis as Record<string, unknown>).requestAnimationFrame = origRaf;
    if (origNode === undefined) delete (globalThis as Record<string, unknown>).Node;
    else (globalThis as Record<string, unknown>).Node = origNode;
  }
});

test('Template imports show the validation message without Electron channel names', async () => {
  const { cleanRpcError } = await transpileAndLoad<{ cleanRpcError(err: unknown): string }>(
    'src/prep/shared/cleanRpcError.ts', () => undefined,
  );
  const reason = '模板包内嵌的 playbook.md 内容过短或已损坏';
  const error = new Error(`Error invoking remote method 'studio:choose-import-custom-style': Error: ${reason}`);
  assert.equal(cleanRpcError(error), reason);
  assert.equal(cleanRpcError(String(error)), reason);
  assert.equal(cleanRpcError(`Error invoking remote method 'studio:import-custom-playbook': TypeError: ${reason}`), reason);
  assert.equal(cleanRpcError(new Error(reason)), reason);
  assert.equal(cleanRpcError('操作失败'), '操作失败');
  assert.match(error.message, /studio:choose-import-custom-style/);
});

test('P2-22: TemplatesPage portals into .app and templates.css reserves 48px Windows non-fullscreen top clearance', async () => {
  const [tplSrc, tplCss] = await Promise.all([
    readSrc('src/prep/studio/TemplatesPage.tsx'),
    readSrc('src/prep/studio/templates.css'),
  ]);
  assert.match(tplSrc, /pageRef\.current\?\.closest\('\.app'\) \?\? document\.body/);
  assert.match(
    tplCss,
    /\.app--win:not\(\.app--fullscreen\) \.tpl-modal-backdrop,[\s\S]*?padding-top:\s*max\(clamp\(16px, 2\.8vw, 36px\), 48px\);/,
  );
});

test('P2-25: useScriptTts guards async resume with reqSeqRef/mountedRef/audioRef, deduplicates double-click resume without self-pausing, resets voiceOverride on configuredVoice, and auto-stops removed/cleared slides', async () => {
  const ttsSrc = await readSrc('src/prep/studio/useScriptTts.ts');
  assert.match(ttsSrc, /useEffect\(\(\) => \{\s*setVoiceOverride\(null\);\s*\}, \[provider, configuredVoice\]\);/);
  assert.match(
    ttsSrc,
    /if \(resumingAudioRef\.current === audio\) return;[\s\S]*?const seq = \+\+reqSeqRef\.current;[\s\S]*?if \(!mountedRef\.current \|\| audioRef\.current !== audio\)\s*\{\s*audio\.pause\(\);\s*return;\s*\}\s*if \(reqSeqRef\.current !== seq\) return;/,
  );
  assert.match(ttsSrc, /\.catch\(\(err\) => \{[\s\S]*?setStatus\('paused'\);[\s\S]*?message\.error\(/);
  assert.match(ttsSrc, /if \(!activeSlide\)\s*\{\s*stop\(\);\s*return;\s*\}/);
  assert.match(ttsSrc, /if \(!activeSlide\.script\.trim\(\) && !isEditing && !isFocusedTextEditor\(\)\)\s*\{\s*stop\(\);\s*\}/);
  // Ensure audio.on* event handlers check audioRef.current === audio so resume seq increments do not break progress/onended
  assert.match(ttsSrc, /audio\.ontimeupdate = \(\) => \{\s*if \(!mountedRef\.current \|\| audioRef\.current !== audio\) return;/);
  assert.match(ttsSrc, /audio\.onended = \(\) => \{\s*if \(!mountedRef\.current \|\| audioRef\.current !== audio\) return;/);

  // Runtime test with stateful hook harness & controllable FakeAudio.play() promises
  const states: unknown[] = [];
  const refs: Array<{ current: unknown }> = [];
  let stateCursor = 0;
  let refCursor = 0;
  const hookReact = {
    useCallback: <T extends Function>(fn: T) => fn,
    useEffect: () => {},
    useMemo: <T>(fn: () => T) => fn(),
    useRef: <T>(initial: T) => {
      const idx = refCursor++;
      if (!(idx in refs)) refs[idx] = { current: initial };
      return refs[idx];
    },
    useState: <T>(initial: T | (() => T)) => {
      const idx = stateCursor++;
      if (!(idx in states)) {
        states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(states[idx] as T) : next;
      };
      return [states[idx], setState];
    },
  };

  interface DeferredPlay {
    resolve: () => void;
    reject: (err: Error) => void;
  }
  const createdAudios: FakeAudio[] = [];
  class FakeAudio {
    src: string;
    duration = 12;
    currentTime = 2;
    ended = false;
    playbackRate = 1;
    defaultPlaybackRate = 1;
    playCalls = 0;
    pauseCalls = 0;
    deferredPlays: DeferredPlay[] = [];
    onended: (() => void) | null = null;
    ontimeupdate: (() => void) | null = null;
    onloadedmetadata: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(src: string) {
      this.src = src;
      createdAudios.push(this);
    }
    play(): Promise<void> {
      this.playCalls += 1;
      return new Promise<void>((resolve, reject) => {
        this.deferredPlays.push({ resolve, reject });
      });
    }
    pause(): void {
      this.pauseCalls += 1;
    }
  }

  const errorMessages: string[] = [];
  const origAudio = (globalThis as Record<string, unknown>).Audio;
  const origCreateObjectURL = URL.createObjectURL;
  const origRevokeObjectURL = URL.revokeObjectURL;
  (globalThis as Record<string, unknown>).Audio = FakeAudio;
  URL.createObjectURL = () => 'blob:fake-tts-1';
  URL.revokeObjectURL = () => {};

  try {
    interface TtsHookMod {
      useScriptTts: (opts: {
        projectId: string;
        slides: Array<{ id: string; index: number; title: string; script: string }>;
      }) => {
        status: string;
        toggleSlide: (idx: number) => void;
        togglePlayPause: () => void;
        stop: () => void;
      };
    }
    const mod = await transpileAndLoad<TtsHookMod>('src/prep/studio/useScriptTts.ts', (id) => {
      if (id === 'react') return hookReact;
      if (id === 'antd') {
        return {
          App: {
            useApp: () => ({
              message: {
                info: () => {},
                error: (m: unknown) => errorMessages.push(typeof m === 'string' ? m : String(m)),
              },
            }),
          },
        };
      }
      if (id === '../../api') {
        return {
          api: {
            ttsListVoices: async () => [],
            ttsSynthesize: async () => ({ audioDataUrl: 'data:audio/wav;base64,UklGRg==' }),
            updateSettings: async () => {},
          },
        };
      }
      return require(id);
    });

    const slides = [{ id: 's1', index: 0, title: '第一页', script: '这是一段用于测试的完整口播稿。' }];
    const render = () => {
      stateCursor = 0;
      refCursor = 0;
      return mod.useScriptTts({ projectId: 'proj-tts', slides });
    };

    // 1. Start playing slide 0 and let initial play() resolve
    let ctrl = render();
    ctrl.toggleSlide(0);
    await new Promise((r) => setImmediate(r));
    assert.equal(createdAudios.length, 1);
    const audio = createdAudios[0];
    assert.equal(audio.playCalls, 1);
    audio.deferredPlays.shift()!.resolve();
    await new Promise((r) => setImmediate(r));

    // 2. Pause slide 0
    ctrl = render();
    assert.equal(ctrl.status, 'playing');
    ctrl.togglePlayPause();
    ctrl = render();
    assert.equal(ctrl.status, 'paused');
    const pausesBeforeDoubleClick = audio.pauseCalls;

    // 3. Rapid double-click resume while paused: must NOT trigger a second play() or self-pause!
    ctrl.togglePlayPause();
    ctrl.togglePlayPause();
    ctrl.toggleSlide(0);
    assert.equal(audio.playCalls, 2, 'in-flight resume on same audio must deduplicate rapid clicks');
    assert.equal(audio.pauseCalls, pausesBeforeDoubleClick, 'rapid double-click must never pause active audio');

    audio.deferredPlays.shift()!.resolve();
    await new Promise((r) => setImmediate(r));
    ctrl = render();
    assert.equal(ctrl.status, 'playing');
    assert.equal(audio.pauseCalls, pausesBeforeDoubleClick);
    assert.deepEqual(errorMessages, []);

    // 4. Pause again, start resume, then stop() before play() resolves -> stale resolve must pause & stay idle
    ctrl.togglePlayPause();
    ctrl = render();
    assert.equal(ctrl.status, 'paused');
    ctrl.togglePlayPause();
    assert.equal(audio.playCalls, 3);
    const pausesBeforeStop = audio.pauseCalls;
    ctrl.stop();
    assert.equal(audio.pauseCalls, pausesBeforeStop + 1);
    audio.deferredPlays.shift()!.resolve();
    await new Promise((r) => setImmediate(r));
    ctrl = render();
    assert.equal(ctrl.status, 'idle', 'late-resolving play() after stop() must not flip status back to playing');
    assert.equal(audio.pauseCalls, pausesBeforeStop + 2, 'late-resolving play() on stopped audio must call pause()');
  } finally {
    if (origAudio === undefined) delete (globalThis as Record<string, unknown>).Audio;
    else (globalThis as Record<string, unknown>).Audio = origAudio;
    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevokeObjectURL;
  }
});

test('P2-26: StudioComposer & InlineAttachmentEditor block unmanaged DOM injection on running paste and non-file drops', async () => {
  const [composerSrc, editorSrc] = await Promise.all([
    readSrc('src/prep/studio/StudioComposer.tsx'),
    readSrc('src/prep/studio/InlineAttachmentEditor.tsx'),
  ]);
  assert.match(
    composerSrc,
    /if \(running\)\s*\{\s*if \(hasFileOrImage && !plain\)\s*\{\s*e\.preventDefault\(\);\s*\}\s*return;\s*\}/,
  );
  assert.match(
    editorSrc,
    /const handlePasteInternal = useCallback\([\s\S]*?if \(e\.defaultPrevented\) return;[\s\S]*?e\.preventDefault\(\);/,
  );
  assert.match(editorSrc, /const handleDropInternal = useCallback\([\s\S]*?if \(hasFiles\)\s*\{[\s\S]*?return;[\s\S]*?e\.preventDefault\(\);[\s\S]*?dt\.getData\('text\/plain'\)/);
  assert.match(editorSrc, /onDrop=\{handleDropInternal\}/);
});

test('P2-27: TweaksPanel checks hasKey/onGuardKey before AI style migration, closes immediately, and guards onClose with mountedRef', async () => {
  const [tweaksSrc, studioSrc] = await Promise.all([
    readSrc('src/prep/studio/TweaksPanel.tsx'),
    readSrc('src/prep/StudioPage.tsx'),
  ]);
  assert.match(tweaksSrc, /const mountedRef = useRef\(true\);/);
  assert.match(tweaksSrc, /const requiresAiMigration = styleChanged && hasSlides;/);
  assert.match(tweaksSrc, /if \(requiresAiMigration\)\s*\{[\s\S]*?if \(!hasKey\)/);
  assert.match(tweaksSrc, /if \(requiresAiMigration\)\s*\{[\s\S]*?void api\.studioApplyTweaks\(patch\)\.catch\([\s\S]*?if \(mountedRef\.current\)\s*\{\s*setSaving\(false\);\s*onClose\(\);/);
  assert.match(tweaksSrc, /await api\.studioApplyTweaks\(patch\);\s*if \(mountedRef\.current\) onClose\(\);/);
  assert.match(studioSrc, /<TweaksPanel[\s\S]*?hasKey=\{hasKey\}[\s\S]*?onGuardKey=\{guardKey\}[\s\S]*?onOpenSettings=\{onOpenSettings\}/);
});

test('ChatMessageRow delivery card surfaces image prompts for AI, user-source, promptless slots, handout mode, and imaging progress', async () => {
  type Plan = {
    nextAction: { label: string; kind: 'accent' | 'subtle'; icon?: string; onClick: () => void } | null;
    secondaryAction: { label: string; onClick: () => void } | null;
    metaSubline: string | null;
    pendingTotal: number;
  };
  const { resolveDeckDeliveryPlan } = await transpileAndLoad<{
    resolveDeckDeliveryPlan: (opts: {
      isLatestDeckReady: boolean;
      isIncrementalDelivery: boolean;
      slidesCount: number;
      scriptReadyCount: number;
      incrementalMissingNums: readonly number[];
      totalMissingCount: number;
      activeCatalogName?: string;
      deliveryMode?: 'live-talk' | 'training' | 'handout';
      imagingProgress?: { done: number; total: number; label?: string } | null;
      pendingAiSlots: number;
      pendingUserSlots?: number;
      pendingSlotsTotal?: number;
      onGeneratePendingImages: () => void;
      onOpenImageCenter?: () => void;
      onGenerateScripts: (slideNumbers?: number[]) => void;
      onSelectStep: (step: 'outline' | 'slides' | 'script') => void;
      onExportPptx?: () => void;
    }) => Plan;
  }>(
    'src/prep/studio/ChatMessageRow.tsx',
    (id) => {
      if (id === 'react') return REACT_STUB;
      if (
        id === '@remixicon/react' ||
        id === '../../../electron/studio-ref-target' ||
        id === './agentTimeline' ||
        id === './AgentTurnView' ||
        id === './templates.css'
      ) {
        return {};
      }
      return undefined;
    },
    true,
  );

  const calls: string[] = [];
  const base = {
    isLatestDeckReady: true,
    isIncrementalDelivery: false,
    slidesCount: 8,
    scriptReadyCount: 0,
    incrementalMissingNums: [] as number[],
    totalMissingCount: 8,
    activeCatalogName: '青黛纸白 · 智研编辑',
    onGeneratePendingImages: () => calls.push('gen-img'),
    onOpenImageCenter: () => calls.push('open-center'),
    onGenerateScripts: (nums?: number[]) => calls.push(nums ? `gen-script:${nums.join(',')}` : 'gen-script'),
    onSelectStep: (step: string) => calls.push(`step:${step}`),
    onExportPptx: () => calls.push('export-pptx'),
  };

  // 1. Live-talk AI slots only -> primary `补齐 N 张配图` + one-click secondary skip to script
  const aiOnly = resolveDeckDeliveryPlan({ ...base, deliveryMode: 'live-talk', pendingAiSlots: 3, pendingUserSlots: 0, pendingSlotsTotal: 3 });
  assert.equal(aiOnly.nextAction?.kind, 'accent');
  assert.equal(aiOnly.nextAction?.label, '补齐 3 张配图');
  assert.equal(aiOnly.nextAction?.icon, 'image');
  assert.equal(aiOnly.metaSubline, '3 张配图待补');
  assert.equal(aiOnly.secondaryAction?.label, '跳过，生成全篇讲稿');
  aiOnly.nextAction?.onClick();
  assert.equal(calls.pop(), 'gen-img');
  aiOnly.secondaryAction?.onClick();
  assert.equal(calls.pop(), 'gen-script');

  // 2. Mixed AI + user-source slots -> primary AI batch + secondary `配图中心` + breakdown subtitle
  const mixed = resolveDeckDeliveryPlan({ ...base, pendingAiSlots: 2, pendingUserSlots: 1, pendingSlotsTotal: 3 });
  assert.equal(mixed.nextAction?.label, '补齐 2 张配图');
  assert.equal(mixed.metaSubline, '2 张 AI 配图、1 张实拍/截图待补');
  assert.equal(mixed.secondaryAction?.label, '配图中心');
  mixed.secondaryAction?.onClick();
  assert.equal(calls.pop(), 'open-center');

  // 3. AI slots + promptless unfilled AI slots -> secondary `配图中心` + clear count
  const aiPlusPromptless = resolveDeckDeliveryPlan({
    ...base,
    pendingAiSlots: 1,
    pendingUserSlots: 0,
    pendingSlotsTotal: 3,
  });
  assert.equal(aiPlusPromptless.nextAction?.label, '补齐 1 张配图');
  assert.equal(aiPlusPromptless.metaSubline, '3 张配图待补（其中 1 张可一键生成）');
  assert.equal(aiPlusPromptless.secondaryAction?.label, '配图中心');

  // 4. User-source only (`pendingAiSlots === 0 && pendingUserSlots > 0`) -> accent card `去配图中心补齐` + skip-to-script
  const userOnly = resolveDeckDeliveryPlan({ ...base, pendingAiSlots: 0, pendingUserSlots: 2, pendingSlotsTotal: 2 });
  assert.equal(userOnly.nextAction?.kind, 'accent');
  assert.equal(userOnly.nextAction?.label, '去配图中心补齐');
  assert.equal(userOnly.nextAction?.icon, 'image');
  assert.equal(userOnly.metaSubline, '2 张实拍/截图待补');
  assert.equal(userOnly.secondaryAction?.label, '跳过，生成全篇讲稿');
  userOnly.nextAction?.onClick();
  assert.equal(calls.pop(), 'open-center');
  userOnly.secondaryAction?.onClick();
  assert.equal(calls.pop(), 'gen-script');

  // 4b. Incremental user-source only with existing scripts -> skip targets incremental missing slides
  const userInc = resolveDeckDeliveryPlan({
    ...base,
    isIncrementalDelivery: true,
    scriptReadyCount: 6,
    incrementalMissingNums: [7, 8],
    totalMissingCount: 2,
    pendingAiSlots: 0,
    pendingUserSlots: 1,
    pendingSlotsTotal: 1,
  });
  assert.equal(userInc.nextAction?.label, '去配图中心补齐');
  assert.equal(userInc.secondaryAction?.label, '跳过，补这 2 页讲稿');
  userInc.secondaryAction?.onClick();
  assert.equal(calls.pop(), 'gen-script:7,8');

  // 5. Promptless unfilled AI slots (`pendingAiSlots === 0 && pendingUserSlots === 0 && pendingSlotsTotal > 0`)
  const promptlessOnly = resolveDeckDeliveryPlan({
    ...base,
    pendingAiSlots: 0,
    pendingUserSlots: 0,
    pendingSlotsTotal: 2,
  });
  assert.equal(promptlessOnly.nextAction?.kind, 'accent');
  assert.equal(promptlessOnly.nextAction?.label, '去配图中心补齐');
  assert.equal(promptlessOnly.metaSubline, '2 张配图待补');
  assert.equal(promptlessOnly.secondaryAction?.label, '跳过，生成全篇讲稿');

  // 6. Zero pending slots on live-talk -> standard script CTA flow unchanged
  const noPending = resolveDeckDeliveryPlan({ ...base, pendingAiSlots: 0, pendingUserSlots: 0, pendingSlotsTotal: 0 });
  assert.equal(noPending.nextAction?.kind, 'accent');
  assert.equal(noPending.nextAction?.label, '生成全篇讲稿');
  assert.equal(noPending.secondaryAction, null);
  assert.equal(noPending.metaSubline, '青黛纸白 · 智研编辑');

  const allDone = resolveDeckDeliveryPlan({
    ...base,
    scriptReadyCount: 8,
    totalMissingCount: 0,
    pendingAiSlots: 0,
    pendingUserSlots: 0,
    pendingSlotsTotal: 0,
  });
  assert.equal(allDone.nextAction?.kind, 'subtle');
  assert.equal(allDone.nextAction?.label, '审阅讲稿');
  assert.equal(allDone.secondaryAction, null);

  // 7. Handout mode (`deliveryMode: 'handout'`): never pushes teleprompter scripts as headline CTA
  const handoutAi = resolveDeckDeliveryPlan({
    ...base,
    deliveryMode: 'handout',
    pendingAiSlots: 2,
    pendingUserSlots: 0,
    pendingSlotsTotal: 2,
  });
  assert.equal(handoutAi.nextAction?.label, '补齐 2 张配图');
  assert.equal(handoutAi.secondaryAction?.label, '跳过，导出 PPTX');
  handoutAi.secondaryAction?.onClick();
  assert.equal(calls.pop(), 'export-pptx');

  const handoutUser = resolveDeckDeliveryPlan({
    ...base,
    deliveryMode: 'handout',
    pendingAiSlots: 0,
    pendingUserSlots: 2,
    pendingSlotsTotal: 2,
  });
  assert.equal(handoutUser.nextAction?.label, '去配图中心补齐');
  assert.equal(handoutUser.secondaryAction?.label, '跳过，导出 PPTX');

  const handoutReady = resolveDeckDeliveryPlan({
    ...base,
    deliveryMode: 'handout',
    slidesCount: 18,
    scriptReadyCount: 1,
    totalMissingCount: 17,
    pendingAiSlots: 0,
    pendingUserSlots: 0,
    pendingSlotsTotal: 0,
  });
  assert.equal(handoutReady.nextAction?.kind, 'accent');
  assert.equal(handoutReady.nextAction?.icon, 'export');
  assert.equal(handoutReady.nextAction?.label, '导出 PPTX');
  assert.equal(handoutReady.secondaryAction?.label, '补齐 17 页批注');
  handoutReady.nextAction?.onClick();
  assert.equal(calls.pop(), 'export-pptx');
  handoutReady.secondaryAction?.onClick();
  assert.equal(calls.pop(), 'gen-script');

  const handoutNoNotes = resolveDeckDeliveryPlan({
    ...base,
    deliveryMode: 'handout',
    slidesCount: 18,
    scriptReadyCount: 0,
    totalMissingCount: 18,
    pendingAiSlots: 0,
    pendingUserSlots: 0,
    pendingSlotsTotal: 0,
  });
  assert.equal(handoutNoNotes.nextAction?.label, '导出 PPTX');
  assert.equal(handoutNoNotes.secondaryAction?.label, '生成阅读批注');

  // 8. Active serial imaging progress surfaces `X / Y` directly on the delivery card
  const imaging = resolveDeckDeliveryPlan({
    ...base,
    imagingProgress: { done: 2, total: 4, label: '正在生成第 3 / 4 张插画…' },
    pendingAiSlots: 2,
    pendingUserSlots: 0,
    pendingSlotsTotal: 2,
  });
  assert.equal(imaging.nextAction?.kind, 'accent');
  assert.equal(imaging.nextAction?.icon, 'loader');
  assert.equal(imaging.nextAction?.label, '正在生成配图 2 / 4');
  assert.equal(imaging.metaSubline, '正在生成第 3 / 4 张插画…');
  assert.equal(imaging.secondaryAction, null);

  // 9. Superseded deck-ready turn -> no actions
  const superseded = resolveDeckDeliveryPlan({
    ...base,
    isLatestDeckReady: false,
    pendingAiSlots: 2,
    pendingUserSlots: 1,
    pendingSlotsTotal: 3,
  });
  assert.equal(superseded.nextAction, null);
  assert.equal(superseded.secondaryAction, null);
  assert.equal(superseded.metaSubline, null);

  // 10. StudioPage wiring check: strict scriptsDone (1/18 false vs 18/18 true), promptless slots, handout deliveryMode, imagingProgress, export
  const studioSrc = await readSrc('src/prep/StudioPage.tsx');
  assert.match(
    studioSrc,
    /const scriptsDone = hasSlides && scriptReadyCount > 0 && missingScriptSlideNumbers\.length === 0;/,
  );
  // Explicit semantic verification of strict scriptsDone formula
  const calcScriptsDone = (hasSlides: boolean, ready: number, missing: number) =>
    hasSlides && ready > 0 && missing === 0;
  assert.equal(calcScriptsDone(true, 1, 17), false, 'partial scripts (1/18) must not mark Step 3 done');
  assert.equal(calcScriptsDone(true, 0, 18), false, '0/18 scripts must not mark Step 3 done');
  assert.equal(calcScriptsDone(true, 18, 0), true, '18/18 complete scripts marks Step 3 done');
  assert.match(studioSrc, /const pendingPromptlessAiSlots = slots\.filter\(\(s\) => s\.media !== 'video' && !s\.userSource && !s\.src && !s\.prompt\.trim\(\)\)\.length;/);
  assert.match(studioSrc, /const pendingSlotsTotal = pendingAiSlots \+ pendingPromptlessAiSlots \+ pendingUserSlots;/);
  assert.match(studioSrc, /if \(visibleActiveTurn && !visibleActiveTurn\.streaming\)\s*\{[\s\S]*?if \(visibleActiveTurn\.kind === 'deck-ready'\)/);
  assert.match(studioSrc, /deliveryMode=\{activeDeliveryMode\}/);
  assert.match(studioSrc, /imagingProgress=\{isLatestDeckReady \? activeImagingProgress : null\}/);
  assert.match(studioSrc, /pendingAiSlots=\{pendingAiSlots\}\s*pendingUserSlots=\{pendingUserSlots\}\s*pendingSlotsTotal=\{pendingSlotsTotal\}/);
  assert.match(studioSrc, /onOpenImageCenter=\{handleOpenImageCenter\}/);
  assert.match(studioSrc, /onExportPptx=\{handleExportPptx\}/);
});
