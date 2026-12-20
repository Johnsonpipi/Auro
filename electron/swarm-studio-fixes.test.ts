import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import * as vm from 'node:vm';
import * as zlib from 'node:zlib';
import { parse as parseHtml, type DefaultTreeAdapterTypes } from 'parse5';
import { deckDir } from './deck-store';
import { isAllowedInspectorRequestUrl } from './html-deck-inspector';
import {
  dedupeSlideImageSlotIds,
  extractSlotsFromSections,
  getStylePreset,
  normalizeTemplateImageSlotIds,
  parseSrcsetCandidates,
  readCustomStyleManifest,
  reconcileDeckChrome,
  resolveDeckThemeTokens,
  sanitizeSectionHtml,
  saveCustomStylePackage,
  setCustomStylesRoot,
  setTagAttr,
  updateSlotInSectionHtml,
} from './ppt-styles';
import { exportCustomStyleToZipBuffer, importCustomStyleFromZipBuffer } from './style-archive';
import {
  redactBulkySlideHtml,
  restoreRedactedSlideHtml,
  runStudioAgent,
  type StudioAgentHost,
} from './studio-agent';
import {
  assertValidStandaloneScripts,
  buildStandaloneDeckHtml,
} from './studio-html-export';
import { decodePng, encodePng } from './studio-pptx-export';
import {
  handleStudioRequest,
  isAllowedStudioReferrer,
  resolveStudioUrlToFilePath,
} from './studio-protocol';
import { gcUnreferencedProjectAssets, StudioService } from './studio-service';
import { syncInPlaceGeneratingSlides } from './studio-slide-jobs';
import {
  MAX_DECK_SIDECAR_BYTES,
  renderDeckHtmlFromProject,
  saveStudioProject,
  stampSlideCardsAligned,
  studioAssetsDir,
  studioDeckDir,
  studioDeckHtmlPath,
  writeDeckHtmlFromProject,
  writeDeckSidecar,
} from './studio-store';
import { importHtmlResources } from './template-source';
import type { StudioProject } from './types';

let tmpRoot = '';
const repoRoot = path.resolve(__dirname, '..');

before(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'auro-swarm-studio-fixes-'));
  process.env.STUDIO_TEST_ROOT = path.join(tmpRoot, 'studio');
  process.env.DECK_TEST_ROOT = path.join(tmpRoot, 'decks');
  process.env.SETTINGS_TEST_ROOT = path.join(tmpRoot, 'settings');
  setCustomStylesRoot(path.join(tmpRoot, 'custom-styles'));
});

after(async () => {
  setCustomStylesRoot(null);
  delete process.env.STUDIO_TEST_ROOT;
  delete process.env.DECK_TEST_ROOT;
  delete process.env.SETTINGS_TEST_ROOT;
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
});

function walkElements(
  node: DefaultTreeAdapterTypes.Node,
  fn: (el: DefaultTreeAdapterTypes.Element, ancestors: string[]) => void,
  ancestors: string[] = [],
): void {
  if ('tagName' in node && typeof node.tagName === 'string') {
    const el = node as DefaultTreeAdapterTypes.Element;
    fn(el, ancestors);
    const nextAnc = [...ancestors, el.tagName.toLowerCase()];
    for (const child of el.childNodes ?? []) {
      walkElements(child, fn, nextAnc);
    }
    if ('content' in el && el.content) {
      walkElements(el.content as DefaultTreeAdapterTypes.DocumentFragment, fn, nextAnc);
    }
    return;
  }
  if ('childNodes' in node && Array.isArray(node.childNodes)) {
    for (const child of node.childNodes) {
      walkElements(child, fn, ancestors);
    }
  }
}

function getElAttr(el: DefaultTreeAdapterTypes.Element, name: string): string | undefined {
  return el.attrs?.find((a) => a.name.toLowerCase() === name.toLowerCase())?.value;
}

function makeProject(id: string, slides: StudioProject['slides'] = []): StudioProject {
  const now = new Date().toISOString();
  return {
    id,
    title: 'Swarm Studio Fix Test',
    createdAt: now,
    updatedAt: now,
    phase: slides.length > 0 ? 'ready' : 'outline',
    brief: { background: '', files: [], notes: '' },
    outline: {
      projectName: '旧项目名称',
      brandName: '旧品牌名',
      audience: '评委',
      positioning: '核心定位',
      coreBase: '核心底座',
      boundaries: [],
      styleId: 'cobalt-white',
      talkSec: 600,
      qaSec: 300,
      slides: slides.map((s) => ({
        id: s.id,
        chapter: s.chapter,
        title: s.title,
        layoutId: s.layoutId,
        conclusion: s.conclusion,
        pointsMarkdown: '- 要点',
        visualBrief: '架构图',
        speakerIntent: '讲清核心价值',
        budgetSec: s.budgetSec,
        skip: s.skip,
      })),
    },
    slides,
    messages: [],
    revisions: {},
    deckVersion: 1,
  };
}

function makeMockAgentHost(project: StudioProject): {
  host: StudioAgentHost;
  syncCalls: Array<{ mode: string; slideIndex?: number }>;
  focusedSlides: number[];
} {
  const syncCalls: Array<{ mode: string; slideIndex?: number }> = [];
  const focusedSlides: number[] = [];
  const host: StudioAgentHost = {
    project,
    saveProject: async () => {
      await saveStudioProject(project);
    },
    writeDeckAndSyncCanvas: async (mode, slideIndex) => {
      syncCalls.push({ mode, slideIndex });
      await writeDeckHtmlFromProject(project);
    },
    pushRevision: (slide, reason) => {
      const list = project.revisions[slide.id] ?? [];
      list.push({
        revId: `rev-${list.length + 1}`,
        createdAt: new Date().toISOString(),
        reason,
        layoutId: slide.layoutId,
        sectionHtml: slide.sectionHtml,
      });
      project.revisions[slide.id] = list;
    },
    focusSlide: (idx) => {
      focusedSlides.push(idx);
    },
    setProgress: () => {},
    emitStateChanged: async () => {},
    inspectDeck: async () => ({
      report: {
        checkedAt: new Date().toISOString(),
        total: project.slides.length,
        ok: true,
        problems: [],
        residue: [],
        warnings: [],
      },
      slotSizes: {},
    }),
    captureSlideScreenshot: async () => ({
      base64Jpeg: '',
      mimeType: 'image/jpeg',
      width: 1920,
      height: 1080,
      slideLabel: '01',
    }),
    generateSingleSlideFromSpec: async ({ slideSpec }) => ({
      sectionHtml: `<section data-layout="${slideSpec.layoutId}"><h1>${slideSpec.title}</h1></section>`,
    }),
    generateSlotImages: async () => ({ generated: 0, skippedUser: 0 }),
  };
  return { host, syncCalls, focusedSlides };
}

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

  // Post-sanitize AST mutators must never break on > inside attributes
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

  // Full render + standalone export must contain zero scripts inside <deck-stage> and preserve attr values cleanly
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
  walkElements(renderedDoc, (el, anc) => {
    const tag = el.tagName.toLowerCase();
    if (tag === 'script' && anc.includes('deck-stage')) stageScripts += 1;
    if (tag === 'section') {
      sectionTitle = getElAttr(el, 'title') ?? '';
      sectionLabel = getElAttr(el, 'data-label') ?? '';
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
  walkElements(standaloneDoc, (el, anc) => {
    if (el.tagName.toLowerCase() === 'script') {
      assert.ok(!anc.includes('deck-stage'), 'no script may exist inside <deck-stage>');
      scripts.push(el);
    }
  });
  assert.equal(scripts.length, 3, 'standalone export must have exactly the 3 allowlisted scripts');

  // Secondary AST guard must reject unauthorized scripts and event handlers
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

test('P1-9: isolates studio:// cross-project assets across sanitizer, protocol handler, inspector, and guest runtime while preserving studio://project/<id> format', async () => {
  // (a) sanitizeSectionHtml blocks studio://, file://, //, and / root-relative while allowing relative assets, raster data:, and https://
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
  walkElements(doc, (el) => {
    const id = getElAttr(el, 'id');
    if (el.tagName.toLowerCase() === 'img' && id) imgs.set(id, getElAttr(el, 'src'));
    if (id === 'bad-bg') badBgStyle = getElAttr(el, 'style') ?? '';
  });
  assert.equal(imgs.get('bad-studio'), undefined);
  assert.equal(imgs.get('bad-file'), undefined);
  assert.equal(imgs.get('bad-root'), undefined);
  assert.equal(imgs.get('bad-proto-rel'), undefined);
  assert.equal(imgs.get('ok-rel'), 'assets/local.png');
  assert.equal(imgs.get('ok-dot'), './assets/local2.png');
  assert.equal(imgs.get('ok-data'), 'data:image/png;base64,iVBORw0KGgo=');
  assert.equal(imgs.get('ok-https'), 'https://example.com/public.png');
  assert.ok(!badBgStyle.includes('studio://'), 'inline CSS studio:// URL must be neutralized');

  // (b) studio-protocol.ts scope & referrer isolation (preserving studio://project/<id>/... URL format)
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

  // Backward-compatible un-scoped resolution still works
  assert.ok(resolveStudioUrlToFilePath(`studio://project/${projA}/deck/assets/a.png`));
  // Scoped resolution blocks cross-project & cross-synced-deck
  assert.equal(
    resolveStudioUrlToFilePath(`studio://project/${projB}/deck/assets/b.png`, { studioId: projA }),
    null,
  );
  assert.ok(
    resolveStudioUrlToFilePath(`studio://project/${projB}/deck/assets/b.png`, { studioId: projB }),
  );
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

  // handleStudioRequest referrer isolation -> 403 cross-project, 200 same-project & host navigation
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

  // (c) html-deck-inspector scoped URL allowlist
  assert.equal(isAllowedInspectorRequestUrl(`studio://project/${projA}/deck/assets/a.png`, false), true);
  assert.equal(isAllowedInspectorRequestUrl(`studio://project/${projA}/deck/assets/a.png`, false, projA), true);
  assert.equal(isAllowedInspectorRequestUrl(`studio://project/${projB}/deck/assets/b.png`, false, projA), false);
  assert.equal(isAllowedInspectorRequestUrl(`studio://project/${projA}/synced/${deck1}/index.html`, false, projA), false);
  assert.equal(isAllowedInspectorRequestUrl('studio://runtime/deck-stage.js', false, projA), true);

  // (d) studio-guest.js blocks studio://, file://, root-relative, and dangerous srcset entries
  const guestSrc = await readFile(path.join(repoRoot, 'resources/ppt-studio/runtime/studio-guest.js'), 'utf8');
  assert.match(guestSrc, /javascript\|vbscript\|studio\|file/);
  assert.match(guestSrc, /SRCSET_ATTR_SET\s*=\s*new Set\(\['srcset',\s*'imagesrcset'\]\)/);
  assert.match(guestSrc, /if\s*\(\s*e\.source\s*!==\s*window\.parent\s*\)\s*return;/);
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
  walkElements(doc, (el) => {
    if (el.tagName.toLowerCase() === 'img') srcsetVals.push(getElAttr(el, 'srcset'));
  });
  assert.equal(srcsetVals[0], 'assets/a.png 1x, assets/b.png 2x');
  assert.equal(srcsetVals[1], undefined, 'all-dangerous srcset must be removed');

  // Standalone HTML export inlines srcset local assets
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

  // template-source.ts importHtmlResources extracts & rewrites srcset assets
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

test('P1-11: patch_outline syncs project.slides by id (update/move/delete) with reload canvas sync and guards by outline id', async () => {
  const project = makeProject('p1_11_patch_sync', [
    { id: 's1', layoutId: 'cover', chapter: '一', title: '封面', conclusion: '开篇', status: 'done', budgetSec: 45, sectionHtml: '<section data-layout="cover"><h1>封面</h1></section>' },
    { id: 's2', layoutId: 'auto', chapter: '二', title: '现状分析', conclusion: '痛点', status: 'done', budgetSec: 60, sectionHtml: '<section data-layout="auto"><h1>现状分析</h1></section>' },
    { id: 's3', layoutId: 'closing', chapter: '三', title: '总结', conclusion: '收尾', status: 'done', budgetSec: 30, sectionHtml: '<section data-layout="closing"><h1>总结</h1></section>' },
  ]);

  const { host, syncCalls } = makeMockAgentHost(project);
  let turn = 0;
  await runStudioAgent({
    host,
    mode: 'chat',
    userPrompt: '整体调整整套方案大纲：隐藏第2页并改预算为90秒、章节改为核心洞察，把第3页移到第2页，并删除原第2页',
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
    turnRunner: async () => {
      turn += 1;
      if (turn === 1) {
        return {
          text: '',
          thinking: '',
          toolCalls: [
            {
              id: 'po-sync',
              name: 'patch_outline',
              args: {
                ops: [
                  { op: 'update', slideNumber: 2, slide: { skip: true, budgetSec: 90, chapter: '核心洞察' } },
                  { op: 'move', slideNumber: 3, toSlideNumber: 2 },
                ],
              },
            },
          ],
        };
      }
      return { text: '已同步大纲与页面。', thinking: '', toolCalls: [] };
    },
  });

  assert.deepEqual(project.slides.map((s) => s.id), ['s1', 's3', 's2']);
  assert.equal(project.slides[2].skip, true);
  assert.equal(project.slides[2].budgetSec, 90);
  assert.equal(project.slides[2].chapter, '核心洞察');
  assert.ok(syncCalls.some((c) => c.mode === 'reload'), 'patch_outline must trigger reload canvas sync');

  // Verify delete op removes the matching generated slide by id
  let turnDel = 0;
  syncCalls.length = 0;
  await runStudioAgent({
    host,
    mode: 'chat',
    userPrompt: '删除整套大纲第3页',
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
    turnRunner: async () => {
      turnDel += 1;
      if (turnDel === 1) {
        return {
          text: '',
          thinking: '',
          toolCalls: [{ id: 'po-del', name: 'patch_outline', args: { ops: [{ op: 'delete', slideNumber: 3 }] } }],
        };
      }
      return { text: '已删除第3页。', thinking: '', toolCalls: [] };
    },
  });
  assert.deepEqual(project.slides.map((s) => s.id), ['s1', 's3']);
  assert.ok(syncCalls.some((c) => c.mode === 'reload'));

  // Verify checkSlideMutationGuard locates StudioSlide by outline item id when project.slides has gaps
  const gapProject = makeProject('p1_11_guard_gap', [
    { id: 'g1', layoutId: 'cover', chapter: '一', title: '封面', conclusion: '', status: 'done', budgetSec: 45, sectionHtml: '<section><h1>封面</h1></section>' },
    { id: 'g3', layoutId: 'auto', chapter: '三', title: '第三页', conclusion: '', status: 'done', budgetSec: 60, sectionHtml: '<section><h1>第三页</h1></section>' },
  ]);
  gapProject.outline!.slides.splice(1, 0, {
    id: 'g2-pending',
    layoutId: 'auto',
    chapter: '二',
    title: '未生成占位',
    conclusion: '',
    pointsMarkdown: '',
    visualBrief: '',
    speakerIntent: '',
    budgetSec: 60,
  });
  const { host: gapHost } = makeMockAgentHost(gapProject);
  let gapOut: Record<string, unknown> | undefined;
  let gt = 0;
  await runStudioAgent({
    host: gapHost,
    mode: 'chat',
    activeSlideIndex: 0, // standing on g1
    userPrompt: '改一下当前页标题',
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
    turnRunner: async (_sys, msgs) => {
      gt += 1;
      if (gt === 1) {
        return {
          text: '',
          thinking: '',
          toolCalls: [{ id: 'po-gap', name: 'patch_outline', args: { ops: [{ op: 'update', slideNumber: 3, slide: { title: '越界改P3' } }] } }],
        };
      }
      const last = msgs[msgs.length - 1];
      if (last?.role === 'tool' && last.results?.[0]) gapOut = last.results[0].output as Record<string, unknown>;
      return { text: '完成', thinking: '', toolCalls: [] };
    },
  });
  assert.equal(gapOut?.ok, false, 'mutation guard must block updating generated g3 at outline slideNumber 3');
});

test('P1-12: syncInPlaceGeneratingSlides skips historical pending outline slides and generate_slides_batch commits by slide.id', async () => {
  const project = makeProject('p1_12_pending_skip', [
    { id: 'h1', layoutId: 'cover', chapter: '一', title: '封面', conclusion: '', status: 'done', budgetSec: 45, sectionHtml: '<section><h1>封面</h1></section>' },
    { id: 'h2', layoutId: 'auto', chapter: '二', title: '核心方案', conclusion: '', status: 'done', budgetSec: 60, sectionHtml: '<section><h1>核心方案</h1></section>' },
  ]);
  project.outline!.slides.push(
    {
      id: 'h3-hist-pending',
      layoutId: 'auto',
      chapter: '三',
      title: '历史未确认页',
      conclusion: '',
      pointsMarkdown: '',
      visualBrief: '',
      speakerIntent: '',
      budgetSec: 60,
    },
    {
      id: 'h4-new-target',
      layoutId: 'auto',
      chapter: '四',
      title: '本次新增页',
      conclusion: '',
      pointsMarkdown: '',
      visualBrief: '',
      speakerIntent: '',
      budgetSec: 60,
    },
  );

  const { host, syncCalls } = makeMockAgentHost(project);
  const synced = await syncInPlaceGeneratingSlides(project, ['h4-new-target'], host);
  assert.equal(synced.changed, true);
  assert.equal(synced.firstTargetIndex, 2);
  assert.deepEqual(
    project.slides.map((s) => s.id),
    ['h1', 'h2', 'h4-new-target'],
    'historical pending h3-hist-pending must NOT be materialized into project.slides',
  );
  assert.equal(project.slides[2].status, 'generating');

  // Now run generate_slides_batch via runStudioAgent targeting outline slide 4 (h4-new-target)
  // Reset project.slides to [h1, h2] first to test the full path end-to-end
  project.slides = project.slides.slice(0, 2);
  syncCalls.length = 0;
  let turn = 0;
  await runStudioAgent({
    host,
    mode: 'chat',
    userPrompt: '在最后直接新增并生成第4页「本次新增页」',
    signal: new AbortController().signal,
    onTurnUpdate: () => {},
    turnRunner: async () => {
      turn += 1;
      if (turn === 1) {
        return {
          text: '',
          thinking: '',
          toolCalls: [{ id: 'gb-4', name: 'generate_slides_batch', args: { slideNumbers: [4] } }],
        };
      }
      return { text: '已生成第4页。', thinking: '', toolCalls: [] };
    },
  });

  assert.deepEqual(project.slides.map((s) => s.id), ['h1', 'h2', 'h4-new-target']);
  assert.equal(project.slides[2].status, 'done');
  assert.ok(project.slides[2].sectionHtml.includes('本次新增页'));
  const singleCommit = syncCalls.find((c) => c.mode === 'single');
  assert.equal(singleCommit?.slideIndex, 2, 'single commit must use actual project.slides index (2), not outline index (3)');
});

test('P1-13: ensureLiveDeckHtmlSynced rewrites stale deck/index.html before exportPdf', async () => {
  const project = makeProject('p1_13_stale_html', [
    {
      id: 's1',
      layoutId: 'cover',
      chapter: '一',
      title: '最新标题-2026',
      conclusion: '同步校验',
      status: 'done',
      budgetSec: 60,
      sectionHtml: '<section data-layout="cover"><h1>最新标题-2026</h1></section>',
    },
  ]);
  await saveStudioProject(project);
  await writeDeckHtmlFromProject(project);

  // Corrupt/stale deck/index.html on disk
  const htmlPath = studioDeckHtmlPath(project.id);
  await writeFile(htmlPath, '<!DOCTYPE html><html><body><deck-stage><section><h1>旧缓存标题</h1></section></deck-stage></body></html>', 'utf8');

  let exportedHtmlSeen = '';
  const svc = new StudioService({
    pdfExporter: async (studioId, outPath) => {
      exportedHtmlSeen = await readFile(studioDeckHtmlPath(studioId), 'utf8');
      await writeFile(outPath, Buffer.from('%PDF-1.4\n'));
    },
  });
  await svc.openProject(project.id);
  const outPdf = path.join(tmpRoot, 'p1-13-export.pdf');
  await svc.exportPdf(outPdf);

  assert.ok(exportedHtmlSeen.includes('最新标题-2026'), 'exportPdf must sync stale deck/index.html before rendering');
  assert.ok(!exportedHtmlSeen.includes('旧缓存标题'));
});

test('P1-14: persists & sanitizes themeOverrides in CustomStyleManifest and ZIP archives, and fixes resolveDeckThemeTokens for 2-color & dark themes', async () => {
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

  // ZIP export + re-import round-trip preserves themeOverrides
  const exported = await exportCustomStyleToZipBuffer(saved.id);
  const imported = await importCustomStyleFromZipBuffer(exported.buffer, { conflictStrategy: 'copy' });
  assert.equal(imported.status, 'imported');
  const reManifest = readCustomStyleManifest(imported.catalog.id);
  assert.equal(reManifest?.themeOverrides?.['--radius-card'], '14px');
  assert.equal(reManifest?.themeOverrides?.['--accent'], '#3b82f6');

  // resolveDeckThemeTokens on dark 2-color palette gives light ink, non-bg accent-deep, and merges preset -> project overrides
  const tokens = resolveDeckThemeTokens(saved.id, { '--accent': '#ff9900' });
  assert.equal(tokens['--bg'], '#0b1020');
  assert.notEqual(tokens['--accent-deep'].toLowerCase(), '#0b1020', '2-color palette must not copy pageBg into --accent-deep');
  assert.equal(tokens['--ink'], '#F8FAFC', 'dark pageBg must default to high-contrast light ink');
  assert.equal(tokens['--radius-card'], '14px', 'must inherit preset themeOverrides');
  assert.equal(tokens['--accent'], '#ff9900', 'project themeOverrides must take precedence over preset');
});

test('P1-15: writeSidecar works during active run without emitChanged, writeDeckSidecar validates JSON & 50MB limit, and image-slot reloadFromDisk preserves dirty keys', async () => {
  const projId = 'p1_15_sidecar';
  const project = makeProject(projId, [
    { id: 's1', layoutId: 'auto', chapter: '一', title: '图位', conclusion: '', status: 'done', budgetSec: 60, sectionHtml: '<section><image-slot id="slot-1"></image-slot></section>' },
  ]);
  await saveStudioProject(project);
  await writeDeckHtmlFromProject(project);

  // writeDeckSidecar JSON validation & 50MB cap
  await assert.rejects(() => writeDeckSidecar(projId, '.image-slots.state.json', '{not-json'), /valid JSON/);
  await assert.rejects(() => writeDeckSidecar(projId, '.image-slots.state.json', '[1,2,3]'), /root must be an object/);
  const oversized = `{"k":"${'a'.repeat(MAX_DECK_SIDECAR_BYTES + 16)}"}`;
  await assert.rejects(() => writeDeckSidecar(projId, '.image-slots.state.json', oversized), /50 MB/);

  // StudioService.writeSidecar writes even when running=true, while skipping emitChanged()
  const svc = new StudioService();
  await svc.openProject(projId);
  let emittedDuringRun = 0;
  svc.on('state-changed', () => {
    emittedDuringRun += 1;
  });
  (svc as unknown as { running: boolean }).running = true;
  const payload = JSON.stringify({ 'slot-1': { u: 'data:image/webp;base64,AAAA', s: 1.2, x: 0, y: 0 } });
  await svc.writeSidecar('.image-slots.state.json', payload, projId);
  (svc as unknown as { running: boolean }).running = false;

  const onDisk = await readFile(path.join(studioDeckDir(projId), '.image-slots.state.json'), 'utf8');
  assert.equal(onDisk, payload);
  assert.equal(emittedDuringRun, 0, 'writeSidecar during active run should not emit state-changed');

  // image-slot.js reloadFromDisk merges disk state while preserving in-flight dirty local slot writes
  const imageSlotSrc = await readFile(path.join(repoRoot, 'resources/ppt-studio/runtime/image-slot.js'), 'utf8');
  let fetchPayload: Record<string, unknown> = { 'slot-1': 'data:image/webp;base64,OLD', 'slot-2': 'data:image/webp;base64,DISK2' };
  let resolveWrite!: () => void;
  const listeners = new Map<string, Array<() => void>>();
  interface SlotStoreHarness {
    load: () => Promise<void>;
    setSlot: (id: string, val: unknown) => void;
    getSlot: (id: string) => unknown;
    reloadFromDisk: () => Promise<void>;
  }

  // Instrument a minimal harness around the IIFE to exercise the real reloadFromDisk / setSlot / save state machine
  const instrumented = imageSlotSrc.replace(
    'document.addEventListener(\'image-slot:reload-sidecar\', () => { void reloadFromDisk(); });',
    `document.addEventListener('image-slot:reload-sidecar', () => { void reloadFromDisk(); });
     globalThis.__testSlotStore = { setSlot, getSlot, reloadFromDisk, load };`,
  );
  const ctx = vm.createContext({
    console,
    setTimeout,
    clearTimeout,
    Promise,
    Set,
    Map,
    URL,
    HTMLElement: class {},
    customElements: { get: () => undefined, define: () => {} },
    window: {
      omelette: {
        writeFile: () =>
          new Promise<void>((res) => {
            resolveWrite = res;
          }),
      },
      addEventListener: () => {},
    },
    document: {
      getElementById: () => null,
      addEventListener: (ev: string, fn: () => void) => {
        const list = listeners.get(ev) ?? [];
        list.push(fn);
        listeners.set(ev, list);
      },
    },
    fetch: async () => ({ ok: true, json: async () => fetchPayload }),
  });
  vm.runInContext(instrumented, ctx);
  const exposedHelper = (ctx as unknown as { __testSlotStore?: SlotStoreHarness }).__testSlotStore;
  assert.ok(exposedHelper);
  await exposedHelper.load();

  // Trigger a local edit whose writeFile is still in flight
  exposedHelper.setSlot('slot-1', { u: 'data:image/webp;base64,INFLIGHT', s: 1.5, x: 0.2, y: -0.1 });
  // Disk returns stale slot-1 + new slot-3 while writeFile is still pending
  fetchPayload = {
    'slot-1': 'data:image/webp;base64,STALE_ON_DISK',
    'slot-3': 'data:image/webp;base64,NEW_FROM_DISK',
  };
  await exposedHelper.reloadFromDisk();
  assert.deepEqual(JSON.parse(JSON.stringify(exposedHelper.getSlot('slot-1'))), {
    u: 'data:image/webp;base64,INFLIGHT',
    s: 1.5,
    x: 0.2,
    y: -0.1,
  });
  assert.deepEqual(JSON.parse(JSON.stringify(exposedHelper.getSlot('slot-3'))), {
    u: 'data:image/webp;base64,NEW_FROM_DISK',
    s: 1,
    x: 0,
    y: 0,
  });
  resolveWrite();
});

test('P1-16: deck_export.js fileKind supports webp/avif/bmp/svg and decodePng validates bounds with nativeImage fallback', async () => {
  const deckExportSrc = await readFile(path.join(repoRoot, 'resources/ppt-studio/runtime/deck_export.js'), 'utf8');
  const fkMatch = deckExportSrc.match(/const fileKind = (url => \{[^\n]+\});/);
  assert.ok(fkMatch, 'expected fileKind definition in deck_export.js');
  const fileKind = new Function(`return ${fkMatch[1]}`)() as (url: string) => string | null;

  assert.equal(fileKind('data:image/webp;base64,AAAA'), 'webp');
  assert.equal(fileKind('data:image/avif;base64,AAAA'), 'avif');
  assert.equal(fileKind('data:image/bmp;base64,AAAA'), 'bmp');
  assert.equal(fileKind('data:image/svg+xml;base64,AAAA'), 'svg');
  assert.equal(fileKind('studio://project/p1/deck/assets/img.webp?v=1'), 'webp');
  assert.equal(fileKind('file:///tmp/photo.avif'), 'avif');
  assert.equal(fileKind('studio://project/p1/deck/assets/logo.svg'), 'svg');
  assert.equal(fileKind('https://example.com/a.webp'), null);

  // decodePng valid round-trip
  const validPng = encodePng(2, 1, Buffer.from([10, 20, 30, 255, 40, 50, 60, 128]));
  const decoded = decodePng(validPng);
  assert.equal(decoded.w, 2);
  assert.equal(decoded.h, 1);
  assert.equal(decoded.bpp, 4);
  assert.equal(decoded.px[0], 10);

  // decodePng bounds checks reject invalid signature & truncated/corrupt chunk lengths cleanly
  assert.throws(() => decodePng(Buffer.from('not a png')), /invalid PNG signature/);
  const badChunk = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    Buffer.from([0xff, 0xff, 0xff, 0xff]), // absurd chunk length
    Buffer.from('IHDR'),
    Buffer.alloc(24),
  ]);
  assert.throws(() => decodePng(badChunk), /truncated PNG chunk body/);

  // decodePng falls back cleanly for non-8bit / indexed-color PNGs (colorType=3)
  const makeChunk = (tag: string, body: Buffer) => {
    const b = Buffer.alloc(12 + body.length);
    b.writeUInt32BE(body.length, 0);
    b.write(tag, 4, 'latin1');
    body.copy(b, 8);
    return b;
  };
  const indexedIhdr = Buffer.alloc(13);
  indexedIhdr.writeUInt32BE(1, 0);
  indexedIhdr.writeUInt32BE(1, 4);
  indexedIhdr[8] = 8;
  indexedIhdr[9] = 3; // indexed palette colorType
  const indexedPng = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    makeChunk('IHDR', indexedIhdr),
    makeChunk('IDAT', zlib.deflateSync(Buffer.from([0, 0]))),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
  const fallbackRes = decodePng(indexedPng, () => ({
    w: 1,
    h: 1,
    bpp: 4,
    px: Buffer.from([1, 2, 3, 255]),
  }));
  assert.equal(fallbackRes.w, 1);
  assert.equal(fallbackRes.px[0], 1);
});

test('P1-25: StudioService.updateSlotPrompt enforces optional expectedProjectId', async () => {
  const projA = makeProject('p1_25_slot_a', [
    {
      id: 's1',
      layoutId: 'auto',
      chapter: '一',
      title: '配图',
      conclusion: '',
      status: 'done',
      budgetSec: 60,
      sectionHtml: '<section data-layout="auto"><image-slot id="slot-a" data-prompt="原始提示词"></image-slot></section>',
    },
  ]);
  await saveStudioProject(projA);
  await writeDeckHtmlFromProject(projA);

  const svc = new StudioService();
  await svc.openProject(projA.id);

  // Wrong expectedProjectId must be ignored
  await svc.updateSlotPrompt('slot-a', '串项目脏提示词', 'other-project-id');
  assert.ok((await svc.state()).project?.slides[0].sectionHtml.includes('原始提示词'));
  assert.ok(!(await svc.state()).project?.slides[0].sectionHtml.includes('串项目脏提示词'));

  // Matching expectedProjectId succeeds
  await svc.updateSlotPrompt('slot-a', '正确新提示词', projA.id);
  assert.ok((await svc.state()).project?.slides[0].sectionHtml.includes('正确新提示词'));
});

test('P2-19 ~ P2-23: atomic style swap + asset GC, print video placeholder, applyTweaks revision/stale, nested SVG redaction + patchMark rollback, offline Google Fonts strip', async () => {
  // P2-19a: saveCustomStylePackage atomic swap removes stale files from prior publish
  const styleId = 'custom-atomic-swap';
  saveCustomStylePackage({
    styleId,
    name: '原子包测试',
    vibe: '现代',
    suitableFor: '汇报',
    accentColor: '#1A56C2',
    pageBg: '#FFFFFF',
    palette: ['#1A56C2', '#FFFFFF'],
    dnaSummary: 'v1',
    styleMd: '# v1',
    shellHtml: '<!DOCTYPE html><html><head><title>v1</title></head><body><deck-stage></deck-stage></body></html>',
    layouts: [{ meta: { id: 'cover', name: '封面', usage: '', capacity: '', images: '无' }, sectionHtml: '<section><h1>v1</h1></section>' }],
  });
  const styleDirPath = path.join(tmpRoot, 'custom-styles', styleId);
  assert.equal(existsSync(path.join(styleDirPath, 'shell.html')), true);
  // Re-save without shellHtml -> stale shell.html must be gone
  saveCustomStylePackage({
    styleId,
    name: '原子包测试 v2',
    vibe: '现代',
    suitableFor: '汇报',
    accentColor: '#1A56C2',
    pageBg: '#FFFFFF',
    palette: ['#1A56C2', '#FFFFFF'],
    dnaSummary: 'v2',
    styleMd: '# v2',
    shellHtml: '',
    layouts: [{ meta: { id: 'cover', name: '封面', usage: '', capacity: '', images: '无' }, sectionHtml: '<section><h1>v2</h1></section>' }],
  });
  assert.equal(existsSync(path.join(styleDirPath, 'shell.html')), false, 'atomic swap must drop stale shell.html');

  // P2-19b: gcUnreferencedProjectAssets removes orphan images while keeping slide, revision, logo & uploaded refs
  const gcProj = makeProject('p2_19_gc', [
    {
      id: 's1',
      layoutId: 'auto',
      chapter: '一',
      title: '资源',
      conclusion: '',
      status: 'done',
      budgetSec: 60,
      sectionHtml: '<section data-layout="auto"><img src="assets/keep-slide.png"></section>',
    },
  ]);
  gcProj.outline!.logoAsset = 'assets/keep-logo.svg';
  gcProj.uploadedImages = [
    { id: 'u1', name: 'u1.png', assetRelPath: 'assets/keep-upload.png' },
  ];
  gcProj.revisions = {
    s1: [
      {
        revId: 'r1',
        createdAt: new Date().toISOString(),
        reason: 'old',
        layoutId: 'auto',
        sectionHtml: '<section><img src="assets/keep-rev.png"></section>',
      },
    ],
  };
  const gcAssetsDir = studioAssetsDir(gcProj.id);
  await mkdir(gcAssetsDir, { recursive: true });
  for (const name of ['keep-slide.png', 'keep-logo.svg', 'keep-upload.png', 'keep-rev.png', 'orphan-old.png']) {
    await writeFile(path.join(gcAssetsDir, name), Buffer.from('img'));
  }
  const removed = await gcUnreferencedProjectAssets(gcProj);
  assert.deepEqual(removed, ['assets/orphan-old.png']);
  assert.equal(existsSync(path.join(gcAssetsDir, 'orphan-old.png')), false);
  assert.equal(existsSync(path.join(gcAssetsDir, 'keep-slide.png')), true);
  assert.equal(existsSync(path.join(gcAssetsDir, 'keep-logo.svg')), true);
  assert.equal(existsSync(path.join(gcAssetsDir, 'keep-upload.png')), true);
  assert.equal(existsSync(path.join(gcAssetsDir, 'keep-rev.png')), true);

  // P2-20: image-slot.js preserves static placeholder in @media print for poster-less video slots
  const imageSlotSrc = await readFile(path.join(repoRoot, 'resources/ppt-studio/runtime/image-slot.js'), 'utf8');
  assert.match(imageSlotSrc, /:host\(\[data-video\]\[data-no-poster\]\)\s*\.vbadge\{display:inline-flex !important/);
  assert.match(imageSlotSrc, /toggleAttribute\('data-no-poster',\s*!posterAttr\)/);

  // P2-21: applyTweaks records pushRevision and marks aligned cards stale on brand/project rename
  const tweakProj = makeProject('p2_21_tweaks', [
    {
      id: 's1',
      layoutId: 'auto',
      chapter: '一',
      title: '旧品牌名方案',
      conclusion: '',
      status: 'done',
      budgetSec: 60,
      sectionHtml: '<section data-layout="auto"><h1>旧品牌名 · 旧项目名称</h1></section>',
      cards: {
        guidance: { headline: '开场', flow: ['介绍旧品牌名'], keyFacts: [], transition: '' },
        verbatim: { script: '欢迎了解旧品牌名。', forSec: 30, forChars: 9 },
      },
    },
  ]);
  stampSlideCardsAligned(tweakProj.slides[0]);
  await saveStudioProject(tweakProj);
  await writeDeckHtmlFromProject(tweakProj);

  const svc = new StudioService();
  await svc.openProject(tweakProj.id);
  await svc.applyTweaks({ brandName: '全新品牌', projectName: '全新方案名称' });
  const updatedProj = (await svc.state()).project!;
  assert.ok(updatedProj.slides[0].sectionHtml.includes('全新品牌'));
  assert.ok((updatedProj.revisions.s1?.length ?? 0) >= 1, 'applyTweaks must push undoable revision before rename');
  assert.equal(updatedProj.slides[0].cardsStale, true, 'applyTweaks must mark aligned cards stale via updateSlideHtmlAndCheckStale');

  // P2-22a: redactBulkySlideHtml handles nested <svg> with stack depth matching
  const innerSvg = `<svg viewBox="0 0 10 10"><path d="M0 0 ${'L1 1 '.repeat(600)}"/></svg>`;
  const nestedSvg = `<svg viewBox="0 0 100 100"><g>${innerSvg}<svg width="4" height="4" /><rect width="10" height="10"/></g></svg>`;
  const slideWithNested = `<section><h1>图表</h1>${nestedSvg}<p>尾部文案</p></section>`;
  const redacted = redactBulkySlideHtml(slideWithNested, 'p2_22_svg');
  assert.equal(redacted.redactedCount, 1);
  assert.ok(!redacted.html.includes('</svg>'), 'nested closing </svg> must not leak outside redaction token');
  assert.ok(redacted.html.includes('<p>尾部文案</p>'));
  assert.equal(restoreRedactedSlideHtml(redacted.html, 'p2_22_svg'), slideWithNested);

  // P2-22b: deck_export.js rolls back out.patches.length alongside sink.length
  const deckExportSrc = await readFile(path.join(repoRoot, 'resources/ppt-studio/runtime/deck_export.js'), 'utf8');
  assert.match(deckExportSrc, /const patchMark = out\.patches\.length;/);
  assert.match(deckExportSrc, /sink\.length = sinkMark;\s*out\.patches\.length = patchMark;/);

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
});
