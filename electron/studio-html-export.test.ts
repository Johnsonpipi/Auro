import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import * as vm from 'node:vm';
import JSZip from 'jszip';
import { parse as parseHtml, type DefaultTreeAdapterTypes } from 'parse5';
import {
  isDangerousInlineCssStyle,
  sanitizeStyleSheetCss,
  SVG_CSS_SANITIZE_OPTIONS,
} from './css-sanitize';
import {
  assembleDeckHtml,
  dedupeSlideImageSlotIds,
  extractSlotsFromSections,
  getStylePreset,
  normalizeTemplateImageSlotIds,
  parseSrcsetCandidates,
  readCustomStyleManifest,
  reconcileDeckChrome,
  resolveDeckThemeTokens,
  runtimeDir,
  sanitizeHtmlCommentText,
  sanitizeSectionHtml,
  sanitizeSvgContent,
  saveCustomStylePackage,
  setCustomStylesRoot,
  styleDir,
  setTagAttr,
  updateSlotInSectionHtml,
} from './ppt-styles';
import {
  assertValidStandaloneScripts,
  buildStandaloneDeckHtml,
  escapeInlineScriptContent,
  exportStudioDeckHtml,
  serializeJsonForHtmlScript,
} from './studio-html-export';
import { copyLocalImageToAsset } from './studio-image';
import { encodePng } from './studio-pptx-export';
import { StudioService } from './studio-service';
import { renderDeckHtmlFromProject, saveStudioProject, studioAssetsDir, studioDeckDir } from './studio-store';
import { exportCustomStyleToZipBuffer, importCustomStyleFromZipBuffer } from './style-archive';
import { importHtmlResources } from './template-source';
import type { StudioProject } from './types';

let tmpRoot = '';

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'auro-html-export-test-'));
  process.env.STUDIO_TEST_ROOT = path.join(tmpRoot, 'studio');
});

after(async () => {
  delete process.env.STUDIO_TEST_ROOT;
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
});

function makeProject(id: string, slides: StudioProject['slides'], logoAsset?: string): StudioProject {
  return {
    id,
    title: '独立导出演示方案',
    phase: 'ready',
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T00:00:00.000Z',
    deckVersion: 1,
    brief: {
      background: '测试背景',
      notes: '测试备注',
      files: [],
    },
    outline: {
      projectName: '独立导出演示方案',
      brandName: '拾光阅读',
      audience: '技术委员会',
      positioning: '离线高保真汇报演示',
      coreBase: '单文件打包',
      boundaries: [],
      styleId: 'azure-white',
      talkSec: 600,
      qaSec: 300,
      ...(logoAsset ? { logoAsset } : {}),
      slides: slides.map((s, idx) => ({
        id: s.id,
        chapter: idx === 0 ? '封面' : '正篇',
        title: s.title,
        layoutId: s.layoutId,
        conclusion: s.conclusion,
        pointsMarkdown: '- 要点 1',
        visualBrief: '图示',
        speakerIntent: '私密讲稿意图 SECRET_INTENT_TOKEN',
        budgetSec: 60,
      })),
    },
    slides,
    messages: [],
    revisions: {},
  };
}

interface Parse5Node {
  nodeName?: string;
  tagName?: string;
  attrs?: Array<{ name: string; value: string }>;
  childNodes?: Parse5Node[];
  value?: string;
}

function collectElements(root: Parse5Node, tagName: string): Parse5Node[] {
  const out: Parse5Node[] = [];
  const walk = (node: Parse5Node) => {
    if (node.tagName === tagName) out.push(node);
    if (Array.isArray(node.childNodes)) {
      for (const child of node.childNodes) walk(child);
    }
  };
  walk(root);
  return out;
}

function getAttr(node: Parse5Node, name: string): string | undefined {
  return node.attrs?.find((a) => a.name === name)?.value;
}

function getTextContent(node: Parse5Node): string {
  return (node.childNodes ?? [])
    .map((c) => (c.nodeName === '#text' ? c.value ?? '' : getTextContent(c)))
    .join('');
}

test('buildStandaloneDeckHtml inlines all media, videos, sidecar, and runtimes; strips speaker notes & studio-guest', async () => {
  const projectId = 'html_export_full_01';
  const assetsDir = studioAssetsDir(projectId);
  const deckDir = studioDeckDir(projectId);
  await mkdir(assetsDir, { recursive: true });

  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
  const svgBytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>');
  const cssBgBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xaa, 0xbb]);
  const slotImgBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xcc, 0xdd]);
  const legacySlotBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x11, 0x22]);
  const mp4Bytes = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);
  const posterBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x33, 0x44]);
  const logoBytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><circle r="5"/></svg>');

  await Promise.all([
    writeFile(path.join(assetsDir, 'hero photo.png'), pngBytes),
    writeFile(path.join(assetsDir, 'diagram.svg'), svgBytes),
    writeFile(path.join(assetsDir, 'bg.png'), cssBgBytes),
    writeFile(path.join(assetsDir, 'slot-fill.png'), slotImgBytes),
    writeFile(path.join(assetsDir, 'legacy.jpg'), legacySlotBytes),
    writeFile(path.join(assetsDir, 'demo.mp4'), mp4Bytes),
    writeFile(path.join(assetsDir, 'demo-poster.jpg'), posterBytes),
    writeFile(path.join(assetsDir, 'brand-logo.svg'), logoBytes),
  ]);

  // Write sidecar with relative object .u, relative legacy string, existing data URI, and </script> payload
  const sidecarObj = {
    'slot-obj': { u: './assets/slot-fill.png?v=9', s: 1.25, x: 4, y: -2, note: '</script><script>alert(1)</script>\u2028\u2029' },
    'slot-legacy': 'assets/legacy.jpg',
    'slot-existing-data': { u: 'data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=', s: 1, x: 0, y: 0 },
  };
  await writeFile(path.join(deckDir, '.image-slots.state.json'), JSON.stringify(sidecarObj), 'utf8');

  const project = makeProject(
    projectId,
    [
      {
        id: 'slide-1',
        chapter: '封面',
        title: '核心架构全景',
        layoutId: 'cover',
        conclusion: '完全离线可播放',
        status: 'done',
        budgetSec: 60,
        sectionHtml: `<section data-layout="cover" data-speaker-notes="SECRET_ATTR_NOTE_DO_NOT_LEAK">
          <div data-studio-role="brand-logo" style="width:40px;height:40px"></div>
          <style>.hero-bg { background-image: url("./assets/bg.png?v=2"); }</style>
          <div class="hero-bg" style="background: url(&quot;assets/bg.png&quot;)">
            <img src="./assets/hero%20photo.png?cache=1" alt="hero">
            <img src="https://example.com/external.png" alt="external">
            <svg><image xlink:href="assets/diagram.svg" /></svg>
            <image-slot id="slot-obj"></image-slot>
            <image-slot id="slot-legacy"></image-slot>
            <image-slot id="slot-existing-data"></image-slot>
          </div>
        </section>`,
        cards: {
          guidance: {
            headline: 'SECRET_GUIDANCE_HEADLINE',
            flow: ['SECRET_FLOW_POINT_1'],
            keyFacts: ['SECRET_FACT_ALPHA'],
            transition: 'SECRET_TRANSITION_LINE',
          },
          verbatim: {
            script: '各位评委好，这是一段绝对不能出现在导出 HTML 中的私密逐字稿 SECRET_VERBATIM_SCRIPT。',
            forSec: 60,
            forChars: 42,
          },
        },
      },
      {
        id: 'slide-2',
        chapter: '演示',
        title: '产品视频实录',
        layoutId: 'media',
        conclusion: '视频内嵌直接播放',
        status: 'done',
        budgetSec: 60,
        sectionHtml: `<section data-layout="media">
          <h2>产品演示</h2>
          <image-slot id="vid-1" media="video" src="assets/demo.mp4" poster="assets/demo-poster.jpg" data-duration="12.5"></image-slot>
        </section>`,
        cards: {
          guidance: { headline: 'SECRET_VIDEO_NOTES', flow: [], keyFacts: [], transition: 'SECRET_NEXT' },
          verbatim: { script: 'SECRET_SLIDE2_SPEAKER_SCRIPT', forSec: 30, forChars: 27 },
        },
      },
    ],
    'assets/brand-logo.svg',
  );

  const built = await buildStandaloneDeckHtml(project);
  assert.equal(built.slides, 2);
  assert.equal(built.inlinedVideos, 1);
  assert.ok(built.inlinedAssets >= 7, `expected at least 7 unique inlined assets, got ${built.inlinedAssets}`);

  // Parse exported HTML with real HTML5 parser (parse5)
  const doc = parseHtml(built.html) as unknown as Parse5Node;
  const scripts = collectElements(doc, 'script');

  // 1. No external <script src=...> remains and studio-guest.js is completely absent
  for (const s of scripts) {
    assert.equal(getAttr(s, 'src'), undefined, `unexpected external script src=${getAttr(s, 'src')}`);
  }
  assert.doesNotMatch(built.html, /studio-guest\.js/i);

  // 2. Inline state script exists, parses as valid JSON, has rewritten data URIs, and never broke out of <script>
  const stateScript = scripts.find((s) => getAttr(s, 'id') === 'studio-image-slots-state');
  assert.ok(stateScript, 'missing #studio-image-slots-state');
  assert.equal(getAttr(stateScript, 'type'), 'application/json');
  const parsedState = JSON.parse(getTextContent(stateScript)) as Record<string, any>;
  assert.equal(parsedState['slot-obj'].u, `data:image/png;base64,${slotImgBytes.toString('base64')}`);
  assert.equal(parsedState['slot-obj'].s, 1.25);
  assert.equal(parsedState['slot-obj'].note, '</script><script>alert(1)</script>\u2028\u2029');
  assert.equal(parsedState['slot-legacy'], `data:image/jpeg;base64,${legacySlotBytes.toString('base64')}`);
  assert.equal(
    parsedState['slot-existing-data'].u,
    'data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=',
  );

  // 3. Both inline runtime scripts exist as intact single <script> tags and compile as valid JS
  const deckStageScript = scripts.find((s) => getAttr(s, 'data-studio-runtime') === 'deck-stage');
  const imageSlotScript = scripts.find((s) => getAttr(s, 'data-studio-runtime') === 'image-slot');
  assert.ok(deckStageScript, 'missing inlined deck-stage runtime script');
  assert.ok(imageSlotScript, 'missing inlined image-slot runtime script');
  const deckStageJs = getTextContent(deckStageScript);
  assert.doesNotThrow(() => new Function(deckStageJs));
  assert.doesNotThrow(() => new Function(getTextContent(imageSlotScript)));
  assert.match(deckStageJs, /data-standalone-present/);
  assert.match(deckStageJs, /fullscreenchange/);
  assert.match(deckStageJs, /webkitfullscreenchange/);
  assert.match(deckStageJs, /全屏放映/);
  assert.match(deckStageJs, /退出放映/);

  // 3b. <deck-stage> carries data-standalone-present in exported HTML, but NOT in internal renderDeckHtmlFromProject
  const deckStages = collectElements(doc, 'deck-stage');
  assert.equal(deckStages.length, 1);
  assert.notEqual(getAttr(deckStages[0], 'data-standalone-present'), undefined);
  assert.equal(
    (deckStages[0].attrs ?? []).filter((a) => a.name === 'data-standalone-present').length,
    1,
    'data-standalone-present should not be duplicated',
  );
  const internalRendered = renderDeckHtmlFromProject(project);
  const internalDoc = parseHtml(internalRendered.fullHtml) as unknown as Parse5Node;
  const internalDeckStages = collectElements(internalDoc, 'deck-stage');
  assert.equal(internalDeckStages.length, 1);
  assert.equal(getAttr(internalDeckStages[0], 'data-standalone-present'), undefined);

  // 4. All local HTML assets (PNG, SVG, CSS url(), video MP4, video poster, logo SVG) are inlined; external https URL untouched
  assert.ok(built.html.includes(`data:image/png;base64,${pngBytes.toString('base64')}`), 'hero PNG not inlined');
  assert.ok(built.html.includes(`data:image/svg+xml;base64,${svgBytes.toString('base64')}`), 'diagram SVG not inlined');
  assert.ok(built.html.includes(`url("data:image/png;base64,${cssBgBytes.toString('base64')}")`), 'CSS url() not inlined');
  assert.ok(built.html.includes(`url(data:image/png;base64,${cssBgBytes.toString('base64')})`), 'inline style url() not inlined');
  assert.ok(built.html.includes(`data:video/mp4;base64,${mp4Bytes.toString('base64')}`), 'MP4 video not inlined');
  assert.ok(built.html.includes(`data:image/jpeg;base64,${posterBytes.toString('base64')}`), 'video poster not inlined');
  assert.ok(built.html.includes(`data:image/svg+xml;base64,${logoBytes.toString('base64')}`), 'logo SVG not inlined');
  assert.ok(built.html.includes('https://example.com/external.png'), 'external https URL should remain untouched');

  // 5. Zero speaker notes / slide cards / #speaker-notes / data-speaker-notes leak
  assert.equal(scripts.find((s) => getAttr(s, 'id') === 'speaker-notes'), undefined);
  const sections = collectElements(doc, 'section');
  assert.equal(sections.length, 2);
  for (const sec of sections) {
    assert.equal(getAttr(sec, 'data-speaker-notes'), undefined);
  }
  assert.doesNotMatch(built.html, /SECRET_ATTR_NOTE_DO_NOT_LEAK/);
  assert.doesNotMatch(built.html, /SECRET_GUIDANCE_HEADLINE/);
  assert.doesNotMatch(built.html, /SECRET_FLOW_POINT_1/);
  assert.doesNotMatch(built.html, /SECRET_FACT_ALPHA/);
  assert.doesNotMatch(built.html, /SECRET_TRANSITION_LINE/);
  assert.doesNotMatch(built.html, /SECRET_VERBATIM_SCRIPT/);
  assert.doesNotMatch(built.html, /SECRET_VIDEO_NOTES/);
  assert.doesNotMatch(built.html, /SECRET_SLIDE2_SPEAKER_SCRIPT/);
  assert.doesNotMatch(built.html, /SECRET_INTENT_TOKEN/);
});

test('buildStandaloneDeckHtml always injects empty {} state when sidecar is missing and blocks path traversal / escaping symlinks', async () => {
  const projectId = 'html_export_sec_02';
  const assetsDir = studioAssetsDir(projectId);
  await mkdir(assetsDir, { recursive: true });

  // Secret file outside deck/
  const secretFile = path.join(tmpRoot, 'outside-secret.png');
  const secretBytes = Buffer.from('TOP_SECRET_OUTSIDE_DECK_BYTES');
  await writeFile(secretFile, secretBytes);

  // Symlink inside deck/assets/ pointing to outside secret
  const symlinkPath = path.join(assetsDir, 'escaped-link.png');
  await symlink(secretFile, symlinkPath);

  const project = makeProject(projectId, [
    {
      id: 's1',
      chapter: '安全',
      title: '安全边界验证',
      layoutId: 'auto',
      conclusion: '拒绝越界读取',
      status: 'done',
      budgetSec: 60,
      sectionHtml: `<section data-layout="auto">
        <img src="../../outside-secret.png" alt="traversal">
        <img src="assets/escaped-link.png" alt="symlink">
        <img src="/etc/passwd" alt="abs">
      </section>`,
    },
  ]);

  const built = await buildStandaloneDeckHtml(project);
  assert.equal(built.inlinedAssets, 0);
  assert.equal(built.inlinedVideos, 0);

  // Secret bytes must NEVER appear base64-encoded in output
  assert.doesNotMatch(built.html, new RegExp(secretBytes.toString('base64')));

  // Empty sidecar still injects `{}` into #studio-image-slots-state so file:// never calls fetch()
  const doc = parseHtml(built.html) as unknown as Parse5Node;
  const scripts = collectElements(doc, 'script');
  const stateScript = scripts.find((s) => getAttr(s, 'id') === 'studio-image-slots-state');
  assert.ok(stateScript);
  assert.deepEqual(JSON.parse(getTextContent(stateScript)), {});
});

test('escapeInlineScriptContent and serializeJsonForHtmlScript neutralize script breakout sequences', () => {
  const rawJs = `const a = "</script><script>evil()</script>"; /* <!-- comment --> */`;
  const escaped = escapeInlineScriptContent(rawJs);
  assert.doesNotMatch(escaped, /<\/script/i);
  assert.doesNotMatch(escaped, /<!--/);
  assert.doesNotThrow(() => new Function(escaped));

  const json = serializeJsonForHtmlScript({ payload: '</script><!--\u2028\u2029&>' });
  assert.doesNotMatch(json, /<\/script/i);
  assert.doesNotMatch(json, /<!--/);
  assert.doesNotMatch(json, /[\u2028\u2029]/);
  assert.deepEqual(JSON.parse(json), { payload: '</script><!--\u2028\u2029&>' });
});

test('image-slot.js hydrates from #studio-image-slots-state without fetch, recognizes data:video/, and supports read-only click playback', async () => {
  const code = await readFile(path.join(runtimeDir(), 'image-slot.js'), 'utf8');

  class FakeElement {
    tagName: string;
    attrs = new Map<string, string>();
    style: Record<string, string> = {};
    listeners = new Map<string, Array<(e: any) => void>>();
    children: FakeElement[] = [];
    textContent = '';
    innerHTML = '';
    shadowRoot: any = null;
    clientWidth = 640;
    clientHeight = 360;
    offsetWidth = 640;
    isConnected = true;
    // media/img props
    complete = true;
    naturalWidth = 640;
    naturalHeight = 360;
    paused = true;
    ended = false;
    currentTime = 0;
    duration = 15;
    loop = false;
    muted = false;
    playCalls = 0;
    pauseCalls = 0;

    constructor(tag = 'div') {
      this.tagName = tag.toUpperCase();
    }
    get id() {
      return this.attrs.get('id') || '';
    }
    set id(v: string) {
      this.attrs.set('id', v);
    }
    get src() {
      return this.attrs.get('src') || '';
    }
    set src(v: string) {
      this.attrs.set('src', v);
    }
    getAttribute(k: string) {
      return this.attrs.has(k) ? this.attrs.get(k)! : null;
    }
    setAttribute(k: string, v: string) {
      this.attrs.set(k, String(v));
    }
    removeAttribute(k: string) {
      this.attrs.delete(k);
    }
    hasAttribute(k: string) {
      return this.attrs.has(k);
    }
    toggleAttribute(k: string, force?: boolean) {
      const next = force === undefined ? !this.attrs.has(k) : Boolean(force);
      if (next) this.attrs.set(k, '');
      else this.attrs.delete(k);
      return next;
    }
    addEventListener(type: string, fn: any) {
      const list = this.listeners.get(type) || [];
      list.push(typeof fn === 'function' ? fn : (e: any) => fn.handleEvent(e));
      this.listeners.set(type, list);
    }
    removeEventListener(type: string, fn: any) {
      const list = this.listeners.get(type) || [];
      this.listeners.set(
        type,
        list.filter((f) => f !== fn),
      );
    }
    dispatchEvent(e: any) {
      const list = this.listeners.get(e.type) || [];
      for (const fn of list) fn(e);
      return true;
    }
    closest() {
      return null;
    }
    appendChild(child: FakeElement) {
      this.children.push(child);
      return child;
    }
    getBoundingClientRect() {
      return { left: 0, top: 0, right: 640, bottom: 360, width: 640, height: 360 };
    }
    async play() {
      this.playCalls += 1;
      this.paused = false;
      this.ended = false;
      this.dispatchEvent({ type: 'play' });
    }
    pause() {
      this.pauseCalls += 1;
      this.paused = true;
      this.dispatchEvent({ type: 'pause' });
    }
    load() {}
    attachShadow() {
      const els: Record<string, FakeElement> = {
        '.frame': new FakeElement('div'),
        '.ring': new FakeElement('div'),
        '.frame img': new FakeElement('img'),
        '.frame video.vid': new FakeElement('video'),
        '.vbadge': new FakeElement('div'),
        '.vpause': new FakeElement('div'),
        '.empty': new FakeElement('div'),
        '.cap': new FakeElement('div'),
        '.sub': new FakeElement('div'),
        '.spill': new FakeElement('div'),
        '.ctl': new FakeElement('div'),
        '.credit': new FakeElement('span'),
        '.attr-error': new FakeElement('div'),
        '.ghost': new FakeElement('img'),
        input: new FakeElement('input'),
      };
      this.shadowRoot = {
        innerHTML: '',
        querySelector: (sel: string) => els[sel] || new FakeElement('div'),
        addEventListener: () => {},
        appendChild: () => {},
      };
      return this.shadowRoot;
    }
  }

  let fetchCalls = 0;
  const inlineStatePayload = {
    'hydrated-img': { u: 'data:image/png;base64,iVBORw0KGgo=', s: 1.4, x: 5, y: -5 },
  };
  const stateScriptEl = { textContent: JSON.stringify(inlineStatePayload) };

  const definedElements = new Map<string, any>();
  const sandbox: any = {
    HTMLElement: FakeElement,
    CustomEvent: class CustomEvent {
      type: string;
      detail: any;
      constructor(type: string, init?: any) {
        this.type = type;
        this.detail = init?.detail;
      }
    },
    ResizeObserver: class ResizeObserver {
      observe() {}
      disconnect() {}
    },
    URL,
    console,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    fetch: () => {
      fetchCalls += 1;
      return Promise.reject(new Error('fetch should not be called when #studio-image-slots-state is present'));
    },
    customElements: {
      get: (name: string) => definedElements.get(name),
      define: (name: string, ctor: any) => definedElements.set(name, ctor),
    },
    document: {
      baseURI: 'file:///tmp/exported-deck.html',
      documentElement: new FakeElement('html'),
      getElementById: (id: string) => (id === 'studio-image-slots-state' ? stateScriptEl : null),
      addEventListener: () => {},
      removeEventListener: () => {},
      createElement: (tag: string) => new FakeElement(tag),
      createTextNode: (t: string) => ({ textContent: t }),
    },
    window: {},
  };
  sandbox.window = sandbox;

  vm.runInNewContext(code, sandbox);
  const ImageSlotCtor = definedElements.get('image-slot');
  assert.ok(ImageSlotCtor, 'image-slot custom element should be defined');

  // 1. Hydrates synchronously from #studio-image-slots-state with ZERO fetch() calls
  const imgSlot = new ImageSlotCtor();
  imgSlot.setAttribute('id', 'hydrated-img');
  imgSlot.connectedCallback();
  assert.equal(fetchCalls, 0);
  assert.equal(imgSlot._img.src, 'data:image/png;base64,iVBORw0KGgo=');
  assert.equal(imgSlot.hasAttribute('data-filled'), true);
  assert.equal(imgSlot.hasAttribute('data-editable'), false);

  // 2. Recognizes data:video/mp4;base64,... even WITHOUT media="video" attribute
  const vidSlot = new ImageSlotCtor();
  vidSlot.setAttribute('id', 'inline-vid');
  vidSlot.setAttribute('src', 'data:video/mp4;base64,AAAAIGZ0eXBtcDQy');
  vidSlot.setAttribute('poster', 'data:image/jpeg;base64,/9j/4AAQ');
  vidSlot.connectedCallback();
  assert.equal(vidSlot.isVideoSlot(), true);
  assert.equal(vidSlot.hasAttribute('data-editable'), false);
  // Read-only standalone mode shows play orb overlay and pointer cursor while paused
  assert.equal(vidSlot._vpause.style.display, 'flex');
  assert.equal(vidSlot._frame.style.cursor, 'pointer');

  // 3. Clicking the frame in read-only standalone mode (outside present mode) plays & pauses the video
  let prevented = false;
  let stopped = false;
  vidSlot._frame.dispatchEvent({
    type: 'click',
    preventDefault: () => { prevented = true; },
    stopPropagation: () => { stopped = true; },
  });
  await Promise.resolve();
  assert.equal(prevented, true);
  assert.equal(stopped, true);
  assert.equal(vidSlot._video.playCalls, 1);
  assert.equal(vidSlot.isVideoPlaying(), true);
  assert.equal(vidSlot._vpause.style.display, 'none');

  // Clicking again pauses and restores play orb overlay
  const pausesBeforeClick = vidSlot._video.pauseCalls;
  vidSlot._frame.dispatchEvent({
    type: 'click',
    preventDefault: () => {},
    stopPropagation: () => {},
  });
  assert.equal(vidSlot._video.pauseCalls, pausesBeforeClick + 1);
  assert.equal(vidSlot.isVideoPlaying(), false);
  assert.equal(vidSlot._vpause.style.display, 'flex');
  assert.equal(fetchCalls, 0);
});

test('exportStudioDeckHtml writes atomically and StudioService.exportHtml notifies with page count and size', async () => {
  const projectId = 'html_export_svc_03';
  const assetsDir = studioAssetsDir(projectId);
  await mkdir(assetsDir, { recursive: true });
  await writeFile(path.join(assetsDir, 'clip.webm'), Buffer.from('FAKE_WEBM_DATA'));

  const project = makeProject(projectId, [
    {
      id: 'svc-s1',
      chapter: '测试',
      title: '服务层导出',
      layoutId: 'auto',
      conclusion: '写入磁盘成功',
      status: 'done',
      budgetSec: 60,
      sectionHtml: `<section data-layout="auto"><image-slot id="v1" media="video" src="assets/clip.webm"></image-slot></section>`,
      cards: {
        guidance: { headline: 'SECRET_SVC_HEAD', flow: [], keyFacts: [], transition: '' },
        verbatim: { script: 'DO_NOT_EXPORT_ME', forSec: 30, forChars: 16 },
      },
    },
  ]);
  await saveStudioProject(project);

  const outDirect = path.join(tmpRoot, 'nested-dir', 'standalone-direct.html');
  const directRes = await exportStudioDeckHtml(project, outDirect);
  assert.equal(existsSync(outDirect), true);
  assert.equal(directRes.slides, 1);
  assert.equal(directRes.inlinedAssets, 1);
  assert.equal(directRes.inlinedVideos, 1);
  assert.ok(directRes.bytes > 10_000);
  const written = await readFile(outDirect, 'utf8');
  assert.equal(Buffer.byteLength(written, 'utf8'), directRes.bytes);
  assert.doesNotMatch(written, /DO_NOT_EXPORT_ME/);
  assert.ok(written.includes(`data:video/webm;base64,${Buffer.from('FAKE_WEBM_DATA').toString('base64')}`));

  // Test StudioService.exportHtml by projectId
  const notices: Array<{ kind: string; text: string }> = [];
  const svc = new StudioService();
  svc.on('notice', (n: { kind: string; text: string }) => notices.push(n));

  const outSvc = path.join(tmpRoot, 'standalone-service.html');
  await svc.exportHtml(outSvc, projectId);
  assert.equal(existsSync(outSvc), true);
  const successNotice = notices.find((n) => n.kind === 'success' && n.text.includes('standalone-service.html'));
  assert.ok(successNotice, `expected success notice, got ${JSON.stringify(notices)}`);
  assert.match(successNotice.text, /独立 HTML 已导出/);
  assert.match(successNotice.text, /1 页/);
  assert.match(successNotice.text, /含 1 个内嵌视频/);
});

test('deck-stage.js standalone present button, F/Esc shortcuts, and fullscreenchange lifecycle', async () => {
  const code = await readFile(path.join(runtimeDir(), 'deck-stage.js'), 'utf8');
  assert.doesNotThrow(() => new Function(code));

  class FakeNode {
    tagName: string;
    className = '';
    type = '';
    attrs = new Map<string, string>();
    style: Record<string, any> = {
      setProperty(k: string, v: string) {
        this[k] = v;
      },
      removeProperty(k: string) {
        delete this[k];
      },
    };
    listeners = new Map<string, Array<(e: any) => void>>();
    children: FakeNode[] = [];
    textContent = '';
    innerHTML = '';
    inert = false;
    shadowRoot: any = null;
    clientHeight = 1080;
    scrollTop = 0;
    scrollHeight = 1080;

    constructor(tag = 'div') {
      this.tagName = tag.toUpperCase();
    }
    getAttribute(k: string) {
      return this.attrs.has(k) ? this.attrs.get(k)! : null;
    }
    setAttribute(k: string, v: string) {
      this.attrs.set(k, String(v));
    }
    removeAttribute(k: string) {
      this.attrs.delete(k);
    }
    hasAttribute(k: string) {
      return this.attrs.has(k);
    }
    addEventListener(type: string, fn: any) {
      const list = this.listeners.get(type) || [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    removeEventListener(type: string, fn: any) {
      const list = this.listeners.get(type) || [];
      this.listeners.set(
        type,
        list.filter((f) => f !== fn),
      );
    }
    dispatchEvent(e: any) {
      const list = this.listeners.get(e.type) || [];
      for (const fn of list) fn(e);
      return true;
    }
    append(...nodes: FakeNode[]) {
      this.children.push(...nodes);
    }
    appendChild(node: FakeNode) {
      this.children.push(node);
      return node;
    }
    remove() {}
    contains(target: any) {
      return target === this || this.children.includes(target);
    }
    private readonly controls = new Map<string, FakeNode>();
    querySelector(sel: string): FakeNode | null {
      if (sel === '.reset .label' || sel.startsWith('[data-act=')) {
        if (!this.controls.has(sel)) this.controls.set(sel, new FakeNode());
        return this.controls.get(sel)!;
      }
      for (const ch of this.children) {
        if (sel.startsWith('.') && ch.className.split(/\s+/).includes(sel.slice(1))) return ch;
        const nested = ch.querySelector(sel);
        if (nested) return nested;
      }
      // Fallback stub buttons for innerHTML-populated controls (.prev, .next, .reset, .current, .total, .cancel, .danger)
      if (/^\.(prev|next|reset|current|total|cancel|danger)$/.test(sel)) {
        const stub = new FakeNode('button');
        stub.className = sel.slice(1);
        this.children.push(stub);
        return stub;
      }
      return null;
    }
    querySelectorAll() {
      return [];
    }
    assignedElements() {
      return [];
    }
    attachShadow() {
      const root = new FakeNode('shadow-root');
      this.shadowRoot = root;
      return root;
    }
  }

  const docListeners = new Map<string, Array<(e: any) => void>>();
  const winListeners = new Map<string, Array<(e: any) => void>>();
  let fullscreenEl: any = null;
  let requestFullscreenCalls = 0;
  let exitFullscreenCalls = 0;
  let rejectNextFullscreen = false;

  const docEl = new FakeNode('html') as any;
  docEl.requestFullscreen = () => {
    requestFullscreenCalls += 1;
    if (rejectNextFullscreen) {
      return Promise.reject(new Error('fullscreen blocked'));
    }
    fullscreenEl = docEl;
    for (const fn of docListeners.get('fullscreenchange') || []) fn({ type: 'fullscreenchange' });
    return Promise.resolve();
  };

  const definedElements = new Map<string, any>();
  const sandbox: any = {
    HTMLElement: FakeNode,
    CustomEvent: class CustomEvent {
      type: string;
      detail: any;
      constructor(type: string, init?: any) {
        this.type = type;
        this.detail = init?.detail;
      }
    },
    MutationObserver: class MutationObserver {
      observe() {}
      disconnect() {}
    },
    IntersectionObserver: class IntersectionObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
    CSSStyleSheet: class CSSStyleSheet {
      replaceSync() {}
    },
    matchMedia: () => ({ matches: false }),
    innerWidth: 1440,
    innerHeight: 900,
    performance: { now: () => 0 },
    location: { search: '', hash: '' },
    history: { replaceState() {} },
    localStorage: { getItem: () => null, setItem() {} },
    console,
    setTimeout: () => 0,
    clearTimeout: () => {},
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    addEventListener(type: string, fn: any) {
      const list = winListeners.get(type) || [];
      list.push(fn);
      winListeners.set(type, list);
    },
    removeEventListener(type: string, fn: any) {
      const list = winListeners.get(type) || [];
      winListeners.set(
        type,
        list.filter((f) => f !== fn),
      );
    },
    customElements: {
      get: (name: string) => definedElements.get(name),
      define: (name: string, ctor: any) => definedElements.set(name, ctor),
    },
    document: {
      documentElement: docEl,
      head: new FakeNode('head'),
      body: new FakeNode('body'),
      styleSheets: [],
      fonts: { ready: Promise.resolve() },
      get fullscreenElement() {
        return fullscreenEl;
      },
      exitFullscreen() {
        exitFullscreenCalls += 1;
        fullscreenEl = null;
        for (const fn of docListeners.get('fullscreenchange') || []) fn({ type: 'fullscreenchange' });
        return Promise.resolve();
      },
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: (tag: string) => new FakeNode(tag),
      addEventListener(type: string, fn: any) {
        const list = docListeners.get(type) || [];
        list.push(fn);
        docListeners.set(type, list);
      },
      removeEventListener(type: string, fn: any) {
        const list = docListeners.get(type) || [];
        docListeners.set(
          type,
          list.filter((f) => f !== fn),
        );
      },
    },
  };
  sandbox.window = sandbox;

  vm.runInNewContext(code, sandbox);
  const DeckStageCtor = definedElements.get('deck-stage');
  assert.ok(DeckStageCtor, 'deck-stage custom element should be defined');

  // 1. Without data-standalone-present: no Present button, F and Escape do not toggle presenting
  const internalStage = new DeckStageCtor();
  internalStage.connectedCallback();
  assert.equal(internalStage._presentBtn, null);
  const reset = internalStage._overlay.querySelector('.reset .label');
  assert.equal(reset.textContent, '首页');
  const switchLanguage = (language: string) => internalStage._onMessage({
    source: sandbox.window.parent,
    data: { type: '__studio_ui_language', language },
  });
  switchLanguage('en');
  assert.equal(reset.textContent, 'First');
  assert.equal(internalStage._overlay.querySelector('.prev').getAttribute('aria-label'), 'Previous slide');
  assert.equal(internalStage._menu.querySelector('[data-act="delete"]').textContent, 'Delete slide');
  switchLanguage('unsupported');
  assert.equal(reset.textContent, 'First');
  switchLanguage('zh-CN');
  assert.equal(reset.textContent, '首页');
  let fPrevented = false;
  internalStage._onKey({
    key: 'f',
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    target: internalStage,
    preventDefault: () => {
      fPrevented = true;
    },
  });
  assert.equal(internalStage._presenting, false);
  assert.equal(fPrevented, false);
  internalStage.disconnectedCallback();

  const englishStage = new DeckStageCtor();
  englishStage.setAttribute('data-standalone-present', '');
  englishStage.setAttribute('data-auro-language', 'en');
  englishStage.connectedCallback();
  assert.equal(englishStage._presentBtn.getAttribute('title'), 'Present (F)');
  assert.equal(englishStage._confirm.querySelector('.danger').textContent, 'Delete');
  englishStage.disconnectedCallback();

  // 2. With data-standalone-present: Present button exists with idle UI, toggles presenting & fullscreen
  const stage = new DeckStageCtor();
  stage.setAttribute('data-standalone-present', '');
  stage.connectedCallback();
  assert.ok(stage._presentBtn, 'expected Present button in standalone mode');
  assert.equal(stage._presentBtn.getAttribute('aria-label'), '全屏放映');
  assert.equal(stage._presentBtn.getAttribute('title'), '全屏放映 (F)');
  assert.match(stage._presentBtn.innerHTML, /放映<span class="kbd">F<\/span>/);
  assert.equal(stage._rail.hasAttribute('data-presenting'), false);
  assert.ok((docListeners.get('fullscreenchange') || []).includes(stage._onFullscreenChange));
  assert.ok((docListeners.get('webkitfullscreenchange') || []).includes(stage._onFullscreenChange));

  // Click Present -> enters presenting + fullscreen, hides rail, switches button to 退出 Esc
  stage._presentBtn.dispatchEvent({ type: 'click' });
  assert.equal(stage._presenting, true);
  assert.equal(requestFullscreenCalls, 1);
  assert.equal(stage._enteredFullscreen, true);
  assert.equal(stage._rail.hasAttribute('data-presenting'), true);
  assert.equal(stage._presentBtn.getAttribute('aria-label'), '退出放映');
  assert.equal(stage._presentBtn.getAttribute('title'), '退出放映 (Esc)');
  assert.match(stage._presentBtn.innerHTML, /退出<span class="kbd">Esc<\/span>/);

  // Browser exits fullscreen via fullscreenchange -> restores presenting=false and rail
  fullscreenEl = null;
  for (const fn of docListeners.get('fullscreenchange') || []) fn({ type: 'fullscreenchange' });
  assert.equal(stage._presenting, false);
  assert.equal(stage._enteredFullscreen, false);
  assert.equal(stage._rail.hasAttribute('data-presenting'), false);
  assert.equal(stage._presentBtn.getAttribute('aria-label'), '全屏放映');

  // When requestFullscreen is rejected, full-viewport presenting stays active until Esc or F
  rejectNextFullscreen = true;
  let keyPrevented = false;
  stage._onKey({
    key: 'F',
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    target: stage,
    preventDefault: () => {
      keyPrevented = true;
    },
  });
  await Promise.resolve();
  assert.equal(keyPrevented, true);
  assert.equal(stage._presenting, true);
  assert.equal(stage._enteredFullscreen, false);
  // Spurious fullscreenchange with null fullscreenElement must NOT exit presenting
  for (const fn of docListeners.get('fullscreenchange') || []) fn({ type: 'fullscreenchange' });
  assert.equal(stage._presenting, true);

  // Typing F inside an INPUT or pressing Ctrl+F must be ignored
  const inputTarget = { tagName: 'INPUT', isContentEditable: false };
  stage._onKey({
    key: 'f',
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    target: inputTarget,
    preventDefault: () => {},
  });
  assert.equal(stage._presenting, true);
  stage._onKey({
    key: 'f',
    metaKey: false,
    ctrlKey: true,
    altKey: false,
    target: stage,
    preventDefault: () => {},
  });
  assert.equal(stage._presenting, true);

  // Pressing Escape exits standalone presenting
  let escPrevented = false;
  stage._onKey({
    key: 'Escape',
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    target: stage,
    preventDefault: () => {
      escPrevented = true;
    },
  });
  assert.equal(escPrevented, true);
  assert.equal(stage._presenting, false);
  assert.equal(stage._rail.hasAttribute('data-presenting'), false);

  // Clicking Present then clicking Exit exits native fullscreen too
  rejectNextFullscreen = false;
  stage._presentBtn.dispatchEvent({ type: 'click' });
  assert.equal(stage._presenting, true);
  assert.equal(fullscreenEl, docEl);
  stage._presentBtn.dispatchEvent({ type: 'click' });
  assert.equal(stage._presenting, false);
  assert.equal(exitFullscreenCalls, 1);
  assert.equal(fullscreenEl, null);

  // disconnectedCallback cleans up fullscreenchange & webkitfullscreenchange listeners
  stage.disconnectedCallback();
  assert.equal((docListeners.get('fullscreenchange') || []).includes(stage._onFullscreenChange), false);
  assert.equal((docListeners.get('webkitfullscreenchange') || []).includes(stage._onFullscreenChange), false);
});

// ── Security, CSS Sanitization, Srcset, Theme & Offline Standalone Regressions ─

function walkHtmlElements(
  node: DefaultTreeAdapterTypes.Node,
  fn: (el: DefaultTreeAdapterTypes.Element, ancestors: string[]) => void,
  ancestors: string[] = [],
): void {
  if ('tagName' in node && typeof node.tagName === 'string') {
    const el = node as DefaultTreeAdapterTypes.Element;
    fn(el, ancestors);
    const nextAnc = [...ancestors, el.tagName.toLowerCase()];
    for (const child of el.childNodes ?? []) {
      walkHtmlElements(child, fn, nextAnc);
    }
    if ('content' in el && el.content) {
      walkHtmlElements(el.content as DefaultTreeAdapterTypes.DocumentFragment, fn, nextAnc);
    }
    return;
  }
  if ('childNodes' in node && Array.isArray(node.childNodes)) {
    for (const child of node.childNodes) {
      walkHtmlElements(child, fn, ancestors);
    }
  }
}

function getElAttrCaseInsensitive(el: DefaultTreeAdapterTypes.Element, name: string): string | undefined {
  return el.attrs?.find((a) => a.name.toLowerCase() === name.toLowerCase())?.value;
}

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
  assert.equal(sanitizeStyleSheetCss(cleanCss), cleanCss);

  assert.equal(isDangerousInlineCssStyle('background: u/**/rl(https://evil.example/a.png)'), true);
  assert.equal(isDangerousInlineCssStyle('background: \\75 rl(https://evil.example/a.png)'), true);
  assert.equal(isDangerousInlineCssStyle('background: url(data:image/svg+xml,<svg/>)'), true);
  assert.equal(isDangerousInlineCssStyle('be\\68 avior: url(x.htc)'), true);
  assert.equal(isDangerousInlineCssStyle('color: #1A56C2; background: url(assets/bg.png)'), false);
  assert.equal(isDangerousInlineCssStyle('fill: url(#g1)', SVG_CSS_SANITIZE_OPTIONS), false);
  assert.equal(isDangerousInlineCssStyle('fill: u/**/rl(assets/x.png)', SVG_CSS_SANITIZE_OPTIONS), true);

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

  const dirtySvg =
    '<svg viewBox="0 0 100 40">' +
    '<style>.a{fill:url(#g1)} .b{background:u/**/rl(https://evil.example/svg.png)} @im/**/port "https://evil.example/a.css";</style>' +
    '<rect style="fill:\\75 rl(https://evil.example/rect.png)" width="10" height="10"/>' +
    '</svg>';
  const cleanSvg = sanitizeSvgContent(dirtySvg);
  assert.doesNotMatch(cleanSvg, /evil\.example|@import/i);
  assert.match(cleanSvg, /fill:url\(#g1\)/);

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

test('P1-17: studio-html-export enforces inline byte budget, honors AbortSignal, and rewrites only HTML/CSS attributes without corrupting text nodes', async () => {
  const projectId = 'html_export_p1_budget';
  const assetsDir = studioAssetsDir(projectId);
  await mkdir(assetsDir, { recursive: true });
  await writeFile(path.join(assetsDir, 'a.png'), Buffer.alloc(1024, 0x42));
  await writeFile(path.join(assetsDir, 'big.mp4'), Buffer.alloc(2048, 0x55));

  const project = makeProject(projectId, [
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
  ]);

  await assert.rejects(
    () => buildStandaloneDeckHtml(project, { maxInlineBytes: 1500 }),
    /导出体积超限/,
  );

  const abortCtrl = new AbortController();
  abortCtrl.abort();
  const outHtml = path.join(tmpRoot, 'aborted-export.html');
  await assert.rejects(
    () => exportStudioDeckHtml(project, outHtml, { signal: abortCtrl.signal }),
    /操作已取消/,
  );
  assert.equal(existsSync(outHtml), false);

  const built = await buildStandaloneDeckHtml(project, { maxInlineBytes: 100_000 });
  assert.ok(built.html.includes('请填写 src="assets/a.png" 和 url(assets/a.png)'), 'visible text node must not be corrupted');
  assert.ok(built.html.includes('data-prompt="示例 src=&quot;assets/a.png&quot; url(assets/a.png)"'), 'non-URL attribute must not be corrupted');
  assert.ok(built.html.includes('src="data:image/png;base64,'), 'img src attribute must be inlined');
});

test('P0-1: eliminates attribute angle-bracket XSS breakout & DOM corruption while preserving normal A -> B and > 99.9% attrs', async () => {
  const xssSection = `<section title="a > <script>alert(1)</script>" data-label="SLA > 99.9% (A -> B)" data-layout="auto">
    <div title="stage A -> B">核心指标 > 99.9%</div>
    <image-slot id="hero" placeholder="A > <img src=x onerror=alert(1)>" data-prompt="增长 > 200% (A -> B)"></image-slot>
    <image-slot placeholder="无 ID 槽位 > 100%"></image-slot>
  </section>`;

  const sanitized = sanitizeSectionHtml(xssSection);
  assert.ok(!sanitized.includes('<script>'), 'sanitized raw HTML must escape literal <script> inside attr');
  assert.ok(sanitized.includes('&gt;'), 'literal > inside attribute must be entity-escaped');
  assert.ok(sanitized.includes('&lt;'), 'literal < inside attribute must be entity-escaped');

  const withSlideId = setTagAttr(sanitized, 'section', 'data-slide-id', 's-xss');
  const normSlot = normalizeTemplateImageSlotIds(withSlideId, 'auto');
  const deduped = dedupeSlideImageSlotIds(normSlot, 0, new Set(['hero']));
  const reconciled = reconcileDeckChrome([deduped], 'cobalt-white', {
    brandName: 'Auro',
    projectName: '安全验证',
    slideTitles: ['SLA > 99.9%'],
  })[0];
  const slotsBeforeUpdate = extractSlotsFromSections([reconciled]);
  assert.equal(slotsBeforeUpdate.length, 2);
  const firstSlotId = slotsBeforeUpdate[0].slotId;
  assert.notEqual(firstSlotId, 'hero', 'dedupeSlideImageSlotIds must rename colliding slot id even when placeholder contains >');
  assert.ok(slotsBeforeUpdate[1].slotId.length > 0, 'normalizeTemplateImageSlotIds must assign missing slot id even when placeholder contains >');
  const updatedSlot = updateSlotInSectionHtml(reconciled, firstSlotId, {
    src: 'assets/safe.png',
    prompt: 'B -> C > 99.9%',
  });

  const extracted = extractSlotsFromSections([updatedSlot]);
  assert.equal(extracted.length, 2);
  assert.equal(extracted[0].slotId, firstSlotId);
  assert.equal(extracted[0].src, 'assets/safe.png');
  assert.equal(extracted[0].prompt, 'B -> C > 99.9%');
  assert.equal(extracted[0].placeholder, 'A > <img src=x onerror=alert(1)>');

  const project = makeProject('p0_xss_poc', [
    {
      id: 's-xss',
      layoutId: 'auto',
      chapter: '安全',
      title: 'SLA > 99.9%',
      conclusion: '零 XSS 逃逸',
      status: 'done',
      budgetSec: 60,
      sectionHtml: xssSection,
    },
  ]);

  const rendered = renderDeckHtmlFromProject(project);
  const renderedDoc = parseHtml(rendered.fullHtml);
  let stageScripts = 0;
  let onerrorAttrs = 0;
  let sectionTitle = '';
  let sectionLabel = '';
  walkHtmlElements(renderedDoc, (el, anc) => {
    const tag = el.tagName.toLowerCase();
    if (tag === 'script' && anc.includes('deck-stage')) stageScripts += 1;
    if (tag === 'section') {
      sectionTitle = getElAttrCaseInsensitive(el, 'title') ?? '';
      sectionLabel = getElAttrCaseInsensitive(el, 'data-label') ?? '';
    }
    for (const a of el.attrs ?? []) {
      if (/^on/i.test(a.name)) onerrorAttrs += 1;
    }
  });
  assert.equal(stageScripts, 0, 'rendered deck-stage must have zero script elements');
  assert.equal(onerrorAttrs, 0, 'rendered deck must have zero event handler attributes');
  assert.equal(sectionTitle, 'a > <script>alert(1)</script>');
  assert.ok(sectionLabel.includes('SLA > 99.9%'));

  const standalone = await buildStandaloneDeckHtml(project);
  assert.doesNotThrow(() => assertValidStandaloneScripts(standalone.html));
  const standaloneDoc = parseHtml(standalone.html);
  const scripts: DefaultTreeAdapterTypes.Element[] = [];
  walkHtmlElements(standaloneDoc, (el, anc) => {
    if (el.tagName.toLowerCase() === 'script') {
      assert.ok(!anc.includes('deck-stage'), 'no script may exist inside <deck-stage>');
      scripts.push(el);
    }
  });
  assert.equal(scripts.length, 3, 'standalone export must have exactly the 3 allowlisted scripts');

  assert.throws(
    () => assertValidStandaloneScripts('<html><body><deck-stage><section><script>alert(1)</script></section></deck-stage></body></html>'),
    /未授权的 <script>/,
  );
  assert.throws(
    () => assertValidStandaloneScripts('<html><body><script>alert(1)</script></body></html>'),
    /未授权的 <script>/,
  );
  assert.throws(
    () => assertValidStandaloneScripts('<html><body><script src="evil.js"></script></body></html>'),
    /未授权的 <script>/,
  );
  assert.throws(
    () => assertValidStandaloneScripts('<html><body><deck-stage><section><img onclick="alert(1)"></section></deck-stage></body></html>'),
    /未授权的事件处理器/,
  );
});

test('P1-10: parses, sanitizes, extracts, and inlines srcset / imagesrcset candidates cleanly', async () => {
  const parsed = parseSrcsetCandidates(
    'assets/hero-1x.png 1x, data:image/png;base64,iVBORw0KGgo= 2x, studio://project/other/deck/assets/s.png 3x',
  );
  assert.equal(parsed.length, 3);
  assert.equal(parsed[1].url, 'data:image/png;base64,iVBORw0KGgo=');
  assert.equal(parsed[1].descriptor, '2x');

  const sanitized = sanitizeSectionHtml(
    `<section data-layout="auto">
      <img srcset="assets/a.png 1x, studio://project/other/deck/assets/leak.png 2x, javascript:alert(1) 3x, assets/b.png 2x">
      <link imagesrcset="/etc/passwd 1x, assets/c.png 2x">
      <img srcset="javascript:alert(1) 1x, file:///etc/passwd 2x">
    </section>`,
  );
  const doc = parseHtml(sanitized);
  const srcsetVals: Array<string | undefined> = [];
  walkHtmlElements(doc, (el) => {
    if (el.tagName.toLowerCase() === 'img') srcsetVals.push(getElAttrCaseInsensitive(el, 'srcset'));
  });
  assert.equal(srcsetVals[0], 'assets/a.png 1x, assets/b.png 2x');
  assert.equal(srcsetVals[1], undefined, 'all-dangerous srcset must be removed');

  const projId = 'p1_10_srcset_export';
  const assetsDir = studioAssetsDir(projId);
  await mkdir(assetsDir, { recursive: true });
  const png1 = encodePng(1, 1, Buffer.from([255, 0, 0, 255]));
  const png2 = encodePng(1, 1, Buffer.from([0, 255, 0, 255]));
  await writeFile(path.join(assetsDir, 'hero-1x.png'), png1);
  await writeFile(path.join(assetsDir, 'hero-2x.png'), png2);

  const proj = makeProject(projId, [
    {
      id: 's1',
      layoutId: 'auto',
      chapter: '展示',
      title: '响应式配图',
      conclusion: '高分屏内联',
      status: 'done',
      budgetSec: 60,
      sectionHtml: `<section data-layout="auto"><img src="assets/hero-1x.png" srcset="assets/hero-1x.png 1x, assets/hero-2x.png 2x"></section>`,
    },
  ]);
  const built = await buildStandaloneDeckHtml(proj);
  assert.ok(built.html.includes(`data:image/png;base64,${png1.toString('base64')} 1x`));
  assert.ok(built.html.includes(`data:image/png;base64,${png2.toString('base64')} 2x`));

  const tplSrcDir = path.join(tmpRoot, 'tpl-srcset-in');
  const tplDestDir = path.join(tmpRoot, 'tpl-srcset-out');
  await mkdir(tplSrcDir, { recursive: true });
  await mkdir(tplDestDir, { recursive: true });
  await writeFile(path.join(tplSrcDir, 'pic1.png'), png1);
  await writeFile(path.join(tplSrcDir, 'pic2.png'), png2);
  const imported = await importHtmlResources(
    '<section><img srcset="pic1.png 1x, pic2.png 2x"></section>',
    tplSrcDir,
    tplDestDir,
  );
  assert.equal(imported.assets.length, 2);
  assert.match(imported.agentReadable, /srcset="assets\/src-pic1-[a-f0-9]+\.png 1x, assets\/src-pic2-[a-f0-9]+\.png 2x"/);
});

test('P1-14 & P2-23: persists & sanitizes themeOverrides in CustomStyleManifest/ZIP, fixes dark 2-color tokens, and strips offline Google Fonts', async () => {
  const customRoot = path.join(tmpRoot, 'custom-styles-p1-14');
  setCustomStylesRoot(customRoot);
  try {
    const saved = saveCustomStylePackage({
      styleId: 'custom-dark-theme',
      name: '暗夜蓝金',
      vibe: '深邃高对比',
      suitableFor: '发布会',
      accentColor: '#3b82f6',
      pageBg: '#0b1020',
      palette: ['#3b82f6', '#0b1020'],
      themeOverrides: {
        '--accent': '#3b82f6',
        '--radius-card': '14px',
        '--bad-inject': 'url(javascript:alert(1))',
        'not-a-var': '#fff',
      },
      dnaSummary: '深海暗底',
      styleMd: '# 暗夜蓝金',
      shellHtml: '',
      layouts: [
        {
          meta: { id: 'cover', name: '封面', usage: '开篇', capacity: '短标题', images: '无' },
          sectionHtml: '<section data-layout="cover"><h1>标题</h1></section>',
        },
      ],
    });

    const manifest = readCustomStyleManifest(saved.id);
    assert.ok(manifest?.themeOverrides);
    assert.equal(manifest?.themeOverrides?.['--accent'], '#3b82f6');
    assert.equal(manifest?.themeOverrides?.['--radius-card'], '14px');
    assert.equal(manifest?.themeOverrides?.['--bad-inject'], undefined);
    assert.equal(manifest?.themeOverrides?.['not-a-var'], undefined);

    const preset = getStylePreset(saved.id);
    assert.equal(preset.themeOverrides?.['--radius-card'], '14px');

    const exported = await exportCustomStyleToZipBuffer(saved.id);
    const imported = await importCustomStyleFromZipBuffer(exported.buffer, { conflictStrategy: 'copy' });
    assert.equal(imported.status, 'imported');
    const reManifest = readCustomStyleManifest(imported.catalog.id);
    assert.equal(reManifest?.themeOverrides?.['--radius-card'], '14px');
    assert.equal(reManifest?.themeOverrides?.['--accent'], '#3b82f6');

    const tokens = resolveDeckThemeTokens(saved.id, { '--accent': '#ff9900' });
    assert.equal(tokens['--bg'], '#0b1020');
    assert.notEqual(tokens['--accent-deep'].toLowerCase(), '#0b1020', '2-color palette must not copy pageBg into --accent-deep');
    assert.equal(tokens['--ink'], '#F8FAFC', 'dark pageBg must default to high-contrast light ink');
    assert.equal(tokens['--radius-card'], '14px', 'must inherit preset themeOverrides');
    assert.equal(tokens['--accent'], '#ff9900', 'project themeOverrides must take precedence over preset');

    // P2-23: buildStandaloneDeckHtml strips external Google Fonts <link> tags for offline standalone output
    const offlineProj = makeProject('p2_23_offline', [
      {
        id: 's1',
        layoutId: 'cover',
        chapter: '一',
        title: '离线演示',
        conclusion: '无外链字体',
        status: 'done',
        budgetSec: 60,
        sectionHtml: '<section data-layout="cover"><h1>离线演示</h1></section>',
      },
    ]);
    const offlineOut = await buildStandaloneDeckHtml(offlineProj);
    assert.doesNotMatch(offlineOut.html, /fonts\.googleapis\.com|fonts\.gstatic\.com/i);
  } finally {
    setCustomStylesRoot(null);
  }
});

test('P1-5: manifest CSS colors and HTML comment fields are sanitized across save, read, import, theme tokens, and deck chrome', async () => {
  const customRoot = path.join(tmpRoot, 'custom-styles-p1-5');
  setCustomStylesRoot(customRoot);
  try {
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
  } finally {
    setCustomStylesRoot(null);
  }
});

test('P1-6: sanitizeSectionHtml defeats mXSS, dangerous elements, data:image/svg+xml, and unclosed <style>; sanitizeSvgContent preserves safe vector styles', async () => {
  const mxss =
    '<section><math><mtext><table><mglyph><style><!--</style><img title="--><img src=1 onerror=alert(1)>"></section>';
  const cleanedMxss = sanitizeSectionHtml(mxss);
  assert.doesNotMatch(cleanedMxss, /<math|onerror|alert\(/i);
  assert.equal(sanitizeSectionHtml(cleanedMxss), cleanedMxss);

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

  const unclosedStyle = '<section><style>.a{color:red}</section>';
  const cleanedStyle = sanitizeSectionHtml(unclosedStyle);
  assert.match(cleanedStyle, /<\/style>/i);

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

  const srcSvg = path.join(tmpRoot, 'dirty-upload.svg');
  const outSvg = path.join(tmpRoot, 'out-upload.svg');
  await writeFile(srcSvg, dirtySvg, 'utf8');
  await copyLocalImageToAsset(srcSvg, outSvg);
  const copiedSvg = await readFile(outSvg, 'utf8');
  assert.doesNotMatch(copiedSvg, /<script|onclick|<use|<animate/i);
  assert.match(copiedSvg, /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
});
