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
import type { SlideCards, StudioProject, StudioSlide } from './types';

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
  fn(exportsObj, stubRequire, modObj);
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
